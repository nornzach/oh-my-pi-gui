import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BotHostSafeModeInfo,
	BotMcpGrantPublic,
	BotMcpServerStatus,
	BotProfile,
	BotVaultSecretMeta,
	CreateBotMcpGrantInput,
	CreateBotMcpGrantResult,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { en } from "../../locales/en";
import { ko } from "../../locales/ko";
import { ru } from "../../locales/ru";
import { th } from "../../locales/th";
import { zh } from "../../locales/zh";
import { useBotHostStore } from "../../stores/bot-host";
import { BotSafeModeBanner } from "./BotFeedback";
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

type SocketListener = (event: { data?: unknown }) => void;

class FakeWebSocket {
	static instances: FakeWebSocket[] = [];
	readonly url: string;
	readyState = 0;
	#listeners = new Map<string, Set<SocketListener>>();

	constructor(url: string | URL) {
		this.url = String(url);
		FakeWebSocket.instances.push(this);
		queueMicrotask(() => {
			if (this.readyState !== 3) {
				this.readyState = 1;
				this.emit("open");
			}
		});
	}

	addEventListener(type: string, listener: SocketListener): void {
		const listeners = this.#listeners.get(type) ?? new Set<SocketListener>();
		listeners.add(listener);
		this.#listeners.set(type, listeners);
	}

	close(): void {
		this.readyState = 3;
	}

	emit(type: string, data?: unknown): void {
		for (const listener of this.#listeners.get(type) ?? []) listener({ data });
	}
}

const CHIEF: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	avatar: "CH",
	avatarShape: "shield",
	avatarColor: "#4F7DF3",
	role: "Coordinator",
	instructions: "",
	model: "",
	engine: "omp",
	isMain: true,
	status: "ready",
	approvalMode: "smart-auto",
	createdAt: 1_700_000_000_000,
	updatedAt: 1_700_000_000_000,
};

const OPS: BotProfile = {
	...CHIEF,
	id: "bot-ops",
	name: "Ops",
	avatar: "OP",
	isMain: false,
	role: "Operations",
};

