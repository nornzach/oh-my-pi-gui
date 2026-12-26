import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BotMemoryEngine, type BotMemoryScopeRef, createBunSqliteMemoryAdapter } from "../../shared/bot-core/memory-db";
import { redactBotSecrets } from "../../shared/bot-core/secrets";
import { isHiddenBotStubMessage, summarizeBotMessagePreview } from "../../shared/bot-message-preview";
import { defaultChiefInstructions } from "../../shared/bot-presets";
import type {
	BotAttachment,
	BotLogEntry,
	BotMemoryItem,
	BotMemoryScope,
	BotRoutineMisfirePolicy,
	BotRoutineMode,
	BotTargetSummary,
	BotWebhook,
	CreateBotMemoryInput,
	CreateBotWebhookInput,
	UpdateBotMemoryInput,
	UpdateBotWebhookInput,
} from "../../shared/bot-protocol";
import { DEFAULT_GLOBAL_APPROVAL_POLICY } from "../../shared/bot-risk";
import { nextFireAfter } from "../../shared/schedule";
import type { TaskSchedule } from "../../shared/scheduler-types";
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
	BotGroupMessage,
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

interface GroupRow {
	id: string;
	name: string;
	notice: string;
	member_ids: string;
	admin_bot_id: string | null;
	mode: BotGroup["mode"];
	work_dir: string | null;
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
	content: string;
	mentions: string;
	intent: BotGroupMessage["intent"];
	view_card_json?: string | null;
	attachments_json: string | null;
	client_message_id?: string | null;
	created_at: number;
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

export interface PersistedRemoteQueuedRun {
	runId: string;
	botId: string;
	prompt: string;
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	workRef: string | null;
	depth: number;
	rootKey: string;
	scheduledFor: number | null;
	attachments?: BotAttachment[];
	createdAt: number;
}

interface QueuedRunRow {
	run_id: string;
	bot_id: string;
	prompt: string;
	source: PersistedRemoteQueuedRun["source"];
	routine_name: string | null;
	group_id: string | null;
	work_ref: string | null;
	depth: number;
	root_key: string;
	scheduled_for: number | null;
	attachments_json: string | null;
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
	createdAt: number;
	firedAt: number | null;
}

interface CheckBackRow {
	id: string;
	bot_id: string;
	note: string;
	fire_at: number;
	status: BotCheckBack["status"];
	created_at: number;
	fired_at: number | null;
}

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
	createdAt: row.created_at,
	firedAt: row.fired_at,
});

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
		const contentOnly = { role: row.role, senderKind: row.sender_kind, content: row.content };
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
		const fullInput = { role: row.role, senderKind: row.sender_kind, content: row.content, viewCard, attachments };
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

const botFromRow = (row: BotRow): BotProfile => ({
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
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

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
		routineName: row.routine_name ?? null,
		senderBotId: row.sender_bot_id ?? null,
		workRef: row.work_ref ?? null,
		viewCard: row.view_card_json ? (JSON.parse(row.view_card_json) as BotMessage["viewCard"]) : null,
		...(attachments ? { attachments } : {}),
		...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
		createdAt: row.created_at,
	};
};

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

