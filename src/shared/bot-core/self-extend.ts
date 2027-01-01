import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotManagedExtensionInfo } from "../bot-protocol";
import { nodeSupportsStripTypes, parseNodeSupportsStripTypes, resolveWindowsBatchSpawn } from "./bot-lab";
import type { BotBrainFs } from "./brain-fs";
import { isValidVaultKeyName } from "./secret-vault";
import { redactBotSecrets } from "./secrets";

export const EXTENSION_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}$/;
export const MCP_SERVER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

const GIT_SHA_RE = /^[0-9a-fA-F]{4,40}$/;
const REGISTRY_FILENAME = "bot-extensions.json";
const MCP_CONFIG_FILENAME = "mcp.json";
const CANARY_TIMEOUT_MS = 8_000;
const CANARY_MAX_OUTPUT_BYTES = 64 * 1024;
const CANARY_MARKER = "__OMP_CANARY_JSON__:";
const GIT_TIMEOUT_MS = 10_000;
const DEFAULT_WATCHDOG_WINDOW_MS = 300_000;
const DEFAULT_WATCHDOG_FAILURE_THRESHOLD = 2;
const MAX_REMOVED_MCP_TOMBSTONES = 200;
const MCP_ENV_VAR_REF_RE = /\$\{([^}]+)\}/g;

export interface BotSelfExtendOptions {
	agentDir: string;
	brainFs: BotBrainFs;
	getVaultEnv?: () => Promise<Record<string, string>>;
	/** Optional override runner command for Canary validation (e.g. `["bun"]` or `["node"]`). */
	canaryCommand?: string[];
	/** Optional external Canary executor (e.g. running Canary inside an isolated Docker bot container). */
	canaryExecutor?: (slug: string, code: string) => Promise<CanaryValidationResult>;
	/** Sliding window after an extension mutation in which boot failures trigger quarantine (default 300s). */
	watchdogWindowMs?: number;
	/** Consecutive sidecar boot failures inside watchdogWindowMs before auto-quarantine (default 2). */
	watchdogFailureThreshold?: number;
}

export interface CanaryValidationResult {
	ok: boolean;
	registeredTools: string[];
	registeredCommands: string[];
	error?: string;
}

export interface ForgeExtensionInput {
	slug: string;
	code: string;
	description?: string;
	envKeys?: string[];
}

export interface ForgeExtensionResult {
	ok: boolean;
	slug: string;
	filePath?: string;
	commitSha?: string | null;
	registeredTools?: string[];
	registeredCommands?: string[];
	error?: string;
}

export interface ForgeMcpServerInput {
	name: string;
	command?: string;
	args?: string[];
	url?: string;
	envKeys?: string[];
	description?: string;
}

export interface ForgeMcpServerResult {
	ok: boolean;
	name: string;
	error?: string;
}

export interface SelfExtendMutationResult {
	ok: boolean;
	commitSha?: string | null;
	error?: string;
}

export interface WatchdogBootResult {
	quarantinedSlugs: string[];
	message?: string;
}

interface ManagedRecord {
	slug: string;
	kind: "extension" | "mcp";
	enabled: boolean;
	quarantined: boolean;
	quarantineReason: string | null;
	filePath: string;
	description: string;
	commitSha: string | null;
	updatedAt: number;
	envKeys?: string[];
	mcpConfig?: Record<string, unknown>;
}

interface BotExtensionsRegistryFile {
	version: 1;
	lastExtensionChangeAt: number | null;
	consecutiveBootFailures: number;
	removedMcpNames: string[];
	items: Record<string, ManagedRecord>;
}

