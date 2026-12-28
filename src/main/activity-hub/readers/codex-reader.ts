import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as zlib from "node:zlib";
import { resolveWithin } from "../../workspace-paths";
import type {
	ActivityDetail,
	ActivityDetailEntry,
	ActivityItem,
	ActivityReaderResult,
	ActivityReadOptions,
	ActivitySourceHealth,
	ActivitySourcesConfig,
} from "../types";
import { getTableColumns, openReadOnlySqlite } from "./sqlite-helper";

const MAX_FALLBACK_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL_READ_BYTES = 4 * 1024 * 1024;
const MAX_ROLLOUT_SCAN_DIRS = 2_000;
const DEFAULT_LIMIT = 25;

interface CodexThreadRow {
	id: string;
	rollout_path?: string | null;
	created_at?: number | string | null;
	created_at_ms?: number | string | null;
	updated_at?: number | string | null;
	updated_at_ms?: number | string | null;
	cwd?: string | null;
	title?: string | null;
	first_user_message?: string | null;
	archived?: number | boolean | null;
}

export function resolveCodexRoot(config: ActivitySourcesConfig): string {
	return path.resolve(config.codexRoot || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function isPermissionError(err: unknown): boolean {
	if (!err || typeof err !== "object" || !("code" in err)) return false;
	const code = (err as { code?: unknown }).code;
	return code === "EACCES" || code === "EPERM";
}

function isEnoent(err: unknown): boolean {
	if (!err || typeof err !== "object" || !("code" in err)) return false;
	return (err as { code?: unknown }).code === "ENOENT";
}

function parseTimestampMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value < 10_000_000_000 ? value * 1000 : value;
	}
	if (typeof value === "string" && value.trim()) {
		const num = Number(value);
		if (Number.isFinite(num) && num > 0) return num < 10_000_000_000 ? num * 1000 : num;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function cleanLine(text: string, maxLen: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxLen) return collapsed;
	return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function parseJsonObject(line: string): Record<string, unknown> | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function findLatestCodexStateDb(root: string): Promise<string | null> {
	const searchDirs = [root, path.join(root, "sqlite")];
	const candidates: Array<{ fullPath: string; version: number; mtimeMs: number }> = [];

	for (const dir of searchDirs) {
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			const match = /^state_(\d+)\.sqlite$/.exec(name);
			if (!match) continue;
			const fullPath = path.join(dir, name);
			const mtimeMs = await fs
				.stat(fullPath)
				.then(st => (st.isFile() ? st.mtimeMs : -1))
				.catch(() => -1);
			if (mtimeMs < 0) continue;
			candidates.push({ fullPath, version: Number(match[1]), mtimeMs });
		}
	}

	candidates.sort((a, b) => b.version - a.version || b.mtimeMs - a.mtimeMs);
	return candidates[0]?.fullPath ?? null;
}

function queryCodexThreads(dbPath: string, fetchLimit: number): CodexThreadRow[] | null {
	let db: DatabaseSync | null = null;
	try {
		db = openReadOnlySqlite(dbPath, 2000);
		const cols = getTableColumns(db, "threads");
		if (!cols.has("id")) return null;
		const wanted = [
			"id",
			"rollout_path",
			"created_at",
			"created_at_ms",
			"updated_at",
			"updated_at_ms",
			"cwd",
			"title",
			"first_user_message",
			"archived",
		];
		const selectCols = wanted.filter(c => cols.has(c));
		const whereClause = cols.has("archived") ? " WHERE COALESCE(archived, 0) = 0" : "";
		const orderCol = cols.has("updated_at_ms")
			? "updated_at_ms"
			: cols.has("updated_at")
				? "updated_at"
				: cols.has("created_at_ms")
					? "created_at_ms"
					: cols.has("created_at")
						? "created_at"
						: "rowid";
		const sql = `SELECT ${selectCols.join(", ")} FROM threads${whereClause} ORDER BY ${orderCol} DESC LIMIT ?`;
		return db.prepare(sql).all(fetchLimit) as unknown as CodexThreadRow[];
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			// ignore close failure
		}
	}
}

