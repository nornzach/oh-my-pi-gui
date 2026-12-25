/**
 * Search over what was said in agent sessions — the user's messages and the
 * assistant's replies, never tool output — answered per message, so a hit
 * opens the session at that message.
 *
 * A derived, GUI-owned cache: an SQLite FTS5 (trigram) table of message text,
 * kept in the app's data folder and safe to delete. Session files are
 * append-only past their title slot, so a grown file is read only from where
 * the last pass stopped; a shrunk or replaced one is read again in full.
 * Reads are chunked and yield between chunks so a large session never stalls
 * the main process.
 */
import { rmSync } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { setImmediate as nextTick, setTimeout as sleep } from "node:timers/promises";
import type {
	ConversationHit,
	ConversationSearchQueryOptions,
	ConversationSearchResponse,
	ConversationSearchResult,
	SessionKind,
} from "../shared/ipc-types";

const SCHEMA_VERSION = "2";
/** Bytes before the read offset that must still match for an append-only read. */
const TAIL_CHECK_BYTES = 64;
/** Bytes read per chunk; the main process yields between chunks. */
const CHUNK_BYTES = 2 * 1024 * 1024;
/** Head bytes holding the title slot and session header. */
const HEAD_BYTES = 8 * 1024;
/** Longest message body kept; longer replies match on their opening. */
const MAX_BODY_CHARS = 20_000;
/** Matching messages read per search before grouping. */
const MAX_ROWS = 400;
const HITS_PER_SESSION = 3;
const MAX_SESSIONS = 60;
/** Characters of context on each side of the first match in a snippet. */
const SNIPPET_CONTEXT = 60;
/** How long a search waits for the index to catch up before answering with what it has. */
const FRESH_WAIT_MS = 400;
/** A search within this long of the last pass reuses it instead of re-scanning. */
const FRESH_MAX_AGE_MS = 2000;
/** Maximum main-process wall time spent scanning candidate rows for regex or case-sensitive filters. */
const SCAN_TIME_BUDGET_MS = 600;
/** Maximum regex query length accepted by ConversationIndex.search. */
export const MAX_REGEX_LENGTH = 500;
/** Maximum per-session hit count tracked in streaming scans so one session cannot starve others. */
const MAX_PER_SESSION_HITS = HITS_PER_SESSION + 99;
/** Cap on candidate paths enriched in Session Picker snippet lookup. */
const MAX_SNIPPET_PATHS = 60;
/** Wall-time budget for Session Picker snippet enrichment. */
const SNIPPET_TIME_BUDGET_MS = 120;
/** Snippet match delimiters; the renderer turns them into <mark>. */
export const MARK_OPEN = "\u0001";
export const MARK_CLOSE = "\u0002";

export interface ConversationSearchOptions extends ConversationSearchQueryOptions {
	cwd?: string | null;
}

