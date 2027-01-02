import { createTabRpc } from "../lib/tab-rpc";
import type { SessionStore } from "../stores/session";
import {
	focusedSessionRuntime,
	sessionRuntime,
	sessionRuntimeStore,
	withSessionRuntime,
} from "../stores/session-runtime-context";
import { useSubagentGraphStore } from "../stores/subagent-graph";
/**
 * Shared session-switch entry. One window owns one sidecar, and the server
 * aborts the in-flight turn on `switch_session` (TUI parity) — so while the
 * attached session is busy (streaming / compacting), callers route through
 * {@link requestSessionSwitch}, which opens the SessionSwitchDialog offering
 * "open in a new tab" (a pooled parallel sidecar in this window, the
 * recommended non-destructive path) or a new window instead of silently
 * killing the run. Sidebar, ⌘P picker, deep links, and
 * the dialog itself all funnel through here so the switch flow — RPC, hook
 * veto, hydrate, toasts — exists exactly once.
 */

import type { IpcSessionOwner, SessionInfo } from "../../shared/ipc-types";
import { parseModelRestoreFailure, type SessionModelOverride } from "../../shared/model-restore";
import { BLOCKING_UI_METHODS, type RpcResponse, type RpcResponseSuccess } from "../../shared/rpc-types";
import { translate } from "../lib/i18n";
import { useBtwStore } from "../stores/btw";
import { type ComposerStore, useComposerStore } from "../stores/composer";
import { type ExtensionUiStore, useExtensionUiStore } from "../stores/extension-ui";
import { useForkHandoffStore } from "../stores/fork-handoff";
import { useMessagesStore } from "../stores/messages";
import { useModelStore } from "../stores/model";
import { type PlanApprovalStore, usePlanApprovalStore } from "../stores/plan-approval";
import { useQueueStore } from "../stores/queue";
import { useSessionStore } from "../stores/session";
import { useSessionFolders } from "../stores/session-folders";
import { useSubagentsStore } from "../stores/subagents";
import { prunePastesExcept } from "../stores/tab-runtime";
import { groupOf, type SessionTab, type SplitLayout, useTabsStore } from "../stores/tabs";
import { toast } from "../stores/toast";
import { useTodoStore } from "../stores/todo";
import { useToolsStore } from "../stores/tools";
import { useTranscriptFocusStore } from "../stores/transcript-focus";
import { useUiStore } from "../stores/ui";
import { hydrateSession, hydrateTabSession } from "./use-rpc-events";

/** Clear every renderer slice owned by one session before a replacement hydrates. */
export function resetSessionSurface(closeOverlays = true): void {
	const runtime = focusedSessionRuntime();
	prunePastesExcept(runtime?.tabId ?? null);
	useMessagesStore.getState().reset();
	useComposerStore.getState().reset();
	useToolsStore.getState().reset();
	useSubagentGraphStore.getState().reset();
	useSubagentsStore.getState().reset();
	useTodoStore.getState().reset();
	useModelStore.getState().reset();
	useQueueStore.getState().setFromFrame({ steering: [], followUp: [] });
	useExtensionUiStore.getState().clearAll();
	usePlanApprovalStore.getState().clearProposal();
	useBtwStore.getState().reset();
	if (closeOverlays) {
		useForkHandoffStore.getState().closeHandoffDialog();
		useUiStore.getState().closeSessionOverlays();
	}
	useSessionStore.setState({
		sessionId: "",
		sessionName: null,
		sessionFile: null,
		isStreaming: false,
		isCompacting: false,
		isBackgroundCompacting: false,
		manualMaintenance: null,
		cacheWarming: null,
		awaitingModelSince: null,
		advisorWait: null,
		retryInfo: null,
		compactionInfo: null,
		compactionCount: 0,
		scheduledPrompts: [],
		contextUsage: null,
		messageCount: 0,
		queuedMessageCount: 0,
		planModeEnabled: false,
		preciseModeEnabled: false,
		pendingColdCompaction: null,
		activeModelPreset: null,
		defaultModelPreset: null,
		sampling: null,
		prewalkArmed: false,
		agentsPaused: false,
		agentsPausedAt: null,
		goal: null,
		goalState: null,
		loopMode: null,
		vibeModeEnabled: false,
	});
}

