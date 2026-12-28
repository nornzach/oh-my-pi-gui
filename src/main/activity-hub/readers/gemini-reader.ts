import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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

const MAX_SESSION_BYTES = 4 * 1024 * 1024;
const OVERSIZED_HEAD_BYTES = 64 * 1024;
const OVERSIZED_TAIL_BYTES = 64 * 1024;
const ID_LOOKUP_HEAD_BYTES = 4 * 1024;
const MAX_ID_LOOKUP_PEEK_FILES = 30;
const SCAN_CONCURRENCY = 16;
const DEFAULT_LIMIT = 25;

interface CandidateGeminiFile {
	filePath: string;
	relativePath: string;
	hashDir: string;
	mtimeMs: number;
	birthtimeMs: number;
	size: number;
}

interface ParsedGeminiSession {
	sessionId: string;
	cwd?: string;
	summary?: string;
	createdMs: number;
	updatedMs: number;
	entries: ActivityDetailEntry[];
	oversized?: boolean;
}

export function resolveGeminiRoot(config: ActivitySourcesConfig): string {
	return path.resolve(config.geminiRoot || path.join(os.homedir(), ".gemini"));
}

export function resolveGeminiTmpDir(config: ActivitySourcesConfig): string {
	return path.join(resolveGeminiRoot(config), "tmp");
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

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (typeof item === "string" && item.trim()) {
				parts.push(item.trim());
			} else if (item && typeof item === "object") {
				const rec = item as Record<string, unknown>;
				if (typeof rec.text === "string" && rec.text.trim()) {
					parts.push(rec.text.trim());
				}
			}
		}
		return parts.join("\n").trim();
	}
	if (content && typeof content === "object") {
		const rec = content as Record<string, unknown>;
		if (typeof rec.text === "string") return rec.text.trim();
	}
	return "";
}

function normalizeRole(msg: Record<string, unknown>): "user" | "assistant" | null {
	const raw =
		typeof msg.type === "string"
			? msg.type.toLowerCase()
			: typeof msg.role === "string"
				? msg.role.toLowerCase()
				: "";
	if (raw === "user") return "user";
	if (raw === "gemini" || raw === "assistant" || raw === "model") return "assistant";
	return null;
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

async function scanGeminiSessionFiles(
	tmpDir: string,
): Promise<{ files: CandidateGeminiFile[]; permissionError: boolean; dirExists: boolean }> {
	let hashDirs: Array<{ name: string; isDirectory(): boolean }>;
	try {
		hashDirs = await fs.readdir(tmpDir, { withFileTypes: true });
	} catch (err) {
		if (isPermissionError(err)) return { files: [], permissionError: true, dirExists: false };
		return { files: [], permissionError: false, dirExists: false };
	}

	const raw: Array<{ filePath: string; relativePath: string; hashDir: string }> = [];
	for (const entry of hashDirs) {
		if (!entry.isDirectory()) continue;
		const chatsDir = path.join(tmpDir, entry.name, "chats");
		const chatFiles = await fs.readdir(chatsDir, { withFileTypes: true }).catch(() => []);
		for (const file of chatFiles) {
			if (file.isFile() && file.name.startsWith("session-") && file.name.endsWith(".json")) {
				raw.push({
					filePath: path.join(chatsDir, file.name),
					relativePath: path.posix.join(entry.name, "chats", file.name),
					hashDir: entry.name,
				});
			}
		}
	}

	const stated = await mapConcurrent(raw, SCAN_CONCURRENCY, async item => {
		try {
			const st = await fs.stat(item.filePath);
			if (!st.isFile() || st.size === 0) return null;
			return {
				...item,
				mtimeMs: st.mtimeMs,
				birthtimeMs: st.birthtimeMs,
				size: st.size,
			} satisfies CandidateGeminiFile;
		} catch {
			return null;
		}
	});

	const files = stated.filter((f): f is CandidateGeminiFile => f !== null);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return { files, permissionError: false, dirExists: true };
}

function decodeJsonStringLiteral(escaped: string): string {
	try {
		const decoded: unknown = JSON.parse(`"${escaped}"`);
		return typeof decoded === "string" ? decoded : escaped;
	} catch {
		return escaped;
	}
}

function extractJsonStringField(text: string, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
		const match = re.exec(text);
		if (match?.[1] !== undefined) {
			const val = decodeJsonStringLiteral(match[1]).trim();
			if (val) return val;
		}
	}
	return undefined;
}

