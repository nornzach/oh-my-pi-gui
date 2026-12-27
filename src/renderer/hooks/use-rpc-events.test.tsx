/**
 * Contract tests for the pending-model indicator: the chat must show a live
 * "waiting for model response" row between turn_start and the first streamed
 * message, because a stalled provider request (slow first event, transport
 * retry) is otherwise indistinguishable from a dead UI. Covers the
 * useRpcEvents event wiring (which events arm/clear `awaitingModelSince`) and
 * the PendingModelRow elapsed-time rendering. Rendered with react-dom/client
 * into a linkedom document (same harness as ForkHandoffDialogs.test.tsx).
 */

import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { IpcSidecarStatusPayload } from "../../shared/ipc-types";
import type {
	AgentMessage,
	AgentSessionEvent,
	CommandOutputFrame,
	ExtensionErrorFrame,
	ModelCatalogUpdateFrame,
	PromptResultFrame,
	RpcBtwFrame,
	RpcCommand,
	RpcResponse,
	SessionInfoUpdateFrame,
	SubagentFrame,
	TodoPhase,
} from "../../shared/rpc-types";
import { TurnStatusRow } from "../components/chat/ChatStream";
import { formatClock } from "../lib/format";
import { I18nProvider, translate } from "../lib/i18n";
import type { ComposerStore } from "../stores/composer";
import { type MessagesStore, useMessagesStore } from "../stores/messages";
import { type ModelStore, useModelStore } from "../stores/model";
import { type SessionStore, useSessionStore } from "../stores/session";
import { sessionRuntime, sessionRuntimeStore, setFocusedSessionRuntime } from "../stores/session-runtime-context";
import { useSettingsStore } from "../stores/settings";
import { useSubagentsStore } from "../stores/subagents";
import { ensureTabRuntime } from "../stores/tab-runtime";
import { useTabsStore } from "../stores/tabs";
import { useToastStore } from "../stores/toast";
import { useTodoStore } from "../stores/todo";
import { type ToolsStore, useToolsStore } from "../stores/tools";
import { useTranscriptFocusStore } from "../stores/transcript-focus";
import { useUiStore } from "../stores/ui";
import {
	clearPendingSlashCommand,
	hydrateSession,
	hydrateTabSession,
	recordPendingSlashCommand,
	useRpcEvents,
} from "./use-rpc-events";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");

const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
// Node's own CustomEvent cannot be dispatched through linkedom's window.
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const elementPrototype = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof elementPrototype.scrollIntoView !== "function") elementPrototype.scrollIntoView = () => {};

interface TestElement {
	textContent: string | null;
	remove: () => void;
	appendChild: (child: TestElement) => void;
}

function success(data: unknown): RpcResponse {
	return { type: "response", command: "test", success: true, data };
}

type BatchHandler = (events: AgentSessionEvent[]) => void;
type CommandOutputHandler = (frame: CommandOutputFrame) => void;
type PromptResultHandler = (frame: PromptResultFrame) => void;
type ModelCatalogUpdateHandler = (frame: ModelCatalogUpdateFrame) => void;

interface MockOmp {
	tabs: {
		setActive: Mock<(tabId: string) => Promise<boolean>>;
	};
	rpc: {
		getState: Mock<() => Promise<RpcResponse>>;
		getTranscript: Mock<() => Promise<RpcResponse>>;
		getSubagents: Mock<() => Promise<RpcResponse>>;
		getGoal: Mock<() => Promise<RpcResponse>>;
		getLoopMode: Mock<() => Promise<RpcResponse>>;
		getVibeMode: Mock<() => Promise<RpcResponse>>;
		getQueue: Mock<() => Promise<RpcResponse>>;
		getSettings: Mock<(keys: string[]) => Promise<RpcResponse>>;
		setSubagentSubscription: Mock<(level: string) => Promise<RpcResponse>>;
	};
	events: {
		onBatch: Mock<(callback: BatchHandler) => () => void>;
		onSidecarStatus: Mock<() => () => void>;
		onSubagentFrame: Mock<() => () => void>;
		onModelCatalogUpdate: Mock<(callback: ModelCatalogUpdateHandler) => () => void>;
		onConfigUpdate: Mock<() => () => void>;
		onExtensionUi: Mock<() => () => void>;
		onPromptResult: Mock<(callback: PromptResultHandler) => () => void>;
		onCommandOutput: Mock<(callback: CommandOutputHandler) => () => void>;
		onSessionInfoUpdate: Mock<(callback: (frame: SessionInfoUpdateFrame) => void) => () => void>;
		onExtensionError: Mock<(callback: (frame: ExtensionErrorFrame) => void) => () => void>;
	};
	sidecar: { getStatus: Mock<() => Promise<unknown>> };
	sessions: { consumePendingOpen: Mock<() => Promise<unknown>> };
	system: { notify: Mock<(title: string, body: string) => void> };
	prefs: {
		get: Mock<(key: string) => Promise<unknown>>;
		set: Mock<(key: string, value: unknown) => Promise<void>>;
	};
}

function installMockOmp(): {
	omp: MockOmp;
	emitBatch: BatchHandler;
	emitCommandOutput: CommandOutputHandler;
	emitPromptResult: PromptResultHandler;
	emitModelCatalogUpdate: ModelCatalogUpdateHandler;
} {
	let batchHandler: BatchHandler = () => {};
	let commandOutputHandler: CommandOutputHandler = () => {};
	let promptResultHandler: PromptResultHandler = () => {};
	let modelCatalogUpdateHandler: ModelCatalogUpdateHandler = () => {};
	// Mirror the real server: get_state reports isStreaming=true mid-run, and
	// agent_start triggers refreshSessionState — a static mock would overwrite
	// the event-set flag with stale state and test a race production never has.
	let mockStreaming = false;
	const omp: MockOmp = {
		tabs: { setActive: vi.fn(async () => true) },
		rpc: {
			getState: vi.fn(async () =>
				success({
					sessionId: "s1",
					sessionName: null,
					sessionFile: null,
					cwd: "/tmp",
					isStreaming: mockStreaming,
					isCompacting: false,
					contextUsage: null,
					messageCount: 0,
					queuedMessageCount: 0,
					planModeEnabled: false,
					todoPhases: [],
				}),
			),
			getTranscript: vi.fn(async () => success({ messages: [] })),
			getSubagents: vi.fn(async () => success({ subagents: [] })),
			getGoal: vi.fn(async () => success({ enabled: false })),
			getLoopMode: vi.fn(async () => success({ enabled: false, state: "off" })),
			getVibeMode: vi.fn(async () => success({ enabled: false })),
			getQueue: vi.fn(async () => success({ steering: [], followUp: [] })),
			getSettings: vi.fn(async () => success({ values: {} })),
			setSubagentSubscription: vi.fn(async () => success({})),
		},
		events: {
			onBatch: vi.fn((callback: BatchHandler) => {
				batchHandler = callback;
				return () => {};
			}),
			onSidecarStatus: vi.fn(() => () => {}),
			onSubagentFrame: vi.fn(() => () => {}),
			onModelCatalogUpdate: vi.fn((callback: ModelCatalogUpdateHandler) => {
				modelCatalogUpdateHandler = callback;
				return () => {};
			}),
			onConfigUpdate: vi.fn(() => () => {}),
			onExtensionUi: vi.fn(() => () => {}),
			onPromptResult: vi.fn((callback: PromptResultHandler) => {
				promptResultHandler = callback;
				return () => {};
			}),
			onCommandOutput: vi.fn((callback: CommandOutputHandler) => {
				commandOutputHandler = callback;
				return () => {};
			}),
			onSessionInfoUpdate: vi.fn(() => () => {}),
			onExtensionError: vi.fn(() => () => {}),
		},
		sidecar: { getStatus: vi.fn(async () => ({ status: "ready", cwd: "/tmp" })) },
		// Boot pulls the pending "open in new window" session before hydrating;
		// null = none pending (the plain-attach path this suite drives).
		sessions: { consumePendingOpen: vi.fn(async () => null) },
		system: { notify: vi.fn() },
		prefs: {
			get: vi.fn(async () => null),
			set: vi.fn(async () => {}),
		},
	};
	const ompWindow = window as unknown as { omp: MockOmp };
	ompWindow.omp = omp;
	const emitBatch: BatchHandler = events => {
		for (const event of events) {
			if (event.type === "agent_start") mockStreaming = true;
			if (event.type === "agent_end") mockStreaming = false;
		}
		batchHandler(events);
	};
	return {
		omp,
		emitBatch,
		emitCommandOutput: frame => commandOutputHandler(frame),
		emitPromptResult: frame => promptResultHandler(frame),
		emitModelCatalogUpdate: frame => modelCatalogUpdateHandler(frame),
	};
}

type TabBatchHandler = (events: AgentSessionEvent[], tabId: string) => void;
type TabSidecarStatusHandler = (payload: IpcSidecarStatusPayload, tabId: string) => void;
type TabCommandOutputHandler = (frame: CommandOutputFrame, tabId: string) => void;
type TabSessionInfoHandler = (frame: SessionInfoUpdateFrame, tabId: string) => void;
type TabBtwHandler = (frame: RpcBtwFrame, tabId: string) => void;
type TabPromptResultHandler = (frame: PromptResultFrame, tabId: string) => void;
type TabSubagentHandler = (frame: SubagentFrame, tabId: string) => void;

/**
 * Tab-routed variant of the legacy harness above: the modern preload exposes
 * onTabBatch/onTabSidecarStatus envelopes and rpc.commandForTab, so events
 * arrive stamped with their originating tab.
 */
function installTabRoutedMockOmp(): {
	emitTabBatch: TabBatchHandler;
	emitTabStatus: TabSidecarStatusHandler;
	emitTabCommandOutput: TabCommandOutputHandler;
	emitTabSessionInfo: TabSessionInfoHandler;
	emitTabBtwFrame: TabBtwHandler;
	emitTabPromptResult: TabPromptResultHandler;
	emitTabSubagentFrame: TabSubagentHandler;
	notify: Mock<(title: string, body: string) => void>;
	commandForTab: Mock<(tabId: string, command: RpcCommand) => Promise<RpcResponse>>;
} {
	let tabBatchHandler: TabBatchHandler = () => {};
	let tabStatusHandler: TabSidecarStatusHandler = () => {};
	let tabCommandOutputHandler: TabCommandOutputHandler = () => {};
	let tabSessionInfoHandler: TabSessionInfoHandler = () => {};
	let tabBtwHandler: TabBtwHandler = () => {};
	let tabPromptResultHandler: TabPromptResultHandler = () => {};
	let tabSubagentHandler: TabSubagentHandler = () => {};
	const commandForTab = vi.fn(async (_tabId: string, command: RpcCommand): Promise<RpcResponse> => {
		switch (command.type) {
			case "get_state":
				return success({
					sessionId: "s1",
					sessionName: null,
					sessionFile: null,
					cwd: "/tmp",
					isStreaming: false,
					isCompacting: false,
					contextUsage: null,
					messageCount: 0,
					queuedMessageCount: 0,
					planModeEnabled: false,
					todoPhases: [],
				});
			case "get_transcript":
				return success({ messages: [] });
			case "get_subagents":
				return success({ subagents: [] });
			case "get_goal":
				return success({ enabled: false });
			case "get_loop_mode":
				return success({ enabled: false, state: "off" });
			case "get_vibe_mode":
				return success({ enabled: false });
			case "get_queue":
				return success({ steering: [], followUp: [] });
			case "get_settings":
				return success({ values: {} });
			default:
				return success({});
		}
	});
	const noopSub = vi.fn(() => () => {});
	const notify = vi.fn();
	const omp = {
		tabs: {
			list: vi.fn(async () => []),
			close: vi.fn(async () => true),
			setActive: vi.fn(async () => true),
			setView: vi.fn(async () => true),
		},
		rpc: {
			commandForTab,
			getState: vi.fn(async () => success({})),
		},
		events: {
			onTabBatch: vi.fn((callback: TabBatchHandler) => {
				tabBatchHandler = callback;
				return () => {};
			}),
			onTabSidecarStatus: vi.fn((callback: TabSidecarStatusHandler) => {
				tabStatusHandler = callback;
				return () => {};
			}),
			onTabSubagentFrame: vi.fn((callback: TabSubagentHandler) => {
				tabSubagentHandler = callback;
				return () => {};
			}),
			onTabModelCatalogUpdate: noopSub,
			onTabConfigUpdate: noopSub,
			onExtensionUi: noopSub,
			onTabPromptResult: vi.fn((callback: TabPromptResultHandler) => {
				tabPromptResultHandler = callback;
				return () => {};
			}),
			onTabCommandOutput: vi.fn((callback: TabCommandOutputHandler) => {
				tabCommandOutputHandler = callback;
				return () => {};
			}),
			onTabSessionInfoUpdate: vi.fn((callback: TabSessionInfoHandler) => {
				tabSessionInfoHandler = callback;
				return () => {};
			}),
			onTabBtwFrame: vi.fn((callback: TabBtwHandler) => {
				tabBtwHandler = callback;
				return () => {};
			}),
			onTabExtensionError: noopSub,
		},
		sidecar: { getStatus: vi.fn(async () => ({ status: "ready", cwd: "/tmp" })) },
		sessions: { consumePendingOpen: vi.fn(async () => null) },
		system: { notify },
		prefs: { get: vi.fn(async () => null), set: vi.fn(async () => {}) },
	};
	(window as unknown as { omp: typeof omp }).omp = omp;
	return {
		emitTabBatch: (events, tabId) => tabBatchHandler(events, tabId),
		emitTabStatus: (payload, tabId) => tabStatusHandler(payload, tabId),
		emitTabCommandOutput: (frame, tabId) => tabCommandOutputHandler(frame, tabId),
		emitTabSessionInfo: (frame, tabId) => tabSessionInfoHandler(frame, tabId),
		emitTabBtwFrame: (frame, tabId) => tabBtwHandler(frame, tabId),
		emitTabPromptResult: (frame, tabId) => tabPromptResultHandler(frame, tabId),
		emitTabSubagentFrame: (frame, tabId) => tabSubagentHandler(frame, tabId),
		notify,
		commandForTab,
	};
}

