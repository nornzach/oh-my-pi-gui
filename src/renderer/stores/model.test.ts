import { afterEach, describe, expect, it } from "vitest";
import type { RpcResponse } from "../../shared/rpc-types";
import { clearWorkspaceModelCatalogCache, createModelStore } from "./model";

afterEach(() => {
	clearWorkspaceModelCatalogCache();
});

describe("model store async race guards", () => {
	it("ignores stale setModelSpeed response when a newer speed change already settled", async () => {
		const slow = Promise.withResolvers<RpcResponse>();
		const fast = Promise.withResolvers<RpcResponse>();
		let call = 0;
		const store = createModelStore(async () => (++call === 1 ? slow.promise : fast.promise));
		store.setState({
			model: { provider: "anthropic", id: "claude-sonnet", name: "Sonnet" },
			fastModeEnabled: false,
			fastModeActive: false,
		});

		const first = store.getState().setModelSpeed("fast");
		const second = store.getState().setModelSpeed("standard");

		fast.resolve({
			type: "response",
			command: "set_fast_mode",
			success: true,
			data: { enabled: false, active: false, ultrafast: false },
		});
		await second;
		expect(store.getState().fastModeEnabled).toBe(false);

		slow.resolve({
			type: "response",
			command: "set_fast_mode",
			success: true,
			data: { enabled: true, active: true, ultrafast: false },
		});
		await first;
		expect(store.getState().fastModeEnabled).toBe(false);
	});

	it("drops an in-flight catalog refresh that started before reset()", async () => {
		const deferred = Promise.withResolvers<RpcResponse>();
		const store = createModelStore(async () => deferred.promise);

		const pending = store.getState().refreshProviders(true);
		store.getState().reset();

		deferred.resolve({
			type: "response",
			command: "get_providers",
			success: true,
			data: {
				providers: [{ id: "stale", name: "Stale", authenticated: true, loginAvailable: false, modelCount: 1 }],
				models: [{ provider: "stale", id: "m1", name: "M1" }],
				discoveryStates: [],
				refreshPending: false,
				generation: 5,
			},
		});
		await pending;
		expect(store.getState().providers).toEqual([]);
		expect(store.getState().availableModels).toEqual([]);
	});

	it("seeds a new tab store in the same cwd with 0ms cached models/providers at catalogGeneration 0 and isolates other cwds", async () => {
		const modelsA = [{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" }];
		const providersA = [
			{ id: "anthropic", name: "Anthropic", authenticated: true, loginAvailable: true, modelCount: 1 },
		];
		const tab1 = createModelStore(async () => ({
			type: "response",
			command: "get_providers",
			success: true,
			data: {
				providers: providersA,
				models: modelsA,
				discoveryStates: [],
				refreshPending: false,
				generation: 2,
			},
		}));
		tab1.getState().bindWorkspaceCwd("/work/proj-a");
		await tab1.getState().refreshProviders(false);

		// A brand-new tab in the same workspace `/work/proj-a` seeds immediately at generation 0.
		const freshModelsA = [...modelsA, { provider: "openai", id: "gpt-5.4", name: "GPT 5.4" }];
		const tab2 = createModelStore(async () => ({
			type: "response",
			command: "get_available_models",
			success: true,
			data: {
				models: freshModelsA,
				discoveryStates: [],
				refreshPending: false,
				generation: 1,
			},
		}));
		tab2.getState().bindWorkspaceCwd("/work/proj-a");
		expect(tab2.getState().availableModels).toEqual(modelsA);
		expect(tab2.getState().providers).toEqual(providersA);
		expect(tab2.getState().catalogGeneration).toBe(0);

		// Because catalogGeneration is 0, tab2's own sidecar generation 1 immediately supersedes the seed.
		await tab2.getState().refreshAvailableModels(false);
		expect(tab2.getState().availableModels).toEqual(freshModelsA);
		expect(tab2.getState().catalogGeneration).toBe(1);

		// A tab in a different workspace `/work/proj-b` never inherits `/work/proj-a`'s catalog.
		const tabOther = createModelStore();
		tabOther.getState().bindWorkspaceCwd("/work/proj-b");
		expect(tabOther.getState().availableModels).toEqual([]);
		expect(tabOther.getState().providers).toEqual([]);
	});
});
