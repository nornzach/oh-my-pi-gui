import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../../shared/ipc-types";
import { useSessionStore } from "../stores/session";
import { useTabsStore } from "../stores/tabs";
import { useToastStore } from "../stores/toast";
import { useTranscriptFocusStore } from "../stores/transcript-focus";
import { useUiStore } from "../stores/ui";
import { handleDeepLinkAction } from "./deep-link";

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path: "/sessions/proj/abc-123.jsonl",
		id: "abc-123",
		title: "Test Session",
		cwd: "/proj",
		created: "2026-12-06T00:00:00.000Z",
		modified: "2026-12-06T00:00:00.000Z",
		messageCount: 2,
		size: 1024,
		status: "complete",
		firstMessage: "hello",
		...overrides,
	};
}

const originalWindow = (globalThis as { window?: unknown }).window;

function installWindowMock(sessions: SessionInfo[]) {
	const switchSession = vi.fn(async () => ({ type: "response", command: "switch_session", success: true, data: {} }));
	const getState = vi.fn(async () => ({ type: "response", command: "get_state", success: true, data: {} }));
	const getMessages = vi.fn(async () => ({
		type: "response",
		command: "get_messages",
		success: true,
		data: { messages: [] },
	}));
	const list = vi.fn(async () => sessions);
	const getSessionOwner = vi.fn(async () => null);
	const openInNewWindow = vi.fn(async () => true);

	(globalThis as Record<string, unknown>).window = {
		omp: {
			sessions: { list, openInNewWindow },
			tabs: { getSessionOwner },
			rpc: { switchSession, getState, getMessages },
		},
	};
	return { list, switchSession, getSessionOwner, openInNewWindow };
}

afterEach(() => {
	(globalThis as Record<string, unknown>).window = originalWindow;
	useTranscriptFocusStore.setState({ target: null });
	useToastStore.setState({ toasts: [] });
	useSessionStore.setState({ sessionId: "", isStreaming: false, isCompacting: false, isBackgroundCompacting: false });
	useUiStore.setState({ sessionSwitchPrompt: null });
	useTabsStore.getState().reset();
});

describe("handleDeepLinkAction (#106)", () => {
	it("sets a silent transcript focus target before switching when messageId is provided", async () => {
		const target = makeSession();
		const { switchSession } = installWindowMock([target]);

		await handleDeepLinkAction({ action: "switch-session", sessionId: "abc-123", messageId: "entry-9" });

		expect(useTranscriptFocusStore.getState().target).toMatchObject({
			sessionPath: target.path,
			sessionId: target.id,
			entryId: "entry-9",
			silent: true,
		});
		expect(switchSession).toHaveBeenCalledWith(target.path);
	});

	it("reveals the target message in place when the session is already open", async () => {
		const target = makeSession();
		const { switchSession } = installWindowMock([target]);
		useSessionStore.setState({ sessionId: target.id });

		await handleDeepLinkAction({ action: "switch-session", sessionId: "abc-123", messageId: "entry-9" });

		expect(useTranscriptFocusStore.getState().target).toMatchObject({
			sessionPath: target.path,
			sessionId: target.id,
			entryId: "entry-9",
			silent: true,
		});
		expect(switchSession).not.toHaveBeenCalled();
	});

	it("leaves transcript focus untouched when no messageId is present", async () => {
		const target = makeSession();
		const { switchSession } = installWindowMock([target]);

		await handleDeepLinkAction({ action: "switch-session", sessionId: "abc-123" });

		expect(useTranscriptFocusStore.getState().target).toBeNull();
		expect(switchSession).toHaveBeenCalledWith(target.path);
	});

	it("routes busy sessions through the switch dialog while preserving the focus target", async () => {
		const target = makeSession();
		const { switchSession } = installWindowMock([target]);
		useSessionStore.setState({ sessionId: "other-session", isStreaming: true });

		await handleDeepLinkAction({ action: "switch-session", sessionId: "abc-123", messageId: "entry-9" });

		expect(useTranscriptFocusStore.getState().target).toMatchObject({
			sessionPath: target.path,
			entryId: "entry-9",
			silent: true,
		});
		expect(useUiStore.getState().sessionSwitchPrompt?.id).toBe("abc-123");
		expect(switchSession).not.toHaveBeenCalled();
	});

	it("starts a new session beside a tab whose agent is still starting", async () => {
		installWindowMock([]);
		const openTab = vi.fn(async () => "t1");
		const { openTab: realOpenTab } = useTabsStore.getState();
		useTabsStore.setState({
			tabs: [{ id: "t0", cwd: "/proj", kind: "agent", status: "starting", unreadDone: false }],
			activeTabId: "t0",
			openTab,
		});

		await handleDeepLinkAction({ action: "new-session" });
		useTabsStore.setState({ openTab: realOpenTab });

		expect(openTab).toHaveBeenCalledWith({ cwd: "/proj", kind: "agent" });
		expect(useToastStore.getState().toasts).toEqual([]);
	});

	it("shows a not-found toast and sets no focus when the session id does not exist", async () => {
		installWindowMock([makeSession()]);

		await handleDeepLinkAction({ action: "switch-session", sessionId: "missing-id", messageId: "entry-9" });

		expect(useTranscriptFocusStore.getState().target).toBeNull();
		expect(useToastStore.getState().toasts.some(item => item.message === "missing-id")).toBe(true);
	});
});
