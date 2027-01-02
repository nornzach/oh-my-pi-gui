import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSilentBackgroundFailureRun } from "../../../shared/bot-core/background-runs";
import { isHiddenBotStubMessage } from "../../../shared/bot-message-preview";
import type {
	BotCrossCallLink,
	BotGroup,
	BotProfile,
	BotRoutine,
	BotRun,
	SavedRemoteHost,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { countGroupUnreadMessages, useBotHostStore } from "../../stores/bot-host";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotCallPulseOverlay } from "./BotCallPulseOverlay";
import { BotChatPanel } from "./BotChatPanel";
import { BotHostActionMenu } from "./BotHostActionMenu";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { GroupChatPanel } from "./GroupChatPanel";
import { HostSettingsModal } from "./HostSettingsModal";

const { document, window, Event, HTMLElement, HTMLInputElement, Element, Node } =
	parseHTML("<html><body></body></html>");
const storageMap = new Map<string, string>();
const mockLocalStorage = {
	getItem: (k: string) => storageMap.get(k) ?? null,
	setItem: (k: string, v: string) => storageMap.set(k, v),
	removeItem: (k: string) => storageMap.delete(k),
	clear: () => storageMap.clear(),
	get length() {
		return storageMap.size;
	},
	key: (i: number) => [...storageMap.keys()][i] ?? null,
};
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
globals.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);

const initialBotState = useBotHostStore.getState();
let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function mount(node: ReactElement): Promise<void> {
	if (!container) {
		container = document.createElement("div");
		document.body.appendChild(container);
	}
	if (!root) {
		root = createRoot(container);
	}
	await act(async () => {
		root!.render(
			<I18nProvider>
				<BotWorkspaceActiveContext.Provider value={true}>{node}</BotWorkspaceActiveContext.Provider>
			</I18nProvider>,
		);
	});
}

beforeEach(() => {
	vi.restoreAllMocks();
	storageMap.clear();
	useBotHostStore.setState(initialBotState, true);
});

