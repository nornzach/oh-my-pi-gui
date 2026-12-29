/**
 * Paint-only mirror of Core's TUI magic-keyword glow (`coding-agent/src/ui/composer/magic-keywords.ts`).
 * Each enabled keyword standing as prose in the draft shows its own HSL gradient sweep; the
 * keyword table, boundary matching, non-prose masking and palette math mirror Core exactly so a
 * word glows in the GUI whenever the TUI would glow it.
 */

/** One magic keyword: trigger word and gradient (mirrors Core `modes/magic-keywords.ts`). */
export interface MagicKeyword {
	/** Settings key suffix (`magicKeywords.<id>`). */
	id: string;
	/** Exact lowercase trigger, matched only as standalone prose. */
	word: string;
	/** HSL hue sweep `[from, to]` in degrees; `to` may exceed 360 to wrap through red. */
	hue: readonly [number, number];
	/** HSL lightness sweep `[from, to]` in percent; 62 throughout when absent. */
	lightness?: readonly [number, number];
}

/** Mirrors Core `MAGIC_KEYWORDS` (word/gradient columns only; notices live in Core). */
export const MAGIC_KEYWORDS: readonly MagicKeyword[] = [
	{ id: "ultrathink", word: "ultrathink", hue: [0, 330] },
	// Cyan darkening into deep blue.
	{ id: "chillax", word: "chillax", hue: [180, 235], lightness: [62, 45] },
	{ id: "orchestrate", word: "orchestrate", hue: [150, 280] },
	{ id: "workflow", word: "workflowz", hue: [30, 150] },
	{ id: "jevify", word: "jevify", hue: [300, 420] },
];

/** Color stops per gradient (Core: `STOPS = 14`). */
const STOPS = 14;
const SATURATION = 90;
const DEFAULT_LIGHTNESS = 62;

/** `keyword`'s gradient stops as `#rrggbb` (Core `palette()` math, cached per keyword). */
const palettes = new Map<string, readonly string[]>();
export function keywordPalette(keyword: MagicKeyword): readonly string[] {
	const cached = palettes.get(keyword.id);
	if (cached) return cached;
	const [hueFrom, hueTo] = keyword.hue;
	const [lightFrom, lightTo] = keyword.lightness ?? [DEFAULT_LIGHTNESS, DEFAULT_LIGHTNESS];
	const stops = Array.from({ length: STOPS }, (_, i) => {
		const t = i / STOPS;
		const hue = Math.round((hueFrom + t * (hueTo - hueFrom)) % 360);
		const lightness = Math.round(lightFrom + t * (lightTo - lightFrom));
		return hslToHex(hue, SATURATION, lightness);
	});
	palettes.set(keyword.id, stops);
	return stops;
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
	const s = saturation / 100;
	const l = lightness / 100;
	const k = (n: number) => (n + hue / 30) % 12;
	const a = s * Math.min(l, 1 - l);
	const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
	const channel = (n: number) =>
		Math.round(f(n) * 255)
			.toString(16)
			.padStart(2, "0");
	return `#${channel(0)}${channel(8)}${channel(4)}`;
}

// --- Prose matching (mirrors Core `session/magic-keywords.ts` boundaries) ---

/** Characters that bind a magic keyword into an identifier or path segment. */
const LEFT_BOUNDARY = String.raw`(?<![\p{L}\p{N}_./\\-])(?<!::)`;
/** Characters that cannot immediately follow a standalone magic keyword. */
const RIGHT_BOUNDARY = String.raw`(?![\p{L}\p{N}_/\\-])(?!\.[\p{L}\p{N}_-])(?!\()`;

function magicKeywordRegex(word: string, flags = ""): RegExp {
	const escaped = word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
	return new RegExp(`${LEFT_BOUNDARY}${escaped}${RIGHT_BOUNDARY}`, `${flags}u`);
}

const globalMatchers = new Map<string, RegExp>();
function globalMatcherFor(word: string): RegExp {
	let pattern = globalMatchers.get(word);
	if (!pattern) {
		pattern = magicKeywordRegex(word, "g");
		globalMatchers.set(word, pattern);
	}
	return pattern;
}

