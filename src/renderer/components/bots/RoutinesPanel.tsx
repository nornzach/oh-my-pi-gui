import {
	AlertTriangle,
	ArrowUp,
	ArrowUpRight,
	ChevronDown,
	ChevronRight,
	Clock3,
	Pause,
	Pencil,
	Play,
	Plus,
	Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import type { BotProfile, BotRoutine, BotRun } from "../../../shared/bot-protocol";
import type { TaskSchedule } from "../../../shared/scheduler-types";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, TextArea } from "../common";
import { scheduleLabel, untilLabel } from "../tasks/task-format";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { RoutineProposalCard } from "./RoutineProposalCard";

const DEFAULT_DAILY_ROUTINE_CAP = 24;

type SchedulePreset = "keep" | "15m" | "30m" | "1h" | "6h" | "daily" | "weekdays" | "weekly" | "cron";

function inferPreset(schedule: TaskSchedule): { preset: SchedulePreset; time: string; cron: string } {
	if (schedule.kind === "interval") {
		if (schedule.everyMs === 15 * 60_000) return { preset: "15m", time: "09:00", cron: "0 9 * * *" };
		if (schedule.everyMs === 30 * 60_000) return { preset: "30m", time: "09:00", cron: "0 9 * * *" };
		if (schedule.everyMs === 60 * 60_000) return { preset: "1h", time: "09:00", cron: "0 9 * * *" };
		if (schedule.everyMs === 6 * 60 * 60_000) return { preset: "6h", time: "09:00", cron: "0 9 * * *" };
		return { preset: "keep", time: "09:00", cron: "0 9 * * *" };
	}
	if (schedule.kind === "cron") {
		const parts = schedule.expr.trim().split(/\s+/);
		if (parts.length === 5 && /^\d+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!)) {
			const time = `${String(Number(parts[1])).padStart(2, "0")}:${String(Number(parts[0])).padStart(2, "0")}`;
			if (parts[2] === "*" && parts[3] === "*" && parts[4] === "*")
				return { preset: "daily", time, cron: schedule.expr };
			if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1-5")
				return { preset: "weekdays", time, cron: schedule.expr };
			if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1")
				return { preset: "weekly", time, cron: schedule.expr };
		}
		return { preset: "cron", time: "09:00", cron: schedule.expr };
	}
	return { preset: "keep", time: "09:00", cron: "0 9 * * *" };
}

