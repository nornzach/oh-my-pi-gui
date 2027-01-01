/**
 * Batches agent session events and coalesces high-frequency sidecar streaming
 * delta frames (`terminalFrame`, `btwFrame`, `subagentFrame`, `liveFrame`) so
 * token/PTY/progress bursts never flood Chromium IPC.
 *
 * Ordering invariants:
 * - Never drops `message_update` or lifecycle events.
 * - Drops intermediate `tool_execution_update` only under extreme backpressure.
 * - Lifecycle frames (`terminal_opened`/`exit`/`closed`, `btw_record`/`aside`/`restore`,
 *   `subagent_lifecycle`, `live_phase`/`end`/final transcript) flush pending deltas
 *   synchronously BEFORE forwarding the lifecycle frame.
 */
import type { BotEvent } from "../shared/bot-protocol";
import type {
	AgentSessionEvent,
	RpcBtwAsideDeltaFrame,
	RpcBtwDeltaFrame,
	RpcBtwFrame,
	RpcLiveFrame,
	RpcLiveLevelsFrame,
	RpcLiveTranscriptFrame,
	RpcTerminalFrame,
	RpcTerminalOutputFrame,
	SubagentEventFrame,
	SubagentFrame,
	SubagentProgressFrame,
} from "../shared/rpc-types";

const BATCH_INTERVAL_MS = 32;
const MAX_BUFFER_SIZE = 1000;

/** 60fps coalescing window for visible tabs in visible, non-minimized windows. */
export const FOREGROUND_FRAME_INTERVAL_MS = 16;
/** Relaxed coalescing window for background tabs or minimized/hidden windows. */
export const BACKGROUND_FRAME_INTERVAL_MS = 200;
/** Per-terminal character cap before forcing an immediate chunk flush. */
const MAX_COALESCED_TERMINAL_CHARS = 128 * 1024;
const MAX_SUBAGENT_EVENT_BUFFER = 500;

type FlushCallback = (events: AgentSessionEvent[]) => void;

export class EventBatcher {
	#pending: AgentSessionEvent[] = [];
	/** Maps `toolCallId` -> index in `#pending` of the latest coalescable `tool_execution_update`. */
	#pendingToolUpdateIndex = new Map<string, number>();
	#scheduled = false;
	#flush: FlushCallback;
	#disposed = false;
	#flushTimer: NodeJS.Timeout | null = null;

	constructor(flush: FlushCallback) {
		this.#flush = flush;
	}

