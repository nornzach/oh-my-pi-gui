import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotEvent, BotMessage, BotProfile, BotRun, BotThread } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { en } from "../../locales/en";
import { ko } from "../../locales/ko";
import { ru } from "../../locales/ru";
import { th } from "../../locales/th";
import { zh } from "../../locales/zh";
import { useBotHostStore } from "../../stores/bot-host";
import { useToastStore } from "../../stores/toast";
import { BotChatPanel } from "./BotChatPanel";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(0);
	return 1;
};
globals.cancelAnimationFrame = () => {};
globals.ResizeObserver = class {
	observe() {}
	unobserve() {}
	disconnect() {}
};

const INITIAL_BOT_STATE = useBotHostStore.getState();
const INITIAL_TOAST_STATE = useToastStore.getState();
const ORIGINAL_OMP = Object.getOwnPropertyDescriptor(window, "omp");
const ORIGINAL_FETCH = globalThis.fetch;

const BOT: BotProfile = {
	id: "bot-queue-1",
	name: "Queue Bot",
	avatar: "QB",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	instructions: "Assist with queued tasks",
	model: "",
	engine: "omp",
	status: "ready",
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function getReactProps(el: Element | null): Record<string, unknown> | undefined {
	if (!el) return undefined;
	const key = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

async function mount(node: ReactElement): Promise<HTMLDivElement> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={true}>{node}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
	});
	return container;
}

function makeRun(id: string, state: BotRun["state"], createdAt: number, overrides?: Partial<BotRun>): BotRun {
	return {
		id,
		botId: BOT.id,
		routineId: null,
		trigger: "message",
		state,
		createdAt,
		startedAt: state === "running" ? createdAt : null,
		endedAt: null,
		error: null,
		...overrides,
	};
}

