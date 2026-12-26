/**
 * The close-a-tab rules, shared by the chip's ×, ⌘W and File → Close Tab.
 *
 * A tab whose run is live dies with its close, so it arms the chip's inline
 * confirm first; a worktree-bound tab detours to the cleanup prompt (plan/20)
 * instead of orphaning the checkout; and at the single-tab floor, closing the
 * last remaining tab resets to a fresh blank tab instead of closing the window
 * (explicit window close stays on ⇧⌘W / the window close button).
 */

import { newSessionNow } from "../hooks/use-session-switch";
import { useAgentPagesStore } from "../stores/agent-pages";
import { type ComposerStore, useComposerStore } from "../stores/composer";
import { type ExtensionUiStore, useExtensionUiStore } from "../stores/extension-ui";
import { type MessagesStore, useMessagesStore } from "../stores/messages";
import { type PlanApprovalStore, usePlanApprovalStore } from "../stores/plan-approval";
import { type QueueStore, useQueueStore } from "../stores/queue";
import { type SessionStore, useSessionStore } from "../stores/session";
import { DEFAULT_FOLDER, folderTabs, useSessionFolders } from "../stores/session-folders";
import { sessionRuntimeStore } from "../stores/session-runtime-context";
import { isTabClosing, type SessionTab, useTabsStore } from "../stores/tabs";
import { toast } from "../stores/toast";
import { useUiStore } from "../stores/ui";
import { hasDirtyFileDraftsForCwd } from "./file-drafts";
import { translate } from "./i18n";
import { tabSignalPresentation } from "./tab-signal";

/** Foreground knowledge the pool's status pushes lag behind: the active tab's
 *  own stream, which only the renderer sees the instant it starts. */
export interface LiveTabRuntime {
	activeTabId: string | null;
	streaming: boolean;
	compacting: boolean;
}

/** True when another folder besides the active one currently displays `tab`. */
export function isTabShownInOtherFolder(tab: SessionTab): boolean {
	const folders = useSessionFolders.getState();
	if (folders.folders.length === 0) return false;
	const stateTabs = useTabsStore.getState().tabs;
	const tabs = stateTabs.some(entry => entry.id === tab.id) ? stateTabs : [...stateTabs, tab];
	const allFolderIds = [DEFAULT_FOLDER, ...folders.folders.map(folder => folder.id)];
	return allFolderIds.some(
		folderId => folderId !== folders.active && folderTabs(tabs, folders, folderId).some(entry => entry.id === tab.id),
	);
}

/** True when closing this tab destroys work, so the close needs a confirmation. */
export function tabNeedsCloseConfirm(tab: SessionTab, live: LiveTabRuntime): boolean {
	const activeRuntime = tab.id === live.activeTabId && (live.streaming || live.compacting);
	if (tabSignalPresentation(tab, activeRuntime).running || tab.status === "starting" || tab.status === "restarting")
		return true;
	const composer =
		sessionRuntimeStore<ComposerStore>(tab.id, "composer")?.getState() ??
		(tab.id === live.activeTabId ? useComposerStore.getState() : undefined);
	if (
		composer &&
		(composer.draft.trim().length > 0 ||
			composer.images.length > 0 ||
			composer.audios.length > 0 ||
			composer.files.length > 0 ||
			composer.sending)
	) {
		return true;
	}
	if (tab.cwd && hasDirtyFileDraftsForCwd(tab.cwd)) {
		const anotherTabSharesCwd = useTabsStore
			.getState()
			.tabs.some(entry => entry.id !== tab.id && !isTabClosing(entry.id) && entry.cwd === tab.cwd);
		if (!anotherTabSharesCwd) return true;
	}
	return false;
}

/** What a close request ended up doing. `"reset"` = the last tab stayed open and
 *  reset to a fresh blank session; `"page"` = a subagent page was shown, so ⌘W closed it. */
export type TabCloseOutcome = "closed" | "reset" | "worktree-prompt" | "armed" | "window" | "page" | "nothing";

/** In-flight last-tab reset/replace lock to prevent rapid ⌘W or double-confirm from spawning duplicate blank tabs. */
const resettingLastTabs = new Set<string>();

function liveRuntimeFromStore(activeTabId: string | null): LiveTabRuntime {
	const session =
		(activeTabId ? sessionRuntimeStore<SessionStore>(activeTabId, "session")?.getState() : undefined) ??
		useSessionStore.getState();
	return {
		activeTabId,
		streaming: session.isStreaming,
		compacting: session.isCompacting || session.isBackgroundCompacting,
	};
}

