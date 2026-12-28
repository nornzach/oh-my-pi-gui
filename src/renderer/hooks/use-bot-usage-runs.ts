import { useCallback, useEffect, useRef, useState } from "react";
import { isLocalDockerHostUrl } from "../../shared/bot-host-url";
import type { BotProfile, BotRun, BotUsageRunRecord } from "../../shared/bot-protocol";
import { type StatsRangeKey, statsRangeSinceMs } from "../../shared/bot-stats-merge";
import { useBotHostStore } from "../stores/bot-host";

const POLL_INTERVAL_MS = 30_000;
const REMOTE_FETCH_TIMEOUT_MS = 6_000;
const LOOPBACK_HOST_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

export interface BotUsageRunsState {
	runs: BotUsageRunRecord[];
	hasRemoteConfigured: boolean;
	remoteReachable: boolean;
	isLoading: boolean;
	refetch: () => void;
}

function normalizeRemoteUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

function toRecordFromLegacyRun(run: BotRun, botsById: Map<string, BotProfile>): BotUsageRunRecord {
	const bot = botsById.get(run.botId);
	return {
		id: run.id,
		botId: run.botId,
		botName: bot?.name?.trim() || "Bot",
		...(bot?.isMain ? { botIsMain: true } : {}),
		source: "remote",
		trigger: run.trigger,
		state: run.state,
		routineName: null,
		routineTrack: null,
		createdAt: run.createdAt,
		startedAt: run.startedAt ?? null,
		endedAt: run.endedAt ?? null,
		error: run.error ?? null,
		model: run.model ?? null,
		provider: run.provider ?? null,
		inputTokens: Number(run.inputTokens ?? 0),
		outputTokens: Number(run.outputTokens ?? 0),
		cacheReadTokens: Number(run.cacheReadTokens ?? 0),
		cacheWriteTokens: Number(run.cacheWriteTokens ?? 0),
		costUsd: Number(run.costUsd ?? 0),
		turns: Number(run.turns ?? 0),
	};
}

async function fetchRemoteUsageRuns(
	baseUrl: string,
	token: string,
	sinceMs: number | null,
	fallbackBots: readonly BotProfile[],
): Promise<{ ok: boolean; runs: BotUsageRunRecord[] }> {
	const cleanBase = normalizeRemoteUrl(baseUrl);
	if (!cleanBase || !token) return { ok: false, runs: [] };
	const headers = { authorization: `Bearer ${token}` };
	const qs = sinceMs !== null ? `?sinceMs=${Math.floor(sinceMs)}&limit=10000` : "?limit=10000";

	try {
		const res = await fetch(`${cleanBase}/api/usage-runs${qs}`, {
			headers,
			signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS),
		});
		if (res.ok) {
			const json = (await res.json()) as { runs?: unknown };
			const raw = Array.isArray(json.runs) ? (json.runs as BotUsageRunRecord[]) : [];
			return {
				ok: true,
				runs: raw.map(item => ({ ...item, source: "remote" as const })),
			};
		}
		if (res.status !== 404) {
			return { ok: false, runs: [] };
		}
	} catch {
		return { ok: false, runs: [] };
	}

	// Graceful fallback for older un-upgraded remote hosts that predate `/api/usage-runs`.
	try {
		const [runsRes, botsRes] = await Promise.all([
			fetch(`${cleanBase}/api/runs`, { headers, signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS) }),
			fetch(`${cleanBase}/api/bots`, { headers, signal: AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS) }).catch(
				() => null,
			),
		]);
		if (!runsRes.ok) return { ok: false, runs: [] };
		const runsJson = (await runsRes.json()) as { runs?: unknown };
		const rawRuns = Array.isArray(runsJson.runs) ? (runsJson.runs as BotRun[]) : [];
		const botsById = new Map<string, BotProfile>();
		for (const b of fallbackBots) botsById.set(b.id, b);
		if (botsRes?.ok) {
			const botsJson = (await botsRes.json().catch(() => null)) as { bots?: unknown } | null;
			if (botsJson && Array.isArray(botsJson.bots)) {
				for (const b of botsJson.bots as BotProfile[]) {
					if (b && typeof b.id === "string") botsById.set(b.id, b);
				}
			}
		}
		const mapped = rawRuns
			.map(run => toRecordFromLegacyRun(run, botsById))
			.filter(run => sinceMs === null || (run.endedAt ?? run.startedAt ?? run.createdAt) >= sinceMs);
		return { ok: true, runs: mapped };
	} catch {
		return { ok: false, runs: [] };
	}
}

/**
 * Loads Local Bot and (if configured & reachable) Remote Bot run usage records
 * for the requested time range so `StatsDashboard` and `UsageWindow` can merge
 * bot token/cost usage cleanly alongside OMP coding sessions.
 */
