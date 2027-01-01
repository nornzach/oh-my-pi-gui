import { describe, expect, it } from "vitest";
import type { BotUsageRunRecord } from "./bot-protocol";
import {
	defaultStatsBucketMs,
	localDayStartMs,
	mergeCostsData,
	mergeErrorsData,
	mergeFoldersData,
	mergeModelsData,
	mergeOverviewData,
	mergeProvidersData,
	summarizeBotUsage,
} from "./bot-stats-merge";
import type { CostsData, ErrorRow, FolderRow, ModelsData, OverviewData, ProvidersData } from "./stats-types";

const NOW = 1_760_000_000_000;

function makeRun(overrides: Partial<BotUsageRunRecord> = {}): BotUsageRunRecord {
	return {
		id: "run-1",
		botId: "chief-1",
		botName: "Chief",
		botIsMain: true,
		source: "local",
		trigger: "message",
		state: "succeeded",
		routineName: null,
		routineTrack: null,
		createdAt: NOW - 10 * 60_000,
		startedAt: NOW - 10 * 60_000,
		endedAt: NOW - 9 * 60_000,
		error: null,
		model: "claude-sonnet-4-6",
		provider: "anthropic",
		inputTokens: 1_000,
		outputTokens: 500,
		cacheReadTokens: 3_000,
		cacheWriteTokens: 1_000,
		costUsd: 0.12,
		turns: 2,
		...overrides,
	};
}

