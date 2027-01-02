/**
 * Tests for the schema-driven settings window: closed-state rendering and the
 * pure tab/group bucketing contract that drives schema-tab rendering order.
 * (Open-state SSR assertions are not viable: react-dom/server renders
 * createPortal children as empty in this repo's test environment.)
 */

import { parseHTML } from "linkedom";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { SettingEntry, SettingsSchemaResult } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useCustomProvidersStore, useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { setFocusedSessionRuntime } from "../../stores/session-runtime-context";
import { useSettingsRestartStore } from "../../stores/settings-restart";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { DIALOG_OVERLAY_Z } from "../common/dialog-layer";
import { Toggle } from "./editors/Toggle";
import { CapabilitiesHome } from "./pages/CapabilitiesHome";
import { SchemaTabContent } from "./pages/SchemaTabContent";
import { clearSettingsSwrCache, SettingsConnectionNotice, SettingsWindow } from "./SettingsWindow";
import { groupSchemaEntries, isSettingVisibleInGui, resolveSettingsTarget } from "./settings-schema-utils";
import { buildSettingsNavGroups, isAgentSchemaTab } from "./settings-window-model";

function entry(partial: Partial<SettingEntry> & { path: string }): SettingEntry {
	return { type: "boolean", value: false, default: false, ...partial };
}

function SettingsCommitObserver({
	doc,
	onCommit,
}: {
	doc: Document;
	onCommit: (snapshot: { label: string | null; hasShellNav: boolean }) => void;
}) {
	const open = useUiStore(state => state.settingsOpen);
	useLayoutEffect(() => {
		if (!open) return;
		const active = doc.body.querySelector('.settings-nav-item[aria-current="page"]');
		const hasShellNav = [...doc.body.querySelectorAll(".settings-nav-item")].some(
			el => (el.textContent ?? "").trim() === "Shell",
		);
		onCommit({ label: active?.textContent?.trim() ?? null, hasShellNav });
	});
	return <SettingsWindow />;
}

afterEach(() => {
	clearSettingsSwrCache();
	setFocusedSessionRuntime(null);
	useModelStore.getState().reset();
	useCustomProvidersStore.getState().reset();
	useUiStore.setState({
		settingsOpen: false,
		settingsTab: "capabilities",
		botsOpen: false,
		modelRolesOpen: false,
		workspacePage: null,
		workspaceReturnSettingsTab: null,
		workspaceReturnBots: false,
		providerConfigOpen: false,
		providerConfigEdit: null,
	});
});

describe("Toggle", () => {
	it("uses the entire row as one switch without overlaying save text", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<Toggle
					checked={false}
					description="Applies immediately."
					label="Advisor for Subagents"
					onChange={() => {}}
				/>
			</I18nProvider>,
		);

		expect(html.startsWith("<button")).toBe(true);
		expect(html.match(/<button/g)).toHaveLength(1);
		expect(html).toContain('role="switch"');
		expect(html).toContain('aria-checked="false"');
		expect(html).not.toContain("Saved");
	});
});

describe("CapabilitiesHome", () => {
	it("leads with OMP-specific workflows and exposes a direct action for each", () => {
		const noop = () => {};
		const html = renderToStaticMarkup(
			<I18nProvider>
				<CapabilitiesHome
					advisorActive={false}
					advisorEnabled
					memoryBackend="local"
					onConfigureAdvisor={noop}
					onConfigureTtsr={noop}
					onOpenAgents={noop}
					onOpenGoal={noop}
					onOpenLoop={noop}
					onOpenMemory={noop}
					onOpenModelRoles={noop}
					onOpenTools={noop}
					onOpenCommandCenter={noop}
					onOpenTarget={noop}
					ready
					ttsrEnabled
				/>
			</I18nProvider>,
		);

		expect(html).toContain("Start with what makes OMP different");
		expect(html.indexOf("Mid-stream correction · TTSR")).toBeLessThan(html.indexOf("Parallel subagents"));
		expect(html).toContain("Configure rules");
		expect(html).toContain("Open Agent Hub");
		expect(html).toContain("Configure model roles");
		expect(html).toContain("Advisor settings");
		expect(html).toContain("Goal mode");
		expect(html).toContain("Loop mode");
		expect(html).toContain("Configure memory");
		expect(html).toContain("Configure tool access");
		expect(html).toContain("Backend: local");
		expect(html).toContain("Switch Model");
		expect(html).toContain("MCP Servers");
		expect(html).toContain("Collab Session");
		expect(html).toContain("Debug Tools");
		expect(html).toContain("Side Question");
		expect(html).toContain("Export HTML");
		expect(html).toContain("Plugin Marketplace");
		expect(html).toContain("Updates");
	});

	// (The pending-toggle lock test was removed with the toggle buttons —
	// capability cards are now discovery + navigation only; the values live in
	// their schema tabs.)
});

