import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import type {
	RemoteDeployPhase,
	RemoteDeployProgress,
	RemoteDeployRequest,
	RemoteDeployResult,
} from "../../shared/bot-protocol";

const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const USER_PATTERN = /^[a-z_][a-z0-9._-]{0,63}$/i;
const SAFE_DIR_PATTERN = /^[A-Za-z0-9_./~-]{1,200}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._=-]{8,512}$/;
const SAFE_IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{1,200}$/;
const PAIRING_CODE_PATTERN = /^OMP_BOT_PAIRING_CODE=([A-Z0-9]{6})$/;
const HOST_URL_PATTERN = /^OMP_BOT_HOST_URL=(https?:\/\/\S+)$/;
const PHASE_MARKER_PATTERN = /^\[phase:([a-z-]+)\]\s*(.*)$/;

const PHASE_PERCENT: Record<RemoteDeployPhase, number> = {
	connecting: 10,
	"checking-docker": 25,
	"uploading-config": 40,
	"pulling-images": 65,
	"starting-services": 82,
	"waiting-tunnel": 92,
	done: 100,
	error: 100,
};

export type SshSpawnFn = (command: string, args: string[]) => ChildProcess;

export interface SshBotDeployerOptions {
	installerScriptPath: string;
	spawnProcess?: SshSpawnFn;
	onProgress?: (progress: RemoteDeployProgress) => void;
}

export function expandTildePath(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return path.join(homedir(), trimmed.slice(2));
	return trimmed;
}

export interface ValidatedRemoteDeployRequest {
	host: string;
	port: number;
	username: string;
	identityFile: string | null;
	exposureMode: "cloudflare-tunnel" | "direct";
	tunnelToken: string | null;
	publicUrl: string | null;
	remoteDir: string | null;
	controlImage: string | null;
	desktopImage: string | null;
}

export function validateRemoteDeployRequest(req: RemoteDeployRequest): ValidatedRemoteDeployRequest {
	const host = req.host.trim();
	if (!host || host.startsWith("-") || !HOST_PATTERN.test(host)) {
		throw new Error("Invalid SSH host or IP address.");
	}
	const port = req.port ?? 22;
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("SSH port must be between 1 and 65535.");
	}
	const username = req.username.trim();
	if (!username || username.startsWith("-") || !USER_PATTERN.test(username)) {
		throw new Error("Invalid SSH username.");
	}
	let identityFile: string | null = null;
	if (req.identityFile?.trim()) {
		const expanded = expandTildePath(req.identityFile);
		if (!existsSync(expanded)) {
			throw new Error(`SSH private key not found: ${req.identityFile.trim()}`);
		}
		identityFile = expanded;
	}
	const exposureMode = req.exposureMode === "direct" ? "direct" : "cloudflare-tunnel";

	let tunnelToken: string | null = null;
	if (req.tunnelToken?.trim()) {
		const clean = req.tunnelToken.trim();
		if (!SAFE_TOKEN_PATTERN.test(clean)) {
			throw new Error("Cloudflare Tunnel token contains unsupported characters.");
		}
		tunnelToken = clean;
	}

	let publicUrl: string | null = null;
	if (req.publicUrl?.trim()) {
		const raw = req.publicUrl.trim().replace(/\/+$/, "");
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			throw new Error("Public host URL must be a valid http:// or https:// URL.");
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error("Public host URL must use http:// or https://.");
		}
		publicUrl = raw;
	}

	let remoteDir: string | null = null;
	if (req.remoteDir?.trim()) {
		const clean = req.remoteDir.trim();
		if (!SAFE_DIR_PATTERN.test(clean) || clean.includes("..")) {
			throw new Error("Remote install directory contains invalid characters.");
		}
		remoteDir = clean;
	}

	let controlImage: string | null = null;
	if (req.controlImage?.trim()) {
		const clean = req.controlImage.trim();
		if (!SAFE_IMAGE_PATTERN.test(clean)) throw new Error("Invalid control image reference.");
		controlImage = clean;
	}

	let desktopImage: string | null = null;
	if (req.desktopImage?.trim()) {
		const clean = req.desktopImage.trim();
		if (!SAFE_IMAGE_PATTERN.test(clean)) throw new Error("Invalid desktop image reference.");
		desktopImage = clean;
	}

	return {
		host,
		port,
		username,
		identityFile,
		exposureMode,
		tunnelToken,
		publicUrl,
		remoteDir,
		controlImage,
		desktopImage,
	};
}

