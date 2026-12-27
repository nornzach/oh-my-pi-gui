/**
 * GitHub release updates with two macOS installation paths:
 *
 * - certificate-signed builds keep electron-updater/Squirrel's staged ZIP
 *   replacement flow;
 * - ad-hoc-signed builds download the architecture-matched DMG, verify its
 *   release-metadata SHA-512, and hand replacement to Finder.
 *
 * Downloads remain user-initiated and report progress through one shared
 * renderer state machine. An interrupted transfer keeps its `.partial` and
 * continues from that offset on the next attempt.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { app, BrowserWindow, ipcMain, net, shell } from "electron";
import type { UpdateInfo } from "electron-updater";
import pkg from "electron-updater";
import type { UpdateErrorCode, UpdateInstallMode, UpdateStatus } from "../shared/ipc-types";
import { IPC_COMMANDS, IPC_EVENTS } from "../shared/ipc-types";
import { cancelPendingQuitApproval, requestQuitWithTrigger } from "./app-quit";
import { mainT } from "./i18n";
import {
	hasStableMacSigningIdentity,
	installerPartialPath,
	type MacInstallerArchitecture,
	type MacInstallerAsset,
	planInstallerTransfer,
	selectMacInstaller,
	settleIncompleteUpdateCheck,
	sha512FileBase64,
	sweepInstallerPartials,
} from "./updater-state";

const { autoUpdater } = pkg;

class UpdateFailure extends Error {
	constructor(
		readonly code: UpdateErrorCode,
		message: string,
	) {
		super(message);
		this.name = "UpdateFailure";
	}
}

function failureStatus(error: unknown, showInBanner: boolean): UpdateStatus {
	const code = error instanceof UpdateFailure ? error.code : undefined;
	return {
		state: "error",
		message: error instanceof Error ? error.message : String(error),
		...(code ? { code } : {}),
		showInBanner,
	};
}

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const CODESIGN_PROBE_TIMEOUT_MS = 4_000;
export const UPDATE_CHECK_TIMEOUT_MS = 60_000;
export const DOWNLOAD_CONNECT_TIMEOUT_MS = 30_000;
export const DOWNLOAD_STALL_TIMEOUT_MS = 45_000;
const RELEASE_DOWNLOAD_BASE = "https://github.com/nornzach/oh-my-pi-gui/releases/download/";
const PROGRESS_INTERVAL_MS = 100;

/**
 * App version for the updates row. `app.getVersion()` reads the HOST
 * package.json — the Electron binary's own when unpacked (dev shows
 * "36.9.5"), so dev resolves the project's package.json from the bundle
 * location instead. Packaged builds keep app.getVersion().
 */
export function appVersion(): string {
	if (app.isPackaged) return app.getVersion();
	try {
		// out/main/index.js → ../../package.json (dev bundle layout).
		const raw = fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && "version" in parsed && typeof parsed.version === "string") {
			return parsed.version;
		}
	} catch {}
	return app.getVersion();
}

/** Current status, replayed to any window that asks (renderer boot/refresh). */
let current: UpdateStatus = { state: "idle" };
let installMode: UpdateInstallMode = "automatic";
let installModePromise: Promise<UpdateInstallMode> | null = null;
let activeUpdate: UpdateInfo | undefined;
let manualInstaller: MacInstallerAsset | undefined;
let downloadedInstallerPath: string | undefined;
let initialPassiveCheckTimer: NodeJS.Timeout | null = null;
let periodicPassiveCheckTimer: NodeJS.Timeout | null = null;

/** Test seam: reset module-level updater state and clear scheduled check timers. */
export function resetUpdaterStateForTest(): void {
	if (initialPassiveCheckTimer !== null) {
		clearTimeout(initialPassiveCheckTimer);
		initialPassiveCheckTimer = null;
	}
	if (periodicPassiveCheckTimer !== null) {
		clearInterval(periodicPassiveCheckTimer);
		periodicPassiveCheckTimer = null;
	}
	current = { state: "idle" };
	installMode = "automatic";
	installModePromise = null;
	activeUpdate = undefined;
	manualInstaller = undefined;
	downloadedInstallerPath = undefined;
}

