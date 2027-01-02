import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BotAutonomySnapshot,
	type BotDelegation,
	type BotExecutiveSettings,
	type BotExternalVaultProviderConfig,
	type BotExternalVaultProviderId,
	type BotExternalVaultProviderStatus,
	type BotGroup,
	type BotMcpServerStatus,
	type BotProfile,
	type BotRoutine,
	defaultExecutiveSettings,
	type MessagingChannelConfig,
	type SavedRemoteHost,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { type UpdateExecutiveSettingsPatch, useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { DelegationChainCard } from "./BotDelegationTopology";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { CreateBotDialog } from "./CreateBotDialog";
import { CreateGroupDialog } from "./CreateGroupDialog";
import { DelegationCard } from "./DelegationCard";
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
if (!("requestAnimationFrame" in globals)) {
	globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
		cb(0);
		return 1;
	};
}
if (!("cancelAnimationFrame" in globals)) {
	globals.cancelAnimationFrame = () => undefined;
}
if (!("matchMedia" in window)) {
	(window as unknown as Record<string, unknown>).matchMedia = () => ({
		matches: false,
		media: "",
		onchange: null,
		addListener: () => undefined,
		removeListener: () => undefined,
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
		dispatchEvent: () => false,
	});
}
if (!("ResizeObserver" in globals)) {
	globals.ResizeObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
}

let container: HTMLElement | null = null;
let root: Root | null = null;
const initialBotState = useBotHostStore.getState();
const initialModelState = useModelStore.getState();

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null, value: string): void {
	expect(el).not.toBeNull();
	if (!el) return;
	const record = el as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as Record<string, unknown>) : undefined;
	if (el.tagName === "SELECT") {
		for (const option of Array.from(el.querySelectorAll("option"))) {
			option.selected = option.value === value;
		}
	} else {
		el.value = value;
	}
	const onChange = props?.onChange;
	if (typeof onChange === "function") {
		(onChange as (event: { target: { value: string }; currentTarget: { value: string } }) => void)({
			target: { value },
			currentTarget: { value },
		});
		return;
	}
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function submitForm(form: HTMLFormElement | null): void {
	expect(form).not.toBeNull();
	form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

async function flush(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(<I18nProvider>{element}</I18nProvider>);
	});
	await flush();
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	if (container) {
		container.remove();
		container = null;
	}
	document.body.innerHTML = "";
	useBotHostStore.setState(initialBotState, true);
	useModelStore.setState(initialModelState, true);
	vi.restoreAllMocks();
});

const CHIEF: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	role: "Chief of Staff",
	avatar: "CH",
	isMain: true,
	instructions: "Coordinate work",
	model: "anthropic/claude-sonnet-4",
	engine: "omp",
	status: "ready",
	approvalMode: "smart-auto",
	approvalTimeoutSec: 600,
	workDir: "/tmp/chief",
	createdAt: 1_000,
	updatedAt: 1_000,
};

const WORKER: BotProfile = {
	id: "bot-worker",
	name: "Worker",
	role: "Engineer",
	avatar: "WK",
	instructions: "Build features",
	model: "openai/gpt-5",
	engine: "omp",
	status: "ready",
	approvalMode: "inherit",
	approvalTimeoutSec: 600,
	workDir: "/tmp/worker",
	createdAt: 1_000,
	updatedAt: 1_000,
};

const SQUAD: BotGroup = {
	id: "grp-squad",
	name: "Ops Squad",
	notice: "Daily ops",
	mode: "admin",
	memberIds: [CHIEF.id, WORKER.id],
	adminBotId: CHIEF.id,
	ownerBotId: CHIEF.id,
	workDir: "/tmp/squad",
	createdAt: 1_000,
	updatedAt: 1_000,
};

const BASE_EXEC_SETTINGS: BotExecutiveSettings = {
	...defaultExecutiveSettings(),
	enabled: true,
	autonomyTrack: "executive",
	quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "Asia/Tokyo" },
	heartbeatIntervalMin: 30,
	sleepDreamIntervalHours: 12,
	proactiveDailyQuota: 6,
	allowSpeculativeWorktrees: false,
	deferExternalWritesToInbox: true,
	shadowAdvisorEnabled: true,
	shadowAdvisorMaxRounds: 2,
	messagingChannels: [],
};

