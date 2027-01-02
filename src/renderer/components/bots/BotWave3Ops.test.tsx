import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotApproval,
	BotAutonomySnapshot,
	BotBriefing,
	BotConnectorItem,
	BotDelegation,
	BotFileWatch,
	BotGroup,
	BotMcpGrantCallLog,
	BotMcpGrantPublic,
	BotMigrationBundle,
	BotMigrationResult,
	BotProfile,
	BotRoutine,
	BotRun,
	BotWebhook,
	MessagingChannelConfig,
} from "../../../shared/bot-protocol";
import { defaultExecutiveSettings } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { type BotChannelStatusItem, useBotHostStore } from "../../stores/bot-host";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotBriefingArchiveModal } from "./BotBriefingArchiveModal";
import { BotConnectorCard, resetTrustedCatalogCacheForTests } from "./BotConnectorCard";
import { BotConnectorPopover } from "./BotConnectorPopover";
import { DelegationChainCard } from "./BotDelegationTopology";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotWaitingPopover } from "./BotWaitingPopover";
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

const SQUAD: BotGroup = {
	id: "grp-squad",
	name: "Ops Squad",
	notice: "Daily triage",
	memberIds: [CHIEF.id, WORKER.id],
	adminBotId: CHIEF.id,
	ownerBotId: CHIEF.id,
	mode: "admin",
	workDir: "/tmp/squad",
	createdAt: NOW - 8_000,
	updatedAt: NOW - 8_000,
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

function setControlValue(
	element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null,
	value: string,
): void {
	if (!element) throw new Error("Expected form control");
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	if (element.tagName === "SELECT") {
		for (const option of element.querySelectorAll("option")) {
			(option as HTMLOptionElement).selected = (option as HTMLOptionElement).value === value;
		}
		props?.onChange?.({ target: { value }, currentTarget: { value } });
		return;
	}
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	props?.onChange?.({ target: element, currentTarget: element });
}

function setCheckbox(element: HTMLInputElement | null, checked: boolean): void {
	if (!element) throw new Error("Expected checkbox input");
	element.checked = checked;
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	props?.onChange?.({ target: element, currentTarget: element });
}

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	useBotHostStore.setState(initialStoreState, true);
	resetTrustedCatalogCacheForTests();
	vi.restoreAllMocks();
});

