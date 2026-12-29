export interface StableMarkdownBlock {
	/** Stable source-end offset; remains unchanged as later text arrives. */
	end: number;
	content: string;
}

export interface StreamingMarkdownSegments {
	blocks: StableMarkdownBlock[];
	tail: string;
	tailStart: number;
}

interface FenceState {
	marker: "`" | "~";
	length: number;
}

function openingFence(line: string): FenceState | null {
	const match = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
	const fence = match?.[1];
	if (!fence) return null;
	return { marker: fence[0] as "`" | "~", length: fence.length };
}

function closesFence(line: string, fence: FenceState): boolean {
	const candidate = line.replace(/^[ \t]{0,3}/, "");
	let length = 0;
	while (candidate[length] === fence.marker) length++;
	return length >= fence.length && candidate.slice(length).trim().length === 0;
}
const LIST_ITEM_RE = /^[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/;
/** A lone, possibly-still-growing marker token ("-", "2", "2.") — a list
 * continuation candidate that must not yet end the block. */
const PARTIAL_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)]?)$/;
const DIRECTIVE_OPENER_RE = /^ {0,3}(:{3,})[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)/;
const DIRECTIVE_CLOSER_RE = /^ {0,3}(:{3,})[ \t]*$/;
const DIRECTIVE_NAMES = new Set([
	"note",
	"info",
	"tip",
	"hint",
	"important",
	"warning",
	"warn",
	"caution",
	"danger",
	"error",
	"insight",
	"details",
	"fold",
	"tabs",
	"tab",
	"columns",
	"column",
	"cards",
	"grid",
	"card",
	"steps",
	"timeline",
	"stats",
	"metrics",
	"tree",
]);

const IMPLICIT_GROUP_MEMBERS = new Set(["tab", "column", "card"]);
const PARTIAL_DIRECTIVE_OPENER_RE = /^ {0,3}:+(?:[ \t]*[A-Za-z-]*)?$/;

function closedDirectiveIndex(open: readonly number[], colons: number): number {
	for (let i = open.length - 1; i >= 0; i--) if (open[i] === colons) return i;
	for (let i = open.length - 1; i >= 0; i--) if (open[i]! < colons) return i;
	return -1;
}

/** Approximate visual columns of the line's leading whitespace (tab = 4). */
function leadingColumns(line: string): number {
	let columns = 0;
	for (const ch of line) {
		if (ch === " ") columns++;
		else if (ch === "\t") columns += 4 - (columns % 4);
		else break;
	}
	return columns;
}

/** Content column a list continuation must reach, or null when not a list. */
function listContentColumn(line: string): number | null {
	if (!LIST_ITEM_RE.test(line)) return null;
	const marker = line.trimStart().split(/[ \t]/, 1)[0] ?? "";
	return leadingColumns(line) + marker.length + 1;
}

interface StreamScanCheckpoint {
	prefix: string;
	offset: number;
	blocks: StableMarkdownBlock[];
}

const MAX_SCAN_CHECKPOINTS = 8;
const scanCheckpoints: StreamScanCheckpoint[] = [];

function findScanCheckpoint(text: string): StreamScanCheckpoint | null {
	for (let i = 0; i < scanCheckpoints.length; i++) {
		const entry = scanCheckpoints[i]!;
		if (text.length >= entry.offset && text.startsWith(entry.prefix)) {
			if (i > 0) {
				scanCheckpoints.splice(i, 1);
				scanCheckpoints.unshift(entry);
			}
			return entry;
		}
	}
	return null;
}

function saveScanCheckpoint(prefix: string, offset: number, blocks: readonly StableMarkdownBlock[]): void {
	if (offset <= 0 || blocks.length === 0) return;
	for (let i = 0; i < scanCheckpoints.length; i++) {
		const existing = scanCheckpoints[i]!;
		if (prefix.startsWith(existing.prefix) || existing.prefix.startsWith(prefix)) {
			scanCheckpoints.splice(i, 1);
			break;
		}
	}
	scanCheckpoints.unshift({ prefix, offset, blocks: [...blocks] });
	if (scanCheckpoints.length > MAX_SCAN_CHECKPOINTS) scanCheckpoints.pop();
}

