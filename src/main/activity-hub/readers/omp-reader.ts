import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
	ActivityDetail,
	ActivityDetailEntry,
	ActivityItem,
	ActivityReaderResult,
	ActivityReadOptions,
	ActivitySourceHealth,
	ActivitySourcesConfig,
	ActivityStatsSummary,
} from "../types";
import { scanJsonlHeadTail } from "./jsonl-scan";
import { getTableColumns, openReadOnlySqlite } from "./sqlite-helper";

const MAX_DETAIL_READ_BYTES = 4 * 1024 * 1024;
const SCAN_CONCURRENCY = 16;
const DEFAULT_LIMIT = 25;

interface OmpHistoryEnrichment {
	titles: Map<string, string>;
	recaps: Map<string, string>;
}

interface ParsedOmpHeadTail {
	id: string;
	title?: string;
	cwd?: string;
	firstMessage?: string;
	lastAssistant?: string;
	model?: string;
	createdMs: number;
	modifiedMs: number;
}

interface CandidateSessionFile {
	filePath: string;
	relativePath: string;
	mtimeMs: number;
	birthtimeMs: number;
	size: number;
}

export function resolveOmpAgentDir(config: ActivitySourcesConfig): string {
	return path.resolve(
		config.ompAgentDir || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omp", "agent"),
	);
}

export function resolveOmpSessionsDir(config: ActivitySourcesConfig): string {
	return path.join(resolveOmpAgentDir(config), "sessions");
}

export function resolveOmpStatsDbPath(config: ActivitySourcesConfig): string {
	if (config.ompStatsDbPath) return path.resolve(config.ompStatsDbPath);
	const agentDir = config.ompAgentDir || process.env.PI_CODING_AGENT_DIR;
	if (agentDir) return path.join(path.dirname(path.resolve(agentDir)), "stats.db");
	return path.join(os.homedir(), ".omp", "stats.db");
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

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		}
	}
	return parts.join("\n").trim();
}

function projectFromCwd(cwd: string | undefined): string | undefined {
	if (!cwd) return undefined;
	const name = path.basename(cwd);
	return name || undefined;
}

async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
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
					const idx = cursor++;
					results[idx] = await worker(items[idx]!);
				}
			})(),
		);
	}
	await Promise.all(lanes);
	return results;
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

