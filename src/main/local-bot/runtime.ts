import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import {
	APPROVAL_APPROVE,
	APPROVAL_DENY,
	isApprovalRequest,
	isComputerTakeoverConfirm,
	parseApprovalTitle,
	resolveApprovalChoice,
} from "../../shared/approval-prompt";
import { parseGroupMentions } from "../../shared/bot-mentions";
import type {
	BotActMode,
	BotApproval,
	BotApprovalMode,
	BotApprovalState,
	BotAttachment,
	BotAuditEntry,
	BotBootstrapSnapshot,
	BotComputer,
	BotComputerTakeover,
	BotConnectorActionInput,
	BotConnectorActionResult,
	BotConnectorItem,
	BotConnectorSnapshot,
	BotEvent,
	BotFileEntry,
	BotGroup,
	BotGroupMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotViewCard,
	BotWorkspaceSettings,
	CreateBotInput,
	CreateGroupInput,
	CreateRoutineInput,
	UpdateBotInput,
	UpdateGroupInput,
} from "../../shared/bot-protocol";
import {
	BOT_RUN_MAX_RETRIES,
	BOT_RUN_RETRY_BASE_MS,
	BOT_SIDECAR_RETRY_YAML,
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
	sidecarApprovalModeFor,
} from "../../shared/bot-risk";
import { prepareRoutineProposal } from "../../shared/bot-routine-proposals";
import type { ConversationSearchResponse, SessionInfo } from "../../shared/ipc-types";
import {
	type AgentSessionEvent,
	BLOCKING_UI_METHODS,
	type ExtensionUIRequest,
	type HostToolCallRequest,
	type ImageContent,
	type RpcCommand,
	type RpcResponse,
	type SidecarStatus,
	type SidecarStatusPayload,
} from "../../shared/rpc-types";
import { nextFireAfter, validateRoutineSchedule } from "../../shared/schedule";
import { BotMemoryStore } from "./memory";
import { OmpEcosystemBridge } from "./omp-bridge";
import { botHostToolDefinitions, buildBotIdentityPrompt, wrapRoutinePrompt } from "./prompts";
import type { LocalBotStore } from "./store";

const execFileAsync = promisify(execFile);

const READY_TIMEOUT_MS = 90_000;
const SCHEDULER_TICK_MS = 30_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_DELEGATION_DEPTH = 4;
const MAX_DELEGATIONS_PER_ROOT = 8;
const MAX_BG_PROCESSES_PER_BOT = 6;
const MAX_BG_OUTPUT_CHARS = 16_000;
const DEFAULT_IDLE_SIDECAR_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_CONCURRENT_BOOTS = 2;
const DEFAULT_MAX_DAILY_ROUTINE_RUNS = 24;
const ROUTINE_BACKOFF_BASE_MS = 15 * 60_000;
const ROUTINE_BACKOFF_MAX_MS = 4 * 60 * 60_000;
const MIN_CHECK_BACK_MINUTES = 1;
const MAX_CHECK_BACK_MINUTES = 129_600;
const READONLY_HOST_TOOLS = new Set([
	"list_bots",
	"bot_recall",
	"workspace_exec_status",
	"omp_models",
	"omp_usage",
	"omp_sessions",
]);
const AUTO_APPROVE_HOST_TOOLS = new Set([
	"bot_routine",
	"list_bots",
	"delegate_work",
	"dispatch_work",
	"wait_work",
	"ask_back",
	"answer_work",
	"cancel_work",
	"note_bot",
	"bot_remember",
	"bot_recall",
	"show_view",
	"check_back",
	"workspace_exec_status",
	"omp_plugins",
	"omp_models",
	"omp_usage",
	"omp_memory",
	"omp_sessions",
	"create_bot",
	"update_bot",
	"create_group",
	"post_to_group",
	"stop_bot",
]);
const BG_EXITED_TTL_MS = 5 * 60_000;

interface LocalBgProcess {
	id: string;
	botId: string;
	command: string;
	child: ChildProcess;
	running: boolean;
	exitCode: number | null;
	output: string;
	startedAt: number;
	endedAt: number | null;
}

interface ActiveDelegationEntry {
	id: string;
	workRef: string;
	fromBotId: string;
	fromRunId: string;
	toBotId: string;
	toBotName: string;
	runId: string;
	mode: "sync" | "async";
	promise: Promise<string>;
	cancelled: boolean;
	askBackListeners: Set<(question: string) => void>;
	askBackWaiter?: {
		question: string;
		resolve: (answer: string) => void;
		reject: (error: Error) => void;
		timer: NodeJS.Timeout;
	};
}

function killBgProcess(child: ChildProcess): void {
	try {
		if (process.platform !== "win32" && child.pid) {
			process.kill(-child.pid, "SIGTERM");
		} else {
			child.kill("SIGTERM");
		}
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {
			// process already exited
		}
	}
}

function isPassReply(text: string): boolean {
	return /^\[pass\]$/i.test(text.trim());
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PERSISTED_PREVIEW_CHARS = 450_000;

function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sanitizeAttachmentFileName(name: string): string {
	const base = path.basename(name.trim() || "attachment").replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "_");
	return base.slice(0, 120) || "attachment";
}