	push(event: AgentSessionEvent): void {
		if (this.#disposed) return;

		if (event.type === "tool_execution_update") {
			const existingIndex = this.#pendingToolUpdateIndex.get(event.toolCallId);
			if (existingIndex !== undefined) {
				// Replace the prior pending snapshot in-place so only the latest
				// partialResult crosses IPC per 32ms window for this toolCallId.
				this.#pending[existingIndex] = event;
				return;
			}
			// Backpressure: drop new intermediate tool_execution_update if buffer is full
			if (this.#pending.length >= MAX_BUFFER_SIZE) {
				return;
			}
			this.#pendingToolUpdateIndex.set(event.toolCallId, this.#pending.length);
			this.#pending.push(event);
		} else {
			if (
				event.type === "tool_execution_start" ||
				event.type === "tool_execution_end" ||
				event.type === "tool_stream_update"
			) {
				this.#pendingToolUpdateIndex.delete(event.toolCallId);
			}
			this.#pending.push(event);
		}

		if (!this.#scheduled) {
			this.#scheduled = true;
			this.#flushTimer = setTimeout(() => this.#doFlush(), BATCH_INTERVAL_MS);
		}
	}

	#doFlush(): void {
		if (this.#flushTimer !== null) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		this.#scheduled = false;
		if (this.#pending.length === 0 || this.#disposed) return;
		const batch = this.#pending;
		this.#pending = [];
		this.#pendingToolUpdateIndex.clear();
		this.#flush(batch);
	}

	/** Flush immediately (e.g., on sidecar disconnect). */
	flushNow(): void {
		if (this.#pending.length > 0) {
			this.#doFlush();
		}
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#flushTimer !== null) {
			clearTimeout(this.#flushTimer);
			this.#flushTimer = null;
		}
		this.#scheduled = false;
		this.#pending = [];
		this.#pendingToolUpdateIndex.clear();
	}
}

export interface SidecarFrameCoalescerCallbacks {
	/** True when the owning tab is in the background or its window is hidden/minimized. */
	isBackgrounded: () => boolean;
	onTerminalFrame: (frame: RpcTerminalFrame) => void;
	onBtwFrame: (frame: RpcBtwFrame) => void;
	onSubagentFrame: (frame: SubagentFrame) => void;
	onLiveFrame: (frame: RpcLiveFrame) => void;
}

/**
 * Coalesces high-frequency streaming delta frames per tab at a 16ms foreground
 * cadence (or 200ms when backgrounded/minimized) while keeping 100% compatible
 * single-frame IPC payloads and strict ordering before lifecycle frames.
 */
export class SidecarFrameCoalescer {
	readonly #callbacks: SidecarFrameCoalescerCallbacks;
	#terminalOutputs = new Map<string, RpcTerminalOutputFrame>();
	#btwDeltas = new Map<string, RpcBtwDeltaFrame>();
	#btwAsideDeltas = new Map<string, RpcBtwAsideDeltaFrame>();
	#subagentProgress = new Map<string, SubagentProgressFrame>();
	#subagentEvents: SubagentEventFrame[] = [];
	#liveLevels: RpcLiveLevelsFrame | null = null;
	#liveTranscripts = new Map<string, RpcLiveTranscriptFrame>();

	#lightTimer: NodeJS.Timeout | null = null;
	#lightIntervalMs = 0;
	#fullTimer: NodeJS.Timeout | null = null;
	#fullIntervalMs = 0;
	#disposed = false;

	constructor(callbacks: SidecarFrameCoalescerCallbacks) {
		this.#callbacks = callbacks;
	}

	#targetIntervalMs(): number {
		return this.#callbacks.isBackgrounded() ? BACKGROUND_FRAME_INTERVAL_MS : FOREGROUND_FRAME_INTERVAL_MS;
	}

	#scheduleLight(): void {
		if (this.#disposed) return;
		const intervalMs = this.#targetIntervalMs();
		if (this.#lightTimer !== null) {
			if (intervalMs >= this.#lightIntervalMs) return;
			clearTimeout(this.#lightTimer);
			this.#lightTimer = null;
		}
		this.#lightIntervalMs = intervalMs;
		this.#lightTimer = setTimeout(() => {
			this.#lightTimer = null;
			this.#lightIntervalMs = 0;
			this.#flushLight();
		}, intervalMs);
	}

	#scheduleFull(): void {
		if (this.#disposed) return;
		const intervalMs = this.#targetIntervalMs();
		if (this.#fullTimer !== null) {
			if (intervalMs >= this.#fullIntervalMs) return;
			clearTimeout(this.#fullTimer);
			this.#fullTimer = null;
		}
		this.#fullIntervalMs = intervalMs;
		this.#fullTimer = setTimeout(() => {
			this.#fullTimer = null;
			this.#fullIntervalMs = 0;
			this.#flushFullInternal();
		}, intervalMs);
	}

	pushTerminal(frame: RpcTerminalFrame): void {
		if (this.#disposed) return;
		if (frame.type === "terminal_output") {
			const prev = this.#terminalOutputs.get(frame.terminalId);
			if (!prev) {
				if (frame.data.length >= MAX_COALESCED_TERMINAL_CHARS) {
					this.#callbacks.onTerminalFrame(frame);
					return;
				}
				this.#terminalOutputs.set(frame.terminalId, frame);
				this.#scheduleLight();
				return;
			}
			// Duplicate or older chunk already covered by `prev.seq`.
			if (frame.seq <= prev.seq) return;
			const frameStart = frame.seq - frame.data.length;
			if (frameStart <= prev.seq) {
				const suffix = frameStart === prev.seq ? frame.data : frame.data.slice(prev.seq - frameStart);
				const merged: RpcTerminalOutputFrame = {
					type: "terminal_output",
					terminalId: frame.terminalId,
					data: prev.data + suffix,
					seq: frame.seq,
				};
				if (merged.data.length >= MAX_COALESCED_TERMINAL_CHARS) {
					this.#terminalOutputs.delete(frame.terminalId);
					this.#callbacks.onTerminalFrame(merged);
					return;
				}
				this.#terminalOutputs.set(frame.terminalId, merged);
				this.#scheduleLight();
				return;
			}
			// Sequence gap: emit `prev` unmerged so `seq - data.length` remains exact.
			this.#terminalOutputs.delete(frame.terminalId);
			this.#callbacks.onTerminalFrame(prev);
			this.#terminalOutputs.set(frame.terminalId, frame);
			this.#scheduleLight();
			return;
		}

		const terminalId = frame.type === "terminal_opened" ? frame.terminal.terminalId : frame.terminalId;
		this.#flushTerminalId(terminalId);
		this.#callbacks.onTerminalFrame(frame);
	}

	pushBtw(frame: RpcBtwFrame): void {
		if (this.#disposed) return;
		if (frame.type === "btw_delta") {
			const prev = this.#btwDeltas.get(frame.recordId);
			this.#btwDeltas.set(
				frame.recordId,
				prev ? { type: "btw_delta", recordId: frame.recordId, delta: prev.delta + frame.delta } : frame,
			);
			this.#scheduleLight();
			return;
		}
		if (frame.type === "btw_aside_delta") {
			const prev = this.#btwAsideDeltas.get(frame.asideId);
			this.#btwAsideDeltas.set(
				frame.asideId,
				prev ? { type: "btw_aside_delta", asideId: frame.asideId, delta: prev.delta + frame.delta } : frame,
			);
			this.#scheduleLight();
			return;
		}
		this.#flushBtw();
		this.#callbacks.onBtwFrame(frame);
	}

	pushSubagent(frame: SubagentFrame): void {
		if (this.#disposed) return;
		if (frame.type === "subagent_progress") {
			const id = frame.payload.progress?.id;
			if (!id) {
				this.#callbacks.onSubagentFrame(frame);
				return;
			}
			const prev = this.#subagentProgress.get(id);
			const merged: SubagentProgressFrame = prev
				? {
						type: "subagent_progress",
						payload: {
							...frame.payload,
							assignment: frame.payload.assignment ?? prev.payload.assignment,
							sessionFile: frame.payload.sessionFile ?? prev.payload.sessionFile,
							parentToolCallId: frame.payload.parentToolCallId ?? prev.payload.parentToolCallId,
							parentSubagentId: frame.payload.parentSubagentId ?? prev.payload.parentSubagentId,
							compactionBoundaries:
								frame.payload.compactionBoundaries !== undefined
									? frame.payload.compactionBoundaries
									: prev.payload.compactionBoundaries,
							progress: {
								...frame.payload.progress,
								description: frame.payload.progress.description ?? prev.payload.progress.description,
							},
						},
					}
				: frame;
			this.#subagentProgress.set(id, merged);
			this.#scheduleFull();
			return;
		}
		if (frame.type === "subagent_event") {
			if (
				this.#subagentEvents.length >= MAX_SUBAGENT_EVENT_BUFFER &&
				frame.payload.event?.type === "tool_execution_update"
			) {
				return;
			}
			this.#subagentEvents.push(frame);
			this.#scheduleFull();
			return;
		}
		this.#flushSubagent();
		this.#callbacks.onSubagentFrame(frame);
	}

	pushLive(frame: RpcLiveFrame): void {
		if (this.#disposed) return;
		if (frame.type === "live_levels") {
			this.#liveLevels = frame;
			this.#scheduleFull();
			return;
		}
		if (frame.type === "live_transcript") {
			const key = `${frame.role}:${frame.turn}`;
			if (frame.final) {
				this.#liveTranscripts.delete(key);
				this.#flushLive();
				this.#callbacks.onLiveFrame(frame);
				return;
			}
			if (frame.text) {
				this.#liveTranscripts.set(key, frame);
				this.#scheduleFull();
			}
			return;
		}
		this.#flushLive();
		this.#callbacks.onLiveFrame(frame);
	}

	#flushTerminalId(terminalId: string): void {
		const pending = this.#terminalOutputs.get(terminalId);
		if (!pending) return;
		this.#terminalOutputs.delete(terminalId);
		this.#callbacks.onTerminalFrame(pending);
	}

	#flushTerminals(): void {
		if (this.#terminalOutputs.size === 0) return;
		const batch = [...this.#terminalOutputs.values()];
		this.#terminalOutputs.clear();
		for (const frame of batch) this.#callbacks.onTerminalFrame(frame);
	}

	#flushBtw(): void {
		if (this.#btwDeltas.size > 0) {
			const deltas = [...this.#btwDeltas.values()];
			this.#btwDeltas.clear();
			for (const frame of deltas) this.#callbacks.onBtwFrame(frame);
		}
		if (this.#btwAsideDeltas.size > 0) {
			const asideDeltas = [...this.#btwAsideDeltas.values()];
			this.#btwAsideDeltas.clear();
			for (const frame of asideDeltas) this.#callbacks.onBtwFrame(frame);
		}
	}

	#flushSubagent(): void {
		if (this.#subagentProgress.size > 0) {
			const batch = [...this.#subagentProgress.values()];
			this.#subagentProgress.clear();
			for (const frame of batch) this.#callbacks.onSubagentFrame(frame);
		}
		if (this.#subagentEvents.length > 0) {
			const events = this.#subagentEvents;
			this.#subagentEvents = [];
			for (const frame of events) this.#callbacks.onSubagentFrame(frame);
		}
	}

	#flushLive(): void {
		if (this.#liveLevels !== null) {
			const levels = this.#liveLevels;
			this.#liveLevels = null;
			this.#callbacks.onLiveFrame(levels);
		}
		if (this.#liveTranscripts.size > 0) {
			const transcripts = [...this.#liveTranscripts.values()];
			this.#liveTranscripts.clear();
			for (const frame of transcripts) this.#callbacks.onLiveFrame(frame);
		}
	}

	#flushLight(): void {
		if (this.#disposed) return;
		this.#flushTerminals();
		this.#flushBtw();
	}

	#flushFullInternal(): void {
		if (this.#disposed) return;
		this.#flushSubagent();
		this.#flushLive();
	}

	/** Flush visible-tab-only channels (`subagent`, `live`) immediately before detaching full wiring. */
	flushFull(): void {
		if (this.#fullTimer !== null) {
			clearTimeout(this.#fullTimer);
			this.#fullTimer = null;
			this.#fullIntervalMs = 0;
		}
		this.#flushFullInternal();
	}

	/** Flush all buffered delta frames immediately (tab activation, window restore, settle, disconnect). */
	flushNow(): void {
		if (this.#lightTimer !== null) {
			clearTimeout(this.#lightTimer);
			this.#lightTimer = null;
			this.#lightIntervalMs = 0;
		}
		this.#flushLight();
		this.flushFull();
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#lightTimer !== null) {
			clearTimeout(this.#lightTimer);
			this.#lightTimer = null;
		}
		if (this.#fullTimer !== null) {
			clearTimeout(this.#fullTimer);
			this.#fullTimer = null;
		}
		this.#terminalOutputs.clear();
		this.#btwDeltas.clear();
		this.#btwAsideDeltas.clear();
		this.#subagentProgress.clear();
		this.#subagentEvents = [];
		this.#liveLevels = null;
		this.#liveTranscripts.clear();
	}
}

type BotDeltaEvent = Extract<BotEvent, { type: "message.delta" | "group.delta" }>;

export interface BotEventCoalescerOptions {
	/** True when all target windows are minimized/hidden (switches to 200ms background cadence). */
	isBackgrounded?: () => boolean;
	foregroundIntervalMs?: number;
	backgroundIntervalMs?: number;
}

/**
 * Coalesces high-frequency local-bot streaming delta frames (`message.delta`,
 * `group.delta`) per `(botId/groupId, runId)` at an adaptive cadence (16 ms
 * when any target window is visible/unminimized, 200 ms when all windows are
 * minimized/hidden), flushing pending deltas synchronously before any
 * non-delta event (`message.created`, `tool.started`, `tool.ended`,
 * `run.updated`, `approval.requested`, …) so renderer state transitions stay
 * strictly ordered and no deltas are dropped.
 */
export class BotEventCoalescer {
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
		optionsOrIntervalMs: number | BotEventCoalescerOptions = FOREGROUND_FRAME_INTERVAL_MS,
	) {
		this.#emit = emit;
		if (typeof optionsOrIntervalMs === "number") {
			this.#isBackgrounded = null;
			this.#foregroundIntervalMs = optionsOrIntervalMs;
			this.#backgroundIntervalMs = optionsOrIntervalMs;
		} else {
			this.#isBackgrounded = optionsOrIntervalMs.isBackgrounded ?? null;
			this.#foregroundIntervalMs = optionsOrIntervalMs.foregroundIntervalMs ?? FOREGROUND_FRAME_INTERVAL_MS;
			this.#backgroundIntervalMs = optionsOrIntervalMs.backgroundIntervalMs ?? BACKGROUND_FRAME_INTERVAL_MS;
		}
	}

	push(event: BotEvent): void {
		if (this.#disposed) return;
		if (event.type === "message.delta") {
			const key = `m:${event.botId}:${event.runId}:${event.threadId ?? ""}`;
			const prev = this.#pending.get(key);
			if (event.replace) {
				this.#pending.set(key, event);
			} else if (prev && prev.type === "message.delta") {
				this.#pending.set(key, { ...prev, delta: prev.delta + event.delta });
			} else {
				this.#pending.set(key, event);
			}
			this.#schedule();
			return;
		}
		if (event.type === "group.delta") {
			const key = `g:${event.groupId}:${event.botId}:${event.runId}`;
			const prev = this.#pending.get(key);
			if (event.replace) {
				this.#pending.set(key, event);
			} else if (prev && prev.type === "group.delta") {
				this.#pending.set(key, { ...prev, delta: prev.delta + event.delta });
			} else {
				this.#pending.set(key, event);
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
		for (const event of batch) this.#emit(event);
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
