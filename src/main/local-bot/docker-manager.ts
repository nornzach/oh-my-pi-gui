import { type ExecFileOptions, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { LocalDockerStatus } from "../../shared/bot-protocol";
import { isSupportedHttpProxyUrl, mergeNoProxy, rewriteLoopbackProxyForDocker } from "../../shared/proxy";
import { materializeLocalAgentSeedDir } from "./agent-seed";

const execFileAsync = promisify(execFile);

export type DockerExecCommand = (
	file: string,
	args: readonly string[],
	options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

const MINT_PAIRING_CODE_SCRIPT = [
	'import { BotStore } from "./src/main/bot-host/store";',
	'const store = new BotStore(process.env.OMP_BOT_DB || "/data/bot-host.db");',
	"try {",
	"  const created = store.createPairingCode(10 * 60_000);",
	"  process.stdout.write(created.code);",
	"} finally {",
	"  store.close();",
	"}",
].join(" ");
const PAIRING_CODE_RE = /^[A-Z0-9]{6,16}$/;
const MINTED_PAIRING_CODE_TTL_MS = 9 * 60_000;

const LOCAL_HOST_URL = "http://127.0.0.1:18780";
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
const INTERNAL_DOCKER_NO_PROXY =
	"127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host";

interface PersistedDockerConfig {
	token: string;
}

export class LocalDockerManager {
	readonly #userDataDir: string;
	readonly #composePath: string;
	readonly #getProxyEnv: (() => Promise<Record<string, string>>) | undefined;
	readonly #execCommand: DockerExecCommand;
	readonly #pollDelayMs: number;
	#mintedPairingCode: { code: string; expiresAt: number } | null = null;
	#startPromise: Promise<LocalDockerStatus> | null = null;

	constructor(
		userDataDir: string,
		composePath: string,
		options?: {
			getProxyEnv?: () => Promise<Record<string, string>>;
			execCommand?: DockerExecCommand;
			pollDelayMs?: number;
		},
	) {
		this.#userDataDir = userDataDir;
		this.#composePath = composePath;
		this.#getProxyEnv = options?.getProxyEnv;
		this.#pollDelayMs = options?.pollDelayMs ?? 400;
		this.#execCommand =
			options?.execCommand ??
			(async (file, args, opts) => {
				const res = await execFileAsync(file, [...args], { ...opts, encoding: "utf8" });
				return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
			});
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
		const [desktopOk, controlOk, localDesktopOk, localControlOk, running] = await Promise.all([
			this.#hasImage(runtime, DEFAULT_DESKTOP_IMAGE),
			this.#hasImage(runtime, DEFAULT_CONTROL_IMAGE),
			this.#hasImage(runtime, LOCAL_DESKTOP_IMAGE),
			this.#hasImage(runtime, LOCAL_CONTROL_IMAGE),
			this.#isHostRunning(runtime),
		]);
		const activeMinted =
			running && this.#mintedPairingCode && Date.now() < this.#mintedPairingCode.expiresAt
				? this.#mintedPairingCode.code
				: null;
		if (!running) {
			this.#mintedPairingCode = null;
		}
		const logPairingCode = running && !activeMinted ? await this.#readPairingCode(runtime) : null;
		return {
			available: true,
			running,
			runtime,
			hostUrl: running ? LOCAL_HOST_URL : null,
			pairingCode: running ? (activeMinted ?? logPairingCode) : null,
			imageReady: (desktopOk || localDesktopOk) && (controlOk || localControlOk),
			error: null,
		};
	}

	async start(): Promise<LocalDockerStatus> {
		if (this.#startPromise) return await this.#startPromise;
		const run = this.#startInternal();
		this.#startPromise = run;
		try {
			return await run;
		} finally {
			if (this.#startPromise === run) this.#startPromise = null;
		}
	}

	async #startInternal(): Promise<LocalDockerStatus> {
		const runtime = await this.#detectRuntime();
		if (!runtime) throw new Error("Docker is not available. Start Docker Desktop or OrbStack first.");
		if (!existsSync(this.#composePath)) {
			throw new Error(`Bot Host compose file not found at ${this.#composePath}.`);
		}
		const token = await this.#ensureToken();
		const [hasLocalControl, hasLocalDesktop, dockerSock, proxyEnv, hostBefore] = await Promise.all([
			this.#hasImage(runtime, LOCAL_CONTROL_IMAGE),
			this.#hasImage(runtime, LOCAL_DESKTOP_IMAGE),
			this.#resolveDockerSocket(runtime),
			this.#resolveContainerProxyEnv(),
			this.#getHostContainerInstance(runtime),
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
		await this.#execCommand(
			runtime,
			["compose", "-f", this.#composePath, "-f", overridePath, "up", "-d", "supervisor", "host"],
			{
				cwd: path.dirname(this.#composePath),
				env,
				timeout: 300_000,
				windowsHide: true,
			},
		);
		const hostAfter = await this.#getHostContainerInstance(runtime);
		const hostUnchanged = Boolean(hostBefore && hostAfter && hostBefore === hostAfter);
		let pairingCode: string | null = null;
		if (hostUnchanged) {
			// Host container stayed running unchanged — log pairing code may be expired (>10m); mint a fresh code.
			pairingCode = await this.#mintFreshPairingCode(runtime, overridePath, env);
		}
		if (!pairingCode) {
			// Wait briefly for a freshly started host container to print its startup pairing code.
			for (let attempt = 0; attempt < 15; attempt++) {
				const code = await this.#readPairingCode(runtime);
				if (code) {
					pairingCode = code;
					break;
				}
				await delay(this.#pollDelayMs);
			}
		}
		if (!pairingCode) {
			// Fallback when logs rotated or omitted the startup line.
			pairingCode = await this.#mintFreshPairingCode(runtime, overridePath, env);
		}
		const status = await this.getStatus();
		return pairingCode ? { ...status, pairingCode } : status;
	}

	async stop(): Promise<LocalDockerStatus> {
		this.#mintedPairingCode = null;
		const runtime = await this.#detectRuntime();
		if (!runtime || !existsSync(this.#composePath)) return await this.getStatus();
		const overridePath = path.join(this.#userDataDir, "local-bot-docker-override.yml");
		const args = existsSync(overridePath)
			? ["compose", "-f", this.#composePath, "-f", overridePath, "down"]
			: ["compose", "-f", this.#composePath, "down"];
		let stopErr: unknown = null;
		try {
			await this.#execCommand(runtime, args, {
				cwd: path.dirname(this.#composePath),
				env: { ...process.env, SUPERVISOR_TOKEN: await this.#ensureToken() },
				timeout: 60_000,
				windowsHide: true,
			});
		} catch (err) {
			stopErr = err;
		}
		const status = await this.getStatus();
		if (stopErr && status.running) {
			throw stopErr instanceof Error ? stopErr : new Error(String(stopErr));
		}
		return status;
	}

	async #detectRuntime(): Promise<"docker" | "podman" | null> {
		for (const cmd of ["docker", "podman"] as const) {
			try {
				await this.#execCommand(cmd, ["info"], { timeout: 15_000, windowsHide: true });
				return cmd;
			} catch {
				// Try next runtime.
			}
		}
		return null;
	}

	async #ensureBotNetwork(runtime: "docker" | "podman"): Promise<void> {
		try {
			await this.#execCommand(runtime, ["network", "inspect", "omp-bot"], { timeout: 10_000, windowsHide: true });
			return;
		} catch {
			// Network missing; create below.
		}
		if (runtime === "docker") {
			try {
				await this.#execCommand(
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
		await this.#execCommand(runtime, ["network", "create", "omp-bot"], {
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
				const { stdout } = await this.#execCommand(
					"docker",
					["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
					{ timeout: 15_000, windowsHide: true },
				);
				const endpoint = stdout.trim();
				if (endpoint.startsWith("unix://")) {
					const sock = endpoint.slice("unix://".length);
					if (sock && existsSync(sock)) return sock;
				}
			} else {
				const { stdout } = await this.#execCommand("podman", ["info", "--format", "{{.Host.RemoteSocket.Path}}"], {
					timeout: 15_000,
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
			const trimmed = value.trim();
			if (key === "NO_PROXY" || key === "no_proxy") {
				out[key] = trimmed;
				continue;
			}
			if (!isSupportedHttpProxyUrl(trimmed)) continue;
			out[key] = rewriteLoopbackProxyForDocker(trimmed).url;
		}
		const mergedNoProxy = mergeNoProxy(out.NO_PROXY, out.no_proxy, INTERNAL_DOCKER_NO_PROXY);
		out.NO_PROXY = mergedNoProxy;
		out.no_proxy = mergedNoProxy;
		return out;
	}

	async #hasImage(runtime: "docker" | "podman", image: string): Promise<boolean> {
		try {
			await this.#execCommand(runtime, ["image", "inspect", image], { timeout: 15_000, windowsHide: true });
			return true;
		} catch {
			return false;
		}
	}

	async #isHostRunning(runtime: "docker" | "podman"): Promise<boolean> {
		return Boolean(await this.#getHostContainerInstance(runtime));
	}

	async #getHostContainerInstance(runtime: "docker" | "podman"): Promise<string | null> {
		if (!existsSync(this.#composePath)) return null;
		try {
			const overridePath = path.join(this.#userDataDir, "local-bot-docker-override.yml");
			const args = [
				"compose",
				"-f",
				this.#composePath,
				...(existsSync(overridePath) ? ["-f", overridePath] : []),
				"ps",
				"-q",
				"host",
			];
			const { stdout } = await this.#execCommand(runtime, args, {
				cwd: path.dirname(this.#composePath),
				env: { ...process.env, SUPERVISOR_TOKEN: "read" },
				timeout: 15_000,
				windowsHide: true,
			});
			const id = stdout
				.split(/\r?\n/)
				.map(item => item.trim())
				.find(Boolean);
			if (!id) return null;
			const inspected = await this.#execCommand(
				runtime,
				["inspect", "-f", "{{.State.Running}}|{{.Id}}|{{.State.StartedAt}}", id],
				{
					timeout: 15_000,
					windowsHide: true,
				},
			);
			const raw = inspected.stdout.trim();
			if (raw.toLowerCase().startsWith("true|")) {
				return raw.slice("true|".length) || id;
			}
			if (raw.toLowerCase().startsWith("false|")) {
				return null;
			}
			// Fallback if mock/daemon returned Id|StartedAt without boolean prefix
			return raw || id;
		} catch {
			return null;
		}
	}

	async #mintFreshPairingCode(
		runtime: "docker" | "podman",
		overridePath: string | null,
		env: NodeJS.ProcessEnv,
	): Promise<string | null> {
		try {
			const args = [
				"compose",
				"-f",
				this.#composePath,
				...(overridePath && existsSync(overridePath) ? ["-f", overridePath] : []),
				"exec",
				"-T",
				"host",
				"bun",
				"-e",
				MINT_PAIRING_CODE_SCRIPT,
			];
			const { stdout } = await this.#execCommand(runtime, args, {
				cwd: path.dirname(this.#composePath),
				env,
				timeout: 10_000,
				windowsHide: true,
			});
			const code = stdout.trim();
			if (!PAIRING_CODE_RE.test(code)) return null;
			this.#mintedPairingCode = { code, expiresAt: Date.now() + MINTED_PAIRING_CODE_TTL_MS };
			return code;
		} catch {
			return null;
		}
	}

	async #readPairingCode(runtime: "docker" | "podman"): Promise<string | null> {
		try {
			const overridePath = path.join(this.#userDataDir, "local-bot-docker-override.yml");
			const args = [
				"compose",
				"-f",
				this.#composePath,
				...(existsSync(overridePath) ? ["-f", overridePath] : []),
				"logs",
				"--tail=80",
				"host",
			];
			const { stdout } = await this.#execCommand(runtime, args, {
				cwd: path.dirname(this.#composePath),
				env: { ...process.env, SUPERVISOR_TOKEN: "read" },
				timeout: 15_000,
				windowsHide: true,
			});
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
		await fs.chmod(file, 0o600).catch(() => undefined);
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
		await materializeLocalAgentSeedDir(seedDir, undefined, { includePlugins: true });
		// Always ensure the seed directory exists and mount it read-write (matching Remote Docker
		// install-bot-host.sh) so POST /seed/apply persists refreshed/synced credentials into /omp-seed
		// for newly created or restarted sub-bot containers instead of failing with EROFS (#177 Bug #1).
		await fs.mkdir(seedDir, { recursive: true, mode: 0o700 });
		const proxyLines = Object.entries(proxyEnv).map(([k, v]) => `      ${k}: ${JSON.stringify(v)}`);
		// Mount agent-seed into supervisor via Compose volume (handles Windows C:\ paths & non-1000 Linux UIDs)
		// and let supervisor copy writable files (including auth.json) into bot containers via `docker exec`.
		const supervisorVolumes: string[] = [];
		if (dockerSock && dockerSock !== "/var/run/docker.sock") {
			supervisorVolumes.push(`      - ${JSON.stringify(`${dockerSock}:/var/run/docker.sock`)}`);
		}
		supervisorVolumes.push(`      - ${JSON.stringify(`${seedDir}:/omp-seed`)}`);
		const lines = [
			"services:",
			"  supervisor:",
			`    image: ${JSON.stringify(controlImage)}`,
			"    environment:",
			`      SUPERVISOR_TOKEN: ${JSON.stringify(token)}`,
			`      OMP_BOT_IMAGE: ${JSON.stringify(desktopImage)}`,
			'      OMP_BOT_AGENT_SEED_DIR: "/omp-seed"',
			...proxyLines,
			...(supervisorVolumes.length > 0 ? ["    volumes:", ...supervisorVolumes] : []),
			"  host:",
			`    image: ${JSON.stringify(controlImage)}`,
			"    ports:",
			'      - "127.0.0.1:18780:8080"',
			"    environment:",
			`      SUPERVISOR_TOKEN: ${JSON.stringify(token)}`,
			`      OMP_BOT_IMAGE: ${JSON.stringify(desktopImage)}`,
			...proxyLines,
		];
		const target = path.join(this.#userDataDir, "local-bot-docker-override.yml");
		await fs.mkdir(this.#userDataDir, { recursive: true });
		await fs.writeFile(target, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
		await fs.chmod(target, 0o600).catch(() => undefined);
		return target;
	}
}
