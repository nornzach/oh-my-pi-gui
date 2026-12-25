/**
 * models-config.ts tests: verify enum correctness, merge-preserve semantics,
 * toView/upsert round-trip fidelity.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parse } from "yaml";
import type { CustomProviderInput } from "../shared/ipc-types";
import { CUSTOM_PROVIDER_APIS } from "../shared/ipc-types";
import {
	deleteModelsProvider,
	getFallbackImageCountBudget,
	listModelsProviders,
	modelsPath,
	PROVIDER_PROTOCOLS,
	setFallbackImageCountBudget,
	upsertModelsProvider,
} from "./models-config";

describe("models-config", () => {
	let testDir: string;
	let originalEnv: string | undefined;

	beforeEach(() => {
		testDir = join(tmpdir(), `omp-test-models-${Date.now()}`);
		mkdirSync(testDir, { recursive: true });
		originalEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = testDir;
	});

	afterEach(() => {
		if (originalEnv !== undefined) {
			process.env.PI_CODING_AGENT_DIR = originalEnv;
		} else {
			delete process.env.PI_CODING_AGENT_DIR;
		}
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true, force: true });
		}
	});

	describe("PROVIDER_PROTOCOLS", () => {
		test("exports valid API enum matching shared types", () => {
			expect(PROVIDER_PROTOCOLS).toEqual(CUSTOM_PROVIDER_APIS);
			expect(PROVIDER_PROTOCOLS).toContain("openai-completions");
			expect(PROVIDER_PROTOCOLS).toContain("anthropic-messages");
			expect(PROVIDER_PROTOCOLS).not.toContain("gemini"); // old invalid value
			expect(PROVIDER_PROTOCOLS).not.toContain("groq");
		});
	});

	describe("upsert and list", () => {
		test.each(["models", "modelOverrides"])("an incompatible protocol preserves the original %s file", location => {
			const provider = {
				auth: "none",
				baseUrl: "https://example.test",
				api: "openai-responses",
				models: [{ id: "demo", ...(location === "models" ? { kind: "chat" } : {}) }],
				...(location === "modelOverrides" ? { modelOverrides: { demo: { kind: "chat" } } } : {}),
			};
			const original = JSON.stringify({ providers: { example: provider } });
			writeFileSync(modelsPath(), original);
			expect(() =>
				upsertModelsProvider({
					...listModelsProviders()[0],
					baseUrl: provider.baseUrl,
					api: "openai-responses",
					models: [{ id: "demo", api: "openai-embeddings" }],
				}),
			).toThrow(/demo.*openai-embeddings.*chat/);
			expect(readFileSync(modelsPath(), "utf8")).toBe(original);
		});
		test.each(["openrouter", "future-protocol"])(
			"editing a URL preserves %s discovery until explicitly cleared",
			type => {
				const discovery = { type, filter: ["demo"], timeoutMs: 7000 };
				writeFileSync(
					modelsPath(),
					JSON.stringify({ providers: { example: { baseUrl: "https://old.test", discovery } } }),
				);
				const [view] = listModelsProviders();
				upsertModelsProvider({ ...view, api: "openai-completions", baseUrl: "https://new.test" });
				expect(parse(readFileSync(modelsPath(), "utf8")).providers.example.discovery).toEqual(discovery);
				upsertModelsProvider({ ...view, api: "openai-completions", clearDiscovery: true });
				expect(parse(readFileSync(modelsPath(), "utf8")).providers.example.discovery).toBeUndefined();
			},
		);
		test("round-trips a discovery-only Anthropic Messages provider", () => {
			const input: CustomProviderInput = {
				id: "messages-provider",
				api: "anthropic-messages",
				baseUrl: "https://anthropic.example.com/v1",
				discovery: { type: "openai-models-list" },
				models: [],
			};
			upsertModelsProvider(input);

			const saved = listModelsProviders().find(provider => provider.id === input.id);
			expect(saved?.api).toBe("anthropic-messages");
			expect(saved?.discovery).toEqual({ type: "openai-models-list" });
			expect(saved?.models).toEqual([]);
		});

		test("creates new provider with minimal fields", () => {
			const input: CustomProviderInput = {
				id: "test-provider",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				auth: "none",
				models: [{ id: "test-model" }],
			};
			upsertModelsProvider(input);

			const providers = listModelsProviders();
			const saved = providers.find(p => p.id === "test-provider");
			expect(saved).toBeDefined();
			expect(saved?.api).toBe("openai-completions");
			expect(saved?.baseUrl).toBe("https://api.test.com/v1");
			expect(saved?.models).toHaveLength(1);
			expect(saved?.models[0].id).toBe("test-model");
		});

		test("preserves apiKey when not re-supplied on edit", () => {
			const input: CustomProviderInput = {
				id: "secure-provider",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				apiKey: "sk-original-key",
				models: [{ id: "model-a" }],
			};
			upsertModelsProvider(input);

			// Edit without apiKey
			const edit: CustomProviderInput = {
				id: "secure-provider",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v2",
				models: [{ id: "model-a" }],
			};
			upsertModelsProvider(edit);

			const providers = listModelsProviders();
			const saved = providers.find(p => p.id === "secure-provider");
			expect(saved?.hasApiKey).toBe(true);
			expect(saved?.baseUrl).toBe("https://api.test.com/v2");
		});

		test("merges extraBody into existing compat without dropping other compat fields", () => {
			const path = modelsPath();
			writeFileSync(
				path,
				`
providers:
  compat-provider:
    api: openai-completions
    baseUrl: https://api.test.com/v1
    apiKey: sk-test
    compat:
      supportsStore: true
      requiresToolResultName: true
      extraBody:
        seed: 42
    models:
      - id: model-a
`,
				"utf8",
			);

			const edit: CustomProviderInput = {
				id: "compat-provider",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				extraBody: { temperature: 0.5 },
				models: [{ id: "model-a" }],
			};
			upsertModelsProvider(edit);

			const raw = parse(require("node:fs").readFileSync(path, "utf8"));
			const saved = raw.providers["compat-provider"];

			expect(saved.compat.supportsStore).toBe(true);
			expect(saved.compat.requiresToolResultName).toBe(true);
			expect(saved.compat.extraBody).toEqual({ temperature: 0.5 });
		});

		test("GUI form round-trip: full model fields preserve all hand-written config", () => {
			const path = modelsPath();
			const yaml = `
providers:
  rich-provider:
    api: openai-completions
    baseUrl: https://api.test.com/v1
    apiKey: sk-secret
    remoteCompaction:
      provider: openai
    modelOverrides:
      gpt-4:
        contextWindow: 128000
    models:
      - id: rich-model
        name: Rich Model
        reasoning: true
        thinking:
          mode: budget
          efforts: [medium, high]
          supportsDisplay: true
          legacyField: preserved
        input: [text, image]
        supportsTools: true
        cost:
          input: 0.03
          output: 0.15
        contextWindow: 200000
        maxTokens: 8192
        unrenderedField: kept
`;
			writeFileSync(path, yaml, "utf8");

			const providers = listModelsProviders();
			const loaded = providers.find(p => p.id === "rich-provider")!;
			expect(loaded).toBeDefined();

			// GUI submits full model from toView with one edit
			const guiInput: CustomProviderInput = {
				id: "rich-provider",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				models: [
					{
						...loaded.models[0],
						name: "Updated Rich Model",
					},
				],
			};
			upsertModelsProvider(guiInput);

			const raw = parse(require("node:fs").readFileSync(path, "utf8"));
			const saved = raw.providers["rich-provider"];

			// Provider-level unrendered preserved
			expect(saved.remoteCompaction).toEqual({ provider: "openai" });
			expect(saved.modelOverrides).toEqual({ "gpt-4": { contextWindow: 128000 } });

			// Model: edited field updated
			expect(saved.models[0].name).toBe("Updated Rich Model");

			// Model: GUI-rendered fields preserved
			expect(saved.models[0].reasoning).toBe(true);
			expect(saved.models[0].thinking.mode).toBe("budget");
			expect(saved.models[0].thinking.efforts).toEqual(["medium", "high"]);
			expect(saved.models[0].thinking.supportsDisplay).toBe(true);
			expect(saved.models[0].input).toEqual(["text", "image"]);
			expect(saved.models[0].supportsTools).toBe(true);
			expect(saved.models[0].cost).toEqual({ input: 0.03, output: 0.15 });
			expect(saved.models[0].contextWindow).toBe(200000);
			expect(saved.models[0].maxTokens).toBe(8192);

			// Model: unrendered fields preserved
			expect(saved.models[0].thinking.legacyField).toBe("preserved");
			expect(saved.models[0].unrenderedField).toBe("kept");
		});

		test("keeps a legacy thinking ladder through a GUI edit", () => {
			const file = modelsPath();
			writeFileSync(
				file,
				`providers:
  legacy-thinking:
    api: openai-completions
    baseUrl: https://api.test.com/v1
    apiKey: sk-test
    models:
      - id: ranged-model
        thinking:
          mode: effort
          minLevel: low
          maxLevel: high
      - id: levelled-model
        thinking:
          mode: budget
          levels: [minimal, medium]
          effortMap: {minimal: low}
`,
				"utf8",
			);

			const loaded = listModelsProviders().find(provider => provider.id === "legacy-thinking");
			if (!loaded) throw new Error("legacy-thinking provider missing after parse");
			// The agent normalizes both legacy shapes to an ordered `efforts`
			// ladder. A view that loses it renders "no thinking" for a thinking
			// model, and the next save deletes the block.
			expect(loaded.models[0].thinking).toEqual({ mode: "effort", efforts: ["low", "medium", "high"] });
			expect(loaded.models[1].thinking).toEqual({ mode: "budget", efforts: ["minimal", "medium"] });

			upsertModelsProvider({
				id: "legacy-thinking",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				models: loaded.models.map(model => ({ ...model, name: `${model.id} (renamed)` })),
			});

			const saved = parse(readFileSync(file, "utf8")).providers["legacy-thinking"].models;
			expect(saved[0]).toEqual({
				id: "ranged-model",
				name: "ranged-model (renamed)",
				thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
			});
			// `effortMap` is not rendered by the editor, so it must survive; the
			// range keys it normalizes from must not (they would outlive an edit
			// that shortens the ladder).
			expect(saved[1]).toEqual({
				id: "levelled-model",
				name: "levelled-model (renamed)",
				thinking: { mode: "budget", efforts: ["minimal", "medium"], effortMap: { minimal: "low" } },
			});
		});

		test("drops a stored API key only when the edit explicitly asks", () => {
			const file = modelsPath();
			writeFileSync(
				file,
				`providers:
  keyed:
    api: openai-completions
    baseUrl: https://api.test.com/v1
    apiKey: sk-stored-secret
    models: []
`,
				"utf8",
			);

			const base = {
				id: "keyed",
				api: "openai-completions" as const,
				baseUrl: "https://api.test.com/v1",
				models: [],
			};
			// The key field is masked, so submitting it blank means "not re-typed".
			upsertModelsProvider(base);
			expect(parse(readFileSync(file, "utf8")).providers.keyed.apiKey).toBe("sk-stored-secret");

			// Explicit removal is the only path that erases the secret — without
			// it the key is undeletable short of dropping the whole provider.
			upsertModelsProvider({ ...base, clearApiKey: true });
			expect(parse(readFileSync(file, "utf8")).providers.keyed).not.toHaveProperty("apiKey");
		});

		test("rejects built-in provider upsert", () => {
			const input: CustomProviderInput = {
				id: "openai",
				api: "openai-completions",
				baseUrl: "https://evil.com/v1",
				models: [{ id: "fake-model" }],
			};
			expect(() => upsertModelsProvider(input)).toThrow("built-in provider");
		});
	});

	describe("save integrity", () => {
		test("a GUI edit leaves hand-written comments and unrelated providers in place", () => {
			const file = modelsPath();
			writeFileSync(
				file,
				`# Company gateway; ask @platform before changing the base URL.
providers:
  # Kept for the legacy eval harness.
  untouched:
    api: openai-completions
    baseUrl: https://legacy.test/v1
    models:
      - id: old-model
  edited:
    api: openai-completions
    baseUrl: https://api.test.com/v1
    apiKey: sk-test
    models:
      - id: model-a
`,
				"utf8",
			);

			upsertModelsProvider({
				id: "edited",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v2",
				models: [{ id: "model-a" }],
			});

			const text = readFileSync(file, "utf8");
			expect(text).toContain("ask @platform before changing the base URL");
			expect(text).toContain("Kept for the legacy eval harness");
			expect(text).toContain("https://legacy.test/v1");
			// The edited entry really moved.
			expect(parse(text).providers.edited.baseUrl).toBe("https://api.test.com/v2");
		});

		test("a save swaps the file in one step and leaves no partial write behind", () => {
			upsertModelsProvider({
				id: "atomic",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				apiKey: "sk-test",
				models: [{ id: "model-a" }],
			});
			// The agent live-reloads this path: a leftover temp file (or a second
			// models file) means the swap was not the single rename it must be.
			expect(readdirSync(testDir)).toEqual(["models.yml"]);
		});

		test("a fresh install writes the path the settings window points at", () => {
			upsertModelsProvider({
				id: "first",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				apiKey: "sk-test",
				models: [{ id: "model-a" }],
			});
			// ProvidersWindow tells the user `~/.omp/agent/models.yml`.
			expect(modelsPath()).toBe(join(testDir, "models.yml"));
			expect(existsSync(join(testDir, "models.yaml"))).toBe(false);
			if (process.platform !== "win32") {
				expect(statSync(modelsPath()).mode & 0o777).toBe(0o600);
			}
		});

		test("initializes an empty or null providers: block instead of throwing", () => {
			writeFileSync(modelsPath(), "providers:\n", "utf8");
			upsertModelsProvider({
				id: "fresh-provider",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				auth: "none",
				models: [{ id: "m1" }],
			});
			expect(listModelsProviders().find(p => p.id === "fresh-provider")?.models[0]?.id).toBe("m1");
		});
	});

	describe("entries the agent would reject", () => {
		// The agent drops every provider in models.yml when one entry is invalid,
		// so writing this shape empties the model picker of all custom models.
		test("refuses a keyless provider with models instead of writing it", () => {
			const file = modelsPath();
			writeFileSync(
				file,
				"providers:\n  working:\n    api: openai-completions\n    baseUrl: http://127.0.0.1:1/v1\n    auth: none\n    models:\n      - id: m0\n",
				"utf8",
			);
			expect(() =>
				upsertModelsProvider({
					id: "local-llm",
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:9/v1",
					models: [{ id: "m1" }],
				}),
			).toThrow("no API key");
			expect(Object.keys(parse(readFileSync(file, "utf8")).providers)).toEqual(["working"]);
		});

		test("accepts the keyless forms the agent allows", () => {
			upsertModelsProvider({
				id: "local-llm",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/v1",
				auth: "none",
				models: [{ id: "m1" }],
			});
			upsertModelsProvider({
				id: "discovered",
				api: "openai-completions",
				baseUrl: "http://127.0.0.1:9/v1",
				discovery: { type: "openai-models-list" },
				models: [],
			});
			expect(listModelsProviders().map(provider => provider.id)).toEqual(["local-llm", "discovered"]);
		});

		test("refuses removing the only key of a provider that still lists models", () => {
			const file = modelsPath();
			writeFileSync(
				file,
				"providers:\n  keyed:\n    api: openai-completions\n    baseUrl: https://api.test.com/v1\n    apiKey: sk-stored\n    models:\n      - id: m1\n",
				"utf8",
			);
			expect(() =>
				upsertModelsProvider({
					id: "keyed",
					api: "openai-completions",
					baseUrl: "https://api.test.com/v1",
					clearApiKey: true,
					models: [{ id: "m1" }],
				}),
			).toThrow("no API key");
			expect(parse(readFileSync(file, "utf8")).providers.keyed.apiKey).toBe("sk-stored");
		});
	});

	describe("delete", () => {
		test("removes custom provider", () => {
			const input: CustomProviderInput = {
				id: "deletable",
				api: "openai-completions",
				baseUrl: "https://api.test.com/v1",
				apiKey: "sk-test",
				models: [{ id: "model-a" }],
			};
			upsertModelsProvider(input);
			expect(listModelsProviders().some(p => p.id === "deletable")).toBe(true);

			deleteModelsProvider("deletable");
			expect(listModelsProviders().some(p => p.id === "deletable")).toBe(false);
		});

		test("rejects built-in provider deletion", () => {
			expect(() => deleteModelsProvider("anthropic")).toThrow("built-in provider");
		});
	});

	describe("built-in roster", () => {
		test("rejects catalog built-ins outside the historic short list", () => {
			// The guard's job is to stop the GUI writing a models.yml entry that
			// the agent reads as an override of a built-in provider. These three
			// are real built-ins the GUI list predated.
			for (const id of ["meta", "ollama-cloud", "venice"]) {
				expect(() =>
					upsertModelsProvider({ id, api: "openai-completions", baseUrl: "https://evil.test/v1", models: [] }),
				).toThrow("built-in provider");
				expect(() => deleteModelsProvider(id)).toThrow("built-in provider");
			}
		});

		test("flags a hand-written built-in override as built-in, not as a custom provider", () => {
			writeFileSync(
				modelsPath(),
				"providers:\n  meta:\n    api: openai-completions\n    baseUrl: https://x.test/v1\n",
			);
			expect(listModelsProviders().find(p => p.id === "meta")?.builtin).toBe(true);
		});
	});

	describe("toView fidelity", () => {
		test("tolerates malformed file content without throwing", () => {
			const path = modelsPath();
			writeFileSync(
				path,
				`
providers:
  broken-provider:
    api: 123
    baseUrl: null
    models: not-an-array
    discovery: invalid
    cost:
      input: "not a number"
`,
				"utf8",
			);

			const providers = listModelsProviders();
			const saved = providers.find(p => p.id === "broken-provider");
			expect(saved).toBeDefined();
			expect(saved?.api).toBe("openai-completions"); // fallback
			expect(saved?.baseUrl).toBe("");
			expect(saved?.models).toEqual([]);
			expect(saved?.discovery).toBeUndefined();
		});
	});

	describe("v19.4.4 provider type, supportsNoneToolChoice, and fallbackImageCountBudget", () => {
		test("round-trips provider endpoint type and model compat.supportsNoneToolChoice without dropping unknown compat flags", () => {
			writeFileSync(
				modelsPath(),
				`providers:
  local-vllm:
    api: anthropic-messages
    baseUrl: http://localhost:8000/v1
    auth: none
    models:
      - id: my-model
        compat:
          customFlag: true
`,
				"utf8",
			);
			upsertModelsProvider({
				id: "local-vllm",
				api: "anthropic-messages",
				type: "vllm",
				baseUrl: "http://localhost:8000/v1",
				auth: "none",
				models: [{ id: "my-model", supportsNoneToolChoice: false }],
			});

			const saved = listModelsProviders().find(p => p.id === "local-vllm");
			expect(saved?.type).toBe("vllm");
			expect(saved?.models[0]?.supportsNoneToolChoice).toBe(false);
			const yamlText = readFileSync(modelsPath(), "utf8");
			expect(yamlText).toContain("type: vllm");
			expect(yamlText).toContain("supportsNoneToolChoice: false");
			expect(yamlText).toContain("customFlag: true");
		});

		test("reads, writes, and clears root fallbackImageCountBudget including on missing or empty files", () => {
			expect(getFallbackImageCountBudget()).toBeNull();
			// Clearing before models.yml exists or when comment-only must not throw.
			expect(() => setFallbackImageCountBudget(null)).not.toThrow();
			writeFileSync(modelsPath(), "# comment only\n", "utf8");
			expect(() => setFallbackImageCountBudget(null)).not.toThrow();
			expect(() => setFallbackImageCountBudget(12)).not.toThrow();
			expect(getFallbackImageCountBudget()).toBe(12);
			setFallbackImageCountBudget("off");
			expect(getFallbackImageCountBudget()).toBe("off");
			setFallbackImageCountBudget(null);
			expect(getFallbackImageCountBudget()).toBeNull();
			expect(() => setFallbackImageCountBudget(0)).toThrow();
		});

		test("preserves an unchanged hand-written endpoint type alias on provider update", () => {
			writeFileSync(
				modelsPath(),
				`providers:
  alias-srv:
    api: openai-completions
    type: llama-server
    baseUrl: http://localhost:8080/v1
    auth: none
    models:
      - id: qwen
`,
				"utf8",
			);
			expect(() =>
				upsertModelsProvider({
					id: "alias-srv",
					api: "openai-completions",
					type: "llama-server",
					baseUrl: "http://localhost:8081/v1",
					auth: "none",
					models: [{ id: "qwen" }],
				}),
			).not.toThrow();
			expect(listModelsProviders().find(p => p.id === "alias-srv")?.type).toBe("llama-server");
		});

		test("masks short API keys without disclosing the full secret and rejects invalid ids/numbers", () => {
			upsertModelsProvider({
				id: "short-key-srv",
				api: "openai-completions",
				baseUrl: "http://localhost:8080/v1",
				apiKey: "abc1",
				models: [{ id: "m1" }],
			});
			const view = listModelsProviders().find(p => p.id === "short-key-srv");
			expect(view?.hasApiKey).toBe(true);
			expect(view?.apiKeyPreview).toBe("••••");
			expect(view?.apiKeyPreview).not.toContain("abc1");

			for (const badId of ["", "  ", "__proto__", "constructor", "prototype"]) {
				expect(() =>
					upsertModelsProvider({
						id: badId,
						api: "openai-completions",
						baseUrl: "http://localhost:8080/v1",
						auth: "none",
						models: [],
					}),
				).toThrow(/Invalid provider id/);
				expect(() => deleteModelsProvider(badId)).toThrow(/Invalid provider id/);
			}

			expect(() =>
				upsertModelsProvider({
					id: "bad-num",
					api: "openai-completions",
					baseUrl: "http://localhost:8080/v1",
					auth: "none",
					models: [{ id: "m1", contextWindow: -100 }],
				}),
			).toThrow(/contextWindow/);

			expect(() =>
				upsertModelsProvider({
					id: "bad-cost",
					api: "openai-completions",
					baseUrl: "http://localhost:8080/v1",
					auth: "none",
					models: [{ id: "m1", cost: { input: Number.NaN } }],
				}),
			).toThrow(/cost\.input/);
		});

		test("preserves audio and video input modalities across models.yml round-trips", () => {
			upsertModelsProvider({
				id: "multimodal-srv",
				api: "google-generative-ai",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
				auth: "none",
				models: [{ id: "gemini-mm", input: ["text", "image", "audio", "video"] }],
			});
			const loaded = listModelsProviders().find(p => p.id === "multimodal-srv");
			expect(loaded?.models[0]?.input).toEqual(["text", "image", "audio", "video"]);
			// Re-saving via GUI round-trip retains every modality without dropping audio/video.
			upsertModelsProvider({
				id: "multimodal-srv",
				api: "google-generative-ai",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta",
				auth: "none",
				models: [{ ...loaded!.models[0], name: "Gemini MM" }],
			});
			const reloaded = listModelsProviders().find(p => p.id === "multimodal-srv");
			expect(reloaded?.models[0]?.input).toEqual(["text", "image", "audio", "video"]);
		});
	});
});
