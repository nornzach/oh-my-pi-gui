import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotGroup,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { BotWindow } from "./BotWindow";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
Object.defineProperty(window, "omp", {
	configurable: true,
	value: {
		botHost: {
			getCredential: vi.fn(async () => null),
			setCredential: vi.fn(async () => {}),
			clearCredential: vi.fn(async () => {}),
		},
	},
});
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0);
globals.cancelAnimationFrame = (handle: number) => clearTimeout(handle);

let activeElement: HTMLElement | null = null;
Object.defineProperty(document, "activeElement", {
	configurable: true,
	get: () => activeElement,
});

const initialBotState = useBotHostStore.getState();
let container: HTMLDivElement;
let root: Root | null;

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	const now = Date.now();
	return {
		id: "bot-1",
		name: "Test Bot",
		avatar: "TB",
		instructions: "",
		model: "fixture/model",
		engine: "omp",
		status: "ready",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeRun(id: string, state: BotRun["state"], createdAt: number): BotRun {
	return {
		id,
		botId: "bot-1",
		routineId: null,
		trigger: "message",
		state,
		createdAt,
		startedAt: state === "running" ? createdAt : null,
		endedAt: null,
		error: null,
	};
}

function makeRoutine(overrides: Partial<BotRoutine> = {}): BotRoutine {
	const now = Date.now();
	return {
		id: "routine-1",
		botId: "bot-1",
		name: "Morning check",
		prompt: "Check the workspace",
		schedule: { kind: "interval", everyMs: 60_000, anchor: now },
		enabled: true,
		nextRunAt: now + 60_000,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeProposal(overrides: Partial<BotRoutineProposal> = {}): BotRoutineProposal {
	const now = Date.now();
	return {
		id: "proposal-1",
		botId: "bot-1",
		runId: "run-1",
		action: "create",
		routineId: null,
		name: "Weekday brief",
		prompt: "Summarize my unread messages.",
		schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
		enabled: true,
		expectedUpdatedAt: null,
		state: "pending",
		createdAt: now,
		resolvedAt: null,
		resultRoutineId: null,
		error: null,
		...overrides,
	};
}

function seedBot(bot = makeBot()): void {
	useUiStore.setState({ botsOpen: true });
	useBotHostStore.setState({
		...initialBotState,
		connection: { baseUrl: "http://bot.fixture", token: "fixture-token" },
		connectionState: "connected",
		connected: true,
		connecting: false,
		error: null,
		bots: [bot],
		activeBotId: bot.id,
		messages: {},
		routines: [],
		routineProposals: [],
		runs: [],
		approvals: [],
		audit: [],
		computers: {},
		streaming: {},
		restoreConnection: vi.fn(async () => {}),
		refresh: vi.fn(async () => {}),
		loadBriefings: vi.fn(async () => []),
		loadOpenLoops: vi.fn(async () => []),
		loadDeferredApprovals: vi.fn(async () => []),
		loadHumanRequests: vi.fn(async () => []),
	});
}

async function mount(element: ReactElement = <BotWindow />): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function click(element: Element | null): Promise<void> {
	if (!element) throw new Error("Expected clickable element");
	await act(async () => element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
}

function button(label: string): HTMLButtonElement | null {
	return (
		[...document.querySelectorAll<HTMLButtonElement>("button")].find(
			item => item.getAttribute("aria-label") === label,
		) ?? null
	);
}

async function openDrawerTab(label: string): Promise<void> {
	const drawer = document.querySelector("aside[data-bot-inspector-drawer]");
	if (drawer?.getAttribute("data-open") !== "true") {
		await click(document.querySelector("button[data-bot-drawer-toggle]"));
	}
	const tabBtn =
		[...document.querySelectorAll<HTMLButtonElement>("aside[data-bot-inspector-drawer] button")].find(
			item => item.getAttribute("aria-label") === label,
		) ?? null;
	await click(tabBtn);
}

async function typeInto(element: Element | null, value: string): Promise<void> {
	if (!element) throw new Error("Expected editable element");
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	activeElement = null;
	useBotHostStore.setState(initialBotState, true);
	useToastStore.setState({ toasts: [] });
	useUiStore.setState({ botsOpen: false });
	vi.restoreAllMocks();
});

describe("BotWindow", () => {
	it("renders assistant and streaming Markdown while keeping user messages literal", async () => {
		seedBot();
		const messages: BotMessage[] = [
			{
				id: "user-1",
				botId: "bot-1",
				runId: null,
				role: "user",
				content: "**literal user text**",
				createdAt: Date.now(),
			},
			{
				id: "assistant-1",
				botId: "bot-1",
				runId: null,
				role: "assistant",
				content: "**Formatted answer**\n\n- first item",
				createdAt: Date.now(),
			},
		];
		useBotHostStore.setState({ messages: { "bot-1": messages }, streaming: { "bot-1": "**Live answer**" } });
		await mount();

		const userRow = document.querySelector('[data-bot-message-role="user"]');
		const assistantRow = document.querySelector('[data-bot-message-role="assistant"]');
		expect(userRow?.textContent).toContain("**literal user text**");
		expect(userRow?.querySelector("strong")).toBeNull();
		expect(assistantRow?.querySelector("strong")?.textContent).toBe("Formatted answer");
		expect(assistantRow?.querySelector("li")?.textContent).toBe("first item");
		expect(document.querySelector(".omp-streaming strong")?.textContent).toBe("Live answer");
	});

	it("cancels the active run without showing cryptic queue pills and surfaces failures", async () => {
		seedBot();
		const cancelRun = vi.fn(async () => {
			throw new Error("Stop failed");
		});
		useBotHostStore.setState({
			runs: [
				makeRun("queued-late", "queued", 300),
				makeRun("running-1", "running", 100),
				makeRun("queued-early", "queued", 200),
			],
			cancelRun,
		});
		await mount();

		expect(document.querySelectorAll("ol li")).toHaveLength(0);
		await click(button("Stop run"));
		expect(cancelRun).toHaveBeenCalledWith("running-1");
		expect(document.querySelector("[data-bot-action-error]")?.textContent).toContain("Stop failed");
	});

	it("requires in-app confirmation before deleting a routine", async () => {
		seedBot();
		const routine = makeRoutine();
		const deleteRoutine = vi.fn(async () => {});
		useBotHostStore.setState({ routines: [routine], deleteRoutine });
		await mount();

		await openDrawerTab("Routines");
		await click(button("Delete"));
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Delete routine");
		expect(dialog?.textContent).toContain(routine.name);
		expect(deleteRoutine).not.toHaveBeenCalled();

		const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
			item => item.textContent?.trim() === "Delete",
		);
		await click(confirm ?? null);
		expect(deleteRoutine).toHaveBeenCalledWith(routine.id);
	});

	it("shows a routine confirmation card and applies it only after confirmation", async () => {
		seedBot();
		const proposal = makeProposal();
		const resolveRoutineProposal = vi.fn(async () => {});
		useBotHostStore.setState({ routineProposals: [proposal], resolveRoutineProposal });
		await mount();

		const card = document.querySelector("[data-bot-routine-proposal]");
		expect(card?.textContent).toContain("Create routine");
		expect(card?.textContent).toContain(proposal.name);
		expect(card?.textContent).toContain(proposal.prompt);
		expect(resolveRoutineProposal).not.toHaveBeenCalled();

		const confirm = [...(card?.querySelectorAll("button") ?? [])].find(
			item => item.textContent?.trim() === "Confirm",
		);
		await click(confirm ?? null);
		expect(resolveRoutineProposal).toHaveBeenCalledWith(proposal.id, true);
	});

	it("creates routines from a natural-language request instead of a manual field form", async () => {
		seedBot();
		const sendMessage = vi.fn(async () => {});
		useBotHostStore.setState({ sendMessage });
		await mount();

		await openDrawerTab("Routines");
		const request = "Every weekday at 9am, summarize my unread messages.";
		const composer = document.querySelector(
			'textarea[aria-label="e.g. Every weekday at 9am, summarize my unread messages."]',
		);
		expect(composer).not.toBeNull();
		expect(document.querySelector('input[placeholder="Routine name"]')).toBeNull();
		expect(document.querySelector("form select")).toBeNull();
		await typeInto(composer, request);
		const form = composer?.closest("form");
		await act(async () => form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
		expect(sendMessage).toHaveBeenCalledWith("bot-1", request);
		const drawer = document.querySelector('aside[aria-label="Bot inspector"]');
		expect(drawer?.getAttribute("data-open")).toBe("false");
		expect(drawer?.getAttribute("aria-hidden")).toBe("true");
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 220));
		});
		expect(
			document.querySelector('textarea[aria-label="e.g. Every weekday at 9am, summarize my unread messages."]'),
		).toBeNull();
	});

	it("surfaces offline and error states from the bot-host connection", async () => {
		seedBot();
		useBotHostStore.setState({ connected: false });
		await mount();
		expect(document.querySelector("[data-bot-connection-banner]")?.textContent).toContain("Offline");

		await act(async () => useBotHostStore.setState({ error: "Socket lost" }));
		const banner = document.querySelector("[data-bot-connection-banner]");
		expect(banner?.getAttribute("role")).toBe("alert");
		expect(banner?.textContent).toContain("Socket lost");

		await act(async () => useBotHostStore.setState({ connected: true, error: null }));
		expect(document.querySelector("[data-bot-connection-banner]")).toBeNull();
		expect(document.querySelector('[aria-label="Connected"]')).not.toBeNull();
	});

	it("hides the connection banner during the 5s silent reconnect grace window and reveals it once the grace expires", async () => {
		vi.useFakeTimers();
		try {
			seedBot();
			const startedAt = Date.now();
			useBotHostStore.setState({
				hostMode: "remote",
				hostBootstrapLoaded: true,
				connected: false,
				connecting: false,
				connectionState: "reconnecting",
				reconnectingSince: startedAt,
				error: null,
			});
			await mount();
			// Inside 5s grace window: no jarring banner flash
			expect(document.querySelector("[data-bot-connection-banner]")).toBeNull();

			// Still hidden at 4s
			await act(async () => {
				await vi.advanceTimersByTimeAsync(4_000);
			});
			expect(document.querySelector("[data-bot-connection-banner]")).toBeNull();

			// Revealed cleanly once 5s elapses
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_200);
			});
			expect(document.querySelector("[data-bot-connection-banner]")).not.toBeNull();

			// Clears immediately when reconnected
			await act(async () => {
				useBotHostStore.setState({
					connected: true,
					connectionState: "connected",
					reconnectingSince: null,
					error: null,
				});
			});
			expect(document.querySelector("[data-bot-connection-banner]")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("renders untouched Chinese default Chief welcome in English when GUI language is English, while leaving custom messages unchanged (#159)", async () => {
		seedBot();
		const chief = makeBot({ id: "chief-en", name: "Chief", isMain: true });
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			activeBotId: chief.id,
			activeTarget: { kind: "bot", id: chief.id },
			messages: {
				[chief.id]: [
					{
						id: "m-welcome",
						botId: chief.id,
						runId: null,
						role: "assistant",
						source: "chat",
						content:
							"你好，我是 **Chief**（个人核心幕僚长）。你可以直接向我下达任务、让我组建专职团队，或者随口告诉我你希望调整的巡检节奏与关注重点 — 先告诉我你想完成什么？",
						createdAt: 100,
					},
					{
						id: "m-custom",
						botId: chief.id,
						runId: "run-1",
						role: "assistant",
						source: "chat",
						content: "这是一条普通中文回复，不应被改写。",
						createdAt: 200,
					},
				],
			},
			messagesLoadedByBot: { [chief.id]: true },
			targetSummaries: {
				[`bot:${chief.id}`]: {
					lastMessageAt: 100,
					lastPreview: "你好，我是 Chief（个人核心幕僚长）。你可以直接向我下达任务…",
					unreadCount: 0,
					lastReadAt: 100,
				},
			},
		});
		await mount();
		expect(document.body.textContent).toContain("Hi, I'm Chief, your personal Chief of Staff");
		expect(document.body.textContent).not.toContain("你好，我是 Chief（个人核心幕僚长）");
		expect(document.body.textContent).toContain("这是一条普通中文回复，不应被改写。");
	});

	it("keeps Host Settings reachable with 0 bots and renders SVG avatar fallback for Chief", async () => {
		useBotHostStore.setState({
			connected: true,
			bots: [],
			activeBotId: null,
			activeTarget: null,
			routines: [],
			routineProposals: [],
			runs: [],
			approvals: [],
			audit: [],
		});
		await mount();

		const settingsBtn = button("Settings");
		expect(settingsBtn?.disabled).toBe(false);
		await click(settingsBtn);
		expect(document.body.textContent).toContain("Host & execution mode");

		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true, avatarShape: "shield" });
		await act(async () => {
			useBotHostStore.setState({
				bots: [chief],
				activeBotId: chief.id,
				activeTarget: { kind: "bot", id: chief.id },
			});
		});
		expect(document.body.textContent).toContain("Chief");
		expect(document.querySelector('[data-bot-avatar="shield"] svg')).not.toBeNull();
	});

	it("ignores IME Enter while composing, expands tool steps, and renders group chats", async () => {
		seedBot();
		const sendMessage = vi.fn(async () => {});
		useBotHostStore.setState({
			sendMessage,
			runs: [makeRun("run-tools", "succeeded", 100)],
			messages: {
				"bot-1": [
					{
						id: "msg-tools",
						botId: "bot-1",
						runId: "run-tools",
						role: "assistant",
						source: "chat",
						content: "Checked files.",
						createdAt: 200,
					},
				],
			},
			toolSteps: {
				"run-tools": [
					{
						id: "step-1",
						botId: "bot-1",
						runId: "run-tools",
						toolName: "read",
						args: { path: "README.md" },
						state: "succeeded",
						outputPreview: "42 lines read",
						startedAt: 100,
						endedAt: 150,
					},
				],
			},
			displayPrefs: { showToolSteps: true, delegationDisplay: "compact" },
		});
		await mount();

		// ToolRunGroup starts collapsed and expands on click to reveal outputPreview
		const stepButton = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("1 steps"));
		expect(stepButton).not.toBeUndefined();
		expect(document.body.textContent).not.toContain("42 lines read");
		await click(stepButton ?? null);
		expect(document.body.textContent).toContain("42 lines read");

		// IME Enter with isComposing: true must NOT send; regular Enter DOES send
		const composer = document.querySelector('textarea[aria-label="Message Test Bot…"]') as HTMLTextAreaElement | null;
		await typeInto(composer, "Drafting IME");
		const record = composer as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (record[propsKey] as { onKeyDown?: (event: object) => void } | undefined) : undefined;
		await act(async () =>
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: true },
				preventDefault: () => {},
			}),
		);
		expect(sendMessage).not.toHaveBeenCalled();

		await act(async () =>
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: false },
				preventDefault: () => {},
			}),
		);
		expect(sendMessage).toHaveBeenCalledWith("bot-1", "Drafting IME");

		// Switch to group target and verify GroupChatPanel renders group transcript
		await act(async () => {
			useBotHostStore.setState({
				groups: [
					{
						id: "grp-1",
						name: "Release Room",
						notice: "Coordinate launch",
						memberIds: ["bot-1"],
						adminBotId: "bot-1",
						mode: "admin",
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				],
				groupMessages: {
					"grp-1": [
						{
							id: "gm-1",
							groupId: "grp-1",
							runId: null,
							senderKind: "bot",
							senderBotId: "bot-1",
							content: "Release notes prepared.",
							mentions: [],
							intent: "visible",
							createdAt: 50,
						},
					],
				},
				activeTarget: { kind: "group", id: "grp-1" },
			});
		});
		expect(document.body.textContent).toContain("Release Room");
		expect(document.body.textContent).toContain("Release notes prepared.");
	});

	it("renders live thinking indicator before text streams and displays failed run error inline", async () => {
		const bot = makeBot({ id: "bot-1", name: "Chief" });
		useBotHostStore.setState({
			bots: [bot],
			activeBotId: "bot-1",
			activeTarget: { kind: "bot", id: "bot-1" },
			runs: [makeRun("run-live", "running", 100)],
			streaming: {},
		});
		await mount();

		expect(document.querySelector("[data-bot-thinking]")).not.toBeNull();

		await act(async () => {
			useBotHostStore.setState({
				runs: [
					{
						...makeRun("run-live", "failed", 100),
						endedAt: 200,
						error: "Sidecar exited (1)",
					},
				],
			});
		});

		expect(document.querySelector("[data-bot-thinking]")).toBeNull();
		expect(document.body.textContent).toContain("Sidecar exited (1)");
	});

	it("shows date dividers, visible timestamps, live retry status, and one-click Retry for failed runs", async () => {
		const bot = makeBot({ id: "bot-1", name: "Chief" });
		const sendMessage = vi.fn(async () => {});
		const yesterday = new Date(2026, 11, 4, 15, 10, 0).getTime();
		const today = new Date(2026, 11, 5, 9, 20, 0).getTime();
		useBotHostStore.setState({
			bots: [bot],
			activeBotId: "bot-1",
			activeTarget: { kind: "bot", id: "bot-1" },
			sendMessage,
			messages: {
				"bot-1": [
					{
						id: "m-old",
						botId: "bot-1",
						runId: null,
						role: "user",
						content: "Yesterday check",
						createdAt: yesterday,
					},
					{
						id: "m-today",
						botId: "bot-1",
						runId: null,
						role: "user",
						content: "Retry this prompt",
						createdAt: today,
					},
				],
			},
			runs: [
				{
					...makeRun("run-retry", "running", today + 1000),
					retryAttempt: 2,
					retryMaxAttempts: 3,
					retryReason: "503 Service Unavailable",
				},
			],
		});
		await mount();

		expect(document.querySelectorAll("[data-bot-date-divider]").length).toBe(2);
		expect(document.querySelector("[data-bot-thinking]")?.textContent).toContain("2/3");

		await act(async () => {
			useBotHostStore.setState({
				runs: [
					{
						...makeRun("run-retry", "failed", today + 1000),
						endedAt: today + 5000,
						error: "503 Service Unavailable",
					},
				],
			});
		});

		const retryButton = document.querySelector<HTMLButtonElement>('[role="alert"] button');
		expect(retryButton).not.toBeNull();
		expect(retryButton?.textContent).toContain("Retry");
		await click(retryButton);
		expect(sendMessage).toHaveBeenCalledWith("bot-1", "Retry this prompt");
	});

	it("preserves unsent composer draft on Retry, retries failed routines via runRoutine, keeps date dividers monotonic, and supports GroupChatPanel multi-bot retry + Stop", async () => {
		const chief = makeBot({ id: "bot-1", name: "Chief", isMain: true });
		const ops = makeBot({ id: "bot-2", name: "Ops" });
		const sendMessage = vi.fn(async () => {});
		const runRoutine = vi.fn(async () => {});
		const sendGroupMessage = vi.fn(async () => {});
		const cancelRun = vi.fn(async () => {});
		const day1Late = new Date(2026, 11, 4, 23, 55, 0).getTime();
		const day2Early = new Date(2026, 11, 5, 0, 5, 0).getTime();
		const day1OutOfOrder = new Date(2026, 11, 4, 23, 58, 0).getTime();

		useBotHostStore.setState({
			bots: [chief, ops],
			activeBotId: "bot-1",
			activeTarget: { kind: "bot", id: "bot-1" },
			sendMessage,
			runRoutine,
			sendGroupMessage,
			cancelRun,
			messages: {
				"bot-1": [
					{
						id: "m-1",
						botId: "bot-1",
						runId: "r-old",
						role: "user",
						source: "chat",
						content: "Late night check",
						createdAt: day1Late,
					},
					{
						id: "m-2",
						botId: "bot-1",
						runId: "r-old",
						role: "assistant",
						source: "chat",
						content: "Past midnight reply",
						createdAt: day2Early,
					},
					{
						// Out-of-order earlier timestamp after midnight must NOT create a backward 3rd date divider.
						id: "m-3",
						botId: "bot-1",
						runId: "run-chat-fail",
						role: "user",
						source: "chat",
						content: "Original failed prompt",
						createdAt: day1OutOfOrder,
					},
				],
			},
			runs: [
				{
					...makeRun("run-chat-fail", "failed", day2Early + 1000),
					endedAt: day2Early + 2000,
					error: "502 Bad Gateway",
				},
			],
		});
		await mount();

		// Monotonic date dividers: exactly 2 (Dec 4 + Dec 5), never jumping backwards.
		expect(document.querySelectorAll("[data-bot-date-divider]").length).toBe(2);

		// Type an unsent draft in the composer, then click Retry -> draft MUST remain intact!
		const composer = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Chief…"]');
		await typeInto(composer, "In-progress draft");
		const retryBtn = document.querySelector<HTMLButtonElement>('[role="alert"] button');
		await click(retryBtn);
		expect(sendMessage).toHaveBeenCalledWith("bot-1", "Original failed prompt");
		expect(composer?.value).toBe("In-progress draft");

		// When the latest failed run is a routine, Retry calls runRoutine(routineId) instead of sendMessage.
		await act(async () => {
			useBotHostStore.setState({
				routines: [
					{
						id: "routine-99",
						botId: "bot-1",
						name: "Daily Digest",
						prompt: "Summarize updates",
						schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
						enabled: true,
						nextRunAt: null,
						createdAt: day2Early,
						updatedAt: day2Early,
					},
				],
				runs: [
					{
						...makeRun("run-routine-fail", "failed", day2Early + 10_000),
						routineId: "routine-99",
						trigger: "routine",
						endedAt: day2Early + 11_000,
						error: "Routine API timeout",
					},
				],
			});
		});
		const routineRetryBtn = document.querySelector<HTMLButtonElement>('[role="alert"] button');
		await click(routineRetryBtn);
		expect(runRoutine).toHaveBeenCalledWith("routine-99");

		// Switch to GroupChatPanel: Bot 1 succeeded, Bot 2 failed -> failure alert stays visible & targeted retry @mentions Ops!
		await act(async () => {
			useBotHostStore.setState({
				groups: [
					{
						id: "grp-ops",
						name: "Ops War Room",
						notice: "",
						memberIds: ["bot-1", "bot-2"],
						adminBotId: "bot-1",
						mode: "everyone",
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				],
				groupMessages: {
					"grp-ops": [
						{
							id: "gm-u1",
							groupId: "grp-ops",
							runId: null,
							senderKind: "user",
							senderBotId: null,
							content: "Check cluster",
							mentions: [],
							intent: "visible",
							createdAt: day2Early + 20_000,
						},
						{
							id: "gm-b1",
							groupId: "grp-ops",
							runId: "gr-ok",
							senderKind: "bot",
							senderBotId: "bot-1",
							content: "Chief ok",
							mentions: [],
							intent: "visible",
							createdAt: day2Early + 22_000,
						},
					],
				},
				runs: [
					{
						...makeRun("gr-fail", "failed", day2Early + 20_500),
						botId: "bot-2",
						groupId: "grp-ops",
						endedAt: day2Early + 21_000,
						error: "Ops upstream reset",
					},
					{
						...makeRun("gr-ok", "succeeded", day2Early + 20_500),
						botId: "bot-1",
						groupId: "grp-ops",
						endedAt: day2Early + 22_000,
					},
				],
				activeTarget: { kind: "group", id: "grp-ops" },
			});
		});

		const groupAlert = document.querySelector('[role="alert"]');
		expect(groupAlert?.textContent).toContain("Ops");
		expect(groupAlert?.textContent).toContain("Ops upstream reset");
		const groupComposer = document.querySelector<HTMLTextAreaElement>("section textarea");
		await typeInto(groupComposer, "Keep my group draft");
		await click(groupAlert?.querySelector<HTMLButtonElement>("button") ?? null);
		expect(sendGroupMessage).toHaveBeenCalledWith("grp-ops", "@Ops Check cluster");
		expect(groupComposer?.value).toBe("Keep my group draft");

		// GroupChatPanel Stop button cancels active group runs.
		await act(async () => {
			useBotHostStore.setState({
				runs: [
					{
						...makeRun("gr-running", "running", day2Early + 30_000),
						botId: "bot-2",
						groupId: "grp-ops",
					},
				],
			});
		});
		const stopBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Stop run"]');
		expect(stopBtn).not.toBeNull();
		await click(stopBtn);
		expect(cancelRun).toHaveBeenCalledWith("gr-running");
	});

	it("preserves unsent drafts across target switches, handles Escape/Cmd+K, waiting_human banner, dismissible failure, GroupChat @mention keyboard nav, and Routines structured edit", async () => {
		const bot1 = makeBot({ id: "bot-1", name: "Chief", isMain: true });
		const bot2 = makeBot({ id: "bot-2", name: "Ops", role: "SRE" });
		const group = {
			id: "grp-1",
			name: "Incident Room",
			notice: "",
			memberIds: ["bot-1", "bot-2"],
			adminBotId: "bot-1",
			mode: "admin" as const,
			workDir: null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		const routine = makeRoutine({ id: "routine-edit", botId: "bot-1", name: "Hourly Digest", prompt: "Check logs" });
		const manualRoutineRun: BotRun = {
			...makeRun("run-manual-1", "succeeded", Date.now() - 10_000),
			botId: "bot-1",
			routineId: routine.id,
			trigger: "manual",
			endedAt: Date.now() - 5_000,
		};
		const sendMessage = vi.fn(async () => {});
		const sendGroupMessage = vi.fn(async () => {});
		const updateRoutine = vi.fn(async () => ({ ...routine, name: "Renamed Digest" }));
		const createRoutine = vi.fn(async () => routine);

		seedBot(bot1);
		useBotHostStore.setState({
			bots: [bot1, bot2],
			groups: [group],
			activeBotId: bot1.id,
			activeTarget: { kind: "bot", id: bot1.id },
			routines: [routine],
			runs: [
				manualRoutineRun,
				{
					...makeRun("run-fail-dismiss", "failed", Date.now() - 1_000),
					botId: "bot-1",
					endedAt: Date.now() - 500,
					error: "Dismissible upstream error",
				},
			],
			messages: {
				"bot-1": [
					{
						id: "m-user-1",
						botId: "bot-1",
						role: "user",
						content: "Inspect prod metrics",
						runId: null,
						createdAt: Date.now() - 2_000,
					},
					{
						id: "m-asst-1",
						botId: "bot-1",
						role: "assistant",
						content: "All services nominal",
						runId: null,
						createdAt: Date.now() - 1_500,
					},
				],
			},
			computers: {
				"bot-1": {
					botId: "bot-1",
					state: "running",
					containerId: "c1",
					ip: "127.0.0.1",
					takeover: false,
					controlState: "waiting_human",
					helpReason: "2FA prompt requires input",
				},
			},
			sendMessage,
			sendGroupMessage,
			updateRoutine,
			createRoutine,
			loadMessages: vi.fn(async () => {}),
			loadGroupMessages: vi.fn(async () => {}),
		});

		await mount(<BotWindow />);

		// 1. waiting_human sticky banner renders with reason & CTA
		const waitingBanner = document.querySelector("[data-bot-control-banner]");
		expect(waitingBanner?.textContent).toContain("2FA prompt requires input");

		// 2. Dismiss failed run alert via Close button clears the alert
		const alertBox = document.querySelector('[role="alert"]');
		expect(alertBox?.textContent).toContain("Dismissible upstream error");
		const dismissBtn = alertBox?.querySelector<HTMLButtonElement>('button[aria-label="Close"]') ?? null;
		expect(dismissBtn).not.toBeNull();
		await click(dismissBtn);
		expect(document.querySelector('[role="alert"]')).toBeNull();

		// 3. Message quote action injects blockquote into composer and preserves across bot switch
		const quoteBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Quote in reply"]');
		expect(quoteBtn).not.toBeNull();
		await click(quoteBtn);
		const composer = document.querySelector<HTMLTextAreaElement>("section textarea");
		expect(composer?.value).toContain("> ");

		await act(async () => {
			useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-2" });
		});
		const bot2Composer = document.querySelector<HTMLTextAreaElement>("section textarea");
		expect(bot2Composer?.value).toBe("");
		await typeInto(bot2Composer, "Ops draft text");

		await act(async () => {
			useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-1" });
		});
		expect(useBotHostStore.getState().draftsByTarget["bot:bot-1"]?.text).toContain("> ");
		expect(useBotHostStore.getState().draftsByTarget["bot:bot-2"]?.text).toBe("Ops draft text");
		const restoredComposer = document.querySelector<HTMLTextAreaElement>("section textarea");
		expect(restoredComposer?.value || restoredComposer?.defaultValue).toContain("> ");

		// 4. Open Routines drawer, verify manual routine run is counted, open Edit modal, and Escape closes drawer
		await openDrawerTab("Routines");
		expect(document.body.textContent).toContain("1 runs");
		const editBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Edit routine"]');
		expect(editBtn).not.toBeNull();
		await click(editBtn);
		const nameInput = document.querySelector<HTMLInputElement>("#routine-edit-name");
		expect(nameInput?.value).toBe("Hourly Digest");
		await act(async () => {
			const form = nameInput?.closest("form");
			form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateRoutine).toHaveBeenCalledWith(
			"routine-edit",
			expect.objectContaining({ name: "Hourly Digest", prompt: "Check logs" }),
		);

		// Press Escape to close the open drawer
		expect(document.querySelector(".omp-bot-drawer-shell")?.getAttribute("data-open")).toBe("true");
		await act(async () => {
			const escEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			window.dispatchEvent(escEvent);
		});
		expect(document.querySelector(".omp-bot-drawer-shell")?.getAttribute("data-open")).toBe("false");

		// 5. GroupChat @mention popover keyboard selection (ArrowDown + Enter inserts mention without sending)
		await act(async () => {
			useBotHostStore.getState().setActiveTarget({ kind: "group", id: "grp-1" });
		});
		const groupComposer = document.querySelector<HTMLTextAreaElement>("section textarea")!;
		Object.defineProperty(groupComposer, "selectionStart", { configurable: true, value: 1 });
		await typeInto(groupComposer, "@");
		const listbox = document.querySelector('[role="listbox"]');
		expect(listbox).not.toBeNull();
		const getComposerKeyDown = () => {
			const rec = groupComposer as unknown as Record<string, unknown>;
			const key = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
			return key ? (rec[key] as { onKeyDown?: (event: object) => void } | undefined)?.onKeyDown : undefined;
		};
		await act(async () => {
			getComposerKeyDown()?.({
				key: "ArrowDown",
				shiftKey: false,
				nativeEvent: { key: "ArrowDown", isComposing: false },
				preventDefault: () => {},
			});
		});
		await act(async () => {
			getComposerKeyDown()?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: false },
				preventDefault: () => {},
			});
		});
		expect(sendGroupMessage).not.toHaveBeenCalled();
		expect(useBotHostStore.getState().draftsByTarget["group:grp-1"]?.text).toBe("@Chief ");
	});

	it("preserves midnight 00:30 schedule and custom interval schedules when editing routines", async () => {
		const bot1 = makeBot({ id: "bot-1", name: "Chief", isMain: true });
		const updateRoutine = vi.fn(async () => null);
		const midnightRoutine: BotRoutine = {
			id: "routine-midnight",
			botId: "bot-1",
			name: "Midnight Audit",
			prompt: "Audit midnight logs",
			schedule: { kind: "cron", expr: "30 0 * * *", tz: "UTC" },
			enabled: true,
			nextRunAt: Date.now() + 3_600_000,
			createdAt: Date.now() - 10_000,
			updatedAt: Date.now() - 10_000,
		};
		const customIntervalRoutine: BotRoutine = {
			id: "routine-5m",
			botId: "bot-1",
			name: "5m Pulse",
			prompt: "Ping edge",
			schedule: { kind: "interval", everyMs: 300_000, anchor: Date.now() },
			enabled: true,
			nextRunAt: Date.now() + 300_000,
			createdAt: Date.now() - 10_000,
			updatedAt: Date.now() - 10_000,
		};

		seedBot(bot1);
		useBotHostStore.setState({
			bots: [bot1],
			activeBotId: bot1.id,
			activeTarget: { kind: "bot", id: bot1.id },
			routines: [midnightRoutine, customIntervalRoutine],
			updateRoutine,
			loadMessages: vi.fn(async () => {}),
		});

		await mount(<BotWindow />);
		await openDrawerTab("Routines");

		// Routines sort by soonest nextRunAt: editBtns[0] is "5m Pulse" (+5m), editBtns[1] is "Midnight Audit" (+1h).
		const editBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit routine"]'));
		expect(editBtns).toHaveLength(2);

		// 1. Custom 5m interval routine defaults to "keep" preset and omits schedule when only name/prompt are submitted.
		await click(editBtns[0] ?? null);
		const nameInput = document.querySelector<HTMLInputElement>("#routine-edit-name");
		expect(nameInput?.value).toBe("5m Pulse");
		await act(async () => {
			nameInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateRoutine).toHaveBeenLastCalledWith("routine-5m", {
			name: "5m Pulse",
			prompt: "Ping edge",
		});

		// 2. Midnight 00:30 routine loads time input as "00:30" (NOT "09:30") and preserves hour 0 + UTC tz when edited to 00:45.
		await click(editBtns[1] ?? null);
		const timeInput = document.querySelector<HTMLInputElement>('input[type="time"]');
		expect(timeInput?.value).toBe("00:30");
		await typeInto(timeInput, "00:45");
		await act(async () => {
			timeInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateRoutine).toHaveBeenLastCalledWith("routine-midnight", {
			name: "Midnight Audit",
			prompt: "Audit midnight logs",
			schedule: { kind: "cron", expr: "45 0 * * *", tz: "UTC" },
		});
	});

	it("surfaces reset session failures inside ConfirmDialog without closing and prevents duplicate reset calls", async () => {
		const bot = makeBot({ id: "bot-1", name: "Chief" });
		const pending = Promise.withResolvers<void>();
		const resetBotSession = vi.fn(() => pending.promise);

		seedBot(bot);
		useBotHostStore.setState({
			activeTarget: { kind: "bot", id: bot.id },
			resetBotSession,
		});

		await mount();

		await click(button("Clear conversation session"));
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();

		const confirmBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			item => item.textContent?.trim() === "Confirm reset",
		);
		expect(confirmBtn).toBeDefined();

		await act(async () => {
			confirmBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			confirmBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(resetBotSession).toHaveBeenCalledTimes(1);

		await act(async () => {
			pending.reject(new Error("Reset timed out"));
			await pending.promise.catch(() => undefined);
		});

		// Dialog stays open and displays the failure alert so the user can see what failed.
		const alertEl = document.querySelector('[role="dialog"] [data-bot-action-error]');
		expect(alertEl?.textContent).toContain("Reset timed out");
	});

	it("does not steal focus on Cmd+K while a modal dialog is open and resets Activity initialTab after logs focus", async () => {
		const bot = makeBot({ id: "bot-1", name: "Chief" });
		const focusSearchSpy = vi.fn();
		window.addEventListener("omp:bots-focus-search", focusSearchSpy);

		seedBot(bot);
		useBotHostStore.setState({
			activeTarget: { kind: "bot", id: bot.id },
			loadLogs: vi.fn(async () => []),
		});

		await mount();

		// Open reset dialog (role="dialog"), then press Cmd+K -> must NOT dispatch focus-search.
		await click(button("Clear conversation session"));
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();
		await act(async () => {
			const ev = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
				key: "k",
				metaKey: true,
			});
			window.dispatchEvent(ev);
		});
		expect(focusSearchSpy).not.toHaveBeenCalled();
		window.removeEventListener("omp:bots-focus-search", focusSearchSpy);

		// Cancel dialog, then test Escape cancels queued DM run and surfaces cancelRun errors via toast.
		const cancelBtn = [...(document.querySelector('[role="dialog"]')?.querySelectorAll("button") ?? [])].find(
			item => item.textContent?.trim() === "Cancel",
		);
		await click(cancelBtn ?? null);
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 220));
		});

		const cancelRun = vi.fn(async () => {
			throw new Error("Cancel rejected");
		});
		await act(async () => {
			useBotHostStore.setState({
				runs: [makeRun("queued-only-1", "queued", Date.now())],
				cancelRun,
			});
		});

		await act(async () => {
			const esc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			window.dispatchEvent(esc);
			await Promise.resolve();
		});
		expect(cancelRun).toHaveBeenCalledWith("queued-only-1");
		expect(useToastStore.getState().toasts.some(item => item.message.includes("Cancel rejected"))).toBe(true);
	});

	it("preserves unsaved settings across opening/cancelling New Bot, resets dirty panel on discard, and resets Activity initialTab after logs focus", async () => {
		const bot = makeBot({ id: "bot-1", name: "Chief", isMain: true });
		seedBot(bot);
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			activeBotId: bot.id,
			activeTarget: null,
			unreadLogErrorsByBot: { [bot.id]: 2 },
			restoreConnection: vi.fn(async () => {}),
			loadMessages: vi.fn(async () => {}),
			loadLogs: vi.fn(async () => []),
		});

		await mount();

		// Open Settings and edit bot name so settingsDirtyRef becomes true.
		await click(button("Settings"));
		const nameInput = document.querySelector<HTMLInputElement>("aside[data-bot-inspector-drawer] input");
		expect(nameInput).not.toBeNull();
		await typeInto(nameInput, "Chief Renamed");

		// Clicking the already-displayed fallback bot in sidebar MUST NOT trigger unsaved changes dialog.
		const chiefRow = [
			...document.querySelectorAll<HTMLButtonElement>('aside[aria-label="Bot team roster"] button'),
		].find(b => b.getAttribute("aria-current") === "page");
		expect(chiefRow).toBeDefined();
		await click(chiefRow ?? null);
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		// Clicking New Bot opens CreateBotDialog directly without wiping unsaved settings state.
		await click(button("New Bot"));
		expect(document.body.textContent).toContain("Create a bot");

		// Cancelling CreateBotDialog leaves Settings dirty so closing the drawer still prompts!
		const cancelCreateBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			b => b.textContent?.trim() === "Cancel",
		);
		await click(cancelCreateBtn ?? null);
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		await click(button("Close"));
		const unsavedDialog = document.querySelector('[role="dialog"]');
		expect(unsavedDialog?.textContent).toContain("Unsaved changes");

		// Confirming Discard changes resets the dirty Settings panel via discardNonce even if reopened during exit transition.
		const discardBtn = [...(unsavedDialog?.querySelectorAll("button") ?? [])].find(
			b => b.textContent?.trim() === "Discard changes",
		);
		await click(discardBtn ?? null);
		await click(button("Settings"));
		const reopenedInput = document.querySelector<HTMLInputElement>("aside[data-bot-inspector-drawer] input");
		expect(reopenedInput?.value).toBe("Chief");

		// Close clean Settings drawer, then open Activity via /logs slash command -> Logs tab active;
		// close drawer, then open Activity normally from header -> Runs tab (not stuck on Logs).
		await click(button("Close"));
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 220));
		});

		const composer = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Chief…"]');
		await typeInto(composer, "/logs");
		const rec = composer as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
		const props = propsKey ? (rec[propsKey] as { onKeyDown?: (event: object) => void } | undefined) : undefined;
		await act(async () =>
			props?.onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				nativeEvent: { key: "Enter", isComposing: false },
				preventDefault: () => {},
			}),
		);
		expect(document.querySelector("aside[data-bot-inspector-drawer]")?.textContent).toContain("No runtime logs yet.");

		// Close Activity drawer, wait for exit unmount, then open drawer via Settings icon and switch to Activity -> Runs tab (not stuck on Logs).
		await click(button("Close"));
		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 220));
		});
		await click(document.querySelector("button[data-bot-drawer-toggle]"));
		await click(
			[...document.querySelectorAll<HTMLButtonElement>("aside[data-bot-inspector-drawer] button")].find(
				item => item.getAttribute("aria-label") === "Routines" || item.getAttribute("aria-label") === "Activity",
			)
				? ([...document.querySelectorAll<HTMLButtonElement>("aside[data-bot-inspector-drawer] button")].find(
						item => item.getAttribute("aria-label") === "Activity",
					) ?? null)
				: null,
		);
		expect(document.querySelector("aside[data-bot-inspector-drawer]")?.textContent).toContain("No runs yet.");
	});

	it("keeps top bar minimal with a single Settings toggle, hides Computer on local/native hosts, and exposes Computer only on Docker hosts", async () => {
		const bot = makeBot({ id: "bot-opt-a", name: "Chief", isMain: true });
		seedBot(bot);
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			activeBotId: bot.id,
			activeTarget: { kind: "bot", id: bot.id },
			restoreConnection: vi.fn(async () => {}),
			loadMessages: vi.fn(async () => {}),
		});

		await mount();

		// Header has ONLY the single Settings icon toggle — no top-bar segmented Computer/Routines/Activity buttons.
		const header = document.querySelector("header");
		expect(header?.querySelector("button[data-bot-drawer-toggle]")).not.toBeNull();
		expect(header?.querySelector('button[aria-label="Routines"]')).toBeNull();
		expect(header?.querySelector('button[aria-label="Activity"]')).toBeNull();
		expect(header?.querySelector('button[aria-label="Computer"]')).toBeNull();
		expect(header?.querySelector('button[aria-label="Workspace"]')).toBeNull();

		// Opening the drawer on local mode exposes Settings, Routines, Activity, Autonomy, Memory, Brain, and Workspace (F-01 / F-02 / F-03).
		await click(header?.querySelector("button[data-bot-drawer-toggle]") ?? null);
		let drawer = document.querySelector("aside[data-bot-inspector-drawer]");
		expect(drawer?.querySelector('button[aria-label="Settings"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Routines"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Activity"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Memory"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Brain"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Workspace"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Computer"]')).toBeNull();

		// Switching to remote Native Host keeps Workspace (non-Docker label) and hides Docker-only "Computer".
		await act(async () => {
			useBotHostStore.setState({ hostMode: "remote", hostBackend: "native", hostCapabilities: ["native-host"] });
		});
		drawer = document.querySelector("aside[data-bot-inspector-drawer]");
		expect(drawer?.querySelector('button[aria-label="Workspace"]')).not.toBeNull();
		expect(drawer?.querySelector('button[aria-label="Computer"]')).toBeNull();

		// Switching to Docker host labels the tab Computer inside the drawer (never in the main header).
		await act(async () => {
			useBotHostStore.setState({ hostMode: "local-docker", hostBackend: "docker", hostCapabilities: [] });
		});
		drawer = document.querySelector("aside[data-bot-inspector-drawer]");
		expect(drawer?.querySelector('button[aria-label="Computer"]')).not.toBeNull();
		expect(header?.querySelector('button[aria-label="Computer"]')).toBeNull();
	});

	it("prompts before discarding unsaved Docker computer file edits when closing the drawer or switching bots", async () => {
		const botA = makeBot({ id: "bot-a", name: "Chief", isMain: true });
		const botB = makeBot({ id: "bot-b", name: "Helper" });
		useUiStore.setState({ botsOpen: true });
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local-docker",
			hostBackend: "docker",
			connection: null,
			connectionState: "connected",
			connected: true,
			connecting: false,
			bots: [botA, botB],
			activeBotId: botA.id,
			activeTarget: { kind: "bot", id: botA.id },
			filesCache: {
				[botA.id]: {
					".": [{ name: "readme.md", path: "readme.md", kind: "file", size: 10, updatedAt: 1 }],
				},
			},
			restoreConnection: vi.fn(async () => {}),
			loadMessages: vi.fn(async () => {}),
			listFiles: vi.fn(async () => []),
			readFile: vi.fn(async () => "original"),
		});

		await mount();

		// Open inspector drawer, switch to Computer tab (Docker host), open readme.md, and make an unsaved edit.
		await click(document.querySelector("button[data-bot-drawer-toggle]"));
		await click(
			[...document.querySelectorAll<HTMLButtonElement>("aside[data-bot-inspector-drawer] button")].find(
				item => item.getAttribute("aria-label") === "Computer",
			) ?? null,
		);
		const fileBtn = [...document.querySelectorAll<HTMLButtonElement>("aside[data-bot-inspector-drawer] button")].find(
			b => b.textContent?.includes("readme.md"),
		);
		expect(fileBtn).toBeDefined();
		await click(fileBtn ?? null);

		const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="readme.md"]');
		expect(editor).not.toBeNull();
		await typeInto(editor, "unsaved edits");

		// Trying to close the Workspace drawer prompts for confirmation.
		await click(button("Close"));
		let dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Unsaved changes");

		// Cancelling keeps the drawer open.
		const cancelBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(b => b.textContent?.trim() === "Cancel");
		await click(cancelBtn ?? null);
		expect(document.querySelector("aside[data-bot-inspector-drawer]")?.getAttribute("data-open")).toBe("true");

		// Trying to switch to Helper bot also prompts; confirming discards and switches.
		const helperBtn = [
			...document.querySelectorAll<HTMLButtonElement>('aside[aria-label="Bot team roster"] button'),
		].find(b => b.textContent?.includes("Helper"));
		expect(helperBtn).toBeDefined();
		await click(helperBtn ?? null);
		dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Unsaved changes");

		const discardBtn = [...(dialog?.querySelectorAll("button") ?? [])].find(
			b => b.textContent?.trim() === "Discard changes",
		);
		await click(discardBtn ?? null);
		expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: botB.id });
	});

	it("allows cancelling an in-flight reset session ConfirmDialog while keeping Confirm disabled", async () => {
		const bot = makeBot({ id: "bot-reset-cancel", name: "Chief", isMain: true });
		const pendingReset = Promise.withResolvers<void>();
		const resetBotSession = vi.fn(() => pendingReset.promise);
		seedBot(bot);
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			activeBotId: bot.id,
			activeTarget: { kind: "bot", id: bot.id },
			resetBotSession,
			restoreConnection: vi.fn(async () => {}),
			loadMessages: vi.fn(async () => {}),
		});

		await mount();

		const resetHeaderBtn = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Clear conversation session"]',
		);
		await click(resetHeaderBtn);

		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog).not.toBeNull();
		const confirmBtn = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			b => b.textContent?.trim() === "Confirm reset",
		);
		const cancelBtn = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			b => b.textContent?.trim() === "Cancel",
		);
		expect(confirmBtn).toBeDefined();
		expect(cancelBtn).toBeDefined();

		// Start hung reset: Confirm disables while Cancel remains enabled via allowCancelWhileBusy.
		await click(confirmBtn ?? null);
		expect(resetBotSession).toHaveBeenCalledTimes(1);
		expect(confirmBtn?.disabled).toBe(true);
		expect(cancelBtn?.disabled).toBe(false);

		// Cancel dismisses the hung reset dialog cleanly and ignores late rejection.
		await click(cancelBtn ?? null);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(resetHeaderBtn?.disabled).toBe(false);

		await act(async () => {
			pendingReset.reject(new Error("late failure"));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("stays quiet when warm-mounted inactive and avoids redundant restoreConnection when already connected (#140)", async () => {
		const bot = makeBot({ id: "bot-warm", name: "WarmBot" });
		const restoreConnection = vi.fn(async () => {});
		const clearActiveUnread = vi.fn();
		const cancelRun = vi.fn(async () => {});
		seedBot(bot);
		useBotHostStore.setState({
			activeBotId: bot.id,
			activeTarget: { kind: "bot", id: bot.id },
			runs: [makeRun("run-active", "running", 100)],
			restoreConnection,
			clearActiveUnread,
			cancelRun,
		});

		await mount(<BotWindow active />);
		expect(restoreConnection).toHaveBeenCalledTimes(1);
		expect(clearActiveUnread).toHaveBeenCalledTimes(1);

		// Deactivate (simulate returning to coding mode while BotWindow stays warm-mounted).
		restoreConnection.mockClear();
		clearActiveUnread.mockClear();
		const focusSearchSpy = vi.fn();
		window.addEventListener("omp:bots-focus-search", focusSearchSpy);
		await act(async () =>
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			),
		);

		// Global shortcuts and focus-based unread clearing must NOT fire while inactive.
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			const cmdK = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(cmdK, "key", { value: "k" });
			Object.defineProperty(cmdK, "metaKey", { value: true });
			window.dispatchEvent(cmdK);
			const esc = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc, "key", { value: "Escape" });
			window.dispatchEvent(esc);
		});
		expect(clearActiveUnread).not.toHaveBeenCalled();
		expect(focusSearchSpy).not.toHaveBeenCalled();
		expect(cancelRun).not.toHaveBeenCalled();
		window.removeEventListener("omp:bots-focus-search", focusSearchSpy);

		// Re-activate while still connected: must NOT re-run restoreConnection, but DOES clear unread.
		await act(async () =>
			root?.render(
				<I18nProvider>
					<BotWindow active />
				</I18nProvider>,
			),
		);
		expect(restoreConnection).not.toHaveBeenCalled();
		expect(clearActiveUnread).toHaveBeenCalledTimes(1);

		// If connection dropped while inactive, re-activating triggers restoreConnection again.
		await act(async () =>
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			),
		);
		useBotHostStore.setState({ connectionState: "disconnected", connected: false, connecting: false });
		await act(async () =>
			root?.render(
				<I18nProvider>
					<BotWindow active />
				</I18nProvider>,
			),
		);
		expect(restoreConnection).toHaveBeenCalledTimes(1);
	});

	it("shows connecting state instead of empty onboarding before local restore settles and closes inline find bar on deactivate", async () => {
		useUiStore.setState({ botsOpen: true });
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: false,
			connecting: false,
			restoreAttempted: false,
			error: null,
			bots: [],
			restoreConnection: vi.fn(async () => {}),
		});
		await mount(<BotWindow active />);
		expect(document.body.textContent).toContain("Connecting");
		expect(document.body.textContent).not.toContain("Create Bot");

		// Now seed a bot, open the inline find bar, and verify deactivating BotWindow closes it cleanly.
		await act(async () => {
			seedBot(makeBot({ id: "bot-find", name: "FindBot" }));
		});
		await act(async () => {
			const findEv = new Event("omp:bots-find");
			Object.defineProperty(findEv, "detail", { value: "find" });
			window.dispatchEvent(findEv);
		});
		expect(document.querySelector("[data-bot-find-bar]")).not.toBeNull();

		await act(async () =>
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			),
		);
		expect(document.querySelector("[data-bot-find-bar]")).toBeNull();
	});

	it("renders empty starters instead of a permanent spinner for new bots/groups and failed local bootstrap, and toggles data-bots-overlay with active", async () => {
		const createdBot = makeBot({ id: "bot-fresh", name: "FreshBot" });
		useUiStore.setState({ botsOpen: true });
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: false,
			connecting: false,
			connectionState: "disconnected",
			restoreAttempted: true,
			error: "Local host failed to boot",
			bots: [createdBot],
			activeBotId: createdBot.id,
			activeTarget: { kind: "bot", id: createdBot.id },
			messages: {},
			messagesLoadedByBot: {},
			restoreConnection: vi.fn(async () => {}),
		});

		await mount(<BotWindow active />);
		expect(document.querySelector("[data-bots-overlay]")).not.toBeNull();
		// Disconnected / failed local connection must NOT spin forever on awaitingInitialMessages
		expect(document.querySelector("main .animate-spin")).toBeNull();
		expect(document.body.textContent).toContain("FreshBot");

		// When inactive, data-bots-overlay is removed so BrowserPanel never treats hidden BotWindow as a covering overlay
		await act(async () =>
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			),
		);
		expect(document.querySelector("[data-bots-overlay]")).toBeNull();

		// Switch to newly created group with groupMessagesLoaded: true -> shows empty room hint instead of spinner
		await act(async () => {
			useBotHostStore.setState({
				connected: true,
				connectionState: "connected",
				error: null,
				groups: [
					{
						id: "grp-fresh",
						name: "Fresh Room",
						notice: "Welcome to the new room",
						memberIds: [createdBot.id],
						adminBotId: createdBot.id,
						mode: "everyone",
						workDir: null,
						createdAt: 1,
						updatedAt: 1,
					},
				],
				groupMessages: { "grp-fresh": [] },
				groupMessagesLoaded: { "grp-fresh": true },
				activeTarget: { kind: "group", id: "grp-fresh" },
			});
			root?.render(
				<I18nProvider>
					<BotWindow active />
				</I18nProvider>,
			);
		});
		expect(document.querySelector("main .animate-spin")).toBeNull();
		expect(document.body.textContent).toContain("Welcome to the new room");
	});

	it("preserves scrolled-up position across 0x0 hidden scroll events, defers unread/jump consumption while hidden, and windows >80 messages with auto-expand on scroll-top", async () => {
		const bot = makeBot({ id: "bot-win", name: "WindowBot" });
		const baseTs = new Date(2026, 11, 10, 10, 0, 0).getTime();
		const manyMessages: BotMessage[] = Array.from({ length: 110 }, (_, i) => ({
			id: `msg-${i + 1}`,
			botId: bot.id,
			runId: `run-${i + 1}`,
			role: i % 2 === 0 ? "user" : "assistant",
			source: "chat",
			content: `Message number ${i + 1}`,
			createdAt: baseTs + i * 1000,
		}));

		seedBot(bot);
		useBotHostStore.setState({
			activeTarget: { kind: "bot", id: bot.id },
			messagesLoadedByBot: { [bot.id]: true },
			messages: { [bot.id]: manyMessages },
		});

		await mount(<BotWindow active />);

		// Progressive tail windowing: initially renders last 80 rows (msg-31..msg-110), keeping DOM capped.
		expect(document.querySelector('[data-bot-message-id="msg-110"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-message-id="msg-1"]')).toBeNull();
		expect(document.querySelectorAll("[data-bot-message-id]").length).toBe(80);
		// Top windowed row still renders a date divider.
		expect(document.querySelectorAll("[data-bot-date-divider]").length).toBeGreaterThanOrEqual(1);

		const scroller = document.querySelector(".omp-bot-transcript-scroll") as HTMLDivElement;
		let mockScrollHeight = 2000;
		let mockClientHeight = 400;
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => mockClientHeight });

		// Scroll up into mid-history (unpinning from bottom)
		scroller.scrollTop = 600;
		await act(async () => {
			scroller.dispatchEvent(new Event("scroll"));
		});

		// Hide BotWindow (warm-mounted display:none collapses dimensions to 0x0 and emits native scroll event)
		mockScrollHeight = 0;
		mockClientHeight = 0;
		scroller.scrollTop = 0;
		await act(async () => {
			scroller.dispatchEvent(new Event("scroll"));
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			);
		});

		// Re-activate BotWindow without pending jump first to verify savedScrollTop (600) was NOT wiped by 0x0 hidden scroll!
		mockScrollHeight = 2000;
		mockClientHeight = 400;
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWindow active />
				</I18nProvider>,
			);
		});
		expect(scroller.scrollTop).toBe(600);

		// Scrolling near top (<= 160px) automatically expands the progressive tail window to include msg-1!
		scroller.scrollTop = 40;
		await act(async () => {
			scroller.dispatchEvent(new Event("scroll"));
		});
		expect(document.querySelector('[data-bot-message-id="msg-1"]')).not.toBeNull();
		expect(document.querySelectorAll("[data-bot-message-id]").length).toBe(110);

		// Hide BotWindow again, queue jumpToRunRequest while hidden -> deferred until active=true!
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			useBotHostStore.getState().requestJumpToRun({ kind: "bot", id: bot.id }, "run-5", "msg-5");
		});
		expect(useBotHostStore.getState().jumpToRunRequest).not.toBeNull();

		const scrollIntoViewSpy = vi.fn();
		(HTMLElement.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView = scrollIntoViewSpy;
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWindow active />
				</I18nProvider>,
			);
		});
		expect(useBotHostStore.getState().jumpToRunRequest).toBeNull();
		expect(document.querySelector('[data-bot-message-id="msg-5"]')).not.toBeNull();
		expect(scrollIntoViewSpy).toHaveBeenCalled();
	});

	it("lazily loads briefings, deferred approvals, and human requests only when active, renders a clean 4-tab header, and displays proactive updates and human requests inline in chat", async () => {
		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true, avatarShape: "shield" });
		const loadBriefings = vi.fn(async () => []);
		const loadDeferredApprovals = vi.fn(async () => []);
		const loadHumanRequests = vi.fn(async () => []);

		seedBot(chief);
		useBotHostStore.setState({
			hostMode: "local",
			bots: [chief],
			activeBotId: chief.id,
			activeTarget: { kind: "bot", id: chief.id },
			loadBriefings,
			loadDeferredApprovals,
			loadHumanRequests,
			briefings: [
				{
					id: "bf-1",
					botId: chief.id,
					tier: "proactive",
					title: "Morning Pulse",
					summary: "Key upstream findings ready.",
					bodyMd: "Key upstream findings ready.",
					topicTags: ["omp"],
					deliveredAt: Date.now(),
					readAt: null,
					rating: 0,
					createdAt: Date.now(),
				},
			],
			deferredApprovals: [
				{
					id: "def-1",
					botId: chief.id,
					title: "Post GitHub Comment",
					actionSummary: "Comment on PR #42",
					toolName: "gh_comment",
					argsJson: '{"pr":42}',
					riskCategory: "external_write",
					tainted: false,
					status: "pending",
					createdAt: Date.now(),
				},
			],
			humanRequests: [
				{
					id: "hr-win-1",
					botId: chief.id,
					kind: "decision",
					title: "Pick staging region",
					reason: "us-east-1 or eu-west-1 for preview deploy?",
					status: "pending",
					createdAt: Date.now(),
				},
			],
		});

		// Hidden BotWindow must NOT trigger executive data loading.
		await mount(<BotWindow active={false} />);
		expect(loadBriefings).not.toHaveBeenCalled();
		expect(loadDeferredApprovals).not.toHaveBeenCalled();
		expect(loadHumanRequests).not.toHaveBeenCalled();

		// Activating BotWindow triggers lazy loading once.
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWindow active />
				</I18nProvider>,
			);
		});
		expect(loadBriefings).toHaveBeenCalledTimes(1);
		expect(loadDeferredApprovals).toHaveBeenCalledTimes(1);
		expect(loadHumanRequests).toHaveBeenCalledTimes(1);

		// Header stays ultra-minimal with a single Settings icon toggle — all inspector tabs live inside the right drawer!
		expect(document.querySelectorAll("header .omp-segmented button")).toHaveLength(0);
		expect(document.querySelector("header button[data-bot-drawer-toggle]")).not.toBeNull();
		expect(button("Pulse Briefings")).toBeNull();
		expect(button("Needs You")).toBeNull();
		await click(document.querySelector("header button[data-bot-drawer-toggle]"));
		const drawerTabButtons = [
			...document.querySelectorAll<HTMLButtonElement>(
				"aside[data-bot-inspector-drawer] [data-bot-drawer-tabs] button",
			),
		];
		expect(drawerTabButtons).toHaveLength(7);
		expect(button("Settings")).not.toBeNull();
		expect(button("Routines")).not.toBeNull();
		expect(button("Activity")).not.toBeNull();
		expect(button("Autonomy")).not.toBeNull();
		expect(button("Memory")).not.toBeNull();
		expect(button("Brain")).not.toBeNull();
		expect(button("Workspace")).not.toBeNull();
		expect(button("Computer")).toBeNull();

		// Proactive briefing, pending deferred approval, and pending human request render natively inline inside the chat stream.
		const mainChat = document.querySelector("main");
		expect(mainChat?.querySelector('[data-bot-briefing-id="bf-1"]')?.textContent).toContain("Morning Pulse");
		expect(mainChat?.querySelector('[data-inline-deferred-approval="def-1"]')?.textContent).toContain(
			"Post GitHub Comment",
		);
		expect(mainChat?.querySelector('[data-inline-human-request="hr-win-1"]')?.textContent).toContain(
			"Pick staging region",
		);

		// Sidebar displays unread count (from unread briefing) and subtle attention dot (from pending deferred/humanRequest).
		expect(document.querySelector('[data-bot-attention-dot="chief-1"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-unread-badge="chief-1"]')?.textContent).toBe("1");
	});

	it("opens target chat stream directly and closes any open drawer on onOpenTarget notification deep-link", async () => {
		const chief = makeBot({ id: "chief-dl", name: "Chief", isMain: true });
		const worker = makeBot({ id: "worker-dl", name: "Worker", isMain: false });
		let openTargetListener:
			| ((target: { kind: "bot" | "group"; id: string; drawer?: "inbox" | "briefings" | "brain" }) => void)
			| null = null;
		const prevOmp = (window as unknown as { omp?: unknown }).omp;
		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				...(typeof prevOmp === "object" && prevOmp ? prevOmp : {}),
				bots: {
					onOpenTarget: (
						cb: (target: { kind: "bot" | "group"; id: string; drawer?: "inbox" | "briefings" | "brain" }) => void,
					) => {
						openTargetListener = cb;
						return () => {
							openTargetListener = null;
						};
					},
				},
			},
		});

		try {
			seedBot(chief);
			useBotHostStore.setState({
				bots: [chief, worker],
				activeBotId: worker.id,
				activeTarget: { kind: "bot", id: worker.id },
				messages: { [chief.id]: [], [worker.id]: [] },
				messagesLoadedByBot: { [chief.id]: true, [worker.id]: true },
				deferredApprovals: [
					{
						id: "def-dl",
						botId: chief.id,
						title: "Deep-linked approval",
						actionSummary: "Approve inline in chat",
						toolName: "gh_comment",
						argsJson: "{}",
						riskCategory: "external",
						tainted: false,
						status: "pending",
						createdAt: Date.now(),
					},
				],
			});

			await mount(<BotWindow active />);

			// Open Settings drawer first, then receive onOpenTarget notification for chief.
			await click(button("Settings"));
			expect(document.querySelector("aside[data-bot-inspector-drawer]")?.getAttribute("data-open")).toBe("true");

			expect(openTargetListener).not.toBeNull();
			await act(async () => {
				openTargetListener?.({ kind: "bot", id: chief.id, drawer: "inbox" });
			});

			// Switches directly to chief's chat stream and closes the drawer (zero stale drawer reopened!).
			expect(useBotHostStore.getState().activeTarget).toEqual({ kind: "bot", id: chief.id });
			expect(document.querySelector("aside[data-bot-inspector-drawer]")?.getAttribute("data-open")).toBe("false");
			expect(document.querySelector("main")?.textContent).toContain("Deep-linked approval");
		} finally {
			Object.defineProperty(window, "omp", { configurable: true, value: prevOmp });
		}
	});

	it("keeps foreground chat dialog idle (no Thinking banner, no Stop button, Escape ignored) during silent background self-evolution runs", async () => {
		const chief = makeBot({ id: "bot-1", name: "Chief", isMain: true, role: "Executive" });
		const cancelRun = vi.fn(async () => {});
		seedBot(chief);
		useBotHostStore.setState({
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [chief],
			activeBotId: chief.id,
			activeTarget: { kind: "bot", id: chief.id },
			messages: { [chief.id]: [] },
			messagesLoadedByBot: { [chief.id]: true },
			routines: [
				{
					id: "rtn-t4",
					botId: chief.id,
					name: "T4 Weekly Evolution",
					prompt: "Self-improve",
					track: "weekly_evolution",
					schedule: { kind: "interval", everyMs: 60_000, anchor: 1 },
					enabled: true,
					createdAt: 1,
					updatedAt: 1,
					nextRunAt: null,
				},
			],
			runs: [
				{
					...makeRun("bg-evo-1", "running", Date.now()),
					routineId: "rtn-t4",
					trigger: "routine",
				},
				{
					...makeRun("bg-hb-2", "queued", Date.now() + 1),
					routineId: "track:heartbeat",
					trigger: "manual",
				},
			],
			cancelRun,
			restoreConnection: vi.fn(async () => {}),
			loadMessages: vi.fn(async () => {}),
		});

		await mount(<BotWindow active />);

		// Foreground chat area must NOT display "Thinking…" or Stop button while background evolution runs.
		const mainText = document.querySelector("main")?.textContent ?? "";
		expect(mainText).not.toContain("Thinking…");
		expect(document.querySelector('main button[aria-label="Stop"]')).toBeNull();

		// Pressing Escape in the foreground chat MUST NOT cancel the silent background run.
		await act(async () => {
			const esc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			window.dispatchEvent(esc);
			await Promise.resolve();
		});
		expect(cancelRun).not.toHaveBeenCalled();

		// Switching warm-mounted BotWindow to active={false} while viewing a GroupChatPanel MUST NOT infinite-loop (P0-A).
		const group: BotGroup = {
			id: "grp-warm",
			name: "Warm Room",
			notice: "",
			memberIds: [chief.id],
			adminBotId: chief.id,
			mode: "admin",
			workDir: null,
			createdAt: 1,
			updatedAt: 1,
		};
		await act(async () => {
			useBotHostStore.setState({
				groups: [group],
				activeTarget: { kind: "group", id: group.id },
				groupMessages: { [group.id]: [] },
				groupMessagesLoaded: { [group.id]: true },
			});
		});
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWindow active={false} />
				</I18nProvider>,
			);
		});
		expect(document.querySelector("[data-bots-overlay]")).toBeNull();
	});
});
