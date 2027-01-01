import type {
	ActivitySourceHealth,
	BotAuditEntry,
	BotAutonomyCallCategory,
	BotAutonomyCallItem,
	BotAutonomyCallStatus,
	BotAutonomyLabScriptItem,
	BotAutonomyLabServiceItem,
	BotAutonomySnapshot,
	BotAutonomyTrackId,
	BotAutonomyTrackRunSummary,
	BotAutonomyTrackStatus,
	BotBrainCommit,
	BotDeferredApproval,
	BotEvolutionEntry,
	BotExecutiveSettings,
	BotHostMode,
	BotHumanRequest,
	BotInnerThought,
	BotManagedExtensionInfo,
	BotOpenLoop,
	BotProfile,
	BotRoutine,
	BotRun,
	BotToolStep,
	CompanionBridgeStatus,
	CompanionNodeInfo,
	RemoteHostBackend,
} from "../bot-protocol";
import { defaultExecutiveSettings } from "../bot-protocol";

export const AUTONOMY_TRACK_ORDER: readonly BotAutonomyTrackId[] = [
	"heartbeat",
	"sleep_dream",
	"proactive_exec",
	"weekly_evolution",
] as const;

const TRACK_DEFAULT_NAMES: Record<BotAutonomyTrackId, string> = {
	heartbeat: "T1 Heartbeat",
	sleep_dream: "T2 Sleep-Dream",
	proactive_exec: "T3 Proactive Exec",
	weekly_evolution: "T4 Weekly Evolution",
};

export const CIRCUIT_BREAKER_THRESHOLD = 5;
const MAX_RECENT_CALLS = 100;
const MAX_OPEN_LOOPS_PREVIEW = 12;
const MAX_THOUGHTS_PREVIEW = 12;
const MAX_PENDING_PREVIEW = 10;
const MAX_BRAIN_COMMITS_PREVIEW = 8;
const MAX_TRACK_RUN_STEPS = 20;
const MAX_SUMMARY_CHARS = 180;
const MAX_DETAIL_CHARS = 600;

const TOOL_CATEGORY_MAP: Readonly<Record<string, BotAutonomyCallCategory>> = {
	// Self-evolution & forging
	self_extend: "self_extend",
	evolution_ledger: "self_extend",
	omp_plugins: "self_extend",

	// BotLab scripts & daemons
	bot_lab: "bot_lab",
	workspace_exec_bg: "bot_lab",
	workspace_exec_status: "bot_lab",

	// Self-tuning & execution modes
	self_tune: "self_tune",
	configure_self: "self_tune",
	set_execution_mode: "self_tune",

	// Shadow advisor
	shadow_advisor: "advisor",

	// BrainFS, memory, subconscious loops & briefings
	brain_write: "brain",
	brain_read: "brain",
	brain_history: "brain",
	open_loop: "brain",
	inner_thought: "brain",
	deliver_briefing: "brain",
	bot_remember: "brain",
	bot_recall: "brain",
	omp_memory: "brain",
	check_back: "brain",

	// Cross-tool perception & telemetry
	user_activity_digest: "perception",
	user_activity_read: "perception",
	local_activity_query: "perception",
	local_memory_sync: "perception",
	executive_telemetry: "perception",
	mesh_list_nodes: "perception",
	omp_sessions: "perception",
	omp_usage: "perception",
	omp_models: "perception",

	// Autonomous orchestration, speculative worktrees, war-rooms, companion & human escalation
	speculative_branch: "collab",
	group_convene: "collab",
	local_bot_invoke: "collab",
	request_human_help: "collab",
	resolve_confirmation: "collab",
	create_bot: "collab",
	update_bot: "collab",
	stop_bot: "collab",
	retire_bot: "collab",
	create_group: "collab",
	manage_group: "collab",
	delegate_work: "collab",
	dispatch_work: "collab",
	swarm_fanout: "collab",
	wait_work: "collab",
};

/** Single source of truth for SQL `WHERE LOWER(tool_name) IN (...)` filtering. */
export const AUTONOMY_TOOL_NAMES: readonly string[] = Object.keys(TOOL_CATEGORY_MAP);

export function classifyAutonomyTool(toolName: string): BotAutonomyCallCategory | null {
	const clean = toolName.trim().toLowerCase();
	return TOOL_CATEGORY_MAP[clean] ?? null;
}

