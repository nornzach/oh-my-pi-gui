import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotAutonomySnapshot,
	BotDoctorHealResult,
	BotDoctorReport,
	BotExternalVaultProviderStatus,
	BotFileWatch,
	BotMcpGrantPublic,
	BotProfile,
	BotRun,
	BotToolStep,
	MessagingChannelConfig,
} from "../../../shared/bot-protocol";
import { defaultExecutiveSettings } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { HostSettingsModal } from "./HostSettingsModal";
import { RoutinesPanel } from "./RoutinesPanel";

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

const initialStoreState = useBotHostStore.getState();
let container: HTMLDivElement;
let root: Root | null = null;

const NOW = 1_770_000_000_000;

const CHIEF: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	isMain: true,
	instructions: "Coordinate",
	model: "anthropic/claude-sonnet-4",
	engine: "omp",
	status: "ready",
	workDir: "/tmp/chief",
	actMode: "auto",
	approvalTimeoutSec: 600,
	createdAt: NOW - 10_000,
	updatedAt: NOW - 10_000,
};

const WORKER: BotProfile = {
	id: "bot-worker",
	name: "Scout",
	avatar: "SC",
	isMain: false,
	ephemeral: true,
	instructions: "Investigate",
	model: "openai/gpt-5",
	thinkingLevel: "medium",
	engine: "omp",
	status: "ready",
	workDir: "/tmp/worker",
	actMode: "auto",
	approvalTimeoutSec: 300,
	createdAt: NOW - 5_000,
	updatedAt: NOW - 5_000,
};

async function mount(element: ReactElement): Promise<HTMLDivElement> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<I18nProvider>{element}</I18nProvider>);
	});
	return container;
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

function getReactProps(el: Element | null): Record<string, unknown> {
	if (!el) return {};
	for (const key of Object.keys(el)) {
		if (key.startsWith("__reactProps$")) {
			return (el as unknown as Record<string, Record<string, unknown>>)[key] ?? {};
		}
	}
	return {};
}

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null, value: string): void {
	if (!el) throw new Error("Expected form control element");
	const props = getReactProps(el);
	const onChange = props.onChange as ((event: object) => void) | undefined;
	if (el.tagName === "SELECT") {
		for (const option of el.querySelectorAll("option")) {
			(option as HTMLOptionElement).selected = (option as HTMLOptionElement).value === value;
		}
		onChange?.({ target: { value }, currentTarget: { value } });
		return;
	}
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
	if (descriptor?.set) {
		descriptor.set.call(el, value);
	} else {
		el.value = value;
	}
	if (onChange) {
		onChange({ target: el, currentTarget: el });
	} else {
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}
}

function submitForm(form: HTMLFormElement | null): void {
	if (!form) throw new Error("Expected form element");
	const props = getReactProps(form);
	const onSubmit = props.onSubmit as ((event: { preventDefault: () => void }) => void) | undefined;
	if (onSubmit) {
		onSubmit({ preventDefault() {} });
	} else {
		form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	}
}

function makeAutonomySnapshot(): BotAutonomySnapshot {
	return {
		collectedAt: NOW,
		hostMode: "local",
		hostBackend: "local",
		botId: null,
		executive: {
			enabled: true,
			autonomyTrack: "executive",
			quietHoursEnabled: true,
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
		labServices: [],
		labScripts: [],
		activityHealth: [],
		companionNodes: [],
		companionLocalStatus: null,
		subconscious: {
			activeLoopsCount: 0,
			overdueLoopsCount: 0,
			pendingThoughtsCount: 0,
			pendingDeferredCount: 0,
			pendingHumanRequestsCount: 0,
			openLoops: [],
			innerThoughts: [],
		},
	};
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	document.body.innerHTML = "";
	useBotHostStore.setState(initialStoreState, true);
	vi.restoreAllMocks();
});