async function resolveExistingRolloutWithin(root: string, candidatePath: string): Promise<string | null> {
	const jailed = resolveWithin(root, candidatePath);
	if (jailed) {
		const exists = await fs
			.stat(jailed)
			.then(st => st.isFile())
			.catch(() => false);
		if (exists) return jailed;
		if (!jailed.endsWith(".zst")) {
			const zstCandidate = resolveWithin(root, `${jailed}.zst`);
			if (zstCandidate) {
				const zstExists = await fs
					.stat(zstCandidate)
					.then(st => st.isFile())
					.catch(() => false);
				if (zstExists) return zstCandidate;
			}
		}
	}
	return null;
}

export async function findCodexRolloutForId(root: string, id: string): Promise<string | null> {
	const dbPath = await findLatestCodexStateDb(root);
	if (dbPath) {
		let db: DatabaseSync | null = null;
		try {
			db = openReadOnlySqlite(dbPath, 2000);
			const cols = getTableColumns(db, "threads");
			if (cols.has("id") && cols.has("rollout_path")) {
				const row = db.prepare("SELECT rollout_path FROM threads WHERE id = ? LIMIT 1").get(id) as
					| { rollout_path?: unknown }
					| undefined;
				if (typeof row?.rollout_path === "string" && row.rollout_path.trim()) {
					const rawPath = row.rollout_path.trim();
					const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath);
					const resolved = await resolveExistingRolloutWithin(root, candidate);
					if (resolved) return resolved;
				}
			}
		} catch {
			// ignore
		} finally {
			try {
				db?.close();
			} catch {
				// ignore
			}
		}
	}

	// Fallback: scan newest-first across sessions/, .sessions/, and archived_sessions/.
	const rootSubdirs = ["sessions", ".sessions", "archived_sessions"];
	let visited = 0;
	let zstFallback: string | null = null;

	for (const sub of rootSubdirs) {
		if (visited >= MAX_ROLLOUT_SCAN_DIRS) break;
		const stack = [path.join(root, sub)];
		while (stack.length > 0 && visited < MAX_ROLLOUT_SCAN_DIRS) {
			const dir = stack.pop()!;
			visited++;
			const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
			const childDirs: string[] = [];

			for (const entry of entries) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					childDirs.push(entry.name);
				} else if (entry.isFile() && entry.name.includes(id)) {
					if (entry.name.endsWith(".jsonl")) {
						const jailed = resolveWithin(root, full);
						if (jailed) return jailed;
					} else if (entry.name.endsWith(".jsonl.zst") && !zstFallback) {
						const jailed = resolveWithin(root, full);
						if (jailed) zstFallback = jailed;
					}
				}
			}

			// Push ascending so LIFO pop visits newest year/month/day subdirectories first.
			childDirs.sort((a, b) => a.localeCompare(b));
			for (const name of childDirs) {
				stack.push(path.join(dir, name));
			}
		}
	}
	return zstFallback;
}

async function readTailJsonl(filePath: string): Promise<Record<string, unknown>[]> {
	try {
		const st = await fs.stat(filePath);
		if (!st.isFile() || st.size === 0) return [];
		const readLen = Math.min(st.size, MAX_FALLBACK_BYTES);
		const offset = Math.max(0, st.size - readLen);
		const fh = await fs.open(filePath, "r");
		let raw: string;
		try {
			const buf = Buffer.alloc(readLen);
			const { bytesRead } = await fh.read(buf, 0, readLen, offset);
			raw = buf.subarray(0, bytesRead).toString("utf8");
		} finally {
			await fh.close();
		}
		const lines = offset > 0 ? raw.split("\n").slice(1) : raw.split("\n");
		const out: Record<string, unknown>[] = [];
		for (const line of lines) {
			const parsed = parseJsonObject(line);
			if (parsed) out.push(parsed);
		}
		return out;
	} catch {
		return [];
	}
}

