import { describe, expect, it } from "vitest";
import { computeSmoothStreamStep } from "./use-throttled-text";

describe("computeSmoothStreamStep", () => {
	it("releases small deltas immediately without drag", () => {
		expect(computeSmoothStreamStep(1)).toBe(1);
		expect(computeSmoothStreamStep(3)).toBe(3);
	});

	it("smoothly paces medium bursts across multiple frames", () => {
		expect(computeSmoothStreamStep(10)).toBe(4);
		expect(computeSmoothStreamStep(40)).toBe(12);
	});

	it("accelerates smoothly on large bursts so long outputs never lag behind", () => {
		const large = computeSmoothStreamStep(400);
		expect(large).toBeGreaterThan(150);
		expect(large).toBeLessThan(400);
	});
});
