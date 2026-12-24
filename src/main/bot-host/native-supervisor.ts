import { Database } from "bun:sqlite";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as posixPath from "node:path/posix";
import type { Subprocess } from "bun";
import { BOT_SIDECAR_RETRY_YAML } from "../../shared/bot-retry";
import type { RpcChunkFrame } from "../../shared/rpc-types";
import { ChunkReassembler } from "../rpc-bridge";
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
	BOT_EVENT_FILTER_TYPES,
	type BotHostSupervisor,
	type ExecSession,
	MAX_FILE_BODY_BYTES,
	type SupervisorContainer,
} from "./supervisor-client";

const COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_OUTPUT_BYTES = 12 * 1024 * 1024;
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
	"/var/root",
	"/proc",
	"/sys",
	"/dev",
];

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

export function validateNativeWorkDir(raw: string): string | null {
	let trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	if (trimmed === "~") return null;
	if (trimmed.startsWith("~/")) {
		trimmed = path.join(os.homedir(), trimmed.slice(2));
	}
	if (!path.isAbsolute(trimmed)) return null;
	const resolved = path.resolve(trimmed);
	if (resolved === "/" || resolved === path.resolve(os.homedir())) return null;
	for (const forbidden of FORBIDDEN_WORKDIR_PREFIXES) {
		if (resolved === forbidden || resolved.startsWith(`${forbidden}/`)) return null;
	}
	const home = path.resolve(os.homedir());
	for (const sensitive of [".ssh", ".gnupg", ".aws", ".kube", ".docker"]) {
		const sensPath = path.join(home, sensitive);
		if (resolved === sensPath || resolved.startsWith(`${sensPath}${path.sep}`)) return null;
	}
	return resolved;
}

