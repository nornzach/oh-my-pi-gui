/**
 * The close-a-tab rules every entry point shares (chip ×, ⌘W, File → Close Tab):
 * work that would die with the tab arms the inline confirm first, a
 * worktree-bound tab detours to the cleanup prompt, the last tab resets to a
 * fresh blank tab without closing the window, and an idle non-last tab closes at once.
 */

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { IpcSpawnTabPayload, IpcTabInfo } from "../../shared/ipc-types";
import type { RpcResponse } from "../../shared/rpc-types";
import { setFileDraft, useFileDrafts } from "../components/panels/WorkspaceFileEditor";
import { useComposerStore } from "../stores/composer";
import { useMessagesStore } from "../stores/messages";
import { useSessionStore } from "../stores/session";
import { DEFAULT_FOLDER, useSessionFolders } from "../stores/session-folders";
import { type SessionTab, useTabsStore } from "../stores/tabs";
import { useUiStore } from "../stores/ui";
import { closeActiveTab, isTabShownInOtherFolder, performTabClose, tabNeedsCloseConfirm } from "./tab-close";

interface MockOmp {
	tabs: {
		list: Mock<() => Promise<IpcTabInfo[]>>;
		spawn: Mock<(payload: IpcSpawnTabPayload) => Promise<{ tabId: string } | null>>;
		close: Mock<(tabId: string) => Promise<boolean>>;
		setActive: Mock<(tabId: string) => Promise<boolean>>;
		setView: Mock<(tabId: string, visibleTabIds: string[], split?: unknown) => Promise<boolean>>;
	};
	rpc: {
		newSession: Mock<() => Promise<RpcResponse>>;
		getState: Mock<() => Promise<RpcResponse>>;
		getTranscript: Mock<() => Promise<RpcResponse>>;
		getSubagents: Mock<() => Promise<RpcResponse>>;
		getGoal: Mock<() => Promise<RpcResponse>>;
		getLoopMode: Mock<() => Promise<RpcResponse>>;
		getVibeMode: Mock<() => Promise<RpcResponse>>;
		getQueue: Mock<() => Promise<RpcResponse>>;
		setSubagentSubscription: Mock<(level: string) => Promise<RpcResponse>>;
	};
}

function ok(data: unknown): RpcResponse {
	return { type: "response", command: "test", success: true, data };
}

function installMockOmp(): MockOmp {
	const omp: MockOmp = {
		tabs: {
			list: vi.fn(async () => []),
			spawn: vi.fn(async () => ({ tabId: "t9" })),
			close: vi.fn(async () => true),
			setActive: vi.fn(async () => true),
			setView: vi.fn(async () => true),
		},
		rpc: {
			newSession: vi.fn(async () => ok({ cancelled: false })),
			getState: vi.fn(async () =>
				ok({
					sessionId: "fresh",
					sessionName: null,
					sessionFile: null,
					cwd: "/work/only",
					isStreaming: false,
					isCompacting: false,
					contextUsage: null,
					messageCount: 0,
					queuedMessageCount: 0,
					planModeEnabled: false,
					todoPhases: [],
				}),
			),
			getTranscript: vi.fn(async () => ok({ messages: [] })),
			getSubagents: vi.fn(async () => ok({ subagents: [] })),
			getGoal: vi.fn(async () => ok({ enabled: false })),
			getLoopMode: vi.fn(async () => ok({ enabled: false, state: "off" })),
			getVibeMode: vi.fn(async () => ok({ enabled: false })),
			getQueue: vi.fn(async () => ok({ steering: [], followUp: [] })),
			setSubagentSubscription: vi.fn(async () => ok({})),
		},
	};
	(globalThis as Record<string, unknown>).window = {
		omp,
		close: vi.fn(),
	} as unknown as Window & typeof globalThis;
	return omp;
}

function tab(id: string, overrides: Partial<SessionTab> = {}): SessionTab {
	return { kind: "agent", id, cwd: `/work/${id}`, status: "ready", unreadDone: false, ...overrides };
}

let omp: MockOmp;

beforeEach(() => {
	omp = installMockOmp();
});

