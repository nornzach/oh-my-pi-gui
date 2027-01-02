import {
	Activity,
	AlertTriangle,
	Archive,
	ArrowUpRight,
	Brain,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	Cpu,
	Eye,
	FlaskConical,
	GitCommitHorizontal,
	Hourglass,
	ListChecks,
	MessageSquare,
	Network,
	Pause,
	Pencil,
	Play,
	Plus,
	Power,
	Puzzle,
	RefreshCw,
	RotateCcw,
	ShieldAlert,
	SlidersHorizontal,
	Sparkles,
	Square,
	Stethoscope,
	Terminal,
	Trash2,
	X,
	Zap,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveActiveHostDisplayName, resolveRemoteUrlDisplayName } from "../../../shared/bot-host-display";
import type {
	ActivitySourceHealth,
	BotAgentWait,
	BotAgentWaitWakeSource,
	BotAutonomyCallCategory,
	BotAutonomyCallItem,
	BotAutonomyCallStatus,
	BotAutonomySnapshot,
	BotAutonomyTrackId,
	BotAutonomyTrackRunSummary,
	BotAutonomyTrackStatus,
	BotEvolutionEntry,
	BotLabServiceAction,
	BotManagedExtensionInfo,
	BotOpenLoop,
	BotOpenLoopKind,
	BotOpenLoopStatus,
	BotProfile,
	BotRun,
	BotSelfExtensionAction,
} from "../../../shared/bot-protocol";
import { isValidTimeZone } from "../../../shared/schedule";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useNowTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { BotBriefingArchiveModal } from "./BotBriefingArchiveModal";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { HostSettingsModal } from "./HostSettingsModal";
import { ToolRunGroup } from "./ToolRunGroup";

export interface BotAutonomyMonitorProps {
	botId?: string;
	onClose?: () => void;
}

/** Gentle fallback poll; real-time store events also trigger a 1.2s debounced refresh. */
const POLL_INTERVAL_MS = 45_000;
const EVENT_DEBOUNCE_MS = 1_200;
const INITIAL_CALLS_LIMIT = 8;
const EMPTY_WAITS: BotAgentWait[] = [];
const EMPTY_BOTS: BotProfile[] = [];
const EMPTY_LOOPS: BotOpenLoop[] = [];
const EMPTY_RUNS: BotRun[] = [];

const OPEN_LOOP_KINDS: readonly BotOpenLoopKind[] = [
	"interest_watch",
	"project_followup",
	"research_idea",
	"commitment",
	"waiting_on",
];

const OPEN_LOOP_STATUS_FILTERS: ReadonlyArray<"all" | BotOpenLoopStatus> = [
	"all",
	"active",
	"snoozed",
	"resolved",
	"dismissed",
];

function getTrackRunTotalTokens(last: BotAutonomyTrackRunSummary, storeRun?: BotRun): number {
	const rec = last as BotAutonomyTrackRunSummary & { cacheReadTokens?: number; cacheWriteTokens?: number };
	const cacheRead = typeof rec.cacheReadTokens === "number" ? rec.cacheReadTokens : (storeRun?.cacheReadTokens ?? 0);
	const cacheWrite =
		typeof rec.cacheWriteTokens === "number" ? rec.cacheWriteTokens : (storeRun?.cacheWriteTokens ?? 0);
	return last.inputTokens + last.outputTokens + cacheRead + cacheWrite;
}

const CALL_CATEGORIES: ReadonlyArray<"all" | BotAutonomyCallCategory> = [
	"all",
	"track",
	"self_extend",
	"bot_lab",
	"self_tune",
	"advisor",
	"brain",
	"perception",
	"collab",
];

function formatDurationMs(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return `${mins}m ${secs}s`;
	const hours = Math.floor(mins / 60);
	return `${hours}h ${mins % 60}m`;
}

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}

function formatCostAndTokens(tokens: number | null | undefined, costUsd: number | null | undefined): string | null {
	const parts: string[] = [];
	if (typeof costUsd === "number" && costUsd > 0) {
		parts.push(`$${costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(3)}`);
	}
	if (typeof tokens === "number" && tokens > 0) {
		parts.push(`${formatCompactTokens(tokens)} tok`);
	}
	return parts.length > 0 ? parts.join(" · ") : null;
}