const groupFromRow = (row: GroupRow): BotGroup => ({
	id: row.id,
	name: row.name,
	notice: row.notice,
	memberIds: JSON.parse(row.member_ids) as string[],
	adminBotId: row.admin_bot_id,
	mode: row.mode,
	workDir: row.work_dir,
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
		content: row.content,
		mentions: JSON.parse(row.mentions) as string[],
		intent: row.intent,
		...(viewCard ? { viewCard } : {}),
		...(attachments ? { attachments } : {}),
		...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
		createdAt: row.created_at,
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
	...(row.suppress_noop === 1 ? { suppressNoop: true } : {}),
	...(row.misfire_policy ? { misfirePolicy: row.misfire_policy } : {}),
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

export class BotStore {
	readonly #db: Database;
	readonly #memory: BotMemoryEngine;
	#queuedLogs: QueuedLogInput[] = [];
	#logFlushTimer: NodeJS.Timeout | null = null;
	#closed = false;

	constructor(path: string) {
		this.#db = new Database(path);
		this.#db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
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
				work_ref TEXT,
				depth INTEGER NOT NULL DEFAULT 0,
				root_key TEXT NOT NULL,
				scheduled_for INTEGER,
				attachments_json TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS queued_runs_bot_idx ON queued_runs(bot_id, created_at ASC);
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
		this.#ensureColumn("approvals", "expires_at", "INTEGER");
		this.#ensureColumn("approvals", "group_id", "TEXT");
		this.#ensureColumn("approvals", "risk_reason", "TEXT");
		this.#ensureColumn("routine_proposals", "auto_applied", "INTEGER DEFAULT 0");
		this.#ensureColumn("routine_proposals", "previous_routine_json", "TEXT");
		this.#ensureColumn("delegations", "summary", "TEXT");
		this.#ensureColumn("delegations", "group_id", "TEXT");
		this.#ensureColumn("delegations", "from_run_id", "TEXT");
		this.#ensureColumn("delegations", "parent_work_ref", "TEXT");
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
		this.#ensureColumn("group_messages", "view_card_json", "TEXT");
		this.#ensureColumn("group_messages", "attachments_json", "TEXT");
		this.#ensureColumn("group_messages", "client_message_id", "TEXT");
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
	}

	#ensureColumn(table: string, column: string, def: string): void {
		const cols = this.#db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
		if (cols.some(col => col.name === column)) return;
		this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
	}

	close(): void {
		if (this.#closed) return;
		this.flushLogs();
		this.#closed = true;
		this.#db.close();
	}

	getSetting(key: string): string | null {
		return (
			(this.#db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null)?.value ??
			null
		);
	}

	setSetting(key: string, value: string): void {
		this.#db
			.query("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	clearBotSessionSettings(botId: string): void {
		this.#db
			.query("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'")
			.run(`session_file:${escapeLikePattern(botId)}:%`);
	}

	getWorkspaceSettings(): BotWorkspaceSettings {
		const raw = this.getSetting("workspace_settings");
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as Partial<BotWorkspaceSettings>;
				if (
					parsed.defaultApprovalMode === "smart-auto" ||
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
			patch.defaultApprovalMode === "full-auto" ||
			patch.defaultApprovalMode === "ask"
				? patch.defaultApprovalMode
				: current.defaultApprovalMode;
		const next: BotWorkspaceSettings = { defaultApprovalMode: nextMode };
		this.setSetting("workspace_settings", JSON.stringify(next));
		return next;
	}

	ensureChiefBot(): BotProfile {
		const existing = this.listBots().find(bot => bot.isMain);
		if (existing) return existing;
		const chief = this.createBot({
			name: "Chief",
			role: "Chief of Staff",
			isMain: true,
			avatar: "CH",
			avatarShape: "shield",
			avatarColor: "#4F7DF3",
			instructions: defaultChiefInstructions("zh"),
			model: "",
			approvalMode: "inherit",
			actMode: "auto",
			computerEnabled: false,
			computerTakeover: "fallback",
			crossInstance: false,
			containerProfile: "headless",
		});
		this.addMessage(
			chief.id,
			"assistant",
			"你好，我是 **Chief**（远程主机主调度）。你可以直接向我下达任务，也可以让我帮你创建专职子 Bot、组建群聊或安排定时工作流 — 先告诉我你想完成什么？",
			null,
		);
		return chief;
	}

	listBots(): BotProfile[] {
		return (this.#db.query("SELECT * FROM bots ORDER BY is_main DESC, created_at ASC").all() as BotRow[]).map(
			botFromRow,
		);
	}

	getBot(id: string): BotProfile | null {
		const row = this.#db.query("SELECT * FROM bots WHERE id = ?").get(id) as BotRow | null;
		return row ? botFromRow(row) : null;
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
		const bot: BotProfile = {
			id: randomUUID(),
			name: input.name.trim() || "Bot",
			avatar: input.avatar?.trim() || "bot",
			role: input.role?.trim().slice(0, 48) || undefined,
			isMain: input.isMain === true,
			avatarShape: input.avatarShape?.trim() || undefined,
			avatarColor: input.avatarColor?.trim() || undefined,
			instructions: input.instructions?.trim() ?? "",
			model: input.model?.trim() ?? "",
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
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.query(`
			INSERT INTO bots(
				id, name, avatar, role, is_main, avatar_shape, avatar_color,
				instructions, model, engine, status, section, pinned, approval_mode, work_dir,
				act_mode, computer_enabled, computer_takeover, cross_instance, approval_timeout_sec,
				container_profile, container_cpus, container_memory_mb, daily_budget_usd, max_run_cost_usd,
				created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
				bot.createdAt,
				bot.updatedAt,
			);
		return bot;
	}

	updateBot(id: string, patch: UpdateBotInput & Partial<Pick<BotProfile, "engine" | "status">>): BotProfile | null {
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
		const next: BotProfile = {
			...current,
			...patch,
			name: patch.name !== undefined ? patch.name.trim() || current.name : current.name,
			role: patch.role !== undefined ? patch.role.trim().slice(0, 48) || undefined : current.role,
			instructions: patch.instructions !== undefined ? patch.instructions.trim() : current.instructions,
			model: patch.model !== undefined ? patch.model.trim() : current.model,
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
			updatedAt: Date.now(),
		};
		this.#db
			.query(`
			UPDATE bots SET
				name = ?, avatar = ?, role = ?, avatar_shape = ?, avatar_color = ?,
				instructions = ?, model = ?, engine = ?, status = ?, section = ?, pinned = ?, approval_mode = ?, work_dir = ?,
				act_mode = ?, computer_enabled = ?, computer_takeover = ?, cross_instance = ?, approval_timeout_sec = ?,
				container_profile = ?, container_cpus = ?, container_memory_mb = ?, daily_budget_usd = ?, max_run_cost_usd = ?,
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
				next.updatedAt,
				next.id,
			);
		return next;
	}

	deleteBot(id: string): void {
		this.flushLogs();
		this.#db.transaction(() => {
			this.#db.query("DELETE FROM messages WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM tool_steps WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM approvals WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM audit WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM runs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM queued_runs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM bot_logs WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM check_backs WHERE bot_id = ?").run(id);
			this.#db
				.query("DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM bot_webhooks WHERE bot_id = ?)")
				.run(id);
			this.#db.query("DELETE FROM bot_webhooks WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM routine_proposals WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM routines WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM routine_executions WHERE bot_id = ?").run(id);
			this.#db.query("DELETE FROM delegations WHERE from_bot_id = ? OR to_bot_id = ?").run(id, id);
			this.#db.query("DELETE FROM bot_memory WHERE scope = 'bot' AND scope_id = ?").run(id);
			this.#memory.deleteScope("bot", id);
			this.#db.query("DELETE FROM settings WHERE key = ?").run(`computer:${id}`);
			this.clearBotSessionSettings(id);
			this.#db.query("DELETE FROM read_cursors WHERE target_key = ?").run(`bot:${id}`);
			this.#db.query("DELETE FROM bots WHERE id = ?").run(id);
			for (const group of this.listGroups()) {
				if (!group.memberIds.includes(id) && group.adminBotId !== id) continue;
				const memberIds = group.memberIds.filter(memberId => memberId !== id);
				const adminBotId = group.adminBotId === id ? (memberIds[0] ?? null) : group.adminBotId;
				this.updateGroup(group.id, { memberIds, adminBotId });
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
		const now = Date.now();
		const createdAt =
			typeof meta?.createdAt === "number" && Number.isFinite(meta.createdAt) && meta.createdAt > 0
				? Math.min(Math.round(meta.createdAt), now)
				: now;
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
			createdAt,
		};
		this.#db
			.query(
				"INSERT INTO messages(id, bot_id, run_id, role, content, source, routine_name, sender_bot_id, work_ref, view_card_json, attachments_json, client_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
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

	clearMessages(botId: string): void {
		this.#db.query("DELETE FROM messages WHERE bot_id = ?").run(botId);
		this.markTargetRead(`bot:${botId}`, Date.now());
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
		const botPreviewStmt = this.#db.query(
			"SELECT role, content, view_card_json, attachments_json, created_at FROM messages WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5",
		);
		const botPreviewFallbackStmt = this.#db.query(
			"SELECT role, content, view_card_json, attachments_json, created_at FROM messages WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80",
		);
		const botLatestUserAtStmt = this.#db.query(
			"SELECT COALESCE(MAX(created_at), 0) AS ts FROM messages WHERE bot_id = ? AND role = 'user'",
		);
		const botUnreadWithCursorStmt = this.#db.query(
			`SELECT COUNT(*) AS cnt FROM messages
			WHERE bot_id = ? AND role = 'assistant' AND created_at > ?
				AND (
					view_card_json IS NOT NULL
					OR (attachments_json IS NOT NULL AND attachments_json != '[]' AND attachments_json != 'null')
					OR TRIM(content, ?) != ''
				)`,
		);
		const botUnreadNoCursorStmt = this.#db.query(
			`SELECT COUNT(*) AS cnt FROM messages
			WHERE bot_id = ? AND role = 'assistant' AND run_id IS NOT NULL AND created_at > ?
				AND (
					view_card_json IS NOT NULL
					OR (attachments_json IS NOT NULL AND attachments_json != '[]' AND attachments_json != 'null')
					OR TRIM(content, ?) != ''
				)`,
		);
		for (const bot of this.listBots()) {
			const key = `bot:${bot.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = botPreviewStmt.all(bot.id) as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = botPreviewFallbackStmt.all(bot.id) as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			let unreadCount = 0;
			if (lightRows.length > 0) {
				if (lastReadAt !== null) {
					const row = botUnreadWithCursorStmt.get(bot.id, lastReadAt, HIDDEN_STUB_TRIM_CHARS) as {
						cnt: number;
					} | null;
					unreadCount = Number(row?.cnt ?? 0);
				} else {
					const userRow = botLatestUserAtStmt.get(bot.id) as { ts: number } | null;
					const latestUserAt = Number(userRow?.ts ?? 0);
					const row = botUnreadNoCursorStmt.get(bot.id, latestUserAt, HIDDEN_STUB_TRIM_CHARS) as {
						cnt: number;
					} | null;
					unreadCount = Number(row?.cnt ?? 0);
				}
			}
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}

		const groupPreviewStmt = this.#db.query(
			"SELECT sender_kind, content, view_card_json, attachments_json, created_at FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5",
		);
		const groupPreviewFallbackStmt = this.#db.query(
			"SELECT sender_kind, content, view_card_json, attachments_json, created_at FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80",
		);
		const groupLatestUserAtStmt = this.#db.query(
			"SELECT COALESCE(MAX(created_at), 0) AS ts FROM group_messages WHERE group_id = ? AND sender_kind = 'user'",
		);
		const groupUnreadWithCursorStmt = this.#db.query(
			`SELECT COUNT(*) AS cnt FROM group_messages
			WHERE group_id = ? AND sender_kind = 'bot' AND created_at > ?
				AND (
					view_card_json IS NOT NULL
					OR (attachments_json IS NOT NULL AND attachments_json != '[]' AND attachments_json != 'null')
					OR TRIM(content, ?) != ''
				)`,
		);
		const groupUnreadNoCursorStmt = this.#db.query(
			`SELECT COUNT(*) AS cnt FROM group_messages
			WHERE group_id = ? AND sender_kind = 'bot' AND run_id IS NOT NULL AND created_at > ?
				AND (
					view_card_json IS NOT NULL
					OR (attachments_json IS NOT NULL AND attachments_json != '[]' AND attachments_json != 'null')
					OR TRIM(content, ?) != ''
				)`,
		);
		for (const group of this.listGroups()) {
			const key = `group:${group.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const lightRows = groupPreviewStmt.all(group.id) as LightweightPreviewRow[];
			let { lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(lightRows);
			if (lastMessageAt === null && lightRows.length === 5) {
				const extendedRows = groupPreviewFallbackStmt.all(group.id) as LightweightPreviewRow[];
				({ lastMessageAt, lastPreview } = resolveLatestSummaryFromLightRows(extendedRows));
			}
			let unreadCount = 0;
			if (lightRows.length > 0) {
				if (lastReadAt !== null) {
					const row = groupUnreadWithCursorStmt.get(group.id, lastReadAt, HIDDEN_STUB_TRIM_CHARS) as {
						cnt: number;
					} | null;
					unreadCount = Number(row?.cnt ?? 0);
				} else {
					const userRow = groupLatestUserAtStmt.get(group.id) as { ts: number } | null;
					const latestUserAt = Number(userRow?.ts ?? 0);
					const row = groupUnreadNoCursorStmt.get(group.id, latestUserAt, HIDDEN_STUB_TRIM_CHARS) as {
						cnt: number;
					} | null;
					unreadCount = Number(row?.cnt ?? 0);
				}
			}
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

	listMessages(botId: string, limit = 200, beforeCreatedAt?: number): BotMessage[] {
		const safeLimit = clampStoreLimit(limit, 200, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
		const rows = (
			hasBefore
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
								WHERE m.bot_id = ? AND COALESCE(r.created_at, m.created_at) < ?
								ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
								LIMIT ?
							)
							ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
						`)
						.all(botId, beforeCreatedAt, safeLimit)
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
								WHERE m.bot_id = ?
								ORDER BY _ord_ts DESC, _ord_r DESC, _ord_role DESC, _ord_m DESC
								LIMIT ?
							)
							ORDER BY _ord_ts ASC, _ord_r ASC, _ord_role ASC, _ord_m ASC
						`)
						.all(botId, safeLimit)
		) as MessageRow[];
		return rows.map(messageFromRow);
	}

	createRoutine(input: CreateRoutineInput, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const mode: BotRoutineMode = input.mode === "heartbeat" ? "heartbeat" : "full";
		const misfirePolicy: BotRoutineMisfirePolicy =
			input.misfirePolicy === "fire_once" || input.schedule.kind === "once" ? "fire_once" : "skip";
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
			...(input.suppressNoop || mode === "heartbeat" ? { suppressNoop: true } : {}),
			misfirePolicy,
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.query(`
			INSERT INTO routines(
				id, bot_id, name, prompt, schedule, enabled, next_run_at,
				mode, model, precheck_command, gate_model, suppress_noop, misfire_policy,
				created_at, updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
				routine.gateModel ?? null,
				routine.suppressNoop ? 1 : 0,
				routine.misfirePolicy ?? "skip",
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
				| "gateModel"
				| "suppressNoop"
				| "misfirePolicy"
			>
		>,
	): BotRoutine | null {
		const current = this.getRoutine(id);
		if (!current) return null;
		const next = { ...current, ...patch, updatedAt: Date.now() };
		this.#db
			.query(`
			UPDATE routines SET
				name = ?, prompt = ?, schedule = ?, enabled = ?, next_run_at = ?,
				mode = ?, model = ?, precheck_command = ?, gate_model = ?, suppress_noop = ?, misfire_policy = ?,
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
				next.gateModel ?? null,
				next.suppressNoop ? 1 : 0,
				next.misfirePolicy ?? "skip",
				next.updatedAt,
				next.id,
			);
		return next;
	}

	deleteRoutine(id: string): void {
		this.#db.query("DELETE FROM routines WHERE id = ?").run(id);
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
		this.#db
			.query(`
			INSERT INTO routine_proposals(
				id, bot_id, run_id, action, routine_id, name, prompt, schedule, enabled,
				expected_updated_at, state, auto_applied, previous_routine_json, created_at, resolved_at, result_routine_id, error
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
		this.#db
			.query(`
			INSERT OR REPLACE INTO routines(
				id, bot_id, name, prompt, schedule, enabled, next_run_at,
				mode, model, precheck_command, gate_model, suppress_noop, misfire_policy,
				created_at, updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
				restored.gateModel ?? null,
				restored.suppressNoop ? 1 : 0,
				restored.misfirePolicy ?? "skip",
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
			.query(`
			INSERT INTO runs(id, bot_id, group_id, routine_id, trigger, state, created_at, started_at, ended_at, error)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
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
				"SELECT bot_id, COUNT(*) AS cnt FROM routine_executions WHERE created_at >= ? AND status NOT IN ('capped', 'skipped', 'missed') GROUP BY bot_id",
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
					run_id, bot_id, prompt, source, routine_name, group_id, work_ref, depth, root_key, scheduled_for, attachments_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				item.runId,
				item.botId,
				item.prompt,
				item.source,
				item.routineName,
				item.groupId,
				item.workRef,
				item.depth,
				item.rootKey,
				item.scheduledFor,
				item.attachments && item.attachments.length > 0 ? JSON.stringify(item.attachments) : null,
				item.createdAt,
			);
	}

	deleteQueuedRun(runId: string): void {
		this.#db.query("DELETE FROM queued_runs WHERE run_id = ?").run(runId);
	}

	listQueuedRuns(botId?: string): PersistedRemoteQueuedRun[] {
		const rows = botId
			? (this.#db
					.query("SELECT * FROM queued_runs WHERE bot_id = ? ORDER BY created_at ASC")
					.all(botId) as QueuedRunRow[])
			: (this.#db.query("SELECT * FROM queued_runs ORDER BY created_at ASC").all() as QueuedRunRow[]);
		return rows.map(row => {
			const attachments = parseAttachmentsJson(row.attachments_json);
			return {
				runId: row.run_id,
				botId: row.bot_id,
				prompt: row.prompt,
				source: row.source,
				routineName: row.routine_name,
				groupId: row.group_id,
				workRef: row.work_ref,
				depth: row.depth,
				rootKey: row.root_key,
				scheduledFor: row.scheduled_for,
				...(attachments ? { attachments } : {}),
				createdAt: row.created_at,
			};
		});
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
	} {
		const cutoff = now - Math.max(1, retainDays) * 24 * 60 * 60_000;
		const runs = Number(
			this.#db
				.query("DELETE FROM runs WHERE state NOT IN ('queued', 'running') AND COALESCE(ended_at, created_at) < ?")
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
		this.flushLogs();
		const logs = Number(this.#db.query("DELETE FROM bot_logs WHERE created_at < ?").run(cutoff).changes);
		const approvals = Number(
			this.#db
				.query("DELETE FROM approvals WHERE state != 'pending' AND COALESCE(resolved_at, created_at) < ?")
				.run(cutoff).changes,
		);
		const routineProposals = Number(
			this.#db
				.query("DELETE FROM routine_proposals WHERE state != 'pending' AND COALESCE(resolved_at, created_at) < ?")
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
		return { runs, toolSteps, audit, routineExecutions, logs, approvals, routineProposals, delegations, checkBacks };
	}

	getRun(id: string): BotRun | null {
		const row = this.#db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
		return row ? runFromRow(row) : null;
	}

	listRuns(botId?: string, limit = 100): BotRun[] {
		const rows = botId
			? (this.#db
					.query("SELECT * FROM runs WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?")
					.all(botId, limit) as RunRow[])
			: (this.#db.query("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?").all(limit) as RunRow[]);
		return rows.map(runFromRow);
	}

	listActiveRuns(): BotRun[] {
		const rows = this.#db
			.query("SELECT * FROM runs WHERE state IN ('queued', 'running') ORDER BY created_at ASC, rowid ASC")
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
		this.#db
			.query(
				"INSERT INTO tool_steps(id, bot_id, group_id, run_id, tool_name, args_json, state, output_preview, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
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

	createGroup(input: CreateGroupInput): BotGroup {
		const now = Date.now();
		const memberIds = [...new Set(input.memberIds)].filter(Boolean);
		const group: BotGroup = {
			id: randomUUID(),
			name: input.name.trim() || "Team Chat",
			notice: input.notice?.trim() ?? "",
			memberIds,
			adminBotId: input.adminBotId ?? memberIds[0] ?? null,
			mode: input.mode ?? "admin",
			workDir: input.workDir ?? null,
			section: input.section ?? null,
			pinned: input.pinned === true,
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.query(
				"INSERT INTO groups(id, name, notice, member_ids, admin_bot_id, mode, work_dir, section, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				group.id,
				group.name,
				group.notice,
				JSON.stringify(group.memberIds),
				group.adminBotId,
				group.mode,
				group.workDir,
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
		const next: BotGroup = {
			...current,
			...patch,
			id: current.id,
			name: typeof patch.name === "string" ? patch.name.trim() || current.name : current.name,
			notice: typeof patch.notice === "string" ? patch.notice.trim() : current.notice,
			memberIds,
			adminBotId,
			mode: nextMode,
			updatedAt: Date.now(),
		};
		this.#db
			.query(
				"UPDATE groups SET name = ?, notice = ?, member_ids = ?, admin_bot_id = ?, mode = ?, work_dir = ?, section = ?, pinned = ?, updated_at = ? WHERE id = ?",
			)
			.run(
				next.name,
				next.notice,
				JSON.stringify(next.memberIds),
				next.adminBotId,
				next.mode,
				next.workDir,
				next.section ?? null,
				next.pinned ? 1 : 0,
				next.updatedAt,
				next.id,
			);
		return next;
	}

	deleteGroup(id: string): void {
		this.#db.transaction(() => {
			this.#db.query("DELETE FROM group_messages WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM tool_steps WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM approvals WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM delegations WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM queued_runs WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM runs WHERE group_id = ?").run(id);
			this.#db.query("DELETE FROM bot_memory WHERE scope = 'group' AND scope_id = ?").run(id);
			this.#memory.deleteScope("group", id);
			this.#db
				.query("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'")
				.run(`session_file:%:group:${escapeLikePattern(id)}`);
			this.#db.query("DELETE FROM read_cursors WHERE target_key = ?").run(`group:${id}`);
			this.#db.query("DELETE FROM groups WHERE id = ?").run(id);
		})();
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
		meta?: { viewCard?: BotGroupMessage["viewCard"]; clientMessageId?: string | null },
	): BotGroupMessage {
		const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
		const viewCard = meta?.viewCard ?? null;
		const clientMessageId = meta?.clientMessageId?.trim() || null;
		const message: BotGroupMessage = {
			id: randomUUID(),
			groupId,
			runId,
			senderKind,
			senderBotId,
			content,
			mentions,
			intent,
			...(viewCard ? { viewCard } : {}),
			...(cleanAttachments ? { attachments: cleanAttachments } : {}),
			...(clientMessageId ? { clientMessageId } : {}),
			createdAt: Date.now(),
		};
		this.#db
			.query(
				"INSERT INTO group_messages(id, group_id, run_id, sender_kind, sender_bot_id, content, mentions, intent, view_card_json, attachments_json, client_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				message.id,
				message.groupId,
				message.runId,
				message.senderKind,
				message.senderBotId,
				message.content,
				JSON.stringify(message.mentions),
				message.intent,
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

	listGroupMessages(groupId?: string, limit = 250, beforeCreatedAt?: number): BotGroupMessage[] {
		const safeLimit = clampStoreLimit(limit, 250, 2000);
		const hasBefore = typeof beforeCreatedAt === "number" && Number.isFinite(beforeCreatedAt);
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
		const perGroupLimit = Math.max(1, Math.min(safeLimit, Math.ceil(safeLimit / groups.length)));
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
		return this.#db.transaction(() => {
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
			this.#db
				.query(
					"INSERT INTO delegations(id, work_ref, from_bot_id, to_bot_id, goal, summary, group_id, from_run_id, parent_work_ref, state, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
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
				`SELECT id, bot_id, run_id, role, sender_bot_id, content, created_at
				FROM messages
				WHERE content LIKE ? ESCAPE '\\' AND role IN ('user', 'assistant')
				ORDER BY created_at DESC LIMIT ?`,
			)
			.all(pattern, safeLimit) as Array<{
			id: string;
			bot_id: string;
			run_id: string | null;
			role: string;
			sender_bot_id: string | null;
			content: string;
			created_at: number;
		}>;
		const grpRows = this.#db
			.query(
				`SELECT id, group_id, run_id, sender_kind, sender_bot_id, content, created_at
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
			content: string;
			created_at: number;
		}>;
		const hits: BotMessageSearchHit[] = [
			...dmRows.map(row => ({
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
					row.sender_kind === "user" ? "You" : (row.sender_bot_id && botMap.get(row.sender_bot_id)) || "Bot",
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

	listDelegations(limit = 100): BotDelegation[] {
		return (
			this.#db.query("SELECT * FROM delegations ORDER BY created_at DESC LIMIT ?").all(limit) as DelegationRow[]
		).map(delegationFromRow);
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

	listMemories(filter?: {
		scope?: BotMemoryScope;
		scopeId?: string;
		query?: string;
		limit?: number;
	}): BotMemoryItem[] {
		return this.#memory.list(filter);
	}

	searchMemories(scopes: readonly BotMemoryScopeRef[], query: string, limit = 12): BotMemoryItem[] {
		return this.#memory.search(scopes, query, limit);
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

	countBotRoutineRunsSince(botId: string, sinceMs: number): number {
		const row = this.#db
			.query(
				"SELECT COUNT(*) as cnt FROM routine_executions WHERE bot_id = ? AND created_at >= ? AND status NOT IN ('capped', 'skipped', 'missed')",
			)
			.get(botId, sinceMs) as { cnt: number };
		return row.cnt;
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
				"UPDATE delegations SET state = 'failed', result = COALESCE(result, 'Host restarted'), updated_at = ? WHERE state IN ('queued', 'running', 'waiting')",
			)
			.run(now);
	}

	createCheckBack(botId: string, note: string, fireAt: number): BotCheckBack {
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
				createdAt: Date.now(),
				firedAt: null,
			};
			this.#db
				.query(
					"INSERT INTO check_backs(id, bot_id, note, fire_at, status, created_at, fired_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(cb.id, cb.botId, cb.note, cb.fireAt, cb.status, cb.createdAt, cb.firedAt);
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
}
