import { describe, expect, it } from "vitest";
import {
	enabledMagicKeywords,
	keywordPalette,
	MAGIC_KEYWORDS,
	magicKeywordRanges,
	maskNonProse,
} from "./magic-keywords";

const words = MAGIC_KEYWORDS.map(keyword => keyword.word);
const ranges = (text: string) => magicKeywordRanges(text, words).map(({ from, to, word }) => [from, to, word]);

describe("magic keyword prose matching", () => {
	it("glows standalone keywords, including next to sentence punctuation and quotes", () => {
		expect(ranges("ultrathink now")).toEqual([[0, 10, "ultrathink"]]);
		expect(ranges("just chillax.")).toEqual([[5, 12, "chillax"]]);
		expect(ranges('say "ultrathink" out loud')).toEqual([[5, 15, "ultrathink"]]);
		expect(ranges("ultrathink\nchillax")).toEqual([
			[0, 10, "ultrathink"],
			[11, 18, "chillax"],
		]);
	});

	it("keeps embedded, symbol-qualified, suffixed and called occurrences literal", () => {
		// Every occurrence in this draft is bound into code, a symbol or a suffix: nothing glows.
		expect(ranges("xultrathink ultrathink() foo::ultrathink /x/ultrathink ultrathink.md ultrathink-extra")).toEqual(
			[],
		);
		// A word after a call keeps its right boundary violated, and after `::` its left one.
		expect(ranges("ultrathink() then foo::ultrathink")).toEqual([]);
		expect(ranges("workflowzing")).toEqual([]);
		expect(ranges("Chillax and ULTRATHINK")).toEqual([]);
	});
});

describe("magic keyword non-prose masking", () => {
	it("never glows inside fenced code, inline code spans, or HTML/XML", () => {
		expect(ranges("```\nultrathink\n```")).toEqual([]);
		expect(ranges("run `ultrathink` later")).toEqual([]);
		expect(ranges("<div>ultrathink</div>")).toEqual([]);
		// An unclosed open tag masks only the tag itself: the keyword after it is prose (Core parity).
		expect(ranges("<p>ultrathink")).toEqual([[3, 13, "ultrathink"]]);
		expect(ranges("plain ultrathink stays")).toEqual([[6, 16, "ultrathink"]]);
	});

	it("keeps maskNonProse length-preserving with newlines intact", () => {
		const text = "a `code` b\n```\nfenced ultrathink\n```\n<div>ultrathink</div> ok";
		const masked = maskNonProse(text);
		expect(masked.length).toBe(text.length);
		expect(masked).not.toContain("ultrathink");
		expect(masked.split("\n").length).toBe(text.split("\n").length);
		expect(masked.endsWith(" ok")).toBe(true);
	});
});

describe("magic keyword palettes", () => {
	it("derives 14 hex stops per keyword", () => {
		for (const keyword of MAGIC_KEYWORDS) {
			const palette = keywordPalette(keyword);
			expect(palette).toHaveLength(14);
			for (const stop of palette) expect(stop).toMatch(/^#[0-9a-f]{6}$/);
		}
	});

	it("matches Core's fixed colors for ultrathink's hue sweep", () => {
		const palette = keywordPalette(MAGIC_KEYWORDS[0]!);
		expect(palette[0]).toBe("#f54747");
		expect(palette[7]).toBe("#47f5ca");
	});
});

describe("enabledMagicKeywords", () => {
	const allOn = { magicKeywordsEnabled: true, magicKeywordsOff: new Set<string>() };

	it("glows every keyword by default and none when disabled", () => {
		expect(enabledMagicKeywords(allOn)).toHaveLength(MAGIC_KEYWORDS.length);
		expect(enabledMagicKeywords({ ...allOn, magicKeywordsEnabled: false })).toEqual([]);
	});

	it("drops only the keywords whose toggles are off", () => {
		const enabled = enabledMagicKeywords({ ...allOn, magicKeywordsOff: new Set(["ultrathink", "jevify"]) });
		expect(enabled.map(keyword => keyword.id)).toEqual(["chillax", "orchestrate", "workflow"]);
	});
});