export function classifyAutonomyAudit(action: string): BotAutonomyCallCategory | null {
	const clean = action.trim().toLowerCase();
	if (!clean) return null;
	if (clean in TOOL_CATEGORY_MAP) {
		return TOOL_CATEGORY_MAP[clean]!;
	}
	if (
		clean.startsWith("track.") ||
		clean.startsWith("executive.track.") ||
		clean.startsWith("routine.") ||
		clean === "webhook.fire" ||
		clean === "webhook.guardrail_cap" ||
		clean === "file_watch.fire" ||
		clean === "run.retry" ||
		clean === "run.resume_retry" ||
		clean === "run.session_healed" ||
		clean === "run.model_failover" ||
		clean === "run.phoenix_resurrect" ||
		clean === "run.phoenix_exhausted" ||
		clean === "run.orphan_reaped"
	) {
		return "track";
	}
	if (clean.startsWith("self_extend.") || clean.startsWith("evolution.") || clean === "skill.save") {
		return "self_extend";
	}
	if (clean.startsWith("bot_lab.")) {
		return "bot_lab";
	}
	if (clean.startsWith("self_tune.") || clean.startsWith("budget.")) {
		return "self_tune";
	}
	if (clean.startsWith("shadow_advisor.") || clean.startsWith("advisor.")) {
		return "advisor";
	}
	if (clean.startsWith("brain.") || clean === "bot.check_back.fire" || clean.startsWith("briefing.")) {
		return "brain";
	}
	if (clean.startsWith("companion.") || clean.startsWith("activity.")) {
		return "perception";
	}
	if (
		clean.startsWith("speculative.") ||
		clean.startsWith("human_request.") ||
		clean.startsWith("deferred_approval.") ||
		clean.startsWith("group.convene") ||
		clean.startsWith("swarm.") ||
		clean === "delegation.auto_recover_wake" ||
		clean === "bot.ephemeral_reclaimed" ||
		clean === "bot.retired" ||
		clean === "bot.retire"
	) {
		return "collab";
	}
	return null;
}

function parseTrackFromAuditAction(action: string): BotAutonomyTrackId | null {
	const clean = action.trim().toLowerCase();
	for (const track of AUTONOMY_TRACK_ORDER) {
		if (clean === `track.${track}.trigger` || clean === `executive.track.${track}`) {
			return track;
		}
	}
	return null;
}

function formatHour(hour: number): string {
	const clamped = Math.max(0, Math.min(23, Math.floor(Number.isFinite(hour) ? hour : 0)));
	return `${String(clamped).padStart(2, "0")}:00`;
}

export function formatQuietHoursRange(settings: BotExecutiveSettings): string {
	const qh = settings.quietHours;
	const range = `${formatHour(qh.startHour)}–${formatHour(qh.endHour)}`;
	return qh.timezone ? `${range} (${qh.timezone})` : range;
}

