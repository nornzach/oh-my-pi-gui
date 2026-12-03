import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotMessage, BotProfile, BotRoutine, BotRoutineProposal, BotRun } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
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
		refresh: vi.fn(async () => {}),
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

		await click(button("Routines"));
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

		await click(button("Routines"));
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
});
