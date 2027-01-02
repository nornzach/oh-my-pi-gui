import { EventEmitter } from "node:events";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { BOT_IPC_CONTRACT } from "../shared/bot-ipc-contract";
import { IPC_COMMANDS, IPC_EVENTS } from "../shared/ipc-types";

const {
	handleMap,
	onMap,
	appQuitMock,
	openExternalMock,
	showSaveDialogMock,
	showOpenDialogMock,
	menuPopupMock,
	fromWebContentsMock,
	getAllWindowsMock,
	runtimeLogPathMock,
	createdNotifications,
} = vi.hoisted(() => ({
	handleMap: new Map<string, (...args: unknown[]) => unknown>(),
	onMap: new Map<string, (...args: unknown[]) => unknown>(),
	appQuitMock: vi.fn(),
	openExternalMock: vi.fn(async () => {}),
	showSaveDialogMock: vi.fn(),
	showOpenDialogMock: vi.fn(),
	menuPopupMock: vi.fn(),
	fromWebContentsMock: vi.fn(),
	getAllWindowsMock: vi.fn<() => unknown[]>(() => []),
	runtimeLogPathMock: vi.fn(() => ""),
	createdNotifications: [] as Array<{
		options: unknown;
		listeners: Map<string, Array<() => void>>;
		emitClick: () => void;
	}>,
}));

vi.mock("electron", () => {
	class MockNotification {
		static isSupported = () => true;
		readonly listeners = new Map<string, Array<() => void>>();
		on = vi.fn((event: string, listener: () => void) => {
			const list = this.listeners.get(event) ?? [];
			list.push(listener);
			this.listeners.set(event, list);
		});
		show = vi.fn();
		constructor(options?: unknown) {
			createdNotifications.push({
				options,
				listeners: this.listeners,
				emitClick: () => {
					for (const cb of this.listeners.get("click") ?? []) cb();
				},
			});
		}
	}
	return {
		app: {
			on: vi.fn(),
			quit: appQuitMock,
			getPath: () => "/tmp",
			getVersion: () => "0.0.0-test",
			getLocale: () => "en-US",
			relaunch: vi.fn(),
		},
		BrowserWindow: {
			fromWebContents: fromWebContentsMock,
			getAllWindows: getAllWindowsMock,
		},
		clipboard: { readText: () => "" },
		dialog: { showSaveDialog: showSaveDialogMock, showOpenDialog: showOpenDialogMock },
		session: { fromPartition: vi.fn() },
		ipcMain: {
			handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
				handleMap.set(channel, handler);
			},
			on: (channel: string, handler: (...args: unknown[]) => unknown) => {
				onMap.set(channel, handler);
			},
		},
		Menu: { getApplicationMenu: () => ({ popup: menuPopupMock }) },
		Notification: MockNotification,
		net: { fetch: vi.fn() },
		protocol: { handle: vi.fn() },
		safeStorage: { isEncryptionAvailable: () => false },
		shell: { openExternal: openExternalMock, openPath: vi.fn(), showItemInFolder: vi.fn(), trashItem: vi.fn() },
	};
});

vi.mock("electron-store", () => ({
	default: class MockStore {
		store: Record<string, unknown> = {};
		get(key: string) {
			return this.store[key];
		}
		set(key: string, value: unknown) {
			this.store[key] = value;
		}
		delete(key: string) {
			delete this.store[key];
		}
	},
}));

vi.mock("./runtime-log", () => ({
	runtimeLogPath: runtimeLogPathMock,
	writeRuntimeLog: vi.fn(),
}));

vi.mock("./updater", () => ({
	appVersion: () => "0.0.0-test",
}));

import { parseSafeExternalHttpUrl, registerIpcHandlers } from "./ipc";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

interface MockSender extends EventEmitter {
	id: number;
	mainFrame: Record<string, never>;
	isDestroyed: () => boolean;
	send: Mock;
	destroyNow: () => void;
}

interface MockWindow {
	webContents: MockSender;
	isDestroyed: () => boolean;
	isVisible: () => boolean;
	isMinimized: () => boolean;
	isFullScreen: () => boolean;
	destroyNow: () => void;
}

function makeSender(id = 1): MockSender {
	const emitter = new EventEmitter();
	let destroyed = false;
	return Object.assign(emitter, {
		id,
		mainFrame: {},
		isDestroyed: () => destroyed,
		send: vi.fn(),
		destroyNow: () => {
			destroyed = true;
			emitter.emit("destroyed");
		},
	});
}

function makeWindow(sender: MockSender): MockWindow {
	let destroyed = false;
	return {
		webContents: sender,
		isDestroyed: () => destroyed,
		isVisible: () => !destroyed,
		isMinimized: () => false,
		isFullScreen: () => false,
		destroyNow: () => {
			destroyed = true;
			sender.destroyNow();
		},
	};
}

let workspaceDir: string;
let sessionsDir: string;
let runtimeLogFile: string;
let sender: MockSender;
let win: MockWindow;

beforeEach(async () => {
	handleMap.clear();
	onMap.clear();
	appQuitMock.mockClear();
	openExternalMock.mockClear();
	showSaveDialogMock.mockReset();
	showOpenDialogMock.mockReset();
	menuPopupMock.mockClear();
	fromWebContentsMock.mockReset();
	getAllWindowsMock.mockReturnValue([]);

	workspaceDir = await makeTempDir("omp-ipc-ws-");
	sessionsDir = await makeTempDir("omp-ipc-sessions-");
	runtimeLogFile = path.join(workspaceDir, "runtime.jsonl");
	runtimeLogPathMock.mockReturnValue(runtimeLogFile);

	sender = makeSender(7);
	win = makeWindow(sender);
	fromWebContentsMock.mockImplementation((wc: unknown) => (wc === sender ? win : null));

	const deps = {
		sidecarPool: {
			sidecarForWindow: () => null,
			sidecarForTab: () => null,
			tabForSidecar: () => null,
			activeTabForWindow: () => null,
			refreshSpare: vi.fn(),
			hostToolExecutor: null,
		},
		browserHost: {
			state: vi.fn(),
			open: vi.fn(),
			action: vi.fn(),
			setViewport: vi.fn(),
			capture: vi.fn(),
			setAppShortcuts: vi.fn(),
		},
		sessionIndex: {
			sessionsDir,
			onChange: null,
			list: vi.fn(async () => []),
		},
		statsClient: { port: 0, fetch: vi.fn() },
		statsRestart: () => "exhausted" as const,
		logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
		memoryWatcher: { onChange: null, onError: null },
		customThemesWatcher: { onChange: null, dir: path.join(workspaceDir, "themes") },
		conversationIndex: null,
		windowManager: {
			recordFor: () => ({ cwd: workspaceDir }),
			subscribeWindowClosed: vi.fn(),
			getAllWindows: () => [win],
			getTargetWindow: () => win,
			setRunProgress: vi.fn(),
			setCaptionColors: vi.fn(),
			setRecordCwd: vi.fn(),
		},
		benchmarkBinaryPath: process.execPath,
		benchmarkEnv: async () => process.env,
		proxyWarnings: async () => [],
		spawnWindow: vi.fn(() => null),
		initialCwd: () => workspaceDir,
		schedulerHost: null,
	};

	registerIpcHandlers(deps as never);
});

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fsp.rm(dir, { recursive: true, force: true });
	}
});

