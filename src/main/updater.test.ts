import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_COMMANDS, type UpdateStatus } from "../shared/ipc-types";

const {
	handleMap,
	updaterEvents,
	checkForUpdatesMock,
	downloadUpdateMock,
	netFetchMock,
	openPathMock,
	showItemInFolderMock,
	downloadsDirRef,
} = vi.hoisted(() => {
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	return {
		handleMap: new Map<string, (...args: unknown[]) => unknown>(),
		updaterEvents: {
			on(event: string, listener: (...args: unknown[]) => void) {
				let set = listeners.get(event);
				if (!set) {
					set = new Set();
					listeners.set(event, set);
				}
				set.add(listener);
			},
			emit(event: string, ...args: unknown[]) {
				for (const listener of listeners.get(event) ?? []) listener(...args);
			},
			clear() {
				listeners.clear();
			},
		},
		checkForUpdatesMock: vi.fn(),
		downloadUpdateMock: vi.fn(),
		netFetchMock: vi.fn(),
		openPathMock: vi.fn(async () => ""),
		showItemInFolderMock: vi.fn(),
		downloadsDirRef: { value: "" },
	};
});

vi.mock("electron", () => ({
	app: {
		isPackaged: false,
		getVersion: () => "0.9.0",
		getLocale: () => "en-US",
		getPath: (name: string) => (name === "downloads" ? downloadsDirRef.value : os.tmpdir()),
	},
	BrowserWindow: {
		getAllWindows: () => [],
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
			handleMap.set(channel, handler);
		},
	},
	net: {
		fetch: netFetchMock,
	},
	shell: {
		openPath: openPathMock,
		showItemInFolder: showItemInFolderMock,
	},
}));

vi.mock("electron-updater", () => ({
	default: {
		autoUpdater: {
			autoDownload: false,
			autoInstallOnAppQuit: false,
			forceDevUpdateConfig: false,
			on: updaterEvents.on,
			checkForUpdates: checkForUpdatesMock,
			downloadUpdate: downloadUpdateMock,
			quitAndInstall: vi.fn(),
		},
	},
}));

vi.mock("./app-quit", () => ({
	cancelPendingQuitApproval: vi.fn(),
	requestQuitWithTrigger: vi.fn(),
}));

import {
	DOWNLOAD_CONNECT_TIMEOUT_MS,
	DOWNLOAD_STALL_TIMEOUT_MS,
	resetUpdaterStateForTest,
	setupUpdater,
	UPDATE_CHECK_TIMEOUT_MS,
} from "./updater";

