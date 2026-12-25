/**
 * QueuePanel explicit reorder buttons (a11y counterpart of the drag handle):
 * ▲/▼ on a row calls queue_move with the adjacent target index; the buttons
 * are disabled at the lane edges (first ▲, last ▼) so the clamp UX is local,
 * and the store applies the reorder optimistically.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcQueuedMessage } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useQueueStore } from "../../stores/queue";
import { useSessionStore } from "../../stores/session";
import { QueuePanel } from "./QueuePanel";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

interface TestElement {
	textContent: string | null;
	disabled?: boolean;
	value?: string;
	remove(): void;
	dispatchEvent(event: object): boolean;
}

const ok = (data?: unknown) => ({ type: "response" as const, command: "x", success: true as const, data });

let container: TestElement;
let root: Root;
let getQueue: Mock;
let queueMove: Mock;
let queueEdit: Mock;
let queueRemove: Mock;
let queueClear: Mock;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function click(element: TestElement): Promise<void> {
	const event = new Event("click", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "eventPhase", { value: 0, writable: true, configurable: true });
	await act(async () => {
		element.dispatchEvent(event);
	});
	await flush();
}

function buttonsByLabel(label: string): TestElement[] {
	return Array.from(document.querySelectorAll(`button[aria-label="${label}"]`)) as unknown as TestElement[];
}

function queued(id: string, text: string, editable = true): RpcQueuedMessage {
	return { id, text, editable, timestamp: 1 };
}

async function mount(steering: RpcQueuedMessage[]): Promise<void> {
	getQueue = vi.fn(async () => ok({ steering, followUp: [] }));
	queueMove = vi.fn(async () => ok({ lane: "steering", index: 0 }));
	queueEdit = vi.fn(async () => ok({ updated: true }));
	queueRemove = vi.fn(async () => ok({ removed: true }));
	queueClear = vi.fn(async () => ok({ removed: 0 }));
	(window as unknown as Record<string, unknown>).omp = {
		rpc: {
			// The mount-time hydrate pull replaces the store, so it must serve
			// the same rows the test seeded.
			getQueue,
			queueEdit,
			queueMove,
			queueRemove,
			queueClear,
		},
	};
	useSessionStore.setState({ status: "ready" });
	useQueueStore.getState().setFromFrame({ steering, followUp: [] });
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<QueuePanel />
			</I18nProvider>,
		);
	});
	await flush();
}

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useQueueStore.getState().setFromFrame({ steering: [], followUp: [] });
	useSessionStore.getState().reset();
	vi.restoreAllMocks();
});

describe("QueuePanel editing", () => {
	it("edits a plain queued message in place", async () => {
		await mount([queued("s1", "before"), queued("s2", "untouched")]);
		await click(buttonsByLabel("Edit")[0]!);
		const editor = document.querySelector('textarea[aria-label="Queued message text"]') as unknown as TestElement;
		editor.value = "after";
		await act(async () => {
			editor.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
		});
		await click(buttonsByLabel("Save")[0]!);

		expect(queueEdit).toHaveBeenCalledWith("s1", "after");
		expect(useQueueStore.getState().steering.map(entry => entry.text)).toEqual(["after", "untouched"]);
	});

	it("rolls back an optimistic edit when the transport rejects", async () => {
		await mount([queued("s1", "before")]);
		queueEdit.mockRejectedValueOnce(new Error("sidecar unavailable"));
		await click(buttonsByLabel("Edit")[0]!);
		const editor = document.querySelector('textarea[aria-label="Queued message text"]') as unknown as TestElement;
		editor.value = "after";
		await act(async () => {
			editor.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
		});
		await click(buttonsByLabel("Save")[0]!);

		expect(useQueueStore.getState().steering.map(entry => entry.text)).toEqual(["before"]);
	});

	it("does not offer text editing for structured queued commands", async () => {
		await mount([queued("s1", "/skill run", false)]);
		expect(buttonsByLabel("Edit")).toHaveLength(0);
	});

	it("keeps the editor open on Cmd/Ctrl+Enter when disconnected or draft is empty", async () => {
		await mount([queued("s1", "before")]);
		await click(buttonsByLabel("Edit")[0]!);
		const editor = document.querySelector('textarea[aria-label="Queued message text"]') as unknown as TestElement;
		editor.value = "edited while offline";
		await act(async () => {
			editor.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
		});
		await act(async () => {
			useSessionStore.setState({ status: "starting" });
		});

		const keyProp = Object.keys(editor).find(k => k.startsWith("__reactProps$"));
		const onKeyDown = keyProp
			? (editor as unknown as Record<string, { onKeyDown?: (e: object) => void }>)[keyProp]?.onKeyDown
			: undefined;
		await act(async () => {
			onKeyDown?.({ key: "Enter", metaKey: true, isComposing: false, preventDefault: vi.fn() });
		});

		expect(queueEdit).not.toHaveBeenCalled();
		expect(document.querySelector('textarea[aria-label="Queued message text"]')).not.toBeNull();
	});

	it("ignores same-tick duplicate Remove and Clear lane clicks", async () => {
		await mount([queued("s1", "one"), queued("s2", "two")]);
		const removeBtn = buttonsByLabel("Remove")[0]!;
		const propKey = Object.keys(removeBtn).find(k => k.startsWith("__reactProps$"));
		const onClick = propKey
			? (removeBtn as unknown as Record<string, { onClick?: () => void }>)[propKey]?.onClick
			: undefined;
		await act(async () => {
			onClick?.();
			onClick?.();
		});
		await flush();
		expect(queueRemove).toHaveBeenCalledTimes(1);
	});
});
describe("QueuePanel move buttons", () => {
	it("▼ on a middle row calls queue_move with the next index and reorders optimistically", async () => {
		await mount([queued("s1", "one"), queued("s2", "two"), queued("s3", "three")]);
		const downButtons = buttonsByLabel("Move down");
		expect(downButtons).toHaveLength(3);

		await click(downButtons[1]!);

		expect(queueMove).toHaveBeenCalledWith("s2", 2);
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s1", "s3", "s2"]);
	});

	it("▲ on a middle row calls queue_move with the previous index", async () => {
		await mount([queued("s1", "one"), queued("s2", "two"), queued("s3", "three")]);

		await click(buttonsByLabel("Move up")[2]!);

		expect(queueMove).toHaveBeenCalledWith("s3", 1);
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s1", "s3", "s2"]);
	});

	it("clamped edges: first ▲ and last ▼ are disabled and never call queue_move", async () => {
		await mount([queued("s1", "one"), queued("s2", "two"), queued("s3", "three")]);
		const upButtons = buttonsByLabel("Move up");
		const downButtons = buttonsByLabel("Move down");

		expect(upButtons[0]!.disabled).toBe(true);
		expect(downButtons[2]!.disabled).toBe(true);
		expect(upButtons[0]!.disabled === true && downButtons[1]!.disabled === false).toBe(true);

		await click(upButtons[0]!);
		await click(downButtons[2]!);

		expect(queueMove).not.toHaveBeenCalled();
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s1", "s2", "s3"]);
	});

	it("unwinds overlapping optimistic moves when transport and refresh reject", async () => {
		await mount([queued("s1", "one"), queued("s2", "two"), queued("s3", "three")]);
		getQueue.mockRejectedValue(new Error("sidecar unavailable"));
		const first = Promise.withResolvers<never>();
		const second = Promise.withResolvers<never>();
		queueMove.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		await click(buttonsByLabel("Move down")[0]!);
		await click(buttonsByLabel("Move down")[1]!);
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s2", "s3", "s1"]);

		await act(async () => {
			first.reject(new Error("sidecar unavailable"));
			await Promise.resolve();
		});
		await flush();
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s2", "s3", "s1"]);

		await act(async () => {
			second.reject(new Error("sidecar unavailable"));
			await Promise.resolve();
		});
		await flush();
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s1", "s2", "s3"]);
	});

	it("⇄ on a steering row moves it to the end of the follow-up lane via queue_move with toLane", async () => {
		await mount([queued("s1", "one"), queued("s2", "two")]);
		// Seed a non-empty target lane after mount's hydrate pull consumed the mock.
		await act(async () => {
			useQueueStore.getState().setFromFrame({
				steering: useQueueStore.getState().steering,
				followUp: [queued("f1", "queued one")],
			});
		});
		await flush();

		const switchButtons = buttonsByLabel("Move to Queued");
		expect(switchButtons).toHaveLength(2);
		await click(switchButtons[0]!);

		expect(queueMove).toHaveBeenCalledWith("s1", Number.MAX_SAFE_INTEGER, "followUp");
		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s2"]);
		expect(useQueueStore.getState().followUp.map(entry => entry.id)).toEqual(["f1", "s1"]);
	});

	it("rolls back an optimistic cross-lane move when the transport rejects", async () => {
		await mount([queued("s1", "one"), queued("s2", "two")]);
		queueMove.mockRejectedValueOnce(new Error("sidecar unavailable"));

		await click(buttonsByLabel("Move to Queued")[0]!);

		expect(useQueueStore.getState().steering.map(entry => entry.id)).toEqual(["s1", "s2"]);
		expect(useQueueStore.getState().followUp).toEqual([]);
	});
});
