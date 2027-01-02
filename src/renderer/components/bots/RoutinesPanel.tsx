import {
	AlertTriangle,
	ArrowUp,
	ArrowUpRight,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	Copy,
	FlaskConical,
	FolderSync,
	KeyRound,
	Pause,
	Pencil,
	Play,
	Plus,
	SlidersHorizontal,
	Trash2,
	Users,
	Webhook,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
	BotFileWatch,
	BotGroup,
	BotProfile,
	BotRoutine,
	BotRoutineMisfirePolicy,
	BotRun,
	BotWebhook,
	UpdateRoutineInput,
} from "../../../shared/bot-protocol";
import { isValidTimeZone, validateRoutineSchedule } from "../../../shared/schedule";
import type { TaskSchedule } from "../../../shared/scheduler-types";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, TextArea } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { ModelValueSelect } from "../settings/ModelValueSelect";
import { scheduleLabel, untilLabel } from "../tasks/task-format";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { RoutineProposalCard } from "./RoutineProposalCard";

const DEFAULT_DAILY_ROUTINE_CAP = 24;

const COMMON_TIMEZONES: readonly string[] = [
	"UTC",
	"Asia/Shanghai",
	"Asia/Tokyo",
	"Asia/Seoul",
	"Asia/Bangkok",
	"Asia/Singapore",
	"America/New_York",
	"America/Chicago",
	"America/Denver",
	"America/Los_Angeles",
	"Europe/London",
	"Europe/Berlin",
	"Europe/Paris",
	"Europe/Moscow",
	"Australia/Sydney",
];

type SchedulePreset = "keep" | "once" | "15m" | "30m" | "1h" | "6h" | "daily" | "weekdays" | "weekly" | "cron";

function getSystemTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function formatLocalDateTimeInput(ts: number): string {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultOnceDateTimeInput(): string {
	const nextHour = Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000;
	return formatLocalDateTimeInput(nextHour);
}

function parsePrecheckArgvInput(raw: string): { ok: true; value: string[] | null } | { ok: false } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: true, value: null };
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!Array.isArray(parsed) || parsed.length === 0) return { ok: false };
		const items: string[] = [];
		for (const entry of parsed) {
			if (typeof entry !== "string" || !entry.trim()) return { ok: false };
			items.push(entry);
		}
		return { ok: true, value: items };
	} catch {
		return { ok: false };
	}
}

function inferPreset(schedule: TaskSchedule): {
	preset: SchedulePreset;
	time: string;
	cron: string;
	onceAt: string;
	tz: string;
} {
	const fallbackTz = getSystemTimeZone();
	if (schedule.kind === "once") {
		return {
			preset: "once",
			time: "09:00",
			cron: "0 9 * * *",
			onceAt: formatLocalDateTimeInput(schedule.at),
			tz: fallbackTz,
		};
	}
	if (schedule.kind === "interval") {
		if (schedule.everyMs === 15 * 60_000)
			return { preset: "15m", time: "09:00", cron: "0 9 * * *", onceAt: defaultOnceDateTimeInput(), tz: fallbackTz };
		if (schedule.everyMs === 30 * 60_000)
			return { preset: "30m", time: "09:00", cron: "0 9 * * *", onceAt: defaultOnceDateTimeInput(), tz: fallbackTz };
		if (schedule.everyMs === 60 * 60_000)
			return { preset: "1h", time: "09:00", cron: "0 9 * * *", onceAt: defaultOnceDateTimeInput(), tz: fallbackTz };
		if (schedule.everyMs === 6 * 60 * 60_000)
			return { preset: "6h", time: "09:00", cron: "0 9 * * *", onceAt: defaultOnceDateTimeInput(), tz: fallbackTz };
		return { preset: "keep", time: "09:00", cron: "0 9 * * *", onceAt: defaultOnceDateTimeInput(), tz: fallbackTz };
	}
	if (schedule.kind === "cron") {
		const tz = schedule.tz || fallbackTz;
		const parts = schedule.expr.trim().split(/\s+/);
		if (parts.length === 5 && /^\d+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!)) {
			const minute = Number(parts[0]);
			const hour = Number(parts[1]);
			if (minute >= 0 && minute <= 59 && hour >= 0 && hour <= 23) {
				const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
				if (parts[2] === "*" && parts[3] === "*" && parts[4] === "*")
					return { preset: "daily", time, cron: schedule.expr, onceAt: defaultOnceDateTimeInput(), tz };
				if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1-5")
					return { preset: "weekdays", time, cron: schedule.expr, onceAt: defaultOnceDateTimeInput(), tz };
				if (parts[2] === "*" && parts[3] === "*" && parts[4] === "1")
					return { preset: "weekly", time, cron: schedule.expr, onceAt: defaultOnceDateTimeInput(), tz };
			}
		}
		return { preset: "cron", time: "09:00", cron: schedule.expr, onceAt: defaultOnceDateTimeInput(), tz };
	}
	return { preset: "keep", time: "09:00", cron: "0 9 * * *", onceAt: defaultOnceDateTimeInput(), tz: fallbackTz };
}

