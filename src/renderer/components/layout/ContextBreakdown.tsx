import type { CSSProperties } from "react";
import type { CompactionBoundaries } from "../../../shared/rpc-types";
import {
	CONTEXT_SEGMENT_LABEL_KEYS,
	type ContextSegment,
	type ContextSegmentKey,
	type ContextUsageView,
} from "../../lib/context-usage";
import { cx, formatTokens } from "../../lib/format";
import { useT } from "../../lib/i18n";

const DEFAULT_SEGMENT_STYLE: CSSProperties = { backgroundColor: "var(--omp-dim)" };

const SEGMENT_STYLE: Record<ContextSegmentKey, CSSProperties> = {
	// 10-category breakdown palette (all theme tokens, zero raw hex/rgb)
	"system-prompt": { backgroundColor: "var(--omp-syntax-function)" },
	"instruction-files": { backgroundColor: "color-mix(in srgb, var(--omp-success) 50%, var(--omp-syntax-function))" },
	skills: { backgroundColor: "var(--omp-success)" },
	"built-in-tools": { backgroundColor: "var(--omp-warning)" },
	"custom-tools": { backgroundColor: "color-mix(in srgb, var(--omp-warning) 60%, var(--omp-error))" },
	"user-messages": { backgroundColor: "var(--omp-accent)" },
	"assistant-messages": { backgroundColor: "var(--omp-info)" },
	"assistant-thinking": {
		backgroundColor: "color-mix(in srgb, var(--omp-syntax-function) 55%, var(--omp-accent))",
	},
	"tool-calls": { backgroundColor: "var(--omp-syntax-type)" },
	"tool-output": { backgroundColor: "color-mix(in srgb, var(--omp-error) 65%, var(--omp-warning))" },
	buffer: { backgroundColor: "var(--omp-dim)", opacity: 0.5 },
	// Legacy `get_context_report` categories
	messages: { backgroundColor: "var(--omp-accent)" },
	systemTools: { backgroundColor: "var(--omp-warning)" },
	systemPrompt: { backgroundColor: "var(--omp-syntax-function)" },
	// No single theme token stays apart from both amber tools and purple prompt
	// in every theme; this pink does.
	systemContext: { backgroundColor: "color-mix(in srgb, var(--omp-error) 60%, var(--omp-syntax-function))" },
	// Between the prompt's purple and the skills' green, so the three read as related but apart.
	instructionFiles: { backgroundColor: "color-mix(in srgb, var(--omp-success) 50%, var(--omp-syntax-function))" },
	autocompact: { backgroundColor: "var(--omp-dim)", opacity: 0.5 },
	free: { backgroundColor: "var(--omp-progress-bg)", boxShadow: "inset 0 0 0 1px var(--omp-border-strong)" },
};

/** One decimal like the TUI's grid legend; a sliver still reads as present. */
function formatShare(tokens: number, window: number): string {
	const percent = (tokens / window) * 100;
	return percent > 0 && percent < 0.1 ? "<0.1%" : `${percent.toFixed(1)}%`;
}

function clampBoundaryPercent(value: number | null | undefined): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100) return null;
	return value;
}

export interface ContextBreakdownProps {
	view: ContextUsageView;
	/** Empty while the report loads: the bar then shows the bare reading. */
	segments: ContextSegment[];
	/** Authoritative Core compaction/speculation boundaries; null hides markers. */
	boundaries?: CompactionBoundaries | null;
	/** Prefix token counts with `~` where the host estimates rather than measures. */
	approximate?: boolean;
	barHeight?: number;
	className?: string;
}

/**
 * The context window as one stacked bar and a legend of what fills it: each
 * category's swatch, tokens and share of the window. Without a known window
 * there is nothing to divide by, so the bar and every percentage drop out and
 * the legend lists bare token counts.
 */
