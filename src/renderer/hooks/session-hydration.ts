import { createSessionRpcClient, type TranscriptFetchOptions } from "../../shared/rpc-client";
import type {
	AgentMessage,
	ModelInfo,
	RpcAdvisorStatus,
	RpcGoalState,
	RpcLoopModeState,
	RpcResponse,
	RpcSessionState,
	RpcVibeModeState,
} from "../../shared/rpc-types";
import type { ComposerStore } from "../stores/composer";
import { type MessagesStore, mergeFetchedTranscript, useMessagesStore } from "../stores/messages";
import { type ModelStore, useModelStore } from "../stores/model";
import { type QueueStore, useQueueStore } from "../stores/queue";
import { type SessionStore, useSessionStore } from "../stores/session";
import {
	activeTabCommand,
	focusedSessionRuntime,
	type SessionRuntime,
	sessionRuntime,
	sessionRuntimeStore,
	type TabCommand,
	withSessionRuntime,
} from "../stores/session-runtime-context";
import { type SettingsStore, useSettingsStore } from "../stores/settings";
import { useSubagentGraphStore } from "../stores/subagent-graph";
import { SUBAGENT_SUBSCRIPTION_LEVEL, type SubagentsStore, useSubagentsStore } from "../stores/subagents";
import { ensureTabRuntime } from "../stores/tab-runtime";
import { isTabClosed, useTabsStore } from "../stores/tabs";
import { type TodoStore, todoHistoryFromMessages, useTodoStore } from "../stores/todo";
import { type ToolsStore, useToolsStore } from "../stores/tools";
import { TRANSCRIPT_FOCUS_TTL_MS, useTranscriptFocusStore } from "../stores/transcript-focus";

/** Apply the usage half of a snapshot; caller must already be runtime-scoped. */
function writeUsage(state: RpcSessionState): void {
	const hasUsage = Boolean(state.contextUsage);
	const hasCompactionCount = typeof state.compactionCount === "number";
	const hasScheduled = Array.isArray(state.scheduledPrompts);
	if (!hasUsage && !hasCompactionCount && !hasScheduled) return;
	useSessionStore.setState(session => ({
		// A snapshot without usage proves nothing — the ring renders from this field,
		// so overwriting a good reading with null would make it vanish.
		...(hasUsage ? { contextUsage: state.contextUsage ?? null, statsPulse: session.statsPulse + 1 } : {}),
		...(hasCompactionCount ? { compactionCount: state.compactionCount } : {}),
		...(hasScheduled ? { scheduledPrompts: [...(state.scheduledPrompts ?? [])] } : {}),
	}));
}

/**
 * Land the context-usage reading from a `get_state` snapshot.
 *
 * No session event carries usage, so unlike the rest of a snapshot it is not
 * invalidated by events that arrived while the round trip was in flight.
 */
export function applyUsageSnapshot(state: RpcSessionState, tabId: string): void {
	withSessionRuntime(tabId, () => writeUsage(state));
}

/** Apply a get_state snapshot to every state-derived store. */
export function applySessionState(state: RpcSessionState, fallbackName?: string): void {
	const runtime = focusedSessionRuntime();
	if (runtime) runtime.recovering = false;
	if (useSessionStore.getState().sessionId !== state.sessionId) useSubagentGraphStore.getState().reset();
	useModelStore.getState().setFromState(state);
	useSessionStore.getState().setFromState(state);
	writeUsage(state);
	if (!state.sessionName && fallbackName) {
		useSessionStore.setState({ sessionName: fallbackName });
	}
	useSettingsStore.getState().setFromState(state);
	useTodoStore.getState().setPhases(state.todoPhases);
}

const sessionRefreshVersions = new WeakMap<SessionRuntime, number>();

function applyNonEventSessionFields(state: RpcSessionState): void {
	writeUsage(state);
	useSessionStore.setState({
		planModeEnabled: state.planModeEnabled ?? false,
		preciseModeEnabled: state.preciseModeEnabled ?? false,
		...(state.cwd ? { cwd: state.cwd } : {}),
		...(state.sessionFile !== undefined ? { sessionFile: state.sessionFile } : {}),
		...(state.pendingColdCompaction !== undefined ? { pendingColdCompaction: state.pendingColdCompaction } : {}),
		...(state.activeModelPreset !== undefined ? { activeModelPreset: state.activeModelPreset } : {}),
		...(state.defaultModelPreset !== undefined ? { defaultModelPreset: state.defaultModelPreset } : {}),
		...(state.sampling !== undefined ? { sampling: state.sampling } : {}),
	});
	if (state.preferredModel !== undefined) {
		useModelStore.getState().setPreferredModel(state.preferredModel ?? null);
	}
}

/**
 * Light re-sync of session state (no transcript/subagent fetch). Used for
 * agent_start: server-side plan-mode exits (plan_approval accept) emit no
 * event, so turn start is the sync point that keeps planModeEnabled honest.
 * Model switches go through refreshModelState instead.
 */
export async function refreshSessionState(tabId = useTabsStore.getState().activeTabId): Promise<void> {
	if (!tabId) return;
	// Closed tabs keep their tombstone: never resurrect a runtime for them.
	// Live tabs may legitimately lack one yet (boot race) — create on demand.
	const runtime = isTabClosed(tabId) ? sessionRuntime(tabId) : ensureTabRuntime(tabId);
	if (!runtime) return;
	const version = (sessionRefreshVersions.get(runtime) ?? 0) + 1;
	sessionRefreshVersions.set(runtime, version);
	const sessionId = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId;
	const eventVersion = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().getEventVersion();
	try {
		const res = await runtime.command({ type: "get_state" });
		if (
			sessionRefreshVersions.get(runtime) !== version ||
			sessionRuntime(tabId) !== runtime ||
			sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId !== sessionId ||
			!res.success ||
			res.data == null
		)
			return;
		const state = res.data as RpcSessionState;
		// Events that landed during the round trip already updated the stores, so
		// this snapshot is behind on everything they carry. Usage and config/mode
		// fields have no event carrier, so apply them even when eventVersion churned.
		const churned =
			sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().getEventVersion() !== eventVersion;
		withSessionRuntime(tabId, () => {
			if (churned) applyNonEventSessionFields(state);
			else applySessionState(state);
		});
	} catch {
		// Transient — the next heartbeat or hydration retries.
	}
}