function isEnoent(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function registryKey(kind: "extension" | "mcp", slug: string): string {
	return `${kind}:${slug}`;
}

function toPublicInfo(rec: ManagedRecord): BotManagedExtensionInfo {
	return {
		slug: rec.slug,
		kind: rec.kind,
		enabled: rec.enabled,
		...(rec.quarantined ? { quarantined: true } : {}),
		...(rec.quarantineReason !== null ? { quarantineReason: rec.quarantineReason } : { quarantineReason: null }),
		filePath: rec.filePath,
		...(rec.description ? { description: rec.description } : {}),
		updatedAt: rec.updatedAt,
	};
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
	const dir = path.dirname(filePath);
	await fs.mkdir(dir, { recursive: true });
	const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
	try {
		await fs.writeFile(tmpPath, content, "utf8");
		await fs.rename(tmpPath, filePath);
	} catch (err) {
		try {
			await fs.unlink(tmpPath);
		} catch {
			// ignore cleanup error
		}
		throw err;
	}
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

export async function findCanaryExecutableOnPath(binName: string): Promise<string | null> {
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

export async function resolveCanaryRunner(
	override?: readonly string[],
	options?: {
		findExecutable?: (binName: string) => Promise<string | null>;
		isBunRuntime?: boolean;
		checkNodeVersion?: (nodeBin: string) => Promise<boolean>;
		isElectronRuntime?: boolean;
		currentNodeVersion?: string;
	},
): Promise<{
	command: string;
	prefixArgs: string[];
	extraEnv?: Record<string, string>;
}> {
	if (override && override.length > 0 && override[0]?.trim()) {
		return {
			command: override[0],
			prefixArgs: override.slice(1),
		};
	}
	const probe = options?.findExecutable ?? findCanaryExecutableOnPath;
	const isBun = options?.isBunRuntime ?? "Bun" in globalThis;
	const checkNode = options?.checkNodeVersion ?? nodeSupportsStripTypes;
	if (isBun) {
		return { command: process.execPath, prefixArgs: [] };
	}
	const bunBin = await probe("bun");
	if (bunBin) {
		return { command: bunBin, prefixArgs: [] };
	}
	const nodeBin = await probe("node");
	if (nodeBin) {
		if (await checkNode(nodeBin)) {
			return { command: nodeBin, prefixArgs: ["--experimental-strip-types"] };
		}
		// System `node` is < 22.6 and cannot handle `--experimental-strip-types`.
		// Fall back to Electron's bundled Node (22.15+) or current Node >= 22.6 `process.execPath`.
		const isElectron = options?.isElectronRuntime ?? Boolean(process.versions.electron);
		const currentNodeVer = options?.currentNodeVersion ?? process.versions.node ?? "";
		if (isElectron) {
			return {
				command: process.execPath,
				prefixArgs: ["--experimental-strip-types"],
				extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
			};
		}
		if (parseNodeSupportsStripTypes(currentNodeVer)) {
			return {
				command: process.execPath,
				prefixArgs: ["--experimental-strip-types"],
			};
		}
		return { command: nodeBin, prefixArgs: ["--experimental-strip-types"] };
	}
	return {
		command: process.execPath,
		prefixArgs: ["--experimental-strip-types"],
		extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
	};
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
			maxBuffer: 4 * 1024 * 1024,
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

function buildCanaryHarnessSource(): string {
	return `import { pathToFileURL } from "node:url";

const MARKER = ${JSON.stringify(CANARY_MARKER)};
const target = process.env.OMP_CANARY_TARGET;

function emit(payload) {
	process.stdout.write("\\n" + MARKER + JSON.stringify(payload) + "\\n");
}

function createSchemaStub() {
	const fn = (..._args) => createSchemaStub();
	return new Proxy(fn, {
		get: (_target, prop) => {
			if (prop === "then") return undefined;
			return createSchemaStub();
		},
	});
}

async function main() {
	if (!target) {
		emit({ ok: false, registeredTools: [], registeredCommands: [], error: "Missing OMP_CANARY_TARGET." });
		process.exit(1);
	}
	const fileUrl = pathToFileURL(target).href + "?canary=" + Date.now();
	const mod = await import(fileUrl);
	const factory = mod && mod.default;
	if (typeof factory !== "function") {
		emit({
			ok: false,
			registeredTools: [],
			registeredCommands: [],
			error: "Extension must export a default function (pi: ExtensionAPI) => void | Promise<void>.",
		});
		process.exit(1);
	}
	const registeredTools = [];
	const registeredCommands = [];
	const noop = () => {};
	const schemaStub = createSchemaStub();
	const stubApi = {
		logger: { info: noop, warn: noop, error: noop, debug: noop },
		events: { on: noop, off: noop, emit: noop },
		typebox: { Type: schemaStub },
		arktype: schemaStub,
		zod: schemaStub,
		pi: {},
		on(event, handler) {
			if (typeof event !== "string" || !event.trim()) {
				throw new Error("pi.on(event, handler) requires a non-empty event name.");
			}
			if (typeof handler !== "function") {
				throw new Error('pi.on("' + event + '", handler) requires a handler function.');
			}
		},
		registerTool(tool) {
			if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || !tool.name.trim()) {
				throw new Error("pi.registerTool(tool) requires a tool object with a non-empty name.");
			}
			registeredTools.push(tool.name.trim());
		},
		registerCommand(name, options) {
			if (typeof name !== "string" || !name.trim()) {
				throw new Error("pi.registerCommand(name, options) requires a non-empty command name.");
			}
			if (!options || typeof options.handler !== "function") {
				throw new Error('pi.registerCommand("' + name + '", options) requires a handler function.');
			}
			registeredCommands.push(name.trim());
		},
		registerFlag(name, options) {
			if (typeof name !== "string" || !name.trim()) {
				throw new Error("pi.registerFlag(name, options) requires a non-empty flag name.");
			}
			if (!options || (options.type !== "boolean" && options.type !== "string")) {
				throw new Error('pi.registerFlag("' + name + '", options) requires type "boolean" or "string".');
			}
		},
		registerShortcut: noop,
		getShortcutConflict: () => undefined,
		setLabel: noop,
		getFlag: () => undefined,
		registerMessageRenderer: noop,
		registerAssistantThinkingRenderer: noop,
		registerAssistantTextRenderer: noop,
		registerTranscriptPresenter: () => noop,
		registerLinkScheme: noop,
		registerFileWriteFallback: noop,
		registerFileDeleteFallback: noop,
	};
	await Promise.resolve(factory(stubApi));
	emit({ ok: true, registeredTools, registeredCommands });
}

main().catch(err => {
	const message = err instanceof Error ? err.message : String(err);
	emit({ ok: false, registeredTools: [], registeredCommands: [], error: message });
	process.exit(1);
});
`;
}

function buildMinimalCanaryEnv(targetPath: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		OMP_CANARY_TARGET: targetPath,
		...extraEnv,
	};
	for (const key of ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "COMSPEC", "NODE_ENV"]) {
		if (process.env[key] !== undefined) {
			env[key] = process.env[key];
		}
	}
	return env;
}

/**
 * Self-Extension Engine, Canary Sandbox Gate & Self-Healing Watchdog.
 *
 * Manages:
 * - Bot-forged OMP extensions at `<agentDir>/extensions/bot-<slug>/index.ts`, mirrored into
 *   `BotBrainFs` at `extensions/bot-<slug>/index.ts` for full Git versioning & per-extension rollback.
 * - Bot-forged local/HTTP MCP server entries in `<agentDir>/mcp.json`, tracked via the sidecar
 *   ownership registry `<agentDir>/bot-extensions.json` so user-owned servers (e.g. `norn-m`)
 *   are never overwritten and plaintext secrets are never written to `mcp.json`.
 * - Isolated subprocess Canary validation (`validateExtensionCanary`) before live activation.
 * - Self-healing Watchdog (`recordSidecarBootResult`) that auto-quarantines recently mutated
 *   bot extensions after 2 consecutive sidecar boot failures within 300s.
 */
export class BotSelfExtendManager {
	readonly #agentDir: string;
	readonly #extensionsDir: string;
	readonly #mcpConfigPath: string;
	readonly #registryPath: string;
	readonly #brainFs: BotBrainFs;
	readonly #canaryCommand?: string[];
	readonly #canaryExecutor?: (slug: string, code: string) => Promise<CanaryValidationResult>;
	readonly #watchdogWindowMs: number;
	readonly #watchdogFailureThreshold: number;
	#queue: Promise<void> = Promise.resolve();

	constructor(options: BotSelfExtendOptions) {
		if (!options.agentDir?.trim()) {
			throw new Error("BotSelfExtendManager agentDir is required.");
		}
		this.#agentDir = path.resolve(options.agentDir);
		this.#extensionsDir = path.join(this.#agentDir, "extensions");
		this.#mcpConfigPath = path.join(this.#agentDir, MCP_CONFIG_FILENAME);
		this.#registryPath = path.join(this.#agentDir, REGISTRY_FILENAME);
		this.#brainFs = options.brainFs;
		this.#canaryCommand = options.canaryCommand ? [...options.canaryCommand] : undefined;
		this.#canaryExecutor = options.canaryExecutor;
		this.#watchdogWindowMs = Math.max(1_000, Math.floor(options.watchdogWindowMs ?? DEFAULT_WATCHDOG_WINDOW_MS));
		this.#watchdogFailureThreshold = Math.max(
			1,
			Math.floor(options.watchdogFailureThreshold ?? DEFAULT_WATCHDOG_FAILURE_THRESHOLD),
		);
	}

	get agentDir(): string {
		return this.#agentDir;
	}

	get registryPath(): string {
		return this.#registryPath;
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

	#liveExtensionDir(slug: string): string {
		return path.join(this.#extensionsDir, `bot-${slug}`);
	}

	#liveExtensionFile(slug: string): string {
		return path.join(this.#liveExtensionDir(slug), "index.ts");
	}

	#brainExtensionPath(slug: string): string {
		return `extensions/bot-${slug}/index.ts`;
	}

	async #readRegistry(): Promise<BotExtensionsRegistryFile> {
		try {
			const raw = await fs.readFile(this.#registryPath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (isPlainRecord(parsed)) {
				const rawItems = isPlainRecord(parsed.items) ? (parsed.items as Record<string, ManagedRecord>) : {};
				const rawRemoved = Array.isArray(parsed.removedMcpNames)
					? parsed.removedMcpNames
							.filter((name): name is string => typeof name === "string" && MCP_SERVER_NAME_RE.test(name.trim()))
							.map(name => name.trim())
					: [];
				return {
					version: 1,
					lastExtensionChangeAt:
						typeof parsed.lastExtensionChangeAt === "number" && Number.isFinite(parsed.lastExtensionChangeAt)
							? parsed.lastExtensionChangeAt
							: null,
					consecutiveBootFailures:
						typeof parsed.consecutiveBootFailures === "number" && Number.isFinite(parsed.consecutiveBootFailures)
							? Math.max(0, Math.floor(parsed.consecutiveBootFailures))
							: 0,
					removedMcpNames: [...new Set(rawRemoved)].slice(-MAX_REMOVED_MCP_TOMBSTONES),
					items: { ...rawItems },
				};
			}
		} catch (err) {
			if (!isEnoent(err)) {
				// Degrade safely to empty registry if corrupt.
			}
		}
		return {
			version: 1,
			lastExtensionChangeAt: null,
			consecutiveBootFailures: 0,
			removedMcpNames: [],
			items: {},
		};
	}

	async #writeRegistry(registry: BotExtensionsRegistryFile): Promise<void> {
		await writeFileAtomic(this.#registryPath, `${JSON.stringify(registry, null, 2)}\n`);
	}

	async #readMcpConfig(): Promise<{ root: Record<string, unknown>; servers: Record<string, unknown> }> {
		try {
			const raw = await fs.readFile(this.#mcpConfigPath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (isPlainRecord(parsed)) {
				const servers = isPlainRecord(parsed.mcpServers) ? { ...parsed.mcpServers } : {};
				return { root: { ...parsed }, servers };
			}
		} catch (err) {
			if (!isEnoent(err)) {
				throw new Error(
					`Failed to parse existing ${MCP_CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		return { root: {}, servers: {} };
	}

	async #writeMcpConfig(root: Record<string, unknown>, servers: Record<string, unknown>): Promise<void> {
		const next = { ...root, mcpServers: servers };
		await writeFileAtomic(this.#mcpConfigPath, `${JSON.stringify(next, null, 2)}\n`);
	}

	#findManagedRecord(
		registry: BotExtensionsRegistryFile,
		slug: string,
		kind?: "extension" | "mcp",
	): { key: string; record: ManagedRecord } | null {
		if (kind) {
			const exactKey = registryKey(kind, slug);
			const rec = registry.items[exactKey];
			return rec ? { key: exactKey, record: rec } : null;
		}
		const extKey = registryKey("extension", slug);
		if (registry.items[extKey]) {
			return { key: extKey, record: registry.items[extKey]! };
		}
		const mcpKey = registryKey("mcp", slug);
		if (registry.items[mcpKey]) {
			return { key: mcpKey, record: registry.items[mcpKey]! };
		}
		return null;
	}

	/**
	 * Spawns an isolated short-lived subprocess (`windowsHide: true`, 8s timeout, clean minimal env)
	 * to transpile & import `filePath`, confirm it exports a default function, and execute it
	 * against a stub `ExtensionAPI` without touching live `extensions/`.
	 */
	async validateExtensionCanary(filePath: string): Promise<CanaryValidationResult> {
		const absTarget = path.resolve(filePath);
		const harnessDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-canary-"));
		const harnessPath = path.join(harnessDir, "canary-runner.mjs");

		try {
			await fs.writeFile(harnessPath, buildCanaryHarnessSource(), "utf8");
			const runner = await resolveCanaryRunner(this.#canaryCommand);
			const env = buildMinimalCanaryEnv(absTarget, runner.extraEnv);
			const spawnArgs = [...runner.prefixArgs, harnessPath];
			const invocation = resolveWindowsBatchSpawn(runner.command, spawnArgs);

			const { promise, resolve } = Promise.withResolvers<{
				exitCode: number | null;
				stdout: string;
				stderr: string;
				timedOut: boolean;
			}>();

			const child = childProcess.spawn(invocation.command, invocation.args, {
				cwd: harnessDir,
				env,
				windowsHide: true,
				...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
				stdio: ["ignore", "pipe", "pipe"],
			});

			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;
			let timedOut = false;
			let settled = false;

			const append = (chunk: Buffer, target: Buffer[], current: number): number => {
				if (current >= CANARY_MAX_OUTPUT_BYTES) return current;
				const rem = CANARY_MAX_OUTPUT_BYTES - current;
				target.push(chunk.length <= rem ? chunk : chunk.subarray(0, rem));
				return Math.min(CANARY_MAX_OUTPUT_BYTES, current + chunk.length);
			};

			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBytes = append(chunk, stdoutChunks, stdoutBytes);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderrBytes = append(chunk, stderrChunks, stderrBytes);
			});

			const finish = (exitCode: number | null, errMsg?: string): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timeoutHandle);
				let stderr = Buffer.concat(stderrChunks).toString("utf8");
				if (errMsg) stderr = stderr ? `${stderr}\n${errMsg}` : errMsg;
				resolve({
					exitCode,
					stdout: Buffer.concat(stdoutChunks).toString("utf8"),
					stderr,
					timedOut,
				});
			};

			const timeoutHandle = setTimeout(() => {
				timedOut = true;
				if (process.platform === "win32" && child.pid) {
					childProcess.execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {
						try {
							child.kill("SIGKILL");
						} catch {
							// already exited
						}
					});
					return;
				}
				try {
					child.kill("SIGKILL");
				} catch {
					// already exited
				}
			}, CANARY_TIMEOUT_MS);
			timeoutHandle.unref();

			child.on("error", err => finish(null, err.message));
			child.on("close", code => finish(typeof code === "number" ? code : null));

			const run = await promise;
			if (run.timedOut) {
				return {
					ok: false,
					registeredTools: [],
					registeredCommands: [],
					error: `Canary validation timed out after ${CANARY_TIMEOUT_MS}ms.`,
				};
			}

			// Extract last structured marker line from stdout.
			const markerIdx = run.stdout.lastIndexOf(CANARY_MARKER);
			if (markerIdx !== -1) {
				const jsonLine = run.stdout.slice(markerIdx + CANARY_MARKER.length).split(/\r?\n/)[0] ?? "";
				try {
					const parsed = JSON.parse(jsonLine) as Partial<CanaryValidationResult>;
					if (parsed.ok === true && run.exitCode === 0) {
						return {
							ok: true,
							registeredTools: Array.isArray(parsed.registeredTools)
								? parsed.registeredTools.filter((s): s is string => typeof s === "string")
								: [],
							registeredCommands: Array.isArray(parsed.registeredCommands)
								? parsed.registeredCommands.filter((s): s is string => typeof s === "string")
								: [],
						};
					}
					return {
						ok: false,
						registeredTools: [],
						registeredCommands: [],
						error: redactBotSecrets(
							typeof parsed.error === "string" && parsed.error.trim()
								? parsed.error.trim()
								: run.stderr.trim() || `Canary exited with code ${run.exitCode ?? "unknown"}.`,
						),
					};
				} catch {
					// Fall through to stderr reporting.
				}
			}

			const combinedErr = (
				run.stderr ||
				run.stdout ||
				`Canary exited with code ${run.exitCode ?? "unknown"}`
			).trim();
			return {
				ok: false,
				registeredTools: [],
				registeredCommands: [],
				error: redactBotSecrets(combinedErr.slice(0, 2_000)),
			};
		} finally {
			await fs.rm(harnessDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	async #validateCodeViaTempStage(slug: string, code: string): Promise<CanaryValidationResult> {
		if (this.#canaryExecutor) {
			try {
				return await this.#canaryExecutor(slug, code);
			} catch (err) {
				return {
					ok: false,
					registeredTools: [],
					registeredCommands: [],
					error: redactBotSecrets(err instanceof Error ? err.message : String(err)),
				};
			}
		}
		const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-stage-"));
		const stagePath = path.join(stageDir, `bot-${slug}.ts`);
		try {
			await fs.writeFile(stagePath, code, "utf8");
			return await this.validateExtensionCanary(stagePath);
		} finally {
			await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	async listManaged(): Promise<BotManagedExtensionInfo[]> {
		return this.#enqueue(async () => {
			const registry = await this.#readRegistry();
			return Object.values(registry.items)
				.map(toPublicInfo)
				.sort((a, b) => a.slug.localeCompare(b.slug) || a.kind.localeCompare(b.kind));
		});
	}

	/**
	 * Returns sorted, deduplicated Vault env key names referenced across all enabled, non-quarantined
	 * bot-managed extensions (`rec.envKeys`) and MCP servers (`${KEY}` inside `mcpConfig.env`).
	 */
	async getReferencedVaultEnvKeys(): Promise<string[]> {
		return this.#enqueue(async () => {
			const registry = await this.#readRegistry();
			const keys = new Set<string>();
			for (const rec of Object.values(registry.items)) {
				if (!rec.enabled || rec.quarantined) continue;
				if (rec.kind === "extension") {
					if (Array.isArray(rec.envKeys)) {
						for (const candidate of rec.envKeys) {
							if (isValidVaultKeyName(candidate)) {
								keys.add(candidate);
							}
						}
					}
					continue;
				}
				if (rec.kind !== "mcp") continue;
				const envObj = rec.mcpConfig && isPlainRecord(rec.mcpConfig.env) ? rec.mcpConfig.env : null;
				if (!envObj) continue;
				for (const val of Object.values(envObj)) {
					if (typeof val !== "string") continue;
					for (const match of val.matchAll(MCP_ENV_VAR_REF_RE)) {
						const candidate = match[1] ?? "";
						if (isValidVaultKeyName(candidate)) {
							keys.add(candidate);
						}
					}
				}
			}
			return [...keys].sort();
		});
	}

	/**
	 * Returns tombstone names of recently removed bot-managed MCP servers (capped to 200 recent names)
	 * so offline/stopped Docker bot containers can prune stale MCP entries upon next sync.
	 */
	async listRemovedMcpNames(): Promise<string[]> {
		return this.#enqueue(async () => {
			const registry = await this.#readRegistry();
			return [...registry.removedMcpNames];
		});
	}

	async forgeExtension(input: ForgeExtensionInput): Promise<ForgeExtensionResult> {
		const slug = typeof input.slug === "string" ? input.slug.trim() : "";
		if (!EXTENSION_SLUG_RE.test(slug)) {
			return {
				ok: false,
				slug,
				error: `Invalid extension slug "${slug}". Expected ${EXTENSION_SLUG_RE.source}.`,
			};
		}
		if (typeof input.code !== "string" || !input.code.trim()) {
			return { ok: false, slug, error: "Extension source code cannot be empty." };
		}

		let validatedEnvKeys: string[] | undefined;
		if (input.envKeys !== undefined) {
			const uniqueKeys = new Set<string>();
			for (const rawKey of input.envKeys) {
				const trimmedKey = typeof rawKey === "string" ? rawKey.trim() : "";
				if (!isValidVaultKeyName(trimmedKey)) {
					return {
						ok: false,
						slug,
						error: `Invalid vault envKey "${String(rawKey)}". Expected uppercase env-safe key name.`,
					};
				}
				uniqueKeys.add(trimmedKey);
			}
			validatedEnvKeys = [...uniqueKeys].sort();
		}

		// Gate 1: Run isolated Canary BEFORE touching live extensions/, brainFs, or registry.
		const canary = await this.#validateCodeViaTempStage(slug, input.code);
		if (!canary.ok) {
			return {
				ok: false,
				slug,
				error: canary.error ?? "Canary validation failed.",
			};
		}

		return this.#enqueue(async () => {
			const description =
				typeof input.description === "string"
					? redactBotSecrets(input.description.replace(/\s+/g, " ").trim()).slice(0, 240)
					: "";
			const brainRelPath = this.#brainExtensionPath(slug);
			const brainWrite = await this.#brainFs.writeFile(brainRelPath, input.code, {
				actor: "self-extend",
				commitMessage: `self-extend: forge extension bot-${slug}`,
			});

			const livePath = this.#liveExtensionFile(slug);
			await writeFileAtomic(livePath, input.code);

			const now = Date.now();
			const registry = await this.#readRegistry();
			const key = registryKey("extension", slug);
			const existing = registry.items[key];
			const nextEnvKeys =
				validatedEnvKeys !== undefined
					? validatedEnvKeys.length > 0
						? validatedEnvKeys
						: undefined
					: existing?.envKeys && existing.envKeys.length > 0
						? existing.envKeys
						: undefined;
			registry.items[key] = {
				slug,
				kind: "extension",
				enabled: true,
				quarantined: false,
				quarantineReason: null,
				filePath: livePath,
				description: description || existing?.description || "",
				commitSha: brainWrite.commitSha,
				updatedAt: now,
				...(nextEnvKeys ? { envKeys: nextEnvKeys } : {}),
			};
			registry.lastExtensionChangeAt = now;
			registry.consecutiveBootFailures = 0;
			await this.#writeRegistry(registry);

			return {
				ok: true,
				slug,
				filePath: livePath,
				commitSha: brainWrite.commitSha,
				registeredTools: canary.registeredTools,
				registeredCommands: canary.registeredCommands,
			};
		});
	}

	async forgeMcpServer(input: ForgeMcpServerInput): Promise<ForgeMcpServerResult> {
		const name = typeof input.name === "string" ? input.name.trim() : "";
		if (!MCP_SERVER_NAME_RE.test(name)) {
			return {
				ok: false,
				name,
				error: `Invalid MCP server name "${name}". Expected ${MCP_SERVER_NAME_RE.source}.`,
			};
		}
		const command = typeof input.command === "string" ? input.command.trim() : "";
		const url = typeof input.url === "string" ? input.url.trim() : "";
		if (!command && !url) {
			return { ok: false, name, error: "MCP server requires either command or url." };
		}
		if (url) {
			if (url.length > 2_048 || /[\r\n\0\s]/.test(url)) {
				return {
					ok: false,
					name,
					error: `Invalid MCP server URL "${url}". Expected a valid http:// or https:// URL without whitespace.`,
				};
			}
			let parsedUrl: URL;
			try {
				parsedUrl = new URL(url);
			} catch {
				return {
					ok: false,
					name,
					error: `Invalid MCP server URL "${url}". Expected a valid http:// or https:// URL.`,
				};
			}
			if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
				return {
					ok: false,
					name,
					error: `Invalid MCP server URL protocol "${parsedUrl.protocol}". Only http: and https: URLs are allowed.`,
				};
			}
			if (!parsedUrl.hostname) {
				return {
					ok: false,
					name,
					error: `Invalid MCP server URL "${url}": hostname is required.`,
				};
			}
		}

		let envMap: Record<string, string> | undefined;
		if (Array.isArray(input.envKeys) && input.envKeys.length > 0) {
			envMap = {};
			for (const rawKey of input.envKeys) {
				if (!isValidVaultKeyName(rawKey)) {
					return {
						ok: false,
						name,
						error: `Invalid vault envKey "${String(rawKey)}". Expected uppercase env-safe key name.`,
					};
				}
				// Always write `${VAR}` references — NEVER write plaintext secrets into mcp.json.
				envMap[rawKey] = `\${${rawKey}}`;
			}
		}

		return this.#enqueue(async () => {
			const registry = await this.#readRegistry();
			const key = registryKey("mcp", name);
			const { root, servers } = await this.#readMcpConfig();

			// Strictly refuse overwriting any existing non-bot-managed user MCP server (e.g. norn-m).
			if (Object.hasOwn(servers, name) && !Object.hasOwn(registry.items, key)) {
				return {
					ok: false,
					name,
					error: `MCP server "${name}" is user-managed and cannot be overwritten by bot self-extension.`,
				};
			}

			const serverConfig: Record<string, unknown> = url
				? { url }
				: {
						command,
						...(Array.isArray(input.args) && input.args.length > 0 ? { args: [...input.args] } : {}),
					};
			if (envMap) {
				serverConfig.env = envMap;
			}

			servers[name] = serverConfig;
			await this.#writeMcpConfig(root, servers);

			const now = Date.now();
			const description =
				typeof input.description === "string"
					? redactBotSecrets(input.description.replace(/\s+/g, " ").trim()).slice(0, 240)
					: "";
			registry.items[key] = {
				slug: name,
				kind: "mcp",
				enabled: true,
				quarantined: false,
				quarantineReason: null,
				filePath: this.#mcpConfigPath,
				description: description || registry.items[key]?.description || "",
				commitSha: null,
				updatedAt: now,
				mcpConfig: serverConfig,
			};
			registry.removedMcpNames = registry.removedMcpNames.filter(existing => existing !== name);
			registry.lastExtensionChangeAt = now;
			registry.consecutiveBootFailures = 0;
			await this.#writeRegistry(registry);

			return { ok: true, name };
		});
	}

	async setEnabled(slug: string, enabled: boolean, kind?: "extension" | "mcp"): Promise<SelfExtendMutationResult> {
		const cleanSlug = typeof slug === "string" ? slug.trim() : "";
		if (!cleanSlug) return { ok: false, error: "slug is required." };

		return this.#enqueue(async () => {
			const registry = await this.#readRegistry();
			const found = this.#findManagedRecord(registry, cleanSlug, kind);
			if (!found) {
				const targetLabel = kind === "mcp" ? "MCP server" : kind === "extension" ? "extension" : "extension or MCP";
				return { ok: false, error: `Managed ${targetLabel} "${cleanSlug}" not found.` };
			}
			const { key, record } = found;
			const now = Date.now();

			if (record.kind === "extension") {
				if (!enabled) {
					await fs.rm(this.#liveExtensionDir(record.slug), { recursive: true, force: true });
					record.enabled = false;
					record.updatedAt = now;
					registry.items[key] = record;
					await this.#writeRegistry(registry);
					return { ok: true };
				}

				const source = await this.#brainFs.readFile(this.#brainExtensionPath(record.slug));
				if (!source) {
					return {
						ok: false,
						error: `Source for extension "${record.slug}" is missing from brainFs.`,
					};
				}
				const canary = await this.#validateCodeViaTempStage(record.slug, source);
				if (!canary.ok) {
					return {
						ok: false,
						error: `Cannot re-enable "${record.slug}": ${canary.error ?? "Canary validation failed."}`,
					};
				}
				const livePath = this.#liveExtensionFile(record.slug);
				await writeFileAtomic(livePath, source);
				record.enabled = true;
				record.quarantined = false;
				record.quarantineReason = null;
				record.filePath = livePath;
				record.updatedAt = now;
				registry.items[key] = record;
				registry.lastExtensionChangeAt = now;
				registry.consecutiveBootFailures = 0;
				await this.#writeRegistry(registry);
				return { ok: true };
			}

			// kind === "mcp"
			const { root, servers } = await this.#readMcpConfig();
			if (!enabled) {
				delete servers[record.slug];
				await this.#writeMcpConfig(root, servers);
				record.enabled = false;
				record.updatedAt = now;
				registry.items[key] = record;
				await this.#writeRegistry(registry);
				return { ok: true };
			}
			if (!record.mcpConfig) {
				return { ok: false, error: `Saved MCP config for "${record.slug}" is unavailable.` };
			}
			servers[record.slug] = record.mcpConfig;
			await this.#writeMcpConfig(root, servers);
			record.enabled = true;
			record.quarantined = false;
			record.quarantineReason = null;
			record.updatedAt = now;
			registry.items[key] = record;
			registry.lastExtensionChangeAt = now;
			registry.consecutiveBootFailures = 0;
			await this.#writeRegistry(registry);
			return { ok: true };
		});
	}

	async disable(slug: string, kind?: "extension" | "mcp"): Promise<SelfExtendMutationResult> {
		return this.setEnabled(slug, false, kind);
	}

	async enable(slug: string, kind?: "extension" | "mcp"): Promise<SelfExtendMutationResult> {
		return this.setEnabled(slug, true, kind);
	}

	async remove(slug: string, kind?: "extension" | "mcp"): Promise<SelfExtendMutationResult> {
		const cleanSlug = typeof slug === "string" ? slug.trim() : "";
		if (!cleanSlug) return { ok: false, error: "slug is required." };

		return this.#enqueue(async () => {
			const registry = await this.#readRegistry();
			const found = this.#findManagedRecord(registry, cleanSlug, kind);
			if (!found) {
				const targetLabel = kind === "mcp" ? "MCP server" : kind === "extension" ? "extension" : "extension or MCP";
				return { ok: false, error: `Managed ${targetLabel} "${cleanSlug}" not found.` };
			}
			const { key, record } = found;
			if (record.kind === "extension") {
				await fs.rm(this.#liveExtensionDir(record.slug), { recursive: true, force: true });
			} else {
				const { root, servers } = await this.#readMcpConfig();
				if (Object.hasOwn(servers, record.slug)) {
					delete servers[record.slug];
					await this.#writeMcpConfig(root, servers);
				}
				const nextTombstones = registry.removedMcpNames.filter(existing => existing !== record.slug);
				nextTombstones.push(record.slug);
				registry.removedMcpNames = nextTombstones.slice(-MAX_REMOVED_MCP_TOMBSTONES);
			}
			delete registry.items[key];
			await this.#writeRegistry(registry);
			return { ok: true };
		});
	}

	/**
	 * Restores a previous version of `extensions/bot-<slug>/index.ts` from `brainFs` git history,
	 * validates it through Canary FIRST, then writes it live and commits the rollback in `brainFs`.
	 */
	async rollback(slug: string, commitSha?: string, kind?: "extension" | "mcp"): Promise<SelfExtendMutationResult> {
		const cleanSlug = typeof slug === "string" ? slug.trim() : "";
		if (kind === "mcp") {
			return {
				ok: false,
				error: `Rollback is only supported for git-versioned extensions, not MCP server "${cleanSlug}".`,
			};
		}
		if (!EXTENSION_SLUG_RE.test(cleanSlug)) {
			return { ok: false, error: `Invalid extension slug "${cleanSlug}".` };
		}
		if (commitSha !== undefined && !GIT_SHA_RE.test(commitSha.trim())) {
			return { ok: false, error: `Invalid commit SHA "${commitSha}".` };
		}

		return this.#enqueue(async () => {
			const brainRelPath = this.#brainExtensionPath(cleanSlug);
			let targetSha = commitSha?.trim() ?? "";

			if (!targetSha) {
				const logRes = await runGit(this.#brainFs.rootDir, ["log", "-n", "20", "--format=%H", "--", brainRelPath]);
				if (!logRes.ok) {
					return { ok: false, error: `Failed to read git history for "${cleanSlug}".` };
				}
				const commits = logRes.stdout
					.split(/\r?\n/)
					.map(line => line.trim())
					.filter(Boolean);
				if (commits.length < 2) {
					return { ok: false, error: `No previous version found in git history for extension "${cleanSlug}".` };
				}
				targetSha = commits[1]!;
			}

			const showRes = await runGit(this.#brainFs.rootDir, ["show", `${targetSha}:${brainRelPath}`]);
			if (!showRes.ok || !showRes.stdout.trim()) {
				return {
					ok: false,
					error: `Could not load "${brainRelPath}" at commit ${targetSha.slice(0, 8)}.`,
				};
			}

			const restoredCode = showRes.stdout;
			const canary = await this.#validateCodeViaTempStage(cleanSlug, restoredCode);
			if (!canary.ok) {
				return {
					ok: false,
					error: `Rollback target ${targetSha.slice(0, 8)} failed Canary: ${canary.error ?? "unknown error"}`,
				};
			}

			const brainWrite = await this.#brainFs.writeFile(brainRelPath, restoredCode, {
				actor: "self-extend",
				commitMessage: `self-extend: rollback bot-${cleanSlug} to ${targetSha.slice(0, 8)}`,
			});
			const livePath = this.#liveExtensionFile(cleanSlug);
			await writeFileAtomic(livePath, restoredCode);

			const now = Date.now();
			const registry = await this.#readRegistry();
			const key = registryKey("extension", cleanSlug);
			const existing = registry.items[key];
			registry.items[key] = {
				slug: cleanSlug,
				kind: "extension",
				enabled: true,
				quarantined: false,
				quarantineReason: null,
				filePath: livePath,
				description: existing?.description ?? "",
				commitSha: brainWrite.commitSha,
				updatedAt: now,
				...(existing?.envKeys && existing.envKeys.length > 0 ? { envKeys: existing.envKeys } : {}),
			};
			registry.lastExtensionChangeAt = now;
			registry.consecutiveBootFailures = 0;
			await this.#writeRegistry(registry);

			return { ok: true, commitSha: brainWrite.commitSha };
		});
	}

	/**
	 * Self-Healing Watchdog: tracks sidecar boot outcomes.
	 * - On healthy boot (`ok === true`): ignores stale pre-mutation boots (`bootStartedAt < lastExtensionChangeAt`);
	 *   otherwise resets `consecutiveBootFailures` AND disarms the watchdog window (`lastExtensionChangeAt = null`).
	 * - On boot failure (`ok === false`): if 2 consecutive failures occur within `watchdogWindowMs` of a bot
	 *   extension/MCP mutation, auto-quarantines ONLY recently changed suspects (never harming old healthy items),
	 *   catching corrupt `mcp.json` errors so TS extension quarantine still completes.
	 */
	async recordSidecarBootResult(ok: boolean, error?: string, bootStartedAt?: number): Promise<WatchdogBootResult> {
		return this.#enqueue(async () => {
			const now = Date.now();
			const registry = await this.#readRegistry();

			if (ok) {
				if (
					bootStartedAt !== undefined &&
					registry.lastExtensionChangeAt !== null &&
					bootStartedAt < registry.lastExtensionChangeAt
				) {
					return { quarantinedSlugs: [] };
				}
				if (registry.consecutiveBootFailures !== 0 || registry.lastExtensionChangeAt !== null) {
					registry.consecutiveBootFailures = 0;
					registry.lastExtensionChangeAt = null;
					await this.#writeRegistry(registry);
				}
				return { quarantinedSlugs: [] };
			}

			const enabledItems = Object.entries(registry.items)
				.filter(([, rec]) => rec.enabled && !rec.quarantined)
				.sort((a, b) => b[1].updatedAt - a[1].updatedAt);

			const withinWindow =
				registry.lastExtensionChangeAt !== null &&
				now - registry.lastExtensionChangeAt <= this.#watchdogWindowMs &&
				enabledItems.length > 0;

			if (!withinWindow) {
				if (registry.consecutiveBootFailures !== 0) {
					registry.consecutiveBootFailures = 0;
					await this.#writeRegistry(registry);
				}
				return { quarantinedSlugs: [] };
			}

			registry.consecutiveBootFailures += 1;
			if (registry.consecutiveBootFailures < this.#watchdogFailureThreshold) {
				await this.#writeRegistry(registry);
				return { quarantinedSlugs: [] };
			}

			// Threshold reached: quarantine ONLY enabled bot extensions/MCPs touched inside the change window.
			// Never fall back to unrelated older healthy extensions if recentSuspects is empty.
			const recentSuspects = enabledItems.filter(([, rec]) => now - rec.updatedAt <= this.#watchdogWindowMs);
			if (recentSuspects.length === 0) {
				registry.consecutiveBootFailures = 0;
				await this.#writeRegistry(registry);
				return { quarantinedSlugs: [] };
			}

			const cleanErr = error ? redactBotSecrets(error.replace(/\s+/g, " ").trim()).slice(0, 300) : "";
			const reason = cleanErr
				? `Auto-quarantined after ${registry.consecutiveBootFailures} consecutive sidecar boot failures: ${cleanErr}`
				: `Auto-quarantined after ${registry.consecutiveBootFailures} consecutive sidecar boot failures within ${Math.round(this.#watchdogWindowMs / 1_000)}s of change.`;

			const quarantinedSlugs: string[] = [];
			let mcpDirty = false;
			let mcpState: { root: Record<string, unknown>; servers: Record<string, unknown> } | null = null;
			let mcpConfigFailed = false;

			for (const [key, rec] of recentSuspects) {
				if (rec.kind === "extension") {
					await fs.rm(this.#liveExtensionDir(rec.slug), { recursive: true, force: true });
				} else if (!mcpConfigFailed) {
					try {
						mcpState ??= await this.#readMcpConfig();
						if (Object.hasOwn(mcpState.servers, rec.slug)) {
							delete mcpState.servers[rec.slug];
							mcpDirty = true;
						}
					} catch {
						// Corrupt mcp.json must never abort quarantining broken TS extensions or registry state.
						mcpConfigFailed = true;
						mcpState = null;
						mcpDirty = false;
					}
				}
				rec.enabled = false;
				rec.quarantined = true;
				rec.quarantineReason = reason;
				rec.updatedAt = now;
				registry.items[key] = rec;
				quarantinedSlugs.push(rec.slug);
			}

			if (mcpDirty && mcpState) {
				try {
					await this.#writeMcpConfig(mcpState.root, mcpState.servers);
				} catch {
					// Best-effort mcp.json persistence; never abort registry quarantine update.
				}
			}

			registry.consecutiveBootFailures = 0;
			registry.lastExtensionChangeAt = null;
			await this.#writeRegistry(registry);

			const message = `Watchdog quarantined ${quarantinedSlugs.join(", ")} after repeated sidecar boot failures.${cleanErr ? ` Last error: ${cleanErr}` : ""}`;
			return { quarantinedSlugs, message };
		});
	}
}
