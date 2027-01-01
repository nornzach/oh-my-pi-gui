import type { BotEvent } from "../bot-protocol";

export const DEFAULT_DELTA_COALESCE_FOREGROUND_MS = 16;
export const DEFAULT_DELTA_COALESCE_BACKGROUND_MS = 200;

export type BotDeltaEvent = Extract<BotEvent, { type: "message.delta" | "group.delta" }>;

export interface BotDeltaCoalescerOptions {
	/** Optional callback returning true when all target windows are minimized/hidden (switches to background cadence). */
	isBackgrounded?: () => boolean;
	/** Flush interval in milliseconds while visible/active (default: 16ms). */
	foregroundIntervalMs?: number;
	/** Flush interval in milliseconds while backgrounded (default: 200ms). */
	backgroundIntervalMs?: number;
}

export type BotEventCoalescerOptions = BotDeltaCoalescerOptions;

export interface BotSequencedEventEnvelope {
	seq: number;
	event: BotEvent;
}

function deltaCoalesceKey(event: BotDeltaEvent): string {
	if (event.type === "message.delta") {
		return `m:${event.botId}:${event.runId}:${event.threadId ?? ""}`;
	}
	return `g:${event.groupId}:${event.botId}:${event.runId}`;
}

function mergeDeltaEvent(prev: BotDeltaEvent | undefined, next: BotDeltaEvent): BotDeltaEvent {
	if (next.replace || !prev || prev.type !== next.type) {
		return next;
	}
	if (prev.type === "message.delta" && next.type === "message.delta") {
		return { ...prev, delta: prev.delta + next.delta };
	}
	if (prev.type === "group.delta" && next.type === "group.delta") {
		return { ...prev, delta: prev.delta + next.delta };
	}
	return next;
}

/**
 * Coalesces high-frequency streaming delta frames (`message.delta`, `group.delta`)
 * per `(botId/groupId, runId, threadId)` at a 16ms foreground cadence (or adaptive
 * 200ms background cadence), flushing pending deltas synchronously BEFORE any
 * non-delta event or `replace: true` delta so state transitions remain strictly
 * ordered and lossless.
 */
export class BotDeltaCoalescer {
	readonly #emit: (event: BotEvent) => void;
	readonly #isBackgrounded: (() => boolean) | null;
	readonly #foregroundIntervalMs: number;
	readonly #backgroundIntervalMs: number;
	#pending = new Map<string, BotDeltaEvent>();
	#timer: NodeJS.Timeout | null = null;
	#timerIntervalMs = 0;
	#disposed = false;

	constructor(
		emit: (event: BotEvent) => void,
		optionsOrIntervalMs: number | BotDeltaCoalescerOptions = DEFAULT_DELTA_COALESCE_FOREGROUND_MS,
	) {
		this.#emit = emit;
		if (typeof optionsOrIntervalMs === "number") {
			const safeMs = Math.max(1, Math.floor(optionsOrIntervalMs));
			this.#isBackgrounded = null;
			this.#foregroundIntervalMs = safeMs;
			this.#backgroundIntervalMs = safeMs;
		} else {
			this.#isBackgrounded = optionsOrIntervalMs.isBackgrounded ?? null;
			this.#foregroundIntervalMs = Math.max(
				1,
				Math.floor(optionsOrIntervalMs.foregroundIntervalMs ?? DEFAULT_DELTA_COALESCE_FOREGROUND_MS),
			);
			this.#backgroundIntervalMs = Math.max(
				1,
				Math.floor(optionsOrIntervalMs.backgroundIntervalMs ?? DEFAULT_DELTA_COALESCE_BACKGROUND_MS),
			);
		}
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	push(event: BotEvent): void {
		if (this.#disposed) return;
		if (event.type === "message.delta" || event.type === "group.delta") {
			const key = deltaCoalesceKey(event);
			const prev = this.#pending.get(key);
			this.#pending.set(key, mergeDeltaEvent(prev, event));
			if (event.replace) {
				this.flushNow();
				return;
			}
			this.#schedule();
			return;
		}
		this.flushNow();
		this.#emit(event);
	}

	flushNow(): void {
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
			this.#timerIntervalMs = 0;
		}
		if (this.#pending.size === 0 || this.#disposed) return;
		const batch = [...this.#pending.values()];
		this.#pending.clear();
		for (const event of batch) {
			this.#emit(event);
		}
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
			this.#timerIntervalMs = 0;
		}
		this.#pending.clear();
	}

	#targetIntervalMs(): number {
		return this.#isBackgrounded?.() ? this.#backgroundIntervalMs : this.#foregroundIntervalMs;
	}

	#schedule(): void {
		if (this.#disposed) return;
		const intervalMs = this.#targetIntervalMs();
		if (this.#timer !== null) {
			if (intervalMs >= this.#timerIntervalMs) return;
			clearTimeout(this.#timer);
			this.#timer = null;
		}
		this.#timerIntervalMs = intervalMs;
		this.#timer = setTimeout(() => {
			this.#timer = null;
			this.#timerIntervalMs = 0;
			this.flushNow();
		}, intervalMs);
		this.#timer.unref?.();
	}
}

/** Backwards-compatible alias matching `src/main/event-batcher.ts`. */
export const BotEventCoalescer = BotDeltaCoalescer;

/**
 * Sequence-aware delta coalescer for WebSocket broadcast pipelines (`bot-host/server.ts`).
 *
 * Only coalesces ephemeral delta envelopes (`seq === 0` with `message.delta`/`group.delta`).
 * Any envelope with `seq > 0`, any non-delta event, or any `replace: true` delta triggers
 * a synchronous flush of pending ephemeral deltas first, preserving strict ordering and
 * 100% lossless `afterSeq` reconnect replay.
 */
export class BotSequencedDeltaCoalescer<TEnvelope extends BotSequencedEventEnvelope = BotSequencedEventEnvelope> {
	readonly #emit: (envelope: TEnvelope) => void;
	readonly #intervalMs: number;
	#pending = new Map<string, TEnvelope>();
	#timer: NodeJS.Timeout | null = null;
	#disposed = false;

	constructor(emit: (envelope: TEnvelope) => void, intervalMs = DEFAULT_DELTA_COALESCE_FOREGROUND_MS) {
		this.#emit = emit;
		this.#intervalMs = Math.max(1, Math.floor(intervalMs));
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	push(envelope: TEnvelope): void {
		if (this.#disposed) return;
		const { seq, event } = envelope;
		if (seq === 0 && (event.type === "message.delta" || event.type === "group.delta")) {
			const key = deltaCoalesceKey(event);
			const prev = this.#pending.get(key);
			const prevDelta =
				prev && (prev.event.type === "message.delta" || prev.event.type === "group.delta") ? prev.event : undefined;
			const mergedEvent = mergeDeltaEvent(prevDelta, event);
			this.#pending.set(key, { ...envelope, event: mergedEvent });
			if (event.replace) {
				this.flushNow();
				return;
			}
			this.#schedule();
			return;
		}
		this.flushNow();
		this.#emit(envelope);
	}

	flushNow(): void {
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
		if (this.#pending.size === 0 || this.#disposed) return;
		const batch = [...this.#pending.values()];
		this.#pending.clear();
		for (const envelope of batch) {
			this.#emit(envelope);
		}
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
		this.#pending.clear();
	}

	#schedule(): void {
		if (this.#disposed || this.#timer !== null) return;
		this.#timer = setTimeout(() => {
			this.#timer = null;
			this.flushNow();
		}, this.#intervalMs);
		this.#timer.unref?.();
	}
}
