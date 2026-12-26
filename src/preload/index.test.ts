import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_COMMANDS, IPC_EVENTS, type OmpApi } from "../shared/ipc-types";

const { exposeInMainWorldMock, ipcRendererMock, ipcListeners, emitIpc } = vi.hoisted(() => {
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	return {
		ipcListeners: listeners,
		emitIpc: (channel: string, ...args: unknown[]) => {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(...args);
		},
		exposeInMainWorldMock: vi.fn(),
		ipcRendererMock: {
			invoke: vi.fn(),
			send: vi.fn(),
			sendSync: vi.fn(),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				let set = listeners.get(channel);
				if (!set) {
					set = new Set();
					listeners.set(channel, set);
				}
				set.add(listener);
			}),
			removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.get(channel)?.delete(listener);
			}),
		},
	};
});

vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: exposeInMainWorldMock },
	ipcRenderer: ipcRendererMock,
	webUtils: { getPathForFile: vi.fn((file: { path?: string }) => file.path ?? "") },
}));

let api: OmpApi;

beforeEach(async () => {
	vi.resetModules();
	ipcListeners.clear();
	exposeInMainWorldMock.mockClear();
	ipcRendererMock.invoke.mockReset();
	ipcRendererMock.send.mockReset();
	ipcRendererMock.sendSync.mockReset();
	ipcRendererMock.on.mockClear();
	ipcRendererMock.removeListener.mockClear();

	await import("./index");
	const call = exposeInMainWorldMock.mock.calls.find(([key]) => key === "omp");
	api = call?.[1] as OmpApi;
});

afterEach(() => {
	ipcListeners.clear();
});

describe("preload OmpApi", () => {
	it("does not invoke onDeepLink callback after unsubscribe while DEEP_LINK_CONSUME is in flight", async () => {
		const deferred = Promise.withResolvers<Array<{ action: "new-session" }>>();
		ipcRendererMock.invoke.mockImplementationOnce(() => deferred.promise);

		const received: unknown[] = [];
		const unsubscribe = api.events.onDeepLink(link => received.push(link));
		unsubscribe();

		deferred.resolve([{ action: "new-session" }]);
		await Promise.resolve();
		await Promise.resolve();

		expect(received).toEqual([]);
		expect(ipcRendererMock.removeListener).toHaveBeenCalledWith(IPC_EVENTS.DEEP_LINK, expect.any(Function));
	});

	it("isolates throwing onDeepLink callbacks and DEEP_LINK_CONSUME rejections via runtime report", async () => {
		ipcRendererMock.invoke.mockResolvedValueOnce([
			{ action: "new-session" },
			{ action: "switch-session", sessionId: "s1" },
		]);

		const seen: string[] = [];
		const unsub = api.events.onDeepLink(link => {
			if (link.action === "new-session") throw new Error("boom");
			seen.push(link.sessionId);
		});

		await vi.waitFor(() => {
			expect(seen).toEqual(["s1"]);
		});
		expect(ipcRendererMock.send).toHaveBeenCalledWith(
			IPC_COMMANDS.RUNTIME_ERROR_REPORT,
			expect.objectContaining({ source: "preload", message: expect.stringContaining("boom") }),
		);
		unsub();
	});

	it("guards out-of-order tabs.setActive resolutions with monotonic sequence and clears closed active tab", async () => {
		const first = Promise.withResolvers<boolean>();
		const second = Promise.withResolvers<boolean>();
		ipcRendererMock.invoke.mockImplementation((channel: string, payload?: { tabId?: string }) => {
			if (channel === IPC_COMMANDS.SET_ACTIVE_TAB && payload?.tabId === "tab-1") return first.promise;
			if (channel === IPC_COMMANDS.SET_ACTIVE_TAB && payload?.tabId === "tab-2") return second.promise;
			if (channel === IPC_COMMANDS.CLOSE_TAB) return Promise.resolve(true);
			return Promise.resolve(false);
		});

		const p1 = api.tabs.setActive("tab-1");
		const p2 = api.tabs.setActive("tab-2");

		// Newer tab-2 finishes first, older tab-1 finishes second — tab-2 must win.
		second.resolve(true);
		await p2;
		first.resolve(true);
		await p1;

		const batches: unknown[] = [];
		const unsub = api.events.onBatch(events => batches.push(events));
		emitIpc(IPC_EVENTS.EVENTS_BATCH, {}, { tabId: "tab-1", payload: [{ type: "agent_start" }] });
		emitIpc(IPC_EVENTS.EVENTS_BATCH, {}, { tabId: "tab-2", payload: [{ type: "agent_end" }] });
		expect(batches).toEqual([[{ type: "agent_end" }]]);

		// Closing the active tab clears the active filter.
		await api.tabs.close("tab-2");
		emitIpc(IPC_EVENTS.EVENTS_BATCH, {}, { tabId: "tab-3", payload: [{ type: "turn_start" }] });
		expect(batches).toEqual([[{ type: "agent_end" }], [{ type: "turn_start" }]]);
		unsub();
	});

	it("catches rejections on void-returning ui and notify invokes without unhandled rejections", async () => {
		ipcRendererMock.invoke.mockRejectedValue(new Error("ipc failed"));

		api.ui.respondExtensionUi({ type: "extension_ui_response", id: "r1", cancelled: true });
		api.ui.sendHostToolResult({ type: "host_tool_result", id: "t1", result: { content: [] } });
		api.ui.sendHostToolUpdate({ type: "host_tool_update", id: "t2", partialResult: { content: [] } });
		api.ui.sendHostUriResult({ type: "host_uri_result", id: "u1", error: "nope" });
		api.system.notify("Title", "Body");

		await vi.waitFor(() => {
			expect(ipcRendererMock.send).toHaveBeenCalledTimes(5);
		});
	});

	it("reports unsaved file drafts via synchronous ipcRenderer.sendSync before a native close can run", () => {
		api.app.setUnsavedFiles(true);
		api.app.setUnsavedFiles(false);

		expect(ipcRendererMock.send).not.toHaveBeenCalled();
		expect(ipcRendererMock.sendSync).toHaveBeenNthCalledWith(1, IPC_COMMANDS.APP_FILE_DRAFTS, true);
		expect(ipcRendererMock.sendSync).toHaveBeenNthCalledWith(2, IPC_COMMANDS.APP_FILE_DRAFTS, false);
	});
});
