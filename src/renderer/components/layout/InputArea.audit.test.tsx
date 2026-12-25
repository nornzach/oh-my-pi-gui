import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, translate } from "../../lib/i18n";
import { type ComposerStore, useComposerStore } from "../../stores/composer";
import { type ModelStore, useModelStore } from "../../stores/model";
import { type SessionStore, useSessionStore } from "../../stores/session";
import {
	deleteSessionRuntime,
	SessionRuntimeProvider,
	sessionRuntimeStore,
	setFocusedSessionRuntime,
} from "../../stores/session-runtime-context";
import { type SettingsStore, useSettingsStore } from "../../stores/settings";
import { ensureTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { InputArea } from "./InputArea";

const { document, window, Event, CustomEvent, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(window as unknown as Record<string, unknown>, {
	innerWidth: 1280,
	innerHeight: 800,
	getComputedStyle: () => ({ lineHeight: "20px" }),
});
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	CustomEvent,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	getComputedStyle: () => ({ lineHeight: "20px" }),
});
const htmlProto = HTMLElement.prototype as unknown as { setSelectionRange?: () => void };
if (typeof htmlProto.setSelectionRange !== "function") htmlProto.setSelectionRange = () => {};

const commandForTab = vi.fn(async () => ({ type: "response" as const, command: "noop", success: true as const }));
const events = {
	onTabCommandsUpdate: vi.fn(() => () => {}),
	onCommandsUpdate: vi.fn(() => () => {}),
	onConfigUpdate: vi.fn(() => () => {}),
};
const prefs = {
	get: vi.fn(async () => undefined),
	set: vi.fn(async () => {}),
};
Object.assign(window, {
	omp: {
		rpc: { commandForTab, command: commandForTab },
		events,
		prefs,
		app: { pathForFile: () => "" },
	},
});

let container: HTMLElement;
let root: Root;

beforeEach(() => {
	commandForTab.mockReset();
	commandForTab.mockResolvedValue({ type: "response" as const, command: "noop", success: true as const });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as globalThis.Element);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	deleteSessionRuntime("tab-a");
	deleteSessionRuntime("tab-b");
	setFocusedSessionRuntime(null);
	useTabsStore.getState().reset();
	useComposerStore.getState().reset();
	useSessionStore.getState().reset();
	useModelStore.getState().reset();
	useSettingsStore.getState().reset();
	useUiStore.setState({ displayPreferences: {} });
});

