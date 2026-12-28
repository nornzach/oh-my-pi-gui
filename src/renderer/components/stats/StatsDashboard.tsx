/**
 * Stats dashboard: full-screen modal with nav tabs, range selector, sync
 * button, and the active route. Data comes from the stats HTTP API through
 * the stats:fetch IPC bridge.
 */

import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StatsSourceScope } from "../../../shared/bot-stats-merge";
import { useBotUsageRuns } from "../../hooks/use-bot-usage-runs";
import { useT } from "../../lib/i18n";
import { runStatsSync } from "../../lib/stats-sync";
import { toast } from "../../stores/toast";
import { Button, Modal } from "../common";
import { CostsRoute } from "./CostsRoute";
import { ErrorsRoute } from "./ErrorsRoute";
import { FrustrationRoute } from "./FrustrationRoute";
import { GainRoute } from "./GainRoute";
import { ModelsRoute } from "./ModelsRoute";
import { OverviewRoute } from "./OverviewRoute";
import { ProjectsRoute } from "./ProjectsRoute";
import { ProvidersRoute } from "./ProvidersRoute";
import { RequestsRoute } from "./RequestsRoute";
import { ToolsRoute } from "./ToolsRoute";

export const STATS_RANGES = ["1h", "24h", "7d", "30d", "90d", "all"] as const;
export type StatsRange = (typeof STATS_RANGES)[number];

export const STATS_SOURCES: readonly { id: StatsSourceScope; labelKey: string }[] = [
	{ id: "all", labelKey: "stats.source.all" },
	{ id: "sessions", labelKey: "stats.source.sessions" },
	{ id: "local-bots", labelKey: "stats.source.localBots" },
	{ id: "remote-bots", labelKey: "stats.source.remoteBots" },
] as const;

const ROUTES = [
	{ id: "overview", labelKey: "stats.overview" },
	{ id: "models", labelKey: "stats.models" },
	{ id: "providers", labelKey: "stats.providers" },
	{ id: "tools", labelKey: "stats.tools" },
	{ id: "costs", labelKey: "stats.costs" },
	{ id: "errors", labelKey: "stats.errors" },
	{ id: "frustration", labelKey: "stats.frustration" },
	{ id: "gain", labelKey: "stats.gain" },
	{ id: "projects", labelKey: "stats.projects" },
	{ id: "requests", labelKey: "stats.requests" },
] as const;

type RouteId = (typeof ROUTES)[number]["id"];

const BOT_AWARE_ROUTES = new Set<RouteId>(["overview", "models", "providers", "costs", "errors", "projects"]);

