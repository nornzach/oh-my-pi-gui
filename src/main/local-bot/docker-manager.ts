import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { LocalDockerStatus } from "../../shared/bot-protocol";
import { materializeLocalAgentSeedDir } from "./agent-seed";

const execFileAsync = promisify(execFile);

const LOCAL_HOST_URL = "http://127.0.0.1:8080";
const DEFAULT_CONTROL_IMAGE = process.env.OMP_BOT_CONTROL_IMAGE || "ghcr.io/nornzach/omp-bot-control:latest";
const DEFAULT_DESKTOP_IMAGE = process.env.OMP_BOT_DESKTOP_IMAGE || "ghcr.io/nornzach/omp-bot-desktop:latest";
const LOCAL_CONTROL_IMAGE = "omp-bot-control:local";
const LOCAL_DESKTOP_IMAGE = "omp-bot-desktop:local";
const CONTAINER_PROXY_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"PI_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
] as const;

interface PersistedDockerConfig {
	token: string;
}

function rewriteLoopbackProxyForContainer(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1") {
			parsed.hostname = "host.docker.internal";
			return parsed.toString().replace(/\/$/, "");
		}
		return trimmed;
	} catch {
		return trimmed;
	}
}

export class LocalDockerManager {
	readonly #userDataDir: string;
	readonly #composePath: string;
	readonly #getProxyEnv: (() => Promise<Record<string, string>>) | undefined;

	constructor(
		userDataDir: string,
		composePath: string,
		options?: { getProxyEnv?: () => Promise<Record<string, string>> },
	) {
		this.#userDataDir = userDataDir;
		this.#composePath = composePath;
		this.#getProxyEnv = options?.getProxyEnv;
	}

	async getStatus(): Promise<LocalDockerStatus> {
		const runtime = await this.#detectRuntime();
		if (!runtime) {
			return {
				available: false,
				running: false,
				runtime: null,
				hostUrl: null,
				pairingCode: null,
				imageReady: false,
				error: "Docker or Podman is not running or not installed.",
			};
		}
		const [desktopOk, controlOk, localDesktopOk, localControlOk, running, pairingCode] = await Promise.all([
			this.#hasImage(runtime, DEFAULT_DESKTOP_IMAGE),
			this.#hasImage(runtime, DEFAULT_CONTROL_IMAGE),
			this.#hasImage(runtime, LOCAL_DESKTOP_IMAGE),
			this.#hasImage(runtime, LOCAL_CONTROL_IMAGE),
			this.#isHostRunning(runtime),
			this.#readPairingCode(runtime),
		]);
		return {
			available: true,
			running,
			runtime,
			hostUrl: running ? LOCAL_HOST_URL : null,
			pairingCode,
			imageReady: (desktopOk || localDesktopOk) && (controlOk || localControlOk),
			error: null,
		};
	}