let container: TestElement;
let root: Root;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
	await flush();
}

/** Renders the hook under test with no visible chrome of its own. */
function RpcEventsProbe({ heartbeatMs }: { heartbeatMs?: number } = {}) {
	useRpcEvents(heartbeatMs);
	return null;
}

it("does not let a delayed startup snapshot clear the task selected after the request", async () => {
	installTabRoutedMockOmp();
	const status = Promise.withResolvers<IpcSidecarStatusPayload>();
	vi.spyOn(window.omp.sidecar, "getStatus").mockReturnValue(status.promise);
	useTabsStore.setState({
		tabs: [
			{ id: "t0", kind: "agent", cwd: "/alpha", status: "ready", unreadDone: false },
			{ id: "t1", kind: "agent", cwd: "/beta", status: "ready", unreadDone: false },
		],
		activeTabId: "t0",
	});
	ensureTabRuntime("t0");
	ensureTabRuntime("t1");
	setFocusedSessionRuntime("t0");
	await mount(<RpcEventsProbe />);
	const other = sessionRuntimeStore<MessagesStore>("t1", "messages")!;
	other.getState().appendMessage({ role: "user", content: "Task B history", timestamp: 1 });
	useTabsStore.setState({ activeTabId: "t1" });
	setFocusedSessionRuntime("t1");
	status.resolve({ status: "starting", cwd: "/alpha" });
	await flush();
	expect(other.getState().messages).toMatchObject([{ content: "Task B history" }]);
});

it("does not roll a ready task back to starting when its older startup snapshot resolves", async () => {
	const { emitTabStatus } = installTabRoutedMockOmp();
	const status = Promise.withResolvers<IpcSidecarStatusPayload>();
	vi.spyOn(window.omp.sidecar, "getStatus").mockReturnValue(status.promise);
	useTabsStore.setState({
		tabs: [{ id: "t0", kind: "agent", cwd: "/alpha", status: "starting", unreadDone: false }],
		activeTabId: "t0",
	});
	ensureTabRuntime("t0");
	setFocusedSessionRuntime("t0");
	await mount(<RpcEventsProbe />);
	emitTabStatus({ status: "ready", cwd: "/alpha" }, "t0");
	await flush();
	const messages = sessionRuntimeStore<MessagesStore>("t0", "messages")!;
	messages.getState().appendMessage({ role: "user", content: "History loaded after ready", timestamp: 1 });
	status.resolve({ status: "starting", cwd: "/alpha" });
	await flush();
	expect(sessionRuntimeStore<SessionStore>("t0", "session")?.getState().status).toBe("ready");
	expect(messages.getState().messages).toMatchObject([{ content: "History loaded after ready" }]);
});

const assistantMessage: AgentMessage = { role: "assistant", content: [], timestamp: Date.now() };

afterEach(async () => {
	if (root) {
		await act(async () => {
			root.unmount();
		});
	}
	container?.remove();
	useTabsStore.getState().reset();
	useSessionStore.getState().reset();
	useMessagesStore.getState().reset();
	useModelStore.getState().reset();
	useToolsStore.getState().reset();
	useTodoStore.getState().reset();
	useSettingsStore.getState().reset();
	useSubagentsStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("useRpcEvents thinking selection sync", () => {
	it("replaces a stale auto selector when an explicit level event omits configured", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		useModelStore.setState({ thinkingLevel: "low", thinkingConfigured: "auto" });

		await act(async () => {
			emitBatch([{ type: "thinking_level_changed", thinkingLevel: "high" }]);
		});

		expect(useModelStore.getState().thinkingLevel).toBe("high");
		expect(useModelStore.getState().thinkingConfigured).toBe("high");
	});

	it("keeps auto selected while updating its effective resolved level", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		useModelStore.setState({ thinkingLevel: "medium", thinkingConfigured: "medium" });

		await act(async () => {
			emitBatch([{ type: "thinking_level_changed", thinkingLevel: "xhigh", configured: "auto" }]);
		});

		expect(useModelStore.getState().thinkingLevel).toBe("xhigh");
		expect(useModelStore.getState().thinkingConfigured).toBe("auto");
	});
});

describe("useRpcEvents model switch sync", () => {
	it("recovers the default model and its reasoning levels after the first state read fails", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		const tabId = "t-model-recover";
		seedReadyTab(tabId);
		const original = commandForTab.getMockImplementation()!;
		let first = true;
		commandForTab.mockImplementation(async (target, command) => {
			if (command.type !== "get_state") return original(target, command);
			if (first) {
				first = false;
				throw new Error("initial state unavailable");
			}
			return settledState({ model: { provider: "fixture", id: "default" }, availableThinkingLevels: ["high"] });
		});
		await hydrateTabSession(tabId);
		await flush();
		expect(sessionRuntimeStore<ModelStore>(tabId, "model")?.getState()).toMatchObject({
			model: { provider: "fixture", id: "default" },
			availableThinkingLevels: ["high"],
		});
	});

	it("lands a model switch whose get_state races a trailing event from the same batch", async () => {
		const { emitTabBatch, commandForTab } = installTabRoutedMockOmp();
		useTabsStore.setState({
			tabs: [{ kind: "agent", id: "t-model", cwd: "/alpha", status: "ready", unreadDone: false }],
			activeTabId: "t-model",
		});
		ensureTabRuntime("t-model");
		setFocusedSessionRuntime("t-model");
		await mount(<RpcEventsProbe />);
		await flush();

		const session = sessionRuntimeStore<SessionStore>("t-model", "session")!;
		const model = sessionRuntimeStore<ModelStore>("t-model", "model")!;
		session.getState().reset();
		model.getState().reset();
		session.setState({ sessionId: "s1", isStreaming: true });
		model.setState({ model: { provider: "old", id: "m-old" } });

		// Hold get_state open until the batch has been fully reduced, matching the
		// real 32ms batch where model_changed is followed by the switch's own
		// thinking_level_changed / tool-reconciliation notice frames.
		const state = Promise.withResolvers<RpcResponse>();
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation((tabId, command) =>
			command.type === "get_state" ? state.promise : original(tabId, command),
		);
		await act(async () => {
			emitTabBatch(
				[
					{ type: "model_changed" },
					{ type: "thinking_level_changed", thinkingLevel: "high" },
					{ type: "notice", level: "info", message: "vision mounted", source: "vision" },
				],
				"t-model",
			);
		});
		state.resolve(
			success({
				sessionId: "s1",
				sessionName: null,
				sessionFile: null,
				cwd: "/tmp",
				model: { provider: "new", id: "m-new" },
				thinkingLevel: "high",
				availableThinkingLevels: ["high"],
				isStreaming: false,
				isCompacting: false,
				contextUsage: { tokens: 100, contextWindow: 2000, percent: 5 },
				messageCount: 0,
				queuedMessageCount: 0,
				planModeEnabled: false,
				todoPhases: [],
			}),
		);
		await flush();

		// The switch itself must survive the event churn that used to invalidate
		// the whole snapshot, and the new context window comes with it.
		expect(model.getState().model).toMatchObject({ provider: "new", id: "m-new" });
		expect(model.getState().thinkingLevel).toBe("high");
		expect(session.getState().contextUsage).toMatchObject({ contextWindow: 2000 });
		// A model-scoped refresh owns the model slice only: the mid-run streaming
		// flag belongs to agent_start/agent_end, not to this snapshot.
		expect(session.getState().isStreaming).toBe(true);
	});
});

function settledState(overrides: Record<string, unknown>): RpcResponse {
	return success({
		sessionId: "s1",
		sessionName: null,
		sessionFile: null,
		cwd: "/tmp",
		isStreaming: false,
		isCompacting: false,
		messageCount: 4,
		queuedMessageCount: 0,
		planModeEnabled: false,
		todoPhases: [],
		...overrides,
	});
}

function seedReadyTab(tabId: string) {
	useTabsStore.setState({
		tabs: [{ kind: "agent", id: tabId, cwd: "/alpha", status: "ready", unreadDone: false }],
		activeTabId: tabId,
	});
	ensureTabRuntime(tabId);
	setFocusedSessionRuntime(tabId);
	const session = sessionRuntimeStore<SessionStore>(tabId, "session")!;
	session.getState().reset();
	session.setState({ sessionId: "s1", status: "ready" });
	return session;
}

describe("useRpcEvents sidebar browsing (gui#29)", () => {
	it("a turn whose start and end arrive in one batch makes a browsed tab one the user works in", async () => {
		const { emitTabBatch } = installTabRoutedMockOmp();
		seedReadyTab("t-browse");
		useTabsStore.getState().setBrowsing("t-browse", true);
		await mount(<RpcEventsProbe />);

		// Main reports no running status for such a turn: the batch is all the renderer sees.
		await act(async () => {
			emitTabBatch(
				[{ type: "agent_start" }, { type: "agent_end", messages: [] }] as AgentSessionEvent[],
				"t-browse",
			);
		});

		expect(useTabsStore.getState().tabs.find(tab => tab.id === "t-browse")?.browsing).toBeFalsy();
	});
});

describe("useRpcEvents composer predictions (omp 19)", () => {
	const predictionRequests = (commandForTab: Mock<(tabId: string, command: RpcCommand) => Promise<RpcResponse>>) =>
		commandForTab.mock.calls.filter(([, command]) => command.type === "composer_prediction_request").length;

	it("asks for a prediction after a run that ended with a reply, never after an error or a stop", async () => {
		const { emitTabBatch, commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-pred");
		await mount(<RpcEventsProbe />);

		const reply = (stopReason: string) =>
			[
				{ type: "agent_start" },
				{ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason, timestamp: 1 }] },
			] as AgentSessionEvent[];
		await act(async () => emitTabBatch(reply("error"), "t-pred"));
		await act(async () => emitTabBatch(reply("aborted"), "t-pred"));
		expect(predictionRequests(commandForTab)).toBe(0);

		await act(async () => emitTabBatch(reply("stop"), "t-pred"));
		expect(predictionRequests(commandForTab)).toBe(1);

		// The user starts the next run before the guess arrives: the request is cancelled, not left billing.
		await act(async () => emitTabBatch([{ type: "agent_start" }] as AgentSessionEvent[], "t-pred"));
		expect(commandForTab).toHaveBeenCalledWith(
			"t-pred",
			expect.objectContaining({ type: "composer_prediction_feedback", action: "dismissed" }),
			undefined,
		);

		// A draft in progress is the user's own next message: no billed guess for it.
		sessionRuntimeStore<ComposerStore>("t-pred", "composer")!.getState().setDraft("my own words");
		await act(async () => emitTabBatch(reply("stop"), "t-pred"));
		expect(predictionRequests(commandForTab)).toBe(1);
	});

	it("shows the arriving prediction and withdraws it, telling the sidecar, when the next run starts", async () => {
		const { emitTabBatch, commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-pred");
		await mount(<RpcEventsProbe />);
		const composer = sessionRuntimeStore<ComposerStore>("t-pred", "composer")!;

		await act(async () =>
			emitTabBatch([{ type: "composer_prediction", choices: ["run the tests"] }] as AgentSessionEvent[], "t-pred"),
		);
		expect(composer.getState().predictions).toEqual(["run the tests"]);

		await act(async () => emitTabBatch([{ type: "agent_start" }] as AgentSessionEvent[], "t-pred"));
		expect(composer.getState().predictions).toEqual([]);
		expect(commandForTab).toHaveBeenCalledWith(
			"t-pred",
			expect.objectContaining({ type: "composer_prediction_feedback", action: "dismissed" }),
			undefined,
		);
	});
});

describe("useRpcEvents context usage sync", () => {
	it("lands the turn's usage reading from a get_state that raced a trailing event", async () => {
		const { emitTabBatch, commandForTab } = installTabRoutedMockOmp();
		const session = seedReadyTab("t-usage");
		session.setState({ contextUsage: { tokens: 40, contextWindow: 2000, percent: 2 } });
		await mount(<RpcEventsProbe />);
		// Drain the boot hydration's command chain first: a get_state still in
		// flight would be caught by the interceptor below and apply the same
		// snapshot through the unguarded hydrate path, hiding the race.
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 60);
			await promise;
		});
		session.setState({ contextUsage: { tokens: 40, contextWindow: 2000, percent: 2 } });

		// Hold get_state open until the batch has been fully reduced: agent_end
		// queues the refresh, then the notice behind it moves eventVersion.
		const state = Promise.withResolvers<RpcResponse>();
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation((id, command) =>
			command.type === "get_state" ? state.promise : original(id, command),
		);
		await act(async () => {
			emitTabBatch(
				[{ type: "agent_end" }, { type: "notice", level: "info", message: "task finished", source: "task" }],
				"t-usage",
			);
		});
		state.resolve(settledState({ contextUsage: { tokens: 1200, contextWindow: 2000, percent: 60 } }));
		await flush();

		// The trailing event invalidates the snapshot for everything an event
		// carries — usage has no event carrier, so the turn's reading must land.
		expect(session.getState().contextUsage).toMatchObject({ tokens: 1200, percent: 60 });
	});

	it("refreshes the usage ring from the liveness probe while the session idles", async () => {
		const { emitTabStatus } = installTabRoutedMockOmp();
		const session = seedReadyTab("t-idle");
		await mount(<RpcEventsProbe heartbeatMs={25} />);
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-idle");
		await flush();
		session.setState({ contextUsage: null });

		const getState = vi
			.spyOn(window.omp.rpc, "getState")
			.mockResolvedValue(settledState({ contextUsage: { tokens: 900, contextWindow: 1000, percent: 90 } }));
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 80);
			await promise;
		});

		// The probe is already paid for (it tokenises the context to answer at
		// all); a session that only idles between turns had no other way to land
		// a snapshot, so its ring stayed on the number from the last turn.
		expect(getState).toHaveBeenCalled();
		expect(session.getState().contextUsage).toMatchObject({ tokens: 900 });
		expect(session.getState().statsPulse).toBeGreaterThan(0);
	});
});

