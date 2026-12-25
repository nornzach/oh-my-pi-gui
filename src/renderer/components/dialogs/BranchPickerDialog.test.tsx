import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";
import { BranchPickerDialog } from "./BranchPickerDialog";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};
if (typeof proto.scrollIntoView !== "function") proto.scrollIntoView = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;
let rpc: Record<string, Mock>;

function reactProps(element: unknown): Record<string, ((event: object) => unknown) | undefined> {
	const record = element as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Record<string, ((event: object) => unknown) | undefined>;
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BranchPickerDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready", sessionId: "sess-1" });
	useUiStore.setState({ branchPickerOpen: true });
	rpc = {
		getBranchMessages: vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_branch_messages",
				success: true,
				data: {
					messages: [
						{ entryId: "e1", text: "first prompt" },
						{ entryId: "e2", text: "second prompt" },
					],
				},
			}),
		),
		branch: vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "branch",
				success: true,
				data: { cancelled: true },
			}),
		),
	};
	(window as unknown as { omp: unknown }).omp = {
		rpc,
		checkpoints: { list: vi.fn(async () => []), restore: vi.fn(async () => ({ ok: true })) },
	};
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ branchPickerOpen: false });
	useSessionStore.getState().reset();
});

describe("BranchPickerDialog", () => {
	it("does not stick activeIndex at -1 after pressing ArrowDown on an empty filter", async () => {
		await mount();
		const input = document.querySelector("input") as unknown as HTMLInputElement;
		expect(input).not.toBeNull();

		// Filter to 0 matches, press ArrowDown, then clear filter.
		await act(async () => reactProps(input).onChange?.({ target: { value: "no-such-match" } }));
		await act(async () => reactProps(input).onKeyDown?.({ key: "ArrowDown", preventDefault: () => {} }));
		await act(async () => reactProps(input).onChange?.({ target: { value: "" } }));

		// Pressing Enter must select the first visible (newest) entry rather than filtered[-1].
		await act(async () => reactProps(input).onKeyDown?.({ key: "Enter", preventDefault: () => {} }));
		await flush();
		expect(rpc.branch).toHaveBeenCalledWith("e2");
	});

	it("clears stale entries and checkpoints when reopened while disconnected", async () => {
		const listCheckpoints = vi.fn(async () => [{ id: "cp-1", label: "Before edit", createdAt: Date.now() }]);
		(window as unknown as { omp: { checkpoints: { list: typeof listCheckpoints } } }).omp.checkpoints.list =
			listCheckpoints;

		await mount();
		expect(document.body.textContent).toContain("Before edit");

		await act(async () => {
			useUiStore.setState({ branchPickerOpen: false });
			useSessionStore.setState({ status: "exited" });
		});
		await act(async () => {
			useUiStore.setState({ branchPickerOpen: true });
		});
		await flush();
		expect(document.body.textContent).not.toContain("Before edit");
		expect(document.body.textContent).not.toContain("second prompt");
	});

	it("closes after branching even when hydration updates sessionId mid-select", async () => {
		rpc.branch.mockResolvedValueOnce({
			type: "response",
			command: "branch",
			success: true,
			data: { cancelled: false, text: "draft" },
		});
		rpc.getState = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_state",
				success: true,
				data: { sessionId: "sess-2", todoPhases: [], messageCount: 1, queuedMessageCount: 0 },
			}),
		);
		rpc.getMessages = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_messages",
				success: true,
				data: { messages: [] },
			}),
		);
		rpc.getTranscript = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_transcript",
				success: true,
				data: { messages: [] },
			}),
		);
		rpc.getSubagents = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_subagents",
				success: true,
				data: { subagents: [] },
			}),
		);
		rpc.setSubagentSubscription = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "set_subagent_subscription",
				success: true,
				data: {},
			}),
		);

		await mount();
		const option = [...document.querySelectorAll('[role="option"]')].find(el =>
			el.textContent?.includes("second prompt"),
		);
		expect(option).toBeDefined();
		await act(async () => reactProps(option).onClick?.({}));
		await flush();
		await flush();

		expect(rpc.branch).toHaveBeenCalledWith("e2");
		expect(useSessionStore.getState().sessionId).toBe("sess-2");
		expect(useUiStore.getState().branchPickerOpen).toBe(false);
	});

	it("restores matching checkpoint and closes without deadlocking restoringId when Restore files is checked and sessionId changes", async () => {
		const restore = vi.fn(async () => ({ ok: true }));
		const list = vi.fn(async () => [{ id: "cp-e2", entryId: "e2", label: "Before e2", createdAt: Date.now() }]);
		(window as unknown as { omp: { checkpoints: { list: typeof list; restore: typeof restore } } }).omp.checkpoints =
			{ list, restore };
		rpc.branch.mockResolvedValueOnce({
			type: "response",
			command: "branch",
			success: true,
			data: { cancelled: false, text: "draft" },
		});
		rpc.getState = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_state",
				success: true,
				data: { sessionId: "sess-branched", todoPhases: [], messageCount: 1, queuedMessageCount: 0 },
			}),
		);
		rpc.getMessages = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_messages",
				success: true,
				data: { messages: [] },
			}),
		);
		rpc.getTranscript = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_transcript",
				success: true,
				data: { messages: [] },
			}),
		);
		rpc.getSubagents = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_subagents",
				success: true,
				data: { subagents: [] },
			}),
		);
		rpc.setSubagentSubscription = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "set_subagent_subscription",
				success: true,
				data: {},
			}),
		);

		await mount();
		const restoreCheckbox = document.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
		expect(restoreCheckbox).not.toBeNull();
		await act(async () => reactProps(restoreCheckbox).onChange?.({ target: { checked: true } }));

		const option = [...document.querySelectorAll('[role="option"]')].find(el =>
			el.textContent?.includes("second prompt"),
		);
		expect(option).toBeDefined();
		await act(async () => reactProps(option).onClick?.({}));
		await flush();
		await flush();

		expect(rpc.branch).toHaveBeenCalledWith("e2");
		expect(restore).toHaveBeenCalledWith("sess-1", "cp-e2", undefined);
		expect(useUiStore.getState().branchPickerOpen).toBe(false);

		// Reopening must not carry over any stuck restoring/busy lock.
		await act(async () => useUiStore.setState({ branchPickerOpen: true }));
		await flush();
		const escBtn = document.querySelector('button[aria-label="Close"]') as unknown as HTMLButtonElement | null;
		expect(escBtn?.hasAttribute("disabled")).toBe(false);
		await act(async () => reactProps(escBtn).onClick?.({}));
		expect(useUiStore.getState().branchPickerOpen).toBe(false);
	});
});
