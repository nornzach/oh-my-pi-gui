/**
 * InputArea interaction contracts: queue shorthand routing and nested
 * run-settings portals. The latter protects option clicks from the parent
 * menu's outside-dismiss listener.
 */
import { parseHTML } from "linkedom";
import { Bot } from "lucide-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { AgentMessage, RpcCollabState, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { IS_MAC } from "../../lib/keymap";
import { clearPastes, expandPasteMarkers, pasteMarkerText, storePaste } from "../../lib/paste-blobs";
import { useBtwStore } from "../../stores/btw";
import { useComposerStore } from "../../stores/composer";
import { useInputHistoryStore } from "../../stores/input-history";
import { useMessagesStore } from "../../stores/messages";
import { useModelStore } from "../../stores/model";
import { useQueueStore } from "../../stores/queue";
import { useSessionStore } from "../../stores/session";
import {
	deleteSessionRuntime,
	SessionRuntimeProvider,
	sessionRuntime,
	setFocusedSessionRuntime,
	withSessionRuntime,
} from "../../stores/session-runtime-context";
import { useSettingsStore } from "../../stores/settings";
import { createTabRuntime, releaseTabPastes, replaceTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { DockCard } from "../chat/dock/DockCard";
import { InputArea } from "./InputArea";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const elementPrototype = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof elementPrototype.focus !== "function") elementPrototype.focus = () => {};
if (typeof elementPrototype.scrollIntoView !== "function") elementPrototype.scrollIntoView = () => {};
if (typeof elementPrototype.setSelectionRange !== "function") {
	elementPrototype.setSelectionRange = function (
		this: { selectionStart: number; selectionEnd: number },
		start: number,
		end: number,
	) {
		this.selectionStart = start;
		this.selectionEnd = end;
	};
}
elementPrototype.getBoundingClientRect = () => ({
	bottom: 0,
	height: 0,
	left: 0,
	right: 0,
	top: 0,
	width: 0,
	x: 0,
	y: 0,
	toJSON: () => ({}),
});
Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });

interface TestElement {
	textContent: string | null;
	remove(): void;
	dispatchEvent(event: object): boolean;
	getAttribute(name: string): string | null;
}

const ok = (data?: unknown) => ({ type: "response" as const, command: "x", success: true as const, data });

let container: TestElement;
let root: Root;
let followUp: Mock;
let steer: Mock;
let prompt: Mock;
let setThinkingLevel: Mock;
let setSetting: Mock;
let setPlanMode: Mock;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

/** Set a controlled input's value and drive its React onChange contract. */
async function typeInto(element: TestElement, value: string): Promise<void> {
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	if (descriptor?.set) descriptor.set.call(element, value);
	else (element as unknown as { value: string }).value = value;
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	if (!props?.onChange) throw new Error("textarea onChange not found");
	await act(async () => props.onChange?.({ target: element, currentTarget: element }));
}

/** The modifier flags that make a send a follow-up on this platform. */
const followUpModifier = { metaKey: IS_MAC, ctrlKey: !IS_MAC };

/** Drive the textarea's React onKeyDown with an Enter press. */
async function pressEnter(
	element: TestElement,
	modifiers: { metaKey?: boolean; ctrlKey?: boolean } = {},
): Promise<void> {
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey
		? (record[propsKey] as { onKeyDown?: (event: Record<string, unknown>) => void } | undefined)
		: undefined;
	if (!props?.onKeyDown) throw new Error("textarea onKeyDown not found");
	await act(async () =>
		props.onKeyDown?.({
			key: "Enter",
			shiftKey: false,
			ctrlKey: false,
			metaKey: false,
			altKey: false,
			...modifiers,
			nativeEvent: { isComposing: false },
			keyCode: 13,
			preventDefault: () => {},
		}),
	);
}

async function click(element: TestElement): Promise<void> {
	await act(async () => {
		element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
	});
}

async function pointerDown(element: TestElement): Promise<void> {
	await act(async () => {
		element.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
	});
}

function buttonWithText(text: string): TestElement | undefined {
	const buttons = Array.from(document.querySelectorAll("button")) as unknown as TestElement[];
	return buttons.find(button => button.textContent?.trim().startsWith(text));
}

/** The composer's secondary inputs (attach, editor, history) live behind its "+" menu. */
async function chooseFromAddMenu(label: string): Promise<void> {
	const add = document.querySelector('button[aria-label="Add to message"]') as unknown as TestElement | null;
	if (!add) throw new Error("add menu trigger missing");
	await click(add);
	const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as unknown as TestElement[];
	const item = items.find(candidate => candidate.textContent?.trim().startsWith(label));
	if (!item) throw new Error(`add menu item missing: ${label}`);
	await click(item);
}

