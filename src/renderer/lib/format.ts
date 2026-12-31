/**
 * Formatting + small value-extraction utilities shared by renderer components.
 */

import { languageDetails } from "../../shared/languages";
import { truncateMiddle } from "../../shared/text";
import { parseAnsi } from "./ansi";
import { getCurrentLanguage, translate } from "./i18n";
import { PREVIEW_TEXT_CHARS } from "./preview";

/** Deterministic avatar hue from a name (Linear-style initial badges). */
export function avatarHue(name: string): number {
	let hash = 0;
	for (let index = 0; index < name.length; index++) hash = (hash * 31 + name.charCodeAt(index)) | 0;
	return Math.abs(hash) % 360;
}

/** Join class names, dropping falsy parts. */
export function cx(...parts: Array<string | false | null | undefined>): string {
	return parts.filter(Boolean).join(" ");
}

/** "just now" / "8m" / "3h" / "2d" / "Aug 2" */
export function formatTimeAgo(iso: string | undefined | null, options?: { compact?: boolean }): string {
	if (!iso) return "";
	const then = Date.parse(iso);
	if (Number.isNaN(then)) return "";
	const seconds = Math.max(0, (Date.now() - then) / 1000);
	if (seconds < 45) return translate(options?.compact ? "time.nowShort" : "time.justNow");
	if (seconds < 3600) return translate("time.minutesShort", { count: Math.floor(seconds / 60) });
	if (seconds < 86_400) return translate("time.hoursShort", { count: Math.floor(seconds / 3600) });
	if (seconds < 604_800) return translate("time.daysShort", { count: Math.floor(seconds / 86_400) });
	const locale = languageDetails(getCurrentLanguage()).locale;
	return new Date(then).toLocaleDateString(locale, { month: "short", day: "numeric" });
}

/** Compact clock label — no seconds; same-day times shrink to HH:MM. */
export function formatClock(value: number | string | undefined | null): string {
	const timestamp = toMs(value);
	if (timestamp == null) return "";
	const date = new Date(timestamp);
	const now = new Date();
	const locale = languageDetails(getCurrentLanguage()).locale;
	const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
	if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString(locale, time);
	if (date.getFullYear() === now.getFullYear()) {
		return date.toLocaleString(locale, { month: "short", day: "numeric", ...time });
	}
	return date.toLocaleString(locale, { year: "numeric", month: "short", day: "numeric", ...time });
}

/** Compact hour/minute label for dense visual timelines. */
export function formatShortClock(value: number | string | undefined | null): string {
	const timestamp = toMs(value);
	const locale = languageDetails(getCurrentLanguage()).locale;
	return timestamp == null
		? ""
		: new Date(timestamp).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** Accepts epoch ms (number) or ISO strings. */
function toMs(value: number | string | undefined | null): number | null {
	if (value == null) return null;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	const t = Date.parse(value);
	return Number.isNaN(t) ? null : t;
}

/** Human duration from a start/end pair (epoch ms or ISO). */
export function durationBetween(
	start: number | string | undefined | null,
	end: number | string | undefined | null,
): string | null {
	const s = toMs(start);
	const e = toMs(end);
	if (s == null) return null;
	const ms = Math.max(0, (e ?? Date.now()) - s);
	return formatDuration(ms);
}

/** Compact locale-aware duration for dense status surfaces. */
export function formatDuration(ms: number): string {
	if (ms < 1000) return translate("time.millisecondsShort", { count: Math.round(ms) });
	if (ms < 60_000) return translate("time.secondsDecimalShort", { count: (ms / 1000).toFixed(1) });
	// Round once, so 59m 59.6s carries into "1h", never "59m 60s".
	const totalSeconds = Math.round(ms / 1000);
	if (totalSeconds < 3600)
		return translate("time.minutesSecondsShort", {
			minutes: Math.floor(totalSeconds / 60),
			seconds: totalSeconds % 60,
		});
	// From an hour up, the two largest units, rounded down like the CLI: "2h 30m", "5d 2h".
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 24 * 60) {
		const hours = Math.floor(totalMinutes / 60);
		const minutes = totalMinutes % 60;
		return minutes > 0
			? translate("time.hoursMinutesShort", { hours, minutes })
			: translate("time.hoursShort", { count: hours });
	}
	const totalHours = Math.floor(totalMinutes / 60);
	const days = Math.floor(totalHours / 24);
	const hours = totalHours % 24;
	return hours > 0 ? translate("time.daysHoursShort", { days, hours }) : translate("time.daysShort", { count: days });
}

