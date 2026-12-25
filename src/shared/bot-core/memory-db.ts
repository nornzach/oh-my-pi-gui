import { randomUUID } from "node:crypto";
import type {
	BotMemoryItem,
	BotMemoryKind,
	BotMemoryScope,
	CreateBotMemoryInput,
	UpdateBotMemoryInput,
} from "../bot-protocol";
import { safeSlice } from "./message-utils";
import { redactBotSecrets } from "./secrets";

/**
 * Minimal synchronous SQL adapter unifying `node:sqlite` (`DatabaseSync.prepare`)
 * and `bun:sqlite` (`Database.query`) so both runtimes share ONE FTS5 memory engine.
 */
export interface BotMemorySqlAdapter {
	exec(sql: string): void;
	get<T>(sql: string, ...params: unknown[]): T | null;
	all<T>(sql: string, ...params: unknown[]): T[];
	run(sql: string, ...params: unknown[]): { changes: number };
}

interface SqlitePreparedLike {
	get(...params: unknown[]): unknown;
	all(...params: unknown[]): unknown[];
	run(...params: unknown[]): { changes?: number | bigint };
}

export function createNodeSqliteMemoryAdapter(db: {
	exec(sql: string): void;
	prepare(sql: string): SqlitePreparedLike;
}): BotMemorySqlAdapter {
	return {
		exec: sql => db.exec(sql),
		get: <T>(sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as T | undefined) ?? null,
		all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
		run: (sql: string, ...params: unknown[]) => ({ changes: Number(db.prepare(sql).run(...params).changes ?? 0) }),
	};
}

export function createBunSqliteMemoryAdapter(db: {
	exec(sql: string): void;
	query(sql: string): SqlitePreparedLike;
}): BotMemorySqlAdapter {
	return {
		exec: sql => db.exec(sql),
		get: <T>(sql: string, ...params: unknown[]) => (db.query(sql).get(...params) as T | undefined) ?? null,
		all: <T>(sql: string, ...params: unknown[]) => db.query(sql).all(...params) as T[],
		run: (sql: string, ...params: unknown[]) => ({ changes: Number(db.query(sql).run(...params).changes ?? 0) }),
	};
}

interface MemoryRow {
	id: string;
	scope: BotMemoryScope;
	scope_id: string;
	content: string;
	kind: BotMemoryKind;
	pinned: number;
	author: string;
	source_run_id: string | null;
	created_at: number;
	updated_at: number;
	rank?: number;
}

const VALID_SCOPES = new Set<BotMemoryScope>(["user", "team", "group", "bot"]);
const VALID_KINDS = new Set<BotMemoryKind>(["fact", "preference", "procedure", "decision", "note"]);
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const DEFAULT_SOFT_CAP_PER_SCOPE = 200;
const MAX_CONTENT_CHARS = 600;

function normalizeScope(scope: BotMemoryScope): BotMemoryScope {
	return VALID_SCOPES.has(scope) ? scope : "bot";
}

function normalizeScopeId(scope: BotMemoryScope, scopeId: string): string {
	if (scope === "user" || scope === "team") return "global";
	const clean = scopeId.trim();
	if (!clean) throw new Error(`scopeId is required for scope "${scope}".`);
	return clean;
}

function normalizeKind(kind?: BotMemoryKind): BotMemoryKind {
	return kind && VALID_KINDS.has(kind) ? kind : "fact";
}

function sanitizeMemoryContent(raw: string): string {
	return safeSlice(redactBotSecrets(raw.replace(/\s+/g, " ").trim()), MAX_CONTENT_CHARS);
}

