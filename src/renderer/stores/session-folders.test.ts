import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FOLDER, mergePersistedFolderData, useSessionFolders } from "./session-folders";
import { useTabsStore } from "./tabs";

afterEach(() => {
	useTabsStore.getState().reset();
	useSessionFolders.setState({ active: DEFAULT_FOLDER, folders: [], views: {}, hidden: [] });
});

describe("session-folders & tabs robustness", () => {
	it("handles malformed persisted folder state without throwing", () => {
		const current = useSessionFolders.getState();
		const merged = mergePersistedFolderData({ active: "missing", folders: null, views: "bad", hidden: 123 }, current);
		expect(merged.active).toBe(DEFAULT_FOLDER);
		expect(Array.isArray(merged.folders)).toBe(true);
		expect(Array.isArray(merged.hidden)).toBe(true);
	});

	it("clamps NaN split ratio safely to 0.5 instead of corrupting layout", () => {
		const setView = vi.fn(async () => true);
		(globalThis as Record<string, unknown>).window = { omp: { tabs: { setView } } };
		const split = { axis: "columns" as const, firstTabId: "t1", secondTabId: "t2", ratio: 0.5 };
		useTabsStore.setState({
			tabs: [
				{ id: "t1", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "t2", cwd: "/b", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: "t1",
			groups: [split],
			split,
		});

		useTabsStore.getState().setSplitRatio(Number.NaN);
		expect(useTabsStore.getState().split?.ratio).toBe(0.5);
	});

	it("drops late TAB_STATUS pushes for a tab that is currently closing", async () => {
		const closeDeferred = Promise.withResolvers<boolean>();
		(globalThis as Record<string, unknown>).window = {
			omp: {
				tabs: {
					setActive: vi.fn(() => closeDeferred.promise),
					setView: vi.fn(() => closeDeferred.promise),
					close: vi.fn(async () => true),
				},
			},
		};
		useTabsStore.setState({
			tabs: [
				{ id: "t1", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "t2", cwd: "/b", status: "running", kind: "agent", unreadDone: false },
			],
			activeTabId: "t2",
		});

		const closing = useTabsStore.getState().closeTab("t2");
		// While t2 is awaiting neighbor switch, a late TAB_STATUS arrives for t2: must be ignored.
		useTabsStore.getState().applyTabStatus({
			tabId: "t2",
			cwd: "/b",
			kind: "agent",
			status: "ready",
			title: "Late update",
		});
		expect(useTabsStore.getState().tabs.find(t => t.id === "t2")?.title).toBeUndefined();

		closeDeferred.resolve(true);
		await closing;
		expect(useTabsStore.getState().tabs.map(t => t.id)).toEqual(["t1"]);
	});
});
