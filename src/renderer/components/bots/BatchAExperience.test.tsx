import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotApproval,
	BotDeferredApproval,
	BotDelegation,
	BotGroupMessage,
	BotHumanRequest,
	BotMessage,
	BotProfile,
	BotRoutineProposal,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotChatCard } from "./BotChatCard";
import { BotChatPanel } from "./BotChatPanel";
import { BotInlineDeferredApprovalCard, BotInlineHumanRequestCard } from "./BotInlineExecutiveCard";
import { BotWaitingPopover } from "./BotWaitingPopover";
import { buildBotConversationAnchors, buildGroupConversationAnchors } from "./bot-chat-helpers";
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

const BOT_A: BotProfile = {
	id: "bot-a",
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

const BOT_B: BotProfile = {
	id: "bot-b",
	name: "Scout",
	avatar: "SC",
	avatarShape: "ghost",
	avatarColor: "#8B5CF6",
	role: "Researcher",
	instructions: "",
	model: "",
	engine: "omp",
	status: "ready",
	approvalMode: "ask",
	createdAt: 1001,
	updatedAt: 1001,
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

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value");
	act(() => {
		if (descriptor?.set) descriptor.set.call(input, value);
		else input.value = value;
		const record = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
		props?.onChange?.({ target: input, currentTarget: input });
	});
}

function click(el: Element | null): void {
	expect(el).toBeTruthy();
	act(() => {
		el!.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
	});
}

async function flushMicrotasks(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

function resetStore() {
	useBotHostStore.setState({
		...INITIAL_STORE,
		hostMode: "local",
		connected: true,
		connectionState: "connected",
		hostBootstrapLoaded: true,
		bots: [BOT_A, BOT_B],
		groups: [],
		messages: {},
		messagesLoadedByBot: { "bot-a": true, "bot-b": true },
		approvals: [],
		deferredApprovals: [],
		humanRequests: [],
		routineProposals: [],
		delegations: [],
		runs: [],
		routines: [],
		activeBotId: "bot-a",
		activeTarget: { kind: "bot", id: "bot-a" },
		navHistory: [],
		navIndex: -1,
	});
}

describe("Batch A experience (unified cards, waiting inbox, anchors & nav history)", () => {
	beforeEach(() => {
		resetStore();
	});

	afterEach(() => {
		unmount();
		useBotHostStore.setState(INITIAL_STORE);
		vi.restoreAllMocks();
	});

	it("BotChatCard collapses settled cards into a single-line pill with expandable detail and zero disabled buttons", () => {
		const el = mount(
			<BotChatCard
				title="Deploy to staging"
				settled={{
					outcome: "approved",
					outcomeLabel: "Approved",
					detail: <span>Ran bun run deploy --env staging</span>,
				}}
				dataAttrs={{ "data-test-card": "deploy" }}
			/>,
		);

		const card = el.querySelector('[data-test-card="deploy"]');
		expect(card?.getAttribute("data-bot-card-settled-state")).toBe("approved");
		expect(card?.querySelectorAll("button[disabled]").length).toBe(0);
		expect(card?.querySelector("[data-bot-card-settled-detail]")).toBeNull();

		click(card?.querySelector("[data-bot-card-settled-toggle]") ?? null);
		expect(card?.querySelector("[data-bot-card-settled-detail]")?.textContent).toContain("bun run deploy");
	});

	it("BotInlineDeferredApprovalCard & BotInlineHumanRequestCard keep default null when settled and render pill when showSettled=true", () => {
		const settledDeferred: BotDeferredApproval = {
			id: "def-1",
			botId: "bot-a",
			title: "Push hotfix branch",
			actionSummary: "git push origin hotfix/123",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "git_push",
			tainted: false,
			status: "approved",
			createdAt: 1000,
			resolvedAt: 2000,
		};
		const settledHuman: BotHumanRequest = {
			id: "hr-1",
			botId: "bot-a",
			kind: "secret",
			title: "Provide Stripe API key",
			reason: "Needed for billing audit",
			secretKeyName: "STRIPE_KEY",
			status: "fulfilled",
			createdAt: 1000,
			resolvedAt: 2000,
		};

		const el1 = mount(
			<>
				<BotInlineDeferredApprovalCard item={settledDeferred} />
				<BotInlineHumanRequestCard item={settledHuman} />
			</>,
		);
		expect(el1.querySelector("[data-inline-deferred-approval]")).toBeNull();
		expect(el1.querySelector("[data-bot-card-settled]")).toBeNull();

		const el2 = mount(
			<>
				<BotInlineDeferredApprovalCard item={settledDeferred} showSettled />
				<BotInlineHumanRequestCard item={settledHuman} showSettled />
			</>,
		);
		expect(el2.querySelector('[data-bot-card-settled="def-1"]')).toBeTruthy();
		expect(el2.querySelector('[data-bot-card-settled="hr-1"]')).toBeTruthy();
	});

	it("BotWaitingPopover auto-expands single item, resolves inline, answers delegations by workRef, scrubs secrets on close, and jumps to other hosts", async () => {
		const resolveApproval = vi.fn().mockResolvedValue(undefined);
		const answerDelegation = vi.fn().mockResolvedValue({ ok: true });
		useBotHostStore.setState({ resolveApproval, answerDelegation });

		const approval: BotApproval = {
			id: "ap-1",
			runId: "run-1",
			botId: "bot-b",
			title: "Run database migration",
			body: "bun run db:migrate",
			options: ["Allow", "Deny"],
			state: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
		};

		const onSelectTarget = vi.fn();
		const onSelectHost = vi.fn();

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotWaitingPopover
					bots={[BOT_A, BOT_B]}
					groups={[]}
					approvals={[approval]}
					deferredApprovals={[]}
					humanRequests={[]}
					routineProposals={[]}
					delegations={[]}
					otherHostsWaiting={[{ hostKey: "remote:prod", displayName: "Prod VPS", count: 2 }]}
					onSelectTarget={onSelectTarget}
					onSelectHost={onSelectHost}
				/>
			</BotWorkspaceActiveContext.Provider>,
		);

		const trigger = el.querySelector("[data-bot-waiting-trigger]");
		expect(trigger?.textContent).toContain("3");
		click(trigger);
		await flushMicrotasks();

		// Single active item auto-expands immediately so Allow button is visible in 1 click
		const allowBtn = el.querySelector('[data-waiting-allow="ap:ap-1"]');
		expect(allowBtn).toBeTruthy();
		click(allowBtn);
		await flushMicrotasks();
		expect(resolveApproval).toHaveBeenCalledWith("ap-1", true, "Allow");

		// Jump to other host works and closes popover
		const otherHostBtn = el.querySelector('[data-waiting-host-jump="remote:prod"]');
		expect(otherHostBtn).toBeTruthy();
		click(otherHostBtn);
		expect(onSelectHost).toHaveBeenCalledWith("remote:prod");
		expect(el.querySelector("[data-bot-waiting-popover]")).toBeNull();

		// Now test ask-back delegation using workRef + secret scrubbing on Escape
		const delegation: BotDelegation = {
			id: "del-1",
			workRef: "W-42",
			fromBotId: "bot-a",
			toBotId: "bot-b",
			goal: "Audit billing",
			state: "waiting",
			result: "Which date range?",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		const secretReq: BotHumanRequest = {
			id: "hr-sec",
			botId: "bot-a",
			kind: "secret",
			title: "Need GH Token",
			reason: "For PR audit",
			secretKeyName: "GH_TOKEN",
			status: "pending",
			createdAt: Date.now(),
		};
		const proposal: BotRoutineProposal = {
			id: "rp-1",
			botId: "bot-a",
			runId: "run-rp-1",
			action: "create",
			routineId: null,
			name: "Morning check",
			prompt: "Check alerts",
			schedule: null,
			enabled: true,
			expectedUpdatedAt: null,
			state: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
			resultRoutineId: null,
			error: null,
		};

		mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotWaitingPopover
					bots={[BOT_A, BOT_B]}
					groups={[]}
					approvals={[]}
					deferredApprovals={[]}
					humanRequests={[secretReq]}
					routineProposals={[proposal]}
					delegations={[delegation]}
					onSelectTarget={onSelectTarget}
					onSelectHost={onSelectHost}
				/>
			</BotWorkspaceActiveContext.Provider>,
		);

		click(el.querySelector("[data-bot-waiting-trigger]"));
		await flushMicrotasks();

		// Expand delegation & submit answer — MUST use workRef "W-42" (not id "del-1")
		click(el.querySelector('[data-waiting-item="del:del-1"] button'));
		const delInput = el.querySelector('[data-waiting-input="del:del-1"]') as HTMLInputElement;
		expect(delInput).toBeTruthy();
		setInputValue(delInput, "Last 7 days");
		click(el.querySelector('[data-waiting-allow="del:del-1"]'));
		await flushMicrotasks();
		expect(answerDelegation).toHaveBeenCalledWith("W-42", "Last 7 days");

		// Type secret into secret input, then press Escape -> closes popover and scrubs secret state
		click(el.querySelector('[data-waiting-item="hr:hr-sec"] button'));
		const secInput = el.querySelector('[data-waiting-input="hr:hr-sec"]') as HTMLInputElement;
		expect(secInput).toBeTruthy();
		setInputValue(secInput, "ghp_supersecret123");
		expect(secInput.value).toBe("ghp_supersecret123");

		act(() => {
			const escEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			document.dispatchEvent(escEvent);
		});
		expect(el.querySelector("[data-bot-waiting-popover]")).toBeNull();

		// Re-open -> secret input MUST be empty (scrubbed)
		click(el.querySelector("[data-bot-waiting-trigger]"));
		await flushMicrotasks();
		const secInputReopened = el.querySelector('[data-waiting-input="hr:hr-sec"]') as HTMLInputElement;
		expect(secInputReopened.value).toBe("");
	});

	it("buildBotConversationAnchors / buildGroupConversationAnchors extract user turns with reply previews and render ConversationNavigator in BotChatPanel", () => {
		const msgs: BotMessage[] = [
			{ id: "m1", botId: "bot-a", runId: "r1", role: "user", content: "First question", createdAt: 1000 },
			{
				id: "m2",
				botId: "bot-a",
				runId: "r1",
				role: "assistant",
				content: "First answer line 1\nline 2",
				createdAt: 1100,
			},
			{ id: "m3", botId: "bot-a", runId: "r2", role: "user", content: "Second question", createdAt: 2000 },
			{
				id: "m4",
				botId: "bot-a",
				runId: "r2",
				role: "assistant",
				content: "Second answer summary",
				createdAt: 2100,
			},
			{ id: "m5", botId: "bot-a", runId: "r3", role: "user", content: "Third question", createdAt: 3000 },
			{ id: "m6", botId: "bot-a", runId: "r3", role: "assistant", content: "Third answer summary", createdAt: 3100 },
		];

		const anchors = buildBotConversationAnchors(msgs);
		expect(anchors).toHaveLength(3);
		expect(anchors[0]?.preview).toBe("First question");
		expect(anchors[0]?.replyPreview).toBe("First answer line 1 line 2");
		expect(anchors[2]?.entryId).toBe("m5");

		const groupMsgs: BotGroupMessage[] = [
			{
				id: "g1",
				groupId: "grp-1",
				runId: "gr1",
				senderKind: "user",
				senderBotId: null,
				content: "Group Q1",
				mentions: [],
				intent: "visible",
				createdAt: 1000,
			},
			{
				id: "g2",
				groupId: "grp-1",
				runId: "gr1",
				senderKind: "bot",
				senderBotId: "bot-a",
				content: "Group A1",
				mentions: [],
				intent: "visible",
				createdAt: 1100,
			},
		];
		const groupAnchors = buildGroupConversationAnchors(groupMsgs);
		expect(groupAnchors).toHaveLength(1);
		expect(groupAnchors[0]?.replyPreview).toBe("Group A1");

		useBotHostStore.setState({
			messages: { "bot-a": msgs },
			messagesLoadedByBot: { "bot-a": true },
		});

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotChatPanel bot={BOT_A} />
			</BotWorkspaceActiveContext.Provider>,
		);

		const nav = el.querySelector(".omp-conversation-nav");
		expect(nav).toBeTruthy();
		const markers = nav?.querySelectorAll(".omp-conversation-nav-marker");
		expect(markers?.length).toBe(3);
	});

	it("useBotHostStore navigateHistory tracks back/forward jumps, prunes forward tail, and skips deleted targets", async () => {
		const BOT_C: BotProfile = { ...BOT_B, id: "bot-c", name: "Watchtower" };
		useBotHostStore.setState({
			bots: [BOT_A, BOT_B, BOT_C],
			activeTarget: { kind: "bot", id: "bot-a" },
			activeBotId: "bot-a",
			navHistory: [],
			navIndex: -1,
		});

		act(() => {
			useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-b" });
			useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-c" });
		});

		let st = useBotHostStore.getState();
		expect(st.navHistory.map(e => e.target.id)).toEqual(["bot-a", "bot-b", "bot-c"]);
		expect(st.navIndex).toBe(2);

		await act(async () => {
			await useBotHostStore.getState().navigateHistory(-1);
		});
		st = useBotHostStore.getState();
		expect(st.activeTarget?.id).toBe("bot-b");
		expect(st.navIndex).toBe(1);

		await act(async () => {
			await useBotHostStore.getState().navigateHistory(-1);
		});
		st = useBotHostStore.getState();
		expect(st.activeTarget?.id).toBe("bot-a");
		expect(st.navIndex).toBe(0);

		// Delete bot-b while at A, then Forward -> should skip bot-b and land cleanly on bot-c!
		act(() => {
			useBotHostStore.setState({ bots: [BOT_A, BOT_C] });
		});
		await act(async () => {
			await useBotHostStore.getState().navigateHistory(1);
		});
		st = useBotHostStore.getState();
		expect(st.activeTarget?.id).toBe("bot-c");
		expect(st.navIndex).toBe(2);

		// Back to A, then manual jump to C prunes stale tail
		await act(async () => {
			await useBotHostStore.getState().navigateHistory(-1);
		});
		expect(useBotHostStore.getState().activeTarget?.id).toBe("bot-a");
		act(() => {
			useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-c" });
		});
		st = useBotHostStore.getState();
		expect(st.navHistory.map(e => e.target.id)).toEqual(["bot-a", "bot-c"]);
		expect(st.navIndex).toBe(1);
	});

	it("navigateHistory never wedges applyingHistoryNav on overlapping or failed cross-host calls, and BotWaitingPopover scrubs secrets on trigger-toggle", async () => {
		// 1) Overlapping failed cross-host navigateHistory rolls back navIndex & leaves history recording intact
		const failingSelect = vi.fn().mockRejectedValue(new Error("Host offline"));
		useBotHostStore.setState({
			hostMode: "local",
			bots: [BOT_A, BOT_B],
			savedRemoteHosts: [
				{
					id: "r1",
					name: "Offline VPS",
					baseUrl: "http://10.0.0.9:18780",
					lastConnectedAt: 1,
				},
			],
			activeTarget: { kind: "bot", id: "bot-a" },
			navHistory: [
				{ hostKey: "remote:r1", target: { kind: "bot", id: "remote-bot" } },
				{ hostKey: "local", target: { kind: "bot", id: "bot-a" } },
			],
			navIndex: 1,
			selectHostTarget: failingSelect,
		});

		await expect(useBotHostStore.getState().navigateHistory(-1)).rejects.toThrow("Host offline");
		// Rolled back cleanly to index 1
		expect(useBotHostStore.getState().navIndex).toBe(1);
		// Subsequent manual navigation STILL records into navHistory (applyingHistoryNav did not wedge!)
		act(() => {
			useBotHostStore.getState().setActiveTarget({ kind: "bot", id: "bot-b" });
		});
		expect(useBotHostStore.getState().navHistory.at(-1)?.target.id).toBe("bot-b");
		expect(useBotHostStore.getState().navIndex).toBe(2);

		// 2) Trigger-toggle close scrubs secret input & double-click cannot double-submit
		const resolveApproval = vi.fn(() => new Promise<void>(() => {}));
		useBotHostStore.setState({ resolveApproval });
		const secretReq: BotHumanRequest = {
			id: "hr-toggle",
			botId: "bot-a",
			kind: "secret",
			title: "Vault Secret",
			reason: "Needed once",
			secretKeyName: "API_KEY",
			status: "pending",
			createdAt: Date.now(),
		};
		const approval: BotApproval = {
			id: "ap-dbl",
			runId: "run-dbl",
			botId: "bot-a",
			title: "Double click guard",
			body: "echo hi",
			options: ["Allow", "Deny"],
			state: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
		};

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotWaitingPopover
					bots={[BOT_A]}
					groups={[]}
					approvals={[approval]}
					deferredApprovals={[]}
					humanRequests={[secretReq]}
					routineProposals={[]}
					delegations={[]}
					onSelectTarget={vi.fn()}
				/>
			</BotWorkspaceActiveContext.Provider>,
		);

		click(el.querySelector("[data-bot-waiting-trigger]"));
		click(el.querySelector('[data-waiting-item="hr:hr-toggle"] button'));
		const secInput = el.querySelector('[data-waiting-input="hr:hr-toggle"]') as HTMLInputElement;
		setInputValue(secInput, "sk-top-secret");
		expect(secInput.value).toBe("sk-top-secret");
		// Click trigger again to toggle closed -> MUST scrub secret!
		click(el.querySelector("[data-bot-waiting-trigger]"));
		click(el.querySelector("[data-bot-waiting-trigger]"));
		const secInputAfter = el.querySelector('[data-waiting-input="hr:hr-toggle"]') as HTMLInputElement;
		expect(secInputAfter.value).toBe("");

		// Synchronous double-click on Allow must only invoke resolveApproval once
		click(el.querySelector('[data-waiting-item="ap:ap-dbl"] button'));
		const allowBtn = el.querySelector('[data-waiting-allow="ap:ap-dbl"]');
		act(() => {
			allowBtn!.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			allowBtn!.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(resolveApproval).toHaveBeenCalledTimes(1);
	});
});
