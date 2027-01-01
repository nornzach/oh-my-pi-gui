import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotLabServiceStatus } from "../bot-protocol";
import { isValidVaultKeyName, redactPreservingVaultPlaceholders, VAULT_KEY_NAME_RE } from "./secret-vault";
import { redactBotSecrets } from "./secrets";

const ALLOWED_MUTATION_SUBDIRS = new Set(["scripts", "services", "evals", "datasets"]);
const SERVICE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const DEFAULT_MAX_SERVICES = 6;
const DEFAULT_MAX_SCRIPT_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_SCRIPT_TIMEOUT_MS = 30_000;
const MIN_SCRIPT_TIMEOUT_MS = 500;
const MAX_SCRIPT_TIMEOUT_MS = 120_000;
const MAX_SERVICE_LOG_LINES = 200;
const MAX_SERVICE_LOG_LINE_CHARS = 2_048;
const DEFAULT_RESTART_BACKOFF_MS: readonly number[] = [1_000, 3_000, 10_000];
const DEFAULT_CRASH_WINDOW_MS = 60_000;
const DEFAULT_MAX_CRASHES_IN_WINDOW = 3;
const GIT_TIMEOUT_MS = 10_000;
const MANIFEST_FILENAME = "manifest.json";
const SERVICES_STATE_FILENAME = "services-state.json";
const DEFAULT_VAULT_REDACTION_CACHE_TTL_MS = 30_000;
const NODE_VERSION_TIMEOUT_MS = 2_000;
const MIN_REDACT_VALUE_LENGTH = 6;
const TS_SCRIPT_EXTS = new Set([".ts", ".mts", ".cts"]);
const SAFE_SUBPROCESS_ENV_KEYS = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"NODE_ENV",
	"SYSTEMROOT",
	"COMSPEC",
	"PATHEXT",
	"APPDATA",
	"LOCALAPPDATA",
] as const;

const DEFAULT_GITIGNORE = `.DS_Store
Thumbs.db
*.tmp
*.swp
node_modules/
${SERVICES_STATE_FILENAME}
`;

export interface BotLabOptions {
	getVaultEnv?: () => Promise<Record<string, string>>;
	redactOutput?: (text: string) => Promise<string>;
	/** Whether absolute `cwd` paths outside `labRoot` are permitted (defaults to `false`). */
	allowExternalCwd?: boolean;
	maxServices?: number;
	maxScriptOutputBytes?: number;
	/** Optional restart backoff delays in ms (defaults to `[1_000, 3_000, 10_000]`). */
	restartBackoffMs?: readonly number[];
	/** Optional sliding crash window in ms (defaults to `60_000`). */
	crashWindowMs?: number;
	/** Optional crash threshold within crashWindowMs before stopping auto-restart (defaults to `3`). */
	maxCrashesInWindow?: number;
	/** Optional TTL in ms for caching in-memory Vault redaction needles for streaming service logs (defaults to `30_000`). */
	vaultRedactionCacheTtlMs?: number;
}

export interface BotLabScriptItem {
	name: string;
	relPath: string;
	description: string;
	size: number;
	updatedAt: number;
}

export interface BotLabListResult {
	scripts: BotLabScriptItem[];
	services: BotLabServiceStatus[];
	datasets: string[];
	evals: string[];
}

export interface BotLabWriteScriptMeta {
	description?: string;
	executable?: boolean;
}

export interface BotLabWriteScriptResult {
	relPath: string;
	absPath: string;
	bytes: number;
}

export interface BotLabRunScriptOptions {
	args?: string[];
	envKeys?: string[];
	timeoutMs?: number;
	cwd?: string;
}

export interface BotLabRunScriptResult {
	ok: boolean;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut?: boolean;
}

export interface BotLabStartServiceOptions {
	args?: string[];
	envKeys?: string[];
	cwd?: string;
}

interface LabManifestFile {
	version: 1;
	items: Record<string, { description: string; updatedAt: number }>;
}

interface PersistedServiceEntry {
	name: string;
	scriptPath: string;
	args: string[];
	envKeys?: string[];
	cwd: string;
}

interface LabServicesStateFile {
	version: 1;
	services: PersistedServiceEntry[];
}

export interface ResolvedRunner {
	command: string;
	prefixArgs: string[];
	extraEnv?: Record<string, string>;
}

interface InjectedSecretNeedle {
	keyName: string;
	needle: string;
}

interface ManagedServiceRuntime {
	name: string;
	scriptPath: string;
	absScriptPath: string;
	args: string[];
	envKeys?: string[];
	cwd: string;
	child: childProcess.ChildProcess | null;
	pid: number | null;
	running: boolean;
	desiredRunning: boolean;
	restartCount: number;
	startedAt: number | null;
	lastExitCode: number | null;
	lastError: string | null;
	crashTimestamps: number[];
	restartTimer: NodeJS.Timeout | null;
	logs: string[];
	logChain: Promise<void>;
	lastStderrLine: string | null;
	spawnPromise: Promise<void> | null;
	stopPromise: Promise<void> | null;
	generation: number;
}

function isEnoent(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
}

function isSymlinkOpenError(err: unknown): boolean {
	if (!err || typeof err !== "object" || !("code" in err)) return false;
	const code = (err as { code?: unknown }).code;
	return code === "ELOOP" || code === "EMLINK";
}

async function writeFileNoFollow(absPath: string, content: string): Promise<void> {
	const noFollow = typeof nodeFs.constants.O_NOFOLLOW === "number" ? nodeFs.constants.O_NOFOLLOW : 0;
	const flags = nodeFs.constants.O_WRONLY | nodeFs.constants.O_CREAT | nodeFs.constants.O_TRUNC | noFollow;
	const handle = await fs.open(absPath, flags, 0o666);
	try {
		const buf = Buffer.from(content, "utf8");
		let offset = 0;
		while (offset < buf.length) {
			const { bytesWritten } = await handle.write(buf, offset, buf.length - offset, offset);
			offset += bytesWritten;
		}
	} finally {
		await handle.close();
	}
}

function normalizeLabRelPath(rawPath: string): string {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		throw new Error("BotLab path is required.");
	}
	if (rawPath.includes("\0") || /[\r\n]/.test(rawPath)) {
		throw new Error("Invalid characters in BotLab path.");
	}
	const slash = rawPath.trim().replace(/\\/g, "/");
	if (slash.startsWith("/") || /^[a-zA-Z]:/.test(slash)) {
		throw new Error("BotLab path must be relative to the lab root.");
	}
	const normalized = path.posix.normalize(slash).replace(/^\.\/+/, "");
	if (
		!normalized ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		normalized.split("/").includes("..")
	) {
		throw new Error(`Path traversal rejected: "${rawPath}".`);
	}
	if (normalized.split("/").some(seg => seg.toLowerCase() === ".git")) {
		throw new Error("Access to .git metadata is prohibited.");
	}
	return normalized;
}

function assertAllowedMutationPath(normalizedRelPath: string): void {
	const parts = normalizedRelPath.split("/");
	const top = parts[0] ?? "";
	if (!ALLOWED_MUTATION_SUBDIRS.has(top) || parts.length < 2 || !parts[parts.length - 1]) {
		throw new Error(
			`BotLab write/delete path "${normalizedRelPath}" must be a file inside scripts/, services/, evals/, or datasets/.`,
		);
	}
}

function assertValidServiceName(name: string): string {
	const clean = typeof name === "string" ? name.trim() : "";
	if (!SERVICE_NAME_RE.test(clean)) {
		throw new Error(`Invalid BotLab service name "${String(name)}". Expected ${SERVICE_NAME_RE.source}.`);
	}
	return clean;
}

function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const { promise, resolve } = Promise.withResolvers<{ ok: boolean; stdout: string; stderr: string }>();
	childProcess.execFile(
		"git",
		args,
		{
			cwd,
			windowsHide: true,
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: 2 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		},
		(error, stdout, stderr) => {
			resolve({
				ok: !error,
				stdout: String(stdout ?? ""),
				stderr: String(stderr ?? error?.message ?? ""),
			});
		},
	);
	return promise;
}

const executableProbeCache = new Map<string, string>();
const nodeStripTypesCache = new Map<string, boolean>();

export function parseNodeSupportsStripTypes(versionOutput: string): boolean {
	const match = /v?(\d+)\.(\d+)/.exec(versionOutput.trim());
	if (!match) return false;
	const major = Number.parseInt(match[1]!, 10);
	const minor = Number.parseInt(match[2]!, 10);
	return major > 22 || (major === 22 && minor >= 6);
}

