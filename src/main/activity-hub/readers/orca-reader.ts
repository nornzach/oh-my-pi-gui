import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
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
import { scanJsonlHead, scanJsonlHeadTail, scanJsonlTail } from "./jsonl-scan";
import { getTableColumns, openReadOnlySqlite } from "./sqlite-helper";

const MAX_DETAIL_READ_BYTES = 4 * 1024 * 1024;
const SCAN_CONCURRENCY = 16;
const DEFAULT_LIMIT = 25;
const ORCA_PERMISSION_HINT = "Grant Full Disk Access or folder access for Orca sessions";
const USER_REQUEST_RE = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/g;
/** `CortexTrajectoryType.CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION`: never listed. */
const SIDE_QUESTION_TRAJECTORY = 22;

interface OrcaSummaryMeta {
	title?: string;
	preview?: string;
	cwd?: string;
	createdMs?: number;
	modifiedMs?: number;
	stepCount?: number;
	hidden?: boolean;
}

interface OrcaProfileDir {
	profileKey: string;
	dirPath: string;
}

interface CandidateOrcaTranscript {
	id: string;
	convId: string;
	profileKey: string;
	profileDir: string;
	filePath: string;
	headFilePath: string;
	headSize: number;
	mtimeMs: number;
	birthtimeMs: number;
	size: number;
}

export function resolveOrcaRoots(config: ActivitySourcesConfig): string[] {
	const roots: string[] = [];
	if (config.orcaRoot) {
		roots.push(path.resolve(config.orcaRoot));
		if (config.geminiRoot) {
			const resolvedGemini = path.resolve(config.geminiRoot);
			roots.push(path.join(resolvedGemini, "antigravity-cli"));
			roots.push(path.join(resolvedGemini, "antigravity"));
		}
		return [...new Set(roots)];
	}
	if (process.platform === "darwin") {
		roots.push(path.join(os.homedir(), "Library", "Application Support", "orca", "agy-sessions"));
	} else if (process.platform === "win32") {
		const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
		roots.push(path.join(appData, "orca", "agy-sessions"));
	} else {
		if (process.env.XDG_CONFIG_HOME) {
			roots.push(path.join(path.resolve(process.env.XDG_CONFIG_HOME), "orca", "agy-sessions"));
		}
		roots.push(path.join(os.homedir(), ".config", "orca", "agy-sessions"));
	}
	const geminiDir = config.geminiRoot || process.env.ANTIGRAVITY_GEMINI_DIR || path.join(os.homedir(), ".gemini");
	const resolvedGemini = path.resolve(geminiDir);
	roots.push(path.join(resolvedGemini, "antigravity-cli"));
	roots.push(path.join(resolvedGemini, "antigravity"));
	return [...new Set(roots)];
}

