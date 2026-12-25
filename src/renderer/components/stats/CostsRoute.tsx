/**
 * Costs: stacked daily cost line chart by provider + total card.
 */

import { useEffect, useMemo } from "react";
import { Line } from "react-chartjs-2";
import { baseChartOptions, bucketLabels, formatUsd, getChartColors, useThemeRevision } from "../../lib/chart";
import "../../lib/chart";
import type { CostsData } from "../../../shared/stats-types";
import { useStats } from "../../hooks/use-stats";
import { useT } from "../../lib/i18n";
import type { StatsRange } from "./StatsDashboard";
import { ChartBox, MetricCard, RouteFrame, SectionTitle, safeFinite } from "./shared";

export function CostsRoute({ range, refreshKey }: { range: StatsRange; refreshKey: number }) {
	const t = useT();
	const themeRevision = useThemeRevision();
	const params = useMemo(() => ({ range }), [range]);
	const { data, isLoading, error, refetch } = useStats<CostsData>("/api/stats/costs", params);

	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);

	const stats = data;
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

	return (
		<RouteFrame
			hasData={data !== null}
			empty={series.length === 0}
			error={error}
			loading={isLoading}
			onRetry={refetch}
		>
			<div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
				<MetricCard label={t("stats.costs.totalCost")} tone="accent" value={formatUsd(total)} />
				<MetricCard label={t("stats.col.requests")} value={new Intl.NumberFormat().format(totalRequests)} />
				<MetricCard label={t("stats.costs.outputCost")} value={formatUsd(totalOutputCost)} />
				<MetricCard label={t("stats.costs.cacheCost")} value={formatUsd(totalCacheCost)} />
			</div>
			<SectionTitle>{t("stats.costs.dailyByProvider")}</SectionTitle>
			<ChartBox height={280}>
				<Line data={chart} options={options} />
			</ChartBox>
		</RouteFrame>
	);
}
