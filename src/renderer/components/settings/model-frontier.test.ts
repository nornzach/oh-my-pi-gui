import { describe, expect, it } from "vitest";
import { blendedModelPrice, buildFrontierData, type FrontierRowInput } from "./model-frontier";

function row(id: string, costIn: number | null, costOut: number | null, intelligence: number | null): FrontierRowInput {
	return {
		key: `prov/${id}`,
		provider: "prov",
		providerName: "Provider",
		id,
		name: id,
		costIn,
		costOut,
		intelligence,
		tps: 50,
		hasRole: false,
		isCurrent: false,
	};
}

describe("model-frontier", () => {
	it("computes 3:1 blended price and rejects missing or zero prices", () => {
		expect(blendedModelPrice(4, 16)).toBe(7);
		expect(blendedModelPrice(0, 0)).toBeNull();
		expect(blendedModelPrice(null, 10)).toBeNull();
	});

	it("computes the upper-left Pareto frontier and counts omitted rows", () => {
		const data = buildFrontierData([
			row("cheap-smart", 1, 1, 60),
			row("mid-dominated", 4, 4, 55), // pricier AND dumber than cheap-smart
			row("mid-better", 4, 4, 80),
			row("expensive-same", 10, 10, 80), // pricier with equal score -> dominated
			row("flagship", 12, 12, 95),
			row("unscored", 2, 2, null),
			row("free", 0, 0, 70),
		]);

		expect(data.omittedCount).toBe(2);
		expect(data.points.map(p => p.id)).toEqual([
			"cheap-smart",
			"mid-better",
			"mid-dominated",
			"expensive-same",
			"flagship",
		]);
		expect(data.frontier.map(p => p.id)).toEqual(["cheap-smart", "mid-better", "flagship"]);
	});
});