const configSnapshotVersions = new WeakMap<SessionRuntime, number>();

/** Narrow get_state sync for `config_update`: updates presets, pending compaction, and modes without re-running settings sync or clobbering live streaming state. */
export async function refreshConfigSnapshot(tabId = useTabsStore.getState().activeTabId): Promise<void> {
	if (!tabId) return;
	const runtime = isTabClosed(tabId) ? sessionRuntime(tabId) : ensureTabRuntime(tabId);
	if (!runtime) return;
	const version = (configSnapshotVersions.get(runtime) ?? 0) + 1;
	configSnapshotVersions.set(runtime, version);
	const sessionId = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId;
	try {
		const res = await runtime.command({ type: "get_state" });
		if (
			configSnapshotVersions.get(runtime) !== version ||
			sessionRuntime(tabId) !== runtime ||
			sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId !== sessionId ||
			!res.success ||
			res.data == null
		)
			return;
		const state = res.data as RpcSessionState;
		withSessionRuntime(tabId, () => applyNonEventSessionFields(state));
	} catch {
		// Transient — next config or hydration retries.
	}
}

const modelRefreshVersions = new WeakMap<SessionRuntime, number>();

/** Re-sync the model-derived stores after a model switch, ignoring event churn. */
export async function refreshModelState(tabId = useTabsStore.getState().activeTabId): Promise<void> {
	if (!tabId) return;
	const runtime = isTabClosed(tabId) ? sessionRuntime(tabId) : ensureTabRuntime(tabId);
	if (!runtime) return;
	const version = (modelRefreshVersions.get(runtime) ?? 0) + 1;
	modelRefreshVersions.set(runtime, version);
	const sessionId = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId;
	try {
		const res = await runtime.command({ type: "get_state" });
		if (
			modelRefreshVersions.get(runtime) !== version ||
			sessionRuntime(tabId) !== runtime ||
			sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId !== sessionId ||
			!res.success ||
			res.data == null
		)
			return;
		const state = res.data as RpcSessionState;
		withSessionRuntime(tabId, () => {
			useModelStore.getState().setFromState(state);
			// Another model means another context window, so the usage ring has to
			// follow the switch even though the token count did not change.
			writeUsage(state);
		});
	} catch {
		// Transient — the next hydration retries.
	}
}

/** Re-read a payload-free sidecar snapshot into one tab's session store, dropping replies for a replaced runtime. */
async function refreshSidecarSnapshot(
	tabId: string | null,
	command: "get_config_warnings" | "get_advisor_status",
	apply: (data: unknown) => Partial<SessionStore>,
): Promise<void> {
	if (!tabId) return;
	const runtime = isTabClosed(tabId) ? sessionRuntime(tabId) : ensureTabRuntime(tabId);
	if (!runtime) return;
	try {
		const res = await runtime.command({ type: command });
		if (sessionRuntime(tabId) !== runtime || !res.success) return;
		withSessionRuntime(tabId, () => useSessionStore.setState(apply(res.data)));
	} catch {
		// Transient — the next event or hydration retries.
	}
}

/** Re-read the sidecar's collected configuration warnings (config_warnings_changed carries none). */
export function refreshConfigWarnings(tabId = useTabsStore.getState().activeTabId): Promise<void> {
	return refreshSidecarSnapshot(tabId, "get_config_warnings", data => {
		const warnings = (data as { warnings?: unknown } | undefined)?.warnings;
		return { configWarnings: Array.isArray(warnings) ? warnings.filter(w => typeof w === "string") : [] };
	});
}

/** Ask Main which proxies it is keeping from the agent; a respawn is what changes the answer, and hydrate follows one. */
async function refreshProxyWarnings(tabId: string): Promise<void> {
	const runtime = sessionRuntime(tabId);
	try {
		const proxyWarnings = await window.omp.sidecar.getProxyWarnings();
		if (sessionRuntime(tabId) !== runtime) return;
		withSessionRuntime(tabId, () => useSessionStore.setState({ proxyWarnings }));
	} catch {
		// Transient — the next hydration retries.
	}
}

/** Re-read advisor roster status and spend (advisor_* events carry none). */
export function refreshAdvisorStatus(tabId = useTabsStore.getState().activeTabId): Promise<void> {
	return refreshSidecarSnapshot(tabId, "get_advisor_status", data => ({
		advisorStatus: (data as RpcAdvisorStatus | undefined) ?? null,
	}));
}

function asModelInfo(value: unknown): ModelInfo | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as ModelInfo;
	return typeof candidate.provider === "string" && typeof candidate.id === "string" ? candidate : undefined;
}

/**
 * Apply an out-of-band authoritative model: the `set_model` response and
 * `config_update` frames both carry the sidecar's live model. This is the only
 * channel for a switch that emits no `model_changed` at all — re-selecting the
 * current provider+id is a no-op server-side, so without it a stale label can
 * never be corrected.
 */
export function applyModelInfo(model: unknown, tabId: string | null): void {
	const info = asModelInfo(model);
	if (!info || !tabId) return;
	withSessionRuntime(tabId, () => useModelStore.setState({ model: info }));
}

type HydrationGuard = () => boolean;

/** Goal statuses past which no live goal remains — UI surfaces must clear. */
const TERMINAL_GOAL_STATUSES: Record<string, true> = { dropped: true, complete: true };

/** True when a goal status is terminal (`complete` or `dropped`). */
export function isTerminalGoalStatus(status?: string): boolean {
	return status !== undefined && TERMINAL_GOAL_STATUSES[status] === true;
}

/**
 * True when a goal status represents an unfinished, actionable goal even when
 * `enabled` is false (e.g. a paused or budget-limited goal waiting for Resume or Drop).
 */
export function isLiveGoalStatus(status?: string): boolean {
	return status === "paused" || status === "budget-limited";
}

/** True when a goal snapshot has a live, non-terminal goal to display and manage. */
export function isLiveGoal(state: { enabled?: boolean; status?: string } | null | undefined): boolean {
	if (!state || isTerminalGoalStatus(state.status)) return false;
	return state.enabled === true || isLiveGoalStatus(state.status);
}