function setWindowWidth(width: number): void {
	Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

function findTextarea(): TestElement {
	const textarea = document.querySelector("textarea") as unknown as TestElement | null;
	if (!textarea) throw new Error("composer textarea not found");
	return textarea;
}

async function mount(withRuntime = false): Promise<void> {
	followUp = vi.fn(async () => ok());
	steer = vi.fn(async () => ok());
	prompt = vi.fn(async () => ok());
	setThinkingLevel = vi.fn(async (level: string) => ok({ thinkingLevel: level, thinkingConfigured: level }));
	setSetting = vi.fn(async (_path: string, value: unknown) => ok({ value, provenance: { layers: ["global"] } }));
	setPlanMode = vi.fn(async (enabled: boolean) => ok({ enabled }));
	(window as unknown as Record<string, unknown>).omp = {
		fs: { list: vi.fn(async () => ({ entries: [] })) },
		events: { onCommandsUpdate: vi.fn(() => () => {}), onConfigUpdate: vi.fn(() => () => {}) },
		prefs: { set: vi.fn(async () => ({})), get: vi.fn(async () => []) },
		rpc: {
			getAvailableCommands: vi.fn(async () => ok({ commands: [] })),
			getSettings: vi.fn(async () => ok({ values: {} })),
			getQueue: vi.fn(async () => ok({ steering: [], followUp: [] })),
			followUp,
			steer,
			prompt,
			abort: vi.fn(async () => ok()),
			setThinkingLevel,
			setSetting,
			setPlanMode,
		},
	};
	useModelStore.setState({
		thinkingLevel: "high",
		thinkingConfigured: "high",
		availableThinkingLevels: ["low", "medium", "high", "xhigh", "max"],
	});
	useSessionStore.setState({
		status: "ready",
		isStreaming: true,
		queuedMessageCount: 0,
		cwd: "/tmp",
		sessionId: "s1",
		sessionName: null,
	});
	useTabsStore.setState({
		tabs: [
			{ kind: "agent", id: "t0", cwd: "/tmp", status: "ready", unreadDone: false },
			{ kind: "agent", id: "t1", cwd: "/other", status: "ready", unreadDone: false },
		],
		activeTabId: "t0",
		bundles: new Map(),
	});
	const runtime = withRuntime ? createTabRuntime("t0") : null;
	if (runtime) {
		setFocusedSessionRuntime("t0");
		withSessionRuntime("t0", () =>
			useSessionStore.setState({ status: "ready", sessionId: "before-restart", cwd: "/tmp" }),
		);
		window.omp.rpc.commandForTab = vi.fn(async (_tabId, command) => {
			if (command.type === "prompt") return prompt(command.message, command.images);
			if (command.type === "get_queue") return ok({ steering: [], followUp: [] });
			if (command.type === "get_state")
				return ok({
					sessionId: useSessionStore.getState().sessionId,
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
			return ok({});
		});
	}
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				{runtime ? (
					<SessionRuntimeProvider runtime={runtime}>
						<InputArea />
					</SessionRuntimeProvider>
				) : (
					<InputArea />
				)}
			</I18nProvider>,
		);
	});
	await flush();
}

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useSessionStore.getState().reset();
	useMessagesStore.getState().reset();
	useModelStore.getState().reset();
	useComposerStore.getState().reset();
	clearPastes();
	useBtwStore.getState().reset();
	useInputHistoryStore.setState({ entries: [], navIndex: -1, navDraft: "", navContext: undefined });
	useQueueStore.getState().setFromFrame({ steering: [], followUp: [] });
	useSettingsStore.getState().reset();
	useTabsStore.getState().reset();
	useUiStore.getState().closeComposerEditor();
	useUiStore.getState().closeFilePreview();
	useUiStore.setState({ chatImagePopup: true });
	setWindowWidth(1200);
	vi.restoreAllMocks();
});

describe("InputArea side-question shortcut", () => {
	it("shows the BTW badge and sends through the originating tab's side-question store", async () => {
		await mount(true);
		const command = vi.mocked(window.omp.rpc.commandForTab);
		command.mockImplementation(async (_tabId, request) => {
			if (request.type === "btw")
				return ok({
					record: {
						id: "topic-1",
						question: request.question,
						answer: "",
						createdAt: 1,
						updatedAt: 1,
						status: "running",
					},
				});
			return ok({});
		});
		await typeInto(findTextarea(), "? Why did this fail?");
		expect(
			document.querySelector(`[title="Ask a side question, or browse this session's side questions"]`)?.textContent,
		).toContain("Side Question");
		await pressEnter(findTextarea());
		await flush();

		expect(command).toHaveBeenCalledWith("t0", { type: "btw", question: "Why did this fail?" }, undefined);
		expect(useUiStore.getState().panelTab).toBe("btw");
		expect(useComposerStore.getState().draft).toBe("");
		expect(useBtwStore.getState().selectedId).toBe("topic-1");
		expect(prompt).not.toHaveBeenCalled();
		expect(steer).not.toHaveBeenCalled();
		expect(followUp).not.toHaveBeenCalled();
	});

	it("restores a rejected side question and retains attachments", async () => {
		await mount(true);
		const file = { name: "source.ts", mention: "@source.ts" };
		const image = {
			content: { type: "image" as const, data: "abc", mimeType: "image/png" },
			preview: "data:image/png;base64,abc",
		};
		await act(async () => {
			useComposerStore.getState().addFiles([file]);
			useComposerStore.getState().setImages([image]);
		});
		const command = vi.mocked(window.omp.rpc.commandForTab);
		command.mockResolvedValue({ type: "response", command: "btw", success: false, error: "Already running" });
		await typeInto(findTextarea(), "? Check this");
		await pressEnter(findTextarea());
		await flush();

		expect(command).toHaveBeenCalledWith(
			"t0",
			{ type: "btw", question: "Check this @source.ts", images: [image.content] },
			undefined,
		);
		expect(useComposerStore.getState().draft).toBe("? Check this");
		expect(useComposerStore.getState().files).toEqual([file]);
		expect(useComposerStore.getState().images).toEqual([image]);
		expect(useComposerStore.getState().sending).toBe(false);
		expect(useInputHistoryStore.getState().entries).toEqual([]);
	});

	it("leaves a bare ? in the composer and preserves queued question text", async () => {
		await mount();
		await typeInto(findTextarea(), "?");
		await pressEnter(findTextarea());
		expect(useComposerStore.getState().draft).toBe("?");
		expect(steer).not.toHaveBeenCalled();

		await typeInto(findTextarea(), "=> ? queued question");
		await pressEnter(findTextarea());
		await flush();
		expect(followUp).toHaveBeenCalledWith("? queued question", []);
	});
});