const EXT_LANG: Record<string, string> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	rb: "ruby",
	rs: "rust",
	go: "go",
	java: "java",
	kt: "kotlin",
	swift: "swift",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	hpp: "cpp",
	cs: "csharp",
	php: "php",
	pl: "perl",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	fish: "bash",
	ps1: "powershell",
	json: "json",
	jsonc: "json",
	yaml: "yaml",
	yml: "yaml",
	toml: "ini",
	xml: "xml",
	html: "xml",
	htm: "xml",
	vue: "xml",
	svg: "xml",
	css: "css",
	scss: "scss",
	less: "less",
	sql: "sql",
	md: "markdown",
	markdown: "markdown",
	graphql: "graphql",
	gql: "graphql",
	proto: "protobuf",
	lua: "lua",
	r: "r",
	dart: "dart",
	ex: "elixir",
	exs: "elixir",
	hs: "haskell",
	zig: "zig",
};

/** Guess a highlight.js language from a file path's extension. */
export function languageFromPath(path: string | null | undefined): string {
	if (!path) return "plaintext";
	const dot = path.lastIndexOf(".");
	if (dot < 0) return "plaintext";
	return EXT_LANG[path.slice(dot + 1).toLowerCase()] ?? "plaintext";
}

/** 950 → "950", 12_300 → "12.3k", 1_500_000 → "1.5M" */
export function formatTokens(n: number | null | undefined): string {
	if (n == null || !Number.isFinite(n)) return "–";
	const abs = Math.abs(n);
	if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(Math.round(n));
}

export function formatBytes(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "0 B";
	if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`;
	if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${n} B`;
}

/** Format cost with safe fallback for NaN/null (which the wire sends when sidecar aggregates produce NaN). */
export function formatCost(n: number | null | undefined, decimals = 4): string {
	if (n == null || !Number.isFinite(n)) return "—";
	const threshold = 10 ** -decimals;
	if (n !== 0 && Math.abs(n) < threshold) return `${n < 0 ? "−" : ""}< $${threshold.toFixed(decimals)}`;
	return `$${n.toFixed(decimals)}`;
}

/** Format percentage with safe fallback for NaN/null/undefined. */
export function formatPercent(n: number | null | undefined, decimals = 1): string {
	return n != null && Number.isFinite(n) ? `${n.toFixed(decimals)}%` : "—";
}

export function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function basename(path: string | null | undefined): string {
	if (!path) return "";
	const parts = path.split(/[\\/]/);
	return parts[parts.length - 1] ?? path;
}

export function dirname(path: string | null | undefined): string {
	if (!path) return "";
	const parts = path.split(/[\\/]/);
	parts.pop();
	const joined = parts.join("/");
	// A bare filename ("README.md") has no directory — "/" would claim the
	// filesystem root; only genuinely rooted paths keep it.
	if (joined) return joined;
	return /^[\\/]/.test(path) ? "/" : "";
}

/** Collapse a home-dir prefix to "~" and middle-truncate long paths. */
export function shortenPath(path: string): string {
	const home = /^\/(Users|home)\/[^/]+/.exec(path);
	return truncateMiddle(home ? `~${path.slice(home[0].length)}` : path, 56);
}

/** Plain tool text: strip terminal controls/links and expand tabs before display. */
export function sanitizeToolText(text: string): string {
	return parseAnsi(text)
		.map(segment => segment.text)
		.join("")
		.replace(/\t/g, "    ");
}

/** First N lines within the shared DOM character ceiling. */
export function headLines(text: string, max: number): { head: string; omitted: number } {
	const charTruncated = text.length > PREVIEW_TEXT_CHARS;
	const capped = charTruncated ? text.slice(0, PREVIEW_TEXT_CHARS) : text;
	const lines = capped.split("\n");
	const visible = lines.slice(0, max);
	let omitted = Math.max(0, lines.length - visible.length);
	if (charTruncated) {
		omitted++;
		for (let i = PREVIEW_TEXT_CHARS; i < text.length; i++) if (text[i] === "\n") omitted++;
	}
	return { head: visible.join("\n"), omitted };
}

