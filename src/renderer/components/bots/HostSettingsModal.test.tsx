import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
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

		// Once upgraded to current capabilities (smart-auto + migration-import), Upgrade button hides cleanly.
		await act(async () => {
			useBotHostStore.setState({
				hostCapabilities: ["smart-auto", "host-upgrade", "migration-import", "native-host"],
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
			hostCapabilities: ["smart-auto", "migration-import"],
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
		const cancelRemoteUpgrade = vi.fn();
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

		// Other saved host Connect button MUST NOT be disabled while host-dead is hanging.
		const connectOtherBtn = Array.from(document.querySelectorAll("button")).find(
			btn => btn.textContent?.trim() === "Connect",
		) as HTMLButtonElement | undefined;
		expect(connectOtherBtn).toBeDefined();
		expect(connectOtherBtn?.disabled).toBe(false);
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
});
