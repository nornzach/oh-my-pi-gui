import { Brain, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ThinkingLevel } from "../../../shared/rpc-types";
import { STREAM_FORMAT_FLUSH_MS, useThrottledText } from "../../hooks/use-throttled-text";
import { useDisplayPreference } from "../../lib/display-preferences";
import { cx, formatDuration } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { isRenderableMessageText } from "../../lib/messages";
import { useNowTick } from "../../lib/now-tick";
import {
	canonicalizeThinking,
	formatThinkingForDisplay,
	hasDisplayableThinking,
	reportedReasoningTokens,
	THINKING_GLYPH_FRAMES,
	thinkingGlyphFrameDelay,
} from "../../lib/thinking";
import { useMessagesStore } from "../../stores/messages";
import { useModelStore } from "../../stores/model";
import { useUiStore } from "../../stores/ui";
import { Collapse, CollapseButton } from "../common/Collapse";
import { isTranscriptAtLiveEdge } from "./chat-stream-utils";
import { ReasoningGauge } from "./ReasoningGauge";
import { StreamingMarkdown } from "./StreamingText";

export interface ThinkingBlockProps {
	/** Finalized thinking text (from a completed message). */
	text?: string;
	/** True when `text` contains newline-delimited thinking titles (`thinkingTitles` setting). */
	titles?: boolean;
	/** Render the live streamingThinking buffer instead of `text`. */
	live?: boolean;
	/** Explicit thinking duration in milliseconds (preferred over startTime/endTime). */
	durationMs?: number;
	/** Accumulated duration in milliseconds from earlier completed thinking blocks in this turn. */
	completedDurationMs?: number;
	/** Start/end (epoch ms or ISO) for the duration badge. */
	startTime?: number | string;
	endTime?: number | string;
	/** Override the accent level; defaults to the model store's thinkingLevel. */
	level?: ThinkingLevel;
	messageReasoningTokens?: number;
	disclosure?: { expanded: boolean; onExpandedChange: (expanded: boolean) => void };
}

const LEVEL_LABEL: Record<ThinkingLevel, string> = {
	inherit: "inherit",
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
	persistent: "persistent",
};

/**
 * Collapsible reasoning trace (TUI parity):
 * - `proseOnlyThinking` elides fenced code to a `...` placeholder and drops
 *   empty `<!-- -->` summary sentinels (formatThinkingForDisplay port).
 * - `hideThinkingBlock` suppresses the block entirely; while reasoning is
 *   still streaming, an eased starburst pulse (✻✼❉…) shows in its place,
 *   ending once text output starts or the block finalizes.
 *
 * GUI extras kept: collapsed by default, word/line counts, duration badge,
 * thinking-level accent (--omp-thinking-*). Settings arrive via get_settings
 * (settings store) and re-render live on config_update.
 */
