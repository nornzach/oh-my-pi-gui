/**
 * Native application menu for the omp GUI.
 */
import { app, Menu, type MenuItemConstructorOptions, shell } from "electron";
import { IPC_EVENTS, type MenuAction } from "../shared/ipc-types";
import { confirmDiscardFileDrafts } from "./app-quit";
import type { BrowserHost } from "./browser-host";
import { getMainLanguage, mainT } from "./i18n";
import { nativeShortcut } from "./shortcuts";
import type { SpawnWindow, WindowManager } from "./window";

function sendMenuAction(windowManager: WindowManager, spawnWindow: SpawnWindow, action: MenuAction): void {
	const win = windowManager.getTargetWindow();
	if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
		windowManager.revealWindow(win);
		if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
			win.webContents.send(IPC_EVENTS.MENU_ACTION, { action });
		}
		return;
	}
	// No windows open (macOS keep-running): spawn one and deliver once its
	// renderer is up, instead of dropping the action silently.
	const created = spawnWindow();
	created?.once("ready-to-show", () => {
		if (!created.isDestroyed() && !created.webContents.isDestroyed()) {
			created.webContents.send(IPC_EVENTS.MENU_ACTION, { action });
		}
	});
}

export function createMenu(windowManager: WindowManager, spawnWindow: SpawnWindow, browserHost: BrowserHost): void {
	const language = getMainLanguage();
	// Find next/previous: ⌘G on macOS; elsewhere F3, since Ctrl+G opens the composer's editor.
	const mac = process.platform === "darwin";
	// Chord rule: a shortcut the renderer keymap owns must NOT also be a menu
	// accelerator. Electron resolves menu accelerators before the keydown reaches
	// the webContents, so the duplicate would fire while the user's remap of the
	// same action stayed dead. Menu-only chords live in shared/hotkeys.ts, which
	// the keymap reads as reserved.
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === "darwin"
			? [
					{
						label: app.name,
						submenu: [
							{ role: "about" as const },
							{
								label: mainT("menu.settings", language),
								// No accelerator: ⌘, (and its ⌃, twin) belong to the renderer
								// keymap so users can remap them.
								click: () => sendMenuAction(windowManager, spawnWindow, "open-settings"),
							},
							{ type: "separator" as const },
							{ role: "services" as const },
							{ type: "separator" as const },
							{ role: "hide" as const },
							{ role: "hideOthers" as const },
							{ role: "unhide" as const },
							{ type: "separator" as const },
							{ role: "quit" as const },
						],
					},
				]
			: []),
		{
			label: mainT("menu.file", language),
			submenu: [
				{
					label: mainT("menu.openProject", language),
					// No accelerator: ⇧⌘O is the default of the system-wide window
					// toggle (index.ts). Registering it here too makes macOS fire
					// both (dialog + hide) and Windows swallow the menu shortcut
					// entirely. The menu item stays clickable.
					click: () => sendMenuAction(windowManager, spawnWindow, "open-project"),
				},
				{ type: "separator" },
				{
					label: mainT("menu.newSession", language),
					accelerator: nativeShortcut("session.new"),
					click: () => sendMenuAction(windowManager, spawnWindow, "new-session"),
				},
				{
					// No accelerator: ⌘T/⇧⌘T live in the renderer keymap so users can
					// remap them. A menu accelerator would fire first and make the
					// remappable chords dead (precedent: ⌘⇧O above).
					label: mainT("menu.newTab", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "new-tab"),
				},
				{
					label: mainT("menu.newChatTab", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "new-chat-tab"),
				},
				{
					label: mainT("menu.newWindow", language),
					accelerator: nativeShortcut("window.new"),
					click: () => {
						// Open a parallel window in the target window's project (its
						// sidecar keeps running untouched in the current window). With no
						// project to inherit, spawn without a cwd: that is the request for
						// the GUI-owned workspace, whereas the process cwd is "/" for an
						// app launched from Finder.
						const win = windowManager.getTargetWindow();
						spawnWindow(win && !win.isDestroyed() ? windowManager.recordFor(win)?.cwd : undefined);
					},
				},
				...(process.platform === "darwin"
					? []
					: [
							{ type: "separator" as const },
							{
								label: mainT("menu.settings", language),
								// No accelerator: the renderer keymap owns ⌘, so users can remap it.
								click: () => sendMenuAction(windowManager, spawnWindow, "open-settings"),
							},
							{ type: "separator" as const },
							{ role: "quit" as const },
						]),
			],
		},
		{
			label: mainT("menu.edit", language),
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "selectAll" },
				{ type: "separator" },
				{
					label: mainT("menu.find", language),
					accelerator: nativeShortcut("browser.find"),
					click: () => {
						if (!browserHost.find("find")) sendMenuAction(windowManager, spawnWindow, "find");
					},
				},
				{
					label: mainT("menu.findNext", language),
					accelerator: mac ? "Cmd+G" : "F3",
					click: () => {
						if (!browserHost.find("next")) sendMenuAction(windowManager, spawnWindow, "find-next");
					},
				},
				{
					label: mainT("menu.findPrevious", language),
					accelerator: mac ? "Cmd+Shift+G" : "Shift+F3",
					click: () => {
						if (!browserHost.find("previous")) sendMenuAction(windowManager, spawnWindow, "find-previous");
					},
				},
			],
		},
		{
			label: mainT("menu.view", language),
			submenu: [
				{
					label: mainT("menu.commandCenter", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-command-center"),
				},
				{
					label: mainT("menu.contextReport", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-context-report"),
				},
				{
					label: mainT("menu.stats", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-stats"),
				},
				{
					label: mainT("menu.jobs", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-jobs"),
				},
				{
					label: mainT("menu.hotkeys", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-hotkeys"),
				},
				{ type: "separator" },
				{
					label: mainT("menu.toggleSidebar", language),
					// No accelerator: ⌘B/⌃B belong to the renderer keymap.
					click: () => sendMenuAction(windowManager, spawnWindow, "toggle-sidebar"),
				},
				{
					label: mainT("menu.togglePanel", language),
					// No accelerator: ⌘J/⌃J belong to the renderer keymap.
					click: () => sendMenuAction(windowManager, spawnWindow, "toggle-panel"),
				},
				{ type: "separator" },
				{
					label: mainT("browser.reload", language),
					// On Windows/Linux, Ctrl+R belongs to composer.history (`⌃R`), so use F5 there.
					accelerator: mac ? "Cmd+R" : "F5",
					click: () => {
						const win = windowManager.getTargetWindow();
						if (
							win &&
							!win.isDestroyed() &&
							confirmDiscardFileDrafts(win) &&
							!win.isDestroyed() &&
							!win.webContents.isDestroyed()
						) {
							win.webContents.reload();
						}
					},
				},
				{
					label: mainT("menu.forceReload", language),
					accelerator: "CmdOrCtrl+Shift+R",
					click: () => {
						const win = windowManager.getTargetWindow();
						if (
							win &&
							!win.isDestroyed() &&
							confirmDiscardFileDrafts(win) &&
							!win.isDestroyed() &&
							!win.webContents.isDestroyed()
						) {
							win.webContents.reloadIgnoringCache();
						}
					},
				},
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{
					// No accelerators: ⌥W and ⌘=/⌘-/⌘0 live in the renderer keymap so
					// users can remap them and font-size adjustments are never hijacked
					// by Electron's default webContents zoom roles.
					label: mainT("menu.cycleChatWidth", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "cycle-chat-width"),
				},
				{
					label: mainT("menu.fontSizeReset", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "font-size-reset"),
				},
				{
					label: mainT("menu.fontSizeIncrease", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "font-size-increase"),
				},
				{
					label: mainT("menu.fontSizeDecrease", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "font-size-decrease"),
				},
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{
			// The macOS habit this serves: ⌘W closes a TAB, ⇧⌘W closes the window.
			// `{ role: "close" }` in File was window-level, so the first ⌘W killed
			// the whole window — every tab and sidecar in it.
			label: mainT("menu.window", language),
			submenu: [
				{
					label: mainT("menu.closeTab", language),
					// No accelerator: ⌘W belongs to the renderer keymap so users can
					// remap it; a menu accelerator would fire first (precedent: ⌘T).
					click: () => sendMenuAction(windowManager, spawnWindow, "close-tab"),
				},
				{
					label: mainT("menu.closeWindow", language),
					accelerator: nativeShortcut("window.close"),
					click: () => {
						const win = windowManager.getTargetWindow();
						if (win && !win.isDestroyed()) win.close();
					},
				},
				{ type: "separator" },
				{ role: "minimize" },
				...(process.platform === "darwin"
					? [{ role: "zoom" as const }, { type: "separator" as const }, { role: "front" as const }]
					: []),
			],
		},
		{
			label: mainT("menu.session", language),
			submenu: [
				{
					label: mainT("menu.importSession", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-import"),
				},
				{
					label: mainT("menu.branchPicker", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-branch-picker"),
				},
				{
					label: mainT("menu.sessionTree", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-session-tree"),
				},
				{ type: "separator" },
				{
					label: mainT("menu.sessionInfo", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-session-info"),
				},
				{
					label: mainT("menu.shareSession", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-share-session"),
				},
				{
					label: mainT("menu.exportHtml", language),
					accelerator: nativeShortcut("session.exportHtml"),
					click: () => sendMenuAction(windowManager, spawnWindow, "export-html"),
				},
				{
					label: mainT("menu.handoff", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "handoff"),
				},
			],
		},
		{
			label: mainT("menu.tools", language),
			submenu: [
				{
					label: mainT("menu.agentHub", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-agent-hub"),
				},
				{
					label: mainT("menu.memory", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-memory"),
				},
				{
					label: mainT("menu.modes", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-modes"),
				},
				{
					label: mainT("menu.providers", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-providers"),
				},
				{
					label: mainT("menu.modelRoles", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-model-roles"),
				},
				{
					label: mainT("menu.modelPicker", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-model-picker"),
				},
				{
					label: mainT("menu.capabilities", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-capabilities"),
				},
				{
					label: mainT("menu.usage", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-usage"),
				},
				{ type: "separator" },
				{
					label: mainT("menu.extensions", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-extensions"),
				},
				{
					label: mainT("menu.inventory", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-inventory"),
				},
				{
					label: mainT("menu.prCenter", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-pr-center"),
				},
				{
					label: mainT("menu.scheduledTasks", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-scheduled-tasks"),
				},
				{
					label: mainT("menu.workspaceDirs", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-workspace-dirs"),
				},
				{
					label: mainT("menu.workspaceChanges", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-git"),
				},
				{
					label: mainT("menu.restartCore", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "restart-sidecar"),
				},
				{ type: "separator" },
				{
					label: mainT("menu.debugConsole", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-debug"),
				},
			],
		},
		{
			label: mainT("menu.help", language),
			submenu: [
				{
					label: mainT("menu.about", language),
					click: () => app.showAboutPanel(),
				},
				{
					label: mainT("menu.reportIssue", language),
					click: () => sendMenuAction(windowManager, spawnWindow, "open-feedback"),
				},
				{
					label: mainT("menu.documentation", language),
					click: () => void shell.openExternal("https://github.com/nornzach/oh-my-pi-gui").catch(() => {}),
				},
			],
		},
	];

	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