describe("parseSafeExternalHttpUrl", () => {
	it("accepts valid http/https URLs and rejects unsafe schemes or control characters", () => {
		expect(parseSafeExternalHttpUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
		expect(parseSafeExternalHttpUrl("HTTP://example.com/path")).toBe("http://example.com/path");
		expect(parseSafeExternalHttpUrl("file:///etc/passwd")).toBeNull();
		expect(parseSafeExternalHttpUrl("javascript:alert(1)")).toBeNull();
		expect(parseSafeExternalHttpUrl("https://example.com/\nfoo")).toBeNull();
		expect(parseSafeExternalHttpUrl("not a url")).toBeNull();
		expect(parseSafeExternalHttpUrl(null)).toBeNull();
	});
});

describe("registerIpcHandlers security & lifecycle fixes", () => {
	it("routes APP_QUIT through app.quit() instead of bypassing the quit guard", () => {
		const handler = onMap.get(IPC_COMMANDS.APP_QUIT);
		expect(handler).toBeDefined();
		handler?.({ sender });
		expect(appQuitMock).toHaveBeenCalledOnce();
	});

	it("aborts an active benchmark and rejects cleanly when event.sender is destroyed mid-run", async () => {
		// Create a fake binary script that sleeps until SIGTERM.
		const benchScript = path.join(workspaceDir, "fake-bench.mjs");
		await fsp.writeFile(benchScript, "setInterval(() => {}, 1000);\n", "utf8");

		// Re-register with the fake script invoked via a tiny shell wrapper.
		const wrapper = path.join(workspaceDir, "fake-bench.sh");
		await fsp.writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${benchScript}"\n`, "utf8");
		await fsp.chmod(wrapper, 0o755);

		handleMap.clear();
		onMap.clear();
		const envDeferred = Promise.withResolvers<NodeJS.ProcessEnv>();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: wrapper,
			benchmarkEnv: () => envDeferred.promise,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
		} as never);

		const benchRun = handleMap.get(IPC_COMMANDS.BENCH_RUN)!;
		const options = { models: ["openai/gpt-4o"], profile: "mix", runs: 1, parallel: 1 };

		// Start first run; concurrent second run must be refused immediately even while benchmarkEnv is pending.
		const runPromise = benchRun({ sender }, options) as Promise<{ success: boolean; error?: string }>;
		const concurrent = (await benchRun({ sender }, options)) as { success: boolean; error?: string };
		expect(concurrent).toEqual({ success: false, error: "A benchmark is already running" });

		// Resolve env so child spawns, then destroy sender -> child must be aborted promptly.
		envDeferred.resolve(process.env);
		await new Promise(resolve => setTimeout(resolve, 60));
		sender.destroyNow();

		const outcome = await runPromise;
		expect(outcome.success).toBe(false);
		expect(outcome.error).toMatch(/cancelled|closed/i);
	});

	it("validates URLs in SYSTEM_OPEN_EXTERNAL before calling shell.openExternal", async () => {
		const handler = handleMap.get(IPC_COMMANDS.SYSTEM_OPEN_EXTERNAL)!;
		await handler({ sender }, "file:///etc/passwd");
		await handler({ sender }, "https://example.com/\r\nbar");
		expect(openExternalMock).not.toHaveBeenCalled();

		await handler({ sender }, "HTTPS://Example.com/docs");
		expect(openExternalMock).toHaveBeenCalledWith("https://example.com/docs");
	});

	it("blocks RECORDER_SAVE to arbitrary paths and allows only save-dialog-approved paths once", async () => {
		const saveDialog = handleMap.get(IPC_COMMANDS.SYSTEM_SAVE_DIALOG)!;
		const recorderSave = handleMap.get(IPC_COMMANDS.RECORDER_SAVE)!;
		const target = path.join(workspaceDir, "clip.webm");

		// Unapproved path is refused.
		const denied = (await recorderSave({ sender }, { path: target, data: new ArrayBuffer(4) })) as {
			ok: boolean;
			error?: string;
		};
		expect(denied.ok).toBe(false);
		await expect(fsp.stat(target)).rejects.toThrow();

		// Approve via save dialog, then save succeeds once (supports Uint8Array too).
		showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: target });
		expect(await saveDialog({ sender }, "clip.webm")).toBe(target);
		const saved = (await recorderSave({ sender }, { path: target, data: new Uint8Array([1, 2, 3, 4]) })) as {
			ok: boolean;
		};
		expect(saved.ok).toBe(true);
		expect(Buffer.from(await fsp.readFile(target))).toEqual(Buffer.from([1, 2, 3, 4]));

		// Second write to the consumed path is refused.
		const replay = (await recorderSave({ sender }, { path: target, data: new ArrayBuffer(2) })) as {
			ok: boolean;
		};
		expect(replay.ok).toBe(false);
	});

	it("blocks symlink escapes in FS_LIST and FS_READ_PLAN", async () => {
		const outside = await makeTempDir("omp-ipc-outside-");
		await fsp.writeFile(path.join(outside, "secret.txt"), "top-secret", "utf8");
		await fsp.symlink(outside, path.join(workspaceDir, "escape-dir"));
		await fsp.symlink(path.join(outside, "secret.txt"), path.join(workspaceDir, "escape-plan.md"));

		const fsList = handleMap.get(IPC_COMMANDS.FS_LIST)!;
		const listRes = (await fsList({ sender }, { path: "escape-dir" })) as { ok: boolean; error?: string };
		expect(listRes.ok).toBe(false);
		expect(listRes.error).toContain("escapes");

		const fsReadPlan = handleMap.get(IPC_COMMANDS.FS_READ_PLAN)!;
		const planRes = (await fsReadPlan(
			{ sender },
			{ fsPath: path.join(workspaceDir, "escape-plan.md"), localRoot: null },
		)) as { ok: boolean; error?: string };
		expect(planRes.ok).toBe(false);
		expect(planRes.error).toContain("escapes");
	});

	it("prevents fractional maxLines in RUNTIME_LOG_TAIL from returning all log lines", async () => {
		const lines = Array.from({ length: 30 }, (_, i) => `{"message":"line-${i}"}`).join("\n");
		await fsp.writeFile(runtimeLogFile, `${lines}\n`, "utf8");

		const tail = handleMap.get(IPC_COMMANDS.RUNTIME_LOG_TAIL)!;
		const fractional = (await tail({ sender }, 0.5)) as string[];
		expect(fractional).toHaveLength(20);
		const capped = (await tail({ sender }, 5)) as string[];
		expect(capped).toHaveLength(5);
	});

	it("guards malformed payloads in WINDOW_APP_MENU, RPC_COMMAND, and PREFS_SET without throwing", async () => {
		const appMenu = onMap.get(IPC_EVENTS.WINDOW_APP_MENU)!;
		expect(() => appMenu({ sender }, null)).not.toThrow();
		expect(() => appMenu({ sender }, { x: Number.NaN, y: 10 })).not.toThrow();
		expect(menuPopupMock).not.toHaveBeenCalled();

		const rpcCmd = handleMap.get(IPC_COMMANDS.RPC_COMMAND)!;
		expect(await rpcCmd({ sender }, null)).toMatchObject({ success: false, error: "Invalid RPC payload" });

		const prefsSet = handleMap.get(IPC_COMMANDS.PREFS_SET)!;
		expect(() => prefsSet({ sender }, { key: "", value: 1 })).toThrow("Invalid preference key");
	});

	it("acknowledges APP_FILE_DRAFTS synchronously via event.returnValue = null", () => {
		const handler = onMap.get(IPC_COMMANDS.APP_FILE_DRAFTS);
		expect(handler).toBeDefined();
		const syncEvent: { sender: MockSender; senderFrame: Record<string, never>; returnValue?: unknown } = {
			sender,
			senderFrame: sender.mainFrame,
		};
		handler?.(syncEvent, true);
		expect(syncEvent.returnValue).toBeNull();
	});

	it("touches activity on STATS_URL/STATS_FETCH and revives STATS_FETCH if server stopped mid-request", async () => {
		const statsClient = { port: 44123, fetch: vi.fn() };
		const statsRestart = vi.fn(() => "scheduled" as const);
		const statsTouch = vi.fn();

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient,
			statsRestart,
			statsTouch,
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
		} as never);

		const statsUrl = handleMap.get(IPC_COMMANDS.STATS_URL)!;
		const statsFetch = handleMap.get(IPC_COMMANDS.STATS_FETCH)!;

		expect(await statsUrl({ sender })).toEqual({ url: "http://127.0.0.1:44123" });
		expect(statsTouch).toHaveBeenCalledTimes(1);

		// Simulate idle shutdown racing mid-request: port resets to 0 before fetch rejects.
		statsClient.fetch.mockImplementationOnce(async () => {
			statsClient.port = 0;
			throw new Error("ECONNREFUSED");
		});
		const midStop = await statsFetch({ sender }, { path: "/api/stats/models" });
		expect(statsTouch).toHaveBeenCalledTimes(2);
		expect(statsRestart).toHaveBeenCalledTimes(1);
		expect(midStop).toMatchObject({ unavailable: true });

		// A normal error while the server is still listening is NOT treated as unavailable.
		statsClient.port = 44123;
		statsClient.fetch.mockRejectedValueOnce(new Error("HTTP 500"));
		const realErr = await statsFetch({ sender }, { path: "/api/stats/models" });
		expect(statsRestart).toHaveBeenCalledTimes(1);
		expect(realErr).toEqual({ error: "HTTP 500", unavailable: false });
	});

	it("syncs adoptSessionCwd, noteSessionFile, and windowManager cwd on successful move_session", async () => {
		const adoptSessionCwd = vi.fn(() => true);
		const noteSessionFile = vi.fn();
		const setRecordCwd = vi.fn();
		const sidecarCommand = vi.fn(async () => ({
			type: "response",
			command: "move_session",
			success: true,
			data: { cwd: "/moved/project", sessionFile: "/sessions/moved.jsonl", sessionId: "sess-1" },
		}));
		const fakeSidecar = { status: "ready", cwd: workspaceDir, rpcClient: { command: sidecarCommand } };

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => fakeSidecar,
				sidecarForTab: () => fakeSidecar,
				tabForSidecar: () => ({ tabId: "tab-1", kind: "agent", sessionFile: null }),
				activeTabForWindow: () => "tab-1",
				adoptSessionCwd,
				noteSessionFile,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
				setRecordCwd,
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
		} as never);

		const rpcCmd = handleMap.get(IPC_COMMANDS.RPC_COMMAND)!;
		const res = await rpcCmd({ sender }, { command: { type: "move_session", path: "/moved/project" } });
		expect(res).toMatchObject({ success: true });
		expect(adoptSessionCwd).toHaveBeenCalledWith("tab-1", "/moved/project");
		expect(noteSessionFile).toHaveBeenCalledWith("tab-1", "/sessions/moved.jsonl", "sess-1");
		expect(setRecordCwd).toHaveBeenCalledWith(win, "/moved/project");
	});

	it("passes timeoutForCommand into localBots.runSidecarCommand for stateless RPC fallback", async () => {
		const runSidecarCommand = vi.fn(async () => ({
			type: "response",
			command: "synthesize_speech",
			success: true,
			data: {},
		}));

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			localBots: { runSidecarCommand },
		} as never);

		const rpcCmd = handleMap.get(IPC_COMMANDS.RPC_COMMAND)!;
		await rpcCmd({ sender }, { command: { type: "synthesize_speech", text: "hello" } });
		expect(runSidecarCommand).toHaveBeenCalledWith({ type: "synthesize_speech", text: "hello" }, undefined, 90_000);
	});

	it("aborts superseded SESSIONS_SEARCH calls from the same sender via AbortSignal", async () => {
		const signals: AbortSignal[] = [];
		const firstGate = Promise.withResolvers<string[]>();
		const searchContent = vi.fn(async (_query: string, paths: string[], signal?: AbortSignal) => {
			if (signal) signals.push(signal);
			if (signals.length === 1) return firstGate.promise;
			return paths;
		});

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: {
				sessionsDir,
				onChange: null,
				list: vi.fn(async () => [{ path: "/sessions/a.jsonl" }]),
				searchContent,
				extractContentSnippet: vi.fn(async () => undefined),
			},
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
		} as never);

		const sessionsSearch = handleMap.get(IPC_COMMANDS.SESSIONS_SEARCH)!;
		const p1 = sessionsSearch({ sender }, { scope: "global", query: "first" });
		await expect.poll(() => signals.length).toBe(1);
		expect(signals[0]?.aborted).toBe(false);

		const p2 = sessionsSearch({ sender }, { scope: "global", query: "second" });
		expect(signals[0]?.aborted).toBe(true);
		firstGate.resolve(["/sessions/a.jsonl"]);

		expect(await p1).toEqual([]);
		expect(await p2).toEqual([{ path: "/sessions/a.jsonl" }]);
	});

	it("preserves host description across BOT_HOST_CREDENTIAL_SET and BOT_HOST_SAVED_UPDATE IPC handlers", async () => {
		const setCred = handleMap.get(IPC_COMMANDS.BOT_HOST_CREDENTIAL_SET)!;
		const listSaved = handleMap.get(IPC_COMMANDS.BOT_HOST_SAVED_LIST)!;
		const updateSaved = handleMap.get(IPC_COMMANDS.BOT_HOST_SAVED_UPDATE)!;
		const removeSaved = handleMap.get(IPC_COMMANDS.BOT_HOST_SAVED_REMOVE)!;

		await setCred(
			{ sender },
			{
				baseUrl: "http://100.90.162.47:18780",
				token: "secret-tok",
				name: "Tokyo VPS",
				description: "Log patrol & automation",
			},
		);

		const listed = (await listSaved({ sender })) as Array<{ id: string; name: string; description?: string | null }>;
		const host = listed.find(h => h.name === "Tokyo VPS");
		expect(host).toBeDefined();
		expect(host?.description).toBe("Log patrol & automation");

		const updated = (await updateSaved({ sender }, host!.id, {
			name: "Tokyo Primary",
			description: "Updated ops description",
		})) as Array<{ id: string; name: string; description?: string | null }>;
		expect(updated.find(h => h.id === host!.id)).toMatchObject({
			name: "Tokyo Primary",
			description: "Updated ops description",
		});

		const cleared = (await updateSaved({ sender }, host!.id, { description: null })) as Array<{
			id: string;
			description?: string | null;
		}>;
		expect(cleared.find(h => h.id === host!.id)?.description).toBeNull();

		await removeSaved({ sender }, host!.id);
	});

	it("registers every BOT_IPC_CONTRACT command in registerIpcHandlers and forwards BOTS_LOCAL_CLOSE_WAIT note", async () => {
		for (const spec of Object.values(BOT_IPC_CONTRACT.commands)) {
			expect(handleMap.has(spec.channel)).toBe(true);
		}

		const closeAgentWait = vi.fn(() => ({ id: "wait-1", status: "closed", note: "done" }));
		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			localBots: { closeAgentWait },
		} as never);

		const closeWait = handleMap.get(IPC_COMMANDS.BOTS_LOCAL_CLOSE_WAIT)!;
		const res = await closeWait({ sender }, "wait-1", "resolved manually");
		expect(closeAgentWait).toHaveBeenCalledWith("wait-1", "resolved manually");
		expect(res).toMatchObject({ id: "wait-1", status: "closed" });
	});

	it("surfaces actionable getLocalBotsUnavailableReason when local bots fail initialization (M9)", async () => {
		const downgradeMessage =
			"Local Bots database uses schema v99, which is newer than this version of omp supports (up to v12).";
		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			ensureBotsReady: async () => null,
			getLocalBotsUnavailableReason: () => downgradeMessage,
		} as never);

		const bootstrap = handleMap.get(IPC_COMMANDS.BOTS_LOCAL_BOOTSTRAP)!;
		await expect(bootstrap({ sender })).rejects.toThrow(downgradeMessage);
	});

	it("spawns a window on SYSTEM_NOTIFY click when all windows are closed, forwards hostMode/hostId, and exposes BOTS_CONSUME_PENDING_OPEN_TARGET (W2-14)", async () => {
		createdNotifications.length = 0;

		const spawnedSender = Object.assign(makeSender(99), { isLoading: () => true });
		const spawnedWin = {
			webContents: spawnedSender,
			isDestroyed: () => false,
			isMinimized: () => false,
			restore: vi.fn(),
			show: vi.fn(),
			focus: vi.fn(),
			isFocusable: () => true,
		};
		const spawnWindow = vi.fn(() => spawnedWin);
		fromWebContentsMock.mockReturnValue(null);
		getAllWindowsMock.mockReturnValue([]);

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => null,
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [],
				getTargetWindow: () => null,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow,
			initialCwd: () => workspaceDir,
			schedulerHost: null,
		} as never);

		const notify = handleMap.get(IPC_COMMANDS.SYSTEM_NOTIFY)!;
		const consumePending = handleMap.get(IPC_COMMANDS.BOTS_CONSUME_PENDING_OPEN_TARGET)!;

		await notify(
			{ sender },
			{
				title: "Remote Bot Alert",
				body: "Task complete",
				dedupeKey: "w2-14-cold-start",
				route: { kind: "bot", id: "bot-remote-1", drawer: "briefings", hostMode: "remote", hostId: "host-tokyo" },
			},
		);
		expect(createdNotifications).toHaveLength(1);
		createdNotifications[0]!.emitClick();

		expect(spawnWindow).toHaveBeenCalledTimes(1);
		expect(spawnedWin.show).toHaveBeenCalledTimes(1);
		expect(spawnedWin.focus).toHaveBeenCalledTimes(1);
		// Cold-started loading window queues target for one-shot consumption on mount (never dropped before React mounts)
		expect(await consumePending({ sender: spawnedSender })).toEqual({
			kind: "bot",
			id: "bot-remote-1",
			drawer: "briefings",
			hostMode: "remote",
			hostId: "host-tokyo",
		});
		expect(await consumePending({ sender: spawnedSender })).toBeNull();

		// When an existing loaded window is open, click immediately sends BOT_OPEN_TARGET with hostMode & hostId
		const loadedSender = Object.assign(makeSender(100), { isLoading: () => false });
		const loadedWin = {
			webContents: loadedSender,
			isDestroyed: () => false,
			isMinimized: () => false,
			restore: vi.fn(),
			show: vi.fn(),
			focus: vi.fn(),
			isFocusable: () => true,
		};
		fromWebContentsMock.mockReturnValue(loadedWin);
		await notify(
			{ sender: loadedSender },
			{
				title: "Local Docker Alert",
				body: "Check inbox",
				dedupeKey: "w2-14-live-win",
				route: { kind: "group", id: "grp-1", drawer: "inbox", hostMode: "local-docker", hostId: null },
			},
		);
		expect(createdNotifications).toHaveLength(2);
		createdNotifications[1]!.emitClick();
		expect(loadedSender.send).toHaveBeenCalledWith(IPC_EVENTS.BOT_OPEN_TARGET, {
			kind: "group",
			id: "grp-1",
			drawer: "inbox",
			hostMode: "local-docker",
			hostId: null,
		});
	});

	it("wires all Wave-2 local bot IPC handlers (F-06, F-07, F-12, F-18) with input validation", async () => {
		const updateSecretMeta = vi.fn(async () => ({
			keyName: "GH_LOGIN",
			description: "Work GitHub",
			scope: "global",
			maskedHint: "••••",
			createdAt: 1,
			updatedAt: 2,
		}));
		const getSpeculativeDiff = vi.fn(async () => ({
			branch: "bot/speculative-1",
			baseBranch: "main",
			commits: ["abc1234 Fix bug"],
			stat: "1 file changed",
			diff: "+ok",
		}));
		const wakeAgentWait = vi.fn(async () => ({ ok: true, wait: null, runId: "run-9" }));
		const extendAgentWait = vi.fn(async () => ({ id: "wait-1", expiresAt: 9_999 }));
		const manageSelfExtension = vi.fn(async () => ({ ok: true, message: "disabled" }));
		const manageBotLabService = vi.fn(async () => ({ ok: true, logs: "line1\nline2" }));
		const consumePendingFromDeps = vi.fn(() => ({
			kind: "bot" as const,
			id: "chief",
			hostMode: "local" as const,
		}));

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			consumePendingOpenTarget: consumePendingFromDeps,
			localBots: {
				updateSecretMeta,
				getSpeculativeDiff,
				wakeAgentWait,
				extendAgentWait,
				manageSelfExtension,
				manageBotLabService,
			},
		} as never);

		expect(await handleMap.get(IPC_COMMANDS.BOTS_CONSUME_PENDING_OPEN_TARGET)!({ sender })).toEqual({
			kind: "bot",
			id: "chief",
			hostMode: "local",
		});

		await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_VAULT_UPDATE_META)!({ sender }, " GH_LOGIN ", {
			label: "Work GitHub",
			username: "zach",
			allowedOrigins: ["https://github.com"],
			scope: "global",
		});
		expect(updateSecretMeta).toHaveBeenCalledWith("GH_LOGIN", {
			label: "Work GitHub",
			description: "Work GitHub",
			username: "zach",
			allowedOrigins: ["https://github.com"],
			scope: "global",
		});

		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF)!({ sender }, "br-1")).toMatchObject(
			{
				branch: "bot/speculative-1",
			},
		);
		expect(getSpeculativeDiff).toHaveBeenCalledWith("br-1");

		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_WAKE_AGENT_WAIT)!({ sender }, "wait-1", "ready now")).toEqual({
			ok: true,
			wait: null,
			runId: "run-9",
		});
		expect(wakeAgentWait).toHaveBeenCalledWith("wait-1", "ready now");

		await expect(handleMap.get(IPC_COMMANDS.BOTS_LOCAL_EXTEND_AGENT_WAIT)!({ sender }, "wait-1", -2)).rejects.toThrow(
			/positive/i,
		);
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_EXTEND_AGENT_WAIT)!({ sender }, "wait-1", 24)).toMatchObject({
			id: "wait-1",
		});
		expect(extendAgentWait).toHaveBeenCalledWith("wait-1", 24);

		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MANAGE_EXTENSION)!({ sender }, "weather", "disable", {
				kind: "extension",
			}),
		).toEqual({ ok: true, message: "disabled" });
		expect(manageSelfExtension).toHaveBeenCalledWith("weather", "disable", { kind: "extension" });

		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MANAGE_LAB_SERVICE)!({ sender }, "poller", "logs", {
				botId: "chief",
				lines: 200,
			}),
		).toEqual({ ok: true, logs: "line1\nline2" });
		expect(manageBotLabService).toHaveBeenCalledWith("poller", "logs", { botId: "chief", lines: 200 });
	});

	it("wires all Wave-3 local bot IPC handlers and broadcasts BOTS_LOCAL_TERMINAL_EVENT to open windows", async () => {
		const terminalListeners: Array<(payload: Record<string, unknown>) => void> = [];
		const onTerminalEvent = vi.fn((cb: (payload: Record<string, unknown>) => void) => {
			terminalListeners.push(cb);
			return () => {
				const idx = terminalListeners.indexOf(cb);
				if (idx >= 0) terminalListeners.splice(idx, 1);
			};
		});
		const openTerminal = vi.fn(async () => ({ sessionId: "pty-1", botId: "chief", cols: 120, rows: 40 }));
		const writeTerminal = vi.fn(async () => ({ ok: true }));
		const resizeTerminal = vi.fn(async () => ({ ok: true }));
		const closeTerminal = vi.fn(async () => ({ ok: true }));
		const deleteFile = vi.fn(async () => ({ ok: true }));
		const mkdir = vi.fn(async () => ({ ok: true }));
		const renameFile = vi.fn(async () => ({ ok: true }));
		const startGroupSession = vi.fn(async () => ({ id: "sess-1", groupId: "grp-1", status: "running" }));
		const pauseGroupSession = vi.fn(async () => ({ id: "sess-1", groupId: "grp-1", status: "paused" }));
		const resumeGroupSession = vi.fn(async () => ({ id: "sess-1", groupId: "grp-1", status: "running" }));
		const extendGroupSession = vi.fn(async () => ({ id: "sess-1", groupId: "grp-1", maxRounds: 5 }));
		const stopBot = vi.fn(async () => ({ id: "b1", status: "stopped" }));
		const startBot = vi.fn(async () => ({ id: "b1", status: "ready" }));
		const retryDelegation = vi.fn(async () => ({ ok: true, workRef: "W2", previousWorkRef: "W1" }));
		const testFileWatch = vi.fn(async () => ({ ok: true, watchId: "fw-1", matchedFiles: ["a.ts"] }));
		const updateMcpGrant = vi.fn(async () => ({ id: "g-1", name: "Cursor" }));
		const listMcpGrantLogs = vi.fn(async () => [
			{ id: "l-1", grantId: "g-1", action: "chat", ok: true, createdAt: 1 },
		]);
		const deleteMessage = vi.fn(async () => ({ ok: true, deleted: true }));
		const clearGroupMessages = vi.fn(async () => ({ ok: true, clearedCount: 12 }));
		const cloneBot = vi.fn(async () => ({ id: "b1-copy", name: "Chief Copy" }));
		const stopAllBots = vi.fn(async () => ({ ok: true, stoppedBotIds: ["b1"], cancelledRunCount: 2 }));
		const bulkRetireBots = vi.fn(async () => ({ ok: true, retiredBotIds: ["b2"], skippedBotIds: ["chief"] }));
		const importMigrationBundle = vi.fn(async () => ({
			ok: true,
			botsCreated: 1,
			botsUpdated: 0,
			botsSkipped: 0,
			groupsSynced: 0,
			routinesSynced: 0,
			memoriesSynced: 0,
			messagesImported: 0,
			workspacesSynced: 0,
			agentSeedApplied: false,
			warnings: [],
			botIdMap: { src: "dst" },
		}));
		const markAllBriefingsRead = vi.fn(async () => ({ ok: true, count: 4 }));

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			localBots: {
				onTerminalEvent,
				openTerminal,
				writeTerminal,
				resizeTerminal,
				closeTerminal,
				deleteFile,
				mkdir,
				renameFile,
				startGroupSession,
				pauseGroupSession,
				resumeGroupSession,
				extendGroupSession,
				stopBot,
				startBot,
				retryDelegation,
				testFileWatch,
				updateMcpGrant,
				listMcpGrantLogs,
				deleteMessage,
				clearGroupMessages,
				cloneBot,
				stopAllBots,
				bulkRetireBots,
				importMigrationBundle,
				markAllBriefingsRead,
			},
		} as never);

		// F-29 PTY + terminal event broadcast
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_OPEN)!({ sender }, " chief ", {
				cols: 120,
				rows: 40,
				shell: "/bin/zsh",
			}),
		).toMatchObject({ sessionId: "pty-1" });
		expect(openTerminal).toHaveBeenCalledWith("chief", { cols: 120, rows: 40, shell: "/bin/zsh" });
		expect(onTerminalEvent).toHaveBeenCalledTimes(1);
		for (const listener of terminalListeners) {
			listener({ sessionId: "pty-1", botId: "chief", type: "output", data: "$ " });
		}
		expect(sender.send).toHaveBeenCalledWith(IPC_EVENTS.BOTS_LOCAL_TERMINAL_EVENT, {
			sessionId: "pty-1",
			botId: "chief",
			type: "output",
			data: "$ ",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_WRITE)!({ sender }, "pty-1", "ls\n")).toEqual({
			ok: true,
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_RESIZE)!({ sender }, "pty-1", 100, 30)).toEqual({
			ok: true,
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_CLOSE)!({ sender }, "pty-1")).toEqual({ ok: true });

		// F-30 File CRUD
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_DELETE_FILE)!({ sender }, "chief", "tmp", { recursive: true }),
		).toEqual({ ok: true });
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MKDIR)!({ sender }, "chief", "src/new")).toEqual({ ok: true });
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_RENAME_FILE)!({ sender }, "chief", "a.ts", "b.ts")).toEqual({
			ok: true,
		});

		// F-13 War-Room
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_START_GROUP_SESSION)!({ sender }, "grp-1", {
				topic: "Launch review",
				maxRounds: 3,
			}),
		).toMatchObject({ id: "sess-1" });
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_PAUSE_GROUP_SESSION)!({ sender }, "grp-1", "sess-1"),
		).toMatchObject({ status: "paused" });
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_RESUME_GROUP_SESSION)!({ sender }, "grp-1", "sess-1", "go on"),
		).toMatchObject({ status: "running" });
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_EXTEND_GROUP_SESSION)!({ sender }, "grp-1", "sess-1", 2),
		).toMatchObject({ maxRounds: 5 });

		// F-15 / F-16 / F-17 / F-19 / F-20 / F-21 / F-25 / F-32
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_STOP_BOT)!({ sender }, "b1")).toMatchObject({
			status: "stopped",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_START_BOT)!({ sender }, "b1")).toMatchObject({
			status: "ready",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_RETRY_DELEGATION)!({ sender }, "W1")).toMatchObject({
			workRef: "W2",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_WATCHES_TEST)!({ sender }, "fw-1")).toMatchObject({
			ok: true,
		});
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MCP_UPDATE_GRANT)!({ sender }, "g-1", { name: "Cursor" }),
		).toMatchObject({ name: "Cursor" });
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MCP_GRANT_LOGS)!({ sender }, "g-1", 50)).toHaveLength(1);
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_DELETE_MESSAGE)!({ sender }, "b1", "m1", null)).toEqual({
			ok: true,
			deleted: true,
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_CLEAR_GROUP_MESSAGES)!({ sender }, "grp-1")).toEqual({
			ok: true,
			clearedCount: 12,
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_CLONE_BOT)!({ sender }, "b1", "Chief Copy")).toMatchObject({
			id: "b1-copy",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_STOP_ALL_BOTS)!({ sender })).toMatchObject({
			cancelledRunCount: 2,
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_BULK_RETIRE_BOTS)!({ sender }, ["b2", "chief"])).toMatchObject(
			{
				retiredBotIds: ["b2"],
			},
		);
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_IMPORT_MIGRATION)!({ sender }, { version: 1, bots: [] }),
		).toMatchObject({ ok: true, botsCreated: 1 });
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ)!({ sender }, "chief")).toEqual({
			ok: true,
			count: 4,
		});
	});

	it("wires all Wave-4 local bot IPC handlers (external vault providers, health doctor + heal, memory filter) with strict validation", async () => {
		const getExternalVaultProviders = vi.fn(async () => [
			{
				id: "1password" as const,
				label: "1Password CLI (op)",
				enabled: true,
				available: true,
				configured: true,
				vault: "Work",
				hasToken: true,
				lastCheckedAt: 1000,
				error: null,
			},
		]);
		const setExternalVaultProvider = vi.fn(async () => ({
			id: "1password" as const,
			label: "1Password CLI (op)",
			enabled: true,
			available: true,
			configured: true,
			vault: "Work",
			hasToken: true,
			lastCheckedAt: 1000,
			error: null,
		}));
		const runDoctor = vi.fn(async () => ({
			ok: true,
			status: "ok" as const,
			checkedAt: 1000,
			hostMode: "local" as const,
			hostBackend: "local" as const,
			checks: [],
			summary: { ok: 1, warn: 0, error: 0 },
		}));
		const runDoctorHeal = vi.fn(async () => ({
			ok: true,
			action: "wal_checkpoint" as const,
			message: "WAL truncated",
		}));
		const listMemories = vi.fn(() => []);

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			ensureBotsReady: async () => ({
				getExternalVaultProviders,
				setExternalVaultProvider,
				runDoctor,
				runDoctorHeal,
				listMemories,
			}),
		} as never);

		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_GET_VAULT_PROVIDERS)!({ sender })).toHaveLength(1);
		expect(
			await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_PROVIDER)!({ sender }, "1password", {
				enabled: true,
				vault: "Work",
				timeoutMs: 4000,
			}),
		).toMatchObject({ id: "1password", enabled: true, vault: "Work" });
		expect(setExternalVaultProvider).toHaveBeenCalledWith("1password", {
			enabled: true,
			vault: "Work",
			timeoutMs: 4000,
		});

		await expect(
			handleMap.get(IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_PROVIDER)!({ sender }, "invalid-provider", { enabled: true }),
		).rejects.toThrow(/Unsupported external vault provider/i);

		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_RUN_DOCTOR)!({ sender })).toMatchObject({
			ok: true,
			status: "ok",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_DOCTOR_HEAL)!({ sender }, "wal_checkpoint")).toMatchObject({
			ok: true,
			action: "wal_checkpoint",
		});
		expect(await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_DOCTOR_HEAL)!({ sender }, "drop_database")).toMatchObject({
			ok: false,
			error: "invalid_action",
		});

		await handleMap.get(IPC_COMMANDS.BOTS_LOCAL_MEMORY_LIST)!(
			{ sender },
			{ scope: "user", kind: "preference", includeInvalidated: true, query: "咖啡" },
		);
		expect(listMemories).toHaveBeenCalledWith({
			scope: "user",
			kind: "preference",
			includeInvalidated: true,
			query: "咖啡",
		});
	});

	it("recycles idle/cached Local Bot sidecars when proxyUrl or proxyDirect changes in PREFS_SET (Wave 4.5)", async () => {
		const invalidateProxyCache = vi.fn();
		const refreshSpare = vi.fn();
		const recycleSidecarsOnProxyChange = vi.fn(async () => undefined);

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => null,
				sidecarForTab: () => null,
				tabForSidecar: () => null,
				activeTabForWindow: () => null,
				refreshSpare,
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			invalidateProxyCache,
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
			getLocalBots: () => ({ recycleSidecarsOnProxyChange }),
		} as never);

		const prefsSet = handleMap.get(IPC_COMMANDS.PREFS_SET)!;
		await prefsSet({ sender }, { key: "proxyUrl", value: "http://127.0.0.1:7890" });
		expect(invalidateProxyCache).toHaveBeenCalledTimes(1);
		expect(refreshSpare).toHaveBeenCalledTimes(1);
		expect(recycleSidecarsOnProxyChange).toHaveBeenCalledTimes(1);

		await prefsSet({ sender }, { key: "proxyDirect", value: true });
		expect(invalidateProxyCache).toHaveBeenCalledTimes(2);
		expect(refreshSpare).toHaveBeenCalledTimes(2);
		expect(recycleSidecarsOnProxyChange).toHaveBeenCalledTimes(2);

		// Unrelated prefs must NOT recycle bot sidecars
		await prefsSet({ sender }, { key: "theme", value: "dark" });
		expect(recycleSidecarsOnProxyChange).toHaveBeenCalledTimes(2);
	});

	it("UX-B01: PREFS_PATCH_SIDEBAR atomically merges multi-window mutations and broadcasts SIDEBAR_PREFS_CHANGED to peer windows", async () => {
		const senderB = makeSender(9);
		const winB = makeWindow(senderB);
		getAllWindowsMock.mockReturnValue([win, winB]);

		const patchSidebar = handleMap.get(IPC_COMMANDS.PREFS_PATCH_SIDEBAR)!;
		const prefsGet = handleMap.get(IPC_COMMANDS.PREFS_GET)!;

		// Window A adds workspace + alias + archives a session.
		await patchSidebar({ sender }, { op: "addWorkspace", cwd: "/repo/a" });
		await patchSidebar({ sender }, { op: "setGroupAlias", cwd: "/repo/a", alias: "Repo A" });
		await patchSidebar({ sender }, { op: "setSessionsArchived", paths: ["/s/old.jsonl"], archived: true });

		// Window B touches another workspace concurrently -> MUST NOT clobber Window A's writes!
		sender.send.mockClear();
		senderB.send.mockClear();
		const merged = await patchSidebar({ sender: senderB }, { op: "touchWorkspace", cwd: "/repo/b", timestamp: 5000 });
		expect(merged).toMatchObject({
			registeredWorkspaces: ["/repo/a"],
			groupAliases: { "/repo/a": "Repo A" },
			archivedSessions: ["/s/old.jsonl"],
			workspaceLastUsed: { "/repo/b": 5000 },
		});

		// Peer window A receives SIDEBAR_PREFS_CHANGED; originating window B does not get echoed back.
		expect(sender.send).toHaveBeenCalledWith(IPC_EVENTS.SIDEBAR_PREFS_CHANGED, merged);
		expect(senderB.send).not.toHaveBeenCalledWith(IPC_EVENTS.SIDEBAR_PREFS_CHANGED, expect.anything());
		expect(await prefsGet({ sender }, { key: "sidebar" })).toEqual(merged);
	});

	it("UX-A03: caches storeCredentialsAs on get_providers, honors suppressBroadcast on logout, and coalesces via MODELS_NOTIFY_CREDENTIALS_CHANGED", async () => {
		getAllWindowsMock.mockReturnValue([win]);
		const sidecarCommand = vi.fn(async (cmd: { type: string }) => {
			if (cmd.type === "get_providers") {
				return {
					type: "response",
					command: "get_providers",
					success: true,
					data: {
						providers: [{ id: "stepfun-plan", storeCredentialsAs: "stepfun" }],
					},
				};
			}
			return { type: "response", command: cmd.type, success: true, data: {} };
		});
		const fakeSidecar = { status: "ready", cwd: workspaceDir, rpcClient: { command: sidecarCommand } };

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => fakeSidecar,
				sidecarForTab: () => fakeSidecar,
				tabForSidecar: () => ({ tabId: "tab-1", kind: "agent", sessionFile: null }),
				activeTabForWindow: () => "tab-1",
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: workspaceDir }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => workspaceDir,
			schedulerHost: null,
		} as never);

		const rpcCmd = handleMap.get(IPC_COMMANDS.RPC_COMMAND)!;
		const notifyCreds = handleMap.get(IPC_COMMANDS.MODELS_NOTIFY_CREDENTIALS_CHANGED)!;

		// Learn provider.id -> storeCredentialsAs from get_providers.
		await rpcCmd({ sender }, { command: { type: "get_providers" } });
		sender.send.mockClear();

		// Logout with suppressBroadcast: true emits NO premature broadcast.
		await rpcCmd({ sender }, { command: { type: "logout", providerId: "stepfun-plan" }, suppressBroadcast: true });
		expect(sender.send).not.toHaveBeenCalledWith(IPC_EVENTS.MODELS_CONFIG_CHANGED, expect.anything());

		// Normal logout automatically includes both providerId AND cached storeCredentialsAs.
		await rpcCmd({ sender }, { command: { type: "logout", providerId: "stepfun-plan" } });
		expect(sender.send).toHaveBeenCalledWith(
			IPC_EVENTS.MODELS_CONFIG_CHANGED,
			expect.objectContaining({
				reason: "credentials",
				removedCredentialProviders: expect.arrayContaining(["stepfun-plan", "stepfun"]),
			}),
		);

		// Explicit coalesced notification broadcasts cleanly with deduplicated providers.
		sender.send.mockClear();
		await notifyCreds(
			{ sender },
			{ reason: "credentials", removedCredentialProviders: ["stepfun-plan", "stepfun", "stepfun"] },
		);
		expect(sender.send).toHaveBeenCalledWith(
			IPC_EVENTS.MODELS_CONFIG_CHANGED,
			expect.objectContaining({
				reason: "credentials",
				removedCredentialProviders: ["stepfun-plan", "stepfun"],
			}),
		);
	});

	it("UX-B02: SESSIONS_RENAME falls back to anyReadySidecar then direct JSONL append, SESSIONS_READ_OFFLINE jails reads, and SIDECAR_STATUS_GET surfaces errorCode", async () => {
		const sessionFile = path.join(sessionsDir, "past-session.jsonl");
		await fsp.writeFile(
			sessionFile,
			[
				JSON.stringify({ type: "session", id: "s-offline", cwd: "/deleted/repo", title: "Before" }),
				JSON.stringify({
					type: "message",
					id: "m-1",
					timestamp: "2026-12-01T00:00:00.000Z",
					message: { role: "user", content: "Hello" },
				}),
				JSON.stringify({
					type: "message",
					id: "m-2",
					timestamp: "2026-12-01T00:00:05.000Z",
					message: { role: "assistant", content: [{ type: "text", text: "Hi there" }] },
				}),
			].join("\n"),
			"utf8",
		);
		const outsideFile = path.join(workspaceDir, "outside.jsonl");
		await fsp.writeFile(outsideFile, '{"type":"session","id":"escape"}\n', "utf8");

		const pooledCommand = vi.fn(async () => ({
			type: "response",
			command: "set_session_name",
			success: true,
			data: {},
		}));
		let pooledReadySidecar: { status: string; rpcClient: { command: typeof pooledCommand } } | null = {
			status: "ready",
			rpcClient: { command: pooledCommand },
		};
		const deadSidecar = {
			status: "error",
			cwd: "/deleted/repo",
			error: "Workspace folder not found: /deleted/repo",
			errorCode: "missing_workspace",
			rpcClient: null,
		};

		handleMap.clear();
		onMap.clear();
		registerIpcHandlers({
			sidecarPool: {
				sidecarForWindow: () => deadSidecar,
				sidecarForTab: () => deadSidecar,
				tabForSidecar: () => ({ tabId: "tab-dead", kind: "agent", sessionFile: null }),
				activeTabForWindow: () => "tab-dead",
				sessionOwner: () => null,
				sessionOwnerIsLive: () => false,
				anyReadySidecar: () => pooledReadySidecar,
				refreshSpare: vi.fn(),
				hostToolExecutor: null,
			},
			browserHost: {},
			sessionIndex: { sessionsDir, onChange: null },
			statsClient: { port: 0 },
			statsRestart: () => "exhausted",
			logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
			memoryWatcher: { onChange: null, onError: null },
			customThemesWatcher: { onChange: null, dir: workspaceDir },
			conversationIndex: null,
			windowManager: {
				recordFor: () => ({ cwd: "/deleted/repo" }),
				subscribeWindowClosed: vi.fn(),
				getAllWindows: () => [win],
				getTargetWindow: () => win,
				setRunProgress: vi.fn(),
			},
			benchmarkBinaryPath: process.execPath,
			benchmarkEnv: async () => process.env,
			proxyWarnings: async () => [],
			spawnWindow: vi.fn(() => null),
			initialCwd: () => "/deleted/repo",
			schedulerHost: null,
		} as never);

		// 1. SIDECAR_STATUS_GET surfaces errorCode: "missing_workspace".
		const statusGet = handleMap.get(IPC_COMMANDS.SIDECAR_STATUS_GET)!;
		expect(await statusGet({ sender })).toMatchObject({
			status: "error",
			errorCode: "missing_workspace",
		});

		// 2. SESSIONS_RENAME falls back to another ready pooled sidecar when caller tab is dead.
		const rename = handleMap.get(IPC_COMMANDS.SESSIONS_RENAME)!;
		await rename({ sender }, { sessionPath: sessionFile, name: "Renamed Via Pool" });
		expect(pooledCommand).toHaveBeenCalledWith({
			type: "set_session_name",
			name: "Renamed Via Pool",
			sessionPath: sessionFile,
		});

		// 3. When NO sidecar is ready anywhere, SESSIONS_RENAME appends Core's title_change JSONL entry directly on disk
		//    and broadcasts SESSIONS_CHANGED via sessionIndex.onChange.
		pooledReadySidecar = null;
		sender.send.mockClear();
		await rename({ sender }, { sessionPath: sessionFile, name: "Renamed Offline" });
		expect(sender.send).toHaveBeenCalledWith(IPC_EVENTS.SESSIONS_CHANGED, undefined);

		// 4. SESSIONS_READ_OFFLINE reads the transcript (including the offline title_change) and blocks path traversal.
		const readOffline = handleMap.get(IPC_COMMANDS.SESSIONS_READ_OFFLINE)!;
		const offlineRes = (await readOffline({ sender }, { sessionPath: sessionFile })) as {
			ok: boolean;
			sessionId?: string;
			title?: string | null;
			cwd?: string;
			messages: Array<{ role: string; text: string }>;
		};
		expect(offlineRes.ok).toBe(true);
		expect(offlineRes.sessionId).toBe("s-offline");
		expect(offlineRes.title).toBe("Renamed Offline");
		expect(offlineRes.cwd).toBe("/deleted/repo");
		expect(offlineRes.messages).toMatchObject([
			{ role: "user", text: "Hello" },
			{ role: "assistant", text: "Hi there" },
		]);

		const escapedRes = (await readOffline({ sender }, { sessionPath: outsideFile })) as {
			ok: boolean;
			error?: string;
		};
		expect(escapedRes.ok).toBe(false);
		expect(escapedRes.error).toMatch(/escapes/i);
	});

	it("UX-A03: external models.yml deletion via editor emits MODELS_CONFIG_CHANGED with removedProviders", async () => {
		const agentDirTmp = await makeTempDir("omp-ipc-models-watch-");
		const modelsYml = path.join(agentDirTmp, "models.yml");
		await fsp.writeFile(
			modelsYml,
			"providers:\n  keep-gw:\n    api: openai-completions\n    baseUrl: https://keep.example/v1\n  ext-removed:\n    api: openai-completions\n    baseUrl: https://gone.example/v1\n",
			"utf8",
		);
		const origAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDirTmp;
		try {
			getAllWindowsMock.mockReturnValue([win]);
			handleMap.clear();
			onMap.clear();
			registerIpcHandlers({
				sidecarPool: {
					sidecarForWindow: () => null,
					sidecarForTab: () => null,
					tabForSidecar: () => null,
					activeTabForWindow: () => null,
					refreshSpare: vi.fn(),
					hostToolExecutor: null,
				},
				browserHost: {},
				sessionIndex: { sessionsDir, onChange: null },
				statsClient: { port: 0 },
				statsRestart: () => "exhausted",
				logWatcher: { onLines: null, getSnapshot: () => ({ lines: [], nextSequence: 0 }) },
				memoryWatcher: { onChange: null, onError: null },
				customThemesWatcher: { onChange: null, dir: workspaceDir },
				conversationIndex: null,
				windowManager: {
					recordFor: () => ({ cwd: workspaceDir }),
					subscribeWindowClosed: vi.fn(),
					getAllWindows: () => [win],
					getTargetWindow: () => win,
					setRunProgress: vi.fn(),
				},
				benchmarkBinaryPath: process.execPath,
				benchmarkEnv: async () => process.env,
				proxyWarnings: async () => [],
				spawnWindow: vi.fn(() => null),
				initialCwd: () => workspaceDir,
				schedulerHost: null,
			} as never);

			sender.send.mockClear();
			await fsp.writeFile(
				modelsYml,
				"providers:\n  keep-gw:\n    api: openai-completions\n    baseUrl: https://keep.example/v1\n",
				"utf8",
			);

			await expect
				.poll(
					() =>
						sender.send.mock.calls.find(
							call => call[0] === IPC_EVENTS.MODELS_CONFIG_CHANGED && call[1]?.reason === "provider-deleted",
						)?.[1],
					{ timeout: 3_500, interval: 100 },
				)
				.toMatchObject({
					reason: "provider-deleted",
					removedProviders: ["ext-removed"],
				});
		} finally {
			if (origAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = origAgentDir;
			else delete process.env.PI_CODING_AGENT_DIR;
		}
	});

	it("UX-B01: SETTINGS_IMPORT_APPLY broadcasts SIDEBAR_PREFS_CHANGED on workspace import and stays silent when gui is unchecked", async () => {
		const senderB = makeSender(11);
		const winB = makeWindow(senderB);
		getAllWindowsMock.mockReturnValue([win, winB]);

		const importPick = handleMap.get(IPC_COMMANDS.SETTINGS_IMPORT_PICK)!;
		const importApply = handleMap.get(IPC_COMMANDS.SETTINGS_IMPORT_APPLY)!;

		// Bundle 1: Environment workspaces only (no sidebarPortable) -> MUST broadcast SIDEBAR_PREFS_CHANGED.
		const envBundlePath = path.join(workspaceDir, "env-only-bundle.json");
		await fsp.writeFile(
			envBundlePath,
			JSON.stringify({
				schemaVersion: 1,
				exportedAt: "2026-12-06T00:00:00.000Z",
				appVersion: "1.4.0",
				sourcePlatform: process.platform,
				sourceHomeDir: os.homedir(),
				environment: {
					workspaces: {
						registered: [workspaceDir],
						pinned: [workspaceDir],
						aliases: { [workspaceDir]: "Imported WS" },
					},
				},
			}),
			"utf8",
		);
		showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [envBundlePath] });
		const envPreview = (await importPick({ sender })) as { previewId: string };
		sender.send.mockClear();
		senderB.send.mockClear();
		await importApply({ sender }, { previewId: envPreview.previewId, categories: ["environment"] });
		expect(senderB.send).toHaveBeenCalledWith(
			IPC_EVENTS.SIDEBAR_PREFS_CHANGED,
			expect.objectContaining({
				registeredWorkspaces: expect.arrayContaining([workspaceDir]),
				pinnedGroups: expect.arrayContaining([workspaceDir]),
				groupAliases: expect.objectContaining({ [workspaceDir]: "Imported WS" }),
			}),
		);

		// Bundle 2: Contains sidebarPortable, but user only imports `keymapsAndThemes` (gui unchecked) -> MUST NOT broadcast.
		const guiUncheckedBundlePath = path.join(workspaceDir, "gui-unchecked-bundle.json");
		await fsp.writeFile(
			guiUncheckedBundlePath,
			JSON.stringify({
				schemaVersion: 1,
				exportedAt: "2026-12-06T00:00:00.000Z",
				appVersion: "1.4.0",
				sourcePlatform: process.platform,
				sourceHomeDir: os.homedir(),
				sidebarPortable: { workspaceSort: "name" },
			}),
			"utf8",
		);
		showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [guiUncheckedBundlePath] });
		const uncheckedPreview = (await importPick({ sender })) as { previewId: string };
		sender.send.mockClear();
		senderB.send.mockClear();
		await importApply({ sender }, { previewId: uncheckedPreview.previewId, categories: ["keymapsAndThemes"] });
		expect(sender.send).not.toHaveBeenCalledWith(IPC_EVENTS.SIDEBAR_PREFS_CHANGED, expect.anything());
		expect(senderB.send).not.toHaveBeenCalledWith(IPC_EVENTS.SIDEBAR_PREFS_CHANGED, expect.anything());
	});
});