/**
 * Split a growing Markdown stream into immutable blocks and one mutable tail.
 *
 * Blank lines are safe promotion points outside fenced code and display-math
 * blocks. A closed code/math fence is also promoted immediately. Stable blocks
 * can therefore be memoized and parsed exactly once while the unfinished tail
 * remains cheap plain text until its structure is complete.
 */
export function segmentStreamingMarkdown(text: string): StreamingMarkdownSegments {
	const hit = findScanCheckpoint(text);
	const blocks: StableMarkdownBlock[] = hit ? [...hit.blocks] : [];
	let blockStart = hit ? hit.offset : 0;
	let offset = hit ? hit.offset : 0;
	let lastCleanOffset = hit ? hit.offset : 0;
	let lastCleanBlockCount = blocks.length;
	let fence: FenceState | null = null;
	let displayMath: "$$" | "\\]" | null = null;
	const directiveOpen: number[] = [];
	let topDirectiveName: string | null = null;
	let pendingGroup: { memberName: string; boundary: number } | null = null;
	// Blank lines inside a list block are NOT stable boundaries: an indented
	// continuation or a further item still belongs to the same <li>, so
	// promotion defers until a line proves the list ended. Without this,
	// `1. first\n\n   second` rendered `second` outside the list live and
	// jumped at message_end.
	let listColumn: number | null = null;
	let sawFirstLine = false;
	let pendingBoundary: number | null = null;

	const promote = (end: number) => {
		const content = text.slice(blockStart, end);
		if (content.trim().length > 0) blocks.push({ end, content });
		blockStart = end;
		sawFirstLine = false;
		listColumn = null;
		pendingBoundary = null;
		pendingGroup = null;
	};

	while (offset < text.length) {
		const newline = text.indexOf("\n", offset);
		const hasNewline = newline !== -1;
		const end = hasNewline ? newline + 1 : text.length;
		const rawLine = text.slice(offset, hasNewline ? newline : text.length);
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const trimmed = line.trim();
		let closedFence = false;
		let closedMath = false;
		let closedDirective = false;

		// A pending list boundary resolves against the FIRST following
		// non-blank line — even when that line opens a fence or math block,
		// which would otherwise swallow the boundary and strand a finished
		// list in the mutable tail for the whole fenced block. The check is
		// partial-line-safe: a bare "2" or "2." may still grow into an item,
		// so it counts as continuing instead of promoting (append-stable).
		if (pendingBoundary !== null && trimmed.length > 0) {
			const continuesList =
				LIST_ITEM_RE.test(line) || PARTIAL_MARKER_RE.test(trimmed) || leadingColumns(line) >= (listColumn ?? 0);
			if (!continuesList) promote(pendingBoundary);
			pendingBoundary = null;
		}

		if (pendingGroup !== null && trimmed.length > 0) {
			const nextOpener = DIRECTIVE_OPENER_RE.exec(line);
			const continuesGroup =
				(nextOpener && nextOpener[2]!.toLowerCase() === pendingGroup.memberName) ||
				(!hasNewline && PARTIAL_DIRECTIVE_OPENER_RE.test(line));
			if (nextOpener && nextOpener[2]!.toLowerCase() === pendingGroup.memberName) {
				pendingGroup = null;
			} else if (!continuesGroup) {
				promote(pendingGroup.boundary);
			}
		}

		if (fence) {
			if (closesFence(line, fence)) {
				fence = null;
				closedFence = true;
			}
		} else if (!displayMath) {
			fence = openingFence(line);
		}

		if (!fence && !closedFence) {
			if (displayMath === "$$" && trimmed === "$$") {
				displayMath = null;
				closedMath = true;
			} else if (!displayMath) {
				if (trimmed === "$$") displayMath = "$$";
				else if (trimmed.startsWith("\\[")) displayMath = "\\]";
			}
			// A bracket equation may start/end beside its body. A TeX row break
			// (`\\`) before `]` is content, not a closing delimiter.
			if (displayMath === "\\]" && /(?:^|[^\\])(?:\\\\)*\\\]$/.test(trimmed)) {
				displayMath = null;
				closedMath = true;
			}
		}

		if (!fence && !closedFence && !displayMath && !closedMath) {
			if (directiveOpen.length > 0) {
				const closer = DIRECTIVE_CLOSER_RE.exec(line);
				if (closer) {
					const at = closedDirectiveIndex(directiveOpen, closer[1]!.length);
					if (at === 0) {
						directiveOpen.length = 0;
						closedDirective = true;
					} else if (at > 0) {
						directiveOpen.length = at;
					}
				} else {
					const opener = DIRECTIVE_OPENER_RE.exec(line);
					if (opener) directiveOpen.push(opener[1]!.length);
				}
			} else {
				const opener = DIRECTIVE_OPENER_RE.exec(line);
				const name = opener?.[2]?.toLowerCase();
				if (opener && name && DIRECTIVE_NAMES.has(name)) {
					directiveOpen.push(opener[1]!.length);
					topDirectiveName = name;
				}
			}
		}

		const inDirective = directiveOpen.length > 0;
		if (
			hasNewline &&
			!fence &&
			!displayMath &&
			!inDirective &&
			(closedDirective || closedFence || (closedMath && listColumn === null))
		) {
			if (closedDirective && topDirectiveName && IMPLICIT_GROUP_MEMBERS.has(topDirectiveName)) {
				pendingGroup = { memberName: topDirectiveName, boundary: end };
				topDirectiveName = null;
			} else {
				topDirectiveName = null;
				promote(end);
			}
		} else if (!fence && !displayMath && !inDirective && !closedFence && !closedMath && !closedDirective) {
			if (trimmed.length === 0) {
				if (hasNewline) {
					if (pendingGroup !== null) {
						// Blank lines between consecutive `:::tab`/`:::column`/`:::card` siblings stay open.
					} else if (listColumn !== null) {
						if (pendingBoundary === null) pendingBoundary = end;
					} else {
						promote(end);
					}
				}
			} else if (hasNewline && !sawFirstLine) {
				// Classify list-ness only from complete lines — a partial first
				// line ("1.") would freeze a wrong non-list verdict.
				sawFirstLine = true;
				listColumn = listContentColumn(line);
			}
		}

		offset = end;
		if (
			blockStart === offset &&
			fence === null &&
			displayMath === null &&
			directiveOpen.length === 0 &&
			topDirectiveName === null &&
			pendingGroup === null &&
			listColumn === null &&
			!sawFirstLine &&
			pendingBoundary === null
		) {
			lastCleanOffset = offset;
			lastCleanBlockCount = blocks.length;
		}
	}

	if (lastCleanOffset > (hit?.offset ?? 0) && lastCleanBlockCount > 0) {
		saveScanCheckpoint(text.slice(0, lastCleanOffset), lastCleanOffset, blocks.slice(0, lastCleanBlockCount));
	}

	return {
		blocks,
		tail: text.slice(blockStart),
		tailStart: blockStart,
	};
}

