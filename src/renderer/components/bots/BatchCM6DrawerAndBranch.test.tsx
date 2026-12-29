import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotApproval,
	BotBriefing,
	BotDeferredApproval,
	BotDelegation,
	BotHumanRequest,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRun,
	BotThread,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotChatPanel } from "./BotChatPanel";
import { BotSideQuestionPanel } from "./BotSideQuestionPanel";
import { BotTeammateSplitPanel } from "./BotTeammateSplitPanel";
import { BotWindow } from "./BotWindow";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { DelegationCard } from "./DelegationCard";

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
if (typeof window.matchMedia !== "function") {
	(window as unknown as Record<string, unknown>).matchMedia = () => ({
		matches: false,
		media: "",
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	});
}

const CHIEF: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	role: "Coordinator",
	instructions: "",
	model: "",
	engine: "omp",
	isMain: true,
	status: "ready",
	approvalMode: "smart-auto",
	createdAt: 1000,
	updatedAt: 1000,
};

const SCOUT: BotProfile = {
	...CHIEF,
	id: "bot-scout",
	name: "Scout",
	isMain: false,
	role: "Researcher",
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

function getReactProps(el: Element): Record<string, unknown> {
	const key = Object.keys(el).find(k => k.startsWith("__reactProps$"));
	return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	el.value = value;
	const props = getReactProps(el);
	const onChange = props.onChange as
		| ((event: { target: HTMLTextAreaElement; currentTarget: HTMLTextAreaElement }) => void)
		| undefined;
	act(() => {
		onChange?.({ target: el, currentTarget: el });
	});
}

function pressEnter(el: Element): void {
	const props = getReactProps(el);
	const onKeyDown = props.onKeyDown as ((event: Record<string, unknown>) => void) | undefined;
	act(() => {
		onKeyDown?.({
			key: "Enter",
			shiftKey: false,
			metaKey: false,
			ctrlKey: false,
			altKey: false,
			defaultPrevented: false,
			nativeEvent: { isComposing: false, keyCode: 13 },
			currentTarget: el,
			target: el,
			preventDefault() {},
			stopPropagation() {},
		});
	});
}

describe("Batch C (M6): Conditional ThreadTabStrip, Side Question panel & Teammate Live Split", () => {
	beforeEach(() => {
		useBotHostStore.setState({
			...INITIAL_STORE,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: ["bot-aside", "bot-threads"],
			bots: [CHIEF, SCOUT],
			messages: {
				[CHIEF.id]: [
					{
						id: "m1",
						botId: CHIEF.id,
						runId: "r1",
						role: "user",
						content: "Plan our migration",
						source: "chat",
						createdAt: 1000,
					},
					{
						id: "m2",
						botId: CHIEF.id,
						runId: "r1",
						role: "assistant",
						content: "Here are two migration approaches.",
						source: "chat",
						createdAt: 1100,
					},
				],
				[SCOUT.id]: [
					{
						id: "s1",
						botId: SCOUT.id,
						runId: "r2",
						role: "assistant",
						content: "Audited 12 dependencies with zero CVEs.",
						source: "chat",
						createdAt: 1200,
					},
				],
			},
			messagesLoadedByBot: { [CHIEF.id]: true, [SCOUT.id]: true },
			threadsByBot: {},
			activeThreadIdByBot: {},
			threadMessages: {},
			threadMessagesLoaded: {},
			asideByBot: {},
		});
	});

	afterEach(() => {
		unmount();
		useBotHostStore.setState(INITIAL_STORE);
		vi.restoreAllMocks();
	});

	it("hides ThreadTabStrip when zero branches exist and renders ThreadTabStrip + BranchDivider when branched", () => {
		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotChatPanel bot={CHIEF} />
			</BotWorkspaceActiveContext.Provider>,
		);

		// Zero branches => NO tab strip clutter!
		expect(el.querySelector("[data-bot-thread-strip]")).toBeNull();
		// Message action bar exposes "Branch from here"
		expect(el.querySelector("[data-bot-branch-action]")).toBeTruthy();

		// Activate a branch thread
		const branch: BotThread = {
			id: "th-1",
			botId: CHIEF.id,
			title: "Risky approach",
			parentThreadId: null,
			branchMessageId: "m2",
			archived: false,
			createdAt: 1500,
			updatedAt: 1500,
		};
		const branchMsgs: BotMessage[] = [
			{
				id: "bm-1",
				botId: CHIEF.id,
				threadId: "th-1",
				runId: null,
				role: "assistant",
				content: "Branch copy of migration approaches.",
				source: "chat",
				createdAt: 1100,
			},
		];
		act(() => {
			useBotHostStore.setState({
				threadsByBot: { [CHIEF.id]: [branch] },
				activeThreadIdByBot: { [CHIEF.id]: "th-1" },
				threadMessages: { "th-1": branchMsgs },
				threadMessagesLoaded: { "th-1": true },
			});
		});

		expect(el.querySelector("[data-bot-thread-strip]")).toBeTruthy();
		expect(el.querySelector('[data-bot-thread-tab="th-1"]')?.textContent).toContain("Risky approach");
		expect(el.querySelector('[data-bot-branch-divider="th-1"]')).toBeTruthy();
		expect(el.querySelector("[data-bot-branch-jump-origin]")).toBeTruthy();
	});

	it("BotSideQuestionPanel renders streaming answer and promotes to main chat cleanly", async () => {
		const promoteSpy = vi.fn().mockResolvedValue(undefined);
		const onClose = vi.fn();
		useBotHostStore.setState({
			asideByBot: {
				[CHIEF.id]: {
					id: "aside-1",
					botId: CHIEF.id,
					question: "What does PRAGMA synchronous=NORMAL do?",
					answer: "It syncs less frequently in WAL mode while staying crash-safe.",
					status: "complete",
					createdAt: 1000,
					updatedAt: 1200,
				},
			},
			promoteAsideToChat: promoteSpy,
		});

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotSideQuestionPanel bot={CHIEF} onClose={onClose} />
			</BotWorkspaceActiveContext.Provider>,
		);

		expect(el.querySelector("[data-bot-aside-question]")?.textContent).toContain("PRAGMA synchronous=NORMAL");
		expect(el.querySelector("[data-bot-aside-answer]")?.textContent).toContain("crash-safe");

		click(el.querySelector("[data-bot-aside-promote]"));
		await act(async () => {
			await Promise.resolve();
		});
		expect(promoteSpy).toHaveBeenCalledWith(CHIEF.id);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("DelegationCard exposes split-pane trigger and BotTeammateSplitPanel shows live teammate stream", () => {
		const inspectSpy = vi.fn();
		const openMainSpy = vi.fn();
		const delegation: BotDelegation = {
			id: "del-1",
			workRef: "W-42",
			fromBotId: CHIEF.id,
			toBotId: SCOUT.id,
			goal: "Audit dependencies",
			state: "running",
			result: null,
			createdAt: 1000,
			updatedAt: 1000,
		};

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<DelegationCard delegation={delegation} fromBot={CHIEF} toBot={SCOUT} onInspectTeammate={inspectSpy} />
			</BotWorkspaceActiveContext.Provider>,
		);

		click(el.querySelector(`[data-bot-inspect-teammate="${SCOUT.id}"]`));
		expect(inspectSpy).toHaveBeenCalledWith(SCOUT.id);

		useBotHostStore.setState({ streaming: { [SCOUT.id]: "Checking lockfile hashes..." } });
		mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotTeammateSplitPanel bot={SCOUT} onOpenInMain={openMainSpy} />
			</BotWorkspaceActiveContext.Provider>,
		);
		expect(el.querySelector(`[data-bot-teammate-split="${SCOUT.id}"]`)?.textContent).toContain(
			"Audited 12 dependencies",
		);
		expect(el.querySelector("[data-bot-teammate-streaming]")?.textContent).toContain("Checking lockfile hashes");
		click(el.querySelector("[data-bot-teammate-open-main]"));
		expect(openMainSpy).toHaveBeenCalledWith(SCOUT.id);
	});

	it("selecting /btw from BotSlashPopover inserts '/btw ' without erasing draft (P0-10)", () => {
		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotChatPanel bot={CHIEF} />
			</BotWorkspaceActiveContext.Provider>,
		);

		const textarea = el.querySelector("textarea") as HTMLTextAreaElement | null;
		expect(textarea).toBeTruthy();

		setTextareaValue(textarea!, "/bt");

		const btwOption = [...el.querySelectorAll('[role="option"]')].find(opt => opt.textContent?.includes("/btw"));
		expect(btwOption).toBeTruthy();
		const optProps = getReactProps(btwOption!);
		act(() => {
			(optProps.onMouseDown as ((e: { preventDefault: () => void }) => void) | undefined)?.({ preventDefault() {} });
			(optProps.onClick as (() => void) | undefined)?.();
		});

		expect(textarea!.value).toBe("/btw ");
	});

	it("/btw <question> auto-submits once without prefilling duplicate draft or double-sending on Enter while running (P0-10)", async () => {
		const askSpy = vi.fn().mockImplementation(async (botId: string, question: string) => {
			const snapshot = {
				id: "aside-live",
				botId,
				question,
				answer: "",
				status: "running" as const,
				createdAt: 2000,
				updatedAt: 2000,
			};
			useBotHostStore.setState(s => ({ asideByBot: { ...s.asideByBot, [botId]: snapshot } }));
			return snapshot;
		});
		useBotHostStore.setState({
			activeBotId: CHIEF.id,
			activeTarget: { kind: "bot", id: CHIEF.id },
			askBotAside: askSpy,
			restoreConnection: vi.fn().mockResolvedValue(undefined),
			loadBriefings: vi.fn().mockResolvedValue(undefined),
			loadDeferredApprovals: vi.fn().mockResolvedValue(undefined),
			loadHumanRequests: vi.fn().mockResolvedValue(undefined),
		});

		const el = mount(<BotWindow active={true} />);
		const mainTextarea = el.querySelector("textarea") as HTMLTextAreaElement | null;
		expect(mainTextarea).toBeTruthy();

		setTextareaValue(mainTextarea!, "/btw Why does WAL need checkpoints?");
		pressEnter(mainTextarea!);
		await act(async () => {
			await Promise.resolve();
		});

		expect(askSpy).toHaveBeenCalledTimes(1);
		expect(askSpy).toHaveBeenCalledWith(CHIEF.id, "Why does WAL need checkpoints?");

		const asideInput = el.querySelector("[data-bot-aside-input]") as HTMLTextAreaElement | null;
		expect(asideInput).toBeTruthy();
		// Draft must NOT be prefilled with the already-submitted question
		expect(asideInput!.value).toBe("");

		// Even if user types a follow-up and presses Enter while aside is still running, do NOT double-send!
		setTextareaValue(asideInput!, "Duplicate follow-up while running");
		pressEnter(asideInput!);
		await act(async () => {
			await Promise.resolve();
		});
		expect(askSpy).toHaveBeenCalledTimes(1);
	});

	it("isolates branch threads from main-thread briefings, approvals, deferred approvals, human requests, and silent/main delegations (P1-12)", () => {
		const branch: BotThread = {
			id: "th-iso",
			botId: CHIEF.id,
			title: "Isolated Branch",
			parentThreadId: null,
			branchMessageId: "m2",
			archived: false,
			createdAt: 1500,
			updatedAt: 1500,
		};
		const silentRoutine: BotRoutine = {
			id: "rt-hb",
			botId: CHIEF.id,
			name: "Heartbeat",
			prompt: "Check health",
			schedule: { kind: "interval", everyMs: 60_000, anchor: 500 },
			enabled: true,
			nextRunAt: 9999,
			mode: "heartbeat",
			suppressNoop: true,
			track: "heartbeat",
			createdAt: 500,
			updatedAt: 500,
		};
		const runs: BotRun[] = [
			{
				id: "r1",
				botId: CHIEF.id,
				routineId: null,
				trigger: "message",
				state: "succeeded",
				createdAt: 1000,
				startedAt: 1000,
				endedAt: 1100,
				error: null,
			},
			{
				id: "r-silent",
				botId: CHIEF.id,
				routineId: "rt-hb",
				trigger: "routine",
				state: "running",
				createdAt: 1200,
				startedAt: 1200,
				endedAt: null,
				error: null,
			},
			{
				id: "r-branch",
				botId: CHIEF.id,
				threadId: branch.id,
				routineId: null,
				trigger: "message",
				state: "running",
				createdAt: 1600,
				startedAt: 1600,
				endedAt: null,
				error: null,
			},
		];
		const briefing: BotBriefing = {
			id: "br-1",
			botId: CHIEF.id,
			title: "MAIN_ONLY_BRIEFING_TITLE",
			summary: "Main thread executive digest",
			bodyMd: "Main thread executive digest body",
			tier: "digest",
			topicTags: [],
			deliveredAt: 1300,
			readAt: null,
			rating: 0,
			createdAt: 1300,
		};
		const mainApproval: BotApproval = {
			id: "ap-main",
			botId: CHIEF.id,
			runId: "r1",
			title: "MAIN_ONLY_APPROVAL",
			body: "Approve main action",
			options: ["Approve", "Deny"],
			state: "pending",
			createdAt: 1350,
			resolvedAt: null,
		};
		const branchApproval: BotApproval = {
			id: "ap-branch",
			botId: CHIEF.id,
			runId: "r-branch",
			title: "BRANCH_SCOPED_APPROVAL",
			body: "Approve branch action",
			options: ["Approve", "Deny"],
			state: "pending",
			createdAt: 1650,
			resolvedAt: null,
		};
		const mainDelegation: BotDelegation = {
			id: "del-main",
			workRef: "W-MAIN",
			fromBotId: CHIEF.id,
			fromRunId: "r1",
			toBotId: SCOUT.id,
			goal: "MAIN_ONLY_DELEGATION",
			state: "running",
			result: null,
			createdAt: 1150,
			updatedAt: 1150,
		};
		const silentDelegation: BotDelegation = {
			id: "del-silent",
			workRef: "W-SILENT",
			fromBotId: CHIEF.id,
			fromRunId: "r-silent",
			toBotId: SCOUT.id,
			goal: "SILENT_ROUTINE_DELEGATION",
			state: "running",
			result: null,
			createdAt: 1250,
			updatedAt: 1250,
		};
		const deferredApproval: BotDeferredApproval = {
			id: "def-1",
			botId: CHIEF.id,
			runId: "r1",
			title: "MAIN_ONLY_DEFERRED_APPROVAL",
			toolName: "shell",
			actionSummary: "MAIN_ONLY_DEFERRED_APPROVAL",
			argsJson: "{}",
			riskCategory: "high_risk",
			tainted: false,
			provenance: null,
			speculativeBranch: null,
			status: "pending",
			createdAt: 1400,
			resolvedAt: null,
		};
		const humanRequest: BotHumanRequest = {
			id: "hr-1",
			botId: CHIEF.id,
			runId: "r1",
			kind: "secret",
			title: "MAIN_ONLY_HUMAN_REQUEST",
			reason: "Please provide API key",
			minimalScope: null,
			estimatedCost: null,
			alternativesTried: [],
			secretKeyName: "API_KEY",
			actionUrl: null,
			parkedTaskPrompt: null,
			status: "pending",
			createdAt: 1450,
			resolvedAt: null,
			responseNote: null,
		};

		useBotHostStore.setState({
			routines: [silentRoutine],
			runs,
			briefings: [briefing],
			approvals: [mainApproval, branchApproval],
			delegations: [mainDelegation, silentDelegation],
			deferredApprovals: [deferredApproval],
			humanRequests: [humanRequest],
			threadsByBot: { [CHIEF.id]: [branch] },
			activeThreadIdByBot: { [CHIEF.id]: branch.id },
			threadMessages: {
				[branch.id]: [
					{
						id: "bm-iso",
						botId: CHIEF.id,
						threadId: branch.id,
						runId: null,
						role: "assistant",
						content: "Isolated branch reply",
						source: "chat",
						createdAt: 1550,
					},
				],
			},
			threadMessagesLoaded: { [branch.id]: true },
		});

		const el = mount(
			<BotWorkspaceActiveContext.Provider value={true}>
				<BotChatPanel bot={CHIEF} />
			</BotWorkspaceActiveContext.Provider>,
		);

		const text = el.textContent ?? "";
		expect(text).toContain("Isolated branch reply");
		expect(text).toContain("BRANCH_SCOPED_APPROVAL");
		expect(text).not.toContain("MAIN_ONLY_BRIEFING_TITLE");
		expect(text).not.toContain("MAIN_ONLY_APPROVAL");
		expect(text).not.toContain("MAIN_ONLY_DELEGATION");
		expect(text).not.toContain("SILENT_ROUTINE_DELEGATION");
		expect(text).not.toContain("MAIN_ONLY_DEFERRED_APPROVAL");
		expect(text).not.toContain("MAIN_ONLY_HUMAN_REQUEST");

		// Switch back to main thread: branch-scoped approval must NOT leak into main chat
		act(() => {
			useBotHostStore.setState({ activeThreadIdByBot: { [CHIEF.id]: null } });
		});
		const mainText = el.textContent ?? "";
		expect(mainText).toContain("MAIN_ONLY_BRIEFING_TITLE");
		expect(mainText).toContain("MAIN_ONLY_APPROVAL");
		expect(mainText).toContain("MAIN_ONLY_DELEGATION");
		expect(mainText).not.toContain("SILENT_ROUTINE_DELEGATION");
		expect(mainText).not.toContain("BRANCH_SCOPED_APPROVAL");
	});

	it("closing drawer clears teammateSplitBotId tab in BotWindow and BotTeammateSplitPanel ignores branch runs (P1-13)", () => {
		const scoutDelegation: BotDelegation = {
			id: "del-scout",
			workRef: "W-99",
			fromBotId: CHIEF.id,
			toBotId: SCOUT.id,
			goal: "Inspect logs",
			state: "running",
			result: null,
			createdAt: 1200,
			updatedAt: 1200,
		};
		const scoutBranchRun: BotRun = {
			id: "r-scout-branch",
			botId: SCOUT.id,
			threadId: "th-scout-1",
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: 1300,
			startedAt: 1300,
			endedAt: null,
			error: null,
		};
		useBotHostStore.setState({
			activeBotId: CHIEF.id,
			activeTarget: { kind: "bot", id: CHIEF.id },
			delegations: [scoutDelegation],
			runs: [scoutBranchRun],
			restoreConnection: vi.fn().mockResolvedValue(undefined),
			loadBriefings: vi.fn().mockResolvedValue(undefined),
			loadDeferredApprovals: vi.fn().mockResolvedValue(undefined),
			loadHumanRequests: vi.fn().mockResolvedValue(undefined),
		});

		const el = mount(<BotWindow active={true} />);
		// Open teammate split pane via DelegationCard trigger
		click(el.querySelector(`[data-bot-inspect-teammate="${SCOUT.id}"]`));
		const drawerTabsBefore = el.querySelector("[data-bot-drawer-tabs]");
		expect(drawerTabsBefore?.textContent).toContain("Scout");

		// BotTeammateSplitPanel should NOT treat Scout's branch-thread run as active in main split view
		const splitPanel = el.querySelector(`[data-bot-teammate-split="${SCOUT.id}"]`);
		expect(splitPanel).toBeTruthy();
		expect(splitPanel!.querySelector('button[aria-label="Stop"]')).toBeNull();

		// Close drawer (calls openDrawer(null)) -> teammateSplitBotId must be cleared
		const closeBtn = el.querySelector('[data-bot-inspector-drawer] button[aria-label="Close"]');
		click(closeBtn);

		// Re-open drawer on Settings -> Scout teammate tab must NOT remain stuck in tab strip
		const inspectorToggle = [...el.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === "Settings");
		click(inspectorToggle ?? null);
		const drawerTabsAfter = el.querySelector("[data-bot-drawer-tabs]");
		expect(drawerTabsAfter).toBeTruthy();
		expect(drawerTabsAfter!.textContent).not.toContain("Scout");
	});

	it("resetBotSession clears branch threads, thread messages, streamingByThread, and asideByBot in store (P1-11)", async () => {
		const resetSessionMock = vi.fn().mockResolvedValue(undefined);
		const prevOmp = (window as unknown as Record<string, unknown>).omp;
		(window as unknown as Record<string, unknown>).omp = {
			bots: { resetSession: resetSessionMock },
		};
		try {
			const branch: BotThread = {
				id: "th-reset-1",
				botId: CHIEF.id,
				title: "Branch to reset",
				parentThreadId: null,
				branchMessageId: "m2",
				archived: false,
				createdAt: 1500,
				updatedAt: 1500,
			};
			useBotHostStore.setState({
				hostMode: "local",
				threadsByBot: { [CHIEF.id]: [branch] },
				activeThreadIdByBot: { [CHIEF.id]: branch.id },
				threadMessages: {
					[branch.id]: [
						{
							id: "bm-reset",
							botId: CHIEF.id,
							threadId: branch.id,
							runId: null,
							role: "assistant",
							content: "Temp branch reply",
							source: "chat",
							createdAt: 1550,
						},
					],
				},
				threadMessagesLoaded: { [branch.id]: true },
				streamingByThread: { [branch.id]: "streaming..." },
				asideByBot: {
					[CHIEF.id]: {
						id: "aside-reset",
						botId: CHIEF.id,
						question: "Quick question",
						answer: "Quick answer",
						status: "complete",
						createdAt: 1500,
						updatedAt: 1550,
					},
				},
			});

			await useBotHostStore.getState().resetBotSession(CHIEF.id);
			const next = useBotHostStore.getState();
			expect(resetSessionMock).toHaveBeenCalledWith(CHIEF.id);
			expect(next.threadsByBot[CHIEF.id]).toBeUndefined();
			expect(next.activeThreadIdByBot[CHIEF.id]).toBeUndefined();
			expect(next.threadMessages[branch.id]).toBeUndefined();
			expect(next.threadMessagesLoaded[branch.id]).toBeUndefined();
			expect(next.streamingByThread[branch.id]).toBeUndefined();
			expect(next.asideByBot[CHIEF.id]).toBeUndefined();
		} finally {
			(window as unknown as Record<string, unknown>).omp = prevOmp;
		}
	});
});