function isPermissionError(err: unknown): boolean {
	if (!err || typeof err !== "object" || !("code" in err)) return false;
	const code = (err as { code?: unknown }).code;
	return code === "EACCES" || code === "EPERM";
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

function unwrapUserRequest(content: string): string {
	const matches = Array.from(content.matchAll(USER_REQUEST_RE), m => (m[1] ?? "").trim()).filter(Boolean);
	return matches.length > 0 ? matches.join("\n\n") : content.trim();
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

function parseWorkspaceUri(raw: unknown): string | undefined {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			for (const uri of parsed) {
				if (typeof uri === "string" && uri.startsWith("file:")) {
					try {
						return fileURLToPath(uri);
					} catch {
						// ignore invalid file URI
					}
				} else if (typeof uri === "string" && path.isAbsolute(uri)) {
					return uri;
				}
			}
		}
	} catch {
		if (raw.startsWith("file:")) {
			try {
				return fileURLToPath(raw);
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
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

function readProtobufVarint(buf: Uint8Array, start: number, end: number): { value: bigint; nextPos: number } | null {
	let result = 0n;
	let shift = 0n;
	let pos = start;
	while (pos < end && shift < 70n) {
		const byte = buf[pos++]!;
		result |= BigInt(byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) {
			return { value: result, nextPos: pos };
		}
		shift += 7n;
	}
	return null;
}

function skipProtobufField(buf: Uint8Array, pos: number, end: number, wireType: number): number | null {
	switch (wireType) {
		case 0: {
			const v = readProtobufVarint(buf, pos, end);
			return v ? v.nextPos : null;
		}
		case 1:
			return pos + 8 <= end ? pos + 8 : null;
		case 2: {
			const len = readProtobufVarint(buf, pos, end);
			if (!len) return null;
			const size = Number(len.value);
			if (!Number.isSafeInteger(size) || size < 0 || len.nextPos + size > end) return null;
			return len.nextPos + size;
		}
		case 5:
			return pos + 4 <= end ? pos + 4 : null;
		default:
			return null;
	}
}

function decodeProtoTimestampMs(buf: Uint8Array, start: number, end: number): number | undefined {
	let seconds = 0n;
	let nanos = 0;
	let pos = start;
	while (pos < end) {
		const tag = readProtobufVarint(buf, pos, end);
		if (!tag) break;
		pos = tag.nextPos;
		const fieldNo = Number(tag.value >> 3n);
		const wireType = Number(tag.value & 7n);
		if (fieldNo === 1 && wireType === 0) {
			const v = readProtobufVarint(buf, pos, end);
			if (!v) break;
			seconds = v.value;
			pos = v.nextPos;
		} else if (fieldNo === 2 && wireType === 0) {
			const v = readProtobufVarint(buf, pos, end);
			if (!v) break;
			nanos = Number(v.value);
			pos = v.nextPos;
		} else {
			const next = skipProtobufField(buf, pos, end, wireType);
			if (next === null) break;
			pos = next;
		}
	}
	const ms = Number(seconds) * 1000 + Math.floor(nanos / 1e6);
	return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function decodeProtoSourceMetadataHidden(buf: Uint8Array, start: number, end: number): boolean {
	let pos = start;
	while (pos < end) {
		const tag = readProtobufVarint(buf, pos, end);
		if (!tag) break;
		pos = tag.nextPos;
		const fieldNo = Number(tag.value >> 3n);
		const wireType = Number(tag.value & 7n);
		// SourceMetadata.hideFromConversationList = field 3 (bool varint)
		if (fieldNo === 3 && wireType === 0) {
			const v = readProtobufVarint(buf, pos, end);
			if (!v) break;
			if (v.value !== 0n) return true;
			pos = v.nextPos;
		} else {
			const next = skipProtobufField(buf, pos, end, wireType);
			if (next === null) break;
			pos = next;
		}
	}
	return false;
}

function decodeProtoTrajectoryMetadataHidden(buf: Uint8Array, start: number, end: number): boolean {
	let pos = start;
	while (pos < end) {
		const tag = readProtobufVarint(buf, pos, end);
		if (!tag) break;
		pos = tag.nextPos;
		const fieldNo = Number(tag.value >> 3n);
		const wireType = Number(tag.value & 7n);
		// CortexTrajectoryMetadata.parentConversationId = field 5 (string)
		if (fieldNo === 5 && wireType === 2) {
			const len = readProtobufVarint(buf, pos, end);
			if (!len) break;
			const size = Number(len.value);
			if (!Number.isSafeInteger(size) || size < 0 || len.nextPos + size > end) break;
			if (size > 0) {
				const parent = Buffer.from(buf.buffer, buf.byteOffset + len.nextPos, size)
					.toString("utf8")
					.trim();
				if (parent.length > 0) return true;
			}
			pos = len.nextPos + size;
		} else if (fieldNo === 12 && wireType === 2) {
			// CortexTrajectoryMetadata.sourceMetadata = field 12 (SourceMetadata)
			const len = readProtobufVarint(buf, pos, end);
			if (!len) break;
			const size = Number(len.value);
			if (!Number.isSafeInteger(size) || size < 0 || len.nextPos + size > end) break;
			if (decodeProtoSourceMetadataHidden(buf, len.nextPos, len.nextPos + size)) return true;
			pos = len.nextPos + size;
		} else {
			const next = skipProtobufField(buf, pos, end, wireType);
			if (next === null) break;
			pos = next;
		}
	}
	return false;
}

/**
 * Decodes visibility & creation-time fields from `CascadeTrajectorySummary` protobuf
 * (`conversation_summaries.raw_summary`) matching Core `AgySessionStore`.
 */
function decodeRawSummaryBlob(raw: unknown): { createdMs?: number; hidden: boolean } {
	let buf: Uint8Array | null = null;
	if (raw instanceof Uint8Array) {
		buf = raw;
	} else if (raw instanceof ArrayBuffer) {
		buf = new Uint8Array(raw);
	}
	if (!buf || buf.byteLength === 0) return { hidden: false };

	let createdMs: number | undefined;
	let hidden = false;
	let pos = 0;
	const end = buf.byteLength;

	while (pos < end) {
		const tag = readProtobufVarint(buf, pos, end);
		if (!tag) break;
		pos = tag.nextPos;
		const fieldNo = Number(tag.value >> 3n);
		const wireType = Number(tag.value & 7n);

		if (fieldNo === 7 && wireType === 2) {
			// createdTime (google.protobuf.Timestamp)
			const len = readProtobufVarint(buf, pos, end);
			if (!len) break;
			const size = Number(len.value);
			if (!Number.isSafeInteger(size) || size < 0 || len.nextPos + size > end) break;
			createdMs ??= decodeProtoTimestampMs(buf, len.nextPos, len.nextPos + size);
			pos = len.nextPos + size;
		} else if (fieldNo === 17 && wireType === 2) {
			// trajectoryMetadata (CortexTrajectoryMetadata)
			const len = readProtobufVarint(buf, pos, end);
			if (!len) break;
			const size = Number(len.value);
			if (!Number.isSafeInteger(size) || size < 0 || len.nextPos + size > end) break;
			if (decodeProtoTrajectoryMetadataHidden(buf, len.nextPos, len.nextPos + size)) {
				hidden = true;
			}
			pos = len.nextPos + size;
		} else if (fieldNo === 22 && wireType === 0) {
			// trajectoryType (CortexTrajectoryType enum)
			const v = readProtobufVarint(buf, pos, end);
			if (!v) break;
			if (Number(v.value) === SIDE_QUESTION_TRAJECTORY) {
				hidden = true;
			}
			pos = v.nextPos;
		} else {
			const next = skipProtobufField(buf, pos, end, wireType);
			if (next === null) break;
			pos = next;
		}
	}

	return { createdMs, hidden };
}

function readConversationSummariesDb(profileDir: string): Map<string, OrcaSummaryMeta> {
	const result = new Map<string, OrcaSummaryMeta>();
	const dbPath = path.join(profileDir, "conversation_summaries.db");
	let db: DatabaseSync | null = null;
	try {
		db = openReadOnlySqlite(dbPath, 2000);
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
			name?: unknown;
		}>;
		const tableNames = tables.map(t => (typeof t.name === "string" ? t.name : "")).filter(Boolean);

		let targetTable: string | undefined;
		let targetCols = new Set<string>();

		// Prefer `conversation_summaries`, otherwise inspect tables for one with `conversation_id`.
		const orderedTables = [
			...tableNames.filter(name => name === "conversation_summaries"),
			...tableNames.filter(name => name !== "conversation_summaries" && !name.startsWith("sqlite_")),
		];
		for (const table of orderedTables) {
			if (!/^[A-Za-z0-9_]+$/.test(table)) continue;
			const cols = getTableColumns(db, table);
			if (cols.has("conversation_id")) {
				targetTable = table;
				targetCols = cols;
				break;
			}
		}

		if (!targetTable) return result;

		const wanted = [
			"conversation_id",
			"title",
			"preview",
			"step_count",
			"last_modified_time",
			"workspace_uris",
			"parent_conversation_id",
			"non_top_level",
			"spawner_conversation_id",
			"raw_summary",
		];
		const selectCols = wanted.filter(col => targetCols.has(col));
		const rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM "${targetTable}"`).all() as Array<
			Record<string, unknown>
		>;

		for (const row of rows) {
			const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
			if (!id) continue;
			const parentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
			const spawnerId = typeof row.spawner_conversation_id === "string" ? row.spawner_conversation_id.trim() : "";
			const nonTopLevel = row.non_top_level === 1 || row.non_top_level === true || row.non_top_level === "1";
			const rawDecoded = decodeRawSummaryBlob(row.raw_summary);
			const title = typeof row.title === "string" && row.title.trim() ? cleanLine(row.title, 160) : undefined;
			const preview =
				typeof row.preview === "string" && row.preview.trim() ? cleanLine(row.preview, 260) : undefined;
			const cwd = parseWorkspaceUri(row.workspace_uris);
			const modifiedMs = parseTimestampMs(row.last_modified_time) ?? undefined;
			const stepCount =
				typeof row.step_count === "number" && Number.isFinite(row.step_count) ? row.step_count : undefined;
			result.set(id, {
				title,
				preview,
				cwd,
				createdMs: rawDecoded.createdMs,
				modifiedMs,
				stepCount,
				hidden: parentId.length > 0 || spawnerId.length > 0 || nonTopLevel || rawDecoded.hidden,
			});
		}
	} catch {
		// conversation_summaries.db is optional or schema-drifted; fall back to brain/ transcripts.
	} finally {
		try {
			db?.close();
		} catch {
			// ignore close failure
		}
	}
	return result;
}

async function discoverProfileDirs(
	roots: readonly string[],
): Promise<{ profiles: OrcaProfileDir[]; permissionDenied: boolean; anyRootExists: boolean }> {
	const profiles: OrcaProfileDir[] = [];
	let permissionDenied = false;
	let anyRootExists = false;

	for (const root of roots) {
		let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
		try {
			entries = await fs.readdir(root, { withFileTypes: true });
			anyRootExists = true;
		} catch (err) {
			if (isPermissionError(err)) permissionDenied = true;
			continue;
		}

		const isDirectProfile = entries.some(
			e => (e.isDirectory() && e.name === "brain") || (e.isFile() && e.name === "conversation_summaries.db"),
		);
		if (isDirectProfile) {
			profiles.push({ profileKey: "", dirPath: root });
			continue;
		}

		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const childDir = path.join(root, entry.name);
			let childEntries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
			try {
				childEntries = await fs.readdir(childDir, { withFileTypes: true });
			} catch (err) {
				if (isPermissionError(err)) permissionDenied = true;
				continue;
			}
			const hasBrainOrDb = childEntries.some(
				e => (e.isDirectory() && e.name === "brain") || (e.isFile() && e.name === "conversation_summaries.db"),
			);
			if (hasBrainOrDb) {
				profiles.push({ profileKey: entry.name, dirPath: childDir });
			}
		}
	}

	return { profiles, permissionDenied, anyRootExists };
}

async function listSortedChunkFiles(chunksDir: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(chunksDir, { withFileTypes: true });
		const names = entries
			.filter(e => e.isFile() && e.name.endsWith(".jsonl"))
			.map(e => e.name)
			.sort();
		const nonEmpty: string[] = [];
		for (const name of names) {
			const full = path.join(chunksDir, name);
			try {
				const st = await fs.stat(full);
				if (st.isFile() && st.size > 0) nonEmpty.push(full);
			} catch {
				// ignore unreadable chunk
			}
		}
		return nonEmpty;
	} catch {
		return [];
	}
}

interface TranscriptLocation {
	headFilePath: string;
	tailFilePath: string;
}

/**
 * Resolves the most complete transcript form matching Core `AgySessionStore`:
 * `transcript_full.jsonl` → `chunks/transcript_full/*.jsonl` → `transcript.jsonl`.
 */
async function findTranscriptLocation(brainConvDir: string): Promise<TranscriptLocation | null> {
	const logsDir = path.join(brainConvDir, ".system_generated", "logs");
	const fullCandidate = path.join(logsDir, "transcript_full.jsonl");
	try {
		const st = await fs.stat(fullCandidate);
		if (st.isFile() && st.size > 0) {
			return { headFilePath: fullCandidate, tailFilePath: fullCandidate };
		}
	} catch {
		// try chunks next
	}

	const chunks = await listSortedChunkFiles(path.join(logsDir, "chunks", "transcript_full"));
	if (chunks.length > 0) {
		return { headFilePath: chunks[0]!, tailFilePath: chunks[chunks.length - 1]! };
	}

	const compactCandidate = path.join(logsDir, "transcript.jsonl");
	try {
		const st = await fs.stat(compactCandidate);
		if (st.isFile() && st.size > 0) {
			return { headFilePath: compactCandidate, tailFilePath: compactCandidate };
		}
	} catch {
		// no transcript found
	}
	return null;
}

async function findTranscriptFile(brainConvDir: string): Promise<string | null> {
	const location = await findTranscriptLocation(brainConvDir);
	return location ? location.tailFilePath : null;
}

export async function findOrcaTranscriptForId(roots: readonly string[], rawId: string): Promise<string | null> {
	const trimmed = rawId.trim();
	if (!trimmed || trimmed.includes("\0") || path.isAbsolute(trimmed)) return null;
	const parts = trimmed.split("/").filter(Boolean);
	if (parts.length === 0 || parts.length > 2 || parts.some(p => p === "." || p === "..")) return null;

	const { profiles } = await discoverProfileDirs(roots);
	for (const profile of profiles) {
		if (parts.length === 2 && profile.profileKey !== parts[0]) continue;
		const convId = parts.length === 2 ? parts[1]! : parts[0]!;
		const convDir = resolveWithin(path.join(profile.dirPath, "brain"), convId);
		if (!convDir) continue;
		const transcript = await findTranscriptFile(convDir);
		if (transcript) {
			for (const root of roots) {
				const jailed = resolveWithin(root, transcript);
				if (jailed) return jailed;
			}
		}
	}
	return null;
}

export async function readOrcaActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.orca;
	const roots = resolveOrcaRoots(config);
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];

	const { profiles, permissionDenied, anyRootExists } = await discoverProfileDirs(roots);
	if (permissionDenied && profiles.length === 0) {
		return {
			items: [],
			warnings: [ORCA_PERMISSION_HINT],
			health: {
				source: "orca",
				enabled,
				available: false,
				error: "Permission denied reading Orca sessions",
				permissionHint: ORCA_PERMISSION_HINT,
			},
		};
	}

	if (!anyRootExists || profiles.length === 0) {
		return {
			items: [],
			warnings,
			health: {
				source: "orca",
				enabled,
				available: false,
				itemCount: 0,
			},
		};
	}

	const summaryByProfile = new Map<string, Map<string, OrcaSummaryMeta>>();
	const candidates: CandidateOrcaTranscript[] = [];
	let brainPermissionDenied = false;

	for (const profile of profiles) {
		summaryByProfile.set(profile.dirPath, readConversationSummariesDb(profile.dirPath));
		const brainDir = path.join(profile.dirPath, "brain");
		let convDirs: Array<{ name: string; isDirectory(): boolean }>;
		try {
			convDirs = await fs.readdir(brainDir, { withFileTypes: true });
		} catch (err) {
			if (isPermissionError(err)) brainPermissionDenied = true;
			continue;
		}
		const found = await mapConcurrent(
			convDirs.filter(d => d.isDirectory()),
			SCAN_CONCURRENCY,
			async dir => {
				const location = await findTranscriptLocation(path.join(brainDir, dir.name));
				if (!location) return null;
				try {
					const st = await fs.stat(location.tailFilePath);
					if (!st.isFile() || st.size === 0) return null;
					const headSt =
						location.headFilePath === location.tailFilePath
							? st
							: await fs.stat(location.headFilePath).catch(() => st);
					const itemId = profile.profileKey ? `${profile.profileKey}/${dir.name}` : dir.name;
					return {
						id: itemId,
						convId: dir.name,
						profileKey: profile.profileKey,
						profileDir: profile.dirPath,
						filePath: location.tailFilePath,
						headFilePath: location.headFilePath,
						headSize: headSt.size,
						mtimeMs: st.mtimeMs,
						birthtimeMs: headSt.birthtimeMs > 0 ? headSt.birthtimeMs : st.birthtimeMs,
						size: st.size,
					} satisfies CandidateOrcaTranscript;
				} catch (err) {
					if (isPermissionError(err)) brainPermissionDenied = true;
					return null;
				}
			},
		);
		for (const item of found) {
			if (item) candidates.push(item);
		}
	}

	if (brainPermissionDenied && candidates.length === 0) {
		return {
			items: [],
			warnings: [ORCA_PERMISSION_HINT],
			health: {
				source: "orca",
				enabled,
				available: false,
				error: "Permission denied reading Orca brain transcripts",
				permissionHint: ORCA_PERMISSION_HINT,
			},
		};
	}

	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const scanBudget = Math.min(candidates.length, Math.max(limit * 3, 60));
	const toInspect = candidates.slice(0, scanBudget);

	const parsed = await mapConcurrent(toInspect, SCAN_CONCURRENCY, async (candidate): Promise<ActivityItem | null> => {
		const summaryMap = summaryByProfile.get(candidate.profileDir);
		const meta = summaryMap?.get(candidate.convId);
		if (meta?.hidden) return null;

		try {
			let firstUserPrompt: string | undefined = meta?.preview;
			let latestAssistant: string | undefined;
			let firstTs: number | null = meta?.createdMs ?? null;
			let lastTs: number | null = meta?.modifiedMs ?? null;

			const onHeadLine = (line: string) => {
				const step = parseJsonObject(line);
				if (!step) return;
				const ts = parseTimestampMs(step.created_at);
				if (ts !== null && firstTs === null) firstTs = ts;
				if (!firstUserPrompt && step.type === "USER_INPUT" && typeof step.content === "string") {
					const unwrapped = unwrapUserRequest(step.content);
					if (unwrapped) firstUserPrompt = cleanLine(unwrapped, 240);
				}
			};
			const isHeadSatisfied = () => Boolean(firstTs !== null && firstUserPrompt);
			const onTailLines = (tailLines: readonly string[]) => {
				latestAssistant = undefined;
				lastTs = meta?.modifiedMs ?? null;
				for (const line of tailLines) {
					const step = parseJsonObject(line);
					if (!step) continue;
					const ts = parseTimestampMs(step.created_at);
					if (ts !== null) lastTs = Math.max(lastTs ?? 0, ts);
					if (step.type === "PLANNER_RESPONSE" && typeof step.content === "string" && step.content.trim()) {
						latestAssistant = cleanLine(step.content, 240);
					}
				}
			};
			const isTailSatisfied = () => Boolean(latestAssistant && lastTs !== null);

			if (candidate.headFilePath === candidate.filePath) {
				await scanJsonlHeadTail(candidate.filePath, candidate.size, {
					onHeadLine,
					isHeadSatisfied,
					onTailLines,
					isTailSatisfied,
				});
			} else {
				const headFh = await fs.open(candidate.headFilePath, "r");
				try {
					await scanJsonlHead(headFh, candidate.headSize, onHeadLine, isHeadSatisfied);
				} finally {
					await headFh.close();
				}
				const tailFh = await fs.open(candidate.filePath, "r");
				try {
					await scanJsonlTail(tailFh, candidate.size, onTailLines, isTailSatisfied);
				} finally {
					await tailFh.close();
				}
			}

			const createdMs = firstTs ?? (candidate.birthtimeMs > 0 ? candidate.birthtimeMs : candidate.mtimeMs);
			const modifiedMs = lastTs ?? firstTs ?? candidate.mtimeMs;
			if (options.sinceMs !== undefined && modifiedMs < options.sinceMs) return null;

			const title = meta?.title || cleanLine(firstUserPrompt ?? candidate.convId, 120);
			const summaryParts: string[] = [];
			if (firstUserPrompt && firstUserPrompt !== title) summaryParts.push(`Prompt: ${firstUserPrompt}`);
			if (latestAssistant) summaryParts.push(`Latest: ${latestAssistant}`);
			const summary = cleanLine(summaryParts.join(" | ") || firstUserPrompt || latestAssistant || title, 320);
			const project = meta?.cwd ? path.basename(meta.cwd) || undefined : undefined;

			return {
				source: "orca",
				id: candidate.id,
				title,
				summary,
				...(meta?.cwd ? { cwd: meta.cwd } : {}),
				...(project ? { project } : {}),
				timestamp: new Date(createdMs).toISOString(),
				updatedAt: new Date(modifiedMs).toISOString(),
				metadata: {
					conversationId: candidate.convId,
					...(candidate.profileKey ? { profile: candidate.profileKey } : {}),
					filePath: candidate.filePath,
					...(meta?.stepCount !== undefined ? { stepCount: meta.stepCount } : {}),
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
		health: {
			source: "orca",
			enabled,
			available: true,
			itemCount: candidates.length,
		},
	};
}

function isOrcaChunkFilePath(filePath: string): boolean {
	const parentDir = path.dirname(filePath);
	return path.basename(parentDir) === "transcript_full" && path.basename(path.dirname(parentDir)) === "chunks";
}

function deriveOrcaConvId(filePath: string): string {
	const logsDir = isOrcaChunkFilePath(filePath)
		? path.dirname(path.dirname(path.dirname(filePath)))
		: path.dirname(filePath);
	const sysDir = path.dirname(logsDir);
	return path.basename(path.dirname(sysDir)) || path.basename(filePath, ".jsonl");
}

async function readBoundedTranscriptContent(filePath: string): Promise<{ raw: string; truncatedRead: boolean }> {
	const filesToRead = isOrcaChunkFilePath(filePath) ? await listSortedChunkFiles(path.dirname(filePath)) : [filePath];
	const effectiveFiles = filesToRead.length > 0 ? filesToRead : [filePath];
	const parts: string[] = [];
	let remaining = MAX_DETAIL_READ_BYTES;
	let truncatedRead = false;

	for (const chunkFile of effectiveFiles) {
		if (remaining <= 0) {
			truncatedRead = true;
			break;
		}
		let st: { size: number; isFile(): boolean };
		try {
			st = await fs.stat(chunkFile);
			if (!st.isFile() || st.size === 0) continue;
		} catch {
			continue;
		}
		const readSize = Math.min(st.size, remaining);
		if (st.size > remaining) truncatedRead = true;
		const fh = await fs.open(chunkFile, "r");
		try {
			const buf = Buffer.alloc(readSize);
			const { bytesRead } = await fh.read(buf, 0, readSize, 0);
			parts.push(buf.subarray(0, bytesRead).toString("utf8"));
			remaining -= bytesRead;
		} finally {
			await fh.close();
		}
	}

	return { raw: parts.join("\n"), truncatedRead };
}

export async function readOrcaSessionDetail(filePath: string, maxChars = 16_000): Promise<ActivityDetail | null> {
	let st: { size: number; mtimeMs: number; birthtimeMs: number; isFile(): boolean };
	try {
		st = await fs.stat(filePath);
		if (!st.isFile()) return null;
	} catch {
		return null;
	}

	const { raw, truncatedRead } = await readBoundedTranscriptContent(filePath);
	const convId = deriveOrcaConvId(filePath);

	let createdMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
	let modifiedMs = st.mtimeMs;
	let seenTs = false;
	const entries: ActivityDetailEntry[] = [];

	for (const line of raw.split("\n")) {
		const step = parseJsonObject(line);
		if (!step) continue;
		const type = typeof step.type === "string" ? step.type : "";
		const ts = parseTimestampMs(step.created_at);
		if (type === "USER_INPUT" && typeof step.content === "string") {
			const text = unwrapUserRequest(step.content);
			if (!text) continue;
			if (ts !== null) {
				if (!seenTs) {
					createdMs = ts;
					seenTs = true;
				}
				modifiedMs = Math.max(modifiedMs, ts);
			}
			entries.push({
				role: "user",
				text,
				...(ts !== null ? { timestamp: new Date(ts).toISOString() } : {}),
			});
		} else if (type === "PLANNER_RESPONSE" && typeof step.content === "string" && step.content.trim()) {
			if (ts !== null) {
				if (!seenTs) {
					createdMs = ts;
					seenTs = true;
				}
				modifiedMs = Math.max(modifiedMs, ts);
			}
			entries.push({
				role: "assistant",
				text: step.content.trim(),
				...(ts !== null ? { timestamp: new Date(ts).toISOString() } : {}),
			});
		}
	}

	const firstUser = entries.find(e => e.role === "user")?.text;
	const title = cleanLine(firstUser ?? convId, 120);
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

	return {
		source: "orca",
		id: convId,
		title,
		summary: cleanLine(firstUser || entries[0]?.text || title, 320),
		timestamp: new Date(createdMs).toISOString(),
		updatedAt: new Date(modifiedMs).toISOString(),
		content: formatted.join("\n\n"),
		entries,
		metadata: {
			filePath,
			conversationId: convId,
			turnCount: entries.length,
			...(truncatedRead ? { truncatedRead: true } : {}),
		},
	};
}

export async function checkOrcaHealth(config: ActivitySourcesConfig): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.orca;
	const roots = resolveOrcaRoots(config);
	const { profiles, permissionDenied, anyRootExists } = await discoverProfileDirs(roots);

	if (permissionDenied && profiles.length === 0) {
		return {
			source: "orca",
			enabled,
			available: false,
			error: "Permission denied reading Orca sessions",
			permissionHint: ORCA_PERMISSION_HINT,
		};
	}

	if (!anyRootExists || profiles.length === 0) {
		return { source: "orca", enabled, available: false, itemCount: 0 };
	}

	let convCount = 0;
	for (const profile of profiles) {
		const dirs = await fs.readdir(path.join(profile.dirPath, "brain"), { withFileTypes: true }).catch(() => []);
		convCount += dirs.filter(d => d.isDirectory()).length;
	}

	return {
		source: "orca",
		enabled,
		available: true,
		itemCount: convCount,
	};
}
