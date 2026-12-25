import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToolsHubStore } from "./tools-hub";

const globals = globalThis as Record<string, unknown>;
let previousWindow: unknown;

beforeEach(() => {
	previousWindow = globals.window;
	useToolsHubStore.getState().reset();
});

afterEach(() => {
	useToolsHubStore.getState().reset();
	if (previousWindow === undefined) delete globals.window;
	else globals.window = previousWindow;
});

describe("useToolsHubStore hydration", () => {
	it("deduplicates concurrent hydrate calls and preserves user mutations made mid-hydrate", async () => {
		const deferred = Promise.withResolvers<{ pinnedIds: string[]; recentIds: string[] }>();
		const get = vi.fn(() => deferred.promise);
		const set = vi.fn(async () => {});
		globals.window = { omp: { prefs: { get, set } } };

		const first = useToolsHubStore.getState().hydrate();
		const second = useToolsHubStore.getState().hydrate();
		expect(get).toHaveBeenCalledTimes(1);

		// User mutates pin & recent while disk hydration is still pending.
		await useToolsHubStore.getState().togglePin("debug");
		useToolsHubStore.getState().recordOpen("logs");

		deferred.resolve({ pinnedIds: ["providers"], recentIds: ["stats"] });
		await Promise.all([first, second]);

		const state = useToolsHubStore.getState();
		expect(state.hydrated).toBe(true);
		expect(state.pinnedIds).toEqual(["debug", "providers"]);
		expect(state.recentIds).toEqual(["logs", "stats"]);
	});
});