export function ThinkingBlock({
	text,
	titles = false,
	live = false,
	durationMs,
	completedDurationMs,
	startTime,
	endTime,
	level,
	messageReasoningTokens,
	disclosure,
}: ThinkingBlockProps) {
	const t = useT();
	// Finalized blocks must not subscribe to the live buffer: every thinking
	// delta would re-render every mounted history block in the window.
	const streamingThinking = useMessagesStore(s => (live ? s.streamingThinking : ""));
	const streamingThinkingTitles = useMessagesStore(s => live && s.streamingThinkingTitles);
	const reported = useMessagesStore(s =>
		live ? (s.streamingReasoningTokens ?? reportedReasoningTokens(s.streamingMessage?.usage)) : undefined,
	);
	const streamTime = useMessagesStore(s => (live ? s.streamingMessage?.timestamp : undefined));
	const streamingThinkingActive = useMessagesStore(s => live && s.streamingThinkingActive);
	const streamingTextStarted = useMessagesStore(s => live && isRenderableMessageText(s.streamingText));
	const thinkingLive = streamingThinkingActive || !streamingTextStarted;
	const storeLevel = useModelStore(s => s.thinkingLevel);
	const hideThinkingBlock = useDisplayPreference("hideThinkingBlock");
	const proseOnly = useDisplayPreference("proseOnlyThinking");
	const thinkingExpanded = useUiStore(s => s.thinkingExpanded);
	const autoCollapseProcess = useUiStore(s => s.autoCollapseProcess);
	const compact = useUiStore(s => s.transcriptDetail === "compact");
	const thinkingEnded = typeof durationMs === "number" && Number.isFinite(durationMs);
	const defaultOpen =
		live && thinkingLive && !thinkingEnded
			? thinkingExpanded || (!compact && autoCollapseProcess)
			: thinkingExpanded && !autoCollapseProcess;
	const [localOpen, setLocalOpen] = useState(defaultOpen);
	const open = disclosure?.expanded ?? localOpen;
	const setOpen = disclosure?.onExpandedChange ?? setLocalOpen;
	// The Settings → GUI toggle applies to already-mounted blocks too; a manual
	// chevron click then overrides until the pref or live state changes again.
	useEffect(() => setLocalOpen(defaultOpen), [defaultOpen]);

	const content = live ? streamingThinking : (text ?? "");
	const isTitles = live ? streamingThinkingTitles : titles;
	// O(lastLine) backward scan instead of splitting/mapping the entire thinking buffer on every tick.
	const latestTitle = useMemo(() => {
		if (!isTitles || !content) return undefined;
		let end = content.length;
		while (end > 0) {
			const nl = content.lastIndexOf("\n", end - 1);
			const line = content.slice(nl + 1, end).trim();
			if (line.length > 0) return line;
			end = nl;
		}
		return undefined;
	}, [isTitles, content]);
	const isLive = live && thinkingLive && !thinkingEnded && (content.length > 0 || streamingThinkingActive);
	// When collapsed while live (`!open && isLive`), disable the rAF throttle,
	// `formatThinkingForDisplay`, and word/line splitting completely.
	const throttleEnabled = !hideThinkingBlock && (!isLive || open);
	const displayContent = useThrottledText(
		hideThinkingBlock ? "" : content,
		live ? STREAM_FORMAT_FLUSH_MS : 0,
		throttleEnabled,
	);
	const skipCollapsedFormat = hideThinkingBlock || !open;
	const formatted = useMemo(
		() => (skipCollapsedFormat ? "" : formatThinkingForDisplay(displayContent, proseOnly)),
		[displayContent, skipCollapsedFormat, proseOnly],
	);
	const displayable = useMemo(() => {
		if (hideThinkingBlock || !content) return false;
		if (!skipCollapsedFormat) return hasDisplayableThinking(content, formatted);
		if (canonicalizeThinking(content).length === 0) return false;
		// Short comment-noise-only payloads (e.g. `<!-- -->`) still need the pulse check.
		if (content.length < 128 && content.includes("<!--")) {
			return formatThinkingForDisplay(content, proseOnly).trim().length > 0;
		}
		return true;
	}, [hideThinkingBlock, content, skipCollapsedFormat, formatted, proseOnly]);
	// Stay on the live pulse while reasoning is active with empty deltas or before
	// the first throttled markdown flush lands, preventing a flicker to null.
	const emptyLivePulse = isLive && (!content || !displayable);

	const resolvedLevel: ThinkingLevel = level ?? storeLevel ?? "medium";
	// Theme tokens only cover off..xhigh; "max"/"persistent" map to xhigh and "inherit" to medium.
	const tokenLevel =
		resolvedLevel === "max" || resolvedLevel === "persistent"
			? "xhigh"
			: resolvedLevel === "inherit"
				? "medium"
				: resolvedLevel;
	const explicitDurationMs = thinkingEnded && durationMs > 0 ? durationMs : undefined;
	const baseDurationMs =
		typeof completedDurationMs === "number" && Number.isFinite(completedDurationMs) && completedDurationMs > 0
			? completedDurationMs
			: 0;
	const liveClockActive = isLive && !thinkingEnded && startTime !== undefined;
	const now = useNowTick(liveClockActive);
	const formatMs = (ms: number): string | null => {
		if (!Number.isFinite(ms) || ms <= 0) return null;
		if (ms >= 10_000 && ms < 60_000) {
			const roundedSeconds = Math.round(ms / 1000);
			if (roundedSeconds >= 60) return formatDuration(roundedSeconds * 1000);
			return t("time.secondsShort", { count: roundedSeconds });
		}
		return formatDuration(ms);
	};
	const duration = (() => {
		if (explicitDurationMs !== undefined) return formatMs(explicitDurationMs);
		if (thinkingEnded) return null;
		if (liveClockActive && startTime !== undefined) {
			const startMs = typeof startTime === "number" ? startTime : Date.parse(startTime);
			if (Number.isFinite(startMs)) {
				const total = baseDurationMs + Math.max(0, now - startMs);
				return total > 0 ? formatMs(total) : null;
			}
			return baseDurationMs > 0 ? formatMs(baseDurationMs) : null;
		}
		if (baseDurationMs > 0) return formatMs(baseDurationMs);
		if (startTime !== undefined && endTime !== undefined) {
			const startMs = typeof startTime === "number" ? startTime : Date.parse(startTime);
			const endMs = typeof endTime === "number" ? endTime : Date.parse(endTime);
			if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
				return formatMs(endMs - startMs);
			}
		}
		return null;
	})();

	// The hidden pulse mirrors the TUI: only while this block is still
	// streaming and the model is reasoning right now — once text output starts
	// or the block finalizes, hidden thinking renders nothing. Also shown for
	// empty thinking deltas (`omitThinking` / Claude 5.6 pre-summary thinking).
	const showPulse = (hideThinkingBlock || emptyLivePulse) && isLive;

	const bodyRef = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const lastScrollTop = useRef(0);
	const scrollRafRef = useRef(0);
	useEffect(() => {
		const body = bodyRef.current;
		if (!body || !isLive || !open || hideThinkingBlock) {
			follow.current = true;
			return;
		}
		if (!follow.current || !formatted) return;
		if (typeof document !== "undefined" && document.hidden) return;
		const scroll = () => {
			scrollRafRef.current = 0;
			const el = bodyRef.current;
			if (!el || !follow.current) return;
			const target = Math.max(0, el.scrollHeight - el.clientHeight);
			el.scrollTop = target;
			lastScrollTop.current = target;
		};
		if (typeof requestAnimationFrame !== "function") {
			scroll();
			return;
		}
		if (scrollRafRef.current) return;
		scrollRafRef.current = requestAnimationFrame(scroll);
	}, [formatted, isLive, open, hideThinkingBlock]);
	useEffect(() => {
		return () => {
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
		};
	}, []);
	const gauge = isLive
		? reported !== undefined && <ReasoningGauge key={streamTime} reported={reported} />
		: messageReasoningTokens !== undefined && <ReasoningGauge live={false} reported={messageReasoningTokens} />;

	// ── Hidden-thinking glyph pulse ─────────────────────────────────────────
	const [glyphFrame, setGlyphFrame] = useState(0);
	useEffect(() => {
		if (!showPulse) return;
		if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		let frame = 0;
		let timer: NodeJS.Timeout | null = null;
		const arm = () => {
			if (typeof document !== "undefined" && document.hidden) return;
			timer = setTimeout(() => {
				timer = null;
				if (typeof document !== "undefined" && document.hidden) return;
				frame += 1;
				setGlyphFrame(frame);
				arm();
			}, thinkingGlyphFrameDelay(frame));
		};
		const onVisibility = () => {
			if (document.hidden) {
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
			} else if (timer === null) {
				arm();
			}
		};
		arm();
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
		return () => {
			if (timer !== null) clearTimeout(timer);
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [showPulse]);

	const { words, lines } = useMemo(() => {
		if (!open || compact || hideThinkingBlock || !formatted) return { words: 0, lines: 0 };
		const trimmed = formatted.trim();
		return {
			words: trimmed ? trimmed.split(/\s+/).length : 0,
			lines: formatted.split("\n").length,
		};
	}, [open, compact, hideThinkingBlock, formatted]);

	if (!content && !emptyLivePulse) return null;

	if (hideThinkingBlock || emptyLivePulse) {
		if (!showPulse) return null;
		const glyph = THINKING_GLYPH_FRAMES[glyphFrame % THINKING_GLYPH_FRAMES.length] ?? "…";
		return (
			<div
				className="omp-thinking-block omp-thinking-block--pulse mb-2 flex items-center gap-1.5 overflow-hidden rounded-md border-l-2 px-2 py-1 text-omp-sm"
				style={{ borderLeftColor: `var(--omp-thinking-${tokenLevel})` }}
			>
				<span
					aria-hidden
					className="inline-block w-3.5 shrink-0 text-center"
					style={{ color: `var(--omp-thinking-${tokenLevel})` }}
				>
					{glyph}
				</span>
				<span className="shrink-0 font-medium text-[var(--omp-muted)]">{t("chat.thinking.live")}</span>
				{latestTitle && (
					<span className="omp-thinking-title min-w-0 truncate text-[var(--omp-dim)]">· {latestTitle}</span>
				)}
				{gauge}
				{duration && (
					<span className="omp-thinking-duration ml-auto shrink-0 tabular-nums text-[var(--omp-dim)]">
						{duration}
					</span>
				)}
			</div>
		);
	}

	if (!displayable) return null;

	return (
		<div
			className="omp-thinking-block mb-2 overflow-hidden rounded-md border-l-2 transition-colors"
			style={{ borderLeftColor: `var(--omp-thinking-${tokenLevel})` }}
		>
			<button
				type="button"
				aria-expanded={open}
				aria-label={t(open ? "chat.thinking.hide" : "chat.thinking.show")}
				onClick={() => setOpen(!open)}
				className="omp-thinking-header flex w-full items-center gap-1.5 px-2 py-1 text-left text-omp-sm text-[var(--omp-muted)] transition-colors hover:bg-[var(--omp-bg-tertiary)]"
			>
				<ChevronRight
					aria-hidden
					className={cx("omp-thinking-chevron omp-disclosure-chevron shrink-0", open && "rotate-90")}
					size={12}
				/>
				<Brain
					size={12}
					className="omp-thinking-brain shrink-0"
					style={{ color: `var(--omp-thinking-${tokenLevel})` }}
				/>
				{isLive ? (
					<span className="omp-thinking-state omp-thinking-shimmer shrink-0 font-medium">
						{t("chat.thinking.live")}
					</span>
				) : (
					<span
						className="omp-thinking-state shrink-0 font-medium"
						style={{ color: `var(--omp-thinking-${tokenLevel})` }}
					>
						{t("chat.thinking.done")}
					</span>
				)}
				{latestTitle && (isLive || !open) && (
					<span className="omp-thinking-title min-w-0 truncate text-[var(--omp-text-secondary)]">
						· {latestTitle}
					</span>
				)}
				<span className="omp-thinking-level shrink-0 text-[var(--omp-dim)]">{LEVEL_LABEL[resolvedLevel]}</span>
				{gauge}
				{open && !compact && (words > 0 || lines > 0) && (
					<span className="omp-thinking-count shrink-0 whitespace-nowrap tabular-nums text-[var(--omp-dim)]">
						{t("chat.thinking.words", { count: words.toLocaleString(), plural: words === 1 ? "" : "s" })} ·{" "}
						{t("chat.thinking.lines", { count: lines.toLocaleString(), plural: lines === 1 ? "" : "s" })}
					</span>
				)}
				{duration && (
					<span className="omp-thinking-duration ml-auto shrink-0 whitespace-nowrap tabular-nums text-[var(--omp-dim)]">
						{duration}
					</span>
				)}
			</button>
			<Collapse open={open}>
				<div
					ref={bodyRef}
					onScroll={event => {
						const body = event.currentTarget;
						if (isTranscriptAtLiveEdge(body, 2)) follow.current = true;
						else if (body.scrollTop < lastScrollTop.current) follow.current = false;
						lastScrollTop.current = body.scrollTop;
					}}
					className="omp-thinking-body max-h-64 overflow-y-auto px-3 pb-2 font-mono text-omp-sm leading-[1.45] text-[var(--omp-muted)]"
				>
					{isTitles ? (
						<ul className="space-y-1 py-0.5">
							{formatted
								.split("\n")
								.map(line => line.trim())
								.filter(Boolean)
								.map((line, idx) => (
									<li key={`${idx}:${line}`} className="flex items-start gap-1.5">
										<span aria-hidden className="shrink-0 text-[var(--omp-dim)]">
											·
										</span>
										<span className="min-w-0 break-words">{line}</span>
									</li>
								))}
						</ul>
					) : isLive ? (
						<StreamingMarkdown content={formatted} throttle={false} />
					) : (
						<MarkdownRenderer content={formatted} />
					)}
				</div>
				<CollapseButton label={t("chat.thinking.collapse")} onClick={() => setOpen(false)} />
			</Collapse>
		</div>
	);
}
