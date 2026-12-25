import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { DEFAULT_BOT_HOST_PORT } from "../../shared/bot-host-url";
import type {
	RemoteDeployBackendChoice,
	RemoteDeployPhase,
	RemoteDeployProgress,
	RemoteDeployRequest,
	RemoteDeployResult,
	RemoteHostBackend,
	RemotePreflightCheck,
	RemotePreflightReport,
	RemotePreflightSummary,
} from "../../shared/bot-protocol";
import { buildLocalAgentSeedTarGzBase64 } from "./agent-seed";

export { formatSshTarget, parseSshTarget } from "../../shared/ssh-target";

const HOST_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,252}|:[0-9A-Fa-f:.]{1,45})$/;
const USER_PATTERN = /^[a-z_][a-z0-9._-]{0,63}$/i;
const SAFE_DIR_PATTERN = /^(?:~\/|[A-Za-z0-9_./])[A-Za-z0-9_./-]{0,199}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._+/=-]{8,512}$/;
const SAFE_IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{1,200}$/;
const PAIRING_CODE_PATTERN = /^OMP_BOT_PAIRING_CODE=([A-Z0-9]{6,16})$/;
const HOST_URL_PATTERN = /^OMP_BOT_HOST_URL=(https?:\/\/\S+)$/;
const BACKEND_PATTERN = /^OMP_BOT_BACKEND=(native|docker)$/;
const PREFLIGHT_JSON_PATTERN = /^OMP_BOT_PREFLIGHT_JSON=(\{.*\})$/;
const PHASE_MARKER_PATTERN = /^\[phase:([a-z-]+)\]\s*(.*)$/;
const PREFLIGHT_TIMEOUT_MS = 35_000;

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
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(homedir(), trimmed.slice(2));
	return trimmed;
}

export interface ValidatedRemoteDeployRequest {
	host: string;
	port: number;
	username: string;
	identityFile: string | null;
	backend: RemoteDeployBackendChoice;
	exposureMode: "cloudflare-tunnel" | "direct";
	tunnelToken: string | null;
	publicUrl: string | null;
	remoteDir: string | null;
	hostPort: number | null;
	controlImage: string | null;
	desktopImage: string | null;
	syncAuth: boolean;
}

export function validateRemoteDeployRequest(req: RemoteDeployRequest): ValidatedRemoteDeployRequest {
	const rawHost = req.host.trim();
	const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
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
	const backend: RemoteDeployBackendChoice =
		req.backend === "native" || req.backend === "docker" ? req.backend : "auto";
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
		if (/[\r\n\t\s]/.test(raw)) {
			throw new Error("Public host URL must not contain whitespace or control characters.");
		}
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			throw new Error("Public host URL must be a valid http:// or https:// URL.");
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error("Public host URL must use http:// or https://.");
		}
		publicUrl = parsed.toString().replace(/\/+$/, "");
	}

	let remoteDir: string | null = null;
	if (req.remoteDir?.trim()) {
		const clean = req.remoteDir.trim();
		if (!SAFE_DIR_PATTERN.test(clean) || clean.includes("..")) {
			throw new Error("Remote install directory contains invalid characters.");
		}
		remoteDir = clean;
	}

	let hostPort: number | null = null;
	if (req.hostPort !== undefined) {
		if (!Number.isInteger(req.hostPort) || req.hostPort < 1 || req.hostPort > 65535) {
			throw new Error("Host HTTP port must be between 1 and 65535.");
		}
		hostPort = req.hostPort;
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
		backend,
		exposureMode,
		tunnelToken: exposureMode === "cloudflare-tunnel" ? tunnelToken : null,
		publicUrl,
		remoteDir,
		hostPort,
		controlImage,
		desktopImage,
		syncAuth: req.syncAuth !== false,
	};
}

