import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotAgentWait,
	BotAutonomySnapshot,
	BotEvent,
	BotGroup,
	BotProfile,
	BotRun,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { en } from "../../locales/en";
import { ko } from "../../locales/ko";
import { ru } from "../../locales/ru";
import { th } from "../../locales/th";
import { zh } from "../../locales/zh";
import { useBotHostStore } from "../../stores/bot-host";
import { useToastStore } from "../../stores/toast";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotChatPanel } from "./BotChatPanel";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { GroupChatPanel } from "./GroupChatPanel";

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
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
};

const OPS: BotProfile = {
	...CHIEF,
	id: "bot-ops",
	name: "Ops",
	avatar: "OP",
	isMain: false,
	role: "Operations",
};

const WATCHTOWER: BotProfile = {
	...CHIEF,
	id: "bot-watchtower",
	name: "Watchtower",
	avatar: "WT",
	isMain: false,
	role: "Monitor",
};

const BASE_GROUP: BotGroup = {
	id: "grp-1",
	name: "Release Room",
	notice: "Coordinate deployment windows",
	memberIds: [CHIEF.id, OPS.id],
	adminBotId: CHIEF.id,
	ownerBotId: CHIEF.id,
	mode: "everyone",
	workDir: "/repo/app",
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
};

function makeSnapshot(overrides?: Partial<BotAutonomySnapshot>): BotAutonomySnapshot {
	return {
		collectedAt: Date.now(),
		hostMode: "local",
		hostBackend: "local",
		botId: null,
		executive: {
			enabled: true,
			autonomyTrack: "executive",
			quietHoursEnabled: false,
			inQuietHours: false,
			quietHoursRange: "23:00-08:00",
			shadowAdvisorEnabled: true,
			shadowAdvisorMaxRounds: 2,
			heartbeatIntervalMin: 60,
			sleepDreamIntervalHours: 6,
			proactiveDailyQuota: 5,
		},
		tracks: [],
		recentCalls: [],
		extensions: [],
		evolutions: [],
		brainCommits: [],
		labServices: [],
		labScripts: [],
		activityHealth: [],
		companionNodes: [],
		companionLocalStatus: null,
		subconscious: {
			activeLoopsCount: 1,
			overdueLoopsCount: 0,
			pendingThoughtsCount: 0,
			pendingDeferredCount: 0,
			pendingHumanRequestsCount: 0,
			openLoops: [],
			innerThoughts: [],
		},
		activeWaits: [],
		precheckZeroTokenSkips24h: 0,
		...overrides,
	};
}

const INITIAL_BOT_STATE = useBotHostStore.getState();
const INITIAL_TOAST_STATE = useToastStore.getState();
const originalOmp = Object.getOwnPropertyDescriptor(window, "omp");
let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement): HTMLDivElement {
	if (!container) {
		container = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(container as unknown as Node);
		root = createRoot(container as unknown as Element);
	}
	act(() => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={true}>{element}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
	});
	return container;
}

function unmount(): void {
	if (root) {
		act(() => {
			root?.unmount();
		});
		root = null;
	}
	if (container) {
		container.remove();
		container = null;
	}
	document.body.innerHTML = "";
}

function click(el: Element | null): void {
	expect(el).toBeTruthy();
	act(() => {
		el?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
	});
}

