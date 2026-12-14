import type { Element, Root as HastRoot, Properties, RootContent } from "hast";
import type { Code, Nodes as MdastNode, Parent as MdastParent, Root as MdastRoot } from "mdast";

export type DirectiveName =
	| "note"
	| "tip"
	| "important"
	| "warning"
	| "caution"
	| "insight"
	| "details"
	| "tabs"
	| "tab"
	| "columns"
	| "column"
	| "steps"
	| "stats"
	| "tree"
	| "cards"
	| "card";

export type CalloutName = "note" | "tip" | "important" | "warning" | "caution" | "insight";

export type DirectiveKind =
	| "callout"
	| "fold"
	| "tabs"
	| "tab"
	| "columns"
	| "column"
	| "steps"
	| "stats"
	| "tree"
	| "cards"
	| "card";

export interface DirectiveSpec {
	readonly kind: DirectiveKind;
	readonly defaultLabel: string;
}

export const DIRECTIVES: Readonly<Record<DirectiveName, DirectiveSpec>> = {
	note: { kind: "callout", defaultLabel: "Note" },
	tip: { kind: "callout", defaultLabel: "Tip" },
	important: { kind: "callout", defaultLabel: "Important" },
	warning: { kind: "callout", defaultLabel: "Warning" },
	caution: { kind: "callout", defaultLabel: "Caution" },
	insight: { kind: "callout", defaultLabel: "Insight" },
	details: { kind: "fold", defaultLabel: "Details" },
	tabs: { kind: "tabs", defaultLabel: "" },
	tab: { kind: "tab", defaultLabel: "" },
	columns: { kind: "columns", defaultLabel: "" },
	column: { kind: "column", defaultLabel: "" },
	steps: { kind: "steps", defaultLabel: "" },
	stats: { kind: "stats", defaultLabel: "" },
	tree: { kind: "tree", defaultLabel: "" },
	cards: { kind: "cards", defaultLabel: "" },
	card: { kind: "card", defaultLabel: "" },
};

const ALIAS_MAP = new Map<string, DirectiveName>([
	...(Object.keys(DIRECTIVES) as DirectiveName[]).map(name => [name, name] as const),
	["info", "note"],
	["hint", "tip"],
	["warn", "warning"],
	["danger", "caution"],
	["error", "caution"],
	["fold", "details"],
	["timeline", "steps"],
	["metrics", "stats"],
	["grid", "cards"],
]);

const GROUP_MEMBER: Partial<Record<DirectiveName, DirectiveName>> = {
	tabs: "tab",
	columns: "column",
	cards: "card",
};

const MEMBER_GROUP: Partial<Record<DirectiveName, DirectiveName>> = {
	tab: "tabs",
	column: "columns",
	card: "cards",
};

export function resolveDirectiveName(word: string): DirectiveName | undefined {
	return ALIAS_MAP.get(word.toLowerCase());
}

export interface DirectiveBlockSegment {
	readonly type: "directive";
	readonly name: DirectiveName;
	readonly title: string;
	readonly body: string;
	readonly closed: boolean;
	readonly members?: readonly DirectiveBlockSegment[];
}

export interface MarkdownChunkSegment {
	readonly type: "markdown";
	readonly content: string;
}

export type MarkdownSegment = MarkdownChunkSegment | DirectiveBlockSegment;