function resolveInstallMode(): Promise<UpdateInstallMode> {
	if (installModePromise) return installModePromise;
	if (process.platform !== "darwin") {
		installMode = "automatic";
		installModePromise = Promise.resolve("automatic");
		return installModePromise;
	}

	// Test seam for unpackaged preview builds; never overrides a release bundle.
	if (!app.isPackaged) {
		const override = process.env.OMP_DEV_UPDATE_MODE;
		if (override === "automatic" || override === "manual") {
			installMode = override;
			installModePromise = Promise.resolve(override);
			return installModePromise;
		}
	}

	const { promise, resolve } = Promise.withResolvers<UpdateInstallMode>();
	execFile(
		"/usr/bin/codesign",
		["-dv", "--verbose=4", process.execPath],
		{ encoding: "utf8", timeout: CODESIGN_PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
		(error, stdout, stderr) => {
			const mode: UpdateInstallMode = error
				? "manual"
				: hasStableMacSigningIdentity(`${stdout}${stderr}`)
					? "automatic"
					: "manual";
			installMode = mode;
			resolve(mode);
		},
	);
	installModePromise = promise;
	return promise;
}

function availableDownloadPath(fileName: string): string {
	const downloadsDirectory = app.getPath("downloads");
	const extension = path.extname(fileName);
	const stem = path.basename(fileName, extension);
	let candidate = path.join(downloadsDirectory, fileName);
	for (let suffix = 2; fs.existsSync(candidate); suffix += 1) {
		candidate = path.join(downloadsDirectory, `${stem} (${suffix})${extension}`);
	}
	return candidate;
}

async function fileSize(filePath: string): Promise<number> {
	try {
		return (await fs.promises.stat(filePath)).size;
	} catch {
		return 0;
	}
}

async function openManualInstaller(filePath: string): Promise<void> {
	shell.showItemInFolder(filePath);
	const openError = await shell.openPath(filePath);
	if (openError) throw new UpdateFailure("open-installer-failed", mainT("updates.openInstallerFailed"));
}

async function fetchWithConnectTimeout(
	url: string,
	init: RequestInit,
	controller: AbortController,
	timeoutMs: number,
): Promise<Response> {
	const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
	let timedOut = false;
	const timeoutError = new UpdateFailure("download-failed", `${mainT("updates.downloadFailed")} (timeout)`);
	const timer = setTimeout(() => {
		timedOut = true;
		rejectTimeout(timeoutError);
		controller.abort();
	}, timeoutMs);
	timer.unref?.();
	const fetchPromise = net.fetch(url, { ...init, signal: controller.signal });
	fetchPromise.catch(() => {});
	try {
		const response = await Promise.race([fetchPromise, timeoutPromise]);
		if (timedOut) throw timeoutError;
		return response;
	} finally {
		clearTimeout(timer);
	}
}

async function readChunkWithStallTimeout(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	controller: AbortController,
	timeoutMs: number,
): Promise<{ done: true; value?: undefined } | { done: false; value: Uint8Array }> {
	const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
	let timedOut = false;
	const timeoutError = new UpdateFailure("download-failed", `${mainT("updates.downloadFailed")} (timeout)`);
	const timer = setTimeout(() => {
		timedOut = true;
		// Reject BEFORE aborting/cancelling the reader: WHATWG ReadableStream
		// resolves pending `reader.read()` with `{ done: true }` synchronously
		// on `cancel()`, which would otherwise exit the loop and trigger a false
		// SHA-512 hash-mismatch that deletes the resumable `.partial` file.
		rejectTimeout(timeoutError);
		controller.abort();
		void reader.cancel().catch(() => {});
	}, timeoutMs);
	timer.unref?.();
	const readPromise = reader.read();
	readPromise.catch(() => {});
	try {
		const chunk = (await Promise.race([readPromise, timeoutPromise])) as
			| { done: true; value?: undefined }
			| { done: false; value: Uint8Array };
		if (timedOut) throw timeoutError;
		return chunk;
	} finally {
		clearTimeout(timer);
	}
}

async function checkForUpdatesBounded(timeoutMs = UPDATE_CHECK_TIMEOUT_MS): Promise<void> {
	const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		rejectTimeout(new UpdateFailure("no-result", mainT("updates.noResult")));
	}, timeoutMs);
	timer.unref?.();
	const checkPromise = Promise.resolve().then(() => autoUpdater.checkForUpdates());
	// Swallow any late rejection if autoUpdater settles after our watchdog fired.
	checkPromise.catch(() => {});
	try {
		await Promise.race([checkPromise, timeoutPromise]);
	} finally {
		clearTimeout(timer);
	}
}

