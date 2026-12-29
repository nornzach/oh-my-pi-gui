import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
	type ApplySyncDeltaResult,
	type BotActivityWatermark,
	BotMemoryEngine,
	type BotMemoryScopeRef,
	type BotMemorySearchWithLinksResult,
	type BotTopicWeightsResult,
	type CreateBotBriefingInput,
	type CreateBotHumanRequestInput,
	type CreateBotOpenLoopInput,
	createNodeSqliteMemoryAdapter,
	type EnqueueBotDeferredApprovalInput,
	type ListBotBriefingsFilter,
	type ListBotDeferredApprovalsFilter,
	type ListBotEvolutionFilter,
	type ListBotFeedbackFilter,
	type ListBotHumanRequestsFilter,
	type ListBotInnerThoughtsFilter,
	type ListBotOpenLoopsFilter,
	type RecordBotEvolutionInput,
	type RecordBotFeedbackInput,
	type RecordBotInnerThoughtInput,
	type ResolveDeferredApprovalOutcome,
	type ResolveHumanRequestOutcome,
	type SupersedeBotMemoryInput,
	type SupersedeBotMemoryResult,
	type SyncDeltaOptions,
	type UpdateBotOpenLoopInput,
} from "../../shared/bot-core/memory-db";
import { LocalSecretEnvelope, type SafeStorageLike } from "../../shared/bot-core/secret-envelope";
import { redactBotSecrets } from "../../shared/bot-core/secrets";
import {
	isHiddenBotStubMessage,
	isInternalScheduledPromptMessage,
	summarizeBotMessagePreview,
} from "../../shared/bot-message-preview";
import { defaultChiefInstructions, isLegacyDefaultChiefInstructions } from "../../shared/bot-presets";
import {
	type ActivitySourceId,
	type BotActMode,
	type BotApproval,
	type BotApprovalState,
	type BotAttachment,
	type BotAuditEntry,
	type BotAutonomyTrack,
	type BotBriefing,
	type BotBriefingRating,
	type BotComputer,
	type BotComputerTakeover,
	type BotDeferredApproval,
	type BotDeferredApprovalStatus,
	type BotDelegation,
	type BotEvolutionEntry,
	type BotEvolutionStatus,
	type BotExecutiveSettings,
	type BotFeedbackEvent,
	type BotFileWatch,
	type BotGroup,
	type BotGroupKind,
	type BotGroupMessage,
	type BotGroupMessageStance,
	type BotGroupSession,
	type BotGroupSessionStatus,
	type BotHumanRequest,
	type BotHumanRequestStatus,
	type BotInnerThought,
	type BotInnerThoughtStatus,
	type BotLogEntry,
	type BotMemoryItem,
	type BotMemoryScope,
	type BotMemorySyncDelta,
	type BotMessage,
	type BotMessageSearchHit,
	type BotOpenLoop,
	type BotProfile,
	type BotQuietHours,
	type BotRoutine,
	type BotRoutineMisfirePolicy,
	type BotRoutineMode,
	type BotRoutineProposal,
	type BotRoutineTrack,
	type BotRun,
	type BotRunState,
	type BotSkillStat,
	type BotTargetSummary,
	type BotToolStep,
	type BotTrustZone,
	type BotUsageRunRecord,
	type BotWorkspaceSettings,
	type CreateBotFileWatchInput,
	type CreateBotInput,
	type CreateBotMemoryInput,
	type CreateGroupInput,
	type CreateRoutineInput,
	defaultExecutiveSettings,
	type MessagingChannelConfig,
	type UpdateBotFileWatchInput,
	type UpdateBotInput,
	type UpdateBotMemoryInput,
	type UpdateGroupInput,
} from "../../shared/bot-protocol";
import { DEFAULT_GLOBAL_APPROVAL_POLICY } from "../../shared/bot-risk";
import { nextFireAfter } from "../../shared/schedule";
import type { TaskSchedule } from "../../shared/scheduler-types";
import type { ChannelManagerPersistedState } from "../bot-host/channels/types";

export { defaultExecutiveSettings };

interface BotRow {
	id: string;
	name: string;
	avatar: string;
	role: string | null;
	is_main: number;
	avatar_shape: string | null;
	avatar_color: string | null;
	instructions: string;
	model: string;
	engine: BotProfile["engine"];
	status: BotProfile["status"];
	section: string | null;
	pinned: number;
	approval_mode: BotProfile["approvalMode"] | null;
	work_dir: string | null;
	act_mode: BotActMode | null;
	computer_enabled: number | null;
	computer_takeover: BotComputerTakeover | null;
	cross_instance: number | null;
	approval_timeout_sec: number | null;
	daily_budget_usd: number | null;
	max_run_cost_usd: number | null;
	trust_zone?: BotTrustZone | null;
	quiet_hours_json?: string | null;
	autonomy_track?: BotAutonomyTrack | null;
	created_at: number;
	updated_at: number;
}

interface MessageRow {
	id: string;
	bot_id: string;
	run_id: string | null;
	role: BotMessage["role"];
	content: string;
	source: BotMessage["source"] | null;
	routine_name: string | null;
	sender_bot_id: string | null;
	work_ref: string | null;
	view_card_json: string | null;
	attachments_json: string | null;
	client_message_id?: string | null;
	created_at: number;
}

interface ToolStepRow {
	id: string;
	bot_id: string;
	group_id: string | null;
	run_id: string;
	tool_name: string;
	args_json: string;
	state: BotToolStep["state"];
	output_preview: string | null;
	started_at: number;
	ended_at: number | null;
}

interface RoutineRow {
	id: string;
	bot_id: string;
	name: string;
	prompt: string;
	schedule: string;
	enabled: number;
	next_run_at: number | null;
	consecutive_failures?: number | null;
	mode: BotRoutineMode | null;
	model: string | null;
	precheck_command: string | null;
	gate_model: string | null;
	suppress_noop: number | null;
	misfire_policy: BotRoutineMisfirePolicy | null;
	track?: BotRoutineTrack | null;
	owner_bot_id?: string | null;
	target_group_id?: string | null;
	created_at: number;
	updated_at: number;
}

interface RoutineProposalRow {
	id: string;
	bot_id: string;
	run_id: string;
	action: BotRoutineProposal["action"];
	routine_id: string | null;
	name: string | null;
	prompt: string | null;
	schedule: string | null;
	enabled: number | null;
	expected_updated_at: number | null;
	state: BotRoutineProposal["state"];
	auto_applied: number | null;
	previous_routine_json: string | null;
	mode?: BotRoutineMode | null;
	suppress_noop?: number | null;
	precheck_command?: string | null;
	model?: string | null;
	gate_model?: string | null;
	misfire_policy?: BotRoutineMisfirePolicy | null;
	track?: BotRoutineTrack | null;
	target_bot_id?: string | null;
	target_group_id?: string | null;
	created_at: number;
	resolved_at: number | null;
	result_routine_id: string | null;
	error: string | null;
}

interface RunRow {
	id: string;
	bot_id: string;
	group_id: string | null;
	routine_id: string | null;
	trigger: BotRun["trigger"];
	state: BotRunState;
	created_at: number;
	started_at: number | null;
	ended_at: number | null;
	error: string | null;
	model: string | null;
	provider: string | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	cost_usd: number | null;
	turns: number | null;
}

interface LogRow {
	id: string;
	bot_id: string;
	run_id: string | null;
	level: BotLogEntry["level"];
	message: string;
	created_at: number;
}

interface ApprovalRow {
	id: string;
	bot_id: string;
	group_id: string | null;
	run_id: string;
	title: string;
	body: string;
	options: string;
	state: BotApprovalState;
	risk_reason: string | null;
	expires_at: number | null;
	created_at: number;
	resolved_at: number | null;
}

interface AuditRow {
	id: string;
	bot_id: string;
	run_id: string | null;
	action: string;
	decision: BotAuditEntry["decision"];
	detail: string | null;
	created_at: number;
}

interface GroupRow {
	id: string;
	name: string;
	notice: string;
	member_ids: string;
	admin_bot_id: string | null;
	mode: BotGroup["mode"];
	work_dir: string | null;
	kind?: BotGroupKind | null;
	origin_bot_id?: string | null;
	origin_run_id?: string | null;
	archived?: number | null;
	section: string | null;
	pinned: number;
	created_at: number;
	updated_at: number;
}

interface GroupMessageRow {
	id: string;
	group_id: string;
	run_id: string | null;
	sender_kind: BotGroupMessage["senderKind"];
	sender_bot_id: string | null;
	companion_label?: string | null;
	content: string;
	mentions: string;
	intent: BotGroupMessage["intent"];
	session_id?: string | null;
	round?: number | null;
	stance?: BotGroupMessageStance | null;
	view_card_json?: string | null;
	attachments_json: string | null;
	client_message_id?: string | null;
	created_at: number;
}

interface GroupSessionRow {
	id: string;
	group_id: string;
	group_name: string;
	initiated_by_bot_id: string | null;
	origin_run_id: string | null;
	topic: string;
	status: BotGroupSessionStatus;
	current_round: number;
	max_rounds: number;
	participant_ids: string;
	participant_labels?: string | null;
	active_speaker_ids: string;
	passed_by_round: string;
	conclusion_summary: string | null;
	human_intervened: number;
	sync_with_origin: number;
	started_at: number;
	ended_at: number | null;
}

interface DelegationRow {
	id: string;
	work_ref: string;
	from_bot_id: string;
	to_bot_id: string;
	goal: string;
	summary: string | null;
	group_id?: string | null;
	from_run_id?: string | null;
	parent_work_ref?: string | null;
	state: BotDelegation["state"];
	result: string | null;
	created_at: number;
	updated_at: number;
}

export interface PersistedQueuedRun {
	runId: string;
	botId: string;
	prompt: string;
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	depth: number;
	rootKey: string;
	scheduledFor: number | null;
	suppressNoop?: boolean | null;
	attachments?: BotAttachment[];
	createdAt: number;
}

interface QueuedRunRow {
	run_id: string;
	bot_id: string;
	prompt: string;
	source: PersistedQueuedRun["source"];
	routine_name: string | null;
	group_id: string | null;
	depth: number;
	root_key: string;
	scheduled_for: number | null;
	suppress_noop: number | null;
	attachments_json: string | null;
	created_at: number;
}

export interface BotCheckBack {
	id: string;
	botId: string;
	note: string;
	fireAt: number;
	status: "pending" | "fired" | "cancelled";
	suppressNoop: boolean;
	createdAt: number;
	firedAt: number | null;
}

interface CheckBackRow {
	id: string;
	bot_id: string;
	note: string;
	fire_at: number;
	status: BotCheckBack["status"];
	suppress_noop?: number | null;
	created_at: number;
	fired_at: number | null;
}

export interface StoredChannelSecret {
	botToken?: string;
	signingSecret?: string;
	headers?: Record<string, string>;
}

export interface CompanionBridgeStoredConfig {
	remoteUrl: string;
	token: string;
}

export interface BotRoutineExecutionStat {
	routineId: string;
	botId: string;
	name: string;
	track: BotRoutineTrack | null;
	enabled: boolean;
	consecutiveFailures: number;
	totalExecutions: number;
	succeeded: number;
	failed: number;
	skipped: number;
	capped: number;
	missed: number;
	lastRunAt: number | null;
}

const EXECUTIVE_TRACK_SET: ReadonlySet<string> = new Set([
	"heartbeat",
	"sleep_dream",
	"proactive_exec",
	"weekly_evolution",
]);

function detectChiefInstructionLang(instructions: string): "en" | "zh" {
	const trimmed = instructions.trim();
	if (!trimmed) return "zh";
	return /[\u4e00-\u9fff]/.test(trimmed) ? "zh" : "en";
}

function parseQuietHoursJson(raw: string | null | undefined): BotQuietHours | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as Partial<BotQuietHours>;
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const startHour =
			typeof parsed.startHour === "number" && Number.isFinite(parsed.startHour)
				? Math.max(0, Math.min(23, Math.floor(parsed.startHour)))
				: 23;
		const endHour =
			typeof parsed.endHour === "number" && Number.isFinite(parsed.endHour)
				? Math.max(0, Math.min(23, Math.floor(parsed.endHour)))
				: 8;
		return {
			enabled: Boolean(parsed.enabled),
			startHour,
			endHour,
			...(typeof parsed.timezone === "string" && parsed.timezone.trim() ? { timezone: parsed.timezone.trim() } : {}),
		};
	} catch {
		return undefined;
	}
}

interface FileWatchRow {
	id: string;
	bot_id: string;
	name: string;
	watch_path: string;
	glob: string;
	prompt_template: string;
	enabled: number;
	cooldown_sec: number;
	last_fired_at: number | null;
	created_at: number;
	updated_at: number;
}

const fileWatchFromRow = (row: FileWatchRow): BotFileWatch => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	watchPath: row.watch_path,
	glob: row.glob,
	promptTemplate: row.prompt_template,
	enabled: row.enabled === 1,
	cooldownSec: row.cooldown_sec,
	lastFiredAt: row.last_fired_at,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

const MAX_PENDING_CHECK_BACKS_PER_BOT = 50;

const botFromRow = (row: BotRow): BotProfile => {
	const quietHours = parseQuietHoursJson(row.quiet_hours_json);
	const trustZone: BotTrustZone | undefined =
		row.trust_zone === "quarantined" || row.trust_zone === "privileged" ? row.trust_zone : undefined;
	const autonomyTrack: BotAutonomyTrack | undefined =
		row.autonomy_track === "executive" || row.autonomy_track === "standard" ? row.autonomy_track : undefined;
	return {
		id: row.id,
		name: row.name,
		avatar: row.avatar,
		role: row.role ?? undefined,
		isMain: row.is_main === 1,
		avatarShape: row.avatar_shape ?? undefined,
		avatarColor: row.avatar_color ?? undefined,
		instructions: row.instructions,
		model: row.model,
		engine: row.engine,
		status: row.status,
		section: row.section,
		pinned: row.pinned === 1,
		approvalMode: row.approval_mode ?? "inherit",
		workDir: row.work_dir,
		actMode: row.act_mode ?? "auto",
		computerEnabled: row.computer_enabled === 1,
		computerTakeover: row.computer_takeover ?? "fallback",
		crossInstance: row.cross_instance === 1,
		approvalTimeoutSec: row.approval_timeout_sec ?? 600,
		...(row.daily_budget_usd != null ? { dailyBudgetUsd: row.daily_budget_usd } : {}),
		...(row.max_run_cost_usd != null ? { maxRunCostUsd: row.max_run_cost_usd } : {}),
		...(trustZone ? { trustZone } : {}),
		...(quietHours ? { quietHours } : {}),
		...(autonomyTrack ? { autonomyTrack } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
};

function parseAttachmentsJson(raw: string | null | undefined): BotAttachment[] | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) && parsed.length > 0 ? (parsed as BotAttachment[]) : undefined;
	} catch {
		return undefined;
	}
}

const messageFromRow = (row: MessageRow): BotMessage => {
	const attachments = parseAttachmentsJson(row.attachments_json);
	return {
		id: row.id,
		botId: row.bot_id,
		runId: row.run_id,
		role: row.role,
		content: row.content,
		source: row.source ?? undefined,
		routineName: row.routine_name,
		senderBotId: row.sender_bot_id,
		workRef: row.work_ref,
		viewCard: row.view_card_json ? (JSON.parse(row.view_card_json) as BotMessage["viewCard"]) : null,
		...(attachments ? { attachments } : {}),
		...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
		createdAt: row.created_at,
	};
};

function escapeLikePattern(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function finiteNonNeg(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function clampStoreLimit(limit: number, fallback: number, max: number): number {
	if (!Number.isFinite(limit)) return fallback;
	return Math.max(1, Math.min(max, Math.floor(limit)));
}

const HIDDEN_STUB_TRIM_CHARS = " \t\n\r\f\v\u00A0\u3000.。,，:：;；-–—•·…!?！？";
const MAX_TOOL_ARG_STRING_CHARS = 4096;
const MAX_TOOL_ARG_ARRAY_ITEMS = 64;
const MAX_TOOL_ARG_DEPTH = 6;

function truncateToolArgValue(value: unknown, depth = 0): unknown {
	if (typeof value === "string") {
		if (value.length <= MAX_TOOL_ARG_STRING_CHARS) return value;
		return `${value.slice(0, MAX_TOOL_ARG_STRING_CHARS)}… [truncated ${value.length - MAX_TOOL_ARG_STRING_CHARS} chars]`;
	}
	if (value === null || typeof value !== "object") return value;
	if (depth >= MAX_TOOL_ARG_DEPTH) return "[nested]";
	if (Array.isArray(value)) {
		const capped = value.length > MAX_TOOL_ARG_ARRAY_ITEMS ? value.slice(0, MAX_TOOL_ARG_ARRAY_ITEMS) : value;
		const out = capped.map(item => truncateToolArgValue(item, depth + 1));
		if (value.length > MAX_TOOL_ARG_ARRAY_ITEMS) {
			out.push(`… [${value.length - MAX_TOOL_ARG_ARRAY_ITEMS} more items]`);
		}
		return out;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		out[k] = truncateToolArgValue(v, depth + 1);
	}
	return out;
}

function truncateToolArgs(args: Record<string, unknown>): Record<string, unknown> {
	return truncateToolArgValue(args, 0) as Record<string, unknown>;
}

interface LightweightPreviewRow {
	role?: BotMessage["role"];
	sender_kind?: BotGroupMessage["senderKind"];
	source?: BotMessage["source"] | null;
	content: string;
	view_card_json: string | null;
	attachments_json: string | null;
	created_at: number;
}

function resolveLatestSummaryFromLightRows(rows: LightweightPreviewRow[]): {
	lastMessageAt: number | null;
	lastPreview: string | null;
} {
	for (const row of rows) {
		const contentOnly = { role: row.role, senderKind: row.sender_kind, source: row.source, content: row.content };
		const quickPreview = summarizeBotMessagePreview(contentOnly, 120);
		if (quickPreview !== null) {
			return { lastMessageAt: row.created_at, lastPreview: quickPreview };
		}
		const viewCard = row.view_card_json
			? (() => {
					try {
						return JSON.parse(row.view_card_json) as BotMessage["viewCard"];
					} catch {
						return null;
					}
				})()
			: null;
		const attachments = parseAttachmentsJson(row.attachments_json);
		const fullInput = {
			role: row.role,
			senderKind: row.sender_kind,
			source: row.source,
			content: row.content,
			viewCard,
			attachments,
		};
		if (!isHiddenBotStubMessage(fullInput)) {
			return { lastMessageAt: row.created_at, lastPreview: summarizeBotMessagePreview(fullInput, 120) };
		}
	}
	return { lastMessageAt: null, lastPreview: null };
}

const toolStepFromRow = (row: ToolStepRow): BotToolStep => ({
	id: row.id,
	botId: row.bot_id,
	groupId: row.group_id,
	runId: row.run_id,
	toolName: row.tool_name,
	args: JSON.parse(row.args_json) as Record<string, unknown>,
	state: row.state,
	outputPreview: row.output_preview,
	startedAt: row.started_at,
	endedAt: row.ended_at,
});

const routineFromRow = (row: RoutineRow): BotRoutine => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	prompt: row.prompt,
	schedule: JSON.parse(row.schedule) as TaskSchedule,
	enabled: row.enabled === 1,
	nextRunAt: row.next_run_at,
	...(row.consecutive_failures && row.consecutive_failures > 0
		? { consecutiveFailures: row.consecutive_failures }
		: {}),
	...(row.mode ? { mode: row.mode } : {}),
	...(row.model != null ? { model: row.model } : {}),
	...(row.precheck_command != null ? { precheckCommand: row.precheck_command } : {}),
	...(row.gate_model != null ? { gateModel: row.gate_model } : {}),
	...(row.suppress_noop === 1 ? { suppressNoop: true } : row.suppress_noop === 0 ? { suppressNoop: false } : {}),
	...(row.misfire_policy ? { misfirePolicy: row.misfire_policy } : {}),
	...(row.track ? { track: row.track } : {}),
	...(row.owner_bot_id ? { ownerBotId: row.owner_bot_id } : {}),
	...(row.target_group_id ? { targetGroupId: row.target_group_id } : {}),
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

function parsePreviousRoutineJson(raw: string | null): BotRoutine | undefined {
	if (!raw) return undefined;
	try {
		return JSON.parse(raw) as BotRoutine;
	} catch {
		return undefined;
	}
}

const routineProposalFromRow = (row: RoutineProposalRow): BotRoutineProposal => {
	const previousRoutine = parsePreviousRoutineJson(row.previous_routine_json);
	return {
		id: row.id,
		botId: row.bot_id,
		runId: row.run_id,
		action: row.action,
		routineId: row.routine_id,
		name: row.name,
		prompt: row.prompt,
		schedule: row.schedule === null ? null : (JSON.parse(row.schedule) as TaskSchedule),
		enabled: row.enabled === null ? null : row.enabled === 1,
		expectedUpdatedAt: row.expected_updated_at,
		state: row.state,
		...(row.auto_applied === 1 ? { autoApplied: true } : {}),
		...(previousRoutine ? { previousRoutine } : {}),
		...(row.mode != null ? { mode: row.mode } : {}),
		...(row.suppress_noop != null ? { suppressNoop: row.suppress_noop === 1 } : {}),
		...(row.precheck_command !== undefined && row.precheck_command !== null
			? { precheckCommand: row.precheck_command }
			: {}),
		...(row.model !== undefined && row.model !== null ? { model: row.model } : {}),
		...(row.gate_model !== undefined && row.gate_model !== null ? { gateModel: row.gate_model } : {}),
		...(row.misfire_policy != null ? { misfirePolicy: row.misfire_policy } : {}),
		...(row.track != null ? { track: row.track } : {}),
		...(row.target_bot_id != null ? { targetBotId: row.target_bot_id } : {}),
		...(row.target_group_id === ""
			? { targetGroupId: null }
			: row.target_group_id !== undefined && row.target_group_id !== null
				? { targetGroupId: row.target_group_id }
				: {}),
		createdAt: row.created_at,
		resolvedAt: row.resolved_at,
		resultRoutineId: row.result_routine_id,
		error: row.error,
	};
};

const runFromRow = (row: RunRow): BotRun => ({
	id: row.id,
	botId: row.bot_id,
	...(row.group_id != null ? { groupId: row.group_id } : {}),
	routineId: row.routine_id,
	trigger: row.trigger,
	state: row.state,
	createdAt: row.created_at,
	startedAt: row.started_at,
	endedAt: row.ended_at,
	error: row.error,
	...(row.model != null ? { model: row.model } : {}),
	...(row.provider != null ? { provider: row.provider } : {}),
	...(row.input_tokens ? { inputTokens: row.input_tokens } : {}),
	...(row.output_tokens ? { outputTokens: row.output_tokens } : {}),
	...(row.cache_read_tokens ? { cacheReadTokens: row.cache_read_tokens } : {}),
	...(row.cache_write_tokens ? { cacheWriteTokens: row.cache_write_tokens } : {}),
	...(row.cost_usd ? { costUsd: row.cost_usd } : {}),
	...(row.turns ? { turns: row.turns } : {}),
});

const approvalFromRow = (row: ApprovalRow): BotApproval => ({
	id: row.id,
	botId: row.bot_id,
	...(row.group_id != null ? { groupId: row.group_id } : {}),
	runId: row.run_id,
	title: row.title,
	body: row.body,
	options: JSON.parse(row.options) as string[],
	state: row.state,
	...(row.risk_reason != null ? { riskReason: row.risk_reason } : {}),
	...(row.expires_at != null ? { expiresAt: row.expires_at } : {}),
	createdAt: row.created_at,
	resolvedAt: row.resolved_at,
});

const auditFromRow = (row: AuditRow): BotAuditEntry => ({
	id: row.id,
	botId: row.bot_id,
	runId: row.run_id,
	action: row.action,
	decision: row.decision,
	detail: row.detail,
	createdAt: row.created_at,
});

const groupFromRow = (row: GroupRow): BotGroup => ({
	id: row.id,
	name: row.name,
	notice: row.notice,
	memberIds: JSON.parse(row.member_ids) as string[],
	adminBotId: row.admin_bot_id,
	mode: row.mode,
	workDir: row.work_dir,
	kind: row.kind === "mission" ? "mission" : "persistent",
	originBotId: row.origin_bot_id ?? null,
	originRunId: row.origin_run_id ?? null,
	archived: row.archived === 1,
	section: row.section,
	pinned: row.pinned === 1,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

const groupMessageFromRow = (row: GroupMessageRow): BotGroupMessage => {
	const attachments = parseAttachmentsJson(row.attachments_json);
	const viewCard = row.view_card_json ? (JSON.parse(row.view_card_json) as BotGroupMessage["viewCard"]) : null;
	const stance: BotGroupMessageStance | null =
		row.stance === "opening" || row.stance === "input" || row.stance === "critique" || row.stance === "synthesis"
			? row.stance
			: null;
	return {
		id: row.id,
		groupId: row.group_id,
		runId: row.run_id,
		senderKind: row.sender_kind,
		senderBotId: row.sender_bot_id,
		...(row.companion_label ? { companionLabel: row.companion_label } : {}),
		content: row.content,
		mentions: JSON.parse(row.mentions) as string[],
		intent: row.intent,
		...(row.session_id ? { sessionId: row.session_id } : {}),
		...(typeof row.round === "number" && Number.isFinite(row.round) ? { round: row.round } : {}),
		...(stance ? { stance } : {}),
		...(viewCard ? { viewCard } : {}),
		...(attachments ? { attachments } : {}),
		...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
		createdAt: row.created_at,
	};
};

function parseStringArrayJson(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

function parsePassedByRoundJson(raw: string | null | undefined): Record<number, string[]> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<number, string[]> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			const roundNum = Number(key);
			if (!Number.isFinite(roundNum) || !Array.isArray(value)) continue;
			out[roundNum] = value.filter((item): item is string => typeof item === "string");
		}
		return out;
	} catch {
		return {};
	}
}

function parseStringRecordJson(raw: string | null | undefined): Record<string, string> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof v === "string" && v.trim()) out[k] = v.trim();
		}
		return out;
	} catch {
		return {};
	}
}

