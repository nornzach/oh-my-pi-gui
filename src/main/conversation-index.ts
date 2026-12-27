/**
 * Search over what was said in agent sessions — the user's messages and the
 * assistant's replies, never tool output — answered per message, so a hit
 * opens the session at that message.
 *
 * Architecture:
 * - Derived SQLite FTS5 (trigram) + B-tree metadata (`entry_meta`) cache stored
 *   in the app's userData folder and safe to rebuild whenever `SCHEMA_VERSION` bumps.
 * - Heavy indexing (`refresh`) and async queries (`searchFresh`, `searchAsync`,
 *   `snippetsForPathsAsync`) run off the Electron main event loop inside a
 *   self-contained `node:worker_threads` Worker (with a clean in-process fallback
 *   when worker threads cannot be spawned or `:memory:` is used).
 * - Indexing commits FTS5 rows in small bounded batches and yields between chunks
 *   and files so searches interleave cleanly without stalling.
 * - 1–2 character queries use the indexed `entry_meta(ts DESC)` B-tree with strict
 *   row and wall-time budgets instead of full-table FTS5 `LIKE` scans.
 * - Regex searches reject catastrophic-backtracking (ReDoS) nested-quantifier
 *   patterns up front and enforce a hard worker-termination watchdog timeout.
 */
