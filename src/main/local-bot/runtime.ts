import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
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
import {
	appendConnectorNote,
	buildConnectorUpdateNote,
	formatConnectorNotesBlock,
} from "../../shared/bot-core/connector-notes";
import { ConnectorOAuthTracker, isOAuthInputRequest } from "../../shared/bot-core/connector-oauth";
import { type ConnectorCardPayload, runOmpPluginsToolAction } from "../../shared/bot-core/connector-tools";
import {
	type BotMemoryScopeRef,
	extractComplexRunTakeaway,
	formatLiveMemoryContext,
} from "../../shared/bot-core/memory-db";
import {
	buildSubBotCheckInMessage,
	formatToolPreview,
	isPassReply,
	isRecord,
	isTrivialToolPreamble,
	PUNCTUATION_ONLY_RE,
	parseQualifiedModel,
	runWithConcurrency,
	startOfTodayMs,
	textFromMessage,
} from "../../shared/bot-core/message-utils";
import { OmpEcosystemBridge } from "../../shared/bot-core/omp-bridge";
import { redactBotSecrets } from "../../shared/bot-core/secrets";
import { validateAndFormatBotSkill } from "../../shared/bot-core/skill-tool";
import {
	isReadOnlyHostToolCall,
	isReadOnlyMemoryApproval,
	isReadOnlyPluginsApproval,
	parseBotConfigToolArgs,
	parseCreateBotToolArgs,
} from "../../shared/bot-core/team-tools";
import { BotRunUsageAccumulator, extractSessionStatsSample, isHeartbeatNoopReply } from "../../shared/bot-core/usage";
import { parseGroupMentions } from "../../shared/bot-mentions";
import type {
	BotActMode,
	BotApproval,
	BotApprovalState,
	BotAttachment,
	BotAuditEntry,
	BotBootstrapSnapshot,
	BotComputer,
	BotComputerTakeover,
	BotConnectorActionInput,
	BotConnectorActionResult,
	BotConnectorSnapshot,
	BotContainerStats,
	BotEvent,
	BotFileEntry,
	BotFileWatch,
	BotGroup,
	BotGroupMessage,
	BotLogEntry,
	BotMemoryItem,
	BotMemoryKind,
	BotMemoryScope,
	BotMessageSearchHit,
	BotMigrationBundle,
	BotMigrationExportOptions,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotSkillItem,
	BotViewCard,
	BotWorkspaceSettings,
	CreateBotFileWatchInput,
	CreateBotInput,
	CreateBotMemoryInput,
	CreateGroupInput,
	CreateRoutineInput,
	UpdateBotFileWatchInput,
	UpdateBotInput,
	UpdateBotMemoryInput,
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
import { timeoutForCommand } from "../../shared/rpc-client";
import {
	type AgentSessionEvent,
	BLOCKING_UI_METHODS,
	type ExtensionUIRequest,
	type HostToolCallRequest,
	type ImageContent,
	type RpcCommand,
	type RpcMcpServerInput,
	type RpcResponse,
	type SidecarStatus,
	type SidecarStatusPayload,
} from "../../shared/rpc-types";
import { nextFireAfter, validateRoutineSchedule } from "../../shared/schedule";
import { agentDir as resolveAgentDir } from "../agent-paths";
import { LocalBotFileWatcher } from "./file-watcher";
import { buildLocalMigrationBundle } from "./migration-export";
import { botHostToolDefinitions, buildBotIdentityPrompt, wrapRoutinePrompt } from "./prompts";
import type { LocalBotStore } from "./store";

const execFileAsync = promisify(execFile);

function parseRawMcpServerEntry(rawJson: string, name: string): RpcMcpServerInput | null {
	try {
		const parsed = JSON.parse(rawJson) as unknown;
		if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return null;
		const entry = parsed.mcpServers[name];
		if (!isRecord(entry)) return null;
		const url = typeof entry.url === "string" && entry.url.trim() ? entry.url.trim() : undefined;
		const command = typeof entry.command === "string" && entry.command.trim() ? entry.command.trim() : undefined;
		const rawType = entry.type ?? entry.transport;
		const transport: "stdio" | "http" | "sse" =
			rawType === "stdio" || rawType === "http" || rawType === "sse"
				? rawType
				: command && !url
					? "stdio"
					: url
						? "http"
						: "stdio";
		const timeoutVal =
			typeof entry.timeoutMs === "number" && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
				? Math.round(entry.timeoutMs)
				: typeof entry.timeout === "number" && Number.isFinite(entry.timeout) && entry.timeout > 0
					? Math.round(entry.timeout)
					: undefined;
		const platforms = Array.isArray(entry.platforms)
			? entry.platforms
					.filter((item): item is string => typeof item === "string")
					.map(item => item.trim())
					.filter(Boolean)
			: undefined;
		if (transport === "http" || transport === "sse") {
			if (!url) return null;
			const headers: Record<string, string> = {};
			if (isRecord(entry.headers)) {
				for (const [k, v] of Object.entries(entry.headers)) {
					if (typeof v === "string") headers[k] = v;
				}
			}
			return {
				transport,
				url,
				...(Object.keys(headers).length > 0 ? { headers } : {}),
				...(timeoutVal !== undefined ? { timeoutMs: timeoutVal } : {}),
				...(platforms && platforms.length > 0 ? { platforms } : {}),
			};
		}
		if (!command) return null;
		const args = Array.isArray(entry.args)
			? entry.args.filter((item): item is string => typeof item === "string")
			: undefined;
		const env: Record<string, string> = {};
		if (isRecord(entry.env)) {
			for (const [k, v] of Object.entries(entry.env)) {
				if (typeof v === "string") env[k] = v;
			}
		}
		return {
			transport: "stdio",
			command,
			...(args && args.length > 0 ? { args } : {}),
			...(Object.keys(env).length > 0 ? { env } : {}),
			...(timeoutVal !== undefined ? { timeoutMs: timeoutVal } : {}),
			...(platforms && platforms.length > 0 ? { platforms } : {}),
		};
	} catch {
		return null;
	}
}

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
	"omp_models",
	"omp_usage",
	"omp_sessions",
	"create_group",
	"post_to_group",
	"configure_self",
	"update_bot",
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
	deliverTo: "me" | "user";
	promise: Promise<string>;
	cancelled: boolean;
	askBackListeners: Set<{
		onAskBack: (question: string) => void;
		getInterruptibleEdges: () => Array<{ from: string; to: string }>;
	}>;
	askBackWaiter?: {
		question: string;
		resolve: (answer: string) => void;
		reject: (error: Error) => void;
		releaseEdge: () => void;
		timer: NodeJS.Timeout;
	};
}

function killBgProcess(child: ChildProcess): void {
	try {
		if (process.platform === "win32" && child.pid) {
			const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
			return;
		}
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

export interface LocalShellSpawnSpec {
	command: string;
	args: string[];
	detached: boolean;
	windowsVerbatimArguments?: boolean;
}

/**
 * Build shell spawn arguments consistently across `runShellPrecheck`, `runTerminal`,
 * and `workspace_exec_bg`. On Windows, passing `["/d", "/s", "/c", \`"${command}"\`]`
 * with `windowsVerbatimArguments: true` prevents Node/libuv from MSVCRT-escaping
 * embedded quotes (which `cmd.exe` does not unescape) and skips AutoRun scripts.
 */
export function buildLocalShellSpawnSpec(
	command: string,
	options?: {
		loginShell?: boolean;
		platform?: NodeJS.Platform;
		comSpec?: string;
	},
): LocalShellSpawnSpec {
	const platform = options?.platform ?? process.platform;
	if (platform === "win32") {
		const rawComSpec = options?.comSpec !== undefined ? options.comSpec : process.env.ComSpec;
		const comSpec = rawComSpec?.trim() || "cmd.exe";
		return {
			command: comSpec,
			args: ["/d", "/s", "/c", `"${command}"`],
			detached: false,
			windowsVerbatimArguments: true,
		};
	}
	return {
		command: "/bin/sh",
		args: [options?.loginShell ? "-lc" : "-c", command],
		detached: true,
	};
}

async function runShellPrecheck(
	command: string,
	cwd: string,
	timeoutMs = 15_000,
): Promise<{ ok: boolean; stdout: string }> {
	const spec = buildLocalShellSpawnSpec(command);
	const child = spawn(spec.command, spec.args, {
		cwd,
		detached: spec.detached,
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
		...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
	});
	const deferred = Promise.withResolvers<{ ok: boolean; stdout: string }>();
	let stdout = "";
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		killBgProcess(child);
	}, timeoutMs);
	timer.unref?.();
	child.stdout?.on("data", (chunk: Buffer | string) => {
		if (stdout.length < 64 * 1024) stdout += chunk.toString();
	});
	child.on("error", () => {
		clearTimeout(timer);
		deferred.resolve({ ok: false, stdout: "" });
	});
	child.on("close", code => {
		clearTimeout(timer);
		deferred.resolve({ ok: !timedOut && code === 0, stdout });
	});
	return await deferred.promise;
}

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

export interface LocalBotSidecar {
	readonly status: SidecarStatus;
	readonly pid?: number | null;
	readonly startedAt?: number | null;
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
	on(event: "stderr", listener: (text: string) => void): unknown;
	on(event: "sessionSettled", listener: () => void): unknown;
	off(event: "status", listener: (payload: SidecarStatusPayload) => void): unknown;
	off(event: "events", listener: (events: AgentSessionEvent[]) => void): unknown;
	off(event: "extensionUi", listener: (request: ExtensionUIRequest) => void): unknown;
	off(event: "hostToolCall", listener: (request: HostToolCallRequest) => void): unknown;
	off(event: "frame", listener: (frame: Record<string, unknown>) => void): unknown;
	off(event: "stderr", listener: (text: string) => void): unknown;
	off(event: "sessionSettled", listener: () => void): unknown;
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
	getProcessMetrics?: (pid: number) => { cpuPercent: number | null; memoryUsageMb: number | null } | null;
	runTimeoutMs?: number;
	idleSidecarTimeoutMs?: number;
	maxCachedSidecars?: number;
	maxConcurrentBoots?: number;
	maxDailyRoutineRuns?: number;
	maxRunRetries?: number;
	retryBaseDelayMs?: number;
}

interface QueuedRun {
	run: BotRun;
	prompt: string;
	images?: ImageContent[];
	attachments?: BotAttachment[];
	source: "chat" | "routine" | "manual" | "handoff";
	routineName: string | null;
	groupId: string | null;
	workRef?: string | null;
	suppressNoop?: boolean;
	modelOverride?: string | null;
	precheckCommand?: string | null;
	routineSnapshot?: BotRoutine | null;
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

const DEFAULT_MAX_CACHED_SIDECARS = 4;
const MAX_PARALLEL_GROUP_BOTS = 4;
const ROUTINE_CIRCUIT_BREAKER_THRESHOLD = 5;
const PRUNE_INTERVAL_MS = 24 * 60 * 60_000;

interface CachedSidecar {
	key: string;
	botId: string;
	cwd: string;
	overlayPath: string;
	currentScope: string;
	scopeSessions: Map<string, string>;
	sidecar: LocalBotSidecar;
	ready: Promise<void>;
	lastUsedAt: number;
	lastInjectedMemoryAt: number;
	injectedScopes: Set<string>;
	disposed: boolean;
}

function isTerminalRunState(state: BotRun["state"]): boolean {
	return state === "succeeded" || state === "failed" || state === "cancelled" || state === "skipped_overlap";
}

function resolveConfinedPath(root: string, relPath: string): string {
	if (/[\0\r\n]/.test(relPath)) {
		throw new Error("Path must remain inside the bot workspace.");
	}
	const cleaned = relPath.trim() === "" || relPath.trim() === "." ? "" : relPath.trim().replace(/^\/+/, "");
	const resolved = path.resolve(root, cleaned);
	const normalizedRoot = path.resolve(root);
	if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
		throw new Error("Path must remain inside the bot workspace.");
	}
	return resolved;
}