const OPENER_RE = /^ {0,3}(:{3,})[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)(.*)$/;
const CLOSER_RE = /^ {0,3}(:{3,})[ \t]*$/;
const FENCE_OPENER_RE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const FENCE_CLOSER_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const ALERT_RE = /^ {0,3}>[ \t]*\[!([A-Za-z][A-Za-z0-9-]*)\]([^\n]*)$/;
const QUICK_DETECT_RE = /(?:^|\n) {0,3}(?::::|>[ \t]*\[!)/;

interface FenceState {
	readonly char: string;
	readonly length: number;
}

function parseFenceOpener(line: string): FenceState | undefined {
	const match = FENCE_OPENER_RE.exec(line);
	const marker = match?.[1] ?? match?.[2];
	return marker ? { char: marker[0]!, length: marker.length } : undefined;
}

function isFenceCloser(line: string, fence: FenceState): boolean {
	const match = FENCE_CLOSER_RE.exec(line);
	return !!match && match[1]![0] === fence.char && match[1]!.length >= fence.length;
}

function closedIndex(open: readonly number[], colons: number): number {
	for (let i = open.length - 1; i >= 0; i--) if (open[i] === colons) return i;
	for (let i = open.length - 1; i >= 0; i--) if (open[i]! < colons) return i;
	return -1;
}

function cleanTitle(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

function parseOpenerLine(line: string): { name: DirectiveName; colons: number; title: string } | undefined {
	const match = OPENER_RE.exec(line);
	if (!match) return undefined;
	const name = resolveDirectiveName(match[2]!);
	if (!name) return undefined;
	return { name, colons: match[1]!.length, title: cleanTitle(match[3] ?? "") };
}

function findDirectiveEnd(
	lines: readonly string[],
	startLine: number,
	colons: number,
): { bodyEndLine: number; nextLine: number; closed: boolean } {
	const open = [colons];
	let fence: FenceState | undefined;
	for (let i = startLine; i < lines.length; i++) {
		const line = lines[i]!;
		if (fence) {
			if (isFenceCloser(line, fence)) fence = undefined;
			continue;
		}
		const fenceOpened = parseFenceOpener(line);
		if (fenceOpened) {
			fence = fenceOpened;
			continue;
		}
		const closer = CLOSER_RE.exec(line);
		if (closer) {
			const at = closedIndex(open, closer[1]!.length);
			if (at === 0) return { bodyEndLine: i, nextLine: i + 1, closed: true };
			if (at > 0) open.length = at;
			continue;
		}
		const nested = OPENER_RE.exec(line);
		if (nested) open.push(nested[1]!.length);
	}
	return { bodyEndLine: lines.length, nextLine: lines.length, closed: false };
}

const MAX_PARSE_DEPTH = 6;

function parseGroupMembers(body: string, memberName: DirectiveName, depth: number): DirectiveBlockSegment[] {
	if (depth >= MAX_PARSE_DEPTH) return [];
	const segments = parseDirectiveSegmentsInternal(body, memberName, depth + 1);
	const members: Array<{
		type: "directive";
		name: DirectiveName;
		title: string;
		body: string;
		closed: boolean;
		members?: readonly DirectiveBlockSegment[];
	}> = [];
	const leading: string[] = [];
	const segmentRaw = (seg: MarkdownSegment): string =>
		seg.type === "markdown" ? seg.content : `:::${seg.name}${seg.title ? ` ${seg.title}` : ""}\n${seg.body}\n:::`;

	for (const seg of segments) {
		if (seg.type === "directive" && seg.name === memberName) {
			const next = { ...seg };
			if (leading.length > 0) {
				next.body = `${leading.join("\n\n")}\n\n${next.body}`.trim();
				leading.length = 0;
			}
			members.push(next);
		} else {
			const raw = segmentRaw(seg).trim();
			if (!raw) continue;
			if (members.length === 0) {
				leading.push(raw);
			} else {
				const last = members[members.length - 1]!;
				last.body = `${last.body}\n\n${raw}`.trim();
			}
		}
	}
	return members;
}

function parseDirectiveSegmentsInternal(content: string, insideGroupFor?: DirectiveName, depth = 0): MarkdownSegment[] {
	if (depth >= MAX_PARSE_DEPTH || !QUICK_DETECT_RE.test(content)) {
		return [{ type: "markdown", content }];
	}
	const lines = content.split("\n");
	const segments: MarkdownSegment[] = [];
	let markdownLines: string[] = [];
	let fence: FenceState | undefined;

	const flushMarkdown = () => {
		if (markdownLines.length === 0) return;
		const text = markdownLines.join("\n");
		if (text.trim().length > 0) {
			segments.push({ type: "markdown", content: text });
		}
		markdownLines = [];
	};

	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		if (fence) {
			markdownLines.push(line);
			if (isFenceCloser(line, fence)) fence = undefined;
			i++;
			continue;
		}
		const fenceOpened = parseFenceOpener(line);
		if (fenceOpened) {
			fence = fenceOpened;
			markdownLines.push(line);
			i++;
			continue;
		}

		// GitHub / Obsidian alert: `> [!NOTE] Optional title`
		const alertMatch = ALERT_RE.exec(line);
		if (alertMatch) {
			const alertName = resolveDirectiveName(alertMatch[1]!);
			if (alertName && DIRECTIVES[alertName].kind === "callout") {
				flushMarkdown();
				const title = (alertMatch[2] ?? "").trim();
				const bodyLines: string[] = [];
				let j = i + 1;
				while (j < lines.length && /^ {0,3}>/.test(lines[j]!)) {
					bodyLines.push(lines[j]!.replace(/^ {0,3}> ?/, ""));
					j++;
				}
				segments.push({
					type: "directive",
					name: alertName,
					title,
					body: bodyLines.join("\n"),
					closed: true,
				});
				i = j;
				continue;
			}
		}

		const opener = parseOpenerLine(line);
		if (!opener) {
			markdownLines.push(line);
			i++;
			continue;
		}

		flushMarkdown();
		const extent = findDirectiveEnd(lines, i + 1, opener.colons);
		const body = lines.slice(i + 1, extent.bodyEndLine).join("\n");
		const memberKind = GROUP_MEMBER[opener.name];
		const directive: DirectiveBlockSegment = {
			type: "directive",
			name: opener.name,
			title: opener.title,
			body,
			closed: extent.closed,
			...(memberKind ? { members: parseGroupMembers(body, memberKind, depth) } : {}),
		};
		i = extent.nextLine;

		// Implicit group: consecutive sibling `tab` / `column` / `card` blocks outside their explicit container.
		const implicitGroupName = MEMBER_GROUP[directive.name];
		if (implicitGroupName && insideGroupFor !== directive.name) {
			const members: DirectiveBlockSegment[] = [directive];
			let lastClosed = directive.closed;
			while (lastClosed && i < lines.length) {
				let lookahead = i;
				while (lookahead < lines.length && lines[lookahead]!.trim() === "") lookahead++;
				if (lookahead >= lines.length) break;
				const nextOpener = parseOpenerLine(lines[lookahead]!);
				if (!nextOpener || nextOpener.name !== directive.name) break;
				const nextExtent = findDirectiveEnd(lines, lookahead + 1, nextOpener.colons);
				const nextBody = lines.slice(lookahead + 1, nextExtent.bodyEndLine).join("\n");
				members.push({
					type: "directive",
					name: nextOpener.name,
					title: nextOpener.title,
					body: nextBody,
					closed: nextExtent.closed,
				});
				i = nextExtent.nextLine;
				lastClosed = nextExtent.closed;
			}
			segments.push({
				type: "directive",
				name: implicitGroupName,
				title: "",
				body: "",
				closed: lastClosed,
				members,
			});
			continue;
		}

		segments.push(directive);
	}

	flushMarkdown();
	return segments.length > 0 ? segments : [{ type: "markdown", content }];
}

/**
 * Split a markdown string into ordinary markdown chunks and top-level
 * omp directive blocks (`:::note`, `::::tabs`, `> [!WARNING]`, etc.).
 */
export function parseDirectiveSegments(content: string): MarkdownSegment[] {
	const normalized = content.includes("\r") ? content.replace(/\r\n?/g, "\n") : content;
	return parseDirectiveSegmentsInternal(normalized);
}

// ── Specialized directive body parsers (`steps`, `stats`, `tree`) ──────────

export type StepStatus = "done" | "failed" | "pending";

export interface StepItem {
	readonly status: StepStatus;
	readonly content: string;
}

const LIST_ITEM_INDENT_RE = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(.*)$/;
const STEP_MARKER_RE = /^(✓|✔|\[[xX]\]|✗|✘|\[!\]|○|\[ \])\s+/;
const STEP_STATUS_MAP: Readonly<Record<string, StepStatus>> = {
	"✓": "done",
	"✔": "done",
	"[x]": "done",
	"[X]": "done",
	"✗": "failed",
	"✘": "failed",
	"[!]": "failed",
	"○": "pending",
	"[ ]": "pending",
};

function leadingColumns(prefix: string): number {
	let cols = 0;
	for (const ch of prefix) cols += ch === "\t" ? 4 - (cols % 4) : 1;
	return cols;
}

/** Strip common inline Markdown wrappers (`code`, **bold**, *em*, ~~del~~, [label](url)) to plain text. */
function stripInlineMarkdown(value: string): string {
	return value
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/(\*\*|__|~~|\*|_)(.+?)\1/g, "$2")
		.trim();
}

