import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotConnectorActionInput, BotConnectorActionResult, BotViewCard } from "../../../shared/bot-protocol";
import { I18nProvider } from "../../lib/i18n";
import { BotConnectorCard } from "./BotConnectorCard";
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

function mount(node: ReactElement): HTMLElement {
	const container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	const root = createRoot(container);
	act(() => {
		root.render(<I18nProvider>{node}</I18nProvider>);
	});
	roots.push(root);
	containers.push(container);
	return container;
}

function findButton(container: HTMLElement, textMatch: RegExp): HTMLButtonElement | null {
	const buttons = Array.from(container.querySelectorAll("button")) as unknown as HTMLButtonElement[];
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

describe("Bot inline connectors (Grok-style cards & composer popover)", () => {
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
		delete (window as unknown as { omp?: unknown }).omp;
	});

	it("renders inline connectors viewCard and executes Install, Authorize, and Bind MCP in-place", async () => {
		const runConnectorAction = vi.fn(
			async (input: BotConnectorActionInput): Promise<BotConnectorActionResult> => ({
				ok: true,
				message: `Done: ${input.action} ${input.id}`,
			}),
		);
		(window as unknown as { omp: unknown }).omp = {
			bots: { runConnectorAction },
			pluginCatalog: { logo: vi.fn(async () => null) },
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
						installed: false,
						enabled: false,
					},
					{
						itemType: "mcp",
						id: "slack",
						name: "slack",
						description: "https://mcp.slack.com/mcp",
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
						proposedMcp: { name: "custom-crm", transport: "http", url: "https://crm.example.com/mcp" },
					},
				],
			},
		};

		const container = mount(<BotViewCardRenderer card={card} />);
		expect(container.querySelector("[data-bot-connector-card]")).toBeTruthy();

		const installBtn = findButton(container, /^Install$/i);
		expect(installBtn).toBeTruthy();
		await act(async () => {
			installBtn?.click();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			expect.objectContaining({
				itemType: "plugin",
				action: "install",
				id: "linear@claude-plugins-official",
			}),
		);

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
				mcpConfig: expect.objectContaining({ type: "http", url: "https://crm.example.com/mcp" }),
			}),
		);
	});

	it("opens composer connector popover, searches shared connectors, and binds a custom MCP", async () => {
		const searchConnectors = vi.fn(async (query?: string) => ({
			query: query ?? "",
			connectedCount: 1,
			installedPluginCount: 1,
			marketplaceCount: 1,
			items: [
				{
					itemType: "mcp" as const,
					id: "slack",
					name: "slack",
					description: "https://mcp.slack.com/mcp",
					transport: "http" as const,
					status: "connected" as const,
					toolCount: 10,
					enabled: true,
					installed: true,
				},
			],
		}));
		const runConnectorAction = vi.fn(async () => ({ ok: true, message: "Added" }));
		(window as unknown as { omp: unknown }).omp = {
			bots: { searchConnectors, runConnectorAction },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		const onSummaryChange = vi.fn();
		const container = mount(
			<BotConnectorPopover open botId="chief" onClose={() => {}} onSummaryChange={onSummaryChange} />,
		);

		await act(async () => {
			await new Promise(resolve => setTimeout(resolve, 25));
		});
		expect(searchConnectors).toHaveBeenCalled();
		expect(container.textContent).toContain("slack");
		expect(onSummaryChange).toHaveBeenCalledWith(2);

		const addToggle = findButton(container, /Bind MCP/i);
		expect(addToggle).toBeTruthy();
		act(() => {
			addToggle?.click();
		});

		const inputs = Array.from(container.querySelectorAll('input[type="text"]')) as unknown as HTMLInputElement[];
		expect(inputs.length).toBeGreaterThanOrEqual(2);
		await setInputValue(inputs[0]!, "notion");
		await setInputValue(inputs[1]!, "https://mcp.notion.com/mcp");

		const submitBtn = findButton(container, /Bind & Connect/i);
		expect(submitBtn).toBeTruthy();
		await act(async () => {
			submitBtn?.click();
		});
		expect(runConnectorAction).toHaveBeenCalledWith(
			{
				itemType: "mcp",
				action: "add_mcp",
				id: "notion",
				scope: "user",
				mcpConfig: { type: "http", url: "https://mcp.notion.com/mcp" },
			},
			"chief",
		);
	});

	it("keeps feedback banner mounted in-place while re-testing an MCP connector and shows latency & tools", async () => {
		const deferred = Promise.withResolvers<{
			ok: boolean;
			message: string;
			toolNames?: string[];
			durationMs?: number;
		}>();
		const runConnectorAction = vi.fn(() => deferred.promise);
		(window as unknown as { omp: unknown }).omp = {
			bots: { runConnectorAction },
			pluginCatalog: { logo: vi.fn(async () => null) },
		};

		const container = mount(
			<BotConnectorCard
				botId="chief"
				items={[
					{
						itemType: "mcp",
						id: "exa",
						name: "exa",
						description: "https://mcp.exa.ai/mcp",
						transport: "http",
						status: "connected",
						toolCount: 2,
						enabled: true,
						installed: true,
					},
				]}
			/>,
		);

		const testBtn = container.querySelector('button[aria-label="Test connection"]') as HTMLButtonElement | null;
		expect(testBtn).not.toBeNull();

		await act(async () => {
			testBtn?.click();
		});

		// While probe is in flight, an in-place testing banner is visible (no sudden collapse/jump).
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

		const okBanner = container.querySelector('[data-bot-connector-feedback="ok"]');
		expect(okBanner).not.toBeNull();
		expect(okBanner?.textContent).toContain('MCP "exa" healthy (2 tools).');
		expect(okBanner?.textContent).toContain("42ms");
		expect(okBanner?.textContent).toContain("web_search_exa");
		expect(okBanner?.textContent).toContain("web_fetch_exa");
	});
});
