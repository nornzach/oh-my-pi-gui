import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { redactBotSecrets, redactBotSecretsDeep } from "../../shared/bot-core/secrets";
import { resolveWithin } from "../workspace-paths";
import {
	type ActivityFetchFn,
	checkActivityWatchHealth,
	checkScreenpipeHealth,
	readActivityWatchActivity,
	readScreenpipeActivity,
} from "./readers/ambient-reader";
import {
	checkClaudeHealth,
	readClaudeActivity,
	readClaudeSessionDetail,
	resolveClaudeRoot,
} from "./readers/claude-reader";
import {
	checkCodexHealth,
	findCodexRolloutForId,
	readCodexActivity,
	readCodexSessionDetail,
	resolveCodexRoot,
} from "./readers/codex-reader";
import {
	checkGeminiHealth,
	findGeminiSessionFile,
	readGeminiActivity,
	readGeminiSessionDetail,
	resolveGeminiTmpDir,
} from "./readers/gemini-reader";
import {
	type CommandExecFn,
	checkGithubHealth,
	checkLocalGitHealth,
	type ProxyEnvFn,
	readGithubActivity,
	readGithubItemDetail,
	readLocalGitActivity,
	readLocalGitDetail,
} from "./readers/git-github-reader";
import { checkOmpHealth, readOmpActivity, readOmpSessionDetail, resolveOmpSessionsDir } from "./readers/omp-reader";
import {
	checkOrcaHealth,
	findOrcaTranscriptForId,
	readOrcaActivity,
	readOrcaSessionDetail,
	resolveOrcaRoots,
} from "./readers/orca-reader";
import {
	type ActivityDetail,
	type ActivityDigest,
	type ActivityDigestOptions,
	type ActivityItem,
	type ActivityReaderResult,
	type ActivityReadOptions,
	type ActivitySourceHealth,
	type ActivitySourceId,
	type ActivitySourcesConfig,
	type ActivitySourcesConfigPatch,
	type ActivityStatsSummary,
	ALL_ACTIVITY_SOURCES,
	createDefaultActivitySourcesConfig,
} from "./types";

export * from "./types";

const DEFAULT_LIMIT_PER_SOURCE = 20;
const DEFAULT_MAX_TOTAL_ITEMS = 80;
const DEFAULT_DETAIL_MAX_CHARS = 16_000;
const DEFAULT_PROMPT_MAX_CHARS = 6_000;
const DEFAULT_DIGEST_SOURCE_TIMEOUT_MS = 20_000;
const DEFAULT_HEALTH_SOURCE_TIMEOUT_MS = 12_000;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const RELATIVE_SINCE_RE = /^(\d+)\s*([mhdw])$/i;
const RELATIVE_SINCE_UNIT_MS: Readonly<Record<string, number>> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 604_800_000,
};
const VALID_SOURCE_SET = new Set<string>(ALL_ACTIVITY_SOURCES);

export interface ActivityHubOptions {
	fetch?: ActivityFetchFn;
	exec?: CommandExecFn;
	proxyEnv?: ProxyEnvFn;
	digestTimeoutMs?: number;
	healthCheckTimeoutMs?: number;
}

export class ActivityPathViolationError extends Error {
	readonly source: ActivitySourceId;

	constructor(source: ActivitySourceId, message: string) {
		super(`[activity-hub:${source}] ${message}`);
		this.name = "ActivityPathViolationError";
		this.source = source;
	}
}

function expandHome(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(os.homedir(), trimmed.slice(2));
	}
	return trimmed;
}

function normalizeExcludedRoots(excludedPaths: readonly string[]): string[] {
	const out: string[] = [];
	for (const raw of excludedPaths) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		out.push(path.resolve(expandHome(trimmed)));
	}
	return out;
}

function isPathExcluded(candidatePath: string | undefined, excludedRoots: readonly string[]): boolean {
	if (!candidatePath || excludedRoots.length === 0) return false;
	const resolved = path.resolve(expandHome(candidatePath));
	for (const excluded of excludedRoots) {
		if (resolveWithin(excluded, resolved) !== null) return true;
	}
	return false;
}

