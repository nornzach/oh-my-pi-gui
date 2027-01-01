import { describe, expect, it } from "vitest";
import { BotRunUsageAccumulator, extractSessionStatsSample, isHeartbeatNoopReply } from "./usage";

describe("BotRunUsageAccumulator", () => {
	it("accumulates multi-turn AssistantMessage usage and model/provider metadata", () => {
		const acc = new BotRunUsageAccumulator();
		acc.recordAssistantMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4",
			usage: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 100, cost: { total: 0.0125 } },
		});
		acc.recordAssistantMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4",
			usage: { input: 600, output: 150, cacheRead: 400, cacheWrite: 0, cost: { total: 0.0055 } },
		});
		expect(acc.snapshot()).toEqual({
			model: "claude-sonnet-4",
			provider: "anthropic",
			inputTokens: 1800,
			outputTokens: 450,
			cacheReadTokens: 1200,
			cacheWriteTokens: 100,
			costUsd: 0.018,
			turns: 2,
		});
		// P2-13: totalTokens includes cacheReadTokens + cacheWriteTokens
		expect(acc.totalTokens).toBe(3550);
	});

	it("falls back to get_session_stats delta when message_end omits usage", () => {
		const acc = new BotRunUsageAccumulator();
		acc.recordAssistantMessage({ role: "assistant", model: "gpt-5" });
		const before = extractSessionStatsSample({ tokens: { input: 100, output: 50 }, cost: 0.01 });
		const after = extractSessionStatsSample({ tokens: { input: 500, output: 200 }, cost: 0.045 });
		acc.applySessionStatsDelta(before, after);
		expect(acc.snapshot()).toEqual({
			model: "gpt-5",
			provider: null,
			inputTokens: 400,
			outputTokens: 150,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0.035,
			turns: 1,
		});
		expect(acc.totalTokens).toBe(550);
	});

	it("detects unified heartbeat noop markers with markdown/punctuation wrappers (P1-68)", () => {
		for (const silent of [
			"[HEARTBEAT_OK]",
			"[NOOP]",
			"[NO_OP]",
			"  [pass]  ",
			"`[HEARTBEAT_OK]`",
			"**[NO_OP]**!",
			"[HEARTBEAT_OK].",
			"> [NOOP]。",
		]) {
			expect(isHeartbeatNoopReply(silent), silent).toBe(true);
		}
		expect(isHeartbeatNoopReply("Alert: disk full")).toBe(false);
		expect(isHeartbeatNoopReply("[HEARTBEAT_OK] but one warning found")).toBe(false);
	});
});
