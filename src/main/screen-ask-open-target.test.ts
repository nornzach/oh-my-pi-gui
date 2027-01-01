import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_EVENTS } from "../shared/ipc-types";

const { createdWindows, mockPrefsGet, mockPrefsSet } = vi.hoisted(() => {
	return {
		createdWindows: [] as FakeBrowserWindow[],
		mockPrefsGet: vi.fn((_key: string, fallback?: unknown) => fallback),
		mockPrefsSet: vi.fn(),
	};
});

class FakeWebContents extends EventEmitter {
	static nextId = 100;
	readonly id = FakeWebContents.nextId++;
	destroyed = false;
	loading = true;
	readonly sent: Array<{ channel: string; payload: unknown }> = [];

	isDestroyed(): boolean {
		return this.destroyed;
	}

	isLoading(): boolean {
		return this.loading;
	}

	getURL(): string {
		return "file:///renderer/index.html";
	}

	send(channel: string, payload?: unknown): void {
		this.sent.push({ channel, payload });
	}

	setWindowOpenHandler(): void {}
}

class FakeBrowserWindow extends EventEmitter {
	readonly webContents = new FakeWebContents();
	destroyed = false;
	minimized = false;
	visible = true;
	maximized = false;

	constructor() {
		super();
		createdWindows.push(this);
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	isMinimized(): boolean {
		return this.minimized;
	}

	isVisible(): boolean {
		return this.visible;
	}

	isMaximized(): boolean {
		return this.maximized;
	}

	isFocusable(): boolean {
		return true;
	}

	restore(): void {
		this.minimized = false;
	}

	show(): void {
		this.visible = true;
	}

	hide(): void {
		this.visible = false;
	}

	focus(): void {}

	maximize(): void {
		this.maximized = true;
	}

	getBounds(): { x: number; y: number; width: number; height: number } {
		return { x: 0, y: 0, width: 1200, height: 800 };
	}

	loadURL(): Promise<void> {
		return Promise.resolve();
	}

	loadFile(): Promise<void> {
		return Promise.resolve();
	}
}

vi.mock("node:original-fs", () => ({
	statSync: vi.fn(),
}));

vi.mock("electron", () => ({
	app: {
		isPackaged: false,
		getLocale: () => "en-US",
		on: vi.fn(),
		relaunch: vi.fn(),
	},
	BrowserWindow: Object.assign(FakeBrowserWindow, {
		getAllWindows: () => createdWindows.filter(w => !w.destroyed),
		getFocusedWindow: () => createdWindows.find(w => !w.destroyed && w.visible) ?? null,
	}),
	dialog: {
		showMessageBox: vi.fn(),
		showMessageBoxSync: vi.fn(() => 0),
	},
	Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
	nativeTheme: { shouldUseDarkColors: false },
	screen: {
		getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
		getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
		getCursorScreenPoint: () => ({ x: 100, y: 100 }),
		getDisplayNearestPoint: () => ({
			id: 1,
			bounds: { x: 0, y: 0, width: 1920, height: 1080 },
			workArea: { x: 0, y: 0, width: 1920, height: 1080 },
			scaleFactor: 1,
		}),
	},
	desktopCapturer: { getSources: vi.fn(async () => []) },
	shell: { openExternal: vi.fn(async () => {}) },
	systemPreferences: { getMediaAccessStatus: vi.fn(() => "granted") },
}));

vi.mock("./prefs-cache", () => ({
	getSharedStoreCache: () => ({
		get: mockPrefsGet,
		set: mockPrefsSet,
	}),
}));

vi.mock("./app-quit", () => ({
	approveSystemShutdown: vi.fn(),
	confirmCloseWindowWithRunningWork: vi.fn(() => true),
	confirmDiscardFileDrafts: vi.fn(() => true),
	isQuitting: vi.fn(() => false),
	quitRisk: vi.fn(() => ({ workingTabs: 0, totalTabs: 0, workingWindows: 0, runningTasks: 0 })),
	requestQuit: vi.fn(),
}));

vi.mock("./i18n", () => ({
	getMainLanguage: () => "en",
	mainT: (key: string) => key,
}));

vi.mock("./runtime-log", () => ({
	runtimeLogPath: () => "/tmp/runtime.log",
	writeRuntimeLog: vi.fn(),
}));

vi.mock("./quick-launcher", () => ({
	submitQuickLauncherPrompt: vi.fn(),
}));

describe("WindowManager & ScreenAsk cold-start BotOpenTarget queue (W2-14 / W2-15)", () => {
	beforeEach(() => {
		vi.resetModules();
		createdWindows.length = 0;
	});

	it("buffers BOT_OPEN_TARGET on freshly spawned / unmounted windows until consumePendingBotOpenTarget, then delivers live pushes", async () => {
		const { WindowManager } = await import("./window");
		const { openScreenAskTargetInMain } = await import("./screen-ask");
		const wm = new WindowManager();

		let spawnedWin: FakeBrowserWindow | null = null;
		const spawnWindow = () => {
			const win = wm.createWindow({ cwd: "/tmp/project" }) as unknown as FakeBrowserWindow;
			spawnedWin = win;
			return win as never;
		};

		// 1) No window exists yet -> openScreenAskTargetInMain spawns a cold window and queues the target (NOT pushed prematurely).
		openScreenAskTargetInMain(wm, spawnWindow, {
			kind: "bot",
			id: "bot-chief",
			hostMode: "remote",
			hostId: "host-prod",
		});

		expect(spawnedWin).not.toBeNull();
		expect(spawnedWin!.webContents.sent.filter(m => m.channel === IPC_EVENTS.BOT_OPEN_TARGET)).toHaveLength(0);

		// Even after HTML finishes loading (isLoading -> false), React may still not have mounted yet;
		// another openBotTarget call before mount still buffers cleanly instead of dropping.
		spawnedWin!.webContents.loading = false;
		wm.openBotTarget(spawnedWin as never, {
			kind: "group",
			id: "grp-ops",
			hostMode: "local",
		});
		expect(spawnedWin!.webContents.sent.filter(m => m.channel === IPC_EVENTS.BOT_OPEN_TARGET)).toHaveLength(0);

		// 2) React App mounts and calls consumePendingBotOpenTarget(win) -> receives latest queued target once.
		const consumed = wm.consumePendingBotOpenTarget(spawnedWin as never);
		expect(consumed).toEqual({
			kind: "group",
			id: "grp-ops",
			hostMode: "local",
		});
		expect(wm.consumePendingBotOpenTarget(spawnedWin as never)).toBeNull();

		// 3) Now that renderer is mounted and not loading, subsequent openScreenAskTargetInMain pushes directly!
		openScreenAskTargetInMain(wm, spawnWindow, {
			kind: "bot",
			id: "bot-live",
			hostMode: "local",
		});
		const pushed = spawnedWin!.webContents.sent.filter(m => m.channel === IPC_EVENTS.BOT_OPEN_TARGET);
		expect(pushed).toEqual([
			{
				channel: IPC_EVENTS.BOT_OPEN_TARGET,
				payload: { kind: "bot", id: "bot-live", hostMode: "local" },
			},
		]);

		// 4) Main-frame reload resets listener-ready state so targets opened mid-reload buffer again safely.
		spawnedWin!.webContents.emit("did-start-navigation", {}, "file:///renderer/index.html", false, true);
		wm.openBotTarget(spawnedWin as never, { kind: "bot", id: "bot-after-reload", hostMode: "local" });
		expect(spawnedWin!.webContents.sent.filter(m => m.channel === IPC_EVENTS.BOT_OPEN_TARGET)).toHaveLength(1);
		expect(wm.consumePendingBotOpenTarget(spawnedWin as never)).toEqual({
			kind: "bot",
			id: "bot-after-reload",
			hostMode: "local",
		});

		// 5) Zero-arg consumePendingBotOpenTarget() (IPC mount call) marks loaded windows ready even when queue is empty,
		//    and queuePendingBotOpenTarget() buffers targets cleanly for zero-arg consumption.
		const win2 = wm.createWindow({ cwd: "/tmp/project-2" }) as unknown as FakeBrowserWindow;
		win2.webContents.loading = false;
		expect(wm.consumePendingBotOpenTarget()).toBeNull();
		wm.openBotTarget(win2 as never, { kind: "bot", id: "bot-after-zero-arg-mount", hostMode: "local" });
		expect(win2.webContents.sent.filter(m => m.channel === IPC_EVENTS.BOT_OPEN_TARGET)).toEqual([
			{
				channel: IPC_EVENTS.BOT_OPEN_TARGET,
				payload: { kind: "bot", id: "bot-after-zero-arg-mount", hostMode: "local" },
			},
		]);

		wm.queuePendingBotOpenTarget({ kind: "bot", id: "bot-queued-from-notify", hostMode: "remote", hostId: "h-1" });
		expect(wm.consumePendingBotOpenTarget()).toEqual({
			kind: "bot",
			id: "bot-queued-from-notify",
			hostMode: "remote",
			hostId: "h-1",
		});
		expect(wm.consumePendingBotOpenTarget()).toBeNull();
	});
});
