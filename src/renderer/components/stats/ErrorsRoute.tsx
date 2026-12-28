/**
 * Errors: failed requests with messages, newest first.
 */

import { useEffect, useMemo } from "react";
import type { BotUsageRunRecord } from "../../../shared/bot-protocol";
import { mergeErrorsData, type StatsSourceScope } from "../../../shared/bot-stats-merge";
import type { ErrorRow } from "../../../shared/stats-types";
import { useStatsList } from "../../hooks/use-stats";
import { getFormattingLocale, useT } from "../../lib/i18n";
import { Badge } from "../common";
import type { StatsRange } from "./StatsDashboard";
import { RouteFrame, SectionTitle, type StatColumn, StatTable, safeCompact, safeFinite } from "./shared";

const EMPTY_BOT_RUNS: readonly BotUsageRunRecord[] = [];

export function ErrorsRoute({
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
	const params = useMemo(() => ({ range, limit: "100" }), [range]);
	const { data, isLoading, error, refetch } = useStatsList<ErrorRow>("/api/stats/errors", params);

	useEffect(() => {
		if (refreshKey > 0) refetch();
	}, [refreshKey, refetch]);

	const botOnly = scope === "local-bots" || scope === "remote-bots";
	const merged = useMemo(() => mergeErrorsData(data, botRuns, range, scope), [botRuns, data, range, scope]);

	const rows = useMemo(() => {
		const list = merged ?? [];
		return [...list].sort((a, b) => safeFinite(b.timestamp) - safeFinite(a.timestamp));
	}, [merged]);

	const columns: StatColumn<ErrorRow>[] = useMemo(
		() => [
			{
				key: "time",
				label: t("stats.col.when"),
				render: row => (
					<span className="whitespace-nowrap text-(--omp-muted)">
						{Number.isFinite(row.timestamp)
							? new Date(row.timestamp).toLocaleString(getFormattingLocale(), {
									month: "short",
									day: "numeric",
									hour: "2-digit",
									minute: "2-digit",
								})
							: "—"}
					</span>
				),
			},
			{
				key: "model",
				label: t("stats.col.model"),
				render: row => (
					<span>
						<span className="block font-mono text-(--omp-text)">{row.model}</span>
						<span className="block text-omp-xs text-(--omp-dim)">{row.provider}</span>
					</span>
				),
			},
			{
				key: "reason",
				label: t("stats.errors.col.stop"),
				render: row => <Badge variant="error">{row.stopReason || "error"}</Badge>,
			},
			{
				key: "message",
				label: t("stats.errors.col.message"),
				render: row => (
					<span className="block max-w-[420px] break-words font-mono text-omp-xs leading-snug text-(--omp-error)">
						{row.errorMessage ?? t("stats.errors.noMessage")}
					</span>
				),
			},
			{
				key: "tokens",
				label: t("stats.col.tokens"),
				align: "right",
				render: row => safeCompact(row.usage?.totalTokens ?? 0),
			},
		],
		[t],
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
			<SectionTitle>{t("stats.errors.sectionTitle", { count: rows.length })}</SectionTitle>
			<StatTable
				columns={columns}
				keyFor={row =>
					row.id !== undefined
						? String(row.id)
						: `${row.entryId ?? ""}-${row.timestamp}-${row.sessionFile}-${row.model}`
				}
				rows={rows}
			/>
		</RouteFrame>
	);
}
