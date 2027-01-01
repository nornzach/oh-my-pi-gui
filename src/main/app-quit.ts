/**
 * The quit latch: everything that ends the process goes through `requestQuit()`,
 * and `before-quit` refuses unless the run is already approved. Without this,
 * ⌘Q SIGTERMs every in-flight agent run with no word to the user.
 */
import { app, BrowserWindow, dialog, type MessageBoxOptions, type MessageBoxSyncOptions } from "electron";
import { hasUnsavedFileDrafts } from "./file-draft-guard";
import { getMainLanguage, mainT } from "./i18n";
import { isQuickLauncherWindow } from "./quick-launcher";
import { assessQuitRisk, type QuitRisk, quitNeedsConfirmation, type WindowTabFact } from "./quit-guard";
import { isScreenAskWindow } from "./screen-ask";

let approved = false;
let asking = false;
let pendingIdleQuit = false;
let cleanedUp = false;
let inventory: () => WindowTabFact[] = () => [];
let runningTasks: () => number = () => 0;
let teardownRef: () => void = () => {};

/** True after the user (or a restart prompt) approved the quit. */
export function isQuitting(): boolean {
	return approved;
}

/**
 * Pick an on-screen parent window for a quit/draft confirmation modal.
 * If all windows are hidden in the tray or minimized, reveal one first so
 * Windows/Linux never strands the confirmation dialog parentless behind other apps.
 */
function resolveDialogOwner(explicit?: BrowserWindow, preferDirtyDraftWindow = false): BrowserWindow | null {
	const isAuxWindow = (win: BrowserWindow) => isQuickLauncherWindow(win) || isScreenAskWindow(win);
	const liveWindows = BrowserWindow.getAllWindows().filter(
		win => !win.isDestroyed() && !isAuxWindow(win) && win.isFocusable(),
	);
	const focused = BrowserWindow.getFocusedWindow();
	const usableFocused = focused && !focused.isDestroyed() && !isAuxWindow(focused) ? focused : null;
	const dirtyOwner = preferDirtyDraftWindow
		? (liveWindows.find(win => hasUnsavedFileDrafts(win.webContents.id)) ?? null)
		: null;
	const candidate =
		(explicit && !explicit.isDestroyed() && !isAuxWindow(explicit) ? explicit : null) ??
		dirtyOwner ??
		usableFocused ??
		liveWindows[0] ??
		null;
	if (!candidate) return null;
	if (candidate.isMinimized()) candidate.restore();
	if (!candidate.isVisible()) candidate.show();
	candidate.focus();
	return candidate;
}

/** Confirm before closing a window, or every window when quitting the app. */
export function confirmDiscardFileDrafts(owner?: BrowserWindow): boolean {
	if (!hasUnsavedFileDrafts(owner?.webContents.id)) return true;
	const language = getMainLanguage();
	const target = resolveDialogOwner(owner, !owner);
	const options: MessageBoxSyncOptions = {
		type: "warning",
		buttons: [mainT("quit.discardFiles", language), mainT("quit.keepWorking", language)],
		defaultId: 1,
		cancelId: 1,
		message: mainT("quit.unsavedFiles", language),
		detail: mainT("quit.unsavedFilesBody", language),
	};
	const wasAsking = asking;
	asking = true;
	try {
		return (target ? dialog.showMessageBoxSync(target, options) : dialog.showMessageBoxSync(options)) === 0;
	} finally {
		asking = wasAsking;
	}
}

export interface CloseWindowWorkOptions {
	/**
	 * True when closing this window will quit the entire app (e.g. closing the
	 * last live window on Windows/Linux with `closeToTray: false`), so active
	 * local bots and scheduled tasks are confirmed BEFORE the window closes.
	 */
	willQuitAppOnClose?: boolean;
}

/**
 * Confirm before closing a single window that still owns running agent turns,
 * or (when closing the last window will quit the app on Windows/Linux) any
 * active background local bots or scheduled tasks.
 */
export function confirmCloseWindowWithRunningWork(owner: BrowserWindow, options?: CloseWindowWorkOptions): boolean {
	if (approved || owner.isDestroyed()) return true;
	if (asking) return false;
	const winTabs = inventory().filter(tab => tab.windowId === owner.webContents.id);
	const working = winTabs.filter(tab => tab.inFlight).length;
	const willQuitApp = options?.willQuitAppOnClose === true;
	const tasks = willQuitApp ? runningTasks() : 0;
	if (working === 0 && tasks === 0) return true;
	const language = getMainLanguage();
	const target = resolveDialogOwner(owner, false);
	const detail = [
		working > 0 ? mainT("quit.workingBody", language, { working, total: winTabs.length, windows: 1 }) : null,
		tasks > 0 ? mainT("quit.runningTasks", language, { count: tasks }) : null,
	]
		.filter(line => line !== null)
		.join("\n\n");
	const dialogOptions: MessageBoxSyncOptions = {
		type: "warning",
		buttons: [mainT("quit.quitAnyway", language), mainT("quit.keepWorking", language)],
		defaultId: 1,
		cancelId: 1,
		message: mainT("quit.workingTitle", language),
		detail,
	};
	asking = true;
	try {
		const confirmed =
			(target ? dialog.showMessageBoxSync(target, dialogOptions) : dialog.showMessageBoxSync(dialogOptions)) === 0;
		if (confirmed && willQuitApp) {
			// Closing the last window on Windows/Linux with closeToTray: false will
			// end the process. Approve the quit latch now and trigger app.quit() on
			// the next turn after close persistence finishes so before-quit never
			// prompts a second time for the exact same running tasks.
			approved = true;
			setImmediate(() => app.quit());
		}
		return confirmed;
	} finally {
		asking = false;
	}
}