const groupSessionFromRow = (row: GroupSessionRow): BotGroupSession => {
	const participantLabels = parseStringRecordJson(row.participant_labels);
	return {
		id: row.id,
		groupId: row.group_id,
		groupName: row.group_name,
		initiatedByBotId: row.initiated_by_bot_id,
		originRunId: row.origin_run_id,
		topic: row.topic,
		status: row.status,
		currentRound: row.current_round,
		maxRounds: row.max_rounds,
		participantIds: parseStringArrayJson(row.participant_ids),
		...(Object.keys(participantLabels).length > 0 ? { participantLabels } : {}),
		activeSpeakerIds: parseStringArrayJson(row.active_speaker_ids),
		passedByRound: parsePassedByRoundJson(row.passed_by_round),
		conclusionSummary: row.conclusion_summary,
		humanIntervened: row.human_intervened === 1,
		syncWithOrigin: row.sync_with_origin === 1,
		startedAt: row.started_at,
		endedAt: row.ended_at,
	};
};

const delegationFromRow = (row: DelegationRow): BotDelegation => ({
	id: row.id,
	workRef: row.work_ref,
	fromBotId: row.from_bot_id,
	toBotId: row.to_bot_id,
	goal: row.goal,
	...(row.summary != null ? { summary: row.summary } : {}),
	...(row.group_id != null ? { groupId: row.group_id } : {}),
	...(row.from_run_id != null ? { fromRunId: row.from_run_id } : {}),
	...(row.parent_work_ref != null ? { parentWorkRef: row.parent_work_ref } : {}),
	state: row.state,
	result: row.result,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

function initials(name: string): string {
	const clean = name.trim();
	if (!clean) return "BT";
	const parts = clean.split(/\s+/);
	if (parts.length >= 2) return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
	return clean.slice(0, 2).toUpperCase();
}

const LOG_BATCH_INTERVAL_MS = 40;
const LOG_BATCH_MAX_SIZE = 64;

interface QueuedLogInput {
	botId: string;
	level: BotLogEntry["level"];
	message: string;
	runId: string | null;
	now: number;
	onFlushed?: (entry: BotLogEntry) => void;
}

export class LocalBotStore {
	readonly #db: DatabaseSync;
	readonly #memory: BotMemoryEngine;
	readonly #secretEnvelope: LocalSecretEnvelope;
	readonly #stmtCache = new Map<string, StatementSync>();
	#queuedLogs: QueuedLogInput[] = [];
	#logFlushTimer: NodeJS.Timeout | null = null;
	#closed = false;

	constructor(dbPath: string, options?: { safeStorage?: SafeStorageLike }) {
		this.#db = new DatabaseSync(dbPath);
		this.#secretEnvelope = new LocalSecretEnvelope(dbPath, {
			keyFileName: ".local-bot-store.key",
			safeStorage: options?.safeStorage,
		});
		this.#db.exec(
			"PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
		);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS bots (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				avatar TEXT NOT NULL,
				role TEXT,
				is_main INTEGER NOT NULL DEFAULT 0,
				avatar_shape TEXT,
				avatar_color TEXT,
				instructions TEXT NOT NULL,
				model TEXT NOT NULL,
				engine TEXT NOT NULL,
				status TEXT NOT NULL,
				section TEXT,
				pinned INTEGER NOT NULL DEFAULT 0,
				approval_mode TEXT,
				work_dir TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS messages (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				source TEXT,
				routine_name TEXT,
				sender_bot_id TEXT,
				work_ref TEXT,
				view_card_json TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_messages_bot_idx ON messages(bot_id, created_at);
			CREATE INDEX IF NOT EXISTS local_messages_bot_recent_idx ON messages(bot_id, created_at DESC);
			CREATE TABLE IF NOT EXISTS tool_steps (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				group_id TEXT,
				run_id TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				args_json TEXT NOT NULL,
				state TEXT NOT NULL,
				output_preview TEXT,
				started_at INTEGER NOT NULL,
				ended_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS local_tool_steps_bot_idx ON tool_steps(bot_id, started_at);
			CREATE TABLE IF NOT EXISTS routines (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				name TEXT NOT NULL,
				prompt TEXT NOT NULL,
				schedule TEXT NOT NULL,
				enabled INTEGER NOT NULL,
				next_run_at INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_routines_due_idx ON routines(enabled, next_run_at);
			CREATE TABLE IF NOT EXISTS routine_proposals (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				action TEXT NOT NULL,
				routine_id TEXT,
				name TEXT,
				prompt TEXT,
				schedule TEXT,
				enabled INTEGER,
				expected_updated_at INTEGER,
				state TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				resolved_at INTEGER,
				result_routine_id TEXT,
				error TEXT
			);
			CREATE INDEX IF NOT EXISTS local_routine_proposals_bot_idx ON routine_proposals(bot_id, created_at);
			CREATE TABLE IF NOT EXISTS runs (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				routine_id TEXT,
				trigger TEXT NOT NULL,
				state TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				started_at INTEGER,
				ended_at INTEGER,
				error TEXT
			);
			CREATE INDEX IF NOT EXISTS local_runs_bot_idx ON runs(bot_id, created_at);
			CREATE TABLE IF NOT EXISTS approvals (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT NOT NULL,
				title TEXT NOT NULL,
				body TEXT NOT NULL,
				options TEXT NOT NULL,
				state TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				resolved_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS audit (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT,
				action TEXT NOT NULL,
				decision TEXT NOT NULL,
				detail TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS groups (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				notice TEXT NOT NULL,
				member_ids TEXT NOT NULL,
				admin_bot_id TEXT,
				mode TEXT NOT NULL,
				work_dir TEXT,
				section TEXT,
				pinned INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS group_messages (
				id TEXT PRIMARY KEY,
				group_id TEXT NOT NULL,
				run_id TEXT,
				sender_kind TEXT NOT NULL,
				sender_bot_id TEXT,
				content TEXT NOT NULL,
				mentions TEXT NOT NULL,
				intent TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_group_messages_idx ON group_messages(group_id, created_at);
			CREATE INDEX IF NOT EXISTS local_group_messages_recent_idx ON group_messages(group_id, created_at DESC);
			CREATE TABLE IF NOT EXISTS delegations (
				id TEXT PRIMARY KEY,
				work_ref TEXT NOT NULL,
				from_bot_id TEXT NOT NULL,
				to_bot_id TEXT NOT NULL,
				goal TEXT NOT NULL,
				state TEXT NOT NULL,
				result TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS queued_runs (
				run_id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				prompt TEXT NOT NULL,
				source TEXT NOT NULL,
				routine_name TEXT,
				group_id TEXT,
				depth INTEGER NOT NULL DEFAULT 0,
				root_key TEXT NOT NULL,
				scheduled_for INTEGER,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_queued_runs_bot_idx ON queued_runs(bot_id, created_at);
			CREATE TABLE IF NOT EXISTS check_backs (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				note TEXT NOT NULL,
				fire_at INTEGER NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				fired_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS local_check_backs_due_idx ON check_backs(status, fire_at);
			CREATE TABLE IF NOT EXISTS routine_executions (
				occurrence_key TEXT PRIMARY KEY,
				routine_id TEXT NOT NULL,
				bot_id TEXT NOT NULL,
				scheduled_for INTEGER NOT NULL,
				run_id TEXT,
				status TEXT NOT NULL,
				consecutive_failures INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_routine_exec_bot_idx ON routine_executions(bot_id, created_at);
			CREATE INDEX IF NOT EXISTS local_routine_exec_routine_idx ON routine_executions(routine_id, updated_at);
			CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS read_cursors (
				target_key TEXT PRIMARY KEY,
				last_read_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bot_logs (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT,
				level TEXT NOT NULL,
				message TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_logs_bot_idx ON bot_logs(bot_id, created_at DESC);
			CREATE TABLE IF NOT EXISTS bot_file_watches (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				name TEXT NOT NULL,
				watch_path TEXT NOT NULL,
				glob TEXT NOT NULL DEFAULT '**/*',
				prompt_template TEXT NOT NULL,
				enabled INTEGER NOT NULL DEFAULT 1,
				cooldown_sec INTEGER NOT NULL DEFAULT 30,
				last_fired_at INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_file_watches_bot_idx ON bot_file_watches(bot_id, created_at DESC);
			CREATE TABLE IF NOT EXISTS bot_group_sessions (
				id TEXT PRIMARY KEY,
				group_id TEXT NOT NULL,
				group_name TEXT NOT NULL,
				initiated_by_bot_id TEXT,
				origin_run_id TEXT,
				topic TEXT NOT NULL,
				status TEXT NOT NULL,
				current_round INTEGER NOT NULL,
				max_rounds INTEGER NOT NULL,
				participant_ids TEXT NOT NULL,
				participant_labels TEXT NOT NULL DEFAULT '{}',
				active_speaker_ids TEXT NOT NULL,
				passed_by_round TEXT NOT NULL,
				conclusion_summary TEXT,
				human_intervened INTEGER NOT NULL DEFAULT 0,
				sync_with_origin INTEGER NOT NULL DEFAULT 0,
				started_at INTEGER NOT NULL,
				ended_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS bot_group_sessions_group_idx ON bot_group_sessions(group_id, started_at DESC);
			CREATE INDEX IF NOT EXISTS bot_group_sessions_origin_run_idx ON bot_group_sessions(origin_run_id);
		`);
		this.#ensureColumn("bots", "act_mode", "TEXT");
		this.#ensureColumn("bots", "computer_enabled", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("bots", "computer_takeover", "TEXT");
		this.#ensureColumn("bots", "cross_instance", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("bots", "approval_timeout_sec", "INTEGER");
		this.#ensureColumn("bots", "daily_budget_usd", "REAL");
		this.#ensureColumn("bots", "max_run_cost_usd", "REAL");
		this.#ensureColumn("bots", "trust_zone", "TEXT");
		this.#ensureColumn("bots", "quiet_hours_json", "TEXT");
		this.#ensureColumn("bots", "autonomy_track", "TEXT");
		this.#ensureColumn("runs", "group_id", "TEXT");
		this.#ensureColumn("runs", "model", "TEXT");
		this.#ensureColumn("runs", "provider", "TEXT");
		this.#ensureColumn("runs", "input_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "output_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cache_read_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cache_write_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cost_usd", "REAL DEFAULT 0");
		this.#ensureColumn("runs", "turns", "INTEGER DEFAULT 0");
		this.#ensureColumn("routines", "mode", "TEXT DEFAULT 'full'");
		this.#ensureColumn("routines", "model", "TEXT");
		this.#ensureColumn("routines", "precheck_command", "TEXT");
		this.#ensureColumn("routines", "gate_model", "TEXT");
		this.#ensureColumn("routines", "suppress_noop", "INTEGER DEFAULT 0");
		this.#ensureColumn("routines", "misfire_policy", "TEXT DEFAULT 'skip'");
		this.#ensureColumn("routines", "consecutive_failures", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("routines", "track", "TEXT");
		this.#ensureColumn("routines", "owner_bot_id", "TEXT");
		this.#ensureColumn("routines", "target_group_id", "TEXT");
		this.#ensureColumn("queued_runs", "attachments_json", "TEXT");
		this.#ensureColumn("queued_runs", "suppress_noop", "INTEGER");
		this.#ensureColumn("approvals", "expires_at", "INTEGER");
		this.#ensureColumn("approvals", "group_id", "TEXT");
		this.#ensureColumn("approvals", "risk_reason", "TEXT");
		this.#ensureColumn("routine_proposals", "auto_applied", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("routine_proposals", "previous_routine_json", "TEXT");
		this.#ensureColumn("routine_proposals", "mode", "TEXT");
		this.#ensureColumn("routine_proposals", "suppress_noop", "INTEGER");
		this.#ensureColumn("routine_proposals", "precheck_command", "TEXT");
		this.#ensureColumn("routine_proposals", "model", "TEXT");
		this.#ensureColumn("routine_proposals", "gate_model", "TEXT");
		this.#ensureColumn("routine_proposals", "misfire_policy", "TEXT");
		this.#ensureColumn("routine_proposals", "track", "TEXT");
		this.#ensureColumn("routine_proposals", "target_bot_id", "TEXT");
		this.#ensureColumn("routine_proposals", "target_group_id", "TEXT");
		this.#ensureColumn("check_backs", "suppress_noop", "INTEGER NOT NULL DEFAULT 1");
		this.#ensureColumn("delegations", "summary", "TEXT");
		this.#ensureColumn("delegations", "group_id", "TEXT");
		this.#ensureColumn("delegations", "from_run_id", "TEXT");
		this.#ensureColumn("delegations", "parent_work_ref", "TEXT");
		this.#ensureColumn("messages", "attachments_json", "TEXT");
		this.#ensureColumn("messages", "client_message_id", "TEXT");
		this.#ensureColumn("groups", "kind", "TEXT NOT NULL DEFAULT 'persistent'");
		this.#ensureColumn("groups", "origin_bot_id", "TEXT");
		this.#ensureColumn("groups", "origin_run_id", "TEXT");
		this.#ensureColumn("groups", "archived", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("group_messages", "view_card_json", "TEXT");
		this.#ensureColumn("group_messages", "attachments_json", "TEXT");
		this.#ensureColumn("group_messages", "client_message_id", "TEXT");
		this.#ensureColumn("group_messages", "session_id", "TEXT");
		this.#ensureColumn("group_messages", "round", "INTEGER");
		this.#ensureColumn("group_messages", "stance", "TEXT");
		this.#ensureColumn("group_messages", "companion_label", "TEXT");
		this.#ensureColumn("bot_group_sessions", "participant_labels", "TEXT NOT NULL DEFAULT '{}'");
		this.#db.exec(
			"CREATE INDEX IF NOT EXISTS local_group_messages_session_idx ON group_messages(session_id, created_at);",
		);
		this.#db.exec("CREATE INDEX IF NOT EXISTS local_group_messages_run_idx ON group_messages(group_id, run_id);");
		// Startup recovery: mark any stale running roundtable sessions as interrupted so crashes never leave stuck banners.
		this.#db
			.prepare(
				"UPDATE bot_group_sessions SET status = 'interrupted', active_speaker_ids = '[]', ended_at = COALESCE(ended_at, ?) WHERE status = 'running'",
			)
			.run(Date.now());
		if (!this.getSetting("migration.routine_failures_col_v1")) {
			// Backfill consecutive_failures onto routines table so pruneOldData(30) cannot wipe failure counters (#14).
			const rows = this.#db
				.prepare(
					`SELECT r.id, COALESCE((
						SELECT e.consecutive_failures FROM routine_executions e
						WHERE e.routine_id = r.id ORDER BY e.updated_at DESC LIMIT 1
					), 0) AS cf FROM routines r`,
				)
				.all() as unknown as Array<{ id: string; cf: number }>;
			for (const row of rows) {
				if (row.cf > 0) {
					this.#db.prepare("UPDATE routines SET consecutive_failures = ? WHERE id = ?").run(row.cf, row.id);
				}
			}
			this.setSetting("migration.routine_failures_col_v1", "1");
		}
		if (!this.getSetting("migration.inherit_default_v1")) {
			this.#db.prepare("UPDATE bots SET approval_mode = 'inherit' WHERE approval_mode = 'workspace-auto'").run();
			this.setSetting("migration.inherit_default_v1", "1");
		}
		if (!this.getSetting("migration.chief_prompt_v2")) {
			const bots = this.listBots();
			for (const b of bots) {
				if (!b.isMain) continue;
				const patch: UpdateBotInput = {};
				if (isLegacyDefaultChiefInstructions(b.instructions)) {
					patch.instructions = defaultChiefInstructions(detectChiefInstructionLang(b.instructions));
				}
				if (b.autonomyTrack !== "executive") {
					patch.autonomyTrack = "executive";
				}
				if (Object.keys(patch).length > 0) {
					this.updateBot(b.id, patch);
				}
			}
			this.setSetting("migration.chief_prompt_v1", "1");
			this.setSetting("migration.chief_prompt_v2", "1");
		}
		if (!this.getSetting("migration.chief_prompt_v3")) {
			const wsDefault = this.getWorkspaceSettings().defaultApprovalMode;
			const bots = this.listBots();
			for (const b of bots) {
				if (!b.isMain) continue;
				const patch: UpdateBotInput = {};
				if (isLegacyDefaultChiefInstructions(b.instructions)) {
					patch.instructions = defaultChiefInstructions(detectChiefInstructionLang(b.instructions));
				}
				if (b.autonomyTrack !== "executive") {
					patch.autonomyTrack = "executive";
				}
				if (b.approvalMode === "smart-auto" || (b.approvalMode === "inherit" && wsDefault === "smart-auto")) {
					patch.approvalMode = "executive-auto";
				}
				if (Object.keys(patch).length > 0) {
					this.updateBot(b.id, patch);
				}
			}
			this.setSetting("migration.chief_prompt_v3", "1");
		}
		this.#memory = new BotMemoryEngine(createNodeSqliteMemoryAdapter(this.#db));
	}

	#ensureColumn(table: string, column: string, def: string): void {
		const cols = this.#db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
		if (cols.some(col => col.name === column)) return;
		this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
	}

	#stmt(sql: string): StatementSync {
		let cached = this.#stmtCache.get(sql);
		if (!cached) {
			cached = this.#db.prepare(sql);
			this.#stmtCache.set(sql, cached);
		}
		return cached;
	}

	#tx<T>(fn: () => T): T {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const res = fn();
			this.#db.exec("COMMIT");
			return res;
		} catch (error) {
			try {
				this.#db.exec("ROLLBACK");
			} catch {
				// ignore rollback failure
			}
			throw error;
		}
	}

	close(): void {
		if (this.#closed) return;
		this.flushLogs();
		this.#closed = true;
		this.#stmtCache.clear();
		this.#db.close();
	}

	getSetting(key: string): string | null {
		if (this.#closed) return null;
		const row = this.#stmt("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
		return row?.value ?? null;
	}

	setSetting(key: string, value: string): void {
		if (this.#closed) return;
		this.#stmt(
			"INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		).run(key, value);
	}

	deleteSetting(key: string): void {
		if (this.#closed) return;
		this.#stmt("DELETE FROM settings WHERE key = ?").run(key);
	}

	listSettingsByPrefix(prefix: string): Array<{ key: string; value: string }> {
		if (this.#closed) return [];
		return this.#stmt("SELECT key, value FROM settings WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC").all(
			`${escapeLikePattern(prefix)}%`,
		) as unknown as Array<{ key: string; value: string }>;
	}

	getWorkspaceSettings(): BotWorkspaceSettings {
		const raw = this.getSetting("workspace_settings");
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as Partial<BotWorkspaceSettings>;
				if (
					parsed.defaultApprovalMode === "smart-auto" ||
					parsed.defaultApprovalMode === "executive-auto" ||
					parsed.defaultApprovalMode === "full-auto" ||
					parsed.defaultApprovalMode === "ask"
				) {
					return { defaultApprovalMode: parsed.defaultApprovalMode };
				}
			} catch {
				// Fall through to default settings.
			}
		}
		return { defaultApprovalMode: DEFAULT_GLOBAL_APPROVAL_POLICY };
	}

	updateWorkspaceSettings(patch: Partial<BotWorkspaceSettings>): BotWorkspaceSettings {
		const current = this.getWorkspaceSettings();
		const nextMode =
			patch.defaultApprovalMode === "smart-auto" ||
			patch.defaultApprovalMode === "executive-auto" ||
			patch.defaultApprovalMode === "full-auto" ||
			patch.defaultApprovalMode === "ask"
				? patch.defaultApprovalMode
				: current.defaultApprovalMode;
		const next: BotWorkspaceSettings = { defaultApprovalMode: nextMode };
		this.setSetting("workspace_settings", JSON.stringify(next));
		return next;
	}

	getExecutiveSettings(): BotExecutiveSettings {
		const defaults = defaultExecutiveSettings();
		const raw = this.getSetting("executive_settings");
		if (!raw) return defaults;
		try {
			const parsed = JSON.parse(raw) as Partial<BotExecutiveSettings>;
			const quietHours: BotQuietHours = {
				enabled:
					typeof parsed.quietHours?.enabled === "boolean"
						? parsed.quietHours.enabled
						: defaults.quietHours.enabled,
				startHour:
					typeof parsed.quietHours?.startHour === "number" && Number.isFinite(parsed.quietHours.startHour)
						? Math.max(0, Math.min(23, Math.floor(parsed.quietHours.startHour)))
						: defaults.quietHours.startHour,
				endHour:
					typeof parsed.quietHours?.endHour === "number" && Number.isFinite(parsed.quietHours.endHour)
						? Math.max(0, Math.min(23, Math.floor(parsed.quietHours.endHour)))
						: defaults.quietHours.endHour,
				timezone:
					typeof parsed.quietHours?.timezone === "string" && parsed.quietHours.timezone.trim()
						? parsed.quietHours.timezone.trim()
						: defaults.quietHours.timezone,
			};
			const enabledSources: Record<ActivitySourceId, boolean> = {
				...defaults.activitySources.enabledSources,
				...(parsed.activitySources?.enabledSources ?? {}),
			};
			const excludedPaths = Array.isArray(parsed.activitySources?.excludedPaths)
				? parsed.activitySources.excludedPaths.filter(
						(p): p is string => typeof p === "string" && p.trim().length > 0,
					)
				: defaults.activitySources.excludedPaths;
			const messagingChannels: MessagingChannelConfig[] = Array.isArray(parsed.messagingChannels)
				? parsed.messagingChannels.filter(
						(ch): ch is MessagingChannelConfig =>
							typeof ch === "object" && ch !== null && typeof ch.id === "string" && typeof ch.kind === "string",
					)
				: [];
			return {
				enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : defaults.enabled,
				autonomyTrack:
					parsed.autonomyTrack === "standard" || parsed.autonomyTrack === "executive"
						? parsed.autonomyTrack
						: defaults.autonomyTrack,
				quietHours,
				heartbeatIntervalMin:
					typeof parsed.heartbeatIntervalMin === "number" && Number.isFinite(parsed.heartbeatIntervalMin)
						? Math.max(5, Math.min(1440, Math.floor(parsed.heartbeatIntervalMin)))
						: defaults.heartbeatIntervalMin,
				sleepDreamIntervalHours:
					typeof parsed.sleepDreamIntervalHours === "number" && Number.isFinite(parsed.sleepDreamIntervalHours)
						? Math.max(1, Math.min(168, Math.floor(parsed.sleepDreamIntervalHours)))
						: defaults.sleepDreamIntervalHours,
				proactiveDailyQuota:
					typeof parsed.proactiveDailyQuota === "number" && Number.isFinite(parsed.proactiveDailyQuota)
						? Math.max(0, Math.min(50, Math.floor(parsed.proactiveDailyQuota)))
						: defaults.proactiveDailyQuota,
				allowSpeculativeWorktrees:
					typeof parsed.allowSpeculativeWorktrees === "boolean"
						? parsed.allowSpeculativeWorktrees
						: defaults.allowSpeculativeWorktrees,
				deferExternalWritesToInbox:
					typeof parsed.deferExternalWritesToInbox === "boolean"
						? parsed.deferExternalWritesToInbox
						: defaults.deferExternalWritesToInbox,
				enableVoiceBriefing:
					typeof parsed.enableVoiceBriefing === "boolean"
						? parsed.enableVoiceBriefing
						: defaults.enableVoiceBriefing,
				activitySources: {
					enabledSources,
					excludedPaths,
					maxScanDays:
						typeof parsed.activitySources?.maxScanDays === "number" &&
						Number.isFinite(parsed.activitySources.maxScanDays)
							? Math.max(1, Math.min(90, Math.floor(parsed.activitySources.maxScanDays)))
							: defaults.activitySources.maxScanDays,
					screenpipeMcpServer:
						typeof parsed.activitySources?.screenpipeMcpServer === "string"
							? parsed.activitySources.screenpipeMcpServer
							: null,
					activityWatchMcpServer:
						typeof parsed.activitySources?.activityWatchMcpServer === "string"
							? parsed.activitySources.activityWatchMcpServer
							: null,
				},
				messagingChannels,
				...(typeof parsed.salienceThreshold === "number" && Number.isFinite(parsed.salienceThreshold)
					? { salienceThreshold: Math.max(0, Math.min(1, parsed.salienceThreshold)) }
					: { salienceThreshold: defaults.salienceThreshold }),
				shadowAdvisorEnabled:
					typeof parsed.shadowAdvisorEnabled === "boolean"
						? parsed.shadowAdvisorEnabled
						: (defaults.shadowAdvisorEnabled ?? true),
				shadowAdvisorMaxRounds:
					typeof parsed.shadowAdvisorMaxRounds === "number" && Number.isFinite(parsed.shadowAdvisorMaxRounds)
						? Math.max(0, Math.min(3, Math.floor(parsed.shadowAdvisorMaxRounds)))
						: (defaults.shadowAdvisorMaxRounds ?? 2),
			};
		} catch {
			return defaults;
		}
	}

	updateExecutiveSettings(patch: Partial<BotExecutiveSettings>): BotExecutiveSettings {
		const current = this.getExecutiveSettings();
		const sanitizedChannels = Array.isArray(patch.messagingChannels)
			? patch.messagingChannels.map(rawCh => {
					const rec = rawCh as MessagingChannelConfig & {
						botToken?: string;
						signingSecret?: string;
						headers?: Record<string, string>;
					};
					const secretKey = `executive_channel_secret:${rec.id}`;
					const rawStoredSecret = this.getSetting(secretKey);
					const unreadableStoredSecret =
						rawStoredSecret !== null && this.#secretEnvelope.hasUnreadableCiphertext(rawStoredSecret);
					const existingSecret = unreadableStoredSecret ? null : this.getChannelSecret(rec.id);
					const hasNewBotToken = typeof rec.botToken === "string" && rec.botToken.trim().length > 0;
					const hasNewSigningSecret = typeof rec.signingSecret === "string" && rec.signingSecret.trim().length > 0;
					const hasNewHeaders = Boolean(rec.headers && typeof rec.headers === "object");
					let secretChanged = false;
					const nextSecret: StoredChannelSecret = { ...(existingSecret ?? {}) };
					if (hasNewBotToken) {
						nextSecret.botToken = rec.botToken!.trim();
						secretChanged = true;
					}
					if (hasNewSigningSecret) {
						nextSecret.signingSecret = rec.signingSecret!.trim();
						secretChanged = true;
					}
					if (hasNewHeaders) {
						nextSecret.headers = { ...rec.headers };
						secretChanged = true;
					}
					if (unreadableStoredSecret) {
						// Preserve unreadable ciphertext unless the patch explicitly supplies a replacement primary secret.
						const hasReplacementSecret =
							rec.kind === "telegram" ? hasNewBotToken : hasNewSigningSecret || hasNewBotToken;
						if (hasReplacementSecret) {
							this.setChannelSecret(rec.id, nextSecret);
						}
					} else if (secretChanged) {
						this.setChannelSecret(rec.id, nextSecret);
					}
					const clean: MessagingChannelConfig = {
						id: rec.id,
						kind: rec.kind,
						name: rec.name,
						enabled: Boolean(rec.enabled),
						botTokenConfigured: Boolean(
							nextSecret.botToken ||
								nextSecret.signingSecret ||
								rec.botTokenConfigured ||
								unreadableStoredSecret,
						),
						chatId: rec.chatId ?? null,
						webhookUrl: rec.webhookUrl ?? null,
						...(rec.deliverTiers ? { deliverTiers: [...rec.deliverTiers] } : {}),
						...(typeof rec.allowApprovals === "boolean" ? { allowApprovals: rec.allowApprovals } : {}),
						...(typeof rec.allowInboundCommands === "boolean"
							? { allowInboundCommands: rec.allowInboundCommands }
							: {}),
						updatedAt: Date.now(),
					};
					return clean;
				})
			: current.messagingChannels;

		if (Array.isArray(patch.messagingChannels)) {
			const keptIds = new Set(sanitizedChannels.map(ch => ch.id));
			const secretRows = this.#stmt("SELECT key FROM settings WHERE key LIKE 'executive_channel_secret:%'").all() as
				| Array<{ key: string }>
				| undefined;
			for (const row of secretRows ?? []) {
				const channelId = row.key.slice("executive_channel_secret:".length);
				if (!keptIds.has(channelId)) {
					this.deleteSetting(row.key);
				}
			}
		}

		const next: BotExecutiveSettings = {
			...current,
			...(typeof patch.enabled === "boolean" ? { enabled: patch.enabled } : {}),
			...(patch.autonomyTrack === "standard" || patch.autonomyTrack === "executive"
				? { autonomyTrack: patch.autonomyTrack }
				: {}),
			quietHours: patch.quietHours
				? {
						enabled:
							typeof patch.quietHours.enabled === "boolean"
								? patch.quietHours.enabled
								: current.quietHours.enabled,
						startHour:
							typeof patch.quietHours.startHour === "number" && Number.isFinite(patch.quietHours.startHour)
								? Math.max(0, Math.min(23, Math.floor(patch.quietHours.startHour)))
								: current.quietHours.startHour,
						endHour:
							typeof patch.quietHours.endHour === "number" && Number.isFinite(patch.quietHours.endHour)
								? Math.max(0, Math.min(23, Math.floor(patch.quietHours.endHour)))
								: current.quietHours.endHour,
						timezone:
							typeof patch.quietHours.timezone === "string" && patch.quietHours.timezone.trim()
								? patch.quietHours.timezone.trim()
								: current.quietHours.timezone,
					}
				: current.quietHours,
			...(typeof patch.heartbeatIntervalMin === "number" && Number.isFinite(patch.heartbeatIntervalMin)
				? { heartbeatIntervalMin: Math.max(5, Math.min(1440, Math.floor(patch.heartbeatIntervalMin))) }
				: {}),
			...(typeof patch.sleepDreamIntervalHours === "number" && Number.isFinite(patch.sleepDreamIntervalHours)
				? { sleepDreamIntervalHours: Math.max(1, Math.min(168, Math.floor(patch.sleepDreamIntervalHours))) }
				: {}),
			...(typeof patch.proactiveDailyQuota === "number" && Number.isFinite(patch.proactiveDailyQuota)
				? { proactiveDailyQuota: Math.max(0, Math.min(50, Math.floor(patch.proactiveDailyQuota))) }
				: {}),
			...(typeof patch.allowSpeculativeWorktrees === "boolean"
				? { allowSpeculativeWorktrees: patch.allowSpeculativeWorktrees }
				: {}),
			...(typeof patch.deferExternalWritesToInbox === "boolean"
				? { deferExternalWritesToInbox: patch.deferExternalWritesToInbox }
				: {}),
			...(typeof patch.enableVoiceBriefing === "boolean" ? { enableVoiceBriefing: patch.enableVoiceBriefing } : {}),
			activitySources: patch.activitySources
				? {
						enabledSources: {
							...current.activitySources.enabledSources,
							...(patch.activitySources.enabledSources ?? {}),
						},
						excludedPaths: Array.isArray(patch.activitySources.excludedPaths)
							? patch.activitySources.excludedPaths.filter(
									(p): p is string => typeof p === "string" && p.trim().length > 0,
								)
							: current.activitySources.excludedPaths,
						maxScanDays:
							typeof patch.activitySources.maxScanDays === "number" &&
							Number.isFinite(patch.activitySources.maxScanDays)
								? Math.max(1, Math.min(90, Math.floor(patch.activitySources.maxScanDays)))
								: current.activitySources.maxScanDays,
						screenpipeMcpServer:
							patch.activitySources.screenpipeMcpServer !== undefined
								? patch.activitySources.screenpipeMcpServer
								: current.activitySources.screenpipeMcpServer,
						activityWatchMcpServer:
							patch.activitySources.activityWatchMcpServer !== undefined
								? patch.activitySources.activityWatchMcpServer
								: current.activitySources.activityWatchMcpServer,
					}
				: current.activitySources,
			messagingChannels: sanitizedChannels,
			...(typeof patch.salienceThreshold === "number" && Number.isFinite(patch.salienceThreshold)
				? { salienceThreshold: Math.max(0, Math.min(1, patch.salienceThreshold)) }
				: {}),
			...(typeof patch.shadowAdvisorEnabled === "boolean"
				? { shadowAdvisorEnabled: patch.shadowAdvisorEnabled }
				: {}),
			...(typeof patch.shadowAdvisorMaxRounds === "number" && Number.isFinite(patch.shadowAdvisorMaxRounds)
				? { shadowAdvisorMaxRounds: Math.max(0, Math.min(3, Math.floor(patch.shadowAdvisorMaxRounds))) }
				: {}),
		};
		this.setSetting("executive_settings", JSON.stringify(next));
		return next;
	}

	getChannelSecret(channelId: string): StoredChannelSecret | null {
		const key = `executive_channel_secret:${channelId}`;
		const raw = this.getSetting(key);
		if (!raw) return null;
		const decrypted = this.#secretEnvelope.decrypt(raw);
		if (!decrypted) return null;
		try {
			const parsed = JSON.parse(decrypted) as StoredChannelSecret;
			if (typeof parsed !== "object" || parsed === null) return null;
			if (!this.#secretEnvelope.isEncrypted(raw)) {
				this.setSetting(key, this.#secretEnvelope.encrypt(decrypted));
			}
			return parsed;
		} catch {
			return null;
		}
	}

	setChannelSecret(channelId: string, secret: StoredChannelSecret | null): void {
		if (this.#closed) return;
		const key = `executive_channel_secret:${channelId}`;
		if (!secret) {
			this.deleteSetting(key);
			return;
		}
		this.setSetting(key, this.#secretEnvelope.encrypt(JSON.stringify(secret)));
	}

	getChannelManagerState(): Partial<ChannelManagerPersistedState> | null {
		const raw = this.getSetting("executive_channel_state");
		if (!raw) return null;
		try {
			const parsed = JSON.parse(raw) as Partial<ChannelManagerPersistedState>;
			return typeof parsed === "object" && parsed !== null ? parsed : null;
		} catch {
			return null;
		}
	}

	setChannelManagerState(state: ChannelManagerPersistedState | null): void {
		if (!state) {
			this.deleteSetting("executive_channel_state");
			return;
		}
		this.setSetting("executive_channel_state", JSON.stringify(state));
	}

	getCompanionBridgeConfig(): CompanionBridgeStoredConfig | null {
		const raw = this.getSetting("companion_bridge_config");
		if (!raw) return null;
		const decrypted = this.#secretEnvelope.decrypt(raw);
		if (!decrypted) return null;
		try {
			const parsed = JSON.parse(decrypted) as Partial<CompanionBridgeStoredConfig>;
			if (
				typeof parsed.remoteUrl === "string" &&
				parsed.remoteUrl.trim() &&
				typeof parsed.token === "string" &&
				parsed.token
			) {
				if (!this.#secretEnvelope.isEncrypted(raw)) {
					this.setSetting("companion_bridge_config", this.#secretEnvelope.encrypt(decrypted));
				}
				return { remoteUrl: parsed.remoteUrl.trim(), token: parsed.token };
			}
			return null;
		} catch {
			return null;
		}
	}

	setCompanionBridgeConfig(config: CompanionBridgeStoredConfig | null): void {
		if (this.#closed) return;
		if (!config) {
			this.deleteSetting("companion_bridge_config");
			return;
		}
		this.setSetting(
			"companion_bridge_config",
			this.#secretEnvelope.encrypt(JSON.stringify({ remoteUrl: config.remoteUrl.trim(), token: config.token })),
		);
	}

	getCompanionBridgeConfigs(): CompanionBridgeStoredConfig[] {
		const raw = this.getSetting("companion_bridge_configs");
		if (raw) {
			const decrypted = this.#secretEnvelope.decrypt(raw);
			if (decrypted) {
				try {
					const parsed = JSON.parse(decrypted) as unknown;
					if (Array.isArray(parsed)) {
						const valid: CompanionBridgeStoredConfig[] = [];
						for (const item of parsed) {
							if (
								item &&
								typeof item === "object" &&
								typeof (item as Partial<CompanionBridgeStoredConfig>).remoteUrl === "string" &&
								(item as Partial<CompanionBridgeStoredConfig>).remoteUrl!.trim() &&
								typeof (item as Partial<CompanionBridgeStoredConfig>).token === "string" &&
								(item as Partial<CompanionBridgeStoredConfig>).token
							) {
								valid.push({
									remoteUrl: (item as CompanionBridgeStoredConfig).remoteUrl.trim(),
									token: (item as CompanionBridgeStoredConfig).token,
								});
							}
						}
						if (!this.#secretEnvelope.isEncrypted(raw) && valid.length > 0) {
							this.setSetting("companion_bridge_configs", this.#secretEnvelope.encrypt(JSON.stringify(valid)));
						}
						if (valid.length > 0) return valid;
					}
				} catch {
					// fall through to single-config migration fallback
				}
			}
		}
		const legacy = this.getCompanionBridgeConfig();
		return legacy ? [legacy] : [];
	}

	setCompanionBridgeConfigs(configs: CompanionBridgeStoredConfig[]): void {
		if (this.#closed) return;
		const normalized = configs
			.filter(item => item.remoteUrl.trim().length > 0 && item.token.length > 0)
			.map(item => ({ remoteUrl: item.remoteUrl.trim(), token: item.token }));
		if (normalized.length === 0) {
			this.deleteSetting("companion_bridge_configs");
			this.deleteSetting("companion_bridge_config");
			return;
		}
		this.setSetting("companion_bridge_configs", this.#secretEnvelope.encrypt(JSON.stringify(normalized)));
		this.setCompanionBridgeConfig(normalized[normalized.length - 1]!);
	}

	getOrCreateCompanionNodeId(): string {
		const existing = this.getSetting("companion_node_id");
		if (existing?.trim()) return existing.trim();
		const created = `node-${randomUUID()}`;
		this.setSetting("companion_node_id", created);
		return created;
	}

	/**
	 * Synchronizes the 4 Chief executive background-track routines (`heartbeat`,
	 * `sleep_dream`, `proactive_exec`, `weekly_evolution`) with `settings`:
	 * - When `settings.enabled === false`: pauses existing T1–T4 tracks (`enabled: false, nextRunAt: null`).
	 * - When `settings.enabled !== false`: idempotently creates missing T1–T4 tracks, ensures they
	 *   are enabled, and updates schedules + `nextRunAt` whenever intervals or timezone changed.
	 */
	syncChiefExecutiveRoutines(
		botId: string,
		settingsOverride?: BotExecutiveSettings,
		options?: { forceEnable?: boolean },
	): BotRoutine[] {
		const bot = this.getBot(botId);
		if (!bot) return [];
		const settings = settingsOverride ?? this.getExecutiveSettings();
		const tz = settings.quietHours.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		const existing = this.listRoutines(botId);
		const now = Date.now();
		const shouldEnable = settings.enabled !== false && settings.autonomyTrack !== "standard";

		if (!shouldEnable) {
			for (const routine of existing) {
				if (!routine.track || !EXECUTIVE_TRACK_SET.has(routine.track)) continue;
				if (routine.enabled || routine.nextRunAt !== null) {
					this.updateRoutine(routine.id, { enabled: false, nextRunAt: null });
				}
			}
			return this.listRoutines(botId).filter(r => r.track != null && EXECUTIVE_TRACK_SET.has(r.track));
		}

		const specs: Array<{
			track: Exclude<BotRoutineTrack, "custom">;
			name: string;
			schedule: TaskSchedule;
			prompt: string;
		}> = [
			{
				track: "heartbeat",
				name: "T1 Lightweight Patrol (Heartbeat)",
				schedule: { kind: "interval", everyMs: settings.heartbeatIntervalMin * 60_000, anchor: now },
				prompt:
					"Run a quiet incremental check: inspect user_activity_digest, due open_loop items, and completed async delegations. Record genuine signals in inner_thought or reply [HEARTBEAT_OK] if nothing needs attention.",
			},
			{
				track: "sleep_dream",
				name: "T2 Sleep-Time Compute & Auto-Dream",
				schedule: { kind: "interval", everyMs: settings.sleepDreamIntervalHours * 60 * 60_000, anchor: now },
				prompt:
					"Consolidate cross-tool activity and memories (superseding contradicted facts and linking related items), distill MEMORY.md (<=200 lines) and USER.md, pre-reason active themes into SLEEP_PRECOMPUTE.md, and sync durable insights to omp_memory / external Memory MCPs.",
			},
			{
				track: "proactive_exec",
				name: "T3 Proactive Execution & Daily Pulse",
				schedule: { kind: "cron", expr: "0 9 * * *", tz },
				prompt:
					"Review pending inner_thought candidates and due open_loop items. Pick the highest-ROI 1-2 opportunities, dispatch quarantined researchers or speculative prototypers when warranted, and deliver verified results via deliver_briefing.",
			},
			{
				track: "weekly_evolution",
				name: "T4 Weekly Self-Evolution & Living Mirror",
				schedule: { kind: "cron", expr: "0 10 * * 0", tz },
				prompt:
					"Review the past week's feedback weights, skill stats, routine noise, and cross-tool activity vs USER.md goals. Save proven workflows via bot_save_skill, write reflections/weekly-YYYY-WNN.md, and deliver a candid Living Mirror briefing.",
			},
		];

		for (const spec of specs) {
			const found = existing.find(r => r.track === spec.track);
			if (!found) {
				const nextRunAt = nextFireAfter(spec.schedule, now);
				this.createRoutine(
					{
						botId,
						name: spec.name,
						prompt: spec.prompt,
						schedule: spec.schedule,
						enabled: true,
						mode: "heartbeat",
						suppressNoop: true,
						misfirePolicy: "skip",
						track: spec.track,
						ownerBotId: botId,
					},
					nextRunAt,
				);
				continue;
			}

			let nextSchedule: TaskSchedule = found.schedule;
			let scheduleChanged = false;
			if (spec.track === "heartbeat" || spec.track === "sleep_dream") {
				const targetEveryMs = spec.schedule.kind === "interval" ? spec.schedule.everyMs : 0;
				if (found.schedule.kind === "interval" && found.schedule.everyMs !== targetEveryMs) {
					nextSchedule = { kind: "interval", everyMs: targetEveryMs, anchor: now };
					scheduleChanged = true;
				}
			} else if (found.schedule.kind === "cron" && (found.schedule.tz ?? "") !== tz) {
				nextSchedule = { ...found.schedule, tz };
				scheduleChanged = true;
			}

			const allowReenable = options?.forceEnable === true;
			if (!found.enabled && !allowReenable) {
				if (scheduleChanged) {
					this.updateRoutine(found.id, { schedule: nextSchedule, nextRunAt: null });
				}
				continue;
			}
			if (scheduleChanged || !found.enabled || found.nextRunAt === null) {
				const nextRunAt = nextFireAfter(nextSchedule, now);
				this.updateRoutine(found.id, {
					...(scheduleChanged ? { schedule: nextSchedule } : {}),
					enabled: true,
					nextRunAt,
				});
				if (!found.enabled) {
					this.resetRoutineFailures(found.id, now);
				}
			}
		}

		return this.listRoutines(botId).filter(r => r.track != null && EXECUTIVE_TRACK_SET.has(r.track));
	}

	/**
	 * Idempotently ensures Chief's 4 executive background-track routines exist and match
	 * requested enabled state; delegates to `syncChiefExecutiveRoutines`.
	 */
	ensureChiefExecutiveRoutines(botId: string, options?: { enabled?: boolean }): BotRoutine[] {
		const settings = this.getExecutiveSettings();
		const effectiveSettings = options?.enabled !== undefined ? { ...settings, enabled: options.enabled } : settings;
		return this.syncChiefExecutiveRoutines(botId, effectiveSettings);
	}

	ensureChiefBot(defaultWorkRoot: string): BotProfile {
		const existing = this.listBots();
		const main = existing.find(bot => bot.isMain);
		if (main) {
			const patch: UpdateBotInput = {};
			if (isLegacyDefaultChiefInstructions(main.instructions)) {
				patch.instructions = defaultChiefInstructions(detectChiefInstructionLang(main.instructions));
			}
			if (!main.autonomyTrack) {
				patch.autonomyTrack = "executive";
			}
			if (Object.keys(patch).length > 0) {
				return this.updateBot(main.id, patch) ?? main;
			}
			return main;
		}
		if (existing.length > 0) return existing[0]!;
		const chief = this.createBot({
			name: "Chief",
			role: "Chief of Staff",
			isMain: true,
			avatar: "CH",
			avatarShape: "squircle",
			avatarColor: "#4F7DF3",
			approvalMode: "executive-auto",
			autonomyTrack: "executive",
			pinned: true,
			instructions: defaultChiefInstructions("zh"),
			workDir: path.join(defaultWorkRoot, "chief"),
		});
		this.updateBotStatus(chief.id, "ready");
		this.addMessage(
			chief.id,
			"assistant",
			"你好，我是 **Chief**（个人核心幕僚长）。你可以直接向我下达任务、让我组建专职团队，或者随口告诉我你希望调整的巡检节奏与关注重点 — 先告诉我你想完成什么？",
			null,
			{ source: "chat" },
		);
		return this.getBot(chief.id)!;
	}

	listBots(): BotProfile[] {
		const rows = this.#db
			.prepare("SELECT * FROM bots ORDER BY is_main DESC, created_at ASC")
			.all() as unknown as BotRow[];
		return rows.map(botFromRow);
	}

	getBot(id: string): BotProfile | null {
		const row = this.#db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as unknown as BotRow | undefined;
		return row ? botFromRow(row) : null;
	}

	createBot(input: CreateBotInput): BotProfile {
		const now = Date.now();
		const name = input.name.trim() || "Bot";
		const approvalTimeoutSec =
			typeof input.approvalTimeoutSec === "number" &&
			Number.isFinite(input.approvalTimeoutSec) &&
			input.approvalTimeoutSec > 0
				? Math.max(30, Math.min(86_400, Math.round(input.approvalTimeoutSec)))
				: 600;
		const bot: BotProfile = {
			id: randomUUID(),
			name,
			avatar: input.avatar?.trim() || initials(name),
			role: input.role?.trim().slice(0, 48) || undefined,
			isMain: input.isMain === true,
			avatarShape: input.avatarShape?.trim() || undefined,
			avatarColor: input.avatarColor?.trim() || undefined,
			instructions: input.instructions?.trim() ?? "",
			model: input.model?.trim() ?? "",
			engine: input.engine ?? "omp",
			status: "ready",
			section: input.section ?? null,
			pinned: input.pinned === true,
			approvalMode: input.approvalMode ?? "inherit",
			workDir: input.workDir ?? null,
			actMode: input.actMode ?? "auto",
			computerEnabled: input.computerEnabled === true,
			computerTakeover: input.computerTakeover ?? "fallback",
			crossInstance: input.crossInstance === true,
			approvalTimeoutSec,
			...(typeof input.dailyBudgetUsd === "number" &&
			Number.isFinite(input.dailyBudgetUsd) &&
			input.dailyBudgetUsd > 0
				? { dailyBudgetUsd: input.dailyBudgetUsd }
				: {}),
			...(typeof input.maxRunCostUsd === "number" && Number.isFinite(input.maxRunCostUsd) && input.maxRunCostUsd > 0
				? { maxRunCostUsd: input.maxRunCostUsd }
				: {}),
			...(input.trustZone === "privileged" || input.trustZone === "quarantined"
				? { trustZone: input.trustZone }
				: {}),
			...(input.quietHours ? { quietHours: input.quietHours } : {}),
			...(input.autonomyTrack === "standard" || input.autonomyTrack === "executive"
				? { autonomyTrack: input.autonomyTrack }
				: {}),
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO bots(
					id, name, avatar, role, is_main, avatar_shape, avatar_color,
					instructions, model, engine, status, section, pinned, approval_mode, work_dir,
					act_mode, computer_enabled, computer_takeover, cross_instance, approval_timeout_sec,
					daily_budget_usd, max_run_cost_usd, trust_zone, quiet_hours_json, autonomy_track,
					created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				bot.id,
				bot.name,
				bot.avatar,
				bot.role ?? null,
				bot.isMain ? 1 : 0,
				bot.avatarShape ?? null,
				bot.avatarColor ?? null,
				bot.instructions,
				bot.model,
				bot.engine,
				bot.status,
				bot.section ?? null,
				bot.pinned ? 1 : 0,
				bot.approvalMode ?? "inherit",
				bot.workDir ?? null,
				bot.actMode ?? "auto",
				bot.computerEnabled ? 1 : 0,
				bot.computerTakeover ?? "fallback",
				bot.crossInstance ? 1 : 0,
				bot.approvalTimeoutSec ?? 600,
				bot.dailyBudgetUsd ?? null,
				bot.maxRunCostUsd ?? null,
				bot.trustZone ?? null,
				bot.quietHours ? JSON.stringify(bot.quietHours) : null,
				bot.autonomyTrack ?? null,
				bot.createdAt,
				bot.updatedAt,
			);
		return bot;
	}

	updateBot(id: string, patch: UpdateBotInput): BotProfile | null {
		const current = this.getBot(id);
		if (!current) return null;
		const nextName = patch.name !== undefined ? patch.name.trim() || current.name : current.name;
		const approvalTimeoutSec =
			patch.approvalTimeoutSec !== undefined &&
			Number.isFinite(patch.approvalTimeoutSec) &&
			patch.approvalTimeoutSec > 0
				? Math.max(30, Math.min(86_400, Math.round(patch.approvalTimeoutSec)))
				: patch.approvalTimeoutSec === 0
					? 600
					: (current.approvalTimeoutSec ?? 600);
		const nextTrustZone: BotTrustZone | undefined =
			patch.trustZone === "privileged" || patch.trustZone === "quarantined" ? patch.trustZone : current.trustZone;
		const nextQuietHours: BotQuietHours | undefined =
			patch.quietHours !== undefined ? patch.quietHours : current.quietHours;
		const nextAutonomyTrack: BotAutonomyTrack | undefined =
			patch.autonomyTrack === "standard" || patch.autonomyTrack === "executive"
				? patch.autonomyTrack
				: current.autonomyTrack;
		const next: BotProfile = {
			...current,
			...patch,
			name: nextName,
			role: patch.role !== undefined ? patch.role.trim().slice(0, 48) || undefined : current.role,
			avatar: patch.avatar !== undefined ? patch.avatar.trim() || initials(nextName) : current.avatar,
			instructions: patch.instructions !== undefined ? patch.instructions.trim() : current.instructions,
			model: patch.model !== undefined ? patch.model.trim() : current.model,
			approvalMode: patch.approvalMode ?? current.approvalMode ?? "inherit",
			actMode: patch.actMode ?? current.actMode ?? "auto",
			computerEnabled:
				patch.computerEnabled !== undefined ? Boolean(patch.computerEnabled) : Boolean(current.computerEnabled),
			computerTakeover: patch.computerTakeover ?? current.computerTakeover ?? "fallback",
			crossInstance:
				patch.crossInstance !== undefined ? Boolean(patch.crossInstance) : Boolean(current.crossInstance),
			approvalTimeoutSec,
			dailyBudgetUsd:
				patch.dailyBudgetUsd !== undefined
					? typeof patch.dailyBudgetUsd === "number" &&
						Number.isFinite(patch.dailyBudgetUsd) &&
						patch.dailyBudgetUsd > 0
						? patch.dailyBudgetUsd
						: null
					: (current.dailyBudgetUsd ?? null),
			maxRunCostUsd:
				patch.maxRunCostUsd !== undefined
					? typeof patch.maxRunCostUsd === "number" &&
						Number.isFinite(patch.maxRunCostUsd) &&
						patch.maxRunCostUsd > 0
						? patch.maxRunCostUsd
						: null
					: (current.maxRunCostUsd ?? null),
			...(nextTrustZone ? { trustZone: nextTrustZone } : {}),
			...(nextQuietHours ? { quietHours: nextQuietHours } : {}),
			...(nextAutonomyTrack ? { autonomyTrack: nextAutonomyTrack } : {}),
			updatedAt: Date.now(),
		};
		this.#db
			.prepare(
				`UPDATE bots SET
					name = ?, avatar = ?, role = ?, avatar_shape = ?, avatar_color = ?,
					instructions = ?, model = ?, section = ?, pinned = ?, approval_mode = ?, work_dir = ?,
					act_mode = ?, computer_enabled = ?, computer_takeover = ?, cross_instance = ?, approval_timeout_sec = ?,
					daily_budget_usd = ?, max_run_cost_usd = ?, trust_zone = ?, quiet_hours_json = ?, autonomy_track = ?,
					updated_at = ?
				WHERE id = ?`,
			)
			.run(
				next.name,
				next.avatar,
				next.role ?? null,
				next.avatarShape ?? null,
				next.avatarColor ?? null,
				next.instructions,
				next.model,
				next.section ?? null,
				next.pinned ? 1 : 0,
				next.approvalMode ?? "inherit",
				next.workDir ?? null,
				next.actMode ?? "auto",
				next.computerEnabled ? 1 : 0,
				next.computerTakeover ?? "fallback",
				next.crossInstance ? 1 : 0,
				next.approvalTimeoutSec ?? 600,
				next.dailyBudgetUsd ?? null,
				next.maxRunCostUsd ?? null,
				next.trustZone ?? null,
				next.quietHours ? JSON.stringify(next.quietHours) : null,
				next.autonomyTrack ?? null,
				next.updatedAt,
				next.id,
			);
		return next;
	}

	updateBotStatus(id: string, status: BotProfile["status"]): BotProfile | null {
		const current = this.getBot(id);
		if (!current) return null;
		const updatedAt = Date.now();
		this.#db.prepare("UPDATE bots SET status = ?, updated_at = ? WHERE id = ?").run(status, updatedAt, id);
		return { ...current, status, updatedAt };
	}

	deleteBot(id: string): void {
		this.flushLogs();
		this.#tx(() => {
			this.#stmt("DELETE FROM messages WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM tool_steps WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM approvals WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM audit WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM runs WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM queued_runs WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_logs WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_file_watches WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM check_backs WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM routine_executions WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM routine_proposals WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM routines WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM delegations WHERE from_bot_id = ? OR to_bot_id = ?").run(id, id);
			this.#memory.deleteScope("bot", id);
			this.#stmt("DELETE FROM bot_open_loops WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_inner_thoughts WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_briefings WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_deferred_approvals WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_human_requests WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_evolution_ledger WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM settings WHERE key = ?").run(`computer:${id}`);
			this.#stmt("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'").run(`session_file:${escapeLikePattern(id)}:%`);
			this.#stmt("DELETE FROM read_cursors WHERE target_key = ?").run(`bot:${id}`);
			this.#stmt("DELETE FROM bots WHERE id = ?").run(id);
			for (const group of this.listGroups()) {
				if (!group.memberIds.includes(id) && group.adminBotId !== id) continue;
				const memberIds = group.memberIds.filter(memberId => memberId !== id);
				const adminBotId = group.adminBotId === id ? (memberIds[0] ?? null) : group.adminBotId;
				this.updateGroup(group.id, { memberIds, adminBotId });
			}
		});
	}

	addMessage(
		botId: string,
		role: BotMessage["role"],
		content: string,
		runId: string | null = null,
		meta?: Partial<
			Pick<
				BotMessage,
				"source" | "routineName" | "senderBotId" | "workRef" | "viewCard" | "attachments" | "clientMessageId"
			>
		>,
	): BotMessage {
		const attachments = meta?.attachments && meta.attachments.length > 0 ? meta.attachments : undefined;
		const clientMessageId = meta?.clientMessageId?.trim() || null;
		const message: BotMessage = {
			id: randomUUID(),
			botId,
			runId,
			role,
			content,
			source: meta?.source,
			routineName: meta?.routineName ?? null,
			senderBotId: meta?.senderBotId ?? null,
			workRef: meta?.workRef ?? null,
			viewCard: meta?.viewCard ?? null,
			...(attachments ? { attachments } : {}),
			...(clientMessageId ? { clientMessageId } : {}),
			createdAt: Date.now(),
		};
		this.#stmt(
			`INSERT INTO messages(
				id, bot_id, run_id, role, content, source, routine_name, sender_bot_id, work_ref, view_card_json, attachments_json, client_message_id, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			message.id,
			message.botId,
			message.runId,
			message.role,
			message.content,
			message.source ?? null,
			message.routineName ?? null,
			message.senderBotId ?? null,
			message.workRef ?? null,
			message.viewCard ? JSON.stringify(message.viewCard) : null,
			attachments ? JSON.stringify(attachments) : null,
			clientMessageId,
			message.createdAt,
		);
		if (role === "user") {
			this.markTargetRead(`bot:${botId}`, message.createdAt);
		}
		return message;
	}

	updateMessageViewCard(
		messageId: string,
		patch: { state: "answered" | "dismissed"; answer?: string },
		expectedBotId?: string,
	): BotMessage | null {
		const row = (expectedBotId
			? this.#stmt("SELECT * FROM messages WHERE id = ? AND bot_id = ?").get(messageId, expectedBotId)
			: this.#stmt("SELECT * FROM messages WHERE id = ?").get(messageId)) as unknown as MessageRow | undefined;
		if (!row) return null;
		const msg = messageFromRow(row);
		if (!msg.viewCard) return null;
		const nextCard = {
			...msg.viewCard,
			state: patch.state,
			...(patch.answer !== undefined ? { answer: patch.answer } : {}),
		};
		this.#stmt("UPDATE messages SET view_card_json = ? WHERE id = ?").run(JSON.stringify(nextCard), messageId);
		return { ...msg, viewCard: nextCard };
	}

	hasAssistantMessageForRun(runId: string): boolean {
		const row = this.#stmt("SELECT 1 AS hit FROM messages WHERE run_id = ? AND role = 'assistant' LIMIT 1").get(
			runId,
		) as { hit: number } | undefined;
		return row !== undefined;
	}

	listMessages(botId: string, limit = 200, beforeCreatedAt?: number): BotMessage[] {
		const safeLimit = clampStoreLimit(limit, 200, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
		const rows = (hasBefore
			? this.#stmt(
					`SELECT * FROM (
							SELECT m.*,
								COALESCE(r.created_at, m.created_at) AS _ord_ts,
								COALESCE(r.rowid, m.rowid) AS _ord_r,
								CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
								m.rowid AS _ord_m
							FROM messages m
							LEFT JOIN runs r ON r.id = m.run_id
							WHERE m.bot_id = ? AND COALESCE(r.created_at, m.created_at) < ?
							ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
							LIMIT ?
						)
						ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC`,
				).all(botId, beforeCreatedAt, safeLimit)
			: this.#stmt(
					`SELECT * FROM (
							SELECT m.*,
								COALESCE(r.created_at, m.created_at) AS _ord_ts,
								COALESCE(r.rowid, m.rowid) AS _ord_r,
								CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
								m.rowid AS _ord_m
							FROM messages m
							LEFT JOIN runs r ON r.id = m.run_id
							WHERE m.bot_id = ?
							ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
							LIMIT ?
						)
						ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC`,
				).all(botId, safeLimit)) as unknown as MessageRow[];
		return rows.map(messageFromRow);
	}

	clearMessages(botId: string): void {
		this.#db.prepare("DELETE FROM messages WHERE bot_id = ?").run(botId);
		this.markTargetRead(`bot:${botId}`, Date.now());
	}

	markTargetRead(targetKey: string, readAt = Date.now()): void {
		this.#stmt(
			`INSERT INTO read_cursors(target_key, last_read_at) VALUES (?, ?)
			ON CONFLICT(target_key) DO UPDATE SET last_read_at = MAX(read_cursors.last_read_at, excluded.last_read_at)`,
		).run(targetKey, readAt);
	}

	listTargetSummaries(): Record<string, BotTargetSummary> {
		const cursorRows = this.#stmt("SELECT target_key, last_read_at FROM read_cursors").all() as unknown as Array<{
			target_key: string;
			last_read_at: number;
		}>;
		const cursors = new Map<string, number>();
		for (const row of cursorRows) cursors.set(row.target_key, row.last_read_at);

		const summaries: Record<string, BotTargetSummary> = {};
		const botPreviewStmt = this.#stmt(
			"SELECT role, source, content, view_card_json, attachments_json, created_at FROM messages WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5",
		);
		const botPreviewFallbackStmt = this.#stmt(
			"SELECT role, source, content, view_card_json, attachments_json, created_at FROM messages WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80",
		);
		const botLatestUserAtStmt = this.#stmt(
			"SELECT COALESCE(MAX(created_at), 0) AS ts FROM messages WHERE bot_id = ? AND role = 'user' AND COALESCE(source, 'chat') = 'chat'",
		);
		const botUnreadWithCursorStmt = this.#stmt(
			`SELECT COUNT(*) AS cnt FROM messages m
			LEFT JOIN runs r ON r.id = m.run_id
			LEFT JOIN routines rt ON rt.id = r.routine_id
			WHERE m.bot_id = ? AND m.role = 'assistant' AND m.run_id IS NOT NULL AND m.created_at > ?
				AND NOT (COALESCE(m.source, 'chat') = 'handoff' AND m.sender_bot_id IS NULL)
				AND COALESCE(r.trigger, '') != 'routine'
				AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
				AND COALESCE(rt.track, 'custom') = 'custom'
				AND COALESCE(rt.suppress_noop, 0) != 1
				AND COALESCE(rt.mode, '') != 'heartbeat'
				AND NOT (rt.target_group_id IS NOT NULL AND COALESCE(rt.suppress_noop, 1) != 0)
				AND (
					m.view_card_json IS NOT NULL
					OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
					OR TRIM(m.content, ?) != ''
				)`,
		);
		const botUnreadNoCursorStmt = this.#stmt(
			`SELECT COUNT(*) AS cnt FROM messages m
			LEFT JOIN runs r ON r.id = m.run_id
			LEFT JOIN routines rt ON rt.id = r.routine_id
			WHERE m.bot_id = ? AND m.role = 'assistant' AND m.run_id IS NOT NULL AND m.created_at > ?
				AND NOT (COALESCE(m.source, 'chat') = 'handoff' AND m.sender_bot_id IS NULL)
				AND COALESCE(r.trigger, '') != 'routine'
				AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
				AND COALESCE(rt.track, 'custom') = 'custom'
				AND COALESCE(rt.suppress_noop, 0) != 1
				AND COALESCE(rt.mode, '') != 'heartbeat'
				AND NOT (rt.target_group_id IS NOT NULL AND COALESCE(rt.suppress_noop, 1) != 0)
				AND (
					m.view_card_json IS NOT NULL
					OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
					OR TRIM(m.content, ?) != ''
				)`,
		);
		for (const bot of this.listBots()) {
			const key = `bot:${bot.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = botPreviewStmt.all(bot.id) as unknown as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = botPreviewFallbackStmt.all(bot.id) as unknown as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			let unreadCount = 0;
			if (lightRows.length > 0) {
				if (lastReadAt !== null) {
					const row = botUnreadWithCursorStmt.get(bot.id, lastReadAt, HIDDEN_STUB_TRIM_CHARS) as unknown as {
						cnt: number;
					};
					unreadCount = Number(row?.cnt ?? 0);
				} else {
					const userRow = botLatestUserAtStmt.get(bot.id) as unknown as { ts: number };
					const latestUserAt = Number(userRow?.ts ?? 0);
					const row = botUnreadNoCursorStmt.get(bot.id, latestUserAt, HIDDEN_STUB_TRIM_CHARS) as unknown as {
						cnt: number;
					};
					unreadCount = Number(row?.cnt ?? 0);
				}
			}
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}

		const groupPreviewStmt = this.#stmt(
			"SELECT sender_kind, content, view_card_json, attachments_json, created_at FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5",
		);
		const groupPreviewFallbackStmt = this.#stmt(
			"SELECT sender_kind, content, view_card_json, attachments_json, created_at FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80",
		);
		const groupLatestUserAtStmt = this.#stmt(
			"SELECT COALESCE(MAX(created_at), 0) AS ts FROM group_messages WHERE group_id = ? AND sender_kind = 'user'",
		);
		const groupUnreadWithCursorStmt = this.#stmt(
			`SELECT COUNT(*) AS cnt FROM group_messages m
			LEFT JOIN runs r ON r.id = m.run_id
			LEFT JOIN routines rt ON rt.id = r.routine_id
			LEFT JOIN bot_group_sessions gs ON gs.id = m.session_id
			LEFT JOIN runs osr ON osr.id = gs.origin_run_id
			LEFT JOIN routines osrt ON osrt.id = osr.routine_id
			WHERE m.group_id = ? AND m.sender_kind = 'bot' AND m.created_at > ?
				AND COALESCE(r.trigger, '') != 'routine'
				AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
				AND COALESCE(rt.track, 'custom') = 'custom'
				AND COALESCE(rt.suppress_noop, 0) != 1
				AND COALESCE(rt.mode, '') != 'heartbeat'
				AND NOT (rt.target_group_id IS NOT NULL AND COALESCE(rt.suppress_noop, 1) != 0)
				AND COALESCE(osr.trigger, '') != 'routine'
				AND COALESCE(osr.routine_id, '') NOT LIKE 'track:%'
				AND COALESCE(osrt.track, 'custom') = 'custom'
				AND COALESCE(osrt.suppress_noop, 0) != 1
				AND COALESCE(osrt.mode, '') != 'heartbeat'
				AND NOT (osrt.target_group_id IS NOT NULL AND COALESCE(osrt.suppress_noop, 1) != 0)
				AND (
					m.view_card_json IS NOT NULL
					OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
					OR TRIM(m.content, ?) != ''
				)`,
		);
		const groupUnreadNoCursorStmt = this.#stmt(
			`SELECT COUNT(*) AS cnt FROM group_messages m
			LEFT JOIN runs r ON r.id = m.run_id
			LEFT JOIN routines rt ON rt.id = r.routine_id
			LEFT JOIN bot_group_sessions gs ON gs.id = m.session_id
			LEFT JOIN runs osr ON osr.id = gs.origin_run_id
			LEFT JOIN routines osrt ON osrt.id = osr.routine_id
			WHERE m.group_id = ? AND m.sender_kind = 'bot' AND (m.run_id IS NOT NULL OR m.companion_label IS NOT NULL) AND m.created_at > ?
				AND COALESCE(r.trigger, '') != 'routine'
				AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
				AND COALESCE(rt.track, 'custom') = 'custom'
				AND COALESCE(rt.suppress_noop, 0) != 1
				AND COALESCE(rt.mode, '') != 'heartbeat'
				AND NOT (rt.target_group_id IS NOT NULL AND COALESCE(rt.suppress_noop, 1) != 0)
				AND COALESCE(osr.trigger, '') != 'routine'
				AND COALESCE(osr.routine_id, '') NOT LIKE 'track:%'
				AND COALESCE(osrt.track, 'custom') = 'custom'
				AND COALESCE(osrt.suppress_noop, 0) != 1
				AND COALESCE(osrt.mode, '') != 'heartbeat'
				AND NOT (osrt.target_group_id IS NOT NULL AND COALESCE(osrt.suppress_noop, 1) != 0)
				AND (
					m.view_card_json IS NOT NULL
					OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
					OR TRIM(m.content, ?) != ''
				)`,
		);
		for (const group of this.listGroups()) {
			const key = `group:${group.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = groupPreviewStmt.all(group.id) as unknown as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = groupPreviewFallbackStmt.all(group.id) as unknown as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			let unreadCount = 0;
			if (lightRows.length > 0) {
				if (lastReadAt !== null) {
					const row = groupUnreadWithCursorStmt.get(group.id, lastReadAt, HIDDEN_STUB_TRIM_CHARS) as unknown as {
						cnt: number;
					};
					unreadCount = Number(row?.cnt ?? 0);
				} else {
					const userRow = groupLatestUserAtStmt.get(group.id) as unknown as { ts: number };
					const latestUserAt = Number(userRow?.ts ?? 0);
					const row = groupUnreadNoCursorStmt.get(group.id, latestUserAt, HIDDEN_STUB_TRIM_CHARS) as unknown as {
						cnt: number;
					};
					unreadCount = Number(row?.cnt ?? 0);
				}
			}
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}
		return summaries;
	}

	createToolStep(
		botId: string,
		runId: string,
		toolName: string,
		args: Record<string, unknown>,
		groupId: string | null = null,
	): BotToolStep {
		const truncatedArgs = truncateToolArgs(args);
		const step: BotToolStep = {
			id: randomUUID(),
			botId,
			groupId,
			runId,
			toolName,
			args: truncatedArgs,
			state: "running",
			outputPreview: null,
			startedAt: Date.now(),
			endedAt: null,
		};
		this.#stmt(
			`INSERT INTO tool_steps(id, bot_id, group_id, run_id, tool_name, args_json, state, output_preview, started_at, ended_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			step.id,
			step.botId,
			step.groupId ?? null,
			step.runId,
			step.toolName,
			JSON.stringify(truncatedArgs),
			step.state,
			step.outputPreview ?? null,
			step.startedAt,
			step.endedAt,
		);
		return step;
	}

	finishToolStep(
		id: string,
		ok: boolean,
		outputPreview: string | null,
	): Pick<BotToolStep, "id" | "state" | "outputPreview" | "endedAt"> | null {
		const endedAt = Date.now();
		const state: BotToolStep["state"] = ok ? "succeeded" : "failed";
		const res = this.#stmt("UPDATE tool_steps SET state = ?, output_preview = ?, ended_at = ? WHERE id = ?").run(
			state,
			outputPreview,
			endedAt,
			id,
		);
		if (Number(res.changes) === 0) return null;
		return { id, state, outputPreview, endedAt };
	}

	failRunningToolStepsForRun(runId: string, endedAt = Date.now()): BotToolStep[] {
		const rows = this.#stmt(
			"SELECT * FROM tool_steps WHERE run_id = ? AND state = 'running' ORDER BY started_at ASC",
		).all(runId) as unknown as ToolStepRow[];
		if (rows.length === 0) return [];
		this.#stmt("UPDATE tool_steps SET state = 'failed', ended_at = ? WHERE run_id = ? AND state = 'running'").run(
			endedAt,
			runId,
		);
		return rows.map(row => ({ ...toolStepFromRow(row), state: "failed", endedAt }));
	}

	listToolStepsForRun(runId: string): BotToolStep[] {
		const rows = this.#stmt("SELECT * FROM tool_steps WHERE run_id = ? ORDER BY started_at ASC").all(
			runId,
		) as unknown as ToolStepRow[];
		return rows.map(toolStepFromRow);
	}

	listToolSteps(botId?: string, limit = 300): BotToolStep[] {
		const rows = (botId
			? this.#stmt("SELECT * FROM tool_steps WHERE bot_id = ? ORDER BY started_at DESC LIMIT ?").all(botId, limit)
			: this.#stmt("SELECT * FROM tool_steps ORDER BY started_at DESC LIMIT ?").all(
					limit,
				)) as unknown as ToolStepRow[];
		return rows.reverse().map(toolStepFromRow);
	}

	listToolStepsByNames(toolNames: readonly string[], botId?: string, limit = 200): BotToolStep[] {
		const normalized = [...new Set(toolNames.map(n => n.trim().toLowerCase()).filter(Boolean))];
		if (normalized.length === 0) return [];
		const placeholders = normalized.map(() => "?").join(", ");
		const sql = botId
			? `SELECT * FROM tool_steps WHERE bot_id = ? AND LOWER(tool_name) IN (${placeholders}) ORDER BY started_at DESC LIMIT ?`
			: `SELECT * FROM tool_steps WHERE LOWER(tool_name) IN (${placeholders}) ORDER BY started_at DESC LIMIT ?`;
		const params = botId ? [botId, ...normalized, limit] : [...normalized, limit];
		const rows = this.#db.prepare(sql).all(...params) as unknown as ToolStepRow[];
		return rows.reverse().map(toolStepFromRow);
	}

	createRoutine(input: CreateRoutineInput, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const mode: BotRoutineMode = input.mode === "heartbeat" ? "heartbeat" : "full";
		const misfirePolicy: BotRoutineMisfirePolicy =
			input.misfirePolicy === "fire_once" || input.schedule.kind === "once" ? "fire_once" : "skip";
		const targetGroupId = input.targetGroupId?.trim() || undefined;
		const suppressNoop =
			typeof input.suppressNoop === "boolean"
				? input.suppressNoop
				: mode === "heartbeat" || input.track === "heartbeat" || Boolean(targetGroupId);
		const routine: BotRoutine = {
			id: randomUUID(),
			botId: input.botId,
			name: input.name.trim() || "Routine",
			prompt: input.prompt.trim(),
			schedule: input.schedule,
			enabled: input.enabled ?? true,
			nextRunAt,
			mode,
			...(input.model?.trim() ? { model: input.model.trim() } : {}),
			...(input.precheckCommand?.trim() ? { precheckCommand: input.precheckCommand.trim() } : {}),
			...(input.gateModel?.trim() ? { gateModel: input.gateModel.trim() } : {}),
			suppressNoop,
			misfirePolicy,
			...(input.track ? { track: input.track } : {}),
			...(input.ownerBotId ? { ownerBotId: input.ownerBotId } : {}),
			...(targetGroupId ? { targetGroupId } : {}),
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO routines(
					id, bot_id, name, prompt, schedule, enabled, next_run_at,
					mode, model, precheck_command, gate_model, suppress_noop, misfire_policy,
					track, owner_bot_id, target_group_id,
					created_at, updated_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				routine.id,
				routine.botId,
				routine.name,
				routine.prompt,
				JSON.stringify(routine.schedule),
				routine.enabled ? 1 : 0,
				routine.nextRunAt,
				routine.mode ?? "full",
				routine.model ?? null,
				routine.precheckCommand ?? null,
				routine.gateModel ?? null,
				routine.suppressNoop ? 1 : 0,
				routine.misfirePolicy ?? "skip",
				routine.track ?? null,
				routine.ownerBotId ?? null,
				routine.targetGroupId ?? null,
				routine.createdAt,
				routine.updatedAt,
			);
		return routine;
	}

	listRoutines(botId?: string): BotRoutine[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at ASC").all(botId)
			: this.#db.prepare("SELECT * FROM routines ORDER BY created_at ASC").all()) as unknown as RoutineRow[];
		return rows.map(routineFromRow);
	}

	getRoutine(id: string): BotRoutine | null {
		const row = this.#db.prepare("SELECT * FROM routines WHERE id = ?").get(id) as unknown as RoutineRow | undefined;
		return row ? routineFromRow(row) : null;
	}

	updateRoutine(
		id: string,
		patch: Partial<
			Pick<
				BotRoutine,
				| "name"
				| "prompt"
				| "schedule"
				| "enabled"
				| "nextRunAt"
				| "mode"
				| "model"
				| "precheckCommand"
				| "gateModel"
				| "suppressNoop"
				| "misfirePolicy"
				| "track"
				| "ownerBotId"
				| "targetGroupId"
			>
		>,
	): BotRoutine | null {
		const current = this.getRoutine(id);
		if (!current) return null;
		const next = { ...current, ...patch, updatedAt: Date.now() };
		this.#db
			.prepare(
				`UPDATE routines SET
					name = ?, prompt = ?, schedule = ?, enabled = ?, next_run_at = ?,
					mode = ?, model = ?, precheck_command = ?, gate_model = ?, suppress_noop = ?, misfire_policy = ?,
					track = ?, owner_bot_id = ?, target_group_id = ?,
					updated_at = ?
				WHERE id = ?`,
			)
			.run(
				next.name,
				next.prompt,
				JSON.stringify(next.schedule),
				next.enabled ? 1 : 0,
				next.nextRunAt,
				next.mode ?? "full",
				next.model ?? null,
				next.precheckCommand ?? null,
				next.gateModel ?? null,
				next.suppressNoop ? 1 : 0,
				next.misfirePolicy ?? "skip",
				next.track ?? null,
				next.ownerBotId ?? null,
				next.targetGroupId ?? null,
				next.updatedAt,
				next.id,
			);
		return next;
	}

	deleteRoutine(id: string): void {
		this.#db.prepare("DELETE FROM routines WHERE id = ?").run(id);
	}

	restoreRoutine(routine: BotRoutine, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const restored: BotRoutine = { ...routine, nextRunAt, updatedAt: now };
		this.#db
			.prepare(
				`INSERT OR REPLACE INTO routines(
					id, bot_id, name, prompt, schedule, enabled, next_run_at,
					mode, model, precheck_command, gate_model, suppress_noop, misfire_policy,
					track, owner_bot_id, target_group_id,
					created_at, updated_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				restored.id,
				restored.botId,
				restored.name,
				restored.prompt,
				JSON.stringify(restored.schedule),
				restored.enabled ? 1 : 0,
				restored.nextRunAt,
				restored.mode ?? "full",
				restored.model ?? null,
				restored.precheckCommand ?? null,
				restored.gateModel ?? null,
				restored.suppressNoop ? 1 : 0,
				restored.misfirePolicy ?? "skip",
				restored.track ?? null,
				restored.ownerBotId ?? null,
				restored.targetGroupId ?? null,
				restored.createdAt,
				restored.updatedAt,
			);
		return restored;
	}

	dueRoutines(now: number): BotRoutine[] {
		const rows = this.#db
			.prepare(
				"SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
			)
			.all(now) as unknown as RoutineRow[];
		return rows.map(routineFromRow);
	}

	createRoutineProposal(
		input: Omit<BotRoutineProposal, "id" | "state" | "createdAt" | "resolvedAt" | "resultRoutineId" | "error">,
	): BotRoutineProposal {
		const proposal: BotRoutineProposal = {
			...input,
			id: randomUUID(),
			state: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
			resultRoutineId: null,
			error: null,
		};
		this.#db
			.prepare(
				`INSERT INTO routine_proposals(
					id, bot_id, run_id, action, routine_id, name, prompt, schedule, enabled,
					expected_updated_at, state, auto_applied, previous_routine_json,
					mode, suppress_noop, precheck_command, model, gate_model, misfire_policy, track, target_bot_id, target_group_id,
					created_at, resolved_at, result_routine_id, error
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				proposal.id,
				proposal.botId,
				proposal.runId,
				proposal.action,
				proposal.routineId,
				proposal.name,
				proposal.prompt,
				proposal.schedule === null ? null : JSON.stringify(proposal.schedule),
				proposal.enabled === null ? null : proposal.enabled ? 1 : 0,
				proposal.expectedUpdatedAt,
				proposal.state,
				proposal.autoApplied ? 1 : 0,
				proposal.previousRoutine ? JSON.stringify(proposal.previousRoutine) : null,
				proposal.mode ?? null,
				proposal.suppressNoop == null ? null : proposal.suppressNoop ? 1 : 0,
				proposal.precheckCommand ?? null,
				proposal.model ?? null,
				proposal.gateModel ?? null,
				proposal.misfirePolicy ?? null,
				proposal.track ?? null,
				proposal.targetBotId ?? null,
				proposal.targetGroupId === null ? "" : (proposal.targetGroupId ?? null),
				proposal.createdAt,
				proposal.resolvedAt,
				proposal.resultRoutineId,
				proposal.error,
			);
		return proposal;
	}

	getRoutineProposal(id: string): BotRoutineProposal | null {
		const row = this.#db.prepare("SELECT * FROM routine_proposals WHERE id = ?").get(id) as unknown as
			| RoutineProposalRow
			| undefined;
		return row ? routineProposalFromRow(row) : null;
	}

	listRoutineProposals(botId?: string, limit = 200): BotRoutineProposal[] {
		const rows = (botId
			? this.#db
					.prepare("SELECT * FROM routine_proposals WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?")
					.all(botId, limit)
			: this.#db
					.prepare("SELECT * FROM routine_proposals ORDER BY created_at DESC LIMIT ?")
					.all(limit)) as unknown as RoutineProposalRow[];
		return rows.map(routineProposalFromRow);
	}

	updateRoutineProposal(
		id: string,
		patch: Partial<Pick<BotRoutineProposal, "state" | "resolvedAt" | "resultRoutineId" | "error">>,
	): BotRoutineProposal | null {
		const current = this.getRoutineProposal(id);
		if (!current) return null;
		const next = { ...current, ...patch };
		this.#db
			.prepare(
				"UPDATE routine_proposals SET state = ?, resolved_at = ?, result_routine_id = ?, error = ? WHERE id = ?",
			)
			.run(next.state, next.resolvedAt, next.resultRoutineId, next.error, next.id);
		return next;
	}

	createRun(
		botId: string,
		trigger: BotRun["trigger"],
		routineId: string | null = null,
		groupId: string | null = null,
	): BotRun {
		const run: BotRun = {
			id: randomUUID(),
			botId,
			...(groupId != null ? { groupId } : {}),
			routineId,
			trigger,
			state: "queued",
			createdAt: Date.now(),
			startedAt: null,
			endedAt: null,
			error: null,
		};
		this.#db
			.prepare(
				`INSERT INTO runs(id, bot_id, group_id, routine_id, trigger, state, created_at, started_at, ended_at, error)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				run.id,
				run.botId,
				groupId,
				run.routineId,
				run.trigger,
				run.state,
				run.createdAt,
				run.startedAt,
				run.endedAt,
				run.error,
			);
		return run;
	}

	updateRun(
		id: string,
		patch: Partial<
			Pick<
				BotRun,
				| "state"
				| "startedAt"
				| "endedAt"
				| "error"
				| "model"
				| "provider"
				| "inputTokens"
				| "outputTokens"
				| "cacheReadTokens"
				| "cacheWriteTokens"
				| "costUsd"
				| "turns"
			>
		>,
	): BotRun | null {
		const current = this.getRun(id);
		if (!current) return null;
		const next = { ...current, ...patch };
		this.#db
			.prepare(
				`UPDATE runs SET
					state = ?, started_at = ?, ended_at = ?, error = ?,
					model = ?, provider = ?, input_tokens = ?, output_tokens = ?,
					cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?, turns = ?
				WHERE id = ?`,
			)
			.run(
				next.state,
				next.startedAt,
				next.endedAt,
				next.error,
				next.model ?? null,
				next.provider ?? null,
				finiteNonNeg(next.inputTokens, 0),
				finiteNonNeg(next.outputTokens, 0),
				finiteNonNeg(next.cacheReadTokens, 0),
				finiteNonNeg(next.cacheWriteTokens, 0),
				finiteNonNeg(next.costUsd, 0),
				finiteNonNeg(next.turns, 0),
				next.id,
			);
		return next;
	}

	getBotDailyCostUsd(botId: string, sinceMs: number): number {
		const row = this.#db
			.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE bot_id = ? AND created_at >= ?")
			.get(botId, sinceMs) as { total: number } | undefined;
		return Number(row?.total ?? 0);
	}

	getDailyCostByBot(sinceMs: number): Record<string, number> {
		const rows = this.#db
			.prepare("SELECT bot_id, COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE created_at >= ? GROUP BY bot_id")
			.all(sinceMs) as unknown as Array<{ bot_id: string; total: number }>;
		const out: Record<string, number> = {};
		for (const row of rows) {
			if (row.total > 0) out[row.bot_id] = Math.round(row.total * 1_000_000) / 1_000_000;
		}
		return out;
	}

	getDailyRoutineCountsByBot(sinceMs: number): Record<string, number> {
		const rows = this.#db
			.prepare(
				"SELECT bot_id, COUNT(*) AS cnt FROM routine_executions WHERE created_at >= ? AND status NOT IN ('capped', 'skipped', 'missed') GROUP BY bot_id",
			)
			.all(sinceMs) as unknown as Array<{ bot_id: string; cnt: number }>;
		const out: Record<string, number> = {};
		for (const row of rows) out[row.bot_id] = Number(row.cnt ?? 0);
		return out;
	}

	addLog(
		botId: string,
		level: BotLogEntry["level"],
		message: string,
		runId: string | null = null,
		now = Date.now(),
	): BotLogEntry {
		return this.addLogs([{ botId, level, message, runId, now }])[0]!;
	}

	addLogs(
		inputs: ReadonlyArray<{
			botId: string;
			level: BotLogEntry["level"];
			message: string;
			runId?: string | null;
			now?: number;
		}>,
	): BotLogEntry[] {
		if (inputs.length === 0) return [];
		const fallbackNow = Date.now();
		const entries: BotLogEntry[] = inputs.map(item => ({
			id: randomUUID(),
			botId: item.botId,
			runId: item.runId ?? null,
			level: item.level,
			message: redactBotSecrets(item.message).slice(0, 4_000),
			createdAt: item.now ?? fallbackNow,
		}));
		const insertStmt = this.#stmt(
			"INSERT INTO bot_logs(id, bot_id, run_id, level, message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		const pruneStmt = this.#stmt(
			`DELETE FROM bot_logs WHERE bot_id = ? AND rowid NOT IN (
				SELECT rowid FROM bot_logs WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 500
			)`,
		);
		const touchedBots = new Set<string>();
		this.#tx(() => {
			for (const entry of entries) {
				insertStmt.run(entry.id, entry.botId, entry.runId, entry.level, entry.message, entry.createdAt);
				touchedBots.add(entry.botId);
			}
			for (const botId of touchedBots) {
				pruneStmt.run(botId, botId);
			}
		});
		return entries;
	}

	/**
	 * Queue high-frequency diagnostic/stderr log lines for batched SQLite persistence
	 * so stderr bursts commit in a single WAL transaction instead of per-line fsync/DELETE churn.
	 */
	queueLog(
		botId: string,
		level: BotLogEntry["level"],
		message: string,
		runId: string | null = null,
		onFlushed?: (entry: BotLogEntry) => void,
		now = Date.now(),
	): void {
		if (this.#closed) return;
		this.#queuedLogs.push({ botId, level, message, runId, now, onFlushed });
		if (this.#queuedLogs.length >= LOG_BATCH_MAX_SIZE) {
			this.flushLogs();
			return;
		}
		if (this.#logFlushTimer === null) {
			this.#logFlushTimer = setTimeout(() => {
				this.#logFlushTimer = null;
				this.flushLogs();
			}, LOG_BATCH_INTERVAL_MS);
			this.#logFlushTimer.unref?.();
		}
	}

	flushLogs(): void {
		if (this.#logFlushTimer !== null) {
			clearTimeout(this.#logFlushTimer);
			this.#logFlushTimer = null;
		}
		if (this.#queuedLogs.length === 0 || this.#closed) {
			this.#queuedLogs = [];
			return;
		}
		const batch = this.#queuedLogs;
		this.#queuedLogs = [];
		const persisted = this.addLogs(batch);
		for (let i = 0; i < batch.length; i++) {
			const cb = batch[i]?.onFlushed;
			const entry = persisted[i];
			if (cb && entry) cb(entry);
		}
	}

	listLogs(botId?: string, limit = 200): BotLogEntry[] {
		this.flushLogs();
		const safeLimit = clampStoreLimit(limit, 200, 500);
		const rows = (botId
			? this.#stmt("SELECT * FROM bot_logs WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(
					botId,
					safeLimit,
				)
			: this.#stmt("SELECT * FROM bot_logs ORDER BY created_at DESC, rowid DESC LIMIT ?").all(
					safeLimit,
				)) as unknown as LogRow[];
		return rows.map(row => ({
			id: row.id,
			botId: row.bot_id,
			runId: row.run_id,
			level: row.level,
			message: row.message,
			createdAt: row.created_at,
		}));
	}

	getRun(id: string): BotRun | null {
		const row = this.#db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as RunRow | undefined;
		return row ? runFromRow(row) : null;
	}

	listRuns(botId?: string, limit = 150): BotRun[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM runs WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?").all(botId, limit)
			: this.#db.prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?").all(limit)) as unknown as RunRow[];
		return rows.map(runFromRow);
	}

	listRoutineRuns(botId?: string, limit = 150): BotRun[] {
		const rows = (botId
			? this.#db
					.prepare(
						"SELECT * FROM runs WHERE bot_id = ? AND (routine_id IS NOT NULL OR trigger = 'routine') ORDER BY created_at DESC LIMIT ?",
					)
					.all(botId, limit)
			: this.#db
					.prepare(
						"SELECT * FROM runs WHERE routine_id IS NOT NULL OR trigger = 'routine' ORDER BY created_at DESC LIMIT ?",
					)
					.all(limit)) as unknown as RunRow[];
		return rows.map(runFromRow);
	}

	listUsageRuns(sinceMs?: number, limit = 10_000): BotUsageRunRecord[] {
		const safeLimit = Math.max(1, Math.min(25_000, Math.floor(limit)));
		const hasSince = typeof sinceMs === "number" && Number.isFinite(sinceMs) && sinceMs > 0;
		const sql = hasSince
			? `SELECT r.*, b.name AS bot_name, b.is_main AS bot_is_main, rt.name AS routine_name, rt.track AS routine_track
			   FROM runs r
			   LEFT JOIN bots b ON b.id = r.bot_id
			   LEFT JOIN routines rt ON rt.id = r.routine_id
			   WHERE COALESCE(r.ended_at, r.started_at, r.created_at) >= ?
			     AND (
			       r.state = 'failed'
			       OR COALESCE(r.input_tokens, 0) + COALESCE(r.output_tokens, 0) + COALESCE(r.cache_read_tokens, 0) + COALESCE(r.cache_write_tokens, 0) > 0
			       OR COALESCE(r.cost_usd, 0) > 0
			     )
			   ORDER BY COALESCE(r.ended_at, r.started_at, r.created_at) DESC
			   LIMIT ?`
			: `SELECT r.*, b.name AS bot_name, b.is_main AS bot_is_main, rt.name AS routine_name, rt.track AS routine_track
			   FROM runs r
			   LEFT JOIN bots b ON b.id = r.bot_id
			   LEFT JOIN routines rt ON rt.id = r.routine_id
			   WHERE (
			       r.state = 'failed'
			       OR COALESCE(r.input_tokens, 0) + COALESCE(r.output_tokens, 0) + COALESCE(r.cache_read_tokens, 0) + COALESCE(r.cache_write_tokens, 0) > 0
			       OR COALESCE(r.cost_usd, 0) > 0
			     )
			   ORDER BY COALESCE(r.ended_at, r.started_at, r.created_at) DESC
			   LIMIT ?`;
		type UsageRunJoinRow = RunRow & {
			bot_name: string | null;
			bot_is_main: number | null;
			routine_name: string | null;
			routine_track: BotRoutineTrack | null;
		};
		const rows = (hasSince
			? this.#db.prepare(sql).all(Math.floor(sinceMs), safeLimit)
			: this.#db.prepare(sql).all(safeLimit)) as unknown as UsageRunJoinRow[];
		return rows.map(row => ({
			id: row.id,
			botId: row.bot_id,
			botName: row.bot_name?.trim() || "Bot",
			...(row.bot_is_main === 1 ? { botIsMain: true } : {}),
			source: "local" as const,
			trigger: row.trigger,
			state: row.state,
			routineName: row.routine_name ?? null,
			routineTrack: row.routine_track ?? null,
			createdAt: row.created_at,
			startedAt: row.started_at ?? null,
			endedAt: row.ended_at ?? null,
			error: row.error ?? null,
			model: row.model ?? null,
			provider: row.provider ?? null,
			inputTokens: Number(row.input_tokens ?? 0),
			outputTokens: Number(row.output_tokens ?? 0),
			cacheReadTokens: Number(row.cache_read_tokens ?? 0),
			cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
			costUsd: Number(row.cost_usd ?? 0),
			turns: Number(row.turns ?? 0),
		}));
	}

	listActiveRuns(): BotRun[] {
		const rows = this.#db
			.prepare("SELECT * FROM runs WHERE state IN ('queued', 'running') ORDER BY created_at ASC, rowid ASC")
			.all() as unknown as RunRow[];
		return rows.map(runFromRow);
	}

	failStaleToolStepsAndDelegations(now = Date.now()): void {
		this.#db.prepare("UPDATE tool_steps SET state = 'failed', ended_at = ? WHERE state = 'running'").run(now);
		this.#db
			.prepare(
				"UPDATE delegations SET state = 'failed', result = COALESCE(result, 'App restarted'), updated_at = ? WHERE state IN ('queued', 'running', 'waiting')",
			)
			.run(now);
		this.#db
			.prepare(
				"UPDATE bot_group_sessions SET status = 'interrupted', active_speaker_ids = '[]', ended_at = COALESCE(ended_at, ?) WHERE status = 'running'",
			)
			.run(now);
	}

	createApproval(
		botId: string,
		runId: string,
		title: string,
		body: string,
		options: string[],
		expiresAt?: number,
		groupId: string | null = null,
		riskReason: string | null = null,
	): BotApproval {
		const approval: BotApproval = {
			id: randomUUID(),
			botId,
			...(groupId != null ? { groupId } : {}),
			runId,
			title,
			body,
			options,
			state: "pending",
			...(riskReason != null ? { riskReason } : {}),
			...(expiresAt != null ? { expiresAt } : {}),
			createdAt: Date.now(),
			resolvedAt: null,
		};
		this.#db
			.prepare(
				`INSERT INTO approvals(id, bot_id, group_id, run_id, title, body, options, state, risk_reason, expires_at, created_at, resolved_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				approval.id,
				approval.botId,
				groupId,
				approval.runId,
				approval.title,
				approval.body,
				JSON.stringify(approval.options),
				approval.state,
				riskReason,
				approval.expiresAt ?? null,
				approval.createdAt,
				approval.resolvedAt,
			);
		return approval;
	}

	resolveApproval(id: string, state: Exclude<BotApprovalState, "pending">): BotApproval | null {
		return this.#tx(() => {
			const resolvedAt = Date.now();
			this.#stmt("UPDATE approvals SET state = ?, resolved_at = ? WHERE id = ? AND state = 'pending'").run(
				state,
				resolvedAt,
				id,
			);
			return this.getApproval(id);
		});
	}

	getApproval(id: string): BotApproval | null {
		const row = this.#db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as unknown as
			| ApprovalRow
			| undefined;
		return row ? approvalFromRow(row) : null;
	}

	listApprovals(botId?: string, limit = 200): BotApproval[] {
		const safeLimit = clampStoreLimit(limit, 200, 1000);
		const pendingRows = (botId
			? this.#stmt("SELECT * FROM approvals WHERE bot_id = ? AND state = 'pending' ORDER BY created_at DESC").all(
					botId,
				)
			: this.#stmt(
					"SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at DESC",
				).all()) as unknown as ApprovalRow[];
		const remaining = Math.max(0, safeLimit - pendingRows.length);
		if (remaining === 0) return pendingRows.map(approvalFromRow);
		const settledRows = (botId
			? this.#stmt(
					"SELECT * FROM approvals WHERE bot_id = ? AND state != 'pending' ORDER BY created_at DESC LIMIT ?",
				).all(botId, remaining)
			: this.#stmt("SELECT * FROM approvals WHERE state != 'pending' ORDER BY created_at DESC LIMIT ?").all(
					remaining,
				)) as unknown as ApprovalRow[];
		return [...pendingRows, ...settledRows].map(approvalFromRow);
	}

	hasApprovalForRun(runId: string): boolean {
		const row = this.#stmt("SELECT 1 AS hit FROM approvals WHERE run_id = ? LIMIT 1").get(runId) as
			| { hit: number }
			| undefined;
		return row !== undefined;
	}

	listPendingApprovals(runId?: string): BotApproval[] {
		const rows = (runId === undefined
			? this.#stmt("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at ASC").all()
			: this.#stmt("SELECT * FROM approvals WHERE state = 'pending' AND run_id = ? ORDER BY created_at ASC").all(
					runId,
				)) as unknown as ApprovalRow[];
		return rows.map(approvalFromRow);
	}

	addAudit(
		botId: string,
		action: string,
		decision: BotAuditEntry["decision"],
		detail: string | null,
		runId: string | null = null,
	): BotAuditEntry {
		const safeDetail = detail === null ? null : redactBotSecrets(detail);
		const entry: BotAuditEntry = {
			id: randomUUID(),
			botId,
			runId,
			action,
			decision,
			detail: safeDetail,
			createdAt: Date.now(),
		};
		this.#stmt(
			"INSERT INTO audit(id, bot_id, run_id, action, decision, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		).run(entry.id, entry.botId, entry.runId, entry.action, entry.decision, entry.detail, entry.createdAt);
		return entry;
	}

	listAudit(botId?: string, limit = 200): BotAuditEntry[] {
		const rows = (botId
			? this.#stmt("SELECT * FROM audit WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?").all(botId, limit)
			: this.#stmt("SELECT * FROM audit ORDER BY created_at DESC LIMIT ?").all(limit)) as unknown as AuditRow[];
		return rows.map(auditFromRow);
	}

	createGroup(input: CreateGroupInput): BotGroup {
		const now = Date.now();
		const memberIds = [...new Set(input.memberIds)].filter(Boolean);
		const kind: BotGroupKind = input.kind === "mission" ? "mission" : "persistent";
		const group: BotGroup = {
			id: randomUUID(),
			name: input.name.trim() || "Team Chat",
			notice: input.notice?.trim() ?? "",
			memberIds,
			adminBotId: input.adminBotId ?? memberIds[0] ?? null,
			mode: input.mode ?? "admin",
			workDir: input.workDir ?? null,
			kind,
			originBotId: input.originBotId ?? null,
			originRunId: input.originRunId ?? null,
			archived: input.archived === true,
			section: input.section ?? null,
			pinned: input.pinned === true,
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO groups(
					id, name, notice, member_ids, admin_bot_id, mode, work_dir,
					kind, origin_bot_id, origin_run_id, archived,
					section, pinned, created_at, updated_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				group.id,
				group.name,
				group.notice,
				JSON.stringify(group.memberIds),
				group.adminBotId,
				group.mode,
				group.workDir,
				kind,
				group.originBotId ?? null,
				group.originRunId ?? null,
				group.archived ? 1 : 0,
				group.section ?? null,
				group.pinned ? 1 : 0,
				group.createdAt,
				group.updatedAt,
			);
		return group;
	}

	listGroups(): BotGroup[] {
		const rows = this.#db.prepare("SELECT * FROM groups ORDER BY created_at ASC").all() as unknown as GroupRow[];
		return rows.map(groupFromRow);
	}

	getGroup(id: string): BotGroup | null {
		const row = this.#db.prepare("SELECT * FROM groups WHERE id = ?").get(id) as unknown as GroupRow | undefined;
		return row ? groupFromRow(row) : null;
	}

	updateGroup(id: string, patch: UpdateGroupInput): BotGroup | null {
		const current = this.getGroup(id);
		if (!current) return null;
		const memberIds = patch.memberIds ? [...new Set(patch.memberIds)].filter(Boolean) : current.memberIds;
		const nextMode = patch.mode ?? current.mode;
		let adminBotId = patch.adminBotId !== undefined ? patch.adminBotId : current.adminBotId;
		if (adminBotId !== null && !memberIds.includes(adminBotId)) {
			adminBotId = nextMode === "admin" ? (memberIds[0] ?? null) : null;
		}
		const nextKind: BotGroupKind =
			patch.kind === "mission" || patch.kind === "persistent" ? patch.kind : (current.kind ?? "persistent");
		const nextArchived = typeof patch.archived === "boolean" ? patch.archived : Boolean(current.archived);
		const next: BotGroup = {
			...current,
			...patch,
			id: current.id,
			name: typeof patch.name === "string" ? patch.name.trim() || current.name : current.name,
			notice: typeof patch.notice === "string" ? patch.notice.trim() : current.notice,
			memberIds,
			adminBotId,
			mode: nextMode,
			kind: nextKind,
			archived: nextArchived,
			updatedAt: Date.now(),
		};
		this.#db
			.prepare(
				"UPDATE groups SET name = ?, notice = ?, member_ids = ?, admin_bot_id = ?, mode = ?, work_dir = ?, kind = ?, archived = ?, section = ?, pinned = ?, updated_at = ? WHERE id = ?",
			)
			.run(
				next.name,
				next.notice,
				JSON.stringify(next.memberIds),
				next.adminBotId,
				next.mode,
				next.workDir,
				nextKind,
				nextArchived ? 1 : 0,
				next.section ?? null,
				next.pinned ? 1 : 0,
				next.updatedAt,
				next.id,
			);
		return next;
	}

	deleteGroup(id: string): void {
		this.#tx(() => {
			this.#stmt("DELETE FROM bot_group_sessions WHERE group_id = ?").run(id);
			this.#stmt("DELETE FROM group_messages WHERE group_id = ?").run(id);
			this.#stmt("DELETE FROM tool_steps WHERE group_id = ?").run(id);
			this.#stmt("DELETE FROM approvals WHERE group_id = ?").run(id);
			this.#stmt("DELETE FROM delegations WHERE group_id = ?").run(id);
			this.#stmt("DELETE FROM queued_runs WHERE group_id = ?").run(id);
			this.#stmt("DELETE FROM runs WHERE group_id = ?").run(id);
			this.#stmt("UPDATE routines SET target_group_id = NULL WHERE target_group_id = ?").run(id);
			this.#stmt(
				"UPDATE routine_proposals SET target_group_id = NULL WHERE target_group_id = ? AND state = 'pending'",
			).run(id);
			this.#memory.deleteScope("group", id);
			this.#stmt("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'").run(
				`session_file:%:group:${escapeLikePattern(id)}`,
			);
			this.#stmt("DELETE FROM read_cursors WHERE target_key = ?").run(`group:${id}`);
			this.#stmt("DELETE FROM groups WHERE id = ?").run(id);
		});
	}

	addGroupMessage(
		groupId: string,
		senderKind: BotGroupMessage["senderKind"],
		senderBotId: string | null,
		content: string,
		mentions: string[] = [],
		intent: BotGroupMessage["intent"] = "visible",
		runId: string | null = null,
		attachments?: BotAttachment[],
		meta?: {
			viewCard?: BotGroupMessage["viewCard"];
			clientMessageId?: string | null;
			sessionId?: string | null;
			round?: number | null;
			stance?: BotGroupMessageStance | null;
			companionLabel?: string | null;
		},
	): BotGroupMessage {
		const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
		const viewCard = meta?.viewCard ?? null;
		const clientMessageId = meta?.clientMessageId?.trim() || null;
		const sessionId = meta?.sessionId?.trim() || null;
		const round = typeof meta?.round === "number" && Number.isFinite(meta.round) ? Math.floor(meta.round) : null;
		const stance: BotGroupMessageStance | null =
			meta?.stance === "opening" ||
			meta?.stance === "input" ||
			meta?.stance === "critique" ||
			meta?.stance === "synthesis"
				? meta.stance
				: null;
		const companionLabel = meta?.companionLabel?.trim() || null;
		const message: BotGroupMessage = {
			id: randomUUID(),
			groupId,
			runId,
			senderKind,
			senderBotId,
			...(companionLabel ? { companionLabel } : {}),
			content,
			mentions,
			intent,
			...(sessionId ? { sessionId } : {}),
			...(round !== null ? { round } : {}),
			...(stance ? { stance } : {}),
			...(viewCard ? { viewCard } : {}),
			...(cleanAttachments ? { attachments: cleanAttachments } : {}),
			...(clientMessageId ? { clientMessageId } : {}),
			createdAt: Date.now(),
		};
		this.#stmt(
			`INSERT INTO group_messages(
				id, group_id, run_id, sender_kind, sender_bot_id, companion_label, content, mentions, intent,
				session_id, round, stance,
				view_card_json, attachments_json, client_message_id, created_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			message.id,
			message.groupId,
			message.runId,
			message.senderKind,
			message.senderBotId,
			companionLabel,
			message.content,
			JSON.stringify(message.mentions),
			message.intent,
			sessionId,
			round,
			stance,
			viewCard ? JSON.stringify(viewCard) : null,
			cleanAttachments ? JSON.stringify(cleanAttachments) : null,
			clientMessageId,
			message.createdAt,
		);
		if (senderKind === "user") {
			this.markTargetRead(`group:${groupId}`, message.createdAt);
		}
		return message;
	}

	createGroupSession(input: {
		groupId: string;
		groupName: string;
		initiatedByBotId?: string | null;
		originRunId?: string | null;
		topic: string;
		status?: BotGroupSessionStatus;
		currentRound?: number;
		maxRounds: number;
		participantIds: string[];
		participantLabels?: Record<string, string>;
		activeSpeakerIds?: string[];
		passedByRound?: Record<number, string[]>;
		conclusionSummary?: string | null;
		humanIntervened?: boolean;
		syncWithOrigin?: boolean;
		startedAt?: number;
		endedAt?: number | null;
	}): BotGroupSession {
		const cleanLabels = input.participantLabels
			? Object.fromEntries(
					Object.entries(input.participantLabels)
						.filter(([, v]) => typeof v === "string" && v.trim().length > 0)
						.map(([k, v]) => [k, v.trim()]),
				)
			: {};
		const session: BotGroupSession = {
			id: randomUUID(),
			groupId: input.groupId,
			groupName: input.groupName,
			initiatedByBotId: input.initiatedByBotId ?? null,
			originRunId: input.originRunId ?? null,
			topic: input.topic.trim(),
			status: input.status ?? "running",
			currentRound: Math.max(1, Math.floor(input.currentRound ?? 1)),
			maxRounds: Math.max(1, Math.floor(input.maxRounds)),
			participantIds: [...new Set(input.participantIds)].filter(Boolean),
			...(Object.keys(cleanLabels).length > 0 ? { participantLabels: cleanLabels } : {}),
			activeSpeakerIds: [...new Set(input.activeSpeakerIds ?? [])].filter(Boolean),
			passedByRound: input.passedByRound ?? {},
			conclusionSummary: input.conclusionSummary ?? null,
			humanIntervened: input.humanIntervened === true,
			syncWithOrigin: input.syncWithOrigin === true,
			startedAt: input.startedAt ?? Date.now(),
			endedAt: input.endedAt ?? null,
		};
		this.#stmt(
			`INSERT INTO bot_group_sessions(
				id, group_id, group_name, initiated_by_bot_id, origin_run_id, topic,
				status, current_round, max_rounds, participant_ids, participant_labels, active_speaker_ids,
				passed_by_round, conclusion_summary, human_intervened, sync_with_origin,
				started_at, ended_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			session.id,
			session.groupId,
			session.groupName,
			session.initiatedByBotId,
			session.originRunId,
			session.topic,
			session.status,
			session.currentRound,
			session.maxRounds,
			JSON.stringify(session.participantIds),
			JSON.stringify(cleanLabels),
			JSON.stringify(session.activeSpeakerIds),
			JSON.stringify(session.passedByRound),
			session.conclusionSummary,
			session.humanIntervened ? 1 : 0,
			session.syncWithOrigin ? 1 : 0,
			session.startedAt,
			session.endedAt,
		);
		return session;
	}

	updateGroupSession(
		id: string,
		patch: Partial<
			Pick<
				BotGroupSession,
				| "groupName"
				| "topic"
				| "status"
				| "currentRound"
				| "maxRounds"
				| "participantIds"
				| "participantLabels"
				| "activeSpeakerIds"
				| "passedByRound"
				| "conclusionSummary"
				| "humanIntervened"
				| "syncWithOrigin"
				| "endedAt"
			>
		>,
	): BotGroupSession | null {
		const current = this.getGroupSession(id);
		if (!current) return null;
		const mergedLabels = patch.participantLabels
			? Object.fromEntries(
					Object.entries(patch.participantLabels)
						.filter(([, v]) => typeof v === "string" && v.trim().length > 0)
						.map(([k, v]) => [k, v.trim()]),
				)
			: (current.participantLabels ?? {});
		const next: BotGroupSession = {
			...current,
			...patch,
			id: current.id,
			participantIds: patch.participantIds
				? [...new Set(patch.participantIds)].filter(Boolean)
				: current.participantIds,
			...(Object.keys(mergedLabels).length > 0 ? { participantLabels: mergedLabels } : {}),
			activeSpeakerIds: patch.activeSpeakerIds
				? [...new Set(patch.activeSpeakerIds)].filter(Boolean)
				: current.activeSpeakerIds,
			passedByRound: patch.passedByRound ?? current.passedByRound,
		};
		if (Object.keys(mergedLabels).length === 0) {
			delete next.participantLabels;
		}
		this.#stmt(
			`UPDATE bot_group_sessions SET
				group_name = ?, topic = ?, status = ?, current_round = ?, max_rounds = ?,
				participant_ids = ?, participant_labels = ?, active_speaker_ids = ?, passed_by_round = ?,
				conclusion_summary = ?, human_intervened = ?, sync_with_origin = ?, ended_at = ?
			WHERE id = ?`,
		).run(
			next.groupName,
			next.topic,
			next.status,
			next.currentRound,
			next.maxRounds,
			JSON.stringify(next.participantIds),
			JSON.stringify(mergedLabels),
			JSON.stringify(next.activeSpeakerIds),
			JSON.stringify(next.passedByRound),
			next.conclusionSummary,
			next.humanIntervened ? 1 : 0,
			next.syncWithOrigin ? 1 : 0,
			next.endedAt,
			next.id,
		);
		return next;
	}

	getGroupSession(id: string): BotGroupSession | null {
		const row = this.#stmt("SELECT * FROM bot_group_sessions WHERE id = ?").get(id) as unknown as
			| GroupSessionRow
			| undefined;
		return row ? groupSessionFromRow(row) : null;
	}

	getActiveGroupSession(groupId: string): BotGroupSession | null {
		const row = this.#stmt(
			"SELECT * FROM bot_group_sessions WHERE group_id = ? AND status = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1",
		).get(groupId) as unknown as GroupSessionRow | undefined;
		return row ? groupSessionFromRow(row) : null;
	}

	listGroupSessions(options?: { groupId?: string; limit?: number }): BotGroupSession[] {
		const safeLimit = clampStoreLimit(options?.limit ?? 30, 30, 200);
		const rows = (options?.groupId
			? this.#stmt(
					"SELECT * FROM bot_group_sessions WHERE group_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?",
				).all(options.groupId, safeLimit)
			: this.#stmt("SELECT * FROM bot_group_sessions ORDER BY started_at DESC, rowid DESC LIMIT ?").all(
					safeLimit,
				)) as unknown as GroupSessionRow[];
		return rows.map(groupSessionFromRow);
	}

	listGroupMessagesForSession(sessionId: string, limit = 250): BotGroupMessage[] {
		const safeLimit = clampStoreLimit(limit, 250, 2000);
		const rows = this.#stmt(
			`SELECT * FROM (
				SELECT *, rowid AS _ord_row FROM group_messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
			) ORDER BY created_at ASC, _ord_row ASC`,
		).all(sessionId, safeLimit) as unknown as GroupMessageRow[];
		return rows.map(groupMessageFromRow);
	}

	hasNonOpeningBotGroupMessageForRun(groupId: string, runId: string): boolean {
		const row = this.#stmt(
			"SELECT 1 AS hit FROM group_messages WHERE group_id = ? AND run_id = ? AND sender_kind = 'bot' AND COALESCE(stance, '') != 'opening' LIMIT 1",
		).get(groupId, runId) as { hit: number } | undefined;
		return Boolean(row);
	}

	updateGroupMessageViewCard(
		messageId: string,
		patch: { state: "answered" | "dismissed"; answer?: string },
		expectedGroupId?: string,
	): BotGroupMessage | null {
		const row = (expectedGroupId
			? this.#stmt("SELECT * FROM group_messages WHERE id = ? AND group_id = ?").get(messageId, expectedGroupId)
			: this.#stmt("SELECT * FROM group_messages WHERE id = ?").get(messageId)) as unknown as
			| GroupMessageRow
			| undefined;
		if (!row) return null;
		const msg = groupMessageFromRow(row);
		if (!msg.viewCard) return null;
		const nextCard = {
			...msg.viewCard,
			state: patch.state,
			...(patch.answer !== undefined ? { answer: patch.answer } : {}),
		};
		this.#stmt("UPDATE group_messages SET view_card_json = ? WHERE id = ?").run(JSON.stringify(nextCard), messageId);
		return { ...msg, viewCard: nextCard };
	}

	listGroupMessages(groupId?: string, limit = 250, beforeCreatedAt?: number): BotGroupMessage[] {
		const safeLimit = clampStoreLimit(limit, 250, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
		if (groupId) {
			const rows = (hasBefore
				? this.#stmt(
						`SELECT * FROM (
								SELECT *, rowid AS _ord_row FROM group_messages WHERE group_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?
							) ORDER BY created_at ASC, _ord_row ASC`,
					).all(groupId, beforeCreatedAt, safeLimit)
				: this.#stmt(
						`SELECT * FROM (
								SELECT *, rowid AS _ord_row FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
							) ORDER BY created_at ASC, _ord_row ASC`,
					).all(groupId, safeLimit)) as unknown as GroupMessageRow[];
			return rows.map(groupMessageFromRow);
		}
		const groups = this.listGroups();
		if (groups.length === 0) return [];
		const perGroupLimit = Math.max(1, Math.min(safeLimit, Math.ceil(safeLimit / groups.length)));
		const stmt = hasBefore
			? this.#stmt(
					"SELECT * FROM group_messages WHERE group_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
				)
			: this.#stmt("SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?");
		const collected: BotGroupMessage[] = [];
		for (const group of groups) {
			const rows = (hasBefore
				? stmt.all(group.id, beforeCreatedAt, perGroupLimit)
				: stmt.all(group.id, perGroupLimit)) as unknown as GroupMessageRow[];
			for (let i = rows.length - 1; i >= 0; i -= 1) {
				collected.push(groupMessageFromRow(rows[i]!));
			}
		}
		collected.sort((a, b) => a.createdAt - b.createdAt);
		return collected.length > safeLimit ? collected.slice(-safeLimit) : collected;
	}

	createDelegation(
		fromBotId: string,
		toBotId: string,
		goal: string,
		summary?: string | null,
		groupId?: string | null,
		fromRunId?: string | null,
		parentWorkRef?: string | null,
	): BotDelegation {
		return this.#tx(() => {
			const nextNum = Number(this.getSetting("delegation.seq") ?? "0") + 1;
			this.setSetting("delegation.seq", String(nextNum));
			const now = Date.now();
			const cleanSummary = summary?.trim() || null;
			const cleanGroupId = groupId?.trim() || null;
			const cleanFromRunId = fromRunId?.trim() || null;
			const cleanParentWorkRef = parentWorkRef?.trim() || null;
			const delegation: BotDelegation = {
				id: randomUUID(),
				workRef: `W${nextNum}`,
				fromBotId,
				toBotId,
				goal,
				...(cleanSummary ? { summary: cleanSummary } : {}),
				...(cleanGroupId ? { groupId: cleanGroupId } : {}),
				...(cleanFromRunId ? { fromRunId: cleanFromRunId } : {}),
				...(cleanParentWorkRef ? { parentWorkRef: cleanParentWorkRef } : {}),
				state: "queued",
				result: null,
				createdAt: now,
				updatedAt: now,
			};
			this.#stmt(
				`INSERT INTO delegations(id, work_ref, from_bot_id, to_bot_id, goal, summary, group_id, from_run_id, parent_work_ref, state, result, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				delegation.id,
				delegation.workRef,
				delegation.fromBotId,
				delegation.toBotId,
				delegation.goal,
				cleanSummary,
				cleanGroupId,
				cleanFromRunId,
				cleanParentWorkRef,
				delegation.state,
				delegation.result,
				delegation.createdAt,
				delegation.updatedAt,
			);
			return delegation;
		});
	}

	searchMessages(query: string, limit = 30): BotMessageSearchHit[] {
		const trimmed = query.trim();
		if (trimmed.length < 2) return [];
		const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(60, Math.round(limit))) : 24;
		const escaped = trimmed.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
		const pattern = `%${escaped}%`;
		const normalizedNeedle = trimmed.replace(/\s+/g, " ").toLowerCase();
		const botMap = new Map(this.listBots().map(b => [b.id, b.name]));
		const safeSlice = (text: string, rawStart: number, rawEnd: number): string => {
			let s = Math.max(0, rawStart);
			let e = Math.min(text.length, rawEnd);
			if (s > 0 && s < text.length) {
				const c = text.charCodeAt(s);
				if (c >= 0xdc00 && c <= 0xdfff) s -= 1;
			}
			if (e > s && e < text.length) {
				const c = text.charCodeAt(e - 1);
				if (c >= 0xd800 && c <= 0xdbff) e += 1;
			}
			return text.slice(s, e);
		};
		const makeSnippet = (raw: string): string => {
			const flat = raw.replace(/\s+/g, " ").trim();
			const idx = flat.toLowerCase().indexOf(normalizedNeedle);
			if (idx < 0) return safeSlice(flat, 0, 140);
			const start = Math.max(0, idx - 40);
			const end = Math.min(flat.length, idx + normalizedNeedle.length + 80);
			return `${start > 0 ? "…" : ""}${safeSlice(flat, start, end)}${end < flat.length ? "…" : ""}`;
		};
		const dmRows = this.#stmt(
			`SELECT id, bot_id, run_id, role, source, sender_bot_id, content, created_at
			FROM messages
			WHERE content LIKE ? ESCAPE '\\' AND role IN ('user', 'assistant')
			ORDER BY created_at DESC LIMIT ?`,
		).all(pattern, safeLimit) as unknown as Array<{
			id: string;
			bot_id: string;
			run_id: string | null;
			role: string;
			source: string | null;
			sender_bot_id: string | null;
			content: string;
			created_at: number;
		}>;
		const grpRows = this.#stmt(
			`SELECT id, group_id, run_id, sender_kind, sender_bot_id, companion_label, content, created_at
			FROM group_messages
			WHERE content LIKE ? ESCAPE '\\' AND sender_kind IN ('user', 'bot')
			ORDER BY created_at DESC LIMIT ?`,
		).all(pattern, safeLimit) as unknown as Array<{
			id: string;
			group_id: string;
			run_id: string | null;
			sender_kind: string;
			sender_bot_id: string | null;
			companion_label: string | null;
			content: string;
			created_at: number;
		}>;
		const hits: BotMessageSearchHit[] = [
			...dmRows
				.filter(
					row =>
						!isInternalScheduledPromptMessage({
							role: row.role as BotMessage["role"],
							source: (row.source ?? undefined) as BotMessage["source"],
							content: row.content,
						}),
				)
				.map(row => ({
					targetKind: "bot" as const,
					targetId: row.bot_id,
					messageId: row.id,
					runId: row.run_id,
					senderName: row.role === "user" ? "You" : (botMap.get(row.sender_bot_id ?? row.bot_id) ?? "Bot"),
					senderBotId: row.role === "user" ? null : (row.sender_bot_id ?? row.bot_id),
					snippet: makeSnippet(row.content),
					createdAt: row.created_at,
				})),
			...grpRows.map(row => ({
				targetKind: "group" as const,
				targetId: row.group_id,
				messageId: row.id,
				runId: row.run_id,
				senderName:
					row.sender_kind === "user"
						? "You"
						: (row.sender_bot_id && botMap.get(row.sender_bot_id)) || row.companion_label?.trim() || "Bot",
				senderBotId: row.sender_bot_id,
				snippet: makeSnippet(row.content),
				createdAt: row.created_at,
			})),
		];
		hits.sort((a, b) => b.createdAt - a.createdAt);
		return hits.slice(0, safeLimit);
	}

	updateDelegation(id: string, patch: Partial<Pick<BotDelegation, "state" | "result">>): BotDelegation | null {
		const row = this.#db.prepare("SELECT * FROM delegations WHERE id = ?").get(id) as unknown as
			| DelegationRow
			| undefined;
		if (!row) return null;
		const current = delegationFromRow(row);
		const next: BotDelegation = { ...current, ...patch, updatedAt: Date.now() };
		this.#db
			.prepare("UPDATE delegations SET state = ?, result = ?, updated_at = ? WHERE id = ?")
			.run(next.state, next.result, next.updatedAt, next.id);
		return next;
	}

	listDelegations(limit = 100): BotDelegation[] {
		const rows = this.#db
			.prepare("SELECT * FROM delegations ORDER BY created_at DESC LIMIT ?")
			.all(limit) as unknown as DelegationRow[];
		return rows.map(delegationFromRow);
	}

	clearDelegationsForBot(botId: string): void {
		this.#db.prepare("DELETE FROM delegations WHERE from_bot_id = ? AND group_id IS NULL").run(botId);
	}

	clearDmRunsForBot(botId: string): void {
		this.#db
			.prepare(
				"DELETE FROM tool_steps WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ? AND group_id IS NULL AND routine_id IS NULL)",
			)
			.run(botId);
		this.#db.prepare("DELETE FROM runs WHERE bot_id = ? AND group_id IS NULL AND routine_id IS NULL").run(botId);
	}

	getComputer(botId: string, defaultWorkDir: string | null = null): BotComputer {
		const row = this.#db.prepare("SELECT value FROM settings WHERE key = ?").get(`computer:${botId}`) as
			| { value: string }
			| undefined;
		if (row) {
			const parsed = JSON.parse(row.value) as BotComputer;
			return defaultWorkDir !== null ? { ...parsed, workDir: defaultWorkDir } : parsed;
		}
		return {
			botId,
			state: "running",
			containerId: null,
			ip: null,
			takeover: false,
			mode: "local",
			controlState: "bot",
			helpReason: null,
			workDir: defaultWorkDir,
		};
	}

	setComputer(computer: BotComputer): void {
		this.setSetting(`computer:${computer.botId}`, JSON.stringify(computer));
	}

	get memoryRevision(): number {
		return this.#memory.revision;
	}

	addMemoryItem(input: CreateBotMemoryInput): {
		item: BotMemoryItem;
		count: number;
		revision: number;
		deduplicated: boolean;
	} {
		return this.#memory.add(input);
	}

	getMemoryItem(id: string): BotMemoryItem | null {
		return this.#memory.get(id);
	}

	updateMemoryItem(id: string, patch: UpdateBotMemoryInput): BotMemoryItem | null {
		return this.#memory.update(id, patch);
	}

	deleteMemoryItem(id: string): boolean {
		return this.#memory.remove(id);
	}

	listMemories(filter?: {
		scope?: BotMemoryScope;
		scopeId?: string;
		query?: string;
		limit?: number;
		includeInvalidated?: boolean;
	}): BotMemoryItem[] {
		return this.#memory.list(filter);
	}

	searchMemories(
		scopes: readonly BotMemoryScopeRef[],
		query: string,
		limit = 12,
		now?: number,
		options?: { includeInvalidated?: boolean },
	): BotMemoryItem[] {
		return this.#memory.search(scopes, query, limit, now, options);
	}

	supersedeMemoryItem(oldId: string, newInput: SupersedeBotMemoryInput, now?: number): SupersedeBotMemoryResult {
		return this.#memory.supersede(oldId, newInput, now);
	}

	linkMemories(idA: string, idB: string, now?: number): boolean {
		return this.#memory.linkMemories(idA, idB, now);
	}

	searchMemoriesWithLinks(
		query: string,
		scopes: readonly BotMemoryScopeRef[],
		limit = 12,
		now?: number,
		options?: { includeInvalidated?: boolean; maxLinked?: number },
	): BotMemorySearchWithLinksResult {
		return this.#memory.searchWithLinks(query, scopes, limit, now, options);
	}

	// ---- Executive State Delegations ----

	addOpenLoop(input: CreateBotOpenLoopInput, now?: number): BotOpenLoop {
		return this.#memory.addOpenLoop(input, now);
	}

	getOpenLoop(id: string): BotOpenLoop | null {
		return this.#memory.getOpenLoop(id);
	}

	updateOpenLoop(id: string, patch: UpdateBotOpenLoopInput, now?: number): BotOpenLoop | null {
		return this.#memory.updateOpenLoop(id, patch, now);
	}

	listOpenLoops(filter?: ListBotOpenLoopsFilter): BotOpenLoop[] {
		return this.#memory.listOpenLoops(filter);
	}

	dueOpenLoops(now?: number, botId?: string, limit?: number): BotOpenLoop[] {
		return this.#memory.dueOpenLoops(now, botId, limit);
	}

	resolveOpenLoop(id: string, lastSnapshot?: string | null, now?: number): BotOpenLoop | null {
		return this.#memory.resolveOpenLoop(id, lastSnapshot, now);
	}

	snoozeOpenLoop(
		id: string,
		untilMsOrMinutes: number | { untilMs?: number; minutes?: number },
		now?: number,
	): BotOpenLoop | null {
		return this.#memory.snoozeOpenLoop(id, untilMsOrMinutes, now);
	}

	recordThought(input: RecordBotInnerThoughtInput, now?: number): BotInnerThought {
		return this.#memory.recordThought(input, now);
	}

	getThought(id: string): BotInnerThought | null {
		return this.#memory.getThought(id);
	}

	listThoughts(filter?: ListBotInnerThoughtsFilter): BotInnerThought[] {
		return this.#memory.listThoughts(filter);
	}

	updateThoughtStatus(id: string, status: BotInnerThoughtStatus): BotInnerThought | null {
		return this.#memory.updateThoughtStatus(id, status);
	}

	decayExpiredThoughts(now?: number): number {
		return this.#memory.decayExpiredThoughts(now);
	}

	createBriefing(input: CreateBotBriefingInput, now?: number): BotBriefing {
		return this.#memory.createBriefing(input, now);
	}

	getBriefing(id: string): BotBriefing | null {
		return this.#memory.getBriefing(id);
	}

	listBriefings(filter?: ListBotBriefingsFilter): BotBriefing[] {
		return this.#memory.listBriefings(filter);
	}

	markBriefingRead(id: string, now?: number): BotBriefing | null {
		return this.#memory.markBriefingRead(id, now);
	}

	rateBriefing(
		id: string,
		rating: BotBriefingRating,
		now?: number,
		options?: { recordFeedback?: boolean },
	): BotBriefing | null {
		return this.#memory.rateBriefing(id, rating, now, options);
	}

	setBriefingAudio(id: string, audioBase64: string, audioMimeType: string): BotBriefing | null {
		return this.#memory.setBriefingAudio(id, audioBase64, audioMimeType);
	}

	setBriefingCuratedFollowup(id: string, followup: string | null): BotBriefing | null {
		return this.#memory.setBriefingCuratedFollowup(id, followup);
	}

	clearBriefingSpeculativeBranch(id: string, resolution: "merged" | "discarded"): BotBriefing | null {
		return this.#memory.clearBriefingSpeculativeBranch(id, resolution);
	}

	recordIgnoredBriefingsOlderThan(cutoffMs: number, now?: number): number {
		return this.#memory.recordIgnoredBriefingsOlderThan(cutoffMs, now);
	}

	recordFeedback(input: RecordBotFeedbackInput, now?: number): BotFeedbackEvent {
		return this.#memory.recordFeedback(input, now);
	}

	listFeedback(filter?: ListBotFeedbackFilter): BotFeedbackEvent[] {
		return this.#memory.listFeedback(filter);
	}

	computeTopicWeights(options?: {
		sinceMs?: number;
		halfLifeDays?: number;
		now?: number;
		baseline?: number;
	}): BotTopicWeightsResult {
		const baseline = options?.baseline ?? this.getExecutiveSettings().salienceThreshold;
		return this.#memory.computeTopicWeights({ ...options, baseline });
	}

	enqueueDeferredApproval(input: EnqueueBotDeferredApprovalInput, now?: number): BotDeferredApproval {
		return this.#memory.enqueueDeferredApproval(input, now);
	}

	getDeferredApproval(id: string): BotDeferredApproval | null {
		return this.#memory.getDeferredApproval(id);
	}

	listDeferredApprovals(filter?: ListBotDeferredApprovalsFilter): BotDeferredApproval[] {
		return this.#memory.listDeferredApprovals(filter);
	}

	resolveDeferredApprovalIfPending(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now?: number,
	): ResolveDeferredApprovalOutcome {
		return this.#memory.resolveDeferredApprovalIfPending(id, status, resolutionNote, now);
	}

	resolveDeferredApproval(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now?: number,
	): BotDeferredApproval | null {
		return this.#memory.resolveDeferredApproval(id, status, resolutionNote, now);
	}

	expireStaleDeferredApprovals(maxAgeMs: number, now?: number): number {
		return this.#memory.expireStaleDeferredApprovals(maxAgeMs, now);
	}

	recordSkillUsage(skillName: string, outcome: "success" | "failure", now?: number): BotSkillStat {
		return this.#memory.recordSkillUsage(skillName, outcome, now);
	}

	setSkillDeprecated(skillName: string, deprecated: boolean, now?: number): BotSkillStat | null {
		return this.#memory.setSkillDeprecated(skillName, deprecated, now);
	}

	listSkillStats(filter?: { includeDeprecated?: boolean }): BotSkillStat[] {
		return this.#memory.listSkillStats(filter);
	}

	getWatermark(source: string): BotActivityWatermark | null {
		return this.#memory.getWatermark(source);
	}

	setWatermark(source: string, cursor: string, now?: number): BotActivityWatermark {
		return this.#memory.setWatermark(source, cursor, now);
	}

	createHumanRequest(input: CreateBotHumanRequestInput, now?: number): BotHumanRequest {
		return this.#memory.createHumanRequest(input, now);
	}

	getHumanRequest(id: string): BotHumanRequest | null {
		return this.#memory.getHumanRequest(id);
	}

	listHumanRequests(filter?: ListBotHumanRequestsFilter): BotHumanRequest[] {
		return this.#memory.listHumanRequests(filter);
	}

	resolveHumanRequestIfPending(
		id: string,
		status: Exclude<BotHumanRequestStatus, "pending">,
		responseNote?: string | null,
		now?: number,
	): ResolveHumanRequestOutcome {
		return this.#memory.resolveHumanRequestIfPending(id, status, responseNote, now);
	}

	expireStaleHumanRequests(maxAgeMs: number, now?: number): number {
		return this.#memory.expireStaleHumanRequests(maxAgeMs, now);
	}

	recordEvolutionEntry(input: RecordBotEvolutionInput, now?: number): BotEvolutionEntry {
		return this.#memory.recordEvolutionEntry(input, now);
	}

	getEvolutionEntry(id: string): BotEvolutionEntry | null {
		return this.#memory.getEvolutionEntry(id);
	}

	listEvolutionEntries(filter?: ListBotEvolutionFilter): BotEvolutionEntry[] {
		return this.#memory.listEvolutionEntries(filter);
	}

	updateEvolutionStatus(
		id: string,
		status: BotEvolutionStatus,
		outcomeNote?: string | null,
		now?: number,
	): BotEvolutionEntry | null {
		return this.#memory.updateEvolutionStatus(id, status, outcomeNote, now);
	}

	exportSyncDelta(
		sinceIso?: string | number | null,
		nowOrOpts?: number | SyncDeltaOptions,
		extraOpts?: SyncDeltaOptions,
	): BotMemorySyncDelta {
		return this.#memory.exportSyncDelta(sinceIso, nowOrOpts, extraOpts);
	}

	applySyncDelta(delta: BotMemorySyncDelta, opts?: { chiefBotId?: string | null }): ApplySyncDeltaResult {
		return this.#memory.applySyncDelta(delta, opts);
	}

	pinnedMemorySummary(scopes: readonly BotMemoryScopeRef[], maxChars = 3_000): string {
		return this.#memory.pinnedSummary(scopes, maxChars);
	}

	recentMemoryUpdates(scopes: readonly BotMemoryScopeRef[], sinceMs: number, limit = 15): BotMemoryItem[] {
		return this.#memory.updatedSince(scopes, sinceMs, limit);
	}

	migrateLegacyMemoryRows(
		rows: ReadonlyArray<{
			scope: BotMemoryScope;
			scopeId: string;
			content: string;
			author: string;
			createdAt?: number;
		}>,
	): number {
		return this.#memory.migrateLegacyRows(rows);
	}

	listFileWatches(botId?: string): BotFileWatch[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM bot_file_watches WHERE bot_id = ? ORDER BY created_at DESC").all(botId)
			: this.#db
					.prepare("SELECT * FROM bot_file_watches ORDER BY created_at DESC")
					.all()) as unknown as FileWatchRow[];
		return rows.map(fileWatchFromRow);
	}

	getFileWatch(id: string): BotFileWatch | null {
		const row = this.#db.prepare("SELECT * FROM bot_file_watches WHERE id = ?").get(id) as unknown as
			| FileWatchRow
			| undefined;
		return row ? fileWatchFromRow(row) : null;
	}

	createFileWatch(input: CreateBotFileWatchInput): BotFileWatch {
		const name = input.name.trim().slice(0, 80);
		const watchPath = input.watchPath.trim();
		if (!name || !watchPath) throw new Error("File watch name and watchPath are required.");
		const now = Date.now();
		const id = randomUUID();
		const glob = input.glob?.trim() || "**/*";
		const promptTemplate =
			input.promptTemplate?.trim() || "Review the modified files and take the appropriate action concisely.";
		const enabled = input.enabled !== false;
		const cooldownSec =
			typeof input.cooldownSec === "number" && Number.isFinite(input.cooldownSec)
				? Math.max(5, Math.min(86_400, Math.round(input.cooldownSec)))
				: 30;
		this.#db
			.prepare(
				`INSERT INTO bot_file_watches(id, bot_id, name, watch_path, glob, prompt_template, enabled, cooldown_sec, last_fired_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
			)
			.run(id, input.botId, name, watchPath, glob, promptTemplate, enabled ? 1 : 0, cooldownSec, now, now);
		return this.getFileWatch(id)!;
	}

	updateFileWatch(id: string, patch: UpdateBotFileWatchInput): BotFileWatch | null {
		const current = this.getFileWatch(id);
		if (!current) return null;
		const name = patch.name !== undefined ? patch.name.trim().slice(0, 80) || current.name : current.name;
		const watchPath = patch.watchPath !== undefined ? patch.watchPath.trim() || current.watchPath : current.watchPath;
		const glob = patch.glob !== undefined ? patch.glob.trim() || "**/*" : current.glob;
		const promptTemplate =
			patch.promptTemplate !== undefined
				? patch.promptTemplate.trim() || current.promptTemplate
				: current.promptTemplate;
		const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
		const cooldownSec =
			patch.cooldownSec !== undefined && Number.isFinite(patch.cooldownSec)
				? Math.max(5, Math.min(86_400, Math.round(patch.cooldownSec)))
				: current.cooldownSec;
		const now = Date.now();
		this.#db
			.prepare(
				"UPDATE bot_file_watches SET name = ?, watch_path = ?, glob = ?, prompt_template = ?, enabled = ?, cooldown_sec = ?, updated_at = ? WHERE id = ?",
			)
			.run(name, watchPath, glob, promptTemplate, enabled ? 1 : 0, cooldownSec, now, id);
		return this.getFileWatch(id);
	}

	deleteFileWatch(id: string): boolean {
		const res = this.#db.prepare("DELETE FROM bot_file_watches WHERE id = ?").run(id);
		return Number(res.changes) > 0;
	}

	markFileWatchFired(id: string, now = Date.now()): void {
		this.#db.prepare("UPDATE bot_file_watches SET last_fired_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
	}

	saveQueuedRun(item: PersistedQueuedRun): void {
		this.#db
			.prepare(
				`INSERT OR REPLACE INTO queued_runs(run_id, bot_id, prompt, source, routine_name, group_id, depth, root_key, scheduled_for, suppress_noop, attachments_json, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				item.runId,
				item.botId,
				item.prompt,
				item.source,
				item.routineName,
				item.groupId,
				item.depth,
				item.rootKey,
				item.scheduledFor,
				item.suppressNoop == null ? null : item.suppressNoop ? 1 : 0,
				item.attachments && item.attachments.length > 0 ? JSON.stringify(item.attachments) : null,
				item.createdAt,
			);
	}

	deleteQueuedRun(runId: string): void {
		this.#db.prepare("DELETE FROM queued_runs WHERE run_id = ?").run(runId);
	}

	listQueuedRuns(botId?: string): PersistedQueuedRun[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM queued_runs WHERE bot_id = ? ORDER BY created_at ASC").all(botId)
			: this.#db.prepare("SELECT * FROM queued_runs ORDER BY created_at ASC").all()) as unknown as QueuedRunRow[];
		return rows.map(row => {
			const attachments = parseAttachmentsJson(row.attachments_json);
			return {
				runId: row.run_id,
				botId: row.bot_id,
				prompt: row.prompt,
				source: row.source,
				routineName: row.routine_name,
				groupId: row.group_id,
				depth: row.depth,
				rootKey: row.root_key,
				scheduledFor: row.scheduled_for,
				...(row.suppress_noop != null ? { suppressNoop: row.suppress_noop === 1 } : {}),
				...(attachments ? { attachments } : {}),
				createdAt: row.created_at,
			};
		});
	}

	createCheckBack(botId: string, note: string, fireAt: number, suppressNoop = true): BotCheckBack {
		return this.#tx(() => {
			const pendingCount = this.#stmt(
				"SELECT COUNT(*) as cnt FROM check_backs WHERE bot_id = ? AND status = 'pending'",
			).get(botId) as { cnt: number };
			if (pendingCount.cnt >= MAX_PENDING_CHECK_BACKS_PER_BOT) {
				throw new Error(`Check-back limit (${MAX_PENDING_CHECK_BACKS_PER_BOT}) reached for this bot.`);
			}
			const checkBack: BotCheckBack = {
				id: randomUUID(),
				botId,
				note: note.trim(),
				fireAt,
				status: "pending",
				suppressNoop,
				createdAt: Date.now(),
				firedAt: null,
			};
			this.#stmt(
				`INSERT INTO check_backs(id, bot_id, note, fire_at, status, suppress_noop, created_at, fired_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				checkBack.id,
				checkBack.botId,
				checkBack.note,
				checkBack.fireAt,
				checkBack.status,
				checkBack.suppressNoop ? 1 : 0,
				checkBack.createdAt,
				checkBack.firedAt,
			);
			return checkBack;
		});
	}

	dueCheckBacks(now: number): BotCheckBack[] {
		const rows = this.#db
			.prepare("SELECT * FROM check_backs WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at ASC")
			.all(now) as unknown as CheckBackRow[];
		return rows.map(row => ({
			id: row.id,
			botId: row.bot_id,
			note: row.note,
			fireAt: row.fire_at,
			status: row.status,
			suppressNoop: row.suppress_noop !== 0,
			createdAt: row.created_at,
			firedAt: row.fired_at,
		}));
	}

	markCheckBackFired(id: string, firedAt = Date.now()): boolean {
		const info = this.#stmt(
			"UPDATE check_backs SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'",
		).run(firedAt, id);
		return Number(info.changes) === 1;
	}

	listCheckBacks(botId?: string): BotCheckBack[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM check_backs WHERE bot_id = ? ORDER BY fire_at ASC").all(botId)
			: this.#db.prepare("SELECT * FROM check_backs ORDER BY fire_at ASC").all()) as unknown as CheckBackRow[];
		return rows.map(row => ({
			id: row.id,
			botId: row.bot_id,
			note: row.note,
			fireAt: row.fire_at,
			status: row.status,
			suppressNoop: row.suppress_noop !== 0,
			createdAt: row.created_at,
			firedAt: row.fired_at,
		}));
	}

	tryClaimRoutineOccurrence(routineId: string, botId: string, scheduledFor: number, now = Date.now()): boolean {
		const key = `${routineId}:${scheduledFor}`;
		const prevFailures = this.getRoutineConsecutiveFailures(routineId);
		const info = this.#db
			.prepare(
				`INSERT OR IGNORE INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
				VALUES (?, ?, ?, ?, NULL, 'claimed', ?, ?, ?)`,
			)
			.run(key, routineId, botId, scheduledFor, prevFailures, now, now);
		return Number(info.changes) > 0;
	}

	countBotRoutineRunsSince(
		botId: string,
		sinceMs: number,
		options?: { excludeHeartbeatTrack?: boolean; routineId?: string },
	): number {
		if (options?.routineId) {
			const row = this.#db
				.prepare(
					"SELECT COUNT(*) as cnt FROM routine_executions WHERE bot_id = ? AND routine_id = ? AND created_at >= ? AND status NOT IN ('capped', 'skipped', 'missed')",
				)
				.get(botId, options.routineId, sinceMs) as { cnt: number };
			return row.cnt;
		}
		if (options?.excludeHeartbeatTrack) {
			const row = this.#db
				.prepare(
					`SELECT COUNT(*) as cnt
					FROM routine_executions re
					LEFT JOIN routines r ON r.id = re.routine_id
					WHERE re.bot_id = ? AND re.created_at >= ?
						AND re.status NOT IN ('capped', 'skipped', 'missed')
						AND COALESCE(r.track, '') != 'heartbeat'`,
				)
				.get(botId, sinceMs) as { cnt: number };
			return row.cnt;
		}
		const row = this.#db
			.prepare(
				"SELECT COUNT(*) as cnt FROM routine_executions WHERE bot_id = ? AND created_at >= ? AND status NOT IN ('capped', 'skipped', 'missed')",
			)
			.get(botId, sinceMs) as { cnt: number };
		return row.cnt;
	}

	listRoutineExecutionStats(botId?: string, sinceMs = 0): BotRoutineExecutionStat[] {
		const routines = this.listRoutines(botId);
		const rows = (botId
			? this.#db
					.prepare(
						`SELECT routine_id, status, COUNT(*) AS cnt, MAX(updated_at) AS last_at
						FROM routine_executions
						WHERE bot_id = ? AND created_at >= ?
						GROUP BY routine_id, status`,
					)
					.all(botId, sinceMs)
			: this.#db
					.prepare(
						`SELECT routine_id, status, COUNT(*) AS cnt, MAX(updated_at) AS last_at
						FROM routine_executions
						WHERE created_at >= ?
						GROUP BY routine_id, status`,
					)
					.all(sinceMs)) as unknown as Array<{
			routine_id: string;
			status: string;
			cnt: number;
			last_at: number | null;
		}>;
		const byRoutine = new Map<
			string,
			{
				succeeded: number;
				failed: number;
				skipped: number;
				capped: number;
				missed: number;
				total: number;
				lastAt: number | null;
			}
		>();
		for (const row of rows) {
			let agg = byRoutine.get(row.routine_id);
			if (!agg) {
				agg = { succeeded: 0, failed: 0, skipped: 0, capped: 0, missed: 0, total: 0, lastAt: null };
				byRoutine.set(row.routine_id, agg);
			}
			const count = Number(row.cnt ?? 0);
			agg.total += count;
			if (row.status === "succeeded") agg.succeeded += count;
			else if (row.status === "failed") agg.failed += count;
			else if (row.status === "skipped") agg.skipped += count;
			else if (row.status === "capped") agg.capped += count;
			else if (row.status === "missed") agg.missed += count;
			if (row.last_at != null && (agg.lastAt === null || row.last_at > agg.lastAt)) {
				agg.lastAt = row.last_at;
			}
		}
		return routines.map(r => {
			const agg = byRoutine.get(r.id);
			return {
				routineId: r.id,
				botId: r.botId,
				name: r.name,
				track: r.track ?? null,
				enabled: r.enabled,
				consecutiveFailures: r.consecutiveFailures ?? 0,
				totalExecutions: agg?.total ?? 0,
				succeeded: agg?.succeeded ?? 0,
				failed: agg?.failed ?? 0,
				skipped: agg?.skipped ?? 0,
				capped: agg?.capped ?? 0,
				missed: agg?.missed ?? 0,
				lastRunAt: agg?.lastAt ?? null,
			};
		});
	}

	recordUnattendedExecution(
		key: string,
		routineId: string,
		botId: string,
		runId: string | null,
		now = Date.now(),
	): void {
		this.#db
			.prepare(
				`INSERT OR IGNORE INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, 'succeeded', 0, ?, ?)`,
			)
			.run(key, routineId, botId, now, runId, now, now);
	}

	resetRoutineFailures(routineId: string, now = Date.now()): void {
		this.#stmt("UPDATE routines SET consecutive_failures = 0, updated_at = ? WHERE id = ?").run(now, routineId);
		this.#stmt(
			"UPDATE routine_executions SET consecutive_failures = 0, updated_at = ? WHERE routine_id = ? AND consecutive_failures > 0",
		).run(now, routineId);
	}

	getRoutineConsecutiveFailures(routineId: string): number {
		const row = this.#stmt("SELECT consecutive_failures FROM routines WHERE id = ?").get(routineId) as
			| { consecutive_failures: number | null }
			| undefined;
		return row?.consecutive_failures ?? 0;
	}

	claimDueRoutine(
		routine: BotRoutine,
		now = Date.now(),
		misfireGraceMs = 5 * 60_000,
	): { action: "run" | "missed" | "duplicate"; routine: BotRoutine; scheduledFor: number } {
		const scheduledFor = routine.nextRunAt ?? now;
		const key = `${routine.id}:${scheduledFor}`;
		const isOnce = routine.schedule.kind === "once";
		const policy: BotRoutineMisfirePolicy = routine.misfirePolicy ?? (isOnce ? "fire_once" : "skip");
		const isMisfire = !isOnce && policy === "skip" && now - scheduledFor > misfireGraceMs;
		const nextRunAt = isOnce ? null : nextFireAfter(routine.schedule, now);
		const nextEnabled = isOnce ? false : routine.enabled;
		const prevFailures = this.getRoutineConsecutiveFailures(routine.id);
		let claimed = false;
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			this.#db
				.prepare("UPDATE routines SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?")
				.run(nextEnabled ? 1 : 0, nextRunAt, now, routine.id);
			const status = isMisfire ? "missed" : "claimed";
			const info = this.#db
				.prepare(
					`INSERT OR IGNORE INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
					VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
				)
				.run(key, routine.id, routine.botId, scheduledFor, status, prevFailures, now, now);
			claimed = Number(info.changes) > 0;
			this.#db.exec("COMMIT");
		} catch (error) {
			try {
				this.#db.exec("ROLLBACK");
			} catch {
				// ignore rollback failure
			}
			throw error;
		}
		const updatedRoutine = this.getRoutine(routine.id) ?? {
			...routine,
			enabled: nextEnabled,
			nextRunAt,
			updatedAt: now,
		};
		if (!claimed) return { action: "duplicate", routine: updatedRoutine, scheduledFor };
		return { action: isMisfire ? "missed" : "run", routine: updatedRoutine, scheduledFor };
	}

	pruneOldData(
		retainDays = 30,
		now = Date.now(),
	): {
		runs: number;
		toolSteps: number;
		audit: number;
		routineExecutions: number;
		logs: number;
		approvals: number;
		routineProposals: number;
		delegations: number;
		checkBacks: number;
		groupSessions: number;
	} {
		const cutoff = now - Math.max(1, retainDays) * 24 * 60 * 60_000;
		const runs = Number(
			this.#stmt(
				"DELETE FROM runs WHERE state NOT IN ('queued', 'running') AND COALESCE(ended_at, created_at) < ?",
			).run(cutoff).changes,
		);
		const toolSteps = Number(
			this.#stmt("DELETE FROM tool_steps WHERE state != 'running' AND COALESCE(ended_at, started_at) < ?").run(
				cutoff,
			).changes,
		);
		const audit = Number(this.#stmt("DELETE FROM audit WHERE created_at < ?").run(cutoff).changes);
		const routineExecutions = Number(
			this.#stmt("DELETE FROM routine_executions WHERE created_at < ?").run(cutoff).changes,
		);
		this.flushLogs();
		const logs = Number(this.#stmt("DELETE FROM bot_logs WHERE created_at < ?").run(cutoff).changes);
		const approvals = Number(
			this.#stmt("DELETE FROM approvals WHERE state != 'pending' AND COALESCE(resolved_at, created_at) < ?").run(
				cutoff,
			).changes,
		);
		const routineProposals = Number(
			this.#stmt(
				"DELETE FROM routine_proposals WHERE state != 'pending' AND COALESCE(resolved_at, created_at) < ?",
			).run(cutoff).changes,
		);
		const delegations = Number(
			this.#stmt(
				"DELETE FROM delegations WHERE state NOT IN ('queued', 'running', 'waiting') AND updated_at < ?",
			).run(cutoff).changes,
		);
		const checkBacks = Number(
			this.#stmt("DELETE FROM check_backs WHERE status != 'pending' AND COALESCE(fired_at, created_at) < ?").run(
				cutoff,
			).changes,
		);
		const groupSessions = Number(
			this.#stmt(
				"DELETE FROM bot_group_sessions WHERE status != 'running' AND COALESCE(ended_at, started_at) < ?",
			).run(cutoff).changes,
		);
		return {
			runs,
			toolSteps,
			audit,
			routineExecutions,
			logs,
			approvals,
			routineProposals,
			delegations,
			checkBacks,
			groupSessions,
		};
	}

	recordRoutineOutcome(
		routineId: string,
		botId: string,
		scheduledFor: number,
		status: "succeeded" | "failed" | "skipped" | "capped" | "missed",
		runId: string | null,
		now = Date.now(),
	): number {
		return this.#tx(() => {
			const key = `${routineId}:${scheduledFor}`;
			const prevFailures = this.getRoutineConsecutiveFailures(routineId);
			const nextFailures = status === "failed" ? prevFailures + 1 : status === "succeeded" ? 0 : prevFailures;
			this.#stmt("UPDATE routines SET consecutive_failures = ? WHERE id = ?").run(nextFailures, routineId);
			this.#stmt(
				`INSERT INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(occurrence_key) DO UPDATE SET
					run_id = excluded.run_id,
					status = excluded.status,
					consecutive_failures = excluded.consecutive_failures,
					updated_at = excluded.updated_at`,
			).run(key, routineId, botId, scheduledFor, runId, status, nextFailures, now, now);
			return nextFailures;
		});
	}
}
