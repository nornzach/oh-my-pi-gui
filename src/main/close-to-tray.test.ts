import { describe, expect, it } from "vitest";
import {
	isWindowShown,
	shouldHideWindowOnClose,
	shouldPersistWindowBounds,
	shouldQuitWhenAllWindowsClosed,
} from "./close-to-tray";

describe("shouldHideWindowOnClose (#111)", () => {
	it("hides when no other visible window remains on Windows and Linux with closeToTray enabled", () => {
		expect(
			shouldHideWindowOnClose({ platform: "win32", closeToTray: true, quitting: false, otherVisibleWindowCount: 0 }),
		).toBe(true);
		expect(
			shouldHideWindowOnClose({ platform: "linux", closeToTray: true, quitting: false, otherVisibleWindowCount: 0 }),
		).toBe(true);
	});

	it("closes normally when closeToTray is disabled", () => {
		expect(
			shouldHideWindowOnClose({
				platform: "win32",
				closeToTray: false,
				quitting: false,
				otherVisibleWindowCount: 0,
			}),
		).toBe(false);
	});

	it("closes secondary windows (visible or minimized) normally when another visible window remains on screen", () => {
		expect(
			shouldHideWindowOnClose({ platform: "win32", closeToTray: true, quitting: false, otherVisibleWindowCount: 1 }),
		).toBe(false);
	});

	it("always allows closing when an explicit quit is in progress", () => {
		expect(
			shouldHideWindowOnClose({ platform: "win32", closeToTray: true, quitting: true, otherVisibleWindowCount: 0 }),
		).toBe(false);
	});

	it("never intercepts close on macOS", () => {
		expect(
			shouldHideWindowOnClose({
				platform: "darwin",
				closeToTray: true,
				quitting: false,
				otherVisibleWindowCount: 0,
			}),
		).toBe(false);
	});
});

describe("isWindowShown & shouldPersistWindowBounds (#111)", () => {
	it("treats minimized windows as not shown even when Electron reports isVisible=true", () => {
		expect(isWindowShown({ isVisible: () => true, isMinimized: () => false })).toBe(true);
		expect(isWindowShown({ isVisible: () => true, isMinimized: () => true })).toBe(false);
		expect(isWindowShown({ isVisible: () => false, isMinimized: () => false })).toBe(false);
	});

	it("refuses to overwrite saved window bounds when hidden, minimized, or destroyed", () => {
		expect(
			shouldPersistWindowBounds({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false }),
		).toBe(true);
		expect(
			shouldPersistWindowBounds({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => true }),
		).toBe(false);
		expect(
			shouldPersistWindowBounds({ isDestroyed: () => false, isVisible: () => false, isMinimized: () => false }),
		).toBe(false);
		expect(
			shouldPersistWindowBounds({ isDestroyed: () => true, isVisible: () => true, isMinimized: () => false }),
		).toBe(false);
	});
});

describe("shouldQuitWhenAllWindowsClosed (#111)", () => {
	it("quits on Windows/Linux when closeToTray is disabled", () => {
		expect(shouldQuitWhenAllWindowsClosed({ platform: "win32", closeToTray: false, quitting: false })).toBe(true);
		expect(shouldQuitWhenAllWindowsClosed({ platform: "linux", closeToTray: false, quitting: false })).toBe(true);
	});

	it("keeps running on Windows/Linux when closeToTray is enabled", () => {
		expect(shouldQuitWhenAllWindowsClosed({ platform: "win32", closeToTray: true, quitting: false })).toBe(false);
		expect(shouldQuitWhenAllWindowsClosed({ platform: "linux", closeToTray: true, quitting: false })).toBe(false);
	});

	it("never requests a duplicate quit when quitting is already in progress or on macOS", () => {
		expect(shouldQuitWhenAllWindowsClosed({ platform: "win32", closeToTray: false, quitting: true })).toBe(false);
		expect(shouldQuitWhenAllWindowsClosed({ platform: "darwin", closeToTray: false, quitting: false })).toBe(false);
	});
});