describe("InputArea queue shorthand submit", () => {
	it("restores an unacknowledged send after process recovery and blocks duplicate submission", async () => {
		await mount(true);
		const file = { name: "drawing 1.dwg", mention: '@"drawing 1.dwg"' };
		await act(async () => useComposerStore.getState().addFiles([file]));
		const pending = Promise.withResolvers<RpcResponse>();
		prompt.mockReturnValueOnce(pending.promise);
		await typeInto(findTextarea(), "preserve in-flight input");
		await pressEnter(findTextarea());
		await flush();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledWith('preserve in-flight input @"drawing 1.dwg"', []);
		await typeInto(findTextarea(), "next draft");
		const recovering = withSessionRuntime("t0", () => useComposerStore.getState());
		expect(recovering.sending).toBe(true);
		// The restart retains the task while the unsaved Core session receives a new id.
		await act(async () => {
			sessionRuntime("t0")!.recovering = true;
			useSessionStore.getState().reset();
			const replacement = replaceTabRuntime("t0");
			setFocusedSessionRuntime("t0");
			useSessionStore.setState({ status: "ready", sessionId: "recovered-session", cwd: "/tmp" });
			replacement.recovering = false;
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={replacement}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		pending.resolve({
			type: "response",
			command: "prompt",
			success: false,
			code: "rpc_delivery_unknown",
			error: "Process restarted before acknowledgement",
		});
		await flush();
		expect(useComposerStore.getState().draft).toBe("preserve in-flight input\nnext draft");
		expect(useComposerStore.getState().files).toEqual([file]);
		expect(useComposerStore.getState().submissionUncertain).toBe(true);
		expect(useComposerStore.getState().sending).toBe(false);
		await pressEnter(findTextarea());
		await flush();
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("enables the platform spellcheck and autocorrect pipeline", async () => {
		await mount();
		const textarea = findTextarea();
		const propsKey = Object.getOwnPropertyNames(textarea).find(key => key.startsWith("__reactProps$"));
		const props = propsKey
			? ((textarea as unknown as Record<string, unknown>)[propsKey] as Record<string, unknown>)
			: undefined;
		expect(props?.spellCheck).toBe(true);
		expect(props?.autoCorrect).toBe("on");
		expect(props?.autoCapitalize).toBe("sentences");
	});

	it("routes `-> text` to followUp with the prefix stripped while streaming", async () => {
		await mount();
		await typeInto(findTextarea(), "-> ord alpha");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp).toHaveBeenCalledWith("ord alpha", []);
		expect(steer).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	it("routes `=> text` the same way while streaming", async () => {
		await mount();
		await typeInto(findTextarea(), "=> ship it");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(followUp).toHaveBeenCalledWith("ship it", []);
		expect(steer).not.toHaveBeenCalled();
	});

	it("preserves only the unacknowledged queue remainder and prevents retry after transport loss", async () => {
		await mount();
		followUp.mockResolvedValueOnce(ok()).mockRejectedValueOnce(new Error("transport disconnected"));
		await typeInto(findTextarea(), "=>\n1. accepted\n2. uncertain\n3. unsent");
		await pressEnter(findTextarea());
		await flush();
		await flush();
		expect(followUp).toHaveBeenCalledTimes(2);
		expect(useComposerStore.getState().draft).toBe("=>\n1. uncertain\n2. unsent");
		expect(useComposerStore.getState().submissionUncertain).toBe(true);
		await pressEnter(findTextarea());
		await flush();
		expect(followUp).toHaveBeenCalledTimes(2);
	});

	it("splits an enumerated list into one followUp per item while streaming", async () => {
		await mount();
		await typeInto(findTextarea(), "->\n1. alpha\n2. beta");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(followUp).toHaveBeenCalledTimes(2);
		expect(followUp).toHaveBeenNthCalledWith(1, "alpha", []);
		expect(followUp).toHaveBeenNthCalledWith(2, "beta", undefined);
		expect(steer).not.toHaveBeenCalled();
	});

	it("starts immediately as a followUp-behavior prompt when idle", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		await typeInto(findTextarea(), "-> ord alpha");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(prompt).toHaveBeenCalledWith("ord alpha", [], "followUp");
		expect(followUp).not.toHaveBeenCalled();
		expect(steer).not.toHaveBeenCalled();
	});

	it("still steers a plain (non-shorthand) message while streaming", async () => {
		await mount();
		await typeInto(findTextarea(), "plain guidance");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(steer).toHaveBeenCalledWith("plain guidance", []);
		expect(followUp).not.toHaveBeenCalled();
	});

	it("renders an idle prompt before its RPC settles and replaces the local echo on delivery", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		const deferred = Promise.withResolvers<RpcResponse>();
		prompt.mockReturnValueOnce(deferred.promise);
		await typeInto(findTextarea(), "slow network prompt");

		await pressEnter(findTextarea());
		await flush();

		expect(prompt).toHaveBeenCalledWith("slow network prompt", []);
		expect(useMessagesStore.getState().liveMessages).toMatchObject([
			{
				role: "user",
				content: [{ type: "text", text: "slow network prompt" }],
				optimistic: true,
			},
		]);

		const delivered: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "slow network prompt" }],
			timestamp: 2,
			entryId: "user-entry",
		};
		await act(async () =>
			useMessagesStore.getState().applyEvents([
				{ type: "message_start", message: delivered },
				{ type: "message_end", message: delivered },
			]),
		);
		expect(useMessagesStore.getState().messages).toEqual([]);
		expect(useMessagesStore.getState().liveMessages).toEqual([
			{ ...delivered, optimistic: true, optimisticDelivered: true, optimisticAfterEntryId: null },
		]);
		expect(useMessagesStore.getState().streamingMessage).toBeNull();
		await act(async () => useMessagesStore.getState().applyEvents([{ type: "agent_end", messages: [delivered] }]));
		expect(useMessagesStore.getState().messages).toEqual([delivered]);
		expect(useMessagesStore.getState().liveMessages).toEqual([]);

		deferred.resolve(ok());
		await flush();
	});

	it("does not dispatch a deferred prompt through a tab selected after Enter", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		await typeInto(findTextarea(), "stay in t0");
		vi.useFakeTimers();
		try {
			await pressEnter(findTextarea());
			useTabsStore.setState({ activeTabId: "t1" });
			await act(async () => {
				vi.runOnlyPendingTimers();
				await Promise.resolve();
			});
		} finally {
			vi.useRealTimers();
		}

		expect(prompt).not.toHaveBeenCalled();
	});

	it("does not dispatch or restore a deferred prompt after the tab replaces its session", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		await typeInto(findTextarea(), "old session message");
		vi.useFakeTimers();
		try {
			await pressEnter(findTextarea());
			await act(async () => useSessionStore.setState({ sessionId: "s2" }));
			await act(async () => {
				vi.runOnlyPendingTimers();
				await Promise.resolve();
			});
		} finally {
			vi.useRealTimers();
		}

		expect(prompt).not.toHaveBeenCalled();
		expect(useComposerStore.getState().draft).toBe("");
	});

	it("stops a multi-item queue before a later item can cross into another tab", async () => {
		await mount();
		const first = Promise.withResolvers<RpcResponse>();
		followUp.mockReturnValueOnce(first.promise);
		await typeInto(findTextarea(), "->\n1. alpha\n2. beta");
		await pressEnter(findTextarea());
		expect(followUp).toHaveBeenCalledTimes(1);

		useTabsStore.setState({ activeTabId: "t1" });
		first.resolve(ok());
		await flush();
		await flush();

		expect(followUp).toHaveBeenCalledTimes(1);
	});
});

