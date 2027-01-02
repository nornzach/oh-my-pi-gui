import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, translate } from "../../lib/i18n";
import { useAgentPagesStore } from "../../stores/agent-pages";
import type { ExtensionUiStore } from "../../stores/extension-ui";
import {
	deleteSessionRuntime,
	SessionRuntimeProvider,
	sessionRuntime,
	sessionRuntimeStore,
} from "../../stores/session-runtime-context";
import type { SubagentsStore } from "../../stores/subagents";
import { createTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { AgentBeside } from "./AgentBeside";
import { AgentPage } from "./AgentPage";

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
(window as unknown as Record<string, unknown>).setTimeout = setTimeout;
(window as unknown as Record<string, unknown>).clearTimeout = clearTimeout;
Reflect.set(globalThis, "requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));

let container: HTMLElement;
let root: Root;

afterEach(async () => {
	vi.useRealTimers();
	await act(async () => root?.unmount());
	container?.remove();
	deleteSessionRuntime("t-page");
	deleteSessionRuntime("t-other");
	useAgentPagesStore.getState().reset();
	useTabsStore.setState({ activeTabId: null, split: null, groups: [], tabs: [] });
	Reflect.deleteProperty(window, "omp");
});

describe("AgentPage & AgentBeside", () => {
	it("does not leak the previous agent's lastSeen snapshot when switching to a gone agent", async () => {
		createTabRuntime("t-page");
		sessionRuntimeStore<SubagentsStore>("t-page", "subagents")!
			.getState()
			.setSnapshots([
				{ id: "agent-a", index: 0, agent: "scout", description: "Alpha task", status: "completed", lastUpdate: 1 },
			]);
		Reflect.set(window, "omp", {
			rpc: {
				commandForTab: vi.fn(async () => ({
					type: "response",
					command: "get_subagent_messages",
					success: true,
					data: { messages: [], nextByte: 0 },
				})),
			},
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={sessionRuntime("t-page")!}>
						<AgentPage agentId="agent-a" tabId="t-page" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		expect(container.textContent).toContain("scout");

		// Switch props to an agent that does not exist in the roster without remounting.
		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={sessionRuntime("t-page")!}>
						<AgentPage agentId="agent-gone" tabId="t-page" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		expect(container.textContent).toContain("Close page");
		expect(container.textContent).not.toContain("Alpha task");
	});

	it("keeps a finite split ratio when dragging on a zero-width container and ignores missing pointer capture", async () => {
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<AgentBeside conversation={<div>Chat</div>} page={<div>Page</div>} />
				</I18nProvider>,
			);
		});

		const rootEl = container.querySelector(".omp-agent-beside") as HTMLElement;
		const separator = container.querySelector('[role="separator"]') as HTMLElement;
		const propsKey = Object.getOwnPropertyNames(separator).find(name => name.startsWith("__reactProps$"));
		const props = propsKey
			? (
					separator as unknown as Record<
						string,
						{
							onPointerDown?: (event: Record<string, unknown>) => void;
							onPointerMove?: (event: Record<string, unknown>) => void;
							onPointerCancel?: (event: Record<string, unknown>) => void;
						}
					>
				)[propsKey]
			: undefined;

		rootEl.getBoundingClientRect = () =>
			({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
		const target = {
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => false),
			releasePointerCapture: vi.fn(() => {
				throw new Error("should not release unheld capture");
			}),
		};

		await act(async () => {
			props?.onPointerDown?.({ pointerId: 1, currentTarget: target });
			props?.onPointerMove?.({ clientX: 50, pointerId: 1, currentTarget: target });
			props?.onPointerCancel?.({ pointerId: 1, currentTarget: target });
		});

		expect(rootEl.style.gridTemplateColumns).not.toContain("NaN");
		expect(target.releasePointerCapture).not.toHaveBeenCalled();
	});

	it("toggles the More menu closed on repeat trigger click and closes after selecting a menu item", async () => {
		createTabRuntime("t-page");
		sessionRuntimeStore<SubagentsStore>("t-page", "subagents")!
			.getState()
			.setSnapshots([
				{ id: "agent-a", index: 0, agent: "scout", description: "Alpha task", status: "completed", lastUpdate: 1 },
			]);
		Reflect.set(window, "omp", {
			rpc: {
				commandForTab: vi.fn(async () => ({
					type: "response",
					command: "get_subagent_messages",
					success: true,
					data: { messages: [], nextByte: 0 },
				})),
			},
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={sessionRuntime("t-page")!}>
						<AgentPage agentId="agent-a" tabId="t-page" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		const moreBtn = container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement | null;
		expect(moreBtn).not.toBeNull();

		// Open menu.
		await act(async () => {
			moreBtn?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			moreBtn?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

		// Clicking the trigger button again (pointerdown + click) must toggle it closed, not reopen it.
		await act(async () => {
			moreBtn?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			moreBtn?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).toBeNull();

		// Re-open and select an item -> menu must close after selection.
		await act(async () => {
			moreBtn?.click();
		});
		const keepOpen = [...document.body.querySelectorAll("[data-menu-item]")].find(item =>
			item.textContent?.includes("Keep open"),
		) as HTMLButtonElement | undefined;
		expect(keepOpen).toBeDefined();
		await act(async () => {
			keepOpen?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).toBeNull();
	});

	it("polls get_subagents only when AgentPage belongs to an unfocused split pane, never when focused", async () => {
		vi.useFakeTimers();
		createTabRuntime("t-page");
		sessionRuntimeStore<SubagentsStore>("t-page", "subagents")!
			.getState()
			.setSnapshots([
				{ id: "agent-a", index: 0, agent: "scout", description: "Running", status: "running", lastUpdate: 1 },
			]);
		const commandForTab = vi.fn(async (_tabId: string, cmd: { type: string }) => {
			if (cmd.type === "get_subagents") {
				return {
					type: "response",
					command: "get_subagents",
					success: true,
					data: {
						subagents: [
							{
								id: "agent-a",
								index: 0,
								agent: "scout",
								description: "Running",
								status: "parked",
								lastUpdate: 2,
							},
						],
					},
				};
			}
			return {
				type: "response",
				command: cmd.type,
				success: true,
				data: { messages: [], nextByte: 0 },
			};
		});
		Reflect.set(window, "omp", { rpc: { commandForTab } });

		// Focused tab: AgentPage must NOT double-poll get_subagents.
		useTabsStore.setState({ activeTabId: "t-page" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={sessionRuntime("t-page")!}>
						<AgentPage agentId="agent-a" tabId="t-page" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(6_500);
			await Promise.resolve();
		});
		const focusedPolls = commandForTab.mock.calls.filter(call => call[1]?.type === "get_subagents");
		expect(focusedPolls).toHaveLength(0);

		// Switch focus to another tab (unfocused split pane): fallback poll runs and updates status to parked.
		await act(async () => {
			useTabsStore.setState({ activeTabId: "t-other" });
		});
		await act(async () => {
			vi.advanceTimersByTime(3_100);
			await Promise.resolve();
			await Promise.resolve();
		});
		const unfocusedPolls = commandForTab.mock.calls.filter(call => call[1]?.type === "get_subagents");
		expect(unfocusedPolls.length).toBeGreaterThanOrEqual(1);
		expect(
			sessionRuntimeStore<SubagentsStore>("t-page", "subagents")!.getState().subagents.get("agent-a")?.status,
		).toBe("parked");
	});

	it("commits drag ratio and finishes resize on onLostPointerCapture in AgentBeside", async () => {
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<AgentBeside conversation={<div>Chat</div>} page={<div>Page</div>} />
				</I18nProvider>,
			);
		});

		const rootEl = container.querySelector(".omp-agent-beside") as HTMLElement;
		const separator = container.querySelector('[role="separator"]') as HTMLElement;
		const propsKey = Object.getOwnPropertyNames(separator).find(name => name.startsWith("__reactProps$"));
		const props = propsKey
			? (
					separator as unknown as Record<
						string,
						{
							onPointerDown?: (event: Record<string, unknown>) => void;
							onPointerMove?: (event: Record<string, unknown>) => void;
							onLostPointerCapture?: (event: Record<string, unknown>) => void;
						}
					>
				)[propsKey]
			: undefined;

		rootEl.getBoundingClientRect = () =>
			({
				left: 0,
				right: 1000,
				top: 0,
				bottom: 500,
				width: 1000,
				height: 500,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			}) as DOMRect;
		const target = {
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => false),
			releasePointerCapture: vi.fn(),
		};

		await act(async () => {
			props?.onPointerDown?.({ pointerId: 7, currentTarget: target });
			props?.onPointerMove?.({ clientX: 700, pointerId: 7, currentTarget: target });
			props?.onLostPointerCapture?.({ pointerId: 7, currentTarget: target });
		});

		expect(separator.getAttribute("aria-valuenow")).toBe("70");
		// Further pointer moves after lost capture must be ignored.
		await act(async () => {
			props?.onPointerMove?.({ clientX: 300, pointerId: 7, currentTarget: target });
		});
		expect(separator.getAttribute("aria-valuenow")).toBe("70");
	});

	it("shows a sticky parent-awaiting-approval banner when parent tab has a blocking request and returns on click (UX-B06)", async () => {
		createTabRuntime("t-page");
		createTabRuntime("t-other");
		sessionRuntimeStore<SubagentsStore>("t-page", "subagents")!
			.getState()
			.setSnapshots([
				{ id: "agent-a", index: 0, agent: "scout", description: "Alpha task", status: "running", lastUpdate: 1 },
			]);
		useTabsStore.setState({
			tabs: [
				{ id: "t-page", cwd: "/work", status: "ready", kind: "agent", unreadDone: false },
				{ id: "t-other", cwd: "/work", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: "t-page",
		});
		useAgentPagesStore.getState().open("t-page", "agent-a");
		expect(useAgentPagesStore.getState().shown["t-page"]).toBe("agent-a");

		Reflect.set(window, "omp", {
			rpc: {
				commandForTab: vi.fn(async () => ({
					type: "response",
					command: "get_subagent_messages",
					success: true,
					data: { messages: [], nextByte: 0 },
				})),
			},
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={sessionRuntime("t-page")!}>
						<AgentPage agentId="agent-a" tabId="t-page" />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		expect(container.querySelector("[data-parent-awaiting-approval]")).toBeNull();

		// A blocking request on a DIFFERENT tab must not trigger the banner on t-page.
		await act(async () => {
			sessionRuntimeStore<ExtensionUiStore>("t-other", "extensionUi")!
				.getState()
				.pushRequest({
					type: "extension_ui_request",
					id: "other-approval",
					method: "select",
					title: "Allow tool: bash\ncommand: ls",
					options: ["Approve", "Deny"],
				});
		});
		expect(container.querySelector("[data-parent-awaiting-approval]")).toBeNull();

		// A blocking approval on the parent tab (t-page) renders the sticky banner.
		await act(async () => {
			sessionRuntimeStore<ExtensionUiStore>("t-page", "extensionUi")!
				.getState()
				.pushRequest({
					type: "extension_ui_request",
					id: "parent-approval",
					method: "select",
					title: "Allow tool: bash\ncommand: rm -rf tmp",
					options: ["Approve", "Deny"],
				});
		});
		const banner = container.querySelector("[data-parent-awaiting-approval]");
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain(translate("agent.parentAwaitingApproval"));
		const returnBtn = container.querySelector("[data-return-to-parent]") as HTMLButtonElement | null;
		expect(returnBtn).not.toBeNull();
		expect(returnBtn?.textContent).toContain(translate("agent.returnToParent"));

		await act(async () => {
			returnBtn?.click();
		});
		expect(useAgentPagesStore.getState().shown["t-page"]).toBeNull();
	});
});
