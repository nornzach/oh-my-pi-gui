/**
 * Registers omp:// protocol and handles deep links.
 * Supports omp://session/<id> and omp://new.
 */
import { isAbsolute, resolve } from "node:path";
import { app } from "electron";
import type { DeepLinkPayload } from "../shared/ipc-types";
import { isDeepLink, isExistingDirectory, launchArguments, launchFolder, parseLaunchArgv } from "./launch-argv";
import type { SpawnWindow, WindowManager } from "./window";

const PROTOCOL = "omp";
/** Valid single-segment session id characters (blocks slashes, control chars, traversal, unbounded payloads). */
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Valid session JSONL entry id characters for `?message=<entry-id>` deep links. */
const MESSAGE_ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const MAX_QUEUED_LAUNCH_EVENTS = 32;

/**
 * Parse an `omp://` deep link into a renderer payload.
 * Supports `omp://new`, `omp://session/<id>`, and `omp://session/<id>?message=<entry-id>`.
 * Malformed or empty `message` parameters are ignored so session-only navigation still succeeds.
 */
export function parseDeepLinkUrl(url: string): DeepLinkPayload | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol.toLowerCase() !== `${PROTOCOL}:`) return null;

	// new URL puts the first segment of a scheme:// URL into hostname, not
	// pathname: omp://new → host "new", omp://session/<id> → host "session" +
	// path "/<id>". (Hostname case is preserved for non-special schemes.)
	const host = parsed.hostname.toLowerCase();
	if (host === "new") {
		return { action: "new-session" };
	}
	if (host === "session") {
		const sessionId = parsed.pathname.replace(/^\/+|\/+$/g, "");
		if (!sessionId || !SESSION_ID_RE.test(sessionId) || sessionId.includes("..")) return null;
		const rawMessage = parsed.searchParams.get("message")?.trim() ?? "";
		const messageId = rawMessage && MESSAGE_ID_RE.test(rawMessage) ? rawMessage : undefined;
		return messageId ? { action: "switch-session", sessionId, messageId } : { action: "switch-session", sessionId };
	}
	return null;
}

/**
 * macOS delivers the launch URL while the app is still starting, and `setupDeepLinks`
 * only runs once the first window exists — so a listener registered there would miss
 * the link that opened the app. Recorded here at import time, replayed on setup.
 */
const beforeSetup: string[] = [];
let handler: ((url: string) => void) | undefined;

app.on("open-url", (event, url) => {
	event.preventDefault();
	if (handler) handler(url);
	else if (beforeSetup.length < MAX_QUEUED_LAUNCH_EVENTS) beforeSetup.push(url);
});

/** Same replay story for `open -a omp ~/code/x`, which arrives as an open-file. */
const filesBeforeSetup: string[] = [];
let fileHandler: ((path: string) => void) | undefined;

app.on("open-file", (event, path) => {
	event.preventDefault();
	if (fileHandler) fileHandler(path);
	else if (filesBeforeSetup.length < MAX_QUEUED_LAUNCH_EVENTS) filesBeforeSetup.push(path);
});

/** The workspace this launch was pointed at (`omp ~/code/x`), if any. */
export function startupFolder(): string | undefined {
	return launchFolder(process.argv, process.defaultApp, PROTOCOL);
}

/** What to start the app with again: the link it was started with has been opened already. */
export function relaunchArguments(): string[] {
	return process.argv.slice(1).filter(arg => !isDeepLink(arg, PROTOCOL));
}

export function setupDeepLinks(windowManager: WindowManager, spawnWindow: SpawnWindow): void {
	// Register as default protocol handler (Windows/Linux)
	if (process.defaultApp && process.argv.length >= 2) {
		app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [process.argv[1]]);
	} else {
		app.setAsDefaultProtocolClient(PROTOCOL);
	}

	handler = url => handleDeepLink(url, windowManager, spawnWindow);
	for (const url of beforeSetup.splice(0)) handler(url);
	fileHandler = path => handleOpenPath(path, windowManager, spawnWindow);
	for (const path of filesBeforeSetup.splice(0)) fileHandler(path);

	// Windows and Linux start the app with the link as an argument.
	const launch = parseLaunchArgv(launchArguments(process.argv, process.defaultApp), PROTOCOL);
	if (launch.kind === "url") handler(launch.url);

	// Windows/Linux (and `open -n` on macOS): the refused second instance hands
	// over its argv AND its workingDirectory so relative paths (`omp .`, `omp ./proj`)
	// resolve against the caller's shell directory instead of being silently dropped.
	app.on("second-instance", (_event, argv, workingDirectory) => {
		const request = parseLaunchArgv(
			launchArguments(argv, process.defaultApp),
			PROTOCOL,
			isExistingDirectory,
			workingDirectory,
		);
		if (request.kind === "url") handleDeepLink(request.url, windowManager, spawnWindow);
		else if (request.kind === "path" && handleOpenPath(request.path, windowManager, spawnWindow)) return;
		else if (!windowManager.revealAllHiddenOrTarget()) spawnWindow();
	});
}

/**
 * Bring the window already showing this workspace forward, or open it in a new
 * one. Relative paths resolve against the launcher's cwd, which is never the
 * workspace the user pointed at, so they are refused rather than guessed.
 * Returns true when a window was focused or spawned for the path.
 */
export function handleOpenPath(
	path: string,
	windowManager: WindowManager,
	spawnWindow: SpawnWindow,
	directoryExists: (target: string) => boolean = isExistingDirectory,
): boolean {
	if (!isAbsolute(path)) return false;
	const target = resolve(path);
	if (!directoryExists(target)) return false;
	for (const win of windowManager.getAllWindows()) {
		if (win.isDestroyed()) continue;
		if (windowManager.recordFor(win)?.cwd !== target) continue;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
		return true;
	}
	spawnWindow(target);
	return true;
}

function handleDeepLink(url: string, windowManager: WindowManager, spawnWindow: SpawnWindow): void {
	const payload = parseDeepLinkUrl(url);
	if (!payload) return;

	const win = windowManager.getMainWindow() ?? spawnWindow();
	if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
	windowManager.revealWindow(win);
	windowManager.openDeepLink(win, payload);
}
