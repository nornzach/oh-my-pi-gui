import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEvent } from "../bot-protocol";
import {
	BotDeltaCoalescer,
	BotEventCoalescer,
	BotSequencedDeltaCoalescer,
	type BotSequencedEventEnvelope,
} from "./event-coalescer";

describe("BotDeltaCoalescer & BotSequencedDeltaCoalescer (W2-09)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("coalesces message.delta and group.delta per key at 16ms and flushes synchronously before non-delta events", () => {
		vi.useFakeTimers();
		const emitted: BotEvent[] = [];
		const coalescer = new BotDeltaCoalescer(ev => emitted.push(ev), 16);

		expect(BotEventCoalescer).toBe(BotDeltaCoalescer);

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", threadId: "t1", delta: "Hel" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", threadId: "t1", delta: "lo" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", threadId: "t2", delta: "Branch" });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "Hi " });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "team" });
		expect(emitted).toHaveLength(0);
		expect(coalescer.pendingCount).toBe(3);

		// Non-delta event MUST flush all pending deltas synchronously BEFORE emitting itself
		coalescer.push({ type: "bot.deleted", botId: "b9" });
		expect(coalescer.pendingCount).toBe(0);
		expect(emitted).toEqual([
			{ type: "message.delta", botId: "b1", runId: "r1", threadId: "t1", delta: "Hello" },
			{ type: "message.delta", botId: "b1", runId: "r1", threadId: "t2", delta: "Branch" },
			{ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "Hi team" },
			{ type: "bot.deleted", botId: "b9" },
		]);

		// Timer cadence flushes remaining deltas after 16ms
		emitted.length = 0;
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r3", delta: "a" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r3", delta: "b" });
		vi.advanceTimersByTime(15);
		expect(emitted).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(emitted).toEqual([{ type: "message.delta", botId: "b1", runId: "r3", delta: "ab" }]);

		coalescer.dispose();
	});

	it("supersedes pending delta and flushes synchronously on replace: true, and supports adaptive background cadence", () => {
		vi.useFakeTimers();
		let backgrounded = true;
		const emitted: BotEvent[] = [];
		const coalescer = new BotDeltaCoalescer(ev => emitted.push(ev), {
			isBackgrounded: () => backgrounded,
			foregroundIntervalMs: 16,
			backgroundIntervalMs: 200,
		});

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "stale draft" });
		vi.advanceTimersByTime(100);
		expect(emitted).toHaveLength(0);

		// Switching to foreground shortens active timer to 16ms on next push
		backgrounded = false;
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: " +more" });
		vi.advanceTimersByTime(16);
		expect(emitted).toEqual([{ type: "message.delta", botId: "b1", runId: "r1", delta: "stale draft +more" }]);

		// replace: true supersedes queued partial delta and flushes synchronously immediately
		emitted.length = 0;
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r2", delta: "partial" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r2", delta: "FINAL", replace: true });
		expect(emitted).toEqual([{ type: "message.delta", botId: "b1", runId: "r2", delta: "FINAL", replace: true }]);
		expect(coalescer.pendingCount).toBe(0);

		// dispose cancels pending timer and drops further pushes
		emitted.length = 0;
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r3", delta: "ignored" });
		coalescer.dispose();
		vi.advanceTimersByTime(500);
		coalescer.push({ type: "bot.deleted", botId: "b1" });
		expect(emitted).toHaveLength(0);
	});

	it("BotSequencedDeltaCoalescer coalesces only seq === 0 deltas and flushes synchronously before any seq > 0 envelope", () => {
		vi.useFakeTimers();
		const sent: BotSequencedEventEnvelope[] = [];
		const coalescer = new BotSequencedDeltaCoalescer(env => sent.push(env), 16);

		coalescer.push({
			seq: 0,
			event: { type: "message.delta", botId: "b1", runId: "r1", delta: "one " },
		});
		coalescer.push({
			seq: 0,
			event: { type: "message.delta", botId: "b1", runId: "r1", delta: "two" },
		});
		expect(sent).toHaveLength(0);

		// Any seq > 0 state frame MUST flush pending seq === 0 deltas first to preserve exact stream ordering
		coalescer.push({
			seq: 42,
			event: { type: "bot.deleted", botId: "b2" },
		});
		expect(sent).toEqual([
			{ seq: 0, event: { type: "message.delta", botId: "b1", runId: "r1", delta: "one two" } },
			{ seq: 42, event: { type: "bot.deleted", botId: "b2" } },
		]);

		// Even a delta envelope carrying seq > 0 is never coalesced/delayed
		sent.length = 0;
		coalescer.push({
			seq: 43,
			event: { type: "message.delta", botId: "b1", runId: "r1", delta: "sequenced" },
		});
		expect(sent).toEqual([
			{ seq: 43, event: { type: "message.delta", botId: "b1", runId: "r1", delta: "sequenced" } },
		]);

		// replace: true flushes immediately
		sent.length = 0;
		coalescer.push({
			seq: 0,
			event: { type: "group.delta", groupId: "g1", botId: "b1", runId: "r5", delta: "draft" },
		});
		coalescer.push({
			seq: 0,
			event: { type: "group.delta", groupId: "g1", botId: "b1", runId: "r5", delta: "clean", replace: true },
		});
		expect(sent).toEqual([
			{
				seq: 0,
				event: { type: "group.delta", groupId: "g1", botId: "b1", runId: "r5", delta: "clean", replace: true },
			},
		]);

		coalescer.dispose();
	});
});
