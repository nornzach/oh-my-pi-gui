import { create } from "zustand";
import { isHiddenBotStubMessage, summarizeBotMessagePreview } from "../../shared/bot-message-preview";
import type {
	BotActMode,
	BotApproval,
	BotAttachment,
	BotAuditEntry,
	BotBootstrapSnapshot,
	BotComputer,
	BotComputerTakeover,
	BotContainerProfile,
	BotContainerStats,
	BotDelegation,
	BotDelegationDisplayMode,
	BotEvent,
	BotFileEntry,
	BotGroup,
	BotGroupMessage,
	BotHostMode,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotTargetSummary,
	BotToolStep,
	BotWorkspaceSettings,
	CreateBotInput,
	CreateGroupInput,
	LocalDockerStatus,
	RemoteDeployProgress,
	RemoteDeployRequest,
	RemoteDeployResult,
	RemoteExposureMode,
	RemotePreflightReport,
	SavedRemoteHost,
	UpdateBotInput,
	UpdateGroupInput,
} from "../../shared/bot-protocol";
import type { TaskSchedule } from "../../shared/scheduler-types";
import { translate } from "../lib/i18n";
import { useToastStore } from "./toast";
import { useUiStore } from "./ui";

const LEGACY_CONNECTION_KEY = "omp.bot-host.connection";
const MODE_PREFERENCE_KEY = "omp.bots.preferredMode";
const DISPLAY_PREFS_KEY = "omp.bots.displayPrefs";
const MAX_RECONNECT_DELAY_MS = 30_000;
const BASE_RECONNECT_DELAY_MS = 1000;
const WORKING_PHRASE_HOLD_MS = 5000;

export interface BotChatDisplayPrefs {
	showToolSteps: boolean;
	delegationDisplay: BotDelegationDisplayMode;
}

export const DEFAULT_BOT_CHAT_DISPLAY_PREFS: BotChatDisplayPrefs = {
	showToolSteps: false,
	delegationDisplay: "compact",
};

const DEFAULT_WORKSPACE_SETTINGS: BotWorkspaceSettings = {
	defaultApprovalMode: "smart-auto",
};

export interface BotHostConnection {
	baseUrl: string;
	token: string;
}

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export type BotTarget = { kind: "bot"; id: string } | { kind: "group"; id: string };

export interface CreateBotPayload {
	name: string;
	avatar?: string;
	avatarShape?: string;
	avatarColor?: string;
	role?: string;
	instructions?: string;
	model?: string;
	approvalMode?: BotProfile["approvalMode"];
	workDir?: string | null;
	actMode?: BotActMode;
	computerEnabled?: boolean;
	computerTakeover?: BotComputerTakeover;
	crossInstance?: boolean;
	approvalTimeoutSec?: number;
	containerProfile?: BotContainerProfile;
	containerCpus?: number;
	containerMemoryMb?: number;
}

export interface CreateRoutinePayload {
	botId: string;
	name: string;
	prompt: string;
	schedule: TaskSchedule;
}

export interface ComputerFilesState {
	botId: string;
	clipboard: string;
	items: BotFileEntry[];
}

interface BotHostState {
	hostMode: BotHostMode;
	connection: BotHostConnection | null;
	savedRemoteHosts: SavedRemoteHost[];
	activePairingCode: string | null;
	connectionState: ConnectionState;
	connected: boolean;
	connecting: boolean;
	error: string | null;
	bots: BotProfile[];
	routines: BotRoutine[];
	routineProposals: BotRoutineProposal[];
	runs: BotRun[];
	approvals: BotApproval[];
	audit: BotAuditEntry[];
	groups: BotGroup[];
	delegations: BotDelegation[];
	toolSteps: Record<string, BotToolStep[]>;
	messages: Record<string, BotMessage[]>;
	groupMessages: Record<string, BotGroupMessage[]>;
	computers: Record<string, BotComputer>;
	containerStats: Record<string, BotContainerStats>;
	filesCache: Record<string, Record<string, BotFileEntry[]>>;
	streaming: Record<string, string>;
	groupStreaming: Record<string, Record<string, string>>;
	workingPhrases: Record<string, string>;
	unreadCounts: Record<string, number>;
	failedAttention: Record<string, string>;
	dismissedFailedRunIds: Record<string, true>;
	draftsByTarget: Record<string, { text: string; attachments: BotAttachment[] }>;
	unreadDividerMessageIdByTarget: Record<string, string>;
	jumpToRunRequest: { target: BotTarget; runId: string; nonce: number } | null;
	targetSummaries: Record<string, BotTargetSummary>;
	messagesLoadedByBot: Record<string, boolean>;
	groupMessagesLoaded: Record<string, boolean>;
	activeBotId: string | null;
	activeTarget: BotTarget | null;
	dockerStatus: LocalDockerStatus | null;
	dockerStarting: boolean;
	remotePreflighting: boolean;
	remotePreflightReport: RemotePreflightReport | null;
	remoteDeploying: boolean;
	remoteDeployProgress: RemoteDeployProgress | null;
	remoteDeployLogs: string[];
	restoreAttempted: boolean;
	workspaceSettings: BotWorkspaceSettings;
	displayPrefs: BotChatDisplayPrefs;
	setDisplayPrefs: (patch: Partial<BotChatDisplayPrefs>) => void;
	updateWorkspaceSettings: (patch: Partial<BotWorkspaceSettings>) => Promise<BotWorkspaceSettings>;
	clearError: () => void;
	restoreConnection: () => Promise<void>;
	switchHostMode: (mode: BotHostMode) => Promise<void>;
	connect: (
		baseUrl: string,
		pairingCode: string,
		mode?: BotHostMode,
		metadata?: {
			name?: string;
			sshHost?: string;
			sshPort?: number;
			sshUser?: string;
			exposureMode?: RemoteExposureMode;
		},
	) => Promise<void>;
	loadSavedRemoteHosts: () => Promise<SavedRemoteHost[]>;
	connectSavedRemoteHost: (id: string) => Promise<void>;
	removeSavedRemoteHost: (id: string) => Promise<void>;
	disconnect: () => void;
	sync: () => Promise<void>;
	refresh: () => Promise<void>;
	setActiveBotId: (botId: string | null) => void;
	setActiveBot: (botId: string | null) => void;
	setActiveTarget: (target: BotTarget | null) => void;
	clearActiveUnread: () => void;
	setTargetDraft: (targetKey: string, patch: { text?: string; attachments?: BotAttachment[] }) => void;
	clearTargetDraft: (targetKey: string) => void;
	dismissFailedRun: (runId: string, targetKey?: string) => void;
	clearUnreadDivider: (targetKey: string) => void;
	requestJumpToRun: (target: BotTarget, runId: string) => void;
	clearJumpToRun: () => void;
	createBot: (payload: CreateBotPayload) => Promise<BotProfile>;
	updateBot: (botId: string, patch: UpdateBotInput) => Promise<BotProfile>;
	deleteBot: (botId: string) => Promise<void>;
	resetBotSession: (botId: string) => Promise<void>;
	loadMessages: (botId: string) => Promise<void>;
	sendMessage: (botId: string, content: string, attachments?: BotAttachment[]) => Promise<void>;
	createGroup: (input: CreateGroupInput) => Promise<BotGroup>;
	updateGroup: (groupId: string, patch: UpdateGroupInput) => Promise<BotGroup>;
	deleteGroup: (groupId: string) => Promise<void>;
	loadGroupMessages: (groupId: string) => Promise<void>;
	sendGroupMessage: (groupId: string, content: string, attachments?: BotAttachment[]) => Promise<void>;
	createRoutine: (payload: CreateRoutinePayload) => Promise<BotRoutine>;
	updateRoutine: (
		routineId: string,
		patch: Partial<Pick<BotRoutine, "name" | "prompt" | "schedule" | "enabled">>,
	) => Promise<BotRoutine | null>;
	toggleRoutine: (routineId: string) => Promise<void>;
	runRoutine: (routineId: string) => Promise<void>;
	deleteRoutine: (routineId: string) => Promise<void>;
	resolveRoutineProposal: (proposalId: string, approved: boolean) => Promise<BotRoutineProposal | null | void>;
	undoRoutineProposal: (proposalId: string) => Promise<BotRoutineProposal | null | void>;
	cancelRun: (runId: string) => Promise<void>;
	resolveApproval: (approvalId: string, approved: boolean, choice?: string) => Promise<void>;
	refreshComputer: (botId: string) => Promise<BotComputer>;
	refreshContainerStats: (botId: string) => Promise<BotContainerStats | null>;
	startComputer: (botId: string) => Promise<BotComputer>;
	stopComputer: (botId: string) => Promise<BotComputer>;
	restartComputer: (botId: string) => Promise<BotComputer>;
	recreateComputer: (botId: string, options?: { pull?: boolean }) => Promise<BotComputer>;
	takeover: (botId: string, options?: { preserveActiveRun?: boolean }) => Promise<void>;
	release: (botId: string) => Promise<void>;
	createVncUrl: (botId: string) => Promise<string>;
	createWatchVncUrl: (botId: string) => Promise<string>;
	readClipboard: (botId: string) => Promise<string>;
	writeClipboard: (botId: string, text: string) => Promise<void>;
	listFiles: (botId: string, dirPath?: string) => Promise<BotFileEntry[]>;
	readFile: (botId: string, path: string) => Promise<string>;
	writeFile: (botId: string, path: string, content: string | Uint8Array | ArrayBuffer) => Promise<void>;
	downloadFile: (botId: string, path: string) => Promise<Blob>;
	runTerminal: (botId: string, command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
	refreshDockerStatus: () => Promise<LocalDockerStatus | null>;
	startLocalDocker: () => Promise<LocalDockerStatus | null>;
	stopLocalDocker: () => Promise<LocalDockerStatus | null>;
	preflightRemoteHost: (request: RemoteDeployRequest) => Promise<RemotePreflightReport>;
	resetRemotePreflight: () => void;
	deployRemoteHost: (request: RemoteDeployRequest) => Promise<RemoteDeployResult>;
	cancelRemoteDeploy: () => Promise<void>;
	resetRemoteDeploy: () => void;
}

let socket: WebSocket | null = null;
let socketGeneration = 0;
let modeSwitchGeneration = 0;
let jumpToRunNonce = 0;
let reconnectTimer: NodeJS.Timeout | null = null;
let socketWatchdogTimer: NodeJS.Timeout | null = null;
let onlineCleanup: (() => void) | null = null;
let reconnectAttempts = 0;
let restorePromise: Promise<void> | null = null;
let syncPromise: Promise<void> | null = null;
let localUnsubscribe: (() => void) | null = null;
const phraseHoldTimers = new Map<string, NodeJS.Timeout>();
const pendingUnreadDividerByTarget = new Map<string, { lastReadAt: number | null; unreadCount: number }>();

function emptyTransientHostState() {
	return {
		bots: [] as BotProfile[],
		groups: [] as BotGroup[],
		routines: [] as BotRoutine[],
		routineProposals: [] as BotRoutineProposal[],
		runs: [] as BotRun[],
		approvals: [] as BotApproval[],
		audit: [] as BotAuditEntry[],
		delegations: [] as BotDelegation[],
		messages: {} as Record<string, BotMessage[]>,
		groupMessages: {} as Record<string, BotGroupMessage[]>,
		computers: {} as Record<string, BotComputer>,
		containerStats: {} as Record<string, BotContainerStats>,
		filesCache: {} as Record<string, Record<string, BotFileEntry[]>>,
		streaming: {} as Record<string, string>,
		groupStreaming: {} as Record<string, Record<string, string>>,
		toolSteps: {} as Record<string, BotToolStep[]>,
		workingPhrases: {} as Record<string, string>,
		unreadCounts: {} as Record<string, number>,
		failedAttention: {} as Record<string, string>,
		dismissedFailedRunIds: {} as Record<string, true>,
		draftsByTarget: {} as Record<string, { text: string; attachments: BotAttachment[] }>,
		unreadDividerMessageIdByTarget: {} as Record<string, string>,
		jumpToRunRequest: null as { target: BotTarget; runId: string; nonce: number } | null,
		targetSummaries: {} as Record<string, BotTargetSummary>,
		messagesLoadedByBot: {} as Record<string, boolean>,
		groupMessagesLoaded: {} as Record<string, boolean>,
		workspaceSettings: { ...DEFAULT_WORKSPACE_SETTINGS },
		activeBotId: null as string | null,
		activeTarget: null as BotTarget | null,
	};
}

function getLocalBotsBridge(): NonNullable<Window["omp"]>["bots"] | undefined {
	return typeof window !== "undefined" ? window.omp?.bots : undefined;
}

function readPreferredMode(): BotHostMode | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const val = localStorage.getItem(MODE_PREFERENCE_KEY);
		if (val === "local" || val === "local-docker" || val === "remote") return val;
	} catch {
		// ignore storage failure
	}
	return null;
}

