import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { Transform } from "node:stream";
import { createGzip } from "node:zlib";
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
const SIDECAR_PROBE_PATTERN = /^OMP_SIDECAR_PROBE=([^\r\n]+)$/;
const PREFLIGHT_TIMEOUT_MS = 35_000;
const SIDECAR_PROBE_TIMEOUT_MS = 20_000;
const SIDECAR_UPLOAD_PROGRESS_INTERVAL_MS = 1_000;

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
	localSidecarPath?: string | null;
	localPlatform?: NodeJS.Platform;
	localArch?: string;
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

function shellSingleQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function normalizeTargetPlatform(raw: string): "darwin" | "linux" | null {
	const v = raw.trim().toLowerCase();
	if (v === "darwin") return "darwin";
	if (v === "linux") return "linux";
	return null;
}

function normalizeTargetArch(raw: string): "arm64" | "x64" | null {
	const v = raw.trim().toLowerCase();
	if (v === "arm64" || v === "aarch64") return "arm64";
	if (v === "x64" || v === "x86_64" || v === "amd64") return "x64";
	return null;
}

function buildSshBaseArgs(validated: ValidatedRemoteDeployRequest): string[] {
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
	return sshArgs;
}

const REMOTE_SIDECAR_PROBE_SCRIPT = [
	'DIR="$1"',
	'BACKEND="$2"',
	'case "$DIR" in "~") DIR="$HOME" ;; "~/"*) DIR="$HOME/$(printf \'%s\' "$DIR" | cut -c3-)" ;; esac',
	'OS="$(uname -s 2>/dev/null || echo unknown)"',
	'ARCH="$(uname -m 2>/dev/null || echo unknown)"',
	'RESOLVED="$BACKEND"',
	'if [ "$RESOLVED" = "auto" ]; then',
	'  if [ -f "$DIR/.env" ] && grep -Eq \'^OMP_BOT_BACKEND="?native"?\' "$DIR/.env" 2>/dev/null; then RESOLVED="native"',
	'  elif [ -f "$DIR/compose.yml" ]; then RESOLVED="docker"',
	'  elif [ "$OS" = "Darwin" ]; then RESOLVED="native"',
	'  elif ! command -v docker >/dev/null 2>&1; then RESOLVED="native"',
	'  else RESOLVED="docker"',
	"  fi",
	"fi",
	'SHA=""',
	'if [ -x "$DIR/bin/omp" ] && [ -r "$DIR/bin/omp.sha256" ]; then',
	'  SHA="$(awk \'{print $1; exit}\' "$DIR/bin/omp.sha256" 2>/dev/null || true)"',
	"fi",
	'HAS_GUNZIP="0"',
	'if command -v gunzip >/dev/null 2>&1; then HAS_GUNZIP="1"; fi',
	'printf \'OMP_SIDECAR_PROBE=%s|%s|%s|%s|%s\\n\' "$OS" "$ARCH" "$RESOLVED" "$SHA" "$HAS_GUNZIP"',
].join("\n");

const REMOTE_SIDECAR_RECEIVE_SCRIPT = [
	"set -eu",
	'DIR="$1"',
	'EXPECTED_SHA="$2"',
	'USE_GZIP="$3"',
	'case "$DIR" in "~") DIR="$HOME" ;; "~/"*) DIR="$HOME/$(printf \'%s\' "$DIR" | cut -c3-)" ;; esac',
	'mkdir -p "$DIR/bin"',
	'chmod 700 "$DIR" "$DIR/bin" 2>/dev/null || true',
	'TMP="$DIR/bin/omp.upload.$$"',
	"trap 'rm -f \"$TMP\"' EXIT",
	'if [ "$USE_GZIP" = "1" ]; then gunzip -c > "$TMP"; else cat > "$TMP"; fi',
	'ACTUAL_SHA=""',
	'if command -v shasum >/dev/null 2>&1; then ACTUAL_SHA="$(shasum -a 256 "$TMP" | awk \'{print $1}\')"',
	'elif command -v sha256sum >/dev/null 2>&1; then ACTUAL_SHA="$(sha256sum "$TMP" | awk \'{print $1}\')"',
	"fi",
	'if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then',
	'  echo "Sidecar SHA-256 mismatch after transfer (expected $EXPECTED_SHA, got $ACTUAL_SHA)" >&2',
	"  exit 1",
	"fi",
	'chmod 755 "$TMP"',
	'mv -f "$TMP" "$DIR/bin/omp"',
	'printf \'%s\\n\' "$EXPECTED_SHA" > "$DIR/bin/omp.sha256"',
	'chmod 600 "$DIR/bin/omp.sha256"',
].join("\n");

