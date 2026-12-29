/**
 * AgentHubWindow hub tab (实例): instance cards lead with the task label
 * (task ?? assignment ?? description, truncated 60) so two same-type agents
 * are distinguishable, carry status/elapsed/model/kind badges, and expose
 * 查看消息 (slide-over transcript), 中止 (inline-confirmed abort_subagent),
 * and 复活 (revive_subagent) actions.
 */
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { AgentProgress, SubagentSnapshot } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useSubagentsStore } from "../../stores/subagents";
import { useUiStore } from "../../stores/ui";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
(window as unknown as Record<string, unknown>).setTimeout = setTimeout;
(window as unknown as Record<string, unknown>).clearTimeout = clearTimeout;

// Deferred until after the globals above: react-dom computes DOM support
// flags at evaluation time.
const { createRoot } = await import("react-dom/client");
const { AgentHubWindow } = await import("./AgentHubWindow");

type RpcResult = { type: "response"; command: string; success: boolean; data?: unknown; error?: string };

function ok(data: unknown): RpcResult {
	return { type: "response", command: "x", success: true, data };
}

interface OmpMock {
	getSubagents: Mock;
	getSubagentMessages: Mock;
	abortSubagent: Mock;
	setAgentsPaused: Mock;
	reviveSubagent: Mock;
	abort: Mock;
	getSettings: Mock;
	getAgentDefinitions: Mock;
	setSetting: Mock;
}

function installOmpMock(overrides: Partial<OmpMock> = {}): OmpMock {
	const mock: OmpMock = {
		getSubagents: vi.fn(async () => ok({ subagents: [] })),
		getSubagentMessages: vi.fn(async () => ok({ messages: [], nextByte: 0 })),
		abortSubagent: vi.fn(async () => ok({ ok: true })),
		reviveSubagent: vi.fn(async () => ok({ ok: true })),
		setAgentsPaused: vi.fn(async (enabled: boolean) => ok({ paused: enabled, pausedAt: enabled ? 123 : undefined })),
		abort: vi.fn(async () => ok({})),
		getSettings: vi.fn(async () => ok({ values: {} })),
		getAgentDefinitions: vi.fn(async () => ok({ agents: [] })),
		setSetting: vi.fn(async () => ok({})),
		...overrides,
	};
	(window as unknown as { omp: { rpc: OmpMock } }).omp = { rpc: mock };
	return mock;
}

function snap(overrides: Partial<SubagentSnapshot>): SubagentSnapshot {
	return { id: "a1", index: 1, agent: "scout", status: "running", lastUpdate: Date.now(), ...overrides };
}

function progress(overrides: Partial<AgentProgress>): AgentProgress {
	return {
		index: 1,
		id: "a1",
		agent: "scout",
		agentSource: "bundled",
		status: "running",
		task: "t",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 1,
		tokens: 10,
		cost: 0,
		durationMs: 61_000,
		...overrides,
	};
}

function seedHub(): void {
	useSubagentsStore.getState().setSnapshots([
		snap({
			id: "a1",
			index: 1,
			task: "x".repeat(70),
			kind: "sub",
			progress: progress({ id: "a1", resolvedModel: "openai/gpt-5.2-codex", description: "editing files" }),
		}),
		snap({ id: "a2", index: 2, status: "parked", task: "short second task", kind: "sub" }),
		snap({ id: "a3", index: 3, task: "advisor review", kind: "advisor" }),
	]);
}

let container: HTMLElement;
let root: Root;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
	await flush();
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root.unmount();
		});
	}
	container?.remove();
	useSubagentsStore.getState().reset();
	useSessionStore.getState().reset();
	useUiStore.setState({ botsOpen: false });
});

interface TestElement {
	dispatchEvent: (event: object) => boolean;
	textContent: string | null;
}

function queryAll(selector: string): TestElement[] {
	return Array.from(document.querySelectorAll(selector)) as unknown as TestElement[];
}

/** Dispatch inside act(); linkedom's Event has a getter-only eventPhase React writes to. */
async function dispatch(target: TestElement, event: InstanceType<typeof Event>): Promise<void> {
	Object.defineProperty(event, "eventPhase", { value: 0, writable: true, configurable: true });
	await act(async () => {
		target.dispatchEvent(event);
	});
}

async function click(element: TestElement): Promise<void> {
	await dispatch(element, new Event("click", { bubbles: true, cancelable: true }));
}

function bodyText(): string {
	return document.body.textContent ?? "";
}