function isItemExcluded(item: ActivityItem, excludedRoots: readonly string[]): boolean {
	if (excludedRoots.length === 0) return false;
	if (isPathExcluded(item.cwd, excludedRoots)) return true;
	const meta = item.metadata;
	if (!meta) return false;
	for (const key of ["filePath", "repoPath", "workspace"]) {
		const val = meta[key];
		if (typeof val === "string" && isPathExcluded(val, excludedRoots)) return true;
	}
	return false;
}

function redactActivityItem(item: ActivityItem): ActivityItem {
	return {
		...item,
		title: redactBotSecrets(item.title),
		summary: redactBotSecrets(item.summary),
		...(item.cwd !== undefined ? { cwd: redactBotSecrets(item.cwd) } : {}),
		...(item.project !== undefined ? { project: redactBotSecrets(item.project) } : {}),
		...(item.metadata !== undefined ? { metadata: redactBotSecretsDeep(item.metadata) } : {}),
	};
}

function redactActivityDetail(detail: ActivityDetail): ActivityDetail {
	return {
		...redactActivityItem(detail),
		content: redactBotSecrets(detail.content),
		...(detail.entries !== undefined
			? {
					entries: detail.entries.map(entry => ({
						...entry,
						text: redactBotSecrets(entry.text),
					})),
				}
			: {}),
	};
}

async function assertRealpathWithinRoots(
	source: ActivitySourceId,
	roots: readonly string[],
	candidatePath: string,
): Promise<string | null> {
	const matchedRoot = roots.find(root => resolveWithin(root, candidatePath) !== null);
	if (!matchedRoot) {
		throw new ActivityPathViolationError(source, "Path escapes allowed source root");
	}
	let realTarget: string;
	try {
		realTarget = await fs.realpath(candidatePath);
	} catch {
		return null;
	}
	const realRoot = await fs.realpath(matchedRoot).catch(() => path.resolve(matchedRoot));
	if (resolveWithin(realRoot, realTarget) === null) {
		throw new ActivityPathViolationError(source, "Symlink escapes allowed source root");
	}
	return realTarget;
}

function looksLikePathId(id: string): boolean {
	return (
		id.includes("/") ||
		id.includes("\\") ||
		path.isAbsolute(id) ||
		id.endsWith(".jsonl") ||
		id.endsWith(".jsonl.zst") ||
		id.endsWith(".json")
	);
}

function parseSinceTimestamp(raw: string): number | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const rel = RELATIVE_SINCE_RE.exec(trimmed);
	if (rel) {
		const amount = Number(rel[1]);
		const unitMs = RELATIVE_SINCE_UNIT_MS[rel[2]!.toLowerCase()];
		if (Number.isFinite(amount) && amount >= 0 && unitMs !== undefined) {
			return Date.now() - amount * unitMs;
		}
	}
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : null;
}

function withSourceTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
	const safeTimeoutMs = Math.max(1, Math.floor(timeoutMs));
	const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
	const timer = setTimeout(() => {
		reject(new Error(`${label} timed out after ${safeTimeoutMs}ms`));
	}, safeTimeoutMs);
	timer.unref?.();
	promise.then(
		value => {
			clearTimeout(timer);
			resolve(value);
		},
		err => {
			clearTimeout(timer);
			reject(err);
		},
	);
	return raced;
}

function assertSafeIdChars(source: ActivitySourceId, id: string): void {
	if (id.includes("\0")) {
		throw new ActivityPathViolationError(source, "Invalid NUL byte in item id");
	}
	if (TRAVERSAL_SEGMENT_RE.test(id)) {
		throw new ActivityPathViolationError(source, "Path traversal sequence rejected");
	}
}

