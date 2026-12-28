/**
 * Costs: stacked daily cost line chart by provider + total card.
 */

import { useEffect, useMemo } from "react";
import { Line } from "react-chartjs-2";
import { baseChartOptions, bucketLabels, formatUsd, getChartColors, useThemeRevision } from "../../lib/chart";
import "../../lib/chart";
import type { BotUsageRunRecord } from "../../../shared/bot-protocol";
import { mergeCostsData, type StatsSourceScope } from "../../../shared/bot-stats-merge";
import type { CostsData } from "../../../shared/stats-types";
import { useStats } from "../../hooks/use-stats";
import { useT } from "../../lib/i18n";
import type { StatsRange } from "./StatsDashboard";
import { ChartBox, MetricCard, RouteFrame, SectionTitle, safeFinite } from "./shared";

const EMPTY_BOT_RUNS: readonly BotUsageRunRecord[] = [];

export function CostsRoute({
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
	const { data, isLoading, error, refetch } = useStats<CostsData>("/api/stats/costs", params);

	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);

	const botOnly = scope === "local-bots" || scope === "remote-bots";
	const stats = useMemo(() => mergeCostsData(data, botRuns, range, scope), [botRuns, data, range, scope]);
	const series = stats?.costSeries ?? [];
	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const colors = useMemo(() => getChartColors(), [themeRevision]);
	const { total, totalRequests, totalOutputCost, totalCacheCost, chart } = useMemo(() => {
		const sum = series.reduce((acc, point) => acc + safeFinite(point.cost), 0);
		const requests = series.reduce((acc, point) => acc + safeFinite(point.requests), 0);
		const outputCost = series.reduce((acc, point) => acc + safeFinite(point.costOutput), 0);
		const cacheCost = series.reduce(
			(acc, point) => acc + safeFinite(point.costCacheRead) + safeFinite(point.costCacheWrite),
			0,
		);
		const providers = [...new Set(series.map(point => point.provider))].sort();
		const timestamps = [...new Set(series.map(point => point.timestamp))]
			.filter(Number.isFinite)
			.sort((a, b) => a - b);
		return {
			total: sum,
			totalRequests: requests,
			totalOutputCost: outputCost,
			totalCacheCost: cacheCost,
			chart: {
				labels: bucketLabels(timestamps),
				datasets: providers.map((provider, index) => ({
					label: provider,
					data: timestamps.map(ts =>
						series
							.filter(point => point.timestamp === ts && point.provider === provider)
							.reduce((acc, point) => acc + safeFinite(point.cost), 0),
					),
					borderColor: colors[index % colors.length],
					backgroundColor: `${colors[index % colors.length]}26`,
					fill: true,
					stacked: true,
					tension: 0.3,
					pointRadius: 0,
					borderWidth: 1.5,
				})),
			},
		};
	}, [colors, series]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const options = useMemo(() => {
		const base = baseChartOptions();
		return {
			...base,
			scales: {
				x: { ...base.scales.x, stacked: true },
				y: {
					...base.scales.y,
					stacked: true,
					ticks: { ...base.scales.y.ticks, callback: (value: number | string) => formatUsd(Number(value)) },
				},
			},
		};
	}, [themeRevision]);

	const hasMatchingRows = series.length > 0;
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
			<div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
				<MetricCard label={t("stats.costs.totalCost")} tone="accent" value={formatUsd(total)} />
				<MetricCard label={t("stats.col.requests")} value={new Intl.NumberFormat().format(totalRequests)} />
				<MetricCard label={t("stats.costs.outputCost")} value={botOnly ? "—" : formatUsd(totalOutputCost)} />
				<MetricCard label={t("stats.costs.cacheCost")} value={botOnly ? "—" : formatUsd(totalCacheCost)} />
			</div>
			<SectionTitle>{t("stats.costs.dailyByProvider")}</SectionTitle>
			<ChartBox height={280}>
				<Line data={chart} options={options} />
			</ChartBox>
		</RouteFrame>
	);
}
