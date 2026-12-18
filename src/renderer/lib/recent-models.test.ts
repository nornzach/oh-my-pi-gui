import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelInfo, RpcModelPickerRow } from "../../shared/rpc-types";
import {
	extractPickerRecentRows,
	hasExplicitDefaultRole,
	loadRecentModels,
	MAX_RECENT_MODELS,
	rememberRecentModel,
	resolveRecentModels,
} from "./recent-models";

const storage = new Map<string, string>();
const globals = globalThis as Record<string, unknown>;
let previousStorage: unknown;

function model(provider: string, id: string, name?: string): ModelInfo {
	return { provider, id, name: name ?? id };
}

beforeEach(() => {
	previousStorage = globals.localStorage;
	storage.clear();
	globals.localStorage = {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => void storage.set(key, value),
	};
});

afterEach(() => {
	globals.localStorage = previousStorage;
});

describe("recent-models", () => {
	it("persists, deduplicates, and caps recent models in localStorage", () => {
		for (let i = 0; i < MAX_RECENT_MODELS + 3; i++) {
			rememberRecentModel("openai", `m-${i}`);
		}
		const saved = loadRecentModels();
		expect(saved).toHaveLength(MAX_RECENT_MODELS);
		expect(saved[0]).toEqual({ provider: "openai", id: `m-${MAX_RECENT_MODELS + 2}` });

		// Re-picking an existing entry promotes it to the top without duplicating.
		rememberRecentModel("openai", `m-${MAX_RECENT_MODELS}`);
		const promoted = loadRecentModels();
		expect(promoted[0]).toEqual({ provider: "openai", id: `m-${MAX_RECENT_MODELS}` });
		expect(promoted.filter(item => item.id === `m-${MAX_RECENT_MODELS}`)).toHaveLength(1);
	});

	it("prefers Core get_model_picker recent rows, preserves role chips, and drops unavailable models", () => {
		const catalog = [model("anthropic", "claude-opus-4-6", "Claude Opus"), model("openai", "gpt-5.4", "GPT 5.4")];
		const pickerRows: RpcModelPickerRow[] = [
			{
				provider: "anthropic",
				id: "claude-opus-4-6",
				name: "Claude Opus",
				roles: [{ role: "default", label: "default" }],
			},
			{ provider: "missing", id: "gone", name: "Gone" },
			{ provider: "openai", id: "gpt-5.4", name: "GPT 5.4" },
		];

		const resolved = resolveRecentModels(catalog, pickerRows, [{ provider: "openai", id: "gpt-5.4" }]);
		expect(resolved.map(entry => `${entry.model.provider}/${entry.model.id}`)).toEqual([
			"anthropic/claude-opus-4-6",
			"openai/gpt-5.4",
		]);
		expect(resolved[0]?.roles).toEqual([{ role: "default", label: "default" }]);
	});

	it("falls back to localStorage recent refs when Core get_model_picker is unavailable", () => {
		const catalog = [model("anthropic", "claude-opus-4-6", "Claude Opus"), model("openai", "gpt-5.4", "GPT 5.4")];
		const resolved = resolveRecentModels(catalog, null, [
			{ provider: "openai", id: "gpt-5.4" },
			{ provider: "removed", id: "old" },
		]);
		expect(resolved.map(entry => entry.model.id)).toEqual(["gpt-5.4"]);
	});

	it("detects explicit vs auto-selected default role", () => {
		expect(hasExplicitDefaultRole([{ role: "default", label: "default" }])).toBe(true);
		expect(hasExplicitDefaultRole([{ role: "default", label: "default", auto: true }])).toBe(false);
		expect(hasExplicitDefaultRole([{ role: "plan", label: "plan" }])).toBe(false);
		expect(hasExplicitDefaultRole(undefined)).toBe(false);
	});

	it("handles Core recentBlockLength returning recent: 0 when all catalog models are recent or role-held", () => {
		const allRecent = {
			rows: [
				{
					provider: "ollama",
					id: "qwen3",
					name: "Qwen 3",
					roles: [{ role: "default", label: "default" }],
				},
				{ provider: "ollama", id: "llama3", name: "Llama 3" },
			],
			recent: 0,
			total: 2,
		};
		expect(extractPickerRecentRows(allRecent).map(r => r.id)).toEqual(["qwen3", "llama3"]);

		// Genuinely no recent models and no roles → empty list.
		const noneRecent = {
			rows: [
				{ provider: "ollama", id: "qwen3", name: "Qwen 3" },
				{ provider: "ollama", id: "llama3", name: "Llama 3" },
			],
			recent: 0,
			total: 2,
		};
		expect(extractPickerRecentRows(noneRecent)).toEqual([]);
	});
});
