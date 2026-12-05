import {
	ArrowRight,
	ArrowUpRight,
	Check,
	CheckCircle2,
	Clock,
	GitBranch,
	HelpCircle,
	Loader2,
	ShieldAlert,
	X,
	XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type { BotApproval, BotDelegation, BotDelegationDisplayMode, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { formatDelegationSummary } from "./delegation-format";

export interface DelegationCardProps {
	delegation: BotDelegation;
	fromBot?: BotProfile;
	toBot?: BotProfile;
	mode?: BotDelegationDisplayMode;
	pendingApproval?: BotApproval;
	onResolveApproval?: (approvalId: string, approved: boolean, choice?: string) => void | Promise<void>;
	onSelectBot?: (botId: string) => void;
}

export function DelegationCard({
	delegation,
	fromBot,
	toBot,
	mode = "compact",
	pendingApproval,
	onResolveApproval,
	onSelectBot,
}: DelegationCardProps) {
	const t = useT();
	const [now, setNow] = useState(() => Date.now());
	const [resolvingId, setResolvingId] = useState<string | null>(null);
	const pendingApprovalId = pendingApproval?.id ?? null;
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	useEffect(() => {
		setResolvingId(prev => (prev && prev !== pendingApprovalId ? null : prev));
	}, [pendingApprovalId]);
	if (mode === "hidden") return null;

	const stampTs = delegation.updatedAt || delegation.createdAt;
	const stampText = formatBotMessageTimestamp(stampTs, now, {
		yesterday: t("bots.yesterday"),
		justNow: t("bots.justNow"),
	});
	const stampTitle = formatBotExactDateTime(stampTs);

	const isLive = delegation.state === "running" || delegation.state === "queued" || delegation.state === "waiting";
	const targetName = toBot?.name ?? delegation.toBotId;
	const stateLabel =
		delegation.state === "queued"
			? t("bots.delegation.queued")
			: delegation.state === "running"
				? t("bots.delegation.running")
				: delegation.state === "waiting"
					? t("bots.delegation.waiting")
					: delegation.state === "done"
						? t("bots.delegation.done")
						: delegation.state === "cancelled"
							? t("bots.delegation.cancelled")
							: t("bots.delegation.failed");

	const inlineApprovalBar = (() => {
		if (pendingApproval?.state !== "pending" || !onResolveApproval) return null;
		const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
			pendingApproval.options,
			t("bots.allow"),
			t("bots.deny"),
		);
		const isResolving = resolvingId === pendingApproval.id;
		const triggerResolve = (approved: boolean, choice?: string) => {
			if (isResolving) return;
			const targetId = pendingApproval.id;
			setResolvingId(targetId);
			void Promise.resolve(onResolveApproval(targetId, approved, choice)).finally(() => {
				setResolvingId(cur => (cur === targetId ? null : cur));
			});
		};
		return (
			<div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs">
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					<ShieldAlert size={12} className="shrink-0 text-(--omp-warning)" />
					<span className="truncate font-medium text-(--omp-text)">{pendingApproval.title}</span>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-1">
					<button
						type="button"
						disabled={isResolving}
						onClick={() => triggerResolve(false, hasExplicitOptions ? denyLabel : undefined)}
						className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-0.5 font-medium text-(--omp-text) hover:bg-(--omp-selected-bg) disabled:cursor-not-allowed disabled:opacity-50"
					>
						<X size={10} />
						{denyLabel}
					</button>
					{allowOptions.map((option, index) => (
						<button
							key={option}
							type="button"
							disabled={isResolving}
							onClick={() => triggerResolve(true, hasExplicitOptions ? option : undefined)}
							className={cx(
								"inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 font-medium disabled:cursor-not-allowed disabled:opacity-50",
								index === 0
									? "bg-(--omp-accent) text-(--omp-bg-primary) hover:brightness-110"
									: "border border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-text) hover:bg-(--omp-selected-bg)",
							)}
						>
							{index === 0 && <Check size={10} />}
							{option}
						</button>
					))}
				</div>
			</div>
		);
	})();

	if (mode === "compact") {
		const summary = formatDelegationSummary(delegation, t);
		const toneClass =
			delegation.state === "done"
				? "text-(--omp-success)"
				: delegation.state === "failed"
					? "text-(--omp-error)"
					: delegation.state === "waiting"
						? "text-(--omp-warning)"
						: isLive
							? "text-(--omp-accent)"
							: "text-(--omp-muted)";
		const statusPhrase =
			delegation.state === "done"
				? t("bots.delegation.compactDone", { name: targetName, summary })
				: delegation.state === "running" || delegation.state === "queued"
					? t("bots.delegation.compactRunning", { name: targetName, summary })
					: delegation.state === "waiting"
						? t("bots.delegation.compactWaiting", { name: targetName, summary })
						: delegation.state === "cancelled"
							? t("bots.delegation.compactCancelled", { name: targetName, summary })
							: t("bots.delegation.compactFailed", { name: targetName, summary });

		return (
			<div className="flex max-w-full flex-col items-start">
				<div
					data-bot-delegation={delegation.workRef}
					data-delegation-mode="compact"
					data-state={delegation.state}
					className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-omp-xs"
				>
					<span className={cx("inline-flex shrink-0 items-center", toneClass)}>
						{delegation.state === "running" && <Loader2 size={12} className="animate-spin" />}
						{delegation.state === "queued" && <Clock size={12} />}
						{delegation.state === "waiting" && <HelpCircle size={12} />}
						{delegation.state === "done" && <CheckCircle2 size={12} />}
						{(delegation.state === "failed" || delegation.state === "cancelled") && <XCircle size={12} />}
					</span>
					<span className="min-w-0 truncate text-(--omp-text-secondary)">{statusPhrase}</span>
					<span title={stampTitle} className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
						{stampText}
					</span>
					{onSelectBot && toBot && (
						<>
							<span className="h-3 w-px shrink-0 bg-(--omp-border-muted)" />
							<button
								type="button"
								onClick={() => onSelectBot(toBot.id)}
								title={t("bots.delegation.openTarget", { name: toBot.name })}
								className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:underline"
							>
								<span>{t("bots.delegation.view")}</span>
								<ArrowUpRight size={11} />
							</button>
						</>
					)}
				</div>
				{inlineApprovalBar}
			</div>
		);
	}

	return (
		<div
			data-bot-delegation={delegation.workRef}
			data-delegation-mode="detailed"
			data-state={delegation.state}
			className="omp-bot-card flex flex-col gap-1.5 px-3.5 py-2.5 text-omp-xs"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<span className="omp-bot-surface-subtle inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-omp-xxs font-semibold text-(--omp-accent)">
						<GitBranch size={11} />#{delegation.workRef}
					</span>
					<span className="truncate font-medium text-(--omp-text)">{fromBot?.name ?? delegation.fromBotId}</span>
					<ArrowRight
						size={12}
						className={cx("shrink-0 text-(--omp-muted)", isLive && "omp-bot-handoff-arrow text-(--omp-accent)")}
					/>
					{onSelectBot && toBot ? (
						<button
							type="button"
							onClick={() => onSelectBot(toBot.id)}
							title={t("bots.delegation.openTarget", { name: toBot.name })}
							className="truncate font-semibold text-(--omp-accent) hover:underline"
						>
							{toBot.name}
						</button>
					) : (
						<span className="truncate font-semibold text-(--omp-text)">{targetName}</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-2">
					<span title={stampTitle} className="text-omp-xxs tabular-nums text-(--omp-dim)">
						{stampText}
					</span>
					<span
						className={cx(
							"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
							delegation.state === "done" && "bg-(--omp-success-dim) text-(--omp-success)",
							delegation.state === "failed" && "bg-(--omp-error-dim) text-(--omp-error)",
							delegation.state === "waiting" && "bg-(--omp-warning-dim) text-(--omp-warning)",
							(delegation.state === "running" || delegation.state === "queued") &&
								"bg-(--omp-accent-dim) text-(--omp-accent)",
							delegation.state === "cancelled" && "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{delegation.state === "running" && <Loader2 size={11} className="animate-spin" />}
						{delegation.state === "queued" && <Clock size={11} />}
						{delegation.state === "waiting" && <HelpCircle size={11} />}
						{delegation.state === "done" && <CheckCircle2 size={11} />}
						{(delegation.state === "failed" || delegation.state === "cancelled") && <XCircle size={11} />}
						{stateLabel}
					</span>
				</div>
			</div>
			<div className="line-clamp-2 text-omp-xs text-(--omp-text-secondary)">{delegation.goal}</div>
			{delegation.result && (
				<div className="omp-bot-surface-subtle line-clamp-3 rounded-lg px-2.5 py-1.5 text-omp-xxs text-(--omp-muted)">
					{delegation.result}
				</div>
			)}
			{inlineApprovalBar}
		</div>
	);
}