async function resolveConfinedRealPath(root: string, relPath: string, mode: "read" | "write"): Promise<string> {
	const target = resolveConfinedPath(root, relPath);
	const realRoot = await fs.realpath(root);
	const isInside = (candidate: string) => candidate === realRoot || candidate.startsWith(`${realRoot}${path.sep}`);
	if (mode === "read") {
		const realTarget = await fs.realpath(target);
		if (!isInside(realTarget)) {
			throw new Error("Path must remain inside the bot workspace.");
		}
		return realTarget;
	}
	// Write mode: forbid writing through any existing symlink along the path or at target itself.
	const relFromRoot = path.relative(path.resolve(root), target);
	if (relFromRoot) {
		const parts = relFromRoot.split(path.sep).filter(Boolean);
		let cursor = path.resolve(root);
		for (const segment of parts) {
			cursor = path.join(cursor, segment);
			try {
				const st = await fs.lstat(cursor);
				if (st.isSymbolicLink()) {
					throw new Error("Symlinks are not allowed inside the bot workspace.");
				}
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
				throw err;
			}
		}
	}
	// Verify nearest existing ancestor resolves inside realRoot.
	let ancestor = target;
	while (ancestor !== path.dirname(ancestor)) {
		try {
			const realAncestor = await fs.realpath(ancestor);
			if (!isInside(realAncestor)) {
				throw new Error("Path must remain inside the bot workspace.");
			}
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				ancestor = path.dirname(ancestor);
				continue;
			}
			throw err;
		}
	}
	return target;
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
	readonly #memoryRoot: string;
	readonly #createSidecar: LocalBotRuntimeDeps["createSidecar"];
	readonly #emit: (event: BotEvent) => void;
	readonly #ompEcosystem?: LocalBotOmpEcosystem;
	readonly #getProcessMetrics?: LocalBotRuntimeDeps["getProcessMetrics"];
	readonly #runTimeoutMs?: number;
	readonly #idleSidecarTimeoutMs: number;
	readonly #maxCachedSidecars: number;
	readonly #maxConcurrentBoots: number;
	readonly #maxDailyRoutineRuns: number;
	readonly #maxRunRetries: number;
	readonly #retryBaseDelayMs: number;
	readonly #queues = new Map<string, QueuedRun[]>();
	readonly #running = new Set<string>();
	readonly #currentRunIdByBot = new Map<string, string>();
	readonly #active = new Map<string, ActiveExecution>();
	readonly #sidecars = new Map<string, CachedSidecar>();
	readonly #activeRpcCounts = new Map<string, number>();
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
	readonly #bootGenerations = new Map<string, number>();
	readonly #bootingSidecars = new Set<LocalBotSidecar>();
	readonly #seededCatalogsState = { done: false };
	readonly #auditedCappedCheckBacks = new Set<string>();
	readonly #auditedCappedOnceRoutines = new Set<string>();
	readonly #activeGroupTurnsByGroup = new Map<string, Set<string>>();
	readonly #cancelledGroupTurns = new Set<string>();
	readonly #activeDelegations = new Map<string, ActiveDelegationEntry>();
	readonly #delegationByWorkerRunId = new Map<string, ActiveDelegationEntry>();
	readonly #delegationByRequestId = new Map<string, Promise<ActiveDelegationEntry>>();
	readonly #bgProcesses = new Map<string, LocalBgProcess>();
	readonly #runUsage = new Map<string, BotRunUsageAccumulator>();
	readonly #oauth = new ConnectorOAuthTracker<LocalBotSidecar>({
		sendUiResponse: (sidecar, response) => sidecar.sendSideChannel({ type: "extension_ui_response", ...response }),
		emit: event => this.#emit(event),
		openUrl: (_botId, url) => {
			if (this.#ompEcosystem?.openExternalUrl) {
				void Promise.resolve(this.#ompEcosystem.openExternalUrl(url)).catch(() => {});
			}
		},
		cancelReauth: async (botId, connectorId, transports) => {
			const sidecars = new Set(transports);
			const own = this.#findReadyBotSidecar(botId);
			if (own) sidecars.add(own.sidecar);
			await Promise.all(
				[...sidecars].map(sidecar =>
					sidecar.rpcClient?.command({ type: "mcp_reauth_cancel", name: connectorId }, 10_000).catch(() => null),
				),
			);
		},
	});
	readonly #pendingConnectorNotes = new Map<string, string[]>();
	readonly #fileWatcher: LocalBotFileWatcher;
	readonly #bootWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
	#activeBoots = 0;
	readonly #runExitSignals = new Map<string, PromiseWithResolvers<void>>();
	#lastPruneAt = 0;
	#schedulerTimer: NodeJS.Timeout | null = null;
	#disposed = false;

	constructor(deps: LocalBotRuntimeDeps) {
		this.#store = deps.store;
		this.#workRoot = deps.workRoot;
		this.#sessionRoot = deps.sessionRoot;
		this.#memoryRoot = deps.memoryRoot;
		this.#createSidecar = deps.createSidecar;
		this.#emit = deps.emit;
		this.#ompEcosystem = deps.ompEcosystem;
		this.#getProcessMetrics = deps.getProcessMetrics;
		this.#runTimeoutMs = deps.runTimeoutMs;
		this.#idleSidecarTimeoutMs = deps.idleSidecarTimeoutMs ?? DEFAULT_IDLE_SIDECAR_TIMEOUT_MS;
		this.#maxCachedSidecars = Math.max(1, deps.maxCachedSidecars ?? DEFAULT_MAX_CACHED_SIDECARS);
		this.#maxConcurrentBoots = Math.max(1, deps.maxConcurrentBoots ?? DEFAULT_MAX_CONCURRENT_BOOTS);
		this.#maxDailyRoutineRuns = Math.max(1, deps.maxDailyRoutineRuns ?? DEFAULT_MAX_DAILY_ROUTINE_RUNS);
		this.#maxRunRetries = Math.max(0, deps.maxRunRetries ?? BOT_RUN_MAX_RETRIES);
		this.#retryBaseDelayMs = Math.max(1, deps.retryBaseDelayMs ?? BOT_RUN_RETRY_BASE_MS);
		this.#fileWatcher = new LocalBotFileWatcher((watchConfig, changedPaths) => {
			void this.#handleFileWatchTrigger(watchConfig, changedPaths);
		});
		mkdirSync(this.#workRoot, { recursive: true });
		mkdirSync(this.#sessionRoot, { recursive: true });
	}

	get liveRunCount(): number {
		return this.#running.size;
	}

	init(): void {
		this.#store.ensureChiefBot(this.#workRoot);
		this.#migrateLegacyMemoryFiles();
		this.reconcile();
		this.startScheduler();
		this.#fileWatcher.sync(this.#store.listFileWatches());
	}

	async #handleFileWatchTrigger(watchConfig: BotFileWatch, changedPaths: string[]): Promise<void> {
		if (this.#disposed) return;
		const bot = this.#store.getBot(watchConfig.botId);
		if (!bot) return;
		const now = Date.now();
		if (this.#store.countBotRoutineRunsSince(bot.id, now - 24 * 60 * 60_000) >= this.#maxDailyRoutineRuns) {
			this.#recordAudit(
				bot.id,
				"file_watch.guardrail_cap",
				"deny",
				`Daily cap (${this.#maxDailyRoutineRuns}) reached for watch "${watchConfig.name}"`,
			);
			return;
		}
		this.#store.markFileWatchFired(watchConfig.id, now);
		const fileList = changedPaths.map(p => `- ${p}`).join("\n");
		const prompt = [
			`[File Watch Trigger: ${watchConfig.name}]`,
			watchConfig.promptTemplate,
			"",
			"Changed files:",
			fileList,
		].join("\n");
		try {
			const { run } = await this.#enqueue(bot.id, prompt, "routine", null, "skip", {
				source: "routine",
				routineName: `Watch: ${watchConfig.name}`,
				groupId: null,
				depth: 0,
				rootKey: randomUUID(),
			});
			// Only consume daily unattended quota when the run was not skipped due to overlap (#13).
			if (run.state !== "skipped_overlap") {
				this.#store.recordUnattendedExecution(
					`filewatch:${watchConfig.id}:${run.id}`,
					`filewatch:${watchConfig.id}`,
					bot.id,
					run.id,
					now,
				);
				this.#recordAudit(
					bot.id,
					"file_watch.fire",
					"info",
					`${watchConfig.name} (${changedPaths.length} files)`,
					run.id,
				);
			}
		} catch (error) {
			this.#recordLog(bot.id, "warn", `File watch "${watchConfig.name}" skipped: ${String(error)}`);
		}
	}

	listFileWatches(botId?: string): BotFileWatch[] {
		return this.#store.listFileWatches(botId);
	}

	createFileWatch(input: CreateBotFileWatchInput): BotFileWatch {
		const created = this.#store.createFileWatch(input);
		this.#fileWatcher.sync(this.#store.listFileWatches());
		this.#recordAudit(created.botId, "file_watch.create", "info", `${created.name}: ${created.watchPath}`);
		return created;
	}

	updateFileWatch(id: string, patch: UpdateBotFileWatchInput): BotFileWatch | null {
		const updated = this.#store.updateFileWatch(id, patch);
		if (updated) this.#fileWatcher.sync(this.#store.listFileWatches());
		return updated;
	}

	deleteFileWatch(id: string): { ok: boolean } {
		const ok = this.#store.deleteFileWatch(id);
		if (ok) this.#fileWatcher.sync(this.#store.listFileWatches());
		return { ok };
	}

	#migrateLegacyMemoryFiles(): void {
		if (this.#store.getSetting("migration.memories_md_v1")) return;
		const rows: Array<{ scope: BotMemoryScope; scopeId: string; content: string; author: string }> = [];
		for (const [dirName, scope] of [["bots", "bot"] as const, ["groups", "group"] as const]) {
			const baseDir = path.join(this.#memoryRoot, dirName);
			if (!existsSync(baseDir)) continue;
			try {
				for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
					if (!entry.isDirectory()) continue;
					const filePath = path.join(baseDir, entry.name, "MEMORY.md");
					if (!existsSync(filePath)) continue;
					const text = readFileSync(filePath, "utf8");
					for (const line of text.split(/\r?\n/)) {
						const trimmed = line.trim();
						if (!trimmed) continue;
						const byMatch = /\[by:\s*([^;\]]+)/i.exec(trimmed);
						rows.push({
							scope,
							scopeId: entry.name,
							content: trimmed,
							author: byMatch?.[1]?.trim() || "legacy",
						});
					}
				}
			} catch {
				// Best-effort legacy import.
			}
		}
		if (rows.length > 0) {
			this.#store.migrateLegacyMemoryRows(rows);
		}
		this.#store.setSetting("migration.memories_md_v1", "1");
	}

	#memoryScopes(botId: string, groupId: string | null): BotMemoryScopeRef[] {
		return [
			{ scope: "user", scopeId: "global" },
			{ scope: "team", scopeId: "global" },
			...(groupId ? [{ scope: "group" as const, scopeId: groupId }] : []),
			{ scope: "bot", scopeId: botId },
		];
	}

	listMemories(filter?: {
		scope?: BotMemoryScope;
		scopeId?: string;
		query?: string;
		limit?: number;
	}): BotMemoryItem[] {
		return this.#store.listMemories(filter);
	}

	addMemory(input: CreateBotMemoryInput): BotMemoryItem {
		const res = this.#store.addMemoryItem(input);
		const botId = input.scope === "bot" ? res.item.scopeId : (this.#store.listBots().find(b => b.isMain)?.id ?? "");
		this.#emit({
			type: "memory.updated",
			botId,
			count: res.count,
			scope: res.item.scope,
			scopeId: res.item.scopeId,
			revision: res.revision,
		});
		return res.item;
	}

	updateMemory(id: string, patch: UpdateBotMemoryInput): BotMemoryItem | null {
		const updated = this.#store.updateMemoryItem(id, patch);
		if (!updated) return null;
		const count = this.#store.listMemories({ scope: updated.scope, scopeId: updated.scopeId, limit: 500 }).length;
		const botId = updated.scope === "bot" ? updated.scopeId : (this.#store.listBots().find(b => b.isMain)?.id ?? "");
		this.#emit({
			type: "memory.updated",
			botId,
			count,
			scope: updated.scope,
			scopeId: updated.scopeId,
			revision: this.#store.memoryRevision,
		});
		return updated;
	}

	deleteMemory(id: string): { ok: boolean } {
		const existing = this.#store.getMemoryItem(id);
		const ok = this.#store.deleteMemoryItem(id);
		if (ok && existing) {
			const count = this.#store.listMemories({
				scope: existing.scope,
				scopeId: existing.scopeId,
				limit: 500,
			}).length;
			const botId =
				existing.scope === "bot" ? existing.scopeId : (this.#store.listBots().find(b => b.isMain)?.id ?? "");
			this.#emit({
				type: "memory.updated",
				botId,
				count,
				scope: existing.scope,
				scopeId: existing.scopeId,
				revision: this.#store.memoryRevision,
			});
		}
		return { ok };
	}

	dispose(): void {
		this.#disposed = true;
		this.#flushCoalescedStderrBroadcasts();
		this.#store.flushLogs();
		this.#fileWatcher.dispose();
		if (this.#schedulerTimer) clearInterval(this.#schedulerTimer);
		this.#schedulerTimer = null;
		for (const turns of this.#activeGroupTurnsByGroup.values()) {
			for (const turnId of turns) this.#cancelledGroupTurns.add(turnId);
		}
		this.#activeGroupTurnsByGroup.clear();
		for (const active of [...this.#active.values()]) {
			active.abort();
		}
		for (const waiter of this.#bootWaiters.splice(0)) {
			waiter.reject(new Error("Runtime disposed."));
		}
		this.#active.clear();
		for (const queue of this.#queues.values()) {
			for (const item of queue) {
				this.#cancelledRuns.add(item.run.id);
				item.reject?.(new Error("Runtime disposed."));
			}
		}
		this.#queues.clear();
		this.#activeBoots = 0;
		this.#pendingBoots.clear();
		for (const booting of this.#bootingSidecars) {
			booting.dispose();
		}
		this.#bootingSidecars.clear();
		for (const waiter of this.#approvalWaiters.values()) {
			if (waiter.timer) clearTimeout(waiter.timer);
			waiter.resolve({ approved: false });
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
		this.#activeRpcCounts.clear();
		this.#oauth.dispose();
		this.#pendingConnectorNotes.clear();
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
					const routine = run.routineId ? this.#store.getRoutine(run.routineId) : null;
					const item: QueuedRun = {
						run,
						prompt: persisted.prompt,
						...(persisted.attachments ? { attachments: persisted.attachments } : {}),
						source: persisted.source,
						routineName: persisted.routineName,
						groupId: persisted.groupId,
						depth: persisted.depth,
						rootKey: persisted.rootKey,
						ancestors: [run.botId],
						scheduledFor: persisted.scheduledFor,
						...(routine
							? {
									suppressNoop: routine.mode === "heartbeat" || routine.suppressNoop === true,
									modelOverride: routine.gateModel?.trim() || routine.model?.trim() || null,
									...(run.trigger === "routine"
										? {
												precheckCommand: routine.precheckCommand?.trim() || null,
												routineSnapshot: routine,
											}
										: {}),
								}
							: {}),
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
			if (
				this.#running.has(cached.botId) ||
				this.#active.has(cached.botId) ||
				(this.#queues.get(cached.botId)?.length ?? 0) > 0 ||
				(this.#activeRpcCounts.get(cached.botId) ?? 0) > 0 ||
				this.#oauth.hasActiveForBot(cached.botId)
			) {
				continue;
			}
			if (now - cached.lastUsedAt < this.#idleSidecarTimeoutMs) continue;
			cached.disposed = true;
			this.#oauth.clearForTransport(cached.sidecar, true);
			cached.sidecar.dispose();
			this.#sidecars.delete(key);
			reclaimed += 1;
		}
		return reclaimed;
	}

	#pendingStderrBroadcasts = new Map<
		string,
		{ botId: string; level: BotLogEntry["level"]; runId: string | null; lines: string[]; createdAt: number }
	>();
	#stderrBroadcastTimer: NodeJS.Timeout | null = null;

	#flushCoalescedStderrBroadcasts(): void {
		if (this.#stderrBroadcastTimer !== null) {
			clearTimeout(this.#stderrBroadcastTimer);
			this.#stderrBroadcastTimer = null;
		}
		if (this.#pendingStderrBroadcasts.size === 0) return;
		const items = [...this.#pendingStderrBroadcasts.values()];
		this.#pendingStderrBroadcasts.clear();
		for (const item of items) {
			this.#emit({
				type: "log",
				botId: item.botId,
				level: item.level,
				message: item.lines.join("\n").slice(0, 4_000),
				runId: item.runId,
				createdAt: item.createdAt,
			});
		}
	}

	#queueStderrLog(botId: string, message: string, runId: string | null = null): void {
		const trimmed = message.trim();
		if (!trimmed) return;
		this.#store.queueLog(botId, "error", trimmed, runId, entry => {
			if (this.#disposed) return;
			const key = `${entry.botId}\u0000${entry.runId ?? ""}`;
			const existing = this.#pendingStderrBroadcasts.get(key);
			if (existing) {
				existing.lines.push(entry.message);
				existing.createdAt = entry.createdAt;
			} else {
				this.#pendingStderrBroadcasts.set(key, {
					botId: entry.botId,
					level: entry.level,
					runId: entry.runId,
					lines: [entry.message],
					createdAt: entry.createdAt,
				});
			}
			if (this.#stderrBroadcastTimer === null) {
				this.#stderrBroadcastTimer = setTimeout(() => this.#flushCoalescedStderrBroadcasts(), 16);
				this.#stderrBroadcastTimer.unref?.();
			}
		});
	}

	#recordLog(botId: string, level: BotLogEntry["level"], message: string, runId: string | null = null): void {
		const trimmed = message.trim();
		if (!trimmed) return;
		const entry = this.#store.addLog(botId, level, trimmed, runId);
		this.#emit({
			type: "log",
			botId: entry.botId,
			level: entry.level,
			message: entry.message,
			runId: entry.runId,
			createdAt: entry.createdAt,
		});
	}

	listLogs(botId?: string, limit = 200): BotLogEntry[] {
		const logs = this.#store.listLogs(botId, limit);
		this.#flushCoalescedStderrBroadcasts();
		return logs;
	}

	tickScheduler(now = Date.now()): void {
		if (this.#disposed) return;
		this.sweepIdleSidecars(now);
		if (now - this.#lastPruneAt >= PRUNE_INTERVAL_MS) {
			this.#lastPruneAt = now;
			try {
				this.#store.pruneOldData(30, now);
			} catch {
				// non-fatal background retention sweep
			}
		}
		for (const [id, proc] of this.#bgProcesses) {
			if (!proc.running && proc.endedAt !== null && now - proc.endedAt >= BG_EXITED_TTL_MS) {
				this.#bgProcesses.delete(id);
			}
		}

		for (const checkBack of this.#store.dueCheckBacks(now)) {
			try {
				const bot = this.#store.getBot(checkBack.botId);
				if (!bot) {
					this.#store.markCheckBackFired(checkBack.id, now);
					continue;
				}
				// Defer firing while user holds takeover control rather than losing the reminder.
				if (this.#store.getComputer(bot.id, this.#botWorkDir(bot)).takeover) continue;
				const dailyRuns = this.#store.countBotRoutineRunsSince(bot.id, now - 24 * 60 * 60_000);
				if (dailyRuns >= this.#maxDailyRoutineRuns) {
					// Defer instead of dropping the one-shot check-back reminder (#10).
					if (!this.#auditedCappedCheckBacks.has(checkBack.id)) {
						this.#auditedCappedCheckBacks.add(checkBack.id);
						this.#recordAudit(
							bot.id,
							"routine.guardrail_cap",
							"deny",
							`Daily unattended cap (${this.#maxDailyRoutineRuns}) reached; check-back deferred`,
						);
					}
					continue;
				}
				this.#auditedCappedCheckBacks.delete(checkBack.id);
				if (!this.#store.markCheckBackFired(checkBack.id, now)) continue;
				const prompt = `[Check-back Reminder]\n${checkBack.note}`;
				this.#store.recordUnattendedExecution(`checkback:${checkBack.id}`, "check_back", bot.id, null, now);
				void this.#enqueue(checkBack.botId, prompt, "routine", null, "queue", {
					source: "routine",
					routineName: "Check-back",
					groupId: null,
					depth: 0,
					rootKey: randomUUID(),
				}).catch(error => {
					this.#emit({ type: "log", botId: checkBack.botId, level: "error", message: String(error) });
				});
			} catch (error) {
				this.#recordLog(checkBack.botId, "error", `Check-back tick failed: ${String(error)}`);
			}
		}

		for (const routine of this.#store.dueRoutines(now)) {
			try {
				// Defer due routines (especially one-shots) while takeover is active (#10).
				const bot = this.#store.getBot(routine.botId);
				if (!bot) continue;
				if (this.#store.getComputer(bot.id, this.#botWorkDir(bot)).takeover) continue;

				// Defer one-shot routines BEFORE claiming if daily cap is reached so they are not permanently disabled.
				if (
					routine.schedule.kind === "once" &&
					this.#store.countBotRoutineRunsSince(routine.botId, now - 24 * 60 * 60_000) >= this.#maxDailyRoutineRuns
				) {
					if (!this.#auditedCappedOnceRoutines.has(routine.id)) {
						this.#auditedCappedOnceRoutines.add(routine.id);
						this.#recordAudit(
							routine.botId,
							"routine.guardrail_cap",
							"deny",
							`Daily unattended routine cap (${this.#maxDailyRoutineRuns}) reached; one-shot "${routine.name}" deferred`,
						);
					}
					continue;
				}
				this.#auditedCappedOnceRoutines.delete(routine.id);

				const claim = this.#store.claimDueRoutine(routine, now);
				this.#emit({ type: "routine.updated", routine: claim.routine });
				if (claim.action === "duplicate") continue;
				if (claim.action === "missed") {
					this.#recordAudit(
						routine.botId,
						"routine.missed",
						"info",
						`Skipped overdue routine "${routine.name}" (scheduled for ${new Date(claim.scheduledFor).toISOString()})`,
					);
					continue;
				}
				const scheduledFor = claim.scheduledFor;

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

				void this.runRoutine(claim.routine, scheduledFor).catch(error => {
					this.#store.recordRoutineOutcome(routine.id, routine.botId, scheduledFor, "skipped", null, now);
					this.#recordLog(routine.botId, "error", String(error));
				});
			} catch (error) {
				this.#recordLog(routine.botId, "error", `Routine tick failed: ${String(error)}`);
			}
		}
	}

	getBootstrap(): BotBootstrapSnapshot {
		const bots = this.#store.listBots();
		const computers: Record<string, BotComputer> = {};
		for (const bot of bots) {
			computers[bot.id] = this.#store.getComputer(bot.id, this.#botWorkDir(bot));
		}
		const sinceDay = Date.now() - 24 * 60 * 60_000;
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
			dailyRoutineRunsByBot: this.#store.getDailyRoutineCountsByBot(sinceDay),
			dailyCostByBot: this.#store.getDailyCostByBot(startOfTodayMs()),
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

	listMessages(botId: string, limit = 200, beforeCreatedAt?: number) {
		return this.#store.listMessages(botId, limit, beforeCreatedAt);
	}

	async listSkills(botId?: string): Promise<BotSkillItem[]> {
		try {
			const res = await this.#runOmpRpc({ type: "get_skills" }, 60_000, undefined, botId);
			if (!res.success || !res.data || typeof res.data !== "object") return [];
			const rawSkills = (res.data as { skills?: unknown }).skills;
			if (!Array.isArray(rawSkills)) return [];
			return rawSkills
				.filter(
					(item): item is Record<string, unknown> =>
						isRecord(item) && typeof item.name === "string" && item.enabled !== false,
				)
				.map(item => {
					const skillPath =
						typeof item.location === "string"
							? item.location
							: typeof item.path === "string"
								? item.path
								: undefined;
					return {
						name: String(item.name),
						...(typeof item.description === "string" ? { description: item.description } : {}),
						...(typeof item.source === "string" ? { source: item.source } : {}),
						...(skillPath ? { path: skillPath } : {}),
					};
				});
		} catch {
			return [];
		}
	}

	async runSidecarCommand(command: RpcCommand, botId?: string, timeoutMs?: number): Promise<RpcResponse> {
		return await this.#runOmpRpc(command, timeoutMs ?? timeoutForCommand(command) ?? 30_000, undefined, botId);
	}

	answerViewCard(
		targetKind: "bot" | "group",
		messageId: string,
		answer: string,
		dismissed = false,
		expectedTargetId?: string,
	): { ok: boolean } {
		const state = dismissed ? ("dismissed" as const) : ("answered" as const);
		if (targetKind === "group") {
			const updated = this.#store.updateGroupMessageViewCard(messageId, { state, answer }, expectedTargetId);
			if (!updated) return { ok: false };
			this.#emit({ type: "group.message.updated", message: updated });
			return { ok: true };
		}
		const updated = this.#store.updateMessageViewCard(messageId, { state, answer }, expectedTargetId);
		if (!updated) return { ok: false };
		this.#emit({ type: "message.updated", message: updated });
		return { ok: true };
	}

	answerDelegation(workRef: string, answer: string): { ok: boolean; error?: string } {
		const ref = workRef.trim().replace(/^#/, "");
		const cleanAnswer = answer.trim();
		if (!ref || !cleanAnswer) return { ok: false, error: "workRef and answer are required." };
		const entry = this.#activeDelegations.get(ref);
		if (!entry?.askBackWaiter) return { ok: false, error: `No waiting ask_back found for #${ref}.` };
		const workerActive =
			!entry.cancelled &&
			!this.#disposed &&
			this.#active.get(entry.toBotId)?.runId === entry.runId &&
			this.#delegationByWorkerRunId.get(entry.runId) === entry;
		const waiter = entry.askBackWaiter;
		entry.askBackWaiter = undefined;
		clearTimeout(waiter.timer);
		waiter.releaseEdge();
		if (!workerActive) {
			waiter.reject(new Error("Delegated worker run is no longer active."));
			return { ok: false, error: `Delegation #${ref} is no longer active.` };
		}
		const resumed = this.#store.updateDelegation(entry.id, { state: "running", result: null });
		if (resumed) this.#emit({ type: "delegation.updated", delegation: resumed });
		waiter.resolve(cleanAnswer);
		this.#recordAudit(
			entry.toBotId,
			"delegation.answered",
			"allow",
			`#${ref}: ${cleanAnswer.slice(0, 140)}`,
			entry.runId,
		);
		return { ok: true };
	}

	#getRunExitPromise(runId: string): Promise<void> {
		let signal = this.#runExitSignals.get(runId);
		if (!signal) {
			signal = Promise.withResolvers<void>();
			this.#runExitSignals.set(runId, signal);
		}
		return signal.promise;
	}

	#signalRunExit(runId: string): void {
		const signal = this.#runExitSignals.get(runId);
		if (!signal) return;
		this.#runExitSignals.delete(runId);
		signal.resolve();
	}

	searchMessages(query: string, limit = 30): BotMessageSearchHit[] {
		return this.#store.searchMessages(query, limit);
	}

	async searchConnectors(
		query?: string,
		options?: { refresh?: boolean; botId?: string; limit?: number; bootIfNeeded?: boolean; allowSeed?: boolean },
	): Promise<BotConnectorSnapshot> {
		const trimmedQuery = (query ?? "").trim();
		const own = options?.botId ? this.#findReadyBotSidecar(options.botId) : null;
		// When bootIfNeeded is explicitly true for a specific botId, always use or boot that bot's
		// own sidecar instead of borrowing another bot's sidecar (so project-scoped items stay intact).
		const fallbackBot =
			own ?? (options?.botId && options?.bootIfNeeded === true ? null : this.#findAnyReadyBotSidecar());
		if (!own && !fallbackBot && options?.bootIfNeeded !== true) {
			return {
				query: trimmedQuery,
				items: [],
				connectedCount: 0,
				installedPluginCount: 0,
				marketplaceCount: 0,
			};
		}
		const targetSidecar = own?.sidecar ?? fallbackBot?.sidecar;
		const bridge = this.#createOmpBridge(targetSidecar, options?.botId, { allowGuiFallback: false });
		const snap = await bridge.searchConnectors(trimmedQuery, {
			refresh: options?.refresh,
			limit: options?.limit,
			allowSeed: options?.allowSeed === true,
		});
		// When reusing a different bot's sidecar for a passive/user-scoped query, never bleed its project-scoped items.
		if (options?.botId && fallbackBot && fallbackBot.botId !== options.botId) {
			const filtered = snap.items.filter(item => item.scope !== "project");
			return {
				...snap,
				items: filtered,
				connectedCount: filtered.filter(
					i => i.itemType === "mcp" && i.status === "connected" && i.enabled !== false,
				).length,
				installedPluginCount: filtered.filter(i => i.itemType === "plugin" && i.installed && i.enabled !== false)
					.length,
			};
		}
		return snap;
	}

	async runConnectorAction(input: BotConnectorActionInput, botId?: string): Promise<BotConnectorActionResult> {
		const callerBotId = botId?.trim() || undefined;
		const isReauth = input.action === "reauth" || input.action === "cancel_reauth";
		// Resolve a deterministic bot target for reauth/cancel_reauth so connectorId tracking and
		// extensionUi events stay bound to the exact bot sidecar (never routed via runGuiRpc).
		const effectiveBotId =
			callerBotId ??
			(isReauth
				? (this.#findAnyReadyBotSidecar()?.botId ??
					this.#store.listBots().find(b => b.isMain)?.id ??
					this.#store.listBots()[0]?.id)
				: undefined);
		const allowGuiFallback = !effectiveBotId && input.scope !== "project" && !isReauth;
		const bridge = this.#createOmpBridge(undefined, effectiveBotId, { allowGuiFallback });
		const reauthConnector = input.action === "reauth" ? input.id.trim() : "";
		return await this.#oauth.withReauthTracking(effectiveBotId, reauthConnector, async () => {
			const result = await bridge.runConnectorAction(input);
			this.#afterConnectorMutation(input, result, {
				botId: effectiveBotId,
				runId: null,
				recordConversationNote: Boolean(callerBotId),
			});
			return result;
		});
	}

	submitConnectorOAuth(requestId: string, code: string): { ok: boolean; error?: string } {
		return this.#oauth.submit(requestId, code);
	}

	async cancelConnectorOAuth(
		botId: string,
		connectorId?: string,
		requestId?: string,
	): Promise<{ ok: boolean; error?: string }> {
		return await this.#oauth.cancel(botId, connectorId, requestId);
	}

	#afterConnectorMutation(
		input: BotConnectorActionInput,
		result: BotConnectorActionResult,
		options?: { botId?: string; runId?: string | null; recordConversationNote?: boolean },
	): void {
		if (input.action === "test") return;
		const auditBotId =
			options?.botId || this.#store.listBots().find(b => b.isMain)?.id || this.#store.listBots()[0]?.id || "system";
		const detail = redactBotSecrets(
			`${input.itemType}:${input.id}${input.scope ? ` (${input.scope})` : ""}${result.ok ? "" : ` - ${result.error || result.message}`}`,
		).slice(0, 400);
		this.#recordAudit(
			auditBotId,
			`connector.${input.action}`,
			result.ok ? "allow" : "error",
			detail,
			options?.runId ?? null,
		);

		if (result.restartRequired) {
			this.#handlePluginRestartRequired(input.scope === "project" ? options?.botId : undefined);
		}

		if (input.action === "cancel_reauth") {
			this.#oauth.cancelForConnector(options?.botId, input.id);
		}

		if (result.ok || result.item) {
			const isRemoval = input.action === "uninstall" || input.action === "remove_mcp";
			const isRename =
				input.action === "update_mcp" &&
				Boolean(input.targetId?.trim()) &&
				input.targetId!.trim().toLowerCase() !== input.id.trim().toLowerCase();
			const removedId = (isRemoval || isRename) && result.ok ? input.id.trim() : undefined;
			this.#emit({
				type: "connectors.updated",
				...(options?.botId ? { botId: options.botId } : {}),
				...(result.item ? { item: result.item } : {}),
				...(removedId ? { removedId } : {}),
				itemType: result.itemType ?? result.item?.itemType ?? input.itemType,
				action: input.action,
			});
		}

		if (options?.recordConversationNote && result.ok && options.botId && this.#store.getBot(options.botId)) {
			const note = buildConnectorUpdateNote(input, result);
			const msg = this.#store.addMessage(options.botId, "system", note, null, { source: "chat" });
			this.#emit({ type: "message.created", message: msg });
			appendConnectorNote(this.#pendingConnectorNotes, options.botId, note);
		}
	}

	#handlePluginRestartRequired(projectBotId?: string): void {
		const targetBotIds = new Set<string>();
		for (const entry of this.#sidecars.values()) {
			if (entry.disposed) continue;
			if (projectBotId && entry.botId !== projectBotId) continue;
			targetBotIds.add(entry.botId);
		}
		for (const botId of targetBotIds) {
			if (this.#running.has(botId) || this.#active.has(botId)) {
				this.#staleSidecarBots.add(botId);
			} else {
				this.#disposeBotSidecars(botId);
			}
		}
	}

	#findReadyBotSidecar(botId: string): CachedSidecar | null {
		for (const entry of this.#sidecars.values()) {
			if (entry.botId === botId && !entry.disposed && entry.sidecar.status === "ready" && entry.sidecar.rpcClient) {
				return entry;
			}
		}
		return null;
	}

	#findAnyReadyBotSidecar(): CachedSidecar | null {
		for (const entry of this.#sidecars.values()) {
			if (!entry.disposed && entry.sidecar.status === "ready" && entry.sidecar.rpcClient) {
				return entry;
			}
		}
		return null;
	}

	async #readRawMcpConfig(name: string, scope: "user" | "project", botId?: string): Promise<RpcMcpServerInput | null> {
		const candidates: string[] = [];
		if (scope === "user") {
			candidates.push(path.join(resolveAgentDir(), "mcp.json"));
		} else {
			const targetBot =
				(botId ? this.#store.getBot(botId) : null) ??
				this.#store.listBots().find(b => b.isMain) ??
				this.#store.listBots()[0];
			if (!targetBot) return null;
			const workDir = this.#botWorkDir(targetBot);
			candidates.push(
				path.join(workDir, ".omp", "mcp.json"),
				path.join(workDir, "mcp.json"),
				path.join(workDir, ".mcp.json"),
			);
		}
		for (const filePath of candidates) {
			try {
				const raw = await fs.readFile(filePath, "utf8");
				const parsed = parseRawMcpServerEntry(raw, name);
				if (parsed) return parsed;
			} catch {
				// File missing or unreadable; try next candidate.
			}
		}
		return null;
	}

	#createOmpBridge(
		preferredSidecar?: LocalBotSidecar,
		preferredBotId?: string,
		options?: { allowGuiFallback?: boolean },
	): OmpEcosystemBridge {
		let actingTarget: LocalBotSidecar | "gui" | null = preferredSidecar ?? null;
		return new OmpEcosystemBridge({
			runRpc: (command, timeoutMs) =>
				this.#runOmpRpc(command, timeoutMs, preferredSidecar, preferredBotId, {
					allowGuiFallback: options?.allowGuiFallback,
					onSelected: target => {
						actingTarget = target;
					},
				}),
			reloadOtherSidecars: () => this.#reloadOtherPlugins(actingTarget),
			readRawMcpConfig: (name, scope) => this.#readRawMcpConfig(name, scope, preferredBotId),
			fetchStats: this.#ompEcosystem?.fetchStats,
			listSessions: this.#ompEcosystem?.listSessions,
			searchConversations: this.#ompEcosystem?.searchConversations,
			searchSessionContent: this.#ompEcosystem?.searchSessionContent,
			sessionsDir: this.#ompEcosystem?.sessionsDir,
			seededCatalogsState: this.#seededCatalogsState,
		});
	}

	#findCachedForSidecar(sidecar: LocalBotSidecar): CachedSidecar | undefined {
		for (const entry of this.#sidecars.values()) {
			if (entry.sidecar === sidecar) return entry;
		}
		return undefined;
	}

	async #runTrackedSidecarRpc(
		sidecar: LocalBotSidecar,
		command: RpcCommand,
		timeoutMs: number | undefined,
		cached?: CachedSidecar,
		fallbackBotId?: string,
	): Promise<RpcResponse> {
		const client = sidecar.rpcClient;
		if (!client) {
			throw new Error("Bot RPC client is unavailable.");
		}
		const resolvedCached = cached ?? this.#findCachedForSidecar(sidecar);
		const botId = resolvedCached?.botId ?? fallbackBotId;
		if (resolvedCached && !resolvedCached.disposed) {
			resolvedCached.lastUsedAt = Date.now();
		}
		if (botId) {
			this.#activeRpcCounts.set(botId, (this.#activeRpcCounts.get(botId) ?? 0) + 1);
		}
		try {
			return await client.command(command, timeoutMs);
		} finally {
			if (resolvedCached && !resolvedCached.disposed) {
				resolvedCached.lastUsedAt = Date.now();
			}
			if (botId) {
				const remaining = (this.#activeRpcCounts.get(botId) ?? 1) - 1;
				if (remaining <= 0) this.#activeRpcCounts.delete(botId);
				else this.#activeRpcCounts.set(botId, remaining);
			}
		}
	}

	async #runOmpRpc(
		command: RpcCommand,
		timeoutMs?: number,
		preferredSidecar?: LocalBotSidecar,
		preferredBotId?: string,
		options?: { allowGuiFallback?: boolean; onSelected?: (target: LocalBotSidecar | "gui") => void },
	): Promise<RpcResponse> {
		if (preferredSidecar?.status === "ready" && preferredSidecar.rpcClient) {
			options?.onSelected?.(preferredSidecar);
			return await this.#runTrackedSidecarRpc(preferredSidecar, command, timeoutMs, undefined, preferredBotId);
		}
		// Prefer the targeted bot's own ready sidecar before anything else (#23).
		if (preferredBotId) {
			const own = this.#findReadyBotSidecar(preferredBotId);
			if (own?.sidecar.rpcClient) {
				options?.onSelected?.(own.sidecar);
				return await this.#runTrackedSidecarRpc(own.sidecar, command, timeoutMs, own, preferredBotId);
			}
		}
		const allowGuiFallback = options?.allowGuiFallback ?? !preferredBotId;
		if (!preferredBotId) {
			const anyReady = this.#findAnyReadyBotSidecar();
			if (anyReady?.sidecar.rpcClient) {
				options?.onSelected?.(anyReady.sidecar);
				return await this.#runTrackedSidecarRpc(anyReady.sidecar, command, timeoutMs, anyReady);
			}
		}
		if (allowGuiFallback && this.#ompEcosystem?.runGuiRpc) {
			const guiRes = await this.#ompEcosystem.runGuiRpc(command, timeoutMs).catch(() => null);
			if (guiRes) {
				options?.onSelected?.("gui");
				return guiRes;
			}
		}
		const targetBot =
			(preferredBotId ? this.#store.getBot(preferredBotId) : null) ??
			this.#store.listBots().find(b => b.isMain) ??
			this.#store.listBots()[0];
		if (!targetBot) {
			throw new Error("No OMP sidecar or bot is available to run this command.");
		}
		const cached = await this.#getSidecar(targetBot, null, "chat");
		if (!cached.sidecar.rpcClient) {
			throw new Error("Bot RPC client is unavailable.");
		}
		options?.onSelected?.(cached.sidecar);
		return await this.#runTrackedSidecarRpc(cached.sidecar, command, timeoutMs, cached, targetBot.id);
	}

	async #reloadOtherPlugins(exclude: LocalBotSidecar | "gui" | null): Promise<void> {
		const reloads: Array<Promise<unknown>> = [];
		for (const entry of this.#sidecars.values()) {
			if (entry.disposed || entry.sidecar === exclude) continue;
			if (entry.sidecar.status === "ready" && entry.sidecar.rpcClient) {
				const reloadCmd: RpcCommand = { type: "reload_plugins" };
				reloads.push(
					entry.sidecar.rpcClient.command(reloadCmd, timeoutForCommand(reloadCmd) ?? 180_000).catch(() => null),
				);
			}
		}
		if (exclude !== "gui" && this.#ompEcosystem?.reloadGuiSidecars) {
			reloads.push(this.#ompEcosystem.reloadGuiSidecars().catch(() => null));
		}
		await Promise.all(reloads);
	}

	listGroupMessages(groupId: string, limit = 250, beforeCreatedAt?: number) {
		return this.#store.listGroupMessages(groupId, limit, beforeCreatedAt);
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
		this.#recordAudit(saved.id, "bot.create", "info", saved.name);
		this.#emit({ type: "bot.created", bot: saved });
		this.#emit({ type: "computer.updated", computer });
		return saved;
	}

	async getResourceStats(botId: string): Promise<BotContainerStats> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const cached = this.#sidecars.get(botId);
		const now = Date.now();
		const running = Boolean(cached && !cached.disposed && cached.sidecar.status === "ready");
		const pid = cached?.sidecar.pid ?? null;
		let cpuPercent: number | null = null;
		let memoryUsageMb: number | null = null;
		if (running && pid && pid > 0) {
			const fromMetrics = this.#getProcessMetrics?.(pid) ?? null;
			if (fromMetrics) {
				cpuPercent = fromMetrics.cpuPercent;
				memoryUsageMb = fromMetrics.memoryUsageMb;
			} else if (process.platform !== "win32") {
				try {
					const { stdout } = await execFileAsync("ps", ["-o", "%cpu=,rss=", "-p", String(pid)], {
						timeout: 3_000,
						maxBuffer: 16_384,
						windowsHide: true,
					});
					const parts = stdout.trim().split(/\s+/);
					const cpu = Number.parseFloat(parts[0] ?? "");
					const rssKb = Number.parseFloat(parts[1] ?? "");
					if (Number.isFinite(cpu)) cpuPercent = Math.round(cpu * 10) / 10;
					if (Number.isFinite(rssKb)) memoryUsageMb = Math.round((rssKb / 1024) * 10) / 10;
				} catch {
					// Best-effort process telemetry.
				}
			}
		}
		const startedAt = cached?.sidecar.startedAt ?? null;
		const uptimeSec = running && startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : null;
		return {
			botId,
			state: running ? "running" : "stopped",
			profile: bot.computerEnabled ? "desktop" : "headless",
			image: "local-sidecar",
			cpuPercent,
			memoryUsageMb,
			memoryLimitMb: null,
			memoryPercent: null,
			pids: running ? (pid ? 1 : 0) : 0,
			uptimeSec,
			collectedAt: now,
		};
	}

	getComputer(botId: string): BotComputer {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const running = this.#running.has(botId);
		const computer = this.#store.getComputer(botId, this.#botWorkDir(bot));
		return {
			...computer,
			state: running || bot.status === "ready" ? "running" : "stopped",
			workDir: this.#botWorkDir(bot),
		};
	}

	updateBot(botId: string, patch: UpdateBotInput): BotProfile {
		const previous = this.#store.getBot(botId);
		if (!previous) throw new Error("Bot not found.");
		const updated = this.#store.updateBot(botId, patch);
		if (!updated) throw new Error("Bot not found.");
		const hardAffectsRuntime =
			updated.name !== previous.name ||
			updated.role !== previous.role ||
			updated.instructions !== previous.instructions ||
			updated.approvalMode !== previous.approvalMode ||
			updated.workDir !== previous.workDir;
		const modelChanged = updated.model !== previous.model;
		const overlayChanged =
			updated.actMode !== previous.actMode ||
			updated.computerEnabled !== previous.computerEnabled ||
			updated.computerTakeover !== previous.computerTakeover ||
			updated.crossInstance !== previous.crossInstance;

		let needsRecycle = hardAffectsRuntime;
		const cached = this.#sidecars.get(botId);
		if (!needsRecycle && (modelChanged || overlayChanged)) {
			if (cached && !cached.disposed && cached.sidecar.status === "ready" && !this.#running.has(botId)) {
				const client = cached.sidecar.rpcClient;
				if (client) {
					if (overlayChanged) {
						void fs
							.writeFile(cached.overlayPath, buildBotConfigOverlayYaml(updated), "utf8")
							.catch(() => undefined);
						if (updated.actMode !== previous.actMode) {
							client.fire({
								type: "set_setting",
								path: "act.enabled",
								value: updated.actMode ?? "auto",
								scope: "runtime",
							});
						}
						if (updated.computerEnabled !== previous.computerEnabled) {
							client.fire({
								type: "set_setting",
								path: "computer.enabled",
								value: Boolean(updated.computerEnabled),
								scope: "runtime",
							});
						}
						if (updated.computerTakeover !== previous.computerTakeover) {
							client.fire({
								type: "set_setting",
								path: "computer.takeover",
								value: updated.computerTakeover ?? "fallback",
								scope: "runtime",
							});
						}
						if (updated.crossInstance !== previous.crossInstance) {
							client.fire({
								type: "set_setting",
								path: "task.crossInstance",
								value: Boolean(updated.crossInstance),
								scope: "runtime",
							});
						}
					}
					if (modelChanged) {
						const parsed = parseQualifiedModel(updated.model);
						if (parsed) {
							client.fire({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId });
						} else {
							needsRecycle = true;
						}
					}
				} else {
					needsRecycle = true;
				}
			} else if (cached) {
				needsRecycle = true;
			}
		}

		if (needsRecycle) {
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
		this.#bumpBootGeneration(botId);
		await this.#cancelDelegationsForBot(botId);
		await this.#cancelActiveRunForBot(botId);
		this.#cancelQueued(botId);
		this.#disposeBotSidecars(botId);
		this.#pendingConnectorNotes.delete(botId);
		for (const [id, proc] of this.#bgProcesses) {
			if (proc.botId !== botId) continue;
			killBgProcess(proc.child);
			this.#bgProcesses.delete(id);
		}
		this.#recordAudit(botId, "bot.delete", "info", bot.name);
		this.#store.deleteBot(botId);
		this.#fileWatcher.sync(this.#store.listFileWatches());
		this.#emit({ type: "bot.deleted", botId });
		for (const group of affectedGroups) {
			const updated = this.#store.getGroup(group.id);
			if (updated) this.#emit({ type: "group.updated", group: updated });
		}
	}

	async resetSession(botId: string): Promise<void> {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		this.#bumpBootGeneration(botId);
		await this.#cancelDelegationsForBot(botId);
		await this.#cancelActiveRunForBot(botId);
		this.#cancelQueued(botId);
		this.#disposeBotSidecars(botId);
		this.#pendingConnectorNotes.delete(botId);
		this.#store.clearMessages(botId);
		this.#store.clearDelegationsForBot(botId);
		this.#store.clearDmRunsForBot(botId);
		this.#store.setSetting(`session_file:${botId}:chat`, "");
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

	async sendMessage(
		botId: string,
		content: string,
		attachments?: BotAttachment[],
		clientMessageId?: string,
	): Promise<BotRun> {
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
			clientMessageId: clientMessageId ?? null,
		}).then(({ run }) => run);
	}

	async runRoutine(routine: BotRoutine, scheduledFor: number | null = null): Promise<BotRun> {
		const suppressNoop = routine.mode === "heartbeat" || routine.suppressNoop === true;
		const modelOverride = routine.gateModel?.trim() || routine.model?.trim() || null;
		// One-shot routines use "queue" so a brief human chat never permanently drops them (#10).
		// precheckCommand runs serialized inside #drain after acquiring #running & budget checks (#12).
		const overlap: "queue" | "skip" = routine.schedule.kind === "once" ? "queue" : "skip";
		return await this.#enqueue(routine.botId, wrapRoutinePrompt(routine), "routine", routine.id, overlap, {
			source: "routine",
			routineName: routine.name,
			groupId: null,
			depth: 0,
			rootKey: randomUUID(),
			scheduledFor,
			suppressNoop,
			modelOverride,
			precheckCommand: routine.precheckCommand?.trim() || null,
			routineSnapshot: routine,
		}).then(({ run }) => run);
	}

	async runManualRoutine(routineId: string): Promise<BotRun> {
		const routine = this.#store.getRoutine(routineId);
		if (!routine) throw new Error("Routine not found.");
		const suppressNoop = routine.mode === "heartbeat" || routine.suppressNoop === true;
		const modelOverride = routine.gateModel?.trim() || routine.model?.trim() || null;
		const { run } = await this.#enqueue(routine.botId, wrapRoutinePrompt(routine), "manual", routine.id, "queue", {
			source: "routine",
			routineName: routine.name,
			groupId: null,
			depth: 0,
			rootKey: randomUUID(),
			suppressNoop,
			modelOverride,
		});
		this.#recordAudit(routine.botId, "routine.run", "info", routine.name, run.id);
		return run;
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
		patch: Partial<
			Pick<
				BotRoutine,
				| "name"
				| "prompt"
				| "schedule"
				| "enabled"
				| "mode"
				| "model"
				| "precheckCommand"
				| "gateModel"
				| "suppressNoop"
				| "misfirePolicy"
			>
		>,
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
		let updated = this.#store.updateRoutine(routineId, {
			...(typeof patch.name === "string" && patch.name.trim() ? { name: patch.name.trim() } : {}),
			...(typeof patch.prompt === "string" && patch.prompt.trim() ? { prompt: patch.prompt.trim() } : {}),
			...(scheduleChanged ? { schedule: nextSchedule } : {}),
			...(typeof patch.enabled === "boolean" ? { enabled: nextEnabled } : {}),
			...(patch.mode === "full" || patch.mode === "heartbeat" ? { mode: patch.mode } : {}),
			...(patch.model !== undefined ? { model: patch.model } : {}),
			...(patch.precheckCommand !== undefined ? { precheckCommand: patch.precheckCommand } : {}),
			...(patch.gateModel !== undefined ? { gateModel: patch.gateModel } : {}),
			...(typeof patch.suppressNoop === "boolean" ? { suppressNoop: patch.suppressNoop } : {}),
			...(patch.misfirePolicy === "skip" || patch.misfirePolicy === "fire_once"
				? { misfirePolicy: patch.misfirePolicy }
				: {}),
			...(shouldRecomputeNext ? { nextRunAt } : {}),
		});
		if (!updated) throw new Error("Routine not found.");
		if (!current.enabled && updated.enabled) {
			this.#store.resetRoutineFailures(updated.id);
			updated = this.#store.getRoutine(updated.id) ?? updated;
		}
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
		let updated = this.#store.updateRoutine(routineId, {
			enabled: nextEnabled,
			nextRunAt,
		});
		if (!updated) throw new Error("Routine not found.");
		if (updated.enabled) {
			this.#store.resetRoutineFailures(updated.id);
			updated = this.#store.getRoutine(updated.id) ?? updated;
		}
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
						if (!existing.enabled && routine?.enabled) {
							this.#store.resetRoutineFailures(existing.id);
							routine = this.#store.getRoutine(existing.id) ?? routine;
						}
						break;
					}
					case "pause":
						routine = this.#store.updateRoutine(existing.id, { enabled: false, nextRunAt: null });
						break;
					case "resume": {
						if (!existing.enabled) {
							const enabledCount = this.#store.listRoutines(existing.botId).filter(r => r.enabled).length;
							if (enabledCount >= 50) {
								throw new Error("This bot already has 50 enabled routines.");
							}
						}
						const nextRunAt = nextFireAfter(existing.schedule, now);
						if (nextRunAt === null) throw new Error("The routine has no future run.");
						routine = this.#store.updateRoutine(existing.id, { enabled: true, nextRunAt });
						this.#store.resetRoutineFailures(existing.id);
						routine = this.#store.getRoutine(existing.id) ?? routine;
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
		const active = this.#active.get(run.botId);
		if (active?.runId === runId) active.abort();
		this.#markWorkerDelegationCancelled(runId);
		await this.#cancelChildDelegations(runId);
		const cancelled = this.#store.updateRun(runId, { state: "cancelled", endedAt: Date.now() });
		if (cancelled) {
			this.#failRunningToolSteps(cancelled.id);
			this.#denyPendingApprovals(cancelled.id);
			this.#emit({ type: "run.updated", run: cancelled });
		}
		return cancelled;
	}

	resolveApproval(id: string, approved: boolean, choice?: string): BotApproval | null {
		return this.#settleApproval(id, approved, undefined, choice);
	}

	takeover(botId: string, options?: { preserveActiveRun?: boolean }): BotComputer {
		const bot = this.#store.getBot(botId);
		if (!bot) throw new Error("Bot not found.");
		const computer: BotComputer = {
			...this.#store.getComputer(botId, this.#botWorkDir(bot)),
			takeover: true,
			takeoverStartedAt: Date.now(),
			controlState: "human",
		};
		this.#store.setComputer(computer);
		if (options?.preserveActiveRun !== true) {
			const activeRunId = this.#active.get(botId)?.runId ?? this.#currentRunIdByBot.get(botId);
			if (activeRunId) {
				this.#cancelledRuns.add(activeRunId);
				this.#active.get(botId)?.abort();
				this.#markWorkerDelegationCancelled(activeRunId);
				void this.#cancelChildDelegations(activeRunId);
				const cancelled = this.#store.updateRun(activeRunId, { state: "cancelled", endedAt: Date.now() });
				if (cancelled) {
					this.#failRunningToolSteps(cancelled.id);
					this.#denyPendingApprovals(cancelled.id);
					this.#emit({ type: "run.updated", run: cancelled });
				}
			}
			this.#cancelQueued(botId);
		}
		this.#recordAudit(botId, "bot.takeover", "info", options?.preserveActiveRun ? "preserveActiveRun" : null);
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
		const realRoot = await fs.realpath(root);
		const target = await resolveConfinedRealPath(root, relPath, "read");
		const entries = await fs.readdir(target, { withFileTypes: true });
		const items: BotFileEntry[] = [];
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = path.join(target, entry.name);
			if (entry.isSymbolicLink()) {
				const resolvedLink = await fs.realpath(full).catch(() => null);
				if (!resolvedLink || (resolvedLink !== realRoot && !resolvedLink.startsWith(`${realRoot}${path.sep}`))) {
					continue;
				}
			}
			const stat = await fs.stat(full).catch(() => null);
			if (!stat) continue;
			items.push({
				name: entry.name,
				path: path.relative(realRoot, full).split(path.sep).join("/"),
				kind: stat.isDirectory() ? "dir" : "file",
				size: stat.isDirectory() ? 0 : stat.size,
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
		const target = await resolveConfinedRealPath(root, relPath, "read");
		const stat = await fs.stat(target);
		if (stat.size > MAX_FILE_BYTES) throw new Error("File is too large to read.");
		this.#recordAudit(botId, "file.read", "info", relPath);
		return await fs.readFile(target, "utf8");
	}

	async readFileBytes(botId: string, relPath: string): Promise<Uint8Array> {
		const root = this.#botWorkDirById(botId);
		const target = await resolveConfinedRealPath(root, relPath, "read");
		const stat = await fs.stat(target);
		if (stat.size > MAX_FILE_BYTES) throw new Error("File is too large to read.");
		this.#recordAudit(botId, "file.read", "info", relPath);
		const buf = await fs.readFile(target);
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	async writeFile(botId: string, relPath: string, content: string | Uint8Array | ArrayBuffer): Promise<void> {
		const root = this.#botWorkDirById(botId);
		mkdirSync(root, { recursive: true });
		const target = await resolveConfinedRealPath(root, relPath, "write");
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
		const spec = buildLocalShellSpawnSpec(command, { loginShell: true });
		const timeoutMs = 30_000;
		const maxOutputBytes = 1024 * 1024;
		const child = spawn(spec.command, spec.args, {
			cwd: root,
			detached: spec.detached,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
		});
		const deferred = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>();
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killBgProcess(child);
		}, timeoutMs);
		timer.unref?.();
		child.stdout?.on("data", (chunk: Buffer | string) => {
			if (stdout.length < maxOutputBytes) stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (stderr.length < maxOutputBytes) stderr += chunk.toString();
		});
		child.on("error", err => {
			clearTimeout(timer);
			deferred.resolve({ stdout, stderr: stderr || err.message || "Command failed", exitCode: 1 });
		});
		child.on("close", code => {
			clearTimeout(timer);
			if (timedOut) {
				const note = `[timed out after ${Math.round(timeoutMs / 1000)}s]`;
				deferred.resolve({
					stdout,
					stderr: stderr ? `${stderr.trimEnd()}\n${note}` : note,
					exitCode: 124,
				});
				return;
			}
			deferred.resolve({ stdout, stderr, exitCode: typeof code === "number" ? code : 1 });
		});
		return await deferred.promise;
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
		const cancelledRunIds = new Set<string>();
		for (const active of [...this.#active.values()]) {
			if (active.groupId === groupId) {
				cancelledRunIds.add(active.runId);
				this.#cancelledRuns.add(active.runId);
				active.abort();
				this.#denyPendingApprovals(active.runId);
				void this.#cancelChildDelegations(active.runId);
			}
		}
		// Also cancel runs in retry-sleep or boot phase that are tracked in #currentRunIdByBot (#9).
		for (const runId of [...this.#currentRunIdByBot.values()]) {
			if (cancelledRunIds.has(runId)) continue;
			const stored = this.#store.getRun(runId);
			if (stored?.groupId === groupId) {
				this.#cancelledRuns.add(runId);
				this.#denyPendingApprovals(runId);
				void this.#cancelChildDelegations(runId);
			}
		}
		this.#store.deleteGroup(groupId);
		this.#emit({ type: "group.deleted", groupId });
	}

	async sendGroupMessage(
		groupId: string,
		content: string,
		attachments?: BotAttachment[],
		clientMessageId?: string,
	): Promise<BotGroupMessage> {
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
			{ clientMessageId: clientMessageId ?? null },
		);
		this.#emit({ type: "group.message.created", message: userMessage });

		const botNameById = new Map(allBots.map(b => [b.id, b.name]));
		const buildGroupPrompt = (): string => {
			const history = this.#store
				.listGroupMessages(groupId, 16)
				.map(item => {
					const sender = item.senderKind === "user" ? "User" : (botNameById.get(item.senderBotId ?? "") ?? "Bot");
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
		const hoistedPrompt = targets.length <= MAX_PARALLEL_GROUP_BOTS ? buildGroupPrompt() : null;

		const rootKey = randomUUID();
		const turnId = randomUUID();
		let groupTurns = this.#activeGroupTurnsByGroup.get(groupId);
		if (!groupTurns) {
			groupTurns = new Set();
			this.#activeGroupTurnsByGroup.set(groupId, groupTurns);
		}
		groupTurns.add(turnId);
		const runTarget = async (target: BotProfile, groupPrompt: string): Promise<void> => {
			if (this.#disposed || this.#cancelledGroupTurns.has(turnId) || !this.#store.getGroup(groupId)) return;
			try {
				const { run, promise } = await this.#enqueue(target.id, groupPrompt, "message", null, "queue", {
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
		};
		void (async () => {
			try {
				if (hoistedPrompt !== null) {
					await runWithConcurrency(targets, MAX_PARALLEL_GROUP_BOTS, target => runTarget(target, hoistedPrompt));
				} else {
					for (let offset = 0; offset < targets.length; offset += MAX_PARALLEL_GROUP_BOTS) {
						if (this.#disposed || this.#cancelledGroupTurns.has(turnId) || !this.#store.getGroup(groupId)) break;
						const wave = targets.slice(offset, offset + MAX_PARALLEL_GROUP_BOTS);
						const wavePrompt = buildGroupPrompt();
						await runWithConcurrency(wave, MAX_PARALLEL_GROUP_BOTS, target => runTarget(target, wavePrompt));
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

	#bumpBootGeneration(botId: string): number {
		const next = (this.#bootGenerations.get(botId) ?? 0) + 1;
		this.#bootGenerations.set(botId, next);
		return next;
	}

	#disposeBotSidecars(botId: string): void {
		this.#bumpBootGeneration(botId);
		this.#staleSidecarBots.delete(botId);
		for (const [key, cached] of this.#sidecars) {
			if (cached.botId !== botId && !key.startsWith(`${botId}:`)) continue;
			cached.disposed = true;
			this.#oauth.clearForTransport(cached.sidecar, true);
			cached.sidecar.dispose();
			this.#sidecars.delete(key);
		}
	}

	#evictLruSidecars(excludeBotId?: string): void {
		if (this.#sidecars.size <= this.#maxCachedSidecars) return;
		const idleCandidates = [...this.#sidecars.entries()]
			.filter(
				([key, entry]) =>
					entry.botId !== excludeBotId &&
					key === entry.botId &&
					!this.#running.has(entry.botId) &&
					!this.#active.has(entry.botId) &&
					(this.#queues.get(entry.botId)?.length ?? 0) === 0 &&
					(this.#activeRpcCounts.get(entry.botId) ?? 0) === 0 &&
					!this.#oauth.hasActiveForBot(entry.botId),
			)
			.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
		while (this.#sidecars.size > this.#maxCachedSidecars && idleCandidates.length > 0) {
			const victim = idleCandidates.shift()!;
			victim[1].disposed = true;
			this.#oauth.clearForTransport(victim[1].sidecar, true);
			victim[1].sidecar.dispose();
			this.#sidecars.delete(victim[0]);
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
			suppressNoop?: boolean;
			modelOverride?: string | null;
			precheckCommand?: string | null;
			routineSnapshot?: BotRoutine | null;
			clientMessageId?: string | null;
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
		if (!meta.groupId && meta.source !== "handoff" && !meta.suppressNoop) {
			const message = this.#store.addMessage(botId, "user", meta.displayContent ?? prompt, run.id, {
				source: meta.source,
				routineName: meta.routineName,
				attachments: meta.attachments,
				clientMessageId: meta.clientMessageId ?? null,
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
			attachments: meta.attachments,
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
			...(meta.attachments && meta.attachments.length > 0 ? { attachments: meta.attachments } : {}),
			source: meta.source,
			routineName: meta.routineName,
			groupId: meta.groupId,
			workRef: meta.workRef ?? null,
			suppressNoop: meta.suppressNoop,
			modelOverride: meta.modelOverride ?? null,
			precheckCommand: meta.precheckCommand ?? null,
			routineSnapshot: meta.routineSnapshot ?? null,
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
		if (bot.dailyBudgetUsd != null && bot.dailyBudgetUsd > 0) {
			const spent = this.#store.getBotDailyCostUsd(botId, startOfTodayMs());
			if (spent >= bot.dailyBudgetUsd) {
				const errMsg = `Daily budget limit ($${bot.dailyBudgetUsd.toFixed(2)}) reached (spent $${spent.toFixed(4)} today).`;
				this.#recordAudit(botId, "budget.daily_exceeded", "deny", errMsg, next.run.id);
				const failed = this.#store.updateRun(next.run.id, {
					state: "failed",
					endedAt: Date.now(),
					error: errMsg,
				});
				if (failed) this.#emit({ type: "run.updated", run: failed });
				this.#decrementRootRuns(next.rootKey);
				next.reject?.(new Error(errMsg));
				if ((this.#queues.get(botId)?.length ?? 0) > 0) void this.#drain(botId);
				return;
			}
		}
		this.#running.add(botId);
		this.#currentRunIdByBot.set(botId, next.run.id);
		const runUsage = new BotRunUsageAccumulator();
		this.#runUsage.set(next.run.id, runUsage);
		let current = this.#store.updateRun(next.run.id, { state: "running", startedAt: Date.now() });
		if (current) this.#emit({ type: "run.updated", run: current });
		let replyText = "";
		try {
			// Run precheckCommand serialized inside #drain after acquiring #running & budget checks (#12).
			if (next.precheckCommand?.trim()) {
				const precheck = await runShellPrecheck(next.precheckCommand.trim(), this.#botWorkDir(bot), 15_000);
				if (this.#disposed || this.#cancelledRuns.has(next.run.id)) {
					throw new Error("Run cancelled.");
				}
				if (!precheck.ok) {
					current = this.#store.updateRun(next.run.id, { state: "succeeded", endedAt: Date.now() });
					if (next.run.routineId) {
						const prevFailures = this.#store.getRoutineConsecutiveFailures(next.run.routineId);
						if (next.scheduledFor != null) {
							this.#store.recordRoutineOutcome(
								next.run.routineId,
								botId,
								next.scheduledFor,
								"succeeded",
								next.run.id,
							);
						} else if (prevFailures > 0) {
							this.#store.resetRoutineFailures(next.run.routineId);
						}
						if (prevFailures > 0) {
							const updatedRoutine = this.#store.getRoutine(next.run.routineId);
							if (updatedRoutine) this.#emit({ type: "routine.updated", routine: updatedRoutine });
						}
					}
					next.resolve?.("");
					return;
				}
				if (precheck.stdout.trim() && next.routineSnapshot) {
					next.prompt = wrapRoutinePrompt(next.routineSnapshot, precheck.stdout);
				}
			}
			// Reload staged image attachments from disk when recovering a persisted queued run across restarts.
			if ((!next.images || next.images.length === 0) && next.attachments && next.attachments.length > 0) {
				const reloaded: ImageContent[] = [];
				for (const att of next.attachments) {
					if (att.kind === "image" && att.path) {
						const buf = await fs.readFile(att.path).catch(() => null);
						if (buf && buf.byteLength > 0 && buf.byteLength <= MAX_INLINE_IMAGE_BYTES) {
							reloaded.push({
								type: "image",
								data: buf.toString("base64"),
								mimeType: att.mimeType || "image/png",
							});
						}
					}
				}
				if (reloaded.length > 0) next.images = reloaded;
			}
			for (let attempt = 0; ; attempt += 1) {
				try {
					replyText = await this.#execute(bot, next);
					break;
				} catch (error) {
					const err = error instanceof Error ? error : new Error(String(error));
					const hadApproval = this.#store.hasApprovalForRun(next.run.id);
					const hadToolSteps = this.#store.listToolStepsForRun(next.run.id).length > 0;
					const hadAssistantMessage = !next.groupId && this.#store.hasAssistantMessageForRun(next.run.id);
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
			const usageSnap = runUsage.snapshot();
			current = this.#cancelledRuns.has(next.run.id)
				? this.#store.updateRun(next.run.id, usageSnap)
				: this.#store.updateRun(next.run.id, { state: "succeeded", endedAt: Date.now(), ...usageSnap });
			if (next.run.routineId && current?.state === "succeeded") {
				const prevFailures = this.#store.getRoutineConsecutiveFailures(next.run.routineId);
				if (next.scheduledFor != null) {
					this.#store.recordRoutineOutcome(next.run.routineId, botId, next.scheduledFor, "succeeded", next.run.id);
				} else if (prevFailures > 0) {
					// Manual routine success also resets circuit-breaker failure count (#14).
					this.#store.resetRoutineFailures(next.run.routineId);
				}
				if (prevFailures > 0) {
					const updatedRoutine = this.#store.getRoutine(next.run.routineId);
					if (updatedRoutine) this.#emit({ type: "routine.updated", routine: updatedRoutine });
				}
			}
			// MEM-4: Lightweight post-run takeaway extraction for complex multi-step runs (>=3 tools).
			const suppressedNoop = next.suppressNoop === true && isHeartbeatNoopReply(replyText);
			if (current?.state === "succeeded" && replyText && !suppressedNoop) {
				const steps = this.#store.listToolStepsForRun(next.run.id);
				if (steps.length >= 3 && !steps.some(s => s.toolName === "bot_remember")) {
					const takeaway = extractComplexRunTakeaway(
						next.prompt,
						replyText,
						steps.map(s => s.toolName),
					);
					if (takeaway) {
						const saved = this.#store.addMemoryItem({
							scope: "bot",
							scopeId: botId,
							content: takeaway,
							kind: "procedure",
							pinned: false,
							author: "auto-extract",
							sourceRunId: next.run.id,
						});
						this.#emit({
							type: "memory.updated",
							botId,
							count: saved.count,
							scope: "bot",
							scopeId: botId,
							revision: saved.revision,
						});
					}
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
			const usageSnap = runUsage.snapshot();
			current = this.#cancelledRuns.has(next.run.id)
				? this.#store.updateRun(next.run.id, usageSnap)
				: this.#store.updateRun(next.run.id, {
						state: "failed",
						endedAt: Date.now(),
						error: err.message,
						...usageSnap,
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
					if (failures >= ROUTINE_CIRCUIT_BREAKER_THRESHOLD) {
						const paused = this.#store.updateRoutine(routine.id, { enabled: false, nextRunAt: null });
						if (paused) this.#emit({ type: "routine.updated", routine: paused });
						this.#recordAudit(
							botId,
							"routine.circuit_breaker",
							"deny",
							`Auto-paused "${routine.name}" after ${failures} consecutive failures`,
							next.run.id,
						);
					} else {
						const backoffMs = Math.min(
							ROUTINE_BACKOFF_MAX_MS,
							ROUTINE_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1),
						);
						const backedOffAt = Math.max(routine.nextRunAt ?? 0, Date.now() + backoffMs);
						const updated = this.#store.updateRoutine(routine.id, { nextRunAt: backedOffAt });
						if (updated) this.#emit({ type: "routine.updated", routine: updated });
					}
				}
			}
			next.reject?.(err);
		} finally {
			// On failure/cancellation, abort pending ask_back waiters and cancel non-user children.
			// When the parent turn succeeded cleanly, release only the parent wait edge so a human
			// can still reply directly in chat via answerDelegation (bounded by the 10m timeout).
			for (const child of [...this.#activeDelegations.values()]) {
				if (child.fromRunId !== next.run.id) continue;
				if (child.askBackWaiter) {
					if (current?.state === "succeeded") {
						child.askBackWaiter.releaseEdge();
					} else {
						const w = child.askBackWaiter;
						child.askBackWaiter = undefined;
						clearTimeout(w.timer);
						w.releaseEdge();
						w.reject(new Error("Caller turn ended without answering ask_back."));
					}
				}
				if (current?.state !== "succeeded" && child.deliverTo !== "user") {
					this.#markWorkerDelegationCancelled(child.runId);
					void this.cancelRun(child.runId);
				}
			}
			this.#signalRunExit(next.run.id);
			this.#runUsage.delete(next.run.id);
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
				if ((this.#queues.get(botId)?.length ?? 0) > 0) {
					void this.#drain(botId);
				} else {
					this.#evictLruSidecars();
				}
			}
		}
	}

	#acquireBootSlot(isCancelled?: () => boolean): { promise: Promise<void> | null; cancel: () => void } {
		if (isCancelled?.()) {
			return { promise: Promise.reject(new Error("Run cancelled.")), cancel: () => {} };
		}
		if (this.#activeBoots < this.#maxConcurrentBoots) {
			this.#activeBoots += 1;
			return { promise: null, cancel: () => {} };
		}
		const deferred = Promise.withResolvers<void>();
		const entry = { resolve: deferred.resolve, reject: deferred.reject };
		this.#bootWaiters.push(entry);
		const cancel = () => {
			const idx = this.#bootWaiters.indexOf(entry);
			if (idx >= 0) {
				this.#bootWaiters.splice(idx, 1);
				deferred.reject(new Error("Run cancelled."));
			}
		};
		return { promise: deferred.promise, cancel };
	}

	#releaseBootSlot(): void {
		const next = this.#bootWaiters.shift();
		if (next) {
			next.resolve();
			return;
		}
		this.#activeBoots = Math.max(0, this.#activeBoots - 1);
	}

	#scopeSessionDir(botId: string, scope: string): string {
		const base = path.join(this.#sessionRoot, botId, "sessions");
		if (scope === "chat") {
			const chatDir = path.join(base, "chat");
			// One-time migration of legacy flat `.jsonl` DM sessions into `sessions/chat/` (#5).
			if (!existsSync(chatDir) && existsSync(base)) {
				mkdirSync(chatDir, { recursive: true });
				try {
					for (const name of readdirSync(base)) {
						if (!name.endsWith(".jsonl")) continue;
						try {
							renameSync(path.join(base, name), path.join(chatDir, name));
						} catch {
							// ignore individual file move errors
						}
					}
				} catch {
					// ignore
				}
			}
			mkdirSync(chatDir, { recursive: true });
			return chatDir;
		}
		if (scope.startsWith("group:")) {
			const safeGroupId = scope.slice("group:".length).replace(/[^a-zA-Z0-9._-]/g, "_");
			const groupDir = path.join(base, "groups", safeGroupId);
			mkdirSync(groupDir, { recursive: true });
			return groupDir;
		}
		const ephemeralDir = path.join(base, "ephemeral");
		mkdirSync(ephemeralDir, { recursive: true });
		return ephemeralDir;
	}

	async #switchSidecarScope(cached: CachedSidecar, bot: BotProfile, scope: string): Promise<boolean> {
		const client = cached.sidecar.rpcClient;
		if (!client) return false;
		const isEphemeral = scope === "routine" || scope === "handoff";
		const wantsFresh = isEphemeral || (scope === "chat" && this.#freshSessionBots.has(bot.id));
		if (cached.currentScope === scope && !wantsFresh) return true;
		try {
			if (cached.currentScope !== "routine" && cached.currentScope !== "handoff") {
				const stateRes = await client
					.command({ type: "get_state" }, timeoutForCommand({ type: "get_state" }) ?? 30_000)
					.catch(() => null);
				const data =
					stateRes && stateRes.success !== false && stateRes.data && typeof stateRes.data === "object"
						? (stateRes.data as Record<string, unknown>)
						: null;
				if (typeof data?.sessionFile === "string" && data.sessionFile) {
					cached.scopeSessions.set(cached.currentScope, data.sessionFile);
					this.#store.setSetting(`session_file:${bot.id}:${cached.currentScope}`, data.sessionFile);
				}
			}
			const persistedPath = !wantsFresh
				? cached.scopeSessions.get(scope) || this.#store.getSetting(`session_file:${bot.id}:${scope}`) || undefined
				: undefined;
			const validPersisted = persistedPath && existsSync(persistedPath) ? persistedPath : undefined;
			if (!wantsFresh && !validPersisted) {
				// No known session file for this scope yet: recycle into this scope's isolated session dir so --continue only reads this scope (#5).
				return false;
			}
			const switchCmd: RpcCommand = validPersisted
				? { type: "switch_session", sessionPath: validPersisted }
				: { type: "new_session" };
			const switchRes = await client.command(switchCmd, timeoutForCommand(switchCmd) ?? 60_000);
			if (switchRes && switchRes.success === false) return false;
			cached.currentScope = scope;
			if (scope === "chat") this.#freshSessionBots.delete(bot.id);
			return true;
		} catch {
			return false;
		}
	}

	async #getSidecar(
		bot: BotProfile,
		group: BotGroup | null,
		scope: string,
		isCancelled?: () => boolean,
		registerCancel?: (fn: () => void) => void,
	): Promise<CachedSidecar> {
		if (this.#disposed || isCancelled?.()) throw new Error("Run cancelled.");
		const isEphemeral = scope === "routine" || scope === "handoff";
		const cwd = group?.workDir?.trim() || this.#botWorkDir(bot);
		const key = bot.id;
		const existing = this.#sidecars.get(key);
		if (existing && !existing.disposed && existing.sidecar.status === "ready") {
			await existing.ready;
			if (existing.cwd === cwd) {
				const switched = await this.#switchSidecarScope(existing, bot, scope);
				if (switched) {
					existing.lastUsedAt = Date.now();
					return existing;
				}
			}
			// Different cwd or uninitialized scope: recycle cleanly into the scope's own --session-dir (#5).
			existing.disposed = true;
			existing.sidecar.dispose();
			this.#sidecars.delete(key);
		} else if (existing) {
			existing.disposed = true;
			existing.sidecar.dispose();
			this.#sidecars.delete(key);
		}
		const inflight = this.#pendingBoots.get(key);
		if (inflight) {
			const shared = await inflight.catch(() => null);
			if (shared && !shared.disposed && shared.sidecar.status === "ready" && shared.cwd === cwd) {
				const switched = await this.#switchSidecarScope(shared, bot, scope);
				if (switched) {
					shared.lastUsedAt = Date.now();
					return shared;
				}
			}
		}

		const bootGen = this.#bootGenerations.get(bot.id) ?? 0;
		const assertBootStillValid = () => {
			if (
				this.#disposed ||
				isCancelled?.() ||
				(this.#bootGenerations.get(bot.id) ?? 0) !== bootGen ||
				!this.#store.getBot(bot.id)
			) {
				throw new Error("Run cancelled.");
			}
		};

		let bootPromise: Promise<CachedSidecar> | undefined;
		bootPromise = (async () => {
			let slotHeld = false;
			let sidecar: LocalBotSidecar | null = null;
			try {
				const slot = this.#acquireBootSlot(isCancelled);
				if (!slot.promise) {
					slotHeld = true;
				} else {
					registerCancel?.(slot.cancel);
					await slot.promise;
					slotHeld = true;
				}
				assertBootStillValid();
				mkdirSync(cwd, { recursive: true });
				const sessionDir = this.#scopeSessionDir(bot.id, scope);
				const overlayDir = path.join(this.#sessionRoot, bot.id);
				mkdirSync(overlayDir, { recursive: true });
				const overlayPath = path.join(overlayDir, "bot-config.yml");
				await fs.writeFile(overlayPath, buildBotConfigOverlayYaml(bot), "utf8");
				assertBootStillValid();

				const bootStartedAt = Date.now();
				const memorySummary = this.#store.pinnedMemorySummary(this.#memoryScopes(bot.id, group?.id ?? null), 3_000);
				const systemPrompt = buildBotIdentityPrompt(bot, memorySummary, group);
				const effectivePolicy = resolveEffectiveApprovalMode(
					bot.approvalMode,
					this.#store.getWorkspaceSettings().defaultApprovalMode,
				);
				const approvalFlag = sidecarApprovalModeFor(effectivePolicy);

				const fresh = isEphemeral || (scope === "chat" && this.#freshSessionBots.has(bot.id));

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

				assertBootStillValid();
				sidecar = this.#createSidecar({ cwd, fresh, flags });
				this.#bootingSidecars.add(sidecar);
				// Capture sidecar stderr diagnostics to batched persistent bot_logs + coalesced live log events (OBS-2).
				sidecar.on("stderr", (chunk: string) => {
					const runId = this.#currentRunIdByBot.get(bot.id) ?? null;
					for (const line of String(chunk ?? "").split(/\r?\n/)) {
						if (!line.trim()) continue;
						this.#queueStderrLog(bot.id, line, runId);
					}
				});
				sidecar.on("status", (statusPayload: SidecarStatusPayload) => {
					if (statusPayload.status === "exited" || statusPayload.status === "error") {
						this.#store.flushLogs();
						this.#flushCoalescedStderrBroadcasts();
					}
				});
				// Support OAuth `open_url`, manual code `input`, and `cancel` UI requests both inside and outside prompt turns.
				const currentSidecar = sidecar;
				sidecar.on("extensionUi", (request: ExtensionUIRequest) => {
					this.#oauth.handleExtensionUi(bot.id, currentSidecar, request);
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
				assertBootStillValid();

				const client = sidecar.rpcClient;
				if (!client) throw new Error("Bot RPC client is unavailable.");
				const setToolsRes = await client.command({
					type: "set_host_tools",
					tools: botHostToolDefinitions(Boolean(bot.isMain)),
				});
				if (setToolsRes && setToolsRes.success === false) {
					throw new Error(setToolsRes.error ?? "Failed to register bot host tools.");
				}
				assertBootStillValid();
				if (scope === "chat") this.#freshSessionBots.delete(bot.id);

				const scopeSessions = new Map<string, string>();
				if (!isEphemeral) {
					const stateRes = await client
						.command({ type: "get_state" }, timeoutForCommand({ type: "get_state" }) ?? 30_000)
						.catch(() => null);
					const data =
						stateRes && stateRes.success !== false && stateRes.data && typeof stateRes.data === "object"
							? (stateRes.data as Record<string, unknown>)
							: null;
					if (typeof data?.sessionFile === "string" && data.sessionFile) {
						scopeSessions.set(scope, data.sessionFile);
						this.#store.setSetting(`session_file:${bot.id}:${scope}`, data.sessionFile);
					}
				}
				assertBootStillValid();

				const cached: CachedSidecar = {
					key,
					botId: bot.id,
					cwd,
					overlayPath,
					currentScope: scope,
					scopeSessions,
					sidecar,
					ready: Promise.resolve(),
					lastUsedAt: Date.now(),
					lastInjectedMemoryAt: bootStartedAt,
					injectedScopes: new Set(group ? ["bot", `group:${group.id}`] : ["bot"]),
					disposed: false,
				};
				const currentExisting = this.#sidecars.get(key);
				if (
					currentExisting &&
					!currentExisting.disposed &&
					currentExisting.sidecar.status === "ready" &&
					currentExisting.cwd === cwd
				) {
					cached.disposed = true;
					sidecar.dispose();
					return currentExisting;
				}
				if (currentExisting && currentExisting !== cached) {
					currentExisting.disposed = true;
					currentExisting.sidecar.dispose();
				}
				// Evict cached sidecar on crash/restart so the next run cleanly re-registers host tools.
				const onLifecycleDrop = (payload: SidecarStatusPayload) => {
					if (payload.status === "restarting" || payload.status === "error" || payload.status === "exited") {
						this.#oauth.clearForTransport(cached.sidecar, true);
						if (this.#sidecars.get(key) === cached) {
							cached.disposed = true;
							this.#sidecars.delete(key);
							queueMicrotask(() => cached.sidecar.dispose());
						}
					}
				};
				sidecar.on("status", onLifecycleDrop);
				this.#sidecars.set(key, cached);
				this.#evictLruSidecars(bot.id);
				return cached;
			} catch (error) {
				if (sidecar) {
					this.#bootingSidecars.delete(sidecar);
					sidecar.dispose();
				}
				throw error;
			} finally {
				if (slotHeld) this.#releaseBootSlot();
				if (this.#pendingBoots.get(key) === bootPromise) {
					this.#pendingBoots.delete(key);
				}
			}
		})();

		this.#pendingBoots.set(key, bootPromise);
		try {
			return await bootPromise;
		} finally {
			if (this.#pendingBoots.get(key) === bootPromise) {
				this.#pendingBoots.delete(key);
			}
		}
	}

	async #execute(bot: BotProfile, queued: QueuedRun): Promise<string> {
		const group = queued.groupId ? this.#store.getGroup(queued.groupId) : null;
		const isRoutine = queued.run.trigger === "routine" || queued.source === "routine";
		const scope = isRoutine
			? "routine"
			: queued.source === "handoff"
				? "handoff"
				: group
					? `group:${group.id}`
					: "chat";
		const done = Promise.withResolvers<string>();
		done.promise.catch(() => {});
		let aborted = false;
		let settled = false;
		let abortSidecar: (() => void) | null = null;
		let cleanupListeners: (() => void) | null = null;

		let cancelBootWait: (() => void) | null = null;
		const cancelActive = () => {
			if (aborted) return;
			aborted = true;
			cancelBootWait?.();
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

		const bootRace = this.#getSidecar(
			bot,
			group,
			scope,
			() => aborted || this.#cancelledRuns.has(queued.run.id),
			fn => {
				cancelBootWait = fn;
			},
		);
		void bootRace.then(
			cachedBoot => {
				if (aborted && isRoutine && !this.#running.has(bot.id) && this.#sidecars.get(bot.id) === cachedBoot) {
					this.#sidecars.delete(bot.id);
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
			if (this.#sidecars.get(bot.id) !== cached) {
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
				if (queued.suppressNoop) return;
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
					const runUsage = this.#runUsage.get(queued.run.id);
					runUsage?.recordAssistantMessage(event.message);
					const liveBot = this.#store.getBot(bot.id) ?? bot;
					if (
						runUsage &&
						liveBot.maxRunCostUsd != null &&
						liveBot.maxRunCostUsd > 0 &&
						runUsage.costUsd > liveBot.maxRunCostUsd
					) {
						const errMsg = `Run exceeded max cost limit ($${liveBot.maxRunCostUsd.toFixed(2)}, spent $${runUsage.costUsd.toFixed(4)}).`;
						this.#recordAudit(bot.id, "budget.run_exceeded", "deny", errMsg, queued.run.id);
						client.fire({ type: "abort" });
						finish(undefined, new BotRunError(errMsg, { retryable: false, status: "error" }));
						return;
					}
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
						const suppressSilent = queued.suppressNoop === true && isHeartbeatNoopReply(text);
						if (!queued.groupId && !suppressSilent) {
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
					const rawPreview = formatToolPreview(event.result);
					const preview = rawPreview !== null ? redactBotSecrets(rawPreview) : null;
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
			if (request.method === "open_url" || request.method === "cancel" || isOAuthInputRequest(request)) return;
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
				if (
					AUTO_APPROVE_HOST_TOOLS.has(parsed.toolName) ||
					isReadOnlyPluginsApproval(parsed.toolName, parsed.body) ||
					isReadOnlyMemoryApproval(parsed.toolName, parsed.body)
				) {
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
			const rawTimeoutSec = latestBot.approvalTimeoutSec ?? 600;
			// Always enforce a finite approval timeout (>= 30s) so approvals can never freeze a bot queue permanently (#3).
			const timeoutSec = rawTimeoutSec > 0 ? Math.max(30, rawTimeoutSec) : 600;
			const expiresAt = Date.now() + timeoutSec * 1000;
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
			const approvalTimer = setTimeout(
				() => this.#settleApproval(approval.id, false, "timed_out"),
				timeoutSec * 1000,
			);
			approvalTimer.unref();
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
					const suppressSilent = queued.suppressNoop === true && isHeartbeatNoopReply(fallbackText);
					if (!finalAssistantText && fallbackText && !PUNCTUATION_ONLY_RE.test(fallbackText)) {
						finalAssistantText = fallbackText;
						if (!queued.groupId && !suppressSilent) {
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
		const runUsage = this.#runUsage.get(queued.run.id);
		let beforeStats = null;
		let appliedModelOverride = false;
		let previousModel: { provider: string; modelId: string } | null = bot.model
			? parseQualifiedModel(bot.model)
			: null;
		try {
			if (queued.modelOverride) {
				const parsedOverride = parseQualifiedModel(queued.modelOverride);
				if (parsedOverride) {
					if (!previousModel) {
						const stateRes = await client
							.command({ type: "get_state" }, timeoutForCommand({ type: "get_state" }) ?? 30_000)
							.catch(() => null);
						const data = stateRes && stateRes.success !== false && isRecord(stateRes.data) ? stateRes.data : null;
						const modelObj = isRecord(data?.model) ? data.model : null;
						if (
							typeof modelObj?.provider === "string" &&
							modelObj.provider &&
							typeof modelObj?.id === "string" &&
							modelObj.id
						) {
							previousModel = { provider: modelObj.provider, modelId: modelObj.id };
						}
					}
					const setModelCmd: RpcCommand = {
						type: "set_model",
						provider: parsedOverride.provider,
						modelId: parsedOverride.modelId,
					};
					await client.command(setModelCmd, timeoutForCommand(setModelCmd) ?? 30_000).catch(() => null);
					appliedModelOverride = true;
				}
			}
			const beforeRes = await client.command({ type: "get_session_stats" }, 30_000).catch(() => null);
			if (beforeRes && beforeRes.success !== false) {
				beforeStats = extractSessionStatsSample(beforeRes.data);
			}
			const memScopes = this.#memoryScopes(bot.id, queued.groupId);
			const memQueryAt = Date.now();
			const recalledMem = this.#store.searchMemories(memScopes, queued.prompt, 8);
			const recentRaw = this.#store.recentMemoryUpdates(memScopes, Math.max(0, cached.lastInjectedMemoryAt - 1), 10);
			const extraPinned =
				queued.groupId && !cached.injectedScopes.has(`group:${queued.groupId}`)
					? this.#store.listMemories({ scope: "group", scopeId: queued.groupId, limit: 20 }).filter(m => m.pinned)
					: [];
			if (queued.groupId) cached.injectedScopes.add(`group:${queued.groupId}`);
			const recentMem = [...extraPinned, ...recentRaw];
			const liveMemBlock = formatLiveMemoryContext(recalledMem, recentMem, 2_800);
			cached.lastInjectedMemoryAt = Math.max(memQueryAt, ...recentRaw.map(m => m.updatedAt));
			const connectorNotes = !queued.groupId ? this.#pendingConnectorNotes.get(bot.id) : undefined;
			if (connectorNotes) this.#pendingConnectorNotes.delete(bot.id);
			const connectorBlock = formatConnectorNotesBlock(connectorNotes);
			const promptMessage = `${liveMemBlock}${connectorBlock}${queued.prompt}`;
			try {
				promptId = client.fire({
					type: "prompt",
					message: promptMessage,
					...(queued.images && queued.images.length > 0 ? { images: queued.images } : {}),
				});
			} catch (cause) {
				finish(
					undefined,
					new BotRunError(cause instanceof Error ? cause.message : String(cause), { retryable: false }),
				);
			}
			const result = await done.promise;
			if (runUsage && (runUsage.totalTokens === 0 || runUsage.costUsd === 0)) {
				const afterRes = await client.command({ type: "get_session_stats" }, 30_000).catch(() => null);
				if (afterRes && afterRes.success !== false) {
					runUsage.applySessionStatsDelta(beforeStats, extractSessionStatsSample(afterRes.data));
				}
			}
			return result;
		} finally {
			if (appliedModelOverride) {
				const restored = previousModel ?? (bot.model ? parseQualifiedModel(bot.model) : null);
				if (restored && !cached.disposed) {
					const restoreModelCmd: RpcCommand = {
						type: "set_model",
						provider: restored.provider,
						modelId: restored.modelId,
					};
					const restoreRes = await client
						.command(restoreModelCmd, timeoutForCommand(restoreModelCmd) ?? 30_000)
						.catch(() => null);
					if (!restoreRes || restoreRes.success === false) {
						this.#staleSidecarBots.add(bot.id);
					}
				} else {
					this.#staleSidecarBots.add(bot.id);
				}
			}
		}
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
			!isReadOnlyHostToolCall(request.toolName, args) &&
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
				const rawScope = typeof args.scope === "string" ? args.scope : "";
				const scope: BotMemoryScope =
					rawScope === "user" || rawScope === "team" || rawScope === "group" || rawScope === "bot"
						? rawScope
						: queued.groupId
							? "group"
							: "bot";
				const scopeId =
					scope === "user" || scope === "team"
						? "global"
						: scope === "group"
							? (queued.groupId ?? bot.id)
							: bot.id;
				const rawKind = typeof args.kind === "string" ? args.kind : "";
				const kind: BotMemoryKind =
					rawKind === "fact" ||
					rawKind === "preference" ||
					rawKind === "procedure" ||
					rawKind === "decision" ||
					rawKind === "note"
						? rawKind
						: "fact";
				const pinned = args.pinned === true;
				const res = this.#store.addMemoryItem({
					scope,
					scopeId,
					content: text,
					kind,
					pinned,
					author: bot.name,
					sourceRunId: queued.run.id,
				});
				this.#emit({
					type: "memory.updated",
					botId: bot.id,
					count: res.count,
					scope: res.item.scope,
					scopeId: res.item.scopeId,
					revision: res.revision,
				});
				return res.deduplicated ? `Updated existing ${scope} memory.` : `Saved to ${scope} memory.`;
			}
			case "bot_recall": {
				const query = typeof args.query === "string" ? args.query : "";
				const rawScope = typeof args.scope === "string" ? args.scope : "";
				const scopes: BotMemoryScopeRef[] =
					rawScope === "user" || rawScope === "team"
						? [{ scope: rawScope, scopeId: "global" }]
						: rawScope === "group" && queued.groupId
							? [{ scope: "group", scopeId: queued.groupId }]
							: rawScope === "bot"
								? [{ scope: "bot", scopeId: bot.id }]
								: this.#memoryScopes(bot.id, queued.groupId);
				const matches = this.#store.searchMemories(scopes, query, 15);
				return matches.length > 0
					? matches
							.map(item => `- [${item.scope}/${item.kind}${item.pinned ? "/pinned" : ""}] ${item.content}`)
							.join("\n")
					: "No matching memory entries.";
			}
			case "bot_save_skill": {
				const skill = validateAndFormatBotSkill(args);
				let savedViaRpc = false;
				if (this.#ompEcosystem?.runGuiRpc) {
					const created = await this.#ompEcosystem
						.runGuiRpc(
							{
								type: "manage_skill",
								action: "create",
								name: skill.name,
								description: skill.description,
								body: skill.markdown,
							},
							15_000,
						)
						.catch(() => null);
					if (created?.success) {
						savedViaRpc = true;
					} else {
						const updated = await this.#ompEcosystem
							.runGuiRpc(
								{
									type: "manage_skill",
									action: "update",
									name: skill.name,
									description: skill.description,
									body: skill.markdown,
								},
								15_000,
							)
							.catch(() => null);
						if (updated?.success) savedViaRpc = true;
					}
				}
				if (!savedViaRpc) {
					const agentRoot = resolveAgentDir();
					const skillFile = path.join(agentRoot, "managed-skills", skill.name, "SKILL.md");
					await fs.mkdir(path.dirname(skillFile), { recursive: true, mode: 0o700 });
					await fs.writeFile(skillFile, skill.markdown, { encoding: "utf8", mode: 0o600 });
				}
				// Always reload all bot & GUI sidecars so the newly saved skill is immediately visible (#23).
				await this.#reloadOtherPlugins(null);
				this.#recordAudit(bot.id, "skill.save", "info", `${skill.name}: ${skill.description}`, queued.run.id);
				return `Saved reusable managed skill "${skill.name}".`;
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
				if (queued.groupId && this.#store.getGroup(queued.groupId)) {
					const groupMessage = this.#store.addGroupMessage(
						queued.groupId,
						"bot",
						bot.id,
						"",
						[],
						"visible",
						queued.run.id,
						undefined,
						{ viewCard },
					);
					this.#emit({ type: "group.message.created", message: groupMessage });
				} else {
					const message = this.#store.addMessage(bot.id, "assistant", "", queued.run.id, {
						source: queued.source,
						viewCard,
					});
					this.#emit({ type: "message.created", message });
				}
				return "The view card is displayed on screen.";
			}
			case "omp_plugins": {
				const bridge = this.#createOmpBridge(activeSidecar, bot.id, { allowGuiFallback: false });
				const emitConnectorCard = (data: ConnectorCardPayload, title?: string) => {
					if (data.items.length === 0 && !data.unavailableReason) return;
					const viewCard: BotViewCard = {
						id: randomUUID(),
						title: title || undefined,
						kind: "connectors",
						data,
					};
					if (queued.groupId && this.#store.getGroup(queued.groupId)) {
						const groupMsg = this.#store.addGroupMessage(
							queued.groupId,
							"bot",
							bot.id,
							"",
							[],
							"visible",
							queued.run.id,
							undefined,
							{ viewCard },
						);
						this.#emit({ type: "group.message.created", message: groupMsg });
					} else {
						const msg = this.#store.addMessage(bot.id, "assistant", "", queued.run.id, {
							source: queued.source,
							viewCard,
						});
						this.#emit({ type: "message.created", message: msg });
					}
				};
				return await runOmpPluginsToolAction(bridge, args, {
					emitCard: emitConnectorCard,
					withReauthTracking: (connectorId, fn) => this.#oauth.withReauthTracking(bot.id, connectorId, fn),
					afterMutation: (input, result) =>
						this.#afterConnectorMutation(input, result, {
							botId: bot.id,
							runId: queued.run.id,
							recordConversationNote: false,
						}),
				});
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
				const spec = buildLocalShellSpawnSpec(command, { loginShell: true });
				const child = spawn(spec.command, spec.args, {
					cwd,
					detached: spec.detached,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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
				const res = this.#store.addMemoryItem({
					scope: "bot",
					scopeId: target.id,
					content: `[Note from ${bot.name}] ${note}`,
					kind: "note",
					pinned: false,
					author: bot.name,
					sourceRunId: queued.run.id,
				});
				this.#emit({
					type: "memory.updated",
					botId: target.id,
					count: res.count,
					scope: "bot",
					scopeId: target.id,
					revision: res.revision,
				});
				return `Note saved for ${target.name}.`;
			}
			case "delegate_work": {
				runTimer?.pause();
				let entry: ActiveDelegationEntry | undefined;
				let result: string;
				try {
					// #startDelegation synchronously reserves the wait-for edge before any await (#1).
					entry = await this.#startDelegation(bot, queued, args, "sync");
					result = await Promise.race([
						entry.promise,
						this.#getRunExitPromise(queued.run.id).then(() => {
							throw new Error("Caller run ended while waiting on delegation.");
						}),
					]);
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
					return `Delivered #${entry.workRef} (${entry.toBotName}) directly to the user.`;
				}
				return `[#${entry.workRef} from ${entry.toBotName}]: ${result || "(completed with empty response)"}`;
			}
			case "dispatch_work": {
				const entry = await this.#startDelegation(bot, queued, args, "async");
				return JSON.stringify({
					workRef: entry.workRef,
					delegationId: entry.id,
					to: entry.toBotName,
					deliverTo: entry.deliverTo,
					status: "running",
				});
			}
			case "wait_work": {
				const rawRefs = Array.isArray(args.work_refs) ? args.work_refs : [];
				const refs = [
					...new Set(
						rawRefs
							.filter((item): item is string => typeof item === "string")
							.map(ref => ref.trim().replace(/^#/, ""))
							.filter(Boolean),
					),
				];
				if (refs.length === 0) throw new Error("work_refs must contain at least one work reference.");
				type WaitItemResult = {
					workRef: string;
					to?: string;
					state: string;
					result?: string;
					question?: string;
				};
				const resultsByRef = new Map<string, WaitItemResult>();
				const pendingEntries: ActiveDelegationEntry[] = [];
				let immediateAskBack = false;
				for (const ref of refs) {
					const entry = this.#activeDelegations.get(ref);
					if (!entry) {
						const stored = this.#store
							.listDelegations(200)
							.find(d => d.workRef === ref && d.fromBotId === bot.id);
						resultsByRef.set(
							ref,
							stored
								? { workRef: stored.workRef, state: stored.state, result: stored.result ?? "" }
								: { workRef: ref, state: "missing", result: "Delegation not found." },
						);
						continue;
					}
					if (entry.fromBotId !== bot.id) {
						throw new Error(`Delegation #${ref} belongs to another bot.`);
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
					pendingEntries.push(entry);
				}
				if (immediateAskBack) {
					for (const entry of pendingEntries) {
						resultsByRef.set(entry.workRef, {
							workRef: entry.workRef,
							to: entry.toBotName,
							state: "running",
						});
					}
					return JSON.stringify({ results: refs.map(ref => resultsByRef.get(ref)!) });
				}
				const activeEntries: ActiveDelegationEntry[] = [];
				for (const entry of pendingEntries) {
					if (wouldCreateWaitCycle(this.#waitingOnBots, bot.id, entry.toBotId)) {
						// Cancel the cyclic queued/running task so it is not left orphaned (#1).
						this.#markWorkerDelegationCancelled(entry.runId);
						void this.cancelRun(entry.runId);
						resultsByRef.set(entry.workRef, {
							workRef: entry.workRef,
							to: entry.toBotName,
							state: "failed",
							result: `Wait cycle detected: ${entry.toBotName} is already waiting on ${bot.name}.`,
						});
						continue;
					}
					activeEntries.push(entry);
				}
				if (activeEntries.length > 0) {
					runTimer?.pause();
					const waitTargets = new Set<string>();
					const releaseWaitTarget = (targetBotId: string) => {
						if (!waitTargets.delete(targetBotId)) return;
						this.#removeWaitEdge(bot.id, targetBotId);
					};
					const releaseAllWaitTargets = () => {
						for (const targetBotId of [...waitTargets]) releaseWaitTarget(targetBotId);
					};
					for (const entry of activeEntries) {
						if (!waitTargets.has(entry.toBotId)) {
							this.#addWaitEdge(bot.id, entry.toBotId);
							waitTargets.add(entry.toBotId);
						}
					}
					const anyAskBack = Promise.withResolvers<void>();
					const cleanups: Array<() => void> = [];
					try {
						const allDone = Promise.all(
							activeEntries.map(async entry => {
								const listener = {
									onAskBack: (question: string) => {
										// Waking wait_work releases ALL wait edges held by this call synchronously.
										releaseAllWaitTargets();
										if (!resultsByRef.has(entry.workRef)) {
											resultsByRef.set(entry.workRef, {
												workRef: entry.workRef,
												to: entry.toBotName,
												state: "waiting",
												question,
											});
										}
										anyAskBack.resolve();
									},
									getInterruptibleEdges: () =>
										[...waitTargets].map(targetBotId => ({ from: bot.id, to: targetBotId })),
								};
								entry.askBackListeners.add(listener);
								cleanups.push(() => entry.askBackListeners.delete(listener));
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
						await Promise.race([allDone, anyAskBack.promise, this.#getRunExitPromise(queued.run.id)]);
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
						releaseAllWaitTargets();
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
				// Reject if caller run failed or was cancelled; allow succeeded caller turns so
				// the user can still reply directly in chat via answerDelegation.
				const parentRun = this.#store.getRun(entry.fromRunId);
				if (!parentRun || parentRun.state === "failed" || parentRun.state === "cancelled") {
					throw new Error("Caller run has already finished; proceed with best-effort assumptions.");
				}
				const parentActive = !isTerminalRunState(parentRun.state);
				if (parentActive) {
					const ignoreInterruptibleEdges = [...entry.askBackListeners].flatMap(listener =>
						listener.getInterruptibleEdges(),
					);
					if (wouldCreateWaitCycle(this.#waitingOnBots, bot.id, entry.fromBotId, ignoreInterruptibleEdges)) {
						throw new Error("Wait cycle detected while calling ask_back; proceed with best-effort assumptions.");
					}
				}
				const waiter = Promise.withResolvers<string>();
				let edgeReleased = !parentActive;
				const releaseEdge = () => {
					if (edgeReleased) return;
					edgeReleased = true;
					this.#removeWaitEdge(bot.id, entry.fromBotId);
				};
				const timer = setTimeout(() => {
					if (entry.askBackWaiter?.resolve === waiter.resolve) {
						entry.askBackWaiter = undefined;
						releaseEdge();
						waiter.reject(new Error("Timed out waiting for answer_work."));
					}
				}, 10 * 60_000);
				timer.unref?.();
				entry.askBackWaiter = { question, resolve: waiter.resolve, reject: waiter.reject, releaseEdge, timer };
				const waiting = this.#store.updateDelegation(entry.id, { state: "waiting", result: question });
				if (waiting) this.#emit({ type: "delegation.updated", delegation: waiting });
				// Fire wait_work listeners first so interruptible A -> * wait edges are released synchronously before B -> A is added.
				for (const listener of [...entry.askBackListeners]) listener.onAskBack(question);
				if (parentActive && !edgeReleased) {
					this.#addWaitEdge(bot.id, entry.fromBotId);
				}
				runTimer?.pause();
				const canResumeDelegation = () =>
					!entry.cancelled &&
					!runTimer?.isStale() &&
					!this.#disposed &&
					this.#active.get(bot.id)?.runId === queued.run.id &&
					this.#delegationByWorkerRunId.get(queued.run.id) === entry;
				let answer: string;
				try {
					answer = await waiter.promise;
				} catch (error) {
					if (canResumeDelegation()) {
						const resumed = this.#store.updateDelegation(entry.id, { state: "running", result: null });
						if (resumed) this.#emit({ type: "delegation.updated", delegation: resumed });
					}
					throw error;
				} finally {
					clearTimeout(timer);
					releaseEdge();
					if (entry.askBackWaiter?.resolve === waiter.resolve) {
						entry.askBackWaiter = undefined;
					}
					runTimer?.resume();
				}
				return `[Answer for #${entry.workRef}]: ${answer}`;
			}
			case "answer_work": {
				const ref = typeof args.work_ref === "string" ? args.work_ref.trim().replace(/^#/, "") : "";
				const answer = typeof args.answer === "string" ? args.answer.trim() : "";
				if (!ref || !answer) throw new Error("work_ref and answer are required.");
				const entry = this.#activeDelegations.get(ref);
				if (!entry?.askBackWaiter) throw new Error(`No waiting ask_back found for #${ref}.`);
				if (entry.fromBotId !== bot.id) throw new Error(`Delegation #${ref} belongs to another bot.`);
				const workerActive =
					!entry.cancelled &&
					!this.#disposed &&
					this.#active.get(entry.toBotId)?.runId === entry.runId &&
					this.#delegationByWorkerRunId.get(entry.runId) === entry;
				const waiter = entry.askBackWaiter;
				entry.askBackWaiter = undefined;
				clearTimeout(waiter.timer);
				// Synchronously release the ask_back wait edge before resolving so an immediate wait_work never sees a stale edge (#1).
				waiter.releaseEdge();
				if (!workerActive) {
					waiter.reject(new Error("Delegated worker run is no longer active."));
					throw new Error(`Delegation #${ref} is no longer active.`);
				}
				const resumed = this.#store.updateDelegation(entry.id, { state: "running", result: null });
				if (resumed) this.#emit({ type: "delegation.updated", delegation: resumed });
				waiter.resolve(answer);
				return `Answered #${ref}.`;
			}
			case "cancel_work": {
				const ref = typeof args.work_ref === "string" ? args.work_ref.trim().replace(/^#/, "") : "";
				if (!ref) throw new Error("work_ref is required.");
				const entry = this.#activeDelegations.get(ref);
				if (!entry) throw new Error(`Active delegation #${ref} not found.`);
				if (entry.fromBotId !== bot.id) throw new Error(`Delegation #${ref} belongs to another bot.`);
				entry.cancelled = true;
				if (entry.askBackWaiter) {
					clearTimeout(entry.askBackWaiter.timer);
					entry.askBackWaiter.releaseEdge();
					entry.askBackWaiter.reject(new Error("Delegation cancelled."));
					entry.askBackWaiter = undefined;
				}
				await this.cancelRun(entry.runId);
				const cancelled = this.#store.updateDelegation(entry.id, { state: "cancelled", result: "Cancelled" });
				if (cancelled) this.#emit({ type: "delegation.updated", delegation: cancelled });
				return `Cancelled #${ref}.`;
			}
			case "create_bot": {
				const liveActor = this.#store.getBot(bot.id) ?? bot;
				if (!liveActor.isMain) throw new Error("Only the Main Bot (Chief) can create bots.");
				let parsed = parseCreateBotToolArgs(liveActor, args, {
					hostMode: "local",
					workspaceDefaultApprovalMode: this.#store.getWorkspaceSettings().defaultApprovalMode,
					requireInstructions: true,
				});
				if (parsed.requiresApproval) {
					const approvedReasons = new Set(parsed.escalationReasons);
					const approved = await this.#requestInlineToolApproval(
						liveActor,
						queued,
						`${parsed.name}: ${parsed.escalationReasons.join("; ")}`,
						`Create bot "${parsed.name}" (approvalMode: ${parsed.approvalMode})`,
						runTimer,
					);
					if (!approved) {
						throw new Error("Creating this bot was denied by the user.");
					}
					if (this.#disposed || runTimer?.isStale() || this.#active.get(bot.id)?.runId !== queued.run.id) {
						throw new Error("Run ended before bot could be created.");
					}
					const freshActor = this.#store.getBot(bot.id);
					if (!freshActor?.isMain) throw new Error("Only the Main Bot (Chief) can create bots.");
					if (this.#store.getComputer(freshActor.id, this.#botWorkDir(freshActor)).takeover) {
						throw new Error(
							"Control is currently held by the user (Takeover mode). Wait until the user releases control before making changes.",
						);
					}
					const recheck = parseCreateBotToolArgs(freshActor, args, {
						hostMode: "local",
						workspaceDefaultApprovalMode: this.#store.getWorkspaceSettings().defaultApprovalMode,
						requireInstructions: true,
					});
					const unapproved = recheck.escalationReasons.filter(reason => !approvedReasons.has(reason));
					if (unapproved.length > 0) {
						throw new Error(
							`Configuration changed while approval was pending (${unapproved.join("; ")}); please retry.`,
						);
					}
					parsed = recheck;
				}
				const created = this.createBot({
					name: parsed.name,
					role: parsed.role,
					instructions: parsed.instructions,
					model: parsed.model,
					avatarShape: parsed.avatarShape,
					avatarColor: parsed.avatarColor,
					approvalMode: parsed.approvalMode,
				});
				const checkIn = this.#store.addMessage(
					created.id,
					"assistant",
					buildSubBotCheckInMessage(created, liveActor.name),
					null,
					{ source: "handoff", senderBotId: liveActor.id },
				);
				this.#emit({ type: "message.created", message: checkIn });
				return JSON.stringify({ bot: created });
			}
			case "configure_self":
			case "update_bot": {
				const isSelf = request.toolName === "configure_self";
				const ref = typeof args.bot === "string" ? args.bot.trim() : "";
				if (!isSelf && !ref) throw new Error("bot name or id is required for update_bot.");
				const liveActor = this.#store.getBot(bot.id) ?? bot;
				const target = isSelf ? liveActor : this.#resolveBot(ref);
				if (!isSelf && !liveActor.isMain && target.id !== liveActor.id) {
					throw new Error("Only Chief can edit other bots.");
				}
				const workspaceDefault = this.#store.getWorkspaceSettings().defaultApprovalMode;
				const parsed = parseBotConfigToolArgs(target, args, {
					hostMode: "local",
					workspaceDefaultApprovalMode: workspaceDefault,
				});
				if (parsed.changes.length === 0) {
					return JSON.stringify({ updated: false, message: "No configuration changes were needed." });
				}
				let finalParsed = parsed;
				if (parsed.requiresApproval) {
					const approvedReasons = new Set(parsed.escalationReasons);
					const approved = await this.#requestInlineToolApproval(
						liveActor,
						queued,
						`${target.name}: ${parsed.escalationReasons.join("; ")}`,
						parsed.changes.map(c => `${c.field}: ${c.before} → ${c.after}`).join("\n"),
						runTimer,
					);
					if (!approved) {
						throw new Error("Configuration change was denied by the user.");
					}
					if (this.#disposed || runTimer?.isStale()) {
						throw new Error("Run ended before configuration change could be applied.");
					}
					if (this.#store.getComputer(liveActor.id, this.#botWorkDir(liveActor)).takeover) {
						throw new Error(
							"Control is currently held by the user (Takeover mode). Wait until the user releases control before making changes.",
						);
					}
					const freshAfterApproval = this.#store.getBot(target.id);
					if (!freshAfterApproval) throw new Error("Target bot not found.");
					const reparsed = parseBotConfigToolArgs(freshAfterApproval, args, {
						hostMode: "local",
						workspaceDefaultApprovalMode: this.#store.getWorkspaceSettings().defaultApprovalMode,
					});
					const unapprovedEscalation = reparsed.escalationReasons.find(r => !approvedReasons.has(r));
					if (unapprovedEscalation) {
						throw new Error(
							`Configuration changed while approval was pending (${unapprovedEscalation}); please retry.`,
						);
					}
					finalParsed = reparsed;
				}
				if (finalParsed.changes.length === 0) {
					return JSON.stringify({ updated: false, message: "No configuration changes were needed." });
				}
				const freshTarget = this.#store.getBot(target.id);
				if (!freshTarget) throw new Error("Target bot not found.");
				const updated = this.updateBot(freshTarget.id, finalParsed.patch);
				if (!updated) throw new Error("Target bot not found.");
				const diffLines = finalParsed.changes.map(c => `${c.field}: ${c.before} → ${c.after}`).join("\n");
				const reason =
					typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 200) : "";
				this.#recordAudit(updated.id, `bot.${request.toolName}`, "info", diffLines, queued.run.id);
				const receiptCard: BotViewCard = {
					id: randomUUID(),
					kind: "callout",
					title: `${updated.name} · Config updated`,
					data: {
						tone: "success",
						body: reason ? `${reason}\n${diffLines}` : diffLines,
					},
				};
				if (queued.groupId) {
					if (this.#store.getGroup(queued.groupId)) {
						const cardMsg = this.#store.addGroupMessage(
							queued.groupId,
							"bot",
							bot.id,
							"",
							[],
							"visible",
							queued.run.id,
							undefined,
							{ viewCard: receiptCard },
						);
						this.#emit({ type: "group.message.created", message: cardMsg });
					}
				} else {
					const cardMsg = this.#store.addMessage(bot.id, "assistant", "", queued.run.id, {
						source: queued.source,
						viewCard: receiptCard,
					});
					this.#emit({ type: "message.created", message: cardMsg });
				}
				return JSON.stringify({
					updated: true,
					bot: {
						id: updated.id,
						name: updated.name,
						role: updated.role,
						model: updated.model,
						approvalMode: updated.approvalMode,
						avatarShape: updated.avatarShape,
						avatarColor: updated.avatarColor,
						computerEnabled: updated.computerEnabled,
						dailyBudgetUsd: updated.dailyBudgetUsd,
						maxRunCostUsd: updated.maxRunCostUsd,
					},
					changes: finalParsed.changes,
				});
			}
			case "create_group": {
				const liveActor = this.#store.getBot(bot.id) ?? bot;
				if (!liveActor.isMain) throw new Error("Only Chief can create groups.");
				const name = typeof args.name === "string" ? args.name.trim() : "";
				const rawMembers = Array.isArray(args.members) ? args.members : [];
				const memberIdSet = new Set<string>([liveActor.id]);
				for (const item of rawMembers) {
					if (typeof item !== "string") continue;
					memberIdSet.add(this.#resolveBot(item).id);
				}
				const mode: BotGroup["mode"] = args.mode === "everyone" ? "everyone" : "admin";
				let adminBotId: string | null = liveActor.id;
				if (typeof args.adminBotId === "string" && args.adminBotId.trim()) {
					const resolvedAdmin = this.#resolveBot(args.adminBotId);
					memberIdSet.add(resolvedAdmin.id);
					adminBotId = resolvedAdmin.id;
				}
				const group = this.createGroup({
					name: name || "Team Chat",
					memberIds: [...memberIdSet],
					adminBotId: mode === "admin" ? adminBotId : null,
					notice: typeof args.notice === "string" ? args.notice : "",
					mode,
				});
				return JSON.stringify({ group });
			}
			case "post_to_group": {
				const liveActor = this.#store.getBot(bot.id) ?? bot;
				if (!liveActor.isMain) throw new Error("Only Chief can post to groups externally.");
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
					liveActor.id,
					content,
					[],
					args.intent === "request" ? "call" : "visible",
					queued.run.id,
				);
				this.#emit({ type: "group.message.created", message: msg });
				return `Posted to group ${group.name}.`;
			}
			case "stop_bot": {
				const liveActor = this.#store.getBot(bot.id) ?? bot;
				if (!liveActor.isMain) throw new Error("Only Chief can stop other bots.");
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
			if (existing) {
				const reused = await existing;
				// Re-verify cycle check on request_id cache hit and reserve sync wait edge synchronously (#1).
				if (mode === "sync") {
					if (wouldCreateWaitCycle(this.#waitingOnBots, bot.id, reused.toBotId)) {
						throw new Error(`Wait cycle detected: ${reused.toBotName} is already waiting on ${bot.name}.`);
					}
					this.#addWaitEdge(bot.id, reused.toBotId);
				}
				return reused;
			}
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
		let reservedSyncEdgeTarget: string | null = null;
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
			// Reserve sync wait-for edge synchronously BEFORE any await to close the microtask deadlock race (#1).
			if (mode === "sync") {
				this.#addWaitEdge(bot.id, target.id);
				reservedSyncEdgeTarget = target.id;
			}
			const deliverTo: "me" | "user" = args.deliver_to === "user" ? "user" : "me";
			const count = (this.#rootDelegationCounts.get(queued.rootKey) ?? 0) + 1;
			if (count > MAX_DELEGATIONS_PER_ROOT) {
				throw new Error("Delegation budget exhausted for this request.");
			}
			this.#rootDelegationCounts.set(queued.rootKey, count);
			this.#delegatedRuns.add(queued.run.id);

			const summary = typeof args.summary === "string" ? args.summary.trim().slice(0, 120) : undefined;
			const delegation = this.#store.createDelegation(
				bot.id,
				target.id,
				goal,
				summary,
				queued.groupId,
				queued.run.id,
				queued.workRef,
			);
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
				deliverTo,
				promise: Promise.resolve(""),
				cancelled: false,
				askBackListeners: new Set(),
			};

			const clearAskBack = (reason: string) => {
				if (!entry.askBackWaiter) return;
				const waiter = entry.askBackWaiter;
				entry.askBackWaiter = undefined;
				clearTimeout(waiter.timer);
				waiter.releaseEdge();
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
						// Support deliver_to: "user" for async dispatch_work too (#39).
						if (mode === "async" && deliverTo === "user") {
							if (queued.groupId && this.#store.getGroup(queued.groupId)) {
								const groupMsg = this.#store.addGroupMessage(
									queued.groupId,
									"bot",
									entry.toBotId,
									result || "(completed)",
									[],
									"visible",
									workerRunId,
								);
								this.#emit({ type: "group.message.created", message: groupMsg });
							} else {
								const userMsg = this.#store.addMessage(
									entry.fromBotId,
									"assistant",
									result || "(completed)",
									workerRunId,
									{
										source: "handoff",
										senderBotId: entry.toBotId,
										workRef: entry.workRef,
									},
								);
								this.#emit({ type: "message.created", message: userMsg });
							}
						}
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
			if (reservedSyncEdgeTarget) {
				this.#removeWaitEdge(bot.id, reservedSyncEdgeTarget);
			}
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
			workerDelegation.askBackWaiter.releaseEdge();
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

	async #requestInlineToolApproval(
		bot: BotProfile,
		queued: QueuedRun,
		title: string,
		body: string,
		runTimer?: { pause: () => void; resume: () => void; isStale: () => boolean },
	): Promise<boolean> {
		const latestBot = this.#store.getBot(bot.id) ?? bot;
		const rawTimeoutSec = latestBot.approvalTimeoutSec ?? 600;
		const timeoutSec = rawTimeoutSec > 0 ? Math.max(30, rawTimeoutSec) : 600;
		const expiresAt = Date.now() + timeoutSec * 1000;
		const approval = this.#store.createApproval(
			bot.id,
			queued.run.id,
			title,
			body,
			[APPROVAL_APPROVE, APPROVAL_DENY],
			expiresAt,
			queued.groupId,
			"privilege_escalation",
		);
		const waiter = Promise.withResolvers<ApprovalResolution>();
		const approvalTimer = setTimeout(() => this.#settleApproval(approval.id, false, "timed_out"), timeoutSec * 1000);
		approvalTimer.unref();
		this.#approvalWaiters.set(approval.id, { resolve: waiter.resolve, timer: approvalTimer });
		runTimer?.pause();
		this.#emit({ type: "approval.requested", approval });
		try {
			const resolution = await waiter.promise;
			return resolution.approved && !runTimer?.isStale();
		} finally {
			runTimer?.resume();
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

	async exportMigrationBundle(options?: BotMigrationExportOptions): Promise<BotMigrationBundle> {
		return await buildLocalMigrationBundle(this.#store, bot => this.#botWorkDir(bot), {
			...options,
			managedWorkRoot: this.#workRoot,
		});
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
