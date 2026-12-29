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
	menuPopupMock,
	fromWebContentsMock,
	getAllWindowsMock,
	runtimeLogPathMock,
} = vi.hoisted(() => ({
	handleMap: new Map<string, (...args: unknown[]) => unknown>(),
	onMap: new Map<string, (...args: unknown[]) => unknown>(),
	appQuitMock: vi.fn(),
	openExternalMock: vi.fn(async () => {}),
	showSaveDialogMock: vi.fn(),
	menuPopupMock: vi.fn(),
	fromWebContentsMock: vi.fn(),
	getAllWindowsMock: vi.fn(() => []),
	runtimeLogPathMock: vi.fn(() => ""),
}));

vi.mock("electron", () => {
	class MockNotification {
		static isSupported = () => true;
		on = vi.fn();
		show = vi.fn();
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
		dialog: { showSaveDialog: showSaveDialogMock, showOpenDialog: vi.fn() },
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
});
