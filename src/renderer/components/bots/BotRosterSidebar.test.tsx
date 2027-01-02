import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotBriefing, BotGroup, BotProfile, BotRoutineProposal, BotRun } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotRosterSidebar } from "./BotRosterSidebar";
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
globals.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);

const initialBotState = useBotHostStore.getState();
const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
let container: HTMLDivElement;
let root: Root | null = null;

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	const now = Date.now();
	return {
		id: "bot-1",
		name: "Alpha",
		avatar: "AL",
		instructions: "",
		model: "fixture/model",
		engine: "omp",
		status: "ready",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeGroup(overrides: Partial<BotGroup> = {}): BotGroup {
	const now = Date.now();
	return {
		id: "grp-1",
		name: "Ops Room",
		notice: "Deployments",
		memberIds: ["bot-1"],
		adminBotId: "bot-1",
		mode: "admin",
		workDir: null,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeRun(overrides: Partial<BotRun> = {}): BotRun {
	const now = Date.now();
	return {
		id: "run-1",
		botId: "bot-1",
		routineId: null,
		trigger: "message",
		state: "running",
		createdAt: now,
		startedAt: now,
		endedAt: null,
		error: null,
		...overrides,
	};
}

async function mount(element: ReactElement): Promise<void> {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function click(element: Element | null): Promise<void> {
	if (!element) throw new Error("Expected clickable element");
	await act(async () => element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
}

async function typeInto(element: HTMLInputElement | null, value: string): Promise<void> {
	if (!element) throw new Error("Expected input element");
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

function getReactKeyDown(element: Element): ((event: object) => void) | undefined {
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	return propsKey ? (record[propsKey] as { onKeyDown?: (event: object) => void } | undefined)?.onKeyDown : undefined;
}

afterEach(async () => {
	vi.useRealTimers();
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	vi.restoreAllMocks();
	if (originalInnerWidth) Object.defineProperty(window, "innerWidth", originalInnerWidth);
	else Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
});

describe("BotRosterSidebar", () => {
	it("highlights fallback activeBot when activeTarget is null and ignores group runs for DM working state", async () => {
		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true });
		const worker = makeBot({ id: "bot-2", name: "Forge", role: "Engineer" });
		const group = makeGroup({ id: "grp-1", name: "Build Room", memberIds: ["chief-1", "bot-2"] });

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [chief, worker],
			groups: [group],
			activeTarget: null,
			activeBotId: worker.id,
			runs: [makeRun({ id: "gr-1", botId: worker.id, groupId: group.id, state: "running" })],
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		const selectedRows = [...document.querySelectorAll('button[aria-current="page"]')];
		expect(selectedRows).toHaveLength(1);
		expect(selectedRows[0]?.textContent).toContain("Forge");

		// Forge's DM row must NOT show "Thinking…" because the running run belongs to grp-1.
		expect(selectedRows[0]?.textContent).not.toContain("Thinking…");
		expect(selectedRows[0]?.textContent).toContain("Engineer");

		// Group row DOES show "Thinking…".
		const groupRow = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Build Room"));
		expect(groupRow?.textContent).toContain("Thinking…");
	});

	it("sorts sub-bots with pending routine proposals ahead of idle/unread sub-bots", async () => {
		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true });
		const unreadBot = makeBot({ id: "bot-unread", name: "UnreadBot", updatedAt: 200 });
		const proposalBot = makeBot({ id: "bot-prop", name: "ProposalBot", updatedAt: 100 });
		const proposal: BotRoutineProposal = {
			id: "prop-1",
			botId: proposalBot.id,
			runId: "r1",
			action: "create",
			routineId: null,
			name: "Daily digest",
			prompt: "Summarize",
			schedule: { kind: "interval", everyMs: 60_000, anchor: 1 },
			enabled: true,
			expectedUpdatedAt: null,
			state: "pending",
			createdAt: 100,
			resolvedAt: null,
			resultRoutineId: null,
			error: null,
		};

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [chief, unreadBot, proposalBot],
			unreadCounts: { "bot:bot-unread": 3 },
			routineProposals: [proposal],
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		const rowTexts = [...document.querySelectorAll("aside button")]
			.map(b => b.textContent ?? "")
			.filter(text => text.includes("ProposalBot") || text.includes("UnreadBot"));
		expect(rowTexts[0]).toContain("ProposalBot");
		expect(rowTexts[1]).toContain("UnreadBot");
	});

	it("clears search on Escape without leaking to window handlers and ignores hidden query when collapsed", async () => {
		const alpha = makeBot({ id: "bot-1", name: "Alpha" });
		const beta = makeBot({ id: "bot-2", name: "Beta" });
		const searchMessages = vi.fn(async () => []);

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [alpha, beta],
			searchMessages,
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		const searchInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]");
		expect(searchInput).not.toBeNull();
		await typeInto(searchInput, "Alpha");
		expect(document.body.textContent).toContain("Alpha");
		expect(document.body.textContent).not.toContain("Beta");

		// Collapsing must show ALL bots in the compact icon rail (not invisibly filtered by hidden query).
		const collapseBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Collapse roster"]');
		await click(collapseBtn);
		expect(document.querySelector('button[aria-label="Alpha"]')).not.toBeNull();
		expect(document.querySelector('button[aria-label="Beta"]')).not.toBeNull();

		// Expanding restores search input; Escape clears query and stops propagation.
		const expandBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Expand roster"]');
		await click(expandBtn);
		const restoredInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]")!;
		expect(restoredInput.value).toBe("Alpha");

		const preventDefault = vi.fn();
		const stopPropagation = vi.fn();
		await act(async () => {
			getReactKeyDown(restoredInput)?.({
				key: "Escape",
				nativeEvent: { key: "Escape", isComposing: false },
				preventDefault,
				stopPropagation,
			});
		});
		expect(preventDefault).toHaveBeenCalled();
		expect(stopPropagation).toHaveBeenCalled();
		expect(restoredInput.value).toBe("");
		expect(document.body.textContent).toContain("Beta");
	});

	it("clears stale message search hits immediately upon host switch", async () => {
		vi.useFakeTimers();
		const bot = makeBot({ id: "bot-1", name: "Chief" });
		const searchMessages = vi.fn(async () => [
			{
				targetKind: "bot" as const,
				targetId: "bot-1",
				messageId: "m-1",
				runId: "r-1",
				senderName: "Chief",
				senderBotId: "bot-1",
				snippet: "Host A secret hit",
				createdAt: Date.now(),
			},
		]);

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "https://host-a.example", token: "tok-a" },
			connectionState: "connected",
			connected: true,
			bots: [bot],
			searchMessages,
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		const searchInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]");
		await typeInto(searchInput, "secret");
		await act(async () => {
			vi.advanceTimersByTime(200);
			await Promise.resolve();
		});
		expect(document.body.textContent).toContain("Host A secret hit");

		// Switch host: stale hits must vanish immediately (even before the 180ms debounce completes).
		const nextSearch = vi.fn(async () => []);
		await act(async () => {
			useBotHostStore.setState({
				connection: { baseUrl: "https://host-b.example", token: "tok-b" },
				searchMessages: nextSearch,
			});
		});
		expect(document.body.textContent).not.toContain("Host A secret hit");
	});

	it("disables create controls when remote host is disconnected and disables New Group when there are 0 bots", async () => {
		const onOpenSettings = vi.fn();
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connectionState: "disconnected",
			connected: false,
			error: "Host unreachable",
			bots: [],
			groups: [],
		});

		await mount(
			<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={onOpenSettings} />,
		);

		const newBotBtn = document.querySelector<HTMLButtonElement>('button[aria-label="New Bot"]');
		const newGroupBtn = document.querySelector<HTMLButtonElement>('button[aria-label="New Group"]');
		expect(newBotBtn?.disabled).toBe(true);
		expect(newGroupBtn?.disabled).toBe(true);

		// Empty state offers Host Settings instead of a broken Create Bot button.
		const settingsCta = [...document.querySelectorAll<HTMLButtonElement>("aside button")].find(b =>
			b.textContent?.includes("Host & execution mode"),
		);
		expect(settingsCta).toBeDefined();
		await click(settingsCta ?? null);
		expect(onOpenSettings).toHaveBeenCalled();

		// Local mode with 0 bots: New Bot is enabled, New Group stays disabled until at least 1 bot exists.
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "local",
				connectionState: "connected",
				connected: true,
				error: null,
			});
		});
		expect(document.querySelector<HTMLButtonElement>('button[aria-label="New Bot"]')?.disabled).toBe(false);
		expect(document.querySelector<HTMLButtonElement>('button[aria-label="New Group"]')?.disabled).toBe(true);
	});

	it("does not clear messageHits or fire a spurious remote search when Bots workspace hides", async () => {
		vi.useFakeTimers();
		const bot = makeBot({ id: "bot-1", name: "Chief" });
		const searchMessages = vi.fn(async () => [
			{
				targetKind: "bot" as const,
				targetId: "bot-1",
				messageId: "m-1",
				runId: "r-1",
				senderName: "Chief",
				senderBotId: "bot-1",
				snippet: "Preserved remote hit",
				createdAt: Date.now(),
			},
		]);

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "https://host-a.example", token: "tok-a" },
			connectionState: "connected",
			connected: true,
			bots: [bot],
			searchMessages,
		});

		const renderWithActive = (active: boolean) => (
			<BotWorkspaceActiveContext.Provider value={active}>
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />
			</BotWorkspaceActiveContext.Provider>
		);

		await mount(renderWithActive(true));
		const searchInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]");
		await typeInto(searchInput, "preserved");
		await act(async () => {
			vi.advanceTimersByTime(200);
			await Promise.resolve();
		});
		expect(searchMessages).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Preserved remote hit");

		// Hiding Bots flips workspaceActive to false: must not clear messageHits or trigger another searchMessages call.
		await act(async () => {
			root?.render(<I18nProvider>{renderWithActive(false)}</I18nProvider>);
		});
		await act(async () => {
			vi.advanceTimersByTime(300);
			await Promise.resolve();
		});
		expect(searchMessages).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Preserved remote hit");
	});

	it("renders multi-machine tree with names, descriptions, subordinate bots, 1-click cross-machine jump, and inline meta editing", async () => {
		const localChief = makeBot({ id: "local-chief", name: "LocalChief", isMain: true });
		const prodChief = makeBot({ id: "prod-chief", name: "ProdChief", isMain: true });
		const prodScout = makeBot({ id: "prod-scout", name: "Scout", role: "Researcher" });
		const stagingBot = makeBot({ id: "stg-watch", name: "Watchtower", role: "Logs" });
		const selectHostTarget = vi.fn(async () => {});
		const updateSavedRemoteHost = vi.fn(async () => []);
		const loadAllHostRosters = vi.fn(async () => {});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "http://100.90.162.47:18780", token: "tok-prod" },
			connectionState: "connected",
			connected: true,
			bots: [prodChief, prodScout],
			groups: [],
			localHostProfile: { name: "Mac Studio", description: "Local coding & companion" },
			savedRemoteHosts: [
				{
					id: "host-prod",
					name: "Prod Node",
					description: "ClickHouse patrol & risk ops",
					baseUrl: "http://100.90.162.47:18780",
					lastConnectedAt: Date.now(),
				},
				{
					id: "host-stg",
					name: "Staging VPS",
					description: "Nightly QA box",
					baseUrl: "http://100.109.33.119:18780",
					lastConnectedAt: Date.now() - 1000,
				},
			],
			hostRostersByKey: {
				local: {
					hostKey: "local",
					status: "online",
					latencyMs: 0,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "local",
					capabilities: [],
					canSelfUpgrade: false,
					bots: [localChief],
					groups: [],
					loadedAt: Date.now(),
					error: null,
				},
				"remote:host-stg": {
					hostKey: "remote:host-stg",
					status: "online",
					latencyMs: 34,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [stagingBot],
					groups: [],
					loadedAt: Date.now(),
					error: null,
				},
			},
			selectHostTarget,
			updateSavedRemoteHost,
			loadAllHostRosters,
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		// All 3 machines with their friendly names, descriptions, and subordinate bots render together.
		expect(document.body.textContent).toContain("Mac Studio");
		expect(document.body.textContent).toContain("Local coding & companion");
		expect(document.body.textContent).toContain("LocalChief");
		expect(document.body.textContent).toContain("Prod Node");
		expect(document.body.textContent).toContain("ClickHouse patrol & risk ops");
		expect(document.body.textContent).toContain("ProdChief");
		expect(document.body.textContent).toContain("Staging VPS");
		expect(document.body.textContent).toContain("Nightly QA box");
		expect(document.body.textContent).toContain("Watchtower");

		// Clicking Watchtower under inactive Staging VPS triggers 1-click cross-machine jump.
		const watchtowerBtn = [...document.querySelectorAll<HTMLButtonElement>("aside button")].find(b =>
			b.textContent?.includes("Watchtower"),
		);
		expect(watchtowerBtn).toBeDefined();
		await click(watchtowerBtn ?? null);
		expect(selectHostTarget).toHaveBeenCalledWith("remote:host-stg", { kind: "bot", id: "stg-watch" });

		// Inline HostActionMenu edits remote host name & description right next to the host header.
		const menuTrigger = document.querySelector<HTMLButtonElement>(
			'button[data-host-menu-trigger="remote:host-prod"]',
		);
		expect(menuTrigger).not.toBeNull();
		await click(menuTrigger);
		const editMetaBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-host-menu-popover] button")].find(b =>
			b.textContent?.includes("Edit name & description"),
		);
		expect(editMetaBtn).toBeDefined();
		await click(editMetaBtn ?? null);

		const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Machine name"]');
		const descInput = document.querySelector<HTMLInputElement>('input[aria-label="Description"]');
		expect(nameInput).not.toBeNull();
		expect(descInput).not.toBeNull();
		await typeInto(nameInput, "Prod Primary");
		await typeInto(descInput, "Core billing & ops");

		const metaForm = document.querySelector<HTMLFormElement>("[data-host-menu-popover] form");
		expect(metaForm).not.toBeNull();
		await act(async () => {
			metaForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateSavedRemoteHost).toHaveBeenCalledWith("host-prod", {
			name: "Prod Primary",
			description: "Core billing & ops",
		});
	});

	it("renders SVG cross-machine pulse tether between Machine A's bot and Machine B's bot, and hides Thinking for silent background runs", async () => {
		const prodChief = makeBot({ id: "prod-chief", name: "Chief", isMain: true, role: "Orchestrator" });
		const localBuilder = makeBot({ id: "local-builder", name: "Builder", role: "Xcode" });
		const loadAllHostRosters = vi.fn(async () => {});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "http://100.90.162.47:18780", token: "tok-prod" },
			connectionState: "connected",
			connected: true,
			bots: [prodChief],
			routines: [
				{
					id: "rtn-evo",
					botId: prodChief.id,
					name: "T4 Weekly Evolution",
					prompt: "Self-evolve",
					track: "weekly_evolution",
					schedule: { kind: "interval", everyMs: 60_000, anchor: 1 },
					enabled: true,
					createdAt: 1,
					updatedAt: 1,
					nextRunAt: null,
				},
			],
			runs: [
				makeRun({
					id: "run-bg-evo",
					botId: prodChief.id,
					routineId: "rtn-evo",
					trigger: "routine",
					state: "running",
				}),
			],
			savedRemoteHosts: [
				{
					id: "host-prod",
					name: "Prod Node",
					baseUrl: "http://100.90.162.47:18780",
					lastConnectedAt: Date.now(),
				},
			],
			hostRostersByKey: {
				local: {
					hostKey: "local",
					status: "online",
					latencyMs: 0,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "local",
					capabilities: [],
					canSelfUpgrade: false,
					bots: [localBuilder],
					groups: [],
					loadedAt: Date.now(),
					error: null,
				},
			},
			crossCallLinks: [
				{
					id: "call-1",
					fromHostKey: "remote:host-prod",
					fromBotId: "prod-chief",
					fromBotName: "Chief",
					toHostKey: "local",
					toBotId: null,
					toBotName: "Builder",
					crossMachine: true,
					label: "Check local build",
					state: "active",
					startedAt: Date.now(),
				},
			],
			loadAllHostRosters,
		});

		// Provide deterministic non-zero bounding rects so BotCallPulseOverlay measures real arc coordinates in linkedom.
		const proto = Element.prototype as { getBoundingClientRect: () => DOMRect };
		const origRect = proto.getBoundingClientRect;
		proto.getBoundingClientRect = function mockRect(this: Element): DOMRect {
			const anchor = this.getAttribute?.("data-bot-anchor");
			if (anchor === "remote:host-prod:prod-chief") {
				return {
					top: 140,
					bottom: 180,
					left: 10,
					right: 240,
					width: 230,
					height: 40,
					x: 10,
					y: 140,
					toJSON: () => ({}),
				};
			}
			if (anchor === "local:local-builder") {
				return {
					top: 60,
					bottom: 92,
					left: 10,
					right: 240,
					width: 230,
					height: 32,
					x: 10,
					y: 60,
					toJSON: () => ({}),
				};
			}
			return { top: 0, bottom: 300, left: 0, right: 260, width: 260, height: 300, x: 0, y: 0, toJSON: () => ({}) };
		};

		try {
			await mount(
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
			);

			// Silent T4 evolution run must NOT mark Chief as "Thinking…" in the foreground roster row.
			const chiefRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-prod:prod-chief"]');
			expect(chiefRow?.textContent).not.toContain("Thinking…");
			expect(chiefRow?.textContent).toContain("Orchestrator");

			// Cross-machine SVG pulse overlay renders the luminous Bézier arc connecting Prod Chief -> Local Builder.
			const overlay = document.querySelector("[data-bot-call-pulse-overlay]");
			expect(overlay).not.toBeNull();
			const arcGroup = overlay?.querySelector('[data-call-link-id="call-1"]');
			expect(arcGroup?.getAttribute("data-cross-machine")).toBe("true");
			expect(arcGroup?.querySelectorAll("path").length).toBe(2);
			expect(overlay?.querySelectorAll("[data-bus-trunk]").length).toBe(1);
		} finally {
			proto.getBoundingClientRect = origRect;
		}
	});

	it("handles active-machine search, renamed Chief pulse anchors, offline cached-bot retry banner, and silent group runs", async () => {
		const renamedLocalChief = makeBot({ id: "local-boss", name: "Boss", isMain: true });
		const prodChief = makeBot({ id: "prod-chief", name: "ProdChief", isMain: true });
		const prodGroup = makeGroup({ id: "grp-silent", name: "Ops Room", memberIds: [prodChief.id] });
		const stgBot = makeBot({ id: "stg-bot", name: "StagingRunner", role: "QA" });
		const loadAllHostRosters = vi.fn(async () => {});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "http://100.90.162.47:18780", token: "tok-prod" },
			connectionState: "connected",
			connected: true,
			bots: [prodChief],
			groups: [prodGroup],
			routines: [
				{
					id: "rtn-grp-hb",
					botId: prodChief.id,
					name: "Silent group check",
					prompt: "Check quietly",
					mode: "heartbeat",
					suppressNoop: true,
					targetGroupId: prodGroup.id,
					schedule: { kind: "interval", everyMs: 60_000, anchor: 1 },
					enabled: true,
					createdAt: 1,
					updatedAt: 1,
					nextRunAt: null,
				},
			],
			runs: [
				makeRun({
					id: "run-grp-silent",
					botId: prodChief.id,
					groupId: prodGroup.id,
					routineId: "rtn-grp-hb",
					trigger: "routine",
					state: "running",
				}),
			],
			savedRemoteHosts: [
				{
					id: "host-prod",
					name: "Prod Primary",
					description: "Core cluster",
					baseUrl: "http://100.90.162.47:18780",
					lastConnectedAt: Date.now(),
				},
				{
					id: "host-stg",
					name: "Staging Box",
					baseUrl: "http://100.109.33.119:18780",
					lastConnectedAt: Date.now() - 1000,
				},
			],
			hostRostersByKey: {
				local: {
					hostKey: "local",
					status: "online",
					latencyMs: 0,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "local",
					capabilities: [],
					canSelfUpgrade: false,
					bots: [renamedLocalChief],
					groups: [],
					loadedAt: Date.now(),
					error: null,
				},
				"remote:host-stg": {
					hostKey: "remote:host-stg",
					status: "offline",
					latencyMs: null,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: false,
					bots: [stgBot],
					groups: [],
					loadedAt: Date.now() - 60_000,
					error: "ECONNREFUSED",
				},
			},
			crossCallLinks: [
				{
					id: "call-renamed-chief",
					fromHostKey: "remote:host-prod",
					fromBotId: "prod-chief",
					toHostKey: "local",
					toBotId: null,
					toBotName: null,
					crossMachine: true,
					state: "active",
					startedAt: Date.now(),
				},
			],
			loadAllHostRosters,
		});

		const proto = Element.prototype as { getBoundingClientRect: () => DOMRect };
		const origRect = proto.getBoundingClientRect;
		proto.getBoundingClientRect = function mockRect(this: Element): DOMRect {
			const anchor = this.getAttribute?.("data-bot-anchor");
			const chiefAnchor = this.getAttribute?.("data-bot-chief-anchor");
			if (anchor === "remote:host-prod:prod-chief") {
				return {
					top: 150,
					bottom: 186,
					left: 10,
					right: 240,
					width: 230,
					height: 36,
					x: 10,
					y: 150,
					toJSON: () => ({}),
				};
			}
			if (chiefAnchor === "local") {
				return {
					top: 55,
					bottom: 85,
					left: 10,
					right: 240,
					width: 230,
					height: 30,
					x: 10,
					y: 55,
					toJSON: () => ({}),
				};
			}
			return { top: 0, bottom: 300, left: 0, right: 260, width: 260, height: 300, x: 0, y: 0, toJSON: () => ({}) };
		};

		try {
			await mount(
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
			);

			// 1. Silent group routine must NOT show "Thinking…" on Ops Room row.
			const groupBtn = [...document.querySelectorAll("aside button")].find(b => b.textContent?.includes("Ops Room"));
			expect(groupBtn?.textContent).not.toContain("Thinking…");

			// 2. Offline inactive host with cached bots MUST display offline retry banner.
			expect(document.querySelector('[data-host-offline-banner="remote:host-stg"]')).not.toBeNull();
			expect(document.body.textContent).toContain("StagingRunner");

			// 3. Cross-machine pulse with null toBotName resolves renamed Local Chief ("Boss") via data-bot-chief-anchor.
			const arc = document.querySelector('[data-call-link-id="call-renamed-chief"]');
			expect(arc).not.toBeNull();
			expect(arc?.getAttribute("data-cross-machine")).toBe("true");

			// 4. Searching active machine name keeps its bots visible (no false empty state).
			const searchInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]");
			await typeInto(searchInput, "Core cluster");
			expect(document.body.textContent).toContain("ProdChief");
			expect(document.body.textContent).not.toContain("StagingRunner");

			// 5. Searching an inactive host's bot hides the unmatched active machine section cleanly.
			await typeInto(searchInput, "StagingRunner");
			expect(document.querySelector('[data-host-node="remote:host-prod"]')).toBeNull();
			expect(document.querySelector('[data-host-node="remote:host-stg"]')).not.toBeNull();
		} finally {
			proto.getBoundingClientRect = origRect;
		}
	});

	it("does not trigger a double loadAllHostRosters storm when savedRemoteHosts hydrates asynchronously mid-flight (P1-A)", async () => {
		const deferred = Promise.withResolvers<void>();
		const prevOmp = (window as unknown as { omp?: unknown }).omp;
		Object.defineProperty(window, "omp", {
			configurable: true,
			value: { botHost: { listSavedHosts: vi.fn(async () => []) } },
		});
		const loadAllHostRosters = vi.fn(async () => {
			// Simulate loadSavedRemoteHosts() updating savedRemoteHosts BEFORE loadAllHostRosters() finishes probing.
			useBotHostStore.setState({
				savedRemoteHosts: [
					{
						id: "host-async-1",
						name: "Async VPS",
						baseUrl: "http://100.90.162.47:18780",
						lastConnectedAt: 1,
					},
				],
			});
			await deferred.promise;
		});

		try {
			useBotHostStore.setState({
				...initialBotState,
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				savedRemoteHosts: [],
				loadAllHostRosters,
			});

			await mount(
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
			);
			expect(loadAllHostRosters).toHaveBeenCalledTimes(1);

			await act(async () => {
				deferred.resolve();
				await Promise.resolve();
			});
			expect(loadAllHostRosters).toHaveBeenCalledTimes(1);
		} finally {
			Object.defineProperty(window, "omp", { configurable: true, value: prevOmp });
		}
	});

	it("renders live animations, WorkingDots, failed error subtitle, war-room pulse, and intra-host delegation arc on inactive Remote Host B while viewing Remote Host A", async () => {
		const hostAChief = makeBot({ id: "a-chief", name: "HostAChief", isMain: true });
		const hostBChief = makeBot({ id: "b-chief", name: "HostBChief", isMain: true, role: "Lead" });
		const hostBWorker = makeBot({ id: "b-worker", name: "HostBWorker", role: "Coder" });
		const hostBFailed = makeBot({ id: "b-failed", name: "HostBFailed", role: "QA" });
		const hostBWaiting = makeBot({ id: "b-waiting", name: "HostBWaiting", role: "Ops" });
		const hostBGroup = makeGroup({
			id: "b-war-room",
			name: "HostB War Room",
			memberIds: [hostBChief.id, hostBWorker.id],
		});
		const now = Date.now();
		const loadAllHostRosters = vi.fn(async () => {});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "http://100.90.1.10:18780", token: "tok-a" },
			connectionState: "connected",
			connected: true,
			bots: [hostAChief],
			groups: [],
			savedRemoteHosts: [
				{
					id: "host-a",
					name: "Remote Host A",
					baseUrl: "http://100.90.1.10:18780",
					lastConnectedAt: now,
				},
				{
					id: "host-b",
					name: "Remote Host B",
					baseUrl: "http://100.90.1.20:18780",
					lastConnectedAt: now - 1000,
				},
			],
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 18,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [hostBChief, hostBWorker, hostBFailed, hostBWaiting],
					groups: [hostBGroup],
					runs: [
						makeRun({ id: "run-b-work", botId: hostBWorker.id, state: "running", createdAt: now - 500 }),
						makeRun({
							id: "run-b-fail",
							botId: hostBFailed.id,
							state: "failed",
							error: "Bot run aborted",
							createdAt: now - 400,
							endedAt: now - 300,
						}),
						makeRun({
							id: "run-b-silent",
							botId: hostBChief.id,
							routineId: "track:heartbeat",
							trigger: "routine",
							state: "running",
							createdAt: now - 200,
						}),
					],
					delegations: [
						{
							id: "del-live",
							workRef: "w-1",
							fromBotId: hostBChief.id,
							toBotId: hostBWorker.id,
							goal: "Patch billing worker",
							state: "running",
							result: null,
							createdAt: now - 450,
							updatedAt: now - 450,
						},
						{
							id: "del-silent",
							workRef: "w-2",
							fromBotId: hostBChief.id,
							toBotId: hostBWaiting.id,
							fromRunId: "run-b-silent",
							goal: "Silent background check",
							state: "running",
							result: null,
							createdAt: now - 150,
							updatedAt: now - 150,
						},
					],
					approvals: [
						{
							id: "app-b-1",
							botId: hostBWaiting.id,
							runId: "run-b-wait",
							title: "Run production deploy",
							body: "Confirm deploy",
							options: ["Approve", "Deny"],
							state: "pending",
							createdAt: now - 100,
							resolvedAt: null,
						},
					],
					groupSessions: [
						{
							id: "gs-b-1",
							groupId: hostBGroup.id,
							groupName: hostBGroup.name,
							initiatedByBotId: hostBChief.id,
							originRunId: null,
							topic: "Incident triage",
							status: "running",
							currentRound: 2,
							maxRounds: 4,
							participantIds: [hostBChief.id, hostBWorker.id],
							activeSpeakerIds: [hostBWorker.id],
							passedByRound: {},
							conclusionSummary: null,
							humanIntervened: false,
							startedAt: now - 500,
							endedAt: null,
						},
					],
					targetSummaries: {
						[`bot:${hostBWaiting.id}`]: {
							lastMessageAt: now - 120_000,
							lastPreview: "Waiting for deploy approval",
							unreadCount: 0,
							lastReadAt: null,
						},
					},
					pendingAttentionCount: 1,
					resolvedBaseUrl: "http://100.90.1.20:18780",
					loadedAt: now,
					error: null,
				},
			},
			loadAllHostRosters,
		});

		const proto = Element.prototype as { getBoundingClientRect: () => DOMRect };
		const origRect = proto.getBoundingClientRect;
		proto.getBoundingClientRect = function mockRect(this: Element): DOMRect {
			const anchor = this.getAttribute?.("data-bot-anchor");
			const offsets: Record<string, number> = {
				"remote:host-a:a-chief": 40,
				"remote:host-b:b-chief": 120,
				"remote:host-b:b-worker": 170,
				"remote:host-b:b-failed": 220,
				"remote:host-b:b-waiting": 270,
			};
			if (anchor && anchor in offsets) {
				const top = offsets[anchor]!;
				return {
					top,
					bottom: top + 36,
					left: 10,
					right: 240,
					width: 230,
					height: 36,
					x: 10,
					y: top,
					toJSON: () => ({}),
				};
			}
			return { top: 0, bottom: 400, left: 0, right: 260, width: 260, height: 400, x: 0, y: 0, toJSON: () => ({}) };
		};

		try {
			await mount(
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
			);

			// 1. Running bot on inactive Host B renders animated BotAvatar (still={false} -> <span>, not <div role="img">), WorkingDots, and Thinking…
			const workerRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-b:b-worker"]');
			expect(workerRow).not.toBeNull();
			const workerAvatar = workerRow?.querySelector<HTMLElement>("[data-bot-avatar]");
			expect(workerAvatar?.getAttribute("data-bot-avatar-state")).toBe("working");
			expect(workerAvatar?.tagName.toLowerCase()).toBe("span");
			expect(workerRow?.querySelectorAll(".omp-bot-dot").length).toBe(3);
			expect(workerRow?.textContent).toContain("Thinking…");

			// 2. Silent background run on Host B Chief must NOT show Thinking… and keeps still avatar.
			const chiefRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-b:b-chief"]');
			expect(chiefRow?.textContent).not.toContain("Thinking…");
			expect(chiefRow?.querySelector("[data-bot-avatar]")?.getAttribute("data-bot-avatar-state")).toBe("idle");

			// 3. Failed bot on inactive Host B renders its red error subtitle and error avatar state.
			const failedRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-b:b-failed"]');
			expect(failedRow?.textContent).toContain("Bot run aborted");
			expect(failedRow?.querySelector("[data-bot-avatar]")?.getAttribute("data-bot-avatar-state")).toBe("error");

			// 4. Waiting bot on inactive Host B shows message preview + pending approval badge + waiting avatar state.
			const waitingRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-b:b-waiting"]');
			expect(waitingRow?.textContent).toContain("Waiting for deploy approval");
			expect(waitingRow?.querySelector("[data-bot-avatar]")?.getAttribute("data-bot-avatar-state")).toBe("waiting");

			// 5. Active group war room on inactive Host B renders live war-room pulse indicator.
			const groupRow = document.querySelector<HTMLElement>('[data-group-anchor="remote:host-b:b-war-room"]');
			expect(groupRow?.querySelector('[data-group-live-pulse="b-war-room"]')).not.toBeNull();

			// 6. Live intra-host delegation pulse arc renders in BotCallPulseOverlay for Host B (and ignores silent delegation).
			const overlay = document.querySelector("[data-bot-call-pulse-overlay]");
			expect(overlay?.querySelector('[data-call-link-id="delegation:remote:host-b:del-live"]')).not.toBeNull();
			expect(overlay?.querySelector('[data-call-link-id="delegation:remote:host-b:del-silent"]')).toBeNull();

			// 7. Collapsed sidebar machine pill for Host B reflects live error/attention status.
			const collapseBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Collapse roster"]');
			await click(collapseBtn);
			const hostBPill = document.querySelector<HTMLButtonElement>('[data-collapsed-host="remote:host-b"]');
			expect(hostBPill?.querySelector('[data-collapsed-host-activity="error"]')).not.toBeNull();
		} finally {
			proto.getBoundingClientRect = origRect;
		}
	});

	it("renders fractal sub-bot trees with depth cap, ephemeral swarm badges, and simultaneous multi-tier pulse arcs on active and inactive hosts", async () => {
		const now = Date.now();
		// Active host (local) bots
		const localChief = makeBot({ id: "l-chief", name: "Chief", isMain: true, updatedAt: now - 5000 });
		const localOps = makeBot({ id: "l-ops", name: "ops-lead", role: "Ops", updatedAt: now - 1000 });
		const localCoder = makeBot({
			id: "l-rtc-coder",
			name: "rtc-coder",
			role: "RTC Engineer",
			parentBotId: localChief.id,
			updatedAt: now - 2000,
		});
		const localRework1 = makeBot({
			id: "l-pr-rework-1",
			name: "pr-rework-1",
			role: "Swarm worker",
			parentBotId: localCoder.id,
			ephemeral: true,
			updatedAt: now - 100,
		});
		const localRework2 = makeBot({
			id: "l-pr-rework-2",
			name: "pr-rework-2",
			role: "Swarm worker",
			parentBotId: localCoder.id,
			ephemeral: true,
			updatedAt: now - 50,
		});
		const localLeaf2 = makeBot({
			id: "l-leaf-2",
			name: "leaf-depth-2",
			parentBotId: localRework1.id,
			ephemeral: true,
			updatedAt: now - 200,
		});
		const localLeaf3 = makeBot({
			id: "l-leaf-3",
			name: "leaf-depth-3",
			parentBotId: localLeaf2.id,
			ephemeral: true,
			updatedAt: now - 150,
		});

		// Inactive host (remote:host-b) bots
		const bChief = makeBot({ id: "b-chief", name: "Chief", isMain: true, updatedAt: now - 5000 });
		const bOps = makeBot({ id: "b-ops", name: "b-ops-lead", role: "Ops", updatedAt: now - 1000 });
		const bCoder = makeBot({
			id: "b-rtc-coder",
			name: "rtc-coder",
			role: "RTC Engineer",
			parentBotId: bChief.id,
			updatedAt: now - 2000,
		});
		const bRework1 = makeBot({
			id: "b-pr-rework-1",
			name: "pr-rework-1",
			role: "Swarm worker",
			parentBotId: bCoder.id,
			ephemeral: true,
			updatedAt: now - 100,
		});
		const bRework2 = makeBot({
			id: "b-pr-rework-2",
			name: "pr-rework-2",
			role: "Swarm worker",
			parentBotId: bCoder.id,
			ephemeral: true,
			updatedAt: now - 50,
		});
		const bLeaf2 = makeBot({
			id: "b-leaf-2",
			name: "b-leaf-depth-2",
			parentBotId: bRework1.id,
			ephemeral: true,
			updatedAt: now - 200,
		});
		const bLeaf3 = makeBot({
			id: "b-leaf-3",
			name: "b-leaf-depth-3",
			parentBotId: bLeaf2.id,
			ephemeral: true,
			updatedAt: now - 150,
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [localChief, localRework2, localLeaf3, localCoder, localLeaf2, localOps, localRework1],
			runs: [
				makeRun({ id: "run-l-coder", botId: localCoder.id, state: "running", createdAt: now - 500 }),
				makeRun({ id: "run-l-rw1", botId: localRework1.id, state: "running", createdAt: now - 400 }),
			],
			delegations: [
				{
					id: "del-l-1",
					workRef: "w-l-1",
					fromBotId: localChief.id,
					toBotId: localCoder.id,
					goal: "Fix PR review comments",
					state: "running",
					result: null,
					createdAt: now - 480,
					updatedAt: now - 480,
				},
				{
					id: "del-l-2",
					workRef: "w-l-2",
					fromBotId: localCoder.id,
					toBotId: localRework1.id,
					goal: "Patch test flake",
					state: "running",
					result: null,
					createdAt: now - 380,
					updatedAt: now - 380,
				},
			],
			savedRemoteHosts: [
				{
					id: "host-b",
					name: "Remote Host B",
					baseUrl: "http://100.90.1.20:18780",
					lastConnectedAt: now,
				},
			],
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 22,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [bChief, bRework2, bLeaf3, bCoder, bLeaf2, bOps, bRework1],
					groups: [],
					runs: [
						makeRun({ id: "run-b-coder", botId: bCoder.id, state: "running", createdAt: now - 500 }),
						makeRun({ id: "run-b-rw1", botId: bRework1.id, state: "running", createdAt: now - 400 }),
					],
					delegations: [
						{
							id: "del-b-1",
							workRef: "w-b-1",
							fromBotId: bChief.id,
							toBotId: bCoder.id,
							goal: "Remote RTC rework",
							state: "running",
							result: null,
							createdAt: now - 480,
							updatedAt: now - 480,
						},
						{
							id: "del-b-2",
							workRef: "w-b-2",
							fromBotId: bCoder.id,
							toBotId: bRework1.id,
							goal: "Remote shard 1",
							state: "running",
							result: null,
							createdAt: now - 380,
							updatedAt: now - 380,
						},
					],
					loadedAt: now,
					error: null,
				},
			},
			loadAllHostRosters: vi.fn(async () => {}),
		});

		const proto = Element.prototype as { getBoundingClientRect: () => DOMRect };
		const origRect = proto.getBoundingClientRect;
		proto.getBoundingClientRect = function mockRect(this: Element): DOMRect {
			const anchor = this.getAttribute?.("data-bot-anchor");
			const offsets: Record<string, number> = {
				"local:l-chief": 40,
				"local:l-rtc-coder": 90,
				"local:l-pr-rework-1": 130,
				"local:l-leaf-2": 170,
				"local:l-leaf-3": 210,
				"local:l-pr-rework-2": 250,
				"local:l-ops": 290,
				"remote:host-b:b-chief": 360,
				"remote:host-b:b-rtc-coder": 410,
				"remote:host-b:b-pr-rework-1": 450,
				"remote:host-b:b-leaf-2": 490,
				"remote:host-b:b-leaf-3": 530,
				"remote:host-b:b-pr-rework-2": 570,
				"remote:host-b:b-ops": 610,
			};
			if (anchor && anchor in offsets) {
				const top = offsets[anchor]!;
				return {
					top,
					bottom: top + 34,
					left: 10,
					right: 240,
					width: 230,
					height: 34,
					x: 10,
					y: top,
					toJSON: () => ({}),
				};
			}
			return { top: 0, bottom: 700, left: 0, right: 260, width: 260, height: 700, x: 0, y: 0, toJSON: () => ({}) };
		};

		try {
			await mount(
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
			);

			// 1. Active host: Chief pinned top, rtc-coder (running) ahead of idle ops-lead, and sub-workers nested immediately underneath rtc-coder in DFS order.
			const localAnchors = [...document.querySelectorAll<HTMLElement>('[data-bot-anchor^="local:"]')].map(el =>
				el.getAttribute("data-bot-anchor"),
			);
			expect(localAnchors).toEqual([
				"local:l-chief",
				"local:l-rtc-coder",
				"local:l-pr-rework-1",
				"local:l-leaf-2",
				"local:l-leaf-3",
				"local:l-pr-rework-2",
				"local:l-ops",
			]);

			// Depth attributes on active host: standing bots have no depth, direct sub-workers = 1, depth 2 & 3 both capped at 2.
			expect(
				document.querySelector('[data-bot-anchor="local:l-chief"]')?.getAttribute("data-subbot-depth"),
			).toBeNull();
			expect(
				document.querySelector('[data-bot-anchor="local:l-rtc-coder"]')?.getAttribute("data-subbot-depth"),
			).toBeNull();
			expect(
				document.querySelector('[data-bot-anchor="local:l-pr-rework-1"]')?.getAttribute("data-subbot-depth"),
			).toBe("1");
			expect(
				document.querySelector('[data-bot-anchor="local:l-pr-rework-2"]')?.getAttribute("data-subbot-depth"),
			).toBe("1");
			expect(document.querySelector('[data-bot-anchor="local:l-leaf-2"]')?.getAttribute("data-subbot-depth")).toBe(
				"2",
			);
			expect(document.querySelector('[data-bot-anchor="local:l-leaf-3"]')?.getAttribute("data-subbot-depth")).toBe(
				"2",
			);

			// 2. Inactive host: identical fractal ordering & depth capping.
			const remoteAnchors = [...document.querySelectorAll<HTMLElement>('[data-bot-anchor^="remote:host-b:"]')].map(
				el => el.getAttribute("data-bot-anchor"),
			);
			expect(remoteAnchors).toEqual([
				"remote:host-b:b-chief",
				"remote:host-b:b-rtc-coder",
				"remote:host-b:b-pr-rework-1",
				"remote:host-b:b-leaf-2",
				"remote:host-b:b-leaf-3",
				"remote:host-b:b-pr-rework-2",
				"remote:host-b:b-ops",
			]);
			expect(
				document.querySelector('[data-bot-anchor="remote:host-b:b-rtc-coder"]')?.getAttribute("data-subbot-depth"),
			).toBeNull();
			expect(
				document
					.querySelector('[data-bot-anchor="remote:host-b:b-pr-rework-1"]')
					?.getAttribute("data-subbot-depth"),
			).toBe("1");
			expect(
				document
					.querySelector('[data-bot-anchor="remote:host-b:b-pr-rework-2"]')
					?.getAttribute("data-subbot-depth"),
			).toBe("1");
			expect(
				document.querySelector('[data-bot-anchor="remote:host-b:b-leaf-2"]')?.getAttribute("data-subbot-depth"),
			).toBe("2");
			expect(
				document.querySelector('[data-bot-anchor="remote:host-b:b-leaf-3"]')?.getAttribute("data-subbot-depth"),
			).toBe("2");

			// 3. Ephemeral Swarm badge renders ONLY for ephemeral: true workers and NOT for standing bots (on BOTH active & inactive hosts).
			for (const ephemeralId of [
				"l-pr-rework-1",
				"l-pr-rework-2",
				"l-leaf-2",
				"l-leaf-3",
				"b-pr-rework-1",
				"b-pr-rework-2",
				"b-leaf-2",
				"b-leaf-3",
			]) {
				const badge = document.querySelector(`[data-bot-ephemeral-badge="${ephemeralId}"]`);
				expect(badge).not.toBeNull();
				expect(badge?.textContent).toBe("Swarm");
			}
			for (const standingId of ["l-chief", "l-rtc-coder", "l-ops", "b-chief", "b-rtc-coder", "b-ops"]) {
				expect(document.querySelector(`[data-bot-ephemeral-badge="${standingId}"]`)).toBeNull();
			}

			// 4. Multi-tier delegations (Chief -> rtc-coder AND rtc-coder -> pr-rework-1) BOTH appear simultaneously in BotCallPulseOverlay on BOTH hosts!
			const overlay = document.querySelector("[data-bot-call-pulse-overlay]");
			expect(overlay).not.toBeNull();
			expect(overlay?.querySelector('[data-call-link-id="delegation:del-l-1"]')).not.toBeNull();
			expect(overlay?.querySelector('[data-call-link-id="delegation:del-l-2"]')).not.toBeNull();
			expect(overlay?.querySelector('[data-call-link-id="delegation:remote:host-b:del-b-1"]')).not.toBeNull();
			expect(overlay?.querySelector('[data-call-link-id="delegation:remote:host-b:del-b-2"]')).not.toBeNull();

			// 5. Filtering out the parent promotes matching sub-workers cleanly to top-level (depth 0 / no indent).
			const searchInput = document.querySelector<HTMLInputElement>("input[data-bot-roster-search]");
			await typeInto(searchInput, "pr-rework-2");
			expect(
				document.querySelector('[data-bot-anchor="local:l-pr-rework-2"]')?.getAttribute("data-subbot-depth"),
			).toBeNull();
			expect(
				document
					.querySelector('[data-bot-anchor="remote:host-b:b-pr-rework-2"]')
					?.getAttribute("data-subbot-depth"),
			).toBeNull();
		} finally {
			proto.getBoundingClientRect = origRect;
		}
	});

	it("renders cyclic parentBotId references without looping or dropping bots", async () => {
		const now = Date.now();
		const chief = makeBot({ id: "c-chief", name: "Chief", isMain: true, updatedAt: now - 300 });
		const cycleA = makeBot({ id: "cycle-a", name: "CycleA", parentBotId: "cycle-b", updatedAt: now - 100 });
		const cycleB = makeBot({ id: "cycle-b", name: "CycleB", parentBotId: "cycle-a", updatedAt: now - 200 });
		const selfCycle = makeBot({
			id: "cycle-self",
			name: "SelfCycle",
			parentBotId: "cycle-self",
			updatedAt: now - 50,
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [chief, cycleA, cycleB, selfCycle],
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		const anchors = [...document.querySelectorAll<HTMLElement>('[data-bot-anchor^="local:"]')].map(el =>
			el.getAttribute("data-bot-anchor"),
		);
		expect(anchors).toEqual(["local:c-chief", "local:cycle-self", "local:cycle-a", "local:cycle-b"]);
	});

	it("hides WorkingDots, live war-room pulses, and SVG delegation arcs on offline inactive hosts, and suppresses dismissed or superseded failed runs (C-P2-1/2)", async () => {
		const now = Date.now();
		const activeChief = makeBot({ id: "a-chief", name: "ActiveChief", isMain: true });
		const offlineChief = makeBot({ id: "off-chief", name: "OfflineChief", isMain: true, role: "Lead" });
		const offlineWorker = makeBot({
			id: "off-worker",
			name: "OfflineWorker",
			role: "Coder",
			status: "provisioning",
		});
		const dismissedFailBot = makeBot({ id: "off-dismissed", name: "DismissedFailBot", role: "QA" });
		const supersededFailBot = makeBot({ id: "off-superseded", name: "SupersededFailBot", role: "Ops" });
		const offlineGroup = makeGroup({
			id: "off-war-room",
			name: "Offline War Room",
			memberIds: [offlineChief.id, offlineWorker.id],
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "http://100.90.1.10:18780", token: "tok-a" },
			connectionState: "connected",
			connected: true,
			bots: [activeChief],
			savedRemoteHosts: [
				{
					id: "host-a",
					name: "Host A",
					baseUrl: "http://100.90.1.10:18780",
					lastConnectedAt: now,
				},
				{
					id: "host-off",
					name: "Offline Host",
					baseUrl: "http://100.90.1.99:18780",
					lastConnectedAt: now - 1000,
				},
			],
			hostRostersByKey: {
				"remote:host-off": {
					hostKey: "remote:host-off",
					status: "offline",
					latencyMs: null,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [offlineChief, offlineWorker, dismissedFailBot, supersededFailBot],
					groups: [offlineGroup],
					runs: [
						makeRun({ id: "run-off-live", botId: offlineWorker.id, state: "running", createdAt: now - 500 }),
						makeRun({
							id: "run-dismissed",
							botId: dismissedFailBot.id,
							state: "failed",
							error: "Dismissed error should stay hidden",
							createdAt: now - 400,
							endedAt: now - 300,
						}),
						makeRun({
							id: "run-superseded",
							botId: supersededFailBot.id,
							state: "failed",
							error: "Superseded error should stay hidden",
							createdAt: now - 400,
							endedAt: now - 300,
						}),
					],
					dismissedFailedRunIds: ["run-dismissed"],
					failedAttention: { [`bot:${dismissedFailBot.id}`]: "run-dismissed" },
					targetSummaries: {
						[`bot:${supersededFailBot.id}`]: {
							lastMessageAt: now - 100,
							lastPreview: "Recovered cleanly",
							unreadCount: 0,
							lastReadAt: null,
						},
					},
					delegations: [
						{
							id: "del-off-ghost",
							workRef: "w-ghost",
							fromBotId: offlineChief.id,
							toBotId: offlineWorker.id,
							goal: "Frozen delegation",
							state: "running",
							result: null,
							createdAt: now - 450,
							updatedAt: now - 450,
						},
					],
					groupSessions: [
						{
							id: "gs-off-live",
							groupId: offlineGroup.id,
							groupName: offlineGroup.name,
							initiatedByBotId: offlineChief.id,
							originRunId: null,
							topic: "Frozen room",
							status: "running",
							currentRound: 2,
							maxRounds: 4,
							participantIds: [offlineChief.id, offlineWorker.id],
							activeSpeakerIds: [offlineWorker.id],
							passedByRound: {},
							conclusionSummary: null,
							humanIntervened: false,
							startedAt: now - 500,
							endedAt: null,
						},
					],
					resolvedBaseUrl: "http://100.90.1.99:18780",
					loadedAt: now - 60_000,
					error: "ECONNREFUSED",
				},
			},
			loadAllHostRosters: vi.fn(async () => {}),
		});

		const proto = Element.prototype as { getBoundingClientRect: () => DOMRect };
		const origRect = proto.getBoundingClientRect;
		proto.getBoundingClientRect = function mockRect(this: Element): DOMRect {
			const anchor = this.getAttribute?.("data-bot-anchor");
			const offsets: Record<string, number> = {
				"remote:host-a:a-chief": 40,
				"remote:host-off:off-chief": 120,
				"remote:host-off:off-worker": 170,
				"remote:host-off:off-dismissed": 220,
				"remote:host-off:off-superseded": 270,
			};
			if (anchor && anchor in offsets) {
				const top = offsets[anchor]!;
				return {
					top,
					bottom: top + 36,
					left: 10,
					right: 240,
					width: 230,
					height: 36,
					x: 10,
					y: top,
					toJSON: () => ({}),
				};
			}
			return { top: 0, bottom: 400, left: 0, right: 260, width: 260, height: 400, x: 0, y: 0, toJSON: () => ({}) };
		};

		try {
			await mount(
				<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />,
			);

			// 1. Offline banner renders, and offline inactive host renders ZERO WorkingDots, ZERO "working" avatar state, ZERO war-room live pulses, and ZERO SVG delegation arcs!
			expect(document.querySelector('[data-host-offline-banner="remote:host-off"]')).not.toBeNull();
			const workerRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-off:off-worker"]');
			expect(workerRow?.querySelectorAll(".omp-bot-dot")).toHaveLength(0);
			expect(workerRow?.textContent).not.toContain("Thinking…");
			expect(workerRow?.querySelector("[data-bot-avatar]")?.getAttribute("data-bot-avatar-state")).toBe("idle");
			expect(document.querySelector('[data-group-live-pulse="off-war-room"]')).toBeNull();
			expect(document.querySelector('[data-call-link-id="delegation:remote:host-off:del-off-ghost"]')).toBeNull();

			// 2. Dismissed failed run & superseded failed run do NOT resurrect error subtitles or error avatars!
			const dismissedRow = document.querySelector<HTMLElement>('[data-bot-anchor="remote:host-off:off-dismissed"]');
			expect(dismissedRow?.textContent).not.toContain("Dismissed error should stay hidden");
			expect(dismissedRow?.querySelector("[data-bot-avatar]")?.getAttribute("data-bot-avatar-state")).toBe("idle");

			const supersededRow = document.querySelector<HTMLElement>(
				'[data-bot-anchor="remote:host-off:off-superseded"]',
			);
			expect(supersededRow?.textContent).toContain("Recovered cleanly");
			expect(supersededRow?.textContent).not.toContain("Superseded error should stay hidden");
			expect(supersededRow?.querySelector("[data-bot-avatar]")?.getAttribute("data-bot-avatar-state")).toBe("idle");

			// 3. Collapsed rail shows neither live working dot nor false error dot for the offline host.
			await click(document.querySelector<HTMLButtonElement>('button[aria-label="Collapse roster"]'));
			const offPill = document.querySelector<HTMLButtonElement>('[data-collapsed-host="remote:host-off"]');
			expect(offPill?.querySelector("[data-collapsed-host-activity]")).toBeNull();
		} finally {
			proto.getBoundingClientRect = origRect;
		}
	});

	it("calls cancelHostSwitch when clicking back to the active host while another host switch is in flight (C-P1-1)", async () => {
		const now = Date.now();
		const hostAChief = makeBot({ id: "a-chief", name: "HostAChief", isMain: true });
		const hostBChief = makeBot({ id: "b-chief", name: "HostBChief", isMain: true });
		const cancelHostSwitch = vi.fn(() => {
			useBotHostStore.setState({ switchingHostId: null, switchingToHostKey: null });
		});

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connection: { baseUrl: "http://100.90.1.10:18780", token: "tok-a" },
			connectionState: "connected",
			connected: true,
			bots: [hostAChief],
			switchingHostId: "host-b",
			switchingToHostKey: "remote:host-b",
			savedRemoteHosts: [
				{ id: "host-a", name: "Host A", baseUrl: "http://100.90.1.10:18780", lastConnectedAt: now },
				{ id: "host-b", name: "Host B", baseUrl: "http://100.90.1.20:18780", lastConnectedAt: now - 1000 },
			],
			hostRostersByKey: {
				"remote:host-b": {
					hostKey: "remote:host-b",
					status: "online",
					latencyMs: 12,
					appVersion: "1.11.0",
					gitCommit: null,
					hostVersion: "2",
					backend: "native",
					capabilities: [],
					canSelfUpgrade: true,
					bots: [hostBChief],
					groups: [],
					loadedAt: now,
					error: null,
				},
			},
			cancelHostSwitch,
			loadAllHostRosters: vi.fn(async () => {}),
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		// Collapse sidebar and click the active Host A pill while switching to Host B -> cancels pending switch to B!
		await click(document.querySelector<HTMLButtonElement>('button[aria-label="Collapse roster"]'));
		const hostAPill = document.querySelector<HTMLButtonElement>('[data-collapsed-host="remote:host-a"]');
		expect(hostAPill).not.toBeNull();
		await click(hostAPill);
		expect(cancelHostSwitch).toHaveBeenCalledTimes(1);
		expect(useBotHostStore.getState().switchingToHostKey).toBeNull();
	});

	it("rolls unread non-silent_log sub-bot briefings onto both sub-bot and Chief rows, sums with DM unread, and clears when read", async () => {
		const now = Date.now();
		const chief = makeBot({ id: "chief-1", name: "Chief", isMain: true });
		const worker = makeBot({ id: "bot-sub", name: "Analyst", role: "Data" });
		const subBriefing: BotBriefing = {
			id: "br-sub-1",
			botId: worker.id,
			tier: "digest",
			title: "Daily revenue summary",
			summary: "Revenue up 12%",
			bodyMd: "Revenue up 12%",
			topicTags: [],
			deliveredAt: now,
			readAt: null,
			rating: 0,
			createdAt: now,
		};
		const silentBriefing: BotBriefing = {
			id: "br-silent-1",
			botId: worker.id,
			tier: "silent_log",
			title: "Internal housekeeping",
			summary: "Compacted index",
			bodyMd: "Compacted index",
			topicTags: [],
			deliveredAt: now,
			readAt: null,
			rating: 0,
			createdAt: now,
		};

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connectionState: "connected",
			connected: true,
			bots: [chief, worker],
			activeTarget: { kind: "bot", id: worker.id },
			activeBotId: worker.id,
			unreadCounts: { "bot:chief-1": 2 },
			briefings: [subBriefing, silentBriefing],
		});

		await mount(<BotRosterSidebar onOpenCreateBot={vi.fn()} onOpenCreateGroup={vi.fn()} onOpenSettings={vi.fn()} />);

		// Sub-bot row shows 1 (only non-silent_log briefing); Chief row shows 2 DM unread + 1 rolled-up sub-bot briefing = 3.
		expect(document.querySelector('[data-bot-unread-badge="bot-sub"]')?.textContent?.trim()).toBe("1");
		expect(document.querySelector('[data-bot-unread-badge="chief-1"]')?.textContent?.trim()).toBe("3");

		// Marking the sub-bot briefing read clears sub-bot badge and reduces Chief's badge back to 2 (DM unread only).
		await act(async () => {
			useBotHostStore.setState({
				briefings: [{ ...subBriefing, readAt: now + 1000 }, silentBriefing],
			});
		});
		expect(document.querySelector('[data-bot-unread-badge="bot-sub"]')).toBeNull();
		expect(document.querySelector('[data-bot-unread-badge="chief-1"]')?.textContent?.trim()).toBe("2");

		// Clearing Chief's DM unread removes Chief's badge completely.
		await act(async () => {
			useBotHostStore.setState({ unreadCounts: {} });
		});
		expect(document.querySelector('[data-bot-unread-badge="chief-1"]')).toBeNull();
	});
});
