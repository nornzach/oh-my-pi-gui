import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BotConnectorActionInput,
	BotConnectorActionResult,
	BotConnectorItem,
	BotViewCard,
} from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { applyConnectorMutationToState, connectorItemKey, useBotHostStore } from "../../stores/bot-host";
import { BotConnectorCard, resetTrustedCatalogCacheForTests } from "./BotConnectorCard";
import { BotConnectorPopover } from "./BotConnectorPopover";
import { BotViewCardRenderer } from "./BotViewCardRenderer";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

function mount(node: ReactElement): { container: HTMLElement; root: Root } {
	const container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	const root = createRoot(container);
	act(() => {
		root.render(<I18nProvider>{node}</I18nProvider>);
	});
	roots.push(root);
	containers.push(container);
	return { container, root };
}

function findButton(root: ParentNode, textMatch: RegExp): HTMLButtonElement | null {
	const buttons = Array.from(root.querySelectorAll("button")) as unknown as HTMLButtonElement[];
	return buttons.find(btn => textMatch.test(btn.textContent ?? "")) ?? null;
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
	const proto = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value");
	if (proto?.set) proto.set.call(input, value);
	else input.value = value;
	const record = input as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	await act(async () => {
		props?.onChange?.({ target: input, currentTarget: input });
	});
}

function resetConnectorStoreState(): void {
	useBotHostStore.setState({
		connectorSnapshot: null,
		connectorSnapshotBotId: null,
		connectorItemsByKey: {},
		removedConnectorKeys: {},
		connectorsLoading: false,
		connectorsError: null,
		busyConnectorKey: null,
		pendingOAuth: null,
	});
	resetTrustedCatalogCacheForTests();
}