export function buildSshDeployArgs(
	validated: ValidatedRemoteDeployRequest,
	options?: { preflightOnly?: boolean },
): string[] {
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
	if (validated.backend !== "auto") remoteFlags.push("--backend", validated.backend);
	if (validated.remoteDir) remoteFlags.push("--dir", validated.remoteDir);
	if (validated.publicUrl) remoteFlags.push("--public-url", validated.publicUrl);
	if (validated.hostPort) {
		const bindHost = validated.exposureMode === "direct" ? "0.0.0.0" : "127.0.0.1";
		remoteFlags.push("--bind", `${bindHost}:${validated.hostPort}`);
	}
	if (validated.controlImage) remoteFlags.push("--control-image", validated.controlImage);
	if (validated.desktopImage) remoteFlags.push("--desktop-image", validated.desktopImage);
	if (options?.preflightOnly) remoteFlags.push("--preflight-only");

	// Pass flags via bash -s -- ... using single-quoted literals (every value was already allowlist-validated).
	// Sensitive tunnel tokens are injected via stdin env preamble rather than CLI argv so they never leak in `ps`.
	const quotedFlags = remoteFlags.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
	sshArgs.push(`bash -s -- ${quotedFlags}`);
	return sshArgs;
}

interface RawRemotePreflightPayload {
	ok?: boolean;
	summary?: RemotePreflightSummary;
	checks?: RemotePreflightCheck[];
}

function classifySshFailure(
	validated: ValidatedRemoteDeployRequest,
	stderrText: string,
	exitCode: number | null,
): RemotePreflightCheck {
	const trimmed = stderrText.trim();
	const lower = trimmed.toLowerCase();

	if (lower.includes("permission denied")) {
		return {
			id: "ssh",
			status: "fail",
			title: "SSH Connection & Authentication",
			detail: `Authentication failed for ${validated.username}@${validated.host}:${validated.port}.`,
			remediation: validated.identityFile
				? `Verify that ${validated.identityFile} is authorized in ~/.ssh/authorized_keys for '${validated.username}'.`
				: `Add your SSH public key to ~/.ssh/authorized_keys on ${validated.host}, run ssh-add, or specify an SSH private key path.`,
		};
	}
	if (lower.includes("connection refused")) {
		return {
			id: "ssh",
			status: "fail",
			title: "SSH Connection & Authentication",
			detail: `SSH connection refused by ${validated.host}:${validated.port}.`,
			remediation: `Verify sshd is running on port ${validated.port} and firewall / Tailscale ACLs allow SSH.`,
		};
	}
	if (lower.includes("timed out") || lower.includes("no route to host") || lower.includes("network is unreachable")) {
		return {
			id: "ssh",
			status: "fail",
			title: "SSH Connection & Authentication",
			detail: `Could not reach ${validated.host}:${validated.port} (${trimmed || "connection timed out"}).`,
			remediation: "Check the host IP/hostname, VPN/Tailscale connection, and firewall rules.",
		};
	}
	if (lower.includes("could not resolve hostname") || lower.includes("name or service not known")) {
		return {
			id: "ssh",
			status: "fail",
			title: "SSH Connection & Authentication",
			detail: `Could not resolve hostname '${validated.host}'.`,
			remediation: "Check the hostname spelling or use the server's IP / Tailscale IP directly.",
		};
	}
	if (lower.includes("host key verification failed")) {
		return {
			id: "ssh",
			status: "fail",
			title: "SSH Connection & Authentication",
			detail: `SSH host key mismatch for ${validated.host}.`,
			remediation: `Inspect the host fingerprint and clean stale entries with: ssh-keygen -R ${validated.host}`,
		};
	}
	if (
		lower.includes("'bash' is not recognized") ||
		lower.includes("bash: command not found") ||
		lower.includes("bash: not found")
	) {
		return {
			id: "os",
			status: "fail",
			title: "Host OS & Architecture",
			detail: "Remote host does not provide a Linux/macOS bash shell.",
			remediation: "Remote Bot Host requires a Linux or macOS host (amd64 / arm64).",
		};
	}
	const probeCmd = validated.backend === "native" ? "uname -a" : "docker info";
	return {
		id: "ssh",
		status: "fail",
		title: "SSH Connection & Authentication",
		detail: trimmed || `SSH preflight exited with code ${exitCode ?? "unknown"}.`,
		remediation: `Verify connectivity with: ssh -p ${validated.port} ${validated.username}@${validated.host} "${probeCmd}"`,
	};
}