// --- Non-prose masking (mirrors Core `modes/view-model/prompt/markdown-prose.ts`) ---

const TAG_NAME = /[A-Za-z][A-Za-z0-9-]*/y;
const FENCE_RE = /^( {0,3})([`~]{3,})/;
/** Very large pastes skip the glow scan entirely (bounded per-keystroke cost). */
export const MAX_MAGIC_KEYWORD_TEXT_LENGTH = 50_000;

function backtickRunEnd(text: string, i: number, n: number): number {
	let j = i;
	while (j < n && text[j] === "`") j++;
	return j;
}

function findBacktickClose(text: string, from: number, n: number, runLen: number, masked: Uint8Array): number {
	let k = from;
	while (k < n) {
		if (masked[k]) {
			k++;
			continue;
		}
		if (text[k] === "`") {
			const e = backtickRunEnd(text, k, n);
			if (e - k === runLen) return e;
			k = e;
			continue;
		}
		k++;
	}
	return -1;
}

function findTagEnd(text: string, j: number, n: number): number {
	let quote = "";
	for (let k = j; k < n; k++) {
		const ch = text[k];
		if (quote) {
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === ">") return k;
		if (ch === "<") return -1;
	}
	return -1;
}

function findMatchingClose(text: string, start: number, n: number, name: string, masked: Uint8Array): number {
	const lname = name.toLowerCase();
	let depth = 1;
	let k = start;
	while (k < n) {
		if (masked[k] || text[k] !== "<") {
			k++;
			continue;
		}
		let m = k + 1;
		let isClose = false;
		if (text[m] === "/") {
			isClose = true;
			m++;
		}
		TAG_NAME.lastIndex = m;
		const nm = TAG_NAME.exec(text);
		if (!nm) {
			k++;
			continue;
		}
		const gt = findTagEnd(text, TAG_NAME.lastIndex, n);
		if (gt < 0) {
			k++;
			continue;
		}
		if (nm[0].toLowerCase() === lname) {
			if (isClose) {
				depth--;
				if (depth === 0) return gt + 1;
			} else if (text[gt - 1] !== "/") {
				depth++;
			}
		}
		k = gt + 1;
	}
	return -1;
}

function maskTagAt(text: string, i: number, n: number, masked: Uint8Array, unmatchedTagNames: Set<string>): number {
	if (text.startsWith("<!--", i)) {
		const end = text.indexOf("-->", i + 4);
		const stop = end < 0 ? n : end + 3;
		for (let p = i; p < stop; p++) masked[p] = 1;
		return stop;
	}
	let j = i + 1;
	let closing = false;
	if (text[j] === "/") {
		closing = true;
		j++;
	}
	TAG_NAME.lastIndex = j;
	const nm = TAG_NAME.exec(text);
	if (!nm) return i;
	const gt = findTagEnd(text, TAG_NAME.lastIndex, n);
	if (gt < 0) return i;
	const tagEnd = gt + 1;
	const selfClosing = text[gt - 1] === "/";
	for (let p = i; p < tagEnd; p++) masked[p] = 1;
	if (closing || selfClosing) return tagEnd;
	const name = nm[0].toLowerCase();
	if (unmatchedTagNames.has(name)) return tagEnd;
	const close = findMatchingClose(text, tagEnd, n, nm[0], masked);
	if (close < 0) {
		unmatchedTagNames.add(name);
		return tagEnd;
	}
	for (let p = tagEnd; p < close; p++) masked[p] = 1;
	return close;
}

function openingFence(line: string): { char: string; len: number } | undefined {
	const open = FENCE_RE.exec(line);
	if (!open) return undefined;
	const marker = open[2]!;
	const char = marker[0]!;
	if (char === "`" && line.slice(open[1]!.length + marker.length).includes("`")) return undefined;
	return { char, len: marker.length };
}

function closesFence(line: string, char: string, len: number): boolean {
	const close = FENCE_RE.exec(line);
	return (
		close !== null &&
		close[2]![0] === char &&
		close[2]!.length >= len &&
		line.slice(close[1]!.length + close[2]!.length).trim() === ""
	);
}

/** Length-preserving copy of `text` with fenced code, inline code spans and HTML/XML blanked to spaces. */
export function maskNonProse(text: string): string {
	if (!text.includes("`") && !text.includes("<") && !text.includes("~~~")) return text;
	const n = text.length;
	const masked = new Uint8Array(n);

	// Phase 1: fenced code blocks, line by line.
	let fenceChar = "";
	let fenceLen = 0;
	let lineStart = 0;
	while (lineStart <= n) {
		let nl = text.indexOf("\n", lineStart);
		if (nl < 0) nl = n;
		const line = text.slice(lineStart, nl);
		if (fenceChar) {
			for (let p = lineStart; p < nl; p++) masked[p] = 1;
			if (closesFence(line, fenceChar, fenceLen)) {
				fenceChar = "";
				fenceLen = 0;
			}
		} else {
			const fence = openingFence(line);
			if (fence) {
				fenceChar = fence.char;
				fenceLen = fence.len;
				for (let p = lineStart; p < nl; p++) masked[p] = 1;
			}
		}
		if (nl === n) break;
		lineStart = nl + 1;
	}

	// Phase 2: inline code spans and HTML/XML, over not-yet-masked regions.
	const unmatchedBacktickWidths = new Set<number>();
	const unmatchedTagNames = new Set<string>();
	let i = 0;
	while (i < n) {
		if (masked[i]) {
			i++;
			continue;
		}
		const c = text[i];
		if (c === "`") {
			const runEnd = backtickRunEnd(text, i, n);
			const width = runEnd - i;
			if (unmatchedBacktickWidths.has(width)) {
				i = runEnd;
				continue;
			}
			const close = findBacktickClose(text, runEnd, n, runEnd - i, masked);
			if (close >= 0) {
				for (let p = i; p < close; p++) masked[p] = 1;
				i = close;
			} else {
				unmatchedBacktickWidths.add(width);
				i = runEnd;
			}
			continue;
		}
		if (c === "<") {
			const end = maskTagAt(text, i, n, masked, unmatchedTagNames);
			i = end > i ? end : i + 1;
			continue;
		}
		i++;
	}

	const arr = text.split("");
	for (let p = 0; p < n; p++) {
		if (masked[p] && arr[p] !== "\n") arr[p] = " ";
	}
	return arr.join("");
}

/**
 * UTF-16 ranges where any of `words` stands as prose in `text` (never inside a code block, an
 * inline code span or an HTML/XML section), in text order. Mirrors Core `magicKeywordRanges`.
 */
export function magicKeywordRanges(
	text: string,
	words: readonly string[],
): { readonly from: number; readonly to: number; readonly word: string }[] {
	if (text.length > MAX_MAGIC_KEYWORD_TEXT_LENGTH) return [];
	const ranges: { from: number; to: number; word: string }[] = [];
	let masked: string | undefined;
	for (const word of words) {
		if (!text.includes(word)) continue;
		masked ??= maskNonProse(text);
		for (const match of masked.matchAll(globalMatcherFor(word)))
			ranges.push({ from: match.index, to: match.index + match[0].length, word });
	}
	return ranges.sort((a, b) => a.from - b.from);
}

/**
 * The keywords that glow under `settings` (`magicKeywords.enabled` plus each `magicKeywords.<id>`,
 * both defaulting on): mirrors Core `enabledMagicKeywords`.
 */
export function enabledMagicKeywords(settings: {
	magicKeywordsEnabled: boolean;
	magicKeywordsOff: ReadonlySet<string>;
}): readonly MagicKeyword[] {
	if (!settings.magicKeywordsEnabled) return [];
	return MAGIC_KEYWORDS.filter(keyword => !settings.magicKeywordsOff.has(keyword.id));
}
