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

	it("W2-17: checks runningTasks() before destroying the last window when closing will quit the app", async () => {
		const { confirmCloseWindowWithRunningWork, installQuitGuard, isQuitting } = await import("./app-quit");
		const teardown = vi.fn();
		installQuitGuard(
			() => [],
			teardown,
			() => 2,
		);

		const fakeWin = {
			isDestroyed: () => false,
			isMinimized: () => false,
			isVisible: () => true,
			restore: vi.fn(),
			show: vi.fn(),
			focus: vi.fn(),
			webContents: { id: 22 },
		};

		// 1) Closing a secondary window (or macOS window) does NOT quit the app -> no prompt for background tasks.
		expect(confirmCloseWindowWithRunningWork(fakeWin as never, { willQuitAppOnClose: false })).toBe(true);
		expect(showMessageBoxSyncMock).not.toHaveBeenCalled();

		// 2) Closing the last window on Windows/Linux (closeToTray: false) with active local bots/tasks
		//    prompts BEFORE destroying the window; choosing "Keep working" keeps the window open!
		showMessageBoxSyncMock.mockReturnValueOnce(1);
		expect(confirmCloseWindowWithRunningWork(fakeWin as never, { willQuitAppOnClose: true })).toBe(false);
		expect(showMessageBoxSyncMock).toHaveBeenCalledTimes(1);
		expect(isQuitting()).toBe(false);
		expect(quitMock).not.toHaveBeenCalled();

		// 3) Choosing "Quit anyway" approves the quit latch, schedules app.quit(), and avoids a duplicate before-quit modal.
		showMessageBoxSyncMock.mockReturnValueOnce(0);
		expect(confirmCloseWindowWithRunningWork(fakeWin as never, { willQuitAppOnClose: true })).toBe(true);
		expect(isQuitting()).toBe(true);
		await new Promise(resolve => setImmediate(resolve));
		expect(quitMock).toHaveBeenCalledTimes(1);

		const preventDefault = vi.fn();
		emitApp("before-quit", { preventDefault });
		expect(preventDefault).not.toHaveBeenCalled();
		expect(showMessageBoxMock).not.toHaveBeenCalled();
		expect(teardown).toHaveBeenCalledTimes(1);
	});
});