async function readCodexFallbackItems(root: string, options: ActivityReadOptions): Promise<ActivityItem[]> {
	const [indexRows, historyRows] = await Promise.all([
		readTailJsonl(path.join(root, "session_index.jsonl")),
		readTailJsonl(path.join(root, "history.jsonl")),
	]);

	const byId = new Map<
		string,
		{
			id: string;
			title?: string;
			firstMessage?: string;
			cwd?: string;
			createdMs: number;
			updatedMs: number;
		}
	>();

	for (const rec of indexRows) {
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		if (!id) continue;
		const updatedMs = parseTimestampMs(rec.updated_at ?? rec.timestamp) ?? Date.now();
		const title = typeof rec.thread_name === "string" && rec.thread_name.trim() ? rec.thread_name.trim() : undefined;
		const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
		const existing = byId.get(id);
		if (!existing) {
			byId.set(id, { id, title, cwd, createdMs: updatedMs, updatedMs });
		} else {
			if (title) existing.title = title;
			if (cwd) existing.cwd = cwd;
			existing.updatedMs = Math.max(existing.updatedMs, updatedMs);
			existing.createdMs = Math.min(existing.createdMs, updatedMs);
		}
	}

	for (const rec of historyRows) {
		const id =
			typeof rec.session_id === "string" ? rec.session_id.trim() : typeof rec.id === "string" ? rec.id.trim() : "";
		if (!id) continue;
		const ts = parseTimestampMs(rec.ts ?? rec.timestamp) ?? Date.now();
		const text =
			typeof rec.text === "string" ? rec.text.trim() : typeof rec.prompt === "string" ? rec.prompt.trim() : "";
		const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
		const existing = byId.get(id);
		if (!existing) {
			byId.set(id, {
				id,
				firstMessage: text ? cleanLine(text, 240) : undefined,
				cwd,
				createdMs: ts,
				updatedMs: ts,
			});
		} else {
			if (!existing.firstMessage && text) existing.firstMessage = cleanLine(text, 240);
			if (!existing.cwd && cwd) existing.cwd = cwd;
			existing.createdMs = Math.min(existing.createdMs, ts);
			existing.updatedMs = Math.max(existing.updatedMs, ts);
		}
	}

	const items: ActivityItem[] = [];
	for (const entry of byId.values()) {
		if (options.sinceMs !== undefined && entry.updatedMs < options.sinceMs) continue;
		const title = cleanLine(entry.title ?? entry.firstMessage ?? entry.id, 120);
		const summary = cleanLine(entry.firstMessage ?? entry.title ?? entry.id, 320);
		const project = entry.cwd ? path.basename(entry.cwd) || undefined : undefined;
		items.push({
			source: "codex",
			id: entry.id,
			title,
			summary,
			...(entry.cwd ? { cwd: entry.cwd } : {}),
			...(project ? { project } : {}),
			timestamp: new Date(entry.createdMs).toISOString(),
			updatedAt: new Date(entry.updatedMs).toISOString(),
			metadata: {
				threadId: entry.id,
				fromFallback: true,
			},
		});
	}

	items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	return items.slice(0, Math.max(1, options.limit ?? DEFAULT_LIMIT));
}