describe("bot-stats-merge", () => {
	it("merges local & remote bot runs accurately into OverviewData with exact cacheRate and bucket alignment", () => {
		const bucketTs = Math.floor((NOW - 10 * 60_000) / 3_600_000) * 3_600_000;
		const base: OverviewData = {
			overall: {
				totalRequests: 10,
				successfulRequests: 9,
				failedRequests: 1,
				errorRate: 0.1,
				totalInputTokens: 10_000,
				totalOutputTokens: 2_000,
				totalCacheReadTokens: 20_000,
				totalCacheWriteTokens: 0,
				cacheRate: 20_000 / 30_000,
				totalCost: 1.0,
				avgDuration: 1_000,
				avgTtft: 250,
				avgTokensPerSecond: 80,
			},
			byAgentType: [
				{
					agentType: "main",
					totalRequests: 10,
					totalInputTokens: 10_000,
					totalOutputTokens: 2_000,
					totalCacheReadTokens: 20_000,
					totalCacheWriteTokens: 0,
					totalCost: 1.0,
				},
			],
			timeSeries: [
				{ timestamp: bucketTs - 3_600_000, requests: 4, errors: 0, tokens: 12_000, cost: 0.4 },
				{ timestamp: bucketTs, requests: 6, errors: 1, tokens: 20_000, cost: 0.6 },
			],
		};

		const runs: BotUsageRunRecord[] = [
			makeRun({ id: "local-1", source: "local", botName: "Chief" }),
			makeRun({
				id: "remote-1",
				botId: "remote-chief",
				source: "remote",
				botName: "Chief VPS",
				state: "failed",
				error: "Upstream timeout",
				inputTokens: 500,
				outputTokens: 100,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				costUsd: 0.03,
				turns: 1,
			}),
			// Out-of-range run (> 24h old) must be excluded from 24h range.
			makeRun({
				id: "old-1",
				createdAt: NOW - 48 * 3_600_000,
				startedAt: NOW - 48 * 3_600_000,
				endedAt: NOW - 48 * 3_600_000,
				costUsd: 99,
			}),
		];

		const mergedAll = mergeOverviewData(base, runs, "24h", "all", NOW)!;
		expect(mergedAll.overall.totalRequests).toBe(13); // 10 + 2 + 1
		expect(mergedAll.overall.failedRequests).toBe(2); // 1 + 1
		expect(mergedAll.overall.totalInputTokens).toBe(11_500);
		expect(mergedAll.overall.totalOutputTokens).toBe(2_600);
		expect(mergedAll.overall.totalCacheReadTokens).toBe(23_000);
		expect(mergedAll.overall.totalCacheWriteTokens).toBe(1_000);
		expect(mergedAll.overall.cacheRate).toBeCloseTo(23_000 / (11_500 + 23_000 + 1_000), 6);
		expect(mergedAll.overall.totalCost).toBeCloseTo(1.15, 6);
		expect(mergedAll.byAgentType.map(r => r.agentType)).toContain("Bot (Local) · Chief");
		expect(mergedAll.byAgentType.map(r => r.agentType)).toContain("Bot (Remote) · Chief VPS");

		// Bucket aligns with existing timeSeries bucketTs instead of creating spurious interleaved bucket.
		const mergedBucket = mergedAll.timeSeries.find(p => p.timestamp === bucketTs)!;
		expect(mergedBucket.requests).toBe(9);
		expect(mergedBucket.errors).toBe(2);
		expect(mergedBucket.cost).toBeCloseTo(0.75, 6);

		// Sessions-only scope returns base untouched.
		const sessionsOnly = mergeOverviewData(base, runs, "24h", "sessions", NOW)!;
		expect(sessionsOnly.overall.totalRequests).toBe(10);

		// Local-bots-only scope excludes base sessions and remote bots, works even when base is null!
		const localOnly = mergeOverviewData(null, runs, "24h", "local-bots", NOW)!;
		expect(localOnly.overall.totalRequests).toBe(2);
		expect(localOnly.overall.totalCost).toBeCloseTo(0.12, 6);
		expect(localOnly.byAgentType).toHaveLength(1);
		expect(localOnly.byAgentType[0]?.agentType).toBe("Bot (Local) · Chief");

		// Remote-bots-only scope isolates remote bot runs.
		const remoteOnly = mergeOverviewData(null, runs, "24h", "remote-bots", NOW)!;
		expect(remoteOnly.overall.totalRequests).toBe(1);
		expect(remoteOnly.overall.failedRequests).toBe(1);
		expect(remoteOnly.overall.totalCost).toBeCloseTo(0.03, 6);
	});

	it("merges ModelsData, ProvidersData, CostsData, FolderRow[], and ErrorRow[] across sessions and bots", () => {
		const baseModels: ModelsData = {
			byModel: [
				{
					model: "claude-sonnet-4-6",
					provider: "anthropic",
					totalRequests: 5,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 5_000,
					totalOutputTokens: 1_000,
					totalCacheReadTokens: 10_000,
					totalCacheWriteTokens: 0,
					cacheRate: 10_000 / 15_000,
					totalCost: 0.5,
					avgDuration: 500,
					avgTtft: 100,
					avgTokensPerSecond: 60,
				},
			],
			modelSeries: [],
			modelPerformanceSeries: [],
		};
		const baseProviders: ProvidersData = {
			providers: [
				{
					provider: "anthropic",
					totalRequests: 5,
					failedRequests: 0,
					models: 1,
					totalInputTokens: 5_000,
					totalOutputTokens: 1_000,
					totalCacheReadTokens: 10_000,
					totalCacheWriteTokens: 0,
					totalTokens: 16_000,
					totalCost: 0.5,
					avgTokensPerSecond: 60,
				},
			],
			hourly: [],
			series: [],
		};
		const baseCosts: CostsData = { costSeries: [] };

		const runs: BotUsageRunRecord[] = [
			makeRun({ id: "b1", model: "claude-sonnet-4-6", provider: "anthropic", costUsd: 0.25, turns: 3 }),
			makeRun({
				id: "b2",
				source: "remote",
				botId: "r1",
				botName: "Scout",
				model: "gpt-5.4",
				provider: "openai",
				state: "failed",
				error: "Rate limited",
				inputTokens: 200,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				costUsd: 0.05,
				turns: 1,
			}),
		];

		const models = mergeModelsData(baseModels, runs, "7d", "all", NOW)!;
		expect(models.byModel).toHaveLength(2);
		const sonnet = models.byModel.find(m => m.model === "claude-sonnet-4-6")!;
		expect(sonnet.totalRequests).toBe(8);
		expect(sonnet.totalCost).toBeCloseTo(0.75, 6);

		const providers = mergeProvidersData(baseProviders, runs, "7d", "all", NOW)!;
		expect(providers.providers.map(p => p.provider).sort()).toEqual(["anthropic", "openai"]);
		expect(providers.hourly.length).toBeGreaterThanOrEqual(2);

		const costs = mergeCostsData(baseCosts, runs, "7d", "all", NOW)!;
		const totalCost = costs.costSeries.reduce((s, p) => s + p.cost, 0);
		expect(totalCost).toBeCloseTo(0.3, 6);

		const folders = mergeFoldersData([], runs, "7d", "all", NOW)!;
		expect(folders.map(f => f.folder).sort()).toEqual(["[Bot · Local] Chief", "[Bot · Remote] Scout"]);

		const errors = mergeErrorsData([], runs, "7d", "all", NOW)!;
		expect(errors).toHaveLength(1);
		expect(errors[0]?.stopReason).toBe("remote_bot_error");
		expect(errors[0]?.errorMessage).toBe("Rate limited");

		const summary = summarizeBotUsage(runs);
		expect(summary.localRuns).toBe(1);
		expect(summary.remoteRuns).toBe(1);
		expect(summary.costUsd).toBeCloseTo(0.3, 6);
		expect(summary.byBot).toHaveLength(2);
	});

	it("buckets Costs across all ranges and Overview/Models in 7d+ deterministically to local midnight even with 1 point or multi-day gaps", () => {
		expect(defaultStatsBucketMs("7d")).toBe(24 * 60 * 60_000);

		// Anchor in local time at 15:30 and 3 days earlier at 09:15 so local midnight differs from UTC midnight in non-UTC zones.
		const dayNow = new Date(2026, 5, 10, 15, 30, 0, 0).getTime();
		const dayEarlier = new Date(2026, 5, 7, 9, 15, 0, 0).getTime();
		const midnightNow = localDayStartMs(dayNow);
		const midnightEarlier = localDayStartMs(dayEarlier);

		const runToday = makeRun({
			id: "r-today",
			createdAt: dayNow - 5 * 60_000,
			startedAt: dayNow - 5 * 60_000,
			endedAt: dayNow - 4 * 60_000,
			costUsd: 0.4,
			turns: 2,
		});
		const runThreeDaysAgo = makeRun({
			id: "r-earlier",
			createdAt: dayEarlier,
			startedAt: dayEarlier,
			endedAt: dayEarlier + 30_000,
			costUsd: 0.2,
			turns: 1,
		});

		// Base has only 1 point (midnightNow) and a 3-day gap: deterministic local-midnight bucketing must align exact days.
		const singlePointOverview: OverviewData = {
			overall: {
				totalRequests: 3,
				successfulRequests: 3,
				failedRequests: 0,
				errorRate: 0,
				totalInputTokens: 300,
				totalOutputTokens: 100,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				cacheRate: 0,
				totalCost: 0.5,
				avgDuration: 200,
				avgTtft: null,
				avgTokensPerSecond: null,
			},
			byAgentType: [],
			timeSeries: [{ timestamp: midnightNow, requests: 3, errors: 0, tokens: 400, cost: 0.5 }],
		};
		const overview7d = mergeOverviewData(singlePointOverview, [runToday, runThreeDaysAgo], "7d", "all", dayNow)!;
		expect(overview7d.timeSeries.map(p => p.timestamp)).toEqual([midnightEarlier, midnightNow]);
		expect(overview7d.timeSeries.find(p => p.timestamp === midnightNow)?.requests).toBe(5);
		expect(overview7d.timeSeries.find(p => p.timestamp === midnightEarlier)?.requests).toBe(1);

		const models7d = mergeModelsData(
			{
				byModel: [],
				modelSeries: [
					{ timestamp: midnightEarlier, model: "claude-sonnet-4-6", provider: "anthropic", requests: 4 },
				],
				modelPerformanceSeries: [],
			},
			[runToday, runThreeDaysAgo],
			"7d",
			"all",
			dayNow,
		)!;
		expect(models7d.modelSeries.map(p => p.timestamp)).toEqual([midnightEarlier, midnightNow]);
		expect(models7d.modelSeries.find(p => p.timestamp === midnightEarlier)?.requests).toBe(5);
		expect(models7d.modelSeries.find(p => p.timestamp === midnightNow)?.requests).toBe(2);

		// Costs ALWAYS buckets to localDayStartMs even on 1h and 24h ranges!
		for (const costRange of ["1h", "24h", "7d"] as const) {
			const mergedCosts = mergeCostsData(
				{
					costSeries: [
						{
							timestamp: midnightNow,
							model: "claude-sonnet-4-6",
							provider: "anthropic",
							cost: 1.0,
							costInput: 0.5,
							costOutput: 0.5,
							costCacheRead: 0,
							costCacheWrite: 0,
							requests: 4,
						},
					],
				},
				[runToday],
				costRange,
				"all",
				dayNow,
			)!;
			expect(mergedCosts.costSeries).toHaveLength(1);
			expect(mergedCosts.costSeries[0]?.timestamp).toBe(midnightNow);
			expect(mergedCosts.costSeries[0]?.cost).toBeCloseTo(1.4, 6);
			// P2-14: unsplit bot cost must NOT be falsely dumped into costInput!
			expect(mergedCosts.costSeries[0]?.costInput).toBeCloseTo(0.5, 6);
			expect(mergedCosts.costSeries[0]?.costOutput).toBeCloseTo(0.5, 6);
		}
		// Bot-only cost point leaves unsplit breakdown components at 0 while recording full cost.
		const botOnlyCosts = mergeCostsData(null, [runToday], "24h", "local-bots", dayNow)!;
		expect(botOnlyCosts.costSeries).toHaveLength(1);
		expect(botOnlyCosts.costSeries[0]?.cost).toBeCloseTo(0.4, 6);
		expect(botOnlyCosts.costSeries[0]?.costInput).toBe(0);
		expect(botOnlyCosts.costSeries[0]?.costOutput).toBe(0);
		expect(botOnlyCosts.costSeries[0]?.costCacheRead).toBe(0);
		expect(botOnlyCosts.costSeries[0]?.costCacheWrite).toBe(0);
	});

	it("preserves exact avgDuration weighting in mergeFoldersData when bot runs have turns > 1", () => {
		const baseFolders: FolderRow[] = [
			{
				folder: "[Bot · Local] Chief",
				totalRequests: 2,
				failedRequests: 0,
				errorRate: 0,
				totalInputTokens: 200,
				totalOutputTokens: 100,
				totalCacheReadTokens: 0,
				totalCacheWriteTokens: 0,
				totalCost: 0.1,
				avgDuration: 1_000,
				avgTokensPerSecond: null,
			},
		];
		// Bot run has turns = 5 and duration = 4_000ms (1 duration observation).
		// Correct weighted avg: (baseAvg * baseWeight + botDurSum) / (baseWeight + durCount) = (1000 * 2 + 4000) / (2 + 1) = 2000.
		const run = makeRun({
			id: "multi-turn",
			turns: 5,
			startedAt: NOW - 10_000,
			endedAt: NOW - 6_000,
		});
		const merged = mergeFoldersData(baseFolders, [run], "24h", "all", NOW)!;
		expect(merged).toHaveLength(1);
		expect(merged[0]?.totalRequests).toBe(7);
		expect(merged[0]?.avgDuration).toBeCloseTo(2_000, 6);

		// Pure bot-only folder with turns = 4 and duration = 6_000ms must yield avgDuration = 6_000 (not skewed by turns).
		const pureBot = mergeFoldersData(
			[],
			[makeRun({ id: "pure", turns: 4, startedAt: NOW - 8_000, endedAt: NOW - 2_000 })],
			"24h",
			"local-bots",
			NOW,
		)!;
		expect(pureBot).toHaveLength(1);
		expect(pureBot[0]?.avgDuration).toBe(6_000);
	});

	it("caps mergeErrorsData output to limit (default 100) keeping the newest rows", () => {
		const baseErrors: ErrorRow[] = Array.from({ length: 60 }, (_, idx) => ({
			entryId: `sess-${idx}`,
			sessionFile: "s.jsonl",
			folder: "/proj",
			model: "claude-sonnet-4-6",
			provider: "anthropic",
			timestamp: NOW - (120 - idx) * 1_000,
			stopReason: "error",
			errorMessage: `session err ${idx}`,
			usage: { totalTokens: 10 },
		}));
		const botFailedRuns: BotUsageRunRecord[] = Array.from({ length: 60 }, (_, idx) =>
			makeRun({
				id: `bot-err-${idx}`,
				state: "failed",
				error: `bot err ${idx}`,
				createdAt: NOW - (60 - idx) * 1_000,
				startedAt: NOW - (60 - idx) * 1_000,
				endedAt: NOW - (60 - idx) * 1_000,
			}),
		);

		const defaultCapped = mergeErrorsData(baseErrors, botFailedRuns, "24h", "all", NOW)!;
		expect(defaultCapped).toHaveLength(100);
		expect(defaultCapped[0]?.entryId).toBe("bot-local-bot-err-59");
		expect(defaultCapped[99]?.entryId).toBe("sess-20");

		const customCapped = mergeErrorsData(baseErrors, botFailedRuns, "24h", "all", NOW, 5)!;
		expect(customCapped).toHaveLength(5);
		expect(customCapped.map(e => e.entryId)).toEqual([
			"bot-local-bot-err-59",
			"bot-local-bot-err-58",
			"bot-local-bot-err-57",
			"bot-local-bot-err-56",
			"bot-local-bot-err-55",
		]);
	});
});
