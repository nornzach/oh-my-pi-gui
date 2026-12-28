/**
 * Projects: per-folder usage breakdown with share bars.
 */

import { useEffect, useMemo } from "react";
import type { BotUsageRunRecord } from "../../../shared/bot-protocol";
import { mergeFoldersData, type StatsSourceScope } from "../../../shared/bot-stats-merge";
import type { FolderRow } from "../../../shared/stats-types";
import { useStatsList } from "../../hooks/use-stats";
import { formatUsd } from "../../lib/chart";
import { useT } from "../../lib/i18n";
import type { StatsRange } from "./StatsDashboard";
import { RouteFrame, SectionTitle, type StatColumn, StatTable, safeCompact, safeFinite, safeTps } from "./shared";

function ShareBar({ fraction }: { fraction: number }) {
	const finite = Number.isFinite(fraction);
	const clamped = finite ? Math.min(1, Math.max(0, fraction)) : 0;
	return (
		<span className="flex w-24 items-center gap-1.5">
			<span
				className="h-1.5 flex-1 overflow-hidden rounded-full bg-(--omp-bg-tertiary)" /* surface-ok: progress bar track */
			>
				<span className="block h-full rounded-full bg-(--omp-accent)" style={{ width: `${clamped * 100}%` }} />
			</span>
			<span className="w-8 text-right text-omp-xs tabular-nums text-(--omp-dim)">
				{finite ? `${(clamped * 100).toFixed(0)}%` : "—"}
			</span>
		</span>
	);
}

const EMPTY_BOT_RUNS: readonly BotUsageRunRecord[] = [];

export function ProjectsRoute({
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
	const params = useMemo(() => ({ range }), [range]);
	const { data, isLoading, error, refetch } = useStatsList<FolderRow>("/api/stats/folders", params);

	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);

	const botOnly = scope === "local-bots" || scope === "remote-bots";
	const merged = useMemo(() => mergeFoldersData(data, botRuns, range, scope), [botRuns, data, range, scope]);

	const rows = useMemo(() => {
		const list = merged ?? [];
		return [...list].sort((a, b) => safeFinite(b.totalCost) - safeFinite(a.totalCost));
	}, [merged]);

	const totalCost = rows.reduce((sum, row) => {
		const cost = safeFinite(row.totalCost);
		return cost > 0 ? sum + cost : sum;
	}, 0);

	const columns: StatColumn<FolderRow>[] = useMemo(
		() => [
			{
				key: "folder",
				label: t("stats.col.project"),
				render: row => (
					<span className="font-mono text-(--omp-text)">{row.folder || t("stats.projects.unknown")}</span>
				),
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
			{
				key: "share",
				label: t("stats.projects.col.share"),
				render: row => <ShareBar fraction={totalCost > 0 ? safeFinite(row.totalCost) / totalCost : 0} />,
			},
			{
				key: "speed",
				label: t("stats.col.tps"),
				align: "right",
				render: row => safeTps(row.avgTokensPerSecond),
			},
		],
		[totalCost, t],
	);

	const hasMatchingRows = rows.length > 0;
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
			hasData={botOnly ? hasMatchingRows : merged !== null}
			empty={!hasMatchingRows}
			error={routeError}
			loading={routeLoading}
			onRetry={handleRetry}
		>
			<SectionTitle>{t("stats.projects.sectionTitle", { count: rows.length })}</SectionTitle>
			<StatTable columns={columns} keyFor={row => row.folder} rows={rows} />
		</RouteFrame>
	);
}