/**
 * Best-effort plain-text extraction from an unknown tool result payload.
 * Unwraps the live `AgentToolResult` envelope (`{ content, details }`) so a
 * renderer never sees the raw JSON of the envelope itself.
 */
export function resultText(result: unknown): string {
	if (result == null) return "";
	if (typeof result === "string") return result;
	if (typeof result === "number" || typeof result === "boolean") return String(result);
	if (Array.isArray(result)) return result.map(resultText).filter(Boolean).join("\n");
	if (typeof result === "object") {
		const r = result as Record<string, unknown>;
		// Non-text content block (image/toolUse/…): no text to extract.
		if (typeof r.type === "string" && r.type !== "text" && typeof r.text !== "string") return "";
		if (typeof r.content === "string") return r.content;
		// Live/hydrated envelope: content is an array of blocks — recurse into it
		// (text blocks yield their text; image/other blocks yield nothing).
		if (Array.isArray(r.content)) return resultText(r.content);
		if (typeof r.text === "string") return r.text;
		if (typeof r.output === "string") return r.output;
		if (typeof r.stdout === "string") {
			const err = typeof r.stderr === "string" && r.stderr ? `\n${r.stderr}` : "";
			return `${r.stdout}${err}`;
		}
		if (typeof r.message === "string") return r.message;
		try {
			return JSON.stringify(result, null, 2);
		} catch {
			return String(result);
		}
	}
	return String(result);
}

/** Structured `details` payload of a live AgentToolResult envelope, when present. */
export function resultDetails(result: unknown): Record<string, unknown> | undefined {
	if (result == null || typeof result !== "object" || Array.isArray(result)) return undefined;
	const details = (result as Record<string, unknown>).details;
	if (details != null && typeof details === "object" && !Array.isArray(details)) {
		return details as Record<string, unknown>;
	}
	return undefined;
}

/** Files a bash or eval call changed but did not list: the agent caps the list and counts the rest. */
export function unlistedChangeCount(result: unknown): number {
	const omitted = resultDetails(result)?.changesOmitted;
	return typeof omitted === "number" && omitted > 0 ? omitted : 0;
}

/** Best-effort plain text of a result, unwrapping the `{ content, details }` envelope first. */
export function resultBodyText(result: unknown): string {
	return resultText(result);
}

const SINGLE_IMAGE_KEYS = ["image", "screenshot", "dataUrl", "data_url", "content"] as const;
const MULTI_IMAGE_KEYS = [...SINGLE_IMAGE_KEYS, "images", "details"] as const;

function collectImageDataUrls(value: unknown, keys: readonly string[], depth = 0): string[] {
	if (value == null || depth > 4) return [];
	if (typeof value === "string") {
		return value.startsWith("data:image/") ? [value] : [];
	}
	if (Array.isArray(value)) {
		return value.flatMap(item => collectImageDataUrls(item, keys, depth + 1));
	}
	if (typeof value === "object") {
		const r = value as Record<string, unknown>;
		if (r.type === "image" && typeof r.data === "string") {
			const media = typeof r.mimeType === "string" ? r.mimeType : "image/png";
			return [`data:${media};base64,${r.data}`];
		}
		if (r.type === "image" && r.source && typeof r.source === "object") {
			const src = r.source as Record<string, unknown>;
			if (src.type === "base64" && typeof src.data === "string") {
				const media = typeof src.media_type === "string" ? src.media_type : "image/png";
				return [`data:${media};base64,${src.data}`];
			}
			if (src.type === "url" && typeof src.url === "string" && src.url.startsWith("data:image/")) {
				return [src.url];
			}
		}
		if (typeof r.data === "string" && typeof r.mimeType === "string" && r.mimeType.startsWith("image/")) {
			// Saved `generate_image` and `generate_media` sessions report their pictures
			// as bare `{ data, mimeType }` pairs under `details.images` — same bytes, no content-block tag.
			return [`data:${r.mimeType};base64,${r.data}`];
		}
		return keys.flatMap(key => collectImageDataUrls(r[key], keys, depth + 1));
	}
	return [];
}