function makeGrant(overrides?: Partial<BotMcpGrantPublic>): BotMcpGrantPublic {
	return {
		id: "grant-1",
		name: "Orca / Claude Code",
		allowedActions: ["read_status", "chat"],
		allowedBotIds: ["*"],
		rateLimitPerHour: 30,
		maxConcurrent: 2,
		dailyBudgetUsd: 5,
		revokedAt: null,
		createdAt: 1_700_000_000_000,
		lastUsedAt: null,
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function setReactControlValue(el: HTMLInputElement | HTMLSelectElement | null | undefined, value: string): void {
	expect(el).toBeTruthy();
	if (!el) return;
	const propsKey = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? ((el as unknown as Record<string, unknown>)[propsKey] as {
				onChange?: (e: { target: { value: string } }) => void;
			})
		: undefined;
	props?.onChange?.({ target: { value } });
}

function toggleReactCheckbox(el: HTMLInputElement | null | undefined, checked: boolean): void {
	expect(el).toBeTruthy();
	if (!el) return;
	const propsKey = Object.getOwnPropertyNames(el).find(k => k.startsWith("__reactProps$"));
	const props = propsKey
		? ((el as unknown as Record<string, unknown>)[propsKey] as {
				onChange?: (e: { target: { checked: boolean } }) => void;
			})
		: undefined;
	props?.onChange?.({ target: { checked } });
}

const INITIAL_BOT_STATE = useBotHostStore.getState();
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const originalOmp = Object.getOwnPropertyDescriptor(window, "omp");
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(element: ReactElement): Promise<HTMLDivElement> {
	if (!container) {
		container = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(container as unknown as Node);
		root = createRoot(container as unknown as Element);
	}
	await act(async () => {
		root?.render(<I18nProvider>{element}</I18nProvider>);
	});
	return container;
}

async function unmount(): Promise<void> {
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
}

describe("Batch E (M9 Safe Mode & M10 MCP External Access)", () => {
	beforeEach(() => {
		FakeWebSocket.instances = [];
		globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
		useBotHostStore.setState(
			{
				...INITIAL_BOT_STATE,
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				bots: [CHIEF, OPS],
				savedRemoteHosts: [],
				hostSafeMode: null,
				mcpStatus: null,
				mcpLoading: false,
				mcpError: null,
			},
			true,
		);
	});

	afterEach(async () => {
		await unmount();
		useBotHostStore.getState().disconnect();
		useBotHostStore.setState(INITIAL_BOT_STATE, true);
		globalThis.fetch = originalFetch;
		globalThis.WebSocket = originalWebSocket;
		if (originalOmp) Object.defineProperty(window, "omp", originalOmp);
		else Reflect.deleteProperty(window, "omp");
		if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
		vi.restoreAllMocks();
	});

	it("BotSafeModeBanner renders reason, schema mismatch badge, recovery hint, and invokes onUpgrade", async () => {
		const onUpgrade = vi.fn();
		const info: BotHostSafeModeInfo = {
			active: true,
			reason: "Database schema version 999 is newer than host schema version 12.",
			dbSchemaVersion: 999,
			hostSchemaVersion: 12,
			crashCount: 3,
			recoveryHint: "Upgrade the remote host binary to match the database schema.",
			enteredAt: 1_700_000_000_000,
		};

		const el = await mount(<BotSafeModeBanner info={info} onUpgrade={onUpgrade} />);

		const banner = el.querySelector("[data-bot-safe-mode-banner]");
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain("Remote host is running in Safe Mode");
		expect(banner?.textContent).toContain("DB v999 > Host v12");
		expect(banner?.textContent).toContain(info.reason);
		expect(banner?.textContent).toContain(info.recoveryHint);

		const upgradeBtn = el.querySelector<HTMLButtonElement>("[data-safe-mode-upgrade-btn]");
		expect(upgradeBtn).not.toBeNull();
		expect(upgradeBtn?.disabled).toBe(false);
		await act(async () => {
			upgradeBtn?.click();
		});
		expect(onUpgrade).toHaveBeenCalledTimes(1);

		// When schema versions are omitted and upgrading=true, badge is omitted and button is disabled.
		await mount(
			<BotSafeModeBanner
				info={{
					active: true,
					reason: "Crash loop detected",
					recoveryHint: "Upgrade to recover",
					enteredAt: 1_700_000_000_000,
				}}
				upgrading
				onUpgrade={onUpgrade}
			/>,
		);
		expect(el.querySelector("[data-safe-mode-schema]")).toBeNull();
		expect(el.querySelector<HTMLButtonElement>("[data-safe-mode-upgrade-btn]")?.disabled).toBe(true);
	});

	it("HostSettingsModal renders Safe Mode banner with 1-click upgrade and manages collapsed-by-default MCP External Access", async () => {
		const safeModeInfo: BotHostSafeModeInfo = {
			active: true,
			reason: "Schema mismatch detected on remote host.",
			dbSchemaVersion: 999,
			hostSchemaVersion: 12,
			recoveryHint: "Click Upgrade to install a compatible host release.",
			enteredAt: 1_700_000_000_000,
		};
		const upgradeRemoteHost = vi.fn(async () => ({
			ok: true,
			status: "upgraded" as const,
			message: "Remote host upgraded and reconnected.",
		}));

		const initialStatus: BotMcpServerStatus = {
			enabled: false,
			endpointUrl: "http://127.0.0.1:18791/mcp",
			port: 18791,
			grants: [],
		};
		const loadMcpStatus = vi.fn(async () => {
			useBotHostStore.setState({ mcpStatus: initialStatus, mcpLoading: false, mcpError: null });
			return initialStatus;
		});
		const setMcpEnabled = vi.fn(async (enabled: boolean) => {
			const prev = useBotHostStore.getState().mcpStatus ?? initialStatus;
			const next: BotMcpServerStatus = { ...prev, enabled };
			useBotHostStore.setState({ mcpStatus: next, mcpLoading: false, mcpError: null });
			return next;
		});
		const createdGrant = makeGrant({
			id: "grant-new",
			name: "Orca Agent",
			allowedActions: ["read_status", "chat", "memory_read"],
			allowedBotIds: [CHIEF.id],
			rateLimitPerHour: 45,
			dailyBudgetUsd: 10,
		});
		let createGrantSeq = 0;
		const createMcpGrant = vi.fn(async (input: CreateBotMcpGrantInput): Promise<CreateBotMcpGrantResult> => {
			createGrantSeq += 1;
			const nextGrant =
				createGrantSeq === 1
					? createdGrant
					: makeGrant({
							id: `grant-extra-${createGrantSeq}`,
							name: input.name,
							allowedActions: input.allowedActions,
							allowedBotIds: input.allowedBotIds,
							rateLimitPerHour: input.rateLimitPerHour ?? 30,
							maxConcurrent: input.maxConcurrent ?? 2,
							dailyBudgetUsd: input.dailyBudgetUsd ?? null,
						});
			const result: CreateBotMcpGrantResult = {
				grant: nextGrant,
				token: "omp_mcp_secret_token_once_xyz",
			};
			useBotHostStore.setState(state => ({
				mcpStatus: state.mcpStatus ? { ...state.mcpStatus, grants: [...state.mcpStatus.grants, nextGrant] } : null,
			}));
			return result;
		});
		const revokeMcpGrant = vi.fn(async (grantId: string): Promise<BotMcpGrantPublic> => {
			const revoked: BotMcpGrantPublic = { ...createdGrant, id: grantId, revokedAt: 1_700_000_123_000 };
			useBotHostStore.setState(state => ({
				mcpStatus: state.mcpStatus
					? {
							...state.mcpStatus,
							grants: state.mcpStatus.grants.map(g => (g.id === grantId ? revoked : g)),
						}
					: null,
			}));
			return revoked;
		});
		const deleteMcpGrant = vi.fn(async (grantId: string): Promise<boolean> => {
			useBotHostStore.setState(state => ({
				mcpStatus: state.mcpStatus
					? { ...state.mcpStatus, grants: state.mcpStatus.grants.filter(g => g.id !== grantId) }
					: null,
			}));
			return true;
		});

		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});

		// 1. Remote Safe Mode: BotSafeModeBanner renders prominently and wires to upgradeRemoteHost
		useBotHostStore.setState({
			hostMode: "remote",
			connected: false,
			connectionState: "disconnected",
			connection: { baseUrl: "https://safe-host.example.com", token: "tok" },
			hostSafeMode: safeModeInfo,
			savedRemoteHosts: [
				{
					id: "host-safe",
					name: "Safe Host",
					baseUrl: "https://safe-host.example.com",
					lastConnectedAt: 1_700_000_000_000,
				},
			],
			loadSavedRemoteHosts: vi.fn(async () => useBotHostStore.getState().savedRemoteHosts),
			upgradeRemoteHost,
		});
		globalThis.fetch = vi.fn(async () =>
			jsonResponse({
				ok: true,
				safeMode: true,
				safeModeReason: safeModeInfo.reason,
				dbSchemaVersion: 999,
				hostSchemaVersion: 12,
				recoveryHint: safeModeInfo.recoveryHint,
			}),
		) as unknown as typeof fetch;

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		const banner = document.querySelector("[data-bot-safe-mode-banner]");
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain("DB v999 > Host v12");
		const safeUpgradeBtn = document.querySelector<HTMLButtonElement>("[data-safe-mode-upgrade-btn]");
		await act(async () => {
			safeUpgradeBtn?.click();
		});
		expect(upgradeRemoteHost).toHaveBeenCalledWith("host-safe");

		// 2. Local mode: MCP External Access starts COLLAPSED by default, expands cleanly, toggles, creates/revokes/deletes grants
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "local",
				connected: true,
				connectionState: "connected",
				connection: null,
				hostSafeMode: null,
				bots: [CHIEF, OPS],
				mcpStatus: null,
				loadMcpStatus,
				setMcpEnabled,
				createMcpGrant,
				revokeMcpGrant,
				deleteMcpGrant,
			});
		});

		const mcpToggle = document.querySelector<HTMLButtonElement>("[data-host-mcp-toggle]");
		expect(mcpToggle).not.toBeNull();
		expect(mcpToggle?.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector("[data-host-mcp-body]")).toBeNull();
		// M10: loadMcpStatus runs immediately on modal open so collapsed pill accurately reflects Enabled/Disabled!
		expect(loadMcpStatus).toHaveBeenCalledTimes(1);
		expect(document.querySelector("[data-host-mcp-status-pill]")?.textContent).toContain("Disabled");

		// Expand MCP External Access -> displays already-loaded status
		await act(async () => {
			mcpToggle?.click();
		});
		expect(mcpToggle?.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector("[data-mcp-endpoint-url]")?.textContent).toBe("http://127.0.0.1:18791/mcp");

		// Toggle MCP enabled switch
		const enableSwitch = document.querySelector<HTMLButtonElement>("[data-mcp-enable-switch]");
		expect(enableSwitch?.getAttribute("aria-checked")).toBe("false");
		await act(async () => {
			enableSwitch?.click();
		});
		expect(setMcpEnabled).toHaveBeenCalledWith(true);
		expect(document.querySelector<HTMLButtonElement>("[data-mcp-enable-switch]")?.getAttribute("aria-checked")).toBe(
			"true",
		);

		// Fill out Create Token Grant form (including multi-bot checkbox & maxConcurrent) and submit
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-grant-name]"), "Orca Agent");
			toggleReactCheckbox(document.querySelector<HTMLInputElement>(`[data-mcp-bot-option="${CHIEF.id}"]`), true);
			toggleReactCheckbox(document.querySelector<HTMLInputElement>('[data-mcp-action="memory_read"]'), true);
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-rate-limit]"), "45");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-max-concurrent]"), "4");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-daily-budget]"), "10");
		});
		const createForm = document.querySelector<HTMLFormElement>("[data-mcp-create-grant-form]");
		await act(async () => {
			createForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createMcpGrant).toHaveBeenCalledWith({
			name: "Orca Agent",
			allowedActions: ["read_status", "chat", "memory_read"],
			allowedBotIds: [CHIEF.id],
			rateLimitPerHour: 45,
			maxConcurrent: 4,
			dailyBudgetUsd: 10,
		});

		// Blank dailyBudgetUsd sends null (unlimited); entering 0 sends 0 (strict $0 cap) with default maxConcurrent=2
		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-grant-name]"), "Unlimited Grant");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-daily-budget]"), "");
		});
		await act(async () => {
			createForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createMcpGrant).toHaveBeenLastCalledWith({
			name: "Unlimited Grant",
			allowedActions: ["read_status", "chat", "memory_read"],
			allowedBotIds: [CHIEF.id],
			rateLimitPerHour: 45,
			maxConcurrent: 2,
			dailyBudgetUsd: null,
		});

		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-grant-name]"), "Zero Cap Grant");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-daily-budget]"), "0");
		});
		await act(async () => {
			createForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(createMcpGrant).toHaveBeenLastCalledWith({
			name: "Zero Cap Grant",
			allowedActions: ["read_status", "chat", "memory_read"],
			allowedBotIds: [CHIEF.id],
			rateLimitPerHour: 45,
			maxConcurrent: 2,
			dailyBudgetUsd: 0,
		});

		// Verify one-time raw Bearer token & MCP JSON snippet rendered + copy buttons work
		const secretCard = document.querySelector("[data-mcp-created-secret]");
		expect(secretCard).not.toBeNull();
		expect(document.querySelector("[data-mcp-raw-token]")?.textContent).toBe("omp_mcp_secret_token_once_xyz");
		const snippetText = document.querySelector("[data-mcp-json-snippet]")?.textContent ?? "";
		const parsedSnippet = JSON.parse(snippetText) as {
			mcpServers: { "omp-bot": { type: string; url: string; headers: { Authorization: string } } };
		};
		expect(parsedSnippet.mcpServers["omp-bot"]).toEqual({
			type: "http",
			url: "http://127.0.0.1:18791/mcp",
			headers: { Authorization: "Bearer omp_mcp_secret_token_once_xyz" },
		});

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-mcp-copy-snippet]")?.click();
		});
		expect(writeText).toHaveBeenCalledWith(snippetText);

		// Grant appears in list; revoke marks it revoked, delete removes it
		expect(document.querySelector('[data-mcp-grant="grant-new"]')?.textContent).toContain("Orca Agent");
		expect(document.querySelector('[data-mcp-grant="grant-new"]')?.textContent).toContain("Chief");
		expect(document.querySelector('[data-mcp-grant="grant-new"]')?.textContent).toContain("45/h");
		expect(document.querySelector('[data-mcp-grant="grant-new"]')?.textContent).toContain("$10/d");

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-mcp-revoke="grant-new"]')?.click();
		});
		expect(revokeMcpGrant).toHaveBeenCalledWith("grant-new");
		expect(document.querySelector('[data-mcp-grant-revoked="grant-new"]')?.textContent).toContain("Revoked");
		expect(document.querySelector('[data-mcp-revoke="grant-new"]')).toBeNull();

		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-mcp-delete="grant-new"]')?.click();
		});
		expect(deleteMcpGrant).toHaveBeenCalledWith("grant-new");
		expect(document.querySelector('[data-mcp-grant="grant-new"]')).toBeNull();

		// 3. Remote mode capability gating: shown when connected with "mcp-server", hidden when lacking capability
		await act(async () => {
			useBotHostStore.setState({
				hostMode: "remote",
				connected: true,
				connectionState: "connected",
				hostBootstrapLoaded: true,
				connection: { baseUrl: "https://remote-mcp.example.com", token: "tok" },
				hostCapabilities: ["smart-auto", "mcp-server"],
				hostSafeMode: null,
			});
		});
		expect(document.querySelector("[data-host-mcp-access]")).not.toBeNull();

		await act(async () => {
			useBotHostStore.setState({
				hostCapabilities: ["smart-auto"],
			});
		});
		expect(document.querySelector("[data-host-mcp-access]")).toBeNull();
	});

	it("HostSettingsModal resolves relative /mcp endpointUrl against remote connection.baseUrl for display and MCP JSON snippet", async () => {
		const createdGrant = makeGrant({
			id: "grant-remote-relative",
			name: "Remote Client",
		});
		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/mcp/status") && method === "GET") {
				return jsonResponse({
					enabled: true,
					endpointUrl: "/mcp",
					grants: [],
				});
			}
			if (url.endsWith("/api/mcp/grants") && method === "POST") {
				return jsonResponse({
					grant: createdGrant,
					token: "omp_mcp_remote_token_once",
				});
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: ["smart-auto", "mcp-server"],
			connection: { baseUrl: "https://remote.example:18780/", token: "tok-remote" },
			hostSafeMode: null,
			savedRemoteHosts: [],
			bots: [CHIEF, OPS],
			mcpStatus: null,
			loadSavedRemoteHosts: vi.fn(async () => []),
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		const mcpToggle = document.querySelector<HTMLButtonElement>("[data-host-mcp-toggle]");
		expect(mcpToggle).not.toBeNull();
		await act(async () => {
			mcpToggle?.click();
		});
		expect(document.querySelector("[data-mcp-endpoint-url]")?.textContent).toBe("https://remote.example:18780/mcp");

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-mcp-copy-url]")?.click();
		});
		expect(writeText).toHaveBeenCalledWith("https://remote.example:18780/mcp");

		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-mcp-grant-name]"), "Remote Client");
		});
		const createForm = document.querySelector<HTMLFormElement>("[data-mcp-create-grant-form]");
		await act(async () => {
			createForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		const snippetText = document.querySelector("[data-mcp-json-snippet]")?.textContent ?? "";
		const parsedSnippet = JSON.parse(snippetText) as {
			mcpServers: { "omp-bot": { type: string; url: string; headers: { Authorization: string } } };
		};
		expect(parsedSnippet.mcpServers["omp-bot"]).toEqual({
			type: "http",
			url: "https://remote.example:18780/mcp",
			headers: { Authorization: "Bearer omp_mcp_remote_token_once" },
		});

		await act(async () => {
			document.querySelector<HTMLButtonElement>("[data-mcp-copy-snippet]")?.click();
		});
		expect(writeText).toHaveBeenCalledWith(snippetText);
	});

	it("useBotHostStore MCP actions work cleanly in local and remote modes", async () => {
		const grantA = makeGrant({ id: "g-local-1", name: "Local Client" });
		const revokedGrantA: BotMcpGrantPublic = { ...grantA, revokedAt: 1_700_000_555_000 };
		const localStatus: BotMcpServerStatus = {
			enabled: false,
			endpointUrl: "http://127.0.0.1:18791/mcp",
			port: 18791,
			grants: [],
		};

		const getMcpStatus = vi.fn(async () => localStatus);
		const setMcpEnabledBridge = vi.fn(async (enabled: boolean, port?: number) => ({
			...localStatus,
			enabled,
			...(port !== undefined ? { port } : {}),
		}));
		const createMcpGrantBridge = vi.fn(async (_input: CreateBotMcpGrantInput) => ({
			grant: grantA,
			token: "tok-local-once",
		}));
		const revokeMcpGrantBridge = vi.fn(async () => revokedGrantA);
		const deleteMcpGrantBridge = vi.fn(async () => ({ ok: true }));

		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				bots: {
					getMcpStatus,
					setMcpEnabled: setMcpEnabledBridge,
					createMcpGrant: createMcpGrantBridge,
					revokeMcpGrant: revokeMcpGrantBridge,
					deleteMcpGrant: deleteMcpGrantBridge,
				},
			},
		});

		// Local mode CRUD
		useBotHostStore.setState({ hostMode: "local", connection: null, connected: true, connectionState: "connected" });
		const loadedLocal = await useBotHostStore.getState().loadMcpStatus();
		expect(getMcpStatus).toHaveBeenCalledTimes(1);
		expect(loadedLocal).toEqual(localStatus);
		expect(useBotHostStore.getState().mcpStatus).toEqual(localStatus);

		const toggledLocal = await useBotHostStore.getState().setMcpEnabled(true, 18800);
		expect(setMcpEnabledBridge).toHaveBeenCalledWith(true, 18800);
		expect(toggledLocal?.enabled).toBe(true);
		expect(toggledLocal?.port).toBe(18800);

		const createdLocal = await useBotHostStore.getState().createMcpGrant({
			name: "Local Client",
			allowedActions: ["read_status", "chat"],
			allowedBotIds: ["*"],
		});
		expect(createdLocal).toEqual({ grant: grantA, token: "tok-local-once" });
		expect(useBotHostStore.getState().mcpStatus?.grants).toEqual([grantA]);

		const revokedLocal = await useBotHostStore.getState().revokeMcpGrant(grantA.id);
		expect(revokedLocal?.revokedAt).toBe(1_700_000_555_000);
		expect(useBotHostStore.getState().mcpStatus?.grants[0]?.revokedAt).toBe(1_700_000_555_000);

		const deletedLocal = await useBotHostStore.getState().deleteMcpGrant(grantA.id);
		expect(deletedLocal).toBe(true);
		expect(useBotHostStore.getState().mcpStatus?.grants).toEqual([]);

		// Remote mode CRUD + capability/404 fallback
		const remoteGrant = makeGrant({ id: "g-remote-1", name: "Remote Client" });
		const remoteCalls: Array<{ method: string; url: string; body: string | null }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? init.body : null;
			remoteCalls.push({ method, url, body });
			if (url.endsWith("/api/mcp/status")) {
				return jsonResponse({
					enabled: true,
					endpointUrl: "https://remote.example.com/mcp",
					grants: [],
				});
			}
			if (url.endsWith("/api/mcp/toggle")) {
				return jsonResponse({
					enabled: false,
					endpointUrl: "https://remote.example.com/mcp",
					grants: [],
				});
			}
			if (url.endsWith("/api/mcp/grants") && method === "POST") {
				return jsonResponse({ grant: remoteGrant, token: "tok-remote-once" });
			}
			if (url.endsWith("/api/mcp/grants/g-remote-1/revoke") && method === "POST") {
				return jsonResponse({ ...remoteGrant, revokedAt: 1_700_000_999_000 });
			}
			if (url.endsWith("/api/mcp/grants/g-remote-1") && method === "DELETE") {
				return jsonResponse({ ok: true });
			}
			return jsonResponse({}, 404);
		}) as unknown as typeof fetch;

		useBotHostStore.setState({
			hostMode: "remote",
			connection: { baseUrl: "https://remote.example.com", token: "tok-rem" },
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			hostCapabilities: ["smart-auto", "mcp-server"],
			mcpStatus: null,
		});

		const loadedRemote = await useBotHostStore.getState().loadMcpStatus();
		expect(loadedRemote?.enabled).toBe(true);
		expect(loadedRemote?.endpointUrl).toBe("https://remote.example.com/mcp");

		const toggledRemote = await useBotHostStore.getState().setMcpEnabled(false);
		expect(toggledRemote?.enabled).toBe(false);
		expect(remoteCalls.find(c => c.url.endsWith("/api/mcp/toggle"))?.body).toBe(JSON.stringify({ enabled: false }));

		const createdRemote = await useBotHostStore.getState().createMcpGrant({
			name: "Remote Client",
			allowedActions: ["read_status", "chat"],
			allowedBotIds: ["*"],
		});
		expect(createdRemote?.token).toBe("tok-remote-once");
		expect(useBotHostStore.getState().mcpStatus?.grants).toEqual([remoteGrant]);

		const revokedRemote = await useBotHostStore.getState().revokeMcpGrant(remoteGrant.id);
		expect(revokedRemote?.revokedAt).toBe(1_700_000_999_000);
		expect(useBotHostStore.getState().mcpStatus?.grants[0]?.revokedAt).toBe(1_700_000_999_000);

		const deletedRemote = await useBotHostStore.getState().deleteMcpGrant(remoteGrant.id);
		expect(deletedRemote).toBe(true);
		expect(useBotHostStore.getState().mcpStatus?.grants).toEqual([]);

		// Legacy remote host without "mcp-server" capability gracefully returns null without hitting network
		const callsBeforeLegacy = remoteCalls.length;
		useBotHostStore.setState({ hostCapabilities: ["smart-auto"] });
		expect(await useBotHostStore.getState().loadMcpStatus()).toBeNull();
		expect(remoteCalls.length).toBe(callsBeforeLegacy);

		// Remote host returning 404 on /api/mcp/status gracefully returns null with no error
		useBotHostStore.setState({ hostCapabilities: ["smart-auto", "mcp-server"] });
		globalThis.fetch = vi.fn(async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
		expect(await useBotHostStore.getState().loadMcpStatus()).toBeNull();
		expect(useBotHostStore.getState().mcpError).toBeNull();
	});

	it("useBotHostStore populates hostSafeMode when connecting to a remote host in Safe Mode and clears it on disconnect", async () => {
		const selectSavedHost = vi.fn(async () => ({
			baseUrl: "https://safe-db.example.com",
			token: "tok-safe",
			host: {
				id: "h-safe",
				name: "Safe Host",
				baseUrl: "https://safe-db.example.com",
				lastConnectedAt: 1,
			},
		}));
		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				botHost: {
					selectSavedHost,
					listSavedHosts: vi.fn(async () => [
						{ id: "h-safe", name: "Safe Host", baseUrl: "https://safe-db.example.com", lastConnectedAt: 1 },
					]),
					setCredential: vi.fn(async () => {}),
					clearCredential: vi.fn(async () => {}),
				},
			},
		});

		// Case 1: /api/events returns 503 and /health reports safeMode: true
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/events")) return new Response("Safe Mode", { status: 503 });
			if (url.endsWith("/health")) {
				return jsonResponse({
					ok: true,
					safeMode: true,
					safeModeReason: "Database schema version 999 is newer than host schema version 12.",
					dbSchemaVersion: 999,
					hostSchemaVersion: 12,
					crashCount: 2,
					recoveryHint: "Upgrade the remote host binary.",
					enteredAt: 1_700_000_200_000,
					capabilities: ["safe-mode", "host-upgrade"],
				});
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		await useBotHostStore.getState().connectSavedRemoteHost("h-safe");

		expect(useBotHostStore.getState().error).toBeNull();
		expect(useBotHostStore.getState().hostSafeMode).toEqual({
			active: true,
			reason: "Database schema version 999 is newer than host schema version 12.",
			dbSchemaVersion: 999,
			hostSchemaVersion: 12,
			crashCount: 2,
			recoveryHint: "Upgrade the remote host binary.",
			enteredAt: 1_700_000_200_000,
		});
		expect(useBotHostStore.getState().hostCapabilities).toEqual(["safe-mode", "host-upgrade"]);

		// Disconnect clears hostSafeMode
		useBotHostStore.getState().disconnect();
		expect(useBotHostStore.getState().hostSafeMode).toBeNull();

		// Case 2: /api/bootstrap returns HTTP 503 with safeMode: true directly
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/pair")) return jsonResponse({ token: "tok-paired" });
			if (url.endsWith("/api/events")) return jsonResponse({ ticket: "ws-ticket" });
			if (url.endsWith("/api/bootstrap")) {
				return jsonResponse(
					{
						safeMode: true,
						reason: "Crash loop protection engaged.",
						crashCount: 5,
						recoveryHint: "Upgrade or inspect remote logs.",
						enteredAt: 1_700_000_300_000,
					},
					503,
				);
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		await useBotHostStore.getState().connect("https://safe-boot.example.com", "PAIR-1234", "remote");
		expect(useBotHostStore.getState().error).toBeNull();
		expect(useBotHostStore.getState().hostSafeMode).toEqual({
			active: true,
			reason: "Crash loop protection engaged.",
			crashCount: 5,
			recoveryHint: "Upgrade or inspect remote logs.",
			enteredAt: 1_700_000_300_000,
		});

		useBotHostStore.getState().disconnect();
		expect(useBotHostStore.getState().hostSafeMode).toBeNull();

		// Case 3: /api/events fails and /api/host/info returns safeMode: true
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/events")) return new Response("Unavailable", { status: 503 });
			if (url.endsWith("/health")) return jsonResponse({ ok: true });
			if (url.endsWith("/api/host/info")) {
				return jsonResponse({
					safeMode: true,
					safeModeReason: "Database schema ahead of host binary.",
					dbSchemaVersion: 14,
					hostSchemaVersion: 12,
					recoveryHint: "Upgrade via Host Settings.",
					enteredAt: 1_700_000_400_000,
				});
			}
			return jsonResponse({});
		}) as unknown as typeof fetch;

		await useBotHostStore.getState().connectSavedRemoteHost("h-safe");
		expect(useBotHostStore.getState().error).toBeNull();
		expect(useBotHostStore.getState().hostSafeMode).toEqual({
			active: true,
			reason: "Database schema ahead of host binary.",
			dbSchemaVersion: 14,
			hostSchemaVersion: 12,
			recoveryHint: "Upgrade via Host Settings.",
			enteredAt: 1_700_000_400_000,
		});

		useBotHostStore.getState().disconnect();
		expect(useBotHostStore.getState().hostSafeMode).toBeNull();
	});

	it("HostSettingsModal manages collapsible Secret Vault login/origin entries (M11)", async () => {
		const savedSecret: BotVaultSecretMeta = {
			keyName: "GITHUB_LOGIN",
			description: "Prod GitHub",
			scope: "default",
			kind: "login",
			username: "octocat@example.com",
			allowedOrigins: ["https://github.com", "https://gist.github.com"],
			hasTotp: true,
			maskedHint: "••••99",
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		const listVaultSecrets = vi.fn(async () => []);
		const setVaultSecret = vi.fn(async () => savedSecret);
		const deleteVaultSecret = vi.fn(async () => true);

		useBotHostStore.setState({
			hostMode: "local",
			connected: true,
			connectionState: "connected",
			hostBootstrapLoaded: true,
			bots: [CHIEF],
			loadSavedRemoteHosts: vi.fn(async () => []),
			loadMcpStatus: vi.fn(async () => null),
			listVaultSecrets,
			setVaultSecret,
			deleteVaultSecret,
		});

		await mount(<HostSettingsModal open onClose={vi.fn()} />);

		const vaultToggle = document.querySelector<HTMLButtonElement>("[data-host-vault-toggle]");
		expect(vaultToggle).not.toBeNull();
		expect(vaultToggle?.getAttribute("aria-expanded")).toBe("false");
		expect(listVaultSecrets).not.toHaveBeenCalled();

		await act(async () => {
			vaultToggle?.click();
		});
		expect(vaultToggle?.getAttribute("aria-expanded")).toBe("true");
		expect(listVaultSecrets).toHaveBeenCalledTimes(1);

		await act(async () => {
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-vault-key-name]"), "github_login");
			setReactControlValue(document.querySelector<HTMLSelectElement>("[data-vault-kind]"), "login");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-vault-username]"), "octocat@example.com");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-vault-value]"), "super-secret-pass");
			setReactControlValue(
				document.querySelector<HTMLInputElement>("[data-vault-allowed-origins]"),
				"https://github.com, https://gist.github.com",
			);
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-vault-totp-secret]"), "JBSWY3DPEHPK3PXP");
			setReactControlValue(document.querySelector<HTMLInputElement>("[data-vault-description]"), "Prod GitHub");
		});
		const vaultForm = document.querySelector<HTMLFormElement>("[data-vault-entry-form]");
		await act(async () => {
			vaultForm?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(setVaultSecret).toHaveBeenCalledWith("GITHUB_LOGIN", "super-secret-pass", {
			kind: "login",
			description: "Prod GitHub",
			username: "octocat@example.com",
			allowedOrigins: ["https://github.com", "https://gist.github.com"],
			totpSecret: "JBSWY3DPEHPK3PXP",
		});
		expect(document.querySelector('[data-vault-secret="GITHUB_LOGIN"]')?.textContent).toContain(
			"octocat@example.com",
		);
		expect(document.querySelector('[data-vault-secret="GITHUB_LOGIN"]')?.textContent).toContain("2FA");
		expect(document.querySelector('[data-vault-secret="GITHUB_LOGIN"]')?.textContent).toContain("https://github.com");

		// Clicking delete opens a confirmation dialog first (F-18) — does NOT immediately delete on 1 click.
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[data-vault-delete="GITHUB_LOGIN"]')?.click();
		});
		expect(deleteVaultSecret).not.toHaveBeenCalled();
		const confirmDeleteBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
			btn => btn.textContent?.trim() === "Delete",
		);
		expect(confirmDeleteBtn).toBeDefined();
		await act(async () => {
			confirmDeleteBtn?.click();
			await Promise.resolve();
		});
		expect(deleteVaultSecret).toHaveBeenCalledWith("GITHUB_LOGIN");
		expect(document.querySelector('[data-vault-secret="GITHUB_LOGIN"]')).toBeNull();
	});

	it("keeps identical Batch E locale keys across en, zh, ko, ru, and th", () => {
		const requiredKeys = [
			"bots.safeMode.title",
			"bots.safeMode.badge",
			"bots.safeMode.schemaMismatch",
			"bots.safeMode.upgradeAction",
			"bots.mcp.title",
			"bots.mcp.subtitle",
			"bots.mcp.enabled",
			"bots.mcp.disabled",
			"bots.mcp.endpoint",
			"bots.mcp.copyUrl",
			"bots.mcp.createGrant",
			"bots.mcp.grantName",
			"bots.mcp.grantNamePlaceholder",
			"bots.mcp.actionsLabel",
			"bots.mcp.botsScope",
			"bots.mcp.allBots",
			"bots.mcp.rateLimit",
			"bots.mcp.dailyBudget",
			"bots.mcp.tokenOnceNotice",
			"bots.mcp.copyToken",
			"bots.mcp.copySnippet",
			"bots.mcp.copied",
			"bots.mcp.grantsEmpty",
			"bots.mcp.revoke",
			"bots.mcp.revoked",
			"bots.mcp.delete",
			"bots.mcp.action.read_status",
			"bots.mcp.action.chat",
			"bots.mcp.action.memory_read",
			"bots.mcp.action.routines_read",
			"bots.mcp.action.routines_trigger",
			"bots.mcp.legacyUnsupported",
		] as const;

		for (const dict of [en, zh, ko, ru, th] as const) {
			for (const key of requiredKeys) {
				expect(typeof dict[key], key).toBe("string");
				expect(dict[key].trim().length, key).toBeGreaterThan(0);
			}
		}
		const enKeys = Object.keys(en).sort();
		for (const dict of [zh, ko, ru, th] as const) {
			expect(Object.keys(dict).sort()).toEqual(enKeys);
		}
	});
});
