import { Check, Clock3, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BotRoutineProposal } from "../../../shared/bot-protocol";
import { nextFireAfter } from "../../../shared/schedule";
import { useT } from "../../lib/i18n";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { scheduleLabel, untilLabel } from "../tasks/task-format";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface RoutineProposalCardProps {
	proposal: BotRoutineProposal;
	onDismiss?: (proposalId: string) => void;
}

export function RoutineProposalCard({ proposal, onDismiss }: RoutineProposalCardProps) {
	const t = useT();
	const resolveRoutineProposal = useBotHostStore(state => state.resolveRoutineProposal);
	const undoRoutineProposal = useBotHostStore(state => state.undoRoutineProposal);
	const [busyAction, setBusyAction] = useState<"approve" | "deny" | "undo" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const busyRef = useRef(false);
	const mountedRef = useRef(true);
	const busy = busyAction !== null;
	const pending = proposal.state === "pending";
	const isAutoAppliedReceipt =
		Boolean(proposal.autoApplied) && (proposal.state === "applied" || proposal.state === "reverted");
	const canUndo =
		proposal.state === "applied" &&
		Boolean(proposal.autoApplied) &&
		proposal.action !== "run_now" &&
		(proposal.action === "create" ? Boolean(proposal.resultRoutineId) : Boolean(proposal.previousRoutine));

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: clear stale action error when proposal identity or state transitions
	useEffect(() => {
		setError(null);
	}, [proposal.id, proposal.state]);

	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive);
	const nextRunAt =
		proposal.action !== "delete" && proposal.schedule && proposal.enabled
			? nextFireAfter(proposal.schedule, pending ? Math.max(proposal.createdAt, now) : proposal.createdAt)
			: null;
	const createdLabel = formatBotMessageTimestamp(proposal.createdAt, now, {
		yesterday: t("bots.yesterday"),
		justNow: t("bots.justNow"),
	});

	const answer = async (approved: boolean) => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusyAction(approved ? "approve" : "deny");
		setError(null);
		try {
			await resolveRoutineProposal(proposal.id, approved);
		} catch (cause) {
			if (mountedRef.current) setError(botErrorMessage(cause));
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusyAction(null);
		}
	};

	const handleUndo = async () => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusyAction("undo");
		setError(null);
		try {
			await undoRoutineProposal(proposal.id);
		} catch (cause) {
			if (mountedRef.current) setError(botErrorMessage(cause));
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusyAction(null);
		}
	};

	if (isAutoAppliedReceipt) {
		const reverted = proposal.state === "reverted";
		const freqText = proposal.schedule ? scheduleLabel(t, proposal.schedule) : null;
		return (
			<div
				data-bot-routine-proposal={proposal.state}
				data-auto-applied="true"
				data-proposal-id={proposal.id}
				className="flex flex-col gap-1 rounded-xl border border-(--omp-border-muted)/70 bg-transparent px-3 py-1.5 text-omp-xs"
			>
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2">
						{reverted ? (
							<RotateCcw size={13} className="shrink-0 text-(--omp-muted)" />
						) : (
							<Check size={13} className="shrink-0 text-(--omp-success)" />
						)}
						<span className="truncate text-(--omp-text-secondary)">
							{reverted
								? t("bots.routineProposal.revertedBanner", {
										action: t(`bots.routineProposal.${proposal.action}`),
										name: proposal.name ?? proposal.routineId ?? "",
									})
								: t("bots.routineProposal.autoAppliedBanner", {
										action: t(`bots.routineProposal.${proposal.action}`),
										name: proposal.name ?? proposal.routineId ?? "",
									})}
						</span>
						{!reverted && freqText && (
							<span className="hidden shrink-0 text-omp-xxs text-(--omp-muted) sm:inline">· {freqText}</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-1">
						{canUndo && (
							<Button
								disabled={busy}
								loading={busyAction === "undo"}
								onClick={() => void handleUndo()}
								size="sm"
								variant="ghost"
							>
								{busyAction !== "undo" && <RotateCcw size={12} />}
								{t("bots.routineProposal.undo")}
							</Button>
						)}
						{onDismiss && (
							<button
								type="button"
								disabled={busy}
								aria-label={t("common.close")}
								onClick={() => onDismiss(proposal.id)}
								className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
							>
								<X size={13} />
							</button>
						)}
					</div>
				</div>
				<BotActionError message={error} onDismiss={() => setError(null)} />
			</div>
		);
	}

	const tone =
		proposal.state === "applied"
			? "border-(--omp-success)/35 bg-(--omp-success-dim)"
			: proposal.state === "failed"
				? "border-(--omp-error)/35 bg-(--omp-error-dim)"
				: "";
	const Icon = proposal.state === "applied" ? Check : proposal.state === "failed" ? X : Clock3;
	return (
		<div
			className={`omp-bot-card p-3 ${tone}`}
			data-bot-routine-proposal={proposal.state}
			data-proposal-id={proposal.id}
		>
			<div className="flex items-center gap-2 text-omp-sm font-semibold">
				<Icon size={16} />
				<span>{t(`bots.routineProposal.${proposal.action}`)}</span>
				{proposal.name && <span className="truncate text-(--omp-muted)">· {proposal.name}</span>}
				<span
					title={formatBotExactDateTime(proposal.createdAt)}
					className="ml-auto shrink-0 text-omp-xxs font-normal tabular-nums text-(--omp-dim)"
				>
					{createdLabel}
				</span>
			</div>
			{pending ? (
				<>
					{proposal.prompt && (
						<p className="mt-2 whitespace-pre-wrap text-omp-sm leading-relaxed text-(--omp-text)">
							{proposal.prompt}
						</p>
					)}
					<div className="mt-3 space-y-1 text-omp-xs text-(--omp-muted)">
						{proposal.schedule && (
							<div>
								<span className="font-medium">{t("bots.frequency")}: </span>
								{scheduleLabel(t, proposal.schedule)}
							</div>
						)}
						<div>
							<span className="font-medium">{t("bots.nextRun")}: </span>
							<span title={nextRunAt ? formatBotExactDateTime(nextRunAt) : undefined} className="tabular-nums">
								{nextRunAt ? untilLabel(t, nextRunAt, now) : "—"}
							</span>
						</div>
					</div>
					<p className="mt-3 text-omp-xs text-(--omp-muted)">{t("bots.routineProposal.pendingBody")}</p>
				</>
			) : (
				<p className="mt-2 text-omp-xs text-(--omp-muted)">
					{t(`bots.routineProposal.${proposal.state}`)}
					{proposal.error ? `: ${proposal.error}` : ""}
				</p>
			)}
			<BotActionError className="mt-3" message={error} onDismiss={() => setError(null)} />
			{pending && (
				<div className="mt-3 flex justify-end gap-2">
					<Button
						disabled={busy}
						loading={busyAction === "deny"}
						onClick={() => void answer(false)}
						size="sm"
						variant="ghost"
					>
						{t("common.cancel")}
					</Button>
					<Button
						disabled={busy}
						loading={busyAction === "approve"}
						onClick={() => void answer(true)}
						size="sm"
						variant="primary"
					>
						{busyAction !== "approve" && <Check size={13} />}
						{t("common.confirm")}
					</Button>
				</div>
			)}
		</div>
	);
}
