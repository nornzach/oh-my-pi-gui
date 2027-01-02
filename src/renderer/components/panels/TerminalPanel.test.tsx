/**
 * TerminalPanel shell picker & tab-switching tests (#157):
 * - Split button (`+` / `▾`) probes available shells, opens a new terminal tab
 *   with the chosen shell, and persists GUI-only `terminalDefaultShell` without
 *   writing Core's `shellPath`.
 * - Right-clicking a user shell tab (`kind === "shell"`) offers shell switching
 *   in the same `cwd` with confirmation when running; agent tabs (`command`,
 *   `background`, `session`) never offer shell switching.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalShellOption } from "../../../shared/ipc-types";
import type { RpcCommand, RpcResponse, RpcTerminalInfo } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useTabsStore } from "../../stores/tabs";
import {
	forgetTabTerminals,
	handleTerminalFrame,
	resetDefaultTerminalShellForTest,
	setDefaultTerminalShell,
	TERMINAL_DEFAULT_SHELL_PREF,
	useTerminalsStore,
} from "../../stores/terminals";
import { useToastStore } from "../../stores/toast";
import { TerminalPanel } from "./TerminalPanel";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.getComputedStyle = () => ({ getPropertyValue: () => "" });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
globals.ResizeObserver = class {
	observe() {}
	disconnect() {}
};

vi.mock("@xterm/xterm", () => ({
	Terminal: class {
		options: Record<string, unknown> = {};
		buffer = { active: { length: 0, getLine: () => null } };
		loadAddon() {}
		open() {}
		focus() {}
		write() {}
		clear() {}
		getSelection() {
			return "";
		}
		onData() {}
		onBinary() {}
		onResize() {}
		registerLinkProvider() {}
		dispose() {}
	},
}));
vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class {
		fit() {}
	},
}));
vi.mock("@xterm/addon-search", () => ({
	SearchAddon: class {
		findNext() {}
		findPrevious() {}
		clearDecorations() {}
	},
}));

const elementPrototype = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof elementPrototype.scrollIntoView !== "function") elementPrototype.scrollIntoView = () => {};
if (typeof elementPrototype.focus !== "function") elementPrototype.focus = () => {};

const DETECTED_SHELLS: TerminalShellOption[] = [
	{ path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", label: "PowerShell 7", kind: "pwsh" },
	{ path: "D:\\Program Files\\Git\\bin\\bash.exe", label: "Git Bash", kind: "git-bash" },
	{ path: "C:\\Windows\\System32\\cmd.exe", label: "Command Prompt", kind: "cmd" },
];

let nextTermSeq = 1;
let listedTerminals: RpcTerminalInfo[] = [];
const commandForTab = vi.fn(async (_tabId: string, cmd: RpcCommand): Promise<RpcResponse> => {
	if (cmd.type === "terminal_list") {
		return { type: "response", command: "terminal_list", success: true, data: { terminals: listedTerminals } };
	}
	if (cmd.type === "terminal_open") {
		const id = `t-${nextTermSeq++}`;
		const shellTitle = cmd.shell ? (cmd.shell.split(/[\\/]/).pop() ?? cmd.shell) : "cmd.exe";
		const info: RpcTerminalInfo = {
			terminalId: id,
			kind: "shell",
			title: shellTitle,
			cwd: cmd.cwd ?? "D:\\repo",
			cols: 80,
			rows: 24,
			running: true,
		};
		listedTerminals = [...listedTerminals, info];
		return { type: "response", command: "terminal_open", success: true, data: info };
	}
	if (cmd.type === "terminal_close") {
		listedTerminals = listedTerminals.filter(item => item.terminalId !== cmd.terminalId);
		return { type: "response", command: "terminal_close", success: true };
	}
	return { type: "response", command: cmd.type, success: true };
});
const listTerminalShells = vi.fn(async () => DETECTED_SHELLS);
const showOpenDialog = vi.fn(async () => null as string[] | null);
const prefsGet = vi.fn(async (key?: string): Promise<unknown> => (key === "language" ? "en" : null));
const prefsSet = vi.fn(async () => {});

Object.assign(window as unknown as Record<string, unknown>, {
	omp: {
		rpc: { commandForTab },
		system: { listTerminalShells, showOpenDialog },
		prefs: {
			get: prefsGet,
			set: prefsSet,
			onLanguageChanged: () => () => {},
		},
	},
});

let container: InstanceType<typeof HTMLElement> | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

function reactProp<T>(element: Element | null, name: string): T | undefined {
	if (!element) return undefined;
	const key = Object.getOwnPropertyNames(element).find(k => k.startsWith("__reactProps$"));
	if (!key) return undefined;
	return (element as unknown as Record<string, Record<string, T>>)[key]?.[name];
}

async function mount(): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<TerminalPanel />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	nextTermSeq = 1;
	listedTerminals = [];
	commandForTab.mockClear();
	listTerminalShells.mockClear();
	showOpenDialog.mockClear();
	prefsGet.mockReset();
	prefsGet.mockImplementation(async (key?: string) => (key === "language" ? "en" : null));
	prefsSet.mockClear();
	setDefaultTerminalShell(null, false);
	useToastStore.setState({ toasts: [] });
});

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	container?.remove();
	container = null;
	root = null;
	for (const tabId of Object.keys(useTerminalsStore.getState().byTab)) {
		forgetTabTerminals(tabId);
	}
	useTabsStore.setState({ tabs: [], activeTabId: null });
	setDefaultTerminalShell(null, false);
});

describe("TerminalPanel shell selector (#157)", () => {
	it("opens a new terminal with a selected shell and persists GUI-only default shell without touching Core shellPath", async () => {
		const tabId = "tab-shell-select";
		useTabsStore.setState({
			tabs: [{ id: tabId, cwd: "D:\\repo", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: tabId,
		});
		// Pre-populate one terminal so mount does not auto-open a default shell before our assertions.
		const initialTerm: RpcTerminalInfo = {
			terminalId: "t-initial",
			kind: "shell",
			title: "cmd.exe",
			cwd: "D:\\repo",
			cols: 80,
			rows: 24,
			running: true,
		};
		listedTerminals = [initialTerm];
		handleTerminalFrame(tabId, { type: "terminal_opened", terminal: initialTerm });
		await mount();
		commandForTab.mockClear();

		// Open the shell dropdown via the split button trigger.
		const trigger = document.querySelector("[data-terminal-shell-menu-trigger]");
		expect(trigger).not.toBeNull();
		await act(async () => {
			reactProp<() => void>(trigger, "onClick")?.();
		});
		await flush();
		expect(listTerminalShells).toHaveBeenCalledTimes(1);

		// Pin Git Bash as default terminal shell (GUI preference only, never Core set_setting).
		const pinBtn = [...document.querySelectorAll("[data-terminal-shell-set-default]")].find(
			el => el.getAttribute("data-terminal-shell-set-default") === "D:\\Program Files\\Git\\bin\\bash.exe",
		);
		expect(pinBtn).toBeDefined();
		await act(async () => {
			reactProp<(e: { stopPropagation: () => void }) => void>(
				pinBtn ?? null,
				"onClick",
			)?.({
				stopPropagation: () => {},
			});
		});
		await flush();

		expect(useTerminalsStore.getState().defaultShell).toBe("D:\\Program Files\\Git\\bin\\bash.exe");
		expect(prefsSet).toHaveBeenCalledWith(TERMINAL_DEFAULT_SHELL_PREF, "D:\\Program Files\\Git\\bin\\bash.exe");
		expect(commandForTab).not.toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ type: "set_setting" }),
		);

		// Clicking `+` now uses the saved GUI default shell.
		const newBtn = document.querySelector("[data-terminal-new]");
		await act(async () => {
			reactProp<() => void>(newBtn, "onClick")?.();
		});
		await flush();
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_open",
			shell: "D:\\Program Files\\Git\\bin\\bash.exe",
		});

		// Opening the dropdown again and clicking PowerShell 7 opens a parallel pwsh tab without changing default.
		commandForTab.mockClear();
		await act(async () => {
			reactProp<() => void>(trigger, "onClick")?.();
		});
		await flush();
		const pwshOption = [...document.querySelectorAll("[data-terminal-shell-option]")].find(
			el => el.getAttribute("data-terminal-shell-option") === "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
		);
		expect(pwshOption).toBeDefined();
		await act(async () => {
			reactProp<() => void>(pwshOption ?? null, "onClick")?.();
		});
		await flush();
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_open",
			shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
		});
		expect(useTerminalsStore.getState().defaultShell).toBe("D:\\Program Files\\Git\\bin\\bash.exe");
	});

	it("switches shell in the same cwd for user shell tabs (with running confirmation), and refuses switch menu on agent tabs", async () => {
		const tabId = "tab-shell-switch";
		useTabsStore.setState({
			tabs: [{ id: tabId, cwd: "D:\\repo", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: tabId,
		});
		const userTerm: RpcTerminalInfo = {
			terminalId: "t-user",
			kind: "shell",
			title: "cmd.exe",
			cwd: "D:\\repo\\subpkg",
			cols: 80,
			rows: 24,
			running: true,
		};
		const agentTerm: RpcTerminalInfo = {
			terminalId: "t-agent",
			kind: "session",
			title: "agent-bash",
			cwd: "D:\\repo",
			cols: 80,
			rows: 24,
			running: true,
		};
		listedTerminals = [userTerm, agentTerm];
		handleTerminalFrame(tabId, { type: "terminal_opened", terminal: userTerm });
		handleTerminalFrame(tabId, { type: "terminal_opened", terminal: agentTerm });
		await mount();
		commandForTab.mockClear();

		// Right-clicking an agent-owned terminal (`kind === "session"`) must NOT show any switch-shell menu item.
		const agentChip = document.querySelector('[data-terminal-chip="t-agent"]');
		expect(agentChip).not.toBeNull();
		await act(async () => {
			reactProp<(e: { preventDefault: () => void; clientX: number; clientY: number }) => void>(
				agentChip,
				"onContextMenu",
			)?.({ preventDefault: () => {}, clientX: 20, clientY: 20 });
		});
		await flush();
		expect(document.body.textContent).not.toContain(translate("terminal.switchShell", { shell: "PowerShell 7" }));
		expect(document.body.textContent).not.toContain(translate("terminal.switchShellBrowse"));

		// Right-clicking the user shell tab (`kind === "shell"`) offers shell switching.
		const userChip = document.querySelector('[data-terminal-chip="t-user"]');
		expect(userChip).not.toBeNull();
		await act(async () => {
			reactProp<(e: { preventDefault: () => void; clientX: number; clientY: number }) => void>(
				userChip,
				"onContextMenu",
			)?.({ preventDefault: () => {}, clientX: 20, clientY: 20 });
		});
		await flush();
		const switchItem = [...document.querySelectorAll('button[role="menuitem"]')].find(btn =>
			btn.textContent?.includes(translate("terminal.switchShell", { shell: "PowerShell 7" })),
		);
		expect(switchItem).toBeDefined();

		await act(async () => {
			reactProp<() => void>(switchItem ?? null, "onClick")?.();
		});
		await flush();

		// Because `t-user` is running, a confirmation dialog appears before replacing it.
		const confirmBtn = document.querySelector("[data-terminal-switch-confirm]");
		expect(confirmBtn).not.toBeNull();
		expect(commandForTab).not.toHaveBeenCalledWith(tabId, expect.objectContaining({ type: "terminal_close" }));

		await act(async () => {
			reactProp<() => void>(confirmBtn, "onClick")?.();
		});
		await flush();

		// Reopened in the exact same `cwd` (`D:\repo\subpkg`) and dimensions with PowerShell 7, then closed old `t-user`.
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_open",
			cols: 80,
			rows: 24,
			cwd: "D:\\repo\\subpkg",
			shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
		});
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_close",
			terminalId: "t-user",
		});
	});

	it("waits for async persisted terminalDefaultShell before auto-opening the first shell and falls back with a toast when uninstalled", async () => {
		const tabId = "tab-shell-hydrate";
		resetDefaultTerminalShellForTest();
		const deferredPref = Promise.withResolvers<string | null>();
		prefsGet.mockImplementation(async (key?: string) => {
			if (key === TERMINAL_DEFAULT_SHELL_PREF) return deferredPref.promise;
			return "en";
		});
		useTabsStore.setState({
			tabs: [{ id: tabId, cwd: "D:\\repo", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: tabId,
		});

		await mount();
		// Auto-open must NOT have spawned the system default before prefs resolved.
		expect(commandForTab).not.toHaveBeenCalledWith(tabId, expect.objectContaining({ type: "terminal_open" }));

		// Resolve saved default shell -> auto-open uses the persisted shell.
		await act(async () => {
			deferredPref.resolve("D:\\Program Files\\Git\\bin\\bash.exe");
			await Promise.resolve();
		});
		await flush();
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_open",
			shell: "D:\\Program Files\\Git\\bin\\bash.exe",
		});

		// Simulate that pinned default shell being uninstalled later: `+` falls back to system default and warns.
		commandForTab.mockClear();
		commandForTab.mockImplementationOnce(async () => ({
			type: "response",
			command: "terminal_open",
			success: false,
			error: "Terminal shell not found or not executable: D:\\Program Files\\Git\\bin\\bash.exe",
		}));
		const newBtn = document.querySelector("[data-terminal-new]");
		await act(async () => {
			reactProp<() => void>(newBtn, "onClick")?.();
		});
		await flush();
		expect(commandForTab).toHaveBeenNthCalledWith(1, tabId, {
			type: "terminal_open",
			shell: "D:\\Program Files\\Git\\bin\\bash.exe",
		});
		expect(commandForTab).toHaveBeenNthCalledWith(2, tabId, { type: "terminal_open" });
		expect(
			useToastStore
				.getState()
				.toasts.some(
					item =>
						item.variant === "warning" &&
						item.message === translate("terminal.shellDefaultFallback", { shell: "bash.exe" }),
				),
		).toBe(true);
	});

	it("renders exited-shell recovery bar with Restart shell and Close actions when the active shell exits (UX-B09)", async () => {
		const tabId = "tab-exited-recovery";
		useTabsStore.setState({
			tabs: [{ id: tabId, cwd: "D:\\repo", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: tabId,
		});
		const initialTerm: RpcTerminalInfo = {
			terminalId: "t-initial-running",
			kind: "shell",
			title: "cmd.exe",
			cwd: "D:\\repo",
			cols: 80,
			rows: 24,
			running: true,
		};
		listedTerminals = [initialTerm];
		handleTerminalFrame(tabId, { type: "terminal_opened", terminal: initialTerm });
		await mount();
		commandForTab.mockClear();

		// Open a Git Bash shell explicitly so TerminalPanel records its executable path.
		const trigger = document.querySelector("[data-terminal-shell-menu-trigger]");
		await act(async () => {
			reactProp<() => void>(trigger, "onClick")?.();
		});
		await flush();
		const bashOption = [...document.querySelectorAll("[data-terminal-shell-option]")].find(
			el => el.getAttribute("data-terminal-shell-option") === "D:\\Program Files\\Git\\bin\\bash.exe",
		);
		await act(async () => {
			reactProp<() => void>(bashOption ?? null, "onClick")?.();
		});
		await flush();
		const openedId = useTerminalsStore.getState().byTab[tabId]?.activeId;
		expect(openedId).toBeTruthy();
		commandForTab.mockClear();

		// Shell exits -> exited recovery bar appears with Restart shell & Close buttons.
		await act(async () => {
			handleTerminalFrame(tabId, {
				type: "terminal_exit",
				terminalId: openedId!,
				exitCode: 1,
				cancelled: false,
				timedOut: false,
			});
		});
		await flush();
		const exitedBar = document.querySelector("[data-terminal-exited-bar]");
		expect(exitedBar).not.toBeNull();
		expect(exitedBar?.textContent).toContain(translate("terminal.exitedNotice"));

		// Clicking Restart shell re-spawns the SAME shell in the same cwd and closes the dead chip.
		const restartBtn = document.querySelector("[data-terminal-restart]");
		expect(restartBtn?.textContent).toContain(translate("terminal.restartShell"));
		await act(async () => {
			reactProp<() => void>(restartBtn, "onClick")?.();
		});
		await flush();

		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_open",
			cols: 80,
			rows: 24,
			cwd: "D:\\repo",
			shell: "D:\\Program Files\\Git\\bin\\bash.exe",
		});
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_close",
			terminalId: openedId!,
		});

		// Exit the replacement shell and click Close in the exited bar -> closes the terminal.
		const replacementId = useTerminalsStore.getState().byTab[tabId]?.activeId;
		expect(replacementId).toBeTruthy();
		expect(replacementId).not.toBe(openedId);
		commandForTab.mockClear();
		await act(async () => {
			handleTerminalFrame(tabId, {
				type: "terminal_exit",
				terminalId: replacementId!,
				exitCode: 0,
				cancelled: false,
				timedOut: false,
			});
		});
		await flush();
		const closeBtn = document.querySelector("[data-terminal-exited-close]");
		expect(closeBtn?.textContent).toContain(translate("terminal.closeTab"));
		await act(async () => {
			reactProp<() => void>(closeBtn, "onClick")?.();
		});
		await flush();
		expect(commandForTab).toHaveBeenCalledWith(tabId, {
			type: "terminal_close",
			terminalId: replacementId!,
		});
	});

	it("clears pendingSwitch confirmation modal when activeTabId changes so confirming never mutates the old tab (UX-B09)", async () => {
		const tabA = "tab-switch-a";
		const tabB = "tab-switch-b";
		useTabsStore.setState({
			tabs: [
				{ id: tabA, cwd: "D:\\repo-a", status: "ready", kind: "agent", unreadDone: false },
				{ id: tabB, cwd: "D:\\repo-b", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: tabA,
		});
		const termA: RpcTerminalInfo = {
			terminalId: "t-a-1",
			kind: "shell",
			title: "cmd.exe",
			cwd: "D:\\repo-a",
			cols: 80,
			rows: 24,
			running: true,
		};
		const termB: RpcTerminalInfo = {
			terminalId: "t-b-1",
			kind: "shell",
			title: "cmd.exe",
			cwd: "D:\\repo-b",
			cols: 80,
			rows: 24,
			running: true,
		};
		listedTerminals = [termA];
		handleTerminalFrame(tabA, { type: "terminal_opened", terminal: termA });
		handleTerminalFrame(tabB, { type: "terminal_opened", terminal: termB });
		await mount();
		commandForTab.mockClear();

		// Open context menu on Tab A's running shell and trigger shell switch -> confirmation modal opens.
		const chipA = document.querySelector('[data-terminal-chip="t-a-1"]');
		await act(async () => {
			reactProp<(e: { preventDefault: () => void; clientX: number; clientY: number }) => void>(
				chipA,
				"onContextMenu",
			)?.({ preventDefault: () => {}, clientX: 20, clientY: 20 });
		});
		await flush();
		const switchItem = [...document.querySelectorAll('button[role="menuitem"]')].find(btn =>
			btn.textContent?.includes(translate("terminal.switchShell", { shell: "PowerShell 7" })),
		);
		await act(async () => {
			reactProp<() => void>(switchItem ?? null, "onClick")?.();
		});
		await flush();
		expect(document.querySelector("[data-terminal-switch-confirm]")).not.toBeNull();

		// Switch to Tab B while the confirm modal is open -> modal closes immediately and cannot mutate Tab A.
		listedTerminals = [termB];
		await act(async () => {
			useTabsStore.setState({ activeTabId: tabB });
		});
		await flush();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		// Even clicking the fading confirm button before exit animation unmounts must NOT mutate Tab A.
		const fadingConfirm = document.querySelector("[data-terminal-switch-confirm]");
		if (fadingConfirm) {
			await act(async () => {
				reactProp<() => void>(fadingConfirm, "onClick")?.();
			});
			await flush();
		}
		expect(commandForTab).not.toHaveBeenCalledWith(tabA, expect.objectContaining({ type: "terminal_open" }));
		expect(commandForTab).not.toHaveBeenCalledWith(tabA, expect.objectContaining({ type: "terminal_close" }));
	});
});