describe("InputArea follow-up send", () => {
	const sendButton = () =>
		document.querySelector("button.omp-send-button:not(.omp-send-button--secondary)") as unknown as TestElement;
	/** Press or release the platform's follow-up modifier anywhere in the window. */
	const holdModifier = async (held: boolean) => {
		await act(async () => {
			window.dispatchEvent(
				Object.assign(new Event(held ? "keydown" : "keyup"), {
					key: IS_MAC ? "Meta" : "Control",
					altKey: false,
					metaKey: IS_MAC && held,
					ctrlKey: !IS_MAC && held,
				}),
			);
		});
	};

	it("queues a follow-up on the platform modifier with Enter or a send click while a turn runs", async () => {
		await mount();
		await typeInto(findTextarea(), "then rerun the suite");
		await pressEnter(findTextarea(), followUpModifier);
		await flush();
		await flush();
		expect(followUp).toHaveBeenCalledWith("then rerun the suite", []);

		await typeInto(findTextarea(), "and update the docs");
		await act(async () => {
			sendButton().dispatchEvent(
				Object.assign(new Event("click", { bubbles: true, cancelable: true }), {
					altKey: false,
					...followUpModifier,
				}),
			);
		});
		await flush();
		await flush();
		expect(followUp).toHaveBeenLastCalledWith("and update the docs", []);
		expect(steer).not.toHaveBeenCalled();
	});

	it("previews a follow-up while the modifier is held, until it is released or the window loses focus", async () => {
		await mount();
		await typeInto(findTextarea(), "then rerun the suite");
		expect(document.querySelector("[role='status']")).toBeNull();

		await holdModifier(true);
		expect(document.querySelector("[role='status']")?.textContent).toBe("Follow-up");
		expect(sendButton().getAttribute("aria-label")).toBe("Send as follow-up");

		await holdModifier(false);
		expect(document.querySelector("[role='status']")).toBeNull();
		expect(sendButton().getAttribute("aria-label")).toBe("Send (Enter)");

		// The release of a modifier held while leaving the window never arrives.
		await holdModifier(true);
		await act(async () => {
			window.dispatchEvent(new Event("blur"));
		});
		expect(document.querySelector("[role='status']")).toBeNull();
	});

	it("shows no follow-up preview while idle, where every send starts a turn", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		await typeInto(findTextarea(), "start here");

		await holdModifier(true);
		expect(document.querySelector("[role='status']")).toBeNull();
	});
});

describe("InputArea prompt history", () => {
	// ↑ recall replays text into the composer, so an entry is a promise that
	// pressing Enter again sends exactly that. Anything the sidecar never
	// accepted must stay out of the list.
	it("records a prompt once the sidecar accepts it", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		await typeInto(findTextarea(), "delivered prompt");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(prompt).toHaveBeenCalledWith("delivered prompt", []);
		expect(useInputHistoryStore.getState().entries.map(entry => entry.prompt)).toEqual(["delivered prompt"]);
	});

	it("records expanded paste content so history recall resends the original text", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		const blob = storePaste("alpha\nbravo");
		await typeInto(findTextarea(), `summary ${pasteMarkerText(blob.id, blob.content)}`);
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(prompt).toHaveBeenCalledWith("summary alpha\nbravo", []);
		expect(useInputHistoryStore.getState().entries.map(entry => entry.prompt)).toEqual(["summary alpha\nbravo"]);
		const recalled = useInputHistoryStore.getState().prev("", { cwd: "/tmp", owner: "t0:s1" });
		expect(recalled).toBe("summary alpha\nbravo");
		await typeInto(findTextarea(), recalled ?? "");
		await pressEnter(findTextarea());
		await flush();
		await flush();
		expect(prompt).toHaveBeenLastCalledWith("summary alpha\nbravo", []);
	});

	it("drops paste blobs when the sending tab closes before the RPC settles", async () => {
		await mount(true);
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		const blob = storePaste("alpha\nbravo");
		const marker = pasteMarkerText(blob.id, blob.content);
		await typeInto(findTextarea(), marker);
		const pending = Promise.withResolvers<RpcResponse>();
		prompt.mockReturnValueOnce(pending.promise);
		await pressEnter(findTextarea());
		await vi.waitFor(() => expect(prompt).toHaveBeenCalledWith("alpha\nbravo", []));

		releaseTabPastes("t0");
		deleteSessionRuntime("t0");
		pending.resolve({ type: "response", command: "prompt", success: true, data: {} });
		await flush();
		await flush();

		expect(expandPasteMarkers(marker)).toBe(marker);
	});

	it("keeps a refused prompt out of history", async () => {
		await mount();
		await act(async () => useSessionStore.setState({ isStreaming: false }));
		prompt.mockReturnValueOnce(
			Promise.resolve<RpcResponse>({ type: "response", command: "prompt", success: false, error: "busy" }),
		);
		await typeInto(findTextarea(), "refused prompt");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(prompt).toHaveBeenCalledTimes(1);
		expect(useInputHistoryStore.getState().entries).toEqual([]);
	});

	it("keeps a session-switch blocked by a running turn out of history", async () => {
		await mount();
		await typeInto(findTextarea(), "/new");
		await pressEnter(findTextarea());
		await flush();

		expect(prompt).not.toHaveBeenCalled();
		expect(useInputHistoryStore.getState().entries).toEqual([]);
	});

	it("does not record a shorthand whose remaining items were never dispatched", async () => {
		await mount();
		followUp.mockRejectedValueOnce(new Error("transport disconnected"));
		await typeInto(findTextarea(), "=>\n1. alpha\n2. beta");
		await pressEnter(findTextarea());
		await flush();
		await flush();

		expect(followUp).toHaveBeenCalledTimes(1);
		expect(useInputHistoryStore.getState().entries).toEqual([]);
	});

	it("opens history search from the composer's add menu", async () => {
		await mount();
		await chooseFromAddMenu("History");
		expect(document.querySelector('[role="dialog"][aria-label="History"]')).not.toBeNull();
	});
});

