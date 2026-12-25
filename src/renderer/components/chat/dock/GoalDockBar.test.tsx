import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../../shared/rpc-types";
import { I18nProvider } from "../../../lib/i18n";
import { resetTabRoute } from "../../../lib/tab-routing";
import { createSessionStore, useSessionStore } from "../../../stores/session";
import {
	deleteSessionRuntime,
	registerSessionRuntime,
	SessionRuntimeProvider,
	setFocusedSessionRuntime,
} from "../../../stores/session-runtime-context";
import { useTabsStore } from "../../../stores/tabs";
import { useUiStore } from "../../../stores/ui";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const setGoal: Mock<(args: { action?: "pause" | "resume" | "drop" }) => Promise<RpcResponse>> = vi.fn(async () => ({
	type: "response",
	command: "set_goal",
	success: true,
	data: {},
}));
(window as unknown as { omp: { rpc: { setGoal: typeof setGoal } } }).omp = { rpc: { setGoal } };

const { createRoot } = await import("react-dom/client");
const { GoalDockBar } = await import("./GoalDockBar");

let container: HTMLElement;
let root: Root;

async function mount(): Promise<void> {
	useTabsStore.setState({
		tabs: [{ id: "t1", cwd: "/w", status: "ready", kind: "agent", unreadDone: false }],
		activeTabId: "t1",
		bundles: new Map(),
	});
	useSessionStore.setState({ sessionId: "s1" });
	resetTabRoute();
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<GoalDockBar />
			</I18nProvider>,
		);
	});
}

function button(label: string): HTMLButtonElement {
	return container.querySelector(`[aria-label="${label}"]`) as unknown as HTMLButtonElement;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	setGoal.mockClear();
	useSessionStore.getState().reset();
	useTabsStore.getState().reset();
	resetTabRoute();
	useUiStore.setState({ modesOpen: false, modesTab: "vibe" });
});

describe("GoalDockBar", () => {
	it("keeps the objective on one compact control strip and opens goal editing", async () => {
		useSessionStore.setState({ goal: { objective: "Ship the compact renderer" }, goalState: { status: "active" } });
		await mount();

		expect(container.textContent).toContain("Active goal");
		expect(container.textContent).toContain("Ship the compact renderer");
		await act(async () => button("Edit goal").click());
		expect(useUiStore.getState()).toMatchObject({ modesOpen: true, modesTab: "goal" });
	});

	it("pauses the live goal in place and sends the native goal action", async () => {
		useSessionStore.setState({ goal: { objective: "Ship it" }, goalState: { status: "active" } });
		await mount();

		await act(async () => button("Pause").click());
		expect(setGoal).toHaveBeenCalledWith({ action: "pause" });
		expect(useSessionStore.getState().goalState?.status).toBe("paused");
		expect(container.textContent).toContain("Paused goal");
	});

	it("renders a paused goal with Resume and Drop controls", async () => {
		useSessionStore.setState({ goal: { objective: "Paused objective" }, goalState: { status: "paused" } });
		await mount();

		expect(container.textContent).toContain("Paused goal");
		expect(container.textContent).toContain("Paused objective");
		expect(button("Resume")).toBeTruthy();
		expect(button("Drop goal")).toBeTruthy();

		await act(async () => button("Resume").click());
		expect(setGoal).toHaveBeenCalledWith({ action: "resume" });
		expect(useSessionStore.getState().goalState?.status).toBe("active");
	});

	it("renders a budget-limited goal with Edit and Drop controls and hides Pause/Resume", async () => {
		useSessionStore.setState({ goal: { objective: "Over budget task" }, goalState: { status: "budget-limited" } });
		await mount();

		expect(container.textContent).toContain("budget-limited");
		expect(container.textContent).toContain("Over budget task");
		expect(button("Pause")).toBeNull();
		expect(button("Resume")).toBeNull();
		expect(button("Edit goal")).toBeTruthy();

		await act(async () => button("Drop goal").click());
		expect(setGoal).toHaveBeenCalledWith({ action: "drop" });
		expect(useSessionStore.getState().goal).toBeNull();
		expect(useSessionStore.getState().goalState).toBeNull();
	});

	it("writes goal state back to the owning tab runtime even if another tab becomes focused mid-request", async () => {
		const deferred = Promise.withResolvers<RpcResponse>();
		const storeA = createSessionStore();
		storeA.setState({
			sessionId: "sess-a",
			goal: { objective: "Goal A" },
			goalState: { status: "active" },
		});
		const storeB = createSessionStore();
		storeB.setState({
			sessionId: "sess-b",
			goal: { objective: "Goal B" },
			goalState: { status: "active" },
		});
		const cmdA = vi.fn(() => deferred.promise);
		const runtimeA = registerSessionRuntime({
			tabId: "tab-a",
			command: cmdA,
			stores: new Map([["session", storeA as never]]),
		});
		registerSessionRuntime({
			tabId: "tab-b",
			command: vi.fn(async () => ({ type: "response" as const, command: "set_goal", success: true as const })),
			stores: new Map([["session", storeB as never]]),
		});
		setFocusedSessionRuntime("tab-a");

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<SessionRuntimeProvider runtime={runtimeA}>
							<GoalDockBar />
						</SessionRuntimeProvider>
					</I18nProvider>,
				);
			});

			// Click Drop on Tab A (rapid double-click must only dispatch once), then switch focus to Tab B before RPC settles.
			const dropBtn = button("Drop goal");
			await act(async () => {
				dropBtn.click();
				dropBtn.click();
			});
			expect(cmdA).toHaveBeenCalledTimes(1);

			setFocusedSessionRuntime("tab-b");
			await act(async () => {
				deferred.resolve({ type: "response", command: "set_goal", success: true, data: {} });
				await Promise.resolve();
			});

			// Tab A's goal was dropped; Tab B's goal must remain completely untouched.
			expect(storeA.getState().goal).toBeNull();
			expect(storeB.getState().goal).toEqual({ objective: "Goal B" });
			expect(storeB.getState().goalState).toEqual({ status: "active" });
		} finally {
			deleteSessionRuntime("tab-a");
			deleteSessionRuntime("tab-b");
			setFocusedSessionRuntime(null);
		}
	});
});