export function StatsDashboard({ open, onClose }: { open: boolean; onClose: () => void }) {
	const t = useT();
	const [route, setRoute] = useState<RouteId>("overview");
	const [range, setRange] = useState<StatsRange>("24h");
	const [sourceScope, setSourceScope] = useState<StatsSourceScope>("all");
	const [refreshKey, setRefreshKey] = useState(0);
	const [syncing, setSyncing] = useState(false);
	const syncingRef = useRef(false);
	const activeRef = useRef(open);
	const cancelSleepRef = useRef<(() => void) | null>(null);
	const botUsage = useBotUsageRuns(range, open, refreshKey);

	const visibleSources = useMemo(() => {
		const hasRemote = botUsage.hasRemoteConfigured || botUsage.runs.some(r => r.source === "remote");
		return hasRemote ? STATS_SOURCES : STATS_SOURCES.filter(item => item.id !== "remote-bots");
	}, [botUsage.hasRemoteConfigured, botUsage.runs]);

	useEffect(() => {
		if (sourceScope === "remote-bots" && !visibleSources.some(s => s.id === "remote-bots")) {
			setSourceScope("all");
		}
	}, [sourceScope, visibleSources]);

	activeRef.current = open;

	useEffect(() => {
		if (!open) {
			cancelSleepRef.current?.();
			cancelSleepRef.current = null;
		}
		return () => {
			activeRef.current = false;
			cancelSleepRef.current?.();
			cancelSleepRef.current = null;
		};
	}, [open]);

	const sync = useCallback(
		async (opts?: { quiet?: boolean }) => {
			if (syncingRef.current || !activeRef.current) return;
			syncingRef.current = true;
			setSyncing(true);
			botUsage.refetch();
			if (BOT_AWARE_ROUTES.has(route) && (sourceScope === "local-bots" || sourceScope === "remote-bots")) {
				syncingRef.current = false;
				if (activeRef.current) setSyncing(false);
				return;
			}
			const sleep = (ms: number): Promise<void> => {
				const { promise, resolve } = Promise.withResolvers<void>();
				const timer = window.setTimeout(() => {
					cancelSleepRef.current = null;
					resolve();
				}, ms);
				cancelSleepRef.current = () => {
					window.clearTimeout(timer);
					cancelSleepRef.current = null;
					resolve();
				};
				return promise;
			};
			try {
				const outcome = await runStatsSync(
					path => {
						if (!activeRef.current) return Promise.resolve({ error: "cancelled", unavailable: true });
						return window.omp.stats.fetch(path);
					},
					{ sleep },
				);
				if (!activeRef.current) return;
				if (outcome.kind === "unavailable") {
					// Server still booting: the routes show a loading state and recover on
					// their own, so the quiet auto-sync on open must not alarm the user.
					if (!opts?.quiet) {
						toast({ variant: "warning", title: t("stats.syncFailed"), message: t("stats.starting") });
					}
					return;
				}
				if (outcome.kind === "error") {
					toast({
						variant: "error",
						title: t("stats.syncFailed"),
						message: outcome.message || t("stats.unavailable"),
					});
					return;
				}
				if (!opts?.quiet) {
					toast(
						outcome.kind === "done"
							? {
									variant: "success",
									title: t("stats.syncDone"),
									message: t("stats.syncDetail", { messages: outcome.processed, files: outcome.files }),
								}
							: { variant: "info", title: t("stats.sync"), message: t("stats.syncBackground") },
					);
				}
				setRefreshKey(key => key + 1);
			} catch (error) {
				if (!activeRef.current) return;
				toast({
					variant: "error",
					title: t("stats.syncFailed"),
					message: error instanceof Error ? error.message : String(error),
				});
			} finally {
				cancelSleepRef.current = null;
				syncingRef.current = false;
				if (activeRef.current) setSyncing(false);
			}
		},
		[botUsage.refetch, route, sourceScope, t],
	);

	// Auto-sync on modal open (quiet, no toast spam)
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentionally fire only on open transition, not sync changes
	useEffect(() => {
		if (open) {
			void sync({ quiet: true });
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open]);

	const active = ROUTES.find(item => item.id === route);
	const isBotAwareRoute = BOT_AWARE_ROUTES.has(route);

	return (
		<Modal
			dockable
			bodyClassName="p-0"
			onClose={onClose}
			open={open}
			size="full"
			title={t("stats.titleWith", { section: active ? t(active.labelKey) : "" })}
		>
			<div className="flex h-full flex-col">
				<div className="flex flex-wrap items-center gap-2 border-b border-(--omp-border-muted) px-4 py-2">
					<nav aria-label={t("stats.sectionsAria")} className="flex flex-wrap items-center gap-0.5">
						{ROUTES.map(item => (
							<button
								aria-current={route === item.id ? "page" : undefined}
								className={`rounded-md px-2.5 py-1 text-omp-sm font-medium transition-colors ${
									route === item.id
										? "bg-(--omp-selected-bg) text-(--omp-accent)"
										: "text-(--omp-muted) hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text)"
								}`}
								key={item.id}
								onClick={() => setRoute(item.id)}
								type="button"
							>
								{t(item.labelKey)}
							</button>
						))}
					</nav>
					<div className="ml-auto flex flex-wrap items-center gap-2">
						{isBotAwareRoute ? (
							<div
								aria-label={t("stats.source.aria")}
								className="flex items-center gap-0.5 rounded-md border border-(--omp-border-muted) p-0.5"
								role="group"
							>
								{visibleSources.map(item => (
									<button
										aria-pressed={sourceScope === item.id}
										className={`rounded px-2 py-0.5 text-omp-xs font-medium transition-colors ${
											sourceScope === item.id
												? "bg-(--omp-selected-bg) text-(--omp-accent)"
												: "text-(--omp-muted) hover:text-(--omp-text)"
										}`}
										key={item.id}
										onClick={() => setSourceScope(item.id)}
										type="button"
									>
										{t(item.labelKey)}
									</button>
								))}
							</div>
						) : (
							<span className="rounded-md border border-(--omp-border-muted) px-2 py-0.5 text-omp-xs text-(--omp-dim)">
								{t("stats.sessionsOnlyNote")}
							</span>
						)}
						<div
							aria-label={t("stats.rangeAria")}
							className="flex items-center gap-0.5 rounded-md border border-(--omp-border-muted) p-0.5"
							role="group"
						>
							{STATS_RANGES.map(value => (
								<button
									aria-pressed={range === value}
									className={`rounded px-2 py-0.5 text-omp-xs font-medium tabular-nums transition-colors ${
										range === value
											? "bg-(--omp-btn-primary-bg) text-(--omp-btn-primary-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)"
									}`}
									key={value}
									onClick={() => setRange(value)}
									type="button"
								>
									{value}
								</button>
							))}
						</div>
						<Button
							disabled={syncing}
							icon={<RefreshCw className={syncing ? "animate-spin" : undefined} size={11} />}
							onClick={() => void sync()}
							size="sm"
							variant="secondary"
						>
							{t("stats.sync")}
						</Button>
					</div>
				</div>
				<div key={route} className="min-h-0 flex-1 overflow-y-auto p-4">
					<p className="mb-3 text-omp-xs text-(--omp-dim)">
						{t(
							!isBotAwareRoute || sourceScope === "sessions"
								? "stats.scope"
								: sourceScope === "local-bots"
									? "stats.scopeLocalBots"
									: sourceScope === "remote-bots"
										? "stats.scopeRemoteBots"
										: "stats.scopeWithBots",
							{ range },
						)}
					</p>
					{route === "overview" && (
						<OverviewRoute
							botLoading={botUsage.isLoading}
							botRuns={botUsage.runs}
							hasRemoteConfigured={botUsage.hasRemoteConfigured}
							onRefetchBots={botUsage.refetch}
							range={range}
							refreshKey={refreshKey}
							remoteReachable={botUsage.remoteReachable}
							scope={sourceScope}
						/>
					)}
					{route === "models" && (
						<ModelsRoute
							botLoading={botUsage.isLoading}
							botRuns={botUsage.runs}
							hasRemoteConfigured={botUsage.hasRemoteConfigured}
							onRefetchBots={botUsage.refetch}
							range={range}
							refreshKey={refreshKey}
							remoteReachable={botUsage.remoteReachable}
							scope={sourceScope}
						/>
					)}
					{route === "providers" && (
						<ProvidersRoute
							botLoading={botUsage.isLoading}
							botRuns={botUsage.runs}
							hasRemoteConfigured={botUsage.hasRemoteConfigured}
							onRefetchBots={botUsage.refetch}
							range={range}
							refreshKey={refreshKey}
							remoteReachable={botUsage.remoteReachable}
							scope={sourceScope}
						/>
					)}
					{route === "tools" && <ToolsRoute range={range} refreshKey={refreshKey} />}
					{route === "costs" && (
						<CostsRoute
							botLoading={botUsage.isLoading}
							botRuns={botUsage.runs}
							hasRemoteConfigured={botUsage.hasRemoteConfigured}
							onRefetchBots={botUsage.refetch}
							range={range}
							refreshKey={refreshKey}
							remoteReachable={botUsage.remoteReachable}
							scope={sourceScope}
						/>
					)}
					{route === "errors" && (
						<ErrorsRoute
							botLoading={botUsage.isLoading}
							botRuns={botUsage.runs}
							hasRemoteConfigured={botUsage.hasRemoteConfigured}
							onRefetchBots={botUsage.refetch}
							range={range}
							refreshKey={refreshKey}
							remoteReachable={botUsage.remoteReachable}
							scope={sourceScope}
						/>
					)}
					{route === "frustration" && <FrustrationRoute range={range} refreshKey={refreshKey} />}
					{route === "gain" && <GainRoute range={range} refreshKey={refreshKey} />}
					{route === "projects" && (
						<ProjectsRoute
							botLoading={botUsage.isLoading}
							botRuns={botUsage.runs}
							hasRemoteConfigured={botUsage.hasRemoteConfigured}
							onRefetchBots={botUsage.refetch}
							range={range}
							refreshKey={refreshKey}
							remoteReachable={botUsage.remoteReachable}
							scope={sourceScope}
						/>
					)}
					{route === "requests" && <RequestsRoute range={range} refreshKey={refreshKey} />}
				</div>
			</div>
		</Modal>
	);
}