describe("updater watchdogs & resumable manual download", () => {
	const originalEnv = process.env.OMP_DEV_UPDATE_MODE;
	let tempDir: string;

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		handleMap.clear();
		updaterEvents.clear();
		resetUpdaterStateForTest();
		checkForUpdatesMock.mockReset();
		downloadUpdateMock.mockReset();
		netFetchMock.mockReset();
		openPathMock.mockReset();
		openPathMock.mockResolvedValue("");
		showItemInFolderMock.mockReset();
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-updater-test-"));
		downloadsDirRef.value = tempDir;
		process.env.OMP_DEV_UPDATE_MODE = "manual";
	});

	afterEach(async () => {
		resetUpdaterStateForTest();
		vi.useRealTimers();
		if (originalEnv === undefined) delete process.env.OMP_DEV_UPDATE_MODE;
		else process.env.OMP_DEV_UPDATE_MODE = originalEnv;
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	it("aborts a hung checkForUpdates() after 60s so state never locks in checking", async () => {
		expect(UPDATE_CHECK_TIMEOUT_MS).toBe(60_000);
		const started = Promise.withResolvers<void>();
		checkForUpdatesMock.mockImplementation(() => {
			started.resolve();
			return Promise.withResolvers<never>().promise;
		});
		setupUpdater();

		const checkHandler = handleMap.get(IPC_COMMANDS.UPDATER_CHECK)!;
		const pending = checkHandler() as Promise<UpdateStatus>;
		await started.promise;

		await vi.advanceTimersByTimeAsync(UPDATE_CHECK_TIMEOUT_MS);
		const result = await pending;
		expect(result).toMatchObject({ state: "error", code: "no-result", showInBanner: true });
	});

	it("aborts a stalled connect after 30s on manual DMG download", async () => {
		expect(DOWNLOAD_CONNECT_TIMEOUT_MS).toBe(30_000);
		setupUpdater();

		const archSuffix = process.arch === "arm64" ? "-arm64" : "";
		const dmgName = `omp-1.2.3${archSuffix}.dmg`;
		updaterEvents.emit("update-available", {
			version: "1.2.3",
			files: [{ url: dmgName, sha512: "unused", size: 100 }],
		});

		const fetchCalled = Promise.withResolvers<void>();
		let receivedSignal: AbortSignal | undefined;
		netFetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
			receivedSignal = init?.signal ?? undefined;
			fetchCalled.resolve();
			return Promise.withResolvers<Response>().promise;
		});

		const downloadHandler = handleMap.get(IPC_COMMANDS.UPDATER_DOWNLOAD)!;
		const pending = downloadHandler() as Promise<UpdateStatus>;
		await fetchCalled.promise;
		await vi.advanceTimersByTimeAsync(DOWNLOAD_CONNECT_TIMEOUT_MS);

		const result = await pending;
		expect(receivedSignal?.aborted).toBe(true);
		expect(result).toMatchObject({ state: "error", code: "download-failed", showInBanner: true });
	});

	it("aborts a mid-stream stall after 45s, keeps .partial on disk, and resumes via Range on retry", async () => {
		expect(DOWNLOAD_STALL_TIMEOUT_MS).toBe(45_000);
		setupUpdater();

		const fullBytes = Buffer.from("hello-part-1::hello-part-2");
		const part1 = fullBytes.subarray(0, 12);
		const part2 = fullBytes.subarray(12);
		const sha512 = createHash("sha512").update(fullBytes).digest("base64");
		const archSuffix = process.arch === "arm64" ? "-arm64" : "";
		const dmgName = `omp-1.2.4${archSuffix}.dmg`;
		const updateInfo = {
			version: "1.2.4",
			files: [{ url: dmgName, sha512, size: fullBytes.byteLength }],
		};

		updaterEvents.emit("update-available", updateInfo);

		// First attempt delivers chunk 1, then stalls forever before chunk 2.
		const stalledAtChunk2 = Promise.withResolvers<void>();
		let firstSignal: AbortSignal | undefined;
		netFetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
			firstSignal = init?.signal ?? undefined;
			let sentFirst = false;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (!sentFirst) {
						sentFirst = true;
						controller.enqueue(part1);
						return;
					}
					stalledAtChunk2.resolve();
					return Promise.withResolvers<void>().promise;
				},
			});
			return Promise.resolve(
				new Response(body, {
					status: 200,
					headers: { "content-length": String(fullBytes.byteLength) },
				}),
			);
		});

		const downloadHandler = handleMap.get(IPC_COMMANDS.UPDATER_DOWNLOAD)!;
		const partialPath = path.join(tempDir, `${dmgName}.partial`);
		const nextImmediate = () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(() => resolve());
			return promise;
		};
		const firstAttempt = downloadHandler() as Promise<UpdateStatus>;
		// Wait until chunk 1 has flushed to `.partial` and the loop has armed the chunk-2 stall timer.
		await stalledAtChunk2.promise;
		while (((await fs.stat(partialPath).catch(() => null))?.size ?? 0) < part1.byteLength) {
			await nextImmediate();
		}
		await nextImmediate();
		await nextImmediate();
		await vi.advanceTimersByTimeAsync(DOWNLOAD_STALL_TIMEOUT_MS);
		const stalledResult = await firstAttempt;
		expect(firstSignal?.aborted).toBe(true);
		expect(stalledResult).toMatchObject({ state: "error", code: "download-failed" });

		// Partial file MUST remain on disk with part 1 intact for Range resume!
		expect(Buffer.from(await fs.readFile(partialPath))).toEqual(part1);

		// Re-enter available state and retry: must send Range: bytes=12- and complete SHA-512 verification.
		updaterEvents.emit("update-available", updateInfo);
		let seenRangeHeader: string | undefined;
		netFetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
			const headers = init?.headers as Record<string, string> | undefined;
			seenRangeHeader = headers?.range;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(part2);
					controller.close();
				},
			});
			return Promise.resolve(
				new Response(body, {
					status: 206,
					headers: {
						"content-length": String(part2.byteLength),
						"content-range": `bytes ${part1.byteLength}-${fullBytes.byteLength - 1}/${fullBytes.byteLength}`,
					},
				}),
			);
		});

		const resumedResult = (await downloadHandler()) as UpdateStatus;
		expect(seenRangeHeader).toBe(`bytes=${part1.byteLength}-`);
		expect(resumedResult).toEqual({ state: "downloaded", version: "1.2.4", mode: "manual" });
		expect(Buffer.from(await fs.readFile(path.join(tempDir, dmgName)))).toEqual(fullBytes);
	});
});
