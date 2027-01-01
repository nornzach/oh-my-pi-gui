/**
 * Multi-window management for the omp GUI.
 * Creates sandboxed BrowserWindows with persisted state via electron-store.
 */

import * as fs from "node:original-fs";
import { join } from "node:path";
import {
	app,
	BrowserWindow,
	type BrowserWindowConstructorOptions,
	dialog,
	Menu,
	type MessageBoxOptions,
	nativeTheme,
	screen,
	shell,
} from "electron";
import type { BotOpenTarget } from "../shared/bot-protocol";
import {
	type CaptionColors,
	type DeepLinkPayload,
	IPC_EVENTS,
	type RunProgressState,
	type SessionKind,
} from "../shared/ipc-types";
import {
	approveSystemShutdown,
	confirmCloseWindowWithRunningWork,
	confirmDiscardFileDrafts,
	isQuitting,
	quitRisk,
	requestQuit,
} from "./app-quit";
import {
	isWindowShown,
	shouldHideWindowOnClose,
	shouldPersistWindowBounds,
	shouldQuitWhenAllWindowsClosed,
} from "./close-to-tray";
import { relaunchArguments } from "./deep-link";
import { editableContextMenuTemplate } from "./editable-context-menu";
import { setWindowFileDrafts } from "./file-draft-guard";
import { markGpuShutdownInProgress } from "./gpu-fallback";
import { getMainLanguage, mainT } from "./i18n";
import { getSharedStoreCache, type MainPrefsCache } from "./prefs-cache";
import {
	type ApplicationResourceIdentity,
	applicationResourcesChanged,
	isRendererProcessCrash,
	type RendererFailure,
	shouldReloadRenderer,
	shouldRestartForChangedResources,
} from "./renderer-recovery";
import { runtimeLogPath, writeRuntimeLog } from "./runtime-log";
import { type Rect, restoreWithinDisplays } from "./window-bounds";

interface WindowState {
	x?: number;
	y?: number;
	width: number;
	height: number;
	isMaximized?: boolean;
}

interface StoreSchema {
	windowState: WindowState;
	captionColors?: CaptionColors;
	[key: string]: unknown;
}

const DEFAULT_WIDTH = 1400;
const DEFAULT_HEIGHT = 900;
const MIN_WIDTH = 800;
const MIN_HEIGHT = 600;
/** The header row the window controls sit in; the renderer lays out around them (`--omp-caption-*`). */
const CAPTION_HEIGHT = 36;

/** Work areas with the primary display first — it is the recentering target. */
/** The window's page address for logs; a window can close while its renderer's events still arrive. */
function windowUrl(win: BrowserWindow): string {
	return win.isDestroyed() || win.webContents.isDestroyed() ? "" : win.webContents.getURL();
}

function displayWorkAreas(): Rect[] {
	return [screen.getPrimaryDisplay().workArea, ...screen.getAllDisplays().map(display => display.workArea)];
}

export interface WindowRecord {
	win: BrowserWindow;
	/** Stable id for routing/logging; equals win.webContents.id. */
	id: number;
	cwd: string;
	/**
	 * Session to switch to once the renderer is up (set when a window is opened
	 * for a specific session). The renderer pulls this on boot and performs the
	 * switch itself (switch_session + hydrate), which avoids the race where the
	 * main process switches before/after the renderer's boot hydration.
	 */
	pendingSessionPath?: string;
	/** Links the renderer has yet to pull: the one that started the app comes before the renderer listens. */
	deepLinks: DeepLinkPayload[];
	/** Queued Bot/Group navigation target awaiting cold-start renderer mount (W2-15). */
	pendingBotOpenTarget?: BotOpenTarget;
	/** True after this window's renderer mounts and consumes pending Bot open targets via IPC. */
	botTargetListenerReady?: boolean;
}

/**
 * Spawn a window with its own sidecar (index.ts's pool-backed helper). With no
 * target it restores the saved session, else opens the GUI-owned workspace; an
 * explicit but empty cwd falls back to resolveInitialCwd. Neither path can land
 * on a bare process.cwd(), which is "/" for Finder-launched apps. `kind` is the
 * target session file's stamped kind (OPEN_NEW_WINDOW resolves it from the
 * session index); omitted = agent.
 */
