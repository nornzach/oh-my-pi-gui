import { ArrowRight, CheckCircle2, Clock, GitBranch, HelpCircle, Loader2, XCircle } from "lucide-react";
import type { BotDelegation, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";

export interface DelegationCardProps {
	delegation: BotDelegation;
	fromBot?: BotProfile;
	toBot?: BotProfile;
	onSelectBot?: (botId: string) => void;
}

export function DelegationCard({ delegation, fromBot, toBot, onSelectBot }: DelegationCardProps) {
	const t = useT();
	const isLive = delegation.state === "running" || delegation.state === "queued" || delegation.state === "waiting";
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

	return (
		<div
			data-bot-delegation={delegation.workRef}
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
						<span className="truncate font-semibold text-(--omp-text)">{toBot?.name ?? delegation.toBotId}</span>
					)}
				</div>
				<span
					className={cx(
						"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
						delegation.state === "done" && "bg-(--omp-success-dim) text-(--omp-success)",
						delegation.state === "failed" && "bg-(--omp-error-dim) text-(--omp-error)",
						delegation.state === "waiting" && "bg-(--omp-warning-dim) text-(--omp-warning)",
						(delegation.state === "running" || delegation.state === "queued") &&
							"bg-(--omp-accent-dim) text-(--omp-accent)",
						delegation.state === "cancelled" && "omp-bot-surface-subtle text-(--omp-muted)",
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
			<div className="line-clamp-2 text-omp-xs text-(--omp-text-secondary)">{delegation.goal}</div>
			{delegation.result && (
				<div className="omp-bot-surface-subtle line-clamp-3 rounded-lg px-2.5 py-1.5 text-omp-xxs text-(--omp-muted)">
					{delegation.result}
				</div>
			)}
		</div>
	);
}
