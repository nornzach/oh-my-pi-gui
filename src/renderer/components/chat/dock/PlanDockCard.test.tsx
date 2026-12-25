import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse } from "../../../../shared/rpc-types";
import { I18nProvider } from "../../../lib/i18n";
import { resetTabRoute } from "../../../lib/tab-routing";
import { useSessionStore } from "../../../stores/session";
import { useTabsStore } from "../../../stores/tabs";
import { useToastStore } from "../../../stores/toast";
import { PlanDockCard } from "./PlanDockCard";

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

function reactProps(node: Element | null): Record<string, ((...args: unknown[]) => unknown) | undefined> {
	if (!node) return {};
	const key = Object.keys(node).find(candidate => candidate.startsWith("__reactProps$"));
	return key ? (node as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[key] : {};
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

describe("PlanDockCard error handling and race guards", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	afterEach(async () => {
		if (root) {
			await act(async () => root?.unmount());
			root = null;
		}
		container?.remove();
		container = null;
		useSessionStore.getState().reset();
		useTabsStore.getState().reset();
		useToastStore.setState({ toasts: [] });
		resetTabRoute();
		delete (window as unknown as { omp?: unknown }).omp;
	});

	it("handles rejected RPCs in step feedback, togglePlanMode, and prevents double-approve", async () => {
		const promptDeferred = Promise.withResolvers<RpcResponse>();
		const prompt = vi
			.fn<() => Promise<RpcResponse>>()
			.mockReturnValueOnce(promptDeferred.promise)
			.mockRejectedValueOnce(new Error("transport dropped"));
		const setPlanMode = vi.fn<() => Promise<RpcResponse>>().mockRejectedValueOnce(new Error("plan mode refused"));
		const getPlanMode = vi.fn(async () => ({
			type: "response" as const,
			command: "get_plan_mode",
			success: true as const,
			data: { enabled: true, planFilePath: "/tmp/plan.md" },
		}));
		const readPlan = vi.fn(async () => ({
			ok: true as const,
			path: "/tmp/plan.md",
			content: "# Plan\n1. First step\n2. Second step",
		}));

		(window as unknown as { omp?: unknown }).omp = {
			rpc: { getPlanMode, setPlanMode, prompt, steer: vi.fn() },
			fs: { readPlan },
		};

		useTabsStore.setState({
			tabs: [{ id: "t1", cwd: "/w", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "t1",
			bundles: new Map(),
		});
		useSessionStore.setState({ sessionId: "s1", planModeEnabled: true, isStreaming: false, cwd: "/w" });

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<PlanDockCard />
				</I18nProvider>,
			);
		});
		await flush();

		// Double-clicking Approve in the same tick must send only one prompt.
		const approveBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.includes("Approve"));
		expect(approveBtn).toBeDefined();
		await act(async () => {
			reactProps(approveBtn!).onClick?.();
			reactProps(approveBtn!).onClick?.();
		});
		expect(prompt).toHaveBeenCalledTimes(1);

		await act(async () => {
			promptDeferred.resolve({ type: "response", command: "prompt", success: true, data: {} });
			await Promise.resolve();
		});
		await flush();

		// Switch to Steps tab and open step feedback; rejecting RPC must toast and unlock without resurrecting if cancelled.
		const stepsTab = [...container.querySelectorAll('[role="tab"]')].find(tab => tab.textContent?.includes("Steps"));
		expect(stepsTab).toBeDefined();
		await act(async () => {
			reactProps(stepsTab!).onClick?.();
		});

		const stepBtn = container.querySelector('button[aria-label*="step 1"], button[aria-label*="1"]');
		expect(stepBtn).not.toBeNull();
		await act(async () => {
			reactProps(stepBtn).onClick?.();
		});

		const stepTextArea = container.querySelector("textarea");
		expect(stepTextArea).not.toBeNull();
		await act(async () => {
			reactProps(stepTextArea).onChange?.({ target: { value: "Refine step 1" } });
		});

		const sendStepBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Send");
		expect(sendStepBtn).toBeDefined();
		await act(async () => {
			reactProps(sendStepBtn!).onClick?.();
		});
		await flush();

		expect(useToastStore.getState().toasts.some(item => item.message?.includes("transport dropped"))).toBe(true);
		const sendStepBtnAfter = [...container.querySelectorAll("button")].find(
			btn => btn.textContent?.trim() === "Send",
		) as HTMLButtonElement | undefined;
		expect(sendStepBtnAfter?.disabled).toBe(false);

		// Toggle plan mode RPC rejection must toast and re-enable switch (no unhandled rejection).
		const toggleSwitch = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
		expect(toggleSwitch).not.toBeNull();
		await act(async () => {
			reactProps(toggleSwitch).onClick?.();
		});
		await flush();
		expect(toggleSwitch?.disabled).toBe(false);
		expect(useToastStore.getState().toasts.some(item => item.message?.includes("plan mode refused"))).toBe(true);
	});
});
