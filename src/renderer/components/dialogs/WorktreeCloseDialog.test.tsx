import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcCommand, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { WorktreeCloseDialog } from "./WorktreeCloseDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
(HTMLElement.prototype as { focus?: () => void }).focus = () => {};

let container: HTMLElement;
let root: Root;
let commandForTab: Mock<(tabId: string, cmd: RpcCommand, timeoutMs?: number) => Promise<RpcResponse>>;

function reactProps(el: Element | null): Record<string, ((event?: object) => unknown) | undefined> {
	const rec = el as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
	return (key ? rec[key] : {}) as Record<string, ((event?: object) => unknown) | undefined>;
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

beforeEach(() => {
	commandForTab = vi.fn(async (_tabId: string, cmd: RpcCommand) => {
		if (cmd.type === "get_git_status") {
			return {
				type: "response",
				command: cmd.type,
				success: true,
				data: { staged: 0, unstaged: 0, untracked: 0 },
			};
		}
		return { type: "response", command: cmd.type, success: true, data: {} };
	});
	(window as unknown as { omp: unknown }).omp = {
		rpc: { commandForTab },
	};
	useTabsStore.setState({
		tabs: [
			{
				id: "t-wt",
				kind: "agent",
				cwd: "/wt/feat-a",
				status: "ready",
				unreadDone: false,
				worktree: { name: "feat-a", branch: "omp/gui/feat-a", baseCwd: "/work/repo" },
			},
			{ id: "t-main", kind: "agent", cwd: "/work/repo", status: "ready", unreadDone: false },
		],
		activeTabId: "t-wt",
		bundles: new Map(),
	});
	useUiStore.setState({ worktreeClosePrompt: { tabId: "t-wt" } });
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ worktreeClosePrompt: null });
	useTabsStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("WorktreeCloseDialog", () => {
	it("guards double-click on Delete and auto-clears dangling prompt if the worktree tab disappears", async () => {
		const deferredRemove = Promise.withResolvers<RpcResponse>();
		commandForTab.mockImplementation(async (_tabId, cmd) => {
			if (cmd.type === "get_git_status") {
				return {
					type: "response",
					command: cmd.type,
					success: true,
					data: { staged: 0, unstaged: 0, untracked: 0 },
				};
			}
			return deferredRemove.promise;
		});
		const closeTab = vi.spyOn(useTabsStore.getState(), "closeTab").mockResolvedValue(undefined);
		await act(async () => {
			root.render(
				<I18nProvider>
					<WorktreeCloseDialog />
				</I18nProvider>,
			);
		});
		await flush();

		const deleteBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Delete"));
		await act(async () => {
			reactProps(deleteBtn ?? null).onClick?.();
			reactProps(deleteBtn ?? null).onClick?.();
		});
		const removeCalls = commandForTab.mock.calls.filter(([, c]) => c.type === "worktree_remove");
		expect(removeCalls).toHaveLength(1);
		// Uses single-source timeoutForCommand (180s) instead of a hardcoded 60s override.
		expect(removeCalls[0]?.[2]).toBeUndefined();

		await act(async () => {
			deferredRemove.resolve({ type: "response", command: "worktree_remove", success: true, data: {} });
			await Promise.resolve();
		});
		await flush();
		expect(closeTab).toHaveBeenCalledWith("t-wt");
		expect(useUiStore.getState().worktreeClosePrompt).toBeNull();

		// Dangling prompt for a tab that no longer exists must auto-close cleanly.
		await act(async () => useUiStore.setState({ worktreeClosePrompt: { tabId: "t-gone" } }));
		await flush();
		expect(useUiStore.getState().worktreeClosePrompt).toBeNull();
	});
});