interface FileRow {
	path: string;
	signature: string;
	indexed_bytes: number;
	/** Hex of the TAIL_CHECK_BYTES before indexed_bytes. */
	tail: string;
	modified: number;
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

/** Text of a persisted user/assistant message entry line; null for anything else. */
export function parseMessageLine(line: string): ParsedMessage | null {
	// Cheap rejects first: most lines are tool results and other entry kinds.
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

/** Title, id, cwd and kind from a session file's opening lines. */
export function parseSessionHead(head: string): SessionHead {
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

/** Whitespace-separated terms, de-duplicated; at most eight. Lowercased unless `caseSensitive`. */
export function searchTerms(query: string, caseSensitive = false): string[] {
	const source = caseSensitive ? query : query.toLowerCase();
	return [...new Set(source.split(/\s+/).filter(Boolean))].slice(0, 8);
}

/** Advance `index` by one Unicode code point so surrogate pairs are never split. */
function nextCodePointIndex(str: string, index: number): number {
	const codePoint = str.codePointAt(index);
	return index + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1);
}

/** Snap a slice start off a UTF-16 low surrogate so astral characters stay intact. */
function snapWindowStart(str: string, index: number): number {
	if (index <= 0 || index >= str.length) return index;
	const code = str.charCodeAt(index);
	return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

/** Snap a slice end off a UTF-16 low surrogate so astral characters stay intact. */
function snapWindowEnd(str: string, index: number): number {
	if (index <= 0 || index >= str.length) return index;
	const code = str.charCodeAt(index);
	return code >= 0xdc00 && code <= 0xdfff ? index + 1 : index;
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The stretch of `body` around its first matching term, every term wrapped in
 * MARK_OPEN/MARK_CLOSE, on one line, with ellipses where text was cut.
 */
export function buildSnippet(body: string, terms: readonly string[], caseSensitive = false): string {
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
		// Case folding changed UTF-16 string length (e.g. Turkish İ -> i\u0307):
		// match via case-insensitive RegExp so offsets stay exact in `flat`.
		for (const term of nonEmptyTerms) {
			const match = new RegExp(escapeRegex(term), "i").exec(flat);
			if (match && (first === -1 || match.index < first)) first = match.index;
		}
	}

	const start = snapWindowStart(flat, first <= SNIPPET_CONTEXT ? 0 : first - SNIPPET_CONTEXT);
	const end = snapWindowEnd(flat, Math.min(flat.length, Math.max(first, 0) + SNIPPET_CONTEXT * 2 + 40));
	const window = flat.slice(start, end);
	const marks: Array<[number, number]> = [];
	const sortedTerms = [...nonEmptyTerms].sort((a, b) => b.length - a.length);

	if (caseSensitive || window.toLowerCase().length === window.length) {
		const windowHaystack = caseSensitive ? window : window.toLowerCase();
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
				const match = re.exec(window);
				if (!match) break;
				const len = match[0].length;
				if (len === 0) {
					if (re.lastIndex >= window.length) break;
					re.lastIndex = nextCodePointIndex(window, re.lastIndex);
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
		out += window.slice(cursor, a) + MARK_OPEN + window.slice(a, b) + MARK_CLOSE;
		cursor = b;
	}
	out += window.slice(cursor);
	return `${start > 0 ? "…" : ""}${out}${end < flat.length ? "…" : ""}`;
}

/**
 * True when `regex` finds at least one non-empty match in `body`.
 * Guards zero-width loops with surrogate-safe stepping and optional wall-time deadline.
 */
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

/**
 * One-line snippet around the first non-empty regex match in `body`, preserving
 * multiline anchor/lookbehind accuracy before collapsing whitespace.
 */
export function buildRegexSnippet(body: string, regex: RegExp): string {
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
		out += MARK_OPEN + body.slice(a, b).replace(/\s+/g, " ") + MARK_CLOSE;
		cursor = b;
	}
	out += body.slice(cursor, winEnd).replace(/\s+/g, " ");
	const trimmed = out.trim();
	const prefix = winStart > 0 && body.slice(0, winStart).trim().length > 0 ? "…" : "";
	const suffix = winEnd < body.length && body.slice(winEnd).trim().length > 0 ? "…" : "";
	return `${prefix}${trimmed}${suffix}`;
}

/** FTS5 phrase for one term: quoted, inner quotes doubled. */
function phrase(term: string): string {
	return `"${term.replaceAll('"', '""')}"`;
}

function likePattern(term: string): string {
	return `%${term.replace(/[\\%_]/g, char => `\\${char}`)}%`;
}

/** Hex of the bytes just before `offset`, which an append must leave untouched. */
async function tailAt(handle: FileHandle, offset: number): Promise<string> {
	const start = Math.max(0, offset - TAIL_CHECK_BYTES);
	const buffer = Buffer.alloc(offset - start);
	if (buffer.length > 0) await handle.read(buffer, 0, buffer.length, start);
	return buffer.toString("hex");
}

export class ConversationIndex {
	readonly #db: DatabaseSync;
	readonly #sessionsDir: string;
	#refreshing: Promise<void> | null = null;
	#lastRefresh = 0;
	#progress: { done: number; total: number } | null = null;
	#closed = false;

	constructor(dbPath: string, sessionsDir: string) {
		this.#sessionsDir = sessionsDir;
		this.#db = new DatabaseSync(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
		this.#db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		const version = this.#db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as
			| { value: string }
			| undefined;
		if (version?.value !== SCHEMA_VERSION) {
			this.#db.exec("DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS entries;");
			this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)").run(SCHEMA_VERSION);
		}
		this.#db.exec(`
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
CREATE VIRTUAL TABLE IF NOT EXISTS entries USING fts5(
	body,
	path UNINDEXED,
	entry_id UNINDEXED,
	role UNINDEXED,
	ts UNINDEXED,
	tokenize = 'trigram'
);`);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}

	/**
	 * Search after catching up with recent writes. A long first pass is not
	 * waited out: the answer then carries `indexing` progress and the caller asks again.
	 */
	async searchFresh(query: string, options: ConversationSearchOptions = {}): Promise<ConversationSearchResponse> {
		if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
		// A failed pass still leaves what was indexed before it searchable.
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
		return this.search(query, options);
	}

	/** Bring the index up to date with the sessions folder; concurrent calls share one pass. */
	refresh(options: { maxAgeMs?: number } = {}): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (this.#refreshing) return this.#refreshing;
		if (options.maxAgeMs !== undefined && Date.now() - this.#lastRefresh < options.maxAgeMs) return Promise.resolve();
		this.#refreshing = this.#refresh().finally(() => {
			this.#refreshing = null;
			this.#lastRefresh = Date.now();
			this.#progress = null;
		});
		return this.#refreshing;
	}

	search(query: string, options: ConversationSearchOptions = {}): ConversationSearchResponse {
		if (this.#closed) return { results: [], indexed: 0, indexing: null, unavailable: true };
		const indexed = (this.#db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
		const status = { indexed, indexing: this.#progress ? { ...this.#progress } : null };
		if (!query.trim()) return { results: [], ...status };

		const caseSensitive = Boolean(options.caseSensitive);
		const regexMode = Boolean(options.regex);
		const oldestFirst = options.sort === "oldest";
		const orderClause = oldestFirst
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

		if (regexMode) {
			if (query.length > MAX_REGEX_LENGTH) {
				return {
					results: [],
					...status,
					regexError: `Pattern exceeds maximum length of ${MAX_REGEX_LENGTH} characters`,
				};
			}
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
			const where: string[] = [];
			const params: Array<string | number> = [];
			if (options.cwd) {
				where.push("path IN (SELECT path FROM files WHERE cwd = ?)");
				params.push(options.cwd);
			}
			const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
			// Sort lightweight metadata only so SQLite never sorts 20 KB body blobs in temp B-tree;
			// fetch each body by rowid inside the wall-time budget.
			const stmt = this.#db.prepare(
				`SELECT rowid, path, entry_id, role, ts FROM entries ${whereSql} ${orderClause}`,
			);
			const bodyStmt = this.#db.prepare("SELECT body FROM entries WHERE rowid = ?");
			const deadline = performance.now() + SCAN_TIME_BUDGET_MS;
			let checked = 0;
			let collected = 0;
			for (const raw of stmt.iterate(...params)) {
				const meta = raw as unknown as EntryMetaRow;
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
			// Keep original casing for FTS5 trigram MATCH (SQLite folds indexed & query
			// Unicode consistently, whereas JS .toLowerCase() breaks İ -> i\u0307).
			// Never send NUL bytes to FTS5 MATCH (SQLite parses MATCH as a C string).
			const ftsTerms = terms.filter(term => [...term].length >= 3 && !term.includes("\0"));
			const likeTerms = terms.filter(term => [...term].length < 3 && !term.includes("\0"));
			const hasNulTerm = terms.some(term => term.includes("\0"));
			const where: string[] = [];
			const params: Array<string | number> = [];
			if (ftsTerms.length > 0) {
				where.push("entries MATCH ?");
				params.push(ftsTerms.map(phrase).join(" AND "));
			}
			for (const term of likeTerms) {
				where.push("body LIKE ? ESCAPE '\\'");
				params.push(likePattern(term));
			}
			if (options.cwd) {
				where.push("path IN (SELECT path FROM files WHERE cwd = ?)");
				params.push(options.cwd);
			}
			const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

			if (caseSensitive || hasNulTerm) {
				const stmt = this.#db.prepare(
					`SELECT rowid, path, entry_id, role, ts FROM entries ${whereSql} ${orderClause}`,
				);
				const bodyStmt = this.#db.prepare("SELECT body FROM entries WHERE rowid = ?");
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
						const body = bodyRow?.body;
						const matches =
							body !== undefined &&
							(caseSensitive
								? terms.every(term => body.includes(term))
								: terms.every(term => body.toLowerCase().includes(term)));
						if (matches) {
							if (recordHit({ ...meta, body })) {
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
					const rows = this.#db
						.prepare(`SELECT body, path, entry_id, role, ts FROM entries ${whereSql} ${orderClause} LIMIT ?`)
						.all(...params) as EntryRow[];
					for (const row of rows) recordHit(row);
				} catch {
					// Malformed FTS5 query — treat as empty match instead of failing IPC.
				}
			}
			snippetFor = body => buildSnippet(body, terms, caseSensitive);
		}

		const fileQuery = this.#db.prepare("SELECT session_id, cwd, title, kind, modified FROM files WHERE path = ?");
		const results: ConversationSearchResult[] = [];
		for (const [path, bucket] of byPath) {
			if (results.length >= MAX_SESSIONS) break;
			const file = fileQuery.get(path) as
				| {
						session_id: string | null;
						cwd: string | null;
						title: string | null;
						kind: string | null;
						modified: number;
				  }
				| undefined;
			if (!file) continue;
			// Build snippets only for the kept HITS_PER_SESSION rows, then sort chronologically.
			const shown: ConversationHit[] = bucket.shown
				.map(row => ({
					entryId: row.entry_id,
					role: (row.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
					snippet: snippetFor(row.body),
					timestamp: Number(row.ts) || 0,
				}))
				.sort((a, b) => a.timestamp - b.timestamp);
			results.push({
				path,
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
	}

	/**
	 * Return one highlighted snippet (newest matching spoken message) per session
	 * path for enriching Session Picker full-content matches. Bounded in path count
	 * and wall time so 2-character queries never stall the main process.
	 */
	snippetsForPaths(query: string, paths: readonly string[]): Map<string, string> {
		const snippets = new Map<string, string>();
		if (this.#closed) return snippets;
		const terms = searchTerms(query);
		if (terms.length === 0 || paths.length === 0) return snippets;
		if (terms.some(term => term.includes("\0"))) return snippets;

		const cappedPaths = paths.slice(0, MAX_SNIPPET_PATHS);
		const long = terms.filter(term => [...term].length >= 3);
		const short = terms.filter(term => [...term].length < 3);
		const where: string[] = [];
		const params: Array<string | number> = [];
		if (long.length > 0) {
			where.push("entries MATCH ?");
			params.push(long.map(phrase).join(" AND "));
		}
		for (const term of short) {
			where.push("body LIKE ? ESCAPE '\\'");
			params.push(likePattern(term));
		}
		where.push(`path IN (${cappedPaths.map(() => "?").join(", ")})`);
		params.push(...cappedPaths);

		const deadline = performance.now() + SNIPPET_TIME_BUDGET_MS;
		const limitSql = long.length === 0 ? " LIMIT 600" : "";
		try {
			const stmt = this.#db.prepare(
				`SELECT body, path FROM entries WHERE ${where.join(" AND ")} ORDER BY CAST(ts AS INTEGER) DESC${limitSql}`,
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
		return snippets;
	}

	async #refresh(): Promise<void> {
		const files = await this.#scan();
		if (this.#closed) return;
		const known = new Map(
			(
				this.#db
					.prepare("SELECT path, signature, indexed_bytes, tail, modified FROM files")
					.all() as unknown as FileRow[]
			).map(row => [row.path, row]),
		);
		const removeEntries = this.#db.prepare("DELETE FROM entries WHERE path = ?");
		const removeFile = this.#db.prepare("DELETE FROM files WHERE path = ?");
		for (const path of known.keys()) {
			if (files.has(path)) continue;
			removeEntries.run(path);
			removeFile.run(path);
		}
		const stale = [...files].filter(([path, info]) => known.get(path)?.signature !== info.signature);
		if (stale.length === 0) return;
		this.#progress = { done: 0, total: stale.length };
		for (const [path, info] of stale) {
			if (this.#closed) return;
			await this.#indexFile(path, info, known.get(path));
			if (this.#progress) this.#progress.done += 1;
		}
	}

	async #scan(): Promise<Map<string, { signature: string; size: number; mtimeMs: number }>> {
		const found = new Map<string, { signature: string; size: number; mtimeMs: number }>();
		let projects: string[];
		try {
			projects = (await readdir(this.#sessionsDir, { withFileTypes: true }))
				.filter(entry => entry.isDirectory())
				.map(entry => join(this.#sessionsDir, entry.name));
		} catch {
			return found;
		}
		for (const project of projects) {
			let names: string[];
			try {
				names = (await readdir(project)).filter(name => name.endsWith(".jsonl"));
			} catch {
				continue;
			}
			for (const name of names) {
				const path = join(project, name);
				try {
					const info = await stat(path);
					found.set(path, { signature: `${info.mtimeMs}:${info.size}`, size: info.size, mtimeMs: info.mtimeMs });
				} catch {
					// Removed between listing and stat.
				}
			}
		}
		return found;
	}

	async #indexFile(
		path: string,
		info: { signature: string; size: number; mtimeMs: number },
		previous: FileRow | undefined,
	): Promise<void> {
		let handle: FileHandle;
		try {
			handle = await open(path, "r");
		} catch {
			return;
		}
		try {
			const headBuffer = Buffer.alloc(Math.min(HEAD_BYTES, info.size));
			await handle.read(headBuffer, 0, headBuffer.length, 0);
			const head = parseSessionHead(headBuffer.toString("utf8"));
			// Appends continue from the last complete line; a file rewritten underneath starts over.
			const append =
				previous !== undefined &&
				info.size >= previous.indexed_bytes &&
				(await tailAt(handle, previous.indexed_bytes)) === previous.tail;
			let offset = append ? previous.indexed_bytes : 0;
			let indexedBytes = offset;
			const parsed: ParsedMessage[] = [];
			// Track line boundaries in raw bytes (not re-encoded string length) and decode
			// with StringDecoder so multi-byte UTF-8 (CJK/emoji) straddling a 2 MiB chunk
			// boundary never turns into U+FFFD or skews incremental `indexedBytes`.
			const decoder = new StringDecoder("utf8");
			let carry = "";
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
						if (message) parsed.push(message);
					}
				} else {
					carry += decoder.write(slice);
				}
				offset += bytesRead;
				await nextTick();
				if (this.#closed) return;
			}
			const tail = await tailAt(handle, indexedBytes);
			if (this.#closed) return;
			this.#db.exec("BEGIN");
			try {
				if (!append) this.#db.prepare("DELETE FROM entries WHERE path = ?").run(path);
				const insert = this.#db.prepare(
					"INSERT INTO entries (body, path, entry_id, role, ts) VALUES (?, ?, ?, ?, ?)",
				);
				for (const message of parsed)
					insert.run(message.body, path, message.entryId, message.role, message.timestamp);
				const maxParsedTs = parsed.reduce((max, message) => Math.max(max, message.timestamp), 0);
				const nextModified = append
					? Math.max(previous.modified, maxParsedTs)
					: maxParsedTs > 0
						? maxParsedTs
						: (head.createdMs ?? Math.round(info.mtimeMs));
				this.#db
					.prepare(
						`INSERT OR REPLACE INTO files (path, signature, indexed_bytes, tail, session_id, cwd, title, kind, modified)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						path,
						info.signature,
						indexedBytes,
						tail,
						head.sessionId,
						head.cwd,
						head.title,
						head.kind,
						nextModified,
					);
				this.#db.exec("COMMIT");
			} catch (error) {
				this.#db.exec("ROLLBACK");
				throw error;
			}
		} finally {
			await handle.close();
		}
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
