import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteSessionRuntime } from "../stores/session-runtime-context";
import { createTabRuntime } from "../stores/tab-runtime";
import { useTabsStore } from "../stores/tabs";
import { useToastStore } from "../stores/toast";
import { addWorkspaceDirectory, removeWorkspaceDirectory } from "./workspace-dirs";

afterEach(() => {
	deleteSessionRuntime("tab-a");
	deleteSessionRuntime("tab-b");
	deleteSessionRuntime("tab-gone");
	useTabsStore.setState({ tabs: [], activeTabId: null, bundles: new Map() });
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("workspace-dirs tab-scoped RPC", () => {
	it("routes addWorkspaceDirectory and removeWorkspaceDirectory through the origin tab runtime", async () => {
		const globalAdd = vi.fn(async () => ({ success: true, data: { directories: [] } }));
		const globalRemove = vi.fn(async () => ({ success: true, data: { directories: [] } }));
		const commandForTab = vi.fn(async (tabId: string, cmd: { type: string; path: string }) => ({
			success: true,
			data: {
				directories: cmd.type === "add_directory" ? [{ path: cmd.path, primary: false, tabId }] : [],
			},
		}));
		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				rpc: {
					addDirectory: globalAdd,
					removeDirectory: globalRemove,
					commandForTab,
				},
			},
		};

		createTabRuntime("tab-a");
		createTabRuntime("tab-b");
		useTabsStore.setState({
			tabs: [
				{ id: "tab-a", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "tab-b", cwd: "/b", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: "tab-b",
			bundles: new Map(),
		});

		// Explicitly targeting tab-a while tab-b is active must send commands to tab-a, never global RPC.
		const added = await addWorkspaceDirectory("/extra", "tab-a");
		expect(added).toHaveLength(1);
		expect(commandForTab).toHaveBeenCalledWith("tab-a", { type: "add_directory", path: "/extra" }, undefined);
		expect(globalAdd).not.toHaveBeenCalled();

		const removed = await removeWorkspaceDirectory("/extra", "tab-a");
		expect(removed).toEqual([]);
		expect(commandForTab).toHaveBeenCalledWith("tab-a", { type: "remove_directory", path: "/extra" }, undefined);
		expect(globalRemove).not.toHaveBeenCalled();
	});

	it("returns null without invoking global RPC when the origin tab runtime has been detached", async () => {
		const globalAdd = vi.fn(async () => ({ success: true, data: { directories: [] } }));
		const commandForTab = vi.fn(async () => ({ success: true, data: { directories: [] } }));
		(globalThis as unknown as Record<string, unknown>).window = {
			omp: {
				rpc: {
					addDirectory: globalAdd,
					removeDirectory: vi.fn(async () => ({ success: true })),
					commandForTab,
				},
			},
		};

		createTabRuntime("tab-gone");
		deleteSessionRuntime("tab-gone");

		expect(await addWorkspaceDirectory("/extra", "tab-gone")).toBeNull();
		expect(await removeWorkspaceDirectory("/extra", "tab-gone")).toBeNull();
		expect(globalAdd).not.toHaveBeenCalled();
		expect(commandForTab).not.toHaveBeenCalled();
	});
});
