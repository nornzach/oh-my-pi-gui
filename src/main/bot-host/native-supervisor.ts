import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, realpathSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as posixPath from "node:path/posix";
import type { Subprocess } from "bun";
import { isValidVaultKeyName } from "../../shared/bot-core/secret-vault";
import { BOT_SIDECAR_RETRY_YAML, isDefaultPrimaryModelKey } from "../../shared/bot-retry";
import { isSupportedHttpProxyUrl } from "../../shared/proxy";
import type { RpcChunkFrame } from "../../shared/rpc-types";
import { ChunkReassembler } from "../rpc-bridge";
import {
	ensureAgentDbSchemaVersion,
	mergeAgentDbCredentials,
	mergeAuthJsonStrings,
	mergeInstalledPluginsJson,
	mergeMarketplacesJson,
	mergeModelsYamlStrings,
} from "./agent-seed";
import type {
	BotActMode,
	BotComputerTakeover,
	BotContainerStats,
	BotFileEntry,
	BotProfile,
	RemoteHostBackend,
} from "./protocol";
import { extractSafeTarEntries, isAllowedAgentSeedPath, parseSafeTarGzBase64 } from "./safe-tar";
import { mergeMcpJsonStrings } from "./supervisor";
import {
	type ApplyAgentSeedOptions,
	type ApplyAgentSeedResult,
	BOT_EVENT_FILTER_TYPES,
	type BotCommandOptions,
	type BotCommandResult,
	type BotHostSupervisor,
	type BotTerminalCallbacks,
	type BotTerminalOptions,
	type BotTerminalSession,
	type ExecSession,
	MAX_FILE_BODY_BYTES,
	normalizeCommandCallArgs,
	RequestBodyError,
	type SupervisorContainer,
	validateCommandEnv,
} from "./supervisor-client";

export { ensureAgentDbSchemaVersion, mergeAgentDbCredentials, mergeModelsYamlStrings } from "./agent-seed";

const COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_OUTPUT_BYTES = 12 * 1024 * 1024;
const TERMINAL_COALESCE_MS = 16;
const TERMINAL_IMMEDIATE_FLUSH_CHARS = 32 * 1024;
const MAX_TERMINAL_PAUSE_BUFFER_CHARS = 512 * 1024;
const SAFE_SHELL_BASENAMES = new Set([
	"sh",
	"bash",
	"zsh",
	"fish",
	"pwsh",
	"powershell",
	"powershell.exe",
	"cmd",
	"cmd.exe",
]);
const MAX_EXEC_EXTRA_ENV_ENTRIES = 64;
const RESERVED_EXEC_ENV_KEYS = new Set([
	"PATH",
	"HOME",
	"OMP_BOT_ID",
	"PI_CODING_AGENT_DIR",
	"OMP_CODING_AGENT_DIR",
	"SUPERVISOR_TOKEN",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"NODE_OPTIONS",
]);
const NATIVE_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"PI_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
] as const;

/**
 * Strips unsupported proxy schemes (such as `socks5://`, `socks5h://`, `socks4://`)
 * from a spawned `omp` environment so Bun's native `fetch` never throws
 * `UnsupportedProxyProtocol`, while preserving valid `http://` / `https://` proxies.
 */
export function sanitizeNativeProxyEnv(
	env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = { ...env };
	for (const key of NATIVE_PROXY_ENV_KEYS) {
		const raw = out[key]?.trim();
		if (raw && !isSupportedHttpProxyUrl(raw)) {
			delete out[key];
		}
	}
	return out;
}
const ALLOWED_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const ALLOWED_TAKEOVER_POLICIES = new Set<BotComputerTakeover>(["fallback", "foreground", "always", "refuse"]);
const FORBIDDEN_WORKDIR_PREFIXES = [
	"/etc",
	"/usr",
	"/bin",
	"/sbin",
	"/System",
	"/Library",
	"/private/etc",
	"/private/var/root",
	"/var/root",
	"/proc",
	"/sys",
	"/dev",
];
const FORBIDDEN_WINDOWS_WORKDIR_PREFIXES = [
	"c:/windows",
	"c:/program files",
	"c:/program files (x86)",
	"c:/programdata",
	"c:/system volume information",
];
const WINDOWS_DRIVE_ROOT_RE = /^[a-z]:[/\\]?$/i;
const WINDOWS_UNC_ROOT_RE = /^[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\]?$/;
const WINDOWS_ABS_RE = /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\]+[/\\][^/\\]+)/i;

export interface NativeHostSupervisorOptions {
	dataDir: string;
	agentDir?: string;
	ompBin?: string;
	platform?: NodeJS.Platform;
	getBotWorkDir?: (botId: string) => string | null;
}

interface NativeBotRecord {
	state: "running" | "stopped";
	startedAt: number | null;
}

function resolveRealPathOrNearestAncestor(targetPath: string): string {
	const resolved = path.resolve(targetPath);
	const missingSegments: string[] = [];
	let current = resolved;
	for (;;) {
		try {
			const real = realpathSync(current);
			return missingSegments.length > 0 ? path.join(real, ...missingSegments.reverse()) : real;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return resolved;
			}
			const parent = path.dirname(current);
			if (parent === current) return resolved;
			missingSegments.push(path.basename(current));
			current = parent;
		}
	}
}

const WINDOWS_DEVICE_PREFIX_RE = /^[/\\]{2}[?.][/\\]/;

function buildDynamicWindowsForbiddenPrefixes(): string[] {
	return [
		...FORBIDDEN_WINDOWS_WORKDIR_PREFIXES,
		...[
			process.env.SystemRoot,
			process.env.WINDIR,
			process.env.ProgramFiles,
			process.env["ProgramFiles(x86)"],
			process.env.ProgramData,
		]
			.filter((val): val is string => typeof val === "string" && val.trim().length > 0)
			.map(val => {
				const trimmedVal = val.trim();
				const resolvedVal = WINDOWS_ABS_RE.test(trimmedVal) ? path.win32.resolve(trimmedVal) : trimmedVal;
				return resolvedVal.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
			}),
	];
}

function isForbiddenWindowsWorkDir(
	candidate: string,
	dynamicWinPrefixes: readonly string[],
	homeNorms: readonly string[],
): boolean {
	if (WINDOWS_DEVICE_PREFIX_RE.test(candidate)) return true;
	if (
		WINDOWS_DRIVE_ROOT_RE.test(candidate) ||
		WINDOWS_UNC_ROOT_RE.test(candidate) ||
		!WINDOWS_ABS_RE.test(candidate)
	) {
		return true;
	}
	const lowerNorm = candidate.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
	for (const forbidden of dynamicWinPrefixes) {
		if (lowerNorm === forbidden || lowerNorm.startsWith(`${forbidden}/`)) return true;
	}
	for (const homeNorm of homeNorms) {
		if (!homeNorm) continue;
		if (lowerNorm === homeNorm) return true;
		for (const sensitive of [".ssh", ".gnupg", ".aws", ".kube", ".docker"]) {
			if (lowerNorm === `${homeNorm}/${sensitive}` || lowerNorm.startsWith(`${homeNorm}/${sensitive}/`)) {
				return true;
			}
		}
	}
	return false;
}