describe("useRpcEvents stale run repair", () => {
	it("settles a tab whose run ended unseen once the liveness probe reports it idle", async () => {
		const { emitTabStatus, commandForTab } = installTabRoutedMockOmp();
		const session = seedReadyTab("t-stuck");
		// The switch-back hydrate times out (sidecars busy elsewhere), so the
		// tab keeps what it showed when it was parked mid-run.
		const original = commandForTab.getMockImplementation()!;
		let hydrateFails = true;
		commandForTab.mockImplementation((id, command) =>
			command.type === "get_state" && hydrateFails
				? Promise.resolve({ type: "response", command: "get_state", success: false, error: "timed out" })
				: original(id, command),
		);
		await mount(<RpcEventsProbe heartbeatMs={25} />);
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-stuck");
		await flush();
		session.setState({ isStreaming: true, awaitingModelSince: 1 });

		// The run finished while the tab was parked; no event will ever say so.
		hydrateFails = false;
		vi.spyOn(window.omp.rpc, "getState").mockResolvedValue(settledState({}));
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 80);
			await promise;
		});

		expect(session.getState().isStreaming).toBe(false);
		expect(session.getState().awaitingModelSince).toBeNull();
	});

	it("drops a maintenance row whose auto_compaction_end never arrived once the probe reports idle", async () => {
		const { emitTabStatus } = installTabRoutedMockOmp();
		const session = seedReadyTab("t-compact");
		await mount(<RpcEventsProbe heartbeatMs={25} />);
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-compact");
		await flush();

		// auto_compaction_start landed, but its end was dropped (session switch / parked tab).
		session.setState({ isCompacting: true, compactionInfo: { reason: "overflow", action: "compact" } });

		vi.spyOn(window.omp.rpc, "getState").mockResolvedValue(settledState({}));
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 80);
			await promise;
		});

		expect(session.getState().isCompacting).toBe(false);
		expect(session.getState().compactionInfo).toBeNull();
	});
});

describe("Core 19 session maintenance events", () => {
	it("tracks a background handoff without interrupting the active response", async () => {
		const { emitTabBatch } = installTabRoutedMockOmp();
		const session = seedReadyTab("handoff-tab");
		await mount(<RpcEventsProbe />);
		await act(async () => {
			emitTabBatch([{ type: "agent_start" }, { type: "manual_compaction_start", mode: "handoff" }], "handoff-tab");
		});
		expect(session.getState()).toMatchObject({
			isStreaming: true,
			isCompacting: false,
			isBackgroundCompacting: true,
			manualMaintenance: { kind: "handoff" },
		});

		await act(async () => {
			emitTabBatch([{ type: "manual_compaction_end", aborted: true }], "handoff-tab");
		});
		expect(session.getState()).toMatchObject({
			isStreaming: true,
			isCompacting: false,
			isBackgroundCompacting: false,
			manualMaintenance: null,
		});
	});

	it("preserves an overlapping automatic compaction when a handoff ends", async () => {
		const { emitTabBatch } = installTabRoutedMockOmp();
		const session = seedReadyTab("handoff-tab");
		await mount(<RpcEventsProbe />);
		await act(async () => {
			emitTabBatch(
				[
					{ type: "manual_compaction_start", mode: "handoff" },
					{ type: "auto_compaction_start", reason: "overflow", action: "context-full" },
					{ type: "manual_compaction_end", aborted: true },
				],
				"handoff-tab",
			);
		});
		expect(session.getState()).toMatchObject({
			isCompacting: true,
			isBackgroundCompacting: false,
			manualMaintenance: null,
		});
	});

	it("records the cache refresh outcome and cost in the owning tab", async () => {
		const { emitTabBatch } = installTabRoutedMockOmp();
		const session = seedReadyTab("cache-tab");
		await mount(<RpcEventsProbe />);
		const cache = { phase: "idle", method: "prewarm", provider: "anthropic", model: "claude" } as const;
		await act(async () => {
			emitTabBatch([{ type: "cache_warming_start", ...cache }], "cache-tab");
		});
		expect(session.getState().cacheWarming).toEqual(cache);
		await act(async () => {
			emitTabBatch(
				[{ type: "cache_warming_end", ...cache, outcome: "hit", usage: { cost: { total: 0.004 } } }],
				"cache-tab",
			);
		});
		expect(session.getState().cacheWarming).toEqual({ ...cache, outcome: "hit", cost: 0.004 });
	});
});