import { rmSync } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { setImmediate as nextTick, setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import type {
	ConversationHit,
	ConversationSearchQueryOptions,
	ConversationSearchResponse,
	ConversationSearchResult,
	SessionKind,
} from "../shared/ipc-types";

/** Maximum regex query length accepted by ConversationIndex.search. */
export const MAX_REGEX_LENGTH = 500;
/** Snippet match delimiters; the renderer turns them into <mark>. */
export const MARK_OPEN = "\u0001";
export const MARK_CLOSE = "\u0002";

/** How long `searchFresh` waits for an active refresh pass before answering with current index state. */
const FRESH_WAIT_MS = 400;
/** Reuse the previous refresh pass when younger than this window. */
const FRESH_MAX_AGE_MS = 2000;
/** Hard watchdog timeout for worker-executed normal searches; terminates runaway worker threads. */
const WORKER_SEARCH_TIMEOUT_MS = 10_000;
/** Tighter watchdog timeout for regex searches so backtracking patterns cannot stall the worker. */
const WORKER_REGEX_TIMEOUT_MS = 4_000;
/** Extra queue headroom granted when a background `refresh` is ahead of a search on the same Worker. */
const WORKER_REFRESH_HEADROOM_MS = 15_000;

export interface ConversationSearchOptions extends ConversationSearchQueryOptions {
	cwd?: string | null;
}

interface SessionHead {
	sessionId: string | null;
	cwd: string | null;
	title: string | null;
	kind: SessionKind | null;
	createdMs: number | null;
}

interface ParsedMessage {
	entryId: string;
	role: "user" | "assistant";
	body: string;
	timestamp: number;
}

interface CoreDeps {
	DatabaseSync: typeof DatabaseSync;
	open: typeof open;
	readdir: typeof readdir;
	stat: typeof stat;
	join: typeof join;
	StringDecoder: typeof StringDecoder;
	nextTick: typeof nextTick;
}

interface CoreStore {
	close(): void;
	indexedCount(): number;
	refresh(onProgress?: (progress: { done: number; total: number }, indexed: number) => void): Promise<number>;
	search(
		query: string,
		options: ConversationSearchOptions,
		indexing: { done: number; total: number } | null,
	): ConversationSearchResponse;
	snippetsForPaths(query: string, paths: readonly string[]): Array<[string, string]>;
}

interface CoreEngine {
	parseMessageLine(line: string): ParsedMessage | null;
	parseSessionHead(head: string): SessionHead;
	searchTerms(query: string, caseSensitive?: boolean): string[];
	buildSnippet(body: string, terms: readonly string[], caseSensitive?: boolean): string;
	buildRegexSnippet(body: string, regex: RegExp): string;
	validateSafeRegex(pattern: string): string | null;
	openStore(dbPath: string, sessionsDir: string): CoreStore;
}

/**
 * Self-contained indexing and search core.
 * IMPORTANT: Do NOT reference any outer module bindings inside this function —
 * its `.toString()` is evaluated directly inside the `node:worker_threads` Worker
 * so both Vitest and single-file bundled Electron builds (`out/main/index.js`) work
 * with zero external files or unbundled dependencies.
 */
function createConversationIndexCore(deps: CoreDeps): CoreEngine {
	const SCHEMA_VERSION = "3";
	const TAIL_CHECK_BYTES = 64;
	const CHUNK_BYTES = 2 * 1024 * 1024;
	const HEAD_BYTES = 8 * 1024;
	const MAX_BODY_CHARS = 20_000;
	const MAX_ROWS = 400;
	const HITS_PER_SESSION = 3;
	const MAX_SESSIONS = 60;
	const SNIPPET_CONTEXT = 60;
	const SCAN_TIME_BUDGET_MS = 600;
	const SHORT_QUERY_TIME_BUDGET_MS = 180;
	const SHORT_QUERY_MAX_SCANNED_ROWS = 5_000;
	const REGEX_MAX_LEN = 500;
	const MAX_PER_SESSION_HITS = HITS_PER_SESSION + 99;
	const MAX_SNIPPET_PATHS = 60;
	const SNIPPET_TIME_BUDGET_MS = 120;
	const FTS_BATCH_ROWS = 120;
	const SCAN_STAT_CONCURRENCY = 24;
	const OPEN_MARK = "\u0001";
	const CLOSE_MARK = "\u0002";

	function parseMessageLine(line: string): ParsedMessage | null {
		if (!line.includes('"type":"message"')) return null;
		if (!line.includes('"role":"user"') && !line.includes('"role":"assistant"')) return null;
		let row: { type?: unknown; id?: unknown; timestamp?: unknown; message?: Record<string, unknown> };
		try {
			row = JSON.parse(line);
		} catch {
			return null;
		}
		const message = row.message;
		if (row.type !== "message" || typeof row.id !== "string" || !message) return null;
		const role = message.role;
		if (role !== "user" && role !== "assistant") return null;
		let body: string;
		if (typeof message.content === "string") body = message.content;
		else if (Array.isArray(message.content)) {
			body = message.content
				.flatMap(part => {
					if (part?.type === "text" && typeof part.text === "string") return [part.text];
					if (part?.type === "thinking" && part.narration === true && typeof part.thinking === "string") {
						return [part.thinking];
					}
					return [];
				})
				.join("\n");
		} else return null;
		body = body.trim();
		if (!body) return null;
		const stamp =
			typeof message.timestamp === "number"
				? message.timestamp
				: typeof row.timestamp === "string"
					? Date.parse(row.timestamp) || 0
					: 0;
		return { entryId: row.id, role, body: body.slice(0, MAX_BODY_CHARS), timestamp: stamp };
	}

	function parseSessionHead(head: string): SessionHead {
		const result: SessionHead = { sessionId: null, cwd: null, title: null, kind: null, createdMs: null };
		for (const line of head.split("\n").slice(0, 3)) {
			let row: Record<string, unknown>;
			try {
				row = JSON.parse(line);
			} catch {
				continue;
			}
			if (row.type === "title" && typeof row.title === "string" && row.title.trim()) result.title = row.title.trim();
			if (row.type === "session") {
				if (typeof row.id === "string") result.sessionId = row.id;
				if (typeof row.cwd === "string") result.cwd = row.cwd;
				if (row.kind === "chat") result.kind = "chat";
				if (typeof row.timestamp === "string") {
					const parsedTs = Date.parse(row.timestamp);
					if (Number.isFinite(parsedTs)) result.createdMs = parsedTs;
				}
				break;
			}
		}
		return result;
	}

	function searchTerms(query: string, caseSensitive = false): string[] {
		const source = caseSensitive ? query : query.toLowerCase();
		return [...new Set(source.split(/\s+/).filter(Boolean))].slice(0, 8);
	}

	function nextCodePointIndex(str: string, index: number): number {
		const codePoint = str.codePointAt(index);
		return index + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1);
	}

	function snapWindowStart(str: string, index: number): number {
		if (index <= 0 || index >= str.length) return index;
		const code = str.charCodeAt(index);
		return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
	}

	function snapWindowEnd(str: string, index: number): number {
		if (index <= 0 || index >= str.length) return index;
		const code = str.charCodeAt(index);
		return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
	}

	function escapeRegex(value: string): string {
		return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}

	function buildSnippet(body: string, terms: readonly string[], caseSensitive = false): string {
		const flat = body.replace(/\s+/g, " ").trim();
		const nonEmptyTerms = [...terms].filter(Boolean);
		const foldLengthSafe = caseSensitive || flat.toLowerCase().length === flat.length;

		let first = -1;
		if (foldLengthSafe) {
			const haystack = caseSensitive ? flat : flat.toLowerCase();
			const normalizedTerms = caseSensitive ? nonEmptyTerms : nonEmptyTerms.map(term => term.toLowerCase());
			for (const term of normalizedTerms) {
				const at = haystack.indexOf(term);
				if (at !== -1 && (first === -1 || at < first)) first = at;
			}
		} else {
			for (const term of nonEmptyTerms) {
				const match = new RegExp(escapeRegex(term), "i").exec(flat);
				if (match && (first === -1 || match.index < first)) first = match.index;
			}
		}

		const start = snapWindowStart(flat, first <= SNIPPET_CONTEXT ? 0 : first - SNIPPET_CONTEXT);
		const end = snapWindowEnd(flat, Math.min(flat.length, Math.max(first, 0) + SNIPPET_CONTEXT * 2 + 40));
		const win = flat.slice(start, end);
		const marks: Array<[number, number]> = [];
		const sortedTerms = [...nonEmptyTerms].sort((a, b) => b.length - a.length);

		if (caseSensitive || win.toLowerCase().length === win.length) {
			const windowHaystack = caseSensitive ? win : win.toLowerCase();
			const normalized = caseSensitive ? sortedTerms : sortedTerms.map(term => term.toLowerCase());
			for (const term of normalized) {
				let from = 0;
				for (;;) {
					const at = windowHaystack.indexOf(term, from);
					if (at === -1) break;
					const stop = at + term.length;
					const overlaps = marks.some(([a, b]) => at < b && stop > a);
					if (!overlaps) marks.push([at, stop]);
					from = overlaps ? at + 1 : stop;
				}
			}
		} else {
			for (const term of sortedTerms) {
				const re = new RegExp(escapeRegex(term), "gi");
				for (;;) {
					const match = re.exec(win);
					if (!match) break;
					const len = match[0].length;
					if (len === 0) {
						if (re.lastIndex >= win.length) break;
						re.lastIndex = nextCodePointIndex(win, re.lastIndex);
						continue;
					}
					const at = match.index;
					const stop = at + len;
					if (!marks.some(([a, b]) => at < b && stop > a)) marks.push([at, stop]);
				}
			}
		}

		marks.sort((a, b) => a[0] - b[0]);
		let out = "";
		let cursor = 0;
		for (const [a, b] of marks) {
			out += win.slice(cursor, a) + OPEN_MARK + win.slice(a, b) + CLOSE_MARK;
			cursor = b;
		}
		out += win.slice(cursor);
		return `${start > 0 ? "…" : ""}${out}${end < flat.length ? "…" : ""}`;
	}

	/**
	 * Static ReDoS safety check:
	 * - Rejects patterns exceeding `REGEX_MAX_LEN`.
	 * - Rejects nested repetition quantifiers (`(a+)+`, `([a-z]*)*`, `(.*a){10}`, `((a+))+`).
	 * - Rejects overlapping/prefix or empty alternation branches inside repeated groups (`(a|aa)+`, `(a|)+`).
	 * - Rejects backreferences combined with unbounded repetition or excessive chained `.*` wildcards.
	 * Returns `null` when safe, or a descriptive `regexError` message when rejected.
	 */
	function validateSafeRegex(pattern: string): string | null {
		if (pattern.length > REGEX_MAX_LEN) {
			return `Pattern exceeds maximum length of ${REGEX_MAX_LEN} characters`;
		}
		interface GroupFrame {
			hasInnerRepeat: boolean;
			branches: string[];
			currentBranch: string;
			hasWildcardBranch: boolean;
		}
		const stack: GroupFrame[] = [];
		let closedGroup: GroupFrame | null = null;
		let hasBackreference = false;
		let totalRepeats = 0;
		let unboundedWildcards = 0;
		let prevWasWildcardAtom = false;

		const hasAmbiguousBranches = (group: GroupFrame): boolean => {
			if (group.branches.length < 2) return false;
			if (group.hasWildcardBranch) return true;
			const normalized = group.branches.map(b => b.trim());
			for (let i = 0; i < normalized.length; i++) {
				const a = normalized[i]!;
				if (a.length === 0) return true;
				for (let j = i + 1; j < normalized.length; j++) {
					const b = normalized[j]!;
					if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
				}
			}
			return false;
		};

		const parseBraceRepeat = (start: number): { max: number; endIdx: number } | null => {
			let idx = start + 1;
			let minStr = "";
			while (idx < pattern.length && pattern.charCodeAt(idx) >= 48 && pattern.charCodeAt(idx) <= 57) {
				minStr += pattern[idx]!;
				idx++;
			}
			if (!minStr) return null;
			if (pattern[idx] === "}") {
				return { max: Number(minStr), endIdx: idx };
			}
			if (pattern[idx] !== ",") return null;
			idx++;
			let maxStr = "";
			while (idx < pattern.length && pattern.charCodeAt(idx) >= 48 && pattern.charCodeAt(idx) <= 57) {
				maxStr += pattern[idx]!;
				idx++;
			}
			if (pattern[idx] !== "}") return null;
			return { max: maxStr ? Number(maxStr) : Number.POSITIVE_INFINITY, endIdx: idx };
		};

		let i = 0;
		while (i < pattern.length) {
			const ch = pattern[i]!;
			if (ch === "\\") {
				closedGroup = null;
				const next = pattern[i + 1];
				if (next === undefined) break;
				if ((next >= "1" && next <= "9") || (next === "k" && pattern[i + 2] === "<")) {
					hasBackreference = true;
				}
				// Broad classes like \s, \w, \S, \W, \d, \D count as wildcard-like for branch overlap checks.
				prevWasWildcardAtom = next === "s" || next === "S" || next === "w" || next === "W";
				const top = stack[stack.length - 1];
				if (top) {
					top.currentBranch += `\\${next}`;
					if (prevWasWildcardAtom) top.hasWildcardBranch = true;
				}
				i += 2;
				continue;
			}

			if (ch === "[") {
				closedGroup = null;
				let j = i + 1;
				if (pattern[j] === "^") j++;
				if (pattern[j] === "]") j++;
				while (j < pattern.length && pattern[j] !== "]") {
					if (pattern[j] === "\\") j += 2;
					else j += 1;
				}
				const rawClass = pattern.slice(i, Math.min(pattern.length, j + 1));
				prevWasWildcardAtom = rawClass.includes("\\s\\S") || rawClass.startsWith("[^");
				const top = stack[stack.length - 1];
				if (top) top.currentBranch += rawClass;
				i = j + 1;
				continue;
			}

			if (ch === "(") {
				closedGroup = null;
				prevWasWildcardAtom = false;
				let j = i + 1;
				if (pattern[j] === "?") {
					if (pattern[j + 1] === ":" || pattern[j + 1] === "=" || pattern[j + 1] === "!") {
						j += 2;
					} else if (pattern[j + 1] === "<" && (pattern[j + 2] === "=" || pattern[j + 2] === "!")) {
						j += 3;
					} else if (pattern[j + 1] === "<") {
						const closeAngle = pattern.indexOf(">", j + 2);
						if (closeAngle !== -1) j = closeAngle + 1;
					}
				}
				stack.push({
					hasInnerRepeat: false,
					branches: [],
					currentBranch: "",
					hasWildcardBranch: false,
				});
				i = j;
				continue;
			}

			if (ch === "|") {
				closedGroup = null;
				prevWasWildcardAtom = false;
				const top = stack[stack.length - 1];
				if (top) {
					top.branches.push(top.currentBranch);
					top.currentBranch = "";
				}
				i += 1;
				continue;
			}

			if (ch === ")") {
				prevWasWildcardAtom = false;
				const group = stack.pop() ?? null;
				if (group) {
					group.branches.push(group.currentBranch);
					const parent = stack[stack.length - 1];
					if (parent) {
						if (group.hasInnerRepeat) parent.hasInnerRepeat = true;
						parent.currentBranch += `(${group.branches.join("|")})`;
					}
				}
				closedGroup = group;
				i += 1;
				continue;
			}

			let repeatMax: number | null = null;
			let nextIdx = i + 1;
			if (ch === "+" || ch === "*") {
				repeatMax = Number.POSITIVE_INFINITY;
			} else if (ch === "?") {
				repeatMax = 1;
			} else if (ch === "{") {
				const parsed = parseBraceRepeat(i);
				if (parsed) {
					repeatMax = parsed.max;
					nextIdx = parsed.endIdx + 1;
				}
			}

			if (repeatMax !== null) {
				// Consume optional lazy modifier `?`.
				if (pattern[nextIdx] === "?") nextIdx += 1;
				if (repeatMax > 1) {
					totalRepeats += 1;
					if (prevWasWildcardAtom && !Number.isFinite(repeatMax)) {
						unboundedWildcards += 1;
					}
					const top = stack[stack.length - 1];
					if (top) top.hasInnerRepeat = true;
				}
				if (closedGroup && repeatMax > 2) {
					if (closedGroup.hasInnerRepeat) {
						return "Pattern rejected: nested quantifiers risk catastrophic backtracking";
					}
					if (hasAmbiguousBranches(closedGroup)) {
						return "Pattern rejected: overlapping alternation inside repeated group risks catastrophic backtracking";
					}
				}
				closedGroup = null;
				prevWasWildcardAtom = false;
				i = nextIdx;
				continue;
			}

			closedGroup = null;
			prevWasWildcardAtom = ch === ".";
			const top = stack[stack.length - 1];
			if (top) {
				top.currentBranch += ch;
				if (ch === ".") top.hasWildcardBranch = true;
			}
			i += 1;
		}

		if (hasBackreference && totalRepeats > 1) {
			return "Pattern rejected: backreferences combined with repetition risk catastrophic backtracking";
		}
		if (unboundedWildcards > 5) {
			return "Pattern rejected: too many chained unbounded wildcards risk quadratic/exponential backtracking";
		}
		return null;
	}

	function hasRegexMatch(body: string, regex: RegExp, deadline?: number): boolean {
		regex.lastIndex = 0;
		let steps = 0;
		for (;;) {
			const match = regex.exec(body);
			if (!match) return false;
			if (match[0].length > 0) return true;
			if (regex.lastIndex >= body.length) return false;
			regex.lastIndex = nextCodePointIndex(body, regex.lastIndex);
			steps++;
			if (deadline !== undefined && (steps & 255) === 0 && performance.now() >= deadline) return false;
		}
	}

	function buildRegexSnippet(body: string, regex: RegExp): string {
		regex.lastIndex = 0;
		const isGlobal = regex.global || regex.sticky;
		let firstStart = -1;
		const spans: Array<[number, number]> = [];
		let winStart = 0;
		let winEnd = body.length;

		for (;;) {
			const match = regex.exec(body);
			if (!match) break;
			const len = match[0].length;
			if (len === 0) {
				if (!isGlobal || regex.lastIndex >= body.length) break;
				regex.lastIndex = nextCodePointIndex(body, regex.lastIndex);
				continue;
			}
			const a = match.index;
			const b = a + len;
			if (firstStart === -1) {
				firstStart = a;
				winStart = snapWindowStart(body, firstStart <= SNIPPET_CONTEXT ? 0 : firstStart - SNIPPET_CONTEXT);
				winEnd = snapWindowEnd(body, Math.min(body.length, firstStart + SNIPPET_CONTEXT * 2 + 40));
			}
			if (a >= winEnd) break;
			if (b > winStart) {
				spans.push([Math.max(a, winStart), Math.min(b, winEnd)]);
			}
			if (!isGlobal) break;
		}

		if (firstStart === -1) {
			const flat = body.replace(/\s+/g, " ").trim();
			const end = snapWindowEnd(flat, Math.min(flat.length, SNIPPET_CONTEXT * 2 + 40));
			return `${flat.slice(0, end)}${end < flat.length ? "…" : ""}`;
		}

		let out = "";
		let cursor = winStart;
		for (const [a, b] of spans) {
			if (a < cursor) continue;
			out += body.slice(cursor, a).replace(/\s+/g, " ");
			out += OPEN_MARK + body.slice(a, b).replace(/\s+/g, " ") + CLOSE_MARK;
			cursor = b;
		}
		out += body.slice(cursor, winEnd).replace(/\s+/g, " ");
		const trimmed = out.trim();
		const prefix = winStart > 0 && body.slice(0, winStart).trim().length > 0 ? "…" : "";
		const suffix = winEnd < body.length && body.slice(winEnd).trim().length > 0 ? "…" : "";
		return `${prefix}${trimmed}${suffix}`;
	}

	function phrase(term: string): string {
		return `"${term.replaceAll('"', '""')}"`;
	}

	function likePattern(term: string): string {
		return `%${term.replace(/[\\%_]/g, char => `\\${char}`)}%`;
	}

	async function tailAt(handle: FileHandle, offset: number): Promise<string> {
		const start = Math.max(0, offset - TAIL_CHECK_BYTES);
		const buffer = Buffer.alloc(offset - start);
		if (buffer.length > 0) await handle.read(buffer, 0, buffer.length, start);
		return buffer.toString("hex");
	}

	async function mapConcurrent<T, R>(
		items: readonly T[],
		concurrency: number,
		worker: (item: T, index: number) => Promise<R>,
	): Promise<R[]> {
		if (items.length === 0) return [];
		const results = new Array<R>(items.length);
		let cursor = 0;
		const lanes = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
			while (cursor < items.length) {
				const idx = cursor++;
				results[idx] = await worker(items[idx]!, idx);
			}
		});
		await Promise.all(lanes);
		return results;
	}

	function openStore(dbPath: string, sessionsDir: string): CoreStore {
		const db = new deps.DatabaseSync(dbPath);
		db.exec("PRAGMA busy_timeout = 5000;");
		db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
		db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		const version = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined;
		if (version?.value !== SCHEMA_VERSION) {
			db.exec("DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS entry_meta; DROP TABLE IF EXISTS entries;");
			db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)").run(SCHEMA_VERSION);
		}
		db.exec(`
CREATE TABLE IF NOT EXISTS files (
	path TEXT PRIMARY KEY,
	signature TEXT NOT NULL,
	indexed_bytes INTEGER NOT NULL,
	tail TEXT NOT NULL,
	session_id TEXT,
	cwd TEXT,
	title TEXT,
	kind TEXT,
	modified INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_modified_idx ON files (modified DESC);
CREATE INDEX IF NOT EXISTS files_cwd_modified_idx ON files (cwd, modified DESC);
CREATE TABLE IF NOT EXISTS entry_meta (
	rowid INTEGER PRIMARY KEY,
	path TEXT NOT NULL,
	entry_id TEXT NOT NULL,
	role TEXT NOT NULL,
	ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS entry_meta_ts_idx ON entry_meta (ts DESC);
CREATE INDEX IF NOT EXISTS entry_meta_path_ts_idx ON entry_meta (path, ts DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS entries USING fts5(
	body,
	path UNINDEXED,
	entry_id UNINDEXED,
	role UNINDEXED,
	ts UNINDEXED,
	tokenize = 'trigram'
);`);

		let closed = false;

		const countIndexed = (): number => {
			if (closed) return 0;
			return Number((db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n);
		};

		const deleteFileEntries = (filePath: string): void => {
			db.prepare("DELETE FROM entries WHERE rowid IN (SELECT rowid FROM entry_meta WHERE path = ?)").run(filePath);
			db.prepare("DELETE FROM entry_meta WHERE path = ?").run(filePath);
		};

		const scanSessionFiles = async (): Promise<Map<string, { signature: string; size: number; mtimeMs: number }>> => {
			const found = new Map<string, { signature: string; size: number; mtimeMs: number }>();
			let projects: string[];
			try {
				projects = (await deps.readdir(sessionsDir, { withFileTypes: true }))
					.filter(entry => entry.isDirectory())
					.map(entry => deps.join(sessionsDir, entry.name));
			} catch {
				return found;
			}
			const candidatePaths: string[] = [];
			for (const project of projects) {
				try {
					const names = (await deps.readdir(project)).filter(name => name.endsWith(".jsonl"));
					for (const name of names) candidatePaths.push(deps.join(project, name));
				} catch {
					// Directory disappeared during scan.
				}
			}
			const stats = await mapConcurrent(candidatePaths, SCAN_STAT_CONCURRENCY, async filePath => {
				try {
					const info = await deps.stat(filePath);
					return { filePath, info };
				} catch {
					return null;
				}
			});
			for (const item of stats) {
				if (!item) continue;
				found.set(item.filePath, {
					signature: `${item.info.mtimeMs}:${item.info.size}`,
					size: item.info.size,
					mtimeMs: item.info.mtimeMs,
				});
			}
			return found;
		};

		interface FileRow {
			path: string;
			signature: string;
			indexed_bytes: number;
			tail: string;
			modified: number;
		}

		const indexFile = async (
			filePath: string,
			info: { signature: string; size: number; mtimeMs: number },
			previous: FileRow | undefined,
		): Promise<void> => {
			let handle: FileHandle;
			try {
				handle = await deps.open(filePath, "r");
			} catch {
				return;
			}
			try {
				const headBuffer = Buffer.alloc(Math.min(HEAD_BYTES, info.size));
				await handle.read(headBuffer, 0, headBuffer.length, 0);
				const head = parseSessionHead(headBuffer.toString("utf8"));
				const append =
					previous !== undefined &&
					info.size >= previous.indexed_bytes &&
					(await tailAt(handle, previous.indexed_bytes)) === previous.tail;

				if (!append && previous !== undefined) {
					db.exec("BEGIN");
					try {
						deleteFileEntries(filePath);
						db.prepare("DELETE FROM files WHERE path = ?").run(filePath);
						db.exec("COMMIT");
					} catch (err) {
						db.exec("ROLLBACK");
						throw err;
					}
					await deps.nextTick();
					if (closed) return;
				}

				let offset = append ? previous.indexed_bytes : 0;
				let indexedBytes = offset;
				let maxParsedTs = 0;
				const decoder = new deps.StringDecoder("utf8");
				let carry = "";
				let pendingBatch: ParsedMessage[] = [];

				const flushBatch = (): void => {
					if (pendingBatch.length === 0 || closed) return;
					const insertFts = db.prepare(
						"INSERT INTO entries (body, path, entry_id, role, ts) VALUES (?, ?, ?, ?, ?)",
					);
					const insertMeta = db.prepare(
						"INSERT INTO entry_meta (rowid, path, entry_id, role, ts) VALUES (?, ?, ?, ?, ?)",
					);
					db.exec("BEGIN");
					try {
						for (const msg of pendingBatch) {
							const res = insertFts.run(msg.body, filePath, msg.entryId, msg.role, msg.timestamp);
							insertMeta.run(res.lastInsertRowid, filePath, msg.entryId, msg.role, msg.timestamp);
							if (msg.timestamp > maxParsedTs) maxParsedTs = msg.timestamp;
						}
						db.exec("COMMIT");
					} catch (err) {
						db.exec("ROLLBACK");
						throw err;
					}
					pendingBatch = [];
				};

				while (offset < info.size) {
					const length = Math.min(CHUNK_BYTES, info.size - offset);
					const buffer = Buffer.alloc(length);
					const { bytesRead } = await handle.read(buffer, 0, length, offset);
					if (bytesRead === 0) break;
					const slice = buffer.subarray(0, bytesRead);
					const lastNlByte = slice.lastIndexOf(0x0a);
					if (lastNlByte !== -1) {
						const upToNl = slice.subarray(0, lastNlByte + 1);
						const remainder = slice.subarray(lastNlByte + 1);
						const complete = carry + decoder.write(upToNl);
						carry = decoder.write(remainder);
						indexedBytes = offset + lastNlByte + 1;
						for (const line of complete.split("\n")) {
							if (!line) continue;
							const message = parseMessageLine(line);
							if (message) {
								pendingBatch.push(message);
								if (pendingBatch.length >= FTS_BATCH_ROWS) {
									flushBatch();
									await deps.nextTick();
									if (closed) return;
								}
							}
						}
					} else {
						carry += decoder.write(slice);
					}
					offset += bytesRead;
					if (pendingBatch.length > 0) flushBatch();
					await deps.nextTick();
					if (closed) return;
				}

				if (pendingBatch.length > 0) flushBatch();
				const tail = await tailAt(handle, indexedBytes);
				if (closed) return;

				const nextModified = append
					? Math.max(previous.modified, maxParsedTs)
					: maxParsedTs > 0
						? maxParsedTs
						: (head.createdMs ?? Math.round(info.mtimeMs));

				db.exec("BEGIN");
				try {
					db.prepare(
						`INSERT OR REPLACE INTO files (path, signature, indexed_bytes, tail, session_id, cwd, title, kind, modified)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					).run(
						filePath,
						info.signature,
						indexedBytes,
						tail,
						head.sessionId,
						head.cwd,
						head.title,
						head.kind,
						nextModified,
					);
					db.exec("COMMIT");
				} catch (err) {
					db.exec("ROLLBACK");
					throw err;
				}
			} finally {
				await handle.close();
			}
		};

		const refresh = async (
			onProgress?: (progress: { done: number; total: number }, indexed: number) => void,
		): Promise<number> => {
			const files = await scanSessionFiles();
			if (closed) return 0;
			const known = new Map(
				(
					db
						.prepare("SELECT path, signature, indexed_bytes, tail, modified FROM files")
						.all() as unknown as FileRow[]
				).map(row => [row.path, row]),
			);
			const removedPaths: string[] = [];
			for (const knownPath of known.keys()) {
				if (!files.has(knownPath)) removedPaths.push(knownPath);
			}
			if (removedPaths.length > 0) {
				const removeFile = db.prepare("DELETE FROM files WHERE path = ?");
				db.exec("BEGIN");
				try {
					for (const removedPath of removedPaths) {
						deleteFileEntries(removedPath);
						removeFile.run(removedPath);
					}
					db.exec("COMMIT");
				} catch (err) {
					db.exec("ROLLBACK");
					throw err;
				}
			}

			const stale = [...files].filter(([filePath, info]) => known.get(filePath)?.signature !== info.signature);
			let currentIndexed = countIndexed();
			if (stale.length === 0) return currentIndexed;

			let done = 0;
			const total = stale.length;
			onProgress?.({ done, total }, currentIndexed);
			for (const [filePath, info] of stale) {
				if (closed) return currentIndexed;
				await indexFile(filePath, info, known.get(filePath));
				done += 1;
				currentIndexed = countIndexed();
				onProgress?.({ done, total }, currentIndexed);
				await deps.nextTick();
			}
			return currentIndexed;
		};

		const bodyMatchesTerms = (body: string, terms: readonly string[], caseSensitive: boolean): boolean => {
			if (caseSensitive) {
				return terms.every(term => body.includes(term));
			}
			if (body.toLowerCase().length === body.length) {
				const lower = body.toLowerCase();
				return terms.every(term => lower.includes(term));
			}
			return terms.every(term => new RegExp(escapeRegex(term), "i").test(body));
		};

		const search = (
			query: string,
			options: ConversationSearchOptions,
			indexing: { done: number; total: number } | null,
		): ConversationSearchResponse => {
			if (closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
			const indexed = countIndexed();
			const status = { indexed, indexing: indexing ? { ...indexing } : null };
			if (!query.trim()) return { results: [], ...status };

			const caseSensitive = Boolean(options.caseSensitive);
			const regexMode = Boolean(options.regex);
			const oldestFirst = options.sort === "oldest";
			const ftsOrderClause = oldestFirst
				? "ORDER BY CASE WHEN CAST(ts AS INTEGER) > 0 THEN 0 ELSE 1 END, CAST(ts AS INTEGER) ASC"
				: "ORDER BY CAST(ts AS INTEGER) DESC";

			type EntryMetaRow = { rowid: number; path: string; entry_id: string; role: string; ts: number | string };
			type EntryRow = { body: string; path: string; entry_id: string; role: string; ts: number | string };
			type SessionBucket = { shown: EntryRow[]; total: number };
			const byPath = new Map<string, SessionBucket>();
			let truncated = false;
			let snippetFor: (body: string) => string;

			const recordHit = (row: EntryRow): boolean => {
				let bucket = byPath.get(row.path);
				if (!bucket) {
					if (byPath.size >= MAX_SESSIONS) return false;
					bucket = { shown: [], total: 0 };
					byPath.set(row.path, bucket);
				}
				if (bucket.total >= MAX_PER_SESSION_HITS) return false;
				bucket.total += 1;
				if (bucket.shown.length < HITS_PER_SESSION) {
					bucket.shown.push(row);
				}
				return true;
			};

			/**
			 * Iterate `entry_meta` using its `ts` B-tree index (zero temp B-tree sort!),
			 * optionally scoped to `options.cwd` via `files`.
			 */
			const iterateIndexedMeta = function* (cwd: string | null | undefined): Generator<EntryMetaRow> {
				if (!oldestFirst) {
					const sql = cwd
						? "SELECT m.rowid, m.path, m.entry_id, m.role, m.ts FROM entry_meta m JOIN files f ON f.path = m.path WHERE f.cwd = ? ORDER BY m.ts DESC"
						: "SELECT rowid, path, entry_id, role, ts FROM entry_meta ORDER BY ts DESC";
					const stmt = db.prepare(sql);
					for (const raw of cwd ? stmt.iterate(cwd) : stmt.iterate()) {
						yield raw as unknown as EntryMetaRow;
					}
					return;
				}
				// Oldest-first: positive timestamps ascending first, then `ts <= 0` ascending (matching legacy CASE order without temp sort).
				const posSql = cwd
					? "SELECT m.rowid, m.path, m.entry_id, m.role, m.ts FROM entry_meta m JOIN files f ON f.path = m.path WHERE f.cwd = ? AND m.ts > 0 ORDER BY m.ts ASC"
					: "SELECT rowid, path, entry_id, role, ts FROM entry_meta WHERE ts > 0 ORDER BY ts ASC";
				const posStmt = db.prepare(posSql);
				for (const raw of cwd ? posStmt.iterate(cwd) : posStmt.iterate()) {
					yield raw as unknown as EntryMetaRow;
				}
				const zeroSql = cwd
					? "SELECT m.rowid, m.path, m.entry_id, m.role, m.ts FROM entry_meta m JOIN files f ON f.path = m.path WHERE f.cwd = ? AND m.ts <= 0 ORDER BY m.ts ASC"
					: "SELECT rowid, path, entry_id, role, ts FROM entry_meta WHERE ts <= 0 ORDER BY ts ASC";
				const zeroStmt = db.prepare(zeroSql);
				for (const raw of cwd ? zeroStmt.iterate(cwd) : zeroStmt.iterate()) {
					yield raw as unknown as EntryMetaRow;
				}
			};

			if (regexMode) {
				let matcher: RegExp;
				try {
					matcher = new RegExp(query, caseSensitive ? "gm" : "gim");
				} catch (err) {
					return {
						results: [],
						...status,
						regexError: err instanceof Error ? err.message : String(err),
					};
				}
				const redosError = validateSafeRegex(query);
				if (redosError) {
					return {
						results: [],
						...status,
						regexError: redosError,
					};
				}
				const bodyStmt = db.prepare("SELECT body FROM entries WHERE rowid = ?");
				const deadline = performance.now() + SCAN_TIME_BUDGET_MS;
				let checked = 0;
				let collected = 0;
				for (const meta of iterateIndexedMeta(options.cwd)) {
					const existing = byPath.get(meta.path);
					if ((existing && existing.total >= MAX_PER_SESSION_HITS) || (!existing && byPath.size >= MAX_SESSIONS)) {
						continue;
					}
					const bodyRow = bodyStmt.get(meta.rowid) as { body: string } | undefined;
					if (bodyRow && hasRegexMatch(bodyRow.body, matcher, deadline)) {
						if (recordHit({ ...meta, body: bodyRow.body })) {
							collected++;
							if (collected >= MAX_ROWS && byPath.size >= MAX_SESSIONS) break;
						}
					}
					checked++;
					if ((checked & 3) === 0 && performance.now() >= deadline) {
						truncated = true;
						break;
					}
				}
				snippetFor = body => buildRegexSnippet(body, matcher);
			} else {
				const terms = searchTerms(query.trim(), caseSensitive);
				if (terms.length === 0) return { results: [], ...status };
				const ftsTerms = terms.filter(term => [...term].length >= 3 && !term.includes("\0"));
				const likeTerms = terms.filter(term => [...term].length < 3 && !term.includes("\0"));
				const hasNulTerm = terms.some(term => term.includes("\0"));

				if (ftsTerms.length === 0) {
					// 1–2 character query (no 3+ char trigram anchor): walk the indexed `entry_meta`
					// B-tree with strict row & wall-time budgets instead of full-table scanning FTS5.
					const bodyStmt = db.prepare("SELECT body FROM entries WHERE rowid = ?");
					const deadline = performance.now() + SHORT_QUERY_TIME_BUDGET_MS;
					let scannedRows = 0;
					let collected = 0;
					for (const meta of iterateIndexedMeta(options.cwd)) {
						const existing = byPath.get(meta.path);
						if (
							(existing && existing.total >= MAX_PER_SESSION_HITS) ||
							(!existing && byPath.size >= MAX_SESSIONS)
						) {
							continue;
						}
						const bodyRow = bodyStmt.get(meta.rowid) as { body: string } | undefined;
						if (bodyRow && bodyMatchesTerms(bodyRow.body, terms, caseSensitive)) {
							if (recordHit({ ...meta, body: bodyRow.body })) {
								collected++;
								if (collected >= MAX_ROWS) break;
							}
						}
						scannedRows++;
						if (
							scannedRows >= SHORT_QUERY_MAX_SCANNED_ROWS ||
							((scannedRows & 15) === 0 && performance.now() >= deadline)
						) {
							truncated = true;
							break;
						}
					}
				} else {
					const where: string[] = ["entries MATCH ?"];
					const params: Array<string | number> = [ftsTerms.map(phrase).join(" AND ")];
					for (const term of likeTerms) {
						where.push("body LIKE ? ESCAPE '\\'");
						params.push(likePattern(term));
					}
					if (options.cwd) {
						where.push("path IN (SELECT path FROM files WHERE cwd = ?)");
						params.push(options.cwd);
					}
					const whereSql = `WHERE ${where.join(" AND ")}`;

					if (caseSensitive || hasNulTerm) {
						const stmt = db.prepare(
							`SELECT rowid, path, entry_id, role, ts FROM entries ${whereSql} ${ftsOrderClause}`,
						);
						const bodyStmt = db.prepare("SELECT body FROM entries WHERE rowid = ?");
						const deadline = performance.now() + SCAN_TIME_BUDGET_MS;
						let checked = 0;
						let collected = 0;
						try {
							for (const raw of stmt.iterate(...params)) {
								const meta = raw as unknown as EntryMetaRow;
								const existing = byPath.get(meta.path);
								if (
									(existing && existing.total >= MAX_PER_SESSION_HITS) ||
									(!existing && byPath.size >= MAX_SESSIONS)
								) {
									continue;
								}
								const bodyRow = bodyStmt.get(meta.rowid) as { body: string } | undefined;
								if (bodyRow && bodyMatchesTerms(bodyRow.body, terms, caseSensitive)) {
									if (recordHit({ ...meta, body: bodyRow.body })) {
										collected++;
										if (collected >= MAX_ROWS && byPath.size >= MAX_SESSIONS) break;
									}
								}
								checked++;
								if ((checked & 7) === 0 && performance.now() >= deadline) {
									truncated = true;
									break;
								}
							}
						} catch {
							// Malformed FTS5 query — treat as empty match instead of failing IPC.
						}
					} else {
						params.push(MAX_ROWS);
						try {
							const rows = db
								.prepare(
									`SELECT body, path, entry_id, role, ts FROM entries ${whereSql} ${ftsOrderClause} LIMIT ?`,
								)
								.all(...params) as EntryRow[];
							for (const row of rows) recordHit(row);
						} catch {
							// Malformed FTS5 query — treat as empty match instead of failing IPC.
						}
					}
				}
				snippetFor = body => buildSnippet(body, terms, caseSensitive);
			}

			const fileQuery = db.prepare("SELECT session_id, cwd, title, kind, modified FROM files WHERE path = ?");
			const results: ConversationSearchResult[] = [];
			for (const [filePath, bucket] of byPath) {
				if (results.length >= MAX_SESSIONS) break;
				const file = fileQuery.get(filePath) as
					| {
							session_id: string | null;
							cwd: string | null;
							title: string | null;
							kind: string | null;
							modified: number;
					  }
					| undefined;
				if (!file) continue;
				const shown: ConversationHit[] = bucket.shown
					.map(row => ({
						entryId: row.entry_id,
						role: (row.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
						snippet: snippetFor(row.body),
						timestamp: Number(row.ts) || 0,
					}))
					.sort((a, b) => a.timestamp - b.timestamp);
				results.push({
					path: filePath,
					sessionId: file.session_id ?? "",
					cwd: file.cwd ?? "",
					title: file.title,
					kind: file.kind === "chat" ? "chat" : undefined,
					modified: file.modified,
					hits: shown,
					more: Math.max(0, bucket.total - shown.length),
				});
			}
			return { results, ...status, ...(truncated ? { truncated: true } : {}) };
		};

		const snippetsForPaths = (query: string, paths: readonly string[]): Array<[string, string]> => {
			if (closed) return [];
			const terms = searchTerms(query);
			if (terms.length === 0 || paths.length === 0) return [];
			if (terms.some(term => term.includes("\0"))) return [];

			const cappedPaths = paths.slice(0, MAX_SNIPPET_PATHS);
			const long = terms.filter(term => [...term].length >= 3);
			const short = terms.filter(term => [...term].length < 3);
			const deadline = performance.now() + SNIPPET_TIME_BUDGET_MS;
			const snippets = new Map<string, string>();

			try {
				if (long.length === 0) {
					// Short 1–2 char query: use `entry_meta_path_ts_idx` per path instead of full-table FTS5 scan!
					const metaByPath = db.prepare("SELECT rowid FROM entry_meta WHERE path = ? ORDER BY ts DESC LIMIT 80");
					const bodyStmt = db.prepare("SELECT body FROM entries WHERE rowid = ?");
					let checked = 0;
					for (const filePath of cappedPaths) {
						for (const raw of metaByPath.iterate(filePath)) {
							const { rowid } = raw as unknown as { rowid: number };
							const bodyRow = bodyStmt.get(rowid) as { body: string } | undefined;
							if (bodyRow && bodyMatchesTerms(bodyRow.body, terms, false)) {
								snippets.set(filePath, buildSnippet(bodyRow.body, terms));
								break;
							}
							checked++;
							if ((checked & 15) === 0 && performance.now() >= deadline) return [...snippets];
						}
						if (performance.now() >= deadline) break;
					}
					return [...snippets];
				}

				const where: string[] = ["entries MATCH ?"];
				const params: Array<string | number> = [long.map(phrase).join(" AND ")];
				for (const term of short) {
					where.push("body LIKE ? ESCAPE '\\'");
					params.push(likePattern(term));
				}
				where.push(`path IN (${cappedPaths.map(() => "?").join(", ")})`);
				params.push(...cappedPaths);

				const stmt = db.prepare(
					`SELECT body, path FROM entries WHERE ${where.join(" AND ")} ORDER BY CAST(ts AS INTEGER) DESC`,
				);
				let remaining = cappedPaths.length;
				let checked = 0;
				for (const raw of stmt.iterate(...params)) {
					const row = raw as unknown as { body: string; path: string };
					if (!snippets.has(row.path)) {
						snippets.set(row.path, buildSnippet(row.body, terms));
						remaining--;
						if (remaining <= 0) break;
					}
					checked++;
					if ((checked & 15) === 0 && performance.now() >= deadline) break;
				}
			} catch {
				// Best-effort enrichment: degrade cleanly if SQLite rejects the query.
			}
			return [...snippets];
		};

		return {
			close() {
				if (closed) return;
				closed = true;
				db.close();
			},
			indexedCount: countIndexed,
			refresh,
			search,
			snippetsForPaths,
		};
	}

	return {
		parseMessageLine,
		parseSessionHead,
		searchTerms,
		buildSnippet,
		buildRegexSnippet,
		validateSafeRegex,
		openStore,
	};
}

const mainCore = createConversationIndexCore({
	DatabaseSync,
	open,
	readdir,
	stat,
	join,
	StringDecoder,
	nextTick,
});

/** Text of a persisted user/assistant message entry line; null for anything else. */
export const parseMessageLine = mainCore.parseMessageLine;
/** Title, id, cwd and kind from a session file's opening lines. */
export const parseSessionHead = mainCore.parseSessionHead;
/** Whitespace-separated terms, de-duplicated; at most eight. Lowercased unless `caseSensitive`. */
export const searchTerms = mainCore.searchTerms;
/** The stretch of `body` around its first matching term, every term wrapped in MARK_OPEN/MARK_CLOSE. */
export const buildSnippet = mainCore.buildSnippet;
/** One-line snippet around the first non-empty regex match in `body`. */
export const buildRegexSnippet = mainCore.buildRegexSnippet;
/** Static ReDoS safety check: null when safe, descriptive error message when rejected. */
export const validateSafeRegex = mainCore.validateSafeRegex;

type WorkerRequestPayload =
	| { type: "refresh" }
	| {
			type: "search";
			query: string;
			options: ConversationSearchOptions;
			indexing: { done: number; total: number } | null;
	  }
	| { type: "snippets"; query: string; paths: readonly string[] }
	| { type: "close" };

type WorkerMessage =
	| { type: "progress"; progress: { done: number; total: number }; indexed: number }
	| { id: number; type: "started" }
	| { id: number; type: "result"; value: unknown }
	| { id: number; type: "error"; error: string };

const WORKER_SCRIPT = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { open, readdir, stat } = require("node:fs/promises");
const { join } = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { setImmediate: nextTick } = require("node:timers/promises");

const core = (${createConversationIndexCore.toString()})({
	DatabaseSync,
	open,
	readdir,
	stat,
	join,
	StringDecoder,
	nextTick,
});
const store = core.openStore(workerData.dbPath, workerData.sessionsDir);

parentPort.on("message", async msg => {
	try {
		if (msg.type === "refresh") {
			const indexed = await store.refresh((progress, count) => {
				parentPort.postMessage({ type: "progress", progress, indexed: count });
			});
			parentPort.postMessage({ id: msg.id, type: "result", value: indexed });
		} else if (msg.type === "search") {
			parentPort.postMessage({ id: msg.id, type: "started" });
			const res = store.search(msg.query, msg.options, msg.indexing);
			parentPort.postMessage({ id: msg.id, type: "result", value: res });
		} else if (msg.type === "snippets") {
			parentPort.postMessage({ id: msg.id, type: "started" });
			const pairs = store.snippetsForPaths(msg.query, msg.paths);
			parentPort.postMessage({ id: msg.id, type: "result", value: pairs });
		} else if (msg.type === "close") {
			store.close();
			parentPort.postMessage({ id: msg.id, type: "result", value: true });
		}
	} catch (err) {
		parentPort.postMessage({
			id: msg.id,
			type: "error",
			error: err instanceof Error ? err.message : String(err),
		});
	}
});
`;

interface PendingWorkerCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: NodeJS.Timeout;
	/** Execution timeout armed once the worker acknowledges `"started"`. */
	execTimeoutMs?: number;
}

export class ConversationIndex {
	readonly #dbPath: string;
	readonly #sessionsDir: string;
	readonly #inMemoryOnly: boolean;
	#syncStore: CoreStore | null = null;
	#worker: Worker | null = null;
	#workerDisabled = false;
	#nextRpcId = 1;
	#pendingRpc = new Map<number, PendingWorkerCall>();
	#refreshing: Promise<void> | null = null;
	#lastRefresh = 0;
	#progress: { done: number; total: number } | null = null;
	#cachedIndexedCount = 0;
	#closed = false;

	constructor(dbPath: string, sessionsDir: string) {
		this.#dbPath = dbPath;
		this.#sessionsDir = sessionsDir;
		this.#inMemoryOnly = dbPath === ":memory:" || dbPath.startsWith("file::memory:");
		// Validate DB & initialize WAL schema synchronously on open so `openConversationIndex`
		// immediately detects corrupt databases and recovers, then release the handle on disk DBs
		// so the background Worker thread owns writes without holding a main-thread handle open.
		const probe = mainCore.openStore(dbPath, sessionsDir);
		this.#cachedIndexedCount = probe.indexedCount();
		if (this.#inMemoryOnly) {
			this.#syncStore = probe;
		} else {
			probe.close();
		}
	}

	#ensureSyncStore(): CoreStore {
		if (!this.#syncStore) {
			this.#syncStore = mainCore.openStore(this.#dbPath, this.#sessionsDir);
		}
		return this.#syncStore;
	}

	#ensureWorker(): Worker | null {
		if (this.#closed || this.#inMemoryOnly || this.#workerDisabled) return null;
		if (this.#worker) return this.#worker;
		try {
			const worker = new Worker(WORKER_SCRIPT, {
				eval: true,
				workerData: { dbPath: this.#dbPath, sessionsDir: this.#sessionsDir },
			});
			worker.unref();
			worker.on("message", (msg: WorkerMessage) => {
				if (msg.type === "progress") {
					this.#progress = msg.progress;
					this.#cachedIndexedCount = msg.indexed;
					return;
				}
				const pending = this.#pendingRpc.get(msg.id);
				if (!pending) return;
				if (msg.type === "started") {
					// Once the worker begins executing the query, switch from the generous
					// queue timer (which allowed an in-flight refresh to yield) to the tight
					// per-query execution watchdog.
					if (pending.execTimeoutMs !== undefined && pending.execTimeoutMs > 0) {
						if (pending.timer) clearTimeout(pending.timer);
						const execMs = pending.execTimeoutMs;
						pending.timer = setTimeout(() => {
							this.#pendingRpc.delete(msg.id);
							this.#teardownWorker(new Error("Worker operation timed out"));
							pending.reject(new Error("Worker operation timed out"));
						}, execMs);
						pending.timer.unref?.();
					}
					return;
				}
				this.#pendingRpc.delete(msg.id);
				if (pending.timer) clearTimeout(pending.timer);
				if (msg.type === "result") pending.resolve(msg.value);
				else pending.reject(new Error(msg.error));
			});
			worker.on("error", err => {
				if (this.#worker === worker) this.#teardownWorker(err instanceof Error ? err : new Error(String(err)));
			});
			worker.on("exit", code => {
				if (this.#worker === worker) {
					this.#teardownWorker(new Error(`ConversationIndex worker exited (${code})`));
				}
			});
			this.#worker = worker;
			return worker;
		} catch {
			// Constrained runtime without worker_threads support — fall back cleanly.
			this.#workerDisabled = true;
			return null;
		}
	}

	#teardownWorker(reason: Error, gracefulClose = false): void {
		const worker = this.#worker;
		this.#worker = null;
		if (worker) {
			if (gracefulClose) {
				try {
					worker.postMessage({ id: 0, type: "close" });
				} catch {
					// Worker already closing.
				}
			}
			void worker.terminate().catch(() => {});
		}
		const pending = [...this.#pendingRpc.values()];
		this.#pendingRpc.clear();
		for (const call of pending) {
			if (call.timer) clearTimeout(call.timer);
			call.reject(reason);
		}
	}

	#callWorker<T>(request: WorkerRequestPayload, timeoutMs?: number): Promise<T> {
		const worker = this.#ensureWorker();
		if (!worker) return Promise.reject(new Error("Worker unavailable"));
		const id = this.#nextRpcId++;
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const entry: PendingWorkerCall = {
			resolve: value => resolve(value as T),
			reject,
			execTimeoutMs: timeoutMs,
		};
		if (timeoutMs !== undefined && timeoutMs > 0) {
			// When a refresh pass is ahead on the same Worker, grant extra queue headroom
			// before `"started"` arrives so indexing never gets killed mid-pass.
			const initialTimeoutMs =
				this.#refreshing !== null && (request.type === "search" || request.type === "snippets")
					? timeoutMs + WORKER_REFRESH_HEADROOM_MS
					: timeoutMs;
			entry.timer = setTimeout(() => {
				this.#pendingRpc.delete(id);
				this.#teardownWorker(new Error("Worker operation timed out"));
				reject(new Error("Worker operation timed out"));
			}, initialTimeoutMs);
			entry.timer.unref?.();
		}
		this.#pendingRpc.set(id, entry);
		worker.postMessage({ ...request, id });
		return promise;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#teardownWorker(new Error("ConversationIndex closed"), true);
		this.#syncStore?.close();
		this.#syncStore = null;
	}

	/**
	 * Search after catching up with recent writes. Runs both indexing and search
	 * inside the background Worker thread so the Electron main process never stalls.
	 */
	async searchFresh(query: string, options: ConversationSearchOptions = {}): Promise<ConversationSearchResponse> {
		if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
		const pass = this.refresh({ maxAgeMs: FRESH_MAX_AGE_MS }).catch(() => undefined);
		const timerAbort = new AbortController();
		try {
			await Promise.race([
				pass,
				sleep(FRESH_WAIT_MS, undefined, { signal: timerAbort.signal, ref: false }).catch(() => undefined),
			]);
		} finally {
			timerAbort.abort();
		}
		return this.searchAsync(query, options);
	}

	/** Execute a query off the main thread in the Worker (with watchdog timeout cancellation). */
	async searchAsync(query: string, options: ConversationSearchOptions = {}): Promise<ConversationSearchResponse> {
		if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
		const indexing = this.#progress ? { ...this.#progress } : null;
		// Fast pre-checks that require zero SQLite I/O.
		if (!query.trim()) {
			return { results: [], indexed: this.#cachedIndexedCount, indexing };
		}
		if (options.regex) {
			try {
				// Validate syntax before round-tripping to the worker.
				new RegExp(query, options.caseSensitive ? "gm" : "gim");
			} catch (err) {
				return {
					results: [],
					indexed: this.#cachedIndexedCount,
					indexing,
					regexError: err instanceof Error ? err.message : String(err),
				};
			}
			const redosError = validateSafeRegex(query);
			if (redosError) {
				return {
					results: [],
					indexed: this.#cachedIndexedCount,
					indexing,
					regexError: redosError,
				};
			}
		}

		if (this.#ensureWorker()) {
			try {
				const timeoutMs = options.regex ? WORKER_REGEX_TIMEOUT_MS : WORKER_SEARCH_TIMEOUT_MS;
				const res = await this.#callWorker<ConversationSearchResponse>(
					{ type: "search", query, options, indexing },
					timeoutMs,
				);
				if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
				this.#cachedIndexedCount = res.indexed;
				return res;
			} catch (err) {
				if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
				if (err instanceof Error && err.message.includes("timed out")) {
					return {
						results: [],
						indexed: this.#cachedIndexedCount,
						indexing: null,
						truncated: true,
						...(options.regex ? { regexError: "Regex search timed out" } : {}),
					};
				}
				// Fall through to sync fallback if worker failed unexpectedly.
			}
		}
		return this.search(query, options);
	}

	/** Bring the index up to date with the sessions folder; concurrent calls share one pass. */
	refresh(options: { maxAgeMs?: number } = {}): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (this.#refreshing) return this.#refreshing;
		if (options.maxAgeMs !== undefined && Date.now() - this.#lastRefresh < options.maxAgeMs) return Promise.resolve();
		this.#refreshing = this.#runRefresh().finally(() => {
			this.#refreshing = null;
			this.#lastRefresh = Date.now();
			this.#progress = null;
		});
		return this.#refreshing;
	}

	async #runRefresh(): Promise<void> {
		if (this.#ensureWorker()) {
			try {
				const count = await this.#callWorker<number>({ type: "refresh" });
				this.#cachedIndexedCount = count;
				return;
			} catch {
				if (this.#closed) return;
				// If a concurrent search watchdog terminated the worker, do NOT open
				// a competing main-thread DatabaseSync handle; let the next pass run on a fresh worker.
				if (!this.#workerDisabled && !this.#inMemoryOnly) {
					return;
				}
			}
		}
		if (this.#closed) return;
		const store = this.#ensureSyncStore();
		this.#cachedIndexedCount = await store.refresh((progress, count) => {
			this.#progress = progress;
			this.#cachedIndexedCount = count;
		});
	}

	/** Synchronous search (retained for direct unit test assertions and fallback). */
	search(query: string, options: ConversationSearchOptions = {}): ConversationSearchResponse {
		if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
		const store = this.#ensureSyncStore();
		const res = store.search(query, options, this.#progress);
		this.#cachedIndexedCount = res.indexed;
		return res;
	}

	/** Async off-main-thread Session Picker snippet enrichment. */
	async snippetsForPathsAsync(query: string, paths: readonly string[]): Promise<Map<string, string>> {
		if (this.#closed || !query.trim() || paths.length === 0) return new Map();
		if (this.#ensureWorker()) {
			try {
				const pairs = await this.#callWorker<Array<[string, string]>>(
					{ type: "snippets", query, paths },
					WORKER_SEARCH_TIMEOUT_MS,
				);
				if (this.#closed) return new Map();
				return new Map(pairs);
			} catch {
				if (this.#closed) return new Map();
				if (!this.#workerDisabled && !this.#inMemoryOnly) {
					return new Map();
				}
			}
		}
		return this.snippetsForPaths(query, paths);
	}

	/**
	 * Return one highlighted snippet (newest matching spoken message) per session
	 * path for enriching Session Picker full-content matches. Bounded in path count
	 * and wall time so 2-character queries never stall the main process.
	 */
	snippetsForPaths(query: string, paths: readonly string[]): Map<string, string> {
		if (this.#closed) return new Map();
		return new Map(this.#ensureSyncStore().snippetsForPaths(query, paths));
	}
}

/**
 * Open the index at `dbPath`, starting over once if the file is unreadable —
 * it is only a cache of the session files. Null when even a fresh file fails.
 */
export function openConversationIndex(
	dbPath: string,
	sessionsDir: string,
	onError: (error: unknown) => void,
): ConversationIndex | null {
	try {
		return new ConversationIndex(dbPath, sessionsDir);
	} catch (error) {
		onError(error);
	}
	try {
		for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
		return new ConversationIndex(dbPath, sessionsDir);
	} catch (error) {
		onError(error);
		return null;
	}
}
