import { describe, expect, it } from "vitest";
import { validateAndFormatBotSkill } from "./skill-tool";

describe("validateAndFormatBotSkill (P1-05)", () => {
	it("exposes clean frontmatter-free body alongside full markdown with YAML frontmatter", () => {
		const res = validateAndFormatBotSkill({
			name: "Release-Preflight",
			description: "Run release checks   before tagging",
			content: "# Release Preflight\n\n1. Run tests\n2. Verify changelog",
		});
		expect(res.name).toBe("release-preflight");
		expect(res.description).toBe("Run release checks before tagging");
		expect(res.body).toBe("# Release Preflight\n\n1. Run tests\n2. Verify changelog");
		expect(res.body).not.toContain("---\nname:");
		expect(res.markdown).toBe(
			'---\nname: release-preflight\ndescription: "Run release checks before tagging"\n---\n\n# Release Preflight\n\n1. Run tests\n2. Verify changelog\n',
		);
	});

	it("strips accidental duplicate YAML frontmatter from input content and redacts embedded secrets", () => {
		const res = validateAndFormatBotSkill({
			name: "deploy-check",
			description: "Verify deploy token sk-ant-api03-abcdef1234567890abcdef safely",
			content: [
				"---",
				"name: deploy-check",
				"description: duplicate header",
				"---",
				"",
				"# Steps",
				"Never print sk-ant-api03-abcdef1234567890abcdef in logs.",
			].join("\n"),
		});
		expect(res.body).toBe("# Steps\nNever print [REDACTED] in logs.");
		expect(res.body).not.toContain("duplicate header");
		expect(res.description).not.toContain("sk-ant-api03");
		expect(res.markdown.match(/^---$/gm)).toHaveLength(2);
	});

	it("rejects invalid names, missing descriptions, and empty content", () => {
		expect(() => validateAndFormatBotSkill({ name: "a", description: "ok", content: "body" })).toThrow(/Skill name/i);
		expect(() => validateAndFormatBotSkill({ name: "bad_name", description: "ok", content: "body" })).toThrow(
			/Skill name/i,
		);
		expect(() => validateAndFormatBotSkill({ name: "valid-name", description: "   ", content: "body" })).toThrow(
			/description/i,
		);
		expect(() => validateAndFormatBotSkill({ name: "valid-name", description: "ok", content: "   " })).toThrow(
			/content/i,
		);
	});
});
