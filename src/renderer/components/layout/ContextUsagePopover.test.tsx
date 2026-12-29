import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type {
	ContextCategoryBreakdown,
	RpcCommand,
	RpcContextReportResult,
	RpcResponse,
} from "../../../shared/rpc-types";
import { OVERLAY_EXIT_MS } from "../../hooks/use-overlay-presence";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";

const tenCategoryBreakdown: ContextCategoryBreakdown = {
	contextWindow: 1_000_000,
	usedTokens: 161_900,
	autoCompactBufferTokens: 150_000,
	freeTokens: 688_100,
	thresholdTokens: 850_000,
	categories: [
		{ id: "system-prompt", label: "System Prompt", tokens: 1_000 },
		{ id: "instruction-files", label: "Instruction Files", tokens: 200 },
		{ id: "skills", label: "Skills", tokens: 300 },
		{ id: "built-in-tools", label: "Built-in Tools", tokens: 6_400 },
		{ id: "custom-tools", label: "Custom Tools", tokens: 0 },
		{ id: "user-messages", label: "User / Developer Messages", tokens: 40_000 },
		{ id: "assistant-messages", label: "Assistant Messages", tokens: 50_000 },
		{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 14_000 },
		{ id: "tool-calls", label: "Tool Calls", tokens: 20_000 },
		{ id: "tool-output", label: "Tool Output", tokens: 30_000 },
	],
};

const reportWithoutWindow: RpcContextReportResult = {
	contextWindow: 0,
	model: "mimo-v2.6-pro",
	breakdown: {
		anchored: false,
		contextWindow: 0,
		usedTokens: 16_000,
		systemPromptTokens: 1_000,
		systemContextTokens: 200,
		systemToolsTokens: 6_400,
		skillsTokens: 300,
		messagesTokens: 8_100,
	},
};

const { document, window, Event, HTMLElement, Element, Node, PointerEvent } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	PointerEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const report: RpcContextReportResult = {
	contextWindow: 1_000_000,
	model: "test-model",
	breakdown: {
		anchored: true,
		contextWindow: 1_000_000,
		usedTokens: 161_900,
		systemPromptTokens: 1_000,
		systemContextTokens: 200,
		systemToolsTokens: 6_400,
		skillsTokens: 300,
		messagesTokens: 154_000,
	},
};

const getContextReport: Mock<() => Promise<RpcResponse>> = vi.fn(async () => ({
	type: "response",
	command: "get_context_report",
	success: true,
	data: report,
}));
(window as unknown as { omp: { rpc: { getContextReport: typeof getContextReport } } }).omp = {
	rpc: { getContextReport },
};

const { createRoot } = await import("react-dom/client");
const { ContextUsagePopover } = await import("./ContextUsagePopover");

let container: HTMLElement;
let root: Root;

async function mount(autoCompactAt: number | null = null): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ContextUsagePopover autoCompactAt={autoCompactAt} />
			</I18nProvider>,
		);
	});
}

/** Past the exit-animation hold, when a closed overlay is finally unmounted. */
async function settleExit(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, OVERLAY_EXIT_MS + 20));
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	getContextReport.mockReset();
	useSessionStore.getState().reset();
	useUiStore.getState().closeSessionOverlays();
});

