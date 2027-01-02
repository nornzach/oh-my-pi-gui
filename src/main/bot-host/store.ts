import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { buildBranchHandoffPacket, sanitizeBranchTitle } from "../../shared/bot-core/branch-handoff";
import {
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
	createBunSqliteMemoryAdapter,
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
import { LocalSecretEnvelope } from "../../shared/bot-core/secret-envelope";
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
	isLegacyDefaultChiefInstructions,
	resolveHostDefaultLanguage,
} from "../../shared/bot-presets";
import {
	type ActivitySourceId,
	type BotAgentWait,
	type BotAgentWaitStatus,
	type BotAgentWaitWakeSource,
	type BotAttachment,
	type BotAutonomyTrack,
	type BotBriefing,
	type BotBriefingRating,
	type BotBriefingTier,
	type BotDeferredApproval,
	type BotDeferredApprovalStatus,
	type BotEvolutionEntry,
	type BotEvolutionStatus,
	type BotExecutiveSettings,
	type BotExternalVaultProviderConfig,
	type BotExternalVaultProviderId,
	type BotFeedbackEvent,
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
	type BotMemoryScope,
	type BotMemorySyncDelta,
	type BotOpenLoop,
	type BotQuietHours,
	type BotRoutineMisfirePolicy,
	type BotRoutineMode,
	type BotRoutineTrack,
	type BotSkillStat,
	type BotTargetSummary,
	type BotThread,
	type BotTrustZone,
	type BotUsageRunRecord,
	type BotWebhook,
	type ChannelEventFilterType,
	type CreateBotAgentWaitInput,
	type CreateBotMcpGrantInput,
	type CreateBotMcpGrantResult,
	type CreateBotMemoryInput,
	type CreateBotWebhookInput,
	defaultExecutiveSettings,
	type MessagingChannelConfig,
	type MessagingChannelMode,
	type UpdateBotMcpGrantInput,
	type UpdateBotMemoryInput,
	type UpdateBotWebhookInput,
} from "../../shared/bot-protocol";
import { normalizeFallbackModels } from "../../shared/bot-retry";
import { DEFAULT_GLOBAL_APPROVAL_POLICY } from "../../shared/bot-risk";
import {
	type CompanionCachedSnapshot,
	type CompanionNodeCapability,
	isCompanionNodeCapability,
} from "../../shared/companion-bridge-protocol";
import { isValidTimeZone, nextFireAfter } from "../../shared/schedule";
import type { TaskSchedule } from "../../shared/scheduler-types";
import type {
	ChannelConfig,
	ChannelManagerPersistedState,
	DiscordChannelConfig,
	FeishuChannelConfig,
	SlackChannelConfig,
} from "./channels/types";
import type {
	BotActMode,
	BotApproval,
	BotApprovalState,
	BotAuditEntry,
	BotComputer,
	BotComputerTakeover,
	BotContainerProfile,
	BotDelegation,
	BotGroup,
	BotGroupKind,
	BotGroupMessage,
	BotGroupMessageStance,
	BotGroupSession,
	BotGroupSessionStatus,
	BotMessage,
	BotMessageSearchHit,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotRunState,
	BotToolStep,
	BotWorkspaceSettings,
	CreateBotInput,
	CreateGroupInput,
	CreateRoutineInput,
	UpdateBotInput,
	UpdateGroupInput,
} from "./protocol";

interface BotRow {
	id: string;
	name: string;
	avatar: string;
	role: string | null;
	is_main: number | null;
	avatar_shape: string | null;
	avatar_color: string | null;
	instructions: string;
	model: string;
	fallback_models_json?: string | null;
	thinking_level?: string | null;
	engine: BotProfile["engine"];
	status: BotProfile["status"];
	section: string | null;
	pinned: number | null;
	approval_mode: BotProfile["approvalMode"] | null;
	work_dir: string | null;
	act_mode: BotActMode | null;
	computer_enabled: number | null;
	computer_takeover: BotComputerTakeover | null;
	cross_instance: number | null;
	approval_timeout_sec: number | null;
	container_profile: BotContainerProfile | null;
	container_cpus: number | null;
	container_memory_mb: number | null;
	daily_budget_usd: number | null;
	max_run_cost_usd: number | null;
	trust_zone?: BotTrustZone | null;
	quiet_hours_json?: string | null;
	autonomy_track?: BotAutonomyTrack | null;
	parent_bot_id?: string | null;
	ephemeral?: number | null;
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
	handoff_mode?: "assign" | "transfer" | null;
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
	trigger: BotRun["trigger"];
	source?: BotRun["source"] | null;
	state: BotRunState;
	created_at: number;
	started_at: number | null;
	ended_at: number | null;
	error: string | null;
	queue_order?: number | null;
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

export interface PersistedRemoteQueuedRun {
	runId: string;
	botId: string;
	prompt: string;
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	threadId?: string | null;
	workRef: string | null;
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
	source: PersistedRemoteQueuedRun["source"];
	routine_name: string | null;
	group_id: string | null;
	thread_id?: string | null;
	work_ref: string | null;
	depth: number;
	root_key: string;
	scheduled_for: number | null;
	suppress_noop: number | null;
	attachments_json: string | null;
	position?: number | null;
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

export interface BotCheckBack {
	id: string;
	botId: string;
	note: string;
	fireAt: number;
	status: "pending" | "fired" | "cancelled";
	suppressNoop?: boolean;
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

export interface StoredCompanionSnapshot {
	nodeId: string;
	hostname: string;
	platform: string;
	capabilities: CompanionNodeCapability[];
	snapshot: CompanionCachedSnapshot | null;
	lastSeenAt: string;
}

interface CompanionSnapshotRow {
	node_id: string;
	hostname: string;
	platform: string;
	capabilities_json: string;
	snapshot_json: string;
	last_seen_at: string;
}

export interface StoredSpeculativeWorktreeMeta {
	branch: string;
	worktreePath: string;
	repoCwd: string;
	botId?: string | null;
	baseHeadSha?: string | null;
	createdAt?: number;
}

export interface RoutineExecutionStatSummary {
	routineId: string;
	botId: string;
	name: string;
	track: BotRoutineTrack | null;
	enabled: boolean;
	totalRuns: number;
	succeeded: number;
	failed: number;
	capped: number;
	skipped: number;
	missed: number;
	consecutiveFailures: number;
}

const VALID_BRIEFING_TIERS = new Set<BotBriefingTier>(["silent_log", "digest", "proactive", "urgent"]);

function sanitizeDeliverTiers(raw: unknown): BotBriefingTier[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const filtered = raw.filter(
		(tier): tier is BotBriefingTier => typeof tier === "string" && VALID_BRIEFING_TIERS.has(tier as BotBriefingTier),
	);
	return [...new Set(filtered)];
}

function sanitizeChannelHeaders(raw: unknown): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		const cleanKey = key.trim();
		if (!cleanKey || typeof value !== "string") continue;
		out[cleanKey] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function createDefaultExecutiveSettings(): BotExecutiveSettings {
	return defaultExecutiveSettings();
}

export interface ExecutiveChannelSecretUpdate
	extends Omit<
		MessagingChannelConfig,
		"minTier" | "intents" | "botIds" | "groupIds" | "eventTypes" | "allowedChannelIds" | "allowedUserIds"
	> {
	allowedChatIds?: string[];
	signingSecret?: string;
	headers?: Record<string, string> | null;
	minTier?: BotBriefingTier | "" | null;
	intents?: number | null;
	botIds?: string[] | null;
	groupIds?: string[] | null;
	eventTypes?: ChannelEventFilterType[] | null;
	allowedChannelIds?: string[] | null;
	allowedUserIds?: string[] | null;
}

export type UpdateExecutiveSettingsInput = Partial<
	Omit<BotExecutiveSettings, "activitySources" | "quietHours" | "messagingChannels">
> & {
	quietHours?: Partial<BotQuietHours>;
	activitySources?: Partial<Omit<BotExecutiveSettings["activitySources"], "enabledSources">> & {
		enabledSources?: Partial<Record<ActivitySourceId, boolean>>;
	};
	messagingChannels?: ExecutiveChannelSecretUpdate[];
};

interface WebhookRow {
	id: string;
	bot_id: string;
	name: string;
	secret: string;
	prompt_template: string;
	enabled: number;
	rate_limit_per_min: number;
	last_fired_at: number | null;
	created_at: number;
	updated_at: number;
}

export interface StoredBotWebhook extends BotWebhook {
	secret: string;
}

const webhookFromRow = (row: WebhookRow): BotWebhook => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	secretPreview: row.secret.length >= 8 ? `${row.secret.slice(0, 4)}…${row.secret.slice(-4)}` : "••••",
	promptTemplate: row.prompt_template,
	enabled: row.enabled === 1,
	rateLimitPerMin: row.rate_limit_per_min,
	lastFiredAt: row.last_fired_at,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

const MAX_PENDING_CHECK_BACKS_PER_BOT = 50;

const checkBackFromRow = (row: CheckBackRow): BotCheckBack => ({
	id: row.id,
	botId: row.bot_id,
	note: row.note,
	fireAt: row.fire_at,
	status: row.status,
	suppressNoop: row.suppress_noop !== 0,
	createdAt: row.created_at,
	firedAt: row.fired_at,
});

function parseQuietHoursJson(raw: string | null | undefined): BotQuietHours | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as Partial<BotQuietHours>;
		if (
			typeof parsed.enabled === "boolean" &&
			typeof parsed.startHour === "number" &&
			Number.isFinite(parsed.startHour) &&
			typeof parsed.endHour === "number" &&
			Number.isFinite(parsed.endHour)
		) {
			return {
				enabled: parsed.enabled,
				startHour: Math.max(0, Math.min(23, Math.floor(parsed.startHour))),
				endHour: Math.max(0, Math.min(23, Math.floor(parsed.endHour))),
				...(typeof parsed.timezone === "string" && parsed.timezone.trim()
					? { timezone: parsed.timezone.trim() }
					: {}),
			};
		}
	} catch {
		// ignore malformed quiet hours JSON
	}
	return undefined;
}

function companionSnapshotFromRow(row: CompanionSnapshotRow): StoredCompanionSnapshot {
	let capabilities: CompanionNodeCapability[] = [];
	try {
		const parsedCaps: unknown = JSON.parse(row.capabilities_json);
		if (Array.isArray(parsedCaps)) {
			capabilities = parsedCaps.filter(isCompanionNodeCapability);
		}
	} catch {
		capabilities = [];
	}
	let snapshot: CompanionCachedSnapshot | null = null;
	try {
		const parsedSnap = JSON.parse(row.snapshot_json) as Partial<CompanionCachedSnapshot> | null;
		if (
			parsedSnap &&
			typeof parsedSnap === "object" &&
			typeof parsedSnap.capturedAt === "string" &&
			typeof parsedSnap.digestSummary === "string" &&
			Array.isArray(parsedSnap.recentProjects) &&
			typeof parsedSnap.activeLoopsCount === "number"
		) {
			snapshot = {
				capturedAt: parsedSnap.capturedAt,
				digestSummary: parsedSnap.digestSummary,
				recentProjects: parsedSnap.recentProjects.filter((p): p is string => typeof p === "string"),
				activeLoopsCount: parsedSnap.activeLoopsCount,
			};
		}
	} catch {
		snapshot = null;
	}
	return {
		nodeId: row.node_id,
		hostname: row.hostname,
		platform: row.platform,
		capabilities,
		snapshot,
		lastSeenAt: row.last_seen_at,
	};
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

const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function generatePairingCode(length = 8): string {
	// Rejection-free 5-bit extraction from random bytes (40 bits for 8 chars).
	const bytes = randomBytes(length);
	let out = "";
	for (let i = 0; i < length; i++) {
		out += CROCKFORD_BASE32[bytes[i]! & 31]!;
	}
	return out;
}

function normalizePairingCode(raw: string): string {
	return raw
		.trim()
		.toUpperCase()
		.replace(/[\s-]+/g, "");
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export interface BotApiTokenSummary {
	id: string;
	name: string;
	createdAt: number;
	lastUsedAt: number | null;
	revokedAt: number | null;
}

export interface IssuedBotApiToken {
	id: string;
	name: string;
	token: string;
	createdAt: number;
}

interface ApiTokenRow {
	id: string;
	name: string;
	token_hash: string;
	created_at: number;
	last_used_at: number | null;
	revoked_at: number | null;
}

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
	view_card_title: string | null;
	view_card_kind: string | null;
	attachment_count: number;
	first_attachment_name: string | null;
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
		const viewCard: BotMessage["viewCard"] =
			row.has_view_card === 1
				? ({
						kind: (row.view_card_kind ?? "card") as NonNullable<BotMessage["viewCard"]>["kind"],
						title: row.view_card_title ?? "",
					} as BotMessage["viewCard"])
				: null;
		const attCount = Math.max(0, Math.min(999, Math.trunc(Number(row.attachment_count) || 0)));
		const attachments: BotAttachment[] | undefined =
			attCount > 0
				? Array.from({ length: attCount }, (_, idx) => ({
						id: String(idx),
						kind: "file" as const,
						name: idx === 0 ? row.first_attachment_name || "attachment" : "",
						mimeType: "",
						size: 0,
					}))
				: undefined;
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

function normalizeContainerProfile(raw: unknown): BotContainerProfile {
	return raw === "headless" ? "headless" : "desktop";
}

function normalizeContainerCpus(raw: unknown): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	if (raw < 0.5 || raw > 16) return undefined;
	return Math.round(raw * 2) / 2;
}

function normalizeContainerMemoryMb(raw: unknown): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	if (raw < 256 || raw > 32_768) return undefined;
	return Math.round(raw);
}

function parseFallbackModelsJson(raw: string | null | undefined, primaryModel?: string | null): string[] | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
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
		...(row.thinking_level ? { thinkingLevel: row.thinking_level } : {}),
		engine: row.engine,
		status: row.status,
		section: row.section ?? null,
		pinned: row.pinned === 1,
		approvalMode: row.approval_mode ?? "inherit",
		workDir: row.work_dir ?? null,
		actMode: row.act_mode ?? "auto",
		computerEnabled: row.computer_enabled === 1,
		computerTakeover: row.computer_takeover ?? "fallback",
		crossInstance: row.cross_instance === 1,
		approvalTimeoutSec: row.approval_timeout_sec ?? 600,
		containerProfile: normalizeContainerProfile(row.container_profile),
		...(row.container_cpus != null ? { containerCpus: row.container_cpus } : {}),
		...(row.container_memory_mb != null ? { containerMemoryMb: row.container_memory_mb } : {}),
		...(row.daily_budget_usd != null ? { dailyBudgetUsd: row.daily_budget_usd } : {}),
		...(row.max_run_cost_usd != null ? { maxRunCostUsd: row.max_run_cost_usd } : {}),
		...(trustZone ? { trustZone } : {}),
		...(quietHours ? { quietHours } : {}),
		...(autonomyTrack ? { autonomyTrack } : {}),
		...(row.parent_bot_id ? { parentBotId: row.parent_bot_id } : {}),
		...(row.ephemeral === 1 ? { ephemeral: true } : {}),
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
		routineName: row.routine_name ?? null,
		senderBotId: row.sender_bot_id ?? null,
		workRef: row.work_ref ?? null,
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
		...(typeof row.round === "number" ? { round: row.round } : {}),
		...(row.stance ? { stance: row.stance } : {}),
		...(viewCard ? { viewCard } : {}),
		...(attachments ? { attachments } : {}),
		...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
		createdAt: row.created_at,
	};
};