export function ContextBreakdown({
	view,
	segments,
	boundaries = null,
	approximate,
	barHeight = 6,
	className,
}: ContextBreakdownProps) {
	const t = useT();
	const { capacityKnown, contextWindow, percent, remainingTokens, usedTokens } = view;
	const tokens = (value: number) => (approximate && value > 0 ? `~${formatTokens(value)}` : formatTokens(value));
	const filled = segments.filter(segment => segment.key !== "free" && segment.tokens > 0);

	const thresholdPercent = capacityKnown ? clampBoundaryPercent(boundaries?.thresholdPercent) : null;
	const rawSpeculationPercent = capacityKnown ? clampBoundaryPercent(boundaries?.speculationPercent) : null;
	const speculationPercent =
		rawSpeculationPercent !== null && rawSpeculationPercent < 100 ? rawSpeculationPercent : null;

	const thresholdLabel =
		thresholdPercent !== null ? t("context.boundary.compactAt", { pct: String(Math.round(thresholdPercent)) }) : null;
	const speculationLabel =
		speculationPercent !== null
			? t("context.boundary.speculateAt", { pct: String(Math.round(speculationPercent)) })
			: null;

	return (
		<div className={cx("min-w-0", className)}>
			{capacityKnown && (
				<div className="relative">
					<div
						aria-label={t("contextUsage.progress", { percent: Math.round(percent) })}
						aria-valuemax={100}
						aria-valuemin={0}
						aria-valuenow={Math.round(percent)}
						aria-valuetext={`${formatTokens(usedTokens)} ${t("contextUsage.used")}, ${formatTokens(remainingTokens)} ${t("contextUsage.remaining")}`}
						className="flex overflow-hidden rounded-full bg-[var(--omp-progress-bg)]"
						role="progressbar"
						style={{ height: barHeight }}
					>
						{filled.length > 0 ? (
							filled.map(segment => (
								<span
									aria-hidden="true"
									className="h-full shrink-0"
									key={segment.key}
									style={{
										...(SEGMENT_STYLE[segment.key] ?? DEFAULT_SEGMENT_STYLE),
										width: `${Math.min(100, (segment.tokens / contextWindow) * 100)}%`,
									}}
								/>
							))
						) : (
							<span
								aria-hidden="true"
								className="h-full bg-[var(--omp-status-context)]"
								style={{ width: `${percent}%` }}
							/>
						)}
					</div>
					{speculationPercent !== null && speculationLabel && (
						<span
							aria-label={speculationLabel}
							className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-0.5 -translate-x-1/2 rounded-full bg-[var(--omp-info)] opacity-85"
							data-boundary="speculation"
							style={{ left: `${speculationPercent}%` }}
							title={speculationLabel}
						/>
					)}
					{thresholdPercent !== null && thresholdLabel && (
						<span
							aria-label={thresholdLabel}
							className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-0.5 -translate-x-1/2 rounded-full bg-[var(--omp-warning)]"
							data-boundary="threshold"
							style={{ left: `${thresholdPercent}%` }}
							title={thresholdLabel}
						/>
					)}
				</div>
			)}
			{(speculationLabel || thresholdLabel) && (
				<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-omp-xxs text-[var(--omp-dim)]">
					{speculationLabel && (
						<span className="inline-flex items-center gap-1" data-boundary-label="speculation">
							<span aria-hidden="true" className="h-2 w-0.5 shrink-0 rounded-full bg-[var(--omp-info)]" />
							{speculationLabel}
						</span>
					)}
					{thresholdLabel && (
						<span className="inline-flex items-center gap-1" data-boundary-label="threshold">
							<span aria-hidden="true" className="h-2 w-0.5 shrink-0 rounded-full bg-[var(--omp-warning)]" />
							{thresholdLabel}
						</span>
					)}
				</div>
			)}
			{segments.length > 0 && (
				<ul className={cx("space-y-2", capacityKnown && "mt-3")}>
					{segments.map(segment => {
						const labelKey = CONTEXT_SEGMENT_LABEL_KEYS[segment.key];
						const label = labelKey ? t(labelKey) : (segment.fallbackLabel ?? segment.key);
						const isMuted =
							segment.key === "autocompact" ||
							segment.key === "buffer" ||
							segment.key === "free" ||
							segment.tokens === 0;
						return (
							<li className="flex items-center gap-2.5 text-omp-md" key={segment.key}>
								<span
									aria-hidden="true"
									className="size-2.5 shrink-0 rounded-[3px]"
									style={SEGMENT_STYLE[segment.key] ?? DEFAULT_SEGMENT_STYLE}
								/>
								<span
									className={cx(
										"min-w-0 flex-1 truncate",
										isMuted ? "text-[var(--omp-dim)]" : "text-[var(--omp-muted)]",
									)}
								>
									{label}
								</span>
								<span
									className={cx(
										"shrink-0 font-mono tabular-nums",
										segment.tokens === 0 ? "text-[var(--omp-dim)]" : "text-[var(--omp-text)]",
									)}
								>
									{tokens(segment.tokens)}
								</span>
								{capacityKnown && (
									<span className="w-12 shrink-0 text-end font-mono tabular-nums text-[var(--omp-dim)]">
										{formatShare(segment.tokens, contextWindow)}
									</span>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
