import { describe, expect, it } from "vitest";
import type { RpcResponse } from "../../shared/rpc-types";
import { createModelStore } from "./model";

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
});
