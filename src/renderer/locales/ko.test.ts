import { describe, expect, it } from "vitest";
import { en } from "./en";
import { ko } from "./ko";
import identicalKeys from "./ko-identical.json";

const placeholders = (text: string) =>
	[...text.matchAll(/\{(\w+)\}/g)]
		.map(match => match[1])
		.filter(name => name !== "plural" && !name.endsWith("Plural"))
		.sort();

describe("Korean locale completeness", () => {
	it("covers exactly the English source keys with nonempty translations", () => {
		expect(Object.keys(ko).sort()).toEqual(Object.keys(en).sort());
		for (const [key, value] of Object.entries(ko)) expect(value.trim(), key).not.toBe("");
	});
	it("preserves every parameter occurrence except the English plural suffixes", () => {
		for (const key of Object.keys(en)) expect(placeholders(ko[key]), key).toEqual(placeholders(en[key]));
	});
	it("only leaves reviewed technical names and code in English", () => {
		for (const [key, value] of Object.entries(en)) {
			if (identicalKeys.includes(key)) {
				expect(ko[key], key).toBe(value);
				continue;
			}
			if (!/[a-z]/i.test(value.replace(/\{\w+\}/g, ""))) continue;
			expect(ko[key], key).not.toBe(value);
		}
	});
	it("retains protected protocol acronyms", () => {
		for (const [key, value] of Object.entries(en)) {
			if (/\bMCP\b/.test(value)) expect(ko[key], key).toMatch(/\bMCP\b/);
		}
	});
	it("localizes visible starter templates while preserving their parameters", () => {
		for (const key of Object.keys(en)) {
			if (
				(key.startsWith("chat.starter.") && key.endsWith(".prompt")) ||
				key === "planPanel.approveMessage" ||
				key === "planPanel.reviseMessage"
			) {
				expect(ko[key], key).toMatch(/[가-힣]/);
				expect(placeholders(ko[key]), key).toEqual(placeholders(en[key]));
			}
		}
	});
});