function buildScheduleFromPreset(
	preset: Exclude<SchedulePreset, "keep">,
	time: string,
	cronExpr: string,
	onceAt: string,
	preferredTz?: string,
): TaskSchedule {
	const fallbackTz = getSystemTimeZone();
	const tz = preferredTz && isValidTimeZone(preferredTz) ? preferredTz : fallbackTz;
	if (preset === "once") {
		const parsedAt = Date.parse(onceAt);
		return { kind: "once", at: Number.isFinite(parsedAt) ? parsedAt : Number.NaN };
	}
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

export interface RoutinesPanelProps {
	bot?: BotProfile | null;
	group?: BotGroup | null;
	onClose?: () => void;
}

export function RoutinesPanel({ bot = null, group = null, onClose }: RoutinesPanelProps) {
	const t = useT();
	const fieldId = useId();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(state => state.hostMode);
	const connected = useBotHostStore(state => state.connected);
	const connectionState = useBotHostStore(state => state.connectionState);
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const connection = useBotHostStore(state => state.connection);
	const allBots = useBotHostStore(state => state.bots);
	const allGroups = useBotHostStore(state => state.groups);
	const allRoutines = useBotHostStore(state => state.routines);
	const allProposals = useBotHostStore(state => state.routineProposals);
	const allRuns = useBotHostStore(state => state.runs);
	const dailyRoutineRunsByBot = useBotHostStore(state => state.dailyRoutineRunsByBot);
	const remoteModels = useBotHostStore(state => state.remoteModels);
	const remoteModelsLoaded = useBotHostStore(state => state.remoteModelsLoaded);
	const remoteModelsLoading = useBotHostStore(state => state.remoteModelsLoading);
	const remoteModelsError = useBotHostStore(state => state.remoteModelsError);
	const loadRemoteModels = useBotHostStore(state => state.loadRemoteModels);
	const sendMessage = useBotHostStore(state => state.sendMessage);
	const sendGroupMessage = useBotHostStore(state => state.sendGroupMessage);
	const createRoutine = useBotHostStore(state => state.createRoutine);
	const updateRoutine = useBotHostStore(state => state.updateRoutine);
	const deleteRoutine = useBotHostStore(state => state.deleteRoutine);
	const toggleRoutine = useBotHostStore(state => state.toggleRoutine);
	const runRoutine = useBotHostStore(state => state.runRoutine);
	const requestJumpToRun = useBotHostStore(state => state.requestJumpToRun);
	const listWebhooks = useBotHostStore(state => state.listWebhooks);
	const createWebhook = useBotHostStore(state => state.createWebhook);
	const updateWebhook = useBotHostStore(state => state.updateWebhook);
	const testWebhook = useBotHostStore(state => state.testWebhook);
	const rotateWebhookSecret = useBotHostStore(state => state.rotateWebhookSecret);
	const deleteWebhook = useBotHostStore(state => state.deleteWebhook);
	const listFileWatches = useBotHostStore(state => state.listFileWatches);
	const createFileWatch = useBotHostStore(state => state.createFileWatch);
	const updateFileWatch = useBotHostStore(state => state.updateFileWatch);
	const testFileWatch = useBotHostStore(state => state.testFileWatch);
	const deleteFileWatch = useBotHostStore(state => state.deleteFileWatch);

	const now = useMinuteTick(workspaceActive);

	const isGroupMode = Boolean(!bot && group);
	const groupMemberSet = useMemo(() => new Set(group?.memberIds ?? []), [group?.memberIds]);
	const groupNameById = useMemo(() => new Map(allGroups.map(g => [g.id, g.name])), [allGroups]);
	const botNameById = useMemo(() => new Map(allBots.map(b => [b.id, b.name])), [allBots]);

	const effectiveBot = useMemo<BotProfile | null>(() => {
		if (bot) return bot;
		if (!group) return allBots[0] ?? null;
		const preferredOwnerId = group.ownerBotId ?? group.adminBotId;
		if (preferredOwnerId) {
			const owner = allBots.find(b => b.id === preferredOwnerId);
			if (owner) return owner;
		}
		return allBots.find(b => groupMemberSet.has(b.id)) ?? allBots[0] ?? null;
	}, [bot, group, allBots, groupMemberSet]);

	const effectiveBotId = effectiveBot?.id ?? "";
	const scopeKey = bot ? `bot:${bot.id}` : group ? `group:${group.id}` : "none";
	const serverDailyUsed = effectiveBot ? dailyRoutineRunsByBot[effectiveBot.id] : undefined;

	const timezoneOptions = useMemo(() => {
		const systemTz = getSystemTimeZone();
		const supported =
			typeof Intl !== "undefined" && typeof Intl.supportedValuesOf === "function"
				? Intl.supportedValuesOf("timeZone")
				: COMMON_TIMEZONES;
		const set = new Set<string>([systemTz, ...COMMON_TIMEZONES, ...supported]);
		return [...set];
	}, []);

	const routines = useMemo(() => {
		const filtered = allRoutines.filter(routine => {
			if (routine.track && routine.track !== "custom") return false;
			if (bot) return routine.botId === bot.id;
			if (group) {
				return routine.targetGroupId === group.id || (!routine.targetGroupId && groupMemberSet.has(routine.botId));
			}
			return false;
		});
		filtered.sort((a, b) => {
			if (group && !bot) {
				const aDirect = a.targetGroupId === group.id ? 0 : 1;
				const bDirect = b.targetGroupId === group.id ? 0 : 1;
				if (aDirect !== bDirect) return aDirect - bDirect;
			}
			if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
			return (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER);
		});
		return filtered;
	}, [allRoutines, bot, group, groupMemberSet]);

	const proposals = useMemo(
		() =>
			allProposals.filter(p => {
				if (p.state !== "pending") return false;
				if (bot) return p.botId === bot.id;
				if (group) return p.targetGroupId === group.id || groupMemberSet.has(p.botId);
				return false;
			}),
		[allProposals, bot, group, groupMemberSet],
	);

	// Match ALL runs tied to a routine (both scheduled trigger==="routine" AND manual "Run now" trigger==="manual").
	const botRoutineRuns = useMemo(
		() =>
			allRuns
				.filter(run => {
					if (!run.routineId) return false;
					if (bot) return run.botId === bot.id;
					if (group) return run.groupId === group.id || groupMemberSet.has(run.botId);
					return false;
				})
				.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt)),
		[allRuns, bot, group, groupMemberSet],
	);

	const heartbeatRoutineIds = useMemo(() => {
		const set = new Set<string>();
		for (const routine of allRoutines) {
			if (routine.track === "heartbeat") set.add(routine.id);
		}
		return set;
	}, [allRoutines]);

	const dailyUsed = useMemo(() => {
		const since = now - 24 * 60 * 60_000;
		const localCount = botRoutineRuns.filter(
			run =>
				run.trigger === "routine" &&
				run.state !== "skipped_overlap" &&
				run.createdAt >= since &&
				run.routineId !== "track:heartbeat" &&
				!(run.routineId && heartbeatRoutineIds.has(run.routineId)),
		).length;
		return typeof serverDailyUsed === "number" ? Math.max(serverDailyUsed, localCount) : localCount;
	}, [botRoutineRuns, heartbeatRoutineIds, now, serverDailyUsed]);

	// ECO-2: Event triggers (File Watches in local mode, Inbound Webhooks in docker/remote mode)
	const [webhooks, setWebhooks] = useState<BotWebhook[]>([]);
	const [fileWatches, setFileWatches] = useState<BotFileWatch[]>([]);
	const [triggerFormOpen, setTriggerFormOpen] = useState(false);
	const [triggerName, setTriggerName] = useState("");
	const [triggerPath, setTriggerPath] = useState(effectiveBot?.workDir ?? "");
	const [triggerGlob, setTriggerGlob] = useState("**/*");
	const [triggerPrompt, setTriggerPrompt] = useState("");
	const [triggerCooldownSec, setTriggerCooldownSec] = useState("10");
	const [triggerRateLimit, setTriggerRateLimit] = useState("10");
	const [triggerBusy, setTriggerBusy] = useState(false);
	const [editingTriggerId, setEditingTriggerId] = useState<string | null>(null);
	const [editTriggerName, setEditTriggerName] = useState("");
	const [editTriggerPath, setEditTriggerPath] = useState("");
	const [editTriggerGlob, setEditTriggerGlob] = useState("**/*");
	const [editTriggerPrompt, setEditTriggerPrompt] = useState("");
	const [editTriggerCooldownSec, setEditTriggerCooldownSec] = useState("10");
	const [editTriggerRateLimit, setEditTriggerRateLimit] = useState("10");
	const [triggerTestFeedbackById, setTriggerTestFeedbackById] = useState<
		Record<string, { ok: boolean; text: string }>
	>({});
	const [rotateSecretTarget, setRotateSecretTarget] = useState<BotWebhook | null>(null);
	const [rotatingSecret, setRotatingSecret] = useState(false);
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
	const scopeKeyRef = useRef(scopeKey);
	scopeKeyRef.current = scopeKey;
	const triggerBusyRef = useRef(false);
	const busyTriggersRef = useRef<Set<string>>(new Set());
	const busyRoutinesRef = useRef<Set<string>>(new Set());
	const savingEditorRef = useRef(false);
	const sendingRef = useRef(false);
	const deletingRef = useRef(false);
	const deletingTriggerRef = useRef(false);
	const rotatingSecretRef = useRef(false);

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
		const activeScopeKey = scopeKey;
		deletingTriggerRef.current = true;
		setDeletingTrigger(true);
		setDeleteTriggerError(null);
		try {
			if (target.kind === "watch") {
				await deleteFileWatch(target.id);
			} else {
				await deleteWebhook(target.id);
			}
			if (!mountedRef.current || scopeKeyRef.current !== activeScopeKey) return;
			setDeleteTriggerTarget(null);
			if (editingTriggerId === target.id) setEditingTriggerId(null);
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				setDeleteTriggerError(botErrorMessage(cause));
			}
		} finally {
			deletingTriggerRef.current = false;
			if (mountedRef.current) setDeletingTrigger(false);
		}
	};

	const loadTriggers = useCallback(async () => {
		const reqId = ++triggerReqIdRef.current;
		if (!effectiveBotId) {
			setFileWatches([]);
			setWebhooks([]);
			return;
		}
		try {
			if (hostMode === "local") {
				const list = await listFileWatches(effectiveBotId);
				if (!mountedRef.current || reqId !== triggerReqIdRef.current) return;
				setFileWatches(list);
				setWebhooks([]);
			} else if (connected || connectionState === "connected") {
				const list = await listWebhooks(effectiveBotId);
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
	}, [effectiveBotId, connected, connectionState, hostMode, listFileWatches, listWebhooks]);

	useEffect(() => {
		void loadTriggers();
	}, [loadTriggers]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset bot/group-scoped dialogs, drafts, and one-time secrets when switching targets or host mode
	useEffect(() => {
		setTriggerPath(effectiveBot?.workDir ?? "");
		setCreatedSecret(null);
		setCopiedSecretPart(null);
		setTriggerFormOpen(false);
		setEditingTriggerId(null);
		setTriggerTestFeedbackById({});
		setRotateSecretTarget(null);
		setEditorOpen(false);
		setEditingRoutine(null);
		setDeleteTarget(null);
		setDeleteTriggerTarget(null);
		setError(null);
		setEditorError(null);
		setDeleteRoutineError(null);
		setDeleteTriggerError(null);
	}, [scopeKey, effectiveBot?.workDir, hostMode]);

	const runTriggerAction = async (id: string, fn: () => Promise<unknown>) => {
		if (isRemoteDisconnected || busyTriggersRef.current.has(id)) return;
		const activeScopeKey = scopeKey;
		busyTriggersRef.current.add(id);
		setBusyTriggerIds(prev => ({ ...prev, [id]: true }));
		setError(null);
		try {
			await fn();
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				await loadTriggers();
			}
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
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

	const handleTestFileWatch = async (watchItem: BotFileWatch) => {
		if (isRemoteDisconnected || busyTriggersRef.current.has(watchItem.id)) return;
		const activeScopeKey = scopeKey;
		busyTriggersRef.current.add(watchItem.id);
		setBusyTriggerIds(prev => ({ ...prev, [watchItem.id]: true }));
		setError(null);
		try {
			const res = await testFileWatch(watchItem.id);
			if (!mountedRef.current || scopeKeyRef.current !== activeScopeKey) return;
			const matchedSuffix = Array.isArray(res.matchedFiles)
				? t("bots.triggers.testMatchedFiles", { count: res.matchedFiles.length })
				: "";
			setTriggerTestFeedbackById(prev => ({
				...prev,
				[watchItem.id]: res.ok
					? {
							ok: true,
							text: [res.message || t("bots.triggers.testOk"), matchedSuffix].filter(Boolean).join(" · "),
						}
					: { ok: false, text: res.error || res.message || t("bots.error.generic") },
			}));
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				setTriggerTestFeedbackById(prev => ({
					...prev,
					[watchItem.id]: { ok: false, text: botErrorMessage(cause) },
				}));
			}
		} finally {
			busyTriggersRef.current.delete(watchItem.id);
			if (mountedRef.current) {
				setBusyTriggerIds(prev => {
					const next = { ...prev };
					delete next[watchItem.id];
					return next;
				});
			}
		}
	};

	const handleTestWebhook = async (hook: BotWebhook) => {
		if (isRemoteDisconnected || busyTriggersRef.current.has(hook.id)) return;
		const activeScopeKey = scopeKey;
		busyTriggersRef.current.add(hook.id);
		setBusyTriggerIds(prev => ({ ...prev, [hook.id]: true }));
		setError(null);
		try {
			const res = await testWebhook(hook.id);
			if (!mountedRef.current || scopeKeyRef.current !== activeScopeKey) return;
			setTriggerTestFeedbackById(prev => ({
				...prev,
				[hook.id]: res.ok
					? { ok: true, text: res.message || t("bots.triggers.testOk") }
					: { ok: false, text: res.error || res.message || t("bots.error.generic") },
			}));
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				setTriggerTestFeedbackById(prev => ({
					...prev,
					[hook.id]: { ok: false, text: botErrorMessage(cause) },
				}));
			}
		} finally {
			busyTriggersRef.current.delete(hook.id);
			if (mountedRef.current) {
				setBusyTriggerIds(prev => {
					const next = { ...prev };
					delete next[hook.id];
					return next;
				});
			}
		}
	};

	const confirmRotateSecret = async () => {
		if (!rotateSecretTarget || rotatingSecretRef.current) return;
		if (isRemoteDisconnected) {
			setError(t("bots.error.notConnected"));
			return;
		}
		const target = rotateSecretTarget;
		const activeScopeKey = scopeKey;
		rotatingSecretRef.current = true;
		setRotatingSecret(true);
		setError(null);
		try {
			const res = await rotateWebhookSecret(target.id);
			if (!mountedRef.current || scopeKeyRef.current !== activeScopeKey) return;
			setRotateSecretTarget(null);
			if (res.ok && res.secret) {
				setCreatedSecret({ id: res.webhook.id, secret: res.secret });
			}
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				setError(botErrorMessage(cause));
				setRotateSecretTarget(null);
			}
		} finally {
			rotatingSecretRef.current = false;
			if (mountedRef.current) setRotatingSecret(false);
		}
	};

	const startEditingWatch = (watchItem: BotFileWatch) => {
		setTriggerFormOpen(false);
		setEditingTriggerId(watchItem.id);
		setEditTriggerName(watchItem.name);
		setEditTriggerPath(watchItem.watchPath);
		setEditTriggerGlob(watchItem.glob);
		setEditTriggerPrompt(watchItem.promptTemplate);
		setEditTriggerCooldownSec(String(watchItem.cooldownSec ?? 10));
	};

	const startEditingWebhook = (hook: BotWebhook) => {
		setTriggerFormOpen(false);
		setEditingTriggerId(hook.id);
		setEditTriggerName(hook.name);
		setEditTriggerPrompt(hook.promptTemplate);
		setEditTriggerRateLimit(String(hook.rateLimitPerMin ?? 10));
	};

	const handleSaveEditTrigger = async (event: FormEvent, kind: "watch" | "webhook", id: string) => {
		event.preventDefault();
		const name = editTriggerName.trim();
		if (!name || isRemoteDisconnected) return;
		if (kind === "watch") {
			const watchPath = editTriggerPath.trim();
			if (!watchPath) {
				setError(t("bots.triggers.pathRequired"));
				return;
			}
			const parsedCooldown = Number.parseInt(editTriggerCooldownSec, 10);
			await runTriggerAction(id, async () => {
				await updateFileWatch(id, {
					name,
					watchPath,
					glob: editTriggerGlob.trim() || "**/*",
					promptTemplate: editTriggerPrompt.trim(),
					...(Number.isFinite(parsedCooldown) && parsedCooldown >= 0 ? { cooldownSec: parsedCooldown } : {}),
				});
				if (mountedRef.current) setEditingTriggerId(null);
			});
			return;
		}
		const parsedRate = Number.parseInt(editTriggerRateLimit, 10);
		await runTriggerAction(id, async () => {
			await updateWebhook(id, {
				name,
				promptTemplate: editTriggerPrompt.trim(),
				...(Number.isFinite(parsedRate) && parsedRate >= 1 ? { rateLimitPerMin: parsedRate } : {}),
			});
			if (mountedRef.current) setEditingTriggerId(null);
		});
	};

	const handleCreateTrigger = async (event: FormEvent) => {
		event.preventDefault();
		const name = triggerName.trim();
		if (!name || !effectiveBotId || isRemoteDisconnected || triggerBusyRef.current) return;
		const activeScopeKey = scopeKey;
		triggerBusyRef.current = true;
		setTriggerBusy(true);
		setError(null);
		try {
			if (hostMode === "local") {
				const watchPath = triggerPath.trim() || effectiveBot?.workDir || "";
				if (!watchPath) throw new Error(t("bots.triggers.pathRequired"));
				const parsedCooldown = Number.parseInt(triggerCooldownSec, 10);
				await createFileWatch({
					botId: effectiveBotId,
					name,
					watchPath,
					glob: triggerGlob.trim() || "**/*",
					promptTemplate: triggerPrompt.trim() || undefined,
					...(Number.isFinite(parsedCooldown) && parsedCooldown >= 0 ? { cooldownSec: parsedCooldown } : {}),
				});
			} else {
				const parsedRate = Number.parseInt(triggerRateLimit, 10);
				const res = await createWebhook({
					botId: effectiveBotId,
					name,
					promptTemplate: triggerPrompt.trim() || undefined,
					...(Number.isFinite(parsedRate) && parsedRate >= 1 ? { rateLimitPerMin: parsedRate } : {}),
				});
				if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
					setCreatedSecret({ id: res.webhook.id, secret: res.secret });
				}
			}
			if (!mountedRef.current || scopeKeyRef.current !== activeScopeKey) return;
			setTriggerName("");
			setTriggerPrompt("");
			setTriggerFormOpen(false);
			await loadTriggers();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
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
	const [editOwnerBotId, setEditOwnerBotId] = useState("");
	const [editName, setEditName] = useState("");
	const [editPrompt, setEditPrompt] = useState("");
	const [editPreset, setEditPreset] = useState<SchedulePreset>("daily");
	const [editTime, setEditTime] = useState("09:00");
	const [editCron, setEditCron] = useState("0 9 * * *");
	const [editOnceAt, setEditOnceAt] = useState(() => defaultOnceDateTimeInput());
	const [editTimezone, setEditTimezone] = useState(() => getSystemTimeZone());
	const [editQuietOnOk, setEditQuietOnOk] = useState(false);
	const [editAdvancedOpen, setEditAdvancedOpen] = useState(false);
	const [editTargetGroupId, setEditTargetGroupId] = useState("");
	const [editModel, setEditModel] = useState("");
	const [editGateModel, setEditGateModel] = useState("");
	const [editMisfirePolicy, setEditMisfirePolicy] = useState<BotRoutineMisfirePolicy>("skip");
	const [editPrecheckCommand, setEditPrecheckCommand] = useState("");
	const [editPrecheckArgv, setEditPrecheckArgv] = useState("");
	const [savingEditor, setSavingEditor] = useState(false);
	const [editorError, setEditorError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const isRemoteConnected = hostMode !== "local" && (connected || connectionState === "connected");
	const modelsLoading = isRemoteConnected && !remoteModelsLoaded;
	const remoteCandidates = useMemo(
		() => remoteModels.map(item => ({ provider: item.provider, id: item.id, name: item.name })),
		[remoteModels],
	);

	useEffect(() => {
		if (editorOpen && isRemoteConnected) {
			void loadRemoteModels(effectiveBot?.id);
		}
	}, [editorOpen, isRemoteConnected, effectiveBot?.id, loadRemoteModels]);

	const openCreateEditor = () => {
		setEditingRoutine(null);
		setEditOwnerBotId(effectiveBotId);
		setEditName("");
		setEditPrompt("");
		setEditPreset("daily");
		setEditTime("09:00");
		setEditCron("0 9 * * *");
		setEditOnceAt(defaultOnceDateTimeInput());
		setEditTimezone(getSystemTimeZone());
		setEditQuietOnOk(false);
		setEditTargetGroupId(group?.id ?? "");
		setEditModel("");
		setEditGateModel("");
		setEditMisfirePolicy("skip");
		setEditPrecheckCommand("");
		setEditPrecheckArgv("");
		setEditAdvancedOpen(Boolean(group));
		setEditorError(null);
		setEditorOpen(true);
	};

	const openEditEditor = (routine: BotRoutine) => {
		const parsed = inferPreset(routine.schedule);
		setEditingRoutine(routine);
		setEditOwnerBotId(routine.botId);
		setEditName(routine.name);
		setEditPrompt(routine.prompt);
		setEditPreset(parsed.preset);
		setEditTime(parsed.time);
		setEditCron(parsed.cron);
		setEditOnceAt(parsed.onceAt);
		setEditTimezone(parsed.tz);
		setEditQuietOnOk(Boolean(routine.suppressNoop || routine.mode === "heartbeat"));
		setEditTargetGroupId(routine.targetGroupId ?? "");
		setEditModel(routine.model ?? "");
		setEditGateModel(routine.gateModel ?? "");
		setEditMisfirePolicy(routine.misfirePolicy ?? "skip");
		setEditPrecheckCommand(routine.precheckCommand ?? "");
		setEditPrecheckArgv(
			Array.isArray(routine.precheckArgv) && routine.precheckArgv.length > 0
				? JSON.stringify(routine.precheckArgv)
				: "",
		);
		setEditAdvancedOpen(
			Boolean(
				routine.targetGroupId ||
					routine.model ||
					routine.gateModel ||
					routine.precheckCommand ||
					(routine.precheckArgv && routine.precheckArgv.length > 0) ||
					(routine.misfirePolicy && routine.misfirePolicy !== "skip"),
			),
		);
		setEditorError(null);
		setEditorOpen(true);
	};

	const needsTimezone =
		editPreset === "daily" || editPreset === "weekdays" || editPreset === "weekly" || editPreset === "cron";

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
		if (editPreset === "once" && !editOnceAt.trim()) return;
		const trimmedTz = editTimezone.trim() || getSystemTimeZone();
		if (needsTimezone && !isValidTimeZone(trimmedTz)) {
			setEditorError(t("bots.routines.invalidTimezone", { tz: trimmedTz }));
			return;
		}
		const argvCheck = parsePrecheckArgvInput(editPrecheckArgv);
		if (!argvCheck.ok) {
			setEditorError(t("bots.routines.precheckArgvInvalid"));
			return;
		}
		const liveEditing = editingRoutine ? (routines.find(r => r.id === editingRoutine.id) ?? editingRoutine) : null;
		let computedSchedule: TaskSchedule | null = null;
		if (!liveEditing || editPreset !== "keep") {
			const preset = editPreset === "keep" ? "daily" : editPreset;
			computedSchedule = buildScheduleFromPreset(preset, editTime, editCron, editOnceAt, trimmedTz);
			if (preset === "cron" || preset === "once") {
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
		const targetBotId = liveEditing?.botId || editOwnerBotId || effectiveBotId;
		if (!targetBotId) return;
		const activeScopeKey = scopeKey;
		const trimmedModel = editModel.trim() || null;
		const trimmedGateModel = editGateModel.trim() || null;
		const trimmedPrecheckCmd = editPrecheckCommand.trim() || null;
		const resolvedTargetGroupId = editTargetGroupId.trim() || null;
		savingEditorRef.current = true;
		setSavingEditor(true);
		setEditorError(null);
		try {
			if (liveEditing) {
				const initialQuietOnOk = Boolean(liveEditing.suppressNoop || liveEditing.mode === "heartbeat");
				const patch: UpdateRoutineInput = { name, prompt };
				if (editQuietOnOk !== initialQuietOnOk) {
					patch.mode = editQuietOnOk ? "heartbeat" : "full";
					patch.suppressNoop = editQuietOnOk;
				}
				if (resolvedTargetGroupId !== (liveEditing.targetGroupId ?? null)) {
					patch.targetGroupId = resolvedTargetGroupId;
				}
				if (trimmedModel !== (liveEditing.model ?? null)) {
					patch.model = trimmedModel;
				}
				if (trimmedGateModel !== (liveEditing.gateModel ?? null)) {
					patch.gateModel = trimmedGateModel;
				}
				if (editMisfirePolicy !== (liveEditing.misfirePolicy ?? "skip")) {
					patch.misfirePolicy = editMisfirePolicy;
				}
				if (trimmedPrecheckCmd !== (liveEditing.precheckCommand ?? null)) {
					patch.precheckCommand = trimmedPrecheckCmd;
				}
				const prevArgvJson =
					Array.isArray(liveEditing.precheckArgv) && liveEditing.precheckArgv.length > 0
						? JSON.stringify(liveEditing.precheckArgv)
						: "";
				const nextArgvJson = argvCheck.value ? JSON.stringify(argvCheck.value) : "";
				if (nextArgvJson !== prevArgvJson) {
					patch.precheckArgv = argvCheck.value;
				}
				if (editPreset !== "keep" && computedSchedule) {
					const sameAsExisting =
						(computedSchedule.kind === "interval" &&
							liveEditing.schedule.kind === "interval" &&
							computedSchedule.everyMs === liveEditing.schedule.everyMs) ||
						(computedSchedule.kind === "once" &&
							liveEditing.schedule.kind === "once" &&
							computedSchedule.at === liveEditing.schedule.at) ||
						(computedSchedule.kind === "cron" &&
							liveEditing.schedule.kind === "cron" &&
							computedSchedule.expr === liveEditing.schedule.expr &&
							computedSchedule.tz === liveEditing.schedule.tz);
					if (!sameAsExisting) patch.schedule = computedSchedule;
				}
				await updateRoutine(liveEditing.id, patch);
			} else if (computedSchedule) {
				await createRoutine({
					botId: targetBotId,
					name,
					prompt,
					schedule: computedSchedule,
					...(editQuietOnOk ? { mode: "heartbeat" as const, suppressNoop: true } : {}),
					...(resolvedTargetGroupId ? { targetGroupId: resolvedTargetGroupId } : {}),
					...(trimmedModel ? { model: trimmedModel } : {}),
					...(trimmedGateModel ? { gateModel: trimmedGateModel } : {}),
					...(editMisfirePolicy !== "skip" ? { misfirePolicy: editMisfirePolicy } : {}),
					...(trimmedPrecheckCmd ? { precheckCommand: trimmedPrecheckCmd } : {}),
					...(argvCheck.value ? { precheckArgv: argvCheck.value } : {}),
				});
			}
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				setEditorOpen(false);
			}
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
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
		const activeScopeKey = scopeKey;
		busyRoutinesRef.current.add(routineId);
		setBusyRoutineActions(prev => ({ ...prev, [routineId]: kind }));
		setError(null);
		try {
			await action();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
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
		const activeScopeKey = scopeKey;
		sendingRef.current = true;
		setSending(true);
		setError(null);
		try {
			if (isGroupMode && group) {
				await sendGroupMessage(group.id, content);
			} else if (effectiveBotId) {
				await sendMessage(effectiveBotId, content);
			} else {
				return;
			}
			if (!mountedRef.current || scopeKeyRef.current !== activeScopeKey) return;
			setRequest("");
			onClose?.();
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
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
		const activeScopeKey = scopeKey;
		deletingRef.current = true;
		setDeleting(true);
		setDeleteRoutineError(null);
		try {
			await deleteRoutine(target.id);
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
				setDeleteTarget(null);
			}
		} catch (cause) {
			if (mountedRef.current && scopeKeyRef.current === activeScopeKey) {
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
										{routine.targetGroupId && (
											<span
												data-routine-group-badge={routine.targetGroupId}
												className="inline-flex items-center gap-1 rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)"
											>
												<Users size={10} />
												<span>
													{t("bots.routines.groupBadge", {
														name: groupNameById.get(routine.targetGroupId) ?? routine.targetGroupId,
													})}
												</span>
											</span>
										)}
										{isGroupMode && botNameById.get(routine.botId) && (
											<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-muted)">
												{botNameById.get(routine.botId)}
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
													data-routine-run-jump={run.id}
													onClick={() => {
														const jumpGroupId = run.groupId ?? routine.targetGroupId ?? null;
														requestJumpToRun(
															jumpGroupId
																? { kind: "group", id: jumpGroupId }
																: { kind: "bot", id: run.botId || routine.botId || effectiveBotId },
															run.id,
														);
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
							disabled={isRemoteDisconnected || !effectiveBotId}
							onClick={() => {
								setEditingTriggerId(null);
								setTriggerFormOpen(prev => !prev);
							}}
							className="omp-bot-row inline-flex items-center gap-1 rounded-lg border border-(--omp-border-muted) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
						>
							<Plus size={11} />
							<span>{t("bots.triggers.add")}</span>
						</button>
					</div>

					<p data-triggers-availability-hint="" className="mt-1 text-omp-xxs leading-snug text-(--omp-muted)">
						{hostMode === "local"
							? t("bots.triggers.availabilityLocalHint")
							: t("bots.triggers.availabilityRemoteHint")}
					</p>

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
							{hostMode === "local" ? (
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
										aria-label={t("bots.triggers.globPlaceholder")}
										wrapperClassName="w-24 shrink-0"
										value={triggerGlob}
										onChange={e => setTriggerGlob(e.target.value)}
										placeholder="**/*.ts"
										className="min-h-7 font-mono"
									/>
									<Input
										fieldSize="xs"
										type="number"
										min={0}
										data-watch-create-cooldown=""
										aria-label={t("bots.triggers.cooldownLabel")}
										wrapperClassName="w-20 shrink-0"
										value={triggerCooldownSec}
										onChange={e => setTriggerCooldownSec(e.target.value)}
										placeholder="10"
										className="min-h-7"
									/>
								</div>
							) : (
								<div className="flex items-center gap-1.5">
									<label htmlFor={`${fieldId}-wh-rate`} className="text-omp-xxs text-(--omp-muted)">
										{t("bots.triggers.rateLimitLabel")}
									</label>
									<Input
										id={`${fieldId}-wh-rate`}
										fieldSize="xs"
										type="number"
										min={1}
										data-webhook-create-rate-limit=""
										wrapperClassName="w-24 shrink-0"
										value={triggerRateLimit}
										onChange={e => setTriggerRateLimit(e.target.value)}
										placeholder="10"
										className="min-h-7"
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
										!effectiveBotId ||
										!triggerName.trim() ||
										(hostMode === "local" && !triggerPath.trim() && !effectiveBot?.workDir)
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
									const isEditing = editingTriggerId === watchItem.id;
									const testResult = triggerTestFeedbackById[watchItem.id];
									return (
										<div
											key={watchItem.id}
											data-file-watch-item={watchItem.id}
											className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-lg px-2 py-1.5 text-omp-xxs"
										>
											<div className="flex items-center justify-between gap-2">
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 font-medium text-(--omp-text)">
														<span className="truncate">{watchItem.name}</span>
														<span
															className={watchItem.enabled ? "text-(--omp-success)" : "text-(--omp-dim)"}
														>
															{watchItem.enabled ? t("bots.enabled") : t("bots.paused")}
														</span>
														<span className="font-mono text-(--omp-dim)">{watchItem.cooldownSec}s</span>
													</div>
													<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
														{watchItem.watchPath} ({watchItem.glob})
													</div>
												</div>
												<div className="flex shrink-0 items-center gap-0.5">
													<Button
														size="sm"
														variant="ghost"
														data-watch-test={watchItem.id}
														disabled={isTriggerBusy || isRemoteDisconnected}
														aria-label={t("bots.triggers.test")}
														title={t("bots.triggers.test")}
														icon={<FlaskConical size={11} />}
														onClick={() => void handleTestFileWatch(watchItem)}
													/>
													<Button
														size="sm"
														variant="ghost"
														data-watch-edit={watchItem.id}
														disabled={isTriggerBusy || isRemoteDisconnected}
														aria-label={t("bots.triggers.edit")}
														title={t("bots.triggers.edit")}
														icon={<Pencil size={11} />}
														onClick={() =>
															isEditing ? setEditingTriggerId(null) : startEditingWatch(watchItem)
														}
													/>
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
											{isEditing && (
												<form
													data-watch-edit-form={watchItem.id}
													onSubmit={event => void handleSaveEditTrigger(event, "watch", watchItem.id)}
													className="space-y-1.5 border-t border-(--omp-border-muted)/60 pt-1.5"
												>
													<Input
														fieldSize="xs"
														data-watch-edit-name={watchItem.id}
														aria-label={t("bots.triggers.namePlaceholder")}
														value={editTriggerName}
														onChange={e => setEditTriggerName(e.target.value)}
														className="min-h-7"
														required
													/>
													<div className="flex gap-1.5">
														<Input
															fieldSize="xs"
															data-watch-edit-path={watchItem.id}
															aria-label={t("bots.triggers.pathPlaceholder")}
															wrapperClassName="min-w-0 flex-1"
															value={editTriggerPath}
															onChange={e => setEditTriggerPath(e.target.value)}
															className="min-h-7 font-mono"
															required
														/>
														<Input
															fieldSize="xs"
															data-watch-edit-glob={watchItem.id}
															aria-label={t("bots.triggers.globPlaceholder")}
															wrapperClassName="w-24 shrink-0"
															value={editTriggerGlob}
															onChange={e => setEditTriggerGlob(e.target.value)}
															className="min-h-7 font-mono"
														/>
														<Input
															fieldSize="xs"
															type="number"
															min={0}
															data-watch-edit-cooldown={watchItem.id}
															aria-label={t("bots.triggers.cooldownLabel")}
															wrapperClassName="w-20 shrink-0"
															value={editTriggerCooldownSec}
															onChange={e => setEditTriggerCooldownSec(e.target.value)}
															className="min-h-7"
														/>
													</div>
													<Input
														fieldSize="xs"
														data-watch-edit-prompt={watchItem.id}
														aria-label={t("bots.triggers.promptPlaceholder")}
														value={editTriggerPrompt}
														onChange={e => setEditTriggerPrompt(e.target.value)}
														placeholder={t("bots.triggers.promptPlaceholder")}
														className="min-h-7"
													/>
													<div className="flex justify-end gap-1.5">
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={isTriggerBusy}
															onClick={() => setEditingTriggerId(null)}
														>
															{t("common.cancel")}
														</Button>
														<Button
															type="submit"
															size="sm"
															variant="primary"
															disabled={
																isTriggerBusy || !editTriggerName.trim() || !editTriggerPath.trim()
															}
														>
															{t("common.save")}
														</Button>
													</div>
												</form>
											)}
											{testResult && (
												<div
													data-trigger-test-result={watchItem.id}
													className={cx(
														"rounded-md px-2 py-1 text-omp-xxs",
														testResult.ok
															? "bg-(--omp-success-dim) text-(--omp-success)"
															: "bg-(--omp-error-dim) text-(--omp-error)",
													)}
												>
													{testResult.text}
												</div>
											)}
										</div>
									);
								})
							)
						) : webhooks.length === 0 ? (
							<div className="text-omp-xxs text-(--omp-muted)">{t("bots.triggers.emptyWebhooks")}</div>
						) : (
							webhooks.map(hook => {
								const isTriggerBusy = Boolean(busyTriggerIds[hook.id]);
								const isEditing = editingTriggerId === hook.id;
								const testResult = triggerTestFeedbackById[hook.id];
								return (
									<div
										key={hook.id}
										data-webhook-item={hook.id}
										className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-lg px-2 py-1.5 text-omp-xxs"
									>
										<div className="flex items-center justify-between gap-2">
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5 font-medium text-(--omp-text)">
													<span className="truncate">{hook.name}</span>
													<span className={hook.enabled ? "text-(--omp-success)" : "text-(--omp-dim)"}>
														{hook.enabled ? t("bots.enabled") : t("bots.paused")}
													</span>
													<span className="font-mono text-(--omp-dim)">{hook.rateLimitPerMin}/m</span>
												</div>
												<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
													POST /hooks/{hook.id} · {hook.secretPreview}
												</div>
											</div>
											<div className="flex shrink-0 items-center gap-0.5">
												<Button
													size="sm"
													variant="ghost"
													data-webhook-test={hook.id}
													disabled={isTriggerBusy || isRemoteDisconnected}
													aria-label={t("bots.triggers.test")}
													title={t("bots.triggers.test")}
													icon={<FlaskConical size={11} />}
													onClick={() => void handleTestWebhook(hook)}
												/>
												<Button
													size="sm"
													variant="ghost"
													data-webhook-rotate={hook.id}
													disabled={isTriggerBusy || isRemoteDisconnected || rotatingSecret}
													aria-label={t("bots.triggers.rotateSecret")}
													title={t("bots.triggers.rotateSecret")}
													icon={<KeyRound size={11} />}
													onClick={() => setRotateSecretTarget(hook)}
												/>
												<Button
													size="sm"
													variant="ghost"
													data-webhook-edit={hook.id}
													disabled={isTriggerBusy || isRemoteDisconnected}
													aria-label={t("bots.triggers.edit")}
													title={t("bots.triggers.edit")}
													icon={<Pencil size={11} />}
													onClick={() =>
														isEditing ? setEditingTriggerId(null) : startEditingWebhook(hook)
													}
												/>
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
										{isEditing && (
											<form
												data-webhook-edit-form={hook.id}
												onSubmit={event => void handleSaveEditTrigger(event, "webhook", hook.id)}
												className="space-y-1.5 border-t border-(--omp-border-muted)/60 pt-1.5"
											>
												<div className="flex gap-1.5">
													<Input
														fieldSize="xs"
														data-webhook-edit-name={hook.id}
														aria-label={t("bots.triggers.namePlaceholder")}
														wrapperClassName="min-w-0 flex-1"
														value={editTriggerName}
														onChange={e => setEditTriggerName(e.target.value)}
														className="min-h-7"
														required
													/>
													<Input
														fieldSize="xs"
														type="number"
														min={1}
														data-webhook-edit-rate={hook.id}
														aria-label={t("bots.triggers.rateLimitLabel")}
														wrapperClassName="w-24 shrink-0"
														value={editTriggerRateLimit}
														onChange={e => setEditTriggerRateLimit(e.target.value)}
														className="min-h-7"
													/>
												</div>
												<Input
													fieldSize="xs"
													data-webhook-edit-prompt={hook.id}
													aria-label={t("bots.triggers.promptPlaceholder")}
													value={editTriggerPrompt}
													onChange={e => setEditTriggerPrompt(e.target.value)}
													placeholder={t("bots.triggers.promptPlaceholder")}
													className="min-h-7"
												/>
												<div className="flex justify-end gap-1.5">
													<Button
														type="button"
														size="sm"
														variant="ghost"
														disabled={isTriggerBusy}
														onClick={() => setEditingTriggerId(null)}
													>
														{t("common.cancel")}
													</Button>
													<Button
														type="submit"
														size="sm"
														variant="primary"
														disabled={isTriggerBusy || !editTriggerName.trim()}
													>
														{t("common.save")}
													</Button>
												</div>
											</form>
										)}
										{testResult && (
											<div
												data-trigger-test-result={hook.id}
												className={cx(
													"rounded-md px-2 py-1 text-omp-xxs",
													testResult.ok
														? "bg-(--omp-success-dim) text-(--omp-success)"
														: "bg-(--omp-error-dim) text-(--omp-error)",
												)}
											>
												{testResult.text}
											</div>
										)}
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
					{!editingRoutine && isGroupMode && allBots.length > 0 && (
						<label className="block space-y-1">
							<span className="block text-omp-xs font-medium text-(--omp-text)">
								{t("bots.routines.ownerBotLabel")}
							</span>
							<select
								data-routine-owner-bot=""
								value={editOwnerBotId}
								onChange={e => setEditOwnerBotId(e.target.value)}
								className="h-9 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
							>
								{allBots
									.filter(b => !group || groupMemberSet.has(b.id) || b.id === effectiveBotId)
									.map(b => (
										<option key={b.id} value={b.id}>
											{b.name}
										</option>
									))}
							</select>
						</label>
					)}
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
								<option value="once">{t("bots.routines.presetOnce")}</option>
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
						{editPreset === "once" && (
							<div className="mt-1.5 space-y-1">
								<label className="block text-omp-xxs text-(--omp-muted)" htmlFor={`${fieldId}-routine-once-at`}>
									{t("bots.routines.onceAtLabel")}
								</label>
								<input
									id={`${fieldId}-routine-once-at`}
									data-routine-once-at=""
									type="datetime-local"
									value={editOnceAt}
									onChange={e => setEditOnceAt(e.target.value)}
									className="h-9 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 text-omp-xs tabular-nums text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
									required
								/>
							</div>
						)}
						{editPreset === "cron" && (
							<Input
								aria-label={t("bots.routines.presetCron")}
								value={editCron}
								onChange={e => setEditCron(e.target.value)}
								placeholder="0 9 * * 1-5"
								className="mt-1.5 font-mono"
							/>
						)}
						{needsTimezone && (
							<div className="mt-1.5 space-y-1">
								<label className="block text-omp-xxs text-(--omp-muted)" htmlFor={`${fieldId}-routine-tz`}>
									{t("bots.routines.timezoneLabel")}
								</label>
								<Input
									id={`${fieldId}-routine-tz`}
									data-routine-timezone=""
									list={`${fieldId}-routine-tz-list`}
									value={editTimezone}
									onChange={e => setEditTimezone(e.target.value)}
									placeholder="UTC"
									className="font-mono"
								/>
								<datalist id={`${fieldId}-routine-tz-list`}>
									{timezoneOptions.map(tz => (
										<option key={tz} value={tz} />
									))}
								</datalist>
							</div>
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

					{/* Collapsible Advanced Options (F-17) */}
					<details
						data-routine-advanced=""
						open={editAdvancedOpen}
						onToggle={event => setEditAdvancedOpen(event.currentTarget.open)}
						className="omp-bot-surface-subtle omp-bot-details group overflow-hidden rounded-xl p-0"
					>
						<summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-omp-xs font-medium text-(--omp-text-secondary) select-none hover:bg-(--omp-sidebar-item-hover) group-open:border-b group-open:border-(--omp-border-muted)/70">
							<span className="inline-flex items-center gap-1.5">
								<SlidersHorizontal size={12} className="text-(--omp-muted)" />
								<span>{t("bots.routines.advancedLabel")}</span>
							</span>
							<ChevronRight size={13} className="text-(--omp-muted) transition-transform group-open:rotate-90" />
						</summary>
						<div className="space-y-2.5 p-3 text-omp-xxs">
							<label className="block space-y-1">
								<span className="block text-(--omp-muted)">{t("bots.routines.targetGroupLabel")}</span>
								<select
									data-routine-target-group=""
									value={editTargetGroupId}
									onChange={e => setEditTargetGroupId(e.target.value)}
									className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
								>
									<option value="">{t("bots.routines.targetGroupNone")}</option>
									{allGroups.map(g => (
										<option key={g.id} value={g.id}>
											{g.name}
										</option>
									))}
								</select>
							</label>

							<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
								<div className="space-y-1">
									<label className="block text-(--omp-muted)" htmlFor={`${fieldId}-routine-model`}>
										{t("bots.routines.modelLabel")}
									</label>
									<ModelValueSelect
										id={`${fieldId}-routine-model`}
										kind="model"
										value={editModel}
										onCommit={setEditModel}
										placeholder={t("bots.routines.modelPlaceholder")}
										candidates={hostMode !== "local" ? remoteCandidates : undefined}
										candidatesLoading={hostMode !== "local" ? modelsLoading : undefined}
										candidatesError={hostMode !== "local" ? remoteModelsError : undefined}
										refreshingCandidates={hostMode !== "local" ? remoteModelsLoading : false}
										onRefreshCandidates={
											hostMode !== "local" && !isRemoteDisconnected
												? () => void loadRemoteModels(effectiveBot?.id, { refresh: true })
												: undefined
										}
										onRetryCandidates={
											hostMode !== "local" && !isRemoteDisconnected
												? () => void loadRemoteModels(effectiveBot?.id)
												: undefined
										}
										allowCustom
										triggerProps={{ "data-routine-model": "" }}
										triggerClassName="h-8 py-1 text-omp-xs"
									/>
								</div>
								<div className="space-y-1">
									<label className="block text-(--omp-muted)" htmlFor={`${fieldId}-routine-gate-model`}>
										{t("bots.routines.gateModelLabel")}
									</label>
									<ModelValueSelect
										id={`${fieldId}-routine-gate-model`}
										kind="model"
										value={editGateModel}
										onCommit={setEditGateModel}
										placeholder={t("bots.routines.gateModelPlaceholder")}
										candidates={hostMode !== "local" ? remoteCandidates : undefined}
										candidatesLoading={hostMode !== "local" ? modelsLoading : undefined}
										candidatesError={hostMode !== "local" ? remoteModelsError : undefined}
										refreshingCandidates={hostMode !== "local" ? remoteModelsLoading : false}
										onRefreshCandidates={
											hostMode !== "local" && !isRemoteDisconnected
												? () => void loadRemoteModels(effectiveBot?.id, { refresh: true })
												: undefined
										}
										onRetryCandidates={
											hostMode !== "local" && !isRemoteDisconnected
												? () => void loadRemoteModels(effectiveBot?.id)
												: undefined
										}
										allowCustom
										triggerProps={{ "data-routine-gate-model": "" }}
										triggerClassName="h-8 py-1 text-omp-xs"
									/>
								</div>
							</div>

							<label className="block space-y-1">
								<span className="block text-(--omp-muted)">{t("bots.routines.misfireLabel")}</span>
								<select
									data-routine-misfire=""
									value={editMisfirePolicy}
									onChange={e => setEditMisfirePolicy(e.target.value as BotRoutineMisfirePolicy)}
									className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
								>
									<option value="skip">{t("bots.routines.misfireSkip")}</option>
									<option value="fire_once">{t("bots.routines.misfireFireOnce")}</option>
								</select>
							</label>

							<div className="space-y-1">
								<label className="block text-(--omp-muted)" htmlFor={`${fieldId}-routine-precheck-cmd`}>
									{t("bots.routines.precheckCommandLabel")}
								</label>
								<Input
									id={`${fieldId}-routine-precheck-cmd`}
									data-routine-precheck-cmd=""
									fieldSize="xs"
									value={editPrecheckCommand}
									onChange={e => setEditPrecheckCommand(e.target.value)}
									placeholder={t("bots.routines.precheckCommandPlaceholder")}
									className="min-h-8 font-mono"
								/>
							</div>

							<div className="space-y-1">
								<label className="block text-(--omp-muted)" htmlFor={`${fieldId}-routine-precheck-argv`}>
									{t("bots.routines.precheckArgvLabel")}
								</label>
								<Input
									id={`${fieldId}-routine-precheck-argv`}
									data-routine-precheck-argv=""
									fieldSize="xs"
									value={editPrecheckArgv}
									onChange={e => setEditPrecheckArgv(e.target.value)}
									placeholder={t("bots.routines.precheckArgvPlaceholder")}
									className="min-h-8 font-mono"
								/>
							</div>
						</div>
					</details>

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
								(editPreset === "cron" && !editCron.trim()) ||
								(editPreset === "once" && !editOnceAt.trim())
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
			<ConfirmDialog
				busy={rotatingSecret}
				confirmDisabled={isRemoteDisconnected}
				confirmLabel={t("bots.triggers.rotateSecret")}
				message={t("bots.triggers.rotateSecretConfirm", { name: rotateSecretTarget?.name ?? "" })}
				onCancel={() => {
					if (!rotatingSecret) setRotateSecretTarget(null);
				}}
				onConfirm={() => void confirmRotateSecret()}
				open={workspaceActive && rotateSecretTarget !== null}
				title={t("bots.triggers.rotateSecretTitle")}
				warning={isRemoteDisconnected ? t("bots.error.notConnected") : undefined}
			/>
		</div>
	);
}
