import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	ActivityDetail,
	ActivityDetailEntry,
	ActivityItem,
	ActivityReaderResult,
	ActivityReadOptions,
	ActivitySourceHealth,
	ActivitySourcesConfig,
} from "../types";
import { scanJsonlHeadTail } from "./jsonl-scan";

const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const MAX_DETAIL_READ_BYTES = 4 * 1024 * 1024;
const SCAN_CONCURRENCY = 16;
const DEFAULT_LIMIT = 25;

const HARNESS_TAGS = new Set([
	"system-reminder",
	"command-name",
	"command-message",
	"command-args",
	"local-command-stdout",
	"local-command-stderr",
	"local-command-caveat",
	"task-notification",
	"user-prompt-submit-hook",
	"ide_opened_file",
	"ide_selection",
]);
const OPENING_TAG_RE = /^<([\w-]+)>/;

interface ClaudeHistoryEntry {
	sessionId: string;
	firstMessage?: string;
	lastMessage?: string;
	project?: string;
	createdMs: number;
	modifiedMs: number;
	messageCount: number;
}

interface CandidateClaudeFile {
	filePath: string;
	relativePath: string;
	projectDirName: string;
	sessionId: string;
	mtimeMs: number;
	birthtimeMs: number;
	size: number;
}

export function resolveClaudeRoot(config: ActivitySourcesConfig): string {
	return path.resolve(config.claudeRoot || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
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

function isPureHarnessText(text: string): boolean {
	let rest = text.trim();
	if (!rest) return true;
	while (rest) {
		const tag = OPENING_TAG_RE.exec(rest)?.[1];
		if (!tag || !HARNESS_TAGS.has(tag)) return false;
		const closeTag = `</${tag}>`;
		const endIdx = rest.indexOf(closeTag);
		if (endIdx < 0) return false;
		rest = rest.slice(endIdx + closeTag.length).trimStart();
	}
	return true;
}

function extractTextFromClaudeContent(content: unknown, filterHarness: boolean): string {
	if (typeof content === "string") {
		if (filterHarness && isPureHarnessText(content)) return "";
		return content.trim();
	}
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string") {
			if (filterHarness && isPureHarnessText(rec.text)) continue;
			if (rec.text.trim()) parts.push(rec.text.trim());
		}
	}
	return parts.join("\n").trim();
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

async function readClaudeHistory(root: string): Promise<Map<string, ClaudeHistoryEntry>> {
	const index = new Map<string, ClaudeHistoryEntry>();
	const historyPath = path.join(root, "history.jsonl");
	try {
		const st = await fs.stat(historyPath);
		if (!st.isFile() || st.size === 0) return index;
		const readLen = Math.min(st.size, MAX_HISTORY_BYTES);
		const offset = Math.max(0, st.size - readLen);
		const fh = await fs.open(historyPath, "r");
		let raw: string;
		try {
			const buf = Buffer.alloc(readLen);
			const { bytesRead } = await fh.read(buf, 0, readLen, offset);
			raw = buf.subarray(0, bytesRead).toString("utf8");
		} finally {
			await fh.close();
		}
		const lines = offset > 0 ? raw.split("\n").slice(1) : raw.split("\n");
		for (const line of lines) {
			const rec = parseJsonObject(line);
			if (!rec) continue;
			const sessionId =
				typeof rec.sessionId === "string"
					? rec.sessionId.trim()
					: typeof rec.session_id === "string"
						? rec.session_id.trim()
						: "";
			const ts = parseTimestampMs(rec.timestamp ?? rec.ts);
			if (!sessionId || ts === null) continue;
			const rawPrompt =
				typeof rec.display === "string"
					? rec.display
					: typeof rec.prompt === "string"
						? rec.prompt
						: typeof rec.text === "string"
							? rec.text
							: "";
			const prompt = rawPrompt.trim() ? cleanLine(rawPrompt, 240) : undefined;
			const project = typeof rec.project === "string" && rec.project.trim() ? rec.project.trim() : undefined;

			const existing = index.get(sessionId);
			if (!existing) {
				index.set(sessionId, {
					sessionId,
					firstMessage: prompt,
					lastMessage: prompt,
					project,
					createdMs: ts,
					modifiedMs: ts,
					messageCount: 1,
				});
			} else {
				if (ts < existing.createdMs) {
					existing.createdMs = ts;
					if (prompt) existing.firstMessage = prompt;
				}
				if (ts >= existing.modifiedMs) {
					existing.modifiedMs = ts;
					if (prompt) existing.lastMessage = prompt;
				}
				if (!existing.firstMessage && prompt) existing.firstMessage = prompt;
				if (!existing.project && project) existing.project = project;
				existing.messageCount += 1;
			}
		}
	} catch {
		// history.jsonl is optional
	}
	return index;
}

async function readCustomTitle(transcriptPath: string, sessionId: string): Promise<string | undefined> {
	const sidecarPath = path.join(path.dirname(transcriptPath), sessionId, "custom-title.json");
	try {
		const raw = await fs.readFile(sidecarPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const rec = parsed as Record<string, unknown>;
		const title =
			typeof rec.customTitle === "string" ? rec.customTitle : typeof rec.title === "string" ? rec.title : undefined;
		return title?.trim() ? cleanLine(title, 160) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Claude Code encodes a project cwd into its `projects/` directory name by
 * replacing every non-alphanumeric character with `-`
 * (`/Users/zach/AiProject/oh-my-pi` → `-Users-zach-AiProject-oh-my-pi`).
 */
function encodeProjectDir(project: string): string {
	return project.replace(/[^a-zA-Z0-9]/g, "-");
}

async function readRegisteredProjects(root: string): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	// Support both standard `~/.claude` + `~/.claude.json` and `CLAUDE_CONFIG_DIR/.claude.json`.
	const candidates = [path.join(path.dirname(root), ".claude.json"), path.join(root, ".claude.json")];
	for (const configPath of candidates) {
		try {
			const raw = await fs.readFile(configPath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
			const projects = (parsed as Record<string, unknown>).projects;
			if (!projects || typeof projects !== "object" || Array.isArray(projects)) continue;
			for (const projectPath of Object.keys(projects as Record<string, unknown>)) {
				if (path.isAbsolute(projectPath)) {
					map.set(encodeProjectDir(projectPath), projectPath);
				}
			}
		} catch {
			// .claude.json is optional
		}
	}
	return map;
}

function decodeEncodedProjectDir(encoded: string, registeredProjects: ReadonlyMap<string, string>): string | undefined {
	const exact = registeredProjects.get(encoded);
	if (exact) return exact;
	if (!encoded.startsWith("-")) return undefined;
	return encoded.replaceAll("-", path.sep);
}

function extractInlineTitle(rec: Record<string, unknown>): { customTitle?: string; aiTitle?: string } {
	if (rec.type === "custom-title") {
		const raw =
			typeof rec.customTitle === "string" ? rec.customTitle : typeof rec.title === "string" ? rec.title : undefined;
		return raw?.trim() ? { customTitle: cleanLine(raw, 160) } : {};
	}
	if (rec.type === "ai-title") {
		const raw = typeof rec.aiTitle === "string" ? rec.aiTitle : typeof rec.title === "string" ? rec.title : undefined;
		return raw?.trim() ? { aiTitle: cleanLine(raw, 160) } : {};
	}
	return {};
}

async function scanClaudeProjectFiles(
	root: string,
): Promise<{ files: CandidateClaudeFile[]; permissionError: boolean }> {
	const raw: Array<{ filePath: string; relativePath: string; projectDirName: string; sessionId: string }> = [];
	let sawPermissionError = false;

	for (const containerName of ["projects", ".projects"]) {
		const container = path.join(root, containerName);
		let projectDirs: Array<{ name: string; isDirectory(): boolean }>;
		try {
			projectDirs = await fs.readdir(container, { withFileTypes: true });
		} catch (err) {
			if (isPermissionError(err)) sawPermissionError = true;
			continue;
		}
		for (const dir of projectDirs) {
			if (!dir.isDirectory()) continue;
			const dirPath = path.join(container, dir.name);
			const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
			for (const entry of entries) {
				if (entry.isFile() && entry.name.endsWith(".jsonl")) {
					raw.push({
						filePath: path.join(dirPath, entry.name),
						relativePath: path.posix.join(containerName, dir.name, entry.name),
						projectDirName: dir.name,
						sessionId: entry.name.slice(0, -".jsonl".length),
					});
				}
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
			} satisfies CandidateClaudeFile;
		} catch {
			return null;
		}
	});

	const files = stated.filter((f): f is CandidateClaudeFile => f !== null);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return { files, permissionError: sawPermissionError && files.length === 0 };
}

export async function readClaudeActivity(
	config: ActivitySourcesConfig,
	options: ActivityReadOptions = {},
): Promise<ActivityReaderResult> {
	const enabled = config.enabledSources.claude;
	const root = resolveClaudeRoot(config);
	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const warnings: string[] = [];

	try {
		await fs.access(root);
	} catch (err) {
		if (isPermissionError(err)) {
			const hint = `Grant read access to Claude Code directory (${root})`;
			return {
				items: [],
				warnings: [hint],
				health: {
					source: "claude",
					enabled,
					available: false,
					error: "Permission denied reading Claude directory",
					permissionHint: hint,
				},
			};
		}
		return {
			items: [],
			warnings,
			health: { source: "claude", enabled, available: false, itemCount: 0 },
		};
	}

	const [historyMap, scan, registeredProjects] = await Promise.all([
		readClaudeHistory(root),
		scanClaudeProjectFiles(root),
		readRegisteredProjects(root),
	]);
	if (scan.permissionError) {
		const hint = `Grant read access to Claude projects directory (${path.join(root, "projects")})`;
		return {
			items: [],
			warnings: [hint],
			health: {
				source: "claude",
				enabled,
				available: false,
				error: "Permission denied reading Claude projects",
				permissionHint: hint,
			},
		};
	}

	const scanBudget = Math.min(scan.files.length, Math.max(limit * 3, 60));
	const candidates = scan.files.slice(0, scanBudget);
	const seenSessionIds = new Set<string>();

	const parsedFiles = await mapConcurrent(
		candidates,
		SCAN_CONCURRENCY,
		async (candidate): Promise<ActivityItem | null> => {
			try {
				const history = historyMap.get(candidate.sessionId);

				let cwd: string | undefined = history?.project;
				let firstUser: string | undefined = history?.firstMessage;
				let headCustomTitle: string | undefined;
				let headAiTitle: string | undefined;
				let tailCustomTitle: string | undefined;
				let tailAiTitle: string | undefined;
				let lastAssistant: string | undefined;
				let model: string | undefined;
				let firstTs: number | null = history?.createdMs ?? null;
				let lastTs: number | null = history?.modifiedMs ?? null;

				const [customTitle] = await Promise.all([
					readCustomTitle(candidate.filePath, candidate.sessionId),
					scanJsonlHeadTail(candidate.filePath, candidate.size, {
						onHeadLine: line => {
							const rec = parseJsonObject(line);
							if (!rec) return;
							const inlineTitles = extractInlineTitle(rec);
							if (inlineTitles.customTitle) headCustomTitle = inlineTitles.customTitle;
							if (inlineTitles.aiTitle) headAiTitle = inlineTitles.aiTitle;
							if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) cwd = rec.cwd.trim();
							const ts = parseTimestampMs(rec.timestamp);
							if (ts !== null && firstTs === null) firstTs = ts;
							if (rec.type === "user" && rec.isSidechain !== true && rec.isMeta !== true && !firstUser) {
								const msg =
									rec.message && typeof rec.message === "object"
										? (rec.message as Record<string, unknown>)
										: null;
								const text = extractTextFromClaudeContent(msg?.content, true);
								if (text) firstUser = cleanLine(text, 240);
							}
						},
						isHeadSatisfied: () => Boolean(cwd && firstUser),
						onTailLines: tailLines => {
							tailCustomTitle = undefined;
							tailAiTitle = undefined;
							lastAssistant = undefined;
							model = undefined;
							lastTs = history?.modifiedMs ?? null;

							for (const line of tailLines) {
								const rec = parseJsonObject(line);
								if (!rec) continue;
								const inlineTitles = extractInlineTitle(rec);
								if (inlineTitles.customTitle) tailCustomTitle = inlineTitles.customTitle;
								if (inlineTitles.aiTitle) tailAiTitle = inlineTitles.aiTitle;
								if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) cwd = rec.cwd.trim();
								const ts = parseTimestampMs(rec.timestamp);
								if (ts !== null) lastTs = Math.max(lastTs ?? 0, ts);
								if (rec.type === "assistant" && rec.isSidechain !== true) {
									const msg =
										rec.message && typeof rec.message === "object"
											? (rec.message as Record<string, unknown>)
											: null;
									if (msg && typeof msg.model === "string" && msg.model.trim()) model = msg.model.trim();
									const text = extractTextFromClaudeContent(msg?.content, false);
									if (text) lastAssistant = cleanLine(text, 240);
								}
							}
						},
						isTailSatisfied: () => Boolean(lastAssistant && lastTs !== null),
					}),
				]);

				const createdMs = firstTs ?? (candidate.birthtimeMs > 0 ? candidate.birthtimeMs : candidate.mtimeMs);
				const modifiedMs = lastTs ?? firstTs ?? candidate.mtimeMs;
				if (options.sinceMs !== undefined && modifiedMs < options.sinceMs) return null;

				const resolvedCwd = cwd ?? decodeEncodedProjectDir(candidate.projectDirName, registeredProjects);
				const project = resolvedCwd ? path.basename(resolvedCwd) || undefined : undefined;
				const inlineTitle = tailCustomTitle ?? headCustomTitle ?? tailAiTitle ?? headAiTitle;
				const title = customTitle || inlineTitle || cleanLine(firstUser ?? candidate.sessionId, 120);
				const summaryParts: string[] = [];
				if (firstUser && firstUser !== title) summaryParts.push(`Prompt: ${firstUser}`);
				if (lastAssistant) summaryParts.push(`Latest: ${lastAssistant}`);
				const summary = cleanLine(summaryParts.join(" | ") || firstUser || title, 320);

				seenSessionIds.add(candidate.sessionId);

				return {
					source: "claude",
					id: candidate.relativePath,
					title,
					summary,
					...(resolvedCwd ? { cwd: resolvedCwd } : {}),
					...(project ? { project } : {}),
					timestamp: new Date(createdMs).toISOString(),
					updatedAt: new Date(modifiedMs).toISOString(),
					metadata: {
						sessionId: candidate.sessionId,
						relativePath: candidate.relativePath,
						filePath: candidate.filePath,
						...(model ? { model } : {}),
						...(history?.messageCount ? { historyMessageCount: history.messageCount } : {}),
					},
				} satisfies ActivityItem;
			} catch {
				return null;
			}
		},
	);

	const items: ActivityItem[] = parsedFiles.filter((item): item is ActivityItem => item !== null);

	// Include recent history-only sessions if not already covered by a project transcript.
	for (const entry of historyMap.values()) {
		if (seenSessionIds.has(entry.sessionId)) continue;
		if (options.sinceMs !== undefined && entry.modifiedMs < options.sinceMs) continue;
		const title = cleanLine(entry.firstMessage ?? entry.lastMessage ?? entry.sessionId, 120);
		const summary = cleanLine(entry.lastMessage ?? entry.firstMessage ?? title, 320);
		const project = entry.project ? path.basename(entry.project) || undefined : undefined;
		items.push({
			source: "claude",
			id: `history:${entry.sessionId}`,
			title,
			summary,
			...(entry.project ? { cwd: entry.project } : {}),
			...(project ? { project } : {}),
			timestamp: new Date(entry.createdMs).toISOString(),
			updatedAt: new Date(entry.modifiedMs).toISOString(),
			metadata: {
				sessionId: entry.sessionId,
				historyOnly: true,
				historyMessageCount: entry.messageCount,
			},
		});
	}

	items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	const capped = items.slice(0, limit);

	return {
		items: capped,
		warnings,
		health: {
			source: "claude",
			enabled,
			available: true,
			itemCount: scan.files.length + Math.max(0, historyMap.size - scan.files.length),
		},
	};
}

export async function readClaudeSessionDetail(filePath: string, maxChars = 16_000): Promise<ActivityDetail | null> {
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

	const sessionId = path.basename(filePath, ".jsonl");
	const customTitle = await readCustomTitle(filePath, sessionId);
	let inlineCustomTitle: string | undefined;
	let inlineAiTitle: string | undefined;
	let cwd: string | undefined;
	let createdMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
	let modifiedMs = st.mtimeMs;
	let seenTimestamp = false;
	const entries: ActivityDetailEntry[] = [];

	for (const line of raw.split("\n")) {
		const rec = parseJsonObject(line);
		if (!rec) continue;
		const inlineTitles = extractInlineTitle(rec);
		if (inlineTitles.customTitle) inlineCustomTitle = inlineTitles.customTitle;
		if (inlineTitles.aiTitle) inlineAiTitle = inlineTitles.aiTitle;
		if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) cwd = rec.cwd.trim();
		if (rec.isSidechain === true) continue;
		if (rec.type !== "user" && rec.type !== "assistant") continue;
		if (rec.type === "user" && rec.isMeta === true) continue;
		const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : null;
		if (!msg) continue;
		const text = extractTextFromClaudeContent(msg.content, rec.type === "user");
		if (!text) continue;
		const ts = parseTimestampMs(rec.timestamp);
		if (ts !== null) {
			if (!seenTimestamp) {
				createdMs = ts;
				seenTimestamp = true;
			}
			modifiedMs = Math.max(modifiedMs, ts);
		}
		entries.push({
			role: rec.type,
			text,
			...(ts !== null ? { timestamp: new Date(ts).toISOString() } : {}),
		});
	}

	const firstUser = entries.find(e => e.role === "user")?.text;
	const title = customTitle || inlineCustomTitle || inlineAiTitle || cleanLine(firstUser ?? sessionId, 120);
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
		source: "claude",
		id: sessionId,
		title,
		summary: cleanLine(firstUser || entries[0]?.text || title, 320),
		...(cwd ? { cwd } : {}),
		...(project ? { project } : {}),
		timestamp: new Date(createdMs).toISOString(),
		updatedAt: new Date(modifiedMs).toISOString(),
		content: formatted.join("\n\n"),
		entries,
		metadata: {
			filePath,
			sessionId,
			turnCount: entries.length,
			...(st.size > MAX_DETAIL_READ_BYTES ? { truncatedRead: true } : {}),
		},
	};
}

export async function checkClaudeHealth(config: ActivitySourcesConfig): Promise<ActivitySourceHealth> {
	const enabled = config.enabledSources.claude;
	const root = resolveClaudeRoot(config);
	try {
		await fs.access(root);
		const scan = await scanClaudeProjectFiles(root);
		if (scan.permissionError) {
			return {
				source: "claude",
				enabled,
				available: false,
				error: "Permission denied reading Claude projects",
				permissionHint: `Grant read access to Claude Code directory (${root})`,
			};
		}
		return {
			source: "claude",
			enabled,
			available: true,
			itemCount: scan.files.length,
		};
	} catch (err) {
		if (isPermissionError(err)) {
			return {
				source: "claude",
				enabled,
				available: false,
				error: "Permission denied reading Claude directory",
				permissionHint: `Grant read access to Claude Code directory (${root})`,
			};
		}
		if (isEnoent(err)) {
			return { source: "claude", enabled, available: false, itemCount: 0 };
		}
		return {
			source: "claude",
			enabled,
			available: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
