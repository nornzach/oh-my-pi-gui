import type { BotContextUsageSnapshot } from "../bot-protocol";

export type ProviderCacheTtlTier = "anthropic-5m" | "anthropic-1h" | "openai-default" | "gemini-default" | "default";

export interface ProviderCacheTtlWindow {
	minIdleMs: number;
	maxIdleMs: number;
	tier: ProviderCacheTtlTier;
}

export interface CacheExpiryCompactionConfig {
	/** Trigger when context usage percent >= this threshold (default 70%). */
	percentThreshold: number;
	/** OR trigger when used tokens >= this threshold (default 100_000). */
	tokenThreshold: number;
	/** Explicit override for minimum idle window before pre-expiry compaction (otherwise derived per model TTL tier). */
	minIdleMs: number;
	/** Explicit override for maximum idle window before cache is considered cold (otherwise derived per model TTL tier). */
	maxIdleMs: number;
	/** Minimum cooldown between consecutive automatic compactions (default 10 min). */
	cooldownMs: number;
	/** If post-compaction percent remains >= this value across consecutive runs, trip circuit breaker (default 75%). */
	ineffectivePercentFloor: number;
	/** Consecutive failures or ineffective compactions before tripping breaker (default 2). */
	maxConsecutiveTrips: number;
}

export const DEFAULT_CACHE_EXPIRY_COMPACTION_CONFIG: CacheExpiryCompactionConfig = {
	percentThreshold: 70,
	tokenThreshold: 100_000,
	minIdleMs: 4.5 * 60_000,
	maxIdleMs: 9.5 * 60_000,
	cooldownMs: 10 * 60_000,
	ineffectivePercentFloor: 75,
	maxConsecutiveTrips: 2,
};

const OPENAI_MODEL_RE = /(?:^|[/:_-])(?:gpt|o1|o3|o4|codex)(?:$|[-_./:\d])/i;

/**
 * Resolves Provider/Model Prompt Cache TTL pre-compaction windows (M12):
 * - Anthropic (`claude` / `anthropic/`):
 *   - `extendedCache === true` -> 1-hour tier `[50m, 59m]`
 *   - standard 5-minute cache -> `[3.5m, 4.85m]` (fires strictly before the 5m TTL cliff)
 * - OpenAI / Codex (`openai/` / `gpt` / `o1` / `o3` / `o4` / `codex`): `[4.5m, 9.5m]`
 * - Gemini (`google/` / `gemini`): `[4.5m, 55m]` (implicit/context cache TTL ~60m)
 * - Default fallback: `[4.5m, 9.5m]` (fits safely before 10-minute idle eviction)
 */
export function resolveProviderCacheTtlWindow(
	modelId: string | null | undefined,
	extendedCache?: boolean,
): ProviderCacheTtlWindow {
	const normalized = (modelId ?? "").trim().toLowerCase();
	if (
		normalized.includes("claude") ||
		normalized.startsWith("anthropic/") ||
		normalized.startsWith("anthropic:") ||
		normalized.includes("/anthropic/")
	) {
		if (extendedCache === true) {
			return {
				minIdleMs: 50 * 60_000,
				maxIdleMs: 59 * 60_000,
				tier: "anthropic-1h",
			};
		}
		return {
			minIdleMs: 3.5 * 60_000,
			maxIdleMs: 4.85 * 60_000,
			tier: "anthropic-5m",
		};
	}

	if (
		normalized.startsWith("google/") ||
		normalized.startsWith("google:") ||
		normalized.includes("/google/") ||
		normalized.includes("gemini")
	) {
		return {
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 55 * 60_000,
			tier: "gemini-default",
		};
	}

	if (
		normalized.startsWith("openai/") ||
		normalized.startsWith("openai-codex/") ||
		normalized.startsWith("openai:") ||
		normalized.includes("/openai/") ||
		OPENAI_MODEL_RE.test(normalized)
	) {
		return {
			minIdleMs: 4.5 * 60_000,
			maxIdleMs: 9.5 * 60_000,
			tier: "openai-default",
		};
	}

	return {
		minIdleMs: 4.5 * 60_000,
		maxIdleMs: 9.5 * 60_000,
		tier: "default",
	};
}

export interface BotCompactionCircuitState {
	botId: string;
	lastActivityAt: number;
	lastAutoCompactAt: number | null;
	consecutiveFailures: number;
	consecutiveIneffective: number;
	circuitBroken: boolean;
	circuitBrokenReason: string | null;
	lastModelId: string | null;
}

export interface CompactionEvalInput {
	botId: string;
	usage: BotContextUsageSnapshot | null | undefined;
	now: number;
	isBusy: boolean;
	isQuarantined?: boolean;
	modelId?: string | null;
	/** True when Anthropic 1-hour extended prompt cache is enabled for this session. */
	extendedCache?: boolean;
}

/**
 * Pure deterministic policy + circuit breaker for M12 Cache-Expiry & Background Pre-Compaction.
 * Triggers silent compaction while prompt cache is still warm using provider/model TTL tiers
 * when usage crosses threshold and the bot has been idle near TTL, while tripping a circuit
 * breaker after 2 consecutive failures or 2 consecutive ineffective compactions (remaining >= 75%)
 * until reset or model change.
 */
export class BotCompactionPolicy {
	readonly #config: CacheExpiryCompactionConfig;
	readonly #hasExplicitMinIdle: boolean;
	readonly #hasExplicitMaxIdle: boolean;
	readonly #states = new Map<string, BotCompactionCircuitState>();

	constructor(config?: Partial<CacheExpiryCompactionConfig>) {
		this.#hasExplicitMinIdle = config?.minIdleMs !== undefined;
		this.#hasExplicitMaxIdle = config?.maxIdleMs !== undefined;
		this.#config = { ...DEFAULT_CACHE_EXPIRY_COMPACTION_CONFIG, ...config };
	}

