/**
 * Models: usage bar chart, performance series, and per-model table.
 */

import { useEffect, useMemo } from "react";
import { Bar, Line } from "react-chartjs-2";
import { baseChartOptions, bucketLabels, formatMs, formatUsd, getChartColors, useThemeRevision } from "../../lib/chart";
import "../../lib/chart";
import type { BotUsageRunRecord } from "../../../shared/bot-protocol";
import { mergeModelsData, type StatsSourceScope } from "../../../shared/bot-stats-merge";
import type { ModelRow, ModelsData } from "../../../shared/stats-types";
import { useStats } from "../../hooks/use-stats";
import { formatPercent } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { StatsRange } from "./StatsDashboard";
import {
	ChartBox,
	RouteFrame,
	SectionTitle,
	type StatColumn,
	StatTable,
	safeCompact,
	safeFinite,
	safeTps,
} from "./shared";

const tokenCountFormatter = new Intl.NumberFormat("en-US");

function formatTokenCount(value: number): string {
	return Number.isFinite(value) ? tokenCountFormatter.format(value) : "—";
}

function modelSeriesLabel(row: ModelRow, rows: readonly ModelRow[]): string {
	const duplicate = rows.some(other => other !== row && other.model === row.model);
	return duplicate ? `${row.model} (${row.provider})` : row.model;
}

const EMPTY_BOT_RUNS: readonly BotUsageRunRecord[] = [];