export type SpawnWindow = (cwd?: string, pendingSessionPath?: string, kind?: SessionKind) => BrowserWindow | null;

export interface WindowManagerOptions {
	shouldCloseToTray?: () => boolean;
	/** Called right before a window closes or hides (e.g. flush debounced tab layouts while the window is still live). */
	onBeforeWindowClose?: () => void;
}

export class WindowManager {
	#records = new Map<number, WindowRecord>();
	#store: MainPrefsCache<StoreSchema>;
	#shouldCloseToTray: () => boolean;
	#onBeforeWindowClose: () => void;
	#resourceArchivePath = app.isPackaged ? join(process.resourcesPath, "app.asar") : null;
	#launchResourceIdentity = this.#readResourceIdentity();
	#resourceRestartScheduled = false;
	#windowClosedListeners = new Set<(record: WindowRecord) => void>();
	#fallbackPendingBotOpenTarget: BotOpenTarget | null = null;
	/**
	 * Subscribe to window teardown (tray aggregates, tab-layout persistence).
	 * A listener set rather than one slot because more than one consumer needs
	 * it — returns the unsubscribe function.
	 */
	subscribeWindowClosed(listener: (record: WindowRecord) => void): () => void {
		this.#windowClosedListeners.add(listener);
		return () => this.#windowClosedListeners.delete(listener);
	}

	constructor(options?: WindowManagerOptions) {
		this.#store = getSharedStoreCache<StoreSchema>("window-state");
		this.#shouldCloseToTray = options?.shouldCloseToTray ?? (() => false);
		this.#onBeforeWindowClose = options?.onBeforeWindowClose ?? (() => {});
	}

