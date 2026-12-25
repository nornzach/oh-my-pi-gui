import { describe, expect, it } from "vitest";
import { compact } from "./chart";

describe("chart compact formatter", () => {
	it("returns an em dash for NaN and infinite values", () => {
		expect(compact(Number.NaN)).toBe("—");
		expect(compact(Number.POSITIVE_INFINITY)).toBe("—");
		expect(compact(Number.NEGATIVE_INFINITY)).toBe("—");
	});

	it("formats finite numbers into compact suffixes", () => {
		expect(compact(0)).toBe("0");
		expect(compact(42.34)).toBe("42.3");
		expect(compact(1_250)).toBe("1.3k");
		expect(compact(3_400_000)).toBe("3.4M");
		expect(compact(2_500_000_000)).toBe("2.5B");
		expect(compact(-1_500)).toBe("-1.5k");
	});
});