describe("useRpcEvents awaiting-model marker", () => {
	it("arms on agent/turn start and clears when the assistant message finalizes", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);

		expect(useSessionStore.getState().awaitingModelSince).toBeNull();

		await act(async () => {
			emitBatch([{ type: "agent_start", sessionId: "s1" }]);
		});
		expect(useSessionStore.getState().isStreaming).toBe(true);
		const armedAt = useSessionStore.getState().awaitingModelSince;
		expect(typeof armedAt).toBe("number");

		// The empty-shell phase keeps the marker: message_start fires before
		// the first token, and the status row must survive it.
		await act(async () => {
			emitBatch([{ type: "message_start", message: assistantMessage }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		await act(async () => {
			emitBatch([{ type: "message_end", message: assistantMessage }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).toBeNull();
	});

	it("re-arms per turn and clears on turn_end and agent_end", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitBatch([{ type: "agent_start", sessionId: "s1" }, { type: "turn_start" }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		// Tool execution window: running tool cards carry the activity signal.
		await act(async () => {
			emitBatch([{ type: "turn_end" }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).toBeNull();
		expect(useSessionStore.getState().isStreaming).toBe(true);

		await act(async () => {
			emitBatch([{ type: "turn_start" }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		await act(async () => {
			emitBatch([{ type: "agent_end", messages: [], isTerminal: false }]);
		});
		expect(useSessionStore.getState().isStreaming).toBe(false);
		expect(useSessionStore.getState().awaitingModelSince).toBeNull();
	});

	it("drives the retry row state and re-arms the model wait on success", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitBatch([{ type: "agent_start", sessionId: "s1" }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		// Retry delay window: not a model wait — the inline retry row owns the chat.
		await act(async () => {
			emitBatch([
				{ type: "auto_retry_start", attempt: 2, maxAttempts: 5, delayMs: 9000, errorMessage: "stream stalled" },
			]);
		});
		const retryInfo = useSessionStore.getState().retryInfo;
		expect(retryInfo?.attempt).toBe(2);
		expect(retryInfo?.maxAttempts).toBe(5);
		expect(retryInfo?.delayMs).toBe(9000);
		expect(useSessionStore.getState().awaitingModelSince).toBeNull();

		// Mirror of the TUI's #ensureWorkingLoaderWhileStreaming: a succeeded
		// retry re-arms the wait for the re-dispatched turn's first content.
		await act(async () => {
			emitBatch([{ type: "auto_retry_end", success: true, attempt: 2 }]);
		});
		expect(useSessionStore.getState().retryInfo).toBeNull();
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		await act(async () => {
			emitBatch([{ type: "agent_end", messages: [], isTerminal: false }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).toBeNull();
	});

	it("keeps a long quota wait visible after its notification expires", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const { emitBatch } = installMockOmp();
			await mount(
				<>
					<RpcEventsProbe />
					<TurnStatusRow />
				</>,
			);
			const delayMs = 2 * 24 * 60 * 60 * 1000;
			await act(async () => {
				emitBatch([
					{
						type: "auto_retry_start",
						attempt: 1,
						maxAttempts: 3,
						delayMs,
						errorMessage: "Weekly quota exhausted",
					},
				]);
			});
			expect(document.body.textContent).toContain(formatClock(now + delayMs));
			expect(document.body.textContent).not.toContain("172800s");
			const notification = useToastStore.getState().toasts.find(item => item.message.includes("Weekly quota"));
			expect(notification?.expiresAt).toBeLessThan(now + 60_000);
			await act(async () => {
				clock.mockReturnValue(now + 60_000);
				useToastStore.getState().pruneExpired();
				clock.mockReturnValue(now + 61_000);
				useToastStore.getState().pruneExpired();
			});
			expect(useToastStore.getState().toasts.some(item => item.id === notification?.id)).toBe(false);
			expect(useSessionStore.getState().retryInfo?.delayMs).toBe(delayMs);
			expect(document.body.textContent).toContain("Weekly quota exhausted");
		} finally {
			clock.mockRestore();
		}
	});

	it("drives the compaction row state across the maintenance window", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitBatch([{ type: "auto_compaction_start", reason: "overflow", action: "compact" }]);
		});
		expect(useSessionStore.getState().isCompacting).toBe(true);
		expect(useSessionStore.getState().compactionInfo).toEqual({ reason: "overflow", action: "compact" });

		await act(async () => {
			emitBatch([
				{ type: "auto_compaction_end", action: "compact", result: null, aborted: false, willRetry: false },
			]);
		});
		expect(useSessionStore.getState().isCompacting).toBe(false);
		expect(useSessionStore.getState().compactionInfo).toBeNull();
	});

	it("keeps the marker through the user-prompt echo, clearing only on assistant message_end", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);

		// Wire order per agent-loop: turn_start → user echo (message_start/end)
		// → model wait → assistant stream → assistant message_end. Neither the
		// echo nor the assistant's empty-shell message_start may clear the row.
		await act(async () => {
			emitBatch([
				{ type: "agent_start", sessionId: "s1" },
				{ type: "turn_start" },
				{ type: "message_start", message: { role: "user", content: [], timestamp: Date.now() } },
				{ type: "message_end", message: { role: "user", content: [], timestamp: Date.now() } },
			]);
		});
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		await act(async () => {
			emitBatch([{ type: "message_start", message: assistantMessage }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();

		await act(async () => {
			emitBatch([{ type: "message_end", message: assistantMessage }]);
		});
		expect(useSessionStore.getState().awaitingModelSince).toBeNull();
	});

	it("arms the marker when attaching to an already-streaming session", async () => {
		const { omp } = installMockOmp();
		// Server reports a run already in flight at attach time — agent_start
		// was missed, so hydration must re-arm the status row (TUI guest-attach
		// parity).
		omp.rpc.getState.mockImplementation(async () =>
			success({
				sessionId: "s1",
				sessionName: null,
				sessionFile: null,
				cwd: "/tmp",
				isStreaming: true,
				isCompacting: false,
				contextUsage: null,
				messageCount: 3,
				queuedMessageCount: 0,
				planModeEnabled: false,
				todoPhases: [],
			}),
		);
		await mount(<RpcEventsProbe />);
		await flush();
		expect(useSessionStore.getState().isStreaming).toBe(true);
		expect(useSessionStore.getState().awaitingModelSince).not.toBeNull();
	});
});

describe("useRpcEvents advisor wait", () => {
	it("shows a run parked on its advisors, and never outlives the review or the run", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		await act(async () => {
			emitBatch([
				{ type: "agent_start", sessionId: "s1" },
				{ type: "turn_start" },
				{ type: "turn_end" },
				{ type: "advisor_catchup_start", advisors: ["Ada"] },
			]);
		});
		expect(useSessionStore.getState().advisorWait).toMatchObject({ advisors: ["Ada"] });

		await act(async () => emitBatch([{ type: "advisor_catchup_end" }]));
		expect(useSessionStore.getState().advisorWait).toBeNull();

		// Stopping the run can end it before the review reports back.
		await act(async () => {
			emitBatch([
				{ type: "advisor_catchup_start", advisors: [] },
				{ type: "agent_end", messages: [] },
			]);
		});
		expect(useSessionStore.getState().advisorWait).toBeNull();
	});
});

describe("useRpcEvents todo lifecycle", () => {
	it("archives a todo tool result immediately without waiting for agent_end", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		await flush();
		const pending: TodoPhase[] = [{ name: "Build", tasks: [{ content: "scaffold", status: "pending" }] }];

		await act(async () => {
			emitBatch([
				{
					type: "tool_execution_end",
					toolCallId: "todo-1",
					toolName: "todo",
					result: {
						content: [{ type: "text", text: "Todo list updated" }],
						details: { op: "init", phases: pending, storage: "session" },
					},
					isError: false,
				},
			]);
		});

		const state = useTodoStore.getState();
		expect(state.phases[0]?.tasks[0]?.status).toBe("pending");
		expect(state.history).toHaveLength(1);
		expect(state.history[0]?.phases).toEqual(pending);
	});

	it("keeps one completed snapshot when automatic cleanup clears the live todos", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		useTodoStore.getState().reset();
		const pending: TodoPhase[] = [{ name: "Build", tasks: [{ content: "scaffold", status: "pending" }] }];
		const completed: TodoPhase[] = [{ name: "Build", tasks: [{ content: "scaffold", status: "completed" }] }];
		useTodoStore.getState().setPhases(pending);
		useTodoStore.getState().showReminder(completed[0]!.tasks);
		useTodoStore.getState().setPhases(completed);

		await act(async () => {
			emitBatch([{ type: "todo_auto_clear" }]);
		});

		const state = useTodoStore.getState();
		expect(state.phases).toEqual([]);
		expect(state.reminderVisible).toBe(false);
		expect(state.reminderTodos).toEqual([]);
		expect(state.history).toHaveLength(1);
		expect(state.history[0]?.phases[0]?.tasks[0]?.status).toBe("completed");
	});
});

describe("useRpcEvents non-transcript frames", () => {
	it("surfaces text-mode slash-command output as a local custom message", async () => {
		const { emitCommandOutput } = installMockOmp();
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitCommandOutput({ type: "command_output", text: "Enabled models: gpt-5.6" });
		});

		expect(useMessagesStore.getState().messages).toContainEqual(
			expect.objectContaining({
				role: "custom",
				customType: "command",
				content: [{ type: "text", text: "Enabled models: gpt-5.6" }],
			}),
		);
	});

	it("keeps slash-command output visible across the hydrate that follows the builtin prompt", async () => {
		const { omp, emitCommandOutput } = installMockOmp();
		await mount(<RpcEventsProbe />);
		const committed: AgentMessage = { role: "user", content: "earlier turn", timestamp: 1, entryId: "e1" };
		omp.rpc.getTranscript.mockResolvedValue(success({ messages: [committed] }));
		await hydrateSession();

		await act(async () => {
			emitCommandOutput({ type: "command_output", text: "mysql | stdio | enabled" });
		});
		await hydrateSession();

		const messages = useMessagesStore.getState().messages;
		expect(messages).toHaveLength(2);
		expect(messages[0]).toEqual(committed);
		expect(messages[1]).toEqual(
			expect.objectContaining({
				customType: "command",
				content: [{ type: "text", text: "mysql | stdio | enabled" }],
			}),
		);
	});

	it("keeps a retried run's prompt and hands the retry row to the retried run", async () => {
		const { omp, emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		const prompt: AgentMessage = { role: "user", content: "fix the build", timestamp: 100 };
		const failed: AgentMessage = {
			role: "assistant",
			content: [],
			stopReason: "error",
			errorMessage: "socket closed",
			timestamp: 101,
		};
		const reply: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "fixed" }],
			stopReason: "stop",
			timestamp: 102,
		};

		await act(async () => {
			emitBatch([
				{ type: "agent_start" },
				{ type: "message_end", message: prompt },
				{ type: "message_end", message: failed },
				{ type: "auto_retry_start", attempt: 1, maxAttempts: 10, delayMs: 0, errorMessage: "socket closed" },
			]);
		});
		expect(useSessionStore.getState().retryInfo).not.toBeNull();

		// The retried run starts; its saga only closes once a reply settles, or never.
		await act(async () => {
			emitBatch([{ type: "agent_start" }]);
		});
		expect(useSessionStore.getState().retryInfo).toBeNull();

		const committed = [
			{ ...prompt, entryId: "prompt-entry" },
			{ ...failed, entryId: "failed-entry" },
			{ ...reply, entryId: "reply-entry" },
		];
		omp.rpc.getTranscript.mockImplementation(async () => success({ messages: committed }));
		// The deferred agent_end belongs to the retried loop: it never lists the prompt.
		await act(async () => {
			emitBatch([
				{ type: "message_end", message: reply },
				{ type: "agent_end", messages: [{ ...reply, entryId: "reply-entry" }] },
			]);
		});
		expect(useMessagesStore.getState().messages.map(message => message.timestamp)).toEqual([100, 101, 102]);

		await flush();
		expect(useMessagesStore.getState().messages).toEqual(committed);
		expect(useMessagesStore.getState().liveMessages).toEqual([]);
	});

	it("rehydrates when a deferred prompt result reports a local-only extension command", async () => {
		const { omp, emitPromptResult } = installMockOmp();
		await mount(<RpcEventsProbe />);
		const stateCallsBefore = omp.rpc.getState.mock.calls.length;
		const transcriptCallsBefore = omp.rpc.getTranscript.mock.calls.length;

		await act(async () => {
			emitPromptResult({ type: "prompt_result", id: "extension-command", agentInvoked: false });
			await Promise.resolve();
		});
		await flush();

		expect(omp.rpc.getState.mock.calls.length).toBeGreaterThan(stateCallsBefore);
		expect(omp.rpc.getTranscript.mock.calls.length).toBeGreaterThan(transcriptCallsBefore);
	});

	it("hands a prompt the agent refused after acknowledging it back to the composer", async () => {
		// The provider behind the session's model was deleted: the prompt was
		// acknowledged, then refused with no assistant turn. The bubble used to sit
		// there as if sent, with nothing answering and no error anywhere.
		const { emitPromptResult } = installMockOmp();
		await mount(<RpcEventsProbe />);
		const unsent: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "hello after delete" }],
			timestamp: Date.now(),
			optimistic: true,
		};
		useMessagesStore.getState().appendLiveMessage(unsent);
		const refills: unknown[] = [];
		const onFill = (event: Event) => refills.push((event as CustomEvent).detail);
		window.addEventListener("omp:fill-composer", onFill);

		await act(async () => {
			emitPromptResult({
				type: "prompt_result",
				id: "q1",
				agentInvoked: false,
				status: "error",
				error: { message: "No API key found for mock.", retryable: false },
			});
			await Promise.resolve();
		});
		window.removeEventListener("omp:fill-composer", onFill);

		expect(useMessagesStore.getState().liveMessages).not.toContainEqual(unsent);
		expect(refills).toEqual([expect.objectContaining({ text: "hello after delete", prepend: true })]);
		const toast = useToastStore.getState().toasts.at(-1);
		expect(toast).toMatchObject({ variant: "error", title: translate("input.sendFailed") });
		expect(toast?.message).toContain("No API key found for mock.");
	});

	it("applies a model catalog completion frame without reopening the picker", async () => {
		const { emitModelCatalogUpdate } = installMockOmp();
		await mount(<RpcEventsProbe />);
		useModelStore.setState({ catalogRefreshPending: true, catalogGeneration: 1, availableModels: [] });

		await act(async () => {
			emitModelCatalogUpdate({
				type: "model_catalog_update",
				models: [{ provider: "custom", id: "new-model" }],
				providers: [],
				discoveryStates: [
					{ provider: "custom", status: "ok", optional: false, stale: false, models: ["new-model"] },
				],
				refreshPending: false,
				generation: 2,
			});
		});

		expect(useModelStore.getState()).toMatchObject({
			availableModels: [{ provider: "custom", id: "new-model" }],
			catalogRefreshPending: false,
			catalogGeneration: 2,
		});
	});

	it("drops session events while the selected tab and main-process route disagree", async () => {
		const { omp, emitCommandOutput } = installMockOmp();
		await mount(<RpcEventsProbe />);
		useTabsStore.setState({
			tabs: [
				{ kind: "agent", id: "t0", cwd: "/alpha", status: "ready", unreadDone: false },
				{ kind: "agent", id: "t1", cwd: "/beta", status: "ready", unreadDone: false },
			],
			activeTabId: "t0",
			bundles: new Map(),
		});
		const route = Promise.withResolvers<boolean>();
		omp.tabs.setActive.mockReturnValueOnce(route.promise);

		const switching = useTabsStore.getState().switchTab("t1");
		await act(async () => {
			emitCommandOutput({ type: "command_output", text: "belongs to t0" });
		});
		expect(useMessagesStore.getState().messages).toEqual([]);

		route.resolve(true);
		await act(async () => switching);
		await act(async () => {
			emitCommandOutput({ type: "command_output", text: "belongs to t1" });
		});

		expect(useMessagesStore.getState().messages).toContainEqual(
			expect.objectContaining({ content: [{ type: "text", text: "belongs to t1" }] }),
		);
	});
});

describe("useRpcEvents mode-state sync", () => {
	it("keeps live goal and loop updates when older hydration replies arrive later", async () => {
		const { omp, emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		await flush();
		const goal = Promise.withResolvers<RpcResponse>();
		const loop = Promise.withResolvers<RpcResponse>();
		omp.rpc.getGoal.mockReturnValueOnce(goal.promise);
		omp.rpc.getLoopMode.mockReturnValueOnce(loop.promise);
		const hydration = hydrateSession();
		await act(async () =>
			emitBatch([
				{ type: "goal_updated", goal: { objective: "new objective", status: "active" } },
				{ type: "loop_mode_update", state: { enabled: true, state: "waiting", prompt: "new loop" } },
			]),
		);
		goal.resolve(success({ enabled: false }));
		loop.resolve(success({ enabled: false, state: "off" }));
		await act(async () => hydration);
		expect(useSessionStore.getState().goal?.objective).toBe("new objective");
		expect(useSessionStore.getState().loopMode).toMatchObject({ enabled: true, prompt: "new loop" });
	});

	it("hydrates loop, vibe, and project-scoped display settings into the active tab", async () => {
		const { omp } = installMockOmp();
		// Loop/vibe aren't on the get_state wire — hydration must pull the
		// dedicated RPCs so composer chips and footer badges are right at boot.
		omp.rpc.getLoopMode.mockImplementation(async () =>
			success({
				enabled: true,
				state: "running",
				prompt: "keep going",
				limit: { kind: "iterations", initial: 10, remaining: 7 },
			}),
		);
		omp.rpc.getVibeMode.mockImplementation(async () => success({ enabled: true }));
		omp.rpc.getSettings.mockImplementation(async () =>
			success({
				values: {
					"display.showTokenUsage": false,
					"tools.approvalMode": "always-ask",
				},
			}),
		);
		await mount(<RpcEventsProbe />);
		await flush();

		expect(useSessionStore.getState().loopMode).toEqual({
			enabled: true,
			state: "running",
			prompt: "keep going",
			limit: { kind: "iterations", initial: 10, remaining: 7 },
		});
		expect(useSessionStore.getState().vibeModeEnabled).toBe(true);
		expect(useSettingsStore.getState().showTokenUsage).toBe(false);
		expect(useSettingsStore.getState().approvalMode).toBe("always-ask");
	});

	it("applies loop_mode_update frames to the session store, including disable", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		await flush();
		expect(useSessionStore.getState().loopMode).toEqual({ enabled: false, state: "off" });

		await act(async () => {
			emitBatch([
				{
					type: "loop_mode_update",
					state: { enabled: true, state: "waiting", prompt: "poll the queue" },
				},
			]);
		});
		expect(useSessionStore.getState().loopMode).toEqual({
			enabled: true,
			state: "waiting",
			prompt: "poll the queue",
		});

		// Auto-disable arrives as a frame too — the chip/badge must clear.
		await act(async () => {
			emitBatch([{ type: "loop_mode_update", state: { enabled: false, state: "off" } }]);
		});
		expect(useSessionStore.getState().loopMode).toEqual({ enabled: false, state: "off" });
	});

	it("preserves paused and budget-limited goals from get_goal hydration when enabled is false", async () => {
		const { omp } = installMockOmp();
		omp.rpc.getGoal.mockResolvedValueOnce(
			success({ enabled: false, status: "paused", objective: "Resume after review" }),
		);
		await mount(<RpcEventsProbe />);
		await flush();

		expect(useSessionStore.getState().goal).toEqual({ objective: "Resume after review" });
		expect(useSessionStore.getState().goalState).toEqual({ status: "paused" });

		// Budget-limited goals are also non-terminal and must remain visible.
		useSessionStore.setState({ goal: null, goalState: null });
		omp.rpc.getGoal.mockResolvedValueOnce(
			success({ enabled: false, status: "budget-limited", objective: "Hit token cap" }),
		);
		await act(async () => {
			await hydrateSession();
		});
		expect(useSessionStore.getState().goal).toEqual({ objective: "Hit token cap" });
		expect(useSessionStore.getState().goalState).toEqual({ status: "budget-limited" });

		// Terminal statuses (dropped / complete) must clear the goal.
		omp.rpc.getGoal.mockResolvedValueOnce(success({ enabled: false, status: "complete", objective: "Done" }));
		await act(async () => {
			await hydrateSession();
		});
		expect(useSessionStore.getState().goal).toBeNull();
		expect(useSessionStore.getState().goalState).toBeNull();
	});

	it("keeps paused and budget-limited goals on goal_updated with enabled=false, and clears on terminal statuses", async () => {
		const { emitBatch } = installMockOmp();
		await mount(<RpcEventsProbe />);
		await flush();

		await act(async () => {
			emitBatch([
				{
					type: "goal_updated",
					goal: { objective: "Ship audit fixes", status: "paused" },
					state: { enabled: false },
				},
			]);
		});
		expect(useSessionStore.getState().goal).toEqual({ objective: "Ship audit fixes" });
		expect(useSessionStore.getState().goalState).toEqual({ status: "paused" });

		await act(async () => {
			emitBatch([
				{
					type: "goal_updated",
					goal: { objective: "Ship audit fixes", status: "budget-limited" },
					state: { enabled: false },
				},
			]);
		});
		expect(useSessionStore.getState().goal).toEqual({ objective: "Ship audit fixes" });
		expect(useSessionStore.getState().goalState).toEqual({ status: "budget-limited" });

		await act(async () => {
			emitBatch([
				{
					type: "goal_updated",
					goal: { objective: "Ship audit fixes", status: "dropped" },
					state: { enabled: false },
				},
			]);
		});
		expect(useSessionStore.getState().goal).toBeNull();
		expect(useSessionStore.getState().goalState).toBeNull();

		await act(async () => {
			emitBatch([
				{
					type: "goal_updated",
					goal: { objective: "Ship audit fixes", status: "active" },
					state: { enabled: true },
				},
			]);
		});
		expect(useSessionStore.getState().goalState).toEqual({ status: "active" });

		await act(async () => {
			emitBatch([
				{
					type: "goal_updated",
					goal: { objective: "Ship audit fixes", status: "complete" },
					state: { enabled: false },
				},
			]);
		});
		expect(useSessionStore.getState().goal).toBeNull();
		expect(useSessionStore.getState().goalState).toBeNull();
	});
});

describe("failure toasts", () => {
	// The transcript's retry row and error card say this in place; toasting it
	// too doubled every provider failure for the tab the user was watching.
	it("stay quiet for the tab on screen and speak for one in the background", async () => {
		const { emitBatch } = installMockOmp();
		useTabsStore.setState({
			tabs: [{ kind: "agent", id: "t0", cwd: "/alpha", status: "ready", unreadDone: false }],
			activeTabId: "t0",
			bundles: new Map(),
		});
		useToastStore.setState({ toasts: [] });
		// The test DOM has no focus model; stand one in for this test only.
		let windowFocused = true;
		Object.defineProperty(document, "hasFocus", { configurable: true, value: () => windowFocused });
		await mount(<RpcEventsProbe />);
		const failure: AgentSessionEvent[] = [
			{ type: "agent_start", sessionId: "s1" },
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 5000, errorMessage: "boom" },
			{ type: "auto_retry_end", success: false, attempt: 3, finalError: "boom" },
			{
				type: "agent_end",
				messages: [{ role: "assistant", content: [], timestamp: 1, stopReason: "error", errorMessage: "boom" }],
			},
		];

		await act(async () => {
			emitBatch(failure);
		});
		expect(useToastStore.getState().toasts).toEqual([]);

		windowFocused = false;
		await act(async () => {
			emitBatch(failure);
		});
		const titles = useToastStore.getState().toasts.map(toast => toast.title ?? toast.message);
		expect(titles).toContain("Turn failed");
		expect(titles.some(title => title.startsWith("Retry 1/3"))).toBe(true);

		Reflect.deleteProperty(document, "hasFocus");
		useTabsStore.getState().reset();
		useToastStore.setState({ toasts: [] });
	});
});

describe("desktop notifications", () => {
	// The test DOM has no focus model; the notification gate asks about focus,
	// so each test stands one in and drops it again.
	function standInFocus(focused: boolean): void {
		Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused });
	}

	function seedLiveTab(): void {
		useTabsStore.setState({
			tabs: [{ kind: "agent", id: "t0", cwd: "/alpha", status: "ready", unreadDone: false }],
			activeTabId: "t0",
			bundles: new Map(),
		});
		ensureTabRuntime("t0");
		setFocusedSessionRuntime("t0");
	}

	const settledTurn: AgentSessionEvent[] = [
		{ type: "agent_start" },
		{
			type: "agent_end",
			isTerminal: true,
			messages: [{ role: "assistant", content: [], timestamp: 1, stopReason: "stop" }],
		},
	];

	afterEach(() => {
		Reflect.deleteProperty(document, "hasFocus");
		useUiStore.setState({ notifications: true, notificationsWhenFocused: false });
	});

	it("stays quiet for a focused window by default and speaks once it loses focus", async () => {
		const { emitTabBatch, notify } = installTabRoutedMockOmp();
		seedLiveTab();
		standInFocus(true);
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitTabBatch(settledTurn, "t0");
		});
		expect(notify).not.toHaveBeenCalled();

		standInFocus(false);
		await act(async () => {
			emitTabBatch(settledTurn, "t0");
		});
		expect(notify).toHaveBeenCalledWith("Oh My Pi", "Complete");
	});

	it("notifies a focused window when the preference is on", async () => {
		const { emitTabBatch, notify } = installTabRoutedMockOmp();
		seedLiveTab();
		standInFocus(true);
		useUiStore.setState({ notificationsWhenFocused: true });
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitTabBatch(settledTurn, "t0");
		});
		expect(notify).toHaveBeenCalledWith("Oh My Pi", "Complete");
	});

	it("honours the master switch over the focused preference", async () => {
		const { emitTabBatch, notify } = installTabRoutedMockOmp();
		seedLiveTab();
		standInFocus(false);
		useUiStore.setState({ notifications: false, notificationsWhenFocused: true });
		await mount(<RpcEventsProbe />);

		await act(async () => {
			emitTabBatch(settledTurn, "t0");
		});
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("retryPending reset on tab switch", () => {
	it("clears the auto-retry gate so the restored tab's failed turns still toast", async () => {
		const { emitBatch } = installMockOmp();
		useTabsStore.setState({
			tabs: [
				{ kind: "agent", id: "t0", cwd: "/alpha", status: "ready", unreadDone: false },
				{ kind: "agent", id: "t1", cwd: "/beta", status: "ready", unreadDone: false },
			],
			activeTabId: "t0",
			bundles: new Map(),
		});
		useToastStore.setState({ toasts: [] });
		await mount(<RpcEventsProbe />);

		// Arm the retry gate on the outgoing tab: while it is set, agent_end
		// error toasts are suppressed as mid-saga noise.
		await act(async () => {
			emitBatch([
				{ type: "agent_start", sessionId: "s1" },
				{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 5000, errorMessage: "boom" },
			]);
		});

		// The switch parks t0 and restores t1 — restoreBundle resets the gate,
		// which is module-level and would otherwise leak across tabs.
		await act(async () => {
			await useTabsStore.getState().switchTab("t1");
		});

		await act(async () => {
			emitBatch([
				{
					type: "agent_end",
					messages: [{ role: "assistant", content: [], timestamp: 1, stopReason: "error", errorMessage: "kaput" }],
				},
			]);
		});

		// The restored tab's failure surfaces; the leaked gate would have eaten it.
		expect(useToastStore.getState().toasts.some(toast => toast.title === "Turn failed")).toBe(true);

		useTabsStore.getState().reset();
		useToastStore.setState({ toasts: [] });
	});
});

describe("TurnStatusRow", () => {
	it("keeps a prompt wait to its label and adds the elapsed time once the wait is noticeable", async () => {
		useSessionStore.setState({ awaitingModelSince: Date.now() - 2000 });
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("Waiting for the model");
		expect(document.body.textContent).not.toContain("2s");

		useSessionStore.setState({ awaitingModelSince: Date.now() - 5000 });
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("5s");
		expect(document.body.textContent).not.toContain("Slow response");
	});

	it("escalates to the slow-response hint after 30s", async () => {
		useSessionStore.setState({ awaitingModelSince: Date.now() - 35_000 });
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("35s");
		expect(document.body.textContent).toContain("Slow response");
	});

	it("escalates to the stalled hint with a Stop action after 90s", async () => {
		useSessionStore.setState({ awaitingModelSince: Date.now() - 95_000 });
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("95s");
		expect(document.body.textContent).toContain("times out");
		expect(document.body.textContent).not.toContain("Slow response");
		expect([...document.querySelectorAll("button")].some(button => button.textContent === "Stop")).toBe(true);
	});

	it("shows a manual compaction with its elapsed time, a long-wait hint and Stop", async () => {
		useSessionStore.setState({ manualMaintenance: { kind: "compact", startedAt: Date.now() - 95_000 } });
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("Compacting the conversation");
		expect(document.body.textContent).toContain("1m 35s");
		expect(document.body.textContent).toContain("Long conversations can take a few minutes.");
		expect([...document.querySelectorAll("button")].some(button => button.textContent === "Stop")).toBe(true);
	});

	it("renders the retry countdown, the attempt and the failure", async () => {
		useSessionStore.setState({
			retryInfo: {
				attempt: 2,
				maxAttempts: 5,
				delayMs: 9000,
				errorMessage: "stream stalled",
				startedAt: Date.now(),
			},
		});
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("Retrying in 9s");
		expect(document.body.textContent).toContain("Attempt 2 of 5");
		expect(document.body.textContent).toContain("stream stalled");
	});

	it("leaves the failure to the failed reply when the transcript already shows it", async () => {
		useMessagesStore.setState({
			messages: [
				{ role: "assistant", content: [], timestamp: 1, stopReason: "error", errorMessage: "stream stalled" },
			],
		});
		useSessionStore.setState({
			retryInfo: {
				attempt: 1,
				maxAttempts: 5,
				delayMs: 9000,
				errorMessage: "stream stalled",
				startedAt: Date.now(),
			},
		});
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("Retrying in 9s");
		expect(document.body.textContent).not.toContain("stream stalled");
		useMessagesStore.setState({ messages: [] });
	});

	it("renders the in-flight retry once the delay elapses", async () => {
		useSessionStore.setState({
			retryInfo: {
				attempt: 2,
				maxAttempts: 5,
				delayMs: 9000,
				errorMessage: "stream stalled",
				startedAt: Date.now() - 10_000,
			},
		});
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("Retrying now");
		expect(document.body.textContent).not.toContain("in 9s");
	});

	it("renders the compaction loader with TUI reason/action text", async () => {
		useSessionStore.setState({ compactionInfo: { reason: "overflow", action: "handoff" } });
		await mount(<TurnStatusRow />);
		expect(document.body.textContent).toContain("Context overflow detected, Auto-handoff…");
	});
});

describe("hydrateSession streaming reconcile (F-HYDRATE)", () => {
	it("retains completed subtask history when switching back to the same session", async () => {
		installMockOmp();
		await hydrateSession();
		useSubagentsStore.getState().applyFrame({
			type: "subagent_lifecycle",
			payload: { id: "finished", index: 1, agent: "scout", agentSource: "bundled", status: "completed" },
		});
		await hydrateSession();
		expect(useSubagentsStore.getState().subagents.get("finished")?.status).toBe("completed");
	});

	it("discards an older hydration when a newer session finishes first", async () => {
		const { omp } = installMockOmp();
		const oldState = Promise.withResolvers<RpcResponse>();
		const oldTranscript = Promise.withResolvers<RpcResponse>();
		const oldGoal = Promise.withResolvers<RpcResponse>();
		const oldMessage: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "old transcript" }],
			timestamp: 1,
		};
		const newMessage: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "new transcript" }],
			timestamp: 2,
		};
		omp.rpc.getState.mockReturnValueOnce(oldState.promise).mockResolvedValue(
			success({
				sessionId: "new-session",
				sessionName: "New",
				sessionFile: "/new.jsonl",
				cwd: "/new",
				isStreaming: false,
				isCompacting: false,
				contextUsage: null,
				messageCount: 1,
				queuedMessageCount: 0,
				planModeEnabled: false,
				todoPhases: [],
			}),
		);
		omp.rpc.getTranscript
			.mockReturnValueOnce(oldTranscript.promise)
			.mockResolvedValue(success({ messages: [newMessage] }));
		omp.rpc.getGoal.mockReturnValueOnce(oldGoal.promise).mockResolvedValue(success({ enabled: false }));

		const olderHydration = hydrateSession();
		await hydrateSession();
		oldState.resolve(
			success({
				sessionId: "old-session",
				sessionName: "Old",
				sessionFile: "/old.jsonl",
				cwd: "/old",
				isStreaming: false,
				isCompacting: false,
				contextUsage: null,
				messageCount: 1,
				queuedMessageCount: 0,
				planModeEnabled: false,
				todoPhases: [],
			}),
		);
		oldTranscript.resolve(success({ messages: [oldMessage] }));
		oldGoal.resolve(success({ enabled: true, objective: "old goal", status: "active" }));
		await olderHydration;

		expect(useSessionStore.getState().sessionId).toBe("new-session");
		expect(useSessionStore.getState().goal).toBeNull();
		expect(useMessagesStore.getState().messages).toEqual([newMessage]);
	});

	it("paints the core transcript before slower subagent and secondary hydration settles", async () => {
		const { omp } = installMockOmp();
		const subagents = Promise.withResolvers<RpcResponse>();
		const goal = Promise.withResolvers<RpcResponse>();
		const hydrated: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "new session transcript" }],
			timestamp: 2,
		};
		omp.rpc.getTranscript.mockResolvedValue(success({ messages: [hydrated] }));
		omp.rpc.getSubagents.mockReturnValue(subagents.promise);
		omp.rpc.getGoal.mockReturnValue(goal.promise);
		const transcriptPainted = Promise.withResolvers<void>();
		const unsubscribe = useMessagesStore.subscribe(state => {
			if (state.messages.length === 1 && state.messages[0] === hydrated) transcriptPainted.resolve();
		});

		let settled = false;
		const hydration = hydrateSession().then(() => {
			settled = true;
		});
		await transcriptPainted.promise;
		unsubscribe();
		expect(useMessagesStore.getState().messages).toEqual([hydrated]);

		expect(settled).toBe(false);
		subagents.resolve(success({ subagents: [] }));
		goal.resolve(success({ enabled: false }));
		await hydration;
	});

	it("hydrates a tab transcript through paginated RPC pages", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-page");
		const hydrated: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "large-session reply" }],
			timestamp: 2,
		};
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_transcript_page") return success({ messages: [hydrated], totalMessages: 1 });
			if (command.type === "get_transcript") throw new Error("unbounded transcript RPC");
			return original(tabId, command);
		});

		await hydrateTabSession("t-page");

		expect(sessionRuntimeStore<MessagesStore>("t-page", "messages")?.getState().messages).toEqual([hydrated]);
		expect(commandForTab.mock.calls.some(call => call[1]?.type === "get_transcript_page")).toBe(true);
	});

	it("coalesces concurrent hydrateTabSession waves only when opted in, clears on core settle, and keys on pendingSessionPath/initialState", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-coalesce");
		const transcriptGate = Promise.withResolvers<RpcResponse>();
		const goalGate = Promise.withResolvers<RpcResponse>();
		const m1: AgentMessage = { role: "user", entryId: "e1", content: "coalesced", timestamp: 1 };
		const original = commandForTab.getMockImplementation()!;
		let getStateCalls = 0;
		let transcriptCalls = 0;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") {
				getStateCalls += 1;
				return success({ sessionId: "sess-c", isStreaming: false, todoPhases: [] });
			}
			if (command.type === "get_transcript_page") {
				transcriptCalls += 1;
				return transcriptGate.promise;
			}
			if (command.type === "get_goal") {
				return goalGate.promise;
			}
			return original(tabId, command);
		});

		const initialState = success({ sessionId: "sess-c", isStreaming: false, todoPhases: [] });
		const first = hydrateTabSession("t-coalesce", undefined, initialState, { coalesce: true });
		const second = hydrateTabSession("t-coalesce", undefined, undefined, { coalesce: true });
		const third = hydrateTabSession("t-coalesce", undefined, initialState, { coalesce: true });
		expect(second).toBe(first);
		expect(third).toBe(first);

		// Different initialState session identity must NOT coalesce.
		const otherState = success({ sessionId: "sess-other", isStreaming: false, todoPhases: [] });
		const fourth = hydrateTabSession("t-coalesce", undefined, otherState, { coalesce: true });
		expect(fourth).not.toBe(first);

		// Explicit post-mutation hydration (coalesce omitted / false) must NOT coalesce.
		const explicit = hydrateTabSession("t-coalesce", undefined, initialState);
		expect(explicit).not.toBe(fourth);

		// Changing pendingSessionPath invalidates coalescing.
		useTabsStore.setState(s => ({
			tabs: s.tabs.map(tab => (tab.id === "t-coalesce" ? { ...tab, pendingSessionPath: "/p/next.jsonl" } : tab)),
		}));
		const withPending = hydrateTabSession("t-coalesce", undefined, initialState, { coalesce: true });
		expect(withPending).not.toBe(explicit);

		// Reset pendingSessionPath and verify coalescer entry is cleared immediately
		// when coreResult settles, even while secondary RPCs (get_goal) are still pending.
		useTabsStore.setState(s => ({
			tabs: s.tabs.map(tab => (tab.id === "t-coalesce" ? { ...tab, pendingSessionPath: undefined } : tab)),
		}));
		const activeWave = hydrateTabSession("t-coalesce", undefined, initialState, { coalesce: true });
		transcriptGate.resolve(success({ messages: [m1], totalMessages: 1, sessionId: "sess-c", bodyRevision: 0 }));
		// Wait until coreResult settles and commits the transcript while goalGate remains unresolved.
		await vi.waitFor(() =>
			expect(sessionRuntimeStore<MessagesStore>("t-coalesce", "messages")?.getState().messages).toEqual([m1]),
		);

		const afterCoreSettled = hydrateTabSession("t-coalesce", undefined, initialState, { coalesce: true });
		expect(afterCoreSettled).not.toBe(activeWave);

		goalGate.resolve(success({ enabled: false }));
		await Promise.all([first, second, third, fourth, explicit, withPending, activeWave, afterCoreSettled]);

		expect(getStateCalls).toBe(0);
		expect(transcriptCalls).toBeGreaterThanOrEqual(4);
		expect(sessionRuntimeStore<MessagesStore>("t-coalesce", "messages")?.getState().messages).toEqual([m1]);
	});

	it("paints the fast-tail page before earlier pages finish backfilling on cold hydrateTabSession", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-tail");
		const older: AgentMessage = { role: "user", entryId: "e1", content: "earlier", timestamp: 1 };
		const newest: AgentMessage = {
			role: "assistant",
			entryId: "e2",
			content: [{ type: "text", text: "latest" }],
			timestamp: 2,
		};
		const backfillGate = Promise.withResolvers<RpcResponse>();
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state")
				return success({ sessionId: "sess-tail", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				if (command.tail === true) {
					return success({
						messages: [newest],
						totalMessages: 2,
						prevCursor: "prev-1",
						startOffset: 1,
						sessionId: "sess-tail",
						bodyRevision: 0,
					});
				}
				return backfillGate.promise;
			}
			return original(tabId, command);
		});

		const paintedTail = Promise.withResolvers<void>();
		const unsub = sessionRuntimeStore<MessagesStore>("t-tail", "messages")!.subscribe(state => {
			if (state.messages.length === 1 && state.messages[0]?.entryId === "e2") paintedTail.resolve();
		});
		const hydration = hydrateTabSession("t-tail");
		await paintedTail.promise;
		unsub();
		expect(sessionRuntimeStore<MessagesStore>("t-tail", "messages")?.getState().messages).toEqual([newest]);
		expect(sessionRuntimeStore<MessagesStore>("t-tail", "messages")?.getState().transcriptBackfilling).toBe(true);

		backfillGate.resolve(
			success({ messages: [older], totalMessages: 2, startOffset: 0, sessionId: "sess-tail", bodyRevision: 0 }),
		);
		await hydration;
		expect(sessionRuntimeStore<MessagesStore>("t-tail", "messages")?.getState().messages).toEqual([older, newest]);
		expect(sessionRuntimeStore<MessagesStore>("t-tail", "messages")?.getState().transcriptBackfilling).toBe(false);
	});

	it("skips fast-tail when a search focus target is pending or the tab is already streaming", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-tail-gate");
		const m1: AgentMessage = { role: "user", entryId: "e1", content: "msg", timestamp: 1 };
		const tailFlags: Array<boolean | undefined> = [];
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state")
				return success({
					sessionId: "sess-gate",
					sessionFile: "/s/gate.jsonl",
					isStreaming: false,
					todoPhases: [],
				});
			if (command.type === "get_transcript_page") {
				tailFlags.push(command.tail);
				return success({ messages: [m1], totalMessages: 1, sessionId: "sess-gate", bodyRevision: 0 });
			}
			return original(tabId, command);
		});

		// Case 1: pending transcript focus target suppresses fast-tail.
		useTranscriptFocusStore.getState().focus("/s/gate.jsonl", "e1");
		try {
			await hydrateTabSession("t-tail-gate");
			expect(tailFlags).toEqual([undefined]);
		} finally {
			useTranscriptFocusStore.setState({ target: null });
		}

		// Case 2: already streaming suppresses fast-tail.
		tailFlags.length = 0;
		sessionRuntimeStore<MessagesStore>("t-tail-gate", "messages")?.getState().reset();
		sessionRuntimeStore<SessionStore>("t-tail-gate", "session")?.setState({ isStreaming: true });
		await hydrateTabSession("t-tail-gate");
		expect(tailFlags).toEqual([undefined]);
	});

	it("uses partialTailBaseline to avoid duplicating evicted messages, merges older tools on live churn, and reverts hydrated flag on failure", async () => {
		const { commandForTab } = installTabRoutedMockOmp();

		// Scenario A: evicted pre-compaction message in partialTailBaseline is NOT duplicated at bottom,
		// AND live events arriving during backfill preserve live tools while merging older backfilled tools.
		seedReadyTab("t-tail-integrity");
		const oldToolCall: AgentMessage = {
			role: "assistant",
			entryId: "e1",
			content: [{ type: "toolCall", id: "old-tool", name: "read", arguments: { path: "old.ts" } }],
			timestamp: 1,
		};
		const oldToolResult: AgentMessage = {
			role: "toolResult",
			entryId: "e2",
			toolCallId: "old-tool",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 2,
		};
		const evictedMsg: AgentMessage = { role: "user", entryId: "e-evicted", content: "pre-compaction", timestamp: 3 };
		const keptTail: AgentMessage = { role: "user", entryId: "e4", content: "kept", timestamp: 4 };
		const liveCall: AgentMessage = {
			role: "assistant",
			entryId: "e5",
			content: [{ type: "toolCall", id: "live-tool", name: "bash", arguments: { command: "ls" } }],
			timestamp: 5,
		};

		const backfillGate = Promise.withResolvers<RpcResponse>();
		const original = commandForTab.getMockImplementation()!;
		let fallbackCalled = false;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-int", isStreaming: true, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				if (command.tail === true) {
					return success({
						messages: [evictedMsg, keptTail],
						totalMessages: 4,
						prevCursor: "prev-1",
						startOffset: 2,
						sessionId: "sess-int",
						bodyRevision: 1,
					});
				}
				if (command.cursor === "prev-1") {
					return backfillGate.promise;
				}
				fallbackCalled = true;
				return success({
					messages: [oldToolCall, oldToolResult, keptTail],
					totalMessages: 3,
					sessionId: "sess-int",
					bodyRevision: 2,
				});
			}
			return original(tabId, command);
		});

		const tailCommitted = Promise.withResolvers<void>();
		const unsub = sessionRuntimeStore<MessagesStore>("t-tail-integrity", "messages")!.subscribe(state => {
			if (state.transcriptBackfilling) tailCommitted.resolve();
		});
		const hydration = hydrateTabSession("t-tail-integrity");
		await tailCommitted.promise;
		unsub();

		// Simulate a live turn starting and committing while backfill is in flight.
		sessionRuntimeStore<SessionStore>("t-tail-integrity", "session")?.getState().bumpEventVersion(1);
		sessionRuntimeStore<MessagesStore>("t-tail-integrity", "messages")
			?.getState()
			.applyEvents([{ type: "agent_end", messages: [liveCall] }]);
		sessionRuntimeStore<ToolsStore>("t-tail-integrity", "tools")
			?.getState()
			.applyEvents([
				{ type: "message_end", message: liveCall },
				{ type: "tool_execution_start", toolCallId: "live-tool", toolName: "bash", args: { command: "ls" } },
			]);

		// Backfill reports a bodyRevision mismatch -> triggers fallbackFull() returning compacted history without e-evicted.
		backfillGate.resolve(
			success({
				messages: [oldToolCall, oldToolResult],
				totalMessages: 4,
				startOffset: 0,
				sessionId: "sess-int",
				bodyRevision: 2,
			}),
		);
		await hydration;

		expect(fallbackCalled).toBe(true);
		const msgState = sessionRuntimeStore<MessagesStore>("t-tail-integrity", "messages")!.getState();
		expect(msgState.transcriptBackfilling).toBe(false);
		expect(msgState.messages.map(m => m.entryId)).toEqual(["e1", "e2", "e4", "e5"]);
		expect(msgState.messages.some(m => m.entryId === "e-evicted")).toBe(false);

		const toolsState = sessionRuntimeStore<ToolsStore>("t-tail-integrity", "tools")!.getState();
		expect(toolsState.activeTools.get("old-tool")?.status).toBe("done");
		expect(toolsState.activeTools.get("live-tool")?.status).toBe("running");
		expect(toolsState.liveToolCount).toBe(1);

		// Scenario B: session_busy failure after partialTailCommitted reverts both transcriptBackfilling and transcriptHydrated.
		seedReadyTab("t-tail-busy");
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state")
				return success({ sessionId: "sess-busy", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				if (command.tail === true) {
					return success({
						messages: [keptTail],
						totalMessages: 2,
						prevCursor: "prev-busy",
						startOffset: 1,
						sessionId: "sess-busy",
						bodyRevision: 1,
					});
				}
				return {
					type: "response",
					command: "get_transcript_page",
					success: false,
					code: "session_busy",
					error: "busy",
				};
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-tail-busy");
		const busyMsgs = sessionRuntimeStore<MessagesStore>("t-tail-busy", "messages")!.getState();
		expect(busyMsgs.transcriptBackfilling).toBe(false);
		expect(busyMsgs.transcriptHydrated).toBe(false);
	});

	it("hydrates an already-loaded tab incrementally via afterEntryId and preserves local-only rows", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-inc");
		const m1: AgentMessage = { role: "user", entryId: "e1", content: "hello", timestamp: 1 };
		const localRow: AgentMessage = {
			role: "user",
			content: "local note",
			timestamp: 1.5,
			localOnly: true,
			localAfterEntryId: "e1",
		};
		const m2: AgentMessage = {
			role: "assistant",
			entryId: "e2",
			content: [{ type: "text", text: "delta reply" }],
			timestamp: 2,
		};

		const original = commandForTab.getMockImplementation()!;
		const pageCommands: Array<{ afterEntryId?: string }> = [];
		// Initial hydration establishes the session watermark for sess-1.
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-1", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				return success({ messages: [m1], totalMessages: 1, sessionId: "sess-1", bodyRevision: 0 });
			}
			return original(tabId, command);
		});
		await hydrateTabSession("t-inc");
		// Append a local-only row (e.g. local eval notice) after e1.
		sessionRuntimeStore<MessagesStore>("t-inc", "messages")?.getState().appendMessage(localRow);

		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-1", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				pageCommands.push({ afterEntryId: command.afterEntryId });
				return success({
					messages: [m2],
					totalMessages: 2,
					sessionId: "sess-1",
					bodyRevision: 0,
					incremental: true,
					anchorFound: true,
				});
			}
			if (command.type === "get_transcript") throw new Error("unexpected full get_transcript");
			return original(tabId, command);
		});

		await hydrateTabSession("t-inc");

		expect(pageCommands).toEqual([{ afterEntryId: "e1" }]);
		expect(sessionRuntimeStore<MessagesStore>("t-inc", "messages")?.getState().messages).toEqual([m1, localRow, m2]);

		// Re-hydrating again with zero new messages sends afterEntryId="e2" and keeps exact reference.
		const snapshotBefore = sessionRuntimeStore<MessagesStore>("t-inc", "messages")?.getState().messages;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-1", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				pageCommands.push({ afterEntryId: command.afterEntryId });
				return success({
					messages: [],
					totalMessages: 2,
					sessionId: "sess-1",
					bodyRevision: 0,
					incremental: true,
					anchorFound: true,
				});
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-inc");

		expect(pageCommands).toEqual([{ afterEntryId: "e1" }, { afterEntryId: "e2" }]);
		expect(sessionRuntimeStore<MessagesStore>("t-inc", "messages")?.getState().messages).toBe(snapshotBefore);
	});

	it("forces a full fetch when session_info_update changes sessionId before hydrateTabSession (fork switch) or when get_state reports a different sessionId", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-switch");
		const oldMsg: AgentMessage = { role: "user", entryId: "e1", content: "old", timestamp: 1 };
		const forkedMsg: AgentMessage = { role: "user", entryId: "e1", content: "forked copy", timestamp: 1 };
		const newMsg: AgentMessage = { role: "user", entryId: "n1", content: "new session", timestamp: 2 };

		const original = commandForTab.getMockImplementation()!;
		// Initial hydration pins watermark to sess-old.
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state")
				return success({ sessionId: "sess-old", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				return success({ messages: [oldMsg], totalMessages: 1, sessionId: "sess-old", bodyRevision: 0 });
			}
			return original(tabId, command);
		});
		await hydrateTabSession("t-switch");

		// Simulate session_info_update switching sessionStore.sessionId to sess-fork BEFORE hydrateTabSession runs
		// while messagesStore still holds sess-old's [oldMsg] sharing entryId "e1".
		sessionRuntimeStore<SessionStore>("t-switch", "session")?.setState({ sessionId: "sess-fork" });
		const pageCommands: Array<{ afterEntryId?: string }> = [];
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state")
				return success({ sessionId: "sess-fork", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				pageCommands.push({ afterEntryId: command.afterEntryId });
				return success({ messages: [forkedMsg], totalMessages: 1, sessionId: "sess-fork", bodyRevision: 0 });
			}
			return original(tabId, command);
		});
		await hydrateTabSession("t-switch");
		expect(pageCommands).toEqual([{ afterEntryId: undefined }]);
		expect(sessionRuntimeStore<MessagesStore>("t-switch", "messages")?.getState().messages).toEqual([forkedMsg]);

		// Now simulate an older sidecar that ignores expectedSessionId and returns incremental=true while get_state reports sess-new.
		pageCommands.length = 0;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state")
				return success({ sessionId: "sess-new", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				pageCommands.push({ afterEntryId: command.afterEntryId });
				if (command.afterEntryId) {
					return success({ messages: [], totalMessages: 1, incremental: true, anchorFound: true });
				}
				return success({ messages: [newMsg], totalMessages: 1, sessionId: "sess-new", bodyRevision: 0 });
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-switch");

		expect(pageCommands).toEqual([{ afterEntryId: "e1" }, { afterEntryId: undefined }]);
		expect(sessionRuntimeStore<MessagesStore>("t-switch", "messages")?.getState().messages).toEqual([newMsg]);
	});

	it("re-hydrates tools on a 0-delta refresh when live tool events mutated activeTools without committing messages", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-orphan-tool");
		const m1: AgentMessage = { role: "user", entryId: "e1", content: "hello", timestamp: 1 };
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-1", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				return command.afterEntryId
					? success({
							messages: [],
							totalMessages: 1,
							sessionId: "sess-1",
							bodyRevision: 0,
							incremental: true,
							anchorFound: true,
						})
					: success({ messages: [m1], totalMessages: 1, sessionId: "sess-1", bodyRevision: 0 });
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-orphan-tool");
		// Simulate an aborted turn leaving an orphaned live tool card in activeTools without modifying messagesStore.messages.
		sessionRuntimeStore<ToolsStore>("t-orphan-tool", "tools")
			?.getState()
			.applyEvents([
				{
					type: "tool_execution_start",
					toolCallId: "orphan-call",
					toolName: "read",
					args: { path: "foo.ts" },
				},
			]);
		expect(sessionRuntimeStore<ToolsStore>("t-orphan-tool", "tools")?.getState().activeTools.has("orphan-call")).toBe(
			true,
		);

		// Next 0-delta hydration sees activeTools ref changed and must NOT skip tools.hydrateMessages.
		await hydrateTabSession("t-orphan-tool");
		expect(sessionRuntimeStore<ToolsStore>("t-orphan-tool", "tools")?.getState().activeTools.has("orphan-call")).toBe(
			false,
		);
	});

	it("fetches a clean full paged transcript when the trailing turn has strippedToolCalls, then resumes incremental hydration", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-stripped");
		const oldUser: AgentMessage = { role: "user", entryId: "u0", content: "old", timestamp: 1 };
		const oldStripped = {
			role: "assistant",
			entryId: "a0",
			content: [{ type: "text", text: "old aborted turn" }],
			strippedToolCalls: 1,
			timestamp: 2,
		} as AgentMessage;
		const currentUser: AgentMessage = { role: "user", entryId: "u1", content: "run tool", timestamp: 3 };
		const strippedTail = {
			role: "assistant",
			entryId: "a1",
			content: [{ type: "text", text: "running..." }],
			strippedToolCalls: 1,
			timestamp: 4,
		} as AgentMessage;
		const restoredAssistant: AgentMessage = {
			role: "assistant",
			entryId: "a1",
			content: [
				{ type: "text", text: "running..." },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
			],
			timestamp: 4,
		};
		const toolResult: AgentMessage = {
			role: "toolResult",
			entryId: "t1",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 5,
		};

		sessionRuntimeStore<SessionStore>("t-stripped", "session")?.setState({ sessionId: "sess-1", isStreaming: true });
		sessionRuntimeStore<MessagesStore>("t-stripped", "messages")?.setState({
			messages: [oldUser, oldStripped, currentUser, strippedTail],
		});

		const original = commandForTab.getMockImplementation()!;
		const pageCommands: Array<{ afterEntryId?: string; expectedSessionId?: string; expectedBodyRevision?: number }> =
			[];
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-1", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				pageCommands.push({
					afterEntryId: command.afterEntryId,
					expectedSessionId: command.expectedSessionId,
					expectedBodyRevision: command.expectedBodyRevision,
				});
				return success({
					messages: [oldUser, oldStripped, currentUser, restoredAssistant, toolResult],
					totalMessages: 5,
					sessionId: "sess-1",
					bodyRevision: 3,
				});
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-stripped");

		// Trailing strippedToolCalls requests a clean full paged fetch (afterEntryId: undefined).
		expect(pageCommands).toEqual([
			{ afterEntryId: undefined, expectedSessionId: undefined, expectedBodyRevision: undefined },
		]);
		expect(sessionRuntimeStore<MessagesStore>("t-stripped", "messages")?.getState().messages).toEqual([
			oldUser,
			oldStripped,
			currentUser,
			restoredAssistant,
			toolResult,
		]);

		// Next hydration carries t1 + expectedSessionId + expectedBodyRevision=3 (ignoring historical oldStripped before currentUser).
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") return success({ sessionId: "sess-1", isStreaming: false, todoPhases: [] });
			if (command.type === "get_transcript_page") {
				pageCommands.push({
					afterEntryId: command.afterEntryId,
					expectedSessionId: command.expectedSessionId,
					expectedBodyRevision: command.expectedBodyRevision,
				});
				return success({
					messages: [],
					totalMessages: 5,
					sessionId: "sess-1",
					bodyRevision: 3,
					incremental: true,
					anchorFound: true,
				});
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-stripped");
		expect(pageCommands).toEqual([
			{ afterEntryId: undefined, expectedSessionId: undefined, expectedBodyRevision: undefined },
			{ afterEntryId: "t1", expectedSessionId: "sess-1", expectedBodyRevision: 3 },
		]);
	});

	it("does not skip tools hydration on a 0-delta refresh if the prior hydration skipped tools due to event churn", async () => {
		const { commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-churn");
		const m1: AgentMessage = {
			role: "assistant",
			entryId: "a1",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "x.ts" } }],
			timestamp: 1,
		};
		const m2: AgentMessage = {
			role: "toolResult",
			entryId: "t1",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 2,
		};

		const original = commandForTab.getMockImplementation()!;
		let first = true;
		commandForTab.mockImplementation(async (tabId, command) => {
			if (command.type === "get_state") {
				if (first) {
					first = false;
					sessionRuntimeStore<SessionStore>("t-churn", "session")?.setState(s => ({
						sessionId: "sess-churn",
						eventVersion: s.eventVersion + 1,
					}));
				}
				return success({ sessionId: "sess-churn", isStreaming: false, todoPhases: [] });
			}
			if (command.type === "get_transcript_page") {
				return command.afterEntryId
					? success({
							messages: [],
							totalMessages: 2,
							sessionId: "sess-churn",
							bodyRevision: 1,
							incremental: true,
							anchorFound: true,
						})
					: success({ messages: [m1, m2], totalMessages: 2, sessionId: "sess-churn", bodyRevision: 1 });
			}
			return original(tabId, command);
		});

		await hydrateTabSession("t-churn");
		expect(sessionRuntimeStore<MessagesStore>("t-churn", "messages")?.getState().messages).toEqual([m1, m2]);
		expect(sessionRuntimeStore<ToolsStore>("t-churn", "tools")?.getState().activeTools.size).toBe(0);

		await hydrateTabSession("t-churn");
		expect(sessionRuntimeStore<ToolsStore>("t-churn", "tools")?.getState().activeTools.has("call-1")).toBe(true);
	});

	it("clears the stale streaming bubble when the hydrated tab has settled", async () => {
		const { omp } = installMockOmp();
		const optimistic: AgentMessage = {
			role: "user",
			content: "locally visible before RPC accepts it",
			timestamp: 1,
			optimistic: true,
		};
		const staleLive: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "stale live reply" }],
			timestamp: 1,
		};
		const finalized: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "settled reply" }],
			timestamp: 2,
		};
		// Zombie state: the tab's run settled in the background, so its
		// message_end/agent_end never forwarded — the restored bundle still
		// carries the mid-run slice while the transcript holds the final text.
		useMessagesStore.setState({
			messages: [],
			liveMessages: [optimistic, staleLive],
			streamingMessage: assistantMessage,
			streamingText: "partial reply",
			streamingThinking: "partial thinking",
		});
		omp.rpc.getTranscript.mockResolvedValue(success({ messages: [finalized] }));

		await hydrateSession();

		const messages = useMessagesStore.getState();
		expect(messages.streamingMessage).toBeNull();
		expect(messages.streamingText).toBe("");
		expect(messages.streamingThinking).toBe("");
		expect(messages.liveMessages).toEqual([optimistic]);
		// The finalized content arrives via the transcript merge, not the bubble.
		expect(messages.messages).toEqual([finalized]);
		// Hydrate re-asserts the per-tab subagent subscription (switch-in path).
		expect(omp.rpc.setSubagentSubscription).toHaveBeenCalledWith("progress");
	});

	it("does not clear live deliveries that arrived after an idle hydration began", async () => {
		const { omp } = installMockOmp();
		const transcript = Promise.withResolvers<RpcResponse>();
		omp.rpc.getTranscript.mockReturnValue(transcript.promise);
		const hydration = hydrateSession();
		const delivered: AgentMessage = { role: "user", content: "new run", timestamp: 3 };
		useMessagesStore.getState().applyEvents([{ type: "message_end", message: delivered }]);

		transcript.resolve(success({ messages: [] }));
		await hydration;

		expect(useMessagesStore.getState().liveMessages).toEqual([delivered]);
	});

	it("keeps the live stream while the hydrated tab is still streaming", async () => {
		const { omp } = installMockOmp();
		omp.rpc.getState.mockImplementation(async () =>
			success({
				sessionId: "s1",
				sessionName: null,
				sessionFile: null,
				cwd: "/tmp",
				isStreaming: true,
				isCompacting: false,
				contextUsage: null,
				messageCount: 3,
				queuedMessageCount: 0,
				planModeEnabled: false,
				todoPhases: [],
			}),
		);
		useMessagesStore.setState({
			streamingMessage: assistantMessage,
			streamingText: "partial reply",
			streamingThinking: "partial thinking",
		});

		await hydrateSession();

		// Mid-run attach: live deltas resume onto the restored buffers, so the
		// streaming slice must survive hydration untouched.
		const messages = useMessagesStore.getState();
		expect(messages.streamingMessage).toBe(assistantMessage);
		expect(messages.streamingText).toBe("partial reply");
		expect(messages.streamingThinking).toBe("partial thinking");
		expect(omp.rpc.setSubagentSubscription).toHaveBeenCalledWith("progress");
	});
});

