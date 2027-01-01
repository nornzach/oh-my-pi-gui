import { describe, expect, it } from "vitest";
import { findPresetById, getPresetById } from "./bot-presets";

describe("bot-presets findPresetById (P2-29)", () => {
	it("returns the matching preset for known IDs (case/whitespace insensitive) and undefined for unknown or empty IDs", () => {
		expect(findPresetById("researcher")?.id).toBe("researcher");
		expect(findPresetById("  PROTOTYPER ")?.id).toBe("prototyper");
		expect(findPresetById("chief")?.id).toBe("chief");

		// Never silently falls back to "chief" on unrecognized or nullish IDs
		expect(findPresetById("nonexistent-preset")).toBeUndefined();
		expect(findPresetById("")).toBeUndefined();
		expect(findPresetById("   ")).toBeUndefined();
		expect(findPresetById(null)).toBeUndefined();
		expect(findPresetById(undefined)).toBeUndefined();

		// Legacy getPresetById preserves fallback behavior for typed callers
		expect(getPresetById("chief").id).toBe("chief");
	});
});