/** Fetch the live goal state (get_goal) into the session store; clears when no goal is live. */
export async function syncGoal(tabId: string, command: TabCommand, isCurrent: HydrationGuard): Promise<void> {
	const before = withSessionRuntime(tabId, () => useSessionStore.getState());
	const beforeEventVersion = before.getEventVersion();
	try {
		const res = await command({ type: "get_goal" });
		if (!isCurrent() || !res.success) return;
		const current = withSessionRuntime(tabId, () => useSessionStore.getState());
		if (
			current.getEventVersion() !== beforeEventVersion ||
			current.goal !== before.goal ||
			current.goalState !== before.goalState
		)
			return;
		// get_goal wire payload is RpcGoalState; `data` crosses the bridge as unknown.
		const data = res.data as RpcGoalState | undefined;
		withSessionRuntime(tabId, () => {
			if (!data || !isLiveGoal(data)) {
				useSessionStore.setState({ goal: null, goalState: null });
				return;
			}
			useSessionStore.setState({
				goal: typeof data.objective === "string" ? { objective: data.objective } : null,
				goalState: { status: data.status },
			});
		});
	} catch {
		// Transient — the next goal_updated event or hydration retries.
	}
}

/** Fetch the live loop-mode state (get_loop_mode) into the session store; null on failure. */
export async function syncLoopMode(tabId: string, command: TabCommand, isCurrent: HydrationGuard): Promise<void> {
	const before = withSessionRuntime(tabId, () => useSessionStore.getState().loopMode);
	try {
		const res = await command({ type: "get_loop_mode" });
		if (!isCurrent() || !res.success) return;
		if (withSessionRuntime(tabId, () => useSessionStore.getState().loopMode) !== before) return;
		// get_loop_mode wire payload is RpcLoopModeState; `data` crosses the bridge as unknown.
		withSessionRuntime(tabId, () => {
			useSessionStore.setState({ loopMode: (res.data as RpcLoopModeState | undefined) ?? null });
		});
	} catch {
		// Transient — the next loop_mode_update event or hydration retries.
	}
}

/** Fetch the live vibe-mode state (get_vibe_mode) into the session store; no event exists. */
export async function syncVibeMode(tabId: string, command: TabCommand, isCurrent: HydrationGuard): Promise<void> {
	try {
		const res = await command({ type: "get_vibe_mode" });
		if (!isCurrent() || !res.success) return;
		const data = res.data as RpcVibeModeState | undefined;
		withSessionRuntime(tabId, () => {
			useSessionStore.setState({ vibeModeEnabled: data?.enabled === true });
		});
	} catch {
		// Transient — the next hydration retries.
	}
}

interface HydrationWatermark {
	sessionId: string | null;
	bodyRevision: number | undefined;
	hydratedMessagesRef: AgentMessage[] | null;
	hydratedTurnIsLive: boolean;
	hydratedActiveToolsRef: ToolsStore["activeTools"] | null;
}

interface InflightTabHydration {
	promise: Promise<void>;
	eventVersion: number | undefined;
	sessionId: string | null;
	pendingSessionPath: string | null;
	initialStateIdentity: string | null;
	needsTranscriptSync: boolean;
	messagesRef: AgentMessage[];
	liveMessagesRef: AgentMessage[];
	activeToolsRef: ToolsStore["activeTools"] | null;
}

export interface HydrateTabSessionOptions {
	/** Opt in to coalescing concurrent passive boot/focus/status waves. */
	coalesce?: boolean;
}

function initialStateSessionIdentity(initialState: RpcResponse | undefined): string | null {
	if (!initialState?.success || !initialState.data || typeof initialState.data !== "object") return null;
	const state = initialState.data as Partial<RpcSessionState>;
	const sessionId = typeof state.sessionId === "string" ? state.sessionId : "";
	const sessionFile = typeof state.sessionFile === "string" ? state.sessionFile : "";
	if (!sessionId && !sessionFile) return null;
	return `${sessionId}\u0000${sessionFile}`;
}

function hasPendingTranscriptFocusForTab(tabId: string, sessionStore: SessionStore | undefined): boolean {
	const target = useTranscriptFocusStore.getState().target;
	if (!target) return false;
	if (Date.now() - target.requestedAt > TRANSCRIPT_FOCUS_TTL_MS) return false;
	const tab = useTabsStore.getState().tabs.find(entry => entry.id === tabId);
	const tabSessionPath = tab?.pendingSessionPath || tab?.sessionPath || sessionStore?.sessionFile || "";
	const tabSessionId = tab?.sessionId || sessionStore?.sessionId || "";
	if (!tabSessionPath && !tabSessionId) return true;
	if (tabSessionPath && target.sessionPath === tabSessionPath) return true;
	if (tabSessionId && target.sessionId !== undefined && target.sessionId === tabSessionId) return true;
	if (!tabSessionPath && target.sessionId === undefined) return true;
	return false;
}

const hydrationVersions = new WeakMap<SessionRuntime, number>();
const hydrationWatermarks = new WeakMap<SessionRuntime, HydrationWatermark>();
const inflightTabHydrations = new WeakMap<SessionRuntime, InflightTabHydration>();
let legacyHydrationVersion = 0;
let legacyHydrationWatermark: HydrationWatermark | undefined;

interface TranscriptFetchData {
	messages?: AgentMessage[];
	sessionId?: string;
	bodyRevision?: number;
	incremental?: boolean;
	anchorEntryId?: string;
}

function hasStrippedToolCalls(message: AgentMessage): boolean {
	return (
		message.role === "assistant" &&
		"strippedToolCalls" in message &&
		typeof (message as { strippedToolCalls?: unknown }).strippedToolCalls === "number" &&
		((message as { strippedToolCalls?: number }).strippedToolCalls ?? 0) > 0
	);
}

/**
 * Trailing committed entryId usable as an incremental fetch anchor.
 * Returns undefined when:
 * - the store needs a full sync (`needsTranscriptSync`),
 * - any non-local row lacks an `entryId`, or
 * - the current trailing turn (after the last user/custom prompt) carries
 *   `strippedToolCalls > 0`, since committing a toolResult retroactively
 *   restores toolCall blocks on that assistant entry and requires a full
 *   (cached, paged) read rather than an incremental append.
 *
 * Invariant: whenever this returns a string, it is the exact last persisted
 * message in `messages`, so `delta.length === 0` is strictly equivalent to
 * "no new committed messages after `beforeMessages`".
 */