export function validateNativeWorkDir(raw: string, platform: NodeJS.Platform = process.platform): string | null {
	let trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	if (trimmed === "~") return null;
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		trimmed = path.join(os.homedir(), trimmed.slice(2));
	}
	const isWinStyle = platform === "win32" || WINDOWS_ABS_RE.test(trimmed) || WINDOWS_DEVICE_PREFIX_RE.test(trimmed);
	const dynamicWinPrefixes = isWinStyle ? buildDynamicWindowsForbiddenPrefixes() : [];
	if (isWinStyle) {
		if (WINDOWS_DEVICE_PREFIX_RE.test(trimmed) || !WINDOWS_ABS_RE.test(trimmed)) {
			return null;
		}
		const winResolved = path.win32.resolve(trimmed);
		const rawHomeNorm = os.homedir().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
		if (isForbiddenWindowsWorkDir(winResolved, dynamicWinPrefixes, rawHomeNorm ? [rawHomeNorm] : [])) {
			return null;
		}
		if (process.platform !== "win32") {
			// When validating a Windows path on non-Windows hosts (e.g. unit tests), return the resolved Windows path.
			return winResolved;
		}
		trimmed = winResolved;
	}
	if (!path.isAbsolute(trimmed)) return null;
	const resolved = path.resolve(trimmed);
	const canonical = resolveRealPathOrNearestAncestor(resolved);
	const caseInsensitive = platform === "darwin" || platform === "win32";
	const norm = (value: string) => {
		const unified = value.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
		return caseInsensitive ? unified.toLowerCase() : unified;
	};
	const homeResolved = path.resolve(os.homedir());
	const homeCanonical = resolveRealPathOrNearestAncestor(homeResolved);
	const winHomeNorms = isWinStyle
		? [homeResolved, homeCanonical].map(h => h.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase())
		: [];
	const candidates = [resolved, canonical];
	for (const candidate of candidates) {
		const c = norm(candidate);
		if (c === "/" || WINDOWS_DRIVE_ROOT_RE.test(candidate) || WINDOWS_UNC_ROOT_RE.test(candidate)) return null;
		if (isWinStyle && isForbiddenWindowsWorkDir(candidate, dynamicWinPrefixes, winHomeNorms)) return null;
		if (c === norm(homeResolved) || c === norm(homeCanonical)) return null;
		for (const forbidden of FORBIDDEN_WORKDIR_PREFIXES) {
			const f = norm(forbidden);
			if (c === f || c.startsWith(`${f}/`)) return null;
		}
		for (const sensitive of [".ssh", ".gnupg", ".aws", ".kube", ".docker"]) {
			for (const baseHome of [homeResolved, homeCanonical]) {
				const sensPath = norm(path.join(baseHome, sensitive));
				if (c === sensPath || c.startsWith(`${sensPath}/`)) return null;
			}
		}
	}
	return canonical;
}

export function resolveDefaultOmpBin(
	explicit?: string,
	dataDir?: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const candidate = explicit?.trim() || process.env.OMP_BOT_BIN?.trim();
	if (candidate) return candidate;
	// Prefer a managed fork sidecar in <hostDir>/bin/omp(.exe) over a generic PATH omp (which may be upstream npm).
	const hostDir = process.env.OMP_BOT_HOST_DIR?.trim() || (dataDir ? path.dirname(path.resolve(dataDir)) : "");
	const binNames = platform === "win32" ? ["omp.exe", "omp"] : ["omp", "omp.exe"];
	if (hostDir) {
		for (const binName of binNames) {
			const managed = path.join(hostDir, "bin", binName);
			try {
				if (Bun.file(managed).size > 0) return managed;
			} catch {
				// not provisioned yet
			}
		}
	}
	for (const binName of binNames) {
		const onPath = Bun.which(binName);
		if (onPath) return onPath;
	}
	const home = os.homedir();
	const fallbacks = [
		...(process.platform === "darwin"
			? [
					"/Applications/omp.app/Contents/Resources/omp",
					path.join(home, "Applications", "omp.app", "Contents", "Resources", "omp"),
				]
			: []),
		path.join(home, ".bun", "bin", "omp"),
		path.join(home, ".local", "bin", "omp"),
		"/opt/homebrew/bin/omp",
		"/usr/local/bin/omp",
	];
	for (const bin of fallbacks) {
		try {
			if (Bun.file(bin).size > 0) return bin;
		} catch {
			// probe next
		}
	}
	return "omp";
}

async function readStreamLimited(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	abortSignal?: AbortSignal,
): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	const onAbort = () => {
		void reader.cancel().catch(() => undefined);
	};
	abortSignal?.addEventListener("abort", onAbort, { once: true });
	try {
		for (;;) {
			if (abortSignal?.aborted) break;
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = maxBytes - total;
			if (remaining <= 0) {
				await reader.cancel().catch(() => undefined);
				break;
			}
			const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
			chunks.push(slice);
			total += slice.byteLength;
		}
	} catch {
		// stream closed/cancelled
	} finally {
		abortSignal?.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(combined);
}

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline === -1) break;
				const line = buffer.slice(0, newline).replace(/\r$/, "");
				buffer = buffer.slice(newline + 1);
				if (line.length > 0) {
					try {
						onLine(line);
					} catch {
						// isolate handler errors so stdout reader never dies silently
					}
				}
			}
		}
		buffer += decoder.decode();
		const tail = buffer.replace(/\r$/, "");
		if (tail.length > 0) {
			try {
				onLine(tail);
			} catch {
				// isolate
			}
		}
	} catch {
		// stream closed
	} finally {
		reader.releaseLock();
	}
}

async function readLinuxMemAvailableBytes(): Promise<number | null> {
	try {
		const raw = await fs.readFile("/proc/meminfo", "utf8");
		const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(raw);
		if (match?.[1]) return Number(match[1]) * 1024;
	} catch {
		// not Linux or unreadable
	}
	return null;
}

const SHELL_BOUNDARY_BEFORE = new Set([" ", "\t", "\n", "\r", "=", ":", "(", ";", "&", "|", "<", ">", "'", '"', "`"]);
const SHELL_BOUNDARY_AFTER = new Set(["/", " ", "\t", "\n", "\r", ":", ")", ";", "&", "|", "<", ">", "'", '"', "`"]);