function formatRelativeFuture(targetMs: number, now: number): string {
	const diff = targetMs - now;
	if (diff <= 0) return "0m";
	const totalSec = Math.ceil(diff / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.ceil(totalSec / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	return `${days}d ${hours % 24}h`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function callStatusTone(status: BotAutonomyCallStatus): string {
	if (status === "succeeded") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (status === "failed" || status === "denied") return "bg-(--omp-error-dim) text-(--omp-error)";
	if (status === "running") return "bg-(--omp-accent-dim) text-(--omp-accent)";
	return "bg-(--omp-selected-bg) text-(--omp-muted)";
}

function categoryTone(category: BotAutonomyCallCategory): string {
	switch (category) {
		case "track":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		case "self_extend":
			return "bg-(--omp-warning-dim) text-(--omp-warning)";
		case "bot_lab":
			return "bg-(--omp-success-dim) text-(--omp-success)";
		case "advisor":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		default:
			return "bg-(--omp-selected-bg) text-(--omp-text-secondary)";
	}
}

function evolutionStatusTone(status: BotEvolutionEntry["status"]): string {
	if (status === "verified_kept") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (status === "rolled_back") return "bg-(--omp-error-dim) text-(--omp-error)";
	return "bg-(--omp-accent-dim) text-(--omp-accent)";
}

function trackBadge(track: BotAutonomyTrackStatus): {
	tone: string;
	key:
		| "bots.autonomy.trackState.running"
		| "bots.autonomy.trackState.circuitBroken"
		| "bots.autonomy.trackState.paused"
		| "bots.autonomy.trackState.idle";
} {
	if (track.running) {
		return { tone: "bg-(--omp-accent-dim) text-(--omp-accent)", key: "bots.autonomy.trackState.running" };
	}
	if (track.circuitBroken) {
		return { tone: "bg-(--omp-error-dim) text-(--omp-error)", key: "bots.autonomy.trackState.circuitBroken" };
	}
	if (!track.enabled) {
		return { tone: "bg-(--omp-selected-bg) text-(--omp-muted)", key: "bots.autonomy.trackState.paused" };
	}
	return { tone: "bg-(--omp-success-dim) text-(--omp-success)", key: "bots.autonomy.trackState.idle" };
}

function sourceHealthDot(item: ActivitySourceHealth): string {
	if (!item.enabled) return "bg-(--omp-dim)";
	if (item.available) return "bg-(--omp-success)";
	if (item.error) return "bg-(--omp-error)";
	return "bg-(--omp-warning)";
}

function waitSourceTone(source: BotAgentWaitWakeSource): string {
	switch (source) {
		case "webhook":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		case "routine":
			return "bg-(--omp-success-dim) text-(--omp-success)";
		case "check_back":
			return "bg-(--omp-warning-dim) text-(--omp-warning)";
		default:
			return "bg-(--omp-selected-bg) text-(--omp-text-secondary)";
	}
}

const CALL_NAME_LABEL_KEYS: Readonly<Record<string, string>> = {
	"track:heartbeat": "bots.autonomy.track.heartbeat",
	"track:sleep_dream": "bots.autonomy.track.sleep_dream",
	"track:proactive_exec": "bots.autonomy.track.proactive_exec",
	"track:weekly_evolution": "bots.autonomy.track.weekly_evolution",
	"track:routine": "bots.autonomy.callName.routine",
	shadow_advisor: "bots.autonomy.callName.shadow_advisor",
	self_extend: "bots.autonomy.callName.self_extend",
	"self_extend.watchdog_quarantine": "bots.autonomy.callName.watchdog_quarantine",
	evolution_ledger: "bots.autonomy.callName.evolution_ledger",
	bot_lab: "bots.autonomy.callName.bot_lab",
	self_tune: "bots.autonomy.callName.self_tune",
	configure_self: "bots.autonomy.callName.configure_self",
	set_execution_mode: "bots.autonomy.callName.set_execution_mode",
	brain_write: "bots.autonomy.callName.brain_write",
	brain_read: "bots.autonomy.callName.brain_read",
	brain_history: "bots.autonomy.callName.brain_history",
	open_loop: "bots.autonomy.callName.open_loop",
	inner_thought: "bots.autonomy.callName.inner_thought",
	deliver_briefing: "bots.autonomy.callName.deliver_briefing",
	bot_remember: "bots.autonomy.callName.bot_remember",
	user_activity_digest: "bots.autonomy.callName.user_activity_digest",
	user_activity_read: "bots.autonomy.callName.user_activity_read",
	local_activity_query: "bots.autonomy.callName.local_activity_query",
	local_memory_sync: "bots.autonomy.callName.local_memory_sync",
	group_convene: "bots.autonomy.callName.group_convene",
	local_bot_invoke: "bots.autonomy.callName.local_bot_invoke",
	speculative_branch: "bots.autonomy.callName.speculative_branch",
	"speculative.merge": "bots.autonomy.callName.speculative_merge",
	"speculative.discard": "bots.autonomy.callName.speculative_discard",
	request_human_help: "bots.autonomy.callName.request_human_help",
	resolve_confirmation: "bots.autonomy.callName.resolve_confirmation",
	swarm_fanout: "bots.autonomy.callName.swarm_fanout",
	"swarm.fanout": "bots.autonomy.callName.swarm_fanout",
	"swarm.wave_wake": "bots.autonomy.callName.swarm_wave_wake",
	"swarm.wave_cap": "bots.autonomy.callName.swarm_wave_cap",
	"delegation.auto_recover_wake": "bots.autonomy.callName.delegation_auto_recover",
	dispatch_work: "bots.autonomy.callName.dispatch_work",
	delegate_work: "bots.autonomy.callName.delegate_work",
	wait_work: "bots.autonomy.callName.wait_work",
	create_bot: "bots.autonomy.callName.create_bot",
	retire_bot: "bots.autonomy.callName.retire_bot",
	"bot.retired": "bots.autonomy.callName.retire_bot",
	"bot.retire": "bots.autonomy.callName.retire_bot",
	stop_bot: "bots.autonomy.callName.stop_bot",
	create_group: "bots.autonomy.callName.create_group",
	manage_group: "bots.autonomy.callName.manage_group",
	"run.retry": "bots.autonomy.callName.run_retry",
	"run.resume_retry": "bots.autonomy.callName.run_resume_retry",
	"run.session_healed": "bots.autonomy.callName.run_session_healed",
	"run.model_failover": "bots.autonomy.callName.run_model_failover",
	"run.phoenix_resurrect": "bots.autonomy.callName.run_phoenix_resurrect",
	"run.phoenix_exhausted": "bots.autonomy.callName.run_phoenix_exhausted",
	"run.orphan_reaped": "bots.autonomy.callName.run_phoenix_resurrect",
	"bot.ephemeral_reclaimed": "bots.autonomy.callName.ephemeral_reclaimed",
};

const EXEC_MODE_KEYS: Readonly<Record<string, string>> = {
	executive: "bots.autonomy.execMode.executive",
	monitor: "bots.autonomy.execMode.monitor",
	assistant: "bots.autonomy.execMode.assistant",
};

const EVO_KIND_KEYS: Readonly<Record<string, string>> = {
	extension: "bots.autonomy.evoKind.extension",
	mcp: "bots.autonomy.evoKind.mcp",
	prompt: "bots.autonomy.evoKind.prompt",
	soul: "bots.autonomy.evoKind.soul",
	schedule: "bots.autonomy.evoKind.schedule",
	script: "bots.autonomy.evoKind.script",
	service: "bots.autonomy.evoKind.service",
	core_patch: "bots.autonomy.evoKind.core_patch",
};

const LOOP_KIND_KEYS: Readonly<Record<string, string>> = {
	interest_watch: "bots.autonomy.loopKind.interest_watch",
	project_followup: "bots.autonomy.loopKind.project_followup",
	research_idea: "bots.autonomy.loopKind.research_idea",
	commitment: "bots.autonomy.loopKind.commitment",
	waiting_on: "bots.autonomy.loopKind.waiting_on",
};

const THOUGHT_CAT_KEYS: Readonly<Record<string, string>> = {
	insight: "bots.autonomy.thoughtCat.insight",
	follow_up: "bots.autonomy.thoughtCat.follow_up",
	speculative_idea: "bots.autonomy.thoughtCat.speculative_idea",
	risk: "bots.autonomy.thoughtCat.risk",
	mirror: "bots.autonomy.thoughtCat.mirror",
};

export function BotAutonomyMonitor({ botId, onClose }: BotAutonomyMonitorProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();

	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionUrl = useBotHostStore(s => s.connection?.baseUrl ?? null);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const localHostProfile = useBotHostStore(s => s.localHostProfile);
	const connected = useBotHostStore(s => (workspaceActive ? s.connected : false));
	const connectionState = useBotHostStore(s => (workspaceActive ? s.connectionState : "disconnected"));
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const snapshot = useBotHostStore(s => (workspaceActive ? s.autonomySnapshot : null));
	const loading = useBotHostStore(s => (workspaceActive ? s.autonomySnapshotLoading : false));
	const storeError = useBotHostStore(s => (workspaceActive ? s.autonomySnapshotError : null));
	const messagesByBot = useBotHostStore(s => (workspaceActive ? s.messages : null));
	const groupMessagesById = useBotHostStore(s => (workspaceActive ? s.groupMessages : null));
	const bots = useBotHostStore(s => (workspaceActive ? s.bots : EMPTY_BOTS));
	const storeRuns = useBotHostStore(s => (workspaceActive ? s.runs : EMPTY_RUNS));
	const storeAgentWaits = useBotHostStore(s => (workspaceActive ? s.agentWaits : EMPTY_WAITS));
	const storeOpenLoops = useBotHostStore(s => (workspaceActive ? s.openLoops : EMPTY_LOOPS));
	const briefingsUnreadCount = useBotHostStore(s => {
		if (!workspaceActive) return 0;
		let count = 0;
		for (const item of s.briefings) {
			if (item.readAt === null && (!botId || item.botId === botId)) count += 1;
		}
		return count;
	});
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);
	const executiveSettings = useBotHostStore(s => (workspaceActive ? s.executiveSettings : null));
	const loadAutonomySnapshot = useBotHostStore(s => s.loadAutonomySnapshot);
	const loadExecutiveSettings = useBotHostStore(s => s.loadExecutiveSettings);
	const updateExecutiveSettings = useBotHostStore(s => s.updateExecutiveSettings);
	const loadOpenLoops = useBotHostStore(s => s.loadOpenLoops);
	const createOpenLoop = useBotHostStore(s => s.createOpenLoop);
	const updateOpenLoop = useBotHostStore(s => s.updateOpenLoop);
	const updateRoutine = useBotHostStore(s => s.updateRoutine);
	const triggerBackgroundTrack = useBotHostStore(s => s.triggerBackgroundTrack);
	const closeAgentWait = useBotHostStore(s => s.closeAgentWait);
	const wakeAgentWait = useBotHostStore(s => s.wakeAgentWait);
	const extendAgentWait = useBotHostStore(s => s.extendAgentWait);
	const manageSelfExtension = useBotHostStore(s => s.manageSelfExtension);
	const manageBotLabService = useBotHostStore(s => s.manageBotLabService);
	const requestJumpToRun = useBotHostStore(s => s.requestJumpToRun);

	// Lightweight scalar event signature so live WS/IPC run/audit/tool/deferred/human/openLoop updates trigger a debounced refresh.
	const liveEventSignature = useBotHostStore(s => {
		if (!workspaceActive) return "";
		const topRun = s.runs[0];
		const topAudit = s.audit[0];
		const topWait = s.agentWaits[0];
		const stepRunCount = Object.keys(s.toolSteps).length;
		let pendingDeferredCount = 0;
		for (const item of s.deferredApprovals) {
			if (item.status === "pending") pendingDeferredCount += 1;
		}
		let pendingHumanCount = 0;
		for (const req of s.humanRequests) {
			if (req.status === "pending") pendingHumanCount += 1;
		}
		let openLoopsSig = `${s.openLoops.length}`;
		for (const loop of s.openLoops) {
			openLoopsSig += `|${loop.id}:${loop.status}:${loop.updatedAt}`;
		}
		return `${topRun?.id ?? ""}:${topRun?.state ?? ""}:${topAudit?.id ?? ""}:${stepRunCount}:${s.deferredApprovals.length}:${pendingDeferredCount}:${s.humanRequests.length}:${pendingHumanCount}:${s.agentWaits.length}:${topWait?.id ?? ""}:${topWait?.status ?? ""}:${openLoopsSig}`;
	});

	const [scopeMode, setScopeMode] = useState<"all" | "bot">("all");
	const [categoryFilter, setCategoryFilter] = useState<"all" | BotAutonomyCallCategory>("all");
	const [showAllCalls, setShowAllCalls] = useState(false);
	const [expandedTracks, setExpandedTracks] = useState<Record<string, boolean>>({});
	const [expandedCalls, setExpandedCalls] = useState<Record<string, boolean>>({});
	const [expandedServiceLogs, setExpandedServiceLogs] = useState<Record<string, boolean>>({});
	const [showScripts, setShowScripts] = useState(false);
	const [sectionOverrides, setSectionOverrides] = useState<{
		settings?: boolean;
		openLoops?: boolean;
		evolution?: boolean;
		botLab?: boolean;
		perception?: boolean;
		subconscious?: boolean;
	}>({});
	const [triggeringTrack, setTriggeringTrack] = useState<BotAutonomyTrackId | null>(null);
	const [justTriggeredTrack, setJustTriggeredTrack] = useState<BotAutonomyTrackId | null>(null);
	const [togglingTrack, setTogglingTrack] = useState<BotAutonomyTrackId | null>(null);
	const [busyWaitIds, setBusyWaitIds] = useState<Record<string, boolean>>({});
	const [waitNoteOpenIds, setWaitNoteOpenIds] = useState<Record<string, boolean>>({});
	const [waitNoteDrafts, setWaitNoteDrafts] = useState<Record<string, string>>({});
	const [busyExtKeys, setBusyExtKeys] = useState<Record<string, boolean>>({});
	const [confirmExtAction, setConfirmExtAction] = useState<{
		ext: BotManagedExtensionInfo;
		action: "rollback" | "remove";
	} | null>(null);
	const [busyServiceKeys, setBusyServiceKeys] = useState<Record<string, boolean>>({});
	const [fullLogsTarget, setFullLogsTarget] = useState<{ name: string; botId?: string | null } | null>(null);
	const [fullLogsLoading, setFullLogsLoading] = useState(false);
	const [fullLogsError, setFullLogsError] = useState<string | null>(null);
	const [fullLogsText, setFullLogsText] = useState<string | null>(null);
	const [briefingsArchiveOpen, setBriefingsArchiveOpen] = useState(false);
	const [doctorModalOpen, setDoctorModalOpen] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);

	// Executive & Autonomy Settings draft state (F-04)
	const [execEnabledDraft, setExecEnabledDraft] = useState(true);
	const [quietEnabledDraft, setQuietEnabledDraft] = useState(false);
	const [quietStartDraft, setQuietStartDraft] = useState(23);
	const [quietEndDraft, setQuietEndDraft] = useState(8);
	const [quietTzDraft, setQuietTzDraft] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
	const [advisorEnabledDraft, setAdvisorEnabledDraft] = useState(true);
	const [advisorMaxRoundsDraft, setAdvisorMaxRoundsDraft] = useState(2);
	const [speculativeDraft, setSpeculativeDraft] = useState(true);
	const [savingExecSettings, setSavingExecSettings] = useState(false);
	const [execSettingsSaved, setExecSettingsSaved] = useState(false);
	const execSettingsHydratedRef = useRef<string | null>(null);
	const execDraftDirtyRef = useRef(false);
	const savingExecRef = useRef(false);

	// Interactive Open Loops management state (F-05)
	const [loopStatusFilter, setLoopStatusFilter] = useState<"all" | BotOpenLoopStatus>("active");
	const [newLoopOpen, setNewLoopOpen] = useState(false);
	const [newLoopTopic, setNewLoopTopic] = useState("");
	const [newLoopKind, setNewLoopKind] = useState<BotOpenLoopKind>("project_followup");
	const [newLoopSummary, setNewLoopSummary] = useState("");
	const [newLoopWhy, setNewLoopWhy] = useState("");
	const [newLoopInterval, setNewLoopInterval] = useState("360");
	const [creatingLoop, setCreatingLoop] = useState(false);
	const [editingLoopId, setEditingLoopId] = useState<string | null>(null);
	const [editLoopTopic, setEditLoopTopic] = useState("");
	const [editLoopKind, setEditLoopKind] = useState<BotOpenLoopKind>("project_followup");
	const [editLoopSummary, setEditLoopSummary] = useState("");
	const [editLoopWhy, setEditLoopWhy] = useState("");
	const [editLoopInterval, setEditLoopInterval] = useState("360");
	const [busyLoopIds, setBusyLoopIds] = useState<Record<string, boolean>>({});
	const busyLoopIdsRef = useRef<Set<string>>(new Set());
	const creatingLoopRef = useRef(false);
	const openLoopsLoadedRef = useRef<string | null>(null);
	const busyWaitIdsRef = useRef<Set<string>>(new Set());
	const busyExtKeysRef = useRef<Set<string>>(new Set());
	const busyServiceKeysRef = useRef<Set<string>>(new Set());
	const fullLogsReqIdRef = useRef(0);
	const mountedRef = useRef(true);
	const subconsciousSectionRef = useRef<HTMLElement>(null);
	const prevEventSigRef = useRef(liveEventSignature);
	const pendingTimersRef = useRef<Set<number>>(new Set());

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			for (const timer of pendingTimersRef.current) window.clearTimeout(timer);
			pendingTimersRef.current.clear();
		};
	}, []);

	// Reset stale filters & local UI expansion state when scope or host changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: clear stale filter/expansion state on scope or host change
	useEffect(() => {
		setCategoryFilter("all");
		setShowAllCalls(false);
		setActionError(null);
		setEditingLoopId(null);
		setExecSettingsSaved(false);
		setConfirmExtAction(null);
		setFullLogsTarget(null);
		setFullLogsError(null);
		setFullLogsText(null);
		fullLogsReqIdRef.current += 1;
		execSettingsHydratedRef.current = null;
		execDraftDirtyRef.current = false;
		openLoopsLoadedRef.current = null;
	}, [scopeMode, hostMode, connectionUrl, botId]);

	const effectiveBotId = scopeMode === "bot" && botId ? botId : undefined;
	const settingsOpen = sectionOverrides.settings ?? false;
	const openLoopsOpen = sectionOverrides.openLoops ?? false;

	// Hydrate executive settings when the settings section is opened or host changes.
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected || !settingsOpen) return;
		const key = `${hostMode}:${connectionUrl ?? ""}`;
		if (execSettingsHydratedRef.current === key) return;
		execSettingsHydratedRef.current = key;
		void loadExecutiveSettings().catch(() => undefined);
	}, [workspaceActive, isRemoteDisconnected, settingsOpen, hostMode, connectionUrl, loadExecutiveSettings]);

	// Sync executive settings draft whenever store executiveSettings or initial snapshot updates — never clobber dirty user edits.
	useEffect(() => {
		if (execDraftDirtyRef.current) return;
		if (executiveSettings) {
			setExecEnabledDraft(executiveSettings.enabled);
			setQuietEnabledDraft(executiveSettings.quietHours.enabled);
			setQuietStartDraft(executiveSettings.quietHours.startHour);
			setQuietEndDraft(executiveSettings.quietHours.endHour);
			setQuietTzDraft(
				executiveSettings.quietHours.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
			);
			setAdvisorEnabledDraft(executiveSettings.shadowAdvisorEnabled !== false);
			setAdvisorMaxRoundsDraft(executiveSettings.shadowAdvisorMaxRounds ?? 2);
			setSpeculativeDraft(executiveSettings.allowSpeculativeWorktrees);
		} else if (snapshot) {
			setExecEnabledDraft(snapshot.executive.enabled);
			setQuietEnabledDraft(snapshot.executive.quietHoursEnabled);
			setAdvisorEnabledDraft(snapshot.executive.shadowAdvisorEnabled);
			setAdvisorMaxRoundsDraft(snapshot.executive.shadowAdvisorMaxRounds);
		}
	}, [executiveSettings, snapshot]);

	// Hydrate full Open Loops list (including snoozed/resolved/dismissed) when Open Loops section opens.
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected || !openLoopsOpen) return;
		const key = `${hostMode}:${connectionUrl ?? ""}:${effectiveBotId ?? "all"}`;
		if (openLoopsLoadedRef.current === key) return;
		openLoopsLoadedRef.current = key;
		void loadOpenLoops({
			...(effectiveBotId ? { botId: effectiveBotId } : {}),
			limit: 100,
		}).catch(() => undefined);
	}, [workspaceActive, isRemoteDisconnected, openLoopsOpen, hostMode, connectionUrl, effectiveBotId, loadOpenLoops]);

	const refresh = useCallback(
		(options?: { silent?: boolean; forceRefresh?: boolean }) => {
			if (isRemoteDisconnected) return;
			void loadAutonomySnapshot({
				...(effectiveBotId ? { botId: effectiveBotId } : {}),
				silent: options?.silent === true,
				...(options?.forceRefresh ? { forceRefresh: true } : {}),
			});
		},
		[effectiveBotId, isRemoteDisconnected, loadAutonomySnapshot],
	);

	// Initial load + scope/host changes
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload immediately when switching host mode or remote endpoint
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected) return;
		refresh({ silent: false });
	}, [workspaceActive, isRemoteDisconnected, hostMode, connectionUrl, refresh]);

	// Gentle 45s fallback polling while active & visible
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected) return;
		const timer = setInterval(() => {
			refresh({ silent: true });
		}, POLL_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [workspaceActive, isRemoteDisconnected, refresh]);

	// Debounced real-time reactivity on live run/tool/audit store changes
	useEffect(() => {
		if (!workspaceActive || isRemoteDisconnected) return;
		if (prevEventSigRef.current === liveEventSignature) return;
		prevEventSigRef.current = liveEventSignature;
		const timer = setTimeout(() => {
			refresh({ silent: true });
		}, EVENT_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [workspaceActive, isRemoteDisconnected, liveEventSignature, refresh]);

	const timeLabels = useMemo(
		() => ({
			yesterday: t("bots.yesterday"),
			justNow: t("bots.justNow"),
		}),
		[t],
	);

	const botNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const bot of bots) map.set(bot.id, bot.name);
		return map;
	}, [bots]);

	const runById = useMemo(() => {
		const map = new Map<string, BotRun>();
		for (const run of storeRuns) map.set(run.id, run);
		return map;
	}, [storeRuns]);

	const allManagedOpenLoops = useMemo(() => {
		const byId = new Map<string, BotOpenLoop>();
		for (const loop of snapshot?.subconscious.openLoops ?? EMPTY_LOOPS) {
			byId.set(loop.id, loop);
		}
		for (const loop of storeOpenLoops) {
			const existing = byId.get(loop.id);
			if (!existing || loop.updatedAt >= existing.updatedAt) {
				byId.set(loop.id, loop);
			}
		}
		const list = [...byId.values()].filter(loop => (!effectiveBotId ? true : loop.botId === effectiveBotId));
		list.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
		return list;
	}, [snapshot?.subconscious.openLoops, storeOpenLoops, effectiveBotId]);

	const filteredOpenLoops = useMemo(() => {
		if (loopStatusFilter === "all") return allManagedOpenLoops;
		return allManagedOpenLoops.filter(loop => loop.status === loopStatusFilter);
	}, [allManagedOpenLoops, loopStatusFilter]);

	const activeWaits = useMemo(() => {
		const byId = new Map<string, BotAgentWait>();
		for (const wait of snapshot?.activeWaits ?? EMPTY_WAITS) {
			byId.set(wait.id, wait);
		}
		for (const wait of storeAgentWaits) {
			const existing = byId.get(wait.id);
			if (!existing || wait.updatedAt >= existing.updatedAt) {
				byId.set(wait.id, wait);
			}
		}
		const filtered: BotAgentWait[] = [];
		for (const wait of byId.values()) {
			if (wait.status !== "open" && wait.status !== "woken") continue;
			if (effectiveBotId && wait.botId !== effectiveBotId) continue;
			filtered.push(wait);
		}
		filtered.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
		return filtered;
	}, [snapshot?.activeWaits, storeAgentWaits, effectiveBotId]);

	const needsLiveClock = useMemo(() => {
		if (!snapshot) return false;
		return (
			snapshot.tracks.some(tr => tr.running || tr.nextRunAt !== null) || activeWaits.some(w => w.expiresAt !== null)
		);
	}, [snapshot, activeWaits]);
	const liveNow = useNowTick(workspaceActive && needsLiveClock);

	const categoryCounts = useMemo(() => {
		const counts: Partial<Record<BotAutonomyCallCategory, number>> = {};
		for (const item of snapshot?.recentCalls ?? []) {
			counts[item.category] = (counts[item.category] ?? 0) + 1;
		}
		return counts;
	}, [snapshot]);

	// Auto-reset categoryFilter if the selected category now has 0 items after refresh.
	useEffect(() => {
		if (categoryFilter !== "all" && (categoryCounts[categoryFilter] ?? 0) === 0) {
			setCategoryFilter("all");
		}
	}, [categoryFilter, categoryCounts]);

	const filteredCalls = useMemo(() => {
		const list = snapshot?.recentCalls ?? [];
		if (categoryFilter === "all") return list;
		return list.filter(item => item.category === categoryFilter);
	}, [snapshot, categoryFilter]);

	const visibleCalls = useMemo(
		() => (showAllCalls ? filteredCalls.slice(0, 60) : filteredCalls.slice(0, INITIAL_CALLS_LIMIT)),
		[filteredCalls, showAllCalls],
	);

	const quarantinedExtensions = useMemo(() => (snapshot?.extensions ?? []).filter(ext => ext.quarantined), [snapshot]);
	const circuitBrokenTracks = useMemo(() => (snapshot?.tracks ?? []).filter(tr => tr.circuitBroken), [snapshot]);
	const erroredServices = useMemo(
		() => (snapshot?.labServices ?? []).filter(svc => Boolean(svc.lastError)),
		[snapshot],
	);
	const runningServicesCount = useMemo(
		() => (snapshot?.labServices ?? []).filter(svc => svc.running).length,
		[snapshot],
	);
	const onlineSourcesCount = useMemo(
		() => (snapshot?.activityHealth ?? []).filter(src => src.enabled && src.available).length,
		[snapshot],
	);

	const hasChatMessageForRun = useCallback(
		(targetBotId: string | null, groupId: string | null, runId: string | null): boolean => {
			if (!runId) return false;
			if (groupId && groupMessagesById) {
				const list = groupMessagesById[groupId];
				return Boolean(list?.some(m => m.runId === runId));
			}
			if (targetBotId && messagesByBot) {
				const list = messagesByBot[targetBotId];
				return Boolean(list?.some(m => m.runId === runId));
			}
			return false;
		},
		[messagesByBot, groupMessagesById],
	);

	const formatCallDisplayName = useCallback(
		(call: BotAutonomyCallItem): { label: string; raw: string | null } => {
			const clean = call.name.trim().toLowerCase();
			const exactKey = CALL_NAME_LABEL_KEYS[clean];
			if (exactKey) {
				return { label: t(exactKey as Parameters<typeof t>[0]), raw: call.name };
			}
			if (clean.startsWith("evolution:")) {
				const evoKind = clean.slice("evolution:".length);
				const kindKey = EVO_KIND_KEYS[evoKind];
				const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : evoKind;
				return { label: t("bots.autonomy.callName.evolutionItem", { kind: kindLabel }), raw: call.name };
			}
			return { label: call.name, raw: null };
		},
		[t],
	);

	const formatHostLabel = useCallback(
		(snap: BotAutonomySnapshot): string =>
			resolveActiveHostDisplayName({
				hostMode: snap.hostMode,
				connectionBaseUrl: connectionUrl,
				savedRemoteHosts,
				localHostName: localHostProfile.name,
				localFallback: t("bots.autonomy.hostLocal"),
				dockerFallback: t("bots.autonomy.hostLocalDocker"),
				remoteFallback:
					snap.hostBackend === "docker" ? t("bots.autonomy.hostRemoteDocker") : t("bots.autonomy.hostRemote"),
			}),
		[connectionUrl, savedRemoteHosts, localHostProfile.name, t],
	);

	const handleTriggerTrack = async (track: BotAutonomyTrackStatus) => {
		if (!track.botId || track.running || triggeringTrack || isRemoteDisconnected) return;
		setTriggeringTrack(track.track);
		setActionError(null);
		try {
			const res = await triggerBackgroundTrack(track.botId, track.track);
			if (!res.ok && mountedRef.current) {
				setActionError(res.error ?? t("bots.error.generic"));
			} else if (mountedRef.current) {
				setJustTriggeredTrack(track.track);
				refresh({ silent: true });
				const refreshTimer = window.setTimeout(() => {
					pendingTimersRef.current.delete(refreshTimer);
					if (mountedRef.current) refresh({ silent: true });
				}, 1_200);
				pendingTimersRef.current.add(refreshTimer);
				const clearBadgeTimer = window.setTimeout(() => {
					pendingTimersRef.current.delete(clearBadgeTimer);
					if (mountedRef.current) {
						setJustTriggeredTrack(prev => (prev === track.track ? null : prev));
					}
				}, 3_200);
				pendingTimersRef.current.add(clearBadgeTimer);
			}
		} catch (err) {
			if (mountedRef.current) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (mountedRef.current) {
				setTriggeringTrack(null);
			}
		}
	};

	const handleToggleOrResetTrack = async (track: BotAutonomyTrackStatus, nextEnabled: boolean) => {
		if (!track.routineId || togglingTrack || isRemoteDisconnected) return;
		setTogglingTrack(track.track);
		setActionError(null);
		try {
			if (track.circuitBroken && track.enabled && nextEnabled) {
				await updateRoutine(track.routineId, { enabled: false });
			}
			await updateRoutine(track.routineId, { enabled: nextEnabled });
			if (mountedRef.current) {
				refresh({ silent: true, forceRefresh: true });
			}
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			if (mountedRef.current) setTogglingTrack(null);
		}
	};

	const handleSaveExecutiveSettings = async (event: FormEvent) => {
		event.preventDefault();
		if (savingExecRef.current || isRemoteDisconnected || !executiveSettings) return;
		const trimmedTz = quietTzDraft.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		if (!isValidTimeZone(trimmedTz)) {
			setActionError(t("bots.executive.quietHours.invalidTimezone", { tz: trimmedTz }));
			return;
		}
		savingExecRef.current = true;
		setSavingExecSettings(true);
		setExecSettingsSaved(false);
		setActionError(null);
		try {
			await updateExecutiveSettings({
				enabled: execEnabledDraft,
				quietHours: {
					enabled: quietEnabledDraft,
					startHour: Math.max(0, Math.min(23, Math.trunc(quietStartDraft))),
					endHour: Math.max(0, Math.min(23, Math.trunc(quietEndDraft))),
					timezone: trimmedTz,
				},
				shadowAdvisorEnabled: advisorEnabledDraft,
				shadowAdvisorMaxRounds: Math.max(1, Math.min(3, Math.trunc(advisorMaxRoundsDraft))),
				allowSpeculativeWorktrees: speculativeDraft,
			});
			if (!mountedRef.current) return;
			execDraftDirtyRef.current = false;
			setExecSettingsSaved(true);
			refresh({ silent: true, forceRefresh: true });
			const clearTimer = window.setTimeout(() => {
				pendingTimersRef.current.delete(clearTimer);
				if (mountedRef.current) setExecSettingsSaved(false);
			}, 2500);
			pendingTimersRef.current.add(clearTimer);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			savingExecRef.current = false;
			if (mountedRef.current) setSavingExecSettings(false);
		}
	};

	const handleCreateOpenLoop = async (event: FormEvent) => {
		event.preventDefault();
		const topic = newLoopTopic.trim();
		if (!topic || creatingLoopRef.current || isRemoteDisconnected) return;
		const parsedInterval = Number.parseInt(newLoopInterval, 10);
		creatingLoopRef.current = true;
		setCreatingLoop(true);
		setActionError(null);
		try {
			await createOpenLoop({
				...(effectiveBotId ? { botId: effectiveBotId } : {}),
				topic,
				kind: newLoopKind,
				summary: newLoopSummary.trim() || undefined,
				whyItMatters: newLoopWhy.trim() || undefined,
				checkIntervalMin: Number.isFinite(parsedInterval) && parsedInterval >= 5 ? parsedInterval : 360,
			});
			if (!mountedRef.current) return;
			setNewLoopTopic("");
			setNewLoopSummary("");
			setNewLoopWhy("");
			setNewLoopOpen(false);
			refresh({ silent: true, forceRefresh: true });
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			creatingLoopRef.current = false;
			if (mountedRef.current) setCreatingLoop(false);
		}
	};

	const runLoopMutation = async (
		loopId: string,
		patch: Parameters<typeof updateOpenLoop>[1],
		onSuccess?: () => void,
	) => {
		if (isRemoteDisconnected || busyLoopIdsRef.current.has(loopId)) return;
		busyLoopIdsRef.current.add(loopId);
		setBusyLoopIds(prev => ({ ...prev, [loopId]: true }));
		setActionError(null);
		try {
			await updateOpenLoop(loopId, patch);
			if (!mountedRef.current) return;
			onSuccess?.();
			refresh({ silent: true, forceRefresh: true });
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			busyLoopIdsRef.current.delete(loopId);
			if (mountedRef.current) {
				setBusyLoopIds(prev => {
					if (!(loopId in prev)) return prev;
					const next = { ...prev };
					delete next[loopId];
					return next;
				});
			}
		}
	};

	const runWaitMutation = useCallback(
		async (waitId: string, fn: () => Promise<void>) => {
			if (isRemoteDisconnected || busyWaitIdsRef.current.has(waitId)) return;
			busyWaitIdsRef.current.add(waitId);
			setBusyWaitIds(prev => ({ ...prev, [waitId]: true }));
			setActionError(null);
			try {
				await fn();
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				busyWaitIdsRef.current.delete(waitId);
				if (mountedRef.current) {
					setBusyWaitIds(prev => {
						if (!(waitId in prev)) return prev;
						const next = { ...prev };
						delete next[waitId];
						return next;
					});
				}
			}
		},
		[isRemoteDisconnected],
	);

	const clearWaitNoteDraft = useCallback((waitId: string) => {
		setWaitNoteDrafts(prev => {
			if (!(waitId in prev)) return prev;
			const next = { ...prev };
			delete next[waitId];
			return next;
		});
		setWaitNoteOpenIds(prev => {
			if (!(waitId in prev)) return prev;
			const next = { ...prev };
			delete next[waitId];
			return next;
		});
	}, []);

	const handleCloseWait = useCallback(
		(waitId: string) => {
			const note = waitNoteDrafts[waitId]?.trim() || "";
			void runWaitMutation(waitId, async () => {
				if (note) {
					await closeAgentWait(waitId, note);
				} else {
					await closeAgentWait(waitId);
				}
				if (mountedRef.current) clearWaitNoteDraft(waitId);
			});
		},
		[clearWaitNoteDraft, closeAgentWait, runWaitMutation, waitNoteDrafts],
	);

	const handleWakeWait = useCallback(
		(waitId: string) => {
			const note = waitNoteDrafts[waitId]?.trim() || "";
			void runWaitMutation(waitId, async () => {
				const res = note ? await wakeAgentWait(waitId, note) : await wakeAgentWait(waitId);
				if (!mountedRef.current) return;
				if (!res.ok) {
					setActionError(res.error ?? t("bots.error.generic"));
					return;
				}
				clearWaitNoteDraft(waitId);
			});
		},
		[clearWaitNoteDraft, runWaitMutation, t, waitNoteDrafts, wakeAgentWait],
	);

	const handleExtendWait = useCallback(
		(waitId: string, hours = 24) => {
			void runWaitMutation(waitId, async () => {
				await extendAgentWait(waitId, hours);
			});
		},
		[extendAgentWait, runWaitMutation],
	);

	const handleExtensionAction = useCallback(
		async (ext: BotManagedExtensionInfo, action: BotSelfExtensionAction) => {
			const key = `${ext.kind}:${ext.slug}`;
			if (isRemoteDisconnected || busyExtKeysRef.current.has(key)) return;
			busyExtKeysRef.current.add(key);
			setBusyExtKeys(prev => ({ ...prev, [key]: true }));
			setActionError(null);
			try {
				const res = await manageSelfExtension(ext.slug, action, { kind: ext.kind });
				if (!mountedRef.current) return;
				if (!res.ok) {
					setActionError(res.error ?? res.message ?? t("bots.error.generic"));
					return;
				}
				setConfirmExtAction(null);
				refresh({ silent: true, forceRefresh: true });
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				busyExtKeysRef.current.delete(key);
				if (mountedRef.current) {
					setBusyExtKeys(prev => {
						if (!(key in prev)) return prev;
						const next = { ...prev };
						delete next[key];
						return next;
					});
				}
			}
		},
		[isRemoteDisconnected, manageSelfExtension, refresh, t],
	);

	const handleLabServiceAction = useCallback(
		async (svcName: string, botIdValue: string | null | undefined, action: Exclude<BotLabServiceAction, "logs">) => {
			const key = `${botIdValue ?? "host"}:${svcName}`;
			if (isRemoteDisconnected || busyServiceKeysRef.current.has(key)) return;
			busyServiceKeysRef.current.add(key);
			setBusyServiceKeys(prev => ({ ...prev, [key]: true }));
			setActionError(null);
			try {
				const res = await manageBotLabService(svcName, action, botIdValue ? { botId: botIdValue } : undefined);
				if (!mountedRef.current) return;
				if (!res.ok) {
					setActionError(res.error ?? res.message ?? t("bots.error.generic"));
					return;
				}
				refresh({ silent: true, forceRefresh: true });
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				busyServiceKeysRef.current.delete(key);
				if (mountedRef.current) {
					setBusyServiceKeys(prev => {
						if (!(key in prev)) return prev;
						const next = { ...prev };
						delete next[key];
						return next;
					});
				}
			}
		},
		[isRemoteDisconnected, manageBotLabService, refresh, t],
	);

	const fetchLabServiceFullLogs = useCallback(
		async (target: { name: string; botId?: string | null }) => {
			if (isRemoteDisconnected) return;
			const reqId = ++fullLogsReqIdRef.current;
			setFullLogsLoading(true);
			setFullLogsError(null);
			try {
				const res = await manageBotLabService(target.name, "logs", {
					...(target.botId ? { botId: target.botId } : {}),
					lines: 200,
				});
				if (!mountedRef.current || fullLogsReqIdRef.current !== reqId) return;
				if (!res.ok) {
					setFullLogsError(res.error ?? res.message ?? t("bots.error.generic"));
					return;
				}
				setFullLogsText(res.logs ?? "");
			} catch (err) {
				if (!mountedRef.current || fullLogsReqIdRef.current !== reqId) return;
				setFullLogsError(botErrorMessage(err));
			} finally {
				if (mountedRef.current && fullLogsReqIdRef.current === reqId) {
					setFullLogsLoading(false);
				}
			}
		},
		[isRemoteDisconnected, manageBotLabService, t],
	);

	const handleOpenFullLogs = useCallback(
		(svcName: string, botIdValue: string | null | undefined) => {
			const target = { name: svcName, botId: botIdValue ?? null };
			setFullLogsTarget(target);
			setFullLogsText(null);
			setFullLogsError(null);
			void fetchLabServiceFullLogs(target);
		},
		[fetchLabServiceFullLogs],
	);

	const jumpToRun = (targetBotId: string | null, groupId: string | null, runId: string | null) => {
		if (!runId) return;
		if (groupId) {
			requestJumpToRun({ kind: "group", id: groupId }, runId);
			onClose?.();
			return;
		}
		if (targetBotId) {
			requestJumpToRun({ kind: "bot", id: targetBotId }, runId);
			onClose?.();
		}
	};

	const combinedError = actionError ?? storeError;

	if (!snapshot && loading) {
		return (
			<div className="omp-bot-card flex items-center justify-center gap-2 px-4 py-8 text-omp-xs text-(--omp-muted)">
				<RefreshCw size={14} className="animate-spin text-(--omp-accent)" />
				<span>{t("bots.autonomy.loading")}</span>
			</div>
		);
	}

	if (!snapshot) {
		return (
			<div className="flex flex-col gap-2">
				<BotActionError message={combinedError} onDismiss={() => setActionError(null)} />
				<div className="omp-bot-card flex flex-col items-center gap-2 px-4 py-8 text-center">
					<Cpu size={20} className="text-(--omp-dim)" />
					<div className="text-omp-xs font-medium text-(--omp-text-secondary)">
						{t("bots.autonomy.unavailable")}
					</div>
					<Button
						size="sm"
						variant="ghost"
						disabled={isRemoteDisconnected}
						onClick={() => refresh({ silent: false, forceRefresh: true })}
					>
						<RefreshCw size={12} />
						<span>{t("bots.autonomy.refresh")}</span>
					</Button>
				</div>
			</div>
		);
	}

	const brainCommits = snapshot.brainCommits ?? [];
	const precheckSkips24h = snapshot.precheckZeroTokenSkips24h ?? 0;
	const pendingDeferred = snapshot.subconscious.pendingDeferred ?? [];
	const pendingHumanRequests = snapshot.subconscious.pendingHumanRequests ?? [];
	const pendingTotal = snapshot.subconscious.pendingDeferredCount + snapshot.subconscious.pendingHumanRequestsCount;
	const hasAlerts = quarantinedExtensions.length > 0 || circuitBrokenTracks.length > 0 || erroredServices.length > 0;

	const hasEvolutionData = snapshot.extensions.length > 0 || snapshot.evolutions.length > 0 || brainCommits.length > 0;
	const hasBotLabData = snapshot.labServices.length > 0 || snapshot.labScripts.length > 0;
	const hasSubconsciousItems =
		pendingDeferred.length > 0 ||
		pendingHumanRequests.length > 0 ||
		snapshot.subconscious.openLoops.length > 0 ||
		snapshot.subconscious.innerThoughts.length > 0;

	const evolutionOpen = sectionOverrides.evolution ?? (hasEvolutionData || quarantinedExtensions.length > 0);
	const botLabOpen = sectionOverrides.botLab ?? (hasBotLabData || erroredServices.length > 0);
	const perceptionOpen = sectionOverrides.perception ?? false;
	const subconsciousOpen = sectionOverrides.subconscious ?? pendingTotal > 0;

	const execModeKey = EXEC_MODE_KEYS[snapshot.executive.autonomyTrack];
	const execModeLabel = execModeKey ? t(execModeKey as Parameters<typeof t>[0]) : snapshot.executive.autonomyTrack;

	return (
		<div className="flex flex-col gap-3" data-testid="bot-autonomy-monitor">
			<BotActionError message={combinedError} onDismiss={() => setActionError(null)} />

			{/* Top Alert Banner (surfaces Watchdog quarantines, circuit-broken tracks, and errored BotLab daemons first) */}
			{hasAlerts && (
				<section
					data-testid="autonomy-alert-banner"
					className="rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) p-2.5 text-omp-xxs text-(--omp-error)"
				>
					<div className="flex items-center gap-1.5 font-semibold">
						<ShieldAlert size={13} className="shrink-0" />
						<span>{t("bots.autonomy.alertBannerTitle")}</span>
					</div>
					<div className="mt-1 flex flex-col gap-1">
						{quarantinedExtensions.map(ext => (
							<div key={`${ext.kind}:${ext.slug}`} className="break-words">
								• {t("bots.autonomy.alertQuarantined", { slug: ext.slug })}
								{ext.quarantineReason ? ` — ${ext.quarantineReason}` : ""}
							</div>
						))}
						{circuitBrokenTracks.map(tr => (
							<div key={tr.track} className="flex flex-wrap items-center justify-between gap-1.5 break-words">
								<span>
									•{" "}
									{t("bots.autonomy.alertCircuitBroken", {
										track: t(`bots.autonomy.track.${tr.track}` as Parameters<typeof t>[0]),
										count: tr.consecutiveFailures,
									})}
								</span>
								{tr.routineId && (
									<button
										type="button"
										disabled={togglingTrack !== null || isRemoteDisconnected}
										onClick={() => void handleToggleOrResetTrack(tr, true)}
										className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--omp-error)/40 bg-(--omp-bg-elevated) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-error) hover:brightness-110 disabled:opacity-50"
									>
										<RotateCcw size={10} />
										<span>{t("bots.autonomy.resetAndResume")}</span>
									</button>
								)}
							</div>
						))}
						{erroredServices.map(svc => (
							<div key={`${svc.botId ?? "host"}:${svc.name}`} className="break-words">
								• {t("bots.autonomy.alertServiceError", { name: svc.name, error: svc.lastError ?? "" })}
							</div>
						))}
					</div>
				</section>
			)}

			{/* Overview strip */}
			<section className="omp-bot-card p-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5">
						<Cpu size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="text-omp-xs font-semibold text-(--omp-text)">
							{t("bots.autonomy.overviewTitle")}
						</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
							{formatHostLabel(snapshot)}
						</span>
					</div>
					<div className="flex items-center gap-1">
						{botId && (
							<div className="flex items-center rounded-md border border-(--omp-border-muted) p-0.5">
								<button
									type="button"
									aria-pressed={scopeMode === "all"}
									onClick={() => setScopeMode("all")}
									className={cx(
										"rounded px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
										scopeMode === "all"
											? "bg-(--omp-selected-bg) text-(--omp-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)",
									)}
								>
									{t("bots.autonomy.scopeAll")}
								</button>
								<button
									type="button"
									aria-pressed={scopeMode === "bot"}
									onClick={() => setScopeMode("bot")}
									className={cx(
										"rounded px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
										scopeMode === "bot"
											? "bg-(--omp-selected-bg) text-(--omp-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)",
									)}
								>
									{t("bots.autonomy.scopeCurrent")}
								</button>
							</div>
						)}
						<button
							type="button"
							data-autonomy-doctor-open=""
							title={t("bots.doctor.title")}
							onClick={() => setDoctorModalOpen(true)}
							className="inline-flex items-center gap-1 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<Stethoscope size={11} className="shrink-0 text-(--omp-accent)" />
							<span>{t("bots.doctor.openQuick")}</span>
						</button>
						<button
							type="button"
							data-autonomy-briefing-archive=""
							title={t("bots.briefings.archiveTitle")}
							onClick={() => setBriefingsArchiveOpen(true)}
							className="inline-flex items-center gap-1 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<Archive size={11} className="shrink-0 text-(--omp-accent)" />
							<span>{t("bots.briefings.archiveOpen")}</span>
							{briefingsUnreadCount > 0 && (
								<span className="rounded-full bg-(--omp-accent-dim) px-1 font-mono text-omp-xxs text-(--omp-accent) tabular-nums">
									{briefingsUnreadCount}
								</span>
							)}
						</button>
						<button
							type="button"
							disabled={loading || isRemoteDisconnected}
							title={t("bots.autonomy.refresh")}
							aria-label={t("bots.autonomy.refresh")}
							onClick={() => refresh({ silent: false, forceRefresh: true })}
							className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-50"
						>
							<RefreshCw size={12} className={cx(loading && "animate-spin")} />
						</button>
					</div>
				</div>

				<div className="mt-2 flex flex-wrap items-center gap-1.5 text-omp-xxs">
					<span
						className={cx(
							"rounded-full px-2 py-0.5 font-medium",
							snapshot.executive.enabled
								? "bg-(--omp-success-dim) text-(--omp-success)"
								: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{snapshot.executive.enabled
							? t("bots.autonomy.modeActive", { mode: execModeLabel })
							: t("bots.autonomy.modePaused")}
					</span>
					<span
						className={cx(
							"rounded-full px-2 py-0.5 font-medium",
							snapshot.executive.shadowAdvisorEnabled
								? "bg-(--omp-accent-dim) text-(--omp-accent)"
								: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{snapshot.executive.shadowAdvisorEnabled
							? t("bots.autonomy.advisorOn", { rounds: snapshot.executive.shadowAdvisorMaxRounds })
							: t("bots.autonomy.advisorOff")}
					</span>
					<span
						title={snapshot.executive.quietHoursRange}
						className={cx(
							"rounded-full px-2 py-0.5 font-medium",
							snapshot.executive.inQuietHours
								? "bg-(--omp-warning-dim) text-(--omp-warning)"
								: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{snapshot.executive.inQuietHours
							? t("bots.autonomy.quietActive")
							: snapshot.executive.quietHoursEnabled
								? t("bots.autonomy.quietScheduled")
								: t("bots.autonomy.quietOff")}
					</span>
				</div>

				{/* Always 2x2 grid so tiles stay roomy inside the 360px inspector drawer */}
				<div className="mt-2.5 grid grid-cols-2 gap-1.5 text-omp-xxs">
					<div className="omp-bot-surface-subtle px-2.5 py-1.5">
						<div className="text-(--omp-dim)">{t("bots.autonomy.statLoops")}</div>
						<div className="mt-0.5 flex items-baseline gap-1 font-mono font-semibold text-(--omp-text) tabular-nums">
							<span>{snapshot.subconscious.activeLoopsCount}</span>
							{snapshot.subconscious.overdueLoopsCount > 0 && (
								<span className="text-(--omp-warning)">
									({t("bots.autonomy.overdueCount", { count: snapshot.subconscious.overdueLoopsCount })})
								</span>
							)}
						</div>
					</div>
					<div className="omp-bot-surface-subtle px-2.5 py-1.5">
						<div className="text-(--omp-dim)">{t("bots.autonomy.statThoughts")}</div>
						<div className="mt-0.5 font-mono font-semibold text-(--omp-text) tabular-nums">
							{snapshot.subconscious.pendingThoughtsCount}
						</div>
					</div>
					<div className="omp-bot-surface-subtle px-2.5 py-1.5">
						<div className="text-(--omp-dim)">{t("bots.autonomy.statServices")}</div>
						<div className="mt-0.5 font-mono font-semibold text-(--omp-text) tabular-nums">
							{runningServicesCount}/{snapshot.labServices.length}
						</div>
					</div>
					<button
						type="button"
						disabled={pendingTotal === 0}
						onClick={() => {
							setSectionOverrides(prev => ({ ...prev, subconscious: true }));
							subconsciousSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
						}}
						className={cx(
							"omp-bot-surface-subtle px-2.5 py-1.5 text-left transition-colors",
							pendingTotal > 0 ? "cursor-pointer hover:bg-(--omp-selected-bg)" : "cursor-default",
						)}
					>
						<div className="text-(--omp-dim)">{t("bots.autonomy.statPending")}</div>
						<div
							className={cx(
								"mt-0.5 font-mono font-semibold tabular-nums",
								pendingTotal > 0 ? "text-(--omp-warning)" : "text-(--omp-text)",
							)}
						>
							{pendingTotal}
						</div>
					</button>
				</div>

				{/* Compact 0-token precheck skip telemetry strip (M8) */}
				<div
					data-autonomy-precheck-skips=""
					className="omp-bot-surface-subtle mt-1.5 flex items-center justify-between gap-2 px-2.5 py-1.5 text-omp-xxs"
				>
					<span className="flex min-w-0 items-center gap-1.5 text-(--omp-dim)">
						<Zap
							size={11}
							className={cx("shrink-0", precheckSkips24h > 0 ? "text-(--omp-success)" : "text-(--omp-dim)")}
						/>
						<span className="truncate">{t("bots.autonomy.precheckSkips24h")}</span>
					</span>
					<span
						data-precheck-skip-count={String(precheckSkips24h)}
						className={cx(
							"shrink-0 font-mono font-semibold tabular-nums",
							precheckSkips24h > 0 ? "text-(--omp-success)" : "text-(--omp-muted)",
						)}
					>
						{precheckSkips24h}
					</span>
				</div>

				{snapshot.partial && (
					<div className="mt-2 flex items-center gap-1.5 rounded-md bg-(--omp-warning-dim) px-2 py-1 text-omp-xxs text-(--omp-warning)">
						<AlertTriangle size={11} className="shrink-0" />
						<span>{t("bots.autonomy.partialNotice")}</span>
					</div>
				)}
			</section>

			{/* Executive & Autonomy Settings (F-04) */}
			<section className="omp-bot-card p-3" data-autonomy-settings="">
				<button
					type="button"
					data-autonomy-settings-toggle=""
					aria-expanded={settingsOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, settings: !settingsOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{settingsOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<SlidersHorizontal size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.executive.settingsTitle")}</span>
					</div>
					<span className="shrink-0 text-omp-xxs text-(--omp-muted)">
						{execEnabledDraft ? t("bots.autonomy.trackState.idle") : t("bots.autonomy.modePaused")}
					</span>
				</button>

				{settingsOpen &&
					(executiveSettings === null ? (
						<div
							data-autonomy-settings-loading=""
							className="mt-2.5 flex items-center gap-2 border-t border-(--omp-border-muted) pt-2.5 text-omp-xxs text-(--omp-muted)"
						>
							<Spinner size="sm" />
							<span>{t("bots.autonomy.loadingExecutiveSettings")}</span>
						</div>
					) : (
						<form
							data-autonomy-settings-form=""
							onSubmit={event => void handleSaveExecutiveSettings(event)}
							className="mt-2.5 flex flex-col gap-2.5 border-t border-(--omp-border-muted) pt-2.5 text-omp-xxs"
						>
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0">
									<div className="font-medium text-(--omp-text)">{t("bots.executive.enabled")}</div>
									<div className="leading-snug text-(--omp-muted)">{t("bots.executive.enabledHint")}</div>
								</div>
								<button
									type="button"
									role="switch"
									data-exec-master-toggle=""
									disabled={savingExecSettings || isRemoteDisconnected}
									aria-checked={execEnabledDraft}
									aria-label={t("bots.executive.enabled")}
									onClick={() => {
										execDraftDirtyRef.current = true;
										setExecEnabledDraft(v => !v);
									}}
									className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
								>
									<SwitchTrack on={execEnabledDraft} />
								</button>
							</div>

							<div className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2">
								<div className="flex items-center justify-between gap-2">
									<span className="font-medium text-(--omp-text)">{t("bots.executive.quietHours.title")}</span>
									<button
										type="button"
										role="switch"
										data-exec-quiet-toggle=""
										disabled={savingExecSettings || isRemoteDisconnected}
										aria-checked={quietEnabledDraft}
										aria-label={t("bots.executive.quietHours.enabled")}
										onClick={() => {
											execDraftDirtyRef.current = true;
											setQuietEnabledDraft(v => !v);
										}}
										className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
									>
										<SwitchTrack on={quietEnabledDraft} />
									</button>
								</div>
								{quietEnabledDraft && (
									<div className="grid grid-cols-2 gap-1.5">
										<label className="flex flex-col gap-0.5 text-(--omp-muted)">
											<span>{t("bots.executive.quietHours.startHour")}</span>
											<select
												data-exec-quiet-start=""
												value={quietStartDraft}
												onChange={event => {
													execDraftDirtyRef.current = true;
													setQuietStartDraft(Number(event.target.value));
												}}
												className="h-7 rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-1.5 text-omp-xxs text-(--omp-text)"
											>
												{Array.from({ length: 24 }, (_, hour) => (
													<option key={hour} value={hour}>
														{`${String(hour).padStart(2, "0")}:00`}
													</option>
												))}
											</select>
										</label>
										<label className="flex flex-col gap-0.5 text-(--omp-muted)">
											<span>{t("bots.executive.quietHours.endHour")}</span>
											<select
												data-exec-quiet-end=""
												value={quietEndDraft}
												onChange={event => {
													execDraftDirtyRef.current = true;
													setQuietEndDraft(Number(event.target.value));
												}}
												className="h-7 rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-1.5 text-omp-xxs text-(--omp-text)"
											>
												{Array.from({ length: 24 }, (_, hour) => (
													<option key={hour} value={hour}>
														{`${String(hour).padStart(2, "0")}:00`}
													</option>
												))}
											</select>
										</label>
										<label className="col-span-2 flex flex-col gap-0.5 text-(--omp-muted)">
											<span>{t("bots.executive.quietHours.timezone")}</span>
											<Input
												fieldSize="xs"
												data-exec-quiet-tz=""
												value={quietTzDraft}
												onChange={event => {
													execDraftDirtyRef.current = true;
													setQuietTzDraft(event.target.value);
												}}
												placeholder="UTC"
												className="min-h-7 font-mono"
											/>
										</label>
									</div>
								)}
							</div>

							<div className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2">
								<div className="flex items-start justify-between gap-2">
									<div className="min-w-0">
										<div className="font-medium text-(--omp-text)">{t("bots.executive.shadowAdvisor")}</div>
										<div className="leading-snug text-(--omp-muted)">
											{t("bots.executive.shadowAdvisorHint")}
										</div>
									</div>
									<button
										type="button"
										role="switch"
										data-exec-advisor-toggle=""
										disabled={savingExecSettings || isRemoteDisconnected}
										aria-checked={advisorEnabledDraft}
										aria-label={t("bots.executive.shadowAdvisor")}
										onClick={() => {
											execDraftDirtyRef.current = true;
											setAdvisorEnabledDraft(v => !v);
										}}
										className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
									>
										<SwitchTrack on={advisorEnabledDraft} />
									</button>
								</div>
								{advisorEnabledDraft && (
									<label className="flex items-center justify-between gap-2 text-(--omp-muted)">
										<span>{t("bots.executive.shadowAdvisorMaxRounds")}</span>
										<select
											data-exec-advisor-rounds=""
											value={advisorMaxRoundsDraft}
											onChange={event => {
												execDraftDirtyRef.current = true;
												setAdvisorMaxRoundsDraft(Number(event.target.value));
											}}
											className="h-7 rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-2 text-omp-xxs text-(--omp-text)"
										>
											<option value={1}>1</option>
											<option value={2}>2</option>
											<option value={3}>3</option>
										</select>
									</label>
								)}
							</div>

							<div className="flex items-center justify-between gap-2">
								<span className="font-medium text-(--omp-text)">{t("bots.executive.allowSpeculative")}</span>
								<button
									type="button"
									role="switch"
									data-exec-speculative-toggle=""
									disabled={savingExecSettings || isRemoteDisconnected}
									aria-checked={speculativeDraft}
									aria-label={t("bots.executive.allowSpeculative")}
									onClick={() => {
										execDraftDirtyRef.current = true;
										setSpeculativeDraft(v => !v);
									}}
									className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
								>
									<SwitchTrack on={speculativeDraft} />
								</button>
							</div>

							<div className="flex items-center justify-between gap-2 pt-0.5">
								{execSettingsSaved ? (
									<span
										data-exec-settings-saved=""
										className="inline-flex items-center gap-1 text-(--omp-success)"
									>
										<Check size={11} />
										{t("bots.executive.settingsSaved")}
									</span>
								) : (
									<span />
								)}
								<Button
									type="submit"
									size="sm"
									variant="primary"
									data-exec-settings-save=""
									disabled={savingExecSettings || isRemoteDisconnected}
								>
									{savingExecSettings ? <RefreshCw size={11} className="mr-1 animate-spin" /> : null}
									{t("common.save")}
								</Button>
							</div>
						</form>
					))}
			</section>

			{/* Interactive Open Loops Management (F-05) */}
			<section className="omp-bot-card p-3" data-autonomy-open-loops="">
				<div className="flex items-center justify-between gap-2">
					<button
						type="button"
						data-open-loops-toggle=""
						aria-expanded={openLoopsOpen}
						onClick={() => setSectionOverrides(prev => ({ ...prev, openLoops: !openLoopsOpen }))}
						className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-omp-xs font-semibold text-(--omp-text)"
					>
						{openLoopsOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<ListChecks size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.loops.title")}</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted) tabular-nums">
							{allManagedOpenLoops.length}
						</span>
					</button>
					{openLoopsOpen && (
						<Button
							type="button"
							size="sm"
							variant="secondary"
							data-open-loop-add-toggle=""
							disabled={isRemoteDisconnected}
							onClick={() => setNewLoopOpen(v => !v)}
						>
							<Plus size={11} className="mr-1" />
							{t("bots.loops.add")}
						</Button>
					)}
				</div>

				{openLoopsOpen && (
					<div className="mt-2.5 flex flex-col gap-2 border-t border-(--omp-border-muted) pt-2.5 text-omp-xxs">
						<div className="flex flex-wrap items-center gap-1">
							{OPEN_LOOP_STATUS_FILTERS.map(status => (
								<button
									key={status}
									type="button"
									data-open-loop-filter={status}
									aria-pressed={loopStatusFilter === status}
									onClick={() => setLoopStatusFilter(status)}
									className={cx(
										"rounded-md px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
										loopStatusFilter === status
											? "bg-(--omp-selected-bg) text-(--omp-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)",
									)}
								>
									{status === "all"
										? t("bots.loops.filterAll")
										: t(`bots.loops.status.${status}` as Parameters<typeof t>[0])}
								</button>
							))}
						</div>

						{newLoopOpen && (
							<form
								data-open-loop-create-form=""
								onSubmit={event => void handleCreateOpenLoop(event)}
								className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-lg p-2"
							>
								<Input
									fieldSize="xs"
									data-open-loop-topic-input=""
									value={newLoopTopic}
									onChange={event => setNewLoopTopic(event.target.value)}
									placeholder={t("bots.loops.topicPlaceholder")}
									className="min-h-7"
								/>
								<div className="grid grid-cols-2 gap-1.5">
									<select
										aria-label={t("bots.loops.title")}
										data-open-loop-kind-select=""
										value={newLoopKind}
										onChange={event => setNewLoopKind(event.target.value as BotOpenLoopKind)}
										className="h-7 rounded border border-(--omp-border) bg-(--omp-input-bg) px-1.5 text-omp-xxs text-(--omp-text)"
									>
										{OPEN_LOOP_KINDS.map(kind => (
											<option key={kind} value={kind}>
												{t(`bots.loops.kind.${kind}` as Parameters<typeof t>[0])}
											</option>
										))}
									</select>
									<Input
										fieldSize="xs"
										type="number"
										min={5}
										value={newLoopInterval}
										onChange={event => setNewLoopInterval(event.target.value)}
										placeholder={t("bots.loops.intervalLabel")}
										aria-label={t("bots.loops.intervalLabel")}
										className="min-h-7"
									/>
								</div>
								<Input
									fieldSize="xs"
									value={newLoopSummary}
									onChange={event => setNewLoopSummary(event.target.value)}
									placeholder={t("bots.loops.summaryPlaceholder")}
									className="min-h-7"
								/>
								<Input
									fieldSize="xs"
									value={newLoopWhy}
									onChange={event => setNewLoopWhy(event.target.value)}
									placeholder={t("bots.loops.whyPlaceholder")}
									className="min-h-7"
								/>
								<div className="flex justify-end gap-1.5">
									<Button
										type="button"
										size="sm"
										variant="ghost"
										disabled={creatingLoop}
										onClick={() => setNewLoopOpen(false)}
									>
										{t("common.cancel")}
									</Button>
									<Button
										type="submit"
										size="sm"
										variant="primary"
										data-open-loop-create-submit=""
										disabled={creatingLoop || !newLoopTopic.trim() || isRemoteDisconnected}
									>
										{t("bots.loops.add")}
									</Button>
								</div>
							</form>
						)}

						{filteredOpenLoops.length === 0 ? (
							<div className="py-2 text-center text-(--omp-muted)">{t("bots.loops.empty")}</div>
						) : (
							<div className="flex flex-col gap-1.5">
								{filteredOpenLoops.map(loop => {
									const isEditing = editingLoopId === loop.id;
									const isBusy = Boolean(busyLoopIds[loop.id]);
									const overdue =
										loop.status === "active" && loop.nextCheckAt !== null && loop.nextCheckAt <= liveNow;
									const kindKey = LOOP_KIND_KEYS[loop.kind];
									const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : loop.kind;
									return (
										<div
											key={loop.id}
											data-open-loop-id={loop.id}
											className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-lg px-2.5 py-2"
										>
											{isEditing ? (
												<form
													data-open-loop-edit-form={loop.id}
													onSubmit={event => {
														event.preventDefault();
														if (!editLoopTopic.trim()) return;
														const parsedInt = Number.parseInt(editLoopInterval, 10);
														void runLoopMutation(
															loop.id,
															{
																topic: editLoopTopic.trim(),
																kind: editLoopKind,
																summary: editLoopSummary.trim(),
																whyItMatters: editLoopWhy.trim(),
																...(Number.isFinite(parsedInt) && parsedInt >= 5
																	? { checkIntervalMin: parsedInt }
																	: {}),
															},
															() => setEditingLoopId(null),
														);
													}}
													className="flex flex-col gap-1.5"
												>
													<Input
														fieldSize="xs"
														data-open-loop-edit-topic={loop.id}
														value={editLoopTopic}
														onChange={event => setEditLoopTopic(event.target.value)}
														className="min-h-7"
													/>
													<div className="grid grid-cols-2 gap-1.5">
														<select
															value={editLoopKind}
															onChange={event => setEditLoopKind(event.target.value as BotOpenLoopKind)}
															className="h-7 rounded border border-(--omp-border) bg-(--omp-input-bg) px-1.5 text-omp-xxs text-(--omp-text)"
														>
															{OPEN_LOOP_KINDS.map(kind => (
																<option key={kind} value={kind}>
																	{t(`bots.loops.kind.${kind}` as Parameters<typeof t>[0])}
																</option>
															))}
														</select>
														<Input
															fieldSize="xs"
															type="number"
															min={5}
															value={editLoopInterval}
															onChange={event => setEditLoopInterval(event.target.value)}
															className="min-h-7"
														/>
													</div>
													<Input
														fieldSize="xs"
														value={editLoopSummary}
														onChange={event => setEditLoopSummary(event.target.value)}
														placeholder={t("bots.loops.summaryPlaceholder")}
														className="min-h-7"
													/>
													<Input
														fieldSize="xs"
														value={editLoopWhy}
														onChange={event => setEditLoopWhy(event.target.value)}
														placeholder={t("bots.loops.whyPlaceholder")}
														className="min-h-7"
													/>
													<div className="flex justify-end gap-1">
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={isBusy}
															onClick={() => setEditingLoopId(null)}
														>
															{t("common.cancel")}
														</Button>
														<Button
															type="submit"
															size="sm"
															variant="primary"
															disabled={isBusy || !editLoopTopic.trim()}
														>
															{t("common.save")}
														</Button>
													</div>
												</form>
											) : (
												<>
													<div className="flex items-start justify-between gap-2">
														<span className="min-w-0 flex-1 break-words font-medium text-(--omp-text)">
															{loop.topic}
														</span>
														<div className="flex shrink-0 items-center gap-1">
															<span
																className={cx(
																	"rounded-full px-1.5 py-0.5",
																	overdue
																		? "bg-(--omp-warning-dim) text-(--omp-warning)"
																		: "bg-(--omp-selected-bg) text-(--omp-dim)",
																)}
															>
																{kindLabel}
															</span>
															<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 text-(--omp-muted)">
																{t(`bots.loops.status.${loop.status}` as Parameters<typeof t>[0])}
															</span>
														</div>
													</div>
													{loop.summary && (
														<div className="break-words text-(--omp-text-secondary)">{loop.summary}</div>
													)}
													{loop.whyItMatters && (
														<div className="break-words text-(--omp-muted)">{loop.whyItMatters}</div>
													)}
													<div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
														<span className="text-(--omp-dim)">
															{loop.nextCheckAt !== null && loop.status === "active"
																? t("bots.loops.nextCheck", {
																		time: formatRelativeFuture(loop.nextCheckAt, liveNow),
																	})
																: ""}
														</span>
														<div className="flex flex-wrap items-center gap-1">
															<button
																type="button"
																data-open-loop-edit={loop.id}
																disabled={isBusy || isRemoteDisconnected}
																aria-label={t("bots.loops.edit")}
																title={t("bots.loops.edit")}
																onClick={() => {
																	setEditingLoopId(loop.id);
																	setEditLoopTopic(loop.topic);
																	setEditLoopKind(loop.kind);
																	setEditLoopSummary(loop.summary);
																	setEditLoopWhy(loop.whyItMatters);
																	setEditLoopInterval(String(loop.checkIntervalMin || 360));
																}}
																className="rounded p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-45"
															>
																<Pencil size={10} />
															</button>
															{loop.status === "active" ? (
																<>
																	<button
																		type="button"
																		data-open-loop-snooze={loop.id}
																		disabled={isBusy || isRemoteDisconnected}
																		onClick={() =>
																			void runLoopMutation(loop.id, {
																				status: "snoozed",
																				nextCheckAt: Date.now() + 24 * 60 * 60_000,
																			})
																		}
																		className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-45"
																	>
																		{t("bots.loops.action.snooze24h")}
																	</button>
																	<button
																		type="button"
																		data-open-loop-resolve={loop.id}
																		disabled={isBusy || isRemoteDisconnected}
																		onClick={() =>
																			void runLoopMutation(loop.id, { status: "resolved" })
																		}
																		className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-(--omp-success) hover:bg-(--omp-success-dim) disabled:opacity-45"
																	>
																		{t("bots.loops.action.resolve")}
																	</button>
																	<button
																		type="button"
																		data-open-loop-dismiss={loop.id}
																		disabled={isBusy || isRemoteDisconnected}
																		onClick={() =>
																			void runLoopMutation(loop.id, { status: "dismissed" })
																		}
																		className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-45"
																	>
																		{t("bots.loops.action.dismiss")}
																	</button>
																</>
															) : (
																<button
																	type="button"
																	data-open-loop-resume={loop.id}
																	disabled={isBusy || isRemoteDisconnected}
																	onClick={() =>
																		void runLoopMutation(loop.id, {
																			status: "active",
																			nextCheckAt: Date.now(),
																		})
																	}
																	className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-(--omp-accent) hover:bg-(--omp-accent-dim) disabled:opacity-45"
																>
																	{t("bots.loops.action.resume")}
																</button>
															)}
														</div>
													</div>
												</>
											)}
										</div>
									);
								})}
							</div>
						)}
					</div>
				)}
			</section>

			{/* Active Persistent Async Waits (M8) */}
			<section className="omp-bot-card p-3" data-autonomy-waits="">
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Hourglass size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.autonomy.waitsTitle")}</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted) tabular-nums">
							{activeWaits.length}
						</span>
					</div>
				</div>

				{activeWaits.length === 0 ? (
					<div className="mt-1.5 text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.waitsEmpty")}</div>
				) : (
					<div className="mt-2 flex flex-col gap-1.5">
						{activeWaits.map(wait => {
							const botLabel = botNameById.get(wait.botId) ?? wait.botId;
							const isBusy = Boolean(busyWaitIds[wait.id]);
							const noteOpen = Boolean(waitNoteOpenIds[wait.id]);
							const noteDraft = waitNoteDrafts[wait.id] ?? "";
							return (
								<div
									key={wait.id}
									data-agent-wait-id={wait.id}
									className="omp-bot-surface-subtle px-2.5 py-2 text-omp-xxs"
								>
									<div className="flex items-start justify-between gap-2">
										<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
											<span className="max-w-[110px] truncate rounded bg-(--omp-selected-bg) px-1.5 py-0.5 font-medium text-(--omp-text)">
												{botLabel}
											</span>
											<span
												className={cx(
													"rounded-full px-1.5 py-0.5 font-medium",
													waitSourceTone(wait.wakeSource),
												)}
											>
												{t(`bots.autonomy.waitSource.${wait.wakeSource}` as Parameters<typeof t>[0])}
											</span>
											{wait.wakeCount > 0 && (
												<span className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 font-mono text-(--omp-accent) tabular-nums">
													{t("bots.autonomy.waitWakeCount", { count: wait.wakeCount })}
												</span>
											)}
										</div>
										<button
											type="button"
											data-wait-note-toggle={wait.id}
											aria-expanded={noteOpen}
											aria-label={t("bots.autonomy.waitNoteToggle")}
											title={t("bots.autonomy.waitNoteToggle")}
											disabled={isBusy || isRemoteDisconnected}
											onClick={() => setWaitNoteOpenIds(prev => ({ ...prev, [wait.id]: !prev[wait.id] }))}
											className={cx(
												"shrink-0 rounded-md p-1 transition-colors disabled:opacity-45",
												noteOpen || noteDraft.trim()
													? "bg-(--omp-accent-dim) text-(--omp-accent)"
													: "text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)",
											)}
										>
											<MessageSquare size={10} />
										</button>
									</div>

									<div className="mt-1 break-words font-medium text-(--omp-text)">{wait.requestSummary}</div>
									{wait.note.trim() && (
										<div title={wait.note} className="mt-0.5 line-clamp-2 break-words text-(--omp-muted)">
											{wait.note}
										</div>
									)}

									{(wait.expiresAt !== null || wait.webhookTokenPreview) && (
										<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-(--omp-dim)">
											{wait.expiresAt !== null && (
												<span
													title={formatBotExactDateTime(wait.expiresAt)}
													className="inline-flex items-center gap-0.5 font-mono tabular-nums"
												>
													<Clock3 size={10} className="shrink-0" />
													{t("bots.autonomy.waitExpiresIn", {
														time: formatRelativeFuture(wait.expiresAt, liveNow),
													})}
												</span>
											)}
											{wait.webhookTokenPreview && (
												<span className="truncate font-mono">{wait.webhookTokenPreview}</span>
											)}
										</div>
									)}

									{noteOpen && (
										<div className="mt-1.5">
											<Input
												fieldSize="xs"
												data-wait-note-input={wait.id}
												disabled={isBusy || isRemoteDisconnected}
												value={noteDraft}
												onChange={event =>
													setWaitNoteDrafts(prev => ({ ...prev, [wait.id]: event.target.value }))
												}
												placeholder={t("bots.autonomy.waitNotePlaceholder")}
												aria-label={t("bots.autonomy.waitNotePlaceholder")}
												className="min-h-7"
											/>
										</div>
									)}

									<div className="mt-1.5 flex flex-wrap items-center justify-end gap-1">
										<button
											type="button"
											data-wake-agent-wait={wait.id}
											disabled={isBusy || isRemoteDisconnected}
											onClick={() => handleWakeWait(wait.id)}
											className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--omp-accent)/40 bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
										>
											<Zap size={10} className="shrink-0" />
											<span>{t("bots.autonomy.waitWakeNow")}</span>
										</button>
										<button
											type="button"
											data-extend-agent-wait={wait.id}
											disabled={isBusy || isRemoteDisconnected}
											title={t("bots.autonomy.waitExtend24hTitle")}
											onClick={() => handleExtendWait(wait.id, 24)}
											className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-45"
										>
											<Clock3 size={10} className="shrink-0" />
											<span>{t("bots.autonomy.waitExtend24h")}</span>
										</button>
										<button
											type="button"
											data-close-agent-wait={wait.id}
											disabled={isBusy || isRemoteDisconnected}
											aria-label={t("bots.autonomy.waitClose")}
											title={t("bots.autonomy.waitClose")}
											onClick={() => handleCloseWait(wait.id)}
											className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:border-(--omp-error)/40 hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
										>
											<X size={10} className="shrink-0" />
											<span>{t("bots.autonomy.waitClose")}</span>
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</section>

			{/* 1. Four Subconscious Tracks */}
			<section className="omp-bot-card p-3">
				<div className="mb-2 flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Activity size={13} className="text-(--omp-accent)" />
						<span>{t("bots.autonomy.tracksTitle")}</span>
					</div>
					<span
						title={formatBotExactDateTime(snapshot.collectedAt)}
						className="text-omp-xxs tabular-nums text-(--omp-dim)"
					>
						{formatBotMessageTimestamp(snapshot.collectedAt, liveNow, timeLabels)}
					</span>
				</div>
				<div className="flex flex-col gap-1.5">
					{snapshot.tracks.map(track => {
						const badge = trackBadge(track);
						const last = track.lastRun;
						const lastSteps = track.lastRunSteps ?? [];
						const canExpand = Boolean(last?.error || lastSteps.length > 0);
						const expanded = Boolean(expandedTracks[track.track]);
						const usage = last
							? formatCostAndTokens(getTrackRunTotalTokens(last, runById.get(last.id)), last.costUsd)
							: null;
						const isTriggering = triggeringTrack === track.track;
						const isToggling = togglingTrack === track.track;
						const wasJustTriggered = justTriggeredTrack === track.track;
						const canJump = Boolean(last && hasChatMessageForRun(track.botId, null, last.id));
						return (
							<div
								key={track.track}
								data-autonomy-track={track.track}
								className="omp-bot-surface-subtle overflow-hidden text-omp-xs"
							>
								<div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
									<button
										type="button"
										disabled={!canExpand}
										aria-expanded={canExpand ? expanded : undefined}
										onClick={() => {
											if (!canExpand) return;
											setExpandedTracks(prev => ({ ...prev, [track.track]: !prev[track.track] }));
										}}
										className={cx(
											"flex min-w-0 flex-1 items-start gap-1 text-left",
											canExpand ? "cursor-pointer" : "cursor-default",
										)}
									>
										{canExpand &&
											(expanded ? (
												<ChevronDown size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
											) : (
												<ChevronRight size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
											))}
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="font-medium text-(--omp-text)">
													{t(`bots.autonomy.track.${track.track}` as Parameters<typeof t>[0])}
												</span>
												{track.botName && (
													<span className="truncate text-omp-xxs text-(--omp-dim)">· {track.botName}</span>
												)}
												<span
													className={cx("rounded-full px-1.5 py-0.5 text-omp-xxs font-medium", badge.tone)}
												>
													{t(badge.key)}
												</span>
												{wasJustTriggered && !track.running && (
													<span className="inline-flex items-center gap-0.5 rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
														<Check size={9} />
														{t("bots.autonomy.triggered")}
													</span>
												)}
												{track.consecutiveFailures > 0 && (
													<span className="rounded-full bg-(--omp-error-dim) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-error) tabular-nums">
														{t("bots.autonomy.failuresCount", { count: track.consecutiveFailures })}
													</span>
												)}
											</div>
											<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
												{last ? (
													<>
														<span title={formatBotExactDateTime(last.startedAt ?? last.createdAt)}>
															{t("bots.autonomy.lastRun", {
																time: formatBotMessageTimestamp(
																	last.startedAt ?? last.createdAt,
																	liveNow,
																	timeLabels,
																),
															})}
														</span>
														<span
															className={cx(
																"font-medium",
																last.state === "failed"
																	? "text-(--omp-error)"
																	: last.state === "succeeded"
																		? "text-(--omp-success)"
																		: "text-(--omp-accent)",
															)}
														>
															{t(`bots.runState.${last.state}` as Parameters<typeof t>[0])}
														</span>
														{last.durationMs !== null && (
															<span className="font-mono tabular-nums text-(--omp-muted)">
																{formatDurationMs(last.durationMs)}
															</span>
														)}
														{lastSteps.length > 0 && (
															<span className="tabular-nums text-(--omp-text-secondary)">
																{t("bots.activity.stepsCount", { count: lastSteps.length })}
															</span>
														)}
														{usage && (
															<span className="font-mono tabular-nums text-(--omp-muted)">{usage}</span>
														)}
														{last.model && <span className="truncate font-mono">{last.model}</span>}
													</>
												) : (
													<span>{t("bots.autonomy.neverRun")}</span>
												)}
												{track.nextRunAt !== null && track.enabled && !track.circuitBroken && (
													<span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-(--omp-muted)">
														<Clock3 size={10} />
														{track.nextRunAt <= liveNow
															? t("bots.autonomy.dueSoon")
															: t("bots.autonomy.nextIn", {
																	time: formatRelativeFuture(track.nextRunAt, liveNow),
																})}
													</span>
												)}
											</div>
											{last?.error && !expanded && (
												<div className="mt-1 line-clamp-2 rounded bg-(--omp-error-dim) px-1.5 py-1 text-omp-xxs text-(--omp-error)">
													{last.error}
												</div>
											)}
										</div>
									</button>
									<div className="flex shrink-0 items-center gap-1">
										{track.routineId && track.circuitBroken ? (
											<button
												type="button"
												data-autonomy-track-reset={track.track}
												disabled={isToggling || isRemoteDisconnected}
												title={t("bots.autonomy.resetAndResume")}
												aria-label={`${t("bots.autonomy.resetAndResume")}: ${track.track}`}
												onClick={() => void handleToggleOrResetTrack(track, true)}
												className="inline-flex items-center gap-1 rounded-md border border-(--omp-error)/40 bg-(--omp-error-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-error) hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
											>
												<RotateCcw size={10} className={cx(isToggling && "animate-spin")} />
												<span>{t("bots.autonomy.resetAndResume")}</span>
											</button>
										) : track.routineId ? (
											<button
												type="button"
												data-autonomy-track-toggle={track.track}
												disabled={isToggling || isRemoteDisconnected}
												title={
													track.enabled ? t("bots.autonomy.pauseTrack") : t("bots.autonomy.resumeTrack")
												}
												aria-label={`${track.enabled ? t("bots.autonomy.pauseTrack") : t("bots.autonomy.resumeTrack")}: ${track.track}`}
												onClick={() => void handleToggleOrResetTrack(track, !track.enabled)}
												className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
											>
												{track.enabled ? <Pause size={11} /> : <RotateCcw size={11} />}
											</button>
										) : null}
										<button
											type="button"
											disabled={!track.botId || track.running || isTriggering || isRemoteDisconnected}
											title={t("bots.autonomy.runTrackNow")}
											aria-label={`${t("bots.autonomy.runTrackNow")}: ${track.track}`}
											onClick={() => void handleTriggerTrack(track)}
											className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-40"
										>
											{isTriggering || track.running ? (
												<RefreshCw size={11} className="animate-spin" />
											) : (
												<Play size={11} />
											)}
										</button>
										{canJump && last && track.botId && (
											<button
												type="button"
												title={t("bots.jumpToChat")}
												aria-label={t("bots.jumpToChat")}
												onClick={() => jumpToRun(track.botId, null, last.id)}
												className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent)"
											>
												<ArrowUpRight size={11} />
											</button>
										)}
									</div>
								</div>
								{canExpand && expanded && (
									<div className="flex flex-col gap-1.5 border-t border-(--omp-border-muted) px-2.5 py-2">
										{last?.error && (
											<div className="rounded-md bg-(--omp-error-dim) px-2 py-1.5 font-mono text-omp-xxs whitespace-pre-wrap break-words text-(--omp-error)">
												{last.error}
											</div>
										)}
										{lastSteps.length > 0 && <ToolRunGroup steps={lastSteps} embedded />}
									</div>
								)}
							</div>
						);
					})}
				</div>
			</section>

			{/* 2. Autonomous Calls & Invocations Timeline */}
			<section className="omp-bot-card p-3">
				<div className="mb-2 flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Sparkles size={13} className="text-(--omp-accent)" />
						<span>{t("bots.autonomy.callsTitle")}</span>
						<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted) tabular-nums">
							{filteredCalls.length}
						</span>
					</div>
				</div>

				<div className="mb-2 flex flex-wrap items-center gap-1">
					{CALL_CATEGORIES.map(cat => {
						const count = cat === "all" ? snapshot.recentCalls.length : (categoryCounts[cat] ?? 0);
						if (cat !== "all" && count === 0) return null;
						return (
							<button
								key={cat}
								type="button"
								aria-pressed={categoryFilter === cat}
								onClick={() => {
									setCategoryFilter(cat);
									setShowAllCalls(false);
								}}
								className={cx(
									"rounded-md px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
									categoryFilter === cat
										? "bg-(--omp-selected-bg) text-(--omp-text)"
										: "text-(--omp-muted) hover:text-(--omp-text)",
								)}
							>
								{t(`bots.autonomy.cat.${cat}` as Parameters<typeof t>[0])}
								{count > 0 && <span className="ml-1 font-mono tabular-nums opacity-70">{count}</span>}
							</button>
						);
					})}
				</div>

				{visibleCalls.length === 0 ? (
					<div className="py-3 text-center text-omp-xs text-(--omp-muted)">{t("bots.autonomy.noCalls")}</div>
				) : (
					<div className="flex flex-col gap-1.5">
						{visibleCalls.map((call: BotAutonomyCallItem) => {
							const expanded = Boolean(expandedCalls[call.id]);
							const hasDetail = Boolean(call.detail);
							const usage = formatCostAndTokens(call.tokens, call.costUsd);
							const display = formatCallDisplayName(call);
							const canJump = hasChatMessageForRun(call.botId, call.groupId, call.runId);
							return (
								<div key={call.id} className="omp-bot-surface-subtle overflow-hidden text-omp-xs">
									<div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
										<button
											type="button"
											disabled={!hasDetail}
											aria-expanded={hasDetail ? expanded : undefined}
											onClick={() => {
												if (!hasDetail) return;
												setExpandedCalls(prev => ({ ...prev, [call.id]: !prev[call.id] }));
											}}
											className={cx(
												"flex min-w-0 flex-1 items-start gap-1 text-left",
												hasDetail ? "cursor-pointer" : "cursor-default",
											)}
										>
											{hasDetail ? (
												expanded ? (
													<ChevronDown size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
												) : (
													<ChevronRight size={12} className="mt-0.5 shrink-0 text-(--omp-muted)" />
												)
											) : null}
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span
														className={cx(
															"rounded px-1.5 py-0.5 text-omp-xxs font-medium",
															categoryTone(call.category),
														)}
													>
														{t(`bots.autonomy.cat.${call.category}` as Parameters<typeof t>[0])}
													</span>
													<span className="truncate text-omp-xxs font-semibold text-(--omp-text)">
														{display.label}
													</span>
													{display.raw && (
														<span className="truncate font-mono text-omp-xxs text-(--omp-dim)">
															{display.raw}
														</span>
													)}
													{call.botName && (
														<span className="truncate text-omp-xxs text-(--omp-dim)">
															· {call.botName}
														</span>
													)}
												</div>
												{call.summary && (
													<div className="mt-0.5 line-clamp-2 break-words text-omp-xxs text-(--omp-text-secondary)">
														{call.summary}
													</div>
												)}
												<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
													<span title={formatBotExactDateTime(call.startedAt)} className="tabular-nums">
														{formatBotMessageTimestamp(call.startedAt, liveNow, timeLabels)}
													</span>
													{call.durationMs !== null && (
														<span className="font-mono tabular-nums text-(--omp-muted)">
															{formatDurationMs(call.durationMs)}
														</span>
													)}
													{usage && (
														<span className="font-mono tabular-nums text-(--omp-muted)">{usage}</span>
													)}
												</div>
											</div>
										</button>
										<div className="flex shrink-0 items-center gap-1">
											<span
												className={cx(
													"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
													callStatusTone(call.status),
												)}
											>
												{t(`bots.autonomy.callStatus.${call.status}` as Parameters<typeof t>[0])}
											</span>
											{canJump && (
												<button
													type="button"
													title={t("bots.jumpToChat")}
													aria-label={t("bots.jumpToChat")}
													onClick={() => jumpToRun(call.botId, call.groupId, call.runId)}
													className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent)"
												>
													<ArrowUpRight size={11} />
												</button>
											)}
										</div>
									</div>
									{hasDetail && expanded && (
										<div className="border-t border-(--omp-border-muted) px-2.5 py-1.5 font-mono text-omp-xxs whitespace-pre-wrap break-words text-(--omp-muted)">
											{call.detail}
										</div>
									)}
								</div>
							);
						})}

						{filteredCalls.length > INITIAL_CALLS_LIMIT && (
							<button
								type="button"
								onClick={() => setShowAllCalls(prev => !prev)}
								className="mt-0.5 w-full rounded-lg border border-(--omp-border-muted) py-1 text-center text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								{showAllCalls
									? t("bots.autonomy.showLessCalls")
									: t("bots.autonomy.showMoreCalls", {
											count: Math.min(filteredCalls.length, 60) - INITIAL_CALLS_LIMIT,
										})}
							</button>
						)}
					</div>
				)}
			</section>

			{/* 3. Collapsible Self-Evolution: Extensions/MCPs + Evolution Ledger + BrainFS Commits */}
			<section className="omp-bot-card p-3">
				<button
					type="button"
					aria-expanded={evolutionOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, evolution: !evolutionOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{evolutionOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<Puzzle size={13} className="shrink-0 text-(--omp-warning)" />
						<span className="truncate">{t("bots.autonomy.evolutionTitle")}</span>
					</div>
					<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
						{snapshot.extensions.length} · {snapshot.evolutions.length}
						{brainCommits.length > 0 ? ` · ${brainCommits.length}` : ""}
					</span>
				</button>

				{evolutionOpen && (
					<div className="mt-2.5 flex flex-col gap-2.5">
						{/* Self-Extend forged extensions & MCPs */}
						<div>
							<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
								<span>{t("bots.autonomy.extensionsSubtitle")}</span>
								<span className="font-mono tabular-nums">{snapshot.extensions.length}</span>
							</div>
							{snapshot.extensions.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noExtensions")}</div>
							) : (
								<div className="flex flex-col gap-1">
									{snapshot.extensions.map((ext: BotManagedExtensionInfo) => {
										const extKey = `${ext.kind}:${ext.slug}`;
										const extBusy = Boolean(busyExtKeys[extKey]);
										return (
											<div
												key={extKey}
												data-autonomy-extension={ext.slug}
												className="omp-bot-surface-subtle px-2.5 py-1.5 text-omp-xxs"
											>
												<div className="flex items-center justify-between gap-2">
													<div className="flex min-w-0 items-center gap-1.5">
														<span className="rounded bg-(--omp-selected-bg) px-1 py-0.5 font-mono uppercase text-(--omp-dim)">
															{ext.kind}
														</span>
														<span className="truncate font-mono font-semibold text-(--omp-text)">
															{ext.slug}
														</span>
													</div>
													<span
														className={cx(
															"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
															ext.quarantined
																? "bg-(--omp-error-dim) text-(--omp-error)"
																: ext.enabled
																	? "bg-(--omp-success-dim) text-(--omp-success)"
																	: "bg-(--omp-selected-bg) text-(--omp-muted)",
														)}
													>
														{ext.quarantined
															? t("bots.autonomy.extQuarantined")
															: ext.enabled
																? t("bots.autonomy.extEnabled")
																: t("bots.autonomy.extDisabled")}
													</span>
												</div>
												{ext.description && (
													<div className="mt-0.5 truncate text-(--omp-muted)">{ext.description}</div>
												)}
												{ext.quarantined && ext.quarantineReason && (
													<div className="mt-1 flex items-start gap-1 rounded bg-(--omp-error-dim) px-1.5 py-1 text-(--omp-error)">
														<ShieldAlert size={11} className="mt-0.5 shrink-0" />
														<span className="break-words">{ext.quarantineReason}</span>
													</div>
												)}
												<div className="mt-1.5 flex flex-wrap items-center justify-end gap-1">
													<button
														type="button"
														data-ext-toggle={ext.slug}
														disabled={extBusy || isRemoteDisconnected}
														onClick={() =>
															void handleExtensionAction(ext, ext.enabled ? "disable" : "enable")
														}
														className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-medium text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-45"
													>
														<Power size={10} />
														<span>
															{ext.enabled
																? t("bots.autonomy.extDisable")
																: t("bots.autonomy.extEnable")}
														</span>
													</button>
													<button
														type="button"
														data-ext-rollback={ext.slug}
														disabled={extBusy || isRemoteDisconnected}
														onClick={() => setConfirmExtAction({ ext, action: "rollback" })}
														className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-medium text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-45"
													>
														<RotateCcw size={10} />
														<span>{t("bots.autonomy.extRollback")}</span>
													</button>
													<button
														type="button"
														data-ext-remove={ext.slug}
														disabled={extBusy || isRemoteDisconnected}
														onClick={() => setConfirmExtAction({ ext, action: "remove" })}
														className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-medium text-(--omp-muted) hover:border-(--omp-error)/40 hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
													>
														<Trash2 size={10} />
														<span>{t("bots.autonomy.extRemove")}</span>
													</button>
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{/* Evolution Ledger */}
						<div>
							<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
								<span>{t("bots.autonomy.ledgerSubtitle")}</span>
								<span className="font-mono tabular-nums">{snapshot.evolutions.length}</span>
							</div>
							{snapshot.evolutions.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noEvolutions")}</div>
							) : (
								<div className="flex flex-col gap-1">
									{snapshot.evolutions.slice(0, 15).map(entry => {
										const kindKey = EVO_KIND_KEYS[entry.kind];
										const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : entry.kind;
										return (
											<div key={entry.id} className="omp-bot-surface-subtle px-2.5 py-1.5 text-omp-xxs">
												<div className="flex items-center justify-between gap-2">
													<div className="flex min-w-0 items-center gap-1.5">
														<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-(--omp-dim)">
															{kindLabel}
														</span>
														<span className="truncate font-medium text-(--omp-text)">{entry.target}</span>
													</div>
													<span
														className={cx(
															"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
															evolutionStatusTone(entry.status),
														)}
													>
														{t(`bots.autonomy.evoStatus.${entry.status}` as Parameters<typeof t>[0])}
													</span>
												</div>
												{entry.hypothesis && (
													<div className="mt-0.5 break-words text-(--omp-text-secondary)">
														{entry.hypothesis}
													</div>
												)}
												{entry.outcomeNote && (
													<div className="mt-0.5 break-words text-(--omp-muted)">
														→ {entry.outcomeNote}
													</div>
												)}
												<div className="mt-0.5 flex items-center gap-2 text-(--omp-dim)">
													<span title={formatBotExactDateTime(entry.createdAt)}>
														{formatBotMessageTimestamp(entry.createdAt, liveNow, timeLabels)}
													</span>
													{entry.commitSha && (
														<span className="font-mono">{entry.commitSha.slice(0, 8)}</span>
													)}
												</div>
											</div>
										);
									})}
								</div>
							)}
						</div>

						{/* BrainFS self-edit commits */}
						{brainCommits.length > 0 && (
							<div>
								<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
									<span className="flex items-center gap-1">
										<GitCommitHorizontal size={11} />
										{t("bots.autonomy.brainCommitsSubtitle")}
									</span>
									<span className="font-mono tabular-nums">{brainCommits.length}</span>
								</div>
								<div className="flex flex-col gap-1">
									{brainCommits.slice(0, 6).map(commit => (
										<div key={commit.sha} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
											<div className="flex items-center justify-between gap-2">
												<span className="truncate font-medium text-(--omp-text)">{commit.message}</span>
												<span className="shrink-0 font-mono text-(--omp-dim)">{commit.shortSha}</span>
											</div>
											{commit.files && commit.files.length > 0 && (
												<div className="mt-0.5 truncate font-mono text-(--omp-muted)">
													{commit.files.slice(0, 3).join(", ")}
													{commit.files.length > 3 ? ` +${commit.files.length - 3}` : ""}
												</div>
											)}
										</div>
									))}
								</div>
							</div>
						)}
					</div>
				)}
			</section>

			{/* 4. Collapsible BotLab Managed Services & Forged Scripts */}
			<section className="omp-bot-card p-3">
				<button
					type="button"
					aria-expanded={botLabOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, botLab: !botLabOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{botLabOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<FlaskConical size={13} className="shrink-0 text-(--omp-success)" />
						<span className="truncate">{t("bots.autonomy.botLabTitle")}</span>
					</div>
					<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
						{t("bots.autonomy.botLabSummary", {
							services: snapshot.labServices.length,
							scripts: snapshot.labScripts.length,
						})}
					</span>
				</button>

				{botLabOpen && (
					<div className="mt-2.5">
						{snapshot.labServices.length === 0 ? (
							<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noServices")}</div>
						) : (
							<div className="flex flex-col gap-1.5">
								{snapshot.labServices.map(svc => {
									const key = `${svc.botId ?? "host"}:${svc.name}`;
									const logsOpen = Boolean(expandedServiceLogs[key]);
									const hasLogs = svc.recentLogs.length > 0;
									const svcBusy = Boolean(busyServiceKeys[key]);
									return (
										<div
											key={key}
											data-autonomy-lab-service={svc.name}
											className="omp-bot-surface-subtle overflow-hidden text-omp-xxs"
										>
											<div className="flex items-start justify-between gap-2 px-2.5 py-2">
												<div className="min-w-0 flex-1">
													<div className="flex flex-wrap items-center gap-1.5">
														<span
															className={cx(
																"inline-block h-1.5 w-1.5 rounded-full",
																svc.running ? "bg-(--omp-success)" : "bg-(--omp-dim)",
															)}
														/>
														<span className="font-mono font-semibold text-(--omp-text)">{svc.name}</span>
														{svc.pid !== null && (
															<span className="font-mono text-(--omp-dim) tabular-nums">
																PID {svc.pid}
															</span>
														)}
														{svc.restartCount > 0 && (
															<span className="rounded bg-(--omp-warning-dim) px-1 py-0.5 font-mono text-(--omp-warning) tabular-nums">
																↻ {svc.restartCount}
															</span>
														)}
													</div>
													<div className="mt-0.5 truncate font-mono text-(--omp-muted)">
														{svc.scriptPath}
													</div>
													{svc.lastError && (
														<div className="mt-1 rounded bg-(--omp-error-dim) px-1.5 py-0.5 text-(--omp-error)">
															{svc.lastError}
														</div>
													)}
												</div>
												<div className="flex shrink-0 items-center gap-1">
													<span
														className={cx(
															"rounded-full px-1.5 py-0.5 font-medium",
															svc.running
																? "bg-(--omp-success-dim) text-(--omp-success)"
																: "bg-(--omp-selected-bg) text-(--omp-muted)",
														)}
													>
														{svc.running ? t("bots.autonomy.svcRunning") : t("bots.autonomy.svcStopped")}
													</span>
													{hasLogs && (
														<button
															type="button"
															aria-expanded={logsOpen}
															title={t("bots.autonomy.serviceLogs")}
															onClick={() =>
																setExpandedServiceLogs(prev => ({ ...prev, [key]: !prev[key] }))
															}
															className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
														>
															<Terminal size={11} />
														</button>
													)}
												</div>
											</div>
											<div className="flex flex-wrap items-center justify-end gap-1 border-t border-(--omp-border-muted)/60 px-2.5 py-1.5">
												<button
													type="button"
													data-lab-service-stop={svc.name}
													disabled={!svc.running || svcBusy || isRemoteDisconnected}
													onClick={() => void handleLabServiceAction(svc.name, svc.botId, "stop")}
													className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-medium text-(--omp-muted) hover:border-(--omp-error)/40 hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
												>
													<Square size={9} />
													<span>{t("bots.autonomy.svcStop")}</span>
												</button>
												<button
													type="button"
													data-lab-service-restart={svc.name}
													disabled={svcBusy || isRemoteDisconnected}
													onClick={() => void handleLabServiceAction(svc.name, svc.botId, "restart")}
													className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-medium text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-45"
												>
													<RotateCcw size={9} className={cx(svcBusy && "animate-spin")} />
													<span>{t("bots.autonomy.svcRestart")}</span>
												</button>
												<button
													type="button"
													data-lab-service-logs={svc.name}
													disabled={isRemoteDisconnected}
													onClick={() => handleOpenFullLogs(svc.name, svc.botId)}
													className="inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim) disabled:cursor-not-allowed disabled:opacity-45"
												>
													<Terminal size={9} />
													<span>{t("bots.autonomy.svcFullLogs")}</span>
												</button>
											</div>
											{hasLogs && logsOpen && (
												<pre
													className="max-h-36 overflow-auto border-t border-(--omp-border-muted) bg-(--omp-bg-primary)/40 px-2.5 py-1.5 font-mono text-omp-xxs leading-relaxed whitespace-pre-wrap break-all text-(--omp-text-secondary)" // surface-ok: recessed service log terminal pane
												>
													{svc.recentLogs.join("\n")}
												</pre>
											)}
										</div>
									);
								})}
							</div>
						)}

						{snapshot.labScripts.length > 0 && (
							<div className="mt-2 border-t border-(--omp-border-muted) pt-2">
								<button
									type="button"
									aria-expanded={showScripts}
									onClick={() => setShowScripts(prev => !prev)}
									className="flex w-full items-center justify-between text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
								>
									<span className="flex items-center gap-1">
										{showScripts ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
										{t("bots.autonomy.scriptsToggle", { count: snapshot.labScripts.length })}
									</span>
								</button>
								{showScripts && (
									<div className="mt-1.5 flex flex-col gap-1">
										{snapshot.labScripts.map(script => (
											<div
												key={script.relPath}
												className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs"
											>
												<div className="min-w-0 flex-1">
													<div className="truncate font-mono text-(--omp-text)">{script.relPath}</div>
													{script.description && (
														<div className="truncate text-(--omp-muted)">{script.description}</div>
													)}
												</div>
												<span className="shrink-0 font-mono text-(--omp-dim) tabular-nums">
													{formatBytes(script.size)}
												</span>
											</div>
										))}
									</div>
								)}
							</div>
						)}
					</div>
				)}
			</section>

			{/* 5. Collapsible Perception (ActivityHub) & Companion Mesh */}
			<section className="omp-bot-card p-3">
				<button
					type="button"
					aria-expanded={perceptionOpen}
					onClick={() => setSectionOverrides(prev => ({ ...prev, perception: !perceptionOpen }))}
					className="flex w-full items-center justify-between gap-2 text-left"
				>
					<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						{perceptionOpen ? (
							<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
						) : (
							<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
						)}
						<Eye size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{t("bots.autonomy.perceptionTitle")}</span>
					</div>
					<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
						{onlineSourcesCount}/{snapshot.activityHealth.length} ·{" "}
						{snapshot.companionNodes.filter(n => n.online).length}/{snapshot.companionNodes.length}
					</span>
				</button>

				{perceptionOpen && (
					<div className="mt-2.5">
						{snapshot.activityHealth.length === 0 ? (
							<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noSources")}</div>
						) : (
							<div className="grid grid-cols-2 gap-1 text-omp-xxs">
								{snapshot.activityHealth.map(src => (
									<div
										key={src.source}
										title={src.error ?? src.permissionHint ?? (src.available ? "OK" : "Unavailable")}
										className="omp-bot-surface-subtle flex items-center justify-between gap-1.5 px-2 py-1"
									>
										<div className="flex min-w-0 items-center gap-1.5">
											<span
												className={cx(
													"inline-block h-1.5 w-1.5 shrink-0 rounded-full",
													sourceHealthDot(src),
												)}
											/>
											<span className="truncate font-mono text-(--omp-text-secondary)">{src.source}</span>
										</div>
										{typeof src.itemCount === "number" ? (
											<span className="shrink-0 font-mono text-(--omp-dim) tabular-nums">
												{src.itemCount}
											</span>
										) : src.error ? (
											<span className="shrink-0 text-(--omp-error)">!</span>
										) : null}
									</div>
								))}
							</div>
						)}

						{/* Companion Mesh */}
						<div className="mt-2.5 border-t border-(--omp-border-muted) pt-2">
							<div className="mb-1 flex items-center justify-between text-omp-xxs font-medium text-(--omp-muted)">
								<span className="flex items-center gap-1">
									<Network size={11} />
									{t("bots.autonomy.meshTitle")}
								</span>
								<span className="font-mono tabular-nums">
									{snapshot.companionNodes.filter(n => n.online).length}/{snapshot.companionNodes.length}
								</span>
							</div>
							{snapshot.companionLocalStatus &&
								(snapshot.companionLocalStatus.peers && snapshot.companionLocalStatus.peers.length > 1 ? (
									<div className="mb-1 flex flex-col gap-1" data-autonomy-companion-peers="">
										{snapshot.companionLocalStatus.peers.map(peer => (
											<div
												key={peer.remoteUrl}
												data-autonomy-companion-peer={peer.remoteUrl}
												className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs"
											>
												<span title={peer.remoteUrl} className="truncate text-(--omp-text-secondary)">
													{t("bots.autonomy.localBridge")} ·{" "}
													{resolveRemoteUrlDisplayName(peer.remoteUrl, savedRemoteHosts, peer.remoteUrl)}
												</span>
												<span
													className={cx(
														"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
														peer.connected
															? "bg-(--omp-success-dim) text-(--omp-success)"
															: "bg-(--omp-selected-bg) text-(--omp-muted)",
													)}
												>
													{peer.connected ? t("bots.autonomy.online") : t("bots.autonomy.offline")}
												</span>
											</div>
										))}
									</div>
								) : (
									<div className="omp-bot-surface-subtle mb-1 flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs">
										<span
											title={snapshot.companionLocalStatus.remoteUrl ?? undefined}
											className="truncate text-(--omp-text-secondary)"
										>
											{t("bots.autonomy.localBridge")}
											{snapshot.companionLocalStatus.remoteUrl
												? ` · ${resolveRemoteUrlDisplayName(snapshot.companionLocalStatus.remoteUrl, savedRemoteHosts, snapshot.companionLocalStatus.remoteUrl)}`
												: ""}
										</span>
										<span
											className={cx(
												"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
												snapshot.companionLocalStatus.connected
													? "bg-(--omp-success-dim) text-(--omp-success)"
													: "bg-(--omp-selected-bg) text-(--omp-muted)",
											)}
										>
											{snapshot.companionLocalStatus.connected
												? t("bots.autonomy.online")
												: t("bots.autonomy.offline")}
										</span>
									</div>
								))}
							{snapshot.companionNodes.length === 0 ? (
								<div className="text-omp-xxs text-(--omp-dim)">{t("bots.autonomy.noNodes")}</div>
							) : (
								<div className="flex flex-col gap-1">
									{snapshot.companionNodes.map(node => (
										<div
											key={node.deviceId}
											className="omp-bot-surface-subtle flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs"
										>
											<div className="min-w-0 flex-1">
												<span className="font-medium text-(--omp-text)">{node.hostname}</span>
												<span className="ml-1.5 font-mono text-(--omp-dim)">{node.platform}</span>
											</div>
											<span
												className={cx(
													"shrink-0 rounded-full px-1.5 py-0.5 font-medium",
													node.online
														? "bg-(--omp-success-dim) text-(--omp-success)"
														: "bg-(--omp-selected-bg) text-(--omp-muted)",
												)}
											>
												{node.online ? t("bots.autonomy.online") : t("bots.autonomy.offline")}
											</span>
										</div>
									))}
								</div>
							)}
						</div>
					</div>
				)}
			</section>

			{/* 6. Collapsible Subconscious Queue (Pending Confirmations, Open Loops & Inner Thoughts) */}
			{hasSubconsciousItems && (
				<section ref={subconsciousSectionRef} className="omp-bot-card p-3">
					<button
						type="button"
						aria-expanded={subconsciousOpen}
						onClick={() => setSectionOverrides(prev => ({ ...prev, subconscious: !subconsciousOpen }))}
						className="flex w-full items-center justify-between gap-2 text-left"
					>
						<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
							{subconsciousOpen ? (
								<ChevronDown size={12} className="shrink-0 text-(--omp-muted)" />
							) : (
								<ChevronRight size={12} className="shrink-0 text-(--omp-muted)" />
							)}
							<Brain size={13} className="shrink-0 text-(--omp-accent)" />
							<span className="truncate">
								{t("bots.autonomy.subconsciousToggle", {
									loops: snapshot.subconscious.activeLoopsCount,
									thoughts: snapshot.subconscious.pendingThoughtsCount,
								})}
							</span>
						</div>
						{pendingTotal > 0 && (
							<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 font-mono text-omp-xxs font-medium text-(--omp-warning) tabular-nums">
								{pendingTotal}
							</span>
						)}
					</button>

					{subconsciousOpen && (
						<div className="mt-2.5 flex flex-col gap-1.5">
							{pendingDeferred.map(item => (
								<div key={item.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
									<div className="flex items-center justify-between gap-2">
										<span className="truncate font-medium text-(--omp-text)">{item.title}</span>
										<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-(--omp-warning)">
											{t("bots.autonomy.pendingDeferredTag")}
										</span>
									</div>
									{item.actionSummary && (
										<div className="mt-0.5 line-clamp-2 text-(--omp-muted)">{item.actionSummary}</div>
									)}
								</div>
							))}
							{pendingHumanRequests.map(req => (
								<div key={req.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
									<div className="flex items-center justify-between gap-2">
										<span className="truncate font-medium text-(--omp-text)">{req.title}</span>
										<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-(--omp-warning)">
											{t("bots.autonomy.pendingHumanTag")}
										</span>
									</div>
									{req.reason && <div className="mt-0.5 line-clamp-2 text-(--omp-muted)">{req.reason}</div>}
								</div>
							))}
							{snapshot.subconscious.openLoops.map(loop => {
								const overdue = loop.nextCheckAt !== null && loop.nextCheckAt <= liveNow;
								const kindKey = LOOP_KIND_KEYS[loop.kind];
								const kindLabel = kindKey ? t(kindKey as Parameters<typeof t>[0]) : loop.kind;
								return (
									<div key={loop.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
										<div className="flex items-center justify-between gap-2">
											<span className="truncate font-medium text-(--omp-text)">{loop.topic}</span>
											<span
												className={cx(
													"shrink-0 rounded-full px-1.5 py-0.5",
													overdue
														? "bg-(--omp-warning-dim) text-(--omp-warning)"
														: "bg-(--omp-selected-bg) text-(--omp-dim)",
												)}
											>
												{kindLabel}
											</span>
										</div>
										{loop.summary && (
											<div className="mt-0.5 line-clamp-2 text-(--omp-muted)">{loop.summary}</div>
										)}
									</div>
								);
							})}
							{snapshot.subconscious.innerThoughts.map(thought => {
								const catKey = THOUGHT_CAT_KEYS[thought.category];
								const catLabel = catKey ? t(catKey as Parameters<typeof t>[0]) : thought.category;
								return (
									<div key={thought.id} className="omp-bot-surface-subtle px-2 py-1.5 text-omp-xxs">
										<div className="flex items-center justify-between gap-2">
											<span className="rounded bg-(--omp-accent-dim) px-1.5 py-0.5 text-(--omp-accent)">
												{catLabel}
											</span>
											<span className="font-mono text-(--omp-dim) tabular-nums">
												{Math.round(thought.salience * 100)}%
											</span>
										</div>
										<div className="mt-0.5 line-clamp-2 text-(--omp-text-secondary)">{thought.thought}</div>
									</div>
								);
							})}
						</div>
					)}
				</section>
			)}

			<ConfirmDialog
				open={workspaceActive && confirmExtAction !== null}
				title={
					confirmExtAction?.action === "rollback"
						? t("bots.autonomy.extRollbackTitle")
						: t("bots.autonomy.extRemoveTitle")
				}
				message={
					confirmExtAction
						? t(
								confirmExtAction.action === "rollback"
									? "bots.autonomy.extRollbackConfirm"
									: "bots.autonomy.extRemoveConfirm",
								{ slug: confirmExtAction.ext.slug },
							)
						: ""
				}
				confirmLabel={
					confirmExtAction?.action === "rollback" ? t("bots.autonomy.extRollback") : t("bots.autonomy.extRemove")
				}
				cancelLabel={t("common.cancel")}
				busy={
					confirmExtAction !== null &&
					Boolean(busyExtKeys[`${confirmExtAction.ext.kind}:${confirmExtAction.ext.slug}`])
				}
				onCancel={() => setConfirmExtAction(null)}
				onConfirm={() => {
					if (confirmExtAction) void handleExtensionAction(confirmExtAction.ext, confirmExtAction.action);
				}}
			/>

			<BotBriefingArchiveModal
				open={workspaceActive && briefingsArchiveOpen}
				onClose={() => setBriefingsArchiveOpen(false)}
				botId={effectiveBotId ?? null}
				onSelectBot={targetBotId => {
					setActiveTarget({ kind: "bot", id: targetBotId });
					onClose?.();
				}}
			/>

			<HostSettingsModal
				open={workspaceActive && doctorModalOpen}
				initialIntent="doctor"
				onClose={() => setDoctorModalOpen(false)}
			/>

			<Modal
				open={workspaceActive && fullLogsTarget !== null}
				onClose={() => setFullLogsTarget(null)}
				title={t("bots.autonomy.svcFullLogsTitle", { name: fullLogsTarget?.name ?? "" })}
				size="lg"
			>
				<div data-lab-service-logs-modal="" className="flex flex-col gap-2.5 text-omp-xs">
					<div className="flex items-center justify-end gap-1.5">
						<Button
							type="button"
							size="sm"
							variant="secondary"
							disabled={fullLogsLoading || isRemoteDisconnected || !fullLogsTarget}
							onClick={() => {
								if (fullLogsTarget) void fetchLabServiceFullLogs(fullLogsTarget);
							}}
						>
							<RefreshCw size={11} className={cx("mr-1", fullLogsLoading && "animate-spin")} />
							{t("bots.autonomy.refresh")}
						</Button>
					</div>
					{fullLogsLoading && fullLogsText === null ? (
						<div className="flex items-center justify-center gap-2 py-8 text-(--omp-muted)">
							<Spinner size="sm" />
							<span>{t("common.loading")}</span>
						</div>
					) : fullLogsError ? (
						<BotActionError message={fullLogsError} />
					) : fullLogsText?.trim() ? (
						<pre
							data-lab-service-logs-content=""
							className="max-h-96 overflow-auto rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2.5 font-mono text-omp-xxs leading-relaxed whitespace-pre-wrap break-all text-(--omp-text)"
						>
							{fullLogsText}
						</pre>
					) : (
						<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-6 text-center text-omp-xxs text-(--omp-muted)">
							{t("bots.autonomy.svcLogsEmpty")}
						</div>
					)}
				</div>
			</Modal>
		</div>
	);
}

export type { BotAutonomySnapshot };
