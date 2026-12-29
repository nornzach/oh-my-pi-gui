import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotContextUsageSnapshot, BotProfile } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotChatPanel } from "./BotChatPanel";
import { BotContextRing } from "./BotContextRing";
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

const BOT: BotProfile = {
	id: "bot-ctx-1",
	name: "Chief",
	avatar: "CH",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	role: "Executive Coordinator",
	instructions: "",
	model: "",
	engine: "omp",
	isMain: true,
	status: "ready",
	approvalMode: "smart-auto",
	createdAt: 1000,
	updatedAt: 1000,
};

const INITIAL_STORE = useBotHostStore.getState();
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement): HTMLDivElement {
	if (!container) {
		container = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(container as unknown as Node);
		root = createRoot(container as unknown as Element);
	}
	act(() => {
		root!.render(<I18nProvider>{element}</I18nProvider>);
	});
	return container;
}

function unmount() {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	if (container) {
		container.remove();
		container = null;
	}
}

function click(el: Element | null): void {
	expect(el).toBeTruthy();
	act(() => {
		el!.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
	});
}

function triggerReactKeyDown(el: Element | null, props: Record<string, unknown>): void {
	expect(el).toBeTruthy();
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
	const reactProps = propsKey ? (record[propsKey] as { onKeyDown?: (event: object) => void }) : undefined;
	act(() => {
		reactProps?.onKeyDown?.({
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			nativeEvent: { isComposing: false },
			currentTarget: el,
			...props,
		});
	});
}

