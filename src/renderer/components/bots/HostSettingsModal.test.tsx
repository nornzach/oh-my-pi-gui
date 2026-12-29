import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_HOST_APP_VERSION } from "../../../shared/bot-host-version";
import type { BotBriefing, BotGroup, BotProfile, UpdateSavedRemoteHostPatch } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotConnectionBadge, BotConnectionBanner, BotStateLabel } from "./BotFeedback";
import { BotInlineBriefingMessage } from "./BotInlineExecutiveCard";
import { BotComposerQuickControls } from "./BotMessageActions";
import { GroupChatPanel } from "./GroupChatPanel";
import { HostSettingsModal } from "./HostSettingsModal";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

const initialState = useBotHostStore.getState();
let container: HTMLDivElement;
let root: Root | null;

async function mount(node: ReactElement) {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root?.render(<I18nProvider>{node}</I18nProvider>);
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	useBotHostStore.setState(initialState, true);
});

describe("HostSettingsModal", () => {
	it("shows unified host switcher with native badge, one-click upgrade, local bot sync with warnings, and translated delete dialog", async () => {
		const upgradeRemoteHost = vi.fn(async () => ({
			ok: true,
			status: "upgraded" as const,
			message: "Remote host upgraded and reconnected.",
		}));
		const syncLocalBotsToRemote = vi.fn(async () => ({
			ok: true,
			botsCreated: 2,
			botsUpdated: 1,
			botsSkipped: 0,
			groupsSynced: 1,
			routinesSynced: 2,
			memoriesSynced: 5,
			messagesImported: 3,
			workspacesSynced: 2,
			agentSeedApplied: true,
			warnings: ['Skipped workspace for "Repo Bot": external folder.'],
			botIdMap: {},
		}));

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			connectionState: "connected",
			connection: { baseUrl: "https://mac-mini.example.com", token: "tok" },
			hostCapabilities: ["smart-auto", "host-upgrade", "native-host"],
			savedRemoteHosts: [
				{
					id: "host-1",
					name: "Mac Mini",
					baseUrl: "https://mac-mini.example.com",
					backend: "native",
					sshHost: "100.64.0.9",
					sshUser: "zach",
					sshPort: 22,
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			upgradeRemoteHost,
			syncLocalBotsToRemote,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		expect(document.body.textContent).toContain("Mac Mini");
		expect(document.body.textContent).toContain("Native Host");
		expect(document.querySelector('input[placeholder="ABCD-1234"]')).toBeNull();

		// Outdated host shows Upgrade button directly without re-entering SSH or password.
		const upgradeBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Upgrade",
		);
		expect(upgradeBtn).toBeDefined();
		await act(async () => {
			upgradeBtn?.click();
		});
		expect(upgradeRemoteHost).toHaveBeenCalledWith("host-1");
		expect(document.body.textContent).toContain("Remote host upgraded and reconnected.");

		// Older v2 host missing seed-merge-v2 MUST still show Upgrade button.
		await act(async () => {
			useBotHostStore.setState({
				hostCapabilities: ["smart-auto", "host-upgrade", "migration-import"],
			});
		});
		expect(
			Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Upgrade"),
		).toBeDefined();

		// Older v2 host missing executive-chief MUST still show Upgrade button.
		await act(async () => {
			useBotHostStore.setState({
				hostCapabilities: [
					"smart-auto",
					"host-upgrade",
					"migration-import",
					"seed-merge-v2",
					"migration-ecosystem-v2",
					"fork-omp-rpc",
					"native-host",
				],
			});
		});
		expect(
			Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Upgrade"),
		).toBeDefined();

		// Live host with all capabilities but missing appVersion (pre-semver build) MUST still show Upgrade button!
		await act(async () => {
			useBotHostStore.setState({
				hostAppVersion: null,
				hostCapabilities: [
					"smart-auto",
					"host-upgrade",
					"migration-import",
					"seed-merge-v2",
					"migration-ecosystem-v2",
					"fork-omp-rpc",
					"executive-chief",
					"companion-bridge",
					"channels",
					"native-host",
				],
			});
		});
		expect(
			Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Upgrade"),
		).toBeDefined();
		expect(document.body.textContent).toContain("Update available");

		// Live host reporting an older semver appVersion (1.10.0 < current) MUST show version badge AND Upgrade button!
		await act(async () => {
			useBotHostStore.setState({
				hostAppVersion: "1.10.0",
			});
		});
		expect(document.body.textContent).toContain("v1.10.0");
		expect(
			Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Upgrade"),
		).toBeDefined();

		// Once upgraded to current appVersion + full capabilities, prominent Upgrade button hides,
		// real version badge displays, and quiet manual upgrade icon remains available!
		await act(async () => {
			useBotHostStore.setState({
				hostAppVersion: BOT_HOST_APP_VERSION,
				hostGitCommit: "2b22cd3",
			});
		});
		expect(
			Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === "Upgrade"),
		).toBeUndefined();
		expect(document.body.textContent).toContain(`v${BOT_HOST_APP_VERSION}`);
		const manualUpgradeBtn = document.querySelector<HTMLButtonElement>("[data-manual-upgrade-btn]");
		expect(manualUpgradeBtn).not.toBeNull();
		await act(async () => {
			manualUpgradeBtn?.click();
		});
		expect(upgradeRemoteHost).toHaveBeenCalledTimes(2);

		// Open Sync Local Bots sheet and verify summary + messages count + warnings rendering.
		const syncBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Sync Local Bots"),
		);
		await act(async () => {
			syncBtn?.click();
		});
		const startSyncBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Start Sync"),
		);
		await act(async () => {
			startSyncBtn?.click();
		});
		expect(document.body.textContent).toContain("Synced: 3 bots, 1 groups, 2 routines, 5 memories, 2 workspaces.");
		expect(document.body.textContent).toContain("3 messages imported.");
		expect(document.body.textContent).toContain('Skipped workspace for "Repo Bot"');

		// Clicking Delete opens ConfirmDialog with real translated copy (no raw bots.removeHost* keys!).
		const deleteBtn = document.querySelector('button[aria-label="Delete"]') as HTMLButtonElement | null;
		expect(deleteBtn).not.toBeNull();
		await act(async () => {
			deleteBtn?.click();
		});
		expect(document.body.textContent).not.toContain("bots.removeHostTitle");
		expect(document.body.textContent).not.toContain("bots.removeHostConfirm");
		expect(document.body.textContent).toContain("Mac Mini");
	});

	it("renders orphaned active remote connection and does not show Connected badge for stopped local-docker", async () => {
		const disconnect = vi.fn();
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			connectionState: "connected",
			connection: { baseUrl: "https://orphan.example.com", token: "tok" },
			hostCapabilities: [
				"smart-auto",
				"migration-import",
				"seed-merge-v2",
				"migration-ecosystem-v2",
				"fork-omp-rpc",
				"executive-chief",
			],
			savedRemoteHosts: [],
			loadSavedRemoteHosts: vi.fn(async () => []),
			disconnect,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);
		expect(document.body.textContent).toContain("https://orphan.example.com");
		expect(document.body.textContent).toContain("Disconnect");
		expect(document.body.textContent).not.toContain("No remote hosts yet");

		// Switch store to stopped local-docker: must NOT show Connected badge.
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "local-docker",
				connectionState: "disconnected",
				connection: null,
				dockerStatus: {
					available: true,
					runtime: "docker",
					running: false,
					imageReady: true,
					hostUrl: null,
					pairingCode: null,
					error: null,
				},
			});
		});
		expect(document.body.textContent).not.toContain("Connected");
	});

	it("never traps the user when a remote host is connecting/offline/upgrading and does not flash legacy banner before bootstrap", async () => {
		const onClose = vi.fn();
		const switchHostMode = vi.fn(async () => {});
		const disconnect = vi.fn();
		const cancelRemoteUpgrade = vi.fn(() => {
			useBotHostStore.setState({ remoteUpgradingHostId: null });
		});
		const neverResolvingConnect = vi.fn(() => Promise.withResolvers<void>().promise);

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: null,
			hostBootstrapLoaded: false,
			connectionState: "connecting",
			connecting: true,
			connected: false,
			connection: { baseUrl: "http://100.90.162.47:8080", token: "tok" },
			hostCapabilities: [],
			remoteUpgradingHostId: "host-dead",
			savedRemoteHosts: [
				{
					id: "host-dead",
					name: "100.90.162.47",
					baseUrl: "http://100.90.162.47:8080",
					lastConnectedAt: Date.now(),
				},
				{
					id: "host-good",
					name: "Backup Mac",
					baseUrl: "https://backup.example.com",
					lastConnectedAt: Date.now() - 1000,
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			connectSavedRemoteHost: neverResolvingConnect,
			switchHostMode,
			disconnect,
			cancelRemoteUpgrade,
		});

		await mount(<HostSettingsModal open onClose={onClose} />);

		// Must NOT flash legacy host v1 banner while connecting / before bootstrap finishes.
		expect(document.body.textContent).not.toContain("protocol v1");
		expect(document.body.textContent).not.toContain("Older Bot Host");

		// Modal close button MUST remain clickable even while upgrading/connecting.
		const closeBtn = document.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null;
		expect(closeBtn).not.toBeNull();
		await act(async () => {
			closeBtn?.click();
		});
		expect(onClose).toHaveBeenCalledTimes(1);

		// While upgrade is in flight, other saved host Connect button is guarded by remoteActionBusy.
		const connectWhileUpgrading = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Connect",
		) as HTMLButtonElement | undefined;
		expect(connectWhileUpgrading).toBeDefined();
		expect(connectWhileUpgrading?.disabled).toBe(true);

		// Cancel upgrade button MUST be visible and clickable.
		const cancelBtns = Array.from(document.querySelectorAll("button")).filter(
			btn => btn.textContent?.trim() === "Cancel",
		);
		expect(cancelBtns.length).toBeGreaterThanOrEqual(1);
		await act(async () => {
			cancelBtns[0]?.click();
		});
		expect(cancelRemoteUpgrade).toHaveBeenCalledTimes(1);

		// Local (Zero-Docker) escape hatch MUST NOT be disabled and switches immediately.
		const localBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Local (Zero-Docker)"),
		) as HTMLButtonElement | undefined;
		expect(localBtn).toBeDefined();
		expect(localBtn?.disabled).toBe(false);
		await act(async () => {
			localBtn?.click();
		});
		expect(switchHostMode).toHaveBeenCalledWith("local");

		// Once upgrade is cancelled, other saved host Connect button MUST NOT be disabled while host-dead is hanging.
		const connectOtherBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Connect",
		) as HTMLButtonElement | undefined;
		expect(connectOtherBtn).toBeDefined();
		expect(connectOtherBtn?.disabled).toBe(false);
	});

	it("matches failover connections (http://sshHost:hostPort and publicUrl) to saved hosts without orphaned duplicate cards", async () => {
		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "http://100.64.0.9:8080", token: "tok" },
			hostCapabilities: [
				"smart-auto",
				"migration-import",
				"seed-merge-v2",
				"migration-ecosystem-v2",
				"fork-omp-rpc",
				"executive-chief",
				"native-host",
			],
			savedRemoteHosts: [
				{
					id: "host-failover",
					name: "Mac Mini",
					baseUrl: "https://dead-tunnel.trycloudflare.com",
					publicUrl: "https://bots.example.com",
					sshHost: "100.64.0.9",
					hostPort: 8080,
					backend: "native",
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
		});

		await mount(
			<>
				<BotConnectionBadge />
				<HostSettingsModal open onClose={vi.fn()} />
			</>,
		);

		// Friendly host name is shown in BotConnectionBadge instead of raw IP.
		expect(document.body.textContent).toContain("Mac Mini");
		// No synthetic orphaned active connection card ("Remote Bot Host paired" with raw IP) is rendered alongside Mac Mini.
		expect(document.body.textContent).not.toContain("http://100.64.0.9:8080");
		expect(document.querySelectorAll('button[aria-label="Delete"]').length).toBe(1);
		// Disconnect action appears inside the matched saved host card (meaning isSelected is true).
		expect(document.body.textContent).toContain("Disconnect");
	});

	it("calls cancelRemoteUpgrade from inline SSH upgrade progress and suppresses error banner on cancelled upgrade", async () => {
		const deferred = Promise.withResolvers<{
			ok: boolean;
			status: "restarting" | "upgraded" | "needs_ssh" | "cancelled" | "failed";
			message: string;
		}>();
		const upgradeRemoteHost = vi.fn(() => deferred.promise);
		const cancelRemoteDeploy = vi.fn(async () => {});
		const cancelRemoteUpgrade = vi.fn(() => {
			useBotHostStore.setState({ remoteUpgradingHostId: null, remoteDeploying: false });
			deferred.resolve({ ok: false, status: "cancelled", message: "Cancel" });
		});

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://mac-mini.example.com", token: "tok" },
			hostCapabilities: ["smart-auto"],
			savedRemoteHosts: [
				{
					id: "host-1",
					name: "Mac Mini",
					baseUrl: "https://mac-mini.example.com",
					backend: "native",
					sshHost: "100.64.0.9",
					sshUser: "zach",
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			upgradeRemoteHost,
			cancelRemoteUpgrade,
			cancelRemoteDeploy,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		const upgradeBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Upgrade",
		);
		expect(upgradeBtn).toBeDefined();

		await act(async () => {
			upgradeBtn?.click();
			// Simulate SSH fallback progress active in store.
			useBotHostStore.setState({
				remoteUpgradingHostId: "host-1",
				remoteDeploying: true,
				remoteDeployProgress: {
					phase: "starting-services",
					message: "Upgrading…",
					percent: 50,
					timestamp: Date.now(),
				},
			});
		});

		const cancelBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Cancel",
		);
		expect(cancelBtn).toBeDefined();
		await act(async () => {
			cancelBtn?.click();
			await deferred.promise;
		});

		expect(cancelRemoteUpgrade).toHaveBeenCalledTimes(1);
		expect(cancelRemoteDeploy).not.toHaveBeenCalled();
		expect(document.querySelector("[data-bot-action-error]")).toBeNull();
	});

	it("probes saved host /health in parallel to display latency and supports cancelling an in-flight switch", async () => {
		const originalFetch = globalThis.fetch;
		const cancelHostSwitch = vi.fn();
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "https://mac-studio.example.com/health") {
				return new Response(JSON.stringify({ ok: true, hostBackend: "native" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			throw new Error("unreachable");
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				switchingHostId: "host-switching",
				savedRemoteHosts: [
					{
						id: "host-live",
						name: "Mac Studio",
						baseUrl: "https://mac-studio.example.com",
						lastConnectedAt: Date.now(),
					},
					{
						id: "host-switching",
						name: "Slow VPS",
						baseUrl: "http://100.90.162.47:8080",
						lastConnectedAt: Date.now() - 1000,
					},
				],
				loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
				cancelHostSwitch,
			});

			await mount(<HostSettingsModal open onClose={vi.fn()} />);
			await vi.waitFor(() => {
				expect(document.body.textContent).toMatch(/\d+ms/);
				expect(document.body.textContent).toContain("Native Host");
			});

			// Switching card renders an inline Cancel button instead of locking the modal.
			const cancelBtn = Array.from(document.querySelectorAll("button")).find(
				btn => btn.textContent?.trim() === "Cancel",
			);
			expect(cancelBtn).toBeDefined();
			await act(async () => {
				cancelBtn?.click();
			});
			expect(cancelHostSwitch).toHaveBeenCalledTimes(1);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("ignores stale upgrade callbacks after close, guards Docker Stop on remoteActionBusy, and defaults Docker port to 18780", async () => {
		const deferredUpgrade = Promise.withResolvers<{
			ok: boolean;
			status: "restarting" | "upgraded" | "needs_ssh" | "cancelled" | "failed";
			message: string;
		}>();
		const upgradeRemoteHost = vi.fn(() => deferredUpgrade.promise);

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://mac-mini.example.com", token: "tok" },
			hostCapabilities: ["smart-auto"],
			remoteUpgradingHostId: null,
			savedRemoteHosts: [
				{
					id: "host-1",
					name: "Mac Mini",
					baseUrl: "https://mac-mini.example.com",
					backend: "native",
					lastConnectedAt: Date.now(),
				},
			],
			dockerStatus: {
				available: true,
				runtime: "docker",
				running: true,
				imageReady: true,
				hostUrl: "http://127.0.0.1",
				pairingCode: null,
				error: null,
			},
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			refreshDockerStatus: vi.fn(async () => useBotHostStore.getState().dockerStatus),
			upgradeRemoteHost,
		});

		const onClose = vi.fn();
		await mount(<HostSettingsModal open onClose={onClose} />);

		// Expand Local Docker section: port fallback is 18780 (not 8080 or 4195), and Stop button disables during remoteActionBusy.
		const dockerToggle = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Local Docker"),
		);
		await act(async () => {
			dockerToggle?.click();
		});
		expect(document.body.textContent).toContain("18780");
		expect(document.body.textContent).not.toContain("4195");

		await act(async () => {
			useBotHostStore.setState({ remoteDeploying: true });
		});
		const stopDockerBtn = Array.from(document.querySelectorAll("button")).find(btn =>
			btn.textContent?.includes("Stop Local Docker"),
		) as HTMLButtonElement | undefined;
		expect(stopDockerBtn).toBeDefined();
		expect(stopDockerBtn?.disabled).toBe(true);

		await act(async () => {
			useBotHostStore.setState({ remoteDeploying: false });
		});

		// Trigger upgrade, then close HostSettingsModal before upgrade settles with needs_ssh: must NOT open RemoteDeployModal!
		const upgradeBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Upgrade",
		);
		await act(async () => {
			upgradeBtn?.click();
		});

		await act(async () => {
			root?.render(
				<I18nProvider>
					<HostSettingsModal open={false} onClose={onClose} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			deferredUpgrade.resolve({ ok: false, status: "needs_ssh", message: "SSH required" });
			await deferredUpgrade.promise;
		});

		expect(document.body.textContent).not.toContain("Deploy Remote Bot Host via SSH");
	});

	it("preserves upgrade notice when hostMode switches from local to remote during offline host upgrade and lets connected BotConnectionBanner dismiss stale errors", async () => {
		const upgradeRemoteHost = vi.fn(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				connectionState: "connected",
				connected: true,
				connection: { baseUrl: "https://mac-mini.example.com", token: "tok" },
			});
			return {
				ok: true,
				status: "upgraded" as const,
				message: "Remote host upgraded and reconnected.",
			};
		});
		const clearError = vi.fn(() => {
			useBotHostStore.setState({ error: null });
		});

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			connection: null,
			error: "Previous action failed",
			savedRemoteHosts: [
				{
					id: "host-offline-upgrade",
					name: "Mac Mini",
					baseUrl: "https://mac-mini.example.com",
					sshHost: "100.64.0.9",
					sshUser: "zach",
					hostVersion: "1",
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			upgradeRemoteHost,
			clearError,
		});

		await mount(
			<>
				<BotConnectionBanner />
				<BotStateLabel state={"future_unknown_state" as "ready"} />
				<HostSettingsModal open onClose={vi.fn()} />
			</>,
		);

		// Unknown state label falls back safely to raw state text instead of crashing.
		expect(document.body.textContent).toContain("future_unknown_state");

		// Connected BotConnectionBanner with leftover error renders a Close dismiss button calling clearError.
		const banner = document.querySelector("[data-bot-connection-banner]");
		expect(banner?.textContent).toContain("Previous action failed");
		const bannerDismiss = banner?.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null;
		expect(bannerDismiss).not.toBeNull();
		await act(async () => {
			bannerDismiss?.click();
		});
		expect(clearError).toHaveBeenCalledTimes(1);

		// Click offline SSH upgrade button while in local mode; hostMode flips to remote mid-upgrade, notice MUST still appear.
		const offlineUpgradeBtn = document.querySelector('button[aria-label="Upgrade"]') as HTMLButtonElement | null;
		expect(offlineUpgradeBtn).not.toBeNull();
		await act(async () => {
			offlineUpgradeBtn?.click();
		});
		expect(document.body.textContent).toContain("Remote host upgraded and reconnected.");
	});

	it("declutters Executive tab, wires executive-auto policy, compact companion bridge link, and collapsed-by-default external channels (inline edit, test delivery, Telegram chatIds required)", async () => {
		const executiveSettings = {
			enabled: true,
			autonomyTrack: "executive" as const,
			quietHours: { enabled: true, startHour: 23, endHour: 8, timezone: "Asia/Shanghai" },
			heartbeatIntervalMin: 60,
			sleepDreamIntervalHours: 6,
			proactiveDailyQuota: 5,
			allowSpeculativeWorktrees: true,
			deferExternalWritesToInbox: true,
			enableVoiceBriefing: false,
			activitySources: {
				enabledSources: {
					omp: true,
					orca: true,
					claude: true,
					codex: true,
					gemini: true,
					github: true,
					local_git: true,
					"norn-m": true,
					screenpipe: true,
					activitywatch: true,
				},
				excludedPaths: [],
				maxScanDays: 14,
				screenpipeMcpServer: null,
				activityWatchMcpServer: null,
			},
			messagingChannels: [
				{
					id: "ch-slack-1",
					kind: "slack" as const,
					name: "Ops Slack",
					enabled: true,
					webhookUrl: "https://hooks.slack.com/services/test",
					updatedAt: 1000,
				},
			],
		};

		const savedHosts = [
			{
				id: "host-vps-1",
				name: "Always-On VPS",
				baseUrl: "https://vps.example.com",
				lastConnectedAt: Date.now(),
			},
		];

		const updateWorkspaceSettings = vi.fn(async patch => {
			const next = { ...useBotHostStore.getState().workspaceSettings, ...patch };
			useBotHostStore.setState({ workspaceSettings: next });
			return next;
		});
		const loadExecutiveSettings = vi.fn(async () => {
			useBotHostStore.setState({ executiveSettings });
			return executiveSettings;
		});
		const updateExecutiveSettings = vi.fn(async patch => {
			const prev = useBotHostStore.getState().executiveSettings ?? executiveSettings;
			const next = { ...prev, ...patch };
			useBotHostStore.setState({ executiveSettings: next });
			return next;
		});
		const loadCompanionNodes = vi.fn(async () => {
			useBotHostStore.setState({
				companionLocalStatus: {
					connected: true,
					remoteUrl: "https://vps.example.com",
					nodeId: "node-local-1",
					lastSyncAt: "2026-12-27T10:00:00Z",
					error: null,
				},
			});
			return [];
		});
		const linkCompanionToSavedHost = vi.fn(async () => ({
			ok: true,
			remoteUrl: "https://vps.example.com",
		}));
		const connectCompanionBridge = vi.fn(async () => null);
		const loadChannelStatuses = vi.fn(async () => {
			const statuses = [{ id: "ch-slack-1", kind: "slack", name: "Ops Slack", enabled: true, running: true }];
			useBotHostStore.setState({ channelStatuses: statuses });
			return statuses;
		});
		const testMessagingChannel = vi.fn(async () => ({ ok: true }));

		useBotHostStore.setState({
			hostMode: "local",
			connection: null,
			connected: true,
			connectionState: "connected",
			savedRemoteHosts: savedHosts,
			workspaceSettings: { defaultApprovalMode: "smart-auto" },
			loadSavedRemoteHosts: vi.fn(async () => savedHosts),
			updateWorkspaceSettings,
			loadExecutiveSettings,
			updateExecutiveSettings,
			loadCompanionNodes,
			linkCompanionToSavedHost,
			connectCompanionBridge,
			loadChannelStatuses,
			testMessagingChannel,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		// Executive harness tab and background/activity-source/quiet-hours clutter are completely removed!
		expect(document.querySelector('[data-host-settings-tab="executive"]')).toBeNull();
		expect(document.querySelector("[data-executive-settings-panel]")).toBeNull();
		expect(document.querySelector("[data-activity-source]")).toBeNull();
		expect(document.querySelector("[data-executive-quiet-hours]")).toBeNull();

		// Global approval policy selector includes executive-auto and updates workspace settings.
		const policySelect = document.querySelector<HTMLSelectElement>("[data-bot-host-global-approval]");
		expect(policySelect).not.toBeNull();
		expect(Array.from(policySelect?.options ?? []).some(opt => opt.value === "executive-auto")).toBe(true);
		const selectPropsKey = Object.getOwnPropertyNames(policySelect).find(k => k.startsWith("__reactProps$"));
		const selectProps = selectPropsKey
			? ((policySelect as unknown as Record<string, unknown>)[selectPropsKey] as {
					onChange?: (e: { target: { value: string } }) => void;
				})
			: undefined;
		await act(async () => {
			selectProps?.onChange?.({ target: { value: "executive-auto" } });
		});
		expect(updateWorkspaceSettings).toHaveBeenCalledWith({ defaultApprovalMode: "executive-auto" });

		// Compact 1-line Companion Bridge row appears in Local mode when saved remote hosts exist and links/disconnects cleanly.
		expect(document.querySelector("[data-host-companion-bridge]")).not.toBeNull();
		const linkBtn = document.querySelector<HTMLButtonElement>("[data-companion-link-btn]");
		await act(async () => {
			linkBtn?.click();
		});
		expect(linkCompanionToSavedHost).toHaveBeenCalledWith("host-vps-1");

		const disconnectBridgeBtn = document.querySelector<HTMLButtonElement>("[data-companion-disconnect-btn]");
		expect(disconnectBridgeBtn).not.toBeNull();
		await act(async () => {
			disconnectBridgeBtn?.click();
		});
		expect(connectCompanionBridge).toHaveBeenCalledWith(expect.objectContaining({ disconnect: true }));

		// External Messaging Channels section is collapsed by default and lazy-loads when expanded.
		expect(document.querySelector("[data-host-external-channels-body]")).toBeNull();
		expect(loadExecutiveSettings).not.toHaveBeenCalled();
		const channelsToggle = document.querySelector<HTMLButtonElement>("[data-host-channels-toggle]");
		expect(channelsToggle).not.toBeNull();
		await act(async () => {
			channelsToggle?.click();
		});
		expect(document.querySelector("[data-host-external-channels-body]")).not.toBeNull();
		expect(loadExecutiveSettings).toHaveBeenCalledTimes(1);
		expect(loadChannelStatuses).toHaveBeenCalledTimes(1);

		// Channel test delivery passes { id, channelId, kind } and renders inline success.
		const testBtn = Array.from(document.querySelectorAll("button")).find(b =>
			b.textContent?.includes("Test delivery"),
		);
		await act(async () => {
			testBtn?.click();
		});
		expect(testMessagingChannel).toHaveBeenCalledWith(
			expect.objectContaining({ id: "ch-slack-1", channelId: "ch-slack-1", kind: "slack" }),
		);
		expect(document.body.textContent).toContain("Test message delivered.");

		// Inline Edit channel updates name without delete-and-readd.
		const editChBtn = document.querySelector<HTMLButtonElement>('[data-executive-channel-edit="ch-slack-1"]');
		await act(async () => {
			editChBtn?.click();
		});
		const editForm = document.querySelector<HTMLFormElement>('[data-executive-edit-channel-form="ch-slack-1"]');
		expect(editForm).not.toBeNull();
		const editNameInput = editForm?.querySelector<HTMLInputElement>("input");
		expect(editNameInput).not.toBeNull();
		const namePropsKey = Object.getOwnPropertyNames(editNameInput).find(k => k.startsWith("__reactProps$"));
		const nameProps = namePropsKey
			? ((editNameInput as unknown as Record<string, unknown>)[namePropsKey] as {
					onChange?: (e: { target: { value: string } }) => void;
				})
			: undefined;
		await act(async () => {
			nameProps?.onChange?.({ target: { value: "Renamed Slack" } });
		});
		await act(async () => {
			editForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateExecutiveSettings).toHaveBeenLastCalledWith(
			expect.objectContaining({
				messagingChannels: [expect.objectContaining({ id: "ch-slack-1", name: "Renamed Slack" })],
			}),
		);

		// Adding a Telegram channel requires non-empty allowedChatIds!
		const addChannelBtn = Array.from(document.querySelectorAll("button")).find(b =>
			b.textContent?.includes("Add channel"),
		);
		await act(async () => {
			addChannelBtn?.click();
		});
		const addForm = document.querySelector<HTMLFormElement>("[data-executive-add-channel-form]");
		expect(addForm).not.toBeNull();
		const tokenInput = addForm?.querySelector<HTMLInputElement>('input[type="password"]');
		const chatIdsInput = addForm?.querySelector<HTMLInputElement>('input[placeholder*="numeric chat IDs"]');
		const submitAddBtn = addForm?.querySelector<HTMLButtonElement>('button[type="submit"]');
		const setVal = (el: HTMLInputElement | null | undefined, val: string) => {
			if (!el) return;
			const pk = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
			const p = pk
				? ((el as unknown as Record<string, unknown>)[pk] as {
						onChange?: (e: { target: { value: string } }) => void;
					})
				: undefined;
			p?.onChange?.({ target: { value: val } });
		};
		await act(async () => {
			setVal(tokenInput, "123456:telegram-secret");
		});
		// Token alone without allowedChatIds MUST keep submit disabled!
		expect(submitAddBtn?.disabled).toBe(true);

		await act(async () => {
			setVal(chatIdsInput, "987654321");
		});
		expect(submitAddBtn?.disabled).toBe(false);
	});

	it("shows Upgrade for online non-active hosts omitting appVersion without SSH and immediately re-probes health after upgrade", async () => {
		const originalFetch = globalThis.fetch;
		let upgradedOnServer = false;
		let probeCalls = 0;

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "http://100.109.33.119:18780/health") {
				probeCalls += 1;
				return new Response(
					JSON.stringify({
						ok: true,
						hostBackend: "native",
						hostVersion: "2",
						...(upgradedOnServer ? { appVersion: BOT_HOST_APP_VERSION, gitCommit: "2b22cd3" } : {}),
						capabilities: [
							"smart-auto",
							"migration-import",
							"seed-merge-v2",
							"migration-ecosystem-v2",
							"fork-omp-rpc",
							"executive-chief",
							"companion-bridge",
							"channels",
							"host-upgrade",
							"native-host",
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`unexpected url ${url}`);
		}) as unknown as typeof fetch;

		const upgradeRemoteHost = vi.fn(async () => {
			upgradedOnServer = true;
			return {
				ok: true,
				status: "upgraded" as const,
				message: "Remote host upgraded and reconnected.",
			};
		});

		try {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				savedRemoteHosts: [
					{
						id: "host-no-ssh",
						name: "100.109.33.119",
						baseUrl: "http://100.109.33.119:18780",
						backend: "native",
						hostVersion: "2",
						lastConnectedAt: Date.now(),
					},
				],
				loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
				upgradeRemoteHost,
			});

			await mount(<HostSettingsModal open onClose={vi.fn()} />);

			// Online non-active host without SSH and without appVersion MUST still show Update available + Upgrade button.
			await vi.waitFor(() => {
				expect(document.body.textContent).toContain("Update available");
				expect(document.querySelector('button[aria-label="Upgrade"]')).not.toBeNull();
			});
			const callsBeforeUpgrade = probeCalls;

			const upgradeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Upgrade"]');
			await act(async () => {
				upgradeBtn?.click();
			});
			expect(upgradeRemoteHost).toHaveBeenCalledWith("host-no-ssh");

			// Modal MUST re-probe /health immediately after upgrade so the card switches to vX.Y.Z + quiet manual upgrade icon.
			await vi.waitFor(() => {
				expect(probeCalls).toBeGreaterThan(callsBeforeUpgrade);
				expect(document.body.textContent).toContain(`v${BOT_HOST_APP_VERSION}`);
				expect(document.querySelector('button[aria-label="Upgrade"]')).toBeNull();
				expect(document.querySelector("[data-manual-upgrade-btn]")).not.toBeNull();
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("renders 1-click Sync models action on connected remote host with model-catalog-sync and shows synced count", async () => {
		const syncModelCatalogToRemote = vi.fn(async () => ({
			ok: true,
			applied: true,
			modelsCount: 14,
			models: [],
			warnings: [],
		}));

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "http://100.90.162.47:18780", token: "tok" },
			hostAppVersion: BOT_HOST_APP_VERSION,
			hostCapabilities: [
				"smart-auto",
				"migration-import",
				"seed-merge-v2",
				"migration-ecosystem-v2",
				"fork-omp-rpc",
				"executive-chief",
				"companion-bridge",
				"channels",
				"model-catalog-sync",
				"host-upgrade",
				"native-host",
			],
			savedRemoteHosts: [
				{
					id: "host-sync-models",
					name: "100.90.162.47",
					baseUrl: "http://100.90.162.47:18780",
					backend: "native",
					hostVersion: "2",
					appVersion: BOT_HOST_APP_VERSION,
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			syncModelCatalogToRemote,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		const syncModelsBtn = document.querySelector<HTMLButtonElement>("[data-sync-models-btn]");
		expect(syncModelsBtn).not.toBeNull();
		await act(async () => {
			syncModelsBtn?.click();
		});
		expect(syncModelCatalogToRemote).toHaveBeenCalledWith({ force: true });
		expect(document.body.textContent).toContain("Model list and credentials synced (14 models available).");
	});

	it("surfaces syncModelCatalogToRemote warnings cleanly in HostSettingsModal notice banner (P2-12)", async () => {
		const syncModelCatalogToRemote = vi.fn(async () => ({
			ok: true,
			applied: true,
			modelsCount: 6,
			models: [],
			warnings: ["Skipped sealed provider: anthropic", "Custom provider proxy-x missing apiKey"],
		}));

		useBotHostStore.setState({
			hostMode: "remote",
			hostBackend: "native",
			hostBootstrapLoaded: true,
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "http://100.90.162.47:18780", token: "tok" },
			hostAppVersion: BOT_HOST_APP_VERSION,
			hostCapabilities: ["smart-auto", "model-catalog-sync"],
			savedRemoteHosts: [
				{
					id: "host-sync-warn",
					name: "Warn Box",
					baseUrl: "http://100.90.162.47:18780",
					backend: "native",
					hostVersion: "2",
					appVersion: BOT_HOST_APP_VERSION,
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			syncModelCatalogToRemote,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		const syncModelsBtn = document.querySelector<HTMLButtonElement>("[data-sync-models-btn]");
		expect(syncModelsBtn).not.toBeNull();
		await act(async () => {
			syncModelsBtn?.click();
		});
		expect(syncModelCatalogToRemote).toHaveBeenCalledWith({ force: true });
		const noticeEl = document.querySelector("[data-host-settings-notice]");
		expect(noticeEl?.textContent).toContain("Model list and credentials synced (6 models available).");
		const warningsList = document.querySelector("[data-host-settings-notice-warnings]");
		expect(warningsList?.textContent).toContain("Skipped sealed provider: anthropic");
		expect(warningsList?.textContent).toContain("Custom provider proxy-x missing apiKey");
	});

	it("persists probed version/backend metadata to savedRemoteHosts and displays deferred copy when modelsDeferred is true", async () => {
		const originalFetch = globalThis.fetch;
		const updateSavedRemoteHost = vi.fn(async (id: string, patch: UpdateSavedRemoteHostPatch) => {
			const next = useBotHostStore.getState().savedRemoteHosts.map(h => (h.id === id ? { ...h, ...patch } : h));
			useBotHostStore.setState({ savedRemoteHosts: next });
			return next;
		});
		const syncModelCatalogToRemote = vi.fn(async () => ({
			ok: true,
			applied: true,
			modelsCount: 0,
			modelsDeferred: true,
			warnings: [],
		}));

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "http://100.90.162.88:18780/health") {
				return new Response(
					JSON.stringify({
						ok: true,
						hostBackend: "docker",
						hostVersion: "2",
						appVersion: BOT_HOST_APP_VERSION,
						gitCommit: "9f8e7d6",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`unexpected url ${url}`);
		}) as unknown as typeof fetch;

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				hostBackend: "docker",
				hostBootstrapLoaded: true,
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "http://100.90.162.88:18780", token: "tok" },
				hostAppVersion: BOT_HOST_APP_VERSION,
				hostCapabilities: ["smart-auto", "model-catalog-sync"],
				savedRemoteHosts: [
					{
						id: "host-probe-persist",
						name: "Docker VPS",
						baseUrl: "http://100.90.162.88:18780",
						backend: "native",
						hostVersion: "1",
						appVersion: "1.9.0",
						lastConnectedAt: Date.now(),
					},
				],
				loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
				updateSavedRemoteHost,
				syncModelCatalogToRemote,
			});

			await mount(<HostSettingsModal open onClose={vi.fn()} />);

			await vi.waitFor(() => {
				expect(updateSavedRemoteHost).toHaveBeenCalledWith("host-probe-persist", {
					backend: "docker",
					hostVersion: "2",
					appVersion: BOT_HOST_APP_VERSION,
					gitCommit: "9f8e7d6",
				});
			});
			// Guarded so persisting metadata does not loop infinitely.
			expect(updateSavedRemoteHost).toHaveBeenCalledTimes(1);

			const syncModelsBtn = document.querySelector<HTMLButtonElement>("[data-sync-models-btn]");
			expect(syncModelsBtn).not.toBeNull();
			await act(async () => {
				syncModelsBtn?.click();
			});
			expect(syncModelCatalogToRemote).toHaveBeenCalledWith({ force: true });
			expect(document.body.textContent).toContain(
				"Credentials and config synced. Models will load when a bot starts.",
			);
			expect(document.body.textContent).not.toContain("0 models");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("renders Companion Bridge status and Disconnect button for reconnecting/error states even with no saved hosts or in remote mode (P1-21)", async () => {
		const disconnectCompanionBridge = vi.fn(async () => {
			useBotHostStore.setState({
				companionLocalStatus: {
					connected: false,
					remoteUrl: null,
					nodeId: "node-local-1",
					lastSyncAt: null,
					error: null,
				},
			});
		});

		useBotHostStore.setState({
			hostMode: "remote",
			connected: false,
			connectionState: "disconnected",
			connection: null,
			savedRemoteHosts: [],
			companionLocalStatus: {
				connected: false,
				remoteUrl: "https://stuck-bridge.example.com",
				nodeId: "node-local-1",
				lastSyncAt: null,
				error: null,
			},
			loadSavedRemoteHosts: vi.fn(async () => []),
			refreshCompanionLocalStatus: vi.fn(async () => useBotHostStore.getState().companionLocalStatus),
			disconnectCompanionBridge,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		// Reconnecting state shows target URL, Reconnecting badge, and explicit Disconnect button.
		expect(
			document.querySelector('[data-host-companion-bridge][data-companion-state="reconnecting"]'),
		).not.toBeNull();
		expect(document.querySelector('[data-companion-status-badge="reconnecting"]')?.textContent).toContain(
			"Reconnecting",
		);
		expect(document.body.textContent).toContain("https://stuck-bridge.example.com");

		const disconnectBtn = document.querySelector<HTMLButtonElement>("[data-companion-disconnect-btn]");
		expect(disconnectBtn).not.toBeNull();
		await act(async () => {
			disconnectBtn?.click();
		});
		expect(disconnectCompanionBridge).toHaveBeenCalledTimes(1);

		// Error state also surfaces error message and Disconnect control so user is never trapped.
		await act(async () => {
			useBotHostStore.setState({
				companionLocalStatus: {
					connected: false,
					remoteUrl: "https://revoked-bridge.example.com",
					nodeId: "node-local-1",
					lastSyncAt: null,
					error: "Authentication rejected by remote host",
				},
			});
		});
		expect(document.querySelector('[data-host-companion-bridge][data-companion-state="error"]')).not.toBeNull();
		expect(document.querySelector('[data-companion-status-badge="error"]')?.textContent).toContain("Error");
		expect(document.querySelector("[data-companion-error]")?.textContent).toContain("Authentication rejected");
		const errorDisconnectBtn = document.querySelector<HTMLButtonElement>("[data-companion-disconnect-btn]");
		expect(errorDisconnectBtn).not.toBeNull();
		await act(async () => {
			errorDisconnectBtn?.click();
		});
		expect(disconnectCompanionBridge).toHaveBeenCalledTimes(2);
	});
});

describe("Wave 3B + 4B UI regressions: inline briefing curate & hybrid group @localBot mentions", () => {
	it("wires Save to memory / Curate action cleanly on BotInlineBriefingMessage with optimistic state (P2-10)", async () => {
		const bot: BotProfile = {
			id: "chief-1",
			name: "Chief",
			avatar: "CH",
			avatarShape: "shield",
			avatarColor: "#4F7DF3",
			instructions: "",
			model: "",
			engine: "omp",
			status: "ready",
			isMain: true,
			createdAt: 1,
			updatedAt: 1,
		};
		const briefing: BotBriefing = {
			id: "bf-curate-1",
			botId: bot.id,
			tier: "proactive",
			title: "Latency spike root cause",
			summary: "Cache eviction doubled tail latency.",
			bodyMd: "Cache eviction doubled tail latency under burst traffic.",
			topicTags: ["perf"],
			deliveredAt: Date.now() - 1_000,
			readAt: null,
			rating: 0,
			curatedFollowup: null,
			createdAt: Date.now() - 1_000,
		};
		const curateGate = Promise.withResolvers<BotBriefing | null>();
		const curateBriefing = vi.fn(() => curateGate.promise);
		const markBriefingRead = vi.fn(async () => ({ ...briefing, readAt: Date.now() }));

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			curateBriefing,
			markBriefingRead,
		});

		await mount(<BotInlineBriefingMessage briefing={briefing} bot={bot} />);

		const curateBtn = document.querySelector<HTMLButtonElement>('[data-briefing-curate-btn="bf-curate-1"]');
		expect(curateBtn).not.toBeNull();
		expect(curateBtn?.getAttribute("aria-pressed")).toBe("false");
		expect(curateBtn?.textContent).toContain("Save to memory");

		await act(async () => {
			curateBtn?.click();
		});
		expect(curateBriefing).toHaveBeenCalledWith("bf-curate-1", "Latency spike root cause");
		// Optimistic saved state immediately active while request is in flight.
		expect(curateBtn?.getAttribute("aria-pressed")).toBe("true");
		expect(curateBtn?.textContent).toContain("Saved to memory");

		await act(async () => {
			curateGate.resolve({ ...briefing, curatedFollowup: "Latency spike root cause" });
		});
		expect(curateBtn?.disabled).toBe(false);
	});

	it("includes online companion local bots with laptop badge in GroupChatPanel @mention autocomplete in remote mode (P1-17)", async () => {
		const origRaf = globals.requestAnimationFrame;
		const origCancelRaf = globals.cancelAnimationFrame;
		const origResizeObserver = globals.ResizeObserver;
		const origIntersectionObserver = globals.IntersectionObserver;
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
		globals.IntersectionObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};

		const chief: BotProfile = {
			id: "bot-chief",
			name: "Chief",
			avatar: "CH",
			role: "Lead",
			isMain: true,
			instructions: "",
			model: "",
			engine: "omp",
			status: "ready",
			createdAt: 1,
			updatedAt: 1,
		};
		const group: BotGroup = {
			id: "grp-hybrid",
			name: "Hybrid War Room",
			notice: "",
			memberIds: [chief.id],
			adminBotId: chief.id,
			mode: "admin",
			workDir: null,
			createdAt: 1,
			updatedAt: 1,
		};

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://vps.example.com", token: "tok" },
				bots: [chief],
				groups: [group],
				groupMessages: { [group.id]: [] },
				groupMessagesLoaded: { [group.id]: true },
				companionNodes: [
					{
						deviceId: "mac-studio",
						hostname: "Zach MacBook",
						platform: "darwin",
						online: true,
						capabilities: ["local_bot", "local_git"],
						lastSeenAt: Date.now(),
					},
					{
						deviceId: "offline-pc",
						hostname: "Sleeping PC",
						platform: "win32",
						online: false,
						capabilities: ["local_bot"],
						lastSeenAt: Date.now() - 60_000,
					},
				],
				groupSessions: [
					{
						id: "sess-hybrid-1",
						groupId: group.id,
						groupName: group.name,
						topic: "Local Xcode build",
						status: "running",
						currentRound: 1,
						maxRounds: 2,
						participantIds: [chief.id, "companion:mac-studio:XcodeHelper"],
						participantLabels: { "companion:mac-studio:XcodeHelper": "Zach MacBook · XcodeHelper" },
						activeSpeakerIds: [],
						passedByRound: {},
						humanIntervened: false,
						syncWithOrigin: false,
						initiatedByBotId: chief.id,
						originRunId: null,
						conclusionSummary: null,
						startedAt: Date.now(),
						endedAt: null,
					},
				],
			});

			await mount(<GroupChatPanel group={group} />);

			const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
			expect(textarea).not.toBeNull();
			const propsKey = Object.getOwnPropertyNames(textarea).find(k => k.startsWith("__reactProps$"));
			const props = propsKey
				? ((textarea as unknown as Record<string, unknown>)[propsKey] as {
						onChange?: (e: { target: { value: string; selectionStart: number; selectionEnd: number } }) => void;
					})
				: undefined;

			await act(async () => {
				props?.onChange?.({ target: { value: "@loc", selectionStart: 4, selectionEnd: 4 } });
			});

			const popover = document.querySelector("[data-bot-mention-popover]");
			expect(popover).not.toBeNull();
			expect(popover?.textContent).toContain("@local:Chief");
			expect(popover?.textContent).toContain("@local:mac-studio:XcodeHelper");
			expect(popover?.textContent).toContain("Zach MacBook");
			// Offline companion node must NOT appear in @mention picker.
			expect(popover?.textContent).not.toContain("Sleeping PC");

			const companionOption = popover?.querySelector<HTMLButtonElement>(
				'[data-bot-mention-companion="companion:mac-studio:chief"]',
			);
			expect(companionOption).not.toBeNull();
			await act(async () => {
				companionOption?.click();
			});
			expect(textarea?.value).toBe("@local:Chief ");
		} finally {
			globals.requestAnimationFrame = origRaf;
			globals.cancelAnimationFrame = origCancelRaf;
			globals.ResizeObserver = origResizeObserver;
			globals.IntersectionObserver = origIntersectionObserver;
		}
	});

	it("preserves companion @mention when quoting or retrying a companion reply in GroupChatPanel (P2-9)", async () => {
		const origRaf = globals.requestAnimationFrame;
		const origCancelRaf = globals.cancelAnimationFrame;
		const origResizeObserver = globals.ResizeObserver;
		const origIntersectionObserver = globals.IntersectionObserver;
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
		globals.IntersectionObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};

		const chief: BotProfile = {
			id: "bot-chief",
			name: "Chief",
			avatar: "CH",
			role: "Lead",
			isMain: true,
			instructions: "",
			model: "",
			engine: "omp",
			status: "ready",
			createdAt: 1,
			updatedAt: 1,
		};
		const group: BotGroup = {
			id: "grp-companion-retry",
			name: "Hybrid Build Room",
			notice: "",
			memberIds: [chief.id],
			adminBotId: chief.id,
			mode: "everyone",
			workDir: null,
			createdAt: 1,
			updatedAt: 1,
		};
		const sendGroupMessage = vi.fn(async () => {});

		try {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				connection: { baseUrl: "https://vps.example.com", token: "tok" },
				bots: [chief],
				groups: [group],
				companionNodes: [
					{
						deviceId: "mac-studio",
						hostname: "Zach MacBook",
						platform: "darwin",
						online: true,
						capabilities: ["local_bot"],
						lastSeenAt: Date.now(),
					},
				],
				groupSessions: [
					{
						id: "sess-retry-1",
						groupId: group.id,
						groupName: group.name,
						topic: "Build check",
						status: "concluded",
						currentRound: 1,
						maxRounds: 1,
						participantIds: [chief.id, "companion:mac-studio:XcodeHelper"],
						participantLabels: { "companion:mac-studio:XcodeHelper": "Zach MacBook · XcodeHelper" },
						activeSpeakerIds: [],
						passedByRound: {},
						humanIntervened: false,
						syncWithOrigin: false,
						initiatedByBotId: chief.id,
						originRunId: null,
						conclusionSummary: "Done",
						startedAt: 1_000,
						endedAt: 2_000,
					},
				],
				groupMessagesLoaded: { [group.id]: true },
				groupMessages: {
					[group.id]: [
						{
							id: "gm-u1",
							groupId: group.id,
							runId: null,
							senderKind: "user",
							senderBotId: null,
							content: "Check local Xcode build",
							mentions: [],
							intent: "visible",
							createdAt: 1_100,
						},
						{
							id: "gm-c1",
							groupId: group.id,
							runId: null,
							senderKind: "bot",
							senderBotId: null,
							companionLabel: "Zach MacBook · XcodeHelper",
							content: "Xcode archive succeeded.",
							mentions: [],
							intent: "visible",
							sessionId: "sess-retry-1",
							round: 1,
							stance: "input",
							createdAt: 1_200,
						},
						{
							id: "gm-c2-fallback",
							groupId: group.id,
							runId: null,
							senderKind: "bot",
							senderBotId: null,
							companionLabel: "OfficeMac · Builder",
							content: "Fallback offline companion reply.",
							mentions: [],
							intent: "visible",
							createdAt: 1_300,
						},
					],
				},
				sendGroupMessage,
			});

			await mount(<GroupChatPanel group={group} />);

			// 1. Companion matched via session/candidate preserves @local:mac-studio:XcodeHelper on Quote & Retry.
			const companionRow = document.querySelector<HTMLElement>('[data-bot-message-id="gm-c1"]');
			expect(companionRow).not.toBeNull();
			const quoteBtn = companionRow?.querySelector<HTMLButtonElement>('button[aria-label="Quote in reply"]');
			expect(quoteBtn).not.toBeNull();
			await act(async () => {
				quoteBtn?.click();
			});
			const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
			expect(textarea?.value).toContain("@local:mac-studio:XcodeHelper\n> Xcode archive succeeded.");

			const retryBtn = companionRow?.querySelector<HTMLButtonElement>('button[aria-label="Regenerate reply"]');
			expect(retryBtn).not.toBeNull();
			await act(async () => {
				retryBtn?.click();
			});
			expect(sendGroupMessage).toHaveBeenCalledWith(
				group.id,
				"@local:mac-studio:XcodeHelper Check local Xcode build",
			);

			// 2. Unmatched companion label falls back to @local:<botName> on Retry (even with 1 remote bot!).
			sendGroupMessage.mockClear();
			const fallbackRow = document.querySelector<HTMLElement>('[data-bot-message-id="gm-c2-fallback"]');
			const fallbackRetryBtn = fallbackRow?.querySelector<HTMLButtonElement>(
				'button[aria-label="Regenerate reply"]',
			);
			expect(fallbackRetryBtn).not.toBeNull();
			await act(async () => {
				fallbackRetryBtn?.click();
			});
			expect(sendGroupMessage).toHaveBeenCalledWith(group.id, "@local:Builder Check local Xcode build");
		} finally {
			globals.requestAnimationFrame = origRaf;
			globals.cancelAnimationFrame = origCancelRaf;
			globals.ResizeObserver = origResizeObserver;
			globals.IntersectionObserver = origIntersectionObserver;
		}
	});

	it("guards BotComposerQuickControls against clobbering an in-flight remoteModelsLoading refresh (P2-12)", async () => {
		const loadRemoteModels = vi.fn(async () => []);
		const chief: BotProfile = {
			id: "bot-chief",
			name: "Chief",
			avatar: "CH",
			instructions: "",
			model: "",
			engine: "omp",
			status: "ready",
			isMain: true,
			createdAt: 1,
			updatedAt: 1,
		};

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			connection: { baseUrl: "https://vps.example.com", token: "tok" },
			remoteModelsLoaded: false,
			remoteModelsLoading: true,
			remoteModels: [],
			loadRemoteModels,
		});

		await mount(<BotComposerQuickControls bot={chief} onError={vi.fn()} />);

		const trigger = document.querySelector<HTMLButtonElement>("[data-bot-quick-model]");
		expect(trigger).not.toBeNull();
		await act(async () => {
			trigger?.click();
		});
		// Must NOT fire non-refresh loadRemoteModels while forced refresh is already in flight.
		expect(loadRemoteModels).not.toHaveBeenCalled();

		// Once the in-flight forced refresh completes, must NOT fire a redundant second fetch either.
		await act(async () => {
			useBotHostStore.setState({
				remoteModelsLoading: false,
				remoteModelsLoaded: true,
				remoteModels: [{ id: "gpt-5.4", provider: "openai", name: "GPT-5.4" }],
			});
		});
		expect(loadRemoteModels).not.toHaveBeenCalled();
	});

	it("supports inline name and description editing for Local and Saved Remote Hosts inside HostSettingsModal", async () => {
		const updateLocalHostProfile = vi.fn();
		const updateSavedRemoteHost = vi.fn(async () => []);
		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			localHostProfile: { name: "", description: "" },
			savedRemoteHosts: [
				{
					id: "host-a",
					name: "100.90.162.47",
					description: "Primary production patrol",
					baseUrl: "http://100.90.162.47:18780",
					lastConnectedAt: Date.now(),
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			updateLocalHostProfile,
			updateSavedRemoteHost,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		expect(document.body.textContent).toContain("Primary production patrol");

		// Edit Local host name & description inline.
		const localEditBtn = document.querySelector<HTMLButtonElement>('[data-edit-host-meta="local"]');
		expect(localEditBtn).not.toBeNull();
		await act(async () => {
			localEditBtn?.click();
		});
		const localForm = document.querySelector<HTMLFormElement>('[data-edit-host-meta-form="local"]');
		expect(localForm).not.toBeNull();
		const localInputs = localForm ? [...localForm.querySelectorAll<HTMLInputElement>("input")] : [];
		expect(localInputs).toHaveLength(2);
		for (const [el, val] of [
			[localInputs[0]!, "My MacBook"],
			[localInputs[1]!, "Local workstation"],
		] as const) {
			const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
			descriptor?.set?.call(el, val);
			const record = el as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (record[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => props?.onChange?.({ target: el, currentTarget: el }));
		}
		await act(async () => {
			localForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateLocalHostProfile).toHaveBeenCalledWith({
			name: "My MacBook",
			description: "Local workstation",
		});

		// Edit Saved Remote Host name & description inline.
		const remoteEditBtn = document.querySelector<HTMLButtonElement>('[data-edit-host-meta="host-a"]');
		expect(remoteEditBtn).not.toBeNull();
		await act(async () => {
			remoteEditBtn?.click();
		});
		const remoteForm = document.querySelector<HTMLFormElement>('[data-edit-host-meta-form="host-a"]');
		const remoteInputs = remoteForm ? [...remoteForm.querySelectorAll<HTMLInputElement>("input")] : [];
		for (const [el, val] of [
			[remoteInputs[0]!, "Prod Singapore"],
			[remoteInputs[1]!, "24/7 executive cluster"],
		] as const) {
			const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
			descriptor?.set?.call(el, val);
			const record = el as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(record).find(k => k.startsWith("__reactProps$"));
			const props = propsKey ? (record[propsKey] as { onChange?: (e: object) => void } | undefined) : undefined;
			await act(async () => props?.onChange?.({ target: el, currentTarget: el }));
		}
		await act(async () => {
			remoteForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(updateSavedRemoteHost).toHaveBeenCalledWith("host-a", {
			name: "Prod Singapore",
			description: "24/7 executive cluster",
		});
	});
});
