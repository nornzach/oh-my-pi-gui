import type { AvailableCommand } from "../../../shared/rpc-types";
import { parseComposerMode } from "../../lib/input-modes";
import { parseQueueShorthand } from "../../lib/queue-input";
import { MENTION_SCHEMES } from "./input-area-utils";

export interface ComposerSyntaxToken {
	/** UTF-16 offsets, end-exclusive, into the unmodified draft. */
	from: number;
	to: number;
	kind: "skill" | "mention" | "secret" | "command" | "model" | "reference" | "link" | "mode" | "code";
}

const LINK_SCHEMES = new Set(["http", "https", ...MENTION_SCHEMES.map(uri => uri.slice(0, uri.indexOf("://")))]);
const WHITESPACE = /\s/u;
const PROSE_START = /[\s([{<=]/u;
const PROSE_END = /[)\]}>.,;:!?]/u;
const SLASH_NAME = /\S+/y;
const MODEL_SELECTOR = /\^[^\s^`]+(?=\s|$)/y;
const ISSUE_REFERENCE = /#[1-9]\d*(?=[)\]}>.,;:!?'"]*(?:\s|$))/y;
const URL = /([a-z][a-z\d+.-]*):\/\/[^\s<>"'`]*/iy;
const MENTION_PATH = /[^\s@"'`<>]+/y;
const SECRET_PREFIX = /^s:/i;
const SECRET_ID = /^[a-z\d._-]+$/i;
const SPAN_END = /`+|\r?\n(?=[\t ]*\r?\n| {0,3}(?:`{3}|~{3}))/g;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[\t ]*$/gm;
const LINE_END = /[\r\n]/g;
/** Very large pastes skip syntax painting entirely (mirrors `MAX_MAGIC_KEYWORD_TEXT_LENGTH`). */
export const MAX_COMPOSER_SYNTAX_TEXT_LENGTH = 50_000;

function matchAt(pattern: RegExp, text: string, from: number): RegExpExecArray | null {
	pattern.lastIndex = from;
	return pattern.exec(text);
}

function trimPunctuation(text: string, from: number, to: number): number {
	let balance: { ")": number; "]": number; "}": number } | undefined;
	while (to > from) {
		const last = text[to - 1]!;
		if (!PROSE_END.test(last)) break;
		if (last === ")" || last === "]" || last === "}") {
			// Like Core's trimTokenPunctuation, keep closers the token itself opened.
			// Count only when needed, then account for each removed closer in place.
			if (!balance) {
				balance = { ")": 0, "]": 0, "}": 0 };
				for (let i = from; i < to; i++) {
					const char = text[i];
					if (char === "(") balance[")"]++;
					else if (char === "[") balance["]"]++;
					else if (char === "{") balance["}"]++;
					else if (char === ")" || char === "]" || char === "}") balance[char]--;
				}
			}
			if (balance[last] >= 0) break;
			balance[last]++;
		}
		to--;
	}
	return to;
}

function codeFenceEnd(text: string, from: number, endOfRun: number, promptStart: number): number | undefined {
	if (endOfRun - from < 3) return undefined;
	let lineStart = from;
	while (from - lineStart < 3 && text[lineStart - 1] === " ") lineStart--;
	if (lineStart !== promptStart && !/[\r\n]/.test(text[lineStart - 1] ?? "")) return undefined;

	const openingLineEnd = matchAt(LINE_END, text, endOfRun)?.index ?? text.length;
	const marker = text[from];
	// A backtick fence's info string cannot itself contain backticks.
	if (marker === "`") {
		const nextBacktick = text.indexOf("`", endOfRun);
		if (nextBacktick !== -1 && nextBacktick < openingLineEnd) return undefined;
	}
	FENCE_END.lastIndex = openingLineEnd;
	for (let close = FENCE_END.exec(text); close; close = FENCE_END.exec(text)) {
		const run = close[1]!;
		if (run[0] === marker && run.length >= endOfRun - from) return FENCE_END.lastIndex;
	}
	return text.length;
}

function codeSpanEnd(
	text: string,
	endOfRun: number,
	width: number,
	unmatchedUntil: Map<number, number>,
): number | undefined {
	const knownStop = unmatchedUntil.get(width);
	if (knownStop !== undefined && endOfRun <= knownStop) return undefined;
	SPAN_END.lastIndex = endOfRun;
	let stop = text.length;
	for (let close = SPAN_END.exec(text); close; close = SPAN_END.exec(text)) {
		if (close[0][0] !== "`") {
			stop = close.index;
			break;
		}
		if (close[0].length === width) return SPAN_END.lastIndex;
	}
	// An unmatched backtick stays literal prose (Core `maskNonProse` parity); remember the scan
	// boundary so repeated runs of this width in the same paragraph stay linear.
	unmatchedUntil.set(width, stop);
	return undefined;
}