export function useBotUsageRuns(range: StatsRangeKey, enabled: boolean, refreshKey = 0): BotUsageRunsState {
	const remoteConn = useBotHostStore(s => s.connection);
	const key = `${range}:${remoteConn?.baseUrl ?? ""}`;
	const [state, setState] = useState<{
		key: string;
		runs: BotUsageRunRecord[];
		hasRemoteConfigured: boolean;
		remoteReachable: boolean;
		isLoading: boolean;
		hasLoaded: boolean;
	}>({
		key,
		runs: [],
		hasRemoteConfigured: Boolean(remoteConn),
		remoteReachable: false,
		isLoading: enabled,
		hasLoaded: false,
	});
	const reloadRef = useRef<() => void>(() => {});
	const refetch = useCallback(() => reloadRef.current(), []);

	useEffect(() => {
		if (!enabled) {
			reloadRef.current = () => {};
			return;
		}
		let active = true;
		let inFlight = false;
		let pendingRefetch = false;

		const load = async (opts?: { forceQueue?: boolean }) => {
			if (!active) return;
			if (inFlight) {
				if (opts?.forceQueue) pendingRefetch = true;
				return;
			}
			inFlight = true;
			setState(prev =>
				prev.key === key && prev.hasLoaded
					? prev
					: {
							key,
							runs: [],
							hasRemoteConfigured: Boolean(remoteConn),
							remoteReachable: false,
							isLoading: true,
							hasLoaded: false,
						},
			);
			const sinceMs = statsRangeSinceMs(range);
			const ompApi = typeof window !== "undefined" ? (window as unknown as { omp?: Window["omp"] }).omp : undefined;
			const listLocalUsage = typeof ompApi?.bots?.listUsageRuns === "function" ? ompApi.bots.listUsageRuns : null;
			const getRemoteCredential =
				typeof ompApi?.botHost?.getCredential === "function" ? ompApi.botHost.getCredential : null;

			if (!listLocalUsage && !remoteConn && !getRemoteCredential) {
				if (active) {
					setState({
						key,
						runs: [],
						hasRemoteConfigured: false,
						remoteReachable: false,
						isLoading: false,
						hasLoaded: true,
					});
				}
				inFlight = false;
				if (active && pendingRefetch) {
					pendingRefetch = false;
					void load();
				}
				return;
			}

			try {
				const localPromise: Promise<BotUsageRunRecord[]> = listLocalUsage
					? listLocalUsage({ ...(sinceMs !== null ? { sinceMs } : {}), limit: 10_000 })
							.then(list => (Array.isArray(list) ? list.map(r => ({ ...r, source: "local" as const })) : []))
							.catch(() => [])
					: Promise.resolve([]);

				const remotePromise: Promise<{ configured: boolean; reachable: boolean; runs: BotUsageRunRecord[] }> =
					(async () => {
						let target = remoteConn;
						if (!target && getRemoteCredential) {
							try {
								const saved = await getRemoteCredential();
								if (
									saved?.baseUrl &&
									saved?.token &&
									saved.saveToSavedHosts !== false &&
									!isLocalDockerHostUrl(saved.baseUrl) &&
									!LOOPBACK_HOST_URL_RE.test(saved.baseUrl.trim())
								) {
									target = { baseUrl: saved.baseUrl, token: saved.token };
								}
							} catch {
								target = null;
							}
						}
						if (!target?.baseUrl || !target?.token) {
							return { configured: false, reachable: false, runs: [] };
						}
						const res = await fetchRemoteUsageRuns(
							target.baseUrl,
							target.token,
							sinceMs,
							useBotHostStore.getState().bots,
						);
						return { configured: true, reachable: res.ok, runs: res.runs };
					})();

				const [localRuns, remoteRes] = await Promise.all([localPromise, remotePromise]);
				if (!active) return;
				setState({
					key,
					runs: [...localRuns, ...remoteRes.runs],
					hasRemoteConfigured: remoteRes.configured,
					remoteReachable: remoteRes.reachable,
					isLoading: false,
					hasLoaded: true,
				});
			} finally {
				inFlight = false;
				if (active && pendingRefetch) {
					pendingRefetch = false;
					void load();
				}
			}
		};

		reloadRef.current = () => void load({ forceQueue: true });
		void load();
		const timer = window.setInterval(() => {
			if (document.visibilityState !== "hidden") void load();
		}, POLL_INTERVAL_MS);
		const onVisible = () => {
			if (document.visibilityState !== "hidden") void load();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			active = false;
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [enabled, key, range, remoteConn]);

	useEffect(() => {
		if (enabled && refreshKey > 0) {
			refetch();
		}
	}, [enabled, refreshKey, refetch]);

	if (state.key !== key || (enabled && !state.hasLoaded && !state.isLoading)) {
		return {
			runs: [],
			hasRemoteConfigured: Boolean(remoteConn),
			remoteReachable: false,
			isLoading: enabled,
			refetch,
		};
	}

	return {
		runs: state.runs,
		hasRemoteConfigured: state.hasRemoteConfigured,
		remoteReachable: state.remoteReachable,
		isLoading: state.isLoading,
		refetch,
	};
}