async function downloadManualInstaller(version: string, asset: MacInstallerAsset): Promise<void> {
	const destinationPath = availableDownloadPath(asset.name);
	const partialPath = installerPartialPath(destinationPath);
	const assetUrl = `${RELEASE_DOWNLOAD_BASE}v${encodeURIComponent(version)}/${encodeURIComponent(asset.name)}`;
	// Partials of releases this one superseded can never be continued.
	await sweepInstallerPartials(path.dirname(partialPath), partialPath);

	let existing = await fileSize(partialPath);
	if (asset.size !== undefined && existing > asset.size) {
		await fs.promises.rm(partialPath, { force: true });
		existing = 0;
	}
	// If a prior transfer already wrote all `asset.size` bytes to `.partial` and crashed
	// before renaming, verify SHA-512 directly instead of issuing a 416 Range request.
	const alreadyComplete = asset.size !== undefined && asset.size > 0 && existing === asset.size;
	if (!alreadyComplete) {
		const controller = new AbortController();
		const response = await fetchWithConnectTimeout(
			assetUrl,
			existing > 0 ? { headers: { range: `bytes=${existing}-` } } : {},
			controller,
			DOWNLOAD_CONNECT_TIMEOUT_MS,
		);
		const plan = planInstallerTransfer(existing, {
			status: response.status,
			contentRange: response.headers.get("content-range") ?? undefined,
		});
		if (!response.ok || !response.body) {
			// A 416 means the offset is past the release's bytes, so the partial could
			// never complete; everything else leaves it for the next attempt.
			if (response.status === 416) await fs.promises.rm(partialPath, { force: true });
			throw new UpdateFailure("download-failed", `${mainT("updates.downloadFailed")} (${response.status})`);
		}

		const contentLength = Number(response.headers.get("content-length"));
		const total = asset.size ?? (Number.isFinite(contentLength) ? contentLength + plan.offset : 0);
		const startedAt = performance.now();
		let transferred = plan.offset;
		let lastProgressAt = 0;
		const file = await fs.promises.open(partialPath, plan.append ? "a" : "w");

		try {
			const reader = response.body.getReader();
			for (;;) {
				const { done, value } = await readChunkWithStallTimeout(reader, controller, DOWNLOAD_STALL_TIMEOUT_MS);
				if (done) break;
				let offset = 0;
				while (offset < value.byteLength) {
					const { bytesWritten } = await file.write(value, offset, value.byteLength - offset);
					offset += bytesWritten;
				}
				transferred += value.byteLength;
				const now = performance.now();
				if (now - lastProgressAt >= PROGRESS_INTERVAL_MS || (total > 0 && transferred === total)) {
					const elapsedSeconds = Math.max((now - startedAt) / 1000, 0.001);
					broadcast({
						state: "downloading",
						version,
						mode: "manual",
						percent: total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0,
						bytesPerSecond: Math.round(transferred / elapsedSeconds),
						transferred,
						total,
					});
					lastProgressAt = now;
				}
			}
			await file.sync();
		} finally {
			// Bytes already written stay: an interrupted or stalled transfer resumes via Range.
			await file.close();
		}
	}

	if ((await sha512FileBase64(partialPath)) !== asset.sha512) {
		await fs.promises.rm(partialPath, { force: true });
		throw new UpdateFailure("hash-mismatch", mainT("updates.hashMismatch"));
	}

	await fs.promises.rename(partialPath, destinationPath);
	downloadedInstallerPath = destinationPath;
	await openManualInstaller(destinationPath);
	broadcast({ state: "downloaded", version, mode: "manual" });
}

