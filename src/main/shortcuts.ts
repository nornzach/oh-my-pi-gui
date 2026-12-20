/**
 * The user's saved shortcuts as the main process applies them: the menu's
 * accelerators and the system-wide show/hide shortcut. The renderer's Keyboard
 * Shortcuts settings page writes the same two prefs keys; ipc.ts calls
 * `applyWindowToggle` and rebuilds the menu whenever either changes.
 */

import { globalShortcut } from "electron";
import Store from "electron-store";
import {
	type KeyboardLayout,
	keyboardLayout,
	keyboardLayoutFrom,
	positionalAccelerator,
	setKeyboardLayout,
} from "../shared/chord";
import { KEYMAP_DISABLED_PREF, KEYMAP_OVERRIDES_PREF, type NativeChordId, nativeAccelerator } from "../shared/hotkeys";
import type { IpcWindowToggleStatus } from "../shared/ipc-types";

// Lazy electron-store getters so --user-data-dir and app.setName("omp") take effect first.
let prefsStore: Store<Record<string, unknown>> | null = null;
function getPrefs(): Store<Record<string, unknown>> {
	prefsStore ??= new Store<Record<string, unknown>>({ name: "prefs" });
	return prefsStore;
}
const mac = process.platform === "darwin";
// The layout the renderer last reported, kept so the first registration at
// startup already lands on the right key.
let layoutStoreRef: Store<{ layout?: Record<string, string> }> | null = null;
let layoutHydrated = false;
function getLayoutStore(): Store<{ layout?: Record<string, string> }> {
	layoutStoreRef ??= new Store<{ layout?: Record<string, string> }>({ name: "keyboard-layout" });
	return layoutStoreRef;
}
function ensureStoredLayoutLoaded(): void {
	if (layoutHydrated) return;
	layoutHydrated = true;
	setKeyboardLayout(storedLayout());
}

let toggleHandler: (() => void) | null = null;
let quickLauncherHandler: (() => void) | null = null;
let registeredAccelerator: string | undefined;
let quickLauncherAccelerator: string | undefined;
let status: IpcWindowToggleStatus = { registered: false };

const QUICK_LAUNCHER_ACCELERATOR = "CommandOrControl+Shift+Space";

/** Normalize an Electron accelerator string so modifier order & CmdOrCtrl aliases compare identically. */
function canonicalAccelerator(accelerator: string): string {
	const tokens = accelerator
		.split("+")
		.map(part => {
			const lower = part.trim().toLowerCase();
			if (lower === "commandorcontrol" || lower === "cmdorctrl") return mac ? "command" : "control";
			if (lower === "cmd" || lower === "meta" || lower === "super") return "command";
			if (lower === "ctrl") return "control";
			if (lower === "option") return "alt";
			return lower;
		})
		.filter(Boolean);
	const key = tokens.pop() ?? "";
	return [...new Set(tokens)].sort().concat(key).join("+");
}

function ensureQuickLauncherRegistered(): void {
	if (!quickLauncherHandler) return;
	if (
		registeredAccelerator &&
		canonicalAccelerator(registeredAccelerator) === canonicalAccelerator(QUICK_LAUNCHER_ACCELERATOR)
	) {
		// User explicitly bound window.toggle to this chord — yield cleanly.
		quickLauncherAccelerator = undefined;
		return;
	}
	if (quickLauncherAccelerator) return;
	try {
		if (globalShortcut.register(QUICK_LAUNCHER_ACCELERATOR, quickLauncherHandler)) {
			quickLauncherAccelerator = QUICK_LAUNCHER_ACCELERATOR;
		}
	} catch {
		// Another app owns the shortcut; tray & command palette still open the launcher.
	}
}

/** Best-effort registration for the floating Quick Launcher shortcut. */
export function bindQuickLauncher(handler: () => void): void {
	quickLauncherHandler = handler;
	if (quickLauncherAccelerator) {
		globalShortcut.unregister(quickLauncherAccelerator);
		quickLauncherAccelerator = undefined;
	}
	ensureQuickLauncherRegistered();
}

/** Accelerator for a native shortcut under the saved prefs; undefined when turned off. */
export function nativeShortcut(id: NativeChordId): string | undefined {
	const prefs = getPrefs();
	return nativeAccelerator(id, prefs.get(KEYMAP_OVERRIDES_PREF), prefs.get(KEYMAP_DISABLED_PREF), mac);
}

/** Install the show/hide handler and register it under the saved shortcut. */
export function bindWindowToggle(handler: () => void): void {
	ensureStoredLayoutLoaded();
	toggleHandler = handler;
	applyWindowToggle();
}

/** Re-register the show/hide shortcut after the saved shortcuts changed. */
export function applyWindowToggle(): IpcWindowToggleStatus {
	if (registeredAccelerator) globalShortcut.unregister(registeredAccelerator);
	registeredAccelerator = undefined;
	const accelerator = nativeShortcut("window.toggle");
	if (!accelerator || !toggleHandler) {
		status = { accelerator, registered: false };
		ensureQuickLauncherRegistered();
		return status;
	}
	// macOS registers by US key position; Windows and Linux already go by the layout's character.
	const target = mac ? positionalAccelerator(accelerator, keyboardLayout()) : accelerator;
	if (quickLauncherAccelerator && canonicalAccelerator(target) === canonicalAccelerator(quickLauncherAccelerator)) {
		globalShortcut.unregister(quickLauncherAccelerator);
		quickLauncherAccelerator = undefined;
	}
	let registered = false;
	try {
		registered = globalShortcut.register(target, toggleHandler);
	} catch (error) {
		console.warn(`[shortcuts] could not register ${target}:`, error);
	}
	if (registered) registeredAccelerator = target;
	else console.warn(`[shortcuts] ${accelerator} is held by another app; the window shortcut is inactive`);
	ensureQuickLauncherRegistered();
	status = { accelerator, registered };
	return status;
}

export function windowToggleStatus(): IpcWindowToggleStatus {
	return status;
}

/**
 * The keyboard layout a window read (`navigator.keyboard.getLayoutMap()`): the
 * main process reads built-in browser keystrokes and places the system-wide
 * shortcut by it. Re-registers only when the layout changed.
 */
export function updateKeyboardLayout(raw: unknown): void {
	if (!raw || typeof raw !== "object") return;
	ensureStoredLayoutLoaded();
	const layout = keyboardLayoutFrom(Object.entries(raw));
	if (sameLayout(layout, keyboardLayout())) return;
	setKeyboardLayout(layout);
	getLayoutStore().set("layout", layout);
	if (toggleHandler) applyWindowToggle();
}

function storedLayout(): KeyboardLayout {
	const raw = getLayoutStore().get("layout");
	return raw && typeof raw === "object" ? keyboardLayoutFrom(Object.entries(raw)) : {};
}

function sameLayout(a: KeyboardLayout, b: KeyboardLayout): boolean {
	const codes = Object.keys(a);
	return codes.length === Object.keys(b).length && codes.every(code => a[code] === b[code]);
}
