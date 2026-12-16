import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../../shared/rpc-types";
import { foldWaitRuns } from "./wait-run";

function waitCall(id: string, timestamp: number): AgentMessage {
	return {
		role: "assistant",
		timestamp,
		content: [{ type: "toolCall", id, name: "wait", arguments: { timeout: 60 } }],
	};
}

function waitResult(toolCallId: string, details: Record<string, unknown>, timestamp: number): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "wait",
		timestamp,
		content: [{ type: "text", text: "wait result" }],
		details,
	};
}

function asyncNotify(
	reports: Array<{ type: string; id: string; lines: string[]; omitted?: number; stopped?: boolean }>,
	timestamp: number,
): AgentMessage {
	return {
		role: "custom",
		customType: "async-notify",
		timestamp,
		display: true,
		content: "",
		details: { reports },
	};
}

describe("foldWaitRuns", () => {
	it("folds interrupted wait + async-notify + follow-up wait into one surviving card", () => {
		const messages: AgentMessage[] = [
			waitCall("w1", 1_000),
			waitResult("w1", { interrupted: true, durationMs: 2_500, jobs: [{ id: "j1", status: "running" }] }, 3_500),
			asyncNotify([{ type: "job", id: "j1", lines: ["line 1"], omitted: 0 }], 3_510),
			waitCall("w2", 3_600),
			waitResult("w2", { interrupted: true, durationMs: 1_500, jobs: [{ id: "j1", status: "running" }] }, 5_100),
			asyncNotify([{ type: "job", id: "j1", lines: ["line 2"], omitted: 2, stopped: true }], 5_110),
			waitCall("w3", 5_200),
			waitResult("w3", { durationMs: 800, jobs: [{ id: "j1", status: "completed" }] }, 6_000),
		];

		const folded = foldWaitRuns(messages);
		const assistantWaitIds = folded.messages
			.filter(m => m.role === "assistant")
			.flatMap(m => (Array.isArray(m.content) ? m.content : []))
			.filter(b => b.type === "toolCall")
			.map(b => b.id);
		expect(assistantWaitIds).toEqual(["w3"]);
		expect(folded.messages.some(m => m.customType === "async-notify")).toBe(false);

		const run = folded.waitRuns.get("w3");
		expect(run).toEqual({
			waits: 3,
			earlierMs: 4_000,
			reports: [{ type: "job", id: "j1", lines: ["line 1", "line 2"], omitted: 2, stopped: true }],
		});
	});

	it("keeps standalone async-notify untouched when there is no open wait before it", () => {
		const messages: AgentMessage[] = [
			{ role: "user", timestamp: 100, content: "hi" },
			asyncNotify([{ type: "service", id: "srv", lines: ["ready"] }], 200),
		];
		const folded = foldWaitRuns(messages);
		expect(folded.messages).toHaveLength(2);
		expect(folded.waitRuns.size).toBe(0);
	});

	it("pairs repeated raw toolCallIds by occurrence and maps folded entryIds to the surviving wait", () => {
		const messages: AgentMessage[] = [
			{ ...waitCall("wait:0", 1_000), entryId: "e-w1" },
			waitResult("wait:0", { interrupted: true, durationMs: 1_000, jobs: [{ id: "j1", status: "running" }] }, 2_000),
			{ ...asyncNotify([{ type: "job", id: "j1", lines: ["ping"] }], 2_010), entryId: "e-n1" },
			{ ...waitCall("wait:0", 2_100), entryId: "e-w2" },
			waitResult("wait:0", { durationMs: 500, jobs: [{ id: "j1", status: "completed" }] }, 2_600),
		];
		const folded = foldWaitRuns(messages);
		expect(folded.messages.filter(m => m.role === "assistant")).toHaveLength(1);
		expect(folded.messages.some(m => m.customType === "async-notify")).toBe(false);
		expect(folded.foldedEntryIds.get("e-w1")).toBe("e-w2");
		expect(folded.foldedEntryIds.get("e-n1")).toBe("e-w2");
	});

	it("folds consecutive expired waits without absorbing async-notify into an expired wait", () => {
		const messages: AgentMessage[] = [
			waitCall("w1", 1_000),
			waitResult("w1", { expired: true, durationMs: 3_000 }, 4_000),
			waitCall("w2", 4_100),
			waitResult("w2", { durationMs: 1_000, jobs: [{ id: "j1", status: "completed" }] }, 5_100),
		];
		const folded = foldWaitRuns(messages);
		const assistantWaitIds = folded.messages
			.filter(m => m.role === "assistant")
			.flatMap(m => (Array.isArray(m.content) ? m.content : []))
			.filter(b => b.type === "toolCall")
			.map(b => b.id);
		expect(assistantWaitIds).toEqual(["w2"]);
		expect(folded.waitRuns.get("w2")).toEqual({ waits: 2, earlierMs: 3_000, reports: [] });

		// An async-notify after an expired wait stays separate rather than being swallowed into the expired card.
		const withNotify = foldWaitRuns([
			waitCall("w1", 1_000),
			waitResult("w1", { expired: true, durationMs: 3_000 }, 4_000),
			asyncNotify([{ type: "job", id: "j1", lines: ["done"] }], 4_050),
		]);
		expect(withNotify.messages.some(m => m.customType === "async-notify")).toBe(true);
	});
});
