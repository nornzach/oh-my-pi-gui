/**
 * Pure window-close and visibility helpers for the "Close to system tray"
 * preference (#111). Kept free of Electron imports so unit tests can exercise
 * every platform, multi-window, and minimized-state branch.
 */

export interface CloseToTrayContext {
	platform: NodeJS.Platform;
	closeToTray: boolean;
	quitting: boolean;
	/** Number of OTHER live windows currently shown on screen (excluding the closing window). */
	otherVisibleWindowCount: number;
}

export interface WindowVisibilityLike {
	isVisible(): boolean;
	isMinimized(): boolean;
}

export interface WindowBoundsLike extends WindowVisibilityLike {
	isDestroyed(): boolean;
}

/**
 * True when a window is actually on screen (visible and not minimized).
 * On Windows and X11 Linux, minimized windows still report `isVisible() === true`.
 */
export function isWindowShown(win: WindowVisibilityLike): boolean {
	return win.isVisible() && !win.isMinimized();
}

/**
 * Only persist window geometry while the window is on screen and unminimized.
 * Persisting while hidden or minimized overwrites valid bounds with off-screen
 * minimized coordinates (e.g. `(-32000, -32000)` on Windows).
 */
export function shouldPersistWindowBounds(win: WindowBoundsLike): boolean {
	return !win.isDestroyed() && isWindowShown(win);
}

/**
 * Whether clicking a window's close button should hide it to the system tray
 * instead of closing it.
 *
 * - macOS already keeps the app alive in the Dock/tray after all windows close,
 *   so intercepting close would fight native macOS window behavior.
 * - Explicit app quit (tray Quit, menu Quit, updater restart) always closes.
 * - If another visible window remains on screen, closing this window (whether
 *   visible or minimized) closes normally; only when no other visible window
 *   remains does the closing window hide to the tray.
 */
export function shouldHideWindowOnClose(ctx: CloseToTrayContext): boolean {
	if (ctx.platform === "darwin") return false;
	if (!ctx.closeToTray || ctx.quitting) return false;
	return ctx.otherVisibleWindowCount === 0;
}

/**
 * Whether `window-all-closed` should request app quit.
 * Non-macOS stays alive when `closeToTray` is enabled unless an explicit quit
 * is already underway.
 */
export function shouldQuitWhenAllWindowsClosed(params: {
	platform: NodeJS.Platform;
	closeToTray: boolean;
	quitting: boolean;
}): boolean {
	if (params.platform === "darwin") return false;
	if (params.quitting) return false;
	return !params.closeToTray;
}