describe("InputArea composer prediction (omp 19)", () => {
	it("shows the predicted next message over the idle, empty composer and inserts it on Tab without sending", async () => {
		await mount();
		const command = vi.fn(async () => ok());
		(window.omp.rpc as unknown as { command: typeof command }).command = command;
		await act(async () => {
			useSessionStore.setState({ isStreaming: false });
			useComposerStore.getState().setPredictions(["run the tests", "review the diff"]);
		});
		await flush();

		const textarea = findTextarea();
		expect(textarea.getAttribute("placeholder")).toBe("run the tests");
		const setSelectionRange = vi.fn();
		Object.assign(textarea, { setSelectionRange });
		expect(command).toHaveBeenCalledWith({ type: "composer_prediction_feedback", action: "shown" });

		const propsKey = Object.getOwnPropertyNames(textarea).find(key => key.startsWith("__reactProps$"));
		const props = (textarea as unknown as Record<string, { onKeyDown?: (event: object) => void }>)[propsKey ?? ""];
		await act(async () =>
			props?.onKeyDown?.({
				key: "Tab",
				shiftKey: false,
				ctrlKey: false,
				metaKey: false,
				altKey: false,
				nativeEvent: { isComposing: false },
				preventDefault: () => {},
			}),
		);
		await flush();
		expect(setSelectionRange).toHaveBeenCalledWith("run the tests".length, "run the tests".length);
		expect(useComposerStore.getState().draft).toBe("run the tests");
		expect(command).toHaveBeenCalledWith({ type: "composer_prediction_feedback", action: "accepted", rank: 0 });
		const nextProps = (textarea as unknown as Record<string, { onKeyDown?: (event: object) => void }>)[
			propsKey ?? ""
		];
		await act(async () =>
			nextProps.onKeyDown?.({ key: "Tab", nativeEvent: { isComposing: false }, preventDefault: () => {} }),
		);
		expect(useComposerStore.getState().draft).toBe("review the diff");
		expect(command).toHaveBeenCalledWith({ type: "composer_prediction_feedback", action: "accepted", rank: 1 });
		expect(prompt).not.toHaveBeenCalled();
	});
});

describe("InputArea transcript quote", () => {
	it("inserts a quote at the caret the textarea kept after losing focus (#54)", async () => {
		await mount();
		await typeInto(findTextarea(), "First point.Second point.");
		const setSelectionRange = vi.fn();
		Object.assign(findTextarea(), { setSelectionRange });
		// Selecting the excerpt moved focus to the transcript; the blurred textarea
		// still remembers where the reply was being written.
		Object.defineProperty(findTextarea(), "selectionStart", { configurable: true, value: "First point.".length });
		(document.activeElement as unknown as { blur?: () => void } | null)?.blur?.();
		await act(async () => {
			window.dispatchEvent(new CustomEvent("omp:quote-composer", { detail: { quote: "> quoted", tabId: "t0" } }));
		});
		await flush();
		expect(useComposerStore.getState().draft).toBe("First point.\n\n> quoted\n\nSecond point.");
		const caretAfterQuote = "First point.\n\n> quoted\n\n".length;
		expect(setSelectionRange).toHaveBeenCalledWith(caretAfterQuote, caretAfterQuote);
	});

	it("ignores a quote addressed to another tab", async () => {
		await mount();
		await typeInto(findTextarea(), "draft");
		await act(async () => {
			window.dispatchEvent(new CustomEvent("omp:quote-composer", { detail: { quote: "> other", tabId: "t1" } }));
		});
		expect(useComposerStore.getState().draft).toBe("draft");
	});
});

describe("InputArea draft editor", () => {
	// ⌃G alone was undiscoverable: the full-screen editor had no visible entry
	// point, and both entries must hand it the expanded draft — a marker pasted
	// into the editor would come back as literal "[Paste #1…]" text.

	async function pressCtrlG(): Promise<void> {
		const textarea = findTextarea();
		const propsKey = Object.getOwnPropertyNames(textarea).find(key => key.startsWith("__reactProps$"));
		const props = propsKey
			? ((textarea as unknown as Record<string, unknown>)[propsKey] as {
					onKeyDown?: (event: Record<string, unknown>) => void;
				})
			: undefined;
		if (!props?.onKeyDown) throw new Error("textarea onKeyDown not found");
		await act(async () =>
			props.onKeyDown?.({
				key: "g",
				shiftKey: false,
				ctrlKey: true,
				metaKey: false,
				altKey: false,
				nativeEvent: { isComposing: false },
				preventDefault: () => {},
			}),
		);
	}

	it("opens the editor from the add menu with paste markers resolved", async () => {
		await mount();
		const blob = storePaste("alpha\nbravo");
		await typeInto(findTextarea(), `summary ${pasteMarkerText(blob.id, blob.content)}`);
		await chooseFromAddMenu(translate("editor.title"));

		expect(useUiStore.getState().composerEditorOpen).toBe(true);
		expect(useUiStore.getState().composerEditorInitial).toBe("summary alpha\nbravo");
	});

	it("opens the same expanded draft from the ⌃G chord", async () => {
		await mount();
		const blob = storePaste("alpha\nbravo");
		await typeInto(findTextarea(), `summary ${pasteMarkerText(blob.id, blob.content)}`);
		await pressCtrlG();

		expect(useUiStore.getState().composerEditorOpen).toBe(true);
		expect(useUiStore.getState().composerEditorInitial).toBe("summary alpha\nbravo");
	});
});

