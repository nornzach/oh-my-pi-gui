import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ModelInfo, ProviderInfo, RpcModelPickerResult } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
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
	useSessionStore.setState({ status: "ready", contextUsage: null, collab: null });
	useUiStore.setState({ modelPickerOpen: true });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ modelPickerOpen: false });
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
});
