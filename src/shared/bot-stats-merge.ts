/**
 * Pure, dependency-free aggregation and merging of Local & Remote Bot run usage
 * into the OMP Stats Dashboard views (`Overview`, `Models`, `Providers`, `Costs`,
 * `Projects`, `Errors`) and `UsageWindow` summaries.
 *
 * Keeps Bot JSONL sessions cleanly isolated from `~/.omp/agent/sessions/` while
 * giving the user one unified token/cost ledger across coding sessions and bots.
 */

import type { BotUsageRunRecord } from "./bot-protocol";
import type {
	AgentTypeRow,
	CostPoint,
	CostsData,
	ErrorRow,
	FolderRow,
	HourlyPoint,
	ModelRow,
	ModelSeriesPoint,
	ModelsData,
	OverviewData,
	ProviderRow,
	ProvidersData,
	TimePoint,
} from "./stats-types";

export type StatsRangeKey = "1h" | "24h" | "7d" | "30d" | "90d" | "all";
export type StatsSourceScope = "all" | "sessions" | "local-bots" | "remote-bots";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export interface BotUsageSummary {
	totalRuns: number;
	totalRequests: number;
	failedRuns: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	cacheRate: number;
	costUsd: number;
	localTokens: number;
	localCostUsd: number;
	localRuns: number;
	remoteTokens: number;
	remoteCostUsd: number;
	remoteRuns: number;
	byBot: Array<{
		key: string;
		botId: string;
		botName: string;
		source: "local" | "remote";
		runs: number;
		requests: number;
		totalTokens: number;
		costUsd: number;
	}>;
}

