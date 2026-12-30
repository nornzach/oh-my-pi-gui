import {
	Activity,
	AlertTriangle,
	ArrowUpRight,
	Brain,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	Cpu,
	Eye,
	FlaskConical,
	GitCommitHorizontal,
	Hourglass,
	Network,
	Play,
	Puzzle,
	RefreshCw,
	ShieldAlert,
	Sparkles,
	Terminal,
	X,
	Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveActiveHostDisplayName, resolveRemoteUrlDisplayName } from "../../../shared/bot-host-display";
import type {
	ActivitySourceHealth,
	BotAgentWait,
	BotAgentWaitWakeSource,
	BotAutonomyCallCategory,
	BotAutonomyCallItem,
	BotAutonomyCallStatus,
	BotAutonomySnapshot,
	BotAutonomyTrackId,
	BotAutonomyTrackStatus,
	BotEvolutionEntry,
	BotManagedExtensionInfo,
	BotProfile,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useNowTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { ToolRunGroup } from "./ToolRunGroup";

export interface BotAutonomyMonitorProps {
	botId?: string;
	onClose?: () => void;
}

/** Gentle fallback poll; real-time store events also trigger a 1.2s debounced refresh. */
const POLL_INTERVAL_MS = 45_000;
const EVENT_DEBOUNCE_MS = 1_200;
const INITIAL_CALLS_LIMIT = 8;
const EMPTY_WAITS: BotAgentWait[] = [];
const EMPTY_BOTS: BotProfile[] = [];

const CALL_CATEGORIES: ReadonlyArray<"all" | BotAutonomyCallCategory> = [
	"all",
	"track",
	"self_extend",
	"bot_lab",
	"self_tune",
	"advisor",
	"brain",
	"perception",
	"collab",
];

function formatDurationMs(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return `${mins}m ${secs}s`;
	const hours = Math.floor(mins / 60);
	return `${hours}h ${mins % 60}m`;
}

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}

function formatCostAndTokens(tokens: number | null | undefined, costUsd: number | null | undefined): string | null {
	const parts: string[] = [];
	if (typeof costUsd === "number" && costUsd > 0) {
		parts.push(`$${costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(3)}`);
	}
	if (typeof tokens === "number" && tokens > 0) {
		parts.push(`${formatCompactTokens(tokens)} tok`);
	}
	return parts.length > 0 ? parts.join(" · ") : null;
}

