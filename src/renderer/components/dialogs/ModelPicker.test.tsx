import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ModelInfo, ProviderInfo, RpcModelPickerResult } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { createModelStore, useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { type SessionRuntime, SessionRuntimeProvider } from "../../stores/session-runtime-context";
import { useUiStore } from "../../stores/ui";
import { ModelPicker } from "./ModelPicker";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, { document, window, Event, HTMLElement, Node, IS_REACT_ACT_ENVIRONMENT: true });
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
(HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => {};

const storage = new Map<string, string>();
globals.localStorage = {
	getItem: (key: string) => storage.get(key) ?? null,
	setItem: (key: string, value: string) => void storage.set(key, value),
};

const MODELS: ModelInfo[] = [
	{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 200_000 },
	{ provider: "openai", id: "gpt-5.4", name: "GPT 5.4", contextWindow: 128_000 },
	{ provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_000_000 },
];

const PROVIDERS: ProviderInfo[] = [
	{ id: "anthropic", name: "Anthropic", authenticated: true, loginAvailable: true, disabled: false, modelCount: 1 },
	{ id: "openai", name: "OpenAI", authenticated: true, loginAvailable: true, disabled: false, modelCount: 1 },
	{ id: "google", name: "Google", authenticated: true, loginAvailable: true, disabled: false, modelCount: 1 },
];

const PICKER_BROWSE: RpcModelPickerResult = {
	rows: [
		{
			provider: "anthropic",
			id: "claude-opus-4-6",
			name: "Claude Opus 4.6",
			roles: [{ role: "default", label: "default" }],
			current: true,
		},
		{
			provider: "openai",
			id: "gpt-5.4",
			name: "GPT 5.4",
		},
		{
			provider: "google",
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
		},
	],
	recent: 2,
	total: 3,
};

const PICKER_ROLES: RpcModelPickerResult = {
	rows: [
		{
			provider: "openai",
			id: "gpt-5.4",
			name: "GPT 5.4",
			role: "plan",
			thinkingLevel: "high",
		},
	],
	recent: 0,
	total: 1,
};

let container: HTMLElement;
let root: Root;
let setModelMock: Mock;
let setModelRoleMock: Mock;
let getModelRolesMock: Mock;
let getModelPickerMock: Mock;
let applyModelPresetMock: Mock;

function reactProps(element: Element | null): Record<string, ((event: object) => unknown) | undefined> {
	const record = element as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(record).find(name => name.startsWith("__reactProps$"));
	return (key ? record[key] : {}) as Record<string, ((event: object) => unknown) | undefined>;
}

async function mountPicker(): Promise<void> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<ModelPicker />
			</I18nProvider>,
		);
	});
	await act(async () => {
		await vi.advanceTimersByTimeAsync(20);
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	storage.clear();
	setModelMock = vi.fn(async (provider: string, modelId: string) => ({
		success: true,
		command: "set_model",
		data: MODELS.find(m => m.provider === provider && m.id === modelId) ?? { provider, id: modelId },
	}));
	setModelRoleMock = vi.fn(async (_role: string, modelId: string | null) => ({
		success: true,
		command: "set_model_role",
		data: { modelId },
	}));
	getModelRolesMock = vi.fn(async () => ({
		success: true,
		command: "get_model_roles",
		data: {
			roles: [
				{
					id: "default",
					selected: { model: "anthropic/claude-opus-4-6", thinkingLevel: "high" },
					candidates: [
						{ provider: "anthropic", id: "claude-opus-4-6", thinkingLevels: ["low", "medium", "high"] },
						{ provider: "openai", id: "gpt-5.4", thinkingLevels: ["low", "medium", "high"] },
						{ provider: "google", id: "gemini-2.5-pro", thinkingLevels: ["low"] },
					],
				},
			],
		},
	}));
	getModelPickerMock = vi.fn(async (query?: string) => ({
		success: true,
		command: "get_model_picker",
		data: query?.startsWith("@") ? PICKER_ROLES : PICKER_BROWSE,
	}));
	applyModelPresetMock = vi.fn(async (name: string) => ({
		success: true,
		command: "apply_model_preset",
		data: {
			kind: "switched",
			message: `Switched to preset ${name}`,
			activeModelPreset: { name, hasUnsavedEdits: false, exists: true },
		},
	}));
	(window as unknown as { omp: unknown }).omp = {
		rpc: {
			getLoginProviders: vi.fn(async () => ({
				success: true,
				command: "get_login_providers",
				data: { providers: [] },
			})),
			getModelPicker: getModelPickerMock,
			getModelRoles: getModelRolesMock,
			setModel: setModelMock,
			setModelRole: setModelRoleMock,
			applyModelPreset: applyModelPresetMock,
			setFastMode: vi.fn(async () => ({ success: true, command: "set_fast_mode" })),
			setSlowMode: vi.fn(async () => ({ success: true, command: "set_slow_mode" })),
			compact: vi.fn(async () => ({ success: true, command: "compact" })),
		},
	};
	useModelStore.setState({
		model: MODELS[0] ?? null,
		availableModels: MODELS,
		providers: PROVIDERS,
		catalogGeneration: 1,
		refreshAvailableModels: vi.fn(async () => ({
			models: MODELS,
			discoveryStates: [],
			refreshPending: false,
			generation: 1,
		})),
		refreshProviders: vi.fn(async () => ({
			providers: PROVIDERS,
			models: MODELS,
			discoveryStates: [],
			refreshPending: false,
			generation: 1,
		})),
	});
	useSessionStore.setState({ status: "ready", contextUsage: null, collab: null, modelPresets: null });
	useUiStore.setState({ modelPickerOpen: true });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ modelPickerOpen: false });
	useModelStore.getState().reset();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("ModelPicker", () => {
	it("shows the top Recent models group from Core get_model_picker with role chips and hides it while searching", async () => {
		await mountPicker();

		expect(getModelPickerMock).toHaveBeenCalledWith("", 1000);
		const recentGroup = document.body.querySelector('section[aria-label="Recent models"]');
		expect(recentGroup).toBeTruthy();
		expect(recentGroup?.textContent).toContain("Claude Opus 4.6");
		expect(recentGroup?.textContent).toContain("GPT 5.4");
		expect(recentGroup?.textContent).not.toContain("Gemini 2.5 Pro");
		expect(recentGroup?.textContent).toContain("default");

		// Option indices stay unique across Recent and expanded provider groups.
		const indices = [...document.body.querySelectorAll("[data-option-index]")].map(el =>
			el.getAttribute("data-option-index"),
		);
		expect(new Set(indices).size).toBe(indices.length);

		// Typing a search query hides Recent so models are not duplicated.
		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onChange?.({ target: { value: "gpt" } }));
		expect(document.body.querySelector('section[aria-label="Recent models"]')).toBeNull();
		expect(document.body.textContent).toContain("GPT 5.4");
	});

	it("keeps Recent models visible when Core returns recent: 0 because every model in a small catalog is recent/role-held", async () => {
		getModelPickerMock.mockResolvedValue({
			success: true,
			command: "get_model_picker",
			data: {
				rows: PICKER_BROWSE.rows.slice(0, 2),
				recent: 0,
				total: 2,
			},
		});
		await mountPicker();

		const recentGroup = document.body.querySelector('section[aria-label="Recent models"]');
		expect(recentGroup).toBeTruthy();
		expect(recentGroup?.textContent).toContain("Claude Opus 4.6");
		expect(recentGroup?.textContent).toContain("GPT 5.4");
	});

	it("lists @ quick roles with localized thinking level, over-context warning, stale-Enter guard, and forwards role + thinkingLevel", async () => {
		useSessionStore.setState({
			status: "ready",
			contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 },
			collab: null,
		});
		await mountPicker();
		const input = document.body.querySelector('input[role="combobox"]');

		const deferredRole = Promise.withResolvers<{ success: true; command: string; data: RpcModelPickerResult }>();
		getModelPickerMock.mockReturnValueOnce(deferredRole.promise);

		await act(async () => reactProps(input).onChange?.({ target: { value: "@" } }));
		// No premature "No models match" flash while loading the first `@` query.
		expect(document.body.textContent).not.toContain('No models match "@"');
		// Pressing Enter before the `@` query settles must not select a stale row.
		await act(async () => reactProps(input).onKeyDown?.({ key: "Enter", preventDefault: () => {} }));
		expect(setModelMock).not.toHaveBeenCalled();

		await act(async () => {
			deferredRole.resolve({ success: true, command: "get_model_picker", data: PICKER_ROLES });
			await vi.advanceTimersByTimeAsync(100);
		});

		expect(getModelPickerMock).toHaveBeenCalledWith("@", 30);
		expect(document.body.textContent).toContain("Quick roles");
		expect(document.body.textContent).toContain("@plan");
		expect(document.body.textContent).toContain("High");
		expect(document.body.textContent).toContain("compact first");

		await act(async () => reactProps(input).onKeyDown?.({ key: "Enter", preventDefault: () => {} }));
		expect(setModelMock).toHaveBeenCalledWith("openai", "gpt-5.4", {
			role: "plan",
			thinkingLevel: "high",
		});
	});

	it("preserves compatible default thinking level on setAsDefault and supports Alt+D shortcut", async () => {
		await mountPicker();
		const starBtn = document.body.querySelector('button[aria-label="Set GPT 5.4 as default model"]');
		expect(starBtn).toBeTruthy();

		await act(async () => {
			reactProps(starBtn).onClick?.({ stopPropagation: () => {} });
		});

		expect(setModelRoleMock).toHaveBeenCalledWith("default", "openai/gpt-5.4", "high");
		expect(setModelMock).not.toHaveBeenCalled();
		expect(useUiStore.getState().modelPickerOpen).toBe(true);

		// Alt+D triggers setAsDefault on the currently highlighted option.
		setModelRoleMock.mockClear();
		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onKeyDown?.({ key: "ArrowDown", preventDefault: () => {} }));
		await act(async () => reactProps(input).onKeyDown?.({ key: "d", altKey: true, preventDefault: () => {} }));
		expect(setModelRoleMock).toHaveBeenCalledWith("default", "openai/gpt-5.4", "high");
	});

	it("skips refreshPickerMetadata if picker closes while setModelRole is still in flight", async () => {
		const deferredSave = Promise.withResolvers<{ success: true; command: string; data: { modelId: string } }>();
		setModelRoleMock.mockReturnValueOnce(deferredSave.promise);

		await mountPicker();
		const callsBefore = getModelPickerMock.mock.calls.length;
		const starBtn = document.body.querySelector('button[aria-label="Set GPT 5.4 as default model"]');
		await act(async () => {
			reactProps(starBtn).onClick?.({ stopPropagation: () => {} });
		});

		// Close picker before setModelRole finishes.
		await act(async () => {
			useUiStore.setState({ modelPickerOpen: false });
		});
		await act(async () => {
			deferredSave.resolve({ success: true, command: "set_model_role", data: { modelId: "openai/gpt-5.4" } });
			await Promise.resolve();
		});

		expect(getModelPickerMock.mock.calls.length).toBe(callsBefore);
	});

	it("skips guest-local get_model_picker, hides Star, and disables @ quick roles for collab guests", async () => {
		useSessionStore.setState({
			status: "ready",
			contextUsage: null,
			collab: {
				role: "guest",
				readOnly: false,
				participants: [],
			},
		});
		await mountPicker();

		expect(getModelPickerMock).not.toHaveBeenCalled();
		expect(document.body.querySelector('section[aria-label="Recent models"]')).toBeNull();
		expect(document.body.querySelector('button[aria-label*="default model"]')).toBeNull();

		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onChange?.({ target: { value: "@" } }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});
		expect(getModelPickerMock).not.toHaveBeenCalled();
	});

	it("falls back to localStorage recent models when get_model_picker is unavailable and does not save failed switches", async () => {
		getModelPickerMock.mockResolvedValue({ success: false, command: "get_model_picker", error: "Unknown command" });
		storage.set("omp.modelPicker.recent", JSON.stringify([{ provider: "openai", id: "gpt-5.4" }]));
		await mountPicker();

		const recentGroup = document.body.querySelector('section[aria-label="Recent models"]');
		expect(recentGroup).toBeTruthy();
		expect(recentGroup?.textContent).toContain("GPT 5.4");

		// A failed setModel must not overwrite localStorage recent models.
		setModelMock.mockResolvedValueOnce({ success: false, command: "set_model", error: "Quota exceeded" });
		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => reactProps(input).onKeyDown?.({ key: "Enter", preventDefault: () => {} }));
		expect(JSON.parse(storage.get("omp.modelPicker.recent") ?? "[]")).toEqual([
			{ provider: "openai", id: "gpt-5.4" },
		]);
	});

	it("renders (included) badge, audio capability badge, and Alt+D default shortcut hint", async () => {
		useModelStore.setState({
			availableModels: [
				{
					provider: "stencil",
					id: "openai/gpt-6.3-astra",
					name: "GPT-6.3 Astra",
					cost: { input: 5, output: 15 },
					pricingStatus: "included",
					input: ["text", "image", "audio"],
				},
			],
			providers: [
				{
					id: "stencil",
					name: "Stencil",
					authenticated: true,
					loginAvailable: true,
					disabled: false,
					modelCount: 1,
				},
			],
			model: { provider: "stencil", id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra" },
		});
		await mountPicker();

		expect(document.body.textContent).toContain("included");
		expect(document.body.querySelector(".line-through")?.textContent).toContain("$5/$15");
		expect(document.body.textContent).toContain("audio");
		expect(document.body.textContent).toMatch(/Alt\+D|⌥D/);
		const starBtn = document.body.querySelector('button[title*="(Alt+D)"], button[title*="(⌥D)"]');
		expect(starBtn).toBeTruthy();
	});

	it("triggers set-as-default on macOS Option+D (event.key === '∂', event.code === 'KeyD')", async () => {
		await mountPicker();
		const input = document.body.querySelector('input[role="combobox"]');
		const preventDefault = vi.fn();
		await act(async () => {
			// Highlight second model (GPT 5.4, not yet explicit default) and press Option+D.
			reactProps(input).onKeyDown?.({ key: "ArrowDown", preventDefault: () => {} });
		});
		await act(async () => {
			reactProps(input).onKeyDown?.({
				altKey: true,
				ctrlKey: false,
				metaKey: false,
				shiftKey: false,
				key: "∂",
				code: "KeyD",
				preventDefault,
			});
		});
		expect(preventDefault).toHaveBeenCalled();
		expect(setModelRoleMock).toHaveBeenCalledWith("default", "openai/gpt-5.4", "high");
	});

	it("does not dismiss a reopened picker when a previous setModel resolves late", async () => {
		const deferred = Promise.withResolvers<{ success: true; command: string; data: ModelInfo }>();
		setModelMock.mockReturnValueOnce(deferred.promise);
		await mountPicker();

		const input = document.body.querySelector('input[role="combobox"]');
		await act(async () => {
			reactProps(input).onKeyDown?.({ key: "Enter", preventDefault: () => {} });
			reactProps(input).onKeyDown?.({ key: "Enter", preventDefault: () => {} });
		});
		expect(setModelMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			useUiStore.setState({ modelPickerOpen: false });
		});
		await act(async () => {
			useUiStore.setState({ modelPickerOpen: true });
			await vi.advanceTimersByTimeAsync(20);
		});
		await act(async () => {
			deferred.resolve({ success: true, command: "set_model", data: MODELS[0]! });
			await Promise.resolve();
		});
		expect(useUiStore.getState().modelPickerOpen).toBe(true);
	});

	it("renders cached availableModels immediately on open while RPC refreshes are still pending (#142)", async () => {
		const pendingLogin = Promise.withResolvers<{ success: true; command: string; data: { providers: [] } }>();
		const pendingModels = Promise.withResolvers<{
			models: ModelInfo[];
			discoveryStates: [];
			refreshPending: boolean;
			generation: number;
		}>();
		const pendingPicker = Promise.withResolvers<{ success: true; command: string; data: RpcModelPickerResult }>();

		(window as unknown as { omp: { rpc: { getLoginProviders: Mock } } }).omp.rpc.getLoginProviders.mockReturnValue(
			pendingLogin.promise,
		);
		getModelPickerMock.mockReturnValue(pendingPicker.promise);
		useModelStore.setState({
			refreshAvailableModels: vi.fn(() => pendingModels.promise),
			refreshProviders: vi.fn(async () => ({
				providers: PROVIDERS,
				models: MODELS,
				discoveryStates: [],
				refreshPending: false,
				generation: 1,
			})),
		});

		// Render WITHOUT settling any of the 3 RPC promises.
		await act(async () => {
			root.render(
				<I18nProvider>
					<ModelPicker />
				</I18nProvider>,
			);
		});

		// Cached models must already be visible with no loading spinner.
		expect(document.body.textContent).not.toContain("Loading models");
		expect(document.body.textContent).toContain("Claude Opus 4.6");
		expect(document.body.textContent).toContain("Anthropic");

		// Resolving getModelPicker later enriches Recent models and role chips seamlessly.
		await act(async () => {
			pendingPicker.resolve({ success: true, command: "get_model_picker", data: PICKER_BROWSE });
			pendingLogin.resolve({ success: true, command: "get_login_providers", data: { providers: [] } });
			pendingModels.resolve({ models: MODELS, discoveryStates: [], refreshPending: false, generation: 2 });
			await vi.advanceTimersByTimeAsync(20);
		});
		expect(document.body.querySelector('section[aria-label="Recent models"]')?.textContent).toContain("default");
	});

	it("holds the loading state on a 0-model cold start until providers settle and refreshes metadata on catalogGeneration bumps", async () => {
		const pendingLogin = Promise.withResolvers<{ success: true; command: string; data: { providers: [] } }>();
		(window as unknown as { omp: { rpc: { getLoginProviders: Mock } } }).omp.rpc.getLoginProviders.mockReturnValue(
			pendingLogin.promise,
		);
		useModelStore.setState({
			availableModels: [],
			providers: [],
			catalogGeneration: 1,
			refreshAvailableModels: vi.fn(async () => ({
				models: [],
				discoveryStates: [],
				refreshPending: false,
				generation: 1,
			})),
			refreshProviders: vi.fn(async () => ({
				providers: [],
				models: [],
				discoveryStates: [],
				refreshPending: false,
				generation: 1,
			})),
		});

		await act(async () => {
			root.render(
				<I18nProvider>
					<ModelPicker />
				</I18nProvider>,
			);
			await vi.advanceTimersByTimeAsync(10);
		});

		// modelsPromise resolved with 0 models, but login providers is still pending:
		// must stay in loading state rather than flashing the empty/sign-in state.
		expect(document.body.textContent).toContain("Loading models");

		await act(async () => {
			pendingLogin.resolve({ success: true, command: "get_login_providers", data: { providers: [] } });
			await vi.advanceTimersByTimeAsync(20);
		});

		// Once a background model_catalog_update bumps catalogGeneration while open,
		// the picker re-fetches metadata via getModelPicker.
		getModelPickerMock.mockClear();
		await act(async () => {
			useModelStore.setState({ catalogGeneration: 2 });
			await vi.advanceTimersByTimeAsync(20);
		});
		expect(getModelPickerMock).toHaveBeenCalledWith("", 1000);
	});

	it("does not double-fire get_model_picker when load() itself bumps catalogGeneration, and paints same-cwd tab models in 0ms", async () => {
		// Tab 1 in `/work/shared` loads catalog generation 2 via real createModelStore.
		const tab1ModelStore = createModelStore(async command => ({
			type: "response",
			command: command.type,
			success: true,
			data: {
				providers: PROVIDERS,
				models: MODELS,
				discoveryStates: [],
				refreshPending: false,
				generation: 2,
			},
		}));
		tab1ModelStore.getState().bindWorkspaceCwd("/work/shared");
		await tab1ModelStore.getState().refreshProviders(false);

		// Tab 2 in the same `/work/shared` starts with a fresh store whose own sidecar RPC is slow.
		const slowTab2Catalog = Promise.withResolvers<{
			type: "response";
			command: string;
			success: true;
			data: {
				providers: ProviderInfo[];
				models: ModelInfo[];
				discoveryStates: [];
				refreshPending: boolean;
				generation: number;
			};
		}>();
		const tab2ModelStore = createModelStore(() => slowTab2Catalog.promise);
		const tab2SessionStore = createSessionStoreForTest("/work/shared");
		const runtime2: SessionRuntime = {
			tabId: "tab-2",
			command: async cmd => {
				if (cmd.type === "get_model_picker") {
					return getModelPickerMock(cmd.query, cmd.limit);
				}
				return { type: "response", command: cmd.type, success: true, data: {} };
			},
			stores: new Map<SessionRuntime["stores"] extends Map<infer K, unknown> ? K : never, never>([
				["model", tab2ModelStore as never],
				["session", tab2SessionStore as never],
			]),
		};

		getModelPickerMock.mockClear();
		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionRuntimeProvider runtime={runtime2}>
						<ModelPicker />
					</SessionRuntimeProvider>
				</I18nProvider>,
			);
		});

		// 0ms paint in Tab 2 before slowTab2Catalog resolves!
		expect(document.body.textContent).not.toContain("Loading models");
		expect(document.body.textContent).toContain("Anthropic");

		// Now Tab 2's own catalog refresh settles and bumps catalogGeneration 0 -> 1:
		// load() must NOT trigger a second duplicate get_model_picker("", 1000)!
		await act(async () => {
			slowTab2Catalog.resolve({
				type: "response",
				command: "get_providers",
				success: true,
				data: {
					providers: PROVIDERS,
					models: MODELS,
					discoveryStates: [],
					refreshPending: false,
					generation: 1,
				},
			});
			await vi.advanceTimersByTimeAsync(20);
		});

		const browseCalls = getModelPickerMock.mock.calls.filter(call => call[0] === "");
		expect(browseCalls).toHaveLength(1);

		// External model_catalog_update push (generation 3) DOES trigger refreshPickerMetadata.
		await act(async () => {
			tab2ModelStore.getState().applyCatalogUpdate({
				type: "model_catalog_update",
				models: MODELS,
				providers: PROVIDERS,
				discoveryStates: [],
				refreshPending: false,
				generation: 3,
			});
			await vi.advanceTimersByTimeAsync(20);
		});
		const browseCallsAfterPush = getModelPickerMock.mock.calls.filter(call => call[0] === "");
		expect(browseCallsAfterPush).toHaveLength(2);
	});

	it("renders model preset chips when session modelPresets are populated and applies a preset on click", async () => {
		useSessionStore.setState({
			status: "ready",
			contextUsage: null,
			collab: null,
			modelPresets: { names: ["coding", "fast"], active: "coding" },
		});
		await mountPicker();

		const bar = document.body.querySelector("[data-model-presets-bar]");
		expect(bar).not.toBeNull();
		expect(bar?.textContent).toContain("Model presets");

		const codingChip = document.body.querySelector('button[data-model-preset="coding"]') as HTMLButtonElement | null;
		const fastChip = document.body.querySelector('button[data-model-preset="fast"]') as HTMLButtonElement | null;
		expect(codingChip?.getAttribute("aria-pressed")).toBe("true");
		expect(fastChip?.getAttribute("aria-pressed")).toBe("false");

		await act(async () => {
			reactProps(fastChip).onClick?.({});
		});

		expect(applyModelPresetMock).toHaveBeenCalledWith("fast");
		expect(useSessionStore.getState().modelPresets?.active).toBe("fast");
		expect(useUiStore.getState().modelPickerOpen).toBe(false);
	});

	it("omits model preset chips when empty and disables them for collab guests", async () => {
		useSessionStore.setState({
			status: "ready",
			contextUsage: null,
			collab: null,
			modelPresets: { names: [], active: null },
		});
		await mountPicker();
		expect(document.body.querySelector("[data-model-presets-bar]")).toBeNull();

		await act(async () => {
			useSessionStore.setState({
				collab: { role: "guest", readOnly: false, participants: [] },
				modelPresets: { names: ["coding"], active: "coding" },
			});
		});
		const guestChip = document.body.querySelector('button[data-model-preset="coding"]') as HTMLButtonElement | null;
		expect(guestChip).not.toBeNull();
		expect(guestChip?.disabled).toBe(true);
	});
});

function createSessionStoreForTest(cwd: string) {
	const state = {
		...useSessionStore.getState(),
		cwd,
		status: "ready" as const,
		contextUsage: null,
		collab: null,
	};
	return {
		getState: () => state,
		getInitialState: () => state,
		setState: () => {},
		subscribe: () => () => {},
	};
}
