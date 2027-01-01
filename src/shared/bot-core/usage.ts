/**
 * Token and USD cost telemetry accumulator shared by `local-bot` and `bot-host`.
 *
 * Extracts usage directly from `message_end` (`AssistantMessage.usage`) and supports
 * `get_session_stats` delta fallback when provider messages omit usage blocks.
 */
import { BOT_SILENT_SENTINEL_RE } from "../bot-message-preview";

export interface BotRunUsageSnapshot {
	model: string | null;
	provider: string | null;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
	turns: number;
}

export interface SessionStatsSample {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUsd?: number;
}

function finiteNonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function extractSessionStatsSample(data: unknown): SessionStatsSample | null {
	if (!data || typeof data !== "object") return null;
	const rec = data as Record<string, unknown>;
	const tokens = rec.tokens && typeof rec.tokens === "object" ? (rec.tokens as Record<string, unknown>) : rec;
	const inputTokens = finiteNonNeg(tokens.input ?? tokens.inputTokens);
	const outputTokens = finiteNonNeg(tokens.output ?? tokens.outputTokens);
	const cacheReadTokens = finiteNonNeg(tokens.cacheRead ?? tokens.cacheReadTokens);
	const cacheWriteTokens = finiteNonNeg(tokens.cacheWrite ?? tokens.cacheWriteTokens);
	const costRaw =
		typeof rec.cost === "number"
			? rec.cost
			: rec.cost && typeof rec.cost === "object"
				? (rec.cost as Record<string, unknown>).total
				: rec.costUsd;
	const costUsd = finiteNonNeg(costRaw);
	return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
}

export class BotRunUsageAccumulator {
	#model: string | null = null;
	#provider: string | null = null;
	#inputTokens = 0;
	#outputTokens = 0;
	#cacheReadTokens = 0;
	#cacheWriteTokens = 0;
	#costUsd = 0;
	#turns = 0;

	get costUsd(): number {
		return this.#costUsd;
	}

	get totalTokens(): number {
		return this.#inputTokens + this.#outputTokens + this.#cacheReadTokens + this.#cacheWriteTokens;
	}

	recordAssistantMessage(message: unknown): void {
		if (!message || typeof message !== "object") return;
		const rec = message as Record<string, unknown>;
		if (typeof rec.model === "string" && rec.model.trim()) this.#model = rec.model.trim();
		if (typeof rec.provider === "string" && rec.provider.trim()) this.#provider = rec.provider.trim();
		this.#turns += 1;
		const usage = rec.usage;
		if (!usage || typeof usage !== "object") return;
		const u = usage as Record<string, unknown>;
		this.#inputTokens += Math.round(finiteNonNeg(u.input ?? u.inputTokens));
		this.#outputTokens += Math.round(finiteNonNeg(u.output ?? u.outputTokens));
		this.#cacheReadTokens += Math.round(finiteNonNeg(u.cacheRead ?? u.cacheReadTokens));
		this.#cacheWriteTokens += Math.round(finiteNonNeg(u.cacheWrite ?? u.cacheWriteTokens));
		const costObj = u.cost;
		if (typeof costObj === "number") {
			this.#costUsd += finiteNonNeg(costObj);
		} else if (costObj && typeof costObj === "object") {
			this.#costUsd += finiteNonNeg((costObj as Record<string, unknown>).total);
		} else {
			this.#costUsd += finiteNonNeg(u.costUsd);
		}
	}

	applySessionStatsDelta(
		before: SessionStatsSample | null,
		after: SessionStatsSample | null,
		options?: { takeMax?: boolean },
	): void {
		if (!after) return;
		// Never apply lifetime session totals when `before` is missing under takeMax (prevents
		// billing an entire persistent --continue session's cumulative spend to a single run).
		if (options?.takeMax && !before) return;
		const deltaInput = Math.max(0, Math.round(finiteNonNeg(after.inputTokens) - finiteNonNeg(before?.inputTokens)));
		const deltaOutput = Math.max(
			0,
			Math.round(finiteNonNeg(after.outputTokens) - finiteNonNeg(before?.outputTokens)),
		);
		const deltaCacheRead = Math.max(
			0,
			Math.round(finiteNonNeg(after.cacheReadTokens) - finiteNonNeg(before?.cacheReadTokens)),
		);
		const deltaCacheWrite = Math.max(
			0,
			Math.round(finiteNonNeg(after.cacheWriteTokens) - finiteNonNeg(before?.cacheWriteTokens)),
		);
		const deltaCost = Math.max(0, finiteNonNeg(after.costUsd) - finiteNonNeg(before?.costUsd));

		if (options?.takeMax) {
			if (deltaInput + deltaOutput > this.#inputTokens + this.#outputTokens) {
				this.#inputTokens = deltaInput;
				this.#outputTokens = deltaOutput;
			}
			// Always reconcile cache tokens & USD cost independently so mid-run compaction never drops btw cache stats.
			this.#cacheReadTokens = Math.max(this.#cacheReadTokens, deltaCacheRead);
			this.#cacheWriteTokens = Math.max(this.#cacheWriteTokens, deltaCacheWrite);
			if (deltaCost > this.#costUsd) {
				this.#costUsd = deltaCost;
			}
			return;
		}
		if (this.totalTokens === 0) {
			this.#inputTokens = deltaInput;
			this.#outputTokens = deltaOutput;
			this.#cacheReadTokens = deltaCacheRead;
			this.#cacheWriteTokens = deltaCacheWrite;
		}
		if (this.#costUsd === 0) {
			this.#costUsd = deltaCost;
		}
	}

	snapshot(): BotRunUsageSnapshot {
		return {
			model: this.#model,
			provider: this.#provider,
			inputTokens: this.#inputTokens,
			outputTokens: this.#outputTokens,
			cacheReadTokens: this.#cacheReadTokens,
			cacheWriteTokens: this.#cacheWriteTokens,
			costUsd: Math.round(this.#costUsd * 1_000_000) / 1_000_000,
			turns: this.#turns,
		};
	}
}

export function isHeartbeatNoopReply(text: string): boolean {
	return BOT_SILENT_SENTINEL_RE.test(text.trim());
}