function writePreferredMode(mode: BotHostMode): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(MODE_PREFERENCE_KEY, mode);
		}
	} catch {
		// ignore storage failure
	}
}

function readDisplayPrefs(): BotChatDisplayPrefs {
	try {
		if (typeof localStorage === "undefined") return { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS };
		const raw = localStorage.getItem(DISPLAY_PREFS_KEY);
		if (!raw) return { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS };
		const parsed = JSON.parse(raw) as Partial<BotChatDisplayPrefs>;
		const showToolSteps = typeof parsed.showToolSteps === "boolean" ? parsed.showToolSteps : false;
		const delegationDisplay: BotDelegationDisplayMode =
			parsed.delegationDisplay === "compact" ||
			parsed.delegationDisplay === "detailed" ||
			parsed.delegationDisplay === "hidden"
				? parsed.delegationDisplay
				: "compact";
		return { showToolSteps, delegationDisplay };
	} catch {
		return { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS };
	}
}

function writeDisplayPrefs(prefs: BotChatDisplayPrefs): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(DISPLAY_PREFS_KEY, JSON.stringify(prefs));
		}
	} catch {
		// ignore storage failure
	}
}

function defaultHostMode(): BotHostMode {
	if (getLocalBotsBridge()) {
		return readPreferredMode() ?? "local";
	}
	return "remote";
}

function isRemoteTransport(state: BotHostState): boolean {
	if (state.hostMode === "remote" || state.hostMode === "local-docker") {
		if (state.connection || !getLocalBotsBridge()) return true;
	}
	if (!getLocalBotsBridge()) return true;
	return state.connection !== null && state.hostMode !== "local";
}

function clearTimers(): void {
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
	if (socketWatchdogTimer) {
		clearTimeout(socketWatchdogTimer);
		socketWatchdogTimer = null;
	}
}

function closeSocket(): void {
	socketGeneration += 1;
	clearTimers();
	onlineCleanup?.();
	onlineCleanup = null;
	reconnectAttempts = 0;
	if (socket) {
		try {
			socket.close();
		} catch {
			// ignore close failure
		}
		socket = null;
	}
}

function teardownLocalSubscription(): void {
	if (localUnsubscribe) {
		try {
			localUnsubscribe();
		} catch {
			// ignore unsubscribe failure
		}
		localUnsubscribe = null;
	}
}

function clearPhraseTimers(): void {
	for (const timer of phraseHoldTimers.values()) clearTimeout(timer);
	phraseHoldTimers.clear();
}

function readLegacyStoredConnection(): BotHostConnection | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const raw = localStorage.getItem(LEGACY_CONNECTION_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<BotHostConnection>;
		if (typeof parsed.baseUrl === "string" && typeof parsed.token === "string") {
			return { baseUrl: normalizeBaseUrl(parsed.baseUrl), token: parsed.token };
		}
	} catch {
		// ignore corrupt storage
	}
	return null;
}

function clearLegacyStoredConnection(): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.removeItem(LEGACY_CONNECTION_KEY);
		}
	} catch {
		// ignore storage cleanup failure
	}
}

async function readSecureConnection(): Promise<BotHostConnection | null> {
	const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
	const legacy = readLegacyStoredConnection();
	if (legacy) {
		if (store) {
			try {
				await store.setCredential(legacy);
				clearLegacyStoredConnection();
			} catch {
				// ignore legacy migration failure
			}
		}
		return legacy;
	}
	if (!store) return null;
	try {
		const saved = await store.getCredential();
		if (saved) return { baseUrl: normalizeBaseUrl(saved.baseUrl), token: saved.token };
	} catch {
		// ignore credential read failure
	}
	return null;
}

async function writeSecureConnection(
	connection: BotHostConnection & {
		name?: string;
		lastPairingCode?: string | null;
		sshHost?: string | null;
		sshPort?: number | null;
		sshUser?: string | null;
		exposureMode?: RemoteExposureMode | null;
	},
): Promise<void> {
	const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
	if (store) {
		await store.setCredential(connection);
	}
	clearLegacyStoredConnection();
}

async function clearSecureConnection(): Promise<void> {
	clearLegacyStoredConnection();
	const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
	if (store) {
		await store.clearCredential();
	}
}

function normalizeBaseUrl(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	return `http://${trimmed}`;
}

function errorMessageFromBody(status: number, body: string): string {
	const trimmed = body.trim();
	if (!trimmed) return `The server rejected the request (${status}).`;
	try {
		const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
		if (typeof parsed.error === "string" && parsed.error.trim()) {
			return `The server rejected the request (${status}). The server said: ${parsed.error.trim()}`;
		}
		if (
			parsed.error &&
			typeof parsed.error === "object" &&
			"message" in parsed.error &&
			typeof (parsed.error as { message?: unknown }).message === "string"
		) {
			const message = (parsed.error as { message: string }).message.trim();
			if (message) return `The server rejected the request (${status}). The server said: ${message}`;
		}
		if (typeof parsed.message === "string" && parsed.message.trim()) {
			return `The server rejected the request (${status}). The server said: ${parsed.message.trim()}`;
		}
	} catch {
		// fall back to text snippet
	}
	return `The server rejected the request (${status}). The server said: ${trimmed.slice(0, 300)}`;
}

interface BotApiError extends Error {
	status?: number;
}