afterEach(() => {
	vi.restoreAllMocks();
	delete (globalThis as Record<string, unknown>).window;
	useTabsStore.getState().reset();
	useSessionFolders.setState({ active: DEFAULT_FOLDER, folders: [], views: {}, hidden: [] });
	useSessionStore.getState().reset();
	useMessagesStore.getState().reset();
	useComposerStore.getState().reset();
	useUiStore.setState({ armedCloseTab: null, worktreeClosePrompt: null });
});

describe("tabNeedsCloseConfirm", () => {
	const idle = { activeTabId: "a", streaming: false, compacting: false };

	it("arms any tab whose run, compaction, or boot is still in flight", () => {
		expect(tabNeedsCloseConfirm(tab("a", { status: "running" }), idle)).toBe(true);
		expect(tabNeedsCloseConfirm(tab("a", { status: "ready", compacting: true }), idle)).toBe(true);
		expect(tabNeedsCloseConfirm(tab("b", { status: "ready", backgroundCompacting: true }), idle)).toBe(true);
		expect(tabNeedsCloseConfirm(tab("a", { status: "starting" }), idle)).toBe(true);
	});

	it("arms the foreground tab from the live stream the status push has not reported yet", () => {
		expect(tabNeedsCloseConfirm(tab("a"), { activeTabId: "a", streaming: true, compacting: false })).toBe(true);
		// …and only the foreground one: a background tab's run arrives as
		// status "running", so the active-tab stream says nothing about it.
		expect(tabNeedsCloseConfirm(tab("b"), { activeTabId: "a", streaming: true, compacting: false })).toBe(false);
	});

	it("leaves settled tabs alone", () => {
		expect(tabNeedsCloseConfirm(tab("a"), idle)).toBe(false);
		expect(tabNeedsCloseConfirm(tab("a", { unreadDone: true }), idle)).toBe(false);
		expect(tabNeedsCloseConfirm(tab("a", { status: "error" }), idle)).toBe(false);
		// A restored tab with no process cannot lose work; ⌘W must close it flat.
		expect(tabNeedsCloseConfirm(tab("a", { status: "asleep" }), idle)).toBe(false);
	});
});

