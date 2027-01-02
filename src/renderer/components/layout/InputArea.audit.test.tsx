import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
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
import { registerDialogLayer } from "../common/dialog-layer";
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

const commandForTab = vi.fn(
	async (_tabId?: string, _cmd?: { type?: string }): Promise<RpcResponse> => ({
		type: "response",
		command: "noop",
		success: true,
	}),
);
const events = {
	onTabCommandsUpdate: vi.fn(() => () => {}),
	onCommandsUpdate: vi.fn(() => () => {}),
	onConfigUpdate: vi.fn(() => () => {}),
};
const prefs = {
	get: vi.fn(async () => undefined),
	set: vi.fn(async () => {}),
};
const pathForFile = vi.fn((_file: File) => "");
Object.assign(window, {
	omp: {
		rpc: { commandForTab, command: commandForTab },
		events,
		prefs,
		app: { pathForFile },
	},
});

let container: HTMLElement;
let root: Root;

beforeEach(() => {
	commandForTab.mockReset();
	commandForTab.mockResolvedValue({ type: "response" as const, command: "noop", success: true as const });
	pathForFile.mockReset();
	pathForFile.mockReturnValue("");
	(window as unknown as { innerWidth: number }).innerWidth = 1280;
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

	it("keeps resolving getAvailableCommands() when sessionId binds mid-flight and drops stale replies after runtime replacement", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "",
			status: "ready",
			cwd: "/work",
			availableCommands: [],
		});
		useTabsStore.setState({
			tabs: [{ id: "tab-a", cwd: "/work", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-a",
		});
		setFocusedSessionRuntime("tab-a");

		const commandsGate = Promise.withResolvers<{
			type: "response";
			command: string;
			success: true;
			data: { commands: Array<{ name: string; description: string; source: "extension" }> };
		}>();
		let getCommandsCalls = 0;
		commandForTab.mockImplementation(async (_tabId?: string, cmd?: { type?: string }) => {
			if (cmd?.type === "get_available_commands") {
				getCommandsCalls += 1;
				return commandsGate.promise;
			}
			return { type: "response" as const, command: cmd?.type ?? "noop", success: true as const };
		});

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		expect(getCommandsCalls).toBe(1);

		// Bind sessionId mid-flight (triggers effect cleanup + re-run).
		await act(async () => {
			sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({ sessionId: "sess-bound" });
		});
		// Must not issue a duplicate RPC while the first is in flight.
		expect(getCommandsCalls).toBe(1);

		// Resolving the original fetch must still populate availableCommands on originStore.
		await act(async () => {
			commandsGate.resolve({
				type: "response",
				command: "get_available_commands",
				success: true,
				data: { commands: [{ name: "review", description: "Review code", source: "extension" }] },
			});
			await commandsGate.promise;
		});
		expect(sessionRuntimeStore<SessionStore>("tab-a", "session")?.getState().availableCommands).toEqual([
			{ name: "review", description: "Review code", source: "extension" },
		]);

		// Replacing the tab runtime mid-flight must drop the stale store's response.
		const staleGate = Promise.withResolvers<{
			type: "response";
			command: string;
			success: true;
			data: { commands: Array<{ name: string; description: string; source: "extension" }> };
		}>();
		const runtimeB = ensureTabRuntime("tab-b");
		sessionRuntimeStore<SessionStore>("tab-b", "session")?.setState({
			sessionId: "",
			status: "ready",
			cwd: "/b",
			availableCommands: [],
		});
		useTabsStore.setState({
			tabs: [{ id: "tab-b", cwd: "/b", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-b",
		});
		setFocusedSessionRuntime("tab-b");
		commandForTab.mockImplementation(async (_tabId?: string, cmd?: { type?: string }) => {
			if (cmd?.type === "get_available_commands") return staleGate.promise;
			return { type: "response" as const, command: cmd?.type ?? "noop", success: true as const };
		});

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtimeB}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});
		const oldStore = sessionRuntimeStore<SessionStore>("tab-b", "session");
		deleteSessionRuntime("tab-b");
		ensureTabRuntime("tab-b");
		await act(async () => {
			staleGate.resolve({
				type: "response",
				command: "get_available_commands",
				success: true,
				data: { commands: [{ name: "stale", description: "Stale", source: "extension" }] },
			});
			await staleGate.promise;
		});
		expect(oldStore?.getState().availableCommands).toEqual([]);
		expect(sessionRuntimeStore<SessionStore>("tab-b", "session")?.getState().availableCommands).toEqual([]);
	});

	it("glows enabled magic keywords in the composer mirror and drops them when toggled off", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
		});
		sessionRuntimeStore<ComposerStore>("tab-a", "composer")?.setState({ draft: "ultrathink please" });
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

		const glow = document.querySelector(".omp-composer-magic-keyword");
		expect(glow?.getAttribute("data-word")).toBe("ultrathink");
		expect(glow?.getAttribute("style")).toContain("linear-gradient");
		// The mirrored text equals the draft: paint only, never a normalized copy.
		expect(glow?.textContent).toBe("ultrathink");

		await act(async () => {
			sessionRuntimeStore<SettingsStore>("tab-a", "settings")?.setState({
				magicKeywordsOff: new Set(["ultrathink"]),
			});
		});
		expect(document.querySelector(".omp-composer-magic-keyword")).toBeNull();
	});

	it("renders CurrentWorkspaceControl in agent tabs, hides it in chat tabs, and disables it while compacting (#154)", async () => {
		const runtime = ensureTabRuntime("tab-ws");
		sessionRuntimeStore<SessionStore>("tab-ws", "session")?.setState({
			sessionId: "sess-ws",
			status: "ready",
			cwd: "/workspace/demo-project",
			isStreaming: false,
			isCompacting: false,
			isBackgroundCompacting: false,
			availableCommands: [],
		});
		useTabsStore.setState({
			tabs: [{ id: "tab-ws", cwd: "/workspace/demo-project", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-ws",
		});
		setFocusedSessionRuntime("tab-ws");

		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime}>
						<InputArea />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		const wsButton = document.querySelector("[data-current-workspace-control]") as HTMLButtonElement | null;
		expect(wsButton).not.toBeNull();
		expect(wsButton?.textContent).toContain("demo-project");
		expect(wsButton?.disabled).toBe(false);

		// Compacting disables workspace relocation.
		await act(async () => {
			sessionRuntimeStore<SessionStore>("tab-ws", "session")?.setState({ isCompacting: true });
		});
		expect((document.querySelector("[data-current-workspace-control]") as HTMLButtonElement | null)?.disabled).toBe(
			true,
		);

		// Chat tabs are tool-free and hide the workspace control.
		commandForTab.mockImplementation(async (_tabId?: string, cmd?: { type?: string }) => {
			if (cmd?.type === "get_chat_config") {
				return {
					type: "response" as const,
					command: "get_chat_config",
					success: true as const,
					data: { history: "all", historyTurns: 0, systemPrompt: "" },
				};
			}
			return { type: "response" as const, command: cmd?.type ?? "noop", success: true as const };
		});
		await act(async () => {
			useTabsStore.setState({
				tabs: [{ id: "tab-ws", cwd: "/workspace/demo-project", status: "ready", kind: "chat", unreadDone: false }],
				activeTabId: "tab-ws",
			});
		});
		expect(document.querySelector("[data-current-workspace-control]")).toBeNull();
		deleteSessionRuntime("tab-ws");
	});

	it("stages pasted non-image/non-audio files as attachments instead of falling through to text/plain (UX-B08)", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
		});
		useTabsStore.setState({
			tabs: [{ id: "tab-a", cwd: "/work", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-a",
		});
		setFocusedSessionRuntime("tab-a");
		pathForFile.mockImplementation((file: File) => `/work/docs/${file.name}`);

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
		const pdfFile = new File(["%PDF-1.7"], "spec.pdf", { type: "application/pdf" });
		const tsFile = new File(["export const x = 1;"], "index.ts", { type: "text/typescript" });
		const pasteEvent = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
			clipboardData: {
				files: [pdfFile, tsFile],
				getData: () => "spec.pdf\nindex.ts",
			},
		});

		await act(async () => {
			textarea.dispatchEvent(pasteEvent);
		});

		expect(pasteEvent.defaultPrevented).toBe(true);
		const composer = sessionRuntimeStore<ComposerStore>("tab-a", "composer")?.getState();
		expect(composer?.draft).toBe("");
		expect(composer?.files).toEqual([
			{ name: "spec.pdf", path: "/work/docs/spec.pdf", mention: "@docs/spec.pdf" },
			{ name: "index.ts", path: "/work/docs/index.ts", mention: "@docs/index.ts" },
		]);
	});

	it("registers schedulePopover as a floating layer that yields to and auto-dismisses for overlying dialogs (UX-B03)", async () => {
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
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

		const scheduleTrigger = container.querySelector(
			`button[aria-label="${translate("schedule.button")}"]`,
		) as HTMLButtonElement | null;
		expect(scheduleTrigger).not.toBeNull();

		await act(async () => {
			scheduleTrigger?.click();
		});
		expect(document.querySelector(".omp-schedule-popover")).not.toBeNull();

		// Opening a registered modal dialog above schedulePopover auto-dismisses it cleanly.
		const modal = document.createElement("div") as unknown as HTMLElement;
		modal.setAttribute("role", "dialog");
		document.body.appendChild(modal);
		let unregisterModal: () => void = () => {};
		await act(async () => {
			unregisterModal = registerDialogLayer(modal);
		});
		expect(scheduleTrigger?.getAttribute("aria-expanded")).toBe("false");
		unregisterModal();
		modal.remove();
	});

	it("preserves YOLO ConfirmDialog and ComposerModes Escape/click isolation inside compact runSettingsMenu (UX-B04)", async () => {
		(window as unknown as { innerWidth: number }).innerWidth = 480;
		const runtime = ensureTabRuntime("tab-a");
		sessionRuntimeStore<SessionStore>("tab-a", "session")?.setState({
			sessionId: "s-a",
			status: "ready",
			cwd: "/work",
		});
		sessionRuntimeStore<SettingsStore>("tab-a", "settings")?.setState({
			approvalMode: "write",
			approvalModeOverridden: false,
		});
		useSettingsStore.setState({ approvalMode: "write", approvalModeOverridden: false });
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

		const overflowTrigger = container.querySelector(
			"[data-run-settings-overflow-trigger]",
		) as HTMLButtonElement | null;
		expect(overflowTrigger).not.toBeNull();

		// 1. Open compact runSettingsMenu -> ComposerModes -> Escape closes ONLY ComposerModes.
		await act(async () => {
			overflowTrigger?.click();
		});
		expect(document.querySelector("[data-run-settings-menu]")).not.toBeNull();

		const modesTrigger = [...document.querySelectorAll("[data-run-settings-menu] button")].find(btn =>
			(btn.textContent ?? "").includes(translate("modesPanel.title")),
		) as HTMLButtonElement | undefined;
		expect(modesTrigger).toBeDefined();
		await act(async () => {
			modesTrigger?.click();
		});
		expect(modesTrigger?.getAttribute("aria-expanded")).toBe("true");

		// Clicking a toggle inside nested portaled ComposerModes does not collapse runSettingsMenu.
		const autoRetryToggle = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find(btn =>
			(btn.textContent ?? "").includes(translate("input.more.autoRetry")),
		) as HTMLButtonElement | undefined;
		expect(autoRetryToggle).toBeDefined();
		await act(async () => {
			autoRetryToggle?.click();
		});
		expect(overflowTrigger?.getAttribute("aria-expanded")).toBe("true");

		// First Escape closes only ComposerModes; runSettingsMenu stays open.
		const esc1 = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc1);
		});
		expect(modesTrigger?.getAttribute("aria-expanded")).toBe("false");
		expect(overflowTrigger?.getAttribute("aria-expanded")).toBe("true");

		// Second Escape closes runSettingsMenu once ComposerModes is closed.
		const esc2 = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc2);
		});
		expect(overflowTrigger?.getAttribute("aria-expanded")).toBe("false");

		// Re-open runSettingsMenu for YOLO confirmation flow.
		await act(async () => {
			overflowTrigger?.click();
		});
		expect(overflowTrigger?.getAttribute("aria-expanded")).toBe("true");

		// 2. Open ApprovalControl inside compact runSettingsMenu -> select YOLO -> ConfirmDialog stays alive and confirms!
		const approvalTrigger = [...document.querySelectorAll("[data-run-settings-menu] button")].find(btn =>
			(btn.textContent ?? "").includes(translate("input.approval.write")),
		) as HTMLButtonElement | undefined;
		expect(approvalTrigger).toBeDefined();
		await act(async () => {
			approvalTrigger?.click();
		});

		const yoloOption = [...document.querySelectorAll('[role="menuitemradio"]')].find(btn =>
			(btn.textContent ?? "").includes(translate("input.approval.yolo")),
		) as HTMLButtonElement | undefined;
		expect(yoloOption).toBeDefined();
		await act(async () => {
			yoloOption?.click();
		});

		// ConfirmDialog is mounted and survives even if runSettingsMenu closes afterwards.
		expect(document.body.textContent ?? "").toContain(translate("input.approval.yoloConfirmTitle"));
		await act(async () => {
			document.body.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(document.body.textContent ?? "").toContain(translate("input.approval.yoloConfirmTitle"));

		const confirmBtn = [...document.querySelectorAll("button")].find(
			btn => (btn.textContent ?? "").trim() === translate("input.approval.yoloConfirmAction"),
		) as HTMLButtonElement | undefined;
		expect(confirmBtn).toBeDefined();
		await act(async () => {
			confirmBtn?.click();
		});
		expect(commandForTab).toHaveBeenCalledWith(
			"tab-a",
			expect.objectContaining({ type: "set_setting", path: "tools.approvalMode", value: "yolo", scope: "runtime" }),
			undefined,
		);
	});
});
