import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAutonomySnapshot } from "../../../shared/bot-core/autonomy-snapshot";
import type {
	BotAuditEntry,
	BotCancelDelegationResult,
	BotCrossCallLink,
	BotDelegation,
	BotEvent,
	BotGroup,
	BotMessage,
	BotProfile,
	BotRun,
	BotToolStep,
	SavedRemoteHost,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotChatPanel } from "./BotChatPanel";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { DelegationCard } from "./DelegationCard";
import { friendlyToolProgressLabel } from "./delegation-format";

const { document, window, Event, HTMLElement, HTMLInputElement, Element, Node } =
	parseHTML("<html><body></body></html>");
const storageMap = new Map<string, string>();
const mockLocalStorage = {
	getItem: (key: string) => storageMap.get(key) ?? null,
	setItem: (key: string, value: string) => storageMap.set(key, value),
	removeItem: (key: string) => storageMap.delete(key),
	clear: () => storageMap.clear(),
	get length() {
		return storageMap.size;
	},
	key: (index: number) => [...storageMap.keys()][index] ?? null,
};

let resizeObserverCtorCount = 0;
let resizeObserverDisconnectCount = 0;
let mutationObserverCtorCount = 0;
let mutationObserverDisconnectCount = 0;

class CountingResizeObserver {
	constructor(_cb: ResizeObserverCallback) {
		resizeObserverCtorCount += 1;
	}
	observe(): void {}
	unobserve(): void {}
	disconnect(): void {
		resizeObserverDisconnectCount += 1;
	}
}

class CountingMutationObserver {
	constructor(_cb: MutationCallback) {
		mutationObserverCtorCount += 1;
	}
	observe(): void {}
	disconnect(): void {
		mutationObserverDisconnectCount += 1;
	}
	takeRecords(): MutationRecord[] {
		return [];
	}
}

const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.HTMLInputElement = HTMLInputElement;
globals.Element = Element;
globals.Node = Node;
globals.localStorage = mockLocalStorage;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(performance.now());
	return 1;
};
globals.cancelAnimationFrame = () => {};
globals.ResizeObserver = CountingResizeObserver;
globals.MutationObserver = CountingMutationObserver;
globals.IntersectionObserver = class {
	observe(): void {}
	unobserve(): void {}
	disconnect(): void {}
};
Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
Object.defineProperty(window, "requestAnimationFrame", {
	configurable: true,
	writable: true,
	value: globals.requestAnimationFrame,
});
Object.defineProperty(window, "cancelAnimationFrame", {
	configurable: true,
	writable: true,
	value: globals.cancelAnimationFrame,
});