describe("Wave 4 Ops UI Deliverables", () => {
	it("#95 P1: HostSettingsModal preserves MCP Grant Edit form when updateMcpGrant returns null and closes on success", async () => {
		const existingGrant: BotMcpGrantPublic = {
			id: "grant-1",
			name: "Claude Code",
			allowedActions: ["read_status", "chat"],
			allowedBotIds: ["*"],
			rateLimitPerHour: 30,
			maxConcurrent: 2,
			dailyBudgetUsd: 5,
			dailySpendUsd: 0.5,
			callsLastHour: 3,
			activeInFlight: 0,
			createdAt: NOW - 10_000,
			lastUsedAt: NOW - 1_000,
			revokedAt: null,
		};
		const updateMcpGrant = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ ...existingGrant, name: "Claude Code Updated" });

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [CHIEF],
			mcpStatus: {
				enabled: true,
				port: 18791,
				endpointUrl: "http://127.0.0.1:18791/mcp",
				grants: [existingGrant],
			},
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadMcpStatus: vi.fn(async () => useBotHostStore.getState().mcpStatus),
			updateMcpGrant,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);
		await flush();

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-mcp-toggle]")?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-mcp-edit="grant-1"]')?.click();
		});

		const nameInput = document.querySelector<HTMLInputElement>('[data-mcp-edit-name="grant-1"]');
		expect(nameInput).not.toBeNull();
		await act(async () => {
			setControlValue(nameInput, "Claude Code Updated");
		});
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>('[data-mcp-edit-form="grant-1"]'));
		});
		await flush();

		// First attempt returned null -> edit form MUST stay open with draft intact
		expect(updateMcpGrant).toHaveBeenCalledTimes(1);
		const stillOpenInput = document.querySelector<HTMLInputElement>('[data-mcp-edit-name="grant-1"]');
		expect(stillOpenInput).not.toBeNull();
		expect(stillOpenInput?.value).toBe("Claude Code Updated");

		// Second attempt returns updated grant -> form closes cleanly
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>('[data-mcp-edit-form="grant-1"]'));
		});
		await flush();

		expect(updateMcpGrant).toHaveBeenCalledTimes(2);
		expect(document.querySelector('[data-mcp-edit-form="grant-1"]')).toBeNull();
	});

	it("#95 P2: BotSettingsPanel ref guards prevent duplicate stopBot/promote calls on rapid double-click and RoutinesPanel localizes glob aria-labels", async () => {
		const stopDeferred = Promise.withResolvers<BotProfile | null>();
		const promoteDeferred = Promise.withResolvers<BotProfile>();
		const stopBot = vi.fn(() => stopDeferred.promise);
		const updateBot = vi.fn(() => promoteDeferred.promise);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [CHIEF, WORKER],
			activeTarget: { kind: "bot", id: WORKER.id },
			stopBot,
			updateBot,
		});

		await mount(<BotSettingsPanel activeBot={WORKER} activeGroup={null} onOpenHostSettings={vi.fn()} />);

		const toggleBtn = document.querySelector<HTMLButtonElement>("[data-bot-stop-start-toggle]");
		const promoteBtn = document.querySelector<HTMLButtonElement>("[data-bot-promote-standing]");
		expect(toggleBtn).not.toBeNull();
		expect(promoteBtn).not.toBeNull();

		// Trigger two synchronous clicks before state flushes
		await act(async () => {
			toggleBtn?.click();
			toggleBtn?.click();
			promoteBtn?.click();
			promoteBtn?.click();
		});
		expect(stopBot).toHaveBeenCalledTimes(1);
		expect(updateBot).toHaveBeenCalledTimes(1);

		await act(async () => {
			stopDeferred.resolve({ ...WORKER, status: "stopped" });
			promoteDeferred.resolve({ ...WORKER, ephemeral: false });
			await Promise.resolve();
		});

		// Unmount and verify RoutinesPanel glob aria-labels
		await act(async () => {
			root?.unmount();
		});
		root = null;
		document.body.innerHTML = "";

		const watch: BotFileWatch = {
			id: "watch-1",
			botId: CHIEF.id,
			name: "Watch src",
			watchPath: "/tmp/src",
			glob: "**/*.ts",
			promptTemplate: "Check changes",
			cooldownSec: 10,
			enabled: true,
			lastFiredAt: null,
			createdAt: NOW - 2_000,
			updatedAt: NOW - 2_000,
		};
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			listFileWatches: vi.fn(async () => [watch]),
			listWebhooks: vi.fn(async () => []),
		});

		await mount(<RoutinesPanel bot={CHIEF} />);
		await flush();

		const addTriggerBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			btn => btn.textContent?.trim() === "Add",
		);
		expect(addTriggerBtn).toBeDefined();
		await act(async () => {
			addTriggerBtn?.click();
		});
		await flush();

		const createGlobInput = document.querySelector<HTMLInputElement>('input[placeholder="**/*.ts"]');
		expect(createGlobInput?.getAttribute("aria-label")).toBe("Glob pattern");

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-watch-edit="watch-1"]')?.click();
		});
		const editGlobInput = document.querySelector<HTMLInputElement>('[data-watch-edit-glob="watch-1"]');
		expect(editGlobInput?.getAttribute("aria-label")).toBe("Glob pattern");
	});

	it("#94 §5: BotActivityPanel renders Execution Waterfall, Token Breakdown Bar, and low multi-turn Cache Hit % warning", async () => {
		const lowCacheRun: BotRun = {
			id: "run-low",
			botId: CHIEF.id,
			routineId: null,
			trigger: "message",
			state: "succeeded",
			createdAt: NOW - 5_000,
			startedAt: NOW - 5_000,
			endedAt: NOW - 1_000,
			error: null,
			inputTokens: 8_000,
			cacheReadTokens: 1_000,
			cacheWriteTokens: 1_000,
			outputTokens: 600,
			costUsd: 0.045,
			turns: 4,
		};
		const highCacheRun: BotRun = {
			id: "run-high",
			botId: CHIEF.id,
			routineId: null,
			trigger: "message",
			state: "succeeded",
			createdAt: NOW - 9_000,
			startedAt: NOW - 9_000,
			endedAt: NOW - 8_000,
			error: null,
			inputTokens: 1_000,
			cacheReadTokens: 8_000,
			cacheWriteTokens: 1_000,
			outputTokens: 500,
			costUsd: 0.012,
			turns: 3,
		};
		const steps: BotToolStep[] = [
			{
				id: "step-1",
				botId: CHIEF.id,
				runId: lowCacheRun.id,
				toolName: "read_file",
				args: { path: "README.md" },
				state: "succeeded",
				startedAt: NOW - 4_200,
				endedAt: NOW - 3_500,
			},
			{
				id: "step-2",
				botId: CHIEF.id,
				runId: lowCacheRun.id,
				toolName: "bash",
				args: { command: "bun test" },
				state: "failed",
				outputPreview: "exit 1",
				startedAt: NOW - 2_800,
				endedAt: NOW - 1_500,
			},
		];

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			runs: [lowCacheRun, highCacheRun],
			toolSteps: { [lowCacheRun.id]: steps },
		});

		await mount(<BotActivityPanel botId={CHIEF.id} initialTab="runs" />);

		// Low cache hit (1000 / 10000 = 10% across 4 turns) shows amber warning badge
		const lowBadge = document.querySelector<HTMLElement>('[data-run-cache-hit="run-low"]');
		expect(lowBadge?.textContent).toContain("10%");
		expect(lowBadge?.getAttribute("data-run-cache-warning")).toBe("low");

		// High cache hit (8000 / 10000 = 80% across 3 turns) shows no warning
		const highBadge = document.querySelector<HTMLElement>('[data-run-cache-hit="run-high"]');
		expect(highBadge?.textContent).toContain("80%");
		expect(highBadge?.getAttribute("data-run-cache-warning")).toBeNull();

		// Expand lowCacheRun -> renders Token Breakdown Bar + warning banner + Execution Waterfall (LLM gaps + tools)
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-activity-run-toggle="run-low"]')?.click();
		});

		const breakdown = document.querySelector('[data-run-token-breakdown="run-low"]');
		expect(breakdown).not.toBeNull();
		expect(breakdown?.querySelector('[data-token-segment="cache-read"]')).not.toBeNull();
		expect(breakdown?.querySelector('[data-token-segment="cache-write"]')).not.toBeNull();
		expect(breakdown?.querySelector('[data-token-segment="input"]')).not.toBeNull();
		expect(breakdown?.querySelector('[data-token-segment="output"]')).not.toBeNull();
		expect(document.querySelector('[data-run-cache-warning-banner="run-low"]')).not.toBeNull();

		const waterfall = document.querySelector('[data-run-waterfall="run-low"]');
		expect(waterfall).not.toBeNull();
		const llmRows = waterfall?.querySelectorAll('[data-waterfall-row="llm"]');
		const toolRows = waterfall?.querySelectorAll('[data-waterfall-row="tool"]');
		// 3 LLM gaps: before step-1 (800ms), between step-1 & step-2 (700ms), after step-2 (500ms)
		expect(llmRows?.length).toBe(3);
		expect(toolRows?.length).toBe(2);
		expect(waterfall?.querySelector('[data-waterfall-tool="read_file"]')).not.toBeNull();
		expect(waterfall?.querySelector('[data-waterfall-tool="bash"]')).not.toBeNull();
	});

	it("#94 §5: Health Doctor runs diagnostics + 1-click self-heal in HostSettingsModal and opens from BotAutonomyMonitor quick link", async () => {
		const initialReport: BotDoctorReport = {
			ok: false,
			status: "warn",
			checkedAt: NOW,
			hostMode: "local",
			hostBackend: "local",
			checks: [
				{
					id: "sqlite-wal",
					category: "database",
					status: "warn",
					title: "SQLite WAL size",
					detail: "WAL file grew to 74 MB.",
					metric: "74.0 MB",
					healAction: "wal_checkpoint",
				},
				{
					id: "locks",
					category: "runtime",
					status: "ok",
					title: "Resource locks",
					detail: "No stale locks detected.",
				},
			],
			summary: { ok: 1, warn: 1, error: 0 },
		};
		const healedReport: BotDoctorReport = {
			...initialReport,
			ok: true,
			status: "ok",
			checkedAt: NOW + 1_000,
			checks: [
				{
					id: "sqlite-wal",
					category: "database",
					status: "ok",
					title: "SQLite WAL size",
					detail: "WAL truncated to 0 B.",
					metric: "0 B",
				},
				initialReport.checks[1]!,
			],
			summary: { ok: 2, warn: 0, error: 0 },
		};
		const runHostDoctor = vi.fn(async () => initialReport);
		const runHostDoctorHeal = vi.fn(
			async (action): Promise<BotDoctorHealResult> => ({
				ok: true,
				action,
				message: "WAL checkpoint completed.",
				report: healedReport,
			}),
		);

		const snapshot = makeAutonomySnapshot();
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [CHIEF],
			autonomySnapshot: snapshot,
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadAutonomySnapshot: vi.fn(async () => snapshot),
			loadOpenLoops: vi.fn(async () => []),
			loadBriefings: vi.fn(async () => []),
			loadMcpStatus: vi.fn(async () => null),
			runHostDoctor,
			runHostDoctorHeal,
		});

		await mount(<BotAutonomyMonitor botId={CHIEF.id} />);
		await flush();

		// Click quick Health Doctor button in BotAutonomyMonitor header
		const quickDoctorBtn = document.querySelector<HTMLButtonElement>("[data-autonomy-doctor-open]");
		expect(quickDoctorBtn).not.toBeNull();
		await act(async () => {
			quickDoctorBtn?.click();
		});
		await flush();

		expect(runHostDoctor).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-host-doctor-body]")).not.toBeNull();
		expect(document.querySelector('[data-doctor-check="sqlite-wal"]')?.getAttribute("data-doctor-check-status")).toBe(
			"warn",
		);

		// Click 1-click self-heal action for wal_checkpoint
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-doctor-heal="wal_checkpoint"]')?.click();
		});
		await flush();

		expect(runHostDoctorHeal).toHaveBeenCalledWith("wal_checkpoint");
		expect(document.querySelector("[data-doctor-heal-feedback]")?.textContent).toContain("WAL checkpoint completed.");
		expect(document.querySelector('[data-doctor-check="sqlite-wal"]')?.getAttribute("data-doctor-check-status")).toBe(
			"ok",
		);
	});

	it("#94 §1: HostSettingsModal supports Two-Way Omnichannel modes (Slack Socket, Discord Gateway, Feishu/Lark WS) with dynamic capability badge", async () => {
		const savedChannels: MessagingChannelConfig[] = [
			{
				id: "ch-slack-existing",
				kind: "slack",
				mode: "socket",
				name: "Ops Slack",
				enabled: true,
				appTokenConfigured: true,
				botTokenConfigured: true,
				allowedChannelIds: ["C01OPS"],
				updatedAt: NOW - 1_000,
			},
		];
		const execSettings = {
			...defaultExecutiveSettings(),
			messagingChannels: savedChannels,
		};
		const updateExecutiveSettings = vi.fn(async patch => {
			const next = { ...useBotHostStore.getState().executiveSettings!, ...patch };
			useBotHostStore.setState({ executiveSettings: next });
			return next;
		});

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [CHIEF],
			executiveSettings: execSettings,
			channelStatuses: [],
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadExecutiveSettings: vi.fn(async () => execSettings),
			loadChannelStatuses: vi.fn(async () => []),
			updateExecutiveSettings,
			loadMcpStatus: vi.fn(async () => null),
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);
		await flush();

		// Open External Channels section
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-channels-toggle]")?.click();
		});
		await flush();

		// Existing Slack Socket Mode channel shows two-way capability badge + socket mode badge
		const existingRow = document.querySelector('[data-executive-channel="ch-slack-existing"]');
		expect(existingRow?.querySelector("[data-channel-capability]")?.getAttribute("data-channel-capability")).toBe(
			"two-way",
		);
		expect(existingRow?.querySelector('[data-channel-mode="socket"]')).not.toBeNull();

		// Open Add Channel form -> switch to Slack -> starts as outbound-only webhook, toggle to Socket Mode flips badge to two-way
		const addBtn = Array.from(
			document.querySelectorAll<HTMLButtonElement>("[data-host-external-channels-body] button"),
		).find(btn => btn.textContent?.includes("Add channel"));
		await act(async () => {
			addBtn?.click();
		});

		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-add-kind]"), "slack");
		});
		const addForm = document.querySelector<HTMLFormElement>("[data-executive-add-channel-form]");
		expect(addForm?.querySelector("[data-channel-capability]")?.getAttribute("data-channel-capability")).toBe(
			"outbound-only",
		);

		await act(async () => {
			addForm?.querySelector<HTMLButtonElement>('[data-channel-mode-option="socket"]')?.click();
		});
		expect(addForm?.querySelector("[data-channel-capability]")?.getAttribute("data-channel-capability")).toBe(
			"two-way",
		);

		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-app-token]"), "xapp-1-test-token");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-bot-token]"), "xoxb-test-token");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-allowed-channels]"), "C111, C222");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-allowed-users]"), "U999");
		});
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>("[data-executive-add-channel-form]"));
		});
		await flush();

		expect(updateExecutiveSettings).toHaveBeenCalledTimes(1);
		const persistedChannels = updateExecutiveSettings.mock.calls[0]?.[0]?.messagingChannels ?? [];
		const addedSlack = persistedChannels[persistedChannels.length - 1];
		expect(addedSlack).toMatchObject({
			kind: "slack",
			mode: "socket",
			appToken: "xapp-1-test-token",
			botToken: "xoxb-test-token",
			allowedChannelIds: ["C111", "C222"],
			allowedUserIds: ["U999"],
			allowApprovals: true,
			allowInboundCommands: true,
		});

		// Re-open Add Channel -> test Feishu / Lark WS Long Connection with domain="lark"
		await act(async () => {
			addBtn?.click();
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-add-kind]"), "feishu");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-channel-mode-option="ws"]')?.click();
		});
		expect(
			document
				.querySelector("[data-executive-add-channel-form] [data-channel-capability]")
				?.getAttribute("data-channel-capability"),
		).toBe("two-way");

		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-domain]"), "lark");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-app-id]"), "cli_abc123");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-app-secret]"), "sec_xyz789");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-allowed-channels]"), "oc_room1");
		});
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>("[data-executive-add-channel-form]"));
		});
		await flush();

		expect(updateExecutiveSettings).toHaveBeenCalledTimes(2);
		const feishuChannels = updateExecutiveSettings.mock.calls[1]?.[0]?.messagingChannels ?? [];
		const addedFeishu = feishuChannels[feishuChannels.length - 1];
		expect(addedFeishu).toMatchObject({
			kind: "feishu",
			mode: "ws",
			domain: "lark",
			appId: "cli_abc123",
			appSecret: "sec_xyz789",
			allowedChannelIds: ["oc_room1"],
		});

		// Re-open Add Channel -> test Discord Gateway WS with custom intents
		await act(async () => {
			addBtn?.click();
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-add-kind]"), "discord");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-channel-mode-option="gateway"]')?.click();
		});
		expect(
			document
				.querySelector("[data-executive-add-channel-form] [data-channel-capability]")
				?.getAttribute("data-channel-capability"),
		).toBe("two-way");

		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-bot-token]"), "discord-bot-tok");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-intents]"), "37376");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-allowed-channels]"), "998877");
		});
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>("[data-executive-add-channel-form]"));
		});
		await flush();

		expect(updateExecutiveSettings).toHaveBeenCalledTimes(3);
		const discordChannels = updateExecutiveSettings.mock.calls[2]?.[0]?.messagingChannels ?? [];
		const addedDiscord = discordChannels[discordChannels.length - 1];
		expect(addedDiscord).toMatchObject({
			kind: "discord",
			mode: "gateway",
			botToken: "discord-bot-tok",
			intents: 37376,
			allowedChannelIds: ["998877"],
			allowApprovals: true,
			allowInboundCommands: true,
		});
	});

	it("#94 §4: HostSettingsModal renders External Vault Providers (1Password & Bitwarden), toggles enabled, and saves provider config", async () => {
		const initialProviders: BotExternalVaultProviderStatus[] = [
			{
				id: "1password",
				label: "1Password CLI (op)",
				enabled: false,
				available: true,
				configured: false,
				binaryPath: null,
				vault: null,
				hasToken: false,
				lastCheckedAt: NOW,
				error: null,
			},
			{
				id: "bitwarden",
				label: "Bitwarden CLI (bw)",
				enabled: false,
				available: false,
				configured: false,
				binaryPath: null,
				vault: null,
				hasToken: false,
				lastCheckedAt: NOW,
				error: null,
			},
		];
		const getExternalVaultProviders = vi.fn(async () => initialProviders);
		const setExternalVaultProvider = vi.fn(
			async (id, config): Promise<BotExternalVaultProviderStatus> => ({
				id,
				label: id === "1password" ? "1Password CLI (op)" : "Bitwarden CLI (bw)",
				enabled: config.enabled,
				available: true,
				configured: true,
				binaryPath: config.binaryPath ?? null,
				vault: config.vault ?? null,
				hasToken: Boolean(config.serviceAccountToken || config.sessionToken),
				lastCheckedAt: NOW + 500,
				error: null,
			}),
		);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [CHIEF],
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadMcpStatus: vi.fn(async () => null),
			listVaultSecrets: vi.fn(async () => []),
			getExternalVaultProviders,
			setExternalVaultProvider,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);
		await flush();

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-vault-toggle]")?.click();
		});
		await flush();

		expect(getExternalVaultProviders).toHaveBeenCalledTimes(1);
		expect(document.querySelector('[data-vault-provider="1password"]')).not.toBeNull();
		expect(document.querySelector('[data-vault-provider="bitwarden"]')).not.toBeNull();
		expect(
			document
				.querySelector('[data-vault-provider="1password"] [data-vault-provider-available]')
				?.getAttribute("data-vault-provider-available"),
		).toBe("true");
		expect(
			document
				.querySelector('[data-vault-provider="bitwarden"] [data-vault-provider-available]')
				?.getAttribute("data-vault-provider-available"),
		).toBe("false");

		// Toggle 1Password switch on
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-provider-toggle="1password"]')?.click();
		});
		await flush();

		expect(setExternalVaultProvider).toHaveBeenCalledWith("1password", { enabled: true });
		expect(
			document
				.querySelector<HTMLButtonElement>('[data-vault-provider-toggle="1password"]')
				?.getAttribute("aria-checked"),
		).toBe("true");

		// Configure Bitwarden binaryPath + sessionToken
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-provider-configure="bitwarden"]')?.click();
		});
		await act(async () => {
			setControlValue(
				document.querySelector<HTMLInputElement>('[data-vault-provider-binary="bitwarden"]'),
				"/opt/bw",
			);
			setControlValue(
				document.querySelector<HTMLInputElement>('[data-vault-provider-token="bitwarden"]'),
				"bw_sess_123",
			);
		});
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>('[data-vault-provider-form="bitwarden"]'));
		});
		await flush();

		expect(setExternalVaultProvider).toHaveBeenCalledWith("bitwarden", {
			enabled: false,
			binaryPath: "/opt/bw",
			sessionToken: "bw_sess_123",
		});
		expect(document.querySelector('[data-vault-provider-form="bitwarden"]')).toBeNull();
	});
});
