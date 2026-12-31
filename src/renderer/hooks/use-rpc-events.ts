import {
	applyModelInfo,
	applyUsageSnapshot,
	hydrateLegacySession,
	hydrateSession,
	hydrateTabSession,
	isLiveGoalStatus,
	isTerminalGoalStatus,
	refreshAdvisorStatus,
	refreshConfigSnapshot,
	refreshConfigWarnings,
	refreshModelState,
	refreshSessionState,
	repairStaleRunState,
} from "./session-hydration";

export * from "./session-hydration";

import { useEffect } from "react";
import type { IpcSidecarStatusPayload } from "../../shared/ipc-types";
import {
	type AgentMessage,
	type AgentSessionEvent,
	type AudioContent,
	type AvailableCommand,
	BLOCKING_UI_METHODS,
	type CommandOutputFrame,
	type ConfigUpdateFrame,
	type ExtensionErrorFrame,
	type ImageContent,
	isThinkingLevel,
	type ModelCatalogUpdateFrame,
	type PromptResultFrame,
	type RpcBtwFrame,
	type RpcSessionState,
	type SessionInfoUpdateFrame,
	type SubagentFrame,
} from "../../shared/rpc-types";
import { tabAwaitsTranscript } from "../components/chat/chat-stream-utils";
import {
	receiveComposerPrediction,
	requestComposerPrediction,
	retireComposerPrediction,
	runFinishedWithReply,
} from "../lib/composer-prediction";
import { describeProviderError } from "../lib/errors";
import { formatClock } from "../lib/format";
import { translate } from "../lib/i18n";
import { normalizeLoopUpdate } from "../lib/loop-mode";
import { acceptsActiveTabEvents } from "../lib/tab-routing";
import { type BtwStore, useBtwStore } from "../stores/btw";
import { type ComposerStore, useComposerStore } from "../stores/composer";
import { evaluateSessionCostAlert } from "../stores/cost-alerts";
import { useExtensionUiStore } from "../stores/extension-ui";
import { type MessagesStore, useMessagesStore } from "../stores/messages";
import { clearWorkspaceModelCatalogCache, type ModelStore, useModelStore } from "../stores/model";
import { useNotificationsStore } from "../stores/notifications";
import { usePlanApprovalStore } from "../stores/plan-approval";
import { useQueueStore } from "../stores/queue";
import { type SessionStore, useSessionStore } from "../stores/session";
import {
	activeTabCommand,
	allSessionRuntimes,
	sessionRuntime,
	sessionRuntimeStore,
	type TabCommand,
	withSessionRuntime,
} from "../stores/session-runtime-context";
import { useSettingsStore } from "../stores/settings";
import { SUBAGENT_SUBSCRIPTION_LEVEL, useSubagentsStore } from "../stores/subagents";
import { hasInFlightLongRpc } from "../stores/tab-runtime";
import { isTabClosed, useTabsStore, visibleTabIds } from "../stores/tabs";
import { useToastStore } from "../stores/toast";
import { isTodoTool, todoPhasesFromToolResult, useTodoStore } from "../stores/todo";
import { useToolsStore } from "../stores/tools";
import { useUiStore } from "../stores/ui";

/**
 * Routine informational notice sources suppressed from the toast stack — they
 * fire on every model switch (tool mount/unmount reconciliation) and need no
 * user action. Only their info-level notices are dropped; warnings/errors and
 * notices from any other source still surface as toasts.
 */
const QUIET_NOTICE_SOURCES = new Set(["vision", "xdev"]);

/** Schema defaults for the agent's notify settings (settings-schema.ts). */
const NOTIFY_DEFAULTS = { completion: "on", error: "off", ask: "on" } as const;

type NotifyKind = keyof typeof NOTIFY_DEFAULTS;

/**
 * True while an auto-retry is outstanding. `AgentSession` defers/coalesces the
 * wire-level `agent_end` while a prompt is in flight, so a whole retry saga
 * usually settles with ONE `agent_end` — but any that do arrive mid-saga are
 * intermediate attempts, not the final outcome (mirrors the TUI's gate in
 * event-controller.ts).
 */
const retryPendingTabs = new Set<string>();

/**
 * Most recently submitted slash command per tab, used to label incoming
 * `command_output` frames (which only carry plain `text`) in CommandOutputCard.
 * Stays valid for the full in-flight window of long slash commands (e.g. `/wt`
 * with post-checkout hooks on Windows), then expires shortly after settlement
 * so unrelated later output is never mislabelled.
 */
const PENDING_SLASH_INFLIGHT_TTL_MS = 660_000;
const PENDING_SLASH_SETTLED_TTL_MS = 10_000;
const RELOCATION_OUTPUT_RE = /\bMoved (?:to worktree|session)\b/i;
const pendingSlashCommands = new Map<string, { command: string; at: number; settledAt?: number }>();

export function recordPendingSlashCommand(tabId: string, command: string): void {
	const trimmed = command.split("\n")[0]?.trim() ?? "";
	if (!trimmed.startsWith("/")) return;
	pendingSlashCommands.set(tabId, { command: trimmed, at: Date.now() });
}

export function markPendingSlashCommandSettled(tabId: string): void {
	const entry = pendingSlashCommands.get(tabId);
	if (!entry || entry.settledAt !== undefined) return;
	entry.settledAt = Date.now();
}

export function clearPendingSlashCommand(tabId: string): void {
	pendingSlashCommands.delete(tabId);
}

function recentPendingSlashCommand(tabId: string): string | undefined {
	const entry = pendingSlashCommands.get(tabId);
	if (!entry) return undefined;
	const now = Date.now();
	const expired =
		entry.settledAt !== undefined
			? now - entry.settledAt > PENDING_SLASH_SETTLED_TTL_MS
			: now - entry.at > PENDING_SLASH_INFLIGHT_TTL_MS;
	if (expired) {
		pendingSlashCommands.delete(tabId);
		return undefined;
	}
	return entry.command;
}

