/**
 * Global Screen Ask overlay (M5): captures a single-frame screenshot of ONLY the display
 * under the user's cursor via an in-memory one-time token (never written unredacted to disk),
 * opens a frameless transparent overlay for crop + opaque pixel-baked redaction, and lets
 * the user ask any local/remote Bot or the active Coding tab without switching windows.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { BrowserWindow, desktopCapturer, type Rectangle, screen, shell, systemPreferences } from "electron";
import { IPC_EVENTS, type ScreenAskCapturePayload } from "../shared/ipc-types";
import { submitQuickLauncherPrompt } from "./quick-launcher";
import type { SpawnWindow, WindowManager } from "./window";

const CAPTURE_TTL_MS = 60_000;
const DOCK_WIDTH = 420;
const DOCK_HEIGHT = 440;

interface PendingCaptureRecord extends ScreenAskCapturePayload {
	timer: NodeJS.Timeout;
}

let overlayWin: BrowserWindow | null = null;
let overlayReady = false;
let overlayDocked = false;
let lastCaptureCompact = false;
let blurHiddenAt: number | null = null;
let pendingDisplayToken: string | null = null;
let pendingUnclaimedToken: string | null = null;
let lastCaptureBounds: Rectangle | null = null;
let openingInFlight = false;
const pendingCaptures = new Map<string, PendingCaptureRecord>();

export interface DismissScreenAskOptions {
	/** When true (default), sends `SCREEN_ASK_RESET` and wipes the 60s blur draft. Set false for blur hide. */
	reset?: boolean;
	/** True when hiding because the overlay lost focus, preserving the renderer's 60s blur draft. */
	blur?: boolean;
}

export function getScreenAskWindow(): BrowserWindow | null {
	return overlayWin && !overlayWin.isDestroyed() ? overlayWin : null;
}

export function isScreenAskWindow(win: BrowserWindow | null | undefined): boolean {
	return Boolean(win && overlayWin && !overlayWin.isDestroyed() && win === overlayWin);
}

function setOverlayBounds(win: BrowserWindow, bounds: Rectangle, animate = false): void {
	if (win.isDestroyed()) return;
	win.setResizable(true);
	win.setBounds(bounds, animate);
	win.setResizable(false);
}

function storePendingCapture(payload: Omit<ScreenAskCapturePayload, "token">): string {
	clearAllPendingCaptures();
	const token = randomUUID();
	const timer = setTimeout(() => {
		pendingCaptures.delete(token);
		if (pendingUnclaimedToken === token) pendingUnclaimedToken = null;
	}, CAPTURE_TTL_MS);
	timer.unref?.();
	pendingCaptures.set(token, { ...payload, token, timer });
	pendingUnclaimedToken = token;
	return token;
}

function clearAllPendingCaptures(): void {
	for (const rec of pendingCaptures.values()) {
		clearTimeout(rec.timer);
	}
	pendingCaptures.clear();
	pendingUnclaimedToken = null;
}

/** Pull-on-mount fallback so a cold-start overlay never misses a capture ready event fired before mount. */
export function claimPendingScreenAskToken(): { token: string } | null {
	if (!pendingUnclaimedToken || !pendingCaptures.has(pendingUnclaimedToken)) {
		pendingUnclaimedToken = null;
		return null;
	}
	return { token: pendingUnclaimedToken };
}

/** One-time claim: returns the in-memory capture payload and IMMEDIATELY clears the buffer. */
export function claimScreenAskCapture(token: string): ScreenAskCapturePayload | null {
	const rec = pendingCaptures.get(token);
	if (!rec) return null;
	clearTimeout(rec.timer);
	pendingCaptures.delete(token);
	if (pendingUnclaimedToken === token) pendingUnclaimedToken = null;
	const { timer: _timer, ...payload } = rec;
	return payload;
}

function ensureScreenAskWindow(bounds: Rectangle): BrowserWindow {
	if (overlayWin && !overlayWin.isDestroyed()) {
		return overlayWin;
	}

	overlayReady = false;
	const win = new BrowserWindow({
		x: bounds.x,
		y: bounds.y,
		width: bounds.width,
		height: bounds.height,
		frame: false,
		transparent: true,
		hasShadow: false,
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
		backgroundColor: "#00000000",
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
	win.setAlwaysOnTop(true, "screen-saver");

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
		overlayReady = true;
		if (pendingDisplayToken && !win.isDestroyed()) {
			const token = pendingDisplayToken;
			pendingDisplayToken = null;
			win.setAlwaysOnTop(true, "screen-saver");
			if (lastCaptureBounds) {
				setOverlayBounds(win, lastCaptureBounds);
			}
			win.show();
			win.focus();
			if (!win.webContents.isDestroyed()) {
				win.webContents.send(IPC_EVENTS.SCREEN_ASK_CAPTURE_READY, { token });
			}
		}
	});

	win.on("blur", () => {
		if (!win.isDestroyed() && win.isVisible() && !overlayDocked) {
			hideScreenAskForBlur();
		}
	});

	win.on("closed", () => {
		if (overlayWin === win) {
			overlayWin = null;
			overlayReady = false;
			overlayDocked = false;
			lastCaptureCompact = false;
			blurHiddenAt = null;
			pendingDisplayToken = null;
			pendingUnclaimedToken = null;
		}
	});

	const devUrl = process.env.ELECTRON_RENDERER_URL;
	if (devUrl) {
		const normalizedBase = devUrl.endsWith("/") ? devUrl : `${devUrl}/`;
		void win.loadURL(new URL("screen-ask.html", normalizedBase).toString()).catch(() => {});
	} else {
		void win.loadFile(path.join(__dirname, "../renderer/screen-ask.html")).catch(() => {});
	}

	overlayWin = win;
	return win;
}

