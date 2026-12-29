import { useEffect, useState } from "react";
import type { ContextCategoryBreakdown, RpcContextReportResult } from "../../../shared/rpc-types";
import { useAutoCompactAt } from "../../hooks/use-compaction-config";
import { fetchContextData } from "../../hooks/use-context-report";
import { boundaryThresholdTokens } from "../../lib/context-strategy";
import { contextCategorySegments, contextSegments, contextUsageView } from "../../lib/context-usage";
import { describeError } from "../../lib/errors";
import { formatTokens } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";
import { Modal, Spinner } from "../common";
import { ContextBreakdown } from "../layout/ContextBreakdown";

/**
 * Native /context: one stacked bar over the 10-category breakdown returned by
 * get_context_breakdown (gracefully falling back to get_context_report on
 * unknown windows or pre-19.8.16 sidecars), with a legend of each category's
 * tokens and share plus authoritative compaction/speculation boundaries.
 */
export function ContextReportDialog() {
	const t = useT();
	const open = useUiStore(state => state.contextReportOpen);
	const close = useUiStore(state => state.closeContextReport);
	return (
		<Modal dockable onClose={close} open={open} size="md" title={t("contextReport.title")}>
			<ContextReportBody />
		</Modal>
	);
}

/** Mounted only while the dialog is open, so the report and settings are read on demand. */
function ContextReportBody() {
	const tabRpc = useTabRpc();
	const t = useT();
	const compactionBoundaries = useSessionStore(state => state.compactionBoundaries);
	const activeModel = useModelStore(state => state.model);
	const [breakdown, setBreakdown] = useState<ContextCategoryBreakdown | null>(null);
	const [report, setReport] = useState<RpcContextReportResult | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const legacyBreakdown = report?.breakdown;
	const view = contextUsageView(report, breakdown ?? legacyBreakdown);
	const autoCompactAt = useAutoCompactAt(view.contextWindow);
	const effectiveAutoCompactAt = boundaryThresholdTokens(compactionBoundaries, view.contextWindow) ?? autoCompactAt;

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		setBreakdown(null);
		setReport(null);
		void fetchContextData(tabRpc)
			.then(result => {
				if (cancelled) return;
				if (result.error === null) {
					setError(null);
					setBreakdown(result.breakdown);
					setReport(result.report);
				} else {
					setError(result.error);
				}
			})
			.catch(cause => {
				if (!cancelled) setError(describeError(cause));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [tabRpc]);

	if (loading) {
		return (
			<div className="flex items-center justify-center gap-2 py-8 text-omp-md text-(--omp-dim)">
				<Spinner size="sm" /> {t("contextReport.loading")}
			</div>
		);
	}
	if (error) {
		return (
			<div className="py-4 text-omp-md text-(--omp-error)">
				{t("contextReport.error")}: {error}
			</div>
		);
	}
	if (!breakdown && !report) {
		return <div className="py-4 text-omp-md text-(--omp-dim)">{t("contextReport.unavailable")}</div>;
	}

	const { capacityKnown, contextWindow, usedTokens } = view;
	const hasBreakdown = breakdown !== null || legacyBreakdown !== undefined;
	const segments = breakdown
		? contextCategorySegments(breakdown, { compact: false })
		: legacyBreakdown
			? contextSegments(legacyBreakdown, view, effectiveAutoCompactAt)
			: [];
	const modelLabel = report?.model || activeModel?.name || activeModel?.id || t("contextReport.noModel");

	return (
		<div className="space-y-4">
			<div className="flex items-baseline justify-between gap-3">
				<div className="min-w-0 truncate text-omp-md font-medium text-(--omp-text)">{modelLabel}</div>
				<div className="shrink-0 text-omp-xs tabular-nums text-(--omp-dim)">
					{hasBreakdown
						? capacityKnown
							? t("contextReport.usedOf", {
									used: formatTokens(usedTokens),
									window: formatTokens(contextWindow),
									percent:
										Number.isFinite(usedTokens) && contextWindow > 0
											? Math.round((usedTokens / contextWindow) * 100)
											: 0,
								})
							: t("contextReport.usedWithoutWindow", { used: formatTokens(usedTokens) })
						: capacityKnown
							? formatTokens(contextWindow)
							: t("contextReport.windowUnknown")}
				</div>
			</div>
			{hasBreakdown ? (
				<>
					<ContextBreakdown barHeight={8} boundaries={compactionBoundaries} segments={segments} view={view} />
					{legacyBreakdown ? (
						<div className="text-omp-xs text-(--omp-dim)">
							{legacyBreakdown.anchored ? t("contextReport.anchored") : t("contextReport.estimated")}
						</div>
					) : null}
				</>
			) : null}
		</div>
	);
}