function safeNum(value: number | null | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function computeCacheRate(input: number, cacheRead: number, cacheWrite: number): number {
	const denom = safeNum(input) + safeNum(cacheRead) + safeNum(cacheWrite);
	return denom > 0 ? safeNum(cacheRead) / denom : 0;
}

export function statsRangeSinceMs(range: StatsRangeKey, now = Date.now()): number | null {
	switch (range) {
		case "1h":
			return now - HOUR_MS;
		case "24h":
			return now - DAY_MS;
		case "7d":
			return now - 7 * DAY_MS;
		case "30d":
			return now - 30 * DAY_MS;
		case "90d":
			return now - 90 * DAY_MS;
		case "all":
			return null;
	}
}

export function defaultStatsBucketMs(range: StatsRangeKey): number {
	switch (range) {
		case "1h":
			return 5 * 60_000;
		case "24h":
			return HOUR_MS;
		case "7d":
		case "30d":
		case "90d":
		case "all":
			return DAY_MS;
	}
}

export function localDayStartMs(ts: number): number {
	const d = new Date(ts);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

function bucketSeriesTimestamp(ts: number, range: StatsRangeKey): number {
	if (range === "1h" || range === "24h") {
		const stepMs = defaultStatsBucketMs(range);
		return Math.floor(ts / stepMs) * stepMs;
	}
	return localDayStartMs(ts);
}

function runTokens(run: BotUsageRunRecord): number {
	return (
		safeNum(run.inputTokens) +
		safeNum(run.outputTokens) +
		safeNum(run.cacheReadTokens) +
		safeNum(run.cacheWriteTokens)
	);
}

function runHasActivity(run: BotUsageRunRecord): boolean {
	return runTokens(run) > 0 || safeNum(run.costUsd) > 0 || run.state === "failed";
}

function runRequests(run: BotUsageRunRecord): number {
	if (typeof run.turns === "number" && Number.isFinite(run.turns) && run.turns > 0) {
		return Math.round(run.turns);
	}
	return 1;
}

function runDurationMs(run: BotUsageRunRecord): number | null {
	if (
		typeof run.startedAt === "number" &&
		Number.isFinite(run.startedAt) &&
		typeof run.endedAt === "number" &&
		Number.isFinite(run.endedAt) &&
		run.endedAt >= run.startedAt
	) {
		return run.endedAt - run.startedAt;
	}
	return null;
}

function runTimestamp(run: BotUsageRunRecord): number {
	if (typeof run.endedAt === "number" && Number.isFinite(run.endedAt)) return run.endedAt;
	if (typeof run.startedAt === "number" && Number.isFinite(run.startedAt)) return run.startedAt;
	return run.createdAt;
}

function normalizedModel(run: BotUsageRunRecord): string {
	return run.model?.trim() || "unknown";
}

function normalizedProvider(run: BotUsageRunRecord): string {
	return run.provider?.trim() || "unknown";
}

export function formatBotAgentTypeLabel(run: Pick<BotUsageRunRecord, "source" | "botName">): string {
	const scopeTag = run.source === "remote" ? "Remote" : "Local";
	const name = run.botName?.trim() || "Bot";
	return `Bot (${scopeTag}) · ${name}`;
}

export function formatBotFolderLabel(run: Pick<BotUsageRunRecord, "source" | "botName">): string {
	const scopeTag = run.source === "remote" ? "Remote" : "Local";
	const name = run.botName?.trim() || "Bot";
	return `[Bot · ${scopeTag}] ${name}`;
}

export function filterBotUsageRuns(
	runs: readonly BotUsageRunRecord[],
	scope: StatsSourceScope,
	sinceMs: number | null,
): BotUsageRunRecord[] {
	if (scope === "sessions") return [];
	return runs.filter(run => {
		if (scope === "local-bots" && run.source !== "local") return false;
		if (scope === "remote-bots" && run.source !== "remote") return false;
		if (!runHasActivity(run)) return false;
		if (sinceMs !== null && runTimestamp(run) < sinceMs) return false;
		return true;
	});
}

function mergeWeightedAvg(
	baseAvg: number | null | undefined,
	baseWeight: number,
	extraSum: number,
	extraWeight: number,
): number | null {
	const validBase = typeof baseAvg === "number" && Number.isFinite(baseAvg) && baseWeight > 0;
	if (validBase && extraWeight > 0) {
		return (baseAvg * baseWeight + extraSum) / (baseWeight + extraWeight);
	}
	if (validBase) return baseAvg;
	if (extraWeight > 0) return extraSum / extraWeight;
	return null;
}

export function summarizeBotUsage(runs: readonly BotUsageRunRecord[]): BotUsageSummary {
	let totalRuns = 0;
	let totalRequests = 0;
	let failedRuns = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let costUsd = 0;
	let localTokens = 0;
	let localCostUsd = 0;
	let localRuns = 0;
	let remoteTokens = 0;
	let remoteCostUsd = 0;
	let remoteRuns = 0;

	const byBotMap = new Map<
		string,
		{
			key: string;
			botId: string;
			botName: string;
			source: "local" | "remote";
			runs: number;
			requests: number;
			totalTokens: number;
			costUsd: number;
		}
	>();

	for (const run of runs) {
		if (!runHasActivity(run)) continue;
		const reqs = runRequests(run);
		const inp = safeNum(run.inputTokens);
		const out = safeNum(run.outputTokens);
		const cr = safeNum(run.cacheReadTokens);
		const cw = safeNum(run.cacheWriteTokens);
		const tok = inp + out + cr + cw;
		const cost = safeNum(run.costUsd);

		totalRuns += 1;
		totalRequests += reqs;
		if (run.state === "failed") failedRuns += 1;
		inputTokens += inp;
		outputTokens += out;
		cacheReadTokens += cr;
		cacheWriteTokens += cw;
		costUsd += cost;

		if (run.source === "remote") {
			remoteTokens += tok;
			remoteCostUsd += cost;
			remoteRuns += 1;
		} else {
			localTokens += tok;
			localCostUsd += cost;
			localRuns += 1;
		}

		const key = `${run.source}:${run.botId}`;
		const existing = byBotMap.get(key);
		if (existing) {
			existing.runs += 1;
			existing.requests += reqs;
			existing.totalTokens += tok;
			existing.costUsd += cost;
		} else {
			byBotMap.set(key, {
				key,
				botId: run.botId,
				botName: run.botName?.trim() || "Bot",
				source: run.source,
				runs: 1,
				requests: reqs,
				totalTokens: tok,
				costUsd: cost,
			});
		}
	}

	const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
	const byBot = [...byBotMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

	return {
		totalRuns,
		totalRequests,
		failedRuns,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		cacheRate: computeCacheRate(inputTokens, cacheReadTokens, cacheWriteTokens),
		costUsd,
		localTokens,
		localCostUsd,
		localRuns,
		remoteTokens,
		remoteCostUsd,
		remoteRuns,
		byBot,
	};
}

export function mergeOverviewData(
	base: OverviewData | null,
	runs: readonly BotUsageRunRecord[],
	range: StatsRangeKey,
	scope: StatsSourceScope,
	now = Date.now(),
): OverviewData | null {
	const includeBase = scope === "all" || scope === "sessions";
	const effectiveBase = includeBase ? base : null;
	const filteredRuns = filterBotUsageRuns(runs, scope, statsRangeSinceMs(range, now));

	if (scope === "sessions") return base;
	if (!effectiveBase && filteredRuns.length === 0) {
		return includeBase
			? null
			: {
					overall: {
						totalRequests: 0,
						successfulRequests: 0,
						failedRequests: 0,
						errorRate: 0,
						totalInputTokens: 0,
						totalOutputTokens: 0,
						totalCacheReadTokens: 0,
						totalCacheWriteTokens: 0,
						cacheRate: 0,
						totalCost: 0,
						avgDuration: null,
						avgTtft: null,
						avgTokensPerSecond: null,
					},
					byAgentType: [],
					timeSeries: [],
				};
	}

	const baseOverall = effectiveBase?.overall;
	let totalRequests = safeNum(baseOverall?.totalRequests);
	let successfulRequests = safeNum(baseOverall?.successfulRequests);
	let failedRequests = safeNum(baseOverall?.failedRequests);
	let totalInputTokens = safeNum(baseOverall?.totalInputTokens);
	let totalOutputTokens = safeNum(baseOverall?.totalOutputTokens);
	let totalCacheReadTokens = safeNum(baseOverall?.totalCacheReadTokens);
	let totalCacheWriteTokens = safeNum(baseOverall?.totalCacheWriteTokens);
	let totalCost = safeNum(baseOverall?.totalCost);

	let botDurationSum = 0;
	let botDurationCount = 0;

	const agentMap = new Map<string, AgentTypeRow>();
	for (const row of effectiveBase?.byAgentType ?? []) {
		agentMap.set(row.agentType, { ...row });
	}

	const baseSeries = effectiveBase?.timeSeries ?? [];
	const seriesMap = new Map<number, TimePoint>();
	for (const point of baseSeries) {
		if (!Number.isFinite(point.timestamp)) continue;
		seriesMap.set(point.timestamp, {
			timestamp: point.timestamp,
			requests: safeNum(point.requests),
			errors: safeNum(point.errors),
			tokens: safeNum(point.tokens),
			cost: safeNum(point.cost),
		});
	}

	for (const run of filteredRuns) {
		const reqs = runRequests(run);
		const failed = run.state === "failed" ? 1 : 0;
		const succeeded = Math.max(0, reqs - failed);
		const inp = safeNum(run.inputTokens);
		const out = safeNum(run.outputTokens);
		const cr = safeNum(run.cacheReadTokens);
		const cw = safeNum(run.cacheWriteTokens);
		const tok = inp + out + cr + cw;
		const cost = safeNum(run.costUsd);

		totalRequests += reqs;
		successfulRequests += succeeded;
		failedRequests += failed;
		totalInputTokens += inp;
		totalOutputTokens += out;
		totalCacheReadTokens += cr;
		totalCacheWriteTokens += cw;
		totalCost += cost;

		const dur = runDurationMs(run);
		if (dur !== null) {
			botDurationSum += dur;
			botDurationCount += 1;
		}

		const agentType = formatBotAgentTypeLabel(run);
		const existingAgent = agentMap.get(agentType);
		if (existingAgent) {
			existingAgent.totalRequests += reqs;
			existingAgent.totalInputTokens += inp;
			existingAgent.totalOutputTokens += out;
			existingAgent.totalCacheReadTokens += cr;
			existingAgent.totalCacheWriteTokens += cw;
			existingAgent.totalCost += cost;
		} else {
			agentMap.set(agentType, {
				agentType,
				totalRequests: reqs,
				totalInputTokens: inp,
				totalOutputTokens: out,
				totalCacheReadTokens: cr,
				totalCacheWriteTokens: cw,
				totalCost: cost,
			});
		}

		const bucketTs = bucketSeriesTimestamp(runTimestamp(run), range);
		const existingPoint = seriesMap.get(bucketTs);
		if (existingPoint) {
			existingPoint.requests += reqs;
			existingPoint.errors += failed;
			existingPoint.tokens += tok;
			existingPoint.cost += cost;
		} else {
			seriesMap.set(bucketTs, {
				timestamp: bucketTs,
				requests: reqs,
				errors: failed,
				tokens: tok,
				cost,
			});
		}
	}

	const avgDuration = mergeWeightedAvg(
		baseOverall?.avgDuration,
		safeNum(baseOverall?.totalRequests),
		botDurationSum,
		botDurationCount,
	);

	return {
		overall: {
			totalRequests,
			successfulRequests,
			failedRequests,
			errorRate: totalRequests > 0 ? failedRequests / totalRequests : 0,
			totalInputTokens,
			totalOutputTokens,
			totalCacheReadTokens,
			totalCacheWriteTokens,
			cacheRate: computeCacheRate(totalInputTokens, totalCacheReadTokens, totalCacheWriteTokens),
			totalCost,
			avgDuration,
			avgTtft: baseOverall?.avgTtft ?? null,
			avgTokensPerSecond: baseOverall?.avgTokensPerSecond ?? null,
		},
		byAgentType: [...agentMap.values()].sort(
			(a, b) => b.totalCost - a.totalCost || b.totalRequests - a.totalRequests,
		),
		timeSeries: [...seriesMap.values()].sort((a, b) => a.timestamp - b.timestamp),
	};
}

export function mergeModelsData(
	base: ModelsData | null,
	runs: readonly BotUsageRunRecord[],
	range: StatsRangeKey,
	scope: StatsSourceScope,
	now = Date.now(),
): ModelsData | null {
	const includeBase = scope === "all" || scope === "sessions";
	const effectiveBase = includeBase ? base : null;
	const filteredRuns = filterBotUsageRuns(runs, scope, statsRangeSinceMs(range, now));

	if (scope === "sessions") return base;
	if (!effectiveBase && filteredRuns.length === 0) {
		return includeBase ? null : { byModel: [], modelSeries: [], modelPerformanceSeries: [] };
	}

	const modelMap = new Map<
		string,
		{
			row: ModelRow;
			baseWeight: number;
			botDurSum: number;
			botDurCount: number;
		}
	>();

	for (const row of effectiveBase?.byModel ?? []) {
		const key = `${row.provider}\0${row.model}`;
		modelMap.set(key, {
			row: { ...row },
			baseWeight: safeNum(row.totalRequests),
			botDurSum: 0,
			botDurCount: 0,
		});
	}

	const baseSeries = effectiveBase?.modelSeries ?? [];
	const seriesMap = new Map<string, ModelSeriesPoint>();
	for (const p of baseSeries) {
		const key = `${p.timestamp}\0${p.provider}\0${p.model}`;
		seriesMap.set(key, { ...p });
	}

	for (const run of filteredRuns) {
		const model = normalizedModel(run);
		const provider = normalizedProvider(run);
		const reqs = runRequests(run);
		const failed = run.state === "failed" ? 1 : 0;
		const inp = safeNum(run.inputTokens);
		const out = safeNum(run.outputTokens);
		const cr = safeNum(run.cacheReadTokens);
		const cw = safeNum(run.cacheWriteTokens);
		const cost = safeNum(run.costUsd);
		const dur = runDurationMs(run);

		const key = `${provider}\0${model}`;
		let entry = modelMap.get(key);
		if (!entry) {
			entry = {
				row: {
					model,
					provider,
					totalRequests: 0,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 0,
					totalOutputTokens: 0,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					cacheRate: 0,
					totalCost: 0,
					avgDuration: null,
					avgTtft: null,
					avgTokensPerSecond: null,
				},
				baseWeight: 0,
				botDurSum: 0,
				botDurCount: 0,
			};
			modelMap.set(key, entry);
		}
		entry.row.totalRequests += reqs;
		entry.row.failedRequests += failed;
		entry.row.totalInputTokens += inp;
		entry.row.totalOutputTokens += out;
		entry.row.totalCacheReadTokens += cr;
		entry.row.totalCacheWriteTokens += cw;
		entry.row.totalCost += cost;
		if (dur !== null) {
			entry.botDurSum += dur;
			entry.botDurCount += 1;
		}

		const bucketTs = bucketSeriesTimestamp(runTimestamp(run), range);
		const sKey = `${bucketTs}\0${provider}\0${model}`;
		const existingPt = seriesMap.get(sKey);
		if (existingPt) {
			existingPt.requests += reqs;
		} else {
			seriesMap.set(sKey, { timestamp: bucketTs, model, provider, requests: reqs });
		}
	}

	const byModel: ModelRow[] = [...modelMap.values()].map(entry => {
		const row = entry.row;
		return {
			...row,
			errorRate: row.totalRequests > 0 ? row.failedRequests / row.totalRequests : 0,
			cacheRate: computeCacheRate(row.totalInputTokens, row.totalCacheReadTokens, row.totalCacheWriteTokens),
			avgDuration: mergeWeightedAvg(row.avgDuration, entry.baseWeight, entry.botDurSum, entry.botDurCount),
		};
	});

	return {
		byModel,
		modelSeries: [...seriesMap.values()].sort((a, b) => a.timestamp - b.timestamp),
		modelPerformanceSeries: effectiveBase?.modelPerformanceSeries ?? [],
	};
}

export function mergeProvidersData(
	base: ProvidersData | null,
	runs: readonly BotUsageRunRecord[],
	range: StatsRangeKey,
	scope: StatsSourceScope,
	now = Date.now(),
): ProvidersData | null {
	const includeBase = scope === "all" || scope === "sessions";
	const effectiveBase = includeBase ? base : null;
	const filteredRuns = filterBotUsageRuns(runs, scope, statsRangeSinceMs(range, now));

	if (scope === "sessions") return base;
	if (!effectiveBase && filteredRuns.length === 0) {
		return includeBase ? null : { providers: [], hourly: [], series: [] };
	}

	const providerMap = new Map<string, { row: ProviderRow; botModels: Set<string>; baseModels: number }>();
	for (const row of effectiveBase?.providers ?? []) {
		providerMap.set(row.provider, {
			row: { ...row },
			botModels: new Set(),
			baseModels: safeNum(row.models),
		});
	}

	const hourlyMap = new Map<string, HourlyPoint>();
	for (const point of effectiveBase?.hourly ?? []) {
		const key = `${point.provider}\0${point.hour}`;
		hourlyMap.set(key, { ...point });
	}

	for (const run of filteredRuns) {
		const provider = normalizedProvider(run);
		const model = normalizedModel(run);
		const reqs = runRequests(run);
		const failed = run.state === "failed" ? 1 : 0;
		const inp = safeNum(run.inputTokens);
		const out = safeNum(run.outputTokens);
		const cr = safeNum(run.cacheReadTokens);
		const cw = safeNum(run.cacheWriteTokens);
		const tok = inp + out + cr + cw;
		const cost = safeNum(run.costUsd);

		let entry = providerMap.get(provider);
		if (!entry) {
			entry = {
				row: {
					provider,
					totalRequests: 0,
					failedRequests: 0,
					models: 0,
					totalInputTokens: 0,
					totalOutputTokens: 0,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					totalTokens: 0,
					totalCost: 0,
					avgTokensPerSecond: null,
				},
				botModels: new Set(),
				baseModels: 0,
			};
			providerMap.set(provider, entry);
		}
		entry.row.totalRequests += reqs;
		entry.row.failedRequests += failed;
		entry.row.totalInputTokens += inp;
		entry.row.totalOutputTokens += out;
		entry.row.totalCacheReadTokens += cr;
		entry.row.totalCacheWriteTokens += cw;
		entry.row.totalTokens += tok;
		entry.row.totalCost += cost;
		entry.botModels.add(model);

		const hour = new Date(runTimestamp(run)).getHours();
		const hKey = `${provider}\0${hour}`;
		const existingHour = hourlyMap.get(hKey);
		if (existingHour) {
			existingHour.totalTokens += tok;
			existingHour.outputTokens += out;
			existingHour.requests += reqs;
		} else {
			hourlyMap.set(hKey, {
				provider,
				hour,
				totalTokens: tok,
				outputTokens: out,
				requests: reqs,
			});
		}
	}

	const providers: ProviderRow[] = [...providerMap.values()].map(entry => ({
		...entry.row,
		models: Math.max(entry.baseModels, entry.botModels.size),
	}));

	return {
		providers,
		hourly: [...hourlyMap.values()],
		series: effectiveBase?.series ?? [],
	};
}

export function mergeCostsData(
	base: CostsData | null,
	runs: readonly BotUsageRunRecord[],
	range: StatsRangeKey,
	scope: StatsSourceScope,
	now = Date.now(),
): CostsData | null {
	const includeBase = scope === "all" || scope === "sessions";
	const effectiveBase = includeBase ? base : null;
	const filteredRuns = filterBotUsageRuns(runs, scope, statsRangeSinceMs(range, now));

	if (scope === "sessions") return base;
	if (!effectiveBase && filteredRuns.length === 0) {
		return includeBase ? null : { costSeries: [] };
	}

	const baseSeries = effectiveBase?.costSeries ?? [];
	const pointMap = new Map<string, CostPoint>();
	for (const p of baseSeries) {
		const key = `${p.timestamp}\0${p.provider}\0${p.model}`;
		pointMap.set(key, { ...p });
	}

	for (const run of filteredRuns) {
		const provider = normalizedProvider(run);
		const model = normalizedModel(run);
		const reqs = runRequests(run);
		const cost = safeNum(run.costUsd);
		const bucketTs = localDayStartMs(runTimestamp(run));
		const key = `${bucketTs}\0${provider}\0${model}`;
		const existing = pointMap.get(key);
		if (existing) {
			existing.cost += cost;
			existing.costInput += cost;
			existing.requests += reqs;
		} else {
			pointMap.set(key, {
				timestamp: bucketTs,
				model,
				provider,
				cost,
				costInput: cost,
				costOutput: 0,
				costCacheRead: 0,
				costCacheWrite: 0,
				requests: reqs,
			});
		}
	}

	return {
		costSeries: [...pointMap.values()].sort((a, b) => a.timestamp - b.timestamp),
	};
}

export function mergeFoldersData(
	base: FolderRow[] | null,
	runs: readonly BotUsageRunRecord[],
	range: StatsRangeKey,
	scope: StatsSourceScope,
	now = Date.now(),
): FolderRow[] | null {
	const includeBase = scope === "all" || scope === "sessions";
	const effectiveBase = includeBase ? base : null;
	const filteredRuns = filterBotUsageRuns(runs, scope, statsRangeSinceMs(range, now));

	if (scope === "sessions") return base;
	if (!effectiveBase && filteredRuns.length === 0) {
		return includeBase ? null : [];
	}

	const folderMap = new Map<string, { row: FolderRow; baseWeight: number; durSum: number; durCount: number }>();
	for (const row of effectiveBase ?? []) {
		folderMap.set(row.folder, { row: { ...row }, baseWeight: safeNum(row.totalRequests), durSum: 0, durCount: 0 });
	}

	for (const run of filteredRuns) {
		const folder = formatBotFolderLabel(run);
		const reqs = runRequests(run);
		const failed = run.state === "failed" ? 1 : 0;
		const inp = safeNum(run.inputTokens);
		const out = safeNum(run.outputTokens);
		const cr = safeNum(run.cacheReadTokens);
		const cw = safeNum(run.cacheWriteTokens);
		const cost = safeNum(run.costUsd);
		const dur = runDurationMs(run);

		let entry = folderMap.get(folder);
		if (!entry) {
			entry = {
				row: {
					folder,
					totalRequests: 0,
					failedRequests: 0,
					errorRate: 0,
					totalInputTokens: 0,
					totalOutputTokens: 0,
					totalCacheReadTokens: 0,
					totalCacheWriteTokens: 0,
					totalCost: 0,
					avgDuration: null,
					avgTokensPerSecond: null,
				},
				baseWeight: 0,
				durSum: 0,
				durCount: 0,
			};
			folderMap.set(folder, entry);
		}
		entry.row.totalRequests += reqs;
		entry.row.failedRequests += failed;
		entry.row.totalInputTokens += inp;
		entry.row.totalOutputTokens += out;
		entry.row.totalCacheReadTokens += cr;
		entry.row.totalCacheWriteTokens += cw;
		entry.row.totalCost += cost;
		if (dur !== null) {
			entry.durSum += dur;
			entry.durCount += 1;
		}
	}

	return [...folderMap.values()].map(entry => {
		const row = entry.row;
		return {
			...row,
			errorRate: row.totalRequests > 0 ? row.failedRequests / row.totalRequests : 0,
			avgDuration: mergeWeightedAvg(row.avgDuration, entry.baseWeight, entry.durSum, entry.durCount),
		};
	});
}

export function mergeErrorsData(
	base: ErrorRow[] | null,
	runs: readonly BotUsageRunRecord[],
	range: StatsRangeKey,
	scope: StatsSourceScope,
	now = Date.now(),
	limit = 100,
): ErrorRow[] | null {
	const includeBase = scope === "all" || scope === "sessions";
	const effectiveBase = includeBase ? base : null;
	const filteredRuns = filterBotUsageRuns(runs, scope, statsRangeSinceMs(range, now)).filter(
		run => run.state === "failed",
	);

	if (scope === "sessions") return base;
	if (!effectiveBase && filteredRuns.length === 0) {
		return includeBase ? null : [];
	}

	const botErrors: ErrorRow[] = filteredRuns.map(run => ({
		entryId: `bot-${run.source}-${run.id}`,
		sessionFile: formatBotFolderLabel(run),
		folder: formatBotFolderLabel(run),
		model: normalizedModel(run),
		provider: normalizedProvider(run),
		timestamp: runTimestamp(run),
		stopReason: run.source === "remote" ? "remote_bot_error" : "local_bot_error",
		errorMessage: run.error?.trim() || null,
		usage: { totalTokens: runTokens(run) },
	}));

	const sorted = [...(effectiveBase ?? []), ...botErrors].sort((a, b) => b.timestamp - a.timestamp);
	return Number.isFinite(limit) && limit >= 0 ? sorted.slice(0, Math.floor(limit)) : sorted;
}