export interface StreamingTailPresentation {
	/** Markdown that renders cleanly now: unfinished constructs are closed or held back. */
	markdown: string;
	/** An unfinished display-math block, shown as plain text until it closes. */
	plain: string;
}

const TABLE_ROW_RE = /^[ \t]{0,3}\|/;
const TABLE_DELIMITER_RE = /^[ \t]{0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/**
 * A partial last line that would render as a different block than it becomes:
 * a bare heading marker, a list marker still waiting for text, or a run of
 * `-`/`=` that would briefly turn the paragraph above into a setext heading.
 */
const UNSETTLED_LINE_RE = /^[ \t]{0,3}(?:#{1,6}|[-*+]|\d{1,9}[.)]?|-+|=+|>|:+)[ \t]*$/;

/** Collapse inline code spans to same-length filler so their content is never read as markup. */
function maskInlineCode(line: string): { masked: string; openTickCount: number } {
	let masked = "";
	let index = 0;
	while (index < line.length) {
		if (line[index] !== "`") {
			masked += line[index];
			index++;
			continue;
		}
		let run = 0;
		while (line[index + run] === "`") run++;
		let scan = index + run;
		let close = -1;
		while (scan < line.length) {
			if (line[scan] !== "`") {
				scan++;
				continue;
			}
			let closeRun = 0;
			while (line[scan + closeRun] === "`") closeRun++;
			if (closeRun === run) {
				close = scan;
				break;
			}
			scan += closeRun;
		}
		if (close === -1) {
			return { masked: masked + " ".repeat(line.length - index), openTickCount: run };
		}
		masked += " ".repeat(close + run - index);
		index = close + run;
	}
	return { masked, openTickCount: 0 };
}

/** Offset where the inline context still being written begins: its paragraph or list item. */
function openInlineContextStart(body: string): number {
	const lines = body.split("\n");
	let line = lines.length - 1;
	while (line > 0 && !LIST_ITEM_RE.test(lines[line] ?? "") && (lines[line - 1] ?? "").trim() !== "") line--;
	let offset = 0;
	for (let index = 0; index < line; index++) offset += (lines[index]?.length ?? 0) + 1;
	return offset;
}

/**
 * Strip unfinished link/image/HTML/emphasis tails strictly outside inline code spans,
 * using the same-length masked string so code spans like `` `arr[0 `` or `` `arr[` + x ``
 * are never mangled.
 */
function stripUnclosedInlineSyntax(text: string, contextStart: number, maskedContext: string): string {
	let out = text;
	let masked = maskedContext;

	const replaceTail = (pattern: RegExp, keepGroup1 = false) => {
		const match = pattern.exec(masked);
		if (!match) return;
		const absStart = contextStart + match.index;
		if (keepGroup1 && match[1] !== undefined) {
			const labelStart = absStart + 1;
			const labelEnd = labelStart + match[1].length;
			out = out.slice(0, absStart) + out.slice(labelStart, labelEnd);
			masked = masked.slice(0, match.index) + match[1];
		} else {
			out = out.slice(0, absStart);
			masked = masked.slice(0, match.index);
		}
	};

	// A link or image whose target is still arriving shows only its text, and a
	// half-written HTML tag shows nothing.
	replaceTail(/!\[[^\]\n]*\](?:\([^)\n]*)?$/);
	replaceTail(/\[([^\]\n]*)\](?:\([^)\n]*)?$/, true);
	replaceTail(/\[([^\]\n]*)$/, true);
	replaceTail(/<\/?[A-Za-z][^>\n]*$/);
	// A marker with nothing after it yet would render literally.
	replaceTail(/(?:^|(?<=\s))(?:\*{1,3}|~{1,2})$/);

	return out;
}

