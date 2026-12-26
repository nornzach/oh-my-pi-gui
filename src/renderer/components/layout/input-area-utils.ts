/**
 * Input area utilities: file handling, fuzzy matching, and command filtering.
 */

import type { FsTreeEntry } from "../../../shared/ipc-types";
import type { ComposerAudio, ComposerImage } from "../../stores/composer";

const MENTION_FS_DEPTH = 8;
const MENTION_FS_MAX_ENTRIES = 2000;
const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** WAV/MP3 MIME types accepted natively as inline audio attachments (matching Core omp pass / GPT-6.3 Astra). */
const INLINE_AUDIO_MIME_MAP: Readonly<Record<string, "audio/wav" | "audio/mpeg">> = {
	"audio/wav": "audio/wav",
	"audio/x-wav": "audio/wav",
	"audio/wave": "audio/wav",
	"audio/mpeg": "audio/mpeg",
	"audio/mp3": "audio/mpeg",
};
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|opus|flac|aac|aiff|aif|wma)$/i;
export const MAX_INLINE_AUDIO_BYTES = 20 * 1024 * 1024;
/** Aggregate raw audio cap across all staged clips so JSONL stays comfortably below Core's 64 MiB frame limit. */
export const MAX_TOTAL_INLINE_AUDIO_BYTES = 24 * 1024 * 1024;

export class AudioTooLargeError extends Error {
	readonly limitMb: number;

	constructor(limitBytes: number) {
		const limitMb = Math.round(limitBytes / (1024 * 1024));
		super(`Audio file exceeds ${limitMb} MB limit`);
		this.name = "AudioTooLargeError";
		this.limitMb = limitMb;
	}
}