/** Parse a `:::steps` list body into ordered step entries with optional `✓`/`✗`/`○` status. */
export function parseStepItems(body: string): StepItem[] {
	const items: Array<{ lines: string[] }> = [];
	let baseIndent: number | null = null;
	let fence: FenceState | undefined;
	for (const line of body.split("\n")) {
		if (fence) {
			if (items.length > 0) items[items.length - 1]!.lines.push(line);
			if (isFenceCloser(line, fence)) fence = undefined;
			continue;
		}
		const fenceOpened = parseFenceOpener(line);
		if (fenceOpened) {
			fence = fenceOpened;
			if (items.length > 0) items[items.length - 1]!.lines.push(line);
			continue;
		}
		const match = LIST_ITEM_INDENT_RE.exec(line);
		const indent = match ? leadingColumns(match[1] ?? "") : -1;
		if (match && (baseIndent === null ? indent <= 3 : indent <= baseIndent)) {
			if (baseIndent === null) baseIndent = indent;
			items.push({ lines: [match[2] ?? ""] });
		} else if (items.length > 0) {
			if (line.trim() === "") {
				items[items.length - 1]!.lines.push("");
			} else {
				const dedent = baseIndent !== null ? Math.max(2, baseIndent + 2) : 2;
				items[items.length - 1]!.lines.push(line.replace(new RegExp(`^[ \\t]{1,${dedent}}`), ""));
			}
		}
	}
	return items.map(item => {
		const raw = item.lines.join("\n").trim();
		const marker = STEP_MARKER_RE.exec(raw);
		if (!marker) return { status: "pending", content: raw };
		return {
			status: STEP_STATUS_MAP[marker[1]!] ?? "pending",
			content: raw.slice(marker[0].length),
		};
	});
}

