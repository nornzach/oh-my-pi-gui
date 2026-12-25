/**
 * Renderer handler for `omp://` deep links (`omp://new`, `omp://session/<id>`,
 * and `omp://session/<id>?message=<entry-id>`).
 */
import type { DeepLinkPayload } from "../../shared/ipc-types";
import {
	isFocusedTabBusy,
	newSessionNow,
	openNewSessionFromSidebar,
	requestSessionSwitch,
} from "../hooks/use-session-switch";
import { useTabsStore } from "../stores/tabs";
import { toast } from "../stores/toast";
import { useTranscriptFocusStore } from "../stores/transcript-focus";
import { useUiStore } from "../stores/ui";
import { translate } from "./i18n";

export async function handleDeepLinkAction(link: DeepLinkPayload): Promise<void> {
	if (link.action === "new-session") {
		useUiStore.getState().returnToConversation();
		if (isFocusedTabBusy()) {
			toast({
				variant: "warning",
				title: translate("deepLink.streaming"),
				message: translate("deepLink.streamingDesc"),
			});
			return;
		}
		const { tabs, activeTabId } = useTabsStore.getState();
		const tab = tabs.find(candidate => candidate.id === activeTabId);
		if (tab && tab.status !== "ready" && tab.status !== "running") {
			// Its agent takes no commands yet, as when the link started the app.
			await openNewSessionFromSidebar({
				cwd: tab.worktree ? tab.worktree.baseCwd : tab.cwd,
				kind: tab.kind,
			});
			return;
		}
		try {
			await newSessionNow();
		} catch (error) {
			toast({ variant: "error", title: translate("sidebar.openFailed"), message: String(error) });
		}
		return;
	}

	try {
		const sessions = await window.omp.sessions.list("global");
		const target = sessions.find(s => s.id === link.sessionId);
		if (!target) {
			toast({ variant: "error", title: translate("deepLink.notFound"), message: link.sessionId });
			return;
		}
		useUiStore.getState().returnToConversation();
		if (link.messageId) {
			useTranscriptFocusStore.getState().focus(target.path, link.messageId, {
				sessionId: target.id,
				silent: true,
			});
		}
		// Busy sessions route to the switch dialog (new tab / new window vs abort);
		// idle sessions switch straight through, and another project's opens in a tab
		// of its own. Already-open matching sessions keep their tab and let
		// ChatStream's focus effect reveal the requested entry.
		requestSessionSwitch(target);
	} catch (error) {
		toast({ variant: "error", title: translate("sidebar.openFailed"), message: String(error) });
	}
}