/** Estimate raw decoded byte length from a base64 payload without allocating a copy. */
export function estimateBase64DecodedBytes(base64: string): number {
	const trimmed = base64.trim();
	if (trimmed.length === 0) return 0;
	const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

/** Decode base64 audio into bytes (uses native `Uint8Array.fromBase64` when available). */
export function audioBase64ToBytes(data: string): Uint8Array<ArrayBuffer> {
	const ctor = Uint8Array as typeof Uint8Array & { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> };
	if (typeof ctor.fromBase64 === "function") {
		return ctor.fromBase64(data);
	}
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** Filter newly read audio attachments against the aggregate inline audio budget. */
export function stageInlineAudios(
	existing: readonly ComposerAudio[],
	incoming: readonly ComposerAudio[],
): { added: ComposerAudio[]; exceededTotalLimit: boolean } {
	let usedBytes = existing.reduce((sum, audio) => sum + estimateBase64DecodedBytes(audio.content.data), 0);
	const added: ComposerAudio[] = [];
	let exceededTotalLimit = false;
	for (const audio of incoming) {
		const size = estimateBase64DecodedBytes(audio.content.data);
		if (usedBytes + size > MAX_TOTAL_INLINE_AUDIO_BYTES) {
			exceededTotalLimit = true;
			continue;
		}
		usedBytes += size;
		added.push(audio);
	}
	return { added, exceededTotalLimit };
}

/** Cap on completion menu items. */
export const MAX_MENU_ITEMS = 8;
/** Cap on fuzzy file results shown above the scheme entries in the @ menu. */
export const MAX_MENTION_FILE_ITEMS = 20;
/** Internal URL schemes always offered in the @ menu, below file results. */
export const MENTION_SCHEMES = [
	"session://",
	"skill://",
	"memory://",
	"rule://",
	"git://",
	"pr://",
	"mr://",
	"issue://",
	"agent://",
	"proc://",
	"history://",
	"local://plan.md",
	"cfg://",
	"ssh://",
	"security://",
	"vault://",
	"conflict://",
	"mcp://",
	"omp://",
];

/**
 * Slash-command query at buffer end. TUI parity (`autocomplete.ts` uses
 * `[^\s/]*`): the name token accepts any non-space, non-slash chars — digits
 * (`p4-case-rename`) and `:` (namespaced names like `skill:p4-case-rename`)
 * included. Anything narrower silently disables the menu.
 */
export const SLASH_NAME_RE = /(^|\s)\/([^\s/]*)$/;
/** `/cmd <args>` with the slash at buffer start; same token charset. */
export const SLASH_ARG_RE = /^\/([^\s/]+)\s(.+)$/;

/** Subsequence fuzzy score on pre-lowercased strings; null = no match. Earlier + denser wins. */
export function fuzzyScoreLower(lowerQuery: string, lowerTarget: string): number | null {
	if (lowerQuery.length === 0) return 0;
	let qi = 0;
	let score = 0;
	let last = -2;
	for (let ti = 0; ti < lowerTarget.length && qi < lowerQuery.length; ti++) {
		if (lowerTarget[ti] === lowerQuery[qi]) {
			score += ti === last + 1 ? 2 : 1;
			last = ti;
			qi++;
		}
	}
	return qi === lowerQuery.length ? score : null;
}

/** Subsequence fuzzy score; null = no match. Earlier + denser wins. */
export function fuzzyScore(query: string, target: string): number | null {
	return fuzzyScoreLower(query.toLowerCase(), target.toLowerCase());
}

/** Collect workspace-relative file paths from an fs:list tree (files only). */
function flattenFilePaths(entries: FsTreeEntry[], out: string[]): void {
	for (const entry of entries) {
		if (entry.kind === "file") out.push(entry.path);
		else if (entry.children) flattenFilePaths(entry.children, out);
	}
}

/** @mention file lists, cached per session cwd; inflight dedupes concurrent walks. */
const mentionFileInflight = new Map<string, Promise<string[]>>();
const lowerMentionFileCache = new WeakMap<readonly string[], readonly string[]>();
export const mentionFileCache = new Map<string, string[]>();

/** Return pre-lowercased parallel array for a cached mention file list (computed once per array). */
export function lowercasedMentionFiles(paths: readonly string[]): readonly string[] {
	const cached = lowerMentionFileCache.get(paths);
	if (cached) return cached;
	const lowered = paths.map(filePath => filePath.toLowerCase());
	lowerMentionFileCache.set(paths, lowered);
	return lowered;
}

export function listMentionFiles(cwd: string, tabId?: string | null): Promise<string[]> {
	const cached = mentionFileCache.get(cwd);
	if (cached) return Promise.resolve(cached);
	const inflight = mentionFileInflight.get(cwd);
	if (inflight) return inflight;
	const task = window.omp.fs
		.list(undefined, MENTION_FS_DEPTH, MENTION_FS_MAX_ENTRIES, tabId ?? undefined)
		.then(result => {
			const paths: string[] = [];
			if (result.ok) flattenFilePaths(result.entries, paths);
			paths.sort();
			lowerMentionFileCache.set(
				paths,
				paths.map(filePath => filePath.toLowerCase()),
			);
			mentionFileCache.set(cwd, paths);
			return paths;
		})
		.catch(() => {
			// Best-effort: on IPC failure the @ menu falls back to scheme entries
			// only; nothing is cached so the next attempt retries the walk.
			return [] as string[];
		})
		.finally(() => {
			mentionFileInflight.delete(cwd);
		});
	mentionFileInflight.set(cwd, task);
	return task;
}

export function isInlineImage(file: File): boolean {
	return INLINE_IMAGE_TYPES.has(file.type);
}

/** Resolve canonical `audio/wav` or `audio/mpeg` MIME for an inline audio attachment, or null if unsupported. */
export function resolveInlineAudioMime(file: Pick<File, "type" | "name">): "audio/wav" | "audio/mpeg" | null {
	const normalizedType = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
	const byType = INLINE_AUDIO_MIME_MAP[normalizedType];
	if (byType) return byType;
	const lowerName = file.name.toLowerCase();
	if (lowerName.endsWith(".wav")) return "audio/wav";
	if (lowerName.endsWith(".mp3")) return "audio/mpeg";
	return null;
}

export function isInlineAudio(file: Pick<File, "type" | "name">): boolean {
	return resolveInlineAudioMime(file) !== null;
}

/** True when a file name or path points to any Core-recognized audio container. */
export function isAudioFilePath(nameOrPath: string): boolean {
	return AUDIO_EXT_RE.test(nameOrPath.trim());
}

function createBlobPreview(blob: Blob): string | null {
	if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
	try {
		const url = URL.createObjectURL(blob);
		return typeof url === "string" && url.startsWith("blob:") ? url : null;
	} catch {
		return null;
	}
}

export function fileToImage(file: File): Promise<ComposerImage> {
	const { promise, resolve, reject } = Promise.withResolvers<ComposerImage>();
	const reader = new FileReader();
	reader.onload = () => {
		const dataUrl = String(reader.result);
		const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
		resolve({
			content: { type: "image", data: base64, mimeType: file.type || "image/png" },
			preview: createBlobPreview(file) ?? dataUrl,
		});
	};
	reader.onerror = () => reject(reader.error);
	reader.readAsDataURL(file);
	return promise;
}

export function fileToAudio(file: File): Promise<ComposerAudio> {
	const mimeType = resolveInlineAudioMime(file);
	if (!mimeType) return Promise.reject(new Error("Unsupported audio format"));
	if (file.size > MAX_INLINE_AUDIO_BYTES) {
		return Promise.reject(new AudioTooLargeError(MAX_INLINE_AUDIO_BYTES));
	}
	const { promise, resolve, reject } = Promise.withResolvers<ComposerAudio>();
	const reader = new FileReader();
	reader.onload = () => {
		const rawDataUrl = String(reader.result);
		const base64 = rawDataUrl.slice(rawDataUrl.indexOf(",") + 1);
		resolve({
			name: file.name || (mimeType === "audio/wav" ? "audio.wav" : "audio.mp3"),
			content: { type: "audio", data: base64, mimeType },
		});
	};
	reader.onerror = () => reject(reader.error);
	reader.readAsDataURL(file);
	return promise;
}

/**
 * Composer mention for a dropped file: workspace-relative when the file sits
 * under `cwd`, absolute otherwise. Quote paths that the agent's mention
 * parser would split or trim.
 */
export function droppedFileMention(filePath: string, cwd: string): string {
	const normalized = filePath.replace(/\\/g, "/");
	const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
	const relative = root && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : filePath;
	if (!/[\s@"']|^[\x60([{<]|[)\]}>.,;:!?\x60]$/.test(relative) && /[./\\]/.test(relative)) return `@${relative}`;
	const quote = relative.includes('"') ? "'" : '"';
	return `@${quote}${relative}${quote}`;
}

/** Serialize file mentions alongside user text without repeating manually typed mentions. */
export function appendMentions(draft: string, mentions: string[]): string {
	if (mentions.length === 0) return draft;
	const existing = new Set(Array.from(draft.matchAll(/(?:^|\s)(@(?:"[^"]+"|'[^']+'|[^\s@]+))/g), match => match[1]));
	const additions = mentions.filter(mention => !existing.has(mention));
	if (additions.length === 0) return draft;
	const separator = draft && !/\s$/.test(draft) ? " " : "";
	return `${draft}${separator}${additions.join(" ")}`;
}