describe("groupSchemaEntries", () => {
	const entries: SettingEntry[] = [
		entry({ path: "a.loose", tab: "appearance" }),
		entry({ path: "a.theme", tab: "appearance", group: "Theme" }),
		entry({ path: "a.display", tab: "appearance", group: "Display" }),
		entry({ path: "a.status", tab: "appearance", group: "Status Line" }),
		entry({ path: "a.mystery", tab: "appearance", group: "Undeclared" }),
		entry({ path: "m.other", tab: "model", group: "Thinking" }),
	];

	it("filters to the requested tab only", () => {
		const { tabEntries } = groupSchemaEntries(entries, "appearance", []);
		expect(tabEntries.map(e => e.path)).not.toContain("m.other");
		expect(tabEntries).toHaveLength(5);
	});

	it("orders groups by the declared TAB_GROUPS order and appends undeclared groups", () => {
		const { orderedGroups } = groupSchemaEntries(entries, "appearance", [
			"Theme",
			"Status Line",
			"Display",
			"Images",
		]);
		expect(orderedGroups.map(group => group.name)).toEqual(["Theme", "Status Line", "Display", "Undeclared"]);
	});

	it("separates ungrouped entries and omits empty declared groups", () => {
		const { ungrouped, orderedGroups } = groupSchemaEntries(entries, "appearance", ["Images", "Theme"]);
		expect(ungrouped.map(e => e.path)).toEqual(["a.loose"]);
		expect(orderedGroups.map(group => group.name)).not.toContain("Images");
	});
});

describe("GUI settings visibility", () => {
	const sharedEntry = entry({
		path: "compaction.enabled",
		tab: "appearance",
		group: "Theme",
		label: "Auto Compaction",
	});
	const terminalEntry = entry({
		path: "statusLine.separator",
		tab: "appearance",
		group: "Status Line",
		label: "Status Line Separator",
		tuiOnly: true,
	});

	it("rejects settings whose only consumer is TUI chrome", () => {
		expect(isSettingVisibleInGui(sharedEntry, {})).toBe(true);
		expect(isSettingVisibleInGui(terminalEntry, {})).toBe(false);
		const alternatives = entry({ path: "composer.predictionAlternatives", condition: "composerPredictionsEnabled" });
		expect(isSettingVisibleInGui(alternatives, { "composer.predictions": false })).toBe(false);
		expect(isSettingVisibleInGui(alternatives, { "composer.predictions": true })).toBe(true);
		const unsupported = [
			"tui.resizeScrollback",
			"statusLine.preset",
			"display.showTurnTime",
			"theme.dark",
			"theme.light",
			"tui.tight",
			"tui.spinnerInterval",
			"colorBlindMode",
			"display.showTokenUsage",
			"terminal.showProgress",
			"spelling.typoDetection",
			"spelling.autocorrect",
			"tui.vimModeDisplay",
			"tui.mouse",
			"tui.maxInlineImageColumns",
			"tui.maxInlineImageRows",
			"tui.maxInlineImages",
			"statusLine.leftSegments",
			"statusLine.rightSegments",
			"statusLine.segmentOptions",
			"terminal.programStatus",
			"input.bareExitOnEmptySession",
			"input.bareSlashCommands",
			"expandThinkingBlocks",
			"display.stepSummaries",
			"display.subagentLivePreview",
			"tui.renderSvg",
			"tui.autoGraph",
		].map(path => entry({ path, tab: "terminal-display" }));
		expect(unsupported.filter(item => isSettingVisibleInGui(item, {}))).toEqual([]);
		const groups = buildSettingsNavGroups({
			tabs: [{ id: "terminal-display", label: "Terminal display" }],
			entries: unsupported,
		});
		expect(groups.flatMap(group => group.items).some(item => item.id === "terminal-display")).toBe(false);
	});

	it("keeps an unknown schema tab behind the sidecar connection gate", () => {
		expect(isAgentSchemaTab("model", null)).toBe(true);
		expect(isAgentSchemaTab("model", { tabs: [{ id: "model" }] })).toBe(true);
		expect(isAgentSchemaTab("gui", null)).toBe(false);
		expect(isAgentSchemaTab("capabilities", null)).toBe(false);
		expect(isAgentSchemaTab("skills", null)).toBe(false);
	});

	it("explains why cached schema controls are locked while the sidecar is down", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<SettingsConnectionNotice
					busy={false}
					error="connection lost"
					hasCachedSchema
					onRetry={() => {}}
					status="error"
				/>
			</I18nProvider>,
		);
		expect(html).toContain('data-settings-connection-notice="true"');
		expect(html).toContain("Agent settings are unavailable");
		expect(html).toContain("Cached values are shown for navigation only");
		expect(html).toContain('type="button"');
	});

	it("says why the agent is down in words, keeping its exit text for the tooltip", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<SettingsConnectionNotice
					busy={false}
					error="Exit code 3 — dyld: Library not loaded"
					hasCachedSchema={false}
					onRetry={() => {}}
					status="error"
				/>
			</I18nProvider>,
		);
		expect(html).toContain("The agent stopped");
		expect(html.replace(/title="[^"]*"/g, "")).not.toContain("Exit code");
	});

	it("omits TUI-only rows and groups from a schema tab", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<SchemaTabContent
					entries={[sharedEntry, terminalEntry]}
					groups={["Theme", "Status Line"]}
					onCommitted={() => {}}
					tabId="appearance"
					values={{}}
				/>
			</I18nProvider>,
		);
		expect(html).toContain("Auto Compaction");
		expect(html).not.toContain("Status Line Separator");
		expect(html).not.toContain(">Status Line</h3>");
	});

	it("keeps conditional Vim and Plan autosave rows aligned with their enabling settings", () => {
		const vim = entry({ path: "tui.vimModeIndicator", condition: "vimModeEnabled", tab: "experience" });
		const autosave = entry({ path: "plan.autosaveDir", condition: "planAutosaveEnabled", tab: "tasks" });
		expect(isSettingVisibleInGui(vim, { "tui.vimMode": false })).toBe(false);
		expect(isSettingVisibleInGui(vim, { "tui.vimMode": true })).toBe(true);
		expect(isSettingVisibleInGui(autosave, { "plan.enabled": true, "plan.autosave": false })).toBe(false);
		expect(isSettingVisibleInGui(autosave, { "plan.enabled": true, "plan.autosave": true })).toBe(true);
	});

	it("renders fixed ordered arrays as choices instead of an arbitrary text field", () => {
		const methodOrder = entry({
			path: "compaction.methodOrder",
			type: "array",
			value: ["remote", "soft"],
			default: ["remote", "soft"],
			tab: "context",
			group: "Compaction",
			ordered: true,
			options: [
				{ value: "remote", label: "OpenAI server compaction" },
				{ value: "soft", label: "Soft compaction" },
				{ value: "shake", label: "Shake" },
			],
		});
		const html = renderToStaticMarkup(
			<I18nProvider>
				<SchemaTabContent
					entries={[methodOrder]}
					groups={["Compaction"]}
					onCommitted={() => {}}
					tabId="context"
					values={{ "compaction.methodOrder": ["remote", "soft"] }}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("<select");
		expect(html).toContain('value="shake"');
		expect(html).toContain(">OpenAI server compaction<");
		expect(html).toContain(">Soft compaction<");
		expect(html).not.toContain('value="remote"');
		expect(html).not.toContain('value="soft"');
		expect(html).not.toContain("<input");
	});

	it("keeps empty image broker maps on the nested JSON editor", () => {
		const options = entry({
			path: "images.urls.options",
			type: "record",
			value: {},
			default: {},
			tab: "model",
			group: "Vision",
		});
		const html = renderToStaticMarkup(
			<I18nProvider>
				<SchemaTabContent
					entries={[options]}
					groups={["Vision"]}
					onCommitted={() => {}}
					tabId="model"
					values={{ "images.urls.options": {} }}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("<textarea");
		expect(html).toContain("{}");
		expect(html).not.toContain("<input");
	});
});

