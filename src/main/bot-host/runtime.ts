import { randomBytes, randomUUID } from "node:crypto";
import * as path from "node:path";
import {
	APPROVAL_APPROVE,
	APPROVAL_DENY,
	isApprovalRequest,
	isComputerTakeoverConfirm,
	parseApprovalTitle,
	resolveApprovalChoice,
} from "../../shared/approval-prompt";
import { parseGroupMentions } from "../../shared/bot-mentions";
import type { BotAttachment, BotViewCard, BotWorkspaceSettings } from "../../shared/bot-protocol";
import {
	BOT_RUN_MAX_RETRIES,
	BOT_RUN_RETRY_BASE_MS,
	BotRunError,
	botRetryDelayMs,
	botRunErrorFromFrame,
	cancellableSleep,
	isRetryableBotRunError,
	resolveBotRunTimeoutMs,
	summarizeBotRetryReason,
	wouldCreateWaitCycle,
} from "../../shared/bot-retry";
import {
	classifyBotActionRisk,
	redactSensitiveToolArgs,
	resolveEffectiveApprovalMode,
	shouldAutoApplyRoutine,
	shouldAutoApproveBotAction,
} from "../../shared/bot-risk";
import {
	BLOCKING_UI_METHODS,
	type ExtensionUIRequest,
	type HostToolDefinition,
	type ImageContent,
} from "../../shared/rpc-types";
import { nextFireAfter } from "../../shared/schedule";
import { ComputerToolExecutor, computerHostToolDefinitions } from "./computer-tools";
import type {
	BotApproval,
	BotApprovalState,
	BotAuditEntry,
	BotComputer,
	BotContainerStats,
	BotEvent,
	BotFileEntry,
	BotGroup,
	BotGroupMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	CreateBotInput,
	CreateGroupInput,
	UpdateBotInput,
	UpdateGroupInput,
} from "./protocol";
import { prepareRoutineProposal } from "./routine-proposals";
import type { BotStore } from "./store";
import type { ExecSession, SupervisorClient, SupervisorContainer } from "./supervisor-client";

type Listener = (event: BotEvent) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTerminalRunState(state: BotRun["state"]): boolean {
	return state === "succeeded" || state === "failed" || state === "cancelled" || state === "skipped_overlap";
}

const PUNCTUATION_ONLY_RE = /^[\s.。,，:：;；\-–—•·…!?！？]+$/;

function messageHasToolCall(message: unknown): boolean {
	if (!isRecord(message)) return false;
	if (message.stopReason === "toolUse") return true;
	if (!Array.isArray(message.content)) return false;
	return message.content.some(block => isRecord(block) && (block.type === "toolCall" || block.type === "tool_use"));
}

function isTrivialToolPreamble(message: unknown, text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	return messageHasToolCall(message) && PUNCTUATION_ONLY_RE.test(trimmed);
}

function textFromMessage(message: unknown): string {
	if (!isRecord(message)) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.flatMap(block => {
			if (!isRecord(block)) return [];
			if (block.type === "text" && typeof block.text === "string") return [block.text];
			if (block.type === "thinking" && block.narration === true && typeof block.thinking === "string") {
				return [block.thinking];
			}
			return [];
		})
		.join("");
}

function resolveBotPath(input: string): string {
	const resolved = path.resolve("/data/workspace", input);
	if (resolved !== "/data" && !resolved.startsWith("/data/")) throw new Error("File path must stay under /data.");
	return resolved;
}

export class BotEventBus {
	readonly #listeners = new Set<Listener>();

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: BotEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				// isolate failing subscribers (e.g. closing WebSocket)
			}
		}
	}
}

const MAX_REMOTE_DELEGATION_DEPTH = 4;
const MAX_REMOTE_DELEGATIONS_PER_ROOT = 8;
const AUTO_APPROVE_REMOTE_HOST_TOOLS = new Set([
	"list_bots",
	"bot_remember",
	"bot_recall",
	"show_view",
	"delegate_work",
	"dispatch_work",
	"wait_work",
	"cancel_work",
	"create_bot",
	"update_bot",
	"create_group",
	"post_to_group",
	"stop_bot",
	"computer_screenshot",
	"computer_exec_status",
]);

interface PendingPrompt {
	resolve: () => void;
	reject: (error: Error) => void;
	pauseTimeout: () => void;
	resumeTimeout: () => void;
}

interface ApprovalResolution {
	approved: boolean;
	choice?: string;
}

interface ApprovalWaiter {
	resolve: (resolution: ApprovalResolution) => void;
	timer: NodeJS.Timeout | null;
}

interface ActiveRun {
	runId: string;
	promptId: string;
	pending: PendingPrompt;
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	workRef?: string | null;
	depth: number;
	rootKey: string;
	ancestors: readonly string[];
	retryPausedTimeout?: boolean;
	lastAutoRetryFailure?: string | null;
}

interface QueuedRun {
	run: BotRun;
	prompt: string;
	images?: ImageContent[];
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	workRef?: string | null;
	scheduledFor?: number | null;
	depth: number;
	rootKey: string;
	ancestors: readonly string[];
	resolve?: (text: string) => void;
	reject?: (error: Error) => void;
}

interface BotSession {
	session: ExecSession;
	ready: Promise<void>;
}

interface RemoteDelegationEntry {
	id: string;
	workRef: string;
	fromBotId: string;
	fromRunId: string;
	toBotId: string;
	toBotName: string;
	runId: string;
	promise: Promise<string>;
	cancelled: boolean;
}

function isPassReply(text: string): boolean {
	return /^\[pass\]$/i.test(text.trim());
}

const REMOTE_TEAM_RULES = `# Soul & Operating Principles
You are a persistent AI teammate running inside omp Bots.
- **Language & Voice**: Always respond in the user's language with a natural, direct, human tone. Avoid robotic greetings, filler headings, and meta-narration.
- **Workspace & Attachments**: You have your own workspace directory, persistent memory, and tools. When the user attaches images, videos, or files, inspect inline media directly when supported and check the staged paths under \`attachments/\`.
- **Schedules**: Call \`bot_routine\` to list or apply scheduled changes; check the tool response to see whether the change took effect immediately or awaits confirmation in strict mode.
- **Rich Views & Memory**: Use \`show_view\` for metrics, tables, progress, callouts, or choices (never secrets). Use \`bot_remember\` and \`bot_recall\` for durable context across sessions.
- **Team Coordination**: Never guess teammate names or IDs; call \`list_bots\` first.`;

export function buildBotIdentityPrompt(bot: BotProfile, memorySummary = ""): string {
	const tierLabel = bot.isMain ? "Chief Orchestrator (Main Bot)" : "Specialist Sub-Bot";
	const lines: string[] = [
		REMOTE_TEAM_RULES,
		"",
		"# Identity & Hierarchy",
		`Name: ${bot.name}`,
		`Tier: ${tierLabel}`,
		bot.role ? `Role: ${bot.role}` : "",
		bot.isMain
			? "\n## Chief Orchestrator Responsibilities\n- You are the primary Chief of Staff on this remote host. You can create specialist sub-bots (`create_bot`), update bot profiles (`update_bot`), create or coordinate group chats (`create_group`, `post_to_group`), delegate tasks (`delegate_work`, `dispatch_work`), and stop runaway bots (`stop_bot`)."
			: "",
		bot.instructions ? `\n# Role Instructions\n${bot.instructions}` : "",
	].filter(Boolean);

	const capabilityLines: string[] = [];
	if ((bot.actMode ?? "auto") !== "off") {
		capabilityLines.push(
			"- For reliable browser UI automation, prefer semantic `tab.act(intent)` and `tab.expect(condition)` via `eval` over brittle raw selectors or pixel clicks.",
		);
		if (bot.computerEnabled) {
			capabilityLines.push(
				`- Desktop control is enabled (takeover policy: ${bot.computerTakeover ?? "fallback"}); use semantic \`win.act(intent)\` and \`win.expect(condition)\` via \`eval\` or the computer_* tools to interact with desktop windows.`,
			);
		}
	}
	if (bot.crossInstance) {
		capabilityLines.push(
			"- Cross-instance Agent Mesh is enabled: use `delegate_work` / `dispatch_work` for teammate bots inside omp Bots, and use `agent://peers` when coordinating with open omp coding sessions.",
		);
	}
	if (capabilityLines.length > 0) {
		lines.push("", "## UI Automation & Coordination", ...capabilityLines);
	}
	if (memorySummary.trim()) {
		lines.push("", "## Persistent Memory", memorySummary.trim());
	}
	return lines.join("\n");
}

export function wrapRoutinePrompt(routine: BotRoutine): string {
	return [
		`[Scheduled Routine: ${routine.name}]`,
		"One of your scheduled routines is firing right now.",
		"Carry out the instruction below directly. Do not create, list, or modify routines unless the instruction explicitly asks for that.",
		"",
		routine.prompt,
	].join("\n");
}

function remoteTeamHostToolDefinitions(isMain = false): HostToolDefinition[] {
	const common: HostToolDefinition[] = [
		{
			name: "list_bots",
			label: "List bots and groups",
			description: "List teammate bots and group chats on this host.",
			loadMode: "essential",
			parameters: { type: "object", properties: {} },
		},
		{
			name: "delegate_work",
			label: "Delegate work to a bot",
			description: "Assign a tracked task (#W…) to another bot and wait for its result.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string" },
					goal: { type: "string" },
					summary: {
						type: "string",
						description:
							"Short plain-language 1-line summary for the user (under 40 chars, no raw tool parameters).",
					},
					request_id: { type: "string" },
				},
				required: ["to", "goal"],
			},
		},
		{
			name: "dispatch_work",
			label: "Dispatch parallel work",
			description: "Start a tracked task (#W…) on another bot without blocking; await later with wait_work.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string" },
					goal: { type: "string" },
					summary: {
						type: "string",
						description:
							"Short plain-language 1-line summary for the user (under 40 chars, no raw tool parameters).",
					},
					request_id: { type: "string" },
				},
				required: ["to", "goal"],
			},
		},
		{
			name: "wait_work",
			label: "Wait for dispatched work",
			description: "Wait for one or more work references (e.g. ['W1', 'W2']) started by dispatch_work.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: { work_refs: { type: "array", items: { type: "string" } } },
				required: ["work_refs"],
			},
		},
		{
			name: "cancel_work",
			label: "Cancel delegated work",
			description: "Cancel an active delegated task by its work_ref.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: { work_ref: { type: "string" } },
				required: ["work_ref"],
			},
		},
		{
			name: "bot_remember",
			label: "Save memory",
			description: "Save a durable one-line fact or preference into persistent memory.",
			loadMode: "essential",
			parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		},
		{
			name: "bot_recall",
			label: "Recall memory",
			description: "Search or read persistent memory entries.",
			loadMode: "essential",
			parameters: { type: "object", properties: { query: { type: "string" } } },
		},
		{
			name: "show_view",
			label: "Show structured card",
			description: "Display a structured summary or choice card in chat.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					title: { type: "string" },
					kind: { type: "string", enum: ["metrics", "table", "progress", "callout", "options", "confirm"] },
					data: { type: "object" },
				},
				required: ["kind", "data"],
			},
		},
	];
	if (!isMain) return common;
	return [
		...common,
		{
			name: "create_bot",
			label: "Create specialist sub-bot",
			description: "Create a new specialist sub-bot on this remote host (Chief only).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string" },
					role: { type: "string" },
					instructions: { type: "string" },
					model: { type: "string" },
					containerProfile: { type: "string", enum: ["desktop", "headless"] },
				},
				required: ["name"],
			},
		},
		{
			name: "update_bot",
			label: "Update bot profile",
			description: "Update a bot's role, instructions, or model on this host (Chief only for other bots).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					bot: { type: "string" },
					role: { type: "string" },
					instructions: { type: "string" },
					model: { type: "string" },
				},
				required: ["bot"],
			},
		},
		{
			name: "create_group",
			label: "Create collaboration group",
			description: "Create a multi-bot group chat on this remote host (Chief only).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string" },
					members: { type: "array", items: { type: "string" } },
					notice: { type: "string" },
				},
				required: ["name", "members"],
			},
		},
		{
			name: "post_to_group",
			label: "Post to group chat",
			description: "Send a coordination message to a group chat (Chief only).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					group: { type: "string" },
					content: { type: "string" },
					intent: { type: "string", enum: ["visible", "request"] },
				},
				required: ["group", "content"],
			},
		},
		{
			name: "stop_bot",
			label: "Stop running bot",
			description: "Cancel the currently active run of another bot (Chief only).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: { bot: { type: "string" } },
				required: ["bot"],
			},
		},
	];
}

