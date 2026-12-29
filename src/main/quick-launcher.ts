/**
 * Global Quick Launcher / Floating Scratchpad: a lightweight frameless
 * always-on-top window invoked via global shortcut (`⇧⌘Space` / `Ctrl+Shift+Space`),
 * tray menu, or IPC. Lets the user fire a prompt into the active omp window
 * from any desktop app without switching contexts first.
 */
import * as path from "node:path";
import { BrowserWindow, nativeTheme, screen, shell } from "electron";
import { IPC_EVENTS } from "../shared/ipc-types";
import type { ImageContent } from "../shared/rpc-types";
import { isScreenAskWindow } from "./screen-ask";
import type { SpawnWindow, WindowManager } from "./window";

const LAUNCHER_WIDTH = 620;
const LAUNCHER_HEIGHT = 156;

interface PendingQuickPrompt {
	action: "quick-prompt";
	prompt: string;
	autoSend: boolean;
	images?: ImageContent[];
}

let launcherWin: BrowserWindow | null = null;
let launcherReady = false;
let pendingShow = false;
const watchedWebContents = new Set<number>();
const bootedWebContents = new Set<number>();
const pendingQuickPrompts = new Map<number, PendingQuickPrompt>();

function ensureWebContentsTracked(win: BrowserWindow): void {
	const id = win.webContents.id;
	if (watchedWebContents.has(id)) return;
	watchedWebContents.add(id);
	win.webContents.once("destroyed", () => {
		watchedWebContents.delete(id);
		bootedWebContents.delete(id);
		pendingQuickPrompts.delete(id);
	});
	win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
		if (isMainFrame && !isInPlace) bootedWebContents.delete(id);
	});
}

function launcherBackground(): string {
	return nativeTheme.shouldUseDarkColors ? "#14161a" : "#ffffff";
}

function positionOnCursorDisplay(win: BrowserWindow): void {
	const cursor = screen.getCursorScreenPoint();
	const display = screen.getDisplayNearestPoint(cursor);
	const { x, y, width, height } = display.workArea;
	const targetX = Math.round(x + (width - LAUNCHER_WIDTH) / 2);
	const targetY = Math.round(y + Math.min(160, Math.max(48, height * 0.16)));
	win.setBounds({ x: targetX, y: targetY, width: LAUNCHER_WIDTH, height: LAUNCHER_HEIGHT });
}

export function isQuickLauncherWindow(win: BrowserWindow | null | undefined): boolean {
	return Boolean(win && launcherWin && !launcherWin.isDestroyed() && win === launcherWin);
}