describe("useRpcEvents tab-scoped routing guards", () => {
	function seedTwoTabs(): void {
		useTabsStore.setState({
			tabs: [
				{ kind: "agent", id: "t-live", cwd: "/alpha", status: "ready", unreadDone: false },
				{ kind: "agent", id: "t-dead", cwd: "/beta", status: "ready", unreadDone: false },
			],
			activeTabId: "t-live",
		});
		ensureTabRuntime("t-live");
		ensureTabRuntime("t-dead");
		setFocusedSessionRuntime("t-live");
	}

	it("refreshes automatic compaction without letting its delayed snapshot erase resumed work", async () => {
		const { emitTabBatch, commandForTab } = installTabRoutedMockOmp();
		seedTwoTabs();
		await mount(<RpcEventsProbe />);
		const transcript = Promise.withResolvers<RpcResponse>();
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation((tabId, command) =>
			command.type === "get_transcript" ? transcript.promise : original(tabId, command),
		);
		const shell: AgentMessage = { role: "assistant", content: [], timestamp: 100 };
		await act(async () => {
			emitTabBatch(
				[
					{ type: "auto_compaction_start", reason: "threshold", action: "compact" },
					{ type: "auto_compaction_end", action: "compact", result: {}, aborted: false, willRetry: false },
					{ type: "agent_start" },
					{ type: "message_start", message: shell },
					{
						type: "message_update",
						message: shell,
						assistantMessageEvent: {
							type: "text_delta",
							contentIndex: 0,
							delta: "Resumed reply",
							partial: shell,
						},
					},
					{
						type: "tool_execution_start",
						toolCallId: "resumed-tool",
						toolName: "read",
						args: { path: "src/current.ts" },
					},
				],
				"t-live",
			);
		});
		const compacted: AgentMessage = {
			role: "compactionSummary",
			summary: "Compacted history",
			content: "",
			entryId: "compacted",
			timestamp: 50,
		};
		transcript.resolve(success({ messages: [compacted] }));
		await flush();
		expect(useMessagesStore.getState().messages).toEqual([compacted]);
		expect(useMessagesStore.getState().streamingText).toBe("Resumed reply");
		expect(useSessionStore.getState()).toMatchObject({ isStreaming: true, isCompacting: false });
		expect(useToolsStore.getState().activeTools.get("resumed-tool")?.status).toBe("running");
	});

	it("drops in-flight event batches for a closed tab instead of polluting the focused pane", async () => {
		const { emitTabBatch, notify } = installTabRoutedMockOmp();
		seedTwoTabs();
		await mount(<RpcEventsProbe />);
		await act(async () => {
			await useTabsStore.getState().closeTab("t-dead");
		});

		await act(async () => {
			emitTabBatch(
				[
					{ type: "agent_start" } as AgentSessionEvent,
					{ type: "agent_end", messages: [], isTerminal: true } as AgentSessionEvent,
				],
				"t-dead",
			);
		});

		// No ghost runtime resurrection for the closed tab…
		expect(sessionRuntime("t-dead")).toBeNull();
		// …no completion notification for a tab the user closed…
		expect(notify).not.toHaveBeenCalled();
		// …and the live pane's stores are untouched by the dead tab's frames.
		expect(sessionRuntimeStore<MessagesStore>("t-live", "messages")?.getState().messages).toHaveLength(0);
		expect(sessionRuntimeStore<SessionStore>("t-live", "session")?.getState().isStreaming).toBe(false);
	});

	it("ignores a closed tab's late 'starting' status instead of resetting the focused pane", async () => {
		const { emitTabStatus } = installTabRoutedMockOmp();
		seedTwoTabs();
		await mount(<RpcEventsProbe />);
		await flush();
		// Append AFTER boot hydration — hydrate's transcript reconcile replaces
		// the message list, so seeding earlier would not survive mount.
		const kept = {
			role: "user",
			content: [{ type: "text", text: "keep me" }],
			timestamp: 1,
		} as AgentMessage;
		sessionRuntimeStore<MessagesStore>("t-live", "messages")?.getState().appendMessage(kept);
		await act(async () => {
			await useTabsStore.getState().closeTab("t-dead");
		});

		await act(async () => {
			emitTabStatus({ status: "starting", cwd: "/beta" } as IpcSidecarStatusPayload, "t-dead");
		});

		// Without the tombstone gate this frame falls through to the focused
		// runtime and resets its stores wholesale.
		expect(sessionRuntimeStore<MessagesStore>("t-live", "messages")?.getState().messages).toContain(kept);
	});
});