function quotedMentionEnd(text: string, quoteAt: number): { end: number; closed: boolean } {
	const quote = text[quoteAt];
	let i = quoteAt + 1;
	for (; i < text.length && text[i] !== "\n" && text[i] !== "\r"; i++) {
		if (text[i] === quote) return { end: i + 1, closed: true };
		if (text[i] === "\\" && (text[i + 1] === quote || text[i + 1] === "\\")) i++;
	}
	return { end: i, closed: false };
}

/** Paint ranges only; never normalizes or transforms the submitted prompt. */
export function composerSyntaxTokens(
	text: string,
	commands: ReadonlyMap<string, AvailableCommand>,
): ComposerSyntaxToken[] {
	const tokens: ComposerSyntaxToken[] = [];
	if (text.length > MAX_COMPOSER_SYNTAX_TEXT_LENGTH) return tokens;
	let promptStart = text.search(/\S/u);
	if (promptStart < 0) return tokens;
	const unmatchedBacktickUntil = new Map<number, number>();

	const mode = parseComposerMode(text);
	if (mode) {
		const to = promptStart + (mode.excluded ? 2 : 1);
		tokens.push({ from: promptStart, to, kind: "mode" });
		if (mode.mode !== "btw") return tokens;
		promptStart = to;
	} else if (parseQueueShorthand(text) !== undefined) {
		tokens.push({ from: 0, to: 2, kind: "mode" });
		promptStart = 2;
	} else {
		promptStart = 0;
	}

	for (let from = promptStart; from < text.length; ) {
		const char = text[from];
		const previous = text[from - 1] ?? "";
		const wordStart = from === promptStart || WHITESPACE.test(previous);
		const proseStart =
			wordStart ||
			PROSE_START.test(previous) ||
			((previous === "'" || previous === '"') &&
				(from === promptStart + 1 || PROSE_START.test(text[from - 2] ?? "")));
		let to = from + 1;
		let kind: ComposerSyntaxToken["kind"] | undefined;

		if (char === "\\" && (text[to] === "\\" || text[to] === "`")) {
			// Escaping the first backtick leaves the rest of a run available as a delimiter.
			to++;
		} else if (char === "`" || char === "~") {
			let runEnd = to;
			while (text[runEnd] === char) runEnd++;
			const fenceEnd = codeFenceEnd(text, from, runEnd, promptStart);
			if (fenceEnd !== undefined) {
				to = fenceEnd;
				kind = "code";
			} else if (char === "`") {
				const spanEnd = codeSpanEnd(text, runEnd, runEnd - from, unmatchedBacktickUntil);
				if (spanEnd !== undefined) {
					to = spanEnd;
					kind = "code";
				} else {
					to = runEnd;
				}
			} else {
				to = runEnd;
			}
		} else if (wordStart && char === "/") {
			const name = matchAt(SLASH_NAME, text, to)?.[0];
			if (name) {
				const skill = name.startsWith("skill:");
				const key = skill ? name : name.toLowerCase();
				if ((skill || !key.startsWith("skill:")) && commands.has(key)) {
					to += name.length;
					kind = skill ? "skill" : "command";
				}
			}
		} else if (wordStart && char === "^") {
			const selector = matchAt(MODEL_SELECTOR, text, from);
			if (selector) {
				to = MODEL_SELECTOR.lastIndex;
				kind = "model";
			}
		} else if ((proseStart || previous === "\\") && char === "@") {
			if (text[to] === '"' || text[to] === "'") {
				const { end, closed } = quotedMentionEnd(text, to);
				to = end;
				if (proseStart && closed && end > from + 3) kind = "mention";
			} else if (proseStart) {
				const path = matchAt(MENTION_PATH, text, to)?.[0];
				if (path) {
					const pathEnd = trimPunctuation(text, to, MENTION_PATH.lastIndex);
					if (SECRET_PREFIX.test(path)) {
						if (SECRET_ID.test(text.slice(to + 2, pathEnd))) kind = "secret";
					} else if (pathEnd > to) {
						kind = "mention";
					}
					to = kind ? pathEnd : MENTION_PATH.lastIndex;
				}
			}
		} else if (proseStart && char === "#") {
			if (matchAt(ISSUE_REFERENCE, text, from)) {
				to = ISSUE_REFERENCE.lastIndex;
				kind = "reference";
			}
		} else if (proseStart || previous === "\\") {
			const url = matchAt(URL, text, from);
			if (url) {
				// Consume unknown schemes as well so URL fragments never become composer tokens.
				const scheme = url[1]!.toLowerCase();
				const contentFrom = from + scheme.length + 3;
				to = trimPunctuation(text, contentFrom, URL.lastIndex);
				if (proseStart && to > contentFrom && LINK_SCHEMES.has(scheme)) kind = "link";
			}
		}

		if (kind) tokens.push({ from, to, kind });
		from = to;
	}
	return tokens;
}