function incrementalAnchorEntryId(messages: readonly AgentMessage[], needsTranscriptSync: boolean): string | undefined {
	if (needsTranscriptSync || messages.length === 0) return undefined;
	let anchor: string | undefined;
	let seenPromptAfterTail = false;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message) continue;
		if (message.localOnly === true) continue;
		if (typeof message.entryId !== "string" || message.entryId.length === 0) return undefined;
		if (!seenPromptAfterTail && hasStrippedToolCalls(message)) return undefined;
		if (anchor === undefined) anchor = message.entryId;
		if (message.role === "user" || message.role === "custom") seenPromptAfterTail = true;
	}
	return anchor;
}

function buildTranscriptFetchOptions(
	beforeMessages: readonly AgentMessage[],
	needsTranscriptSync: boolean,
	beforeSessionId: string | null,
	watermark: HydrationWatermark | undefined,
): TranscriptFetchOptions | undefined {
	// Only request an incremental delta when we have verified that `beforeMessages`
	// itself belongs to `beforeSessionId`. During `switch_session` / `/fork`, Core
	// emits `session_info_update` (updating `useSessionStore.sessionId`) before
	// `hydrateTabSession` runs while `messagesStore` still paints the outgoing session.
	if (!beforeSessionId || watermark?.sessionId !== beforeSessionId) return undefined;
	const afterEntryId = incrementalAnchorEntryId(beforeMessages, needsTranscriptSync);
	if (!afterEntryId) return undefined;
	return {
		afterEntryId,
		expectedSessionId: beforeSessionId,
		...(watermark.bodyRevision !== undefined ? { expectedBodyRevision: watermark.bodyRevision } : {}),
	};
}

interface ResolvedTranscript {
	fetched: AgentMessage[];
	unchangedIncremental: boolean;
	sessionId: string | undefined;
	bodyRevision: number | undefined;
}

async function resolveHydratedTranscript(params: {
	data: TranscriptFetchData | undefined;
	beforeMessages: readonly AgentMessage[];
	beforeSessionId: string | null;
	wireSessionId: string | null;
	fetchFull: () => Promise<RpcResponse>;
}): Promise<ResolvedTranscript | null> {
	const { data, beforeMessages, beforeSessionId, wireSessionId, fetchFull } = params;
	const rawMessages = data?.messages ?? [];
	if (data?.incremental !== true) {
		return {
			fetched: rawMessages,
			unchangedIncremental: false,
			sessionId: data?.sessionId,
			bodyRevision: data?.bodyRevision,
		};
	}

	const effectiveSessionId = data.sessionId ?? wireSessionId;
	// Fail closed: never accept an incremental delta if session identity is unverified or changed.
	const sessionVerified =
		effectiveSessionId !== null && beforeSessionId !== null && effectiveSessionId === beforeSessionId;
	const anchorId = data.anchorEntryId;
	let anchorIndex = -1;
	if (sessionVerified && typeof anchorId === "string" && anchorId.length > 0) {
		for (let index = beforeMessages.length - 1; index >= 0; index -= 1) {
			if (beforeMessages[index]?.entryId === anchorId) {
				anchorIndex = index;
				break;
			}
		}
	}
	const hasPersistedAfterAnchor =
		anchorIndex >= 0 && beforeMessages.slice(anchorIndex + 1).some(message => message.localOnly !== true);

	if (!sessionVerified || anchorIndex < 0 || hasPersistedAfterAnchor) {
		let fullResponse: RpcResponse;
		try {
			fullResponse = await fetchFull();
		} catch {
			return null;
		}
		if (!fullResponse.success) return null;
		const fullData = fullResponse.data as TranscriptFetchData | undefined;
		return {
			fetched: fullData?.messages ?? [],
			unchangedIncremental: false,
			sessionId: fullData?.sessionId,
			bodyRevision: fullData?.bodyRevision,
		};
	}

	// Exclude local-only rows from the persisted base: mergeFetchedTranscript
	// reinserts all local-only rows from `current`, so keeping them here would duplicate them.
	const persistedPrefix = beforeMessages.slice(0, anchorIndex + 1).filter(message => message.localOnly !== true);
	const fetched = rawMessages.length === 0 ? persistedPrefix : [...persistedPrefix, ...rawMessages];
	return {
		fetched,
		unchangedIncremental: rawMessages.length === 0,
		sessionId: data.sessionId,
		bodyRevision: data.bodyRevision,
	};
}