export interface StatTile {
	readonly value: string;
	readonly before?: string;
	readonly after?: string;
	readonly deltaPct?: number;
	readonly label: string;
}

const STAT_NUMBER_RE = /^([-+]?\d+(?:\.\d+)?)(.*)$/s;
const STAT_ARROW_RE = /\s(?:→|->)\s/;

function computeStatDelta(before: string, after: string): number | undefined {
	const from = STAT_NUMBER_RE.exec(stripInlineMarkdown(before));
	const to = STAT_NUMBER_RE.exec(stripInlineMarkdown(after));
	if (!from || !to || from[2]!.trim() !== to[2]!.trim()) return undefined;
	const base = Number(from[1]);
	if (!Number.isFinite(base) || base === 0) return undefined;
	const pct = Math.round(((Number(to[1]) - base) / base) * 100);
	return pct === 0 ? undefined : pct;
}

/** Parse a `:::stats` list body (`value · label` or `before → after · label`) into metric tiles. */
export function parseStatTiles(body: string): StatTile[] {
	const rawItems: string[] = [];
	let baseIndent: number | null = null;
	let fence: FenceState | undefined;
	for (const line of body.split("\n")) {
		if (fence) {
			if (isFenceCloser(line, fence)) fence = undefined;
			continue;
		}
		const fenceOpened = parseFenceOpener(line);
		if (fenceOpened) {
			fence = fenceOpened;
			continue;
		}
		const match = LIST_ITEM_INDENT_RE.exec(line);
		const indent = match ? leadingColumns(match[1] ?? "") : -1;
		if (match && (baseIndent === null ? indent <= 3 : indent <= baseIndent)) {
			if (baseIndent === null) baseIndent = indent;
			rawItems.push((match[2] ?? "").trim());
		} else if (rawItems.length > 0 && line.trim().length > 0) {
			rawItems[rawItems.length - 1] = `${rawItems[rawItems.length - 1]} ${line.trim()}`;
		}
	}
	return rawItems
		.filter(source => source.length > 0)
		.map(source => {
			const cut = source.lastIndexOf(" · ");
			const value = (cut < 0 ? source : source.slice(0, cut)).trim();
			const label = (cut < 0 ? "" : source.slice(cut + 3)).trim();
			const arrow = STAT_ARROW_RE.exec(value);
			if (arrow) {
				const before = value.slice(0, arrow.index).trim();
				const after = value.slice(arrow.index + arrow[0].length).trim();
				const deltaPct = computeStatDelta(before, after);
				return {
					value,
					before,
					after,
					...(deltaPct !== undefined ? { deltaPct } : {}),
					label,
				};
			}
			return { value, label };
		});
}

