import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	appListeners,
	emitApp,
	quitMock,
	showMessageBoxMock,
	showMessageBoxSyncMock,
	getAllWindowsMock,
	getFocusedWindowMock,
} = vi.hoisted(() => {
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	return {
		appListeners: listeners,
		emitApp: (event: string, ...args: unknown[]) => {
			for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
		},
		quitMock: vi.fn(),
		showMessageBoxMock: vi.fn(),
		showMessageBoxSyncMock: vi.fn(() => 1),
		getAllWindowsMock: vi.fn(() => []),
		getFocusedWindowMock: vi.fn(() => null),
	};
});

vi.mock("electron", () => ({
	app: {
		on: (event: string, listener: (...args: unknown[]) => void) => {
			let set = appListeners.get(event);
			if (!set) {
				set = new Set();
				appListeners.set(event, set);
			}
			set.add(listener);
		},
		quit: quitMock,
		getLocale: () => "en-US",
	},
	BrowserWindow: {
		getAllWindows: getAllWindowsMock,
		getFocusedWindow: getFocusedWindowMock,
	},
	dialog: {
		showMessageBox: showMessageBoxMock,
		showMessageBoxSync: showMessageBoxSyncMock,
	},
}));

vi.mock("./i18n", () => ({
	getMainLanguage: () => "en",
	mainT: (key: string) => key,
}));

vi.mock("./quick-launcher", () => ({
	isQuickLauncherWindow: () => false,
}));

vi.mock("./screen-ask", () => ({
	isScreenAskWindow: () => false,
}));

describe("app-quit lifecycle guards", () => {
	beforeEach(() => {
		vi.resetModules();
		appListeners.clear();
		quitMock.mockClear();
		showMessageBoxMock.mockReset();
		showMessageBoxSyncMock.mockReset();
		showMessageBoxSyncMock.mockReturnValue(1);
		getAllWindowsMock.mockReturnValue([]);
		getFocusedWindowMock.mockReturnValue(null);
	});

	it("blocks closing a working window while another quit confirmation modal is open", async () => {
		const { confirmCloseWindowWithRunningWork, installQuitGuard } = await import("./app-quit");
		const deferred = Promise.withResolvers<{ response: number }>();
		showMessageBoxMock.mockImplementationOnce(() => deferred.promise);

		const teardown = vi.fn();
		installQuitGuard(
			() => [{ windowId: 10, tabId: "tab-1", inFlight: true }],
			teardown,
			() => 0,
		);

		const preventDefault = vi.fn();
		emitApp("before-quit", { preventDefault });
		expect(preventDefault).toHaveBeenCalledOnce();
		expect(showMessageBoxMock).toHaveBeenCalledOnce();

		// While the quit confirmation modal is active (`asking === true`), closing the window must NOT bypass confirmation.
		const fakeWin = {
			isDestroyed: () => false,
			isMinimized: () => false,
			isVisible: () => true,
			restore: vi.fn(),
			show: vi.fn(),
			focus: vi.fn(),
			webContents: { id: 10 },
		};
		expect(confirmCloseWindowWithRunningWork(fakeWin as never)).toBe(false);

		// Cancel the quit modal; now the window-close confirmation can prompt normally.
		deferred.resolve({ response: 1 });
		await Promise.resolve();
		await Promise.resolve();
		showMessageBoxSyncMock.mockReturnValueOnce(0);
		expect(confirmCloseWindowWithRunningWork(fakeWin as never)).toBe(true);
	});

	it("coalesces repeated idle before-quit events into a single quit request", async () => {
		const { installQuitGuard } = await import("./app-quit");
		installQuitGuard(
			() => [],
			vi.fn(),
			() => 0,
		);

		emitApp("before-quit", { preventDefault: vi.fn() });
		emitApp("before-quit", { preventDefault: vi.fn() });

		await new Promise(resolve => setImmediate(resolve));
		expect(quitMock).toHaveBeenCalledTimes(1);
	});
});