/** Shared transcript reconciliation for both tab-scoped and legacy hydration. */
async function applyHydratedTranscript(params: {
	data: TranscriptFetchData | undefined;
	beforeMessages: AgentMessage[];
	beforeLiveMessages: AgentMessage[];
	partialTailCommitted?: boolean;
	partialTailBaseline?: AgentMessage[] | null;
	beforeSessionId: string | null;
	beforeEventVersion: number | undefined;
	wireSessionId: string | null;
	stateIsStreaming: boolean;
	stateIsIdle: boolean;
	watermark: HydrationWatermark | undefined;
	setWatermark: (next: HydrationWatermark) => void;
	isStillValid: () => boolean;
	getEventVersion: () => number | undefined;
	getMessagesStore: () => MessagesStore | undefined;
	getToolsStore: () => ToolsStore | undefined;
	getTodoStore: () => TodoStore | undefined;
	fetchFull: () => Promise<RpcResponse>;
}): Promise<void> {
	const resolved = await resolveHydratedTranscript({
		data: params.data,
		beforeMessages: params.beforeMessages,
		beforeSessionId: params.beforeSessionId,
		wireSessionId: params.wireSessionId,
		fetchFull: params.fetchFull,
	});
	if (!params.isStillValid()) return;
	if (!resolved) {
		const messagesStore = params.getMessagesStore();
		if (params.partialTailCommitted) {
			messagesStore?.setTranscriptHydrated(false);
			messagesStore?.setTranscriptBackfilling(false);
		} else {
			messagesStore?.markTranscriptHydrated();
		}
		return;
	}

	const { fetched, unchangedIncremental } = resolved;
	const messagesStore = params.getMessagesStore();
	const current = messagesStore?.messages ?? [];
	const currentLiveMessages = messagesStore?.liveMessages ?? [];
	// Re-evaluate after any fallback fetchFull() await so events arriving in flight
	// cannot be clobbered by a stale stateIsStreaming snapshot.
	const eventsUnchanged = params.getEventVersion() === params.beforeEventVersion;
	const nextSessionId = resolved.sessionId ?? params.wireSessionId ?? params.beforeSessionId;
	const nextBodyRevision =
		resolved.bodyRevision !== undefined
			? resolved.bodyRevision
			: nextSessionId === params.watermark?.sessionId
				? params.watermark?.bodyRevision
				: undefined;
	const currentToolsRef = params.getToolsStore()?.activeTools ?? null;
	const alreadyHydratedTools =
		params.watermark?.sessionId === nextSessionId &&
		params.watermark?.hydratedMessagesRef === current &&
		params.watermark?.hydratedTurnIsLive === params.stateIsStreaming &&
		params.watermark?.hydratedActiveToolsRef === currentToolsRef;
	const skipHeavyHydration =
		!params.partialTailCommitted &&
		unchangedIncremental &&
		current === params.beforeMessages &&
		params.beforeLiveMessages.length === 0 &&
		currentLiveMessages.length === 0 &&
		alreadyHydratedTools;

	if (skipHeavyHydration) {
		messagesStore?.markTranscriptHydrated();
		params.setWatermark({
			sessionId: nextSessionId,
			bodyRevision: nextBodyRevision,
			hydratedMessagesRef: params.watermark?.hydratedMessagesRef ?? current,
			hydratedTurnIsLive: params.stateIsStreaming,
			hydratedActiveToolsRef: currentToolsRef,
		});
		return;
	}

	const mergeBaseline = params.partialTailBaseline ?? params.beforeMessages;
	if (
		params.partialTailCommitted ||
		!unchangedIncremental ||
		current !== params.beforeMessages ||
		params.beforeLiveMessages.length > 0 ||
		currentLiveMessages.length > 0
	) {
		messagesStore?.reconcileFetched(mergeFetchedTranscript(fetched, mergeBaseline, current));
	} else {
		messagesStore?.markTranscriptHydrated();
	}
	messagesStore?.setTranscriptBackfilling(false);
	if (eventsUnchanged && params.stateIsIdle && params.getMessagesStore()?.liveMessages === params.beforeLiveMessages) {
		params.getMessagesStore()?.clearDeliveredLiveMessages();
	}
	const latestMessages = params.getMessagesStore()?.messages ?? [];
	if (eventsUnchanged) {
		params.getToolsStore()?.hydrateMessages(latestMessages, { turnIsLive: params.stateIsStreaming });
	} else if (params.partialTailCommitted) {
		params.getToolsStore()?.mergeHistoricalMessages(latestMessages);
	}
	// Only a live tab archives plan changes: a reopened one replays them.
	params.getTodoStore()?.seedHistory(todoHistoryFromMessages(latestMessages));
	params.setWatermark({
		sessionId: nextSessionId,
		bodyRevision: nextBodyRevision,
		hydratedMessagesRef: eventsUnchanged ? latestMessages : (params.watermark?.hydratedMessagesRef ?? null),
		hydratedTurnIsLive: eventsUnchanged ? params.stateIsStreaming : (params.watermark?.hydratedTurnIsLive ?? false),
		hydratedActiveToolsRef: eventsUnchanged
			? (params.getToolsStore()?.activeTools ?? null)
			: (params.watermark?.hydratedActiveToolsRef ?? null),
	});
}

export async function hydrateLegacySession(fallbackName?: string, initialState?: RpcResponse): Promise<void> {
	const version = ++legacyHydrationVersion;
	const isCurrent = () => version === legacyHydrationVersion;
	// This path has no tab runtime to scope to, so its stores are resolved by
	// focus at apply time. Remember who we fetched for and refuse to write that
	// snapshot into a pane the user switched to while the RPC was in flight.
	const originRuntime = focusedSessionRuntime();
	const initialMessages = useMessagesStore.getState();
	const beforeMessages = initialMessages.messages;
	const beforeLiveMessages = initialMessages.liveMessages;
	const initialSession = useSessionStore.getState();
	const beforeSessionId = initialSession.sessionId;
	const beforeEventVersion = initialSession.getEventVersion();
	const fetchOptions = buildTranscriptFetchOptions(
		beforeMessages,
		initialMessages.needsTranscriptSync,
		beforeSessionId,
		legacyHydrationWatermark,
	);
	const core = Promise.allSettled([
		initialState ? Promise.resolve(initialState) : activeTabCommand({ type: "get_state" }),
		createSessionRpcClient(activeTabCommand).getTranscript(fetchOptions),
	]);
	const subagents = useSubagentsStore.getState().refresh({ expect: isCurrent });
	const secondary = Promise.allSettled([
		syncGoal("", activeTabCommand, isCurrent),
		syncLoopMode("", activeTabCommand, isCurrent),
		syncVibeMode("", activeTabCommand, isCurrent),
		useQueueStore.getState().refresh(),
		useSettingsStore.getState().syncDisplaySettings(),
		useSettingsStore.getState().syncApproval(),
	]);
	const [stateResult, messagesResult] = await core;
	if (!isCurrent()) return;
	const eventsUnchanged = useSessionStore.getState().getEventVersion() === beforeEventVersion;
	const focusUnchanged = !originRuntime || focusedSessionRuntime() === originRuntime;
	const wireState =
		stateResult.status === "fulfilled" && stateResult.value.success && stateResult.value.data != null
			? (stateResult.value.data as RpcSessionState)
			: null;
	// `get_state` is the only witness to a live turn. A failed read counts as not
	// live: a card left spinning never resolves, while a wrongly aborted card is
	// repaired by the next execution event.
	const stateIsStreaming = wireState?.isStreaming === true;
	const stateIsIdle = wireState != null && !stateIsStreaming;
	if (eventsUnchanged && focusUnchanged && wireState != null) {
		applySessionState(wireState, fallbackName);
		if (wireState.isStreaming && useSessionStore.getState().awaitingModelSince === null) {
			useSessionStore.setState({ awaitingModelSince: Date.now() });
		}
		if (!wireState.isStreaming) useMessagesStore.getState().clearStreaming();
		void activeTabCommand({ type: "set_subagent_subscription", level: SUBAGENT_SUBSCRIPTION_LEVEL });
	}
	if (focusUnchanged && messagesResult.status === "fulfilled" && messagesResult.value.success) {
		await applyHydratedTranscript({
			data: messagesResult.value.data as TranscriptFetchData | undefined,
			beforeMessages,
			beforeLiveMessages,
			beforeSessionId,
			beforeEventVersion,
			wireSessionId: wireState?.sessionId ?? null,
			stateIsStreaming,
			stateIsIdle,
			watermark: legacyHydrationWatermark,
			setWatermark: next => {
				legacyHydrationWatermark = next;
			},
			isStillValid: () => isCurrent() && (!originRuntime || focusedSessionRuntime() === originRuntime),
			getEventVersion: () => useSessionStore.getState().getEventVersion(),
			getMessagesStore: () => useMessagesStore.getState(),
			getToolsStore: () => useToolsStore.getState(),
			getTodoStore: () => useTodoStore.getState(),
			fetchFull: () => createSessionRpcClient(activeTabCommand).getTranscript(),
		});
	} else if (focusUnchanged) {
		useMessagesStore.getState().markTranscriptHydrated();
	}
	await subagents;
	await secondary;
}