describe("closeActiveTab", () => {
	it("resets the last remaining tab to a blank session instead of closing the window (#112)", async () => {
		useTabsStore.setState({ tabs: [tab("only", { title: "Existing chat" })], activeTabId: "only" });
		useSessionStore.setState({ sessionId: "s1", messageCount: 4, cwd: "/work/only" });

		expect(closeActiveTab()).toBe("reset");
		expect(window.close).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(omp.rpc.newSession).toHaveBeenCalledTimes(1));
		expect(omp.tabs.close).not.toHaveBeenCalled();
		expect(useTabsStore.getState().tabs).toHaveLength(1);
	});

	it("keeps an already blank last tab open without closing the window or churning RPC", () => {
		useTabsStore.setState({ tabs: [tab("only")], activeTabId: "only" });
		useSessionStore.setState({ sessionId: "s-blank", messageCount: 0, cwd: "/work/only" });

		expect(closeActiveTab()).toBe("reset");
		expect(window.close).not.toHaveBeenCalled();
		expect(omp.rpc.newSession).not.toHaveBeenCalled();
		expect(omp.tabs.spawn).not.toHaveBeenCalled();
		expect(useTabsStore.getState().tabs).toHaveLength(1);
	});

	it("arms a running last tab on first ⌘W and replaces it with a blank tab on confirm", async () => {
		useTabsStore.setState({ tabs: [tab("only", { status: "running" })], activeTabId: "only" });

		expect(closeActiveTab()).toBe("armed");
		expect(useUiStore.getState().armedCloseTab).toEqual({ tabId: "only" });
		expect(window.close).not.toHaveBeenCalled();

		expect(closeActiveTab()).toBe("reset");
		expect(window.close).not.toHaveBeenCalled();
		await vi.waitFor(() =>
			expect(omp.tabs.spawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/work/only" })),
		);
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("only"));
		expect(useTabsStore.getState().tabs.map(entry => entry.id)).toEqual(["t9"]);
	});

	it("routes a worktree last tab to the cleanup prompt instead of closing the window", () => {
		useTabsStore.setState({
			tabs: [tab("only", { worktree: { name: "fix", branch: "omp/gui/fix", baseCwd: "/work/base" } })],
			activeTabId: "only",
		});

		expect(closeActiveTab()).toBe("worktree-prompt");
		expect(useUiStore.getState().worktreeClosePrompt).toEqual({ tabId: "only" });
		expect(window.close).not.toHaveBeenCalled();
	});

	it("deduplicates rapid ⌘W presses on an asleep last tab so only one blank tab is spawned", async () => {
		const spawnGate = Promise.withResolvers<{ tabId: string } | null>();
		omp.tabs.spawn.mockImplementation(() => spawnGate.promise);
		useTabsStore.setState({ tabs: [tab("only", { status: "asleep" })], activeTabId: "only" });

		expect(closeActiveTab()).toBe("reset");
		expect(closeActiveTab()).toBe("reset");
		expect(omp.tabs.spawn).toHaveBeenCalledTimes(1);

		spawnGate.resolve({ tabId: "t9" });
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("only"));
		expect(useTabsStore.getState().tabs.map(entry => entry.id)).toEqual(["t9"]);
	});

	it("resets a last tab holding a whitespace draft or in-flight submit", async () => {
		useTabsStore.setState({ tabs: [tab("only")], activeTabId: "only" });
		useSessionStore.setState({ sessionId: "s-blank", messageCount: 0, cwd: "/work/only" });
		useComposerStore.setState({ draft: "   " });

		expect(closeActiveTab()).toBe("reset");
		await vi.waitFor(() => expect(omp.rpc.newSession).toHaveBeenCalledTimes(1));
	});

	it("arms a live tab on the first press and closes it on the second", async () => {
		useTabsStore.setState({ tabs: [tab("a", { status: "running" }), tab("b")], activeTabId: "a" });

		expect(closeActiveTab()).toBe("armed");
		expect(useUiStore.getState().armedCloseTab).toEqual({ tabId: "a" });
		expect(omp.tabs.close).not.toHaveBeenCalled();

		expect(closeActiveTab()).toBe("closed");
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("a"));
		expect(useUiStore.getState().armedCloseTab).toBeNull();
		expect(useTabsStore.getState().tabs.map(entry => entry.id)).toEqual(["b"]);
	});

	it("routes a worktree tab's close to the cleanup prompt instead of dropping the checkout", async () => {
		useTabsStore.setState({
			tabs: [tab("a", { worktree: { name: "fix", branch: "omp/gui/fix", baseCwd: "/work/base" } }), tab("b")],
			activeTabId: "a",
		});

		expect(closeActiveTab()).toBe("worktree-prompt");
		expect(useUiStore.getState().worktreeClosePrompt).toEqual({ tabId: "a" });
		expect(omp.tabs.close).not.toHaveBeenCalled();
		expect(useTabsStore.getState().tabs).toHaveLength(2);
	});

	it("closes an idle tab with no confirm interlude", async () => {
		useTabsStore.setState({ tabs: [tab("a"), tab("b")], activeTabId: "a" });

		expect(closeActiveTab()).toBe("closed");
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("a"));
	});

	it("arms close confirmation when closing the last tab for a workspace with unsaved file drafts", () => {
		const draftId = JSON.stringify(["/work/a", "src/app.ts"]);
		setFileDraft(draftId, { initial: "old", content: "edited", revision: "r1" });
		try {
			useTabsStore.setState({
				tabs: [tab("a", { cwd: "/work/a" }), tab("b", { cwd: "/work/b" })],
				activeTabId: "a",
			});
			expect(closeActiveTab()).toBe("armed");
			expect(useUiStore.getState().armedCloseTab).toEqual({ tabId: "a" });
		} finally {
			useFileDrafts.setState({ drafts: new Map() });
		}
	});

	it("does nothing without an active tab", () => {
		useTabsStore.setState({ tabs: [tab("a")], activeTabId: null });

		expect(closeActiveTab()).toBe("nothing");
		expect(window.close).not.toHaveBeenCalled();
		expect(omp.tabs.close).not.toHaveBeenCalled();
	});
});

describe("performTabClose", () => {
	it("clears a pending arm left on another tab before closing", async () => {
		useTabsStore.setState({ tabs: [tab("a"), tab("b")], activeTabId: "a" });
		useUiStore.getState().armCloseTab("a");

		expect(performTabClose(tab("b"))).toBe("closed");
		expect(useUiStore.getState().armedCloseTab).toBeNull();
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("b"));
	});
});

