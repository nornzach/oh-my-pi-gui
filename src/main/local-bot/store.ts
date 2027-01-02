import { randomBytes, randomUUID } from "node:crypto";
import * as path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { buildBranchHandoffPacket, sanitizeBranchTitle } from "../../shared/bot-core/branch-handoff";
import {
	type BotMcpAllowedAction,
	type BotMcpGrant,
	type BotMcpIdempotencyRecord,
	type BotMcpIdempotencyStatus,
	type BotMcpStoreAdapter,
	hashMcpGrantToken,
} from "../../shared/bot-core/mcp-server-core";
import {
	type ApplySyncDeltaResult,
	type BotActivityWatermark,
	type BotMemoryConflictCandidate,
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
import { startOfTodayMs } from "../../shared/bot-core/message-utils";
import { validatePrecheckArgv } from "../../shared/bot-core/precheck";
import { LocalSecretEnvelope, type SafeStorageLike } from "../../shared/bot-core/secret-envelope";
import { redactBotSecrets } from "../../shared/bot-core/secrets";
import { BOT_DB_SCHEMA_VERSION, NewerDatabaseSchemaError, readSqliteUserVersion } from "../../shared/bot-db-version";
import {
	isHiddenBotStubMessage,
	isInternalScheduledPromptMessage,
	summarizeBotMessagePreview,
} from "../../shared/bot-message-preview";
import {
	defaultChiefInstructions,
	defaultChiefWelcomeMessage,
	isDefaultChiefInstructions,
	isDefaultChiefWelcomeMessage,
	isLegacyDefaultChiefInstructions,
} from "../../shared/bot-presets";
import {
	type ActivitySourceId,
	type BotActMode,
	type BotAgentWait,
	type BotAgentWaitStatus,
	type BotAgentWaitWakeSource,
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
	type BotExternalVaultProviderConfig,
	type BotExternalVaultProviderId,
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
	type BotMcpGrantAction,
	type BotMcpGrantCallLog,
	type BotMcpGrantPublic,
	type BotMemoryFilter,
	type BotMemoryItem,
	type BotMemoryKind,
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
	type BotThread,
	type BotToolStep,
	type BotTrustZone,
	type BotUsageRunRecord,
	type BotWorkspaceSettings,
	type CreateBotAgentWaitInput,
	type CreateBotFileWatchInput,
	type CreateBotInput,
	type CreateBotMcpGrantInput,
	type CreateBotMemoryInput,
	type CreateGroupInput,
	type CreateRoutineInput,
	defaultExecutiveSettings,
	type MessagingChannelConfig,
	type MessagingChannelMode,
	type UpdateBotFileWatchInput,
	type UpdateBotInput,
	type UpdateBotMcpGrantInput,
	type UpdateBotMemoryInput,
	type UpdateGroupInput,
} from "../../shared/bot-protocol";
import { normalizeFallbackModels } from "../../shared/bot-retry";
import { DEFAULT_GLOBAL_APPROVAL_POLICY } from "../../shared/bot-risk";
import { isValidTimeZone, nextFireAfter } from "../../shared/schedule";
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
	fallback_models_json?: string | null;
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
	parent_bot_id?: string | null;
	ephemeral?: number | null;
	thinking_level?: string | null;
	created_at: number;
	updated_at: number;
}

interface MessageRow {
	id: string;
	bot_id: string;
	thread_id?: string | null;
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

interface ThreadRow {
	id: string;
	bot_id: string;
	title: string;
	parent_thread_id: string | null;
	branch_message_id: string | null;
	session_file: string | null;
	handoff_pending: number;
	handoff_packet: string | null;
	archived: number;
	created_at: number;
	updated_at: number;
}

interface ToolStepRow {
	id: string;
	bot_id: string;
	group_id: string | null;
	thread_id?: string | null;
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
	precheck_argv_json?: string | null;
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
	precheck_argv_json?: string | null;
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
	thread_id?: string | null;
	routine_id: string | null;
	mcp_grant_id?: string | null;
	trigger: BotRun["trigger"];
	source?: BotRun["source"] | null;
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
	queue_order?: number | null;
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
	owner_bot_id?: string | null;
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
	owner_bot_id?: string | null;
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
	inter_bot_reply_count?: number | null;
	started_at: number;
	ended_at: number | null;
}

interface DelegationRow {
	id: string;
	work_ref: string;
	from_bot_id: string;
	from_bot_name?: string | null;
	to_bot_id: string;
	to_bot_name?: string | null;
	goal: string;
	summary: string | null;
	group_id?: string | null;
	from_run_id?: string | null;
	parent_work_ref?: string | null;
	swarm_batch_id?: string | null;
	supersedes_work_ref?: string | null;
	handoff_mode?: string | null;
	state: BotDelegation["state"];
	result: string | null;
	created_at: number;
	updated_at: number;
}

interface AgentWaitRow {
	id: string;
	bot_id: string;
	group_id: string | null;
	origin_run_id: string | null;
	request_summary: string;
	note: string;
	wake_source: BotAgentWaitWakeSource;
	routine_id: string | null;
	webhook_token: string | null;
	status: BotAgentWaitStatus;
	wake_count: number;
	expires_at: number | null;
	last_woken_at: number | null;
	created_at: number;
	updated_at: number;
}

interface McpGrantRow {
	id: string;
	name: string;
	token_hash: string;
	allowed_actions: string;
	allowed_bot_ids: string;
	rate_limit_per_hour: number;
	max_concurrent: number;
	daily_budget_usd: number | null;
	revoked_at: number | null;
	created_at: number;
	last_used_at: number | null;
}

interface McpIdempotencyRow {
	grant_id: string;
	tool_name: string;
	request_id: string;
	args_hash: string;
	status: BotMcpIdempotencyStatus;
	result_json: string | null;
	created_at: number;
}

const DEFAULT_LOCAL_MCP_PORT = 18791;
const VALID_MCP_ACTIONS = new Set<BotMcpAllowedAction>([
	"read_status",
	"chat",
	"delegate",
	"memory_read",
	"routines_read",
	"routines_trigger",
	"files_read",
]);

function parseMcpActionsJson(raw: string): BotMcpAllowedAction[] {
	return parseStringArrayJson(raw).filter((item): item is BotMcpAllowedAction =>
		VALID_MCP_ACTIONS.has(item as BotMcpAllowedAction),
	);
}

function mcpGrantFromRow(row: McpGrantRow): BotMcpGrant {
	return {
		id: row.id,
		name: row.name,
		tokenHash: row.token_hash,
		allowedActions: parseMcpActionsJson(row.allowed_actions),
		allowedBotIds: parseStringArrayJson(row.allowed_bot_ids),
		rateLimitPerHour: Number(row.rate_limit_per_hour ?? 30),
		maxConcurrent: Number(row.max_concurrent ?? 2),
		dailyBudgetUsd: typeof row.daily_budget_usd === "number" ? row.daily_budget_usd : null,
		revokedAt: row.revoked_at ?? null,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at ?? null,
	};
}

interface McpCallLogRow {
	id: string;
	grant_id: string;
	bot_id: string | null;
	action: string;
	tool_name: string | null;
	ok: number;
	cost_usd: number | null;
	duration_ms: number | null;
	error: string | null;
	created_at: number;
}

function mcpCallLogFromRow(row: McpCallLogRow): BotMcpGrantCallLog {
	return {
		id: row.id,
		grantId: row.grant_id,
		botId: row.bot_id ?? null,
		action: row.action,
		toolName: row.tool_name ?? null,
		ok: row.ok === 1,
		costUsd: typeof row.cost_usd === "number" ? row.cost_usd : null,
		durationMs: typeof row.duration_ms === "number" ? row.duration_ms : null,
		error: row.error ?? null,
		createdAt: row.created_at,
	};
}

function startOfMonthMs(now = Date.now()): number {
	const d = new Date(now);
	return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime();
}

function normalizeBudgetAlertThresholds(raw: unknown): number[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const unique = new Set<number>();
	for (const item of raw) {
		if (typeof item !== "number" || !Number.isFinite(item)) continue;
		const rounded = Math.round(item);
		if (rounded >= 1 && rounded <= 100) unique.add(rounded);
	}
	if (unique.size === 0) return undefined;
	return [...unique].sort((a, b) => a - b);
}

function mcpGrantToPublic(
	grant: BotMcpGrant,
	live?: { dailySpendUsd?: number; callsLastHour?: number; activeInFlight?: number },
): BotMcpGrantPublic {
	return {
		id: grant.id,
		name: grant.name,
		allowedActions: [...grant.allowedActions] as BotMcpGrantAction[],
		allowedBotIds: [...grant.allowedBotIds],
		rateLimitPerHour: grant.rateLimitPerHour,
		maxConcurrent: grant.maxConcurrent,
		dailyBudgetUsd: grant.dailyBudgetUsd,
		revokedAt: grant.revokedAt,
		createdAt: grant.createdAt,
		lastUsedAt: grant.lastUsedAt,
		...(live?.dailySpendUsd !== undefined ? { dailySpendUsd: live.dailySpendUsd } : {}),
		...(live?.callsLastHour !== undefined ? { callsLastHour: live.callsLastHour } : {}),
		...(live?.activeInFlight !== undefined ? { activeInFlight: live.activeInFlight } : {}),
	};
}

function mcpIdempotencyFromRow(row: McpIdempotencyRow): BotMcpIdempotencyRecord {
	const status: BotMcpIdempotencyStatus =
		row.status === "completed" || row.status === "outcome_unknown" ? row.status : "in_flight";
	return {
		grantId: row.grant_id,
		toolName: row.tool_name,
		requestId: row.request_id,
		argsHash: row.args_hash,
		status,
		resultJson: row.result_json ?? null,
		createdAt: row.created_at,
	};
}

export interface PersistedQueuedRun {
	runId: string;
	botId: string;
	prompt: string;
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	threadId?: string | null;
	depth: number;
	rootKey: string;
	scheduledFor: number | null;
	suppressNoop?: boolean | null;
	attachments?: BotAttachment[];
	position?: number | null;
	createdAt: number;
}

interface QueuedRunRow {
	run_id: string;
	bot_id: string;
	prompt: string;
	source: PersistedQueuedRun["source"];
	routine_name: string | null;
	group_id: string | null;
	thread_id?: string | null;
	depth: number;
	root_key: string;
	scheduled_for: number | null;
	suppress_noop: number | null;
	attachments_json: string | null;
	position?: number | null;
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
	appToken?: string;
	appSecret?: string;
	signingSecret?: string;
	headers?: Record<string, string>;
}

export interface StoredExternalVaultProviderConfig {
	enabled: boolean;
	binaryPath?: string | null;
	vault?: string | null;
	sessionToken?: string | null;
	serviceAccountToken?: string | null;
	timeoutMs?: number;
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

function parseFallbackModelsJson(raw: string | null | undefined, primaryModel?: string | null): string[] | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw);
		const normalized = normalizeFallbackModels(parsed, primaryModel);
		return normalized.length > 0 ? normalized : undefined;
	} catch {
		return undefined;
	}
}

const botFromRow = (row: BotRow): BotProfile => {
	const quietHours = parseQuietHoursJson(row.quiet_hours_json);
	const fallbackModels = parseFallbackModelsJson(row.fallback_models_json, row.model);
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
		...(fallbackModels ? { fallbackModels } : {}),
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
		...(row.parent_bot_id ? { parentBotId: row.parent_bot_id } : {}),
		...(row.ephemeral === 1 ? { ephemeral: true } : {}),
		...(row.thinking_level?.trim() ? { thinkingLevel: row.thinking_level.trim() } : {}),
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
		...(row.thread_id ? { threadId: row.thread_id } : {}),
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

const threadFromRow = (row: ThreadRow): BotThread => ({
	id: row.id,
	botId: row.bot_id,
	title: row.title,
	parentThreadId: row.parent_thread_id,
	branchMessageId: row.branch_message_id,
	archived: row.archived === 1,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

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
const SILENT_NOOP_LTRIM_CHARS = " \t\n\r\f\v\u00A0\u3000`*_~>-–—";
const SILENT_NOOP_RTRIM_CHARS = " \t\n\r\f\v\u00A0\u3000`*_~.-–—!！。";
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
	has_view_card: number;
	view_card_kind: string | null;
	view_card_title: string | null;
	attachment_count: number;
	first_attachment_name: string | null;
	created_at: number;
}

function buildPreviewAttachmentsStub(count: number, firstName: string | null): BotAttachment[] | undefined {
	if (!Number.isFinite(count) || count <= 0) return undefined;
	const safeCount = Math.min(Math.floor(count), 100);
	const first: BotAttachment = {
		id: "",
		kind: "file",
		name: typeof firstName === "string" && firstName.length > 0 ? firstName : "attachment",
		mimeType: "",
		size: 0,
	};
	if (safeCount === 1) return [first];
	const list: BotAttachment[] = [first];
	for (let i = 1; i < safeCount; i += 1) {
		list.push(first);
	}
	return list;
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
		const viewCard =
			row.has_view_card === 1
				? ({
						kind: (row.view_card_kind || "card") as NonNullable<BotMessage["viewCard"]>["kind"],
						...(typeof row.view_card_title === "string" ? { title: row.view_card_title } : {}),
					} as BotMessage["viewCard"])
				: null;
		const attachments = buildPreviewAttachmentsStub(row.attachment_count, row.first_attachment_name);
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
	...(row.thread_id ? { threadId: row.thread_id } : {}),
	runId: row.run_id,
	toolName: row.tool_name,
	args: JSON.parse(row.args_json) as Record<string, unknown>,
	state: row.state,
	outputPreview: row.output_preview,
	startedAt: row.started_at,
	endedAt: row.ended_at,
});

function parsePrecheckArgvJson(raw: string | null | undefined): string[] | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return validatePrecheckArgv(parsed) ?? undefined;
	} catch {
		return undefined;
	}
}

const routineFromRow = (row: RoutineRow): BotRoutine => {
	const precheckArgv = parsePrecheckArgvJson(row.precheck_argv_json);
	return {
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
		...(precheckArgv ? { precheckArgv } : {}),
		...(row.gate_model != null ? { gateModel: row.gate_model } : {}),
		...(row.suppress_noop === 1 ? { suppressNoop: true } : row.suppress_noop === 0 ? { suppressNoop: false } : {}),
		...(row.misfire_policy ? { misfirePolicy: row.misfire_policy } : {}),
		...(row.track ? { track: row.track } : {}),
		...(row.owner_bot_id ? { ownerBotId: row.owner_bot_id } : {}),
		...(row.target_group_id ? { targetGroupId: row.target_group_id } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
};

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
	const precheckArgv = parsePrecheckArgvJson(row.precheck_argv_json);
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
		...(precheckArgv ? { precheckArgv } : {}),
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
	...(row.thread_id ? { threadId: row.thread_id } : {}),
	routineId: row.routine_id,
	trigger: row.trigger,
	...(row.source ? { source: row.source } : {}),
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
	...(row.queue_order != null ? { queueOrder: row.queue_order } : {}),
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
	ownerBotId: row.owner_bot_id ?? null,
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
		ownerBotId: row.owner_bot_id ?? null,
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
		...(typeof row.inter_bot_reply_count === "number" && row.inter_bot_reply_count > 0
			? { interBotReplyCount: row.inter_bot_reply_count }
			: {}),
		startedAt: row.started_at,
		endedAt: row.ended_at,
	};
};