/** Start a new in-place session and remove the previous surface at the commit boundary. */
export async function newSessionNow(): Promise<RpcResponse> {
	if (useSessionFolders.getState().folders.length > 0) {
		const tabs = useTabsStore.getState();
		const tab = tabs.tabs.find(entry => entry.id === tabs.activeTabId);
		const opened = await tabs.openTab({ cwd: tab?.cwd, kind: tab?.kind });
		if (!opened) throw new Error(translate("tabs.newFailed"));
		return { type: "response", command: "new_session", success: true };
	}
	const runtime = focusedSessionRuntime();
	const response = await (runtime ? createTabRpc(runtime.command) : window.omp.rpc).newSession();
	if (!response.success) throw new Error(response.error);
	if ((response.data as { cancelled?: boolean } | undefined)?.cancelled) return response;
	if (runtime) {
		if (sessionRuntime(runtime.tabId) !== runtime) return response;
		withSessionRuntime(runtime.tabId, () =>
			resetSessionSurface(useTabsStore.getState().activeTabId === runtime.tabId),
		);
		await hydrateTabSession(runtime.tabId);
	} else {
		resetSessionSurface();
		await hydrateSession();
	}
	return response;
}

/** Delete the attached idle session, then project its fresh replacement. */
export async function dropSessionNow(): Promise<RpcResponseSuccess> {
	const runtime = focusedSessionRuntime();
	const response = await (runtime ? createTabRpc(runtime.command) : window.omp.rpc).dropSession();
	if (!response.success) throw new Error(response.error);
	if ((response.data as { cancelled?: boolean } | undefined)?.cancelled) return response;
	if (runtime) {
		if (sessionRuntime(runtime.tabId) !== runtime) return response;
		withSessionRuntime(runtime.tabId, () =>
			resetSessionSurface(useTabsStore.getState().activeTabId === runtime.tabId),
		);
		await hydrateTabSession(runtime.tabId);
	} else {
		resetSessionSurface();
		await hydrateSession();
	}
	return response;
}

/**
 * F-OWN: route the user to the tab/window already attached to a session file
 * instead of attaching a second sidecar to it. Owner lives in THIS window →
 * switchTab (which hydrates); a foreign window → openInNewWindow, which main
 * turns into a focus of the owner window for an owned path. Resolves with
 * openInNewWindow's result for the foreign case, true for the local switch.
 */
export async function routeToSessionOwner(owner: IpcSessionOwner, sessionPath: string): Promise<boolean> {
	const tabsStore = useTabsStore.getState();
	if (tabsStore.tabs.some(tab => tab.id === owner.tabId)) {
		const originTab = focusedTab();
		const keepBusyOrigin =
			originTab && originTab.id !== owner.tabId && isTabBusyForSwitch(originTab)
				? new Set([originTab.id])
				: undefined;
		await tabsStore.switchTab(owner.tabId);
		if (useUiStore.getState().singleTabMode) {
			await pruneIdleSingleModeTabs(owner.tabId, keepBusyOrigin);
		}
		return true;
	}
	const pendingFocus = useTranscriptFocusStore.getState().target;
	if (pendingFocus && pendingFocus.sessionPath === sessionPath) {
		useTranscriptFocusStore.getState().settle(pendingFocus.nonce);
		return window.omp.sessions.openInNewWindow({ sessionPath, messageId: pendingFocus.entryId });
	}
	return window.omp.sessions.openInNewWindow({ sessionPath });
}

/** The tab a session switch addresses. */
function focusedTab(): SessionTab | undefined {
	const { tabs, activeTabId } = useTabsStore.getState();
	const tabId = focusedSessionRuntime()?.tabId ?? activeTabId;
	return tabs.find(tab => tab.id === tabId);
}

/** Whether `tab` can become `session`: its agent has to be up, and refuses a session of another project. */
function canSwitchInPlace(tab: SessionTab, state: SessionStore, session: SessionInfo): boolean {
	if (tab.status !== "ready" && tab.status !== "running") return false;
	return !session.cwd || session.cwd === state.cwd || session.cwd === tab.cwd;
}