function runTeardownOnce(): void {
	if (cleanedUp) return;
	cleanedUp = true;
	teardownRef();
}

/** Roll back an approved quit latch if an external trigger (e.g. autoUpdater) failed before teardown. */
export function cancelPendingQuitApproval(): void {
	if (!cleanedUp) approved = false;
}

export function requestQuit(beforeQuit?: () => void): void {
	if (approved) return;
	if (!confirmDiscardFileDrafts()) return;
	approved = true;
	beforeQuit?.();
	app.quit();
}

/**
 * Approve an OS-initiated shutdown/logoff without popping modals or cancelling
 * `before-quit`, running teardown once so background processes close cleanly.
 */
export function approveSystemShutdown(): void {
	approved = true;
	runTeardownOnce();
	app.quit();
}

/**
 * Confirm active work and unsaved drafts BEFORE running a custom quit trigger
 * (such as `autoUpdater.quitAndInstall()`), so the installer never launches
 * before the user approves quitting. Teardown still runs in `before-quit` once
 * the trigger actually quits the app; if the trigger throws, approval rolls back.
 */
export async function requestQuitWithTrigger(trigger: () => void): Promise<boolean> {
	if (approved || asking) return false;
	asking = true;
	try {
		const risk = quitRisk();
		if (quitNeedsConfirmation(risk)) {
			const language = getMainLanguage();
			const owner = resolveDialogOwner();
			const options: MessageBoxOptions = {
				type: "warning",
				buttons: [mainT("quit.quitAnyway", language), mainT("quit.keepWorking", language)],
				defaultId: 1,
				cancelId: 1,
				message: mainT("quit.workingTitle", language),
				detail: [
					risk.workingTabs > 0
						? mainT("quit.workingBody", language, {
								working: risk.workingTabs,
								total: risk.totalTabs,
								windows: risk.workingWindows,
							})
						: null,
					risk.runningTasks > 0 ? mainT("quit.runningTasks", language, { count: risk.runningTasks }) : null,
				]
					.filter(line => line !== null)
					.join("\n\n"),
			};
			const result = await (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options));
			if (approved || result.response !== 0) return false;
		}
		if (approved || !confirmDiscardFileDrafts()) return false;
	} finally {
		asking = false;
	}
	approved = true;
	try {
		trigger();
	} catch (error) {
		cancelPendingQuitApproval();
		throw error;
	}
	return true;
}

/** What a quit right now would cost. The resource-change restart quotes it. */
export function quitRisk(): QuitRisk {
	return assessQuitRisk(inventory(), runningTasks());
}

/**
 * Register the `before-quit` gate. `tabInventory` reports what the sidecars are
 * doing, `teardown` runs exactly once per approved quit.
 */
export function installQuitGuard(
	tabInventory: () => WindowTabFact[],
	teardown: () => void,
	scheduledRuns: () => number = () => 0,
): void {
	inventory = tabInventory;
	runningTasks = scheduledRuns;
	teardownRef = teardown;
	app.on("before-quit", event => {
		if (approved) {
			runTeardownOnce();
			return;
		}
		event.preventDefault();
		// ⌘Q pressed again while the dialog is open: the app must not queue a
		// second modal, and it must not quit.
		if (asking) return;
		const risk = quitRisk();
		if (!quitNeedsConfirmation(risk)) {
			if (!pendingIdleQuit) {
				pendingIdleQuit = true;
				setImmediate(() => {
					pendingIdleQuit = false;
					requestQuit();
				});
			}
			return;
		}
		asking = true;
		const language = getMainLanguage();
		const owner = resolveDialogOwner();
		const options: MessageBoxOptions = {
			type: "warning",
			buttons: [mainT("quit.quitAnyway", language), mainT("quit.keepWorking", language)],
			defaultId: 1,
			cancelId: 1,
			message: mainT("quit.workingTitle", language),
			detail: [
				risk.workingTabs > 0
					? mainT("quit.workingBody", language, {
							working: risk.workingTabs,
							total: risk.totalTabs,
							windows: risk.workingWindows,
						})
					: null,
				risk.runningTasks > 0 ? mainT("quit.runningTasks", language, { count: risk.runningTasks }) : null,
			]
				.filter(line => line !== null)
				.join("\n\n"),
		};
		void (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options))
			.then(result => {
				asking = false;
				if (result.response === 0) requestQuit();
			})
			.catch(() => {
				asking = false;
			});
	});
}
