/**
 * Overview: headline metric cards + requests/errors time series + per-agent
 * type breakdown.
 */

import { useEffect, useMemo } from "react";
import { Line } from "react-chartjs-2";
import { baseChartOptions, bucketLabels, chartTheme, formatMs, formatUsd, useThemeRevision } from "../../lib/chart";
import "../../lib/chart";
import type { AgentTypeRow, OverviewData } from "../../../shared/stats-types";
import { useStats } from "../../hooks/use-stats";
import { formatPercent } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { StatsRange } from "./StatsDashboard";
import {
	ChartBox,
	MetricCard,
	RouteFrame,
	SectionTitle,
	type StatColumn,
	StatTable,
	safeCompact,
	safeFinite,
	safeTps,
} from "./shared";

export function OverviewRoute({ range, refreshKey }: { range: StatsRange; refreshKey: number }) {
	const t = useT();
	const themeRevision = useThemeRevision();
	const params = useMemo(() => ({ range }), [range]);
	const { data, isLoading, error, refetch } = useStats<OverviewData>("/api/stats/overview", params);

	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);

	const stats = data;
	const overall = stats?.overall;
	const series = stats?.timeSeries ?? [];
	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const theme = useMemo(() => chartTheme(), [themeRevision]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const chartOptions = useMemo(() => baseChartOptions(), [themeRevision]);

	const agentColumns: StatColumn<AgentTypeRow>[] = useMemo(
		() => [
			{
				key: "type",
				label: t("stats.overview.col.agentType"),
				render: row => <span className="font-medium text-(--omp-text)">{row.agentType}</span>,
			},
			{
				key: "requests",
				label: t("stats.col.requests"),
				align: "right",
				render: row => safeCompact(row.totalRequests),
			},
			{
				key: "tokens",
				label: t("stats.col.tokens"),
				align: "right",
				render: row =>
					safeCompact(
						safeFinite(row.totalInputTokens) +
							safeFinite(row.totalOutputTokens) +
							safeFinite(row.totalCacheReadTokens) +
							safeFinite(row.totalCacheWriteTokens),
					),
			},
			{ key: "cost", label: t("stats.col.cost"), align: "right", render: row => formatUsd(row.totalCost) },
		],
		[t],
	);

	return (
		<RouteFrame
			hasData={data !== null}
			empty={!overall || overall.totalRequests === 0}
			error={error}
			loading={isLoading}
			onRetry={refetch}
		>
			{overall && (
				<>
					<div className="grid grid-cols-2 gap-2.5 md:grid-cols-3 xl:grid-cols-6">
						<MetricCard
							label={t("stats.col.requests")}
							sub={t("stats.overview.failedSub", { count: safeFinite(overall.failedRequests) })}
							tone="accent"
							value={safeCompact(overall.totalRequests)}
						/>
						<MetricCard
							label={t("stats.col.tokens")}
							sub={t("stats.overview.outputSub", { count: safeCompact(overall.totalOutputTokens) })}
							value={safeCompact(
								safeFinite(overall.totalInputTokens) +
									safeFinite(overall.totalOutputTokens) +
									safeFinite(overall.totalCacheReadTokens) +
									safeFinite(overall.totalCacheWriteTokens),
							)}
						/>
						<MetricCard label={t("stats.col.cost")} value={formatUsd(overall.totalCost)} />
						<MetricCard
							label={t("stats.overview.errorRate")}
							tone={Number.isFinite(overall.errorRate) && overall.errorRate > 0.05 ? "error" : "success"}
							value={formatPercent(overall.errorRate * 100, 1)}
						/>
						<MetricCard label={t("stats.overview.cacheHit")} value={formatPercent(overall.cacheRate * 100, 0)} />
						<MetricCard
							label={t("stats.overview.speed")}
							sub={t("stats.overview.ttftSub", { time: formatMs(overall.avgTtft) })}
							value={safeTps(overall.avgTokensPerSecond, " tok/s")}
						/>
					</div>

					<SectionTitle>{t("stats.overview.activity")}</SectionTitle>
					<ChartBox height={240}>
						<Line
							data={{
								labels: bucketLabels(series.map(point => point.timestamp)),
								datasets: [
									{
										label: t("stats.col.requests"),
										data: series.map(point => safeFinite(point.requests)),
										borderColor: theme.accent,
										backgroundColor: `${theme.accent}22`,
										fill: true,
										tension: 0.3,
										pointRadius: 0,
										borderWidth: 1.5,
									},
									{
										label: t("stats.col.errors"),
										data: series.map(point => safeFinite(point.errors)),
										borderColor: theme.error,
										backgroundColor: "transparent",
										tension: 0.3,
										pointRadius: 0,
										borderWidth: 1.5,
									},
								],
							}}
							options={chartOptions}
						/>
					</ChartBox>

					<SectionTitle>{t("stats.overview.byAgentType")}</SectionTitle>
					<StatTable columns={agentColumns} keyFor={row => row.agentType} rows={stats?.byAgentType ?? []} />
				</>
			)}
		</RouteFrame>
	);
}