describe("InputArea audit regressions", () => {
	it("closes FastModeControl speed menu after selecting a speed tier", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
		});
		sessionRuntimeStore<ModelStore>("tab-a", "model")?.setState({
			model: {
				id: "gpt-5.3-codex",
				provider: "openai-codex",
				api: "openai-codex-responses",
				name: "Codex",
				contextWindow: 128000,
				maxTokens: 16000,
				reasoning: true,
				serviceTiers: ["priority", "ultrafast"],
			},
			fastModeUltrafastSupported: true,
		});
		useTabsStore.setState({
			tabs: [{ id: "tab-a", cwd: "/work", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-a",
		});
		setFocusedSessionRuntime("tab-a");

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		const speedTrigger = [...container.querySelectorAll("button")].find(
			button => button.getAttribute("aria-haspopup") === "menu" && button.textContent?.includes("Standard"),
		) as unknown as HTMLButtonElement | undefined;
		expect(speedTrigger).toBeDefined();

		await act(async () => speedTrigger?.click());
		expect(document.querySelector('[role="menu"]')).not.toBeNull();

		const fastItem = [...document.querySelectorAll("[data-menu-item]")].find(item =>
			item.textContent?.includes("Fast"),
		) as unknown as HTMLButtonElement | undefined;
		expect(fastItem).toBeDefined();
		await act(async () => fastItem?.click());
		expect(document.querySelector('[role="menu"]')).toBeNull();
	});

	it("writes omp:quote-composer into the target pane's composer rather than the focused pane's draft", async () => {
		const runtimeA = ensureTabRuntime("tab-a");
		const runtimeB = ensureTabRuntime("tab-b");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ sessionId: "s-a", status: "ready", cwd: "/a" });
		sessionRuntimeStore<SessionStore>("tab-b", "session")?.setState({ sessionId: "s-b", status: "ready", cwd: "/b" });
		sessionRuntimeStore<ComposerStore>("tab-a", "composer")?.setState({ draft: "draft in A" });
		sessionRuntimeStore<ComposerStore>("tab-b", "composer")?.setState({ draft: "draft in B" });
		useTabsStore.setState({
			tabs: [
				{ id: "tab-a", cwd: "/a", status: "ready", kind: "agent", unreadDone: false },
				{ id: "tab-b", cwd: "/b", status: "ready", kind: "agent", unreadDone: false },
			],
			activeTabId: "tab-a",
		});
		setFocusedSessionRuntime("tab-a");

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtimeA}>
						<InputArea />
					</SessionRuntimeProvider>
					<SessionRuntimeProvider runtime={runtimeB}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		await act(async () => {
			window.dispatchEvent(
				new CustomEvent("omp:quote-composer", { detail: { tabId: "tab-b", quote: "> hello from B" } }),
			);
		});

		expect(sessionRuntimeStore<ComposerStore>("tab-a", "composer")?.getState().draft).toBe("draft in A");
		expect(sessionRuntimeStore<ComposerStore>("tab-b", "composer")?.getState().draft).toContain("draft in B");
		expect(sessionRuntimeStore<ComposerStore>("tab-b", "composer")?.getState().draft).toContain("> hello from B");
	});

	it("ignores large pastes in collab read-only mode and closes pasteMenu on Escape when its button has focus", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
			collab: { role: "guest", readOnly: true, roomId: "r1", peers: 2 } as never,
		});
		useUiStore.setState({ displayPreferences: { pasteMenuThreshold: 2 } });
		useTabsStore.setState({
			tabs: [{ id: "tab-a", cwd: "/work", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-a",
		});
		setFocusedSessionRuntime("tab-a");

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		const textarea = container.querySelector("textarea") as unknown as HTMLTextAreaElement;
		const makePaste = (text: string) =>
			Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
				clipboardData: { files: [], getData: () => text },
			});

		await act(async () => {
			textarea.dispatchEvent(makePaste("line1\nline2\nline3\nline4"));
		});
		// Read-only collab must not open the paste menu.
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		// Now switch to writable mode and verify pasteMenu closes on document Escape.
		await act(async () => {
			sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ collab: null });
		});
		await act(async () => {
			textarea.dispatchEvent(makePaste("line1\nline2\nline3\nline4"));
		});
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();

		const escapeEvent = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => {
			document.dispatchEvent(escapeEvent);
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(escapeEvent.defaultPrevented).toBe(true);
	});

	it("toggles predictionMenu closed on repeat trigger click and yields pasteMenu Escape to an overlying dialog", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
		});
		sessionRuntimeStore<ComposerStore>("tab-a", "composer")?.setState({
			draft: "",
			predictions: ["fix tests", "fix lint"],
		});
		sessionRuntimeStore<SettingsStore>("tab-a", "settings")?.setState({ composerPredictions: true });
		useSettingsStore.setState({ composerPredictions: true });
		useUiStore.setState({ displayPreferences: { pasteMenuThreshold: 2 } });
		useTabsStore.setState({
			tabs: [{ id: "tab-a", cwd: "/work", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-a",
		});
		setFocusedSessionRuntime("tab-a");

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		const suggestBtn = container.querySelector(
			`button[aria-haspopup="menu"][aria-label="${translate("parity.suggestions")}"]`,
		) as HTMLButtonElement | null;
		expect(suggestBtn).not.toBeNull();

		await act(async () => {
			suggestBtn?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			suggestBtn?.click();
		});
		expect(document.querySelector('[role="menu"]')).not.toBeNull();

		// Clicking the suggestion trigger again (pointerdown + click) toggles it closed.
		await act(async () => {
			suggestBtn?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			suggestBtn?.click();
		});
		expect(document.querySelector('[role="menu"]')).toBeNull();

		// pasteMenu yields Escape when a covering dialog exists.
		const textarea = container.querySelector("textarea") as unknown as HTMLTextAreaElement;
		const makePaste = (text: string) =>
			Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
				clipboardData: { files: [], getData: () => text },
			});
		await act(async () => {
			textarea.dispatchEvent(makePaste("line1\nline2\nline3\nline4"));
		});
		expect(container.querySelector('[role="dialog"]')).not.toBeNull();

		const covering = document.createElement("div");
		covering.setAttribute("role", "dialog");
		document.body.appendChild(covering);
		await act(async () => {
			document.dispatchEvent(
				Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }),
			);
		});
		expect(container.querySelector('[role="dialog"]')).not.toBeNull();
		covering.remove();
	});
});