describe("Wave 3 frontend-ui-ops regressions", () => {
	it("F-17: RoutinesPanel supports once schedule, IANA timezone, Advanced fields, group badge/jump, and trigger Edit/Test/Rotate", async () => {
		const createdRoutine: BotRoutine = {
			id: "rt-1",
			botId: CHIEF.id,
			name: "Standup",
			prompt: "Summarize PRs",
			schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Shanghai" },
			enabled: true,
			nextRunAt: NOW + 3_600_000,
			targetGroupId: SQUAD.id,
			createdAt: NOW,
			updatedAt: NOW,
		};
		const groupRun: BotRun = {
			id: "run-grp-1",
			botId: CHIEF.id,
			groupId: SQUAD.id,
			routineId: createdRoutine.id,
			trigger: "routine",
			state: "succeeded",
			createdAt: NOW - 120_000,
			startedAt: NOW - 120_000,
			endedAt: NOW - 60_000,
			error: null,
		};
		const watch: BotFileWatch = {
			id: "fw-1",
			botId: CHIEF.id,
			name: "Build Watcher",
			watchPath: "/tmp/chief",
			glob: "**/*.log",
			promptTemplate: "Check errors",
			enabled: true,
			cooldownSec: 15,
			lastFiredAt: null,
			createdAt: NOW,
			updatedAt: NOW,
		};
		const webhook: BotWebhook = {
			id: "wh-1",
			botId: CHIEF.id,
			name: "CI Hook",
			secretPreview: "whsec_***1234",
			promptTemplate: "Analyze CI",
			enabled: true,
			rateLimitPerMin: 20,
			lastFiredAt: null,
			createdAt: NOW,
			updatedAt: NOW,
		};

		const createRoutine = vi.fn(async () => createdRoutine);
		const requestJumpToRun = vi.fn();
		const updateFileWatch = vi.fn(async () => ({ ...watch, name: "Renamed Watcher" }));
		const testFileWatch = vi.fn(async () => ({
			ok: true,
			watchId: watch.id,
			matchedFiles: ["/tmp/chief/a.log", "/tmp/chief/b.log"],
			message: "Matched files",
		}));
		const updateWebhook = vi.fn(async () => ({ ...webhook, name: "CI Hook v2" }));
		const testWebhook = vi.fn(async () => ({ ok: true, webhookId: webhook.id, message: "Dispatched" }));
		const rotateWebhookSecret = vi.fn(async () => ({
			ok: true,
			webhook: { ...webhook, secretPreview: "whsec_***9999" },
			secret: "whsec_rotated_secret_value_xyz",
		}));

		useBotHostStore.setState({
			...initialStoreState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			groups: [SQUAD],
			routines: [createdRoutine],
			runs: [groupRun],
			createRoutine,
			requestJumpToRun,
			listFileWatches: vi.fn(async () => [watch]),
			updateFileWatch,
			testFileWatch,
			listWebhooks: vi.fn(async () => [webhook]),
			updateWebhook,
			testWebhook,
			rotateWebhookSecret,
		});

		await mount(<RoutinesPanel group={SQUAD} />);

		// Group routine badge & jump routing uses run.groupId / targetGroupId
		expect(document.querySelector(`[data-routine-group-badge="${SQUAD.id}"]`)?.textContent).toContain(SQUAD.name);
		const historyToggle = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(btn =>
			btn.textContent?.includes("1"),
		);
		await act(async () => {
			historyToggle?.click();
		});
		const jumpBtn = document.querySelector<HTMLButtonElement>(`[data-routine-run-jump="${groupRun.id}"]`);
		await act(async () => {
			jumpBtn?.click();
		});
		expect(requestJumpToRun).toHaveBeenCalledWith({ kind: "group", id: SQUAD.id }, groupRun.id);

		// Local File Watch availability hint + Test + Edit
		expect(document.querySelector("[data-triggers-availability-hint]")?.textContent).toContain("Local host");
		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-watch-test="${watch.id}"]`)?.click();
		});
		expect(testFileWatch).toHaveBeenCalledWith(watch.id);
		expect(document.querySelector(`[data-trigger-test-result="${watch.id}"]`)?.textContent).toContain("2 file");

		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-watch-edit="${watch.id}"]`)?.click();
		});
		await act(async () => {
			setControlValue(
				document.querySelector<HTMLInputElement>(`[data-watch-edit-name="${watch.id}"]`),
				"Renamed Watcher",
			);
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>(`[data-watch-edit-form="${watch.id}"]`)
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateFileWatch).toHaveBeenCalledWith(
			watch.id,
			expect.objectContaining({ name: "Renamed Watcher", watchPath: "/tmp/chief" }),
		);

		// Open Create Routine modal -> test timezone + Advanced fields + once schedule
		const newBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(btn =>
			btn.textContent?.includes("New"),
		);
		await act(async () => {
			newBtn?.click();
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("#routine-edit-name"), "Deploy Check");
			setControlValue(document.querySelector<HTMLTextAreaElement>("#routine-edit-prompt"), "Verify staging");
			setControlValue(document.querySelector<HTMLSelectElement>("#routine-edit-cadence"), "daily");
			setControlValue(document.querySelector<HTMLInputElement>("[data-routine-timezone]"), "Asia/Tokyo");
			setControlValue(document.querySelector<HTMLSelectElement>("[data-routine-target-group]"), SQUAD.id);
			setControlValue(document.querySelector<HTMLSelectElement>("[data-routine-misfire]"), "fire_once");
			setControlValue(
				document.querySelector<HTMLInputElement>("[data-routine-precheck-cmd]"),
				"git status --porcelain",
			);
			setControlValue(
				document.querySelector<HTMLInputElement>("[data-routine-precheck-argv]"),
				'["git","status","--porcelain"]',
			);
		});
		const pickModel = async (triggerSelector: string, modelId: string) => {
			await act(async () => {
				document.querySelector<HTMLButtonElement>(triggerSelector)?.click();
			});
			const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
			await act(async () => {
				setControlValue(searchInput, modelId);
			});
			const optionBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="listbox"] button')).find(b =>
				b.textContent?.includes(modelId),
			);
			await act(async () => {
				optionBtn?.click();
			});
		};
		await pickModel("[data-routine-model]", "anthropic/claude-sonnet-4");
		await pickModel("[data-routine-gate-model]", "anthropic/claude-haiku-4");
		const modalForm = document.querySelector<HTMLFormElement>('[role="dialog"] form');
		await act(async () => {
			modalForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createRoutine).toHaveBeenCalledWith(
			expect.objectContaining({
				botId: CHIEF.id,
				name: "Deploy Check",
				schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Tokyo" },
				targetGroupId: SQUAD.id,
				model: "anthropic/claude-sonnet-4",
				gateModel: "anthropic/claude-haiku-4",
				misfirePolicy: "fire_once",
				precheckCommand: "git status --porcelain",
				precheckArgv: ["git", "status", "--porcelain"],
			}),
		);

		// Also verify one-time ("once") schedule creation
		createRoutine.mockClear();
		await act(async () => {
			newBtn?.click();
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("#routine-edit-name"), "One-off Migration");
			setControlValue(document.querySelector<HTMLTextAreaElement>("#routine-edit-prompt"), "Run once");
			setControlValue(document.querySelector<HTMLSelectElement>("#routine-edit-cadence"), "once");
		});
		const futureDate = new Date(Date.now() + 2 * 60 * 60_000);
		const pad = (n: number) => String(n).padStart(2, "0");
		const futureLocal = `${futureDate.getFullYear()}-${pad(futureDate.getMonth() + 1)}-${pad(futureDate.getDate())}T${pad(futureDate.getHours())}:${pad(futureDate.getMinutes())}`;
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-routine-once-at]"), futureLocal);
		});
		const onceForm = document.querySelector<HTMLFormElement>('[role="dialog"] form');
		await act(async () => {
			onceForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createRoutine).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "One-off Migration",
				schedule: expect.objectContaining({ kind: "once", at: expect.any(Number) }),
			}),
		);

		// Switch to Remote mode -> test Webhook Test, Edit, and Rotate Secret
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				connection: { baseUrl: "https://remote.example", token: "tok" },
			});
		});
		expect(document.querySelector("[data-triggers-availability-hint]")?.textContent).toContain("Inbound webhooks");

		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-webhook-test="${webhook.id}"]`)?.click();
		});
		expect(testWebhook).toHaveBeenCalledWith(webhook.id);
		expect(document.querySelector(`[data-trigger-test-result="${webhook.id}"]`)?.textContent).toContain("Dispatched");

		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-webhook-edit="${webhook.id}"]`)?.click();
		});
		await act(async () => {
			setControlValue(
				document.querySelector<HTMLInputElement>(`[data-webhook-edit-name="${webhook.id}"]`),
				"CI Hook v2",
			);
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>(`[data-webhook-edit-form="${webhook.id}"]`)
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateWebhook).toHaveBeenCalledWith(webhook.id, expect.objectContaining({ name: "CI Hook v2" }));

		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-webhook-rotate="${webhook.id}"]`)?.click();
		});
		const confirmRotateBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			b => b.textContent?.includes("Rotate secret"),
		);
		await act(async () => {
			confirmRotateBtn?.click();
		});
		expect(rotateWebhookSecret).toHaveBeenCalledWith(webhook.id);
		expect(document.body.textContent).toContain("whsec_rotated_secret_value_xyz");
	});

	it("F-19, F-22/23, F-25, F-26: HostSettingsModal wires spend caps, symmetric migration export/import, channel routing/history, and MCP governance/snippets/port", async () => {
		const updateWorkspaceSettings = vi.fn(async patch => ({
			...useBotHostStore.getState().workspaceSettings,
			...patch,
		}));
		const exportedBundle: BotMigrationBundle = {
			version: 1,
			exportedAt: NOW,
			bots: [
				{
					sourceBotId: CHIEF.id,
					name: CHIEF.name,
					avatar: CHIEF.avatar,
					instructions: CHIEF.instructions,
					model: CHIEF.model,
					approvalMode: "smart-auto",
				},
			],
			groups: [],
			routines: [],
			memories: [],
		};
		const importResult: BotMigrationResult = {
			ok: true,
			botsCreated: 1,
			botsUpdated: 0,
			botsSkipped: 0,
			groupsSynced: 0,
			routinesSynced: 0,
			memoriesSynced: 0,
			messagesImported: 0,
			workspacesSynced: 0,
			agentSeedApplied: false,
			warnings: [],
			botIdMap: { [CHIEF.id]: "bot-imported" },
		};
		const exportMigrationBundle = vi.fn(async () => exportedBundle);
		const importMigrationBundle = vi.fn(async () => importResult);

		const existingGrant: BotMcpGrantPublic = {
			id: "grant-1",
			name: "Cursor Client",
			allowedActions: ["read_status", "chat"],
			allowedBotIds: [CHIEF.id],
			rateLimitPerHour: 30,
			maxConcurrent: 2,
			dailyBudgetUsd: 5,
			revokedAt: null,
			createdAt: NOW - 10_000,
			lastUsedAt: NOW - 1_000,
			dailySpendUsd: 0.42,
			callsLastHour: 7,
			activeInFlight: 2,
		};
		const grantLogs: BotMcpGrantCallLog[] = [
			{
				id: "log-1",
				grantId: existingGrant.id,
				botId: CHIEF.id,
				action: "chat",
				toolName: "ask_bot",
				ok: true,
				costUsd: 0.0125,
				durationMs: 320,
				createdAt: NOW - 500,
			},
		];
		const setMcpEnabled = vi.fn(async (enabled: boolean, port?: number) => {
			const next = {
				enabled,
				endpointUrl: enabled ? `http://127.0.0.1:${port ?? 18791}/mcp` : null,
				port: port ?? 18791,
				requestedPort: port ?? 18791,
				portConflictWarning: null,
				grants: [existingGrant],
			};
			useBotHostStore.setState({ mcpStatus: next });
			return next;
		});
		const updateMcpGrant = vi.fn(async (_id, patch) => ({ ...existingGrant, ...patch }));
		const listMcpGrantLogs = vi.fn(async () => grantLogs);

		const channel: MessagingChannelConfig = {
			id: "ch-tg-1",
			kind: "telegram",
			name: "Ops Telegram",
			enabled: true,
			botTokenConfigured: true,
			chatId: "123456",
			botIds: [CHIEF.id],
			eventTypes: ["briefing", "approval"],
			minTier: "proactive",
			updatedAt: NOW,
		};
		const channelStatus: BotChannelStatusItem = {
			id: channel.id,
			kind: "telegram",
			name: channel.name,
			enabled: true,
			running: true,
			inQuietHours: true,
			queuedBriefings: 3,
			queuedApprovals: 1,
			lastSentAt: new Date(NOW - 30_000).toISOString(),
			deliveryHistory: [
				{
					id: "dlv-1",
					ts: NOW - 10_000,
					kind: "briefing",
					ok: false,
					suppressed: "quiet_hours",
					botId: CHIEF.id,
					summary: "Overnight digest",
				},
			],
		};
		const execSettings = { ...defaultExecutiveSettings(), messagingChannels: [channel] };
		const updateExecutiveSettings = vi.fn(async patch => {
			const next = { ...execSettings, ...patch };
			useBotHostStore.setState({ executiveSettings: next });
			return next;
		});

		useBotHostStore.setState({
			...initialStoreState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			workspaceSettings: {
				defaultApprovalMode: "smart-auto",
				promptSuggestionsEnabled: true,
				dailySpendCapUsd: null,
				monthlySpendCapUsd: null,
				budgetAlertThresholds: [50, 80, 100],
			},
			executiveSettings: execSettings,
			channelStatuses: [channelStatus],
			mcpStatus: {
				enabled: false,
				endpointUrl: null,
				port: 18792,
				requestedPort: 18791,
				portConflictWarning: "Port 18791 was in use; bound to 18792 instead.",
				grants: [existingGrant],
			},
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadCompanionNodes: vi.fn(async () => []),
			loadExecutiveSettings: vi.fn(async () => execSettings),
			updateExecutiveSettings,
			loadChannelStatuses: vi.fn(async () => [channelStatus]),
			loadMcpStatus: vi.fn(async () => useBotHostStore.getState().mcpStatus),
			setMcpEnabled,
			updateMcpGrant,
			listMcpGrantLogs,
			updateWorkspaceSettings,
			exportMigrationBundle,
			importMigrationBundle,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		// 1. F-26 Spend Caps
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-spend-cap-daily]"), "25");
			setControlValue(document.querySelector<HTMLInputElement>("[data-spend-cap-monthly]"), "300");
			setControlValue(document.querySelector<HTMLInputElement>("[data-spend-cap-thresholds]"), "50, 80, 95");
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>("[data-host-spend-caps]")
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateWorkspaceSettings).toHaveBeenCalledWith({
			dailySpendCapUsd: 25,
			monthlySpendCapUsd: 300,
			budgetAlertThresholds: [50, 80, 95],
		});

		// 2. F-25 Symmetric Migration Export + Import
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-migration-bundle-toggle]")?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-migration-export-btn]")?.click();
		});
		expect(exportMigrationBundle).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-migration-export-summary]")?.textContent).toContain("1 bot");

		const fileInput = document.querySelector<HTMLInputElement>("[data-migration-import-file]");
		expect(fileInput).not.toBeNull();
		const fakeFile = {
			name: "backup.json",
			text: async () => JSON.stringify(exportedBundle),
		};
		const filePropsKey = Object.getOwnPropertyNames(fileInput).find(k => k.startsWith("__reactProps$"));
		const fileProps = filePropsKey
			? ((fileInput as unknown as Record<string, unknown>)[filePropsKey] as { onChange?: (e: object) => void })
			: undefined;
		await act(async () => {
			fileProps?.onChange?.({ target: { files: [fakeFile], value: "" } });
		});
		expect(document.querySelector("[data-migration-import-preview]")?.textContent).toContain("backup.json");
		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-migration-conflict-strategy]"), "skip");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-migration-import-submit]")?.click();
		});
		expect(importMigrationBundle).toHaveBeenCalledWith(
			expect.objectContaining({ version: 1 }),
			expect.objectContaining({ conflictStrategy: "skip" }),
		);
		expect(document.querySelector("[data-migration-import-result]")).not.toBeNull();

		// 3. F-22/23 External Channels badges, delivery history, and routing filter edit
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-channels-toggle]")?.click();
		});
		expect(document.querySelector(`[data-channel-quiet-hours="${channel.id}"]`)).not.toBeNull();
		expect(document.querySelector(`[data-channel-queued-briefings="${channel.id}"]`)?.textContent).toContain("3");
		expect(document.querySelector(`[data-channel-queued-approvals="${channel.id}"]`)?.textContent).toContain("1");
		expect(document.querySelector(`[data-channel-last-sent="${channel.id}"]`)).not.toBeNull();

		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-channel-delivery-history-toggle="${channel.id}"]`)?.click();
		});
		expect(document.querySelector('[data-channel-delivery-record="dlv-1"]')?.textContent).toContain("quiet_hours");

		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-executive-channel-edit="${channel.id}"]`)?.click();
		});
		await act(async () => {
			setCheckbox(document.querySelector<HTMLInputElement>(`[data-channel-edit-filter-bot="${WORKER.id}"]`), true);
			setCheckbox(
				document.querySelector<HTMLInputElement>('[data-channel-edit-filter-event="human_request"]'),
				true,
			);
			setControlValue(document.querySelector<HTMLSelectElement>("[data-channel-edit-filter-min-tier]"), "urgent");
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>(`[data-executive-edit-channel-form="${channel.id}"]`)
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateExecutiveSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				messagingChannels: [
					expect.objectContaining({
						id: channel.id,
						botIds: [CHIEF.id, WORKER.id],
						eventTypes: ["briefing", "approval", "human_request"],
						minTier: "urgent",
					}),
				],
			}),
		);

		// 4. F-19 MCP Local port, portConflictWarning, Stopped badge, live badges, Edit, Call Log, 5-client Snippets
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-host-mcp-toggle]")?.click();
		});
		expect(document.querySelector("[data-mcp-stopped-badge]")).not.toBeNull();
		expect(document.querySelector("[data-mcp-port-conflict-warning]")?.textContent).toContain("18791");

		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-mcp-local-port]"), "19888");
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-mcp-apply-port]")?.click();
		});
		expect(setMcpEnabled).toHaveBeenCalledWith(false, 19888);

		expect(document.querySelector(`[data-mcp-grant-spend="${existingGrant.id}"]`)?.textContent).toContain("$0.42");
		expect(document.querySelector(`[data-mcp-grant-calls="${existingGrant.id}"]`)?.textContent).toContain("7/30");
		expect(document.querySelector(`[data-mcp-grant-inflight="${existingGrant.id}"]`)?.textContent).toContain("2");

		// Edit existing grant with multi-bot checkboxes
		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-mcp-edit="${existingGrant.id}"]`)?.click();
		});
		await act(async () => {
			setControlValue(
				document.querySelector<HTMLInputElement>(`[data-mcp-edit-name="${existingGrant.id}"]`),
				"Cursor Pro",
			);
			setCheckbox(document.querySelector<HTMLInputElement>(`[data-mcp-edit-bot-option="${WORKER.id}"]`), true);
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>(`[data-mcp-edit-form="${existingGrant.id}"]`)
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateMcpGrant).toHaveBeenCalledWith(
			existingGrant.id,
			expect.objectContaining({
				name: "Cursor Pro",
				allowedBotIds: [CHIEF.id, WORKER.id],
			}),
		);

		// Expand Call Log
		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-mcp-logs-toggle="${existingGrant.id}"]`)?.click();
		});
		expect(listMcpGrantLogs).toHaveBeenCalledWith(existingGrant.id, 50);
		expect(document.querySelector('[data-mcp-log-entry="log-1"]')?.textContent).toContain("ask_bot");

		// Existing grant 5-client snippets (Claude Code CLI & Codex TOML)
		await act(async () => {
			document.querySelector<HTMLButtonElement>(`[data-mcp-snippet-toggle="${existingGrant.id}"]`)?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-mcp-existing-client-tab="claude-code"]')?.click();
		});
		expect(document.querySelector(`[data-mcp-existing-snippet-code="${existingGrant.id}"]`)?.textContent).toContain(
			"claude mcp add --transport http omp-bot",
		);
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-mcp-existing-client-tab="codex"]')?.click();
		});
		expect(document.querySelector(`[data-mcp-existing-snippet-code="${existingGrant.id}"]`)?.textContent).toContain(
			"[mcp_servers.omp_bot]",
		);
	});

	it("F-10 & F-15: BotSettingsPanel, CreateBotDialog, and CreateGroupDialog expose thinkingLevel, workDir, actMode, approvalTimeoutSec, Promote Ephemeral, and Stop/Start", async () => {
		const updateBot = vi.fn(async (_id, patch) => ({ ...WORKER, ...patch }));
		const updateGroup = vi.fn(async (_id, patch) => ({ ...SQUAD, ...patch }));
		const stopBot = vi.fn(async () => ({ ...WORKER, status: "stopped" as const }));
		const startBot = vi.fn(async () => ({ ...WORKER, status: "ready" as const }));
		const createBot = vi.fn(async () => WORKER);
		const createGroup = vi.fn(async () => SQUAD);

		useBotHostStore.setState({
			...initialStoreState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			groups: [SQUAD],
			updateBot,
			updateGroup,
			stopBot,
			startBot,
			createBot,
			createGroup,
		});

		await mount(<BotSettingsPanel activeBot={WORKER} activeGroup={SQUAD} />);

		// Promote ephemeral worker
		expect(document.querySelector("[data-bot-ephemeral-banner]")).not.toBeNull();
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-promote-standing]")?.click();
		});
		expect(updateBot).toHaveBeenCalledWith(WORKER.id, { ephemeral: false });

		// Stop bot
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-stop-start-toggle]")?.click();
		});
		expect(stopBot).toHaveBeenCalledWith(WORKER.id);

		// Edit thinkingLevel, workDir, actMode, approvalTimeoutSec
		updateBot.mockClear();
		await act(async () => {
			setControlValue(document.querySelector<HTMLSelectElement>("[data-bot-thinking-level]"), "high");
			setControlValue(document.querySelector<HTMLInputElement>("[data-bot-workdir-input]"), "/tmp/new-worker");
			setControlValue(document.querySelector<HTMLSelectElement>("[data-bot-act-mode]"), "on");
			setControlValue(document.querySelector<HTMLInputElement>("[data-bot-approval-timeout]"), "900");
		});
		const saveBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).filter(
			b => b.textContent?.trim() === "Save",
		);
		await act(async () => {
			saveBtns[0]?.click();
		});
		expect(updateBot).toHaveBeenCalledWith(
			WORKER.id,
			expect.objectContaining({
				thinkingLevel: "high",
				workDir: "/tmp/new-worker",
				actMode: "on",
				approvalTimeoutSec: 900,
			}),
		);

		// Edit group workDir
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>("[data-group-workdir]"), "/tmp/new-squad");
		});
		await act(async () => {
			saveBtns[1]?.click();
		});
		expect(updateGroup).toHaveBeenCalledWith(SQUAD.id, expect.objectContaining({ workDir: "/tmp/new-squad" }));

		// Start bot when stopped
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotSettingsPanel activeBot={{ ...WORKER, status: "stopped" }} activeGroup={null} />
				</I18nProvider>,
			);
		});
		expect(document.querySelector("[data-bot-stopped-badge]")).not.toBeNull();
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-stop-start-toggle]")?.click();
		});
		expect(startBot).toHaveBeenCalledWith(WORKER.id);

		// CreateBotDialog with thinkingLevel + workDir
		await act(async () => {
			root?.render(
				<I18nProvider>
					<CreateBotDialog open onClose={vi.fn()} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			setControlValue(
				document.querySelector<HTMLInputElement>('input[placeholder="e.g. Research assistant"]'),
				"Deep",
			);
			setControlValue(document.querySelector<HTMLSelectElement>("[data-bot-create-thinking-level]"), "xhigh");
			setControlValue(document.querySelector<HTMLInputElement>("[data-bot-create-workdir]"), "/tmp/deep");
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>('[role="dialog"] form')
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createBot).toHaveBeenCalledWith(
			expect.objectContaining({ name: "Deep", thinkingLevel: "xhigh", workDir: "/tmp/deep" }),
		);

		// CreateGroupDialog with workDir
		await act(async () => {
			root?.render(
				<I18nProvider>
					<CreateGroupDialog open onClose={vi.fn()} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			setControlValue(document.querySelector<HTMLInputElement>('input[placeholder="e.g. Release squad"]'), "Alpha");
			setControlValue(document.querySelector<HTMLInputElement>("[data-group-create-workdir]"), "/tmp/alpha");
		});
		await act(async () => {
			document
				.querySelector<HTMLFormElement>('[role="dialog"] form')
				?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createGroup).toHaveBeenCalledWith(expect.objectContaining({ name: "Alpha", workDir: "/tmp/alpha" }));
	});

	it("F-16: DelegationCard, DelegationChainCard, and BotActivityPanel wire Retry on failed/cancelled delegations", async () => {
		const failedDel: BotDelegation = {
			id: "del-1",
			workRef: "W-101",
			fromBotId: CHIEF.id,
			toBotId: WORKER.id,
			goal: "Run smoke suite",
			state: "failed",
			result: "Timed out",
			createdAt: NOW - 3_000,
			updatedAt: NOW - 1_000,
		};
		const cancelledDel: BotDelegation = {
			id: "del-2",
			workRef: "W-102",
			fromBotId: CHIEF.id,
			toBotId: WORKER.id,
			goal: "Fetch metrics",
			state: "cancelled",
			result: null,
			createdAt: NOW - 2_000,
			updatedAt: NOW - 500,
		};
		const retryDelegation = vi.fn(async (workRef: string) => ({
			ok: true,
			workRef: `${workRef}-retry`,
			previousWorkRef: workRef,
		}));
		useBotHostStore.setState({
			...initialStoreState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			delegations: [failedDel, cancelledDel],
			retryDelegation,
		});

		const botsById = new Map([
			[CHIEF.id, CHIEF],
			[WORKER.id, WORKER],
		]);

		await mount(
			<div>
				<DelegationCard delegation={failedDel} fromBot={CHIEF} toBot={WORKER} mode="compact" />
				<DelegationCard delegation={cancelledDel} fromBot={CHIEF} toBot={WORKER} mode="detailed" />
				<DelegationChainCard delegations={[failedDel]} botsById={botsById} mode="detailed" approvals={[]} />
				<BotActivityPanel botId={CHIEF.id} initialTab="delegations" />
			</div>,
		);

		const cardRetries = document.querySelectorAll<HTMLButtonElement>('[data-bot-delegation-retry="W-101"]');
		expect(cardRetries.length).toBeGreaterThanOrEqual(2);
		await act(async () => {
			cardRetries[0]?.click();
		});
		expect(retryDelegation).toHaveBeenCalledWith("W-101");

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-bot-delegation-retry="W-102"]')?.click();
		});
		expect(retryDelegation).toHaveBeenCalledWith("W-102");

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-activity-delegation-retry="W-101"]')?.click();
		});
		expect(retryDelegation).toHaveBeenCalledTimes(3);
	});

	it("F-32: BotBriefingArchiveModal filters silent_log + search + marks all read, and opens from BotAutonomyMonitor & BotWaitingPopover", async () => {
		const silentBriefing: BotBriefing = {
			id: "br-silent",
			botId: CHIEF.id,
			tier: "silent_log",
			title: "Overnight Quiet Log",
			summary: "Queued during quiet hours",
			bodyMd: "Detailed overnight log",
			topicTags: ["nightly"],
			deliveredAt: null,
			readAt: null,
			rating: 0,
			createdAt: NOW - 2_000,
		};
		const urgentBriefing: BotBriefing = {
			id: "br-urgent",
			botId: WORKER.id,
			tier: "urgent",
			title: "Disk Alert",
			summary: "Disk at 95%",
			bodyMd: "Clean up artifacts",
			topicTags: ["infra"],
			deliveredAt: NOW - 1_000,
			readAt: null,
			rating: 0,
			createdAt: NOW - 1_000,
		};
		const pendingApproval: BotApproval = {
			id: "ap-1",
			botId: CHIEF.id,
			runId: "run-1",
			title: "Approve deploy",
			body: "Deploy v2",
			options: ["Allow", "Deny"],
			state: "pending",
			createdAt: NOW,
			resolvedAt: null,
		};
		const snapshot: BotAutonomySnapshot = {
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
		const loadBriefings = vi.fn(async () => [silentBriefing, urgentBriefing]);
		const markAllBriefingsRead = vi.fn(async () => ({ ok: true, count: 2 }));

		useBotHostStore.setState({
			...initialStoreState,
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			bots: [CHIEF, WORKER],
			briefings: [silentBriefing, urgentBriefing],
			autonomySnapshot: snapshot,
			loadAutonomySnapshot: vi.fn(async () => snapshot),
			loadBriefings,
			markAllBriefingsRead,
		});

		// Direct archive filtering & mark-all-read
		await mount(<BotBriefingArchiveModal open onClose={vi.fn()} />);
		expect(document.querySelector('[data-briefing-archive-item="br-silent"]')).not.toBeNull();
		expect(document.querySelector('[data-briefing-archive-item="br-urgent"]')).not.toBeNull();

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-briefing-tier-filter="silent_log"]')?.click();
		});
		expect(document.querySelector('[data-briefing-archive-item="br-silent"]')).not.toBeNull();
		expect(document.querySelector('[data-briefing-archive-item="br-urgent"]')).toBeNull();

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-briefing-tier-filter="all"]')?.click();
			setControlValue(document.querySelector<HTMLInputElement>("[data-briefing-archive-search]"), "nightly");
		});
		expect(document.querySelector('[data-briefing-archive-item="br-silent"]')).not.toBeNull();
		expect(document.querySelector('[data-briefing-archive-item="br-urgent"]')).toBeNull();

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-briefing-mark-all-read]")?.click();
		});
		expect(markAllBriefingsRead).toHaveBeenCalledWith(undefined);

		// Accessible from BotAutonomyMonitor
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotAutonomyMonitor />
				</I18nProvider>,
			);
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-autonomy-briefing-archive]")?.click();
		});
		expect(document.querySelector("[data-briefing-archive-modal]")).not.toBeNull();

		// Accessible from BotWaitingPopover
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BotWaitingPopover
						bots={[CHIEF, WORKER]}
						groups={[]}
						approvals={[pendingApproval]}
						deferredApprovals={[]}
						humanRequests={[]}
						routineProposals={[]}
						delegations={[]}
						onSelectTarget={vi.fn()}
					/>
				</I18nProvider>,
			);
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-bot-waiting-trigger]")?.click();
		});
		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-waiting-open-briefings]")?.click();
		});
		expect(document.querySelector("[data-briefing-archive-modal]")).not.toBeNull();
	});

	it("F-27: BotConnectorCard & BotConnectorPopover display accurate Docker vs Host scope badge and expandable persistent tool list", async () => {
		const mcpItem: BotConnectorItem = {
			itemType: "mcp",
			id: "github-mcp",
			name: "GitHub",
			transport: "http",
			target: "https://mcp.github.example",
			installed: true,
			enabled: true,
			status: "connected",
			toolCount: 2,
		};
		const runConnectorAction = vi.fn(async () => ({
			ok: true,
			message: "Healthy",
			toolNames: ["list_issues", "create_pr"],
			durationMs: 22,
		}));

		// Docker host -> "Per-bot container"
		useBotHostStore.setState({
			...initialStoreState,
			hostMode: "local-docker",
			hostBackend: "docker",
			hostCapabilities: [],
			connectorSnapshotBotId: CHIEF.id,
			connectorSnapshot: {
				query: "",
				items: [mcpItem],
				connectedCount: 1,
				installedPluginCount: 0,
				marketplaceCount: 0,
			},
			searchConnectors: vi.fn(async () => useBotHostStore.getState().connectorSnapshot!),
			runConnectorAction,
		});

		await mount(
			<div>
				<BotConnectorPopover open botId={CHIEF.id} onClose={vi.fn()} />
				<BotConnectorCard botId={CHIEF.id} items={[mcpItem]} />
			</div>,
		);
		const dockerBadges = document.querySelectorAll('[data-connector-scope="per-bot-container"]');
		expect(dockerBadges.length).toBe(2);
		expect(dockerBadges[0]?.textContent).toContain("Per-bot container");

		// Trigger Test -> discovers toolNames -> dismiss transient banner -> persistent Tools(2) toggle still works!
		const testBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Test connection"]');
		await act(async () => {
			testBtn?.click();
		});
		const dismissBtn = document.querySelector<HTMLButtonElement>(
			'[data-bot-connector-feedback="ok"] button[aria-label="Close"]',
		);
		await act(async () => {
			dismissBtn?.click();
		});
		const toolsToggle = document.querySelector<HTMLButtonElement>('[data-bot-connector-tools-toggle="github-mcp"]');
		expect(toolsToggle?.textContent).toContain("Tools (2)");
		await act(async () => {
			toolsToggle?.click();
		});
		const toolsList = document.querySelector('[data-bot-connector-tools-list="github-mcp"]');
		expect(toolsList?.textContent).toContain("list_issues");
		expect(toolsList?.textContent).toContain("create_pr");

		// Switch to Local host -> "Shared on host"
		await act(async () => {
			useBotHostStore.setState({ hostMode: "local", hostBackend: "local" });
		});
		const hostBadges = document.querySelectorAll('[data-connector-scope="shared-on-host"]');
		expect(hostBadges.length).toBe(2);
		expect(hostBadges[0]?.textContent).toContain("Shared on host");
	});
});