describe("SchemaTabContent zh translations", () => {
	const zhEntries: SettingEntry[] = [
		entry({
			path: "compaction.enabled",
			tab: "appearance",
			group: "Theme",
			label: "Auto Compaction",
			description: "Compact when context grows",
		}),
		entry({
			path: "zz.mystery",
			tab: "appearance",
			group: "Undeclared",
			label: "Mystery Setting",
			description: "An English-only setting",
		}),
	];

	function renderTab(): string {
		return renderToStaticMarkup(
			<I18nProvider>
				<SchemaTabContent
					entries={zhEntries}
					groups={["Theme"]}
					onCommitted={() => {}}
					tabId="appearance"
					values={{}}
				/>
			</I18nProvider>,
		);
	}

	it("renders group titles and setting text in Chinese when lang is zh, with English fallback", () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		Object.defineProperty(globalThis, "navigator", { configurable: true, value: { language: "zh-CN" } });
		try {
			const html = renderTab();
			expect(html).toContain(">主题</h3>"); // translated group title
			expect(html).toContain("自动压缩"); // translated label
			expect(html).toContain("上下文过大时自动压缩"); // translated description
			expect(html).toContain(">Undeclared</h3>"); // group without a translation stays English
			expect(html).toContain("Mystery Setting"); // setting without a translation stays English
			expect(html).toContain("An English-only setting");
			expect(html).not.toContain("Auto Compaction");
		} finally {
			if (original) Object.defineProperty(globalThis, "navigator", original);
		}
	});

	it("renders the schema's English text when lang is en", () => {
		const html = renderTab();
		expect(html).toContain(">Theme</h3>");
		expect(html).toContain("Auto Compaction");
		expect(html).toContain("Compact when context grows");
	});
});

