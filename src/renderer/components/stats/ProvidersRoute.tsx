/**
 * Providers: token-share pie chart, hourly burn histogram, and per-provider
 * aggregate table with usage-window insights.
 */

import { useCallback, useEffect, useMemo } from "react";
import { Bar, Pie } from "react-chartjs-2";
import { baseChartOptions, formatUsd, getChartColors, useThemeRevision } from "../../lib/chart";
import "../../lib/chart";
import type { BotUsageRunRecord } from "../../../shared/bot-protocol";
import { mergeProvidersData, type StatsSourceScope } from "../../../shared/bot-stats-merge";
import type { ProviderRow, ProvidersData, ProviderWindowsData, WindowInsight } from "../../../shared/stats-types";
import { useStats } from "../../hooks/use-stats";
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

const EMPTY_BOT_RUNS: readonly BotUsageRunRecord[] = [];

export function ProvidersRoute({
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
	const { data, isLoading, error, refetch } = useStats<ProvidersData>("/api/stats/providers", params);
	const windows = useStats<ProviderWindowsData>("/api/stats/provider-windows", params);
	const refetchWindows = windows.refetch;
	const refetchAll = useCallback(() => {
		refetch();
		refetchWindows();
	}, [refetch, refetchWindows]);

	useEffect(() => {
		if (refreshKey > 0) refetchAll();
	}, [refreshKey, refetchAll]);

	const botOnly = scope === "local-bots" || scope === "remote-bots";
	const stats = useMemo(() => mergeProvidersData(data, botRuns, range, scope), [botRuns, data, range, scope]);
	const windowInsights = botOnly ? [] : (windows.data?.windowInsights ?? []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const colors = useMemo(() => getChartColors(), [themeRevision]);

	const columns: StatColumn<ProviderRow>[] = useMemo(
		() => [
			{
				key: "provider",
				label: t("stats.col.provider"),
				render: row => <span className="font-medium text-(--omp-text)">{row.provider}</span>,
			},
			{
				key: "requests",
				label: t("stats.col.requests"),
				align: "right",
				render: row => safeCompact(row.totalRequests),
			},
			{ key: "models", label: t("stats.models"), align: "right", render: row => row.models },
			{ key: "tokens", label: t("stats.col.tokens"), align: "right", render: row => safeCompact(row.totalTokens) },
			{ key: "cost", label: t("stats.col.cost"), align: "right", render: row => formatUsd(row.totalCost) },
			{
				key: "speed",
				label: t("stats.col.tps"),
				align: "right",
				render: row => safeTps(row.avgTokensPerSecond),
			},
		],
		[t],
	);

	const insightColumns: StatColumn<WindowInsight>[] = useMemo(
		() => [
			{
				key: "provider",
				label: t("stats.col.provider"),
				render: row => <span className="font-medium text-(--omp-text)">{row.provider}</span>,
			},
			{ key: "window", label: t("stats.providers.col.window"), render: row => row.windowLabel },
			{ key: "accounts", label: t("stats.providers.col.accounts"), align: "right", render: row => row.accounts },
			{ key: "cycles", label: t("stats.providers.col.resets"), align: "right", render: row => row.cycles },
			{
				key: "consumed",
				label: t("stats.providers.col.consumed"),
				align: "right",
				render: row => (Number.isFinite(row.fractionConsumed) ? `${row.fractionConsumed.toFixed(2)}×` : "—"),
			},
			{
				key: "perWindow",
				label: t("stats.providers.col.perWindow"),
				align: "right",
				render: row => (row.estTokensPerWindow !== null ? safeCompact(row.estTokensPerWindow) : "—"),
			},
			{ key: "ideal", label: t("stats.providers.col.ideal"), align: "right", render: row => row.idealAccounts },
			{
				key: "exhausted",
				label: t("stats.providers.col.exhausted"),
				align: "right",
				render: row =>
					row.exhaustedEvents > 0 ? <span className="text-(--omp-error)">{row.exhaustedEvents}</span> : "0",
			},
		],
		[t],
	);

	const providers = useMemo(
		() => [...(stats?.providers ?? [])].sort((a, b) => safeFinite(b.totalTokens) - safeFinite(a.totalTokens)),
		[stats],
	);
	const pie = useMemo(
		() => ({
			labels: providers.map(row => row.provider),
			datasets: [
				{
					data: providers.map(row => safeFinite(row.totalTokens)),
					backgroundColor: providers.map((_, index) => `${colors[index % colors.length]}cc`),
					borderColor: "transparent",
					hoverOffset: 6,
				},
			],
		}),
		[colors, providers],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const pieOptions = useMemo(() => {
		const base = baseChartOptions();
		return {
			maintainAspectRatio: false,
			responsive: true,
			plugins: {
				legend: { ...base.plugins.legend, position: "right" as const },
				tooltip: base.plugins.tooltip,
			},
		};
	}, [themeRevision]);

	const hourly = useMemo(() => {
		const hours = Array.from({ length: 24 }, (_, hour) => hour);
		const byProvider = new Map<string, number[]>();
		for (const point of stats?.hourly ?? []) {
			if (!Number.isInteger(point.hour) || point.hour < 0 || point.hour >= 24) continue;
			const tokens = safeFinite(point.totalTokens);
			const series = byProvider.get(point.provider) ?? Array.from({ length: 24 }, () => 0);
			series[point.hour] += tokens;
			byProvider.set(point.provider, series);
		}
		const top = [...byProvider.entries()]
			.sort(([, a], [, b]) => b.reduce((sum, value) => sum + value, 0) - a.reduce((sum, value) => sum + value, 0))
			.slice(0, 4);
		return {
			labels: hours.map(hour => `${hour}`),
			datasets: top.map(([provider, series], index) => ({
				label: provider,
				data: series,
				backgroundColor: `${colors[index % colors.length]}88`,
				borderColor: colors[index % colors.length],
				borderWidth: 1,
			})),
		};
	}, [colors, stats]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: themeRevision triggers re-reading root CSS vars on theme change
	const hourlyOptions = useMemo(() => {
		const base = baseChartOptions();
		return {
			...base,
			scales: {
				...base.scales,
				x: { ...base.scales.x, stacked: true },
				y: {
					...base.scales.y,
					stacked: true,
					ticks: { ...base.scales.y.ticks, callback: (value: number | string) => safeCompact(Number(value)) },
				},
			},
		};
	}, [themeRevision]);

	const hasMatchingRows = providers.length > 0;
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
			else refetchAll();
			return;
		}
		refetchAll();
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
			<div className="grid gap-3 xl:grid-cols-2">
				<div>
					<SectionTitle>{t("stats.providers.tokenShare")}</SectionTitle>
					<ChartBox height={230}>
						<Pie data={pie} options={pieOptions} />
					</ChartBox>
				</div>
				<div>
					<SectionTitle>{t("stats.providers.peakBurn")}</SectionTitle>
					<ChartBox height={230}>
						<Bar data={hourly} options={hourlyOptions} />
					</ChartBox>
				</div>
			</div>
			<SectionTitle>{t("stats.providers")}</SectionTitle>
			<StatTable columns={columns} keyFor={row => row.provider} rows={providers} />
			{windowInsights.length > 0 && (
				<>
					<SectionTitle>{t("stats.providers.windows")}</SectionTitle>
					<StatTable
						columns={insightColumns}
						keyFor={row => `${row.provider}/${row.windowKey}`}
						rows={windowInsights}
					/>
				</>
			)}
		</RouteFrame>
	);
}
