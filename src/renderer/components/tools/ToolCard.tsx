import { Ban, Check, ChevronRight, Clock3, Loader2, X } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { cx, durationBetween, formatDuration, resultDetails } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useNowTick } from "../../lib/now-tick";
import { useToolsStore } from "../../stores/tools";
import { useUiStore } from "../../stores/ui";
import { useWaitRun } from "../chat/wait-run";
import { Collapse, CollapseButton } from "../common/Collapse";
import { GenericRenderer } from "./GenericRenderer";
import { getToolRenderer, getToolSummary, maskStreamingToolArgs, maskTerminalArgs } from "./index";

export interface ToolRendererProps {
	toolCallId?: string;
	args: Record<string, unknown>;
	result: unknown;
	isError?: boolean;
	isPartial?: boolean;
	partialResult?: unknown;
	/**
	 * The call ended without ever reporting a result (interrupted turn, dead
	 * process). Renderers must stop showing live text — the run is over, but
	 * no `result` arrives to replace it.
	 */
	interrupted?: boolean;
}

export interface ToolCardProps {
	toolCallId: string;
	toolName: string;
	intent?: string;
	args: Record<string, unknown>;
	/** A parent activity indicator can own animation for a live tool group. */
	runningIndicator?: RunningIndicator;
}

export type RunningIndicator = "spinner" | "dot";

/** Isolated 1Hz elapsed-duration pill so live ticks never re-render ToolCard or its body Renderer. */
const ToolDurationPill = memo(function ToolDurationPill({
	startTime,
	endTime,
	isPartial,
	earlierMs,
}: {
	startTime: number | undefined;
	endTime: number | null | undefined;
	isPartial: boolean;
	earlierMs: number;
}) {
	const now = useNowTick(isPartial);
	const duration = (() => {
		if (startTime != null) {
			const end = isPartial ? now : endTime;
			if (end != null) {
				const totalMs = Math.max(0, end - startTime) + earlierMs;
				return totalMs > 0 ? formatDuration(totalMs) : durationBetween(startTime, end);
			}
		}
		return earlierMs > 0 ? formatDuration(earlierMs) : null;
	})();
	if (!duration) return null;
	return (
		<span
			className="omp-tool-duration shrink-0 rounded-md bg-[var(--omp-bg-tertiary)] px-1.5 py-0.5 font-mono text-omp-xxs tabular-nums text-[var(--omp-muted)]" // surface-ok: tiny duration pill
		>
			{duration}
		</span>
	);
});

/**
 * Chrome around every tool invocation: status rail, name, summary, duration,
 * expand/collapse. The body comes from the tool registry; the tool_result
 * arrives via the tools store keyed by toolCallId.
 */