/** Reload every renderer store that belongs to the active sidecar session. */
export async function hydrateSession(fallbackName?: string): Promise<void> {
	const tabId = useTabsStore.getState().activeTabId;
	if (!tabId || !sessionRuntime(tabId)) return hydrateLegacySession(fallbackName);
	return hydrateTabSession(tabId, fallbackName);
}

/**
 * Repair a tab whose run state disagrees with a fresh `get_state` read. A
 * parked tab misses its agent_start/agent_end, and its switch-back hydrate is
 * skipped when live events race it or fails when the sidecar is slow to
 * answer; without a later event (never, for a session that went idle) the tab
 * keeps showing a finished run as live, or a live one as idle. Re-hydrates
 * only when no event reached the tab since `eventVersionAtProbe`, the guard
 * hydrate itself applies; a disagreement under live events waits for the next
 * probe.
 */
export function repairStaleRunState(
	tabId: string,
	state: RpcSessionState,
	eventVersionAtProbe: number | undefined,
): void {
	const session = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState();
	if (!session || session.getEventVersion() !== eventVersionAtProbe) return;
	const streamingAgrees = session.isStreaming === (state.isStreaming === true);
	// A lost auto_compaction_end leaves the maintenance row up on an idle tab.
	const compactingAgrees = state.isCompacting === true || (!session.isCompacting && session.compactionInfo == null);
	const backgroundCompactionAgrees = session.isBackgroundCompacting === (state.isBackgroundCompacting === true);
	if (streamingAgrees && compactingAgrees && backgroundCompactionAgrees) return;
	void hydrateTabSession(tabId);
}

