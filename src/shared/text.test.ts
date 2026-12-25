import { describe, expect, it } from "vitest";
import { DEFAULT_TASK_DEPTH, RESEARCH_ROUNDS, storedDepth } from "./task-depth";
import { truncateMiddle } from "./text";

describe("truncateMiddle", () => {
	it("handles tiny max widths without returning the full string via slice(-0)", () => {
		expect(truncateMiddle("abcdefghij", 0)).toBe("");
		expect(truncateMiddle("abcdefghij", -3)).toBe("");
		expect(truncateMiddle("abcdefghij", 1)).toBe("…");
		expect(truncateMiddle("abcdefghij", 2)).toBe("a…");
		expect(truncateMiddle("abcdefghij", 3)).toBe("a…j");
		expect(truncateMiddle("ab", 2)).toBe("ab");
	});
});

describe("storedDepth", () => {
	it("falls back to default rounds when stored rounds is NaN or non-finite", () => {
		expect(storedDepth({ kind: "research", rounds: Number.NaN })).toEqual({
			kind: "research",
			rounds: RESEARCH_ROUNDS.default,
		});
		expect(storedDepth({ kind: "research", rounds: Number.POSITIVE_INFINITY })).toEqual({
			kind: "research",
			rounds: RESEARCH_ROUNDS.default,
		});
		expect(storedDepth({ kind: "unknown" })).toEqual(DEFAULT_TASK_DEPTH);
	});
});
