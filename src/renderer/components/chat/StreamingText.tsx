import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { STREAM_FORMAT_FLUSH_MS, useThrottledText } from "../../hooks/use-throttled-text";
import { MarkdownRenderer, setCodeLineNumbersPref, useCodeLineNumbers } from "../../lib/markdown";
import { PREVIEW_SCROLL_CODE } from "../../lib/preview";
import { presentStreamingTail, segmentStreamingMarkdown } from "../../lib/streaming-markdown";
import { useSmoothStreamReveal } from "../../lib/streaming-reveal";
import { useMessagesStore } from "../../stores/messages";
import { CodeBlock } from "./CodeBlock";

/** Past this many tail characters, re-parsing every frame costs more than the cadence buys. */
const LARGE_TAIL_CHARS = 8_000;
const LARGE_TAIL_FLUSH_MS = 120;

interface OpenCodeFence {
	language: string | undefined;
	code: string;
}

const OPEN_FENCE_FIRST_LINE_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/;

/**
 * Fast-path detector for a pure open fenced code block in the streaming tail.
 * Returns `{ language, code }` only when `tail` opens a standard code fence on
 * line 1 and has no closing fence yet (excluding mermaid/diff/patch fences that
 * carry specialized renderers). Lets StreamingMarkdown render `<CodeBlock>`
 * directly instead of running ReactMarkdown + rehypeRaw + rehypeKatex per frame.
 */
function parsePureOpenCodeFence(tail: string): OpenCodeFence | null {
	const firstNewline = tail.indexOf("\n");
	if (firstNewline === -1) return null;
	const rawFirstLine = tail.slice(0, firstNewline);
	const firstLine = rawFirstLine.endsWith("\r") ? rawFirstLine.slice(0, -1) : rawFirstLine;
	const match = OPEN_FENCE_FIRST_LINE_RE.exec(firstLine);
	if (!match) return null;
	const marker = match[1]!;
	const info = (match[2] ?? "").trim();
	// CommonMark: backtick fence info strings cannot contain backticks.
	if (marker[0] === "`" && info.includes("`")) return null;
	const language = info.split(/\s+/, 1)[0] || undefined;
	const langLower = language?.toLowerCase();
	if (langLower === "mermaid" || langLower === "diff" || langLower === "patch") return null;
	const body = tail.slice(firstNewline + 1);
	const markerChar = marker[0]!;
	const markerLen = marker.length;
	let offset = 0;
	while (offset <= body.length) {
		const nl = body.indexOf("\n", offset);
		const end = nl === -1 ? body.length : nl;
		const rawLine = body.slice(offset, end);
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const trimmedLeft = line.replace(/^ {0,3}/, "");
		let run = 0;
		while (trimmedLeft[run] === markerChar) run++;
		if (run >= markerLen && trimmedLeft.slice(run).trim().length === 0) return null;
		if (nl === -1) break;
		offset = nl + 1;
	}
	return { language, code: body.replace(/\r?\n$/, "") };
}

/** Deepest last element that still carries text — where the next character will appear. */
function lastTextElement(root: Element): Element | null {
	let node: Element | null = root;
	while (node) {
		let next: Element | null = null;
		for (let child: Element | null = node.lastElementChild; child; child = child.previousElementSibling) {
			if (child.textContent?.trim()) {
				next = child;
				break;
			}
		}
		if (!next) return node === root ? null : node;
		node = next;
	}
	return null;
}

/**
 * Shared presentation for streaming replies and reasoning. Finished Markdown
 * blocks are reused while unfinished syntax in the growing tail is closed or
 * held back. Reasoning supplies text that was throttled before formatting.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
	content,
	throttle = true,
	smoothReveal = true,
	disableLocalPaths,
}: {
	content: string;
	throttle?: boolean;
	/** Smoothly paces large bursts along word / CJK segment boundaries (auto-disabled under reduced-motion). */
	smoothReveal?: boolean;
	disableLocalPaths?: boolean;
}) {
	const showLineNumbers = useCodeLineNumbers();
	const tailLength = useRef(0);
	const interval = tailLength.current > LARGE_TAIL_CHARS ? LARGE_TAIL_FLUSH_MS : STREAM_FORMAT_FLUSH_MS;
	const activeSmoothReveal = smoothReveal && throttle;
	const revealed = useSmoothStreamReveal(content, activeSmoothReveal);
	// When smoothReveal owns display-rate word/CJK pacing, bypass useThrottledText's secondary char-slicer
	// so there is only a single rAF loop and Intl.Segmenter boundaries remain intact.
	const throttled = useThrottledText(revealed, !activeSmoothReveal && throttle ? interval : 0);
	const text = !activeSmoothReveal && throttle ? throttled : revealed;
	const segments = useMemo(() => segmentStreamingMarkdown(text), [text]);
	const openFence = useMemo(() => parsePureOpenCodeFence(segments.tail), [segments.tail]);
	const tail = useMemo(
		() => (openFence ? { markdown: "", plain: "" } : presentStreamingTail(segments.tail)),
		[openFence, segments.tail],
	);
	const rootRef = useRef<HTMLDivElement>(null);
	const tailRef = useRef<HTMLDivElement>(null);
	const caretRef = useRef<Element | null>(null);

	// The caret rides the end of the last rendered line, inside whatever block
	// (paragraph, list item, table cell, code) is growing. Track the single marked
	// node in a ref instead of scanning the full DOM with querySelectorAll every 14ms.
	useLayoutEffect(() => {
		void text;
		tailLength.current = segments.tail.length;
		const root = rootRef.current;
		if (!root) return;
		const tailNode = tailRef.current;
		const target = (tailNode ? lastTextElement(tailNode) : null) ?? lastTextElement(root);
		const prev = caretRef.current;
		if (prev && prev !== target) {
			prev.removeAttribute("data-omp-caret");
		}
		if (target && prev !== target) {
			target.setAttribute("data-omp-caret", "");
		}
		caretRef.current = target;
	}, [text, segments.tail.length]);

	if (!content) return null;

	return (
		<div className="omp-streaming" ref={rootRef}>
			{segments.blocks.map(block => (
				<div className="omp-streaming-block" key={block.end}>
					<MarkdownRenderer content={block.content} disableLocalPaths={disableLocalPaths} />
				</div>
			))}
			<div className="omp-streaming-tail" ref={tailRef}>
				{openFence ? (
					<div className="markdown-body text-[1em] leading-[1.5]">
						<CodeBlock
							code={openFence.code}
							language={openFence.language}
							showLineNumbers={showLineNumbers}
							onToggleLineNumbers={() => void setCodeLineNumbersPref(!showLineNumbers)}
							highlight={false}
							maxHeightClass={PREVIEW_SCROLL_CODE}
							className="my-2"
						/>
					</div>
				) : (
					<>
						{tail.markdown && (
							<MarkdownRenderer content={tail.markdown} streaming disableLocalPaths={disableLocalPaths} />
						)}
						{tail.plain && <div className="omp-streaming-plain">{tail.plain}</div>}
					</>
				)}
			</div>
		</div>
	);
});

export function StreamingText() {
	const content = useMessagesStore(s => s.streamingText);
	return <StreamingMarkdown content={content} smoothReveal />;
}