function escapeForShellContext(value: string, quote: "none" | "single" | "double", shell: "posix" | "cmd"): string {
	if (shell === "cmd") {
		const safe = value.replaceAll('"', '""');
		if (quote === "double") return safe;
		return /[\s&|<>^%()]/.test(safe) ? `"${safe}"` : safe;
	}
	if (quote === "single") {
		return value.replaceAll("'", "'\\''");
	}
	if (quote === "double") {
		return value.replace(/(["\\$`])/g, "\\$1");
	}
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Safely rewrite virtual container paths (`/data/.omp/agent/sessions`, `/data/.omp/agent`,
 * `/data/workspace`) inside POSIX (`sh -c`) or Windows (`cmd.exe /c`) shell script strings
 * while honoring quote context so host paths containing spaces or metacharacters cannot inject syntax.
 */
export function rewriteVirtualPathsInShellScript(
	script: string,
	mappings: { sessionDir: string; agentDir: string; workspaceDir: string },
	options?: { shell?: "posix" | "cmd" },
): { script: string; rewroteSessions: boolean } {
	const shell = options?.shell ?? "posix";
	if (!script.includes("/data/.omp/agent") && !script.includes("/data/workspace")) {
		return { script, rewroteSessions: false };
	}
	const rules: Array<{ prefix: string; target: string; isSessions: boolean }> = [
		{ prefix: "/data/.omp/agent/sessions", target: mappings.sessionDir, isSessions: true },
		{ prefix: "/data/.omp/agent", target: mappings.agentDir, isSessions: false },
		{ prefix: "/data/workspace", target: mappings.workspaceDir, isSessions: false },
	];

	let out = "";
	type QuoteFrame = { quote: "none" | "single" | "double"; subshell?: "dollar" | "backtick"; parenDepth: number };
	const stack: QuoteFrame[] = [{ quote: "none", parenDepth: 0 }];
	const currentFrame = () => stack[stack.length - 1]!;
	let rewroteSessions = false;
	let i = 0;

	while (i < script.length) {
		const frame = currentFrame();
		const ch = script[i]!;
		if (frame.quote === "none") {
			if (ch === "\\" && i + 1 < script.length) {
				out += script.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (ch === "'") {
				frame.quote = "single";
				out += ch;
				i += 1;
				continue;
			}
			if (ch === '"') {
				frame.quote = "double";
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "$" && script[i + 1] === "(") {
				stack.push({ quote: "none", subshell: "dollar", parenDepth: 0 });
				out += "$(";
				i += 2;
				continue;
			}
			if (ch === "`") {
				if (frame.subshell === "backtick" && stack.length > 1) {
					stack.pop();
				} else {
					stack.push({ quote: "none", subshell: "backtick", parenDepth: 0 });
				}
				out += ch;
				i += 1;
				continue;
			}
			if (frame.subshell === "dollar") {
				if (ch === "(") {
					frame.parenDepth += 1;
					out += ch;
					i += 1;
					continue;
				}
				if (ch === ")") {
					if (frame.parenDepth > 0) {
						frame.parenDepth -= 1;
					} else if (stack.length > 1) {
						stack.pop();
					}
					out += ch;
					i += 1;
					continue;
				}
			}
		} else if (frame.quote === "single") {
			if (ch === "'") {
				frame.quote = "none";
				out += ch;
				i += 1;
				continue;
			}
		} else {
			if (ch === "\\" && i + 1 < script.length) {
				out += script.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (ch === '"') {
				frame.quote = "none";
				out += ch;
				i += 1;
				continue;
			}
			if (ch === "$" && script[i + 1] === "(") {
				stack.push({ quote: "none", subshell: "dollar", parenDepth: 0 });
				out += "$(";
				i += 2;
				continue;
			}
			if (ch === "`") {
				stack.push({ quote: "none", subshell: "backtick", parenDepth: 0 });
				out += ch;
				i += 1;
				continue;
			}
		}

		if (ch === "/") {
			const prev = i === 0 ? null : script[i - 1]!;
			const atBoundaryBefore = prev === null || SHELL_BOUNDARY_BEFORE.has(prev);
			if (atBoundaryBefore) {
				let matched = false;
				for (const rule of rules) {
					if (!script.startsWith(rule.prefix, i)) continue;
					const nextIdx = i + rule.prefix.length;
					const nextChar = nextIdx < script.length ? script[nextIdx]! : null;
					if (nextChar !== null && !SHELL_BOUNDARY_AFTER.has(nextChar)) continue;
					out += escapeForShellContext(rule.target, currentFrame().quote, shell);
					if (rule.isSessions) rewroteSessions = true;
					i = nextIdx;
					matched = true;
					break;
				}
				if (matched) continue;
			}
		}

		out += ch;
		i += 1;
	}

	return { script: out, rewroteSessions };
}

function killProcessGroup(proc: Pick<Subprocess, "pid" | "kill">, signal: NodeJS.Signals = "SIGTERM"): void {
	const pid = proc.pid;
	if (process.platform !== "win32" && Number.isInteger(pid) && pid > 0) {
		try {
			process.kill(-pid, signal);
			return;
		} catch {
			// Fall back to direct child kill when group already exited or unsupported.
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// ignore already exited child
	}
}

function resolveNativeTerminalShell(requested: string | undefined, platform: NodeJS.Platform): string[] {
	const clean = requested?.trim() ?? "";
	if (clean && !/[\0\r\n;|&`$()<>]/.test(clean)) {
		const base = path.basename(clean).toLowerCase();
		if (SAFE_SHELL_BASENAMES.has(base)) {
			if (path.isAbsolute(clean)) {
				return base === "cmd.exe" || base === "cmd" ? [clean] : [clean, "-i"];
			}
			const resolved = Bun.which(clean);
			if (resolved) {
				return base === "cmd.exe" || base === "cmd" ? [resolved] : [resolved, "-i"];
			}
		}
	}
	if (platform === "win32") {
		const ps = Bun.which("pwsh.exe") ?? Bun.which("powershell.exe");
		if (ps) return [ps, "-NoLogo"];
		return [process.env.COMSPEC?.trim() || "cmd.exe"];
	}
	const envShell = process.env.SHELL?.trim();
	if (envShell && path.isAbsolute(envShell) && SAFE_SHELL_BASENAMES.has(path.basename(envShell).toLowerCase())) {
		return [envShell, "-i"];
	}
	const bash = Bun.which("bash");
	if (bash) return [bash, "-i"];
	return ["/bin/sh", "-i"];
}

/**
 * Zero-Docker BotHostSupervisor that runs bots directly on the remote host OS
 * (macOS, Linux desktop, or headless Linux) with full native CPU/GPU/app access.
 */
async function writePrivateFileNoFollow(filePath: string, content: string | Uint8Array): Promise<void> {
	const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
	const handle = await fs.open(filePath, flags, 0o600);
	try {
		if (typeof content === "string") {
			await handle.writeFile(content, "utf8");
		} else {
			await handle.writeFile(content);
		}
		await handle.chmod(0o600);
	} finally {
		await handle.close();
	}
}

export class NativeHostSupervisor implements BotHostSupervisor {
	readonly backend: RemoteHostBackend = "native";
	readonly #dataDir: string;
	readonly #agentDir: string;
	readonly #explicitAgentDir: boolean;
	#ompBin: string;
	readonly #platform: NodeJS.Platform;
	readonly #getBotWorkDir?: (botId: string) => string | null;
	readonly #botStates = new Map<string, NativeBotRecord>();
	readonly #activeProcs = new Map<string, Set<Subprocess<"pipe" | "ignore", "pipe", "pipe">>>();
	readonly #activeTerminals = new Map<string, Set<() => void>>();
	readonly #sweptRuntimeBots = new Set<string>();

	constructor(options: NativeHostSupervisorOptions) {
		this.#dataDir = path.resolve(options.dataDir);
		this.#explicitAgentDir = Boolean(options.agentDir?.trim());
		this.#agentDir = path.resolve(options.agentDir ?? path.join(os.homedir(), ".omp", "agent"));
		this.#ompBin = resolveDefaultOmpBin(options.ompBin, this.#dataDir, options.platform ?? process.platform);
		this.#platform = options.platform ?? process.platform;
		this.#getBotWorkDir = options.getBotWorkDir;
	}

	get ompBin(): string {
		return this.#ompBin;
	}

	get agentDir(): string {
		return this.#agentDir;
	}

	setOmpBin(nextBin: string): void {
		const trimmed = nextBin.trim();
		if (trimmed) this.#ompBin = trimmed;
	}

	get platform(): NodeJS.Platform {
		return this.#platform;
	}

	#sanitizeBotId(botId: string): string {
		const clean = botId.trim();
		if (!clean || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(clean) || clean.includes("..")) {
			throw new RequestBodyError("Invalid bot id.", 400);
		}
		return clean;
	}

	workspaceDirFor(botId: string): string {
		const id = this.#sanitizeBotId(botId);
		const custom = this.#getBotWorkDir?.(id);
		if (custom) {
			const validated = validateNativeWorkDir(custom);
			if (validated) return validated;
		}
		return path.join(this.#dataDir, "workspaces", id);
	}

	sessionDirFor(botId: string): string {
		const id = this.#sanitizeBotId(botId);
		return path.join(this.#dataDir, "sessions", id);
	}

	#runtimeDirFor(botId: string): string {
		const id = this.#sanitizeBotId(botId);
		return path.join(this.#dataDir, "runtime", id);
	}

	async #ensureDirs(botId: string): Promise<{ workspaceDir: string; sessionDir: string; runtimeDir: string }> {
		const workspaceDir = this.workspaceDirFor(botId);
		const sessionDir = this.sessionDirFor(botId);
		const runtimeDir = this.#runtimeDirFor(botId);
		await Promise.all([
			fs.mkdir(workspaceDir, { recursive: true }),
			fs.mkdir(sessionDir, { recursive: true, mode: 0o700 }),
			fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 }),
		]);
		return { workspaceDir, sessionDir, runtimeDir };
	}

	#resolveVirtualPath(
		botId: string,
		rawPath: string,
	): { rootDir: string; fullPath: string; namespace: "workspace" | "sessions" | "agent" } {
		if (/[\0\r\n]/.test(rawPath)) {
			throw new RequestBodyError("Invalid file path.", 400);
		}
		const normalized = posixPath.normalize(rawPath.trim() || "/data/workspace");
		let rootDir: string;
		let relative: string;
		let namespace: "workspace" | "sessions" | "agent";
		if (normalized === "/data/workspace" || normalized.startsWith("/data/workspace/")) {
			rootDir = this.workspaceDirFor(botId);
			relative = normalized === "/data/workspace" ? "" : normalized.slice("/data/workspace/".length);
			namespace = "workspace";
		} else if (normalized === "/data/.omp/agent/sessions" || normalized.startsWith("/data/.omp/agent/sessions/")) {
			rootDir = this.sessionDirFor(botId);
			relative =
				normalized === "/data/.omp/agent/sessions" ? "" : normalized.slice("/data/.omp/agent/sessions/".length);
			namespace = "sessions";
		} else if (normalized === "/data/.omp/agent" || normalized.startsWith("/data/.omp/agent/")) {
			rootDir = this.#agentDir;
			relative = normalized === "/data/.omp/agent" ? "" : normalized.slice("/data/.omp/agent/".length);
			namespace = "agent";
		} else {
			throw new RequestBodyError(`Path must stay under /data/workspace or /data/.omp/agent: ${rawPath}`, 400);
		}
		const resolvedRoot = path.resolve(rootDir);
		const fullPath = relative ? path.resolve(resolvedRoot, relative) : resolvedRoot;
		if (fullPath !== resolvedRoot && !fullPath.startsWith(`${resolvedRoot}${path.sep}`)) {
			throw new RequestBodyError("Resolved path escapes allowed root directory.", 400);
		}
		return { rootDir: resolvedRoot, fullPath, namespace };
	}

	async #assertContainedRealPath(rootDir: string, targetPath: string): Promise<string> {
		const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
		const realTarget = await fs.realpath(targetPath);
		if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
			throw new RequestBodyError("Path escapes root directory via symlink.", 400);
		}
		return realTarget;
	}

	async #ensureContainedSubdir(rootDir: string, targetDir: string): Promise<string> {
		const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
		const rel = path.relative(path.resolve(rootDir), path.resolve(targetDir));
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			throw new RequestBodyError("Target directory escapes root directory.", 400);
		}
		const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
		let current = realRoot;
		for (const part of parts) {
			current = path.join(current, part);
			try {
				const st = await fs.lstat(current);
				if (st.isSymbolicLink()) {
					throw new RequestBodyError("Refusing to traverse symlink directory.", 400);
				}
				if (!st.isDirectory()) {
					throw new RequestBodyError("Path component is not a directory.", 400);
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ENOENT") {
					await fs.mkdir(current);
				} else {
					throw err;
				}
			}
		}
		return await this.#assertContainedRealPath(rootDir, current);
	}

	#makeContainerSnapshot(botId: string, bot?: BotProfile): SupervisorContainer {
		const rec = this.#botStates.get(botId);
		const state = rec?.state ?? "running";
		const cpus = Math.max(1, os.cpus().length);
		const memoryMb = Math.round(os.totalmem() / (1024 * 1024));
		return {
			id: `native-${botId}`,
			name: `omp-bot-${botId}`,
			state,
			ip: "127.0.0.1",
			profile: bot?.containerProfile === "headless" ? "headless" : "desktop",
			image: `native-host-${this.#platform}`,
			cpus: bot?.containerCpus ?? cpus,
			memoryMb: bot?.containerMemoryMb ?? memoryMb,
			startedAt: rec?.startedAt ?? Date.now(),
		};
	}

	#killBotProcesses(botId: string): void {
		const terminals = this.#activeTerminals.get(botId);
		if (terminals) {
			for (const closeFn of [...terminals]) {
				try {
					closeFn();
				} catch {
					// ignore terminal teardown errors
				}
			}
			terminals.clear();
			this.#activeTerminals.delete(botId);
		}
		const procs = this.#activeProcs.get(botId);
		if (!procs) return;
		for (const proc of procs) {
			killProcessGroup(proc, "SIGTERM");
			const killer = setTimeout(() => {
				killProcessGroup(proc, "SIGKILL");
			}, 1_500);
			killer.unref?.();
		}
		procs.clear();
		this.#activeProcs.delete(botId);
	}

	async createContainer(bot: BotProfile): Promise<SupervisorContainer> {
		await this.#ensureDirs(bot.id);
		this.#botStates.set(bot.id, { state: "running", startedAt: Date.now() });
		return this.#makeContainerSnapshot(bot.id, bot);
	}

	async getContainer(botId: string): Promise<SupervisorContainer> {
		const existing = this.#botStates.get(botId);
		if (existing) {
			return this.#makeContainerSnapshot(botId);
		}
		// Infer provisioned state from managed sessionDir/runtimeDir rather than custom workDir.
		const sessionDir = this.sessionDirFor(botId);
		try {
			const stat = await fs.stat(sessionDir);
			if (stat.isDirectory()) {
				const rec: NativeBotRecord = { state: "running", startedAt: Math.round(stat.mtimeMs || Date.now()) };
				this.#botStates.set(botId, rec);
				return this.#makeContainerSnapshot(botId);
			}
		} catch {
			// not provisioned yet
		}
		return {
			id: `native-${botId}`,
			name: `omp-bot-${botId}`,
			state: "missing",
			ip: null,
			profile: "desktop",
			image: `native-host-${this.#platform}`,
		};
	}

	async startContainer(botId: string): Promise<SupervisorContainer> {
		await this.#ensureDirs(botId);
		this.#botStates.set(botId, { state: "running", startedAt: Date.now() });
		return this.#makeContainerSnapshot(botId);
	}

	async stopContainer(botId: string): Promise<SupervisorContainer> {
		this.#killBotProcesses(botId);
		this.#botStates.set(botId, { state: "stopped", startedAt: null });
		return this.#makeContainerSnapshot(botId);
	}

	async restartContainer(botId: string): Promise<SupervisorContainer> {
		this.#killBotProcesses(botId);
		await this.#ensureDirs(botId);
		this.#botStates.set(botId, { state: "running", startedAt: Date.now() });
		return this.#makeContainerSnapshot(botId);
	}

	async recreateContainer(bot: BotProfile, _options?: { pull?: boolean }): Promise<SupervisorContainer> {
		this.#killBotProcesses(bot.id);
		await this.#ensureDirs(bot.id);
		this.#botStates.set(bot.id, { state: "running", startedAt: Date.now() });
		return this.#makeContainerSnapshot(bot.id, bot);
	}

	async getContainerStats(botId: string): Promise<BotContainerStats> {
		const container = await this.getContainer(botId);
		const totalMem = os.totalmem();
		const availMem = this.#platform === "linux" ? await readLinuxMemAvailableBytes() : null;
		const freeMem = availMem ?? os.freemem();
		const usedMem = Math.max(0, totalMem - freeMem);
		const load1 = os.loadavg()[0] ?? 0;
		const cpuCount = Math.max(1, os.cpus().length);
		const cpuPercent = Math.min(100, Math.max(0, Math.round((load1 / cpuCount) * 1000) / 10));
		const activePids = this.#activeProcs.get(botId)?.size ?? 0;
		return {
			botId,
			state: container.state,
			profile: "desktop",
			image: `native-host-${this.#platform}`,
			cpuPercent,
			memoryUsageMb: Math.round((usedMem / (1024 * 1024)) * 10) / 10,
			memoryLimitMb: Math.round((totalMem / (1024 * 1024)) * 10) / 10,
			memoryPercent: totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0,
			pids: activePids,
			uptimeSec: container.startedAt ? Math.max(0, Math.round((Date.now() - container.startedAt) / 1000)) : null,
			collectedAt: Date.now(),
		};
	}

	async deleteContainer(botId: string): Promise<void> {
		this.#killBotProcesses(botId);
		this.#botStates.delete(botId);
		const id = this.#sanitizeBotId(botId);
		const defaultWorkspace = path.join(this.#dataDir, "workspaces", id);
		const sessionDir = this.sessionDirFor(id);
		const runtimeDir = this.#runtimeDirFor(id);
		await Promise.all([
			fs.rm(defaultWorkspace, { recursive: true, force: true }).catch(() => undefined),
			fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined),
			fs.rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined),
		]);
	}

	async resetSessions(botId: string): Promise<void> {
		const sessionDir = this.sessionDirFor(botId);
		await fs.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
		await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
	}

	async extractWorkspaceArchive(botId: string, tarGzBase64: string): Promise<void> {
		const { workspaceDir } = await this.#ensureDirs(botId);
		const entries = await parseSafeTarGzBase64(tarGzBase64);
		await extractSafeTarEntries(entries, workspaceDir, { privateMode: false });
	}

	/**
	 * Safely merge an exported agent seed archive into the host's agent directory:
	 * - Enforces strict allowlist (never extracts arbitrary extensions or code).
	 * - Preserves existing `auth.json` and `config.yml`, while smartly merging missing active
	 *   credentials (e.g. `devin`, `deepseek`) into existing `agent.db` (SQLite WAL-safe) and
	 *   missing custom providers into existing `models.yml`.
	 * - Merges & sanitizes `mcp.json` using `mergeMcpJsonStrings`.
	 * - Extracts skills/managed-skills safely with 0600/0700 permissions and zero world-readable temp files.
	 */
	async applyAgentSeed(
		tarGzBase64: string,
		_botIds?: readonly string[],
		options?: ApplyAgentSeedOptions,
	): Promise<ApplyAgentSeedResult> {
		const preferSeed = options?.preferSeed === true;
		const removedProviders = (options?.removedProviders ?? []).map(p => p.trim()).filter(Boolean);
		const removedCredentialProviders = (options?.removedCredentialProviders ?? []).map(p => p.trim()).filter(Boolean);
		const removedAuthJsonProviders = (options?.removedAuthJsonProviders ?? []).map(p => p.trim()).filter(Boolean);
		const entries = tarGzBase64 ? await parseSafeTarGzBase64(tarGzBase64, { allowPath: isAllowedAgentSeedPath }) : [];
		if (
			entries.length === 0 &&
			removedProviders.length === 0 &&
			removedCredentialProviders.length === 0 &&
			removedAuthJsonProviders.length === 0
		) {
			return { ok: true, seedDirUpdated: false, warnings: [] };
		}
		await fs.mkdir(this.#agentDir, { recursive: true, mode: 0o700 });
		const ompRoot = this.#explicitAgentDir
			? path.dirname(path.resolve(this.#agentDir))
			: path.join(os.homedir(), process.env.PI_CONFIG_DIR?.trim() || ".omp");

		const specialNames = new Set(["agent.db", "models.yml", "models.yaml", "auth.json", "config.yml", "mcp.json"]);
		const pluginEntries = entries.filter(e => e.path.startsWith("omp-plugins/"));
		const directEntries = entries.filter(e => !specialNames.has(e.path) && !e.path.startsWith("omp-plugins/"));
		const configEntries = entries.filter(e => e.path === "config.yml");
		const agentDbEntry = entries.find(e => e.path === "agent.db" && e.kind === "file");
		const modelsEntry = entries.find(e => (e.path === "models.yml" || e.path === "models.yaml") && e.kind === "file");
		const authEntry = entries.find(e => e.path === "auth.json" && e.kind === "file");
		const mcpEntry = entries.find(e => e.path === "mcp.json" && e.kind === "file");

		if (configEntries.length > 0) {
			await extractSafeTarEntries(configEntries, this.#agentDir, {
				privateMode: true,
				onlyIfMissing: !preferSeed,
			});
		}
		if (directEntries.length > 0) {
			await extractSafeTarEntries(directEntries, this.#agentDir, {
				privateMode: true,
				onlyIfMissing: !preferSeed,
			});
		}
		if (agentDbEntry || removedCredentialProviders.length > 0) {
			const dbPath = path.join(this.#agentDir, "agent.db");
			const existingStat = await fs.lstat(dbPath).catch(() => null);
			if (
				agentDbEntry &&
				(!existingStat || (existingStat.isFile() && !existingStat.isSymbolicLink() && existingStat.size === 0))
			) {
				await writePrivateFileNoFollow(dbPath, agentDbEntry.content);
				let seededDb: Database | null = null;
				try {
					seededDb = new Database(dbPath);
					seededDb.exec("PRAGMA busy_timeout = 5000;");
					ensureAgentDbSchemaVersion(seededDb);
				} catch {
					// ignore if not a standard sqlite schema
				} finally {
					try {
						seededDb?.close();
					} catch {
						// ignore
					}
				}
			} else if (existingStat?.isFile() && !existingStat.isSymbolicLink() && existingStat.size > 0) {
				await mergeAgentDbCredentials(dbPath, agentDbEntry ? agentDbEntry.content : null, {
					preferSeedApiKey: preferSeed,
					removedCredentialProviders,
				});
			}
		}
		if (modelsEntry || removedProviders.length > 0) {
			const modelsPath = path.join(this.#agentDir, "models.yml");
			const modelsYamlPath = path.join(this.#agentDir, "models.yaml");
			const existingYml = await fs.readFile(modelsPath, "utf8").catch(() => null);
			const existingYaml = await fs.readFile(modelsYamlPath, "utf8").catch(() => null);
			const existingModels =
				existingYml !== null && existingYaml !== null
					? mergeModelsYamlStrings(existingYaml, existingYml, { preferSeed: true })
					: (existingYml ?? existingYaml);
			const seedModelsText = modelsEntry ? new TextDecoder().decode(modelsEntry.content) : "";
			if (existingModels !== null || seedModelsText.trim()) {
				const merged = mergeModelsYamlStrings(existingModels, seedModelsText, {
					preferSeed,
					removedProviders,
				});
				await writePrivateFileNoFollow(modelsPath, merged);
				// Remove legacy models.yaml after writing canonical models.yml so deleted providers
				// never resurrect on subsequent syncs when removedProviders is empty (UX-A02).
				if (existingYaml !== null) {
					await fs.rm(modelsYamlPath, { force: true }).catch(() => undefined);
				}
			}
		}
		if (authEntry || removedAuthJsonProviders.length > 0) {
			const authPath = path.join(this.#agentDir, "auth.json");
			const existingAuth = await fs.readFile(authPath, "utf8").catch(() => null);
			const seedAuthText = authEntry ? new TextDecoder().decode(authEntry.content) : "";
			if (existingAuth !== null || seedAuthText.trim()) {
				const merged = mergeAuthJsonStrings(existingAuth, seedAuthText, {
					preferSeed,
					removedProviders: removedAuthJsonProviders,
				});
				await writePrivateFileNoFollow(authPath, merged);
			}
		}
		if (mcpEntry) {
			const mcpPath = path.join(this.#agentDir, "mcp.json");
			const existingMcp = await fs.readFile(mcpPath, "utf8").catch(() => null);
			const merged = mergeMcpJsonStrings(existingMcp, new TextDecoder().decode(mcpEntry.content), {
				includeSecrets: true,
				preferSeed,
			});
			await writePrivateFileNoFollow(mcpPath, merged);
		}
		if (pluginEntries.length > 0) {
			const pluginsDir = path.join(ompRoot, "plugins");
			await fs.mkdir(pluginsDir, { recursive: true, mode: 0o700 });
			const cacheEntries = pluginEntries
				.filter(e => e.path.startsWith("omp-plugins/cache/"))
				.map(e => ({ ...e, path: e.path.slice("omp-plugins/".length) }));
			if (cacheEntries.length > 0) {
				await extractSafeTarEntries(cacheEntries, pluginsDir, { privateMode: true });
			}
			const installedEntry = pluginEntries.find(
				e => e.path === "omp-plugins/installed_plugins.json" && e.kind === "file",
			);
			if (installedEntry) {
				const installedPath = path.join(pluginsDir, "installed_plugins.json");
				const existingInstalled = await fs.readFile(installedPath, "utf8").catch(() => null);
				const merged = mergeInstalledPluginsJson(
					existingInstalled,
					new TextDecoder().decode(installedEntry.content),
					ompRoot,
				);
				await writePrivateFileNoFollow(installedPath, merged);
			}
			const marketplacesEntry = pluginEntries.find(
				e => e.path === "omp-plugins/marketplaces.json" && e.kind === "file",
			);
			if (marketplacesEntry) {
				const marketplacesPath = path.join(ompRoot, "marketplaces.json");
				const existingMarketplaces = await fs.readFile(marketplacesPath, "utf8").catch(() => null);
				const merged = mergeMarketplacesJson(
					existingMarketplaces,
					new TextDecoder().decode(marketplacesEntry.content),
					ompRoot,
				);
				await writePrivateFileNoFollow(marketplacesPath, merged);
			}
		}
		return { ok: true, seedDirUpdated: true, warnings: [] };
	}

	async command(
		botId: string,
		args: string[],
		stdinOrOptions?: string | BotCommandOptions,
		options?: { timeoutMs?: number; env?: Record<string, string> },
	): Promise<BotCommandResult> {
		if (!Array.isArray(args) || args.length === 0) {
			throw new RequestBodyError("Command args must be a non-empty array.", 400);
		}
		const normalized = normalizeCommandCallArgs(stdinOrOptions, options);
		const validatedEnv = validateCommandEnv(normalized.env);
		const stdin = normalized.stdin;
		const { workspaceDir, sessionDir } = await this.#ensureDirs(botId);
		const isPosixShellWrapper =
			(args[0] === "sh" || args[0] === "bash" || args[0] === "/bin/sh" || args[0] === "/bin/bash") &&
			(args[1] === "-c" || args[1] === "-lc");
		const winCmdFlagIdx =
			args.length >= 2 && /(?:^|[/\\])cmd(?:\.exe)?$/i.test(args[0]!)
				? args.findIndex(item => item.toLowerCase() === "/c")
				: -1;
		const winCmdScriptIdx = winCmdFlagIdx >= 0 ? winCmdFlagIdx + 1 : -1;
		let rewriteSessions = false;
		const mappedArgs = args.map((arg, index) => {
			if ((isPosixShellWrapper && index === 2) || (winCmdScriptIdx >= 0 && index === winCmdScriptIdx)) {
				const rewritten = rewriteVirtualPathsInShellScript(
					arg,
					{
						sessionDir,
						agentDir: this.#agentDir,
						workspaceDir,
					},
					{ shell: winCmdScriptIdx >= 0 && index === winCmdScriptIdx ? "cmd" : "posix" },
				);
				if (rewritten.rewroteSessions) rewriteSessions = true;
				return rewritten.script;
			}
			if (arg === "/data/.omp/agent/sessions" || arg.startsWith("/data/.omp/agent/sessions/")) {
				rewriteSessions = true;
				return sessionDir + arg.slice("/data/.omp/agent/sessions".length);
			}
			if (arg === "/data/workspace" || arg.startsWith("/data/workspace/")) {
				return workspaceDir + arg.slice("/data/workspace".length);
			}
			if (arg === "/data/.omp/agent" || arg.startsWith("/data/.omp/agent/")) {
				return this.#agentDir + arg.slice("/data/.omp/agent".length);
			}
			return arg;
		});

		const locale = process.env.LC_ALL || process.env.LANG || "C.UTF-8";
		const child = Bun.spawn(mappedArgs, {
			cwd: workspaceDir,
			stdin: stdin !== undefined ? "pipe" : "ignore",
			stdout: "pipe",
			stderr: "pipe",
			detached: process.platform !== "win32",
			env: {
				...sanitizeNativeProxyEnv({
					...process.env,
					...(validatedEnv ?? {}),
				}),
				LANG: process.env.LANG || locale,
				LC_ALL: locale,
				OMP_BOT_ID: botId,
				...(this.#explicitAgentDir
					? { PI_CODING_AGENT_DIR: this.#agentDir, OMP_CODING_AGENT_DIR: this.#agentDir }
					: {}),
			},
		});
		let procSet = this.#activeProcs.get(botId);
		if (!procSet) {
			procSet = new Set();
			this.#activeProcs.set(botId, procSet);
		}
		procSet.add(child);
		if (stdin !== undefined && child.stdin && typeof child.stdin !== "number" && "write" in child.stdin) {
			child.stdin.write(stdin);
			child.stdin.end();
		}

		const timeoutMs = Math.max(1_000, normalized.timeoutMs ?? COMMAND_TIMEOUT_MS);
		const abort = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			abort.abort();
			killProcessGroup(child, "SIGKILL");
		}, timeoutMs);
		timer.unref?.();
		try {
			const [stdoutRaw, stderr, exitCode] = await Promise.all([
				readStreamLimited(child.stdout, MAX_COMMAND_OUTPUT_BYTES, abort.signal),
				readStreamLimited(child.stderr, MAX_COMMAND_OUTPUT_BYTES, abort.signal),
				child.exited,
			]);
			const stdout = rewriteSessions ? stdoutRaw.replaceAll(sessionDir, "/data/.omp/agent/sessions") : stdoutRaw;
			return {
				stdout,
				stderr,
				exitCode: timedOut ? 124 : exitCode,
			};
		} finally {
			clearTimeout(timer);
			this.#activeProcs.get(botId)?.delete(child);
		}
	}

	async listFiles(botId: string, dirPath: string): Promise<BotFileEntry[]> {
		await this.#ensureDirs(botId);
		const { rootDir, fullPath, namespace } = this.#resolveVirtualPath(botId, dirPath);
		const realDir = await this.#assertContainedRealPath(rootDir, fullPath);
		const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
		const entries = await fs.readdir(realDir, { withFileTypes: true });
		const results: BotFileEntry[] = [];
		const baseVirtual = posixPath.normalize(dirPath.trim() || "/data/workspace").replace(/\/+$/, "");
		for (const entry of entries) {
			const entryPath = path.join(realDir, entry.name);
			let size = 0;
			let mtime = 0;
			try {
				const st = await fs.lstat(entryPath);
				if (st.isSymbolicLink()) continue;
				size = st.size;
				mtime = Math.round(st.mtimeMs);
			} catch {
				continue;
			}
			// Match Docker supervisor.ts:1194 — return workspace-relative paths for /data/workspace listings.
			const reportedPath =
				namespace === "workspace"
					? path.relative(realRoot, entryPath).split(path.sep).join("/")
					: `${baseVirtual}/${entry.name}`;
			results.push({
				name: entry.name,
				path: reportedPath,
				kind: entry.isDirectory() ? "dir" : "file",
				size,
				updatedAt: mtime,
			});
		}
		results.sort((a, b) => (a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
		return results;
	}

	async listSessionFiles(botId: string): Promise<BotFileEntry[]> {
		const { sessionDir } = await this.#ensureDirs(botId);
		const realRoot = await fs.realpath(sessionDir).catch(() => path.resolve(sessionDir));
		const results: BotFileEntry[] = [];
		const walk = async (dir: string, relPrefix: string): Promise<void> => {
			if (results.length >= 200) return;
			const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
			for (const dirent of dirents) {
				if (results.length >= 200) break;
				if (dirent.isSymbolicLink()) continue;
				const abs = path.join(dir, dirent.name);
				const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
				if (dirent.isDirectory()) {
					await walk(abs, rel);
				} else if (dirent.isFile() && dirent.name.endsWith(".jsonl")) {
					const st = await fs.lstat(abs).catch(() => null);
					if (!st || st.isSymbolicLink()) continue;
					results.push({
						name: dirent.name,
						path: `/data/.omp/agent/sessions/${rel}`,
						kind: "file",
						size: st.size,
						updatedAt: Math.round(st.mtimeMs),
					});
				}
			}
		};
		await walk(realRoot, "");
		results.sort((a, b) => b.updatedAt - a.updatedAt);
		return results;
	}

	async readFile(botId: string, filePath: string): Promise<Uint8Array> {
		await this.#ensureDirs(botId);
		const { rootDir, fullPath } = this.#resolveVirtualPath(botId, filePath);
		const realFile = await this.#assertContainedRealPath(rootDir, fullPath);
		const lstat = await fs.lstat(fullPath);
		if (lstat.isSymbolicLink() || !lstat.isFile()) {
			throw new RequestBodyError("Not a regular file.", 400);
		}
		if (lstat.size > MAX_FILE_BODY_BYTES) {
			throw new RequestBodyError("File too large.", 413);
		}
		const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
		const handle = await fs.open(realFile, flags);
		try {
			const fstat = await handle.stat();
			if (!fstat.isFile()) {
				throw new RequestBodyError("Not a regular file.", 400);
			}
			if (fstat.size > MAX_FILE_BODY_BYTES) {
				throw new RequestBodyError("File too large.", 413);
			}
			const data = await handle.readFile();
			if (data.byteLength > MAX_FILE_BODY_BYTES) {
				throw new RequestBodyError("File too large.", 413);
			}
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		} finally {
			await handle.close();
		}
	}

	async writeFile(botId: string, filePath: string, content: Uint8Array): Promise<void> {
		if (content.byteLength > MAX_FILE_BODY_BYTES) {
			throw new RequestBodyError("File too large.", 413);
		}
		await this.#ensureDirs(botId);
		const { rootDir, fullPath } = this.#resolveVirtualPath(botId, filePath);
		const parentDir = path.dirname(fullPath);
		// Verify containment component-by-component BEFORE creating any missing directories (blocks symlink mkdir escape).
		const safeParent = await this.#ensureContainedSubdir(rootDir, parentDir);
		const safeTarget = path.join(safeParent, path.basename(fullPath));
		try {
			const existing = await fs.lstat(safeTarget);
			if (existing.isSymbolicLink()) {
				throw new RequestBodyError("Refusing to write through symlink.", 400);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
		const handle = await fs.open(safeTarget, flags, 0o600);
		try {
			await handle.writeFile(content);
		} finally {
			await handle.close();
		}
	}

	async deleteFile(botId: string, filePath: string, options?: { recursive?: boolean }): Promise<void> {
		await this.#ensureDirs(botId);
		const { rootDir, fullPath } = this.#resolveVirtualPath(botId, filePath);
		if (path.resolve(fullPath) === path.resolve(rootDir)) {
			throw new RequestBodyError("Refusing to delete root directory.", 400);
		}
		const realParent = await this.#assertContainedRealPath(rootDir, path.dirname(fullPath));
		const safeTarget = path.join(realParent, path.basename(fullPath));
		let st: Stats;
		try {
			st = await fs.lstat(safeTarget);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				throw new RequestBodyError("File or directory not found.", 404);
			}
			throw err;
		}
		if (st.isSymbolicLink()) {
			throw new RequestBodyError("Refusing to delete symlink.", 400);
		}
		if (st.isDirectory()) {
			if (options?.recursive) {
				await fs.rm(safeTarget, { recursive: true, force: false });
			} else {
				try {
					await fs.rmdir(safeTarget);
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code === "ENOTEMPTY" || code === "EEXIST") {
						throw new RequestBodyError("Directory is not empty (pass recursive: true to delete).", 400);
					}
					throw err;
				}
			}
			return;
		}
		await fs.unlink(safeTarget);
	}

	async mkdir(botId: string, dirPath: string): Promise<void> {
		await this.#ensureDirs(botId);
		const { rootDir, fullPath } = this.#resolveVirtualPath(botId, dirPath);
		await this.#ensureContainedSubdir(rootDir, fullPath);
	}

	async renameFile(botId: string, fromPath: string, toPath: string): Promise<void> {
		await this.#ensureDirs(botId);
		const fromResolved = this.#resolveVirtualPath(botId, fromPath);
		const toResolved = this.#resolveVirtualPath(botId, toPath);
		if (fromResolved.namespace !== toResolved.namespace) {
			throw new RequestBodyError("Cannot move entries across storage namespaces.", 400);
		}
		if (
			path.resolve(fromResolved.fullPath) === path.resolve(fromResolved.rootDir) ||
			path.resolve(toResolved.fullPath) === path.resolve(toResolved.rootDir)
		) {
			throw new RequestBodyError("Refusing to rename root directory.", 400);
		}
		const realFromParent = await this.#assertContainedRealPath(
			fromResolved.rootDir,
			path.dirname(fromResolved.fullPath),
		);
		const safeFrom = path.join(realFromParent, path.basename(fromResolved.fullPath));
		let fromStat: Stats;
		try {
			fromStat = await fs.lstat(safeFrom);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				throw new RequestBodyError("Source path not found.", 404);
			}
			throw err;
		}
		if (fromStat.isSymbolicLink()) {
			throw new RequestBodyError("Refusing to rename symlink.", 400);
		}
		const realToParent = await this.#ensureContainedSubdir(toResolved.rootDir, path.dirname(toResolved.fullPath));
		const safeTo = path.join(realToParent, path.basename(toResolved.fullPath));
		try {
			const existingTo = await fs.lstat(safeTo);
			if (existingTo.isSymbolicLink()) {
				throw new RequestBodyError("Refusing to overwrite symlink.", 400);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		await fs.rename(safeFrom, safeTo);
	}

	async openTerminal(
		botId: string,
		options: BotTerminalOptions,
		callbacks: BotTerminalCallbacks,
	): Promise<BotTerminalSession> {
		const { workspaceDir } = await this.#ensureDirs(botId);
		const cols = Math.max(20, Math.min(400, Math.floor(options.cols ?? 80)));
		const rows = Math.max(5, Math.min(200, Math.floor(options.rows ?? 24)));
		const shellArgs = resolveNativeTerminalShell(options.shell, this.#platform);
		const decoder = new TextDecoder("utf-8", { fatal: false });
		let pendingOutput = "";
		let flushTimer: NodeJS.Timeout | null = null;
		let paused = false;
		let closed = false;
		let exitNotified = false;
		let overflowNoted = false;

		const flushNow = () => {
			if (flushTimer !== null) {
				clearTimeout(flushTimer);
				flushTimer = null;
			}
			if (paused || closed || pendingOutput.length === 0) return;
			const chunk = pendingOutput;
			pendingOutput = "";
			overflowNoted = false;
			try {
				callbacks.onOutput(chunk);
			} catch {
				// isolate callback errors
			}
		};

		const scheduleFlush = () => {
			if (paused || closed || flushTimer !== null) return;
			if (pendingOutput.length >= TERMINAL_IMMEDIATE_FLUSH_CHARS) {
				flushNow();
				return;
			}
			flushTimer = setTimeout(() => {
				flushTimer = null;
				flushNow();
			}, TERMINAL_COALESCE_MS);
			flushTimer.unref?.();
		};

		const appendOutput = (text: string) => {
			if (!text || closed) return;
			if (pendingOutput.length + text.length > MAX_TERMINAL_PAUSE_BUFFER_CHARS) {
				const notice = overflowNoted ? "" : "\r\n[output truncated due to backpressure]\r\n";
				overflowNoted = true;
				const combined = pendingOutput + text;
				pendingOutput =
					notice +
					combined.slice(Math.max(0, combined.length - (MAX_TERMINAL_PAUSE_BUFFER_CHARS - notice.length)));
			} else {
				pendingOutput += text;
			}
			scheduleFlush();
		};

		const locale = process.env.LC_ALL || process.env.LANG || "C.UTF-8";
		const child = Bun.spawn(shellArgs, {
			cwd: workspaceDir,
			detached: process.platform !== "win32",
			env: {
				...sanitizeNativeProxyEnv(process.env),
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
				LANG: process.env.LANG || locale,
				LC_ALL: locale,
				OMP_BOT_ID: botId,
				...(this.#explicitAgentDir
					? { PI_CODING_AGENT_DIR: this.#agentDir, OMP_CODING_AGENT_DIR: this.#agentDir }
					: {}),
			},
			terminal: {
				cols,
				rows,
				name: "xterm-256color",
				data(_term, data) {
					appendOutput(decoder.decode(data, { stream: true }));
				},
			},
		});

		const cleanup = (notifyExit = false, exitCode = 0, killChild = true) => {
			if (closed) return;
			closed = true;
			if (flushTimer !== null) {
				clearTimeout(flushTimer);
				flushTimer = null;
			}
			const tail = decoder.decode();
			if (tail) pendingOutput += tail;
			if (pendingOutput.length > 0 && notifyExit) {
				const finalChunk = pendingOutput;
				pendingOutput = "";
				try {
					callbacks.onOutput(finalChunk);
				} catch {
					// ignore
				}
			} else {
				pendingOutput = "";
			}
			this.#activeTerminals.get(botId)?.delete(forceCloseSession);
			try {
				if (child.terminal && !child.terminal.closed) {
					child.terminal.close();
				}
			} catch {
				// ignore terminal close error
			}
			if (killChild) {
				killProcessGroup(child, "SIGTERM");
				const killer = setTimeout(() => {
					killProcessGroup(child, "SIGKILL");
				}, 1_000);
				killer.unref?.();
			}
			if (notifyExit && !exitNotified) {
				exitNotified = true;
				try {
					callbacks.onExit(exitCode);
				} catch {
					// ignore
				}
			}
		};

		const closeSession = () => {
			cleanup(false, 0, true);
		};

		const forceCloseSession = () => {
			cleanup(true, -1, true);
		};

		let termSet = this.#activeTerminals.get(botId);
		if (!termSet) {
			termSet = new Set();
			this.#activeTerminals.set(botId, termSet);
		}
		termSet.add(forceCloseSession);

		void child.exited.then(code => {
			cleanup(true, code, false);
		});

		return {
			write: data => {
				if (closed || !child.terminal || child.terminal.closed) return;
				try {
					child.terminal.write(data);
				} catch {
					// terminal closing
				}
			},
			resize: (nextCols, nextRows) => {
				if (closed || !child.terminal || child.terminal.closed) return;
				const c = Math.max(20, Math.min(400, Math.floor(nextCols)));
				const r = Math.max(5, Math.min(200, Math.floor(nextRows)));
				try {
					child.terminal.resize(c, r);
				} catch {
					// terminal closing
				}
			},
			pause: () => {
				paused = true;
				if (flushTimer !== null) {
					clearTimeout(flushTimer);
					flushTimer = null;
				}
			},
			resume: () => {
				if (!paused) return;
				paused = false;
				flushNow();
			},
			close: closeSession,
		};
	}

	async syncSeed(_botId: string): Promise<{ ok: boolean }> {
		return { ok: true };
	}

	async fetchVncAsset(_botId: string, _assetPath: string): Promise<Response> {
		return new Response("Native host mode uses the host OS desktop directly (no container VNC).", { status: 501 });
	}

	openVncSocket(_botId: string): WebSocket {
		throw new Error("Native host mode uses the host OS desktop directly (no container VNC).");
	}

	async connectExec(
		bot: BotProfile,
		_routineToken: string,
		onMessage: (frame: unknown) => void,
		onClose: () => void,
		extraEnv?: Record<string, string>,
	): Promise<ExecSession> {
		const { workspaceDir, sessionDir, runtimeDir } = await this.#ensureDirs(bot.id);
		this.#botStates.set(bot.id, {
			state: "running",
			startedAt: this.#botStates.get(bot.id)?.startedAt ?? Date.now(),
		});
		const approvalParam = bot.approvalMode as string | undefined;
		const approvalMode =
			approvalParam === "full-auto" || approvalParam === "yolo"
				? "yolo"
				: approvalParam === "ask" || approvalParam === "always-ask"
					? "always-ask"
					: "write";
		const actMode: BotActMode = bot.actMode && ALLOWED_ACT_MODES.has(bot.actMode) ? bot.actMode : "auto";
		const computerEnabled = bot.computerEnabled === true;
		const computerTakeover: BotComputerTakeover =
			bot.computerTakeover && ALLOWED_TAKEOVER_POLICIES.has(bot.computerTakeover)
				? bot.computerTakeover
				: "fallback";

		// Startup sweep (once per bot per supervisor lifetime): remove stale per-exec overlay/prompt files from crashes.
		if (!this.#sweptRuntimeBots.has(bot.id)) {
			this.#sweptRuntimeBots.add(bot.id);
			try {
				const staleEntries = await fs.readdir(runtimeDir);
				for (const name of staleEntries) {
					if (/^(?:overlay(?:-[0-9a-f-]+)?\.yml|prompt(?:-[0-9a-f-]+)?\.md)$/i.test(name)) {
						await fs.unlink(path.join(runtimeDir, name)).catch(() => undefined);
					}
				}
			} catch {
				// ignore runtimeDir sweep failures
			}
		}

		// Unique per-exec overlay & prompt paths (mode 0600) so concurrent primary / branch /
		// quarantined sessions never clobber each other's config or system prompt (P4-02).
		const execId = randomUUID();
		const overlayPath = path.join(runtimeDir, `overlay-${execId}.yml`);
		const overlayYaml = [
			"act:",
			`  enabled: ${actMode}`,
			"computer:",
			`  enabled: ${computerEnabled}`,
			`  takeover: ${computerTakeover}`,
			"task:",
			`  crossInstance: ${bot.crossInstance === true}`,
			BOT_SIDECAR_RETRY_YAML,
			"",
		].join("\n");
		await fs.writeFile(overlayPath, overlayYaml, { encoding: "utf8", mode: 0o600 });

		const promptPath = path.join(runtimeDir, `prompt-${execId}.md`);
		const instructions = bot.instructions?.trim() ? bot.instructions : null;
		if (instructions) {
			await fs.writeFile(promptPath, instructions, { encoding: "utf8", mode: 0o600 });
		}
		const cleanupExecFiles = () => {
			void fs.unlink(overlayPath).catch(() => undefined);
			if (instructions) {
				void fs.unlink(promptPath).catch(() => undefined);
			}
		};

		const args = [
			this.#ompBin,
			"--mode",
			"rpc-ui",
			"--config",
			overlayPath,
			"--cwd",
			workspaceDir,
			"--session-dir",
			sessionDir,
			"--approval-mode",
			approvalMode,
		];
		const model = bot.model?.trim() || null;
		if (model && !isDefaultPrimaryModelKey(model)) args.push(`--model=${model}`);
		if (instructions) args.push("--append-system-prompt", promptPath);

		const validatedExtraEnv: Record<string, string> = {};
		if (extraEnv) {
			let count = 0;
			for (const [key, val] of Object.entries(extraEnv)) {
				if (count >= MAX_EXEC_EXTRA_ENV_ENTRIES) break;
				if (
					isValidVaultKeyName(key) &&
					!RESERVED_EXEC_ENV_KEYS.has(key) &&
					typeof val === "string" &&
					!val.includes("\0")
				) {
					validatedExtraEnv[key] = val;
					count += 1;
				}
			}
		}

		const locale = process.env.LC_ALL || process.env.LANG || "C.UTF-8";
		let child: Subprocess<"pipe", "pipe", "pipe">;
		try {
			child = Bun.spawn(args, {
				cwd: workspaceDir,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				detached: process.platform !== "win32",
				env: {
					...sanitizeNativeProxyEnv({
						...process.env,
						...validatedExtraEnv,
					}),
					LANG: process.env.LANG || locale,
					LC_ALL: locale,
					OMP_BOT_ID: bot.id,
					...(this.#explicitAgentDir
						? { PI_CODING_AGENT_DIR: this.#agentDir, OMP_CODING_AGENT_DIR: this.#agentDir }
						: {}),
				},
			});
		} catch (err) {
			cleanupExecFiles();
			throw err;
		}
		let procSet = this.#activeProcs.get(bot.id);
		if (!procSet) {
			procSet = new Set();
			this.#activeProcs.set(bot.id, procSet);
		}
		procSet.add(child);

		const writeLine = (frame: object): void => {
			const stdin = child.stdin;
			if (!stdin || typeof stdin === "number" || !("write" in stdin)) return;
			try {
				stdin.write(`${JSON.stringify(frame)}\n`);
			} catch {
				// process closing
			}
		};

		const pending: unknown[] = [];
		const reassembler = new ChunkReassembler();
		let readySeen = false;
		let negotiated = false;
		let closed = false;

		const dispatchFrame = (frame: unknown) => {
			if (typeof frame === "object" && frame !== null && "type" in frame && frame.type === "log") {
				onMessage(frame);
				return;
			}
			if (typeof frame === "object" && frame !== null && "type" in frame && frame.type === "ready" && !readySeen) {
				readySeen = true;
				writeLine({ type: "negotiate_protocol", id: "bot-negotiate", protocolVersion: 2 });
				return;
			}
			if (
				typeof frame === "object" &&
				frame !== null &&
				"type" in frame &&
				frame.type === "response" &&
				"command" in frame &&
				frame.command === "negotiate_protocol"
			) {
				negotiated = true;
				writeLine({
					type: "set_event_filter",
					id: "bot-event-filter",
					events: BOT_EVENT_FILTER_TYPES,
					messageUpdates: "delta",
				});
				for (const buffered of pending.splice(0)) onMessage(buffered);
				onMessage({ type: "ready" });
				return;
			}
			if (negotiated) onMessage(frame);
			else pending.push(frame);
		};

		const stdoutDone = readLines(child.stdout, line => {
			if (closed) return;
			let frame: unknown;
			try {
				frame = JSON.parse(line) as unknown;
			} catch {
				onMessage({ type: "log", level: "info", message: line });
				return;
			}
			const frameType =
				typeof frame === "object" && frame !== null && !Array.isArray(frame)
					? (frame as Record<string, unknown>).type
					: undefined;
			if (frameType === "rpc_chunk") {
				try {
					const assembled = reassembler.feed(frame as RpcChunkFrame);
					if (assembled !== null) {
						dispatchFrame(JSON.parse(assembled.toString("utf8")) as unknown);
					}
				} catch {
					reassembler.clear();
				}
				return;
			}
			if (frameType !== "log" && reassembler.pending) reassembler.clear();
			dispatchFrame(frame);
		});

		const stderrDone = readLines(child.stderr, line => {
			if (closed) return;
			onMessage({ type: "log", level: "error", message: line });
		});

		void child.exited.then(async code => {
			this.#activeProcs.get(bot.id)?.delete(child);
			cleanupExecFiles();
			// Drain buffered stderr/stdout before closing so immediate startup crash logs are never dropped.
			await Promise.race([Promise.allSettled([stderrDone, stdoutDone]), Bun.sleep(1_000)]);
			if (closed) return;
			closed = true;
			onMessage({
				type: "log",
				level: code === 0 ? "info" : "error",
				message: `Bot process exited (${code}).`,
			});
			onClose();
		});

		return {
			send: frame => {
				if (closed) return;
				writeLine(frame);
			},
			close: () => {
				if (closed) return;
				closed = true;
				this.#activeProcs.get(bot.id)?.delete(child);
				killProcessGroup(child, "SIGTERM");
				const killer = setTimeout(() => {
					killProcessGroup(child, "SIGKILL");
				}, 1_500);
				killer.unref?.();
			},
		};
	}

	async dispose(): Promise<void> {
		for (const terminals of this.#activeTerminals.values()) {
			for (const closeFn of [...terminals]) {
				try {
					closeFn();
				} catch {
					// ignore
				}
			}
			terminals.clear();
		}
		this.#activeTerminals.clear();
		const procs: Array<Subprocess<"pipe" | "ignore", "pipe", "pipe">> = [];
		for (const procSet of this.#activeProcs.values()) {
			for (const child of procSet) {
				procs.push(child);
			}
		}
		this.#activeProcs.clear();
		for (const [botId, rec] of this.#botStates.entries()) {
			this.#botStates.set(botId, { ...rec, state: "stopped", startedAt: null });
		}
		if (procs.length === 0) return;

		const remaining = new Set(procs);
		const exitPromises = procs.map(child =>
			child.exited
				.catch(() => undefined)
				.finally(() => {
					remaining.delete(child);
				}),
		);
		for (const child of procs) {
			killProcessGroup(child, "SIGTERM");
		}
		await Promise.race([Promise.allSettled(exitPromises), Bun.sleep(1_500)]);
		if (remaining.size > 0) {
			for (const child of remaining) {
				killProcessGroup(child, "SIGKILL");
			}
			await Promise.race([Promise.allSettled(exitPromises), Bun.sleep(500)]);
		}
	}
}
