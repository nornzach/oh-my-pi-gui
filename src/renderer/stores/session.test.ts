import { afterEach, describe, expect, it } from "vitest";
import type { RpcSessionState } from "../../shared/rpc-types";
import { createSessionStore } from "./session";

function state(overrides: Partial<RpcSessionState> = {}): RpcSessionState {
	return {
		sessionId: "s1",
		cwd: "/work",
		thinkingLevel: undefined,
		isStreaming: false,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		interruptMode: "immediate",
		fastModeEnabled: false,
		fastModeActive: false,
		tokensPerSecond: null,
		autoCompactionEnabled: true,
		autoRetryEnabled: true,
		messageCount: 0,
		queuedMessageCount: 0,
		todoPhases: [],
		planModeEnabled: false,
		agentsPaused: false,
		...overrides,
	};
}

describe("session store hydration for compactionBoundaries and modelPresets", () => {
	const store = createSessionStore();

	afterEach(() => {
		store.getState().reset();
	});

	it("defaults compactionBoundaries and modelPresets to null", () => {
		expect(store.getState().compactionBoundaries).toBeNull();
		expect(store.getState().modelPresets).toBeNull();
	});

	it("hydrates both fields and preserves them when undefined on same-session updates", () => {
		const wireNames = ["fast", "deep"];
		store.getState().setFromState(
			state({
				compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
				modelPresets: { names: wireNames, active: "fast" },
			}),
		);
		wireNames.push("mutated");

		expect(store.getState().compactionBoundaries).toEqual({
			thresholdPercent: 85,
			speculationPercent: 75,
		});
		expect(store.getState().modelPresets).toEqual({
			names: ["fast", "deep"],
			active: "fast",
		});

		// Same-session snapshot omitting both fields preserves the hydrated values.
		store.getState().setFromState(state({ messageCount: 2 }));
		expect(store.getState().compactionBoundaries).toEqual({
			thresholdPercent: 85,
			speculationPercent: 75,
		});
		expect(store.getState().modelPresets).toEqual({
			names: ["fast", "deep"],
			active: "fast",
		});
	});

	it("clears compactionBoundaries when explicitly null, on session switch, and on reset", () => {
		store.getState().setFromState(
			state({
				compactionBoundaries: { thresholdPercent: 80, speculationPercent: null },
				modelPresets: { names: ["coding"], active: "coding" },
			}),
		);

		// Explicit null clears compactionBoundaries without touching modelPresets.
		store.getState().setFromState(state({ compactionBoundaries: null }));
		expect(store.getState().compactionBoundaries).toBeNull();
		expect(store.getState().modelPresets).toEqual({ names: ["coding"], active: "coding" });

		// Switching sessions clears fields omitted by the new session snapshot.
		store.getState().setFromState(
			state({
				sessionId: "s1",
				compactionBoundaries: { thresholdPercent: 90, speculationPercent: 80 },
				modelPresets: { names: ["coding"], active: "coding" },
			}),
		);
		store.getState().setFromState(state({ sessionId: "s2" }));
		expect(store.getState().compactionBoundaries).toBeNull();
		expect(store.getState().modelPresets).toBeNull();

		// Explicit reset clears hydrated fields.
		store.getState().setFromState(
			state({
				sessionId: "s2",
				compactionBoundaries: { thresholdPercent: 85, speculationPercent: 70 },
				modelPresets: { names: ["a"], active: null },
			}),
		);
		store.getState().reset();
		expect(store.getState().compactionBoundaries).toBeNull();
		expect(store.getState().modelPresets).toBeNull();
	});
});