export async function openScreenAsk(): Promise<void> {
	if (openingInFlight) return;
	// If already visible, toggle off cleanly (explicit cancel/reset).
	if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) {
		dismissScreenAsk({ reset: true });
		return;
	}
	// If hidden by an accidental blur within the 60s draft window, restore the live overlay
	// without wiping renderer state or sessionStorage draft.
	if (
		overlayWin &&
		!overlayWin.isDestroyed() &&
		!overlayWin.isVisible() &&
		!overlayDocked &&
		!lastCaptureCompact &&
		blurHiddenAt !== null &&
		Date.now() - blurHiddenAt <= CAPTURE_TTL_MS &&
		lastCaptureBounds
	) {
		blurHiddenAt = null;
		overlayWin.setAlwaysOnTop(true, "screen-saver");
		setOverlayBounds(overlayWin, lastCaptureBounds);
		overlayWin.show();
		overlayWin.focus();
		return;
	}
	blurHiddenAt = null;
	openingInFlight = true;
	try {
		const cursor = screen.getCursorScreenPoint();
		const display = screen.getDisplayNearestPoint(cursor);
		const bounds = display.bounds;
		const scaleFactor = display.scaleFactor || 1;
		lastCaptureBounds = bounds;

		// macOS screen recording permission preflight — never show a blank black overlay.
		if (process.platform === "darwin") {
			const access = systemPreferences.getMediaAccessStatus("screen");
			if (access === "denied" || access === "restricted") {
				const token = storePendingCapture({
					dataUrl: null,
					displayWidth: bounds.width,
					displayHeight: bounds.height,
					scaleFactor,
					permissionDenied: true,
					createdAt: Date.now(),
				});
				revealOverlayWithToken(bounds, token, true);
				return;
			}
		}

		// Capture ONLY the display nearest the cursor into memory (never write unredacted screenshot to disk).
		const thumbW = Math.max(1, Math.min(3840, Math.round(bounds.width * scaleFactor)));
		const thumbH = Math.max(1, Math.min(2160, Math.round(bounds.height * scaleFactor)));
		const sources = await desktopCapturer.getSources({
			types: ["screen"],
			thumbnailSize: { width: thumbW, height: thumbH },
			fetchWindowIcons: false,
		});
		const displayIdStr = String(display.id);
		const matched =
			sources.find(src => src.display_id === displayIdStr) ?? (sources.length === 1 ? sources[0] : sources[0]);
		const thumbnail = matched?.thumbnail;
		const isEmpty = !thumbnail || thumbnail.isEmpty();
		if (isEmpty && process.platform === "darwin") {
			const token = storePendingCapture({
				dataUrl: null,
				displayWidth: bounds.width,
				displayHeight: bounds.height,
				scaleFactor,
				permissionDenied: true,
				createdAt: Date.now(),
			});
			revealOverlayWithToken(bounds, token, true);
			return;
		}
		const dataUrl = isEmpty ? null : thumbnail.toDataURL();
		const token = storePendingCapture({
			dataUrl,
			displayWidth: bounds.width,
			displayHeight: bounds.height,
			scaleFactor,
			permissionDenied: false,
			createdAt: Date.now(),
		});
		revealOverlayWithToken(bounds, token, isEmpty);
	} catch (error) {
		console.warn("[screen-ask] failed to capture display:", error);
	} finally {
		openingInFlight = false;
	}
}

function revealOverlayWithToken(bounds: Rectangle, token: string, compactCentered: boolean): void {
	const targetBounds: Rectangle = compactCentered
		? {
				x: Math.round(bounds.x + (bounds.width - 440) / 2),
				y: Math.round(bounds.y + Math.max(80, bounds.height * 0.22)),
				width: 440,
				height: 220,
			}
		: bounds;
	lastCaptureBounds = targetBounds;
	lastCaptureCompact = compactCentered;
	overlayDocked = false;
	blurHiddenAt = null;
	const win = ensureScreenAskWindow(targetBounds);
	if (!overlayReady) {
		pendingDisplayToken = token;
		return;
	}
	pendingDisplayToken = null;
	win.setAlwaysOnTop(true, "screen-saver");
	setOverlayBounds(win, targetBounds);
	win.show();
	win.focus();
	if (!win.webContents.isDestroyed()) {
		win.webContents.send(IPC_EVENTS.SCREEN_ASK_CAPTURE_READY, { token });
	}
}

