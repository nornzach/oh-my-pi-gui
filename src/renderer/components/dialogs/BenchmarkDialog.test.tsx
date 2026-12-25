import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { IpcBenchmarkRunResult } from "../../../shared/ipc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { BenchmarkDialog } from "./BenchmarkDialog";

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

let container: HTMLElement | null = null;
let root: Root | null = null;
let runBench: Mock<() => Promise<IpcBenchmarkRunResult>>;
let abortBench: Mock<() => Promise<void>>;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(open = true, onClose = vi.fn()): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BenchmarkDialog onClose={onClose} open={open} />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	runBench = vi.fn(async () => ({ success: false, error: "cancelled" }));
	abortBench = vi.fn(async () => {});
	(window as unknown as { omp: unknown }).omp = {
		bench: { run: runBench, abort: abortBench },
		rpc: {
			getAvailableModels: vi.fn(async () => ({
				type: "response",
				command: "x",
				success: true,
				data: { models: [] },
			})),
		},
	};
	useModelStore.setState({
		model: { id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic" } as never,
	});
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useModelStore.setState({ model: null });
});

describe("BenchmarkDialog", () => {
	it("allows removing the last seeded active model chip without immediately re-adding it", async () => {
		await mount(true);
		const removeChip = [...document.querySelectorAll("button")].find(btn =>
			btn.textContent?.includes("anthropic/claude-sonnet"),
		);
		expect(removeChip).toBeDefined();
		await act(async () => {
			removeChip?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		await flush();
		expect(document.body.textContent).not.toContain("anthropic/claude-sonnet");
	});

	it("guards double-click on Cancel while benchmark is running", async () => {
		const pendingRun = Promise.withResolvers<IpcBenchmarkRunResult>();
		const pendingAbort = Promise.withResolvers<void>();
		runBench.mockReturnValueOnce(pendingRun.promise);
		abortBench.mockReturnValueOnce(pendingAbort.promise);

		await mount(true);
		const runBtn = [...document.querySelectorAll("button")].find(btn =>
			btn.textContent?.includes(translate("benchmark.run")),
		);
		expect(runBtn).toBeDefined();
		await act(async () => {
			runBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});

		const cancelBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Cancel");
		expect(cancelBtn).toBeDefined();
		await act(async () => {
			cancelBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			cancelBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(abortBench).toHaveBeenCalledTimes(1);

		await act(async () => {
			pendingAbort.resolve();
			pendingRun.resolve({ success: false, error: "aborted" });
		});
		await flush();
	});
});