function clampLimit(value: number | undefined, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizedDedupKey(text: string): string {
	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function rowToItem(row: MemoryRow): BotMemoryItem {
	return {
		id: row.id,
		scope: row.scope,
		scopeId: row.scope_id,
		content: row.content,
		kind: row.kind,
		pinned: row.pinned === 1,
		author: row.author,
		sourceRunId: row.source_run_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function escapeLikePattern(term: string): string {
	return term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function buildFtsQuery(rawQuery: string): string | null {
	const tokens = rawQuery
		.toLowerCase()
		.split(/[^\p{L}\p{N}_-]+/u)
		.map(t => t.trim())
		.filter(t => t.length >= 2)
		.slice(0, 8);
	if (tokens.length === 0) return null;
	return tokens.map(t => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
}

function scoreMemoryCandidate(item: BotMemoryItem, bm25Rank: number | undefined, now: number): number {
	// SQLite bm25() returns negative scores where more negative = better match.
	const lexical = bm25Rank !== undefined && Number.isFinite(bm25Rank) ? 1 + Math.min(20, Math.abs(bm25Rank)) : 1;
	const pinBoost = item.pinned ? 1.65 : 1.0;
	const ageDays = Math.max(0, (now - item.updatedAt) / (24 * 60 * 60_000));
	const recency = 1 / (1 + ageDays / 30);
	const scopeWeight = item.scope === "user" ? 1.15 : item.scope === "bot" ? 1.1 : item.scope === "group" ? 1.05 : 1.0;
	return lexical * pinBoost * recency * scopeWeight;
}

export interface BotMemoryScopeRef {
	scope: BotMemoryScope;
	scopeId: string;
}

/**
 * Layered FTS5 + BM25 memory engine shared across `local-bot` and `bot-host`.
 * Supports 4 scopes (`user`, `team`, `group`, `bot`), pinned summary boot injection,
 * BM25 + CJK retrieval, live delta refresh, secret redaction, dedup, and soft caps.
 */
export class BotMemoryEngine {
	readonly #sql: BotMemorySqlAdapter;
	readonly #softCapPerScope: number;
	#ftsAvailable = false;
	#revision = 0;

	constructor(sql: BotMemorySqlAdapter, options?: { softCapPerScope?: number }) {
		this.#sql = sql;
		this.#softCapPerScope = Math.max(20, options?.softCapPerScope ?? DEFAULT_SOFT_CAP_PER_SCOPE);
		this.#initSchema();
	}

	get revision(): number {
		return this.#revision;
	}

	get ftsAvailable(): boolean {
		return this.#ftsAvailable;
	}

	#initSchema(): void {
		const existingCols = this.#sql.all<{ name: string }>("PRAGMA table_info(bot_memories)");
		const hasLegacyTable = existingCols.length > 0 && !existingCols.some(col => col.name === "rowid_id");
		if (hasLegacyTable) {
			// Migrate legacy implicit-rowid schema to an explicit INTEGER PRIMARY KEY so VACUUM never breaks FTS5 content_rowid.
			this.#sql.exec("BEGIN IMMEDIATE");
			try {
				this.#sql.exec(`
					DROP TRIGGER IF EXISTS bot_memories_ai;
					DROP TRIGGER IF EXISTS bot_memories_ad;
					DROP TRIGGER IF EXISTS bot_memories_au;
					DROP TABLE IF EXISTS bot_memories_fts;
					ALTER TABLE bot_memories RENAME TO bot_memories_legacy;
					CREATE TABLE bot_memories (
						rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
						id TEXT NOT NULL UNIQUE,
						scope TEXT NOT NULL,
						scope_id TEXT NOT NULL,
						content TEXT NOT NULL,
						kind TEXT NOT NULL DEFAULT 'fact',
						pinned INTEGER NOT NULL DEFAULT 0,
						author TEXT NOT NULL,
						source_run_id TEXT,
						created_at INTEGER NOT NULL,
						updated_at INTEGER NOT NULL
					);
					INSERT INTO bot_memories(id, scope, scope_id, content, kind, pinned, author, source_run_id, created_at, updated_at)
					SELECT id, scope, scope_id, content, kind, pinned, author, source_run_id, created_at, updated_at
					FROM bot_memories_legacy
					ORDER BY rowid ASC;
					DROP TABLE bot_memories_legacy;
					CREATE INDEX IF NOT EXISTS bot_memories_scope_idx
						ON bot_memories(scope, scope_id, pinned DESC, updated_at DESC);
				`);
				this.#sql.exec("COMMIT");
			} catch (err) {
				try {
					this.#sql.exec("ROLLBACK");
				} catch {
					// already rolled back
				}
				throw err;
			}
		} else {
			this.#sql.exec(`
				CREATE TABLE IF NOT EXISTS bot_memories (
					rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
					id TEXT NOT NULL UNIQUE,
					scope TEXT NOT NULL,
					scope_id TEXT NOT NULL,
					content TEXT NOT NULL,
					kind TEXT NOT NULL DEFAULT 'fact',
					pinned INTEGER NOT NULL DEFAULT 0,
					author TEXT NOT NULL,
					source_run_id TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS bot_memories_scope_idx
					ON bot_memories(scope, scope_id, pinned DESC, updated_at DESC);
			`);
		}
		try {
			this.#sql.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS bot_memories_fts USING fts5(
					content,
					content='bot_memories',
					content_rowid='rowid_id',
					tokenize='unicode61 remove_diacritics 2'
				);
				CREATE TRIGGER IF NOT EXISTS bot_memories_ai AFTER INSERT ON bot_memories BEGIN
					INSERT INTO bot_memories_fts(rowid, content) VALUES (new.rowid_id, new.content);
				END;
				CREATE TRIGGER IF NOT EXISTS bot_memories_ad AFTER DELETE ON bot_memories BEGIN
					INSERT INTO bot_memories_fts(bot_memories_fts, rowid, content) VALUES ('delete', old.rowid_id, old.content);
				END;
				CREATE TRIGGER IF NOT EXISTS bot_memories_au AFTER UPDATE OF content ON bot_memories BEGIN
					INSERT INTO bot_memories_fts(bot_memories_fts, rowid, content) VALUES ('delete', old.rowid_id, old.content);
					INSERT INTO bot_memories_fts(rowid, content) VALUES (new.rowid_id, new.content);
				END;
			`);
			if (hasLegacyTable) {
				this.#sql.exec("INSERT INTO bot_memories_fts(bot_memories_fts) VALUES('rebuild');");
			}
			this.#ftsAvailable = true;
		} catch {
			this.#ftsAvailable = false;
		}
	}

	add(
		input: CreateBotMemoryInput,
		now = Date.now(),
	): { item: BotMemoryItem; count: number; revision: number; deduplicated: boolean } {
		const scope = normalizeScope(input.scope);
		const scopeId = normalizeScopeId(scope, input.scopeId);
		const content = sanitizeMemoryContent(input.content);
		if (!content) throw new Error("Memory content cannot be empty.");
		const kind = normalizeKind(input.kind);
		const pinned = input.pinned === true;
		const author = (input.author?.trim() || "bot").slice(0, 80);
		const sourceRunId = input.sourceRunId ?? null;

		this.#sql.exec("BEGIN IMMEDIATE");
		try {
			const existingRows = this.#sql.all<MemoryRow>(
				"SELECT * FROM bot_memories WHERE scope = ? AND scope_id = ? ORDER BY updated_at DESC",
				scope,
				scopeId,
			);
			const dedupKey = normalizedDedupKey(content);
			const duplicate = existingRows.find(row => normalizedDedupKey(row.content) === dedupKey);
			if (duplicate) {
				const nextPinned = duplicate.pinned === 1 || pinned ? 1 : 0;
				const nextKind = input.kind ? kind : duplicate.kind;
				this.#sql.run(
					"UPDATE bot_memories SET content = ?, kind = ?, pinned = ?, updated_at = ? WHERE id = ?",
					content,
					nextKind,
					nextPinned,
					now,
					duplicate.id,
				);
				const updated = this.get(duplicate.id)!;
				const cntRow = this.#sql.get<{ cnt: number }>(
					"SELECT COUNT(*) AS cnt FROM bot_memories WHERE scope = ? AND scope_id = ?",
					scope,
					scopeId,
				);
				this.#sql.exec("COMMIT");
				this.#revision += 1;
				return {
					item: updated,
					count: Number(cntRow?.cnt ?? existingRows.length),
					revision: this.#revision,
					deduplicated: true,
				};
			}

			const item: BotMemoryItem = {
				id: randomUUID(),
				scope,
				scopeId,
				content,
				kind,
				pinned,
				author,
				sourceRunId,
				createdAt: now,
				updatedAt: now,
			};
			this.#sql.run(
				`INSERT INTO bot_memories(id, scope, scope_id, content, kind, pinned, author, source_run_id, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				item.id,
				item.scope,
				item.scopeId,
				item.content,
				item.kind,
				item.pinned ? 1 : 0,
				item.author,
				item.sourceRunId,
				item.createdAt,
				item.updatedAt,
			);

			// Soft cap: prune only oldest non-pinned entries beyond softCapPerScope. Pinned items are NEVER evicted.
			this.#sql.run(
				`DELETE FROM bot_memories
				WHERE scope = ? AND scope_id = ? AND pinned = 0 AND id NOT IN (
					SELECT id FROM bot_memories
					WHERE scope = ? AND scope_id = ? AND pinned = 0
					ORDER BY updated_at DESC, rowid_id DESC
					LIMIT ?
				)`,
				scope,
				scopeId,
				scope,
				scopeId,
				this.#softCapPerScope,
			);

			const cntRow = this.#sql.get<{ cnt: number }>(
				"SELECT COUNT(*) AS cnt FROM bot_memories WHERE scope = ? AND scope_id = ?",
				scope,
				scopeId,
			);
			this.#sql.exec("COMMIT");
			this.#revision += 1;
			return { item, count: Number(cntRow?.cnt ?? 1), revision: this.#revision, deduplicated: false };
		} catch (err) {
			try {
				this.#sql.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw err;
		}
	}

	get(id: string): BotMemoryItem | null {
		const row = this.#sql.get<MemoryRow>("SELECT * FROM bot_memories WHERE id = ?", id);
		return row ? rowToItem(row) : null;
	}

	update(id: string, patch: UpdateBotMemoryInput, now = Date.now()): BotMemoryItem | null {
		const current = this.get(id);
		if (!current) return null;
		const content = patch.content !== undefined ? sanitizeMemoryContent(patch.content) : current.content;
		if (!content) throw new Error("Memory content cannot be empty.");
		const kind = patch.kind !== undefined ? normalizeKind(patch.kind) : current.kind;
		const pinned = patch.pinned !== undefined ? Boolean(patch.pinned) : current.pinned;
		this.#sql.run(
			"UPDATE bot_memories SET content = ?, kind = ?, pinned = ?, updated_at = ? WHERE id = ?",
			content,
			kind,
			pinned ? 1 : 0,
			now,
			id,
		);
		this.#revision += 1;
		return this.get(id);
	}

	remove(id: string): boolean {
		const res = this.#sql.run("DELETE FROM bot_memories WHERE id = ?", id);
		if (res.changes > 0) this.#revision += 1;
		return res.changes > 0;
	}

	deleteScope(scope: BotMemoryScope, scopeId: string): number {
		const normScope = normalizeScope(scope);
		const normId = normalizeScopeId(normScope, scopeId);
		const res = this.#sql.run("DELETE FROM bot_memories WHERE scope = ? AND scope_id = ?", normScope, normId);
		if (res.changes > 0) this.#revision += 1;
		return res.changes;
	}

	list(filter?: { scope?: BotMemoryScope; scopeId?: string; query?: string; limit?: number }): BotMemoryItem[] {
		const limit = clampLimit(filter?.limit, 100, 1, 500);
		const query = filter?.query?.trim();
		const hasExplicitScopeId = typeof filter?.scopeId === "string" && filter.scopeId.trim().length > 0;
		if (filter?.scope) {
			const normScope = normalizeScope(filter.scope);
			const filterByScopeId = normScope === "user" || normScope === "team" || hasExplicitScopeId;
			if (filterByScopeId) {
				const normId = normalizeScopeId(normScope, filter.scopeId ?? "global");
				if (query) {
					return this.search([{ scope: normScope, scopeId: normId }], query, limit);
				}
				const rows = this.#sql.all<MemoryRow>(
					"SELECT * FROM bot_memories WHERE scope = ? AND scope_id = ? ORDER BY pinned DESC, updated_at DESC LIMIT ?",
					normScope,
					normId,
					limit,
				);
				return rows.map(rowToItem);
			}
			if (query) {
				const like = `%${escapeLikePattern(query)}%`;
				const rows = this.#sql.all<MemoryRow>(
					"SELECT * FROM bot_memories WHERE scope = ? AND content LIKE ? ESCAPE '\\' ORDER BY pinned DESC, updated_at DESC LIMIT ?",
					normScope,
					like,
					limit,
				);
				return rows.map(rowToItem);
			}
			const rows = this.#sql.all<MemoryRow>(
				"SELECT * FROM bot_memories WHERE scope = ? ORDER BY pinned DESC, updated_at DESC LIMIT ?",
				normScope,
				limit,
			);
			return rows.map(rowToItem);
		}
		if (query) {
			const like = `%${escapeLikePattern(query)}%`;
			const rows = this.#sql.all<MemoryRow>(
				"SELECT * FROM bot_memories WHERE content LIKE ? ESCAPE '\\' ORDER BY pinned DESC, updated_at DESC LIMIT ?",
				like,
				limit,
			);
			return rows.map(rowToItem);
		}
		const rows = this.#sql.all<MemoryRow>(
			"SELECT * FROM bot_memories ORDER BY pinned DESC, updated_at DESC LIMIT ?",
			limit,
		);
		return rows.map(rowToItem);
	}

	search(scopes: readonly BotMemoryScopeRef[], query: string, limit = 12, now = Date.now()): BotMemoryItem[] {
		const cleanScopes = scopes.map(ref => ({
			scope: normalizeScope(ref.scope),
			scopeId: normalizeScopeId(normalizeScope(ref.scope), ref.scopeId),
		}));
		if (cleanScopes.length === 0) return [];
		const safeLimit = clampLimit(limit, 12, 1, 100);
		const whereClause = cleanScopes.map(() => "(m.scope = ? AND m.scope_id = ?)").join(" OR ");
		const scopeParams = cleanScopes.flatMap(ref => [ref.scope, ref.scopeId]);

		const trimmed = query.trim();
		if (!trimmed) {
			const rows = this.#sql.all<MemoryRow>(
				`SELECT m.* FROM bot_memories m WHERE ${whereClause} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT ?`,
				...scopeParams,
				safeLimit,
			);
			return rows.map(rowToItem);
		}

		const scored = new Map<string, { item: BotMemoryItem; score: number }>();

		if (this.#ftsAvailable) {
			const ftsExpr = buildFtsQuery(trimmed);
			if (ftsExpr) {
				try {
					const rows = this.#sql.all<MemoryRow>(
						`SELECT m.*, bm25(bot_memories_fts) AS rank
						FROM bot_memories_fts f
						JOIN bot_memories m ON m.rowid_id = f.rowid
						WHERE bot_memories_fts MATCH ? AND (${whereClause})
						ORDER BY rank ASC
						LIMIT ?`,
						ftsExpr,
						...scopeParams,
						safeLimit * 3,
					);
					for (const row of rows) {
						const item = rowToItem(row);
						scored.set(item.id, { item, score: scoreMemoryCandidate(item, row.rank, now) });
					}
				} catch {
					// Fall through to LIKE fallback on malformed FTS syntax.
				}
			}
		}

		// CJK substring fallback & low-recall supplement (unicode61 does not segment Chinese/Japanese/Korean phrases).
		if (scored.size < safeLimit || CJK_RE.test(trimmed)) {
			const terms = trimmed
				.split(/\s+/)
				.map(t => t.trim())
				.filter(t => t.length >= 2)
				.slice(0, 6);
			const likeTerms = terms.length > 0 ? terms : [trimmed];
			const likeClause = likeTerms.map(() => "m.content LIKE ? ESCAPE '\\'").join(" OR ");
			const likeParams = likeTerms.map(t => `%${escapeLikePattern(t)}%`);
			const fallbackRows = this.#sql.all<MemoryRow>(
				`SELECT m.* FROM bot_memories m
				WHERE (${whereClause}) AND (${likeClause})
				ORDER BY m.pinned DESC, m.updated_at DESC
				LIMIT ?`,
				...scopeParams,
				...likeParams,
				safeLimit * 2,
			);
			for (const row of fallbackRows) {
				if (scored.has(row.id)) continue;
				const item = rowToItem(row);
				scored.set(item.id, { item, score: scoreMemoryCandidate(item, -1.5, now) });
			}
		}

		return [...scored.values()]
			.sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
			.slice(0, safeLimit)
			.map(entry => entry.item);
	}

	pinnedSummary(scopes: readonly BotMemoryScopeRef[], maxChars = 3_000): string {
		const cleanScopes = scopes.map(ref => ({
			scope: normalizeScope(ref.scope),
			scopeId: normalizeScopeId(normalizeScope(ref.scope), ref.scopeId),
		}));
		if (cleanScopes.length === 0) return "";
		const whereClause = cleanScopes.map(() => "(scope = ? AND scope_id = ?)").join(" OR ");
		const scopeParams = cleanScopes.flatMap(ref => [ref.scope, ref.scopeId]);
		const pinnedRows = this.#sql.all<MemoryRow>(
			`SELECT * FROM bot_memories WHERE pinned = 1 AND (${whereClause}) ORDER BY updated_at DESC LIMIT 60`,
			...scopeParams,
		);
		const rows =
			pinnedRows.length > 0
				? pinnedRows
				: this.#sql.all<MemoryRow>(
						`SELECT * FROM bot_memories WHERE ${whereClause} ORDER BY updated_at DESC LIMIT 12`,
						...scopeParams,
					);
		const lines: string[] = [];
		let totalChars = 0;
		for (const row of rows) {
			const line = `- [${row.scope}/${row.kind}] ${row.content}`;
			if (totalChars + line.length + 1 > maxChars) break;
			lines.push(line);
			totalChars += line.length + 1;
		}
		return lines.join("\n");
	}

	updatedSince(scopes: readonly BotMemoryScopeRef[], sinceMs: number, limit = 15): BotMemoryItem[] {
		if (sinceMs <= 0) return [];
		const cleanScopes = scopes.map(ref => ({
			scope: normalizeScope(ref.scope),
			scopeId: normalizeScopeId(normalizeScope(ref.scope), ref.scopeId),
		}));
		if (cleanScopes.length === 0) return [];
		const whereClause = cleanScopes.map(() => "(scope = ? AND scope_id = ?)").join(" OR ");
		const scopeParams = cleanScopes.flatMap(ref => [ref.scope, ref.scopeId]);
		const rows = this.#sql.all<MemoryRow>(
			`SELECT * FROM bot_memories WHERE updated_at > ? AND (${whereClause}) ORDER BY updated_at DESC LIMIT ?`,
			sinceMs,
			...scopeParams,
			Math.max(1, Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 15)),
		);
		return rows.map(rowToItem);
	}

	migrateLegacyRows(
		rows: ReadonlyArray<{
			scope: BotMemoryScope;
			scopeId: string;
			content: string;
			author: string;
			createdAt?: number;
		}>,
	): number {
		let imported = 0;
		for (const row of rows) {
			const cleaned = row.content
				.replace(/^\s*-\s*/, "")
				.replace(/\s*\[by:[^\]]*\]\s*$/i, "")
				.trim();
			if (!cleaned) continue;
			try {
				const res = this.add(
					{
						scope: row.scope,
						scopeId: row.scopeId,
						content: cleaned,
						kind: "fact",
						pinned: false,
						author: row.author || "legacy",
					},
					row.createdAt ?? Date.now(),
				);
				if (!res.deduplicated) imported += 1;
			} catch {
				// ignore empty/invalid legacy line
			}
		}
		return imported;
	}
}

/**
 * Format per-turn retrieved & freshly updated memories into a prompt-cache-neutral
 * `<memory-context>` block prepended to the user prompt (leaving system prompt prefix intact).
 */
export function formatLiveMemoryContext(
	recalled: readonly BotMemoryItem[],
	recentUpdates: readonly BotMemoryItem[],
	maxChars = 3_000,
): string {
	const seen = new Set<string>();
	const ordered: BotMemoryItem[] = [];
	for (const item of recentUpdates) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		ordered.push(item);
	}
	for (const item of recalled) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		ordered.push(item);
	}
	if (ordered.length === 0) return "";
	const lines: string[] = [];
	let total = 0;
	for (const item of ordered) {
		const tag = item.pinned ? `${item.scope}/${item.kind}/pinned` : `${item.scope}/${item.kind}`;
		const line = `- [${tag}] ${item.content}`;
		if (total + line.length + 1 > maxChars) break;
		lines.push(line);
		total += line.length + 1;
	}
	if (lines.length === 0) return "";
	return `<memory-context>\n${lines.join("\n")}\n</memory-context>\n\n`;
}

/**
 * Extract a concise operational takeaway from complex multi-step runs (>=3 tool calls)
 * without incurring an extra LLM call. Returns null for trivial/empty replies.
 */
export function extractComplexRunTakeaway(prompt: string, reply: string, toolNames: readonly string[]): string | null {
	if (toolNames.length < 3) return null;
	const cleanReply = reply.replace(/\s+/g, " ").trim();
	if (cleanReply.length < 24 || /^\[(?:pass|heartbeat_ok)\]$/i.test(cleanReply)) return null;
	const uniqueTools = [...new Set(toolNames)].slice(0, 4).join(", ");
	const cleanedPrompt = redactBotSecrets(
		safeSlice(
			prompt
				.replace(/<memory-context>[\s\S]*?<\/memory-context>/g, "")
				.replace(/\s+/g, " ")
				.trim(),
			4_096,
		),
	);
	const cleanedOutcome = redactBotSecrets(safeSlice(cleanReply, 4_096));
	const taskHint = safeSlice(cleanedPrompt, 90);
	const outcome = safeSlice(cleanedOutcome, 220);
	return safeSlice(redactBotSecrets(`Task "${taskHint}" (${uniqueTools}): ${outcome}`), 360);
}
