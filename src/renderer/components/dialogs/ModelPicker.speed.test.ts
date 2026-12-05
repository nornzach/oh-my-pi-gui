import { describe, expect, it } from "vitest";
import { parseModelPickerQuery } from "./ModelPicker";

describe("parseModelPickerQuery", () => {
	it("extracts trailing :speed suffixes without mangling regular queries", () => {
		expect(parseModelPickerQuery("gpt-5:fast")).toEqual({ filter: "gpt-5", speed: "fast" });
		expect(parseModelPickerQuery("claude-opus:ULTRA")).toEqual({ filter: "claude-opus", speed: "ultrafast" });
		expect(parseModelPickerQuery("sonnet:std")).toEqual({ filter: "sonnet", speed: "standard" });
		expect(parseModelPickerQuery("o3:flex")).toEqual({ filter: "o3", speed: "slow" });
		expect(parseModelPickerQuery(":fast")).toEqual({ filter: "", speed: "fast" });
		expect(parseModelPickerQuery("claude-sonnet")).toEqual({ filter: "claude-sonnet", speed: null });
		expect(parseModelPickerQuery("provider:custom")).toEqual({ filter: "provider:custom", speed: null });
	});
});