async function resolveJailedDirectPath(
	source: ActivitySourceId,
	roots: readonly string[],
	id: string,
): Promise<string | null> {
	if (path.isAbsolute(id)) {
		return assertRealpathWithinRoots(source, roots, id);
	}
	for (const root of roots) {
		const candidate = resolveWithin(root, id);
		if (!candidate) continue;
		const real = await assertRealpathWithinRoots(source, [root], candidate);
		if (real) return real;
	}
	return null;
}

async function findFileByIdUnderDir(
	rootDir: string,
	id: string,
	ext: string,
	maxDepth: number,
): Promise<string | null> {
	const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
	let scannedDirs = 0;
	while (queue.length > 0 && scannedDirs < 200) {
		const current = queue.shift()!;
		scannedDirs++;
		const entries = await fs.readdir(current.dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const full = path.join(current.dir, entry.name);
			if (entry.isFile() && entry.name.endsWith(ext)) {
				const stem = entry.name.slice(0, -ext.length);
				if (stem === id || stem.endsWith(`_${id}`)) return full;
			} else if (entry.isDirectory() && current.depth < maxDepth) {
				queue.push({ dir: full, depth: current.depth + 1 });
			}
		}
	}
	return null;
}

function formatShortTimestamp(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return iso;
	const d = new Date(ms);
	const month = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	const hour = String(d.getUTCHours()).padStart(2, "0");
	const min = String(d.getUTCMinutes()).padStart(2, "0");
	return `${month}-${day} ${hour}:${min}Z`;
}

export function formatDigestForPrompt(digest: ActivityDigest, maxChars = DEFAULT_PROMPT_MAX_CHARS): string {
	const safeMaxChars = Math.max(256, Math.floor(maxChars));
	const lines: string[] = [];
	const windowSuffix = digest.since ? `, since ${digest.since}` : "";
	lines.push(`### Cross-Tool Activity Digest (${digest.generatedAt}${windowSuffix})`);

	const sourceCounts = ALL_ACTIVITY_SOURCES.filter(s => (digest.bySource[s] ?? 0) > 0).map(
		s => `${s}:${digest.bySource[s]}`,
	);
	if (sourceCounts.length > 0) {
		lines.push(`Sources: ${sourceCounts.join(", ")} (total ${digest.items.length})`);
	} else {
		lines.push("No new activity found in window.");
	}

	if (digest.statsSummary) {
		const stats = digest.statsSummary;
		const statParts: string[] = [];
		if (stats.totalSessions !== undefined) statParts.push(`${stats.totalSessions} sessions`);
		if (stats.totalMessages !== undefined) statParts.push(`${stats.totalMessages} msgs`);
		if (stats.errorCount !== undefined) statParts.push(`${stats.errorCount} errors`);
		if (stats.topModels && stats.topModels.length > 0) {
			const top = stats.topModels
				.slice(0, 3)
				.map(m => `${m.model}(${m.count})`)
				.join(", ");
			statParts.push(`models: ${top}`);
		}
		if (statParts.length > 0) {
			lines.push(`OMP Stats: ${statParts.join(" | ")}`);
		}
	}

	if (digest.items.length > 0) {
		lines.push("");
	}

	let charCount = lines.join("\n").length;
	let included = 0;

	for (const item of digest.items) {
		const metaTag = item.project
			? ` (${item.project}, ${formatShortTimestamp(item.updatedAt)})`
			: ` (${formatShortTimestamp(item.updatedAt)})`;
		const summaryText = item.summary && item.summary !== item.title ? ` — ${item.summary.slice(0, 180)}` : "";
		const bullet = `- [${item.source}] **${item.title}**${metaTag}${summaryText}`;
		const reserve = 64;
		if (charCount + bullet.length + 1 + reserve > safeMaxChars) {
			break;
		}
		lines.push(bullet);
		charCount += bullet.length + 1;
		included++;
	}

	const omitted = digest.items.length - included;
	if (omitted > 0) {
		lines.push(`… (${omitted} more item${omitted === 1 ? "" : "s"} omitted)`);
	}

	if (digest.warnings.length > 0) {
		const warnLine = `Warnings: ${digest.warnings.slice(0, 3).join("; ")}`;
		if (lines.join("\n").length + warnLine.length + 2 <= safeMaxChars) {
			lines.push("");
			lines.push(warnLine);
		}
	}

	const rendered = redactBotSecrets(lines.join("\n"));
	if (rendered.length <= safeMaxChars) return rendered;
	return `${rendered.slice(0, safeMaxChars - 14).trimEnd()}\n… [truncated]`;
}

