import { Check, Clock3, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { BotRoutineProposal } from "../../../shared/bot-protocol";
import { nextFireAfter } from "../../../shared/schedule";
import { useT } from "../../lib/i18n";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { scheduleLabel, untilLabel } from "../tasks/task-format";
import { BotCardActions, BotChatCard, type BotChatCardSettledOutcome } from "./BotChatCard";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface RoutineProposalCardProps {
	proposal: BotRoutineProposal;
	/** Tighter top corner when attached immediately beneath a bot message bubble. */
	attached?: boolean;
	onDismiss?: (proposalId: string) => void;
}

export function RoutineProposalCard({ proposal, attached = false, onDismiss }: RoutineProposalCardProps) {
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

	const titleText = proposal.name
		? `${t(`bots.routineProposal.${proposal.action}`)} · ${proposal.name}`
		: t(`bots.routineProposal.${proposal.action}`);

	if (isAutoAppliedReceipt) {
		const reverted = proposal.state === "reverted";
		const freqText = proposal.schedule ? scheduleLabel(t, proposal.schedule) : null;
		const bannerTitle = reverted
			? t("bots.routineProposal.revertedBanner", {
					action: t(`bots.routineProposal.${proposal.action}`),
					name: proposal.name ?? proposal.routineId ?? "",
				})
			: t("bots.routineProposal.autoAppliedBanner", {
					action: t(`bots.routineProposal.${proposal.action}`),
					name: proposal.name ?? proposal.routineId ?? "",
				});
		return (
			<div className="flex flex-col gap-1">
				<BotChatCard
					title={bannerTitle}
					dataAttrs={{
						"data-bot-routine-proposal": proposal.state,
						"data-auto-applied": "true",
						"data-proposal-id": proposal.id,
					}}
					settled={{
						outcome: reverted ? "reverted" : "approved",
						outcomeLabel: !reverted && freqText ? freqText : t(`bots.routineProposal.${proposal.state}`),
						detail: proposal.prompt ? <p className="whitespace-pre-wrap">{proposal.prompt}</p> : undefined,
						trailing: (
							<span className="ml-1 inline-flex shrink-0 items-center gap-0.5">
								{canUndo && (
									<Button
										disabled={busy}
										loading={busyAction === "undo"}
										onClick={() => void handleUndo()}
										size="sm"
										variant="ghost"
									>
										{busyAction !== "undo" && <RotateCcw size={11} />}
										{t("bots.routineProposal.undo")}
									</Button>
								)}
								{onDismiss && (
									<button
										type="button"
										disabled={busy}
										aria-label={t("common.close")}
										onClick={() => onDismiss(proposal.id)}
										className="rounded-md p-0.5 text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
									>
										<X size={12} />
									</button>
								)}
							</span>
						),
					}}
				/>
				<BotActionError message={error} onDismiss={() => setError(null)} />
			</div>
		);
	}

	if (!pending) {
		const outcome: BotChatCardSettledOutcome =
			proposal.state === "applied"
				? "approved"
				: proposal.state === "failed"
					? "failed"
					: proposal.state === "reverted"
						? "reverted"
						: "rejected";
		return (
			<BotChatCard
				title={titleText}
				timestamp={<span title={formatBotExactDateTime(proposal.createdAt)}>{createdLabel}</span>}
				dataAttrs={{
					"data-bot-routine-proposal": proposal.state,
					"data-proposal-id": proposal.id,
				}}
				settled={{
					outcome,
					outcomeLabel: t(`bots.routineProposal.${proposal.state}`),
					detail:
						proposal.error || proposal.prompt ? (
							<div className="space-y-1">
								{proposal.error && <p className="text-(--omp-error)">{proposal.error}</p>}
								{proposal.prompt && <p className="whitespace-pre-wrap">{proposal.prompt}</p>}
							</div>
						) : undefined,
				}}
			/>
		);
	}

	return (
		<BotChatCard
			title={titleText}
			icon={<Clock3 size={15} className="text-(--omp-accent)" />}
			tone="accent"
			attached={attached}
			timestamp={<span title={formatBotExactDateTime(proposal.createdAt)}>{createdLabel}</span>}
			dataAttrs={{
				"data-bot-routine-proposal": proposal.state,
				"data-proposal-id": proposal.id,
			}}
			actions={
				<BotCardActions>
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
				</BotCardActions>
			}
		>
			{proposal.prompt && (
				<p className="whitespace-pre-wrap text-omp-sm leading-relaxed text-(--omp-text)">{proposal.prompt}</p>
			)}
			<div className="space-y-1 text-omp-xs text-(--omp-muted)">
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
			<p className="text-omp-xs text-(--omp-muted)">{t("bots.routineProposal.pendingBody")}</p>
			<BotActionError message={error} onDismiss={() => setError(null)} />
		</BotChatCard>
	);
}
