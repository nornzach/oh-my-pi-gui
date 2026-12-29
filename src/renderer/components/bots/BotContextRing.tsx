import { LoaderCircle, Minimize2, RotateCcw } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { isTopmostFloatingLayer, registerFloatingLayer } from "../common/dialog-layer";
import { botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotContextRingProps {
	botId: string;
	busy?: boolean;
	onRequestReset?: () => void;
	onError?: (message: string) => void;
}

function formatCompactTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
	return String(Math.round(tokens));
}

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Minimalist 16px SVG context usage ring in the Bot composer toolbar.
 * Shows live tokensUsed / contextWindow fill level and opens a compact Popover
 * with breakdown stats, one-click real RPC compaction, and conversation reset.
 */
export function BotContextRing({ botId, busy = false, onRequestReset, onError }: BotContextRingProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive);
	const timeLabels = useMemo(() => ({ yesterday: t("bots.yesterday"), justNow: t("bots.justNow") }), [t]);
	const usage = useBotHostStore(s => (workspaceActive ? (s.contextUsageByBot[botId] ?? null) : null));
	const compactBotContext = useBotHostStore(s => s.compactBotContext);
	const canCompact = useBotHostStore(s => s.hostMode === "local" || s.hostCapabilities.includes("bot-compact"));

	const [open, setOpen] = useState(false);
	const [compactingByBot, setCompactingByBot] = useState<Record<string, boolean>>({});
	const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);

	const wrapRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);
	const compactingBotsRef = useRef<Set<string>>(new Set());
	const activeBotIdRef = useRef(botId);
	activeBotIdRef.current = botId;
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const close = useCallback(() => setOpen(false), []);

	useEffect(() => {
		if (!workspaceActive) close();
	}, [workspaceActive, close]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: close popover when switching bots
	useEffect(() => {
		close();
	}, [botId, close]);

	const updatePosition = useCallback(() => {
		const trigger = triggerRef.current;
		if (!trigger || typeof window === "undefined") return;
		const rect = trigger.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) {
			setPopoverStyle(null);
			return;
		}
		const popWidth = 264;
		const left = Math.max(8, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 8));
		const bottom = Math.max(8, window.innerHeight - rect.top + 8);
		setPopoverStyle({ position: "fixed", left, bottom, width: popWidth });
	}, []);

	useLayoutEffect(() => {
		if (!open) {
			setPopoverStyle(null);
			return;
		}
		updatePosition();
	}, [open, updatePosition]);

	useEffect(() => {
		if (!open) return;
		const unregister = registerFloatingLayer(popoverRef.current, triggerRef.current, close);
		const onMouseDown = (event: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
				close();
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !isImeKeyEvent(event)) {
				if (popoverRef.current && !isTopmostFloatingLayer(popoverRef.current)) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				close();
				triggerRef.current?.focus();
			}
		};
		const onViewportChange = () => updatePosition();
		document.addEventListener("mousedown", onMouseDown);
		document.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("resize", onViewportChange);
		window.addEventListener("scroll", onViewportChange, true);
		return () => {
			unregister();
			document.removeEventListener("mousedown", onMouseDown);
			document.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("resize", onViewportChange);
			window.removeEventListener("scroll", onViewportChange, true);
		};
	}, [open, close, updatePosition]);

	const isCompacting = Boolean(usage?.compacting || compactingByBot[botId]);
	const percent = usage ? Math.min(100, Math.max(0, usage.percent)) : 0;
	const hasMetrics = Boolean(usage && (usage.contextWindow > 0 || usage.tokensUsed > 0));
	const dashOffset = RING_CIRCUMFERENCE * (1 - percent / 100);

	const strokeToneClass = isCompacting
		? "text-(--omp-accent)"
		: percent > 90
			? "text-(--omp-error)"
			: percent >= 80
				? "text-(--omp-warning)"
				: percent >= 55
					? "text-(--omp-text-secondary)"
					: "text-(--omp-dim)";

	const handleCompactNow = async () => {
		const targetBotId = botId;
		if (!canCompact || busy || isCompacting || compactingBotsRef.current.has(targetBotId)) return;
		compactingBotsRef.current.add(targetBotId);
		setCompactingByBot(prev => ({ ...prev, [targetBotId]: true }));
		try {
			await compactBotContext(targetBotId);
		} catch (err) {
			if (mountedRef.current && activeBotIdRef.current === targetBotId) {
				onError?.(botErrorMessage(err));
			}
		} finally {
			compactingBotsRef.current.delete(targetBotId);
			if (mountedRef.current) {
				setCompactingByBot(prev => {
					if (!(targetBotId in prev)) return prev;
					const next = { ...prev };
					delete next[targetBotId];
					return next;
				});
			}
		}
	};

	const breakdown = usage?.breakdown;
	const breakdownTotal = breakdown
		? (breakdown.systemPrompt ?? 0) + (breakdown.memory ?? 0) + (breakdown.tools ?? 0) + (breakdown.messages ?? 0)
		: 0;

	const titleText = hasMetrics
		? t("bots.context.tooltip", {
				used: formatCompactTokens(usage!.tokensUsed),
				limit: formatCompactTokens(usage!.contextWindow),
				percent: Math.round(percent),
			})
		: t("bots.context.label");

	return (
		<div ref={wrapRef} className="relative flex shrink-0 items-center">
			<button
				ref={triggerRef}
				type="button"
				data-bot-context-ring=""
				data-context-percent={String(Math.round(percent))}
				aria-expanded={open}
				aria-haspopup="true"
				aria-label={titleText}
				title={titleText}
				onClick={() => setOpen(prev => !prev)}
				className={cx(
					"omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs tabular-nums transition-colors hover:text-(--omp-text)",
					strokeToneClass,
				)}
			>
				{isCompacting ? (
					<LoaderCircle size={13} className="shrink-0 animate-spin text-(--omp-accent)" />
				) : (
					<svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" className="-rotate-90 shrink-0">
						<circle
							cx="8"
							cy="8"
							r={RING_RADIUS}
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							className="opacity-20"
						/>
						<circle
							cx="8"
							cy="8"
							r={RING_RADIUS}
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeDasharray={RING_CIRCUMFERENCE}
							strokeDashoffset={hasMetrics ? dashOffset : RING_CIRCUMFERENCE}
						/>
					</svg>
				)}
				{hasMetrics && <span>{Math.round(percent)}%</span>}
			</button>

			{open && (
				<div
					ref={popoverRef}
					role="region"
					aria-label={t("bots.context.label")}
					data-floating-portal=""
					data-escape-popup=""
					data-bot-context-popover=""
					style={popoverStyle ?? { position: "fixed", right: 16, bottom: 72, width: 264 }}
					className="z-[90] flex flex-col gap-2.5 rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) p-3 text-omp-xs shadow-(--omp-shadow-lg)"
				>
					<div className="flex items-center justify-between gap-2">
						<span className="font-semibold text-(--omp-text)">{t("bots.context.label")}</span>
						<span className="font-mono text-omp-xxs tabular-nums text-(--omp-muted)">
							{hasMetrics
								? `${formatCompactTokens(usage!.tokensUsed)} / ${formatCompactTokens(usage!.contextWindow)}`
								: t("bots.context.noData")}
						</span>
					</div>

					{/* Linear fill bar */}
					<div className="h-1.5 w-full overflow-hidden rounded-full bg-(--omp-selected-bg)">
						<div
							className={cx(
								"h-full rounded-full transition-[width] duration-200",
								percent > 90 ? "bg-(--omp-error)" : percent >= 80 ? "bg-(--omp-warning)" : "bg-(--omp-accent)",
							)}
							style={{ width: `${Math.max(hasMetrics ? 2 : 0, Math.min(100, percent))}%` }}
						/>
					</div>

					{/* Optional category breakdown */}
					{breakdown && breakdownTotal > 0 && (
						<div
							data-bot-context-breakdown=""
							className="grid grid-cols-2 gap-x-3 gap-y-1 text-omp-xxs text-(--omp-muted)"
						>
							<div className="flex items-center justify-between gap-1">
								<span>{t("bots.context.system")}</span>
								<span className="font-mono tabular-nums text-(--omp-text-secondary)">
									{formatCompactTokens(breakdown.systemPrompt ?? 0)}
								</span>
							</div>
							<div className="flex items-center justify-between gap-1">
								<span>{t("bots.context.memory")}</span>
								<span className="font-mono tabular-nums text-(--omp-text-secondary)">
									{formatCompactTokens(breakdown.memory ?? 0)}
								</span>
							</div>
							<div className="flex items-center justify-between gap-1">
								<span>{t("bots.context.tools")}</span>
								<span className="font-mono tabular-nums text-(--omp-text-secondary)">
									{formatCompactTokens(breakdown.tools ?? 0)}
								</span>
							</div>
							<div className="flex items-center justify-between gap-1">
								<span>{t("bots.context.messages")}</span>
								<span className="font-mono tabular-nums text-(--omp-text-secondary)">
									{formatCompactTokens(breakdown.messages ?? 0)}
								</span>
							</div>
						</div>
					)}

					{((typeof usage?.lastSavedTokens === "number" && usage.lastSavedTokens > 0) ||
						(typeof usage?.lastCompactedAt === "number" && usage.lastCompactedAt > 0)) && (
						<div className="flex flex-wrap items-center justify-between gap-1.5 text-omp-xxs">
							{typeof usage?.lastSavedTokens === "number" && usage.lastSavedTokens > 0 && (
								<span data-bot-context-saved="" className="text-(--omp-success)">
									{t("bots.context.lastSaved", { tokens: formatCompactTokens(usage.lastSavedTokens) })}
								</span>
							)}
							{typeof usage?.lastCompactedAt === "number" && usage.lastCompactedAt > 0 && (
								<span
									data-bot-context-compacted-at=""
									title={formatBotExactDateTime(usage.lastCompactedAt)}
									className="tabular-nums text-(--omp-dim)"
								>
									{formatBotMessageTimestamp(usage.lastCompactedAt, now, timeLabels)}
								</span>
							)}
						</div>
					)}

					<div className="flex flex-col gap-1.5 border-t border-(--omp-border-muted) pt-2">
						<Button
							size="sm"
							variant="secondary"
							data-bot-context-compact=""
							loading={isCompacting}
							disabled={!canCompact || busy || isCompacting}
							onClick={() => void handleCompactNow()}
							className="w-full justify-center"
						>
							{!isCompacting && <Minimize2 size={12} className="mr-1.5" />}
							{isCompacting ? t("bots.context.compacting") : t("bots.context.compactNow")}
						</Button>
						{onRequestReset && (
							<Button
								size="sm"
								variant="ghost"
								data-bot-context-reset=""
								disabled={busy || isCompacting}
								onClick={() => {
									close();
									onRequestReset();
								}}
								className="w-full justify-center"
							>
								<RotateCcw size={12} className="mr-1.5" />
								{t("bots.resetConversation")}
							</Button>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