export async function readCodexActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.codex;
	const root = resolveCodexRoot(config);
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];

	try {
		await fs.access(root);
	} catch (err) {
		if (isPermissionError(err)) {
			const hint = `Grant read access to Codex directory (${root})`;
			return {
				items: [],
				warnings: [hint],
				health: {
					source: "codex",
					enabled,
					available: false,
					error: "Permission denied reading Codex directory",
					permissionHint: hint,
				},
			};
		}
		return {
			items: [],
			warnings,
			health: { source: "codex", enabled, available: false, itemCount: 0 },
		};
	}

	const stateDbPath = await findLatestCodexStateDb(root);
	if (stateDbPath) {
		const rows = queryCodexThreads(stateDbPath, Math.max(limit * 4, 100));
		if (rows !== null) {
			const items: ActivityItem[] = [];
			for (const row of rows) {
				if (!row.id) continue;
				const createdMs =
					parseTimestampMs(row.created_at_ms) ??
					parseTimestampMs(row.created_at) ??
					parseTimestampMs(row.updated_at_ms) ??
					parseTimestampMs(row.updated_at) ??
					Date.now();
				const updatedMs = parseTimestampMs(row.updated_at_ms) ?? parseTimestampMs(row.updated_at) ?? createdMs;
				if (options.sinceMs !== undefined && updatedMs < options.sinceMs) continue;

				const rawTitle = typeof row.title === "string" && row.title.trim() ? row.title.trim() : undefined;
				const firstMsg =
					typeof row.first_user_message === "string" && row.first_user_message.trim()
						? cleanLine(row.first_user_message, 280)
						: undefined;
				const cwd = typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : undefined;
				const project = cwd ? path.basename(cwd) || undefined : undefined;
				const title = cleanLine(rawTitle ?? firstMsg ?? row.id, 120);
				const summary = cleanLine(firstMsg ?? rawTitle ?? title, 320);

				let safeRelativeRollout: string | undefined;
				if (typeof row.rollout_path === "string" && row.rollout_path.trim()) {
					const rawRollout = row.rollout_path.trim();
					const candidate = path.isAbsolute(rawRollout) ? rawRollout : path.resolve(root, rawRollout);
					const jailed = resolveWithin(root, candidate);
					if (jailed) safeRelativeRollout = path.relative(root, jailed);
				}

				items.push({
					source: "codex",
					id: row.id,
					title,
					summary,
					...(cwd ? { cwd } : {}),
					...(project ? { project } : {}),
					timestamp: new Date(createdMs).toISOString(),
					updatedAt: new Date(updatedMs).toISOString(),
					metadata: {
						threadId: row.id,
						...(safeRelativeRollout ? { rolloutRelativePath: safeRelativeRollout } : {}),
					},
				});
				if (items.length >= limit) break;
			}

			return {
				items,
				warnings,
				health: {
					source: "codex",
					enabled,
					available: true,
					itemCount: rows.length,
				},
			};
		}
		warnings.push(`Could not read threads from ${path.basename(stateDbPath)}; falling back to JSONL index.`);
	}

	const fallbackItems = await readCodexFallbackItems(root, options);
	return {
		items: fallbackItems,
		warnings,
		health: {
			source: "codex",
			enabled,
			available: true,
			itemCount: fallbackItems.length,
		},
	};
}

function extractCodexContentText(value: unknown): string {
	if (typeof value === "string") return value.trim();
	if (!Array.isArray(value)) return "";
	const parts: string[] = [];
	for (const part of value) {
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		const type = typeof rec.type === "string" ? rec.type : "";
		if (
			(type === "input_text" || type === "output_text" || type === "text" || type === "Text" || !type) &&
			typeof rec.text === "string" &&
			rec.text.trim()
		) {
			parts.push(rec.text.trim());
		}
	}
	return parts.join("\n").trim();
}