function summarizePreflightPayload(payload: RawRemotePreflightPayload): string {
	const parts: string[] = [];
	if (payload.summary?.os) {
		parts.push(payload.summary.arch ? `${payload.summary.os} (${payload.summary.arch})` : payload.summary.os);
	}
	if (payload.summary?.dockerVersion) {
		parts.push(`Docker ${payload.summary.dockerVersion}`);
	}
	if (payload.summary?.diskFreeGb !== undefined) {
		parts.push(`${payload.summary.diskFreeGb} GB free`);
	}
	const prefix = payload.ok ? "Preflight passed" : "Preflight failed";
	return parts.length > 0 ? `${prefix}: ${parts.join(" · ")}` : `${prefix}.`;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/=]+$/;
const KILL_ESCALATION_MS = 2_000;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const MAX_DEPLOY_ERROR_CHARS = 600;

function sanitizeTerminalLine(raw: string): string {
	const stripped = raw.replace(ANSI_ESCAPE_PATTERN, "");
	if (!stripped.includes("\r")) return stripped.trim();
	const segments = stripped.split("\r");
	for (let i = segments.length - 1; i >= 0; i -= 1) {
		const candidate = segments[i]?.trim() ?? "";
		if (candidate) return candidate;
	}
	return "";
}

function summarizeDeployError(
	errorLines: readonly string[],
	code: number | null,
	signal: NodeJS.Signals | null,
): string {
	const cleaned = errorLines.map(line => line.trim()).filter(Boolean);
	const markerLines = cleaned.filter(line => line.includes("[omp-bot-host]"));
	const chosen = (markerLines.length > 0 ? markerLines : cleaned).slice(-6);
	const deduped: string[] = [];
	for (const line of chosen) {
		if (deduped.at(-1) !== line) deduped.push(line);
	}
	const joined = deduped.join("\n").trim();
	if (!joined) {
		return `SSH deployment failed (exit ${code ?? "null"}${signal ? `, ${signal}` : ""}).`;
	}
	if (joined.length <= MAX_DEPLOY_ERROR_CHARS) return joined;
	return `…${joined.slice(-(MAX_DEPLOY_ERROR_CHARS - 1)).trimStart()}`;
}

function terminateChildWithEscalation(child: ChildProcess): NodeJS.Timeout {
	try {
		child.kill("SIGTERM");
	} catch {
		// ignore already exited child
	}
	const killTimer = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore already exited child
		}
	}, KILL_ESCALATION_MS);
	killTimer.unref?.();
	return killTimer;
}

