import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcCommand, RpcResponse, RpcTerminalInfo } from "../../shared/rpc-types";
import { TerminalPanel } from "../components/panels/TerminalPanel";
import { I18nProvider } from "../lib/i18n";
import { useTabsStore } from "./tabs";
import { forgetTabTerminals, handleTerminalFrame, syncTerminals, terminalView, useTerminalsStore } from "./terminals";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	getComputedStyle: () => ({ getPropertyValue: () => "" }),
	ResizeObserver: class {
		observe() {}
		disconnect() {}
	},
});

const termFocusCalls = new Map<string, number>();
const termWrites = new Map<string, string[]>();
let createdSeq = 0;

vi.mock("@xterm/xterm", () => ({
	Terminal: class MockTerminal {
		#id = `term-${++createdSeq}`;
		options: Record<string, unknown> = {};
		buffer = { active: { length: 0, getLine: () => null } };
		loadAddon() {}
		open() {}
		focus() {
			termFocusCalls.set(this.#id, (termFocusCalls.get(this.#id) ?? 0) + 1);
		}
		write(data: string) {
			const list = termWrites.get(this.#id) ?? [];
			list.push(data);
			termWrites.set(this.#id, list);
		}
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

const termInfo = (terminalId: string): RpcTerminalInfo => ({
	terminalId,
	kind: "shell",
	title: "zsh",
	cwd: "/work",
	cols: 80,
	rows: 24,
	running: true,
});

afterEach(() => {
	forgetTabTerminals("tab-a");
	forgetTabTerminals("tab-b");
	useTabsStore.getState().reset();
	termFocusCalls.clear();
	termWrites.clear();
	createdSeq = 0;
});

describe("terminals store & TerminalPanel regressions", () => {
	it("skips adoptTerminal in syncTerminals while a view is still being created in creatingViews", async () => {
		const snapshotCalls: string[] = [];
		const commandForTab = vi.fn(async (_tabId: string, cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "terminal_list") {
				return { type: "response", command: "terminal_list", success: true, data: { terminals: [termInfo("t1")] } };
			}
			if (cmd.type === "terminal_snapshot") {
				snapshotCalls.push(cmd.terminalId);
				return { type: "response", command: "terminal_snapshot", success: true, data: { data: "boot", seq: 1 } };
			}
			return { type: "response", command: cmd.type, success: true };
		});
		Object.assign(window, { omp: { rpc: { commandForTab } } });

		// Fire terminal_opened + output while xterm module is still resolving, and run syncTerminals concurrently.
		handleTerminalFrame("tab-a", { type: "terminal_opened", terminal: termInfo("t1") });
		handleTerminalFrame("tab-a", { type: "terminal_output", terminalId: "t1", data: "hello", seq: 5 });
		await syncTerminals("tab-a");
		await vi.waitFor(() => expect(terminalView("tab-a", "t1")).toBeDefined());

		expect(snapshotCalls).toEqual([]);
		const writes = [...termWrites.values()].flat();
		expect(writes).toEqual(["hello"]);
	});

	it("does not tear down or steal focus in the active TerminalPanel when another tab opens a terminal", async () => {
		const commandForTab = vi.fn(async (tabId: string, cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "terminal_list") {
				const list = tabId === "tab-a" ? [termInfo("ta-1")] : [termInfo("tb-1")];
				return { type: "response", command: "terminal_list", success: true, data: { terminals: list } };
			}
			if (cmd.type === "terminal_snapshot") {
				return { type: "response", command: "terminal_snapshot", success: true, data: { data: "", seq: 0 } };
			}
			return { type: "response", command: cmd.type, success: true };
		});
		Object.assign(window, { omp: { rpc: { commandForTab } } });

		useTabsStore.setState({
			activeTabId: "tab-a",
			tabs: [
				{ id: "tab-a", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "tab-b", cwd: "/b", status: "ready", kind: "agent", unreadDone: false },
			],
		});
		handleTerminalFrame("tab-a", { type: "terminal_opened", terminal: termInfo("ta-1") });
		await vi.waitFor(() => expect(terminalView("tab-a", "ta-1")).toBeDefined());

		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as unknown as Element);
		try {
			await act(async () => {
				root.render(createElement(I18nProvider, null, createElement(TerminalPanel)));
			});
			const focusBefore = [...termFocusCalls.values()].reduce((a, b) => a + b, 0);
			expect(focusBefore).toBe(1);

			// Opening a terminal in background tab-b bumps viewVersion, but must NOT refocus tab-a's terminal.
			await act(async () => {
				handleTerminalFrame("tab-b", { type: "terminal_opened", terminal: termInfo("tb-1") });
				await vi.waitFor(() => expect(terminalView("tab-b", "tb-1")).toBeDefined());
			});
			expect(useTerminalsStore.getState().viewVersion).toBeGreaterThanOrEqual(2);
			const focusAfter = [...termFocusCalls.values()].reduce((a, b) => a + b, 0);
			expect(focusAfter).toBe(focusBefore);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});