afterEach(async () => {
	if (root) {
		await act(async () => {
			root!.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	useBotHostStore.setState(initialBotState, true);
});

function makeBot(id: string, name: string, isMain = false): BotProfile {
	return {
		id,
		name,
		avatar: name.slice(0, 2).toUpperCase(),
		role: isMain ? "Orchestrator" : "Specialist",
		isMain,
		instructions: "",
		model: "anthropic/claude-sonnet-4-5",
		engine: "omp",
		status: "ready",
		createdAt: 100,
		updatedAt: 200,
	};
}

function makeGroup(id: string, name: string, memberIds: string[]): BotGroup {
	return {
		id,
		name,
		notice: "",
		memberIds,
		adminBotId: memberIds[0] ?? null,
		mode: "admin",
		workDir: null,
		kind: "persistent",
		createdAt: 100,
		updatedAt: 200,
	};
}

function makeHost(id: string, name: string, baseUrl: string): SavedRemoteHost {
	return {
		id,
		name,
		baseUrl,
		sshHost: "100.90.1.2",
		sshUser: "root",
		backend: "native",
		appVersion: "1.10.2",
		lastConnectedAt: 500,
	};
}

function PulseOverlayTestHarness({ links }: { links: readonly BotCrossCallLink[] }) {
	const ref = { current: null as HTMLDivElement | null };
	return (
		<div
			ref={el => {
				ref.current = el;
			}}
			data-test-overlay-root=""
		>
			<div data-host-anchor="remote:h1" data-test-y="10" />
			<div data-bot-anchor="remote:h1:remote-chief" data-bot-chief-anchor="remote:h1" data-test-y="60" />
			<div data-bot-anchor="remote:h1:remote-worker-a" data-test-y="110" />
			<div data-group-anchor="remote:h1:grp-1" data-test-y="170" />
			<div data-host-anchor="local" data-test-y="250" />
			<div data-bot-anchor="local:local-chief" data-bot-chief-anchor="local" data-test-y="310" />
			<div data-bot-anchor="local:local-scout" data-test-y="370" />
			<BotCallPulseOverlay containerRef={ref} links={links} layoutVersion="v1" />
		</div>
	);
}

function IntraBusHarness({ links }: { links: BotCrossCallLink[] }) {
	const ref = useRef<HTMLDivElement>(null);
	return (
		<div ref={ref} data-pulse-harness-container="" className="relative">
			<BotCallPulseOverlay containerRef={ref} links={links} layoutVersion="v1" />
			<div data-bot-anchor="remote:h1:chief">Chief</div>
			<div data-bot-anchor="remote:h1:hunter">rtc-hunter</div>
			<div data-bot-anchor="remote:h1:coder">rtc-coder</div>
			<div data-bot-anchor="remote:h1:worker">pr-worker</div>
		</div>
	);
}

describe("Multi-Host, Pulse Overlay & Silent Background Diffusion Stress Tests", () => {
	it("hides standalone [HEARTBEAT_OK] / [NOOP] / [PASS] assistant replies while preserving real messages mentioning them", () => {
		expect(isHiddenBotStubMessage({ role: "assistant", content: "[HEARTBEAT_OK]" })).toBe(true);
		expect(isHiddenBotStubMessage({ role: "assistant", content: "  **[NOOP]**  " })).toBe(true);
		expect(isHiddenBotStubMessage({ senderKind: "bot", content: "[PASS]." })).toBe(true);
		expect(isHiddenBotStubMessage({ role: "assistant", content: "Explaining how [NOOP] works in routines." })).toBe(
			false,
		);
		expect(
			isHiddenBotStubMessage({
				role: "assistant",
				content: "[NOOP]",
				viewCard: { id: "vc1", kind: "callout", data: { body: "Alert" } },
			}),
		).toBe(false);
	});

	it("anchors group-triggered companion.call onto data-group-anchor, avoids hijacking filtered same-machine delegations onto Chief, and fans parallel arcs cleanly", async () => {
		const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			if (this.hasAttribute("data-test-overlay-root")) {
				return {
					top: 0,
					left: 0,
					right: 260,
					bottom: 500,
					width: 260,
					height: 500,
					x: 0,
					y: 0,
					toJSON: () => ({}),
				} as DOMRect;
			}
			const yAttr = this.getAttribute("data-test-y");
			const y = yAttr ? Number(yAttr) : 0;
			return {
				top: y,
				left: 0,
				right: 240,
				bottom: y + 36,
				width: 240,
				height: 36,
				x: 0,
				y,
				toJSON: () => ({}),
			} as DOMRect;
		});

		const links: BotCrossCallLink[] = [
			{
				id: "grp-call-1",
				fromHostKey: "remote:h1",
				fromBotId: "",
				fromBotName: "War Room",
				toHostKey: "local",
				toBotId: "local-scout",
				toBotName: "Scout",
				groupId: "grp-1",
				crossMachine: true,
				state: "active",
				startedAt: 1,
			},
			{
				id: "grp-call-2",
				fromHostKey: "remote:h1",
				fromBotId: "remote-chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotId: "local-chief",
				toBotName: "Chief",
				crossMachine: true,
				state: "active",
				startedAt: 2,
			},
			// Filtered same-machine delegation whose target `remote-worker-hidden` is NOT rendered in DOM -> must NOT hijack onto Chief!
			{
				id: "filtered-same-machine",
				fromHostKey: "remote:h1",
				fromBotId: "remote-worker-a",
				toHostKey: "remote:h1",
				toBotId: "remote-worker-hidden",
				crossMachine: false,
				state: "active",
				startedAt: 3,
			},
		];

		await mount(<PulseOverlayTestHarness links={links} />);

		// Group call originates from y = 170 + 18 = 188 (group row), NOT host header (28) or Chief (78)!
		const grpArc = document.querySelector<SVGGElement>('[data-call-link-id="grp-call-1"]');
		expect(grpArc).not.toBeNull();
		const grpPathD = grpArc?.querySelector("path")?.getAttribute("d") ?? "";
		expect(grpPathD).toContain("188.0");
		expect(grpPathD).toContain("388.0");

		// Two overlapping cross-machine calls from distinct sources (group vs remote-chief) occupy cleanly separated spines
		// with staggered animationDelay and target dots offset off the vertical spine!
		const secondArc = document.querySelector<SVGGElement>('[data-call-link-id="grp-call-2"]');
		expect(secondArc).not.toBeNull();
		const spine1 = Number(grpArc?.getAttribute("data-spine-x"));
		const spine2 = Number(secondArc?.getAttribute("data-spine-x"));
		expect(spine1).not.toBe(spine2);
		const firstTargetDot = grpArc?.querySelector("circle");
		expect(Number(firstTargetDot?.getAttribute("cx"))).toBeGreaterThan(spine1 + 4);
		const firstPulsePath = grpArc?.querySelector<SVGPathElement>(".omp-bot-call-pulse-path");
		const secondPulsePath = secondArc?.querySelector<SVGPathElement>(".omp-bot-call-pulse-path");
		expect(firstPulsePath?.style.animationDelay).not.toBe(secondPulsePath?.style.animationDelay);
		expect([firstPulsePath?.style.animationDelay, secondPulsePath?.style.animationDelay]).toContain("-280ms");

		// Filtered same-machine delegation MUST NOT hijack onto Chief or Host header!
		expect(document.querySelector('[data-call-link-id="filtered-same-machine"]')).toBeNull();
		rectSpy.mockRestore();
	});

	it("separates overlapping distinct callers onto spaced columns while sharing a single trunk for one caller fanning out to multiple targets", async () => {
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
			this: HTMLElement,
		) {
			const mk = (left: number, top: number, height: number): DOMRect =>
				({
					left,
					top,
					right: left + 220,
					bottom: top + height,
					width: 220,
					height,
					x: left,
					y: top,
					toJSON: () => ({}),
				}) as DOMRect;
			if (this.hasAttribute("data-pulse-harness-container")) return mk(0, 0, 500);
			const botAnchor = this.getAttribute("data-bot-anchor");
			if (botAnchor === "remote:h1:chief") return mk(31, 20, 48);
			if (botAnchor === "remote:h1:hunter") return mk(31, 90, 48);
			if (botAnchor === "remote:h1:coder") return mk(31, 150, 48);
			if (botAnchor === "remote:h1:worker") return mk(47, 210, 44);
			return mk(0, 0, 0);
		});

		const links: BotCrossCallLink[] = [
			{
				id: "del-chief-hunter",
				fromHostKey: "remote:h1",
				fromBotId: "chief",
				fromBotName: "Chief",
				toHostKey: "remote:h1",
				toBotId: "hunter",
				toBotName: "rtc-hunter",
				crossMachine: false,
				state: "active",
				startedAt: 1,
			},
			{
				id: "del-chief-coder",
				fromHostKey: "remote:h1",
				fromBotId: "chief",
				fromBotName: "Chief",
				toHostKey: "remote:h1",
				toBotId: "coder",
				toBotName: "rtc-coder",
				crossMachine: false,
				state: "active",
				startedAt: 2,
			},
			{
				id: "del-hunter-worker",
				fromHostKey: "remote:h1",
				fromBotId: "hunter",
				fromBotName: "rtc-hunter",
				toHostKey: "remote:h1",
				toBotId: "worker",
				toBotName: "pr-worker",
				crossMachine: false,
				state: "active",
				startedAt: 3,
			},
		];

		await mount(<IntraBusHarness links={links} />);

		const chiefBus = document.querySelector<SVGGElement>('[data-bus-group="intra:remote:h1:chief"]');
		const hunterBus = document.querySelector<SVGGElement>('[data-bus-group="intra:remote:h1:hunter"]');
		expect(chiefBus).not.toBeNull();
		expect(hunterBus).not.toBeNull();

		// Chief's 2 delegations share ONE deduplicated trunk while Hunter's overlapping delegation gets a clearly separated column (>= 5px apart).
		expect(chiefBus?.querySelectorAll("[data-bus-trunk]")).toHaveLength(1);
		const chiefSpineX = Number(chiefBus?.getAttribute("data-bus-spine-x"));
		const hunterSpineX = Number(hunterBus?.getAttribute("data-bus-spine-x"));
		expect(Math.abs(chiefSpineX - hunterSpineX)).toBeGreaterThanOrEqual(5);

		// Target dots sit at the card's left edge (~28.5px), cleanly separated from Chief's vertical spine (~22px).
		const hunterDotX = Number(
			document.querySelector('[data-call-link-id="del-chief-hunter"] circle')?.getAttribute("cx"),
		);
		expect(hunterDotX).toBeGreaterThan(chiefSpineX + 5);
		rectSpy.mockRestore();
	});

	it("renders collapsed rail multi-machine switcher, inline upgrade progress + Cancel, global upgradeBusy, and safe fallback for failedAttention", async () => {
		const origWidth = window.innerWidth;
		Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true, writable: true });

		const cancelRemoteUpgrade = vi.fn();
		const selectHostTarget = vi.fn(async () => undefined);
		const chief = makeBot("b1", "Chief", true);
		const h1 = makeHost("h1", "Tokyo Node", "http://100.90.1.1:18780");
		const h2 = makeHost("h2", "Frankfurt Node", "http://100.90.1.2:18780");

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: h1.baseUrl, token: "tok1" },
			savedRemoteHosts: [h1, h2],
			bots: [chief],
			failedAttention: { "bot:b1": "raw-run-uuid-should-never-appear" },
			remoteUpgradingHostId: "h1",
			cancelRemoteUpgrade,
			selectHostTarget,
			loadAllHostRosters: vi.fn(async () => undefined),
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		// Raw run UUID in failedAttention must NEVER render in sidebar text!
		expect(document.body.textContent).not.toContain("raw-run-uuid-should-never-appear");

		// Upgrading host h1 displays inline progress + Cancel button that invokes cancelRemoteUpgrade().
		const progressBar = document.querySelector('[data-host-upgrade-progress="remote:h1"]');
		expect(progressBar).not.toBeNull();
		const cancelBtn = progressBar?.querySelector<HTMLButtonElement>("button");
		await act(async () => {
			cancelBtn?.click();
		});
		expect(cancelRemoteUpgrade).toHaveBeenCalledTimes(1);

		// Second host's quick-upgrade button is disabled while h1 is upgrading!
		const h2UpgradeBtn = document.querySelector<HTMLButtonElement>('[data-host-quick-upgrade="remote:h2"]');
		expect(h2UpgradeBtn?.disabled).toBe(true);

		// Collapse sidebar -> collapsed rail shows multi-machine switcher strip!
		const collapseBtn = document.querySelector<HTMLButtonElement>(
			'button[aria-label*="Collapse"], button[title*="Collapse"]',
		);
		expect(collapseBtn).not.toBeNull();
		await act(async () => {
			collapseBtn?.click();
		});
		const collapsedStrip = document.querySelector("[data-collapsed-host-strip]");
		expect(collapsedStrip).not.toBeNull();
		const h2CollapsedBtn = collapsedStrip?.querySelector<HTMLButtonElement>('[data-collapsed-host="remote:h2"]');
		expect(h2CollapsedBtn).not.toBeNull();
		await act(async () => {
			h2CollapsedBtn?.click();
		});
		expect(selectHostTarget).toHaveBeenCalledWith("remote:h2", null);

		Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true, writable: true });
	});

	it("disables Save on empty remote name and respects IME composition on Escape in BotHostActionMenu", async () => {
		const onSaveMeta = vi.fn(async () => undefined);
		await mount(
			<BotHostActionMenu
				hostKey="remote:h1"
				hostKind="remote"
				isActive
				isReady
				currentName="Tokyo"
				currentDescription="GPU box"
				onSaveMeta={onSaveMeta}
			/>,
		);

		const trigger = document.querySelector<HTMLButtonElement>('[data-host-menu-trigger="remote:h1"]');
		await act(async () => {
			trigger?.click();
		});

		const editItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
			b => b.textContent?.toLowerCase().includes("name") || b.textContent?.toLowerCase().includes("edit"),
		);
		await act(async () => {
			editItem?.click();
		});

		// Pressing Escape during IME composition must NOT close the editor!
		await act(async () => {
			const imeEsc = new Event("keydown", { bubbles: true });
			Object.assign(imeEsc, { key: "Escape", isComposing: true });
			document.dispatchEvent(imeEsc);
		});
		expect(document.querySelector('[data-host-menu-popover="remote:h1"]')).not.toBeNull();

		// Clearing remote name disables submit button so whitespace-only save is prevented.
		const nameInput = document.querySelector<HTMLInputElement>('[data-host-menu-popover="remote:h1"] input');
		expect(nameInput).not.toBeNull();
		const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nameInput!), "value");
		descriptor?.set?.call(nameInput, "   ");
		const inputRec = nameInput as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(inputRec).find(k => k.startsWith("__reactProps$"));
		const inputProps = propsKey ? (inputRec[propsKey] as { onChange?: (ev: object) => void } | undefined) : undefined;
		await act(async () => {
			inputProps?.onChange?.({ target: nameInput, currentTarget: nameInput });
		});
		const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]');
		expect(submitBtn?.disabled).toBe(true);

		// Real non-IME Escape closes the popover cleanly.
		await act(async () => {
			const realEsc = new Event("keydown", { bubbles: true });
			Object.assign(realEsc, { key: "Escape", isComposing: false });
			document.dispatchEvent(realEsc);
		});
		expect(document.querySelector('[data-host-menu-popover="remote:h1"]')).toBeNull();
	});

	it("closes HostSettingsModal cleanly when direct editSshHostId target no longer exists (no ghost deadlock)", async () => {
		const onClose = vi.fn();
		const loadSavedRemoteHosts = vi.fn(async () => [makeHost("h-other", "Other", "http://100.90.1.9:18780")]);
		useBotHostStore.setState({
			savedRemoteHosts: [],
			loadSavedRemoteHosts,
		});

		await mount(<HostSettingsModal open initialIntent={{ editSshHostId: "h-deleted" }} onClose={onClose} />);
		await vi.waitFor(() => {
			expect(onClose).toHaveBeenCalledTimes(1);
		});
	});

	it("promotes foreground queued user message cleanly behind a running silent T3 track and hides silent delegations/sessions in BotChatPanel", async () => {
		const chief = makeBot("chief", "Chief", true);
		const worker = makeBot("worker", "Watchtower");
		const cancelRun = vi.fn(async () => undefined);
		const t3Run: BotRun = {
			id: "run-t3",
			botId: chief.id,
			routineId: "track:proactive_exec",
			trigger: "routine",
			state: "running",
			createdAt: 1000,
			startedAt: 1000,
			endedAt: null,
			error: null,
		};
		const userQueuedRun: BotRun = {
			id: "run-user-queued",
			botId: chief.id,
			routineId: null,
			trigger: "message",
			state: "queued",
			createdAt: 2000,
			startedAt: null,
			endedAt: null,
			error: null,
		};
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief, worker],
			runs: [t3Run, userQueuedRun],
			messages: {
				[chief.id]: [
					{
						id: "m-user-1",
						botId: chief.id,
						runId: userQueuedRun.id,
						role: "user",
						source: "chat",
						content: "Explain the latency spike",
						createdAt: 2000,
					},
				],
			},
			messagesLoadedByBot: { [chief.id]: true },
			delegations: [
				{
					id: "del-silent",
					workRef: "w-silent",
					fromBotId: chief.id,
					toBotId: worker.id,
					fromRunId: t3Run.id,
					goal: "Secret background T3 delegation",
					state: "running",
					result: null,
					createdAt: 1100,
					updatedAt: 1100,
				},
			],
			groupSessions: [
				{
					id: "gs-silent",
					groupId: "g-bg",
					groupName: "Silent Mission Room",
					initiatedByBotId: chief.id,
					originRunId: t3Run.id,
					topic: "Silent T3 roundtable",
					status: "running",
					currentRound: 1,
					maxRounds: 2,
					participantIds: [worker.id],
					activeSpeakerIds: [worker.id],
					passedByRound: {},
					conclusionSummary: null,
					humanIntervened: false,
					startedAt: 1200,
					endedAt: null,
				},
			],
			cancelRun,
		});

		await mount(<BotChatPanel bot={chief} onOpenDrawer={vi.fn()} />);

		// User message is promoted cleanly out of dashed queued box and shows normal text + live thinking + Stop button!
		expect(document.querySelector('[data-bot-queued-run="run-user-queued"]')).toBeNull();
		expect(document.body.textContent).toContain("Explain the latency spike");

		// Silent T3 delegation & war-room session MUST NOT leak into foreground chat!
		expect(document.body.textContent).not.toContain("Secret background T3 delegation");
		expect(document.body.textContent).not.toContain("Silent T3 roundtable");

		// Clicking Stop targets the foreground queued run, NOT the silent T3 run!
		const stopBtn = document.querySelector<HTMLButtonElement>('button[aria-label*="Stop"], button[title*="Stop"]');
		expect(stopBtn).not.toBeNull();
		await act(async () => {
			stopBtn?.click();
		});
		expect(cancelRun).toHaveBeenCalledWith("run-user-queued");
	});

	it("suppresses silent group routine unattached toolSteps and silent group sessions in GroupChatPanel", async () => {
		const chief = makeBot("chief", "Chief", true);
		const worker = makeBot("worker", "Watchtower");
		const grp = makeGroup("grp-quiet", "Ops Standup", [chief.id, worker.id]);
		const silentGroupRoutine: BotRoutine = {
			id: "r-grp-hb",
			botId: chief.id,
			name: "Standup Heartbeat",
			prompt: "Check quietly",
			schedule: { kind: "interval", everyMs: 3600_000, anchor: 1000 },
			enabled: true,
			nextRunAt: 5000,
			mode: "heartbeat",
			suppressNoop: true,
			targetGroupId: grp.id,
			createdAt: 100,
			updatedAt: 100,
		};
		const silentGroupRun: BotRun = {
			id: "run-grp-silent",
			botId: chief.id,
			groupId: grp.id,
			routineId: silentGroupRoutine.id,
			trigger: "routine",
			state: "succeeded",
			createdAt: 1000,
			startedAt: 1000,
			endedAt: 1500,
			error: null,
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief, worker],
			groups: [grp],
			routines: [silentGroupRoutine],
			runs: [silentGroupRun],
			groupMessages: { [grp.id]: [] },
			groupMessagesLoaded: { [grp.id]: true },
			toolSteps: {
				[silentGroupRun.id]: [
					{
						id: "step-silent-grp-1",
						botId: chief.id,
						groupId: grp.id,
						runId: silentGroupRun.id,
						toolName: "local_activity_query",
						args: {},
						state: "succeeded",
						outputPreview: "No alerts",
						startedAt: 1100,
						endedAt: 1200,
					},
				],
			},
			groupSessions: [
				{
					id: "gs-grp-silent",
					groupId: grp.id,
					groupName: grp.name,
					initiatedByBotId: chief.id,
					originRunId: silentGroupRun.id,
					topic: "Hidden silent standup",
					status: "running",
					currentRound: 1,
					maxRounds: 2,
					participantIds: [worker.id],
					activeSpeakerIds: [worker.id],
					passedByRound: {},
					conclusionSummary: null,
					humanIntervened: false,
					startedAt: 1100,
					endedAt: null,
				},
			],
		});

		await mount(<GroupChatPanel group={grp} onOpenDrawer={vi.fn()} />);

		expect(document.body.textContent).not.toContain("local_activity_query");
		expect(document.body.textContent).not.toContain("Hidden silent standup");
	});

	it("enforces store diffusion contracts: runId:null & handoff unread silence, empty-toolId pulse fade, ws:// fromRemoteUrl matching, incoming: dedupe, group.deleted pruning, and inactive upgrade isolation", async () => {
		const origWindow = (globalThis as Record<string, unknown>).window;
		const origFetch = globalThis.fetch;
		const listeners: Array<(ev: unknown) => void> = [];
		const h1 = makeHost("h1", "Tokyo Node", "http://100.90.162.47:18780");
		const h2 = makeHost("h2", "Berlin Node", "http://100.109.33.119:18780");
		const chief = makeBot("local-chief", "Chief", true);
		const scout = makeBot("local-scout", "Scout");
		const grp = makeGroup("grp-1", "Ops Room", [chief.id, scout.id]);

		(globalThis as Record<string, unknown>).window = {
			omp: {
				botHost: {
					listSavedHosts: vi.fn(async () => [h1, h2]),
					selectSavedHost: vi.fn(async (id: string) =>
						id === "h2" ? { baseUrl: h2.baseUrl, token: "tok-h2", host: h2 } : null,
					),
				},
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [chief, scout],
						routines: [],
						runs: [],
						approvals: [],
						audit: [],
						groups: [grp],
						groupMessages: [],
						groupSessions: [],
						toolSteps: [],
						delegations: [],
						computers: {},
						targetSummaries: {},
						companionLocalStatus: {
							connected: true,
							remoteUrl: h1.baseUrl,
							nodeId: "mac-1",
							lastSyncAt: null,
							error: null,
							peers: [
								{ remoteUrl: h1.baseUrl, connected: true, lastSyncAt: null, error: null },
								{ remoteUrl: h2.baseUrl, connected: true, lastSyncAt: null, error: null },
							],
						},
					})),
					onEvent: vi.fn((cb: (ev: unknown) => void) => {
						listeners.push(cb);
						return () => {
							const idx = listeners.indexOf(cb);
							if (idx >= 0) listeners.splice(idx, 1);
						};
					}),
					listMessages: vi.fn(async () => []),
					markRead: vi.fn(async () => undefined),
				},
			},
		};

		try {
			await useBotHostStore.getState().switchHostMode("local");
			useBotHostStore.setState({
				savedRemoteHosts: [h1, h2],
				activeTarget: { kind: "bot", id: chief.id },
				activeBotId: chief.id,
			});

			const emitLocal = (ev: unknown) => {
				for (const fn of [...listeners]) fn(ev);
			};

			// 1. Bootstrap hydrated companionLocalStatus with multi-peer list!
			expect(useBotHostStore.getState().companionLocalStatus?.peers).toHaveLength(2);

			// 2. Synthetic create_bot greeting (runId: null) and internal handoff (senderBotId: null) MUST NOT increment unread!
			emitLocal({
				type: "message.created",
				message: {
					id: "m-greeting",
					botId: scout.id,
					runId: null,
					role: "assistant",
					source: "chat",
					content: "Hello I am Scout!",
					createdAt: Date.now(),
				},
			});
			emitLocal({
				type: "message.created",
				message: {
					id: "m-handoff",
					botId: scout.id,
					runId: "run-worker-1",
					role: "assistant",
					source: "handoff",
					workRef: "wf-worker-1",
					senderBotId: null,
					content: "Internal delegation result",
					createdAt: Date.now() + 1,
				},
			});
			expect(useBotHostStore.getState().unreadCounts[`bot:${scout.id}`] ?? 0).toBe(0);

			// 3. tool.started (local_bot_invoke) -> tool.ended with empty toolId "" still fades toolcall: pulse link cleanly!
			emitLocal({
				type: "tool.started",
				botId: chief.id,
				runId: "run-fg-1",
				toolId: "step-invoke-77",
				toolName: "local_bot_invoke",
				args: { bot_name: "Scout", task: "Check repo" },
				groupId: grp.id,
			});
			expect(
				useBotHostStore
					.getState()
					.crossCallLinks.some(l => l.id === "toolcall:step-invoke-77" && l.state === "active"),
			).toBe(true);

			emitLocal({
				type: "tool.ended",
				botId: chief.id,
				runId: "run-fg-1",
				toolId: "",
				toolName: "local_bot_invoke",
				ok: true,
				outputPreview: "done",
				groupId: grp.id,
			});
			expect(useBotHostStore.getState().crossCallLinks.find(l => l.id === "toolcall:step-invoke-77")?.state).toBe(
				"fading",
			);

			// 4. companion.call with ws://.../api/companion-bridge resolves to remote:h1 & deduplicates incoming:<id> vs <id>!
			emitLocal({
				type: "companion.call",
				callId: "incoming:inv-99",
				phase: "start",
				fromRemoteUrl: "ws://100.90.162.47:18780/api/companion-bridge",
				fromBotId: "remote-chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotId: scout.id,
				toBotName: "Scout",
				groupId: grp.id,
				at: Date.now(),
			});
			const incomingLink = useBotHostStore.getState().crossCallLinks.find(l => l.id === "incoming:inv-99");
			expect(incomingLink?.fromHostKey).toBe("remote:h1");
			// Authoritative bare invokeKey replaces incoming: alias cleanly without duplicate!
			emitLocal({
				type: "companion.call",
				callId: "inv-99",
				phase: "start",
				fromHostKey: "remote:h1",
				fromBotId: "remote-chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotId: scout.id,
				toBotName: "Scout",
				groupId: grp.id,
				at: Date.now(),
			});
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "incoming:inv-99")).toBe(false);
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.id === "inv-99")).toBe(true);

			// 5. group.deleted prunes crossCallLinks belonging to that groupId!
			emitLocal({ type: "group.deleted", groupId: grp.id });
			expect(useBotHostStore.getState().crossCallLinks.some(l => l.groupId === grp.id)).toBe(false);

			// 6. Inactive host upgrade failure does NOT pollute the active Local host's error banner!
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url === `${h2.baseUrl}/health`) {
					return new Response(JSON.stringify({ ok: true, bootId: "b1", capabilities: ["host-upgrade"] }), {
						status: 200,
					});
				}
				if (url === `${h2.baseUrl}/api/host/upgrade`) {
					return new Response(JSON.stringify({ ok: false, error: "Disk full on Berlin" }), { status: 200 });
				}
				return new Response("{}", { status: 404 });
			}) as unknown as typeof fetch;

			const upRes = await useBotHostStore.getState().upgradeRemoteHost("h2");
			expect(upRes.ok).toBe(false);
			expect(upRes.message).toContain("Disk full on Berlin");
			// Active connected host's error banner remains completely clean!
			expect(useBotHostStore.getState().error).toBeNull();
		} finally {
			globalThis.fetch = origFetch;
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("prevents HostSettingsModal render loop with inline onClose, preserves multi-peer companion status + per-peer disconnect, queues 2nd DM behind queued 1st DM, merges incoming/bare pulse aliases, and silences routineId:null failures", async () => {
		const h1 = makeHost("h1", "Tokyo Node", "http://100.90.162.47:18780");
		const h2 = makeHost("h2", "Berlin Node", "http://100.109.33.119:18780");
		const chief = makeBot("local-chief", "Chief", true);
		const scout = makeBot("local-scout", "Scout");

		// 1. P0-1: Unmemoized parent inline onClose + loadSavedRemoteHosts setting savedRemoteHosts MUST NOT loop!
		const loadSavedRemoteHosts = vi.fn(async () => {
			useBotHostStore.setState({ savedRemoteHosts: [h1, h2] });
			return [h1, h2];
		});
		const disconnectCompanionBridge = vi.fn(async () => undefined);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			savedRemoteHosts: [h1],
			companionLocalStatus: {
				connected: true,
				remoteUrl: h1.baseUrl,
				nodeId: "mac-1",
				lastSyncAt: null,
				error: null,
				peers: [
					{ remoteUrl: h1.baseUrl, connected: true, lastSyncAt: null, error: null },
					{ remoteUrl: h2.baseUrl, connected: false, lastSyncAt: null, error: "Network unreachable" },
				],
			},
			loadSavedRemoteHosts,
			disconnectCompanionBridge,
			loadCompanionNodes: vi.fn(async () => []),
		});

		await mount(<UnmemoizedHostSettingsParent />);
		await act(async () => {
			await new Promise(r => setTimeout(r, 30));
		});
		expect(loadSavedRemoteHosts).toHaveBeenCalledTimes(1);

		// 2. P1-6 & Round-3 P2-4: Multi-peer Companion Bridge renders both friendly peer rows, inline peer error detail, & per-peer Disconnect!
		expect(document.querySelector("[data-companion-peer-list]")).not.toBeNull();
		expect(document.body.textContent).toContain("Tokyo Node");
		expect(document.body.textContent).toContain("Berlin Node");
		expect(document.querySelector(`[data-companion-peer-error="${h2.baseUrl}"]`)?.textContent).toContain(
			"Network unreachable",
		);
		const disconnectH2Btn = document.querySelector<HTMLButtonElement>(
			`[data-companion-peer-disconnect="${h2.baseUrl}"]`,
		);
		expect(disconnectH2Btn).not.toBeNull();
		await act(async () => {
			disconnectH2Btn?.click();
		});
		expect(disconnectCompanionBridge).toHaveBeenCalledWith(h2.baseUrl);

		// 3. P0-2 + P1-7 + P2 alias merge via real store actions (first disconnect() to prove ensureLocalSubscription re-attaches!)
		useBotHostStore.getState().disconnect();
		const origWindow = (globalThis as Record<string, unknown>).window;
		const listeners: Array<(ev: unknown) => void> = [];
		const sendMessageIpc = vi.fn(async () => undefined);
		(globalThis as Record<string, unknown>).window = {
			omp: {
				bots: {
					bootstrap: vi.fn(async () => ({
						bots: [chief, scout],
						routines: [],
						runs: [],
						approvals: [],
						audit: [],
						groups: [],
						groupMessages: [],
						groupSessions: [],
						toolSteps: [],
						delegations: [],
						computers: {},
						targetSummaries: {},
					})),
					onEvent: vi.fn((cb: (ev: unknown) => void) => {
						listeners.push(cb);
						return () => {
							const idx = listeners.indexOf(cb);
							if (idx >= 0) listeners.splice(idx, 1);
						};
					}),
					getCompanionStatus: vi.fn(async () => ({
						connected: true,
						remoteUrl: h1.baseUrl,
						nodeId: "mac-1",
						lastSyncAt: null,
						error: null,
						peers: [
							{ remoteUrl: h1.baseUrl, connected: true, lastSyncAt: null, error: null },
							{ remoteUrl: h2.baseUrl, connected: true, lastSyncAt: null, error: null },
						],
					})),
					sendMessage: sendMessageIpc,
					listMessages: vi.fn(async () => []),
					markRead: vi.fn(async () => undefined),
				},
			},
		};
		try {
			// P0-2: refreshCompanionLocalStatus preserves peers[] through unwrapCompanionLocalStatus!
			const refreshed = await useBotHostStore.getState().refreshCompanionLocalStatus();
			expect(refreshed?.peers).toHaveLength(2);

			// P1-7: sendMessage behind a QUEUED foreground DM sets optimisticQueuedIds immediately!
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				bots: [chief, scout],
				runs: [
					{
						id: "run-queued-1",
						botId: chief.id,
						routineId: null,
						trigger: "message",
						state: "queued",
						createdAt: 1000,
						startedAt: null,
						endedAt: null,
						error: null,
					},
				],
				optimisticQueuedIds: {},
				messages: { [chief.id]: [] },
			});
			await useBotHostStore.getState().sendMessage(chief.id, "Second follow-up while first is queued");
			expect(Object.keys(useBotHostStore.getState().optimisticQueuedIds)).toHaveLength(1);

			// P2: incoming: arrived AFTER bare start enriches missing toBotId; bare end fades incoming:-only link!
			await useBotHostStore.getState().switchHostMode("local");
			useBotHostStore.setState({ savedRemoteHosts: [h1, h2], bots: [chief, scout] });
			const emitLocal = (ev: unknown) => {
				for (const fn of [...listeners]) fn(ev);
			};
			emitLocal({
				type: "companion.call",
				callId: "inv-merge-1",
				phase: "start",
				fromHostKey: "remote:h1",
				fromBotId: "remote-chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotName: "Scout",
				at: Date.now(),
			});
			emitLocal({
				type: "companion.call",
				callId: "incoming:inv-merge-1",
				phase: "start",
				fromRemoteUrl: h1.baseUrl,
				fromBotId: "remote-chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotId: scout.id,
				toBotName: "Scout",
				at: Date.now(),
			});
			const mergedLink = useBotHostStore.getState().crossCallLinks.find(l => l.id === "inv-merge-1");
			expect(mergedLink?.toBotId).toBe(scout.id);

			emitLocal({
				type: "companion.call",
				callId: "incoming:inv-only-2",
				phase: "start",
				fromRemoteUrl: h1.baseUrl,
				fromBotId: "remote-chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotId: scout.id,
				toBotName: "Scout",
				at: Date.now(),
			});
			emitLocal({
				type: "companion.call",
				callId: "inv-only-2",
				phase: "end",
				fromHostKey: "remote:h1",
				fromBotId: "remote-chief",
				toHostKey: "local",
				at: Date.now(),
			});
			expect(useBotHostStore.getState().crossCallLinks.find(l => l.id === "incoming:inv-only-2")?.state).toBe(
				"fading",
			);

			// P1-5: check_back/file_watch/webhook failure (trigger: "routine", routineId: null) stays silent,
			// while custom user routine failure still surfaces!
			expect(
				isSilentBackgroundFailureRun({
					trigger: "routine",
					routineId: null,
					groupId: null,
				}),
			).toBe(true);
			expect(
				isSilentBackgroundFailureRun({ trigger: "routine", routineId: "custom-daily", groupId: null }, [
					{ id: "custom-daily", track: "custom", suppressNoop: false, targetGroupId: null },
				]),
			).toBe(false);

			// Round-3 P1-1: countGroupUnreadMessages excludes silent background group messages & silent concluded sessions!
			const silentBgRun: BotRun = {
				id: "run-silent-grp-origin",
				botId: chief.id,
				routineId: "track:proactive_exec",
				trigger: "routine",
				state: "succeeded",
				createdAt: 1000,
				startedAt: 1000,
				endedAt: 1500,
				error: null,
			};
			expect(
				countGroupUnreadMessages(
					[
						{
							id: "gm-silent-1",
							groupId: "g-1",
							runId: silentBgRun.id,
							senderKind: "bot",
							senderBotId: chief.id,
							content: "Silent routine update",
							mentions: [],
							intent: "visible",
							createdAt: 2000,
						},
						{
							id: "gm-silent-comp",
							groupId: "g-1",
							runId: null,
							senderKind: "bot",
							senderBotId: null,
							companionLabel: "Mac · Scout",
							sessionId: "gs-silent-concluded",
							content: "Silent companion input",
							mentions: [],
							intent: "visible",
							createdAt: 2100,
						},
					],
					500,
					{
						groupId: "g-1",
						runs: [silentBgRun],
						routines: [],
						groupSessions: [
							{
								id: "gs-silent-concluded",
								groupId: "g-1",
								groupName: "Ops",
								initiatedByBotId: chief.id,
								originRunId: silentBgRun.id,
								topic: "Silent T3 huddle",
								status: "concluded",
								currentRound: 1,
								maxRounds: 1,
								participantIds: [chief.id],
								activeSpeakerIds: [],
								passedByRound: {},
								conclusionSummary: "Done quietly",
								humanIntervened: false,
								startedAt: 1900,
								endedAt: 2200,
							},
						],
					},
				),
			).toBe(0);
		} finally {
			useBotHostStore.getState().disconnect();
			(globalThis as Record<string, unknown>).window = origWindow;
		}
	});

	it("P1-8/P2-13/P0-2: prevents Depth-1 card slicing across Depth-0 cards, separates overlapping cross & intra spines, deduplicates shared target dots, and emits zero var(--omp-bg) strokes", async () => {
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
			this: HTMLElement,
		) {
			const mk = (left: number, top: number, height: number): DOMRect =>
				({
					left,
					top,
					right: left + 220,
					bottom: top + height,
					width: 220,
					height,
					x: left,
					y: top,
					toJSON: () => ({}),
				}) as DOMRect;
			if (this.hasAttribute("data-depth-harness")) return mk(0, 0, 500);
			const botAnchor = this.getAttribute("data-bot-anchor");
			if (botAnchor === "local:chief") return mk(26, 20, 40);
			if (botAnchor === "local:sub-a") return mk(42, 80, 40);
			if (botAnchor === "local:ops") return mk(26, 140, 40);
			if (botAnchor === "local:sub-b") return mk(42, 200, 40);
			const hostAnchor = this.getAttribute("data-host-anchor");
			if (hostAnchor === "remote:h1") return mk(10, 300, 36);
			return mk(0, 0, 0);
		});

		const depth0CardLeft = 26;
		const links: BotCrossCallLink[] = [
			// Depth-1 sibling call spanning across intervening Depth-0 `local:ops` (left=26)
			{
				id: "intra-depth1-siblings",
				fromHostKey: "local",
				fromBotId: "sub-a",
				fromBotName: "SubA",
				toHostKey: "local",
				toBotId: "sub-b",
				toBotName: "SubB",
				crossMachine: false,
				state: "active",
				startedAt: 1,
			},
			// Simultaneous intra-host Depth-0 call overlapping the same vertical span
			{
				id: "intra-depth0-chief-ops",
				fromHostKey: "local",
				fromBotId: "chief",
				fromBotName: "Chief",
				toHostKey: "local",
				toBotId: "ops",
				toBotName: "Ops",
				crossMachine: false,
				state: "active",
				startedAt: 2,
			},
			// Overlapping cross-machine calls from local:chief -> collapsed remote:h1 (fading + active onto same host header!)
			{
				id: "cross-dup-fading",
				fromHostKey: "local",
				fromBotId: "chief",
				fromBotName: "Chief",
				toHostKey: "remote:h1",
				toBotId: "remote-a",
				toBotName: "RemoteA",
				crossMachine: true,
				state: "fading",
				startedAt: 3,
			},
			{
				id: "cross-dup-active",
				fromHostKey: "local",
				fromBotId: "chief",
				fromBotName: "Chief",
				toHostKey: "remote:h1",
				toBotId: "remote-b",
				toBotName: "RemoteB",
				crossMachine: true,
				state: "active",
				startedAt: 4,
			},
			// Second distinct overlapping cross-machine caller
			{
				id: "cross-second-caller",
				fromHostKey: "local",
				fromBotId: "ops",
				fromBotName: "Ops",
				toHostKey: "remote:h1",
				toBotId: "remote-c",
				toBotName: "RemoteC",
				crossMachine: true,
				state: "active",
				startedAt: 5,
			},
		];

		try {
			await mount(<DepthAndCollisionHarness links={links} />);

			// (a) Depth-1 sibling call across intervening Depth-0 card keeps spineX < depth0CardLeft - 4 (never slices Depth-0 card!)
			const depth1Bus = document.querySelector<SVGGElement>('[data-bus-group="intra:local:sub-a"]');
			const depth0Bus = document.querySelector<SVGGElement>('[data-bus-group="intra:local:chief"]');
			expect(depth1Bus).not.toBeNull();
			expect(depth0Bus).not.toBeNull();
			const depth1SpineX = Number(depth1Bus?.getAttribute("data-bus-spine-x"));
			const depth0SpineX = Number(depth0Bus?.getAttribute("data-bus-spine-x"));
			expect(depth1SpineX).toBeLessThan(depth0CardLeft - 4);
			expect(depth0SpineX).toBeLessThan(depth0CardLeft - 4);
			expect(depth1SpineX).not.toBe(depth0SpineX);

			// (b) Simultaneous overlapping cross-machine + intra-host calls maintain distinct non-overlapping spineX!
			const crossBus1 = document.querySelector<SVGGElement>('[data-bus-group="cross:local:chief"]');
			const crossBus2 = document.querySelector<SVGGElement>('[data-bus-group="cross:local:ops"]');
			expect(crossBus1).not.toBeNull();
			expect(crossBus2).not.toBeNull();
			const crossSpine1 = Number(crossBus1?.getAttribute("data-bus-spine-x"));
			const crossSpine2 = Number(crossBus2?.getAttribute("data-bus-spine-x"));
			expect(crossSpine1).not.toBe(crossSpine2);
			const maxCrossSpine = Math.max(crossSpine1, crossSpine2);
			expect(Math.min(depth1SpineX, depth0SpineX)).toBeGreaterThanOrEqual(maxCrossSpine + 3.5);
			expect(new Set([crossSpine1, crossSpine2, depth0SpineX, depth1SpineX]).size).toBe(4);

			// Duplicate target (x2, y2) onto collapsed remote:h1 renders BOTH <g data-call-link-id> branches
			// while deduplicating the target dot + ripple ring onto the active branch only!
			const dupFading = document.querySelector<SVGGElement>('[data-call-link-id="cross-dup-fading"]');
			const dupActive = document.querySelector<SVGGElement>('[data-call-link-id="cross-dup-active"]');
			expect(dupFading).not.toBeNull();
			expect(dupActive).not.toBeNull();
			expect(dupFading?.querySelectorAll("circle").length).toBe(0);
			expect(dupActive?.querySelectorAll("circle").length).toBe(2); // 1 target dot + 1 active ripple ring

			// (c) Zero undefined var(--omp-bg) strokes anywhere in the overlay!
			const overlay = document.querySelector("[data-bot-call-pulse-overlay]");
			expect(overlay).not.toBeNull();
			const allCircles = Array.from(overlay?.querySelectorAll("circle") ?? []);
			expect(allCircles.length).toBeGreaterThan(0);
			for (const circle of allCircles) {
				expect(circle.getAttribute("stroke")).not.toBe("var(--omp-bg)");
			}
		} finally {
			rectSpy.mockRestore();
		}
	});

	it("P1-3: BotActivityPanel retries failed branch-thread runs using threadMessages and preserves explicit threadId", async () => {
		const chief = makeBot("b1", "Chief", true);
		const sendMessage = vi.fn(async () => undefined);
		const branchRun: BotRun = {
			id: "run-branch-fail",
			botId: chief.id,
			threadId: "thread-branch-42",
			routineId: null,
			trigger: "message",
			state: "failed",
			createdAt: 2000,
			startedAt: 2000,
			endedAt: 2500,
			error: "Upstream timeout",
		};
		const mainRun: BotRun = {
			id: "run-main-fail",
			botId: chief.id,
			threadId: null,
			routineId: null,
			trigger: "message",
			state: "failed",
			createdAt: 1000,
			startedAt: 1000,
			endedAt: 1500,
			error: "Main timeout",
		};

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [chief],
			runs: [branchRun, mainRun],
			activeThreadIdByBot: { [chief.id]: "thread-other-99" },
			messages: {
				[chief.id]: [
					{
						id: "m-main-1",
						botId: chief.id,
						runId: mainRun.id,
						role: "user",
						content: "Main channel question",
						createdAt: 999,
					},
				],
			},
			threadMessages: {
				"thread-branch-42": [
					{
						id: "m-branch-1",
						botId: chief.id,
						threadId: "thread-branch-42",
						runId: branchRun.id,
						role: "user",
						content: "Branch thread question",
						createdAt: 1999,
					},
				],
			},
			sendMessage,
		});

		await mount(<BotActivityPanel botId={chief.id} initialTab="runs" />);

		const retryButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter(
			btn =>
				btn.getAttribute("aria-label")?.toLowerCase().includes("retry") ||
				btn.title.toLowerCase().includes("retry"),
		);
		expect(retryButtons).toHaveLength(2);

		await act(async () => {
			retryButtons[0]?.click();
		});
		await act(async () => {
			retryButtons[1]?.click();
		});

		expect(sendMessage).toHaveBeenNthCalledWith(1, chief.id, "Branch thread question", undefined, "thread-branch-42");
		expect(sendMessage).toHaveBeenNthCalledWith(2, chief.id, "Main channel question", undefined, null);
	});

	it("P1-7/P2-8: BotSettingsPanel excludes selected models from fallback picker, prunes fallbackModels on external model sync, and labels reorder/remove buttons with modelId", async () => {
		const initialBot: BotProfile = {
			...makeBot("b-cfg", "ConfigBot"),
			model: "anthropic/claude-sonnet-4-5",
			fallbackModels: ["openai/gpt-5", "google/gemini-2.5-pro"],
		};
		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			bots: [initialBot],
			remoteModelsLoaded: true,
			remoteModels: [
				{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
				{ provider: "openai", id: "gpt-5", name: "GPT-5" },
				{ provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
				{ provider: "xai", id: "grok-4", name: "Grok 4" },
			],
			loadRemoteModels: vi.fn(async () => []),
		});

		await mount(<BotSettingsPanel activeBot={initialBot} activeGroup={null} />);

		// Reorder & remove buttons include modelId in aria-label and focus-visible ring classes
		const firstRow = document.querySelector<HTMLElement>('[data-bot-fallback-item="openai/gpt-5"]');
		expect(firstRow).not.toBeNull();
		const rowButtons = Array.from(firstRow?.querySelectorAll<HTMLButtonElement>("button") ?? []);
		expect(rowButtons.length).toBe(3);
		for (const btn of rowButtons) {
			expect(btn.getAttribute("aria-label")).toContain("openai/gpt-5");
			expect(btn.className).toContain("focus-visible:ring-2");
		}

		// Opening the add-fallback dropdown excludes primary & already-chosen fallbacks while showing remaining models
		const addFallbackTrigger = document.querySelector<HTMLButtonElement>("[data-bot-add-fallback-model]");
		expect(addFallbackTrigger).not.toBeNull();
		await act(async () => {
			addFallbackTrigger?.click();
		});
		const optionTexts = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map(
			el => el.textContent ?? "",
		);
		expect(optionTexts.some(t => t.includes("xai/grok-4"))).toBe(true);
		expect(optionTexts.some(t => t.includes("anthropic/claude-sonnet-4-5"))).toBe(false);
		expect(optionTexts.some(t => t.includes("openai/gpt-5"))).toBe(false);
		expect(optionTexts.some(t => t.includes("google/gemini-2.5-pro"))).toBe(false);

		// Make an unrelated dirty edit (name) and then receive an external activeBot.model update -> "openai/gpt-5"
		const nameInput = document.querySelector<HTMLInputElement>("input");
		expect(nameInput).not.toBeNull();
		const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nameInput!), "value");
		desc?.set?.call(nameInput, "ConfigBot Renamed");
		const inputRec = nameInput as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(inputRec).find(k => k.startsWith("__reactProps$"));
		const inputProps = propsKey ? (inputRec[propsKey] as { onChange?: (ev: object) => void } | undefined) : undefined;
		await act(async () => {
			inputProps?.onChange?.({ target: nameInput, currentTarget: nameInput });
		});

		// External sync updates model to "openai/gpt-5" (keeping dirty name) -> fallback list must prune "openai/gpt-5"!
		const externallyUpdatedBot: BotProfile = {
			...initialBot,
			model: "openai/gpt-5",
		};
		await mount(<BotSettingsPanel activeBot={externallyUpdatedBot} activeGroup={null} />);

		expect(document.querySelector('[data-bot-fallback-item="openai/gpt-5"]')).toBeNull();
		expect(document.querySelector('[data-bot-fallback-item="google/gemini-2.5-pro"]')).not.toBeNull();
	});
});

function DepthAndCollisionHarness({ links }: { links: readonly BotCrossCallLink[] }) {
	const ref = useRef<HTMLDivElement>(null);
	return (
		<div ref={ref} data-depth-harness="" className="relative">
			<BotCallPulseOverlay containerRef={ref} links={links} layoutVersion="v1" />
			<section data-host-node="local">
				<div data-bot-anchor="local:chief">Chief</div>
				<div data-bot-anchor="local:sub-a">SubA</div>
				<div data-bot-anchor="local:ops">Ops</div>
				<div data-bot-anchor="local:sub-b">SubB</div>
			</section>
			<section data-host-node="remote:h1">
				<div data-host-anchor="remote:h1">Remote Host</div>
			</section>
		</div>
	);
}

function UnmemoizedHostSettingsParent() {
	const hosts = useBotHostStore(s => s.savedRemoteHosts);
	return <HostSettingsModal open initialIntent="overview" onClose={() => void hosts.length} />;
}