function extractUserMessageText(message: AgentMessage): string {
	if (typeof message.content === "string") return message.content;
	return (message.content ?? []).flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

/**
 * Late frames for a tab the user already closed must be dropped: its runtime
 * is gone, and withSessionRuntime would otherwise fall back to the FOCUSED
 * runtime — polluting a live session's transcript, or (a closed tab's
 * in-flight "starting" frame) resetting the focused tab's stores wholesale.
 * An empty tabId (legacy bridge before boot reconciliation) always passes.
 */
function closedTabFrame(tabId: string): boolean {
	return tabId !== "" && isTabClosed(tabId);
}

/**
 * Clear the auto-retry gate. Gates are per-tab: with no explicit target, clear
 * the FOCUSED tab's gate (the tab abortActiveTurn just acted on) — never every
 * tab's, or an Escape in one pane would re-enable error toasts/notifications
 * for a retry saga still running in the other pane.
 */
export function resetRetryPending(tabId?: string): void {
	retryPendingTabs.delete(tabId ?? useTabsStore.getState().activeTabId ?? "");
}

/**
 * Desktop-notification gate, mirroring the TUI's notify policy: the GUI master
 * pref (Settings → GUI, default on), then the agent's `<kind>.notify` setting
 * (read live via get_settings so edits from either the TUI or the GUI's
 * Interaction tab apply immediately), and finally window focus — never notify
 * while the user is watching, unless the GUI's "notify while focused" pref
 * (default off) asks for it.
 */
async function maybeNotify(
	kind: NotifyKind,
	title: string,
	body: string,
	command: TabCommand = (rpcCommand, timeoutMs) => window.omp.rpc.command(rpcCommand, timeoutMs),
): Promise<void> {
	try {
		const ui = useUiStore.getState();
		if (!ui.notifications) return;
		const focused = typeof document.hasFocus === "function" && document.hasFocus();
		if (focused && !ui.notificationsWhenFocused) return;
		const key = `${kind}.notify`;
		const res = await command({ type: "get_settings", paths: [key] });
		const values = res.success ? (res.data as { values?: Record<string, unknown> } | undefined)?.values : undefined;
		const setting = values?.[key];
		const effective = typeof setting === "string" ? setting : NOTIFY_DEFAULTS[kind];
		if (effective === "off") return;
		window.omp.system.notify(title, body);
	} catch {
		// Best-effort: a failed notification must never break event dispatch.
	}
}

/**
 * Notify on a settled turn, reading the outcome from the event's own messages
 * (the mutable stores can already have raced ahead — the TUI reads
 * `agent_end.messages` for the same reason). Completion and error are mutually
 * exclusive for one settled turn.
 */
function notifyOnAgentEnd(tabId: string, event: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
	// `isTerminal === false` marks a deferred mid-run settle, not the final one.
	if (event.isTerminal === false) return;
	if (retryPendingTabs.has(tabId)) return;
	const last = event.messages?.findLast(message => message.role === "assistant");
	if (last?.stopReason === "aborted") return;
	// A settle arriving after the tab closed has no runtime to query settings
	// with — skip rather than resurrect a ghost runtime and notify a dead tab.
	const runtime = sessionRuntime(tabId);
	if (!runtime) return;
	const sessionName =
		sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionName ||
		useSessionStore.getState().sessionName ||
		"Oh My Pi";
	if (last?.stopReason === "error") {
		const message =
			typeof last.errorMessage === "string" && last.errorMessage
				? translate("events.notificationErrorDetail", {
						error: describeProviderError(last.errorMessage).replace(/\s+/g, " ").slice(0, 120),
					})
				: translate("events.notificationError");
		if (!tabOnScreen(tabId)) {
			useNotificationsStore.getState().push({
				kind: "error",
				tone: "error",
				title: sessionName,
				body: message,
				tabId,
			});
		}
		void maybeNotify("error", sessionName, message, runtime.command);
		return;
	}
	if (!tabOnScreen(tabId)) {
		useNotificationsStore.getState().push({
			kind: "turn",
			tone: "done",
			title: sessionName,
			body: translate("events.notificationComplete"),
			tabId,
		});
	}
	void maybeNotify("completion", sessionName, translate("events.notificationComplete"), runtime.command);
}

/**
 * Toast a failed turn in-app regardless of the desktop-notification policy
 * (error notifications default off) — for tabs off screen. On screen, the
 * failed reply's error card carries the message and the Retry action.
 * Same guards as notifyOnAgentEnd: deferred mid-run settles and live
 * auto-retries stay quiet (the retry row and its final-failure toast cover
 * those), and aborted turns are user-initiated.
 */
function toastOnAgentError(tabId: string, event: Extract<AgentSessionEvent, { type: "agent_end" }>): void {
	if (event.isTerminal === false) return;
	if (retryPendingTabs.has(tabId)) return;
	// On screen, the failed reply's error card (with Retry) already says it.
	if (tabOnScreen(tabId)) return;
	const last = event.messages?.findLast(message => message.role === "assistant");
	if (last?.stopReason !== "error") return;
	const detail =
		typeof last.errorMessage === "string" && last.errorMessage
			? last.errorMessage.replace(/\s+/g, " ").slice(0, 200)
			: translate("common.unknownError");
	useToastStore.getState().push({ variant: "error", title: translate("events.turnFailed"), message: detail });
}

/**
 * The agent refused a prompt after acknowledging it: no credential for the
 * session's model, or a model whose provider was deleted. No assistant turn
 * exists to carry the error, so without this the message sat in the transcript
 * as if sent and nothing answered. Do what an immediate refusal does: take the
 * bubble back, return its text to the composer, and say why.
 */
function returnUnsentPrompt(tabId: string, frame: PromptResultFrame): void {
	withSessionRuntime(tabId, () => {
		const messages = useMessagesStore.getState();
		const unsent = messages.liveMessages.findLast(message => message.role === "user" && message.optimistic);
		if (!unsent) return;
		messages.removeLiveMessage(unsent);
		const blocks =
			typeof unsent.content === "string"
				? [{ type: "text" as const, text: unsent.content }]
				: (unsent.content ?? []);
		const text = blocks
			.flatMap(block => (block.type === "text" ? [block.text] : []))
			.join("\n")
			.trim();
		const images = blocks.filter((block): block is ImageContent => block.type === "image");
		const audios = blocks.filter((block): block is AudioContent => block.type === "audio");
		if (!text && images.length === 0 && audios.length === 0) return;
		// prepend: whatever the user typed since sending stays after the restored text.
		window.dispatchEvent(
			new CustomEvent("omp:fill-composer", {
				detail: {
					text,
					images,
					...(audios.length > 0 ? { audios } : {}),
					prepend: true,
					tabId,
				},
			}),
		);
	});
	useToastStore.getState().push({
		variant: "error",
		title: translate("input.sendFailed"),
		message: frame.error?.message ?? translate("common.unknownError"),
		durationMs: 12_000,
	});
}

/**
 * A background tab's run settled. Its full event stream is parked while it is
 * off screen, so the end-of-run toast and desktop notification above never
 * see it — the pool's light status carries the outcome instead. In-app: a
 * failure toasts with its error, a success says so briefly. Desktop: the same
 * notify policy as an on-screen run (pref, `<kind>.notify`, window focus).
 */
export function notifyBackgroundSettle(
	tabId: string,
	label: string,
	outcome: "complete" | "failed",
	detail?: string,
): void {
	const runtime = sessionRuntime(tabId);
	if (outcome === "failed") {
		const message = detail ? detail.replace(/\s+/g, " ").slice(0, 200) : translate("events.notificationError");
		const title = translate("tabs.bg.failed", { tab: label });
		useToastStore.getState().push({ variant: "error", title, message });
		useNotificationsStore.getState().push({
			kind: "error",
			tone: "error",
			title,
			body: message,
			tabId,
		});
		if (runtime) void maybeNotify("error", label, message, runtime.command);
		return;
	}
	const title = translate("tabs.bg.done", { tab: label });
	useToastStore.getState().push({ variant: "success", message: title, durationMs: 3000 });
	useNotificationsStore.getState().push({
		kind: "turn",
		tone: "done",
		title,
		body: translate("events.notificationComplete"),
		tabId,
	});
	if (runtime) void maybeNotify("completion", label, translate("events.notificationComplete"), runtime.command);
}

/**
 * Whether the user is looking at the tab's transcript right now: the window
 * has focus and the tab is the active one or a visible split pane. Inline
 * status covers those; toasts are for everything else.
 */
function tabOnScreen(tabId: string): boolean {
	const focused = typeof document.hasFocus === "function" && document.hasFocus();
	return focused && visibleTabIds(useTabsStore.getState()).includes(tabId);
}

/** Narrow an untyped goal payload to the fields the session store tracks. */
function goalFields(value: unknown): { objective?: string; status?: string } | null {
	if (!value || typeof value !== "object") return null;
	const objective = "objective" in value && typeof value.objective === "string" ? value.objective : undefined;
	const status = "status" in value && typeof value.status === "string" ? value.status : undefined;
	return { objective, status };
}

/**
 * Normalize a goal_updated frame into a session-store patch. A drop/complete
 * emits the TERMINAL goal object (status "dropped"/"complete") alongside
 * state.enabled=false — storing it verbatim leaves the composer chip stuck
 * ON (`!!goal`), so terminal/disabled frames clear the store instead.
 * Paused and budget-limited goals also report `enabled=false` while remaining
 * non-terminal and actionable (Resume / Drop), so they stay in the store.
 */
function goalPatchFromEvent(
	goal: unknown,
	state: unknown,
): { goal: { objective?: string } | null; goalState: { status?: string } | null } {
	const goalInfo = goalFields(goal);
	const stateGoal = state && typeof state === "object" && "goal" in state ? goalFields(state.goal) : null;
	const stateStatus =
		state && typeof state === "object" && "status" in state && typeof state.status === "string"
			? state.status
			: undefined;
	const enabled =
		state && typeof state === "object" && "enabled" in state && typeof state.enabled === "boolean"
			? state.enabled
			: undefined;
	const status = stateGoal?.status ?? stateStatus ?? goalInfo?.status;
	const terminal = isTerminalGoalStatus(status);
	if (terminal || !goalInfo || (enabled === false && !isLiveGoalStatus(status))) {
		return { goal: null, goalState: null };
	}
	return { goal: { objective: goalInfo.objective }, goalState: { status } };
}

function sumAssistantCost(messages: readonly AgentMessage[]): number {
	let total = 0;
	for (const msg of messages) {
		if (msg.role !== "assistant" || !msg.usage || typeof msg.usage !== "object") continue;
		const cost = (msg.usage as { cost?: { total?: unknown } }).cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
	}
	return total;
}

function sumStoreAssistantCost(committed: readonly AgentMessage[], live: readonly AgentMessage[]): number {
	const seenEntryIds = new Set<string>();
	let total = 0;
	for (const msg of committed) {
		if (msg.entryId) seenEntryIds.add(msg.entryId);
		if (msg.role !== "assistant" || !msg.usage || typeof msg.usage !== "object") continue;
		const cost = (msg.usage as { cost?: { total?: unknown } }).cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
	}
	for (const msg of live) {
		if (msg.entryId && seenEntryIds.has(msg.entryId)) continue;
		if (msg.role !== "assistant" || !msg.usage || typeof msg.usage !== "object") continue;
		const cost = (msg.usage as { cost?: { total?: unknown } }).cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
	}
	return total;
}

const pendingTurnCheckpoints = new Map<string, { sessionKey: string; capture: Promise<{ id: string } | null> }>();
const preTurnAssistantCost = new Map<string, number>();

/**
 * Subscribes to batched RPC events from the sidecar and dispatches
 * them to the appropriate stores. Call once in App.tsx.
 * Also handles sidecar-ready initialization (get_state, subagent subscription).
 *
 * `heartbeatMs` is the liveness-probe cadence; tests shorten it to observe the
 * idle refresh it also drives.
 */
export function useRpcEvents(heartbeatMs = 15_000): void {
	useEffect(() => {
		const focusedTabId = () => useTabsStore.getState().activeTabId ?? "";
		let disposed = false;
		let statusVersion = 0;
		let consecutiveHeartbeatFailures = 0;
		const recordTabActivity = (tabId: string) => {
			if (!tabId || tabId === useTabsStore.getState().activeTabId) {
				consecutiveHeartbeatFailures = 0;
			}
		};
		const composerStoreForTab = (tabId: string) =>
			(tabId ? sessionRuntimeStore<ComposerStore>(tabId, "composer") : null) ?? useComposerStore;
		const isTabBusyWithLongWork = (tabId: string | null): boolean => {
			if (hasInFlightLongRpc(tabId)) return true;
			const session =
				(tabId ? sessionRuntimeStore<SessionStore>(tabId, "session") : null)?.getState() ??
				useSessionStore.getState();
			if (session.manualMaintenance !== null || session.isCompacting) return true;
			const composer =
				(tabId ? sessionRuntimeStore<ComposerStore>(tabId, "composer") : null)?.getState() ??
				useComposerStore.getState();
			return composer.sending;
		};
		const unsubscribe =
			typeof window.omp.events.onTabBatch === "function"
				? window.omp.events.onTabBatch(reduceEvents)
				: window.omp.events.onBatch(events => {
						if (acceptsActiveTabEvents()) reduceEvents(events, focusedTabId());
					});
		const unsubscribeClosedTabs = useTabsStore.subscribe((state, previous) => {
			if (state.tabs === previous.tabs) return;
			const open = new Set(state.tabs.map(tab => tab.id));
			for (const tab of previous.tabs) {
				if (open.has(tab.id)) continue;
				pendingTurnCheckpoints.delete(tab.id);
				preTurnAssistantCost.delete(tab.id);
				pendingSlashCommands.delete(tab.id);
				useUiStore.getState().forgetSidecarBannerForTab(tab.id);
			}
		});
		const bootHealthTimers = new Set<ReturnType<typeof setTimeout>>();
		const waitBootRetry = (ms: number): Promise<boolean> => {
			if (disposed) return Promise.resolve(false);
			const { promise, resolve } = Promise.withResolvers<boolean>();
			const timer = setTimeout(() => {
				bootHealthTimers.delete(timer);
				resolve(!disposed);
			}, ms);
			bootHealthTimers.add(timer);
			return promise;
		};
		function reduceEvents(events: AgentSessionEvent[], tabId: string): void {
			// Incoming session events belong to the target sidecar. Drop them
			// during an in-place session switch, but never suppress the other pane.
			if (sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().switchPending) return;
			if (closedTabFrame(tabId)) return;
			if (events.length > 0) recordTabActivity(tabId);
			withSessionRuntime(tabId, () => {
				// Capture pre-turn spend BEFORE applyEvents mutates liveMessages/messages,
				// so an agent_start + assistant message_end arriving in the same batch
				// still computes an accurate turn delta.
				if (!preTurnAssistantCost.has(tabId) && events.some(event => event.type === "agent_start")) {
					const beforeState = useMessagesStore.getState();
					preTurnAssistantCost.set(tabId, sumStoreAssistantCost(beforeState.messages, beforeState.liveMessages));
				}
				useMessagesStore.getState().applyEvents(events);
				useToolsStore.getState().applyEvents(events);

				for (const event of events) {
					useSessionStore.getState().bumpEventVersion(1);
					switch (event.type) {
						case "collab_state":
							useSessionStore.setState({ collab: event.state });
							if (event.restored) void hydrateTabSession(tabId);
							else void refreshSessionState(tabId);
							break;
						case "agent_start": {
							// TUI parity (#handleAgentStart): a retried run re-enters here,
							// so the retry row hands over to the live turn. auto_retry_end
							// can trail by the whole first reply, or never come at all.
							useSessionStore.setState({
								isStreaming: true,
								lastStopReason: null,
								awaitingModelSince: Date.now(),
								advisorWait: null,
								retryInfo: null,
							});
							// A new run makes the last guess at the next message moot, and retires settled aside cards.
							retireComposerPrediction(tabId);
							useBtwStore.getState().clearSettledAsides();
							composerStoreForTab(tabId).getState().reconcileUncertainSubmission("agent_start");
							// A turn makes it a tab the user is working in: sidebar opens
							// stop switching it in place (gui#29). Main's running status can
							// miss a turn whose start and end arrive in one batch.
							useTabsStore.getState().setBrowsing(tabId, false);
							// Server-side mode changes (plan_approval accept exits plan
							// mode, then dispatches the execution turn) carry no event —
							// re-sync state-derived stores at turn start so the composer
							// chip / titlebar reflect the server.
							void refreshSessionState(tabId);
							// Best-effort workspace checkpoint before the agent edits files.
							// Preserve an existing pending checkpoint across auto-retries of the same
							// turn so mid-retry snapshots never overwrite the pre-edit state, and only
							// read `liveMessages` so Turn N is never bound to Turn N-1's entryId.
							if (!pendingTurnCheckpoints.has(tabId) && typeof window.omp?.checkpoints?.capture === "function") {
								const sessionKey = useSessionStore.getState().sessionId || tabId;
								const liveUser = useMessagesStore.getState().liveMessages.findLast(msg => msg.role === "user");
								const rawText =
									typeof liveUser?.content === "string"
										? liveUser.content
										: (liveUser?.content ?? []).flatMap(b => (b.type === "text" ? [b.text] : [])).join(" ");
								const label = rawText.replace(/\s+/g, " ").trim().slice(0, 72) || "Turn";
								if (sessionKey) {
									const capture = window.omp.checkpoints
										.capture(
											sessionKey,
											{
												entryId: liveUser?.entryId,
												label,
											},
											tabId || undefined,
										)
										.catch(() => null);
									pendingTurnCheckpoints.set(tabId, { sessionKey, capture });
								}
							}
							break;
						}
						case "turn_start": {
							// Model request dispatched; the chat renders a pending-model
							// indicator from this timestamp until message_start (or a
							// running tool card) takes over. Without it a stalled provider
							// (slow first event, transport retry) looks like dead air.
							useSessionStore.setState({ awaitingModelSince: Date.now() });
							break;
						}
						case "message_start": {
							if (event.message.role === "user") {
								const userText = extractUserMessageText(event.message);
								if (userText) {
									composerStoreForTab(tabId).getState().reconcileUncertainSubmission("user_text", [userText]);
								}
							} else if (event.message.role === "bashExecution") {
								const cmd =
									typeof event.message.command === "string" && event.message.command
										? [event.message.command]
										: undefined;
								composerStoreForTab(tabId).getState().reconcileUncertainSubmission("bash", cmd);
							} else if (event.message.role === "pythonExecution") {
								const code =
									typeof event.message.code === "string" && event.message.code
										? [event.message.code]
										: undefined;
								composerStoreForTab(tabId).getState().reconcileUncertainSubmission("eval", code);
							}
							break;
						}
						case "message_end": {
							// The finalized assistant message replaces the pending
							// indicator — tools run next and their cards carry the
							// activity signal. message_start is NOT the clear point: it
							// fires with an empty shell before the first token streams,
							// and clearing there would reopen the dead-air window.
							if (event.message.role === "assistant") {
								useSessionStore.setState({ awaitingModelSince: null });
							} else if (event.message.role === "user") {
								const userText = extractUserMessageText(event.message);
								if (userText) {
									composerStoreForTab(tabId).getState().reconcileUncertainSubmission("user_text", [userText]);
								}
							} else if (event.message.role === "bashExecution") {
								const cmd =
									typeof event.message.command === "string" && event.message.command
										? [event.message.command]
										: undefined;
								composerStoreForTab(tabId).getState().reconcileUncertainSubmission("bash", cmd);
							} else if (event.message.role === "pythonExecution") {
								const code =
									typeof event.message.code === "string" && event.message.code
										? [event.message.code]
										: undefined;
								composerStoreForTab(tabId).getState().reconcileUncertainSubmission("eval", code);
							}
							break;
						}
						case "turn_end": {
							// Tool execution follows; running tool cards carry the
							// activity signal until the next turn_start.
							useSessionStore.setState({ awaitingModelSince: null });
							break;
						}
						case "tool_execution_end": {
							if (!isTodoTool(event.toolName) || event.isError) break;
							const phases = todoPhasesFromToolResult(event.result);
							if (phases) useTodoStore.getState().setPhases(phases);
							break;
						}
						case "agent_end": {
							const lastAssistantStopReason =
								event.messages?.findLast(message => message.role === "assistant")?.stopReason ?? null;
							useSessionStore.setState({
								isStreaming: false,
								lastStopReason: lastAssistantStopReason,
								awaitingModelSince: null,
								advisorWait: null,
							});
							notifyOnAgentEnd(tabId, event);
							toastOnAgentError(tabId, event);
							// Bind the committed user entryId from THIS turn's `event.messages` onto the
							// turn's pre-edit checkpoint (never falling back to prior committed messages).
							{
								const pendingCp = pendingTurnCheckpoints.get(tabId);
								if (pendingCp) {
									pendingTurnCheckpoints.delete(tabId);
									const committedUserId = event.messages?.find(
										msg => msg.role === "user" && msg.entryId,
									)?.entryId;
									if (committedUserId && typeof window.omp?.checkpoints?.bindEntry === "function") {
										void pendingCp.capture.then(cp => {
											if (!cp) return;
											void window.omp.checkpoints
												.bindEntry(pendingCp.sessionKey, cp.id, committedUserId, tabId || undefined)
												.catch(() => {});
										});
									}
								}
							}
							// Evaluate session & daily spend alerts after the turn settles.
							{
								const sessionKey = useSessionStore.getState().sessionId || tabId;
								const msgState = useMessagesStore.getState();
								const sessionCost = sumStoreAssistantCost(msgState.messages, msgState.liveMessages);
								const baselineCost = preTurnAssistantCost.get(tabId) ?? 0;
								preTurnAssistantCost.delete(tabId);
								const eventTurnCost = sumAssistantCost(event.messages ?? []);
								const turnCost = Math.max(eventTurnCost, Math.max(0, sessionCost - baselineCost));
								if (sessionKey && (sessionCost > 0 || turnCost > 0)) {
									evaluateSessionCostAlert({
										sessionKey,
										sessionCostUsd: Math.max(sessionCost, turnCost),
										turnCostUsd: turnCost,
										tabId,
									});
								}
							}
							// The commit missed rows this run delivered (a retried run reports
							// only itself): fetch the transcript so they regain entry ids.
							if (useMessagesStore.getState().needsTranscriptSync) {
								void (tabId && sessionRuntime(tabId) ? hydrateTabSession(tabId) : hydrateSession());
							}
							// Re-fetch state so agent-side todo updates mid-turn reach the panel.
							void refreshSessionState(tabId);
							// A run that ended with a reply: offer the user's likely next message
							// in the empty composer (omp 19 composer predictions, TUI parity).
							if (runFinishedWithReply(event.messages) && !useSessionStore.getState().retryInfo) {
								requestComposerPrediction(tabId);
							}
							break;
						}
						case "composer_prediction": {
							receiveComposerPrediction(tabId, event.choices);
							break;
						}
						case "manual_compaction_start": {
							const kind = event.mode === "handoff" ? "handoff" : "compact";
							composerStoreForTab(tabId).getState().reconcileUncertainSubmission("compact");
							useSessionStore.setState(state => ({
								isCompacting: kind === "compact" || state.isCompacting,
								isBackgroundCompacting: kind === "handoff",
								manualMaintenance:
									state.manualMaintenance?.kind === kind
										? state.manualMaintenance
										: { kind, startedAt: Date.now() },
							}));
							break;
						}
						case "manual_compaction_end": {
							const { isStreaming } = useSessionStore.getState();
							composerStoreForTab(tabId).getState().reconcileUncertainSubmission("compact");
							useSessionStore.setState(state => ({
								isCompacting: state.compactionInfo !== null,
								isBackgroundCompacting: false,
								manualMaintenance: null,
							}));
							if (!event.aborted && event.result) {
								if (isStreaming) void refreshSessionState(tabId);
								else void (tabId && sessionRuntime(tabId) ? hydrateTabSession(tabId) : hydrateSession());
							}
							break;
						}
						case "cache_warming_start": {
							const { phase, method, provider, model } = event;
							useSessionStore.setState({ cacheWarming: { phase, method, provider, model } });
							break;
						}
						case "cache_warming_end": {
							const { phase, method, provider, model, outcome, usage } = event;
							useSessionStore.setState({
								cacheWarming: { phase, method, provider, model, outcome, cost: usage?.cost?.total },
							});
							if (usage) void refreshSessionState(tabId);
							break;
						}
						case "auto_compaction_start": {
							// TUI parity: swap the status row to the maintenance loader
							// ("Context overflow detected, Auto context-full maintenance…")
							// for the whole compaction window, not just a flag.
							useSessionStore.setState({
								isCompacting: true,
								compactionInfo: { reason: event.reason, action: event.action },
								pendingColdCompaction: null,
							});
							break;
						}
						case "auto_compaction_end": {
							useSessionStore.setState({ isCompacting: false, compactionInfo: null });
							if (!event.aborted) {
								void (tabId && sessionRuntime(tabId) ? hydrateTabSession(tabId) : hydrateSession());
							} else {
								void refreshSessionState(tabId);
								useToastStore
									.getState()
									.push({ variant: "warning", message: translate("events.compactionAborted") });
							}
							break;
						}
						case "auto_retry_start": {
							retryPendingTabs.add(tabId);
							// TUI parity: inline retry loader for the delay+attempt window.
							// Not a model wait, so the pending-model marker stays clear until
							// auto_retry_end re-arms it.
							useSessionStore.setState({
								retryInfo: {
									attempt: event.attempt,
									maxAttempts: event.maxAttempts,
									delayMs: event.delayMs,
									errorMessage: event.errorMessage,
									startedAt: Date.now(),
								},
								awaitingModelSince: null,
							});
							// The retry row says this in place; a toast only helps a tab off screen.
							if (!tabOnScreen(tabId))
								useToastStore.getState().push({
									variant: "warning",
									message: translate(
										event.delayMs >= 60_000 ? "events.retryScheduledAt" : "events.retryScheduled",
										{
											attempt: event.attempt,
											max: event.maxAttempts,
											seconds: Math.round(event.delayMs / 1000),
											time: formatClock(Date.now() + event.delayMs),
											error: describeProviderError(event.errorMessage),
										},
									),
								});
							break;
						}
						case "auto_retry_end": {
							retryPendingTabs.delete(tabId);
							// Mirror the TUI's #ensureWorkingLoaderWhileStreaming: a succeeded
							// retry re-dispatches the turn, so the wait for first content is
							// visible again even if no fresh turn_start arrives.
							useSessionStore.setState({
								retryInfo: null,
								...(event.success && useSessionStore.getState().isStreaming
									? { awaitingModelSince: Date.now() }
									: {}),
							});
							// On screen, the resumed stream or the failed reply speaks for itself.
							if (tabOnScreen(tabId)) break;
							if (event.success) {
								useToastStore
									.getState()
									.push({ variant: "success", message: translate("events.retrySucceeded") });
							} else {
								useToastStore.getState().push({
									variant: "error",
									message: translate("events.retryFailed", {
										error: describeProviderError(event.finalError ?? translate("common.unknownError")),
									}),
								});
							}
							break;
						}
						case "retry_fallback_applied": {
							useToastStore.getState().push({
								variant: "info",
								message: [translate("events.fallbackApplied", { from: event.from, to: event.to }), event.reason]
									.filter(Boolean)
									.join(" — "),
							});
							void refreshModelState(tabId);
							break;
						}
						case "retry_fallback_succeeded": {
							useToastStore.getState().push({
								variant: "success",
								message: translate("events.fallbackSucceeded", { model: event.model }),
							});
							break;
						}
						case "todo_reminder": {
							useTodoStore.getState().showReminder(event.todos);
							break;
						}
						case "todo_auto_clear": {
							// Automatic cleanup is not a second user-visible todo change:
							// keep the completed snapshot and only clear the live state.
							useTodoStore.getState().autoClearCompleted();
							break;
						}
						case "todo_updated": {
							useTodoStore.getState().setPhases(event.phases);
							break;
						}
						case "thinking_level_changed": {
							const configured =
								typeof event.configured === "string" &&
								(event.configured === "auto" || isThinkingLevel(event.configured))
									? event.configured
									: event.thinkingLevel;
							// Explicit changes omit `configured` because it equals the effective
							// level. Treat that omission as data, not as "keep the old selector";
							// otherwise cycle/hotkey changes leave a stale checked menu item.
							useModelStore.setState({
								thinkingLevel: event.thinkingLevel,
								thinkingConfigured: configured,
							});
							break;
						}
						case "model_changed": {
							void refreshModelState(tabId);
							break;
						}
						case "config_warnings_changed": {
							void refreshConfigWarnings(tabId);
							break;
						}
						case "advisor_cost_changed":
						case "advisor_yielded": {
							void refreshAdvisorStatus(tabId);
							break;
						}
						case "advisor_catchup_start": {
							useSessionStore.setState({ advisorWait: { advisors: event.advisors, startedAt: Date.now() } });
							break;
						}
						case "advisor_catchup_end": {
							useSessionStore.setState({ advisorWait: null });
							break;
						}
						case "notice": {
							// Suppress routine informational churn from chatty sources — vision/xdev
							// mount/unmount notices fire on every model switch and need no action,
							// flooding the toast stack. Warnings/errors and other sources still toast.
							// The hosted advisor editor reports saves as notices; the roster may have changed.
							if (event.source === "advisor") void refreshAdvisorStatus(tabId);
							if (event.level === "info" && event.source && QUIET_NOTICE_SOURCES.has(event.source)) break;
							useToastStore.getState().push({
								variant: event.level === "error" ? "error" : event.level === "warning" ? "warning" : "info",
								message: event.message,
								title: event.source,
							});
							break;
						}
						case "ttsr_triggered": {
							useToastStore.getState().push({
								variant: "info",
								message: translate("events.ttsrInjected"),
								durationMs: 3000,
							});
							break;
						}
						case "goal_updated": {
							// Goal state is passive display — store in session store for the
							// sidebar card / composer chip. Normalized: drop/complete frames
							// carry the terminal goal object, which must CLEAR the store.
							useSessionStore.setState(goalPatchFromEvent(event.goal, event.state));
							break;
						}
						case "loop_mode_update":
						case "loop_updated": {
							// Loop state is passive display too — the composer chip and
							// footer badge read it from the session store. Reuse the Modes
							// window's normalizer: frames may arrive as upstream `loop_updated`
							// or legacy `loop_mode_update`.
							const prevPrompt = useSessionStore.getState().loopMode?.prompt;
							const next = normalizeLoopUpdate(event, prevPrompt);
							if (next) useSessionStore.setState({ loopMode: next });
							break;
						}
						case "queue_update": {
							// Authoritative queue snapshot — fires on every queue mutation
							// (enqueue, drain/consume, remove, move, clear, dequeue restore), so the strip,
							// panel, and pending bubbles never poll mid-run.
							useQueueStore.getState().setFromFrame({ steering: event.steering, followUp: event.followUp });
							const queuedTexts = [...event.steering, ...event.followUp].map(item => item.text);
							if (queuedTexts.length > 0) {
								(sessionRuntimeStore<ComposerStore>(tabId, "composer") ?? useComposerStore)
									.getState()
									.reconcileUncertainSubmission("user_text", queuedTexts);
							}
							break;
						}
						case "scheduled_prompts_update": {
							useSessionStore.setState({ scheduledPrompts: [...event.prompts] });
							break;
						}
						case "irc_message": {
							// IRC messages are rendered in the subagent/notification feed
							useToastStore.getState().push({
								variant: "info",
								message:
									typeof event.message === "object" && event.message !== null && "content" in event.message
										? String((event.message as { content: unknown }).content)
										: "IRC message received",
								durationMs: 4000,
							});
							break;
						}
						case "rpc_frame_error": {
							const frameType = event.originalType ?? event.droppedType;
							const reason = frameType ? `${event.error} (${frameType})` : event.error;
							useToastStore.getState().push({
								variant: "warning",
								title: translate("events.frameDropped"),
								message: reason,
								durationMs: 6000,
							});
							if (tabId) {
								void hydrateTabSession(tabId).catch(() => {});
							}
							break;
						}
						default:
							break;
					}
				}
			});
		}

		// Heartbeat: a wedged command queue (e.g. a stalled discovery await on
		// the serial server queue) leaves status "ready" but blocks every
		// command, including a lightweight get_state. A periodic probe detects
		// that post-boot brick and surfaces the SidecarBanner (with Restart),
		// which the one-shot boot health check cannot catch.
		// Require consecutive failures before raising the banner so a single
		// transient CPU/disk/network stall never triggers a false alarm.
		const HEARTBEAT_FAILURE_THRESHOLD = 2;
		let heartbeat: ReturnType<typeof setInterval> | null = null;
		let probing = false;
		const startHeartbeat = () => {
			if (heartbeat) return;
			consecutiveHeartbeatFailures = 0;
			heartbeat = setInterval(() => {
				if (probing || (typeof document !== "undefined" && document.hidden)) return;
				if (!acceptsActiveTabEvents()) return;
				if (useSessionStore.getState().status !== "ready") return;
				probing = true;
				const probeTabId = useTabsStore.getState().activeTabId;
				const probeEventVersion = probeTabId
					? sessionRuntimeStore<SessionStore>(probeTabId, "session")?.getState().getEventVersion()
					: undefined;
				void window.omp.rpc
					.getState()
					.then(res => {
						probing = false;
						if (!acceptsActiveTabEvents() || useTabsStore.getState().activeTabId !== probeTabId) return;
						if (!res.success) {
							if (isTabBusyWithLongWork(probeTabId)) return;
							consecutiveHeartbeatFailures += 1;
							if (consecutiveHeartbeatFailures >= HEARTBEAT_FAILURE_THRESHOLD) {
								useUiStore.getState().setSidecarError(translate("events.sidecarNoResponse"), null, probeTabId);
							}
							return;
						}
						consecutiveHeartbeatFailures = 0;
						useUiStore.getState().clearSidecarError(probeTabId);
						// The probe already paid for the tokenised context reading, so let it
						// keep the usage ring honest: a session that idles between turns never
						// lands a get_state snapshot any other way.
						if (res.data != null && probeTabId) {
							applyUsageSnapshot(res.data as RpcSessionState, probeTabId);
							// A parked tab's missed agent_start/agent_end is otherwise
							// only repaired by a later event — never, once it idles.
							repairStaleRunState(probeTabId, res.data as RpcSessionState, probeEventVersion);
						}
					})
					.catch(() => {
						probing = false;
						if (!acceptsActiveTabEvents() || useTabsStore.getState().activeTabId !== probeTabId) return;
						if (isTabBusyWithLongWork(probeTabId)) return;
						consecutiveHeartbeatFailures += 1;
						if (consecutiveHeartbeatFailures >= HEARTBEAT_FAILURE_THRESHOLD) {
							useUiStore.getState().setSidecarError(translate("events.sidecarNoResponse"), null, probeTabId);
						}
					});
			}, heartbeatMs);
		};
		const stopHeartbeat = () => {
			consecutiveHeartbeatFailures = 0;
			if (heartbeat) {
				clearInterval(heartbeat);
				heartbeat = null;
			}
		};

		const crashedRestartReasons = new Map<string, string>();
		const handleStatus = (payload: IpcSidecarStatusPayload, statusTabId: string) => {
			if (disposed || closedTabFrame(statusTabId)) return;
			statusVersion++;
			const isFocused = () => useTabsStore.getState().activeTabId === statusTabId;
			if (payload.status === "starting") {
				if (isFocused()) stopHeartbeat();
				retryPendingTabs.delete(statusTabId);
				pendingTurnCheckpoints.delete(statusTabId);
				preTurnAssistantCost.delete(statusTabId);
				const startingTab = statusTabId
					? useTabsStore.getState().tabs.find(entry => entry.id === statusTabId)
					: undefined;
				const preserveHydrated = !tabAwaitsTranscript(startingTab);
				const startingCwd = payload.cwd || startingTab?.cwd || "";
				withSessionRuntime(statusTabId, () => {
					useBtwStore.getState().reset();
					useMessagesStore.getState().reset();
					if (preserveHydrated) {
						useMessagesStore.getState().markTranscriptHydrated();
					}
					useModelStore.getState().reset();
					if (startingCwd) {
						useModelStore.getState().bindWorkspaceCwd(startingCwd);
					}
					useSessionStore.getState().reset();
					useSettingsStore.getState().reset();
					useSubagentsStore.getState().reset();
					useTodoStore.getState().reset();
					useToolsStore.getState().reset();
					useExtensionUiStore.getState().clearAll();
					usePlanApprovalStore.getState().clearProposal();
				});
				useUiStore.getState().clearSidecarError(statusTabId);
			}
			if (payload.status === "error") {
				crashedRestartReasons.delete(statusTabId);
				pendingTurnCheckpoints.delete(statusTabId);
				preTurnAssistantCost.delete(statusTabId);
				withSessionRuntime(statusTabId, () => useBtwStore.getState().reset());
			}
			withSessionRuntime(statusTabId, () => useSessionStore.getState().setStatus(payload.status, payload.cwd));

			if (payload.status === "ready") {
				const crashReason = crashedRestartReasons.get(statusTabId);
				if (crashReason) {
					crashedRestartReasons.delete(statusTabId);
					useToastStore.getState().push({
						variant: "warning",
						title: translate("sidecar.recoveredTitle"),
						message: translate("sidecar.recoveredMessage", { reason: crashReason }),
						durationMs: 10_000,
					});
				}
				if (isFocused()) startHeartbeat();
				// Frames are active-tab-only; a background tab or a restart can miss
				// the terminal one. Re-read the shared history whenever the sidecar
				// becomes ready so no topic is stuck showing "Running".
				withSessionRuntime(statusTabId, () => {
					void useBtwStore.getState().refresh();
				});
				if (payload.modelFallback) {
					useToastStore.getState().push({
						variant: "warning",
						message: translate("modelRestore.bootFallback", { model: payload.modelFallback }),
					});
				}
				// Boot health check with bounded retries on transient timeout/transport errors
				// so cold disks or slow extension/hook startup don't strand transcript hydration.
				void (async () => {
					const runtime = sessionRuntime(statusTabId);
					const command = runtime?.command ?? activeTabCommand;
					const retryDelaysMs = [1_500, 3_000];
					const finishHydrationIfUnbound = () => {
						const currentTab = statusTabId
							? useTabsStore.getState().tabs.find(entry => entry.id === statusTabId)
							: undefined;
						if (!currentTab?.pendingSessionPath) {
							(sessionRuntimeStore<MessagesStore>(statusTabId, "messages") ?? useMessagesStore)
								.getState()
								.markTranscriptHydrated();
						}
					};
					for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
						try {
							const res = await command({ type: "get_state" });
							if (
								disposed ||
								closedTabFrame(statusTabId) ||
								(runtime && sessionRuntime(statusTabId) !== runtime)
							)
								return;
							if (!res.success) {
								const isTransient =
									res.code === "rpc_delivery_unknown" || /timeout|timed out/i.test(res.error ?? "");
								if (isTransient && attempt < retryDelaysMs.length) {
									if (!(await waitBootRetry(retryDelaysMs[attempt]!))) return;
									if (closedTabFrame(statusTabId) || (runtime && sessionRuntime(statusTabId) !== runtime))
										return;
									continue;
								}
								if (res.code !== "rpc_delivery_unknown") {
									useUiStore
										.getState()
										.setSidecarError(translate("events.sidecarNoResponse"), null, statusTabId);
								}
								finishHydrationIfUnbound();
								return;
							}
							useUiStore.getState().clearSidecarError(statusTabId);
							const readyTab = statusTabId
								? useTabsStore.getState().tabs.find(entry => entry.id === statusTabId)
								: undefined;
							const wireState = res.data as RpcSessionState | undefined;
							const awaitingPendingBind =
								Boolean(readyTab?.pendingSessionPath) &&
								wireState?.sessionFile !== readyTab?.pendingSessionPath;
							if (!awaitingPendingBind) {
								if (runtime) {
									void hydrateTabSession(statusTabId, undefined, res, { coalesce: true });
								} else {
									void hydrateLegacySession(undefined, res);
								}
							}
							void command({ type: "set_subagent_subscription", level: SUBAGENT_SUBSCRIPTION_LEVEL });
							return;
						} catch {
							if (
								disposed ||
								closedTabFrame(statusTabId) ||
								(runtime && sessionRuntime(statusTabId) !== runtime)
							)
								return;
							if (attempt < retryDelaysMs.length) {
								if (!(await waitBootRetry(retryDelaysMs[attempt]!))) return;
								if (closedTabFrame(statusTabId) || (runtime && sessionRuntime(statusTabId) !== runtime)) return;
								continue;
							}
							useUiStore.getState().setSidecarError(translate("events.sidecarHealthFailed"), null, statusTabId);
							finishHydrationIfUnbound();
							return;
						}
					}
				})();
			} else if (payload.status === "error" || payload.status === "exited" || payload.status === "restarting") {
				withSessionRuntime(statusTabId, () => {
					useToolsStore.getState().applyEvents([{ type: "agent_end", messages: [] }]);
				});
				if (payload.status === "restarting") {
					crashedRestartReasons.set(statusTabId, payload.message?.trim() || translate("sidecar.exited"));
				}
				if (isFocused()) {
					// The command queue died with the process, so a probe would fail and
					// overwrite the crash reason with a generic "not responding".
					stopHeartbeat();
				}
				useUiStore
					.getState()
					.setSidecarError(
						payload.message ?? translate("events.sidecarProcessFailed"),
						payload.restart ?? null,
						statusTabId,
					);
			}
		};

		// Keep SidecarBanner state & liveness heartbeat synchronized when switching tabs.
		let lastFocusedTabId = useTabsStore.getState().activeTabId;
		const unsubActiveTabSync = useTabsStore.subscribe(state => {
			const nextTabId = state.activeTabId;
			if (nextTabId === lastFocusedTabId) return;
			lastFocusedTabId = nextTabId;
			consecutiveHeartbeatFailures = 0;
			useUiStore.getState().syncSidecarBannerForTab(nextTabId);
			const nextStatus = nextTabId
				? (sessionRuntimeStore<SessionStore>(nextTabId, "session")?.getState().status ??
					state.tabs.find(t => t.id === nextTabId)?.status)
				: null;
			if (nextStatus === "ready" || nextStatus === "running") startHeartbeat();
			else stopHeartbeat();
		});

		const unsubStatus =
			typeof window.omp.events.onTabSidecarStatus === "function"
				? window.omp.events.onTabSidecarStatus(handleStatus)
				: window.omp.events.onSidecarStatus(payload => handleStatus(payload, focusedTabId()));
		const snapshotTabId = focusedTabId();
		const snapshotRuntime = sessionRuntime(snapshotTabId);
		const snapshotVersion = statusVersion;
		void window.omp.sidecar
			.getStatus()
			.then(status => {
				// A boot snapshot cannot roll back a newer push, or reset a task
				// selected/replaced while the active-tab request was in flight.
				if (
					disposed ||
					statusVersion !== snapshotVersion ||
					focusedTabId() !== snapshotTabId ||
					sessionRuntime(snapshotTabId) !== snapshotRuntime
				)
					return;
				handleStatus(status, snapshotTabId);
			})
			.catch(() => {
				// Status pushes and GET_TABS remain authoritative when this read fails.
			});

		const handleSubagent = (frame: SubagentFrame, tabId: string) => {
			if (closedTabFrame(tabId)) return;
			recordTabActivity(tabId);
			withSessionRuntime(tabId, () => useSubagentsStore.getState().applyFrame(frame));
		};
		const unsubSubagent =
			typeof window.omp.events.onTabSubagentFrame === "function"
				? window.omp.events.onTabSubagentFrame(handleSubagent)
				: window.omp.events.onSubagentFrame(frame => handleSubagent(frame, focusedTabId()));

		const handleModelCatalog = (frame: ModelCatalogUpdateFrame, tabId: string) => {
			if (closedTabFrame(tabId)) return;
			withSessionRuntime(tabId, () => useModelStore.getState().applyCatalogUpdate(frame));
		};
		const unsubModelCatalog =
			typeof window.omp.events.onTabModelCatalogUpdate === "function"
				? window.omp.events.onTabModelCatalogUpdate(handleModelCatalog)
				: window.omp.events.onModelCatalogUpdate(frame => handleModelCatalog(frame, focusedTabId()));

		// External `omp login` / `omp logout` (agent.db) or `models.yml` edits emit
		// `models:config-changed` from main. Drop stale workspace SWR caches and
		// force-refresh ready tabs so newly authenticated providers appear immediately.
		const unsubModelsConfigChanged =
			typeof window.omp.models?.onChanged === "function"
				? window.omp.models.onChanged(() => {
						clearWorkspaceModelCatalogCache();
						const runtimes = allSessionRuntimes();
						if (runtimes.length === 0) {
							if (useSessionStore.getState().status === "ready") {
								void useModelStore
									.getState()
									.refreshProviders(true)
									.catch(() => {});
							}
							return;
						}
						for (const runtime of runtimes) {
							if (isTabClosed(runtime.tabId)) continue;
							const tabSession = sessionRuntimeStore<SessionStore>(runtime.tabId, "session");
							if (tabSession?.getState().status !== "ready") continue;
							const tabModel = sessionRuntimeStore<ModelStore>(runtime.tabId, "model");
							void tabModel
								?.getState()
								.refreshProviders(true)
								.catch(() => {});
						}
					})
				: () => {};

		// Cache pushed slash commands in the per-tab SessionStore immediately so
		// InputArea reuses them without issuing duplicate get_available_commands RPCs.
		const handleCommandsUpdate = (commands: AvailableCommand[], tabId: string) => {
			if (closedTabFrame(tabId)) return;
			withSessionRuntime(tabId, () => useSessionStore.getState().setAvailableCommands(commands));
		};
		const unsubCommands =
			typeof window.omp.events.onTabCommandsUpdate === "function"
				? window.omp.events.onTabCommandsUpdate(handleCommandsUpdate)
				: typeof window.omp.events.onCommandsUpdate === "function"
					? window.omp.events.onCommandsUpdate(commands => handleCommandsUpdate(commands, focusedTabId()))
					: () => {};

		// Agent config edits (set_setting from any client, slash-command config
		// changes) push config_update — re-read the thinking-display settings so
		// ThinkingBlock re-renders with the live hide/prose-only policy. The frame
		// also carries the sidecar's live model, which is applied directly: unlike
		// a get_state round trip it cannot lose a race with the event batch.
		const handleConfig = (frame: ConfigUpdateFrame, tabId: string) => {
			if (closedTabFrame(tabId)) return;
			withSessionRuntime(tabId, () => {
				applyModelInfo(frame.model, tabId);
				void useSettingsStore.getState().syncDisplaySettings();
				void useSettingsStore.getState().syncApproval();
				void refreshConfigSnapshot(tabId);
			});
		};
		const unsubConfig =
			typeof window.omp.events.onTabConfigUpdate === "function"
				? window.omp.events.onTabConfigUpdate(handleConfig)
				: window.omp.events.onConfigUpdate(frame => handleConfig(frame, focusedTabId()));
		// Extension slash commands can settle locally after the prompt response
		// has already resolved; prompt_result carries the deferred rehydrate signal.
		const handlePromptResult = (frame: PromptResultFrame, tabId: string) => {
			if (closedTabFrame(tabId)) return;
			recordTabActivity(tabId);
			if (!frame.agentInvoked && frame.status === "error") returnUnsentPrompt(tabId, frame);
			if (!frame.agentInvoked && frame.status !== "error") {
				markPendingSlashCommandSettled(tabId);
				composerStoreForTab(tabId).getState().reconcileUncertainSubmission("slash");
			}
			if (!frame.agentInvoked) void (sessionRuntime(tabId) ? hydrateTabSession(tabId) : hydrateLegacySession());
		};
		const unsubPromptResult =
			typeof window.omp.events.onTabPromptResult === "function"
				? window.omp.events.onTabPromptResult(handlePromptResult)
				: window.omp.events.onPromptResult(frame => handlePromptResult(frame, focusedTabId()));
		// Text-mode slash commands write outside the transcript. Surface their
		// output as local custom messages instead of silently dropping the frame.
		const handleCommandOutput = (frame: CommandOutputFrame, tabId: string) => {
			if (!frame.text || closedTabFrame(tabId)) return;
			recordTabActivity(tabId);
			const command = recentPendingSlashCommand(tabId);
			const reconciled = composerStoreForTab(tabId).getState().reconcileUncertainSubmission("slash");
			withSessionRuntime(tabId, () => {
				const store = useMessagesStore.getState();
				store.appendMessage({
					role: "custom",
					customType: "command",
					content: [{ type: "text", text: frame.text }],
					...(command ? { details: { command } } : {}),
					timestamp: Date.now(),
					localOnly: true,
					localAfterEntryId: store.messages.findLast(message => message.entryId)?.entryId ?? null,
				});
			});
			if (reconciled || RELOCATION_OUTPUT_RE.test(frame.text)) {
				void (sessionRuntime(tabId) ? hydrateTabSession(tabId) : hydrateLegacySession());
			}
		};
		const unsubCommandOutput =
			typeof window.omp.events.onTabCommandOutput === "function"
				? window.omp.events.onTabCommandOutput(handleCommandOutput)
				: window.omp.events.onCommandOutput(frame => {
						if (acceptsActiveTabEvents()) handleCommandOutput(frame, focusedTabId());
					});

		const handleSessionInfo = (frame: SessionInfoUpdateFrame, tabId: string) => {
			if (closedTabFrame(tabId)) return;
			const nextCwd = typeof frame.cwd === "string" && frame.cwd.length > 0 ? frame.cwd : undefined;
			let cwdChanged = false;
			withSessionRuntime(tabId, () => {
				const prevCwd = useSessionStore.getState().cwd;
				cwdChanged = Boolean(nextCwd && prevCwd && nextCwd !== prevCwd);
				useSessionStore.setState(state => ({
					sessionName: frame.title === undefined ? state.sessionName : frame.title,
					sessionId: frame.sessionId ?? state.sessionId,
					...(nextCwd !== undefined ? { cwd: nextCwd } : {}),
					...(frame.sessionFile !== undefined ? { sessionFile: frame.sessionFile } : {}),
				}));
			});
			if (nextCwd) {
				const reconciledCwd = composerStoreForTab(tabId)
					.getState()
					.reconcileUncertainSubmission("cwd_changed", nextCwd);
				if (cwdChanged || reconciledCwd) {
					void (sessionRuntime(tabId) ? hydrateTabSession(tabId) : hydrateLegacySession());
				}
			}
		};
		const unsubSessionInfo =
			typeof window.omp.events.onTabSessionInfoUpdate === "function"
				? window.omp.events.onTabSessionInfoUpdate(handleSessionInfo)
				: window.omp.events.onSessionInfoUpdate(frame => handleSessionInfo(frame, focusedTabId()));

		const handleExtensionError = (frame: ExtensionErrorFrame) => {
			useToastStore.getState().push({
				variant: "error",
				title: translate("events.extensionError"),
				message: `${frame.extensionPath} (${frame.event}): ${frame.error}`,
			});
		};
		const unsubExtensionError =
			typeof window.omp.events.onTabExtensionError === "function"
				? window.omp.events.onTabExtensionError(handleExtensionError)
				: window.omp.events.onExtensionError(handleExtensionError);

		// Ask/extension-UI requests that block for input (ask tool, approvals,
		// confirms, …) — notify unless the window is focused and the pref says
		// a focused window stays quiet.
		const unsubExtensionUi = window.omp.events.onExtensionUi((request, sourceTabId) => {
			if (!BLOCKING_UI_METHODS[request.method]) return;
			const tabId = sourceTabId ?? focusedTabId();
			if (closedTabFrame(tabId)) return;
			const tab = useTabsStore.getState().tabs.find(item => item.id === tabId);
			const sessionName = tab?.title || "Oh My Pi";
			const body =
				"title" in request && typeof request.title === "string" && request.title
					? request.title
					: "Waiting for input";
			if (!tabOnScreen(tabId)) {
				useNotificationsStore.getState().push({
					kind: "approval",
					tone: "warning",
					title: sessionName,
					body,
					tabId,
				});
			}
			void maybeNotify("ask", sessionName, body, sessionRuntime(tabId)?.command ?? activeTabCommand);
		});

		// Side-question & aside frames route per-tab when `onTabBtwFrame` is available
		// so split panes and background tabs never drop streaming aside cards or restores.
		// Target the tab's own runtime store directly (never falling back to the focused
		// tab's runtime if a background tab hasn't mounted its runtime yet).
		const handleBtw = (frame: RpcBtwFrame, tabId: string) => {
			if (closedTabFrame(tabId)) return;
			recordTabActivity(tabId);
			if (frame.type === "btw_aside") {
				composerStoreForTab(tabId)
					.getState()
					.reconcileUncertainSubmission("aside", frame.aside.question ? [frame.aside.question] : undefined);
			} else if (frame.type === "btw_aside_restore") {
				const texts = frame.messages.map(item => item.text).filter(Boolean);
				composerStoreForTab(tabId)
					.getState()
					.reconcileUncertainSubmission("aside", texts.length > 0 ? texts : undefined);
			} else if (frame.type === "btw_record") {
				composerStoreForTab(tabId)
					.getState()
					.reconcileUncertainSubmission("aside", frame.record.question ? [frame.record.question] : undefined);
			}
			if (tabId) {
				sessionRuntimeStore<BtwStore>(tabId, "btw")?.getState().applyFrame(frame);
				return;
			}
			useBtwStore.getState().applyFrame(frame);
		};
		const unsubBtw =
			typeof window.omp.events.onTabBtwFrame === "function"
				? window.omp.events.onTabBtwFrame(handleBtw)
				: typeof window.omp.events.onBtwFrame === "function"
					? window.omp.events.onBtwFrame(frame => handleBtw(frame, focusedTabId()))
					: () => {};

		return () => {
			disposed = true;
			for (const timer of bootHealthTimers) clearTimeout(timer);
			bootHealthTimers.clear();
			stopHeartbeat();
			unsubActiveTabSync();
			unsubscribeClosedTabs();
			unsubscribe();
			unsubStatus();
			unsubSubagent();
			unsubModelCatalog();
			unsubModelsConfigChanged();
			unsubCommands();
			unsubConfig();
			unsubPromptResult();
			unsubExtensionUi();
			unsubCommandOutput();
			unsubSessionInfo();
			unsubExtensionError();
			unsubBtw();
		};
	}, [heartbeatMs]);
}
