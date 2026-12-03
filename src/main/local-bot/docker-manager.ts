import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { LocalDockerStatus } from "../../shared/bot-protocol";
import { materializeLocalAgentSeedDir } from "./agent-seed";

const execFileAsync = promisify(execFile);

const LOCAL_HOST_URL = "http://127.0.0.1:8080";
const DEFAULT_CONTROL_IMAGE = process.env.OMP_BOT_CONTROL_IMAGE || "ghcr.io/nornzach/omp-bot-control:latest";
const DEFAULT_DESKTOP_IMAGE = process.env.OMP_BOT_DESKTOP_IMAGE || "ghcr.io/nornzach/omp-bot-desktop:latest";
const LOCAL_CONTROL_IMAGE = "omp-bot-control:local";
const LOCAL_DESKTOP_IMAGE = "omp-bot-desktop:local";

interface PersistedDockerConfig {
	token: string;
}

export class LocalDockerManager {
	readonly #userDataDir: string;
	readonly #composePath: string;

	constructor(userDataDir: string, composePath: string) {
		this.#userDataDir = userDataDir;
		this.#composePath = composePath;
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
		const [hasLocalControl, hasLocalDesktop] = await Promise.all([
			this.#hasImage(runtime, LOCAL_CONTROL_IMAGE),
			this.#hasImage(runtime, LOCAL_DESKTOP_IMAGE),
		]);
		const controlImage = hasLocalControl ? LOCAL_CONTROL_IMAGE : DEFAULT_CONTROL_IMAGE;
		const desktopImage = hasLocalDesktop ? LOCAL_DESKTOP_IMAGE : DEFAULT_DESKTOP_IMAGE;
		const overridePath = await this.#writeLocalOverride(token, controlImage, desktopImage);
		const env = {
			...process.env,
			SUPERVISOR_TOKEN: token,
			OMP_BOT_CONTROL_IMAGE: controlImage,
			OMP_BOT_DESKTOP_IMAGE: desktopImage,
		};
		await execFileAsync(
			runtime,
			["compose", "-f", this.#composePath, "-f", overridePath, "up", "-d", "supervisor", "host"],
			{
				cwd: path.dirname(this.#composePath),
				env,
				timeout: 300_000,
			},
		);
		// Wait briefly for host log to print its pairing code.
		for (let attempt = 0; attempt < 15; attempt++) {
			const code = await this.#readPairingCode(runtime);
			if (code) break;
			await new Promise(resolve => setTimeout(resolve, 400));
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
		}).catch(() => undefined);
		return await this.getStatus();
	}

	async #detectRuntime(): Promise<"docker" | "podman" | null> {
		for (const cmd of ["docker", "podman"] as const) {
			try {
				await execFileAsync(cmd, ["info"], { timeout: 5_000 });
				return cmd;
			} catch {
				// Try next runtime.
			}
		}
		return null;
	}

	async #hasImage(runtime: "docker" | "podman", image: string): Promise<boolean> {
		try {
			await execFileAsync(runtime, ["image", "inspect", image], { timeout: 5_000 });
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
				{ timeout: 5_000 },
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
				{ cwd: path.dirname(this.#composePath), env: { ...process.env, SUPERVISOR_TOKEN: "read" }, timeout: 5_000 },
			);
			const match = /pairing code ([A-Z0-9]{6})/.exec(stdout);
			return match?.[1] ?? null;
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

	async #writeLocalOverride(token: string, controlImage: string, desktopImage: string): Promise<string> {
		const authFile = path.join(homedir(), ".omp", "agent", "auth.json");
		const hasAuth = existsSync(authFile);
		const seedDir = path.join(this.#userDataDir, "agent-seed");
		const hasSeed = await materializeLocalAgentSeedDir(seedDir);
		const lines = [
			"services:",
			"  supervisor:",
			`    image: "${controlImage}"`,
			"    environment:",
			`      SUPERVISOR_TOKEN: "${token}"`,
			`      OMP_BOT_IMAGE: "${desktopImage}"`,
			...(hasAuth ? [`      OMP_BOT_AUTH_FILE: "${authFile}"`] : []),
			...(hasSeed ? [`      OMP_BOT_AGENT_SEED_DIR: "${seedDir}"`] : []),
			"  host:",
			`    image: "${controlImage}"`,
			"    ports:",
			'      - "127.0.0.1:8080:8080"',
			"    environment:",
			`      SUPERVISOR_TOKEN: "${token}"`,
			`      OMP_BOT_IMAGE: "${desktopImage}"`,
		];
		const target = path.join(this.#userDataDir, "local-bot-docker-override.yml");
		await fs.mkdir(this.#userDataDir, { recursive: true });
		await fs.writeFile(target, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
		return target;
	}
}