export function ModelsRoute({
	range,
	refreshKey,
	scope = "all",
	botRuns = EMPTY_BOT_RUNS,
	botLoading = false,
	remoteReachable = true,
	hasRemoteConfigured = false,
	onRefetchBots,
}: {
	range: StatsRange;
	refreshKey: number;
	scope?: StatsSourceScope;
	botRuns?: readonly BotUsageRunRecord[];
	botLoading?: boolean;
	remoteReachable?: boolean;
	hasRemoteConfigured?: boolean;
	onRefetchBots?: () => void;
}) {
	const t = useT();
	const themeRevision = useThemeRevision();
	const params = useMemo(() => ({ range }), [range]);
	const { data, isLoading, error, refetch } = useStats<ModelsData>("/api/stats/model-dashboard", params);

	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);

	const botOnly = scope === "local-bots" || scope === "remote-bots";
	const stats = useMemo(() => mergeModelsData(data, botRuns, range, scope), [botRuns, data, range, scope]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const colors = useMemo(() => getChartColors(), [themeRevision]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const lineOptions = useMemo(() => baseChartOptions(), [themeRevision]);
	const barOptions = useMemo(
		() => ({
			...lineOptions,
			plugins: { ...lineOptions.plugins, legend: { display: false } },
		}),
		[lineOptions],
	);

	const columns: StatColumn<ModelRow>[] = useMemo(
		() => [
			{
				key: "model",
				label: t("stats.col.model"),
				render: row => (
					<span>
						<span className="block font-mono font-medium text-(--omp-text)">{row.model}</span>
						<span className="block text-omp-xs text-(--omp-dim)">{row.provider}</span>
					</span>
				),
			},
			{
				key: "requests",
				label: t("stats.col.requests"),
				align: "right",
				render: row => safeCompact(row.totalRequests),
			},
			{
				key: "errors",
				label: t("stats.col.errors"),
				align: "right",
				render: row => (
					<span
						className={Number.isFinite(row.errorRate) && row.errorRate > 0.05 ? "text-(--omp-error)" : undefined}
					>
						{formatPercent(row.errorRate * 100, 1)}
					</span>
				),
			},
			{
				key: "inputTokens",
				label: t("stats.col.inputTokens"),
				align: "right",
				render: row => formatTokenCount(row.totalInputTokens),
			},
			{
				key: "outputTokens",
				label: t("stats.col.outputTokens"),
				align: "right",
				render: row => formatTokenCount(row.totalOutputTokens),
			},
			{
				key: "cacheReadTokens",
				label: t("stats.col.cacheReadTokens"),
				align: "right",
				render: row => formatTokenCount(row.totalCacheReadTokens),
			},
			{
				key: "cacheWriteTokens",
				label: t("stats.col.cacheWriteTokens"),
				align: "right",
				render: row => formatTokenCount(row.totalCacheWriteTokens),
			},
			{
				key: "cacheRate",
				label: t("stats.col.cacheHitRate"),
				align: "right",
				render: row => (
					<span title={t("stats.models.cacheHitFormula")}>{formatPercent(row.cacheRate * 100, 2)}</span>
				),
			},
			{ key: "cost", label: t("stats.col.cost"), align: "right", render: row => formatUsd(row.totalCost) },
			{ key: "ttft", label: t("stats.col.ttft"), align: "right", render: row => formatMs(row.avgTtft) },
			{
				key: "speed",
				label: t("stats.col.tps"),
				align: "right",
				render: row => safeTps(row.avgTokensPerSecond),
			},
		],
		[t],
	);

	const byModel = useMemo(
		() => [...(stats?.byModel ?? [])].sort((a, b) => safeFinite(b.totalRequests) - safeFinite(a.totalRequests)),
		[stats],
	);
	const usageChart = useMemo(() => {
		const top = byModel.slice(0, 10);
		return {
			labels: top.map(row => modelSeriesLabel(row, top)),
			datasets: [
				{
					label: t("stats.col.requests"),
					data: top.map(row => safeFinite(row.totalRequests)),
					backgroundColor: top.map((_, index) => `${colors[index % colors.length]}99`),
					borderColor: top.map((_, index) => colors[index % colors.length]),
					borderWidth: 1,
				},
			],
		};
	}, [byModel, colors, t]);

	const perfChart = useMemo(() => {
		const points = stats?.modelPerformanceSeries ?? [];
		const topRows = byModel.slice(0, 5);
		const timestamps = [...new Set(points.map(point => point.timestamp))]
			.filter(Number.isFinite)
			.sort((a, b) => a - b);
		return {
			labels: bucketLabels(timestamps),
			datasets: topRows.map((row, index) => ({
				label: modelSeriesLabel(row, topRows),
				data: timestamps.map(ts => {
					const point = points.find(
						p => p.timestamp === ts && p.model === row.model && p.provider === row.provider,
					);
					const tps = point?.avgTokensPerSecond;
					return typeof tps === "number" && Number.isFinite(tps) ? tps : null;
				}),
				borderColor: colors[index % colors.length],
				backgroundColor: "transparent",
				tension: 0.3,
				pointRadius: 0,
				borderWidth: 1.5,
				spanGaps: true,
			})),
		};
	}, [byModel, colors, stats]);

	const hasMatchingRows = byModel.length > 0;
	const showThroughputChart = !botOnly || (stats?.modelPerformanceSeries.length ?? 0) > 0;
	const routeError = botOnly
		? scope === "remote-bots" && !botLoading && hasRemoteConfigured && !remoteReachable && !hasMatchingRows
			? t("stats.remoteUnreachable")
			: null
		: error;
	const routeLoading = botOnly
		? botLoading && botRuns.length === 0
		: isLoading && data === null && (botLoading || botRuns.length === 0);
	const handleRetry = () => {
		if (botOnly) {
			if (onRefetchBots) onRefetchBots();
			else refetch();
			return;
		}
		refetch();
		if (scope === "all") onRefetchBots?.();
	};

	return (
		<RouteFrame
			hasData={botOnly ? hasMatchingRows : stats !== null}
			empty={!hasMatchingRows}
			error={routeError}
			loading={routeLoading}
			onRetry={handleRetry}
		>
			<div className={showThroughputChart ? "grid gap-3 xl:grid-cols-2" : "grid gap-3"}>
				<div>
					<SectionTitle>{t("stats.models.requestsByModel")}</SectionTitle>
					<ChartBox height={230}>
						<Bar data={usageChart} options={barOptions} />
					</ChartBox>
				</div>
				{showThroughputChart && (
					<div>
						<SectionTitle>{t("stats.models.throughput")}</SectionTitle>
						<ChartBox height={230}>
							<Line data={perfChart} options={lineOptions} />
						</ChartBox>
					</div>
				)}
			</div>
			<SectionTitle>{t("stats.models.allModels")}</SectionTitle>
			<StatTable columns={columns} keyFor={row => `${row.provider}/${row.model}`} rows={byModel} />
		</RouteFrame>
	);
}