function isPrivateOrLoopbackHostUrl(rawUrl: string): boolean {
	try {
		const host = new URL(rawUrl).hostname;
		return (
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "::1" ||
			/^10\./.test(host) ||
			/^192\.168\./.test(host) ||
			/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
		);
	} catch {
		return false;
	}
}

export function buildSshDeployArgs(validated: ValidatedRemoteDeployRequest): string[] {
	const sshArgs: string[] = [
		"-o",
		"BatchMode=yes",
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"ServerAliveCountMax=4",
		"-o",
		"StrictHostKeyChecking=accept-new",
		"-p",
		String(validated.port),
	];
	if (validated.identityFile) {
		sshArgs.push("-i", validated.identityFile, "-o", "IdentitiesOnly=yes");
	}
	sshArgs.push("--", `${validated.username}@${validated.host}`);

	const remoteFlags: string[] = ["--mode", validated.exposureMode];
	if (validated.remoteDir) remoteFlags.push("--dir", validated.remoteDir);
	if (validated.publicUrl) remoteFlags.push("--public-url", validated.publicUrl);
	if (validated.controlImage) remoteFlags.push("--control-image", validated.controlImage);
	if (validated.desktopImage) remoteFlags.push("--desktop-image", validated.desktopImage);

	// Pass flags via bash -s -- ... using single-quoted literals (every value was already allowlist-validated).
	// Sensitive tunnel tokens are injected via stdin env preamble rather than CLI argv so they never leak in `ps`.
	const quotedFlags = remoteFlags.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
	sshArgs.push(`bash -s -- ${quotedFlags}`);
	return sshArgs;
}

export class SshBotDeployer {
	readonly #installerScriptPath: string;
	readonly #spawnProcess: SshSpawnFn;
	readonly #onProgress: ((progress: RemoteDeployProgress) => void) | undefined;
	#activeChild: ChildProcess | null = null;
	#cancelled = false;

	constructor(options: SshBotDeployerOptions) {
		this.#installerScriptPath = options.installerScriptPath;
		this.#spawnProcess =
			options.spawnProcess ??
			((cmd, args) =>
				spawn(cmd, args, {
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				}));
		this.#onProgress = options.onProgress;
	}

	cancel(): void {
		this.#cancelled = true;
		if (this.#activeChild) {
			try {
				this.#activeChild.kill("SIGTERM");
			} catch {
				// ignore already exited child
			}
			this.#activeChild = null;
		}
	}