export interface TreeNode {
	readonly label: string;
	readonly isDirectory: boolean;
	readonly children: TreeNode[];
}

const TREE_LINE_RE = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(.*)$/;

/** Parse a `:::tree` nested Markdown list into a tree structure. */
export function parseTreeNodes(body: string): TreeNode[] {
	const roots: TreeNode[] = [];
	const stack: Array<{ indent: number; node: { label: string; isDirectory: boolean; children: TreeNode[] } }> = [];
	for (const rawLine of body.split("\n")) {
		const match = TREE_LINE_RE.exec(rawLine);
		if (!match) continue;
		const indent = leadingColumns(match[1] ?? "");
		const label = (match[2] ?? "").trim();
		const plain = stripInlineMarkdown(label);
		const node = {
			label,
			isDirectory: plain.endsWith("/"),
			children: [] as TreeNode[],
		};
		while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
			stack.pop();
		}
		if (stack.length === 0) {
			roots.push(node);
		} else {
			const parent = stack[stack.length - 1]!.node;
			parent.isDirectory = true;
			parent.children.push(node);
		}
		stack.push({ indent, node });
	}
	return roots;
}

// ── Diff fence file-section splitter (mirrors Core `diff-fence.ts`) ────────

export interface DiffFenceSection {
	readonly path: string | undefined;
	readonly diff: string;
}

const DIFF_HEADER_RE = /^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename)/;
const DIFF_GIT_RE = /^diff --git a\/(\S+) b\/(\S+)/;

function extractDiffHeaderPath(line: string, prefix: "a/" | "b/"): string | undefined {
	const raw = line.slice(4).split("\t")[0]!.trim();
	if (!raw) return undefined;
	return raw.startsWith(prefix) ? raw.slice(2) : raw;
}

/**
 * Split a ` ```diff ` or ` ```patch ` fence into per-file sections with
 * inferred file paths (from fence meta ` ```diff src/foo.ts `, `+++`/`---`,
 * or `diff --git`).
 */
export function splitDiffFenceSections(code: string, meta?: string): DiffFenceSection[] {
	interface Building {
		lines: string[];
		hunks: boolean;
		minus?: string;
		plus?: string;
		git?: string;
	}
	const built: Building[] = [];
	let current: Building = { lines: [], hunks: false };
	const push = () => {
		if (current.lines.length > 0) built.push(current);
		current = { lines: [], hunks: false };
	};
	const lines = code.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("diff ")) {
			push();
			current.git = DIFF_GIT_RE.exec(line)?.[2];
			current.lines.push(line);
			continue;
		}
		if (current.hunks && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
			push();
		}
		if (!current.hunks && DIFF_HEADER_RE.test(line)) {
			if (line.startsWith("--- ")) current.minus = extractDiffHeaderPath(line, "a/");
			else if (line.startsWith("+++ ")) current.plus = extractDiffHeaderPath(line, "b/");
			current.lines.push(line);
			continue;
		}
		if (line.startsWith("@@")) {
			current.hunks = true;
		}
		current.lines.push(line);
	}
	push();

	const metaPath = meta?.trim().split(/\s+/)[0];
	const safeMetaPath = metaPath && metaPath.length > 0 ? metaPath : undefined;
	return built.map((section, index) => ({
		path:
			(index === 0 ? safeMetaPath : undefined) ??
			(section.plus === "/dev/null" ? section.minus : section.plus) ??
			section.git,
		diff: section.lines.join("\n"),
	}));
}