function buildScheduleFromPreset(
	preset: Exclude<SchedulePreset, "keep">,
	time: string,
	cronExpr: string,
	preferredTz?: string,
): TaskSchedule {
	const tz = preferredTz || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const [hhRaw, mmRaw] = time.split(":");
	const parsedHh = Number.parseInt(hhRaw ?? "", 10);
	const parsedMm = Number.parseInt(mmRaw ?? "", 10);
	const hh = Number.isFinite(parsedHh) ? Math.max(0, Math.min(23, parsedHh)) : 9;
	const mm = Number.isFinite(parsedMm) ? Math.max(0, Math.min(59, parsedMm)) : 0;
	switch (preset) {
		case "15m":
			return { kind: "interval", everyMs: 15 * 60_000, anchor: Date.now() };
		case "30m":
			return { kind: "interval", everyMs: 30 * 60_000, anchor: Date.now() };
		case "1h":
			return { kind: "interval", everyMs: 60 * 60_000, anchor: Date.now() };
		case "6h":
			return { kind: "interval", everyMs: 6 * 60 * 60_000, anchor: Date.now() };
		case "daily":
			return { kind: "cron", expr: `${mm} ${hh} * * *`, tz };
		case "weekdays":
			return { kind: "cron", expr: `${mm} ${hh} * * 1-5`, tz };
		case "weekly":
			return { kind: "cron", expr: `${mm} ${hh} * * 1`, tz };
		case "cron":
			return { kind: "cron", expr: cronExpr.trim(), tz };
	}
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
	const createRoutine = useBotHostStore(state => state.createRoutine);
	const updateRoutine = useBotHostStore(state => state.updateRoutine);
	const deleteRoutine = useBotHostStore(state => state.deleteRoutine);
	const toggleRoutine = useBotHostStore(state => state.toggleRoutine);
	const runRoutine = useBotHostStore(state => state.runRoutine);
	const requestJumpToRun = useBotHostStore(state => state.requestJumpToRun);

	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);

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

	// Match ALL runs tied to a routine (both scheduled trigger==="routine" AND manual "Run now" trigger==="manual").
	const botRoutineRuns = useMemo(
		() =>
			allRuns
				.filter(run => run.botId === bot.id && Boolean(run.routineId))
				.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt)),
		[allRuns, bot.id],
	);

	const dailyUsed = useMemo(() => {
		const since = now - 24 * 60 * 60_000;
		return botRoutineRuns.filter(run => run.state !== "skipped_overlap" && run.createdAt >= since).length;
	}, [botRoutineRuns, now]);

	const [request, setRequest] = useState("");
	const [sending, setSending] = useState(false);
	const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<BotRoutine | null>(null);
	const [expandedRoutineIds, setExpandedRoutineIds] = useState<Record<string, boolean>>({});
	const [editorOpen, setEditorOpen] = useState(false);
	const [editingRoutine, setEditingRoutine] = useState<BotRoutine | null>(null);
	const [editName, setEditName] = useState("");
	const [editPrompt, setEditPrompt] = useState("");
	const [editPreset, setEditPreset] = useState<SchedulePreset>("daily");
	const [editTime, setEditTime] = useState("09:00");
	const [editCron, setEditCron] = useState("0 9 * * *");
	const [savingEditor, setSavingEditor] = useState(false);
	const [editorError, setEditorError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const openCreateEditor = () => {
		setEditingRoutine(null);
		setEditName("");
		setEditPrompt("");
		setEditPreset("daily");
		setEditTime("09:00");
		setEditCron("0 9 * * *");
		setEditorError(null);
		setEditorOpen(true);
	};

	const openEditEditor = (routine: BotRoutine) => {
		const parsed = inferPreset(routine.schedule);
		setEditingRoutine(routine);
		setEditName(routine.name);
		setEditPrompt(routine.prompt);
		setEditPreset(parsed.preset);
		setEditTime(parsed.time);
		setEditCron(parsed.cron);
		setEditorError(null);
		setEditorOpen(true);
	};

	const handleSaveEditor = async (event: FormEvent) => {
		event.preventDefault();
		const name = editName.trim();
		const prompt = editPrompt.trim();
		if (!name || !prompt || savingEditor) return;
		if (editPreset === "cron" && !editCron.trim()) return;
		setSavingEditor(true);
		setEditorError(null);
		try {
			if (editingRoutine) {
				if (editPreset === "keep") {
					await updateRoutine(editingRoutine.id, { name, prompt });
				} else {
					const existingTz = editingRoutine.schedule.kind === "cron" ? editingRoutine.schedule.tz : undefined;
					const schedule = buildScheduleFromPreset(editPreset, editTime, editCron, existingTz);
					const sameAsExisting =
						(schedule.kind === "interval" &&
							editingRoutine.schedule.kind === "interval" &&
							schedule.everyMs === editingRoutine.schedule.everyMs) ||
						(schedule.kind === "cron" &&
							editingRoutine.schedule.kind === "cron" &&
							schedule.expr === editingRoutine.schedule.expr &&
							schedule.tz === editingRoutine.schedule.tz);
					await updateRoutine(editingRoutine.id, sameAsExisting ? { name, prompt } : { name, prompt, schedule });
				}
			} else {
				const preset = editPreset === "keep" ? "daily" : editPreset;
				const schedule = buildScheduleFromPreset(preset, editTime, editCron);
				await createRoutine({ botId: bot.id, name, prompt, schedule });
			}
			setEditorOpen(false);
		} catch (cause) {
			setEditorError(botErrorMessage(cause));
		} finally {
			setSavingEditor(false);
		}
	};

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

	const submitRequest = async () => {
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

	const submit = (event: FormEvent) => {
		event.preventDefault();
		void submitRequest();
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
			<div className="mb-2.5 flex shrink-0 items-center justify-between gap-2">
				<p className="min-w-0 flex-1 text-omp-xxs leading-relaxed text-(--omp-muted) [@media(max-height:420px)]:hidden">
					{t("bots.routinesBody")}
				</p>
				<div className="flex shrink-0 items-center gap-1.5">
					{(routines.length > 0 || dailyUsed > 0) && (
						<span className="omp-bot-surface-subtle shrink-0 rounded-full px-2 py-0.5 font-mono tabular-nums text-omp-xxs text-(--omp-muted)">
							{t("bots.routines.dailyUsage", { used: dailyUsed, cap: DEFAULT_DAILY_ROUTINE_CAP })}
						</span>
					)}
					<button
						type="button"
						onClick={openCreateEditor}
						title={t("bots.routines.newStructured")}
						className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-border-muted) px-2 py-1 text-omp-xxs font-medium text-(--omp-text)"
					>
						<Plus size={12} />
						<span>{t("bots.routines.newShort")}</span>
					</button>
				</div>
			</div>
			{!deleteTarget && (
				<BotActionError className="mb-2.5 shrink-0" message={error} onDismiss={() => setError(null)} />
			)}
			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pr-1">
				{proposals.map(proposal => (
					<RoutineProposalCard key={proposal.id} proposal={proposal} />
				))}
				{routines.map(routine => {
					const busy = busyRoutineId === routine.id;
					const cadence = scheduleLabel(t, routine.schedule);
					const consecutiveFailures = inferConsecutiveFailures(routine, botRoutineRuns);
					const routineRuns = botRoutineRuns.filter(run => run.routineId === routine.id);
					const latestRoutineRun = routineRuns[0];
					const isRunningNow = routineRuns.some(run => run.state === "running" || run.state === "queued");
					const expanded = Boolean(expandedRoutineIds[routine.id]);
					const nextLabel = routine.nextRunAt ? untilLabel(t, routine.nextRunAt, now) : "—";
					return (
						<div className="omp-bot-card p-3" key={routine.id}>
							<div className="flex items-start gap-2.5">
								<div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-(--omp-accent-dim) text-(--omp-accent)">
									<Clock3 size={14} />
								</div>
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-1.5">
										<span className="max-w-full truncate text-omp-xs font-semibold text-(--omp-text)">
											{routine.name}
										</span>
										<span
											className={`text-omp-xxs font-medium ${routine.enabled ? "text-(--omp-success)" : "text-(--omp-dim)"}`}
										>
											{routine.enabled ? t("bots.enabled") : t("bots.paused")}
										</span>
										{isRunningNow && (
											<span className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
												{t("bots.runState.running")}
											</span>
										)}
										{consecutiveFailures > 0 && (
											<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
												<AlertTriangle size={10} />
												{t("bots.routines.backoff", { count: consecutiveFailures })}
											</span>
										)}
									</div>
									<p
										className={cx(
											"mt-1 text-omp-xs leading-relaxed text-(--omp-muted) whitespace-pre-wrap break-words",
											!expanded && "line-clamp-2",
										)}
									>
										{routine.prompt}
									</p>
									{latestRoutineRun?.state === "failed" && latestRoutineRun.error && (
										<div className="mt-1.5 rounded-lg border border-(--omp-error)/25 bg-(--omp-error-dim) px-2 py-1 text-omp-xxs text-(--omp-text-secondary) break-words">
											<span className="mr-1 font-medium text-(--omp-error)">!</span>
											{latestRoutineRun.error}
										</div>
									)}
									<div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
										<span className="font-medium text-(--omp-text-secondary)">{cadence}</span>
										<span aria-hidden="true">·</span>
										<span
											title={routine.nextRunAt ? formatBotExactDateTime(routine.nextRunAt) : undefined}
											className="tabular-nums"
										>
											{t("bots.nextRun")}: {nextLabel}
										</span>
										{latestRoutineRun && (
											<>
												<span aria-hidden="true">·</span>
												<span
													title={formatBotExactDateTime(
														latestRoutineRun.endedAt ?? latestRoutineRun.createdAt,
													)}
													className={`tabular-nums ${latestRoutineRun.state === "failed" ? "text-(--omp-error)" : ""}`}
												>
													{formatBotMessageTimestamp(
														latestRoutineRun.endedAt ?? latestRoutineRun.createdAt,
														now,
														{
															yesterday: t("bots.yesterday"),
															justNow: t("bots.justNow"),
														},
													)}{" "}
													({t(`bots.runState.${latestRoutineRun.state}` as Parameters<typeof t>[0])})
												</span>
											</>
										)}
									</div>
								</div>
							</div>

							<div className="mt-2 flex items-center justify-between gap-1">
								<button
									type="button"
									onClick={() => setExpandedRoutineIds(prev => ({ ...prev, [routine.id]: !prev[routine.id] }))}
									className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-text)"
								>
									{expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
									<span>{t("bots.routines.historyCount", { count: routineRuns.length })}</span>
								</button>
								<div className="flex items-center gap-0.5">
									<Button
										aria-label={t("bots.runNow")}
										title={t("bots.runNow")}
										disabled={busy}
										icon={<Play size={12} />}
										loading={busy}
										onClick={() => void perform(routine.id, () => runRoutine(routine.id))}
										size="sm"
										variant="ghost"
									/>
									<Button
										aria-label={t("bots.routines.edit")}
										title={t("bots.routines.edit")}
										disabled={busy}
										icon={<Pencil size={12} />}
										onClick={() => openEditEditor(routine)}
										size="sm"
										variant="ghost"
									/>
									<Button
										aria-label={routine.enabled ? t("bots.pause") : t("bots.resume")}
										title={routine.enabled ? t("bots.pause") : t("bots.resume")}
										disabled={busy}
										icon={routine.enabled ? <Pause size={12} /> : <Play size={12} />}
										onClick={() => void perform(routine.id, () => toggleRoutine(routine.id))}
										size="sm"
										variant="ghost"
									/>
									<Button
										aria-label={t("common.delete")}
										title={t("common.delete")}
										disabled={busy}
										icon={<Trash2 size={12} />}
										onClick={() => {
											setError(null);
											setDeleteTarget(routine);
										}}
										size="sm"
										variant="ghost"
									/>
								</div>
							</div>

							{expanded && (
								<div className="mt-2 space-y-1 border-t border-(--omp-border-muted)/70 pt-2">
									{routineRuns.length === 0 ? (
										<div className="text-omp-xxs text-(--omp-dim)">{t("bots.noRuns")}</div>
									) : (
										routineRuns.slice(0, 6).map(run => (
											<div
												key={run.id}
												className="omp-bot-surface-subtle flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-omp-xxs"
											>
												<div className="min-w-0 flex-1">
													<span
														title={formatBotExactDateTime(run.endedAt ?? run.createdAt)}
														className="tabular-nums text-(--omp-text-secondary)"
													>
														{formatBotMessageTimestamp(run.endedAt ?? run.createdAt, now, {
															yesterday: t("bots.yesterday"),
															justNow: t("bots.justNow"),
														})}
													</span>
													<span
														className={cx(
															"ml-1.5 font-medium",
															run.state === "failed"
																? "text-(--omp-error)"
																: run.state === "succeeded"
																	? "text-(--omp-success)"
																	: "text-(--omp-muted)",
														)}
													>
														{t(`bots.runState.${run.state}` as Parameters<typeof t>[0])}
													</span>
													{run.error && (
														<div className="truncate text-(--omp-error)" title={run.error}>
															{run.error}
														</div>
													)}
												</div>
												<button
													type="button"
													onClick={() => {
														requestJumpToRun({ kind: "bot", id: bot.id }, run.id);
														onClose?.();
													}}
													title={t("bots.jumpToChat")}
													className="omp-bot-row inline-flex shrink-0 items-center gap-0.5 px-1.5 py-0.5 text-(--omp-accent)"
												>
													<span>{t("bots.delegation.view")}</span>
													<ArrowUpRight size={11} />
												</button>
											</div>
										))
									)}
								</div>
							)}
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
					onKeyDown={event => {
						if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
							event.preventDefault();
							void submitRequest();
						}
					}}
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
						variant="primary"
						type="submit"
					>
						{t("bots.routineRequestSend")}
					</Button>
				</div>
			</form>
			<Modal
				open={editorOpen}
				onClose={() => {
					if (!savingEditor) setEditorOpen(false);
				}}
				title={editingRoutine ? t("bots.routines.editTitle") : t("bots.routines.createTitle")}
				size="md"
			>
				<form className="space-y-3" onSubmit={handleSaveEditor}>
					<BotActionError message={editorError} onDismiss={() => setEditorError(null)} />
					<div className="space-y-1">
						<label className="block text-omp-xs font-medium text-(--omp-text)" htmlFor="routine-edit-name">
							{t("bots.name")}
						</label>
						<Input
							id="routine-edit-name"
							value={editName}
							onChange={e => setEditName(e.target.value)}
							placeholder={t("bots.routines.namePlaceholder")}
							required
						/>
					</div>
					<div className="space-y-1">
						<label className="block text-omp-xs font-medium text-(--omp-text)" htmlFor="routine-edit-cadence">
							{t("bots.frequency")}
						</label>
						<div className="flex gap-2">
							<select
								id="routine-edit-cadence"
								value={editPreset}
								onChange={e => setEditPreset(e.target.value as SchedulePreset)}
								className="h-9 flex-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
							>
								{editingRoutine && editPreset === "keep" && (
									<option value="keep">
										{t("bots.routines.presetKeep", { schedule: scheduleLabel(t, editingRoutine.schedule) })}
									</option>
								)}
								<option value="15m">{t("bots.routines.preset15m")}</option>
								<option value="30m">{t("bots.routines.preset30m")}</option>
								<option value="1h">{t("bots.routines.preset1h")}</option>
								<option value="6h">{t("bots.routines.preset6h")}</option>
								<option value="daily">{t("bots.routines.presetDaily")}</option>
								<option value="weekdays">{t("bots.routines.presetWeekdays")}</option>
								<option value="weekly">{t("bots.routines.presetWeekly")}</option>
								<option value="cron">{t("bots.routines.presetCron")}</option>
							</select>
							{(editPreset === "daily" || editPreset === "weekdays" || editPreset === "weekly") && (
								<input
									type="time"
									aria-label={t("bots.routines.timeLabel")}
									value={editTime}
									onChange={e => setEditTime(e.target.value)}
									className="h-9 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs tabular-nums text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
								/>
							)}
						</div>
						{editPreset === "cron" && (
							<Input
								value={editCron}
								onChange={e => setEditCron(e.target.value)}
								placeholder="0 9 * * 1-5"
								className="mt-1.5 font-mono"
							/>
						)}
					</div>
					<div className="space-y-1">
						<label className="block text-omp-xs font-medium text-(--omp-text)" htmlFor="routine-edit-prompt">
							{t("bots.routines.promptLabel")}
						</label>
						<TextArea
							id="routine-edit-prompt"
							rows={4}
							value={editPrompt}
							onChange={e => setEditPrompt(e.target.value)}
							placeholder={t("bots.routineRequestPlaceholder")}
							required
						/>
					</div>
					<div className="flex justify-end gap-2 pt-1">
						<Button type="button" variant="ghost" size="sm" onClick={() => setEditorOpen(false)}>
							{t("common.cancel")}
						</Button>
						<Button
							type="submit"
							variant="primary"
							size="sm"
							loading={savingEditor}
							disabled={!editName.trim() || !editPrompt.trim() || (editPreset === "cron" && !editCron.trim())}
						>
							{t("common.save")}
						</Button>
					</div>
				</form>
			</Modal>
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
