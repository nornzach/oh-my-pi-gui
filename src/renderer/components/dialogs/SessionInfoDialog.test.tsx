import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ContextCategoryBreakdown, RpcCommand, RpcResponse, SessionStats } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";
import { SessionInfoDialog } from "./SessionInfoDialog";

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
let getSessionStats: Mock<() => Promise<RpcResponse>>;
let setSamplingOverride: Mock<(param: string, value: number | null) => Promise<RpcResponse>>;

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

const STATS: SessionStats = {
	sessionId: "sess-1",
	totalMessages: 4,
	userMessages: 2,
	assistantMessages: 2,
	toolCalls: 1,
	toolResults: 1,
	tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 150 },
	cost: 0.01,
	premiumRequests: 0,
};

beforeEach(() => {
	getSessionStats = vi.fn(async () => ({
		type: "response",
		command: "get_session_stats",
		success: true,
		data: STATS,
	}));
	setSamplingOverride = vi.fn(async () => ({
		type: "response",
		command: "set_sampling_override",
		success: true,
		data: { temperature: 0.7, overrides: { temperature: 0.7 } },
	}));
	(window as unknown as { omp: unknown }).omp = {
		rpc: {
			getSessionStats,
			getSessionOAuthAccounts: vi.fn(async () => ({
				type: "response",
				command: "get_session_oauth_accounts",
				success: true,
				data: null,
			})),
			getState: vi.fn(async () => ({ type: "response", command: "get_state", success: true, data: {} })),
			getSettings: vi.fn(async () => ({
				type: "response",
				command: "get_settings",
				success: true,
				data: { values: {} },
			})),
			setSamplingOverride,
		},
	};
	useSessionStore.setState({ status: "ready", sessionId: "sess-1", sampling: null });
	useUiStore.setState({ sessionInfoOpen: true });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ sessionInfoOpen: false });
	useSessionStore.getState().reset();
});

async function mountDialog(): Promise<void> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<SessionInfoDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

describe("SessionInfoDialog", () => {
	it("ignores IME Enter on sampling input and disables sibling Apply buttons while an override is in flight", async () => {
		const deferred = Promise.withResolvers<RpcResponse>();
		setSamplingOverride.mockReturnValueOnce(deferred.promise);
		await mountDialog();

		const tempInput = document.body.querySelector('input[aria-label="temperature"]');
		await act(async () => reactProps(tempInput).onChange?.({ target: { value: "0.7" } }));
		await act(async () =>
			reactProps(tempInput).onKeyDown?.({ key: "Enter", isComposing: true, preventDefault: () => {} }),
		);
		expect(setSamplingOverride).not.toHaveBeenCalled();

		const applyButtons = [...document.body.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Apply");
		expect(applyButtons).toHaveLength(3);
		await act(async () => reactProps(applyButtons[0] ?? null).onClick?.());
		expect(setSamplingOverride).toHaveBeenCalledWith("temperature", 0.7);
		// Sibling Apply buttons must also be disabled while temperature is saving.
		expect(applyButtons[1]?.disabled).toBe(true);
		expect(applyButtons[2]?.disabled).toBe(true);

		await act(async () => {
			deferred.resolve({
				type: "response",
				command: "set_sampling_override",
				success: true,
				data: { temperature: 0.7, overrides: { temperature: 0.7 } },
			});
			await Promise.resolve();
		});
		await flush();
		expect(applyButtons[1]?.disabled).toBe(false);
	});

	it("clears loading when sidecar disconnects before reload resolves", async () => {
		const pending = Promise.withResolvers<RpcResponse>();
		getSessionStats.mockReturnValueOnce(pending.promise);
		await mountDialog();
		await act(async () => useSessionStore.setState({ status: "exited" }));
		await flush();
		expect(document.body.textContent ?? "").toContain("Agent not connected");
	});

	it("renders 10-category context breakdown and compaction boundaries when get_context_breakdown succeeds", async () => {
		const richBreakdown: ContextCategoryBreakdown = {
			contextWindow: 200_000,
			usedTokens: 60_000,
			autoCompactBufferTokens: 30_000,
			freeTokens: 110_000,
			categories: [
				{ id: "system-prompt", label: "System Prompt", tokens: 4_000 },
				{ id: "instruction-files", label: "Instruction Files", tokens: 0 },
				{ id: "skills", label: "Skills", tokens: 0 },
				{ id: "built-in-tools", label: "Built-in Tools", tokens: 8_000 },
				{ id: "custom-tools", label: "Custom Tools", tokens: 0 },
				{ id: "user-messages", label: "User / Developer Messages", tokens: 12_000 },
				{ id: "assistant-messages", label: "Assistant Messages", tokens: 16_000 },
				{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 6_000 },
				{ id: "tool-calls", label: "Tool Calls", tokens: 4_000 },
				{ id: "tool-output", label: "Tool Output", tokens: 10_000 },
			],
		};
		getSessionStats.mockResolvedValueOnce({
			type: "response",
			command: "get_session_stats",
			success: true,
			data: {
				...STATS,
				contextUsage: { tokens: 60_000, contextWindow: 200_000, percent: 30 },
			},
		});
		const rpcMock = (window as unknown as { omp: { rpc: Record<string, unknown> } }).omp.rpc;
		rpcMock.command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_context_breakdown") {
				return { type: "response", command: "get_context_breakdown", success: true, data: richBreakdown };
			}
			return { type: "response", command: cmd.type, success: true, data: {} };
		});
		useSessionStore.setState({
			compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
		});

		await mountDialog();

		const text = document.body.textContent ?? "";
		expect(text).toContain("60.0k / 200.0k");
		expect(text).toContain("Built-in tools");
		expect(text).toContain("Tool output");
		expect(text).not.toContain("Custom tools");
		expect(text).toContain("Auto-compact buffer");
		expect(document.body.querySelector('[data-boundary="threshold"]')?.getAttribute("title")).toBe(
			"Auto-compact at 85%",
		);
		expect(document.body.querySelector('[data-boundary="speculation"]')?.getAttribute("title")).toBe(
			"Pre-summary at 75%",
		);
	});
});