export class ActivityHub {
	#config: ActivitySourcesConfig;
	readonly #fetchFn: ActivityFetchFn;
	readonly #execFn?: CommandExecFn;
	readonly #proxyEnvFn?: ProxyEnvFn;
	readonly #digestTimeoutMs: number;
	readonly #healthCheckTimeoutMs: number;

	constructor(config?: ActivitySourcesConfigPatch, options?: ActivityHubOptions) {
		this.#config = createDefaultActivitySourcesConfig(config);
		this.#fetchFn = options?.fetch ?? globalThis.fetch;
		this.#execFn = options?.exec;
		this.#proxyEnvFn = options?.proxyEnv;
		this.#digestTimeoutMs = Math.max(1, options?.digestTimeoutMs ?? DEFAULT_DIGEST_SOURCE_TIMEOUT_MS);
		this.#healthCheckTimeoutMs = Math.max(1, options?.healthCheckTimeoutMs ?? DEFAULT_HEALTH_SOURCE_TIMEOUT_MS);
	}

	getConfig(): ActivitySourcesConfig {
		return createDefaultActivitySourcesConfig(this.#config);
	}

	updateConfig(patch: ActivitySourcesConfigPatch): void {
		const nextEnabled = patch.enabledSources
			? { ...this.#config.enabledSources, ...patch.enabledSources }
			: { ...this.#config.enabledSources };
		this.#config = {
			...this.#config,
			...patch,
			enabledSources: nextEnabled,
			excludedPaths: patch.excludedPaths !== undefined ? [...patch.excludedPaths] : [...this.#config.excludedPaths],
			...(patch.registeredWorkspaces !== undefined ? { registeredWorkspaces: [...patch.registeredWorkspaces] } : {}),
		};
	}

	async digest(options: ActivityDigestOptions = {}): Promise<ActivityDigest> {
		const generatedAt = new Date().toISOString();
		const warnings: string[] = [];
		let sinceMs: number | undefined;

		if (options.since !== undefined) {
			const parsed = parseSinceTimestamp(options.since);
			if (parsed !== null) {
				sinceMs = parsed;
			} else {
				warnings.push(`Invalid 'since' timestamp ignored: ${options.since}`);
			}
		}

		let requestedSources: readonly ActivitySourceId[];
		if (options.sources !== undefined) {
			const unsupported = options.sources.filter(s => !VALID_SOURCE_SET.has(s));
			if (unsupported.length > 0) {
				warnings.push(`Unsupported activity source(s) ignored: ${unsupported.join(", ")}`);
			}
			requestedSources = [...new Set(options.sources.filter(s => VALID_SOURCE_SET.has(s)))];
			if (requestedSources.length === 0) {
				warnings.push("No supported activity sources requested; returning empty digest.");
				return {
					generatedAt,
					...(options.since !== undefined && sinceMs !== undefined
						? { since: new Date(sinceMs).toISOString() }
						: {}),
					items: [],
					bySource: {},
					succeededSources: [],
					failedSources: [],
					warnings: warnings.map(w => redactBotSecrets(w)),
				};
			}
		} else {
			requestedSources = ALL_ACTIVITY_SOURCES;
		}

		const activeSources = requestedSources.filter(source => this.#config.enabledSources[source]);
		const readOptions: ActivityReadOptions = {
			...(sinceMs !== undefined ? { sinceMs } : {}),
			limit: Math.max(1, options.limitPerSource ?? DEFAULT_LIMIT_PER_SOURCE),
		};

		const settled = await Promise.allSettled(
			activeSources.map(source =>
				withSourceTimeout(this.#runSourceReader(source, readOptions), this.#digestTimeoutMs, `${source} digest`),
			),
		);

		const excludedRoots = normalizeExcludedRoots(this.#config.excludedPaths);
		const rawItems: ActivityItem[] = [];
		const succeededSources: ActivitySourceId[] = [];
		const failedSources: ActivitySourceId[] = [];
		let statsSummary: ActivityStatsSummary | undefined;

		for (let i = 0; i < settled.length; i++) {
			const result = settled[i]!;
			const source = activeSources[i]!;
			if (result.status === "rejected") {
				const errMsg = result.reason instanceof Error ? result.reason.message : String(result.reason);
				warnings.push(`${source}: ${errMsg}`);
				failedSources.push(source);
				continue;
			}
			const value = result.value;
			if (!value.health.available && value.health.error) {
				failedSources.push(source);
			} else {
				succeededSources.push(source);
			}
			if (value.warnings.length > 0) warnings.push(...value.warnings);
			if (value.statsSummary) statsSummary = value.statsSummary;
			for (const item of value.items) {
				if (sinceMs !== undefined) {
					const updatedMs = Date.parse(item.updatedAt);
					const tsMs = Date.parse(item.timestamp);
					const newestMs = Math.max(
						Number.isFinite(updatedMs) ? updatedMs : -Infinity,
						Number.isFinite(tsMs) ? tsMs : -Infinity,
					);
					if (Number.isFinite(newestMs) && newestMs < sinceMs) continue;
				}
				if (isItemExcluded(item, excludedRoots)) continue;
				rawItems.push(redactActivityItem(item));
			}
		}

		rawItems.sort((a, b) => {
			const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
			if (Number.isFinite(diff) && diff !== 0) return diff;
			return Date.parse(b.timestamp) - Date.parse(a.timestamp);
		});

		const maxTotal = Math.max(1, options.maxTotalItems ?? DEFAULT_MAX_TOTAL_ITEMS);
		const items = rawItems.slice(0, maxTotal);

		const bySource: Partial<Record<ActivitySourceId, number>> = {};
		for (const item of items) {
			bySource[item.source] = (bySource[item.source] ?? 0) + 1;
		}

		return {
			generatedAt,
			...(options.since !== undefined && sinceMs !== undefined ? { since: new Date(sinceMs).toISOString() } : {}),
			items,
			bySource,
			succeededSources,
			failedSources,
			...(statsSummary ? { statsSummary } : {}),
			warnings: warnings.map(w => redactBotSecrets(w)),
		};
	}

	async readItem(
		source: ActivitySourceId,
		id: string,
		maxChars = DEFAULT_DETAIL_MAX_CHARS,
	): Promise<ActivityDetail | null> {
		const trimmedId = id.trim();
		if (!trimmedId) return null;
		const safeMaxChars = Math.max(256, Math.floor(maxChars));
		const excludedRoots = normalizeExcludedRoots(this.#config.excludedPaths);

		let detail: ActivityDetail | null = null;

		switch (source) {
			case "omp": {
				assertSafeIdChars(source, trimmedId);
				const root = resolveOmpSessionsDir(this.#config);
				let filePath: string | null = null;
				if (looksLikePathId(trimmedId)) {
					filePath = await resolveJailedDirectPath(source, [root], trimmedId);
					if (filePath && !filePath.endsWith(".jsonl")) {
						throw new ActivityPathViolationError(source, "OMP item path must reference a .jsonl session file");
					}
				} else {
					const found = await findFileByIdUnderDir(root, trimmedId, ".jsonl", 2);
					if (found) filePath = await assertRealpathWithinRoots(source, [root], found);
				}
				if (!filePath || isPathExcluded(filePath, excludedRoots)) return null;
				detail = await readOmpSessionDetail(filePath, safeMaxChars);
				break;
			}

			case "claude": {
				assertSafeIdChars(source, trimmedId);
				const root = resolveClaudeRoot(this.#config);
				let filePath: string | null = null;
				const lookupId = trimmedId.startsWith("history:") ? trimmedId.slice("history:".length) : trimmedId;
				if (looksLikePathId(lookupId)) {
					filePath = await resolveJailedDirectPath(source, [root], lookupId);
					if (filePath && !filePath.endsWith(".jsonl")) {
						throw new ActivityPathViolationError(source, "Claude item path must reference a .jsonl session file");
					}
				} else {
					const found = await findFileByIdUnderDir(path.join(root, "projects"), lookupId, ".jsonl", 2);
					if (found) filePath = await assertRealpathWithinRoots(source, [root], found);
				}
				if (!filePath || isPathExcluded(filePath, excludedRoots)) return null;
				detail = await readClaudeSessionDetail(filePath, safeMaxChars);
				break;
			}

			case "codex": {
				assertSafeIdChars(source, trimmedId);
				const root = resolveCodexRoot(this.#config);
				let filePath: string | null = null;
				if (looksLikePathId(trimmedId)) {
					filePath = await resolveJailedDirectPath(source, [root], trimmedId);
					if (filePath && !filePath.endsWith(".jsonl") && !filePath.endsWith(".jsonl.zst")) {
						throw new ActivityPathViolationError(
							source,
							"Codex item path must reference a .jsonl or .jsonl.zst rollout file",
						);
					}
				} else {
					const found = await findCodexRolloutForId(root, trimmedId);
					if (found) filePath = await assertRealpathWithinRoots(source, [root], found);
				}
				if (!filePath || isPathExcluded(filePath, excludedRoots)) return null;
				detail = await readCodexSessionDetail(filePath, safeMaxChars);
				break;
			}

			case "orca": {
				assertSafeIdChars(source, trimmedId);
				const roots = resolveOrcaRoots(this.#config);
				let filePath: string | null = null;
				if (path.isAbsolute(trimmedId) || trimmedId.endsWith(".jsonl")) {
					filePath = await resolveJailedDirectPath(source, roots, trimmedId);
					if (filePath && !filePath.endsWith(".jsonl")) {
						throw new ActivityPathViolationError(source, "Orca item path must reference a .jsonl transcript");
					}
				} else {
					const found = await findOrcaTranscriptForId(roots, trimmedId);
					if (found) filePath = await assertRealpathWithinRoots(source, roots, found);
				}
				if (!filePath || isPathExcluded(filePath, excludedRoots)) return null;
				detail = await readOrcaSessionDetail(filePath, safeMaxChars);
				break;
			}

			case "gemini": {
				assertSafeIdChars(source, trimmedId);
				const tmpDir = resolveGeminiTmpDir(this.#config);
				let filePath: string | null = null;
				if (looksLikePathId(trimmedId)) {
					filePath = await resolveJailedDirectPath(source, [tmpDir], trimmedId);
					if (filePath && !filePath.endsWith(".json")) {
						throw new ActivityPathViolationError(source, "Gemini item path must reference a .json session file");
					}
				} else {
					const found = await findGeminiSessionFile(tmpDir, trimmedId);
					if (found) filePath = await assertRealpathWithinRoots(source, [tmpDir], found);
				}
				if (!filePath || isPathExcluded(filePath, excludedRoots)) return null;
				detail = await readGeminiSessionDetail(filePath, safeMaxChars);
				break;
			}

			case "local_git": {
				assertSafeIdChars(source, trimmedId);
				const hashIdx = trimmedId.lastIndexOf("#");
				const rawRepo = hashIdx > 0 ? trimmedId.slice(0, hashIdx) : trimmedId;
				const sha = hashIdx > 0 ? trimmedId.slice(hashIdx + 1) : undefined;
				const allowedRepos = (this.#config.registeredWorkspaces ?? []).map(w => path.resolve(expandHome(w)));
				const resolvedTarget = path.resolve(expandHome(rawRepo));
				const allowedReal = await Promise.all(allowedRepos.map(async repo => fs.realpath(repo).catch(() => repo)));
				const targetReal = await fs.realpath(resolvedTarget).catch(() => resolvedTarget);
				const isRegistered = allowedRepos.includes(resolvedTarget) || allowedReal.includes(targetReal);
				if (!isRegistered) {
					throw new ActivityPathViolationError(source, "Repository path is not in registeredWorkspaces");
				}
				if (isPathExcluded(targetReal, excludedRoots)) return null;
				detail = await readLocalGitDetail(targetReal, sha, safeMaxChars, this.#execFn, this.#proxyEnvFn);
				break;
			}

			case "github": {
				assertSafeIdChars(source, trimmedId);
				detail = await readGithubItemDetail(trimmedId, safeMaxChars, this.#execFn, this.#proxyEnvFn);
				break;
			}

			case "screenpipe":
			case "activitywatch": {
				return null;
			}
		}

		if (!detail) return null;
		if (isItemExcluded(detail, excludedRoots)) return null;
		return redactActivityDetail(detail);
	}

	async healthCheck(): Promise<ActivitySourceHealth[]> {
		const settled = await Promise.allSettled(
			ALL_ACTIVITY_SOURCES.map(source =>
				withSourceTimeout(this.#checkSourceHealth(source), this.#healthCheckTimeoutMs, `${source} healthCheck`),
			),
		);
		return settled.map((result, idx) => {
			const source = ALL_ACTIVITY_SOURCES[idx]!;
			if (result.status === "fulfilled") {
				return {
					...result.value,
					...(result.value.error ? { error: redactBotSecrets(result.value.error) } : {}),
				};
			}
			return {
				source,
				enabled: this.#config.enabledSources[source],
				available: false,
				error: redactBotSecrets(result.reason instanceof Error ? result.reason.message : String(result.reason)),
			};
		});
	}

	formatDigestForPrompt(digest: ActivityDigest, maxChars = DEFAULT_PROMPT_MAX_CHARS): string {
		return formatDigestForPrompt(digest, maxChars);
	}

	#runSourceReader(source: ActivitySourceId, options: ActivityReadOptions): Promise<ActivityReaderResult> {
		switch (source) {
			case "omp":
				return readOmpActivity(this.#config, options);
			case "claude":
				return readClaudeActivity(this.#config, options);
			case "codex":
				return readCodexActivity(this.#config, options);
			case "orca":
				return readOrcaActivity(this.#config, options);
			case "gemini":
				return readGeminiActivity(this.#config, options);
			case "local_git":
				return readLocalGitActivity(this.#config, options, this.#execFn, this.#proxyEnvFn);
			case "github":
				return readGithubActivity(this.#config, options, this.#execFn, this.#proxyEnvFn);
			case "screenpipe":
				return readScreenpipeActivity(this.#config, options, this.#fetchFn);
			case "activitywatch":
				return readActivityWatchActivity(this.#config, options, this.#fetchFn);
		}
	}

	#checkSourceHealth(source: ActivitySourceId): Promise<ActivitySourceHealth> {
		switch (source) {
			case "omp":
				return checkOmpHealth(this.#config);
			case "claude":
				return checkClaudeHealth(this.#config);
			case "codex":
				return checkCodexHealth(this.#config);
			case "orca":
				return checkOrcaHealth(this.#config);
			case "gemini":
				return checkGeminiHealth(this.#config);
			case "local_git":
				return checkLocalGitHealth(this.#config, this.#execFn, this.#proxyEnvFn);
			case "github":
				return checkGithubHealth(this.#config, this.#execFn, this.#proxyEnvFn);
			case "screenpipe":
				return checkScreenpipeHealth(this.#config, this.#fetchFn);
			case "activitywatch":
				return checkActivityWatchHealth(this.#config, this.#fetchFn);
		}
	}
}