export class SshBotDeployer {
	readonly #installerScriptPath: string;
	readonly #spawnProcess: SshSpawnFn;
	readonly #onProgress: ((progress: RemoteDeployProgress) => void) | undefined;
	#activeChild: ChildProcess | null = null;
	#activePreflightChild: ChildProcess | null = null;
	#deploying = false;
	#deploySeq = 0;
	#activeCancelRun: (() => void) | null = null;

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
		this.#activeCancelRun?.();
	}

	async preflight(request: RemoteDeployRequest): Promise<RemotePreflightReport> {
		const validated = validateRemoteDeployRequest(request);
		if (!existsSync(this.#installerScriptPath)) {
			throw new Error(`Remote installer script not found at ${this.#installerScriptPath}.`);
		}
		const scriptBody = await fs.readFile(this.#installerScriptPath, "utf8");
		const sshArgs = buildSshDeployArgs(validated, { preflightOnly: true });
		if (this.#activePreflightChild) {
			terminateChildWithEscalation(this.#activePreflightChild);
			this.#activePreflightChild = null;
		}
		const child = this.#spawnProcess("ssh", sshArgs);
		this.#activePreflightChild = child;

		const deferred = Promise.withResolvers<RemotePreflightReport>();
		let stdoutBuf = "";
		let stderrText = "";
		let parsedPayload: RawRemotePreflightPayload | null = null;
		let timedOut = false;
		let settled = false;
		let killTimer: NodeJS.Timeout | null = null;

		const cleanup = () => {
			clearTimeout(timer);
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = null;
			}
			if (this.#activePreflightChild === child) {
				this.#activePreflightChild = null;
			}
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killTimer = terminateChildWithEscalation(child);
		}, PREFLIGHT_TIMEOUT_MS);

		const handleStdoutLine = (rawLine: string) => {
			const line = rawLine.trim();
			if (!line) return;
			const match = PREFLIGHT_JSON_PATTERN.exec(line);
			if (match?.[1]) {
				try {
					parsedPayload = JSON.parse(match[1]) as RawRemotePreflightPayload;
				} catch {
					// keep null; handled on close
				}
			}
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString("utf8");
			const parts = stdoutBuf.split(/\r?\n/);
			stdoutBuf = parts.pop() ?? "";
			for (const part of parts) handleStdoutLine(part);
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderrText += chunk.toString("utf8");
		});

		child.on("error", err => {
			cleanup();
			if (settled) return;
			settled = true;
			const isNoSsh = (err as NodeJS.ErrnoException).code === "ENOENT";
			const check: RemotePreflightCheck = {
				id: "ssh",
				status: "fail",
				title: "SSH Connection & Authentication",
				detail: isNoSsh ? "OpenSSH client ('ssh') was not found on PATH." : err.message,
				remediation: isNoSsh
					? "Install OpenSSH client so omp can connect to the remote host."
					: "Check local SSH configuration and retry.",
			};
			deferred.resolve({
				ok: false,
				checkedAt: Date.now(),
				host: validated.host,
				port: validated.port,
				username: validated.username,
				exposureMode: validated.exposureMode,
				summary: {},
				checks: [check],
			});
		});

		child.on("close", code => {
			cleanup();
			if (settled) return;
			settled = true;
			if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);

			if (timedOut) {
				deferred.resolve({
					ok: false,
					checkedAt: Date.now(),
					host: validated.host,
					port: validated.port,
					username: validated.username,
					exposureMode: validated.exposureMode,
					summary: {},
					checks: [
						{
							id: "ssh",
							status: "fail",
							title: "SSH Connection & Authentication",
							detail: `Preflight timed out while connecting to ${validated.host}:${validated.port}.`,
							remediation:
								"Check network connectivity, Tailscale/VPN status, and outbound HTTPS from the remote host.",
						},
					],
				});
				return;
			}

			if (parsedPayload && Array.isArray(parsedPayload.checks)) {
				const sshCheck: RemotePreflightCheck = {
					id: "ssh",
					status: "pass",
					title: "SSH Connection & Authentication",
					detail: `Connected to ${validated.username}@${validated.host}:${validated.port}`,
				};
				const checks = [sshCheck, ...parsedPayload.checks];
				const ok = checks.every(item => item.status !== "fail");
				deferred.resolve({
					ok,
					checkedAt: Date.now(),
					host: validated.host,
					port: validated.port,
					username: validated.username,
					exposureMode: validated.exposureMode,
					summary: parsedPayload.summary ?? {},
					checks,
				});
				return;
			}

			const failureCheck = classifySshFailure(validated, stderrText, code);
			deferred.resolve({
				ok: false,
				checkedAt: Date.now(),
				host: validated.host,
				port: validated.port,
				username: validated.username,
				exposureMode: validated.exposureMode,
				summary: {},
				checks: [failureCheck],
			});
		});

		const stdinPayload = validated.tunnelToken
			? `export CLOUDFLARED_TUNNEL_TOKEN='${validated.tunnelToken.replaceAll("'", "'\\''")}'\n${scriptBody}`
			: scriptBody;

		child.stdin?.on("error", () => {});
		try {
			child.stdin?.write(stdinPayload);
			child.stdin?.end();
		} catch {
			// close/error handler will settle the promise
		}

		return await deferred.promise;
	}

	async deploy(request: RemoteDeployRequest): Promise<RemoteDeployResult> {
		if (this.#deploying || this.#activeChild) {
			throw new Error("A remote deployment is already in progress.");
		}
		const validated = validateRemoteDeployRequest(request);
		if (!existsSync(this.#installerScriptPath)) {
			throw new Error(`Remote installer script not found at ${this.#installerScriptPath}.`);
		}

		this.#deploying = true;
		const runId = ++this.#deploySeq;
		let runCancelled = false;
		let killTimer: NodeJS.Timeout | null = null;
		let spawnedChild: ChildProcess | null = null;

		const clearKillTimer = () => {
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = null;
			}
		};

		const emitIfActive = (phase: RemoteDeployPhase, message: string) => {
			if (runId === this.#deploySeq) {
				this.#emitProgress(phase, message);
			}
		};

		const cancelRun = () => {
			runCancelled = true;
			if (spawnedChild) {
				clearKillTimer();
				killTimer = terminateChildWithEscalation(spawnedChild);
				if (this.#activeChild === spawnedChild) {
					this.#activeChild = null;
				}
			}
			if (this.#deploySeq === runId) {
				this.#deploying = false;
			}
		};
		this.#activeCancelRun = cancelRun;

		try {
			const scriptBody = await fs.readFile(this.#installerScriptPath, "utf8");
			const preambleLines: string[] = [];
			if (validated.tunnelToken) {
				preambleLines.push(`export CLOUDFLARED_TUNNEL_TOKEN='${validated.tunnelToken.replaceAll("'", "'\\''")}'`);
			}
			if (validated.syncAuth) {
				const seedTarGzB64 = await buildLocalAgentSeedTarGzBase64(undefined, {
					includeMcpSecrets: true,
					includePlugins: true,
				});
				if (seedTarGzB64) {
					const cleanSeed = seedTarGzB64.replace(/\s+/g, "");
					if (cleanSeed && BASE64_PATTERN.test(cleanSeed)) {
						// Non-exported shell variable avoids Linux MAX_ARG_STRLEN limits and keeps credentials out of child env.
						preambleLines.push(`OMP_BOT_AGENT_SEED_TGZ_B64='${cleanSeed}'`);
					}
				}
			}
			const stdinPayload = preambleLines.length > 0 ? `${preambleLines.join("\n")}\n${scriptBody}` : scriptBody;

			if (runCancelled) {
				emitIfActive("error", "Remote deployment cancelled.");
				throw new Error("Remote deployment cancelled.");
			}
			const sshArgs = buildSshDeployArgs(validated);

			let currentPhase: RemoteDeployPhase = "connecting";
			emitIfActive(currentPhase, `Connecting to ${validated.username}@${validated.host}:${validated.port}…`);

			const child = this.#spawnProcess("ssh", sshArgs);
			spawnedChild = child;
			this.#activeChild = child;

			const deferred = Promise.withResolvers<RemoteDeployResult>();
			let settled = false;
			let hostUrl = validated.publicUrl ?? "";
			let pairingCode = "";
			let detectedBackend: RemoteHostBackend | undefined;
			let stdoutBuf = "";
			let stderrBuf = "";
			const errorLines: string[] = [];

			const handleLine = (rawLine: string, isErr: boolean) => {
				const line = sanitizeTerminalLine(rawLine);
				if (!line) return;

				const preflightMatch = PREFLIGHT_JSON_PATTERN.exec(line);
				if (preflightMatch?.[1]) {
					try {
						const parsed = JSON.parse(preflightMatch[1]) as RawRemotePreflightPayload;
						emitIfActive(currentPhase, summarizePreflightPayload(parsed));
					} catch {
						// ignore malformed preflight line during deploy
					}
					return;
				}

				const urlMatch = HOST_URL_PATTERN.exec(line);
				if (urlMatch?.[1]) {
					const emitted = urlMatch[1];
					if (validated.exposureMode === "direct" && !validated.publicUrl) {
						let emittedHost = "";
						let port = String(validated.hostPort ?? DEFAULT_BOT_HOST_PORT);
						try {
							const parsed = new URL(emitted);
							emittedHost = parsed.hostname.toLowerCase();
							port = parsed.port || port;
						} catch {
							// fall back to configured or default host port
						}
						// Keep emitted LAN/Tailscale IP when SSH host is an alias from ~/.ssh/config (no dots/colons).
						const isIpOrFqdn = validated.host.includes(".") || validated.host.includes(":");
						const emittedIsLoopback =
							!emittedHost ||
							emittedHost === "127.0.0.1" ||
							emittedHost === "localhost" ||
							emittedHost === "::1" ||
							emittedHost === "[::1]";
						if (isIpOrFqdn || emittedIsLoopback) {
							const formattedHost = validated.host.includes(":") ? `[${validated.host}]` : validated.host;
							hostUrl = `http://${formattedHost}:${port}`;
						} else {
							hostUrl = emitted;
						}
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
				const backendMatch = BACKEND_PATTERN.exec(line);
				if (backendMatch?.[1] === "native" || backendMatch?.[1] === "docker") {
					detectedBackend = backendMatch[1];
					return;
				}

				const phaseMatch = PHASE_MARKER_PATTERN.exec(line);
				if (phaseMatch?.[1] && phaseMatch[1] in PHASE_PERCENT) {
					currentPhase = phaseMatch[1] as RemoteDeployPhase;
					emitIfActive(currentPhase, phaseMatch[2] || line);
					return;
				}

				if (isErr) errorLines.push(line);
				emitIfActive(currentPhase, line);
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
				clearKillTimer();
				if (this.#activeChild === child) this.#activeChild = null;
				if (settled) return;
				settled = true;
				const msg =
					(err as NodeJS.ErrnoException).code === "ENOENT"
						? "OpenSSH client ('ssh') was not found on PATH."
						: err.message;
				emitIfActive("error", msg);
				deferred.reject(new Error(msg));
			});

			child.on("close", (code, signal) => {
				clearKillTimer();
				if (stdoutBuf.trim()) handleLine(stdoutBuf, false);
				if (stderrBuf.trim()) handleLine(stderrBuf, true);
				if (this.#activeChild === child) this.#activeChild = null;
				if (settled) return;
				settled = true;

				if (runCancelled) {
					emitIfActive("error", "Remote deployment cancelled.");
					deferred.reject(new Error("Remote deployment cancelled."));
					return;
				}
				if (code !== 0) {
					const detail = summarizeDeployError(errorLines, code, signal);
					emitIfActive("error", detail);
					deferred.reject(new Error(detail));
					return;
				}
				if (!hostUrl || !pairingCode) {
					const msg = "Deployment finished but did not return both Host URL and pairing code.";
					emitIfActive("error", msg);
					deferred.reject(new Error(msg));
					return;
				}
				emitIfActive("done", `Ready at ${hostUrl}`);
				deferred.resolve({
					hostUrl,
					pairingCode,
					exposureMode: validated.exposureMode,
					...(detectedBackend ? { backend: detectedBackend } : {}),
				});
			});

			// Prevent uncaught EPIPE if ssh closes stdin early (e.g. auth failure or host refused).
			child.stdin?.on("error", () => {});
			try {
				child.stdin?.write(stdinPayload);
				child.stdin?.end();
			} catch {
				// close/error handler will settle the promise
			}

			return await deferred.promise;
		} finally {
			clearKillTimer();
			if (this.#activeCancelRun === cancelRun) {
				this.#activeCancelRun = null;
			}
			if (this.#deploySeq === runId) {
				this.#deploying = false;
			}
		}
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
