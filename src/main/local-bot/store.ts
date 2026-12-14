import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isHiddenBotStubMessage, summarizeBotMessagePreview } from "../../shared/bot-message-preview";
import { defaultChiefInstructions, isLegacyDefaultChiefInstructions } from "../../shared/bot-presets";
import type {
	BotActMode,
	BotApproval,
	BotApprovalState,
	BotAttachment,
	BotAuditEntry,
	BotComputer,
	BotComputerTakeover,
	BotDelegation,
	BotGroup,
	BotGroupMessage,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotRunState,
	BotTargetSummary,
	BotToolStep,
	BotWorkspaceSettings,
	CreateBotInput,
	CreateGroupInput,
	CreateRoutineInput,
	UpdateBotInput,
	UpdateGroupInput,
} from "../../shared/bot-protocol";
import { DEFAULT_GLOBAL_APPROVAL_POLICY } from "../../shared/bot-risk";
import type { TaskSchedule } from "../../shared/scheduler-types";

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
	attachments_json: string | null;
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
	created_at: number;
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

const MAX_PENDING_CHECK_BACKS_PER_BOT = 50;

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
	section: row.section,
	pinned: row.pinned === 1,
	approvalMode: row.approval_mode ?? "inherit",
	workDir: row.work_dir,
	actMode: row.act_mode ?? "auto",
	computerEnabled: row.computer_enabled === 1,
	computerTakeover: row.computer_takeover ?? "fallback",
	crossInstance: row.cross_instance === 1,
	approvalTimeoutSec: row.approval_timeout_sec ?? 600,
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
		routineName: row.routine_name,
		senderBotId: row.sender_bot_id,
		workRef: row.work_ref,
		viewCard: row.view_card_json ? (JSON.parse(row.view_card_json) as BotMessage["viewCard"]) : null,
		...(attachments ? { attachments } : {}),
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

const routineFromRow = (row: RoutineRow): BotRoutine => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	prompt: row.prompt,
	schedule: JSON.parse(row.schedule) as TaskSchedule,
	enabled: row.enabled === 1,
	nextRunAt: row.next_run_at,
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
	section: row.section,
	pinned: row.pinned === 1,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