function resolveDefaultOmpBin(explicit?: string): string {
	const candidate = explicit?.trim() || process.env.OMP_BOT_BIN?.trim();
	if (candidate) return candidate;
	const onPath = Bun.which("omp");
	if (onPath) return onPath;
	const home = os.homedir();
	const fallbacks = [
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

/**
 * Zero-Docker BotHostSupervisor that runs bots directly on the remote host OS
 * (macOS, Linux desktop, or headless Linux) with full native CPU/GPU/app access.
 */
interface BunYamlApi {
	parse(input: string): unknown;
	stringify(value: unknown, replacer?: null, space?: number): string;
}

function getBunYaml(): BunYamlApi | null {
	const candidate = (Bun as unknown as { YAML?: Partial<BunYamlApi> }).YAML;
	if (candidate && typeof candidate.parse === "function" && typeof candidate.stringify === "function") {
		return candidate as BunYamlApi;
	}
	return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Merge portable `models.yml` provider definitions without clobbering existing remote providers.
 */
export function mergeModelsYamlStrings(existingRaw: string | null, seedRaw: string): string {
	if (!existingRaw?.trim()) return seedRaw;
	const yamlApi = getBunYaml();
	if (!yamlApi) return existingRaw;
	try {
		const existing = yamlApi.parse(existingRaw);
		const seed = yamlApi.parse(seedRaw);
		if (!isPlainRecord(existing) || !isPlainRecord(seed)) return existingRaw;
		const existingProviders = isPlainRecord(existing.providers) ? existing.providers : {};
		const seedProviders = isPlainRecord(seed.providers) ? seed.providers : {};
		const mergedProviders = { ...seedProviders, ...existingProviders };
		return `${yamlApi.stringify({ ...seed, ...existing, providers: mergedProviders }, null, 2).trimEnd()}\n`;
	} catch {
		return existingRaw;
	}
}

/**
 * Merge active, unsealed `auth_credentials` rows from an incoming seed `agent.db` into
 * an existing host `agent.db` via SQLite transactions (safe under WAL, never clobbers
 * existing active credentials for a provider, while importing missing ones like `devin`).
 */
export async function mergeAgentDbCredentials(targetDbPath: string, seedDbBytes: Uint8Array): Promise<number> {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-merge-"));
	const seedPath = path.join(tmpDir, "seed.db");
	let seedDb: Database | null = null;
	let targetDb: Database | null = null;
	try {
		await fs.chmod(tmpDir, 0o700);
		await fs.writeFile(seedPath, seedDbBytes, { mode: 0o600 });
		seedDb = new Database(seedPath, { readonly: true });
		const hasSeedTable = seedDb
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_credentials'")
			.get();
		if (!hasSeedTable) return 0;

		const incomingRows = seedDb
			.query(
				"SELECT provider, credential_type, data, identity_key, created_at, updated_at FROM auth_credentials WHERE disabled_cause IS NULL AND salt IS NULL",
			)
			.all() as Array<{
			provider: string;
			credential_type: string;
			data: string;
			identity_key: string | null;
			created_at: number;
			updated_at: number;
		}>;
		if (incomingRows.length === 0) return 0;

		targetDb = new Database(targetDbPath);
		const hasTargetTable = targetDb
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_credentials'")
			.get();
		if (!hasTargetTable) return 0;

		const existingActiveProviders = new Set(
			(
				targetDb
					.query("SELECT DISTINCT provider FROM auth_credentials WHERE disabled_cause IS NULL")
					.all() as Array<{ provider: string }>
			).map(r => r.provider),
		);

		const insertStmt = targetDb.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at, salt) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)",
		);
		let mergedCount = 0;
		const tx = targetDb.transaction(() => {
			for (const row of incomingRows) {
				if (existingActiveProviders.has(row.provider)) continue;
				insertStmt.run(
					row.provider,
					row.credential_type,
					row.data,
					row.identity_key ?? null,
					row.created_at ?? Math.floor(Date.now() / 1000),
					row.updated_at ?? Math.floor(Date.now() / 1000),
				);
				mergedCount += 1;
			}
		});
		tx();
		return mergedCount;
	} catch {
		return 0;
	} finally {
		try {
			seedDb?.close();
		} catch {
			// ignore
		}
		try {
			targetDb?.close();
		} catch {
			// ignore
		}
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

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
	readonly #ompBin: string;
	readonly #platform: NodeJS.Platform;
	readonly #getBotWorkDir?: (botId: string) => string | null;
	readonly #botStates = new Map<string, NativeBotRecord>();
	readonly #activeProcs = new Map<string, Set<Subprocess<"pipe", "pipe", "pipe">>>();

	constructor(options: NativeHostSupervisorOptions) {
		this.#dataDir = path.resolve(options.dataDir);
		this.#explicitAgentDir = Boolean(options.agentDir?.trim());
		this.#agentDir = path.resolve(options.agentDir ?? path.join(os.homedir(), ".omp", "agent"));
		this.#ompBin = resolveDefaultOmpBin(options.ompBin);
		this.#platform = options.platform ?? process.platform;
		this.#getBotWorkDir = options.getBotWorkDir;
	}

	get platform(): NodeJS.Platform {
		return this.#platform;
	}

	#sanitizeBotId(botId: string): string {
		const clean = botId.trim();
		if (!clean || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(clean) || clean.includes("..")) {
			throw new Error("Invalid bot id.");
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
			throw new Error(`Path must stay under /data/workspace or /data/.omp/agent: ${rawPath}`);
		}
		const resolvedRoot = path.resolve(rootDir);
		const fullPath = relative ? path.resolve(resolvedRoot, relative) : resolvedRoot;
		if (fullPath !== resolvedRoot && !fullPath.startsWith(`${resolvedRoot}${path.sep}`)) {
			throw new Error("Resolved path escapes allowed root directory.");
		}
		return { rootDir: resolvedRoot, fullPath, namespace };
	}

	async #assertContainedRealPath(rootDir: string, targetPath: string): Promise<string> {
		const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
		const realTarget = await fs.realpath(targetPath);
		if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
			throw new Error("Path escapes root directory via symlink.");
		}
		return realTarget;
	}

	async #ensureContainedSubdir(rootDir: string, targetDir: string): Promise<string> {
		const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
		const rel = path.relative(path.resolve(rootDir), path.resolve(targetDir));
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			throw new Error("Target directory escapes root directory.");
		}
		const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
		let current = realRoot;
		for (const part of parts) {
			current = path.join(current, part);
			try {
				const st = await fs.lstat(current);
				if (st.isSymbolicLink()) {
					throw new Error("Refusing to traverse symlink directory.");
				}
				if (!st.isDirectory()) {
					throw new Error("Path component is not a directory.");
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
		const procs = this.#activeProcs.get(botId);
		if (!procs) return;
		for (const proc of procs) {
			try {
				proc.kill();
			} catch {
				// ignore
			}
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
		const totalMem = os.totalmem();
		const availMem = this.#platform === "linux" ? await readLinuxMemAvailableBytes() : null;
		const freeMem = availMem ?? os.freemem();
		const usedMem = Math.max(0, totalMem - freeMem);
		const load1 = os.loadavg()[0] ?? 0;
		const cpuCount = Math.max(1, os.cpus().length);
		const cpuPercent = Math.min(100, Math.max(0, Math.round((load1 / cpuCount) * 1000) / 10));
		const activePids = this.#activeProcs.get(botId)?.size ?? 0;
		const rec = this.#botStates.get(botId);
		const state = rec?.state ?? "running";
		return {
			botId,
			state,
			profile: "desktop",
			image: `native-host-${this.#platform}`,
			cpuPercent,
			memoryUsageMb: Math.round((usedMem / (1024 * 1024)) * 10) / 10,
			memoryLimitMb: Math.round((totalMem / (1024 * 1024)) * 10) / 10,
			memoryPercent: totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0,
			pids: activePids,
			uptimeSec: rec?.startedAt ? Math.max(0, Math.round((Date.now() - rec.startedAt) / 1000)) : null,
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
	async applyAgentSeed(tarGzBase64: string): Promise<void> {
		const entries = await parseSafeTarGzBase64(tarGzBase64, { allowPath: isAllowedAgentSeedPath });
		if (entries.length === 0) return;
		await fs.mkdir(this.#agentDir, { recursive: true, mode: 0o700 });

		const specialNames = new Set(["agent.db", "models.yml", "auth.json", "config.yml", "mcp.json"]);
		const directEntries = entries.filter(e => !specialNames.has(e.path));
		const onlyIfMissingEntries = entries.filter(e => e.path === "auth.json" || e.path === "config.yml");
		const agentDbEntry = entries.find(e => e.path === "agent.db" && e.kind === "file");
		const modelsEntry = entries.find(e => e.path === "models.yml" && e.kind === "file");
		const mcpEntry = entries.find(e => e.path === "mcp.json" && e.kind === "file");

		if (onlyIfMissingEntries.length > 0) {
			await extractSafeTarEntries(onlyIfMissingEntries, this.#agentDir, { privateMode: true, onlyIfMissing: true });
		}
		if (directEntries.length > 0) {
			await extractSafeTarEntries(directEntries, this.#agentDir, { privateMode: true });
		}
		if (agentDbEntry) {
			const dbPath = path.join(this.#agentDir, "agent.db");
			const existingStat = await fs.lstat(dbPath).catch(() => null);
			if (!existingStat) {
				await writePrivateFileNoFollow(dbPath, agentDbEntry.content);
			} else if (existingStat.isFile() && !existingStat.isSymbolicLink()) {
				await mergeAgentDbCredentials(dbPath, agentDbEntry.content);
			}
		}
		if (modelsEntry) {
			const modelsPath = path.join(this.#agentDir, "models.yml");
			const existingModels = await fs.readFile(modelsPath, "utf8").catch(() => null);
			const merged = mergeModelsYamlStrings(existingModels, new TextDecoder().decode(modelsEntry.content));
			await writePrivateFileNoFollow(modelsPath, merged);
		}
		if (mcpEntry) {
			const mcpPath = path.join(this.#agentDir, "mcp.json");
			const existingMcp = await fs.readFile(mcpPath, "utf8").catch(() => null);
			const merged = mergeMcpJsonStrings(existingMcp, new TextDecoder().decode(mcpEntry.content));
			await writePrivateFileNoFollow(mcpPath, merged);
		}
	}

	async command(
		botId: string,
		args: string[],
		stdin?: string,
		options?: { timeoutMs?: number },
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		if (!Array.isArray(args) || args.length === 0) {
			throw new Error("Command args must be a non-empty array.");
		}
		const { workspaceDir, sessionDir } = await this.#ensureDirs(botId);
		const isShellWrapper =
			(args[0] === "sh" || args[0] === "bash" || args[0] === "/bin/sh" || args[0] === "/bin/bash") &&
			(args[1] === "-c" || args[1] === "-lc");
		let rewriteSessions = false;
		const mappedArgs = args.map((arg, index) => {
			// Never rewrite inside shell script bodies (`sh -c "<script>"`) to prevent injection & corrupting user commands.
			if (isShellWrapper && index === 2) return arg;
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

		const child = Bun.spawn(mappedArgs, {
			cwd: workspaceDir,
			stdin: stdin !== undefined ? "pipe" : "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				LANG: process.env.LANG || "en_US.UTF-8",
				LC_ALL: process.env.LC_ALL || "en_US.UTF-8",
				OMP_BOT_ID: botId,
			},
		});
		if (stdin !== undefined && child.stdin && typeof child.stdin !== "number" && "write" in child.stdin) {
			child.stdin.write(stdin);
			child.stdin.end();
		}

		const timeoutMs = Math.max(1_000, options?.timeoutMs ?? COMMAND_TIMEOUT_MS);
		const abort = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			abort.abort();
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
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
		const lstat = await fs.lstat(fullPath);
		if (lstat.isSymbolicLink() || !lstat.isFile()) {
			throw new Error("Not a regular file.");
		}
		if (lstat.size > MAX_FILE_BODY_BYTES) {
			throw new Error("File too large.");
		}
		const realFile = await this.#assertContainedRealPath(rootDir, fullPath);
		return new Uint8Array(await fs.readFile(realFile));
	}

	async writeFile(botId: string, filePath: string, content: Uint8Array): Promise<void> {
		if (content.byteLength > MAX_FILE_BODY_BYTES) {
			throw new Error("File too large.");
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
				throw new Error("Refusing to write through symlink.");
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

		const overlayPath = path.join(runtimeDir, "overlay.yml");
		const overlayYaml = [
			"act:",
			`  enabled: ${actMode}`,
			"computer:",
			`  enabled: ${computerEnabled}`,
			`  takeover: ${computerTakeover}`,
			"task:",
			"  crossInstance: false",
			BOT_SIDECAR_RETRY_YAML,
			"",
		].join("\n");
		await fs.writeFile(overlayPath, overlayYaml, { encoding: "utf8", mode: 0o600 });

		const promptPath = path.join(runtimeDir, "prompt.md");
		const instructions = bot.instructions?.trim() ? bot.instructions : null;
		if (instructions) {
			await fs.writeFile(promptPath, instructions, { encoding: "utf8", mode: 0o600 });
		}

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
			"--continue",
			"--approval-mode",
			approvalMode,
		];
		if (bot.model?.trim()) args.push(`--model=${bot.model.trim()}`);
		if (instructions) args.push("--append-system-prompt", promptPath);

		const child = Bun.spawn(args, {
			cwd: workspaceDir,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				LANG: process.env.LANG || "en_US.UTF-8",
				LC_ALL: process.env.LC_ALL || "en_US.UTF-8",
				OMP_BOT_ID: bot.id,
				...(this.#explicitAgentDir ? { PI_CODING_AGENT_DIR: this.#agentDir } : {}),
			},
		});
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

		void readLines(child.stdout, line => {
			if (closed) return;
			let frame: unknown;
			try {
				frame = JSON.parse(line) as unknown;
			} catch {
				onMessage({ type: "log", level: "info", message: line });
				return;
			}
			if (typeof frame === "object" && frame !== null && "type" in frame && frame.type === "rpc_chunk") {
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
			reassembler.clear();
			dispatchFrame(frame);
		});

		void readLines(child.stderr, line => {
			if (closed) return;
			onMessage({ type: "log", level: "error", message: line });
		});

		void child.exited.then(code => {
			this.#activeProcs.get(bot.id)?.delete(child);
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
				try {
					child.kill();
				} catch {
					// ignore
				}
			},
		};
	}
}