describe("ContextUsagePopover", () => {
	it("keeps the measured reading visible when Core has no capacity for the model", async () => {
		// A host whose model list omits window metadata leaves Core with a locally
		// measured token count and no denominator. Collapsing the control to a bare
		// em dash hides the one number that is known and reads as a broken feature.
		getContextReport.mockResolvedValueOnce({
			type: "response",
			command: "get_context_report",
			success: true,
			data: reportWithoutWindow,
		} satisfies RpcResponse);
		useSessionStore.setState({
			contextUsage: { contextWindow: 0, percent: 0, tokens: 16_000 },
			sessionId: "unknown-window",
			status: "ready",
		});
		await mount();

		const trigger = container.querySelector("button") as unknown as HTMLButtonElement;
		expect(trigger.textContent).toBe("16.0k");
		expect(trigger.getAttribute("aria-label")).toBe("Context window unknown");
		expect(container.textContent).not.toContain("0%");

		await act(async () => trigger.click());
		expect(getContextReport).toHaveBeenCalledTimes(1);
		const dialog = document.querySelector("#omp-context-usage-popover");
		expect(dialog?.textContent).toContain("Context window");
		expect(dialog?.textContent).toContain("Messages~8.1k");
		// Shares of a window that does not exist would be invented numbers.
		expect(dialog?.textContent).not.toContain("%");
		// A bar filled with the used tokens alone reads as "full", so the
		// capacity-relative gauge is withheld rather than repurposed.
		expect(dialog?.querySelector('[role="progressbar"], [role="img"]')).toBeNull();
		expect(dialog?.textContent).toContain("Context window unknown");
	});

	it("keeps context usage to one control and fills the window with categories, buffer and free space", async () => {
		useSessionStore.setState({
			contextUsage: { contextWindow: 1_000_000, percent: 16.19, tokens: 161_900 },
			sessionId: "session-1",
			status: "ready",
		});
		await mount(850_000);

		const trigger = container.querySelector("button") as unknown as HTMLButtonElement;
		expect(trigger.getAttribute("aria-label")).toBe("Show context usage, 16% used");
		// The trigger is a compact ring with the share used; the popover carries the figures.
		expect(trigger.textContent).toBe("16% of 1.0M");
		expect(document.querySelector("#omp-context-usage-popover")).toBeNull();

		await act(async () => trigger.click());
		expect(getContextReport).toHaveBeenCalledTimes(1);
		// A pinned popover must not pose as a modal: App.tsx suppresses every
		// non-overlay-safe chord (⌘N, ⌘W, ⇧Tab) while [role=dialog] is in the tree.
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		const dialog = document.querySelector("#omp-context-usage-popover");
		expect(dialog?.textContent).toContain("Context used 16%");
		expect(dialog?.textContent).toContain("~161.9k / 1.0M");
		const rows = [...(dialog?.querySelectorAll("li") ?? [])].map(row => row.textContent);
		// Each native category on its own row, then the stretch past the strategy
		// bar's threshold and what is left: the shares add up to the whole window.
		expect(rows).toEqual([
			"Messages~154.0k15.4%",
			"Tool schemas~6.4k0.6%",
			"System prompt~1.0k0.1%",
			"System context~200<0.1%",
			"Skills~300<0.1%",
			"Auto-compact buffer~150.0k15.0%",
			"Free space~688.1k68.8%",
		]);
		expect(dialog?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuetext")).toBe(
			"161.9k Context used, 838.1k Context remaining",
		);
	});

	it("renders nothing until the session reports context usage", async () => {
		await mount();
		expect(container.childElementCount).toBe(0);
		expect(getContextReport).not.toHaveBeenCalled();
	});

	it("reveals the same breakdown on hover without pinning a modal", async () => {
		useSessionStore.setState({
			contextUsage: { contextWindow: 100_000, percent: 10, tokens: 10_000 },
			sessionId: "session-hover",
			status: "ready",
		});
		await mount();

		await act(async () => {
			container.querySelector("button")?.dispatchEvent(new Event("mouseover", { bubbles: true }));
		});
		expect(document.querySelector("#omp-context-usage-popover")).not.toBeNull();
		expect(getContextReport).toHaveBeenCalledTimes(1);
	});

	it("closes a pinned popover from its trigger, Escape, and an outside pointer", async () => {
		useSessionStore.setState({
			contextUsage: { contextWindow: 1_000_000, percent: 16.19, tokens: 161_900 },
			sessionId: "session-close",
			status: "ready",
		});
		await mount();
		const trigger = container.querySelector("button") as unknown as HTMLButtonElement;

		await act(async () => trigger.click());
		expect(document.querySelector("#omp-context-usage-popover")).not.toBeNull();
		await act(async () => trigger.click());
		// The exit animation holds the element mounted for one more phase, so
		// "closed" is the honest assertion here: released ARIA state, the popover
		// hidden from assistive tech, and no unmount until the animation ends.
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector("#omp-context-usage-popover")?.getAttribute("aria-hidden")).toBe("true");
		await settleExit();
		expect(document.querySelector("#omp-context-usage-popover")).toBeNull();

		await act(async () => trigger.click());
		const escapeEvent = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(escapeEvent, "key", { value: "Escape" });
		await act(async () => document.dispatchEvent(escapeEvent));
		expect(document.querySelector("#omp-context-usage-popover")?.getAttribute("aria-hidden")).toBe("true");
		await settleExit();
		expect(document.querySelector("#omp-context-usage-popover")).toBeNull();
		// App.tsx aborts the active turn on an unclaimed Escape, so the popover has
		// to claim the keypress it consumed.
		expect(escapeEvent.defaultPrevented).toBe(true);

		await act(async () => trigger.click());
		await act(async () => document.dispatchEvent(new Event("pointerdown", { bubbles: true })));
		expect(document.querySelector("#omp-context-usage-popover")?.getAttribute("aria-hidden")).toBe("true");
		await settleExit();
		expect(document.querySelector("#omp-context-usage-popover")).toBeNull();
	});

	it("keeps the current total visible when the detailed report is unavailable", async () => {
		getContextReport.mockRejectedValueOnce(new Error("sidecar unavailable"));
		useSessionStore.setState({
			contextUsage: { contextWindow: 272_000, percent: 64, tokens: 173_700 },
			sessionId: "session-fallback",
			status: "ready",
		});
		await mount();

		await act(async () => (container.querySelector("button") as unknown as HTMLButtonElement).click());
		const dialog = document.querySelector("#omp-context-usage-popover");
		expect(dialog?.textContent).toContain("Context used 64%");
		expect(dialog?.textContent).toContain("~173.7k / 272.0k");
		expect(dialog?.textContent).toContain("The detailed breakdown is temporarily unavailable.");
	});

	it("opens the full context report from the compact usage popover", async () => {
		useSessionStore.setState({
			contextUsage: { contextWindow: 1_000_000, percent: 16.19, tokens: 161_900 },
			sessionId: "session-report-link",
			status: "ready",
		});
		await mount();
		await act(async () => {
			(container.querySelector("button") as unknown as HTMLButtonElement).click();
			await Promise.resolve();
		});

		const reportButton = Array.from(document.querySelectorAll("button")).find(button =>
			button.textContent?.includes("Open full context report"),
		);
		expect(reportButton).toBeDefined();
		await act(async () => reportButton?.click());
		expect(useUiStore.getState().contextReportOpen).toBe(true);
	});

	it("renders the 10-category breakdown omitting zero-token categories and shows compaction/speculation markers", async () => {
		const rpcMock = (window as unknown as { omp: { rpc: Record<string, unknown> } }).omp.rpc;
		const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_context_breakdown") {
				return {
					type: "response",
					command: "get_context_breakdown",
					success: true,
					data: tenCategoryBreakdown,
				};
			}
			return { type: "response", command: "get_context_report", success: true, data: report };
		});
		rpcMock.command = command;
		try {
			useSessionStore.setState({
				contextUsage: { contextWindow: 1_000_000, percent: 16.19, tokens: 161_900 },
				compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
				sessionId: "session-rich",
				status: "ready",
			});
			await mount(850_000);

			await act(async () => (container.querySelector("button") as unknown as HTMLButtonElement).click());
			const dialog = document.querySelector("#omp-context-usage-popover");
			const rows = [...(dialog?.querySelectorAll("li") ?? [])].map(row => row.textContent);
			// Zero-token "Custom tools" is omitted in the compact popover; buffer & free space trail.
			expect(rows).toEqual([
				"System prompt~1.0k0.1%",
				"Instruction files~200<0.1%",
				"Skills~300<0.1%",
				"Built-in tools~6.4k0.6%",
				"User messages~40.0k4.0%",
				"Assistant messages~50.0k5.0%",
				"Assistant thinking~14.0k1.4%",
				"Tool calls~20.0k2.0%",
				"Tool output~30.0k3.0%",
				"Auto-compact buffer~150.0k15.0%",
				"Free space~688.1k68.8%",
			]);
			expect(dialog?.querySelector('[data-boundary="threshold"]')?.getAttribute("title")).toBe(
				"Auto-compact at 85%",
			);
			expect(dialog?.querySelector('[data-boundary="speculation"]')?.getAttribute("title")).toBe(
				"Pre-summary at 75%",
			);
			expect(dialog?.textContent).toContain("Auto-compact at 85%");
			expect(dialog?.textContent).toContain("Pre-summary at 75%");
		} finally {
			delete rpcMock.command;
		}
	});

	it("hides compaction tick markers cleanly when compactionBoundaries is null and falls back on get_context_breakdown error", async () => {
		const rpcMock = (window as unknown as { omp: { rpc: Record<string, unknown> } }).omp.rpc;
		rpcMock.command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_context_breakdown") {
				return {
					type: "response",
					command: "get_context_breakdown",
					success: false,
					error: "Unknown command: get_context_breakdown",
				};
			}
			return { type: "response", command: "get_context_report", success: true, data: report };
		});
		try {
			useSessionStore.setState({
				contextUsage: { contextWindow: 1_000_000, percent: 16.19, tokens: 161_900 },
				compactionBoundaries: null,
				sessionId: "session-old-sidecar",
				status: "ready",
			});
			await mount(null);

			await act(async () => (container.querySelector("button") as unknown as HTMLButtonElement).click());
			const dialog = document.querySelector("#omp-context-usage-popover");
			expect(dialog?.querySelector('[data-boundary="threshold"]')).toBeNull();
			expect(dialog?.querySelector('[data-boundary="speculation"]')).toBeNull();
			expect(dialog?.textContent).not.toContain("Auto-compact at");
			expect(dialog?.textContent).toContain("Messages~154.0k15.4%");
		} finally {
			delete rpcMock.command;
		}
	});
});