const groupMessageFromRow = (row: GroupMessageRow): BotGroupMessage => {
	const attachments = parseAttachmentsJson(row.attachments_json);
	return {
		id: row.id,
		groupId: row.group_id,
		runId: row.run_id,
		senderKind: row.sender_kind,
		senderBotId: row.sender_bot_id,
		content: row.content,
		mentions: JSON.parse(row.mentions) as string[],
		intent: row.intent,
		...(attachments ? { attachments } : {}),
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

export class LocalBotStore {
	readonly #db: DatabaseSync;

	constructor(dbPath: string) {
		this.#db = new DatabaseSync(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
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
		`);
		this.#ensureColumn("bots", "act_mode", "TEXT");
		this.#ensureColumn("bots", "computer_enabled", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("bots", "computer_takeover", "TEXT");
		this.#ensureColumn("bots", "cross_instance", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("bots", "approval_timeout_sec", "INTEGER");
		this.#ensureColumn("runs", "group_id", "TEXT");
		this.#ensureColumn("approvals", "expires_at", "INTEGER");
		this.#ensureColumn("approvals", "group_id", "TEXT");
		this.#ensureColumn("approvals", "risk_reason", "TEXT");
		this.#ensureColumn("routine_proposals", "auto_applied", "INTEGER NOT NULL DEFAULT 0");
		this.#ensureColumn("routine_proposals", "previous_routine_json", "TEXT");
		this.#ensureColumn("delegations", "summary", "TEXT");
		this.#ensureColumn("delegations", "group_id", "TEXT");
		this.#ensureColumn("messages", "attachments_json", "TEXT");
		this.#ensureColumn("group_messages", "attachments_json", "TEXT");
		if (!this.getSetting("migration.inherit_default_v1")) {
			this.#db.prepare("UPDATE bots SET approval_mode = 'inherit' WHERE approval_mode = 'workspace-auto'").run();
			this.setSetting("migration.inherit_default_v1", "1");
		}
		if (!this.getSetting("migration.chief_prompt_v1")) {
			const bots = this.listBots();
			for (const b of bots) {
				if (b.isMain && isLegacyDefaultChiefInstructions(b.instructions)) {
					this.updateBot(b.id, { instructions: defaultChiefInstructions("zh") });
				}
			}
			this.setSetting("migration.chief_prompt_v1", "1");
		}
	}

	#ensureColumn(table: string, column: string, def: string): void {
		const cols = this.#db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
		if (cols.some(col => col.name === column)) return;
		this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
	}

	close(): void {
		this.#db.close();
	}

	getSetting(key: string): string | null {
		const row = this.#db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
			| { value: string }
			| undefined;
		return row?.value ?? null;
	}

	setSetting(key: string, value: string): void {
		this.#db
			.prepare(
				"INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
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

	ensureChiefBot(defaultWorkRoot: string): BotProfile {
		const existing = this.listBots();
		const main = existing.find(bot => bot.isMain);
		if (main) return main;
		if (existing.length > 0) return existing[0]!;
		const chief = this.createBot({
			name: "Chief",
			role: "Chief of Staff",
			isMain: true,
			avatar: "CH",
			avatarShape: "squircle",
			avatarColor: "#4F7DF3",
			approvalMode: "inherit",
			pinned: true,
			instructions: defaultChiefInstructions("zh"),
			workDir: path.join(defaultWorkRoot, "chief"),
		});
		this.updateBotStatus(chief.id, "ready");
		this.addMessage(
			chief.id,
			"assistant",
			"你好，我是 **Chief**（团队总管）。你可以直接向我下达任务，也可以让我帮你组建多 Bot 团队或定时工作流 — 先告诉我你想完成什么？",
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
			input.approvalTimeoutSec >= 0
				? Math.round(input.approvalTimeoutSec)
				: 600;
		const bot: BotProfile = {
			id: randomUUID(),
			name,
			avatar: input.avatar?.trim() || initials(name),
			role: input.role?.trim().slice(0, 24) || undefined,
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
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO bots(
					id, name, avatar, role, is_main, avatar_shape, avatar_color,
					instructions, model, engine, status, section, pinned, approval_mode, work_dir,
					act_mode, computer_enabled, computer_takeover, cross_instance, approval_timeout_sec,
					created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
			patch.approvalTimeoutSec >= 0
				? Math.round(patch.approvalTimeoutSec)
				: (current.approvalTimeoutSec ?? 600);
		const next: BotProfile = {
			...current,
			...patch,
			name: nextName,
			role: patch.role !== undefined ? patch.role.trim().slice(0, 24) || undefined : current.role,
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
			updatedAt: Date.now(),
		};
		this.#db
			.prepare(
				`UPDATE bots SET
					name = ?, avatar = ?, role = ?, avatar_shape = ?, avatar_color = ?,
					instructions = ?, model = ?, section = ?, pinned = ?, approval_mode = ?, work_dir = ?,
					act_mode = ?, computer_enabled = ?, computer_takeover = ?, cross_instance = ?, approval_timeout_sec = ?,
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
		this.#db.prepare("DELETE FROM messages WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM tool_steps WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM approvals WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM audit WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM runs WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM queued_runs WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM check_backs WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM routine_executions WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM routine_proposals WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM routines WHERE bot_id = ?").run(id);
		this.#db.prepare("DELETE FROM delegations WHERE from_bot_id = ? OR to_bot_id = ?").run(id, id);
		this.#db.prepare("DELETE FROM settings WHERE key = ?").run(`computer:${id}`);
		this.#db.prepare("DELETE FROM read_cursors WHERE target_key = ?").run(`bot:${id}`);
		this.#db.prepare("DELETE FROM bots WHERE id = ?").run(id);
		for (const group of this.listGroups()) {
			if (!group.memberIds.includes(id)) continue;
			const memberIds = group.memberIds.filter(memberId => memberId !== id);
			const adminBotId = group.adminBotId === id ? (memberIds[0] ?? null) : group.adminBotId;
			this.updateGroup(group.id, { memberIds, adminBotId });
		}
	}

	addMessage(
		botId: string,
		role: BotMessage["role"],
		content: string,
		runId: string | null = null,
		meta?: Partial<
			Pick<BotMessage, "source" | "routineName" | "senderBotId" | "workRef" | "viewCard" | "attachments">
		>,
	): BotMessage {
		const attachments = meta?.attachments && meta.attachments.length > 0 ? meta.attachments : undefined;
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
			createdAt: Date.now(),
		};
		this.#db
			.prepare(
				`INSERT INTO messages(
					id, bot_id, run_id, role, content, source, routine_name, sender_bot_id, work_ref, view_card_json, attachments_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				message.createdAt,
			);
		if (role === "user") {
			this.markTargetRead(`bot:${botId}`, message.createdAt);
		}
		return message;
	}

	listMessages(botId: string, limit = 200): BotMessage[] {
		const rows = this.#db
			.prepare(
				`SELECT m.* FROM messages m
				LEFT JOIN runs r ON r.id = m.run_id
				WHERE m.bot_id = ?
				ORDER BY COALESCE(r.created_at, m.created_at) ASC,
					COALESCE(r.rowid, m.rowid) ASC,
					CASE WHEN m.role = 'user' THEN 0 ELSE 1 END ASC,
					m.rowid ASC`,
			)
			.all(botId) as unknown as MessageRow[];
		return rows.slice(-limit).map(messageFromRow);
	}

	clearMessages(botId: string): void {
		this.#db.prepare("DELETE FROM messages WHERE bot_id = ?").run(botId);
		this.markTargetRead(`bot:${botId}`, Date.now());
	}

	markTargetRead(targetKey: string, readAt = Date.now()): void {
		this.#db
			.prepare(
				`INSERT INTO read_cursors(target_key, last_read_at) VALUES (?, ?)
				ON CONFLICT(target_key) DO UPDATE SET last_read_at = MAX(read_cursors.last_read_at, excluded.last_read_at)`,
			)
			.run(targetKey, readAt);
	}

	listTargetSummaries(): Record<string, BotTargetSummary> {
		const cursorRows = this.#db
			.prepare("SELECT target_key, last_read_at FROM read_cursors")
			.all() as unknown as Array<{ target_key: string; last_read_at: number }>;
		const cursors = new Map<string, number>();
		for (const row of cursorRows) cursors.set(row.target_key, row.last_read_at);

		const summaries: Record<string, BotTargetSummary> = {};
		const botMsgStmt = this.#db.prepare(
			"SELECT * FROM messages WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80",
		);
		for (const bot of this.listBots()) {
			const key = `bot:${bot.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const rows = (botMsgStmt.all(bot.id) as unknown as MessageRow[]).map(messageFromRow);
			let lastMessageAt: number | null = null;
			let lastPreview: string | null = null;
			let latestUserAt = 0;
			for (const msg of rows) {
				if (msg.role === "user" && msg.createdAt > latestUserAt) {
					latestUserAt = msg.createdAt;
				}
				if (lastMessageAt === null && !isHiddenBotStubMessage(msg)) {
					lastMessageAt = msg.createdAt;
					lastPreview = summarizeBotMessagePreview(msg, 120);
				}
			}
			let unreadCount = 0;
			for (const msg of rows) {
				if (msg.role !== "assistant" || isHiddenBotStubMessage(msg)) continue;
				if (lastReadAt !== null) {
					if (msg.createdAt > lastReadAt) unreadCount += 1;
				} else if (msg.runId !== null && msg.createdAt > latestUserAt) {
					unreadCount += 1;
				}
			}
			summaries[key] = { lastMessageAt, lastPreview, unreadCount, lastReadAt };
		}

		const groupMsgStmt = this.#db.prepare(
			"SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 80",
		);
		for (const group of this.listGroups()) {
			const key = `group:${group.id}`;
			const lastReadAt = cursors.get(key) ?? null;
			const rows = (groupMsgStmt.all(group.id) as unknown as GroupMessageRow[]).map(groupMessageFromRow);
			let lastMessageAt: number | null = null;
			let lastPreview: string | null = null;
			let latestUserAt = 0;
			for (const msg of rows) {
				if (msg.senderKind === "user" && msg.createdAt > latestUserAt) {
					latestUserAt = msg.createdAt;
				}
				if (lastMessageAt === null && !isHiddenBotStubMessage(msg)) {
					lastMessageAt = msg.createdAt;
					lastPreview = summarizeBotMessagePreview(msg, 120);
				}
			}
			let unreadCount = 0;
			for (const msg of rows) {
				if (msg.senderKind !== "bot" || isHiddenBotStubMessage(msg)) continue;
				if (lastReadAt !== null) {
					if (msg.createdAt > lastReadAt) unreadCount += 1;
				} else if (msg.runId !== null && msg.createdAt > latestUserAt) {
					unreadCount += 1;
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
		const step: BotToolStep = {
			id: randomUUID(),
			botId,
			groupId,
			runId,
			toolName,
			args,
			state: "running",
			outputPreview: null,
			startedAt: Date.now(),
			endedAt: null,
		};
		this.#db
			.prepare(
				`INSERT INTO tool_steps(id, bot_id, group_id, run_id, tool_name, args_json, state, output_preview, started_at, ended_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				step.id,
				step.botId,
				step.groupId ?? null,
				step.runId,
				step.toolName,
				JSON.stringify(step.args),
				step.state,
				step.outputPreview ?? null,
				step.startedAt,
				step.endedAt,
			);
		return step;
	}

	finishToolStep(id: string, ok: boolean, outputPreview: string | null): BotToolStep | null {
		const row = this.#db.prepare("SELECT * FROM tool_steps WHERE id = ?").get(id) as unknown as
			| ToolStepRow
			| undefined;
		if (!row) return null;
		const endedAt = Date.now();
		const state: BotToolStep["state"] = ok ? "succeeded" : "failed";
		this.#db
			.prepare("UPDATE tool_steps SET state = ?, output_preview = ?, ended_at = ? WHERE id = ?")
			.run(state, outputPreview, endedAt, id);
		return { ...toolStepFromRow(row), state, outputPreview, endedAt };
	}

	failRunningToolStepsForRun(runId: string, endedAt = Date.now()): BotToolStep[] {
		const rows = this.#db
			.prepare("SELECT * FROM tool_steps WHERE run_id = ? AND state = 'running' ORDER BY started_at ASC")
			.all(runId) as unknown as ToolStepRow[];
		if (rows.length === 0) return [];
		this.#db
			.prepare("UPDATE tool_steps SET state = 'failed', ended_at = ? WHERE run_id = ? AND state = 'running'")
			.run(endedAt, runId);
		return rows.map(row => ({ ...toolStepFromRow(row), state: "failed", endedAt }));
	}

	listToolStepsForRun(runId: string): BotToolStep[] {
		const rows = this.#db
			.prepare("SELECT * FROM tool_steps WHERE run_id = ? ORDER BY started_at ASC")
			.all(runId) as unknown as ToolStepRow[];
		return rows.map(toolStepFromRow);
	}

	listToolSteps(botId?: string, limit = 300): BotToolStep[] {
		const rows = (botId
			? this.#db
					.prepare("SELECT * FROM tool_steps WHERE bot_id = ? ORDER BY started_at DESC LIMIT ?")
					.all(botId, limit)
			: this.#db
					.prepare("SELECT * FROM tool_steps ORDER BY started_at DESC LIMIT ?")
					.all(limit)) as unknown as ToolStepRow[];
		return rows.reverse().map(toolStepFromRow);
	}

	createRoutine(input: CreateRoutineInput, nextRunAt: number | null): BotRoutine {
		const now = Date.now();
		const routine: BotRoutine = {
			id: randomUUID(),
			botId: input.botId,
			name: input.name.trim() || "Routine",
			prompt: input.prompt.trim(),
			schedule: input.schedule,
			enabled: input.enabled ?? true,
			nextRunAt,
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO routines(id, bot_id, name, prompt, schedule, enabled, next_run_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				routine.id,
				routine.botId,
				routine.name,
				routine.prompt,
				JSON.stringify(routine.schedule),
				routine.enabled ? 1 : 0,
				routine.nextRunAt,
				routine.createdAt,
				routine.updatedAt,
			);
		return routine;
	}

	listRoutines(botId?: string): BotRoutine[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at ASC").all(botId)
			: this.#db.prepare("SELECT * FROM routines ORDER BY created_at ASC").all()) as unknown as RoutineRow[];
		return rows.map(row => {
			const routine = routineFromRow(row);
			const failures = this.getRoutineConsecutiveFailures(routine.id);
			return failures > 0 ? { ...routine, consecutiveFailures: failures } : routine;
		});
	}

	getRoutine(id: string): BotRoutine | null {
		const row = this.#db.prepare("SELECT * FROM routines WHERE id = ?").get(id) as unknown as RoutineRow | undefined;
		if (!row) return null;
		const routine = routineFromRow(row);
		const failures = this.getRoutineConsecutiveFailures(routine.id);
		return failures > 0 ? { ...routine, consecutiveFailures: failures } : routine;
	}

	updateRoutine(
		id: string,
		patch: Partial<Pick<BotRoutine, "name" | "prompt" | "schedule" | "enabled" | "nextRunAt">>,
	): BotRoutine | null {
		const current = this.getRoutine(id);
		if (!current) return null;
		const next = { ...current, ...patch, updatedAt: Date.now() };
		this.#db
			.prepare(
				"UPDATE routines SET name = ?, prompt = ?, schedule = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?",
			)
			.run(
				next.name,
				next.prompt,
				JSON.stringify(next.schedule),
				next.enabled ? 1 : 0,
				next.nextRunAt,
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
				`INSERT OR REPLACE INTO routines(id, bot_id, name, prompt, schedule, enabled, next_run_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				restored.id,
				restored.botId,
				restored.name,
				restored.prompt,
				JSON.stringify(restored.schedule),
				restored.enabled ? 1 : 0,
				restored.nextRunAt,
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
					expected_updated_at, state, auto_applied, previous_routine_json, created_at, resolved_at, result_routine_id, error
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

	updateRun(id: string, patch: Partial<Pick<BotRun, "state" | "startedAt" | "endedAt" | "error">>): BotRun | null {
		const current = this.getRun(id);
		if (!current) return null;
		const next = { ...current, ...patch };
		this.#db
			.prepare("UPDATE runs SET state = ?, started_at = ?, ended_at = ?, error = ? WHERE id = ?")
			.run(next.state, next.startedAt, next.endedAt, next.error, next.id);
		return next;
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
		const current = this.getApproval(id);
		if (current?.state !== "pending") return current;
		const next = { ...current, state, resolvedAt: Date.now() };
		this.#db
			.prepare("UPDATE approvals SET state = ?, resolved_at = ? WHERE id = ?")
			.run(next.state, next.resolvedAt, next.id);
		return next;
	}

	getApproval(id: string): BotApproval | null {
		const row = this.#db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as unknown as
			| ApprovalRow
			| undefined;
		return row ? approvalFromRow(row) : null;
	}

	listApprovals(botId?: string): BotApproval[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM approvals WHERE bot_id = ? ORDER BY created_at DESC").all(botId)
			: this.#db.prepare("SELECT * FROM approvals ORDER BY created_at DESC").all()) as unknown as ApprovalRow[];
		return rows.map(approvalFromRow);
	}

	listPendingApprovals(runId?: string): BotApproval[] {
		const rows = (runId === undefined
			? this.#db.prepare("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at ASC").all()
			: this.#db
					.prepare("SELECT * FROM approvals WHERE state = 'pending' AND run_id = ? ORDER BY created_at ASC")
					.all(runId)) as unknown as ApprovalRow[];
		return rows.map(approvalFromRow);
	}

	addAudit(
		botId: string,
		action: string,
		decision: BotAuditEntry["decision"],
		detail: string | null,
		runId: string | null = null,
	): BotAuditEntry {
		const entry: BotAuditEntry = { id: randomUUID(), botId, runId, action, decision, detail, createdAt: Date.now() };
		this.#db
			.prepare(
				"INSERT INTO audit(id, bot_id, run_id, action, decision, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(entry.id, entry.botId, entry.runId, entry.action, entry.decision, entry.detail, entry.createdAt);
		return entry;
	}

	listAudit(botId?: string, limit = 200): BotAuditEntry[] {
		const rows = (botId
			? this.#db.prepare("SELECT * FROM audit WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?").all(botId, limit)
			: this.#db
					.prepare("SELECT * FROM audit ORDER BY created_at DESC LIMIT ?")
					.all(limit)) as unknown as AuditRow[];
		return rows.map(auditFromRow);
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
			.prepare(
				`INSERT INTO groups(id, name, notice, member_ids, admin_bot_id, mode, work_dir, section, pinned, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
		const next: BotGroup = {
			...current,
			...patch,
			id: current.id,
			name: typeof patch.name === "string" ? patch.name.trim() || current.name : current.name,
			notice: typeof patch.notice === "string" ? patch.notice.trim() : current.notice,
			memberIds,
			updatedAt: Date.now(),
		};
		this.#db
			.prepare(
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
		this.#db.prepare("DELETE FROM group_messages WHERE group_id = ?").run(id);
		this.#db.prepare("DELETE FROM tool_steps WHERE group_id = ?").run(id);
		this.#db.prepare("DELETE FROM approvals WHERE group_id = ?").run(id);
		this.#db.prepare("DELETE FROM delegations WHERE group_id = ?").run(id);
		this.#db.prepare("DELETE FROM queued_runs WHERE group_id = ?").run(id);
		this.#db.prepare("DELETE FROM runs WHERE group_id = ?").run(id);
		this.#db.prepare("DELETE FROM read_cursors WHERE target_key = ?").run(`group:${id}`);
		this.#db.prepare("DELETE FROM groups WHERE id = ?").run(id);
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
	): BotGroupMessage {
		const cleanAttachments = attachments && attachments.length > 0 ? attachments : undefined;
		const message: BotGroupMessage = {
			id: randomUUID(),
			groupId,
			runId,
			senderKind,
			senderBotId,
			content,
			mentions,
			intent,
			...(cleanAttachments ? { attachments: cleanAttachments } : {}),
			createdAt: Date.now(),
		};
		this.#db
			.prepare(
				`INSERT INTO group_messages(id, group_id, run_id, sender_kind, sender_bot_id, content, mentions, intent, attachments_json, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
				cleanAttachments ? JSON.stringify(cleanAttachments) : null,
				message.createdAt,
			);
		if (senderKind === "user") {
			this.markTargetRead(`group:${groupId}`, message.createdAt);
		}
		return message;
	}

	listGroupMessages(groupId?: string, limit = 250): BotGroupMessage[] {
		if (groupId) {
			const rows = this.#db
				.prepare("SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at ASC, rowid ASC")
				.all(groupId) as unknown as GroupMessageRow[];
			return rows.slice(-limit).map(groupMessageFromRow);
		}
		const groups = this.listGroups();
		if (groups.length === 0) return [];
		const perGroupLimit = Math.max(30, Math.min(limit, Math.floor(limit / groups.length)));
		const stmt = this.#db.prepare(
			"SELECT * FROM group_messages WHERE group_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
		);
		const collected: BotGroupMessage[] = [];
		for (const group of groups) {
			const rows = stmt.all(group.id, perGroupLimit) as unknown as GroupMessageRow[];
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
	): BotDelegation {
		const nextNum = Number(this.getSetting("delegation.seq") ?? "0") + 1;
		this.setSetting("delegation.seq", String(nextNum));
		const now = Date.now();
		const cleanSummary = summary?.trim() || null;
		const cleanGroupId = groupId?.trim() || null;
		const delegation: BotDelegation = {
			id: randomUUID(),
			workRef: `W${nextNum}`,
			fromBotId,
			toBotId,
			goal,
			...(cleanSummary ? { summary: cleanSummary } : {}),
			...(cleanGroupId ? { groupId: cleanGroupId } : {}),
			state: "queued",
			result: null,
			createdAt: now,
			updatedAt: now,
		};
		this.#db
			.prepare(
				`INSERT INTO delegations(id, work_ref, from_bot_id, to_bot_id, goal, summary, group_id, state, result, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				delegation.id,
				delegation.workRef,
				delegation.fromBotId,
				delegation.toBotId,
				delegation.goal,
				cleanSummary,
				cleanGroupId,
				delegation.state,
				delegation.result,
				delegation.createdAt,
				delegation.updatedAt,
			);
		return delegation;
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

	saveQueuedRun(item: PersistedQueuedRun): void {
		this.#db
			.prepare(
				`INSERT OR REPLACE INTO queued_runs(run_id, bot_id, prompt, source, routine_name, group_id, depth, root_key, scheduled_for, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
		return rows.map(row => ({
			runId: row.run_id,
			botId: row.bot_id,
			prompt: row.prompt,
			source: row.source,
			routineName: row.routine_name,
			groupId: row.group_id,
			depth: row.depth,
			rootKey: row.root_key,
			scheduledFor: row.scheduled_for,
			createdAt: row.created_at,
		}));
	}

	createCheckBack(botId: string, note: string, fireAt: number): BotCheckBack {
		const pendingCount = this.#db
			.prepare("SELECT COUNT(*) as cnt FROM check_backs WHERE bot_id = ? AND status = 'pending'")
			.get(botId) as { cnt: number };
		if (pendingCount.cnt >= MAX_PENDING_CHECK_BACKS_PER_BOT) {
			throw new Error(`Check-back limit (${MAX_PENDING_CHECK_BACKS_PER_BOT}) reached for this bot.`);
		}
		const checkBack: BotCheckBack = {
			id: randomUUID(),
			botId,
			note: note.trim(),
			fireAt,
			status: "pending",
			createdAt: Date.now(),
			firedAt: null,
		};
		this.#db
			.prepare(
				`INSERT INTO check_backs(id, bot_id, note, fire_at, status, created_at, fired_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				checkBack.id,
				checkBack.botId,
				checkBack.note,
				checkBack.fireAt,
				checkBack.status,
				checkBack.createdAt,
				checkBack.firedAt,
			);
		return checkBack;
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
			createdAt: row.created_at,
			firedAt: row.fired_at,
		}));
	}

	markCheckBackFired(id: string, firedAt = Date.now()): void {
		this.#db.prepare("UPDATE check_backs SET status = 'fired', fired_at = ? WHERE id = ?").run(firedAt, id);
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

	countBotRoutineRunsSince(botId: string, sinceMs: number): number {
		const row = this.#db
			.prepare(
				"SELECT COUNT(*) as cnt FROM routine_executions WHERE bot_id = ? AND created_at >= ? AND status NOT IN ('capped', 'skipped')",
			)
			.get(botId, sinceMs) as { cnt: number };
		return row.cnt;
	}

	getRoutineConsecutiveFailures(routineId: string): number {
		const row = this.#db
			.prepare(
				"SELECT consecutive_failures FROM routine_executions WHERE routine_id = ? ORDER BY updated_at DESC LIMIT 1",
			)
			.get(routineId) as { consecutive_failures: number } | undefined;
		return row?.consecutive_failures ?? 0;
	}

	recordRoutineOutcome(
		routineId: string,
		botId: string,
		scheduledFor: number,
		status: "succeeded" | "failed" | "skipped" | "capped",
		runId: string | null,
		now = Date.now(),
	): number {
		const key = `${routineId}:${scheduledFor}`;
		const prevFailures = this.getRoutineConsecutiveFailures(routineId);
		const nextFailures = status === "failed" ? prevFailures + 1 : status === "succeeded" ? 0 : prevFailures;
		this.#db
			.prepare(
				`INSERT INTO routine_executions(occurrence_key, routine_id, bot_id, scheduled_for, run_id, status, consecutive_failures, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(occurrence_key) DO UPDATE SET
					run_id = excluded.run_id,
					status = excluded.status,
					consecutive_failures = excluded.consecutive_failures,
					updated_at = excluded.updated_at`,
			)
			.run(key, routineId, botId, scheduledFor, runId, status, nextFailures, now, now);
		return nextFailures;
	}
}