async function flushMicrotasks(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

describe("Batch B: BotContextRing, real compact & warm-cache Tab ghost prompt suggestions", () => {
	beforeEach(() => {
		useBotHostStore.setState({
			...INITIAL_STORE,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: ["bot-compact", "prompt-suggestions"],
			workspaceSettings: { defaultApprovalMode: "smart-auto", promptSuggestionsEnabled: true },
			bots: [BOT],
			messages: { [BOT.id]: [] },
			messagesLoadedByBot: { [BOT.id]: true },
			contextUsageByBot: {},
			promptSuggestionsByBot: {},
			draftsByTarget: {},
		});
	});

	afterEach(() => {
		unmount();
		useBotHostStore.setState(INITIAL_STORE);
		vi.restoreAllMocks();
	});

	it("BotContextRing renders live percentage, opens breakdown popover, triggers real compactBotContext, and opens reset dialog", async () => {
		const usage: BotContextUsageSnapshot = {
			botId: BOT.id,
			tokensUsed: 164_000,
			contextWindow: 200_000,
			percent: 82,
			breakdown: {
				systemPrompt: 6_000,
				memory: 12_000,
				tools: 16_000,
				messages: 130_000,
			},
			compacting: false,
			lastCompactedAt: 1000,
			lastSavedTokens: 48_000,
			updatedAt: 2000,
		};
		const compactSpy = vi.fn().mockResolvedValue({ ...usage, tokensUsed: 72_000, percent: 36 });
		const onRequestReset = vi.fn();
		useBotHostStore.setState({
			contextUsageByBot: { [BOT.id]: usage },
			compactBotContext: compactSpy,
		});

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotContextRing botId={BOT.id} onRequestReset={onRequestReset} />
			</BotWorkspaceActiveContext.Provider>,
		);

		const ring = el.querySelector("[data-bot-context-ring]");
		expect(ring?.getAttribute("data-context-percent")).toBe("82");
		expect(ring?.textContent).toContain("82%");

		click(ring);
		const popover = el.querySelector("[data-bot-context-popover]");
		expect(popover).toBeTruthy();
		expect(popover?.textContent).toContain("164k / 200k");
		expect(popover?.querySelector("[data-bot-context-breakdown]")).toBeTruthy();
		expect(popover?.querySelector("[data-bot-context-saved]")?.textContent).toContain("48.0k");

		click(popover?.querySelector("[data-bot-context-compact]") ?? null);
		await flushMicrotasks();
		expect(compactSpy).toHaveBeenCalledWith(BOT.id);

		click(popover?.querySelector("[data-bot-context-reset]") ?? null);
		expect(onRequestReset).toHaveBeenCalledTimes(1);
		expect(el.querySelector("[data-bot-context-popover]")).toBeNull();
	});

	it("BotChatPanel displays ghost Tab suggestion when draft is empty, accepts on Tab, dismisses on Escape, and respects workspaceSettings toggle", () => {
		useBotHostStore.setState({
			promptSuggestionsByBot: { [BOT.id]: "Run the unit tests and summarize failures" },
		});

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotChatPanel bot={BOT} />
			</BotWorkspaceActiveContext.Provider>,
		);

		// Ghost suggestion visible with Tab keycap
		const ghost = el.querySelector("[data-bot-ghost-suggestion]");
		expect(ghost?.textContent).toContain("Run the unit tests and summarize failures");
		expect(el.querySelector("[data-bot-ghost-tab]")?.textContent).toBe("Tab");

		// Press Escape -> dismisses suggestion cleanly
		const textarea = el.querySelector("textarea") as HTMLTextAreaElement;
		triggerReactKeyDown(textarea, { key: "Escape" });
		expect(el.querySelector("[data-bot-ghost-suggestion]")).toBeNull();
		expect(useBotHostStore.getState().promptSuggestionsByBot[BOT.id]).toBeNull();

		// Re-inject suggestion, press Tab -> accepts into draft and clears suggestion
		act(() => {
			useBotHostStore.setState({
				promptSuggestionsByBot: { [BOT.id]: "顺便帮我检查一下边界用例" },
			});
		});
		expect(el.querySelector("[data-bot-ghost-suggestion]")?.textContent).toContain("顺便帮我检查一下边界用例");
		triggerReactKeyDown(textarea, { key: "Tab" });
		expect(textarea.value).toBe("顺便帮我检查一下边界用例");
		expect(el.querySelector("[data-bot-ghost-suggestion]")).toBeNull();

		// Toggle off workspaceSettings.promptSuggestionsEnabled -> hides ghost suggestion even if present
		act(() => {
			useBotHostStore.setState({
				draftsByTarget: { [`bot:${BOT.id}`]: { text: "", attachments: [] } },
				promptSuggestionsByBot: { [BOT.id]: "Should remain hidden" },
				workspaceSettings: { defaultApprovalMode: "smart-auto", promptSuggestionsEnabled: false },
			});
		});
		expect(el.querySelector("[data-bot-ghost-suggestion]")).toBeNull();
	});

	it("BotContextRing uses role=region (never role=dialog) so Escape closes cleanly and compacting state stays isolated per bot", async () => {
		const BOT_2: BotProfile = { ...BOT, id: "bot-ctx-2", name: "Scout", isMain: false };
		const compactDeferred = Promise.withResolvers<BotContextUsageSnapshot | null>();
		const compactSpy = vi.fn().mockImplementation(() => compactDeferred.promise);
		const usage1: BotContextUsageSnapshot = {
			botId: BOT.id,
			tokensUsed: 100_000,
			contextWindow: 200_000,
			percent: 50,
			compacting: false,
			lastCompactedAt: null,
			lastSavedTokens: null,
			updatedAt: 1000,
		};
		const usage2: BotContextUsageSnapshot = {
			...usage1,
			botId: BOT_2.id,
			tokensUsed: 40_000,
			percent: 20,
		};
		useBotHostStore.setState({
			bots: [BOT, BOT_2],
			contextUsageByBot: { [BOT.id]: usage1, [BOT_2.id]: usage2 },
			compactBotContext: compactSpy,
		});

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotContextRing botId={BOT.id} onRequestReset={vi.fn()} />
			</BotWorkspaceActiveContext.Provider>,
		);

		click(el.querySelector("[data-bot-context-ring]"));
		const popover = el.querySelector("[data-bot-context-popover]");
		expect(popover).toBeTruthy();
		expect(popover?.getAttribute("role")).toBe("region");

		// Escape closes the popover via floating layer contract
		act(() => {
			const esc = new Event("keydown", { bubbles: true, cancelable: true }) as Event & { key?: string };
			esc.key = "Escape";
			document.dispatchEvent(esc);
		});
		expect(el.querySelector("[data-bot-context-popover]")).toBeNull();

		// Start compacting BOT 1, then switch to BOT 2 -> BOT 2 compact button must NOT appear stuck compacting
		click(el.querySelector("[data-bot-context-ring]"));
		click(el.querySelector("[data-bot-context-compact]"));
		expect(compactSpy).toHaveBeenCalledWith(BOT.id);

		mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotContextRing botId={BOT_2.id} onRequestReset={vi.fn()} />
			</BotWorkspaceActiveContext.Provider>,
		);
		expect(el.querySelector("[data-bot-context-ring]")?.getAttribute("data-context-percent")).toBe("20");
		click(el.querySelector("[data-bot-context-ring]"));
		const bot2CompactBtn = el.querySelector("[data-bot-context-compact]") as HTMLButtonElement | null;
		expect(bot2CompactBtn?.disabled).toBe(false);

		compactDeferred.resolve({ ...usage1, tokensUsed: 40_000, percent: 20 });
		await flushMicrotasks();
	});
});
