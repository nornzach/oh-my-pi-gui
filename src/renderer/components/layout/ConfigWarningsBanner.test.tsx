/**
 * ConfigWarningsBanner contract: sidecar configuration warnings are visible
 * (nothing renders without them), several collapse to a count with the full
 * list one click away, and dismissal follows the warnings across sessions.
 */
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider, translate } from "../../lib/i18n";
import { type SessionStore, useSessionStore } from "../../stores/session";
import {
	deleteSessionRuntime,
	SessionRuntimeProvider,
	sessionRuntimeStore,
} from "../../stores/session-runtime-context";
import { createTabRuntime } from "../../stores/tab-runtime";
import { useUiStore } from "../../stores/ui";
import { ConfigWarningsBanner } from "./ConfigWarningsBanner";

const { document, window, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, HTMLElement, Element, Node, IS_REACT_ACT_ENVIRONMENT: true });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

interface TestElement {
	textContent: string | null;
	getAttribute: (name: string) => string | null;
	click: () => void;
	remove: () => void;
	querySelectorAll: (selector: string) => TestElement[];
}

let container: TestElement;
let root: Root;

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
}

async function clickButton(label: string): Promise<void> {
	const button = container
		.querySelectorAll("button")
		.find(candidate => candidate.textContent?.includes(label) || candidate.getAttribute("aria-label") === label);
	if (!button) throw new Error(`no button ${label}`);
	await act(async () => {
		button.click();
	});
}

afterEach(async () => {
	await act(async () => {
		root.unmount();
	});
	container.remove();
	useSessionStore.getState().reset();
	useUiStore.setState({ dismissedConfigWarnings: new Set() });
	deleteSessionRuntime("first");
	deleteSessionRuntime("second");
});

describe("ConfigWarningsBanner", () => {
	it("renders nothing without warnings", async () => {
		await mount(<ConfigWarningsBanner />);
		expect(container.textContent).toBe("");
	});

	it("shows a single warning in full", async () => {
		useSessionStore.setState({ configWarnings: ["models.yml: unknown provider 'foo'"] });
		await mount(<ConfigWarningsBanner />);
		expect(container.textContent).toContain("Configuration warning");
		expect(container.textContent).toContain("models.yml: unknown provider 'foo'");
	});

	it("translates known agent warnings while preserving unknown warning text", async () => {
		useSessionStore.setState({
			configWarnings: ["No default model selected. Use /login or /model.", "models.yml: unknown provider 'foo'"],
		});
		await mount(<ConfigWarningsBanner />);
		expect(container.textContent).toContain("No model selected. Add a provider or sign in, then choose a model.");
		await clickButton("Show all");
		expect(container.textContent).toContain("models.yml: unknown provider 'foo'");
	});

	it("collapses several warnings to a count and expands the full list", async () => {
		useSessionStore.setState({ configWarnings: ["first problem", "second problem"] });
		await mount(<ConfigWarningsBanner />);
		expect(container.textContent).toContain("2 configuration warnings");
		expect(container.textContent).toContain("first problem");
		expect(container.textContent).not.toContain("second problem");
		await clickButton("Show all");
		expect(container.textContent).toContain("second problem");
	});

	it.each([
		[{ source: "setting" }, "proxy.dropped.setting"],
		[{ source: "system" }, "proxy.dropped.system"],
	] as const)("explains a skipped proxy: %j", async (dropped, key) => {
		useSessionStore.setState({ proxyWarnings: [dropped] });
		await mount(<ConfigWarningsBanner />);
		expect(translate(key)).not.toBe(key);
		expect(container.textContent).toContain(translate(key));
	});

	it("names the skipped variables and lists them ahead of the sidecar's warnings", async () => {
		useSessionStore.setState({
			proxyWarnings: [{ source: "environment", names: ["HTTPS_PROXY", "https_proxy"] }],
			configWarnings: ["models.yml: unknown provider 'foo'"],
		});
		await mount(<ConfigWarningsBanner />);
		expect(container.textContent).toContain("2 configuration warnings");
		expect(container.textContent).toContain("HTTPS_PROXY, https_proxy");
		expect(container.textContent).not.toContain("models.yml");
	});

	it("keeps the same warning dismissed in another session and only shows new warnings", async () => {
		const first = createTabRuntime("first");
		const second = createTabRuntime("second");
		const warning = "Fallback chain for role 'web' does not resolve to a compatible model";
		sessionRuntimeStore<SessionStore>(first.tabId, "session")?.setState({ configWarnings: [warning] });
		const secondSession = sessionRuntimeStore<SessionStore>(second.tabId, "session");
		secondSession?.setState({ configWarnings: [warning] });
		const banner = (runtime: typeof first) => (
			<SessionRuntimeProvider runtime={runtime}>
				<ConfigWarningsBanner />
			</SessionRuntimeProvider>
		);
		await mount(banner(first));
		expect(container.textContent).toContain(warning);
		await clickButton("Close");
		expect(container.textContent).toBe("");
		await act(async () => {
			root.render(<I18nProvider>{banner(second)}</I18nProvider>);
		});
		expect(container.textContent).toBe("");
		await act(async () => {
			secondSession?.setState({ configWarnings: [warning, "new problem"] });
		});
		expect(container.textContent).toContain("new problem");
		expect(container.textContent).not.toContain(warning);
	});
});
