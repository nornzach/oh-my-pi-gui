import {
	AlertTriangle,
	ArrowUp,
	ArrowUpRight,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	Copy,
	FolderSync,
	Pause,
	Pencil,
	Play,
	Plus,
	Trash2,
	Webhook,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotFileWatch, BotProfile, BotRoutine, BotRun, BotWebhook } from "../../../shared/bot-protocol";
import { isValidTimeZone, validateRoutineSchedule } from "../../../shared/schedule";
import type { TaskSchedule } from "../../../shared/scheduler-types";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, TextArea } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { scheduleLabel, untilLabel } from "../tasks/task-format";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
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
			const minute = Number(parts[0]);
			const hour = Number(parts[1]);
			if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
				const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
				if (parts[2] === "*" && parts[3] === "*" && parts[4] === "*")
					return { preset: "daily", time, cron: schedule.expr };
				if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1-5")
					return { preset: "weekdays", time, cron: schedule.expr };
				if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1")
					return { preset: "weekly", time, cron: schedule.expr };
			}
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
	const fallbackTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const tz = preferredTz && isValidTimeZone(preferredTz) ? preferredTz : fallbackTz;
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
	if (typeof routine.consecutiveFailures === "number") {
		return Math.max(0, routine.consecutiveFailures);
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
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(state => state.hostMode);
	const connected = useBotHostStore(state => state.connected);
	const connectionState = useBotHostStore(state => state.connectionState);
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const connection = useBotHostStore(state => state.connection);
	const allRoutines = useBotHostStore(state => state.routines);
	const allProposals = useBotHostStore(state => state.routineProposals);
	const allRuns = useBotHostStore(state => state.runs);
	const serverDailyUsed = useBotHostStore(state => state.dailyRoutineRunsByBot[bot.id]);
	const sendMessage = useBotHostStore(state => state.sendMessage);
	const createRoutine = useBotHostStore(state => state.createRoutine);
	const updateRoutine = useBotHostStore(state => state.updateRoutine);
	const deleteRoutine = useBotHostStore(state => state.deleteRoutine);
	const toggleRoutine = useBotHostStore(state => state.toggleRoutine);
	const runRoutine = useBotHostStore(state => state.runRoutine);
	const requestJumpToRun = useBotHostStore(state => state.requestJumpToRun);
	const listWebhooks = useBotHostStore(state => state.listWebhooks);
	const createWebhook = useBotHostStore(state => state.createWebhook);
	const updateWebhook = useBotHostStore(state => state.updateWebhook);
	const deleteWebhook = useBotHostStore(state => state.deleteWebhook);
	const listFileWatches = useBotHostStore(state => state.listFileWatches);
	const createFileWatch = useBotHostStore(state => state.createFileWatch);
	const updateFileWatch = useBotHostStore(state => state.updateFileWatch);
	const deleteFileWatch = useBotHostStore(state => state.deleteFileWatch);

	const now = useMinuteTick(workspaceActive);

	const routines = useMemo(() => {
		const filtered = allRoutines.filter(
			routine => routine.botId === bot.id && !(routine.track && routine.track !== "custom"),
		);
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
		const localCount = botRoutineRuns.filter(
			run => run.trigger === "routine" && run.state !== "skipped_overlap" && run.createdAt >= since,
		).length;
		return typeof serverDailyUsed === "number" ? Math.max(serverDailyUsed, localCount) : localCount;
	}, [botRoutineRuns, now, serverDailyUsed]);

	// ECO-2: Event triggers (File Watches in local mode, Inbound Webhooks in docker/remote mode)
	const [webhooks, setWebhooks] = useState<BotWebhook[]>([]);
	const [fileWatches, setFileWatches] = useState<BotFileWatch[]>([]);
	const [triggerFormOpen, setTriggerFormOpen] = useState(false);
	const [triggerName, setTriggerName] = useState("");
	const [triggerPath, setTriggerPath] = useState(bot.workDir ?? "");
	const [triggerGlob, setTriggerGlob] = useState("**/*");
	const [triggerPrompt, setTriggerPrompt] = useState("");
	const [triggerBusy, setTriggerBusy] = useState(false);
	const [busyTriggerIds, setBusyTriggerIds] = useState<Record<string, boolean>>({});
	const [createdSecret, setCreatedSecret] = useState<{ id: string; secret: string } | null>(null);
	const [copiedSecretPart, setCopiedSecretPart] = useState<"url" | "secret" | null>(null);
	const [deleteTriggerTarget, setDeleteTriggerTarget] = useState<{
		kind: "watch" | "webhook";
		id: string;
		name: string;
	} | null>(null);
	const [deletingTrigger, setDeletingTrigger] = useState(false);
	const [deleteTriggerError, setDeleteTriggerError] = useState<string | null>(null);
	const copySecretTimerRef = useRef<number | null>(null);
	const triggerReqIdRef = useRef(0);
	const mountedRef = useRef(true);
	const botIdRef = useRef(bot.id);
	botIdRef.current = bot.id;
	const triggerBusyRef = useRef(false);
	const busyTriggersRef = useRef<Set<string>>(new Set());
	const busyRoutinesRef = useRef<Set<string>>(new Set());
	const savingEditorRef = useRef(false);
	const sendingRef = useRef(false);
	const deletingRef = useRef(false);
	const deletingTriggerRef = useRef(false);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (copySecretTimerRef.current !== null) window.clearTimeout(copySecretTimerRef.current);
		};
	}, []);

	const copyWebhookPart = (kind: "url" | "secret", text: string) => {
		if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
		void navigator.clipboard
			.writeText(text)
			.then(() => {
				if (!mountedRef.current) return;
				setCopiedSecretPart(kind);
				if (copySecretTimerRef.current !== null) window.clearTimeout(copySecretTimerRef.current);
				copySecretTimerRef.current = window.setTimeout(() => {
					if (mountedRef.current) setCopiedSecretPart(null);
				}, 1800);
			})
			.catch(cause => {
				if (mountedRef.current) setError(botErrorMessage(cause));
			});
	};

	const confirmDeleteTrigger = async () => {
		if (!deleteTriggerTarget || deletingTriggerRef.current) return;
		if (isRemoteDisconnected) {
			setDeleteTriggerError(t("bots.error.notConnected"));
			return;
		}
		const target = deleteTriggerTarget;
		const targetBotId = bot.id;
		deletingTriggerRef.current = true;
		setDeletingTrigger(true);
		setDeleteTriggerError(null);
		try {
			if (target.kind === "watch") {
				await deleteFileWatch(target.id);
			} else {
				await deleteWebhook(target.id);
			}
			if (!mountedRef.current || botIdRef.current !== targetBotId) return;
			setDeleteTriggerTarget(null);
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setDeleteTriggerError(botErrorMessage(cause));
			}
		} finally {
			deletingTriggerRef.current = false;
			if (mountedRef.current) setDeletingTrigger(false);
		}
	};

	const loadTriggers = useCallback(async () => {
		const reqId = ++triggerReqIdRef.current;
		try {
			if (hostMode === "local") {
				const list = await listFileWatches(bot.id);
				if (!mountedRef.current || reqId !== triggerReqIdRef.current) return;
				setFileWatches(list);
				setWebhooks([]);
			} else if (connected || connectionState === "connected") {
				const list = await listWebhooks(bot.id);
				if (!mountedRef.current || reqId !== triggerReqIdRef.current) return;
				setWebhooks(list);
				setFileWatches([]);
			} else {
				setWebhooks([]);
				setFileWatches([]);
			}
		} catch {
			// non-fatal
		}
	}, [bot.id, connected, connectionState, hostMode, listFileWatches, listWebhooks]);

	useEffect(() => {
		void loadTriggers();
	}, [loadTriggers]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset bot-scoped dialogs, drafts, and one-time secrets when switching bots or host mode
	useEffect(() => {
		setTriggerPath(bot.workDir ?? "");
		setCreatedSecret(null);
		setCopiedSecretPart(null);
		setTriggerFormOpen(false);
		setEditorOpen(false);
		setEditingRoutine(null);
		setDeleteTarget(null);
		setDeleteTriggerTarget(null);
		setError(null);
		setEditorError(null);
		setDeleteRoutineError(null);
		setDeleteTriggerError(null);
	}, [bot.id, bot.workDir, hostMode]);

	const runTriggerAction = async (id: string, fn: () => Promise<unknown>) => {
		if (isRemoteDisconnected || busyTriggersRef.current.has(id)) return;
		const targetBotId = bot.id;
		busyTriggersRef.current.add(id);
		setBusyTriggerIds(prev => ({ ...prev, [id]: true }));
		setError(null);
		try {
			await fn();
			if (mountedRef.current && botIdRef.current === targetBotId) {
				await loadTriggers();
			}
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setError(botErrorMessage(cause));
			}
		} finally {
			busyTriggersRef.current.delete(id);
			if (mountedRef.current) {
				setBusyTriggerIds(prev => {
					const next = { ...prev };
					delete next[id];
					return next;
				});
			}
		}
	};

	const handleCreateTrigger = async (event: FormEvent) => {
		event.preventDefault();
		const name = triggerName.trim();
		if (!name || isRemoteDisconnected || triggerBusyRef.current) return;
		const targetBotId = bot.id;
		triggerBusyRef.current = true;
		setTriggerBusy(true);
		setError(null);
		try {
			if (hostMode === "local") {
				const watchPath = triggerPath.trim() || bot.workDir || "";
				if (!watchPath) throw new Error(t("bots.triggers.pathRequired"));
				await createFileWatch({
					botId: targetBotId,
					name,
					watchPath,
					glob: triggerGlob.trim() || "**/*",
					promptTemplate: triggerPrompt.trim() || undefined,
				});
			} else {
				const res = await createWebhook({
					botId: targetBotId,
					name,
					promptTemplate: triggerPrompt.trim() || undefined,
				});
				if (mountedRef.current && botIdRef.current === targetBotId) {
					setCreatedSecret({ id: res.webhook.id, secret: res.secret });
				}
			}
			if (!mountedRef.current || botIdRef.current !== targetBotId) return;
			setTriggerName("");
			setTriggerPrompt("");
			setTriggerFormOpen(false);
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setError(botErrorMessage(cause));
			}
		} finally {
			triggerBusyRef.current = false;
			if (mountedRef.current) setTriggerBusy(false);
		}
	};

	const [request, setRequest] = useState("");
	const [sending, setSending] = useState(false);
	const [busyRoutineActions, setBusyRoutineActions] = useState<Record<string, "run" | "toggle">>({});
	const [deleting, setDeleting] = useState(false);
	const [deleteTarget, setDeleteTarget] = useState<BotRoutine | null>(null);
	const [deleteRoutineError, setDeleteRoutineError] = useState<string | null>(null);
	const [expandedRoutineIds, setExpandedRoutineIds] = useState<Record<string, boolean>>({});
	const [editorOpen, setEditorOpen] = useState(false);
	const [editingRoutine, setEditingRoutine] = useState<BotRoutine | null>(null);
	const [editName, setEditName] = useState("");
	const [editPrompt, setEditPrompt] = useState("");
	const [editPreset, setEditPreset] = useState<SchedulePreset>("daily");
	const [editTime, setEditTime] = useState("09:00");
	const [editCron, setEditCron] = useState("0 9 * * *");
	const [editQuietOnOk, setEditQuietOnOk] = useState(false);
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
		setEditQuietOnOk(false);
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
		setEditQuietOnOk(Boolean(routine.suppressNoop || routine.mode === "heartbeat"));
		setEditorError(null);
		setEditorOpen(true);
	};

	const handleSaveEditor = async (event: FormEvent) => {
		event.preventDefault();
		const name = editName.trim();
		const prompt = editPrompt.trim();
		if (!name || !prompt || savingEditorRef.current) return;
		if (isRemoteDisconnected) {
			setEditorError(t("bots.error.notConnected"));
			return;
		}
		if (editPreset === "cron" && !editCron.trim()) return;
		const liveEditing = editingRoutine ? (routines.find(r => r.id === editingRoutine.id) ?? editingRoutine) : null;
		let computedSchedule: TaskSchedule | null = null;
		if (!liveEditing || editPreset !== "keep") {
			const preset = editPreset === "keep" ? "daily" : editPreset;
			const existingTz = liveEditing?.schedule.kind === "cron" ? liveEditing.schedule.tz : undefined;
			computedSchedule = buildScheduleFromPreset(preset, editTime, editCron, existingTz);
			if (preset === "cron") {
				const check = validateRoutineSchedule(
					computedSchedule,
					Date.now(),
					liveEditing ? liveEditing.enabled : true,
				);
				if (!check.ok) {
					setEditorError(check.error);
					return;
				}
			}
		}
		const targetBotId = bot.id;
		savingEditorRef.current = true;
		setSavingEditor(true);
		setEditorError(null);
		try {
			if (liveEditing) {
				const initialQuietOnOk = Boolean(liveEditing.suppressNoop || liveEditing.mode === "heartbeat");
				const quietPatch: Partial<Pick<BotRoutine, "mode" | "suppressNoop">> =
					editQuietOnOk !== initialQuietOnOk
						? {
								mode: editQuietOnOk ? "heartbeat" : "full",
								suppressNoop: editQuietOnOk,
							}
						: {};
				if (editPreset === "keep" || !computedSchedule) {
					await updateRoutine(liveEditing.id, { name, prompt, ...quietPatch });
				} else {
					const sameAsExisting =
						(computedSchedule.kind === "interval" &&
							liveEditing.schedule.kind === "interval" &&
							computedSchedule.everyMs === liveEditing.schedule.everyMs) ||
						(computedSchedule.kind === "cron" &&
							liveEditing.schedule.kind === "cron" &&
							computedSchedule.expr === liveEditing.schedule.expr &&
							computedSchedule.tz === liveEditing.schedule.tz);
					await updateRoutine(
						liveEditing.id,
						sameAsExisting
							? { name, prompt, ...quietPatch }
							: { name, prompt, schedule: computedSchedule, ...quietPatch },
					);
				}
			} else if (computedSchedule) {
				await createRoutine({
					botId: targetBotId,
					name,
					prompt,
					schedule: computedSchedule,
					...(editQuietOnOk ? { mode: "heartbeat" as const, suppressNoop: true } : {}),
				});
			}
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setEditorOpen(false);
			}
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setEditorError(botErrorMessage(cause));
			}
		} finally {
			savingEditorRef.current = false;
			if (mountedRef.current) setSavingEditor(false);
		}
	};

	const perform = async (routineId: string, kind: "run" | "toggle", action: () => Promise<void>) => {
		if (busyRoutinesRef.current.has(routineId)) return;
		if (isRemoteDisconnected) {
			setError(t("bots.error.notConnected"));
			return;
		}
		const targetBotId = bot.id;
		busyRoutinesRef.current.add(routineId);
		setBusyRoutineActions(prev => ({ ...prev, [routineId]: kind }));
		setError(null);
		try {
			await action();
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setError(botErrorMessage(cause));
			}
		} finally {
			busyRoutinesRef.current.delete(routineId);
			if (mountedRef.current) {
				setBusyRoutineActions(prev => {
					const next = { ...prev };
					delete next[routineId];
					return next;
				});
			}
		}
	};

	const submitRequest = async () => {
		const content = request.trim();
		if (!content || sendingRef.current) return;
		if (isRemoteDisconnected) {
			setError(t("bots.error.notConnected"));
			return;
		}
		const targetBotId = bot.id;
		sendingRef.current = true;
		setSending(true);
		setError(null);
		try {
			await sendMessage(targetBotId, content);
			if (!mountedRef.current || botIdRef.current !== targetBotId) return;
			setRequest("");
			onClose?.();
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setError(botErrorMessage(cause));
			}
		} finally {
			sendingRef.current = false;
			if (mountedRef.current) setSending(false);
		}
	};

	const submit = (event: FormEvent) => {
		event.preventDefault();
		void submitRequest();
	};

	const confirmDelete = async () => {
		if (!deleteTarget || deletingRef.current) return;
		if (isRemoteDisconnected) {
			setDeleteRoutineError(t("bots.error.notConnected"));
			return;
		}
		const target = deleteTarget;
		const targetBotId = bot.id;
		deletingRef.current = true;
		setDeleting(true);
		setDeleteRoutineError(null);
		try {
			await deleteRoutine(target.id);
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setDeleteTarget(null);
			}
		} catch (cause) {
			if (mountedRef.current && botIdRef.current === targetBotId) {
				setDeleteRoutineError(botErrorMessage(cause));
			}
		} finally {
			deletingRef.current = false;
			if (mountedRef.current) setDeleting(false);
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
						disabled={isRemoteDisconnected}
						onClick={openCreateEditor}
						title={t("bots.routines.newStructured")}
						className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-border-muted) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
					>
						<Plus size={12} />
						<span>{t("bots.routines.newShort")}</span>
					</button>
				</div>
			</div>
			<BotActionError className="mb-2.5 shrink-0" message={error} onDismiss={() => setError(null)} />
			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pr-1">
				{proposals.map(proposal => (
					<RoutineProposalCard key={proposal.id} proposal={proposal} />
				))}
				{routines.map(routine => {
					const busyAction = busyRoutineActions[routine.id];
					const busy = Boolean(busyAction);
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
										{(routine.suppressNoop || routine.mode === "heartbeat") && (
											<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted)">
												{t("bots.routines.quietBadge")}
											</span>
										)}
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
									aria-expanded={expanded}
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
										disabled={busy || isRemoteDisconnected}
										icon={<Play size={12} />}
										loading={busyAction === "run"}
										onClick={() => void perform(routine.id, "run", () => runRoutine(routine.id))}
										size="sm"
										variant="ghost"
									/>
									<Button
										aria-label={t("bots.routines.edit")}
										title={t("bots.routines.edit")}
										disabled={busy || isRemoteDisconnected}
										icon={<Pencil size={12} />}
										onClick={() => openEditEditor(routine)}
										size="sm"
										variant="ghost"
									/>
									<Button
										aria-label={routine.enabled ? t("bots.pause") : t("bots.resume")}
										title={routine.enabled ? t("bots.pause") : t("bots.resume")}
										disabled={busy || isRemoteDisconnected}
										icon={routine.enabled ? <Pause size={12} /> : <Play size={12} />}
										loading={busyAction === "toggle"}
										onClick={() => void perform(routine.id, "toggle", () => toggleRoutine(routine.id))}
										size="sm"
										variant="ghost"
									/>
									<Button
										aria-label={t("common.delete")}
										title={t("common.delete")}
										disabled={busy || isRemoteDisconnected}
										icon={<Trash2 size={12} />}
										onClick={() => {
											setDeleteRoutineError(null);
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

				{/* ECO-2: Event-driven triggers (File Watches in local mode, Inbound Webhooks in remote/docker mode) */}
				<div className="omp-bot-card mt-3 p-2.5" data-bot-event-triggers="">
					<div className="flex items-center justify-between gap-2">
						<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
							{hostMode === "local" ? (
								<FolderSync size={13} className="shrink-0 text-(--omp-accent)" />
							) : (
								<Webhook size={13} className="shrink-0 text-(--omp-accent)" />
							)}
							<span>
								{hostMode === "local" ? t("bots.triggers.fileWatchesTitle") : t("bots.triggers.webhooksTitle")}
							</span>
						</div>
						<button
							type="button"
							aria-expanded={triggerFormOpen}
							disabled={isRemoteDisconnected}
							onClick={() => setTriggerFormOpen(prev => !prev)}
							className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-border-muted) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
						>
							<Plus size={11} />
							<span>{t("bots.triggers.add")}</span>
						</button>
					</div>

					{createdSecret &&
						(() => {
							const hookUrl = connection?.baseUrl
								? `${connection.baseUrl.replace(/\/+$/, "")}/hooks/${createdSecret.id}`
								: `/hooks/${createdSecret.id}`;
							return (
								<div className="mt-2 space-y-1.5 rounded-lg border border-(--omp-accent)/30 bg-(--omp-accent-dim) p-2 text-omp-xxs">
									<div className="font-medium text-(--omp-text)">{t("bots.triggers.secretOnceHint")}</div>
									<div className="flex items-center justify-between gap-2 font-mono text-(--omp-text-secondary)">
										<span className="min-w-0 truncate select-all" title={hookUrl}>
											{hookUrl}
										</span>
										<button
											type="button"
											onClick={() => copyWebhookPart("url", hookUrl)}
											title={t("bots.triggers.copyUrl")}
											className="inline-flex shrink-0 items-center gap-1 rounded border border-(--omp-border) px-1.5 py-0.5 text-(--omp-text)"
										>
											{copiedSecretPart === "url" ? (
												<Check size={10} className="text-(--omp-success)" />
											) : (
												<Copy size={10} />
											)}
											<span>
												{copiedSecretPart === "url"
													? t("bots.remoteDeploy.copied")
													: t("bots.triggers.copyUrl")}
											</span>
										</button>
									</div>
									<div className="flex items-center justify-between gap-2 font-mono text-(--omp-text)">
										<span className="min-w-0 truncate select-all" title={createdSecret.secret}>
											{createdSecret.secret}
										</span>
										<button
											type="button"
											onClick={() => copyWebhookPart("secret", createdSecret.secret)}
											title={t("bots.triggers.copySecret")}
											className="inline-flex shrink-0 items-center gap-1 rounded border border-(--omp-border) px-1.5 py-0.5 text-(--omp-text)"
										>
											{copiedSecretPart === "secret" ? (
												<Check size={10} className="text-(--omp-success)" />
											) : (
												<Copy size={10} />
											)}
											<span>
												{copiedSecretPart === "secret"
													? t("bots.remoteDeploy.copied")
													: t("bots.triggers.copySecret")}
											</span>
										</button>
									</div>
								</div>
							);
						})()}

					{triggerFormOpen && (
						<form className="mt-2 space-y-1.5" onSubmit={event => void handleCreateTrigger(event)}>
							<Input
								fieldSize="xs"
								aria-label={t("bots.triggers.namePlaceholder")}
								value={triggerName}
								onChange={e => setTriggerName(e.target.value)}
								placeholder={t("bots.triggers.namePlaceholder")}
								className="min-h-7"
								required
							/>
							{hostMode === "local" && (
								<div className="flex gap-1.5">
									<Input
										fieldSize="xs"
										aria-label={t("bots.triggers.pathPlaceholder")}
										wrapperClassName="min-w-0 flex-1"
										value={triggerPath}
										onChange={e => setTriggerPath(e.target.value)}
										placeholder={t("bots.triggers.pathPlaceholder")}
										className="min-h-7 font-mono"
										required
									/>
									<Input
										fieldSize="xs"
										aria-label="Glob pattern"
										wrapperClassName="w-24 shrink-0"
										value={triggerGlob}
										onChange={e => setTriggerGlob(e.target.value)}
										placeholder="**/*.ts"
										className="min-h-7 font-mono"
									/>
								</div>
							)}
							<Input
								fieldSize="xs"
								aria-label={t("bots.triggers.promptPlaceholder")}
								value={triggerPrompt}
								onChange={e => setTriggerPrompt(e.target.value)}
								placeholder={t("bots.triggers.promptPlaceholder")}
								className="min-h-7"
							/>
							<div className="flex justify-end gap-1.5">
								<Button type="button" size="sm" variant="ghost" onClick={() => setTriggerFormOpen(false)}>
									{t("common.cancel")}
								</Button>
								<Button
									type="submit"
									size="sm"
									variant="primary"
									loading={triggerBusy}
									disabled={
										isRemoteDisconnected ||
										!triggerName.trim() ||
										(hostMode === "local" && !triggerPath.trim() && !bot.workDir)
									}
								>
									{t("common.save")}
								</Button>
							</div>
						</form>
					)}

					<div className="mt-2 space-y-1.5">
						{hostMode === "local" ? (
							fileWatches.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-muted)">{t("bots.triggers.emptyWatches")}</div>
							) : (
								fileWatches.map(watchItem => {
									const isTriggerBusy = Boolean(busyTriggerIds[watchItem.id]);
									return (
										<div
											key={watchItem.id}
											className="omp-bot-surface-subtle flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-omp-xxs"
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5 font-medium text-(--omp-text)">
													<span className="truncate">{watchItem.name}</span>
													<span
														className={watchItem.enabled ? "text-(--omp-success)" : "text-(--omp-dim)"}
													>
														{watchItem.enabled ? t("bots.enabled") : t("bots.paused")}
													</span>
												</div>
												<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
													{watchItem.watchPath} ({watchItem.glob})
												</div>
											</div>
											<div className="flex shrink-0 items-center gap-0.5">
												<Button
													size="sm"
													variant="ghost"
													disabled={isTriggerBusy || isRemoteDisconnected}
													aria-label={watchItem.enabled ? t("bots.pause") : t("bots.resume")}
													icon={watchItem.enabled ? <Pause size={11} /> : <Play size={11} />}
													onClick={() =>
														void runTriggerAction(watchItem.id, () =>
															updateFileWatch(watchItem.id, { enabled: !watchItem.enabled }),
														)
													}
												/>
												<Button
													size="sm"
													variant="ghost"
													disabled={isTriggerBusy || isRemoteDisconnected}
													aria-label={t("common.delete")}
													icon={<Trash2 size={11} />}
													onClick={() => {
														setDeleteTriggerError(null);
														setDeleteTriggerTarget({
															kind: "watch",
															id: watchItem.id,
															name: watchItem.name,
														});
													}}
												/>
											</div>
										</div>
									);
								})
							)
						) : webhooks.length === 0 ? (
							<div className="text-omp-xxs text-(--omp-muted)">{t("bots.triggers.emptyWebhooks")}</div>
						) : (
							webhooks.map(hook => {
								const isTriggerBusy = Boolean(busyTriggerIds[hook.id]);
								return (
									<div
										key={hook.id}
										className="omp-bot-surface-subtle flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-omp-xxs"
									>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-1.5 font-medium text-(--omp-text)">
												<span className="truncate">{hook.name}</span>
												<span className={hook.enabled ? "text-(--omp-success)" : "text-(--omp-dim)"}>
													{hook.enabled ? t("bots.enabled") : t("bots.paused")}
												</span>
											</div>
											<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
												POST /hooks/{hook.id} · {hook.secretPreview}
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-0.5">
											<Button
												size="sm"
												variant="ghost"
												disabled={isTriggerBusy || isRemoteDisconnected}
												aria-label={hook.enabled ? t("bots.pause") : t("bots.resume")}
												icon={hook.enabled ? <Pause size={11} /> : <Play size={11} />}
												onClick={() =>
													void runTriggerAction(hook.id, () =>
														updateWebhook(hook.id, { enabled: !hook.enabled }),
													)
												}
											/>
											<Button
												size="sm"
												variant="ghost"
												disabled={isTriggerBusy || isRemoteDisconnected}
												aria-label={t("common.delete")}
												icon={<Trash2 size={11} />}
												onClick={() => {
													setDeleteTriggerError(null);
													setDeleteTriggerTarget({ kind: "webhook", id: hook.id, name: hook.name });
												}}
											/>
										</div>
									</div>
								);
							})
						)}
					</div>
				</div>
			</div>
			<form className="omp-bot-card mt-3 shrink-0 space-y-2 p-2.5" onSubmit={submit}>
				<textarea
					aria-label={t("bots.routineRequestPlaceholder")}
					className="min-h-16 max-h-36 w-full resize-y rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xs leading-relaxed text-(--omp-text) outline-none focus:border-(--omp-accent)"
					onChange={event => setRequest(event.target.value)}
					onKeyDown={event => {
						if (isImeKeyEvent(event)) return;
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
						disabled={!request.trim() || sending || isRemoteDisconnected}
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
				open={workspaceActive && editorOpen}
				onClose={() => {
					if (!savingEditor) setEditorOpen(false);
				}}
				title={editingRoutine ? t("bots.routines.editTitle") : t("bots.routines.createTitle")}
				size="md"
			>
				<form className="space-y-3" onSubmit={handleSaveEditor}>
					<BotActionError
						message={isRemoteDisconnected ? t("bots.error.notConnected") : editorError}
						onDismiss={isRemoteDisconnected ? undefined : () => setEditorError(null)}
					/>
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
								aria-label={t("bots.routines.presetCron")}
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
					<div className="omp-bot-surface-subtle flex items-start justify-between gap-2 rounded-xl p-2.5">
						<div className="min-w-0">
							<div className="text-omp-xs font-medium text-(--omp-text)">{t("bots.routines.quietLabel")}</div>
							<div className="text-omp-xxs leading-snug text-(--omp-muted)">{t("bots.routines.quietHint")}</div>
						</div>
						<button
							type="button"
							role="switch"
							aria-checked={editQuietOnOk}
							aria-label={t("bots.routines.quietLabel")}
							onClick={() => setEditQuietOnOk(v => !v)}
							className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
						>
							<SwitchTrack on={editQuietOnOk} />
						</button>
					</div>
					<div className="flex justify-end gap-2 pt-1">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							disabled={savingEditor}
							onClick={() => setEditorOpen(false)}
						>
							{t("common.cancel")}
						</Button>
						<Button
							type="submit"
							variant="primary"
							size="sm"
							loading={savingEditor}
							disabled={
								isRemoteDisconnected ||
								!editName.trim() ||
								!editPrompt.trim() ||
								(editPreset === "cron" && !editCron.trim())
							}
						>
							{t("common.save")}
						</Button>
					</div>
				</form>
			</Modal>
			<ConfirmDialog
				busy={deleting}
				confirmDisabled={isRemoteDisconnected}
				confirmLabel={t("common.delete")}
				message={t("bots.deleteRoutineConfirm", { name: deleteTarget?.name ?? "" })}
				onCancel={() => {
					if (!deleting) {
						setDeleteRoutineError(null);
						setDeleteTarget(null);
					}
				}}
				onConfirm={() => void confirmDelete()}
				open={workspaceActive && deleteTarget !== null}
				title={t("bots.deleteRoutineTitle")}
				warning={isRemoteDisconnected ? t("bots.error.notConnected") : deleteRoutineError}
			/>
			<ConfirmDialog
				busy={deletingTrigger}
				confirmDisabled={isRemoteDisconnected}
				confirmLabel={t("common.delete")}
				message={t("bots.triggers.deleteConfirm", { name: deleteTriggerTarget?.name ?? "" })}
				onCancel={() => {
					if (!deletingTrigger) {
						setDeleteTriggerError(null);
						setDeleteTriggerTarget(null);
					}
				}}
				onConfirm={() => void confirmDeleteTrigger()}
				open={workspaceActive && deleteTriggerTarget !== null}
				title={t("bots.triggers.deleteTitle")}
				warning={isRemoteDisconnected ? t("bots.error.notConnected") : deleteTriggerError}
			/>
		</div>
	);
}
