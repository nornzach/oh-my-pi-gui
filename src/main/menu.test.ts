import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_EVENTS } from "../shared/ipc-types";

const { menuBuildMock, menuSetAppMock, openExternalMock, confirmDiscardMock } = vi.hoisted(() => ({
	menuBuildMock: vi.fn((template: unknown) => ({ template })),
	menuSetAppMock: vi.fn(),
	openExternalMock: vi.fn(async () => {}),
	confirmDiscardMock: vi.fn(() => true),
}));

vi.mock("electron", () => ({
	app: { name: "omp", showAboutPanel: vi.fn(), getLocale: () => "en-US" },
	Menu: { buildFromTemplate: menuBuildMock, setApplicationMenu: menuSetAppMock },
	shell: { openExternal: openExternalMock },
}));

vi.mock("./app-quit", () => ({
	confirmDiscardFileDrafts: confirmDiscardMock,
}));

vi.mock("./i18n", () => ({
	getMainLanguage: () => "en",
	mainT: (key: string) => key,
}));

vi.mock("./shortcuts", () => ({
	nativeShortcut: () => undefined,
}));

import { createMenu } from "./menu";

interface MenuItemLike {
	label?: string;
	submenu?: MenuItemLike[];
	click?: () => void;
}

function findMenuItem(items: MenuItemLike[], label: string): MenuItemLike | undefined {
	for (const item of items) {
		if (item.label === label) return item;
		if (item.submenu) {
			const nested = findMenuItem(item.submenu, label);
			if (nested) return nested;
		}
	}
	return undefined;
}

beforeEach(() => {
	menuBuildMock.mockClear();
	menuSetAppMock.mockClear();
	openExternalMock.mockReset();
	openExternalMock.mockResolvedValue(undefined);
	confirmDiscardMock.mockReset();
	confirmDiscardMock.mockReturnValue(true);
});

describe("createMenu safety guards", () => {
	it("skips webContents.send and reload when the target window or webContents is destroyed", () => {
		const sendMock = vi.fn();
		const reloadMock = vi.fn();
		let winDestroyed = false;
		let wcDestroyed = true;
		const win = {
			isDestroyed: () => winDestroyed,
			close: vi.fn(),
			webContents: {
				isDestroyed: () => wcDestroyed,
				send: sendMock,
				reload: reloadMock,
				reloadIgnoringCache: vi.fn(),
			},
		};
		const created = Object.assign(new EventEmitter(), {
			isDestroyed: () => false,
			webContents: { isDestroyed: () => true, send: vi.fn() },
		});
		const spawnWindow = vi.fn(() => created as never);
		const windowManager = {
			getTargetWindow: () => win,
			revealWindow: vi.fn(),
			recordFor: () => ({ cwd: "/tmp" }),
		};
		const browserHost = { find: vi.fn(() => false) };

		createMenu(windowManager as never, spawnWindow, browserHost as never);
		const template = menuBuildMock.mock.calls[0]?.[0] as MenuItemLike[];

		// Target window has destroyed webContents: sendMenuAction spawns instead of calling send on destroyed webContents.
		findMenuItem(template, "menu.newSession")?.click?.();
		expect(sendMock).not.toHaveBeenCalled();
		expect(spawnWindow).toHaveBeenCalledTimes(1);
		created.emit("ready-to-show");
		expect(created.webContents.send).not.toHaveBeenCalled();

		// Reload checks destroyed state AFTER confirmDiscardFileDrafts returns.
		wcDestroyed = false;
		confirmDiscardMock.mockImplementationOnce(() => {
			winDestroyed = true;
			return true;
		});
		findMenuItem(template, "browser.reload")?.click?.();
		expect(reloadMock).not.toHaveBeenCalled();

		// Alive window receives menu action normally.
		winDestroyed = false;
		wcDestroyed = false;
		findMenuItem(template, "menu.openProject")?.click?.();
		expect(sendMock).toHaveBeenCalledWith(IPC_EVENTS.MENU_ACTION, { action: "open-project" });
	});

	it("handles shell.openExternal rejections in Help -> Documentation without unhandled rejections", async () => {
		openExternalMock.mockRejectedValueOnce(new Error("no browser"));
		const windowManager = {
			getTargetWindow: () => null,
			revealWindow: vi.fn(),
			recordFor: () => undefined,
		};
		createMenu(
			windowManager as never,
			vi.fn(() => null),
			{ find: () => false } as never,
		);
		const template = menuBuildMock.mock.calls[0]?.[0] as MenuItemLike[];
		findMenuItem(template, "menu.documentation")?.click?.();
		await Promise.resolve();
		expect(openExternalMock).toHaveBeenCalledWith("https://github.com/nornzach/oh-my-pi-gui");
	});
});