function extractJsonTimestampField(text: string, keys: readonly string[]): number | null {
	for (const key of keys) {
		const strRe = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
		const strMatch = strRe.exec(text);
		if (strMatch?.[1] !== undefined) {
			const parsed = parseTimestampMs(decodeJsonStringLiteral(strMatch[1]));
			if (parsed !== null) return parsed;
		}
		const numRe = new RegExp(`"${key}"\\s*:\\s*(\\d+(?:\\.\\d+)?)`);
		const numMatch = numRe.exec(text);
		if (numMatch?.[1] !== undefined) {
			const parsed = parseTimestampMs(Number(numMatch[1]));
			if (parsed !== null) return parsed;
		}
	}
	return null;
}

function extractFirstRoleMessageFromSlice(text: string, rolePattern: string): string | undefined {
	const roleRe = new RegExp(`"(?:type|role)"\\s*:\\s*"(?:${rolePattern})"`, "i");
	const roleMatch = roleRe.exec(text);
	if (!roleMatch) return undefined;
	const windowText = text.slice(roleMatch.index, roleMatch.index + 8_192);
	const content = extractJsonStringField(windowText, ["content", "text"]);
	return content ? cleanLine(content, 400) : undefined;
}

function extractLastRoleMessageFromSlice(text: string, rolePattern: string): string | undefined {
	const roleRe = new RegExp(`"(?:type|role)"\\s*:\\s*"(?:${rolePattern})"`, "gi");
	let lastMatch: RegExpExecArray | null = null;
	let match = roleRe.exec(text);
	while (match !== null) {
		lastMatch = match;
		match = roleRe.exec(text);
	}
	if (!lastMatch) return undefined;
	const windowText = text.slice(lastMatch.index, lastMatch.index + 8_192);
	const content = extractJsonStringField(windowText, ["content", "text"]);
	return content ? cleanLine(content, 400) : undefined;
}