function isCleanBlankTab(tab: SessionTab, live: LiveTabRuntime): boolean {
	if (
		tab.status !== "ready" ||
		tab.worktree ||
		tab.pendingSessionPath ||
		tab.unreadDone ||
		tab.browsing ||
		tab.attention === "failed"
	) {
		return false;
	}
	if (tabNeedsCloseConfirm(tab, live)) return false;
	const session = sessionRuntimeStore<SessionStore>(tab.id, "session")?.getState() ?? useSessionStore.getState();
	const messages = sessionRuntimeStore<MessagesStore>(tab.id, "messages")?.getState() ?? useMessagesStore.getState();
	const composer = sessionRuntimeStore<ComposerStore>(tab.id, "composer")?.getState() ?? useComposerStore.getState();
	const queue = sessionRuntimeStore<QueueStore>(tab.id, "queue")?.getState() ?? useQueueStore.getState();
	const planApproval =
		sessionRuntimeStore<PlanApprovalStore>(tab.id, "planApproval")?.getState() ?? usePlanApprovalStore.getState();
	const extensionUi =
		sessionRuntimeStore<ExtensionUiStore>(tab.id, "extensionUi")?.getState() ?? useExtensionUiStore.getState();
	return (
		session.sessionId !== "" &&
		session.messageCount === 0 &&
		messages.messages.length === 0 &&
		messages.liveMessages.length === 0 &&
		composer.draft === "" &&
		!composer.sending &&
		!composer.submissionUncertain &&
		composer.images.length === 0 &&
		composer.files.length === 0 &&
		queue.steering.length === 0 &&
		queue.followUp.length === 0 &&
		planApproval.pending === null &&
		extensionUi.pendingRequests.length === 0 &&
		!session.sessionName &&
		!tab.title &&
		!session.planModeEnabled &&
		!session.preciseModeEnabled &&
		!session.pendingColdCompaction &&
		!session.goal &&
		!session.loopMode &&
		!session.vibeModeEnabled
	);
}

/** Spawn a fresh blank tab and close `tab` once the replacement exists. */
export async function replaceWithBlankTab(tab: SessionTab): Promise<void> {
	if (resettingLastTabs.has(tab.id)) return;
	resettingLastTabs.add(tab.id);
	try {
		const tabsStore = useTabsStore.getState();
		const targetCwd = tab.worktree ? tab.worktree.baseCwd : tab.cwd;
		let replacement = await tabsStore.openTab({
			cwd: targetCwd,
			kind: tab.kind,
		});
		if (!replacement && tab.worktree) {
			replacement = await tabsStore.openTab({ work: true, kind: tab.kind });
		}
		if (replacement && replacement !== tab.id) {
			await tabsStore.closeTab(tab.id);
		}
	} finally {
		resettingLastTabs.delete(tab.id);
	}
}

async function resetLastTabToBlank(tab: SessionTab, live: LiveTabRuntime): Promise<void> {
	if (resettingLastTabs.has(tab.id)) return;
	if (isCleanBlankTab(tab, live)) return;
	resettingLastTabs.add(tab.id);
	try {
		if (tab.status === "ready" && !tabNeedsCloseConfirm(tab, live)) {
			try {
				const response = await newSessionNow();
				if (response.success && (response.data as { cancelled?: boolean } | undefined)?.cancelled) {
					toast({ variant: "info", message: translate("sidebar.openCancelled") });
					return;
				}
				useTabsStore.getState().setBrowsing(tab.id, false);
				return;
			} catch {
				// Sidecar unreachable or unavailable — replace with a fresh blank tab below.
			}
		}
		const tabsStore = useTabsStore.getState();
		const replacement = await tabsStore.openTab({
			cwd: tab.worktree ? tab.worktree.baseCwd : tab.cwd,
			kind: tab.kind,
		});
		if (replacement && replacement !== tab.id) {
			await tabsStore.closeTab(tab.id);
		}
	} finally {
		resettingLastTabs.delete(tab.id);
	}
}

/** Execute a close the user already committed to (chip ✓, or ⌘W on an armed tab). */
export function performTabClose(tab: SessionTab): TabCloseOutcome {
	const ui = useUiStore.getState();
	ui.cancelCloseTab();
	const folderMode = useSessionFolders.getState().folders.length > 0;
	if (folderMode && isTabShownInOtherFolder(tab)) {
		void useTabsStore.getState().closeFolderTab(tab.id);
		return "closed";
	}
	if (resettingLastTabs.has(tab.id)) return "reset";
	if (tab.worktree) {
		ui.openWorktreeClosePrompt(tab.id);
		return "worktree-prompt";
	}
	if (folderMode) {
		void useTabsStore.getState().closeFolderTab(tab.id, { forceRelease: true });
		return "closed";
	}
	const tabsStore = useTabsStore.getState();
	const remainingOpenCount = tabsStore.tabs.filter(entry => !isTabClosing(entry.id)).length;
	if (remainingOpenCount <= 1) {
		const live = liveRuntimeFromStore(tabsStore.activeTabId);
		void resetLastTabToBlank(tab, live);
		return "reset";
	}
	void tabsStore.closeTab(tab.id);
	return "closed";
}

/** ⌘W / File → Close Tab: close the active tab under the shared rules. */
export function closeActiveTab(): TabCloseOutcome {
	const { tabs, activeTabId } = useTabsStore.getState();
	const target = tabs.find(tab => tab.id === activeTabId);
	if (!target) return "nothing";
	// A selected child chip closes like a tab and shows its session (plan/24 §3.2).
	const pages = useAgentPagesStore.getState();
	const page = pages.shown[target.id];
	if (page) {
		pages.close(target.id, page);
		return "page";
	}
	const folderMode = useSessionFolders.getState().folders.length > 0;
	if (folderMode && isTabShownInOtherFolder(target)) return performTabClose(target);
	if (resettingLastTabs.has(target.id)) return "reset";
	const live = liveRuntimeFromStore(activeTabId);
	const ui = useUiStore.getState();
	if (tabNeedsCloseConfirm(target, live) && ui.armedCloseTab?.tabId !== target.id) {
		ui.armCloseTab(target.id);
		return "armed";
	}
	return performTabClose(target);
}