const BASE_SNAPSHOT: BotAutonomySnapshot = {
	collectedAt: 5_000,
	hostMode: "local",
	botId: CHIEF.id,
	executive: {
		enabled: true,
		autonomyTrack: "executive",
		quietHoursEnabled: true,
		inQuietHours: false,
		quietHoursRange: "22:00-07:00",
		heartbeatIntervalMin: 30,
		sleepDreamIntervalHours: 12,
		proactiveDailyQuota: 6,
		shadowAdvisorEnabled: true,
		shadowAdvisorMaxRounds: 2,
	},
	tracks: [],
	recentCalls: [],
	activityHealth: [],
	companionNodes: [],
	companionLocalStatus: null,
	subconscious: {
		activeLoopsCount: 0,
		overdueLoopsCount: 0,
		pendingThoughtsCount: 0,
		openLoops: [],
		innerThoughts: [],
		pendingDeferred: [],
		pendingHumanRequests: [],
		pendingDeferredCount: 0,
		pendingHumanRequestsCount: 0,
	},
	extensions: [],
	evolutions: [],
	labServices: [],
	labScripts: [],
	brainCommits: [],
	activeWaits: [],
};

describe("Wave 5 Ops UI regressions (UX-A07a, UX-C01..UX-C11)", () => {
	it("UX-A07a: RoutinesPanel uses ModelValueSelect with remote catalog isolation", async () => {
		const createRoutine = vi.fn(
			async (): Promise<BotRoutine> => ({
				id: "rt-1",
				botId: CHIEF.id,
				name: "Check",
				prompt: "Check",
				schedule: { kind: "cron" as const, expr: "0 9 * * *", tz: "UTC" },
				enabled: true,
				suppressNoop: false,
				nextRunAt: null,
				createdAt: 1,
				updatedAt: 1,
			}),
		);
		useModelStore.setState({
			availableModels: [{ provider: "local-only", id: "should-not-leak", name: "Local Secret" }],
		});
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			groups: [SQUAD],
			remoteModels: [{ provider: "remote-prov", id: "remote-sonnet", name: "Remote Sonnet" }],
			remoteModelsLoaded: true,
			loadRemoteModels: vi.fn(async () => []),
			listWebhooks: vi.fn(async () => []),
			createRoutine,
		});

		await mount(<RoutinesPanel bot={CHIEF} />);
		const newBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(btn =>
			btn.textContent?.includes("New"),
		);
		await act(async () => {
			newBtn?.click();
		});

		const modelTrigger = document.querySelector<HTMLButtonElement>("[data-routine-model]");
		const gateTrigger = document.querySelector<HTMLButtonElement>("[data-routine-gate-model]");
		expect(modelTrigger?.tagName).toBe("BUTTON");
		expect(gateTrigger?.tagName).toBe("BUTTON");

		// Open model picker -> remote model appears, local sidecar model does NOT leak
		await act(async () => {
			modelTrigger?.click();
		});
		const listbox = document.querySelector('[role="listbox"]');
		expect(listbox?.textContent).toContain("remote-prov/remote-sonnet");
		expect(listbox?.textContent).not.toContain("local-only/should-not-leak");
		const remoteOption = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="listbox"] button')).find(b =>
			b.textContent?.includes("remote-prov/remote-sonnet"),
		);
		await act(async () => {
			remoteOption?.click();
		});
		expect(modelTrigger?.textContent).toContain("remote-prov/remote-sonnet");
	});

	it("UX-C01, UX-C02 & UX-C09: HostSettingsModal enforces fail-closed two-way allowlists, sends clear sentinels, and shows inline channel/MCP errors", async () => {
		const existingDiscord: MessagingChannelConfig = {
			id: "ch-dc-1",
			kind: "discord",
			mode: "gateway",
			name: "Ops Discord",
			enabled: true,
			botTokenConfigured: true,
			intents: 37376,
			allowedChannelIds: ["111"],
			allowedUserIds: ["U1"],
			botIds: [CHIEF.id],
			eventTypes: ["briefing", "approval"],
			minTier: "proactive",
			updatedAt: 1_000,
		};
		const misconfiguredSlack: MessagingChannelConfig = {
			id: "ch-sl-bad",
			kind: "slack",
			mode: "socket",
			name: "Broken Slack",
			enabled: true,
			appTokenConfigured: true,
			botTokenConfigured: true,
			updatedAt: 1_000,
		};
		const updateExecutiveSettings = vi.fn(async (_patch: UpdateExecutiveSettingsPatch) => BASE_EXEC_SETTINGS);
		const mcpStatus: BotMcpServerStatus = {
			enabled: true,
			port: 18791,
			endpointUrl: "http://127.0.0.1:18791/mcp",
			grants: [],
		};

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			hostCapabilities: ["native-host", "mcp-server"],
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://bots.example.com", token: "tok-1" },
			bots: [CHIEF, WORKER],
			executiveSettings: { ...BASE_EXEC_SETTINGS, messagingChannels: [existingDiscord, misconfiguredSlack] },
			channelStatuses: [
				{ id: existingDiscord.id, kind: "discord", name: existingDiscord.name, enabled: true, running: true },
				{ id: misconfiguredSlack.id, kind: "slack", name: misconfiguredSlack.name, enabled: true, running: true },
			],
			mcpStatus,
			loadExecutiveSettings: vi.fn(async () => ({
				...BASE_EXEC_SETTINGS,
				messagingChannels: [existingDiscord, misconfiguredSlack],
			})),
			loadChannelStatuses: vi.fn(async () => []),
			updateExecutiveSettings,
			loadMcpStatus: vi.fn(async () => mcpStatus),
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		// Open External Channels section
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-external-channels] > button")?.click();
		});
		await flush();

		// UX-C01: Existing misconfigured Slack Socket shows amber misconfigured badge + hint
		expect(
			document.querySelector(`[data-channel-allowlist-misconfigured="${misconfiguredSlack.id}"]`),
		).not.toBeNull();
		expect(
			document.querySelector(`[data-channel-allowlist-misconfigured-hint="${misconfiguredSlack.id}"]`),
		).not.toBeNull();

		// UX-C01: Adding Slack Socket without allowlists disables submit & shows inline warning
		const addBtn = Array.from(
			document.querySelectorAll<HTMLButtonElement>("[data-host-external-channels-body] button"),
		).find(b => b.textContent?.includes("Add"));
		await act(async () => {
			addBtn?.click();
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-add-kind]"), "slack");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-channel-mode-option="socket"]')?.click();
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-app-token]"), "xapp-1");
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-bot-token]"), "xoxb-1");
		});
		expect(document.querySelector("[data-channel-allowlist-required]")).not.toBeNull();
		const addSubmitBtn = document.querySelector<HTMLButtonElement>(
			'[data-executive-add-channel-form] button[type="submit"]',
		);
		expect(addSubmitBtn?.disabled).toBe(true);

		// Filling only allowedUserIds unlocks submit and displays soft outbound note
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-channel-allowed-users]"), "U42");
		});
		expect(addSubmitBtn?.disabled).toBe(false);
		expect(document.querySelector("[data-channel-add-outbound-note]")).not.toBeNull();

		// UX-C02: Edit existing Discord Gateway -> clear botIds, eventTypes, minTier, allowedChannelIds, intents (keep U1)
		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-executive-channel-edit="${existingDiscord.id}"]`)?.click();
		});
		await act(async () => {
			setControlValue(
				document.querySelector<HTMLInputElement>(`[data-channel-edit-allowed-channels="${existingDiscord.id}"]`),
				"",
			);
			setControlValue(
				document.querySelector<HTMLInputElement>(`[data-channel-edit-intents="${existingDiscord.id}"]`),
				"",
			);
			document.querySelector<HTMLInputElement>(`[data-channel-edit-filter-bot="${CHIEF.id}"]`)?.click();
			document.querySelector<HTMLInputElement>('[data-channel-edit-filter-event="briefing"]')?.click();
			document.querySelector<HTMLInputElement>('[data-channel-edit-filter-event="approval"]')?.click();
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-edit-filter-min-tier]"), "");
		});
		await act(async () => {
			submitForm(
				document.querySelector<HTMLFormElement>(`[data-executive-edit-channel-form="${existingDiscord.id}"]`),
			);
		});
		await flush();

		expect(updateExecutiveSettings).toHaveBeenCalledTimes(1);
		const savedDiscord = updateExecutiveSettings.mock.calls[0]?.[0]?.messagingChannels?.find(
			(c: { id: string }) => c.id === existingDiscord.id,
		);
		expect(savedDiscord).toMatchObject({
			botIds: [],
			eventTypes: [],
			minTier: null,
			allowedChannelIds: [],
			allowedUserIds: ["U1"],
			intents: null,
		});

		// UX-C09: Channel error renders inline inside External Channels body (not only at top of modal)
		updateExecutiveSettings.mockRejectedValueOnce(new Error("Channel save rejected"));
		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-executive-channel-edit="${existingDiscord.id}"]`)?.click();
		});
		await act(async () => {
			submitForm(
				document.querySelector<HTMLFormElement>(`[data-executive-edit-channel-form="${existingDiscord.id}"]`),
			);
		});
		await flush();
		expect(
			document.querySelector("[data-host-external-channels-body] [data-bot-action-error]")?.textContent,
		).toContain("Channel save rejected");

		// UX-C09: MCP invalid budget error renders inline inside MCP body
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-mcp-toggle]")?.click();
		});
		await flush();
		const mcpGrantForm = document.querySelector<HTMLInputElement>("[data-mcp-grant-name]")?.closest("form") ?? null;
		const mcpBudgetInput = document.querySelector<HTMLInputElement>("[data-mcp-daily-budget]");
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-mcp-grant-name]"), "BadBudget");
			setControlValue(mcpBudgetInput, "-5");
		});
		await act(async () => {
			submitForm(mcpGrantForm);
		});
		expect(document.querySelector("[data-host-mcp-body] [data-bot-action-error]")).not.toBeNull();
	});

	it("UX-C03, UX-C06 & UX-C11: Spend Caps reject $0, Vault clears saved token & warns when unavailable, Repair shows inline banner & passes replaceSavedHostId", async () => {
		const updateWorkspaceSettings = vi.fn(async () => initialBotState.workspaceSettings);
		const setExternalVaultProvider = vi.fn(
			async (
				id: BotExternalVaultProviderId,
				config: BotExternalVaultProviderConfig,
			): Promise<BotExternalVaultProviderStatus> => ({
				id,
				label: id === "1password" ? "1Password" : "Bitwarden",
				enabled: Boolean(config.enabled),
				configured: true,
				available: false,
				hasToken: config.sessionToken !== null,
				error: "bw CLI not found",
			}),
		);
		const connect = vi.fn(async () => undefined);
		const brokenHost: SavedRemoteHost = {
			id: "remote-broken",
			baseUrl: "https://old.example.com",
			name: "Staging VPS",
			description: "EU West box",
			needsRepair: true,
			lastConnectedAt: 100,
		};

		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			savedRemoteHosts: [brokenHost],
			updateWorkspaceSettings,
			connect,
			listVaultSecrets: vi.fn(async () => []),
			getExternalVaultProviders: vi.fn(
				async (): Promise<BotExternalVaultProviderStatus[]> => [
					{
						id: "bitwarden",
						label: "Bitwarden",
						enabled: false,
						configured: true,
						available: false,
						hasToken: true,
						error: "bw CLI not found",
					},
				],
			),
			setExternalVaultProvider,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		// UX-C03: Daily spend cap rejects 0 without calling updateWorkspaceSettings
		const dailyCap = document.querySelector<HTMLInputElement>("[data-spend-cap-daily]");
		expect(dailyCap?.getAttribute("min")).toBe("0.01");
		await act(async () => {
			setControlValue(dailyCap, "0");
		});
		await act(async () => {
			submitForm(dailyCap?.closest("form") ?? null);
		});
		expect(updateWorkspaceSettings).not.toHaveBeenCalled();
		expect(dailyCap?.closest("form")?.querySelector('[role="alert"]')).not.toBeNull();

		// UX-C06: Vault provider clear saved token + warning tone when enabled & unavailable
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-vault-toggle]")?.click();
		});
		await flush();
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-provider-toggle="bitwarden"]')?.click();
		});
		await flush();
		expect(
			document.querySelector("[data-vault-provider-feedback]")?.getAttribute("data-vault-provider-feedback"),
		).toBe("warning");

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-provider-configure="bitwarden"]')?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-provider-clear-token="bitwarden"]')?.click();
		});
		expect(document.querySelector('[data-vault-provider-clear-queued="bitwarden"]')).not.toBeNull();
		await act(async () => {
			submitForm(document.querySelector<HTMLFormElement>('[data-vault-provider-form="bitwarden"]'));
		});
		await flush();
		expect(setExternalVaultProvider).toHaveBeenLastCalledWith(
			"bitwarden",
			expect.objectContaining({ sessionToken: null }),
		);

		// UX-C11: Clicking Repair opens Pair form with inline repairing banner, pre-filled metadata, NO top error, and passes replaceSavedHostId
		const repairBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
			b => b.textContent?.trim() === "Re-pair" || b.textContent?.trim() === "Repair",
		);
		await act(async () => {
			repairBtn?.click();
		});
		expect(document.querySelector(`[data-host-repairing-banner="${brokenHost.id}"]`)).not.toBeNull();
		const pairBanner = document.querySelector(`[data-host-repairing-banner="${brokenHost.id}"]`);
		const pairForm = pairBanner?.closest("form") as HTMLFormElement | null;
		expect(pairForm).not.toBeNull();
		const pairInputs = Array.from(pairForm?.querySelectorAll<HTMLInputElement>("input") ?? []);
		expect(pairInputs[0]?.value).toBe("Staging VPS");
		expect(pairInputs[1]?.value).toBe("EU West box");
		expect(pairInputs[2]?.value).toBe("https://old.example.com");

		// Update URL + paste pairing code -> connect receives replaceSavedHostId
		await act(async () => {
			setControlValue(pairInputs[2] ?? null, "https://new-tunnel.example.com");
			setControlValue(pairInputs[3] ?? null, "PAIR-9999");
		});
		await act(async () => {
			submitForm(pairForm);
		});
		await flush();
		expect(connect).toHaveBeenCalledWith("https://new-tunnel.example.com", "PAIR-9999", "remote", {
			name: "Staging VPS",
			description: "EU West box",
			replaceSavedHostId: brokenHost.id,
		});
	});

	it("UX-C04, UX-C05 & UX-C10: Docker hosts show fixed /data/workspace, BotSettingsPanel shows sticky Save/Discard bar & validates approvalTimeoutSec >= 30", async () => {
		const updateBot = vi.fn(async (_id: string, patch: Partial<BotProfile>) => ({ ...WORKER, ...patch }));
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local-docker",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			groups: [SQUAD],
			updateBot,
		});

		// UX-C04: CreateBotDialog & CreateGroupDialog on Docker host show fixed /data/workspace note instead of input
		await mount(<CreateBotDialog open onClose={vi.fn()} />);
		expect(document.querySelector("[data-bot-workdir-docker-fixed]")).not.toBeNull();
		expect(document.querySelector("[data-bot-create-workdir]")).toBeNull();
		await act(async () => {
			root?.unmount();
		});
		root = null;
		(container as HTMLElement | null)?.remove();
		container = null;

		await mount(<CreateGroupDialog open onClose={vi.fn()} />);
		expect(document.querySelector("[data-group-workdir-docker-fixed]")).not.toBeNull();
		expect(document.querySelector("[data-group-create-workdir]")).toBeNull();
		await act(async () => {
			root?.unmount();
		});
		root = null;
		(container as HTMLElement | null)?.remove();
		container = null;

		// UX-C04 + UX-C05 + UX-C10 in BotSettingsPanel
		await mount(<BotSettingsPanel activeBot={WORKER} activeGroup={SQUAD} />);
		expect(document.querySelector("[data-bot-workdir-docker-fixed]")).not.toBeNull();
		expect(document.querySelector("[data-group-workdir-docker-fixed]")).not.toBeNull();
		expect(document.querySelector("[data-bot-workdir-input]")).toBeNull();
		expect(document.querySelector("[data-bot-advanced-heading]")).not.toBeNull();
		expect(document.querySelector("[data-host-display-heading]")).not.toBeNull();
		expect(document.querySelector("[data-bot-unsaved-sticky-bar]")).toBeNull();

		// UX-C10: approvalTimeoutSec min=30 and rejects 0 / 15 inline without calling updateBot
		const timeoutInput = document.querySelector<HTMLInputElement>("[data-bot-approval-timeout]");
		expect(timeoutInput?.getAttribute("min")).toBe("30");
		await act(async () => {
			setControlValue(timeoutInput, "0");
		});
		// UX-C05: Sticky Save/Discard bar appears when Advanced field is edited
		expect(document.querySelector("[data-bot-unsaved-sticky-bar]")).not.toBeNull();
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-sticky-save]")?.click();
		});
		await flush();
		expect(updateBot).not.toHaveBeenCalled();
		expect(document.querySelector("[data-bot-action-error]")).not.toBeNull();

		// Discard button resets draft cleanly
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-discard-changes]")?.click();
		});
		expect(timeoutInput?.value).toBe("600");
		expect(document.querySelector("[data-bot-unsaved-sticky-bar]")).toBeNull();

		// Valid value (45) saves via sticky Save bar
		await act(async () => {
			setControlValue(timeoutInput, "45");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-sticky-save]")?.click();
		});
		await flush();
		expect(updateBot).toHaveBeenCalledWith(WORKER.id, expect.objectContaining({ approvalTimeoutSec: 45 }));
	});

	it("UX-C07: BotAutonomyMonitor shows loading state while executiveSettings is null to prevent clobbering Quiet Hours", async () => {
		useBotHostStore.setState({
			...initialBotState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF],
			autonomySnapshot: BASE_SNAPSHOT,
			executiveSettings: null,
			loadAutonomySnapshot: vi.fn(async () => BASE_SNAPSHOT),
			loadExecutiveSettings: vi.fn(async () => null),
		});

		await mount(<BotAutonomyMonitor botId={CHIEF.id} />);
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-autonomy-settings-toggle]")?.click();
		});
		expect(document.querySelector("[data-autonomy-settings-loading]")).not.toBeNull();
		expect(document.querySelector("[data-autonomy-settings-form]")).toBeNull();

		// Once executiveSettings hydrates, form renders with saved Quiet Hours & allowSpeculativeWorktrees
		await act(async () => {
			useBotHostStore.setState({ executiveSettings: BASE_EXEC_SETTINGS });
		});
		expect(document.querySelector("[data-autonomy-settings-loading]")).toBeNull();
		expect(document.querySelector("[data-autonomy-settings-form]")).not.toBeNull();
		expect(document.querySelector<HTMLInputElement>("[data-exec-quiet-tz]")?.value).toBe("Asia/Tokyo");
		expect(
			document.querySelector<HTMLButtonElement>("[data-exec-speculative-toggle]")?.getAttribute("aria-checked"),
		).toBe("false");
	});

	it("UX-C08: DelegationCard and DelegationChainCard surface Retry, Cancel, and Stop All errors inline", async () => {
		const failedDelegation: BotDelegation = {
			id: "del-1",
			workRef: "W-501",
			fromBotId: CHIEF.id,
			toBotId: WORKER.id,
			goal: "Run deploy check",
			state: "failed",
			result: "Exit 1",
			createdAt: 1_000,
			updatedAt: 2_000,
		};
		const runningDelegation: BotDelegation = {
			id: "del-2",
			workRef: "W-502",
			fromBotId: CHIEF.id,
			toBotId: WORKER.id,
			goal: "Build artifact",
			state: "running",
			result: null,
			createdAt: 1_000,
			updatedAt: 2_000,
		};

		const onRetry = vi.fn(async () => ({ ok: false, error: "Target bot is stopped" }));
		const onCancel = vi.fn(async () => {
			throw new Error("Host disconnected");
		});
		const onCancelAll = vi.fn(async () => ({ ok: false, error: "Batch cancel denied" }));

		await mount(
			<div>
				<DelegationCard
					delegation={failedDelegation}
					fromBot={CHIEF}
					toBot={WORKER}
					mode="detailed"
					onRetryDelegation={onRetry}
				/>
				<DelegationChainCard
					delegations={[failedDelegation, runningDelegation]}
					botsById={
						new Map([
							[CHIEF.id, CHIEF],
							[WORKER.id, WORKER],
						])
					}
					approvals={[]}
					mode="detailed"
					onRetryDelegation={onRetry}
					onCancelDelegation={onCancel}
					onCancelDelegations={onCancelAll}
				/>
			</div>,
		);

		// DelegationCard Retry failure -> inline alert
		const cardRetryBtn = document.querySelector<HTMLButtonElement>(
			'[data-delegation-mode="detailed"] [data-bot-delegation-retry="W-501"]',
		);
		await act(async () => {
			cardRetryBtn?.click();
		});
		await flush();
		expect(
			document.querySelector('[data-delegation-mode="detailed"] [data-bot-delegation-action-error="W-501"]')
				?.textContent,
		).toContain("Target bot is stopped");

		// DelegationChainCard Cancel rejection -> inline node alert
		const chainCancelBtn = document.querySelector<HTMLButtonElement>(
			'[data-bot-delegation-chain] [data-bot-delegation-cancel="W-502"]',
		);
		await act(async () => {
			chainCancelBtn?.click();
		});
		await flush();
		expect(
			document.querySelector('[data-bot-delegation-chain] [data-bot-delegation-action-error="W-502"]')?.textContent,
		).toContain("Host disconnected");

		// DelegationChainCard Stop All failure -> inline chain alert
		const stopAllBtn = document.querySelector<HTMLButtonElement>("[data-bot-delegation-stop-all]");
		await act(async () => {
			stopAllBtn?.click();
		});
		await flush();
		expect(document.querySelector("[data-bot-delegation-chain-error]")?.textContent).toContain("Batch cancel denied");
	});
});