describe("InputArea paste tray", () => {
	it("shows folded pastes and expands only the selected one inline", async () => {
		await mount();
		const first = storePaste("alpha\nbravo");
		const second = storePaste("charlie\ndelta");
		await typeInto(
			findTextarea(),
			`summary ${pasteMarkerText(first.id, first.content)}\n${pasteMarkerText(second.id, second.content)}`,
		);

		const tray = document.querySelector("[data-composer-pastes]");
		expect(tray?.textContent).toContain("alpha");
		expect(tray?.textContent).toContain("charlie");
		const expand = tray?.querySelector(
			`button[aria-label="${translate("input.paste.expandLabel", { id: first.id })}"]`,
		);
		if (!expand) throw new Error("paste expand action missing");
		await click(expand);
		await flush();

		expect(useComposerStore.getState().draft).toBe(
			`summary alpha\nbravo\n${pasteMarkerText(second.id, second.content)}`,
		);
		expect(document.querySelector(`[data-composer-paste^="${first.id}:"]`)).toBeNull();
		expect(document.querySelector(`[data-composer-paste^="${second.id}:"]`)).not.toBeNull();
	});

	it("expands a paste for editing and selects its content in the composer", async () => {
		await mount();
		const blob = storePaste("alpha\nbravo");
		const prefix = "summary ";
		await typeInto(findTextarea(), `${prefix}${pasteMarkerText(blob.id, blob.content)}`);

		const edit = document.querySelector(
			`button[aria-label="${translate("input.paste.editLabel", { id: blob.id })}"]`,
		);
		if (!edit) throw new Error("paste edit action missing");
		await click(edit);
		await flush();

		const textarea = findTextarea() as unknown as { selectionStart: number; selectionEnd: number };
		expect(useComposerStore.getState().draft).toBe("summary alpha\nbravo");
		expect(textarea.selectionStart).toBe(prefix.length);
		expect(textarea.selectionEnd).toBe(prefix.length + blob.content.length);
	});

	it("removes a folded paste without consuming another paste", async () => {
		await mount();
		const first = storePaste("alpha\nbravo");
		const second = storePaste("charlie\ndelta");
		await typeInto(
			findTextarea(),
			`${pasteMarkerText(first.id, first.content)}\n${pasteMarkerText(second.id, second.content)}`,
		);

		const remove = document.querySelector(
			`button[aria-label="${translate("input.paste.removeLabel", { id: first.id })}"]`,
		);
		if (!remove) throw new Error("paste remove action missing");
		await click(remove);
		await flush();

		expect(useComposerStore.getState().draft).toBe(pasteMarkerText(second.id, second.content));
		expect(document.querySelector(`[data-composer-paste^="${first.id}:"]`)).toBeNull();
		expect(document.querySelector(`[data-composer-paste^="${second.id}:"]`)).not.toBeNull();
	});

	it("keeps repeated references to the same paste independent", async () => {
		await mount();
		const blob = storePaste("alpha\nbravo");
		const marker = pasteMarkerText(blob.id, blob.content);
		await typeInto(findTextarea(), `${marker}\n${marker}`);

		const chips = Array.from(document.querySelectorAll(`[data-composer-paste^="${blob.id}:"]`));
		expect(chips).toHaveLength(2);
		const secondEditLabel = `${translate("input.paste.editLabel", { id: blob.id })} · ${translate("input.paste.occurrence", { occurrence: 2 })}`;
		const edit = document.querySelector(`button[aria-label="${secondEditLabel}"]`);
		if (!edit) throw new Error("repeated paste edit action missing");
		await click(edit);
		await flush();

		expect(useComposerStore.getState().draft).toBe(`${marker}\nalpha\nbravo`);
		expect(document.querySelectorAll(`[data-composer-paste^="${blob.id}:"]`)).toHaveLength(1);
	});

	it("disables paste controls in read-only collaboration", async () => {
		await mount();
		const collab: RpcCollabState = { role: "guest", readOnly: true, participants: [] };
		await act(async () => useSessionStore.setState({ collab }));
		const blob = storePaste("alpha\nbravo");
		await act(async () => useComposerStore.getState().setDraft(pasteMarkerText(blob.id, blob.content)));
		await flush();

		for (const key of ["input.paste.editLabel", "input.paste.expandLabel", "input.paste.removeLabel"] as const) {
			const button = document.querySelector(`button[aria-label="${translate(key, { id: blob.id })}"]`);
			expect(button?.getAttribute("disabled")).not.toBeNull();
		}
	});

	it("does not apply a stale selection after the session changes", async () => {
		await mount();
		const blob = storePaste("alpha\nbravo");
		await typeInto(findTextarea(), `summary ${pasteMarkerText(blob.id, blob.content)}`);
		let pendingFrame: FrameRequestCallback | undefined;
		vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(callback => {
			pendingFrame = callback;
			return 0;
		});
		const edit = document.querySelector(
			`button[aria-label="${translate("input.paste.editLabel", { id: blob.id })}"]`,
		);
		if (!edit) throw new Error("paste edit action missing");
		await click(edit);
		await act(async () => useSessionStore.setState({ sessionId: "another-session" }));
		expect(pendingFrame).toBeDefined();
		await act(async () => pendingFrame?.(0));

		const textarea = findTextarea() as unknown as { selectionStart?: number; selectionEnd?: number };
		expect(textarea.selectionStart).toBeUndefined();
		expect(textarea.selectionEnd).toBeUndefined();
	});

	it("expands every folded paste from the tray header", async () => {
		await mount();
		const first = storePaste("alpha\nbravo");
		const second = storePaste("charlie\ndelta");
		await typeInto(
			findTextarea(),
			`${pasteMarkerText(first.id, first.content)}\n${pasteMarkerText(second.id, second.content)}`,
		);

		const expandAll = buttonWithText(translate("input.paste.expandAll"));
		if (!expandAll) throw new Error("expand all action missing");
		await click(expandAll);
		await flush();

		expect(useComposerStore.getState().draft).toBe("alpha\nbravo\ncharlie\ndelta");
		expect(document.querySelector("[data-composer-pastes]")).toBeNull();
	});
});