function makeMessage(
	id: string,
	role: BotMessage["role"],
	content: string,
	createdAt: number,
	overrides?: Partial<BotMessage>,
): BotMessage {
	return {
		id,
		botId: BOT.id,
		runId: null,
		role,
		content,
		source: "chat",
		createdAt,
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("Batch F (M13): Foreground Queue Controls (Steer / Inline Edit / Reorder / Fork-to-Branch)", () => {
	beforeEach(() => {
		useBotHostStore.setState(INITIAL_BOT_STATE, true);
		useToastStore.setState(INITIAL_TOAST_STATE, true);
	});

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
		useBotHostStore.getState().disconnect();
		useBotHostStore.setState(INITIAL_BOT_STATE, true);
		useToastStore.setState(INITIAL_TOAST_STATE, true);
		if (ORIGINAL_OMP) Object.defineProperty(window, "omp", ORIGINAL_OMP);
		else Reflect.deleteProperty(window, "omp");
		globalThis.fetch = ORIGINAL_FETCH;
		vi.restoreAllMocks();
	});

	function seedQueuedChat(options?: {
		hostMode?: "local" | "remote";
		hostCapabilities?: string[];
		includeActiveRun?: boolean;
		includeHistory?: boolean;
		runs?: BotRun[];
		messages?: BotMessage[];
	}) {
		const activeRun = makeRun("run-active", "running", 1_000);
		const run1 = makeRun("run-q1", "queued", 2_000, { queueOrder: 0 });
		const run2 = makeRun("run-q2", "queued", 3_000, { queueOrder: 1 });
		const historyMsgs: BotMessage[] =
			options?.includeHistory === false
				? []
				: [
						makeMessage("m-hist-user", "user", "Analyze repo", 900, { runId: "run-active" }),
						makeMessage("m-hist-asst", "assistant", "Working on analysis.", 950, { runId: "run-prev" }),
					];
		const queuedMsgs: BotMessage[] = [
			makeMessage("m-q1", "user", "First queued follow-up", 2_000, { runId: "run-q1" }),
			makeMessage("m-q2", "user", "Second queued follow-up", 3_000, { runId: "run-q2" }),
		];

		const steerActiveRun = vi.fn(async () => ({
			ok: true,
			steeredRunId: "run-active",
			removedQueuedRunId: "run-q1",
		}));
		const editQueuedRun = vi.fn(async (runId: string, content: string) => ({
			run: runId === "run-q1" ? run1 : run2,
			message: makeMessage(runId === "run-q1" ? "m-q1" : "m-q2", "user", content, 2_000, { runId }),
		}));
		const reorderQueuedRuns = vi.fn(async (_botId: string, runIds: string[]) => runIds);
		const forkQueuedRunToBranch = vi.fn(async (_runId: string) => ({
			thread: {
				id: "th-forked",
				botId: BOT.id,
				title: "Forked branch",
				parentThreadId: null,
				branchMessageId: "m-hist-asst",
				archived: false,
				createdAt: 4_000,
				updatedAt: 4_000,
			},
			messages: [...historyMsgs],
			run: makeRun("run-forked", "running", 4_000, { threadId: "th-forked" }),
			message: makeMessage("m-forked", "user", "Forked prompt", 4_000, {
				runId: "run-forked",
				threadId: "th-forked",
			}),
		}));
		const cancelRun = vi.fn(async () => {});

		useBotHostStore.setState({
			hostMode: options?.hostMode ?? "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: options?.hostCapabilities ?? ["bot-threads", "queue-controls"],
			bots: [BOT],
			runs: options?.runs ?? [...(options?.includeActiveRun === false ? [] : [activeRun]), run1, run2],
			messages: { [BOT.id]: options?.messages ?? [...historyMsgs, ...queuedMsgs] },
			messagesLoadedByBot: { [BOT.id]: true },
			steerActiveRun,
			editQueuedRun,
			reorderQueuedRuns,
			forkQueuedRunToBranch,
			cancelRun,
		});

		return { steerActiveRun, editQueuedRun, reorderQueuedRuns, forkQueuedRunToBranch, cancelRun };
	}

	it("renders Steer, Edit, Move Up/Down, Fork-to-Branch, and Cancel controls on capable hosts and hides them on legacy remote hosts", async () => {
		seedQueuedChat({ hostMode: "local" });
		const el = await mount(<BotChatPanel bot={BOT} />);

		// Both queued rows render in queueOrder sequence with all M13 controls
		const rows = [...el.querySelectorAll("[data-bot-queued-run]")];
		expect(rows.map(r => r.getAttribute("data-bot-queued-run"))).toEqual(["run-q1", "run-q2"]);
		expect(el.querySelector('[data-bot-queue-steer="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-edit="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-move-up="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-move-down="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-fork="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-cancel="run-q1"]')).not.toBeNull();

		// First row Move Up is disabled; second row Move Down is disabled
		expect((el.querySelector('[data-bot-queue-move-up="run-q1"]') as HTMLButtonElement | null)?.disabled).toBe(true);
		expect((el.querySelector('[data-bot-queue-move-down="run-q1"]') as HTMLButtonElement | null)?.disabled).toBe(
			false,
		);
		expect((el.querySelector('[data-bot-queue-move-up="run-q2"]') as HTMLButtonElement | null)?.disabled).toBe(false);
		expect((el.querySelector('[data-bot-queue-move-down="run-q2"]') as HTMLButtonElement | null)?.disabled).toBe(
			true,
		);

		// Remote host WITH "queue-controls" capability keeps all controls visible
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				hostCapabilities: ["smart-auto", "bot-threads", "queue-controls"],
			});
		});
		expect(el.querySelector('[data-bot-queue-steer="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-edit="run-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-move-up="run-q2"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-fork="run-q1"]')).not.toBeNull();

		// Legacy remote host WITHOUT "queue-controls" hides M13 controls cleanly while keeping Cancel button
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				hostCapabilities: ["smart-auto", "bot-threads"],
			});
		});
		expect(el.querySelector('[data-bot-queue-steer="run-q1"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-edit="run-q1"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-move-up="run-q2"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-move-down="run-q1"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-fork="run-q1"]')).toBeNull();
		expect(el.querySelector('button[aria-label="Cancel queued run"]')).not.toBeNull();
	});

	it("clicking Steer calls steerActiveRun(bot.id, content, { queuedRunId, threadId })", async () => {
		const { steerActiveRun } = seedQueuedChat({ hostMode: "local" });
		const el = await mount(<BotChatPanel bot={BOT} />);

		const steerBtn = el.querySelector('[data-bot-queue-steer="run-q1"]') as HTMLButtonElement | null;
		expect(steerBtn).not.toBeNull();

		await act(async () => {
			steerBtn?.click();
			await Promise.resolve();
		});

		expect(steerActiveRun).toHaveBeenCalledTimes(1);
		expect(steerActiveRun).toHaveBeenCalledWith(BOT.id, "First queued follow-up", {
			queuedRunId: "run-q1",
			threadId: null,
		});
	});

	it("inline edit saves on Enter or Save click, respects IME, and cancels cleanly on Escape without calling editQueuedRun", async () => {
		const { editQueuedRun } = seedQueuedChat({ hostMode: "local" });
		const el = await mount(<BotChatPanel bot={BOT} />);

		// Open inline edit for run-q1 and cancel with Escape
		const editBtn = el.querySelector('[data-bot-queue-edit="run-q1"]') as HTMLButtonElement | null;
		expect(editBtn).not.toBeNull();
		await act(async () => {
			editBtn?.click();
		});

		const editInput = el.querySelector('[data-bot-queue-edit-input="run-q1"]') as HTMLTextAreaElement | null;
		expect(editInput).not.toBeNull();
		expect(editInput?.value).toBe("First queued follow-up");

		await act(async () => {
			const props = getReactProps(editInput) as
				| { onChange?: (e: { target: { value: string } }) => void }
				| undefined;
			props?.onChange?.({ target: { value: "Aborted draft" } });
		});

		// IME Enter must NOT submit
		await act(async () => {
			const props = getReactProps(editInput) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: true },
			});
		});
		expect(editQueuedRun).not.toHaveBeenCalled();

		// Escape cancels cleanly without calling editQueuedRun and keeps original text
		await act(async () => {
			const props = getReactProps(editInput) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "Escape",
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Escape", isComposing: false },
			});
		});
		expect(editQueuedRun).not.toHaveBeenCalled();
		expect(el.querySelector('[data-bot-queue-edit-input="run-q1"]')).toBeNull();
		expect(el.querySelector('[data-bot-queued-run="run-q1"]')?.textContent).toContain("First queued follow-up");

		// Re-open edit, type updated text, and press Enter to save
		const reopenEditBtn = el.querySelector('[data-bot-queue-edit="run-q1"]') as HTMLButtonElement | null;
		await act(async () => {
			reopenEditBtn?.click();
		});
		const editInput2 = el.querySelector('[data-bot-queue-edit-input="run-q1"]') as HTMLTextAreaElement | null;
		await act(async () => {
			const props = getReactProps(editInput2) as
				| { onChange?: (e: { target: { value: string } }) => void }
				| undefined;
			props?.onChange?.({ target: { value: "Updated queued prompt" } });
		});
		await act(async () => {
			const props = getReactProps(editInput2) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
				nativeEvent: { key: "Enter", isComposing: false },
			});
			await Promise.resolve();
		});

		expect(editQueuedRun).toHaveBeenCalledTimes(1);
		expect(editQueuedRun).toHaveBeenCalledWith("run-q1", "Updated queued prompt");
		expect(el.querySelector('[data-bot-queue-edit-input="run-q1"]')).toBeNull();

		// Edit run-q2 and submit via Save button
		const editBtn2 = el.querySelector('[data-bot-queue-edit="run-q2"]') as HTMLButtonElement | null;
		await act(async () => {
			editBtn2?.click();
		});
		const editInputQ2 = el.querySelector('[data-bot-queue-edit-input="run-q2"]') as HTMLTextAreaElement | null;
		await act(async () => {
			const props = getReactProps(editInputQ2) as
				| { onChange?: (e: { target: { value: string } }) => void }
				| undefined;
			props?.onChange?.({ target: { value: "Edited via Save button" } });
		});
		const saveBtn = el.querySelector('[data-bot-queue-edit-save="run-q2"]') as HTMLButtonElement | null;
		await act(async () => {
			saveBtn?.click();
			await Promise.resolve();
		});
		expect(editQueuedRun).toHaveBeenCalledWith("run-q2", "Edited via Save button");
	});

	it("clicking Move Up and pressing Alt+ArrowUp on the 2nd queued card calls reorderQueuedRuns(bot.id, [run2, run1], null)", async () => {
		const { reorderQueuedRuns } = seedQueuedChat({ hostMode: "local" });
		const el = await mount(<BotChatPanel bot={BOT} />);

		// 1. Click Move Up button on 2nd queued row
		const moveUpBtn = el.querySelector('[data-bot-queue-move-up="run-q2"]') as HTMLButtonElement | null;
		expect(moveUpBtn).not.toBeNull();
		await act(async () => {
			moveUpBtn?.click();
			await Promise.resolve();
		});
		expect(reorderQueuedRuns).toHaveBeenCalledTimes(1);
		expect(reorderQueuedRuns).toHaveBeenCalledWith(BOT.id, ["run-q2", "run-q1"], null);

		// 2. Press Alt+ArrowUp on the 2nd queued card
		const secondCard = el.querySelector('[data-bot-queued-run="run-q2"]');
		expect(secondCard).not.toBeNull();
		const preventDefault = vi.fn();
		await act(async () => {
			const props = getReactProps(secondCard) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "ArrowUp",
				altKey: true,
				metaKey: false,
				ctrlKey: false,
				shiftKey: false,
				preventDefault,
				nativeEvent: { key: "ArrowUp", isComposing: false },
			});
			await Promise.resolve();
		});
		expect(preventDefault).toHaveBeenCalledTimes(1);
		expect(reorderQueuedRuns).toHaveBeenCalledTimes(2);
		expect(reorderQueuedRuns).toHaveBeenLastCalledWith(BOT.id, ["run-q2", "run-q1"], null);
	});

	it("clicking Fork to Branch calls forkQueuedRunToBranch(runId)", async () => {
		const { forkQueuedRunToBranch } = seedQueuedChat({ hostMode: "local" });
		const el = await mount(<BotChatPanel bot={BOT} />);

		const forkBtn = el.querySelector('[data-bot-queue-fork="run-q2"]') as HTMLButtonElement | null;
		expect(forkBtn).not.toBeNull();
		await act(async () => {
			forkBtn?.click();
			await Promise.resolve();
		});

		expect(forkQueuedRunToBranch).toHaveBeenCalledTimes(1);
		expect(forkQueuedRunToBranch).toHaveBeenCalledWith("run-q2");
	});

	it("useBotHostStore handles queue.reordered event, exposes local capabilities, and updates state across local & remote queue actions", async () => {
		const handlerBox: { current: ((event: BotEvent) => void) | null } = { current: null };
		const runningRun = makeRun("run-running", "running", 1_000);
		const q1 = makeRun("run-q1", "queued", 2_000);
		const q2 = makeRun("run-q2", "queued", 3_000);
		const otherThreadQueued = makeRun("run-q-branch", "queued", 2_500, { threadId: "th-other" });
		const q1Msg = makeMessage("m-q1", "user", "Original queued message", 2_000, { runId: "run-q1" });
		const editedMsg = makeMessage("m-q1", "user", "Edited queued message", 2_000, { runId: "run-q1" });
		const forkedThread: BotThread = {
			id: "th-fork-1",
			botId: BOT.id,
			title: "Parallel exploration",
			parentThreadId: null,
			branchMessageId: "m-hist",
			archived: false,
			createdAt: 4_000,
			updatedAt: 4_000,
		};
		const forkedRun = makeRun("run-fork-1", "running", 4_000, { threadId: "th-fork-1" });
		const forkedMsg = makeMessage("m-fork-1", "user", "Forked prompt", 4_000, {
			runId: "run-fork-1",
			threadId: "th-fork-1",
		});

		const steerRunBridge = vi.fn(async () => ({
			ok: true,
			steeredRunId: "run-running",
			removedQueuedRunId: "run-q1",
		}));
		const editQueuedRunBridge = vi.fn(async () => ({
			run: q1,
			message: editedMsg,
		}));
		const reorderQueuedRunsBridge = vi.fn(async (_botId: string, runIds: string[]) => ({ runIds }));
		const forkQueuedRunToBranchBridge = vi.fn(async () => ({
			thread: forkedThread,
			messages: [makeMessage("m-hist", "assistant", "Prior context", 900, { threadId: "th-fork-1" })],
			run: forkedRun,
			message: forkedMsg,
		}));

		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [BOT],
						groups: [],
						routines: [],
						runs: [runningRun, q1, q2, otherThreadQueued],
						approvals: [],
						audit: [],
					})),
					onEvent: vi.fn((cb: (event: BotEvent) => void) => {
						handlerBox.current = cb;
						return () => {
							handlerBox.current = null;
						};
					}),
					loadMessages: vi.fn(async () => [q1Msg]),
					loadGroupMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => null),
					steerRun: steerRunBridge,
					editQueuedRun: editQueuedRunBridge,
					reorderQueuedRuns: reorderQueuedRunsBridge,
					forkQueuedRunToBranch: forkQueuedRunToBranchBridge,
				},
			},
		});

		await useBotHostStore.getState().switchHostMode("local");

		// Local host capabilities include both new M12/M13 flags
		expect(useBotHostStore.getState().hostCapabilities).toContain("cache-expiry-compaction");
		expect(useBotHostStore.getState().hostCapabilities).toContain("queue-controls");

		// queue.reordered event updates queueOrder ONLY for matching botId + state=queued + threadId
		handlerBox.current?.({
			type: "queue.reordered",
			botId: BOT.id,
			threadId: null,
			runIds: ["run-q2", "run-q1"],
		});
		const afterEventRuns = useBotHostStore.getState().runs;
		expect(afterEventRuns.find(r => r.id === "run-q2")?.queueOrder).toBe(0);
		expect(afterEventRuns.find(r => r.id === "run-q1")?.queueOrder).toBe(1);
		expect(afterEventRuns.find(r => r.id === "run-running")?.queueOrder).toBeUndefined();
		expect(afterEventRuns.find(r => r.id === "run-q-branch")?.queueOrder).toBeUndefined();

		// editQueuedRun updates message content immediately in store
		await useBotHostStore.getState().editQueuedRun("run-q1", "Edited queued message");
		expect(editQueuedRunBridge).toHaveBeenCalledWith("run-q1", "Edited queued message");
		expect(useBotHostStore.getState().messages[BOT.id]?.find(m => m.id === "m-q1")?.content).toBe(
			"Edited queued message",
		);

		// reorderQueuedRuns optimistically updates queueOrder and returns canonical IDs
		const reordered = await useBotHostStore.getState().reorderQueuedRuns(BOT.id, ["run-q1", "run-q2"], null);
		expect(reorderQueuedRunsBridge).toHaveBeenCalledWith(BOT.id, ["run-q1", "run-q2"], null);
		expect(reordered).toEqual(["run-q1", "run-q2"]);
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q1")?.queueOrder).toBe(0);
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q2")?.queueOrder).toBe(1);

		// forkQueuedRunToBranch upserts thread, hydrates threadMessages, selects branch, and updates runs
		const forkRes = await useBotHostStore.getState().forkQueuedRunToBranch("run-q2", "Parallel exploration");
		expect(forkQueuedRunToBranchBridge).toHaveBeenCalledWith("run-q2", "Parallel exploration");
		expect(forkRes?.thread.id).toBe("th-fork-1");
		expect(useBotHostStore.getState().threadsByBot[BOT.id]?.some(th => th.id === "th-fork-1")).toBe(true);
		expect(useBotHostStore.getState().threadMessages["th-fork-1"]?.map(m => m.id)).toEqual(["m-hist", "m-fork-1"]);
		expect(useBotHostStore.getState().threadMessagesLoaded["th-fork-1"]).toBe(true);
		expect(useBotHostStore.getState().activeThreadIdByBot[BOT.id]).toBe("th-fork-1");
		expect(useBotHostStore.getState().runs.some(r => r.id === "run-fork-1")).toBe(true);

		// steerActiveRun delegates to local bridge and marks removed queued run cancelled
		const steerRes = await useBotHostStore.getState().steerActiveRun(BOT.id, "Steer now", {
			queuedRunId: "run-q1",
			threadId: null,
		});
		expect(steerRunBridge).toHaveBeenCalledWith(BOT.id, "Steer now", { queuedRunId: "run-q1", threadId: null });
		expect(steerRes?.ok).toBe(true);
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q1")?.state).toBe("cancelled");

		// Remote REST endpoints verification
		const calls: Array<{ url: string; method: string; body: unknown }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push({ url, method, body });
			if (url.endsWith("/steer")) {
				return jsonResponse({ ok: true, steeredRunId: "run-running", removedQueuedRunId: null });
			}
			if (url.endsWith("/queued")) {
				return jsonResponse({ run: q1, message: editedMsg });
			}
			if (url.endsWith("/queue/reorder")) {
				return jsonResponse({ runIds: ["run-q2", "run-q1"] });
			}
			if (url.endsWith("/fork-branch")) {
				return jsonResponse({
					thread: forkedThread,
					messages: [forkedMsg],
					run: forkedRun,
					message: forkedMsg,
				});
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: "https://remote.example.com", token: "secret-tok" },
			runs: [runningRun, q1, q2],
		});

		await useBotHostStore.getState().steerActiveRun(BOT.id, "Urgent pivot", {
			queuedRunId: "run-q1",
			threadId: null,
		});
		await useBotHostStore.getState().editQueuedRun("run-q1", "Remote edit");
		await useBotHostStore.getState().reorderQueuedRuns(BOT.id, ["run-q2", "run-q1"], null);
		await useBotHostStore.getState().forkQueuedRunToBranch("run-q2", "Remote fork");

		expect(calls).toEqual([
			{
				url: `https://remote.example.com/api/bots/${BOT.id}/steer`,
				method: "POST",
				body: { message: "Urgent pivot", queuedRunId: "run-q1", threadId: null },
			},
			{
				url: "https://remote.example.com/api/runs/run-q1/queued",
				method: "PATCH",
				body: { content: "Remote edit" },
			},
			{
				url: `https://remote.example.com/api/bots/${BOT.id}/queue/reorder`,
				method: "POST",
				body: { runIds: ["run-q2", "run-q1"], threadId: null },
			},
			{
				url: "https://remote.example.com/api/runs/run-q2/fork-branch",
				method: "POST",
				body: { title: "Remote fork" },
			},
		]);
	});

	it("[#2] removes forked/deleted parent user messages cleanly and suppresses false interrupted banners", async () => {
		const handlerBox: { current: ((event: BotEvent) => void) | null } = { current: null };
		const runningRun = makeRun("run-running", "running", 1_000);
		const q1 = makeRun("run-q1", "queued", 2_000);
		const q2 = makeRun("run-q2", "queued", 3_000);
		const qFallback = makeRun("run-q-fallback", "queued", 3_500);
		const thQ1 = makeRun("run-th-q1", "queued", 4_000, { threadId: "th-parent" });
		const thQ2 = makeRun("run-th-q2", "queued", 5_000, { threadId: "th-parent" });

		const histMsg = makeMessage("m-hist", "assistant", "Prior answer", 900, { runId: "run-prev" });
		const q1Msg = makeMessage("m-q1", "user", "Main queued 1", 2_000, { runId: "run-q1" });
		const q2Msg = makeMessage("m-q2", "user", "Main queued 2", 3_000, { runId: "run-q2" });
		const qFallbackUser = makeMessage("m-q-fallback-u", "user", "Fallback by runId", 3_500, {
			runId: "run-q-fallback",
		});
		const qFallbackAsst = makeMessage("m-q-fallback-a", "assistant", "Keep assistant", 3_600, {
			runId: "run-q-fallback",
		});

		const parentThread: BotThread = {
			id: "th-parent",
			botId: BOT.id,
			title: "Parent branch",
			parentThreadId: null,
			branchMessageId: "m-hist",
			archived: false,
			createdAt: 1_500,
			updatedAt: 1_500,
		};
		const thHistMsg = makeMessage("m-th-hist", "assistant", "Parent branch history", 1_600, {
			threadId: "th-parent",
		});
		const thQ1Msg = makeMessage("m-th-q1", "user", "Branch queued 1", 4_000, {
			runId: "run-th-q1",
			threadId: "th-parent",
		});
		const thQ2Msg = makeMessage("m-th-q2", "user", "Branch queued 2", 5_000, {
			runId: "run-th-q2",
			threadId: "th-parent",
		});

		const forkQueuedRunToBranchBridge = vi.fn(async (runId: string) => {
			if (runId === "run-q2") {
				const thread: BotThread = {
					id: "th-fork-main",
					botId: BOT.id,
					title: "Fork from main",
					parentThreadId: null,
					branchMessageId: "m-hist",
					archived: false,
					createdAt: 6_000,
					updatedAt: 6_000,
				};
				const run = makeRun("run-fork-main", "running", 6_000, { threadId: thread.id });
				const message = makeMessage("m-fork-main", "user", "Main queued 2", 6_000, {
					runId: run.id,
					threadId: thread.id,
				});
				return { thread, messages: [{ ...histMsg, threadId: thread.id }], run, message };
			}
			const thread: BotThread = {
				id: "th-fork-child",
				botId: BOT.id,
				title: "Fork from branch",
				parentThreadId: "th-parent",
				branchMessageId: "m-th-hist",
				archived: false,
				createdAt: 7_000,
				updatedAt: 7_000,
			};
			const run = makeRun("run-fork-child", "running", 7_000, { threadId: thread.id });
			const message = makeMessage("m-fork-child", "user", "Branch queued 2", 7_000, {
				runId: run.id,
				threadId: thread.id,
			});
			return { thread, messages: [{ ...thHistMsg, threadId: thread.id }], run, message };
		});

		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [BOT],
						groups: [],
						routines: [],
						runs: [runningRun, q1, q2, qFallback, thQ1, thQ2],
						approvals: [],
						audit: [],
					})),
					onEvent: vi.fn((cb: (event: BotEvent) => void) => {
						handlerBox.current = cb;
						return () => {
							handlerBox.current = null;
						};
					}),
					loadMessages: vi.fn(async () => [histMsg, q1Msg, q2Msg, qFallbackUser, qFallbackAsst]),
					loadGroupMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => null),
					forkQueuedRunToBranch: forkQueuedRunToBranchBridge,
				},
			},
		});

		await useBotHostStore.getState().switchHostMode("local");
		expect(handlerBox.current).not.toBeNull();
		useBotHostStore.setState({
			threadsByBot: { [BOT.id]: [parentThread] },
			threadMessages: { "th-parent": [thHistMsg, thQ1Msg, thQ2Msg] },
			threadMessagesLoaded: { "th-parent": true },
		});

		// 1. message.deleted removes message from main DM (threadId: null)
		handlerBox.current?.({
			type: "message.deleted",
			botId: BOT.id,
			messageId: "m-q1",
			threadId: null,
			runId: "run-q1",
		});
		expect(useBotHostStore.getState().messages[BOT.id]?.map(m => m.id)).toEqual([
			"m-hist",
			"m-q2",
			"m-q-fallback-u",
			"m-q-fallback-a",
		]);

		// 2. message.deleted fallback removes matching user message by runId without touching assistant messages
		handlerBox.current?.({
			type: "message.deleted",
			botId: BOT.id,
			messageId: "m-unseen-id",
			threadId: null,
			runId: "run-q-fallback",
		});
		expect(useBotHostStore.getState().messages[BOT.id]?.map(m => m.id)).toEqual(["m-hist", "m-q2", "m-q-fallback-a"]);

		// 3. message.deleted removes message from branch threadMessages (threadId set)
		handlerBox.current?.({
			type: "message.deleted",
			botId: BOT.id,
			messageId: "m-th-q1",
			threadId: "th-parent",
			runId: "run-th-q1",
		});
		expect(useBotHostStore.getState().threadMessages["th-parent"]?.map(m => m.id)).toEqual(["m-th-hist", "m-th-q2"]);

		// 4. forkQueuedRunToBranch eagerly removes forked user message from main DM even without message.deleted
		await useBotHostStore.getState().forkQueuedRunToBranch("run-q2");
		expect(useBotHostStore.getState().messages[BOT.id]?.map(m => m.id)).toEqual(["m-hist", "m-q-fallback-a"]);
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q2")?.error).toBe("Forked to branch thread");

		// 5. forkQueuedRunToBranch eagerly removes forked user message from parent branch thread
		await useBotHostStore.getState().forkQueuedRunToBranch("run-th-q2");
		expect(useBotHostStore.getState().threadMessages["th-parent"]?.map(m => m.id)).toEqual(["m-th-hist"]);
		expect(useBotHostStore.getState().threadMessages["th-fork-child"]?.map(m => m.id)).toEqual([
			"m-th-hist",
			"m-fork-child",
		]);

		// 6. BotChatPanel suppresses false "Run interrupted" banner for forked & steered cancellations,
		//    while still surfacing genuine user-cancelled runs
		useBotHostStore.setState({
			activeThreadIdByBot: { [BOT.id]: null },
			runs: [
				makeRun("run-fork-cancelled", "cancelled", 2_000, {
					endedAt: 2_500,
					error: "Forked to branch thread",
				}),
			],
			messages: { [BOT.id]: [histMsg] },
			messagesLoadedByBot: { [BOT.id]: true },
		});
		const el = await mount(<BotChatPanel bot={BOT} />);
		expect(el.querySelector("[data-bot-interrupted]")).toBeNull();
		expect(el.textContent).not.toContain("Main queued 2");

		await act(async () => {
			useBotHostStore.setState({
				runs: [
					makeRun("run-steered-cancelled", "cancelled", 3_000, {
						endedAt: 3_500,
						error: "Steered into active run",
					}),
				],
			});
		});
		expect(el.querySelector("[data-bot-interrupted]")).toBeNull();

		await act(async () => {
			useBotHostStore.setState({
				runs: [
					makeRun("run-user-cancelled", "cancelled", 4_000, {
						endedAt: 4_500,
						error: null,
					}),
				],
			});
		});
		expect(el.querySelector("[data-bot-interrupted]")).not.toBeNull();
	});

	it("[#4] upsertRun preserves queueOrder when editing a reordered queued run or receiving queued run.updated", async () => {
		const handlerBox: { current: ((event: BotEvent) => void) | null } = { current: null };
		const activeRun = makeRun("run-active", "running", 1_000);
		const q1 = makeRun("run-q1", "queued", 2_000);
		const q2 = makeRun("run-q2", "queued", 3_000);
		const q1Msg = makeMessage("m-q1", "user", "Older queued task", 2_000, { runId: "run-q1" });
		const q2Msg = makeMessage("m-q2", "user", "Newer queued task", 3_000, { runId: "run-q2" });
		const editedQ2Msg = makeMessage("m-q2", "user", "Edited promoted queued task", 3_000, { runId: "run-q2" });

		// Backend returns the edited run without queueOrder (undefined)
		const editQueuedRunBridge = vi.fn(async () => ({
			run: makeRun("run-q2", "queued", 3_000),
			message: editedQ2Msg,
		}));

		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [BOT],
						groups: [],
						routines: [],
						runs: [activeRun, q1, q2],
						approvals: [],
						audit: [],
					})),
					onEvent: vi.fn((cb: (event: BotEvent) => void) => {
						handlerBox.current = cb;
						return () => {
							handlerBox.current = null;
						};
					}),
					loadMessages: vi.fn(async () => [q1Msg, q2Msg]),
					loadGroupMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => null),
					editQueuedRun: editQueuedRunBridge,
				},
			},
		});

		await useBotHostStore.getState().switchHostMode("local");
		expect(handlerBox.current).not.toBeNull();

		// Reorder queue so run-q2 (createdAt 3000) is first (queueOrder: 0) and run-q1 (createdAt 2000) is second (queueOrder: 1)
		handlerBox.current?.({
			type: "queue.reordered",
			botId: BOT.id,
			threadId: null,
			runIds: ["run-q2", "run-q1"],
		});
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q2")?.queueOrder).toBe(0);
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q1")?.queueOrder).toBe(1);

		const el = await mount(<BotChatPanel bot={BOT} />);
		expect([...el.querySelectorAll("[data-bot-queued-run]")].map(r => r.getAttribute("data-bot-queued-run"))).toEqual(
			["run-q2", "run-q1"],
		);

		// Edit run-q2; store upsertRun must preserve queueOrder: 0 so run-q2 does not teleport to bottom
		await act(async () => {
			await useBotHostStore.getState().editQueuedRun("run-q2", "Edited promoted queued task");
		});
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q2")?.queueOrder).toBe(0);
		expect([...el.querySelectorAll("[data-bot-queued-run]")].map(r => r.getAttribute("data-bot-queued-run"))).toEqual(
			["run-q2", "run-q1"],
		);

		// run.updated event with state: "queued" and omitted queueOrder also preserves queueOrder
		await act(async () => {
			handlerBox.current?.({
				type: "run.updated",
				run: makeRun("run-q1", "queued", 2_000),
			});
		});
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q1")?.queueOrder).toBe(1);

		// Transitioning to running does not preserve stale queueOrder
		await act(async () => {
			handlerBox.current?.({
				type: "run.updated",
				run: makeRun("run-q2", "running", 3_000),
			});
		});
		expect(useBotHostStore.getState().runs.find(r => r.id === "run-q2")?.queueOrder).toBeUndefined();
	});

	it("[#6] suppresses phantom user bubble for non-chat handoff runs with message === null while keeping real chat queue controls", async () => {
		const activeRun = makeRun("run-active", "running", 1_000);
		const handoffRun = makeRun("run-handoff", "queued", 2_000, { queueOrder: 0, source: "handoff" });
		const chatRun = makeRun("run-chat-q1", "queued", 3_000, { queueOrder: 1, source: "chat" });
		seedQueuedChat({
			hostMode: "local",
			runs: [activeRun, handoffRun, chatRun],
			messages: [
				makeMessage("m-hist-asst", "assistant", "Prior turn", 900, { runId: "run-prev" }),
				makeMessage("m-chat-q1", "user", "Real queued chat prompt", 3_000, { runId: "run-chat-q1" }),
			],
		});

		const el = await mount(<BotChatPanel bot={BOT} />);

		// F1-1: internal handoff queued runs must NOT render a phantom "Queued follow-up message" user bubble
		expect(el.querySelector('[data-bot-queued-run="run-handoff"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-controls="run-handoff"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-steer="run-handoff"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-edit="run-handoff"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-move-up="run-handoff"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-move-down="run-handoff"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-fork="run-handoff"]')).toBeNull();

		// Real chat queued run still exposes Steer/Edit/Fork/Cancel, without bogus reorder arrows against the hidden handoff
		expect(el.querySelector('[data-bot-queue-steer="run-chat-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-edit="run-chat-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-fork="run-chat-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-cancel="run-chat-q1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-queue-move-up="run-chat-q1"]')).toBeNull();
		expect(el.querySelector('[data-bot-queue-move-down="run-chat-q1"]')).toBeNull();
	});

	it("[#7] preserves promoted effectiveActiveRun Q1 at head when reordering waiting [Q2, Q3]", async () => {
		const q1 = makeRun("run-q1", "queued", 1_000, { queueOrder: 0 });
		const q2 = makeRun("run-q2", "queued", 2_000, { queueOrder: 1 });
		const q3 = makeRun("run-q3", "queued", 3_000, { queueOrder: 2 });
		const { reorderQueuedRuns } = seedQueuedChat({
			hostMode: "local",
			includeActiveRun: false,
			runs: [q1, q2, q3],
			messages: [
				makeMessage("m-hist-asst", "assistant", "Earlier turn", 900, { runId: "run-prev" }),
				makeMessage("m-q1", "user", "Promoted queued Q1", 1_000, { runId: "run-q1" }),
				makeMessage("m-q2", "user", "Waiting queued Q2", 2_000, { runId: "run-q2" }),
				makeMessage("m-q3", "user", "Waiting queued Q3", 3_000, { runId: "run-q3" }),
			],
		});

		const el = await mount(<BotChatPanel bot={BOT} />);

		// Q1 is promoted into effectiveActiveRun; waiting cards are [Q2, Q3]
		const rows = [...el.querySelectorAll("[data-bot-queued-run]")];
		expect(rows.map(r => r.getAttribute("data-bot-queued-run"))).toEqual(["run-q2", "run-q3"]);

		// Clicking Move Up on Q3 sends [Q1, Q3, Q2] so Q1 stays at index 0
		const moveUpQ3 = el.querySelector('[data-bot-queue-move-up="run-q3"]') as HTMLButtonElement | null;
		expect(moveUpQ3).not.toBeNull();
		await act(async () => {
			moveUpQ3?.click();
			await Promise.resolve();
		});
		expect(reorderQueuedRuns).toHaveBeenCalledTimes(1);
		expect(reorderQueuedRuns).toHaveBeenCalledWith(BOT.id, ["run-q1", "run-q3", "run-q2"], null);

		// Clicking Move Down on Q2 also sends [Q1, Q3, Q2]
		const moveDownQ2 = el.querySelector('[data-bot-queue-move-down="run-q2"]') as HTMLButtonElement | null;
		expect(moveDownQ2).not.toBeNull();
		await act(async () => {
			moveDownQ2?.click();
			await Promise.resolve();
		});
		expect(reorderQueuedRuns).toHaveBeenCalledTimes(2);
		expect(reorderQueuedRuns).toHaveBeenLastCalledWith(BOT.id, ["run-q1", "run-q3", "run-q2"], null);

		// Alt+ArrowUp on Q3 also preserves Q1 at index 0
		const q3Card = el.querySelector('[data-bot-queued-run="run-q3"]');
		const preventDefault = vi.fn();
		await act(async () => {
			const props = getReactProps(q3Card) as { onKeyDown?: (e: object) => void } | undefined;
			props?.onKeyDown?.({
				key: "ArrowUp",
				altKey: true,
				metaKey: false,
				ctrlKey: false,
				shiftKey: false,
				preventDefault,
				nativeEvent: { key: "ArrowUp", isComposing: false },
			});
			await Promise.resolve();
		});
		expect(preventDefault).toHaveBeenCalledTimes(1);
		expect(reorderQueuedRuns).toHaveBeenCalledTimes(3);
		expect(reorderQueuedRuns).toHaveBeenLastCalledWith(BOT.id, ["run-q1", "run-q3", "run-q2"], null);
	});

	it("keeps identical Batch F locale keys and full 5-locale key parity across en, zh, ko, ru, and th", () => {
		const batchFKeys = [
			"bots.queue.steer",
			"bots.queue.steerTitle",
			"bots.queue.edit",
			"bots.queue.moveUp",
			"bots.queue.moveDown",
			"bots.queue.forkBranch",
			"bots.queue.saveEdit",
			"bots.queue.cancelEdit",
		] as const;

		const enKeys = Object.keys(en).sort();
		for (const dict of [en, zh, ko, ru, th] as const) {
			for (const key of batchFKeys) {
				expect(typeof dict[key], key).toBe("string");
				expect(dict[key].trim().length, key).toBeGreaterThan(0);
			}
			expect(Object.keys(dict).sort()).toEqual(enKeys);
		}
	});
});