describe("Bot inline connectors (cards, popover, wizard, OAuth, store sync)", () => {
	afterEach(() => {
		while (roots.length > 0) {
			const root = roots.pop();
			act(() => {
				root?.unmount();
			});
		}
		while (containers.length > 0) {
			containers.pop()?.remove();
		}
		document.body.innerHTML = "";
		delete (window as unknown as { omp?: unknown }).omp;
		resetConnectorStoreState();
	});

	it("renders inline connectors viewCard with trust gate, Authorize, Inspect config, and Bind MCP", async () => {
		const runConnectorAction = vi.fn(
			async (input: BotConnectorActionInput): Promise<BotConnectorActionResult> => ({
				ok: true,
				message: `Done: ${input.action} ${input.id}`,
				...(input.action === "install" ? { activation: "restart-required" as const, restartRequired: true } : {}),
			}),
		);
		const prefsData = new Map<string, unknown>();
		(window as unknown as { omp: unknown }).omp = {
			bots: { runConnectorAction },
			pluginCatalog: { logo: vi.fn(async () => null) },
			prefs: {
				get: vi.fn(async (key: string) => prefsData.get(key)),
				set: vi.fn(async (key: string, val: unknown) => {
					prefsData.set(key, val);
				}),
			},
		};

		const card: BotViewCard = {
			id: "card-conn-1",
			title: "Plugins & Connectors · Linear",
			kind: "connectors",
			data: {
				items: [
					{
						itemType: "plugin",
						id: "linear@claude-plugins-official",
						name: "Linear",
						description: "Manage Linear issues",
						marketplace: "claude-plugins-official",
						source: "anthropics/claude-plugins-official",
						installed: false,
						enabled: false,
					},
					{
						itemType: "mcp",
						id: "slack",
						name: "slack",
						description: "Slack workspace MCP",
						target: "https://mcp.slack.com/mcp",
						transport: "http",
						status: "disconnected",
						authState: "required",
						installed: true,
						enabled: true,
					},
					{
						itemType: "mcp",
						id: "custom-crm",
						name: "custom-crm",
						description: "Company CRM MCP",
						transport: "http",
						installed: false,
						enabled: false,
						proposedMcp: {
							name: "custom-crm",
							transport: "http",
							url: "https://crm.example.com/mcp",
							headers: { Authorization: "Bearer secret" },
							scope: "user",
						},
					},
				],
			},
		};

		const { container } = mount(<BotViewCardRenderer card={card} />);
		expect(container.querySelector("[data-bot-connector-card]")).toBeTruthy();
		expect(container.querySelector("[data-bot-connector-target]")?.textContent).toContain(
			"https://mcp.slack.com/mcp",
		);

		// First-install trust confirmation gate
		const installBtn = findButton(container, /^Install$/i);
		expect(installBtn).toBeTruthy();
		await act(async () => {
			installBtn?.click();
			await Promise.resolve();
		});
		expect(runConnectorAction).not.toHaveBeenCalled();
		const trustConfirmBtn = findButton(document.body as unknown as ParentNode, /Trust and install/i);
		expect(trustConfirmBtn).toBeTruthy();
		await act(async () => {
			trustConfirmBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "plugin",
				action: "install",
				id: "linear@claude-plugins-official",
			}),
		);
		expect(container.querySelector("[data-bot-connector-restart-notice]")).toBeTruthy();

		// Authorize MCP
		const authBtn = findButton(container, /^Authorize$/i);
		expect(authBtn).toBeTruthy();
		await act(async () => {
			authBtn?.click();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "mcp",
				action: "reauth",
				id: "slack",
			}),
		);

		// Expandable proposedMcp preview + Bind & Connect
		const inspectBtn = findButton(container, /Inspect config/i);
		expect(inspectBtn).toBeTruthy();
		act(() => {
			inspectBtn?.click();
		});
		const preview = container.querySelector("[data-bot-proposed-mcp-preview]");
		expect(preview?.textContent).toContain("https://crm.example.com/mcp");
		expect(preview?.textContent).toContain("Authorization=••••");

		const bindBtn = findButton(container, /Bind & Connect/i);
		expect(bindBtn).toBeTruthy();
		await act(async () => {
			bindBtn?.click();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "mcp",
				action: "add_mcp",
				id: "custom-crm",
				scope: "user",
				mcpConfig: expect.objectContaining({
					type: "http",
					url: "https://crm.example.com/mcp",
					headers: { Authorization: "Bearer secret" },
				}),
			}),
		);
	});

	it("does NOT prefetch when closed, loads lazily on open, filters client-side instantaneously, and opens full McpServerWizard", async () => {
		const searchConnectors = vi.fn(async (query?: string) => ({
			query: query ?? "",
			connectedCount: 1,
			installedPluginCount: 0,
			marketplaceCount: 1,
			items: [
				{
					itemType: "mcp" as const,
					id: "slack",
					name: "slack",
					description: "Slack MCP",
					target: "https://mcp.slack.com/mcp",
					transport: "http" as const,
					status: "connected" as const,
					toolCount: 10,
					enabled: true,
					installed: true,
				},
				{
					itemType: "plugin" as const,
					id: "linear@claude-plugins-official",
					name: "Linear",
					description: "Issue tracker",
					marketplace: "claude-plugins-official",
					installed: false,
					enabled: false,
				},
			],
		}));
		const runConnectorAction = vi.fn(async (input: BotConnectorActionInput) => ({
			ok: true,
			message: input.action === "test" ? "Connection OK" : "Added",
			...(input.action === "test" ? { toolNames: ["search_pages"], durationMs: 18 } : {}),
		}));
		(window as unknown as { omp: unknown }).omp = {
			bots: { searchConnectors, runConnectorAction },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		const onSummaryChange = vi.fn();
		const { container, root } = mount(
			<BotConnectorPopover open={false} botId="chief" onClose={() => {}} onSummaryChange={onSummaryChange} />,
		);

		// Closed popover MUST NOT trigger wasted prefetch RPC.
		await act(async () => {
			await Promise.resolve();
		});
		expect(searchConnectors).not.toHaveBeenCalled();

		// Opening triggers a single lazy fetch.
		await act(async () => {
			root.render(
				<I18nProvider>
					<BotConnectorPopover open botId="chief" onClose={() => {}} onSummaryChange={onSummaryChange} />
				</I18nProvider>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(searchConnectors).toHaveBeenCalledTimes(1);
		expect(searchConnectors).toHaveBeenCalledWith(
			"",
			expect.objectContaining({ botId: "chief", bootIfNeeded: true, limit: 500 }),
		);
		expect(container.textContent).toContain("slack");
		expect(onSummaryChange).toHaveBeenCalledWith(1);

		// Client-side instant search across all cached items triggers ZERO extra RPCs!
		const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement | null;
		expect(searchInput).not.toBeNull();
		await setInputValue(searchInput!, "linear");
		expect(searchConnectors).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("Linear");
		expect(container.textContent).not.toContain("https://mcp.slack.com/mcp");

		// Open full McpServerWizard inside Modal
		const addBtn = findButton(container, /Bind MCP/i);
		expect(addBtn).toBeTruthy();
		act(() => {
			addBtn?.click();
		});

		const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("Add MCP server");
		expect(dialog?.textContent).toContain("Headers");

		const nameInput = dialog?.querySelector('input[placeholder*="cloudflare"]') as HTMLInputElement | null;
		const urlInput = dialog?.querySelector('input[placeholder*="https://example.com"]') as HTMLInputElement | null;
		expect(nameInput).not.toBeNull();
		expect(urlInput).not.toBeNull();
		await setInputValue(nameInput!, "MaaS Notion");
		await setInputValue(urlInput!, "https://mcp.notion.com/mcp");

		// Pre-save Test connection inside wizard
		const wizardTestBtn = findButton(dialog!, /^Test connection$/i);
		expect(wizardTestBtn).toBeTruthy();
		await act(async () => {
			wizardTestBtn?.click();
			await Promise.resolve();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "mcp",
				action: "test",
				id: "MaaS Notion",
				mcpConfig: expect.objectContaining({ type: "http", url: "https://mcp.notion.com/mcp" }),
			}),
			"chief",
		);

		// Save server via wizard
		const submitBtn = findButton(dialog!, /^Add server$/i);
		expect(submitBtn).toBeTruthy();
		await act(async () => {
			submitBtn?.click();
			await Promise.resolve();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "mcp",
				action: "add_mcp",
				id: "MaaS Notion",
				scope: "user",
				mcpConfig: expect.objectContaining({ type: "http", url: "https://mcp.notion.com/mcp" }),
			}),
			"chief",
		);
	});

	it("keeps popover open when clicking inside ConfirmDialog portal (P0 fix) and completes uninstall + remove MCP", async () => {
		const runConnectorAction = vi.fn(async () => ({ ok: true, message: "Done" }));
		useBotHostStore.setState({
			connectorSnapshotBotId: "chief",
			connectorSnapshot: {
				query: "",
				connectedCount: 1,
				installedPluginCount: 2,
				marketplaceCount: 1,
				items: [
					{
						itemType: "plugin",
						id: "linear@claude-plugins-official",
						name: "Linear",
						marketplace: "claude-plugins-official",
						sourceType: "marketplace",
						installed: true,
						enabled: true,
					},
					{
						itemType: "plugin",
						id: "my-npm-plugin",
						name: "my-npm-plugin",
						sourceType: "npm",
						installed: true,
						enabled: true,
					},
					{
						itemType: "mcp",
						id: "exa",
						name: "exa",
						transport: "http",
						status: "connected",
						installed: true,
						enabled: true,
					},
				],
			},
			connectorItemsByKey: {
				[connectorItemKey("plugin", "linear@claude-plugins-official")]: {
					itemType: "plugin",
					id: "linear@claude-plugins-official",
					name: "Linear",
					marketplace: "claude-plugins-official",
					sourceType: "marketplace",
					installed: true,
					enabled: true,
				},
				[connectorItemKey("plugin", "my-npm-plugin")]: {
					itemType: "plugin",
					id: "my-npm-plugin",
					name: "my-npm-plugin",
					sourceType: "npm",
					installed: true,
					enabled: true,
				},
				[connectorItemKey("mcp", "exa")]: {
					itemType: "mcp",
					id: "exa",
					name: "exa",
					transport: "http",
					status: "connected",
					installed: true,
					enabled: true,
				},
			},
		});
		(window as unknown as { omp: unknown }).omp = {
			bots: { runConnectorAction },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		const onClose = vi.fn();
		const { container } = mount(<BotConnectorPopover open botId="chief" onClose={onClose} />);

		// npm plugin must hide marketplace-only uninstall and upgrade buttons
		const npmRow = container.querySelector('[data-bot-connector-id="my-npm-plugin"]') as HTMLElement | null;
		expect(npmRow).not.toBeNull();
		expect(npmRow?.querySelector('button[aria-label="Uninstall"]')).toBeNull();
		expect(npmRow?.querySelector('button[aria-label="Upgrade"]')).toBeNull();

		// Marketplace plugin uninstall inside popover portal
		const linearRow = container.querySelector(
			'[data-bot-connector-id="linear@claude-plugins-official"]',
		) as HTMLElement | null;
		const uninstallBtn = linearRow?.querySelector('button[aria-label="Uninstall"]') as HTMLButtonElement | null;
		expect(uninstallBtn).not.toBeNull();
		act(() => {
			uninstallBtn?.click();
		});

		const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
		expect(dialog).not.toBeNull();
		expect(dialog?.textContent).toContain("shared across omp and all bots");

		const confirmBtn = findButton(dialog!, /^Uninstall$/i);
		expect(confirmBtn).not.toBeNull();

		// Simulate pointerdown on Confirm button inside portaled dialog — popover MUST NOT close!
		act(() => {
			const evt = new Event("pointerdown", { bubbles: true });
			confirmBtn?.dispatchEvent(evt);
		});
		expect(onClose).not.toHaveBeenCalled();

		await act(async () => {
			confirmBtn?.click();
			await Promise.resolve();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "plugin",
				action: "uninstall",
				id: "linear@claude-plugins-official",
			}),
			"chief",
		);

		// Remove MCP with confirmation dialog
		const exaRow = container.querySelector('[data-bot-connector-id="exa"]') as HTMLElement | null;
		const removeMcpBtn = exaRow?.querySelector('button[aria-label="Remove MCP"]') as HTMLButtonElement | null;
		expect(removeMcpBtn).not.toBeNull();
		act(() => {
			removeMcpBtn?.click();
		});
		const removeDialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
		expect(removeDialog).not.toBeNull();
		const confirmRemoveBtn = findButton(removeDialog!, /^Remove MCP$/i);
		expect(confirmRemoveBtn).not.toBeNull();
		await act(async () => {
			confirmRemoveBtn?.click();
			await Promise.resolve();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "mcp",
				action: "remove_mcp",
				id: "exa",
			}),
			"chief",
		);
	});

	it("reconciles historical BotConnectorCard rows live against store and renders connecting state cleanly", () => {
		const { container } = mount(
			<BotConnectorCard
				botId="chief"
				items={[
					{
						itemType: "mcp",
						id: "crm",
						name: "crm",
						transport: "http",
						installed: false,
						enabled: false,
						proposedMcp: { name: "crm", transport: "http", url: "https://crm.example.com/mcp" },
					},
					{
						itemType: "mcp",
						id: "booting-mcp",
						name: "booting-mcp",
						transport: "http",
						status: "connecting",
						installed: true,
						enabled: true,
					},
				]}
			/>,
		);

		expect(container.textContent).toContain("Ready to bind");
		expect(container.textContent).toContain("Connecting…");
		expect(container.textContent).not.toContain("Disconnected");

		// Live store update for another bot must NOT contaminate chief's card!
		act(() => {
			useBotHostStore.setState({
				connectorSnapshotBotId: "other-bot",
				connectorItemsByKey: {
					[connectorItemKey("mcp", "crm")]: {
						itemType: "mcp",
						id: "crm",
						name: "crm",
						transport: "http",
						target: "https://crm.example.com/mcp",
						status: "connected",
						toolCount: 5,
						installed: true,
						enabled: true,
					},
				},
			});
		});
		expect(container.textContent).toContain("Ready to bind");
		expect(container.textContent).not.toContain("Connected · 5 tools");

		// Live store update for the matching bot reconciles historical proposed card into live Connected state!
		act(() => {
			useBotHostStore.setState({
				connectorSnapshotBotId: "chief",
				connectorItemsByKey: {
					[connectorItemKey("mcp", "crm")]: {
						itemType: "mcp",
						id: "crm",
						name: "crm",
						transport: "http",
						target: "https://crm.example.com/mcp",
						status: "connected",
						authState: "authorized",
						toolCount: 5,
						installed: true,
						enabled: true,
					},
				},
			});
		});

		expect(container.textContent).toContain("Connected · 5 tools");
		expect(container.textContent).not.toContain("Ready to bind");
		// Connected OAuth HTTP MCP exposes Reconnect & Re-authorize actions
		const crmRow = container.querySelector('[data-bot-connector-id="crm"]') as HTMLElement | null;
		expect(crmRow?.querySelector('button[aria-label="Reconnect"]')).not.toBeNull();
		expect(crmRow?.querySelector('button[aria-label="Re-authorize"]')).not.toBeNull();

		// Removing crm in store marks historical chat card as Removed instead of falling back to stale local state!
		act(() => {
			const patch = applyConnectorMutationToState(useBotHostStore.getState(), {
				removedId: "crm",
				itemType: "mcp",
				action: "remove_mcp",
			});
			useBotHostStore.setState(patch);
		});
		expect(container.querySelector('[data-bot-connector-id="crm"][data-bot-connector-removed]')).not.toBeNull();
		expect(container.textContent).toContain("Removed");
		expect(container.textContent).not.toContain("Connected · 5 tools");
	});

	it("renders inline OAuth manual code paste & cancel bar and enforces global busy lock across rows", async () => {
		const submitConnectorOAuth = vi.fn(async () => ({ ok: true }));
		const cancelConnectorOAuth = vi.fn(async () => ({ ok: true }));
		const openExternal = vi.fn(async () => {});
		const deferred = Promise.withResolvers<BotConnectorActionResult>();
		const runConnectorAction = vi.fn(() => deferred.promise);

		(window as unknown as { omp: unknown }).omp = {
			bots: { runConnectorAction, submitConnectorOAuth, cancelConnectorOAuth },
			system: { openExternal },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		useBotHostStore.setState({
			pendingOAuth: {
				requestId: "req-1",
				botId: "chief",
				connectorId: "slack",
				url: "https://auth.slack.com/authorize",
				title: "Authorize Slack MCP",
			},
		});

		const { container } = mount(
			<BotConnectorCard
				botId="chief"
				items={[
					{
						itemType: "mcp",
						id: "slack",
						name: "slack",
						transport: "http",
						status: "disconnected",
						authState: "required",
						installed: true,
						enabled: true,
					},
					{
						itemType: "mcp",
						id: "exa",
						name: "exa",
						transport: "http",
						status: "connected",
						toolCount: 2,
						installed: true,
						enabled: true,
					},
				]}
			/>,
		);

		const oauthBar = container.querySelector("[data-bot-connector-oauth]") as HTMLElement | null;
		expect(oauthBar).not.toBeNull();
		const openBtn = findButton(oauthBar!, /Open login page/i);
		act(() => {
			openBtn?.click();
		});
		expect(openExternal).toHaveBeenCalledWith("https://auth.slack.com/authorize");

		const codeInput = oauthBar?.querySelector('input[type="text"]') as HTMLInputElement | null;
		expect(codeInput).not.toBeNull();
		await setInputValue(codeInput!, "oauth-code-xyz");
		const submitBtn = findButton(oauthBar!, /^Submit$/i);
		await act(async () => {
			submitBtn?.click();
			await Promise.resolve();
		});
		expect(submitConnectorOAuth).toHaveBeenCalledWith("req-1", "oauth-code-xyz");
		expect(useBotHostStore.getState().pendingOAuth).toBeNull();

		// Cancel OAuth flow
		act(() => {
			useBotHostStore.setState({
				pendingOAuth: {
					requestId: "req-2",
					botId: "chief",
					connectorId: "slack",
					title: "Authorize Slack MCP",
				},
			});
		});
		const cancelBtn = findButton(container, /Cancel auth/i);
		await act(async () => {
			cancelBtn?.click();
			await Promise.resolve();
		});
		expect(cancelConnectorOAuth).toHaveBeenCalledWith("chief", "slack", "req-2");
		expect(useBotHostStore.getState().pendingOAuth).toBeNull();

		// Global busy lock: clicking Test on exa disables buttons on slack row too!
		const exaTestBtn = container.querySelector(
			'[data-bot-connector-id="exa"] button[aria-label="Test connection"]',
		) as HTMLButtonElement | null;
		const slackAuthBtn = findButton(
			container.querySelector('[data-bot-connector-id="slack"]') as ParentNode,
			/^Authorize$/i,
		);
		expect(exaTestBtn).not.toBeNull();
		expect(slackAuthBtn).not.toBeNull();

		await act(async () => {
			exaTestBtn?.click();
		});
		expect(useBotHostStore.getState().busyConnectorKey).toBe(connectorItemKey("mcp", "exa"));
		expect(slackAuthBtn?.disabled).toBe(true);
		expect(container.querySelector('[data-bot-connector-feedback="testing"]')).not.toBeNull();

		await act(async () => {
			deferred.resolve({
				ok: true,
				message: 'MCP "exa" healthy (2 tools).',
				toolNames: ["web_search_exa", "web_fetch_exa"],
				durationMs: 42,
			});
			await Promise.resolve();
		});
		expect(useBotHostStore.getState().busyConnectorKey).toBeNull();
		const okBanner = container.querySelector('[data-bot-connector-feedback="ok"]');
		expect(okBanner?.textContent).toContain("Connection test for exa passed.");
		expect(okBanner?.querySelector("span[title]")?.getAttribute("title")).toBe('MCP "exa" healthy (2 tools).');
		expect(okBanner?.textContent).toContain("42ms");
		expect(okBanner?.textContent).toContain("web_search_exa");
	});

	it("preserves catalog plugin row on uninstall, swaps update_mcp renames atomically, and refetches on bot switch", async () => {
		// 1. Plugin uninstall transitions existing catalog item to uninstalled/disabled instead of deleting it
		const linearPlugin = {
			itemType: "plugin" as const,
			id: "linear@claude-plugins-official",
			name: "Linear",
			marketplace: "claude-plugins-official",
			sourceType: "marketplace" as const,
			installed: true,
			enabled: true,
		};
		useBotHostStore.setState({
			connectorSnapshotBotId: "bot-a",
			connectorSnapshot: {
				query: "",
				connectedCount: 1,
				installedPluginCount: 1,
				marketplaceCount: 1,
				items: [
					{
						itemType: "mcp",
						id: "old-mcp",
						name: "old-mcp",
						transport: "http",
						status: "connected",
						installed: true,
						enabled: true,
					},
					linearPlugin,
				],
			},
			connectorItemsByKey: {
				[connectorItemKey("mcp", "old-mcp")]: {
					itemType: "mcp",
					id: "old-mcp",
					name: "old-mcp",
					transport: "http",
					status: "connected",
					installed: true,
					enabled: true,
				},
				[connectorItemKey("plugin", linearPlugin.id)]: linearPlugin,
			},
		});

		const { container: cardContainer } = mount(<BotConnectorCard botId="bot-a" items={[linearPlugin]} />);
		expect(cardContainer.textContent).toContain("Enabled");

		act(() => {
			const patch = applyConnectorMutationToState(useBotHostStore.getState(), {
				removedId: linearPlugin.id,
				itemType: "plugin",
				action: "uninstall",
			});
			useBotHostStore.setState(patch);
		});

		const afterUninstall = useBotHostStore.getState();
		const uninstalledEntry = afterUninstall.connectorItemsByKey[connectorItemKey("plugin", linearPlugin.id)];
		expect(uninstalledEntry).toBeDefined();
		expect(uninstalledEntry?.installed).toBe(false);
		expect(uninstalledEntry?.enabled).toBe(false);
		expect(afterUninstall.connectorSnapshot?.items.some(item => item.id === linearPlugin.id)).toBe(true);
		expect(afterUninstall.connectorSnapshot?.installedPluginCount).toBe(0);
		// Historical chat card reconciles immediately from Enabled -> Available + Install
		expect(cardContainer.textContent).toContain("Available");
		expect(findButton(cardContainer, /^Install$/i)).not.toBeNull();

		// 2. update_mcp rename atomically deletes old-id and inserts new-id with no ghost row
		const runConnectorAction = vi.fn(async () => ({
			ok: true,
			message: 'MCP connector "new-mcp" updated.',
			item: {
				itemType: "mcp" as const,
				id: "new-mcp",
				name: "new-mcp",
				transport: "http" as const,
				target: "https://new.example.com/mcp",
				status: "connected" as const,
				installed: true,
				enabled: true,
			},
		}));
		const searchConnectors = vi.fn(async (_query?: string, opts?: { botId?: string }) => ({
			query: "",
			connectedCount: 1,
			installedPluginCount: 0,
			marketplaceCount: 0,
			items: [
				{
					itemType: "mcp" as const,
					id: opts?.botId === "bot-b" ? "beta-mcp" : "alpha-mcp",
					name: opts?.botId === "bot-b" ? "beta-mcp" : "alpha-mcp",
					transport: "http" as const,
					status: "connected" as const,
					installed: true,
					enabled: true,
				},
			],
		}));
		(window as unknown as { omp: unknown }).omp = {
			bots: { runConnectorAction, searchConnectors },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		await act(async () => {
			await useBotHostStore.getState().runConnectorAction(
				{
					itemType: "mcp",
					action: "update_mcp",
					id: "old-mcp",
					targetId: "new-mcp",
					mcpConfig: { type: "http", url: "https://new.example.com/mcp" },
				},
				"bot-a",
			);
		});

		const afterRename = useBotHostStore.getState();
		expect(afterRename.connectorItemsByKey[connectorItemKey("mcp", "old-mcp")]).toBeUndefined();
		expect(afterRename.connectorItemsByKey[connectorItemKey("mcp", "new-mcp")]?.name).toBe("new-mcp");
		expect(afterRename.connectorSnapshot?.items.some(item => item.id === "old-mcp")).toBe(false);
		expect(afterRename.connectorSnapshot?.items.some(item => item.id === "new-mcp")).toBe(true);

		// 3. Cross-bot cache invalidation: switching from bot-a to bot-b refetches Bot B's connectors
		act(() => {
			resetConnectorStoreState();
		});
		const { container: popContainer, root: popRoot } = mount(
			<BotConnectorPopover open botId="bot-a" onClose={() => {}} />,
		);
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(searchConnectors).toHaveBeenCalledTimes(1);
		expect(useBotHostStore.getState().connectorSnapshotBotId).toBe("bot-a");
		expect(popContainer.textContent).toContain("alpha-mcp");

		await act(async () => {
			popRoot.render(
				<I18nProvider>
					<BotConnectorPopover open botId="bot-b" onClose={() => {}} />
				</I18nProvider>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(searchConnectors).toHaveBeenCalledTimes(2);
		expect(useBotHostStore.getState().connectorSnapshotBotId).toBe("bot-b");
		expect(popContainer.textContent).toContain("beta-mcp");
		expect(popContainer.textContent).not.toContain("alpha-mcp");
	});

	it("renders Load official catalogs CTA when marketplaceCount is 0, filters popover OAuth by botId, and handles mid-flight bot switch", async () => {
		const botADeferred = Promise.withResolvers<{
			query: string;
			items: Array<{
				itemType: "mcp";
				id: string;
				name: string;
				status: "connected";
				installed: true;
				enabled: true;
			}>;
			connectedCount: number;
			installedPluginCount: number;
			marketplaceCount: number;
		}>();
		const botBDeferred = Promise.withResolvers<{
			query: string;
			items: [];
			connectedCount: number;
			installedPluginCount: number;
			marketplaceCount: number;
		}>();

		const searchConnectors = vi.fn(
			async (
				_query?: string,
				opts?: { botId?: string; allowSeed?: boolean; refresh?: boolean; bootIfNeeded?: boolean; limit?: number },
			) => {
				if (opts?.allowSeed) {
					return {
						query: "",
						connectedCount: 0,
						installedPluginCount: 0,
						marketplaceCount: 2,
						items: [
							{
								itemType: "plugin" as const,
								id: "linear@claude-plugins-official",
								name: "Linear",
								marketplace: "claude-plugins-official",
								installed: false,
								enabled: false,
							},
						],
					};
				}
				if (opts?.botId === "bot-a") return await botADeferred.promise;
				return await botBDeferred.promise;
			},
		);
		(window as unknown as { omp: unknown }).omp = {
			bots: { searchConnectors },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		// Set pendingOAuth for bot-a only
		useBotHostStore.setState({
			pendingOAuth: {
				requestId: "req-a",
				botId: "bot-a",
				connectorId: "slack",
				title: "Authorize Bot A Slack",
			},
		});

		const { container, root } = mount(<BotConnectorPopover open botId="bot-a" onClose={() => {}} />);
		expect(container.querySelector("[data-bot-connector-oauth]")).not.toBeNull();
		expect(searchConnectors).toHaveBeenCalledTimes(1);

		// Switch to bot-b WHILE bot-a is still loading!
		await act(async () => {
			root.render(
				<I18nProvider>
					<BotConnectorPopover open botId="bot-b" onClose={() => {}} />
				</I18nProvider>,
			);
			await Promise.resolve();
		});
		// OAuth bar for bot-a MUST be hidden when viewing bot-b
		expect(container.querySelector("[data-bot-connector-oauth]")).toBeNull();
		// Bot-b fetch started immediately despite bot-a still in-flight
		expect(searchConnectors).toHaveBeenCalledTimes(2);

		// Bot-b resolves first with marketplaceCount: 0
		await act(async () => {
			botBDeferred.resolve({
				query: "",
				items: [],
				connectedCount: 0,
				installedPluginCount: 0,
				marketplaceCount: 0,
			});
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(useBotHostStore.getState().connectorSnapshotBotId).toBe("bot-b");

		// Stale bot-a response resolves AFTER bot-b and MUST be ignored!
		await act(async () => {
			botADeferred.resolve({
				query: "",
				items: [
					{
						itemType: "mcp",
						id: "stale-a-mcp",
						name: "stale-a-mcp",
						status: "connected",
						installed: true,
						enabled: true,
					},
				],
				connectedCount: 1,
				installedPluginCount: 0,
				marketplaceCount: 1,
			});
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(useBotHostStore.getState().connectorSnapshotBotId).toBe("bot-b");
		expect(container.textContent).not.toContain("stale-a-mcp");

		// Explicit "Load official catalogs" CTA appears when marketplaceCount === 0 and triggers allowSeed: true
		const seedBtn = container.querySelector("[data-bot-connector-seed]") as HTMLButtonElement | null;
		expect(seedBtn).not.toBeNull();
		await act(async () => {
			seedBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(searchConnectors).toHaveBeenLastCalledWith(
			"",
			expect.objectContaining({
				botId: "bot-b",
				refresh: true,
				bootIfNeeded: true,
				allowSeed: true,
				limit: 500,
			}),
		);
		expect(container.textContent).toContain("Linear");
	});

	it("hides Re-authorize on non-OAuth HTTP MCPs, keeps it on OAuth MCPs, and shows progress + localized feedback", async () => {
		const reauthDeferred = Promise.withResolvers<{
			ok: boolean;
			code?: string;
			message: string;
			error?: string;
		}>();
		const runConnectorAction = vi.fn(async (input: { action: string; id: string }) => {
			if (input.action === "reauth") return await reauthDeferred.promise;
			if (input.action === "connect" && input.id === "exa") {
				return {
					ok: false,
					code: "native_exa_shadowed",
					message: "raw shadowed exa",
					error: "raw shadowed exa",
				};
			}
			return { ok: true, message: "ok" };
		});
		useBotHostStore.setState({ runConnectorAction: runConnectorAction as never });

		const nonOAuthExa: BotConnectorItem = {
			itemType: "mcp",
			id: "exa",
			name: "exa",
			transport: "http",
			target: "https://mcp.exa.ai/mcp",
			status: "disconnected",
			authState: "none",
			installed: true,
			enabled: true,
			scope: "user",
		};
		const oauthSlack: BotConnectorItem = {
			itemType: "mcp",
			id: "slack:slack",
			name: "slack:slack",
			transport: "http",
			target: "https://mcp.slack.com/mcp",
			status: "connected",
			authState: "authorized",
			installed: true,
			enabled: true,
			toolCount: 30,
		};

		const { container } = mount(<BotConnectorCard botId="chief" items={[nonOAuthExa, oauthSlack]} />);
		const exaRow = container.querySelector('[data-bot-connector-id="exa"]') as HTMLElement;
		const slackRow = container.querySelector('[data-bot-connector-id="slack:slack"]') as HTMLElement;

		// Non-OAuth HTTP MCP (authState="none") must NOT show the Re-authorize key button.
		expect(exaRow.querySelector('button[aria-label="Re-authorize"]')).toBeNull();
		// OAuth-backed MCP (authState="authorized") MUST show the Re-authorize key button.
		const slackReauthBtn = slackRow.querySelector('button[aria-label="Re-authorize"]') as HTMLButtonElement | null;
		expect(slackReauthBtn).not.toBeNull();

		// Clicking Connect on shadowed Exa shows localized native-Exa explanation.
		const exaConnectBtn = findButton(exaRow, /^Connect$/i);
		expect(exaConnectBtn).toBeTruthy();
		await act(async () => {
			exaConnectBtn?.click();
			await Promise.resolve();
		});
		expect(exaRow.querySelector('[data-bot-connector-feedback="error"]')?.textContent).toContain(
			"Built-in Exa web search already covers",
		);

		// Clicking Re-authorize on Slack immediately renders in-progress feedback while running.
		act(() => {
			slackReauthBtn?.click();
		});
		expect(slackRow.querySelector('[data-bot-connector-feedback="reauthorizing"]')?.textContent).toContain(
			"Starting authorization",
		);

		// Resolving with oauth_not_required renders localized message with timestamp.
		await act(async () => {
			reauthDeferred.resolve({
				ok: false,
				code: "oauth_not_required",
				message: "Server connection succeeded without OAuth; reauthorization is not required.",
				error: "Server connection succeeded without OAuth; reauthorization is not required.",
			});
			await Promise.resolve();
			await Promise.resolve();
		});
		const feedbackEl = slackRow.querySelector('[data-bot-connector-feedback="error"]');
		expect(feedbackEl?.textContent).toContain("This connector does not use OAuth; re-authorization is not required.");
	});

	it("renders builtinSkipped reason and missingEnvVars warning cleanly on BotConnectorCard", () => {
		const builtinExa: BotConnectorItem = {
			itemType: "mcp",
			id: "exa",
			name: "exa",
			transport: "http",
			target: "https://mcp.exa.ai/mcp",
			status: "disconnected",
			authState: "none",
			builtinSkipped: true,
			builtinReason: "Built-in Exa web search already covers this server",
			installed: true,
			enabled: true,
		};
		const missingGh: BotConnectorItem = {
			itemType: "mcp",
			id: "github",
			name: "github",
			transport: "http",
			target: "https://api.githubcopilot.com/mcp/",
			status: "disconnected",
			authState: "none",
			missingEnvVars: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
			installed: true,
			enabled: true,
		};

		const { container } = mount(<BotConnectorCard botId="chief" items={[builtinExa, missingGh]} />);
		const exaRow = container.querySelector('[data-bot-connector-id="exa"]') as HTMLElement;
		const ghRow = container.querySelector('[data-bot-connector-id="github"]') as HTMLElement;

		expect(exaRow.textContent).toContain("Built-in");
		expect(exaRow.querySelector("[data-bot-connector-builtin-reason]")?.textContent).toContain(
			"Built-in Exa web search already covers this server",
		);
		// Reconnect icon is hidden on builtinSkipped rows.
		expect(exaRow.querySelector('button[aria-label="Reconnect"]')).toBeNull();
		expect(ghRow.querySelector("[data-bot-connector-missing-env]")?.textContent).toContain(
			"GITHUB_PERSONAL_ACCESS_TOKEN",
		);
	});

	it("clears stale diagnostics on state transitions, gates OAuth Authorize to HTTP/SSE, and suppresses duplicate OAuth bars", async () => {
		const runConnectorAction = vi.fn(async () => ({
			ok: true,
			itemType: "mcp" as const,
			status: "disconnected" as const,
			authRequired: true,
			message: "Authorization required.",
			item: {
				itemType: "mcp" as const,
				id: "exa",
				name: "exa",
				transport: "http" as const,
				target: "https://mcp.exa.ai/mcp",
				status: "disconnected" as const,
				authState: "required" as const,
				lastError: "HTTP 401 Unauthorized",
				installed: true,
				enabled: true,
			},
		}));
		useBotHostStore.setState({
			runConnectorAction: runConnectorAction as never,
			pendingOAuth: {
				requestId: "req-dup",
				botId: "chief",
				connectorId: "exa",
				title: "Authorize Exa",
			},
		});

		const initialBuiltinExa: BotConnectorItem = {
			itemType: "mcp",
			id: "exa",
			name: "exa",
			transport: "http",
			target: "https://mcp.exa.ai/mcp",
			status: "disconnected",
			authState: "none",
			builtinSkipped: true,
			builtinReason: "Built-in Exa web search already covers this server",
			installed: true,
			enabled: true,
		};
		const stdio401: BotConnectorItem = {
			itemType: "mcp",
			id: "local-cli",
			name: "local-cli",
			transport: "stdio",
			target: "npx local-cli",
			status: "disconnected",
			authState: "none",
			lastError: "HTTP 401 Unauthorized from upstream",
			installed: true,
			enabled: true,
		};

		const { container } = mount(
			<BotConnectorCard botId="chief" items={[initialBuiltinExa, stdio401]} hideOAuthBar />,
		);

		// hideOAuthBar suppresses the card-level OAuth bar when the enclosing chat panel owns it.
		expect(container.querySelector("[data-bot-connector-oauth]")).toBeNull();

		// stdio server with "401 Unauthorized" in lastError MUST NOT show an OAuth Authorize button.
		const stdioRow = container.querySelector('[data-bot-connector-id="local-cli"]') as HTMLElement;
		expect(findButton(stdioRow, /^Authorize$/i)).toBeNull();
		expect(findButton(stdioRow, /^Connect$/i)).toBeTruthy();

		// Connecting a previously builtinSkipped server that transitions to authState="required"
		// clears stale builtinSkipped, exposes Authorize, and does NOT show a misleading green "Connected" banner.
		const exaRow = container.querySelector('[data-bot-connector-id="exa"]') as HTMLElement;
		const connectBtn = findButton(exaRow, /^Connect$/i);
		expect(connectBtn).toBeTruthy();
		await act(async () => {
			connectBtn?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(exaRow.querySelector("[data-bot-connector-builtin-reason]")).toBeNull();
		expect(exaRow.querySelector('[data-bot-connector-feedback="ok"]')).toBeNull();
		expect(findButton(exaRow, /^Authorize$/i)).toBeTruthy();
		expect(exaRow.querySelector("[data-bot-connector-last-error]")?.textContent).toContain("401 Unauthorized");

		// Live store transition to connected clears stale lastError completely (never resurrects from historical item).
		act(() => {
			const patch = applyConnectorMutationToState(useBotHostStore.getState(), {
				action: "reauth",
				itemType: "mcp",
				item: {
					itemType: "mcp",
					id: "exa",
					name: "exa",
					transport: "http",
					target: "https://mcp.exa.ai/mcp",
					status: "connected",
					authState: "authorized",
					toolCount: 2,
					installed: true,
					enabled: true,
				},
			});
			useBotHostStore.setState({ ...patch, connectorSnapshotBotId: "chief" });
		});
		expect(exaRow.querySelector("[data-bot-connector-last-error]")).toBeNull();
		expect(exaRow.textContent).toContain("Connected · 2 tools");
	});
});