async function parseOmpHeadTail(candidate: CandidateSessionFile): Promise<ParsedOmpHeadTail | null> {
	if (candidate.size === 0) return null;

	let id: string | undefined;
	let hasSessionHeader = false;
	let headTitle: string | undefined;
	let tailTitle: string | undefined;
	let cwd: string | undefined;
	let firstMessage: string | undefined;
	let lastAssistant: string | undefined;
	let headModel: string | undefined;
	let tailModel: string | undefined;
	let headerCreatedMs: number | null = null;
	let lastActivityMs: number | null = null;

	await scanJsonlHeadTail(candidate.filePath, candidate.size, {
		onHeadLine: line => {
			const entry = parseJsonObject(line);
			if (!entry) return;
			const type = typeof entry.type === "string" ? entry.type : "";
			if ((type === "title" || type === "title_change") && typeof entry.title === "string" && entry.title.trim()) {
				headTitle = entry.title.trim();
			} else if (type === "session") {
				hasSessionHeader = true;
				if (typeof entry.id === "string" && entry.id.trim()) id = entry.id.trim();
				if (typeof entry.cwd === "string" && entry.cwd.trim()) cwd = entry.cwd.trim();
				if (!headTitle && typeof entry.title === "string" && entry.title.trim()) headTitle = entry.title.trim();
				headerCreatedMs ??= parseTimestampMs(entry.timestamp);
			} else if (type === "model_change" && typeof entry.model === "string" && entry.model.trim()) {
				headModel = entry.model.trim();
			} else if (type === "session_init" && !firstMessage && typeof entry.task === "string" && entry.task.trim()) {
				firstMessage = cleanLine(entry.task, 240);
			} else if (type === "message" && entry.message && typeof entry.message === "object") {
				const msg = entry.message as Record<string, unknown>;
				const role = typeof msg.role === "string" ? msg.role : "";
				if (role === "user" && !firstMessage) {
					const text = extractTextFromContent(msg.content);
					if (text) firstMessage = cleanLine(text, 240);
				} else if (role === "assistant") {
					if (typeof msg.model === "string" && msg.model.trim()) {
						headModel =
							typeof msg.provider === "string" && msg.provider.trim()
								? `${msg.provider.trim()}/${msg.model.trim()}`
								: msg.model.trim();
					}
				}
			}
		},
		isHeadSatisfied: () => Boolean(hasSessionHeader && firstMessage),
		onTailLines: tailLines => {
			tailTitle = undefined;
			tailModel = undefined;
			lastAssistant = undefined;
			lastActivityMs = null;

			for (const line of tailLines) {
				const entry = parseJsonObject(line);
				if (!entry) continue;
				const type = typeof entry.type === "string" ? entry.type : "";
				const ts = parseTimestampMs(entry.timestamp);
				if (type === "title" || type === "title_change") {
					if (typeof entry.title === "string" && entry.title.trim()) tailTitle = entry.title.trim();
				} else if (type === "model_change" && typeof entry.model === "string" && entry.model.trim()) {
					tailModel = entry.model.trim();
				} else if (type === "message" && entry.message && typeof entry.message === "object") {
					const msg = entry.message as Record<string, unknown>;
					const msgTs = parseTimestampMs(msg.timestamp) ?? ts;
					if (msgTs !== null) lastActivityMs = Math.max(lastActivityMs ?? 0, msgTs);
					if (msg.role === "assistant") {
						const text = extractTextFromContent(msg.content);
						if (text) lastAssistant = cleanLine(text, 240);
						if (typeof msg.model === "string" && msg.model.trim()) {
							tailModel =
								typeof msg.provider === "string" && msg.provider.trim()
									? `${msg.provider.trim()}/${msg.model.trim()}`
									: msg.model.trim();
						}
					}
				} else if (ts !== null && (type === "turn_end" || type === "agent_end" || type === "custom_message")) {
					lastActivityMs = Math.max(lastActivityMs ?? 0, ts);
				}
			}
		},
		isTailSatisfied: () => Boolean(lastAssistant && lastActivityMs !== null),
	});

	const title = tailTitle ?? headTitle;
	const model = tailModel ?? headModel;
	const birthMs = Number.isFinite(candidate.birthtimeMs) && candidate.birthtimeMs > 0 ? candidate.birthtimeMs : null;
	const createdMs = headerCreatedMs ?? birthMs ?? candidate.mtimeMs;
	const modifiedMs = lastActivityMs ?? headerCreatedMs ?? candidate.mtimeMs;
	const resolvedId = id || path.basename(candidate.filePath, ".jsonl") || candidate.relativePath;

	// Never drop a valid session that has a real session header (`id` + `cwd`) even if
	// an oversized prelude pushed the first user prompt past the head scan cap.
	if (!firstMessage && !title && !lastAssistant && !(id && cwd)) return null;

	return {
		id: resolvedId,
		title,
		cwd,
		firstMessage,
		lastAssistant,
		model,
		createdMs,
		modifiedMs,
	};
}

function readHistoryDb(agentDirPath: string): OmpHistoryEnrichment {
	const titles = new Map<string, string>();
	const recaps = new Map<string, string>();
	const dbPath = path.join(agentDirPath, "history.db");
	let db: DatabaseSync | null = null;
	try {
		db = openReadOnlySqlite(dbPath, 2000);
		const titleCols = getTableColumns(db, "session_titles");
		if (titleCols.has("session_id") && titleCols.has("title")) {
			const rows = db
				.prepare(
					"SELECT session_id, title FROM session_titles WHERE typeof(session_id) = 'text' AND typeof(title) = 'text'",
				)
				.all() as Array<{ session_id: string; title: string }>;
			for (const row of rows) {
				const clean = row.title.trim();
				if (row.session_id && clean) titles.set(row.session_id, clean);
			}
		}

		const recapCols = getTableColumns(db, "session_recaps");
		if (recapCols.has("session_id") && recapCols.has("recap")) {
			const orderClause = recapCols.has("created_at") ? " ORDER BY created_at DESC, id DESC" : "";
			const rows = db
				.prepare(
					`SELECT session_id, recap FROM session_recaps WHERE typeof(session_id) = 'text' AND typeof(recap) = 'text'${orderClause}`,
				)
				.all() as Array<{ session_id: string; recap: string }>;
			for (const row of rows) {
				const clean = row.recap.trim();
				if (row.session_id && clean && !recaps.has(row.session_id)) {
					recaps.set(row.session_id, cleanLine(clean, 300));
				}
			}
		}
	} catch {
		// history.db is optional enrichment; ignore missing or locked DB.
	} finally {
		try {
			db?.close();
		} catch {
			// ignore close failure
		}
	}
	return { titles, recaps };
}

