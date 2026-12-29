import { describe, expect, it } from "vitest";
import type { AgentMessage, SessionStats } from "../../../shared/rpc-types";
import {
	buildSettledExecutionRanges,
	messagesCacheHitPercent,
	sessionCacheHitPercent,
	sessionExecutionDurationFromSettled,
	sessionExecutionDurationMs,
} from "./session-metrics";

const stats = {
	tokens: { input: 100, output: 20, reasoning: 0, cacheRead: 300, cacheWrite: 100, total: 520 },
} as SessionStats;

describe("session metrics", () => {
	it("uses the shared cache-hit formula", () => {
		expect(sessionCacheHitPercent(stats)).toBe(60);
	});

	it("excludes cacheReadMissing turns with zero cacheRead from session and message cache hit denominators", () => {
		const mixedMessages = [
			{ role: "assistant", usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 100 } },
			{
				role: "assistant",
				usage: { input: 500, output: 40, cacheRead: 0, cacheWrite: 0, cacheReadMissing: true },
			},
		] as AgentMessage[];
		const mixedStats = {
			tokens: { input: 600, output: 60, reasoning: 0, cacheRead: 300, cacheWrite: 100, total: 1060 },
		} as SessionStats;

		expect(sessionCacheHitPercent(mixedStats, mixedMessages)).toBe(60);
		expect(messagesCacheHitPercent(mixedMessages)).toBe(60);
	});

	it("returns null when all assistant turns have cacheReadMissing instead of reporting 0%", () => {
		const codexOnlyMessages = [
			{
				role: "assistant",
				usage: { input: 1200, output: 200, cacheRead: 0, cacheWrite: 0, cacheReadMissing: true },
			},
			{
				role: "assistant",
				usage: { input: 800, output: 150, cacheRead: 0, cacheWrite: 0, cacheReadMissing: true },
			},
		] as AgentMessage[];
		const codexOnlyStats = {
			tokens: { input: 2000, output: 350, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2350 },
		} as SessionStats;

		expect(sessionCacheHitPercent(codexOnlyStats, codexOnlyMessages)).toBeNull();
		expect(messagesCacheHitPercent(codexOnlyMessages)).toBeNull();
	});

	it("still reports 0% when turns genuinely observed zero cache hits (cacheReadMissing absent)", () => {
		const missMessages = [
			{ role: "assistant", usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } },
		] as AgentMessage[];
		const missStats = {
			tokens: { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 1100 },
		} as SessionStats;

		expect(sessionCacheHitPercent(missStats, missMessages)).toBe(0);
		expect(messagesCacheHitPercent(missMessages)).toBe(0);
	});

	it("counts model and tool wall time without double-counting parallel work", () => {
		const messages = [
			{ role: "assistant", timestamp: 1_000, duration: 2_000 },
			{ role: "assistant", timestamp: 7_000, duration: 1_000 },
		] as AgentMessage[];
		const tools = new Map([
			["a", { startTime: 3_000, endTime: 7_000 }],
			["b", { startTime: 4_000, endTime: 6_000 }],
		]);
		expect(
			sessionExecutionDurationMs({
				messages,
				streamingMessage: null,
				tools,
				awaitingModelSince: null,
				isStreaming: false,
				now: 10_000,
			}),
		).toBe(7_000);
	});

	it("keeps the active request clock moving before the response arrives", () => {
		expect(
			sessionExecutionDurationMs({
				messages: [],
				streamingMessage: null,
				tools: new Map(),
				awaitingModelSince: 8_000,
				isStreaming: true,
				now: 10_000,
			}),
		).toBe(2_000);
	});

	it("matches full scan when merging live ticks onto pre-memoized settled ranges", () => {
		const messages = [
			{ role: "assistant", timestamp: 1_000, duration: 2_000 },
			{ role: "assistant", timestamp: 6_000, duration: 2_000 },
		] as AgentMessage[];
		const tools = new Map([
			["settled", { startTime: 2_500, endTime: 4_500, status: "done" as const }],
			["running", { startTime: 7_500, endTime: null, status: "running" as const }],
		]);
		const settled = buildSettledExecutionRanges(messages, tools);
		for (const now of [8_000, 9_500, 12_000]) {
			const live = { streamingMessage: null, awaitingModelSince: 8_500, isStreaming: true, now };
			expect(sessionExecutionDurationFromSettled(settled, live)).toBe(
				sessionExecutionDurationMs({ messages, tools, ...live }),
			);
		}
	});
});