	getState(botId: string): BotCompactionCircuitState | null {
		return this.#states.get(botId) ?? null;
	}

	recordActivity(botId: string, now = Date.now(), modelId?: string | null): void {
		const prev = this.#states.get(botId);
		const normalizedModel = modelId?.trim() || null;
		if (prev && normalizedModel && prev.lastModelId && prev.lastModelId !== normalizedModel) {
			// Switching to a new (potentially larger-window) model clears the circuit breaker!
			this.#states.set(botId, {
				botId,
				lastActivityAt: now,
				lastAutoCompactAt: prev.lastAutoCompactAt,
				consecutiveFailures: 0,
				consecutiveIneffective: 0,
				circuitBroken: false,
				circuitBrokenReason: null,
				lastModelId: normalizedModel,
			});
			return;
		}
		this.#states.set(botId, {
			botId,
			lastActivityAt: now,
			lastAutoCompactAt: prev?.lastAutoCompactAt ?? null,
			consecutiveFailures: prev?.consecutiveFailures ?? 0,
			consecutiveIneffective: prev?.consecutiveIneffective ?? 0,
			circuitBroken: prev?.circuitBroken ?? false,
			circuitBrokenReason: prev?.circuitBrokenReason ?? null,
			lastModelId: normalizedModel ?? prev?.lastModelId ?? null,
		});
	}

	resetBot(botId: string): void {
		this.#states.delete(botId);
	}

	shouldTriggerAutoCompaction(input: CompactionEvalInput): {
		trigger: boolean;
		reason: string;
		tier?: ProviderCacheTtlTier;
	} {
		if (input.isBusy) return { trigger: false, reason: "busy" };
		if (input.isQuarantined) return { trigger: false, reason: "quarantined" };
		const usage = input.usage;
		if (!usage || usage.compacting) return { trigger: false, reason: "no-usage" };
		const state = this.#states.get(input.botId);
		if (!state) return { trigger: false, reason: "no-activity" };

		const normalizedModel = input.modelId?.trim() || null;
		if (state.circuitBroken) {
			if (normalizedModel && state.lastModelId && normalizedModel !== state.lastModelId) {
				this.recordActivity(input.botId, state.lastActivityAt, normalizedModel);
			} else {
				return { trigger: false, reason: `circuit-broken:${state.circuitBrokenReason ?? "tripped"}` };
			}
		}

		const liveState = this.#states.get(input.botId)!;
		const meetsUsage =
			usage.percent >= this.#config.percentThreshold || usage.tokensUsed >= this.#config.tokenThreshold;
		if (!meetsUsage) return { trigger: false, reason: "below-threshold" };

		const effectiveModelId = normalizedModel ?? liveState.lastModelId ?? "";
		const ttlWindow = resolveProviderCacheTtlWindow(effectiveModelId, input.extendedCache);
		const minIdleMs = this.#hasExplicitMinIdle ? this.#config.minIdleMs : ttlWindow.minIdleMs;
		const maxIdleMs = this.#hasExplicitMaxIdle ? this.#config.maxIdleMs : ttlWindow.maxIdleMs;

		const idleMs = input.now - liveState.lastActivityAt;
		if (idleMs < minIdleMs) return { trigger: false, reason: "too-fresh", tier: ttlWindow.tier };
		if (idleMs > maxIdleMs) return { trigger: false, reason: "cache-already-expired", tier: ttlWindow.tier };

		if (liveState.lastAutoCompactAt !== null && input.now - liveState.lastAutoCompactAt < this.#config.cooldownMs) {
			return { trigger: false, reason: "cooldown", tier: ttlWindow.tier };
		}
		if (usage.lastCompactedAt && usage.lastCompactedAt >= liveState.lastActivityAt) {
			return { trigger: false, reason: "already-compacted-since-activity", tier: ttlWindow.tier };
		}

		return { trigger: true, reason: "cache-expiry-precompact", tier: ttlWindow.tier };
	}

	recordCompactionSuccess(botId: string, afterUsage: BotContextUsageSnapshot | null, now = Date.now()): void {
		const prev = this.#states.get(botId);
		const stillHigh = Boolean(afterUsage && afterUsage.percent >= this.#config.ineffectivePercentFloor);
		const nextIneffective = stillHigh ? (prev?.consecutiveIneffective ?? 0) + 1 : 0;
		const tripped = nextIneffective >= this.#config.maxConsecutiveTrips;
		this.#states.set(botId, {
			botId,
			lastActivityAt: prev?.lastActivityAt ?? now,
			lastAutoCompactAt: now,
			consecutiveFailures: 0,
			consecutiveIneffective: nextIneffective,
			circuitBroken: tripped,
			circuitBrokenReason: tripped
				? `Usage stayed >= ${this.#config.ineffectivePercentFloor}% after ${nextIneffective} compactions`
				: null,
			lastModelId: prev?.lastModelId ?? null,
		});
	}

	recordCompactionFailure(botId: string, now = Date.now()): void {
		const prev = this.#states.get(botId);
		const nextFailures = (prev?.consecutiveFailures ?? 0) + 1;
		const tripped = nextFailures >= this.#config.maxConsecutiveTrips;
		this.#states.set(botId, {
			botId,
			lastActivityAt: prev?.lastActivityAt ?? now,
			lastAutoCompactAt: now,
			consecutiveFailures: nextFailures,
			consecutiveIneffective: prev?.consecutiveIneffective ?? 0,
			circuitBroken: tripped,
			circuitBrokenReason: tripped ? `Failed ${nextFailures} consecutive auto-compactions` : null,
			lastModelId: prev?.lastModelId ?? null,
		});
	}
}
