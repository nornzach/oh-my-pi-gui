/**
 * The context breakdown's segments must fill a known window exactly — used
 * categories, the auto-compact buffer, then free space — as the TUI's /context does.
 */

import { describe, expect, it } from "vitest";
import type { ContextCategoryBreakdown, RpcContextUsageBreakdown } from "../../shared/rpc-types";
import {
	contextCategorySegments,
	contextSegments,
	contextUsageView,
	isContextCategoryBreakdown,
} from "./context-usage";

const breakdown: RpcContextUsageBreakdown = {
	anchored: true,
	contextWindow: 200_000,
	usedTokens: 120_000,
	messagesTokens: 100_000,
	systemToolsTokens: 15_000,
	systemPromptTokens: 5_000,
	systemContextTokens: 0,
	skillsTokens: 0,
};

const segmentsAt = (used: number, autoCompactAt: number | null) => {
	const sized = { ...breakdown, usedTokens: used, messagesTokens: used - 20_000 };
	return contextSegments(sized, contextUsageView(null, sized), autoCompactAt);
};

describe("contextSegments", () => {
	it("splits the unused window into buffer past the threshold and free space before it", () => {
		expect(segmentsAt(120_000, 170_000)).toEqual([
			{ key: "messages", tokens: 100_000 },
			{ key: "systemTools", tokens: 15_000 },
			{ key: "systemPrompt", tokens: 5_000 },
			{ key: "autocompact", tokens: 30_000 },
			{ key: "free", tokens: 50_000 },
		]);
	});

	it("shrinks the buffer to what is left once usage passes the threshold, leaving no free space", () => {
		const segments = segmentsAt(185_000, 170_000);
		expect(segments.slice(-1)).toEqual([{ key: "autocompact", tokens: 15_000 }]);
	});

	it("leaves the whole remainder free when auto-compaction is off", () => {
		expect(segmentsAt(120_000, null).slice(-1)).toEqual([{ key: "free", tokens: 80_000 }]);
	});

	it("counts instruction files as their own category, so the measured parts still add up to what is used", () => {
		// omp 18.18.9+ reports instruction files apart from the system prompt instead of inside it.
		const sized = { ...breakdown, usedTokens: 120_000, messagesTokens: 97_000, instructionFilesTokens: 3_000 };
		const segments = contextSegments(sized, contextUsageView(null, sized), null);
		expect(segments.find(segment => segment.key === "instructionFiles")?.tokens).toBe(3_000);
		const measured = segments.filter(segment => segment.key !== "free" && segment.key !== "autocompact");
		expect(measured.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(120_000);
	});

	it("lists only measured categories when the window is unknown", () => {
		const unknown = { ...breakdown, contextWindow: 0 };
		expect(contextSegments(unknown, contextUsageView(null, unknown), 170_000).map(s => s.key)).toEqual([
			"messages",
			"systemTools",
			"systemPrompt",
		]);
	});
});

const richBreakdown: ContextCategoryBreakdown = {
	contextWindow: 200_000,
	usedTokens: 100_000,
	autoCompactBufferTokens: 30_000,
	freeTokens: 70_000,
	thresholdTokens: 170_000,
	categories: [
		{ id: "system-prompt", label: "System Prompt", tokens: 4_000 },
		{ id: "instruction-files", label: "Instruction Files", tokens: 2_000 },
		{ id: "skills", label: "Skills", tokens: 0 },
		{ id: "built-in-tools", label: "Built-in Tools", tokens: 10_000 },
		{ id: "custom-tools", label: "Custom Tools", tokens: 0 },
		{ id: "user-messages", label: "User / Developer Messages", tokens: 14_000 },
		{ id: "assistant-messages", label: "Assistant Messages", tokens: 20_000 },
		{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 10_000 },
		{ id: "tool-calls", label: "Tool Calls", tokens: 15_000 },
		{ id: "tool-output", label: "Tool Output", tokens: 25_000 },
	],
};

describe("contextCategorySegments and isContextCategoryBreakdown", () => {
	it("omits zero-token categories in compact mode and appends buffer and free space", () => {
		expect(contextCategorySegments(richBreakdown, { compact: true })).toEqual([
			{ key: "system-prompt", tokens: 4_000 },
			{ key: "instruction-files", tokens: 2_000 },
			{ key: "built-in-tools", tokens: 10_000 },
			{ key: "user-messages", tokens: 14_000 },
			{ key: "assistant-messages", tokens: 20_000 },
			{ key: "assistant-thinking", tokens: 10_000 },
			{ key: "tool-calls", tokens: 15_000 },
			{ key: "tool-output", tokens: 25_000 },
			{ key: "buffer", tokens: 30_000 },
			{ key: "free", tokens: 70_000 },
		]);
	});

	it("keeps all 10 categories in full mode and omits zero buffer/free segments", () => {
		const full = contextCategorySegments(
			{ ...richBreakdown, autoCompactBufferTokens: 0, freeTokens: 100_000 },
			{ compact: false },
		);
		expect(full.map(segment => segment.key)).toEqual([
			"system-prompt",
			"instruction-files",
			"skills",
			"built-in-tools",
			"custom-tools",
			"user-messages",
			"assistant-messages",
			"assistant-thinking",
			"tool-calls",
			"tool-output",
			"free",
		]);
	});

	it("validates 10-category payloads and rejects legacy get_context_report shapes", () => {
		expect(isContextCategoryBreakdown(richBreakdown)).toBe(true);
		expect(isContextCategoryBreakdown({ contextWindow: 200_000, model: "x", breakdown })).toBe(false);
		expect(isContextCategoryBreakdown(null)).toBe(false);
	});
});