function broadcast(status: UpdateStatus): void {
	current = status;
	for (const win of BrowserWindow.getAllWindows()) {
		if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
			win.webContents.send(IPC_EVENTS.UPDATER_STATUS, status);
		}
	}
}

/** Release-notes excerpt for the banner; updater carries HTML/markdown-ish notes. */
function notesOf(info: { releaseNotes?: unknown }): string | undefined {
	const notes = info.releaseNotes;
	if (typeof notes === "string") return notes.slice(0, 500);
	if (Array.isArray(notes)) {
		const first = notes[0] as { note?: string } | undefined;
		return first?.note?.slice(0, 500);
	}
	return undefined;
}

export function setupUpdater(): void {
	// Installs interrupted by older builds keyed the partial by process id, which
	// nothing could ever continue — those orphans are the only debris a startup
	// sweep can identify for sure.
	if (process.platform === "darwin") void sweepInstallerPartials(app.getPath("downloads"));
	autoUpdater.autoDownload = false;
	autoUpdater.autoInstallOnAppQuit = false;
	const modeReady = resolveInstallMode().then(mode => {
		autoUpdater.autoInstallOnAppQuit = mode === "automatic";
		return mode;
	});
	// Dev/preview verification gate: electron-updater skips unpackaged apps
	// unless forced. Pair with OMP_DEV_UPDATE_MODE=manual to exercise the DMG path.
	if (process.env.OMP_DEV_UPDATE_CHECK === "1") autoUpdater.forceDevUpdateConfig = true;

	const isTransferActiveOrReady = () => current.state === "downloading" || current.state === "downloaded";

	autoUpdater.on("checking-for-update", () => {
		if (isTransferActiveOrReady()) return;
		broadcast({ state: "checking" });
	});
	autoUpdater.on("update-available", info => {
		if (isTransferActiveOrReady()) return;
		activeUpdate = info;
		manualInstaller = undefined;
		downloadedInstallerPath = undefined;
		if (installMode === "manual") {
			const architecture: MacInstallerArchitecture | undefined =
				process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : undefined;
			if (!architecture) {
				broadcast({
					state: "error",
					message: mainT("updates.unsupportedArchitecture"),
					code: "unsupported-architecture",
				});
				return;
			}
			manualInstaller = selectMacInstaller(info.files, info.version, architecture);
			if (!manualInstaller) {
				broadcast({ state: "error", message: mainT("updates.installerMissing"), code: "installer-missing" });
				return;
			}
		}
		broadcast({ state: "available", version: info.version, notes: notesOf(info), mode: installMode });
	});
	autoUpdater.on("update-not-available", () => {
		if (isTransferActiveOrReady()) return;
		broadcast({ state: "not-available", version: appVersion() });
	});
	autoUpdater.on("download-progress", progress => {
		if (installMode !== "automatic") return;
		broadcast({
			state: "downloading",
			version: activeUpdate?.version ?? appVersion(),
			mode: "automatic",
			percent: Math.round(progress.percent),
			bytesPerSecond: progress.bytesPerSecond,
			transferred: progress.transferred,
			total: progress.total,
		});
	});
	autoUpdater.on("update-downloaded", info =>
		broadcast({ state: "downloaded", version: info.version, mode: "automatic" }),
	);
	autoUpdater.on("error", error => {
		// Never let a background check failure overwrite a ready-to-install update
		// or an active manual DMG download handled outside electron-updater.
		if (current.state === "downloaded" || (current.state === "downloading" && current.mode === "manual")) return;
		// If quitAndInstall failed internally without quitting, release the quit latch.
		cancelPendingQuitApproval();
		// Passive poll failures remain unobtrusive. Explicit IPC actions catch
		// and rebroadcast the same failure as user-visible.
		broadcast(failureStatus(error, false));
	});

	ipcMain.handle(IPC_COMMANDS.UPDATER_CHECK, async () => {
		// Never clobber an active download or a ready-to-install downloaded update.
		if (isTransferActiveOrReady() || current.state === "checking") return current;
		broadcast({ state: "checking" });
		try {
			await modeReady;
			await checkForUpdatesBounded();
			const settled = settleIncompleteUpdateCheck(current, true, mainT("updates.noResult"));
			if (settled !== current) broadcast(settled);
		} catch (error) {
			broadcast(failureStatus(error, true));
		}
		return current;
	});
	ipcMain.handle(IPC_COMMANDS.UPDATER_DOWNLOAD, async () => {
		if (current.state !== "available") return current;
		const targetVersion = current.version;
		const targetMode = current.mode;
		try {
			if (targetMode === "manual") {
				if (!manualInstaller) throw new UpdateFailure("installer-missing", mainT("updates.installerMissing"));
				broadcast({
					state: "downloading",
					version: targetVersion,
					mode: "manual",
					percent: 0,
					bytesPerSecond: 0,
					transferred: 0,
					total: manualInstaller.size ?? 0,
				});
				await downloadManualInstaller(activeUpdate?.version ?? targetVersion, manualInstaller);
			} else {
				// Transition out of "available" synchronously BEFORE awaiting so rapid double-clicks
				// or multiple windows cannot invoke autoUpdater.downloadUpdate() concurrently.
				broadcast({
					state: "downloading",
					version: targetVersion,
					mode: "automatic",
					percent: 0,
					bytesPerSecond: 0,
					transferred: 0,
					total: 0,
				});
				await autoUpdater.downloadUpdate();
			}
		} catch (error) {
			broadcast(failureStatus(error, true));
		}
		return current;
	});
	ipcMain.handle(IPC_COMMANDS.UPDATER_APPLY, async () => {
		if (current.state !== "downloaded") return;
		if (current.mode === "manual") {
			if (!downloadedInstallerPath) {
				broadcast({
					state: "error",
					message: mainT("updates.installerMissing"),
					code: "installer-missing",
					showInBanner: true,
				});
				return;
			}
			try {
				await openManualInstaller(downloadedInstallerPath);
			} catch (error) {
				broadcast(failureStatus(error, true));
			}
			return;
		}
		await requestQuitWithTrigger(() => autoUpdater.quitAndInstall());
	});
	ipcMain.handle(IPC_COMMANDS.UPDATER_GET_STATUS, () => current);
	ipcMain.handle(IPC_COMMANDS.UPDATER_VERSION, () => appVersion());

	// First check once the app settles; then every 4h (never clobbering active/downloaded updates).
	const runPassiveCheck = (resetToIdleOnError: boolean) => {
		if (isTransferActiveOrReady() || current.state === "checking") return;
		modeReady
			.then(() => {
				if (isTransferActiveOrReady() || current.state === "checking") return;
				return checkForUpdatesBounded();
			})
			.then(() => {
				if (isTransferActiveOrReady()) return;
				const settled = settleIncompleteUpdateCheck(current, false);
				if (settled !== current) broadcast(settled);
			})
			.catch(() => {
				if (resetToIdleOnError && !isTransferActiveOrReady()) broadcast({ state: "idle" });
			});
	};
	initialPassiveCheckTimer = setTimeout(() => {
		initialPassiveCheckTimer = null;
		runPassiveCheck(true);
	}, 3000);
	initialPassiveCheckTimer.unref?.();
	periodicPassiveCheckTimer = setInterval(() => runPassiveCheck(false), CHECK_INTERVAL_MS);
	periodicPassiveCheckTimer.unref?.();
}