describe("subagent subscription", () => {
	it("subscribes at progress so subagent token streams never reach the shared pipe", async () => {
		const { emitTabStatus, commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-sub");
		await mount(<RpcEventsProbe />);
		// Covers the ready-status health check as well as the mount-time hydration.
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-sub");
		await flush();
		await flush();

		// `events` would forward a full-message snapshot per subagent token (gui#19).
		const levels = commandForTab.mock.calls.flatMap(([, command]) =>
			command.type === "set_subagent_subscription" ? [command.level] : [],
		);
		expect(levels.length).toBeGreaterThanOrEqual(2);
		expect(new Set(levels)).toEqual(new Set(["progress"]));
	});
});

describe("sidecar crash recovery visibility (#108)", () => {
	it("surfaces a warning toast with the crash reason once an unexpectedly crashed sidecar restarts", async () => {
		const { emitTabStatus } = installTabRoutedMockOmp();
		seedReadyTab("t-crash");
		useToastStore.setState({ toasts: [] });
		await mount(<RpcEventsProbe />);
		await flush();

		await act(async () => {
			emitTabStatus(
				{
					status: "restarting",
					cwd: "/alpha",
					message: "Exit code 3221226505 — memory allocation of 530000000 bytes failed",
					restart: { attempt: 1, maxAttempts: 3 },
				},
				"t-crash",
			);
		});
		await act(async () => {
			emitTabStatus({ status: "starting", cwd: "/alpha" }, "t-crash");
			emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-crash");
		});
		await flush();

		const toasts = useToastStore.getState().toasts;
		expect(
			toasts.some(
				item =>
					item.variant === "warning" &&
					item.message?.includes("Exit code 3221226505") &&
					item.message?.includes("~/.omp/logs/"),
			),
		).toBe(true);
	});
});

describe("late-settlement reconciliation and heartbeat redundancy (#147)", () => {
	it("auto-reconciles an uncertain /wt submission when command_output arrives late and clears the untouched draft", async () => {
		const { emitTabCommandOutput } = installTabRoutedMockOmp();
		seedReadyTab("t-wt");
		const composer = sessionRuntimeStore<ComposerStore>("t-wt", "composer")!;
		await mount(<RpcEventsProbe />);
		await flush();

		recordPendingSlashCommand("t-wt", "/wt");
		composer.getState().setDraft("/wt");
		composer.getState().markSubmissionUncertain({ text: "/wt", wireText: "/wt", isSlash: true });

		await act(async () => {
			emitTabCommandOutput({ type: "command_output", text: "Moved to worktree /tmp/wt on branch wt/1." }, "t-wt");
		});
		await flush();

		expect(composer.getState().submissionUncertain).toBe(false);
		expect(composer.getState().draft).toBe("");
		const messages = sessionRuntimeStore<MessagesStore>("t-wt", "messages")!.getState().messages;
		const cmdMsg = messages.find(msg => msg.role === "custom" && msg.customType === "command");
		expect(cmdMsg?.details).toEqual({ command: "/wt" });
		clearPendingSlashCommand("t-wt");
	});

	it("preserves user edits when reconciling an uncertain slash submission", async () => {
		const { emitTabCommandOutput } = installTabRoutedMockOmp();
		seedReadyTab("t-wt-edited");
		const composer = sessionRuntimeStore<ComposerStore>("t-wt-edited", "composer")!;
		await mount(<RpcEventsProbe />);
		await flush();

		composer.getState().markSubmissionUncertain({ text: "/wt", wireText: "/wt", isSlash: true });
		composer.getState().setDraft("follow-up prompt I typed while waiting");

		await act(async () => {
			emitTabCommandOutput({ type: "command_output", text: "Moved to worktree /tmp/wt." }, "t-wt-edited");
		});
		await flush();

		expect(composer.getState().submissionUncertain).toBe(false);
		expect(composer.getState().draft).toBe("follow-up prompt I typed while waiting");
	});

	it("auto-reconciles an uncertain normal prompt only when a matching user message arrives", async () => {
		const { emitTabBatch } = installTabRoutedMockOmp();
		seedReadyTab("t-prompt");
		const composer = sessionRuntimeStore<ComposerStore>("t-prompt", "composer")!;
		await mount(<RpcEventsProbe />);
		await flush();

		composer.getState().setDraft("ship the fix");
		composer.getState().markSubmissionUncertain({ text: "ship the fix", wireText: "ship the fix", isSlash: false });

		await act(async () => {
			emitTabBatch(
				[{ type: "message_start", message: { role: "user", content: "unrelated message", timestamp: 1 } }],
				"t-prompt",
			);
		});
		expect(composer.getState().submissionUncertain).toBe(true);
		expect(composer.getState().draft).toBe("ship the fix");

		await act(async () => {
			emitTabBatch(
				[{ type: "message_start", message: { role: "user", content: "ship the fix", timestamp: 2 } }],
				"t-prompt",
			);
		});
		expect(composer.getState().submissionUncertain).toBe(false);
		expect(composer.getState().draft).toBe("");
	});

	it("tolerates a single transient heartbeat timeout and only surfaces sidecarNoResponse on consecutive failures", async () => {
		const { emitTabStatus } = installTabRoutedMockOmp();
		seedReadyTab("t-hb");
		await mount(<RpcEventsProbe heartbeatMs={25} />);
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-hb");
		await flush();

		let calls = 0;
		vi.spyOn(window.omp.rpc, "getState").mockImplementation(async () => {
			calls += 1;
			// 1st probe fails transiently; 2nd succeeds; 3rd & 4th fail consecutively.
			if (calls === 2) return settledState({});
			return { type: "response", command: "get_state", success: false, error: "RPC timeout (30000ms): get_state" };
		});

		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 35);
			await promise;
		});
		expect(calls).toBeGreaterThanOrEqual(1);
		if (calls === 1) {
			expect(useUiStore.getState().sidecarError).toBeNull();
		}

		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 140);
			await promise;
		});
		expect(calls).toBeGreaterThanOrEqual(4);
		expect(useUiStore.getState().sidecarError).toBe(translate("events.sidecarNoResponse"));
	});

	it("suppresses heartbeat false alarms while an in-flight long RPC or composer send is active", async () => {
		const { emitTabStatus, commandForTab } = installTabRoutedMockOmp();
		seedReadyTab("t-hb-long");
		await mount(<RpcEventsProbe heartbeatMs={20} />);
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-hb-long");
		await flush();

		const longGate = Promise.withResolvers<RpcResponse>();
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation((tabId, cmd) =>
			cmd.type === "worktree_create" ? longGate.promise : original(tabId, cmd),
		);
		const longRpc = sessionRuntime("t-hb-long")!.command({ type: "worktree_create", name: "feat" });

		let probeCalls = 0;
		vi.spyOn(window.omp.rpc, "getState").mockImplementation(async () => {
			probeCalls += 1;
			return { type: "response", command: "get_state", success: false, error: "RPC timeout (30000ms): get_state" };
		});

		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 90);
			await promise;
		});
		expect(probeCalls).toBeGreaterThanOrEqual(2);
		expect(useUiStore.getState().sidecarError).toBeNull();

		longGate.resolve(success({}));
		await longRpc;
	});

	it("resets consecutive heartbeat failures when live non-batch frames arrive", async () => {
		const { emitTabStatus, emitTabBtwFrame } = installTabRoutedMockOmp();
		seedReadyTab("t-hb-live");
		await mount(<RpcEventsProbe heartbeatMs={30} />);
		emitTabStatus({ status: "ready", cwd: "/alpha" }, "t-hb-live");
		await flush();

		let probeCalls = 0;
		vi.spyOn(window.omp.rpc, "getState").mockImplementation(async () => {
			probeCalls += 1;
			// Emit a live btw frame after failure #1 so the failure counter resets before failure #2.
			if (probeCalls === 1) {
				setTimeout(() => {
					emitTabBtwFrame({ type: "btw_aside_delta", asideId: "a1", delta: "tick" }, "t-hb-live");
				}, 5);
			}
			return { type: "response", command: "get_state", success: false, error: "timeout" };
		});

		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 75);
			await promise;
		});
		expect(probeCalls).toBe(2);
		expect(useUiStore.getState().sidecarError).toBeNull();
	});

	it("reconciles compact, aside, bash, eval, agent_start, session_info cwd updates, and hydrated ground truth", async () => {
		const { emitTabBatch, emitTabBtwFrame, emitTabSessionInfo, emitTabCommandOutput, commandForTab } =
			installTabRoutedMockOmp();
		seedReadyTab("t-reconcile");
		const composer = sessionRuntimeStore<ComposerStore>("t-reconcile", "composer")!;
		const session = sessionRuntimeStore<SessionStore>("t-reconcile", "session")!;
		session.setState({ cwd: "/repo" });
		await mount(<RpcEventsProbe />);
		await flush();

		// 1. manual_compaction_start reconciles compact
		composer.getState().setDraft("/compact");
		composer.getState().markSubmissionUncertain({ text: "/compact", kind: "compact" });
		await act(async () => {
			emitTabBatch([{ type: "manual_compaction_start", mode: "compact" }], "t-reconcile");
		});
		expect(composer.getState().submissionUncertain).toBe(false);
		expect(composer.getState().draft).toBe("");

		// 2. btw_aside reconciles aside
		composer.getState().setDraft("side check");
		composer.getState().markSubmissionUncertain({ text: "side check", wireText: "side check", kind: "aside" });
		await act(async () => {
			emitTabBtwFrame(
				{
					type: "btw_aside",
					aside: { id: "a1", question: "side check", answer: "", status: "running" },
				},
				"t-reconcile",
			);
		});
		expect(composer.getState().submissionUncertain).toBe(false);
		expect(composer.getState().draft).toBe("");

		// 3. bashExecution & pythonExecution message_start reconcile bash / eval
		composer.getState().setDraft("!ls");
		composer.getState().markSubmissionUncertain({ text: "!ls", wireText: "ls", kind: "bash" });
		await act(async () => {
			emitTabBatch(
				[{ type: "message_start", message: { role: "bashExecution", command: "ls", timestamp: 1 } }],
				"t-reconcile",
			);
		});
		expect(composer.getState().submissionUncertain).toBe(false);

		composer.getState().setDraft("$ 1+1");
		composer.getState().markSubmissionUncertain({ text: "$ 1+1", wireText: "1+1", kind: "eval" });
		await act(async () => {
			emitTabBatch(
				[{ type: "message_end", message: { role: "pythonExecution", code: "1+1", timestamp: 2 } }],
				"t-reconcile",
			);
		});
		expect(composer.getState().submissionUncertain).toBe(false);

		// 4. agent_start reconciles resume
		composer.getState().setDraft(".");
		composer.getState().markSubmissionUncertain({ text: ".", kind: "resume" });
		await act(async () => {
			emitTabBatch([{ type: "agent_start" }], "t-reconcile");
		});
		expect(composer.getState().submissionUncertain).toBe(false);

		// 5. session_info_update applies cwd & sessionFile, reconciles cwd_changed, and triggers hydration
		composer.getState().setDraft("/wt feat");
		composer.getState().markSubmissionUncertain({ text: "/wt feat", kind: "slash", originCwd: "/repo" });
		const baseImpl = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation((tabId, cmd) =>
			cmd.type === "get_state"
				? Promise.resolve(
						success({
							sessionId: "s1",
							sessionName: null,
							sessionFile: "/sessions/moved.jsonl",
							cwd: "/repo-wt",
							isStreaming: false,
							isCompacting: false,
							contextUsage: null,
							messageCount: 0,
							queuedMessageCount: 0,
							planModeEnabled: false,
							todoPhases: [],
						}),
					)
				: baseImpl(tabId, cmd),
		);
		commandForTab.mockClear();
		await act(async () => {
			emitTabSessionInfo(
				{ type: "session_info_update", cwd: "/repo-wt", sessionFile: "/sessions/moved.jsonl" },
				"t-reconcile",
			);
		});
		await flush();
		expect(session.getState().cwd).toBe("/repo-wt");
		expect(session.getState().sessionFile).toBe("/sessions/moved.jsonl");
		expect(composer.getState().submissionUncertain).toBe(false);
		expect(commandForTab.mock.calls.some(([, c]) => c.type === "get_state")).toBe(true);

		// 6. Relocation command_output hydrates even when submission was NOT uncertain
		commandForTab.mockClear();
		await act(async () => {
			emitTabCommandOutput({ type: "command_output", text: "Moved session to /other/path" }, "t-reconcile");
		});
		await flush();
		expect(commandForTab.mock.calls.some(([, c]) => c.type === "get_state")).toBe(true);

		// 7. hydrateTabSession reconciles uncertain prompt against hydrated trailing transcript
		const original = commandForTab.getMockImplementation()!;
		commandForTab.mockImplementation((tabId, cmd) => {
			if (cmd.type === "get_transcript_page") {
				return Promise.resolve(
					success({
						messages: [
							{ role: "user", entryId: "u-hydrated", content: "hydrated prompt", timestamp: 10 },
							{
								role: "assistant",
								entryId: "a-hydrated",
								content: [{ type: "text", text: "reply" }],
								timestamp: 11,
							},
						],
						totalMessages: 2,
					}),
				);
			}
			return original(tabId, cmd);
		});
		composer.getState().setDraft("hydrated prompt");
		composer.getState().markSubmissionUncertain({
			text: "hydrated prompt",
			wireText: "hydrated prompt",
			kind: "prompt",
		});
		await hydrateTabSession("t-reconcile");
		expect(composer.getState().submissionUncertain).toBe(false);
		expect(composer.getState().draft).toBe("");
	});
});