function readStatsDbSummary(statsDbPath: string, sinceMs?: number): ActivityStatsSummary | undefined {
	let db: DatabaseSync | null = null;
	try {
		db = openReadOnlySqlite(statsDbPath, 2000);
		const summary: ActivityStatsSummary = {};
		let hasData = false;

		const msgCols = getTableColumns(db, "messages");
		if (msgCols.has("session_file") && msgCols.has("timestamp")) {
			const where = sinceMs !== undefined ? "WHERE timestamp >= ?" : "";
			const params = sinceMs !== undefined ? [sinceMs] : [];
			const totals = db
				.prepare(`SELECT COUNT(DISTINCT session_file) AS sessions, COUNT(*) AS messages FROM messages ${where}`)
				.get(...params) as { sessions?: unknown; messages?: unknown } | undefined;
			if (totals) {
				summary.totalSessions = Number(totals.sessions ?? 0);
				summary.totalMessages = Number(totals.messages ?? 0);
				hasData = true;
			}
			if (msgCols.has("model")) {
				const modelRows = db
					.prepare(
						`SELECT model, COUNT(*) AS count FROM messages ${where} GROUP BY model ORDER BY count DESC LIMIT 5`,
					)
					.all(...params) as Array<{ model?: unknown; count?: unknown }>;
				summary.topModels = modelRows
					.filter((r): r is { model: string; count: number } => typeof r.model === "string" && r.model.length > 0)
					.map(r => ({ model: r.model, count: Number(r.count ?? 0) }));
			}
			if (msgCols.has("stop_reason")) {
				const errWhere =
					sinceMs !== undefined ? "WHERE stop_reason = 'error' AND timestamp >= ?" : "WHERE stop_reason = 'error'";
				const msgErr = db.prepare(`SELECT COUNT(*) AS count FROM messages ${errWhere}`).get(...params) as
					| { count?: unknown }
					| undefined;
				summary.errorCount = (summary.errorCount ?? 0) + Number(msgErr?.count ?? 0);
			}
		}

		const toolCols = getTableColumns(db, "tool_calls");
		if (toolCols.has("is_error") && toolCols.has("timestamp")) {
			const where = sinceMs !== undefined ? "WHERE is_error = 1 AND timestamp >= ?" : "WHERE is_error = 1";
			const params = sinceMs !== undefined ? [sinceMs] : [];
			const errRow = db.prepare(`SELECT COUNT(*) AS count FROM tool_calls ${where}`).get(...params) as
				| { count?: unknown }
				| undefined;
			if (errRow) {
				summary.errorCount = (summary.errorCount ?? 0) + Number(errRow.count ?? 0);
				hasData = true;
			}
		}

		return hasData ? summary : undefined;
	} catch {
		return undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// ignore close failure
		}
	}
}

async function listOmpSessionFiles(
	sessionsDir: string,
): Promise<{ files: CandidateSessionFile[]; permissionError: boolean }> {
	const rawPaths: Array<{ filePath: string; relativePath: string }> = [];
	let topEntries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
	try {
		topEntries = await fs.readdir(sessionsDir, { withFileTypes: true });
	} catch (err) {
		if (isPermissionError(err)) return { files: [], permissionError: true };
		return { files: [], permissionError: false };
	}

	for (const entry of topEntries) {
		const fullPath = path.join(sessionsDir, entry.name);
		if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			rawPaths.push({ filePath: fullPath, relativePath: entry.name });
		} else if (entry.isDirectory()) {
			const children = await fs.readdir(fullPath, { withFileTypes: true }).catch(() => []);
			for (const child of children) {
				if (child.isFile() && child.name.endsWith(".jsonl")) {
					rawPaths.push({
						filePath: path.join(fullPath, child.name),
						relativePath: path.posix.join(entry.name, child.name),
					});
				}
			}
		}
	}

	const stated = await mapConcurrent(rawPaths, SCAN_CONCURRENCY, async item => {
		try {
			const st = await fs.stat(item.filePath);
			if (!st.isFile() || st.size === 0) return null;
			return {
				filePath: item.filePath,
				relativePath: item.relativePath,
				mtimeMs: st.mtimeMs,
				birthtimeMs: st.birthtimeMs,
				size: st.size,
			} satisfies CandidateSessionFile;
		} catch {
			return null;
		}
	});

	const files = stated.filter((f): f is CandidateSessionFile => f !== null);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return { files, permissionError: false };
}