function ensureQuickLauncherWindow(): BrowserWindow {
	if (launcherWin && !launcherWin.isDestroyed()) return launcherWin;

	launcherReady = false;
	const win = new BrowserWindow({
		width: LAUNCHER_WIDTH,
		height: LAUNCHER_HEIGHT,
		frame: false,
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		show: false,
		// macOS: panel windows float over fullscreen Spaces natively without triggering
		// Electron's UIElement process-type transform (which hides the Dock icon).
		...(process.platform === "darwin" ? { type: "panel" } : {}),
		backgroundColor: launcherBackground(),
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			spellcheck: true,
			preload: path.join(__dirname, "../preload/index.cjs"),
		},
	});

	// Always pass `skipTransformProcessType: true` on macOS — omitting it calls
	// TransformProcessType(kProcessTransformToUIElementApplication), removing omp from the Dock.
	win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
	// Lock down navigation and popups identically to main windows (privileged preload).
	win.webContents.setWindowOpenHandler(({ url }) => {
		try {
			const parsed = new URL(url);
			if (parsed.protocol === "https:" || parsed.protocol === "http:") {
				void shell.openExternal(parsed.href).catch(() => {});
			}
		} catch {
			// Ignore malformed external URLs.
		}
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", event => event.preventDefault());

	win.once("ready-to-show", () => {
		launcherReady = true;
		if (pendingShow && !win.isDestroyed()) {
			pendingShow = false;
			win.setBackgroundColor(launcherBackground());
			positionOnCursorDisplay(win);
			win.show();
			win.focus();
		}
	});
	win.on("blur", () => {
		pendingShow = false;
		if (!win.isDestroyed() && win.isVisible()) {
			win.hide();
		}
	});
	win.on("closed", () => {
		if (launcherWin === win) {
			launcherWin = null;
			launcherReady = false;
			pendingShow = false;
		}
	});

	const devUrl = process.env.ELECTRON_RENDERER_URL;
	if (devUrl) {
		const normalizedBase = devUrl.endsWith("/") ? devUrl : `${devUrl}/`;
		void win.loadURL(new URL("quick-launcher.html", normalizedBase).toString()).catch(() => {});
	} else {
		void win.loadFile(path.join(__dirname, "../renderer/quick-launcher.html")).catch(() => {});
	}

	launcherWin = win;
	return win;
}

export function toggleQuickLauncher(): void {
	const win = ensureQuickLauncherWindow();
	if (win.isVisible()) {
		pendingShow = false;
		win.hide();
		return;
	}
	if (!launcherReady) {
		// Cold-start toggle cancels a pending reveal instead of stacking listeners.
		pendingShow = !pendingShow;
		return;
	}
	pendingShow = false;
	win.setBackgroundColor(launcherBackground());
	positionOnCursorDisplay(win);
	win.show();
	win.focus();
}

export function hideQuickLauncher(): void {
	pendingShow = false;
	if (launcherWin && !launcherWin.isDestroyed() && launcherWin.isVisible()) {
		launcherWin.hide();
	}
}

export function destroyQuickLauncher(): void {
	pendingShow = false;
	if (launcherWin && !launcherWin.isDestroyed()) {
		launcherWin.destroy();
	}
	launcherWin = null;
	launcherReady = false;
}

/**
 * Called once a main renderer window boots and reconciles tabs (`GET_TABS`),
 * delivering any queued cold-start quick prompt cleanly without arbitrary delays.
 */
export function markMainWindowReadyForQuickPrompt(win: BrowserWindow): void {
	if (win.isDestroyed() || win.webContents.isDestroyed() || isQuickLauncherWindow(win) || isScreenAskWindow(win)) {
		return;
	}
	ensureWebContentsTracked(win);
	const id = win.webContents.id;
	bootedWebContents.add(id);
	const queued = pendingQuickPrompts.get(id);
	if (!queued) return;
	pendingQuickPrompts.delete(id);
	setImmediate(() => {
		if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
			win.webContents.send(IPC_EVENTS.MENU_ACTION, queued);
		}
	});
}

export function submitQuickLauncherPrompt(
	windowManager: WindowManager,
	spawnWindow: SpawnWindow,
	payload: { prompt: string; cwd?: string; autoSend?: boolean; images?: ImageContent[] },
): void {
	hideQuickLauncher();
	const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
	const images = Array.isArray(payload?.images) && payload.images.length > 0 ? payload.images : undefined;
	if (!prompt && !images) return;

	let target = windowManager.getTargetWindow();
	if (!target || target.isDestroyed()) {
		const cwd = typeof payload?.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : undefined;
		target = spawnWindow(cwd);
	}
	if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;

	ensureWebContentsTracked(target);
	windowManager.revealWindow(target);
	const message: PendingQuickPrompt = {
		action: "quick-prompt",
		prompt,
		autoSend: payload?.autoSend !== false,
		...(images ? { images } : {}),
	};
	const id = target.webContents.id;
	if (bootedWebContents.has(id) && !target.webContents.isLoading()) {
		target.webContents.send(IPC_EVENTS.MENU_ACTION, message);
		return;
	}
	// Buffer until the newly spawned/reloading window finishes mounting App & GET_TABS.
	pendingQuickPrompts.set(id, message);
}
