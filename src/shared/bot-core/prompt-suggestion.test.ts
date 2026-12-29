import { describe, expect, it } from "vitest";
import {
	buildPromptSuggestionQuestion,
	extractContextUsageFromState,
	matchesUserScripts,
	sanitizePromptSuggestion,
	shouldGeneratePromptSuggestion,
} from "./prompt-suggestion";

describe("prompt-suggestion & context usage helpers", () => {
	it("extractContextUsageFromState combines get_state and get_context_report breakdown", () => {
		const snap = extractContextUsageFromState(
			"bot-1",
			{
				model: { contextWindow: 200_000 },
				contextUsage: { tokens: 84_000, contextWindow: 200_000, percent: 42 },
			},
			{
				contextWindow: 200_000,
				breakdown: {
					contextWindow: 200_000,
					usedTokens: 86_000,
					systemPromptTokens: 4_000,
					instructionFilesTokens: 1_500,
					skillsTokens: 500,
					systemContextTokens: 8_000,
					systemToolsTokens: 12_000,
					messagesTokens: 60_000,
				},
			},
		);
		expect(snap).toBeTruthy();
		expect(snap?.tokensUsed).toBe(86_000);
		expect(snap?.contextWindow).toBe(200_000);
		expect(snap?.percent).toBe(42);
		expect(snap?.breakdown).toEqual({
			systemPrompt: 6_000,
			memory: 8_000,
			tools: 12_000,
			messages: 60_000,
		});
	});

	it("shouldGeneratePromptSuggestion blocks routines, groups, silent runs, delegations, failures, and busy queues", () => {
		const base = {
			enabled: true,
			runState: "succeeded",
			trigger: "message",
			source: "chat",
			groupId: null,
			routineId: null,
			workRef: null,
			isSilentBackground: false,
			queuedCount: 0,
			assistantReply: "I updated the caching layer and verified all 14 tests pass.",
		};
		expect(shouldGeneratePromptSuggestion(base)).toBe(true);
		expect(shouldGeneratePromptSuggestion({ ...base, enabled: false })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, isSilentBackground: true })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, routineId: "rt-1" })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, groupId: "grp-1" })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, workRef: "W-12" })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, queuedCount: 1 })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, runState: "failed" })).toBe(false);
		expect(shouldGeneratePromptSuggestion({ ...base, source: "handoff" })).toBe(false);
	});

	it("sanitizePromptSuggestion strips wrappers, rejects meta filler/secrets, and enforces user script matching", () => {
		expect(sanitizePromptSuggestion('Suggestion: "顺便帮我跑一下单测"', ["帮我修一下这个 bug"])).toBe(
			"顺便帮我跑一下单测",
		);
		// English/Latin is always allowed alongside CJK
		expect(sanitizePromptSuggestion("帮我跑一下 bun test", ["帮我修一下缓存问题"])).toBe("帮我跑一下 bun test");
		// Random Cyrillic/Arabic during a Chinese conversation MUST be rejected
		expect(sanitizePromptSuggestion("Проверь тесты пожалуйста", ["帮我修一下这个 bug"])).toBeNull();
		expect(matchesUserScripts("帮我写个测试", ["Fix the login bug"])).toBe(false);
		// Meta/assistant voice rejected
		expect(sanitizePromptSuggestion("NONE", ["帮我查一下日志"])).toBeNull();
		expect(sanitizePromptSuggestion("I can help you run the tests next.", ["Run build"])).toBeNull();
		// Raw credentials, percent-encoded tokens, truncated prefixes, & partial vault secrets rejected
		expect(sanitizePromptSuggestion("Rotate sk-ant-api03-abcdef1234567890abcdef now", ["Check keys"])).toBeNull();
		expect(sanitizePromptSuggestion("Check sk%2Dant%2Dabc123456789 please", ["Check keys"])).toBeNull();
		expect(sanitizePromptSuggestion("Retry with ghp_abcd1234 token", ["Check git"])).toBeNull();
		expect(sanitizePromptSuggestion("Send Bearer%20tok_99887766 header", ["Check API"])).toBeNull();
		expect(
			sanitizePromptSuggestion("Use mySecretValue999 to deploy", ["Deploy now"], ["mySecretValue999"]),
		).toBeNull();
		expect(sanitizePromptSuggestion("Check prefix mySecret in env", ["Deploy now"], ["mySecretValue999"])).toBeNull();
		expect(sanitizePromptSuggestion("Verify suffix Value999 now", ["Deploy now"], ["mySecretValue999"])).toBeNull();
		expect(sanitizePromptSuggestion("Check [VAULT:STRIPE_KEY] status", ["Check billing"])).toBeNull();
	});

	it("buildPromptSuggestionQuestion includes recent context and single-line instruction", () => {
		const q = buildPromptSuggestionQuestion([
			{ role: "user", content: "Check ClickHouse latency" },
			{ role: "assistant", content: "P99 is 420ms on shard-2." },
		]);
		expect(q).toContain("Check ClickHouse latency");
		expect(q).toContain("P99 is 420ms");
		expect(q).toContain("NONE");
	});
});