	createWindow(opts: { cwd: string; pendingSessionPath?: string }): BrowserWindow {
		const cwd = opts.cwd;
		const saved = this.#store.get("windowState", {
			width: DEFAULT_WIDTH,
			height: DEFAULT_HEIGHT,
		});

		// Cascade parallel windows: all windows share one persisted geometry, so
		// offset each additional window by a fixed step or N windows stack exactly
		// on top of each other and the user can't tell more than one opened.
		const cascade = this.getAllWindows().length;
		const offset = cascade * 28;

		// A display that has been unplugged since the geometry was saved takes the
		// title bar with it: the window comes back unreachable.
		const geometry: { x?: number; y?: number; width: number; height: number } =
			saved.x === undefined || saved.y === undefined
				? { width: saved.width, height: saved.height }
				: restoreWithinDisplays(
						{ x: saved.x + offset, y: saved.y + offset, width: saved.width, height: saved.height },
						displayWorkAreas(),
					);

		const win = new BrowserWindow({
			x: geometry.x,
			y: geometry.y,
			width: geometry.width,
			height: geometry.height,
			minWidth: MIN_WIDTH,
			minHeight: MIN_HEIGHT,
			show: false,
			...this.#captionOptions(),
			webPreferences: {
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
				spellcheck: true,
				preload: join(__dirname, "../preload/index.cjs"),
			},
		});

		win.webContents.on("context-menu", (_event, params) => {
			const template = editableContextMenuTemplate(params, mainT("menu.addToDictionary", getMainLanguage()), {
				replaceMisspelling: suggestion => win.webContents.replaceMisspelling(suggestion),
				addToDictionary: word => win.webContents.session.addWordToSpellCheckerDictionary(word),
			});
			if (template.length > 0) Menu.buildFromTemplate(template).popup({ window: win });
		});

		if (saved.isMaximized) {
			win.maximize();
		}

		const record: WindowRecord = {
			win,
			id: win.webContents.id,
			cwd,
			pendingSessionPath: opts.pendingSessionPath,
			deepLinks: [],
		};
		this.#records.set(record.id, record);
		this.#observeRuntimeFailures(record);

		this.#loadRenderer(win);

		win.once("ready-to-show", () => {
			win.show();
		});

		win.on("enter-full-screen", () => {
			if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
				win.webContents.send(IPC_EVENTS.WINDOW_FULLSCREEN, true);
			}
		});
		win.on("leave-full-screen", () => {
			if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
				win.webContents.send(IPC_EVENTS.WINDOW_FULLSCREEN, false);
			}
		});
		win.on("app-command", (_event, cmd) => {
			if (win.isDestroyed() || win.webContents.isDestroyed()) return;
			if (cmd === "browser-backward") {
				win.webContents.send(IPC_EVENTS.APP_NAVIGATE_HISTORY, -1);
			} else if (cmd === "browser-forward") {
				win.webContents.send(IPC_EVENTS.APP_NAVIGATE_HISTORY, 1);
			}
		});
		win.on("swipe", (_event, direction) => {
			if (win.isDestroyed() || win.webContents.isDestroyed()) return;
			if (direction === "left") {
				win.webContents.send(IPC_EVENTS.APP_NAVIGATE_HISTORY, -1);
			} else if (direction === "right") {
				win.webContents.send(IPC_EVENTS.APP_NAVIGATE_HISTORY, 1);
			}
		});
		// Windows OS shutdown/logoff uses BrowserWindow `session-end` rather than
		// powerMonitor("shutdown") (which is macOS/Linux only in Electron).
		// Intentionally do NOT latch on `query-session-end`, which fires before
		// shutdown is committed and can be cancelled by the user.
		if (process.platform === "win32") {
			win.on("session-end", () => {
				markGpuShutdownInProgress();
				approveSystemShutdown();
			});
		}

		// Open external links in browser. Scheme-checked: renderer surfaces
		// (OSC 8 anchors, target=_blank) must not be able to launch arbitrary
		// protocols via middle-click / new-window activation.
		win.webContents.setWindowOpenHandler(({ url }) => {
			if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
			return { action: "deny" };
		});
		// Keep the privileged preload attached only to the desktop shell. Links
		// and dropped documents must not replace it with arbitrary page content.
		win.webContents.on("will-navigate", event => event.preventDefault());
		win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
			if (isMainFrame && !isInPlace) record.botTargetListenerReady = false;
		});

		// Persist state on close, or hide to the system tray on non-macOS when configured (#111).
		win.on("close", event => {
			const otherLiveWindowCount = this.getAllWindows().filter(other => other !== win).length;
			if (
				shouldHideWindowOnClose({
					platform: process.platform,
					closeToTray: this.#shouldCloseToTray(),
					quitting: isQuitting(),
					otherVisibleWindowCount: this.getVisibleWindows().filter(other => other !== win).length,
				})
			) {
				this.#persistState(win);
				this.#onBeforeWindowClose();
				event.preventDefault();
				win.hide();
				return;
			}
			const willQuitAppOnClose =
				otherLiveWindowCount === 0 &&
				shouldQuitWhenAllWindowsClosed({
					platform: process.platform,
					closeToTray: this.#shouldCloseToTray(),
					quitting: isQuitting(),
				});
			if (
				!isQuitting() &&
				(!confirmDiscardFileDrafts(win) || !confirmCloseWindowWithRunningWork(win, { willQuitAppOnClose }))
			) {
				event.preventDefault();
				return;
			}
			this.#persistState(win);
			this.#onBeforeWindowClose();
		});

		win.on("closed", () => {
			setWindowFileDrafts(record.id, false);
			this.#crashRecoveryOffered.delete(record.id);
			this.#records.delete(record.id);
			for (const listener of this.#windowClosedListeners) listener(record);
		});

		return win;
	}

	/**
	 * No native title bar on any platform: the header runs to the window's top
	 * edge with the window controls over it. macOS draws its own; on Windows and
	 * Linux Electron draws them, starting in the colors the header last had.
	 * Every platform also sets `backgroundColor` so the backing surface matches
	 * the last theme immediately.
	 */
	#captionOptions(): Pick<
		BrowserWindowConstructorOptions,
		"backgroundColor" | "titleBarStyle" | "titleBarOverlay" | "trafficLightPosition"
	> {
		const fallback = nativeTheme.shouldUseDarkColors
			? { color: "#1f1f1f", symbolColor: "#ececec" }
			: { color: "#ffffff", symbolColor: "#0d0d0d" };
		const colors = this.#store.get("captionColors") ?? fallback;
		if (process.platform === "darwin") {
			return {
				backgroundColor: colors.color,
				titleBarStyle: "hidden",
				trafficLightPosition: { x: 12, y: 12 },
			};
		}
		return {
			backgroundColor: colors.color,
			titleBarStyle: "hidden",
			titleBarOverlay: { ...colors, height: CAPTION_HEIGHT },
		};
	}

	/** Paint the window backing (all platforms) and overlay controls (Windows/Linux) to match the header. */
	setCaptionColors(win: BrowserWindow, colors: CaptionColors): void {
		if (win.isDestroyed()) return;
		try {
			win.setBackgroundColor(colors.color);
		} catch (error) {
			writeRuntimeLog({ source: "main-process", message: `Window background not painted: ${String(error)}` });
		}
		this.#store.set("captionColors", colors);
		if (process.platform === "darwin") return;
		try {
			win.setTitleBarOverlay({ ...colors, height: CAPTION_HEIGHT });
		} catch (error) {
			// A window without overlay controls has nothing to paint; never worth failing a theme change.
			writeRuntimeLog({ source: "main-process", message: `Window controls not painted: ${String(error)}` });
		}
	}

	#observeRuntimeFailures(record: WindowRecord): void {
		const { win } = record;
		const context = () => ({ windowId: record.id, cwd: record.cwd });
		let lastRendererRecoveryAt = 0;

		win.webContents.on(
			"did-fail-load",
			(_event, errorCode, errorDescription, validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
				if (errorCode === -3) return;
				if (this.#restartForChangedResources(record, { kind: "load-failure", mainFrame: isMainFrame })) return;
				if (!isMainFrame) return;
				writeRuntimeLog(
					{
						source: "renderer-load",
						message: `Renderer failed to load: ${errorDescription}`,
						url: validatedURL,
						details: { errorCode, frameProcessId, frameRoutingId },
					},
					context(),
				);
			},
		);

		win.webContents.on("preload-error", (_event, preloadPath, error) => {
			writeRuntimeLog(
				{
					source: "preload",
					message: error.message,
					stack: error.stack,
					url: preloadPath,
				},
				context(),
			);
		});

		win.webContents.on("render-process-gone", (_event, details) => {
			record.botTargetListenerReady = false;
			const now = Date.now();
			const isCrash = isRendererProcessCrash(details);
			const shouldReload = shouldReloadRenderer(details.reason, lastRendererRecoveryAt, now, details.exitCode);
			const resourcesChanged = this.#resourcesChangedSinceLaunch();
			if (shouldReload && !resourcesChanged) lastRendererRecoveryAt = now;
			writeRuntimeLog(
				{
					source: "renderer-process",
					message: `Renderer process exited: ${details.reason}`,
					url: windowUrl(win),
					details: {
						reason: details.reason,
						exitCode: details.exitCode,
						automaticReload: shouldReload && !resourcesChanged,
						resourcesChanged,
					},
				},
				context(),
			);
			// The window closed, app is quitting, or the OS terminated the renderer
			// during shutdown/logoff — never reload or pop up a crash dialog (#119).
			if (win.isDestroyed() || isQuitting() || !isCrash) return;
			if (this.#restartForChangedResources(record, { kind: "process-gone", reloadable: shouldReload })) return;
			if (shouldReload) {
				queueMicrotask(() => {
					if (!win.isDestroyed() && !win.webContents.isDestroyed()) this.#loadRenderer(win);
				});
			} else if (!resourcesChanged) {
				// Repeated renderer crash inside the cooldown: the window would
				// sit black forever, so surface a native dialog (a dead renderer
				// can't show one itself) and let the user relaunch or close.
				this.#offerCrashRecovery(win);
			}
		});

		win.on("unresponsive", () => {
			writeRuntimeLog(
				{
					source: "renderer-unresponsive",
					message: "Renderer stopped responding",
					url: windowUrl(win),
				},
				context(),
			);
		});

		win.webContents.on("console-message", details => {
			if (details.level !== "error") return;
			writeRuntimeLog(
				{
					source: "renderer-console",
					message: details.message,
					url: details.sourceId,
					line: details.lineNumber,
				},
				context(),
			);
		});
	}

	#loadRenderer(win: BrowserWindow): void {
		if (process.env.ELECTRON_RENDERER_URL) {
			void win.loadURL(process.env.ELECTRON_RENDERER_URL);
		} else {
			void win.loadFile(join(__dirname, "../renderer/index.html"));
		}
	}

	#readResourceIdentity(): ApplicationResourceIdentity | null {
		if (this.#resourceArchivePath === null) return null;
		try {
			const stats = fs.statSync(this.#resourceArchivePath);
			return {
				device: stats.dev,
				inode: stats.ino,
				size: stats.size,
				modifiedAt: stats.mtimeMs,
			};
		} catch {
			return null;
		}
	}

	#resourcesChangedSinceLaunch(): boolean {
		return applicationResourcesChanged(this.#launchResourceIdentity, this.#readResourceIdentity());
	}

	#restartForChangedResources(record: WindowRecord, failure: RendererFailure): boolean {
		if (!shouldRestartForChangedResources(failure)) return false;
		const currentIdentity = this.#readResourceIdentity();
		if (!applicationResourcesChanged(this.#launchResourceIdentity, currentIdentity)) return false;
		// One prompt per run, even when the user declines: a shell reading stale
		// resources keeps failing, and a modal on every failure is unusable.
		if (this.#resourceRestartScheduled) return true;
		this.#resourceRestartScheduled = true;
		writeRuntimeLog(
			{
				source: "application-resources",
				message: "Packaged application resources changed while omp was running; asking to restart",
				url: windowUrl(record.win),
				details: {
					trigger: failure.kind,
					launchInode: this.#launchResourceIdentity?.inode ?? -1,
					currentInode: currentIdentity?.inode ?? -1,
					launchSize: this.#launchResourceIdentity?.size ?? -1,
					currentSize: currentIdentity?.size ?? -1,
				},
			},
			{ windowId: record.id, cwd: record.cwd },
		);
		void this.#confirmRestartForChangedResources(record);
		return true;
	}

	async #confirmRestartForChangedResources(record: WindowRecord): Promise<void> {
		const language = getMainLanguage();
		const risk = quitRisk();
		const options: MessageBoxOptions = {
			type: "question",
			buttons: [mainT("restart.now", language), mainT("restart.later", language)],
			defaultId: 0,
			cancelId: 1,
			message: mainT("restart.title", language),
			detail: mainT("restart.body", language, { working: risk.workingTabs, total: risk.totalTabs }),
		};
		const owner = record.win.isDestroyed() ? null : record.win;
		const answer = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
		if (answer.response !== 0) return;
		// `requestQuit` carries the approval, so the guard below the restart
		// prompt never asks a second time about the same running sessions.
		requestQuit(() => app.relaunch({ args: relaunchArguments() }));
	}

	#crashRecoveryOffered = new Set<number>();

	async #offerCrashRecovery(win: BrowserWindow): Promise<void> {
		// One dialog per window — a renderer that keeps dying would otherwise
		// queue a new dialog per crash.
		if (this.#crashRecoveryOffered.has(win.webContents.id)) return;
		this.#crashRecoveryOffered.add(win.webContents.id);
		const language = getMainLanguage();
		const options: MessageBoxOptions = {
			type: "error",
			buttons: [mainT("restart.now", language), mainT("crash.close", language)],
			defaultId: 0,
			cancelId: 1,
			message: mainT("crash.title", language),
			detail: mainT("crash.body", language, { logPath: runtimeLogPath() }),
		};
		const answer = win.isDestroyed()
			? await dialog.showMessageBox(options)
			: await dialog.showMessageBox(win, options);
		if (answer.response !== 0) {
			// Bypass close-to-tray and unsaved-draft prompts for an already-dead renderer.
			if (!win.isDestroyed()) win.destroy();
			return;
		}
		requestQuit(() => app.relaunch({ args: relaunchArguments() }));
	}

	recordFor(win: BrowserWindow): WindowRecord | undefined {
		return this.#records.get(win.webContents.id);
	}

	/**
	 * Show+focus a window by its webContents id (the F-OWN focus pattern:
	 * opening an already-attached session foregrounds its owner window
	 * instead of spawning a duplicate). False when unknown or destroyed.
	 */
	focusWindowById(
		id: number,
		tabId: string,
		folderId?: string,
		focus?: { sessionPath?: string; messageId?: string },
	): boolean {
		const record = this.#records.get(id);
		if (!record || record.win.isDestroyed()) return false;
		if (record.win.isMinimized()) record.win.restore();
		record.win.show();
		record.win.focus();
		record.win.webContents.send(IPC_EVENTS.MENU_ACTION, {
			action: "reveal-tab",
			tabId,
			folderId,
			...(focus?.sessionPath ? { sessionPath: focus.sessionPath } : {}),
			...(focus?.messageId ? { messageId: focus.messageId } : {}),
		});
		return true;
	}

	/** Update a window's project dir (called when its sidecar switches project). */
	setRecordCwd(win: BrowserWindow, cwd: string): void {
		const record = this.#records.get(win.webContents.id);
		if (record) record.cwd = cwd;
	}

	/** Read-and-clear the session a fresh window should switch to (one-shot). */
	consumePendingSession(win: BrowserWindow): string | undefined {
		const record = this.#records.get(win.webContents.id);
		const path = record?.pendingSessionPath;
		if (record) record.pendingSessionPath = undefined;
		return path;
	}

	openDeepLink(win: BrowserWindow, link: DeepLinkPayload): void {
		this.#records.get(win.webContents.id)?.deepLinks.push(link);
		win.webContents.send(IPC_EVENTS.DEEP_LINK);
	}

	/** Read-and-clear the links waiting for `win`. */
	consumeDeepLinks(win: BrowserWindow): DeepLinkPayload[] {
		return this.#records.get(win.webContents.id)?.deepLinks.splice(0) ?? [];
	}

	/**
	 * Queue or push a Bot/Group navigation target (`BOT_OPEN_TARGET`) to `win`.
	 * Cold-started, still-loading, or not-yet-mounted windows buffer the target
	 * for one-shot pull via `consumePendingBotOpenTarget()` so notification clicks
	 * and Screen Ask handoffs are never dropped before React mounts (W2-15).
	 */
	openBotTarget(win: BrowserWindow, target: BotOpenTarget, options?: { freshlySpawned?: boolean }): void {
		if (win.isDestroyed() || win.webContents.isDestroyed()) return;
		const record = this.#records.get(win.webContents.id);
		if (record) {
			if (record.botTargetListenerReady && !options?.freshlySpawned && !win.webContents.isLoading()) {
				record.pendingBotOpenTarget = undefined;
				win.webContents.send(IPC_EVENTS.BOT_OPEN_TARGET, target);
				return;
			}
			record.pendingBotOpenTarget = target;
			return;
		}
		if (!options?.freshlySpawned && !win.webContents.isLoading()) {
			win.webContents.send(IPC_EVENTS.BOT_OPEN_TARGET, target);
			return;
		}
		this.#fallbackPendingBotOpenTarget = target;
	}

	/**
	 * Explicitly queue a pending `BotOpenTarget` for the next renderer mount (used
	 * by `SYSTEM_NOTIFY` cold-start clicks in `ipc.ts` via `IpcDeps.queuePendingBotOpenTarget`).
	 */
	queuePendingBotOpenTarget(target: BotOpenTarget, win?: BrowserWindow | null): void {
		const targetWin = win && !win.isDestroyed() ? win : this.getTargetWindow();
		const record = targetWin && !targetWin.isDestroyed() ? this.#records.get(targetWin.webContents.id) : undefined;
		if (record) {
			record.pendingBotOpenTarget = target;
			return;
		}
		this.#fallbackPendingBotOpenTarget = target;
	}

	/**
	 * Read-and-clear any queued cold-start `BotOpenTarget` (one-shot) and mark
	 * live mounted window(s) ready to receive live `BOT_OPEN_TARGET` push events.
	 */
	consumePendingBotOpenTarget(win?: BrowserWindow | null): BotOpenTarget | null {
		let pending: BotOpenTarget | null = null;
		if (win && !win.isDestroyed()) {
			const record = this.#records.get(win.webContents.id);
			if (record) {
				record.botTargetListenerReady = true;
				if (record.pendingBotOpenTarget) {
					pending = record.pendingBotOpenTarget;
					record.pendingBotOpenTarget = undefined;
				}
			}
		} else {
			for (const record of this.#records.values()) {
				if (record.win.isDestroyed() || record.win.webContents.isDestroyed()) continue;
				if (!record.win.webContents.isLoading()) {
					record.botTargetListenerReady = true;
				}
				if (!pending && record.pendingBotOpenTarget) {
					record.botTargetListenerReady = true;
					pending = record.pendingBotOpenTarget;
					record.pendingBotOpenTarget = undefined;
				}
			}
		}
		if (pending) return pending;
		if (this.#fallbackPendingBotOpenTarget) {
			const fallback = this.#fallbackPendingBotOpenTarget;
			this.#fallbackPendingBotOpenTarget = null;
			return fallback;
		}
		return null;
	}

	getMainWindow(): BrowserWindow | null {
		for (const record of this.#records.values()) {
			if (!record.win.isDestroyed()) return record.win;
		}
		return null;
	}

	/**
	 * Window that should receive user-initiated actions (menu/tray): the
	 * focused window when it's one of ours, else the first visible window,
	 * else the first live window (even if hidden/minimized).
	 */
	getTargetWindow(): BrowserWindow | null {
		const focused = BrowserWindow.getFocusedWindow();
		if (focused && !focused.isDestroyed() && this.#records.has(focused.webContents.id)) return focused;
		const visible = this.getVisibleWindows()[0];
		if (visible) return visible;
		return this.getMainWindow();
	}

	getAllWindows(): BrowserWindow[] {
		return [...this.#records.values()].map(r => r.win).filter(w => !w.isDestroyed());
	}

	/** Live windows currently on screen (visible and not minimized). */
	getVisibleWindows(): BrowserWindow[] {
		return this.getAllWindows().filter(win => isWindowShown(win));
	}

	/** Restore if minimized, show, and focus one window. */
	revealWindow(win: BrowserWindow): void {
		if (win.isDestroyed()) return;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
	}

	/**
	 * Reveal any hidden/minimized windows (so secondary hidden windows are never
	 * stranded unreachable from the tray), or focus the target window if all live
	 * windows are already shown. Returns the focused window, or null if none exist.
	 */
	revealAllHiddenOrTarget(): BrowserWindow | null {
		const hidden = this.getAllWindows().filter(win => !isWindowShown(win));
		if (hidden.length > 0) {
			for (const win of hidden) this.revealWindow(win);
			return hidden[hidden.length - 1] ?? null;
		}
		const target = this.getTargetWindow();
		if (target) {
			this.revealWindow(target);
			return target;
		}
		return null;
	}

	/**
	 * Run-progress indicator (agent `terminal.showProgress` setting): dock
	 * badge (● working, ! waiting — macOS only) plus a progress bar on every
	 * window. macOS has no true indeterminate progress mode, so fixed
	 * fractions act as state markers; "idle" clears both (-1 / empty badge).
	 */
	setRunProgress(state: RunProgressState): void {
		app.dock?.setBadge(state === "working" ? "●" : state === "waiting" ? "!" : "");
		const progress = state === "working" ? 0.5 : state === "waiting" ? 0.75 : -1;
		for (const win of this.getAllWindows()) {
			win.setProgressBar(progress);
		}
	}

	#persistState(win: BrowserWindow): void {
		if (!shouldPersistWindowBounds(win)) return;
		const bounds = win.getBounds();
		this.#store.set("windowState", {
			x: bounds.x,
			y: bounds.y,
			width: bounds.width,
			height: bounds.height,
			isMaximized: win.isMaximized(),
		});
	}
}