describe("Batch D (M7 & M8): Group Owner Reassign, Resource Lock Waits, and Async Agent Waits", () => {
	beforeEach(() => {
		useBotHostStore.setState(
			{
				...INITIAL_BOT_STATE,
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				bots: [CHIEF, OPS, WATCHTOWER],
				groups: [BASE_GROUP],
				groupMessages: { [BASE_GROUP.id]: [] },
				groupMessagesLoaded: { [BASE_GROUP.id]: true },
				messages: { [CHIEF.id]: [], [OPS.id]: [] },
				messagesLoadedByBot: { [CHIEF.id]: true, [OPS.id]: true },
				runs: [],
				agentWaits: [],
			},
			true,
		);
		useToastStore.setState(INITIAL_TOAST_STATE, true);
	});

	afterEach(() => {
		unmount();
		useBotHostStore.setState(INITIAL_BOT_STATE, true);
		useToastStore.setState(INITIAL_TOAST_STATE, true);
		if (originalOmp) Object.defineProperty(window, "omp", originalOmp);
		else Reflect.deleteProperty(window, "omp");
		vi.restoreAllMocks();
	});

	it("GroupChatPanel renders active owner badge, reassigns owner in 1 click, and hides dropdown for <=1 member", async () => {
		const transferGroupOwner = vi.fn(async (groupId: string, ownerBotId: string) => {
			const updated: BotGroup = { ...BASE_GROUP, id: groupId, ownerBotId };
			useBotHostStore.setState(state => ({
				groups: state.groups.map(g => (g.id === groupId ? updated : g)),
			}));
			return updated;
		});
		useBotHostStore.setState({ transferGroupOwner });

		const el = mount(<GroupChatPanel group={BASE_GROUP} />);

		// Renders active owner badge showing Chief
		const ownerTrigger = el.querySelector("[data-group-owner-badge]") as HTMLButtonElement | null;
		expect(ownerTrigger).not.toBeNull();
		expect(ownerTrigger?.tagName).toBe("BUTTON");
		expect(ownerTrigger?.textContent).toContain("Owner:");
		expect(ownerTrigger?.textContent).toContain("Chief");

		// Open inline popover and reassign to Ops in 1 click
		click(ownerTrigger);
		const popover = el.querySelector("[data-group-owner-popover]");
		expect(popover).not.toBeNull();
		const opsOption = el.querySelector(`[data-group-owner-option="${OPS.id}"]`);
		expect(opsOption).not.toBeNull();

		await act(async () => {
			opsOption?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});

		expect(transferGroupOwner).toHaveBeenCalledTimes(1);
		expect(transferGroupOwner).toHaveBeenCalledWith(BASE_GROUP.id, OPS.id);
		expect(el.querySelector("[data-group-owner-popover]")).toBeNull();
		expect(el.querySelector("[data-group-owner-badge]")?.textContent).toContain("Ops");

		// Single-member group renders read-only owner badge with no dropdown button
		const soloGroup: BotGroup = {
			...BASE_GROUP,
			id: "grp-solo",
			memberIds: [CHIEF.id],
			ownerBotId: CHIEF.id,
		};
		mount(<GroupChatPanel group={soloGroup} />);
		const soloBadge = el.querySelector("[data-group-owner-badge]");
		expect(soloBadge).not.toBeNull();
		expect(soloBadge?.tagName).toBe("SPAN");
		expect(soloBadge?.getAttribute("data-readonly")).toBe("true");
		expect(soloBadge?.textContent).toContain("Chief");
	});

	it("GroupChatPanel gates owner reassignment behind the group-ownership capability on remote hosts", async () => {
		const transferGroupOwner = vi.fn(async (groupId: string, ownerBotId: string) => {
			const updated: BotGroup = { ...BASE_GROUP, id: groupId, ownerBotId };
			useBotHostStore.setState(state => ({
				groups: state.groups.map(g => (g.id === groupId ? updated : g)),
			}));
			return updated;
		});
		useBotHostStore.setState({
			hostMode: "remote",
			hostCapabilities: ["smart-auto"],
			transferGroupOwner,
		});

		const el = mount(<GroupChatPanel group={BASE_GROUP} />);

		// Legacy Remote Host without "group-ownership" renders read-only owner badge
		const readonlyBadge = el.querySelector("[data-group-owner-badge]");
		expect(readonlyBadge).not.toBeNull();
		expect(readonlyBadge?.tagName).toBe("SPAN");
		expect(readonlyBadge?.getAttribute("data-readonly")).toBe("true");
		expect(readonlyBadge?.textContent).toContain("Chief");
		expect(el.querySelector("[data-group-owner-popover]")).toBeNull();

		// Remote Host with "group-ownership" allows opening the menu and reassigning owner
		act(() => {
			useBotHostStore.setState({
				hostCapabilities: ["smart-auto", "group-ownership"],
			});
		});
		const trigger = el.querySelector("[data-group-owner-badge]") as HTMLButtonElement | null;
		expect(trigger).not.toBeNull();
		expect(trigger?.tagName).toBe("BUTTON");
		expect(trigger?.getAttribute("data-readonly")).toBeNull();

		click(trigger);
		expect(el.querySelector("[data-group-owner-popover]")).not.toBeNull();

		// Losing capability closes the open popover cleanly and stays closed if re-enabled
		act(() => {
			useBotHostStore.setState({ hostCapabilities: ["smart-auto"] });
		});
		expect(el.querySelector("[data-group-owner-popover]")).toBeNull();
		expect(el.querySelector("[data-group-owner-badge]")?.getAttribute("data-readonly")).toBe("true");

		act(() => {
			useBotHostStore.setState({ hostCapabilities: ["smart-auto", "group-ownership"] });
		});
		expect(el.querySelector("[data-group-owner-popover]")).toBeNull();

		click(el.querySelector("[data-group-owner-badge]"));
		const opsOption = el.querySelector(`[data-group-owner-option="${OPS.id}"]`);
		expect(opsOption).not.toBeNull();
		await act(async () => {
			opsOption?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(transferGroupOwner).toHaveBeenCalledTimes(1);
		expect(transferGroupOwner).toHaveBeenCalledWith(BASE_GROUP.id, OPS.id);
		expect(el.querySelector("[data-group-owner-badge]")?.textContent).toContain("Ops");
	});

	it("GroupChatPanel owner popover closes on capture-phase Escape without leaking to outer bubble listeners and resets on group change", () => {
		const secondGroup: BotGroup = {
			...BASE_GROUP,
			id: "grp-2",
			name: "Incident Room",
			memberIds: [CHIEF.id, OPS.id],
			ownerBotId: CHIEF.id,
		};
		useBotHostStore.setState({
			groups: [BASE_GROUP, secondGroup],
			groupMessages: { [BASE_GROUP.id]: [], [secondGroup.id]: [] },
			groupMessagesLoaded: { [BASE_GROUP.id]: true, [secondGroup.id]: true },
		});

		const el = mount(<GroupChatPanel group={BASE_GROUP} />);
		const addListenerSpy = vi.spyOn(document, "addEventListener");
		const trigger = el.querySelector("[data-group-owner-badge]");
		click(trigger);
		expect(el.querySelector("[data-group-owner-popover]")).not.toBeNull();
		expect(addListenerSpy.mock.calls.some(([type, , options]) => type === "keydown" && options === true)).toBe(true);
		addListenerSpy.mockRestore();

		const outerBubbleListener = vi.fn();
		document.addEventListener("keydown", outerBubbleListener);
		const overlayDialog = document.createElement("div");
		overlayDialog.setAttribute("role", "dialog");
		try {
			// IME composition Escape must NOT close the popover
			act(() => {
				const imeEsc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
					key: "Escape",
					isComposing: true,
				});
				document.dispatchEvent(imeEsc);
			});
			expect(el.querySelector("[data-group-owner-popover]")).not.toBeNull();

			// Overlying [role="dialog"] outranks the floating layer so Escape yields to it
			document.body.appendChild(overlayDialog);
			outerBubbleListener.mockClear();
			act(() => {
				const dialogEsc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
					key: "Escape",
					isComposing: false,
				});
				document.dispatchEvent(dialogEsc);
			});
			expect(el.querySelector("[data-group-owner-popover]")).not.toBeNull();
			expect(outerBubbleListener).toHaveBeenCalledTimes(1);
			overlayDialog.remove();

			// Real Escape closes the popover in capture phase and stops propagation before outer bubble listeners
			outerBubbleListener.mockClear();
			const escEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
				key: "Escape",
				isComposing: false,
			});
			act(() => {
				document.dispatchEvent(escEvent);
			});
			expect(el.querySelector("[data-group-owner-popover]")).toBeNull();
			expect(escEvent.defaultPrevented).toBe(true);
			expect(outerBubbleListener).not.toHaveBeenCalled();
		} finally {
			overlayDialog.remove();
			document.removeEventListener("keydown", outerBubbleListener);
		}

		// Switching group.id closes an open owner popover
		click(el.querySelector("[data-group-owner-badge]"));
		expect(el.querySelector("[data-group-owner-popover]")).not.toBeNull();
		mount(<GroupChatPanel group={secondGroup} />);
		expect(el.querySelector("[data-group-owner-popover]")).toBeNull();
	});

	it("GroupChatPanel renders resource lock waiting pill when an active group run waits on a workspace lock", () => {
		const waitingRun: BotRun = {
			id: "run-grp-lock-1",
			botId: OPS.id,
			groupId: BASE_GROUP.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: Date.now(),
			startedAt: Date.now(),
			endedAt: null,
			error: null,
			waitingOnResource: {
				kind: "workspace",
				target: "/repo/app",
				holderBotId: WATCHTOWER.id,
				holderBotName: WATCHTOWER.name,
			},
		};
		useBotHostStore.setState({ runs: [waitingRun] });

		const el = mount(<GroupChatPanel group={BASE_GROUP} />);
		const pill = el.querySelector('[data-resource-lock-wait="workspace"]');
		expect(pill).not.toBeNull();
		expect(pill?.textContent).toContain("Waiting for Watchtower to release workspace lock");
		expect(pill?.getAttribute("title")).toBe("/repo/app");
	});

	it("BotChatPanel renders workspace and browser lock waiting pills when activeRun.waitingOnResource is set", () => {
		const waitingWorkspaceRun: BotRun = {
			id: "run-dm-lock-1",
			botId: CHIEF.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: Date.now(),
			startedAt: Date.now(),
			endedAt: null,
			error: null,
			waitingOnResource: {
				kind: "workspace",
				target: "/Users/zach/workspace/project",
				holderBotId: WATCHTOWER.id,
				holderBotName: WATCHTOWER.name,
			},
		};
		useBotHostStore.setState({ runs: [waitingWorkspaceRun] });

		const el = mount(<BotChatPanel bot={CHIEF} />);
		const workspacePill = el.querySelector('[data-resource-lock-wait="workspace"]');
		expect(workspacePill).not.toBeNull();
		expect(workspacePill?.textContent).toContain("Waiting for Watchtower to release workspace lock");
		expect(workspacePill?.getAttribute("title")).toBe("/Users/zach/workspace/project");

		// Switch to browser lock wait
		act(() => {
			useBotHostStore.setState({
				runs: [
					{
						...waitingWorkspaceRun,
						waitingOnResource: {
							kind: "browser",
							target: "browser:shared-profile",
							holderBotId: OPS.id,
							holderBotName: OPS.name,
						},
					},
				],
			});
		});
		const browserPill = el.querySelector('[data-resource-lock-wait="browser"]');
		expect(browserPill).not.toBeNull();
		expect(browserPill?.textContent).toContain("Waiting for Ops to release browser lock");
		expect(browserPill?.getAttribute("title")).toBe("browser:shared-profile");
	});

	it("BotAutonomyMonitor renders active agent_waits, 0-token precheck skips counter, and closes a wait on click", async () => {
		const now = Date.now();
		const waitItem: BotAgentWait = {
			id: "wait-ci-1",
			botId: CHIEF.id,
			groupId: null,
			originRunId: "run-1",
			requestSummary: "Wait for CI deployment webhook",
			note: "Resume release checklist once build #412 turns green",
			wakeSource: "webhook",
			routineId: null,
			webhookTokenPreview: "whk_***9a2f",
			status: "woken",
			wakeCount: 2,
			expiresAt: now + 90 * 60_000,
			lastWokenAt: now - 120_000,
			createdAt: now - 600_000,
			updatedAt: now - 60_000,
		};
		const snapshot = makeSnapshot({
			activeWaits: [waitItem],
			precheckZeroTokenSkips24h: 7,
		});
		const loadAutonomySnapshot = vi.fn(async () => snapshot);
		const closeAgentWait = vi.fn(async (waitId: string) => ({
			...waitItem,
			id: waitId,
			status: "closed" as const,
			updatedAt: Date.now(),
		}));

		useBotHostStore.setState({
			autonomySnapshot: snapshot,
			autonomySnapshotLoading: false,
			agentWaits: [waitItem],
			loadAutonomySnapshot,
			closeAgentWait,
		});

		const el = mount(<BotAutonomyMonitor />);

		// Precheck skips (24h) counter rendered
		const precheckStrip = el.querySelector("[data-autonomy-precheck-skips]");
		expect(precheckStrip).not.toBeNull();
		expect(precheckStrip?.textContent).toContain("0-token precheck skips (24h)");
		expect(el.querySelector('[data-precheck-skip-count="7"]')?.textContent).toBe("7");

		// Active wait card rendered with bot name, wake source chip, summary, note, wake count, expiry
		const waitCard = el.querySelector(`[data-agent-wait-id="${waitItem.id}"]`);
		expect(waitCard).not.toBeNull();
		expect(waitCard?.textContent).toContain("Chief");
		expect(waitCard?.textContent).toContain("Webhook");
		expect(waitCard?.textContent).toContain("Woken 2×");
		expect(waitCard?.textContent).toContain("Wait for CI deployment webhook");
		expect(waitCard?.textContent).toContain("Resume release checklist once build #412 turns green");
		expect(waitCard?.textContent).toContain("Expires in");

		// Clicking "Close wait" invokes closeAgentWait(wait.id)
		const closeBtn = el.querySelector(`[data-close-agent-wait="${waitItem.id}"]`) as HTMLButtonElement | null;
		expect(closeBtn).not.toBeNull();
		await act(async () => {
			closeBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(closeAgentWait).toHaveBeenCalledTimes(1);
		expect(closeAgentWait).toHaveBeenCalledWith(waitItem.id);
	});

	it("useBotHostStore handles wait.updated, wait.deleted, run.updated lock preservation, and local bridge actions", async () => {
		const handlerBox: { current: ((event: BotEvent) => void) | null } = { current: null };
		const initialWait: BotAgentWait = {
			id: "wait-1",
			botId: CHIEF.id,
			groupId: null,
			originRunId: null,
			requestSummary: "Monitor PR checks",
			note: "Check every 10m",
			wakeSource: "check_back",
			routineId: null,
			status: "open",
			wakeCount: 0,
			expiresAt: Date.now() + 3_600_000,
			lastWokenAt: null,
			createdAt: 1000,
			updatedAt: 1000,
		};
		const closedWait: BotAgentWait = { ...initialWait, status: "closed", updatedAt: 2000 };
		const transferredGroup: BotGroup = { ...BASE_GROUP, ownerBotId: OPS.id, updatedAt: 2000 };

		const transferGroupOwnerBridge = vi.fn(async () => transferredGroup);
		const listWaitsBridge = vi.fn(async () => [initialWait]);
		const closeWaitBridge = vi.fn(async () => closedWait);

		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [CHIEF, OPS],
						groups: [BASE_GROUP],
						routines: [],
						runs: [],
						approvals: [],
						audit: [],
						agentWaits: [initialWait],
					})),
					onEvent: vi.fn((cb: (event: BotEvent) => void) => {
						handlerBox.current = cb;
						return () => {
							handlerBox.current = null;
						};
					}),
					loadMessages: vi.fn(async () => []),
					loadGroupMessages: vi.fn(async () => []),
					getComputer: vi.fn(async () => null),
					transferGroupOwner: transferGroupOwnerBridge,
					listWaits: listWaitsBridge,
					closeWait: closeWaitBridge,
				},
			},
		});

		await useBotHostStore.getState().switchHostMode("local");
		expect(useBotHostStore.getState().agentWaits).toEqual([initialWait]);
		expect(handlerBox.current).not.toBeNull();
		const emit = (event: BotEvent) => {
			handlerBox.current?.(event);
		};

		// Seed autonomy snapshot so wait events also mirror into autonomySnapshot.activeWaits
		useBotHostStore.setState({ autonomySnapshot: makeSnapshot({ activeWaits: [initialWait] }) });

		// wait.updated adds a new wait and updates existing wait
		const secondWait: BotAgentWait = {
			...initialWait,
			id: "wait-2",
			requestSummary: "Wait for vendor reply",
			wakeSource: "manual",
			updatedAt: 1500,
		};
		emit({ type: "wait.updated", wait: secondWait });
		expect(useBotHostStore.getState().agentWaits.map(w => w.id)).toEqual(["wait-2", "wait-1"]);
		expect(useBotHostStore.getState().autonomySnapshot?.activeWaits?.map(w => w.id)).toEqual(["wait-2", "wait-1"]);

		// wait.updated with status=closed keeps updated wait in agentWaits and drops it from autonomySnapshot.activeWaits
		emit({ type: "wait.updated", wait: { ...secondWait, status: "closed", updatedAt: 1600 } });
		expect(useBotHostStore.getState().agentWaits.find(w => w.id === "wait-2")?.status).toBe("closed");
		expect(useBotHostStore.getState().autonomySnapshot?.activeWaits?.map(w => w.id)).toEqual(["wait-1"]);

		// wait.deleted removes wait from both agentWaits and autonomySnapshot.activeWaits
		emit({ type: "wait.deleted", waitId: "wait-1", botId: CHIEF.id });
		expect(useBotHostStore.getState().agentWaits.map(w => w.id)).toEqual(["wait-2"]);
		expect(useBotHostStore.getState().autonomySnapshot?.activeWaits).toEqual([]);

		// run.updated preserves waitingOnResource while running and clears it on terminal state
		const lockedRun: BotRun = {
			id: "run-lock-ev",
			botId: CHIEF.id,
			routineId: null,
			trigger: "message",
			state: "running",
			createdAt: 1700,
			startedAt: 1700,
			endedAt: null,
			error: null,
			waitingOnResource: {
				kind: "workspace",
				target: "/repo/app",
				holderBotId: OPS.id,
				holderBotName: OPS.name,
			},
		};
		emit({ type: "run.updated", run: lockedRun });
		expect(useBotHostStore.getState().runs.find(r => r.id === lockedRun.id)?.waitingOnResource).toEqual(
			lockedRun.waitingOnResource,
		);
		emit({ type: "run.updated", run: { ...lockedRun, state: "succeeded", endedAt: 1800 } });
		expect(useBotHostStore.getState().runs.find(r => r.id === lockedRun.id)?.waitingOnResource).toBeNull();

		// Local bridge actions: transferGroupOwner, listAgentWaits, closeAgentWait
		const updatedGrp = await useBotHostStore.getState().transferGroupOwner(BASE_GROUP.id, OPS.id, "handoff");
		expect(transferGroupOwnerBridge).toHaveBeenCalledWith(BASE_GROUP.id, OPS.id, "handoff");
		expect(updatedGrp?.ownerBotId).toBe(OPS.id);
		expect(useBotHostStore.getState().groups.find(g => g.id === BASE_GROUP.id)?.ownerBotId).toBe(OPS.id);

		const loadedWaits = await useBotHostStore.getState().listAgentWaits();
		expect(listWaitsBridge).toHaveBeenCalledWith(undefined, undefined);
		expect(loadedWaits).toEqual([initialWait]);
		expect(useBotHostStore.getState().agentWaits).toEqual([initialWait]);

		const closedResult = await useBotHostStore.getState().closeAgentWait(initialWait.id);
		expect(closeWaitBridge).toHaveBeenCalledWith(initialWait.id);
		expect(closedResult?.status).toBe("closed");
		expect(useBotHostStore.getState().agentWaits.find(w => w.id === initialWait.id)?.status).toBe("closed");
		expect(useBotHostStore.getState().autonomySnapshot?.activeWaits).toEqual([]);
	});

	it("keeps identical Batch D locale keys across en, zh, ko, ru, and th", () => {
		const requiredKeys = [
			"bots.group.ownerLabel",
			"bots.group.reassignOwner",
			"bots.group.ownerTransferred",
			"bots.lock.waitingWorkspace",
			"bots.lock.waitingBrowser",
			"bots.autonomy.waitsTitle",
			"bots.autonomy.waitsEmpty",
			"bots.autonomy.waitClose",
			"bots.autonomy.waitWakeCount",
			"bots.autonomy.waitExpiresIn",
			"bots.autonomy.waitSource.routine",
			"bots.autonomy.waitSource.webhook",
			"bots.autonomy.waitSource.check_back",
			"bots.autonomy.waitSource.manual",
			"bots.autonomy.precheckSkips24h",
		] as const;
		const locales = [en, zh, ko, ru, th] as const;
		for (const dict of locales) {
			for (const key of requiredKeys) {
				expect(typeof dict[key]).toBe("string");
				expect(dict[key].trim().length).toBeGreaterThan(0);
			}
		}
		const enKeys = Object.keys(en).sort();
		for (const dict of [zh, ko, ru, th] as const) {
			expect(Object.keys(dict).sort()).toEqual(enKeys);
		}
	});
});