const WINDOWS_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
// `cmd.exe /d /s /c` treats `"` as a quote toggle (NOT `\"` escaping) and expands `%VAR%`/`!VAR!`,
// while batch shims forwarding `%*` can re-evaluate `&|<>^`. Reject unsafe arguments outright.
const WINDOWS_BATCH_UNSAFE_ARG_RE = /["\r\n\0%!&|<>^]/;

function quoteWindowsCmdToken(token: string): string {
	if (WINDOWS_BATCH_UNSAFE_ARG_RE.test(token)) {
		throw new Error(
			"Unsafe quote, control character, or cmd.exe metacharacter in Windows .cmd/.bat argument; use a native .exe binary instead.",
		);
	}
	// Double trailing backslashes so Windows CRT argv parsing cannot treat `\"` as an escaped closing quote.
	const safe = token.replace(/(\\+)$/, "$1$1");
	return `"${safe}"`;
}

/**
 * Safely wraps Windows `.cmd`/`.bat` invocations through `cmd.exe /d /s /c` with
 * `windowsVerbatimArguments: true` so Node 20.12+/Electron 34+ never throw `EINVAL`
 * (CVE-2024-27980) while rejecting BatBadBut quote/metacharacter injection (`"`, `%`, `!`, `&`, `|`, `<`, `>`, `^`).
 * Non-Windows platforms and non-batch executables are returned unchanged.
 */
export function resolveWindowsBatchSpawn(
	command: string,
	args: readonly string[],
	options?: { platform?: NodeJS.Platform; comspec?: string },
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
	const platform = options?.platform ?? process.platform;
	if (platform !== "win32" || !WINDOWS_BATCH_EXT_RE.test(command)) {
		return { command, args: [...args] };
	}
	const comspec = options?.comspec?.trim() || process.env.COMSPEC?.trim() || "cmd.exe";
	const cmdLine = [command, ...args].map(quoteWindowsCmdToken).join(" ");
	return {
		command: comspec,
		args: ["/d", "/s", "/c", `"${cmdLine}"`],
		windowsVerbatimArguments: true,
	};
}

/**
 * Checks whether a `node` binary supports `--experimental-strip-types` (Node >= 22.6).
 * Results are cached per resolved binary path on successful version probe; spawn/timeout errors are never cached.
 */
export async function nodeSupportsStripTypes(nodeBin: string): Promise<boolean> {
	const cached = nodeStripTypesCache.get(nodeBin);
	if (cached !== undefined) {
		return cached;
	}
	const invocation = resolveWindowsBatchSpawn(nodeBin, ["-v"]);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	childProcess.execFile(
		invocation.command,
		invocation.args,
		{
			windowsHide: true,
			...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			timeout: NODE_VERSION_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
		},
		(error, stdout) => {
			if (error) {
				resolve(false);
				return;
			}
			const supported = parseNodeSupportsStripTypes(String(stdout ?? ""));
			nodeStripTypesCache.set(nodeBin, supported);
			resolve(supported);
		},
	);
	return promise;
}

function getExecutableProbeDirs(): string[] {
	const pathEnv = process.env.PATH ?? "";
	const dirs = pathEnv.split(path.delimiter).filter(Boolean);
	if (process.platform !== "win32") {
		for (const fallback of [path.join(os.homedir(), ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
			if (!dirs.includes(fallback)) {
				dirs.push(fallback);
			}
		}
	}
	return dirs;
}

export async function findExecutableOnPath(binName: string): Promise<string | null> {
	const cached = executableProbeCache.get(binName);
	if (cached) {
		return cached;
	}
	const dirs = getExecutableProbeDirs();
	const rawExtensions =
		process.platform === "win32"
			? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
					.split(";")
					.filter(Boolean)
					.map(ext => ext.toLowerCase())
			: [""];
	// Prefer native `.exe`/`.com` executables ahead of `.cmd`/`.bat` shims in each directory.
	const extensions =
		process.platform === "win32"
			? [
					...rawExtensions.filter(ext => ext === ".exe" || ext === ".com"),
					...rawExtensions.filter(ext => ext !== ".exe" && ext !== ".com"),
				]
			: rawExtensions;

	for (const dir of dirs) {
		for (const ext of extensions) {
			const candidate = path.join(dir, ext && !binName.toLowerCase().endsWith(ext) ? `${binName}${ext}` : binName);
			try {
				await fs.access(candidate, fs.constants.X_OK);
				const stat = await fs.stat(candidate);
				if (!stat.isFile()) continue;
				executableProbeCache.set(binName, candidate);
				return candidate;
			} catch {
				// continue probing
			}
		}
	}
	// Never cache null misses so tools installed or PATH changes later are discovered cleanly.
	return null;
}

export async function resolveScriptRunner(
	absPath: string,
	options?: {
		findExecutable?: (binName: string) => Promise<string | null>;
		isBunRuntime?: boolean;
		checkNodeVersion?: (nodeBin: string) => Promise<boolean>;
		isElectronRuntime?: boolean;
		currentNodeVersion?: string;
		platform?: NodeJS.Platform;
	},
): Promise<ResolvedRunner> {
	const probe = options?.findExecutable ?? findExecutableOnPath;
	const isBun = options?.isBunRuntime ?? "Bun" in globalThis;
	const checkNode = options?.checkNodeVersion ?? nodeSupportsStripTypes;
	const platform = options?.platform ?? process.platform;
	const ext = path.extname(absPath).toLowerCase();
	if (ext === ".ts" || ext === ".mts" || ext === ".cts" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		const isTs = TS_SCRIPT_EXTS.has(ext);
		if (isBun) {
			return { command: process.execPath, prefixArgs: [absPath] };
		}
		const bunBin = await probe("bun");
		if (bunBin) {
			return { command: bunBin, prefixArgs: [absPath] };
		}
		const nodePrefix = isTs ? ["--experimental-strip-types", absPath] : [absPath];
		const nodeBin = await probe("node");
		if (nodeBin) {
			if (!isTs || (await checkNode(nodeBin))) {
				return { command: nodeBin, prefixArgs: nodePrefix };
			}
			// System `node` is < 22.6 and cannot run `--experimental-strip-types`.
			// Fall back to Electron's built-in Node (22.15+) or current Node >= 22.6 `process.execPath`.
			const isElectron = options?.isElectronRuntime ?? Boolean(process.versions.electron);
			const currentNodeVer = options?.currentNodeVersion ?? process.versions.node ?? "";
			if (isElectron) {
				return {
					command: process.execPath,
					prefixArgs: nodePrefix,
					extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
				};
			}
			if (parseNodeSupportsStripTypes(currentNodeVer)) {
				return {
					command: process.execPath,
					prefixArgs: nodePrefix,
				};
			}
			return { command: nodeBin, prefixArgs: nodePrefix };
		}
		return {
			command: process.execPath,
			prefixArgs: nodePrefix,
			extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
		};
	}
	if (ext === ".py") {
		const py3 = await probe("python3");
		if (py3) return { command: py3, prefixArgs: [absPath] };
		const py = await probe("python");
		return { command: py ?? "python3", prefixArgs: [absPath] };
	}
	if (ext === ".sh") {
		const bash = await probe("bash");
		if (bash) return { command: bash, prefixArgs: [absPath] };
		return { command: "sh", prefixArgs: [absPath] };
	}
	if (ext === ".ps1") {
		const pwsh = await probe("pwsh");
		const shellCmd = pwsh ?? (platform === "win32" ? ((await probe("powershell")) ?? "powershell.exe") : "pwsh");
		return {
			command: shellCmd,
			prefixArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", absPath],
		};
	}
	return { command: absPath, prefixArgs: [] };
}

function killProcessTree(child: childProcess.ChildProcess, signal: NodeJS.Signals): void {
	const pid = child.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		// Always tear down the entire Windows process tree on BOTH SIGTERM and SIGKILL so
		// wrapper termination never resolves early and leaves orphaned grandchildren behind.
		childProcess.execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, err => {
			if (!err) return;
			try {
				child.kill(signal);
			} catch {
				// already exited
			}
		});
		return;
	}
	try {
		// Negative PID signals the entire detached process group so child pipelines leave zero orphans.
		process.kill(-pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// already exited
		}
	}
}

async function terminateChildCleanly(child: childProcess.ChildProcess, graceMs = 1_500): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	let settled = false;
	const finish = (): void => {
		if (settled) return;
		settled = true;
		clearTimeout(forceTimer);
		resolve();
	};
	child.once("exit", finish);
	child.once("close", finish);
	killProcessTree(child, "SIGTERM");
	const forceTimer = setTimeout(() => {
		killProcessTree(child, "SIGKILL");
		// Guarantee termination promise never hangs even on uninterruptible children.
		const finalTimer = setTimeout(finish, 400);
		finalTimer.unref();
	}, graceMs);
	forceTimer.unref();
	await promise;
}