/** Find every inline-renderable image inside an unknown tool result. */
export function extractImageDataUrls(value: unknown): string[] {
	return [...new Set(collectImageDataUrls(value, MULTI_IMAGE_KEYS))];
}

/**
 * Find the first inline-renderable image (data: URL) inside an unknown tool result.
 * Remote URLs are not returned — the renderer CSP only allows 'self', data:, blob:.
 */
export function extractImageDataUrl(value: unknown): string | null {
	return collectImageDataUrls(value, SINGLE_IMAGE_KEYS)[0] ?? null;
}

function collectAudioContents(value: unknown, depth = 0): Array<{ data: string; mimeType: string }> {
	if (value == null || depth > 4) return [];
	if (Array.isArray(value)) return value.flatMap(item => collectAudioContents(item, depth + 1));
	if (typeof value === "object") {
		const r = value as Record<string, unknown>;
		if (r.type === "audio" && typeof r.data === "string") {
			const mimeType = typeof r.mimeType === "string" && r.mimeType ? r.mimeType : "audio/mpeg";
			return [{ data: r.data, mimeType }];
		}
		if (Array.isArray(r.content)) return collectAudioContents(r.content, depth + 1);
	}
	return [];
}

/** Find the first inline audio content block inside an unknown tool result. */
export function extractAudioContent(value: unknown): { data: string; mimeType: string } | null {
	return collectAudioContents(value)[0] ?? null;
}

export interface ExtractedVideoReference {
	videoId?: string;
	sourcePath?: string;
	mimeType?: string;
	byteSize?: number;
	durationSeconds?: number;
	width?: number;
	height?: number;
	previewDataUrl?: string;
}

function collectVideoReferences(value: unknown, depth = 0): ExtractedVideoReference[] {
	if (value == null || depth > 4) return [];
	if (Array.isArray(value)) return value.flatMap(item => collectVideoReferences(item, depth + 1));
	if (typeof value === "object") {
		const r = value as Record<string, unknown>;
		if (r.type === "video") {
			const preview = r.preview && typeof r.preview === "object" ? extractImageDataUrl(r.preview) : null;
			const meta =
				r.metadata && typeof r.metadata === "object" && !Array.isArray(r.metadata)
					? (r.metadata as Record<string, unknown>)
					: undefined;
			const byteSize =
				typeof meta?.fileSize === "number"
					? meta.fileSize
					: typeof r.byteSize === "number"
						? r.byteSize
						: undefined;
			const durationSeconds =
				typeof meta?.durationSeconds === "number"
					? meta.durationSeconds
					: typeof r.durationSeconds === "number"
						? r.durationSeconds
						: undefined;
			return [
				{
					...(typeof r.videoId === "string" ? { videoId: r.videoId } : {}),
					sourcePath: typeof r.sourcePath === "string" ? r.sourcePath : undefined,
					mimeType: typeof r.mimeType === "string" ? r.mimeType : undefined,
					byteSize,
					durationSeconds,
					...(typeof meta?.width === "number" ? { width: meta.width } : {}),
					...(typeof meta?.height === "number" ? { height: meta.height } : {}),
					...(preview ? { previewDataUrl: preview } : {}),
				},
			];
		}
		if (Array.isArray(r.content)) return collectVideoReferences(r.content, depth + 1);
	}
	return [];
}

/** Find the first video reference content block inside an unknown tool result. */
export function extractVideoReference(value: unknown): ExtractedVideoReference | null {
	return collectVideoReferences(value)[0] ?? null;
}

const MAX_SVG_PREVIEW_CHARS = 256 * 1024;
const SVG_START_RE = /^(?:<\?xml[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE[\s\S]*?>\s*)*<svg(?=[\s>])/i;
const SVG_END_RE = /<\/svg\s*>\s*(?:<!--[\s\S]*?-->\s*)*$/i;
const SVG_ROOT_XMLNS_RE = /^<svg\b[^>]*?(?:^|\s)xmlns\s*=/i;
const UNSAFE_SVG_HREF_RE = /^(?:javascript|vbscript|data\s*:\s*text\/html)/i;

function isUnsafeSvgHref(raw: string): boolean {
	const decoded = raw
		.replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);?/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
		.replace(/[\x00-\x20]+/g, "");
	return UNSAFE_SVG_HREF_RE.test(decoded);
}