export class BotRuntime {
	readonly #store: BotStore;
	readonly #supervisor: SupervisorClient;
	readonly #events: BotEventBus;
	readonly #computerTools: ComputerToolExecutor;
	readonly #running = new Set<string>();
	readonly #queues = new Map<string, QueuedRun[]>();
	readonly #sessions = new Map<string, BotSession>();
	readonly #activeRuns = new Map<string, ActiveRun>();
	readonly #approvalWaiters = new Map<string, ApprovalWaiter>();
	readonly #cancelledRuns = new Set<string>();
	readonly #completedMessages = new Map<string, Set<string>>();
	readonly #routineTokens = new Map<string, string>();
	readonly #botRoutineTokens = new Map<string, string>();
	readonly #vncTickets = new Map<string, { botId: string; expiresAt: number }>();
	readonly #watchVncTickets = new Map<string, { botId: string; expiresAt: number }>();
	readonly #toolStepIds = new Map<string, string>();
	readonly #lastAssistantTexts = new Map<string, string>();
	readonly #streamedTexts = new Map<string, string>();
	readonly #activeDelegations = new Map<string, RemoteDelegationEntry>();
	readonly #delegationByWorkerRunId = new Map<string, RemoteDelegationEntry>();
	readonly #delegationsByRequestId = new Map<string, Promise<RemoteDelegationEntry>>();
	readonly #rootDelegationCounts = new Map<string, number>();
	readonly #rootActiveRuns = new Map<string, number>();
	readonly #delegatedRuns = new Set<string>();
	readonly #waitingOnBots = new Map<string, Map<string, number>>();
	readonly #activeGroupTurnsByGroup = new Map<string, Set<string>>();
	readonly #cancelledGroupTurns = new Set<string>();
	readonly #staleSessions = new Set<string>();
	readonly #resolvingProposals = new Set<string>();
	readonly #currentRunIdByBot = new Map<string, string>();
	readonly #abortGraceTimers = new Map<string, NodeJS.Timeout>();
	readonly #maxRunRetries: number;
	readonly #retryBaseDelayMs: number;
	#disposed = false;
	#nextId = 0;

	constructor(
		store: BotStore,
		supervisor: SupervisorClient,
		events: BotEventBus,
		options?: { maxRunRetries?: number; retryBaseDelayMs?: number },
	) {
		this.#store = store;
		this.#supervisor = supervisor;
		this.#events = events;
		this.#maxRunRetries = Math.max(0, options?.maxRunRetries ?? BOT_RUN_MAX_RETRIES);
		this.#retryBaseDelayMs = Math.max(1, options?.retryBaseDelayMs ?? BOT_RUN_RETRY_BASE_MS);
		this.#computerTools = new ComputerToolExecutor(supervisor, botId => this.#store.getComputer(botId).takeover);
	}

	get events(): BotEventBus {
		return this.#events;
	}

	async createBot(input: CreateBotInput): Promise<BotProfile> {
		if (input.engine && input.engine !== "omp") throw new Error("Only the omp engine is available.");
		const bot = this.#store.createBot(input);
		this.#events.emit({ type: "bot.created", bot });
		this.#recordAudit(bot.id, "bot.create", "info", bot.name);
		void this.#provision(bot);
		return bot;
	}

	async updateBot(botId: string, patch: UpdateBotInput): Promise<BotProfile | null> {
		const previous = this.#store.getBot(botId);
		if (!previous) return null;
		const updated = this.#store.updateBot(botId, patch);
		if (!updated) return null;
		const affectsRuntime =
			updated.name !== previous.name ||
			updated.role !== previous.role ||
			updated.model !== previous.model ||
			updated.instructions !== previous.instructions ||
			updated.approvalMode !== previous.approvalMode ||
			updated.workDir !== previous.workDir ||
			updated.actMode !== previous.actMode ||
			updated.computerEnabled !== previous.computerEnabled ||
			updated.computerTakeover !== previous.computerTakeover ||
			updated.crossInstance !== previous.crossInstance ||
			updated.containerProfile !== previous.containerProfile;
		const affectsContainer =
			updated.containerProfile !== previous.containerProfile ||
			updated.containerCpus !== previous.containerCpus ||
			updated.containerMemoryMb !== previous.containerMemoryMb;
		if (affectsRuntime) {
			if (this.#running.has(botId) || this.#activeRuns.has(botId)) {
				this.#staleSessions.add(botId);
			} else {
				this.#closeSession(botId);
			}
		}
		if (affectsContainer) {
			const existing = this.#store.getComputer(botId);
			const nextComputer: BotComputer = { ...existing, restartRequired: true };
			this.#store.setComputer(nextComputer);
			this.#events.emit({ type: "computer.updated", computer: nextComputer });
		}
		this.#events.emit({ type: "bot.updated", bot: updated });
		this.#recordAudit(botId, "bot.update", "info", updated.name);
		return updated;
	}

	dispose(): void {
		this.#disposed = true;
		for (const turns of this.#activeGroupTurnsByGroup.values()) {
			for (const turnId of turns) this.#cancelledGroupTurns.add(turnId);
		}
		this.#activeGroupTurnsByGroup.clear();
		for (const timer of this.#abortGraceTimers.values()) clearTimeout(timer);
		this.#abortGraceTimers.clear();
		for (const waiter of this.#approvalWaiters.values()) {
			if (waiter.timer) clearTimeout(waiter.timer);
		}
		this.#approvalWaiters.clear();
		for (const queue of this.#queues.values()) {
			for (const entry of queue) {
				this.#cancelledRuns.add(entry.run.id);
				entry.reject?.(new Error("Bot host shutting down."));
			}
		}
		this.#queues.clear();
		for (const runId of this.#currentRunIdByBot.values()) {
			this.#cancelledRuns.add(runId);
		}
		for (const botId of [...this.#sessions.keys()]) {
			this.#closeSession(botId);
		}
		this.#activeDelegations.clear();
		this.#delegationByWorkerRunId.clear();
		this.#delegationsByRequestId.clear();
		this.#waitingOnBots.clear();
		this.#delegatedRuns.clear();
		this.#rootActiveRuns.clear();
		this.#vncTickets.clear();
		this.#watchVncTickets.clear();
	}

	markRead(targetKey: string, readAt?: number): void {
		if (typeof targetKey !== "string") return;
		const trimmed = targetKey.trim();
		if (!/^(?:bot|group):[\w-]+$/.test(trimmed)) return;
		const now = Date.now();
		const ts = typeof readAt === "number" && Number.isFinite(readAt) ? Math.min(readAt, now) : now;
		this.#store.markTargetRead(trimmed, ts);
	}

	async resetSession(botId: string): Promise<void> {
		await this.#cancelDelegationsForBot(botId);
		await this.#cancelActiveRunForBot(botId);
		this.#cancelQueued(botId);
		this.#closeSession(botId);
		this.#store.clearMessages(botId);
		this.#store.clearDelegationsForBot(botId);
		this.#store.clearDmRunsForBot(botId);
		await this.#supervisor.command(botId, ["rm", "-rf", "/data/.omp/agent/sessions"]).catch(() => undefined);
		const bot = this.#store.getBot(botId);
		if (bot) this.#events.emit({ type: "bot.updated", bot });
		this.#recordAudit(botId, "bot.reset_session", "info", null);
	}

	async reconcile(): Promise<void> {
		for (const run of this.#store.listActiveRuns()) {
			const failed = this.#store.updateRun(run.id, {
				state: "failed",
				endedAt: Date.now(),
				error: "Bot host restarted before the run completed.",
			});
			if (failed) {
				this.#cleanupTerminalRun(failed);
				this.#events.emit({ type: "run.updated", run: failed });
			}
		}
		for (const approval of this.#store.listPendingApprovals()) this.#settleApproval(approval.id, false);
		this.#store.failStaleToolStepsAndDelegations();
		this.#store.ensureChiefBot();
		await Promise.allSettled(this.#store.listBots().map(bot => this.#provision(bot)));
	}

	async deleteBot(botId: string): Promise<void> {
		const bot = this.#store.getBot(botId);
		if (bot?.isMain && this.#store.listBots().filter(item => item.isMain).length <= 1) {
			throw new Error("The primary Chief bot cannot be deleted.");
		}
		const affectedGroups = this.#store.listGroups().filter(g => g.memberIds.includes(botId));
		await this.#cancelDelegationsForBot(botId);
		const running =
			this.#activeRuns.get(botId)?.runId ??
			this.#currentRunIdByBot.get(botId) ??
			this.#store.listRuns(botId).find(run => run.state === "running")?.id;
		if (running) await this.cancelRun(running);
		this.#closeSession(botId);
		this.#cancelQueued(botId);
		this.#computerTools.cleanupBot(botId);
		for (const [ticket, value] of this.#watchVncTickets) {
			if (value.botId === botId) this.#watchVncTickets.delete(ticket);
		}
		await this.#supervisor.deleteContainer(botId).catch(() => undefined);
		this.#recordAudit(botId, "bot.delete", "info", bot?.name ?? null);
		this.#store.deleteBot(botId);
		this.#events.emit({ type: "bot.deleted", botId });
		for (const group of affectedGroups) {
			const updated = this.#store.getGroup(group.id);
			if (updated) this.#events.emit({ type: "group.updated", group: updated });
		}
	}

	async #stageRemoteAttachments(
		botId: string,
		attachments?: BotAttachment[],
		extraTargetBotIds?: string[],
	): Promise<{ persisted: BotAttachment[]; images: ImageContent[]; promptSuffix: string }> {
		if (!attachments || attachments.length === 0) return { persisted: [], images: [], promptSuffix: "" };
		const persisted: BotAttachment[] = [];
		const images: ImageContent[] = [];
		const lines: string[] = [];
		const allTargets = [...new Set([botId, ...(extraTargetBotIds ?? [])])];
		for (const att of attachments) {
			const safeName = path
				.basename(att.name.trim() || "attachment")
				.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "_");
			const relPath = `attachments/${Date.now()}-${randomUUID().slice(0, 6)}-${safeName}`;
			let stagedPath = `/data/workspace/${relPath}`;
			if (att.data) {
				const bytes = Buffer.from(att.data, "base64");
				const results = await Promise.allSettled(allTargets.map(id => this.writeFile(id, relPath, bytes)));
				if (results.every(r => r.status === "rejected")) {
					stagedPath = att.name;
				}
				if (att.kind === "image") {
					images.push({ type: "image", data: att.data, mimeType: att.mimeType || "image/png" });
				}
			} else if (att.path?.startsWith("/data/workspace/")) {
				// Retry of a previously persisted message whose attachment is already staged in the container.
				stagedPath = att.path;
				if (att.kind === "image") {
					const existingRel = att.path.slice("/data/workspace/".length);
					const bytes = await this.readFile(botId, existingRel).catch(() => null);
					if (bytes && bytes.byteLength > 0) {
						images.push({
							type: "image",
							data: Buffer.from(bytes).toString("base64"),
							mimeType: att.mimeType || "image/png",
						});
					}
				}
			}
			persisted.push({
				id: att.id || randomUUID(),
				kind: att.kind,
				name: att.name,
				mimeType: att.mimeType || "application/octet-stream",
				size: att.size,
				path: stagedPath,
				...(att.previewUrl && !att.previewUrl.startsWith("blob:") && att.previewUrl.length <= 450_000
					? { previewUrl: att.previewUrl }
					: {}),
			});
			lines.push(
				`- [${att.kind}] ${att.name} (${att.mimeType || "application/octet-stream"}, ${att.size} B) -> ${stagedPath}`,
			);
		}
		const promptSuffix =
			lines.length > 0
				? `\n\n[Attached files saved in /data/workspace/attachments]\n${lines.join("\n")}\nInspect inline images directly when supported, or read/process the staged paths with your tools.`
				: "";
		return { persisted, images, promptSuffix };
	}