	async start(): Promise<LocalDockerStatus> {
		const runtime = await this.#detectRuntime();
		if (!runtime) throw new Error("Docker is not available. Start Docker Desktop or OrbStack first.");
		if (!existsSync(this.#composePath)) {
			throw new Error(`Bot Host compose file not found at ${this.#composePath}.`);
		}
		const token = await this.#ensureToken();
		const [hasLocalControl, hasLocalDesktop, dockerSock, proxyEnv] = await Promise.all([
			this.#hasImage(runtime, LOCAL_CONTROL_IMAGE),
			this.#hasImage(runtime, LOCAL_DESKTOP_IMAGE),
			this.#resolveDockerSocket(runtime),
			this.#resolveContainerProxyEnv(),
		]);
		// Ensure isolated `omp-bot` bridge exists even when compose skips unused networks (#17).
		await this.#ensureBotNetwork(runtime);
		const controlImage = hasLocalControl ? LOCAL_CONTROL_IMAGE : DEFAULT_CONTROL_IMAGE;
		const desktopImage = hasLocalDesktop ? LOCAL_DESKTOP_IMAGE : DEFAULT_DESKTOP_IMAGE;
		const overridePath = await this.#writeLocalOverride(token, controlImage, desktopImage, dockerSock, proxyEnv);
		const env = {
			...process.env,
			...proxyEnv,
			SUPERVISOR_TOKEN: token,
			OMP_BOT_CONTROL_IMAGE: controlImage,
			OMP_BOT_DESKTOP_IMAGE: desktopImage,
			...(dockerSock ? { OMP_BOT_DOCKER_SOCK: dockerSock } : {}),
		};
		await execFileAsync(
			runtime,
			["compose", "-f", this.#composePath, "-f", overridePath, "up", "-d", "supervisor", "host"],
			{
				cwd: path.dirname(this.#composePath),
				env,
				timeout: 300_000,
				windowsHide: true,
			},
		);
		// Wait briefly for host log to print its pairing code.
		for (let attempt = 0; attempt < 15; attempt++) {
			const code = await this.#readPairingCode(runtime);
			if (code) break;
			await delay(400);
		}
		return await this.getStatus();
	}

	async stop(): Promise<LocalDockerStatus> {
		const runtime = await this.#detectRuntime();
		if (!runtime) return await this.getStatus();
		const overridePath = path.join(this.#userDataDir, "local-bot-docker-override.yml");
		const args = existsSync(overridePath)
			? ["compose", "-f", this.#composePath, "-f", overridePath, "down"]
			: ["compose", "-f", this.#composePath, "down"];
		await execFileAsync(runtime, args, {
			cwd: path.dirname(this.#composePath),
			env: { ...process.env, SUPERVISOR_TOKEN: await this.#ensureToken() },
			timeout: 60_000,
			windowsHide: true,
		}).catch(() => undefined);
		return await this.getStatus();
	}

	async #detectRuntime(): Promise<"docker" | "podman" | null> {
		for (const cmd of ["docker", "podman"] as const) {
			try {
				await execFileAsync(cmd, ["info"], { timeout: 5_000, windowsHide: true });
				return cmd;
			} catch {
				// Try next runtime.
			}
		}
		return null;
	}

	async #ensureBotNetwork(runtime: "docker" | "podman"): Promise<void> {
		try {
			await execFileAsync(runtime, ["network", "inspect", "omp-bot"], { timeout: 10_000, windowsHide: true });
			return;
		} catch {
			// Network missing; create below.
		}
		if (runtime === "docker") {
			try {
				await execFileAsync(
					runtime,
					[
						"network",
						"create",
						"--driver",
						"bridge",
						"--opt",
						"com.docker.network.bridge.enable_icc=false",
						"omp-bot",
					],
					{ timeout: 15_000, windowsHide: true },
				);
				return;
			} catch {
				// Fall back to plain bridge (rootless / custom drivers / Colima / Podman shim).
			}
		}
		await execFileAsync(runtime, ["network", "create", "omp-bot"], {
			timeout: 15_000,
			windowsHide: true,
		}).catch(() => undefined);
	}

	async #resolveDockerSocket(runtime: "docker" | "podman"): Promise<string | null> {
		// On Windows Docker Desktop / Rancher Desktop, Linux containers mount /var/run/docker.sock via the VM.
		if (process.platform === "win32") return "/var/run/docker.sock";
		const envHost = process.env.DOCKER_HOST?.trim();
		if (envHost?.startsWith("unix://")) {
			const sock = envHost.slice("unix://".length);
			if (sock && existsSync(sock)) return sock;
		}
		try {
			if (runtime === "docker") {
				const { stdout } = await execFileAsync(
					"docker",
					["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
					{ timeout: 5_000, windowsHide: true },
				);
				const endpoint = stdout.trim();
				if (endpoint.startsWith("unix://")) {
					const sock = endpoint.slice("unix://".length);
					if (sock && existsSync(sock)) return sock;
				}
			} else {
				const { stdout } = await execFileAsync("podman", ["info", "--format", "{{.Host.RemoteSocket.Path}}"], {
					timeout: 5_000,
					windowsHide: true,
				});
				const sock = stdout.trim();
				if (sock && existsSync(sock)) return sock;
			}
		} catch {
			// Fall back to default socket.
		}
		return "/var/run/docker.sock";
	}

	async #resolveContainerProxyEnv(): Promise<Record<string, string>> {
		const raw: Record<string, string | undefined> = this.#getProxyEnv
			? await this.#getProxyEnv().catch((): Record<string, string> => ({}))
			: {};
		const out: Record<string, string> = {};
		for (const key of CONTAINER_PROXY_KEYS) {
			const value = raw[key] ?? process.env[key];
			if (!value?.trim()) continue;
			out[key] =
				key === "NO_PROXY" || key === "no_proxy" ? value.trim() : rewriteLoopbackProxyForContainer(value.trim());
		}
		return out;
	}

	async #hasImage(runtime: "docker" | "podman", image: string): Promise<boolean> {
		try {
			await execFileAsync(runtime, ["image", "inspect", image], { timeout: 5_000, windowsHide: true });
			return true;
		} catch {
			return false;
		}
	}

	async #isHostRunning(runtime: "docker" | "podman"): Promise<boolean> {
		try {
			const { stdout } = await execFileAsync(
				runtime,
				["ps", "--filter", "label=com.docker.compose.service=host", "--format", "{{.State}}"],
				{ timeout: 5_000, windowsHide: true },
			);
			return stdout.toLowerCase().includes("running");
		} catch {
			return false;
		}
	}

	async #readPairingCode(runtime: "docker" | "podman"): Promise<string | null> {
		try {
			const { stdout } = await execFileAsync(
				runtime,
				["compose", "-f", this.#composePath, "logs", "--tail=80", "host"],
				{
					cwd: path.dirname(this.#composePath),
					env: { ...process.env, SUPERVISOR_TOKEN: "read" },
					timeout: 5_000,
					windowsHide: true,
				},
			);
			let latest: string | null = null;
			for (const match of stdout.matchAll(/pairing code ([A-Z0-9]{6,16})/g)) {
				if (match[1]) latest = match[1];
			}
			return latest;
		} catch {
			return null;
		}
	}

	async #ensureToken(): Promise<string> {
		const file = path.join(this.#userDataDir, "local-bot-docker.json");
		if (existsSync(file)) {
			try {
				const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<PersistedDockerConfig>;
				if (typeof parsed.token === "string" && parsed.token.length >= 16) return parsed.token;
			} catch {
				// Regenerate corrupted token file.
			}
		}
		const token = randomBytes(24).toString("hex");
		await fs.mkdir(this.#userDataDir, { recursive: true });
		await fs.writeFile(file, JSON.stringify({ token }), { encoding: "utf8", mode: 0o600 });
		return token;
	}

	async #writeLocalOverride(
		token: string,
		controlImage: string,
		desktopImage: string,
		dockerSock: string | null,
		proxyEnv: Record<string, string>,
	): Promise<string> {
		const seedDir = path.join(this.#userDataDir, "agent-seed");
		const hasSeed = await materializeLocalAgentSeedDir(seedDir);
		const proxyLines = Object.entries(proxyEnv).map(([k, v]) => `      ${k}: ${JSON.stringify(v)}`);
		// Mount agent-seed into supervisor via Compose volume (handles Windows C:\ paths & non-1000 Linux UIDs)
		// and let supervisor copy writable files (including auth.json) into bot containers via `docker exec`.
		const supervisorVolumes: string[] = [];
		if (dockerSock && dockerSock !== "/var/run/docker.sock") {
			supervisorVolumes.push(`      - ${JSON.stringify(`${dockerSock}:/var/run/docker.sock`)}`);
		}
		if (hasSeed) {
			supervisorVolumes.push(`      - ${JSON.stringify(`${seedDir}:/omp-seed:ro`)}`);
		}
		const lines = [
			"services:",
			"  supervisor:",
			`    image: ${JSON.stringify(controlImage)}`,
			"    environment:",
			`      SUPERVISOR_TOKEN: ${JSON.stringify(token)}`,
			`      OMP_BOT_IMAGE: ${JSON.stringify(desktopImage)}`,
			...(hasSeed ? ['      OMP_BOT_AGENT_SEED_DIR: "/omp-seed"'] : []),
			...proxyLines,
			...(supervisorVolumes.length > 0 ? ["    volumes:", ...supervisorVolumes] : []),
			"  host:",
			`    image: ${JSON.stringify(controlImage)}`,
			"    ports:",
			'      - "127.0.0.1:8080:8080"',
			"    environment:",
			`      SUPERVISOR_TOKEN: ${JSON.stringify(token)}`,
			`      OMP_BOT_IMAGE: ${JSON.stringify(desktopImage)}`,
			...proxyLines,
		];
		const target = path.join(this.#userDataDir, "local-bot-docker-override.yml");
		await fs.mkdir(this.#userDataDir, { recursive: true });
		await fs.writeFile(target, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
		return target;
	}
}
