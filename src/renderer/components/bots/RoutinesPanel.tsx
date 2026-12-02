import { AlertTriangle, ArrowUp, Clock3, Play, RefreshCw, Square, Trash2 } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import type { BotProfile, BotRoutine, BotRun } from "../../../shared/bot-protocol";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog } from "../common";
import { scheduleLabel } from "../tasks/task-format";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { RoutineProposalCard } from "./RoutineProposalCard";

const DEFAULT_DAILY_ROUTINE_CAP = 24;

function formatTime(value: number | null): string {
	if (!value) return "—";
	return new Date(value).toLocaleString();
}

function inferConsecutiveFailures(routine: BotRoutine, runs: BotRun[]): number {
	if (typeof routine.consecutiveFailures === "number" && routine.consecutiveFailures > 0) {
		return routine.consecutiveFailures;
	}
	let count = 0;
	for (const run of runs) {
		if (run.routineId !== routine.id) continue;
		if (run.state === "queued" || run.state === "running" || run.state === "skipped_overlap") continue;
		if (run.state === "failed") count += 1;
		else break;
	}
	return count;
}

export function RoutinesPanel({ bot, onClose }: { bot: BotProfile; onClose?: () => void }) {
	const t = useT();
	const allRoutines = useBotHostStore(state => state.routines);
	const allProposals = useBotHostStore(state => state.routineProposals);
	const allRuns = useBotHostStore(state => state.runs);
	const sendMessage = useBotHostStore(state => state.sendMessage);
	const deleteRoutine = useBotHostStore(state => state.deleteRoutine);
	const toggleRoutine = useBotHostStore(state => state.toggleRoutine);
	const runRoutine = useBotHostStore(state => state.runRoutine);

	const routines = useMemo(() => {
		const filtered = allRoutines.filter(routine => routine.botId === bot.id);
		filtered.sort((a, b) => {
			if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
			return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER);
		});
		return filtered;
	}, [allRoutines, bot.id]);

	const proposals = useMemo(
		() => allProposals.filter(p => p.botId === bot.id && p.state === "pending"),
		[allProposals, bot.id],
	);

	const botRoutineRuns = useMemo(
		() => allRuns.filter(run => run.botId === bot.id && run.trigger === "routine"),
		[allRuns, bot.id],
	);

	const dailyUsed = useMemo(() => {
		const since = Date.now() - 24 * 60 * 60_000;
		return botRoutineRuns.filter(run => run.state !== "skipped_overlap" && run.createdAt >= since).length;
	}, [botRoutineRuns]);

	const [request, setRequest] = useState("");
	const [sending, setSending] = useState(false);
	const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<BotRoutine | null>(null);
	const [error, setError] = useState<string | null>(null);

	const perform = async (routineId: string, action: () => Promise<void>) => {
		if (busyRoutineId) return;
		setBusyRoutineId(routineId);
		setError(null);
		try {
			await action();
		} catch (cause) {
			setError(botErrorMessage(cause));
		} finally {
			setBusyRoutineId(null);
		}
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const content = request.trim();
		if (!content || sending) return;
		setSending(true);
		setError(null);
		try {
			await sendMessage(bot.id, content);
			setRequest("");
			onClose?.();
		} catch (cause) {
			setError(botErrorMessage(cause));
		} finally {
			setSending(false);
		}
	};

	const confirmDelete = async () => {
		if (!deleteTarget || deleting) return;
		setDeleting(true);
		setError(null);
		try {
			await deleteRoutine(deleteTarget.id);
			setDeleteTarget(null);
		} catch (cause) {
			setError(botErrorMessage(cause));
		} finally {
			setDeleting(false);
		}
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col p-3">
			<div className="mb-3 shrink-0 [@media(max-height:420px)]:mb-2">
				<div className="flex items-center justify-between gap-2">
					<h3 className="text-omp-xs font-semibold text-[var(--omp-text)]">{t("bots.routinesTitle")}</h3>
					{(routines.length > 0 || dailyUsed > 0) && (
						<span className="omp-bot-surface-subtle shrink-0 rounded-full px-2 py-0.5 font-mono tabular-nums text-omp-xxs text-(--omp-muted)">
							{t("bots.routines.dailyUsage", { used: dailyUsed, cap: DEFAULT_DAILY_ROUTINE_CAP })}
						</span>
					)}
				</div>
				<p className="mt-1 text-omp-xxs leading-relaxed text-[var(--omp-muted)] [@media(max-height:420px)]:hidden">
					{t("bots.routinesBody")}
				</p>
			</div>
			{!deleteTarget && <BotActionError className="mb-3 shrink-0" message={error} />}
			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pr-1">
				{proposals.map(proposal => (
					<RoutineProposalCard key={proposal.id} proposal={proposal} />
				))}
				{routines.map(routine => {
					const busy = busyRoutineId === routine.id;
					const cadence = scheduleLabel(t, routine.schedule);
					const consecutiveFailures = inferConsecutiveFailures(routine, botRoutineRuns);
					return (
						<div className="omp-bot-card p-3" key={routine.id}>
							<div className="flex items-start gap-2.5">
								<div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-(--omp-accent-dim) text-(--omp-accent)">
									<Clock3 size={14} />
								</div>
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-1.5">
										<span className="truncate text-omp-xs font-semibold text-[var(--omp-text)]">
											{routine.name}
										</span>
										<span
											className={`text-omp-xxs font-medium ${routine.enabled ? "text-(--omp-success)" : "text-[var(--omp-dim)]"}`}
										>
											{routine.enabled ? t("bots.enabled") : t("bots.paused")}
										</span>
										{consecutiveFailures > 0 && (
											<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
												<AlertTriangle size={10} />
												{t("bots.routines.backoff", { count: consecutiveFailures })}
											</span>
										)}
									</div>
									<p className="mt-1 line-clamp-2 text-omp-xs leading-relaxed text-[var(--omp-muted)]">
										{routine.prompt}
									</p>
									<div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-[var(--omp-dim)]">
										<span className="font-medium text-(--omp-text-secondary)">{cadence}</span>
										<span aria-hidden="true">·</span>
										<span>
											{t("bots.nextRun")}: {formatTime(routine.nextRunAt)}
										</span>
									</div>
								</div>
							</div>
							<div className="mt-2.5 flex items-center justify-end gap-1">
								<Button
									aria-label={t("bots.runNow")}
									disabled={busy}
									icon={<Play size={13} />}
									loading={busy}
									onClick={() => void perform(routine.id, () => runRoutine(routine.id))}
									size="sm"
									variant="ghost"
								/>
								<Button
									aria-label={routine.enabled ? t("bots.pause") : t("bots.resume")}
									disabled={busy}
									icon={routine.enabled ? <Square size={13} /> : <RefreshCw size={13} />}
									onClick={() => void perform(routine.id, () => toggleRoutine(routine.id))}
									size="sm"
									variant="ghost"
								/>
								<Button
									aria-label={t("common.delete")}
									disabled={busy}
									icon={<Trash2 size={13} />}
									onClick={() => {
										setError(null);
										setDeleteTarget(routine);
									}}
									size="sm"
									variant="ghost"
								/>
							</div>
						</div>
					);
				})}
				{routines.length === 0 && proposals.length === 0 && (
					<div className="rounded-xl border border-dashed border-(--omp-border-muted) px-4 py-8 text-center text-omp-xs text-(--omp-muted)">
						{t("bots.noRoutines")}
					</div>
				)}
			</div>
			<form className="omp-bot-card mt-3 shrink-0 space-y-2 p-2.5" onSubmit={submit}>
				<textarea
					aria-label={t("bots.routineRequestPlaceholder")}
					className="min-h-16 max-h-36 w-full resize-y rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xs leading-relaxed text-(--omp-text) outline-none focus:border-(--omp-accent)"
					onChange={event => setRequest(event.target.value)}
					placeholder={t("bots.routineRequestPlaceholder")}
					rows={2}
					value={request}
				/>
				<div className="flex justify-end">
					<Button
						disabled={!request.trim()}
						icon={<ArrowUp size={13} />}
						loading={sending}
						size="sm"
						type="submit"
					>
						{t("bots.routineRequestSend")}
					</Button>
				</div>
			</form>
			<ConfirmDialog
				busy={deleting}
				confirmLabel={t("common.delete")}
				message={t("bots.deleteRoutineConfirm", { name: deleteTarget?.name ?? "" })}
				onCancel={() => {
					if (!deleting) setDeleteTarget(null);
				}}
				onConfirm={() => void confirmDelete()}
				open={deleteTarget !== null}
				title={t("bots.deleteRoutineTitle")}
				warning={error}
			/>
		</div>
	);
}