describe("AgentHubWindow hub tab", () => {
	it("pauses and resumes all agents from the hub header", async () => {
		const omp = installOmpMock();
		useSessionStore.getState().setStatus("ready", "/repo");
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		const pause = queryAll('button[title="Freeze all agents until resumed"]')[0];
		if (!pause) throw new Error("pause button not found");
		await click(pause);
		expect(omp.setAgentsPaused).toHaveBeenCalledWith(true);
		expect(useSessionStore.getState().agentsPaused).toBe(true);

		const resume = queryAll('button[title="Resume all agents"]')[0];
		if (!resume) throw new Error("resume button not found");
		await click(resume);
		expect(omp.setAgentsPaused).toHaveBeenCalledWith(false);
		expect(useSessionStore.getState().agentsPaused).toBe(false);
	});
	it("distinguishes same-type agents by task label and shows model/kind/status", async () => {
		installOmpMock();
		seedHub();
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		// Primary label: task truncated to 60 chars (59 + …); both scout agents
		// are told apart by their labels, not their type name.
		expect(bodyText()).toContain(`${"x".repeat(59)}…`);
		expect(bodyText()).toContain("short second task");
		// Secondary line: agent type, kind badges, resolved model, progress note.
		expect(bodyText()).toContain("openai/gpt-5.2-codex");
		expect(bodyText()).toContain("editing files");
		expect(bodyText()).toContain("read-only");
		expect(bodyText()).toContain("sub");
		// Status badges for the seeded statuses.
		expect(bodyText()).toContain("running");
		expect(bodyText()).toContain("parked");
	});

	it("ranks assignment above the rendered task template, description above task", async () => {
		installOmpMock();
		useSubagentsStore.getState().setSnapshots([
			snap({
				id: "a1",
				index: 1,
				task: "<rendered prompt template with instructions>",
				assignment: "raw scout task",
			}),
			snap({ id: "a2", index: 2, task: "<another rendered template>", description: "identity label" }),
		]);
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		// task-tool spawns wire task=renderSubagentUserPrompt(assignment): the raw
		// assignment/description must win over the template or cards are boilerplate.
		expect(bodyText()).toContain("raw scout task");
		expect(bodyText()).toContain("identity label");
		expect(bodyText()).not.toContain("rendered prompt template");
		expect(bodyText()).not.toContain("another rendered template");
	});

	it("says the roster failed to load instead of claiming nothing was spawned", async () => {
		installOmpMock({
			getSubagents: vi.fn(async () => ({
				type: "response",
				command: "get_subagents",
				success: false,
				error: "the list is unavailable",
			})),
		});
		// Hydration's roster pull, which is the only read the hub tab gets until a
		// turn streams again.
		await act(async () => {
			await useSubagentsStore.getState().refresh();
		});
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		const text = document.body.textContent ?? "";
		expect(text).toContain("Could not load the subagent roster.");
		expect(text).toContain("the list is unavailable");
		expect(text).not.toContain("No subagents spawned yet.");
	});

	it("查看消息 opens a transcript slide-over and back closes it", async () => {
		const omp = installOmpMock();
		seedHub();
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);
		expect(omp.getSubagentMessages).not.toHaveBeenCalled();

		// Rows sort live-first by descending index: a3, a2, a1 — the last card is a1.
		const viewButtons = queryAll('button[title="View messages"]');
		expect(viewButtons.length).toBe(3);
		await click(viewButtons[2]!);

		expect(omp.getSubagentMessages).toHaveBeenCalledWith("a1", undefined, 0, {
			includeEntries: false,
			maxBytes: 512 * 1024,
		});
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);

		await click(queryAll('button[aria-label="Back to instances"]')[0]!);
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(0);
	});

	it("abort runs through inline confirm; revive calls revive_subagent directly", async () => {
		// Post-action refetch keeps the parked row (a1 is released on abort).
		const omp = installOmpMock({
			getSubagents: vi.fn(async () =>
				ok({ subagents: [snap({ id: "a2", index: 2, status: "parked", task: "short second task", kind: "sub" })] }),
			),
		});
		seedHub();
		useSessionStore.getState().setStatus("ready", "/repo");
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		// Live non-advisor rows (parked a2 + running a1) get abort; advisor a3 doesn't.
		const abortButtons = queryAll('button[title="Abort this agent"]');
		expect(abortButtons.length).toBe(2);
		await click(abortButtons[1]!); // a1

		expect(omp.abortSubagent).not.toHaveBeenCalled();
		await click(queryAll('button[title="Confirm abort"]')[0]!);
		expect(omp.abortSubagent).toHaveBeenCalledWith("a1");
		expect(omp.getSubagents).toHaveBeenCalled();

		// Only the parked row offers revive.
		const reviveButtons = queryAll('button[title="Revive this agent"]');
		expect(reviveButtons.length).toBe(1);
		await click(reviveButtons[0]!);
		expect(omp.reviveSubagent).toHaveBeenCalledWith("a2");
	});

	it("guards against duplicate in-flight abort_subagent RPCs on rapid double-click", async () => {
		const deferred = Promise.withResolvers<RpcResult>();
		const omp = installOmpMock({
			abortSubagent: vi.fn(() => deferred.promise),
		});
		seedHub();
		useSessionStore.getState().setStatus("ready", "/repo");
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		const abortButtons = queryAll('button[title="Abort this agent"]');
		await click(abortButtons[1]!);
		const confirmBtn = queryAll('button[title="Confirm abort"]')[0]!;
		await act(async () => {
			const e1 = new Event("click", { bubbles: true, cancelable: true });
			const e2 = new Event("click", { bubbles: true, cancelable: true });
			Object.defineProperty(e1, "eventPhase", { value: 0, writable: true, configurable: true });
			Object.defineProperty(e2, "eventPhase", { value: 0, writable: true, configurable: true });
			confirmBtn.dispatchEvent(e1);
			confirmBtn.dispatchEvent(e2);
		});
		expect(omp.abortSubagent).toHaveBeenCalledTimes(1);
		deferred.resolve(ok({ ok: true }));
		await flush();
	});

	it("loads definitions cleanly after reconnecting from an offline open", async () => {
		const omp = installOmpMock({
			getSettings: vi.fn(async () => ok({ values: { "task.disabledAgents": [] } })),
			getAgentDefinitions: vi.fn(async () =>
				ok({
					agents: [{ name: "scout", description: "Fast explorer", source: "bundled" }],
				}),
			),
		});
		useSessionStore.getState().setStatus("starting", "/repo");
		await mount(<AgentHubWindow initialTab="definitions" onClose={() => {}} open />);
		expect(omp.getAgentDefinitions).not.toHaveBeenCalled();

		await act(async () => {
			useSessionStore.getState().setStatus("ready", "/repo");
		});
		await flush();
		expect(omp.getAgentDefinitions).toHaveBeenCalledTimes(1);
		expect(bodyText()).toContain("scout");
	});

	it("guards AgentTranscriptDrawer Escape against IME, menus, listboxes, data-owns-escape, and covering dialogs", async () => {
		installOmpMock();
		seedHub();
		const onClose = vi.fn();
		await mount(<AgentHubWindow initialTab="hub" onClose={onClose} open />);

		const viewButtons = queryAll('button[title="View messages"]');
		await click(viewButtons[2]!);
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);

		const sendWindowEscape = async (
			options: { isComposing?: boolean; defaultPrevented?: boolean; target?: HTMLElement } = {},
		) => {
			const event = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "key", { value: "Escape" });
			Object.defineProperty(event, "isComposing", { value: options.isComposing ?? false });
			if (options.defaultPrevented) event.preventDefault();
			await act(async () => {
				(options.target ?? window).dispatchEvent(event);
			});
			await flush();
			return event;
		};

		// 1. IME composition Escape does not close the drawer.
		await sendWindowEscape({ isComposing: true });
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);

		// 2. Already-defaultPrevented Escape does not close the drawer.
		await sendWindowEscape({ defaultPrevented: true });
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);

		// 3. Escape from inside [data-owns-escape] does not close the drawer.
		const owned = document.createElement("input");
		owned.setAttribute("data-owns-escape", "");
		document.body.appendChild(owned);
		await sendWindowEscape({ target: owned as unknown as HTMLElement });
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);
		owned.remove();

		// 4. Open [role="menu"] or [role="listbox"] blocks drawer Escape.
		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		document.body.appendChild(menu);
		await sendWindowEscape();
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);
		menu.remove();

		const listbox = document.createElement("div");
		listbox.setAttribute("role", "listbox");
		document.body.appendChild(listbox);
		await sendWindowEscape();
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);
		listbox.remove();

		// 5. Covering [role="dialog"] blocks drawer Escape.
		const covering = document.createElement("div");
		covering.setAttribute("role", "dialog");
		document.body.appendChild(covering);
		await sendWindowEscape();
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(1);
		covering.remove();

		// 6. Plain Escape when topmost closes ONLY the drawer, calls preventDefault, and keeps the modal open.
		const plain = await sendWindowEscape();
		expect(plain.defaultPrevented).toBe(true);
		expect(queryAll('button[aria-label="Back to instances"]').length).toBe(0);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("uses ModelValueSelect in Definitions tab for selecting and clearing per-agent model overrides (#141)", async () => {
		const omp = installOmpMock({
			getSettings: vi.fn(async () => ok({ values: { "task.disabledAgents": [], "task.agentModelOverrides": {} } })),
			getAgentDefinitions: vi.fn(async () =>
				ok({
					agents: [{ name: "scout", description: "Fast explorer", source: "bundled" }],
				}),
			),
		});
		(window as unknown as { omp: { rpc: Record<string, unknown> } }).omp.rpc.command = vi.fn(async () =>
			ok({
				models: [{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
				discoveryStates: [],
				refreshPending: false,
				generation: 1,
			}),
		);
		useSessionStore.getState().setStatus("ready", "/repo");
		await mount(<AgentHubWindow initialTab="definitions" onClose={() => {}} open />);

		const modelTrigger = queryAll('button[aria-haspopup="listbox"]')[0];
		expect(modelTrigger).toBeDefined();
		await click(modelTrigger!);
		await flush();

		const option = queryAll('button[role="option"]').find(btn =>
			btn.textContent?.includes("anthropic/claude-sonnet-4-5"),
		);
		expect(option).toBeDefined();
		await click(option!);
		await flush();

		expect(omp.setSetting).toHaveBeenCalledWith("task.agentModelOverrides", {
			scout: "anthropic/claude-sonnet-4-5",
		});
	});

	it("shows a loading spinner instead of a red error card on frame 0 while Definitions RPC is pending", async () => {
		const pendingSettings = Promise.withResolvers<RpcResult>();
		const pendingDefs = Promise.withResolvers<RpcResult>();
		installOmpMock({
			getSettings: vi.fn(() => pendingSettings.promise),
			getAgentDefinitions: vi.fn(() => pendingDefs.promise),
		});
		useSessionStore.getState().setStatus("ready", "/repo");

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root.render(
				<I18nProvider>
					<AgentHubWindow initialTab="definitions" onClose={() => {}} open />
				</I18nProvider>,
			);
		});

		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(bodyText()).not.toContain("Retry");

		pendingSettings.resolve(ok({ values: { "task.disabledAgents": [], "task.agentModelOverrides": {} } }));
		pendingDefs.resolve(ok({ agents: [] }));
		await flush();
	});

	it("pauses definition RPC fetches and elapsed-time interval ticks while covered by botsOpen", async () => {
		const omp = installOmpMock();
		seedHub();
		useSessionStore.getState().setStatus("ready", "/repo");
		useUiStore.setState({ botsOpen: true });
		const setIntervalSpy = vi.spyOn(window, "setInterval");

		await mount(<AgentHubWindow initialTab="definitions" onClose={() => {}} open />);
		expect(omp.getAgentDefinitions).not.toHaveBeenCalled();

		// Switch to Hub tab while covered by botsOpen: 1-second elapsed timer must NOT start
		await act(async () => {
			root.render(
				<I18nProvider>
					<AgentHubWindow initialTab="hub" onClose={() => {}} open />
				</I18nProvider>,
			);
		});
		expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 1000)).toBe(false);

		// Closing Bots overlay resumes elapsed timer for live subagents
		await act(async () => {
			useUiStore.setState({ botsOpen: false });
		});
		expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 1000)).toBe(true);
	});

	it("shows compaction and speculation markers on a subagent context bar and hides them when boundaries are null", async () => {
		installOmpMock();
		useSubagentsStore.getState().setSnapshots([
			snap({
				id: "a-bounded",
				index: 2,
				task: "bounded worker",
				progress: progress({ id: "a-bounded", contextTokens: 100_000, contextWindow: 200_000 }),
				compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
			}),
			snap({
				id: "a-off",
				index: 1,
				task: "unbounded worker",
				progress: progress({ id: "a-off", contextTokens: 40_000, contextWindow: 200_000 }),
				compactionBoundaries: null,
			}),
		]);
		await mount(<AgentHubWindow initialTab="hub" onClose={() => {}} open />);

		const thresholds = queryAll('[data-boundary="threshold"]') as unknown as HTMLElement[];
		const speculations = queryAll('[data-boundary="speculation"]') as unknown as HTMLElement[];
		expect(thresholds).toHaveLength(1);
		expect(speculations).toHaveLength(1);
		expect(thresholds[0]?.getAttribute("title")).toBe("Auto-compact at 85%");
		expect(speculations[0]?.getAttribute("title")).toBe("Pre-summary at 75%");
		expect(bodyText()).toContain("50% of 200.0k");
		expect(bodyText()).toContain("20% of 200.0k");
	});
});
