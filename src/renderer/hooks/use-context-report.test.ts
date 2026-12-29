import { describe, expect, it, vi } from "vitest";
import type { ContextCategoryBreakdown, RpcCommand, RpcContextReportResult, RpcResponse } from "../../shared/rpc-types";
import { createTabRpc } from "../lib/tab-rpc";
import { fetchContextData } from "./use-context-report";

const BREAKDOWN: ContextCategoryBreakdown = {
	contextWindow: 200_000,
	usedTokens: 80_000,
	autoCompactBufferTokens: 30_000,
	freeTokens: 90_000,
	thresholdTokens: 170_000,
	categories: [
		{ id: "system-prompt", label: "System Prompt", tokens: 5_000 },
		{ id: "instruction-files", label: "Instruction Files", tokens: 1_000 },
		{ id: "skills", label: "Skills", tokens: 0 },
		{ id: "built-in-tools", label: "Built-in Tools", tokens: 10_000 },
		{ id: "custom-tools", label: "Custom Tools", tokens: 4_000 },
		{ id: "user-messages", label: "User / Developer Messages", tokens: 15_000 },
		{ id: "assistant-messages", label: "Assistant Messages", tokens: 20_000 },
		{ id: "assistant-thinking", label: "Assistant Thinking", tokens: 5_000 },
		{ id: "tool-calls", label: "Tool Calls", tokens: 8_000 },
		{ id: "tool-output", label: "Tool Output", tokens: 12_000 },
	],
};

const REPORT: RpcContextReportResult = {
	contextWindow: 200_000,
	model: "claude-sonnet-4-6",
	breakdown: {
		anchored: true,
		contextWindow: 200_000,
		usedTokens: 80_000,
		systemPromptTokens: 5_000,
		systemContextTokens: 0,
		instructionFilesTokens: 1_000,
		systemToolsTokens: 14_000,
		skillsTokens: 0,
		messagesTokens: 60_000,
	},
};

describe("fetchContextData", () => {
	it("returns both 10-category breakdown and legacy report when both commands succeed", async () => {
		const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_context_breakdown") {
				return { type: "response", command: "get_context_breakdown", success: true, data: BREAKDOWN };
			}
			return { type: "response", command: "get_context_report", success: true, data: REPORT };
		});
		const result = await fetchContextData(createTabRpc(command));
		expect(result.error).toBeNull();
		expect(result.breakdown).toEqual(BREAKDOWN);
		expect(result.report).toEqual(REPORT);
	});

	it("gracefully falls back to get_context_report when get_context_breakdown errors on unknown window or old sidecar", async () => {
		const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_context_breakdown") {
				return {
					type: "response",
					command: "get_context_breakdown",
					success: false,
					error: "Unknown command: get_context_breakdown",
				};
			}
			return { type: "response", command: "get_context_report", success: true, data: REPORT };
		});
		const result = await fetchContextData(createTabRpc(command));
		expect(result.error).toBeNull();
		expect(result.breakdown).toBeNull();
		expect(result.report).toEqual(REPORT);
	});

	it("returns the 10-category breakdown without error even when get_context_report fails", async () => {
		const command = vi.fn(async (cmd: RpcCommand): Promise<RpcResponse> => {
			if (cmd.type === "get_context_breakdown") {
				return { type: "response", command: "get_context_breakdown", success: true, data: BREAKDOWN };
			}
			return { type: "response", command: "get_context_report", success: false, error: "report failed" };
		});
		const result = await fetchContextData(createTabRpc(command));
		expect(result.error).toBeNull();
		expect(result.breakdown).toEqual(BREAKDOWN);
		expect(result.report).toBeNull();
	});

	it("surfaces an error only when both get_context_breakdown and get_context_report fail", async () => {
		const command = vi.fn(
			async (cmd: RpcCommand): Promise<RpcResponse> => ({
				type: "response",
				command: cmd.type,
				success: false,
				error: `${cmd.type} offline`,
			}),
		);
		const result = await fetchContextData(createTabRpc(command));
		expect(result.breakdown).toBeNull();
		expect(result.report).toBeNull();
		expect(result.error).toBe("get_context_report offline");
	});
});
