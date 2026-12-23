/**
 * Tests for the modes window: closed-state rendering plus the pure
 * status-variant, loop-limit, and loop-event normalization contracts that
 * drive the Vibe/Goal/Loop tabs. (Open-state SSR assertions are not viable:
 * react-dom/server renders createPortal children as empty in this repo's
 * test environment.)
 */

import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent, RpcGoalState, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { normalizeLoopUpdate, parseLoopLimit } from "../../lib/loop-mode";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { goalStatusVariant, LOOP_STATE_VARIANT, ModesPanel } from "./ModesPanel";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useSessionStore.getState().reset();
	useTabsStore.getState().reset();
	vi.restoreAllMocks();
});

describe("ModesPanel closed state", () => {
	it("renders nothing while closed", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<ModesPanel onClose={() => {}} open={false} />
			</I18nProvider>,
		);
		expect(html).toBe("");
	});

	it("accepts an initialTab deep-link while closed", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<ModesPanel initialTab="goal" onClose={() => {}} open={false} />
			</I18nProvider>,
		);
		expect(html).toBe("");
	});
});

describe("goalStatusVariant", () => {
	it("maps known goal statuses to badge variants", () => {
		expect(goalStatusVariant("active")).toBe("success");
		expect(goalStatusVariant("paused")).toBe("warning");
		expect(goalStatusVariant("budget-limited")).toBe("error");
		expect(goalStatusVariant("complete")).toBe("info");
		expect(goalStatusVariant("dropped")).toBe("muted");
	});

	it("falls back to muted for unknown statuses", () => {
		expect(goalStatusVariant("whatever-next")).toBe("muted");
	});
});

describe("LOOP_STATE_VARIANT", () => {
	it("covers every loop run-state", () => {
		expect(LOOP_STATE_VARIANT).toEqual({ off: "muted", waiting: "info", running: "success", paused: "warning" });
	});
});

describe("parseLoopLimit", () => {
	it("treats a positive number as an iteration count (declared GUI shape)", () => {
		expect(parseLoopLimit(10)).toEqual({ kind: "count", count: 10 });
	});

	it("parses the sidecar's iterations runtime object", () => {
		expect(parseLoopLimit({ kind: "iterations", initial: 10, remaining: 4 })).toEqual({
			kind: "iterations",
			initial: 10,
			remaining: 4,
		});
	});

	it("parses the sidecar's duration runtime object", () => {
		expect(parseLoopLimit({ kind: "duration", durationMs: 600_000, deadlineMs: 123 })).toEqual({
			kind: "duration",
			durationMs: 600_000,
			deadlineMs: 123,
		});
	});

	it("rejects missing, non-positive, and malformed limits", () => {
		expect(parseLoopLimit(undefined)).toBeNull();
		expect(parseLoopLimit(null)).toBeNull();
		expect(parseLoopLimit(0)).toBeNull();
		expect(parseLoopLimit(Number.NaN)).toBeNull();
		expect(parseLoopLimit("10")).toBeNull();
		expect(parseLoopLimit({ kind: "iterations", initial: "10" })).toBeNull();
		expect(parseLoopLimit({ kind: "other" })).toBeNull();
	});
});

describe("normalizeLoopUpdate", () => {
	it("accepts the flat frame declared by the GUI contract", () => {
		const event = {
			type: "loop_mode_update",
			enabled: true,
			state: "running",
			prompt: "keep going",
			limit: 5,
		} as unknown as AgentSessionEvent & { type: "loop_mode_update" };
		expect(normalizeLoopUpdate(event)).toEqual({
			enabled: true,
			state: "running",
			prompt: "keep going",
			limit: { kind: "iterations", initial: 5, remaining: 5 },
		});
	});

	it("accepts the nested frame the sidecar actually emits", () => {
		const nested = {
			type: "loop_mode_update",
			state: { enabled: true, state: "waiting", prompt: "poll the queue" },
		} as unknown as AgentSessionEvent & { type: "loop_mode_update" };
		expect(normalizeLoopUpdate(nested)).toEqual({
			enabled: true,
			state: "waiting",
			prompt: "poll the queue",
			limit: undefined,
		});
	});

	it("rejects frames without a usable enabled/state pair", () => {
		const missing = { type: "loop_mode_update" } as unknown as AgentSessionEvent & { type: "loop_mode_update" };
		expect(normalizeLoopUpdate(missing)).toBeNull();
		const badNested = {
			type: "loop_mode_update",
			state: { enabled: "yes" },
		} as unknown as AgentSessionEvent & { type: "loop_mode_update" };
		expect(normalizeLoopUpdate(badNested)).toBeNull();
	});
});