async function apiRequest<T>(connection: BotHostConnection, path: string, init?: RequestInit): Promise<T> {
	const signal =
		init?.signal ??
		(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
			? AbortSignal.timeout(30_000)
			: undefined);
	const res = await fetch(`${connection.baseUrl}${path}`, {
		...init,
		...(signal ? { signal } : {}),
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${connection.token}`,
			...(init?.headers ?? {}),
		},
	});
	if (!res.ok) {
		const body = await res.text();
		const err: BotApiError = new Error(errorMessageFromBody(res.status, body));
		err.status = res.status;
		throw err;
	}
	return (await res.json()) as T;
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
	const idx = items.findIndex(existing => existing.id === item.id);
	if (idx === -1) return [item, ...items];
	const next = [...items];
	next[idx] = item;
	return next;
}

function upsertRun(runs: BotRun[], run: BotRun): BotRun[] {
	const next = upsertById(runs, run);
	next.sort((a, b) => b.createdAt - a.createdAt);
	return next.slice(0, 150);
}

/**
 * Preserves backend run-grouped ordering (`incoming`) while appending unseen
 * live messages arriving mid-fetch in chronological order.
 */
function mergeMessages(existing: BotMessage[], incoming: BotMessage[]): BotMessage[] {
	const seenIds = new Set(incoming.map(msg => msg.id));
	const result = [...incoming];
	const unseen = existing.filter(msg => !seenIds.has(msg.id));
	unseen.sort((a, b) => a.createdAt - b.createdAt);
	for (const msg of unseen) {
		if (
			msg.id.startsWith("optimistic:") &&
			incoming.some(
				persisted =>
					persisted.role === msg.role &&
					persisted.content === msg.content &&
					Math.abs(persisted.createdAt - msg.createdAt) < 30_000,
			)
		) {
			continue;
		}
		result.push(msg);
	}
	return result;
}

function mergeGroupMessages(existing: BotGroupMessage[], incoming: BotGroupMessage[]): BotGroupMessage[] {
	const seenIds = new Set(incoming.map(msg => msg.id));
	const result = [...incoming];
	const unseen = existing.filter(msg => !seenIds.has(msg.id));
	unseen.sort((a, b) => a.createdAt - b.createdAt);
	for (const msg of unseen) {
		if (
			msg.id.startsWith("optimistic:") &&
			incoming.some(
				persisted =>
					persisted.senderKind === msg.senderKind &&
					persisted.content === msg.content &&
					Math.abs(persisted.createdAt - msg.createdAt) < 30_000,
			)
		) {
			continue;
		}
		result.push(msg);
	}
	return result;
}

function groupStepsByRun(steps?: BotToolStep[]): Record<string, BotToolStep[]> {
	if (!steps || steps.length === 0) return {};
	const grouped: Record<string, BotToolStep[]> = {};
	for (const step of steps) {
		const list = grouped[step.runId] ?? [];
		list.push(step);
		grouped[step.runId] = list;
	}
	return grouped;
}

function groupMessagesByGroup(list?: BotGroupMessage[]): Record<string, BotGroupMessage[]> {
	if (!list || list.length === 0) return {};
	const grouped: Record<string, BotGroupMessage[]> = {};
	for (const msg of list) {
		const bucket = grouped[msg.groupId] ?? [];
		bucket.push(msg);
		grouped[msg.groupId] = bucket;
	}
	return grouped;
}

function targetKey(target: BotTarget | null): string | null {
	if (!target) return null;
	return `${target.kind}:${target.id}`;
}

function isTargetActivelyViewed(activeTarget: BotTarget | null, key: string): boolean {
	const ui = useUiStore.getState();
	if (!ui.botsOpen) return false;
	if (targetKey(activeTarget) !== key) return false;
	if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) {
		return false;
	}
	return true;
}

function summarizeNotificationText(raw: string, maxLen = 120): string {
	const clean = raw
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
		.replace(/[*_~]+([^*_~]+)[*_~]+/g, "$1")
		.replace(/^#+\s*/gm, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return "";
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function computeBotTotalAttention(
	state: Pick<
		BotHostState,
		"unreadCounts" | "approvals" | "routineProposals" | "computers" | "failedAttention" | "bots"
	>,
): number {
	let total = 0;
	for (const count of Object.values(state.unreadCounts)) total += count;
	for (const approval of state.approvals) {
		if (approval.state === "pending") total += 1;
	}
	for (const proposal of state.routineProposals) {
		if (proposal.state === "pending") total += 1;
	}
	const alertedBots = new Set<string>();
	for (const [botId, computer] of Object.entries(state.computers)) {
		if (computer.controlState === "waiting_human") {
			total += 1;
			alertedBots.add(botId);
		}
	}
	for (const key of Object.keys(state.failedAttention)) {
		total += 1;
		if (key.startsWith("bot:")) alertedBots.add(key.slice(4));
	}
	for (const bot of state.bots) {
		if (bot.status === "error" && !alertedBots.has(bot.id)) total += 1;
	}
	return total;
}

function notifyIncomingBotActivity(opts: {
	title: string;
	body: string;
	variant?: "info" | "warning" | "error";
	activelyViewing: boolean;
	target?: BotTarget;
	dedupeKey?: string;
}): void {
	const body = summarizeNotificationText(opts.body);
	if (!body) return;
	try {
		const ui = useUiStore.getState();
		const isUrgent = opts.variant === "warning" || opts.variant === "error";
		if (!ui.botsOpen || (!opts.activelyViewing && isUrgent)) {
			useToastStore.getState().push({
				variant: opts.variant ?? "info",
				title: opts.title,
				message: body,
				durationMs: opts.variant === "error" ? 8000 : 6000,
				...(opts.target
					? {
							onClick: () => {
								useBotHostStore.getState().setActiveTarget(opts.target!);
								useUiStore.getState().openBots();
							},
						}
					: {}),
			});
		}
		if (!ui.notifications) return;
		const focused = typeof document !== "undefined" && typeof document.hasFocus === "function" && document.hasFocus();
		if (focused && (opts.activelyViewing || !ui.notificationsWhenFocused)) return;
		window.omp?.system?.notify?.(opts.title, body, {
			...(opts.dedupeKey ? { dedupeKey: opts.dedupeKey } : {}),
			...(opts.target ? { route: opts.target } : {}),
		});
	} catch {
		// Best-effort: notifications must never break bot event dispatch.
	}
}

function resolveDefaultBotId(bots: BotProfile[], currentId: string | null): string | null {
	if (currentId && bots.some(b => b.id === currentId)) return currentId;
	const chief = bots.find(b => b.isMain);
	return chief?.id ?? bots[0]?.id ?? null;
}

function resolveDefaultTarget(
	bots: BotProfile[],
	groups: BotGroup[],
	currentTarget: BotTarget | null,
	fallbackBotId: string | null,
): BotTarget | null {
	if (currentTarget) {
		if (currentTarget.kind === "bot" && bots.some(b => b.id === currentTarget.id)) return currentTarget;
		if (currentTarget.kind === "group" && groups.some(g => g.id === currentTarget.id)) return currentTarget;
	}
	return fallbackBotId ? { kind: "bot", id: fallbackBotId } : null;
}

function applyBootstrapSnapshot(
	state: BotHostState,
	data: BotBootstrapSnapshot,
	modeOverride?: BotHostMode,
): Partial<BotHostState> {
	const bots = data.bots ?? [];
	const groups = data.groups ?? [];
	const nextActiveBotId = resolveDefaultBotId(bots, state.activeBotId);
	const nextActiveTarget = resolveDefaultTarget(bots, groups, state.activeTarget, nextActiveBotId);
	const incomingSteps = groupStepsByRun(data.toolSteps);
	const incomingGroupMessages = groupMessagesByGroup(data.groupMessages);
	const mergedGroupMessages: Record<string, BotGroupMessage[]> = { ...state.groupMessages };
	for (const [groupId, list] of Object.entries(incomingGroupMessages)) {
		mergedGroupMessages[groupId] = mergeGroupMessages(state.groupMessages[groupId] ?? [], list);
	}
	const botIdSet = new Set(bots.map(b => b.id));
	const groupIdSet = new Set(groups.map(g => g.id));
	const isValidKey = (key: string) =>
		(key.startsWith("bot:") && botIdSet.has(key.slice(4))) ||
		(key.startsWith("group:") && groupIdSet.has(key.slice(6)));
	const nextSummaries: Record<string, BotTargetSummary> = {};
	for (const [key, summary] of Object.entries(data.targetSummaries ?? {})) {
		if (isValidKey(key)) nextSummaries[key] = summary;
	}
	const hasServerSummaries = data.targetSummaries !== undefined;
	const nextUnread: Record<string, number> = {};
	if (!hasServerSummaries) {
		for (const [key, count] of Object.entries(state.unreadCounts)) {
			if (count > 0 && isValidKey(key) && !isTargetActivelyViewed(nextActiveTarget, key)) {
				nextUnread[key] = count;
			}
		}
	} else {
		for (const [key, summary] of Object.entries(nextSummaries)) {
			if (summary.unreadCount > 0 && !isTargetActivelyViewed(nextActiveTarget, key)) {
				nextUnread[key] = summary.unreadCount;
			}
		}
	}
	const nextFailedAttention: Record<string, string> = {};
	for (const [key, runId] of Object.entries(state.failedAttention)) {
		if (isValidKey(key)) nextFailedAttention[key] = runId;
	}
	const nextRuns = data.runs ?? [];
	const runningDmBots = new Set(nextRuns.filter(r => r.state === "running" && !r.groupId).map(r => r.botId));
	const runningGroupBots = new Set(
		nextRuns.filter(r => r.state === "running" && r.groupId).map(r => `${r.groupId}:${r.botId}`),
	);
	const nextStreaming: Record<string, string> = {};
	for (const [botId, text] of Object.entries(state.streaming)) {
		if (runningDmBots.has(botId)) nextStreaming[botId] = text;
	}
	const nextGroupStreaming: Record<string, Record<string, string>> = {};
	for (const [groupId, byBot] of Object.entries(state.groupStreaming)) {
		if (!groupIdSet.has(groupId)) continue;
		const kept: Record<string, string> = {};
		for (const [botId, text] of Object.entries(byBot)) {
			if (runningGroupBots.has(`${groupId}:${botId}`)) kept[botId] = text;
		}
		if (Object.keys(kept).length > 0) nextGroupStreaming[groupId] = kept;
	}
	const nextWorkingPhrases: Record<string, string> = {};
	for (const [botId, phrase] of Object.entries(state.workingPhrases)) {
		if (runningDmBots.has(botId)) nextWorkingPhrases[botId] = phrase;
	}
	const nextRunIds = new Set(nextRuns.map(r => r.id));
	const nextToolSteps: Record<string, BotToolStep[]> = {};
	for (const [runId, steps] of Object.entries(state.toolSteps)) {
		if (nextRunIds.has(runId)) nextToolSteps[runId] = steps;
	}
	for (const [runId, steps] of Object.entries(incomingSteps)) {
		nextToolSteps[runId] = steps;
	}
	const nextComputers: Record<string, BotComputer> = {};
	for (const [botId, computer] of Object.entries(data.computers ?? state.computers)) {
		if (botIdSet.has(botId)) nextComputers[botId] = computer;
	}
	return {
		...(modeOverride ? { hostMode: modeOverride } : {}),
		bots,
		routines: data.routines ?? [],
		routineProposals: data.routineProposals ?? [],
		runs: nextRuns,
		approvals: data.approvals ?? [],
		audit: data.audit ?? [],
		groups,
		delegations: data.delegations ?? [],
		toolSteps: nextToolSteps,
		groupMessages: Object.keys(incomingGroupMessages).length > 0 ? mergedGroupMessages : state.groupMessages,
		computers: nextComputers,
		streaming: nextStreaming,
		groupStreaming: nextGroupStreaming,
		workingPhrases: nextWorkingPhrases,
		targetSummaries: Object.keys(nextSummaries).length > 0 ? nextSummaries : state.targetSummaries,
		workspaceSettings: data.workspaceSettings ?? { ...DEFAULT_WORKSPACE_SETTINGS },
		...(typeof data.pairingCode === "string" && data.pairingCode ? { activePairingCode: data.pairingCode } : {}),
		unreadCounts: nextUnread,
		failedAttention: nextFailedAttention,
		activeBotId: nextActiveBotId,
		activeTarget: nextActiveTarget,
	};
}

function summarizeToolArgs(args: Record<string, unknown>): string | undefined {
	for (const key of ["path", "command", "query", "url", "name", "toBotId", "goal"]) {
		const val = args[key];
		if (typeof val === "string" && val.trim()) {
			const clean = val.trim();
			return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
		}
	}
	return undefined;
}

function setWorkingPhrase(
	botId: string,
	phrase: string,
	set: (fn: (s: BotHostState) => Partial<BotHostState>) => void,
) {
	const prevTimer = phraseHoldTimers.get(botId);
	if (prevTimer) {
		clearTimeout(prevTimer);
		phraseHoldTimers.delete(botId);
	}
	set(state => ({
		workingPhrases: { ...state.workingPhrases, [botId]: phrase },
	}));
}

function scheduleClearWorkingPhrase(botId: string, set: (fn: (s: BotHostState) => Partial<BotHostState>) => void) {
	const prevTimer = phraseHoldTimers.get(botId);
	if (prevTimer) clearTimeout(prevTimer);
	const timer = setTimeout(() => {
		phraseHoldTimers.delete(botId);
		set(state => {
			if (!(botId in state.workingPhrases)) return {};
			const next = { ...state.workingPhrases };
			delete next[botId];
			return { workingPhrases: next };
		});
	}, WORKING_PHRASE_HOLD_MS);
	phraseHoldTimers.set(botId, timer);
}

function scheduleReconnect(connectSocket: () => Promise<void>): void {
	if (reconnectTimer) return;
	const delay = Math.min(MAX_RECONNECT_DELAY_MS, BASE_RECONNECT_DELAY_MS * 2 ** reconnectAttempts);
	reconnectAttempts += 1;
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		void connectSocket();
	}, delay);
}

export const useBotHostStore = create<BotHostState>((set, get) => {
	const ensureLocalSubscription = () => {
		const bridge = getLocalBotsBridge();
		if (!bridge || localUnsubscribe) return;
		localUnsubscribe = bridge.onEvent(event => {
			if (get().hostMode !== "local") return;
			applyEvent(event);
		});
	};

	const initLocalMode = async () => {
		const bridge = getLocalBotsBridge();
		if (!bridge) return;
		const gen = modeSwitchGeneration;
		ensureLocalSubscription();
		set({ hostMode: "local", connecting: true, connectionState: "connecting", error: null });
		try {
			const snap = await bridge.bootstrap();
			if (gen !== modeSwitchGeneration) return;
			const patch = applyBootstrapSnapshot(get(), snap, "local");
			set({
				...patch,
				connected: true,
				connecting: false,
				connectionState: "connected",
				error: null,
			});
			const target = patch.activeTarget ?? get().activeTarget;
			if (target?.kind === "bot") {
				await Promise.all([
					get().loadMessages(target.id),
					get()
						.refreshComputer(target.id)
						.catch(() => undefined),
				]);
			} else if (target?.kind === "group") {
				await get().loadGroupMessages(target.id);
			}
			if (gen !== modeSwitchGeneration) return;
			void get().refreshDockerStatus();
		} catch (error) {
			if (gen !== modeSwitchGeneration) return;
			set({
				connected: false,
				connecting: false,
				connectionState: "disconnected",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const persistMarkRead = (key: string, readAt?: number) => {
		const bridge = getLocalBotsBridge();
		if (!isRemoteTransport(get()) && bridge) {
			void bridge.markRead?.(key, readAt ?? Date.now())?.catch(() => undefined);
			return;
		}
		const connection = get().connection;
		if (!connection) return;
		const payload: { targetKey: string; readAt?: number } = { targetKey: key };
		if (typeof readAt === "number" && Number.isFinite(readAt)) payload.readAt = readAt;
		void apiRequest(connection, "/api/read", {
			method: "POST",
			body: JSON.stringify(payload),
		}).catch(() => undefined);
	};

	const connectSocket = async () => {
		const current = get().connection;
		if (!current) return;
		const generation = ++socketGeneration;
		clearTimers();
		if (socket) {
			try {
				socket.close();
			} catch {
				// ignore close error
			}
			socket = null;
		}
		const armWatchdog = (ws: WebSocket) => {
			if (socketWatchdogTimer) clearTimeout(socketWatchdogTimer);
			socketWatchdogTimer = setTimeout(() => {
				if (generation !== socketGeneration || socket !== ws) return;
				try {
					ws.close();
				} catch {
					// ignore close error
				}
			}, 70_000);
		};
		if (!onlineCleanup && typeof window !== "undefined" && typeof window.addEventListener === "function") {
			const onOnline = () => {
				if (get().connection && get().hostMode !== "local" && get().connectionState === "reconnecting") {
					reconnectAttempts = 0;
					clearTimers();
					void connectSocket();
				}
			};
			window.addEventListener("online", onOnline);
			onlineCleanup = () => window.removeEventListener("online", onOnline);
		}
		try {
			const { ticket } = await apiRequest<{ ticket: string }>(current, "/api/events", { method: "POST" });
			if (generation !== socketGeneration || get().connection !== current) return;
			const wsUrl = new URL(`${current.baseUrl}/api/events`);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
			wsUrl.searchParams.set("ticket", ticket);
			const nextSocket = new WebSocket(wsUrl);
			socket = nextSocket;
			nextSocket.addEventListener("open", () => {
				if (generation !== socketGeneration || socket !== nextSocket) return;
				reconnectAttempts = 0;
				armWatchdog(nextSocket);
				set({ connected: true, connectionState: "connected", error: null });
				void get()
					.sync()
					.catch(() => undefined);
			});
			nextSocket.addEventListener("message", event => {
				if (generation !== socketGeneration || socket !== nextSocket) return;
				armWatchdog(nextSocket);
				try {
					const payload = JSON.parse(String(event.data)) as BotEvent | { type: "ping"; ts?: number };
					if (payload && payload.type === "ping") return;
					applyEvent(payload);
				} catch {
					// ignore malformed WS frame
				}
			});
			nextSocket.addEventListener("close", () => {
				if (generation !== socketGeneration || socket !== nextSocket) return;
				clearTimers();
				socket = null;
				if (!get().connection || get().hostMode === "local") return;
				set({ connected: false, connectionState: "reconnecting" });
				scheduleReconnect(connectSocket);
			});
		} catch (error) {
			if (generation !== socketGeneration || get().connection !== current) return;
			const status = (error as BotApiError | undefined)?.status;
			if (status === 401 || status === 403) {
				set({
					connected: false,
					connectionState: "disconnected",
					error: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			set({
				connected: false,
				connectionState: "reconnecting",
				error: error instanceof Error ? error.message : String(error),
			});
			scheduleReconnect(connectSocket);
		}
	};

	const applyEvent = (event: BotEvent) => {
		switch (event.type) {
			case "bot.created":
			case "bot.updated": {
				set(state => ({
					bots: upsertById(state.bots, event.bot),
					activeBotId: state.activeBotId ?? event.bot.id,
					activeTarget: state.activeTarget ?? { kind: "bot", id: event.bot.id },
				}));
				if (event.bot.status === "ready" || event.bot.status === "error") {
					scheduleClearWorkingPhrase(event.bot.id, set);
				}
				break;
			}
			case "bot.deleted": {
				const prevTarget = get().activeTarget;
				const timer = phraseHoldTimers.get(event.botId);
				if (timer) {
					clearTimeout(timer);
					phraseHoldTimers.delete(event.botId);
				}
				let fallbackBotId: string | null = null;
				set(state => {
					const bots = state.bots.filter(b => b.id !== event.botId);
					const nextMessages = { ...state.messages };
					delete nextMessages[event.botId];
					const nextComputers = { ...state.computers };
					delete nextComputers[event.botId];
					const nextFiles = { ...state.filesCache };
					delete nextFiles[event.botId];
					const nextStreaming = { ...state.streaming };
					delete nextStreaming[event.botId];
					const nextGroupStreaming: Record<string, Record<string, string>> = {};
					for (const [groupId, byBot] of Object.entries(state.groupStreaming)) {
						const copy = { ...byBot };
						delete copy[event.botId];
						if (Object.keys(copy).length > 0) nextGroupStreaming[groupId] = copy;
					}
					const nextContainerStats = { ...state.containerStats };
					delete nextContainerStats[event.botId];
					const nextPhrases = { ...state.workingPhrases };
					delete nextPhrases[event.botId];
					const nextUnread = { ...state.unreadCounts };
					delete nextUnread[`bot:${event.botId}`];
					const nextFailedAttention = { ...state.failedAttention };
					delete nextFailedAttention[`bot:${event.botId}`];
					const nextSummaries = { ...state.targetSummaries };
					delete nextSummaries[`bot:${event.botId}`];
					const nextLoaded = { ...state.messagesLoadedByBot };
					delete nextLoaded[event.botId];
					const nextDrafts = { ...state.draftsByTarget };
					delete nextDrafts[`bot:${event.botId}`];
					const nextDividers = { ...state.unreadDividerMessageIdByTarget };
					delete nextDividers[`bot:${event.botId}`];
					const removedRunIds = new Set(state.runs.filter(r => r.botId === event.botId).map(r => r.id));
					const nextToolSteps: Record<string, BotToolStep[]> = {};
					for (const [runId, steps] of Object.entries(state.toolSteps)) {
						if (removedRunIds.has(runId)) continue;
						const kept = steps.filter(step => step.botId !== event.botId);
						if (kept.length > 0) nextToolSteps[runId] = kept;
					}
					const nextActiveBotId = resolveDefaultBotId(
						bots,
						state.activeBotId === event.botId ? null : state.activeBotId,
					);
					const switchedToFallback =
						state.activeTarget?.kind === "bot" &&
						state.activeTarget.id === event.botId &&
						Boolean(nextActiveBotId);
					if (switchedToFallback) fallbackBotId = nextActiveBotId;
					const nextActiveTarget =
						state.activeTarget?.kind === "bot" && state.activeTarget.id === event.botId
							? nextActiveBotId
								? ({ kind: "bot", id: nextActiveBotId } as const)
								: null
							: state.activeTarget;
					return {
						bots,
						messages: nextMessages,
						computers: nextComputers,
						filesCache: nextFiles,
						streaming: nextStreaming,
						groupStreaming: nextGroupStreaming,
						containerStats: nextContainerStats,
						workingPhrases: nextPhrases,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
						messagesLoadedByBot: nextLoaded,
						draftsByTarget: nextDrafts,
						unreadDividerMessageIdByTarget: nextDividers,
						toolSteps: nextToolSteps,
						runs: state.runs.filter(r => r.botId !== event.botId),
						delegations: state.delegations.filter(d => d.fromBotId !== event.botId && d.toBotId !== event.botId),
						groups: state.groups.map(g => {
							if (!g.memberIds.includes(event.botId)) return g;
							const memberIds = g.memberIds.filter(id => id !== event.botId);
							return {
								...g,
								memberIds,
								adminBotId: g.adminBotId === event.botId ? (memberIds[0] ?? null) : g.adminBotId,
							};
						}),
						routines: state.routines.filter(r => r.botId !== event.botId),
						routineProposals: state.routineProposals.filter(p => p.botId !== event.botId),
						approvals: state.approvals.filter(a => a.botId !== event.botId),
						activeBotId: nextActiveBotId,
						activeTarget: nextActiveTarget,
					};
				});
				if (fallbackBotId && (prevTarget?.kind !== "bot" || prevTarget.id !== fallbackBotId)) {
					void get().loadMessages(fallbackBotId);
					void get()
						.refreshComputer(fallbackBotId)
						.catch(() => undefined);
				}
				break;
			}
			case "computer.updated": {
				const prevControl = get().computers[event.computer.botId]?.controlState;
				set(state => ({
					computers: { ...state.computers, [event.computer.botId]: event.computer },
				}));
				if (event.computer.controlState === "waiting_human" && prevControl !== "waiting_human") {
					const key = `bot:${event.computer.botId}`;
					if (!isTargetActivelyViewed(get().activeTarget, key)) {
						const botName = get().bots.find(b => b.id === event.computer.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							variant: "warning",
							title: `${botName} · ${translate("bots.takeoverConfirmTitle")}`,
							body: event.computer.helpReason || translate("bots.approvalNeeded"),
							activelyViewing: false,
							target: { kind: "bot", id: event.computer.botId },
							dedupeKey: `bot-help:${event.computer.botId}:${event.computer.helpReason ?? ""}`,
						});
					}
				}
				break;
			}
			case "message.created": {
				let shouldNotify = false;
				const preview = summarizeBotMessagePreview(event.message);
				const hiddenStub = isHiddenBotStubMessage(event.message);
				set(state => {
					const current = state.messages[event.message.botId] ?? [];
					const alreadyExists = current.some(msg => msg.id === event.message.id);
					let nextList: BotMessage[];
					if (alreadyExists) {
						nextList = current.map(msg => (msg.id === event.message.id ? event.message : msg));
					} else {
						const optimisticIdx =
							event.message.role === "user"
								? current.findIndex(
										msg =>
											msg.id.startsWith("optimistic:") &&
											msg.role === "user" &&
											msg.content === event.message.content,
									)
								: -1;
						if (optimisticIdx !== -1) {
							nextList = [...current];
							nextList[optimisticIdx] = event.message;
						} else {
							nextList = [...current, event.message];
						}
					}
					const nextStreaming = { ...state.streaming };
					if (event.message.role === "assistant") {
						delete nextStreaming[event.message.botId];
					}
					const key = `bot:${event.message.botId}`;
					const activelyViewed = isTargetActivelyViewed(state.activeTarget, key);
					const nextUnread = { ...state.unreadCounts };
					const nextFailedAttention = { ...state.failedAttention };
					const nextSummaries = { ...state.targetSummaries };
					if (!hiddenStub) {
						const prevSummary = state.targetSummaries[key];
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.message.createdAt),
							lastPreview: preview ?? prevSummary?.lastPreview ?? null,
							unreadCount: prevSummary?.unreadCount ?? 0,
							lastReadAt: activelyViewed ? event.message.createdAt : (prevSummary?.lastReadAt ?? null),
						};
					}
					if (event.message.role === "assistant" && !alreadyExists && !hiddenStub) {
						delete nextFailedAttention[key];
						if (!activelyViewed) {
							nextUnread[key] = (nextUnread[key] ?? 0) + 1;
							shouldNotify = true;
						}
					}
					return {
						messages: { ...state.messages, [event.message.botId]: nextList },
						streaming: nextStreaming,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
					};
				});
				if (event.message.role === "assistant") {
					scheduleClearWorkingPhrase(event.message.botId, set);
					if (shouldNotify && preview) {
						const botName = get().bots.find(b => b.id === event.message.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							title: botName,
							body: preview,
							activelyViewing: false,
							target: { kind: "bot", id: event.message.botId },
							dedupeKey: `bot-msg:${event.message.id}`,
						});
					} else if (!hiddenStub && isTargetActivelyViewed(get().activeTarget, `bot:${event.message.botId}`)) {
						persistMarkRead(`bot:${event.message.botId}`, event.message.createdAt);
					}
				}
				break;
			}
			case "message.delta": {
				set(state => ({
					streaming: {
						...state.streaming,
						[event.botId]: `${state.streaming[event.botId] ?? ""}${event.delta}`,
					},
				}));
				break;
			}
			case "tool.started": {
				const step: BotToolStep = {
					id: event.toolId ?? `${event.runId}:${event.toolName}:${Date.now()}`,
					botId: event.botId,
					groupId: event.groupId ?? null,
					runId: event.runId,
					toolName: event.toolName,
					args: event.args,
					state: "running",
					outputPreview: null,
					startedAt: Date.now(),
					endedAt: null,
				};
				set(state => {
					const existing = state.toolSteps[event.runId] ?? [];
					const dupIdx = existing.findIndex(s => s.id === step.id);
					const nextSteps =
						dupIdx >= 0
							? existing.map((item, idx) => (idx === dupIdx ? { ...item, ...step } : item))
							: [...existing, step];
					let nextStreaming = state.streaming;
					const liveText = state.streaming[event.botId];
					if (liveText && /^[\s.。,，:：;；\-–—•·…!?！？]+$/.test(liveText)) {
						nextStreaming = { ...state.streaming };
						delete nextStreaming[event.botId];
					}
					return {
						toolSteps: { ...state.toolSteps, [event.runId]: nextSteps },
						streaming: nextStreaming,
					};
				});
				const argHint = summarizeToolArgs(event.args);
				setWorkingPhrase(event.botId, argHint ? `${event.toolName}: ${argHint}` : `Running ${event.toolName}`, set);
				break;
			}
			case "tool.ended": {
				set(state => {
					const existing = state.toolSteps[event.runId] ?? [];
					let matchIdx = existing.findIndex(s => s.id === event.toolId);
					if (matchIdx === -1) {
						matchIdx = existing.findIndex(s => s.state === "running" && s.toolName === event.toolName);
					}
					const nextState: BotToolStep["state"] = event.ok ? "succeeded" : "failed";
					const now = Date.now();
					let updated: BotToolStep[];
					if (matchIdx !== -1) {
						updated = [...existing];
						updated[matchIdx] = {
							...updated[matchIdx],
							groupId: updated[matchIdx].groupId ?? event.groupId ?? null,
							state: nextState,
							outputPreview: event.outputPreview,
							endedAt: now,
						};
					} else {
						updated = [
							...existing,
							{
								id: event.toolId,
								botId: event.botId,
								groupId: event.groupId ?? null,
								runId: event.runId,
								toolName: event.toolName,
								args: {},
								state: nextState,
								outputPreview: event.outputPreview,
								startedAt: now,
								endedAt: now,
							},
						];
					}
					return {
						toolSteps: { ...state.toolSteps, [event.runId]: updated },
					};
				});
				break;
			}
			case "run.updated": {
				const prevRun = get().runs.find(r => r.id === event.run.id);
				const prevRetryAttempt = prevRun?.retryAttempt ?? 0;
				const isTerminal =
					event.run.state === "succeeded" ||
					event.run.state === "failed" ||
					event.run.state === "cancelled" ||
					event.run.state === "skipped_overlap";
				const runTargetKey = event.run.groupId ? `group:${event.run.groupId}` : `bot:${event.run.botId}`;
				const runTarget: BotTarget = event.run.groupId
					? { kind: "group", id: event.run.groupId }
					: { kind: "bot", id: event.run.botId };
				let shouldNotifyFailure = false;
				set(state => {
					const nextRuns = upsertRun(state.runs, event.run);
					const hasActiveRunForBot = nextRuns.some(r => r.botId === event.run.botId && r.state === "running");
					let nextStreaming = state.streaming;
					let nextGroupStreaming = state.groupStreaming;
					let nextToolSteps = state.toolSteps;
					let nextFailedAttention = state.failedAttention;
					if (isTerminal) {
						const runSteps = state.toolSteps[event.run.id];
						if (runSteps?.some(step => step.state === "running")) {
							const settledState: BotToolStep["state"] =
								event.run.state === "succeeded" ? "succeeded" : "failed";
							const endedAt = event.run.endedAt ?? Date.now();
							nextToolSteps = {
								...state.toolSteps,
								[event.run.id]: runSteps.map(step =>
									step.state === "running" ? { ...step, state: settledState, endedAt } : step,
								),
							};
						}
					}
					if (event.run.state === "succeeded" && runTargetKey in state.failedAttention) {
						nextFailedAttention = { ...state.failedAttention };
						delete nextFailedAttention[runTargetKey];
					} else if (event.run.state === "failed" && prevRun?.state !== "failed") {
						if (!isTargetActivelyViewed(state.activeTarget, runTargetKey)) {
							nextFailedAttention = { ...state.failedAttention, [runTargetKey]: event.run.id };
							shouldNotifyFailure = true;
						}
					}
					const isRetrying =
						event.run.state === "running" &&
						typeof event.run.retryAttempt === "number" &&
						event.run.retryAttempt > 0;
					if ((isTerminal && !hasActiveRunForBot) || isRetrying) {
						if (event.run.botId in state.streaming) {
							nextStreaming = { ...state.streaming };
							delete nextStreaming[event.run.botId];
						}
						let groupChanged = false;
						const updatedGroupStreaming: Record<string, Record<string, string>> = {};
						for (const [groupId, bucket] of Object.entries(state.groupStreaming)) {
							if (
								event.run.botId in bucket &&
								(!isRetrying || !event.run.groupId || event.run.groupId === groupId)
							) {
								groupChanged = true;
								const copy = { ...bucket };
								delete copy[event.run.botId];
								updatedGroupStreaming[groupId] = copy;
							} else {
								updatedGroupStreaming[groupId] = bucket;
							}
						}
						if (groupChanged) nextGroupStreaming = updatedGroupStreaming;
					}
					return {
						runs: nextRuns,
						streaming: nextStreaming,
						groupStreaming: nextGroupStreaming,
						toolSteps: nextToolSteps,
						failedAttention: nextFailedAttention,
					};
				});
				if (event.run.state === "running") {
					if (typeof event.run.retryAttempt === "number" && event.run.retryAttempt > 0) {
						setWorkingPhrase(
							event.run.botId,
							translate("bots.retrying", {
								attempt: event.run.retryAttempt,
								max: event.run.retryMaxAttempts ?? 3,
							}),
							set,
						);
					} else if (prevRetryAttempt > 0 || !get().workingPhrases[event.run.botId]) {
						setWorkingPhrase(event.run.botId, "Thinking…", set);
					}
				} else if (isTerminal) {
					scheduleClearWorkingPhrase(event.run.botId, set);
					if (shouldNotifyFailure) {
						const botName = get().bots.find(b => b.id === event.run.botId)?.name ?? "Bot";
						const groupName = event.run.groupId
							? get().groups.find(g => g.id === event.run.groupId)?.name
							: undefined;
						notifyIncomingBotActivity({
							variant: "error",
							title: groupName ? `${groupName} · ${botName}` : botName,
							body: event.run.error || translate("bots.delegation.failed"),
							activelyViewing: false,
							target: runTarget,
							dedupeKey: `bot-run-failed:${event.run.id}`,
						});
					}
				}
				break;
			}
			case "routine.updated": {
				set(state => ({ routines: upsertById(state.routines, event.routine) }));
				break;
			}
			case "routine.deleted": {
				set(state => ({ routines: state.routines.filter(r => r.id !== event.routineId) }));
				break;
			}
			case "routineProposal.updated": {
				const prev = get().routineProposals.find(p => p.id === event.proposal.id);
				set(state => ({ routineProposals: upsertById(state.routineProposals, event.proposal) }));
				if (event.proposal.state === "pending" && prev?.state !== "pending") {
					const key = `bot:${event.proposal.botId}`;
					if (!isTargetActivelyViewed(get().activeTarget, key)) {
						const botName = get().bots.find(b => b.id === event.proposal.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							variant: "info",
							title: `${botName} · ${translate("bots.routines")}`,
							body: event.proposal.name || event.proposal.prompt || event.proposal.action,
							activelyViewing: false,
							target: { kind: "bot", id: event.proposal.botId },
							dedupeKey: `bot-proposal:${event.proposal.id}`,
						});
					}
				}
				break;
			}
			case "approval.requested": {
				set(state => ({ approvals: upsertById(state.approvals, event.approval) }));
				if (event.approval.state === "pending") {
					const key = event.approval.groupId ? `group:${event.approval.groupId}` : `bot:${event.approval.botId}`;
					const target: BotTarget = event.approval.groupId
						? { kind: "group", id: event.approval.groupId }
						: { kind: "bot", id: event.approval.botId };
					const activelyViewed = isTargetActivelyViewed(get().activeTarget, key);
					if (!activelyViewed) {
						const botName = get().bots.find(b => b.id === event.approval.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							variant: "warning",
							title: `${botName} · ${translate("bots.approvalNeeded")}`,
							body: event.approval.title,
							activelyViewing: false,
							target,
							dedupeKey: `bot-approval:${event.approval.id}`,
						});
					}
				}
				break;
			}
			case "approval.resolved": {
				set(state => ({ approvals: upsertById(state.approvals, event.approval) }));
				break;
			}
			case "audit.created": {
				set(state => ({
					audit: upsertById(state.audit, event.entry).slice(0, 200),
				}));
				break;
			}
			case "group.created":
			case "group.updated": {
				set(state => ({ groups: upsertById(state.groups, event.group) }));
				break;
			}
			case "group.deleted": {
				set(state => {
					const groups = state.groups.filter(g => g.id !== event.groupId);
					const nextGroupMessages = { ...state.groupMessages };
					delete nextGroupMessages[event.groupId];
					const nextGroupStreaming = { ...state.groupStreaming };
					delete nextGroupStreaming[event.groupId];
					const removedRunIds = new Set(state.runs.filter(r => r.groupId === event.groupId).map(r => r.id));
					const nextToolSteps: Record<string, BotToolStep[]> = {};
					for (const [runId, steps] of Object.entries(state.toolSteps)) {
						if (removedRunIds.has(runId)) continue;
						const kept = steps.filter(step => step.groupId !== event.groupId);
						if (kept.length > 0) nextToolSteps[runId] = kept;
					}
					const nextUnread = { ...state.unreadCounts };
					delete nextUnread[`group:${event.groupId}`];
					const nextFailedAttention = { ...state.failedAttention };
					delete nextFailedAttention[`group:${event.groupId}`];
					const nextSummaries = { ...state.targetSummaries };
					delete nextSummaries[`group:${event.groupId}`];
					const nextLoaded = { ...state.groupMessagesLoaded };
					delete nextLoaded[event.groupId];
					const nextDrafts = { ...state.draftsByTarget };
					delete nextDrafts[`group:${event.groupId}`];
					const nextDividers = { ...state.unreadDividerMessageIdByTarget };
					delete nextDividers[`group:${event.groupId}`];
					const nextTarget =
						state.activeTarget?.kind === "group" && state.activeTarget.id === event.groupId
							? state.activeBotId
								? ({ kind: "bot", id: state.activeBotId } as const)
								: null
							: state.activeTarget;
					return {
						groups,
						groupMessages: nextGroupMessages,
						groupStreaming: nextGroupStreaming,
						runs: state.runs.filter(r => r.groupId !== event.groupId),
						approvals: state.approvals.filter(a => a.groupId !== event.groupId),
						delegations: state.delegations.filter(d => d.groupId !== event.groupId),
						toolSteps: nextToolSteps,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
						groupMessagesLoaded: nextLoaded,
						draftsByTarget: nextDrafts,
						unreadDividerMessageIdByTarget: nextDividers,
						activeTarget: nextTarget,
					};
				});
				break;
			}
			case "group.message.created": {
				let shouldNotify = false;
				const preview = summarizeBotMessagePreview(event.message);
				const hiddenStub = isHiddenBotStubMessage(event.message);
				set(state => {
					const current = state.groupMessages[event.message.groupId] ?? [];
					const alreadyExists = current.some(msg => msg.id === event.message.id);
					let nextList: BotGroupMessage[];
					if (alreadyExists) {
						nextList = current.map(msg => (msg.id === event.message.id ? event.message : msg));
					} else {
						const optimisticIdx =
							event.message.senderKind === "user"
								? current.findIndex(
										msg =>
											msg.id.startsWith("optimistic:") &&
											msg.senderKind === "user" &&
											msg.content === event.message.content,
									)
								: -1;
						if (optimisticIdx !== -1) {
							nextList = [...current];
							nextList[optimisticIdx] = event.message;
						} else {
							nextList = [...current, event.message];
						}
					}
					const nextGroupStreaming = { ...state.groupStreaming };
					if (event.message.senderKind === "bot" && event.message.senderBotId) {
						const groupMap = { ...(nextGroupStreaming[event.message.groupId] ?? {}) };
						delete groupMap[event.message.senderBotId];
						nextGroupStreaming[event.message.groupId] = groupMap;
					}
					const key = `group:${event.message.groupId}`;
					const activelyViewed = isTargetActivelyViewed(state.activeTarget, key);
					const nextUnread = { ...state.unreadCounts };
					const nextFailedAttention = { ...state.failedAttention };
					const nextSummaries = { ...state.targetSummaries };
					if (!hiddenStub) {
						const prevSummary = state.targetSummaries[key];
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.message.createdAt),
							lastPreview: preview ?? prevSummary?.lastPreview ?? null,
							unreadCount: prevSummary?.unreadCount ?? 0,
							lastReadAt: activelyViewed ? event.message.createdAt : (prevSummary?.lastReadAt ?? null),
						};
					}
					if (event.message.senderKind === "bot" && !alreadyExists && !hiddenStub) {
						delete nextFailedAttention[key];
						if (!activelyViewed) {
							nextUnread[key] = (nextUnread[key] ?? 0) + 1;
							shouldNotify = true;
						}
					}
					return {
						groupMessages: { ...state.groupMessages, [event.message.groupId]: nextList },
						groupStreaming: nextGroupStreaming,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
					};
				});
				if (shouldNotify && preview) {
					const groupName = get().groups.find(g => g.id === event.message.groupId)?.name ?? "Group";
					const senderName = event.message.senderBotId
						? get().bots.find(b => b.id === event.message.senderBotId)?.name
						: undefined;
					notifyIncomingBotActivity({
						title: senderName ? `${groupName} · ${senderName}` : groupName,
						body: preview,
						activelyViewing: false,
						target: { kind: "group", id: event.message.groupId },
						dedupeKey: `group-msg:${event.message.id}`,
					});
				} else if (
					event.message.senderKind === "bot" &&
					!hiddenStub &&
					isTargetActivelyViewed(get().activeTarget, `group:${event.message.groupId}`)
				) {
					persistMarkRead(`group:${event.message.groupId}`, event.message.createdAt);
				}
				break;
			}
			case "group.delta": {
				set(state => {
					const existingGroup = state.groupStreaming[event.groupId] ?? {};
					return {
						groupStreaming: {
							...state.groupStreaming,
							[event.groupId]: {
								...existingGroup,
								[event.botId]: `${existingGroup[event.botId] ?? ""}${event.delta}`,
							},
						},
					};
				});
				break;
			}
			case "delegation.updated": {
				set(state => ({ delegations: upsertById(state.delegations, event.delegation) }));
				break;
			}
			case "workspace.settings.updated": {
				set({ workspaceSettings: event.settings });
				break;
			}
		}
	};

	const setActiveBotInternal = (botId: string | null) => {
		get().setActiveTarget(botId ? { kind: "bot", id: botId } : null);
	};

	return {
		hostMode: defaultHostMode(),
		connection: null,
		savedRemoteHosts: [],
		activePairingCode: null,
		connectionState: "disconnected",
		connected: false,
		connecting: false,
		error: null,
		bots: [],
		routines: [],
		routineProposals: [],
		runs: [],
		approvals: [],
		audit: [],
		groups: [],
		delegations: [],
		toolSteps: {},
		messages: {},
		groupMessages: {},
		computers: {},
		containerStats: {},
		filesCache: {},
		streaming: {},
		groupStreaming: {},
		workingPhrases: {},
		unreadCounts: {},
		failedAttention: {},
		dismissedFailedRunIds: {},
		draftsByTarget: {},
		unreadDividerMessageIdByTarget: {},
		jumpToRunRequest: null,
		targetSummaries: {},
		messagesLoadedByBot: {},
		groupMessagesLoaded: {},
		activeBotId: null,
		activeTarget: null,
		dockerStatus: null,
		dockerStarting: false,
		remotePreflighting: false,
		remotePreflightReport: null,
		remoteDeploying: false,
		remoteDeployProgress: null,
		workspaceSettings: { ...DEFAULT_WORKSPACE_SETTINGS },
		displayPrefs: readDisplayPrefs(),
		setDisplayPrefs: patch => {
			const next: BotChatDisplayPrefs = { ...get().displayPrefs, ...patch };
			writeDisplayPrefs(next);
			set({ displayPrefs: next });
		},
		updateWorkspaceSettings: async patch => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const settings = await bridge.updateWorkspaceSettings(patch);
				set({ workspaceSettings: settings });
				return settings;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ settings: BotWorkspaceSettings }>(connection, "/api/workspace-settings", {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			set({ workspaceSettings: res.settings });
			return res.settings;
		},
		remoteDeployLogs: [],
		restoreAttempted: false,

		clearError: () => set({ error: null }),

		restoreConnection: async () => {
			if (get().restoreAttempted) return;
			if (restorePromise) {
				await restorePromise;
				return;
			}
			restorePromise = (async () => {
				const preferred = readPreferredMode();
				const canLocal = Boolean(getLocalBotsBridge());
				const stored = await readSecureConnection();

				if (!canLocal || preferred === "remote" || preferred === "local-docker") {
					if (stored) {
						const mode: BotHostMode = preferred === "local-docker" ? "local-docker" : "remote";
						set({
							hostMode: mode,
							connection: stored,
							connectionState: "connecting",
							connected: false,
							restoreAttempted: true,
						});
						await connectSocket();
						return;
					}
					if (!canLocal) {
						set({ restoreAttempted: true });
						return;
					}
				}

				set({ restoreAttempted: true });
				await initLocalMode();
			})();
			try {
				await restorePromise;
			} finally {
				restorePromise = null;
			}
		},

		switchHostMode: async mode => {
			const switchGen = ++modeSwitchGeneration;
			writePreferredMode(mode);
			clearPhraseTimers();
			pendingUnreadDividerByTarget.clear();
			const emptyTransient = emptyTransientHostState();
			if (mode === "local") {
				closeSocket();
				set({
					...emptyTransient,
					hostMode: "local",
					connection: null,
					connected: false,
					connecting: false,
					connectionState: "disconnected",
					error: null,
				});
				await initLocalMode();
				return;
			}
			if (mode === "local-docker") {
				closeSocket();
				teardownLocalSubscription();
				set({ ...emptyTransient, hostMode: "local-docker", error: null });
				const status = await get().refreshDockerStatus();
				if (switchGen !== modeSwitchGeneration) return;
				if (status?.running && status.hostUrl && status.pairingCode) {
					await get().connect(status.hostUrl, status.pairingCode, "local-docker");
					return;
				}
				set({
					...emptyTransient,
					connection: null,
					connected: false,
					connecting: false,
					connectionState: "disconnected",
				});
				return;
			}
			closeSocket();
			teardownLocalSubscription();
			set({ ...emptyTransient, hostMode: "remote", error: null });
			const stored = await readSecureConnection();
			if (switchGen !== modeSwitchGeneration) return;
			if (stored) {
				set({ connection: stored, connectionState: "connecting", connected: false });
				await connectSocket();
			} else {
				set({
					...emptyTransient,
					connection: null,
					connected: false,
					connecting: false,
					connectionState: "disconnected",
				});
			}
		},

		connect: async (baseUrl, pairingCode, mode = "remote", metadata) => {
			const gen = ++modeSwitchGeneration;
			closeSocket();
			teardownLocalSubscription();
			clearPhraseTimers();
			pendingUnreadDividerByTarget.clear();
			const normalizedUrl = normalizeBaseUrl(baseUrl);
			set({
				hostMode: mode,
				connecting: true,
				connectionState: "connecting",
				error: null,
			});
			try {
				const res = await fetch(`${normalizedUrl}/api/pair`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ code: pairingCode.trim() }),
				});
				if (!res.ok) {
					throw new Error(errorMessageFromBody(res.status, await res.text()));
				}
				const data = (await res.json()) as { token: string };
				if (gen !== modeSwitchGeneration) return;
				const connection: BotHostConnection = { baseUrl: normalizedUrl, token: data.token };
				await writeSecureConnection({
					...connection,
					lastPairingCode: pairingCode.trim() || null,
					...metadata,
				});
				if (gen !== modeSwitchGeneration) return;
				writePreferredMode(mode);
				set({
					...emptyTransientHostState(),
					hostMode: mode,
					connection,
					activePairingCode: pairingCode.trim() || null,
					connecting: false,
					connected: true,
					connectionState: "connected",
					error: null,
				});
				void get().loadSavedRemoteHosts();
				await connectSocket();
				if (gen !== modeSwitchGeneration) return;
				await get().sync();
			} catch (error) {
				if (gen !== modeSwitchGeneration) return;
				set({
					connecting: false,
					connected: false,
					connectionState: "disconnected",
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		},

		loadSavedRemoteHosts: async () => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.listSavedHosts) return get().savedRemoteHosts;
			try {
				const hosts = await store.listSavedHosts();
				set({ savedRemoteHosts: hosts });
				return hosts;
			} catch {
				return get().savedRemoteHosts;
			}
		},

		connectSavedRemoteHost: async id => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.selectSavedHost) throw new Error("Saved remote hosts require the desktop app.");
			const gen = ++modeSwitchGeneration;
			closeSocket();
			teardownLocalSubscription();
			clearPhraseTimers();
			pendingUnreadDividerByTarget.clear();
			set({ hostMode: "remote", connecting: true, connectionState: "connecting", error: null });
			try {
				const selected = await store.selectSavedHost(id);
				if (gen !== modeSwitchGeneration) return;
				if (!selected) throw new Error("Saved remote host credentials could not be loaded.");
				const connection: BotHostConnection = {
					baseUrl: normalizeBaseUrl(selected.baseUrl),
					token: selected.token,
				};
				writePreferredMode("remote");
				set({
					...emptyTransientHostState(),
					hostMode: "remote",
					connection,
					activePairingCode: selected.lastPairingCode ?? selected.host.lastPairingCode ?? null,
					connecting: false,
					connected: true,
					connectionState: "connected",
					error: null,
				});
				void get().loadSavedRemoteHosts();
				await connectSocket();
				if (gen !== modeSwitchGeneration) return;
				await get().sync();
			} catch (error) {
				if (gen !== modeSwitchGeneration) return;
				set({
					connecting: false,
					connected: false,
					connectionState: "disconnected",
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		},

		removeSavedRemoteHost: async id => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.removeSavedHost) return;
			const target = get().savedRemoteHosts.find(h => h.id === id);
			const remaining = await store.removeSavedHost(id);
			set({ savedRemoteHosts: remaining });
			if (target && get().connection?.baseUrl === normalizeBaseUrl(target.baseUrl)) {
				get().disconnect();
			}
		},

		disconnect: () => {
			modeSwitchGeneration += 1;
			closeSocket();
			teardownLocalSubscription();
			clearPhraseTimers();
			pendingUnreadDividerByTarget.clear();
			void clearSecureConnection();
			set({
				...emptyTransientHostState(),
				connection: null,
				activePairingCode: null,
				connectionState: "disconnected",
				connected: false,
				connecting: false,
				error: null,
				restoreAttempted: false,
			});
		},

		sync: async () => {
			if (syncPromise) {
				await syncPromise;
				return;
			}
			const gen = modeSwitchGeneration;
			syncPromise = (async () => {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get())) {
					if (bridge) {
						ensureLocalSubscription();
						try {
							const data = await bridge.bootstrap();
							if (gen !== modeSwitchGeneration) return;
							const patch = applyBootstrapSnapshot(get(), data, "local");
							set({
								...patch,
								connected: true,
								connectionState: "connected",
								error: null,
							});
							const target = patch.activeTarget ?? get().activeTarget;
							if (target?.kind === "bot") {
								await get().loadMessages(target.id);
							} else if (target?.kind === "group") {
								await get().loadGroupMessages(target.id);
							}
						} catch (error) {
							if (gen !== modeSwitchGeneration) return;
							set({ error: error instanceof Error ? error.message : String(error) });
						}
					}
					return;
				}
				const connection = get().connection;
				if (!connection) return;
				try {
					const data = await apiRequest<BotBootstrapSnapshot>(connection, "/api/bootstrap");
					if (gen !== modeSwitchGeneration || get().connection !== connection) return;
					const patch = applyBootstrapSnapshot(get(), data);
					set(patch);
					const target = patch.activeTarget ?? get().activeTarget;
					if (target?.kind === "bot") {
						await Promise.all([
							get().loadMessages(target.id),
							get()
								.refreshComputer(target.id)
								.catch(() => undefined),
						]);
					} else if (target?.kind === "group") {
						await get().loadGroupMessages(target.id);
					}
				} catch (error) {
					if (gen !== modeSwitchGeneration) return;
					set({ error: error instanceof Error ? error.message : String(error) });
				}
			})();
			try {
				await syncPromise;
			} finally {
				syncPromise = null;
			}
		},

		refresh: () => get().sync(),

		setActiveBotId: setActiveBotInternal,
		setActiveBot: setActiveBotInternal,

		setActiveTarget: target => {
			const key = targetKey(target);
			set(state => {
				const nextUnread = { ...state.unreadCounts };
				const nextFailed = { ...state.failedAttention };
				const nextDividers = { ...state.unreadDividerMessageIdByTarget };
				const nextSummaries = { ...state.targetSummaries };
				if (key && target) {
					const unreadCount = state.unreadCounts[key] ?? 0;
					const summary = state.targetSummaries[key];
					const summaryReadAt = summary?.lastReadAt ?? null;
					const isLoaded =
						target.kind === "bot"
							? Boolean(state.messagesLoadedByBot[target.id]) || (state.messages[target.id]?.length ?? 0) > 0
							: Boolean(state.groupMessagesLoaded[target.id]) ||
								(state.groupMessages[target.id]?.length ?? 0) > 0;
					if (unreadCount > 0) {
						if (isLoaded) {
							pendingUnreadDividerByTarget.delete(key);
							if (target.kind === "bot") {
								const list = (state.messages[target.id] ?? []).filter(
									m => m.role === "assistant" && !isHiddenBotStubMessage(m),
								);
								const firstUnread =
									summaryReadAt !== null
										? list.find(m => m.createdAt > summaryReadAt)
										: list[Math.max(0, list.length - unreadCount)];
								if (firstUnread) nextDividers[key] = firstUnread.id;
							} else {
								const list = (state.groupMessages[target.id] ?? []).filter(
									m => m.senderKind === "bot" && !isHiddenBotStubMessage(m),
								);
								const firstUnread =
									summaryReadAt !== null
										? list.find(m => m.createdAt > summaryReadAt)
										: list[Math.max(0, list.length - unreadCount)];
								if (firstUnread) nextDividers[key] = firstUnread.id;
							}
						} else {
							pendingUnreadDividerByTarget.set(key, { lastReadAt: summaryReadAt, unreadCount });
						}
					} else if (state.activeTarget && targetKey(state.activeTarget) !== key) {
						pendingUnreadDividerByTarget.delete(key);
						delete nextDividers[key];
					}
					delete nextUnread[key];
					delete nextFailed[key];
					const latestKnownTs =
						target.kind === "bot"
							? (state.messages[target.id]?.at(-1)?.createdAt ?? summary?.lastMessageAt ?? 0)
							: (state.groupMessages[target.id]?.at(-1)?.createdAt ?? summary?.lastMessageAt ?? 0);
					const nextReadAt = Math.max(summary?.lastReadAt ?? 0, latestKnownTs, Date.now());
					nextSummaries[key] = {
						lastMessageAt: summary?.lastMessageAt ?? (latestKnownTs || null),
						lastPreview: summary?.lastPreview ?? null,
						unreadCount: 0,
						lastReadAt: nextReadAt,
					};
				}
				return {
					activeTarget: target,
					activeBotId: target?.kind === "bot" ? target.id : state.activeBotId,
					unreadCounts: nextUnread,
					failedAttention: nextFailed,
					unreadDividerMessageIdByTarget: nextDividers,
					targetSummaries: nextSummaries,
				};
			});
			if (key) persistMarkRead(key);
			if (target?.kind === "bot") {
				void get().loadMessages(target.id);
				void get()
					.refreshComputer(target.id)
					.catch(() => undefined);
			} else if (target?.kind === "group") {
				void get().loadGroupMessages(target.id);
			}
		},

		clearActiveUnread: () => {
			const key = targetKey(get().activeTarget);
			if (!key) return;
			persistMarkRead(key);
			set(state => {
				const summary = state.targetSummaries[key];
				const hadBadge = key in state.unreadCounts || key in state.failedAttention;
				const nextReadAt = Math.max(summary?.lastReadAt ?? 0, summary?.lastMessageAt ?? 0, Date.now());
				const summaryNeedsUpdate = Boolean(
					summary && (summary.unreadCount > 0 || (summary.lastReadAt ?? 0) < nextReadAt),
				);
				if (!hadBadge && !summaryNeedsUpdate) return {};
				const nextUnread = { ...state.unreadCounts };
				const nextFailed = { ...state.failedAttention };
				delete nextUnread[key];
				delete nextFailed[key];
				return {
					unreadCounts: nextUnread,
					failedAttention: nextFailed,
					...(summaryNeedsUpdate && summary
						? {
								targetSummaries: {
									...state.targetSummaries,
									[key]: { ...summary, unreadCount: 0, lastReadAt: nextReadAt },
								},
							}
						: {}),
				};
			});
		},

		setTargetDraft: (key, patch) => {
			set(state => {
				const prev = state.draftsByTarget[key] ?? { text: "", attachments: [] };
				const next = {
					text: patch.text !== undefined ? patch.text : prev.text,
					attachments: patch.attachments !== undefined ? patch.attachments : prev.attachments,
				};
				if (!next.text && next.attachments.length === 0) {
					if (!(key in state.draftsByTarget)) return {};
					const copy = { ...state.draftsByTarget };
					delete copy[key];
					return { draftsByTarget: copy };
				}
				return { draftsByTarget: { ...state.draftsByTarget, [key]: next } };
			});
		},

		clearTargetDraft: key => {
			set(state => {
				if (!(key in state.draftsByTarget)) return {};
				const copy = { ...state.draftsByTarget };
				delete copy[key];
				return { draftsByTarget: copy };
			});
		},

		dismissFailedRun: (runId, key) => {
			set(state => {
				const nextFailed = { ...state.failedAttention };
				if (key) delete nextFailed[key];
				return {
					dismissedFailedRunIds: { ...state.dismissedFailedRunIds, [runId]: true },
					failedAttention: nextFailed,
				};
			});
		},

		clearUnreadDivider: key => {
			set(state => {
				if (!(key in state.unreadDividerMessageIdByTarget)) return {};
				const next = { ...state.unreadDividerMessageIdByTarget };
				delete next[key];
				return { unreadDividerMessageIdByTarget: next };
			});
		},

		requestJumpToRun: (target, runId) => {
			get().setActiveTarget(target);
			set({ jumpToRunRequest: { target, runId, nonce: ++jumpToRunNonce } });
		},

		clearJumpToRun: () => set({ jumpToRunRequest: null }),

		createBot: async payload => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const input: CreateBotInput = {
					name: payload.name,
					avatar: payload.avatar ?? payload.name.slice(0, 2).toUpperCase(),
					avatarShape: payload.avatarShape,
					avatarColor: payload.avatarColor,
					role: payload.role,
					instructions: payload.instructions ?? "",
					model: payload.model ?? "",
					approvalMode: payload.approvalMode,
					workDir: payload.workDir,
					actMode: payload.actMode,
					computerEnabled: payload.computerEnabled,
					computerTakeover: payload.computerTakeover,
					crossInstance: payload.crossInstance,
					approvalTimeoutSec: payload.approvalTimeoutSec,
				};
				const bot = await bridge.createBot(input);
				set(state => ({
					bots: upsertById(state.bots, bot),
					activeBotId: bot.id,
					activeTarget: { kind: "bot", id: bot.id },
				}));
				return bot;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ bot: BotProfile; computer?: BotComputer }>(connection, "/api/bots", {
				method: "POST",
				body: JSON.stringify(payload),
			});
			set(state => ({
				bots: upsertById(state.bots, res.bot),
				computers: res.computer ? { ...state.computers, [res.bot.id]: res.computer } : state.computers,
				activeBotId: res.bot.id,
				activeTarget: { kind: "bot", id: res.bot.id },
			}));
			if (!res.computer) {
				void get()
					.refreshComputer(res.bot.id)
					.catch(() => undefined);
			}
			return res.bot;
		},

		updateBot: async (botId, patch) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const bot = await bridge.updateBot(botId, patch);
				set(state => ({ bots: upsertById(state.bots, bot) }));
				return bot;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ bot: BotProfile }>(connection, `/api/bots/${botId}`, {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			set(state => ({ bots: upsertById(state.bots, res.bot) }));
			return res.bot;
		},

		deleteBot: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteBot(botId);
				applyEvent({ type: "bot.deleted", botId });
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			await apiRequest(connection, `/api/bots/${botId}`, { method: "DELETE" });
			applyEvent({ type: "bot.deleted", botId });
		},

		resetBotSession: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.resetSession(botId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error("Not connected to a bot host.");
				await apiRequest(connection, `/api/bots/${botId}/reset-session`, { method: "POST" });
			}
			set(state => {
				const nextMessages = { ...state.messages };
				nextMessages[botId] = [];
				const nextStreaming = { ...state.streaming };
				delete nextStreaming[botId];
				const nextPhrases = { ...state.workingPhrases };
				delete nextPhrases[botId];
				const nextUnread = { ...state.unreadCounts };
				delete nextUnread[`bot:${botId}`];
				const nextFailed = { ...state.failedAttention };
				delete nextFailed[`bot:${botId}`];
				const nextSummaries = { ...state.targetSummaries };
				delete nextSummaries[`bot:${botId}`];
				const removedRunIds = new Set(
					state.runs.filter(r => r.botId === botId && !r.groupId && !r.routineId).map(r => r.id),
				);
				const nextToolSteps: Record<string, BotToolStep[]> = {};
				for (const [runId, steps] of Object.entries(state.toolSteps)) {
					if (!removedRunIds.has(runId)) nextToolSteps[runId] = steps;
				}
				const nextDividers = { ...state.unreadDividerMessageIdByTarget };
				delete nextDividers[`bot:${botId}`];
				return {
					messages: nextMessages,
					streaming: nextStreaming,
					workingPhrases: nextPhrases,
					unreadCounts: nextUnread,
					failedAttention: nextFailed,
					targetSummaries: nextSummaries,
					unreadDividerMessageIdByTarget: nextDividers,
					runs: state.runs.filter(r => !(r.botId === botId && !r.groupId && !r.routineId)),
					delegations: state.delegations.filter(d => d.fromBotId !== botId),
					toolSteps: nextToolSteps,
				};
			});
		},

		loadMessages: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let incoming: BotMessage[];
			if (!isRemoteTransport(get()) && bridge) {
				incoming = await bridge.loadMessages(botId);
				if (gen !== modeSwitchGeneration) return;
			} else {
				const connection = get().connection;
				if (!connection) return;
				const res = await apiRequest<{ messages: BotMessage[] }>(connection, `/api/bots/${botId}/messages`);
				if (gen !== modeSwitchGeneration || get().connection !== connection) return;
				incoming = res.messages;
			}
			const target = get().activeTarget;
			if (target?.kind === "bot" && target.id !== botId) return;
			if (!target && get().activeBotId !== botId) return;
			const key = `bot:${botId}`;
			const pending = pendingUnreadDividerByTarget.get(key);
			if (pending) pendingUnreadDividerByTarget.delete(key);
			set(state => {
				const merged = mergeMessages(state.messages[botId] ?? [], incoming);
				let nextDividers = state.unreadDividerMessageIdByTarget;
				if (pending) {
					const list = merged.filter(m => m.role === "assistant" && !isHiddenBotStubMessage(m));
					const firstUnread =
						pending.lastReadAt !== null
							? list.find(m => m.createdAt > pending.lastReadAt!)
							: list[Math.max(0, list.length - pending.unreadCount)];
					if (firstUnread) {
						nextDividers = { ...state.unreadDividerMessageIdByTarget, [key]: firstUnread.id };
					}
				}
				return {
					messages: {
						...state.messages,
						[botId]: merged,
					},
					messagesLoadedByBot: {
						...state.messagesLoadedByBot,
						[botId]: true,
					},
					unreadDividerMessageIdByTarget: nextDividers,
				};
			});
		},

		sendMessage: async (botId, content, attachments) => {
			const trimmed = content.trim();
			const hasAttachments = Boolean(attachments && attachments.length > 0);
			if (!trimmed && !hasAttachments) return;
			const optimisticId = `optimistic:${crypto.randomUUID?.() ?? Date.now()}`;
			const optimisticMessage: BotMessage = {
				id: optimisticId,
				botId,
				runId: null,
				role: "user",
				source: "chat",
				content: trimmed,
				...(hasAttachments ? { attachments } : {}),
				createdAt: Date.now(),
			};
			set(state => ({
				messages: {
					...state.messages,
					[botId]: [...(state.messages[botId] ?? []), optimisticMessage],
				},
			}));
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					await bridge.sendMessage(botId, trimmed, attachments);
					return;
				}
				const connection = get().connection;
				if (!connection) throw new Error("Not connected to a bot host.");
				await apiRequest(connection, `/api/bots/${botId}/messages`, {
					method: "POST",
					body: JSON.stringify({ content: trimmed, ...(hasAttachments ? { attachments } : {}) }),
				});
			} catch (error) {
				set(state => ({
					messages: {
						...state.messages,
						[botId]: (state.messages[botId] ?? []).filter(m => m.id !== optimisticId),
					},
				}));
				throw error;
			}
		},

		createGroup: async input => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const group = await bridge.createGroup(input);
				set(state => ({
					groups: upsertById(state.groups, group),
					activeTarget: { kind: "group", id: group.id },
				}));
				return group;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ group: BotGroup }>(connection, "/api/groups", {
				method: "POST",
				body: JSON.stringify(input),
			});
			set(state => ({
				groups: upsertById(state.groups, res.group),
				activeTarget: { kind: "group", id: res.group.id },
			}));
			return res.group;
		},

		updateGroup: async (groupId, patch) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const group = await bridge.updateGroup(groupId, patch);
				set(state => ({ groups: upsertById(state.groups, group) }));
				return group;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ group: BotGroup }>(connection, `/api/groups/${groupId}`, {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			set(state => ({ groups: upsertById(state.groups, res.group) }));
			return res.group;
		},

		deleteGroup: async groupId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteGroup(groupId);
				applyEvent({ type: "group.deleted", groupId });
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			await apiRequest(connection, `/api/groups/${groupId}`, { method: "DELETE" });
			applyEvent({ type: "group.deleted", groupId });
		},

		loadGroupMessages: async groupId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let incoming: BotGroupMessage[];
			if (!isRemoteTransport(get()) && bridge) {
				incoming = await bridge.loadGroupMessages(groupId);
				if (gen !== modeSwitchGeneration) return;
			} else {
				const connection = get().connection;
				if (!connection) return;
				const res = await apiRequest<{ messages: BotGroupMessage[] }>(
					connection,
					`/api/groups/${groupId}/messages`,
				);
				if (gen !== modeSwitchGeneration || get().connection !== connection) return;
				incoming = res.messages;
			}
			const key = `group:${groupId}`;
			const pending = pendingUnreadDividerByTarget.get(key);
			if (pending) pendingUnreadDividerByTarget.delete(key);
			set(state => {
				const merged = mergeGroupMessages(state.groupMessages[groupId] ?? [], incoming);
				let nextDividers = state.unreadDividerMessageIdByTarget;
				if (pending) {
					const list = merged.filter(m => m.senderKind === "bot" && !isHiddenBotStubMessage(m));
					const firstUnread =
						pending.lastReadAt !== null
							? list.find(m => m.createdAt > pending.lastReadAt!)
							: list[Math.max(0, list.length - pending.unreadCount)];
					if (firstUnread) {
						nextDividers = { ...state.unreadDividerMessageIdByTarget, [key]: firstUnread.id };
					}
				}
				return {
					groupMessages: {
						...state.groupMessages,
						[groupId]: merged,
					},
					groupMessagesLoaded: {
						...state.groupMessagesLoaded,
						[groupId]: true,
					},
					unreadDividerMessageIdByTarget: nextDividers,
				};
			});
		},

		sendGroupMessage: async (groupId, content, attachments) => {
			const trimmed = content.trim();
			const hasAttachments = Boolean(attachments && attachments.length > 0);
			if (!trimmed && !hasAttachments) return;
			const optimisticId = `optimistic:${crypto.randomUUID?.() ?? Date.now()}`;
			const optimisticMessage: BotGroupMessage = {
				id: optimisticId,
				groupId,
				runId: null,
				senderKind: "user",
				senderBotId: null,
				content: trimmed,
				mentions: [],
				intent: "visible",
				...(hasAttachments ? { attachments } : {}),
				createdAt: Date.now(),
			};
			set(state => ({
				groupMessages: {
					...state.groupMessages,
					[groupId]: [...(state.groupMessages[groupId] ?? []), optimisticMessage],
				},
			}));
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					await bridge.sendGroupMessage(groupId, trimmed, attachments);
					return;
				}
				const connection = get().connection;
				if (!connection) throw new Error("Not connected to a bot host.");
				await apiRequest(connection, `/api/groups/${groupId}/messages`, {
					method: "POST",
					body: JSON.stringify({ content: trimmed, ...(hasAttachments ? { attachments } : {}) }),
				});
			} catch (error) {
				set(state => ({
					groupMessages: {
						...state.groupMessages,
						[groupId]: (state.groupMessages[groupId] ?? []).filter(m => m.id !== optimisticId),
					},
				}));
				throw error;
			}
		},

		createRoutine: async payload => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const routine = await bridge.createRoutine(payload);
				set(state => ({ routines: upsertById(state.routines, routine) }));
				return routine;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ routine: BotRoutine }>(connection, `/api/bots/${payload.botId}/routines`, {
				method: "POST",
				body: JSON.stringify(payload),
			});
			set(state => ({ routines: upsertById(state.routines, res.routine) }));
			return res.routine;
		},

		updateRoutine: async (routineId, patch) => {
			const previous = get().routines.find(routine => routine.id === routineId) ?? null;
			set(state => ({
				routines: state.routines.map(routine =>
					routine.id === routineId ? { ...routine, ...patch, updatedAt: Date.now() } : routine,
				),
			}));
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					if (!bridge.updateRoutine) throw new Error("Routine editing is unavailable on this host.");
					const routine = await bridge.updateRoutine(routineId, patch);
					set(state => ({ routines: upsertById(state.routines, routine) }));
					return routine;
				}
				const connection = get().connection;
				if (!connection) throw new Error("Not connected to a bot host.");
				const res = await apiRequest<{ routine: BotRoutine }>(connection, `/api/routines/${routineId}`, {
					method: "PATCH",
					body: JSON.stringify(patch),
				});
				if (res.routine) set(state => ({ routines: upsertById(state.routines, res.routine) }));
				return res.routine ?? null;
			} catch (error) {
				if (previous) {
					set(state => ({ routines: upsertById(state.routines, previous) }));
				}
				throw error;
			}
		},

		toggleRoutine: async routineId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const routine = await bridge.toggleRoutine(routineId);
				set(state => ({ routines: upsertById(state.routines, routine) }));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ routine: BotRoutine }>(connection, `/api/routines/${routineId}/pause`, {
				method: "POST",
			});
			set(state => ({ routines: upsertById(state.routines, res.routine) }));
		},

		runRoutine: async routineId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.runRoutine(routineId);
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			await apiRequest(connection, `/api/routines/${routineId}/run`, { method: "POST" });
		},

		deleteRoutine: async routineId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteRoutine(routineId);
				set(state => ({ routines: state.routines.filter(r => r.id !== routineId) }));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			await apiRequest(connection, `/api/routines/${routineId}`, { method: "DELETE" });
			set(state => ({ routines: state.routines.filter(r => r.id !== routineId) }));
		},

		resolveRoutineProposal: async (proposalId, approved) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const proposal = await bridge.resolveRoutineProposal(proposalId, approved);
				if (proposal) {
					set(state => ({ routineProposals: upsertById(state.routineProposals, proposal) }));
				}
				return proposal;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ proposal: BotRoutineProposal }>(
				connection,
				`/api/routine-proposals/${proposalId}/resolve`,
				{
					method: "POST",
					body: JSON.stringify({ approved }),
				},
			);
			set(state => ({ routineProposals: upsertById(state.routineProposals, res.proposal) }));
			return res.proposal;
		},

		undoRoutineProposal: async proposalId => {
			const applyRevertedState = (proposal: BotRoutineProposal) => {
				set(state => {
					let nextRoutines = state.routines;
					if (proposal.state === "reverted") {
						if (proposal.action === "create" && proposal.resultRoutineId) {
							nextRoutines = state.routines.filter(r => r.id !== proposal.resultRoutineId);
						} else if (proposal.previousRoutine) {
							nextRoutines = upsertById(state.routines, proposal.previousRoutine);
						}
					}
					return {
						routineProposals: upsertById(state.routineProposals, proposal),
						routines: nextRoutines,
					};
				});
			};
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const proposal = await bridge.undoRoutineProposal(proposalId);
				if (proposal) applyRevertedState(proposal);
				return proposal;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ proposal: BotRoutineProposal }>(
				connection,
				`/api/routine-proposals/${proposalId}/undo`,
				{ method: "POST" },
			);
			applyRevertedState(res.proposal);
			return res.proposal;
		},

		cancelRun: async runId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.cancelRun(runId);
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			await apiRequest(connection, `/api/runs/${runId}/cancel`, { method: "POST" });
		},

		resolveApproval: async (approvalId, approved, choice) => {
			const previous = get().approvals.find(a => a.id === approvalId);
			const nextState: BotApproval["state"] = approved ? "approved" : "denied";
			set(state => ({
				approvals: state.approvals.map(a =>
					a.id === approvalId ? { ...a, state: nextState, resolvedAt: Date.now() } : a,
				),
			}));
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					await bridge.resolveApproval(approvalId, approved, choice);
					return;
				}
				const connection = get().connection;
				if (!connection) throw new Error("Not connected to a bot host.");
				await apiRequest(connection, `/api/approvals/${approvalId}/resolve`, {
					method: "POST",
					body: JSON.stringify(choice !== undefined ? { approved, choice } : { approved }),
				});
			} catch (error) {
				if (previous) {
					set(state => ({
						approvals: state.approvals.map(a => (a.id === approvalId ? previous : a)),
					}));
				}
				throw error;
			}
		},

		refreshComputer: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const snap = await bridge.bootstrap();
				const bot = snap.bots.find(b => b.id === botId);
				const running = snap.runs.some(r => r.botId === botId && r.state === "running");
				const existing = snap.computers?.[botId] ?? get().computers[botId];
				const computer: BotComputer = existing ?? {
					botId,
					mode: "local",
					state: running || bot?.status === "ready" ? "running" : "stopped",
					containerId: null,
					ip: null,
					takeover: false,
					controlState: "bot",
					workDir: bot?.workDir,
				};
				set(state => ({
					computers: { ...state.computers, [botId]: computer },
				}));
				return computer;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer`);
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		refreshContainerStats: async botId => {
			if (!isRemoteTransport(get())) return null;
			const connection = get().connection;
			if (!connection) return null;
			const res = await apiRequest<{ stats: BotContainerStats }>(connection, `/api/bots/${botId}/computer/stats`);
			set(state => ({
				containerStats: { ...state.containerStats, [botId]: res.stats },
			}));
			return res.stats;
		},

		startComputer: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a Docker bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/start`, {
				method: "POST",
			});
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		stopComputer: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a Docker bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/stop`, {
				method: "POST",
			});
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		restartComputer: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a Docker bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/restart`, {
				method: "POST",
			});
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		recreateComputer: async (botId, options) => {
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a Docker bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/recreate`, {
				method: "POST",
				body: JSON.stringify({ pull: options?.pull === true }),
			});
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		takeover: async (botId, options) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const computer = await bridge.takeover(botId);
				set(state => ({
					computers: { ...state.computers, [botId]: computer },
				}));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/takeover`, {
				method: "POST",
				body: JSON.stringify({ preserveActiveRun: options?.preserveActiveRun === true }),
			});
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
		},

		release: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const computer = await bridge.release(botId);
				set(state => ({
					computers: { ...state.computers, [botId]: computer },
				}));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/release`, {
				method: "POST",
			});
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
		},

		createVncUrl: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error("Live Desktop VNC requires Local Docker or a Remote Bot Host.");
			const res = await apiRequest<{ ticket: string; url?: string }>(
				connection,
				`/api/bots/${botId}/computer/vnc/ticket`,
				{
					method: "POST",
					body: JSON.stringify({ mode: "control" }),
				},
			);
			if (res.url) return `${connection.baseUrl}${res.url}`;
			const wsPath = `api/bots/${botId}/computer/vnc/websockify?ticket=${encodeURIComponent(res.ticket)}`;
			return `${connection.baseUrl}/api/bots/${botId}/computer/vnc/vnc.html?ticket=${encodeURIComponent(res.ticket)}&autoconnect=1&resize=scale&path=${encodeURIComponent(wsPath)}`;
		},

		createWatchVncUrl: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error("Live Desktop VNC requires Local Docker or a Remote Bot Host.");
			const res = await apiRequest<{ ticket: string; url?: string }>(
				connection,
				`/api/bots/${botId}/computer/vnc/ticket`,
				{
					method: "POST",
					body: JSON.stringify({ mode: "watch" }),
				},
			);
			if (res.url) return `${connection.baseUrl}${res.url}`;
			const wsPath = `api/bots/${botId}/computer/vnc/websockify?ticket=${encodeURIComponent(res.ticket)}`;
			return `${connection.baseUrl}/api/bots/${botId}/computer/vnc/vnc.html?ticket=${encodeURIComponent(res.ticket)}&autoconnect=1&resize=scale&view_only=1&path=${encodeURIComponent(wsPath)}`;
		},

		readClipboard: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
					return navigator.clipboard.readText();
				}
				return "";
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await apiRequest<{ text: string }>(connection, `/api/bots/${botId}/clipboard`);
			return res.text;
		},

		writeClipboard: async (botId, text) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
					await navigator.clipboard.writeText(text);
				}
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			await apiRequest(connection, `/api/bots/${botId}/clipboard`, {
				method: "POST",
				body: JSON.stringify({ text }),
			});
		},

		listFiles: async (botId, dirPath = ".") => {
			const bridge = getLocalBotsBridge();
			let items: BotFileEntry[];
			if (!isRemoteTransport(get()) && bridge) {
				items = await bridge.listFiles(botId, dirPath);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error("Not connected to a bot host.");
				const res = await apiRequest<{ entries?: BotFileEntry[]; items?: BotFileEntry[] }>(
					connection,
					`/api/bots/${botId}/files/list?path=${encodeURIComponent(dirPath)}`,
				);
				items = res.entries ?? res.items ?? [];
			}
			set(state => ({
				filesCache: {
					...state.filesCache,
					[botId]: {
						...(state.filesCache[botId] ?? {}),
						[dirPath]: items,
					},
				},
			}));
			return items;
		},

		readFile: async (botId, filePath) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				return await bridge.readFile(botId, filePath);
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await fetch(`${connection.baseUrl}/api/bots/${botId}/files?path=${encodeURIComponent(filePath)}`, {
				headers: { authorization: `Bearer ${connection.token}` },
			});
			if (!res.ok) throw new Error(errorMessageFromBody(res.status, await res.text()));
			return await res.text();
		},

		writeFile: async (botId, filePath, content) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.writeFile(botId, filePath, content);
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const body: BodyInit =
				typeof content === "string"
					? content
					: content instanceof Uint8Array
						? new Blob([Uint8Array.from(content)])
						: new Blob([content]);
			const res = await fetch(`${connection.baseUrl}/api/bots/${botId}/files?path=${encodeURIComponent(filePath)}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${connection.token}`,
					"content-type": "application/octet-stream",
				},
				body,
			});
			if (!res.ok) throw new Error(errorMessageFromBody(res.status, await res.text()));
		},

		downloadFile: async (botId, filePath) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (bridge.readFileBytes) {
					const bytes = await bridge.readFileBytes(botId, filePath);
					return new Blob([Uint8Array.from(bytes)], { type: "application/octet-stream" });
				}
				const content = await get().readFile(botId, filePath);
				return new Blob([content], { type: "text/plain;charset=utf-8" });
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			const res = await fetch(`${connection.baseUrl}/api/bots/${botId}/files?path=${encodeURIComponent(filePath)}`, {
				headers: { authorization: `Bearer ${connection.token}` },
			});
			if (!res.ok) throw new Error(errorMessageFromBody(res.status, await res.text()));
			return await res.blob();
		},

		runTerminal: async (botId, command) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				return await bridge.runTerminal(botId, command);
			}
			const connection = get().connection;
			if (!connection) throw new Error("Not connected to a bot host.");
			return await apiRequest<{ exitCode: number; stdout: string; stderr: string }>(
				connection,
				`/api/bots/${botId}/terminal`,
				{
					method: "POST",
					body: JSON.stringify({ command }),
				},
			);
		},

		refreshDockerStatus: async () => {
			const bridge = getLocalBotsBridge();
			if (!bridge) return null;
			try {
				const status = await bridge.dockerStatus();
				set({ dockerStatus: status });
				return status;
			} catch {
				return null;
			}
		},

		startLocalDocker: async () => {
			const bridge = getLocalBotsBridge();
			if (!bridge) return null;
			set({ dockerStarting: true, error: null });
			try {
				const status = await bridge.dockerStart();
				set({ dockerStatus: status, dockerStarting: false });
				if (status.running && status.hostUrl && status.pairingCode) {
					await get().connect(status.hostUrl, status.pairingCode, "local-docker");
				}
				return status;
			} catch (error) {
				set({
					dockerStarting: false,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		},

		stopLocalDocker: async () => {
			const bridge = getLocalBotsBridge();
			if (!bridge) return null;
			const status = await bridge.dockerStop();
			set({ dockerStatus: status });
			if (get().hostMode === "local-docker") {
				await get().switchHostMode("local");
			}
			return status;
		},

		preflightRemoteHost: async request => {
			const bridge = getLocalBotsBridge();
			if (!bridge?.preflightRemote) {
				throw new Error("SSH remote preflight requires the desktop app.");
			}
			set({ remotePreflighting: true, error: null });
			try {
				const report = await bridge.preflightRemote(request);
				set({ remotePreflighting: false, remotePreflightReport: report });
				return report;
			} catch (error) {
				set({
					remotePreflighting: false,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		},

		resetRemotePreflight: () => {
			if (get().remotePreflighting) return;
			set({ remotePreflightReport: null });
		},

		deployRemoteHost: async request => {
			const bridge = getLocalBotsBridge();
			if (!bridge?.deployRemote) {
				throw new Error("SSH remote deployment requires the desktop app.");
			}
			set({
				remoteDeploying: true,
				remoteDeployProgress: {
					phase: "connecting",
					message: `Connecting to ${request.host}…`,
					percent: 5,
					timestamp: Date.now(),
				},
				remoteDeployLogs: [],
				error: null,
			});
			const unsubscribe = bridge.onDeployProgress?.(progress => {
				set(state => ({
					remoteDeployProgress: progress,
					remoteDeployLogs:
						state.remoteDeployLogs.at(-1) === progress.message
							? state.remoteDeployLogs
							: [...state.remoteDeployLogs.slice(-199), progress.message],
				}));
			});
			try {
				const result = await bridge.deployRemote(request);
				set({ remoteDeploying: false });
				await get().connect(result.hostUrl, result.pairingCode, "remote", {
					name: request.host,
					sshHost: request.host,
					sshPort: request.port ?? 22,
					sshUser: request.username,
					exposureMode: result.exposureMode,
				});
				return result;
			} catch (error) {
				set({
					remoteDeploying: false,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			} finally {
				unsubscribe?.();
			}
		},

		cancelRemoteDeploy: async () => {
			const bridge = getLocalBotsBridge();
			try {
				await bridge?.cancelRemoteDeploy?.();
			} catch {
				// ignore cancel bridge errors
			}
			set({ remoteDeploying: false, remoteDeployProgress: null, remoteDeployLogs: [] });
		},

		resetRemoteDeploy: () => {
			if (get().remoteDeploying) return;
			set({ remoteDeployProgress: null, remoteDeployLogs: [], remotePreflightReport: null });
		},
	};
});