async function readGeminiProjectRoot(hashDirPath: string): Promise<string | undefined> {
	try {
		const raw = await fs.readFile(path.join(hashDirPath, ".project_root"), "utf8");
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

async function readFileHeadText(filePath: string, maxBytes: number): Promise<string | null> {
	let fh: fs.FileHandle | null = null;
	try {
		fh = await fs.open(filePath, "r");
		const buf = Buffer.alloc(maxBytes);
		const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
		return buf.subarray(0, bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		await fh?.close().catch(() => undefined);
	}
}

async function parseOversizedGeminiSessionFile(
	filePath: string,
	st: { size: number; mtimeMs: number; birthtimeMs: number },
	fallbackCwd?: string,
): Promise<ParsedGeminiSession | null> {
	let fh: fs.FileHandle | null = null;
	let head = "";
	let tail = "";
	try {
		fh = await fs.open(filePath, "r");
		const headLen = Math.min(st.size, OVERSIZED_HEAD_BYTES);
		const tailLen = Math.min(st.size, OVERSIZED_TAIL_BYTES);
		const headBuf = Buffer.alloc(headLen);
		const tailBuf = Buffer.alloc(tailLen);
		const [headRead, tailRead] = await Promise.all([
			fh.read(headBuf, 0, headLen, 0),
			fh.read(tailBuf, 0, tailLen, Math.max(0, st.size - tailLen)),
		]);
		head = headBuf.subarray(0, headRead.bytesRead).toString("utf8");
		tail = tailBuf.subarray(0, tailRead.bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		await fh?.close().catch(() => undefined);
	}

	const sessionId =
		extractJsonStringField(head, ["sessionId"]) ??
		extractJsonStringField(tail, ["sessionId"]) ??
		path.basename(filePath, ".json");
	const cwd =
		extractJsonStringField(head, ["cwd", "workspace"]) ??
		extractJsonStringField(tail, ["cwd", "workspace"]) ??
		fallbackCwd;
	const summary = extractJsonStringField(head, ["summary"]) ?? extractJsonStringField(tail, ["summary"]);

	const fallbackBirth = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
	const createdMs = extractJsonTimestampField(head, ["startTime", "createdAt"]) ?? fallbackBirth;
	const updatedMs =
		extractJsonTimestampField(tail, ["lastUpdated", "updatedAt"]) ??
		extractJsonTimestampField(head, ["lastUpdated", "updatedAt"]) ??
		st.mtimeMs;

	const entries: ActivityDetailEntry[] = [];
	const firstUser = extractFirstRoleMessageFromSlice(head, "user");
	if (firstUser) entries.push({ role: "user", text: firstUser });
	const lastAssistant = extractLastRoleMessageFromSlice(tail, "gemini|assistant|model");
	if (lastAssistant) entries.push({ role: "assistant", text: lastAssistant });

	return {
		sessionId,
		cwd,
		summary,
		createdMs,
		updatedMs,
		entries,
		oversized: true,
	};
}

async function parseGeminiSessionFile(
	filePath: string,
	st: { size: number; mtimeMs: number; birthtimeMs: number },
	fallbackCwd?: string,
): Promise<ParsedGeminiSession | null> {
	if (st.size === 0) return null;
	if (st.size > MAX_SESSION_BYTES) {
		return parseOversizedGeminiSessionFile(filePath, st, fallbackCwd);
	}
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf8");
	} catch {
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const doc = parsed as Record<string, unknown>;

	const sessionId =
		typeof doc.sessionId === "string" && doc.sessionId.trim()
			? doc.sessionId.trim()
			: path.basename(filePath, ".json");
	const cwd =
		typeof doc.cwd === "string" && doc.cwd.trim()
			? doc.cwd.trim()
			: typeof doc.workspace === "string" && doc.workspace.trim()
				? doc.workspace.trim()
				: fallbackCwd;
	const summary = typeof doc.summary === "string" && doc.summary.trim() ? doc.summary.trim() : undefined;

	const fallbackBirth = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
	let createdMs = parseTimestampMs(doc.startTime ?? doc.createdAt) ?? fallbackBirth;
	let updatedMs = parseTimestampMs(doc.lastUpdated ?? doc.updatedAt) ?? st.mtimeMs;

	const entries: ActivityDetailEntry[] = [];
	const rawMessages = Array.isArray(doc.messages) ? doc.messages : [];
	for (const item of rawMessages) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const msg = item as Record<string, unknown>;
		const role = normalizeRole(msg);
		if (!role) continue;
		const text = extractMessageText(msg.content ?? msg.parts ?? msg.text);
		if (!text) continue;
		const ts = parseTimestampMs(msg.timestamp);
		if (ts !== null) {
			createdMs = Math.min(createdMs, ts);
			updatedMs = Math.max(updatedMs, ts);
		}
		entries.push({
			role,
			text,
			...(ts !== null ? { timestamp: new Date(ts).toISOString() } : {}),
		});
	}

	return {
		sessionId,
		cwd,
		summary,
		createdMs,
		updatedMs,
		entries,
	};
}

export async function findGeminiSessionFile(tmpDir: string, id: string): Promise<string | null> {
	const direct = resolveWithin(tmpDir, id);
	if (direct?.endsWith(".json")) {
		const exists = await fs
			.stat(direct)
			.then(st => st.isFile())
			.catch(() => false);
		if (exists) return direct;
	}

	const { files } = await scanGeminiSessionFiles(tmpDir);
	// Fast filename-only pass first (zero file content reads).
	for (const file of files) {
		if (file.relativePath === id || path.basename(file.filePath, ".json") === id) {
			return file.filePath;
		}
	}

	// Bounded head-only peek on newest mtime-sorted files instead of parsing 100 full JSON blobs.
	const recent = files.slice(0, MAX_ID_LOOKUP_PEEK_FILES);
	const matches = await mapConcurrent(recent, Math.min(8, SCAN_CONCURRENCY), async file => {
		const head = await readFileHeadText(file.filePath, ID_LOOKUP_HEAD_BYTES);
		if (!head) return null;
		const foundId = extractJsonStringField(head, ["sessionId"]);
		return foundId === id ? file.filePath : null;
	});
	return matches.find((found): found is string => found !== null) ?? null;
}

export async function readGeminiActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.gemini;
	const tmpDir = resolveGeminiTmpDir(config);
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];

	const scan = await scanGeminiSessionFiles(tmpDir);
	if (scan.permissionError) {
		const hint = `Grant read access to Gemini CLI directory (${tmpDir})`;
		return {
			items: [],
			warnings: [hint],
			health: {
				source: "gemini",
				enabled,
				available: false,
				error: "Permission denied reading Gemini CLI sessions",
				permissionHint: hint,
			},
		};
	}

	if (!scan.dirExists) {
		return {
			items: [],
			warnings,
			health: { source: "gemini", enabled, available: false, itemCount: 0 },
		};
	}

	const scanBudget = Math.min(scan.files.length, Math.max(limit * 3, 60));
	const candidates = scan.files.slice(0, scanBudget);
	const projectRootCache = new Map<string, Promise<string | undefined>>();
	const getProjectRootForHash = (hashDir: string): Promise<string | undefined> => {
		let pending = projectRootCache.get(hashDir);
		if (!pending) {
			pending = readGeminiProjectRoot(path.join(tmpDir, hashDir));
			projectRootCache.set(hashDir, pending);
		}
		return pending;
	};

	const parsedItems = await mapConcurrent(
		candidates,
		SCAN_CONCURRENCY,
		async (candidate): Promise<ActivityItem | null> => {
			const fallbackCwd = await getProjectRootForHash(candidate.hashDir);
			const session = await parseGeminiSessionFile(candidate.filePath, candidate, fallbackCwd);
			if (!session) return null;
			if (options.sinceMs !== undefined && session.updatedMs < options.sinceMs) return null;

			const firstUser = session.entries.find(e => e.role === "user")?.text;
			const lastAssistant = [...session.entries].reverse().find(e => e.role === "assistant")?.text;
			const title = cleanLine(session.summary || firstUser || session.sessionId, 120);
			const summaryParts: string[] = [];
			if (session.summary && session.summary !== title) summaryParts.push(session.summary);
			else if (firstUser && firstUser !== title) summaryParts.push(`Prompt: ${cleanLine(firstUser, 200)}`);
			if (lastAssistant) summaryParts.push(`Latest: ${cleanLine(lastAssistant, 200)}`);
			if (session.oversized) {
				summaryParts.push(`Oversized session (${(candidate.size / (1024 * 1024)).toFixed(1)} MB)`);
			}
			const summary = cleanLine(summaryParts.join(" | ") || firstUser || title, 320);
			const project = session.cwd ? path.basename(session.cwd) || undefined : undefined;

			return {
				source: "gemini",
				id: candidate.relativePath,
				title,
				summary,
				...(session.cwd ? { cwd: session.cwd } : {}),
				...(project ? { project } : {}),
				timestamp: new Date(session.createdMs).toISOString(),
				updatedAt: new Date(session.updatedMs).toISOString(),
				metadata: {
					sessionId: session.sessionId,
					relativePath: candidate.relativePath,
					filePath: candidate.filePath,
					projectHash: candidate.hashDir,
					messageCount: session.entries.length,
					...(session.oversized ? { oversized: true } : {}),
				},
			} satisfies ActivityItem;
		},
	);

	const items = parsedItems
		.filter((item): item is ActivityItem => item !== null)
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
		.slice(0, limit);

	return {
		items,
		warnings,
		health: {
			source: "gemini",
			enabled,
			available: true,
			itemCount: scan.files.length,
		},
	};
}

export async function readGeminiSessionDetail(filePath: string, maxChars = 16_000): Promise<ActivityDetail | null> {
	let st: { size: number; mtimeMs: number; birthtimeMs: number; isFile(): boolean };
	try {
		st = await fs.stat(filePath);
		if (!st.isFile()) return null;
	} catch {
		return null;
	}

	const hashDirPath = path.dirname(path.dirname(filePath));
	const fallbackCwd = await readGeminiProjectRoot(hashDirPath);
	const session = await parseGeminiSessionFile(filePath, st, fallbackCwd);
	if (!session) return null;

	const firstUser = session.entries.find(e => e.role === "user")?.text;
	const title = cleanLine(session.summary || firstUser || session.sessionId, 120);
	const formatted: string[] = [];
	let totalChars = 0;
	let truncated = false;

	if (session.oversized) {
		const note = `[Oversized Gemini session (${(st.size / (1024 * 1024)).toFixed(1)} MB) — bounded head/tail summary]`;
		formatted.push(note);
		totalChars += note.length + 2;
	}

	for (const entry of session.entries) {
		const prefix = entry.role === "user" ? "User" : "Gemini";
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

	const project = session.cwd ? path.basename(session.cwd) || undefined : undefined;
	return {
		source: "gemini",
		id: session.sessionId,
		title,
		summary: cleanLine(session.summary || firstUser || title, 320),
		...(session.cwd ? { cwd: session.cwd } : {}),
		...(project ? { project } : {}),
		timestamp: new Date(session.createdMs).toISOString(),
		updatedAt: new Date(session.updatedMs).toISOString(),
		content: formatted.join("\n\n"),
		entries: session.entries,
		metadata: {
			filePath,
			sessionId: session.sessionId,
			messageCount: session.entries.length,
			...(session.oversized ? { oversized: true } : {}),
		},
	};
}

export async function checkGeminiHealth(config: ActivitySourcesConfig): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.gemini;
	const tmpDir = resolveGeminiTmpDir(config);
	try {
		const scan = await scanGeminiSessionFiles(tmpDir);
		if (scan.permissionError) {
			return {
				source: "gemini",
				enabled,
				available: false,
				error: "Permission denied reading Gemini CLI sessions",
				permissionHint: `Grant read access to Gemini CLI directory (${tmpDir})`,
			};
		}
		if (!scan.dirExists) {
			return { source: "gemini", enabled, available: false, itemCount: 0 };
		}
		return {
			source: "gemini",
			enabled,
			available: true,
			itemCount: scan.files.length,
		};
	} catch (err) {
		if (isPermissionError(err)) {
			return {
				source: "gemini",
				enabled,
				available: false,
				error: "Permission denied reading Gemini CLI sessions",
				permissionHint: `Grant read access to Gemini CLI directory (${tmpDir})`,
			};
		}
		if (isEnoent(err)) {
			return { source: "gemini", enabled, available: false, itemCount: 0 };
		}
		return {
			source: "gemini",
			enabled,
			available: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