	async deploy(request: RemoteDeployRequest): Promise<RemoteDeployResult> {
		if (this.#activeChild) {
			throw new Error("A remote deployment is already in progress.");
		}
		this.#cancelled = false;
		const validated = validateRemoteDeployRequest(request);
		if (!existsSync(this.#installerScriptPath)) {
			throw new Error(`Remote installer script not found at ${this.#installerScriptPath}.`);
		}
		const scriptBody = await fs.readFile(this.#installerScriptPath, "utf8");
		if (this.#cancelled) {
			this.#emitProgress("error", "Remote deployment cancelled.");
			throw new Error("Remote deployment cancelled.");
		}
		const sshArgs = buildSshDeployArgs(validated);

		let currentPhase: RemoteDeployPhase = "connecting";
		this.#emitProgress(currentPhase, `Connecting to ${validated.username}@${validated.host}:${validated.port}…`);

		const child = this.#spawnProcess("ssh", sshArgs);
		this.#activeChild = child;

		const deferred = Promise.withResolvers<RemoteDeployResult>();
		let hostUrl = validated.publicUrl ?? "";
		let pairingCode = "";
		let stdoutBuf = "";
		let stderrBuf = "";
		const errorLines: string[] = [];

		const handleLine = (rawLine: string, isErr: boolean) => {
			const line = rawLine.trim();
			if (!line) return;

			const urlMatch = HOST_URL_PATTERN.exec(line);
			if (urlMatch?.[1]) {
				const emitted = urlMatch[1];
				if (
					validated.exposureMode === "direct" &&
					!validated.publicUrl &&
					isPrivateOrLoopbackHostUrl(emitted) &&
					!isPrivateOrLoopbackHostUrl(`http://${validated.host}`)
				) {
					const port = new URL(emitted).port || "8080";
					hostUrl = `http://${validated.host}:${port}`;
				} else {
					hostUrl = emitted;
				}
				return;
			}
			const codeMatch = PAIRING_CODE_PATTERN.exec(line);
			if (codeMatch?.[1]) {
				pairingCode = codeMatch[1];
				return;
			}

			const phaseMatch = PHASE_MARKER_PATTERN.exec(line);
			if (phaseMatch?.[1] && phaseMatch[1] in PHASE_PERCENT) {
				currentPhase = phaseMatch[1] as RemoteDeployPhase;
				this.#emitProgress(currentPhase, phaseMatch[2] || line);
				return;
			}

			if (isErr) errorLines.push(line);
			this.#emitProgress(currentPhase, line);
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString("utf8");
			const parts = stdoutBuf.split(/\r?\n/);
			stdoutBuf = parts.pop() ?? "";
			for (const part of parts) handleLine(part, false);
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString("utf8");
			const parts = stderrBuf.split(/\r?\n/);
			stderrBuf = parts.pop() ?? "";
			for (const part of parts) handleLine(part, true);
		});

		child.on("error", err => {
			this.#activeChild = null;
			const msg =
				(err as NodeJS.ErrnoException).code === "ENOENT"
					? "OpenSSH client ('ssh') was not found on PATH."
					: err.message;
			this.#emitProgress("error", msg);
			deferred.reject(new Error(msg));
		});

		child.on("close", (code, signal) => {
			if (stdoutBuf.trim()) handleLine(stdoutBuf, false);
			if (stderrBuf.trim()) handleLine(stderrBuf, true);
			this.#activeChild = null;

			if (this.#cancelled) {
				this.#emitProgress("error", "Remote deployment cancelled.");
				deferred.reject(new Error("Remote deployment cancelled."));
				return;
			}
			if (code !== 0) {
				const detail =
					errorLines.slice(-3).join(" ").trim() ||
					`SSH deployment failed (exit ${code ?? "null"}${signal ? `, ${signal}` : ""}).`;
				this.#emitProgress("error", detail);
				deferred.reject(new Error(detail));
				return;
			}
			if (!hostUrl || !pairingCode) {
				const msg = "Deployment finished but did not return both Host URL and pairing code.";
				this.#emitProgress("error", msg);
				deferred.reject(new Error(msg));
				return;
			}
			this.#emitProgress("done", `Ready at ${hostUrl}`);
			deferred.resolve({
				hostUrl,
				pairingCode,
				exposureMode: validated.exposureMode,
			});
		});

		const stdinPayload = validated.tunnelToken
			? `export CLOUDFLARED_TUNNEL_TOKEN='${validated.tunnelToken.replaceAll("'", "'\\''")}'\n${scriptBody}`
			: scriptBody;

		// Prevent uncaught EPIPE if ssh closes stdin early (e.g. auth failure or host refused).
		child.stdin?.on("error", () => {});
		try {
			child.stdin?.write(stdinPayload);
			child.stdin?.end();
		} catch {
			// close/error handler will settle the promise
		}

		return await deferred.promise;
	}

	#emitProgress(phase: RemoteDeployPhase, message: string): void {
		this.#onProgress?.({
			phase,
			message,
			percent: PHASE_PERCENT[phase],
			timestamp: Date.now(),
		});
	}
}