describe("InputArea run settings", () => {
	async function openRunSettings(): Promise<void> {
		const more = document.querySelector(
			"button[data-run-settings-overflow-trigger]",
		) as unknown as TestElement | null;
		if (!more) throw new Error("run settings trigger missing");
		await click(more);
	}

	async function mountCompact(): Promise<void> {
		setWindowWidth(500);
		await mount();
	}

	it("keeps all primary run controls inline when the composer has room", async () => {
		await mount();

		expect(document.querySelector("[data-run-settings-inline]")).not.toBeNull();
		expect(document.querySelector("[data-run-settings-overflow-trigger]")).toBeNull();
		expect(
			document.querySelector(`button[aria-label="${translate("workspaceDirs.currentWorkspace", { name: "tmp" })}"]`),
		).not.toBeNull();
		expect(buttonWithText(translate("input.thinking.name.high"))).toBeDefined();
		expect(buttonWithText("Fast")).toBeDefined();
		expect(buttonWithText("Full access")).toBeDefined();
		expect(buttonWithText("Modes")).toBeDefined();
	});

	it("marks fast mode selected when enabled but unavailable to the active model", async () => {
		useModelStore.setState({ fastModeEnabled: true, fastModeActive: false });
		await mount();

		const fast = buttonWithText("Fast");
		if (!fast) throw new Error("fast mode trigger missing");
		const button = fast as unknown as HTMLElement;
		expect(button.getAttribute("aria-pressed")).toBe("true");
		expect(button.className).toContain("text-[var(--omp-accent)]");
	});

	it("lets a nested thinking portal dispatch before the parent menu dismisses", async () => {
		await mountCompact();
		await openRunSettings();

		const thinking = buttonWithText(translate("input.thinking.name.high"));
		if (!thinking) throw new Error("thinking trigger missing");
		await click(thinking);

		const max = buttonWithText(translate("input.thinking.name.max"));
		if (!max) throw new Error("max option missing");
		// Browser ordering is pointerdown → pointerup → click. The regression
		// closed the parent on the first event and unmounted this handler before
		// the final click.
		await pointerDown(max);
		await click(max);
		await flush();

		expect(setThinkingLevel).toHaveBeenCalledWith("max");
		expect(useModelStore.getState().thinkingConfigured).toBe("max");
	});

	it("lets the nested approval portal persist its selected mode", async () => {
		await mountCompact();
		await openRunSettings();
		const approval = buttonWithText("Full access");
		if (!approval) throw new Error("approval trigger missing");
		await click(approval);

		const ask = buttonWithText("Ask every time");
		if (!ask) throw new Error("approval option missing");
		await pointerDown(ask);
		await click(ask);

		expect(setSetting).toHaveBeenCalledWith("tools.approvalMode", "always-ask", "runtime");
		expect(useSettingsStore.getState().approvalMode).toBe("always-ask");
	});

	it("lets the nested modes portal dispatch its selected action", async () => {
		await mountCompact();
		await openRunSettings();
		const modes = buttonWithText("Modes");
		if (!modes) throw new Error("modes trigger missing");
		await click(modes);

		const plan = buttonWithText("Plan");
		if (!plan) throw new Error("plan option missing");
		await pointerDown(plan);
		await click(plan);
		await flush();

		expect(setPlanMode).toHaveBeenCalledWith(true);
		expect(useSessionStore.getState().planModeEnabled).toBe(true);
	});
});

describe("InputArea file attachments", () => {
	it("sends both original files when identical names are staged before and after a workspace move", async () => {
		await mount();
		await act(async () => {
			useComposerStore.getState().addFiles([{ name: "notes.md", path: "/tmp/notes.md", mention: "@notes.md" }]);
			useSessionStore.setState({ cwd: "/work/next" });
			useComposerStore
				.getState()
				.addFiles([{ name: "notes.md", path: "/work/next/notes.md", mention: "@notes.md" }]);
		});
		await pressEnter(findTextarea());
		await flush();
		expect(steer).toHaveBeenCalledExactlyOnceWith("@/tmp/notes.md @notes.md", []);
	});

	it("sends a file without text and clears its card after delivery", async () => {
		await mount();
		const file = { name: "测试原型 V2.5.html", mention: '@"/tmp/测试原型 V2.5.html"' };
		await act(async () => useComposerStore.getState().addFiles([file, file]));
		expect(document.querySelectorAll('button[aria-label="Remove 测试原型 V2.5.html"]')).toHaveLength(1);
		expect(useComposerStore.getState().draft).toBe("");
		await pressEnter(findTextarea());
		await flush();
		expect(steer).toHaveBeenCalledExactlyOnceWith(file.mention, []);
		expect(document.querySelector('button[aria-label="Remove 测试原型 V2.5.html"]')).toBeNull();
	});

	it("restores the card with the last queue item if that item fails after an earlier delivery", async () => {
		await mount();
		const file = { name: "details.ifc", mention: "@details.ifc" };
		await act(async () => useComposerStore.getState().addFiles([file]));
		followUp.mockResolvedValueOnce(ok()).mockResolvedValueOnce({
			type: "response",
			command: "follow_up",
			success: false,
			error: "Queue refused the item",
		});
		await typeInto(findTextarea(), "->\n1. First\n2. Last");
		await pressEnter(findTextarea());
		await flush();
		expect(followUp.mock.calls).toEqual([
			["First", []],
			["Last @details.ifc", undefined],
		]);
		expect(useComposerStore.getState().draft).toBe("=> Last");
		expect(useComposerStore.getState().files).toEqual([file]);
	});
});

describe("InputArea pasted images", () => {
	it.each([true, false])("previews a pasted image without removing it (popup: %s)", async popup => {
		useUiStore.setState({ chatImagePopup: popup, panelVisible: false, filePreviewImage: null });
		useComposerStore.getState().setImages([
			{
				content: { type: "image", data: "abc", mimeType: "image/png" },
				preview: "data:image/png;base64,abc",
			},
		]);
		await mount();

		const image = document.querySelector('img[alt="attachment 1"]') as unknown as TestElement | null;
		expect(image?.getAttribute("role")).toBe("button");
		expect(image?.getAttribute("title")).toBe("Click to enlarge");
		if (!image) throw new Error("pasted image missing");
		await click(image);
		await flush();

		expect(document.querySelector('[role="dialog"][data-image-viewer] img')?.getAttribute("src")).toBe(
			popup ? "data:image/png;base64,abc" : undefined,
		);
		expect(useUiStore.getState().panelVisible).toBe(!popup);
		expect(document.querySelector('img[alt="attachment 1"]')).not.toBeNull();
		expect(document.querySelector('button[title="Remove"]')).not.toBeNull();
	});
});

describe("InputArea GPT sign-in speed", () => {
	it.each([false, true])("only offers Ultrafast when the sidecar supports it (%s)", async supported => {
		await mount();
		const setFastMode = vi.fn(async () => ok({ enabled: true, active: true, ultrafast: true }));
		window.omp.rpc.setFastMode = setFastMode;
		await act(async () =>
			useModelStore.setState({
				model: {
					id: "gpt-6.2-sol",
					provider: "openai-codex",
					api: "openai-codex-responses",
					serviceTiers: ["priority", "ultrafast"],
				},
				fastModeUltrafastSupported: supported,
			}),
		);
		const speed = document.querySelector('button[title="Response speed"]') as unknown as TestElement | null;
		if (!speed) throw new Error("speed menu missing");
		await click(speed);
		const option = buttonWithText("Ultrafast");
		if (!supported) {
			expect(option).toBeUndefined();
			await useModelStore.getState().setModelSpeed("ultrafast");
			expect(setFastMode).not.toHaveBeenCalled();
			return;
		}
		if (!option) throw new Error("Ultrafast unavailable in fixture");
		await click(option);
		await flush();
		expect(setFastMode).toHaveBeenCalledExactlyOnceWith(true, true);
		expect(speed.textContent).toContain("Ultrafast");
	});
});