export async function readOmpActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.omp;
	const agentDir = resolveOmpAgentDir(config);
	const sessionsDir = resolveOmpSessionsDir(config);
	const statsDbPath = resolveOmpStatsDbPath(config);
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];

	const { files, permissionError } = await listOmpSessionFiles(sessionsDir);
	if (permissionError) {
		const hint = `Grant read access to OMP sessions directory (${sessionsDir})`;
		return {
			items: [],
			warnings: [hint],
			health: {
				source: "omp",
				enabled,
				available: false,
				error: "Permission denied reading OMP sessions",
				permissionHint: hint,
			},
		};
	}

	const dirExists =
		files.length > 0 ||
		(await fs
			.stat(sessionsDir)
			.then(st => st.isDirectory())
			.catch(() => false));

	const statsSummary = readStatsDbSummary(statsDbPath, options.sinceMs);

	if (!dirExists) {
		return {
			items: [],
			warnings,
			...(statsSummary ? { statsSummary } : {}),
			health: {
				source: "omp",
				enabled,
				available: Boolean(statsSummary),
				itemCount: 0,
			},
		};
	}

	const history = readHistoryDb(agentDir);
	const scanBudget = Math.min(files.length, Math.max(limit * 3, 60));
	const candidates = files.slice(0, scanBudget);

	const parsed = await mapConcurrent(candidates, SCAN_CONCURRENCY, async (candidate): Promise<ActivityItem | null> => {
		try {
			const record = await parseOmpHeadTail(candidate);
			if (!record) return null;
			if (options.sinceMs !== undefined && record.modifiedMs < options.sinceMs) return null;

			const historyTitle = history.titles.get(record.id);
			const recap = history.recaps.get(record.id);
			const project = projectFromCwd(record.cwd);
			const fallbackTimestamp = new Date(record.createdMs).toISOString().slice(0, 16).replace("T", " ");
			const fallbackTitle = project
				? `${project} (${fallbackTimestamp}Z)`
				: path.basename(candidate.filePath, ".jsonl") || record.id;
			const title = historyTitle || record.title || cleanLine(record.firstMessage ?? fallbackTitle, 120);
			const summaryParts: string[] = [];
			if (recap) summaryParts.push(recap);
			else if (record.firstMessage && record.firstMessage !== title)
				summaryParts.push(`Prompt: ${record.firstMessage}`);
			if (record.lastAssistant) summaryParts.push(`Latest: ${record.lastAssistant}`);
			const summary = cleanLine(summaryParts.join(" | ") || record.firstMessage || title, 320);

			return {
				source: "omp",
				id: candidate.relativePath,
				title,
				summary,
				...(record.cwd ? { cwd: record.cwd } : {}),
				...(project ? { project } : {}),
				timestamp: new Date(record.createdMs).toISOString(),
				updatedAt: new Date(record.modifiedMs).toISOString(),
				metadata: {
					sessionId: record.id,
					relativePath: candidate.relativePath,
					filePath: candidate.filePath,
					...(record.model ? { model: record.model } : {}),
					...(recap ? { hasRecap: true } : {}),
				},
			} satisfies ActivityItem;
		} catch {
			return null;
		}
	});

	const items = parsed
		.filter((item): item is ActivityItem => item !== null)
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
		.slice(0, limit);

	return {
		items,
		warnings,
		...(statsSummary ? { statsSummary } : {}),
		health: {
			source: "omp",
			enabled,
			available: true,
			itemCount: files.length,
		},
	};
}

