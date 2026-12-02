import { Check, Clock3, X } from "lucide-react";
import { useState } from "react";
import type { BotRoutineProposal } from "../../../shared/bot-protocol";
import { nextFireAfter } from "../../../shared/schedule";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { scheduleLabel } from "../tasks/task-format";
import { BotActionError, botErrorMessage } from "./BotFeedback";

function formatTime(value: number | null): string {
	if (!value) return "—";
	return new Date(value).toLocaleString();
}

export function RoutineProposalCard({ proposal }: { proposal: BotRoutineProposal }) {
	const t = useT();
	const resolveRoutineProposal = useBotHostStore(state => state.resolveRoutineProposal);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pending = proposal.state === "pending";
	const nextRunAt =
		proposal.schedule && proposal.enabled ? nextFireAfter(proposal.schedule, proposal.createdAt) : null;
	const answer = async (approved: boolean) => {
		setBusy(true);
		setError(null);
		try {
			await resolveRoutineProposal(proposal.id, approved);
		} catch (cause) {
			setError(botErrorMessage(cause));
		} finally {
			setBusy(false);
		}
	};
	const tone =
		proposal.state === "applied"
			? "border-(--omp-success) bg-(--omp-success-dim)"
			: proposal.state === "failed"
				? "border-(--omp-error) bg-(--omp-error-dim)"
				: "border-(--omp-border-muted)";
	const Icon = proposal.state === "applied" ? Check : proposal.state === "failed" ? X : Clock3;
	return (
		<div
			className={`rounded-2xl border p-4 ${tone}`}
			data-bot-routine-proposal={proposal.state}
			data-proposal-id={proposal.id}
		>
			<div className="flex items-center gap-2 text-omp-sm font-semibold">
				<Icon size={16} />
				<span>{t(`bots.routineProposal.${proposal.action}`)}</span>
				{proposal.name && <span className="truncate text-(--omp-muted)">· {proposal.name}</span>}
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
							{formatTime(nextRunAt)}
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
			<BotActionError className="mt-3" message={error} />
			{pending && (
				<div className="mt-3 flex justify-end gap-2">
					<Button disabled={busy} onClick={() => void answer(false)} size="sm" variant="ghost">
						{t("common.cancel")}
					</Button>
					<Button disabled={busy} loading={busy} onClick={() => void answer(true)} size="sm">
						{!busy && <Check size={13} />}
						{t("common.confirm")}
					</Button>
				</div>
			)}
		</div>
	);
}