describe("ModesPanel GoalTab live non-enabled statuses", () => {
	async function mountGoalTab(goalState: RpcGoalState) {
		const getGoal = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_goal",
				success: true,
				data: goalState,
			}),
		);
		const setGoal = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "set_goal",
				success: true,
				data: { enabled: true, status: "active", objective: goalState.objective },
			}),
		);
		Object.assign(window as unknown as Record<string, unknown>, {
			omp: {
				rpc: { getGoal, setGoal },
				events: { onBatch: () => () => {} },
			},
		});
		useSessionStore.setState({ status: "ready", sessionId: "s-goal" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ModesPanel initialTab="goal" onClose={() => {}} open />
				</I18nProvider>,
			);
		});
		await flush();
		return { getGoal, setGoal };
	}

	it("renders GoalEnabledView with Resume and Drop when get_goal returns enabled=false and status=paused", async () => {
		const { setGoal } = await mountGoalTab({
			enabled: false,
			status: "paused",
			objective: "Finish audit fixes",
			tokensUsed: 1200,
			timeUsedSeconds: 45,
		});

		const buttons = Array.from(document.body.querySelectorAll("button")) as HTMLButtonElement[];
		const resumeBtn = buttons.find(b => b.textContent?.trim() === "Resume");
		const dropBtn = buttons.find(b => b.textContent?.trim() === "Drop goal");
		expect(resumeBtn).toBeTruthy();
		expect(dropBtn).toBeTruthy();
		expect(document.body.textContent).not.toContain("Start a goal");

		await act(async () => {
			resumeBtn?.click();
		});
		await flush();
		expect(setGoal).toHaveBeenCalledWith({ action: "resume" });
	});

	it("renders GoalEnabledView with Drop reachable when get_goal returns enabled=false and status=budget-limited", async () => {
		await mountGoalTab({
			enabled: false,
			status: "budget-limited",
			objective: "Refactor compiler",
			tokenBudget: 10_000,
			tokensUsed: 10_000,
		});

		const buttons = Array.from(document.body.querySelectorAll("button")) as HTMLButtonElement[];
		const pauseBtn = buttons.find(b => b.textContent?.trim() === "Pause");
		const dropBtn = buttons.find(b => b.textContent?.trim() === "Drop goal");
		expect(pauseBtn?.disabled).toBe(true);
		expect(dropBtn).toBeTruthy();
		expect(dropBtn?.disabled).toBe(false);
		expect(document.body.textContent).toContain("budget-limited");
		expect(document.body.textContent).not.toContain("Start a goal");
	});

	it("renders loop --until condition and updates live on upstream loop_updated frames", async () => {
		let batchListener: ((events: unknown[]) => void) | null = null;
		const getLoopMode = vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_loop_mode",
				success: true,
				data: {
					enabled: true,
					state: "running",
					prompt: "fix failing tests",
					limit: { kind: "iterations", initial: 5, remaining: 4 },
					condition: { until: true, command: "bun test" },
				},
			}),
		);
		Object.assign(window as unknown as Record<string, unknown>, {
			omp: {
				rpc: { getLoopMode },
				events: {
					onBatch: (cb: (events: unknown[]) => void) => {
						batchListener = cb;
						return () => {
							batchListener = null;
						};
					},
				},
			},
		});
		useSessionStore.setState({ status: "ready", sessionId: "s-loop" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<ModesPanel initialTab="loop" onClose={() => {}} open />
				</I18nProvider>,
			);
		});
		await flush();

		expect(document.body.textContent).toContain("--until bun test");
		expect(document.body.textContent).toContain("fix failing tests");
		expect(getLoopMode).toHaveBeenCalledTimes(1);

		// A running loop_updated tick omits prompt; the panel preserves it without flashing or re-fetching.
		await act(async () => {
			batchListener?.([
				{
					type: "loop_updated",
					loop: {
						state: "running",
						limit: { kind: "iterations", initial: 5, remaining: 3 },
						condition: { until: true, command: "bun test" },
					},
				},
			]);
		});
		expect(document.body.textContent).toContain("fix failing tests");
		expect(document.body.textContent).not.toContain("No prompt captured yet");
		expect(getLoopMode).toHaveBeenCalledTimes(1);

		await act(async () => {
			batchListener?.([{ type: "loop_updated", loop: null }]);
		});
		expect(document.body.textContent).not.toContain("--until bun test");
	});
});
