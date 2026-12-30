import {
	Activity,
	ArrowUpRight,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	GitBranch,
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
	const totalTokens = (run.inputTokens ?? 0) + (run.outputTokens ?? 0);
	const cost = run.costUsd ?? 0;
	if (totalTokens <= 0 && cost <= 0) return null;
	const parts: string[] = [];
	if (cost > 0) parts.push(`$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}`);
	if (totalTokens > 0) parts.push(`${formatCompactTokens(totalTokens)} tok`);
	return parts.join(" · ");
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

	const canRetryRun = (run: BotRun): boolean => {
		if (run.state !== "failed") return false;
		if (run.routineId) return true;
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
															<span
																className={cx(
																	"rounded-full px-2 py-0.5 text-omp-xxs font-medium",
																	delegationBadgeTone(item.state),
																)}
															>
																{t(`bots.delegation.${item.state}` as Parameters<typeof t>[0])}
															</span>
														</div>
														<div className="mt-1 flex items-center justify-between gap-2 text-omp-xxs text-(--omp-text-secondary)">
															<span className="truncate">
																{botNames.get(item.fromBotId) ?? item.fromBotId} →{" "}
																{botNames.get(item.toBotId) ?? item.toBotId}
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
											const canExpand = hasSteps || Boolean(run.error);
											const expanded = Boolean(expandedRuns[run.id]);
											const duration =
												run.startedAt != null && run.endedAt != null && run.endedAt >= run.startedAt
													? formatRunDuration(run.endedAt - run.startedAt)
													: run.state === "running" && run.startedAt != null && liveNow >= run.startedAt
														? formatRunDuration(liveNow - run.startedAt)
														: null;
											const isActive = run.state === "running" || run.state === "queued";
											const showRetry = canRetryRun(run);
											const isBusy = Boolean(busyIds[`cancel:${run.id}`] || busyIds[`retry:${run.id}`]);
											return (
												<div key={run.id} className="omp-bot-surface-subtle overflow-hidden text-omp-xs">
													<div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
														<button
															type="button"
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
																</div>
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
														<div className="flex flex-col gap-1.5 border-t border-(--omp-border-muted) px-2.5 py-2">
															{run.error && (
																<div className="rounded-md bg-(--omp-error-dim) px-2 py-1.5 text-omp-xxs whitespace-pre-wrap break-words text-(--omp-error)">
																	{run.error}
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