function extractBriefMission(instructions: string): string {
	const lines = instructions
		.split(/\r?\n/)
		.map(line =>
			line
				.replace(/^#+\s*/, "")
				.replace(/^[-*•]\s*/, "")
				.trim(),
		)
		.filter(
			line =>
				line.length > 0 &&
				!/^(?:核心定位|工作方式|沟通风格|输出规范|mission|operating|communication|output)/i.test(line),
		);
	const first = lines[0] ?? "";
	if (first.length <= 96) return first;
	return `${first.slice(0, 95)}…`;
}

function buildSubBotCheckInMessage(bot: BotProfile, creatorName?: string): string {
	const zh = CJK_CHAR_RE.test(`${bot.name} ${bot.role ?? ""} ${bot.instructions}`);
	const brief = extractBriefMission(bot.instructions);
	if (zh) {
		const rolePart = bot.role ? `（${bot.role}）` : "";
		const fromPart = creatorName ? `已收到 ${creatorName} 安排的职责定位` : "已就绪";
		return brief
			? `已就位，我是 **${bot.name}**${rolePart}。${fromPart}：\n\n> ${brief}\n\n随时可以直接给我发消息、图片、视频或文件，也可以等待主控派发任务。`
			: `已就位，我是 **${bot.name}**${rolePart}。随时可以开始工作，直接告诉我你的目标或发来相关文件。`;
	}
	const rolePart = bot.role ? ` (${bot.role})` : "";
	const fromPart = creatorName ? `I've received my brief from ${creatorName}` : "I'm ready to help";
	return brief
		? `Ready to go — I'm **${bot.name}**${rolePart}. ${fromPart}:\n\n> ${brief}\n\nSend me a task, image, video, or file anytime, or let Chief dispatch work to me.`
		: `Ready to go — I'm **${bot.name}**${rolePart}. Tell me what you'd like to tackle first.`;
}

export interface LocalBotSidecar {
	readonly status: SidecarStatus;
	readonly rpcClient: {
		command(cmd: RpcCommand, timeoutMs?: number): Promise<RpcResponse>;
		fire(cmd: RpcCommand): string;
	} | null;
	start(): void;
	dispose(): void;
	sendSideChannel(frame: object): void;
	on(event: "status", listener: (payload: SidecarStatusPayload) => void): unknown;
	on(event: "events", listener: (events: AgentSessionEvent[]) => void): unknown;
	on(event: "extensionUi", listener: (request: ExtensionUIRequest) => void): unknown;
	on(event: "hostToolCall", listener: (request: HostToolCallRequest) => void): unknown;
	on(event: "frame", listener: (frame: Record<string, unknown>) => void): unknown;
	on(event: "sessionSettled", listener: () => void): unknown;
	// biome-ignore lint/suspicious/noExplicitAny: matches EventEmitter.off
	off(event: string | symbol, listener: (...args: any[]) => void): unknown;
}

export interface LocalBotSidecarSpec {
	cwd: string;
	fresh: boolean;
	flags: string[];
}

export interface LocalBotOmpEcosystem {
	runGuiRpc?: (command: RpcCommand, timeoutMs?: number) => Promise<RpcResponse | null>;
	reloadGuiSidecars?: () => Promise<void>;
	fetchStats?: (endpoint: string, params?: Record<string, string>) => Promise<unknown>;
	listSessions?: (scope?: "local" | "global") => Promise<SessionInfo[]>;
	searchConversations?: (query: string, cwd?: string | null) => Promise<ConversationSearchResponse>;
	searchSessionContent?: (query: string, paths: string[]) => Promise<string[]>;
	sessionsDir?: string;
	openExternalUrl?: (url: string) => void | Promise<void>;
}

export interface LocalBotRuntimeDeps {
	store: LocalBotStore;
	workRoot: string;
	sessionRoot: string;
	memoryRoot: string;
	createSidecar: (spec: LocalBotSidecarSpec) => LocalBotSidecar;
	emit: (event: BotEvent) => void;
	ompEcosystem?: LocalBotOmpEcosystem;
	runTimeoutMs?: number;
	idleSidecarTimeoutMs?: number;
	maxConcurrentBoots?: number;
	maxDailyRoutineRuns?: number;
	maxRunRetries?: number;
	retryBaseDelayMs?: number;
}

interface QueuedRun {
	run: BotRun;
	prompt: string;
	images?: ImageContent[];
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	workRef?: string | null;
	depth: number;
	rootKey: string;
	ancestors: readonly string[];
	scheduledFor?: number | null;
	resolve?: (result: string) => void;
	reject?: (error: Error) => void;
}

interface ActiveExecution {
	runId: string;
	groupId: string | null;
	depth: number;
	rootKey: string;
	abort: () => void;
}

interface ApprovalResolution {
	approved: boolean;
	choice?: string;
}

interface ApprovalWaiter {
	resolve: (resolution: ApprovalResolution) => void;
	timer: NodeJS.Timeout | null;
}

const VALID_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const VALID_TAKEOVER_POLICIES = new Set<BotComputerTakeover>(["fallback", "foreground", "always", "refuse"]);

function buildBotConfigOverlayYaml(bot: BotProfile): string {
	const actEnabled: BotActMode = bot.actMode && VALID_ACT_MODES.has(bot.actMode) ? bot.actMode : "auto";
	const computerTakeover: BotComputerTakeover =
		bot.computerTakeover && VALID_TAKEOVER_POLICIES.has(bot.computerTakeover) ? bot.computerTakeover : "fallback";
	return [
		"act:",
		`  enabled: ${actEnabled}`,
		"computer:",
		`  enabled: ${Boolean(bot.computerEnabled)}`,
		`  takeover: ${computerTakeover}`,
		"task:",
		`  crossInstance: ${Boolean(bot.crossInstance)}`,
		BOT_SIDECAR_RETRY_YAML,
		"",
	].join("\n");
}

interface CachedSidecar {
	key: string;
	botId: string;
	sidecar: LocalBotSidecar;
	ready: Promise<void>;
	lastUsedAt: number;
	disposed: boolean;
}

function isTerminalRunState(state: BotRun["state"]): boolean {
	return state === "succeeded" || state === "failed" || state === "cancelled" || state === "skipped_overlap";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

function formatToolPreview(result: unknown): string | null {
	if (result === undefined || result === null) return null;
	if (typeof result === "string") return result.slice(0, 600);
	if (isRecord(result) && Array.isArray(result.content)) {
		const texts = result.content
			.flatMap(item => (isRecord(item) && typeof item.text === "string" ? [item.text] : []))
			.join("\n");
		if (texts) return texts.slice(0, 600);
	}
	try {
		return JSON.stringify(result).slice(0, 600);
	} catch {
		return String(result).slice(0, 600);
	}
}

function resolveConfinedPath(root: string, relPath: string): string {
	const cleaned = relPath.trim() === "" || relPath.trim() === "." ? "" : relPath.trim().replace(/^\/+/, "");
	const resolved = path.resolve(root, cleaned);
	const normalizedRoot = path.resolve(root);
	if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
		throw new Error("Path must remain inside the bot workspace.");
	}
	return resolved;
}

const VALID_TARGET_KEY_RE = /^(?:bot|group):[\w-]+$/;

function parseMentions(text: string, bots: BotProfile[]): { mentions: string[]; everyone: boolean } {
	const parsed = parseGroupMentions(text, bots);
	return { mentions: parsed.memberIds, everyone: parsed.everyone };
}

export class LocalBotRuntime {
	readonly #store: LocalBotStore;
	readonly #workRoot: string;
	readonly #sessionRoot: string;
	readonly #memory: BotMemoryStore;
	readonly #createSidecar: LocalBotRuntimeDeps["createSidecar"];
	readonly #emit: (event: BotEvent) => void;
	readonly #ompEcosystem?: LocalBotOmpEcosystem;
	readonly #runTimeoutMs?: number;
	readonly #idleSidecarTimeoutMs: number;
	readonly #maxConcurrentBoots: number;
	readonly #maxDailyRoutineRuns: number;
	readonly #maxRunRetries: number;
	readonly #retryBaseDelayMs: number;
	readonly #queues = new Map<string, QueuedRun[]>();
	readonly #running = new Set<string>();
	readonly #currentRunIdByBot = new Map<string, string>();
	readonly #active = new Map<string, ActiveExecution>();
	readonly #sidecars = new Map<string, CachedSidecar>();
	readonly #approvalWaiters = new Map<string, ApprovalWaiter>();
	readonly #cancelledRuns = new Set<string>();
	readonly #freshSessionBots = new Set<string>();
	readonly #staleSidecarBots = new Set<string>();
	readonly #resolvingProposals = new Set<string>();
	readonly #rootDelegationCounts = new Map<string, number>();
	readonly #rootActiveRuns = new Map<string, number>();
	readonly #delegatedRuns = new Set<string>();
	readonly #waitingOnBots = new Map<string, Map<string, number>>();
	readonly #pendingBoots = new Map<string, Promise<CachedSidecar>>();
	readonly #bootingSidecars = new Set<LocalBotSidecar>();
	readonly #seededCatalogsState = { done: false };
	readonly #activeGroupTurnsByGroup = new Map<string, Set<string>>();
	readonly #cancelledGroupTurns = new Set<string>();
	readonly #activeDelegations = new Map<string, ActiveDelegationEntry>();
	readonly #delegationByWorkerRunId = new Map<string, ActiveDelegationEntry>();
	readonly #delegationByRequestId = new Map<string, Promise<ActiveDelegationEntry>>();
	readonly #bgProcesses = new Map<string, LocalBgProcess>();
	readonly #bootWaiters: Array<() => void> = [];
	#activeBoots = 0;
	#schedulerTimer: NodeJS.Timeout | null = null;
	#disposed = false;

	constructor(deps: LocalBotRuntimeDeps) {
		this.#store = deps.store;
		this.#workRoot = deps.workRoot;
		this.#sessionRoot = deps.sessionRoot;
		this.#memory = new BotMemoryStore(deps.memoryRoot);
		this.#createSidecar = deps.createSidecar;
		this.#emit = deps.emit;
		this.#ompEcosystem = deps.ompEcosystem;
		this.#runTimeoutMs = deps.runTimeoutMs;
		this.#idleSidecarTimeoutMs = deps.idleSidecarTimeoutMs ?? DEFAULT_IDLE_SIDECAR_TIMEOUT_MS;
		this.#maxConcurrentBoots = Math.max(1, deps.maxConcurrentBoots ?? DEFAULT_MAX_CONCURRENT_BOOTS);
		this.#maxDailyRoutineRuns = Math.max(1, deps.maxDailyRoutineRuns ?? DEFAULT_MAX_DAILY_ROUTINE_RUNS);
		this.#maxRunRetries = Math.max(0, deps.maxRunRetries ?? BOT_RUN_MAX_RETRIES);
		this.#retryBaseDelayMs = Math.max(1, deps.retryBaseDelayMs ?? BOT_RUN_RETRY_BASE_MS);
		mkdirSync(this.#workRoot, { recursive: true });
		mkdirSync(this.#sessionRoot, { recursive: true });
	}

	init(): void {
		this.#store.ensureChiefBot(this.#workRoot);
		this.reconcile();
		this.startScheduler();
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#schedulerTimer) clearInterval(this.#schedulerTimer);
		this.#schedulerTimer = null;
		for (const turns of this.#activeGroupTurnsByGroup.values()) {
			for (const turnId of turns) this.#cancelledGroupTurns.add(turnId);
		}
		this.#activeGroupTurnsByGroup.clear();
		for (const active of [...this.#active.values()]) {
			active.abort();
		}
		this.#active.clear();
		for (const queue of this.#queues.values()) {
			for (const item of queue) {
				this.#cancelledRuns.add(item.run.id);
				item.reject?.(new Error("Runtime disposed."));
			}
		}
		this.#queues.clear();
		while (this.#bootWaiters.length > 0) {
			this.#bootWaiters.shift()?.();
		}
		this.#activeBoots = 0;
		this.#pendingBoots.clear();
		for (const booting of this.#bootingSidecars) {
			booting.dispose();
		}
		this.#bootingSidecars.clear();
		for (const waiter of this.#approvalWaiters.values()) {
			if (waiter.timer) clearTimeout(waiter.timer);
		}
		this.#approvalWaiters.clear();
		for (const entry of this.#activeDelegations.values()) {
			entry.cancelled = true;
			if (entry.askBackWaiter) {
				clearTimeout(entry.askBackWaiter.timer);
				entry.askBackWaiter.reject(new Error("Runtime disposed."));
				entry.askBackWaiter = undefined;
			}
		}
		this.#activeDelegations.clear();
		this.#delegationByWorkerRunId.clear();
		this.#delegationByRequestId.clear();
		this.#waitingOnBots.clear();
		this.#delegatedRuns.clear();
		this.#rootActiveRuns.clear();
		for (const cached of this.#sidecars.values()) {
			cached.disposed = true;
			cached.sidecar.dispose();
		}
		this.#sidecars.clear();
		for (const proc of this.#bgProcesses.values()) {
			killBgProcess(proc.child);
		}
		this.#bgProcesses.clear();
	}

	reconcile(): void {
		const persistedQueue = new Map(this.#store.listQueuedRuns().map(item => [item.runId, item]));
		const botsToDrain = new Set<string>();

		for (const run of this.#store.listActiveRuns()) {
			if (run.state === "running") {
				this.#store.deleteQueuedRun(run.id);
				const failed = this.#store.updateRun(run.id, {
					state: "failed",
					endedAt: Date.now(),
					error: "App restarted before the run completed.",
				});
				if (failed) {
					this.#denyPendingApprovals(failed.id);
					this.#emit({ type: "run.updated", run: failed });
				}
				continue;
			}
			if (run.state === "queued") {
				const persisted = persistedQueue.get(run.id);
				const bot = this.#store.getBot(run.botId);
				const resumable =
					Boolean(persisted) &&
					Boolean(bot) &&
					persisted!.source !== "handoff" &&
					!persisted!.groupId &&
					!this.#store.getComputer(bot!.id, this.#botWorkDir(bot!)).takeover;
				if (resumable && persisted) {
					const queue = this.#queues.get(run.botId) ?? [];
					const item: QueuedRun = {
						run,
						prompt: persisted.prompt,
						source: persisted.source,
						routineName: persisted.routineName,
						groupId: persisted.groupId,
						depth: persisted.depth,
						rootKey: persisted.rootKey,
						ancestors: [run.botId],
						scheduledFor: persisted.scheduledFor,
					};
					if (run.trigger === "message") {
						const firstRoutine = queue.findIndex(queued => queued.run.trigger === "routine");
						if (firstRoutine >= 0) queue.splice(firstRoutine, 0, item);
						else queue.push(item);
					} else {
						queue.push(item);
					}
					this.#queues.set(run.botId, queue);
					this.#incrementRootRuns(persisted.rootKey);
					botsToDrain.add(run.botId);
					persistedQueue.delete(run.id);
				} else {
					this.#store.deleteQueuedRun(run.id);
					const failed = this.#store.updateRun(run.id, {
						state: "failed",
						endedAt: Date.now(),
						error: "App restarted before the queued run could be resumed.",
					});
					if (failed) {
						this.#denyPendingApprovals(failed.id);
						this.#emit({ type: "run.updated", run: failed });
					}
				}
			}
		}
		for (const orphanRunId of persistedQueue.keys()) {
			this.#store.deleteQueuedRun(orphanRunId);
		}
		this.#store.failStaleToolStepsAndDelegations();
		for (const approval of this.#store.listPendingApprovals()) {
			this.#settleApproval(approval.id, false);
		}
		for (const botId of botsToDrain) {
			if (!this.#running.has(botId)) void this.#drain(botId);
		}
	}

	startScheduler(): void {
		if (this.#schedulerTimer) return;
		this.#schedulerTimer = setInterval(() => this.tickScheduler(), SCHEDULER_TICK_MS);
		this.#schedulerTimer.unref?.();
	}

	sweepIdleSidecars(now = Date.now()): number {
		let reclaimed = 0;
		for (const [key, cached] of this.#sidecars) {
			if (this.#running.has(cached.botId)) continue;
			if (now - cached.lastUsedAt < this.#idleSidecarTimeoutMs) continue;
			cached.disposed = true;
			cached.sidecar.dispose();
			this.#sidecars.delete(key);
			reclaimed += 1;
		}
		return reclaimed;
	}

	tickScheduler(now = Date.now()): void {
		if (this.#disposed) return;
		this.sweepIdleSidecars(now);
		for (const [id, proc] of this.#bgProcesses) {
			if (!proc.running && proc.endedAt !== null && now - proc.endedAt >= BG_EXITED_TTL_MS) {
				this.#bgProcesses.delete(id);
			}
		}

		for (const checkBack of this.#store.dueCheckBacks(now)) {
			const bot = this.#store.getBot(checkBack.botId);
			if (!bot) {
				this.#store.markCheckBackFired(checkBack.id, now);
				continue;
			}
			// Defer firing while user holds takeover control rather than losing the reminder.
			if (this.#store.getComputer(bot.id, this.#botWorkDir(bot)).takeover) continue;
			const dailyRuns = this.#store.countBotRoutineRunsSince(bot.id, now - 24 * 60 * 60_000);
			if (dailyRuns >= this.#maxDailyRoutineRuns) {
				this.#store.markCheckBackFired(checkBack.id, now);
				this.#recordAudit(
					bot.id,
					"routine.guardrail_cap",
					"deny",
					`Daily unattended cap (${this.#maxDailyRoutineRuns}) reached for check-back`,
				);
				continue;
			}
			const prompt = `[Check-back Reminder]\n${checkBack.note}`;
			this.#store.markCheckBackFired(checkBack.id, now);
			this.#store.recordRoutineOutcome(`checkback:${checkBack.id}`, bot.id, now, "succeeded", null);
			void this.#enqueue(checkBack.botId, prompt, "routine", null, "queue", {
				source: "routine",
				routineName: "Check-back",
				groupId: null,
				depth: 0,
				rootKey: randomUUID(),
			}).catch(error => {
				this.#emit({ type: "log", botId: checkBack.botId, level: "error", message: String(error) });
			});
		}

		for (const routine of this.#store.dueRoutines(now)) {
			const scheduledFor = routine.nextRunAt ?? now;
			const nextRunAt = routine.schedule.kind === "once" ? null : nextFireAfter(routine.schedule, now);
			if (routine.schedule.kind === "once") {
				this.#store.updateRoutine(routine.id, { enabled: false, nextRunAt: null });
			} else {
				this.#store.updateRoutine(routine.id, { nextRunAt });
			}
			const updated = this.#store.getRoutine(routine.id);
			if (updated) this.#emit({ type: "routine.updated", routine: updated });

			if (!this.#store.tryClaimRoutineOccurrence(routine.id, routine.botId, scheduledFor, now)) {
				continue;
			}

			const dailyRuns = this.#store.countBotRoutineRunsSince(routine.botId, now - 24 * 60 * 60_000);
			if (dailyRuns > this.#maxDailyRoutineRuns) {
				this.#store.recordRoutineOutcome(routine.id, routine.botId, scheduledFor, "capped", null, now);
				this.#recordAudit(
					routine.botId,
					"routine.guardrail_cap",
					"deny",
					`Daily unattended routine cap (${this.#maxDailyRoutineRuns}) reached for ${routine.name}`,
				);
				continue;
			}

			void this.runRoutine(routine, scheduledFor).catch(error => {
				this.#store.recordRoutineOutcome(routine.id, routine.botId, scheduledFor, "skipped", null, now);
				this.#emit({ type: "log", botId: routine.botId, level: "error", message: String(error) });
			});
		}
	}

	getBootstrap(): BotBootstrapSnapshot {
		const bots = this.#store.listBots();
		const computers: Record<string, BotComputer> = {};
		for (const bot of bots) {
			computers[bot.id] = this.#store.getComputer(bot.id, this.#botWorkDir(bot));
		}
		return {
			bots,
			routines: this.#store.listRoutines(),
			routineProposals: this.#store.listRoutineProposals(),
			runs: this.#store.listRuns(),
			approvals: this.#store.listApprovals(),
			audit: this.#store.listAudit(),
			groups: this.#store.listGroups(),
			groupMessages: this.#store.listGroupMessages(),
			toolSteps: this.#store.listToolSteps(),
			delegations: this.#store.listDelegations(),
			computers,
			targetSummaries: this.#store.listTargetSummaries(),
			workspaceSettings: this.#store.getWorkspaceSettings(),
		};
	}

	markRead(targetKey: string, readAt?: number): void {
		if (typeof targetKey !== "string") return;
		const trimmed = targetKey.trim();
		if (!VALID_TARGET_KEY_RE.test(trimmed)) return;
		const now = Date.now();
		const ts = typeof readAt === "number" && Number.isFinite(readAt) ? Math.min(readAt, now) : now;
		this.#store.markTargetRead(trimmed, ts);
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
					if (this.#running.has(bot.id)) {
						this.#staleSidecarBots.add(bot.id);
					} else {
						this.#disposeBotSidecars(bot.id);
					}
				}
			}
		}
		this.#emit({ type: "workspace.settings.updated", settings: next });
		return next;
	}

	listMessages(botId: string) {
		return this.#store.listMessages(botId);
	}

	async searchConnectors(
		query?: string,
		options?: { refresh?: boolean; botId?: string; limit?: number },
	): Promise<BotConnectorSnapshot> {
		const bridge = this.#createOmpBridge(undefined, options?.botId);
		return await bridge.searchConnectors(query ?? "", {
			refresh: options?.refresh,
			limit: options?.limit,
		});
	}

	async runConnectorAction(input: BotConnectorActionInput): Promise<BotConnectorActionResult> {
		const bridge = this.#createOmpBridge();
		return await bridge.runConnectorAction(input);
	}

	#createOmpBridge(preferredSidecar?: LocalBotSidecar, preferredBotId?: string): OmpEcosystemBridge {
		return new OmpEcosystemBridge({
			runRpc: (command, timeoutMs) => this.#runOmpRpc(command, timeoutMs, preferredSidecar, preferredBotId),
			reloadAllSidecars: () => this.#reloadAllPlugins(),
			fetchStats: this.#ompEcosystem?.fetchStats,
			listSessions: this.#ompEcosystem?.listSessions,
			searchConversations: this.#ompEcosystem?.searchConversations,
			searchSessionContent: this.#ompEcosystem?.searchSessionContent,
			sessionsDir: this.#ompEcosystem?.sessionsDir,
			seededCatalogsState: this.#seededCatalogsState,
		});
	}

	async #runOmpRpc(
		command: RpcCommand,
		timeoutMs?: number,
		preferredSidecar?: LocalBotSidecar,
		preferredBotId?: string,
	): Promise<RpcResponse> {
		if (preferredSidecar?.status === "ready" && preferredSidecar.rpcClient) {
			return await preferredSidecar.rpcClient.command(command, timeoutMs);
		}
		if (this.#ompEcosystem?.runGuiRpc) {
			const guiRes = await this.#ompEcosystem.runGuiRpc(command, timeoutMs).catch(() => null);
			if (guiRes) return guiRes;
		}
		if (preferredBotId) {
			for (const entry of this.#sidecars.values()) {
				if (
					entry.botId === preferredBotId &&
					!entry.disposed &&
					entry.sidecar.status === "ready" &&
					entry.sidecar.rpcClient
				) {
					return await entry.sidecar.rpcClient.command(command, timeoutMs);
				}
			}
		}
		for (const entry of this.#sidecars.values()) {
			if (!entry.disposed && entry.sidecar.status === "ready" && entry.sidecar.rpcClient) {
				return await entry.sidecar.rpcClient.command(command, timeoutMs);
			}
		}
		const targetBot =
			(preferredBotId ? this.#store.getBot(preferredBotId) : null) ??
			this.#store.listBots().find(b => b.isMain) ??
			this.#store.listBots()[0];
		if (!targetBot) {
			throw new Error("No OMP sidecar or bot is available to run this command.");
		}
		const cached = await this.#getSidecar(targetBot, null, false);
		if (!cached.sidecar.rpcClient) {
			throw new Error("Bot RPC client is unavailable.");
		}
		return await cached.sidecar.rpcClient.command(command, timeoutMs);
	}

	async #reloadAllPlugins(): Promise<void> {
		const reloads: Array<Promise<unknown>> = [];
		for (const entry of this.#sidecars.values()) {
			if (entry.disposed) continue;
			if (entry.sidecar.status === "ready" && entry.sidecar.rpcClient) {
				reloads.push(entry.sidecar.rpcClient.command({ type: "reload_plugins" }, 20_000).catch(() => null));
			}
		}
		if (this.#ompEcosystem?.reloadGuiSidecars) {
			reloads.push(this.#ompEcosystem.reloadGuiSidecars().catch(() => null));
		}
		await Promise.all(reloads);
	}

	#handleOpenUrlUi(request: ExtensionUIRequest): boolean {
		if (request.method !== "open_url") return false;
		const targetUrl = (request.launchUrl || request.url || "").trim();
		if (/^https?:\/\//i.test(targetUrl) && this.#ompEcosystem?.openExternalUrl) {
			void Promise.resolve(this.#ompEcosystem.openExternalUrl(targetUrl)).catch(() => {});
		}
		return true;
	}

	listGroupMessages(groupId: string) {
		return this.#store.listGroupMessages(groupId);
	}

	createBot(input: CreateBotInput): BotProfile {
		if (input.engine && input.engine !== "omp") throw new Error("Only the omp engine is available.");
		const bot = this.#store.createBot(input);
		const workDir = this.#botWorkDir(bot);
		mkdirSync(workDir, { recursive: true });
		if (!bot.workDir) this.#store.updateBot(bot.id, { workDir });
		const saved = this.#store.getBot(bot.id) ?? bot;
		const computer = this.#store.getComputer(saved.id, workDir);
		this.#store.setComputer(computer);
		this.#store.addAudit(saved.id, "bot.create", "info", saved.name);
		this.#emit({ type: "bot.created", bot: saved });
		this.#emit({ type: "computer.updated", computer });
		return saved;
	}

	updateBot(botId: string, patch: UpdateBotInput): BotProfile {
		const previous = this.#store.getBot(botId);
		if (!previous) throw new Error("Bot not found.");
		const updated = this.#store.updateBot(botId, patch);
		if (!updated) throw new Error("Bot not found.");
		const affectsRuntime =
			updated.model !== previous.model ||
			updated.instructions !== previous.instructions ||
			updated.approvalMode !== previous.approvalMode ||
			updated.workDir !== previous.workDir ||
			updated.actMode !== previous.actMode ||
			updated.computerEnabled !== previous.computerEnabled ||
			updated.computerTakeover !== previous.computerTakeover ||
			updated.crossInstance !== previous.crossInstance ||
			updated.approvalTimeoutSec !== previous.approvalTimeoutSec;
		if (affectsRuntime) {
			if (this.#running.has(botId)) {
				this.#staleSidecarBots.add(botId);
			} else {
				this.#disposeBotSidecars(botId);
			}
		}
		if (updated.workDir !== previous.workDir) {
			const computer = this.#store.getComputer(botId, this.#botWorkDir(updated));
			this.#store.setComputer(computer);
			this.#emit({ type: "computer.updated", computer });
		}
		this.#emit({ type: "bot.updated", bot: updated });
		this.#recordAudit(botId, "bot.update", "info", updated.name);
		return updated;
	}

	async deleteBot(botId: string): Promise<void> {
		const bot = this.#store.getBot(botId);
		if (!bot) return;
		if (bot.isMain && this.#store.listBots().filter(item => item.isMain).length <= 1) {
			throw new Error("The primary Chief bot cannot be deleted.");
		}
		const affectedGroups = this.#store.listGroups().filter(g => g.memberIds.includes(botId));
		await this.#cancelDelegationsForBot(botId);
		await this.#cancelActiveRunForBot(botId);
		this.#cancelQueued(botId);
		this.#disposeBotSidecars(botId);
		for (const [id, proc] of this.#bgProcesses) {
			if (proc.botId !== botId) continue;
			killBgProcess(proc.child);
			this.#bgProcesses.delete(id);
		}
		this.#recordAudit(botId, "bot.delete", "info", bot.name);
		this.#store.deleteBot(botId);
		this.#emit({ type: "bot.deleted", botId });
		for (const group of affectedGroups) {
			const updated = this.#store.getGroup(group.id);
			if (updated) this.#emit({ type: "group.updated", group: updated });
		}
	}

	async resetSession(botId: string): Promise<void> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		await this.#cancelDelegationsForBot(botId);
		await this.#cancelActiveRunForBot(botId);
		this.#cancelQueued(botId);
		this.#disposeBotSidecars(botId);
		this.#store.clearMessages(botId);
		this.#store.clearDelegationsForBot(botId);
		this.#store.clearDmRunsForBot(botId);
		this.#freshSessionBots.add(botId);
		this.#recordAudit(botId, "bot.reset_session", "info", null);
		this.#emit({ type: "bot.updated", bot });
	}

	async #stageAttachments(
		bot: BotProfile,
		attachments?: BotAttachment[],
		extraWorkDirs?: readonly string[],
	): Promise<{ persisted: BotAttachment[]; images: ImageContent[]; promptSuffix: string }> {
		if (!attachments || attachments.length === 0) {
			return { persisted: [], images: [], promptSuffix: "" };
		}
		const primaryWorkDir = extraWorkDirs?.[0] ?? this.#botWorkDir(bot);
		const mirrorWorkDirs = [...new Set((extraWorkDirs ?? []).slice(1).filter(dir => dir !== primaryWorkDir))];
		const attachDir = path.join(primaryWorkDir, "attachments");
		await fs.mkdir(attachDir, { recursive: true });
		for (const dir of mirrorWorkDirs) {
			await fs.mkdir(path.join(dir, "attachments"), { recursive: true });
		}
		const persisted: BotAttachment[] = [];
		const images: ImageContent[] = [];
		const lines: string[] = [];

		for (const att of attachments) {
			const safeName = sanitizeAttachmentFileName(att.name);
			const fileName = `${Date.now()}-${randomUUID().slice(0, 6)}-${safeName}`;
			const destPath = path.join(attachDir, fileName);
			let stagedPath = att.path;
			let rawBytes: Buffer | null = null;
			try {
				if (att.data) {
					rawBytes = Buffer.from(att.data, "base64");
					await fs.writeFile(destPath, rawBytes);
					stagedPath = destPath;
					for (const dir of mirrorWorkDirs) {
						await fs.writeFile(path.join(dir, "attachments", fileName), rawBytes).catch(() => undefined);
					}
				} else if (att.path) {
					await fs.copyFile(att.path, destPath);
					stagedPath = destPath;
					for (const dir of mirrorWorkDirs) {
						await fs.copyFile(att.path, path.join(dir, "attachments", fileName)).catch(() => undefined);
					}
					if (att.kind === "image") {
						const stat = await fs.stat(destPath).catch(() => null);
						if (stat && stat.size <= MAX_INLINE_IMAGE_BYTES) {
							rawBytes = await fs.readFile(destPath);
						}
					}
				}
			} catch {
				// Keep original metadata even if staging copy fails (e.g. virtual test path)
			}

			if (att.kind === "image") {
				const base64 =
					att.data ??
					(rawBytes && rawBytes.byteLength <= MAX_INLINE_IMAGE_BYTES ? rawBytes.toString("base64") : undefined);
				if (base64) {
					images.push({
						type: "image",
						data: base64,
						mimeType: att.mimeType || "image/png",
					});
				}
			}

			const previewUrl =
				att.previewUrl &&
				!att.previewUrl.startsWith("blob:") &&
				att.previewUrl.length <= MAX_PERSISTED_PREVIEW_CHARS
					? att.previewUrl
					: undefined;
			persisted.push({
				id: att.id || randomUUID(),
				kind: att.kind,
				name: att.name,
				mimeType: att.mimeType || "application/octet-stream",
				size: att.size,
				...(stagedPath ? { path: stagedPath } : {}),
				...(previewUrl ? { previewUrl } : {}),
			});

			const relDisplay = stagedPath ? path.relative(primaryWorkDir, stagedPath).split(path.sep).join("/") : att.name;
			const targetDisplay = mirrorWorkDirs.length > 0 && stagedPath ? relDisplay : (stagedPath ?? relDisplay);
			lines.push(
				`- [${att.kind}] ${att.name} (${att.mimeType || "application/octet-stream"}, ${formatByteSize(att.size)}) -> ${targetDisplay}`,
			);
		}

		const promptSuffix =
			lines.length > 0
				? `\n\n[Attached files saved in your workspace]\n${lines.join("\n")}\nInspect inline images directly when supported, or read/process the staged file paths with your tools.`
				: "";
		return { persisted, images, promptSuffix };
	}

	async sendMessage(botId: string, content: string, attachments?: BotAttachment[]): Promise<BotRun> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const trimmed = content.trim();
		const hasAttachments = Boolean(attachments && attachments.length > 0);
		if (!trimmed && !hasAttachments) throw new Error("Message or attachment is required.");
		const staged = await this.#stageAttachments(bot, attachments);
		const modelPrompt = `${trimmed || "(User sent attachment(s) without text.)"}${staged.promptSuffix}`;
		return await this.#enqueue(botId, modelPrompt, "message", null, "queue", {
			source: "chat",
			routineName: null,
			groupId: null,
			depth: 0,
			rootKey: randomUUID(),
			displayContent: trimmed,
			attachments: staged.persisted,
			images: staged.images,
		}).then(({ run }) => run);
	}

	async runRoutine(routine: BotRoutine, scheduledFor: number | null = null): Promise<BotRun> {
		return await this.#enqueue(routine.botId, wrapRoutinePrompt(routine), "routine", routine.id, "skip", {
			source: "routine",
			routineName: routine.name,
			groupId: null,
			depth: 0,
			rootKey: randomUUID(),
			scheduledFor,
		}).then(({ run }) => run);
	}

	async runManualRoutine(routineId: string): Promise<BotRun> {
		const routine = this.#store.getRoutine(routineId);
		if (!routine) throw new Error("Routine not found.");
		return await this.#enqueue(routine.botId, wrapRoutinePrompt(routine), "manual", routine.id, "queue", {
			source: "routine",
			routineName: routine.name,
			groupId: null,
			depth: 0,
			rootKey: randomUUID(),
		}).then(({ run }) => run);
	}

	createRoutine(input: CreateRoutineInput): BotRoutine {
		const enabled = input.enabled !== false;
		const check = validateRoutineSchedule(input.schedule, Date.now(), enabled);
		if (!check.ok) throw new Error(check.error);
		const routine = this.#store.createRoutine({ ...input, schedule: check.schedule }, check.nextRunAt);
		this.#emit({ type: "routine.updated", routine });
		this.#recordAudit(routine.botId, "routine.create", "info", routine.name);
		return routine;
	}

	updateRoutine(
		routineId: string,
		patch: Partial<Pick<BotRoutine, "name" | "prompt" | "schedule" | "enabled">>,
	): BotRoutine {
		const current = this.#store.getRoutine(routineId);
		if (!current) throw new Error("Routine not found.");
		if (!patch || typeof patch !== "object") throw new Error("Invalid routine update.");
		const nextEnabled = typeof patch.enabled === "boolean" ? patch.enabled : current.enabled;
		const scheduleChanged = patch.schedule !== undefined;
		const enabledChanged = typeof patch.enabled === "boolean" && patch.enabled !== current.enabled;
		const rawSchedule = scheduleChanged ? patch.schedule : current.schedule;
		const shouldRecomputeNext = scheduleChanged || enabledChanged || (nextEnabled && current.nextRunAt === null);
		let nextSchedule = current.schedule;
		let nextRunAt = current.nextRunAt;
		if (scheduleChanged || shouldRecomputeNext) {
			const check = validateRoutineSchedule(rawSchedule, Date.now(), nextEnabled);
			if (!check.ok) throw new Error(check.error);
			nextSchedule = check.schedule;
			nextRunAt = check.nextRunAt;
		}
		const updated = this.#store.updateRoutine(routineId, {
			...(typeof patch.name === "string" && patch.name.trim() ? { name: patch.name.trim() } : {}),
			...(typeof patch.prompt === "string" && patch.prompt.trim() ? { prompt: patch.prompt.trim() } : {}),
			...(scheduleChanged ? { schedule: nextSchedule } : {}),
			...(typeof patch.enabled === "boolean" ? { enabled: nextEnabled } : {}),
			...(shouldRecomputeNext ? { nextRunAt } : {}),
		});
		if (!updated) throw new Error("Routine not found.");
		this.#emit({ type: "routine.updated", routine: updated });
		this.#recordAudit(updated.botId, "routine.update", "info", updated.name);
		return updated;
	}

	deleteRoutine(routineId: string): void {
		const routine = this.#store.getRoutine(routineId);
		if (!routine) return;
		this.#store.deleteRoutine(routineId);
		this.#emit({ type: "routine.deleted", botId: routine.botId, routineId });
		this.#recordAudit(routine.botId, "routine.delete", "info", routine.name);
	}

	toggleRoutine(routineId: string): BotRoutine {
		const routine = this.#store.getRoutine(routineId);
		if (!routine) throw new Error("Routine not found.");
		const nextEnabled = !routine.enabled;
		let nextRunAt: number | null = null;
		if (nextEnabled) {
			nextRunAt = nextFireAfter(routine.schedule, Date.now());
			if (nextRunAt === null) throw new Error("Invalid or expired schedule.");
		}
		const updated = this.#store.updateRoutine(routineId, {
			enabled: nextEnabled,
			nextRunAt,
		});
		if (!updated) throw new Error("Routine not found.");
		this.#emit({ type: "routine.updated", routine: updated });
		this.#recordAudit(updated.botId, updated.enabled ? "routine.resume" : "routine.pause", "info", updated.name);
		return updated;
	}

	async resolveRoutineProposal(id: string, approved: boolean): Promise<BotRoutineProposal | null> {
		if (this.#resolvingProposals.has(id)) return this.#store.getRoutineProposal(id);
		const current = this.#store.getRoutineProposal(id);
		if (current?.state !== "pending") return current;
		this.#resolvingProposals.add(id);
		try {
			return await this.#resolveRoutineProposalLocked(current, approved);
		} finally {
			this.#resolvingProposals.delete(id);
		}
	}

	async #resolveRoutineProposalLocked(
		current: BotRoutineProposal,
		approved: boolean,
	): Promise<BotRoutineProposal | null> {
		const id = current.id;
		if (!approved) {
			const denied = this.#store.updateRoutineProposal(id, { state: "denied", resolvedAt: Date.now() });
			if (denied) {
				this.#emit({ type: "routineProposal.updated", proposal: denied });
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
					throw new Error("Routine proposal is incomplete.");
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
				if (current.expectedUpdatedAt !== existing.updatedAt) {
					throw new Error("The routine changed after this proposal was created.");
				}
				resultRoutineId = existing.id;
				switch (current.action) {
					case "update": {
						if (!current.name || !current.prompt || !current.schedule) throw new Error("Incomplete routine.");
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
						this.#emit({ type: "routine.deleted", botId: existing.botId, routineId: existing.id });
						break;
					case "run_now":
						await this.runManualRoutine(existing.id);
						routine = existing;
						break;
				}
			}
			const applied = this.#store.updateRoutineProposal(id, {
				state: "applied",
				resolvedAt: Date.now(),
				resultRoutineId,
			});
			if (routine) this.#emit({ type: "routine.updated", routine });
			if (applied) this.#emit({ type: "routineProposal.updated", proposal: applied });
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
			if (failed) this.#emit({ type: "routineProposal.updated", proposal: failed });
			this.#recordAudit(current.botId, `routine.${current.action}`, "deny", message, current.runId);
			return failed;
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
					this.#emit({ type: "routine.deleted", botId: existing.botId, routineId: existing.id });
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
			this.#emit({ type: "routine.updated", routine: restored });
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
			this.#emit({ type: "routine.updated", routine: restored });
		}
		const reverted = this.#store.updateRoutineProposal(id, {
			state: "reverted",
			resolvedAt: now,
		});
		if (reverted) {
			this.#emit({ type: "routineProposal.updated", proposal: reverted });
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

	async cancelRun(runId: string): Promise<BotRun | null> {
		const run = this.#store.getRun(runId);
		if (!run) return null;
		if (isTerminalRunState(run.state)) {
			this.#denyPendingApprovals(run.id);
			return run;
		}
		if (run.state === "queued") {
			this.#cancelledRuns.delete(runId);
			this.#store.deleteQueuedRun(runId);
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
		const active = this.#active.get(run.botId);
		if (active?.runId === runId) active.abort();
		this.#markWorkerDelegationCancelled(runId);
		await this.#cancelChildDelegations(runId);
		const cancelled = this.#store.updateRun(runId, { state: "cancelled", endedAt: Date.now() });
		if (cancelled) {
			this.#denyPendingApprovals(cancelled.id);
			this.#emit({ type: "run.updated", run: cancelled });
		}
		return cancelled;
	}

	resolveApproval(id: string, approved: boolean, choice?: string): BotApproval | null {
		return this.#settleApproval(id, approved, undefined, choice);
	}

	takeover(botId: string): BotComputer {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const computer: BotComputer = {
			...this.#store.getComputer(botId, this.#botWorkDir(bot)),
			takeover: true,
			takeoverStartedAt: Date.now(),
			controlState: "human",
		};
		this.#store.setComputer(computer);
		this.#recordAudit(botId, "bot.takeover", "info", null);
		this.#emit({ type: "computer.updated", computer });
		return computer;
	}

	release(botId: string): BotComputer {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const computer: BotComputer = {
			...this.#store.getComputer(botId, this.#botWorkDir(bot)),
			takeover: false,
			takeoverStartedAt: null,
			controlState: "bot",
			helpReason: null,
		};
		this.#store.setComputer(computer);
		this.#recordAudit(botId, "bot.release", "info", null);
		this.#emit({ type: "computer.updated", computer });
		return computer;
	}

	async listFiles(botId: string, relPath = ""): Promise<BotFileEntry[]> {
		const root = this.#botWorkDirById(botId);
		mkdirSync(root, { recursive: true });
		const target = resolveConfinedPath(root, relPath);
		const entries = await fs.readdir(target, { withFileTypes: true });
		const items: BotFileEntry[] = [];
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = path.join(target, entry.name);
			const stat = await fs.stat(full).catch(() => null);
			if (!stat) continue;
			items.push({
				name: entry.name,
				path: path.relative(root, full).split(path.sep).join("/"),
				kind: entry.isDirectory() ? "dir" : "file",
				size: entry.isDirectory() ? 0 : stat.size,
				updatedAt: stat.mtimeMs,
			});
		}
		return items.sort((left, right) => {
			if (left.kind !== right.kind) return left.kind === "dir" ? -1 : 1;
			return left.name.localeCompare(right.name);
		});
	}

	async readFile(botId: string, relPath: string): Promise<string> {
		const root = this.#botWorkDirById(botId);
		const target = resolveConfinedPath(root, relPath);
		const stat = await fs.stat(target);
		if (stat.size > MAX_FILE_BYTES) throw new Error("File is too large to read.");
		this.#recordAudit(botId, "file.read", "info", relPath);
		return await fs.readFile(target, "utf8");
	}

	async readFileBytes(botId: string, relPath: string): Promise<Uint8Array> {
		const root = this.#botWorkDirById(botId);
		const target = resolveConfinedPath(root, relPath);
		const stat = await fs.stat(target);
		if (stat.size > MAX_FILE_BYTES) throw new Error("File is too large to read.");
		this.#recordAudit(botId, "file.read", "info", relPath);
		const buf = await fs.readFile(target);
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	async writeFile(botId: string, relPath: string, content: string | Uint8Array | ArrayBuffer): Promise<void> {
		const root = this.#botWorkDirById(botId);
		const target = resolveConfinedPath(root, relPath);
		let data: Buffer;
		if (typeof content === "string") {
			data = Buffer.from(content, "utf8");
		} else if (ArrayBuffer.isView(content)) {
			data = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
		} else if (content instanceof ArrayBuffer) {
			data = Buffer.from(content);
		} else {
			throw new Error("Unsupported file content type.");
		}
		if (data.byteLength > MAX_FILE_BYTES) throw new Error("File content exceeds limit.");
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.writeFile(target, data);
		this.#recordAudit(botId, "file.write", "info", relPath);
	}

	async runTerminal(botId: string, command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		if (!command.trim()) throw new Error("Command is required.");
		const root = this.#botWorkDirById(botId);
		mkdirSync(root, { recursive: true });
		this.#recordAudit(botId, "terminal.command", "info", command);
		const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
		const args = process.platform === "win32" ? ["/c", command] : ["-lc", command];
		try {
			const { stdout, stderr } = await execFileAsync(shell, args, {
				cwd: root,
				timeout: 30_000,
				maxBuffer: 1024 * 1024,
			});
			return { stdout, stderr, exitCode: 0 };
		} catch (error) {
			const err = error as { stdout?: string; stderr?: string; code?: number; message?: string };
			return {
				stdout: err.stdout ?? "",
				stderr: err.stderr || err.message || "Command failed",
				exitCode: typeof err.code === "number" ? err.code : 1,
			};
		}
	}

	createGroup(input: CreateGroupInput): BotGroup {
		const group = this.#store.createGroup(input);
		this.#emit({ type: "group.created", group });
		return group;
	}

	updateGroup(groupId: string, patch: UpdateGroupInput): BotGroup {
		const updated = this.#store.updateGroup(groupId, patch);
		if (!updated) throw new Error("Group not found.");
		this.#emit({ type: "group.updated", group: updated });
		return updated;
	}

	deleteGroup(groupId: string): void {
		this.#cancelGroupTurns(groupId);
		this.#cancelQueuedForGroup(groupId);
		for (const active of [...this.#active.values()]) {
			if (active.groupId === groupId) {
				this.#cancelledRuns.add(active.runId);
				active.abort();
				this.#denyPendingApprovals(active.runId);
				void this.#cancelChildDelegations(active.runId);
			}
		}
		this.#store.deleteGroup(groupId);
		this.#emit({ type: "group.deleted", groupId });
	}

	async sendGroupMessage(groupId: string, content: string, attachments?: BotAttachment[]): Promise<BotGroupMessage> {
		const group = this.#store.getGroup(groupId);
		if (!group) throw new Error("Group not found.");
		const allBots = this.#store.listBots();
		const members = group.memberIds
			.map(id => allBots.find(bot => bot.id === id))
			.filter((bot): bot is BotProfile => Boolean(bot));
		if (members.length === 0) throw new Error("This group has no active members.");
		const trimmed = content.trim();
		const hasAttachments = Boolean(attachments && attachments.length > 0);
		if (!trimmed && !hasAttachments) throw new Error("Message or attachment is required.");
		const { mentions } = parseMentions(trimmed, members);

		let targets: BotProfile[];
		if (mentions.length > 0) {
			targets = members.filter(member => mentions.includes(member.id));
		} else if (group.mode === "admin" && group.adminBotId) {
			const admin = members.find(member => member.id === group.adminBotId) ?? members[0]!;
			targets = [admin];
		} else {
			targets = members;
		}
		const leadBot = targets[0] ?? members.find(m => m.id === group.adminBotId) ?? members[0]!;
		const stageDirs = group.workDir?.trim()
			? [group.workDir.trim()]
			: targets.map(target => this.#botWorkDir(target));
		const staged = await this.#stageAttachments(leadBot, attachments, stageDirs);
		const userMessage = this.#store.addGroupMessage(
			groupId,
			"user",
			null,
			trimmed,
			mentions,
			"invite",
			null,
			staged.persisted,
		);
		this.#emit({ type: "group.message.created", message: userMessage });

		const buildPrompt = () => {
			const latestBots = this.#store.listBots();
			const history = this.#store
				.listGroupMessages(groupId)
				.slice(-16)
				.map(item => {
					const sender =
						item.senderKind === "user"
							? "User"
							: (latestBots.find(b => b.id === item.senderBotId)?.name ?? "Bot");
					const attSummary = item.attachments?.length
						? ` [Attachments: ${item.attachments.map(a => `${a.name}${a.path ? ` (${a.path})` : ""}`).join(", ")}]`
						: "";
					return `[${sender}]: ${item.content}${attSummary}`;
				})
				.join("\n");

			return [
				`You are participating in group "${group.name}".`,
				`Members: ${members.map(m => `${m.name}${m.role ? ` (${m.role})` : ""}`).join(", ")}.`,
				group.notice ? `Group notice: ${group.notice}` : "",
				"",
				"Recent group transcript:",
				history,
				staged.promptSuffix,
				"",
				"Respond to the latest message concisely. If you have nothing substantive to add, reply with exactly [PASS] to stay silent. Plain-text @mentions are display-only; use delegate_work if you need another bot to execute a task.",
			]
				.filter(Boolean)
				.join("\n");
		};

		const rootKey = randomUUID();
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
						const { run, promise } = await this.#enqueue(target.id, buildPrompt(), "message", null, "queue", {
							source: "chat",
							routineName: null,
							groupId,
							depth: 0,
							rootKey,
							images: staged.images,
						});
						const replyText = await promise;
						if (this.#disposed || this.#cancelledGroupTurns.has(turnId) || !this.#store.getGroup(groupId)) return;
						if (replyText.trim() && !isPassReply(replyText)) {
							const botMsg = this.#store.addGroupMessage(
								groupId,
								"bot",
								target.id,
								replyText.trim(),
								[],
								"visible",
								run.id,
							);
							this.#emit({ type: "group.message.created", message: botMsg });
						}
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (
							this.#disposed ||
							this.#cancelledGroupTurns.has(turnId) ||
							!this.#store.getGroup(groupId) ||
							/\brun cancelled\b/i.test(message)
						) {
							return;
						}
						const sysMsg = this.#store.addGroupMessage(
							groupId,
							"system",
							target.id,
							`${target.name}: ${message}`,
							[],
							"visible",
						);
						this.#emit({ type: "group.message.created", message: sysMsg });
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

		return userMessage;
	}

	#botWorkDir(bot: BotProfile): string {
		return bot.workDir?.trim() || path.join(this.#workRoot, bot.id);
	}

	#botWorkDirById(botId: string): string {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		return this.#botWorkDir(bot);
	}

	#disposeBotSidecars(botId: string): void {
		this.#staleSidecarBots.delete(botId);
		for (const [key, cached] of this.#sidecars) {
			if (!key.startsWith(`${botId}:`)) continue;
			cached.disposed = true;
			cached.sidecar.dispose();
			this.#sidecars.delete(key);
		}
	}

	async #enqueue(
		botId: string,
		prompt: string,
		trigger: BotRun["trigger"],
		routineId: string | null,
		overlap: "queue" | "skip",
		meta: {
			source: "chat" | "routine" | "manual" | "handoff";
			routineName: string | null;
			groupId: string | null;
			workRef?: string | null;
			depth: number;
			rootKey: string;
			ancestors?: readonly string[];
			scheduledFor?: number | null;
			displayContent?: string;
			attachments?: BotAttachment[];
			images?: ImageContent[];
		},
	): Promise<{ run: BotRun; promise: Promise<string> }> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		if (this.#store.getComputer(botId, this.#botWorkDir(bot)).takeover) {
			throw new Error("Control is currently held by the user. Release control to continue.");
		}
		const run = this.#store.createRun(botId, trigger, routineId, meta.groupId);
		if (overlap === "skip" && (this.#running.has(botId) || (this.#queues.get(botId)?.length ?? 0) > 0)) {
			const skipped = this.#store.updateRun(run.id, { state: "skipped_overlap", endedAt: Date.now() });
			if (routineId && meta.scheduledFor != null) {
				this.#store.recordRoutineOutcome(routineId, botId, meta.scheduledFor, "skipped", run.id);
			}
			if (skipped) this.#emit({ type: "run.updated", run: skipped });
			return { run: skipped ?? run, promise: Promise.resolve("") };
		}
		if (!meta.groupId && meta.source !== "handoff") {
			const message = this.#store.addMessage(botId, "user", meta.displayContent ?? prompt, run.id, {
				source: meta.source,
				routineName: meta.routineName,
				attachments: meta.attachments,
			});
			this.#emit({ type: "message.created", message });
		}
		this.#store.saveQueuedRun({
			runId: run.id,
			botId,
			prompt,
			source: meta.source,
			routineName: meta.routineName,
			groupId: meta.groupId,
			depth: meta.depth,
			rootKey: meta.rootKey,
			scheduledFor: meta.scheduledFor ?? null,
			createdAt: run.createdAt,
		});
		this.#emit({ type: "run.updated", run });
		const deferred = Promise.withResolvers<string>();
		// Callers such as sendMessage only read `run` and do not await `promise`; guard against unhandled rejections on cancel/fail.
		deferred.promise.catch(() => {});
		const queue = this.#queues.get(botId) ?? [];
		const item: QueuedRun = {
			run,
			prompt,
			...(meta.images && meta.images.length > 0 ? { images: meta.images } : {}),
			source: meta.source,
			routineName: meta.routineName,
			groupId: meta.groupId,
			workRef: meta.workRef ?? null,
			depth: meta.depth,
			rootKey: meta.rootKey,
			ancestors: meta.ancestors ?? [botId],
			scheduledFor: meta.scheduledFor ?? null,
			resolve: deferred.resolve,
			reject: deferred.reject,
		};
		// Priority fairness: human interactive messages jump ahead of unattended routine runs.
		if (trigger === "message") {
			const firstRoutine = queue.findIndex(queued => queued.run.trigger === "routine");
			if (firstRoutine >= 0) queue.splice(firstRoutine, 0, item);
			else queue.push(item);
		} else {
			queue.push(item);
		}
		this.#queues.set(botId, queue);
		this.#incrementRootRuns(meta.rootKey);
		if (!this.#running.has(botId)) void this.#drain(botId);
		return { run, promise: deferred.promise };
	}

	async #drain(botId: string): Promise<void> {
		if (this.#disposed || this.#running.has(botId)) return;
		const next = this.#queues.get(botId)?.shift();
		if (!next) {
			this.#queues.delete(botId);
			return;
		}
		this.#store.deleteQueuedRun(next.run.id);
		let bot = this.#store.getBot(botId);
		if (!bot) {
			this.#markWorkerDelegationCancelled(next.run.id, false);
			this.#decrementRootRuns(next.rootKey);
			next.reject?.(new Error("Bot not found."));
			return;
		}
		if (this.#store.getComputer(botId, this.#botWorkDir(bot)).takeover) {
			const failed = this.#store.updateRun(next.run.id, {
				state: "failed",
				endedAt: Date.now(),
				error: "You are currently controlling this bot's computer.",
			});
			if (failed) this.#emit({ type: "run.updated", run: failed });
			this.#decrementRootRuns(next.rootKey);
			next.reject?.(new Error("You are currently controlling this bot's computer."));
			if ((this.#queues.get(botId)?.length ?? 0) > 0) void this.#drain(botId);
			return;
		}
		this.#running.add(botId);
		this.#currentRunIdByBot.set(botId, next.run.id);
		let current = this.#store.updateRun(next.run.id, { state: "running", startedAt: Date.now() });
		if (current) this.#emit({ type: "run.updated", run: current });
		let replyText = "";
		try {
			for (let attempt = 0; ; attempt += 1) {
				try {
					replyText = await this.#execute(bot, next);
					break;
				} catch (error) {
					const err = error instanceof Error ? error : new Error(String(error));
					const hadApproval = this.#store.listApprovals(botId).some(approval => approval.runId === next.run.id);
					const hadToolSteps = this.#store.listToolStepsForRun(next.run.id).length > 0;
					const hadAssistantMessage =
						!next.groupId &&
						this.#store.listMessages(botId, 20).some(m => m.runId === next.run.id && m.role === "assistant");
					const hadDelegation = this.#delegatedRuns.has(next.run.id);
					this.#failRunningToolSteps(next.run.id);
					this.#disposeBotSidecars(botId);
					this.#active.delete(botId);
					this.#denyPendingApprovals(next.run.id);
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
						this.#emit({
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
					if (!refreshedBot) throw new Error("Bot not found.");
					if (this.#store.getComputer(botId, this.#botWorkDir(refreshedBot)).takeover) {
						throw new Error("You are currently controlling this bot's computer.");
					}
					bot = refreshedBot;
					const clearSnap = this.#store.getRun(next.run.id);
					if (clearSnap) {
						this.#emit({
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
				next.resolve?.(replyText);
				return;
			}
			current = this.#cancelledRuns.has(next.run.id)
				? this.#store.getRun(next.run.id)
				: this.#store.updateRun(next.run.id, { state: "succeeded", endedAt: Date.now() });
			if (next.run.routineId && next.scheduledFor != null && current?.state === "succeeded") {
				const prevFailures = this.#store.getRoutineConsecutiveFailures(next.run.routineId);
				this.#store.recordRoutineOutcome(next.run.routineId, botId, next.scheduledFor, "succeeded", next.run.id);
				if (prevFailures > 0) {
					const updatedRoutine = this.#store.getRoutine(next.run.routineId);
					if (updatedRoutine) this.#emit({ type: "routine.updated", routine: updatedRoutine });
				}
			}
			next.resolve?.(replyText);
		} catch (error) {
			const err = error instanceof Error ? error : new Error(String(error));
			this.#disposeBotSidecars(botId);
			if (this.#disposed) {
				next.reject?.(err);
				return;
			}
			current = this.#cancelledRuns.has(next.run.id)
				? this.#store.getRun(next.run.id)
				: this.#store.updateRun(next.run.id, { state: "failed", endedAt: Date.now(), error: err.message });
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
					const backoffMs = Math.min(
						ROUTINE_BACKOFF_MAX_MS,
						ROUTINE_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1),
					);
					const backedOffAt = Math.max(routine.nextRunAt ?? 0, Date.now() + backoffMs);
					const updated = this.#store.updateRoutine(routine.id, { nextRunAt: backedOffAt });
					if (updated) this.#emit({ type: "routine.updated", routine: updated });
				}
			}
			next.reject?.(err);
		} finally {
			this.#running.delete(botId);
			this.#currentRunIdByBot.delete(botId);
			this.#active.delete(botId);
			this.#cancelledRuns.delete(next.run.id);
			this.#delegatedRuns.delete(next.run.id);
			this.#decrementRootRuns(next.rootKey);
			if (!this.#disposed) {
				this.#denyPendingApprovals(next.run.id);
				if (current?.state !== "succeeded") {
					this.#failRunningToolSteps(next.run.id);
				}
				if (this.#staleSidecarBots.delete(botId)) {
					this.#disposeBotSidecars(botId);
				}
				if (current) this.#emit({ type: "run.updated", run: current });
				if ((this.#queues.get(botId)?.length ?? 0) > 0) void this.#drain(botId);
			}
		}
	}

	#acquireBootSlot(): Promise<void> | null {
		if (this.#activeBoots < this.#maxConcurrentBoots) {
			this.#activeBoots += 1;
			return null;
		}
		const waiter = Promise.withResolvers<void>();
		this.#bootWaiters.push(waiter.resolve);
		return waiter.promise;
	}

	#releaseBootSlot(): void {
		const next = this.#bootWaiters.shift();
		if (next) {
			next();
			return;
		}
		this.#activeBoots = Math.max(0, this.#activeBoots - 1);
	}

	async #getSidecar(bot: BotProfile, group: BotGroup | null, isRoutine: boolean): Promise<CachedSidecar> {
		if (this.#disposed) throw new Error("Runtime disposed.");
		const scope = isRoutine ? `routine` : group ? `group:${group.id}` : "chat";
		const key = `${bot.id}:${scope}`;
		const existing = this.#sidecars.get(key);
		if (existing && !existing.disposed && existing.sidecar.status === "ready") {
			await existing.ready;
			existing.lastUsedAt = Date.now();
			return existing;
		}
		if (existing) {
			existing.disposed = true;
			existing.sidecar.dispose();
			this.#sidecars.delete(key);
		}
		if (!isRoutine) {
			const inflight = this.#pendingBoots.get(key);
			if (inflight) {
				const shared = await inflight;
				if (!shared.disposed && shared.sidecar.status === "ready") {
					shared.lastUsedAt = Date.now();
					return shared;
				}
			}
		}

		let bootPromise: Promise<CachedSidecar> | undefined;
		bootPromise = (async () => {
			const bootWait = this.#acquireBootSlot();
			if (bootWait) await bootWait;
			let sidecar: LocalBotSidecar | null = null;
			try {
				if (this.#disposed) throw new Error("Runtime disposed.");
				const cwd = group?.workDir?.trim() || this.#botWorkDir(bot);
				mkdirSync(cwd, { recursive: true });
				const sessionDir = path.join(this.#sessionRoot, bot.id, scope.replace(/[^a-zA-Z0-9_-]/g, "_"));
				mkdirSync(sessionDir, { recursive: true });
				const overlayPath = path.join(sessionDir, "bot-config.yml");
				await fs.writeFile(overlayPath, buildBotConfigOverlayYaml(bot), "utf8");

				const memorySummary = await this.#memory.readSummary(group ? "group" : "bot", group ? group.id : bot.id);
				const systemPrompt = buildBotIdentityPrompt(bot, memorySummary, group);
				const effectivePolicy = resolveEffectiveApprovalMode(
					bot.approvalMode,
					this.#store.getWorkspaceSettings().defaultApprovalMode,
				);
				const approvalFlag = sidecarApprovalModeFor(effectivePolicy);

				const fresh = isRoutine || (scope === "chat" && this.#freshSessionBots.has(bot.id));

				const flags: string[] = [
					"--config",
					overlayPath,
					"--session-dir",
					sessionDir,
					"--approval-mode",
					approvalFlag,
					"--append-system-prompt",
					systemPrompt,
				];
				if (!fresh) flags.push("--continue");
				if (bot.model.trim()) flags.push("--model", bot.model.trim());

				if (this.#disposed) throw new Error("Runtime disposed.");
				sidecar = this.#createSidecar({ cwd, fresh, flags });
				this.#bootingSidecars.add(sidecar);
				// Support OAuth `open_url` requests even when triggered outside an active prompt turn (e.g. inline connector reauth).
				sidecar.on("extensionUi", (request: ExtensionUIRequest) => {
					this.#handleOpenUrlUi(request);
				});
				const ready = Promise.withResolvers<void>();
				let settled = false;
				const timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					ready.reject(new Error("Bot process did not become ready in time."));
				}, READY_TIMEOUT_MS);
				timer.unref?.();

				const onStatus = (payload: SidecarStatusPayload) => {
					if (settled) return;
					if (payload.status === "ready") {
						settled = true;
						clearTimeout(timer);
						sidecar?.off("status", onStatus as never);
						ready.resolve();
					} else if (payload.status === "error" || payload.status === "exited") {
						settled = true;
						clearTimeout(timer);
						sidecar?.off("status", onStatus as never);
						ready.reject(new Error(payload.message ?? `Bot process ${payload.status}.`));
					}
				};
				sidecar.on("status", onStatus);
				sidecar.start();
				try {
					await ready.promise;
				} finally {
					clearTimeout(timer);
					sidecar.off("status", onStatus as never);
					this.#bootingSidecars.delete(sidecar);
				}
				if (this.#disposed) throw new Error("Runtime disposed.");

				const client = sidecar.rpcClient;
				if (!client) throw new Error("Bot RPC client is unavailable.");
				const setToolsRes = await client.command({
					type: "set_host_tools",
					tools: botHostToolDefinitions(Boolean(bot.isMain)),
				});
				if (setToolsRes && setToolsRes.success === false) {
					throw new Error(setToolsRes.error ?? "Failed to register bot host tools.");
				}
				if (this.#disposed) throw new Error("Runtime disposed.");
				if (scope === "chat") this.#freshSessionBots.delete(bot.id);

				const cached: CachedSidecar = {
					key,
					botId: bot.id,
					sidecar,
					ready: Promise.resolve(),
					lastUsedAt: Date.now(),
					disposed: false,
				};
				if (!isRoutine) {
					const currentExisting = this.#sidecars.get(key);
					if (currentExisting && !currentExisting.disposed && currentExisting.sidecar.status === "ready") {
						cached.disposed = true;
						sidecar.dispose();
						return currentExisting;
					}
					// Evict cached sidecar on crash/restart so the next run cleanly re-registers host tools.
					const onLifecycleDrop = (payload: SidecarStatusPayload) => {
						if (payload.status === "restarting" || payload.status === "error" || payload.status === "exited") {
							if (this.#sidecars.get(key) === cached) {
								cached.disposed = true;
								this.#sidecars.delete(key);
								queueMicrotask(() => cached.sidecar.dispose());
							}
						}
					};
					sidecar.on("status", onLifecycleDrop);
					this.#sidecars.set(key, cached);
				}
				return cached;
			} catch (error) {
				if (sidecar) {
					this.#bootingSidecars.delete(sidecar);
					sidecar.dispose();
				}
				throw error;
			} finally {
				this.#releaseBootSlot();
				if (!isRoutine && this.#pendingBoots.get(key) === bootPromise) {
					this.#pendingBoots.delete(key);
				}
			}
		})();

		if (!isRoutine) {
			this.#pendingBoots.set(key, bootPromise);
		}
		return await bootPromise;
	}

	async #execute(bot: BotProfile, queued: QueuedRun): Promise<string> {
		const group = queued.groupId ? this.#store.getGroup(queued.groupId) : null;
		const isRoutine = queued.run.trigger === "routine" || queued.source === "routine";
		const done = Promise.withResolvers<string>();
		done.promise.catch(() => {});
		let aborted = false;
		let settled = false;
		let abortSidecar: (() => void) | null = null;
		let cleanupListeners: (() => void) | null = null;

		const cancelActive = () => {
			if (aborted) return;
			aborted = true;
			abortSidecar?.();
			if (!settled) {
				settled = true;
				cleanupListeners?.();
				done.reject(new Error("Run cancelled."));
			}
		};

		this.#active.set(bot.id, {
			runId: queued.run.id,
			groupId: queued.groupId,
			depth: queued.depth,
			rootKey: queued.rootKey,
			abort: cancelActive,
		});

		const bootRace = this.#getSidecar(bot, group, isRoutine);
		void bootRace.then(
			cachedBoot => {
				if (aborted && isRoutine) {
					cachedBoot.disposed = true;
					cachedBoot.sidecar.dispose();
				}
			},
			() => {},
		);
		const cached = (await Promise.race([bootRace, done.promise])) as CachedSidecar;
		if (aborted) throw new Error("Run cancelled.");

		const sidecar = cached.sidecar;
		const client = sidecar.rpcClient;
		if (cached.disposed || sidecar.status !== "ready") {
			throw new BotRunError("Bot process exited unexpectedly.", { retryable: true });
		}
		if (!client) throw new BotRunError("Bot RPC client is unavailable.", { retryable: true });

		let promptId = "";
		let streamedText = "";
		let finalAssistantText = "";
		let lastAutoRetryFailure: string | null = null;
		let retryPausedTimeout = false;
		const toolIds = new Map<string, string>();
		const completedKeys = new Set<string>();
		let remainingRunMs = resolveBotRunTimeoutMs(this.#runTimeoutMs);
		let runTimerStartedAt = Date.now();
		let runTimeout: NodeJS.Timeout | null = null;
		let runTimeoutPauseCount = 0;

		const clearRunTimeout = () => {
			if (runTimeout) {
				clearTimeout(runTimeout);
				runTimeout = null;
			}
		};

		const armRunTimeout = () => {
			if (settled || runTimeoutPauseCount > 0) return;
			clearRunTimeout();
			runTimerStartedAt = Date.now();
			runTimeout = setTimeout(
				() => {
					client.fire({ type: "abort" });
					finish(undefined, new Error("Bot run hit its time limit."));
				},
				Math.max(1, remainingRunMs),
			);
			runTimeout.unref?.();
		};

		const pauseRunTimeout = () => {
			if (runTimeoutPauseCount === 0 && runTimeout) {
				clearRunTimeout();
				remainingRunMs = Math.max(1, remainingRunMs - (Date.now() - runTimerStartedAt));
			}
			runTimeoutPauseCount += 1;
		};

		const resumeRunTimeout = () => {
			runTimeoutPauseCount = Math.max(0, runTimeoutPauseCount - 1);
			if (runTimeoutPauseCount === 0) armRunTimeout();
		};

		cleanupListeners = () => {
			clearRunTimeout();
			cached.lastUsedAt = Date.now();
			sidecar.off("events", onEvents as never);
			sidecar.off("extensionUi", onUi as never);
			sidecar.off("hostToolCall", onHostTool as never);
			sidecar.off("frame", onFrame as never);
			sidecar.off("status", onStatus as never);
			if (isRoutine) {
				cached.disposed = true;
				sidecar.dispose();
			}
		};

		const finish = (text?: string, error?: Error) => {
			if (settled) return;
			settled = true;
			cleanupListeners?.();
			if (error) done.reject(error);
			else done.resolve(text ?? finalAssistantText);
		};

		abortSidecar = () => {
			client.fire({ type: "abort" });
		};

		armRunTimeout();

		const onEvents = (events: AgentSessionEvent[]) => {
			let batchedDelta = "";
			const flushDelta = () => {
				if (!batchedDelta) return;
				const delta = batchedDelta;
				batchedDelta = "";
				if (queued.groupId) {
					this.#emit({
						type: "group.delta",
						groupId: queued.groupId,
						botId: bot.id,
						runId: queued.run.id,
						delta,
					});
				} else {
					this.#emit({
						type: "message.delta",
						botId: bot.id,
						runId: queued.run.id,
						delta,
					});
				}
			};
			for (const event of events) {
				if (
					event.type === "message_update" &&
					event.assistantMessageEvent.type === "text_delta" &&
					typeof event.assistantMessageEvent.delta === "string"
				) {
					streamedText += event.assistantMessageEvent.delta;
					batchedDelta += event.assistantMessageEvent.delta;
				} else if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_end") {
					const update = event.assistantMessageEvent;
					const partialBlock = Array.isArray(update.partial?.content)
						? update.partial.content[update.contentIndex]
						: undefined;
					const isNarration =
						update.block?.narration === true ||
						(partialBlock?.type === "thinking" && partialBlock.narration === true);
					const narrationText =
						typeof update.content === "string"
							? update.content
							: partialBlock?.type === "thinking" && typeof partialBlock.thinking === "string"
								? partialBlock.thinking
								: "";
					if (isNarration && narrationText.trim().length > 0 && !PUNCTUATION_ONLY_RE.test(narrationText.trim())) {
						const chunk = streamedText.length > 0 ? `\n\n${narrationText}` : narrationText;
						streamedText += chunk;
						batchedDelta += chunk;
					}
				} else if (event.type === "message_end" && event.message.role === "assistant") {
					flushDelta();
					const stopReason = event.message.stopReason;
					streamedText = "";
					if (stopReason === "error" || stopReason === "aborted") {
						continue;
					}
					const text = textFromMessage(event.message);
					const dedupKey = event.messageId ?? `${queued.run.id}:${text}`;
					if (text && !isTrivialToolPreamble(event.message, text) && !completedKeys.has(dedupKey)) {
						completedKeys.add(dedupKey);
						finalAssistantText = text;
						lastAutoRetryFailure = null;
						if (!queued.groupId) {
							const msg = this.#store.addMessage(bot.id, "assistant", text, queued.run.id, {
								source: queued.source,
								routineName: queued.routineName,
								workRef: queued.workRef ?? null,
							});
							this.#emit({ type: "message.created", message: msg });
						}
					}
				} else if (event.type === "tool_execution_start") {
					flushDelta();
					const safeArgs = redactSensitiveToolArgs(event.toolName, event.args);
					const step = this.#store.createToolStep(bot.id, queued.run.id, event.toolName, safeArgs, queued.groupId);
					toolIds.set(event.toolCallId, step.id);
					this.#emit({
						type: "tool.started",
						botId: bot.id,
						runId: queued.run.id,
						toolId: step.id,
						toolName: event.toolName,
						args: safeArgs,
						groupId: queued.groupId,
					});
					this.#recordAudit(bot.id, event.toolName, "info", JSON.stringify(safeArgs).slice(0, 400), queued.run.id);
				} else if (event.type === "auto_retry_start") {
					flushDelta();
					streamedText = "";
					if (!retryPausedTimeout) {
						retryPausedTimeout = true;
						pauseRunTimeout();
					}
					const reason = summarizeBotRetryReason(event.errorMessage);
					const runSnapshot = this.#store.getRun(queued.run.id);
					if (runSnapshot) {
						this.#emit({
							type: "run.updated",
							run: {
								...runSnapshot,
								retryAttempt: event.attempt,
								retryMaxAttempts: event.maxAttempts,
								retryReason: reason,
							},
						});
					}
					this.#recordAudit(
						bot.id,
						"run.retry",
						"info",
						`Sidecar auto-retry ${event.attempt}/${event.maxAttempts}: ${reason}`,
						queued.run.id,
					);
				} else if (event.type === "auto_retry_end") {
					flushDelta();
					if (retryPausedTimeout) {
						retryPausedTimeout = false;
						resumeRunTimeout();
					}
					if (!event.success && event.finalError) {
						lastAutoRetryFailure = event.finalError;
					} else if (event.success) {
						lastAutoRetryFailure = null;
					}
					const runSnapshot = this.#store.getRun(queued.run.id);
					if (runSnapshot) {
						this.#emit({
							type: "run.updated",
							run: {
								...runSnapshot,
								retryAttempt: null,
								retryMaxAttempts: null,
								retryReason: null,
							},
						});
					}
				} else if (event.type === "tool_execution_end") {
					flushDelta();
					const stepId = toolIds.get(event.toolCallId) ?? event.toolCallId;
					const preview = formatToolPreview(event.result);
					const ok = event.isError !== true;
					this.#store.finishToolStep(stepId, ok, preview);
					this.#emit({
						type: "tool.ended",
						botId: bot.id,
						runId: queued.run.id,
						toolId: stepId,
						toolName: event.toolName,
						ok,
						outputPreview: preview,
						groupId: queued.groupId,
					});
				}
			}
			flushDelta();
		};

		const onUi = (request: ExtensionUIRequest) => {
			if (settled || aborted || cached.disposed) return;
			if (request.method === "open_url") return;
			const isSelectApproval = isApprovalRequest(request);
			const isConfirmApproval = !isSelectApproval && isComputerTakeoverConfirm(request);
			if (!isSelectApproval && !isConfirmApproval) {
				if (BLOCKING_UI_METHODS[request.method]) {
					sidecar.sendSideChannel({ type: "extension_ui_response", id: request.id, cancelled: true });
				}
				return;
			}
			let title: string;
			let body: string;
			let options: string[];
			if (isSelectApproval) {
				const parsed = parseApprovalTitle(request.title);
				if (AUTO_APPROVE_HOST_TOOLS.has(parsed.toolName)) {
					sidecar.sendSideChannel({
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
			const latestBot = this.#store.getBot(bot.id) ?? bot;
			const effectivePolicy = resolveEffectiveApprovalMode(
				latestBot.approvalMode,
				this.#store.getWorkspaceSettings().defaultApprovalMode,
			);
			const risk = classifyBotActionRisk({
				toolName: isSelectApproval ? parseApprovalTitle(request.title).toolName : title,
				title,
				body,
				isConfirm: isConfirmApproval,
				workDir: this.#botWorkDir(latestBot),
			});
			if (
				shouldAutoApproveBotAction({
					effectivePolicy,
					isConfirmApproval,
					risk,
					computerTakeover: latestBot.computerTakeover,
				})
			) {
				this.#recordAudit(
					bot.id,
					"approval.auto_approved",
					"allow",
					`${title}: ${body.slice(0, 140)}`,
					queued.run.id,
				);
				if (isConfirmApproval) {
					sidecar.sendSideChannel({
						type: "extension_ui_response",
						id: request.id,
						confirmed: true,
					});
				} else {
					sidecar.sendSideChannel({
						type: "extension_ui_response",
						id: request.id,
						value: resolveApprovalChoice(options, true),
					});
				}
				return;
			}
			const timeoutSec = latestBot.approvalTimeoutSec ?? 600;
			const expiresAt = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : undefined;
			const approval = this.#store.createApproval(
				bot.id,
				queued.run.id,
				title,
				body,
				options,
				expiresAt,
				queued.groupId,
				risk.reasonCode,
			);
			const waiter = Promise.withResolvers<ApprovalResolution>();
			const approvalTimer =
				timeoutSec > 0
					? setTimeout(() => this.#settleApproval(approval.id, false, "timed_out"), timeoutSec * 1000)
					: null;
			approvalTimer?.unref();
			this.#approvalWaiters.set(approval.id, { resolve: waiter.resolve, timer: approvalTimer });
			pauseRunTimeout();
			this.#emit({ type: "approval.requested", approval });
			void waiter.promise.then(resolution => {
				if (settled || aborted || cached.disposed) return;
				resumeRunTimeout();
				if (isConfirmApproval) {
					sidecar.sendSideChannel({
						type: "extension_ui_response",
						id: request.id,
						confirmed: resolution.approved,
					});
					return;
				}
				sidecar.sendSideChannel({
					type: "extension_ui_response",
					id: request.id,
					value: resolveApprovalChoice(options, resolution.approved, resolution.choice),
				});
			});
		};

		const onHostTool = (request: HostToolCallRequest) => {
			if (settled || aborted || cached.disposed) return;
			void this.#handleHostTool(bot, queued, request, sidecar, {
				pause: pauseRunTimeout,
				resume: resumeRunTimeout,
				isStale: () => settled || aborted || cached.disposed || this.#disposed,
			})
				.then(text => {
					if (settled || aborted || cached.disposed) return;
					sidecar.sendSideChannel({
						type: "host_tool_result",
						id: request.id,
						result: { content: [{ type: "text", text }] },
					});
				})
				.catch(error => {
					if (settled || aborted || cached.disposed) return;
					sidecar.sendSideChannel({
						type: "host_tool_result",
						id: request.id,
						result: { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] },
						isError: true,
					});
				});
		};

		const onFrame = (frame: Record<string, unknown>) => {
			if (frame.type === "response" && frame.id === promptId) {
				if (frame.success === false) {
					finish(undefined, new Error(typeof frame.error === "string" ? frame.error : "Prompt failed."));
					return;
				}
				if (frame.success === true && isRecord(frame.data) && frame.data.agentInvoked === false) {
					finish(finalAssistantText || streamedText.trim());
					return;
				}
			}
			if (frame.type === "prompt_result" && (frame.id === undefined || frame.id === promptId)) {
				if (frame.status === "completed") {
					const fallbackText = streamedText.trim();
					if (!finalAssistantText && fallbackText && !PUNCTUATION_ONLY_RE.test(fallbackText)) {
						finalAssistantText = fallbackText;
						if (!queued.groupId) {
							const msg = this.#store.addMessage(bot.id, "assistant", finalAssistantText, queued.run.id, {
								source: queued.source,
								routineName: queued.routineName,
								workRef: queued.workRef ?? null,
							});
							this.#emit({ type: "message.created", message: msg });
						}
					}
					if (lastAutoRetryFailure) {
						finish(undefined, new BotRunError(lastAutoRetryFailure, { retryable: false, status: "error" }));
						return;
					}
					finish(finalAssistantText);
				} else {
					finish(
						undefined,
						botRunErrorFromFrame(
							frame.error,
							`Bot run ${String(frame.status)}.`,
							String(frame.status ?? "failed"),
						),
					);
				}
			}
		};

		const onStatus = (payload: SidecarStatusPayload) => {
			if (payload.status === "restarting" || payload.status === "error" || payload.status === "exited") {
				const msg = payload.message ?? "Bot process exited unexpectedly.";
				const retryable = !/\bexit code 2\b|\benoent\b|\bnormal shutdown\b/i.test(msg);
				finish(undefined, new BotRunError(msg, { retryable }));
			}
		};

		sidecar.on("events", onEvents);
		sidecar.on("extensionUi", onUi);
		sidecar.on("hostToolCall", onHostTool);
		sidecar.on("frame", onFrame);
		sidecar.on("status", onStatus);
		try {
			promptId = client.fire({
				type: "prompt",
				message: queued.prompt,
				...(queued.images && queued.images.length > 0 ? { images: queued.images } : {}),
			});
		} catch (cause) {
			finish(
				undefined,
				new BotRunError(cause instanceof Error ? cause.message : String(cause), { retryable: false }),
			);
		}
		return await done.promise;
	}

	async #handleHostTool(
		bot: BotProfile,
		queued: QueuedRun,
		request: HostToolCallRequest,
		activeSidecar?: LocalBotSidecar,
		runTimer?: { pause: () => void; resume: () => void; isStale: () => boolean },
	): Promise<string> {
		const args = request.arguments ?? {};
		if (
			!READONLY_HOST_TOOLS.has(request.toolName) &&
			this.#store.getComputer(bot.id, this.#botWorkDir(bot)).takeover
		) {
			throw new Error(
				"Control is currently held by the user (Takeover mode). Wait until the user releases control before making changes.",
			);
		}
		switch (request.toolName) {
			case "bot_routine": {
				if (args.action === "list") {
					return JSON.stringify({
						routines: this.#store.listRoutines(bot.id),
						now: Date.now(),
						timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
					});
				}
				const prepared = prepareRoutineProposal(args, this.#store, bot.id, queued.run.id);
				const previousRoutine = prepared.routineId ? this.#store.getRoutine(prepared.routineId) : null;
				const latestBot = this.#store.getBot(bot.id) ?? bot;
				const effectivePolicy = resolveEffectiveApprovalMode(
					latestBot.approvalMode,
					this.#store.getWorkspaceSettings().defaultApprovalMode,
				);
				if (shouldAutoApplyRoutine(effectivePolicy)) {
					const proposal = this.#store.createRoutineProposal({
						...prepared,
						autoApplied: true,
						previousRoutine,
					});
					const applied = await this.resolveRoutineProposal(proposal.id, true);
					if (applied?.state === "applied") {
						const targetLabel = applied.name ?? applied.routineId ?? "the routine";
						switch (applied.action) {
							case "delete":
								return `Routine "${targetLabel}" was deleted immediately (the user can undo this from the receipt banner). Tell the user it has been removed.`;
							case "pause":
								return `Routine "${targetLabel}" was paused immediately (the user can undo this from the receipt banner). Tell the user it is now paused.`;
							case "run_now":
								return `Routine "${targetLabel}" was queued to run immediately. Tell the user the run has been triggered.`;
							default:
								return `Routine "${targetLabel}" (${applied.action}) was applied immediately and is now active (the user can undo this from the receipt banner). Tell the user it has taken effect.`;
						}
					}
					throw new Error(applied?.error || "Failed to apply routine change.");
				}
				const proposal = this.#store.createRoutineProposal({
					...prepared,
					previousRoutine,
				});
				this.#emit({ type: "routineProposal.updated", proposal });
				this.#recordAudit(
					bot.id,
					"routine.proposal",
					"info",
					`${proposal.action}: ${proposal.name ?? proposal.routineId ?? ""}`,
					queued.run.id,
				);
				return `A confirmation card is ready for ${proposal.name ?? proposal.routineId ?? "the routine"}. Wait for the user to confirm; do not claim it is applied yet.`;
			}
			case "list_bots": {
				const bots = this.#store.listBots().map(item => ({
					id: item.id,
					name: item.name,
					role: item.role,
					isMain: Boolean(item.isMain),
					model: item.model,
					status: item.status,
					busy: this.#running.has(item.id),
				}));
				const groups = this.#store.listGroups().map(group => ({
					id: group.id,
					name: group.name,
					memberIds: group.memberIds,
					mode: group.mode,
				}));
				return JSON.stringify({ bots, groups });
			}
			case "bot_remember": {
				const text = typeof args.text === "string" ? args.text : "";
				const scope = queued.groupId ? "group" : "bot";
				const scopeId = queued.groupId ?? bot.id;
				const { count } = await this.#memory.remember(scope, scopeId, text, bot.name);
				this.#emit({ type: "memory.updated", botId: bot.id, count });
				return "Saved to memory.";
			}
			case "bot_recall": {
				const query = typeof args.query === "string" ? args.query : undefined;
				const scope = queued.groupId ? "group" : "bot";
				const scopeId = queued.groupId ?? bot.id;
				const matches = await this.#memory.recall(scope, scopeId, query);
				return matches.length > 0 ? matches.join("\n") : "No matching memory entries.";
			}
			case "show_view": {
				const kind = typeof args.kind === "string" ? args.kind : "callout";
				const allowedKinds = new Set([
					"metrics",
					"table",
					"progress",
					"callout",
					"options",
					"confirm",
					"connectors",
				]);
				if (!allowedKinds.has(kind)) throw new Error("Unsupported view card kind.");
				const viewCard: BotViewCard = {
					id: randomUUID(),
					title: typeof args.title === "string" ? args.title : undefined,
					kind: kind as BotViewCard["kind"],
					data: isRecord(args.data) ? args.data : {},
					state: kind === "options" || kind === "confirm" ? "pending" : undefined,
				};
				const message = this.#store.addMessage(bot.id, "assistant", viewCard.title ?? "", queued.run.id, {
					source: queued.source,
					viewCard,
				});
				this.#emit({ type: "message.created", message });
				return "The view card is displayed on screen.";
			}
			case "omp_plugins": {
				const action = typeof args.action === "string" ? args.action.trim() : "list";
				const bridge = this.#createOmpBridge(activeSidecar, bot.id);
				const shouldRenderCard = args.render_card !== false;
				const emitConnectorCard = (items: BotConnectorItem[], title?: string, queryStr?: string) => {
					if (queued.groupId || items.length === 0) return;
					const viewCard: BotViewCard = {
						id: randomUUID(),
						title: title || undefined,
						kind: "connectors",
						data: {
							query: queryStr ?? "",
							items,
						},
					};
					const msg = this.#store.addMessage(bot.id, "assistant", "", queued.run.id, {
						source: queued.source,
						viewCard,
					});
					this.#emit({ type: "message.created", message: msg });
				};

				if (action === "list" || action === "search") {
					const query = typeof args.query === "string" ? args.query.trim() : "";
					const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 12;
					const snap = await bridge.searchConnectors(query, { limit });
					if (shouldRenderCard && snap.items.length > 0) {
						const cardTitle =
							typeof args.card_title === "string" && args.card_title.trim()
								? args.card_title.trim()
								: query
									? `Plugins & Connectors · "${query}"`
									: undefined;
						emitConnectorCard(snap.items.slice(0, 8), cardTitle, query);
					}
					return JSON.stringify({
						query: snap.query,
						connectedCount: snap.connectedCount,
						installedPluginCount: snap.installedPluginCount,
						marketplaceCount: snap.marketplaceCount,
						cardDisplayed: !queued.groupId && shouldRenderCard && snap.items.length > 0,
						items: snap.items,
					});
				}

				if (action === "propose_mcp") {
					const name = typeof args.id === "string" ? args.id.trim() : "";
					if (!name) throw new Error("id (MCP server name) is required for propose_mcp.");
					const transport: "http" | "sse" | "stdio" =
						args.transport === "http" || args.transport === "sse" || args.transport === "stdio"
							? args.transport
							: typeof args.url === "string" && args.url.trim()
								? "http"
								: "stdio";
					const url = typeof args.url === "string" ? args.url.trim() : undefined;
					const command = typeof args.command === "string" ? args.command.trim() : undefined;
					const mcpArgs = Array.isArray(args.args)
						? args.args.filter((v): v is string => typeof v === "string")
						: undefined;
					const proposed: BotConnectorItem = {
						itemType: "mcp",
						id: name,
						name,
						description:
							(typeof args.description === "string" && args.description.trim()) ||
							url ||
							command ||
							`${transport.toUpperCase()} MCP`,
						installed: false,
						enabled: false,
						status: "disconnected",
						transport,
						target: url || command,
						proposedMcp: { name, transport, url, command, args: mcpArgs },
					};
					emitConnectorCard(
						[proposed],
						typeof args.card_title === "string" && args.card_title.trim() ? args.card_title.trim() : undefined,
					);
					return JSON.stringify({
						ok: true,
						cardDisplayed: !queued.groupId,
						message: queued.groupId
							? `Proposed MCP connector "${name}" (interactive bind cards are only rendered in direct bot chats).`
							: `Rendered an interactive bind card for MCP connector "${name}" so the user can connect it with one click.`,
					});
				}

				const id = typeof args.id === "string" ? args.id.trim() : "";
				if (!id) throw new Error(`id is required for omp_plugins action="${action}".`);
				const inferredType: "plugin" | "mcp" =
					args.item_type === "plugin" || args.item_type === "mcp"
						? args.item_type
						: action === "install" || action === "uninstall" || action === "upgrade"
							? "plugin"
							: action === "add_mcp" ||
									action === "remove_mcp" ||
									action === "connect" ||
									action === "disconnect" ||
									action === "reconnect" ||
									action === "reauth" ||
									action === "test"
								? "mcp"
								: id.includes("@")
									? "plugin"
									: "mcp";
				const result = await bridge.runConnectorAction({
					itemType: inferredType,
					action: action as BotConnectorActionInput["action"],
					id,
					marketplace: typeof args.marketplace === "string" ? args.marketplace : undefined,
					mcpConfig:
						action === "add_mcp"
							? {
									type:
										args.transport === "http" || args.transport === "sse" || args.transport === "stdio"
											? args.transport
											: undefined,
									url: typeof args.url === "string" ? args.url : undefined,
									command: typeof args.command === "string" ? args.command : undefined,
									args: Array.isArray(args.args)
										? args.args.filter((v): v is string => typeof v === "string")
										: undefined,
								}
							: undefined,
				});
				if (shouldRenderCard && result.item) {
					emitConnectorCard([result.item]);
				}
				return JSON.stringify(result);
			}
			case "omp_models": {
				const action =
					args.action === "providers" || args.action === "roles" || args.action === "usage" ? args.action : "list";
				const bridge = this.#createOmpBridge(activeSidecar, bot.id);
				const data = await bridge.queryModels(action);
				return JSON.stringify(data);
			}
			case "omp_usage": {
				const view = typeof args.view === "string" ? args.view.trim() : "overview";
				const days = typeof args.days === "number" && Number.isFinite(args.days) ? args.days : undefined;
				const bridge = this.#createOmpBridge(activeSidecar, bot.id);
				const data = await bridge.queryUsageStats(view, days);
				return JSON.stringify(data);
			}
			case "omp_memory": {
				const action =
					args.action === "report" || args.action === "skills" || args.action === "edit"
						? args.action
						: "overview";
				const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
				const bridge = this.#createOmpBridge(activeSidecar, bot.id);
				const data = await bridge.queryMemory(action, {
					cwd,
					...(action === "edit" && isRecord(args.edit) ? { edit: args.edit as never } : {}),
				});
				return JSON.stringify(data);
			}
			case "omp_sessions": {
				const action = args.action === "search" || args.action === "read" ? args.action : "list";
				const bridge = this.#createOmpBridge(activeSidecar, bot.id);
				const data = await bridge.querySessions(action, {
					query: typeof args.query === "string" ? args.query : undefined,
					cwd: typeof args.cwd === "string" ? args.cwd : undefined,
					sessionPath: typeof args.session_path === "string" ? args.session_path : undefined,
					limit: typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined,
				});
				return JSON.stringify(data);
			}
			case "workspace_exec_bg": {
				const command = typeof args.command === "string" ? args.command.trim() : "";
				if (!command) throw new Error("command is required.");
				const activeCount = [...this.#bgProcesses.values()].filter(p => p.botId === bot.id && p.running).length;
				if (activeCount >= MAX_BG_PROCESSES_PER_BOT) {
					throw new Error(`Background process limit (${MAX_BG_PROCESSES_PER_BOT}) reached for this bot.`);
				}
				const cwd = this.#botWorkDir(bot);
				mkdirSync(cwd, { recursive: true });
				const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
				const shellArgs = process.platform === "win32" ? ["/c", command] : ["-lc", command];
				const child = spawn(shell, shellArgs, {
					cwd,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});
				const processId = `bg-${randomUUID().slice(0, 8)}`;
				const record: LocalBgProcess = {
					id: processId,
					botId: bot.id,
					command,
					child,
					running: true,
					exitCode: null,
					output: "",
					startedAt: Date.now(),
					endedAt: null,
				};
				const append = (chunk: Buffer | string) => {
					const combined = record.output + chunk.toString();
					record.output = combined.length > MAX_BG_OUTPUT_CHARS ? combined.slice(-MAX_BG_OUTPUT_CHARS) : combined;
				};
				child.stdout?.on("data", append);
				child.stderr?.on("data", append);
				child.on("close", code => {
					record.running = false;
					record.exitCode = code ?? 0;
					record.endedAt = Date.now();
				});
				child.on("error", err => {
					record.running = false;
					record.exitCode = 1;
					record.endedAt = Date.now();
					append(`\n[error] ${err.message}`);
				});
				this.#bgProcesses.set(processId, record);
				this.#recordAudit(bot.id, "workspace_exec_bg", "info", command.slice(0, 400), queued.run.id);
				return JSON.stringify({ processId, pid: child.pid ?? null, status: "running" });
			}
			case "workspace_exec_status": {
				const processId = typeof args.processId === "string" ? args.processId.trim() : "";
				const record = this.#bgProcesses.get(processId);
				if (!record || record.botId !== bot.id) {
					throw new Error(`Background process '${processId}' not found.`);
				}
				const payload = {
					processId: record.id,
					pid: record.child.pid ?? null,
					running: record.running,
					exitCode: record.exitCode,
					output: record.output,
				};
				if (!record.running) this.#bgProcesses.delete(processId);
				return JSON.stringify(payload);
			}
			case "check_back": {
				const note = typeof args.note === "string" ? args.note.trim() : "";
				if (!note) throw new Error("note is required for check_back.");
				const now = Date.now();
				let fireAt: number;
				if (typeof args.when === "string" && args.when.trim()) {
					const parsed = Date.parse(args.when.trim());
					if (!Number.isFinite(parsed) || parsed <= now) {
						throw new Error("when must be a valid future ISO timestamp.");
					}
					fireAt = parsed;
				} else {
					const mins =
						typeof args.in_minutes === "number" && Number.isFinite(args.in_minutes) ? args.in_minutes : 15;
					if (mins < MIN_CHECK_BACK_MINUTES || mins > MAX_CHECK_BACK_MINUTES) {
						throw new Error(
							`in_minutes must be between ${MIN_CHECK_BACK_MINUTES} and ${MAX_CHECK_BACK_MINUTES}.`,
						);
					}
					fireAt = now + Math.round(mins * 60_000);
				}
				const cb = this.#store.createCheckBack(bot.id, note, fireAt);
				this.#recordAudit(
					bot.id,
					"bot.check_back",
					"info",
					`${new Date(fireAt).toISOString()}: ${note}`,
					queued.run.id,
				);
				return JSON.stringify({ id: cb.id, fireAt: new Date(cb.fireAt).toISOString(), status: cb.status });
			}
			case "note_bot": {
				const target = this.#resolveBot(typeof args.to === "string" ? args.to : "");
				const note = typeof args.note === "string" ? args.note.trim() : "";
				if (!note) throw new Error("Note cannot be empty.");
				await this.#memory.remember("bot", target.id, `[Note from ${bot.name}] ${note}`, bot.name);
				return `Note saved for ${target.name}.`;
			}
			case "delegate_work": {
				runTimer?.pause();
				let entry: ActiveDelegationEntry | undefined;
				let result: string;
				try {
					entry = await this.#startDelegation(bot, queued, args, "sync");
					this.#addWaitEdge(bot.id, entry.toBotId);
					result = await entry.promise;
				} finally {
					if (entry) this.#removeWaitEdge(bot.id, entry.toBotId);
					runTimer?.resume();
				}
				if (args.deliver_to === "user" && !runTimer?.isStale()) {
					if (queued.groupId && this.#store.getGroup(queued.groupId)) {
						const groupMsg = this.#store.addGroupMessage(
							queued.groupId,
							"bot",
							entry.toBotId,
							result || "(completed)",
							[],
							"visible",
							queued.run.id,
						);
						this.#emit({ type: "group.message.created", message: groupMsg });
					} else {
						const userMsg = this.#store.addMessage(bot.id, "assistant", result || "(completed)", queued.run.id, {
							source: "handoff",
							senderBotId: entry.toBotId,
							workRef: entry.workRef,
						});
						this.#emit({ type: "message.created", message: userMsg });
					}
				}
				return `[#${entry.workRef} from ${entry.toBotName}]: ${result || "(completed with empty response)"}`;
			}
			case "dispatch_work": {
				const entry = await this.#startDelegation(bot, queued, args, "async");
				return JSON.stringify({
					workRef: entry.workRef,
					delegationId: entry.id,
					to: entry.toBotName,
					status: "running",
				});
			}
			case "wait_work": {
				const rawRefs = Array.isArray(args.work_refs) ? args.work_refs : [];
				const refs = rawRefs
					.filter((item): item is string => typeof item === "string")
					.map(ref => ref.trim().replace(/^#/, ""));
				if (refs.length === 0) throw new Error("work_refs must contain at least one work reference.");
				type WaitItemResult = {
					workRef: string;
					to?: string;
					state: string;
					result?: string;
					question?: string;
				};
				const resultsByRef = new Map<string, WaitItemResult>();
				const activeEntries: ActiveDelegationEntry[] = [];
				let immediateAskBack = false;
				for (const ref of refs) {
					const entry = this.#activeDelegations.get(ref);
					if (!entry) {
						const stored = this.#store.listDelegations(200).find(d => d.workRef === ref);
						resultsByRef.set(
							ref,
							stored
								? { workRef: stored.workRef, state: stored.state, result: stored.result ?? "" }
								: { workRef: ref, state: "missing", result: "Delegation not found." },
						);
						continue;
					}
					if (entry.askBackWaiter) {
						immediateAskBack = true;
						resultsByRef.set(ref, {
							workRef: entry.workRef,
							to: entry.toBotName,
							state: "waiting",
							question: entry.askBackWaiter.question,
						});
						continue;
					}
					if (wouldCreateWaitCycle(this.#waitingOnBots, bot.id, entry.toBotId)) {
						resultsByRef.set(ref, {
							workRef: entry.workRef,
							to: entry.toBotName,
							state: "failed",
							result: `Wait cycle detected: ${entry.toBotName} is already waiting on ${bot.name}.`,
						});
						continue;
					}
					activeEntries.push(entry);
				}
				if (immediateAskBack) {
					for (const entry of activeEntries) {
						resultsByRef.set(entry.workRef, {
							workRef: entry.workRef,
							to: entry.toBotName,
							state: "running",
						});
					}
					return JSON.stringify({ results: refs.map(ref => resultsByRef.get(ref)!) });
				}
				if (activeEntries.length > 0) {
					runTimer?.pause();
					const waitTargets = new Set<string>();
					for (const entry of activeEntries) {
						this.#addWaitEdge(bot.id, entry.toBotId);
						waitTargets.add(entry.toBotId);
					}
					const anyAskBack = Promise.withResolvers<void>();
					const cleanups: Array<() => void> = [];
					try {
						const allDone = Promise.all(
							activeEntries.map(async entry => {
								const onAskBack = (question: string) => {
									if (!resultsByRef.has(entry.workRef)) {
										resultsByRef.set(entry.workRef, {
											workRef: entry.workRef,
											to: entry.toBotName,
											state: "waiting",
											question,
										});
									}
									anyAskBack.resolve();
								};
								entry.askBackListeners.add(onAskBack);
								cleanups.push(() => entry.askBackListeners.delete(onAskBack));
								try {
									const result = await entry.promise;
									resultsByRef.set(entry.workRef, {
										workRef: entry.workRef,
										to: entry.toBotName,
										state: "done",
										result,
									});
								} catch (error) {
									resultsByRef.set(entry.workRef, {
										workRef: entry.workRef,
										to: entry.toBotName,
										state: entry.cancelled ? "cancelled" : "failed",
										result: error instanceof Error ? error.message : String(error),
									});
								}
							}),
						);
						await Promise.race([allDone, anyAskBack.promise]);
						for (const entry of activeEntries) {
							if (!resultsByRef.has(entry.workRef)) {
								resultsByRef.set(entry.workRef, {
									workRef: entry.workRef,
									to: entry.toBotName,
									state: entry.askBackWaiter ? "waiting" : "running",
									...(entry.askBackWaiter ? { question: entry.askBackWaiter.question } : {}),
								});
							}
						}
					} finally {
						for (const fn of cleanups) fn();
						for (const targetBotId of waitTargets) this.#removeWaitEdge(bot.id, targetBotId);
						runTimer?.resume();
					}
				}
				return JSON.stringify({ results: refs.map(ref => resultsByRef.get(ref)!) });
			}
			case "ask_back": {
				const question = typeof args.question === "string" ? args.question.trim() : "";
				if (!question) throw new Error("question is required for ask_back.");
				const entry = this.#delegationByWorkerRunId.get(queued.run.id);
				if (!entry) throw new Error("ask_back can only be called during a delegated task.");
				if (entry.mode === "sync") {
					throw new Error(
						"ask_back is only available for async dispatch_work tasks; proceed with best-effort assumptions or explain what is missing in your reply.",
					);
				}
				if (entry.askBackWaiter) {
					throw new Error("A previous ask_back question is already pending for this task.");
				}
				const waiter = Promise.withResolvers<string>();
				const timer = setTimeout(() => {
					if (entry.askBackWaiter?.resolve === waiter.resolve) {
						entry.askBackWaiter = undefined;
						waiter.reject(new Error("Timed out waiting for answer_work."));
					}
				}, 10 * 60_000);
				timer.unref?.();
				entry.askBackWaiter = { question, resolve: waiter.resolve, reject: waiter.reject, timer };
				const waiting = this.#store.updateDelegation(entry.id, { state: "waiting", result: question });
				if (waiting) this.#emit({ type: "delegation.updated", delegation: waiting });
				for (const listener of [...entry.askBackListeners]) listener(question);
				runTimer?.pause();
				let answer: string;
				try {
					answer = await waiter.promise;
				} catch (error) {
					if (!entry.cancelled && !runTimer?.isStale() && !this.#disposed) {
						const resumed = this.#store.updateDelegation(entry.id, { state: "running", result: null });
						if (resumed) this.#emit({ type: "delegation.updated", delegation: resumed });
					}
					throw error;
				} finally {
					clearTimeout(timer);
					if (entry.askBackWaiter?.resolve === waiter.resolve) {
						entry.askBackWaiter = undefined;
					}
					runTimer?.resume();
				}
				if (!entry.cancelled && !runTimer?.isStale() && !this.#disposed) {
					const resumed = this.#store.updateDelegation(entry.id, { state: "running", result: null });
					if (resumed) this.#emit({ type: "delegation.updated", delegation: resumed });
				}
				return `[Answer for #${entry.workRef}]: ${answer}`;
			}
			case "answer_work": {
				const ref = typeof args.work_ref === "string" ? args.work_ref.trim().replace(/^#/, "") : "";
				const answer = typeof args.answer === "string" ? args.answer.trim() : "";
				if (!ref || !answer) throw new Error("work_ref and answer are required.");
				const entry = this.#activeDelegations.get(ref);
				if (!entry?.askBackWaiter) throw new Error(`No waiting ask_back found for #${ref}.`);
				const waiter = entry.askBackWaiter;
				entry.askBackWaiter = undefined;
				clearTimeout(waiter.timer);
				waiter.resolve(answer);
				return `Answered #${ref}.`;
			}
			case "cancel_work": {
				const ref = typeof args.work_ref === "string" ? args.work_ref.trim().replace(/^#/, "") : "";
				if (!ref) throw new Error("work_ref is required.");
				const entry = this.#activeDelegations.get(ref);
				if (!entry) throw new Error(`Active delegation #${ref} not found.`);
				entry.cancelled = true;
				if (entry.askBackWaiter) {
					clearTimeout(entry.askBackWaiter.timer);
					entry.askBackWaiter.reject(new Error("Delegation cancelled."));
					entry.askBackWaiter = undefined;
				}
				await this.cancelRun(entry.runId);
				const cancelled = this.#store.updateDelegation(entry.id, { state: "cancelled", result: "Cancelled" });
				if (cancelled) this.#emit({ type: "delegation.updated", delegation: cancelled });
				return `Cancelled #${ref}.`;
			}
			case "create_bot": {
				if (!bot.isMain) throw new Error("Only the Main Bot (Chief) can create bots.");
				const name = typeof args.name === "string" ? args.name.trim() : "";
				const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
				if (!name || !instructions) throw new Error("name and instructions are required.");
				const created = this.createBot({
					name,
					role: typeof args.role === "string" ? args.role : undefined,
					instructions,
					model: typeof args.model === "string" ? args.model : bot.model,
					avatarShape: typeof args.avatarShape === "string" ? args.avatarShape : undefined,
					avatarColor: typeof args.avatarColor === "string" ? args.avatarColor : undefined,
					approvalMode:
						args.approvalMode === "inherit" ||
						args.approvalMode === "smart-auto" ||
						args.approvalMode === "ask" ||
						args.approvalMode === "workspace-auto" ||
						args.approvalMode === "full-auto"
							? (args.approvalMode as BotApprovalMode)
							: "inherit",
				});
				const checkIn = this.#store.addMessage(
					created.id,
					"assistant",
					buildSubBotCheckInMessage(created, bot.name),
					null,
					{ source: "handoff", senderBotId: bot.id },
				);
				this.#emit({ type: "message.created", message: checkIn });
				return JSON.stringify({ bot: created });
			}
			case "update_bot": {
				const target = this.#resolveBot(typeof args.bot === "string" ? args.bot : bot.id);
				if (!bot.isMain && target.id !== bot.id) throw new Error("Only Chief can edit other bots.");
				const updated = this.updateBot(target.id, {
					...(typeof args.name === "string" ? { name: args.name } : {}),
					...(typeof args.role === "string" ? { role: args.role } : {}),
					...(typeof args.instructions === "string" ? { instructions: args.instructions } : {}),
					...(typeof args.model === "string" ? { model: args.model } : {}),
					...(args.approvalMode === "inherit" ||
					args.approvalMode === "smart-auto" ||
					args.approvalMode === "ask" ||
					args.approvalMode === "workspace-auto" ||
					args.approvalMode === "full-auto"
						? { approvalMode: args.approvalMode as BotApprovalMode }
						: {}),
				});
				return JSON.stringify({ bot: updated });
			}
			case "create_group": {
				if (!bot.isMain) throw new Error("Only Chief can create groups.");
				const name = typeof args.name === "string" ? args.name.trim() : "";
				const rawMembers = Array.isArray(args.members) ? args.members : [];
				const memberIds = rawMembers
					.filter((item): item is string => typeof item === "string")
					.map(item => this.#resolveBot(item).id);
				if (!memberIds.includes(bot.id)) memberIds.unshift(bot.id);
				const group = this.createGroup({
					name: name || "Team Chat",
					memberIds,
					adminBotId: bot.id,
					notice: typeof args.notice === "string" ? args.notice : "",
					mode: args.mode === "everyone" ? "everyone" : "admin",
				});
				return JSON.stringify({ group });
			}
			case "post_to_group": {
				if (!bot.isMain) throw new Error("Only Chief can post to groups externally.");
				const groupName = typeof args.group === "string" ? args.group.trim() : "";
				const group = this.#store
					.listGroups()
					.find(g => g.id === groupName || g.name.toLowerCase() === groupName.toLowerCase());
				if (!group) throw new Error("Group not found.");
				const content = typeof args.content === "string" ? args.content.trim() : "";
				if (!content) throw new Error("Content is required.");
				const msg = this.#store.addGroupMessage(
					group.id,
					"bot",
					bot.id,
					content,
					[],
					args.intent === "request" ? "call" : "visible",
					queued.run.id,
				);
				this.#emit({ type: "group.message.created", message: msg });
				return `Posted to group ${group.name}.`;
			}
			case "stop_bot": {
				if (!bot.isMain) throw new Error("Only Chief can stop other bots.");
				const target = this.#resolveBot(typeof args.bot === "string" ? args.bot : "");
				await this.#cancelActiveRunForBot(target.id);
				this.#cancelQueued(target.id);
				return `Stopped ${target.name}.`;
			}
			default:
				throw new Error(`Unknown host tool: ${request.toolName}`);
		}
	}

	async #startDelegation(
		bot: BotProfile,
		queued: QueuedRun,
		args: Record<string, unknown>,
		mode: "sync" | "async",
	): Promise<ActiveDelegationEntry> {
		const requestId = typeof args.request_id === "string" ? args.request_id.trim() : "";
		const reqKey = requestId ? `${queued.rootKey}:${bot.id}:${requestId}` : "";
		if (reqKey) {
			const existing = this.#delegationByRequestId.get(reqKey);
			if (existing) return await existing;
		}
		const init = Promise.withResolvers<ActiveDelegationEntry>();
		init.promise.catch(() => {});
		if (reqKey) {
			this.#delegationByRequestId.set(reqKey, init.promise);
			init.promise.catch(() => {
				if (this.#delegationByRequestId.get(reqKey) === init.promise) {
					this.#delegationByRequestId.delete(reqKey);
				}
			});
		}
		try {
			const target = this.#resolveBot(typeof args.to === "string" ? args.to : "");
			if (target.id === bot.id) throw new Error("A bot cannot delegate work to itself.");
			const goal = typeof args.goal === "string" ? args.goal.trim() : "";
			if (!goal) throw new Error("Delegation goal is required.");
			if (queued.depth >= MAX_DELEGATION_DEPTH) {
				throw new Error("Maximum delegation depth reached; complete or answer directly.");
			}
			if (queued.ancestors.includes(target.id)) {
				throw new Error(`Wait cycle detected: ${target.name} is already an active ancestor in this request.`);
			}
			if (mode === "sync" && wouldCreateWaitCycle(this.#waitingOnBots, bot.id, target.id)) {
				throw new Error(`Wait cycle detected: ${target.name} is already waiting on ${bot.name}.`);
			}
			const count = (this.#rootDelegationCounts.get(queued.rootKey) ?? 0) + 1;
			if (count > MAX_DELEGATIONS_PER_ROOT) {
				throw new Error("Delegation budget exhausted for this request.");
			}
			this.#rootDelegationCounts.set(queued.rootKey, count);
			this.#delegatedRuns.add(queued.run.id);

			const summary = typeof args.summary === "string" ? args.summary.trim().slice(0, 120) : undefined;
			const delegation = this.#store.createDelegation(bot.id, target.id, goal, summary, queued.groupId);
			this.#emit({ type: "delegation.updated", delegation });
			const runningDelegation = this.#store.updateDelegation(delegation.id, { state: "running" });
			if (runningDelegation) this.#emit({ type: "delegation.updated", delegation: runningDelegation });

			const handoffPrompt = `[Delegated Work #${delegation.workRef} from ${bot.name}]\n${goal}`;
			// Record the incoming delegated task visibly inside the sub-bot's own thread
			// so the user immediately sees what task this sub-bot received and acknowledged.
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
			this.#emit({ type: "message.created", message: incomingTaskMsg });
			let workerRunId = "";
			let workerPromise: Promise<string>;
			try {
				const enqueued = await this.#enqueue(target.id, handoffPrompt, "message", null, "queue", {
					source: "handoff",
					routineName: null,
					groupId: null,
					workRef: delegation.workRef,
					depth: queued.depth + 1,
					rootKey: queued.rootKey,
					ancestors: [...queued.ancestors, target.id],
				});
				workerRunId = enqueued.run.id;
				workerPromise = enqueued.promise;
			} catch (error) {
				const failed = this.#store.updateDelegation(delegation.id, {
					state: "failed",
					result: error instanceof Error ? error.message : String(error),
				});
				if (failed) this.#emit({ type: "delegation.updated", delegation: failed });
				throw error;
			}

			const entry: ActiveDelegationEntry = {
				id: delegation.id,
				workRef: delegation.workRef,
				fromBotId: bot.id,
				fromRunId: queued.run.id,
				toBotId: target.id,
				toBotName: target.name,
				runId: workerRunId,
				mode,
				promise: Promise.resolve(""),
				cancelled: false,
				askBackListeners: new Set(),
			};

			const clearAskBack = (reason: string) => {
				if (!entry.askBackWaiter) return;
				const waiter = entry.askBackWaiter;
				entry.askBackWaiter = undefined;
				clearTimeout(waiter.timer);
				waiter.reject(new Error(reason));
			};

			let settled = false;
			const tracked = workerPromise.then(
				result => {
					settled = true;
					clearAskBack("Delegation finished.");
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
						if (done) this.#emit({ type: "delegation.updated", delegation: done });
					}
					this.#activeDelegations.delete(entry.workRef);
					this.#delegationByWorkerRunId.delete(workerRunId);
					return result;
				},
				error => {
					settled = true;
					clearAskBack(error instanceof Error ? error.message : String(error));
					if (
						!entry.cancelled &&
						!this.#disposed &&
						this.#store.getBot(entry.fromBotId) &&
						this.#store.getBot(entry.toBotId)
					) {
						const failed = this.#store.updateDelegation(delegation.id, {
							state: "failed",
							result: error instanceof Error ? error.message : String(error),
						});
						if (failed) this.#emit({ type: "delegation.updated", delegation: failed });
					}
					this.#activeDelegations.delete(entry.workRef);
					this.#delegationByWorkerRunId.delete(workerRunId);
					throw error;
				},
			);
			tracked.catch(() => {});
			entry.promise = tracked;

			if (!settled) {
				this.#activeDelegations.set(entry.workRef, entry);
				this.#delegationByWorkerRunId.set(workerRunId, entry);
			}
			if (this.#disposed || this.#cancelledRuns.has(queued.run.id)) {
				this.#markWorkerDelegationCancelled(workerRunId);
				void this.cancelRun(workerRunId);
			}
			init.resolve(entry);
			return entry;
		} catch (error) {
			init.reject(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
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

	async #cancelActiveRunForBot(botId: string): Promise<void> {
		const runId = this.#active.get(botId)?.runId ?? this.#currentRunIdByBot.get(botId);
		if (runId) await this.cancelRun(runId);
	}

	#failRunningToolSteps(runId: string): void {
		const failedSteps = this.#store.failRunningToolStepsForRun(runId);
		for (const step of failedSteps) {
			this.#emit({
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
			this.#store.deleteQueuedRun(item.run.id);
			this.#markWorkerDelegationCancelled(item.run.id);
			this.#decrementRootRuns(item.rootKey);
			const cancelled = this.#store.updateRun(item.run.id, { state: "cancelled", endedAt: Date.now() });
			if (cancelled) {
				this.#denyPendingApprovals(cancelled.id);
				this.#emit({ type: "run.updated", run: cancelled });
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
					this.#store.deleteQueuedRun(item.run.id);
					this.#markWorkerDelegationCancelled(item.run.id);
					this.#decrementRootRuns(item.rootKey);
					const cancelled = this.#store.updateRun(item.run.id, { state: "cancelled", endedAt: Date.now() });
					if (cancelled) {
						this.#denyPendingApprovals(cancelled.id);
						this.#emit({ type: "run.updated", run: cancelled });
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
		for (const key of this.#delegationByRequestId.keys()) {
			if (key.startsWith(`${rootKey}:`)) this.#delegationByRequestId.delete(key);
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
		if (workerDelegation.askBackWaiter) {
			clearTimeout(workerDelegation.askBackWaiter.timer);
			workerDelegation.askBackWaiter.reject(new Error("Run cancelled."));
			workerDelegation.askBackWaiter = undefined;
		}
		if (emitEvent && !this.#disposed) {
			const cancelledDel = this.#store.updateDelegation(workerDelegation.id, {
				state: "cancelled",
				result: "Cancelled",
			});
			if (cancelledDel) this.#emit({ type: "delegation.updated", delegation: cancelledDel });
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
		this.#emit({ type: "approval.resolved", approval });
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
		for (const approval of this.#store.listPendingApprovals(runId)) {
			this.#settleApproval(approval.id, false);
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
		this.#emit({ type: "audit.created", entry });
	}
}