function formatRelativeFuture(targetMs: number, now: number): string {
	const diff = targetMs - now;
	if (diff <= 0) return "0m";
	const totalSec = Math.ceil(diff / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.ceil(totalSec / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	return `${days}d ${hours % 24}h`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function callStatusTone(status: BotAutonomyCallStatus): string {
	if (status === "succeeded") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (status === "failed" || status === "denied") return "bg-(--omp-error-dim) text-(--omp-error)";
	if (status === "running") return "bg-(--omp-accent-dim) text-(--omp-accent)";
	return "bg-(--omp-selected-bg) text-(--omp-muted)";
}

function categoryTone(category: BotAutonomyCallCategory): string {
	switch (category) {
		case "track":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		case "self_extend":
			return "bg-(--omp-warning-dim) text-(--omp-warning)";
		case "bot_lab":
			return "bg-(--omp-success-dim) text-(--omp-success)";
		case "advisor":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		default:
			return "bg-(--omp-selected-bg) text-(--omp-text-secondary)";
	}
}

function evolutionStatusTone(status: BotEvolutionEntry["status"]): string {
	if (status === "verified_kept") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (status === "rolled_back") return "bg-(--omp-error-dim) text-(--omp-error)";
	return "bg-(--omp-accent-dim) text-(--omp-accent)";
}

function trackBadge(track: BotAutonomyTrackStatus): {
	tone: string;
	key:
		| "bots.autonomy.trackState.running"
		| "bots.autonomy.trackState.circuitBroken"
		| "bots.autonomy.trackState.paused"
		| "bots.autonomy.trackState.idle";
} {
	if (track.running) {
		return { tone: "bg-(--omp-accent-dim) text-(--omp-accent)", key: "bots.autonomy.trackState.running" };
	}
	if (track.circuitBroken) {
		return { tone: "bg-(--omp-error-dim) text-(--omp-error)", key: "bots.autonomy.trackState.circuitBroken" };
	}
	if (!track.enabled) {
		return { tone: "bg-(--omp-selected-bg) text-(--omp-muted)", key: "bots.autonomy.trackState.paused" };
	}
	return { tone: "bg-(--omp-success-dim) text-(--omp-success)", key: "bots.autonomy.trackState.idle" };
}

function sourceHealthDot(item: ActivitySourceHealth): string {
	if (!item.enabled) return "bg-(--omp-dim)";
	if (item.available) return "bg-(--omp-success)";
	if (item.error) return "bg-(--omp-error)";
	return "bg-(--omp-warning)";
}

function waitSourceTone(source: BotAgentWaitWakeSource): string {
	switch (source) {
		case "webhook":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		case "routine":
			return "bg-(--omp-success-dim) text-(--omp-success)";
		case "check_back":
			return "bg-(--omp-warning-dim) text-(--omp-warning)";
		default:
			return "bg-(--omp-selected-bg) text-(--omp-text-secondary)";
	}
}

const CALL_NAME_LABEL_KEYS: Readonly<Record<string, string>> = {
	"track:heartbeat": "bots.autonomy.track.heartbeat",
	"track:sleep_dream": "bots.autonomy.track.sleep_dream",
	"track:proactive_exec": "bots.autonomy.track.proactive_exec",
	"track:weekly_evolution": "bots.autonomy.track.weekly_evolution",
	"track:routine": "bots.autonomy.callName.routine",
	shadow_advisor: "bots.autonomy.callName.shadow_advisor",
	self_extend: "bots.autonomy.callName.self_extend",
	"self_extend.watchdog_quarantine": "bots.autonomy.callName.watchdog_quarantine",
	evolution_ledger: "bots.autonomy.callName.evolution_ledger",
	bot_lab: "bots.autonomy.callName.bot_lab",
	self_tune: "bots.autonomy.callName.self_tune",
	configure_self: "bots.autonomy.callName.configure_self",
	set_execution_mode: "bots.autonomy.callName.set_execution_mode",
	brain_write: "bots.autonomy.callName.brain_write",
	brain_read: "bots.autonomy.callName.brain_read",
	brain_history: "bots.autonomy.callName.brain_history",
	open_loop: "bots.autonomy.callName.open_loop",
	inner_thought: "bots.autonomy.callName.inner_thought",
	deliver_briefing: "bots.autonomy.callName.deliver_briefing",
	bot_remember: "bots.autonomy.callName.bot_remember",
	user_activity_digest: "bots.autonomy.callName.user_activity_digest",
	user_activity_read: "bots.autonomy.callName.user_activity_read",
	local_activity_query: "bots.autonomy.callName.local_activity_query",
	local_memory_sync: "bots.autonomy.callName.local_memory_sync",
	group_convene: "bots.autonomy.callName.group_convene",
	local_bot_invoke: "bots.autonomy.callName.local_bot_invoke",
	speculative_branch: "bots.autonomy.callName.speculative_branch",
	"speculative.merge": "bots.autonomy.callName.speculative_merge",
	"speculative.discard": "bots.autonomy.callName.speculative_discard",
	request_human_help: "bots.autonomy.callName.request_human_help",
	resolve_confirmation: "bots.autonomy.callName.resolve_confirmation",
	swarm_fanout: "bots.autonomy.callName.swarm_fanout",
	"swarm.fanout": "bots.autonomy.callName.swarm_fanout",
	"swarm.wave_wake": "bots.autonomy.callName.swarm_wave_wake",
	"swarm.wave_cap": "bots.autonomy.callName.swarm_wave_cap",
	"delegation.auto_recover_wake": "bots.autonomy.callName.delegation_auto_recover",
	dispatch_work: "bots.autonomy.callName.dispatch_work",
	delegate_work: "bots.autonomy.callName.delegate_work",
	wait_work: "bots.autonomy.callName.wait_work",
	create_bot: "bots.autonomy.callName.create_bot",
	retire_bot: "bots.autonomy.callName.retire_bot",
	"bot.retired": "bots.autonomy.callName.retire_bot",
	"bot.retire": "bots.autonomy.callName.retire_bot",
	stop_bot: "bots.autonomy.callName.stop_bot",
	create_group: "bots.autonomy.callName.create_group",
	manage_group: "bots.autonomy.callName.manage_group",
	"run.retry": "bots.autonomy.callName.run_retry",
	"run.resume_retry": "bots.autonomy.callName.run_resume_retry",
	"run.session_healed": "bots.autonomy.callName.run_session_healed",
	"run.model_failover": "bots.autonomy.callName.run_model_failover",
	"run.phoenix_resurrect": "bots.autonomy.callName.run_phoenix_resurrect",
	"run.phoenix_exhausted": "bots.autonomy.callName.run_phoenix_exhausted",
	"run.orphan_reaped": "bots.autonomy.callName.run_phoenix_resurrect",
	"bot.ephemeral_reclaimed": "bots.autonomy.callName.ephemeral_reclaimed",
};

const EXEC_MODE_KEYS: Readonly<Record<string, string>> = {
	executive: "bots.autonomy.execMode.executive",
	monitor: "bots.autonomy.execMode.monitor",
	assistant: "bots.autonomy.execMode.assistant",
};

const EVO_KIND_KEYS: Readonly<Record<string, string>> = {
	extension: "bots.autonomy.evoKind.extension",
	mcp: "bots.autonomy.evoKind.mcp",
	prompt: "bots.autonomy.evoKind.prompt",
	soul: "bots.autonomy.evoKind.soul",
	schedule: "bots.autonomy.evoKind.schedule",
	script: "bots.autonomy.evoKind.script",
	service: "bots.autonomy.evoKind.service",
	core_patch: "bots.autonomy.evoKind.core_patch",
};

const LOOP_KIND_KEYS: Readonly<Record<string, string>> = {
	interest_watch: "bots.autonomy.loopKind.interest_watch",
	project_followup: "bots.autonomy.loopKind.project_followup",
	research_idea: "bots.autonomy.loopKind.research_idea",
	commitment: "bots.autonomy.loopKind.commitment",
	waiting_on: "bots.autonomy.loopKind.waiting_on",
};

const THOUGHT_CAT_KEYS: Readonly<Record<string, string>> = {
	insight: "bots.autonomy.thoughtCat.insight",
	follow_up: "bots.autonomy.thoughtCat.follow_up",
	speculative_idea: "bots.autonomy.thoughtCat.speculative_idea",
	risk: "bots.autonomy.thoughtCat.risk",
	mirror: "bots.autonomy.thoughtCat.mirror",
};

export function BotAutonomyMonitor({ botId, onClose }: BotAutonomyMonitorProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();

	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionUrl = useBotHostStore(s => s.connection?.baseUrl ?? null);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const localHostProfile = useBotHostStore(s => s.localHostProfile);
	const connected = useBotHostStore(s => (workspaceActive ? s.connected : false));
	const connectionState = useBotHostStore(s => (workspaceActive ? s.connectionState : "disconnected"));
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const snapshot = useBotHostStore(s => (workspaceActive ? s.autonomySnapshot : null));
	const loading = useBotHostStore(s => (workspaceActive ? s.autonomySnapshotLoading : false));
	const storeError = useBotHostStore(s => (workspaceActive ? s.autonomySnapshotError : null));
	const messagesByBot = useBotHostStore(s => (workspaceActive ? s.messages : null));
	const groupMessagesById = useBotHostStore(s => (workspaceActive ? s.groupMessages : null));
	const bots = useBotHostStore(s => (workspaceActive ? s.bots : EMPTY_BOTS));
	const storeAgentWaits = useBotHostStore(s => (workspaceActive ? s.agentWaits : EMPTY_WAITS));
	const loadAutonomySnapshot = useBotHostStore(s => s.loadAutonomySnapshot);
	const triggerBackgroundTrack = useBotHostStore(s => s.triggerBackgroundTrack);
	const closeAgentWait = useBotHostStore(s => s.closeAgentWait);
	const requestJumpToRun = useBotHostStore(s => s.requestJumpToRun);

	// Lightweight scalar event signature so live WS/IPC run/audit/tool completions trigger a debounced refresh.
	const liveEventSignature = useBotHostStore(s => {
		if (!workspaceActive) return "";
		const topRun = s.runs[0];
		const topAudit = s.audit[0];
		const topWait = s.agentWaits[0];
		const stepRunCount = Object.keys(s.toolSteps).length;
		return `${topRun?.id ?? ""}:${topRun?.state ?? ""}:${topAudit?.id ?? ""}:${stepRunCount}:${s.deferredApprovals.length}:${s.humanRequests.length}:${s.agentWaits.length}:${topWait?.id ?? ""}:${topWait?.status ?? ""}`;
	});

	const [scopeMode, setScopeMode] = useState<"all" | "bot">("all");
	const [categoryFilter, setCategoryFilter] = useState<"all" | BotAutonomyCallCategory>("all");
	const [showAllCalls, setShowAllCalls] = useState(false);
	const [expandedTracks, setExpandedTracks] = useState<Record<string, boolean>>({});
	const [expandedCalls, setExpandedCalls] = useState<Record<string, boolean>>({});
	const [expandedServiceLogs, setExpandedServiceLogs] = useState<Record<string, boolean>>({});
	const [showScripts, setShowScripts] = useState(false);
	const [sectionOverrides, setSectionOverrides] = useState<{
		evolution?: boolean;
		botLab?: boolean;
		perception?: boolean;
		subconscious?: boolean;
	}>({});
	const [triggeringTrack, setTriggeringTrack] = useState<BotAutonomyTrackId | null>(null);
	const [justTriggeredTrack, setJustTriggeredTrack] = useState<BotAutonomyTrackId | null>(null);
	const [closingWaitIds, setClosingWaitIds] = useState<Record<string, boolean>>({});
	const [actionError, setActionError] = useState<string | null>(null);
	const closingWaitIdsRef = useRef<Set<string>>(new Set());
	const mountedRef = useRef(true);
	const subconsciousSectionRef = useRef<HTMLElement>(null);
	const prevEventSigRef = useRef(liveEventSignature);
	const pendingTimersRef = useRef<Set<number>>(new Set());

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			for (const timer of pendingTimersRef.current) window.clearTimeout(timer);
			pendingTimersRef.current.clear();
		};
	}, []);

	// Reset stale filters & local UI expansion state when scope or host changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: clear stale filter/expansion state on scope or host change
	useEffect(() => {
		setCategoryFilter("all");
		setShowAllCalls(false);
		setActionError(null);
	}, [scopeMode, hostMode, connectionUrl, botId]);

	const effectiveBotId = scopeMode === "bot" && botId ? botId : undefined;

	const refresh = useCallback(
		(options?: { silent?: boolean; forceRefresh?: boolean }) => {
			if (isRemoteDisconnected) return;
			void loadAutonomySnapshot({
				...(effectiveBotId ? { botId: effectiveBotId } : {}),
				silent: options?.silent === true,
				...(options?.forceRefresh ? { forceRefresh: true } : {}),
			});
		},
		[effectiveBotId, isRemoteDisconnected, loadAutonomySnapshot],
	);

	// Initial load + scope/host changes
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload immediately when switching host mode or remote endpoint
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected) return;
		refresh({ silent: false });
	}, [workspaceActive, isRemoteDisconnected, hostMode, connectionUrl, refresh]);

	// Gentle 45s fallback polling while active & visible
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected) return;
		const timer = setInterval(() => {
			refresh({ silent: true });
		}, POLL_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [workspaceActive, isRemoteDisconnected, refresh]);

	// Debounced real-time reactivity on live run/tool/audit store changes
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected) return;
		if (prevEventSigRef.current === liveEventSignature) return;
		prevEventSigRef.current = liveEventSignature;
		const timer = setTimeout(() => {
			refresh({ silent: true });
		}, EVENT_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [workspaceActive, isRemoteDisconnected, liveEventSignature, refresh]);

	const timeLabels = useMemo(
		() => ({
			yesterday: t("bots.yesterday"),
			justNow: t("bots.justNow"),
		}),
		[t],
	);

	const botNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const bot of bots) map.set(bot.id, bot.name);
		return map;
	}, [bots]);

	const activeWaits = useMemo(() => {
		const byId = new Map<string, BotAgentWait>();
		for (const wait of snapshot?.activeWaits ?? EMPTY_WAITS) {
			byId.set(wait.id, wait);
		}
		for (const wait of storeAgentWaits) {
			const existing = byId.get(wait.id);
			if (!existing || wait.updatedAt >= existing.updatedAt) {
				byId.set(wait.id, wait);
			}
		}
		const filtered: BotAgentWait[] = [];
		for (const wait of byId.values()) {
			if (wait.status !== "open" && wait.status !== "woken") continue;
			if (effectiveBotId && wait.botId !== effectiveBotId) continue;
			filtered.push(wait);
		}
		filtered.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
		return filtered;
	}, [snapshot?.activeWaits, storeAgentWaits, effectiveBotId]);

	const needsLiveClock = useMemo(() => {
		if (!snapshot) return false;
		return (
			snapshot.tracks.some(tr => tr.running || tr.nextRunAt !== null) || activeWaits.some(w => w.expiresAt !== null)
		);
	}, [snapshot, activeWaits]);
	const liveNow = useNowTick(workspaceActive && needsLiveClock);

	const categoryCounts = useMemo(() => {
		const counts: Partial<Record<BotAutonomyCallCategory, number>> = {};
		for (const item of snapshot?.recentCalls ?? []) {
			counts[item.category] = (counts[item.category] ?? 0) + 1;
		}
		return counts;
	}, [snapshot]);

	// Auto-reset categoryFilter if the selected category now has 0 items after refresh.
	useEffect(() => {
		if (categoryFilter !== "all" && (categoryCounts[categoryFilter] ?? 0) === 0) {
			setCategoryFilter("all");
		}
	}, [categoryFilter, categoryCounts]);

	const filteredCalls = useMemo(() => {
		const list = snapshot?.recentCalls ?? [];
		if (categoryFilter === "all") return list;
		return list.filter(item => item.category === categoryFilter);
	}, [snapshot, categoryFilter]);

	const visibleCalls = useMemo(
		() => (showAllCalls ? filteredCalls.slice(0, 60) : filteredCalls.slice(0, INITIAL_CALLS_LIMIT)),
		[filteredCalls, showAllCalls],
	);

	const quarantinedExtensions = useMemo(() => (snapshot?.extensions ?? []).filter(ext => ext.quarantined), [snapshot]);
	const circuitBrokenTracks = useMemo(() => (snapshot?.tracks ?? []).filter(tr => tr.circuitBroken), [snapshot]);
	const erroredServices = useMemo(
		() => (snapshot?.labServices ?? []).filter(svc => Boolean(svc.lastError)),
		[snapshot],
	);
	const runningServicesCount = useMemo(
		() => (snapshot?.labServices ?? []).filter(svc => svc.running).length,
		[snapshot],
	);
	const onlineSourcesCount = useMemo(
		() => (snapshot?.activityHealth ?? []).filter(src => src.enabled && src.available).length,
		[snapshot],
	);

	const hasChatMessageForRun = useCallback(
		(targetBotId: string | null, groupId: string | null, runId: string | null): boolean => {
			if (!runId) return false;
			if (groupId && groupMessagesById) {
				const list = groupMessagesById[groupId];
				return Boolean(list?.some(m => m.runId === runId));
			}
			if (targetBotId && messagesByBot) {
				const list = messagesByBot[targetBotId];
				return Boolean(list?.some(m => m.runId === runId));
			}
			return false;
		},
		[messagesByBot, groupMessagesById],
	);

	const formatCallDisplayName = useCallback(
		(call: BotAutonomyCallItem): { label: string; raw: string | null } => {
			const clean = call.name.trim().toLowerCase();
			const exactKey = CALL_NAME_LABEL_KEYS[clean];
			if (exactKey) {
				return { label: t(exactKey as Parameters<typeof t>[0]), raw: call.name };
			}
			if (clean.startsWith("evolution:")) {
				const evoKind = clean.slice("evolution:".length);
				const kindKey = EVO_KIND_KEYS[evoKind];
				const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : evoKind;
				return { label: t("bots.autonomy.callName.evolutionItem", { kind: kindLabel }), raw: call.name };
			}
			return { label: call.name, raw: null };
		},
		[t],
	);

	const formatHostLabel = useCallback(
		(snap: BotAutonomySnapshot): string =>
			resolveActiveHostDisplayName({
				hostMode: snap.hostMode,
				connectionBaseUrl: connectionUrl,
				savedRemoteHosts,
				localHostName: localHostProfile.name,
				localFallback: t("bots.autonomy.hostLocal"),
				dockerFallback: t("bots.autonomy.hostLocalDocker"),
				remoteFallback:
					snap.hostBackend === "docker" ? t("bots.autonomy.hostRemoteDocker") : t("bots.autonomy.hostRemote"),
			}),
		[connectionUrl, savedRemoteHosts, localHostProfile.name, t],
	);

	const handleTriggerTrack = async (track: BotAutonomyTrackStatus) => {
		if (!track.botId || track.running || triggeringTrack || isRemoteDisconnected) return;
		setTriggeringTrack(track.track);
		setActionError(null);
		try {
			const res = await triggerBackgroundTrack(track.botId, track.track);
			if (!res.ok && mountedRef.current) {
				setActionError(res.error ?? t("bots.error.generic"));
			} else if (mountedRef.current) {
				setJustTriggeredTrack(track.track);
				refresh({ silent: true });
				const refreshTimer = window.setTimeout(() => {
					pendingTimersRef.current.delete(refreshTimer);
					if (mountedRef.current) refresh({ silent: true });
				}, 1_200);
				pendingTimersRef.current.add(refreshTimer);
				const clearBadgeTimer = window.setTimeout(() => {
					pendingTimersRef.current.delete(clearBadgeTimer);
					if (mountedRef.current) {
						setJustTriggeredTrack(prev => (prev === track.track ? null : prev));
					}
				}, 3_200);
				pendingTimersRef.current.add(clearBadgeTimer);
			}
		} catch (err) {
			if (mountedRef.current) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (mountedRef.current) {
				setTriggeringTrack(null);
			}
		}
	};

	const handleCloseWait = useCallback(
		async (waitId: string) => {
			if (isRemoteDisconnected || closingWaitIdsRef.current.has(waitId)) return;
			closingWaitIdsRef.current.add(waitId);
			setClosingWaitIds(prev => ({ ...prev, [waitId]: true }));
			setActionError(null);
			try {
				await closeAgentWait(waitId);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				closingWaitIdsRef.current.delete(waitId);
				if (mountedRef.current) {
					setClosingWaitIds(prev => {
						if (!(waitId in prev)) return prev;
						const next = { ...prev };
						delete next[waitId];
						return next;
					});
				}
			}
		},
		[closeAgentWait, isRemoteDisconnected],
	);

	const jumpToRun = (targetBotId: string | null, groupId: string | null, runId: string | null) => {
		if (!runId) return;
		if (groupId) {
			requestJumpToRun({ kind: "group", id: groupId }, runId);
			onClose?.();
			return;
		}
		if (targetBotId) {
			requestJumpToRun({ kind: "bot", id: targetBotId }, runId);
			onClose?.();
		}
	};

	const combinedError = actionError ?? storeError;

	if (!snapshot && loading) {
		return (
			<div className="omp-bot-card flex items-center justify-center gap-2 px-4 py-8 text-omp-xs text-(--omp-muted)">
				<RefreshCw size={14} className="animate-spin text-(--omp-accent)" />
				<span>{t("bots.autonomy.loading")}</span>
			</div>
		);
	}

	if (!snapshot) {
		return (
			<div className="flex flex-col gap-2">
				<BotActionError message={combinedError} onDismiss={() => setActionError(null)} />
				<div className="omp-bot-card flex flex-col items-center gap-2 px-4 py-8 text-center">
					<Cpu size={20} className="text-(--omp-dim)" />
					<div className="text-omp-xs font-medium text-(--omp-text-secondary)">
						{t("bots.autonomy.unavailable")}
					</div>
					<Button
						size="sm"
						variant="ghost"
						disabled={isRemoteDisconnected}
						onClick={() => refresh({ silent: false, forceRefresh: true })}
					>
						<RefreshCw size={12} />
						<span>{t("bots.autonomy.refresh")}</span>
					</Button>
				</div>
			</div>
		);
	}

	const brainCommits = snapshot.brainCommits ?? [];
	const precheckSkips24h = snapshot.precheckZeroTokenSkips24h ?? 0;
	const pendingDeferred = snapshot.subconscious.pendingDeferred ?? [];
	const pendingHumanRequests = snapshot.subconscious.pendingHumanRequests ?? [];
	const pendingTotal = snapshot.subconscious.pendingDeferredCount + snapshot.subconscious.pendingHumanRequestsCount;
	const hasAlerts = quarantinedExtensions.length > 0 || circuitBrokenTracks.length > 0 || erroredServices.length > 0;

	const hasEvolutionData = snapshot.extensions.length > 0 || snapshot.evolutions.length > 0 || brainCommits.length > 0;
	const hasBotLabData = snapshot.labServices.length > 0 || snapshot.labScripts.length > 0;
	const hasSubconsciousItems =
		pendingDeferred.length > 0 ||
		pendingHumanRequests.length > 0 ||
		snapshot.subconscious.openLoops.length > 0 ||
		snapshot.subconscious.innerThoughts.length > 0;

	const evolutionOpen = sectionOverrides.evolution ?? (hasEvolutionData || quarantinedExtensions.length > 0);
	const botLabOpen = sectionOverrides.botLab ?? (hasBotLabData || erroredServices.length > 0);
	const perceptionOpen = sectionOverrides.perception ?? false;
	const subconsciousOpen = sectionOverrides.subconscious ?? pendingTotal > 0;

	const execModeKey = EXEC_MODE_KEYS[snapshot.executive.autonomyTrack];
	const execModeLabel = execModeKey ? t(execModeKey as Parameters<typeof t>[0]) : snapshot.executive.autonomyTrack;

	return (
		<div className="flex flex-col gap-3" data-testid="bot-autonomy-monitor">
			<BotActionError message={combinedError} onDismiss={() => setActionError(null)} />

			{/* Top Alert Banner (surfaces Watchdog quarantines, circuit-broken tracks, and errored BotLab daemons first) */}
			{hasAlerts && (
				<section
					data-testid="autonomy-alert-banner"
					className="rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) p-2.5 text-omp-xxs text-(--omp-error)"
				>
					<div className="flex items-center gap-1.5 font-semibold">
						<ShieldAlert size={13} className="shrink-0" />
						<span>{t("bots.autonomy.alertBannerTitle")}</span>
					</div>
					<div className="mt-1 flex flex-col gap-1">
						{quarantinedExtensions.map(ext => (
							<div key={`${ext.kind}:${ext.slug}`} className="break-words">
								• {t("bots.autonomy.alertQuarantined", { slug: ext.slug })}
								{ext.quarantineReason ? ` — ${ext.quarantineReason}` : ""}
							</div>
						))}
						{circuitBrokenTracks.map(tr => (
							<div key={tr.track} className="break-words">
								•{" "}
								{t("bots.autonomy.alertCircuitBroken", {
									track: t(`bots.autonomy.track.${tr.track}` as Parameters<typeof t>[0]),
									count: tr.consecutiveFailures,
								})}
							</div>
						))}
						{erroredServices.map(svc => (
							<div key={`${svc.botId ?? "host"}:${svc.name}`} className="break-words">
								• {t("bots.autonomy.alertServiceError", { name: svc.name, error: svc.lastError ?? "" })}
							</div>
						))}
					</div>
				</section>
			)}

			{/* Overview strip */}
			<section className="omp-bot-card p-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5">
						<Cpu size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="text-omp-xs font-semibold text-(--omp-text)">
							{t("bots.autonomy.overviewTitle")}
						</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
							{formatHostLabel(snapshot)}
						</span>
					</div>
					<div className="flex items-center gap-1">
						{botId && (
							<div className="flex items-center rounded-md border border-(--omp-border-muted) p-0.5">
								<button
									type="button"
									aria-pressed={scopeMode === "all"}
									onClick={() => setScopeMode("all")}
									className={cx(
										"rounded px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
										scopeMode === "all"
											? "bg-(--omp-selected-bg) text-(--omp-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)",
									)}
								>
									{t("bots.autonomy.scopeAll")}
								</button>
								<button
									type="button"
									aria-pressed={scopeMode === "bot"}
									onClick={() => setScopeMode("bot")}
									className={cx(
										"rounded px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
										scopeMode === "bot"
											? "bg-(--omp-selected-bg) text-(--omp-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)",
									)}
								>
									{t("bots.autonomy.scopeCurrent")}
								</button>
							</div>
						)}
						<button
							type="button"
							disabled={loading || isRemoteDisconnected}
							title={t("bots.autonomy.refresh")}
							aria-label={t("bots.autonomy.refresh")}
							onClick={() => refresh({ silent: false, forceRefresh: true })}
							className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-50"
						>
							<RefreshCw size={12} className={cx(loading && "animate-spin")} />
						</button>
					</div>
				</div>

				<div className="mt-2 flex flex-wrap items-center gap-1.5 text-omp-xxs">
					<span
						className={cx(
							"rounded-full px-2 py-0.5 font-medium",
							snapshot.executive.enabled
								? "bg-(--omp-success-dim) text-(--omp-success)"
								: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{snapshot.executive.enabled
							? t("bots.autonomy.modeActive", { mode: execModeLabel })
							: t("bots.autonomy.modePaused")}
					</span>
					<span
						className={cx(
							"rounded-full px-2 py-0.5 font-medium",
							snapshot.executive.shadowAdvisorEnabled
								? "bg-(--omp-accent-dim) text-(--omp-accent)"
								: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{snapshot.executive.shadowAdvisorEnabled
							? t("bots.autonomy.advisorOn", { rounds: snapshot.executive.shadowAdvisorMaxRounds })
							: t("bots.autonomy.advisorOff")}
					</span>
					<span
						title={snapshot.executive.quietHoursRange}
						className={cx(
							"rounded-full px-2 py-0.5 font-medium",
							snapshot.executive.inQuietHours
								? "bg-(--omp-warning-dim) text-(--omp-warning)"
								: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{snapshot.executive.inQuietHours
							? t("bots.autonomy.quietActive")
							: snapshot.executive.quietHoursEnabled
								? t("bots.autonomy.quietScheduled")
								: t("bots.autonomy.quietOff")}
					</span>
				</div>

				{/* Always 2x2 grid so tiles stay roomy inside the 360px inspector drawer */}
				<div className="mt-2.5 grid grid-cols-2 gap-1.5 text-omp-xxs">
					<div className="omp-bot-surface-subtle px-2.5 py-1.5">
						<div className="text-(--omp-dim)">{t("bots.autonomy.statLoops")}</div>
						<div className="mt-0.5 flex items-baseline gap-1 font-mono font-semibold text-(--omp-text) tabular-nums">
							<span>{snapshot.subconscious.activeLoopsCount}</span>
							{snapshot.subconscious.overdueLoopsCount > 0 && (
								<span className="text-(--omp-warning)">
									({t("bots.autonomy.overdueCount", { count: snapshot.subconscious.overdueLoopsCount })})
								</span>
							)}
						</div>
					</div>
					<div className="omp-bot-surface-subtle px-2.5 py-1.5">
						<div className="text-(--omp-dim)">{t("bots.autonomy.statThoughts")}</div>
						<div className="mt-0.5 font-mono font-semibold text-(--omp-text) tabular-nums">
							{snapshot.subconscious.pendingThoughtsCount}
						</div>
					</div>
					<div className="omp-bot-surface-subtle px-2.5 py-1.5">
						<div className="text-(--omp-dim)">{t("bots.autonomy.statServices")}</div>
						<div className="mt-0.5 font-mono font-semibold text-(--omp-text) tabular-nums">
							{runningServicesCount}/{snapshot.labServices.length}
						</div>
					</div>
					<button
						type="button"
						disabled={pendingTotal === 0}
						onClick={() => {
							setSectionOverrides(prev => ({ ...prev, subconscious: true }));
							subconsciousSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
						}}
						className={cx(
							"omp-bot-surface-subtle px-2.5 py-1.5 text-left transition-colors",
							pendingTotal > 0 ? "cursor-pointer hover:bg-(--omp-selected-bg)" : "cursor-default",
						)}
					>
						<div className="text-(--omp-dim)">{t("bots.autonomy.statPending")}</div>
						<div
							className={cx(
								"mt-0.5 font-mono font-semibold tabular-nums",
								pendingTotal > 0 ? "text-(--omp-warning)" : "text-(--omp-text)",
							)}
						>
							{pendingTotal}
						</div>
					</button>
				</div>

				{/* Compact 0-token precheck skip telemetry strip (M8) */}
				<div
					data-autonomy-precheck-skips=""
					className="omp-bot-surface-subtle mt-1.5 flex items-center justify-between gap-2 px-2.5 py-1.5 text-omp-xxs"
				>
					<span className="flex min-w-0 items-center gap-1.5 text-(--omp-dim)">
						<Zap
							size={11}
							className={cx("shrink-0", precheckSkips24h > 0 ? "text-(--omp-success)" : "text-(--omp-dim)")}
						/>
						<span className="truncate">{t("bots.autonomy.precheckSkips24h")}</span>
					</span>
					<span
						data-precheck-skip-count={String(precheckSkips24h)}
						className={cx(
							"shrink-0 font-mono font-semibold tabular-nums",
							precheckSkips24h > 0 ? "text-(--omp-success)" : "text-(--omp-muted)",
						)}
					>
						{precheckSkips24h}
					</span>
				</div>

				{snapshot.partial && (
					<div className="mt-2 flex items-center gap-1.5 rounded-md bg-(--omp-warning-dim) px-2 py-1 text-omp-xxs text-(--omp-warning)">
						<AlertTriangle size={11} className="shrink-0" />
						<span>{t("bots.autonomy.partialNotice")}</span>
					</div>
				)}
			</section>

			{/* Active Persistent Async Waits (M8) */}
			<section className="omp-bot-card p-3" data-autonomy-waits="">
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Hourglass size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.autonomy.waitsTitle")}</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted) tabular-nums">
							{activeWaits.length}
						</span>
					</div>
				</div>

				{activeWaits.length === 0 ? (
					<div className="mt-1.5 text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.waitsEmpty")}</div>
				) : (
					<div className="mt-2 flex flex-col gap-1.5">
						{activeWaits.map(wait => {
							const botLabel = botNameById.get(wait.botId) ?? wait.botId;
							const isClosing = Boolean(closingWaitIds[wait.id]);
							return (
								<div
									key={wait.id}
									data-agent-wait-id={wait.id}
									className="omp-bot-surface-subtle px-2.5 py-2 text-omp-xxs"
								>
									<div className="flex items-start justify-between gap-2">
										<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
											<span className="max-w-[110px] truncate rounded bg-(--omp-selected-bg) px-1.5 py-0.5 font-medium text-(--omp-text)">
												{botLabel}
											</span>
											<span
												className={cx(
													"rounded-full px-1.5 py-0.5 font-medium",
													waitSourceTone(wait.wakeSource),
												)}
											>
												{t(`bots.autonomy.waitSource.${wait.wakeSource}` as Parameters<typeof t>[0])}
											</span>
											{wait.wakeCount > 0 && (
												<span className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 font-mono text-(--omp-accent) tabular-nums">
													{t("bots.autonomy.waitWakeCount", { count: wait.wakeCount })}
												</span>
											)}
										</div>
										<button
											type="button"
											data-close-agent-wait={wait.id}
											disabled={isClosing || isRemoteDisconnected}
											aria-label={t("bots.autonomy.waitClose")}
											title={t("bots.autonomy.waitClose")}
											onClick={() => void handleCloseWait(wait.id)}
											className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:border-(--omp-error)/40 hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
										>
											<X size={10} className="shrink-0" />
											<span>{t("bots.autonomy.waitClose")}</span>
										</button>
									</div>

									<div className="mt-1 break-words font-medium text-(--omp-text)">{wait.requestSummary}</div>
									{wait.note.trim() && (
										<div title={wait.note} className="mt-0.5 line-clamp-2 break-words text-(--omp-muted)">
											{wait.note}
										</div>
									)}

									{(wait.expiresAt !== null || wait.webhookTokenPreview) && (
										<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-(--omp-dim)">
											{wait.expiresAt !== null && (
												<span
													title={formatBotExactDateTime(wait.expiresAt)}
													className="inline-flex items-center gap-0.5 font-mono tabular-nums"
												>
													<Clock3 size={10} className="shrink-0" />
													{t("bots.autonomy.waitExpiresIn", {
														time: formatRelativeFuture(wait.expiresAt, liveNow),
													})}
												</span>
											)}
											{wait.webhookTokenPreview && (
												<span className="truncate font-mono">{wait.webhookTokenPreview}</span>
											)}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</section>

			{/* 1. Four Subconscious Tracks */}
			<section className="omp-bot-card p-3">
				<div className="mb-2 flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Activity size={13} className="text-(--omp-accent)" />
						<span>{t("bots.autonomy.tracksTitle")}</span>
					</div>
					<span
						title={formatBotExactDateTime(snapshot.collectedAt)}
						className="text-omp-xxs tabular-nums text-(--omp-dim)"
					>
						{formatBotMessageTimestamp(snapshot.collectedAt, liveNow, timeLabels)}
					</span>
				</div>
				<div className="flex flex-col gap-1.5">
					{snapshot.tracks.map(track => {
						const badge = trackBadge(track);
						const last = track.lastRun;
						const lastSteps = track.lastRunSteps ?? [];
						const canExpand = Boolean(last?.error || lastSteps.length > 0);
						const expanded = Boolean(expandedTracks[track.track]);
						const usage = last ? formatCostAndTokens(last.inputTokens + last.outputTokens, last.costUsd) : null;
						const isTriggering = triggeringTrack === track.track;
						const wasJustTriggered = justTriggeredTrack === track.track;
						const canJump = Boolean(last && hasChatMessageForRun(track.botId, null, last.id));
						return (
							<div
								key={track.track}
								data-autonomy-track={track.track}
								className="omp-bot-surface-subtle overflow-hidden text-omp-xs"
							>
								<div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
									<button
										type="button"
										disabled={!canExpand}
										aria-expanded={canExpand ? expanded : undefined}
										onClick={() => {
											if (!canExpand) return;
											setExpandedTracks(prev => ({ ...prev, [track.track]: !prev[track.track] }));
										}}
										className={cx(
											"flex min-w-0 flex-1 items-start gap-1 text-left",
											canExpand ? "cursor-pointer" : "cursor-default",
										)}
									>
										{canExpand &&
											(expanded ? (
												<ChevronDown size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
											) : (
												<ChevronRight size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
											))}
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="font-medium text-(--omp-text)">
													{t(`bots.autonomy.track.${track.track}` as Parameters<typeof t>[0])}
												</span>
												{track.botName && (
													<span className="truncate text-omp-xxs text-(--omp-dim)">· {track.botName}</span>
												)}
												<span
													className={cx("rounded-full px-1.5 py-0.5 text-omp-xxs font-medium", badge.tone)}
												>
													{t(badge.key)}
												</span>
												{wasJustTriggered && !track.running && (
													<span className="inline-flex items-center gap-0.5 rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
														<Check size={9} />
														{t("bots.autonomy.triggered")}
													</span>
												)}
												{track.consecutiveFailures > 0 && (
													<span className="rounded-full bg-(--omp-error-dim) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-error) tabular-nums">
														{t("bots.autonomy.failuresCount", { count: track.consecutiveFailures })}
													</span>
												)}
											</div>
											<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
												{last ? (
													<>
														<span title={formatBotExactDateTime(last.startedAt ?? last.createdAt)}>
															{t("bots.autonomy.lastRun", {
																time: formatBotMessageTimestamp(
																	last.startedAt ?? last.createdAt,
																	liveNow,
																	timeLabels,
																),
															})}
														</span>
														<span
															className={cx(
																"font-medium",
																last.state === "failed"
																	? "text-(--omp-error)"
																	: last.state === "succeeded"
																		? "text-(--omp-success)"
																		: "text-(--omp-accent)",
															)}
														>
															{t(`bots.runState.${last.state}` as Parameters<typeof t>[0])}
														</span>
														{last.durationMs !== null && (
															<span className="font-mono tabular-nums text-(--omp-muted)">
																{formatDurationMs(last.durationMs)}
															</span>
														)}
														{lastSteps.length > 0 && (
															<span className="tabular-nums text-(--omp-text-secondary)">
																{t("bots.activity.stepsCount", { count: lastSteps.length })}
															</span>
														)}
														{usage && (
															<span className="font-mono tabular-nums text-(--omp-muted)">{usage}</span>
														)}
														{last.model && <span className="truncate font-mono">{last.model}</span>}
													</>
												) : (
													<span>{t("bots.autonomy.neverRun")}</span>
												)}
												{track.nextRunAt !== null && track.enabled && !track.circuitBroken && (
													<span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-(--omp-muted)">
														<Clock3 size={10} />
														{track.nextRunAt <= liveNow
															? t("bots.autonomy.dueSoon")
															: t("bots.autonomy.nextIn", {
																	time: formatRelativeFuture(track.nextRunAt, liveNow),
																})}
													</span>
												)}
											</div>
											{last?.error && !expanded && (
												<div className="mt-1 line-clamp-2 rounded bg-(--omp-error-dim) px-1.5 py-1 text-omp-xxs text-(--omp-error)">
													{last.error}
												</div>
											)}
										</div>
									</button>
									<div className="flex shrink-0 items-center gap-1">
										<button
											type="button"
											disabled={!track.botId || track.running || isTriggering || isRemoteDisconnected}
											title={t("bots.autonomy.runTrackNow")}
											aria-label={`${t("bots.autonomy.runTrackNow")}: ${track.track}`}
											onClick={() => void handleTriggerTrack(track)}
											className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-40"
										>
											{isTriggering || track.running ? (
												<RefreshCw size={11} className="animate-spin" />
											) : (
												<Play size={11} />
											)}
										</button>
										{canJump && last && track.botId && (
											<button
												type="button"
												title={t("bots.jumpToChat")}
												aria-label={t("bots.jumpToChat")}
												onClick={() => jumpToRun(track.botId, null, last.id)}
												className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent)"
											>
												<ArrowUpRight size={11} />
											</button>
										)}
									</div>
								</div>
								{canExpand && expanded && (
									<div className="flex flex-col gap-1.5 border-t border-(--omp-border-muted) px-2.5 py-2">
										{last?.error && (
											<div className="rounded-md bg-(--omp-error-dim) px-2 py-1.5 font-mono text-omp-xxs whitespace-pre-wrap break-words text-(--omp-error)">
												{last.error}
											</div>
										)}
										{lastSteps.length > 0 && <ToolRunGroup steps={lastSteps} embedded />}
									</div>
								)}
							</div>
						);
					})}
				</div>
			</section>

			{/* 2. Autonomous Calls & Invocations Timeline */}
			<section className="omp-bot-card p-3">
				<div className="mb-2 flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Sparkles size={13} className="text-(--omp-accent)" />
						<span>{t("bots.autonomy.callsTitle")}</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted) tabular-nums">
							{filteredCalls.length}
						</span>
					</div>
				</div>

				<div className="mb-2 flex flex-wrap items-center gap-1">
					{CALL_CATEGORIES.map(cat => {
						const count = cat === "all" ? snapshot.recentCalls.length : (categoryCounts[cat] ?? 0);
						if (cat !== "all" && count === 0) return null;
						return (
							<button
								key={cat}
								type="button"
								aria-pressed={categoryFilter === cat}
								onClick={() => {
									setCategoryFilter(cat);
									setShowAllCalls(false);
								}}
								className={cx(
									"rounded-md px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
									categoryFilter === cat
										? "bg-(--omp-selected-bg) text-(--omp-text)"
										: "text-(--omp-muted) hover:text-(--omp-text)",
								)}
							>
								{t(`bots.autonomy.cat.${cat}` as Parameters<typeof t>[0])}
								{count > 0 && <span className="ml-1 font-mono tabular-nums opacity-70">{count}</span>}
							</button>
						);
					})}
				</div>

				{visibleCalls.length === 0 ? (
					<div className="py-3 text-center text-omp-xs text-(--omp-muted)">{t("bots.autonomy.noCalls")}</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{visibleCalls.map((call: BotAutonomyCallItem) => {
							const expanded = Boolean(expandedCalls[call.id]);
							const hasDetail = Boolean(call.detail);
							const usage = formatCostAndTokens(call.tokens, call.costUsd);
							const display = formatCallDisplayName(call);
							const canJump = hasChatMessageForRun(call.botId, call.groupId, call.runId);
							return (
								<div key={call.id} className="omp-bot-surface-subtle overflow-hidden text-omp-xs">
									<div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
										<button
											type="button"
											disabled={!hasDetail}
											aria-expanded={hasDetail ? expanded : undefined}
											onClick={() => {
												if (!hasDetail) return;
												setExpandedCalls(prev => ({ ...prev, [call.id]: !prev[call.id] }));
											}}
											className={cx(
												"flex min-w-0 flex-1 items-start gap-1 text-left",
												hasDetail ? "cursor-pointer" : "cursor-default",
											)}
										>
											{hasDetail ? (
												expanded ? (
													<ChevronDown size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
												) : (
													<ChevronRight size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
												)
											) : null}
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span
														className={cx(
															"rounded px-1.5 py-0.5 text-omp-xxs font-medium",
															categoryTone(call.category),
														)}
													>
														{t(`bots.autonomy.cat.${call.category}` as Parameters<typeof t>[0])}
													</span>
													<span className="truncate text-omp-xxs font-semibold text-(--omp-text)">
														{display.label}
													</span>
													{display.raw && (
														<span className="truncate font-mono text-omp-xxs text-(--omp-dim)">
															{display.raw}
														</span>
													)}
													{call.botName && (
														<span className="truncate text-omp-xxs text-(--omp-dim)">
															· {call.botName}
														</span>
													)}
												</div>
												{call.summary && (
													<div className="mt-0.5 line-clamp-2 break-words text-omp-xxs text-(--omp-text-secondary)">
														{call.summary}
													</div>
												)}
												<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
													<span title={formatBotExactDateTime(call.startedAt)} className="tabular-nums">
														{formatBotMessageTimestamp(call.startedAt, liveNow, timeLabels)}
													</span>
													{call.durationMs !== null && (
														<span className="font-mono tabular-nums text-(--omp-muted)">
															{formatDurationMs(call.durationMs)}
														</span>
													)}
													{usage && (
														<span className="font-mono tabular-nums text-(--omp-muted)">{usage}</span>
													)}
												</div>
											</div>
										</button>
										<div className="flex shrink-0 items-center gap-1">
											<span
												className={cx(
													"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
													callStatusTone(call.status),
												)}
											>
												{t(`bots.autonomy.callStatus.${call.status}` as Parameters<typeof t>[0])}
											</span>
											{canJump && (
												<button
													type="button"
													title={t("bots.jumpToChat")}
													aria-label={t("bots.jumpToChat")}
													onClick={() => jumpToRun(call.botId, call.groupId, call.runId)}
													className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent)"
												>
													<ArrowUpRight size={11} />
												</button>
											)}
										</div>
									</div>
									{hasDetail && expanded && (
										<div className="border-t border-(--omp-border-muted) px-2.5 py-1.5 font-mono text-omp-xxs whitespace-pre-wrap break-words text-(--omp-muted)">
											{call.detail}
										</div>
									)}
								</div>
							);
						})}

						{filteredCalls.length > INITIAL_CALLS_LIMIT && (
							<button
								type="button"
								onClick={() => setShowAllCalls(prev => !prev)}
								className="mt-0.5 w-full rounded-lg border border-(--omp-border-muted) py-1 text-center text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								{showAllCalls
									? t("bots.autonomy.showLessCalls")
									: t("bots.autonomy.showMoreCalls", {
											count: Math.min(filteredCalls.length, 60) - INITIAL_CALLS_LIMIT,
										})}
							</button>
						)}
					</div>
				)}
			</section>

			{/* 3. Collapsible Self-Evolution: Extensions/MCPs + Evolution Ledger + BrainFS Commits */}
			<section className="omp-bot-card p-3">
				<button
					type="button"
					aria-expanded={evolutionOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, evolution: !evolutionOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{evolutionOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<Puzzle size={13} className="shrink-0 text-(--omp-warning)" />
						<span className="truncate">{t("bots.autonomy.evolutionTitle")}</span>
					</div>
					<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
						{snapshot.extensions.length} · {snapshot.evolutions.length}
						{brainCommits.length > 0 ? ` · ${brainCommits.length}` : ""}
					</span>
				</button>

				{evolutionOpen && (
					<div className="mt-2.5 flex flex-col gap-2.5">
						{/* Self-Extend forged extensions & MCPs */}
						<div>
							<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
								<span>{t("bots.autonomy.extensionsSubtitle")}</span>
								<span className="font-mono tabular-nums">{snapshot.extensions.length}</span>
							</div>
							{snapshot.extensions.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noExtensions")}</div>
							) : (
								<div className="flex flex-col gap-1">
									{snapshot.extensions.map((ext: BotManagedExtensionInfo) => (
										<div
											key={`${ext.kind}:${ext.slug}`}
											className="omp-bot-surface-subtle px-2.5 py-1.5 text-omp-xxs"
										>
											<div className="flex items-center justify-between gap-2">
												<div className="flex min-w-0 items-center gap-1.5">
													<span className="rounded bg-(--omp-selected-bg) px-1 py-0.5 font-mono uppercase text-(--omp-dim)">
														{ext.kind}
													</span>
													<span className="truncate font-mono font-semibold text-(--omp-text)">
														{ext.slug}
													</span>
												</div>
												<span
													className={cx(
														"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
														ext.quarantined
															? "bg-(--omp-error-dim) text-(--omp-error)"
															: ext.enabled
																? "bg-(--omp-success-dim) text-(--omp-success)"
																: "bg-(--omp-selected-bg) text-(--omp-muted)",
													)}
												>
													{ext.quarantined
														? t("bots.autonomy.extQuarantined")
														: ext.enabled
															? t("bots.autonomy.extEnabled")
															: t("bots.autonomy.extDisabled")}
												</span>
											</div>
											{ext.description && (
												<div className="mt-0.5 truncate text-(--omp-muted)">{ext.description}</div>
											)}
											{ext.quarantined && ext.quarantineReason && (
												<div className="mt-1 flex items-start gap-1 rounded bg-(--omp-error-dim) px-1.5 py-1 text-(--omp-error)">
													<ShieldAlert size={11} className="mt-0.5 shrink-0" />
													<span className="break-words">{ext.quarantineReason}</span>
												</div>
											)}
										</div>
									))}
								</div>
							)}
						</div>

						{/* Evolution Ledger */}
						<div>
							<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
								<span>{t("bots.autonomy.ledgerSubtitle")}</span>
								<span className="font-mono tabular-nums">{snapshot.evolutions.length}</span>
							</div>
							{snapshot.evolutions.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noEvolutions")}</div>
							) : (
								<div className="flex flex-col gap-1">
									{snapshot.evolutions.slice(0, 15).map(entry => {
										const kindKey = EVO_KIND_KEYS[entry.kind];
										const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : entry.kind;
										return (
											<div key={entry.id} className="omp-bot-surface-subtle px-2.5 py-1.5 text-omp-xxs">
												<div className="flex items-center justify-between gap-2">
													<div className="flex min-w-0 items-center gap-1.5">
														<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-(--omp-dim)">
															{kindLabel}
														</span>
														<span className="truncate font-medium text-(--omp-text)">{entry.target}</span>
													</div>
													<span
														className={cx(
															"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
															evolutionStatusTone(entry.status),
														)}
													>
														{t(`bots.autonomy.evoStatus.${entry.status}` as Parameters<typeof t>[0])}
													</span>
												</div>
												{entry.hypothesis && (
													<div className="mt-0.5 break-words text-(--omp-text-secondary)">
														{entry.hypothesis}
													</div>
												)}
												{entry.outcomeNote && (
													<div className="mt-0.5 break-words text-(--omp-muted)">
														→ {entry.outcomeNote}
													</div>
												)}
												<div className="mt-0.5 flex items-center gap-2 text-(--omp-dim)">
													<span title={formatBotExactDateTime(entry.createdAt)}>
														{formatBotMessageTimestamp(entry.createdAt, liveNow, timeLabels)}
													</span>
													{entry.commitSha && (
														<span className="font-mono">{entry.commitSha.slice(0, 8)}</span>
													)}
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{/* BrainFS self-edit commits */}
						{brainCommits.length > 0 && (
							<div>
								<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
									<span className="flex items-center gap-1">
										<GitCommitHorizontal size={11} />
										{t("bots.autonomy.brainCommitsSubtitle")}
									</span>
									<span className="font-mono tabular-nums">{brainCommits.length}</span>
								</div>
								<div className="flex flex-col gap-1">
									{brainCommits.slice(0, 6).map(commit => (
										<div key={commit.sha} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
											<div className="flex items-center justify-between gap-2">
												<span className="truncate font-medium text-(--omp-text)">{commit.message}</span>
												<span className="shrink-0 font-mono text-(--omp-dim)">{commit.shortSha}</span>
											</div>
											{commit.files && commit.files.length > 0 && (
												<div className="mt-0.5 truncate font-mono text-(--omp-muted)">
													{commit.files.slice(0, 3).join(", ")}
													{commit.files.length > 3 ? ` +${commit.files.length - 3}` : ""}
												</div>
											)}
										</div>
									))}
								</div>
							</div>
						)}
					</div>
				)}
			</section>

			{/* 4. Collapsible BotLab Managed Services & Forged Scripts */}
			<section className="omp-bot-card p-3">
				<button
					type="button"
					aria-expanded={botLabOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, botLab: !botLabOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{botLabOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<FlaskConical size={13} className="shrink-0 text-(--omp-success)" />
						<span className="truncate">{t("bots.autonomy.botLabTitle")}</span>
					</div>
					<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
						{t("bots.autonomy.botLabSummary", {
							services: snapshot.labServices.length,
							scripts: snapshot.labScripts.length,
						})}
					</span>
				</button>

				{botLabOpen && (
					<div className="mt-2.5">
						{snapshot.labServices.length === 0 ? (
							<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noServices")}</div>
						) : (
							<div className="flex flex-col gap-1.5">
								{snapshot.labServices.map(svc => {
									const key = `${svc.botId ?? "host"}:${svc.name}`;
									const logsOpen = Boolean(expandedServiceLogs[key]);
									const hasLogs = svc.recentLogs.length > 0;
									return (
										<div key={key} className="omp-bot-surface-subtle overflow-hidden text-omp-xxs">
											<div className="flex items-start justify-between gap-2 px-2.5 py-2">
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-1.5">
														<span
															className={cx(
																"inline-block h-1.5 w-1.5 rounded-full",
																svc.running ? "bg-(--omp-success)" : "bg-(--omp-dim)",
															)}
														/>
														<span className="font-mono font-semibold text-(--omp-text)">{svc.name}</span>
														{svc.pid !== null && (
															<span className="font-mono text-(--omp-dim) tabular-nums">
																PID {svc.pid}
															</span>
														)}
														{svc.restartCount > 0 && (
															<span className="rounded bg-(--omp-warning-dim) px-1 py-0.5 font-mono text-(--omp-warning) tabular-nums">
																↻ {svc.restartCount}
															</span>
														)}
													</div>
													<div className="mt-0.5 truncate font-mono text-(--omp-muted)">
														{svc.scriptPath}
													</div>
													{svc.lastError && (
														<div className="mt-1 rounded bg-(--omp-error-dim) px-1.5 py-0.5 text-(--omp-error)">
															{svc.lastError}
														</div>
													)}
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<span
														className={cx(
															"rounded-full px-1.5 py-0.5 font-medium",
															svc.running
																? "bg-(--omp-success-dim) text-(--omp-success)"
																: "bg-(--omp-selected-bg) text-(--omp-muted)",
														)}
													>
														{svc.running ? t("bots.autonomy.svcRunning") : t("bots.autonomy.svcStopped")}
													</span>
													{hasLogs && (
														<button
															type="button"
															aria-expanded={logsOpen}
															title={t("bots.autonomy.serviceLogs")}
															onClick={() =>
																setExpandedServiceLogs(prev => ({ ...prev, [key]: !prev[key] }))
															}
															className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
														>
															<Terminal size={11} />
														</button>
													)}
												</div>
											</div>
											{hasLogs && logsOpen && (
												<pre
													className="max-h-36 overflow-auto border-t border-(--omp-border-muted) bg-(--omp-bg-primary)/40 px-2.5 py-1.5 font-mono text-omp-xxs leading-relaxed whitespace-pre-wrap break-all text-(--omp-text-secondary)" // surface-ok: recessed service log terminal pane
												>
													{svc.recentLogs.join("\n")}
												</pre>
											)}
										</div>
									);
								})}
							</div>
						)}

						{snapshot.labScripts.length > 0 && (
							<div className="mt-2 border-t border-(--omp-border-muted) pt-2">
								<button
									type="button"
									aria-expanded={showScripts}
									onClick={() => setShowScripts(prev => !prev)}
									className="flex w-full items-center justify-between text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
								>
									<span className="flex items-center gap-1">
										{showScripts ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
										{t("bots.autonomy.scriptsToggle", { count: snapshot.labScripts.length })}
									</span>
								</button>
								{showScripts && (
									<div className="mt-1.5 flex flex-col gap-1">
										{snapshot.labScripts.map(script => (
											<div
												key={script.relPath}
												className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs"
											>
												<div className="min-w-0 flex-1">
													<div className="truncate font-mono text-(--omp-text)">{script.relPath}</div>
													{script.description && (
														<div className="truncate text-(--omp-muted)">{script.description}</div>
													)}
												</div>
												<span className="shrink-0 font-mono text-(--omp-dim) tabular-nums">
													{formatBytes(script.size)}
												</span>
											</div>
										))}
									</div>
								)}
							</div>
						)}
					</div>
				)}
			</section>

			{/* 5. Collapsible Perception (ActivityHub) & Companion Mesh */}
			<section className="omp-bot-card p-3">
				<button
					type="button"
					aria-expanded={perceptionOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, perception: !perceptionOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{perceptionOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<Eye size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.autonomy.perceptionTitle")}</span>
					</div>
					<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
						{onlineSourcesCount}/{snapshot.activityHealth.length} ·{" "}
						{snapshot.companionNodes.filter(n => n.online).length}/{snapshot.companionNodes.length}
					</span>
				</button>

				{perceptionOpen && (
					<div className="mt-2.5">
						{snapshot.activityHealth.length === 0 ? (
							<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noSources")}</div>
						) : (
							<div className="grid grid-cols-2 gap-1 text-omp-xxs">
								{snapshot.activityHealth.map(src => (
									<div
										key={src.source}
										title={src.error ?? src.permissionHint ?? (src.available ? "OK" : "Unavailable")}
										className="omp-bot-surface-subtle flex items-center justify-between gap-1.5 px-2 py-1"
									>
										<div className="flex min-w-0 items-center gap-1.5">
											<span
												className={cx(
													"inline-block h-1.5 w-1.5 shrink-0 rounded-full",
													sourceHealthDot(src),
												)}
											/>
											<span className="truncate font-mono text-(--omp-text-secondary)">{src.source}</span>
										</div>
										{typeof src.itemCount === "number" ? (
											<span className="shrink-0 font-mono text-(--omp-dim) tabular-nums">
												{src.itemCount}
											</span>
										) : src.error ? (
											<span className="shrink-0 text-(--omp-error)">!</span>
										) : null}
									</div>
								))}
							</div>
						)}

						{/* Companion Mesh */}
						<div className="mt-2.5 border-t border-(--omp-border-muted) pt-2">
							<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
								<span className="flex items-center gap-1">
									<Network size={11} />
									{t("bots.autonomy.meshTitle")}
								</span>
								<span className="font-mono tabular-nums">
									{snapshot.companionNodes.filter(n => n.online).length}/{snapshot.companionNodes.length}
								</span>
							</div>
							{snapshot.companionLocalStatus &&
								(snapshot.companionLocalStatus.peers && snapshot.companionLocalStatus.peers.length > 1 ? (
									<div className="mb-1 flex flex-col gap-1" data-autonomy-companion-peers="">
										{snapshot.companionLocalStatus.peers.map(peer => (
											<div
												key={peer.remoteUrl}
												data-autonomy-companion-peer={peer.remoteUrl}
												className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs"
											>
												<span title={peer.remoteUrl} className="truncate text-(--omp-text-secondary)">
													{t("bots.autonomy.localBridge")} ·{" "}
													{resolveRemoteUrlDisplayName(peer.remoteUrl, savedRemoteHosts, peer.remoteUrl)}
												</span>
												<span
													className={cx(
														"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
														peer.connected
															? "bg-(--omp-success-dim) text-(--omp-success)"
															: "bg-(--omp-selected-bg) text-(--omp-muted)",
													)}
												>
													{peer.connected ? t("bots.autonomy.online") : t("bots.autonomy.offline")}
												</span>
											</div>
										))}
									</div>
								) : (
									<div className="omp-bot-surface-subtle mb-1 flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs">
										<span
											title={snapshot.companionLocalStatus.remoteUrl ?? undefined}
											className="truncate text-(--omp-text-secondary)"
										>
											{t("bots.autonomy.localBridge")}
											{snapshot.companionLocalStatus.remoteUrl
												? ` · ${resolveRemoteUrlDisplayName(snapshot.companionLocalStatus.remoteUrl, savedRemoteHosts, snapshot.companionLocalStatus.remoteUrl)}`
												: ""}
										</span>
										<span
											className={cx(
												"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
												snapshot.companionLocalStatus.connected
													? "bg-(--omp-success-dim) text-(--omp-success)"
													: "bg-(--omp-selected-bg) text-(--omp-muted)",
											)}
										>
											{snapshot.companionLocalStatus.connected
												? t("bots.autonomy.online")
												: t("bots.autonomy.offline")}
										</span>
									</div>
								))}
							{snapshot.companionNodes.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noNodes")}</div>
							) : (
								<div className="flex flex-col gap-1">
									{snapshot.companionNodes.map(node => (
										<div
											key={node.deviceId}
											className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs"
										>
											<div className="min-w-0 flex-1">
												<span className="font-medium text-(--omp-text)">{node.hostname}</span>
												<span className="ml-1.5 font-mono text-(--omp-dim)">{node.platform}</span>
											</div>
											<span
												className={cx(
													"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
													node.online
														? "bg-(--omp-success-dim) text-(--omp-success)"
														: "bg-(--omp-selected-bg) text-(--omp-muted)",
												)}
											>
												{node.online ? t("bots.autonomy.online") : t("bots.autonomy.offline")}
											</span>
										</div>
									))}
								</div>
							)}
						</div>
					</div>
				)}
			</section>

			{/* 6. Collapsible Subconscious Queue (Pending Confirmations, Open Loops & Inner Thoughts) */}
			{hasSubconsciousItems && (
				<section ref={subconsciousSectionRef} className="omp-bot-card p-3">
					<button
						type="button"
						aria-expanded={subconsciousOpen}
						onClick={() => setSectionOverrides(prev => ({ ...prev, subconscious: !subconsciousOpen }))}
						className="flex w-full items-center justify-between gap-2 text-left"
					>
						<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
							{subconsciousOpen ? (
								<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
							) : (
								<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
							)}
							<Brain size={13} className="shrink-0 text-(--omp-accent)" />
							<span className="truncate">
								{t("bots.autonomy.subconsciousToggle", {
									loops: snapshot.subconscious.activeLoopsCount,
									thoughts: snapshot.subconscious.pendingThoughtsCount,
								})}
							</span>
						</div>
						{pendingTotal > 0 && (
							<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 font-mono text-omp-xxs font-medium text-(--omp-warning) tabular-nums">
								{pendingTotal}
							</span>
						)}
					</button>

					{subconsciousOpen && (
						<div className="mt-2.5 flex flex-col gap-1.5">
							{pendingDeferred.map(item => (
								<div key={item.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
									<div className="flex items-center justify-between gap-2">
										<span className="truncate font-medium text-(--omp-text)">{item.title}</span>
										<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-(--omp-warning)">
											{t("bots.autonomy.pendingDeferredTag")}
										</span>
									</div>
									{item.actionSummary && (
										<div className="mt-0.5 line-clamp-2 text-(--omp-muted)">{item.actionSummary}</div>
									)}
								</div>
							))}
							{pendingHumanRequests.map(req => (
								<div key={req.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
									<div className="flex items-center justify-between gap-2">
										<span className="truncate font-medium text-(--omp-text)">{req.title}</span>
										<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-(--omp-warning)">
											{t("bots.autonomy.pendingHumanTag")}
										</span>
									</div>
									{req.reason && <div className="mt-0.5 line-clamp-2 text-(--omp-muted)">{req.reason}</div>}
								</div>
							))}
							{snapshot.subconscious.openLoops.map(loop => {
								const overdue = loop.nextCheckAt !== null && loop.nextCheckAt <= liveNow;
								const kindKey = LOOP_KIND_KEYS[loop.kind];
								const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : loop.kind;
								return (
									<div key={loop.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
										<div className="flex items-center justify-between gap-2">
											<span className="truncate font-medium text-(--omp-text)">{loop.topic}</span>
											<span
												className={cx(
													"shrink-0 rounded-full px-1.5 py-0.5",
													overdue
														? "bg-(--omp-warning-dim) text-(--omp-warning)"
														: "bg-(--omp-selected-bg) text-(--omp-dim)",
												)}
											>
												{kindLabel}
											</span>
										</div>
										{loop.summary && (
											<div className="mt-0.5 line-clamp-2 text-(--omp-muted)">{loop.summary}</div>
										)}
									</div>
								);
							})}
							{snapshot.subconscious.innerThoughts.map(thought => {
								const catKey = THOUGHT_CAT_KEYS[thought.category];
								const catLabel = catKey ? t(catKey as Parameters<typeof t>[0]) : thought.category;
								return (
									<div key={thought.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
										<div className="flex items-center justify-between gap-2">
											<span className="rounded bg-(--omp-accent-dim) px-1.5 py-0.5 text-(--omp-accent)">
												{catLabel}
											</span>
											<span className="font-mono text-(--omp-dim) tabular-nums">
												{Math.round(thought.salience * 100)}%
											</span>
										</div>
										<div className="mt-0.5 line-clamp-2 text-(--omp-text-secondary)">{thought.thought}</div>
									</div>
								);
							})}
						</div>
					)}
				</section>
			)}
		</div>
	);
}

export type { BotAutonomySnapshot };