const initialBotState = useBotHostStore.getState();
const originalOmpDescriptor = Object.getOwnPropertyDescriptor(window, "omp");
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function makeBot(overrides: Partial<BotProfile> & { id: string; name: string }): BotProfile {
	return {
		avatar: overrides.name.slice(0, 2).toUpperCase(),
		role: overrides.isMain ? "Orchestrator" : "Specialist",
		instructions: "",
		model: "anthropic/claude-sonnet-4-5",
		engine: "omp",
		status: "ready",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeGroup(overrides: Partial<BotGroup> & { id: string; name: string }): BotGroup {
	return {
		notice: "",
		memberIds: [],
		adminBotId: null,
		mode: "admin",
		workDir: null,
		kind: "persistent",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeRun(overrides: Partial<BotRun> & { id: string; botId: string }): BotRun {
	return {
		routineId: null,
		trigger: "message",
		state: "running",
		createdAt: 1_700_000_001_000,
		startedAt: 1_700_000_001_000,
		endedAt: null,
		error: null,
		...overrides,
	};
}

function makeSavedHost(id: string, name: string, baseUrl: string): SavedRemoteHost {
	return {
		id,
		name,
		baseUrl,
		sshHost: baseUrl.replace(/^https?:\/\//, "").split(":")[0] ?? "100.90.1.2",
		sshUser: "root",
		backend: "native",
		appVersion: "1.12.1",
		lastConnectedAt: 1_700_000_000_000,
	};
}

async function mount(node: ReactElement): Promise<HTMLDivElement> {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
	if (!container) {
		container = document.createElement("div");
		document.body.appendChild(container);
	}
	if (!root) {
		root = createRoot(container as unknown as Element);
	}
	await act(async () => {
		root?.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={true}>{node}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
	});
	return container;
}

async function unmountCurrent(): Promise<void> {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
}

async function click(element: Element | null): Promise<void> {
	if (!element) throw new Error("Expected clickable element");
	await act(async () => {
		element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		await Promise.resolve();
	});
}

beforeEach(() => {
	vi.restoreAllMocks();
	storageMap.clear();
	resizeObserverCtorCount = 0;
	resizeObserverDisconnectCount = 0;
	mutationObserverCtorCount = 0;
	mutationObserverDisconnectCount = 0;
	useBotHostStore.getState().stopBackgroundHostObservers();
	useBotHostStore.getState().disconnect();
	useBotHostStore.setState(initialBotState, true);
});

afterEach(async () => {
	await unmountCurrent();
	useBotHostStore.getState().stopBackgroundHostObservers();
	useBotHostStore.getState().disconnect();
	useBotHostStore.setState(initialBotState, true);
	if (originalOmpDescriptor) Object.defineProperty(window, "omp", originalOmpDescriptor);
	else Reflect.deleteProperty(window, "omp");
	vi.restoreAllMocks();
});

describe("Swarm & Multi-Host Interactive UI Simulations", () => {
	it("UI Sim 1: Chief DM renders group-linked swarm card & localized progress, eliminates phantom queued bubbles, wires Stop/Stop-all, clears superseded error tone, and preserves retired ephemeral worker snapshots", async () => {
		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true });
		const workerAlpha = makeBot({
			id: "bot-ephem-uuid-alpha",
			name: "pr-worker-alpha",
			ephemeral: true,
			parentBotId: chief.id,
		});
		const workerBeta = makeBot({
			id: "bot-ephem-uuid-beta",
			name: "pr-worker-beta",
			ephemeral: true,
			parentBotId: chief.id,
		});
		const workerGamma = makeBot({
			id: "bot-ephem-uuid-gamma",
			name: "pr-worker-gamma",
			ephemeral: true,
			parentBotId: chief.id,
		});
		const workerBetaRetry = makeBot({
			id: "bot-ephem-uuid-beta-retry",
			name: "pr-worker-beta-retry",
			ephemeral: true,
			parentBotId: chief.id,
		});
		const warGroup = makeGroup({
			id: "grp-war",
			name: "PR War Room",
			memberIds: [chief.id, workerAlpha.id, workerBeta.id, workerGamma.id],
			adminBotId: chief.id,
		});

		const localListeners = new Set<(event: BotEvent) => void>();
		const emitLocal = (event: BotEvent) => {
			for (const listener of localListeners) listener(event);
		};

		const dmRun = makeRun({
			id: "dm-run-1",
			botId: chief.id,
			state: "running",
			createdAt: 1_700_000_010_000,
			startedAt: 1_700_000_010_000,
		});
		const queuedHandoffWaveRun = makeRun({
			id: "run-wave-queued-1",
			botId: chief.id,
			trigger: "message",
			source: "handoff",
			state: "queued",
			createdAt: 1_700_000_012_000,
			startedAt: null,
		});
		const userPrompt: BotMessage = {
			id: "msg-dm-user-1",
			botId: chief.id,
			runId: dmRun.id,
			role: "user",
			content: "Fix PR #101, #102, and #103 in parallel",
			createdAt: 1_700_000_010_000,
		};
		const swarmStep: BotToolStep = {
			id: "step-swarm-fanout",
			botId: chief.id,
			runId: dmRun.id,
			toolName: "swarm_fanout",
			args: { tasks: [{ name: "pr-worker-alpha", goal: "Fix PR #101" }] },
			state: "running",
			outputPreview: null,
			startedAt: 1_700_000_010_500,
			endedAt: null,
		};
		const initialDelegations: BotDelegation[] = [
			{
				id: "del-w1",
				workRef: "W1",
				fromBotId: chief.id,
				fromBotName: chief.name,
				toBotId: workerAlpha.id,
				toBotName: workerAlpha.name,
				groupId: warGroup.id,
				fromRunId: dmRun.id,
				swarmBatchId: "batch-prs",
				goal: "Rework PR #101 parser fixes",
				summary: "Rework PR #101",
				state: "running",
				result: null,
				createdAt: 1_700_000_011_000,
				updatedAt: 1_700_000_011_000,
			},
			{
				id: "del-w2",
				workRef: "W2",
				fromBotId: chief.id,
				fromBotName: chief.name,
				toBotId: workerBeta.id,
				toBotName: workerBeta.name,
				groupId: warGroup.id,
				fromRunId: dmRun.id,
				swarmBatchId: "batch-prs",
				goal: "Rework PR #102 auth guard",
				summary: "Rework PR #102",
				state: "running",
				result: null,
				createdAt: 1_700_000_011_100,
				updatedAt: 1_700_000_011_100,
			},
			{
				id: "del-w3",
				workRef: "W3",
				fromBotId: chief.id,
				fromBotName: chief.name,
				toBotId: workerGamma.id,
				toBotName: workerGamma.name,
				groupId: warGroup.id,
				fromRunId: dmRun.id,
				swarmBatchId: "batch-prs",
				goal: "Rework PR #103 cache eviction",
				summary: "Rework PR #103",
				state: "running",
				result: null,
				createdAt: 1_700_000_011_200,
				updatedAt: 1_700_000_011_200,
			},
		];

		Object.defineProperty(window, "omp", {
			configurable: true,
			writable: true,
			value: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [chief, workerAlpha, workerBeta, workerGamma, workerBetaRetry],
						groups: [warGroup],
						routines: [],
						routineProposals: [],
						runs: [dmRun, queuedHandoffWaveRun],
						delegations: initialDelegations,
						approvals: [],
						audit: [],
					})),
					loadMessages: vi.fn(async () => [userPrompt]),
					cancelDelegation: vi.fn(
						async (workRef: string): Promise<BotCancelDelegationResult> => ({
							cancelled: true,
							workRef,
							state: "cancelled",
						}),
					),
					dockerStatus: vi.fn(async () => ({
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: null,
					})),
					onEvent: (cb: (event: BotEvent) => void) => {
						localListeners.add(cb);
						return () => localListeners.delete(cb);
					},
				},
			},
		});

		await useBotHostStore.getState().switchHostMode("local");

		const cancelDelegationSpy = vi.fn(
			async (workRef: string): Promise<BotCancelDelegationResult> => ({
				cancelled: true,
				workRef,
				state: "cancelled",
			}),
		);
		const cancelDelegationsSpy = vi.fn(async (_workRefs: string[]) => {});

		useBotHostStore.setState({
			bots: [chief, workerAlpha, workerBeta, workerGamma, workerBetaRetry],
			groups: [warGroup],
			runs: [dmRun, queuedHandoffWaveRun],
			delegations: initialDelegations,
			messages: { [chief.id]: [userPrompt] },
			messagesLoadedByBot: { [chief.id]: true },
			toolSteps: { [dmRun.id]: [swarmStep] },
			displayPrefs: {
				showToolSteps: false,
				delegationDisplay: "compact",
			},
			activeTarget: { kind: "bot", id: chief.id },
			activeBotId: chief.id,
			cancelDelegation: cancelDelegationSpy,
			cancelDelegations: cancelDelegationsSpy,
		});

		// F2-5 direct unit check + live BotChatPanel progress text check
		const botsById = new Map(useBotHostStore.getState().bots.map(b => [b.id, b]));
		const directLabel = friendlyToolProgressLabel(swarmStep, botsById, key =>
			key === "bots.progress.coordinatingTeam" ? "Coordinating parallel swarm…" : key,
		);
		expect(directLabel).toBe("Coordinating parallel swarm…");

		const el = await mount(<BotChatPanel bot={chief} />);

		// F2-1: Group-linked swarm_fanout delegations launched from Chief's DM (fromRunId === dm-run-1) render visibly in Chief's DM!
		const chainCard = el.querySelector('[data-bot-delegation-chain][data-live="true"]');
		expect(chainCard).not.toBeNull();
		expect(el.querySelector('[data-bot-delegation="W1"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-delegation="W2"]')).not.toBeNull();
		expect(el.querySelector('[data-bot-delegation="W3"]')).not.toBeNull();
		// F2-5: Live turn renders localized parallel-swarm coordination copy (never raw "swarm_fanout")
		expect(el.textContent).toContain("Coordinating parallel swarm…");
		expect(el.textContent).not.toContain("swarm_fanout");

		// F1-1: Queued internal [Swarm Wave Update] handoff run renders ZERO phantom "Queued follow-up message" bubbles!
		expect(el.textContent).not.toContain("Queued follow-up message");
		expect(el.textContent).not.toContain("排队中的后续消息");

		// F2-3: Click individual Stop button on #W1 -> asserts cancelDelegation("W1") invoked
		const stopW1Btn = el.querySelector<HTMLButtonElement>('[data-bot-delegation-cancel="W1"]');
		expect(stopW1Btn).not.toBeNull();
		await click(stopW1Btn);
		expect(cancelDelegationSpy).toHaveBeenCalledTimes(1);
		expect(cancelDelegationSpy).toHaveBeenCalledWith("W1");

		// F2-3: Click "Stop all (3)" on DelegationChainCard -> asserts cancelDelegations(["W1", "W2", "W3"]) invoked
		const stopAllBtn = el.querySelector<HTMLButtonElement>("[data-bot-delegation-stop-all]");
		expect(stopAllBtn).not.toBeNull();
		expect(stopAllBtn?.textContent).toContain("Stop all (3)");
		await click(stopAllBtn);
		expect(cancelDelegationsSpy).toHaveBeenCalledTimes(1);
		expect(cancelDelegationsSpy).toHaveBeenCalledWith(["W1", "W2", "W3"]);

		// F2-4: #W2 fails and Layer 4 recovery dispatches #W4 (supersedesWorkRef: "W2", same swarmBatchId) which succeeds!
		const settledDelegations: BotDelegation[] = [
			{ ...initialDelegations[0]!, state: "done", result: "PR #101 green", updatedAt: 1_700_000_020_000 },
			{ ...initialDelegations[1]!, state: "failed", result: "Rate limited", updatedAt: 1_700_000_021_000 },
			{ ...initialDelegations[2]!, state: "done", result: "PR #103 green", updatedAt: 1_700_000_022_000 },
			{
				id: "del-w4",
				workRef: "W4",
				fromBotId: chief.id,
				fromBotName: chief.name,
				toBotId: workerBetaRetry.id,
				toBotName: workerBetaRetry.name,
				groupId: warGroup.id,
				fromRunId: "dm-run-recovery-1",
				swarmBatchId: "batch-prs",
				supersedesWorkRef: "W2",
				goal: "Retry PR #102 auth guard",
				summary: "Retry PR #102",
				state: "done",
				result: "PR #102 green on retry",
				createdAt: 1_700_000_023_000,
				updatedAt: 1_700_000_025_000,
			},
		];
		await act(async () => {
			useBotHostStore.setState({
				runs: [{ ...dmRun, state: "succeeded", endedAt: 1_700_000_026_000 }],
				delegations: settledDelegations,
				toolSteps: {},
			});
		});

		// Chain header badge MUST NOT stay in permanent red error state once #W4 succeeded!
		const settledChain = el.querySelector("[data-bot-delegation-chain]");
		expect(settledChain?.getAttribute("data-live")).toBe("false");
		const headerButton = settledChain?.querySelector<HTMLButtonElement>("button[aria-expanded]");
		const countPill = [...(headerButton?.querySelectorAll("span") ?? [])].find(span =>
			span.textContent?.includes("3/4"),
		);
		expect(countPill).toBeDefined();
		expect(countPill?.className).toContain("omp-success");
		expect(countPill?.className).not.toContain("omp-error");

		// Expand settled chain body if collapsed in compact mode to inspect per-worker rows
		if (headerButton?.getAttribute("aria-expanded") === "false") {
			await click(headerButton);
		}
		const w2Row = el.querySelector('[data-bot-delegation="W2"]');
		expect(w2Row).not.toBeNull();
		expect(w2Row?.getAttribute("data-delegation-superseded")).toBe("W4");
		expect(w2Row?.textContent).toContain("Retried → #W4");

		// F2-2: Delete ephemeral workerAlpha via real store bot.deleted event ->
		// settled #W1 row remains rendered showing "pr-worker-alpha" (NOT raw bot UUID)!
		await act(async () => {
			emitLocal({ type: "bot.deleted", botId: workerAlpha.id });
		});
		expect(useBotHostStore.getState().bots.some(b => b.id === workerAlpha.id)).toBe(false);
		const w1AfterDelete = el.querySelector('[data-bot-delegation="W1"]');
		expect(w1AfterDelete).not.toBeNull();
		expect(w1AfterDelete?.textContent).toContain("pr-worker-alpha");
		expect(w1AfterDelete?.textContent).not.toContain("bot-ephem-uuid-alpha");

		// Also verify standalone DelegationCard Stop control wires store/prop cancelDelegation cleanly
		await unmountCurrent();
		const singleCancel = vi.fn();
		const standaloneEl = await mount(
			<DelegationCard
				delegation={{ ...initialDelegations[0]!, workRef: "W9", state: "running" }}
				fromBot={chief}
				toBot={workerAlpha}
				onCancelDelegation={singleCancel}
			/>,
		);
		await click(standaloneEl.querySelector('[data-bot-delegation-cancel="W9"]'));
		expect(singleCancel).toHaveBeenCalledWith("W9");
	});

	it("UI Sim 2: 12-worker fractal sidebar collapses ephemeral clusters, auto-expands & bubbles urgent subtrees, enforces 68px rail hygiene, pulses collapsed host, and has zero observer rebuild storm", async () => {
		const chief = makeBot({ id: "local-chief", name: "Chief", isMain: true, updatedAt: 10_000 });
		const analyst = makeBot({ id: "analyst", name: "Analyst", role: "Data", updatedAt: 9_000 });
		const researcher = makeBot({ id: "researcher", name: "Researcher", role: "Intel", updatedAt: 8_000 });
		const coder = makeBot({ id: "coder", name: "Coder", role: "Engineering", updatedAt: 1_000 });

		const coderWorkers = Array.from({ length: 6 }, (_, idx) =>
			makeBot({
				id: `coder-w${idx + 1}`,
				name: `Coder-W${idx + 1}`,
				role: "PR Worker",
				ephemeral: true,
				parentBotId: coder.id,
				updatedAt: 500 + idx,
			}),
		);
		const researcherWorkers = Array.from({ length: 6 }, (_, idx) =>
			makeBot({
				id: `res-w${idx + 1}`,
				name: `Res-W${idx + 1}`,
				role: "Audit Worker",
				ephemeral: true,
				parentBotId: researcher.id,
				updatedAt: 400 + idx,
			}),
		);
		const remoteAChief = makeBot({ id: "a-chief", name: "RemoteAChief", isMain: true });
		const remoteBChief = makeBot({ id: "b-chief", name: "RemoteBChief", isMain: true });
		const remoteBWorker = makeBot({ id: "b-worker", name: "RemoteBWorker" });

		const savedHosts: SavedRemoteHost[] = [
			makeSavedHost("host-a", "Remote A", "http://100.90.1.10:18780"),
			makeSavedHost("host-b", "Remote B", "http://100.90.1.20:18780"),
		];
		const baseRosters = {
			"remote:host-a": {
				hostKey: "remote:host-a",
				status: "online" as const,
				latencyMs: 18,
				appVersion: "1.12.1",
				gitCommit: null,
				hostVersion: "2",
				backend: "native" as const,
				capabilities: [],
				canSelfUpgrade: false,
				bots: [remoteAChief],
				groups: [],
				loadedAt: 1_700_000_000_000,
				error: null,
			},
			"remote:host-b": {
				hostKey: "remote:host-b",
				status: "online" as const,
				latencyMs: 24,
				appVersion: "1.12.1",
				gitCommit: null,
				hostVersion: "2",
				backend: "native" as const,
				capabilities: [],
				canSelfUpgrade: false,
				bots: [remoteBChief, remoteBWorker],
				groups: [],
				loadedAt: 1_700_000_000_000,
				error: null,
			},
		};

		const seedHealthyState = () => {
			useBotHostStore.setState({
				...initialBotState,
				hostMode: "local",
				connectionState: "connected",
				connected: true,
				hostBootstrapLoaded: true,
				bots: [chief, analyst, researcher, coder, ...coderWorkers, ...researcherWorkers],
				groups: [],
				runs: [],
				approvals: [],
				activeTarget: { kind: "bot", id: chief.id },
				activeBotId: chief.id,
				savedRemoteHosts: savedHosts,
				hostRostersByKey: baseRosters,
				crossCallLinks: [],
				loadAllHostRosters: vi.fn(async () => {}),
			});
		};

		// Part A: 12 ephemeral workers (6 under Coder + 6 under Researcher) collapse by default; clicking Coder cluster expands all 6
		seedHealthyState();
		const el = await mount(
			<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
		);

		const coderClusterBtn = el.querySelector<HTMLButtonElement>('[data-swarm-cluster-toggle="local:coder"]');
		expect(coderClusterBtn).not.toBeNull();
		expect(coderClusterBtn?.getAttribute("aria-expanded")).toBe("false");
		expect(coderClusterBtn?.textContent).toContain("6 swarm workers");
		for (const worker of coderWorkers) {
			expect(el.querySelector(`[data-bot-anchor="local:${worker.id}"]`)).toBeNull();
		}

		// Click Coder's swarm cluster pill -> expands all 6 child rows
		await click(coderClusterBtn);
		expect(coderClusterBtn?.getAttribute("aria-expanded")).toBe("true");
		for (const worker of coderWorkers) {
			expect(el.querySelector(`[data-bot-anchor="local:${worker.id}"]`)).not.toBeNull();
		}

		// Part B: Fresh untouched mount -> mark Worker #5 as error -> cluster auto-expands AND idle Coder bubbles above Analyst & Researcher!
		await unmountCurrent();
		resizeObserverCtorCount = 0;
		resizeObserverDisconnectCount = 0;
		mutationObserverCtorCount = 0;
		mutationObserverDisconnectCount = 0;
		seedHealthyState();

		const el2 = await mount(
			<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
		);

		// Confirm initial ordering before urgency: Analyst (9000) -> Researcher (8000) -> Coder (1000)
		const getStandingOrder = (rootEl: HTMLElement) =>
			[...rootEl.querySelectorAll<HTMLElement>('[data-host-node="local"] [data-bot-anchor]')]
				.map(node => node.getAttribute("data-bot-anchor"))
				.filter(
					(anchor): anchor is string =>
						anchor === "local:analyst" || anchor === "local:researcher" || anchor === "local:coder",
				);
		expect(getStandingOrder(el2)).toEqual(["local:analyst", "local:researcher", "local:coder"]);
		expect(el2.querySelector('[data-swarm-cluster-toggle="local:coder"]')?.getAttribute("aria-expanded")).toBe(
			"false",
		);

		// Record mount-only observer counts for BotCallPulseOverlay before rapid store ticks
		const mountResizeCtorCount = resizeObserverCtorCount;
		const mountMutationCtorCount = mutationObserverCtorCount;
		expect(mountResizeCtorCount).toBe(1);
		expect(mountMutationCtorCount).toBe(1);

		// Mark Coder's ephemeral Worker #5 as status="error"
		await act(async () => {
			useBotHostStore.setState({
				bots: [
					chief,
					analyst,
					researcher,
					coder,
					...coderWorkers.map(w => (w.id === "coder-w5" ? { ...w, status: "error" as const } : w)),
					...researcherWorkers,
				],
			});
		});

		// Cluster auto-expands WITHOUT clicking AND idle Coder bubbles to position 0 ahead of Analyst & Researcher!
		expect(el2.querySelector('[data-swarm-cluster-toggle="local:coder"]')?.getAttribute("aria-expanded")).toBe(
			"true",
		);
		expect(el2.querySelector('[data-bot-anchor="local:coder-w5"]')).not.toBeNull();
		expect(getStandingOrder(el2)).toEqual(["local:coder", "local:analyst", "local:researcher"]);

		// Part C: Collapse Remote B host section while an active crossCallLink targets Remote B -> collapsed host pulses!
		const remoteBCollapseBtn = el2.querySelector<HTMLButtonElement>(
			'[data-host-anchor="remote:host-b"] button[aria-expanded="true"]',
		);
		expect(remoteBCollapseBtn).not.toBeNull();
		await click(remoteBCollapseBtn);
		expect(el2.querySelector('[data-bot-anchor="remote:host-b:b-worker"]')).toBeNull();

		const activeCrossLink: BotCrossCallLink = {
			id: "call-local-to-remote-b",
			fromHostKey: "local",
			fromBotId: chief.id,
			fromBotName: chief.name,
			toHostKey: "remote:host-b",
			toBotId: remoteBWorker.id,
			toBotName: remoteBWorker.name,
			crossMachine: true,
			label: "Inspect Remote B",
			state: "active",
			startedAt: Date.now(),
		};
		await act(async () => {
			useBotHostStore.setState({ crossCallLinks: [activeCrossLink] });
		});
		const remoteBAnchor = el2.querySelector<HTMLElement>('[data-host-anchor="remote:host-b"]');
		expect(remoteBAnchor?.getAttribute("data-host-pulsing")).toBe("true");
		expect(remoteBAnchor?.querySelector(".omp-bot-node-live")).not.toBeNull();

		// Part D (F4-2): Fire 25 rapid unrelated hostRostersByKey / workingPhrases store updates ->
		// BotCallPulseOverlay MUST NOT tear down & rebuild its ResizeObserver / MutationObserver!
		const resizeBeforeStorm = resizeObserverCtorCount;
		const mutationBeforeStorm = mutationObserverCtorCount;
		const resizeDisconnectBeforeStorm = resizeObserverDisconnectCount;
		const mutationDisconnectBeforeStorm = mutationObserverDisconnectCount;
		for (let tick = 1; tick <= 25; tick += 1) {
			await act(async () => {
				useBotHostStore.setState(state => ({
					hostRostersByKey: {
						...state.hostRostersByKey,
						"remote:host-a": {
							...state.hostRostersByKey["remote:host-a"]!,
							latencyMs: 15 + tick,
							loadedAt: 1_700_000_000_000 + tick * 1_000,
						},
					},
					workingPhrases: {
						...state.workingPhrases,
						[analyst.id]: `Scanning dataset shard ${tick}`,
					},
				}));
			});
		}
		expect(resizeObserverCtorCount).toBe(resizeBeforeStorm);
		expect(mutationObserverCtorCount).toBe(mutationBeforeStorm);
		expect(resizeObserverDisconnectCount).toBe(resizeDisconnectBeforeStorm);
		expect(mutationObserverDisconnectCount).toBe(mutationDisconnectBeforeStorm);

		// Part E (F4-3): Switch sidebar to 68px collapsed rail ->
		// ephemeral workers are hidden from rail while parent Coder reflects error rollup, then working rollup!
		const collapseSidebarBtn = el2.querySelector<HTMLButtonElement>('button[aria-label="Collapse roster"]');
		expect(collapseSidebarBtn).not.toBeNull();
		await click(collapseSidebarBtn);

		expect(el2.querySelector("aside")?.className).toContain("w-[68px]");
		for (const worker of [...coderWorkers, ...researcherWorkers]) {
			expect(el2.querySelector(`button[aria-label="${worker.name}"]`)).toBeNull();
		}
		const coderRailBtn = el2.querySelector<HTMLButtonElement>('button[aria-label="Coder"]');
		expect(coderRailBtn).not.toBeNull();
		expect(coderRailBtn?.querySelector('[data-ephemeral-rollup="error"]')).not.toBeNull();

		// Clear Worker #5 error and mark Worker #1 actively running -> Coder rail button reflects working rollup!
		await act(async () => {
			useBotHostStore.setState({
				bots: [chief, analyst, researcher, coder, ...coderWorkers, ...researcherWorkers],
				runs: [makeRun({ id: "run-w1-live", botId: "coder-w1", state: "running" })],
			});
		});
		const coderRailBtnWorking = el2.querySelector<HTMLButtonElement>('button[aria-label="Coder"]');
		expect(coderRailBtnWorking?.querySelector('[data-ephemeral-rollup="working"]')).not.toBeNull();
	});

	it("UI Sim 3: BotAutonomyMonitor renders localized swarm/retry/recovery labels with zero raw keys and zero duplicate swarm_fanout rows (P2-12)", async () => {
		const now = 1_700_000_100_000;
		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true });
		const ephem = makeBot({ id: "ephem-1", name: "TempWorker", ephemeral: true, parentBotId: chief.id });

		const toolSteps: BotToolStep[] = [
			{
				id: "step-fanout-1",
				botId: chief.id,
				runId: "run-swarm-1",
				toolName: "swarm_fanout",
				args: {
					tasks: [
						{ name: "w1", goal: "Audit module A" },
						{ name: "w2", goal: "Audit module B" },
					],
					on_complete: "wake_each",
					group: "War Room",
				},
				state: "succeeded",
				outputPreview: "Dispatched 2 workers",
				startedAt: now - 10_000,
				endedAt: now - 9_600,
			},
		];
		const audit: BotAuditEntry[] = [
			// Duplicate mirror audit of swarm_fanout on the same run -> P2-12 MUST deduplicate!
			{
				id: "aud-swarm-fanout-dup",
				botId: chief.id,
				runId: "run-swarm-1",
				action: "swarm.fanout",
				decision: "allow",
				detail: "2 tasks dispatched",
				createdAt: now - 9_600,
			},
			{
				id: "aud-wave-wake",
				botId: chief.id,
				runId: "run-swarm-1",
				action: "swarm.wave_wake",
				decision: "info",
				detail: "Wave 1 settled with 2 results",
				createdAt: now - 7_000,
			},
			{
				id: "aud-auto-recover",
				botId: chief.id,
				runId: "run-swarm-1",
				action: "delegation.auto_recover_wake",
				decision: "info",
				detail: "Auto-recovered failed #W2",
				createdAt: now - 5_000,
			},
			{
				id: "aud-resume-retry",
				botId: chief.id,
				runId: "run-swarm-1",
				action: "run.resume_retry",
				decision: "info",
				detail: "Resumed run after stream interruption",
				createdAt: now - 3_000,
			},
			{
				id: "aud-ephemeral-reclaimed",
				botId: ephem.id,
				runId: null,
				action: "bot.ephemeral_reclaimed",
				decision: "info",
				detail: "Reclaimed idle ephemeral worker",
				createdAt: now - 1_000,
			},
		];

		const snapshot = buildAutonomySnapshot({
			now,
			hostMode: "local",
			bots: [chief, ephem],
			routines: [],
			runs: [],
			toolSteps,
			audit,
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [chief, ephem],
			autonomySnapshot: snapshot,
			autonomySnapshotLoading: false,
			autonomySnapshotError: null,
			loadAutonomySnapshot: vi.fn(async () => snapshot),
		});

		const el = await mount(<BotAutonomyMonitor />);

		const primaryLabels = [...el.querySelectorAll<HTMLElement>("span.font-semibold")].map(
			node => node.textContent?.trim() ?? "",
		);

		// All 5 swarm / recovery / retry / reclaim events render localized labels!
		expect(primaryLabels).toContain("Swarm fan-out");
		expect(primaryLabels).toContain("Swarm wave wake");
		expect(primaryLabels).toContain("Delegation recovery");
		expect(primaryLabels).toContain("Resume retry");
		expect(primaryLabels).toContain("Reclaim swarm worker");

		// ZERO primary labels fall back to raw snake_case or dotted event keys!
		for (const rawKey of [
			"swarm_fanout",
			"swarm.fanout",
			"swarm.wave_wake",
			"delegation.auto_recover_wake",
			"run.resume_retry",
			"bot.ephemeral_reclaimed",
		]) {
			expect(primaryLabels).not.toContain(rawKey);
		}

		// P2-12: Zero duplicate swarm_fanout rows (exactly 1 rendered row for swarm_fanout + swarm.fanout mirror)
		expect(primaryLabels.filter(label => label === "Swarm fan-out")).toHaveLength(1);
		expect(el.textContent).toContain("2 tasks · wake_each · group: War Room");
	});
});
