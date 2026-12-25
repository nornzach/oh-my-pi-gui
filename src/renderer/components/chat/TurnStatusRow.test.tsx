import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { TurnStatusRow } = await import("./ChatStream");

let container: HTMLElement;
let root: Root;

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<TurnStatusRow />
			</I18nProvider>,
		);
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	delete (window as unknown as { omp?: unknown }).omp;
});

describe("TurnStatusRow", () => {
	it("announces a stable waiting state without repeating the elapsed clock", async () => {
		useSessionStore.setState({ awaitingModelSince: Date.now() - 5_000 });
		await mount();

		const status = container.querySelector('[role="status"]');
		expect(status?.textContent).toBe("Waiting for model response…");
		expect(container.textContent).toMatch(/Waiting for the model\s*\d+s/);
	});

	it("names the advisors a run waits on instead of blaming a slow provider", async () => {
		const startedAt = Date.now() - 95_000;
		useSessionStore.setState({
			advisorWait: { advisors: ["Ada", "Linus", "Grace", "Ken", "Barbara"], startedAt },
			// A liveness probe arms the model wait while the run is parked.
			awaitingModelSince: startedAt,
		});
		await mount();

		expect(container.querySelector('[role="status"]')?.textContent).toBe(
			"Waiting for review by Ada, Linus, Grace +2",
		);
		expect(container.textContent).toContain("95s");
		expect(container.textContent).not.toContain("Waiting for the model");
		expect(container.textContent).not.toContain("times out");
	});

	it("says a review is running when only the unnamed default advisor is on it", async () => {
		useSessionStore.setState({ advisorWait: { advisors: [], startedAt: Date.now() } });
		await mount();

		expect(container.querySelector('[role="status"]')?.textContent).toBe("Waiting for advisor review");
	});

	it("names the automatic compaction method, and reads one it does not know as plain maintenance", async () => {
		useSessionStore.setState({ compactionInfo: { reason: "threshold", action: "smolscan" } });
		await mount();
		expect(container.textContent).toContain("Auto-smolscan…");

		await act(async () => useSessionStore.setState({ compactionInfo: { reason: "threshold", action: "telepathy" } }));
		expect(container.textContent).toContain("Auto context-full maintenance…");
	});

	it("surfaces an error toast instead of leaking unhandled rejection when Stop fails on retry/compaction", async () => {
		const abortCompaction = vi.fn(async () => {
			throw new Error("compaction abort failed");
		});
		(window as unknown as { omp?: unknown }).omp = { rpc: { abortCompaction } };
		useSessionStore.setState({ manualMaintenance: { kind: "compact", startedAt: Date.now() - 1000 } });
		await mount();

		const stopBtn = container.querySelector("button") as HTMLButtonElement | null;
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			stopBtn?.click();
			await Promise.resolve();
		});
		expect(abortCompaction).toHaveBeenCalledTimes(1);
		expect(useToastStore.getState().toasts.some(item => item.message?.includes("compaction abort failed"))).toBe(
			true,
		);
	});
});