describe("SettingsWindow", () => {
	it("routes the appearance and interaction pages to the General destination", () => {
		expect(resolveSettingsTarget("appearance")).toEqual({ tab: "gui" });
		expect(resolveSettingsTarget("interaction")).toEqual({ tab: "gui" });
		const schema = {
			tabs: [
				{ id: "appearance", label: "Appearance" },
				{ id: "interaction", label: "Interaction" },
			],
			entries: [
				entry({ path: "display.pinnedAgents", tab: "appearance" }),
				entry({ path: "autoResume", tab: "interaction" }),
			],
		};
		const ids = buildSettingsNavGroups(schema).flatMap(group => group.items.map(item => item.id));
		expect(ids).toContain("gui");
		expect(ids).not.toContain("appearance");
		expect(ids).not.toContain("interaction");
	});

	it("normalizes resource deep links to one stable left-nav destination", () => {
		expect(resolveSettingsTarget("resources:marketplaces")).toEqual({
			tab: "resources",
			resourceTab: "marketplaces",
		});
		expect(resolveSettingsTarget("resources:unknown")).toEqual({ tab: "resources", resourceTab: "plugins" });
	});

	it("supports deep-linking the first-class Skills page from commands", () => {
		useUiStore.getState().openSettings("skills");
		expect(useUiStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "skills" });
	});

	it("preserves resource subroutes for the Settings inventory page", () => {
		useUiStore.getState().openSettings("resources:marketplaces");
		expect(useUiStore.getState()).toMatchObject({
			settingsOpen: true,
			settingsTab: "resources:marketplaces",
		});
	});

	it("keeps the current page when ⌘, lands on an already-open window", () => {
		useUiStore.getState().openSettings("mcp");
		// No explicit target: reopening must not bounce the user to the first tab.
		useUiStore.getState().openSettings();
		expect(useUiStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "mcp" });
		// A cold open starts at the GUI preferences page.
		useUiStore.getState().closeSettings();
		useUiStore.getState().openSettings();
		expect(useUiStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "gui" });
	});

	it("renders nothing when closed", () => {
		expect(
			renderToStaticMarkup(
				<I18nProvider>
					<SettingsWindow />
				</I18nProvider>,
			),
		).toBe("");
	});

	it("commits General on the very first paint when reopening after closing on a non-General tab (#136)", async () => {
		const dom = parseHTML("<html><body></body></html>");
		const globals = globalThis as Record<string, unknown>;
		const savedKeys = ["document", "window", "Event", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const;
		const saved = new Map<string, PropertyDescriptor | undefined>(
			savedKeys.map(key => [key, Object.getOwnPropertyDescriptor(globals, key)]),
		);
		globals.document = dom.document;
		globals.window = dom.window;
		globals.Event = dom.Event;
		globals.HTMLElement = dom.HTMLElement;
		globals.Node = dom.Node;
		globals.IS_REACT_ACT_ENVIRONMENT = true;

		const schemaData = {
			tabs: [{ id: "shell", label: "Shell" }],
			entries: [entry({ path: "shell.timeout", tab: "shell", label: "Shell Timeout" })],
		};
		const mockOmp = {
			platform: "darwin",
			rpc: new Proxy(
				{
					getSettingsSchema: vi.fn(async () => ({ success: true, data: schemaData })),
					getSettings: vi.fn(async () => ({ success: true, data: { values: {} } })),
					reviewForeignConfig: vi.fn(async () => ({ success: true, data: { sources: [], kept: 0, skipped: [] } })),
				} as Record<string, unknown>,
				{
					get: (target, prop) => {
						if (!(prop in target)) {
							target[prop as string] = vi.fn(async () => ({ success: true, data: {} }));
						}
						return target[prop as string];
					},
				},
			),
			events: {
				onConfigUpdate: vi.fn(() => () => {}),
			},
			prefs: {
				get: vi.fn(async () => null),
				set: vi.fn(async () => {}),
				updateLaunchProfile: vi.fn(async () => ({})),
			},
			system: {
				gpuStatus: vi.fn(async () => null),
			},
			sidecar: {
				restart: vi.fn(async () => {}),
			},
		};
		(dom.window as unknown as { omp: typeof mockOmp }).omp = mockOmp;

		const committedActiveTabs: Array<{ label: string | null; hasShellNav: boolean }> = [];
		const container = dom.document.createElement("div");
		dom.document.body.appendChild(container);
		let root: Root | null = null;
		const flush = async () => {
			await act(async () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, 0);
				await promise;
			});
		};
		try {
			useSessionStore.setState({ status: "ready", cwd: "/work/alpha" });
			useUiStore.setState({ settingsOpen: false, settingsTab: "gui" });

			root = createRoot(container as unknown as Element);
			await act(async () => {
				root!.render(
					<I18nProvider>
						<SettingsCommitObserver
							doc={dom.document as unknown as Document}
							onCommit={snapshot => committedActiveTabs.push(snapshot)}
						/>
					</I18nProvider>,
				);
			});
			await flush();

			// 1. Open Settings and let schema load so the Shell tab is available.
			await act(async () => {
				useUiStore.getState().openSettings();
			});
			await flush();

			const shellButton = [...dom.document.body.querySelectorAll(".settings-nav-item")].find(
				el => (el.textContent ?? "").trim() === "Shell",
			);
			expect(shellButton).toBeDefined();

			// 2. Navigate to the non-General "Shell" tab.
			const shellRecord = shellButton as unknown as Record<string, unknown>;
			const propsKey = Object.getOwnPropertyNames(shellRecord).find(key => key.startsWith("__reactProps$"));
			const shellOnClick = propsKey
				? (shellRecord[propsKey] as { onClick?: () => void } | undefined)?.onClick
				: undefined;
			expect(shellOnClick).toBeDefined();
			await act(async () => {
				shellOnClick?.();
			});
			await flush();
			expect(dom.document.body.querySelector('.settings-nav-item[aria-current="page"]')?.textContent?.trim()).toBe(
				"Shell",
			);

			// 3. Close Settings.
			await act(async () => {
				useUiStore.getState().closeSettings();
			});
			await flush();

			// 4. Reopen Settings with default target ("gui") and inspect the VERY FIRST committed DOM.
			committedActiveTabs.length = 0;
			await act(async () => {
				useUiStore.getState().openSettings();
			});
			await flush();

			expect(committedActiveTabs.length).toBeGreaterThan(0);
			// The first committed DOM (captured in useLayoutEffect before any useEffect runs)
			// must already have General active and keep the cached schema intact.
			expect(committedActiveTabs[0]).toEqual({ label: "General", hasShellNav: true });
			expect(committedActiveTabs.every(entry => entry.label === "General")).toBe(true);

			// 5. Escape during IME composition or inside [data-owns-escape] must NOT close Settings.
			const owned = dom.document.createElement("input");
			owned.setAttribute("data-owns-escape", "");
			dom.document.body.appendChild(owned);
			await act(async () => {
				const imeEsc = new dom.Event("keydown", { bubbles: true, cancelable: true });
				Object.defineProperty(imeEsc, "key", { value: "Escape" });
				Object.defineProperty(imeEsc, "isComposing", { value: true });
				dom.document.dispatchEvent(imeEsc);
			});
			expect(useUiStore.getState().settingsOpen).toBe(true);

			await act(async () => {
				const ownedEsc = new dom.Event("keydown", { bubbles: true, cancelable: true });
				Object.defineProperty(ownedEsc, "key", { value: "Escape" });
				Object.defineProperty(ownedEsc, "isComposing", { value: false });
				owned.dispatchEvent(ownedEsc);
			});
			expect(useUiStore.getState().settingsOpen).toBe(true);
			owned.remove();

			// 6. Open [role="menu"] (ContextMenu) blocks Settings Escape.
			const openMenu = dom.document.createElement("div");
			openMenu.setAttribute("role", "menu");
			dom.document.body.appendChild(openMenu);
			await act(async () => {
				const menuEsc = new dom.Event("keydown", { bubbles: true, cancelable: true });
				Object.defineProperty(menuEsc, "key", { value: "Escape" });
				dom.document.dispatchEvent(menuEsc);
			});
			expect(useUiStore.getState().settingsOpen).toBe(true);
			openMenu.remove();

			// 7. Cmd/Ctrl+K while a sub-modal covers Settings must NOT steal focus into Settings' search input.
			const subModal = dom.document.createElement("div");
			subModal.setAttribute("role", "dialog");
			dom.document.body.appendChild(subModal);
			const searchInput = dom.document.querySelector('input[aria-label^="Search"]') as HTMLElement | null;
			expect(searchInput).not.toBeNull();
			const focusSpy = vi.spyOn(searchInput!, "focus");
			await act(async () => {
				const cmdK = new dom.Event("keydown", { bubbles: true, cancelable: true });
				Object.defineProperty(cmdK, "key", { value: "k" });
				Object.defineProperty(cmdK, "metaKey", { value: true });
				dom.document.dispatchEvent(cmdK);
			});
			expect(focusSpy).not.toHaveBeenCalled();
			focusSpy.mockRestore();
			subModal.remove();

			// Plain Escape outside [data-owns-escape] still closes Settings.
			await act(async () => {
				const plainEsc = new dom.Event("keydown", { bubbles: true, cancelable: true });
				Object.defineProperty(plainEsc, "key", { value: "Escape" });
				Object.defineProperty(plainEsc, "isComposing", { value: false });
				dom.document.dispatchEvent(plainEsc);
			});
			expect(useUiStore.getState().settingsOpen).toBe(false);

			// Reopening Settings paints the cached schema immediately (SWR) without reverting to a loading spinner.
			const pendingRevalidate = Promise.withResolvers<{ success: true; data: typeof schemaData }>();
			(mockOmp.rpc.getSettingsSchema as Mock).mockReturnValueOnce(pendingRevalidate.promise);
			await act(async () => {
				useUiStore.getState().openSettings("shell");
			});
			expect(dom.document.body.textContent).toContain("Shell Timeout");
			expect(dom.document.body.textContent).not.toContain("Loading settings");
			pendingRevalidate.resolve({ success: true, data: schemaData });
			await flush();

			// Cross-tab / cross-project isolation: switching to a different tab + cwd must NOT serve
			// `/work/alpha`'s cached schema while `/work/beta` is still loading.
			const betaSchema = Promise.withResolvers<{ success: true; data: typeof schemaData }>();
			(mockOmp.rpc.getSettingsSchema as Mock).mockReturnValueOnce(betaSchema.promise);
			await act(async () => {
				setFocusedSessionRuntime("tab-beta");
				useSessionStore.setState({ status: "ready", cwd: "/work/beta" });
			});
			expect(dom.document.body.textContent).toContain("Loading settings");
			expect(dom.document.body.textContent).not.toContain("Shell Timeout");

			// Simulate initial load error on `/work/beta`, click Retry, and verify SWR recovers after Retry succeeds!
			await act(async () => {
				betaSchema.resolve({
					success: false,
					error: "temporary failure",
				} as unknown as { success: true; data: typeof schemaData });
			});
			await flush();
			expect(dom.document.body.textContent).toContain("temporary failure");

			const retryBtn = [...dom.document.body.querySelectorAll("button")].find(
				el => (el.textContent ?? "").trim() === "Retry",
			);
			expect(retryBtn).toBeDefined();
			const retryRecord = retryBtn as unknown as Record<string, unknown>;
			const retryPropsKey = Object.getOwnPropertyNames(retryRecord).find(key => key.startsWith("__reactProps$"));
			const retryOnClick = retryPropsKey
				? (retryRecord[retryPropsKey] as { onClick?: () => void } | undefined)?.onClick
				: undefined;
			await act(async () => {
				retryOnClick?.();
			});
			await flush();
			expect(dom.document.body.textContent).toContain("Shell Timeout");

			// Close and reopen on `/work/beta` with pending revalidation: SWR must NOT be permanently disabled by the earlier Retry!
			await act(async () => {
				useUiStore.getState().closeSettings();
			});
			const pendingBetaReopen = Promise.withResolvers<{ success: true; data: typeof schemaData }>();
			(mockOmp.rpc.getSettingsSchema as Mock).mockReturnValueOnce(pendingBetaReopen.promise);
			await act(async () => {
				useUiStore.getState().openSettings("shell");
			});
			expect(dom.document.body.textContent).toContain("Shell Timeout");
			expect(dom.document.body.textContent).not.toContain("Loading settings");
			pendingBetaReopen.resolve({ success: true, data: schemaData });
			await flush();
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			dom.document.body.innerHTML = "";
			useSessionStore.getState().reset();
			for (const key of savedKeys) {
				const descriptor = saved.get(key);
				if (descriptor) Object.defineProperty(globals, key, descriptor);
				else delete globals[key];
			}
		}
	});

	it("renders grouped sidebar sections, embeds live Providers setup with collapsible protocol settings, and shows Back to bots when opened over Bots", async () => {
		const dom = parseHTML("<html><body></body></html>");
		const globals = globalThis as Record<string, unknown>;
		const savedKeys = ["document", "window", "Event", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const;
		const saved = new Map<string, PropertyDescriptor | undefined>(
			savedKeys.map(key => [key, Object.getOwnPropertyDescriptor(globals, key)]),
		);
		globals.document = dom.document;
		globals.window = dom.window;
		globals.Event = dom.Event;
		globals.HTMLElement = dom.HTMLElement;
		globals.Node = dom.Node;
		globals.IS_REACT_ACT_ENVIRONMENT = true;

		const schemaData = {
			tabs: [{ id: "providers", label: "Providers" }],
			entries: [
				entry({
					path: "providers.anthropic.useWebSocket",
					tab: "providers",
					group: "Transport",
					label: "Use WebSocket transport",
				}),
			],
		};
		const providersPayload = {
			providers: [
				{
					id: "anthropic",
					name: "Anthropic",
					authenticated: false,
					loginAvailable: true,
					apiKeyLogin: true,
					disabled: false,
					modelCount: 4,
				},
			],
			models: [],
			discoveryStates: [],
			refreshPending: false,
			generation: 1,
		};
		const mockOmp = {
			platform: "darwin",
			rpc: new Proxy(
				{
					getSettingsSchema: vi.fn(async () => ({ success: true, data: schemaData })),
					getSettings: vi.fn(async () => ({ success: true, data: { values: {} } })),
					getProviders: vi.fn(async () => ({
						type: "response",
						command: "get_providers",
						success: true,
						data: providersPayload,
					})),
					command: vi.fn(async (req: { type?: string }) => ({
						type: "response",
						command: req?.type ?? "command",
						success: true,
						data: req?.type === "get_providers" ? providersPayload : {},
					})),
					reviewForeignConfig: vi.fn(async () => ({ success: true, data: { sources: [], kept: 0, skipped: [] } })),
				} as Record<string, unknown>,
				{
					get: (target, prop) => {
						if (!(prop in target)) {
							target[prop as string] = vi.fn(async () => ({ success: true, data: {} }));
						}
						return target[prop as string];
					},
				},
			),
			models: {
				listProviders: vi.fn(async () => []),
				openConfig: vi.fn(async () => {}),
			},
			events: {
				onConfigUpdate: vi.fn(() => () => {}),
			},
			prefs: {
				get: vi.fn(async () => null),
				set: vi.fn(async () => {}),
				updateLaunchProfile: vi.fn(async () => ({})),
			},
			system: {
				gpuStatus: vi.fn(async () => null),
			},
			sidecar: {
				restart: vi.fn(async () => {}),
			},
		};
		(dom.window as unknown as { omp: typeof mockOmp }).omp = mockOmp;

		const container = dom.document.createElement("div");
		dom.document.body.appendChild(container);
		let root: Root | null = null;
		const flush = async () => {
			await act(async () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, 0);
				await promise;
			});
		};
		try {
			useSessionStore.setState({ status: "ready", cwd: "/work/providers-tab" });
			useUiStore.setState({ settingsOpen: true, settingsTab: "providers", botsOpen: true });

			root = createRoot(container as unknown as Element);
			await act(async () => {
				root!.render(
					<I18nProvider>
						<SettingsWindow />
					</I18nProvider>,
				);
			});
			await flush();

			// Grouped sidebar sections render translated group headers.
			const groupLabels = [...dom.document.body.querySelectorAll(".settings-nav-group-label")].map(el =>
				(el.textContent ?? "").trim(),
			);
			expect(groupLabels).toContain("Appearance & use");
			expect(groupLabels).toContain("Models & accounts");
			expect(groupLabels).toContain("Extensions & resources");

			// Top-left back button reflects Bots underneath.
			expect(dom.document.body.textContent).toContain("Back to bots");
			expect(dom.document.body.textContent).not.toContain("Back to chat");

			// Real provider controls appear directly in Settings → Providers.
			expect(dom.document.body.textContent).toContain("Anthropic");
			expect(dom.document.body.textContent).toContain(translate("providerCfg.list.add"));
			expect(dom.document.body.textContent).toContain(translate("providers.editConfig"));

			// Low-level protocol entries sit in a collapsed <details> disclosure.
			const protocolDetails = dom.document.body.querySelector("details");
			expect(protocolDetails).not.toBeNull();
			expect(protocolDetails?.hasAttribute("open")).toBe(false);
			expect(protocolDetails?.querySelector("summary")?.textContent?.trim()).toBe(
				"Advanced protocol & transport settings",
			);
			expect(protocolDetails?.textContent).toContain("Use WebSocket transport");

			// Clicking "Use API key" opens ApiKeyDialog on DIALOG_OVERLAY_Z above SettingsWindow (z-50).
			const apiKeyBtn = [...dom.document.body.querySelectorAll("button")].find(
				el => (el.textContent ?? "").trim() === "Use API key",
			) as HTMLButtonElement | undefined;
			expect(apiKeyBtn).toBeDefined();
			await act(async () => {
				apiKeyBtn?.click();
			});
			await flush();
			const overlay = dom.document.body.querySelector(".omp-dialog-overlay");
			expect(overlay?.className).toContain(DIALOG_OVERLAY_Z);
			expect(overlay?.textContent).toContain(translate("providers.apiKey.title", { provider: "Anthropic" }));

			// Clicking "+ Add provider" passes "new" to openProviderConfig so it skips the empty list.
			const addProviderBtn = [...dom.document.body.querySelectorAll("button")].find(
				el => (el.textContent ?? "").trim() === "Add provider",
			) as HTMLButtonElement | undefined;
			expect(addProviderBtn).toBeDefined();
			await act(async () => {
				addProviderBtn?.click();
			});
			expect(useUiStore.getState()).toMatchObject({
				providerConfigOpen: true,
				providerConfigEdit: "new",
			});
		} finally {
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			dom.document.body.innerHTML = "";
			useSessionStore.getState().reset();
			for (const key of savedKeys) {
				const descriptor = saved.get(key);
				if (descriptor) Object.defineProperty(globals, key, descriptor);
				else delete globals[key];
			}
		}
	});

	it("UX-A08: guards unsaved schema drafts on tab switch/close and records pending proxy restarts on other open tabs", async () => {
		const dom = parseHTML("<html><body></body></html>");
		const globals = globalThis as unknown as Record<string, unknown>;
		const savedKeys = ["document", "window", "HTMLElement", "Element", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT"];
		const saved = new Map<string, PropertyDescriptor | undefined>();
		for (const key of savedKeys) saved.set(key, Object.getOwnPropertyDescriptor(globals, key));
		globals.document = dom.document;
		globals.window = dom.window;
		globals.HTMLElement = dom.HTMLElement;
		globals.Element = dom.Element;
		globals.Node = dom.Node;
		globals.Event = dom.Event;
		globals.IS_REACT_ACT_ENVIRONMENT = true;

		const promptEntry: SettingEntry = {
			path: "chat.systemPrompt",
			type: "string",
			tab: "chat",
			label: "System prompt",
			value: "initial",
			default: "",
		};
		const schemaResult: SettingsSchemaResult = {
			tabs: [{ id: "chat", label: "Chat", groups: [] }],
			entries: [promptEntry],
		};
		const mockOmp = {
			platform: "darwin",
			rpc: {
				getSettingsSchema: vi.fn(async () => ({ success: true, data: schemaResult })),
				getSettings: vi.fn(async () => ({ success: true, data: { values: { "chat.systemPrompt": "initial" } } })),
				setSetting: vi.fn(async () => ({ success: true, data: { value: "edited" } })),
				getProviders: vi.fn(async () => ({ success: true, data: { providers: [], models: [] } })),
				getModelRoles: vi.fn(async () => ({ success: true, data: { roles: [] } })),
				getAvailableModels: vi.fn(async () => ({ success: true, data: { models: [] } })),
			},
			models: { listProviders: vi.fn(async () => []) },
			events: {
				onConfigUpdate: vi.fn(() => () => {}),
				onTabSidecarStatus: vi.fn(() => () => {}),
			},
			prefs: {
				get: vi.fn(async () => null),
				set: vi.fn(async () => {}),
				updateLaunchProfile: vi.fn(async () => ({})),
			},
			system: { gpuStatus: vi.fn(async () => null) },
			sidecar: { restart: vi.fn(async () => {}) },
		};
		(dom.window as unknown as { omp: typeof mockOmp }).omp = mockOmp;

		const container = dom.document.createElement("div");
		dom.document.body.appendChild(container);
		let root: Root | null = null;
		const flush = async () => {
			await act(async () => {
				const { promise, resolve } = Promise.withResolvers<void>();
				setTimeout(resolve, 0);
				await promise;
			});
		};
		const prevTabs = useTabsStore.getState().tabs;
		try {
			useTabsStore.setState({
				tabs: [
					{ id: "tab-bg-1", cwd: "/repo-a", status: "ready", kind: "agent", unreadDone: false },
					{ id: "tab-bg-2", cwd: "/repo-b", status: "ready", kind: "agent", unreadDone: false },
				],
			});
			useSessionStore.setState({ status: "ready", cwd: "/work/dirty-guard" });
			useUiStore.setState({ settingsOpen: true, settingsTab: "chat", botsOpen: false });

			root = createRoot(container as unknown as Element);
			await act(async () => {
				root!.render(
					<I18nProvider>
						<SettingsWindow />
					</I18nProvider>,
				);
			});
			await flush();

			// Edit explicit-Apply prompt textarea so SchemaSettingRow becomes dirty.
			const textarea = dom.document.body.querySelector("textarea") as HTMLTextAreaElement | null;
			expect(textarea).not.toBeNull();
			await act(async () => {
				const reactPropsKey = Object.getOwnPropertyNames(textarea).find(k => k.startsWith("__reactProps$"));
				const props = reactPropsKey
					? ((textarea as unknown as Record<string, unknown>)[reactPropsKey] as {
							onChange?: (e: { target: { value: string } }) => void;
						})
					: undefined;
				props?.onChange?.({ target: { value: "unsaved prompt draft" } });
			});
			await flush();

			// Attempting to switch to another tab prompts unsaved drafts ConfirmDialog.
			const navBtn = [...dom.document.body.querySelectorAll("button.settings-nav-item")].find(el =>
				(el.textContent ?? "").includes(translate("settings.tabs.advanced")),
			) as HTMLButtonElement | undefined;
			expect(navBtn).toBeDefined();
			await act(async () => {
				navBtn?.click();
			});
			await flush();
			expect(dom.document.body.textContent).toContain(translate("settings.unsavedDraftsTitle"));

			// Confirming Discard switches to Advanced tab cleanly.
			const discardBtn = [...dom.document.body.querySelectorAll("button")].find(
				el => (el.textContent ?? "").trim() === translate("settings.unsavedDraftsDiscard"),
			) as HTMLButtonElement | undefined;
			expect(discardBtn).toBeDefined();
			await act(async () => {
				discardBtn?.click();
			});
			await flush();
			expect(dom.document.body.querySelector("h1")?.textContent?.trim()).toBe(translate("settings.tabs.advanced"));

			// Toggle proxy bypass in Advanced tab -> other open tabs get pending restart notice.
			const proxySection = dom.document.body.querySelector("#setting-gui-proxy");
			const proxyDirectSwitch = proxySection?.querySelector('button[role="switch"]') as HTMLButtonElement | null;
			expect(proxyDirectSwitch).not.toBeNull();
			await act(async () => {
				proxyDirectSwitch?.click();
			});
			await flush();
			expect(
				(useSettingsRestartStore.getState().byTab["tab-bg-1"] ?? []).some(item => item.path === "proxyDirect"),
			).toBe(true);
			expect(
				(useSettingsRestartStore.getState().byTab["tab-bg-2"] ?? []).some(item => item.path === "proxyDirect"),
			).toBe(true);
		} finally {
			useSettingsRestartStore.setState({ byTab: {} });
			useTabsStore.setState({ tabs: prevTabs });
			if (root) {
				await act(async () => {
					root!.unmount();
				});
			}
			dom.document.body.innerHTML = "";
			useSessionStore.getState().reset();
			for (const key of savedKeys) {
				const descriptor = saved.get(key);
				if (descriptor) Object.defineProperty(globals, key, descriptor);
				else delete globals[key];
			}
		}
	});
});
