import {
	Activity,
	ArrowUpRight,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	GitBranch,
	Lock,
	RotateCcw,
	ShieldAlert,
	ShieldCheck,
	Square,
	Terminal,
	X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type {
	BotApproval,
	BotAuditEntry,
	BotDelegation,
	BotGroupMessage,
	BotLogEntry,
	BotMessage,
	BotProfile,
	BotResourceLockWaitInfo,
	BotRoutine,
	BotRun,
	BotToolStep,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useNowTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { Glide } from "../common/Glide";
import { BotTeamTopologyGraph } from "./BotDelegationTopology";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { handleTablistArrowKey } from "./bot-chat-helpers";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { ToolRunGroup } from "./ToolRunGroup";

export interface BotActivityPanelProps {
	botId?: string;
	groupId?: string;
	groupMemberIds?: string[];
	initialTab?: ActivityFilter;
	initialTabNonce?: number;
	onClose?: () => void;
}

export type ActivityFilter = "all" | "runs" | "delegations" | "audit" | "logs";
const ACTIVITY_FILTER_KEYS: readonly ActivityFilter[] = ["all", "runs", "delegations", "audit", "logs"];
const EMPTY_RUNS: BotRun[] = [];
const EMPTY_ROUTINES: BotRoutine[] = [];
const EMPTY_DELEGATIONS: BotDelegation[] = [];
const EMPTY_AUDIT: BotAuditEntry[] = [];
const EMPTY_APPROVALS: BotApproval[] = [];
const EMPTY_LOGS_BY_BOT: Record<string, BotLogEntry[]> = {};
const EMPTY_NUMBER_MAP: Record<string, number> = {};
const EMPTY_TOOL_STEPS_MAP: Record<string, BotToolStep[]> = {};
const EMPTY_BOTS: BotProfile[] = [];
const EMPTY_MESSAGES_MAP: Record<string, BotMessage[]> = {};
const EMPTY_GROUP_MESSAGES_MAP: Record<string, BotGroupMessage[]> = {};

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}

function formatRunUsageLabel(run: BotRun): string | null {
	const totalTokens =
		(run.inputTokens ?? 0) + (run.outputTokens ?? 0) + (run.cacheReadTokens ?? 0) + (run.cacheWriteTokens ?? 0);
	const cost = run.costUsd ?? 0;
	if (totalTokens <= 0 && cost <= 0) return null;
	const parts: string[] = [];
	if (cost > 0) parts.push(`$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}`);
	if (totalTokens > 0) parts.push(`${formatCompactTokens(totalTokens)} tok`);
	return parts.join(" · ");
}

interface RunTokenMetrics {
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	promptInputTokens: number;
	turns: number;
	cacheHitPct: number | null;
	lowCacheHitWarning: boolean;
}

function computeRunTokenMetrics(run: BotRun): RunTokenMetrics {
	const inputTokens = Math.max(0, run.inputTokens ?? 0);
	const cacheReadTokens = Math.max(0, run.cacheReadTokens ?? 0);
	const cacheWriteTokens = Math.max(0, run.cacheWriteTokens ?? 0);
	const outputTokens = Math.max(0, run.outputTokens ?? 0);
	const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
	const promptInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
	const turns = Math.max(0, run.turns ?? 0);
	const hasCacheSignal = cacheReadTokens > 0 || cacheWriteTokens > 0 || turns >= 2;
	const cacheHitPct =
		promptInputTokens > 0 && hasCacheSignal ? Math.round((cacheReadTokens / promptInputTokens) * 100) : null;
	const lowCacheHitWarning = turns >= 2 && cacheHitPct !== null && cacheHitPct < 30;
	return {
		inputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		outputTokens,
		totalTokens,
		promptInputTokens,
		turns,
		cacheHitPct,
		lowCacheHitWarning,
	};
}

interface RunWaterfallRow {
	id: string;
	kind: "llm" | "tool";
	label: string;
	state?: BotToolStep["state"];
	startMs: number;
	endMs: number;
	durationMs: number;
	leftPct: number;
	widthPct: number;
}

const MIN_LLM_GAP_MS = 25;

function buildRunWaterfallRows(
	run: BotRun,
	steps: readonly BotToolStep[],
	liveNow: number,
	llmGapLabel: string,
): { totalSpanMs: number; rows: RunWaterfallRow[] } {
	if (steps.length === 0) return { totalSpanMs: 0, rows: [] };
	const sorted = [...steps].sort((a, b) => a.startedAt - b.startedAt);
	const firstStepStart = sorted[0]?.startedAt ?? liveNow;
	const originMs = run.startedAt != null ? Math.min(run.startedAt, firstStepStart) : firstStepStart;
	let maxStepEnd = originMs;
	for (const step of sorted) {
		const candidateEnd =
			step.endedAt ?? (step.state === "running" ? Math.max(liveNow, step.startedAt) : step.startedAt);
		if (candidateEnd > maxStepEnd) maxStepEnd = candidateEnd;
	}
	const endMs = Math.max(
		maxStepEnd,
		run.endedAt ?? (run.state === "running" ? Math.max(liveNow, originMs) : maxStepEnd),
	);
	const totalSpanMs = Math.max(1, endMs - originMs);
	const rawRows: Array<Omit<RunWaterfallRow, "leftPct" | "widthPct">> = [];
	let cursor = originMs;
	let gapIndex = 0;

	for (const step of sorted) {
		const stepStart = Math.max(originMs, step.startedAt);
		const stepEnd = Math.max(
			stepStart,
			step.endedAt ?? (step.state === "running" ? Math.max(liveNow, stepStart) : stepStart),
		);
		if (stepStart - cursor >= MIN_LLM_GAP_MS) {
			rawRows.push({
				id: `llm-${gapIndex++}`,
				kind: "llm",
				label: llmGapLabel,
				startMs: cursor,
				endMs: stepStart,
				durationMs: stepStart - cursor,
			});
		}
		rawRows.push({
			id: step.id,
			kind: "tool",
			label: step.toolName,
			state: step.state,
			startMs: stepStart,
			endMs: stepEnd,
			durationMs: Math.max(0, stepEnd - stepStart),
		});
		cursor = Math.max(cursor, stepEnd);
	}

	if (endMs - cursor >= MIN_LLM_GAP_MS) {
		rawRows.push({
			id: `llm-${gapIndex++}`,
			kind: "llm",
			label: llmGapLabel,
			startMs: cursor,
			endMs,
			durationMs: endMs - cursor,
		});
	}

	const rows: RunWaterfallRow[] = rawRows.map(row => {
		const leftPct = Math.max(0, Math.min(100, ((row.startMs - originMs) / totalSpanMs) * 100));
		const rawWidthPct = (row.durationMs / totalSpanMs) * 100;
		const widthPct = Math.max(2, Math.min(100 - leftPct, rawWidthPct));
		return { ...row, leftPct, widthPct };
	});
	return { totalSpanMs, rows };
}

function formatApprovalCountdown(ms: number): string {
	const totalSec = Math.max(0, Math.ceil(ms / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
	return `${secs}s`;
}

function formatRunDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return `${mins}m ${secs}s`;
	const hours = Math.floor(mins / 60);
	return `${hours}h ${mins % 60}m`;
}

function approvalBadgeTone(state: BotApproval["state"]): string {
	if (state === "approved") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (state === "timed_out") return "bg-(--omp-warning-dim) text-(--omp-warning)";
	if (state === "denied") return "bg-(--omp-error-dim) text-(--omp-error)";
	return "bg-(--omp-accent-dim) text-(--omp-accent)";
}

function runBadgeTone(state: BotRun["state"]): string {
	if (state === "succeeded") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (state === "failed" || state === "cancelled") return "bg-(--omp-error-dim) text-(--omp-error)";
	if (state === "running") return "bg-(--omp-accent-dim) text-(--omp-accent)";
	return "bg-(--omp-selected-bg) text-(--omp-muted)";
}

function delegationBadgeTone(state: BotDelegation["state"]): string {
	if (state === "done") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (state === "failed") return "bg-(--omp-error-dim) text-(--omp-error)";
	if (state === "waiting") return "bg-(--omp-warning-dim) text-(--omp-warning)";
	if (state === "running") return "bg-(--omp-accent-dim) text-(--omp-accent)";
	return "bg-(--omp-selected-bg) text-(--omp-muted)";
}

export function BotActivityPanel({
	botId,
	groupId,
	groupMemberIds,
	initialTab,
	initialTabNonce,
	onClose,
}: BotActivityPanelProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const [filter, setFilter] = useState<ActivityFilter>(initialTab ?? "all");
	const needsRuns = workspaceActive && (filter === "all" || filter === "runs");
	const needsDelegations = workspaceActive && (filter === "all" || filter === "delegations");
	const needsAudit = workspaceActive && (filter === "all" || filter === "audit");
	const needsLogs = workspaceActive && filter === "logs";

	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => (workspaceActive ? s.connected : false));
	const connectionState = useBotHostStore(s => (workspaceActive ? s.connectionState : "disconnected"));
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const runs = useBotHostStore(s => (needsRuns ? s.runs : EMPTY_RUNS));
	const routines = useBotHostStore(s => (needsRuns ? s.routines : EMPTY_ROUTINES));
	const delegations = useBotHostStore(s => (needsDelegations ? s.delegations : EMPTY_DELEGATIONS));
	const audit = useBotHostStore(s => (needsAudit ? s.audit : EMPTY_AUDIT));
	const approvals = useBotHostStore(s => (needsAudit ? s.approvals : EMPTY_APPROVALS));
	const logsByBot = useBotHostStore(s => (needsLogs ? s.logsByBot : EMPTY_LOGS_BY_BOT));
	const unreadLogErrorsByBot = useBotHostStore(s => (workspaceActive ? s.unreadLogErrorsByBot : EMPTY_NUMBER_MAP));
	const loadLogs = useBotHostStore(s => s.loadLogs);
	const clearLogErrorBadge = useBotHostStore(s => s.clearLogErrorBadge);
	const toolSteps = useBotHostStore(s => (needsRuns ? s.toolSteps : EMPTY_TOOL_STEPS_MAP));
	const bots = useBotHostStore(s => (workspaceActive ? s.bots : EMPTY_BOTS));
	const messagesByBot = useBotHostStore(s => (needsRuns ? s.messages : EMPTY_MESSAGES_MAP));
	const threadMessagesById = useBotHostStore(s => (needsRuns ? s.threadMessages : EMPTY_MESSAGES_MAP));
	const groupMessagesById = useBotHostStore(s => (needsRuns ? s.groupMessages : EMPTY_GROUP_MESSAGES_MAP));
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const retryDelegation = useBotHostStore(s => s.retryDelegation);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const requestJumpToRun = useBotHostStore(s => s.requestJumpToRun);
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);
	const runRoutine = useBotHostStore(s => s.runRoutine);
	const sendMessage = useBotHostStore(s => s.sendMessage);
	const sendGroupMessage = useBotHostStore(s => s.sendGroupMessage);

	const timeLabels = useMemo(
		() => ({
			yesterday: t("bots.yesterday"),
			justNow: t("bots.justNow"),
		}),
		[t],
	);

	const [logLevelFilter, setLogLevelFilter] = useState<"all" | "error" | "warn" | "info">("all");
	const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
	const [expandedDelegations, setExpandedDelegations] = useState<Record<string, boolean>>({});
	const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});
	const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
	const [actionError, setActionError] = useState<string | null>(null);
	const busyIdsRef = useRef<Set<string>>(new Set());
	const mountedRef = useRef(true);
	const logsReqIdRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			logsReqIdRef.current += 1;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: clear stale action error when target switches
	useEffect(() => {
		setActionError(null);
	}, [botId, groupId]);

	useEffect(() => {
		if (!initialTab) return;
		void initialTabNonce;
		setFilter(initialTab);
	}, [initialTab, initialTabNonce]);

	const botNames = useMemo(() => {
		const map = new Map<string, string>();
		for (const bot of bots) map.set(bot.id, bot.name);
		return map;
	}, [bots]);

	const lockWaitByBot = useMemo(() => {
		const map = new Map<string, BotResourceLockWaitInfo>();
		for (const run of runs) {
			if ((run.state === "running" || run.state === "queued") && run.waitingOnResource && !map.has(run.botId)) {
				map.set(run.botId, run.waitingOnResource);
			}
		}
		return map;
	}, [runs]);

	const memberSet = useMemo(
		() => (groupId && groupMemberIds ? new Set(groupMemberIds) : null),
		[groupId, groupMemberIds],
	);

	const filteredRuns = useMemo(() => {
		if (groupId) return runs.filter(r => r.groupId === groupId);
		if (botId) return runs.filter(r => r.botId === botId);
		return runs;
	}, [runs, botId, groupId]);

	const filteredDelegations = useMemo(() => {
		if (memberSet) return delegations.filter(d => memberSet.has(d.fromBotId) || memberSet.has(d.toBotId));
		if (botId) return delegations.filter(d => d.fromBotId === botId || d.toBotId === botId);
		return delegations;
	}, [delegations, botId, memberSet]);

	const filteredAudit = useMemo(() => {
		if (memberSet) return audit.filter(a => Boolean(a.botId) && memberSet.has(a.botId));
		if (botId) return audit.filter(a => !a.botId || a.botId === botId);
		return audit;
	}, [audit, botId, memberSet]);

	const filteredApprovals = useMemo(() => {
		const scoped = groupId
			? approvals.filter(a => a.groupId === groupId)
			: botId
				? approvals.filter(a => a.botId === botId)
				: approvals;
		return [...scoped].sort((a, b) => {
			const aPending = a.state === "pending" ? 0 : 1;
			const bPending = b.state === "pending" ? 0 : 1;
			if (aPending !== bPending) return aPending - bPending;
			return b.createdAt - a.createdAt;
		});
	}, [approvals, botId, groupId]);

	const filteredLogs = useMemo(() => {
		let items: BotLogEntry[];
		if (botId) {
			items = logsByBot[botId] ?? [];
		} else if (memberSet) {
			items = [];
			for (const id of memberSet) {
				const list = logsByBot[id];
				if (list) items.push(...list);
			}
			items.sort((a, b) => b.createdAt - a.createdAt);
		} else {
			items = Object.values(logsByBot)
				.flat()
				.sort((a, b) => b.createdAt - a.createdAt);
		}
		if (logLevelFilter === "all") return items;
		return items.filter(entry => entry.level === logLevelFilter);
	}, [logsByBot, botId, memberSet, logLevelFilter]);

	const logErrorCount = useMemo(() => {
		if (botId) return unreadLogErrorsByBot[botId] ?? 0;
		if (memberSet) {
			let sum = 0;
			for (const id of memberSet) sum += unreadLogErrorsByBot[id] ?? 0;
			return sum;
		}
		return Object.values(unreadLogErrorsByBot).reduce((acc, n) => acc + n, 0);
	}, [unreadLogErrorsByBot, botId, memberSet]);

	useEffect(() => {
		if (!workspaceActive || filter !== "logs" || isRemoteDisconnected) return;
		const reqId = ++logsReqIdRef.current;
		void loadLogs(botId, 200).catch(err => {
			if (mountedRef.current && reqId === logsReqIdRef.current) {
				setActionError(botErrorMessage(err));
			}
		});
	}, [workspaceActive, filter, botId, isRemoteDisconnected, loadLogs]);

	useEffect(() => {
		if (!workspaceActive || filter !== "logs" || logErrorCount <= 0) return;
		if (botId) {
			clearLogErrorBadge(botId);
		} else if (memberSet) {
			for (const id of memberSet) clearLogErrorBadge(id);
		} else {
			for (const id of Object.keys(unreadLogErrorsByBot)) clearLogErrorBadge(id);
		}
	}, [workspaceActive, filter, botId, memberSet, logErrorCount, unreadLogErrorsByBot, clearLogErrorBadge]);

	const needsLiveClock = useMemo(
		() =>
			filteredRuns.some(r => r.state === "running" && r.startedAt != null) ||
			filteredApprovals.some(a => a.state === "pending" && typeof a.expiresAt === "number"),
		[filteredRuns, filteredApprovals],
	);
	const liveNow = useNowTick(workspaceActive && needsLiveClock);

	const tabs: Array<{ id: ActivityFilter; label: string; badge?: number }> = [
		{ id: "all", label: t("bots.filterAll") },
		{ id: "runs", label: t("bots.recentRuns") },
		{ id: "delegations", label: t("bots.delegationsTitle") },
		{ id: "audit", label: t("bots.audit") },
		{ id: "logs", label: t("bots.logs"), badge: logErrorCount > 0 ? logErrorCount : undefined },
	];

	const runBusyAction = async (id: string, fn: () => Promise<void>) => {
		if (busyIdsRef.current.has(id)) return;
		busyIdsRef.current.add(id);
		setBusyIds(prev => ({ ...prev, [id]: true }));
		setActionError(null);
		try {
			await fn();
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			busyIdsRef.current.delete(id);
			if (mountedRef.current) {
				setBusyIds(prev => {
					const next = { ...prev };
					delete next[id];
					return next;
				});
			}
		}
	};

	const findRetrySourceMessage = (run: BotRun) => {
		if (run.trigger !== "message") return null;
		if (run.groupId) {
			const gMsgs = groupMessagesById[run.groupId] ?? [];
			const runIdx = gMsgs.findIndex(m => m.runId === run.id);
			if (runIdx >= 0) {
				const atIdx = gMsgs[runIdx];
				if (atIdx?.senderKind === "user") return { kind: "group" as const, groupId: run.groupId, message: atIdx };
				for (let i = runIdx - 1; i >= 0; i--) {
					if (gMsgs[i]?.senderKind === "user") {
						return { kind: "group" as const, groupId: run.groupId, message: gMsgs[i]! };
					}
				}
			}
			for (let i = gMsgs.length - 1; i >= 0; i--) {
				const msg = gMsgs[i];
				if (msg && msg.senderKind === "user" && msg.createdAt <= run.createdAt) {
					return { kind: "group" as const, groupId: run.groupId, message: msg };
				}
			}
			return null;
		}
		const bMsgs = run.threadId ? (threadMessagesById[run.threadId] ?? []) : (messagesByBot[run.botId] ?? []);
		const runIdx = bMsgs.findIndex(m => m.runId === run.id);
		if (runIdx >= 0) {
			const atIdx = bMsgs[runIdx];
			if (atIdx?.role === "user") return { kind: "bot" as const, botId: run.botId, message: atIdx };
			for (let i = runIdx - 1; i >= 0; i--) {
				if (bMsgs[i]?.role === "user") {
					return { kind: "bot" as const, botId: run.botId, message: bMsgs[i]! };
				}
			}
		}
		for (let i = bMsgs.length - 1; i >= 0; i--) {
			const msg = bMsgs[i];
			if (msg && msg.role === "user" && msg.createdAt <= run.createdAt) {
				return { kind: "bot" as const, botId: run.botId, message: msg };
			}
		}
		return null;
	};

	const routineIds = useMemo(() => new Set(routines.map(r => r.id)), [routines]);

	const canRetryRun = (run: BotRun): boolean => {
		if (run.state !== "failed") return false;
		if (run.routineId) {
			return !run.routineId.startsWith("track:") && routineIds.has(run.routineId);
		}
		return findRetrySourceMessage(run) !== null;
	};

	const handleRetryRun = (run: BotRun) => {
		void runBusyAction(`retry:${run.id}`, async () => {
			if (run.routineId) {
				await runRoutine(run.routineId);
				return;
			}
			const source = findRetrySourceMessage(run);
			if (!source) return;
			if (source.kind === "group") {
				await sendGroupMessage(source.groupId, source.message.content, source.message.attachments);
				return;
			}
			await sendMessage(source.botId, source.message.content, source.message.attachments, run.threadId ?? null);
		});
	};

	const allEmpty =
		filteredDelegations.length === 0 &&
		filteredRuns.length === 0 &&
		filteredApprovals.length === 0 &&
		filteredAudit.length === 0;

	const tablistRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const activeTabEl = tablistRef.current?.querySelector<HTMLElement>(`[data-activity-tab="${filter}"]`);
		activeTabEl?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
	}, [filter]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="shrink-0 px-3 pt-3 pb-2">
				<div
					ref={tablistRef}
					role="tablist"
					aria-label={t("bots.activity")}
					onKeyDown={event => handleTablistArrowKey(event, ACTIVITY_FILTER_KEYS, filter, setFilter)}
					className="omp-segmented relative flex items-stretch gap-0.5 overflow-x-auto border border-(--omp-border-muted)/80 p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
				>
					<Glide activeKey={filter} selector="[aria-selected='true']" variant="thumb" />
					{tabs.map(tab => (
						<button
							key={tab.id}
							type="button"
							role="tab"
							data-activity-tab={tab.id}
							aria-selected={filter === tab.id}
							onClick={() => setFilter(tab.id)}
							className={cx(
								"relative z-[1] flex min-w-fit flex-1 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[8px] px-2 py-1 text-omp-xxs font-medium transition-colors",
								filter === tab.id ? "text-(--omp-text)" : "text-(--omp-muted) hover:text-(--omp-text)",
							)}
						>
							<span>{tab.label}</span>
							{tab.badge !== undefined && (
								<span className="rounded-full bg-(--omp-btn-danger-bg) px-1 text-omp-xxs font-semibold text-(--omp-btn-danger-text) tabular-nums">
									{tab.badge > 99 ? "99+" : tab.badge}
								</span>
							)}
						</button>
					))}
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-3">
				<BotActionError message={actionError} onDismiss={() => setActionError(null)} />

				{filter === "all" && allEmpty ? (
					<div className="omp-bot-card flex flex-col items-center gap-1.5 px-4 py-8 text-center">
						<Activity size={20} className="text-(--omp-dim)" />
						<div className="text-omp-xs font-medium text-(--omp-text-secondary)">{t("bots.noRuns")}</div>
						<div className="text-omp-xxs text-(--omp-muted)">{t("bots.activity.emptyHint")}</div>
					</div>
				) : (
					<>
						{(filter === "all" || filter === "audit") && filteredApprovals.length > 0 && (
							<section className="omp-bot-card p-3">
								<div className="mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
									<ShieldAlert size={13} className="text-(--omp-warning)" />
									<span>{t("bots.activity.approvalsTitle")}</span>
								</div>
								<div className="flex flex-col gap-1.5">
									{filteredApprovals.slice(0, 20).map(approval => {
										const stateLabel =
											approval.state === "timed_out"
												? t("bots.approval.timedOut")
												: approval.state === "approved"
													? t("bots.allow")
													: approval.state === "denied"
														? t("bots.deny")
														: t("bots.approval.pending");
										const countdown =
											approval.state === "pending" && typeof approval.expiresAt === "number"
												? formatApprovalCountdown(approval.expiresAt - liveNow)
												: null;
										const isBusy = Boolean(busyIds[`approval:${approval.id}`]);
										const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
											approval.options,
											t("bots.allow"),
											t("bots.deny"),
										);
										const explicitDenyChoice = approval.options
											.map(opt => opt.trim())
											.find(opt => /^deny$/i.test(opt));
										return (
											<div key={approval.id} className="omp-bot-surface-subtle px-2.5 py-2 text-omp-xs">
												<div className="flex items-center justify-between gap-2">
													<span className="truncate font-medium text-(--omp-text)">{approval.title}</span>
													<div className="flex shrink-0 items-center gap-1.5">
														{countdown && (
															<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-warning-dim) px-2 py-0.5 font-mono tabular-nums text-omp-xxs font-medium text-(--omp-warning)">
																<Clock3 size={10} />
																{t("bots.approval.expiresIn", { time: countdown })}
															</span>
														)}
														<span
															className={cx(
																"inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
																approvalBadgeTone(approval.state),
															)}
														>
															{approval.state === "timed_out" && <Clock3 size={10} />}
															{stateLabel}
														</span>
													</div>
												</div>
												{approval.body && (
													<div className="mt-0.5 whitespace-pre-wrap break-words text-omp-xxs text-(--omp-muted)">
														{approval.body}
													</div>
												)}
												<div className="mt-1.5 flex items-center justify-between gap-2">
													<div
														title={formatBotExactDateTime(approval.createdAt)}
														className="text-omp-xxs tabular-nums text-(--omp-dim)"
													>
														{formatBotMessageTimestamp(approval.createdAt, liveNow, timeLabels)}
													</div>
													{approval.state === "pending" && (
														<div className="flex flex-wrap items-center justify-end gap-1.5">
															<Button
																size="sm"
																variant="ghost"
																disabled={isBusy || isRemoteDisconnected}
																onClick={() =>
																	void runBusyAction(`approval:${approval.id}`, () =>
																		resolveApproval(approval.id, false, explicitDenyChoice),
																	)
																}
															>
																<X size={11} className="mr-1" />
																{denyLabel}
															</Button>
															{allowOptions.map((option, index) => (
																<Button
																	key={option}
																	size="sm"
																	variant={index === 0 ? "primary" : "secondary"}
																	disabled={isBusy || isRemoteDisconnected}
																	onClick={() =>
																		void runBusyAction(`approval:${approval.id}`, () =>
																			resolveApproval(
																				approval.id,
																				true,
																				hasExplicitOptions ? option : undefined,
																			),
																		)
																	}
																>
																	{index === 0 && <Check size={11} className="mr-1" />}
																	{option}
																</Button>
															))}
														</div>
													)}
												</div>
											</div>
										);
									})}
								</div>
							</section>
						)}

						{(filter === "delegations" || (filter === "all" && filteredDelegations.length > 0)) && (
							<>
								{filteredDelegations.length > 0 && (
									<BotTeamTopologyGraph
										delegations={filteredDelegations}
										bots={bots}
										onSelectBot={targetBotId => {
											if (targetBotId !== botId) {
												setActiveTarget({ kind: "bot", id: targetBotId });
												onClose?.();
											}
										}}
									/>
								)}
								<section className="omp-bot-card p-3">
									<div className="mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
										<GitBranch size={13} className="text-(--omp-accent)" />
										<span>{t("bots.delegationsTitle")}</span>
									</div>
									{filteredDelegations.length === 0 ? (
										<div className="text-omp-xs text-(--omp-muted)">{t("bots.noDelegations")}</div>
									) : (
										<div className="flex flex-col gap-2">
											{filteredDelegations.map(item => {
												const isExpanded = Boolean(expandedDelegations[item.id]);
												const bodyText = item.result || item.goal;
												const canJumpBot = botNames.has(item.toBotId);
												const isLiveDelegation =
													item.state === "running" || item.state === "queued" || item.state === "waiting";
												const delegationLock = isLiveDelegation
													? (lockWaitByBot.get(item.toBotId) ?? null)
													: null;
												const delegationLockLabel = delegationLock
													? t(
															delegationLock.kind === "browser"
																? "bots.lock.waitingBrowser"
																: "bots.lock.waitingWorkspace",
															{ holder: delegationLock.holderBotName },
														)
													: null;
												const canRetryDelegation = item.state === "failed" || item.state === "cancelled";
												const isRetryingDelegation = Boolean(busyIds[`retry-del:${item.workRef}`]);
												return (
													<div key={item.id} className="omp-bot-surface-subtle p-2.5 text-omp-xs">
														<div className="flex items-center justify-between gap-2">
															<div className="flex items-center gap-2">
																<span className="font-mono font-semibold text-(--omp-accent)">
																	{item.workRef}
																</span>
																<span
																	title={formatBotExactDateTime(item.updatedAt ?? item.createdAt)}
																	className="text-omp-xxs tabular-nums text-(--omp-dim)"
																>
																	{formatBotMessageTimestamp(
																		item.updatedAt ?? item.createdAt,
																		liveNow,
																		timeLabels,
																	)}
																</span>
															</div>
															<div className="flex shrink-0 items-center gap-1.5">
																{canRetryDelegation && (
																	<button
																		type="button"
																		data-activity-delegation-retry={item.workRef}
																		disabled={isRetryingDelegation || isRemoteDisconnected}
																		title={t("bots.delegation.retry")}
																		onClick={() =>
																			void runBusyAction(`retry-del:${item.workRef}`, async () => {
																				const res = await retryDelegation(item.workRef);
																				if (!res.ok) {
																					throw new Error(res.error || t("bots.error.generic"));
																				}
																			})
																		}
																		className="inline-flex items-center gap-1 rounded-md border border-(--omp-accent)/35 bg-(--omp-accent-dim)/60 px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim) disabled:cursor-not-allowed disabled:opacity-45"
																	>
																		<RotateCcw
																			size={10}
																			className={cx(isRetryingDelegation && "animate-spin")}
																		/>
																		<span>
																			{isRetryingDelegation
																				? t("bots.delegation.retrying")
																				: t("bots.delegation.retry")}
																		</span>
																	</button>
																)}
																<span
																	className={cx(
																		"rounded-full px-2 py-0.5 text-omp-xxs font-medium",
																		delegationBadgeTone(item.state),
																	)}
																>
																	{t(`bots.delegation.${item.state}` as Parameters<typeof t>[0])}
																</span>
															</div>
														</div>
														<div className="mt-1 flex items-center justify-between gap-2 text-omp-xxs text-(--omp-text-secondary)">
															<span className="truncate">
																{botNames.get(item.fromBotId) ?? item.fromBotName ?? item.fromBotId} →{" "}
																{botNames.get(item.toBotId) ?? item.toBotName ?? item.toBotId}
															</span>
															{canJumpBot && item.toBotId !== botId && (
																<button
																	type="button"
																	onClick={() => {
																		setActiveTarget({ kind: "bot", id: item.toBotId });
																		onClose?.();
																	}}
																	className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim)"
																>
																	<span>{t("bots.jumpToChat")}</span>
																	<ArrowUpRight size={10} />
																</button>
															)}
														</div>
														{delegationLock && delegationLockLabel && (
															<div className="mt-1">
																<span
																	data-resource-lock-wait={delegationLock.kind}
																	title={
																		delegationLock.target
																			? `${delegationLockLabel} (${delegationLock.target})`
																			: delegationLockLabel
																	}
																	className="inline-flex max-w-full items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
																>
																	<Lock size={10} className="shrink-0" />
																	<span className="truncate">{delegationLockLabel}</span>
																</span>
															</div>
														)}
														{bodyText && (
															<button
																type="button"
																aria-expanded={isExpanded}
																onClick={() =>
																	setExpandedDelegations(prev => ({
																		...prev,
																		[item.id]: !prev[item.id],
																	}))
																}
																className={cx(
																	"mt-1 w-full text-left text-omp-xxs text-(--omp-muted) hover:text-(--omp-text)",
																	isExpanded ? "whitespace-pre-wrap break-words" : "line-clamp-2",
																)}
															>
																{bodyText}
															</button>
														)}
													</div>
												);
											})}
										</div>
									)}
								</section>
							</>
						)}

						{(filter === "runs" || (filter === "all" && filteredRuns.length > 0)) && (
							<section className="omp-bot-card p-3">
								<div className="mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
									<Activity size={13} className="text-(--omp-accent)" />
									<span>{t("bots.recentRuns")}</span>
								</div>
								{filteredRuns.length === 0 ? (
									<div className="text-omp-xs text-(--omp-muted)">{t("bots.noRuns")}</div>
								) : (
									<div className="flex flex-col gap-1.5">
										{filteredRuns.slice(0, 30).map(run => {
											const steps = toolSteps[run.id] ?? [];
											const hasSteps = steps.length > 0;
											const metrics = computeRunTokenMetrics(run);
											const hasTokenDiagnostics = metrics.totalTokens > 0;
											const canExpand = hasSteps || hasTokenDiagnostics || Boolean(run.error);
											const expanded = Boolean(expandedRuns[run.id]);
											const waterfall =
												expanded && hasSteps
													? buildRunWaterfallRows(run, steps, liveNow, t("bots.activity.llmGap"))
													: null;
											const duration =
												run.startedAt != null && run.endedAt != null && run.endedAt >= run.startedAt
													? formatRunDuration(run.endedAt - run.startedAt)
													: run.state === "running" && run.startedAt != null && liveNow >= run.startedAt
														? formatRunDuration(liveNow - run.startedAt)
														: null;
											const isActive = run.state === "running" || run.state === "queued";
											const runLock = isActive ? (run.waitingOnResource ?? null) : null;
											const runLockLabel = runLock
												? t(
														runLock.kind === "browser"
															? "bots.lock.waitingBrowser"
															: "bots.lock.waitingWorkspace",
														{ holder: runLock.holderBotName },
													)
												: null;
											const showRetry = canRetryRun(run);
											const isBusy = Boolean(busyIds[`cancel:${run.id}`] || busyIds[`retry:${run.id}`]);
											return (
												<div
													key={run.id}
													data-activity-run={run.id}
													className="omp-bot-surface-subtle overflow-hidden text-omp-xs"
												>
													<div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
														<button
															type="button"
															data-activity-run-toggle={run.id}
															disabled={!canExpand}
															aria-expanded={canExpand ? expanded : undefined}
															onClick={() => {
																if (!canExpand) return;
																setExpandedRuns(prev => ({ ...prev, [run.id]: !prev[run.id] }));
															}}
															className={cx(
																"flex min-w-0 flex-1 items-start gap-1.5 text-left",
																canExpand ? "cursor-pointer" : "cursor-default",
															)}
														>
															{canExpand ? (
																expanded ? (
																	<ChevronDown
																		size={13}
																		className="mt-0.5 shrink-0 text-(--omp-muted)"
																	/>
																) : (
																	<ChevronRight
																		size={13}
																		className="mt-0.5 shrink-0 text-(--omp-muted)"
																	/>
																)
															) : null}
															<div className="min-w-0 flex-1">
																<div className="truncate font-medium text-(--omp-text)">
																	{botNames.get(run.botId) ?? run.botId} ·{" "}
																	{t(`bots.trigger.${run.trigger}` as Parameters<typeof t>[0])}
																</div>
																<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
																	<span
																		title={formatBotExactDateTime(run.createdAt)}
																		className="tabular-nums"
																	>
																		{formatBotMessageTimestamp(run.createdAt, liveNow, timeLabels)}
																	</span>
																	{duration && (
																		<span className="font-mono tabular-nums text-(--omp-muted)">
																			{t("bots.activity.duration", { time: duration })}
																		</span>
																	)}
																	{metrics.turns > 0 && (
																		<span className="tabular-nums text-(--omp-muted)">
																			{t("bots.activity.turnsCount", { count: metrics.turns })}
																		</span>
																	)}
																	{hasSteps && (
																		<span className="tabular-nums text-(--omp-text-secondary)">
																			{t("bots.activity.stepsCount", { count: steps.length })}
																		</span>
																	)}
																	{formatRunUsageLabel(run) && (
																		<span className="font-mono tabular-nums text-(--omp-muted)">
																			{formatRunUsageLabel(run)}
																		</span>
																	)}
																	{metrics.cacheHitPct !== null && (
																		<span
																			data-run-cache-hit={run.id}
																			data-run-cache-warning={
																				metrics.lowCacheHitWarning ? "low" : undefined
																			}
																			title={
																				metrics.lowCacheHitWarning
																					? t("bots.activity.cacheHitLowHint", {
																							percent: metrics.cacheHitPct,
																							turns: metrics.turns,
																						})
																					: t("bots.activity.cacheHit", {
																							percent: metrics.cacheHitPct,
																						})
																			}
																			className={cx(
																				"inline-flex items-center rounded-full px-1.5 py-px font-mono text-omp-xxs font-medium tabular-nums",
																				metrics.lowCacheHitWarning
																					? "bg-(--omp-warning-dim) text-(--omp-warning)"
																					: metrics.cacheHitPct >= 50
																						? "bg-(--omp-success-dim) text-(--omp-success)"
																						: "bg-(--omp-selected-bg) text-(--omp-text-secondary)",
																			)}
																		>
																			{t("bots.activity.cacheHit", {
																				percent: metrics.cacheHitPct,
																			})}
																		</span>
																	)}
																</div>
																{runLock && runLockLabel && (
																	<div className="mt-1">
																		<span
																			data-resource-lock-wait={runLock.kind}
																			title={
																				runLock.target
																					? `${runLockLabel} (${runLock.target})`
																					: runLockLabel
																			}
																			className="inline-flex max-w-full items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
																		>
																			<Lock size={10} className="shrink-0" />
																			<span className="truncate">{runLockLabel}</span>
																		</span>
																	</div>
																)}
																{run.error && !expanded && (
																	<div className="mt-0.5 truncate text-omp-xxs text-(--omp-error)">
																		{run.error}
																	</div>
																)}
															</div>
														</button>

														<div className="flex shrink-0 items-center gap-1">
															<span
																className={cx(
																	"rounded-full px-2 py-0.5 text-omp-xxs font-medium",
																	runBadgeTone(run.state),
																)}
															>
																{t(`bots.runState.${run.state}` as Parameters<typeof t>[0])}
															</span>
															{isActive && (
																<button
																	type="button"
																	disabled={isBusy || isRemoteDisconnected}
																	title={t("bots.stopRun")}
																	aria-label={t("bots.stopRun")}
																	onClick={() =>
																		void runBusyAction(`cancel:${run.id}`, () => cancelRun(run.id))
																	}
																	className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-error-dim) hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-50"
																>
																	<Square size={10} />
																</button>
															)}
															{showRetry && (
																<button
																	type="button"
																	disabled={isBusy || isRemoteDisconnected}
																	title={t("common.retry")}
																	aria-label={t("common.retry")}
																	onClick={() => handleRetryRun(run)}
																	className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
																>
																	<RotateCcw size={11} />
																</button>
															)}
															<button
																type="button"
																title={t("bots.jumpToChat")}
																aria-label={t("bots.jumpToChat")}
																onClick={() => {
																	requestJumpToRun(
																		run.groupId
																			? { kind: "group", id: run.groupId }
																			: { kind: "bot", id: run.botId },
																		run.id,
																	);
																	onClose?.();
																}}
																className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent)"
															>
																<ArrowUpRight size={11} />
															</button>
														</div>
													</div>
													{canExpand && expanded && (
														<div className="flex flex-col gap-2 border-t border-(--omp-border-muted) px-2.5 py-2">
															{run.error && (
																<div className="rounded-md bg-(--omp-error-dim) px-2 py-1.5 text-omp-xxs whitespace-pre-wrap break-words text-(--omp-error)">
																	{run.error}
																</div>
															)}
															{hasTokenDiagnostics && (
																<div
																	data-run-token-breakdown={run.id}
																	className="flex flex-col gap-1.5 rounded-md border border-(--omp-border-muted)/70 px-2 py-1.5 text-omp-xxs"
																>
																	<div className="flex flex-wrap items-center justify-between gap-1.5">
																		<span className="font-medium text-(--omp-text-secondary)">
																			{t("bots.activity.tokenBreakdown")}
																		</span>
																		{metrics.cacheHitPct !== null && (
																			<span
																				className={cx(
																					"font-mono font-medium tabular-nums",
																					metrics.lowCacheHitWarning
																						? "text-(--omp-warning)"
																						: "text-(--omp-success)",
																				)}
																			>
																				{t("bots.activity.cacheHit", {
																					percent: metrics.cacheHitPct,
																				})}
																			</span>
																		)}
																	</div>
																	<div
																		data-run-token-bar={run.id}
																		className="flex h-2 w-full overflow-hidden rounded-full bg-(--omp-selected-bg)"
																	>
																		{metrics.cacheReadTokens > 0 && (
																			<div
																				data-token-segment="cache-read"
																				style={{
																					width: `${(metrics.cacheReadTokens / metrics.totalTokens) * 100}%`,
																				}}
																				className="h-full bg-(--omp-success)"
																			/>
																		)}
																		{metrics.cacheWriteTokens > 0 && (
																			<div
																				data-token-segment="cache-write"
																				style={{
																					width: `${(metrics.cacheWriteTokens / metrics.totalTokens) * 100}%`,
																				}}
																				className="h-full bg-(--omp-warning)"
																			/>
																		)}
																		{metrics.inputTokens > 0 && (
																			<div
																				data-token-segment="input"
																				style={{
																					width: `${(metrics.inputTokens / metrics.totalTokens) * 100}%`,
																				}}
																				className="h-full bg-(--omp-accent)"
																			/>
																		)}
																		{metrics.outputTokens > 0 && (
																			<div
																				data-token-segment="output"
																				style={{
																					width: `${(metrics.outputTokens / metrics.totalTokens) * 100}%`,
																				}}
																				className="h-full bg-(--omp-text-secondary)"
																			/>
																		)}
																	</div>
																	<div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-(--omp-muted) tabular-nums">
																		<span className="inline-flex items-center gap-1">
																			<span className="h-1.5 w-1.5 rounded-full bg-(--omp-accent)" />
																			{t("bots.activity.tokensInput", {
																				count: formatCompactTokens(metrics.inputTokens),
																			})}
																		</span>
																		<span className="inline-flex items-center gap-1">
																			<span className="h-1.5 w-1.5 rounded-full bg-(--omp-success)" />
																			{t("bots.activity.tokensCacheRead", {
																				count: formatCompactTokens(metrics.cacheReadTokens),
																			})}
																		</span>
																		<span className="inline-flex items-center gap-1">
																			<span className="h-1.5 w-1.5 rounded-full bg-(--omp-warning)" />
																			{t("bots.activity.tokensCacheWrite", {
																				count: formatCompactTokens(metrics.cacheWriteTokens),
																			})}
																		</span>
																		<span className="inline-flex items-center gap-1">
																			<span className="h-1.5 w-1.5 rounded-full bg-(--omp-text-secondary)" />
																			{t("bots.activity.tokensOutput", {
																				count: formatCompactTokens(metrics.outputTokens),
																			})}
																		</span>
																	</div>
																	{metrics.lowCacheHitWarning && metrics.cacheHitPct !== null && (
																		<div
																			data-run-cache-warning-banner={run.id}
																			className="rounded bg-(--omp-warning-dim) px-1.5 py-0.5 text-(--omp-warning)"
																		>
																			{t("bots.activity.cacheHitLowHint", {
																				percent: metrics.cacheHitPct,
																				turns: metrics.turns,
																			})}
																		</div>
																	)}
																</div>
															)}
															{waterfall && waterfall.rows.length > 0 && (
																<div
																	data-run-waterfall={run.id}
																	className="flex flex-col gap-1 rounded-md border border-(--omp-border-muted)/70 px-2 py-1.5 text-omp-xxs"
																>
																	<div className="flex items-center justify-between gap-2">
																		<span className="font-medium text-(--omp-text-secondary)">
																			{t("bots.activity.waterfallTitle")}
																		</span>
																		<span className="font-mono text-(--omp-dim) tabular-nums">
																			{formatRunDuration(waterfall.totalSpanMs)}
																		</span>
																	</div>
																	<div className="flex flex-col gap-1">
																		{waterfall.rows.map(row => (
																			<div
																				key={row.id}
																				data-waterfall-row={row.kind}
																				data-waterfall-tool={
																					row.kind === "tool" ? row.label : undefined
																				}
																				className="flex items-center gap-2"
																			>
																				<span
																					title={row.label}
																					className={cx(
																						"w-24 shrink-0 truncate font-mono",
																						row.kind === "llm"
																							? "text-(--omp-muted)"
																							: row.state === "failed"
																								? "text-(--omp-error)"
																								: "text-(--omp-text-secondary)",
																					)}
																				>
																					{row.label}
																				</span>
																				<div className="relative h-2.5 flex-1 overflow-hidden rounded-sm bg-(--omp-selected-bg)/70">
																					<div
																						style={{
																							left: `${row.leftPct}%`,
																							width: `${row.widthPct}%`,
																						}}
																						className={cx(
																							"absolute top-0 bottom-0 rounded-sm",
																							row.kind === "llm"
																								? "bg-(--omp-dim)/70"
																								: row.state === "failed"
																									? "bg-(--omp-error)"
																									: row.state === "running"
																										? "animate-pulse bg-(--omp-accent)"
																										: "bg-(--omp-success)",
																						)}
																					/>
																				</div>
																				<span className="w-12 shrink-0 text-right font-mono text-(--omp-muted) tabular-nums">
																					{formatRunDuration(row.durationMs)}
																				</span>
																			</div>
																		))}
																	</div>
																</div>
															)}
															{hasSteps && <ToolRunGroup steps={steps} embedded />}
														</div>
													)}
												</div>
											);
										})}
									</div>
								)}
							</section>
						)}

						{(filter === "audit" || (filter === "all" && filteredAudit.length > 0)) && (
							<section className="omp-bot-card p-3">
								<div className="mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
									<ShieldCheck size={13} className="text-(--omp-success)" />
									<span>{t("bots.audit")}</span>
								</div>
								{filteredAudit.length === 0 ? (
									<div className="text-omp-xs text-(--omp-muted)">{t("bots.noAudit")}</div>
								) : (
									<div className="flex flex-col gap-1.5">
										{filteredAudit.slice(0, 30).map((entry: BotAuditEntry) => (
											<div key={entry.id} className="omp-bot-surface-subtle px-2.5 py-2 text-omp-xs">
												<div className="flex items-center justify-between gap-2">
													<span className="font-medium text-(--omp-text)">
														{entry.action} ({entry.decision})
													</span>
													<span
														title={formatBotExactDateTime(entry.createdAt)}
														className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)"
													>
														{formatBotMessageTimestamp(entry.createdAt, liveNow, timeLabels)}
													</span>
												</div>
												{entry.detail && (
													<div className="mt-0.5 whitespace-pre-wrap break-words text-omp-xxs text-(--omp-muted)">
														{entry.detail}
													</div>
												)}
											</div>
										))}
									</div>
								)}
							</section>
						)}

						{filter === "logs" && (
							<section className="omp-bot-card p-3">
								<div className="mb-2 flex items-center justify-between gap-2">
									<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
										<Terminal size={13} className="text-(--omp-accent)" />
										<span>{t("bots.logs")}</span>
									</div>
									<div className="flex items-center gap-1">
										{(["all", "error", "warn", "info"] as const).map(lvl => (
											<button
												key={lvl}
												type="button"
												aria-pressed={logLevelFilter === lvl}
												onClick={() => setLogLevelFilter(lvl)}
												className={cx(
													"rounded-md px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
													logLevelFilter === lvl
														? "bg-(--omp-selected-bg) text-(--omp-text)"
														: "text-(--omp-muted) hover:text-(--omp-text)",
												)}
											>
												{t(`bots.logs.level.${lvl}` as Parameters<typeof t>[0])}
											</button>
										))}
									</div>
								</div>
								{filteredLogs.length === 0 ? (
									<div className="text-omp-xs text-(--omp-muted)">{t("bots.noLogs")}</div>
								) : (
									<div className="flex flex-col gap-1 font-mono text-omp-xxs">
										{filteredLogs.slice(0, 120).map(entry => {
											const isLogExpanded = Boolean(expandedLogs[entry.id]);
											return (
												<div
													key={entry.id}
													className="omp-bot-surface-subtle omp-bot-settled-row px-2 py-1.5"
												>
													<div className="flex items-center justify-between gap-2 text-omp-xxs">
														<span
															className={cx(
																"font-semibold uppercase",
																entry.level === "error"
																	? "text-(--omp-error)"
																	: entry.level === "warn"
																		? "text-(--omp-warning)"
																		: "text-(--omp-muted)",
															)}
														>
															{entry.level}
															{!botId && ` · ${botNames.get(entry.botId) ?? entry.botId}`}
														</span>
														<span
															title={formatBotExactDateTime(entry.createdAt)}
															className="tabular-nums text-(--omp-dim)"
														>
															{formatBotMessageTimestamp(entry.createdAt, liveNow, timeLabels)}
														</span>
													</div>
													<button
														type="button"
														aria-expanded={isLogExpanded}
														onClick={() =>
															setExpandedLogs(prev => ({ ...prev, [entry.id]: !prev[entry.id] }))
														}
														className={cx(
															"mt-0.5 w-full text-left whitespace-pre-wrap break-all text-(--omp-text-secondary) hover:text-(--omp-text)",
															!isLogExpanded && "line-clamp-6",
														)}
													>
														{entry.message}
													</button>
												</div>
											);
										})}
									</div>
								)}
							</section>
						)}
					</>
				)}
			</div>
		</div>
	);
}
