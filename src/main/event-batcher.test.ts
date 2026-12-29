import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEvent } from "../shared/bot-protocol";
import type { AgentProgress, AgentSessionEvent, SubagentFrame } from "../shared/rpc-types";
import { BotEventCoalescer, EventBatcher, SidecarFrameCoalescer } from "./event-batcher";

afterEach(() => {
	vi.useRealTimers();
});

describe("EventBatcher", () => {
	it("coalesces consecutive tool_execution_update events per toolCallId while preserving lifecycle order", () => {
		vi.useFakeTimers();
		const flushed: AgentSessionEvent[][] = [];
		const batcher = new EventBatcher(batch => flushed.push(batch));

		batcher.push({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "ls" } });
		batcher.push({
			type: "tool_execution_update",
			toolCallId: "tc-1",
			toolName: "bash",
			args: {},
			partialResult: { text: "step 1" },
		});
		batcher.push({ type: "tool_execution_start", toolCallId: "tc-2", toolName: "read", args: {} });
		batcher.push({
			type: "tool_execution_update",
			toolCallId: "tc-2",
			toolName: "read",
			args: {},
			partialResult: { text: "other-1" },
		});
		batcher.push({
			type: "tool_execution_update",
			toolCallId: "tc-1",
			toolName: "bash",
			args: {},
			partialResult: { text: "step 2" },
		});
		batcher.push({
			type: "tool_execution_update",
			toolCallId: "tc-1",
			toolName: "bash",
			args: {},
			partialResult: { text: "step 3" },
		});
		batcher.push({
			type: "tool_execution_update",
			toolCallId: "tc-2",
			toolName: "read",
			args: {},
			partialResult: { text: "other-2" },
		});
		batcher.push({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", result: { ok: true } });

		expect(flushed).toEqual([]);
		vi.advanceTimersByTime(32);

		expect(flushed).toHaveLength(1);
		expect(flushed[0]).toEqual([
			{ type: "tool_execution_start", toolCallId: "tc-1", toolName: "bash", args: { command: "ls" } },
			{
				type: "tool_execution_update",
				toolCallId: "tc-1",
				toolName: "bash",
				args: {},
				partialResult: { text: "step 3" },
			},
			{ type: "tool_execution_start", toolCallId: "tc-2", toolName: "read", args: {} },
			{
				type: "tool_execution_update",
				toolCallId: "tc-2",
				toolName: "read",
				args: {},
				partialResult: { text: "other-2" },
			},
			{ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", result: { ok: true } },
		]);
		batcher.dispose();
	});

	it("never drops message_update or lifecycle events and flushes cleanly across windows", () => {
		vi.useFakeTimers();
		const flushed: AgentSessionEvent[][] = [];
		const batcher = new EventBatcher(batch => flushed.push(batch));

		batcher.push({ type: "agent_start" });
		batcher.push({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" },
		});
		batcher.push({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
		});
		batcher.push({ type: "agent_end" });

		batcher.flushNow();
		expect(flushed).toHaveLength(1);
		expect(flushed[0]?.map(e => e.type)).toEqual(["agent_start", "message_update", "message_update", "agent_end"]);
		batcher.dispose();
	});
});

describe("BotEventCoalescer", () => {
	it("coalesces message.delta and group.delta per (target, runId) over 16ms windows", () => {
		vi.useFakeTimers();
		const emitted: BotEvent[] = [];
		const coalescer = new BotEventCoalescer(event => emitted.push(event), 16);

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "Hel" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "lo " });
		coalescer.push({ type: "message.delta", botId: "b2", runId: "r2", delta: "Other" });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r3", delta: "Hi" });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r3", delta: "!" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "world" });

		expect(emitted).toEqual([]);
		vi.advanceTimersByTime(16);

		expect(emitted).toEqual([
			{ type: "message.delta", botId: "b1", runId: "r1", delta: "Hello world" },
			{ type: "message.delta", botId: "b2", runId: "r2", delta: "Other" },
			{ type: "group.delta", groupId: "g1", botId: "b1", runId: "r3", delta: "Hi!" },
		]);
		coalescer.dispose();
	});

	it("flushes pending deltas synchronously before any non-delta event", () => {
		vi.useFakeTimers();
		const emitted: BotEvent[] = [];
		const coalescer = new BotEventCoalescer(event => emitted.push(event), 16);

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "Thinking..." });
		coalescer.push({
			type: "tool.started",
			botId: "b1",
			runId: "r1",
			toolId: "t1",
			toolName: "bash",
			args: { command: "pwd" },
		});

		expect(emitted.map(e => e.type)).toEqual(["message.delta", "tool.started"]);
		expect(emitted[0]).toEqual({ type: "message.delta", botId: "b1", runId: "r1", delta: "Thinking..." });

		// No duplicate flush when the original 16ms timer would have fired.
		vi.advanceTimersByTime(32);
		expect(emitted).toHaveLength(2);
		coalescer.dispose();
	});

	it("drops buffered deltas cleanly on dispose()", () => {
		vi.useFakeTimers();
		const emitted: BotEvent[] = [];
		const coalescer = new BotEventCoalescer(event => emitted.push(event), 16);

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "partial" });
		coalescer.dispose();
		vi.advanceTimersByTime(50);

		expect(emitted).toEqual([]);
	});

	it("adapts cadence between 16ms foreground and 200ms background without dropping deltas and flushes on restore", () => {
		vi.useFakeTimers();
		let backgrounded = true;
		const emitted: BotEvent[] = [];
		const coalescer = new BotEventCoalescer(event => emitted.push(event), {
			isBackgrounded: () => backgrounded,
		});

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "A" });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "B" });
		vi.advanceTimersByTime(100);
		expect(emitted).toEqual([]);

		// Background cadence flushes after 200ms instead of dropping deltas.
		vi.advanceTimersByTime(100);
		expect(emitted).toEqual([{ type: "message.delta", botId: "b1", runId: "r1", delta: "AB" }]);

		// Pending background delta flushes immediately on window restore/show (`flushNow`).
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "C" });
		vi.advanceTimersByTime(50);
		expect(emitted).toHaveLength(1);
		backgrounded = false;
		coalescer.flushNow();
		expect(emitted).toHaveLength(2);
		expect(emitted[1]).toEqual({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "C" });

		// Foreground cadence flushes at 16ms.
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r3", delta: "D" });
		vi.advanceTimersByTime(16);
		expect(emitted).toHaveLength(3);
		expect(emitted[2]).toEqual({ type: "message.delta", botId: "b1", runId: "r3", delta: "D" });
		coalescer.dispose();
	});

	it("preserves replace: true when a shadow advisor refinement pass replaces a buffered delta", () => {
		vi.useFakeTimers();
		const emitted: BotEvent[] = [];
		const coalescer = new BotEventCoalescer(event => emitted.push(event), 16);

		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "Draft 1 " });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "Refined ", replace: true });
		coalescer.push({ type: "message.delta", botId: "b1", runId: "r1", delta: "answer." });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "Old" });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "New", replace: true });
		coalescer.push({ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "!" });

		vi.advanceTimersByTime(16);
		expect(emitted).toEqual([
			{ type: "message.delta", botId: "b1", runId: "r1", delta: "Refined answer.", replace: true },
			{ type: "group.delta", groupId: "g1", botId: "b1", runId: "r2", delta: "New!", replace: true },
		]);
		coalescer.dispose();
	});
});