function isCodexInjectedContext(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	if (/^<environment_context>[\s\S]*<\/environment_context>$/i.test(trimmed)) return true;
	if (/^<permissions instructions>[\s\S]*<\/permissions instructions>$/i.test(trimmed)) return true;
	if (/^<collaboration_mode>[\s\S]*<\/collaboration_mode>$/i.test(trimmed)) return true;
	if (/^#\s+AGENTS\.md\s+instructions\b/i.test(trimmed)) return true;
	return false;
}

function decompressZstdBounded(compressed: Buffer): Promise<Buffer | null> {
	if (typeof zlib.zstdDecompress !== "function") return Promise.resolve(null);
	const { promise, resolve } = Promise.withResolvers<Buffer | null>();
	zlib.zstdDecompress(compressed, { maxOutputLength: MAX_DETAIL_READ_BYTES }, (err, out) => {
		if (err) resolve(null);
		else resolve(out);
	});
	return promise;
}

async function readCodexRolloutContent(filePath: string): Promise<{
	raw: string;
	actualPath: string;
	mtimeMs: number;
	birthtimeMs: number;
	truncatedRead: boolean;
} | null> {
	let targetPath = filePath;
	let st: { size: number; mtimeMs: number; birthtimeMs: number; isFile(): boolean };
	try {
		st = await fs.stat(targetPath);
		if (!st.isFile()) return null;
	} catch (err) {
		if (!isEnoent(err) || filePath.endsWith(".zst")) return null;
		targetPath = `${filePath}.zst`;
		try {
			st = await fs.stat(targetPath);
			if (!st.isFile()) return null;
		} catch {
			return null;
		}
	}

	if (targetPath.endsWith(".zst")) {
		if (st.size === 0 || st.size > MAX_DETAIL_READ_BYTES) return null;
		try {
			const compressed = await fs.readFile(targetPath);
			const decompressed = await decompressZstdBounded(compressed);
			if (!decompressed) return null;
			return {
				raw: decompressed.toString("utf8"),
				actualPath: targetPath,
				mtimeMs: st.mtimeMs,
				birthtimeMs: st.birthtimeMs,
				truncatedRead: false,
			};
		} catch {
			return null;
		}
	}

	const readSize = Math.min(st.size, MAX_DETAIL_READ_BYTES);
	const fh = await fs.open(targetPath, "r");
	try {
		const buf = Buffer.alloc(readSize);
		const { bytesRead } = await fh.read(buf, 0, readSize, 0);
		return {
			raw: buf.subarray(0, bytesRead).toString("utf8"),
			actualPath: targetPath,
			mtimeMs: st.mtimeMs,
			birthtimeMs: st.birthtimeMs,
			truncatedRead: st.size > MAX_DETAIL_READ_BYTES,
		};
	} finally {
		await fh.close();
	}
}

export async function readCodexSessionDetail(filePath: string, maxChars = 16_000): Promise<ActivityDetail | null> {
	const loaded = await readCodexRolloutContent(filePath);
	if (!loaded) return null;
	const { raw, actualPath, mtimeMs, birthtimeMs, truncatedRead } = loaded;

	const records: Record<string, unknown>[] = [];
	const recordedPrompts = new Set<string>();
	for (const line of raw.split("\n")) {
		const rec = parseJsonObject(line);
		if (!rec) continue;
		records.push(rec);
		if (rec.type === "event_msg" && rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)) {
			const payload = rec.payload as Record<string, unknown>;
			if (payload.type === "user_message" && typeof payload.message === "string" && payload.message.trim()) {
				recordedPrompts.add(payload.message.trim());
			} else if (
				payload.type === "item_completed" &&
				payload.item &&
				typeof payload.item === "object" &&
				!Array.isArray(payload.item)
			) {
				const item = payload.item as Record<string, unknown>;
				if (item.type === "UserMessage") {
					const promptText = extractCodexContentText(item.content);
					if (promptText) recordedPrompts.add(promptText);
				}
			}
		}
	}

	let threadId = path.basename(actualPath).replace(/\.jsonl(?:\.zst)?$/i, "");
	let cwd: string | undefined;
	let createdMs = birthtimeMs > 0 ? birthtimeMs : mtimeMs;
	let modifiedMs = mtimeMs;
	let seenTs = false;
	const entries: ActivityDetailEntry[] = [];
	const seenCanonical = new Set<string>();

	const pushEntry = (role: "user" | "assistant", text: string, ts: number | null) => {
		const clean = text.trim();
		if (!clean) return;
		const dedupKey = `${role}:${clean}`;
		if (seenCanonical.has(dedupKey)) return;
		seenCanonical.add(dedupKey);
		if (ts !== null) {
			if (!seenTs) {
				createdMs = ts;
				seenTs = true;
			}
			modifiedMs = Math.max(modifiedMs, ts);
		}
		entries.push({
			role,
			text: clean,
			...(ts !== null ? { timestamp: new Date(ts).toISOString() } : {}),
		});
	};

	for (const rec of records) {
		const topType = typeof rec.type === "string" ? rec.type : "";
		const ts = parseTimestampMs(rec.timestamp);
		const payload =
			rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
				? (rec.payload as Record<string, unknown>)
				: null;

		if (topType === "session_meta" && payload) {
			if (typeof payload.id === "string" && payload.id.trim()) threadId = payload.id.trim();
			if (typeof payload.cwd === "string" && payload.cwd.trim()) cwd = payload.cwd.trim();
			const metaTs = parseTimestampMs(payload.timestamp) ?? ts;
			if (metaTs !== null) {
				createdMs = metaTs;
				seenTs = true;
			}
			continue;
		}

		if (topType === "response_item" && payload && payload.type === "message") {
			const role = payload.role === "user" ? "user" : payload.role === "assistant" ? "assistant" : null;
			if (!role) continue;
			const text = extractCodexContentText(payload.content);
			if (role === "user") {
				// Match Core CodexSessionStore: when the rollout records user_message / UserMessage
				// events, any other response_item user message is injected context (<environment_context>,
				// AGENTS.md, permissions instructions).
				if (recordedPrompts.size > 0) {
					if (!recordedPrompts.has(text)) continue;
				} else if (isCodexInjectedContext(text)) {
					continue;
				}
			}
			pushEntry(role, text, ts);
			continue;
		}

		if (topType === "event_msg" && payload) {
			const pType = typeof payload.type === "string" ? payload.type : "";
			if (pType === "user_message" && typeof payload.message === "string") {
				pushEntry("user", payload.message, ts);
			} else if (pType === "agent_message" && typeof payload.message === "string") {
				pushEntry("assistant", payload.message, ts);
			} else if (pType === "item_completed" && payload.item && typeof payload.item === "object") {
				const item = payload.item as Record<string, unknown>;
				if (item.type === "UserMessage") {
					pushEntry("user", extractCodexContentText(item.content), ts);
				} else if (item.type === "AgentMessage") {
					pushEntry("assistant", extractCodexContentText(item.content), ts);
				}
			}
			continue;
		}

		// Plain message record fallback.
		if (rec.role === "user" || rec.role === "assistant") {
			pushEntry(rec.role, extractCodexContentText(rec.content), ts);
		}
	}

	const firstUser = entries.find(e => e.role === "user")?.text;
	const title = cleanLine(firstUser ?? threadId, 120);
	const formatted: string[] = [];
	let totalChars = 0;
	let truncated = false;
	for (const entry of entries) {
		const prefix = entry.role === "user" ? "User" : "Assistant";
		const chunk = `[${prefix}] ${entry.text}`;
		if (totalChars + chunk.length + 2 > maxChars) {
			const remaining = maxChars - totalChars - 24;
			if (remaining > 40) formatted.push(`${chunk.slice(0, remaining).trimEnd()}…`);
			truncated = true;
			break;
		}
		formatted.push(chunk);
		totalChars += chunk.length + 2;
	}
	if (truncated) formatted.push("… [truncated]");

	const project = cwd ? path.basename(cwd) || undefined : undefined;
	return {
		source: "codex",
		id: threadId,
		title,
		summary: cleanLine(firstUser || entries[0]?.text || title, 320),
		...(cwd ? { cwd } : {}),
		...(project ? { project } : {}),
		timestamp: new Date(createdMs).toISOString(),
		updatedAt: new Date(modifiedMs).toISOString(),
		content: formatted.join("\n\n"),
		entries,
		metadata: {
			filePath: actualPath,
			threadId,
			turnCount: entries.length,
			...(truncatedRead ? { truncatedRead: true } : {}),
		},
	};
}

export async function checkCodexHealth(config: ActivitySourcesConfig): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.codex;
	const root = resolveCodexRoot(config);
	try {
		await fs.access(root);
		const dbPath = await findLatestCodexStateDb(root);
		if (dbPath) {
			const rows = queryCodexThreads(dbPath, 100);
			if (rows !== null) {
				return { source: "codex", enabled, available: true, itemCount: rows.length };
			}
		}
		const fallback = await readCodexFallbackItems(root, { limit: 100 });
		return { source: "codex", enabled, available: true, itemCount: fallback.length };
	} catch (err) {
		if (isPermissionError(err)) {
			return {
				source: "codex",
				enabled,
				available: false,
				error: "Permission denied reading Codex directory",
				permissionHint: `Grant read access to Codex directory (${root})`,
			};
		}
		if (isEnoent(err)) {
			return { source: "codex", enabled, available: false, itemCount: 0 };
		}
		return {
			source: "codex",
			enabled,
			available: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