/** Serializes single-tab mode replacements so rapid clicks never leak extra tabs. */
let singleTabChain: Promise<unknown> = Promise.resolve();

function runSerializedInSingleMode<T>(task: () => Promise<T>): Promise<T> {
	if (!useUiStore.getState().singleTabMode) return task();
	const next = singleTabChain.then(task, task);
	singleTabChain = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

function isTabFocused(tab: SessionTab | undefined): boolean {
	if (!tab) return true;
	const activeId = focusedSessionRuntime()?.tabId ?? useTabsStore.getState().activeTabId;
	return activeId === null || activeId === tab.id;
}

function sessionStateForTab(tab: SessionTab | undefined): SessionStore | undefined {
	const scoped = tab ? sessionRuntimeStore<SessionStore>(tab.id, "session")?.getState() : undefined;
	if (scoped) return scoped;
	return isTabFocused(tab) ? useSessionStore.getState() : undefined;
}

function composerStateForTab(tab: SessionTab | undefined): ComposerStore | undefined {
	const scoped = tab ? sessionRuntimeStore<ComposerStore>(tab.id, "composer")?.getState() : undefined;
	if (scoped) return scoped;
	return isTabFocused(tab) ? useComposerStore.getState() : undefined;
}

function hasPendingBlockingUi(tab: SessionTab | undefined): boolean {
	const extStore = tab ? sessionRuntimeStore<ExtensionUiStore>(tab.id, "extensionUi")?.getState() : undefined;
	const planStore = tab ? sessionRuntimeStore<PlanApprovalStore>(tab.id, "planApproval")?.getState() : undefined;
	const ext = extStore ?? (isTabFocused(tab) ? useExtensionUiStore.getState() : undefined);
	const plan = planStore ?? (isTabFocused(tab) ? usePlanApprovalStore.getState() : undefined);
	if (plan?.pending != null) return true;
	return ext?.pendingRequests.some(req => BLOCKING_UI_METHODS[req.method] === true) ?? false;
}

function hasUnsentComposerInput(tab: SessionTab | undefined): boolean {
	const composer = composerStateForTab(tab);
	if (!composer) return false;
	return (
		composer.draft.trim() !== "" ||
		composer.images.length > 0 ||
		composer.files.length > 0 ||
		composer.audios.length > 0
	);
}

/** True while replacing `tab` would discard an active turn, compaction, queued prompts, pending switch, blocking prompt, or in-flight submit. */
function isTabBusyForSwitch(tab: SessionTab | undefined, state = sessionStateForTab(tab)): boolean {
	const composer = composerStateForTab(tab);
	if (
		state?.isStreaming ||
		state?.isCompacting ||
		state?.isBackgroundCompacting ||
		(state?.queuedMessageCount ?? 0) > 0 ||
		(state?.switchPending ?? null) !== null ||
		composer?.sending ||
		hasPendingBlockingUi(tab)
	) {
		return true;
	}
	if (!tab) return false;
	return tab.status === "running" || Boolean(tab.compacting || tab.backgroundCompacting);
}

/** Shared busy check for dialogs (e.g. ⌘P picker) before switching the focused tab. */
export function isFocusedTabBusy(): boolean {
	const tab = focusedTab();
	return isTabBusyForSwitch(tab, sessionStateForTab(tab));
}

function canPruneSingleModeBackgroundTab(
	tab: SessionTab,
	keepTabId: string | null,
	groups: readonly SplitLayout[],
): boolean {
	if (tab.id === keepTabId) return false;
	if (tab.worktree) return false;
	if (tab.status === "restarting") return false;
	if (groupOf(groups, tab.id)) return false;
	if (tab.unreadDone) return false;
	if (isTabBusyForSwitch(tab)) return false;
	if (hasUnsentComposerInput(tab)) return false;
	return true;
}

/**
 * In single-tab mode, close background tabs that are idle, read, non-worktree,
 * and hold no unsent input so returning to a running tab does not accumulate
 * leftover tabs (#130). Running, awaiting-confirmation, unreadDone, worktree,
 * and split-pair tabs stay alive.
 */
async function pruneIdleSingleModeTabs(keepTabId: string | null, excludeTabIds?: ReadonlySet<string>): Promise<void> {
	if (!useUiStore.getState().singleTabMode || useSessionFolders.getState().folders.length > 0) return;
	if (!keepTabId) return;
	const state = useTabsStore.getState();
	if (!state.tabs.some(tab => tab.id === keepTabId)) return;
	const toClose = state.tabs
		.filter(tab => !excludeTabIds?.has(tab.id) && canPruneSingleModeBackgroundTab(tab, keepTabId, state.groups))
		.map(tab => tab.id);
	for (const id of toClose) {
		const live = useTabsStore.getState();
		if (live.tabs.length <= 1) break;
		const liveTab = live.tabs.find(tab => tab.id === id);
		if (!liveTab || excludeTabIds?.has(id) || !canPruneSingleModeBackgroundTab(liveTab, keepTabId, live.groups))
			continue;
		await live.closeTab(id);
	}
}

/**
 * In single-tab mode, close the replaced non-worktree tab once its replacement
 * exists IN THIS WINDOW. Re-checks live tab busyness unless `force` (explicit
 * "Abort & switch" confirmation), and preserves split layouts via `replacePane`.
 */
async function replaceTabInSingleMode(
	originTab: SessionTab | undefined,
	nextTabId: string | null,
	options?: { force?: boolean; preExistingTabIds?: ReadonlySet<string> },
): Promise<void> {
	if (!useUiStore.getState().singleTabMode) return;
	if (!originTab || !nextTabId || nextTabId === originTab.id || originTab.worktree) return;
	// If `openTab` returned a raced F-OWN owner tab that already existed in this
	// window before `openTab`, treat it as a focus-existing-tab route (never close
	// `originTab` or tear apart the existing tab's split pair).
	if (options?.preExistingTabIds?.has(nextTabId)) return;
	const tabsState = useTabsStore.getState();
	// Foreign-window F-OWN returns a remote ownerTabId not present in this window.
	if (!tabsState.tabs.some(tab => tab.id === nextTabId)) return;
	const liveOrigin = tabsState.tabs.find(tab => tab.id === originTab.id);
	if (!liveOrigin || liveOrigin.worktree) return;
	if (!options?.force && isTabBusyForSwitch(liveOrigin)) return;
	const pair = groupOf(tabsState.groups, liveOrigin.id);
	if (pair && pair.firstTabId !== nextTabId && pair.secondTabId !== nextTabId) {
		await tabsState.replacePane(liveOrigin.id, nextTabId);
	}
	await useTabsStore.getState().closeTab(liveOrigin.id);
}

/**
 * Run the switch immediately, in a new tab when the focused one cannot become
 * `session`. The server aborts any in-flight turn
 * (`switchSession` → `abort({goalReason:"internal"})`) — this is NOT a
 * parallel session, it replaces the current one. Returns true when the
 * switch went through (false on RPC failure or extension-hook veto).
 *
 * `model` binds the session to that model instead of its saved one. Without
 * it, a session whose saved model is unavailable fails closed upstream; that
 * failure opens the ModelRestoreDialog instead of a dead-end error toast.
 *
 * F-OWN belt guard: when the file is already attached to a tab, route to the
 * owner instead of double-attaching. Main independently refuses raced
 * attaches with `session_owned_elsewhere` (handled below), so a failed
 * pre-check is safe to ignore.
 */
export async function switchSessionNow(
	session: SessionInfo,
	model?: SessionModelOverride,
	options?: { force?: boolean },
): Promise<boolean> {
	return runSerializedInSingleMode(() => switchSessionCore(session, model, options));
}

async function switchSessionCore(
	session: SessionInfo,
	model?: SessionModelOverride,
	options?: { force?: boolean },
): Promise<boolean> {
	if (!model && useSessionFolders.getState().folders.length > 0) {
		const id = await useTabsStore
			.getState()
			.openTab({ cwd: session.cwd, sessionPath: session.path, kind: session.kind ?? "agent" });
		return id !== null;
	}
	const runtime = focusedSessionRuntime();
	const originStore = runtime ? sessionRuntimeStore<SessionStore>(runtime.tabId, "session")! : useSessionStore;
	const originSessionId = originStore.getState().sessionId;
	const originTabId = runtime?.tabId ?? useTabsStore.getState().activeTabId;
	const originTab = focusedTab();
	const inPlace = !originTab || canSwitchInPlace(originTab, originStore.getState(), session);
	// A tab that is still loading its first session has no id to compare yet.
	const stillCurrent = () =>
		!runtime ||
		(sessionRuntime(runtime.tabId) === runtime &&
			(originSessionId === "" || originStore.getState().sessionId === originSessionId));
	try {
		const owner = await window.omp.tabs.getSessionOwner(session.path);
		if (owner) return await routeToSessionOwner(owner, session.path);
	} catch {
		// Pre-check best-effort — the main-process refusal is the backstop.
	}
	if (!model && !inPlace) {
		const preExistingTabIds = new Set(useTabsStore.getState().tabs.map(tab => tab.id));
		const tabId = await useTabsStore
			.getState()
			.openTab({ cwd: session.cwd, sessionPath: session.path, kind: session.kind ?? "agent" });
		await replaceTabInSingleMode(originTab, tabId, { ...options, preExistingTabIds });
		return tabId !== null;
	}
	if (!stillCurrent()) return false;
	// Cross-kind pre-check: agent and chat sessions never convert (I2). A
	// mismatch opens the file in a NEW tab of its own kind instead of
	// switching the current tab onto it — more intuitive than an error, and
	// main's spawn-tab guard is the backstop.
	const fileKind = session.kind === "chat" ? "chat" : "agent";
	const tabsState = useTabsStore.getState();
	const activeTab = tabsState.tabs.find(tab => tab.id === originTabId);
	if (activeTab && activeTab.kind !== fileKind) {
		const preExistingTabIds = new Set(tabsState.tabs.map(tab => tab.id));
		const tabId = await tabsState.openTab({ cwd: session.cwd, sessionPath: session.path, kind: fileKind });
		if (tabId !== null) {
			if (useUiStore.getState().singleTabMode && !activeTab.worktree) {
				await replaceTabInSingleMode(activeTab, tabId, { ...options, preExistingTabIds });
			} else {
				// Explain the surprise: the user clicked expecting an in-place switch,
				// but kinds never convert — the file opened in its own tab instead.
				toast({ variant: "info", message: translate("sidebar.openedInNewTab") });
			}
		}
		return tabId !== null;
	}
	const fromId = originSessionId;
	const pending = { fromId, toId: session.id };
	originStore.getState().setSwitchPending(pending);
	const clearPending = () => {
		if (originStore.getState().switchPending === pending) originStore.getState().setSwitchPending(null);
	};
	try {
		const rpc = runtime ? createTabRpc(runtime.command) : window.omp.rpc;
		const response = await (model ? rpc.switchSession(session.path, model) : rpc.switchSession(session.path));
		if (!response.success) {
			clearPending();
			const missingModel = model ? null : parseModelRestoreFailure(response.error);
			if (missingModel) {
				if (stillCurrent() && useTabsStore.getState().activeTabId === originTabId)
					useUiStore.getState().requestModelRestore({ session, missingModel, originTabId, originSessionId });
				return false;
			}
			// Cross-kind switch guard: refuse agent ↔ chat switches.
			if (response.code === "session_kind_mismatch") {
				toast({
					variant: "error",
					title: translate("sidebar.openFailed"),
					message: translate("sidebar.kindMismatch"),
				});
				return false;
			}
			// Raced attach refused by main: route via the owner in the payload.
			if (response.code === "session_owned_elsewhere") {
				const data = response.data as { ownerTabId?: unknown; ownerWinId?: unknown } | undefined;
				if (typeof data?.ownerTabId === "string" && typeof data.ownerWinId === "number") {
					return await routeToSessionOwner({ tabId: data.ownerTabId, winId: data.ownerWinId }, session.path);
				}
			}
			toast({ variant: "error", title: translate("sidebar.openFailed"), message: response.error });
			return false;
		}
		// Hook veto: success:true with cancelled:true — stay on the current session.
		const data = response.data as { cancelled?: boolean } | undefined;
		if (data?.cancelled) {
			clearPending();
			toast({ variant: "info", message: translate("sidebar.openCancelled") });
			return false;
		}
		// Main may already have committed and hydrated the replacement runtime.
		// A later switch also owns its own pending marker and fallback title.
		if (runtime && (sessionRuntime(runtime.tabId) !== runtime || originStore.getState().switchPending !== pending)) {
			clearPending();
			return true;
		}
		// Keep the outgoing transcript painted until hydrate commits the next
		// session. Events for the target sidecar are dropped while pending.
		if (runtime) await hydrateTabSession(runtime.tabId, session.title || session.firstMessage);
		else await hydrateSession(session.title || session.firstMessage);
		clearPending();
		return true;
	} catch (error) {
		clearPending();
		toast({ variant: "error", title: translate("sidebar.openFailed"), message: String(error) });
		return false;
	}
}

/**
 * Whether the focused `tab` may switch onto `session` in place for a sidebar
 * open: idle, of the session's kind and workspace, holding no unsent input,
 * and unused — opened from the sidebar with no turn run since, or blank.
 */
function canBrowseInPlace(tab: SessionTab, session: SessionInfo): boolean {
	if (tab.kind !== (session.kind === "chat" ? "chat" : "agent") || tab.worktree || tab.pendingSessionPath)
		return false;
	const state = useSessionStore.getState();
	if (
		tab.status !== "ready" ||
		tab.backgroundCompacting ||
		state.isStreaming ||
		state.isCompacting ||
		state.isBackgroundCompacting ||
		state.switchPending
	)
		return false;
	if (session.cwd !== state.cwd && session.cwd !== tab.cwd) return false;
	const composer = useComposerStore.getState();
	if (
		composer.sending ||
		composer.draft.trim() !== "" ||
		composer.images.length > 0 ||
		composer.files.length > 0 ||
		composer.audios.length > 0
	)
		return false;
	if (tab.browsing) return true;
	// Blank: hydrated (it has an id) with nothing in its transcript.
	return state.sessionId !== "" && state.messageCount === 0 && useMessagesStore.getState().messages.length === 0;
}

/**
 * Open `session` from the sidebar (gui#29). A new tab boots an omp process for
 * it — instant only when the warm spare is idle, seconds otherwise and tens of
 * seconds on slow Windows hosts — so an unused focused tab switches onto the
 * session in place instead, and browsing history keeps to one tab. Otherwise
 * the session opens in a new tab, which later sidebar opens reuse until a
 * turn runs in it.
 */
export async function openSessionFromSidebar(session: SessionInfo): Promise<void> {
	const tabs = useTabsStore.getState();
	if (useSessionFolders.getState().folders.length > 0) {
		await switchSessionNow(session);
		return;
	}
	if (useUiStore.getState().singleTabMode) {
		await runSerializedInSingleMode(() => requestSessionSwitchInternal(session));
		return;
	}
	const tab = focusedTab();
	if (tab && canBrowseInPlace(tab, session)) {
		if (await switchSessionNow(session)) useTabsStore.getState().setBrowsing(tab.id, true);
		return;
	}
	await tabs.openTab({ cwd: session.cwd, sessionPath: session.path, kind: session.kind ?? "agent", browsing: true });
}

/**
 * Start a fresh session from the sidebar. In single-tab mode, reuse or replace
 * an idle non-worktree tab so only the active session stays open; busy and
 * worktree tabs still open a separate tab to avoid losing work.
 */
export async function openNewSessionFromSidebar(options: {
	cwd?: string;
	kind?: "agent" | "chat";
	work?: boolean;
	workCwd?: string;
	preset?: string;
}): Promise<boolean> {
	return runSerializedInSingleMode(async () => {
		const tabs = useTabsStore.getState();
		const openArgs = {
			cwd: options.cwd,
			kind: options.kind,
			work: options.work,
			...(options.preset ? { preset: options.preset } : {}),
		};
		if (!useUiStore.getState().singleTabMode || useSessionFolders.getState().folders.length > 0) {
			return (await tabs.openTab(openArgs)) !== null;
		}
		const originTab = focusedTab();
		const state = sessionStateForTab(originTab) ?? useSessionStore.getState();
		if (!originTab || originTab.worktree || isTabBusyForSwitch(originTab, state)) {
			return (await tabs.openTab(openArgs)) !== null;
		}
		const targetKind = options.kind ?? "agent";
		const targetCwd = options.work ? options.workCwd : options.cwd;
		const sameWorkspace = options.work
			? Boolean(targetCwd && (targetCwd === state.cwd || targetCwd === originTab.cwd))
			: !targetCwd || targetCwd === state.cwd || targetCwd === originTab.cwd;
		if (!options.preset && originTab.status === "ready" && originTab.kind === targetKind && sameWorkspace) {
			try {
				const response = await newSessionNow();
				if (response.success && (response.data as { cancelled?: boolean } | undefined)?.cancelled) {
					toast({ variant: "info", message: translate("sidebar.openCancelled") });
					return false;
				}
				useTabsStore.getState().setBrowsing(originTab.id, false);
				return true;
			} catch {
				// Fall through to opening a replacement tab if in-place reset fails.
			}
		}
		const preExistingTabIds = new Set(tabs.tabs.map(tab => tab.id));
		const nextTabId = await tabs.openTab(openArgs);
		await replaceTabInSingleMode(originTab, nextTabId, { preExistingTabIds });
		return nextTabId !== null;
	});
}

async function requestSessionSwitchInternal(session: SessionInfo): Promise<boolean> {
	if (useSessionFolders.getState().folders.length > 0) {
		return switchSessionCore(session);
	}
	const tab = focusedTab();
	const sessionState = sessionStateForTab(tab) ?? useSessionStore.getState();
	if (
		session.id === sessionState.sessionId ||
		(tab !== undefined && (tab.sessionPath === session.path || tab.pendingSessionPath === session.path))
	) {
		return false;
	}
	const singleTabMode = useUiStore.getState().singleTabMode;
	// If another tab in this window already owns the session (including one still
	// starting with pendingSessionPath), activating it never aborts the current
	// tab's live run — switch straight to it. In single-tab mode, prune the
	// previous tab if it was idle so returning to a background run leaves only
	// the active session open (#130).
	const ownedLocally = useTabsStore
		.getState()
		.tabs.find(
			entry =>
				entry.id !== tab?.id && (entry.sessionPath === session.path || entry.pendingSessionPath === session.path),
		);
	if (ownedLocally) {
		const keepBusyOrigin = tab && isTabBusyForSwitch(tab, sessionState) ? new Set([tab.id]) : undefined;
		await useTabsStore.getState().switchTab(ownedLocally.id);
		if (singleTabMode) await pruneIdleSingleModeTabs(ownedLocally.id, keepBusyOrigin);
		return true;
	}
	if (singleTabMode && tab && isTabBusyForSwitch(tab, sessionState)) {
		// Single-tab mode (#130): never interrupt the user with an abort modal when
		// switching away from a running session. Keep the running tab alive in the
		// background and silently switch the view to the clicked session.
		try {
			const owner = await window.omp.tabs.getSessionOwner(session.path);
			if (owner) return await routeToSessionOwner(owner, session.path);
		} catch {
			// Best-effort pre-check; main's spawn guard is the backstop.
		}
		const nextTabId = await useTabsStore
			.getState()
			.openTab({ cwd: session.cwd, sessionPath: session.path, kind: session.kind ?? "agent" });
		if (nextTabId) await pruneIdleSingleModeTabs(nextTabId, new Set([tab.id]));
		return nextTabId !== null;
	}
	const replaces = !tab || canSwitchInPlace(tab, sessionState, session) || (singleTabMode && !tab.worktree);
	if (replaces && isTabBusyForSwitch(tab, sessionState)) {
		useUiStore.getState().requestSessionSwitch(session);
		return false;
	}
	return switchSessionCore(session);
}

/**
 * Switch to `session` unless that replaces a busy one. Streaming /
 * compacting means the switch would abort the run server-side, so ask first
 * via the SessionSwitchDialog (new tab / new window vs abort-and-switch).
 * Idle sessions switch straight through.
 */
export function requestSessionSwitch(session: SessionInfo): void {
	void runSerializedInSingleMode(() => requestSessionSwitchInternal(session));
}