describe("InputArea overlay layering", () => {
	it("paints the slash completion list above the dock cards' sticky header (#73)", async () => {
		await mount(true);
		const rpc = (window as unknown as { omp: { rpc: { commandForTab: Mock } } }).omp.rpc;
		rpc.commandForTab.mockImplementation(async (_tabId: string, command: { type: string }) => {
			if (command.type === "get_available_commands")
				return ok({ commands: [{ name: "mcp", description: "MCP servers", source: "builtin" }] });
			return ok({});
		});
		await act(async () => {
			withSessionRuntime("t0", () => useSessionStore.setState({ sessionId: "reload-commands" }));
		});
		await flush();
		await typeInto(findTextarea(), "/");
		const textarea = findTextarea() as unknown as Element;
		Object.defineProperty(textarea, "selectionStart", { value: 1, configurable: true });
		Object.defineProperty(textarea, "selectionEnd", { value: 1, configurable: true });
		await act(async () => {
			textarea.dispatchEvent(new Event("keyup"));
		});
		await flush();

		const popup = document.querySelector("div.absolute.bottom-full");
		expect(popup).not.toBeNull();

		const dockHost = document.createElement("div");
		document.body.appendChild(dockHost as never);
		const dockRoot = createRoot(dockHost as unknown as Element);
		await act(async () => {
			dockRoot.render(
				<I18nProvider>
					<DockCard id="agents" icon={Bot} title="Agents">
						<span>body</span>
					</DockCard>
				</I18nProvider>,
			);
		});
		const header = dockHost.querySelector("div.sticky");
		expect(header).not.toBeNull();
		const zOf = (element: Element): number => {
			const match = /(?:^|\s)z-(\d+)(?:\s|$)/.exec((element as unknown as { className: string }).className);
			return match ? Number(match[1]) : 0;
		};
		expect(zOf(popup as Element)).toBeGreaterThan(zOf(header as Element));

		await act(async () => dockRoot.unmount());
		dockHost.remove();
	});

	it("opens the 3-tier speed menu for Stencil Max pass models with ultrafast and disables fast on empty serviceTiers", async () => {
		await mount();
		const setFastMode = vi.fn(async () => ok({ enabled: true, active: true, ultrafast: true }));
		window.omp.rpc.setFastMode = setFastMode;
		await act(async () => {
			useModelStore.setState({
				model: {
					provider: "stencil",
					id: "openai/gpt-6.3-astra",
					api: "openai-responses",
					serviceTiers: ["priority", "ultrafast"],
				},
				fastModeEnabled: false,
				fastModeActive: false,
				fastModeUltrafast: false,
				fastModeUltrafastSupported: true,
			});
		});
		const speedTrigger = document.querySelector(
			'button[aria-haspopup="menu"][title="Response speed"]',
		) as unknown as TestElement | null;
		expect(speedTrigger).not.toBeNull();
		if (!speedTrigger) return;
		await click(speedTrigger);
		const ultrafastOption = buttonWithText("Ultrafast");
		expect(ultrafastOption).toBeDefined();
		if (ultrafastOption) {
			await click(ultrafastOption);
			await flush();
			expect(setFastMode).toHaveBeenCalledExactlyOnceWith(true, true);
		}

		// Empty serviceTiers (non-Max Stencil account) disables the 2-state fast toggle.
		await act(async () => {
			useModelStore.setState({
				model: {
					provider: "stencil",
					id: "anthropic/claude-5.5",
					api: "anthropic-messages",
					serviceTiers: [],
				},
				fastModeEnabled: false,
				fastModeActive: false,
				fastModeUltrafast: false,
				fastModeUltrafastSupported: true,
			});
		});
		const disabledFastBtn = Array.from(document.body.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Fast" && btn.hasAttribute("disabled"),
		);
		expect(disabledFastBtn).toBeDefined();
	});

	it("renders a live Steer ↔ Aside toggle pill while streaming and playable WAV/MP3 audio attachment cards", async () => {
		await mount();
		const setSetting = vi.fn(async () => ok({ value: "aside" }));
		window.omp.rpc.setSetting = setSetting;
		await act(async () => {
			useSessionStore.setState({ isStreaming: true });
			useSettingsStore.setState({ steeringTarget: "steer" });
		});

		const pill = document.querySelector('button[data-steering-target-pill="steer"]') as unknown as TestElement | null;
		expect(pill).not.toBeNull();
		if (!pill) return;
		await click(pill);
		await flush();
		expect(setSetting).toHaveBeenCalledWith("steeringTarget", "aside", "runtime");
		expect(document.querySelector('button[data-steering-target-pill="aside"]')).not.toBeNull();
		expect(document.querySelector('button[data-steering-target-pill="aside"]')?.textContent).toContain("Aside");
		expect(findTextarea().getAttribute("placeholder")).toContain("Ask aside");

		// Audio attachment card renders filename, WAV badge, and CSP-safe blob: <audio controls> player.
		const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
		await act(async () => {
			useComposerStore.setState({
				audios: [
					{
						name: "voice-note.wav",
						content: { type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
					},
				],
			});
		});
		const audioCard = document.querySelector("[data-audio-attachment]");
		expect(audioCard).not.toBeNull();
		expect(audioCard?.textContent).toContain("voice-note.wav");
		expect(audioCard?.textContent).toContain("WAV");
		const audioSrc = audioCard?.querySelector("audio")?.getAttribute("src") ?? "";
		expect(audioSrc.startsWith("blob:")).toBe(true);
		await act(async () => {
			useComposerStore.setState({ audios: [] });
		});
		expect(revokeSpy).toHaveBeenCalledWith(audioSrc);
		revokeSpy.mockRestore();
	});
});