function truncateText(text: string | null | undefined, maxChars: number): string | null {
	if (typeof text !== "string") return null;
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (!collapsed) return null;
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, maxChars - 1)}…`;
}

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string | null {
	for (const key of keys) {
		const val = args[key];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return null;
}

function canonicalCallName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[._-]+/g, "_");
}

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string | null {
	const safeArgs = args && typeof args === "object" ? args : {};
	if (toolName === "swarm_fanout") {
		const taskCount = Array.isArray(safeArgs.tasks) ? safeArgs.tasks.length : 0;
		const mode = pickStringArg(safeArgs, ["on_complete", "onComplete"]) ?? "wake_each";
		const group = pickStringArg(safeArgs, ["group", "group_id", "groupId", "create_group_name", "createGroupName"]);
		const parts: string[] = [];
		if (taskCount > 0) {
			parts.push(`${taskCount} ${taskCount === 1 ? "task" : "tasks"}`);
		}
		parts.push(mode);
		if (group) {
			parts.push(`group: ${group}`);
		}
		return truncateText(parts.join(" · "), MAX_SUMMARY_CHARS) ?? "swarm fan-out";
	}
	if (toolName === "dispatch_work" || toolName === "delegate_work") {
		const to = pickStringArg(safeArgs, ["to", "bot", "bot_name", "botName", "toBotId"]);
		const desc = pickStringArg(safeArgs, ["summary", "goal"]);
		if (to && desc) return truncateText(`→ ${to}: ${desc}`, MAX_SUMMARY_CHARS);
		if (to) return truncateText(`→ ${to}`, MAX_SUMMARY_CHARS);
		if (desc) return truncateText(desc, MAX_SUMMARY_CHARS);
		return null;
	}
	if (toolName === "retire_bot" || toolName === "stop_bot") {
		const target = pickStringArg(safeArgs, ["bot", "bot_id", "botId", "name", "bot_name", "botName"]);
		const reason = pickStringArg(safeArgs, ["reason"]);
		if (target && reason) return truncateText(`${target} · ${reason}`, MAX_SUMMARY_CHARS);
		if (target) return truncateText(target, MAX_SUMMARY_CHARS);
		return null;
	}
	if (toolName === "wait_work") {
		const mode = pickStringArg(safeArgs, ["mode"]) ?? "all";
		const refs = Array.isArray(safeArgs.work_refs)
			? safeArgs.work_refs
			: Array.isArray(safeArgs.workRefs)
				? safeArgs.workRefs
				: [];
		const parts = [mode, `${refs.length} ${refs.length === 1 ? "ref" : "refs"}`];
		return truncateText(parts.join(" · "), MAX_SUMMARY_CHARS);
	}
	if (!args || typeof args !== "object") return null;
	const action = pickStringArg(safeArgs, ["action", "mode", "operation", "verdict"]);
	const target = pickStringArg(safeArgs, [
		"slug",
		"name",
		"service_name",
		"serviceName",
		"path",
		"relPath",
		"target",
		"topic",
		"title",
		"goal",
		"bot_name",
		"botName",
		"group_name",
		"groupName",
		"branch",
		"scopeAssessment",
		"summary",
		"thought",
		"content",
		"command",
	]);
	const parts: string[] = [];
	if (action) parts.push(action);
	if (target && target !== action) parts.push(target);
	if (parts.length === 0 && toolName === "shadow_advisor") {
		const round = typeof safeArgs.round === "number" ? `round ${safeArgs.round}` : null;
		if (round) parts.push(round);
	}
	return truncateText(parts.join(" · "), MAX_SUMMARY_CHARS);
}

function mapToolStateToStatus(state: BotToolStep["state"]): BotAutonomyCallStatus {
	if (state === "running") return "running";
	if (state === "failed") return "failed";
	return "succeeded";
}

function mapAuditDecisionToStatus(decision: BotAuditEntry["decision"]): BotAutonomyCallStatus {
	if (decision === "error") return "failed";
	if (decision === "deny") return "denied";
	if (decision === "allow") return "succeeded";
	return "info";
}

function mapRunStateToStatus(state: BotRun["state"]): BotAutonomyCallStatus {
	if (state === "running" || state === "queued") return "running";
	if (state === "failed" || state === "cancelled") return "failed";
	return "succeeded";
}

function mapEvolutionStatusToCallStatus(status: BotEvolutionEntry["status"]): BotAutonomyCallStatus {
	if (status === "verified_kept") return "succeeded";
	if (status === "rolled_back") return "failed";
	return "info";
}

function buildTrackRunSummary(run: BotRun): BotAutonomyTrackRunSummary {
	const startedAt = run.startedAt ?? null;
	const endedAt = run.endedAt ?? null;
	const durationMs = startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null;
	return {
		id: run.id,
		state: run.state,
		trigger: run.trigger,
		createdAt: run.createdAt,
		startedAt,
		endedAt,
		durationMs,
		error: typeof run.error === "string" && run.error.trim() ? run.error.trim().slice(0, 2_000) : null,
		model: run.model ?? null,
		inputTokens: run.inputTokens ?? 0,
		outputTokens: run.outputTokens ?? 0,
		cacheReadTokens: run.cacheReadTokens ?? 0,
		cacheWriteTokens: run.cacheWriteTokens ?? 0,
		costUsd: run.costUsd ?? 0,
		turns: run.turns ?? 0,
	};
}

export interface BuildAutonomySnapshotInput {
	now?: number;
	hostMode: BotHostMode;
	hostBackend?: RemoteHostBackend | "local" | null;
	partial?: boolean;
	botId?: string | null;
	executiveSettings?: BotExecutiveSettings | null;
	inQuietHours?: boolean;
	bots: readonly BotProfile[];
	routines: readonly BotRoutine[];
	runs: readonly BotRun[];
	toolSteps: readonly BotToolStep[];
	trackRunStepsByRunId?: Readonly<Record<string, readonly BotToolStep[]>>;
	audit: readonly BotAuditEntry[];
	extensions?: readonly BotManagedExtensionInfo[];
	evolutions?: readonly BotEvolutionEntry[];
	brainCommits?: readonly BotBrainCommit[];
	labServices?: readonly BotAutonomyLabServiceItem[];
	labScripts?: readonly BotAutonomyLabScriptItem[];
	activityHealth?: readonly ActivitySourceHealth[];
	companionNodes?: readonly CompanionNodeInfo[];
	companionLocalStatus?: CompanionBridgeStatus | null;
	openLoops?: readonly BotOpenLoop[];
	innerThoughts?: readonly BotInnerThought[];
	deferredApprovals?: readonly BotDeferredApproval[];
	humanRequests?: readonly BotHumanRequest[];
}

export function buildAutonomySnapshot(input: BuildAutonomySnapshotInput): BotAutonomySnapshot {
	const now = input.now ?? Date.now();
	const settings = input.executiveSettings ?? defaultExecutiveSettings();
	const filterBotId = input.botId?.trim() || null;

	const botNames = new Map<string, string>();
	let mainBot: BotProfile | null = null;
	for (const bot of input.bots) {
		botNames.set(bot.id, bot.name);
		if (bot.isMain && !mainBot) mainBot = bot;
	}
	const fallbackChief = mainBot ?? input.bots[0] ?? null;

	// Build routine lookup maps & audit-linked manual track run map (covers legacy manual triggers where routineId was null)
	const routineById = new Map<string, BotRoutine>();
	for (const routine of input.routines) {
		routineById.set(routine.id, routine);
	}
	const trackByAuditRunId = new Map<string, BotAutonomyTrackId>();
	for (const entry of input.audit) {
		if (!entry.runId) continue;
		const parsedTrack = parseTrackFromAuditAction(entry.action);
		if (parsedTrack) {
			trackByAuditRunId.set(entry.runId, parsedTrack);
		}
	}

	// Build 4 Subconscious Tracks status
	const tracks: BotAutonomyTrackStatus[] = AUTONOMY_TRACK_ORDER.map(track => {
		const matchingRoutines = input.routines.filter(
			r => r.track === track && (!filterBotId || r.botId === filterBotId),
		);
		const routine = filterBotId
			? (matchingRoutines[0] ?? null)
			: ((fallbackChief ? matchingRoutines.find(r => r.botId === fallbackChief.id) : undefined) ??
				matchingRoutines[0] ??
				null);

		const routineIdsForTrack = new Set(matchingRoutines.map(r => r.id));
		if (routine) routineIdsForTrack.add(routine.id);

		const trackRuns = input.runs
			.filter(run => {
				if (filterBotId && run.botId !== filterBotId) return false;
				if (run.routineId && routineIdsForTrack.has(run.routineId)) return true;
				if (run.routineId === `track:${track}`) return true;
				if (trackByAuditRunId.get(run.id) === track) return true;
				return false;
			})
			.sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt));

		const activeRun = trackRuns.find(r => r.state === "running" || r.state === "queued") ?? null;
		const lastRun = trackRuns[0] ?? null;
		const resolvedBotId = filterBotId
			? (routine?.botId ?? lastRun?.botId ?? filterBotId)
			: (routine?.botId ?? lastRun?.botId ?? fallbackChief?.id ?? null);
		const consecutiveFailures = routine?.consecutiveFailures ?? 0;

		const explicitSteps = lastRun ? input.trackRunStepsByRunId?.[lastRun.id] : undefined;
		const lastRunSteps = lastRun
			? (explicitSteps ? [...explicitSteps] : input.toolSteps.filter(step => step.runId === lastRun.id)).slice(
					-MAX_TRACK_RUN_STEPS,
				)
			: [];

		return {
			track,
			routineId: routine?.id ?? null,
			botId: resolvedBotId,
			botName: resolvedBotId ? (botNames.get(resolvedBotId) ?? null) : null,
			name: routine?.name || TRACK_DEFAULT_NAMES[track],
			enabled: routine ? routine.enabled : filterBotId ? false : settings.enabled,
			running: activeRun !== null,
			activeRunId: activeRun?.id ?? null,
			nextRunAt: routine?.nextRunAt ?? null,
			consecutiveFailures,
			circuitBroken: consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD,
			lastRun: lastRun ? buildTrackRunSummary(lastRun) : null,
			...(lastRunSteps.length > 0 ? { lastRunSteps } : {}),
		};
	});

	// Build unified chronological autonomous invocations timeline
	const recentCalls: BotAutonomyCallItem[] = [];
	const toolStepKeysByRun = new Map<string, Array<{ toolName: string; startedAt: number }>>();
	const evolutionStepTimestamps: Array<{ botId: string; startedAt: number }> = [];
	const includedTrackRunIds = new Set<string>();

	const scopedToolSteps = filterBotId ? input.toolSteps.filter(step => step.botId === filterBotId) : input.toolSteps;

	for (const step of scopedToolSteps) {
		const category = classifyAutonomyTool(step.toolName);
		if (!category) continue;
		const normalizedTool = step.toolName.trim().toLowerCase();
		const list = toolStepKeysByRun.get(step.runId) ?? [];
		list.push({ toolName: normalizedTool, startedAt: step.startedAt });
		toolStepKeysByRun.set(step.runId, list);
		if (normalizedTool === "evolution_ledger") {
			evolutionStepTimestamps.push({ botId: step.botId, startedAt: step.startedAt });
		}

		const durationMs = step.endedAt !== null && step.endedAt >= step.startedAt ? step.endedAt - step.startedAt : null;
		recentCalls.push({
			id: `tool:${step.id}`,
			category,
			source: "tool",
			botId: step.botId,
			botName: botNames.get(step.botId) ?? null,
			runId: step.runId,
			groupId: step.groupId ?? null,
			name: step.toolName,
			summary: summarizeToolArgs(normalizedTool, step.args),
			detail: truncateText(step.outputPreview, MAX_DETAIL_CHARS),
			status: mapToolStateToStatus(step.state),
			startedAt: step.startedAt,
			endedAt: step.endedAt,
			durationMs,
			tokens: null,
			costUsd: null,
		});
	}

	const scopedRuns = filterBotId ? input.runs.filter(run => run.botId === filterBotId) : input.runs;
	for (const run of scopedRuns) {
		const routine = run.routineId ? routineById.get(run.routineId) : undefined;
		const auditTrack = trackByAuditRunId.get(run.id) ?? null;
		const isExecutiveTrackRun =
			Boolean(routine?.track && routine.track !== "custom") ||
			Boolean(run.routineId?.startsWith("track:")) ||
			auditTrack !== null;
		const isRoutineRun = run.trigger === "routine" || isExecutiveTrackRun;
		if (!isRoutineRun) continue;

		includedTrackRunIds.add(run.id);
		const startedAt = run.startedAt ?? run.createdAt;
		const endedAt = run.endedAt ?? null;
		const durationMs = endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null;
		const totalTokens =
			(run.inputTokens ?? 0) + (run.outputTokens ?? 0) + (run.cacheReadTokens ?? 0) + (run.cacheWriteTokens ?? 0);
		const trackLabel =
			routine?.track && routine.track !== "custom"
				? routine.track
				: run.routineId?.startsWith("track:")
					? run.routineId.slice("track:".length)
					: (auditTrack ?? "routine");
		const summaryParts: string[] = [];
		if (routine?.name) summaryParts.push(routine.name);
		if (run.model) summaryParts.push(run.model);
		if (run.turns && run.turns > 0) summaryParts.push(`${run.turns}t`);

		recentCalls.push({
			id: `run:${run.id}`,
			category: "track",
			source: "run",
			botId: run.botId,
			botName: botNames.get(run.botId) ?? null,
			runId: run.id,
			groupId: run.groupId ?? null,
			name: `track:${trackLabel}`,
			summary: truncateText(summaryParts.join(" · "), MAX_SUMMARY_CHARS),
			detail: truncateText(run.error, MAX_DETAIL_CHARS),
			status: mapRunStateToStatus(run.state),
			startedAt,
			endedAt,
			durationMs,
			tokens: totalTokens > 0 ? totalTokens : null,
			costUsd: run.costUsd && run.costUsd > 0 ? run.costUsd : null,
		});
	}

	const scopedAudit = filterBotId
		? input.audit.filter(entry => !entry.botId || entry.botId === filterBotId)
		: input.audit;
	for (const entry of scopedAudit) {
		const category = classifyAutonomyAudit(entry.action);
		if (!category) continue;
		const normalizedAction = entry.action.trim().toLowerCase();

		// Never deduplicate Watchdog quarantine, budget guardrail, speculative merge/discard,
		// run retries/session heals/model failover/phoenix watchdog, swarm wave wakes/caps,
		// delegation recovery wakes, or ephemeral reclamation events.
		const alwaysKeep =
			normalizedAction === "self_extend.watchdog_quarantine" ||
			normalizedAction.startsWith("budget.") ||
			normalizedAction.startsWith("speculative.") ||
			normalizedAction === "run.retry" ||
			normalizedAction === "run.resume_retry" ||
			normalizedAction === "run.session_healed" ||
			normalizedAction === "run.model_failover" ||
			normalizedAction === "run.phoenix_resurrect" ||
			normalizedAction === "run.phoenix_exhausted" ||
			normalizedAction === "run.orphan_reaped" ||
			normalizedAction === "swarm.wave_wake" ||
			normalizedAction === "swarm.wave_cap" ||
			normalizedAction === "delegation.auto_recover_wake" ||
			normalizedAction === "bot.ephemeral_reclaimed";

		if (!alwaysKeep && entry.runId) {
			if (
				includedTrackRunIds.has(entry.runId) &&
				(normalizedAction.startsWith("track.") ||
					normalizedAction.startsWith("executive.track.") ||
					normalizedAction === "routine.run")
			) {
				continue;
			}
			const canonicalAction = canonicalCallName(normalizedAction);
			const runTools = toolStepKeysByRun.get(entry.runId);
			if (
				runTools?.some(t => {
					if (Math.abs(entry.createdAt - t.startedAt) >= 120_000) return false;
					const canonicalTool = canonicalCallName(t.toolName);
					if (canonicalAction === canonicalTool || canonicalAction.startsWith(`${canonicalTool}_`)) {
						return true;
					}
					if (
						(canonicalAction === "bot_retire" || canonicalAction === "bot_retired") &&
						canonicalTool === "retire_bot"
					) {
						return true;
					}
					return false;
				})
			) {
				continue;
			}
		}

		recentCalls.push({
			id: `audit:${entry.id}`,
			category,
			source: "audit",
			botId: entry.botId || null,
			botName: entry.botId ? (botNames.get(entry.botId) ?? null) : null,
			runId: entry.runId,
			groupId: null,
			name: entry.action,
			summary: truncateText(entry.detail, MAX_SUMMARY_CHARS),
			detail:
				entry.detail && entry.detail.length > MAX_SUMMARY_CHARS
					? truncateText(entry.detail, MAX_DETAIL_CHARS)
					: null,
			status: mapAuditDecisionToStatus(entry.decision),
			startedAt: entry.createdAt,
			endedAt: entry.createdAt,
			durationMs: null,
			tokens: null,
			costUsd: null,
		});
	}

	// Include evolution ledger mutations not already represented by a nearby evolution_ledger tool step
	const scopedEvolutions = filterBotId
		? (input.evolutions ?? []).filter(e => e.botId === filterBotId)
		: (input.evolutions ?? []);
	for (const evo of scopedEvolutions) {
		const eventTs = evo.reviewedAt ?? evo.createdAt;
		const coveredByTool = evolutionStepTimestamps.some(
			item => item.botId === evo.botId && Math.abs(eventTs - item.startedAt) < 120_000,
		);
		if (coveredByTool) continue;
		recentCalls.push({
			id: `evo:${evo.id}`,
			category: "self_extend",
			source: "evolution",
			botId: evo.botId,
			botName: botNames.get(evo.botId) ?? null,
			runId: null,
			groupId: null,
			name: `evolution:${evo.kind}`,
			summary: truncateText(`${evo.target} · ${evo.hypothesis}`, MAX_SUMMARY_CHARS),
			detail: truncateText(evo.outcomeNote, MAX_DETAIL_CHARS),
			status: mapEvolutionStatusToCallStatus(evo.status),
			startedAt: eventTs,
			endedAt: eventTs,
			durationMs: null,
			tokens: null,
			costUsd: null,
		});
	}

	recentCalls.sort((a, b) => b.startedAt - a.startedAt);
	if (recentCalls.length > MAX_RECENT_CALLS) {
		recentCalls.length = MAX_RECENT_CALLS;
	}

	// Subconscious state counts & previews
	const scopedLoops = filterBotId
		? (input.openLoops ?? []).filter(l => l.botId === filterBotId)
		: (input.openLoops ?? []);
	const activeLoops = scopedLoops.filter(l => l.status === "active");
	const overdueLoops = activeLoops.filter(l => l.nextCheckAt !== null && l.nextCheckAt <= now);

	const scopedThoughts = filterBotId
		? (input.innerThoughts ?? []).filter(th => th.botId === filterBotId)
		: (input.innerThoughts ?? []);
	const pendingThoughts = scopedThoughts.filter(th => th.status === "pending");

	const scopedDeferred = filterBotId
		? (input.deferredApprovals ?? []).filter(d => d.botId === filterBotId)
		: (input.deferredApprovals ?? []);
	const pendingDeferred = scopedDeferred.filter(d => d.status === "pending");

	const scopedHumanReqs = filterBotId
		? (input.humanRequests ?? []).filter(h => h.botId === filterBotId)
		: (input.humanRequests ?? []);
	const pendingHumanRequests = scopedHumanReqs.filter(h => h.status === "pending");

	return {
		collectedAt: now,
		hostMode: input.hostMode,
		...(input.hostBackend !== undefined ? { hostBackend: input.hostBackend } : {}),
		...(input.partial ? { partial: true } : {}),
		botId: filterBotId,
		executive: {
			enabled: settings.enabled,
			autonomyTrack: settings.autonomyTrack,
			quietHoursEnabled: settings.quietHours.enabled,
			inQuietHours: Boolean(input.inQuietHours),
			quietHoursRange: formatQuietHoursRange(settings),
			shadowAdvisorEnabled: settings.shadowAdvisorEnabled !== false,
			shadowAdvisorMaxRounds: Math.max(0, Math.min(3, Math.floor(settings.shadowAdvisorMaxRounds ?? 2))),
			heartbeatIntervalMin: settings.heartbeatIntervalMin,
			sleepDreamIntervalHours: settings.sleepDreamIntervalHours,
			proactiveDailyQuota: settings.proactiveDailyQuota,
		},
		tracks,
		recentCalls,
		extensions: [...(input.extensions ?? [])].sort((a, b) => {
			const aQ = a.quarantined ? 0 : 1;
			const bQ = b.quarantined ? 0 : 1;
			if (aQ !== bQ) return aQ - bQ;
			return b.updatedAt - a.updatedAt;
		}),
		evolutions: [...scopedEvolutions].sort((a, b) => b.createdAt - a.createdAt).slice(0, 30),
		...(input.brainCommits ? { brainCommits: [...input.brainCommits].slice(0, MAX_BRAIN_COMMITS_PREVIEW) } : {}),
		labServices: [...(input.labServices ?? [])].sort((a, b) => {
			if (a.running !== b.running) return a.running ? -1 : 1;
			return a.name.localeCompare(b.name);
		}),
		labScripts: [...(input.labScripts ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30),
		activityHealth: [...(input.activityHealth ?? [])],
		companionNodes: [...(input.companionNodes ?? [])],
		companionLocalStatus: input.companionLocalStatus ?? null,
		subconscious: {
			activeLoopsCount: activeLoops.length,
			overdueLoopsCount: overdueLoops.length,
			pendingThoughtsCount: pendingThoughts.length,
			pendingDeferredCount: pendingDeferred.length,
			pendingHumanRequestsCount: pendingHumanRequests.length,
			openLoops: [...activeLoops]
				.sort((a, b) => (a.nextCheckAt ?? Number.MAX_SAFE_INTEGER) - (b.nextCheckAt ?? Number.MAX_SAFE_INTEGER))
				.slice(0, MAX_OPEN_LOOPS_PREVIEW),
			innerThoughts: [...pendingThoughts]
				.sort((a, b) => b.salience - a.salience || b.createdAt - a.createdAt)
				.slice(0, MAX_THOUGHTS_PREVIEW),
			pendingDeferred: [...pendingDeferred].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_PENDING_PREVIEW),
			pendingHumanRequests: [...pendingHumanRequests]
				.sort((a, b) => b.createdAt - a.createdAt)
				.slice(0, MAX_PENDING_PREVIEW),
		},
	};
}