function makeSubagentProgress(id: string, overrides: Partial<AgentProgress> = {}): AgentProgress {
	return {
		index: 0,
		id,
		agent: "explore",
		agentSource: "bundled",
		status: "running",
		task: "Inspect files",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 1,
		tokens: 100,
		cost: 0,
		durationMs: 10,
		...overrides,
	};
}

describe("SidecarFrameCoalescer", () => {
	it("preserves compactionBoundaries when omitted in newer subagent_progress frames and clears on explicit null", () => {
		vi.useFakeTimers();
		const subagentFrames: SubagentFrame[] = [];
		const coalescer = new SidecarFrameCoalescer({
			isBackgrounded: () => false,
			onTerminalFrame: () => {},
			onBtwFrame: () => {},
			onSubagentFrame: frame => subagentFrames.push(frame),
			onLiveFrame: () => {},
		});

		const initialBoundaries = { thresholdPercent: 80, speculationPercent: 65 };
		coalescer.pushSubagent({
			type: "subagent_progress",
			payload: {
				index: 0,
				agent: "explore",
				agentSource: "bundled",
				task: "Inspect files",
				compactionBoundaries: initialBoundaries,
				progress: makeSubagentProgress("sub-1", { tokens: 100 }),
			},
		});
		// Newer frame omits compactionBoundaries — must keep previous boundaries.
		coalescer.pushSubagent({
			type: "subagent_progress",
			payload: {
				index: 0,
				agent: "explore",
				agentSource: "bundled",
				task: "Inspect files",
				progress: makeSubagentProgress("sub-1", { tokens: 250 }),
			},
		});

		vi.advanceTimersByTime(16);
		expect(subagentFrames).toHaveLength(1);
		expect(subagentFrames[0]?.type).toBe("subagent_progress");
		if (subagentFrames[0]?.type === "subagent_progress") {
			expect(subagentFrames[0].payload.compactionBoundaries).toEqual(initialBoundaries);
			expect(subagentFrames[0].payload.progress.tokens).toBe(250);
		}

		// Explicit null clears previous boundaries within the same coalescing window.
		coalescer.pushSubagent({
			type: "subagent_progress",
			payload: {
				index: 0,
				agent: "explore",
				agentSource: "bundled",
				task: "Inspect files",
				compactionBoundaries: initialBoundaries,
				progress: makeSubagentProgress("sub-1", { tokens: 300 }),
			},
		});
		coalescer.pushSubagent({
			type: "subagent_progress",
			payload: {
				index: 0,
				agent: "explore",
				agentSource: "bundled",
				task: "Inspect files",
				compactionBoundaries: null,
				progress: makeSubagentProgress("sub-1", { tokens: 350 }),
			},
		});

		vi.advanceTimersByTime(16);
		expect(subagentFrames).toHaveLength(2);
		if (subagentFrames[1]?.type === "subagent_progress") {
			expect(subagentFrames[1].payload.compactionBoundaries).toBeNull();
			expect(subagentFrames[1].payload.progress.tokens).toBe(350);
		}

		coalescer.dispose();
	});
});