export function buildSshDeployArgs(
	validated: ValidatedRemoteDeployRequest,
	options?: { preflightOnly?: boolean },
): string[] {
	const sshArgs = buildSshBaseArgs(validated);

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
	const quotedFlags = remoteFlags.map(arg => shellSingleQuote(arg)).join(" ");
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

function normalizeShellLineEndings(script: string): string {
	return script.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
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
	readonly #localSidecarPath: string | null;
	readonly #localPlatform: NodeJS.Platform;
	readonly #localArch: string;
	readonly #spawnProcess: SshSpawnFn;
	readonly #onProgress: ((progress: RemoteDeployProgress) => void) | undefined;
	#activeChild: ChildProcess | null = null;
	#activePreflightChild: ChildProcess | null = null;
	readonly #drainingByTarget = new Map<string, Set<ChildProcess>>();
	#deploying = false;
	#deploySeq = 0;
	#activeCancelRun: (() => void) | null = null;
	#cachedSidecarDigest: { path: string; size: number; mtimeMs: number; sha256: string } | null = null;

	constructor(options: SshBotDeployerOptions) {
		this.#installerScriptPath = options.installerScriptPath;
		this.#localSidecarPath = options.localSidecarPath?.trim() || null;
		this.#localPlatform = options.localPlatform ?? process.platform;
		this.#localArch = options.localArch ?? process.arch;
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
		const scriptBody = normalizeShellLineEndings(await fs.readFile(this.#installerScriptPath, "utf8"));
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
		const targetKey = `${validated.username}@${validated.host}:${validated.port}`;
		if ((this.#drainingByTarget.get(targetKey)?.size ?? 0) > 0) {
			throw new Error("A previous deployment to this host is still shutting down; wait a moment and retry.");
		}
		if (!existsSync(this.#installerScriptPath)) {
			throw new Error(`Remote installer script not found at ${this.#installerScriptPath}.`);
		}

		this.#deploying = true;
		const runId = ++this.#deploySeq;
		let runCancelled = false;
		let killTimer: NodeJS.Timeout | null = null;
		let spawnedChild: ChildProcess | null = null;
		let activeUploadCleanup: (() => void) | null = null;

		const clearKillTimer = () => {
			if (killTimer) {
				clearTimeout(killTimer);
				killTimer = null;
			}
		};

		const trackDrainingChild = (child: ChildProcess) => {
			let bucket = this.#drainingByTarget.get(targetKey);
			if (!bucket) {
				bucket = new Set();
				this.#drainingByTarget.set(targetKey, bucket);
			}
			if (bucket.has(child)) return;
			bucket.add(child);
			const release = () => {
				const cur = this.#drainingByTarget.get(targetKey);
				if (!cur) return;
				cur.delete(child);
				if (cur.size === 0) this.#drainingByTarget.delete(targetKey);
			};
			child.once("close", release);
			child.once("error", release);
		};

		const emitIfActive = (phase: RemoteDeployPhase, message: string) => {
			if (runId === this.#deploySeq) {
				this.#emitProgress(phase, message);
			}
		};

		const cancelRun = () => {
			runCancelled = true;
			activeUploadCleanup?.();
			activeUploadCleanup = null;
			if (spawnedChild) {
				trackDrainingChild(spawnedChild);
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
			const scriptBody = normalizeShellLineEndings(await fs.readFile(this.#installerScriptPath, "utf8"));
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

			let currentPhase: RemoteDeployPhase = "connecting";
			emitIfActive(currentPhase, `Connecting to ${validated.username}@${validated.host}:${validated.port}…`);

			await this.#syncLocalSidecarIfCompatible(validated, {
				isCancelled: () => runCancelled,
				setActiveChild: child => {
					const prev = spawnedChild;
					spawnedChild = child;
					if (runId !== this.#deploySeq) return;
					if (child === null) {
						if (this.#activeChild === prev) this.#activeChild = null;
					} else {
						this.#activeChild = child;
					}
				},
				setUploadCleanup: fn => {
					activeUploadCleanup = fn;
				},
				emit: emitIfActive,
			});

			if (runCancelled) {
				emitIfActive("error", "Remote deployment cancelled.");
				throw new Error("Remote deployment cancelled.");
			}

			const sshArgs = buildSshDeployArgs(validated);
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

	async #computeLocalSidecarInfo(filePath: string): Promise<{ sha256: string; size: number } | null> {
		let stat: { isFile(): boolean; size: number; mtimeMs: number };
		try {
			stat = await fs.stat(filePath);
		} catch {
			return null;
		}
		if (!stat.isFile() || stat.size === 0) return null;
		if (
			this.#cachedSidecarDigest &&
			this.#cachedSidecarDigest.path === filePath &&
			this.#cachedSidecarDigest.size === stat.size &&
			this.#cachedSidecarDigest.mtimeMs === stat.mtimeMs
		) {
			return { sha256: this.#cachedSidecarDigest.sha256, size: stat.size };
		}

		const hash = createHash("sha256");
		const deferred = Promise.withResolvers<string>();
		const stream = createReadStream(filePath);
		stream.on("data", chunk => {
			hash.update(chunk);
		});
		stream.on("error", err => deferred.reject(err));
		stream.on("end", () => deferred.resolve(hash.digest("hex")));

		try {
			const sha256 = await deferred.promise;
			this.#cachedSidecarDigest = { path: filePath, size: stat.size, mtimeMs: stat.mtimeMs, sha256 };
			return { sha256, size: stat.size };
		} catch {
			return null;
		}
	}

	async #syncLocalSidecarIfCompatible(
		validated: ValidatedRemoteDeployRequest,
		hooks: {
			isCancelled: () => boolean;
			setActiveChild: (child: ChildProcess | null) => void;
			setUploadCleanup: (fn: (() => void) | null) => void;
			emit: (phase: RemoteDeployPhase, message: string) => void;
		},
	): Promise<void> {
		if (validated.backend === "docker") return;
		if (!this.#localSidecarPath) return;
		const localPlatform = normalizeTargetPlatform(this.#localPlatform);
		const localArch = normalizeTargetArch(this.#localArch);
		if (!localPlatform || !localArch) return;

		const localInfo = await this.#computeLocalSidecarInfo(this.#localSidecarPath);
		if (!localInfo || hooks.isCancelled()) return;

		const remoteDirArg = validated.remoteDir ?? "~/.omp-bot-host";
		const probeCmd = [
			"sh -c",
			shellSingleQuote(REMOTE_SIDECAR_PROBE_SCRIPT),
			"_",
			shellSingleQuote(remoteDirArg),
			shellSingleQuote(validated.backend),
		].join(" ");
		const probeArgs = [...buildSshBaseArgs(validated), probeCmd];

		const probeChild = this.#spawnProcess("ssh", probeArgs);
		hooks.setActiveChild(probeChild);
		const probeDeferred = Promise.withResolvers<{
			os: string;
			arch: string;
			resolvedBackend: string;
			remoteSha: string;
			hasGunzip: boolean;
		} | null>();
		let probeSettled = false;
		let probeStdout = "";
		let probeKillTimer: NodeJS.Timeout | null = null;
		const probeTimer = setTimeout(() => {
			probeKillTimer = terminateChildWithEscalation(probeChild);
		}, SIDECAR_PROBE_TIMEOUT_MS);

		const finishProbe = (
			result: {
				os: string;
				arch: string;
				resolvedBackend: string;
				remoteSha: string;
				hasGunzip: boolean;
			} | null,
		) => {
			clearTimeout(probeTimer);
			if (probeKillTimer) {
				clearTimeout(probeKillTimer);
				probeKillTimer = null;
			}
			hooks.setActiveChild(null);
			if (probeSettled) return;
			probeSettled = true;
			probeDeferred.resolve(result);
		};

		probeChild.stdout?.on("data", (chunk: Buffer) => {
			probeStdout += chunk.toString("utf8");
		});
		probeChild.on("error", () => finishProbe(null));
		probeChild.on("close", code => {
			if (code !== 0) {
				finishProbe(null);
				return;
			}
			for (const line of probeStdout.split(/\r?\n/)) {
				const match = SIDECAR_PROBE_PATTERN.exec(line.trim());
				if (match?.[1]) {
					const [os = "", arch = "", resolvedBackend = "", remoteSha = "", hasGunzip = "0"] = match[1].split("|");
					finishProbe({
						os,
						arch,
						resolvedBackend,
						remoteSha: remoteSha.trim().toLowerCase(),
						hasGunzip: hasGunzip.trim() === "1",
					});
					return;
				}
			}
			finishProbe(null);
		});
		probeChild.stdin?.on("error", () => {});
		try {
			probeChild.stdin?.end();
		} catch {
			// ignore
		}

		const probeResult = await probeDeferred.promise;
		if (!probeResult || hooks.isCancelled()) return;
		if (probeResult.resolvedBackend !== "native") return;

		const remotePlatform = normalizeTargetPlatform(probeResult.os);
		const remoteArch = normalizeTargetArch(probeResult.arch);
		if (remotePlatform !== localPlatform || remoteArch !== localArch) return;

		if (probeResult.remoteSha === localInfo.sha256) {
			hooks.emit("uploading-config", "Remote omp sidecar already matches local version.");
			return;
		}

		const totalMb = Math.max(1, Math.round(localInfo.size / (1024 * 1024)));
		hooks.emit(
			"uploading-config",
			`Syncing local omp sidecar (${localPlatform}/${localArch}, ${totalMb} MB) over SSH…`,
		);

		const useGzip = probeResult.hasGunzip;
		const receiveCmd = [
			"sh -c",
			shellSingleQuote(REMOTE_SIDECAR_RECEIVE_SCRIPT),
			"_",
			shellSingleQuote(remoteDirArg),
			shellSingleQuote(localInfo.sha256),
			shellSingleQuote(useGzip ? "1" : "0"),
		].join(" ");
		const uploadArgs = [...buildSshBaseArgs(validated), receiveCmd];
		const uploadChild = this.#spawnProcess("ssh", uploadArgs);
		hooks.setActiveChild(uploadChild);

		const uploadDeferred = Promise.withResolvers<{ ok: boolean; err: string }>();
		let uploadSettled = false;
		let uploadStderr = "";
		let transferred = 0;
		let lastReportedAt = 0;

		const readStream = createReadStream(this.#localSidecarPath);
		const gzipStream = useGzip ? createGzip({ level: 1 }) : null;
		const progressStream = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				transferred += chunk.length;
				const now = Date.now();
				if (now - lastReportedAt >= SIDECAR_UPLOAD_PROGRESS_INTERVAL_MS || transferred >= localInfo.size) {
					lastReportedAt = now;
					const pct = Math.min(100, Math.round((transferred / localInfo.size) * 100));
					const sentMb = Math.min(totalMb, Math.round(transferred / (1024 * 1024)));
					hooks.emit("uploading-config", `Syncing local omp sidecar (${pct}% · ${sentMb}/${totalMb} MB)…`);
				}
				callback(null, chunk);
			},
		});

		const destroyStreams = () => {
			readStream.destroy();
			progressStream.destroy();
			gzipStream?.destroy();
		};
		hooks.setUploadCleanup(destroyStreams);

		const finishUpload = (ok: boolean, err = "") => {
			hooks.setUploadCleanup(null);
			hooks.setActiveChild(null);
			if (uploadSettled) return;
			uploadSettled = true;
			if (!ok) destroyStreams();
			uploadDeferred.resolve({ ok, err });
		};

		uploadChild.stderr?.on("data", (chunk: Buffer) => {
			uploadStderr += chunk.toString("utf8");
		});
		uploadChild.stdin?.on("error", () => {});
		readStream.on("error", err => finishUpload(false, err.message));
		progressStream.on("error", err => finishUpload(false, err.message));
		gzipStream?.on("error", err => finishUpload(false, err.message));
		uploadChild.on("error", err => finishUpload(false, err.message));
		uploadChild.on("close", code => {
			if (code === 0) {
				finishUpload(true);
			} else {
				finishUpload(false, uploadStderr.trim() || `exit ${code ?? "null"}`);
			}
		});

		if (uploadChild.stdin) {
			if (gzipStream) {
				readStream.pipe(progressStream).pipe(gzipStream).pipe(uploadChild.stdin);
			} else {
				readStream.pipe(progressStream).pipe(uploadChild.stdin);
			}
		} else {
			finishUpload(false, "SSH stdin stream unavailable");
		}

		const uploadOutcome = await uploadDeferred.promise;
		if (hooks.isCancelled()) return;
		if (uploadOutcome.ok) {
			hooks.emit("uploading-config", "Local omp sidecar synced and verified on remote host.");
		} else {
			hooks.emit(
				"uploading-config",
				`Local sidecar SSH sync skipped (${uploadOutcome.err}); installer will provision sidecar remotely.`,
			);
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
