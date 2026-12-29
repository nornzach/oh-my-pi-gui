/**
 * Context report dialog contract: the breakdown Core computes locally must stay
 * readable even when the host publishes no context window for the model.
 * Same linkedom harness as the other dialog tests (no jsdom in this repo).
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ContextCategoryBreakdown,
	RpcCommand,
	RpcContextReportResult,
	RpcResponse,
} from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { SessionRuntimeProvider } from "../../stores/session-runtime-context";
import { useUiStore } from "../../stores/ui";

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

const breakdown = {
	anchored: false,
	contextWindow: 0,
	messagesTokens: 8_100,
	skillsTokens: 300,
	systemContextTokens: 200,
	systemPromptTokens: 1_000,
	systemToolsTokens: 6_400,
	usedTokens: 16_000,
};

const getContextReport = vi.fn<() => Promise<RpcResponse>>();
(window as unknown as { omp: { rpc: { getContextReport: typeof getContextReport } } }).omp = {
	rpc: { getContextReport },
};

const { createRoot } = await import("react-dom/client");
const { ContextReportDialog } = await import("./ContextReportDialog");

let container: InstanceType<typeof HTMLElement>;
let root: Root;

async function mount(): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root.render(
			<I18nProvider>
				<ContextReportDialog />
			</I18nProvider>,
		);
	});
}

async function openWith(data: RpcContextReportResult): Promise<void> {
	getContextReport.mockResolvedValue({ command: "get_context_report", data, success: true, type: "response" });
	useUiStore.getState().openContextReport();
	await mount();
	await act(async () => {
		await Promise.resolve();
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	getContextReport.mockReset();
	useSessionStore.getState().reset();
	useUiStore.getState().closeContextReport();
});

describe("ContextReportDialog", () => {
	it("lists the measured categories when Core has no window for the model", async () => {
		await openWith({ breakdown, contextWindow: 0, model: "mimo-v2.6-pro" });
		const text = document.body.textContent ?? "";
		// The old empty state claimed no model was selected; the session has one.
		expect(text).not.toContain("no model is selected");
		expect(text).toContain("Messages");
		expect(text).toContain("16.0k tokens used");
		// Shares of a window that does not exist would be invented numbers.
		expect(text).not.toContain("%");
		expect(text).not.toContain("Free");
	});

	it("sizes categories against the window when Core knows it", async () => {
		await openWith({
			breakdown: { ...breakdown, contextWindow: 32_000 },
			contextWindow: 32_000,
			model: "known-model",
		});
		const text = document.body.textContent ?? "";
		expect(text).toContain("16.0k / 32.0k tokens (50% used)");
		expect(text).toContain("Free");
	});

	it("clears a prior tab error when switching to a tab whose report succeeds", async () => {
		const failingCmd = vi.fn(async () => ({
			command: "get_context_report",
			error: "tab A offline",
			success: false as const,
			type: "response" as const,
		}));
		const okCmd = vi.fn(async () => ({
			command: "get_context_report",
			data: { breakdown: { ...breakdown, contextWindow: 32_000 }, contextWindow: 32_000, model: "tab-b-model" },
			success: true as const,
			type: "response" as const,
		}));
		useUiStore.getState().openContextReport();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={{ tabId: "ctx-tab-a", command: failingCmd, stores: new Map() }}>
						<ContextReportDialog />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		await act(async () => {
			await Promise.resolve();
		});
		expect(document.body.textContent ?? "").toContain("tab A offline");

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={{ tabId: "ctx-tab-b", command: okCmd, stores: new Map() }}>
						<ContextReportDialog />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		await act(async () => {
			await Promise.resolve();
		});
		expect(document.body.textContent ?? "").not.toContain("tab A offline");
		expect(document.body.textContent ?? "").toContain("tab-b-model");
	});

	it("renders all 10 categories with buffer, free space, and compaction boundaries from get_context_breakdown", async () => {
		const richBreakdown: ContextCategoryBreakdown = {
			contextWindow: 100_000,
			usedTokens: 45_000,
			autoCompactBufferTokens: 15_000,
			freeTokens: 40_000,
			thresholdTokens: 85_000,
			categories: [
				{ id: "system-prompt", label: "System Prompt", tokens: 3_000 },
				{ id: "instruction-files", label: "Instruction Files", tokens: 1_000 },
				{ id: "skills", label: "Skills", tokens: 0 },
				{ id: "built-in-tools", label: "Built-in Tools", tokens: 6_000 },
				{ id: "custom-tools", label: "Custom Tools", tokens: 2_000 },
				{ id: "user-messages", label: "User / Developer Messages", tokens: 8_000 },
				{ id: "assistant-messages", label: "Assistant Messages", tokens: 10_000 },
				{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 5_000 },
				{ id: "tool-calls", label: "Tool Calls", tokens: 4_000 },
				{ id: "tool-output", label: "Tool Output", tokens: 6_000 },
			],
		};
		const cmd = vi.fn(async (rpcCmd: RpcCommand): Promise<RpcResponse> => {
			if (rpcCmd.type === "get_context_breakdown") {
				return { type: "response", command: "get_context_breakdown", success: true, data: richBreakdown };
			}
			return {
				type: "response",
				command: "get_context_report",
				success: true,
				data: {
					breakdown: { ...breakdown, contextWindow: 100_000, usedTokens: 45_000 },
					contextWindow: 100_000,
					model: "claude-opus-4-6",
				},
			};
		});
		useSessionStore.setState({
			compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
		});
		useUiStore.getState().openContextReport();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={{ tabId: "ctx-tab-rich", command: cmd, stores: new Map() }}>
						<ContextReportDialog />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		await act(async () => {
			await Promise.resolve();
		});

		const text = document.body.textContent ?? "";
		expect(text).toContain("claude-opus-4-6");
		expect(text).toContain("45.0k / 100.0k tokens (45% used)");
		expect(text).toContain("Built-in tools");
		expect(text).toContain("Custom tools");
		expect(text).toContain("Assistant thinking");
		expect(text).toContain("Tool output");
		// Full report retains zero-token categories (Skills) alongside buffer & free space.
		expect(text).toContain("Skills");
		expect(text).toContain("Auto-compact buffer");
		expect(text).toContain("Free space");
		expect(document.body.querySelector('[data-boundary="threshold"]')?.getAttribute("title")).toBe(
			"Auto-compact at 85%",
		);
		expect(document.body.querySelector('[data-boundary="speculation"]')?.getAttribute("title")).toBe(
			"Pre-summary at 75%",
		);
	});
});