function buildInjectedSecretNeedles(injected: Readonly<Record<string, string>>): InjectedSecretNeedle[] {
	const needles: InjectedSecretNeedle[] = [];
	for (const [keyName, value] of Object.entries(injected)) {
		const candidates = new Set<string>();
		if (value.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(value);
		const trimmed = value.trim();
		if (trimmed.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(trimmed);
		const encoded = encodeURIComponent(trimmed);
		if (encoded !== trimmed && encoded.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(encoded);
		for (const needle of candidates) {
			needles.push({ keyName, needle });
		}
	}
	needles.sort((a, b) => b.needle.length - a.needle.length);
	return needles;
}

function mergeSecretNeedles(
	primary: readonly InjectedSecretNeedle[],
	secondary: readonly InjectedSecretNeedle[],
): InjectedSecretNeedle[] {
	if (primary.length === 0) return secondary.length === 0 ? [] : [...secondary];
	if (secondary.length === 0) return [...primary];
	const byNeedle = new Map<string, InjectedSecretNeedle>();
	for (const item of secondary) {
		byNeedle.set(item.needle, item);
	}
	for (const item of primary) {
		byNeedle.set(item.needle, item);
	}
	return [...byNeedle.values()].sort((a, b) => b.needle.length - a.needle.length);
}

async function chmodBestEffort(filePath: string, mode: number): Promise<void> {
	if (process.platform === "win32") return;
	try {
		await fs.chmod(filePath, mode);
	} catch {
		// Filesystem may not support POSIX mode bits.
	}
}

function redactLineSync(rawLine: string, needles: readonly InjectedSecretNeedle[]): string {
	if (!rawLine) return rawLine;
	let out = rawLine;
	for (const { keyName, needle } of needles) {
		if (out.includes(needle)) {
			out = out.replaceAll(needle, `[VAULT:${keyName}]`);
		}
	}
	return redactPreservingVaultPlaceholders(out);
}

function toServiceStatus(state: ManagedServiceRuntime): BotLabServiceStatus {
	return {
		name: state.name,
		scriptPath: state.scriptPath,
		running: state.running,
		pid: state.pid,
		restartCount: state.restartCount,
		startedAt: state.startedAt,
		lastExitCode: state.lastExitCode,
		lastError: state.lastError,
	};
}

/**
 * Autonomous BotLab script workspace & managed daemon supervisor (`~/.omp/bot-lab/`).
 *
 * Guarantees:
 * - Strict relative path jail + symlink escape prevention (cannot escape `labRoot` or touch `.git`).
 * - Git-versioned `scripts/`, `services/`, `datasets/`, `evals/`, `manifest.json`.
 * - Bounded timeouts, bounded stdout/stderr, `windowsHide: true`, vault env injection, and mandatory secret redaction.
 * - Managed daemons with concurrency cap, rolling 200-line redacted log ring buffer,
 *   exponential backoff auto-restart (1s -> 3s -> 10s, max 3 crashes/60s), and clean process-group teardown.
 */
export class BotLab {
	readonly #labRoot: string;
	readonly #getVaultEnv?: () => Promise<Record<string, string>>;
	readonly #redactOutput?: (text: string) => Promise<string>;
	readonly #allowExternalCwd: boolean;
	readonly #maxServices: number;
	readonly #maxScriptOutputBytes: number;
	readonly #restartBackoffMs: readonly number[];
	readonly #crashWindowMs: number;
	readonly #maxCrashesInWindow: number;
	readonly #vaultRedactionCacheTtlMs: number;
	readonly #services = new Map<string, ManagedServiceRuntime>();
	readonly #serviceLocks = new Map<string, Promise<void>>();
	readonly #inFlightSpawns = new Set<Promise<void>>();
	readonly #activeScriptChildren = new Set<childProcess.ChildProcess>();
	#vaultRedactionCache: { needles: InjectedSecretNeedle[]; expiresAt: number } | null = null;
	#vaultRedactionRefreshPromise: Promise<InjectedSecretNeedle[]> | null = null;
	#vaultRedactionCacheEpoch = 0;
	#initialized = false;
	#gitAvailable = false;
	#disposed = false;
	#queue: Promise<void> = Promise.resolve();

	constructor(labRoot: string, options?: BotLabOptions) {
		if (!labRoot?.trim()) {
			throw new Error("BotLab labRoot is required.");
		}
		this.#labRoot = path.resolve(labRoot);
		this.#getVaultEnv = options?.getVaultEnv;
		this.#redactOutput = options?.redactOutput;
		this.#allowExternalCwd = options?.allowExternalCwd === true;
		this.#maxServices = Math.max(1, Math.min(32, Math.floor(options?.maxServices ?? DEFAULT_MAX_SERVICES)));
		this.#maxScriptOutputBytes = Math.max(
			1_024,
			Math.min(1024 * 1024, Math.floor(options?.maxScriptOutputBytes ?? DEFAULT_MAX_SCRIPT_OUTPUT_BYTES)),
		);
		this.#restartBackoffMs =
			options?.restartBackoffMs && options.restartBackoffMs.length > 0
				? [...options.restartBackoffMs]
				: DEFAULT_RESTART_BACKOFF_MS;
		this.#crashWindowMs = Math.max(1_000, Math.floor(options?.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS));
		this.#maxCrashesInWindow = Math.max(1, Math.floor(options?.maxCrashesInWindow ?? DEFAULT_MAX_CRASHES_IN_WINDOW));
		this.#vaultRedactionCacheTtlMs = Math.max(
			100,
			Math.floor(options?.vaultRedactionCacheTtlMs ?? DEFAULT_VAULT_REDACTION_CACHE_TTL_MS),
		);
	}

	get labRoot(): string {
		return this.#labRoot;
	}

	/**
	 * Invalidates the in-memory Vault redaction needle cache so newly stored or rotated Vault secrets
	 * are picked up on the next streaming daemon log line without waiting for the TTL to expire.
	 */
	invalidateVaultRedactionCache(): void {
		this.#vaultRedactionCacheEpoch += 1;
		this.#vaultRedactionCache = null;
		this.#vaultRedactionRefreshPromise = null;
	}

	async #enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const run = async (): Promise<void> => {
			try {
				resolve(await fn());
			} catch (err) {
				reject(err);
			}
		};
		this.#queue = this.#queue.then(run, run);
		return promise;
	}

	async #withServiceLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.#serviceLocks.get(name) ?? Promise.resolve();
		const { promise: releasePromise, resolve: release } = Promise.withResolvers<void>();
		const chain = prev.then(
			() => releasePromise,
			() => releasePromise,
		);
		this.#serviceLocks.set(name, chain);
		await prev.catch(() => undefined);
		try {
			return await fn();
		} finally {
			release();
			if (this.#serviceLocks.get(name) === chain) {
				this.#serviceLocks.delete(name);
			}
		}
	}

	async #resolveSafePath(relPath: string): Promise<{ normalized: string; absPath: string }> {
		const normalized = normalizeLabRelPath(relPath);
		const absPath = path.resolve(this.#labRoot, normalized);
		const rootWithSep = this.#labRoot.endsWith(path.sep) ? this.#labRoot : `${this.#labRoot}${path.sep}`;
		if (absPath === this.#labRoot || !absPath.startsWith(rootWithSep)) {
			throw new Error(`Path escapes BotLab root: "${relPath}".`);
		}

		// Component-by-component lstat rejects BOTH dangling symlinks and in-jail symlinks.
		let current = this.#labRoot;
		for (const segment of normalized.split("/")) {
			current = path.join(current, segment);
			try {
				const stat = await fs.lstat(current);
				if (stat.isSymbolicLink()) {
					throw new Error(`Symlink escapes or is rejected in BotLab root: "${relPath}".`);
				}
			} catch (err) {
				if (isEnoent(err)) {
					break;
				}
				throw err;
			}
		}

		try {
			const realRoot = await fs.realpath(this.#labRoot);
			const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
			let probe = absPath;
			while (probe !== this.#labRoot && probe !== path.dirname(probe)) {
				try {
					const realProbe = await fs.realpath(probe);
					if (realProbe !== realRoot && !realProbe.startsWith(realRootWithSep)) {
						throw new Error(`Symlink escapes BotLab root: "${relPath}".`);
					}
					break;
				} catch (err) {
					if (isEnoent(err)) {
						probe = path.dirname(probe);
						continue;
					}
					throw err;
				}
			}
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}

		return { normalized, absPath };
	}

	async #resolveCwd(rawCwd?: string): Promise<string> {
		if (!rawCwd?.trim()) return this.#labRoot;
		if (rawCwd.includes("\0") || /[\r\n]/.test(rawCwd)) {
			throw new Error("Invalid characters in cwd.");
		}
		const trimmed = rawCwd.trim();
		if (trimmed === "." || trimmed === "./") {
			return this.#labRoot;
		}
		if (path.isAbsolute(trimmed)) {
			const absCwd = path.resolve(trimmed);
			if (this.#allowExternalCwd) {
				return absCwd;
			}
			const realRoot = await fs.realpath(this.#labRoot).catch(err => {
				if (isEnoent(err)) return this.#labRoot;
				throw err;
			});
			const rootWithSep = this.#labRoot.endsWith(path.sep) ? this.#labRoot : `${this.#labRoot}${path.sep}`;
			const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

			const lexicallyInside =
				absCwd === this.#labRoot ||
				absCwd.startsWith(rootWithSep) ||
				absCwd === realRoot ||
				absCwd.startsWith(realRootWithSep);
			if (!lexicallyInside) {
				throw new Error(`External cwd rejected (outside BotLab root): "${rawCwd}".`);
			}

			const matchedRealPrefix = absCwd === realRoot || absCwd.startsWith(realRootWithSep);
			const baseRoot = matchedRealPrefix ? realRoot : this.#labRoot;
			const relFromRoot = path.relative(baseRoot, absCwd).replace(/\\/g, "/");
			if (relFromRoot) {
				const segments = relFromRoot.split("/").filter(Boolean);
				if (segments.some(seg => seg.toLowerCase() === ".git")) {
					throw new Error("Access to .git metadata is prohibited.");
				}
				let current = baseRoot;
				for (const segment of segments) {
					current = path.join(current, segment);
					try {
						const stat = await fs.lstat(current);
						if (stat.isSymbolicLink()) {
							throw new Error(`External cwd rejected (symlink not allowed inside BotLab root): "${rawCwd}".`);
						}
					} catch (err) {
						if (isEnoent(err)) break;
						throw err;
					}
				}
			}

			let probe = absCwd;
			let matchedRealRoot = false;
			while (true) {
				try {
					const realProbe = await fs.realpath(probe);
					if (realProbe === realRoot || realProbe.startsWith(realRootWithSep)) {
						matchedRealRoot = true;
					} else {
						throw new Error(`External cwd rejected (outside BotLab root): "${rawCwd}".`);
					}
					break;
				} catch (err) {
					if (isEnoent(err)) {
						const parent = path.dirname(probe);
						if (parent === probe) break;
						probe = parent;
						continue;
					}
					throw err;
				}
			}

			if (!matchedRealRoot) {
				throw new Error(`External cwd rejected (outside BotLab root): "${rawCwd}".`);
			}
			return absCwd;
		}
		const { absPath } = await this.#resolveSafePath(trimmed);
		return absPath;
	}

	async #getCachedVaultNeedles(): Promise<InjectedSecretNeedle[]> {
		if (!this.#getVaultEnv) return [];
		const now = Date.now();
		if (this.#vaultRedactionCache && now < this.#vaultRedactionCache.expiresAt) {
			return this.#vaultRedactionCache.needles;
		}
		if (this.#vaultRedactionRefreshPromise) {
			return this.#vaultRedactionRefreshPromise;
		}
		const epoch = this.#vaultRedactionCacheEpoch;
		const pending = (async (): Promise<InjectedSecretNeedle[]> => {
			try {
				const vaultValues = await this.#getVaultEnv!();
				const needles = buildInjectedSecretNeedles(vaultValues);
				if (this.#vaultRedactionCacheEpoch === epoch) {
					this.#vaultRedactionCache = {
						needles,
						expiresAt: Date.now() + this.#vaultRedactionCacheTtlMs,
					};
				}
				return needles;
			} catch {
				return this.#vaultRedactionCache?.needles ?? [];
			}
		})();
		this.#vaultRedactionRefreshPromise = pending;
		void pending.finally(() => {
			if (this.#vaultRedactionRefreshPromise === pending) {
				this.#vaultRedactionRefreshPromise = null;
			}
		});
		return pending;
	}

	#getWarmSyncNeedles(syncNeedles: readonly InjectedSecretNeedle[]): readonly InjectedSecretNeedle[] {
		if (this.#vaultRedactionCache && Date.now() < this.#vaultRedactionCache.expiresAt) {
			return mergeSecretNeedles(this.#vaultRedactionCache.needles, syncNeedles);
		}
		return syncNeedles;
	}

	async #redactStreamLine(clipped: string, syncNeedles: readonly InjectedSecretNeedle[]): Promise<string> {
		if (!clipped) return clipped;
		if (this.#getVaultEnv) {
			const vaultNeedles = await this.#getCachedVaultNeedles();
			const merged = mergeSecretNeedles(vaultNeedles, syncNeedles);
			return redactLineSync(clipped, merged);
		}
		if (this.#redactOutput) {
			return this.#redactText(clipped);
		}
		return redactLineSync(clipped, syncNeedles);
	}

	async #redactText(text: string): Promise<string> {
		if (!text) return text;
		let out = text;
		if (this.#redactOutput) {
			try {
				out = await this.#redactOutput(out);
			} catch {
				// Fall through to pattern redaction so errors never leak unredacted text.
			}
		}
		return redactPreservingVaultPlaceholders(out);
	}

	async #buildSubprocessEnv(
		envKeys?: readonly string[],
		extraEnv?: Record<string, string>,
	): Promise<{ env: NodeJS.ProcessEnv; injectedSecrets: Record<string, string> }> {
		const env: NodeJS.ProcessEnv = {};
		for (const key of SAFE_SUBPROCESS_ENV_KEYS) {
			if (process.env[key] !== undefined) {
				env[key] = process.env[key];
			}
		}

		const injectedSecrets: Record<string, string> = {};
		if (envKeys && envKeys.length > 0) {
			const validKeys: string[] = [];
			for (const rawKey of envKeys) {
				const key = typeof rawKey === "string" ? rawKey.trim() : "";
				if (!isValidVaultKeyName(key)) {
					throw new Error(
						`Invalid vault envKey "${String(rawKey)}". Expected env-safe uppercase identifier matching ${VAULT_KEY_NAME_RE.source}.`,
					);
				}
				validKeys.push(key);
			}
			if (this.#getVaultEnv) {
				const epoch = this.#vaultRedactionCacheEpoch;
				const vaultValues = await this.#getVaultEnv();
				if (this.#vaultRedactionCacheEpoch === epoch) {
					this.#vaultRedactionCache = {
						needles: buildInjectedSecretNeedles(vaultValues),
						expiresAt: Date.now() + this.#vaultRedactionCacheTtlMs,
					};
				}
				for (const key of validKeys) {
					if (Object.hasOwn(vaultValues, key)) {
						env[key] = vaultValues[key];
						injectedSecrets[key] = vaultValues[key]!;
					}
				}
			}
		}

		if (extraEnv) {
			for (const [key, value] of Object.entries(extraEnv)) {
				env[key] = value;
			}
		}
		return { env, injectedSecrets };
	}

	async #readManifest(): Promise<LabManifestFile> {
		const manifestPath = path.join(this.#labRoot, MANIFEST_FILENAME);
		try {
			const raw = await fs.readFile(manifestPath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rec = parsed as { items?: unknown };
				if (rec.items && typeof rec.items === "object" && !Array.isArray(rec.items)) {
					return { version: 1, items: { ...(rec.items as LabManifestFile["items"]) } };
				}
			}
		} catch (err) {
			if (!isEnoent(err)) {
				// Corrupted manifest falls back cleanly to empty manifest.
			}
		}
		return { version: 1, items: {} };
	}

	async #writeManifest(manifest: LabManifestFile): Promise<void> {
		const manifestPath = path.join(this.#labRoot, MANIFEST_FILENAME);
		const tmpPath = path.join(this.#labRoot, `.${MANIFEST_FILENAME}.${process.pid}.${crypto.randomUUID()}.tmp`);
		try {
			await fs.writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
			await fs.rename(tmpPath, manifestPath);
		} catch (err) {
			try {
				await fs.unlink(tmpPath);
			} catch {
				// ignore cleanup failure
			}
			throw err;
		}
	}

	async #readServicesState(): Promise<LabServicesStateFile> {
		const statePath = path.join(this.#labRoot, SERVICES_STATE_FILENAME);
		try {
			const raw = await fs.readFile(statePath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rec = parsed as { services?: unknown };
				if (Array.isArray(rec.services)) {
					const entries: PersistedServiceEntry[] = [];
					for (const item of rec.services) {
						if (!item || typeof item !== "object" || Array.isArray(item)) continue;
						const rawEntry = item as Record<string, unknown>;
						const name = typeof rawEntry.name === "string" ? rawEntry.name.trim() : "";
						const scriptPath = typeof rawEntry.scriptPath === "string" ? rawEntry.scriptPath.trim() : "";
						if (!SERVICE_NAME_RE.test(name) || !scriptPath) continue;
						const args = Array.isArray(rawEntry.args)
							? rawEntry.args.filter((arg): arg is string => typeof arg === "string")
							: [];
						const rawEnvKeys = Array.isArray(rawEntry.envKeys)
							? rawEntry.envKeys
									.filter((k): k is string => typeof k === "string" && isValidVaultKeyName(k.trim()))
									.map(k => k.trim())
							: undefined;
						const envKeys = rawEnvKeys && rawEnvKeys.length > 0 ? [...new Set(rawEnvKeys)] : undefined;
						const cwd =
							typeof rawEntry.cwd === "string" && rawEntry.cwd.trim() ? rawEntry.cwd.trim() : this.#labRoot;
						entries.push({
							name,
							scriptPath,
							args,
							...(envKeys ? { envKeys } : {}),
							cwd,
						});
					}
					return { version: 1, services: entries };
				}
			}
		} catch (err) {
			if (!isEnoent(err)) {
				// Corrupted services-state.json falls back cleanly to empty list.
			}
		}
		return { version: 1, services: [] };
	}

	async #writeServicesState(stateFile: LabServicesStateFile): Promise<void> {
		await fs.mkdir(this.#labRoot, { recursive: true });
		const statePath = path.join(this.#labRoot, SERVICES_STATE_FILENAME);
		const tmpPath = path.join(this.#labRoot, `.${SERVICES_STATE_FILENAME}.${process.pid}.${crypto.randomUUID()}.tmp`);
		try {
			await fs.writeFile(tmpPath, `${JSON.stringify(stateFile, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
			await chmodBestEffort(tmpPath, 0o600);
			await fs.rename(tmpPath, statePath);
			await chmodBestEffort(statePath, 0o600);
		} catch (err) {
			try {
				await fs.unlink(tmpPath);
			} catch {
				// ignore cleanup failure
			}
			throw err;
		}
	}

	async #upsertPersistedService(state: ManagedServiceRuntime): Promise<void> {
		const entry: PersistedServiceEntry = {
			name: state.name,
			scriptPath: state.scriptPath,
			args: [...state.args],
			...(state.envKeys && state.envKeys.length > 0 ? { envKeys: [...state.envKeys] } : {}),
			cwd: state.cwd,
		};
		await this.#enqueue(async () => {
			const current = await this.#readServicesState();
			const filtered = current.services.filter(item => item.name !== entry.name);
			filtered.push(entry);
			filtered.sort((a, b) => a.name.localeCompare(b.name));
			await this.#writeServicesState({ version: 1, services: filtered });
		});
	}

	async #removePersistedService(name: string): Promise<void> {
		await this.#enqueue(async () => {
			const current = await this.#readServicesState();
			const filtered = current.services.filter(item => item.name !== name);
			if (filtered.length === current.services.length) return;
			await this.#writeServicesState({ version: 1, services: filtered });
		});
	}

	async #removePersistedServiceBestEffort(name: string): Promise<void> {
		try {
			await this.#removePersistedService(name);
		} catch {
			// Best-effort persistence cleanup; never break teardown or error handlers.
		}
	}

	async #ensureGitBestEffort(): Promise<void> {
		const versionRes = await runGit(this.#labRoot, ["--version"]);
		if (!versionRes.ok) {
			this.#gitAvailable = false;
			return;
		}
		let hasGit = false;
		try {
			const stat = await fs.stat(path.join(this.#labRoot, ".git"));
			hasGit = stat.isDirectory() || stat.isFile();
		} catch (err) {
			if (!isEnoent(err)) return;
		}
		if (!hasGit) {
			const initRes = await runGit(this.#labRoot, ["init"]);
			if (!initRes.ok) {
				this.#gitAvailable = false;
				return;
			}
		}
		const nameRes = await runGit(this.#labRoot, ["config", "--get", "user.name"]);
		if (!nameRes.ok || !nameRes.stdout.trim()) {
			await runGit(this.#labRoot, ["config", "user.name", "omp-bot-lab"]);
		}
		const emailRes = await runGit(this.#labRoot, ["config", "--get", "user.email"]);
		if (!emailRes.ok || !emailRes.stdout.trim()) {
			await runGit(this.#labRoot, ["config", "user.email", "bot-lab@omp.local"]);
		}
		this.#gitAvailable = true;
	}

	async #commitBestEffort(paths: readonly string[], message: string): Promise<void> {
		if (!this.#gitAvailable || paths.length === 0) return;
		const addRes = await runGit(this.#labRoot, ["add", "-A", "--", ...paths]);
		if (!addRes.ok) return;
		const diffRes = await runGit(this.#labRoot, ["diff", "--cached", "--quiet"]);
		if (diffRes.ok) return;
		const cleanMsg =
			redactBotSecrets(message)
				.replace(/[\r\n]+/g, " ")
				.trim()
				.slice(0, 180) || "lab: update";
		await runGit(this.#labRoot, ["commit", "-m", cleanMsg, "--no-gpg-sign"]);
	}

	async ensureInitialized(): Promise<void> {
		if (this.#initialized) return;
		await this.#enqueue(async () => {
			if (this.#initialized) return;
			await fs.mkdir(this.#labRoot, { recursive: true });
			await Promise.all([
				fs.mkdir(path.join(this.#labRoot, "scripts"), { recursive: true }),
				fs.mkdir(path.join(this.#labRoot, "services"), { recursive: true }),
				fs.mkdir(path.join(this.#labRoot, "datasets"), { recursive: true }),
				fs.mkdir(path.join(this.#labRoot, "evals"), { recursive: true }),
			]);

			const gitignorePath = path.join(this.#labRoot, ".gitignore");
			try {
				await fs.access(gitignorePath);
			} catch (err) {
				if (isEnoent(err)) {
					await fs.writeFile(gitignorePath, DEFAULT_GITIGNORE, "utf8");
				}
			}

			const manifestPath = path.join(this.#labRoot, MANIFEST_FILENAME);
			try {
				await fs.access(manifestPath);
			} catch (err) {
				if (isEnoent(err)) {
					await this.#writeManifest({ version: 1, items: {} });
				}
			}

			await this.#ensureGitBestEffort();
			if (this.#gitAvailable) {
				const headRes = await runGit(this.#labRoot, ["rev-parse", "--verify", "HEAD"]);
				if (!headRes.ok) {
					await this.#commitBestEffort([".gitignore", MANIFEST_FILENAME], "lab(init): initialize BotLab");
				}
			}
			this.#initialized = true;
		});
	}

	async #walkSubdirFiles(subdir: string): Promise<Array<{ relPath: string; size: number; updatedAt: number }>> {
		const baseDir = path.join(this.#labRoot, subdir);
		const results: Array<{ relPath: string; size: number; updatedAt: number }> = [];
		const walk = async (dirAbs: string, relPrefix: string): Promise<void> => {
			let entries: nodeFs.Dirent[];
			try {
				entries = await fs.readdir(dirAbs, { withFileTypes: true });
			} catch (err) {
				if (isEnoent(err)) return;
				throw err;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
				const rel = relPrefix ? `${relPrefix}/${entry.name}` : `${subdir}/${entry.name}`;
				const abs = path.join(dirAbs, entry.name);
				if (entry.isDirectory()) {
					await walk(abs, rel);
				} else if (entry.isFile()) {
					try {
						const stat = await fs.stat(abs);
						results.push({ relPath: rel, size: stat.size, updatedAt: Math.round(stat.mtimeMs) });
					} catch (err) {
						if (!isEnoent(err)) throw err;
					}
				}
			}
		};
		await walk(baseDir, "");
		results.sort((a, b) => a.relPath.localeCompare(b.relPath));
		return results;
	}

	async listItems(): Promise<BotLabListResult> {
		await this.ensureInitialized();
		const [manifest, scriptFiles, serviceFiles, datasetFiles, evalFiles] = await Promise.all([
			this.#readManifest(),
			this.#walkSubdirFiles("scripts"),
			this.#walkSubdirFiles("services"),
			this.#walkSubdirFiles("datasets"),
			this.#walkSubdirFiles("evals"),
		]);

		const scripts: BotLabScriptItem[] = scriptFiles.map(file => ({
			name: path.posix.basename(file.relPath),
			relPath: file.relPath,
			description: manifest.items[file.relPath]?.description ?? "",
			size: file.size,
			updatedAt: file.updatedAt,
		}));

		const servicesByScript = new Set<string>();
		const services: BotLabServiceStatus[] = [];
		for (const state of this.#services.values()) {
			servicesByScript.add(state.scriptPath);
			services.push(toServiceStatus(state));
		}
		for (const file of serviceFiles) {
			if (servicesByScript.has(file.relPath)) continue;
			const baseName = path.posix.basename(file.relPath, path.posix.extname(file.relPath));
			const defaultName = SERVICE_NAME_RE.test(baseName) ? baseName : `svc-${services.length + 1}`;
			if (this.#services.has(defaultName)) continue;
			services.push({
				name: defaultName,
				scriptPath: file.relPath,
				running: false,
				pid: null,
				restartCount: 0,
				startedAt: null,
				lastExitCode: null,
				lastError: null,
			});
		}
		services.sort((a, b) => a.name.localeCompare(b.name));

		return {
			scripts,
			services,
			datasets: datasetFiles.map(f => f.relPath),
			evals: evalFiles.map(f => f.relPath),
		};
	}

	async writeScript(relPath: string, content: string, meta?: BotLabWriteScriptMeta): Promise<BotLabWriteScriptResult> {
		await this.ensureInitialized();
		const { normalized } = await this.#resolveSafePath(relPath);
		assertAllowedMutationPath(normalized);

		return this.#enqueue(async () => {
			const verified = await this.#resolveSafePath(relPath);
			assertAllowedMutationPath(verified.normalized);
			await fs.mkdir(path.dirname(verified.absPath), { recursive: true });
			try {
				await writeFileNoFollow(verified.absPath, content);
			} catch (err) {
				if (isSymlinkOpenError(err)) {
					throw new Error(`Symlink escapes or is rejected in BotLab root: "${relPath}".`);
				}
				throw err;
			}
			const shouldExec = meta?.executable === true || path.extname(verified.absPath).toLowerCase() === ".sh";
			if (shouldExec && process.platform !== "win32") {
				try {
					await fs.chmod(verified.absPath, 0o755);
				} catch {
					// ignore non-POSIX fs chmod error
				}
			}
			const manifest = await this.#readManifest();
			const existing = manifest.items[verified.normalized];
			manifest.items[verified.normalized] = {
				description:
					meta?.description !== undefined
						? redactBotSecrets(meta.description.replace(/\s+/g, " ").trim()).slice(0, 240)
						: (existing?.description ?? ""),
				updatedAt: Date.now(),
			};
			await this.#writeManifest(manifest);
			await this.#commitBestEffort([verified.normalized, MANIFEST_FILENAME], `lab: write ${verified.normalized}`);
			return {
				relPath: verified.normalized,
				absPath: verified.absPath,
				bytes: Buffer.byteLength(content, "utf8"),
			};
		});
	}

	async deleteScript(relPath: string): Promise<boolean> {
		await this.ensureInitialized();
		const { normalized, absPath } = await this.#resolveSafePath(relPath);
		assertAllowedMutationPath(normalized);

		// Stop any running or managed services tied to this script before unlinking.
		const matchingServiceNames: string[] = [];
		for (const state of this.#services.values()) {
			if (state.scriptPath === normalized) {
				matchingServiceNames.push(state.name);
			}
		}
		for (const svcName of matchingServiceNames) {
			const current = this.#services.get(svcName);
			if (current) {
				current.desiredRunning = false;
				current.generation += 1;
				if (current.restartTimer) {
					clearTimeout(current.restartTimer);
					current.restartTimer = null;
				}
			}
			await this.#withServiceLock(svcName, async () => {
				const live = this.#services.get(svcName);
				if (!live || live.scriptPath !== normalized) return;
				await this.#stopServiceInternal(svcName, { persistRemoval: !this.#disposed });
				this.#services.delete(svcName);
			});
		}

		return this.#enqueue(async () => {
			try {
				await fs.unlink(absPath);
			} catch (err) {
				if (isEnoent(err)) return false;
				throw err;
			}
			const manifest = await this.#readManifest();
			if (Object.hasOwn(manifest.items, normalized)) {
				delete manifest.items[normalized];
				await this.#writeManifest(manifest);
			}
			await this.#commitBestEffort([normalized, MANIFEST_FILENAME], `lab: delete ${normalized}`);
			return true;
		});
	}

	async runScript(relPath: string, options?: BotLabRunScriptOptions): Promise<BotLabRunScriptResult> {
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		await this.ensureInitialized();
		const { normalized, absPath } = await this.#resolveSafePath(relPath);
		if (normalized === MANIFEST_FILENAME || normalized === SERVICES_STATE_FILENAME || normalized === ".gitignore") {
			throw new Error(`Cannot execute lab metadata file "${normalized}".`);
		}
		try {
			const stat = await fs.stat(absPath);
			if (!stat.isFile()) {
				throw new Error(`BotLab script "${normalized}" is not a file.`);
			}
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error(`BotLab script "${normalized}" does not exist.`);
			}
			throw err;
		}

		const timeoutMs = Math.max(
			MIN_SCRIPT_TIMEOUT_MS,
			Math.min(
				MAX_SCRIPT_TIMEOUT_MS,
				Math.floor(
					typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
						? options.timeoutMs
						: DEFAULT_SCRIPT_TIMEOUT_MS,
				),
			),
		);
		const cwd = await this.#resolveCwd(options?.cwd);
		const runner = await resolveScriptRunner(absPath);
		const { env } = await this.#buildSubprocessEnv(options?.envKeys, runner.extraEnv);
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		const spawnArgs = [...runner.prefixArgs, ...(options?.args ?? [])];
		const invocation = resolveWindowsBatchSpawn(runner.command, spawnArgs);

		const startedAt = Date.now();
		const { promise, resolve } = Promise.withResolvers<{
			exitCode: number | null;
			stdout: string;
			stderr: string;
			timedOut: boolean;
		}>();

		const child = childProcess.spawn(invocation.command, invocation.args, {
			cwd,
			env,
			windowsHide: true,
			...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.#activeScriptChildren.add(child);

		const maxBytes = this.#maxScriptOutputBytes;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let stdoutTruncated = false;
		let stderrTruncated = false;
		let timedOut = false;
		let settled = false;

		const appendChunk = (chunk: Buffer, chunks: Buffer[], currentBytes: number, setTruncated: () => void): number => {
			if (currentBytes >= maxBytes) {
				setTruncated();
				return currentBytes;
			}
			const remaining = maxBytes - currentBytes;
			if (chunk.length <= remaining) {
				chunks.push(chunk);
				return currentBytes + chunk.length;
			}
			chunks.push(chunk.subarray(0, remaining));
			setTruncated();
			return maxBytes;
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBytes = appendChunk(chunk, stdoutChunks, stdoutBytes, () => {
				stdoutTruncated = true;
			});
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBytes = appendChunk(chunk, stderrChunks, stderrBytes, () => {
				stderrTruncated = true;
			});
		});

		const finish = (exitCode: number | null, extraError?: string): void => {
			this.#activeScriptChildren.delete(child);
			if (settled) return;
			settled = true;
			clearTimeout(timeoutHandle);
			let stdoutStr = Buffer.concat(stdoutChunks).toString("utf8");
			let stderrStr = Buffer.concat(stderrChunks).toString("utf8");
			if (stdoutTruncated) stdoutStr += `\n...[output truncated at ${maxBytes} bytes]`;
			if (stderrTruncated) stderrStr += `\n...[output truncated at ${maxBytes} bytes]`;
			if (extraError) {
				stderrStr = stderrStr ? `${stderrStr}\n${extraError}` : extraError;
			}
			resolve({ exitCode, stdout: stdoutStr, stderr: stderrStr, timedOut });
		};

		const timeoutHandle = setTimeout(() => {
			timedOut = true;
			killProcessTree(child, "SIGTERM");
			const killTimer = setTimeout(() => {
				killProcessTree(child, "SIGKILL");
			}, 500);
			killTimer.unref();
		}, timeoutMs);
		timeoutHandle.unref();

		child.on("error", err => {
			finish(null, err.message);
		});
		child.on("close", code => {
			finish(typeof code === "number" ? code : null);
		});

		const raw = await promise;
		const [stdout, stderr] = await Promise.all([this.#redactText(raw.stdout), this.#redactText(raw.stderr)]);
		const durationMs = Math.max(0, Date.now() - startedAt);
		return {
			ok: !raw.timedOut && raw.exitCode === 0,
			exitCode: raw.exitCode,
			stdout,
			stderr,
			durationMs,
			...(raw.timedOut ? { timedOut: true } : {}),
		};
	}

	// ---- Managed Daemon Services ----

	#activeServiceCount(excludeName?: string): number {
		let count = 0;
		for (const state of this.#services.values()) {
			if (excludeName && state.name === excludeName) continue;
			if (state.running || state.desiredRunning) count += 1;
		}
		return count;
	}

	#enqueueLogLine(
		state: ManagedServiceRuntime,
		streamTag: "stdout" | "stderr",
		rawLine: string,
		syncNeedles: readonly InjectedSecretNeedle[],
	): void {
		const clipped =
			rawLine.length > MAX_SERVICE_LOG_LINE_CHARS
				? `${rawLine.slice(0, MAX_SERVICE_LOG_LINE_CHARS)}...[truncated]`
				: rawLine;
		if (streamTag === "stderr") {
			// Update synchronously so child.on("exit") never races ahead of async logChain redaction.
			const syncRedacted = redactLineSync(clipped, this.#getWarmSyncNeedles(syncNeedles)).trim();
			if (syncRedacted) {
				state.lastStderrLine = syncRedacted;
			}
		}
		state.logChain = state.logChain
			.then(async () => {
				const redacted = await this.#redactStreamLine(clipped, syncNeedles);
				const entry = streamTag === "stderr" ? `[stderr] ${redacted}` : redacted;
				state.logs.push(entry);
				if (state.logs.length > MAX_SERVICE_LOG_LINES) {
					state.logs.splice(0, state.logs.length - MAX_SERVICE_LOG_LINES);
				}
				if (streamTag === "stderr" && redacted.trim()) {
					state.lastStderrLine = redacted.trim();
				}
			})
			.catch(() => {
				// never break the log chain
			});
	}

	#attachStreamLineReader(
		state: ManagedServiceRuntime,
		stream: NodeJS.ReadableStream | null,
		streamTag: "stdout" | "stderr",
		syncNeedles: readonly InjectedSecretNeedle[],
	): void {
		if (!stream) return;
		let buffer = "";
		stream.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let nlIdx = buffer.indexOf("\n");
			while (nlIdx !== -1) {
				const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
				buffer = buffer.slice(nlIdx + 1);
				this.#enqueueLogLine(state, streamTag, line, syncNeedles);
				nlIdx = buffer.indexOf("\n");
			}
			// Guard against unbounded memory growth from a daemon printing without newlines.
			if (buffer.length > MAX_SERVICE_LOG_LINE_CHARS * 2) {
				this.#enqueueLogLine(state, streamTag, buffer, syncNeedles);
				buffer = "";
			} else if (streamTag === "stderr" && buffer.trim()) {
				// Capture partial trailing stderr immediately in case process exits without a newline.
				const clippedPartial =
					buffer.length > MAX_SERVICE_LOG_LINE_CHARS
						? `${buffer.slice(0, MAX_SERVICE_LOG_LINE_CHARS)}...[truncated]`
						: buffer;
				const syncPartial = redactLineSync(clippedPartial, this.#getWarmSyncNeedles(syncNeedles)).trim();
				if (syncPartial) {
					state.lastStderrLine = syncPartial;
				}
			}
		});
		stream.on("end", () => {
			if (buffer.length > 0) {
				this.#enqueueLogLine(state, streamTag, buffer.replace(/\r$/, ""), syncNeedles);
				buffer = "";
			}
		});
	}

	async #spawnManagedService(state: ManagedServiceRuntime): Promise<void> {
		const spawnStartGen = ++state.generation;
		const run = (async (): Promise<void> => {
			const runner = await resolveScriptRunner(state.absScriptPath);
			const { env, injectedSecrets } = await this.#buildSubprocessEnv(state.envKeys, runner.extraEnv);
			if (!state.desiredRunning || this.#disposed || state.generation !== spawnStartGen) {
				return;
			}
			const syncNeedles = buildInjectedSecretNeedles(injectedSecrets);
			const spawnArgs = [...runner.prefixArgs, ...state.args];
			const invocation = resolveWindowsBatchSpawn(runner.command, spawnArgs);

			let child: childProcess.ChildProcess;
			try {
				child = childProcess.spawn(invocation.command, invocation.args, {
					cwd: state.cwd,
					env,
					windowsHide: true,
					...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (err) {
				const errMsg = err instanceof Error ? err.message : String(err);
				state.child = null;
				state.pid = null;
				state.running = false;
				state.desiredRunning = false;
				if (state.restartTimer) {
					clearTimeout(state.restartTimer);
					state.restartTimer = null;
				}
				state.lastError = redactLineSync(errMsg, this.#getWarmSyncNeedles(syncNeedles));
				void this.#removePersistedServiceBestEffort(state.name);
				throw err;
			}

			state.child = child;
			state.pid = child.pid ?? null;
			state.running = true;
			state.startedAt = Date.now();
			state.lastError = null;
			state.lastStderrLine = null;

			this.#attachStreamLineReader(state, child.stdout, "stdout", syncNeedles);
			this.#attachStreamLineReader(state, child.stderr, "stderr", syncNeedles);

			child.on("error", err => {
				if (state.generation === spawnStartGen) {
					state.lastError = redactLineSync(err.message, this.#getWarmSyncNeedles(syncNeedles));
				}
				if (state.child === child && (child.pid === undefined || child.exitCode === null)) {
					state.child = null;
					state.pid = null;
					state.running = false;
					state.desiredRunning = false;
					if (state.restartTimer) {
						clearTimeout(state.restartTimer);
						state.restartTimer = null;
					}
					void this.#removePersistedServiceBestEffort(state.name);
				}
				void this.#redactStreamLine(err.message, syncNeedles).then(msg => {
					if (state.generation === spawnStartGen) {
						state.lastError = msg;
					}
				});
			});

			let formatCrashError: ((stderrLine: string | null) => string) | null = null;

			child.on("exit", (code, signal) => {
				if (state.child !== child) return;
				state.child = null;
				state.pid = null;
				state.running = false;
				state.lastExitCode = typeof code === "number" ? code : null;

				if (!state.desiredRunning || this.#disposed) {
					return;
				}

				const now = Date.now();
				const cutoff = now - this.#crashWindowMs;
				state.crashTimestamps = state.crashTimestamps.filter(ts => ts >= cutoff);
				state.crashTimestamps.push(now);

				const exitSummary =
					code !== null ? `exit code ${code}` : signal ? `signal ${signal}` : "unexpected termination";

				if (state.crashTimestamps.length >= this.#maxCrashesInWindow) {
					state.desiredRunning = false;
					const windowSec = Math.round(this.#crashWindowMs / 1_000);
					formatCrashError = stderrLine =>
						`Stopped after ${this.#maxCrashesInWindow} crashes within ${windowSec}s (${exitSummary}${stderrLine ? `: ${stderrLine}` : ""})`;
					state.lastError = formatCrashError(state.lastStderrLine);
					void this.#removePersistedServiceBestEffort(state.name);
					return;
				}

				formatCrashError = stderrLine =>
					`Crashed (${exitSummary}${stderrLine ? `: ${stderrLine}` : ""}); scheduling restart`;
				state.lastError = formatCrashError(state.lastStderrLine);
				const delayIdx = Math.min(state.crashTimestamps.length - 1, this.#restartBackoffMs.length - 1);
				const delayMs = this.#restartBackoffMs[delayIdx] ?? 1_000;
				state.restartTimer = setTimeout(() => {
					state.restartTimer = null;
					if (!state.desiredRunning || this.#disposed) return;
					state.restartCount += 1;
					void this.#spawnManagedService(state).catch(async err => {
						state.desiredRunning = false;
						state.running = false;
						state.lastError = await this.#redactText(err instanceof Error ? err.message : String(err));
						await this.#removePersistedServiceBestEffort(state.name);
					});
				}, delayMs);
				state.restartTimer.unref();
			});

			child.on("close", () => {
				if (!formatCrashError || state.generation !== spawnStartGen) return;
				const formatter = formatCrashError;
				if (state.lastStderrLine) {
					state.lastError = formatter(state.lastStderrLine);
				}
				void state.logChain.then(() => {
					if (state.generation === spawnStartGen && state.lastStderrLine) {
						state.lastError = formatter(state.lastStderrLine);
					}
				});
			});
		})();

		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		const tracked = settled.finally(() => {
			if (state.spawnPromise === tracked) {
				state.spawnPromise = null;
			}
			this.#inFlightSpawns.delete(tracked);
		});
		state.spawnPromise = tracked;
		this.#inFlightSpawns.add(tracked);
		await run;
	}

	async #startServiceLocked(
		cleanName: string,
		relPath: string,
		options?: BotLabStartServiceOptions,
	): Promise<BotLabServiceStatus> {
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		await this.ensureInitialized();
		const { normalized, absPath } = await this.#resolveSafePath(relPath);
		try {
			const stat = await fs.stat(absPath);
			if (!stat.isFile()) {
				throw new Error(`BotLab service script "${normalized}" is not a file.`);
			}
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error(`BotLab service script "${normalized}" does not exist.`);
			}
			throw err;
		}

		if (this.#activeServiceCount(cleanName) >= this.#maxServices) {
			throw new Error(
				`Maximum concurrent BotLab services (${this.#maxServices}) reached. Stop an existing service before starting "${cleanName}".`,
			);
		}

		// Stop any existing service under the same name cleanly before starting the new configuration.
		if (this.#services.has(cleanName)) {
			await this.#stopServiceInternal(cleanName, { persistRemoval: false });
		}

		const cwd = await this.#resolveCwd(options?.cwd);
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		const state: ManagedServiceRuntime = {
			name: cleanName,
			scriptPath: normalized,
			absScriptPath: absPath,
			args: options?.args ? [...options.args] : [],
			envKeys: options?.envKeys ? [...options.envKeys] : undefined,
			cwd,
			child: null,
			pid: null,
			running: false,
			desiredRunning: true,
			restartCount: 0,
			startedAt: null,
			lastExitCode: null,
			lastError: null,
			crashTimestamps: [],
			restartTimer: null,
			logs: [],
			logChain: Promise.resolve(),
			lastStderrLine: null,
			spawnPromise: null,
			stopPromise: null,
			generation: 0,
		};
		this.#services.set(cleanName, state);
		try {
			await this.#spawnManagedService(state);
		} catch (err) {
			state.desiredRunning = false;
			state.running = false;
			state.child = null;
			state.pid = null;
			throw err;
		}
		if (state.desiredRunning && !this.#disposed) {
			await this.#upsertPersistedService(state);
		}
		return toServiceStatus(state);
	}

	async startService(
		name: string,
		relPath: string,
		options?: BotLabStartServiceOptions,
	): Promise<BotLabServiceStatus> {
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		const cleanName = assertValidServiceName(name);
		return this.#withServiceLock(cleanName, () => this.#startServiceLocked(cleanName, relPath, options));
	}

	async #stopServiceInternal(name: string, options: { persistRemoval: boolean }): Promise<BotLabServiceStatus | null> {
		const cleanName = typeof name === "string" ? name.trim() : "";
		const state = this.#services.get(cleanName);
		if (!state) return null;

		state.desiredRunning = false;
		state.generation += 1;
		if (state.restartTimer) {
			clearTimeout(state.restartTimer);
			state.restartTimer = null;
		}
		if (state.spawnPromise) {
			await state.spawnPromise.catch(() => undefined);
		}
		if (state.stopPromise) {
			await state.stopPromise;
			if (options.persistRemoval && !this.#disposed) {
				await this.#removePersistedServiceBestEffort(cleanName);
			}
			return toServiceStatus(state);
		}

		const child = state.child;
		if (child) {
			state.stopPromise = terminateChildCleanly(child).finally(() => {
				state.stopPromise = null;
			});
			await state.stopPromise;
		}
		state.child = null;
		state.pid = null;
		state.running = false;
		await state.logChain;
		if (options.persistRemoval && !this.#disposed) {
			await this.#removePersistedServiceBestEffort(cleanName);
		}
		return toServiceStatus(state);
	}

	async stopService(name: string): Promise<BotLabServiceStatus | null> {
		const cleanName = typeof name === "string" ? name.trim() : "";
		if (!cleanName) return null;
		// Immediately signal any in-flight start/spawn to abort before spawning a child,
		// then serialize process teardown and state persistence via the per-service lock.
		const current = this.#services.get(cleanName);
		if (current) {
			current.desiredRunning = false;
			current.generation += 1;
			if (current.restartTimer) {
				clearTimeout(current.restartTimer);
				current.restartTimer = null;
			}
		}
		return this.#withServiceLock(cleanName, () =>
			this.#stopServiceInternal(cleanName, { persistRemoval: !this.#disposed }),
		);
	}

	async restartService(name: string): Promise<BotLabServiceStatus> {
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		const cleanName = assertValidServiceName(name);
		return this.#withServiceLock(cleanName, async () => {
			if (this.#disposed) {
				throw new Error("BotLab has been disposed.");
			}
			const existing = this.#services.get(cleanName);
			if (!existing) {
				throw new Error(`BotLab service "${cleanName}" is not registered.`);
			}
			const prevRestartCount = existing.restartCount;
			await this.#stopServiceInternal(cleanName, { persistRemoval: false });
			if (this.#disposed) {
				throw new Error("BotLab has been disposed.");
			}
			if (this.#activeServiceCount(cleanName) >= this.#maxServices) {
				throw new Error(`Maximum concurrent BotLab services (${this.#maxServices}) reached.`);
			}
			existing.desiredRunning = true;
			existing.crashTimestamps = [];
			existing.restartCount = prevRestartCount + 1;
			try {
				await this.#spawnManagedService(existing);
			} catch (err) {
				existing.desiredRunning = false;
				existing.running = false;
				existing.child = null;
				existing.pid = null;
				await this.#removePersistedServiceBestEffort(cleanName);
				throw err;
			}
			if (existing.desiredRunning && !this.#disposed) {
				await this.#upsertPersistedService(existing);
			}
			return toServiceStatus(existing);
		});
	}

	/**
	 * Restores managed services persisted in `services-state.json` from a prior session.
	 * Best-effort per service: missing/invalid scripts are skipped cleanly without throwing globally.
	 */
	async restorePersistedServices(): Promise<BotLabServiceStatus[]> {
		if (this.#disposed) return [];
		await this.ensureInitialized();
		const persisted = await this.#readServicesState();
		const restored: BotLabServiceStatus[] = [];
		for (const entry of persisted.services) {
			if (this.#disposed) break;
			try {
				const status = await this.#withServiceLock(entry.name, async () => {
					if (this.#disposed) return null;
					const existing = this.#services.get(entry.name);
					if (existing && (existing.running || existing.desiredRunning)) {
						return toServiceStatus(existing);
					}
					try {
						const { absPath } = await this.#resolveSafePath(entry.scriptPath);
						const stat = await fs.stat(absPath);
						if (!stat.isFile()) return null;
					} catch {
						// Skip missing or escaped scripts cleanly without throwing globally.
						return null;
					}
					return await this.#startServiceLocked(entry.name, entry.scriptPath, {
						args: entry.args,
						...(entry.envKeys && entry.envKeys.length > 0 ? { envKeys: entry.envKeys } : {}),
						cwd: entry.cwd,
					});
				});
				if (status) restored.push(status);
			} catch {
				// Best-effort per service so one bad entry never blocks restoring healthy services.
			}
		}
		return restored;
	}

	getServiceStatus(name: string): BotLabServiceStatus | null {
		const state = this.#services.get(typeof name === "string" ? name.trim() : "");
		return state ? toServiceStatus(state) : null;
	}

	listServices(): BotLabServiceStatus[] {
		return [...this.#services.values()].map(toServiceStatus).sort((a, b) => a.name.localeCompare(b.name));
	}

	getServiceLogs(name: string, tailLines = MAX_SERVICE_LOG_LINES): string[] {
		const state = this.#services.get(typeof name === "string" ? name.trim() : "");
		if (!state) return [];
		const count = Math.max(1, Math.min(MAX_SERVICE_LOG_LINES, Math.floor(tailLines)));
		return state.logs.slice(-count);
	}

	async disposeAndWait(): Promise<void> {
		this.#disposed = true;
		const names = [...this.#services.keys()];
		const activeScripts = [...this.#activeScriptChildren];
		this.#activeScriptChildren.clear();
		await Promise.all([
			...names.map(name => this.#stopServiceInternal(name, { persistRemoval: false })),
			...activeScripts.map(child => terminateChildCleanly(child)),
		]);
		if (this.#inFlightSpawns.size > 0 || this.#serviceLocks.size > 0 || this.#activeScriptChildren.size > 0) {
			await Promise.allSettled([...this.#inFlightSpawns, ...this.#serviceLocks.values()]);
			const remainingNames = [...this.#services.keys()];
			const remainingScripts = [...this.#activeScriptChildren];
			this.#activeScriptChildren.clear();
			await Promise.all([
				...remainingNames.map(name => this.#stopServiceInternal(name, { persistRemoval: false })),
				...remainingScripts.map(child => terminateChildCleanly(child)),
			]);
		}
	}

	async dispose(): Promise<void> {
		await this.disposeAndWait();
	}
}