/**
 * Close emphasis and inline code that the model has opened but not yet closed,
 * so the live tail renders formatted instead of flashing raw `**`/`` ` ``
 * markers until the paragraph completes.
 */
function closeInlineMarkup(text: string): string {
	const rawContextStart = openInlineContextStart(text);
	const rawScan = maskInlineCode(text.slice(rawContextStart));
	// Only strip unfinished links/HTML/markers when we are NOT inside an unclosed inline code span.
	const out = rawScan.openTickCount > 0 ? text : stripUnclosedInlineSyntax(text, rawContextStart, rawScan.masked);

	const trailing = /\s*$/.exec(out)?.[0] ?? "";
	let body = out.slice(0, out.length - trailing.length);
	const contextStart = openInlineContextStart(body);
	let scan = maskInlineCode(body.slice(contextStart));
	if (scan.openTickCount > 0) {
		const closer = "`".repeat(scan.openTickCount);
		const pad = scan.openTickCount > 1 && body.endsWith("`") ? " " : "";
		body += `${pad}${closer}`;
		scan = maskInlineCode(body.slice(contextStart));
	}
	const masked = scan.masked;

	let strong = -1;
	let strike = -1;
	let emphasis = -1;
	for (let index = 0; index < masked.length; index++) {
		const char = masked[index];
		const next = masked[index + 1] ?? "";
		if (char === "~" && next === "~") {
			strike = strike === -1 ? index : -1;
			index++;
		} else if (char === "*" && next === "*") {
			strong = strong === -1 ? index : -1;
			index++;
		} else if (char === "*") {
			const lineHead = masked.slice(masked.lastIndexOf("\n", index - 1) + 1, index);
			if (next === " " && lineHead.trim() === "") continue; // list bullet
			const previous = masked[index - 1] ?? "";
			if (emphasis === -1) {
				if (next && !/\s/.test(next)) emphasis = index;
			} else if (previous && !/\s/.test(previous)) {
				emphasis = -1;
			}
		}
	}
	const opens = [
		{ at: strong, marker: "**" },
		{ at: strike, marker: "~~" },
		{ at: emphasis, marker: "*" },
	]
		.filter(open => open.at !== -1)
		.sort((left, right) => right.at - left.at);
	return `${body}${opens.map(open => open.marker).join("")}${trailing}`;
}