function extractHydratedUserText(message: AgentMessage): string {
	if (typeof message.content === "string") return message.content;
	return (message.content ?? []).flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

/**
 * Reconcile an unconfirmed composer submission against hydrated sidecar ground
 * truth (cwd change, live streaming/compaction state, or newly committed
 * trailing user / bash / python / compaction rows).
 */
function reconcileUncertainAgainstHydrated(
	tabId: string,
	wireState: RpcSessionState | null,
	beforeMessages: readonly AgentMessage[],
	latestMessages: readonly AgentMessage[],
): void {
	const composer = sessionRuntimeStore<ComposerStore>(tabId, "composer")?.getState();
	const meta = composer?.uncertainSubmission;
	if (!composer?.submissionUncertain || !meta) return;

	if (wireState?.cwd && meta.originCwd && wireState.cwd !== meta.originCwd) {
		if (composer.reconcileUncertainSubmission("cwd_changed", wireState.cwd)) return;
	}
	if (wireState?.isStreaming && composer.reconcileUncertainSubmission("agent_start")) return;
	if (wireState?.isCompacting && composer.reconcileUncertainSubmission("compact")) return;

	const beforePersistedIds = new Set(
		beforeMessages.filter(msg => msg.localOnly !== true && msg.entryId).map(msg => msg.entryId!),
	);
	const persisted = latestMessages.filter(msg => msg.localOnly !== true);
	if (persisted.length === 0) return;

	const trailingUserTexts: string[] = [];
	const trailingBashCommands: string[] = [];
	const trailingEvalCodes: string[] = [];
	for (let index = persisted.length - 1; index >= 0; index -= 1) {
		const msg = persisted[index]!;
		if (msg.entryId && beforePersistedIds.has(msg.entryId)) break;
		if (msg.role === "user") {
			const text = extractHydratedUserText(msg);
			if (text) trailingUserTexts.push(text);
			break;
		}
		if (msg.role === "bashExecution") {
			if (typeof msg.command === "string" && msg.command) trailingBashCommands.push(msg.command);
			break;
		}
		if (msg.role === "pythonExecution") {
			if (typeof msg.code === "string" && msg.code) trailingEvalCodes.push(msg.code);
			break;
		}
		if (msg.role === "compactionSummary") {
			if (composer.reconcileUncertainSubmission("compact")) return;
		}
	}
	if (trailingUserTexts.length > 0 && composer.reconcileUncertainSubmission("user_text", trailingUserTexts)) return;
	if (trailingBashCommands.length > 0 && composer.reconcileUncertainSubmission("bash", trailingBashCommands)) return;
	if (trailingEvalCodes.length > 0 && composer.reconcileUncertainSubmission("eval", trailingEvalCodes)) return;
}

/** Reload every renderer store belonging to one visible tab. */
export function hydrateTabSession(
	tabId: string,
	fallbackName?: string,
	initialState?: RpcResponse,
	options?: HydrateTabSessionOptions,
): Promise<void> {
	if (isTabClosed(tabId)) return Promise.resolve();
	const runtime = ensureTabRuntime(tabId);
	// Capture before the fetch: committed agent_end rows arriving while the
	// transcript RPC is in flight must survive the merge below.
	const initialMessagesStore = sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState();
	const beforeMessages = initialMessagesStore?.messages ?? [];
	const beforeLiveMessages = initialMessagesStore?.liveMessages ?? [];
	const beforeNeedsTranscriptSync = initialMessagesStore?.needsTranscriptSync === true;
	const beforeTranscriptBackfilling = initialMessagesStore?.transcriptBackfilling === true;
	const initialSessionStore = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState();
	const beforeSessionId = initialSessionStore?.sessionId ?? null;
	const beforeEventVersion = initialSessionStore?.getEventVersion();
	const beforeActiveToolsRef = sessionRuntimeStore<ToolsStore>(tabId, "tools")?.getState().activeTools ?? null;
	const beforePendingSessionPath =
		useTabsStore.getState().tabs.find(entry => entry.id === tabId)?.pendingSessionPath ?? null;
	const initialStateIdentity = initialStateSessionIdentity(initialState);

	// Coalesce concurrent passive hydration waves (e.g. sidecar ready +
	// reconcileTabs + onTabStatus firing within the same boot tick) only when
	// explicitly opted in and when neither the runtime nor its inputs changed.
	if (options?.coalesce === true) {
		const existingInflight = inflightTabHydrations.get(runtime);
		if (
			existingInflight &&
			!fallbackName &&
			existingInflight.eventVersion === beforeEventVersion &&
			existingInflight.sessionId === beforeSessionId &&
			existingInflight.pendingSessionPath === beforePendingSessionPath &&
			(initialStateIdentity === null || existingInflight.initialStateIdentity === initialStateIdentity) &&
			existingInflight.needsTranscriptSync === beforeNeedsTranscriptSync &&
			existingInflight.messagesRef === beforeMessages &&
			existingInflight.liveMessagesRef === beforeLiveMessages &&
			existingInflight.activeToolsRef === beforeActiveToolsRef
		) {
			return existingInflight.promise;
		}
	}

	const version = (hydrationVersions.get(runtime) ?? 0) + 1;
	hydrationVersions.set(runtime, version);
	const isCurrent = (): boolean => hydrationVersions.get(runtime) === version && sessionRuntime(tabId) === runtime;

	const entry: InflightTabHydration = {
		promise: Promise.resolve(),
		eventVersion: beforeEventVersion,
		sessionId: beforeSessionId,
		pendingSessionPath: beforePendingSessionPath,
		initialStateIdentity,
		needsTranscriptSync: beforeNeedsTranscriptSync,
		messagesRef: beforeMessages,
		liveMessagesRef: beforeLiveMessages,
		activeToolsRef: beforeActiveToolsRef,
	};
	const clearInflight = () => {
		if (inflightTabHydrations.get(runtime) === entry) {
			inflightTabHydrations.delete(runtime);
		}
	};

	const run = async (): Promise<void> => {
		const fetchOptions = buildTranscriptFetchOptions(
			beforeMessages,
			beforeNeedsTranscriptSync,
			beforeSessionId,
			hydrationWatermarks.get(runtime),
		);
		let partialTailCommitted = false;
		let partialTailBaseline: AgentMessage[] | null = null;
		const allowPartialTail =
			!fetchOptions &&
			beforeMessages.length === 0 &&
			initialSessionStore?.isStreaming !== true &&
			!hasPendingTranscriptFocusForTab(tabId, initialSessionStore);
		const transcriptOptions: TranscriptFetchOptions | undefined = allowPartialTail
			? {
					onPartialPage: tailPage => {
						if (!isCurrent() || tailPage.messages.length === 0) return;
						const currentTab = useTabsStore.getState().tabs.find(tab => tab.id === tabId);
						if (currentTab?.pendingSessionPath) return;
						const currentSession = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState();
						if (currentSession?.getEventVersion() !== beforeEventVersion) return;
						if (hasPendingTranscriptFocusForTab(tabId, currentSession)) return;
						const currentMessages = sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState();
						if (!currentMessages || currentMessages.messages.length > 0) return;
						partialTailCommitted = true;
						currentMessages.reconcileFetched(tailPage.messages, { backfilling: true });
						partialTailBaseline =
							sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState().messages ?? tailPage.messages;
						sessionRuntimeStore<ToolsStore>(tabId, "tools")
							?.getState()
							.hydrateMessages(partialTailBaseline, { turnIsLive: currentSession?.isStreaming === true });
					},
				}
			: fetchOptions;

		const coreResult = Promise.allSettled([
			initialState ? Promise.resolve(initialState) : runtime.command({ type: "get_state" }),
			createSessionRpcClient(runtime.command).getTranscript(transcriptOptions),
		]);
		const subagentsResult = sessionRuntimeStore<SubagentsStore>(tabId, "subagents")
			?.getState()
			.refresh({ expect: isCurrent });
		const queue = sessionRuntimeStore<QueueStore>(tabId, "queue")?.getState();
		const settings = sessionRuntimeStore<SettingsStore>(tabId, "settings")?.getState();
		const secondaryResult = Promise.allSettled([
			// Goal state isn't on the get_state wire — fetch alongside so the
			// composer chip reflects an active goal after boot/session switches,
			// not only on goal_updated events.
			syncGoal(tabId, runtime.command, isCurrent),
			// Loop and vibe mode likewise: loop_mode_update frames keep loop fresh
			// afterwards; vibe emits nothing, so the Modes window mirrors toggles.
			syncLoopMode(tabId, runtime.command, isCurrent),
			syncVibeMode(tabId, runtime.command, isCurrent),
			// Neither has a payload-bearing event: config_warnings_changed and the
			// advisor_* frames only announce a change, so hydrate reads both.
			refreshConfigWarnings(tabId),
			refreshProxyWarnings(tabId),
			refreshAdvisorStatus(tabId),
			// Queue snapshot: queue_update frames keep it fresh afterwards;
			// get_queue is only the hydrate fallback (boot/reconnect/session
			// switch all land here). refresh() swallows its own failures.
			queue?.refresh(),
			// Project-scoped agent settings can differ between tab workspaces. The
			// settings store is per-tab (each runtime owns one bound to its own
			// command channel), so re-read this tab's sidecar on every hydrate; both
			// methods already reject stale out-of-order replies.
			settings?.syncDisplaySettings(),
			settings?.syncApproval(),
		]);
		let shouldAwaitSecondary = false;
		try {
			const [stateResult, messagesResult] = await coreResult;
			if (!isCurrent()) return;
			const eventsUnchanged =
				sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().getEventVersion() === beforeEventVersion;
			const wireState =
				stateResult.status === "fulfilled" && stateResult.value.success && stateResult.value.data != null
					? (stateResult.value.data as RpcSessionState)
					: null;
			// While a tab's `pendingSessionPath` has not bound on the sidecar yet, never
			// hydrate the pre-switch blank default session (which would stamp
			// `transcriptHydrated: true` on 0 messages and flash the start screen).
			const currentTab = useTabsStore.getState().tabs.find(tab => tab.id === tabId);
			if (currentTab?.pendingSessionPath && wireState?.sessionFile !== currentTab.pendingSessionPath) {
				if (partialTailCommitted || beforeTranscriptBackfilling) {
					const messagesStore = sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState();
					messagesStore?.setTranscriptHydrated(false);
					messagesStore?.setTranscriptBackfilling(false);
				}
				return;
			}
			// `get_state` is the only witness to a live turn. A failed read counts as not
			// live: a card left spinning never resolves, while a wrongly aborted card is
			// repaired by the next execution event.
			const stateIsStreaming = wireState?.isStreaming === true;
			const stateIsIdle = wireState != null && !stateIsStreaming;

			if (eventsUnchanged && wireState != null) {
				withSessionRuntime(tabId, () => applySessionState(wireState, fallbackName));
				// Mid-run attach (launch/reconnect/session switch while the agent is
				// streaming) missed the agent_start that arms the status row — re-arm
				// it like the TUI's ensureLoadingAnimation on guest attach, unless a
				// live marker already carries a more accurate start time. When content
				// is actively streaming the row stays hidden behind StreamingRows.
				const session = sessionRuntimeStore<SessionStore>(tabId, "session");
				const messages = sessionRuntimeStore<MessagesStore>(tabId, "messages");
				if (wireState.isStreaming && session?.getState().awaitingModelSince === null) {
					session.setState({ awaitingModelSince: Date.now() });
				}
				if (!wireState.isStreaming) {
					// Zombie settle: the run finished while this tab sat in the
					// background, so its message_end/agent_end never forwarded and the
					// restored bundle still paints partial assistant content. Clear only
					// those stream buffers (and the waiting marker agent_end would have
					// cleared) here; the transcript merge below separately removes
					// delivered live rows while preserving an unsent local prompt.
					messages?.getState().clearStreaming();
					session?.setState({ awaitingModelSince: null });
				}
				// Per-tab subagent subscription (F-HYDRATE), re-asserted on every
				// successful hydrate: the runtime's command channel routes to THIS tab's
				// sidecar. Tabs that report ready while active also subscribe via the
				// status handlers — this covers tabs that booted or settled in the
				// background, whose frames would otherwise stay silent on return.
				// Idempotent server-side.
				void runtime.command({ type: "set_subagent_subscription", level: SUBAGENT_SUBSCRIPTION_LEVEL });
			} else {
				if (wireState != null) {
					withSessionRuntime(tabId, () => applyNonEventSessionFields(wireState));
				}
				if (!sessionRuntimeStore<ModelStore>(tabId, "model")?.getState().model) {
					void refreshModelState(tabId);
				}
			}

			if (messagesResult.status === "fulfilled" && messagesResult.value.success) {
				await applyHydratedTranscript({
					data: messagesResult.value.data as TranscriptFetchData | undefined,
					beforeMessages,
					beforeLiveMessages,
					partialTailCommitted: partialTailCommitted || beforeTranscriptBackfilling,
					partialTailBaseline,
					beforeSessionId,
					beforeEventVersion,
					wireSessionId: wireState?.sessionId ?? null,
					stateIsStreaming,
					stateIsIdle,
					watermark: hydrationWatermarks.get(runtime),
					setWatermark: next => {
						hydrationWatermarks.set(runtime, next);
					},
					isStillValid: isCurrent,
					getEventVersion: () => sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().getEventVersion(),
					getMessagesStore: () => sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState(),
					getToolsStore: () => sessionRuntimeStore<ToolsStore>(tabId, "tools")?.getState(),
					getTodoStore: () => sessionRuntimeStore<TodoStore>(tabId, "todo")?.getState(),
					fetchFull: () => createSessionRpcClient(runtime.command).getTranscript(),
				});
			} else {
				const messagesStore = sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState();
				if (partialTailCommitted || beforeTranscriptBackfilling) {
					messagesStore?.setTranscriptHydrated(false);
					messagesStore?.setTranscriptBackfilling(false);
				} else {
					messagesStore?.markTranscriptHydrated();
				}
			}
			if (isCurrent()) {
				const latestMessages = sessionRuntimeStore<MessagesStore>(tabId, "messages")?.getState().messages ?? [];
				reconcileUncertainAgainstHydrated(tabId, wireState, beforeMessages, latestMessages);
			}
			shouldAwaitSecondary = true;
		} finally {
			// Release the coalescer immediately once core hydration settles so slow
			// secondary RPCs never trap subsequent hydration waves.
			clearInflight();
		}

		// Subagents and secondary chips do not hold the transcript hostage. Their
		// requests still begin in parallel, but the core session can paint first.
		if (shouldAwaitSecondary) {
			await subagentsResult;
			await secondaryResult;
			if (isCurrent()) {
				const queueState = sessionRuntimeStore<QueueStore>(tabId, "queue")?.getState();
				if (queueState) {
					const queuedTexts = [...queueState.steering, ...queueState.followUp].map(item => item.text);
					if (queuedTexts.length > 0) {
						sessionRuntimeStore<ComposerStore>(tabId, "composer")
							?.getState()
							.reconcileUncertainSubmission("user_text", queuedTexts);
					}
				}
			}
		}
	};

	entry.promise = run();
	inflightTabHydrations.set(runtime, entry);
	return entry.promise;
}
