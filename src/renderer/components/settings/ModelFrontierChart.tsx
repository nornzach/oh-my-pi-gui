import type { ChartData, ChartOptions, TooltipItem } from "chart.js";
import { useMemo } from "react";
import { Scatter } from "react-chartjs-2";
import { baseChartOptions, chartTheme, getChartColors, useThemeRevision } from "../../lib/chart";
import { useT } from "../../lib/i18n";
import { formatCost } from "./ModelCompare";
import { buildFrontierData, type FrontierPoint, type FrontierRowInput } from "./model-frontier";

interface ScatterDatum {
	x: number;
	y: number;
	point: FrontierPoint;
}

export interface ModelFrontierChartProps {
	rows: readonly FrontierRowInput[];
	onSelectRow: (rowKey: string) => void;
}

export function ModelFrontierChart({ rows, onSelectRow }: ModelFrontierChartProps) {
	const t = useT();
	const themeRevision = useThemeRevision();
	const theme = useMemo(() => {
		void themeRevision;
		return chartTheme();
	}, [themeRevision]);
	const chartColors = useMemo(() => {
		void themeRevision;
		return getChartColors();
	}, [themeRevision]);
	const { points, frontier, omittedCount } = useMemo(() => buildFrontierData(rows), [rows]);

	const providerList = useMemo(() => {
		const counts = new Map<string, number>();
		for (const p of points) counts.set(p.provider, (counts.get(p.provider) ?? 0) + 1);
		return [...counts.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([provider]) => provider);
	}, [points]);

	const chartData = useMemo<ChartData<"scatter", ScatterDatum[]>>(() => {
		const datasets: ChartData<"scatter", ScatterDatum[]>["datasets"] = [];

		if (frontier.length >= 2) {
			datasets.push({
				label: t("modelCompare.frontier.line"),
				data: frontier.map(point => ({ x: point.blendedPrice, y: point.intelligence, point })),
				showLine: true,
				fill: false,
				borderColor: theme.accent,
				borderDash: [5, 4],
				borderWidth: 1.5,
				pointRadius: 0,
				pointHoverRadius: 0,
				order: 2,
			});
		}

		// Group plotted points by top 6 providers + "Other" (always last in legend).
		const topProviders = providerList.slice(0, 6);
		const topProviderSet = new Set(topProviders);
		const buckets = new Map<string, { label: string; items: FrontierPoint[]; color: string }>();
		for (let i = 0; i < topProviders.length; i++) {
			const provider = topProviders[i]!;
			const sample = points.find(p => p.provider === provider);
			if (!sample) continue;
			buckets.set(provider, {
				label: sample.providerName,
				items: [],
				color: chartColors[i % chartColors.length] ?? theme.accent,
			});
		}
		for (const point of points) {
			const bucketKey = topProviderSet.has(point.provider) ? point.provider : "__other__";
			let bucket = buckets.get(bucketKey);
			if (!bucket) {
				bucket = {
					label: t("modelCompare.frontier.other"),
					items: [],
					color: theme.muted,
				};
				buckets.set(bucketKey, bucket);
			}
			bucket.items.push(point);
		}

		for (const bucket of buckets.values()) {
			if (bucket.items.length === 0) continue;
			datasets.push({
				label: bucket.label,
				data: bucket.items.map(point => ({ x: point.blendedPrice, y: point.intelligence, point })),
				backgroundColor: bucket.items.map(point =>
					point.blocked ? `${bucket.color}28` : point.isCurrent ? theme.accent : `${bucket.color}cc`,
				),
				borderColor: bucket.items.map(point =>
					point.blocked
						? `${bucket.color}70`
						: point.isCurrent
							? theme.text
							: point.onFrontier
								? theme.text
								: bucket.color,
				),
				borderWidth: bucket.items.map(point => (point.isCurrent ? 2.5 : point.onFrontier ? 1.5 : 1)),
				pointRadius: bucket.items.map(point =>
					point.isCurrent ? 7 : point.hasRole ? 6 : point.onFrontier ? 5.5 : 4,
				),
				pointHoverRadius: 8,
				order: 1,
			});
		}
		return { datasets };
	}, [chartColors, frontier, points, providerList, t, theme]);

	const options = useMemo<ChartOptions<"scatter">>(() => {
		const base = baseChartOptions();
		return {
			responsive: true,
			maintainAspectRatio: false,
			animation: false,
			onHover: (_event, elements, chart) => {
				const canvas = chart.canvas;
				if (!canvas) return;
				const hit = elements[0];
				if (!hit) {
					canvas.style.cursor = "default";
					return;
				}
				const datum = chart.data.datasets[hit.datasetIndex]?.data[hit.index] as ScatterDatum | undefined;
				canvas.style.cursor = datum?.point.blocked ? "not-allowed" : "pointer";
			},
			onClick: (_event, elements, chart) => {
				const hit = elements[0];
				if (!hit) return;
				const datum = chart.data.datasets[hit.datasetIndex]?.data[hit.index] as ScatterDatum | undefined;
				if (datum?.point) onSelectRow(datum.point.rowKey);
			},
			scales: {
				x: {
					type: "logarithmic",
					grid: { color: theme.grid },
					title: {
						display: true,
						text: t("modelCompare.frontier.xAxis"),
						color: theme.muted,
						font: { size: 11 },
					},
					ticks: {
						color: theme.dim,
						font: { size: 10 },
						callback: value => {
							const num = Number(value);
							if (!Number.isFinite(num) || num <= 0) return "";
							return formatCost(num);
						},
					},
				},
				y: {
					type: "linear",
					grid: { color: theme.grid },
					title: {
						display: true,
						text: t("modelCompare.frontier.yAxis"),
						color: theme.muted,
						font: { size: 11 },
					},
					ticks: { color: theme.dim, font: { size: 10 } },
				},
			},
			plugins: {
				legend: {
					...base.plugins.legend,
					position: "bottom",
				},
				tooltip: {
					...base.plugins.tooltip,
					callbacks: {
						title: (items: TooltipItem<"scatter">[]) => {
							const datum = items[0]?.raw as ScatterDatum | undefined;
							return datum ? `${datum.point.providerName} · ${datum.point.label}` : "";
						},
						label: (item: TooltipItem<"scatter">) => {
							const datum = item.raw as ScatterDatum | undefined;
							if (!datum) return "";
							const { point } = datum;
							const priceLabel = t("modelCompare.frontier.tooltipPrice", {
								price: formatCost(point.blendedPrice),
							});
							const parts = [
								point.pricingStatus === "included"
									? `${priceLabel} (${t("modelCompare.included")})`
									: priceLabel,
								t("modelCompare.frontier.tooltipInt", { value: Math.round(point.intelligence) }),
							];
							if (point.tps && point.tps > 0) {
								parts.push(
									t("modelPicker.speed", {
										value: point.tps >= 10 ? Math.round(point.tps) : point.tps.toFixed(1),
									}),
								);
							}
							if (point.onFrontier) parts.push(t("modelCompare.frontier.paretoBadge"));
							if (point.blocked === "disabled") parts.push(t("modelCompare.blockedDisabled"));
							else if (point.blocked === "no-auth") parts.push(t("modelCompare.blockedNoAuth"));
							return parts.join(" · ");
						},
					},
				},
			},
		};
	}, [onSelectRow, t, theme]);

	if (points.length === 0) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-(--omp-border-muted) px-4 py-12 text-center text-omp-sm text-(--omp-dim)">
				{t("modelCompare.frontier.empty")}
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col gap-2 rounded-lg border border-(--omp-border-muted) p-3">
			<div className="flex flex-wrap items-center justify-between gap-2 text-omp-xs text-(--omp-dim)">
				<span>{t("modelCompare.frontier.hint")}</span>
				<span className="tabular-nums">
					{t("modelCompare.frontier.summary", {
						plotted: points.length,
						frontier: frontier.length,
					})}
					{omittedCount > 0 ? ` · ${t("modelCompare.frontier.omitted", { count: omittedCount })}` : ""}
				</span>
			</div>
			<div className="relative min-h-[340px] flex-1">
				<Scatter data={chartData} options={options} />
			</div>
		</div>
	);
}