export const ToolCard = memo(function ToolCard({
	toolCallId,
	toolName,
	intent,
	args,
	runningIndicator = "spinner",
}: ToolCardProps) {
	const t = useT();
	const entry = useToolsStore(s => s.activeTools.get(toolCallId));
	const waitRun = useWaitRun(toolName === "wait" ? toolCallId : undefined);
	const expandAll = useUiStore(s => s.toolsExpandAll);
	// `ask` cards carry the user's own selections and custom answers; folded `wait`
	// cards holding absorbed async-notify output also default open so job lines stay visible.
	const hasWaitReports = Boolean(waitRun && waitRun.reports.length > 0);
	const [expanded, setExpanded] = useState(() => toolName === "ask" || hasWaitReports || expandAll.expanded);

	useEffect(() => {
		if (hasWaitReports) setExpanded(true);
	}, [hasWaitReports]);

	// ⌃O expand/collapse-all: every card snaps to the latest shared target.
	useEffect(() => {
		if (expandAll.seq > 0) setExpanded(expandAll.expanded);
	}, [expandAll]);

	const entryStatus = entry?.status ?? "running";
	// "pending" (args still streaming) is a live sub-state: spinner, not a check.
	const status = entryStatus === "pending" ? "running" : entryStatus;
	const isError = Boolean(entry?.isError);
	const isPartial = status === "running";
	const isAborted = status === "aborted";
	const isWaitExpired =
		toolName === "wait" && !isPartial && !isError && !isAborted && resultDetails(entry?.result)?.expired === true;
	const earlierMs = waitRun?.earlierMs ?? 0;
	// While args stream in, `args` is still {} — surface the raw partial JSON
	// (truncated) so a long bash/edit call doesn't sit as an empty card until
	// message_end.
	const streamingSummary =
		entry?.status === "pending" && typeof entry.streamingArgs === "string"
			? maskStreamingToolArgs(toolName, entry.streamingArgs)
			: undefined;
	const safeArgs = args != null && typeof args === "object" && !Array.isArray(args) ? args : {};
	const entryArgs =
		entry?.args != null && typeof entry.args === "object" && !Array.isArray(entry.args) ? entry.args : undefined;
	const Renderer = getToolRenderer(toolName);
	const summary = getToolSummary(toolName, entryArgs ?? safeArgs, entry?.result, entry?.intent ?? intent);

	const railColor =
		status === "error" || isError
			? "var(--omp-tool-rail-error)"
			: status === "aborted"
				? "var(--omp-warning)"
				: isWaitExpired
					? "var(--omp-border-muted)"
					: status === "done"
						? "var(--omp-tool-rail-done)"
						: "var(--omp-tool-rail-running)";

	const statusBg =
		status === "error" || isError
			? "var(--omp-tool-error-bg)"
			: status === "aborted"
				? "var(--omp-warning-dim)"
				: isWaitExpired
					? "transparent"
					: status === "done"
						? "var(--omp-tool-success-bg)"
						: "var(--omp-tool-pending-bg)";

	return (
		<div
			className={cx(
				"omp-tool-card relative my-2 overflow-hidden rounded-[10px] border border-[var(--omp-border-muted)] transition-[border-color,box-shadow,background-color] duration-200",
				status === "running" && "border-[var(--omp-border-accent)]/60",
			)}
			data-tool-status={status}
			data-tool-error={isError ? "true" : undefined}
			style={{
				background: statusBg,
				boxShadow: status === "running" ? "0 0 12px var(--omp-input-glow)" : "var(--omp-shadow-sm)",
			}}
		>
			{/* 2px status rail pinned to the card's left edge */}
			<span
				aria-hidden
				className="absolute inset-y-0 left-0 w-[2px] transition-colors duration-300"
				style={{ background: railColor }}
			/>
			<button
				type="button"
				aria-expanded={expanded}
				onClick={() => setExpanded(v => !v)}
				className="omp-tool-header flex w-full items-center gap-2 py-2 pl-3.5 pr-2.5 text-left transition-colors duration-150 hover:bg-[var(--omp-selected-bg)]/40"
			>
				{status === "running" && runningIndicator === "spinner" ? (
					<Loader2 size={12} className="omp-tool-status-icon shrink-0 animate-spin text-[var(--omp-accent)]" />
				) : status === "running" ? (
					<span aria-hidden className="omp-tool-status-icon flex h-3 w-3 shrink-0 items-center justify-center">
						<span className="h-1.5 w-1.5 rounded-full bg-[var(--omp-accent)]" />
					</span>
				) : status === "aborted" ? (
					<Ban size={12} className="omp-tool-status-icon shrink-0 text-[var(--omp-warning)]" />
				) : isError ? (
					<X size={12} className="omp-tool-status-icon shrink-0 text-[var(--omp-error)]" />
				) : isWaitExpired ? (
					<Clock3 size={12} className="omp-tool-status-icon shrink-0 text-[var(--omp-dim)]" />
				) : (
					<Check size={12} className="omp-tool-status-icon shrink-0 text-[var(--omp-success)]" />
				)}
				<span
					className={cx(
						"omp-tool-name shrink-0 font-mono text-omp-md font-semibold tracking-tight",
						isWaitExpired ? "line-through text-[var(--omp-dim)]" : "text-[var(--omp-text)]",
					)}
				>
					{toolName || t("tools.generic.unnamed")}
				</span>
				{isWaitExpired && (
					<span className="shrink-0 rounded bg-[var(--omp-selected-bg)] px-1.5 py-0.5 font-mono text-omp-xxs text-[var(--omp-dim)]">
						{t("tools.coordination.expired")}
					</span>
				)}
				{waitRun && waitRun.waits > 1 && (
					<span className="shrink-0 rounded bg-[var(--omp-selected-bg)] px-1.5 py-0.5 font-mono text-omp-xxs tabular-nums text-[var(--omp-muted)]">
						{t("tools.coordination.waitCount", { count: waitRun.waits })}
					</span>
				)}
				{/* Outside the icon, which the transcript's quiet style hides. */}
				{(status === "aborted" || isError) && (
					<span className="sr-only">
						{t(status === "aborted" ? "tools.status.interrupted" : "tools.status.failed")}
					</span>
				)}
				{summary && (
					<span
						title={summary}
						className="omp-tool-summary min-w-0 flex-1 truncate font-mono text-omp-sm text-[var(--omp-tool-output)]"
					>
						{summary}
					</span>
				)}
				{!summary && streamingSummary && (
					<span className="omp-tool-summary min-w-0 flex-1 truncate font-mono text-omp-sm opacity-60 text-[var(--omp-tool-output)]">
						{streamingSummary}…
					</span>
				)}
				{!summary && !streamingSummary && <span className="flex-1" />}
				{(entry != null || earlierMs > 0) && (
					<ToolDurationPill
						startTime={entry?.startTime}
						endTime={entry?.endTime}
						isPartial={isPartial}
						earlierMs={earlierMs}
					/>
				)}
				<ChevronRight
					size={13}
					className={cx(
						"omp-tool-chevron omp-disclosure-chevron shrink-0 text-[var(--omp-dim)]",
						expanded && "rotate-90",
					)}
				/>
			</button>
			<Collapse open={expanded}>
				<div className="omp-tool-body border-t border-[var(--omp-border-muted)]/70 px-3.5 py-2.5">
					{isAborted && (
						<div className="mb-1.5 flex items-center gap-1.5 font-mono text-omp-sm text-[var(--omp-warning)]">
							<Ban size={11} className="shrink-0" />
							{t("tools.status.interrupted")}
						</div>
					)}
					{/* A specialized renderer would claim "no matches" for a call that never
					 * returned, so an output-less abort shows only what was asked for. */}
					{isAborted && entry?.result == null && entry?.partialResult == null ? (
						<GenericRenderer
							args={toolName === "terminal" ? maskTerminalArgs(safeArgs) : safeArgs}
							result={null}
							interrupted
						/>
					) : (
						<Renderer
							toolCallId={toolCallId}
							args={safeArgs}
							result={entry?.result}
							isError={isError}
							isPartial={isPartial}
							partialResult={entry?.partialResult}
							interrupted={isAborted}
						/>
					)}
					<CollapseButton label={t("tools.collapseOutput")} onClick={() => setExpanded(false)} />
				</div>
			</Collapse>
		</div>
	);
});
