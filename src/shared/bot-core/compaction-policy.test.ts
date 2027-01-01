import { describe, expect, it } from "vitest";
import type { BotContextUsageSnapshot } from "../bot-protocol";
import { BotCompactionPolicy, resolveProviderCacheTtlWindow } from "./compaction-policy";

function makeUsage(
	percent: number,
	tokensUsed: number,
	lastCompactedAt: number | null = null,
): BotContextUsageSnapshot {
	return {
		botId: "b1",
		tokensUsed,
		contextWindow: 200_000,
		percent,
		compacting: false,
		lastCompactedAt,
		lastSavedTokens: null,
		updatedAt: 1000,
	};
}

describe("BotCompactionPolicy (M12 provider-aware cache-expiry pre-compaction + circuit breaker)", () => {
	it("resolves accurate prompt cache TTL tiers across Anthropic 5m/1h, OpenAI/Codex, Gemini, and default fallback", () => {
		expect(resolveProviderCacheTtlWindow("anthropic/claude-sonnet-4")).toEqual({
			minIdleMs: 3.5 * 60_000,
			maxIdleMs: 4.85 * 60_000,
			tier: "anthropic-5m",
		});
		expect(resolveProviderCacheTtlWindow("claude-opus-4-1m", false)).toEqual({
			minIdleMs: 3.5 * 60_000,
			maxIdleMs: 4.85 * 60_000,
			tier: "anthropic-5m",
		});
		expect(resolveProviderCacheTtlWindow("anthropic/claude-sonnet-4", true)).toEqual({
			minIdleMs: 50 * 60_000,
			maxIdleMs: 59 * 60_000,
			tier: "anthropic-1h",
		});
		expect(resolveProviderCacheTtlWindow("openai/gpt-5")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "openai-default",
		});
		expect(resolveProviderCacheTtlWindow("openai-codex/gpt-5.3-codex")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "openai-default",
		});
		expect(resolveProviderCacheTtlWindow("o3-mini")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "openai-default",
		});
		expect(resolveProviderCacheTtlWindow("o4-mini")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "openai-default",
		});
		expect(resolveProviderCacheTtlWindow("google/gemini-2.5-pro")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 55 * 60_000,
			tier: "gemini-default",
		});
		expect(resolveProviderCacheTtlWindow("gemini-2.5-flash")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 55 * 60_000,
			tier: "gemini-default",
		});
		expect(resolveProviderCacheTtlWindow("deepseek/deepseek-r1")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "default",
		});
		expect(resolveProviderCacheTtlWindow("")).toEqual({
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "default",
		});
	});

	it("triggers strictly inside each provider/model TTL window and honors explicit constructor overrides", () => {
		const policy = new BotCompactionPolicy();
		const t0 = 1_000_000;

		// 1) Anthropic 5m tier: [3.5m, 4.85m] (Wave 4 P4-07: fires strictly before 5m TTL cliff)
		policy.recordActivity("b1", t0, "claude-sonnet-4");
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(75, 150_000),
				now: t0 + 3.0 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: false, reason: "too-fresh", tier: "anthropic-5m" });

		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(75, 150_000),
				now: t0 + 4.2 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: true, reason: "cache-expiry-precompact", tier: "anthropic-5m" });

		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(75, 150_000),
				now: t0 + 5.0 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: false, reason: "cache-already-expired", tier: "anthropic-5m" });

		// 2) Anthropic 1h extended cache tier: [50m, 59m]
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(75, 150_000),
				now: t0 + 5 * 60_000,
				isBusy: false,
				extendedCache: true,
			}),
		).toMatchObject({ trigger: false, reason: "too-fresh", tier: "anthropic-1h" });

		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(75, 150_000),
				now: t0 + 54 * 60_000,
				isBusy: false,
				extendedCache: true,
			}),
		).toMatchObject({ trigger: true, reason: "cache-expiry-precompact", tier: "anthropic-1h" });

		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(75, 150_000),
				now: t0 + 60 * 60_000,
				isBusy: false,
				extendedCache: true,
			}),
		).toMatchObject({ trigger: false, reason: "cache-already-expired", tier: "anthropic-1h" });

		// 3) OpenAI / Codex tier: [4.5m, 9.5m]
		policy.recordActivity("b-openai", t0, "openai/gpt-5");
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b-openai",
				usage: makeUsage(75, 150_000),
				now: t0 + 8 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: true, tier: "openai-default" });
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b-openai",
				usage: makeUsage(75, 150_000),
				now: t0 + 10 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: false, reason: "cache-already-expired", tier: "openai-default" });

		// 4) Gemini tier: [4.5m, 55m]
		policy.recordActivity("b-gemini", t0, "google/gemini-2.5-pro");
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b-gemini",
				usage: makeUsage(75, 150_000),
				now: t0 + 40 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: true, tier: "gemini-default" });
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b-gemini",
				usage: makeUsage(75, 150_000),
				now: t0 + 56 * 60_000,
				isBusy: false,
			}),
		).toMatchObject({ trigger: false, reason: "cache-already-expired", tier: "gemini-default" });

		// 5) Explicit constructor minIdleMs / maxIdleMs overrides take precedence over provider tiers
		const overridden = new BotCompactionPolicy({ minIdleMs: 2 * 60_000, maxIdleMs: 30 * 60_000 });
		overridden.recordActivity("b-override", t0, "anthropic/claude-sonnet-4");
		expect(
			overridden.shouldTriggerAutoCompaction({
				botId: "b-override",
				usage: makeUsage(75, 150_000),
				now: t0 + 2.5 * 60_000,
				isBusy: false,
			}).trigger,
		).toBe(true);
		expect(
			overridden.shouldTriggerAutoCompaction({
				botId: "b-override",
				usage: makeUsage(75, 150_000),
				now: t0 + 25 * 60_000,
				isBusy: false,
			}).trigger,
		).toBe(true);
		expect(
			overridden.shouldTriggerAutoCompaction({
				botId: "b-override",
				usage: makeUsage(75, 150_000),
				now: t0 + 31 * 60_000,
				isBusy: false,
			}).trigger,
		).toBe(false);
	});

	it("trips circuit breaker after 2 ineffective compactions or 2 failures and resets on model change or session reset", () => {
		const policy = new BotCompactionPolicy();
		const t0 = 1_000_000;
		policy.recordActivity("b1", t0, "claude-sonnet-4");

		policy.recordCompactionSuccess("b1", makeUsage(78, 156_000), t0 + 5 * 60_000);
		expect(policy.getState("b1")?.circuitBroken).toBe(false);

		policy.recordCompactionSuccess("b1", makeUsage(76, 152_000), t0 + 20 * 60_000);
		expect(policy.getState("b1")?.circuitBroken).toBe(true);

		// Blocked while circuit-broken on same model
		expect(
			policy.shouldTriggerAutoCompaction({
				botId: "b1",
				usage: makeUsage(82, 164_000),
				now: t0 + 35 * 60_000,
				isBusy: false,
				modelId: "claude-sonnet-4",
			}).trigger,
		).toBe(false);

		// Switching model clears circuit breaker!
		policy.recordActivity("b1", t0 + 40 * 60_000, "claude-opus-4-1m");
		expect(policy.getState("b1")?.circuitBroken).toBe(false);

		// Two failures also trip breaker, cleared by resetBot()
		policy.recordCompactionFailure("b1", t0 + 45 * 60_000);
		policy.recordCompactionFailure("b1", t0 + 56 * 60_000);
		expect(policy.getState("b1")?.circuitBroken).toBe(true);
		policy.resetBot("b1");
		expect(policy.getState("b1")).toBeNull();
	});
});