export async function readOmpSessionDetail(filePath: string, maxChars = 16_000): Promise<ActivityDetail | null> {
	let st: { size: number; mtimeMs: number; birthtimeMs: number; isFile(): boolean };
	try {
		st = await fs.stat(filePath);
		if (!st.isFile()) return null;
	} catch {
		return null;
	}

	const readSize = Math.min(st.size, MAX_DETAIL_READ_BYTES);
	const fh = await fs.open(filePath, "r");
	let raw: string;
	try {
		const buf = Buffer.alloc(readSize);
		const { bytesRead } = await fh.read(buf, 0, readSize, 0);
		raw = buf.subarray(0, bytesRead).toString("utf8");
	} finally {
		await fh.close();
	}

	let sessionId = path.basename(filePath, ".jsonl");
	let title: string | undefined;
	let cwd: string | undefined;
	let createdMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
	let modifiedMs = st.mtimeMs;
	const entries: ActivityDetailEntry[] = [];

	for (const line of raw.split("\n")) {
		const entry = parseJsonObject(line);
		if (!entry) continue;
		const type = typeof entry.type === "string" ? entry.type : "";
		if (type === "title" || type === "title_change") {
			if (typeof entry.title === "string" && entry.title.trim()) title = entry.title.trim();
			continue;
		}
		if (type === "session") {
			if (typeof entry.id === "string" && entry.id.trim()) sessionId = entry.id.trim();
			if (typeof entry.cwd === "string" && entry.cwd.trim()) cwd = entry.cwd.trim();
			if (!title && typeof entry.title === "string" && entry.title.trim()) title = entry.title.trim();
			const ts = parseTimestampMs(entry.timestamp);
			if (ts !== null) createdMs = ts;
			continue;
		}
		if (type === "message" && entry.message && typeof entry.message === "object") {
			const msg = entry.message as Record<string, unknown>;
			const role = typeof msg.role === "string" ? msg.role : "";
			if (role !== "user" && role !== "assistant") continue;
			const text = extractTextFromContent(msg.content);
			if (!text) continue;
			const ts = parseTimestampMs(msg.timestamp) ?? parseTimestampMs(entry.timestamp);
			if (ts !== null) modifiedMs = Math.max(modifiedMs, ts);
			entries.push({
				role,
				text,
				...(ts !== null ? { timestamp: new Date(ts).toISOString() } : {}),
			});
		}
	}

	const firstUser = entries.find(e => e.role === "user")?.text;
	const finalTitle = title || cleanLine(firstUser ?? sessionId, 120);
	const formattedLines: string[] = [];
	let totalChars = 0;
	let truncated = false;
	for (const turn of entries) {
		const prefix = turn.role === "user" ? "User" : "Assistant";
		const chunk = `[${prefix}] ${turn.text}`;
		if (totalChars + chunk.length + 2 > maxChars) {
			const remaining = maxChars - totalChars - 24;
			if (remaining > 40) {
				formattedLines.push(`${chunk.slice(0, remaining).trimEnd()}…`);
			}
			truncated = true;
			break;
		}
		formattedLines.push(chunk);
		totalChars += chunk.length + 2;
	}
	if (truncated) formattedLines.push("… [truncated]");

	const content = formattedLines.join("\n\n");
	const summary = cleanLine(firstUser || entries[0]?.text || finalTitle, 320);

	return {
		source: "omp",
		id: sessionId,
		title: finalTitle,
		summary,
		...(cwd ? { cwd } : {}),
		...(projectFromCwd(cwd) ? { project: projectFromCwd(cwd) } : {}),
		timestamp: new Date(createdMs).toISOString(),
		updatedAt: new Date(modifiedMs).toISOString(),
		content,
		entries,
		metadata: {
			filePath,
			sessionId,
			turnCount: entries.length,
			...(st.size > MAX_DETAIL_READ_BYTES ? { truncatedRead: true } : {}),
		},
	};
}

export async function checkOmpHealth(config: ActivitySourcesConfig): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.omp;
	const sessionsDir = resolveOmpSessionsDir(config);
	try {
		const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
		return {
			source: "omp",
			enabled,
			available: true,
			itemCount: entries.length,
		};
	} catch (err) {
		if (isPermissionError(err)) {
			return {
				source: "omp",
				enabled,
				available: false,
				error: "Permission denied reading OMP sessions",
				permissionHint: `Grant read access to OMP sessions directory (${sessionsDir})`,
			};
		}
		if (isEnoent(err)) {
			return { source: "omp", enabled, available: false, itemCount: 0 };
		}
		return {
			source: "omp",
			enabled,
			available: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
