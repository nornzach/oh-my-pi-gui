import { Activity, ChevronDown, ChevronRight, Clock3, GitBranch, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { BotApproval, BotAuditEntry, BotDelegation, BotRun } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { ToolRunGroup } from "./ToolRunGroup";

export interface BotActivityPanelProps {
	botId?: string;
	groupId?: string;
	groupMemberIds?: string[];
}

type ActivityFilter = "all" | "runs" | "delegations" | "audit";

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
	if (state === "failed" || state === "cancelled") return "bg-(--omp-error-dim) text-(--omp-error)";
	if (state === "running") return "bg-(--omp-accent-dim) text-(--omp-accent)";
	return "bg-(--omp-selected-bg) text-(--omp-muted)";
}

export function BotActivityPanel({ botId, groupId, groupMemberIds }: BotActivityPanelProps) {
	const t = useT();
	const runs = useBotHostStore(s => s.runs);
	const delegations = useBotHostStore(s => s.delegations);
	const audit = useBotHostStore(s => s.audit);
	const approvals = useBotHostStore(s => s.approvals);
	const toolSteps = useBotHostStore(s => s.toolSteps);
	const bots = useBotHostStore(s => s.bots);

	const [filter, setFilter] = useState<ActivityFilter>("all");
	const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
	const [liveNow, setLiveNow] = useState(() => Date.now());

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
		if (groupId) return approvals.filter(a => a.groupId === groupId);
		if (botId) return approvals.filter(a => a.botId === botId);
		return approvals;
	}, [approvals, botId, groupId]);

	const needsLiveClock = useMemo(
		() =>
			filteredRuns.some(r => r.state === "running" && r.startedAt != null) ||
			filteredApprovals.some(a => a.state === "pending" && typeof a.expiresAt === "number"),
		[filteredRuns, filteredApprovals],
	);

	useEffect(() => {
		if (!needsLiveClock) return;
		setLiveNow(Date.now());
		const timer = setInterval(() => setLiveNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [needsLiveClock]);

	const tabs: Array<{ id: ActivityFilter; label: string }> = [
		{ id: "all", label: t("bots.filterAll") },
		{ id: "runs", label: t("bots.recentRuns") },
		{ id: "delegations", label: t("bots.delegationsTitle") },
		{ id: "audit", label: t("bots.audit") },
	];

	return (
		<div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
			<div
				role="tablist"
				aria-label={t("bots.activity")}
				className="omp-bot-surface-subtle flex flex-wrap gap-1 p-1"
			>
				{tabs.map(tab => (
					<button
						key={tab.id}
						type="button"
						role="tab"
						aria-selected={filter === tab.id}
						onClick={() => setFilter(tab.id)}
						className={cx(
							"flex-1 rounded-lg px-2 py-1 text-omp-xxs font-medium transition-colors",
							filter === tab.id
								? "bg-(--omp-bg-elevated) text-(--omp-text) shadow-(--omp-shadow-sm)"
								: "text-(--omp-muted) hover:text-(--omp-text)",
						)}
					>
						{tab.label}
					</button>
				))}
			</div>

			{(filter === "all" || filter === "delegations") && (
				<section className="omp-bot-card p-3">
					<div className="mb-2 flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<GitBranch size={13} className="text-(--omp-accent)" />
						<span>{t("bots.delegationsTitle")}</span>
					</div>
					{filteredDelegations.length === 0 ? (
						<div className="text-omp-xs text-(--omp-muted)">{t("bots.noDelegations")}</div>
					) : (
						<div className="flex flex-col gap-2">
							{filteredDelegations.map(item => (
								<div key={item.id} className="omp-bot-surface-subtle p-2.5 text-omp-xs">
									<div className="flex items-center justify-between gap-2">
										<span className="font-mono font-semibold text-(--omp-accent)">{item.workRef}</span>
										<span
											className={cx(
												"rounded-full px-2 py-0.5 text-omp-xxs font-medium",
												delegationBadgeTone(item.state),
											)}
										>
											{t(`bots.delegation.${item.state}` as Parameters<typeof t>[0])}
										</span>
									</div>
									<div className="mt-1 text-omp-xxs text-(--omp-text-secondary)">
										{botNames.get(item.fromBotId) ?? item.fromBotId} →{" "}
										{botNames.get(item.toBotId) ?? item.toBotId}
									</div>
									<div className="mt-1 line-clamp-2 text-omp-xxs text-(--omp-muted)">
										{item.result || item.goal}
									</div>
								</div>
							))}
						</div>
					)}
				</section>
			)}

			{(filter === "all" || filter === "runs") && (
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
								const expanded = Boolean(expandedRuns[run.id]);
								const duration =
									run.startedAt != null && run.endedAt != null && run.endedAt >= run.startedAt
										? formatRunDuration(run.endedAt - run.startedAt)
										: run.state === "running" && run.startedAt != null && liveNow >= run.startedAt
											? formatRunDuration(liveNow - run.startedAt)
											: null;
								return (
									<div key={run.id} className="omp-bot-surface-subtle overflow-hidden text-omp-xs">
										<button
											type="button"
											disabled={!hasSteps}
											aria-expanded={hasSteps ? expanded : undefined}
											onClick={() => {
												if (!hasSteps) return;
												setExpandedRuns(prev => ({ ...prev, [run.id]: !prev[run.id] }));
											}}
											className={cx(
												"flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left",
												hasSteps ? "cursor-pointer hover:bg-(--omp-selected-bg)" : "cursor-default",
											)}
										>
											<div className="flex min-w-0 flex-1 items-start gap-1.5">
												{hasSteps ? (
													expanded ? (
														<ChevronDown size={13} className="mt-0.5 shrink-0 text-(--omp-muted)" />
													) : (
														<ChevronRight size={13} className="mt-0.5 shrink-0 text-(--omp-muted)" />
													)
												) : null}
												<div className="min-w-0 flex-1">
													<div className="truncate font-medium text-(--omp-text)">
														{botNames.get(run.botId) ?? run.botId} · {run.trigger}
													</div>
													<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
														<span>{new Date(run.createdAt).toLocaleTimeString()}</span>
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
													</div>
													{run.error && (
														<div className="mt-0.5 truncate text-omp-xxs text-(--omp-error)">
															{run.error}
														</div>
													)}
												</div>
											</div>
											<span
												className={cx(
													"shrink-0 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
													runBadgeTone(run.state),
												)}
											>
												{t(`bots.runState.${run.state}` as Parameters<typeof t>[0])}
											</span>
										</button>
										{hasSteps && expanded && (
											<div className="border-t border-(--omp-border-muted) px-2 py-1">
												<ToolRunGroup steps={steps} defaultExpanded />
											</div>
										)}
									</div>
								);
							})}
						</div>
					)}
				</section>
			)}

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
										<div className="mt-0.5 line-clamp-2 text-omp-xxs text-(--omp-muted)">{approval.body}</div>
									)}
									<div className="mt-0.5 text-omp-xxs text-(--omp-dim)">
										{new Date(approval.createdAt).toLocaleTimeString()}
									</div>
								</div>
							);
						})}
					</div>
				</section>
			)}

			{(filter === "all" || filter === "audit") && (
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
										<span className="font-medium text-[var(--omp-text)]">
											{entry.action} ({entry.decision})
										</span>
										<span className="text-omp-xxs text-[var(--omp-dim)]">
											{new Date(entry.createdAt).toLocaleTimeString()}
										</span>
									</div>
									{entry.detail && (
										<div className="mt-0.5 text-omp-xxs text-[var(--omp-muted)]">{entry.detail}</div>
									)}
								</div>
							))}
						</div>
					)}
				</section>
			)}
		</div>
	);
}
