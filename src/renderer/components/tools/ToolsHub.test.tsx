import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToolsHubStore } from "../../stores/tools-hub";
import { useUiStore } from "../../stores/ui";
import { ToolsHub } from "./ToolsHub";

const { document, window, HTMLElement, HTMLInputElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
	document,
	window,
	HTMLElement,
	HTMLInputElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const ompWindow = window as unknown as { omp?: unknown };
const initialOmp = ompWindow.omp;
const prefsGet = vi.fn(async () => null);
const prefsSet = vi.fn(async () => {});

let container: HTMLElement;
let root: Root;

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => root.render(<I18nProvider>{element}</I18nProvider>));
}

async function click(element: Element | null): Promise<void> {
	if (!element) throw new Error("missing element");
	await act(async () => (element as HTMLElement).click());
}

async function search(value: string): Promise<void> {
	const input = container.querySelector("input") as HTMLInputElement;
	const propsKey = Object.getOwnPropertyNames(input).find(name => name.startsWith("__reactProps$"));
	const props = propsKey
		? (input as unknown as Record<string, { onChange?: (event: { target: { value: string } }) => void }>)[propsKey]
		: undefined;
	await act(async () => props?.onChange?.({ target: { value } }));
}

beforeEach(() => {
	prefsGet.mockClear();
	prefsSet.mockClear();
	ompWindow.omp = { prefs: { get: prefsGet, set: prefsSet } };
	useToolsHubStore.getState().reset();
	useUiStore.setState({ toolsOpen: true, workspacePage: "toolsOpen", providersOpen: false });
	useSessionStore.setState({ status: "ready" });
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useToolsHubStore.getState().reset();
	useUiStore.setState({
		toolsOpen: false,
		workspacePage: null,
		workspaceReturnSettingsTab: null,
		workspaceReturnBots: false,
		settingsOpen: false,
		botsOpen: false,
		providersOpen: false,
	});
	if (initialOmp === undefined) delete ompWindow.omp;
	else ompWindow.omp = initialOmp;
});

describe("ToolsHub", () => {
	it("filters the catalog by user-facing names and hidden aliases", async () => {
		await mount(<ToolsHub />);
		expect(container.querySelector('[data-tool-feature="providers"]')).not.toBeNull();
		expect(container.querySelector('[data-tool-feature="debug"]')).not.toBeNull();

		await search("remote control");
		expect(container.querySelector('[data-tool-feature="collab"]')).not.toBeNull();
		expect(container.querySelector('[data-tool-feature="providers"]')).toBeNull();

		await search("no-such-feature");
		expect(container.textContent).toContain("No matching tools");
	});

	it("pins a feature and opens it into the recent view", async () => {
		await mount(<ToolsHub />);
		const providers = container.querySelector('[data-tool-feature="providers"]') as HTMLElement;
		const pin = providers.querySelector('button[aria-label="Pin tool"]') as HTMLButtonElement;
		await click(pin);
		expect(useToolsHubStore.getState().pinnedIds).toContain("providers");
		expect(prefsSet).toHaveBeenCalled();

		await click(providers.querySelector("button"));
		expect(useUiStore.getState().providersOpen).toBe(true);
		expect(useToolsHubStore.getState().recentIds[0]).toBe("providers");
	});

	it("returns to the originating settings tab or bots surface via returnFromWorkspacePage", async () => {
		useUiStore.setState({
			settingsOpen: true,
			settingsTab: "mcp",
			botsOpen: false,
			workspacePage: null,
		});
		useUiStore.getState().openTools();
		await mount(<ToolsHub />);

		const backFromSettings = container.querySelector('button[aria-label="Back to settings"]');
		expect(backFromSettings).not.toBeNull();
		await click(backFromSettings);
		expect(useUiStore.getState()).toMatchObject({
			workspacePage: null,
			settingsOpen: true,
			settingsTab: "mcp",
		});

		useUiStore.setState({ settingsOpen: false, botsOpen: true, workspacePage: null });
		useUiStore.getState().openTools();
		await act(async () =>
			root.render(
				<I18nProvider>
					<ToolsHub />
				</I18nProvider>,
			),
		);

		const backFromBots = container.querySelector('button[aria-label="Back to bots"]');
		expect(backFromBots).not.toBeNull();
		await click(backFromBots);
		expect(useUiStore.getState()).toMatchObject({
			workspacePage: null,
			botsOpen: true,
		});
	});
});
