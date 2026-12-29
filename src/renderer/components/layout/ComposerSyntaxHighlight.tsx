import { Lightbulb } from "lucide-react";
import { Fragment, type RefObject, useLayoutEffect, useMemo, useRef } from "react";
import type { AvailableCommand } from "../../../shared/rpc-types";
import { parseComposerMode } from "../../lib/input-modes";
import { type ComposerSyntaxToken, composerSyntaxTokens } from "./composer-syntax";
import { keywordPalette, type MagicKeyword, magicKeywordRanges } from "./magic-keywords";

const SKILL_PREFIX_LENGTH = "/skill:".length;

/** A paint-only mirror: the textarea still owns caret, selection, IME and submission. */
export function ComposerSyntaxHighlight({
	text,
	commands,
	magicKeywords,
	textareaRef,
}: {
	text: string;
	commands: readonly AvailableCommand[];
	/** Enabled keywords whose standalone-prose occurrences glow (empty disables the glow). */
	magicKeywords: readonly MagicKeyword[];
	textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
	const commandMap = useMemo(() => {
		const lookup = new Map<string, AvailableCommand>();
		for (const command of commands) {
			lookup.set(command.source === "skill" ? command.name : command.name.toLowerCase(), command);
		}
		for (const command of commands) {
			if (command.source === "skill" || !command.aliases) continue;
			for (const alias of command.aliases) {
				const key = alias.toLowerCase();
				if (!lookup.has(key)) lookup.set(key, command);
			}
		}
		return lookup;
	}, [commands]);
	const tokens = useMemo(() => composerSyntaxTokens(text, commandMap), [text, commandMap]);
	// A glowing word never sits inside a painted token: like the TUI decorator, it stands as prose.
	const magicSegments = useMemo(() => {
		if (magicKeywords.length === 0) return [];
		const mode = parseComposerMode(text);
		// Bash/Python drafts run locally and are never sent to the LLM: no magic-keyword glow.
		if (mode && (mode.mode === "bash" || mode.mode === "python")) return [];
		const byWord = new Map(magicKeywords.map(keyword => [keyword.word, keyword]));
		const covered = (from: number, to: number) =>
			tokens.some(token => token.kind !== "mode" && token.from < to && token.to > from);
		return magicKeywordRanges(text, [...byWord.keys()])
			.filter(({ from, to }) => !covered(from, to))
			.map(({ from, to, word }) => ({ from, to, keyword: byWord.get(word)! }));
	}, [text, tokens, magicKeywords]);
	const tokensRef = useRef(tokens);
	tokensRef.current = tokens;
	const hasMirror = tokens.length > 0 || magicSegments.length > 0;
	const mirrorRef = useRef<HTMLDivElement>(null);
	const apiRef = useRef<{ syncLayout: () => void; syncSelection: () => void } | null>(null);

	// Register listeners/observers once per mirror lifetime, independent of tokens so typing does
	// not tear them down and re-attach on every keystroke.
	useLayoutEffect(() => {
		if (!hasMirror) {
			apiRef.current = null;
			return;
		}
		const textarea = textareaRef.current;
		const mirror = mirrorRef.current;
		if (!textarea || !mirror) {
			apiRef.current = null;
			return;
		}
		let observer: ResizeObserver | null = null;
		const syncScroll = () => {
			if (mirror.hidden) return;
			mirror.scrollTop = textarea.scrollTop;
			mirror.scrollLeft = textarea.scrollLeft;
		};
		const syncLayout = () => {
			if (mirror.hidden || !textarea.clientWidth) return;
			mirror.style.insetInlineEnd = `${textarea.offsetWidth - textarea.clientWidth}px`;
			// Never make skills atomic: render the literal text if it wraps or cannot fit a label.
			for (const label of mirror.querySelectorAll<HTMLSpanElement>(".omp-composer-skill-label")) {
				observer?.observe(label);
				const fragments = label.previousElementSibling?.getClientRects();
				const fits = fragments?.length === 1 && fragments[0].width >= label.getBoundingClientRect().width + 2;
				label.parentElement?.toggleAttribute("data-compact", fits);
			}
			syncScroll();
		};
		const shouldHide = () => {
			const { selectionStart, selectionEnd } = textarea;
			return (
				textarea.ownerDocument.activeElement === textarea &&
				(selectionStart !== selectionEnd ||
					tokensRef.current.some(
						({ from, to, kind }) => kind === "skill" && selectionStart > from && selectionStart < to,
					))
			);
		};
		const syncSelection = () => {
			const hidden = shouldHide();
			if (hidden === mirror.hidden) return;
			mirror.hidden = hidden;
			if (!hidden) syncLayout();
		};
		apiRef.current = { syncLayout, syncSelection };
		mirror.hidden = shouldHide();
		syncLayout();

		observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncLayout);
		observer?.observe(textarea);
		textarea.addEventListener("scroll", syncScroll);
		textarea.addEventListener("selectionchange", syncSelection);
		textarea.addEventListener("focus", syncSelection);
		textarea.addEventListener("blur", syncSelection);
		return () => {
			observer?.disconnect();
			textarea.removeEventListener("scroll", syncScroll);
			textarea.removeEventListener("selectionchange", syncSelection);
			textarea.removeEventListener("focus", syncSelection);
			textarea.removeEventListener("blur", syncSelection);
			apiRef.current = null;
		};
	}, [hasMirror, textareaRef]);

	// Re-sync layout/selection when painted content changes (including magic-only drafts).
	useLayoutEffect(() => {
		if (!tokens.length && !magicSegments.length) return;
		apiRef.current?.syncSelection();
		apiRef.current?.syncLayout();
	}, [tokens, magicSegments]);

	if (!hasMirror) return null;
	let end = 0;
	const segments: Array<ComposerSyntaxToken | (typeof magicSegments)[number]> = [...tokens, ...magicSegments].sort(
		(a, b) => a.from - b.from,
	);
	return (
		<div ref={mirrorRef} className="omp-composer-syntax-highlight" aria-hidden="true">
			{segments.map(segment => {
				const before = text.slice(end, segment.from);
				const literal = text.slice(segment.from, segment.to);
				end = segment.to;
				if ("keyword" in segment) {
					const stops = keywordPalette(segment.keyword).join(", ");
					return (
						<Fragment key={segment.from}>
							{before}
							<span
								className="omp-composer-magic-keyword"
								data-word={segment.keyword.word}
								style={{ backgroundImage: `linear-gradient(90deg, ${stops}, ${stops})` }}
							>
								{literal}
							</span>
						</Fragment>
					);
				}
				const { kind } = segment;
				return (
					<Fragment key={segment.from}>
						{before}
						<span className="omp-composer-syntax-token" data-kind={kind}>
							{kind === "skill" ? (
								<>
									<span className="omp-composer-skill-source">{literal}</span>
									<span className="omp-composer-skill-label">
										<Lightbulb />
										{literal.slice(SKILL_PREFIX_LENGTH)}
									</span>
								</>
							) : (
								literal
							)}
						</span>
					</Fragment>
				);
			})}
			{text.slice(end)}
			{text.endsWith("\n") ? "\u200b" : null}
		</div>
	);
}