	async sendMessage(botId: string, content: string, attachments?: BotAttachment[]): Promise<BotRun> {
		const trimmed = content.trim();
		const staged = await this.#stageRemoteAttachments(botId, attachments);
		const modelPrompt = `${trimmed || "(User sent attachment(s) without text.)"}${staged.promptSuffix}`;
		return await this.#enqueue(
			botId,
			modelPrompt,
			"message",
			null,
			"queue",
			"chat",
			null,
			null,
			undefined,
			undefined,
			undefined,
			{ displayContent: trimmed, attachments: staged.persisted, images: staged.images },
		);
	}

	async runRoutine(routine: BotRoutine, scheduledFor: number | null = null): Promise<BotRun> {
		return await this.#enqueue(
			routine.botId,
			wrapRoutinePrompt(routine),
			"routine",
			routine.id,
			"skip",
			"routine",
			routine.name,
			null,
			undefined,
			undefined,
			undefined,
			{ scheduledFor },
		);
	}

	async runManual(
		botId: string,
		prompt: string,
		routineId: string | null = null,
		routineName: string | null = null,
	): Promise<BotRun> {
		return await this.#enqueue(
			botId,
			prompt,
			"manual",
			routineId,
			"queue",
			routineId ? "routine" : "manual",
			routineName,
		);
	}

	async cancelRun(runId: string): Promise<BotRun | null> {
		const run = this.#store.getRun(runId);
		if (!run) return null;
		if (isTerminalRunState(run.state)) {
			this.#cleanupTerminalRun(run);
			return run;
		}
		if (run.state === "queued") {
			this.#cancelledRuns.delete(runId);
			const queue = this.#queues.get(run.botId);
			if (queue) {
				const removed = queue.find(item => item.run.id === runId);
				this.#queues.set(
					run.botId,
					queue.filter(item => item.run.id !== runId),
				);
				if (removed) {
					this.#markWorkerDelegationCancelled(runId);
					this.#decrementRootRuns(removed.rootKey);
					removed.reject?.(new Error("Run cancelled."));
				}
			}
		} else {
			this.#cancelledRuns.add(runId);
		}
		if (run.groupId && !this.#delegationByWorkerRunId.has(runId)) {
			this.#cancelGroupTurns(run.groupId);
			this.#cancelQueuedForGroup(run.groupId, runId);
		}
		this.#markWorkerDelegationCancelled(runId);
		await this.#cancelChildDelegations(runId);
		const active = this.#activeRuns.get(run.botId);
		if (active?.runId === runId) {
			this.#sessions.get(run.botId)?.session.send({ type: "abort" });
			const existingGrace = this.#abortGraceTimers.get(runId);
			if (existingGrace) clearTimeout(existingGrace);
			const grace = setTimeout(() => {
				this.#abortGraceTimers.delete(runId);
				if (this.#activeRuns.get(run.botId)?.runId === runId) {
					this.#closeSession(run.botId);
					active.pending.reject(new Error("Run cancelled."));
				}
			}, 8_000);
			grace.unref?.();
			this.#abortGraceTimers.set(runId, grace);
		}
		const cancelled = this.#store.updateRun(runId, { state: "cancelled", endedAt: Date.now() });
		if (cancelled) {
			this.#failRunningToolSteps(cancelled.id);
			this.#cleanupTerminalRun(cancelled);
			this.#events.emit({ type: "run.updated", run: cancelled });
		}
		return cancelled;
	}

	async resolveApproval(id: string, approved: boolean, choice?: string): Promise<BotApproval | null> {
		return this.#settleApproval(id, approved, undefined, choice);
	}

	hasRoutineToken(token: string): boolean {
		return this.#routineTokens.has(token);
	}

	listRoutinesForToken(token: string): { routines: BotRoutine[]; now: number; timeZone: string } {
		const botId = this.#routineTokens.get(token);
		if (!botId) throw new Error("Invalid routine callback token.");
		return {
			routines: this.#store.listRoutines(botId),
			now: Date.now(),
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
		};
	}

	getWorkspaceSettings(): BotWorkspaceSettings {
		return this.#store.getWorkspaceSettings();
	}

	updateWorkspaceSettings(patch: Partial<BotWorkspaceSettings>): BotWorkspaceSettings {
		const previous = this.#store.getWorkspaceSettings();
		const next = this.#store.updateWorkspaceSettings(patch);
		if (next.defaultApprovalMode !== previous.defaultApprovalMode) {
			for (const bot of this.#store.listBots()) {
				const prevEff = resolveEffectiveApprovalMode(bot.approvalMode, previous.defaultApprovalMode);
				const nextEff = resolveEffectiveApprovalMode(bot.approvalMode, next.defaultApprovalMode);
				if (prevEff !== nextEff) {
					if (this.#running.has(bot.id) || this.#activeRuns.has(bot.id)) {
						this.#staleSessions.add(bot.id);
					} else {
						this.#closeSession(bot.id);
					}
				}
			}
		}
		this.#events.emit({ type: "workspace.settings.updated", settings: next });
		return next;
	}

	async proposeRoutine(token: string, input: unknown): Promise<BotRoutineProposal> {
		const botId = this.#routineTokens.get(token);
		if (!botId) throw new Error("Invalid routine callback token.");
		const active = this.#activeRuns.get(botId);
		if (!active) throw new Error("No bot run is active.");
		if (this.#store.getComputer(botId).takeover) throw new Error("A person is controlling this bot's computer.");
		const prepared = prepareRoutineProposal(input, this.#store, botId, active.runId);
		const previousRoutine = prepared.routineId ? this.#store.getRoutine(prepared.routineId) : null;
		const bot = this.#store.getBot(botId);
		const effectivePolicy = resolveEffectiveApprovalMode(
			bot?.approvalMode,
			this.#store.getWorkspaceSettings().defaultApprovalMode,
		);
		if (shouldAutoApplyRoutine(effectivePolicy)) {
			const proposal = this.#store.createRoutineProposal({
				...prepared,
				autoApplied: true,
				previousRoutine,
			});
			const applied = await this.resolveRoutineProposal(proposal.id, true);
			if (applied?.state === "applied") return applied;
			throw new Error(applied?.error || "Failed to apply routine change.");
		}
		const proposal = this.#store.createRoutineProposal({
			...prepared,
			previousRoutine,
		});
		this.#events.emit({ type: "routineProposal.updated", proposal });
		this.#recordAudit(
			botId,
			"routine.proposal",
			"info",
			`${proposal.action}: ${proposal.name ?? proposal.routineId ?? ""}`,
			proposal.runId,
		);
		return proposal;
	}

	async resolveRoutineProposal(id: string, approved: boolean): Promise<BotRoutineProposal | null> {
		if (this.#resolvingProposals.has(id)) {
			return this.#store.getRoutineProposal(id);
		}
		const current = this.#store.getRoutineProposal(id);
		if (current?.state !== "pending") return current;
		this.#resolvingProposals.add(id);
		try {
			if (!approved) {
				const denied = this.#store.updateRoutineProposal(id, { state: "denied", resolvedAt: Date.now() });
				if (denied) {
					this.#events.emit({ type: "routineProposal.updated", proposal: denied });
					this.#recordAudit(
						denied.botId,
						"routine.proposal.deny",
						"deny",
						denied.name ?? denied.routineId,
						denied.runId,
					);
				}
				return denied;
			}

			let resultRoutineId: string | null = null;
			let routine: BotRoutine | null = null;
			try {
				const now = Date.now();
				if (current.action === "create") {
					if (!current.name || !current.prompt || !current.schedule)
						throw new Error("The routine proposal is incomplete.");
					const nextRunAt = current.enabled ? nextFireAfter(current.schedule, now) : null;
					if (current.enabled && nextRunAt === null) throw new Error("The schedule has no future run.");
					routine = this.#store.createRoutine(
						{
							botId: current.botId,
							name: current.name,
							prompt: current.prompt,
							schedule: current.schedule,
							enabled: current.enabled ?? true,
						},
						nextRunAt,
					);
					resultRoutineId = routine.id;
				} else {
					const existing = current.routineId ? this.#store.getRoutine(current.routineId) : null;
					if (!existing || existing.botId !== current.botId) throw new Error("That routine no longer exists.");
					if (current.expectedUpdatedAt !== existing.updatedAt)
						throw new Error("The routine changed after this proposal was created.");
					resultRoutineId = existing.id;
					switch (current.action) {
						case "update": {
							if (!current.name || !current.prompt || !current.schedule)
								throw new Error("The routine proposal is incomplete.");
							const nextRunAt = current.enabled ? nextFireAfter(current.schedule, now) : null;
							if (current.enabled && nextRunAt === null) throw new Error("The schedule has no future run.");
							routine = this.#store.updateRoutine(existing.id, {
								name: current.name,
								prompt: current.prompt,
								schedule: current.schedule,
								enabled: current.enabled ?? existing.enabled,
								nextRunAt,
							});
							break;
						}
						case "pause":
							routine = this.#store.updateRoutine(existing.id, { enabled: false, nextRunAt: null });
							break;
						case "resume": {
							const nextRunAt = nextFireAfter(existing.schedule, now);
							if (nextRunAt === null) throw new Error("The routine has no future run.");
							routine = this.#store.updateRoutine(existing.id, { enabled: true, nextRunAt });
							break;
						}
						case "delete":
							this.#store.deleteRoutine(existing.id);
							this.#events.emit({ type: "routine.deleted", botId: existing.botId, routineId: existing.id });
							break;
						case "run_now":
							await this.runManual(existing.botId, wrapRoutinePrompt(existing), existing.id, existing.name);
							routine = existing;
							break;
					}
				}
				const applied = this.#store.updateRoutineProposal(id, {
					state: "applied",
					resolvedAt: Date.now(),
					resultRoutineId,
				});
				if (routine) this.#events.emit({ type: "routine.updated", routine });
				if (applied) this.#events.emit({ type: "routineProposal.updated", proposal: applied });
				this.#recordAudit(
					current.botId,
					`routine.${current.action}`,
					"allow",
					current.name ?? current.routineId,
					current.runId,
				);
				return applied;
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : String(cause);
				const failed = this.#store.updateRoutineProposal(id, {
					state: "failed",
					resolvedAt: Date.now(),
					error: message,
				});
				if (failed) this.#events.emit({ type: "routineProposal.updated", proposal: failed });
				this.#recordAudit(current.botId, `routine.${current.action}`, "deny", message, current.runId);
				return failed;
			}
		} finally {
			this.#resolvingProposals.delete(id);
		}
	}

	async undoRoutineProposal(id: string): Promise<BotRoutineProposal | null> {
		const current = this.#store.getRoutineProposal(id);
		if (current?.state !== "applied") return current;
		const now = Date.now();
		if (current.action === "run_now") {
			throw new Error("Manual routine runs cannot be undone.");
		}
		const appliedAt = current.resolvedAt ?? current.createdAt;
		if (current.action === "create") {
			if (current.resultRoutineId) {
				const existing = this.#store.getRoutine(current.resultRoutineId);
				if (existing) {
					if (existing.updatedAt > appliedAt + 1000) {
						throw new Error("This routine was modified after creation and can no longer be undone.");
					}
					this.#store.deleteRoutine(existing.id);
					this.#events.emit({ type: "routine.deleted", botId: existing.botId, routineId: existing.id });
				}
			}
		} else if (current.action === "delete") {
			const previous = current.previousRoutine;
			if (!previous) throw new Error("No previous routine state available to undo.");
			if (this.#store.getRoutine(previous.id)) {
				throw new Error("That routine already exists again.");
			}
			const nextRunAt = previous.enabled ? nextFireAfter(previous.schedule, now) : null;
			const restored = this.#store.restoreRoutine(
				{ ...previous, enabled: previous.enabled && nextRunAt !== null },
				nextRunAt,
			);
			this.#events.emit({ type: "routine.updated", routine: restored });
		} else {
			const previous = current.previousRoutine;
			if (!previous) throw new Error("No previous routine state available to undo.");
			const existing = this.#store.getRoutine(previous.id);
			if (!existing) throw new Error("This routine was deleted and can no longer be undone.");
			if (existing.updatedAt > appliedAt + 1000) {
				throw new Error("This routine was modified after the change and can no longer be undone.");
			}
			const nextRunAt = previous.enabled ? nextFireAfter(previous.schedule, now) : null;
			const restored = this.#store.restoreRoutine(
				{ ...previous, enabled: previous.enabled && nextRunAt !== null },
				nextRunAt,
			);
			this.#events.emit({ type: "routine.updated", routine: restored });
		}
		const reverted = this.#store.updateRoutineProposal(id, {
			state: "reverted",
			resolvedAt: now,
		});
		if (reverted) {
			this.#events.emit({ type: "routineProposal.updated", proposal: reverted });
			this.#recordAudit(
				reverted.botId,
				`routine.${reverted.action}.undo`,
				"info",
				reverted.name ?? reverted.routineId,
				reverted.runId,
			);
		}
		return reverted;
	}

	issueVncTicket(botId: string): string {
		const computer = this.#store.getComputer(botId);
		if (!computer.takeover) throw new Error("Take control before opening the bot desktop.");
		const now = Date.now();
		for (const [ticket, value] of this.#vncTickets) {
			if (value.expiresAt <= now) this.#vncTickets.delete(ticket);
		}
		const ticket = randomBytes(32).toString("base64url");
		this.#vncTickets.set(ticket, { botId, expiresAt: now + 2 * 60_000 });
		return ticket;
	}

	resolveVncTicket(ticket: string): string | null {
		const value = this.#vncTickets.get(ticket);
		if (!value) return null;
		if (value.expiresAt <= Date.now()) {
			this.#vncTickets.delete(ticket);
			return null;
		}
		if (!this.#store.getComputer(value.botId).takeover) {
			this.#vncTickets.delete(ticket);
			return null;
		}
		return value.botId;
	}

	issueWatchVncTicket(botId: string): string {
		const now = Date.now();
		for (const [ticket, value] of this.#watchVncTickets) {
			if (value.expiresAt <= now) this.#watchVncTickets.delete(ticket);
		}
		const ticket = randomBytes(32).toString("base64url");
		this.#watchVncTickets.set(ticket, { botId, expiresAt: now + 10 * 60_000 });
		return ticket;
	}

	resolveWatchVncTicket(ticket: string): string | null {
		const value = this.#watchVncTickets.get(ticket);
		if (!value) return null;
		if (value.expiresAt <= Date.now()) {
			this.#watchVncTickets.delete(ticket);
			return null;
		}
		return value.botId;
	}

	async takeover(botId: string, options?: { preserveActiveRun?: boolean }): Promise<BotComputer> {
		const computer: BotComputer = {
			...this.#store.getComputer(botId),
			takeover: true,
			takeoverStartedAt: Date.now(),
			controlState: "human",
		};
		this.#store.setComputer(computer);
		this.#recordAudit(botId, "bot.takeover", "info", options?.preserveActiveRun ? "preserve_run" : null);
		if (options?.preserveActiveRun !== true) {
			this.#cancelQueued(botId);
			await this.#cancelActiveRunForBot(botId);
		}
		this.#events.emit({ type: "computer.updated", computer });
		return computer;
	}

	async release(botId: string): Promise<BotComputer> {
		const computer: BotComputer = {
			...this.#store.getComputer(botId),
			takeover: false,
			takeoverStartedAt: null,
			controlState: "bot",
			helpReason: null,
		};
		for (const [ticket, value] of this.#vncTickets) {
			if (value.botId === botId) this.#vncTickets.delete(ticket);
		}
		this.#store.setComputer(computer);
		this.#recordAudit(botId, "bot.release", "info", null);
		this.#events.emit({ type: "computer.updated", computer });
		return computer;
	}

	async listFiles(botId: string, dirPath = ""): Promise<BotFileEntry[]> {
		const resolved = resolveBotPath(dirPath || ".");
		return await this.#supervisor.listFiles(botId, resolved);
	}

	async readFile(botId: string, filePath: string): Promise<Uint8Array> {
		const resolved = resolveBotPath(filePath);
		this.#recordAudit(botId, "file.read", "info", resolved);
		return await this.#supervisor.readFile(botId, resolved);
	}

	async writeFile(botId: string, filePath: string, content: Uint8Array): Promise<void> {
		const resolved = resolveBotPath(filePath);
		this.#recordAudit(botId, "file.write", "info", resolved);
		await this.#supervisor.writeFile(botId, resolved, content);
	}

	async runTerminal(botId: string, command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		if (!command.trim()) throw new Error("Command is required.");
		this.#recordAudit(botId, "terminal.command", "info", command);
		const res = await this.#supervisor.command(botId, ["sh", "-lc", command]);
		if (res.exitCode === 124) {
			const note = "[timed out after 120s]";
			return {
				...res,
				stderr: res.stderr ? `${res.stderr.trimEnd()}\n${note}` : note,
			};
		}
		return res;
	}

	async readClipboard(botId: string): Promise<string> {
		const bot = this.#store.getBot(botId);
		if (bot?.containerProfile === "headless") {
			throw new Error("Clipboard sync requires a desktop container.");
		}
		this.#recordAudit(botId, "clipboard.read", "info", null);
		const result = await this.#supervisor.command(botId, ["xclip", "-selection", "clipboard", "-o"]);
		if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Could not read clipboard.");
		return result.stdout;
	}

	async writeClipboard(botId: string, content: string): Promise<void> {
		const bot = this.#store.getBot(botId);
		if (bot?.containerProfile === "headless") {
			throw new Error("Clipboard sync requires a desktop container.");
		}
		this.#recordAudit(botId, "clipboard.write", "info", null);
		const result = await this.#supervisor.command(
			botId,
			[
				"sh",
				"-c",
				"cat > /tmp/omp-clipboard; setsid xclip -selection clipboard -i < /tmp/omp-clipboard >/dev/null 2>&1 & for i in $(seq 1 50); do xclip -selection clipboard -o > /tmp/omp-clipboard-check 2>/dev/null || true; if cmp -s /tmp/omp-clipboard /tmp/omp-clipboard-check; then rm -f /tmp/omp-clipboard /tmp/omp-clipboard-check; exit 0; fi; sleep 0.05; done; rm -f /tmp/omp-clipboard /tmp/omp-clipboard-check; exit 1",
			],
			content,
		);
		if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Could not write clipboard.");
	}

	#syncComputer(bot: BotProfile | null, container: SupervisorContainer, restartRequired?: boolean): BotComputer {
		const botId = bot?.id ?? container.name.replace(/^omp-bot-/, "");
		const existing = this.#store.getComputer(botId);
		const desiredProfile = bot?.containerProfile ?? "desktop";
		const actualProfile = container.profile ?? existing.profile ?? desiredProfile;
		const drifted =
			container.state !== "missing" &&
			bot !== null &&
			((container.profile !== undefined && container.profile !== desiredProfile) ||
				(bot.containerCpus !== undefined &&
					container.cpus !== null &&
					container.cpus !== undefined &&
					Math.abs(container.cpus - bot.containerCpus) > 0.05) ||
				(bot.containerMemoryMb !== undefined &&
					container.memoryMb !== null &&
					container.memoryMb !== undefined &&
					Math.abs(container.memoryMb - bot.containerMemoryMb) > 16));
		const computer: BotComputer = {
			...existing,
			botId,
			state: container.state,
			containerId: container.id,
			ip: container.ip,
			takeover: container.state === "running" ? existing.takeover : false,
			profile: actualProfile,
			image: container.image ?? existing.image ?? null,
			cpus: container.cpus ?? existing.cpus ?? null,
			memoryMb: container.memoryMb ?? existing.memoryMb ?? null,
			restartRequired:
				restartRequired !== undefined ? restartRequired : Boolean(existing.restartRequired || drifted),
		};
		this.#store.setComputer(computer);
		return computer;
	}

	async getComputer(botId: string): Promise<BotComputer> {
		try {
			const container = await this.#supervisor.getContainer(botId);
			const bot = this.#store.getBot(botId);
			return this.#syncComputer(bot, container);
		} catch {
			return this.#store.getComputer(botId);
		}
	}

	async getContainerStats(botId: string): Promise<BotContainerStats> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		return await this.#supervisor.getContainerStats(botId);
	}

	async #quiesceBotForContainerOp(botId: string): Promise<void> {
		await this.#cancelActiveRunForBot(botId);
		this.#closeSession(botId);
		this.#computerTools.cleanupBot(botId);
		for (const [ticket, value] of this.#vncTickets) {
			if (value.botId === botId) this.#vncTickets.delete(ticket);
		}
		for (const [ticket, value] of this.#watchVncTickets) {
			if (value.botId === botId) this.#watchVncTickets.delete(ticket);
		}
	}

	async startComputer(botId: string): Promise<BotComputer> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const container = await this.#ensureComputer(bot);
		const updatedBot = this.#store.updateBot(botId, { status: "ready" });
		if (updatedBot) this.#events.emit({ type: "bot.updated", bot: updatedBot });
		const computer = this.#syncComputer(updatedBot ?? bot, container);
		this.#events.emit({ type: "computer.updated", computer });
		this.#recordAudit(botId, "computer.start", "info", computer.profile ?? "desktop");
		return computer;
	}

	async stopComputer(botId: string): Promise<BotComputer> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		await this.#quiesceBotForContainerOp(botId);
		const container = await this.#supervisor.stopContainer(botId);
		const updatedBot = this.#store.updateBot(botId, { status: "stopped" });
		if (updatedBot) this.#events.emit({ type: "bot.updated", bot: updatedBot });
		const computer = this.#syncComputer(updatedBot ?? bot, container);
		this.#events.emit({ type: "computer.updated", computer });
		this.#recordAudit(botId, "computer.stop", "info", null);
		return computer;
	}

	async restartComputer(botId: string): Promise<BotComputer> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		await this.#quiesceBotForContainerOp(botId);
		const restarted = await this.#supervisor.restartContainer(botId);
		await this.#waitForContainerReady(bot, restarted);
		const updatedBot = this.#store.updateBot(botId, { status: "ready" });
		if (updatedBot) this.#events.emit({ type: "bot.updated", bot: updatedBot });
		const computer = this.#syncComputer(updatedBot ?? bot, restarted);
		this.#events.emit({ type: "computer.updated", computer });
		this.#recordAudit(botId, "computer.restart", "info", computer.profile ?? "desktop");
		return computer;
	}

	async recreateComputer(botId: string, options?: { pull?: boolean }): Promise<BotComputer> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		await this.#quiesceBotForContainerOp(botId);
		const provisioning = this.#store.updateBot(botId, { status: "provisioning" });
		if (provisioning) this.#events.emit({ type: "bot.updated", bot: provisioning });
		try {
			const recreated = await this.#supervisor.recreateContainer(bot, { pull: options?.pull === true });
			await this.#waitForContainerReady(bot, recreated);
			const readyBot = this.#store.updateBot(botId, { status: "ready" });
			if (readyBot) this.#events.emit({ type: "bot.updated", bot: readyBot });
			const computer = this.#syncComputer(readyBot ?? bot, recreated, false);
			this.#events.emit({ type: "computer.updated", computer });
			this.#recordAudit(
				botId,
				"computer.recreate",
				"info",
				`${computer.profile ?? "desktop"}${options?.pull ? " (pulled latest)" : ""}`,
			);
			return computer;
		} catch (error) {
			const failedBot = this.#store.updateBot(botId, { status: "error" });
			if (failedBot) this.#events.emit({ type: "bot.updated", bot: failedBot });
			throw error;
		}
	}

	async #provision(bot: BotProfile): Promise<void> {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			if (this.#disposed) return;
			try {
				await this.#ensureComputer(bot);
				const ready = this.#store.updateBot(bot.id, { status: "ready" });
				if (ready) this.#events.emit({ type: "bot.updated", bot: ready });
				return;
			} catch (error) {
				if (attempt < 2 && isRetryableBotRunError(error) && !this.#disposed) {
					await cancellableSleep(1_000 * 2 ** attempt, () => this.#disposed);
					continue;
				}
				const failed = this.#store.updateBot(bot.id, { status: "error" });
				if (failed) this.#events.emit({ type: "bot.updated", bot: failed });
				this.#events.emit({ type: "log", botId: bot.id, level: "error", message: String(error) });
				return;
			}
		}
	}

	async #waitForContainerReady(bot: BotProfile, container: SupervisorContainer, runId?: string): Promise<void> {
		if (container.state !== "running") throw new Error(`Bot computer is ${container.state}.`);
		const isAborted = () => this.#disposed || (runId !== undefined && this.#cancelledRuns.has(runId));
		const profile = container.profile ?? bot.containerProfile ?? "desktop";
		if (profile === "headless") {
			for (let attempt = 0; attempt < 20; attempt++) {
				if (isAborted()) throw new Error("Run cancelled.");
				const probe = await this.#supervisor
					.command(bot.id, ["sh", "-c", "test -f /tmp/omp-headless-ready || test -d /data/workspace"])
					.catch(() => null);
				if (probe?.exitCode === 0) return;
				if (isAborted()) throw new Error("Run cancelled.");
				if (attempt === 19) throw new Error("Bot headless container did not become ready.");
				await Bun.sleep(250);
			}
			return;
		}
		for (let attempt = 0; attempt < 60; attempt++) {
			if (isAborted()) throw new Error("Run cancelled.");
			const probe = await this.#supervisor
				.command(bot.id, [
					"sh",
					"-c",
					"curl -fsS http://127.0.0.1:9222/json/version >/dev/null && curl -fsS http://127.0.0.1:6080/vnc.html >/dev/null",
				])
				.catch(() => null);
			if (probe?.exitCode === 0) return;
			if (isAborted()) throw new Error("Run cancelled.");
			if (attempt === 59) throw new Error("Bot desktop did not become ready.");
			await Bun.sleep(500);
		}
	}

	async #ensureComputer(bot: BotProfile, runId?: string): Promise<SupervisorContainer> {
		let container: SupervisorContainer | null = null;
		try {
			container = await this.#supervisor.getContainer(bot.id);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (!/\b404\b|not found|no such container/i.test(msg)) {
				throw error;
			}
		}
		if (!container || container.state === "missing") container = await this.#supervisor.createContainer(bot);
		else if (container.state === "stopped") container = await this.#supervisor.startContainer(bot.id);
		await this.#waitForContainerReady(bot, container, runId);
		const computer = this.#syncComputer(bot, container);
		this.#events.emit({ type: "computer.updated", computer });
		return container;
	}

	createGroup(input: CreateGroupInput): BotGroup {
		const group = this.#store.createGroup(input);
		this.#events.emit({ type: "group.created", group });
		return group;
	}

	updateGroup(groupId: string, patch: UpdateGroupInput): BotGroup | null {
		const updated = this.#store.updateGroup(groupId, patch);
		if (updated) this.#events.emit({ type: "group.updated", group: updated });
		return updated;
	}

	deleteGroup(groupId: string): void {
		this.#cancelGroupTurns(groupId);
		this.#cancelQueuedForGroup(groupId);
		for (const [botId, active] of [...this.#activeRuns.entries()]) {
			if (active.groupId === groupId) {
				this.#cancelledRuns.add(active.runId);
				this.#denyPendingApprovals(active.runId);
				this.#sessions.get(botId)?.session.send({ type: "abort" });
				active.pending.reject(new Error("Run cancelled."));
				void this.#cancelChildDelegations(active.runId);
			}
		}
		this.#store.deleteGroup(groupId);
		this.#events.emit({ type: "group.deleted", groupId });
	}

	async sendGroupMessage(groupId: string, content: string, attachments?: BotAttachment[]): Promise<BotGroupMessage> {
		const group = this.#store.getGroup(groupId);
		if (!group) throw new Error("Group not found.");
		const allBots = this.#store.listBots();
		const members = group.memberIds
			.map(id => allBots.find(bot => bot.id === id))
			.filter((bot): bot is BotProfile => Boolean(bot));
		if (members.length === 0) throw new Error("Group has no active members.");
		const trimmed = content.trim();
		const parsedMentions = parseGroupMentions(trimmed, members);
		const uniqueMentions = parsedMentions.memberIds;
		const targets =
			uniqueMentions.length > 0
				? members.filter(m => uniqueMentions.includes(m.id))
				: group.mode === "admin" && group.adminBotId
					? [members.find(m => m.id === group.adminBotId) ?? members[0]!]
					: members;
		const leadBot = targets[0] ?? members[0]!;
		const staged = await this.#stageRemoteAttachments(
			leadBot.id,
			attachments,
			targets.slice(1).map(t => t.id),
		);
		const userMsg = this.#store.addGroupMessage(
			groupId,
			"user",
			null,
			trimmed,
			uniqueMentions,
			"invite",
			null,
			staged.persisted,
		);
		this.#events.emit({ type: "group.message.created", message: userMsg });
		const buildPrompt = () => {
			const latestBots = this.#store.listBots();
			const history = this.#store
				.listGroupMessages(groupId)
				.slice(-12)
				.map(m => {
					const name =
						m.senderKind === "user" ? "User" : (latestBots.find(b => b.id === m.senderBotId)?.name ?? "Bot");
					const attSummary = m.attachments?.length
						? ` [Attachments: ${m.attachments.map(a => `${a.name}${a.path ? ` (${a.path})` : ""}`).join(", ")}]`
						: "";
					return `[${name}]: ${m.content}${attSummary}`;
				})
				.join("\n");
			return `Group "${group.name}". Recent messages:\n${history}${staged.promptSuffix}\n\nRespond concisely. If you have nothing substantive to add, reply with exactly [PASS] to stay silent.`;
		};
		const turnId = randomUUID();
		let groupTurns = this.#activeGroupTurnsByGroup.get(groupId);
		if (!groupTurns) {
			groupTurns = new Set();
			this.#activeGroupTurnsByGroup.set(groupId, groupTurns);
		}
		groupTurns.add(turnId);
		void (async () => {
			try {
				for (const target of targets) {
					if (this.#disposed || this.#cancelledGroupTurns.has(turnId) || !this.#store.getGroup(groupId)) return;
					try {
						const replyWaiter = Promise.withResolvers<string>();
						const run = await this.#enqueue(
							target.id,
							buildPrompt(),
							"message",
							null,
							"queue",
							"chat",
							null,
							groupId,
							replyWaiter.resolve,
							replyWaiter.reject,
							undefined,
							{ images: staged.images },
						);
						const reply = await replyWaiter.promise;
						if (this.#disposed || this.#cancelledGroupTurns.has(turnId) || !this.#store.getGroup(groupId)) return;
						if (reply.trim() && !isPassReply(reply)) {
							const msg = this.#store.addGroupMessage(
								groupId,
								"bot",
								target.id,
								reply.trim(),
								[],
								"visible",
								run.id,
							);
							this.#events.emit({ type: "group.message.created", message: msg });
						}
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						if (
							this.#disposed ||
							this.#cancelledGroupTurns.has(turnId) ||
							!this.#store.getGroup(groupId) ||
							/\brun cancelled\b/i.test(message)
						) {
							return;
						}
						const msg = this.#store.addGroupMessage(
							groupId,
							"system",
							target.id,
							`${target.name}: ${message}`,
							[],
							"visible",
						);
						this.#events.emit({ type: "group.message.created", message: msg });
					}
				}
			} finally {
				this.#cancelledGroupTurns.delete(turnId);
				const activeSet = this.#activeGroupTurnsByGroup.get(groupId);
				if (activeSet) {
					activeSet.delete(turnId);
					if (activeSet.size === 0) this.#activeGroupTurnsByGroup.delete(groupId);
				}
			}
		})();
		return userMsg;
	}

	async #enqueue(
		botId: string,
		prompt: string,
		trigger: BotRun["trigger"],
		routineId: string | null,
		overlap: "queue" | "skip",
		source: "chat" | "routine" | "manual" | "handoff" = trigger === "routine"
			? "routine"
			: trigger === "manual"
				? "manual"
				: "chat",
		routineName: string | null = null,
		groupId: string | null = null,
		resolve?: (text: string) => void,
		reject?: (error: Error) => void,
		lineage?: { depth: number; rootKey: string; ancestors: readonly string[] },
		extra?: {
			displayContent?: string;
			attachments?: BotAttachment[];
			images?: ImageContent[];
			scheduledFor?: number | null;
			workRef?: string | null;
		},
	): Promise<BotRun> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		if (this.#store.getComputer(botId).takeover) throw new Error("A person is controlling this bot's computer.");
		const run = this.#store.createRun(botId, trigger, routineId, groupId);
		if (overlap === "skip" && (this.#running.has(botId) || (this.#queues.get(botId)?.length ?? 0) > 0)) {
			if (routineId && extra?.scheduledFor != null) {
				this.#store.markRoutineOccurrenceStatus(routineId, extra.scheduledFor, "skipped");
			}
			const skipped = this.#store.updateRun(run.id, { state: "skipped_overlap", endedAt: Date.now() });
			if (skipped) {
				this.#cleanupTerminalRun(skipped);
				this.#events.emit({ type: "run.updated", run: skipped });
			}
			resolve?.("");
			return skipped ?? run;
		}
		if (!groupId && source !== "handoff") {
			const message = this.#store.addMessage(botId, "user", extra?.displayContent ?? prompt, run.id, {
				source,
				routineName,
				attachments: extra?.attachments,
			});
			this.#events.emit({ type: "message.created", message });
		}
		this.#events.emit({ type: "run.updated", run });
		const queue = this.#queues.get(botId) ?? [];
		const rootKey = lineage?.rootKey ?? randomUUID();
		queue.push({
			run,
			prompt,
			...(extra?.images && extra.images.length > 0 ? { images: extra.images } : {}),
			source,
			routineName,
			groupId,
			workRef: extra?.workRef ?? null,
			scheduledFor: extra?.scheduledFor ?? null,
			depth: lineage?.depth ?? 0,
			rootKey,
			ancestors: lineage?.ancestors ?? [botId],
			resolve,
			reject,
		});
		this.#queues.set(botId, queue);
		this.#incrementRootRuns(rootKey);
		if (!this.#running.has(botId)) void this.#drain(botId);
		return run;
	}

	async #drain(botId: string): Promise<void> {
		if (this.#disposed || this.#running.has(botId)) return;
		const next = this.#queues.get(botId)?.shift();
		if (!next) {
			this.#queues.delete(botId);
			return;
		}
		let bot = this.#store.getBot(botId);
		if (!bot) {
			this.#markWorkerDelegationCancelled(next.run.id, false);
			this.#decrementRootRuns(next.rootKey);
			next.reject?.(new Error("Bot not found."));
			return;
		}
		if (this.#store.getComputer(botId).takeover) {
			const failed = this.#store.updateRun(next.run.id, {
				state: "failed",
				endedAt: Date.now(),
				error: "A person is controlling this bot's computer.",
			});
			if (failed) {
				this.#cleanupTerminalRun(failed);
				this.#events.emit({ type: "run.updated", run: failed });
			}
			this.#decrementRootRuns(next.rootKey);
			next.reject?.(new Error("A person is controlling this bot's computer."));
			if ((this.#queues.get(botId)?.length ?? 0) > 0) void this.#drain(botId);
			return;
		}
		this.#running.add(botId);
		this.#currentRunIdByBot.set(botId, next.run.id);
		let current = this.#store.updateRun(next.run.id, { state: "running", startedAt: Date.now() });
		if (current) this.#events.emit({ type: "run.updated", run: current });
		try {
			for (let attempt = 0; ; attempt += 1) {
				try {
					await this.#ensureComputer(bot, next.run.id);
					if (this.#disposed || this.#cancelledRuns.has(next.run.id)) throw new Error("Run cancelled.");
					await this.#execute(bot, next.run.id, next.prompt, next);
					break;
				} catch (error) {
					const err = error instanceof Error ? error : new Error(String(error));
					if (this.#disposed) throw err;
					const hadApproval = this.#store.listApprovals(botId).some(approval => approval.runId === next.run.id);
					const hadToolSteps = this.#store.listToolStepsForRun(next.run.id).length > 0;
					const hadAssistantMessage =
						!next.groupId &&
						this.#store.listMessages(botId, 20).some(m => m.runId === next.run.id && m.role === "assistant");
					const hadDelegation = this.#delegatedRuns.has(next.run.id);
					this.#failRunningToolSteps(next.run.id);
					this.#closeSession(botId);
					this.#streamedTexts.delete(next.run.id);
					this.#lastAssistantTexts.delete(next.run.id);
					const canRetry =
						!this.#disposed &&
						!hadApproval &&
						!hadToolSteps &&
						!hadAssistantMessage &&
						!hadDelegation &&
						!this.#cancelledRuns.has(next.run.id) &&
						attempt < this.#maxRunRetries &&
						isRetryableBotRunError(err);
					if (!canRetry) throw err;
					const retryAttempt = attempt + 1;
					const delayMs = botRetryDelayMs(retryAttempt, this.#retryBaseDelayMs);
					const reason = summarizeBotRetryReason(err);
					this.#recordAudit(
						botId,
						"run.retry",
						"info",
						`Retrying run (${retryAttempt}/${this.#maxRunRetries}) in ${delayMs}ms: ${reason}`,
						next.run.id,
					);
					const runningSnap = this.#store.getRun(next.run.id);
					if (runningSnap) {
						this.#events.emit({
							type: "run.updated",
							run: {
								...runningSnap,
								retryAttempt,
								retryMaxAttempts: this.#maxRunRetries,
								retryReason: reason,
							},
						});
					}
					const waited = await cancellableSleep(
						delayMs,
						() => this.#disposed || this.#cancelledRuns.has(next.run.id),
					);
					if (!waited || this.#disposed || this.#cancelledRuns.has(next.run.id)) {
						throw new Error("Run cancelled.");
					}
					const refreshedBot = this.#store.getBot(botId);
					if (!refreshedBot || refreshedBot.status === "stopped") {
						throw new Error(refreshedBot ? "Bot computer was stopped." : "Bot not found.");
					}
					if (this.#store.getComputer(botId).takeover) {
						throw new Error("A person is controlling this bot's computer.");
					}
					bot = refreshedBot;
					const clearSnap = this.#store.getRun(next.run.id);
					if (clearSnap) {
						this.#events.emit({
							type: "run.updated",
							run: {
								...clearSnap,
								retryAttempt: null,
								retryMaxAttempts: null,
								retryReason: null,
							},
						});
					}
				}
			}
			if (this.#disposed) {
				next.reject?.(new Error("Bot host shutting down."));
			} else if (this.#cancelledRuns.has(next.run.id)) {
				current = this.#store.getRun(next.run.id);
				next.reject?.(new Error("Run cancelled."));
			} else {
				current = this.#store.updateRun(next.run.id, { state: "succeeded", endedAt: Date.now() });
				if (next.run.routineId && next.scheduledFor != null && current?.state === "succeeded") {
					const prevFailures = this.#store.getRoutineConsecutiveFailures(next.run.routineId);
					this.#store.recordRoutineOutcome(next.run.routineId, botId, next.scheduledFor, "succeeded", next.run.id);
					if (prevFailures > 0) {
						const updatedRoutine = this.#store.getRoutine(next.run.routineId);
						if (updatedRoutine) this.#events.emit({ type: "routine.updated", routine: updatedRoutine });
					}
				}
				next.resolve?.(this.#lastAssistantTexts.get(next.run.id) ?? "");
			}
		} catch (error) {
			this.#closeSession(botId);
			if (this.#disposed) {
				next.reject?.(error instanceof Error ? error : new Error(String(error)));
			} else {
				current = this.#cancelledRuns.has(next.run.id)
					? this.#store.getRun(next.run.id)
					: this.#store.updateRun(next.run.id, {
							state: "failed",
							endedAt: Date.now(),
							error: error instanceof Error ? error.message : String(error),
						});
				if (next.run.routineId && next.scheduledFor != null && current?.state === "failed") {
					const failures = this.#store.recordRoutineOutcome(
						next.run.routineId,
						botId,
						next.scheduledFor,
						"failed",
						next.run.id,
					);
					const routine = this.#store.getRoutine(next.run.routineId);
					if (routine?.enabled && routine.schedule.kind !== "once") {
						const backoffMs = Math.min(4 * 60 * 60_000, 15 * 60_000 * 2 ** Math.max(0, failures - 1));
						const backedOffAt = Math.max(routine.nextRunAt ?? 0, Date.now() + backoffMs);
						const updated = this.#store.updateRoutine(routine.id, { nextRunAt: backedOffAt });
						if (updated) this.#events.emit({ type: "routine.updated", routine: updated });
					}
				}
				next.reject?.(error instanceof Error ? error : new Error(String(error)));
			}
		} finally {
			const grace = this.#abortGraceTimers.get(next.run.id);
			if (grace) {
				clearTimeout(grace);
				this.#abortGraceTimers.delete(next.run.id);
			}
			this.#running.delete(botId);
			this.#currentRunIdByBot.delete(botId);
			this.#activeRuns.delete(botId);
			this.#cancelledRuns.delete(next.run.id);
			this.#delegatedRuns.delete(next.run.id);
			this.#decrementRootRuns(next.rootKey);
			this.#completedMessages.delete(next.run.id);
			this.#lastAssistantTexts.delete(next.run.id);
			this.#streamedTexts.delete(next.run.id);
			if (!this.#disposed) {
				if (current?.state !== "succeeded") {
					this.#failRunningToolSteps(next.run.id);
				}
				if (current) {
					this.#cleanupTerminalRun(current);
					this.#events.emit({ type: "run.updated", run: current });
				}
				if (this.#staleSessions.delete(botId)) {
					this.#closeSession(botId);
				}
				if ((this.#queues.get(botId)?.length ?? 0) > 0) void this.#drain(botId);
			}
		}
	}

	#hostToolDefinitions(bot: BotProfile): HostToolDefinition[] {
		return [
			...(bot.computerEnabled === false || bot.containerProfile === "headless" ? [] : computerHostToolDefinitions()),
			...remoteTeamHostToolDefinitions(Boolean(bot.isMain)),
		];
	}

	async #getSession(bot: BotProfile): Promise<BotSession> {
		const existing = this.#sessions.get(bot.id);
		if (existing) return existing;
		const ready = Promise.withResolvers<void>();
		ready.promise.catch(() => {});
		const clearReadyTimer = () => {
			if (readyTimer) clearTimeout(readyTimer);
			readyTimer = null;
		};
		let readyTimer: NodeJS.Timeout | null = setTimeout(
			() => ready.reject(new Error("Bot did not start in time.")),
			90_000,
		);
		readyTimer.unref?.();
		let opened: ExecSession | null = null;
		let session: ExecSession;
		const routineToken = randomBytes(32).toString("base64url");
		this.#routineTokens.set(routineToken, bot.id);
		this.#botRoutineTokens.set(bot.id, routineToken);
		const clearRoutineToken = () => {
			if (this.#botRoutineTokens.get(bot.id) !== routineToken) return;
			this.#botRoutineTokens.delete(bot.id);
			this.#routineTokens.delete(routineToken);
		};
		const memoryLines = this.#store.recallMemory("bot", bot.id);
		const effectivePolicy = resolveEffectiveApprovalMode(
			bot.approvalMode,
			this.#store.getWorkspaceSettings().defaultApprovalMode,
		);
		const sessionBot: BotProfile = {
			...bot,
			approvalMode: effectivePolicy,
			instructions: buildBotIdentityPrompt(bot, memoryLines.join("\n")),
		};
		try {
			session = await this.#supervisor.connectExec(
				sessionBot,
				routineToken,
				frame => {
					if (!isRecord(frame)) return;
					if (opened && this.#sessions.get(bot.id)?.session !== opened) return;
					if (frame.type === "ready") {
						clearReadyTimer();
						ready.resolve();
						return;
					}
					this.#handleFrame(bot, frame);
				},
				() => {
					clearReadyTimer();
					ready.reject(new Error("Bot disconnected."));
					const current = opened ? this.#sessions.get(bot.id)?.session === opened : !this.#sessions.has(bot.id);
					if (!current) return;
					clearRoutineToken();
					if (opened) this.#sessions.delete(bot.id);
					const active = this.#activeRuns.get(bot.id);
					if (active) {
						this.#denyPendingApprovals(active.runId);
						active.pending.reject(new Error("Bot disconnected."));
					}
				},
			);
		} catch (error) {
			clearReadyTimer();
			clearRoutineToken();
			throw error;
		}
		opened = session;
		const readyWithTools = ready.promise.then(() => {
			if (this.#sessions.get(bot.id)?.session !== session) return;
			const tools = this.#hostToolDefinitions(bot);
			if (tools.length > 0) {
				session.send({ type: "set_host_tools", tools });
			}
		});
		readyWithTools.catch(() => {});
		const state = { session, ready: readyWithTools };
		this.#sessions.set(bot.id, state);
		return state;
	}

	async #execute(bot: BotProfile, runId: string, prompt: string, meta?: QueuedRun): Promise<void> {
		const promptId = `bot-${++this.#nextId}`;
		const done = Promise.withResolvers<void>();
		done.promise.catch(() => {});
		let settled = false;
		let remainingMs = resolveBotRunTimeoutMs();
		let timerStartedAt = Date.now();
		let timer: NodeJS.Timeout | null = null;
		let pendingApprovalCount = 0;

		const clearRunTimer = () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
		};

		const armRunTimer = () => {
			if (settled || pendingApprovalCount > 0) return;
			clearRunTimer();
			timerStartedAt = Date.now();
			timer = setTimeout(() => finish(new Error("Bot run hit its time limit.")), Math.max(1, remainingMs));
			timer.unref?.();
		};

		const pauseTimeout = () => {
			if (pendingApprovalCount === 0 && timer) {
				clearRunTimer();
				remainingMs = Math.max(1, remainingMs - (Date.now() - timerStartedAt));
			}
			pendingApprovalCount += 1;
		};

		const resumeTimeout = () => {
			pendingApprovalCount = Math.max(0, pendingApprovalCount - 1);
			if (pendingApprovalCount === 0) armRunTimer();
		};

		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearRunTimer();
			if (error) done.reject(error);
			else done.resolve();
		};
		const pending: PendingPrompt = {
			resolve: () => finish(),
			reject: error => finish(error),
			pauseTimeout,
			resumeTimeout,
		};
		this.#activeRuns.set(bot.id, {
			runId,
			promptId,
			pending,
			source: meta?.source ?? "chat",
			routineName: meta?.routineName ?? null,
			groupId: meta?.groupId ?? null,
			depth: meta?.depth ?? 0,
			rootKey: meta?.rootKey ?? randomUUID(),
			ancestors: meta?.ancestors ?? [bot.id],
		});
		try {
			const { session, ready } = await this.#getSession(bot);
			await ready;
			if (settled || this.#disposed || this.#cancelledRuns.has(runId)) {
				throw new Error("Run cancelled.");
			}
			armRunTimer();
			session.send({
				type: "prompt",
				id: promptId,
				message: prompt,
				...(meta?.images && meta.images.length > 0 ? { images: meta.images } : {}),
			});
			await done.promise;
		} finally {
			clearRunTimer();
			if (this.#activeRuns.get(bot.id)?.runId === runId) this.#activeRuns.delete(bot.id);
		}
	}

	#handleFrame(bot: BotProfile, frame: Record<string, unknown>): void {
		const active = this.#activeRuns.get(bot.id);
		if (!active) return;
		if (frame.type === "response" && frame.id === active.promptId) {
			if (frame.success === false) {
				active.pending.reject(new Error(typeof frame.error === "string" ? frame.error : "Prompt failed."));
				return;
			}
			if (frame.success === true && isRecord(frame.data) && frame.data.agentInvoked === false) {
				active.pending.resolve();
				return;
			}
		}
		if (frame.type === "prompt_result" && (frame.id === undefined || frame.id === active.promptId)) {
			if (frame.status === "completed") {
				const streamed = this.#streamedTexts.get(active.runId)?.trim() ?? "";
				if (!this.#lastAssistantTexts.has(active.runId) && streamed && !PUNCTUATION_ONLY_RE.test(streamed)) {
					this.#lastAssistantTexts.set(active.runId, streamed);
					if (!active.groupId) {
						const message = this.#store.addMessage(bot.id, "assistant", streamed, active.runId, {
							source: active.source,
							routineName: active.routineName,
						});
						this.#events.emit({ type: "message.created", message });
					}
				}
				if (active.lastAutoRetryFailure) {
					active.pending.reject(
						new BotRunError(active.lastAutoRetryFailure, { retryable: false, status: "error" }),
					);
					return;
				}
				active.pending.resolve();
			} else {
				active.pending.reject(
					botRunErrorFromFrame(
						frame.error,
						`Bot run ${String(frame.status ?? "failed")}.`,
						String(frame.status ?? "failed"),
					),
				);
			}
			return;
		}
		if (
			frame.type === "message_update" &&
			isRecord(frame.assistantMessageEvent) &&
			frame.assistantMessageEvent.type === "text_delta" &&
			typeof frame.assistantMessageEvent.delta === "string"
		) {
			this.#streamedTexts.set(
				active.runId,
				(this.#streamedTexts.get(active.runId) ?? "") + frame.assistantMessageEvent.delta,
			);
			if (active.groupId) {
				this.#events.emit({
					type: "group.delta",
					groupId: active.groupId,
					botId: bot.id,
					runId: active.runId,
					delta: frame.assistantMessageEvent.delta,
				});
			} else {
				this.#events.emit({
					type: "message.delta",
					botId: bot.id,
					runId: active.runId,
					delta: frame.assistantMessageEvent.delta,
				});
			}
			return;
		}
		if (
			frame.type === "message_update" &&
			isRecord(frame.assistantMessageEvent) &&
			frame.assistantMessageEvent.type === "thinking_end"
		) {
			const update = frame.assistantMessageEvent;
			const blockRec = isRecord(update.block) ? update.block : undefined;
			const partialContent =
				isRecord(update.partial) && Array.isArray(update.partial.content) ? update.partial.content : undefined;
			const contentIndex = typeof update.contentIndex === "number" ? update.contentIndex : -1;
			const partialBlock =
				contentIndex >= 0 && isRecord(partialContent?.[contentIndex]) ? partialContent[contentIndex] : undefined;
			const isNarration =
				blockRec?.narration === true || (partialBlock?.type === "thinking" && partialBlock.narration === true);
			const narrationText =
				typeof update.content === "string"
					? update.content
					: partialBlock?.type === "thinking" && typeof partialBlock.thinking === "string"
						? partialBlock.thinking
						: "";
			if (isNarration && narrationText.trim().length > 0 && !PUNCTUATION_ONLY_RE.test(narrationText.trim())) {
				const prior = this.#streamedTexts.get(active.runId) ?? "";
				const chunk = prior.length > 0 ? `\n\n${narrationText}` : narrationText;
				this.#streamedTexts.set(active.runId, prior + chunk);
				if (active.groupId) {
					this.#events.emit({
						type: "group.delta",
						groupId: active.groupId,
						botId: bot.id,
						runId: active.runId,
						delta: chunk,
					});
				} else {
					this.#events.emit({
						type: "message.delta",
						botId: bot.id,
						runId: active.runId,
						delta: chunk,
					});
				}
			}
			return;
		}
		if (frame.type === "message_end" && isRecord(frame.message) && frame.message.role === "assistant") {
			this.#streamedTexts.delete(active.runId);
			if (frame.message.stopReason === "error" || frame.message.stopReason === "aborted") {
				return;
			}
			const text = textFromMessage(frame.message);
			const messageKey = typeof frame.message.id === "string" ? frame.message.id : `${active.runId}:${text}`;
			const completed = this.#completedMessages.get(active.runId) ?? new Set<string>();
			if (text && !isTrivialToolPreamble(frame.message, text) && !completed.has(messageKey)) {
				completed.add(messageKey);
				this.#completedMessages.set(active.runId, completed);
				this.#lastAssistantTexts.set(active.runId, text);
				active.lastAutoRetryFailure = null;
				if (!active.groupId) {
					const message = this.#store.addMessage(bot.id, "assistant", text, active.runId, {
						source: active.source,
						routineName: active.routineName,
					});
					this.#events.emit({ type: "message.created", message });
				}
			}
			return;
		}
		if (frame.type === "auto_retry_start") {
			this.#streamedTexts.delete(active.runId);
			if (!active.retryPausedTimeout) {
				active.retryPausedTimeout = true;
				active.pending.pauseTimeout();
			}
			const attempt = typeof frame.attempt === "number" ? frame.attempt : 1;
			const maxAttempts = typeof frame.maxAttempts === "number" ? frame.maxAttempts : 10;
			const reason = summarizeBotRetryReason(frame.errorMessage);
			const runSnapshot = this.#store.getRun(active.runId);
			if (runSnapshot) {
				this.#events.emit({
					type: "run.updated",
					run: {
						...runSnapshot,
						retryAttempt: attempt,
						retryMaxAttempts: maxAttempts,
						retryReason: reason,
					},
				});
			}
			this.#recordAudit(
				bot.id,
				"run.retry",
				"info",
				`Sidecar auto-retry ${attempt}/${maxAttempts}: ${reason}`,
				active.runId,
			);
			return;
		}
		if (frame.type === "auto_retry_end") {
			if (active.retryPausedTimeout) {
				active.retryPausedTimeout = false;
				active.pending.resumeTimeout();
			}
			if (frame.success === false && typeof frame.finalError === "string" && frame.finalError.trim()) {
				active.lastAutoRetryFailure = frame.finalError.trim();
			} else if (frame.success === true) {
				active.lastAutoRetryFailure = null;
			}
			const runSnapshot = this.#store.getRun(active.runId);
			if (runSnapshot) {
				this.#events.emit({
					type: "run.updated",
					run: {
						...runSnapshot,
						retryAttempt: null,
						retryMaxAttempts: null,
						retryReason: null,
					},
				});
			}
			return;
		}
		if (frame.type === "host_tool_call" && typeof frame.id === "string" && typeof frame.toolName === "string") {
			const args = isRecord(frame.arguments) ? frame.arguments : {};
			void this.#handleHostTool(bot, active, frame.id, frame.toolName, args);
			return;
		}
		if (frame.type === "tool_execution_start" && typeof frame.toolName === "string") {
			const args = redactSensitiveToolArgs(frame.toolName, isRecord(frame.args) ? frame.args : {});
			const step = this.#store.createToolStep(bot.id, active.runId, frame.toolName, args, active.groupId);
			if (typeof frame.toolCallId === "string") this.#toolStepIds.set(frame.toolCallId, step.id);
			this.#events.emit({
				type: "tool.started",
				botId: bot.id,
				runId: active.runId,
				toolId: step.id,
				toolName: frame.toolName,
				args,
				groupId: active.groupId,
			});
			this.#recordAudit(bot.id, frame.toolName, "info", JSON.stringify(args).slice(0, 500), active.runId);
			return;
		}
		if (frame.type === "tool_execution_end" && typeof frame.toolName === "string") {
			const callId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
			const stepId = this.#toolStepIds.get(callId) ?? callId;
			if (callId) this.#toolStepIds.delete(callId);
			const ok = frame.isError !== true;
			const preview =
				frame.result !== undefined && frame.result !== null ? JSON.stringify(frame.result).slice(0, 600) : null;
			this.#store.finishToolStep(stepId, ok, preview);
			this.#events.emit({
				type: "tool.ended",
				botId: bot.id,
				runId: active.runId,
				toolId: stepId,
				toolName: frame.toolName,
				ok,
				outputPreview: preview,
				groupId: active.groupId,
			});
			return;
		}
		if (frame.type === "extension_ui_request") {
			void this.#handleExtensionUi(bot.id, active.runId, frame as unknown as ExtensionUIRequest);
		}
	}

	#closeSession(botId: string): void {
		const state = this.#sessions.get(botId);
		this.#sessions.delete(botId);
		const routineToken = this.#botRoutineTokens.get(botId);
		if (routineToken) {
			this.#botRoutineTokens.delete(botId);
			this.#routineTokens.delete(routineToken);
		}
		const active = this.#activeRuns.get(botId);
		if (active) {
			this.#denyPendingApprovals(active.runId);
			active.pending.reject(new Error("Bot session closed."));
		}
		state?.session.close();
	}

	async #cancelActiveRunForBot(botId: string): Promise<void> {
		const runId = this.#activeRuns.get(botId)?.runId ?? this.#currentRunIdByBot.get(botId);
		if (runId) await this.cancelRun(runId);
	}

	#failRunningToolSteps(runId: string): void {
		const failedSteps = this.#store.failRunningToolStepsForRun(runId);
		const failedStepIds = new Set(failedSteps.map(step => step.id));
		for (const [callId, stepId] of this.#toolStepIds) {
			if (failedStepIds.has(stepId)) this.#toolStepIds.delete(callId);
		}
		for (const step of failedSteps) {
			this.#events.emit({
				type: "tool.ended",
				botId: step.botId,
				runId: step.runId,
				toolId: step.id,
				toolName: step.toolName,
				ok: false,
				outputPreview: step.outputPreview ?? null,
				groupId: step.groupId ?? null,
			});
		}
	}

	#cancelQueued(botId: string): void {
		for (const item of this.#queues.get(botId) ?? []) {
			this.#cancelledRuns.delete(item.run.id);
			this.#markWorkerDelegationCancelled(item.run.id);
			this.#decrementRootRuns(item.rootKey);
			const cancelled = this.#store.updateRun(item.run.id, { state: "cancelled", endedAt: Date.now() });
			if (cancelled) {
				this.#cleanupTerminalRun(cancelled);
				this.#events.emit({ type: "run.updated", run: cancelled });
			}
			item.reject?.(new Error("Run cancelled."));
		}
		this.#queues.delete(botId);
	}

	#cancelGroupTurns(groupId: string): void {
		const turns = this.#activeGroupTurnsByGroup.get(groupId);
		if (!turns) return;
		for (const turnId of turns) this.#cancelledGroupTurns.add(turnId);
	}

	#cancelQueuedForGroup(groupId: string, exceptRunId?: string): void {
		for (const [botId, queue] of this.#queues) {
			const remaining: QueuedRun[] = [];
			for (const item of queue) {
				if (item.groupId === groupId && item.run.id !== exceptRunId) {
					this.#cancelledRuns.delete(item.run.id);
					this.#markWorkerDelegationCancelled(item.run.id);
					this.#decrementRootRuns(item.rootKey);
					const cancelled = this.#store.updateRun(item.run.id, { state: "cancelled", endedAt: Date.now() });
					if (cancelled) {
						this.#cleanupTerminalRun(cancelled);
						this.#events.emit({ type: "run.updated", run: cancelled });
					}
					item.reject?.(new Error("Run cancelled."));
				} else {
					remaining.push(item);
				}
			}
			if (remaining.length > 0) this.#queues.set(botId, remaining);
			else this.#queues.delete(botId);
		}
	}

	#incrementRootRuns(rootKey: string): void {
		this.#rootActiveRuns.set(rootKey, (this.#rootActiveRuns.get(rootKey) ?? 0) + 1);
	}

	#decrementRootRuns(rootKey: string): void {
		const remaining = (this.#rootActiveRuns.get(rootKey) ?? 1) - 1;
		if (remaining > 0) {
			this.#rootActiveRuns.set(rootKey, remaining);
			return;
		}
		this.#rootActiveRuns.delete(rootKey);
		this.#rootDelegationCounts.delete(rootKey);
		for (const key of this.#delegationsByRequestId.keys()) {
			if (key.startsWith(`${rootKey}:`)) this.#delegationsByRequestId.delete(key);
		}
	}

	#addWaitEdge(fromBotId: string, toBotId: string): void {
		let targets = this.#waitingOnBots.get(fromBotId);
		if (!targets) {
			targets = new Map();
			this.#waitingOnBots.set(fromBotId, targets);
		}
		targets.set(toBotId, (targets.get(toBotId) ?? 0) + 1);
	}

	#removeWaitEdge(fromBotId: string, toBotId: string): void {
		const targets = this.#waitingOnBots.get(fromBotId);
		if (!targets) return;
		const next = (targets.get(toBotId) ?? 1) - 1;
		if (next > 0) targets.set(toBotId, next);
		else targets.delete(toBotId);
		if (targets.size === 0) this.#waitingOnBots.delete(fromBotId);
	}

	#markWorkerDelegationCancelled(runId: string, emitEvent = true): void {
		const workerDelegation = this.#delegationByWorkerRunId.get(runId);
		if (!workerDelegation || workerDelegation.cancelled) return;
		workerDelegation.cancelled = true;
		if (emitEvent && !this.#disposed) {
			const cancelledDel = this.#store.updateDelegation(workerDelegation.id, {
				state: "cancelled",
				result: "Cancelled",
			});
			if (cancelledDel) this.#events.emit({ type: "delegation.updated", delegation: cancelledDel });
		}
	}

	async #cancelChildDelegations(parentRunId: string): Promise<void> {
		const children = [...this.#activeDelegations.values()].filter(entry => entry.fromRunId === parentRunId);
		for (const child of children) {
			this.#markWorkerDelegationCancelled(child.runId);
			await this.cancelRun(child.runId);
		}
	}

	async #cancelDelegationsForBot(botId: string): Promise<void> {
		const related = [...this.#activeDelegations.values()].filter(
			entry => entry.fromBotId === botId || entry.toBotId === botId,
		);
		for (const entry of related) {
			this.#markWorkerDelegationCancelled(entry.runId);
			await this.cancelRun(entry.runId);
		}
	}

	#recordAudit(
		botId: string,
		action: string,
		decision: BotAuditEntry["decision"],
		detail: string | null,
		runId: string | null = null,
	): void {
		const entry = this.#store.addAudit(botId, action, decision, detail, runId);
		this.#events.emit({ type: "audit.created", entry });
	}

	#settleApproval(
		id: string,
		approved: boolean,
		overrideState?: Exclude<BotApprovalState, "pending">,
		choice?: string,
	): BotApproval | null {
		const current = this.#store.getApproval(id);
		const waiter = this.#approvalWaiters.get(id);
		if (current?.state !== "pending") {
			if (waiter) {
				this.#approvalWaiters.delete(id);
				if (waiter.timer) clearTimeout(waiter.timer);
				waiter.resolve({ approved: current?.state === "approved" });
			}
			return current;
		}
		const nextState: Exclude<BotApprovalState, "pending"> = overrideState ?? (approved ? "approved" : "denied");
		const isApproved = nextState === "approved";
		const approval = this.#store.resolveApproval(id, nextState);
		if (!approval) return null;
		if (waiter) {
			this.#approvalWaiters.delete(id);
			if (waiter.timer) clearTimeout(waiter.timer);
			waiter.resolve({ approved: isApproved, choice: isApproved ? choice : undefined });
		}
		this.#events.emit({ type: "approval.resolved", approval });
		const auditDetail =
			nextState === "timed_out"
				? approval.body
					? `decision: timed_out\n${approval.body}`
					: "decision: timed_out"
				: approval.body;
		this.#recordAudit(approval.botId, approval.title, isApproved ? "allow" : "deny", auditDetail, approval.runId);
		return approval;
	}

	#denyPendingApprovals(runId: string): void {
		for (const approval of this.#store.listPendingApprovals(runId)) this.#settleApproval(approval.id, false);
	}

	#cleanupTerminalRun(run: BotRun): void {
		if (!isTerminalRunState(run.state)) return;
		this.#denyPendingApprovals(run.id);
		this.#completedMessages.delete(run.id);
	}

	#resolveBot(idOrName: string): BotProfile {
		const trimmed = idOrName.trim();
		if (!trimmed) throw new Error("Bot name or id is required.");
		const byId = this.#store.getBot(trimmed);
		if (byId) return byId;
		const byName = this.#store.listBots().find(bot => bot.name.toLowerCase() === trimmed.toLowerCase());
		if (!byName) throw new Error(`Bot "${trimmed}" not found.`);
		return byName;
	}

	async #startDelegation(
		bot: BotProfile,
		active: ActiveRun,
		args: Record<string, unknown>,
		mode: "sync" | "async" = "sync",
	): Promise<RemoteDelegationEntry> {
		const requestId = typeof args.request_id === "string" ? args.request_id.trim() : "";
		const reqKey = requestId ? `${active.rootKey}:${bot.id}:${requestId}` : "";
		if (reqKey) {
			const existing = this.#delegationsByRequestId.get(reqKey);
			if (existing) return await existing;
		}
		const init = Promise.withResolvers<RemoteDelegationEntry>();
		init.promise.catch(() => {});
		if (reqKey) {
			this.#delegationsByRequestId.set(reqKey, init.promise);
			init.promise.catch(() => {
				if (this.#delegationsByRequestId.get(reqKey) === init.promise) {
					this.#delegationsByRequestId.delete(reqKey);
				}
			});
		}
		let createdDelegationId: string | null = null;
		try {
			const target = this.#resolveBot(typeof args.to === "string" ? args.to : "");
			if (target.id === bot.id) throw new Error("A bot cannot delegate work to itself.");
			const goal = typeof args.goal === "string" ? args.goal.trim() : "";
			if (!goal) throw new Error("Delegation goal is required.");
			if (active.depth >= MAX_REMOTE_DELEGATION_DEPTH) {
				throw new Error("Maximum delegation depth reached; complete or answer directly.");
			}
			if (active.ancestors.includes(target.id)) {
				throw new Error(`Wait cycle detected: ${target.name} is already an active ancestor in this request.`);
			}
			if (mode === "sync" && wouldCreateWaitCycle(this.#waitingOnBots, bot.id, target.id)) {
				throw new Error(`Wait cycle detected: ${target.name} is already waiting on ${bot.name}.`);
			}
			const count = (this.#rootDelegationCounts.get(active.rootKey) ?? 0) + 1;
			if (count > MAX_REMOTE_DELEGATIONS_PER_ROOT) {
				throw new Error("Delegation budget exhausted for this request.");
			}
			this.#rootDelegationCounts.set(active.rootKey, count);
			this.#delegatedRuns.add(active.runId);

			const summary = typeof args.summary === "string" ? args.summary.trim().slice(0, 120) : undefined;
			const delegation = this.#store.createDelegation(bot.id, target.id, goal, summary, active.groupId);
			createdDelegationId = delegation.id;
			this.#events.emit({ type: "delegation.updated", delegation });
			const running = this.#store.updateDelegation(delegation.id, { state: "running" });
			if (running) this.#events.emit({ type: "delegation.updated", delegation: running });

			const incomingTaskMsg = this.#store.addMessage(
				target.id,
				"system",
				summary ? `${summary}\n\n${goal}` : goal,
				null,
				{
					source: "handoff",
					senderBotId: bot.id,
					workRef: delegation.workRef,
				},
			);
			this.#events.emit({ type: "message.created", message: incomingTaskMsg });

			const waiter = Promise.withResolvers<string>();
			waiter.promise.catch(() => {});
			const handoffPrompt = `[Delegated Work #${delegation.workRef} from ${bot.name}]\n${goal}`;
			const run = await this.#enqueue(
				target.id,
				handoffPrompt,
				"message",
				null,
				"queue",
				"handoff",
				null,
				null,
				waiter.resolve,
				waiter.reject,
				{
					depth: active.depth + 1,
					rootKey: active.rootKey,
					ancestors: [...active.ancestors, target.id],
				},
				{ workRef: delegation.workRef },
			);
			const entry: RemoteDelegationEntry = {
				id: delegation.id,
				workRef: delegation.workRef,
				fromBotId: bot.id,
				fromRunId: active.runId,
				toBotId: target.id,
				toBotName: target.name,
				runId: run.id,
				promise: Promise.resolve(""),
				cancelled: false,
			};
			let settled = false;
			const tracked = waiter.promise.then(
				result => {
					settled = true;
					if (
						!entry.cancelled &&
						!this.#disposed &&
						this.#store.getBot(entry.fromBotId) &&
						this.#store.getBot(entry.toBotId)
					) {
						const done = this.#store.updateDelegation(delegation.id, {
							state: "done",
							result: result.slice(0, 4000),
						});
						if (done) this.#events.emit({ type: "delegation.updated", delegation: done });
					}
					this.#activeDelegations.delete(entry.workRef);
					this.#delegationByWorkerRunId.delete(run.id);
					return result;
				},
				err => {
					settled = true;
					if (
						!entry.cancelled &&
						!this.#disposed &&
						this.#store.getBot(entry.fromBotId) &&
						this.#store.getBot(entry.toBotId)
					) {
						const failed = this.#store.updateDelegation(delegation.id, {
							state: "failed",
							result: err instanceof Error ? err.message : String(err),
						});
						if (failed) this.#events.emit({ type: "delegation.updated", delegation: failed });
					}
					this.#activeDelegations.delete(entry.workRef);
					this.#delegationByWorkerRunId.delete(run.id);
					throw err;
				},
			);
			tracked.catch(() => {});
			entry.promise = tracked;
			if (!settled) {
				this.#activeDelegations.set(entry.workRef, entry);
				this.#delegationByWorkerRunId.set(run.id, entry);
			}
			if (this.#disposed || this.#cancelledRuns.has(active.runId)) {
				this.#markWorkerDelegationCancelled(run.id);
				void this.cancelRun(run.id);
			}
			init.resolve(entry);
			return entry;
		} catch (error) {
			if (createdDelegationId) {
				const failed = this.#store.updateDelegation(createdDelegationId, {
					state: "failed",
					result: error instanceof Error ? error.message : String(error),
				});
				if (failed) this.#events.emit({ type: "delegation.updated", delegation: failed });
			}
			init.reject(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
	}

	async #executeTeamHostTool(
		bot: BotProfile,
		active: ActiveRun,
		toolName: string,
		args: Record<string, unknown>,
	): Promise<string | null> {
		switch (toolName) {
			case "list_bots": {
				const bots = this.#store.listBots().map(item => ({
					id: item.id,
					name: item.name,
					role: item.role,
					isMain: Boolean(item.isMain),
					containerProfile: item.containerProfile ?? "desktop",
					status: item.status,
					busy: this.#running.has(item.id),
				}));
				const groups = this.#store.listGroups().map(g => ({ id: g.id, name: g.name, mode: g.mode }));
				return JSON.stringify({ bots, groups });
			}
			case "bot_remember": {
				const text = typeof args.text === "string" ? args.text : "";
				const scope = active.groupId ? "group" : "bot";
				const scopeId = active.groupId ?? bot.id;
				const count = this.#store.addMemory(scope, scopeId, text, bot.name);
				this.#events.emit({ type: "memory.updated", botId: bot.id, count });
				return "Saved to memory.";
			}
			case "bot_recall": {
				const query = typeof args.query === "string" ? args.query : undefined;
				const scope = active.groupId ? "group" : "bot";
				const scopeId = active.groupId ?? bot.id;
				const matches = this.#store.recallMemory(scope, scopeId, query);
				return matches.length > 0 ? matches.join("\n") : "No matching memory entries.";
			}
			case "show_view": {
				const kind = typeof args.kind === "string" ? args.kind : "callout";
				const allowedKinds = new Set(["metrics", "table", "progress", "callout", "options", "confirm"]);
				if (!allowedKinds.has(kind)) throw new Error("Unsupported view card kind.");
				const viewCard: BotViewCard = {
					id: randomUUID(),
					title: typeof args.title === "string" ? args.title : undefined,
					kind: kind as BotViewCard["kind"],
					data: isRecord(args.data) ? args.data : {},
					state: kind === "options" || kind === "confirm" ? "pending" : undefined,
				};
				const message = this.#store.addMessage(bot.id, "assistant", viewCard.title ?? "", active.runId, {
					source: active.source,
					viewCard,
				});
				this.#events.emit({ type: "message.created", message });
				return "The view card is displayed on screen.";
			}
			case "delegate_work": {
				active.pending.pauseTimeout();
				let entry: RemoteDelegationEntry | undefined;
				try {
					entry = await this.#startDelegation(bot, active, args, "sync");
					this.#addWaitEdge(bot.id, entry.toBotId);
					const result = await entry.promise;
					return `[#${entry.workRef} from ${entry.toBotName}]: ${result || "(completed with empty response)"}`;
				} finally {
					if (entry) this.#removeWaitEdge(bot.id, entry.toBotId);
					active.pending.resumeTimeout();
				}
			}
			case "dispatch_work": {
				const entry = await this.#startDelegation(bot, active, args, "async");
				return JSON.stringify({
					workRef: entry.workRef,
					delegationId: entry.id,
					to: entry.toBotName,
					status: "running",
				});
			}
			case "wait_work": {
				const refs = (Array.isArray(args.work_refs) ? args.work_refs : [])
					.filter((item): item is string => typeof item === "string")
					.map(r => r.trim().replace(/^#/, ""));
				if (refs.length === 0) throw new Error("work_refs must contain at least one work reference.");
				active.pending.pauseTimeout();
				const waitTargets = new Set<string>();
				try {
					const results = await Promise.all(
						refs.map(async ref => {
							const entry = this.#activeDelegations.get(ref);
							if (!entry) {
								const stored = this.#store.listDelegations(200).find(d => d.workRef === ref);
								return stored
									? { workRef: stored.workRef, state: stored.state, result: stored.result ?? "" }
									: { workRef: ref, state: "missing", result: "Delegation not found." };
							}
							if (wouldCreateWaitCycle(this.#waitingOnBots, bot.id, entry.toBotId)) {
								return {
									workRef: entry.workRef,
									to: entry.toBotName,
									state: "failed",
									result: `Wait cycle detected: ${entry.toBotName} is already waiting on ${bot.name}.`,
								};
							}
							this.#addWaitEdge(bot.id, entry.toBotId);
							waitTargets.add(entry.toBotId);
							try {
								const result = await entry.promise;
								return { workRef: entry.workRef, to: entry.toBotName, state: "done", result };
							} catch (error) {
								return {
									workRef: entry.workRef,
									to: entry.toBotName,
									state: entry.cancelled ? "cancelled" : "failed",
									result: error instanceof Error ? error.message : String(error),
								};
							}
						}),
					);
					return JSON.stringify({ results });
				} finally {
					for (const targetBotId of waitTargets) this.#removeWaitEdge(bot.id, targetBotId);
					active.pending.resumeTimeout();
				}
			}
			case "cancel_work": {
				const ref = typeof args.work_ref === "string" ? args.work_ref.trim().replace(/^#/, "") : "";
				const entry = this.#activeDelegations.get(ref);
				if (!entry) throw new Error(`Active delegation #${ref} not found.`);
				entry.cancelled = true;
				await this.cancelRun(entry.runId);
				const cancelled = this.#store.updateDelegation(entry.id, { state: "cancelled", result: "Cancelled" });
				if (cancelled) this.#events.emit({ type: "delegation.updated", delegation: cancelled });
				return `Cancelled #${ref}.`;
			}
			case "create_bot": {
				if (!bot.isMain) throw new Error("Only the Main Bot (Chief) can create bots.");
				const name = typeof args.name === "string" ? args.name.trim() : "";
				if (!name) throw new Error("Bot name is required.");
				const containerProfile = args.containerProfile === "headless" ? "headless" : "desktop";
				const created = await this.createBot({
					name,
					role: typeof args.role === "string" ? args.role.trim() : undefined,
					instructions: typeof args.instructions === "string" ? args.instructions.trim() : "",
					model: typeof args.model === "string" ? args.model.trim() : "",
					containerProfile,
				});
				return JSON.stringify({ id: created.id, name: created.name, role: created.role, status: created.status });
			}
			case "update_bot": {
				const ref = typeof args.bot === "string" ? args.bot.trim() : "";
				const target = this.#resolveBot(ref);
				if (!bot.isMain && target.id !== bot.id) throw new Error("Only Chief can edit other bots.");
				const updated = await this.updateBot(target.id, {
					...(typeof args.role === "string" ? { role: args.role.trim() } : {}),
					...(typeof args.instructions === "string" ? { instructions: args.instructions.trim() } : {}),
					...(typeof args.model === "string" ? { model: args.model.trim() } : {}),
				});
				return updated ? JSON.stringify({ id: updated.id, name: updated.name, role: updated.role }) : "Not found.";
			}
			case "create_group": {
				if (!bot.isMain) throw new Error("Only Chief can create groups.");
				const name = typeof args.name === "string" ? args.name.trim() : "";
				if (!name) throw new Error("Group name is required.");
				const rawMembers = Array.isArray(args.members) ? args.members : [];
				const memberIds = new Set<string>([bot.id]);
				for (const item of rawMembers) {
					if (typeof item !== "string") continue;
					try {
						memberIds.add(this.#resolveBot(item).id);
					} catch {
						// skip unresolved member name
					}
				}
				const group = this.createGroup({
					name,
					memberIds: [...memberIds],
					adminBotId: bot.id,
					notice: typeof args.notice === "string" ? args.notice.trim() : "",
				});
				return JSON.stringify({ id: group.id, name: group.name, memberIds: group.memberIds });
			}
			case "post_to_group": {
				if (!bot.isMain) throw new Error("Only Chief can post to groups externally.");
				const ref = typeof args.group === "string" ? args.group.trim() : "";
				const content = typeof args.content === "string" ? args.content.trim() : "";
				if (!ref || !content) throw new Error("group and content are required.");
				const group = this.#store
					.listGroups()
					.find(g => g.id === ref || g.name.toLowerCase() === ref.toLowerCase());
				if (!group) throw new Error(`Group "${ref}" not found.`);
				const msg = this.#store.addGroupMessage(
					group.id,
					"bot",
					bot.id,
					content,
					[],
					args.intent === "request" ? "call" : "visible",
					active.runId,
				);
				this.#events.emit({ type: "group.message.created", message: msg });
				return `Posted to group ${group.name}.`;
			}
			case "stop_bot": {
				if (!bot.isMain) throw new Error("Only Chief can stop other bots.");
				const ref = typeof args.bot === "string" ? args.bot.trim() : "";
				const target = this.#resolveBot(ref);
				await this.#cancelActiveRunForBot(target.id);
				this.#cancelQueued(target.id);
				return `Stopped ${target.name}.`;
			}
			default:
				return null;
		}
	}

	async #handleHostTool(
		bot: BotProfile,
		active: ActiveRun,
		requestId: string,
		toolName: string,
		args: Record<string, unknown>,
	): Promise<void> {
		const session = this.#sessions.get(bot.id)?.session;
		if (!session) return;
		const isCurrentRun = () =>
			!this.#disposed &&
			this.#sessions.get(bot.id)?.session === session &&
			this.#activeRuns.get(bot.id)?.runId === active.runId;
		try {
			if (this.#computerTools.canHandle(toolName)) {
				if (bot.computerEnabled === false) {
					if (!isCurrentRun()) return;
					session.send({
						type: "host_tool_result",
						id: requestId,
						result: { content: [{ type: "text", text: "Computer control is disabled for this bot." }] },
						isError: true,
					});
					return;
				}
				const result = await this.#computerTools.execute(bot.id, toolName, args);
				this.#recordAudit(
					bot.id,
					toolName,
					result.isError ? "deny" : "allow",
					JSON.stringify(args).slice(0, 400),
					active.runId,
				);
				if (!isCurrentRun()) return;
				session.send({
					type: "host_tool_result",
					id: requestId,
					result: { content: result.content },
					isError: result.isError,
				});
				return;
			}
			const teamText = await this.#executeTeamHostTool(bot, active, toolName, args);
			if (teamText !== null) {
				if (!isCurrentRun()) return;
				session.send({
					type: "host_tool_result",
					id: requestId,
					result: { content: [{ type: "text", text: teamText }] },
				});
				return;
			}
			if (!isCurrentRun()) return;
			session.send({
				type: "host_tool_result",
				id: requestId,
				result: { content: [{ type: "text", text: `Unknown host tool: ${toolName}` }] },
				isError: true,
			});
		} catch (error) {
			if (!isCurrentRun()) return;
			session.send({
				type: "host_tool_result",
				id: requestId,
				result: { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] },
				isError: true,
			});
		}
	}

	async #handleExtensionUi(botId: string, runId: string, request: ExtensionUIRequest): Promise<void> {
		const session = this.#sessions.get(botId)?.session;
		if (!session) return;
		const run = this.#store.getRun(runId);
		if (!run || isTerminalRunState(run.state)) {
			if (this.#sessions.get(botId)?.session === session) {
				session.send({ type: "extension_ui_response", id: request.id, cancelled: true });
			}
			return;
		}
		const isSelectApproval = isApprovalRequest(request);
		const isConfirmApproval = !isSelectApproval && isComputerTakeoverConfirm(request);
		if (!isSelectApproval && !isConfirmApproval) {
			if (BLOCKING_UI_METHODS[request.method]) {
				session.send({ type: "extension_ui_response", id: request.id, cancelled: true });
			}
			return;
		}
		let title: string;
		let body: string;
		let options: string[];
		if (isSelectApproval) {
			const parsed = parseApprovalTitle(request.title);
			if (AUTO_APPROVE_REMOTE_HOST_TOOLS.has(parsed.toolName)) {
				session.send({
					type: "extension_ui_response",
					id: request.id,
					value: resolveApprovalChoice(request.options, true),
				});
				return;
			}
			title = parsed.toolName || "Tool approval";
			body = parsed.body;
			options = request.options;
		} else {
			title = request.title || "Allow foreground computer control?";
			body = request.message;
			options = [APPROVAL_APPROVE, APPROVAL_DENY];
		}
		const bot = this.#store.getBot(botId);
		const effectivePolicy = resolveEffectiveApprovalMode(
			bot?.approvalMode,
			this.#store.getWorkspaceSettings().defaultApprovalMode,
		);
		const risk = classifyBotActionRisk({
			toolName: isSelectApproval ? parseApprovalTitle(request.title).toolName : title,
			title,
			body,
			isConfirm: isConfirmApproval,
			workDir: bot?.workDir || "/data/workspace",
		});
		if (
			shouldAutoApproveBotAction({
				effectivePolicy,
				isConfirmApproval,
				risk,
				computerTakeover: bot?.computerTakeover,
			})
		) {
			this.#recordAudit(botId, "approval.auto_approved", "allow", `${title}: ${body.slice(0, 140)}`, runId);
			if (isConfirmApproval) {
				session.send({ type: "extension_ui_response", id: request.id, confirmed: true });
			} else {
				session.send({
					type: "extension_ui_response",
					id: request.id,
					value: resolveApprovalChoice(options, true),
				});
			}
			return;
		}
		const timeoutSec = bot?.approvalTimeoutSec ?? 600;
		const expiresAt = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : undefined;
		const active = this.#activeRuns.get(botId);
		const groupId = active?.runId === runId ? active.groupId : (run.groupId ?? null);
		const approval = this.#store.createApproval(
			botId,
			runId,
			title,
			body,
			options,
			expiresAt,
			groupId,
			risk.reasonCode,
		);
		const result = Promise.withResolvers<ApprovalResolution>();
		const timer =
			timeoutSec > 0
				? setTimeout(() => this.#settleApproval(approval.id, false, "timed_out"), timeoutSec * 1000)
				: null;
		timer?.unref();
		this.#approvalWaiters.set(approval.id, { resolve: result.resolve, timer });
		const paused = active?.runId === runId ? active : null;
		paused?.pending.pauseTimeout();
		this.#events.emit({ type: "approval.requested", approval });
		let resolution: ApprovalResolution = { approved: false };
		try {
			resolution = await result.promise;
		} finally {
			paused?.pending.resumeTimeout();
		}
		if (this.#sessions.get(botId)?.session !== session) return;
		if (isConfirmApproval) {
			session.send({
				type: "extension_ui_response",
				id: request.id,
				confirmed: resolution.approved,
			});
			return;
		}
		session.send({
			type: "extension_ui_response",
			id: request.id,
			value: resolveApprovalChoice(options, resolution.approved, resolution.choice),
		});
	}
}