describe("session folder tab-close safety", () => {
	it("arms a running tab closed from its only folder and kills the sidecar on confirm instead of leaving a zombie", async () => {
		useSessionFolders.setState({
			active: "work",
			folders: [{ id: "work", name: "Work", parentId: DEFAULT_FOLDER, sessions: ["tab:a"] }],
			views: { work: { order: ["tab:a"], focused: "tab:a" } },
			hidden: [],
		});
		useTabsStore.setState({ tabs: [tab("a", { status: "running" })], activeTabId: "a" });

		expect(isTabShownInOtherFolder(tab("a", { status: "running" }))).toBe(false);
		expect(closeActiveTab()).toBe("armed");
		expect(useUiStore.getState().armedCloseTab).toEqual({ tabId: "a" });
		expect(omp.tabs.close).not.toHaveBeenCalled();
		expect(useTabsStore.getState().tabs).toHaveLength(1);

		expect(closeActiveTab()).toBe("closed");
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("a"));
		expect(useTabsStore.getState().tabs).toEqual([]);
	});

	it("opens the worktree cleanup prompt when closing a worktree tab from its only folder", () => {
		const wtTab = tab("wt", { worktree: { name: "fix", branch: "omp/gui/fix", baseCwd: "/work/base" } });
		useSessionFolders.setState({
			active: "work",
			folders: [{ id: "work", name: "Work", parentId: DEFAULT_FOLDER, sessions: ["tab:wt"] }],
			views: { work: { order: ["tab:wt"], focused: "tab:wt" } },
			hidden: [],
		});
		useTabsStore.setState({ tabs: [wtTab], activeTabId: "wt" });

		expect(closeActiveTab()).toBe("worktree-prompt");
		expect(useUiStore.getState().worktreeClosePrompt).toEqual({ tabId: "wt" });
		expect(omp.tabs.close).not.toHaveBeenCalled();
	});

	it("arms a tab with an unsent composer draft when closed from its only folder and closes cleanly on confirm", async () => {
		useSessionFolders.setState({
			active: "work",
			folders: [{ id: "work", name: "Work", parentId: DEFAULT_FOLDER, sessions: ["tab:draft"] }],
			views: { work: { order: ["tab:draft"], focused: "tab:draft" } },
			hidden: [],
		});
		useTabsStore.setState({ tabs: [tab("draft")], activeTabId: "draft" });
		useComposerStore.setState({ draft: "important unsent prompt" });

		expect(closeActiveTab()).toBe("armed");
		expect(omp.tabs.close).not.toHaveBeenCalled();

		expect(closeActiveTab()).toBe("closed");
		await vi.waitFor(() => expect(omp.tabs.close).toHaveBeenCalledWith("draft"));
		expect(useTabsStore.getState().tabs).toEqual([]);
	});

	it("hides a running worktree tab without prompting or killing it when another folder still displays it", async () => {
		const sharedTab = tab("shared", {
			status: "running",
			worktree: { name: "fix", branch: "omp/gui/fix", baseCwd: "/work/base" },
		});
		useSessionFolders.setState({
			active: "work",
			folders: [
				{ id: "work", name: "Work", parentId: DEFAULT_FOLDER, sessions: ["tab:shared"] },
				{ id: "review", name: "Review", parentId: DEFAULT_FOLDER, sessions: ["tab:shared"] },
			],
			views: {
				work: { order: ["tab:shared"], focused: "tab:shared" },
				review: { order: ["tab:shared"], focused: "tab:shared" },
			},
			hidden: [],
		});
		useTabsStore.setState({ tabs: [sharedTab], activeTabId: "shared" });

		expect(isTabShownInOtherFolder(sharedTab)).toBe(true);
		expect(closeActiveTab()).toBe("closed");
		expect(useUiStore.getState().armedCloseTab).toBeNull();
		expect(useUiStore.getState().worktreeClosePrompt).toBeNull();
		await vi.waitFor(() => expect(useSessionFolders.getState().views.work?.order).toEqual([]));
		expect(omp.tabs.close).not.toHaveBeenCalled();
		expect(useTabsStore.getState().tabs.map(entry => entry.id)).toEqual(["shared"]);
	});
});