const groupSessionFromRow = (row: GroupSessionRow): BotGroupSession => {
	let participantIds: string[] = [];
	try {
		const parsed: unknown = JSON.parse(row.participant_ids);
		if (Array.isArray(parsed)) participantIds = parsed.filter((x): x is string => typeof x === "string");
	} catch {
		participantIds = [];
	}
	const participantLabels: Record<string, string> = {};
	if (row.participant_labels) {
		try {
			const parsed: unknown = JSON.parse(row.participant_labels);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof v === "string" && v.trim()) participantLabels[k] = v.trim();
				}
			}
		} catch {
			// ignore malformed participant_labels JSON
		}
	}
	let activeSpeakerIds: string[] = [];
	try {
		const parsed: unknown = JSON.parse(row.active_speaker_ids);
		if (Array.isArray(parsed)) activeSpeakerIds = parsed.filter((x): x is string => typeof x === "string");
	} catch {
		activeSpeakerIds = [];
	}
	const passedByRound: Record<number, string[]> = {};
	try {
		const parsed: unknown = JSON.parse(row.passed_by_round);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
				const roundNum = Number(key);
				if (!Number.isFinite(roundNum) || !Array.isArray(value)) continue;
				passedByRound[roundNum] = value.filter((x): x is string => typeof x === "string");
			}
		}
	} catch {
		// ignore malformed passed_by_round JSON
	}
	return {
		id: row.id,
		groupId: row.group_id,
		groupName: row.group_name,
		initiatedByBotId: row.initiated_by_bot_id,
		...(row.owner_bot_id != null ? { ownerBotId: row.owner_bot_id } : {}),
		originRunId: row.origin_run_id,
		topic: row.topic,
		status: row.status,
		currentRound: row.current_round,
		maxRounds: row.max_rounds,
		participantIds,
		...(Object.keys(participantLabels).length > 0 ? { participantLabels } : {}),
		activeSpeakerIds,
		passedByRound,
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
	...(row.handoff_mode === "assign" || row.handoff_mode === "transfer" ? { handoffMode: row.handoff_mode } : {}),
	state: row.state,
	result: row.result,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

function maskWaitWebhookToken(token: string | null): string | null {
	if (!token) return null;
	if (token.length <= 10) return `${token.slice(0, 2)}…${token.slice(-2)}`;
	return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

const agentWaitFromRow = (row: AgentWaitRow): BotAgentWait => ({
	id: row.id,
	botId: row.bot_id,
	groupId: row.group_id,
	originRunId: row.origin_run_id,
	requestSummary: row.request_summary,
	note: row.note,
	wakeSource: row.wake_source,
	routineId: row.routine_id,
	webhookTokenPreview: maskWaitWebhookToken(row.webhook_token),
	status: row.status,
	wakeCount: row.wake_count,
	expiresAt: row.expires_at,
	lastWokenAt: row.last_woken_at,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

function parsePrecheckArgvJson(raw: string | null | undefined): string[] | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		const valid = validatePrecheckArgv(parsed);
		return valid ?? undefined;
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
		...(row.suppress_noop === 1
			? { suppressNoop: true }
			: row.suppress_noop === 0 && row.target_group_id
				? { suppressNoop: false }
				: {}),
		...(row.misfire_policy ? { misfirePolicy: row.misfire_policy } : {}),
		...(row.track ? { track: row.track } : {}),
		...(row.owner_bot_id != null ? { ownerBotId: row.owner_bot_id } : {}),
		...(row.target_group_id != null ? { targetGroupId: row.target_group_id } : {}),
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
		...(row.suppress_noop !== null && row.suppress_noop !== undefined
			? { suppressNoop: row.suppress_noop === 1 }
			: {}),
		...(row.precheck_command !== undefined && row.precheck_command !== null
			? { precheckCommand: row.precheck_command }
			: {}),
		...(precheckArgv ? { precheckArgv } : {}),
		...(row.model !== undefined && row.model !== null ? { model: row.model } : {}),
		...(row.gate_model !== undefined && row.gate_model !== null ? { gateModel: row.gate_model } : {}),
		...(row.misfire_policy != null ? { misfirePolicy: row.misfire_policy } : {}),
		...(row.track != null ? { track: row.track } : {}),
		...(row.target_bot_id != null ? { targetBotId: row.target_bot_id } : {}),
		...(row.target_group_id !== undefined && row.target_group_id !== null
			? { targetGroupId: row.target_group_id === "" ? null : row.target_group_id }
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
	...(row.queue_order != null ? { queueOrder: row.queue_order } : {}),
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

interface McpGrantRow {
	id: string;
	name: string;
	token_hash: string;
	allowed_actions_json: string;
	allowed_bot_ids_json: string;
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

interface McpGrantLogRow {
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

function mcpGrantLogFromRow(row: McpGrantLogRow): BotMcpGrantCallLog {
	return {
		id: row.id,
		grantId: row.grant_id,
		...(row.bot_id != null ? { botId: row.bot_id } : {}),
		action: row.action,
		...(row.tool_name != null ? { toolName: row.tool_name } : {}),
		ok: row.ok === 1,
		...(row.cost_usd != null ? { costUsd: row.cost_usd } : {}),
		...(row.duration_ms != null ? { durationMs: row.duration_ms } : {}),
		...(row.error != null ? { error: row.error } : {}),
		createdAt: row.created_at,
	};
}

const VALID_MCP_GRANT_ACTIONS = new Set<BotMcpGrantAction>([
	"read_status",
	"chat",
	"delegate",
	"memory_read",
	"routines_read",
	"routines_trigger",
	"files_read",
]);

function mcpGrantFromRow(row: McpGrantRow): BotMcpGrant {
	let allowedActions: BotMcpGrantAction[] = [];
	try {
		const parsed: unknown = JSON.parse(row.allowed_actions_json);
		if (Array.isArray(parsed)) {
			allowedActions = parsed.filter(
				(item): item is BotMcpGrantAction =>
					typeof item === "string" && VALID_MCP_GRANT_ACTIONS.has(item as BotMcpGrantAction),
			);
		}
	} catch {
		allowedActions = [];
	}
	let allowedBotIds: string[] = [];
	try {
		const parsed: unknown = JSON.parse(row.allowed_bot_ids_json);
		if (Array.isArray(parsed)) {
			allowedBotIds = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
		}
	} catch {
		allowedBotIds = [];
	}
	return {
		id: row.id,
		name: row.name,
		tokenHash: row.token_hash,
		allowedActions,
		allowedBotIds,
		rateLimitPerHour: row.rate_limit_per_hour,
		maxConcurrent: row.max_concurrent,
		dailyBudgetUsd: row.daily_budget_usd,
		revokedAt: row.revoked_at,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
	};
}

function mcpGrantPublicFromGrant(grant: BotMcpGrant): BotMcpGrantPublic {
	return {
		id: grant.id,
		name: grant.name,
		allowedActions: [...grant.allowedActions],
		allowedBotIds: [...grant.allowedBotIds],
		rateLimitPerHour: grant.rateLimitPerHour,
		maxConcurrent: grant.maxConcurrent,
		dailyBudgetUsd: grant.dailyBudgetUsd,
		revokedAt: grant.revokedAt,
		createdAt: grant.createdAt,
		lastUsedAt: grant.lastUsedAt,
	};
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

export class BotStore implements BotMcpStoreAdapter {
	readonly #dbPath: string;
	readonly #db: Database;
	readonly #memory: BotMemoryEngine;
	readonly #secretEnvelope: LocalSecretEnvelope;
	#queuedLogs: QueuedLogInput[] = [];
	#logFlushTimer: NodeJS.Timeout | null = null;
	#closed = false;

	constructor(dbPath: string) {
		// M9 PRAGMA user_version downgrade guard: MUST run via pure-FS read-only header+WAL inspection
		// BEFORE opening SQLite or toggling WAL so zero bytes, zero locks, and zero `-wal`/`-shm`
		// sidecars are touched when rejecting a newer DB (even on WAL DBs or read-only directories).
		if (dbPath !== ":memory:") {
			const userVersion = readSqliteUserVersion(dbPath);
			if (userVersion !== null && userVersion > BOT_DB_SCHEMA_VERSION) {
				throw new NewerDatabaseSchemaError(userVersion, BOT_DB_SCHEMA_VERSION, dbPath);
			}
		}

		this.#dbPath = dbPath;
		this.#db = new Database(dbPath);
		this.#secretEnvelope = new LocalSecretEnvelope(dbPath, { keyFileName: ".bot-host-store.key" });
		this.#db.exec(
			"PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864; PRAGMA wal_autocheckpoint = 1000;",
		);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS bots (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				avatar TEXT NOT NULL,
				instructions TEXT NOT NULL,
				model TEXT NOT NULL,
				engine TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS messages (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				run_id TEXT,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS messages_bot_idx ON messages(bot_id, created_at);
			CREATE INDEX IF NOT EXISTS messages_bot_recent_idx ON messages(bot_id, created_at DESC);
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
			CREATE INDEX IF NOT EXISTS routines_due_idx ON routines(enabled, next_run_at);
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
			CREATE INDEX IF NOT EXISTS routine_proposals_bot_idx ON routine_proposals(bot_id, created_at);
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
			CREATE INDEX IF NOT EXISTS runs_bot_idx ON runs(bot_id, created_at);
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
			CREATE INDEX IF NOT EXISTS group_messages_recent_idx ON group_messages(group_id, created_at DESC);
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
			CREATE TABLE IF NOT EXISTS routine_executions (
				occurrence_key TEXT PRIMARY KEY,
				routine_id TEXT NOT NULL,
				bot_id TEXT NOT NULL,
				scheduled_for INTEGER NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS routine_exec_bot_idx ON routine_executions(bot_id, created_at);
			CREATE TABLE IF NOT EXISTS bot_memory (
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL,
				scope_id TEXT NOT NULL,
				text TEXT NOT NULL,
				author TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_memory_scope_idx ON bot_memory(scope, scope_id, created_at);
			CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS read_cursors (
				target_key TEXT PRIMARY KEY,
				last_read_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS pairing_codes (
				code_hash TEXT PRIMARY KEY,
				expires_at INTEGER NOT NULL,
				used_at INTEGER,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS api_tokens (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				created_at INTEGER NOT NULL,
				last_used_at INTEGER,
				revoked_at INTEGER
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
			CREATE TABLE IF NOT EXISTS check_backs (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				note TEXT NOT NULL,
				fire_at INTEGER NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				fired_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS bot_check_backs_due_idx ON check_backs(status, fire_at);
			CREATE TABLE IF NOT EXISTS bot_webhooks (
				id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				name TEXT NOT NULL,
				secret TEXT NOT NULL,
				prompt_template TEXT NOT NULL,
				enabled INTEGER NOT NULL DEFAULT 1,
				rate_limit_per_min INTEGER NOT NULL DEFAULT 10,
				last_fired_at INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bot_webhooks_bot_idx ON bot_webhooks(bot_id, created_at DESC);
			CREATE TABLE IF NOT EXISTS webhook_deliveries (
				delivery_key TEXT PRIMARY KEY,
				webhook_id TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS webhook_deliveries_created_idx ON webhook_deliveries(created_at);
			CREATE TABLE IF NOT EXISTS queued_runs (
				run_id TEXT PRIMARY KEY,
				bot_id TEXT NOT NULL,
				prompt TEXT NOT NULL,
				source TEXT NOT NULL,
				routine_name TEXT,
				group_id TEXT,
				thread_id TEXT,
				work_ref TEXT,
				depth INTEGER NOT NULL DEFAULT 0,
				root_key TEXT NOT NULL,
				scheduled_for INTEGER,
				attachments_json TEXT,
				position INTEGER,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS queued_runs_bot_idx ON queued_runs(bot_id, created_at ASC);
			CREATE TABLE IF NOT EXISTS companion_snapshots (
				node_id TEXT PRIMARY KEY,
				hostname TEXT NOT NULL,
				platform TEXT NOT NULL,
				capabilities_json TEXT NOT NULL DEFAULT '[]',
				snapshot_json TEXT NOT NULL DEFAULT '{}',
				last_seen_at TEXT NOT NULL
			);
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
		this.#ensureColumn("bots", "role", "TEXT");
		this.#ensureColumn("bots", "is_main", "INTEGER DEFAULT 0");
		this.#ensureColumn("bots", "avatar_shape", "TEXT");
		this.#ensureColumn("bots", "avatar_color", "TEXT");
		this.#ensureColumn("bots", "section", "TEXT");
		this.#ensureColumn("bots", "pinned", "INTEGER DEFAULT 0");
		this.#ensureColumn("bots", "approval_mode", "TEXT");
		this.#ensureColumn("bots", "work_dir", "TEXT");
		this.#ensureColumn("bots", "act_mode", "TEXT");
		this.#ensureColumn("bots", "computer_enabled", "INTEGER DEFAULT 0");
		this.#ensureColumn("bots", "computer_takeover", "TEXT");
		this.#ensureColumn("bots", "cross_instance", "INTEGER DEFAULT 0");
		this.#ensureColumn("bots", "approval_timeout_sec", "INTEGER");
		this.#ensureColumn("bots", "container_profile", "TEXT DEFAULT 'desktop'");
		this.#ensureColumn("bots", "container_cpus", "REAL");
		this.#ensureColumn("bots", "container_memory_mb", "INTEGER");
		this.#ensureColumn("bots", "daily_budget_usd", "REAL");
		this.#ensureColumn("bots", "max_run_cost_usd", "REAL");
		this.#ensureColumn("bots", "trust_zone", "TEXT DEFAULT 'privileged'");
		this.#ensureColumn("bots", "quiet_hours_json", "TEXT");
		this.#ensureColumn("bots", "autonomy_track", "TEXT DEFAULT 'standard'");
		this.#ensureColumn("bots", "parent_bot_id", "TEXT");
		this.#ensureColumn("bots", "ephemeral", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("bots", "fallback_models_json", "TEXT");
		this.#ensureColumn("bots", "thinking_level", "TEXT");
		this.#ensureColumn("runs", "group_id", "TEXT");
		this.#ensureColumn("runs", "model", "TEXT");
		this.#ensureColumn("runs", "provider", "TEXT");
		this.#ensureColumn("runs", "input_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "output_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cache_read_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cache_write_tokens", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "cost_usd", "REAL DEFAULT 0");
		this.#ensureColumn("runs", "turns", "INTEGER DEFAULT 0");
		this.#ensureColumn("runs", "mcp_grant_id", "TEXT");
		this.#ensureColumn("runs", "source", "TEXT");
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
		this.#ensureColumn("approvals", "expires_at", "INTEGER");
		this.#ensureColumn("approvals", "group_id", "TEXT");
		this.#ensureColumn("approvals", "risk_reason", "TEXT");
		this.#ensureColumn("routine_proposals", "auto_applied", "INTEGER DEFAULT 0");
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
		this.#ensureColumn("check_backs", "suppress_noop", "INTEGER DEFAULT 1");
		this.#ensureColumn("delegations", "summary", "TEXT");
		this.#ensureColumn("delegations", "group_id", "TEXT");
		this.#ensureColumn("delegations", "from_run_id", "TEXT");
		this.#ensureColumn("delegations", "parent_work_ref", "TEXT");
		this.#ensureColumn("delegations", "handoff_mode", "TEXT");
		this.#ensureColumn("delegations", "from_bot_name", "TEXT");
		this.#ensureColumn("delegations", "to_bot_name", "TEXT");
		this.#ensureColumn("delegations", "swarm_batch_id", "TEXT");
		this.#ensureColumn("delegations", "supersedes_work_ref", "TEXT");
		this.#ensureColumn("messages", "source", "TEXT");
		this.#ensureColumn("messages", "routine_name", "TEXT");
		this.#ensureColumn("messages", "sender_bot_id", "TEXT");
		this.#ensureColumn("messages", "work_ref", "TEXT");
		this.#ensureColumn("messages", "view_card_json", "TEXT");
		this.#ensureColumn("routine_executions", "consecutive_failures", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("routine_executions", "run_id", "TEXT");
		this.#ensureColumn("routine_executions", "updated_at", "INTEGER");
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
			CREATE INDEX IF NOT EXISTS bot_threads_bot_idx ON bot_threads(bot_id, archived, updated_at DESC);
			CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(bot_id, thread_id, created_at ASC);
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
		this.#ensureColumn("queued_runs", "suppress_noop", "INTEGER");
		this.#ensureColumn("queued_runs", "thread_id", "TEXT");
		this.#ensureColumn("queued_runs", "position", "INTEGER");
		this.#db.exec(`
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
		`);
		this.#db.exec(
			"CREATE INDEX IF NOT EXISTS group_messages_session_idx ON group_messages(session_id, created_at ASC);",
		);
		this.#db
			.query(
				"UPDATE bot_group_sessions SET status = 'interrupted', active_speaker_ids = '[]', ended_at = ? WHERE status = 'running'",
			)
			.run(Date.now());
		if (!this.getSetting("migration.routine_failures_col_v1")) {
			const rows = this.#db
				.query(
					`SELECT r.id, COALESCE((
						SELECT e.consecutive_failures FROM routine_executions e
						WHERE e.routine_id = r.id AND e.status IN ('succeeded', 'failed')
						ORDER BY COALESCE(e.updated_at, e.created_at) DESC LIMIT 1
					), 0) AS cf FROM routines r`,
				)
				.all() as Array<{ id: string; cf: number }>;
			for (const row of rows) {
				if (row.cf > 0) {
					this.#db.query("UPDATE routines SET consecutive_failures = ? WHERE id = ?").run(row.cf, row.id);
				}
			}
			this.setSetting("migration.routine_failures_col_v1", "1");
		}
		if (!this.getSetting("migration.inherit_default_v1")) {
			this.#db.query("UPDATE bots SET approval_mode = 'inherit' WHERE approval_mode = 'workspace-auto'").run();
			this.setSetting("migration.inherit_default_v1", "1");
		}
		if (!this.getSetting("migration.chief_prompt_v2")) {
			const chiefRows = this.#db
				.query("SELECT id, instructions, autonomy_track FROM bots WHERE is_main = 1")
				.all() as Array<{ id: string; instructions: string; autonomy_track: string | null }>;
			const now = Date.now();
			for (const row of chiefRows) {
				const shouldUpgradePrompt = isLegacyDefaultChiefInstructions(row.instructions);
				const looksChinese = /[\u4e00-\u9fff]/.test(row.instructions);
				const nextInstructions = shouldUpgradePrompt
					? defaultChiefInstructions(looksChinese ? "zh" : "en")
					: row.instructions;
				if (shouldUpgradePrompt || row.autonomy_track !== "executive") {
					this.#db
						.query("UPDATE bots SET instructions = ?, autonomy_track = 'executive', updated_at = ? WHERE id = ?")
						.run(nextInstructions, now, row.id);
				}
			}
			this.setSetting("migration.chief_prompt_v2", "1");
		}
		if (!this.getSetting("migration.chief_prompt_v3")) {
			const chiefRows = this.#db
				.query("SELECT id, instructions, approval_mode, autonomy_track FROM bots WHERE is_main = 1")
				.all() as Array<{
				id: string;
				instructions: string;
				approval_mode: string | null;
				autonomy_track: string | null;
			}>;
			const now = Date.now();
			const wsDefault = this.getWorkspaceSettings().defaultApprovalMode;
			for (const row of chiefRows) {
				const shouldUpgradePrompt = isLegacyDefaultChiefInstructions(row.instructions);
				const looksChinese = /[\u4e00-\u9fff]/.test(row.instructions);
				const nextInstructions = shouldUpgradePrompt
					? defaultChiefInstructions(looksChinese ? "zh" : "en")
					: row.instructions;
				const currentApproval = row.approval_mode ?? "inherit";
				const shouldUpgradeApproval =
					currentApproval === "smart-auto" || (currentApproval === "inherit" && wsDefault === "smart-auto");
				const nextApproval = shouldUpgradeApproval ? "executive-auto" : currentApproval;
				const shouldUpgradeTrack = row.autonomy_track !== "executive";
				if (shouldUpgradePrompt || shouldUpgradeApproval || shouldUpgradeTrack) {
					this.#db
						.query(
							"UPDATE bots SET instructions = ?, approval_mode = ?, autonomy_track = 'executive', updated_at = ? WHERE id = ?",
						)
						.run(nextInstructions, nextApproval, now, row.id);
				}
			}
			this.setSetting("migration.chief_prompt_v3", "1");
		}
		this.#memory = new BotMemoryEngine(createBunSqliteMemoryAdapter(this.#db));
		if (!this.getSetting("migration.memories_fts_v1")) {
			const legacyRows = this.#db
				.query("SELECT scope, scope_id, text, author, created_at FROM bot_memory ORDER BY created_at ASC")
				.all() as Array<{ scope: string; scope_id: string; text: string; author: string; created_at: number }>;
			this.#memory.migrateLegacyRows(
				legacyRows.map(r => ({
					scope: r.scope === "group" ? "group" : "bot",
					scopeId: r.scope_id,
					content: r.text,
					author: r.author,
					createdAt: r.created_at,
				})),
			);
			this.setSetting("migration.memories_fts_v1", "1");
		}
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS mcp_grants (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				allowed_actions_json TEXT NOT NULL,
				allowed_bot_ids_json TEXT NOT NULL,
				rate_limit_per_hour INTEGER NOT NULL DEFAULT 30,
				max_concurrent INTEGER NOT NULL DEFAULT 2,
				daily_budget_usd REAL,
				revoked_at INTEGER,
				created_at INTEGER NOT NULL,
				last_used_at INTEGER
			);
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
			CREATE TABLE IF NOT EXISTS mcp_grant_logs (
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
			CREATE INDEX IF NOT EXISTS idx_mcp_grant_logs_grant_created ON mcp_grant_logs(grant_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_runs_mcp_grant_created ON runs(mcp_grant_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_runs_created_desc ON runs(created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state);
			CREATE INDEX IF NOT EXISTS idx_tool_steps_run_started ON tool_steps(run_id, started_at ASC);
			CREATE INDEX IF NOT EXISTS idx_tool_steps_bot_started_desc ON tool_steps(bot_id, started_at DESC);
			CREATE INDEX IF NOT EXISTS idx_tool_steps_started_desc ON tool_steps(started_at DESC);
			CREATE INDEX IF NOT EXISTS idx_audit_bot_created_desc ON audit(bot_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_audit_created_desc ON audit(created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_approvals_bot_created_desc ON approvals(bot_id, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_approvals_run_state ON approvals(run_id, state);
			CREATE INDEX IF NOT EXISTS idx_approvals_state ON approvals(state);
			CREATE INDEX IF NOT EXISTS idx_delegations_work_ref ON delegations(work_ref);
			CREATE INDEX IF NOT EXISTS idx_delegations_created_desc ON delegations(created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_delegations_state ON delegations(state);
			CREATE INDEX IF NOT EXISTS idx_mcp_idempotency_created ON mcp_idempotency(status, created_at);
		`);
		const uvRow = this.#db.query("PRAGMA user_version").get() as { user_version?: number } | null;
		if ((uvRow?.user_version ?? 0) < BOT_DB_SCHEMA_VERSION) {
			this.#db.exec(`PRAGMA user_version = ${BOT_DB_SCHEMA_VERSION}`);
		}
	}

	#ensureColumn(table: string, column: string, def: string): void {
		const cols = this.#db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
		if (cols.some(col => col.name === column)) return;
		this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
	}

	get dbPath(): string {
		return this.#dbPath;
	}

	walCheckpointTruncate(): { busy: number; log: number; checkpointed: number } | null {
		if (this.#closed || this.#dbPath === ":memory:") return null;
		try {
			const row = this.#db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
				busy?: number;
				log?: number;
				checkpointed?: number;
			} | null;
			try {
				this.#db.exec("PRAGMA optimize;");
			} catch {
				// best-effort query planner maintenance
			}
			return {
				busy: Number(row?.busy ?? 0),
				log: Number(row?.log ?? 0),
				checkpointed: Number(row?.checkpointed ?? 0),
			};
		} catch {
			return null;
		}
	}

	runQuickCheck(): { ok: boolean; messages: string[] } {
		if (this.#closed) return { ok: false, messages: ["Database handle is closed."] };
		try {
			const rows = this.#db.query("PRAGMA quick_check").all() as Array<{ quick_check?: string }>;
			const messages = rows
				.map(r => (typeof r.quick_check === "string" ? r.quick_check.trim() : ""))
				.filter(Boolean);
			const ok = messages.length === 1 && messages[0]?.toLowerCase() === "ok";
			return { ok, messages: messages.length > 0 ? messages : ["unknown"] };
		} catch (err) {
			return { ok: false, messages: [err instanceof Error ? err.message : String(err)] };
		}
	}

	getExternalVaultProviderConfigs(): Partial<Record<BotExternalVaultProviderId, BotExternalVaultProviderConfig>> {
		const raw = this.getSetting("external_vault_providers");
		if (!raw) return {};
		const decrypted = this.#secretEnvelope.decrypt(raw);
		if (!decrypted) return {};
		try {
			const parsed = JSON.parse(decrypted) as Record<string, unknown>;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
			const out: Partial<Record<BotExternalVaultProviderId, BotExternalVaultProviderConfig>> = {};
			for (const id of ["1password", "bitwarden"] as const) {
				const entry = parsed[id];
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
				const rec = entry as Record<string, unknown>;
				out[id] = {
					enabled: rec.enabled === true,
					...(typeof rec.binaryPath === "string" && rec.binaryPath.trim()
						? { binaryPath: rec.binaryPath.trim() }
						: {}),
					...(typeof rec.vault === "string" && rec.vault.trim() ? { vault: rec.vault.trim() } : {}),
					...(typeof rec.sessionToken === "string" && rec.sessionToken.trim()
						? { sessionToken: rec.sessionToken.trim() }
						: {}),
					...(typeof rec.serviceAccountToken === "string" && rec.serviceAccountToken.trim()
						? { serviceAccountToken: rec.serviceAccountToken.trim() }
						: {}),
					...(typeof rec.timeoutMs === "number" && Number.isFinite(rec.timeoutMs)
						? { timeoutMs: Math.max(500, Math.min(30_000, Math.round(rec.timeoutMs))) }
						: {}),
				};
			}
			return out;
		} catch {
			return {};
		}
	}

	setExternalVaultProviderConfig(
		id: BotExternalVaultProviderId,
		config: BotExternalVaultProviderConfig,
	): BotExternalVaultProviderConfig {
		const existingAll = this.getExternalVaultProviderConfigs();
		const prev = existingAll[id];
		const resolveOptionalStr = (
			incoming: string | null | undefined,
			fallback: string | null | undefined,
		): string | undefined => {
			if (incoming === null) return undefined;
			if (typeof incoming === "string") {
				const trimmed = incoming.trim();
				return trimmed || undefined;
			}
			return typeof fallback === "string" && fallback.trim() ? fallback.trim() : undefined;
		};
		const nextBinaryPath = resolveOptionalStr(config.binaryPath, prev?.binaryPath);
		const nextVault = resolveOptionalStr(config.vault, prev?.vault);
		const nextSessionToken = resolveOptionalStr(config.sessionToken, prev?.sessionToken);
		const nextServiceAccountToken = resolveOptionalStr(config.serviceAccountToken, prev?.serviceAccountToken);
		const nextTimeoutMs =
			typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs)
				? Math.max(500, Math.min(30_000, Math.round(config.timeoutMs)))
				: prev?.timeoutMs;
		const normalized: BotExternalVaultProviderConfig = {
			enabled: Boolean(config.enabled),
			...(nextBinaryPath ? { binaryPath: nextBinaryPath } : {}),
			...(nextVault ? { vault: nextVault } : {}),
			...(nextSessionToken ? { sessionToken: nextSessionToken } : {}),
			...(nextServiceAccountToken ? { serviceAccountToken: nextServiceAccountToken } : {}),
			...(nextTimeoutMs !== undefined ? { timeoutMs: nextTimeoutMs } : {}),
		};
		const updatedAll: Partial<Record<BotExternalVaultProviderId, BotExternalVaultProviderConfig>> = {
			...existingAll,
			[id]: normalized,
		};
		this.setSetting("external_vault_providers", this.#secretEnvelope.encrypt(JSON.stringify(updatedAll)));
		return normalized;
	}

	listReferencedAttachmentPaths(botId?: string): Set<string> {
		const paths = new Set<string>();
		const collectJson = (raw: string | null | undefined) => {
			if (!raw) return;
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (!Array.isArray(parsed)) return;
				for (const item of parsed) {
					if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
						const p = (item as { path: string }).path.trim();
						if (p) paths.add(p);
					}
				}
			} catch {
				// ignore malformed attachment JSON
			}
		};
		const dmRows = (
			botId
				? this.#db
						.query("SELECT attachments_json FROM messages WHERE bot_id = ? AND attachments_json IS NOT NULL")
						.all(botId)
				: this.#db.query("SELECT attachments_json FROM messages WHERE attachments_json IS NOT NULL").all()
		) as Array<{ attachments_json: string | null }>;
		for (const row of dmRows) collectJson(row.attachments_json);
		const groupRows = this.#db
			.query("SELECT attachments_json FROM group_messages WHERE attachments_json IS NOT NULL")
			.all() as Array<{ attachments_json: string | null }>;
		for (const row of groupRows) collectJson(row.attachments_json);
		return paths;
	}

	listThreadAttachmentPaths(threadId: string): string[] {
		const rows = this.#db
			.query("SELECT attachments_json FROM messages WHERE thread_id = ? AND attachments_json IS NOT NULL")
			.all(threadId) as Array<{ attachments_json: string | null }>;
		const paths: string[] = [];
		for (const row of rows) {
			if (!row.attachments_json) continue;
			try {
				const parsed = JSON.parse(row.attachments_json) as unknown;
				if (!Array.isArray(parsed)) continue;
				for (const item of parsed) {
					if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
						const p = (item as { path: string }).path.trim();
						if (p) paths.push(p);
					}
				}
			} catch {
				// ignore malformed JSON
			}
		}
		return paths;
	}

	listActiveSessionFiles(): Set<string> {
		const files = new Set<string>();
		const settingRows = this.#db.query("SELECT value FROM settings WHERE key LIKE 'session_file:%'").all() as Array<{
			value: string;
		}>;
		for (const row of settingRows) {
			const trimmed = row.value?.trim();
			if (trimmed) files.add(trimmed);
		}
		const threadRows = this.#db
			.query("SELECT session_file FROM bot_threads WHERE session_file IS NOT NULL")
			.all() as Array<{ session_file: string | null }>;
		for (const row of threadRows) {
			const trimmed = row.session_file?.trim();
			if (trimmed) files.add(trimmed);
		}
		return files;
	}

	countPrunableRecords(
		retainDays = 30,
		now = Date.now(),
	): { agedRuns: number; agedLogs: number; agedAudit: number; agedInvalidatedMemories: number } {
		const cutoff = now - Math.max(1, retainDays) * 24 * 60 * 60_000;
		const agedRuns = Number(
			(
				this.#db
					.query(
						"SELECT COUNT(*) AS cnt FROM runs WHERE state NOT IN ('queued', 'running') AND COALESCE(ended_at, created_at) < ?",
					)
					.get(cutoff) as { cnt: number } | null
			)?.cnt ?? 0,
		);
		const agedLogs = Number(
			(
				this.#db.query("SELECT COUNT(*) AS cnt FROM bot_logs WHERE created_at < ?").get(cutoff) as {
					cnt: number;
				} | null
			)?.cnt ?? 0,
		);
		const agedAudit = Number(
			(
				this.#db.query("SELECT COUNT(*) AS cnt FROM audit WHERE created_at < ?").get(cutoff) as {
					cnt: number;
				} | null
			)?.cnt ?? 0,
		);
		const agedInvalidatedMemories = Number(
			(
				this.#db
					.query("SELECT COUNT(*) AS cnt FROM bot_memories WHERE invalidated_at IS NOT NULL AND updated_at < ?")
					.get(cutoff) as { cnt: number } | null
			)?.cnt ?? 0,
		);
		return { agedRuns, agedLogs, agedAudit, agedInvalidatedMemories };
	}

	close(): void {
		if (this.#closed) return;
		this.flushLogs();
		this.#closed = true;
		this.#db.close();
	}

	getSetting(key: string): string | null {
		if (this.#closed) return null;
		return (
			(this.#db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null)?.value ??
			null
		);
	}

	setSetting(key: string, value: string): void {
		if (this.#closed) return;
		this.#db
			.query("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	deleteSetting(key: string): void {
		if (this.#closed) return;
		this.#db.query("DELETE FROM settings WHERE key = ?").run(key);
	}

	clearBotSessionSettings(botId: string): void {
		this.#db
			.query("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'")
			.run(`session_file:${escapeLikePattern(botId)}:%`);
	}

	hasOtherScopeSessionFile(botId: string, scope: string, sessionFile: string): boolean {
		if (this.#closed || !sessionFile) return false;
		const ownKey = `session_file:${botId}:${scope}`;
		const row = this.#db
			.query("SELECT 1 FROM settings WHERE key LIKE ? ESCAPE '\\' AND key != ? AND value = ? LIMIT 1")
			.get(`session_file:${escapeLikePattern(botId)}:%`, ownKey, sessionFile);
		return Boolean(row);
	}

	/**
	 * Detect a pre-upgrade DM-only remote bot that already completed foreground chat turns
	 * before explicit `session_file:<botId>:chat` persistence existed, and has zero routine,
	 * group, or branch-thread runs (so its `--session-dir` contains exclusively DM history).
	 */
	isPureLegacyDmBot(botId: string): boolean {
		if (this.#closed) return false;
		const hasAnySessionSetting = this.#db
			.query("SELECT 1 FROM settings WHERE key LIKE ? ESCAPE '\\' LIMIT 1")
			.get(`session_file:${escapeLikePattern(botId)}:%`);
		if (hasAnySessionSetting) return false;
		const hasCompletedDmReply = this.#db
			.query(
				"SELECT 1 FROM messages WHERE bot_id = ? AND role = 'assistant' AND run_id IS NOT NULL AND (source IS NULL OR source = 'chat') AND thread_id IS NULL LIMIT 1",
			)
			.get(botId);
		if (!hasCompletedDmReply) return false;
		const hasNonChatRun = this.#db
			.query(
				"SELECT 1 FROM runs WHERE bot_id = ? AND (trigger != 'message' OR routine_id IS NOT NULL OR group_id IS NOT NULL OR thread_id IS NOT NULL) LIMIT 1",
			)
			.get(botId);
		if (hasNonChatRun) return false;
		const hasNonChatMessage = this.#db
			.query(
				"SELECT 1 FROM messages WHERE bot_id = ? AND ((source IS NOT NULL AND source != 'chat') OR thread_id IS NOT NULL) LIMIT 1",
			)
			.get(botId);
		return !hasNonChatMessage;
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
				const settings: BotWorkspaceSettings = { defaultApprovalMode, promptSuggestionsEnabled };
				if (parsed.dailySpendCapUsd === null) {
					settings.dailySpendCapUsd = null;
				} else if (
					typeof parsed.dailySpendCapUsd === "number" &&
					Number.isFinite(parsed.dailySpendCapUsd) &&
					parsed.dailySpendCapUsd >= 0.01
				) {
					settings.dailySpendCapUsd = parsed.dailySpendCapUsd;
				} else if (typeof parsed.dailySpendCapUsd === "number") {
					settings.dailySpendCapUsd = null;
				}
				if (parsed.monthlySpendCapUsd === null) {
					settings.monthlySpendCapUsd = null;
				} else if (
					typeof parsed.monthlySpendCapUsd === "number" &&
					Number.isFinite(parsed.monthlySpendCapUsd) &&
					parsed.monthlySpendCapUsd >= 0.01
				) {
					settings.monthlySpendCapUsd = parsed.monthlySpendCapUsd;
				} else if (typeof parsed.monthlySpendCapUsd === "number") {
					settings.monthlySpendCapUsd = null;
				}
				if (Array.isArray(parsed.budgetAlertThresholds)) {
					const cleanThresholds = parsed.budgetAlertThresholds
						.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100)
						.map(n => Math.round(n));
					if (cleanThresholds.length > 0) {
						settings.budgetAlertThresholds = [...new Set(cleanThresholds)].sort((a, b) => a - b);
					}
				}
				return settings;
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
		const next: BotWorkspaceSettings = {
			defaultApprovalMode: nextMode,
			promptSuggestionsEnabled: nextSuggestions,
		};
		let nextDailyCap = current.dailySpendCapUsd;
		if (patch.dailySpendCapUsd !== undefined) {
			if (patch.dailySpendCapUsd === null) {
				nextDailyCap = null;
			} else if (
				typeof patch.dailySpendCapUsd === "number" &&
				Number.isFinite(patch.dailySpendCapUsd) &&
				patch.dailySpendCapUsd >= 0.01
			) {
				nextDailyCap = patch.dailySpendCapUsd;
			} else {
				throw new Error("dailySpendCapUsd must be at least $0.01 (or null for unlimited).");
			}
		}
		if (nextDailyCap !== undefined) next.dailySpendCapUsd = nextDailyCap;
		let nextMonthlyCap = current.monthlySpendCapUsd;
		if (patch.monthlySpendCapUsd !== undefined) {
			if (patch.monthlySpendCapUsd === null) {
				nextMonthlyCap = null;
			} else if (
				typeof patch.monthlySpendCapUsd === "number" &&
				Number.isFinite(patch.monthlySpendCapUsd) &&
				patch.monthlySpendCapUsd >= 0.01
			) {
				nextMonthlyCap = patch.monthlySpendCapUsd;
			} else {
				throw new Error("monthlySpendCapUsd must be at least $0.01 (or null for unlimited).");
			}
		}
		if (nextMonthlyCap !== undefined) next.monthlySpendCapUsd = nextMonthlyCap;
		const nextThresholds =
			patch.budgetAlertThresholds !== undefined
				? Array.isArray(patch.budgetAlertThresholds)
					? [
							...new Set(
								patch.budgetAlertThresholds
									.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100)
									.map(n => Math.round(n)),
							),
						].sort((a, b) => a - b)
					: current.budgetAlertThresholds
				: current.budgetAlertThresholds;
		if (nextThresholds && nextThresholds.length > 0) next.budgetAlertThresholds = nextThresholds;
		this.setSetting("workspace_settings", JSON.stringify(next));
		return next;
	}

	getExecutiveSettings(): BotExecutiveSettings {
		const defaults = createDefaultExecutiveSettings();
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
				...(typeof parsed.quietHours?.timezone === "string" && parsed.quietHours.timezone.trim()
					? { timezone: parsed.quietHours.timezone.trim() }
					: defaults.quietHours.timezone
						? { timezone: defaults.quietHours.timezone }
						: {}),
			};
			const enabledSources: Record<ActivitySourceId, boolean> = {
				...defaults.activitySources.enabledSources,
				...(parsed.activitySources?.enabledSources ?? {}),
			};
			const excludedPaths = Array.isArray(parsed.activitySources?.excludedPaths)
				? parsed.activitySources.excludedPaths.filter(
						(p): p is string => typeof p === "string" && p.trim().length > 0,
					)
				: [];
			const channels = Array.isArray(parsed.messagingChannels)
				? parsed.messagingChannels.filter(
						(c): c is MessagingChannelConfig =>
							Boolean(c) && typeof c === "object" && typeof c.id === "string" && typeof c.kind === "string",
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
						? Math.max(5, Math.min(1440, Math.round(parsed.heartbeatIntervalMin)))
						: defaults.heartbeatIntervalMin,
				sleepDreamIntervalHours:
					typeof parsed.sleepDreamIntervalHours === "number" && Number.isFinite(parsed.sleepDreamIntervalHours)
						? Math.max(1, Math.min(168, Math.round(parsed.sleepDreamIntervalHours)))
						: defaults.sleepDreamIntervalHours,
				proactiveDailyQuota:
					typeof parsed.proactiveDailyQuota === "number" && Number.isFinite(parsed.proactiveDailyQuota)
						? Math.max(0, Math.min(50, Math.round(parsed.proactiveDailyQuota)))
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
							? Math.max(1, Math.min(90, Math.round(parsed.activitySources.maxScanDays)))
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
				messagingChannels: channels,
				salienceThreshold:
					typeof parsed.salienceThreshold === "number" && Number.isFinite(parsed.salienceThreshold)
						? Math.max(0.1, Math.min(0.95, parsed.salienceThreshold))
						: defaults.salienceThreshold,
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

	getChannelConfigs(): ChannelConfig[] {
		const raw = this.getSetting("executive_channel_configs");
		if (!raw) return [];
		const decrypted = this.#secretEnvelope.decrypt(raw);
		if (!decrypted) return [];
		try {
			const parsed: unknown = JSON.parse(decrypted);
			if (!Array.isArray(parsed)) return [];
			if (!this.#secretEnvelope.isEncrypted(raw)) {
				this.setSetting("executive_channel_configs", this.#secretEnvelope.encrypt(decrypted));
			}
			return parsed as ChannelConfig[];
		} catch {
			return [];
		}
	}

	setChannelConfigs(configs: readonly ChannelConfig[]): void {
		this.setSetting("executive_channel_configs", this.#secretEnvelope.encrypt(JSON.stringify(configs)));
	}

	getChannelManagerState(): Partial<ChannelManagerPersistedState> | null {
		const raw = this.getSetting("executive_channel_state");
		if (!raw) return null;
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			return parsed as Partial<ChannelManagerPersistedState>;
		} catch {
			return null;
		}
	}

	setChannelManagerState(state: ChannelManagerPersistedState): void {
		this.setSetting("executive_channel_state", JSON.stringify(state));
	}

	setSpeculativeWorktreeMeta(branch: string, meta: StoredSpeculativeWorktreeMeta): void {
		const cleanBranch = branch.trim();
		if (!cleanBranch) return;
		this.setSetting(`speculative_worktree:${cleanBranch}`, JSON.stringify({ ...meta, branch: cleanBranch }));
	}

	getSpeculativeWorktreeMeta(branch: string): StoredSpeculativeWorktreeMeta | null {
		const cleanBranch = branch.trim();
		if (!cleanBranch) return null;
		const raw = this.getSetting(`speculative_worktree:${cleanBranch}`);
		if (!raw) return null;
		try {
			const parsed = JSON.parse(raw) as Partial<StoredSpeculativeWorktreeMeta> | null;
			if (
				parsed &&
				typeof parsed === "object" &&
				typeof parsed.worktreePath === "string" &&
				parsed.worktreePath.trim() &&
				typeof parsed.repoCwd === "string" &&
				parsed.repoCwd.trim()
			) {
				return {
					branch: typeof parsed.branch === "string" && parsed.branch.trim() ? parsed.branch.trim() : cleanBranch,
					worktreePath: parsed.worktreePath.trim(),
					repoCwd: parsed.repoCwd.trim(),
					...(typeof parsed.botId === "string" && parsed.botId.trim()
						? { botId: parsed.botId.trim() }
						: parsed.botId === null
							? { botId: null }
							: {}),
					...(typeof parsed.baseHeadSha === "string" || parsed.baseHeadSha === null
						? { baseHeadSha: parsed.baseHeadSha }
						: {}),
					...(typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
						? { createdAt: parsed.createdAt }
						: {}),
				};
			}
		} catch {
			// ignore malformed speculative worktree meta
		}
		return null;
	}

	deleteSpeculativeWorktreeMeta(branch: string): void {
		const cleanBranch = branch.trim();
		if (!cleanBranch) return;
		this.#db.query("DELETE FROM settings WHERE key = ?").run(`speculative_worktree:${cleanBranch}`);
	}

	listSpeculativeWorktreeMetas(): StoredSpeculativeWorktreeMeta[] {
		const rows = this.#db
			.query("SELECT key, value FROM settings WHERE key LIKE 'speculative_worktree:%'")
			.all() as Array<{ key: string; value: string }>;
		const items: StoredSpeculativeWorktreeMeta[] = [];
		for (const row of rows) {
			const fallbackBranch = row.key.slice("speculative_worktree:".length).trim();
			try {
				const parsed = JSON.parse(row.value) as Partial<StoredSpeculativeWorktreeMeta> | null;
				if (
					parsed &&
					typeof parsed === "object" &&
					typeof parsed.worktreePath === "string" &&
					parsed.worktreePath.trim() &&
					typeof parsed.repoCwd === "string" &&
					parsed.repoCwd.trim()
				) {
					const branch =
						typeof parsed.branch === "string" && parsed.branch.trim() ? parsed.branch.trim() : fallbackBranch;
					if (!branch) continue;
					items.push({
						branch,
						worktreePath: parsed.worktreePath.trim(),
						repoCwd: parsed.repoCwd.trim(),
						...(typeof parsed.botId === "string" && parsed.botId.trim()
							? { botId: parsed.botId.trim() }
							: parsed.botId === null
								? { botId: null }
								: {}),
						...(typeof parsed.baseHeadSha === "string" || parsed.baseHeadSha === null
							? { baseHeadSha: parsed.baseHeadSha }
							: {}),
						...(typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
							? { createdAt: parsed.createdAt }
							: {}),
					});
				}
			} catch {
				// ignore malformed speculative worktree meta
			}
		}
		items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
		return items;
	}

	setExecutiveSettings(patch: UpdateExecutiveSettingsInput): BotExecutiveSettings {
		return this.updateExecutiveSettings(patch);
	}

	updateExecutiveSettings(patch: UpdateExecutiveSettingsInput): BotExecutiveSettings {
		const current = this.getExecutiveSettings();
		let nextTimezone = current.quietHours.timezone;
		if (patch.quietHours?.timezone !== undefined) {
			const trimmedTz = patch.quietHours.timezone.trim();
			if (!trimmedTz) {
				nextTimezone = undefined;
			} else {
				if (!isValidTimeZone(trimmedTz)) {
					throw new Error(
						`Invalid timezone "${trimmedTz}". Expected a valid IANA timezone (e.g. "UTC", "Asia/Shanghai").`,
					);
				}
				nextTimezone = trimmedTz;
			}
		}
		const nextQuietHours: BotQuietHours = {
			enabled: patch.quietHours?.enabled ?? current.quietHours.enabled,
			startHour:
				typeof patch.quietHours?.startHour === "number" && Number.isFinite(patch.quietHours.startHour)
					? Math.max(0, Math.min(23, Math.floor(patch.quietHours.startHour)))
					: current.quietHours.startHour,
			endHour:
				typeof patch.quietHours?.endHour === "number" && Number.isFinite(patch.quietHours.endHour)
					? Math.max(0, Math.min(23, Math.floor(patch.quietHours.endHour)))
					: current.quietHours.endHour,
			...(nextTimezone ? { timezone: nextTimezone } : {}),
		};
		const quietHoursChannel = nextQuietHours.enabled
			? {
					enabled: true,
					start: `${String(nextQuietHours.startHour).padStart(2, "0")}:00`,
					end: `${String(nextQuietHours.endHour).padStart(2, "0")}:00`,
					...(nextQuietHours.timezone ? { timeZone: nextQuietHours.timezone } : {}),
				}
			: undefined;

		const rawChannelConfigs = this.getSetting("executive_channel_configs");
		const hasUnreadableChannelConfigs =
			rawChannelConfigs !== null && this.#secretEnvelope.hasUnreadableCiphertext(rawChannelConfigs);
		let nextPublicChannels: MessagingChannelConfig[] = current.messagingChannels;
		if (Array.isArray(patch.messagingChannels)) {
			const existingLive = new Map(
				(hasUnreadableChannelConfigs ? [] : this.getChannelConfigs()).map(c => [c.id, c]),
			);
			const existingPublic = new Map(current.messagingChannels.map(c => [c.id, c]));
			const nextLive: ChannelConfig[] = [];
			const sanitizedPublic: MessagingChannelConfig[] = [];
			let preserveUnreadableBlob = false;
			const now = Date.now();
			for (const ch of patch.messagingChannels) {
				if (!ch || typeof ch.id !== "string" || !ch.id.trim()) continue;
				const id = ch.id.trim();
				const prev = existingLive.get(id);
				const prevPub = existingPublic.get(id);
				const name = typeof ch.name === "string" && ch.name.trim() ? ch.name.trim() : id;
				const enabled = Boolean(ch.enabled);
				const deliverTiers =
					ch.deliverTiers === null
						? undefined
						: ch.deliverTiers !== undefined
							? sanitizeDeliverTiers(ch.deliverTiers)
							: (prev?.deliverTiers ?? prevPub?.deliverTiers);
				const allowApprovals =
					typeof ch.allowApprovals === "boolean"
						? ch.allowApprovals
						: (prev?.allowApprovals ?? prevPub?.allowApprovals);
				const allowInboundCommands =
					typeof ch.allowInboundCommands === "boolean"
						? ch.allowInboundCommands
						: (prev?.allowInboundCommands ?? prevPub?.allowInboundCommands);
				const sanitizeStringIds = (raw: unknown): string[] | undefined => {
					if (!Array.isArray(raw)) return undefined;
					const clean = [
						...new Set(
							raw
								.filter((s): s is string => typeof s === "string")
								.map(s => s.trim())
								.filter(Boolean),
						),
					];
					return clean.length > 0 ? clean : undefined;
				};
				const validEventTypes = new Set(["briefing", "approval", "human_request"]);
				// UX-C02: Respect explicit clear sentinels ([], null, "") instead of snapping back to prev.
				const botIds =
					ch.botIds === null
						? undefined
						: ch.botIds !== undefined
							? sanitizeStringIds(ch.botIds)
							: (prev?.botIds ?? prevPub?.botIds);
				const groupIds =
					ch.groupIds === null
						? undefined
						: ch.groupIds !== undefined
							? sanitizeStringIds(ch.groupIds)
							: (prev?.groupIds ?? prevPub?.groupIds);
				const sanitizeEventTypes = (raw: unknown): Array<"briefing" | "approval" | "human_request"> | undefined => {
					if (!Array.isArray(raw)) return undefined;
					const filtered = [
						...new Set(
							raw.filter(
								(e): e is "briefing" | "approval" | "human_request" =>
									typeof e === "string" && validEventTypes.has(e),
							),
						),
					];
					return filtered.length > 0 ? filtered : undefined;
				};
				const eventTypes =
					ch.eventTypes === null
						? undefined
						: ch.eventTypes !== undefined
							? sanitizeEventTypes(ch.eventTypes)
							: sanitizeEventTypes(prev?.eventTypes ?? prevPub?.eventTypes);
				const sanitizeMinTier = (raw: unknown): "digest" | "proactive" | "urgent" | undefined =>
					raw === "digest" || raw === "proactive" || raw === "urgent" ? raw : undefined;
				const minTier =
					ch.minTier === null || ch.minTier === ""
						? undefined
						: ch.minTier !== undefined
							? sanitizeMinTier(ch.minTier)
							: sanitizeMinTier(prev?.minTier ?? prevPub?.minTier);
				const sharedPolicy = {
					...(deliverTiers !== undefined ? { deliverTiers } : {}),
					...(botIds && botIds.length > 0 ? { botIds } : {}),
					...(groupIds && groupIds.length > 0 ? { groupIds } : {}),
					...(eventTypes && eventTypes.length > 0 ? { eventTypes } : {}),
					...(minTier ? { minTier } : {}),
					...(allowApprovals !== undefined ? { allowApprovals } : {}),
					...(allowInboundCommands !== undefined ? { allowInboundCommands } : {}),
				};

				if (ch.kind === "telegram") {
					const prevTg = prev && prev.kind === "telegram" ? prev : undefined;
					const botToken =
						typeof ch.botToken === "string" && ch.botToken.trim() ? ch.botToken.trim() : (prevTg?.botToken ?? "");
					if (hasUnreadableChannelConfigs && !botToken && prevPub?.botTokenConfigured) {
						preserveUnreadableBlob = true;
					}
					let allowedChatIds: string[];
					if (Array.isArray(ch.allowedChatIds)) {
						allowedChatIds = [
							...new Set(
								ch.allowedChatIds
									.flatMap(s => String(s).split(/[,\n]+/))
									.map(s => s.trim())
									.filter(Boolean),
							),
						];
					} else if (typeof ch.chatId === "string") {
						const split = [
							...new Set(
								ch.chatId
									.split(/[,\n]+/)
									.map(s => s.trim())
									.filter(Boolean),
							),
						];
						allowedChatIds = split.length > 0 ? split : ch.chatId === "" ? [] : (prevTg?.allowedChatIds ?? []);
					} else if (ch.chatId === null) {
						allowedChatIds = [];
					} else {
						allowedChatIds = prevTg?.allowedChatIds ?? [];
					}
					if (botToken) {
						nextLive.push({
							id,
							name,
							kind: "telegram",
							enabled,
							botToken,
							allowedChatIds,
							...sharedPolicy,
							...(quietHoursChannel ? { quietHours: quietHoursChannel } : {}),
						});
					}
					sanitizedPublic.push({
						id,
						kind: "telegram",
						name,
						enabled,
						botTokenConfigured: Boolean(botToken || (hasUnreadableChannelConfigs && prevPub?.botTokenConfigured)),
						chatId: allowedChatIds.join(",") || null,
						...sharedPolicy,
						updatedAt: now,
					});
				} else if (ch.kind === "feishu" || ch.kind === "discord" || ch.kind === "slack" || ch.kind === "webhook") {
					const prevWh = prev && prev.kind === ch.kind ? prev : undefined;
					const prevHeaders = prevWh && prevWh.kind !== "feishu" ? prevWh.headers : undefined;
					const webhookUrl =
						typeof ch.webhookUrl === "string" && ch.webhookUrl.trim()
							? ch.webhookUrl.trim()
							: (prevWh?.webhookUrl ?? "");
					const signingSecret =
						typeof ch.signingSecret === "string" && ch.signingSecret.trim()
							? ch.signingSecret.trim()
							: prevWh?.signingSecret;
					const headers =
						ch.headers === null
							? undefined
							: ch.headers !== undefined
								? sanitizeChannelHeaders(ch.headers)
								: prevHeaders;
					const allowedChannelIds =
						ch.allowedChannelIds === null
							? undefined
							: ch.allowedChannelIds !== undefined
								? sanitizeStringIds(ch.allowedChannelIds)
								: prevWh && prevWh.kind !== "webhook"
									? prevWh.allowedChannelIds
									: prevPub?.allowedChannelIds;
					const allowedUserIds =
						ch.allowedUserIds === null
							? undefined
							: ch.allowedUserIds !== undefined
								? sanitizeStringIds(ch.allowedUserIds)
								: prevWh && prevWh.kind !== "webhook"
									? prevWh.allowedUserIds
									: prevPub?.allowedUserIds;

					if (ch.kind === "feishu") {
						const prevFeishu = prevWh as FeishuChannelConfig | undefined;
						const mode: "webhook" | "ws" =
							ch.mode === "ws"
								? "ws"
								: ch.mode === "webhook"
									? "webhook"
									: prevFeishu?.mode === "ws" || prevPub?.mode === "ws"
										? "ws"
										: "webhook";
						const appId =
							typeof ch.appId === "string" && ch.appId.trim()
								? ch.appId.trim()
								: ch.appId === "" || ch.appId === null
									? ""
									: (prevFeishu?.appId ?? prevPub?.appId ?? "");
						const appSecret =
							typeof ch.appSecret === "string" && ch.appSecret.trim()
								? ch.appSecret.trim()
								: prevFeishu?.appSecret;
						const domain: "feishu" | "lark" =
							ch.domain === "lark"
								? "lark"
								: ch.domain === "feishu"
									? "feishu"
									: (prevFeishu?.domain ?? prevPub?.domain ?? "feishu");
						if (
							hasUnreadableChannelConfigs &&
							((!signingSecret && prevPub?.botTokenConfigured) || (!appSecret && prevPub?.appSecretConfigured))
						) {
							preserveUnreadableBlob = true;
						}
						if ((mode === "ws" && appId && appSecret) || webhookUrl) {
							nextLive.push({
								id,
								name,
								kind: "feishu",
								enabled,
								mode,
								...(webhookUrl ? { webhookUrl } : {}),
								...(signingSecret ? { signingSecret } : {}),
								...(appId ? { appId } : {}),
								...(appSecret ? { appSecret } : {}),
								domain,
								...(allowedChannelIds && allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
								...(allowedUserIds && allowedUserIds.length > 0 ? { allowedUserIds } : {}),
								...sharedPolicy,
								...(quietHoursChannel ? { quietHours: quietHoursChannel } : {}),
							});
						}
						sanitizedPublic.push({
							id,
							kind: "feishu",
							name,
							enabled,
							mode,
							botTokenConfigured: Boolean(
								signingSecret || (hasUnreadableChannelConfigs && prevPub?.botTokenConfigured),
							),
							appId: appId || null,
							appSecretConfigured: Boolean(
								appSecret || (hasUnreadableChannelConfigs && prevPub?.appSecretConfigured),
							),
							domain,
							webhookUrl: webhookUrl || null,
							...(allowedChannelIds && allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
							...(allowedUserIds && allowedUserIds.length > 0 ? { allowedUserIds } : {}),
							...sharedPolicy,
							updatedAt: now,
						});
					} else if (ch.kind === "discord") {
						const prevDiscord = prevWh as DiscordChannelConfig | undefined;
						const mode: "webhook" | "gateway" =
							ch.mode === "gateway"
								? "gateway"
								: ch.mode === "webhook"
									? "webhook"
									: prevDiscord?.mode === "gateway" || prevPub?.mode === "gateway"
										? "gateway"
										: "webhook";
						const botToken =
							typeof ch.botToken === "string" && ch.botToken.trim() ? ch.botToken.trim() : prevDiscord?.botToken;
						const intents =
							ch.intents === null
								? undefined
								: ch.intents !== undefined
									? typeof ch.intents === "number" && Number.isFinite(ch.intents) && ch.intents >= 0
										? Math.floor(ch.intents)
										: undefined
									: (prevDiscord?.intents ?? prevPub?.intents);
						if (hasUnreadableChannelConfigs && !botToken && !signingSecret && prevPub?.botTokenConfigured) {
							preserveUnreadableBlob = true;
						}
						if ((mode === "gateway" && botToken) || webhookUrl) {
							nextLive.push({
								id,
								name,
								kind: "discord",
								enabled,
								mode,
								...(webhookUrl ? { webhookUrl } : {}),
								...(signingSecret ? { signingSecret } : {}),
								...(botToken ? { botToken } : {}),
								...(headers ? { headers } : {}),
								...(allowedChannelIds && allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
								...(allowedUserIds && allowedUserIds.length > 0 ? { allowedUserIds } : {}),
								...(intents !== undefined ? { intents } : {}),
								...sharedPolicy,
								...(quietHoursChannel ? { quietHours: quietHoursChannel } : {}),
							});
						}
						sanitizedPublic.push({
							id,
							kind: "discord",
							name,
							enabled,
							mode,
							botTokenConfigured: Boolean(
								(mode === "gateway" ? botToken : signingSecret || botToken) ||
									(hasUnreadableChannelConfigs && prevPub?.botTokenConfigured),
							),
							webhookUrl: webhookUrl || null,
							...(allowedChannelIds && allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
							...(allowedUserIds && allowedUserIds.length > 0 ? { allowedUserIds } : {}),
							...(intents !== undefined ? { intents } : {}),
							...sharedPolicy,
							updatedAt: now,
						});
					} else if (ch.kind === "slack") {
						const prevSlack = prevWh as SlackChannelConfig | undefined;
						const mode: "webhook" | "socket" =
							ch.mode === "socket"
								? "socket"
								: ch.mode === "webhook"
									? "webhook"
									: prevSlack?.mode === "socket" || prevPub?.mode === "socket"
										? "socket"
										: "webhook";
						const appToken =
							typeof ch.appToken === "string" && ch.appToken.trim() ? ch.appToken.trim() : prevSlack?.appToken;
						const botToken =
							typeof ch.botToken === "string" && ch.botToken.trim() ? ch.botToken.trim() : prevSlack?.botToken;
						if (
							hasUnreadableChannelConfigs &&
							((!botToken && !signingSecret && prevPub?.botTokenConfigured) ||
								(!appToken && prevPub?.appTokenConfigured))
						) {
							preserveUnreadableBlob = true;
						}
						if ((mode === "socket" && appToken && botToken) || webhookUrl) {
							nextLive.push({
								id,
								name,
								kind: "slack",
								enabled,
								mode,
								...(webhookUrl ? { webhookUrl } : {}),
								...(signingSecret ? { signingSecret } : {}),
								...(appToken ? { appToken } : {}),
								...(botToken ? { botToken } : {}),
								...(headers ? { headers } : {}),
								...(allowedChannelIds && allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
								...(allowedUserIds && allowedUserIds.length > 0 ? { allowedUserIds } : {}),
								...sharedPolicy,
								...(quietHoursChannel ? { quietHours: quietHoursChannel } : {}),
							});
						}
						sanitizedPublic.push({
							id,
							kind: "slack",
							name,
							enabled,
							mode,
							botTokenConfigured: Boolean(
								(mode === "socket" ? botToken : signingSecret || botToken) ||
									(hasUnreadableChannelConfigs && prevPub?.botTokenConfigured),
							),
							appTokenConfigured: Boolean(
								appToken || (hasUnreadableChannelConfigs && prevPub?.appTokenConfigured),
							),
							webhookUrl: webhookUrl || null,
							...(allowedChannelIds && allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
							...(allowedUserIds && allowedUserIds.length > 0 ? { allowedUserIds } : {}),
							...sharedPolicy,
							updatedAt: now,
						});
					} else {
						if (hasUnreadableChannelConfigs && !signingSecret && prevPub?.botTokenConfigured) {
							preserveUnreadableBlob = true;
						}
						const mode: MessagingChannelMode = "webhook";
						if (webhookUrl) {
							nextLive.push({
								id,
								name,
								kind: "webhook",
								enabled,
								mode,
								webhookUrl,
								...(signingSecret ? { signingSecret } : {}),
								...(headers ? { headers } : {}),
								...sharedPolicy,
								...(quietHoursChannel ? { quietHours: quietHoursChannel } : {}),
							});
						}
						sanitizedPublic.push({
							id,
							kind: "webhook",
							name,
							enabled,
							mode,
							botTokenConfigured: Boolean(
								signingSecret || (hasUnreadableChannelConfigs && prevPub?.botTokenConfigured),
							),
							webhookUrl: webhookUrl || null,
							...sharedPolicy,
							updatedAt: now,
						});
					}
				}
			}
			if (!preserveUnreadableBlob) {
				this.setChannelConfigs(nextLive);
			}
			nextPublicChannels = sanitizedPublic;
		} else if (patch.quietHours !== undefined && !hasUnreadableChannelConfigs) {
			const updatedLive = this.getChannelConfigs().map(cfg => ({
				...cfg,
				...(quietHoursChannel ? { quietHours: quietHoursChannel } : { quietHours: undefined }),
			}));
			this.setChannelConfigs(updatedLive);
		}

		const next: BotExecutiveSettings = {
			enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
			autonomyTrack:
				patch.autonomyTrack === "standard" || patch.autonomyTrack === "executive"
					? patch.autonomyTrack
					: current.autonomyTrack,
			quietHours: nextQuietHours,
			heartbeatIntervalMin:
				typeof patch.heartbeatIntervalMin === "number" && Number.isFinite(patch.heartbeatIntervalMin)
					? Math.max(5, Math.min(1440, Math.round(patch.heartbeatIntervalMin)))
					: current.heartbeatIntervalMin,
			sleepDreamIntervalHours:
				typeof patch.sleepDreamIntervalHours === "number" && Number.isFinite(patch.sleepDreamIntervalHours)
					? Math.max(1, Math.min(168, Math.round(patch.sleepDreamIntervalHours)))
					: current.sleepDreamIntervalHours,
			proactiveDailyQuota:
				typeof patch.proactiveDailyQuota === "number" && Number.isFinite(patch.proactiveDailyQuota)
					? Math.max(0, Math.min(50, Math.round(patch.proactiveDailyQuota)))
					: current.proactiveDailyQuota,
			allowSpeculativeWorktrees:
				typeof patch.allowSpeculativeWorktrees === "boolean"
					? patch.allowSpeculativeWorktrees
					: current.allowSpeculativeWorktrees,
			deferExternalWritesToInbox:
				typeof patch.deferExternalWritesToInbox === "boolean"
					? patch.deferExternalWritesToInbox
					: current.deferExternalWritesToInbox,
			enableVoiceBriefing:
				typeof patch.enableVoiceBriefing === "boolean" ? patch.enableVoiceBriefing : current.enableVoiceBriefing,
			activitySources: {
				enabledSources: {
					...current.activitySources.enabledSources,
					...(patch.activitySources?.enabledSources ?? {}),
				},
				excludedPaths: Array.isArray(patch.activitySources?.excludedPaths)
					? patch.activitySources.excludedPaths.filter(
							(p): p is string => typeof p === "string" && p.trim().length > 0,
						)
					: current.activitySources.excludedPaths,
				maxScanDays:
					typeof patch.activitySources?.maxScanDays === "number" &&
					Number.isFinite(patch.activitySources.maxScanDays)
						? Math.max(1, Math.min(90, Math.round(patch.activitySources.maxScanDays)))
						: current.activitySources.maxScanDays,
				screenpipeMcpServer:
					patch.activitySources?.screenpipeMcpServer !== undefined
						? patch.activitySources.screenpipeMcpServer
						: current.activitySources.screenpipeMcpServer,
				activityWatchMcpServer:
					patch.activitySources?.activityWatchMcpServer !== undefined
						? patch.activitySources.activityWatchMcpServer
						: current.activitySources.activityWatchMcpServer,
			},
			messagingChannels: nextPublicChannels,
			salienceThreshold:
				typeof patch.salienceThreshold === "number" && Number.isFinite(patch.salienceThreshold)
					? Math.max(0.1, Math.min(0.95, patch.salienceThreshold))
					: current.salienceThreshold,
			shadowAdvisorEnabled:
				typeof patch.shadowAdvisorEnabled === "boolean"
					? patch.shadowAdvisorEnabled
					: (current.shadowAdvisorEnabled ?? true),
			shadowAdvisorMaxRounds:
				typeof patch.shadowAdvisorMaxRounds === "number" && Number.isFinite(patch.shadowAdvisorMaxRounds)
					? Math.max(0, Math.min(3, Math.floor(patch.shadowAdvisorMaxRounds)))
					: (current.shadowAdvisorMaxRounds ?? 2),
		};
		this.setSetting("executive_settings", JSON.stringify(next));
		return next;
	}

	/**
	 * Idempotently create, enable/pause, and update intervals/timezones for Chief's 4 executive
	 * background tracks (T1 Heartbeat, T2 Sleep-Dream, T3 Proactive Execution, T4 Weekly Evolution).
	 */
	syncChiefExecutiveRoutines(
		botId: string,
		settings: BotExecutiveSettings = this.getExecutiveSettings(),
		now = Date.now(),
		options?: { forceEnable?: boolean },
	): BotRoutine[] {
		const bot = this.getBot(botId);
		if (!bot) throw new Error(`Bot "${botId}" not found.`);
		const rawTz = settings.quietHours.timezone?.trim() || "";
		const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		const tz = rawTz && isValidTimeZone(rawTz) ? rawTz : isValidTimeZone(systemTz) ? systemTz : "UTC";
		const shouldEnable = settings.enabled && settings.autonomyTrack !== "standard";
		const existing = this.listRoutines(botId);
		const byTrack = new Map<BotRoutineTrack, BotRoutine>();
		for (const r of existing) {
			if (r.track && !byTrack.has(r.track)) byTrack.set(r.track, r);
		}
		const specs: Array<{
			track: Exclude<BotRoutineTrack, "custom">;
			name: string;
			prompt: string;
			schedule: TaskSchedule;
		}> = [
			{
				track: "heartbeat",
				name: "T1 Subconscious Heartbeat Patrol",
				prompt:
					"Check incremental cross-tool activity (`user_activity_digest` / `local_activity_query`), review due `open_loop` items, and check finished async work. Record meaningful insights in `inner_thought`. If nothing genuinely new needs action, reply [HEARTBEAT_OK].",
				schedule: { kind: "interval", everyMs: settings.heartbeatIntervalMin * 60_000, anchor: now },
			},
			{
				track: "sleep_dream",
				name: "T2 Sleep-Time Compute & Auto-Dream",
				prompt:
					"Run a deep consolidation cycle: digest cross-tool deltas, supersede contradicted memories, create A-MEM links, distill MEMORY.md (<=200 lines) & USER.md, pre-reason active technical themes into SLEEP_PRECOMPUTE.md, and sync durable insights.",
				schedule: { kind: "interval", everyMs: settings.sleepDreamIntervalHours * 60 * 60_000, anchor: now },
			},
			{
				track: "proactive_exec",
				name: "T3 Proactive Execution & Daily Pulse",
				prompt:
					"Triage pending `inner_thought` candidates and due `open_loop` items using learned topic weights. Dispatch quarantined researcher or speculative worktree prototyper sub-bots on 1-2 highest-ROI opportunities, and deliver verified results via `deliver_briefing`.",
				schedule: { kind: "cron", expr: "0 9 * * *", tz },
			},
			{
				track: "weekly_evolution",
				name: "T4 Weekly Self-Evolution & Living Mirror",
				prompt:
					"Review weekly feedback signals, skill effectiveness stats, and routine noise. Save reusable skills, tune noisy routines, archive stale open loops, write a weekly reflection in `reflections/`, and deliver a Living Mirror briefing comparing USER.md goals against observed activity.",
				schedule: { kind: "cron", expr: "0 10 * * 0", tz },
			},
		];
		const result: BotRoutine[] = [];
		for (const spec of specs) {
			const found = byTrack.get(spec.track);
			if (!found) {
				const nextRunAt = shouldEnable ? nextFireAfter(spec.schedule, now) : null;
				const created = this.createRoutine(
					{
						botId,
						name: spec.name,
						prompt: spec.prompt,
						schedule: spec.schedule,
						enabled: shouldEnable,
						mode: "heartbeat",
						suppressNoop: true,
						misfirePolicy: "skip",
						track: spec.track,
						ownerBotId: botId,
					},
					nextRunAt,
				);
				result.push(created);
				continue;
			}
			let nextSchedule = found.schedule;
			let scheduleChanged = false;
			if (spec.schedule.kind === "interval") {
				if (found.schedule.kind !== "interval" || found.schedule.everyMs !== spec.schedule.everyMs) {
					nextSchedule = {
						kind: "interval",
						everyMs: spec.schedule.everyMs,
						anchor: found.schedule.kind === "interval" ? found.schedule.anchor : now,
					};
					scheduleChanged = true;
				}
			} else if (spec.schedule.kind === "cron") {
				if (found.schedule.kind !== "cron") {
					nextSchedule = spec.schedule;
					scheduleChanged = true;
				} else if ((found.schedule.tz ?? "") !== (spec.schedule.tz ?? "")) {
					nextSchedule = { ...found.schedule, tz: spec.schedule.tz };
					scheduleChanged = true;
				}
			}
			const allowReenable = options?.forceEnable === true;
			if (shouldEnable && !found.enabled && !allowReenable) {
				if (scheduleChanged) {
					const updated = this.updateRoutine(found.id, { schedule: nextSchedule, nextRunAt: null }) ?? found;
					result.push(updated);
				} else {
					result.push(found);
				}
				continue;
			}
			const enabledChanged = found.enabled !== shouldEnable;
			const needsNextRun = shouldEnable && found.nextRunAt === null;
			if (scheduleChanged || enabledChanged || needsNextRun) {
				const nextRunAt = shouldEnable ? nextFireAfter(nextSchedule, now) : null;
				let updated =
					this.updateRoutine(found.id, {
						...(scheduleChanged ? { schedule: nextSchedule } : {}),
						enabled: shouldEnable,
						nextRunAt,
					}) ?? found;
				if (shouldEnable && !found.enabled) {
					this.resetRoutineFailures(updated.id, now);
					updated = this.getRoutine(updated.id) ?? updated;
				}
				result.push(updated);
			} else {
				result.push(found);
			}
		}
		return result;
	}

	/**
	 * Explicit idempotent helper to bootstrap the 4 Chief executive background track routines
	 * (T1 Heartbeat, T2 Sleep-Dream, T3 Proactive Execution, T4 Weekly Evolution).
	 * Kept separate from `ensureChiefBot()` so existing tests expecting 0 initial routines stay green.
	 */
	ensureChiefExecutiveRoutines(botId: string, now = Date.now()): BotRoutine[] {
		return this.syncChiefExecutiveRoutines(botId, this.getExecutiveSettings(), now);
	}

	ensureChiefBot(lang?: string): BotProfile {
		const existing = this.listBots().find(bot => bot.isMain);
		if (existing) return existing;
		const effectiveLang = lang ?? resolveHostDefaultLanguage();
		const chief = this.createBot({
			name: "Chief",
			role: "Chief of Staff",
			isMain: true,
			avatar: "CH",
			avatarShape: "shield",
			avatarColor: "#4F7DF3",
			instructions: defaultChiefInstructions(effectiveLang),
			model: "",
			approvalMode: "executive-auto",
			autonomyTrack: "executive",
			actMode: "auto",
			computerEnabled: false,
			computerTakeover: "fallback",
			crossInstance: false,
			containerProfile: "headless",
		});
		this.addMessage(chief.id, "assistant", defaultChiefWelcomeMessage(effectiveLang, "remote"), null);
		return chief;
	}

	#hydrateBotThinkingLevel(bot: BotProfile): BotProfile {
		if (bot.thinkingLevel) return bot;
		const legacy = this.getSetting(`bot_thinking_level:${bot.id}`)?.trim();
		if (legacy) {
			return { ...bot, thinkingLevel: legacy };
		}
		return bot;
	}

	listBots(): BotProfile[] {
		return (this.#db.query("SELECT * FROM bots ORDER BY is_main DESC, created_at ASC").all() as BotRow[]).map(row =>
			this.#hydrateBotThinkingLevel(botFromRow(row)),
		);
	}

	getBot(id: string): BotProfile | null {
		const row = this.#db.query("SELECT * FROM bots WHERE id = ?").get(id) as BotRow | null;
		return row ? this.#hydrateBotThinkingLevel(botFromRow(row)) : null;
	}

	createBot(input: CreateBotInput): BotProfile {
		const now = Date.now();
		const approvalTimeoutSec =
			typeof input.approvalTimeoutSec === "number" &&
			Number.isFinite(input.approvalTimeoutSec) &&
			input.approvalTimeoutSec > 0
				? Math.max(30, Math.min(86_400, Math.round(input.approvalTimeoutSec)))
				: 600;
		const containerProfile =
			input.containerProfile !== undefined
				? normalizeContainerProfile(input.containerProfile)
				: input.computerEnabled === true
					? "desktop"
					: "headless";
		const containerCpus = normalizeContainerCpus(input.containerCpus);
		const containerMemoryMb = normalizeContainerMemoryMb(input.containerMemoryMb);
		const model = input.model?.trim() ?? "";
		const fallbackModels = normalizeFallbackModels(input.fallbackModels, model);
		const thinkingLevel =
			typeof input.thinkingLevel === "string" && input.thinkingLevel.trim() ? input.thinkingLevel.trim() : null;
		const bot: BotProfile = {
			id: randomUUID(),
			name: input.name.trim() || "Bot",
			avatar: input.avatar?.trim() || "bot",
			role: input.role?.trim().slice(0, 48) || undefined,
			isMain: input.isMain === true,
			avatarShape: input.avatarShape?.trim() || undefined,
			avatarColor: input.avatarColor?.trim() || undefined,
			instructions: input.instructions?.trim() ?? "",
			model,
			...(fallbackModels.length > 0 ? { fallbackModels } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			engine: input.engine ?? "omp",
			status: "provisioning",
			section: input.section ?? null,
			pinned: input.pinned === true,
			approvalMode: input.approvalMode ?? "inherit",
			workDir: input.workDir ?? null,
			actMode: input.actMode ?? "auto",
			computerEnabled: containerProfile === "headless" ? false : input.computerEnabled === true,
			computerTakeover: input.computerTakeover ?? "fallback",
			crossInstance: input.crossInstance === true,
			approvalTimeoutSec,
			containerProfile,
			...(containerCpus !== undefined ? { containerCpus } : {}),
			...(containerMemoryMb !== undefined ? { containerMemoryMb } : {}),
			...(typeof input.dailyBudgetUsd === "number" &&
			Number.isFinite(input.dailyBudgetUsd) &&
			input.dailyBudgetUsd > 0
				? { dailyBudgetUsd: input.dailyBudgetUsd }
				: {}),
			...(typeof input.maxRunCostUsd === "number" && Number.isFinite(input.maxRunCostUsd) && input.maxRunCostUsd > 0
				? { maxRunCostUsd: input.maxRunCostUsd }
				: {}),
			trustZone: input.trustZone === "quarantined" ? "quarantined" : "privileged",
			...(input.quietHours ? { quietHours: input.quietHours } : {}),
			autonomyTrack: input.autonomyTrack === "executive" ? "executive" : input.isMain ? "executive" : "standard",
			...(typeof input.parentBotId === "string" && input.parentBotId.trim()
				? { parentBotId: input.parentBotId.trim() }
				: {}),
			...(input.ephemeral === true ? { ephemeral: true } : {}),
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.query(`
			INSERT INTO bots(
				id, name, avatar, role, is_main, avatar_shape, avatar_color,
				instructions, model, fallback_models_json, thinking_level, engine, status, section, pinned, approval_mode, work_dir,
				act_mode, computer_enabled, computer_takeover, cross_instance, approval_timeout_sec,
				container_profile, container_cpus, container_memory_mb, daily_budget_usd, max_run_cost_usd,
				trust_zone, quiet_hours_json, autonomy_track, parent_bot_id, ephemeral,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
				thinkingLevel,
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
				bot.containerProfile ?? "headless",
				bot.containerCpus ?? null,
				bot.containerMemoryMb ?? null,
				bot.dailyBudgetUsd ?? null,
				bot.maxRunCostUsd ?? null,
				bot.trustZone ?? "privileged",
				bot.quietHours ? JSON.stringify(bot.quietHours) : null,
				bot.autonomyTrack ?? "standard",
				bot.parentBotId ?? null,
				bot.ephemeral ? 1 : 0,
				bot.createdAt,
				bot.updatedAt,
			);
		return bot;
	}

	updateBot(
		id: string,
		patch: UpdateBotInput & Partial<Pick<BotProfile, "engine" | "status" | "parentBotId" | "ephemeral">>,
	): BotProfile | null {
		const current = this.getBot(id);
		if (!current) return null;
		const approvalTimeoutSec =
			patch.approvalTimeoutSec !== undefined &&
			Number.isFinite(patch.approvalTimeoutSec) &&
			patch.approvalTimeoutSec > 0
				? Math.max(30, Math.min(86_400, Math.round(patch.approvalTimeoutSec)))
				: patch.approvalTimeoutSec === 0
					? 600
					: (current.approvalTimeoutSec ?? 600);
		const containerProfile =
			patch.containerProfile !== undefined
				? normalizeContainerProfile(patch.containerProfile)
				: patch.computerEnabled === true && current.containerProfile === "headless"
					? "desktop"
					: normalizeContainerProfile(current.containerProfile);
		const containerCpus =
			patch.containerCpus !== undefined ? normalizeContainerCpus(patch.containerCpus) : current.containerCpus;
		const containerMemoryMb =
			patch.containerMemoryMb !== undefined
				? normalizeContainerMemoryMb(patch.containerMemoryMb)
				: current.containerMemoryMb;
		const parentBotId =
			patch.parentBotId !== undefined
				? typeof patch.parentBotId === "string" && patch.parentBotId.trim()
					? patch.parentBotId.trim()
					: null
				: (current.parentBotId ?? null);
		const ephemeral = patch.ephemeral !== undefined ? Boolean(patch.ephemeral) : Boolean(current.ephemeral);
		const nextModel = patch.model !== undefined ? patch.model.trim() : current.model;
		const nextFallbackModels = normalizeFallbackModels(
			patch.fallbackModels !== undefined ? patch.fallbackModels : current.fallbackModels,
			nextModel,
		);
		const nextThinkingLevel =
			patch.thinkingLevel !== undefined
				? typeof patch.thinkingLevel === "string" && patch.thinkingLevel.trim()
					? patch.thinkingLevel.trim()
					: null
				: (current.thinkingLevel ?? null);
		const next: BotProfile = {
			...current,
			...patch,
			name: patch.name !== undefined ? patch.name.trim() || current.name : current.name,
			role: patch.role !== undefined ? patch.role.trim().slice(0, 48) || undefined : current.role,
			instructions: patch.instructions !== undefined ? patch.instructions.trim() : current.instructions,
			model: nextModel,
			...(nextThinkingLevel ? { thinkingLevel: nextThinkingLevel } : {}),
			approvalMode: patch.approvalMode ?? current.approvalMode ?? "inherit",
			actMode: patch.actMode ?? current.actMode ?? "auto",
			computerEnabled:
				containerProfile === "headless"
					? false
					: patch.computerEnabled !== undefined
						? Boolean(patch.computerEnabled)
						: Boolean(current.computerEnabled),
			computerTakeover: patch.computerTakeover ?? current.computerTakeover ?? "fallback",
			crossInstance:
				patch.crossInstance !== undefined ? Boolean(patch.crossInstance) : Boolean(current.crossInstance),
			approvalTimeoutSec,
			containerProfile,
			...(containerCpus !== undefined ? { containerCpus } : { containerCpus: undefined }),
			...(containerMemoryMb !== undefined ? { containerMemoryMb } : { containerMemoryMb: undefined }),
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
			trustZone:
				patch.trustZone === "quarantined" || patch.trustZone === "privileged"
					? patch.trustZone
					: (current.trustZone ?? "privileged"),
			quietHours: patch.quietHours !== undefined ? patch.quietHours : current.quietHours,
			autonomyTrack:
				patch.autonomyTrack === "executive" || patch.autonomyTrack === "standard"
					? patch.autonomyTrack
					: (current.autonomyTrack ?? "standard"),
			updatedAt: Date.now(),
		};
		if (parentBotId) next.parentBotId = parentBotId;
		else delete next.parentBotId;
		if (ephemeral) next.ephemeral = true;
		else delete next.ephemeral;
		if (nextFallbackModels.length > 0) next.fallbackModels = nextFallbackModels;
		else delete next.fallbackModels;
		if (nextThinkingLevel) next.thinkingLevel = nextThinkingLevel;
		else delete next.thinkingLevel;
		if (patch.thinkingLevel !== undefined) {
			if (nextThinkingLevel) {
				this.setSetting(`bot_thinking_level:${next.id}`, nextThinkingLevel);
			} else {
				this.deleteSetting(`bot_thinking_level:${next.id}`);
			}
		}
		this.#db
			.query(`
			UPDATE bots SET
				name = ?, avatar = ?, role = ?, avatar_shape = ?, avatar_color = ?,
				instructions = ?, model = ?, fallback_models_json = ?, thinking_level = ?, engine = ?, status = ?, section = ?, pinned = ?, approval_mode = ?, work_dir = ?,
				act_mode = ?, computer_enabled = ?, computer_takeover = ?, cross_instance = ?, approval_timeout_sec = ?,
				container_profile = ?, container_cpus = ?, container_memory_mb = ?, daily_budget_usd = ?, max_run_cost_usd = ?,
				trust_zone = ?, quiet_hours_json = ?, autonomy_track = ?, parent_bot_id = ?, ephemeral = ?,
				updated_at = ?
			WHERE id = ?
		`)
			.run(
				next.name,
				next.avatar,
				next.role ?? null,
				next.avatarShape ?? null,
				next.avatarColor ?? null,
				next.instructions,
				next.model,
				nextFallbackModels.length > 0 ? JSON.stringify(nextFallbackModels) : null,
				nextThinkingLevel,
				next.engine,
				next.status,
				next.section ?? null,
				next.pinned ? 1 : 0,
				next.approvalMode ?? "inherit",
				next.workDir ?? null,
				next.actMode ?? "auto",
				next.computerEnabled ? 1 : 0,
				next.computerTakeover ?? "fallback",
				next.crossInstance ? 1 : 0,
				next.approvalTimeoutSec ?? 600,
				next.containerProfile ?? "headless",
				next.containerCpus ?? null,
				next.containerMemoryMb ?? null,
				next.dailyBudgetUsd ?? null,
				next.maxRunCostUsd ?? null,
				next.trustZone ?? "privileged",
				next.quietHours ? JSON.stringify(next.quietHours) : null,
				next.autonomyTrack ?? "standard",
				parentBotId,
				ephemeral ? 1 : 0,
				next.updatedAt,
				next.id,
			);
		return next;
	}

	deleteBot(id: string): void {
		this.flushLogs();
		this.#db.transaction(() => {
			const botRow = this.#db.query("SELECT parent_bot_id FROM bots WHERE id = ?").get(id) as {
				parent_bot_id: string | null;
			} | null;
			const nextParentId = botRow?.parent_bot_id && botRow.parent_bot_id !== id ? botRow.parent_bot_id : null;
			this.#db
				.query("UPDATE bots SET parent_bot_id = ?, updated_at = ? WHERE parent_bot_id = ?")
				.run(nextParentId, Date.now(), id);
			this.#db.query("DELETE FROM messages WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_threads WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM tool_steps WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM approvals WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM audit WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM runs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM queued_runs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_logs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM check_backs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM agent_waits WHERE bot_id = ?").run(id);
			this.#db
				.query("DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM bot_webhooks WHERE bot_id = ?)")
				.run(id);
			this.#db.query("DELETE FROM bot_webhooks WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM routine_proposals WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM routines WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM routine_executions WHERE bot_id = ?").run(id);
			this.#db
				.query(
					"DELETE FROM delegations WHERE from_bot_id = ? OR (to_bot_id = ? AND state NOT IN ('done', 'failed', 'cancelled'))",
				)
				.run(id, id);
			this.#db.query("DELETE FROM bot_memory WHERE scope = 'bot' AND scope_id = ?").run(id);
			this.#memory.deleteScope("bot", id);
			this.#db.query("DELETE FROM bot_open_loops WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_inner_thoughts WHERE bot_id = ?").run(id);
			this.#db
				.query(
					"DELETE FROM bot_feedback_events WHERE briefing_id IN (SELECT id FROM bot_briefings WHERE bot_id = ?)",
				)
				.run(id);
			this.#db.query("DELETE FROM bot_briefings WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_deferred_approvals WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_human_requests WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_evolution_ledger WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM settings WHERE key = ?").run(`computer:${id}`);
			this.#db.query("DELETE FROM settings WHERE key = ?").run(`bot_thinking_level:${id}`);
			this.clearBotSessionSettings(id);
			this.#db.query("DELETE FROM read_cursors WHERE target_key = ?").run(`bot:${id}`);
			this.#db.query("DELETE FROM bots WHERE id = ?").run(id);
			for (const group of this.listGroups()) {
				if (!group.memberIds.includes(id) && group.adminBotId !== id && group.ownerBotId !== id) continue;
				const memberIds = group.memberIds.filter(memberId => memberId !== id);
				const adminBotId =
					group.adminBotId === id ? (group.mode === "admin" ? (memberIds[0] ?? null) : null) : group.adminBotId;
				const ownerBotId =
					group.ownerBotId === id
						? group.mode === "admin"
							? (adminBotId ?? memberIds[0] ?? null)
							: null
						: (group.ownerBotId ?? null);
				this.updateGroup(group.id, { memberIds, adminBotId, ownerBotId });
			}
		})();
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
				| "createdAt"
			>
		>,
	): BotMessage {
		const attachments = meta?.attachments && meta.attachments.length > 0 ? meta.attachments : undefined;
		const clientMessageId = meta?.clientMessageId?.trim() || null;
		const threadId = meta?.threadId?.trim() || null;
		const now = Date.now();
		const createdAt =
			typeof meta?.createdAt === "number" && Number.isFinite(meta.createdAt) && meta.createdAt > 0
				? Math.min(Math.round(meta.createdAt), now)
				: now;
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
			createdAt,
		};
		this.#db
			.query(
				"INSERT INTO messages(id, bot_id, thread_id, run_id, role, content, source, routine_name, sender_bot_id, work_ref, view_card_json, attachments_json, client_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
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
			this.#db.query("UPDATE bot_threads SET updated_at = ? WHERE id = ?").run(message.createdAt, threadId);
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
		const row = (
			expectedBotId
				? this.#db.query("SELECT * FROM messages WHERE id = ? AND bot_id = ?").get(messageId, expectedBotId)
				: this.#db.query("SELECT * FROM messages WHERE id = ?").get(messageId)
		) as MessageRow | null;
		if (!row) return null;
		const msg = messageFromRow(row);
		if (!msg.viewCard) return null;
		const nextCard = {
			...msg.viewCard,
			state: patch.state,
			...(patch.answer !== undefined ? { answer: patch.answer } : {}),
		};
		this.#db.query("UPDATE messages SET view_card_json = ? WHERE id = ?").run(JSON.stringify(nextCard), messageId);
		return { ...msg, viewCard: nextCard };
	}

	updateMessageContentByRunId(runId: string, content: string): BotMessage | null {
		const row = this.#db
			.query("SELECT * FROM messages WHERE run_id = ? AND role = 'user' ORDER BY created_at ASC, rowid ASC LIMIT 1")
			.get(runId) as MessageRow | null;
		if (!row) return null;
		this.#db.query("UPDATE messages SET content = ? WHERE id = ?").run(content, row.id);
		return messageFromRow({ ...row, content });
	}

	reparentUserMessageRunId(oldRunId: string, newRunId: string, newContent?: string): BotMessage | null {
		const row = this.#db
			.query("SELECT * FROM messages WHERE run_id = ? AND role = 'user' ORDER BY created_at ASC, rowid ASC LIMIT 1")
			.get(oldRunId) as MessageRow | null;
		if (!row) return null;
		const nextContent = newContent !== undefined ? newContent : row.content;
		this.#db.query("UPDATE messages SET run_id = ?, content = ? WHERE id = ?").run(newRunId, nextContent, row.id);
		return messageFromRow({ ...row, run_id: newRunId, content: nextContent });
	}

	deleteUserMessageByRunId(runId: string): Array<{ id: string; botId: string; threadId: string | null }> {
		return this.#db.transaction(() => {
			const rows = this.#db
				.query("SELECT id, bot_id, thread_id FROM messages WHERE run_id = ? AND role = 'user'")
				.all(runId) as Array<{ id: string; bot_id: string; thread_id: string | null }>;
			if (rows.length === 0) return [];
			this.#db.query("DELETE FROM messages WHERE run_id = ? AND role = 'user'").run(runId);
			return rows.map(row => ({
				id: row.id,
				botId: row.bot_id,
				threadId: row.thread_id ?? null,
			}));
		})();
	}

	clearMessages(botId: string, threadId?: string | null): void {
		if (threadId?.trim()) {
			this.#db.query("DELETE FROM messages WHERE bot_id = ? AND thread_id = ?").run(botId, threadId.trim());
			return;
		}
		this.#db.query("DELETE FROM messages WHERE bot_id = ? AND thread_id IS NULL").run(botId);
		this.markTargetRead(`bot:${botId}`, Date.now());
	}

	deleteMessage(
		botId: string,
		messageId: string,
		threadId?: string | null,
	): { deleted: boolean; threadId: string | null; runId: string | null; attachmentPaths: string[] } {
		const cleanId = messageId.trim();
		if (!cleanId) return { deleted: false, threadId: null, runId: null, attachmentPaths: [] };
		const existing = (
			threadId?.trim()
				? this.#db
						.query(
							"SELECT id, thread_id, run_id, attachments_json FROM messages WHERE id = ? AND bot_id = ? AND thread_id = ?",
						)
						.get(cleanId, botId, threadId.trim())
				: this.#db
						.query("SELECT id, thread_id, run_id, attachments_json FROM messages WHERE id = ? AND bot_id = ?")
						.get(cleanId, botId)
		) as { id: string; thread_id: string | null; run_id: string | null; attachments_json: string | null } | null;
		if (!existing) return { deleted: false, threadId: null, runId: null, attachmentPaths: [] };
		const attachmentPaths: string[] = [];
		if (existing.attachments_json) {
			try {
				const parsed = JSON.parse(existing.attachments_json) as unknown;
				if (Array.isArray(parsed)) {
					for (const item of parsed) {
						if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
							const p = (item as { path: string }).path.trim();
							if (p) attachmentPaths.push(p);
						}
					}
				}
			} catch {
				// ignore malformed attachment JSON
			}
		}
		const res = this.#db.query("DELETE FROM messages WHERE id = ? AND bot_id = ?").run(existing.id, botId);
		return {
			deleted: Number(res.changes) > 0,
			threadId: existing.thread_id ?? null,
			runId: existing.run_id ?? null,
			attachmentPaths,
		};
	}

	clearGroupMessages(groupId: string): number {
		const res = this.#db.query("DELETE FROM group_messages WHERE group_id = ?").run(groupId);
		this.markTargetRead(`group:${groupId}`, Date.now());
		return Number(res.changes);
	}

	markTargetRead(targetKey: string, readAt = Date.now()): void {
		this.#db
			.query(
				`INSERT INTO read_cursors(target_key, last_read_at) VALUES (?, ?)
				ON CONFLICT(target_key) DO UPDATE SET last_read_at = MAX(read_cursors.last_read_at, excluded.last_read_at)`,
			)
			.run(targetKey, readAt);
	}

	listTargetSummaries(): Record<string, BotTargetSummary> {
		const cursorRows = this.#db.query("SELECT target_key, last_read_at FROM read_cursors").all() as Array<{
			target_key: string;
			last_read_at: number;
		}>;
		const cursors = new Map<string, number>();
		for (const row of cursorRows) cursors.set(row.target_key, row.last_read_at);

		const summaries: Record<string, BotTargetSummary> = {};
		// W2-06: Extract only lightweight preview fields in SQLite (avoiding pulling megabytes of inline
		// base64 attachment previewUrl blobs into JS or JSON.parse'ing full attachments_json) and batch
		// unread counts into a single GROUP BY query per entity type instead of N+1 per bot/group.
		const lightPreviewCols = `SUBSTR(TRIM(content, char(9, 10, 13, 32)), 1, 1024) AS content,
			CASE WHEN view_card_json IS NOT NULL AND json_valid(view_card_json) AND json_type(view_card_json) = 'object' THEN 1 ELSE 0 END AS has_view_card,
			CASE WHEN view_card_json IS NOT NULL AND json_valid(view_card_json) AND json_type(view_card_json) = 'object' THEN json_extract(view_card_json, '$.title') ELSE NULL END AS view_card_title,
			CASE WHEN view_card_json IS NOT NULL AND json_valid(view_card_json) AND json_type(view_card_json) = 'object' THEN json_extract(view_card_json, '$.kind') ELSE NULL END AS view_card_kind,
			CASE WHEN attachments_json IS NOT NULL AND json_valid(attachments_json) AND json_type(attachments_json) = 'array' THEN json_array_length(attachments_json) ELSE 0 END AS attachment_count,
			CASE WHEN attachments_json IS NOT NULL AND json_valid(attachments_json) AND json_type(attachments_json) = 'array' THEN json_extract(attachments_json, '$[0].name') ELSE NULL END AS first_attachment_name,
			created_at`;
		const botPreviewStmt = this.#db.query(
			`SELECT role, source, ${lightPreviewCols} FROM messages WHERE bot_id = ? AND thread_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 5`,
		);
		const botPreviewFallbackStmt = this.#db.query(
			`SELECT role, source, ${lightPreviewCols} FROM messages WHERE bot_id = ? AND thread_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 250`,
		);
		const botUnreadRows = this.#db
			.query(
				`SELECT m.bot_id, COUNT(*) AS cnt FROM messages m
				LEFT JOIN bots b ON b.id = m.bot_id
				LEFT JOIN read_cursors rc ON rc.target_key = 'bot:' || m.bot_id
				LEFT JOIN (
					SELECT bot_id, MAX(created_at) AS latest_user_at
					FROM messages
					WHERE thread_id IS NULL AND role = 'user' AND COALESCE(source, 'chat') = 'chat'
					GROUP BY bot_id
				) lu ON lu.bot_id = m.bot_id
				LEFT JOIN runs r ON r.id = m.run_id
				LEFT JOIN routines rt ON rt.id = r.routine_id
				WHERE m.thread_id IS NULL AND m.role = 'assistant' AND m.run_id IS NOT NULL
					AND m.created_at > COALESCE(rc.last_read_at, lu.latest_user_at, 0)
					AND NOT (
						COALESCE(m.source, 'chat') = 'handoff'
						AND TRIM(COALESCE(m.work_ref, '')) != ''
						AND TRIM(COALESCE(m.sender_bot_id, '')) = ''
						AND (COALESCE(b.is_main, 0) = 0 OR TRIM(COALESCE(m.work_ref, '')) LIKE 'companion:%')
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
				GROUP BY m.bot_id`,
			)
			.all(HIDDEN_STUB_TRIM_CHARS, SILENT_NOOP_LTRIM_CHARS, SILENT_NOOP_RTRIM_CHARS) as Array<{
			bot_id: string;
			cnt: number;
		}>;
		const botUnreadById = new Map<string, number>();
		for (const row of botUnreadRows) {
			botUnreadById.set(row.bot_id, Number(row.cnt ?? 0));
		}
		for (const bot of this.listBots()) {
			const key = `bot:${bot.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = botPreviewStmt.all(bot.id) as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = botPreviewFallbackStmt.all(bot.id) as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			const unreadCount = lightRows.length > 0 ? (botUnreadById.get(bot.id) ?? 0) : 0;
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}

		const groupPreviewStmt = this.#db.query(
			`SELECT sender_kind, ${lightPreviewCols} FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5`,
		);
		const groupPreviewFallbackStmt = this.#db.query(
			`SELECT sender_kind, ${lightPreviewCols} FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 250`,
		);
		const groupUnreadRows = this.#db
			.query(
				`SELECT m.group_id, COUNT(*) AS cnt FROM group_messages m
				LEFT JOIN read_cursors rc ON rc.target_key = 'group:' || m.group_id
				LEFT JOIN (
					SELECT group_id, MAX(created_at) AS latest_user_at
					FROM group_messages
					WHERE sender_kind = 'user'
					GROUP BY group_id
				) lu ON lu.group_id = m.group_id
				LEFT JOIN runs r ON r.id = m.run_id
				LEFT JOIN routines rt ON rt.id = r.routine_id
				LEFT JOIN bot_group_sessions gs ON gs.id = m.session_id
				LEFT JOIN runs osr ON osr.id = gs.origin_run_id
				LEFT JOIN routines osrt ON osrt.id = osr.routine_id
				WHERE m.sender_kind = 'bot'
					AND (
						(rc.last_read_at IS NOT NULL AND m.created_at > rc.last_read_at)
						OR (
							rc.last_read_at IS NULL
							AND (m.run_id IS NOT NULL OR m.companion_label IS NOT NULL)
							AND m.created_at > COALESCE(lu.latest_user_at, 0)
						)
					)
					AND (m.session_id IS NULL OR COALESCE(m.stance, '') = 'synthesis')
					AND COALESCE(gs.sync_with_origin, 0) != 1
					AND NOT (COALESCE(r.trigger, '') = 'routine' AND r.routine_id IS NULL)
					AND COALESCE(r.routine_id, '') NOT LIKE 'track:%'
					AND COALESCE(rt.track, 'custom') = 'custom'
					AND COALESCE(rt.mode, '') != 'heartbeat'
					AND NOT (COALESCE(osr.trigger, '') = 'routine' AND osr.routine_id IS NULL)
					AND COALESCE(osr.routine_id, '') NOT LIKE 'track:%'
					AND COALESCE(osrt.track, 'custom') = 'custom'
					AND COALESCE(osrt.mode, '') != 'heartbeat'
					AND (
						m.view_card_json IS NOT NULL
						OR (m.attachments_json IS NOT NULL AND m.attachments_json != '[]' AND m.attachments_json != 'null')
						OR (
							TRIM(m.content, ?) != ''
							AND UPPER(RTRIM(LTRIM(m.content, ?), ?)) NOT IN ('[HEARTBEAT_OK]', '[PASS]', '[NOOP]', '[NO_OP]')
						)
					)
				GROUP BY m.group_id`,
			)
			.all(HIDDEN_STUB_TRIM_CHARS, SILENT_NOOP_LTRIM_CHARS, SILENT_NOOP_RTRIM_CHARS) as Array<{
			group_id: string;
			cnt: number;
		}>;
		const groupUnreadById = new Map<string, number>();
		for (const row of groupUnreadRows) {
			groupUnreadById.set(row.group_id, Number(row.cnt ?? 0));
		}
		for (const group of this.listGroups()) {
			const key = `group:${group.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = groupPreviewStmt.all(group.id) as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = groupPreviewFallbackStmt.all(group.id) as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			const unreadCount = lightRows.length > 0 ? (groupUnreadById.get(group.id) ?? 0) : 0;
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}
		return summaries;
	}

	hasAssistantMessageForRun(runId: string): boolean {
		const row = this.#db
			.query("SELECT 1 AS hit FROM messages WHERE run_id = ? AND role = 'assistant' LIMIT 1")
			.get(runId) as { hit: number } | null;
		return row !== null;
	}

	listMessages(
		botId: string,
		limit = 200,
		beforeCreatedAt?: number,
		threadId?: string | null,
		afterCreatedAt?: number,
	): BotMessage[] {
		const safeLimit = clampStoreLimit(limit, 200, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
		const hasAfter = !hasBefore && typeof afterCreatedAt === "number" && Number.isFinite(afterCreatedAt);
		const normalizedThreadId = threadId?.trim() || null;
		const rows = (
			normalizedThreadId
				? hasBefore
					? this.#db
							.query(`
								SELECT * FROM (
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
								ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
							`)
							.all(botId, normalizedThreadId, beforeCreatedAt, safeLimit)
					: hasAfter
						? this.#db
								.query(`
									SELECT m.*,
										COALESCE(r.created_at, m.created_at) AS _ord_ts,
										COALESCE(r.rowid, m.rowid) AS _ord_r,
										CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
										m.rowid AS _ord_m
									FROM messages m
									LEFT JOIN runs r ON r.id = m.run_id
									WHERE m.bot_id = ? AND m.thread_id = ? AND (m.created_at >= ? OR COALESCE(r.created_at, m.created_at) >= ?)
									ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
									LIMIT ?
								`)
								.all(botId, normalizedThreadId, afterCreatedAt, afterCreatedAt, safeLimit)
						: this.#db
								.query(`
									SELECT * FROM (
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
									ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
								`)
								.all(botId, normalizedThreadId, safeLimit)
				: hasBefore
					? this.#db
							.query(`
								SELECT * FROM (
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
								ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
							`)
							.all(botId, beforeCreatedAt, safeLimit)
					: hasAfter
						? this.#db
								.query(`
									SELECT m.*,
										COALESCE(r.created_at, m.created_at) AS _ord_ts,
										COALESCE(r.rowid, m.rowid) AS _ord_r,
										CASE WHEN m.role = 'user' THEN 0 ELSE 1 END AS _ord_role,
										m.rowid AS _ord_m
									FROM messages m
									LEFT JOIN runs r ON r.id = m.run_id
									WHERE m.bot_id = ? AND m.thread_id IS NULL AND (m.created_at >= ? OR COALESCE(r.created_at, m.created_at) >= ?)
									ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
									LIMIT ?
								`)
								.all(botId, afterCreatedAt, afterCreatedAt, safeLimit)
						: this.#db
								.query(`
									SELECT * FROM (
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
									ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
								`)
								.all(botId, safeLimit)
		) as MessageRow[];
		return rows.map(messageFromRow);
	}

	listThreads(botId?: string, includeArchived = false): BotThread[] {
		const rows = (
			botId
				? includeArchived
					? this.#db.query("SELECT * FROM bot_threads WHERE bot_id = ? ORDER BY updated_at DESC").all(botId)
					: this.#db
							.query("SELECT * FROM bot_threads WHERE bot_id = ? AND archived = 0 ORDER BY updated_at DESC")
							.all(botId)
				: includeArchived
					? this.#db.query("SELECT * FROM bot_threads ORDER BY updated_at DESC").all()
					: this.#db.query("SELECT * FROM bot_threads WHERE archived = 0 ORDER BY updated_at DESC").all()
		) as ThreadRow[];
		return rows.map(threadFromRow);
	}

	getThread(threadId: string): BotThread | null {
		const row = this.#db.query("SELECT * FROM bot_threads WHERE id = ?").get(threadId) as ThreadRow | null;
		return row ? threadFromRow(row) : null;
	}

	getThreadHandoffState(
		threadId: string,
	): { pending: boolean; sessionFile: string | null; handoffPacket: string | null } | null {
		const row = this.#db
			.query("SELECT handoff_pending, session_file, handoff_packet FROM bot_threads WHERE id = ?")
			.get(threadId) as {
			handoff_pending: number;
			session_file: string | null;
			handoff_packet: string | null;
		} | null;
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
			this.#db
				.query("UPDATE bot_threads SET handoff_pending = 0, session_file = ?, updated_at = ? WHERE id = ?")
				.run(sessionFile, now, threadId);
		} else {
			this.#db.query("UPDATE bot_threads SET handoff_pending = 0, updated_at = ? WHERE id = ?").run(now, threadId);
		}
	}

	createBranchThread(
		botId: string,
		branchMessageId: string,
		title?: string,
	): { thread: BotThread; messages: BotMessage[] } {
		const bot = this.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		return this.#db.transaction(() => {
			const anchorRow = this.#db
				.query("SELECT * FROM messages WHERE id = ? AND bot_id = ?")
				.get(branchMessageId, botId) as MessageRow | null;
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
			this.#db
				.query(
					`INSERT INTO bot_threads(
						id, bot_id, title, parent_thread_id, branch_message_id, session_file, handoff_pending, handoff_packet, archived, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, 0, ?, ?)`,
				)
				.run(
					thread.id,
					thread.botId,
					thread.title,
					thread.parentThreadId,
					thread.branchMessageId,
					handoffPacket,
					thread.createdAt,
					thread.updatedAt,
				);
			const insertMsg = this.#db.query(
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
		})();
	}

	updateThread(
		threadId: string,
		patch: { title?: string; archived?: boolean; sessionFile?: string | null },
	): BotThread | null {
		const existing = this.#db.query("SELECT * FROM bot_threads WHERE id = ?").get(threadId) as ThreadRow | null;
		if (!existing) return null;
		const nextTitle = patch.title !== undefined ? patch.title.trim() || existing.title : existing.title;
		const nextArchived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : existing.archived;
		const nextSessionFile = patch.sessionFile !== undefined ? patch.sessionFile : existing.session_file;
		const updatedAt = Date.now();
		this.#db
			.query("UPDATE bot_threads SET title = ?, archived = ?, session_file = ?, updated_at = ? WHERE id = ?")
			.run(nextTitle, nextArchived, nextSessionFile, updatedAt, threadId);
		return threadFromRow({
			...existing,
			title: nextTitle,
			archived: nextArchived,
			session_file: nextSessionFile,
			updated_at: updatedAt,
		});
	}

	deleteRunsForThread(botId: string, threadId: string): void {
		this.#db.transaction(() => {
			this.#db
				.query(
					"DELETE FROM tool_steps WHERE thread_id = ? OR run_id IN (SELECT id FROM runs WHERE bot_id = ? AND thread_id = ?)",
				)
				.run(threadId, botId, threadId);
			this.#db
				.query("DELETE FROM approvals WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ? AND thread_id = ?)")
				.run(botId, threadId);
			this.#db.query("DELETE FROM queued_runs WHERE bot_id = ? AND thread_id = ?").run(botId, threadId);
			this.#db.query("DELETE FROM runs WHERE bot_id = ? AND thread_id = ?").run(botId, threadId);
		})();
	}

	deleteAllThreadsForBot(botId: string): string[] {
		return this.#db.transaction(() => {
			const rows = this.#db.query("SELECT id FROM bot_threads WHERE bot_id = ?").all(botId) as Array<{ id: string }>;
			const ids = rows.map(row => row.id);
			this.#db.query("DELETE FROM messages WHERE bot_id = ? AND thread_id IS NOT NULL").run(botId);
			this.#db.query("DELETE FROM tool_steps WHERE bot_id = ? AND thread_id IS NOT NULL").run(botId);
			this.#db.query("DELETE FROM queued_runs WHERE bot_id = ? AND thread_id IS NOT NULL").run(botId);
			this.#db.query("DELETE FROM bot_threads WHERE bot_id = ?").run(botId);
			return ids;
		})();
	}

	deleteThread(threadId: string): boolean {
		const existing = this.getThread(threadId);
		if (!existing) return false;
		this.#db.transaction(() => {
			this.#db.query("DELETE FROM messages WHERE thread_id = ?").run(threadId);
			this.#db.query("DELETE FROM tool_steps WHERE thread_id = ?").run(threadId);
			this.#db.query("DELETE FROM bot_threads WHERE id = ?").run(threadId);
		})();
		return true;
	}

	createRoutine(input: CreateRoutineInput, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const mode: BotRoutineMode = input.mode === "heartbeat" ? "heartbeat" : "full";
		const misfirePolicy: BotRoutineMisfirePolicy =
			input.misfirePolicy === "fire_once" || input.schedule.kind === "once" ? "fire_once" : "skip";
		const targetGroupId = input.targetGroupId?.trim() || null;
		const effectiveSuppressNoop =
			input.suppressNoop === true ||
			mode === "heartbeat" ||
			input.track === "heartbeat" ||
			(targetGroupId !== null && input.suppressNoop !== false);
		let validatedPrecheckArgv: string[] | undefined;
		if (input.precheckArgv !== undefined && input.precheckArgv !== null) {
			const checked = validatePrecheckArgv(input.precheckArgv);
			if (!checked) {
				throw new Error("precheckArgv must be a non-empty array of 1..64 strings without NUL bytes.");
			}
			validatedPrecheckArgv = checked;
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
			...(validatedPrecheckArgv ? { precheckArgv: validatedPrecheckArgv } : {}),
			...(input.gateModel?.trim() ? { gateModel: input.gateModel.trim() } : {}),
			...(effectiveSuppressNoop ? { suppressNoop: true } : targetGroupId !== null ? { suppressNoop: false } : {}),
			misfirePolicy,
			...(input.track ? { track: input.track } : {}),
			...(input.ownerBotId?.trim() ? { ownerBotId: input.ownerBotId.trim() } : {}),
			...(targetGroupId ? { targetGroupId } : {}),
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.query(`
			INSERT INTO routines(
				id, bot_id, name, prompt, schedule, enabled, next_run_at,
				mode, model, precheck_command, precheck_argv_json, gate_model, suppress_noop, misfire_policy,
				track, owner_bot_id, target_group_id,
				created_at, updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
		const rows = botId
			? (this.#db
					.query("SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at ASC")
					.all(botId) as RoutineRow[])
			: (this.#db.query("SELECT * FROM routines ORDER BY created_at ASC").all() as RoutineRow[]);
		return rows.map(routineFromRow);
	}

	getRoutine(id: string): BotRoutine | null {
		const row = this.#db.query("SELECT * FROM routines WHERE id = ?").get(id) as RoutineRow | null;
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
		let nextPrecheckArgv: string[] | null | undefined = current.precheckArgv;
		if (patch.precheckArgv !== undefined) {
			if (patch.precheckArgv === null) {
				nextPrecheckArgv = null;
			} else {
				const checked = validatePrecheckArgv(patch.precheckArgv);
				if (!checked) {
					throw new Error("precheckArgv must be a non-empty array of 1..64 strings without NUL bytes.");
				}
				nextPrecheckArgv = checked;
			}
		}
		const nextTargetGroupId =
			patch.targetGroupId !== undefined ? patch.targetGroupId?.trim() || null : (current.targetGroupId ?? null);
		const next: BotRoutine = {
			...current,
			...patch,
			...(nextPrecheckArgv ? { precheckArgv: nextPrecheckArgv } : {}),
			...(nextTargetGroupId ? { targetGroupId: nextTargetGroupId } : { targetGroupId: null }),
			updatedAt: Date.now(),
		};
		if (!nextPrecheckArgv) {
			delete next.precheckArgv;
		}
		this.#db
			.query(`
			UPDATE routines SET
				name = ?, prompt = ?, schedule = ?, enabled = ?, next_run_at = ?,
				mode = ?, model = ?, precheck_command = ?, precheck_argv_json = ?, gate_model = ?, suppress_noop = ?, misfire_policy = ?,
				track = ?, owner_bot_id = ?, target_group_id = ?,
				updated_at = ?
			WHERE id = ?
		`)
			.run(
				next.name,
				next.prompt,
				JSON.stringify(next.schedule),
				next.enabled ? 1 : 0,
				next.nextRunAt,
				next.mode ?? "full",
				next.model ?? null,
				next.precheckCommand ?? null,
				next.precheckArgv && next.precheckArgv.length > 0 ? JSON.stringify(next.precheckArgv) : null,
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
		return this.#db.transaction(() => {
			const closedWaits = this.#closeOpenWaitsForColumn("routine_id", id, "Linked routine was deleted.");
			this.#db.query("DELETE FROM routines WHERE id = ?").run(id);
			return closedWaits;
		})();
	}

	dueRoutines(now: number): BotRoutine[] {
		return (
			this.#db
				.query(
					"SELECT * FROM routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
				)
				.all(now) as RoutineRow[]
		).map(routineFromRow);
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
		const validProposalArgv =
			proposal.precheckArgv && proposal.precheckArgv.length > 0 ? validatePrecheckArgv(proposal.precheckArgv) : null;
		this.#db
			.query(`
			INSERT INTO routine_proposals(
				id, bot_id, run_id, action, routine_id, name, prompt, schedule, enabled,
				expected_updated_at, state, auto_applied, previous_routine_json,
				mode, suppress_noop, precheck_command, precheck_argv_json, model, gate_model, misfire_policy, track, target_bot_id, target_group_id,
				created_at, resolved_at, result_routine_id, error
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
				proposal.suppressNoop === undefined || proposal.suppressNoop === null
					? null
					: proposal.suppressNoop
						? 1
						: 0,
				proposal.precheckCommand ?? null,
				validProposalArgv ? JSON.stringify(validProposalArgv) : null,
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

	restoreRoutine(routine: BotRoutine, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const restored: BotRoutine = { ...routine, nextRunAt, updatedAt: now };
		const validRestoredArgv =
			restored.precheckArgv && restored.precheckArgv.length > 0 ? validatePrecheckArgv(restored.precheckArgv) : null;
		this.#db
			.query(`
			INSERT OR REPLACE INTO routines(
				id, bot_id, name, prompt, schedule, enabled, next_run_at,
				mode, model, precheck_command, precheck_argv_json, gate_model, suppress_noop, misfire_policy,
				track, owner_bot_id, target_group_id,
				created_at, updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
				validRestoredArgv ? JSON.stringify(validRestoredArgv) : null,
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

	getRoutineProposal(id: string): BotRoutineProposal | null {
		const row = this.#db.query("SELECT * FROM routine_proposals WHERE id = ?").get(id) as RoutineProposalRow | null;
		return row ? routineProposalFromRow(row) : null;
	}

	listRoutineProposals(botId?: string, limit = 200): BotRoutineProposal[] {
		const rows = botId
			? (this.#db
					.query("SELECT * FROM routine_proposals WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?")
					.all(botId, limit) as RoutineProposalRow[])
			: (this.#db
					.query("SELECT * FROM routine_proposals ORDER BY created_at DESC LIMIT ?")
					.all(limit) as RoutineProposalRow[]);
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
			.query(`
			UPDATE routine_proposals SET state = ?, resolved_at = ?, result_routine_id = ?, error = ? WHERE id = ?
		`)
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
		source?: BotRun["source"] | null,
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
			.query(`
			INSERT INTO runs(id, bot_id, group_id, thread_id, routine_id, mcp_grant_id, trigger, source, state, created_at, started_at, ended_at, error)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
			.query(`
				UPDATE runs SET
					state = ?, started_at = ?, ended_at = ?, error = ?,
					model = ?, provider = ?, input_tokens = ?, output_tokens = ?,
					cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?, turns = ?
				WHERE id = ?
			`)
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
			.query("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE bot_id = ? AND created_at >= ?")
			.get(botId, sinceMs) as { total: number };
		return Number(row?.total ?? 0);
	}

	getTotalSpendSince(sinceMs: number): number {
		const row = this.#db
			.query("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE created_at >= ?")
			.get(sinceMs) as { total: number } | null;
		return Number(row?.total ?? 0);
	}

	getDailySpendUsd(grantId: string, sinceMs = startOfTodayMs()): number {
		if (!grantId) return 0;
		const row = this.#db
			.query("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE mcp_grant_id = ? AND created_at >= ?")
			.get(grantId, sinceMs) as { total: number } | null;
		return Number(row?.total ?? 0);
	}

	getDailyCostByBot(sinceMs: number): Record<string, number> {
		const rows = this.#db
			.query("SELECT bot_id, COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE created_at >= ? GROUP BY bot_id")
			.all(sinceMs) as Array<{ bot_id: string; total: number }>;
		const out: Record<string, number> = {};
		for (const row of rows) {
			if (row.total > 0) out[row.bot_id] = Math.round(row.total * 1_000_000) / 1_000_000;
		}
		return out;
	}

	getDailyRoutineCountsByBot(sinceMs: number): Record<string, number> {
		const rows = this.#db
			.query(
				`SELECT re.bot_id, COUNT(*) AS cnt FROM routine_executions re
				LEFT JOIN routines r ON r.id = re.routine_id
				WHERE re.created_at >= ? AND re.status NOT IN ('capped', 'skipped', 'missed')
				AND (r.track IS NULL OR r.track != 'heartbeat')
				AND COALESCE(re.routine_id, '') != 'track:heartbeat'
				GROUP BY re.bot_id`,
			)
			.all(sinceMs) as Array<{ bot_id: string; cnt: number }>;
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
		const insertStmt = this.#db.query(
			"INSERT INTO bot_logs(id, bot_id, run_id, level, message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		const pruneStmt = this.#db.query(
			`DELETE FROM bot_logs WHERE bot_id = ? AND rowid NOT IN (
				SELECT rowid FROM bot_logs WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 500
			)`,
		);
		const touchedBots = new Set<string>();
		this.#db.transaction(() => {
			for (const entry of entries) {
				insertStmt.run(entry.id, entry.botId, entry.runId, entry.level, entry.message, entry.createdAt);
				touchedBots.add(entry.botId);
			}
			for (const botId of touchedBots) {
				pruneStmt.run(botId, botId);
			}
		})();
		return entries;
	}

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
		const rows = botId
			? (this.#db
					.query("SELECT * FROM bot_logs WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
					.all(botId, safeLimit) as LogRow[])
			: (this.#db
					.query("SELECT * FROM bot_logs ORDER BY created_at DESC, rowid DESC LIMIT ?")
					.all(safeLimit) as LogRow[]);
		return rows.map(row => ({
			id: row.id,
			botId: row.bot_id,
			runId: row.run_id,
			level: row.level,
			message: row.message,
			createdAt: row.created_at,
		}));
	}

	saveQueuedRun(item: PersistedRemoteQueuedRun): void {
		this.#db
			.query(
				`INSERT OR REPLACE INTO queued_runs(
					run_id, bot_id, prompt, source, routine_name, group_id, thread_id, work_ref, depth, root_key, scheduled_for, suppress_noop, attachments_json, position, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				item.runId,
				item.botId,
				item.prompt,
				item.source,
				item.routineName,
				item.groupId,
				item.threadId ?? null,
				item.workRef,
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
		this.#db.query("DELETE FROM queued_runs WHERE run_id = ?").run(runId);
	}

	listQueuedRuns(botId?: string): PersistedRemoteQueuedRun[] {
		const rows = botId
			? (this.#db
					.query(
						"SELECT * FROM queued_runs WHERE bot_id = ? ORDER BY COALESCE(position, created_at) ASC, created_at ASC",
					)
					.all(botId) as QueuedRunRow[])
			: (this.#db
					.query("SELECT * FROM queued_runs ORDER BY COALESCE(position, created_at) ASC, created_at ASC")
					.all() as QueuedRunRow[]);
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
				workRef: row.work_ref,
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

	updateQueuedRunText(runId: string, text: string): boolean {
		const res = this.#db.query("UPDATE queued_runs SET prompt = ? WHERE run_id = ?").run(text, runId);
		return Number(res.changes) > 0;
	}

	updateQueuedRunPositions(botId: string, orderedRunIds: readonly string[]): void {
		const tx = this.#db.transaction(() => {
			const stmt = this.#db.query("UPDATE queued_runs SET position = ? WHERE bot_id = ? AND run_id = ?");
			for (let i = 0; i < orderedRunIds.length; i += 1) {
				const runId = orderedRunIds[i];
				if (!runId) continue;
				stmt.run(i, botId, runId);
			}
		});
		tx();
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
		let claimed = false;
		const tx = this.#db.transaction(() => {
			this.#db
				.query("UPDATE routines SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?")
				.run(nextEnabled ? 1 : 0, nextRunAt, now, routine.id);
			const status = isMisfire ? "missed" : "claimed";
			const res = this.#db
				.query(
					"INSERT OR IGNORE INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(key, routine.id, routine.botId, scheduledFor, status, now, now);
			claimed = Number(res.changes) > 0;
		});
		tx();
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
		mcpIdempotency: number;
		mcpGrantLogs: number;
		pairingCodes: number;
		agentWaits: number;
	} {
		const cutoff = now - Math.max(1, retainDays) * 24 * 60 * 60_000;
		this.flushLogs();
		const counts = this.#db.transaction(() => {
			const runs = Number(
				this.#db
					.query(
						"DELETE FROM runs WHERE state NOT IN ('queued', 'running') AND COALESCE(ended_at, created_at) < ?",
					)
					.run(cutoff).changes,
			);
			const toolSteps = Number(
				this.#db
					.query("DELETE FROM tool_steps WHERE state != 'running' AND COALESCE(ended_at, started_at) < ?")
					.run(cutoff).changes,
			);
			const audit = Number(this.#db.query("DELETE FROM audit WHERE created_at < ?").run(cutoff).changes);
			const routineExecutions = Number(
				this.#db.query("DELETE FROM routine_executions WHERE created_at < ?").run(cutoff).changes,
			);
			const logs = Number(this.#db.query("DELETE FROM bot_logs WHERE created_at < ?").run(cutoff).changes);
			const approvals = Number(
				this.#db
					.query("DELETE FROM approvals WHERE state != 'pending' AND COALESCE(resolved_at, created_at) < ?")
					.run(cutoff).changes,
			);
			const routineProposals = Number(
				this.#db
					.query(
						"DELETE FROM routine_proposals WHERE state != 'pending' AND COALESCE(resolved_at, created_at) < ?",
					)
					.run(cutoff).changes,
			);
			const delegations = Number(
				this.#db
					.query("DELETE FROM delegations WHERE state NOT IN ('queued', 'running', 'waiting') AND updated_at < ?")
					.run(cutoff).changes,
			);
			const checkBacks = Number(
				this.#db
					.query("DELETE FROM check_backs WHERE status != 'pending' AND COALESCE(fired_at, created_at) < ?")
					.run(cutoff).changes,
			);
			// P4-12: Preserve both active ("running") and paused ("paused") war-room sessions!
			const groupSessions = Number(
				this.#db
					.query(
						"DELETE FROM bot_group_sessions WHERE status NOT IN ('running', 'paused') AND COALESCE(ended_at, started_at) < ?",
					)
					.run(cutoff).changes,
			);
			const mcpIdempotency = Number(
				this.#db.query("DELETE FROM mcp_idempotency WHERE status != 'in_flight' AND created_at < ?").run(cutoff)
					.changes,
			);
			const mcpGrantLogs = Number(
				this.#db.query("DELETE FROM mcp_grant_logs WHERE created_at < ?").run(cutoff).changes,
			);
			const pairingCodes = Number(
				this.#db
					.query("DELETE FROM pairing_codes WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)")
					.run(now, cutoff).changes,
			);
			const agentWaits = Number(
				this.#db
					.query("DELETE FROM agent_waits WHERE status IN ('closed', 'expired') AND updated_at < ?")
					.run(cutoff).changes,
			);
			const memoryWithPrune = this.#memory as BotMemoryEngine & {
				pruneExecutiveData?: (cutoffMs: number) => unknown;
			};
			if (typeof memoryWithPrune.pruneExecutiveData === "function") {
				memoryWithPrune.pruneExecutiveData(cutoff);
			}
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
				mcpGrantLogs,
				pairingCodes,
				agentWaits,
			};
		})();
		// P4-12: Truncate WAL & refresh query planner statistics outside transaction after pruning.
		this.walCheckpointTruncate();
		return counts;
	}

	getRun(id: string): BotRun | null {
		const row = this.#db
			.query(
				`SELECT r.*, q.position AS queue_order
				 FROM runs r
				 LEFT JOIN queued_runs q ON q.run_id = r.id
				 WHERE r.id = ?`,
			)
			.get(id) as RunRow | null;
		return row ? runFromRow(row) : null;
	}

	getRunMcpGrantId(runId: string): string | null {
		const row = this.#db.query("SELECT mcp_grant_id FROM runs WHERE id = ?").get(runId) as {
			mcp_grant_id: string | null;
		} | null;
		return row?.mcp_grant_id?.trim() || null;
	}

	listRuns(botId?: string, limit = 100): BotRun[] {
		const safeLimit = clampStoreLimit(limit, 100, 5_000);
		const activeRows = botId
			? (this.#db
					.query(
						`SELECT r.*, q.position AS queue_order
						 FROM runs r
						 LEFT JOIN queued_runs q ON q.run_id = r.id
						 WHERE r.bot_id = ? AND r.state IN ('running', 'queued', 'waiting')
						 ORDER BY r.created_at DESC`,
					)
					.all(botId) as RunRow[])
			: (this.#db
					.query(
						`SELECT r.*, q.position AS queue_order
						 FROM runs r
						 LEFT JOIN queued_runs q ON q.run_id = r.id
						 WHERE r.state IN ('running', 'queued', 'waiting')
						 ORDER BY r.created_at DESC`,
					)
					.all() as RunRow[]);
		const terminalRows = botId
			? (this.#db
					.query(
						`SELECT r.*, q.position AS queue_order
						 FROM runs r
						 LEFT JOIN queued_runs q ON q.run_id = r.id
						 WHERE r.bot_id = ? AND r.state NOT IN ('running', 'queued', 'waiting')
						 ORDER BY r.created_at DESC
						 LIMIT ?`,
					)
					.all(botId, safeLimit) as RunRow[])
			: (this.#db
					.query(
						`SELECT r.*, q.position AS queue_order
						 FROM runs r
						 LEFT JOIN queued_runs q ON q.run_id = r.id
						 WHERE r.state NOT IN ('running', 'queued', 'waiting')
						 ORDER BY r.created_at DESC
						 LIMIT ?`,
					)
					.all(safeLimit) as RunRow[]);
		return [...activeRows, ...terminalRows].sort((a, b) => b.created_at - a.created_at).map(runFromRow);
	}

	listRoutineRuns(botId?: string, limit = 150): BotRun[] {
		const rows = botId
			? (this.#db
					.query(
						"SELECT * FROM runs WHERE bot_id = ? AND (routine_id IS NOT NULL OR trigger = 'routine') ORDER BY created_at DESC LIMIT ?",
					)
					.all(botId, limit) as RunRow[])
			: (this.#db
					.query(
						"SELECT * FROM runs WHERE routine_id IS NOT NULL OR trigger = 'routine' ORDER BY created_at DESC LIMIT ?",
					)
					.all(limit) as RunRow[]);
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
		const rows = hasSince
			? (this.#db.query(sql).all(Math.floor(sinceMs), safeLimit) as UsageRunJoinRow[])
			: (this.#db.query(sql).all(safeLimit) as UsageRunJoinRow[]);
		return rows.map(row => ({
			id: row.id,
			botId: row.bot_id,
			botName: row.bot_name?.trim() || "Bot",
			...(row.bot_is_main === 1 ? { botIsMain: true } : {}),
			source: "remote" as const,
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
			.query(
				`SELECT r.*, q.position AS queue_order
				 FROM runs r
				 LEFT JOIN queued_runs q ON q.run_id = r.id
				 WHERE r.state IN ('queued', 'running')
				 ORDER BY r.created_at ASC, r.rowid ASC`,
			)
			.all() as RunRow[];
		return rows.map(runFromRow);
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
			.query(`
			INSERT INTO approvals(id, bot_id, group_id, run_id, title, body, options, state, risk_reason, expires_at, created_at, resolved_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
		return this.#db.transaction(() => {
			const resolvedAt = Date.now();
			const res = this.#db
				.query("UPDATE approvals SET state = ?, resolved_at = ? WHERE id = ? AND state = 'pending'")
				.run(state, resolvedAt, id);
			if (Number(res.changes) === 0) return this.getApproval(id);
			return this.getApproval(id);
		})();
	}

	getApproval(id: string): BotApproval | null {
		const row = this.#db.query("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | null;
		return row ? approvalFromRow(row) : null;
	}

	listApprovals(botId?: string, limit = 200): BotApproval[] {
		const safeLimit = clampStoreLimit(limit, 200, 1000);
		const pendingRows = botId
			? (this.#db
					.query("SELECT * FROM approvals WHERE bot_id = ? AND state = 'pending' ORDER BY created_at DESC")
					.all(botId) as ApprovalRow[])
			: (this.#db
					.query("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at DESC")
					.all() as ApprovalRow[]);
		const remaining = Math.max(0, safeLimit - pendingRows.length);
		if (remaining === 0) return pendingRows.map(approvalFromRow);
		const settledRows = botId
			? (this.#db
					.query(
						"SELECT * FROM approvals WHERE bot_id = ? AND state != 'pending' ORDER BY created_at DESC LIMIT ?",
					)
					.all(botId, remaining) as ApprovalRow[])
			: (this.#db
					.query("SELECT * FROM approvals WHERE state != 'pending' ORDER BY created_at DESC LIMIT ?")
					.all(remaining) as ApprovalRow[]);
		return [...pendingRows, ...settledRows].map(approvalFromRow);
	}

	hasApprovalForRun(runId: string): boolean {
		const row = this.#db.query("SELECT 1 AS hit FROM approvals WHERE run_id = ? LIMIT 1").get(runId) as {
			hit: number;
		} | null;
		return row !== null;
	}

	listPendingApprovals(runId?: string): BotApproval[] {
		const rows =
			runId === undefined
				? (this.#db
						.query("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at ASC")
						.all() as ApprovalRow[])
				: (this.#db
						.query("SELECT * FROM approvals WHERE state = 'pending' AND run_id = ? ORDER BY created_at ASC")
						.all(runId) as ApprovalRow[]);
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
		this.#db
			.query(
				"INSERT INTO audit(id, bot_id, run_id, action, decision, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(entry.id, entry.botId, entry.runId, entry.action, entry.decision, entry.detail, entry.createdAt);
		return entry;
	}

	listAudit(botId?: string, limit = 200): BotAuditEntry[] {
		const rows = botId
			? (this.#db
					.query("SELECT * FROM audit WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?")
					.all(botId, limit) as AuditRow[])
			: (this.#db.query("SELECT * FROM audit ORDER BY created_at DESC LIMIT ?").all(limit) as AuditRow[]);
		return rows.map(auditFromRow);
	}

	getComputer(botId: string): BotComputer {
		const row = this.#db.query("SELECT value FROM settings WHERE key = ?").get(`computer:${botId}`) as {
			value: string;
		} | null;
		return row
			? (JSON.parse(row.value) as BotComputer)
			: { botId, state: "missing", containerId: null, ip: null, takeover: false };
	}

	setComputer(computer: BotComputer): void {
		this.setSetting(`computer:${computer.botId}`, JSON.stringify(computer));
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
		this.#db
			.query(
				"INSERT INTO tool_steps(id, bot_id, group_id, thread_id, run_id, tool_name, args_json, state, output_preview, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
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
		const res = this.#db
			.query("UPDATE tool_steps SET state = ?, output_preview = ?, ended_at = ? WHERE id = ?")
			.run(state, outputPreview, endedAt, id);
		if (res.changes === 0) return null;
		return { id, state, outputPreview, endedAt };
	}

	failRunningToolStepsForRun(runId: string, endedAt = Date.now()): BotToolStep[] {
		const rows = this.#db
			.query("SELECT * FROM tool_steps WHERE run_id = ? AND state = 'running' ORDER BY started_at ASC")
			.all(runId) as ToolStepRow[];
		if (rows.length === 0) return [];
		this.#db
			.query("UPDATE tool_steps SET state = 'failed', ended_at = ? WHERE run_id = ? AND state = 'running'")
			.run(endedAt, runId);
		return rows.map(row => ({ ...toolStepFromRow(row), state: "failed", endedAt }));
	}

	listToolStepsForRun(runId: string): BotToolStep[] {
		return (
			this.#db.query("SELECT * FROM tool_steps WHERE run_id = ? ORDER BY started_at ASC").all(runId) as ToolStepRow[]
		).map(toolStepFromRow);
	}

	listToolSteps(botId?: string, limit = 300): BotToolStep[] {
		const rows = botId
			? (this.#db
					.query("SELECT * FROM tool_steps WHERE bot_id = ? ORDER BY started_at DESC LIMIT ?")
					.all(botId, limit) as ToolStepRow[])
			: (this.#db.query("SELECT * FROM tool_steps ORDER BY started_at DESC LIMIT ?").all(limit) as ToolStepRow[]);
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
		const rows = this.#db.query(sql).all(...params) as ToolStepRow[];
		return rows.reverse().map(toolStepFromRow);
	}

	createGroup(input: CreateGroupInput & { ownerBotId?: string | null }): BotGroup {
		const now = Date.now();
		const memberIds = [...new Set(input.memberIds)].filter(Boolean);
		const kind: BotGroupKind = input.kind === "mission" ? "mission" : "persistent";
		const mode: BotGroup["mode"] = input.mode ?? "admin";
		let adminBotId: string | null;
		if (input.adminBotId !== undefined) {
			adminBotId = input.adminBotId !== null && memberIds.includes(input.adminBotId) ? input.adminBotId : null;
		} else {
			adminBotId = mode === "admin" ? (memberIds[0] ?? null) : null;
		}
		const explicitOwner = (input as CreateGroupInput & { ownerBotId?: string | null }).ownerBotId;
		const ownerBotId =
			explicitOwner !== undefined
				? explicitOwner !== null && memberIds.includes(explicitOwner)
					? explicitOwner
					: null
				: adminBotId;
		const group: BotGroup = {
			id: randomUUID(),
			name: input.name.trim() || "Team Chat",
			notice: input.notice?.trim() ?? "",
			memberIds,
			adminBotId,
			ownerBotId,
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
			.query(
				"INSERT INTO groups(id, name, notice, member_ids, admin_bot_id, owner_bot_id, mode, work_dir, kind, origin_bot_id, origin_run_id, archived, section, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
				group.kind ?? "persistent",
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
		return (this.#db.query("SELECT * FROM groups ORDER BY created_at ASC").all() as GroupRow[]).map(groupFromRow);
	}

	getGroup(id: string): BotGroup | null {
		const row = this.#db.query("SELECT * FROM groups WHERE id = ?").get(id) as GroupRow | null;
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
		let ownerBotId =
			patch.ownerBotId !== undefined
				? (patch.ownerBotId ?? null)
				: patch.adminBotId !== undefined
					? adminBotId
					: (current.ownerBotId ?? null);
		if (ownerBotId !== null && !memberIds.includes(ownerBotId)) {
			ownerBotId = nextMode === "admin" ? (adminBotId ?? memberIds[0] ?? null) : null;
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
			.query(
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
				next.kind ?? "persistent",
				next.archived ? 1 : 0,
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
		if (ownerBotId !== null && !current.memberIds.includes(ownerBotId)) {
			throw new Error("Group owner must be a member of the group.");
		}
		const updatedAt = Date.now();
		this.#db
			.query("UPDATE groups SET owner_bot_id = ?, updated_at = ? WHERE id = ?")
			.run(ownerBotId, updatedAt, groupId);
		return {
			...current,
			ownerBotId,
			updatedAt,
		};
	}

	deleteGroup(id: string): BotAgentWait[] {
		return this.#db.transaction(() => {
			this.#db.query("DELETE FROM bot_group_sessions WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM group_messages WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM tool_steps WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM approvals WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM delegations WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM queued_runs WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM runs WHERE group_id = ?").run(id);
			const closedWaits = this.#closeOpenWaitsForColumn("group_id", id, "Linked group was deleted.", true);
			this.#db.query("UPDATE agent_waits SET group_id = NULL WHERE group_id = ?").run(id);
			this.#db.query("UPDATE routines SET target_group_id = NULL WHERE target_group_id = ?").run(id);
			this.#db
				.query(
					"UPDATE routine_proposals SET target_group_id = NULL WHERE target_group_id = ? AND state = 'pending'",
				)
				.run(id);
			this.#db.query("DELETE FROM bot_memory WHERE scope = 'group' AND scope_id = ?").run(id);
			this.#memory.deleteScope("group", id);
			this.#db
				.query("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'")
				.run(`session_file:%:group:${escapeLikePattern(id)}`);
			this.#db.query("DELETE FROM read_cursors WHERE target_key = ?").run(`group:${id}`);
			this.#db.query("DELETE FROM groups WHERE id = ?").run(id);
			return closedWaits;
		})();
	}

	hasNonOpeningBotGroupMessageForRun(groupId: string, runId: string): boolean {
		const row = this.#db
			.query(
				"SELECT 1 FROM group_messages WHERE group_id = ? AND run_id = ? AND sender_kind = 'bot' AND COALESCE(stance, '') != 'opening' LIMIT 1",
			)
			.get(groupId, runId) as { 1: number } | null;
		return row !== null;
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
		const stance = meta?.stance ?? null;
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
		this.#db
			.query(
				"INSERT INTO group_messages(id, group_id, run_id, sender_kind, sender_bot_id, companion_label, content, mentions, intent, session_id, round, stance, view_card_json, attachments_json, client_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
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
		id?: string;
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
		const now = input.startedAt ?? Date.now();
		const cleanLabels = input.participantLabels
			? Object.fromEntries(
					Object.entries(input.participantLabels)
						.filter(([, v]) => typeof v === "string" && v.trim().length > 0)
						.map(([k, v]) => [k, v.trim()]),
				)
			: {};
		const ownerBotId = input.ownerBotId !== undefined ? input.ownerBotId : (input.initiatedByBotId ?? null);
		const interBotReplyCount = Math.max(0, Math.floor(input.interBotReplyCount ?? 0));
		const session: BotGroupSession = {
			id: input.id?.trim() || randomUUID(),
			groupId: input.groupId,
			groupName: input.groupName,
			initiatedByBotId: input.initiatedByBotId ?? null,
			...(ownerBotId != null ? { ownerBotId } : {}),
			originRunId: input.originRunId ?? null,
			topic: input.topic.trim(),
			status: input.status ?? "running",
			currentRound: input.currentRound ?? 1,
			maxRounds: input.maxRounds,
			participantIds: [...new Set(input.participantIds)].filter(Boolean),
			...(Object.keys(cleanLabels).length > 0 ? { participantLabels: cleanLabels } : {}),
			activeSpeakerIds: [...new Set(input.activeSpeakerIds ?? [])].filter(Boolean),
			passedByRound: input.passedByRound ? { ...input.passedByRound } : {},
			conclusionSummary: input.conclusionSummary ?? null,
			humanIntervened: input.humanIntervened === true,
			syncWithOrigin: input.syncWithOrigin === true,
			...(interBotReplyCount > 0 ? { interBotReplyCount } : {}),
			startedAt: now,
			endedAt: input.endedAt ?? null,
		};
		this.#db
			.query(`
				INSERT INTO bot_group_sessions(
					id, group_id, group_name, initiated_by_bot_id, owner_bot_id, origin_run_id, topic, status,
					current_round, max_rounds, participant_ids, participant_labels, active_speaker_ids, passed_by_round,
					conclusion_summary, human_intervened, sync_with_origin, inter_bot_reply_count, started_at, ended_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`)
			.run(
				session.id,
				session.groupId,
				session.groupName,
				session.initiatedByBotId,
				ownerBotId,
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
		const nextOwnerBotId = patch.ownerBotId !== undefined ? patch.ownerBotId : (current.ownerBotId ?? null);
		const nextInterBotReplyCount =
			patch.interBotReplyCount !== undefined
				? Math.max(0, Math.floor(patch.interBotReplyCount))
				: (current.interBotReplyCount ?? 0);
		const next: BotGroupSession = {
			...current,
			...patch,
			...(nextOwnerBotId != null ? { ownerBotId: nextOwnerBotId } : {}),
			...(nextInterBotReplyCount > 0 ? { interBotReplyCount: nextInterBotReplyCount } : {}),
			participantIds: patch.participantIds
				? [...new Set(patch.participantIds)].filter(Boolean)
				: current.participantIds,
			...(Object.keys(mergedLabels).length > 0 ? { participantLabels: mergedLabels } : {}),
			activeSpeakerIds: patch.activeSpeakerIds
				? [...new Set(patch.activeSpeakerIds)].filter(Boolean)
				: current.activeSpeakerIds,
			passedByRound: patch.passedByRound ? { ...patch.passedByRound } : current.passedByRound,
		};
		if (nextOwnerBotId == null) {
			delete next.ownerBotId;
		}
		if (nextInterBotReplyCount <= 0) {
			delete next.interBotReplyCount;
		}
		if (Object.keys(mergedLabels).length === 0) {
			delete next.participantLabels;
		}
		this.#db
			.query(`
				UPDATE bot_group_sessions SET
					group_name = ?, owner_bot_id = ?, topic = ?, status = ?, current_round = ?, max_rounds = ?,
					participant_ids = ?, participant_labels = ?, active_speaker_ids = ?, passed_by_round = ?,
					conclusion_summary = ?, human_intervened = ?, sync_with_origin = ?, inter_bot_reply_count = ?, ended_at = ?
				WHERE id = ?
			`)
			.run(
				next.groupName,
				nextOwnerBotId,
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
		const row = this.#db.query("SELECT * FROM bot_group_sessions WHERE id = ?").get(id) as GroupSessionRow | null;
		return row ? groupSessionFromRow(row) : null;
	}

	getActiveGroupSession(groupId: string): BotGroupSession | null {
		const row = this.#db
			.query(
				"SELECT * FROM bot_group_sessions WHERE group_id = ? AND status IN ('running', 'paused') ORDER BY started_at DESC, rowid DESC LIMIT 1",
			)
			.get(groupId) as GroupSessionRow | null;
		return row ? groupSessionFromRow(row) : null;
	}

	listGroupSessions(options?: { groupId?: string; groupIds?: readonly string[]; limit?: number }): BotGroupSession[] {
		const limit = clampStoreLimit(options?.limit ?? 30, 30, 200);
		if (options?.groupId) {
			const rows = this.#db
				.query("SELECT * FROM bot_group_sessions WHERE group_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?")
				.all(options.groupId, limit) as GroupSessionRow[];
			return rows.map(groupSessionFromRow);
		}
		if (options?.groupIds) {
			const uniqueIds = [...new Set(options.groupIds.filter(Boolean))];
			if (uniqueIds.length === 0) return [];
			const placeholders = uniqueIds.map(() => "?").join(", ");
			const rows = this.#db
				.query(
					`SELECT * FROM bot_group_sessions WHERE group_id IN (${placeholders}) ORDER BY started_at DESC, rowid DESC LIMIT ?`,
				)
				.all(...uniqueIds, limit) as GroupSessionRow[];
			return rows.map(groupSessionFromRow);
		}
		const rows = this.#db
			.query("SELECT * FROM bot_group_sessions ORDER BY started_at DESC, rowid DESC LIMIT ?")
			.all(limit) as GroupSessionRow[];
		return rows.map(groupSessionFromRow);
	}

	listGroupMessagesForSession(sessionId: string, limit = 250): BotGroupMessage[] {
		const safeLimit = clampStoreLimit(limit, 250, 2000);
		const rows = this.#db
			.query(
				`SELECT * FROM (
					SELECT *, rowid AS _ord_row FROM group_messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
				) ORDER BY created_at ASC, _ord_row ASC`,
			)
			.all(sessionId, safeLimit) as GroupMessageRow[];
		return rows.map(groupMessageFromRow);
	}

	updateGroupMessageViewCard(
		messageId: string,
		patch: { state: "answered" | "dismissed"; answer?: string },
		expectedGroupId?: string,
	): BotGroupMessage | null {
		const row = (
			expectedGroupId
				? this.#db
						.query("SELECT * FROM group_messages WHERE id = ? AND group_id = ?")
						.get(messageId, expectedGroupId)
				: this.#db.query("SELECT * FROM group_messages WHERE id = ?").get(messageId)
		) as GroupMessageRow | null;
		if (!row) return null;
		const msg = groupMessageFromRow(row);
		if (!msg.viewCard) return null;
		const nextCard = {
			...msg.viewCard,
			state: patch.state,
			...(patch.answer !== undefined ? { answer: patch.answer } : {}),
		};
		this.#db
			.query("UPDATE group_messages SET view_card_json = ? WHERE id = ?")
			.run(JSON.stringify(nextCard), messageId);
		return { ...msg, viewCard: nextCard };
	}

	listGroupMessages(
		groupId?: string,
		limit = 250,
		beforeCreatedAt?: number,
		afterCreatedAt?: number,
	): BotGroupMessage[] {
		const safeLimit = clampStoreLimit(limit, 250, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
		const hasAfter = !hasBefore && typeof afterCreatedAt === "number" && Number.isFinite(afterCreatedAt);
		if (groupId) {
			const rows = (
				hasBefore
					? this.#db
							.query(`
								SELECT * FROM (
									SELECT *, rowid AS _ord_row FROM group_messages WHERE group_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?
								) ORDER BY created_at ASC, _ord_row ASC
							`)
							.all(groupId, beforeCreatedAt, safeLimit)
					: hasAfter
						? this.#db
								.query(`
									SELECT *, rowid AS _ord_row FROM group_messages WHERE group_id = ? AND created_at >= ? ORDER BY created_at ASC, _ord_row ASC LIMIT ?
								`)
								.all(groupId, afterCreatedAt, safeLimit)
						: this.#db
								.query(`
									SELECT * FROM (
										SELECT *, rowid AS _ord_row FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
									) ORDER BY created_at ASC, _ord_row ASC
								`)
								.all(groupId, safeLimit)
			) as GroupMessageRow[];
			return rows.map(groupMessageFromRow);
		}
		const groups = this.listGroups();
		if (groups.length === 0) return [];
		const perGroupLimit = Math.max(1, Math.min(safeLimit, Math.floor(safeLimit / groups.length)));
		const stmt = hasBefore
			? this.#db.query(
					"SELECT * FROM group_messages WHERE group_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
				)
			: this.#db.query(
					"SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
				);
		const collected: BotGroupMessage[] = [];
		for (const group of groups) {
			const rows = (
				hasBefore ? stmt.all(group.id, beforeCreatedAt, perGroupLimit) : stmt.all(group.id, perGroupLimit)
			) as GroupMessageRow[];
			for (let i = rows.length - 1; i >= 0; i -= 1) {
				collected.push(groupMessageFromRow(rows[i]!));
			}
		}
		collected.sort((a, b) => a.createdAt - b.createdAt);
		return collected;
	}

	hasGroupResultForRun(groupId: string, runId: string, senderBotId: string): boolean {
		const row = this.#db
			.query(
				"SELECT 1 FROM group_messages WHERE group_id = ? AND run_id = ? AND sender_bot_id = ? AND intent = 'result' LIMIT 1",
			)
			.get(groupId, runId, senderBotId);
		return Boolean(row);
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
		extra?: {
			fromBotName?: string | null;
			toBotName?: string | null;
			swarmBatchId?: string | null;
			supersedesWorkRef?: string | null;
		},
	): BotDelegation {
		return this.#db.transaction(() => {
			const nextNum = Number(this.getSetting("delegation.seq") ?? "0") + 1;
			this.setSetting("delegation.seq", String(nextNum));
			const now = Date.now();
			const cleanSummary = summary?.trim() || null;
			const cleanGroupId = groupId?.trim() || null;
			const cleanFromRunId = fromRunId?.trim() || null;
			const cleanParentWorkRef = parentWorkRef?.trim() || null;
			const cleanHandoffMode = handoffMode === "assign" || handoffMode === "transfer" ? handoffMode : null;
			const cleanFromBotName = extra?.fromBotName?.trim() || this.getBot(fromBotId)?.name || null;
			const cleanToBotName = extra?.toBotName?.trim() || this.getBot(toBotId)?.name || null;
			const cleanSwarmBatchId = extra?.swarmBatchId?.trim() || null;
			const cleanSupersedesWorkRef = extra?.supersedesWorkRef?.trim().replace(/^#/, "") || null;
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
			this.#db
				.query(
					"INSERT INTO delegations(id, work_ref, from_bot_id, from_bot_name, to_bot_id, to_bot_name, goal, summary, group_id, from_run_id, parent_work_ref, swarm_batch_id, supersedes_work_ref, handoff_mode, state, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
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
		})();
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
		const dmRows = this.#db
			.query(
				`SELECT id, bot_id, run_id, thread_id, role, source, sender_bot_id, content, created_at
				FROM messages
				WHERE content LIKE ? ESCAPE '\\' AND role IN ('user', 'assistant')
				ORDER BY created_at DESC LIMIT ?`,
			)
			.all(pattern, safeLimit) as Array<{
			id: string;
			bot_id: string;
			run_id: string | null;
			thread_id: string | null;
			role: string;
			source: string | null;
			sender_bot_id: string | null;
			content: string;
			created_at: number;
		}>;
		const grpRows = this.#db
			.query(
				`SELECT id, group_id, run_id, sender_kind, sender_bot_id, companion_label, content, created_at
				FROM group_messages
				WHERE content LIKE ? ESCAPE '\\' AND sender_kind IN ('user', 'bot')
				ORDER BY created_at DESC LIMIT ?`,
			)
			.all(pattern, safeLimit) as Array<{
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
				.map(row => {
					const hit: BotMessageSearchHit & { threadId?: string | null } = {
						targetKind: "bot" as const,
						targetId: row.bot_id,
						messageId: row.id,
						runId: row.run_id,
						...(row.thread_id ? { threadId: row.thread_id } : {}),
						senderName: row.role === "user" ? "You" : (botMap.get(row.sender_bot_id ?? row.bot_id) ?? "Bot"),
						senderBotId: row.role === "user" ? null : (row.sender_bot_id ?? row.bot_id),
						snippet: makeSnippet(row.content),
						createdAt: row.created_at,
					};
					return hit;
				}),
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
		const row = this.#db.query("SELECT * FROM delegations WHERE id = ?").get(id) as DelegationRow | null;
		if (!row) return null;
		const current = delegationFromRow(row);
		const next: BotDelegation = { ...current, ...patch, updatedAt: Date.now() };
		this.#db
			.query("UPDATE delegations SET state = ?, result = ?, updated_at = ? WHERE id = ?")
			.run(next.state, next.result, next.updatedAt, next.id);
		return next;
	}

	getDelegationByWorkRef(workRef: string): BotDelegation | null {
		const clean = workRef.trim().replace(/^#/, "");
		if (!clean) return null;
		const row = this.#db
			.query("SELECT * FROM delegations WHERE work_ref = ? ORDER BY created_at DESC LIMIT 1")
			.get(clean) as DelegationRow | null;
		return row ? delegationFromRow(row) : null;
	}

	listDelegations(limit = 100): BotDelegation[] {
		const safeLimit = clampStoreLimit(limit, 100, 5_000);
		const activeRows = this.#db
			.query("SELECT * FROM delegations WHERE state IN ('running', 'queued', 'waiting') ORDER BY created_at DESC")
			.all() as DelegationRow[];
		const terminalRows = this.#db
			.query(
				"SELECT * FROM delegations WHERE state NOT IN ('running', 'queued', 'waiting') ORDER BY created_at DESC LIMIT ?",
			)
			.all(safeLimit) as DelegationRow[];
		return [...activeRows, ...terminalRows].sort((a, b) => b.created_at - a.created_at).map(delegationFromRow);
	}

	clearDelegationsForBot(botId: string): void {
		this.#db.query("DELETE FROM delegations WHERE from_bot_id = ? AND group_id IS NULL").run(botId);
	}

	clearDmRunsForBot(botId: string): void {
		this.#db
			.query(
				"DELETE FROM tool_steps WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ? AND group_id IS NULL AND routine_id IS NULL)",
			)
			.run(botId);
		this.#db.query("DELETE FROM runs WHERE bot_id = ? AND group_id IS NULL AND routine_id IS NULL").run(botId);
	}

	get memoryRevision(): number {
		return this.#memory.revision;
	}

	addMemory(scope: "bot" | "group", scopeId: string, text: string, author: string): number {
		const res = this.#memory.add({ scope, scopeId, content: text, author, kind: "fact" });
		return res.count;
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
		return this.#memory.list(filter);
	}

	findConflictCandidates(
		scope: BotMemoryScope,
		scopeId: string,
		content: string,
		options?: { keywords?: readonly string[]; excludeId?: string; limit?: number; now?: number },
	): BotMemoryConflictCandidate[] {
		return this.#memory.findConflictCandidates(scope, scopeId, content, options);
	}

	searchMemories(
		scopes: readonly BotMemoryScopeRef[],
		query: string,
		limit = 12,
		options?: { includeInvalidated?: boolean },
	): BotMemoryItem[] {
		return this.#memory.search(scopes, query, limit, Date.now(), options);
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

	// ---- Executive Engine Delegates ----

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

	markAllBriefingsRead(botId?: string, now = Date.now()): number {
		const cleanBotId = botId?.trim();
		const res = cleanBotId
			? this.#db
					.query("UPDATE bot_briefings SET read_at = ? WHERE read_at IS NULL AND bot_id = ?")
					.run(now, cleanBotId)
			: this.#db.query("UPDATE bot_briefings SET read_at = ? WHERE read_at IS NULL").run(now);
		return Number(res.changes);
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
		return this.#memory.computeTopicWeights(options);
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

	expireStaleDeferredApprovalsReturning(
		maxAgeMs: number,
		now = Date.now(),
		excludeIds?: ReadonlySet<string>,
	): BotDeferredApproval[] {
		if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return [];
		const cutoff = now - Math.floor(maxAgeMs);
		return this.#db.transaction(() => {
			const rows = this.#db
				.query("SELECT id FROM bot_deferred_approvals WHERE status = 'pending' AND created_at <= ?")
				.all(cutoff) as Array<{ id: string }>;
			const expired: BotDeferredApproval[] = [];
			for (const row of rows) {
				if (excludeIds?.has(row.id)) continue;
				const { approval, transitioned } = this.#memory.resolveDeferredApprovalIfPending(
					row.id,
					"expired",
					"Expired automatically",
					now,
				);
				if (transitioned && approval) expired.push(approval);
			}
			return expired;
		})();
	}

	reconcileExpiredDeferredApprovalToApproved(
		id: string,
		resolutionNote?: string | null,
		now = Date.now(),
	): BotDeferredApproval | null {
		const cleanNote = resolutionNote ? redactBotSecrets(resolutionNote.trim()).slice(0, 1_000) : null;
		const res = this.#db
			.query(
				"UPDATE bot_deferred_approvals SET status = 'approved', resolved_at = ?, resolution_note = ? WHERE id = ? AND status = 'expired'",
			)
			.run(now, cleanNote, id);
		if (Number(res.changes) === 0) return null;
		return this.#memory.getDeferredApproval(id);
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

	expireStaleHumanRequestsReturning(
		maxAgeMs: number,
		now = Date.now(),
		excludeIds?: ReadonlySet<string>,
	): BotHumanRequest[] {
		if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return [];
		const cutoff = now - Math.floor(maxAgeMs);
		return this.#db.transaction(() => {
			const rows = this.#db
				.query("SELECT id FROM bot_human_requests WHERE status = 'pending' AND created_at <= ?")
				.all(cutoff) as Array<{ id: string }>;
			const expired: BotHumanRequest[] = [];
			for (const row of rows) {
				if (excludeIds?.has(row.id)) continue;
				const { request, transitioned } = this.#memory.resolveHumanRequestIfPending(
					row.id,
					"expired",
					"Expired automatically",
					now,
				);
				if (transitioned && request) expired.push(request);
			}
			return expired;
		})();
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

	// ---- Companion Mesh Snapshots ----

	upsertCompanionSnapshot(record: StoredCompanionSnapshot): void {
		this.#db
			.query(
				`INSERT INTO companion_snapshots(node_id, hostname, platform, capabilities_json, snapshot_json, last_seen_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(node_id) DO UPDATE SET
					hostname = excluded.hostname,
					platform = excluded.platform,
					capabilities_json = excluded.capabilities_json,
					snapshot_json = CASE
						WHEN excluded.snapshot_json != '{}' THEN excluded.snapshot_json
						ELSE companion_snapshots.snapshot_json
					END,
					last_seen_at = excluded.last_seen_at`,
			)
			.run(
				record.nodeId,
				record.hostname,
				record.platform,
				JSON.stringify(record.capabilities),
				record.snapshot ? JSON.stringify(record.snapshot) : "{}",
				record.lastSeenAt,
			);
	}

	getCompanionSnapshot(nodeId: string): StoredCompanionSnapshot | null {
		const row = this.#db
			.query("SELECT * FROM companion_snapshots WHERE node_id = ?")
			.get(nodeId) as CompanionSnapshotRow | null;
		return row ? companionSnapshotFromRow(row) : null;
	}

	listCompanionSnapshots(): StoredCompanionSnapshot[] {
		const rows = this.#db
			.query("SELECT * FROM companion_snapshots ORDER BY last_seen_at DESC")
			.all() as CompanionSnapshotRow[];
		return rows.map(companionSnapshotFromRow);
	}

	deleteCompanionSnapshot(nodeId: string): boolean {
		const res = this.#db.query("DELETE FROM companion_snapshots WHERE node_id = ?").run(nodeId);
		return Number(res.changes) > 0;
	}

	pinnedMemorySummary(scopes: readonly BotMemoryScopeRef[], maxChars = 3_000): string {
		return this.#memory.pinnedSummary(scopes, maxChars);
	}

	recentMemoryUpdates(scopes: readonly BotMemoryScopeRef[], sinceMs: number, limit = 15): BotMemoryItem[] {
		return this.#memory.updatedSince(scopes, sinceMs, limit);
	}

	createPairingCode(
		ttlMs = 10 * 60_000,
		now = Date.now(),
		options?: { revokePrevious?: boolean },
	): { code: string; expiresAt: number } {
		this.#db.query("DELETE FROM pairing_codes WHERE expires_at <= ? OR used_at IS NOT NULL").run(now - 60_000);
		if (options?.revokePrevious !== false) {
			this.#db.query("UPDATE pairing_codes SET used_at = ? WHERE used_at IS NULL").run(now);
		}
		const code = generatePairingCode(8);
		const expiresAt = now + Math.max(30_000, ttlMs);
		this.#db
			.query("INSERT INTO pairing_codes(code_hash, expires_at, used_at, created_at) VALUES (?, ?, NULL, ?)")
			.run(sha256Hex(code), expiresAt, now);
		return { code, expiresAt };
	}

	hasActivePairingCode(rawCode: string, now = Date.now()): boolean {
		const normalized = normalizePairingCode(rawCode);
		if (!normalized) return false;
		const row = this.#db
			.query("SELECT 1 FROM pairing_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? LIMIT 1")
			.get(sha256Hex(normalized), now) as { 1: number } | null;
		return row !== null;
	}

	consumePairingCode(rawCode: string, now = Date.now()): boolean {
		const normalized = normalizePairingCode(rawCode);
		if (!normalized) return false;
		const res = this.#db
			.query("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?")
			.run(now, sha256Hex(normalized), now);
		return Number(res.changes) === 1;
	}

	issueApiToken(name = "Desktop Client", now = Date.now()): IssuedBotApiToken {
		const id = randomUUID();
		const token = randomBytes(32).toString("base64url");
		const cleanName = name.trim().slice(0, 80) || "Desktop Client";
		this.#db
			.query(
				"INSERT INTO api_tokens(id, name, token_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, NULL, NULL)",
			)
			.run(id, cleanName, sha256Hex(token), now);
		return { id, name: cleanName, token, createdAt: now };
	}

	importLegacyApiToken(token: string, name = "Primary Client", now = Date.now()): BotApiTokenSummary {
		const hash = sha256Hex(token);
		let summary: BotApiTokenSummary | null = null;
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const existing = this.#db
				.query("SELECT * FROM api_tokens WHERE token_hash = ?")
				.get(hash) as ApiTokenRow | null;
			if (existing) {
				summary = {
					id: existing.id,
					name: existing.name,
					createdAt: existing.created_at,
					lastUsedAt: existing.last_used_at,
					revokedAt: existing.revoked_at,
				};
			} else {
				const id = randomUUID();
				this.#db
					.query(
						"INSERT INTO api_tokens(id, name, token_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, NULL, NULL)",
					)
					.run(id, name, hash, now);
				summary = { id, name, createdAt: now, lastUsedAt: null, revokedAt: null };
			}
			// Remove legacy plaintext setting once migrated so rotating this token can never resurrect it on restart (P0-3).
			this.#db.query("DELETE FROM settings WHERE key = 'pairing.token'").run();
			this.#db.exec("COMMIT");
		} catch (error) {
			try {
				this.#db.exec("ROLLBACK");
			} catch {
				// already rolled back
			}
			throw error;
		}
		return summary;
	}

	verifyApiToken(token: string, now = Date.now()): { id: string; name: string } | null {
		if (!token) return null;
		const row = this.#db
			.query("SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL")
			.get(sha256Hex(token)) as ApiTokenRow | null;
		if (!row) return null;
		if (row.last_used_at === null || now - row.last_used_at >= 60_000) {
			this.#db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now, row.id);
		}
		return { id: row.id, name: row.name };
	}

	listApiTokens(): BotApiTokenSummary[] {
		const rows = this.#db.query("SELECT * FROM api_tokens ORDER BY created_at DESC").all() as ApiTokenRow[];
		return rows.map(row => ({
			id: row.id,
			name: row.name,
			createdAt: row.created_at,
			lastUsedAt: row.last_used_at,
			revokedAt: row.revoked_at,
		}));
	}

	revokeApiToken(id: string, now = Date.now()): boolean {
		const res = this.#db
			.query("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
			.run(now, id);
		return Number(res.changes) > 0;
	}

	rotateApiToken(id: string, now = Date.now()): IssuedBotApiToken | null {
		return this.#db.transaction(() => {
			const existing = this.#db
				.query("SELECT * FROM api_tokens WHERE id = ? AND revoked_at IS NULL")
				.get(id) as ApiTokenRow | null;
			if (!existing) return null;
			const nextToken = randomBytes(32).toString("base64url");
			const res = this.#db
				.query(
					"UPDATE api_tokens SET token_hash = ?, created_at = ?, last_used_at = NULL WHERE id = ? AND revoked_at IS NULL",
				)
				.run(sha256Hex(nextToken), now, id);
			if (Number(res.changes) === 0) return null;
			return { id: existing.id, name: existing.name, token: nextToken, createdAt: now };
		})();
	}

	recallMemory(scope: "bot" | "group", scopeId: string, query?: string): string[] {
		return this.#memory.search([{ scope, scopeId }], query ?? "", 20).map(item => item.content);
	}

	tryClaimRoutineOccurrence(routineId: string, botId: string, scheduledFor: number, now = Date.now()): boolean {
		const key = `${routineId}:${scheduledFor}`;
		const res = this.#db
			.query(
				"INSERT OR IGNORE INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, status, created_at) VALUES (?, ?, ?, ?, 'claimed', ?)",
			)
			.run(key, routineId, botId, scheduledFor, now);
		return Number(res.changes) > 0;
	}

	markRoutineOccurrenceStatus(
		routineId: string,
		scheduledFor: number,
		status: "claimed" | "capped" | "skipped",
	): void {
		this.#db
			.query("UPDATE routine_executions SET status = ? WHERE occurrence_key = ?")
			.run(status, `${routineId}:${scheduledFor}`);
	}

	countBotRoutineRunsSince(
		botId: string,
		sinceMs: number,
		options?: { excludeTracks?: readonly BotRoutineTrack[]; onlyTracks?: readonly BotRoutineTrack[] },
	): number {
		if (options?.onlyTracks && options.onlyTracks.length > 0) {
			const placeholders = options.onlyTracks.map(() => "?").join(", ");
			const row = this.#db
				.query(
					`SELECT COUNT(*) as cnt FROM routine_executions re
					INNER JOIN routines r ON r.id = re.routine_id
					WHERE re.bot_id = ? AND re.created_at >= ? AND re.status NOT IN ('capped', 'skipped', 'missed')
					AND r.track IN (${placeholders})`,
				)
				.get(botId, sinceMs, ...options.onlyTracks) as { cnt: number };
			return row.cnt;
		}
		if (options?.excludeTracks && options.excludeTracks.length > 0) {
			const placeholders = options.excludeTracks.map(() => "?").join(", ");
			const syntheticIds = options.excludeTracks.map(track => `track:${track}`);
			const syntheticPlaceholders = syntheticIds.map(() => "?").join(", ");
			const row = this.#db
				.query(
					`SELECT COUNT(*) as cnt FROM routine_executions re
					LEFT JOIN routines r ON r.id = re.routine_id
					WHERE re.bot_id = ? AND re.created_at >= ? AND re.status NOT IN ('capped', 'skipped', 'missed')
					AND (r.track IS NULL OR r.track NOT IN (${placeholders}))
					AND COALESCE(re.routine_id, '') NOT IN (${syntheticPlaceholders})`,
				)
				.get(botId, sinceMs, ...options.excludeTracks, ...syntheticIds) as { cnt: number };
			return row.cnt;
		}
		const row = this.#db
			.query(
				"SELECT COUNT(*) as cnt FROM routine_executions WHERE bot_id = ? AND created_at >= ? AND status NOT IN ('capped', 'skipped', 'missed')",
			)
			.get(botId, sinceMs) as { cnt: number };
		return row.cnt;
	}

	getRoutineExecutionStats(sinceMs: number, botId?: string): RoutineExecutionStatSummary[] {
		const routines = this.listRoutines(botId);
		const rows = (
			botId
				? this.#db
						.query(
							"SELECT routine_id, status, COUNT(*) as cnt FROM routine_executions WHERE bot_id = ? AND created_at >= ? GROUP BY routine_id, status",
						)
						.all(botId, sinceMs)
				: this.#db
						.query(
							"SELECT routine_id, status, COUNT(*) as cnt FROM routine_executions WHERE created_at >= ? GROUP BY routine_id, status",
						)
						.all(sinceMs)
		) as Array<{ routine_id: string; status: string; cnt: number }>;
		const statsByRoutine = new Map<
			string,
			{ total: number; succeeded: number; failed: number; capped: number; skipped: number; missed: number }
		>();
		for (const row of rows) {
			const bucket = statsByRoutine.get(row.routine_id) ?? {
				total: 0,
				succeeded: 0,
				failed: 0,
				capped: 0,
				skipped: 0,
				missed: 0,
			};
			const count = Number(row.cnt ?? 0);
			bucket.total += count;
			if (row.status === "succeeded") bucket.succeeded += count;
			else if (row.status === "failed") bucket.failed += count;
			else if (row.status === "capped") bucket.capped += count;
			else if (row.status === "skipped") bucket.skipped += count;
			else if (row.status === "missed") bucket.missed += count;
			statsByRoutine.set(row.routine_id, bucket);
		}
		return routines.map(r => {
			const b = statsByRoutine.get(r.id);
			return {
				routineId: r.id,
				botId: r.botId,
				name: r.name,
				track: r.track ?? null,
				enabled: r.enabled,
				totalRuns: b?.total ?? 0,
				succeeded: b?.succeeded ?? 0,
				failed: b?.failed ?? 0,
				capped: b?.capped ?? 0,
				skipped: b?.skipped ?? 0,
				missed: b?.missed ?? 0,
				consecutiveFailures: r.consecutiveFailures ?? 0,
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
			.query(
				`INSERT OR IGNORE INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, 'succeeded', 0, ?, ?)`,
			)
			.run(key, routineId, botId, now, runId, now, now);
	}

	resetRoutineFailures(routineId: string, now = Date.now()): void {
		this.#db.query("UPDATE routines SET consecutive_failures = 0, updated_at = ? WHERE id = ?").run(now, routineId);
		this.#db
			.query(
				"UPDATE routine_executions SET consecutive_failures = 0, updated_at = ? WHERE routine_id = ? AND consecutive_failures > 0",
			)
			.run(now, routineId);
	}

	getRoutineConsecutiveFailures(routineId: string): number {
		const row = this.#db.query("SELECT consecutive_failures FROM routines WHERE id = ?").get(routineId) as {
			consecutive_failures: number | null;
		} | null;
		return row?.consecutive_failures ?? 0;
	}

	recordRoutineOutcome(
		routineId: string,
		botId: string,
		scheduledFor: number,
		outcome: "succeeded" | "failed",
		runId: string,
		now = Date.now(),
	): number {
		return this.#db.transaction(() => {
			const key = `${routineId}:${scheduledFor}`;
			const prevFailures = this.getRoutineConsecutiveFailures(routineId);
			const nextFailures = outcome === "succeeded" ? 0 : prevFailures + 1;
			this.#db.query("UPDATE routines SET consecutive_failures = ? WHERE id = ?").run(nextFailures, routineId);
			this.#db
				.query(
					`INSERT INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(occurrence_key) DO UPDATE SET run_id = excluded.run_id, status = excluded.status, consecutive_failures = excluded.consecutive_failures, updated_at = excluded.updated_at`,
				)
				.run(key, routineId, botId, scheduledFor, runId, outcome, nextFailures, now, now);
			return nextFailures;
		})();
	}

	failStaleToolStepsAndDelegations(now = Date.now()): void {
		this.#db.query("UPDATE tool_steps SET state = 'failed', ended_at = ? WHERE state = 'running'").run(now);
		this.#db
			.query(
				`UPDATE delegations
				 SET state = 'failed',
				     result = CASE
				       WHEN state = 'waiting' AND result IS NOT NULL AND result != '' THEN 'Host restarted (was waiting: ' || result || ')'
				       ELSE COALESCE(result, 'Host restarted')
				     END,
				     updated_at = ?
				 WHERE state IN ('queued', 'running', 'waiting')`,
			)
			.run(now);
		this.#db
			.query(
				"UPDATE bot_group_sessions SET status = 'interrupted', active_speaker_ids = '[]', ended_at = ? WHERE status = 'running'",
			)
			.run(now);
	}

	createCheckBack(botId: string, note: string, fireAt: number, suppressNoop = true): BotCheckBack {
		return this.#db.transaction(() => {
			const pending = this.#db
				.query("SELECT COUNT(*) as cnt FROM check_backs WHERE bot_id = ? AND status = 'pending'")
				.get(botId) as { cnt: number };
			if (pending.cnt >= MAX_PENDING_CHECK_BACKS_PER_BOT) {
				throw new Error(`Check-back limit (${MAX_PENDING_CHECK_BACKS_PER_BOT}) reached for this bot.`);
			}
			const cb: BotCheckBack = {
				id: randomUUID(),
				botId,
				note: note.trim(),
				fireAt,
				status: "pending",
				suppressNoop,
				createdAt: Date.now(),
				firedAt: null,
			};
			this.#db
				.query(
					"INSERT INTO check_backs(id, bot_id, note, fire_at, status, suppress_noop, created_at, fired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(cb.id, cb.botId, cb.note, cb.fireAt, cb.status, cb.suppressNoop ? 1 : 0, cb.createdAt, cb.firedAt);
			return cb;
		})();
	}

	dueCheckBacks(now = Date.now()): BotCheckBack[] {
		const rows = this.#db
			.query("SELECT * FROM check_backs WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at ASC")
			.all(now) as CheckBackRow[];
		return rows.map(checkBackFromRow);
	}

	markCheckBackFired(id: string, now = Date.now()): boolean {
		const res = this.#db
			.query("UPDATE check_backs SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'")
			.run(now, id);
		return Number(res.changes) === 1;
	}

	listCheckBacks(botId: string): BotCheckBack[] {
		const rows = this.#db
			.query("SELECT * FROM check_backs WHERE bot_id = ? ORDER BY fire_at ASC LIMIT 100")
			.all(botId) as CheckBackRow[];
		return rows.map(checkBackFromRow);
	}

	listWebhooks(botId?: string): BotWebhook[] {
		const rows = (
			botId
				? this.#db.query("SELECT * FROM bot_webhooks WHERE bot_id = ? ORDER BY created_at DESC").all(botId)
				: this.#db.query("SELECT * FROM bot_webhooks ORDER BY created_at DESC").all()
		) as WebhookRow[];
		return rows.map(webhookFromRow);
	}

	getWebhook(id: string): StoredBotWebhook | null {
		const row = this.#db.query("SELECT * FROM bot_webhooks WHERE id = ?").get(id) as WebhookRow | null;
		if (!row) return null;
		return { ...webhookFromRow(row), secret: row.secret };
	}

	createWebhook(input: CreateBotWebhookInput): { webhook: BotWebhook; secret: string } {
		const name = input.name.trim().slice(0, 80);
		if (!name) throw new Error("Webhook name is required.");
		const now = Date.now();
		const id = randomUUID();
		const secret = randomBytes(32).toString("base64url");
		const promptTemplate =
			input.promptTemplate?.trim() || "Handle this incoming webhook event concisely and summarize what changed.";
		const enabled = input.enabled !== false;
		const rateLimitPerMin =
			typeof input.rateLimitPerMin === "number" && Number.isFinite(input.rateLimitPerMin)
				? Math.max(1, Math.min(60, Math.round(input.rateLimitPerMin)))
				: 10;
		this.#db
			.query(
				`INSERT INTO bot_webhooks(id, bot_id, name, secret, prompt_template, enabled, rate_limit_per_min, last_fired_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
			)
			.run(id, input.botId, name, secret, promptTemplate, enabled ? 1 : 0, rateLimitPerMin, now, now);
		const stored = this.getWebhook(id)!;
		const { secret: _s, ...pub } = stored;
		return { webhook: pub, secret };
	}

	updateWebhook(id: string, patch: UpdateBotWebhookInput): BotWebhook | null {
		const current = this.getWebhook(id);
		if (!current) return null;
		const name = patch.name !== undefined ? patch.name.trim().slice(0, 80) || current.name : current.name;
		const promptTemplate =
			patch.promptTemplate !== undefined
				? patch.promptTemplate.trim() || current.promptTemplate
				: current.promptTemplate;
		const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
		const rateLimitPerMin =
			patch.rateLimitPerMin !== undefined && Number.isFinite(patch.rateLimitPerMin)
				? Math.max(1, Math.min(60, Math.round(patch.rateLimitPerMin)))
				: current.rateLimitPerMin;
		const now = Date.now();
		this.#db
			.query(
				"UPDATE bot_webhooks SET name = ?, prompt_template = ?, enabled = ?, rate_limit_per_min = ?, updated_at = ? WHERE id = ?",
			)
			.run(name, promptTemplate, enabled ? 1 : 0, rateLimitPerMin, now, id);
		const updated = this.getWebhook(id);
		if (!updated) return null;
		const { secret: _s, ...pub } = updated;
		return pub;
	}

	deleteWebhook(id: string): boolean {
		this.#db.query("DELETE FROM webhook_deliveries WHERE webhook_id = ?").run(id);
		const res = this.#db.query("DELETE FROM bot_webhooks WHERE id = ?").run(id);
		return Number(res.changes) > 0;
	}

	rotateWebhookSecret(id: string): { webhook: BotWebhook; secret: string } | null {
		const current = this.getWebhook(id);
		if (!current) return null;
		const nextSecret = randomBytes(32).toString("base64url");
		const now = Date.now();
		this.#db.query("UPDATE bot_webhooks SET secret = ?, updated_at = ? WHERE id = ?").run(nextSecret, now, id);
		const updated = this.getWebhook(id);
		if (!updated) return null;
		const { secret: _s, ...pub } = updated;
		return { webhook: pub, secret: nextSecret };
	}

	markWebhookFired(id: string, now = Date.now()): void {
		this.#db.query("UPDATE bot_webhooks SET last_fired_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
	}

	hasWebhookDelivery(webhookId: string, deliveryKey: string, now = Date.now()): boolean {
		this.#db.query("DELETE FROM webhook_deliveries WHERE created_at < ?").run(now - 15 * 60_000);
		const compositeKey = `${webhookId}:${deliveryKey}`;
		const row = this.#db
			.query("SELECT 1 FROM webhook_deliveries WHERE delivery_key = ? LIMIT 1")
			.get(compositeKey) as { 1: number } | null;
		return row !== null;
	}

	tryRecordWebhookDelivery(webhookId: string, deliveryKey: string, now = Date.now()): boolean {
		// Retain delivery dedup keys for 15 minutes.
		this.#db.query("DELETE FROM webhook_deliveries WHERE created_at < ?").run(now - 15 * 60_000);
		const compositeKey = `${webhookId}:${deliveryKey}`;
		const res = this.#db
			.query("INSERT OR IGNORE INTO webhook_deliveries(delivery_key, webhook_id, created_at) VALUES (?, ?, ?)")
			.run(compositeKey, webhookId, now);
		return Number(res.changes) === 1;
	}

	deleteWebhookDelivery(webhookId: string, deliveryKey: string): void {
		const compositeKey = `${webhookId}:${deliveryKey}`;
		this.#db.query("DELETE FROM webhook_deliveries WHERE delivery_key = ?").run(compositeKey);
	}

	countPrecheckSkipsSince(sinceMs: number, botId?: string): number {
		const row = (
			botId
				? this.#db
						.query(
							"SELECT COUNT(*) as cnt FROM audit WHERE action = 'routine.precheck_skipped' AND created_at >= ? AND bot_id = ?",
						)
						.get(sinceMs, botId)
				: this.#db
						.query(
							"SELECT COUNT(*) as cnt FROM audit WHERE action = 'routine.precheck_skipped' AND created_at >= ?",
						)
						.get(sinceMs)
		) as { cnt: number };
		return row.cnt;
	}

	createAgentWait(input: CreateBotAgentWaitInput): BotAgentWait {
		const now = Date.now();
		const id = randomUUID();
		const cleanNote = input.note.trim().slice(0, 4_000);
		if (!cleanNote) throw new Error("Wait note is required.");
		const cleanSummary = input.requestSummary.trim().slice(0, 500) || cleanNote.slice(0, 120);
		const cleanGroupId = input.groupId?.trim() || null;
		const cleanOriginRunId = input.originRunId?.trim() || null;
		const cleanRoutineId = input.routineId?.trim() || null;
		const cleanToken = input.webhookToken?.trim() || null;
		const expiresAt =
			typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) ? Math.floor(input.expiresAt) : null;
		this.#db
			.query(
				`INSERT INTO agent_waits(
					id, bot_id, group_id, origin_run_id, request_summary, note,
					wake_source, routine_id, webhook_token, status, wake_count,
					expires_at, last_woken_at, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, NULL, ?, ?)`,
			)
			.run(
				id,
				input.botId,
				cleanGroupId,
				cleanOriginRunId,
				cleanSummary,
				cleanNote,
				input.wakeSource,
				cleanRoutineId,
				cleanToken,
				expiresAt,
				now,
				now,
			);
		return this.getAgentWait(id)!;
	}

	getAgentWait(id: string): BotAgentWait | null {
		const row = this.#db.query("SELECT * FROM agent_waits WHERE id = ?").get(id) as AgentWaitRow | null;
		return row ? agentWaitFromRow(row) : null;
	}

	getAgentWaitByToken(token: string): BotAgentWait | null {
		const clean = token.trim();
		if (!clean) return null;
		const row = this.#db.query("SELECT * FROM agent_waits WHERE webhook_token = ?").get(clean) as AgentWaitRow | null;
		return row ? agentWaitFromRow(row) : null;
	}

	listAgentWaits(options?: { botId?: string; includeClosed?: boolean; limit?: number }): BotAgentWait[] {
		const limit = clampStoreLimit(options?.limit ?? 100, 100, 500);
		const includeClosed = options?.includeClosed === true;
		const botId = options?.botId?.trim() || undefined;
		const conditions: string[] = [];
		const params: Array<string | number> = [];
		if (botId) {
			conditions.push("bot_id = ?");
			params.push(botId);
		}
		if (!includeClosed) {
			conditions.push("status IN ('open', 'woken')");
		}
		const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		params.push(limit);
		const rows = this.#db
			.query(`SELECT * FROM agent_waits ${whereClause} ORDER BY created_at DESC LIMIT ?`)
			.all(...params) as AgentWaitRow[];
		return rows.map(agentWaitFromRow);
	}

	findOpenWaitsByRoutine(routineId: string): BotAgentWait[] {
		const clean = routineId.trim();
		if (!clean) return [];
		const rows = this.#db
			.query(
				"SELECT * FROM agent_waits WHERE routine_id = ? AND status IN ('open', 'woken') ORDER BY created_at ASC",
			)
			.all(clean) as AgentWaitRow[];
		return rows.map(agentWaitFromRow);
	}

	hasOpenWaitForRun(runId: string): boolean {
		const clean = runId.trim();
		if (!clean) return false;
		const row = this.#db
			.query("SELECT 1 FROM agent_waits WHERE origin_run_id = ? AND status IN ('open', 'woken') LIMIT 1")
			.get(clean) as { 1: number } | null;
		return row !== null;
	}

	dueExpiredWaits(now = Date.now()): BotAgentWait[] {
		const rows = this.#db
			.query(
				"SELECT * FROM agent_waits WHERE status IN ('open', 'woken') AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC LIMIT 100",
			)
			.all(now) as AgentWaitRow[];
		return rows.map(agentWaitFromRow);
	}

	markAgentWaitWoken(id: string, now = Date.now()): BotAgentWait | null {
		const res = this.#db
			.query(
				"UPDATE agent_waits SET status = 'woken', wake_count = wake_count + 1, last_woken_at = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')",
			)
			.run(now, now, id);
		if (Number(res.changes) === 0) return null;
		return this.getAgentWait(id);
	}

	extendAgentWait(id: string, hours: number, now = Date.now()): BotAgentWait | null {
		const current = this.getAgentWait(id);
		if (!current || current.status === "closed" || current.status === "expired") return null;
		const safeHours = Number.isFinite(hours) && hours > 0 ? Math.max(1 / 60, Math.min(720, hours)) : 24;
		const base = Math.max(now, current.expiresAt ?? now);
		const nextExpiresAt = base + Math.round(safeHours * 3_600_000);
		const res = this.#db
			.query("UPDATE agent_waits SET expires_at = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')")
			.run(nextExpiresAt, now, id);
		if (Number(res.changes) === 0) return null;
		return this.getAgentWait(id);
	}

	#closeOpenWaitsForColumn(
		column: "routine_id" | "group_id",
		targetId: string,
		reason: string,
		clearGroupId = false,
	): BotAgentWait[] {
		const rows = this.#db
			.query(`SELECT * FROM agent_waits WHERE ${column} = ? AND status IN ('open', 'woken') ORDER BY created_at ASC`)
			.all(targetId) as AgentWaitRow[];
		if (rows.length === 0) return [];
		const now = Date.now();
		const closed: BotAgentWait[] = [];
		for (const row of rows) {
			const nextNote = `${row.note}\n[Closed]: ${reason}`.slice(0, 4_000);
			const res = clearGroupId
				? this.#db
						.query(
							"UPDATE agent_waits SET status = 'closed', note = ?, group_id = NULL, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')",
						)
						.run(nextNote, now, row.id)
				: this.#db
						.query(
							"UPDATE agent_waits SET status = 'closed', note = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')",
						)
						.run(nextNote, now, row.id);
			if (Number(res.changes) > 0) {
				const updated = this.getAgentWait(row.id);
				if (updated) closed.push(updated);
			}
		}
		return closed;
	}

	closeAgentWait(id: string, status: "closed" | "expired" = "closed", note?: string): BotAgentWait | null {
		const current = this.getAgentWait(id);
		if (!current) return null;
		if (current.status === "closed" || current.status === "expired") {
			return status === "expired" ? null : current;
		}
		const now = Date.now();
		const cleanNote = note?.trim();
		const nextNote = cleanNote
			? `${current.note}\n[${status === "expired" ? "Expired" : "Closed"}]: ${cleanNote}`.slice(0, 4_000)
			: current.note;
		const res = this.#db
			.query(
				"UPDATE agent_waits SET status = ?, note = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'woken')",
			)
			.run(status, nextNote, now, id);
		if (Number(res.changes) === 0) {
			return status === "expired" ? null : this.getAgentWait(id);
		}
		return this.getAgentWait(id);
	}

	// ---- M10 Remote `omp-bot` MCP Server Grants & Idempotency ----

	getMcpEnabled(): boolean {
		const raw = this.getSetting("mcp_server_enabled");
		return raw === "1" || raw === "true";
	}

	setMcpEnabled(enabled: boolean): boolean {
		this.setSetting("mcp_server_enabled", enabled ? "1" : "0");
		return enabled;
	}

	countPendingAttention(): number {
		const row = this.#db
			.query(`
				SELECT
					(SELECT COUNT(*) FROM approvals WHERE state = 'pending')
					+ (SELECT COUNT(*) FROM bot_deferred_approvals WHERE status = 'pending')
					+ (SELECT COUNT(*) FROM bot_human_requests WHERE status = 'pending')
					+ (SELECT COUNT(*) FROM routine_proposals WHERE state = 'pending')
					+ (SELECT COUNT(*) FROM delegations WHERE state = 'waiting')
					AS total
			`)
			.get() as { total: number } | null;
		return typeof row?.total === "number" && Number.isFinite(row.total) ? row.total : 0;
	}

	createMcpGrant(input: CreateBotMcpGrantInput): CreateBotMcpGrantResult {
		const name = input.name.trim().slice(0, 80);
		if (!name) throw new Error("MCP grant name is required.");
		const allowedActions = [
			...new Set(
				(input.allowedActions ?? []).filter(
					(item): item is BotMcpGrantAction =>
						typeof item === "string" && VALID_MCP_GRANT_ACTIONS.has(item as BotMcpGrantAction),
				),
			),
		];
		if (allowedActions.length === 0) {
			throw new Error("At least one valid allowedAction is required.");
		}
		const allowedBotIds = [
			...new Set(
				(input.allowedBotIds ?? [])
					.filter((item): item is string => typeof item === "string")
					.map(item => item.trim())
					.filter(Boolean),
			),
		];
		if (allowedBotIds.length === 0) {
			throw new Error("At least one allowedBotId (or '*') is required.");
		}
		const rateLimitPerHour =
			typeof input.rateLimitPerHour === "number" && Number.isFinite(input.rateLimitPerHour)
				? Math.max(1, Math.min(10_000, Math.round(input.rateLimitPerHour)))
				: 30;
		const maxConcurrent =
			typeof input.maxConcurrent === "number" && Number.isFinite(input.maxConcurrent)
				? Math.max(1, Math.min(64, Math.round(input.maxConcurrent)))
				: 2;
		let dailyBudgetUsd: number | null = null;
		if (input.dailyBudgetUsd !== undefined && input.dailyBudgetUsd !== null) {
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
		const token = `omp_mcp_${randomBytes(24).toString("hex")}`;
		const tokenHash = hashMcpGrantToken(token);
		const now = Date.now();
		this.#db
			.query(
				`INSERT INTO mcp_grants(
					id, name, token_hash, allowed_actions_json, allowed_bot_ids_json,
					rate_limit_per_hour, max_concurrent, daily_budget_usd,
					revoked_at, created_at, last_used_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
			)
			.run(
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
		return { grant: mcpGrantPublicFromGrant(stored), token };
	}

	listMcpGrants(options?: { activeInFlightByGrant?: ReadonlyMap<string, number> }): BotMcpGrantPublic[] {
		const rows = this.#db
			.query("SELECT * FROM mcp_grants ORDER BY created_at DESC, rowid DESC")
			.all() as McpGrantRow[];
		const dayStart = startOfTodayMs();
		const hourAgo = Date.now() - 60 * 60_000;
		return rows.map(row => {
			const pub = mcpGrantPublicFromGrant(mcpGrantFromRow(row));
			return {
				...pub,
				dailySpendUsd: this.getDailySpendUsd(pub.id, dayStart),
				callsLastHour: this.countMcpGrantCallsSince(pub.id, hourAgo),
				activeInFlight: options?.activeInFlightByGrant?.get(pub.id) ?? 0,
			};
		});
	}

	updateMcpGrant(id: string, patch: UpdateBotMcpGrantInput): BotMcpGrantPublic | null {
		const current = this.getGrantById(id);
		if (!current) return null;
		const name = patch.name !== undefined ? patch.name.trim().slice(0, 80) : current.name;
		if (!name) throw new Error("MCP grant name is required.");
		const allowedActions =
			patch.allowedActions !== undefined
				? [
						...new Set(
							patch.allowedActions.filter(
								(a): a is BotMcpGrantAction =>
									typeof a === "string" && VALID_MCP_GRANT_ACTIONS.has(a as BotMcpGrantAction),
							),
						),
					]
				: current.allowedActions;
		if (allowedActions.length === 0) throw new Error("MCP grant requires at least one allowed action.");
		const allowedBotIds =
			patch.allowedBotIds !== undefined
				? [...new Set(patch.allowedBotIds.map(s => s.trim()).filter(Boolean))]
				: current.allowedBotIds;
		if (allowedBotIds.length === 0) throw new Error("MCP grant requires at least one allowed bot id or '*'.");
		const rateLimitPerHour =
			patch.rateLimitPerHour !== undefined && Number.isFinite(patch.rateLimitPerHour)
				? Math.max(1, Math.min(10_000, Math.round(patch.rateLimitPerHour)))
				: current.rateLimitPerHour;
		const maxConcurrent =
			patch.maxConcurrent !== undefined && Number.isFinite(patch.maxConcurrent)
				? Math.max(1, Math.min(32, Math.round(patch.maxConcurrent)))
				: current.maxConcurrent;
		const dailyBudgetUsd =
			patch.dailyBudgetUsd !== undefined
				? patch.dailyBudgetUsd === null
					? null
					: Number.isFinite(patch.dailyBudgetUsd) && patch.dailyBudgetUsd >= 0
						? patch.dailyBudgetUsd
						: current.dailyBudgetUsd
				: current.dailyBudgetUsd;
		this.#db
			.query(
				`UPDATE mcp_grants SET
					name = ?, allowed_actions_json = ?, allowed_bot_ids_json = ?,
					rate_limit_per_hour = ?, max_concurrent = ?, daily_budget_usd = ?
				WHERE id = ?`,
			)
			.run(
				name,
				JSON.stringify(allowedActions),
				JSON.stringify(allowedBotIds),
				rateLimitPerHour,
				maxConcurrent,
				dailyBudgetUsd,
				id,
			);
		const updated = this.getGrantById(id);
		if (!updated) return null;
		const pub = mcpGrantPublicFromGrant(updated);
		return {
			...pub,
			dailySpendUsd: this.getDailySpendUsd(pub.id, startOfTodayMs()),
			callsLastHour: this.countMcpGrantCallsSince(pub.id, Date.now() - 60 * 60_000),
		};
	}

	recordMcpGrantLog(entry: {
		grantId: string;
		botId?: string | null;
		action: string;
		toolName?: string | null;
		ok: boolean;
		costUsd?: number | null;
		durationMs?: number | null;
		error?: string | null;
		createdAt?: number;
	}): BotMcpGrantCallLog {
		const id = randomUUID();
		const createdAt = entry.createdAt ?? Date.now();
		const safeError = entry.error ? redactBotSecrets(entry.error.trim()).slice(0, 500) : null;
		this.#db
			.query(
				`INSERT INTO mcp_grant_logs(
					id, grant_id, bot_id, action, tool_name, ok, cost_usd, duration_ms, error, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				entry.grantId,
				entry.botId ?? null,
				entry.action.trim().slice(0, 80),
				entry.toolName?.trim().slice(0, 80) ?? null,
				entry.ok ? 1 : 0,
				typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd) ? entry.costUsd : null,
				typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
					? Math.max(0, Math.round(entry.durationMs))
					: null,
				safeError,
				createdAt,
			);
		// Retain latest 500 call logs per grant to keep DB bounded.
		this.#db
			.query(
				`DELETE FROM mcp_grant_logs WHERE grant_id = ? AND id NOT IN (
					SELECT id FROM mcp_grant_logs WHERE grant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 500
				)`,
			)
			.run(entry.grantId, entry.grantId);
		return {
			id,
			grantId: entry.grantId,
			...(entry.botId ? { botId: entry.botId } : {}),
			action: entry.action.trim().slice(0, 80),
			...(entry.toolName ? { toolName: entry.toolName.trim().slice(0, 80) } : {}),
			ok: entry.ok,
			...(typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd) ? { costUsd: entry.costUsd } : {}),
			...(typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
				? { durationMs: Math.max(0, Math.round(entry.durationMs)) }
				: {}),
			...(safeError ? { error: safeError } : {}),
			createdAt,
		};
	}

	listMcpGrantLogs(grantId: string, limit = 50): BotMcpGrantCallLog[] {
		const safeLimit = clampStoreLimit(limit, 50, 500);
		const rows = this.#db
			.query("SELECT * FROM mcp_grant_logs WHERE grant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
			.all(grantId, safeLimit) as McpGrantLogRow[];
		return rows.map(mcpGrantLogFromRow);
	}

	countMcpGrantCallsSince(grantId: string, sinceMs: number): number {
		const row = this.#db
			.query("SELECT COUNT(*) AS count FROM mcp_grant_logs WHERE grant_id = ? AND created_at >= ?")
			.get(grantId, sinceMs) as { count: number } | null;
		return Number(row?.count ?? 0);
	}

	findGrantByTokenHash(tokenHash: string): BotMcpGrant | null {
		if (!tokenHash) return null;
		const row = this.#db.query("SELECT * FROM mcp_grants WHERE token_hash = ?").get(tokenHash) as McpGrantRow | null;
		return row ? mcpGrantFromRow(row) : null;
	}

	getGrantById(grantId: string): BotMcpGrant | null {
		if (!grantId) return null;
		const row = this.#db.query("SELECT * FROM mcp_grants WHERE id = ?").get(grantId) as McpGrantRow | null;
		return row ? mcpGrantFromRow(row) : null;
	}

	touchGrantUsed(grantId: string, now: number): void {
		if (this.#closed) return;
		this.#db.query("UPDATE mcp_grants SET last_used_at = ? WHERE id = ?").run(now, grantId);
	}

	revokeMcpGrant(id: string): BotMcpGrantPublic | null {
		const existing = this.getGrantById(id);
		if (!existing) return null;
		if (existing.revokedAt === null) {
			this.#db.query("UPDATE mcp_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(Date.now(), id);
		}
		const updated = this.getGrantById(id);
		return updated ? mcpGrantPublicFromGrant(updated) : null;
	}

	deleteMcpGrant(id: string): boolean {
		return this.#db.transaction(() => {
			this.#db.query("DELETE FROM mcp_idempotency WHERE grant_id = ?").run(id);
			this.#db.query("DELETE FROM mcp_grant_logs WHERE grant_id = ?").run(id);
			const res = this.#db.query("DELETE FROM mcp_grants WHERE id = ?").run(id);
			return Number(res.changes) > 0;
		})();
	}

	getIdempotency(grantId: string, toolName: string, requestId: string): BotMcpIdempotencyRecord | null {
		const row = this.#db
			.query("SELECT * FROM mcp_idempotency WHERE grant_id = ? AND tool_name = ? AND request_id = ?")
			.get(grantId, toolName, requestId) as McpIdempotencyRow | null;
		if (!row) return null;
		return {
			grantId: row.grant_id,
			toolName: row.tool_name,
			requestId: row.request_id,
			argsHash: row.args_hash,
			status: row.status,
			resultJson: row.result_json,
			createdAt: row.created_at,
		};
	}

	insertIdempotencyInFlight(record: BotMcpIdempotencyRecord): boolean {
		const res = this.#db
			.query(
				`INSERT OR IGNORE INTO mcp_idempotency(
					grant_id, tool_name, request_id, args_hash, status, result_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				record.grantId,
				record.toolName,
				record.requestId,
				record.argsHash,
				record.status,
				record.resultJson,
				record.createdAt,
			);
		return Number(res.changes) > 0;
	}

	completeIdempotency(grantId: string, toolName: string, requestId: string, resultJson: string): void {
		this.#db
			.query(
				"UPDATE mcp_idempotency SET status = 'completed', result_json = ? WHERE grant_id = ? AND tool_name = ? AND request_id = ?",
			)
			.run(resultJson, grantId, toolName, requestId);
	}

	markIdempotencyUnknown(grantId: string, toolName: string, requestId: string): void {
		this.#db
			.query(
				"UPDATE mcp_idempotency SET status = 'outcome_unknown' WHERE grant_id = ? AND tool_name = ? AND request_id = ?",
			)
			.run(grantId, toolName, requestId);
	}

	recoverStaleMcpIdempotency(): number {
		const res = this.#db
			.query("UPDATE mcp_idempotency SET status = 'outcome_unknown' WHERE status = 'in_flight'")
			.run();
		return Number(res.changes);
	}
}
