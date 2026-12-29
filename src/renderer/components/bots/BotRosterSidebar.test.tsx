import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotGroup, BotProfile, BotRoutineProposal, BotRun } from "../../../shared/bot-protocol";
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
			expect(arcGroup?.querySelectorAll("path").length).toBe(3);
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
});
