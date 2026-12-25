import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { BotConnectionBadge, BotConnectionBanner, BotStateLabel } from "./BotFeedback";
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

		// Once upgraded to current capabilities (smart-auto + migration-import + seed-merge-v2), Upgrade button hides cleanly.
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
		).toBeUndefined();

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
});