// ── Remark plugin: preserve diff/patch code fence meta safely ──────────────

const SAFE_META_RE = /^[^<>'"\r\n]{1,300}$/;

/**
 * Attach fence meta (e.g. `src/foo.ts` from ```` ```diff src/foo.ts ````) onto
 * `code` elements as `data-omp-code-meta` so `Pre` can pass the file path into
 * `DiffView` for syntax highlighting and header display.
 */
export function remarkCodeMeta() {
	return (tree: MdastRoot) => {
		const visit = (node: MdastNode) => {
			if (node.type === "code") {
				const codeNode = node as Code;
				const lang = codeNode.lang?.toLowerCase();
				const meta = codeNode.meta?.trim();
				if ((lang === "diff" || lang === "patch") && meta && SAFE_META_RE.test(meta)) {
					const data = (codeNode.data ?? {}) as { hProperties?: Properties };
					codeNode.data = data;
					const hProperties: Properties = data.hProperties ?? {};
					data.hProperties = hProperties;
					hProperties["data-omp-code-meta"] = meta;
				}
				return;
			}
			if ("children" in node && Array.isArray((node as MdastParent).children)) {
				for (const child of (node as MdastParent).children) {
					visit(child);
				}
			}
		};
		visit(tree);
	};
}

// ── Post-sanitize rehype plugin: inline `[INFERENCE]` pill tags ────────────

const INLINE_TAG_RE = /\[(inference)\]/gi;
const SKIP_TAGS = new Set(["pre", "code", "a", "script", "style", "kbd"]);

function isSkippedElement(node: Element): boolean {
	if (SKIP_TAGS.has(node.tagName)) return true;
	const className: unknown = node.properties?.className;
	if (Array.isArray(className) && className.some(item => typeof item === "string" && item.startsWith("katex"))) {
		return true;
	}
	if (typeof className === "string" && className.includes("katex")) return true;
	return false;
}

/**
 * Post-sanitize rehype pass: turns bare `[INFERENCE]` prose markers into
 * `<span data-omp-inline-tag="inference">INFERENCE</span>` pills. Runs AFTER
 * `rehypeSanitize` so raw model HTML can never forge the attribute.
 */
export function rehypeInlineTags() {
	return (tree: HastRoot) => {
		const walk = (parent: HastRoot | Element) => {
			const next: RootContent[] = [];
			let changed = false;
			for (const child of parent.children) {
				if (child.type === "text") {
					INLINE_TAG_RE.lastIndex = 0;
					let match = INLINE_TAG_RE.exec(child.value);
					if (!match) {
						next.push(child);
						continue;
					}
					let cursor = 0;
					while (match) {
						const after = child.value[match.index + match[0].length];
						if (after === "(" || after === "[") {
							match = INLINE_TAG_RE.exec(child.value);
							continue;
						}
						changed = true;
						if (match.index > cursor) {
							next.push({ type: "text", value: child.value.slice(cursor, match.index) });
						}
						const tag = match[1]!.toLowerCase();
						next.push({
							type: "element",
							tagName: "span",
							properties: { dataOmpInlineTag: tag },
							children: [{ type: "text", value: tag.toUpperCase() }],
						});
						cursor = match.index + match[0].length;
						match = INLINE_TAG_RE.exec(child.value);
					}
					if (cursor === 0) {
						next.push(child);
					} else if (cursor < child.value.length) {
						next.push({ type: "text", value: child.value.slice(cursor) });
					}
					continue;
				}
				if (child.type === "element" && !isSkippedElement(child)) {
					walk(child);
				}
				next.push(child);
			}
			if (changed) {
				if (parent.type === "root") {
					parent.children = next;
				} else {
					parent.children = next.filter((node): node is Element["children"][number] => node.type !== "doctype");
				}
			}
		};
		walk(tree);
	};
}