function sanitizeSvgWithDom(trimmed: string): string | null | undefined {
	if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") return undefined;
	try {
		const doc = new DOMParser().parseFromString(trimmed, "image/svg+xml");
		const root = doc.documentElement;
		if (root?.localName.toLowerCase() !== "svg") return null;
		if (doc.getElementsByTagName("parsererror").length > 0) return null;
		const queue: Element[] = [root];
		while (queue.length > 0) {
			const el = queue.pop()!;
			const tag = el.localName.toLowerCase();
			if (tag === "script" || tag === "foreignobject") {
				el.parentNode?.removeChild(el);
				continue;
			}
			if (tag === "set" || tag === "animate" || tag === "animatemotion" || tag === "animatetransform") {
				const targetAttr = (el.getAttribute("attributeName") ?? "").trim().toLowerCase();
				if (targetAttr.startsWith("on") || targetAttr === "href" || targetAttr === "xlink:href") {
					el.parentNode?.removeChild(el);
					continue;
				}
			}
			for (const attr of Array.from(el.attributes)) {
				const name = attr.name.toLowerCase();
				if (name.startsWith("on")) {
					el.removeAttribute(attr.name);
					continue;
				}
				if ((name === "href" || name === "xlink:href") && isUnsafeSvgHref(attr.value)) {
					el.removeAttribute(attr.name);
				}
			}
			for (let i = 0; i < el.children.length; i++) {
				const child = el.children[i];
				if (child) queue.push(child);
			}
		}
		if (!root.getAttribute("xmlns")) {
			root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
		}
		return new XMLSerializer().serializeToString(root);
	} catch {
		return undefined;
	}
}

function sanitizeSvgTagFallback(trimmed: string): string {
	let current = trimmed;
	let previous = "";
	while (current !== previous) {
		previous = current;
		current = current
			.replace(
				/<(?:[a-z0-9_-]+:)?(?:script|foreignObject)\b[\s\S]*?<\/(?:[a-z0-9_-]+:)?(?:script|foreignObject)\s*>/gi,
				"",
			)
			.replace(/<(?:[a-z0-9_-]+:)?(?:script|foreignObject)\b[^>]*\/>/gi, "");
	}
	current = current.replace(
		/<(?!!--|\?|\/)([a-z0-9_:-]+)((?:\s+[^<>]*?)?)(\/?)>/gi,
		(match, tag: string, attrs: string, selfClose: string) => {
			if (!attrs) return match;
			const cleanedAttrs = attrs.replace(
				/\s+([a-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
				(attrMatch, attrName: string, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
					const lower = attrName.toLowerCase();
					if (lower.startsWith("on")) return "";
					const val = dq ?? sq ?? uq ?? "";
					if ((lower === "href" || lower === "xlink:href") && isUnsafeSvgHref(val)) return "";
					return attrMatch;
				},
			);
			return `<${tag}${cleanedAttrs}${selfClose}>`;
		},
	);
	return current.replace(/<svg\b[^>]*>/i, openTag =>
		SVG_ROOT_XMLNS_RE.test(openTag)
			? openTag
			: openTag.replace(/^<svg(?=[\s>])/i, '<svg xmlns="http://www.w3.org/2000/svg"'),
	);
}

/**
 * Strip active content (`<script>`, `<foreignObject>`, inline `on*` handlers,
 * unsafe `href` schemes, and SMIL event/href mutations) and return a script-safe
 * `data:image/svg+xml` URL for rendering inside `<img>`.
 */
export function svgMarkupToDataUrl(text: string): string | null {
	if (!text || text.length > MAX_SVG_PREVIEW_CHARS) return null;
	const trimmed = text.trim();
	if (!SVG_START_RE.test(trimmed) || !SVG_END_RE.test(trimmed)) return null;
	const domSanitized = sanitizeSvgWithDom(trimmed);
	if (domSanitized === null) return null;
	const normalized = domSanitized ?? sanitizeSvgTagFallback(trimmed);
	return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`;
}

/** Copy text to the clipboard (Chromium renderer). Resolves true on success. */
export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}