/** Shrinks the full-screen overlay into a compact floating reply card docked at the top-right of the cursor display. */
export function dockScreenAskWindow(): void {
	if (!overlayWin || overlayWin.isDestroyed()) return;
	overlayDocked = true;
	blurHiddenAt = null;
	const cursor = screen.getCursorScreenPoint();
	const display = screen.getDisplayNearestPoint(cursor);
	const wa = display.workArea;
	const width = Math.min(DOCK_WIDTH, Math.max(320, wa.width - 32));
	const height = Math.min(DOCK_HEIGHT, Math.max(280, wa.height - 48));
	const x = Math.round(wa.x + wa.width - width - 16);
	const y = Math.round(wa.y + 16);
	overlayWin.setAlwaysOnTop(true, "floating");
	setOverlayBounds(overlayWin, { x, y, width, height }, true);
}

/**
 * Dismisses or hides the Screen Ask overlay.
 * - Explicit dismiss (`reset: true`, default): clears pending captures and sends `SCREEN_ASK_RESET`
 *   so renderer state and its 60-second recoverable draft are cleared.
 * - Blur hide (`blur: true` / `reset: false`): hides the window WITHOUT sending `SCREEN_ASK_RESET`,
 *   preserving the renderer's 60-second blur draft in `sessionStorage`.
 */
export function dismissScreenAsk(options?: DismissScreenAskOptions): void {
	const isBlurHide = options?.blur === true || options?.reset === false;
	const shouldReset = options?.reset ?? !isBlurHide;
	pendingDisplayToken = null;
	if (shouldReset) {
		overlayDocked = false;
		blurHiddenAt = null;
		clearAllPendingCaptures();
	} else if (isBlurHide && !overlayDocked && !lastCaptureCompact) {
		blurHiddenAt = Date.now();
	}
	if (overlayWin && !overlayWin.isDestroyed()) {
		if (shouldReset && !overlayWin.webContents.isDestroyed()) {
			overlayWin.webContents.send(IPC_EVENTS.SCREEN_ASK_RESET);
		}
		if (overlayWin.isVisible()) {
			overlayWin.hide();
		}
	}
}

/** Non-destructive hide on window blur so the 60s recoverable draft in renderer sessionStorage stays intact. */
export function hideScreenAskForBlur(): void {
	if (overlayDocked) return;
	dismissScreenAsk({ reset: false, blur: true });
}

export function destroyScreenAsk(): void {
	pendingDisplayToken = null;
	overlayDocked = false;
	lastCaptureCompact = false;
	blurHiddenAt = null;
	clearAllPendingCaptures();
	if (overlayWin && !overlayWin.isDestroyed()) {
		overlayWin.destroy();
	}
	overlayWin = null;
	overlayReady = false;
}

export async function openScreenCapturePrivacySettings(): Promise<void> {
	if (process.platform === "darwin") {
		await shell
			.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
			.catch(() => {});
	}
}

export function submitScreenAskToCoding(
	windowManager: WindowManager,
	spawnWindow: SpawnWindow,
	payload: { prompt: string; imageBase64: string; mimeType?: string; autoSend?: boolean },
): void {
	dismissScreenAsk();
	const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
	const imageBase64 = typeof payload?.imageBase64 === "string" ? payload.imageBase64.trim() : "";
	if (!prompt && !imageBase64) return;
	submitQuickLauncherPrompt(windowManager, spawnWindow, {
		prompt: prompt || "Please inspect this screenshot.",
		autoSend: payload.autoSend !== false,
		...(imageBase64
			? {
					images: [
						{
							type: "image" as const,
							data: imageBase64,
							mimeType: payload.mimeType || "image/png",
						},
					],
				}
			: {}),
	});
}

export function openScreenAskTargetInMain(
	windowManager: WindowManager,
	spawnWindow: SpawnWindow,
	target: { kind: "bot"; id: string; hostMode?: "local" | "remote"; hostId?: string },
): void {
	dismissScreenAsk();
	let win = windowManager.getTargetWindow();
	const freshlySpawned = !win || win.isDestroyed();
	if (freshlySpawned) {
		win = spawnWindow();
	}
	if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
	windowManager.revealWindow(win);
	if (freshlySpawned && win.webContents.isLoading()) {
		const targetWin = win;
		targetWin.webContents.once("did-finish-load", () => {
			if (!targetWin.isDestroyed() && !targetWin.webContents.isDestroyed()) {
				targetWin.webContents.send(IPC_EVENTS.BOT_OPEN_TARGET, target);
			}
		});
	} else {
		win.webContents.send(IPC_EVENTS.BOT_OPEN_TARGET, target);
	}
}
