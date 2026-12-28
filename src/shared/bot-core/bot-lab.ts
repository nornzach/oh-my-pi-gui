import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import type * as nodeFs from "node:fs";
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
	stopPromise: Promise<void> | null;
	generation: number;
}

function isEnoent(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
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
	const extensions =
		process.platform === "win32"
			? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
					.split(";")
					.filter(Boolean)
					.map(ext => ext.toLowerCase())
			: [""];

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
	},
): Promise<ResolvedRunner> {
	const probe = options?.findExecutable ?? findExecutableOnPath;
	const isBun = options?.isBunRuntime ?? "Bun" in globalThis;
	const ext = path.extname(absPath).toLowerCase();
	if (ext === ".ts" || ext === ".mts" || ext === ".cts" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		if (isBun) {
			return { command: process.execPath, prefixArgs: [absPath] };
		}
		const bunBin = await probe("bun");
		if (bunBin) {
			return { command: bunBin, prefixArgs: [absPath] };
		}
		const nodePrefix = TS_SCRIPT_EXTS.has(ext) ? ["--experimental-strip-types", absPath] : [absPath];
		const nodeBin = await probe("node");
		if (nodeBin) {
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
	return { command: absPath, prefixArgs: [] };
}

function killProcessTree(child: childProcess.ChildProcess, signal: NodeJS.Signals): void {
	const pid = child.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		if (signal === "SIGKILL") {
			childProcess.execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {
				// best-effort process tree kill
			});
		}
		try {
			child.kill(signal);
		} catch {
			// already exited
		}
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
	readonly #services = new Map<string, ManagedServiceRuntime>();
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
	}

	get labRoot(): string {
		return this.#labRoot;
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

	async #resolveSafePath(relPath: string): Promise<{ normalized: string; absPath: string }> {
		const normalized = normalizeLabRelPath(relPath);
		const absPath = path.resolve(this.#labRoot, normalized);
		const rootWithSep = this.#labRoot.endsWith(path.sep) ? this.#labRoot : `${this.#labRoot}${path.sep}`;
		if (absPath === this.#labRoot || !absPath.startsWith(rootWithSep)) {
			throw new Error(`Path escapes BotLab root: "${relPath}".`);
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

			const lexicallyInside =
				absCwd === this.#labRoot ||
				absCwd.startsWith(rootWithSep) ||
				absCwd === realRoot ||
				absCwd.startsWith(realRootWithSep);
			if (!matchedRealRoot || !lexicallyInside) {
				throw new Error(`External cwd rejected (outside BotLab root): "${rawCwd}".`);
			}

			const relFromRoot = absCwd.startsWith(realRootWithSep)
				? path.relative(realRoot, absCwd)
				: path.relative(this.#labRoot, absCwd);
			if (
				relFromRoot
					.replace(/\\/g, "/")
					.split("/")
					.some(seg => seg.toLowerCase() === ".git")
			) {
				throw new Error("Access to .git metadata is prohibited.");
			}
			return absCwd;
		}
		const { absPath } = await this.#resolveSafePath(trimmed);
		return absPath;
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
				const vaultValues = await this.#getVaultEnv();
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
		const { normalized, absPath } = await this.#resolveSafePath(relPath);
		assertAllowedMutationPath(normalized);

		return this.#enqueue(async () => {
			await fs.mkdir(path.dirname(absPath), { recursive: true });
			await fs.writeFile(absPath, content, "utf8");
			const shouldExec = meta?.executable === true || path.extname(absPath).toLowerCase() === ".sh";
			if (shouldExec && process.platform !== "win32") {
				try {
					await fs.chmod(absPath, 0o755);
				} catch {
					// ignore non-POSIX fs chmod error
				}
			}
			const manifest = await this.#readManifest();
			const existing = manifest.items[normalized];
			manifest.items[normalized] = {
				description:
					meta?.description !== undefined
						? redactBotSecrets(meta.description.replace(/\s+/g, " ").trim()).slice(0, 240)
						: (existing?.description ?? ""),
				updatedAt: Date.now(),
			};
			await this.#writeManifest(manifest);
			await this.#commitBestEffort([normalized, MANIFEST_FILENAME], `lab: write ${normalized}`);
			return {
				relPath: normalized,
				absPath,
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
			await this.stopService(svcName);
			this.#services.delete(svcName);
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
		await this.ensureInitialized();
		const { normalized, absPath } = await this.#resolveSafePath(relPath);
		if (normalized === MANIFEST_FILENAME || normalized === ".gitignore") {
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
		const spawnArgs = [...runner.prefixArgs, ...(options?.args ?? [])];

		const startedAt = Date.now();
		const { promise, resolve } = Promise.withResolvers<{
			exitCode: number | null;
			stdout: string;
			stderr: string;
			timedOut: boolean;
		}>();

		const child = childProcess.spawn(runner.command, spawnArgs, {
			cwd,
			env,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});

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
			const syncRedacted = redactLineSync(clipped, syncNeedles).trim();
			if (syncRedacted) {
				state.lastStderrLine = syncRedacted;
			}
		}
		state.logChain = state.logChain
			.then(async () => {
				const redacted = await this.#redactText(clipped);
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
				const syncPartial = redactLineSync(clippedPartial, syncNeedles).trim();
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
		const runner = await resolveScriptRunner(state.absScriptPath);
		const { env, injectedSecrets } = await this.#buildSubprocessEnv(state.envKeys, runner.extraEnv);
		const syncNeedles = buildInjectedSecretNeedles(injectedSecrets);
		const spawnArgs = [...runner.prefixArgs, ...state.args];

		const child = childProcess.spawn(runner.command, spawnArgs, {
			cwd: state.cwd,
			env,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});

		const spawnGen = ++state.generation;
		state.child = child;
		state.pid = child.pid ?? null;
		state.running = true;
		state.startedAt = Date.now();
		state.lastError = null;
		state.lastStderrLine = null;

		this.#attachStreamLineReader(state, child.stdout, "stdout", syncNeedles);
		this.#attachStreamLineReader(state, child.stderr, "stderr", syncNeedles);

		child.on("error", err => {
			state.lastError = redactLineSync(err.message, syncNeedles);
			void this.#redactText(err.message).then(msg => {
				if (state.generation === spawnGen) {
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
				});
			}, delayMs);
			state.restartTimer.unref();
		});

		child.on("close", () => {
			if (!formatCrashError || state.generation !== spawnGen) return;
			const formatter = formatCrashError;
			if (state.lastStderrLine) {
				state.lastError = formatter(state.lastStderrLine);
			}
			void state.logChain.then(() => {
				if (state.generation === spawnGen && state.lastStderrLine) {
					state.lastError = formatter(state.lastStderrLine);
				}
			});
		});
	}

	async startService(
		name: string,
		relPath: string,
		options?: BotLabStartServiceOptions,
	): Promise<BotLabServiceStatus> {
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		await this.ensureInitialized();
		const cleanName = assertValidServiceName(name);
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
			await this.stopService(cleanName);
		}

		const cwd = await this.#resolveCwd(options?.cwd);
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
			stopPromise: null,
			generation: 0,
		};
		this.#services.set(cleanName, state);
		await this.#spawnManagedService(state);
		return toServiceStatus(state);
	}

	async stopService(name: string): Promise<BotLabServiceStatus | null> {
		const cleanName = typeof name === "string" ? name.trim() : "";
		const state = this.#services.get(cleanName);
		if (!state) return null;

		state.desiredRunning = false;
		state.generation += 1;
		if (state.restartTimer) {
			clearTimeout(state.restartTimer);
			state.restartTimer = null;
		}
		if (state.stopPromise) {
			await state.stopPromise;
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
		return toServiceStatus(state);
	}

	async restartService(name: string): Promise<BotLabServiceStatus> {
		if (this.#disposed) {
			throw new Error("BotLab has been disposed.");
		}
		const cleanName = assertValidServiceName(name);
		const existing = this.#services.get(cleanName);
		if (!existing) {
			throw new Error(`BotLab service "${cleanName}" is not registered.`);
		}
		const prevRestartCount = existing.restartCount;
		await this.stopService(cleanName);
		if (this.#activeServiceCount(cleanName) >= this.#maxServices) {
			throw new Error(`Maximum concurrent BotLab services (${this.#maxServices}) reached.`);
		}
		existing.desiredRunning = true;
		existing.crashTimestamps = [];
		existing.restartCount = prevRestartCount + 1;
		await this.#spawnManagedService(existing);
		return toServiceStatus(existing);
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

	async dispose(): Promise<void> {
		this.#disposed = true;
		const names = [...this.#services.keys()];
		await Promise.all(names.map(name => this.stopService(name)));
	}
}
