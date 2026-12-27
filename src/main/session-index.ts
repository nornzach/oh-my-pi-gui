/**
 * Watches ~/.omp/agent/sessions/ for .jsonl session files.
 * Parses title, session header, first message, and tail status.
 *
 * Change handling is per file: a watcher event drops that path's cache entries
 * and notifies, so a streaming agent appending to one session costs one stat —
 * never a re-fingerprint of the whole tree. Correctness does not depend on the
 * events, though: every read goes through `list()`, which scans and re-parses
 * whatever its cache does not already hold, so a missed event self-heals on the
 * next refresh instead of needing a background poll.
 */
import { watch as fsWatch, mkdirSync, type FSWatcher as NodeFSWatcher } from "node:fs";
import { type FileHandle, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { type FSWatcher as ChokidarWatcher, watch as chokidarWatch } from "chokidar";
import type { SessionForkTrigger, SessionInfo, SessionKind } from "../shared/ipc-types";
import { agentDir } from "./agent-paths";
import { buildSnippet, searchTerms } from "./conversation-index";
import { StampedLru } from "./session-cache";
import { resolveWithin } from "./workspace-paths";

function pathsEqualForHost(a: string, b: string): boolean {
	const ra = resolve(a);
	const rb = resolve(b);
	return sep === "\\" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const TITLE_SLOT_BYTES = 256;
const TAIL_BYTES = 32 * 1024;
const HEAD_BYTES = 32 * 1024;
/** Longest session header line read; imported sessions can carry kilobytes of metadata. */
const MAX_HEADER_BYTES = 1024 * 1024;
/** Forward-scan ceiling when `session_init` pushes the first user message past HEAD_BYTES. */
const MAX_FIRST_MESSAGE_SCAN_BYTES = 1024 * 1024;
const TIMESTAMP_SESSION_STEM_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+_[0-9a-f-]+$/i;

function extractSubagentHandle(filePath: string): string | undefined {
	const stem = basename(filePath, ".jsonl").trim();
	if (!stem || TIMESTAMP_SESSION_STEM_RE.test(stem)) return undefined;
	return stem;
}
const MAX_PARSE_CACHE_ENTRIES = 4096;
/** Per-file cap for full-content search reads; larger sessions match on this prefix. */
const SEARCH_READ_BYTES = 8 * 1024 * 1024;
/** Bounded tail window for fallback snippet extraction so large files stay memory-safe. */
const SNIPPET_READ_BYTES = 2 * 1024 * 1024;
/**
 * Total bytes of cached search text. Counted, not entry-counted: one entry can be
 * the full read cap, so an entry-count ceiling alone would allow ~8 MB × entries
 * of resident strings.
 */
const SEARCH_CACHE_BYTES = 64 * 1024 * 1024;
/** Files read concurrently during a content search (bounds FD pressure). */
const SEARCH_BATCH = 16;
/** Maximum concurrent filesystem operations during directory scans and metadata parsing. */
const FS_SCAN_CONCURRENCY = 20;
/** Periodic safety full-rescan interval when incremental watcher tracking is active. */
const FULL_RESCAN_INTERVAL_MS = 60_000;
/** Max path depth under sessionsDir considered for subagent transcripts (project/session + 8 nested levels). */
const MAX_WATCH_PATH_PARTS = 10;
/** Hard ceiling on backward tail scanning so oversized toolResult entries never read hundreds of MB into RAM. */
const MAX_OLDER_TAIL_SCAN_BYTES = 4 * 1024 * 1024;
/** Backward chunk size read per step in `#scanOlderTail` (avoids re-reading already-scanned bytes). */
const OLDER_TAIL_CHUNK_BYTES = 512 * 1024;
/** Maximum JSONL line length parsed for status/timestamp metadata; skips multi-MB tool payloads safely. */
const MAX_TAIL_LINE_PARSE_CHARS = 512 * 1024;

async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let cursor = 0;
	const laneCount = Math.min(Math.max(1, concurrency), items.length);
	const lanes: Promise<void>[] = [];
	for (let lane = 0; lane < laneCount; lane++) {
		lanes.push(
			(async () => {
				while (cursor < items.length) {
					const index = cursor++;
					results[index] = await worker(items[index]!, index);
				}
			})(),
		);
	}
	await Promise.all(lanes);
	return results;
}

/**
 * Custom messages Core adds on its own account, so they leave a session where it
 * was in the list: `eval-state-context` (packages/coding-agent/src/eval/state.ts;
 * the legacy underscored spelling stays so older fixtures remain ignored) and
 * `idle-compaction-marker`, written when it compacts a session nobody is using.
 */
const BOOKKEEPING_MESSAGE_TYPES = new Set(["eval-state-context", "eval_state_context", "idle-compaction-marker"]);

/**
 * Mirrors Core's `CONVERSATION_ENTRY_TYPES` (session-listing.ts): entries that
 * advance the conversation rather than bookkeeping appended on open/close/idle.
 */
const CONVERSATION_ENTRY_TYPES: Record<string, true> = {
	message: true,
	custom_message: true,
	branch_summary: true,
	reset_boundary: true,
};

function isBookkeepingMessageType(value: unknown): boolean {
	return typeof value === "string" && BOOKKEEPING_MESSAGE_TYPES.has(value);
}

function movesConversation(entry: Record<string, unknown>): boolean {
	if (typeof entry.type !== "string" || !Object.hasOwn(CONVERSATION_ENTRY_TYPES, entry.type)) return false;
	const customType =
		entry.type === "custom_message"
			? entry.customType
			: typeof entry.message === "object" && entry.message !== null && "customType" in entry.message
				? (entry.message as { customType?: unknown }).customType
				: undefined;
	return !isBookkeepingMessageType(customType);
}

function isStatusBearingEntry(entry: Record<string, unknown>): boolean {
	const t = entry.type;
	if (t === "message") {
		const msg = entry.message as { customType?: unknown } | undefined;
		return !isBookkeepingMessageType(msg?.customType);
	}
	return (
		t === "agent_end" ||
		t === "turn_end" ||
		t === "error" ||
		t === "aborted" ||
		t === "interrupted" ||
		t === "message_start" ||
		t === "tool_execution_start"
	);
}

function parseTimestampMs(value: unknown): number | null {
	if (typeof value === "number") {
		return Number.isFinite(value) ? value : null;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function extractEntryTimestampMs(entry: Record<string, unknown>): number | null {
	const top = parseTimestampMs(entry.timestamp);
	const msg = entry.message;
	const msgTs =
		typeof msg === "object" && msg !== null && "timestamp" in msg
			? parseTimestampMs((msg as { timestamp?: unknown }).timestamp)
			: null;
	// Core's interrupted-turn recovery message (`createInterruptedTurnAbortMessage`)
	// backdates `message.timestamp` to the original `session_exit` time while the
	// outer `entry.timestamp` is stamped with "now" on resume. Prefer the earlier
	// `message.timestamp` so opening an old interrupted session never jumps to "now".
	if (
		entry.type === "message" &&
		typeof msg === "object" &&
		msg !== null &&
		(msg as { stopReason?: unknown }).stopReason === "aborted" &&
		msgTs !== null &&
		(top === null || msgTs < top)
	) {
		return msgTs;
	}
	return top ?? msgTs;
}

const FORK_TRIGGERS: ReadonlySet<SessionForkTrigger> = new Set([
	"rewind",
	"edit",
	"retry",
	"fork",
	"btw",
	"tan",
	"transfer",
	"collab",
	"task",
	"linked",
]);

function parseForkTrigger(value: unknown): SessionForkTrigger | undefined {
	return typeof value === "string" && FORK_TRIGGERS.has(value as SessionForkTrigger)
		? (value as SessionForkTrigger)
		: undefined;
}

type SessionStatus = SessionInfo["status"];

interface CachedSessionParse {
	info: SessionInfo;
	modifiedMs: number;
	mtimeMs: number;
}

interface TailParseResult {
	status: SessionStatus;
	hasStatusEntry: boolean;
	messageCount: number;
	model?: string;
	title?: string;
	lastActivityMs: number | null;
}

interface SessionEntry {
	path: string;
	parentFile?: string;
}

export class SessionIndex {
	#chokidarWatcher: ChokidarWatcher | null = null;
	#nativeWatcher: NodeFSWatcher | null = null;
	#watcherActive = false;
	#needsFullRescan = true;
	#lastFullScanAt = 0;
	#dirtyPaths = new Set<string>();
	#dirtyDirs = new Set<string>();
	#knownEntries = new Map<string, SessionEntry>();
	#knownParsed = new Map<string, CachedSessionParse>();
	#refreshPromise: Promise<void> | null = null;
	#generation = 0;
	#notifyTimer: NodeJS.Timeout | null = null;
	#parseCache = new StampedLru<CachedSessionParse>(MAX_PARSE_CACHE_ENTRIES);
	#textCache = new StampedLru<string>(SEARCH_CACHE_BYTES, text => text.length);
	#sessionsDir: string;
	#cwd: string;
	#preferNativeWatcher: boolean;

	onChange: (() => void) | null = null;

	constructor(sessionsDir: string | undefined, cwd: string, options?: { preferNativeWatcher?: boolean }) {
		this.#sessionsDir = sessionsDir ?? join(agentDir(), "sessions");
		this.#cwd = resolve(cwd);
		this.#preferNativeWatcher = options?.preferNativeWatcher ?? true;
	}

	/** Sessions root watched by this index (plan files live in per-session artifact dirs beneath it). */
	get sessionsDir(): string {
		return this.#sessionsDir;
	}

	start(): void {
		if (this.#watcherActive) return;
		// Session files sit one level down (<project>/<session>.jsonl). Each session
		// also owns an artifact folder beside its file that subagents and tools fill
		// with thousands of files; watching those kept a file handle open per file
		// (7k+ on a long-lived install) and woke the list on every artifact write.
		const root = resolve(this.#sessionsDir);
		// A fresh install has no sessions folder until the first agent writes one.
		// Without creating it first, native fs.watch throws ENOENT and chokidar
		// watches the parent, shifting depth counts.
		try {
			mkdirSync(root, { recursive: true });
		} catch {
			// Unwritable home: watch what exists; `list()` still scans on every read.
		}
		this.#generation++;
		this.#needsFullRescan = true;
		this.#dirtyPaths.clear();
		this.#dirtyDirs.clear();

		// Prefer a single native recursive handle on macOS (FSEvents) and Windows
		// (ReadDirectoryChangesW), filtering paths in JS so even thousands of
		// sessions + artifact files consume exactly 1 OS watch handle.
		if (this.#preferNativeWatcher && (process.platform === "darwin" || process.platform === "win32")) {
			try {
				const nativeWatcher = fsWatch(root, { persistent: true, recursive: true }, (_eventType, filename) => {
					if (this.#nativeWatcher !== nativeWatcher) return;
					this.#handleNativeWatchEvent(root, filename);
				});
				nativeWatcher.on("error", err => {
					if (this.#nativeWatcher !== nativeWatcher) return;
					this.#needsFullRescan = true;
					console.warn(
						`[session-index] native watcher error: ${err instanceof Error ? err.message : String(err)}`,
					);
				});
				this.#nativeWatcher = nativeWatcher;
				this.#watcherActive = true;
				return;
			} catch (err) {
				console.warn(
					`[session-index] recursive fs.watch unavailable, falling back to chokidar: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		const watcher = chokidarWatch(this.#sessionsDir, {
			persistent: true,
			ignoreInitial: true,
			depth: 1,
			ignored: (targetPath, stats) => {
				const parts = relative(root, targetPath).split(sep);
				if (parts.length < 2) return false;
				return parts.length > 2 || !targetPath.endsWith(".jsonl") || stats?.isDirectory() === true;
			},
		});

		// add/change/unlink all mean the same thing here: this one file's cached
		// view is dead. The event carries the path, so nothing else is touched.
		watcher.on("add", targetPath => this.#invalidate(targetPath));
		watcher.on("change", targetPath => this.#invalidate(targetPath));
		watcher.on("unlink", targetPath => this.#invalidate(targetPath));
		// Guard against ENOSPC/EMFILE/EACCES watcher errors crashing the Electron main process.
		watcher.on("error", err => {
			if (this.#chokidarWatcher !== watcher) return;
			this.#needsFullRescan = true;
			console.warn(`[session-index] watcher error: ${err instanceof Error ? err.message : String(err)}`);
		});
		this.#chokidarWatcher = watcher;
		this.#watcherActive = true;
	}

	stop(): void {
		if (this.#notifyTimer) {
			clearTimeout(this.#notifyTimer);
			this.#notifyTimer = null;
		}
		this.#watcherActive = false;
		this.#generation++;
		this.#refreshPromise = null;
		this.#needsFullRescan = true;
		this.#lastFullScanAt = 0;
		const nativeWatcher = this.#nativeWatcher;
		this.#nativeWatcher = null;
		nativeWatcher?.close();
		const chokidarWatcher = this.#chokidarWatcher;
		this.#chokidarWatcher = null;
		void chokidarWatcher?.close().catch(() => {});
		this.#dirtyPaths.clear();
		this.#dirtyDirs.clear();
		this.#knownEntries.clear();
		this.#knownParsed.clear();
		this.#parseCache.clear();
		this.#textCache.clear();
	}

	#handleNativeWatchEvent(root: string, filename: string | null): void {
		if (!filename) {
			this.#needsFullRescan = true;
			this.#notifyChange();
			return;
		}
		const parts = filename.split(/[\\/]/).filter(Boolean);
		if (parts.length === 0 || parts.length > MAX_WATCH_PATH_PARTS) return;
		if (parts.length === 1) {
			// A project directory was created, renamed, or deleted. Record only this
			// project folder in `#dirtyDirs` instead of triggering a full 1,500+ session rescan,
			// and always notify so newly created or renamed-in project dirs surface immediately.
			const dirPath = join(this.#sessionsDir, parts[0]!);
			this.#dirtyDirs.add(dirPath);
			this.#notifyChange();
			return;
		}
		const base = parts[parts.length - 1]!;
		if (!base.endsWith(".jsonl")) {
			// An artifact directory (`<project>/<session-stem>`) may have been deleted or renamed.
			// Mark `<session-stem>.jsonl` dirty if tracked or if any subagent lives beneath it so
			// deleted artifact directories never leave ghost subagents in `#knownEntries`.
			if (parts.length === 2) {
				const fullPath = resolve(join(root, ...parts));
				const parentSessionPath = `${fullPath}.jsonl`;
				const artifactPrefix = `${fullPath}${sep}`;
				let tracked = this.#knownEntries.has(parentSessionPath);
				if (!tracked) {
					for (const knownKey of this.#knownEntries.keys()) {
						if (knownKey.startsWith(artifactPrefix)) {
							tracked = true;
							break;
						}
					}
				}
				if (tracked) {
					this.#dirtyPaths.add(parentSessionPath);
					this.#notifyChange();
				}
			}
			return;
		}
		if (parts.length >= 3 && (base.startsWith("__advisor") || base.includes(".bak"))) return;
		this.#invalidate(join(root, ...parts));
	}

	#needsFullScanNow(): boolean {
		return (
			!this.#watcherActive || this.#needsFullRescan || Date.now() - this.#lastFullScanAt >= FULL_RESCAN_INTERVAL_MS
		);
	}

	#hasPendingDirtyWork(): boolean {
		return this.#needsFullRescan || this.#dirtyPaths.size > 0 || this.#dirtyDirs.size > 0;
	}

	/**
	 * Deduplicate and serialize in-flight index refreshes so concurrent `list()`
	 * calls never observe empty cleared dirty sets and return stale `#knownParsed`.
	 */
	async #syncIndex(): Promise<void> {
		if (this.#refreshPromise) {
			await this.#refreshPromise;
			if (!this.#hasPendingDirtyWork()) return;
		}
		let passes = 0;
		do {
			if (this.#refreshPromise) {
				await this.#refreshPromise;
			} else if (this.#needsFullScanNow() || this.#hasPendingDirtyWork()) {
				const run = this.#performSync().finally(() => {
					if (this.#refreshPromise === run) this.#refreshPromise = null;
				});
				this.#refreshPromise = run;
				await run;
			} else {
				break;
			}
			passes++;
		} while (this.#watcherActive && this.#hasPendingDirtyWork() && passes < 4);
	}

	async #performSync(): Promise<void> {
		const gen = this.#generation;
		if (this.#needsFullScanNow()) {
			// Clear flags BEFORE awaiting I/O so any watcher event/error arriving
			// during `#scanDir()` is preserved for a follow-up pass.
			this.#needsFullRescan = false;
			this.#dirtyPaths.clear();
			this.#dirtyDirs.clear();
			const entries = await this.#scanDir();
			const parsed = await mapConcurrent(entries, FS_SCAN_CONCURRENCY, entry => this.#parseEntry(entry));
			if (this.#generation !== gen) return;
			this.#lastFullScanAt = Date.now();
			const nextEntries = new Map<string, SessionEntry>();
			const nextParsed = new Map<string, CachedSessionParse>();
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i]!;
				const key = resolve(entry.path);
				nextEntries.set(key, entry);
				const record = parsed[i];
				if (record) nextParsed.set(key, record);
			}
			this.#knownEntries = nextEntries;
			this.#knownParsed = nextParsed;
		} else {
			await this.#refreshDirtyPaths(gen);
		}
	}

	/**
	 * @param scope "local" filters to sessions whose cwd matches `cwd`.
	 * @param cwd The calling window's cwd for "local" filtering. Defaults to the
	 *   index's own cwd (single-window behavior); multi-window callers pass their
	 *   own so each window sees only its project's sessions.
	 */
	async list(scope: "local" | "global", cwd?: string): Promise<SessionInfo[]> {
		await this.#syncIndex();
		const entries = [...this.#knownEntries.values()];
		const parsed = [...this.#knownParsed.values()];
		const localCwd = cwd !== undefined ? resolve(cwd) : this.#cwd;
		const records = parsed.filter((record): record is CachedSessionParse => {
			if (!record) return false;
			const { info } = record;
			// Nothing said yet: a fresh session, or the one a tab starts after its
			// session is deleted. The agent may write its file early (a thinking
			// level entry), but it gets no row until it has a message, just like a
			// new tab. Only judged when the tail read covered the whole file.
			if (
				info.messageCount === 0 &&
				!info.title &&
				!info.parentSessionPath &&
				!info.firstMessage &&
				info.size <= TAIL_BYTES
			) {
				return false;
			}
			return scope === "global" || (info.cwd != null && pathsEqualForHost(info.cwd, localCwd));
		});

		// Sort by conversation activity (modified) descending, breaking ties by
		// file mtime descending so fork-copied subagent transcripts (identical
		// body/timestamps, fresher copy mtime) appear before the older original
		// and the dedupe loop below retains the original.
		records.sort((a, b) => b.modifiedMs - a.modifiedMs || b.mtimeMs - a.mtimeMs);

		// Dedupe by session id: the agent migrates sessions between legacy and
		// current cwd-directory encodings (e.g. `-AiProject-x` → `home-x-<hash>`),
		// and during that window the same session id can exist as a file in both
		// directories. After the modified-desc sort, the first occurrence of each
		// id is the newest copy — keep it and drop the stale duplicates so one
		// session never renders as two sidebar rows.
		// A fork copies its parent's artifact folder, subagent transcripts
		// included. Prefer the transcript belonging to the older parent session
		// (falling back to older mtime only on equal parent creation time) so
		// inspecting the original parent's subagent never re-parents it under a fork.
		const createdByPath = new Map<string, number>();
		const mtimeByPath = new Map<string, number>();
		for (const record of records) {
			const createdMs = Date.parse(record.info.created);
			if (Number.isFinite(createdMs)) createdByPath.set(record.info.path, createdMs);
			mtimeByPath.set(record.info.path, record.mtimeMs);
		}
		const transcripts = new Set(entries.flatMap(entry => (entry.parentFile ? [entry.path] : [])));
		const kept = new Map<string, SessionInfo>();
		for (const { info } of records) {
			if (!info.id) continue;
			const first = kept.get(info.id);
			if (!first) {
				kept.set(info.id, info);
				continue;
			}
			if (transcripts.has(first.path) && transcripts.has(info.path)) {
				const firstParentCreated = first.parentSessionPath ? createdByPath.get(first.parentSessionPath) : undefined;
				const nextParentCreated = info.parentSessionPath ? createdByPath.get(info.parentSessionPath) : undefined;
				if (
					firstParentCreated !== undefined &&
					nextParentCreated !== undefined &&
					firstParentCreated !== nextParentCreated
				) {
					if (nextParentCreated < firstParentCreated) kept.set(info.id, info);
				} else if ((mtimeByPath.get(info.path) ?? Infinity) < (mtimeByPath.get(first.path) ?? Infinity)) {
					kept.set(info.id, info);
				}
			}
		}
		return records.map(record => record.info).filter(info => kept.get(info.id) === info);
	}

	/**
	 * Session kind for one file: the LRU-cached parse when fresh, a cold parse
	 * otherwise. Unreadable files degrade to "agent" — the kind guards re-check
	 * with the file's real parse before refusing anything.
	 */
	async kindFor(sessionPath: string): Promise<SessionKind> {
		try {
			const record = await this.#parseSessionFile(sessionPath);
			return record?.info.kind === "chat" ? "chat" : "agent";
		} catch {
			return "agent";
		}
	}

	async deleteSession(sessionPath: string): Promise<void> {
		const target = resolveWithin(this.#sessionsDir, sessionPath);
		if (!target?.endsWith(".jsonl")) throw new Error("Invalid session path");
		// Verify the parent directory does not escape sessionsDir via a symlink before unlinking.
		const [realRoot, realParent] = await Promise.all([
			realpath(this.#sessionsDir).catch(() => resolve(this.#sessionsDir)),
			realpath(dirname(target)).catch(() => null),
		]);
		if (realParent && !resolveWithin(realRoot, realParent)) {
			throw new Error("Invalid session path");
		}
		await rm(target, { force: true });
		const key = resolve(target);
		this.#parseCache.delete(target);
		this.#parseCache.delete(key);
		this.#textCache.delete(target);
		this.#textCache.delete(key);
		this.#knownEntries.delete(key);
		this.#knownParsed.delete(key);
		this.#dirtyPaths.add(key);
		this.#notifyChange();
	}

	/**
	 * Full-content search: paths of the given session files whose raw JSONL
	 * text contains every query token (case-insensitive). Deliberately a raw
	 * grep — no JSON parsing — because tokens are matched individually, so
	 * JSON escaping rarely breaks them. Lowercased file text is cached by
	 * mtime:size so debounced keystrokes only re-read files that changed.
	 */
	async searchContent(query: string, candidatePaths: string[], signal?: AbortSignal): Promise<string[]> {
		const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
		if (tokens.length === 0 || candidatePaths.length === 0 || signal?.aborted) return [];
		const matches: string[] = [];
		for (let i = 0; i < candidatePaths.length; i += SEARCH_BATCH) {
			if (signal?.aborted) return [];
			const batch = await Promise.all(
				candidatePaths.slice(i, i + SEARCH_BATCH).map(async path => {
					if (signal?.aborted) return null;
					const text = await this.#searchText(path);
					if (text === null || signal?.aborted) return null;
					for (const token of tokens) {
						if (!text.includes(token)) return null;
					}
					return path;
				}),
			);
			if (signal?.aborted) return [];
			for (const hit of batch) {
				if (hit !== null) matches.push(hit);
			}
		}
		return matches;
	}

	/**
	 * Extract a clean one-line highlighted snippet from a matched session file
	 * when the conversation index did not already supply one (e.g. tool output
	 * matches, cross-message multi-token queries, or unindexed files).
	 */
	async extractContentSnippet(filePath: string, query: string): Promise<string | undefined> {
		const terms = searchTerms(query);
		if (terms.length === 0) return undefined;
		try {
			const fileStat = await stat(filePath);
			const fh = await open(filePath, "r");
			let raw: string;
			const readOffset = Math.max(0, fileStat.size - SNIPPET_READ_BYTES);
			try {
				const length = Math.min(fileStat.size, SNIPPET_READ_BYTES);
				const buffer = Buffer.alloc(length);
				const { bytesRead } = await fh.read(buffer, 0, length, readOffset);
				raw = buffer.toString("utf-8", 0, bytesRead);
			} finally {
				await fh.close();
			}
			const lines = raw.split("\n");
			const firstCompleteLine = readOffset > 0 ? 1 : 0;
			let partialFallback: string | undefined;
			let inspected = 0;
			for (let i = lines.length - 1; i >= firstCompleteLine; i--) {
				const line = lines[i];
				if (!line || line.length > 200_000) continue;
				const lineLower = line.toLowerCase();
				if (!terms.some(term => lineLower.includes(term))) continue;
				const text = extractEntryText(line);
				if (!text) continue;
				const textLower = text.toLowerCase();
				const matched = terms.filter(term => textLower.includes(term));
				if (matched.length === 0) continue;
				if (matched.length === terms.length) return buildSnippet(text, terms);
				if (partialFallback === undefined) partialFallback = buildSnippet(text, matched);
				inspected++;
				if (inspected >= 40) break;
			}
			return partialFallback;
		} catch {
			return undefined;
		}
	}

	/** Lowercased session-file text (capped at SEARCH_READ_BYTES), LRU-cached by mtime:size. */
	async #searchText(filePath: string): Promise<string | null> {
		try {
			const fileStat = await stat(filePath);
			const signature = `${fileStat.mtimeMs}:${fileStat.size}`;
			const cached = this.#textCache.get(filePath, signature);
			if (cached !== null) return cached;
			const fh = await open(filePath, "r");
			try {
				const length = Math.min(fileStat.size, SEARCH_READ_BYTES);
				const buffer = Buffer.alloc(length);
				const { bytesRead } = await fh.read(buffer, 0, length, 0);
				const text = buffer.toString("utf-8", 0, bytesRead).toLowerCase();
				this.#textCache.set(filePath, signature, text);
				return text;
			} finally {
				await fh.close();
			}
		} catch {
			return null;
		}
	}

	async #scanDir(): Promise<{ path: string; parentFile?: string }[]> {
		try {
			const projectDirs = (await readdir(this.#sessionsDir, { withFileTypes: true })).filter(entry =>
				entry.isDirectory(),
			);
			const projectFiles = await mapConcurrent(projectDirs, FS_SCAN_CONCURRENCY, async projectDir => {
				const projectPath = join(this.#sessionsDir, projectDir.name);
				try {
					const entries = await readdir(projectPath, { withFileTypes: true });
					return entries
						.filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
						.map(entry => ({ path: join(projectPath, entry.name) }));
				} catch {
					return [];
				}
			});
			const sessions = projectFiles.flat();
			// Subagent transcripts sit beside the session file (`<name>.jsonl` →
			// `<name>/<agentId>.jsonl`, and the same again for a nested spawn).
			// They are real sessions with their own first message, which is why a
			// flat listing showed them as peers of the main session. Read them
			// here; the watcher still ignores the artifact tree (thousands of
			// tool files) and a parent append refreshes the list.
			const children = await mapConcurrent(sessions, FS_SCAN_CONCURRENCY, session =>
				this.#subagentFiles(session.path),
			);
			return [...sessions, ...children.flat()];
		} catch {
			return [];
		}
	}

	/** Subagent session files under `sessionFile`'s artifact directory, each pointing at its parent file. */
	async #subagentFiles(sessionFile: string, depth = 0): Promise<{ path: string; parentFile: string }[]> {
		if (depth >= 8 || !sessionFile.endsWith(".jsonl")) return [];
		const dir = sessionFile.slice(0, -".jsonl".length);
		let dirents: { name: string; isFile: () => boolean; isDirectory: () => boolean }[];
		try {
			dirents = await readdir(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const directories = new Set(dirents.filter(entry => entry.isDirectory()).map(entry => entry.name));
		const found: { path: string; parentFile: string }[] = [];
		for (const entry of dirents) {
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			// Advisors and backup copies share the directory and are not sessions.
			if (entry.name.startsWith("__advisor") || entry.name.includes(".bak")) continue;
			const path = join(dir, entry.name);
			found.push({ path, parentFile: sessionFile });
			const stem = entry.name.slice(0, -".jsonl".length);
			if (directories.has(stem)) found.push(...(await this.#subagentFiles(path, depth + 1)));
		}
		return found;
	}

	async #parseEntry(entry: SessionEntry): Promise<CachedSessionParse | null> {
		const record = await this.#parseSessionFile(entry.path);
		// A transcript inside a session's artifact directory belongs to that
		// session even when its header omitted parentSession or named it by
		// an id. The on-disk parent is what the sidebar nests under, and it
		// is still there after a restart.
		if (!record || !entry.parentFile) return record;
		const subagentHandle = extractSubagentHandle(entry.path);
		return {
			info: {
				...record.info,
				parentSessionPath: entry.parentFile,
				subagent: true,
				...(subagentHandle ? { subagentHandle } : {}),
			},
			modifiedMs: record.modifiedMs,
			mtimeMs: record.mtimeMs,
		};
	}

	/**
	 * Incrementally refresh only the session files recorded in `#dirtyPaths`
	 * (and probe subagent directories only for dirty parent sessions, plus any
	 * single project folder in `#dirtyDirs`), leaving all untouched entries in
	 * `#knownParsed` without any `readdir` or `stat`.
	 */
	async #refreshDirtyPaths(gen: number): Promise<void> {
		if (this.#dirtyPaths.size === 0 && this.#dirtyDirs.size === 0) return;
		const dirty = [...this.#dirtyPaths];
		this.#dirtyPaths.clear();
		const dirtyDirs = [...this.#dirtyDirs];
		this.#dirtyDirs.clear();

		const root = resolve(this.#sessionsDir);
		const dirtySet = new Set(dirty.map(p => resolve(p)));
		const toRefresh = new Map<string, SessionEntry>();
		const dirtyTopParents = new Set<string>();

		// Reconcile any dirty project directories (e.g. project dir created or removed)
		// without re-statting already-known untouched files inside them.
		if (dirtyDirs.length > 0) {
			await mapConcurrent(dirtyDirs, FS_SCAN_CONCURRENCY, async projectPath => {
				const dirPrefix = `${resolve(projectPath)}${sep}`;
				let dirents: { name: string; isFile: () => boolean }[];
				try {
					dirents = await readdir(projectPath, { withFileTypes: true });
				} catch {
					if (this.#generation !== gen) return;
					// Directory disappeared: drop all entries previously indexed under it.
					for (const knownKey of [...this.#knownEntries.keys()]) {
						if (knownKey.startsWith(dirPrefix)) {
							this.#knownEntries.delete(knownKey);
							this.#knownParsed.delete(knownKey);
							this.#parseCache.delete(knownKey);
							this.#textCache.delete(knownKey);
						}
					}
					return;
				}
				if (this.#generation !== gen) return;
				const liveTopKeys = new Set<string>();
				for (const entry of dirents) {
					if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
					const sessionPath = join(projectPath, entry.name);
					const key = resolve(sessionPath);
					liveTopKeys.add(key);
					if (!this.#knownEntries.has(key)) {
						toRefresh.set(key, { path: sessionPath });
						dirtyTopParents.add(sessionPath);
					}
				}
				// Prune top-level sessions (and their subagents) that vanished from this project dir.
				for (const [knownKey, entry] of [...this.#knownEntries.entries()]) {
					if (!entry.parentFile && knownKey.startsWith(dirPrefix) && !liveTopKeys.has(knownKey)) {
						this.#knownEntries.delete(knownKey);
						this.#knownParsed.delete(knownKey);
						this.#parseCache.delete(knownKey);
						this.#textCache.delete(knownKey);
						const subPrefix = `${knownKey.slice(0, -".jsonl".length)}${sep}`;
						for (const subKey of [...this.#knownEntries.keys()]) {
							if (subKey.startsWith(subPrefix)) {
								this.#knownEntries.delete(subKey);
								this.#knownParsed.delete(subKey);
								this.#parseCache.delete(subKey);
								this.#textCache.delete(subKey);
							}
						}
					}
				}
			});
			if (this.#generation !== gen) return;
		}

		for (const dirtyPath of dirtySet) {
			const rel = relative(root, dirtyPath);
			if (!rel || rel.startsWith("..") || rel === ".") continue;
			const parts = rel.split(sep).filter(Boolean);
			if (parts.length === 2 && parts[1]!.endsWith(".jsonl")) {
				const topSession = join(this.#sessionsDir, parts[0]!, parts[1]!);
				const key = resolve(topSession);
				toRefresh.set(key, { path: topSession });
				dirtyTopParents.add(topSession);
			} else if (parts.length >= 3 && parts[parts.length - 1]!.endsWith(".jsonl")) {
				// Probe only the owning top-level parent's artifact dir so unrelated
				// tool `.jsonl` files never masquerade as subagent transcripts.
				const topSession = join(this.#sessionsDir, parts[0]!, `${parts[1]!}.jsonl`);
				dirtyTopParents.add(topSession);
			}
		}

		// Probe subagent dirs ONLY for dirty top-level sessions.
		if (dirtyTopParents.size > 0) {
			const parentList = [...dirtyTopParents];
			const subLists = await mapConcurrent(parentList, FS_SCAN_CONCURRENCY, parentPath =>
				this.#subagentFiles(parentPath),
			);
			if (this.#generation !== gen) return;
			for (let i = 0; i < parentList.length; i++) {
				const parentPath = parentList[i]!;
				const subs = subLists[i] ?? [];
				const artifactPrefix = `${resolve(parentPath).slice(0, -".jsonl".length)}${sep}`;
				const liveSubKeys = new Set<string>();
				for (const sub of subs) {
					const subKey = resolve(sub.path);
					liveSubKeys.add(subKey);
					// With chokidar (depth: 1), subagent file changes never emit watcher events,
					// so always check discovered subs of a dirty parent (`#parseCache` mtime:size
					// ensures unchanged subagents cost only a single stat).
					if (!this.#nativeWatcher || !this.#knownEntries.has(subKey) || dirtySet.has(subKey)) {
						toRefresh.set(subKey, sub);
					}
					this.#knownEntries.set(subKey, sub);
				}
				// Prune any previously tracked subagents under this parent that vanished.
				for (const knownKey of [...this.#knownEntries.keys()]) {
					if (knownKey.startsWith(artifactPrefix) && !liveSubKeys.has(knownKey)) {
						this.#knownEntries.delete(knownKey);
						this.#knownParsed.delete(knownKey);
						this.#parseCache.delete(knownKey);
						this.#textCache.delete(knownKey);
					}
				}
			}
		}

		if (toRefresh.size === 0) return;
		const refreshList = [...toRefresh.entries()];
		const results = await mapConcurrent(refreshList, FS_SCAN_CONCURRENCY, ([, entry]) => this.#parseEntry(entry));
		if (this.#generation !== gen) return;
		for (let i = 0; i < refreshList.length; i++) {
			const [key, entry] = refreshList[i]!;
			const record = results[i];
			if (record) {
				this.#knownEntries.set(key, entry);
				this.#knownParsed.set(key, record);
			} else {
				this.#knownEntries.delete(key);
				this.#knownParsed.delete(key);
				this.#parseCache.delete(key);
				this.#textCache.delete(key);
			}
		}
	}

	/**
	 * One session file changed, appeared, or vanished: record it in `#dirtyPaths`
	 * and notify. `#parseCache` stays keyed by `mtimeMs:size` so delayed OS
	 * FSEvents replays of an already-parsed unchanged file avoid redundant parses
	 * while any real modification (or removal) updates immediately.
	 */
	#invalidate(targetPath: string): void {
		if (!targetPath.endsWith(".jsonl")) return;
		const key = resolve(targetPath);
		this.#textCache.delete(targetPath);
		this.#textCache.delete(key);
		this.#dirtyPaths.add(key);
		this.#notifyChange();
	}

	async #parseSessionFile(filePath: string): Promise<CachedSessionParse | null> {
		try {
			const fileStat = await stat(filePath);
			const signature = `${fileStat.mtimeMs}:${fileStat.size}`;
			const cached = this.#parseCache.get(filePath, signature);
			if (cached) return cached;

			const parsed = await this.#doParse(filePath, fileStat);
			if (!parsed) return null;
			this.#parseCache.set(filePath, signature, parsed);
			return parsed;
		} catch {
			this.#parseCache.delete(filePath);
			this.#textCache.delete(filePath);
			return null;
		}
	}

	async #doParse(
		filePath: string,
		fileStat: { size: number; mtimeMs: number; birthtimeMs: number },
	): Promise<CachedSessionParse | null> {
		const size = fileStat.size;
		if (size === 0) return null;

		const fh = await open(filePath, "r");
		try {
			// Read enough of the head to parse the title, header, and first user message.
			const headBuf = Buffer.alloc(Math.min(HEAD_BYTES, size));
			await fh.read(headBuf, 0, headBuf.length, 0);
			const titleBuf = headBuf.subarray(0, Math.min(TITLE_SLOT_BYTES, headBuf.length));
			const title = this.#parseTitleSlot(titleBuf);

			// Read header line (second line after the title slot, or first line when no title slot exists)
			const firstNewline = headBuf.indexOf(0x0a);
			interface ParsedSessionHeader {
				type?: string;
				id?: string;
				title?: string;
				timestamp?: string;
				cwd?: string;
				parentSession?: string;
				forkTrigger?: string;
				forkedAt?: string | null;
				branchOf?: string;
				continuationOf?: string;
				kind?: "chat";
			}
			let header: ParsedSessionHeader | null = null;

			const firstLineText = headBuf
				.subarray(0, firstNewline === -1 ? headBuf.length : firstNewline)
				.toString("utf-8")
				.trimEnd();
			if (firstLineText.startsWith("{")) {
				try {
					const firstParsed = JSON.parse(firstLineText) as ParsedSessionHeader;
					if (firstParsed?.type === "session") {
						header = firstParsed;
					}
				} catch {
					// First line may be truncated or non-session; fall through to line 2.
				}
			}

			if (!header && firstNewline === -1 && size > headBuf.length) {
				// Legacy file without title slot whose line-1 session header exceeds HEAD_BYTES.
				const wideBuf = Buffer.alloc(Math.min(MAX_HEADER_BYTES, size));
				await fh.read(wideBuf, 0, wideBuf.length, 0);
				const wideEnd = wideBuf.indexOf(0x0a);
				const wideLine = wideBuf
					.subarray(0, wideEnd === -1 ? wideBuf.length : wideEnd)
					.toString("utf-8")
					.trimEnd();
				if (wideLine.startsWith("{")) {
					try {
						const wideParsed = JSON.parse(wideLine) as ParsedSessionHeader;
						if (wideParsed?.type === "session") header = wideParsed;
					} catch {
						// Non-fatal
					}
				}
			}

			if (!header && firstNewline !== -1) {
				// The header is the second line. It usually fits in the head already read;
				// a longer one (imported sessions carry kilobytes of metadata) is read on
				// until its newline. Cutting it at a fixed 4KB lost the session's folder,
				// and the sidebar filed it under a group with no name.
				let headerEnd = headBuf.indexOf(0x0a, firstNewline + 1);
				let headerBytes = headBuf;
				if (headerEnd === -1 && size > headBuf.length) {
					headerBytes = Buffer.alloc(Math.min(MAX_HEADER_BYTES, size));
					await fh.read(headerBytes, 0, headerBytes.length, 0);
					headerEnd = headerBytes.indexOf(0x0a, firstNewline + 1);
				}
				const headerLine = headerBytes
					.subarray(firstNewline + 1, headerEnd === -1 ? headerBytes.length : headerEnd)
					.toString("utf-8");
				try {
					header = JSON.parse(headerLine);
				} catch {
					// Header parse failure is non-fatal
				}
			}

			// Read tail 32KB for status, model, and latest conversation activity timestamp.
			const headText = headBuf.toString("utf-8");
			const tailStart = Math.max(0, size - TAIL_BYTES);
			let tailText: string;
			if (tailStart === 0 && size <= headBuf.length) {
				tailText = headText;
			} else {
				const tailBuf = Buffer.alloc(size - tailStart);
				await fh.read(tailBuf, 0, tailBuf.length, tailStart);
				tailText = tailBuf.toString("utf-8");
			}
			const tail = this.#parseTail(tailText);
			let status = tail.status;
			let lastActivityMs = tail.lastActivityMs;
			if ((lastActivityMs === null || !tail.hasStatusEntry) && tailStart > 0) {
				const older = await this.#scanOlderTail(fh, size, TAIL_BYTES, !tail.hasStatusEntry);
				if (lastActivityMs === null) lastActivityMs = older.lastActivityMs;
				if (!tail.hasStatusEntry && older.status !== null) {
					status = older.status;
				}
			}
			const model = tail.model ?? this.#parseHeadModel(headText);
			let firstMessage = this.#parseFirstMessage(headText);
			if (!firstMessage && size > headBuf.length) {
				firstMessage = await this.#scanFirstMessage(fh, size, headBuf.length);
			}
			if (!firstMessage) {
				firstMessage = this.#parseSessionInitTask(headText);
			}

			const id = header?.id ?? (basename(filePath, ".jsonl") || "unknown");
			// Mirror Core's session-listing.ts: when no conversation entry carries a
			// timestamp (e.g. an untouched fork or bookkeeping-only tail), fall back
			// to the session header's creation time rather than file mtime so opening
			// or closing the session never bumps it to "now". Guard `birthtimeMs > 0`
			// because Linux filesystems without birthtime report 0.
			const headerTimestampMs = parseTimestampMs(header?.timestamp);
			const birthMs =
				Number.isFinite(fileStat.birthtimeMs) && fileStat.birthtimeMs > 0 ? fileStat.birthtimeMs : null;
			const createdMs = headerTimestampMs ?? birthMs ?? fileStat.mtimeMs;
			const modifiedMs = lastActivityMs ?? createdMs;

			const forkTrigger = parseForkTrigger(header?.forkTrigger);
			const info: SessionInfo = {
				path: filePath,
				id,
				// `||` not `??`: an empty title slot (auto-title never ran) is
				// missing data, so fall back to a persisted `title_change` or header title.
				title: title || tail.title || header?.title || null,
				cwd: header?.cwd ?? "",
				created: new Date(createdMs).toISOString(),
				modified: new Date(modifiedMs).toISOString(),
				messageCount: tail.messageCount,
				size,
				status,
				kind: header?.kind,
				parentSessionPath: header?.parentSession,
				...(forkTrigger ? { forkTrigger } : {}),
				...(header?.forkedAt !== undefined ? { forkedAt: header.forkedAt } : {}),
				...(typeof header?.branchOf === "string" ? { branchOf: header.branchOf } : {}),
				continuationOf: header?.continuationOf,
				...(model ? { model } : {}),
				firstMessage,
			};

			return { info, modifiedMs, mtimeMs: fileStat.mtimeMs };
		} finally {
			await fh.close();
		}
	}

	#parseTitleSlot(buf: Buffer): string | null {
		try {
			const firstLine = buf.toString("utf-8").split("\n", 1)[0]?.trimEnd();
			if (!firstLine) return null;
			const parsed = JSON.parse(firstLine) as { type?: string; title?: string };
			return parsed.type === "title" && parsed.title ? parsed.title : null;
		} catch {
			return null;
		}
	}

	#parseFirstMessage(head: string): string {
		for (const line of head.split("\n")) {
			const extracted = this.#extractUserMessageFromLine(line);
			if (extracted) return extracted;
		}
		return "";
	}

	#extractUserMessageFromLine(line: string): string {
		const trimmed = line.trim();
		if (trimmed.charCodeAt(0) !== 123 || !trimmed.includes('"user"')) return "";
		try {
			const entry = JSON.parse(trimmed) as { type?: string; message?: { role?: string; content?: unknown } };
			if (entry.type !== "message" || entry.message?.role !== "user") return "";
			const content = entry.message.content;
			if (typeof content === "string") return content.slice(0, 200);
			if (Array.isArray(content)) {
				const textPart = (content as Array<{ type?: string; text?: string }>).find(part => part.type === "text");
				if (textPart?.text) return textPart.text.slice(0, 200);
			}
		} catch {
			// Truncated JSON line at chunk boundary.
		}
		return "";
	}

	#parseSessionInitTask(text: string): string {
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.charCodeAt(0) !== 123 || !trimmed.includes('"session_init"')) continue;
			try {
				const entry = JSON.parse(trimmed) as { type?: string; task?: unknown };
				if (entry.type === "session_init" && typeof entry.task === "string" && entry.task.trim()) {
					return entry.task.slice(0, 200);
				}
			} catch {
				// Truncated session_init line.
			}
		}
		return "";
	}

	/**
	 * Progressively widens the head read up to MAX_FIRST_MESSAGE_SCAN_BYTES when
	 * a large leading record (most commonly a subagent's `session_init` carrying
	 * its full system prompt) pushes the first user message past HEAD_BYTES.
	 */
	async #scanFirstMessage(fh: FileHandle, size: number, initialWindow: number): Promise<string> {
		const limit = Math.min(size, MAX_FIRST_MESSAGE_SCAN_BYTES);
		let sessionInitTask = "";
		for (let window = initialWindow * 4; ; window *= 4) {
			const readLen = Math.min(limit, window);
			const buf = Buffer.alloc(readLen);
			await fh.read(buf, 0, readLen, 0);
			const text = buf.toString("utf-8");
			const msg = this.#parseFirstMessage(text);
			if (msg) return msg;
			if (!sessionInitTask) sessionInitTask = this.#parseSessionInitTask(text);
			if (readLen >= limit) return sessionInitTask;
		}
	}

	#parseHeadModel(head: string): string | undefined {
		let model: string | undefined;
		for (const line of head.split("\n")) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line) as Record<string, unknown>;
				const extracted = this.#extractModelFromEntry(entry);
				if (extracted) model = extracted;
			} catch {
				// The final head chunk may contain a partial JSON line.
			}
		}
		return model;
	}

	#extractModelFromEntry(entry: Record<string, unknown>): string | undefined {
		if (entry.type === "model_change" && typeof entry.model === "string" && entry.model.length > 0) {
			return entry.model;
		}
		if (entry.type === "message") {
			const msg = entry.message as { role?: string; provider?: string; model?: string } | undefined;
			if (msg?.role === "assistant" && typeof msg.model === "string" && msg.model.length > 0) {
				return typeof msg.provider === "string" && msg.provider.length > 0
					? `${msg.provider}/${msg.model}`
					: msg.model;
			}
		}
		return undefined;
	}

	#statusFromEntry(entry: Record<string, unknown>): SessionStatus {
		const lastType = entry.type;
		if (lastType === "agent_end" || lastType === "turn_end") {
			return "complete";
		}
		if (lastType === "error") {
			return "error";
		}
		if (lastType === "aborted") {
			return "aborted";
		}
		if (lastType === "interrupted") {
			return "interrupted";
		}
		if (lastType === "message_start" || lastType === "tool_execution_start") {
			return "pending";
		}
		if (lastType === "message") {
			const message = entry.message as
				| { role?: string; stopReason?: string; content?: Array<{ type?: string }> }
				| undefined;
			if (message?.role === "assistant") {
				if (message.stopReason === "error") return "error";
				if (message.stopReason === "aborted") return "aborted";
				if (message.stopReason === "length") return "interrupted";
				if (Array.isArray(message.content) && message.content.some(block => block?.type === "toolCall")) {
					return "interrupted";
				}
				return "complete";
			}
			if (message?.role === "toolResult") return "interrupted";
			return "pending";
		}
		return "unknown";
	}

	#parseTail(tail: string): TailParseResult {
		const lines = tail.split("\n").filter(line => line.trim().length > 0);
		let messageCount = 0;
		let lastEntry: Record<string, unknown> | null = null;
		let model: string | undefined;
		let title: string | undefined;
		let lastActivityMs: number | null = null;

		for (const line of lines) {
			try {
				const entry = JSON.parse(line) as Record<string, unknown>;
				// Only real messages / lifecycle markers determine status; ignore
				// bookkeeping entries (`custom`, `label`, `model_change`, `title_change`,
				// `compaction`, `eval-state-context` snapshots) so opening, renaming,
				// or branching a completed session never clobbers its status.
				if (isStatusBearingEntry(entry)) {
					lastEntry = entry;
				}
				if (entry.type === "title_change" && typeof entry.title === "string" && entry.title.trim()) {
					title = entry.title.trim();
				}
				if (entry.type === "message") {
					messageCount++;
				}
				if (movesConversation(entry)) {
					const ts = extractEntryTimestampMs(entry);
					if (ts !== null) lastActivityMs = ts;
				}
				const extractedModel = this.#extractModelFromEntry(entry);
				if (extractedModel) model = extractedModel;
			} catch {
				// Tail reads can begin or end in the middle of a JSON line.
			}
		}

		const status: SessionStatus = lastEntry ? this.#statusFromEntry(lastEntry) : "unknown";
		return { status, hasStatusEntry: lastEntry !== null, messageCount, model, title, lastActivityMs };
	}

	/**
	 * Scans backward from `size - initialWindow` in bounded chunks up to a hard
	 * `MAX_OLDER_TAIL_SCAN_BYTES` ceiling to locate the latest conversation-moving
	 * timestamp (and optionally status when the initial 32KB tail held only
	 * bookkeeping or an oversized toolResult entry). Never re-reads already-scanned
	 * tail bytes and skips oversized single lines without allocating huge buffers.
	 */
	async #scanOlderTail(
		fh: FileHandle,
		size: number,
		initialWindow: number,
		needStatus: boolean,
	): Promise<{ lastActivityMs: number | null; status: SessionStatus | null }> {
		const minOffset = Math.max(0, size - MAX_OLDER_TAIL_SCAN_BYTES);
		let lastActivityMs: number | null = null;
		let status: SessionStatus | null = null;

		// Seed carrySuffix with the raw partial leading bytes of the initial tail window
		// (kept as a Buffer so multi-byte UTF-8 characters straddling chunk boundaries
		// are concatenated before decoding and never corrupt into U+FFFD).
		let cursor = Math.max(0, size - initialWindow);
		let carrySuffix: Buffer = Buffer.alloc(0);
		let carryOversized = false;
		if (cursor > 0 && initialWindow > 0) {
			const seedLen = Math.min(initialWindow, size - cursor);
			const seedBuf = Buffer.alloc(seedLen);
			const { bytesRead } = await fh.read(seedBuf, 0, seedLen, cursor);
			const firstNl = seedBuf.subarray(0, bytesRead).indexOf(0x0a);
			const leadingLen = firstNl === -1 ? bytesRead : firstNl;
			if (leadingLen > MAX_TAIL_LINE_PARSE_CHARS) {
				carryOversized = true;
			} else if (leadingLen > 0) {
				carrySuffix = Buffer.from(seedBuf.subarray(0, leadingLen));
			}
		}

		let stepBytes = Math.min(OLDER_TAIL_CHUNK_BYTES, initialWindow * 4);
		while (cursor > minOffset) {
			const readStart = Math.max(minOffset, cursor - stepBytes);
			const readLen = cursor - readStart;
			const buf = Buffer.alloc(readLen);
			const { bytesRead } = await fh.read(buf, 0, readLen, readStart);
			cursor = readStart;
			stepBytes = OLDER_TAIL_CHUNK_BYTES;
			if (bytesRead === 0) break;

			const slice = buf.subarray(0, bytesRead);
			const firstNl = slice.indexOf(0x0a);
			const lastNl = slice.lastIndexOf(0x0a);

			// If this entire chunk contains zero newlines, accumulate raw bytes only while
			// under the line-size cap; otherwise mark oversized and skip without allocating strings.
			if (firstNl === -1) {
				if (!carryOversized && bytesRead + carrySuffix.length <= MAX_TAIL_LINE_PARSE_CHARS) {
					if (readStart === 0) {
						const combined = carrySuffix.length > 0 ? Buffer.concat([slice, carrySuffix]) : slice;
						const singleLine = combined.toString("utf-8").trim();
						if (singleLine.charCodeAt(0) === 123) {
							try {
								const entry = JSON.parse(singleLine) as Record<string, unknown>;
								if (needStatus && status === null && isStatusBearingEntry(entry)) {
									status = this.#statusFromEntry(entry);
								}
								if (lastActivityMs === null && movesConversation(entry)) {
									lastActivityMs = extractEntryTimestampMs(entry);
								}
							} catch {
								// Ignore malformed/partial line.
							}
						}
						carrySuffix = Buffer.alloc(0);
					} else {
						carrySuffix = carrySuffix.length > 0 ? Buffer.concat([slice, carrySuffix]) : Buffer.from(slice);
					}
				} else {
					carrySuffix = Buffer.alloc(0);
					carryOversized = true;
				}
				if (cursor <= minOffset) break;
				continue;
			}

			// Assemble complete lines in `(firstNl, bytesRead) + carrySuffix` (or `[0, bytesRead)` at BOF).
			const tailPartBytes = bytesRead - (lastNl + 1);
			let joinedTailLine = "";
			if (!carryOversized && tailPartBytes + carrySuffix.length <= MAX_TAIL_LINE_PARSE_CHARS) {
				const tailPart = slice.subarray(lastNl + 1, bytesRead);
				const combined =
					carrySuffix.length > 0
						? tailPart.length > 0
							? Buffer.concat([tailPart, carrySuffix])
							: carrySuffix
						: tailPart;
				joinedTailLine = combined.toString("utf-8");
			}

			const bodyStart = readStart === 0 ? 0 : firstNl + 1;
			const middleText = lastNl > bodyStart ? slice.toString("utf-8", bodyStart, lastNl) : "";

			// Update raw byte carry for the next older chunk from `[0, firstNl)`.
			if (readStart > 0) {
				if (firstNl > MAX_TAIL_LINE_PARSE_CHARS) {
					carrySuffix = Buffer.alloc(0);
					carryOversized = true;
				} else {
					carrySuffix = firstNl > 0 ? Buffer.from(slice.subarray(0, firstNl)) : Buffer.alloc(0);
					carryOversized = false;
				}
			} else {
				carrySuffix = Buffer.alloc(0);
				carryOversized = false;
			}

			let reachedHeader = false;
			const inspectLine = (rawLine: string): boolean => {
				if (!rawLine || rawLine.length > MAX_TAIL_LINE_PARSE_CHARS) return false;
				const line = rawLine.trim();
				if (line.charCodeAt(0) !== 123) return false;
				let entry: Record<string, unknown>;
				try {
					entry = JSON.parse(line) as Record<string, unknown>;
				} catch {
					return false;
				}
				if (entry.type === "session") {
					reachedHeader = true;
				}
				if (needStatus && status === null && isStatusBearingEntry(entry)) {
					status = this.#statusFromEntry(entry);
				}
				if (lastActivityMs === null && movesConversation(entry)) {
					lastActivityMs = extractEntryTimestampMs(entry);
				}
				return lastActivityMs !== null && (!needStatus || status !== null);
			};

			if (joinedTailLine && inspectLine(joinedTailLine)) {
				return { lastActivityMs, status };
			}
			if (!reachedHeader && middleText) {
				const lines = middleText.split("\n");
				for (let i = lines.length - 1; i >= 0 && !reachedHeader; i--) {
					if (inspectLine(lines[i]!)) {
						return { lastActivityMs, status };
					}
				}
			}
			if (reachedHeader || cursor <= minOffset) {
				return { lastActivityMs, status };
			}
		}
		return { lastActivityMs, status };
	}

	#notifyChange(): void {
		if (this.#notifyTimer) clearTimeout(this.#notifyTimer);
		this.#notifyTimer = setTimeout(() => {
			this.#notifyTimer = null;
			this.onChange?.();
		}, 200);
		this.#notifyTimer.unref?.();
	}
}

/** Extract clean human-readable text from a single session JSONL entry line. */
function extractEntryText(line: string): string | null {
	let row: Record<string, unknown>;
	try {
		row = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return null;
	}
	const type = row.type;
	if (type === "message") {
		const message = row.message as Record<string, unknown> | undefined;
		if (!message) return null;
		return extractContentBlocks(message.content);
	}
	if (type === "custom_message") {
		return extractContentBlocks(row.content);
	}
	if (type === "compaction" || type === "branch_summary") {
		return typeof row.summary === "string" && row.summary.trim() ? row.summary : null;
	}
	if (type === "title" || type === "title_change") {
		return typeof row.title === "string" && row.title.trim() ? row.title : null;
	}
	if (type === "session_init") {
		return typeof row.task === "string" && row.task.trim() ? row.task : null;
	}
	return null;
}

function extractContentBlocks(content: unknown): string | null {
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed || null;
	}
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const part of content) {
			if (typeof part !== "object" || part === null) continue;
			const block = part as Record<string, unknown>;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				parts.push(block.text);
			} else if (
				block.type === "thinking" &&
				block.narration === true &&
				typeof block.thinking === "string" &&
				block.thinking.trim()
			) {
				parts.push(block.thinking);
			} else if (block.type === "toolCall" && typeof block.name === "string") {
				const args =
					block.arguments && typeof block.arguments === "object"
						? Object.values(block.arguments as Record<string, unknown>)
								.filter((val): val is string => typeof val === "string" && val.trim().length > 0)
								.join(" ")
						: "";
				parts.push(args ? `${block.name}: ${args}` : block.name);
			}
		}
		const joined = parts.join("\n").trim();
		return joined || null;
	}
	return null;
}