const delegationFromRow = (row: DelegationRow): BotDelegation => ({
	id: row.id,
	workRef: row.work_ref,
	fromBotId: row.from_bot_id,
	...(row.from_bot_name != null ? { fromBotName: row.from_bot_name } : {}),
	toBotId: row.to_bot_id,
	...(row.to_bot_name != null ? { toBotName: row.to_bot_name } : {}),
	goal: row.goal,
	...(row.summary != null ? { summary: row.summary } : {}),
	...(row.group_id != null ? { groupId: row.group_id } : {}),
	...(row.from_run_id != null ? { fromRunId: row.from_run_id } : {}),
	...(row.parent_work_ref != null ? { parentWorkRef: row.parent_work_ref } : {}),
	...(row.swarm_batch_id != null ? { swarmBatchId: row.swarm_batch_id } : {}),
	...(row.supersedes_work_ref != null ? { supersedesWorkRef: row.supersedes_work_ref } : {}),
	...(row.handoff_mode === "transfer" || row.handoff_mode === "assign" ? { handoffMode: row.handoff_mode } : {}),
	state: row.state,
	result: row.result,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

function maskWebhookToken(token: string | null | undefined): string | null {
	if (!token) return null;
	if (token.length <= 10) return "••••";
	return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

const agentWaitFromRow = (row: AgentWaitRow): BotAgentWait => ({
	id: row.id,
	botId: row.bot_id,
	groupId: row.group_id ?? null,
	originRunId: row.origin_run_id ?? null,
	requestSummary: row.request_summary,
	note: row.note,
	wakeSource: row.wake_source,
	routineId: row.routine_id ?? null,
	webhookTokenPreview: maskWebhookToken(row.webhook_token),
	status: row.status,
	wakeCount: Number(row.wake_count ?? 0),
	expiresAt: row.expires_at ?? null,
	lastWokenAt: row.last_woken_at ?? null,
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

export class LocalBotStore implements BotMcpStoreAdapter {
	readonly #dbPath: string;
	readonly #db: DatabaseSync;
	readonly #memory: BotMemoryEngine;
	readonly #secretEnvelope: LocalSecretEnvelope;
	readonly #stmtCache = new Map<string, StatementSync>();
	#queuedLogs: QueuedLogInput[] = [];
	#logFlushTimer: NodeJS.Timeout | null = null;
	#closed = false;

	constructor(dbPath: string, options?: { safeStorage?: SafeStorageLike }) {
		this.#dbPath = dbPath;
		const userVersion = readSqliteUserVersion(dbPath);
		if (userVersion !== null && userVersion > BOT_DB_SCHEMA_VERSION) {
			throw new NewerDatabaseSchemaError(userVersion, BOT_DB_SCHEMA_VERSION, dbPath);
		}
		this.#db = new DatabaseSync(dbPath);
		this.#secretEnvelope = new LocalSecretEnvelope(dbPath, {
			keyFileName: ".local-bot-store.key",
			safeStorage: options?.safeStorage,
		});
		this.#db.exec(
			"PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = 67108864; PRAGMA wal_autocheckpoint = 1000;",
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
				thread_id TEXT,
				depth INTEGER NOT NULL DEFAULT 0,
				root_key TEXT NOT NULL,
				scheduled_for INTEGER,
				position INTEGER,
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
			CREATE TABLE IF NOT EXISTS agent_waits (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				group_id TEXT,
				origin_run_id TEXT,
				request_summary TEXT NOT NULL,
				note TEXT NOT NULL,
				wake_source TEXT NOT NULL,
				routine_id TEXT,
				webhook_token TEXT,
				status TEXT NOT NULL DEFAULT 'open',
				wake_count INTEGER NOT NULL DEFAULT 0,
				expires_at INTEGER,
				last_woken_at INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_agent_waits_bot_status ON agent_waits(bot_id, status);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_waits_token ON agent_waits(webhook_token) WHERE webhook_token IS NOT NULL;
			CREATE TABLE IF NOT EXISTS mcp_grants (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				allowed_actions TEXT NOT NULL,
				allowed_bot_ids TEXT NOT NULL,
				rate_limit_per_hour INTEGER NOT NULL DEFAULT 30,
				max_concurrent INTEGER NOT NULL DEFAULT 2,
				daily_budget_usd REAL,
				revoked_at INTEGER,
				created_at INTEGER NOT NULL,
				last_used_at INTEGER
			);
			CREATE UNIQUE INDEX IF NOT EXISTS local_mcp_grants_token_hash_idx ON mcp_grants(token_hash);
			CREATE TABLE IF NOT EXISTS mcp_idempotency (
				grant_id TEXT NOT NULL,
				tool_name TEXT NOT NULL,
				request_id TEXT NOT NULL,
				args_hash TEXT NOT NULL,
				status TEXT NOT NULL,
				result_json TEXT,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (grant_id, tool_name, request_id)
			);
			CREATE INDEX IF NOT EXISTS local_mcp_idempotency_status_idx ON mcp_idempotency(status, created_at);
			CREATE TABLE IF NOT EXISTS mcp_call_logs (
				id TEXT PRIMARY KEY,
				grant_id TEXT NOT NULL,
				bot_id TEXT,
				action TEXT NOT NULL,
				tool_name TEXT,
				ok INTEGER NOT NULL DEFAULT 1,
				cost_usd REAL,
				duration_ms INTEGER,
				error TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_mcp_call_logs_grant_idx ON mcp_call_logs(grant_id, created_at DESC);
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
		this.#ensureColumn("bots", "parent_bot_id", "TEXT");
		this.#ensureColumn("bots", "ephemeral", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("bots", "fallback_models_json", "TEXT");
		this.#ensureColumn("bots", "thinking_level", "TEXT");
		this.#ensureColumn("runs", "group_id", "TEXT");
		this.#ensureColumn("runs", "source", "TEXT");
		this.#ensureColumn("runs", "model", "TEXT");
		this.#ensureColumn("runs", "provider", "TEXT");
		this.#ensureColumn("runs", "input_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "output_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cache_read_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cache_write_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cost_usd", "REAL DEFAULT 0");
		this.#ensureColumn("runs", "turns", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "mcp_grant_id", "TEXT");
		this.#db.exec("CREATE INDEX IF NOT EXISTS idx_runs_mcp_grant_created ON runs(mcp_grant_id, created_at);");
		this.#ensureColumn("routines", "mode", "TEXT DEFAULT 'full'");
		this.#ensureColumn("routines", "model", "TEXT");
		this.#ensureColumn("routines", "precheck_command", "TEXT");
		this.#ensureColumn("routines", "precheck_argv_json", "TEXT");
		this.#ensureColumn("routines", "gate_model", "TEXT");
		this.#ensureColumn("routines", "suppress_noop", "INTEGER DEFAULT 0");
		this.#ensureColumn("routines", "misfire_policy", "TEXT DEFAULT 'skip'");
		this.#ensureColumn("routines", "consecutive_failures", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("routines", "track", "TEXT");
		this.#ensureColumn("routines", "owner_bot_id", "TEXT");
		this.#ensureColumn("routines", "target_group_id", "TEXT");
		this.#ensureColumn("queued_runs", "attachments_json", "TEXT");
		this.#ensureColumn("queued_runs", "suppress_noop", "INTEGER");
		this.#ensureColumn("queued_runs", "thread_id", "TEXT");
		this.#ensureColumn("queued_runs", "position", "INTEGER");
		this.#ensureColumn("approvals", "expires_at", "INTEGER");
		this.#ensureColumn("approvals", "group_id", "TEXT");
		this.#ensureColumn("approvals", "risk_reason", "TEXT");
		this.#ensureColumn("routine_proposals", "auto_applied", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("routine_proposals", "previous_routine_json", "TEXT");
		this.#ensureColumn("routine_proposals", "mode", "TEXT");
		this.#ensureColumn("routine_proposals", "suppress_noop", "INTEGER");
		this.#ensureColumn("routine_proposals", "precheck_command", "TEXT");
		this.#ensureColumn("routine_proposals", "precheck_argv_json", "TEXT");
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
		this.#ensureColumn("delegations", "handoff_mode", "TEXT");
		this.#ensureColumn("delegations", "from_bot_name", "TEXT");
		this.#ensureColumn("delegations", "to_bot_name", "TEXT");
		this.#ensureColumn("delegations", "swarm_batch_id", "TEXT");
		this.#ensureColumn("delegations", "supersedes_work_ref", "TEXT");
		this.#ensureColumn("messages", "attachments_json", "TEXT");
		this.#ensureColumn("messages", "client_message_id", "TEXT");
		this.#ensureColumn("messages", "thread_id", "TEXT");
		this.#ensureColumn("runs", "thread_id", "TEXT");
		this.#ensureColumn("tool_steps", "thread_id", "TEXT");
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS bot_threads (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				title TEXT NOT NULL,
				parent_thread_id TEXT,
				branch_message_id TEXT,
				session_file TEXT,
				handoff_pending INTEGER NOT NULL DEFAULT 0,
				handoff_packet TEXT,
				archived INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS local_bot_threads_bot_idx ON bot_threads(bot_id, archived, updated_at DESC);
			CREATE INDEX IF NOT EXISTS local_messages_thread_idx ON messages(bot_id, thread_id, created_at ASC);
		`);
		this.#ensureColumn("groups", "kind", "TEXT NOT NULL DEFAULT 'persistent'");
		this.#ensureColumn("groups", "origin_bot_id", "TEXT");
		this.#ensureColumn("groups", "origin_run_id", "TEXT");
		this.#ensureColumn("groups", "archived", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("groups", "owner_bot_id", "TEXT");
		this.#ensureColumn("group_messages", "view_card_json", "TEXT");
		this.#ensureColumn("group_messages", "attachments_json", "TEXT");
		this.#ensureColumn("group_messages", "client_message_id", "TEXT");
		this.#ensureColumn("group_messages", "session_id", "TEXT");
		this.#ensureColumn("group_messages", "round", "INTEGER");
		this.#ensureColumn("group_messages", "stance", "TEXT");
		this.#ensureColumn("group_messages", "companion_label", "TEXT");
		this.#ensureColumn("bot_group_sessions", "participant_labels", "TEXT NOT NULL DEFAULT '{}'");
		this.#ensureColumn("bot_group_sessions", "owner_bot_id", "TEXT");
		this.#ensureColumn("bot_group_sessions", "inter_bot_reply_count", "INTEGER NOT NULL DEFAULT 0");
		this.#db.exec(`
			CREATE INDEX IF NOT EXISTS local_tool_steps_run_idx ON tool_steps(run_id, started_at ASC);
			CREATE INDEX IF NOT EXISTS local_tool_steps_started_idx ON tool_steps(started_at DESC);
			CREATE INDEX IF NOT EXISTS local_runs_created_idx ON runs(created_at DESC);
			CREATE INDEX IF NOT EXISTS local_runs_state_created_idx ON runs(state, created_at DESC);
			CREATE INDEX IF NOT EXISTS local_audit_bot_created_idx ON audit(bot_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS local_audit_created_idx ON audit(created_at DESC);
			CREATE INDEX IF NOT EXISTS local_approvals_state_created_idx ON approvals(state, created_at DESC);
			CREATE INDEX IF NOT EXISTS local_approvals_run_idx ON approvals(run_id);
			CREATE INDEX IF NOT EXISTS local_delegations_work_ref_idx ON delegations(work_ref, created_at DESC);
			CREATE INDEX IF NOT EXISTS local_delegations_state_created_idx ON delegations(state, created_at DESC);
			CREATE INDEX IF NOT EXISTS local_delegations_created_idx ON delegations(created_at DESC);
		`);
		this.#db.exec(
			"CREATE INDEX IF NOT EXISTS local_group_messages_session_idx ON group_messages(session_id, created_at);",
		);
		this.#db.exec("CREATE INDEX IF NOT EXISTS local_group_messages_run_idx ON group_messages(group_id, run_id);");
		// Startup recovery: mark any stale running/paused roundtable sessions as interrupted so crashes never leave stuck banners.
		this.#db
			.prepare(
				"UPDATE bot_group_sessions SET status = 'interrupted', active_speaker_ids = '[]', ended_at = COALESCE(ended_at, ?) WHERE status IN ('running', 'paused')",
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
		this.#db.exec(`PRAGMA user_version = ${BOT_DB_SCHEMA_VERSION}`);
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

	clearBotSessionSettings(botId: string): void {
		if (this.#closed) return;
		this.#stmt("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'").run(`session_file:${escapeLikePattern(botId)}:%`);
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
				const defaultApprovalMode =
					parsed.defaultApprovalMode === "smart-auto" ||
					parsed.defaultApprovalMode === "executive-auto" ||
					parsed.defaultApprovalMode === "full-auto" ||
					parsed.defaultApprovalMode === "ask"
						? parsed.defaultApprovalMode
						: DEFAULT_GLOBAL_APPROVAL_POLICY;
				const promptSuggestionsEnabled =
					typeof parsed.promptSuggestionsEnabled === "boolean" ? parsed.promptSuggestionsEnabled : true;
				const dailySpendCapUsd =
					typeof parsed.dailySpendCapUsd === "number" &&
					Number.isFinite(parsed.dailySpendCapUsd) &&
					parsed.dailySpendCapUsd > 0
						? parsed.dailySpendCapUsd
						: null;
				const monthlySpendCapUsd =
					typeof parsed.monthlySpendCapUsd === "number" &&
					Number.isFinite(parsed.monthlySpendCapUsd) &&
					parsed.monthlySpendCapUsd > 0
						? parsed.monthlySpendCapUsd
						: null;
				const budgetAlertThresholds = normalizeBudgetAlertThresholds(parsed.budgetAlertThresholds);
				return {
					defaultApprovalMode,
					promptSuggestionsEnabled,
					...(dailySpendCapUsd !== null ? { dailySpendCapUsd } : {}),
					...(monthlySpendCapUsd !== null ? { monthlySpendCapUsd } : {}),
					...(budgetAlertThresholds ? { budgetAlertThresholds } : {}),
				};
			} catch {
				// Fall through to default settings.
			}
		}
		return { defaultApprovalMode: DEFAULT_GLOBAL_APPROVAL_POLICY, promptSuggestionsEnabled: true };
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
		const nextSuggestions =
			typeof patch.promptSuggestionsEnabled === "boolean"
				? patch.promptSuggestionsEnabled
				: (current.promptSuggestionsEnabled ?? true);
		let nextDailyCap: number | null = current.dailySpendCapUsd ?? null;
		if (patch.dailySpendCapUsd !== undefined) {
			if (patch.dailySpendCapUsd === null) {
				nextDailyCap = null;
			} else if (
				typeof patch.dailySpendCapUsd !== "number" ||
				!Number.isFinite(patch.dailySpendCapUsd) ||
				patch.dailySpendCapUsd < 0.01
			) {
				throw new Error("dailySpendCapUsd must be at least $0.01 (or null for unlimited).");
			} else {
				nextDailyCap = patch.dailySpendCapUsd;
			}
		}
		let nextMonthlyCap: number | null = current.monthlySpendCapUsd ?? null;
		if (patch.monthlySpendCapUsd !== undefined) {
			if (patch.monthlySpendCapUsd === null) {
				nextMonthlyCap = null;
			} else if (
				typeof patch.monthlySpendCapUsd !== "number" ||
				!Number.isFinite(patch.monthlySpendCapUsd) ||
				patch.monthlySpendCapUsd < 0.01
			) {
				throw new Error("monthlySpendCapUsd must be at least $0.01 (or null for unlimited).");
			} else {
				nextMonthlyCap = patch.monthlySpendCapUsd;
			}
		}
		const nextThresholds =
			patch.budgetAlertThresholds !== undefined
				? normalizeBudgetAlertThresholds(patch.budgetAlertThresholds)
				: current.budgetAlertThresholds;
		const next: BotWorkspaceSettings = {
			defaultApprovalMode: nextMode,
			promptSuggestionsEnabled: nextSuggestions,
			...(nextDailyCap !== null ? { dailySpendCapUsd: nextDailyCap } : {}),
			...(nextMonthlyCap !== null ? { monthlySpendCapUsd: nextMonthlyCap } : {}),
			...(nextThresholds ? { budgetAlertThresholds: nextThresholds } : {}),
		};
		this.setSetting("workspace_settings", JSON.stringify(next));
		return next;
	}

	getWorkspaceDailySpendUsd(now = Date.now()): number {
		if (this.#closed) return 0;
		const row = this.#stmt("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE created_at >= ?").get(
			startOfTodayMs(now),
		) as { total: number } | undefined;
		return Number(row?.total ?? 0);
	}

	getWorkspaceMonthlySpendUsd(now = Date.now()): number {
		if (this.#closed) return 0;
		const row = this.#stmt("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE created_at >= ?").get(
			startOfMonthMs(now),
		) as { total: number } | undefined;
		return Number(row?.total ?? 0);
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
						appToken?: string;
						appSecret?: string;
						signingSecret?: string;
						headers?: Record<string, string>;
						allowedChatIds?: Array<string | number> | string | number;
					};
					const secretKey = `executive_channel_secret:${rec.id}`;
					const rawStoredSecret = this.getSetting(secretKey);
					const unreadableStoredSecret =
						rawStoredSecret !== null && this.#secretEnvelope.hasUnreadableCiphertext(rawStoredSecret);
					const existingSecret = unreadableStoredSecret ? null : this.getChannelSecret(rec.id);
					const hasNewBotToken = typeof rec.botToken === "string" && rec.botToken.trim().length > 0;
					const hasNewAppToken = typeof rec.appToken === "string" && rec.appToken.trim().length > 0;
					const hasNewAppSecret = typeof rec.appSecret === "string" && rec.appSecret.trim().length > 0;
					const hasNewSigningSecret = typeof rec.signingSecret === "string" && rec.signingSecret.trim().length > 0;
					const hasNewHeaders = Boolean(rec.headers && typeof rec.headers === "object");
					let secretChanged = false;
					const nextSecret: StoredChannelSecret = { ...(existingSecret ?? {}) };
					if (hasNewBotToken) {
						nextSecret.botToken = rec.botToken!.trim();
						secretChanged = true;
					}
					if (hasNewAppToken) {
						nextSecret.appToken = rec.appToken!.trim();
						secretChanged = true;
					}
					if (hasNewAppSecret) {
						nextSecret.appSecret = rec.appSecret!.trim();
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
							rec.kind === "telegram"
								? hasNewBotToken
								: hasNewSigningSecret || hasNewBotToken || hasNewAppToken || hasNewAppSecret;
						if (hasReplacementSecret) {
							this.setChannelSecret(rec.id, nextSecret);
						}
					} else if (secretChanged) {
						this.setChannelSecret(rec.id, nextSecret);
					}
					let normalizedChatId: string | null = rec.chatId ?? null;
					if (rec.kind === "telegram") {
						const splitChatIds = (raw: unknown): string[] => {
							const out: string[] = [];
							const pushParts = (val: string) => {
								for (const part of val.split(/[,\n]+/)) {
									const trimmed = part.trim();
									if (trimmed) out.push(trimmed);
								}
							};
							if (Array.isArray(raw)) {
								for (const item of raw) {
									if (typeof item === "string") pushParts(item);
									else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
								}
							} else if (typeof raw === "string") {
								pushParts(raw);
							} else if (typeof raw === "number" && Number.isFinite(raw)) {
								out.push(String(raw));
							}
							return [...new Set(out)];
						};
						if (rec.allowedChatIds !== undefined) {
							normalizedChatId = splitChatIds(rec.allowedChatIds).join(",") || null;
						} else if (rec.chatId !== undefined) {
							normalizedChatId = rec.chatId === null ? null : splitChatIds(rec.chatId).join(",") || null;
						}
					}
					const mode: MessagingChannelMode | undefined =
						rec.mode === "webhook" || rec.mode === "socket" || rec.mode === "gateway" || rec.mode === "ws"
							? rec.mode
							: undefined;
					const normalizeStringList = (raw: unknown): string[] | undefined => {
						if (!Array.isArray(raw)) return undefined;
						const list = [
							...new Set(
								raw
									.filter((x): x is string => typeof x === "string")
									.map(x => x.trim())
									.filter(Boolean),
							),
						];
						return list.length > 0 ? list : undefined;
					};
					const botIds = normalizeStringList(rec.botIds);
					const groupIds = normalizeStringList(rec.groupIds);
					const allowedChannelIds = normalizeStringList(rec.allowedChannelIds);
					const allowedUserIds = normalizeStringList(rec.allowedUserIds);
					const eventTypes =
						Array.isArray(rec.eventTypes) && rec.eventTypes.length > 0 ? [...rec.eventTypes] : undefined;
					const clean: MessagingChannelConfig = {
						id: rec.id,
						kind: rec.kind,
						name: rec.name,
						enabled: Boolean(rec.enabled),
						...(mode ? { mode } : {}),
						botTokenConfigured: Boolean(
							nextSecret.botToken ||
								nextSecret.signingSecret ||
								rec.botTokenConfigured ||
								unreadableStoredSecret,
						),
						...(nextSecret.appToken || rec.appTokenConfigured ? { appTokenConfigured: true } : {}),
						...(typeof rec.appId === "string" && rec.appId.trim() ? { appId: rec.appId.trim() } : {}),
						...(nextSecret.appSecret || rec.appSecretConfigured ? { appSecretConfigured: true } : {}),
						...(rec.domain === "feishu" || rec.domain === "lark" ? { domain: rec.domain } : {}),
						chatId: normalizedChatId,
						webhookUrl: rec.webhookUrl ?? null,
						...(rec.deliverTiers ? { deliverTiers: [...rec.deliverTiers] } : {}),
						...(botIds ? { botIds } : {}),
						...(groupIds ? { groupIds } : {}),
						...(eventTypes ? { eventTypes } : {}),
						...(rec.minTier ? { minTier: rec.minTier } : {}),
						...(allowedChannelIds ? { allowedChannelIds } : {}),
						...(allowedUserIds ? { allowedUserIds } : {}),
						...(typeof rec.intents === "number" && Number.isFinite(rec.intents) && rec.intents >= 0
							? { intents: Math.floor(rec.intents) }
							: {}),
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

		let nextTimezone = current.quietHours.timezone;
		if (patch.quietHours?.timezone !== undefined) {
			const trimmedTz = typeof patch.quietHours.timezone === "string" ? patch.quietHours.timezone.trim() : "";
			if (trimmedTz) {
				if (!isValidTimeZone(trimmedTz)) {
					throw new Error(`Invalid IANA timezone: "${trimmedTz}".`);
				}
				nextTimezone = trimmedTz;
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
						timezone: nextTimezone,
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

	getExternalVaultProviderConfig(id: BotExternalVaultProviderId): StoredExternalVaultProviderConfig | null {
		if (this.#closed) return null;
		const key = `external_vault_provider:${id}`;
		const raw = this.getSetting(key);
		if (!raw) return null;
		const decrypted = this.#secretEnvelope.decrypt(raw);
		if (!decrypted) return null;
		try {
			const parsed = JSON.parse(decrypted) as StoredExternalVaultProviderConfig;
			if (!parsed || typeof parsed !== "object") return null;
			return {
				enabled: parsed.enabled === true,
				binaryPath:
					typeof parsed.binaryPath === "string" && parsed.binaryPath.trim() ? parsed.binaryPath.trim() : null,
				vault: typeof parsed.vault === "string" && parsed.vault.trim() ? parsed.vault.trim() : null,
				sessionToken:
					typeof parsed.sessionToken === "string" && parsed.sessionToken.trim()
						? parsed.sessionToken.trim()
						: null,
				serviceAccountToken:
					typeof parsed.serviceAccountToken === "string" && parsed.serviceAccountToken.trim()
						? parsed.serviceAccountToken.trim()
						: null,
				...(typeof parsed.timeoutMs === "number" && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0
					? { timeoutMs: Math.max(1_000, Math.min(30_000, Math.floor(parsed.timeoutMs))) }
					: {}),
			};
		} catch {
			return null;
		}
	}

	setExternalVaultProviderConfig(
		id: BotExternalVaultProviderId,
		config: BotExternalVaultProviderConfig,
	): StoredExternalVaultProviderConfig {
		const existing = this.getExternalVaultProviderConfig(id);
		const nextSessionToken =
			config.sessionToken === undefined
				? (existing?.sessionToken ?? null)
				: typeof config.sessionToken === "string" && config.sessionToken.trim()
					? config.sessionToken.trim()
					: null;
		const nextServiceToken =
			config.serviceAccountToken === undefined
				? (existing?.serviceAccountToken ?? null)
				: typeof config.serviceAccountToken === "string" && config.serviceAccountToken.trim()
					? config.serviceAccountToken.trim()
					: null;
		const stored: StoredExternalVaultProviderConfig = {
			enabled: config.enabled === true,
			binaryPath:
				config.binaryPath === undefined
					? (existing?.binaryPath ?? null)
					: typeof config.binaryPath === "string" && config.binaryPath.trim()
						? config.binaryPath.trim()
						: null,
			vault:
				config.vault === undefined
					? (existing?.vault ?? null)
					: typeof config.vault === "string" && config.vault.trim()
						? config.vault.trim()
						: null,
			sessionToken: nextSessionToken,
			serviceAccountToken: nextServiceToken,
			...(typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
				? { timeoutMs: Math.max(1_000, Math.min(30_000, Math.floor(config.timeoutMs))) }
				: existing?.timeoutMs
					? { timeoutMs: existing.timeoutMs }
					: {}),
		};
		if (!this.#closed) {
			this.setSetting(`external_vault_provider:${id}`, this.#secretEnvelope.encrypt(JSON.stringify(stored)));
		}
		return stored;
	}

	getDbFilePath(): string {
		return this.#dbPath;
	}

	runWalCheckpointAndOptimize(): { busy: number; log: number; checkpointed: number } {
		if (this.#closed) return { busy: 0, log: 0, checkpointed: 0 };
		try {
			const row = this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
				| { busy?: number; log?: number; checkpointed?: number }
				| undefined;
			this.#db.exec("PRAGMA optimize;");
			return {
				busy: Number(row?.busy ?? 0),
				log: Number(row?.log ?? 0),
				checkpointed: Number(row?.checkpointed ?? 0),
			};
		} catch {
			return { busy: 0, log: 0, checkpointed: 0 };
		}
	}

	getSqlitePragmaSettings(): { journalSizeLimit: number; walAutocheckpoint: number } {
		if (this.#closed) return { journalSizeLimit: -1, walAutocheckpoint: 0 };
		try {
			const jslRow = this.#db.prepare("PRAGMA journal_size_limit").get() as Record<string, unknown> | undefined;
			const walRow = this.#db.prepare("PRAGMA wal_autocheckpoint").get() as Record<string, unknown> | undefined;
			return {
				journalSizeLimit: Number(jslRow ? Object.values(jslRow)[0] : -1),
				walAutocheckpoint: Number(walRow ? Object.values(walRow)[0] : 0),
			};
		} catch {
			return { journalSizeLimit: -1, walAutocheckpoint: 0 };
		}
	}

	runQuickIntegrityCheck(): { ok: boolean; messages: string[] } {
		if (this.#closed) return { ok: false, messages: ["Database is closed."] };
		try {
			const rows = this.#db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: string }>;
			const messages = rows.map(r => String(r.quick_check ?? "")).filter(Boolean);
			const ok = messages.length === 1 && messages[0]!.toLowerCase() === "ok";
			return { ok, messages };
		} catch (err) {
			return { ok: false, messages: [err instanceof Error ? err.message : String(err)] };
		}
	}

	listActiveSessionFiles(): Set<string> {
		const active = new Set<string>();
		if (this.#closed) return active;
		const settingRows = this.#stmt("SELECT value FROM settings WHERE key LIKE 'session_file:%'").all() as Array<{
			value: string;
		}>;
		for (const row of settingRows) {
			const trimmed = row.value?.trim();
			if (trimmed) active.add(path.resolve(trimmed));
		}
		const threadRows = this.#stmt(
			"SELECT session_file FROM bot_threads WHERE session_file IS NOT NULL AND session_file != ''",
		).all() as Array<{ session_file: string }>;
		for (const row of threadRows) {
			const trimmed = row.session_file?.trim();
			if (trimmed) active.add(path.resolve(trimmed));
		}
		return active;
	}

	listReferencedAttachmentPaths(): Set<string> {
		const refs = new Set<string>();
		if (this.#closed) return refs;
		const collect = (rawJson: string | null | undefined) => {
			const parsed = parseAttachmentsJson(rawJson);
			if (!parsed) return;
			for (const att of parsed) {
				if (typeof att.path === "string" && att.path.trim()) {
					refs.add(path.resolve(att.path.trim()));
				}
			}
		};
		for (const sql of [
			"SELECT attachments_json FROM messages WHERE attachments_json IS NOT NULL AND attachments_json != ''",
			"SELECT attachments_json FROM group_messages WHERE attachments_json IS NOT NULL AND attachments_json != ''",
			"SELECT attachments_json FROM queued_runs WHERE attachments_json IS NOT NULL AND attachments_json != ''",
		]) {
			const rows = this.#stmt(sql).all() as Array<{ attachments_json: string | null }>;
			for (const row of rows) collect(row.attachments_json);
		}
		return refs;
	}

	listThreadAttachmentPaths(threadId: string): string[] {
		if (this.#closed || !threadId.trim()) return [];
		const paths: string[] = [];
		const rows = this.#stmt(
			"SELECT attachments_json FROM messages WHERE thread_id = ? AND attachments_json IS NOT NULL AND attachments_json != ''",
		).all(threadId.trim()) as Array<{ attachments_json: string | null }>;
		for (const row of rows) {
			const parsed = parseAttachmentsJson(row.attachments_json);
			if (!parsed) continue;
			for (const att of parsed) {
				if (typeof att.path === "string" && att.path.trim()) paths.push(att.path.trim());
			}
		}
		return paths;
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
		const rawTz = settings.quietHours.timezone?.trim() ?? "";
		const sysTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		const tz = rawTz && isValidTimeZone(rawTz) ? rawTz : isValidTimeZone(sysTz) ? sysTz : "UTC";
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

	ensureChiefBot(defaultWorkRoot: string, lang?: string): BotProfile {
		const existing = this.listBots();
		const main = existing.find(bot => bot.isMain);
		if (main) {
			const patch: UpdateBotInput = {};
			if (lang && isDefaultChiefInstructions(main.instructions)) {
				const targetInstructions = defaultChiefInstructions(lang);
				if (main.instructions.trim() !== targetInstructions.trim()) {
					patch.instructions = targetInstructions;
				}
			} else if (isLegacyDefaultChiefInstructions(main.instructions)) {
				patch.instructions = defaultChiefInstructions(detectChiefInstructionLang(main.instructions));
			}
			if (!main.autonomyTrack) {
				patch.autonomyTrack = "executive";
			}
			if (lang) {
				this.#syncUntouchedChiefWelcome(main.id, lang);
			}
			if (Object.keys(patch).length > 0) {
				return this.updateBot(main.id, patch) ?? main;
			}
			return main;
		}
		if (existing.length > 0) return existing[0]!;
		const effectiveLang = lang ?? "en";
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
			instructions: defaultChiefInstructions(effectiveLang),
			workDir: path.join(defaultWorkRoot, "chief"),
		});
		this.updateBotStatus(chief.id, "ready");
		this.addMessage(chief.id, "assistant", defaultChiefWelcomeMessage(effectiveLang, "local"), null, {
			source: "chat",
		});
		return this.getBot(chief.id)!;
	}

	/**
	 * Align Chief's untouched default instructions and untouched initial welcome message
	 * when the user switches the GUI language, without altering customized prompts or conversations.
	 */
	syncChiefLanguage(lang: string): { bot?: BotProfile; message?: BotMessage } {
		const main = this.listBots().find(bot => bot.isMain);
		if (!main) return {};
		let updatedBot: BotProfile | undefined;
		if (isDefaultChiefInstructions(main.instructions)) {
			const targetInstructions = defaultChiefInstructions(lang);
			if (main.instructions.trim() !== targetInstructions.trim()) {
				updatedBot = this.updateBot(main.id, { instructions: targetInstructions }) ?? undefined;
			}
		}
		const updatedMessage = this.#syncUntouchedChiefWelcome(main.id, lang) ?? undefined;
		return {
			...(updatedBot ? { bot: updatedBot } : {}),
			...(updatedMessage ? { message: updatedMessage } : {}),
		};
	}

	#syncUntouchedChiefWelcome(botId: string, lang: string): BotMessage | null {
		const rows = this.#stmt(
			"SELECT * FROM messages WHERE bot_id = ? AND thread_id IS NULL ORDER BY rowid ASC LIMIT 3",
		).all(botId) as unknown as MessageRow[];
		if (rows.length !== 1) return null;
		const row = rows[0]!;
		if (row.role !== "assistant" || row.run_id !== null || !isDefaultChiefWelcomeMessage(row.content)) {
			return null;
		}
		const targetContent = defaultChiefWelcomeMessage(lang, "local");
		if (row.content.trim() === targetContent.trim()) return null;
		this.#stmt("UPDATE messages SET content = ? WHERE id = ?").run(targetContent, row.id);
		return messageFromRow({ ...row, content: targetContent });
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
		const parentBotId =
			typeof input.parentBotId === "string" && input.parentBotId.trim() ? input.parentBotId.trim() : null;
		const ephemeral = input.ephemeral === true;
		const model = input.model?.trim() ?? "";
		const fallbackModels = normalizeFallbackModels(input.fallbackModels, model);
		const bot: BotProfile = {
			id: randomUUID(),
			name,
			avatar: input.avatar?.trim() || initials(name),
			role: input.role?.trim().slice(0, 48) || undefined,
			isMain: input.isMain === true,
			avatarShape: input.avatarShape?.trim() || undefined,
			avatarColor: input.avatarColor?.trim() || undefined,
			instructions: input.instructions?.trim() ?? "",
			model,
			...(fallbackModels.length > 0 ? { fallbackModels } : {}),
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
			...(parentBotId ? { parentBotId } : {}),
			...(ephemeral ? { ephemeral: true } : {}),
			...(typeof input.thinkingLevel === "string" && input.thinkingLevel.trim()
				? { thinkingLevel: input.thinkingLevel.trim() }
				: {}),
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO bots(
					id, name, avatar, role, is_main, avatar_shape, avatar_color,
					instructions, model, fallback_models_json, engine, status, section, pinned, approval_mode, work_dir,
					act_mode, computer_enabled, computer_takeover, cross_instance, approval_timeout_sec,
					daily_budget_usd, max_run_cost_usd, trust_zone, quiet_hours_json, autonomy_track,
					parent_bot_id, ephemeral, thinking_level,
					created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				fallbackModels.length > 0 ? JSON.stringify(fallbackModels) : null,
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
				parentBotId,
				ephemeral ? 1 : 0,
				bot.thinkingLevel ?? null,
				bot.createdAt,
				bot.updatedAt,
			);
		return bot;
	}

	updateBot(
		id: string,
		patch: UpdateBotInput & { parentBotId?: string | null; ephemeral?: boolean },
	): BotProfile | null {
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
		const nextParentBotId =
			patch.parentBotId !== undefined
				? typeof patch.parentBotId === "string" && patch.parentBotId.trim()
					? patch.parentBotId.trim()
					: null
				: (current.parentBotId ?? null);
		const nextEphemeral = patch.ephemeral !== undefined ? Boolean(patch.ephemeral) : Boolean(current.ephemeral);
		const nextThinkingLevel =
			patch.thinkingLevel !== undefined
				? typeof patch.thinkingLevel === "string" && patch.thinkingLevel.trim()
					? patch.thinkingLevel.trim()
					: null
				: (current.thinkingLevel ?? null);
		const nextModel = patch.model !== undefined ? patch.model.trim() : current.model;
		const nextFallbackModels = normalizeFallbackModels(
			patch.fallbackModels !== undefined ? patch.fallbackModels : current.fallbackModels,
			nextModel,
		);
		const next: BotProfile = {
			...current,
			...patch,
			name: nextName,
			role: patch.role !== undefined ? patch.role.trim().slice(0, 48) || undefined : current.role,
			avatar: patch.avatar !== undefined ? patch.avatar.trim() || initials(nextName) : current.avatar,
			instructions: patch.instructions !== undefined ? patch.instructions.trim() : current.instructions,
			model: nextModel,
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
		if (nextParentBotId) {
			next.parentBotId = nextParentBotId;
		} else {
			delete next.parentBotId;
		}
		if (nextEphemeral) {
			next.ephemeral = true;
		} else {
			delete next.ephemeral;
		}
		if (nextThinkingLevel) {
			next.thinkingLevel = nextThinkingLevel;
		} else {
			delete next.thinkingLevel;
		}
		if (nextFallbackModels.length > 0) {
			next.fallbackModels = nextFallbackModels;
		} else {
			delete next.fallbackModels;
		}
		this.#db
			.prepare(
				`UPDATE bots SET
					name = ?, avatar = ?, role = ?, avatar_shape = ?, avatar_color = ?,
					instructions = ?, model = ?, fallback_models_json = ?, section = ?, pinned = ?, approval_mode = ?, work_dir = ?,
					act_mode = ?, computer_enabled = ?, computer_takeover = ?, cross_instance = ?, approval_timeout_sec = ?,
					daily_budget_usd = ?, max_run_cost_usd = ?, trust_zone = ?, quiet_hours_json = ?, autonomy_track = ?,
					parent_bot_id = ?, ephemeral = ?, thinking_level = ?,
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
				nextFallbackModels.length > 0 ? JSON.stringify(nextFallbackModels) : null,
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
				nextParentBotId,
				nextEphemeral ? 1 : 0,
				nextThinkingLevel,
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
			const now = Date.now();
			const targetRow = this.#stmt("SELECT name, parent_bot_id FROM bots WHERE id = ?").get(id) as
				| { name?: string | null; parent_bot_id?: string | null }
				| undefined;
			const parentBotId =
				targetRow?.parent_bot_id && targetRow.parent_bot_id !== id ? targetRow.parent_bot_id : null;
			this.#stmt("UPDATE bots SET parent_bot_id = ?, updated_at = ? WHERE parent_bot_id = ?").run(
				parentBotId,
				now,
				id,
			);
			if (targetRow?.name) {
				this.#stmt(
					"UPDATE delegations SET to_bot_name = ? WHERE to_bot_id = ? AND (to_bot_name IS NULL OR to_bot_name = '') AND state IN ('done', 'failed', 'cancelled')",
				).run(targetRow.name, id);
			}
			this.#stmt("DELETE FROM messages WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_threads WHERE bot_id = ?").run(id);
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
			this.#stmt(
				"DELETE FROM delegations WHERE from_bot_id = ? OR (to_bot_id = ? AND state NOT IN ('done', 'failed', 'cancelled'))",
			).run(id, id);
			this.#memory.deleteScope("bot", id);
			this.#stmt("DELETE FROM bot_open_loops WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_inner_thoughts WHERE bot_id = ?").run(id);
			this.#stmt(
				"DELETE FROM bot_feedback_events WHERE briefing_id IN (SELECT id FROM bot_briefings WHERE bot_id = ?)",
			).run(id);
			this.#stmt("DELETE FROM bot_briefings WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_deferred_approvals WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_human_requests WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM bot_evolution_ledger WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM agent_waits WHERE bot_id = ?").run(id);
			this.#stmt("DELETE FROM settings WHERE key = ?").run(`computer:${id}`);
			this.#stmt("DELETE FROM settings WHERE key = ?").run(`bot_thinking_level:${id}`);
			this.clearBotSessionSettings(id);
			this.#stmt("DELETE FROM read_cursors WHERE target_key = ?").run(`bot:${id}`);
			this.#stmt("DELETE FROM bots WHERE id = ?").run(id);
			for (const group of this.listGroups()) {
				if (!group.memberIds.includes(id) && group.adminBotId !== id && group.ownerBotId !== id) continue;
				const memberIds = group.memberIds.filter(memberId => memberId !== id);
				const adminBotId =
					group.adminBotId === id ? (group.mode === "admin" ? (memberIds[0] ?? null) : null) : group.adminBotId;
				const ownerBotId =
					group.ownerBotId === id ? (group.mode === "admin" ? adminBotId : null) : (group.ownerBotId ?? null);
				this.updateGroup(group.id, { memberIds, adminBotId, ownerBotId });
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
				| "threadId"
				| "source"
				| "routineName"
				| "senderBotId"
				| "workRef"
				| "viewCard"
				| "attachments"
				| "clientMessageId"
			>
		>,
	): BotMessage {
		const attachments = meta?.attachments && meta.attachments.length > 0 ? meta.attachments : undefined;
		const clientMessageId = meta?.clientMessageId?.trim() || null;
		const threadId = meta?.threadId?.trim() || null;
		const message: BotMessage = {
			id: randomUUID(),
			botId,
			...(threadId ? { threadId } : {}),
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
				id, bot_id, thread_id, run_id, role, content, source, routine_name, sender_bot_id, work_ref, view_card_json, attachments_json, client_message_id, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			message.id,
			message.botId,
			threadId,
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
		if (threadId) {
			this.#stmt("UPDATE bot_threads SET updated_at = ? WHERE id = ?").run(message.createdAt, threadId);
		} else if (role === "user") {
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

	getUserMessageByRunId(runId: string): BotMessage | null {
		const row = this.#stmt(
			"SELECT * FROM messages WHERE run_id = ? AND role = 'user' ORDER BY rowid ASC LIMIT 1",
		).get(runId) as unknown as MessageRow | undefined;
		return row ? messageFromRow(row) : null;
	}

	updateMessageContentByRunId(runId: string, content: string): BotMessage | null {
		const row = this.#stmt(
			"SELECT * FROM messages WHERE run_id = ? AND role = 'user' ORDER BY rowid ASC LIMIT 1",
		).get(runId) as unknown as MessageRow | undefined;
		if (!row) return null;
		this.#stmt("UPDATE messages SET content = ? WHERE id = ?").run(content, row.id);
		return messageFromRow({ ...row, content });
	}

	reparentUserMessageRunId(oldRunId: string, newRunId: string, newContent?: string): BotMessage | null {
		return this.#tx(() => {
			const row = this.#stmt(
				"SELECT * FROM messages WHERE run_id = ? AND role = 'user' ORDER BY rowid ASC LIMIT 1",
			).get(oldRunId) as unknown as MessageRow | undefined;
			if (!row) return null;
			const nextContent = newContent !== undefined ? newContent : row.content;
			if (newContent !== undefined) {
				this.#stmt("UPDATE messages SET run_id = ?, content = ? WHERE id = ?").run(newRunId, nextContent, row.id);
			} else {
				this.#stmt("UPDATE messages SET run_id = ? WHERE id = ?").run(newRunId, row.id);
			}
			return messageFromRow({ ...row, run_id: newRunId, content: nextContent });
		});
	}

	deleteUserMessageByRunId(runId: string): Array<{ id: string; botId: string; threadId: string | null }> {
		return this.#tx(() => {
			const rows = this.#stmt(
				"SELECT id, bot_id, thread_id FROM messages WHERE run_id = ? AND role = 'user' ORDER BY rowid ASC",
			).all(runId) as unknown as Array<{ id: string; bot_id: string; thread_id: string | null }>;
			if (rows.length === 0) return [];
			this.#stmt("DELETE FROM messages WHERE run_id = ? AND role = 'user'").run(runId);
			return rows.map(row => ({
				id: row.id,
				botId: row.bot_id,
				threadId: row.thread_id ?? null,
			}));
		});
	}

	hasAssistantMessageForRun(runId: string): boolean {
		const row = this.#stmt("SELECT 1 AS hit FROM messages WHERE run_id = ? AND role = 'assistant' LIMIT 1").get(
			runId,
		) as { hit: number } | undefined;
		return row !== undefined;
	}

	listMessages(botId: string, limit = 200, beforeCreatedAt?: number, threadId?: string | null): BotMessage[] {
		const safeLimit = clampStoreLimit(limit, 200, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
		const normalizedThreadId = threadId?.trim() || null;
		const rows = (normalizedThreadId
			? hasBefore
				? this.#stmt(
						`SELECT * FROM (
									SELECT m.*,
										COALESCE(r.created_at, m.created_at) AS _ord_ts,
										COALESCE(r.rowid, m.rowid) AS _ord_r,
										CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
										m.rowid AS _ord_m
									FROM messages m
									LEFT JOIN runs r ON r.id = m.run_id
									WHERE m.bot_id = ? AND m.thread_id = ? AND COALESCE(r.created_at, m.created_at) < ?
									ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
									LIMIT ?
								)
								ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC`,
					).all(botId, normalizedThreadId, beforeCreatedAt, safeLimit)
				: this.#stmt(
						`SELECT * FROM (
									SELECT m.*,
										COALESCE(r.created_at, m.created_at) AS _ord_ts,
										COALESCE(r.rowid, m.rowid) AS _ord_r,
										CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
										m.rowid AS _ord_m
									FROM messages m
									LEFT JOIN runs r ON r.id = m.run_id
									WHERE m.bot_id = ? AND m.thread_id = ?
									ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
									LIMIT ?
								)
								ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC`,
					).all(botId, normalizedThreadId, safeLimit)
			: hasBefore
				? this.#stmt(
						`SELECT * FROM (
									SELECT m.*,
										COALESCE(r.created_at, m.created_at) AS _ord_ts,
										COALESCE(r.rowid, m.rowid) AS _ord_r,
										CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
										m.rowid AS _ord_m
									FROM messages m
									LEFT JOIN runs r ON r.id = m.run_id
									WHERE m.bot_id = ? AND m.thread_id IS NULL AND COALESCE(r.created_at, m.created_at) < ?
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
									WHERE m.bot_id = ? AND m.thread_id IS NULL
									ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
									LIMIT ?
								)
								ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC`,
					).all(botId, safeLimit)) as unknown as MessageRow[];
		return rows.map(messageFromRow);
	}

	listThreads(botId?: string, includeArchived = false): BotThread[] {
		const rows = (botId
			? includeArchived
				? this.#stmt("SELECT * FROM bot_threads WHERE bot_id = ? ORDER BY updated_at DESC").all(botId)
				: this.#stmt("SELECT * FROM bot_threads WHERE bot_id = ? AND archived = 0 ORDER BY updated_at DESC").all(
						botId,
					)
			: includeArchived
				? this.#stmt("SELECT * FROM bot_threads ORDER BY updated_at DESC").all()
				: this.#stmt(
						"SELECT * FROM bot_threads WHERE archived = 0 ORDER BY updated_at DESC",
					).all()) as unknown as ThreadRow[];
		return rows.map(threadFromRow);
	}

	getThread(threadId: string): BotThread | null {
		const row = this.#stmt("SELECT * FROM bot_threads WHERE id = ?").get(threadId) as unknown as
			| ThreadRow
			| undefined;
		return row ? threadFromRow(row) : null;
	}

	getThreadHandoffState(
		threadId: string,
	): { pending: boolean; sessionFile: string | null; handoffPacket: string | null } | null {
		const row = this.#stmt("SELECT handoff_pending, session_file, handoff_packet FROM bot_threads WHERE id = ?").get(
			threadId,
		) as { handoff_pending: number; session_file: string | null; handoff_packet: string | null } | undefined;
		if (!row) return null;
		return {
			pending: row.handoff_pending === 1,
			sessionFile: row.session_file ?? null,
			handoffPacket: row.handoff_packet ?? null,
		};
	}

	markThreadHandoffConsumed(threadId: string, sessionFile?: string | null): void {
		const now = Date.now();
		if (sessionFile !== undefined) {
			this.#stmt("UPDATE bot_threads SET handoff_pending = 0, session_file = ?, updated_at = ? WHERE id = ?").run(
				sessionFile,
				now,
				threadId,
			);
		} else {
			this.#stmt("UPDATE bot_threads SET handoff_pending = 0, updated_at = ? WHERE id = ?").run(now, threadId);
		}
	}

	createBranchThread(
		botId: string,
		branchMessageId: string,
		title?: string,
	): { thread: BotThread; messages: BotMessage[] } {
		const bot = this.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		return this.#tx(() => {
			const anchorRow = this.#stmt("SELECT * FROM messages WHERE id = ? AND bot_id = ?").get(
				branchMessageId,
				botId,
			) as unknown as MessageRow | undefined;
			if (!anchorRow) throw new Error("Branch source message not found.");
			const parentThreadId = anchorRow.thread_id ?? null;
			const allSourceMsgs = this.listMessages(botId, 2000, undefined, parentThreadId);
			const anchorIdx = allSourceMsgs.findIndex(m => m.id === branchMessageId);
			if (anchorIdx < 0) throw new Error("Branch source message not found in thread.");
			const prefix = allSourceMsgs.slice(0, anchorIdx + 1);
			const now = Date.now();
			const resolvedTitle = title?.trim() || sanitizeBranchTitle(anchorRow.content, "Branch");
			const handoffPacket = buildBranchHandoffPacket(prefix, {
				botName: bot.name,
				branchTitle: resolvedTitle,
			});
			const thread: BotThread = {
				id: randomUUID(),
				botId,
				title: resolvedTitle,
				parentThreadId,
				branchMessageId,
				archived: false,
				createdAt: now,
				updatedAt: now,
			};
			this.#stmt(
				`INSERT INTO bot_threads(
					id, bot_id, title, parent_thread_id, branch_message_id, session_file, handoff_pending, handoff_packet, archived, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, 0, ?, ?)`,
			).run(
				thread.id,
				thread.botId,
				thread.title,
				thread.parentThreadId,
				thread.branchMessageId,
				handoffPacket,
				thread.createdAt,
				thread.updatedAt,
			);
			const insertMsg = this.#stmt(
				`INSERT INTO messages(
					id, bot_id, thread_id, run_id, role, content, source, routine_name, sender_bot_id, work_ref, view_card_json, attachments_json, client_message_id, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const clonedMessages: BotMessage[] = [];
			for (const src of prefix) {
				const cloned: BotMessage = {
					...src,
					id: randomUUID(),
					threadId: thread.id,
					runId: null,
					clientMessageId: null,
				};
				insertMsg.run(
					cloned.id,
					cloned.botId,
					thread.id,
					null,
					cloned.role,
					cloned.content,
					cloned.source ?? null,
					cloned.routineName ?? null,
					cloned.senderBotId ?? null,
					cloned.workRef ?? null,
					cloned.viewCard ? JSON.stringify(cloned.viewCard) : null,
					cloned.attachments ? JSON.stringify(cloned.attachments) : null,
					null,
					cloned.createdAt,
				);
				clonedMessages.push(cloned);
			}
			return { thread, messages: clonedMessages };
		});
	}

	updateThread(
		threadId: string,
		patch: { title?: string; archived?: boolean; sessionFile?: string | null },
	): BotThread | null {
		const existing = this.#stmt("SELECT * FROM bot_threads WHERE id = ?").get(threadId) as unknown as
			| ThreadRow
			| undefined;
		if (!existing) return null;
		const nextTitle = patch.title !== undefined ? patch.title.trim() || existing.title : existing.title;
		const nextArchived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : existing.archived;
		const nextSessionFile = patch.sessionFile !== undefined ? patch.sessionFile : existing.session_file;
		const updatedAt = Date.now();
		this.#stmt("UPDATE bot_threads SET title = ?, archived = ?, session_file = ?, updated_at = ? WHERE id = ?").run(
			nextTitle,
			nextArchived,
			nextSessionFile,
			updatedAt,
			threadId,
		);
		return threadFromRow({
			...existing,
			title: nextTitle,
			archived: nextArchived,
			session_file: nextSessionFile,
			updated_at: updatedAt,
		});
	}

	deleteRunsForThread(botId: string, threadId: string): void {
		this.#tx(() => {
			this.#stmt(
				"DELETE FROM tool_steps WHERE thread_id = ? OR run_id IN (SELECT id FROM runs WHERE bot_id = ? AND thread_id = ?)",
			).run(threadId, botId, threadId);
			this.#stmt(
				"DELETE FROM approvals WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ? AND thread_id = ?)",
			).run(botId, threadId);
			this.#stmt("DELETE FROM queued_runs WHERE bot_id = ? AND thread_id = ?").run(botId, threadId);
			this.#stmt("DELETE FROM runs WHERE bot_id = ? AND thread_id = ?").run(botId, threadId);
		});
	}

	deleteAllThreadsForBot(botId: string): string[] {
		return this.#tx(() => {
			const rows = this.#stmt("SELECT id FROM bot_threads WHERE bot_id = ?").all(botId) as unknown as Array<{
				id: string;
			}>;
			const ids = rows.map(row => row.id);
			this.#stmt("DELETE FROM messages WHERE bot_id = ? AND thread_id IS NOT NULL").run(botId);
			this.#stmt("DELETE FROM tool_steps WHERE bot_id = ? AND thread_id IS NOT NULL").run(botId);
			this.#stmt("DELETE FROM queued_runs WHERE bot_id = ? AND thread_id IS NOT NULL").run(botId);
			this.#stmt("DELETE FROM bot_threads WHERE bot_id = ?").run(botId);
			return ids;
		});
	}

	deleteThread(threadId: string): boolean {
		const existing = this.getThread(threadId);
		if (!existing) return false;
		this.#tx(() => {
			this.#stmt("DELETE FROM messages WHERE thread_id = ?").run(threadId);
			this.#stmt("DELETE FROM tool_steps WHERE thread_id = ?").run(threadId);
			this.#stmt("DELETE FROM bot_threads WHERE id = ?").run(threadId);
		});
		return true;
	}

	clearMessages(botId: string, threadId?: string | null): void {
		if (threadId?.trim()) {
			this.#db.prepare("DELETE FROM messages WHERE bot_id = ? AND thread_id = ?").run(botId, threadId.trim());
			return;
		}
		this.#db.prepare("DELETE FROM messages WHERE bot_id = ? AND thread_id IS NULL").run(botId);
		this.markTargetRead(`bot:${botId}`, Date.now());
	}

	deleteMessage(
		botId: string,
		messageId: string,
		threadId?: string | null,
	): { deleted: boolean; runId: string | null; threadId: string | null; attachmentPaths: string[] } {
		const cleanId = messageId.trim();
		if (!cleanId) return { deleted: false, runId: null, threadId: null, attachmentPaths: [] };
		const existing = this.#stmt(
			"SELECT id, bot_id, thread_id, run_id, attachments_json FROM messages WHERE id = ? AND bot_id = ?",
		).get(cleanId, botId) as
			| {
					id: string;
					bot_id: string;
					thread_id: string | null;
					run_id: string | null;
					attachments_json: string | null;
			  }
			| undefined;
		if (!existing) return { deleted: false, runId: null, threadId: null, attachmentPaths: [] };
		if (threadId !== undefined) {
			const normalizedExpected = threadId?.trim() || null;
			const normalizedActual = existing.thread_id?.trim() || null;
			if (normalizedExpected !== normalizedActual) {
				return { deleted: false, runId: null, threadId: null, attachmentPaths: [] };
			}
		}
		const attachmentPaths = (parseAttachmentsJson(existing.attachments_json) ?? [])
			.map(att => (typeof att.path === "string" ? att.path.trim() : ""))
			.filter(Boolean);
		const info = this.#stmt("DELETE FROM messages WHERE id = ? AND bot_id = ?").run(cleanId, botId);
		return {
			deleted: Number(info.changes) > 0,
			runId: existing.run_id ?? null,
			threadId: existing.thread_id ?? null,
			attachmentPaths,
		};
	}

	clearGroupMessages(groupId: string): number {
		const cleanGroupId = groupId.trim();
		if (!cleanGroupId) return 0;
		const info = this.#stmt("DELETE FROM group_messages WHERE group_id = ?").run(cleanGroupId);
		this.markTargetRead(`group:${cleanGroupId}`, Date.now());
		return Number(info.changes);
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
		const lightPreviewCols = `
			CASE WHEN LENGTH(content) > 4096 THEN SUBSTR(TRIM(content, ?), 1, 1024) ELSE content END AS content,
			CASE WHEN view_card_json IS NOT NULL AND json_valid(view_card_json) AND json_type(view_card_json) = 'object' THEN 1 ELSE 0 END AS has_view_card,
			CASE WHEN view_card_json IS NOT NULL AND json_valid(view_card_json) AND json_type(view_card_json) = 'object' THEN json_extract(view_card_json, '$.kind') ELSE NULL END AS view_card_kind,
			CASE WHEN view_card_json IS NOT NULL AND json_valid(view_card_json) AND json_type(view_card_json) = 'object' THEN json_extract(view_card_json, '$.title') ELSE NULL END AS view_card_title,
			CASE WHEN attachments_json IS NOT NULL AND attachments_json != '[]' AND attachments_json != 'null' AND json_valid(attachments_json) AND json_type(attachments_json) = 'array' THEN json_array_length(attachments_json) ELSE 0 END AS attachment_count,
			CASE WHEN attachments_json IS NOT NULL AND attachments_json != '[]' AND attachments_json != 'null' AND json_valid(attachments_json) AND json_type(attachments_json) = 'array' THEN json_extract(attachments_json, '$[0].name') ELSE NULL END AS first_attachment_name,
			created_at`;

		const botIds = (this.#stmt("SELECT id FROM bots").all() as unknown as Array<{ id: string }>).map(r => r.id);
		const botPreviewStmt = this.#stmt(
			`SELECT role, source, ${lightPreviewCols} FROM messages WHERE bot_id = ? AND thread_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 5`,
		);
		const botPreviewFallbackStmt = this.#stmt(
			`SELECT role, source, ${lightPreviewCols} FROM messages WHERE bot_id = ? AND thread_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 80`,
		);
		const botUnreadCounts = new Map<string, number>();
		if (botIds.length > 0) {
			const botUnreadRows = this.#stmt(
				`WITH bot_cutoffs AS MATERIALIZED (
					SELECT b.id AS bot_id,
						b.is_main AS is_main,
						COALESCE(
							rc.last_read_at,
							(SELECT COALESCE(MAX(mu.created_at), 0) FROM messages mu WHERE mu.bot_id = b.id AND mu.thread_id IS NULL AND mu.role = 'user' AND COALESCE(mu.source, 'chat') = 'chat')
						) AS cutoff_ts
					FROM bots b
					LEFT JOIN read_cursors rc ON rc.target_key = 'bot:' || b.id
				)
				SELECT bc.bot_id AS bot_id, COUNT(*) AS cnt
				FROM bot_cutoffs bc
				CROSS JOIN messages m
				LEFT JOIN runs r ON r.id = m.run_id
				LEFT JOIN routines rt ON rt.id = r.routine_id
				WHERE m.bot_id = bc.bot_id AND m.thread_id IS NULL AND m.role = 'assistant' AND m.run_id IS NOT NULL AND m.created_at > bc.cutoff_ts
					AND NOT (
						COALESCE(m.source, 'chat') = 'handoff'
						AND TRIM(COALESCE(m.work_ref, '')) != ''
						AND COALESCE(m.sender_bot_id, '') = ''
						AND (COALESCE(bc.is_main, 0) = 0 OR TRIM(COALESCE(m.work_ref, '')) LIKE 'companion:%')
					)
					AND NOT (COALESCE(r.trigger, '') = 'routine' AND r.routine_id IS NULL)
					AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
					AND COALESCE(rt.track, 'custom') = 'custom'
					AND COALESCE(rt.mode, '') != 'heartbeat'
					AND (
						m.view_card_json IS NOT NULL
						OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
						OR (
							TRIM(m.content, ?) != ''
							AND UPPER(RTRIM(LTRIM(m.content, ?), ?)) NOT IN ('[HEARTBEAT_OK]', '[PASS]', '[NOOP]', '[NO_OP]')
						)
					)
				GROUP BY bc.bot_id`,
			).all(HIDDEN_STUB_TRIM_CHARS, SILENT_NOOP_LTRIM_CHARS, SILENT_NOOP_RTRIM_CHARS) as unknown as Array<{
				bot_id: string;
				cnt: number;
			}>;
			for (const row of botUnreadRows) {
				botUnreadCounts.set(row.bot_id, Number(row.cnt ?? 0));
			}
		}
		for (const botId of botIds) {
			const key = `bot:${botId}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = botPreviewStmt.all(HIDDEN_STUB_TRIM_CHARS, botId) as unknown as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = botPreviewFallbackStmt.all(
					HIDDEN_STUB_TRIM_CHARS,
					botId,
				) as unknown as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			const unreadCount = lightRows.length > 0 ? (botUnreadCounts.get(botId) ?? 0) : 0;
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}

		const groupIds = (this.#stmt("SELECT id FROM groups").all() as unknown as Array<{ id: string }>).map(r => r.id);
		const groupPreviewStmt = this.#stmt(
			`SELECT sender_kind, ${lightPreviewCols} FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5`,
		);
		const groupPreviewFallbackStmt = this.#stmt(
			`SELECT sender_kind, ${lightPreviewCols} FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80`,
		);
		const groupUnreadCounts = new Map<string, number>();
		if (groupIds.length > 0) {
			const groupUnreadRows = this.#stmt(
				`WITH group_cutoffs AS MATERIALIZED (
					SELECT g.id AS group_id,
						rc.last_read_at AS last_read_at,
						COALESCE(
							rc.last_read_at,
							(SELECT COALESCE(MAX(gu.created_at), 0) FROM group_messages gu WHERE gu.group_id = g.id AND gu.sender_kind = 'user')
						) AS cutoff_ts
					FROM groups g
					LEFT JOIN read_cursors rc ON rc.target_key = 'group:' || g.id
				)
				SELECT gc.group_id AS group_id, COUNT(*) AS cnt
				FROM group_cutoffs gc
				CROSS JOIN group_messages m
				LEFT JOIN runs r ON r.id = m.run_id
				LEFT JOIN routines rt ON rt.id = r.routine_id
				LEFT JOIN bot_group_sessions gs ON gs.id = m.session_id
				LEFT JOIN runs osr ON osr.id = gs.origin_run_id
				LEFT JOIN routines osrt ON osrt.id = osr.routine_id
				WHERE m.group_id = gc.group_id AND m.sender_kind = 'bot' AND m.created_at > gc.cutoff_ts
					AND (gc.last_read_at IS NOT NULL OR m.run_id IS NOT NULL OR m.companion_label IS NOT NULL)
					AND NOT (COALESCE(r.trigger, '') = 'routine' AND r.routine_id IS NULL)
					AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
					AND COALESCE(rt.track, 'custom') = 'custom'
					AND COALESCE(rt.mode, '') != 'heartbeat'
					AND NOT (COALESCE(osr.trigger, '') = 'routine' AND osr.routine_id IS NULL)
					AND COALESCE(osr.routine_id, '') NOT LIKE 'track:%'
					AND COALESCE(osrt.track, 'custom') = 'custom'
					AND COALESCE(osrt.mode, '') != 'heartbeat'
					AND (m.session_id IS NULL OR COALESCE(m.stance, '') = 'synthesis')
					AND COALESCE(gs.sync_with_origin, 0) != 1
					AND (
						m.view_card_json IS NOT NULL
						OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
						OR (
							TRIM(m.content, ?) != ''
							AND UPPER(RTRIM(LTRIM(m.content, ?), ?)) NOT IN ('[HEARTBEAT_OK]', '[PASS]', '[NOOP]', '[NO_OP]')
						)
					)
				GROUP BY gc.group_id`,
			).all(HIDDEN_STUB_TRIM_CHARS, SILENT_NOOP_LTRIM_CHARS, SILENT_NOOP_RTRIM_CHARS) as unknown as Array<{
				group_id: string;
				cnt: number;
			}>;
			for (const row of groupUnreadRows) {
				groupUnreadCounts.set(row.group_id, Number(row.cnt ?? 0));
			}
		}
		for (const groupId of groupIds) {
			const key = `group:${groupId}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = groupPreviewStmt.all(HIDDEN_STUB_TRIM_CHARS, groupId) as unknown as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = groupPreviewFallbackStmt.all(
					HIDDEN_STUB_TRIM_CHARS,
					groupId,
				) as unknown as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			const unreadCount = lightRows.length > 0 ? (groupUnreadCounts.get(groupId) ?? 0) : 0;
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
		threadId: string | null = null,
	): BotToolStep {
		const truncatedArgs = truncateToolArgs(args);
		const normalizedThreadId = threadId?.trim() || null;
		const step: BotToolStep = {
			id: randomUUID(),
			botId,
			groupId,
			...(normalizedThreadId ? { threadId: normalizedThreadId } : {}),
			runId,
			toolName,
			args: truncatedArgs,
			state: "running",
			outputPreview: null,
			startedAt: Date.now(),
			endedAt: null,
		};
		this.#stmt(
			`INSERT INTO tool_steps(id, bot_id, group_id, thread_id, run_id, tool_name, args_json, state, output_preview, started_at, ended_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			step.id,
			step.botId,
			step.groupId ?? null,
			normalizedThreadId,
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
		let precheckArgv: string[] | undefined;
		if (input.precheckArgv !== undefined && input.precheckArgv !== null) {
			const validated = validatePrecheckArgv(input.precheckArgv);
			if (!validated) {
				throw new Error("precheckArgv must be a non-empty string array without NUL bytes.");
			}
			precheckArgv = validated;
		}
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
			...(precheckArgv ? { precheckArgv } : {}),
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
					mode, model, precheck_command, precheck_argv_json, gate_model, suppress_noop, misfire_policy,
					track, owner_bot_id, target_group_id,
					created_at, updated_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				routine.precheckArgv ? JSON.stringify(routine.precheckArgv) : null,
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
				| "precheckArgv"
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
		let nextPrecheckArgv = current.precheckArgv;
		if (patch.precheckArgv === null) {
			nextPrecheckArgv = undefined;
		} else if (patch.precheckArgv !== undefined) {
			const validated = validatePrecheckArgv(patch.precheckArgv);
			if (!validated) {
				throw new Error("precheckArgv must be a non-empty string array without NUL bytes.");
			}
			nextPrecheckArgv = validated;
		}
		const next: BotRoutine = { ...current, ...patch, updatedAt: Date.now() };
		if (nextPrecheckArgv) {
			next.precheckArgv = nextPrecheckArgv;
		} else {
			delete next.precheckArgv;
		}
		this.#db
			.prepare(
				`UPDATE routines SET
					name = ?, prompt = ?, schedule = ?, enabled = ?, next_run_at = ?,
					mode = ?, model = ?, precheck_command = ?, precheck_argv_json = ?, gate_model = ?, suppress_noop = ?, misfire_policy = ?,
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
				next.precheckArgv ? JSON.stringify(next.precheckArgv) : null,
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

	deleteRoutine(id: string): BotAgentWait[] {
		return this.#tx(() => {
			const openWaits = this.findOpenWaitsByRoutine(id);
			const closedWaits: BotAgentWait[] = [];
			for (const wait of openWaits) {
				const closed = this.closeAgentWait(wait.id, "closed", "Linked routine was deleted.");
				if (closed) closedWaits.push(closed);
			}
			this.#db.prepare("DELETE FROM routines WHERE id = ?").run(id);
			return closedWaits;
		});
	}

	restoreRoutine(routine: BotRoutine, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const validatedArgv =
			routine.precheckArgv !== undefined && routine.precheckArgv !== null
				? (validatePrecheckArgv(routine.precheckArgv) ?? undefined)
				: undefined;
		const restored: BotRoutine = { ...routine, nextRunAt, updatedAt: now };
		if (validatedArgv) {
			restored.precheckArgv = validatedArgv;
		} else {
			delete restored.precheckArgv;
		}
		this.#db
			.prepare(
				`INSERT OR REPLACE INTO routines(
					id, bot_id, name, prompt, schedule, enabled, next_run_at,
					mode, model, precheck_command, precheck_argv_json, gate_model, suppress_noop, misfire_policy,
					track, owner_bot_id, target_group_id,
					created_at, updated_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				restored.precheckArgv ? JSON.stringify(restored.precheckArgv) : null,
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
					mode, suppress_noop, precheck_command, precheck_argv_json, model, gate_model, misfire_policy, track, target_bot_id, target_group_id,
					created_at, resolved_at, result_routine_id, error
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				proposal.precheckArgv ? JSON.stringify(proposal.precheckArgv) : null,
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
		threadId: string | null = null,
		mcpGrantId: string | null = null,
		source: BotRun["source"] | null = null,
	): BotRun {
		const normalizedThreadId = threadId?.trim() || null;
		const normalizedMcpGrantId = mcpGrantId?.trim() || null;
		const normalizedSource = source ?? null;
		const run: BotRun = {
			id: randomUUID(),
			botId,
			...(groupId != null ? { groupId } : {}),
			...(normalizedThreadId ? { threadId: normalizedThreadId } : {}),
			routineId,
			trigger,
			...(normalizedSource ? { source: normalizedSource } : {}),
			state: "queued",
			createdAt: Date.now(),
			startedAt: null,
			endedAt: null,
			error: null,
		};
		this.#db
			.prepare(
				`INSERT INTO runs(id, bot_id, group_id, thread_id, routine_id, mcp_grant_id, trigger, source, state, created_at, started_at, ended_at, error)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				run.id,
				run.botId,
				groupId,
				normalizedThreadId,
				run.routineId,
				normalizedMcpGrantId,
				run.trigger,
				normalizedSource,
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

	getRunMcpGrantId(runId: string): string | null {
		if (this.#closed || !runId) return null;
		const row = this.#stmt("SELECT mcp_grant_id FROM runs WHERE id = ?").get(runId) as
			| { mcp_grant_id: string | null }
			| undefined;
		return row?.mcp_grant_id ?? null;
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
				`SELECT re.bot_id, COUNT(*) AS cnt
				FROM routine_executions re
				LEFT JOIN routines r ON r.id = re.routine_id
				WHERE re.created_at >= ?
					AND re.status NOT IN ('capped', 'skipped', 'missed')
					AND COALESCE(r.track, '') != 'heartbeat'
					AND re.routine_id != 'track:heartbeat'
				GROUP BY re.bot_id`,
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
		const row = this.#stmt(
			`SELECT r.*, q.position AS queue_order
			FROM runs r
			LEFT JOIN queued_runs q ON q.run_id = r.id
			WHERE r.id = ?`,
		).get(id) as unknown as RunRow | undefined;
		return row ? runFromRow(row) : null;
	}

	listRuns(botId?: string, limit = 150): BotRun[] {
		const recentRows = (botId
			? this.#db
					.prepare(
						`SELECT r.*, q.position AS queue_order
						FROM runs r
						LEFT JOIN queued_runs q ON q.run_id = r.id
						WHERE r.bot_id = ?
						ORDER BY r.created_at DESC
						LIMIT ?`,
					)
					.all(botId, limit)
			: this.#db
					.prepare(
						`SELECT r.*, q.position AS queue_order
						FROM runs r
						LEFT JOIN queued_runs q ON q.run_id = r.id
						ORDER BY r.created_at DESC
						LIMIT ?`,
					)
					.all(limit)) as unknown as RunRow[];
		const activeRows = (botId
			? this.#db
					.prepare(
						`SELECT r.*, q.position AS queue_order
						FROM runs r
						LEFT JOIN queued_runs q ON q.run_id = r.id
						WHERE r.bot_id = ? AND r.state IN ('queued', 'running')
						ORDER BY r.created_at DESC`,
					)
					.all(botId)
			: this.#db
					.prepare(
						`SELECT r.*, q.position AS queue_order
						FROM runs r
						LEFT JOIN queued_runs q ON q.run_id = r.id
						WHERE r.state IN ('queued', 'running')
						ORDER BY r.created_at DESC`,
					)
					.all()) as unknown as RunRow[];
		if (activeRows.length === 0) return recentRows.map(runFromRow);
		const byId = new Map<string, RunRow>();
		for (const row of recentRows) byId.set(row.id, row);
		for (const row of activeRows) {
			if (!byId.has(row.id)) byId.set(row.id, row);
		}
		return [...byId.values()].sort((a, b) => b.created_at - a.created_at).map(runFromRow);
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
				`UPDATE delegations
				SET state = 'failed',
					result = CASE
						WHEN state = 'waiting' AND result IS NOT NULL AND result != ''
							THEN 'App restarted (was waiting: ' || result || ')'
						ELSE COALESCE(result, 'App restarted')
					END,
					updated_at = ?
				WHERE state IN ('queued', 'running', 'waiting')`,
			)
			.run(now);
		this.#db
			.prepare(
				"UPDATE bot_group_sessions SET status = 'interrupted', active_speaker_ids = '[]', ended_at = COALESCE(ended_at, ?) WHERE status IN ('running', 'paused')",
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
		const mode = input.mode ?? "admin";
		let adminBotId =
			input.adminBotId !== undefined ? input.adminBotId : mode === "admin" ? (memberIds[0] ?? null) : null;
		if (adminBotId !== null && !memberIds.includes(adminBotId)) {
			adminBotId = mode === "admin" ? (memberIds[0] ?? null) : null;
		}
		const group: BotGroup = {
			id: randomUUID(),
			name: input.name.trim() || "Team Chat",
			notice: input.notice?.trim() ?? "",
			memberIds,
			adminBotId,
			ownerBotId: adminBotId,
			mode,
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
					id, name, notice, member_ids, admin_bot_id, owner_bot_id, mode, work_dir,
					kind, origin_bot_id, origin_run_id, archived,
					section, pinned, created_at, updated_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				group.id,
				group.name,
				group.notice,
				JSON.stringify(group.memberIds),
				group.adminBotId,
				group.ownerBotId ?? null,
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
		} else if (adminBotId === null && nextMode === "admin" && patch.adminBotId === undefined) {
			adminBotId = memberIds[0] ?? null;
		}
		let ownerBotId: string | null;
		if (patch.ownerBotId !== undefined) {
			ownerBotId = patch.ownerBotId ?? null;
		} else if (patch.adminBotId !== undefined && patch.adminBotId !== current.adminBotId) {
			ownerBotId = adminBotId;
		} else {
			ownerBotId = current.ownerBotId ?? null;
		}
		if (ownerBotId !== null && !memberIds.includes(ownerBotId)) {
			ownerBotId = nextMode === "admin" ? adminBotId : null;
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
			ownerBotId,
			mode: nextMode,
			kind: nextKind,
			archived: nextArchived,
			updatedAt: Date.now(),
		};
		this.#db
			.prepare(
				"UPDATE groups SET name = ?, notice = ?, member_ids = ?, admin_bot_id = ?, owner_bot_id = ?, mode = ?, work_dir = ?, kind = ?, archived = ?, section = ?, pinned = ?, updated_at = ? WHERE id = ?",
			)
			.run(
				next.name,
				next.notice,
				JSON.stringify(next.memberIds),
				next.adminBotId,
				next.ownerBotId ?? null,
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

	setGroupOwner(groupId: string, ownerBotId: string | null): BotGroup | null {
		const current = this.getGroup(groupId);
		if (!current) return null;
		const normalizedOwner = ownerBotId?.trim() || null;
		if (normalizedOwner !== null && !current.memberIds.includes(normalizedOwner)) {
			throw new Error("Group owner must be a member of the group.");
		}
		const updatedAt = Date.now();
		this.#stmt("UPDATE groups SET owner_bot_id = ?, updated_at = ? WHERE id = ?").run(
			normalizedOwner,
			updatedAt,
			groupId,
		);
		return {
			...current,
			ownerBotId: normalizedOwner,
			updatedAt,
		};
	}

	deleteGroup(id: string): BotAgentWait[] {
		return this.#tx(() => {
			const openGroupWaitRows = this.#stmt(
				"SELECT * FROM agent_waits WHERE group_id = ? AND status IN ('open', 'woken') ORDER BY created_at ASC",
			).all(id) as unknown as AgentWaitRow[];
			const closedWaits: BotAgentWait[] = [];
			for (const row of openGroupWaitRows) {
				const closed = this.closeAgentWait(row.id, "closed", "Group was deleted.");
				if (closed) closedWaits.push(closed);
			}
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
			return closedWaits;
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
		ownerBotId?: string | null;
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
		interBotReplyCount?: number;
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
		const interBotReplyCount = Math.max(0, Math.floor(input.interBotReplyCount ?? 0));
		const session: BotGroupSession = {
			id: randomUUID(),
			groupId: input.groupId,
			groupName: input.groupName,
			initiatedByBotId: input.initiatedByBotId ?? null,
			ownerBotId: input.ownerBotId ?? null,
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
			...(interBotReplyCount > 0 ? { interBotReplyCount } : {}),
			startedAt: input.startedAt ?? Date.now(),
			endedAt: input.endedAt ?? null,
		};
		this.#stmt(
			`INSERT INTO bot_group_sessions(
				id, group_id, group_name, initiated_by_bot_id, owner_bot_id, origin_run_id, topic,
				status, current_round, max_rounds, participant_ids, participant_labels, active_speaker_ids,
				passed_by_round, conclusion_summary, human_intervened, sync_with_origin, inter_bot_reply_count,
				started_at, ended_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			session.id,
			session.groupId,
			session.groupName,
			session.initiatedByBotId,
			session.ownerBotId ?? null,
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
			interBotReplyCount,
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
				| "ownerBotId"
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
				| "interBotReplyCount"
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
		const nextInterBotReplyCount =
			patch.interBotReplyCount !== undefined
				? Math.max(0, Math.floor(patch.interBotReplyCount))
				: (current.interBotReplyCount ?? 0);
		const next: BotGroupSession = {
			...current,
			...patch,
			id: current.id,
			ownerBotId: patch.ownerBotId !== undefined ? (patch.ownerBotId ?? null) : (current.ownerBotId ?? null),
			participantIds: patch.participantIds
				? [...new Set(patch.participantIds)].filter(Boolean)
				: current.participantIds,
			...(Object.keys(mergedLabels).length > 0 ? { participantLabels: mergedLabels } : {}),
			activeSpeakerIds: patch.activeSpeakerIds
				? [...new Set(patch.activeSpeakerIds)].filter(Boolean)
				: current.activeSpeakerIds,
			passedByRound: patch.passedByRound ?? current.passedByRound,
			...(nextInterBotReplyCount > 0 ? { interBotReplyCount: nextInterBotReplyCount } : {}),
		};
		if (Object.keys(mergedLabels).length === 0) {
			delete next.participantLabels;
		}
		if (nextInterBotReplyCount === 0) {
			delete next.interBotReplyCount;
		}
		this.#stmt(
			`UPDATE bot_group_sessions SET
				group_name = ?, owner_bot_id = ?, topic = ?, status = ?, current_round = ?, max_rounds = ?,
				participant_ids = ?, participant_labels = ?, active_speaker_ids = ?, passed_by_round = ?,
				conclusion_summary = ?, human_intervened = ?, sync_with_origin = ?, inter_bot_reply_count = ?, ended_at = ?
			WHERE id = ?`,
		).run(
			next.groupName,
			next.ownerBotId ?? null,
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
			nextInterBotReplyCount,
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
			"SELECT * FROM bot_group_sessions WHERE group_id = ? AND status IN ('running', 'paused') ORDER BY started_at DESC, rowid DESC LIMIT 1",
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

	hasGroupResultForRun(groupId: string, runId: string, senderBotId: string): boolean {
		const row = this.#stmt(
			"SELECT 1 AS hit FROM group_messages WHERE group_id = ? AND run_id = ? AND sender_bot_id = ? AND intent = 'result' LIMIT 1",
		).get(groupId, runId, senderBotId) as { hit: number } | undefined;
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
		const perGroupLimit = Math.max(1, Math.min(safeLimit, Math.floor(safeLimit / groups.length)));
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
		return collected;
	}

	createDelegation(
		fromBotId: string,
		toBotId: string,
		goal: string,
		summary?: string | null,
		groupId?: string | null,
		fromRunId?: string | null,
		parentWorkRef?: string | null,
		handoffMode?: "assign" | "transfer",
		meta?: {
			fromBotName?: string | null;
			toBotName?: string | null;
			swarmBatchId?: string | null;
			supersedesWorkRef?: string | null;
		},
	): BotDelegation {
		return this.#tx(() => {
			const nextNum = Number(this.getSetting("delegation.seq") ?? "0") + 1;
			this.setSetting("delegation.seq", String(nextNum));
			const now = Date.now();
			const cleanSummary = summary?.trim() || null;
			const cleanGroupId = groupId?.trim() || null;
			const cleanFromRunId = fromRunId?.trim() || null;
			const cleanParentWorkRef = parentWorkRef?.trim() || null;
			const cleanHandoffMode: "assign" | "transfer" | null =
				handoffMode === "transfer" ? "transfer" : handoffMode === "assign" ? "assign" : null;
			const cleanFromBotName =
				(meta?.fromBotName !== undefined ? meta.fromBotName?.trim() : this.getBot(fromBotId)?.name?.trim()) || null;
			const cleanToBotName =
				(meta?.toBotName !== undefined ? meta.toBotName?.trim() : this.getBot(toBotId)?.name?.trim()) || null;
			const cleanSwarmBatchId = meta?.swarmBatchId?.trim() || null;
			const cleanSupersedesWorkRef = meta?.supersedesWorkRef?.trim().replace(/^#+/, "") || null;
			const delegation: BotDelegation = {
				id: randomUUID(),
				workRef: `W${nextNum}`,
				fromBotId,
				...(cleanFromBotName ? { fromBotName: cleanFromBotName } : {}),
				toBotId,
				...(cleanToBotName ? { toBotName: cleanToBotName } : {}),
				goal,
				...(cleanSummary ? { summary: cleanSummary } : {}),
				...(cleanGroupId ? { groupId: cleanGroupId } : {}),
				...(cleanFromRunId ? { fromRunId: cleanFromRunId } : {}),
				...(cleanParentWorkRef ? { parentWorkRef: cleanParentWorkRef } : {}),
				...(cleanSwarmBatchId ? { swarmBatchId: cleanSwarmBatchId } : {}),
				...(cleanSupersedesWorkRef ? { supersedesWorkRef: cleanSupersedesWorkRef } : {}),
				...(cleanHandoffMode ? { handoffMode: cleanHandoffMode } : {}),
				state: "queued",
				result: null,
				createdAt: now,
				updatedAt: now,
			};
			this.#stmt(
				`INSERT INTO delegations(id, work_ref, from_bot_id, from_bot_name, to_bot_id, to_bot_name, goal, summary, group_id, from_run_id, parent_work_ref, swarm_batch_id, supersedes_work_ref, handoff_mode, state, result, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				delegation.id,
				delegation.workRef,
				delegation.fromBotId,
				cleanFromBotName,
				delegation.toBotId,
				cleanToBotName,
				delegation.goal,
				cleanSummary,
				cleanGroupId,
				cleanFromRunId,
				cleanParentWorkRef,
				cleanSwarmBatchId,
				cleanSupersedesWorkRef,
				cleanHandoffMode,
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
			`SELECT id, bot_id, thread_id, run_id, role, source, sender_bot_id, content, created_at
			FROM messages
			WHERE content LIKE ? ESCAPE '\\' AND role IN ('user', 'assistant')
			ORDER BY created_at DESC LIMIT ?`,
		).all(pattern, safeLimit) as unknown as Array<{
			id: string;
			bot_id: string;
			thread_id: string | null;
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
					...(row.thread_id ? { threadId: row.thread_id } : {}),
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

	getDelegationByWorkRef(workRef: string): BotDelegation | null {
		const normalized = workRef.trim().replace(/^#+/, "");
		if (!normalized) return null;
		const row = this.#stmt("SELECT * FROM delegations WHERE work_ref = ? ORDER BY created_at DESC LIMIT 1").get(
			normalized,
		) as unknown as DelegationRow | undefined;
		return row ? delegationFromRow(row) : null;
	}

	listDelegations(limit = 100): BotDelegation[] {
		const recentRows = this.#db
			.prepare("SELECT * FROM delegations ORDER BY created_at DESC LIMIT ?")
			.all(limit) as unknown as DelegationRow[];
		const activeRows = this.#db
			.prepare("SELECT * FROM delegations WHERE state IN ('queued', 'running', 'waiting') ORDER BY created_at DESC")
			.all() as unknown as DelegationRow[];
		if (activeRows.length === 0) return recentRows.map(delegationFromRow);
		const byId = new Map<string, DelegationRow>();
		for (const row of recentRows) byId.set(row.id, row);
		for (const row of activeRows) {
			if (!byId.has(row.id)) byId.set(row.id, row);
		}
		return [...byId.values()].sort((a, b) => b.created_at - a.created_at).map(delegationFromRow);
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

	listMemories(filter?: BotMemoryFilter): BotMemoryItem[] {
		const items = this.#memory.list(filter);
		const kindFilter: BotMemoryKind | undefined = filter?.kind;
		return kindFilter ? items.filter(item => item.kind === kindFilter) : items;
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

	findMemoryConflictCandidates(
		scope: BotMemoryScope,
		scopeId: string,
		content: string,
		options?: { keywords?: readonly string[]; excludeId?: string; limit?: number; now?: number },
	): BotMemoryConflictCandidate[] {
		return this.#memory.findConflictCandidates(scope, scopeId, content, options);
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

	markAllBriefingsRead(botId?: string, now = Date.now()): BotBriefing[] {
		if (this.#closed) return [];
		const cleanBotId = botId?.trim() || null;
		const unreadRows = (cleanBotId
			? this.#stmt("SELECT id FROM bot_briefings WHERE bot_id = ? AND read_at IS NULL").all(cleanBotId)
			: this.#stmt("SELECT id FROM bot_briefings WHERE read_at IS NULL").all()) as unknown as Array<{ id: string }>;
		if (unreadRows.length === 0) return [];
		if (cleanBotId) {
			this.#stmt("UPDATE bot_briefings SET read_at = ? WHERE bot_id = ? AND read_at IS NULL").run(now, cleanBotId);
		} else {
			this.#stmt("UPDATE bot_briefings SET read_at = ? WHERE read_at IS NULL").run(now);
		}
		const updated: BotBriefing[] = [];
		for (const row of unreadRows) {
			const briefing = this.getBriefing(row.id);
			if (briefing) updated.push(briefing);
		}
		return updated;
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

	reconcileExpiredDeferredApproval(
		id: string,
		status: Exclude<BotDeferredApprovalStatus, "pending">,
		resolutionNote?: string | null,
		now = Date.now(),
	): BotDeferredApproval | null {
		const cleanNote = resolutionNote?.trim() ? redactBotSecrets(resolutionNote.trim()).slice(0, 1_000) : null;
		this.#stmt(
			"UPDATE bot_deferred_approvals SET status = ?, resolved_at = ?, resolution_note = ? WHERE id = ? AND status IN ('pending', 'expired')",
		).run(status, now, cleanNote, id);
		return this.#memory.getDeferredApproval(id);
	}

	expireStaleDeferredApprovals(
		maxAgeMs: number,
		now = Date.now(),
		excludeIds?: ReadonlySet<string>,
	): BotDeferredApproval[] {
		if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return [];
		const cutoff = now - Math.floor(maxAgeMs);
		return this.#tx(() => {
			const rows = this.#stmt(
				"SELECT id FROM bot_deferred_approvals WHERE status = 'pending' AND created_at <= ? ORDER BY created_at ASC",
			).all(cutoff) as unknown as Array<{ id: string }>;
			const targetIds = rows.map(r => r.id).filter(id => !excludeIds?.has(id));
			if (targetIds.length === 0) return [];
			const updateStmt = this.#stmt(
				`UPDATE bot_deferred_approvals
				SET status = 'expired',
					resolved_at = ?,
					resolution_note = COALESCE(resolution_note, 'Expired automatically')
				WHERE id = ? AND status = 'pending'`,
			);
			const expired: BotDeferredApproval[] = [];
			for (const id of targetIds) {
				const res = updateStmt.run(now, id);
				if (Number(res.changes) > 0) {
					const row = this.#memory.getDeferredApproval(id);
					if (row) expired.push(row);
				}
			}
			return expired;
		});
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

	expireStaleHumanRequests(maxAgeMs: number, now = Date.now(), excludeIds?: ReadonlySet<string>): BotHumanRequest[] {
		if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return [];
		const cutoff = now - Math.floor(maxAgeMs);
		return this.#tx(() => {
			const rows = this.#stmt(
				"SELECT id FROM bot_human_requests WHERE status = 'pending' AND created_at <= ? ORDER BY created_at ASC",
			).all(cutoff) as unknown as Array<{ id: string }>;
			const targetIds = rows.map(r => r.id).filter(id => !excludeIds?.has(id));
			if (targetIds.length === 0) return [];
			const updateStmt = this.#stmt(
				`UPDATE bot_human_requests
				SET status = 'expired',
					resolved_at = ?,
					response_note = COALESCE(response_note, 'Expired automatically')
				WHERE id = ? AND status = 'pending'`,
			);
			const expired: BotHumanRequest[] = [];
			for (const id of targetIds) {
				const res = updateStmt.run(now, id);
				if (Number(res.changes) > 0) {
					const row = this.#memory.getHumanRequest(id);
					if (row) expired.push(row);
				}
			}
			return expired;
		});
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
				`INSERT OR REPLACE INTO queued_runs(run_id, bot_id, prompt, source, routine_name, group_id, thread_id, depth, root_key, scheduled_for, suppress_noop, attachments_json, position, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				item.runId,
				item.botId,
				item.prompt,
				item.source,
				item.routineName,
				item.groupId,
				item.threadId ?? null,
				item.depth,
				item.rootKey,
				item.scheduledFor,
				item.suppressNoop == null ? null : item.suppressNoop ? 1 : 0,
				item.attachments && item.attachments.length > 0 ? JSON.stringify(item.attachments) : null,
				item.position ?? null,
				item.createdAt,
			);
	}

	deleteQueuedRun(runId: string): void {
		this.#db.prepare("DELETE FROM queued_runs WHERE run_id = ?").run(runId);
	}

	updateQueuedRunText(runId: string, text: string): boolean {
		const res = this.#stmt("UPDATE queued_runs SET prompt = ? WHERE run_id = ?").run(text, runId);
		return Number(res.changes) > 0;
	}

	updateQueuedRunPositions(botId: string, orderedRunIds: readonly string[]): void {
		this.#tx(() => {
			const stmt = this.#stmt("UPDATE queued_runs SET position = ? WHERE bot_id = ? AND run_id = ?");
			for (let idx = 0; idx < orderedRunIds.length; idx += 1) {
				stmt.run(idx, botId, orderedRunIds[idx]);
			}
		});
	}

	listQueuedRuns(botId?: string): PersistedQueuedRun[] {
		const rows = (botId
			? this.#db
					.prepare(
						"SELECT * FROM queued_runs WHERE bot_id = ? ORDER BY COALESCE(position, created_at) ASC, created_at ASC",
					)
					.all(botId)
			: this.#db
					.prepare("SELECT * FROM queued_runs ORDER BY COALESCE(position, created_at) ASC, created_at ASC")
					.all()) as unknown as QueuedRunRow[];
		return rows.map(row => {
			const attachments = parseAttachmentsJson(row.attachments_json);
			return {
				runId: row.run_id,
				botId: row.bot_id,
				prompt: row.prompt,
				source: row.source,
				routineName: row.routine_name,
				groupId: row.group_id,
				threadId: row.thread_id ?? null,
				depth: row.depth,
				rootKey: row.root_key,
				scheduledFor: row.scheduled_for,
				...(row.suppress_noop != null ? { suppressNoop: row.suppress_noop === 1 } : {}),
				...(attachments ? { attachments } : {}),
				...(row.position != null ? { position: row.position } : {}),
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
						AND COALESCE(r.track, '') != 'heartbeat'
						AND re.routine_id != 'track:heartbeat'`,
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

	countAgedPrunableRows(
		retainDays = 30,
		now = Date.now(),
	): { agedRuns: number; agedAudit: number; agedLogs: number; total: number } {
		const cutoff = now - Math.max(1, retainDays) * 24 * 60 * 60_000;
		const agedRuns = Number(
			(
				this.#stmt(
					"SELECT COUNT(*) AS cnt FROM runs WHERE state NOT IN ('queued', 'running') AND COALESCE(ended_at, created_at) < ?",
				).get(cutoff) as { cnt?: number } | undefined
			)?.cnt ?? 0,
		);
		const agedAudit = Number(
			(
				this.#stmt("SELECT COUNT(*) AS cnt FROM audit WHERE created_at < ?").get(cutoff) as
					| { cnt?: number }
					| undefined
			)?.cnt ?? 0,
		);
		const agedLogs = Number(
			(
				this.#stmt("SELECT COUNT(*) AS cnt FROM bot_logs WHERE created_at < ?").get(cutoff) as
					| { cnt?: number }
					| undefined
			)?.cnt ?? 0,
		);
		return {
			agedRuns,
			agedAudit,
			agedLogs,
			total: agedRuns + agedAudit + agedLogs,
		};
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
		mcpIdempotency: number;
		agentWaits: number;
		executive: number;
	} {
		const cutoff = now - Math.max(1, retainDays) * 24 * 60 * 60_000;
		this.flushLogs();
		const result = this.#tx(() => {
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
					"DELETE FROM bot_group_sessions WHERE status NOT IN ('running', 'paused') AND COALESCE(ended_at, started_at) < ?",
				).run(cutoff).changes,
			);
			const mcpIdempotency = Number(
				this.#stmt("DELETE FROM mcp_idempotency WHERE status != 'in_flight' AND created_at < ?").run(cutoff)
					.changes,
			);
			this.#stmt("DELETE FROM mcp_call_logs WHERE created_at < ?").run(cutoff);
			const agentWaits = Number(
				this.#stmt(
					"DELETE FROM agent_waits WHERE status IN ('closed', 'expired') AND COALESCE(updated_at, created_at) < ?",
				).run(cutoff).changes,
			);
			const executive = this.#memory.pruneExecutiveData(cutoff).total;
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
				mcpIdempotency,
				agentWaits,
				executive,
			};
		});
		this.runWalCheckpointAndOptimize();
		return result;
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

	// ---- Persistent Async Agent Waits (M8) ----

	createAgentWait(input: CreateBotAgentWaitInput): BotAgentWait {
		const now = Date.now();
		const id = randomUUID();
		const groupId = input.groupId?.trim() || null;
		const originRunId = input.originRunId?.trim() || null;
		const requestSummary = input.requestSummary.trim().slice(0, 500) || "Pending async event";
		const note = input.note.trim().slice(0, 8_000);
		const wakeSource: BotAgentWaitWakeSource = input.wakeSource;
		const routineId = input.routineId?.trim() || null;
		const webhookToken = input.webhookToken?.trim() || null;
		const expiresAt =
			typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) ? Math.floor(input.expiresAt) : null;
		this.#stmt(
			`INSERT INTO agent_waits(
				id, bot_id, group_id, origin_run_id, request_summary, note,
				wake_source, routine_id, webhook_token, status, wake_count,
				expires_at, last_woken_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, NULL, ?, ?)`,
		).run(
			id,
			input.botId,
			groupId,
			originRunId,
			requestSummary,
			note,
			wakeSource,
			routineId,
			webhookToken,
			expiresAt,
			now,
			now,
		);
		return this.getAgentWait(id)!;
	}

	getAgentWait(id: string): BotAgentWait | null {
		const row = this.#stmt("SELECT * FROM agent_waits WHERE id = ?").get(id) as unknown as AgentWaitRow | undefined;
		return row ? agentWaitFromRow(row) : null;
	}

	getAgentWaitByToken(token: string): BotAgentWait | null {
		const trimmed = token.trim();
		if (!trimmed) return null;
		const row = this.#stmt("SELECT * FROM agent_waits WHERE webhook_token = ?").get(trimmed) as unknown as
			| AgentWaitRow
			| undefined;
		return row ? agentWaitFromRow(row) : null;
	}

	listAgentWaits(options?: { botId?: string; includeClosed?: boolean; limit?: number }): BotAgentWait[] {
		const safeLimit = clampStoreLimit(options?.limit ?? 100, 100, 500);
		const botId = options?.botId?.trim() || undefined;
		const includeClosed = options?.includeClosed === true;
		const rows = (botId
			? includeClosed
				? this.#stmt("SELECT * FROM agent_waits WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?").all(
						botId,
						safeLimit,
					)
				: this.#stmt(
						"SELECT * FROM agent_waits WHERE bot_id = ? AND status IN ('open', 'woken') ORDER BY created_at DESC LIMIT ?",
					).all(botId, safeLimit)
			: includeClosed
				? this.#stmt("SELECT * FROM agent_waits ORDER BY created_at DESC LIMIT ?").all(safeLimit)
				: this.#stmt(
						"SELECT * FROM agent_waits WHERE status IN ('open', 'woken') ORDER BY created_at DESC LIMIT ?",
					).all(safeLimit)) as unknown as AgentWaitRow[];
		return rows.map(agentWaitFromRow);
	}

	findOpenWaitsByRoutine(routineId: string): BotAgentWait[] {
		const trimmed = routineId.trim();
		if (!trimmed) return [];
		const rows = this.#stmt(
			"SELECT * FROM agent_waits WHERE routine_id = ? AND status IN ('open', 'woken') ORDER BY created_at ASC",
		).all(trimmed) as unknown as AgentWaitRow[];
		return rows.map(agentWaitFromRow);
	}

	hasOpenWaitForRun(runId: string): boolean {
		const row = this.#stmt(
			"SELECT 1 AS hit FROM agent_waits WHERE origin_run_id = ? AND status IN ('open', 'woken') LIMIT 1",
		).get(runId) as { hit: number } | undefined;
		return row !== undefined;
	}

	dueExpiredWaits(now = Date.now()): BotAgentWait[] {
		const rows = this.#stmt(
			"SELECT * FROM agent_waits WHERE status IN ('open', 'woken') AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC",
		).all(now) as unknown as AgentWaitRow[];
		return rows.map(agentWaitFromRow);
	}

	markAgentWaitWoken(id: string, now = Date.now()): BotAgentWait | null {
		const info = this.#stmt(
			`UPDATE agent_waits
			 SET status = 'woken', wake_count = wake_count + 1, last_woken_at = ?, updated_at = ?
			 WHERE id = ? AND status IN ('open', 'woken')`,
		).run(now, now, id);
		if (Number(info.changes) === 0) return null;
		return this.getAgentWait(id);
	}

	extendAgentWait(id: string, hours: number, now = Date.now()): BotAgentWait | null {
		if (!Number.isFinite(hours) || hours <= 0) {
			throw new Error("Extension hours must be a positive number.");
		}
		const clampedHours = Math.min(hours, 24 * 30);
		const existing = this.getAgentWait(id);
		if (!existing) return null;
		if (existing.status !== "open" && existing.status !== "woken") return null;
		const baseMs = Math.max(now, existing.expiresAt ?? now);
		const nextExpiresAt = Math.floor(baseMs + clampedHours * 3_600_000);
		const info = this.#stmt(
			"UPDATE agent_waits SET expires_at = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')",
		).run(nextExpiresAt, now, id);
		if (Number(info.changes) === 0) return null;
		return this.getAgentWait(id);
	}

	closeAgentWait(id: string, status: "closed" | "expired" = "closed", note?: string): BotAgentWait | null {
		const existing = this.getAgentWait(id);
		if (!existing) return null;
		const now = Date.now();
		const trimmedNote = typeof note === "string" && note.trim() ? note.trim() : null;
		const nextNote = trimmedNote ? `${existing.note}\n\n[${status}] ${trimmedNote}`.slice(0, 8_000) : existing.note;
		const info = this.#stmt(
			"UPDATE agent_waits SET status = ?, note = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')",
		).run(status, nextNote, now, id);
		if (Number(info.changes) === 0) {
			return status === "expired" ? null : this.getAgentWait(id);
		}
		return this.getAgentWait(id);
	}

	countPrecheckSkipsSince(sinceMs: number, botId?: string): number {
		const trimmedBotId = botId?.trim() || undefined;
		const row = (
			trimmedBotId
				? this.#stmt(
						"SELECT COUNT(*) AS cnt FROM audit WHERE action = 'routine.precheck_skipped' AND created_at >= ? AND bot_id = ?",
					).get(sinceMs, trimmedBotId)
				: this.#stmt(
						"SELECT COUNT(*) AS cnt FROM audit WHERE action = 'routine.precheck_skipped' AND created_at >= ?",
					).get(sinceMs)
		) as { cnt: number } | undefined;
		return Number(row?.cnt ?? 0);
	}

	// ---- Local MCP Server Grants, Idempotency & Config (M10) ----

	createMcpGrant(input: CreateBotMcpGrantInput): { grant: BotMcpGrantPublic; token: string } {
		const name = input.name
			.replace(/[\r\n\0]/g, " ")
			.trim()
			.slice(0, 120);
		if (!name) {
			throw new Error("MCP grant name is required.");
		}
		const allowedActions = [
			...new Set(
				(Array.isArray(input.allowedActions) ? input.allowedActions : []).filter((a): a is BotMcpAllowedAction =>
					VALID_MCP_ACTIONS.has(a as BotMcpAllowedAction),
				),
			),
		];
		if (allowedActions.length === 0) {
			throw new Error("At least one valid MCP action is required.");
		}
		const allowedBotIds = [
			...new Set(
				(Array.isArray(input.allowedBotIds) ? input.allowedBotIds : [])
					.map(id => (typeof id === "string" ? id.trim() : ""))
					.filter(Boolean),
			),
		];
		if (allowedBotIds.length === 0) {
			throw new Error("At least one allowedBotId (or '*') is required.");
		}
		const rateLimitPerHour =
			typeof input.rateLimitPerHour === "number" && Number.isFinite(input.rateLimitPerHour)
				? Math.max(1, Math.min(10_000, Math.floor(input.rateLimitPerHour)))
				: 30;
		const maxConcurrent =
			typeof input.maxConcurrent === "number" && Number.isFinite(input.maxConcurrent)
				? Math.max(1, Math.min(50, Math.floor(input.maxConcurrent)))
				: 2;
		let dailyBudgetUsd: number | null = null;
		if (input.dailyBudgetUsd !== null && input.dailyBudgetUsd !== undefined) {
			if (
				typeof input.dailyBudgetUsd !== "number" ||
				!Number.isFinite(input.dailyBudgetUsd) ||
				input.dailyBudgetUsd < 0
			) {
				throw new Error("dailyBudgetUsd must be a non-negative finite number or null.");
			}
			dailyBudgetUsd = input.dailyBudgetUsd;
		}
		const id = randomUUID();
		const token = `omp_mcp_${randomBytes(24).toString("base64url")}`;
		const tokenHash = hashMcpGrantToken(token);
		const now = Date.now();
		this.#stmt(
			`INSERT INTO mcp_grants(
				id, name, token_hash, allowed_actions, allowed_bot_ids,
				rate_limit_per_hour, max_concurrent, daily_budget_usd,
				revoked_at, created_at, last_used_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
		).run(
			id,
			name,
			tokenHash,
			JSON.stringify(allowedActions),
			JSON.stringify(allowedBotIds),
			rateLimitPerHour,
			maxConcurrent,
			dailyBudgetUsd,
			now,
		);
		const stored = this.getGrantById(id)!;
		return { grant: mcpGrantToPublic(stored), token };
	}

	listMcpGrants(activeInFlightByGrant?: ReadonlyMap<string, number>): BotMcpGrantPublic[] {
		if (this.#closed) return [];
		const rows = this.#stmt("SELECT * FROM mcp_grants ORDER BY created_at DESC").all() as unknown as McpGrantRow[];
		const now = Date.now();
		return rows.map(row => {
			const grant = mcpGrantFromRow(row);
			return mcpGrantToPublic(grant, {
				dailySpendUsd: this.getDailySpendUsd(grant.id),
				callsLastHour: this.getGrantCallsLastHour(grant.id, now),
				activeInFlight: activeInFlightByGrant?.get(grant.id) ?? 0,
			});
		});
	}

	updateMcpGrant(
		grantId: string,
		patch: UpdateBotMcpGrantInput,
		activeInFlightByGrant?: ReadonlyMap<string, number>,
	): BotMcpGrantPublic | null {
		if (this.#closed) return null;
		const existing = this.getGrantById(grantId);
		if (!existing) return null;
		const name = patch.name !== undefined ? patch.name.trim().slice(0, 80) || existing.name : existing.name;
		const allowedActions: BotMcpAllowedAction[] =
			patch.allowedActions !== undefined
				? [
						...new Set(
							patch.allowedActions.filter((a): a is BotMcpAllowedAction =>
								VALID_MCP_ACTIONS.has(a as BotMcpAllowedAction),
							),
						),
					]
				: existing.allowedActions;
		if (allowedActions.length === 0) {
			throw new Error("At least one valid MCP action must be selected.");
		}
		const allowedBotIds =
			patch.allowedBotIds !== undefined
				? [...new Set(patch.allowedBotIds.map(item => item.trim()).filter(item => item.length > 0))]
				: existing.allowedBotIds;
		if (allowedBotIds.length === 0) {
			throw new Error("At least one allowed bot ID (or '*') is required.");
		}
		const safeAllowedBotIds = allowedBotIds;
		const rateLimitPerHour =
			patch.rateLimitPerHour !== undefined && Number.isFinite(patch.rateLimitPerHour)
				? Math.max(1, Math.min(1000, Math.floor(patch.rateLimitPerHour)))
				: existing.rateLimitPerHour;
		const maxConcurrent =
			patch.maxConcurrent !== undefined && Number.isFinite(patch.maxConcurrent)
				? Math.max(1, Math.min(20, Math.floor(patch.maxConcurrent)))
				: existing.maxConcurrent;
		let dailyBudgetUsd = existing.dailyBudgetUsd;
		if (patch.dailyBudgetUsd !== undefined) {
			if (patch.dailyBudgetUsd === null) {
				dailyBudgetUsd = null;
			} else if (
				typeof patch.dailyBudgetUsd !== "number" ||
				!Number.isFinite(patch.dailyBudgetUsd) ||
				patch.dailyBudgetUsd < 0
			) {
				throw new Error("dailyBudgetUsd must be a non-negative finite number or null.");
			} else {
				dailyBudgetUsd = patch.dailyBudgetUsd;
			}
		}
		this.#stmt(
			`UPDATE mcp_grants SET
				name = ?, allowed_actions = ?, allowed_bot_ids = ?,
				rate_limit_per_hour = ?, max_concurrent = ?, daily_budget_usd = ?
			WHERE id = ?`,
		).run(
			name,
			JSON.stringify(allowedActions),
			JSON.stringify(safeAllowedBotIds),
			rateLimitPerHour,
			maxConcurrent,
			dailyBudgetUsd,
			grantId,
		);
		const updated = this.getGrantById(grantId);
		if (!updated) return null;
		return mcpGrantToPublic(updated, {
			dailySpendUsd: this.getDailySpendUsd(updated.id),
			callsLastHour: this.getGrantCallsLastHour(updated.id),
			activeInFlight: activeInFlightByGrant?.get(updated.id) ?? 0,
		});
	}

	recordMcpGrantCallLog(
		input: Omit<BotMcpGrantCallLog, "id" | "createdAt"> & { createdAt?: number },
	): BotMcpGrantCallLog {
		const record: BotMcpGrantCallLog = {
			id: randomUUID(),
			grantId: input.grantId,
			botId: input.botId ?? null,
			action: input.action,
			toolName: input.toolName ?? null,
			ok: input.ok !== false,
			costUsd: typeof input.costUsd === "number" && Number.isFinite(input.costUsd) ? input.costUsd : null,
			durationMs:
				typeof input.durationMs === "number" && Number.isFinite(input.durationMs)
					? Math.max(0, Math.round(input.durationMs))
					: null,
			error: input.error ?? null,
			createdAt: input.createdAt ?? Date.now(),
		};
		if (this.#closed) return record;
		this.#stmt(
			`INSERT INTO mcp_call_logs(
				id, grant_id, bot_id, action, tool_name, ok, cost_usd, duration_ms, error, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			record.id,
			record.grantId,
			record.botId ?? null,
			record.action,
			record.toolName ?? null,
			record.ok ? 1 : 0,
			record.costUsd ?? null,
			record.durationMs ?? null,
			record.error ?? null,
			record.createdAt,
		);
		return record;
	}

	listMcpGrantLogs(grantId: string, limit = 50): BotMcpGrantCallLog[] {
		if (this.#closed || !grantId.trim()) return [];
		const safeLimit = clampStoreLimit(limit, 50, 200);
		const rows = this.#stmt(
			"SELECT * FROM mcp_call_logs WHERE grant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
		).all(grantId.trim(), safeLimit) as unknown as McpCallLogRow[];
		return rows.map(mcpCallLogFromRow);
	}

	getGrantCallsLastHour(grantId: string, now = Date.now()): number {
		if (this.#closed || !grantId.trim()) return 0;
		const cutoff = now - 3_600_000;
		const row = this.#stmt("SELECT COUNT(*) AS cnt FROM mcp_call_logs WHERE grant_id = ? AND created_at >= ?").get(
			grantId.trim(),
			cutoff,
		) as { cnt: number } | undefined;
		return Number(row?.cnt ?? 0);
	}

	findGrantByTokenHash(tokenHash: string): BotMcpGrant | null {
		if (this.#closed || !tokenHash) return null;
		const row = this.#stmt("SELECT * FROM mcp_grants WHERE token_hash = ?").get(tokenHash) as unknown as
			| McpGrantRow
			| undefined;
		return row ? mcpGrantFromRow(row) : null;
	}

	getGrantById(grantId: string): BotMcpGrant | null {
		if (this.#closed || !grantId) return null;
		const row = this.#stmt("SELECT * FROM mcp_grants WHERE id = ?").get(grantId) as unknown as
			| McpGrantRow
			| undefined;
		return row ? mcpGrantFromRow(row) : null;
	}

	touchGrantUsed(grantId: string, now: number): void {
		if (this.#closed) return;
		this.#stmt("UPDATE mcp_grants SET last_used_at = ? WHERE id = ?").run(now, grantId);
	}

	getDailySpendUsd(grantId: string): number {
		if (this.#closed || !grantId) return 0;
		const row = this.#stmt(
			"SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE mcp_grant_id = ? AND created_at >= ?",
		).get(grantId, startOfTodayMs()) as { total: number } | undefined;
		return Number(row?.total ?? 0);
	}

	revokeMcpGrant(grantId: string): BotMcpGrantPublic | null {
		if (this.#closed) return null;
		const now = Date.now();
		this.#stmt("UPDATE mcp_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(now, grantId);
		const updated = this.getGrantById(grantId);
		return updated ? mcpGrantToPublic(updated) : null;
	}

	deleteMcpGrant(grantId: string): boolean {
		if (this.#closed) return false;
		return this.#tx(() => {
			this.#stmt("DELETE FROM mcp_idempotency WHERE grant_id = ?").run(grantId);
			this.#stmt("DELETE FROM mcp_call_logs WHERE grant_id = ?").run(grantId);
			const info = this.#stmt("DELETE FROM mcp_grants WHERE id = ?").run(grantId);
			return Number(info.changes) > 0;
		});
	}

	getIdempotency(grantId: string, toolName: string, requestId: string): BotMcpIdempotencyRecord | null {
		if (this.#closed) return null;
		const row = this.#stmt(
			"SELECT * FROM mcp_idempotency WHERE grant_id = ? AND tool_name = ? AND request_id = ?",
		).get(grantId, toolName, requestId) as unknown as McpIdempotencyRow | undefined;
		return row ? mcpIdempotencyFromRow(row) : null;
	}

	insertIdempotencyInFlight(record: BotMcpIdempotencyRecord): boolean {
		if (this.#closed) return false;
		const info = this.#stmt(
			`INSERT OR IGNORE INTO mcp_idempotency(
				grant_id, tool_name, request_id, args_hash, status, result_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			record.grantId,
			record.toolName,
			record.requestId,
			record.argsHash,
			record.status,
			record.resultJson,
			record.createdAt,
		);
		return Number(info.changes) > 0;
	}

	completeIdempotency(grantId: string, toolName: string, requestId: string, resultJson: string): void {
		if (this.#closed) return;
		this.#stmt(
			"UPDATE mcp_idempotency SET status = 'completed', result_json = ? WHERE grant_id = ? AND tool_name = ? AND request_id = ?",
		).run(resultJson, grantId, toolName, requestId);
	}

	markIdempotencyUnknown(grantId: string, toolName: string, requestId: string): void {
		if (this.#closed) return;
		this.#stmt(
			"UPDATE mcp_idempotency SET status = 'outcome_unknown' WHERE grant_id = ? AND tool_name = ? AND request_id = ?",
		).run(grantId, toolName, requestId);
	}

	recoverStaleMcpIdempotency(): number {
		if (this.#closed) return 0;
		const info = this.#stmt("UPDATE mcp_idempotency SET status = 'outcome_unknown' WHERE status = 'in_flight'").run();
		return Number(info.changes);
	}

	getMcpConfig(): { enabled: boolean; port: number } {
		const raw = this.getSetting("mcp_server_config");
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as { enabled?: unknown; port?: unknown };
				const enabled = parsed.enabled === true;
				const port =
					typeof parsed.port === "number" &&
					Number.isInteger(parsed.port) &&
					parsed.port >= 1 &&
					parsed.port <= 65535
						? parsed.port
						: DEFAULT_LOCAL_MCP_PORT;
				return { enabled, port };
			} catch {
				// Fall through to defaults.
			}
		}
		return { enabled: false, port: DEFAULT_LOCAL_MCP_PORT };
	}

	setMcpConfig(config: { enabled: boolean; port?: number }): { enabled: boolean; port: number } {
		const current = this.getMcpConfig();
		const enabled = config.enabled === true;
		const port =
			typeof config.port === "number" && Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535
				? config.port
				: current.port;
		const next = { enabled, port };
		this.setSetting("mcp_server_config", JSON.stringify(next));
		return next;
	}
}