/**
 * Prepare the unfinished tail of a streaming reply for formatted display.
 *
 * The tail is rendered as Markdown every frame, so it must never contain a
 * construct that renders differently once more text arrives: open code fences
 * are closed (the block grows in place instead of appearing at the end), a table
 * waits for its delimiter row, half-written markers are closed or held back, and
 * unfinished display math stays plain text so KaTeX never typesets half a formula.
 */
export function presentStreamingTail(tail: string): StreamingTailPresentation {
	if (!tail) return { markdown: "", plain: "" };
	const lines = tail.split("\n");
	let fence: FenceState | null = null;
	let sawFence = false;
	let mathStart = -1;
	let displayMath: "$$" | "\\]" | null = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const trimmed = line.trim();
		if (fence) {
			if (closesFence(line, fence)) fence = null;
			continue;
		}
		if (!displayMath) {
			const opened = openingFence(line);
			if (opened) {
				fence = opened;
				sawFence = true;
				continue;
			}
			if (trimmed === "$$") {
				displayMath = "$$";
				mathStart = index;
			} else if (trimmed.startsWith("\\[")) {
				displayMath = "\\]";
				mathStart = index;
			}
			if (displayMath === "\\]" && /(?:^|[^\\])(?:\\\\)*\\\]$/.test(trimmed)) displayMath = null;
		} else if (
			(displayMath === "$$" && trimmed === "$$") ||
			(displayMath === "\\]" && /(?:^|[^\\])(?:\\\\)*\\\]$/.test(trimmed))
		) {
			displayMath = null;
		}
	}

	if (fence) {
		const separator = tail.endsWith("\n") ? "" : "\n";
		return { markdown: `${tail}${separator}${fence.marker.repeat(fence.length)}`, plain: "" };
	}
	if (displayMath) {
		return { markdown: lines.slice(0, mathStart).join("\n"), plain: lines.slice(mathStart).join("\n") };
	}

	let end = lines.length;
	const lastLine = lines[end - 1] ?? "";
	if (UNSETTLED_LINE_RE.test(lastLine)) end--;
	// A table renders only once its delimiter row is complete; until then its
	// rows would show as a paragraph of pipes.
	let tableStart = end;
	while (tableStart > 0 && TABLE_ROW_RE.test(lines[tableStart - 1] ?? "")) tableStart--;
	if (tableStart < end) {
		const delimiter = tableStart + 1;
		const delimiterComplete = delimiter < lines.length - 1 && TABLE_DELIMITER_RE.test(lines[delimiter] ?? "");
		if (!delimiterComplete) end = tableStart;
	}
	const kept = lines.slice(0, end).join("\n");
	if (sawFence) return { markdown: kept, plain: "" };
	return { markdown: closeInlineMarkup(kept), plain: "" };
}
