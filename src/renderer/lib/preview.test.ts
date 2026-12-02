import { describe, expect, it } from "vitest";
import { limitFilePreview } from "./preview";

describe("limitFilePreview", () => {
	it("keeps short content and does not count a trailing newline as another line", () => {
		expect(limitFilePreview("one\ntwo\n", 3)).toEqual({ content: "one\ntwo\n", lineCount: 2, truncated: false });
	});

	it("caps rendered lines and reports that content was omitted", () => {
		expect(limitFilePreview("one\ntwo\nthree\nfour", 3)).toEqual({
			content: "one\ntwo\nthree",
			lineCount: 3,
			truncated: true,
		});
	});
});
