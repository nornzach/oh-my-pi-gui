import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
import * as format from "../../lib/format";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { CopySelectorDialog } from "./CopySelectorDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};
if (typeof proto.scrollIntoView !== "function") proto.scrollIntoView = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;
let getCopyTargets: Mock<() => Promise<RpcResponse>>;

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
				<CopySelectorDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
	useUiStore.setState({ copySelectorOpen: true });
	useToastStore.setState({ toasts: [] });
	getCopyTargets = vi.fn(
		async (): Promise<RpcResponse> => ({
			type: "response",
			command: "get_copy_targets",
			success: true,
			data: {
				targets: [
					{ id: "t1", label: "First", preview: "First preview", content: "first-content" },
					{ id: "t2", label: "Second", preview: "Second preview", content: "second-content" },
				],
			},
		}),
	);
	(window as unknown as { omp: unknown }).omp = { rpc: { getCopyTargets } };
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ copySelectorOpen: false });
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("CopySelectorDialog", () => {
	it("focuses the list instead of the modal close button and cancels the auto-close timer on reopen", async () => {
		const copySpy = vi.spyOn(format, "copyText").mockResolvedValue(true);
		const focused: unknown[] = [];
		vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) {
			focused.push(this);
		});

		await mount();
		const closeBtn = document.querySelector('button[aria-label="Close"]');
		expect(focused.at(-1)).not.toBe(closeBtn);

		const grid = document.querySelector('[data-copy-index="0"]')?.parentElement?.parentElement;
		expect(grid).toBeTruthy();
		await act(async () => reactProps(grid).onKeyDown?.({ key: "ArrowDown", preventDefault: () => {} }));
		await act(async () => reactProps(grid).onKeyDown?.({ key: "Enter", preventDefault: () => {} }));
		await flush();
		expect(copySpy).toHaveBeenCalledWith("second-content");

		// Close and immediately reopen before the 250ms auto-close timer fires:
		// the cancelled old timer must NOT close the newly opened dialog.
		await act(async () => useUiStore.setState({ copySelectorOpen: false }));
		await act(async () => useUiStore.setState({ copySelectorOpen: true }));
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 320);
			await promise;
		});
		expect(useUiStore.getState().copySelectorOpen).toBe(true);
	});
});
