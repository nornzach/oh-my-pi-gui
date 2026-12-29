/**
 * subagents store refresh(): the get_subagents poll MERGES instead of
 * replacing — the RPC registry deletes completed/failed agents on their
 * terminal lifecycle frame, so a wholesale replace would vanish finished
 * agents from the UI mid-poll. Live rows absent from the fetch are released.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse, SubagentSnapshot } from "../../shared/rpc-types";
import { useSubagentsStore } from "./subagents";

const getSubagents = vi.fn();
(globalThis as Record<string, unknown>).window = { omp: { rpc: { getSubagents } } };

function snap(overrides: Partial<SubagentSnapshot>): SubagentSnapshot {
	return { id: "a1", index: 1, agent: "scout", status: "running", lastUpdate: Date.now(), ...overrides };
}

function ok(subagents: SubagentSnapshot[]): RpcResponse {
	return { type: "response", command: "get_subagents", success: true, data: { subagents } };
}

afterEach(() => {
	getSubagents.mockReset();
	useSubagentsStore.getState().reset();
});

describe("subagents store refresh", () => {
	it("keeps completion and new workers received while an older roster is in flight", async () => {
		useSubagentsStore.getState().setSnapshots([snap({ id: "done", status: "running" })]);
		const pending = Promise.withResolvers<RpcResponse>();
		getSubagents.mockReturnValueOnce(pending.promise);
		const refreshing = useSubagentsStore.getState().refresh();
		for (const [id, status] of [
			["done", "completed"],
			["new", "started"],
		] as const) {
			useSubagentsStore.getState().applyFrame({
				type: "subagent_lifecycle",
				payload: { id, index: 1, agent: "scout", agentSource: "bundled", status },
			});
		}
		pending.resolve({
			type: "response",
			command: "get_subagents",
			success: true,
			data: {
				subagents: [snap({ id: "done", status: "running" })],
			},
		});
		await refreshing;
		expect(useSubagentsStore.getState().subagents.get("done")?.status).toBe("completed");
		expect(useSubagentsStore.getState().subagents.get("new")?.status).toBe("running");
	});

	it("rejects out-of-order rosters and a poll arriving after a session reset", async () => {
		const older = Promise.withResolvers<RpcResponse>();
		getSubagents.mockReturnValueOnce(older.promise).mockResolvedValueOnce(ok([snap({ id: "a1", status: "parked" })]));
		const first = useSubagentsStore.getState().refresh();
		await useSubagentsStore.getState().refresh({ force: true });
		older.resolve({
			type: "response",
			command: "get_subagents",
			success: true,
			data: { subagents: [snap({ status: "running" })] },
		});
		await first;
		expect(useSubagentsStore.getState().subagents.get("a1")?.status).toBe("parked");
		const retired = Promise.withResolvers<RpcResponse>();
		getSubagents.mockReturnValueOnce(retired.promise);
		const resetting = useSubagentsStore.getState().refresh();
		useSubagentsStore.getState().reset();
		retired.resolve({
			type: "response",
			command: "get_subagents",
			success: true,
			data: { subagents: [snap({ status: "running" })] },
		});
		await resetting;
		expect([...useSubagentsStore.getState().subagents.values()]).toEqual([]);
	});

	it("deduplicates concurrent refreshes and skips state updates when snapshots are unchanged", async () => {
		const pending = Promise.withResolvers<RpcResponse>();
		const initial = snap({ id: "a1", status: "running", lastUpdate: 1000 });
		useSubagentsStore.getState().setSnapshots([initial]);
		const mapBefore = useSubagentsStore.getState().subagents;
		getSubagents.mockReturnValueOnce(pending.promise);

		const p1 = useSubagentsStore.getState().refresh();
		const p2 = useSubagentsStore.getState().refresh();
		expect(getSubagents).toHaveBeenCalledTimes(1);

		pending.resolve({
			type: "response",
			command: "get_subagents",
			success: true,
			data: { subagents: [{ ...initial }] },
		});
		await Promise.all([p1, p2]);
		expect(useSubagentsStore.getState().subagents).toBe(mapBefore);
		expect(useSubagentsStore.getState().subagents.get("a1")).toBe(initial);
	});

	it("maps a claimed-running row without a live turn to a cancellable stale status", () => {
		useSubagentsStore.getState().setSnapshots([snap({ id: "zombie", status: "running", live: false })]);
		expect(useSubagentsStore.getState().subagents.get("zombie")).toMatchObject({
			status: "stale",
			live: false,
		});
	});

	it("keeps rows where they were first seen, adding new ones after them", async () => {
		// The roster reads this order as spawn order; a poll must not reshuffle it.
		for (const id of ["zed", "amy"]) {
			useSubagentsStore.getState().applyFrame({
				type: "subagent_lifecycle",
				payload: { id, index: 0, agent: "scout", agentSource: "bundled", status: "started" },
			});
		}
		getSubagents.mockResolvedValueOnce(ok([snap({ id: "amy" }), snap({ id: "zed" }), snap({ id: "new" })]));

		await useSubagentsStore.getState().refresh();

		expect([...useSubagentsStore.getState().subagents.keys()]).toEqual(["zed", "amy", "new"]);
	});

	it("merges: keeps forgotten terminal rows, drops released live rows, updates the rest", async () => {
		useSubagentsStore
			.getState()
			.setSnapshots([
				snap({ id: "done", status: "completed" }),
				snap({ id: "live", status: "running", task: "old label" }),
				snap({ id: "stale", status: "running" }),
			]);
		getSubagents.mockResolvedValue(ok([snap({ id: "live", status: "parked", task: "new label" })]));

		await useSubagentsStore.getState().refresh();

		const subagents = useSubagentsStore.getState().subagents;
		expect(subagents.get("done")?.status).toBe("completed");
		expect(subagents.has("stale")).toBe(false);
		expect(subagents.get("live")?.status).toBe("parked");
		expect(subagents.get("live")?.task).toBe("new label");
	});

	it("never blanks a populated label when the fetch row lacks it", async () => {
		useSubagentsStore.getState().setSnapshots([
			snap({
				id: "live",
				status: "running",
				task: "rendered template",
				assignment: "raw task",
				description: "Worker",
				sessionFile: "/tmp/a.jsonl",
				progress: {
					index: 1,
					id: "live",
					agent: "scout",
					agentSource: "bundled",
					status: "running",
					task: "rendered template",
					recentTools: [],
					recentOutput: [],
					toolCount: 0,
					requests: 1,
					tokens: 0,
					cost: 0,
					durationMs: 19_800,
					resolvedModel: "openai/gpt-5.2",
				},
			}),
		]);
		// Bare AgentRegistry ref row: no task/assignment/description/progress.
		getSubagents.mockResolvedValue(ok([snap({ id: "live", status: "parked" })]));

		await useSubagentsStore.getState().refresh();

		const row = useSubagentsStore.getState().subagents.get("live");
		expect(row?.status).toBe("parked");
		expect(row?.task).toBe("rendered template");
		expect(row?.assignment).toBe("raw task");
		expect(row?.description).toBe("Worker");
		expect(row?.sessionFile).toBe("/tmp/a.jsonl");
		expect(row?.progress?.durationMs).toBe(19_800);
		expect(row?.progress?.resolvedModel).toBe("openai/gpt-5.2");
	});

	it("records why the roster could not be read and clears it on the next good fetch", async () => {
		// An empty roster after a failed read is not the same claim as "nothing
		// spawned": the hub and the DAG can only tell those apart from the store.
		getSubagents.mockResolvedValueOnce({
			type: "response",
			command: "get_subagents",
			success: false,
			error: "boom",
		});
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().error).toBe("boom");

		getSubagents.mockRejectedValueOnce(new Error("the list is unavailable"));
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().error).toBe("the list is unavailable");

		getSubagents.mockResolvedValueOnce(ok([snap({ id: "a1", status: "running" })]));
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().error).toBeNull();
	});

	it("failed fetch leaves frame-driven state untouched", async () => {
		useSubagentsStore.getState().setSnapshots([snap({ id: "live", status: "running" })]);
		getSubagents.mockResolvedValue({ type: "response", command: "get_subagents", success: false, error: "boom" });
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents.has("live")).toBe(true);

		getSubagents.mockRejectedValue(new Error("sidecar gone"));
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents.has("live")).toBe(true);
	});

	it("never coalesces onto inFlightRefresh when expect or force is provided, and never shares a conditional refresh", async () => {
		const p1 = Promise.withResolvers<RpcResponse>();
		const p2 = Promise.withResolvers<RpcResponse>();
		getSubagents.mockReturnValueOnce(p1.promise).mockReturnValueOnce(p2.promise);

		const unconditional = useSubagentsStore.getState().refresh();
		const conditional = useSubagentsStore.getState().refresh({ expect: () => true });
		expect(getSubagents).toHaveBeenCalledTimes(2);

		p2.resolve(ok([snap({ id: "from-expect", status: "parked" })]));
		p1.resolve(ok([snap({ id: "from-stale", status: "running" })]));
		await Promise.all([unconditional, conditional]);
		expect(useSubagentsStore.getState().subagents.has("from-expect")).toBe(true);
		expect(useSubagentsStore.getState().subagents.has("from-stale")).toBe(false);

		// A conditional refresh whose expect() later returns false must not swallow a concurrent unconditional refresh.
		const p3 = Promise.withResolvers<RpcResponse>();
		const p4 = Promise.withResolvers<RpcResponse>();
		getSubagents.mockReturnValueOnce(p3.promise).mockReturnValueOnce(p4.promise);
		const staleConditional = useSubagentsStore.getState().refresh({ expect: () => false });
		const freshUnconditional = useSubagentsStore.getState().refresh();
		expect(getSubagents).toHaveBeenCalledTimes(4);

		p3.resolve(ok([snap({ id: "ignored", status: "running" })]));
		p4.resolve(ok([snap({ id: "kept", status: "running" })]));
		await Promise.all([staleConditional, freshUnconditional]);
		expect(useSubagentsStore.getState().subagents.has("kept")).toBe(true);
		expect(useSubagentsStore.getState().subagents.has("ignored")).toBe(false);
	});

	it("detects rolling-buffer changes and additional progress fields in progressShallowEqual", async () => {
		const baseProgress = {
			index: 1,
			id: "live",
			agent: "scout",
			agentSource: "bundled" as const,
			status: "running" as const,
			task: "inspect",
			recentTools: [
				{ tool: "read", args: "a.ts", endMs: 10 },
				{ tool: "grep", args: "foo", endMs: 20 },
			],
			recentOutput: ["line-1", "line-2"],
			toolCount: 2,
			requests: 1,
			tokens: 100,
			cost: 0.01,
			durationMs: 500,
			currentToolIntent: "Inspecting A",
			modelOverride: ["openai/gpt-5.2"],
			modelRole: "smol",
			extractedToolData: { yield: [{ ok: true }] },
		};
		const initial = snap({ id: "live", status: "running", lastUpdate: 1000, progress: baseProgress });
		useSubagentsStore.getState().setSnapshots([initial]);

		// Identical deserialized payload keeps reference identity.
		const beforeSame = useSubagentsStore.getState().subagents;
		getSubagents.mockResolvedValueOnce(
			ok([
				snap({
					id: "live",
					status: "running",
					lastUpdate: 1000,
					progress: {
						...baseProgress,
						recentTools: baseProgress.recentTools.map(item => ({ ...item })),
						recentOutput: [...baseProgress.recentOutput],
						modelOverride: ["openai/gpt-5.2"],
						extractedToolData: { yield: [{ ok: true }] },
					},
				}),
			]),
		);
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents).toBe(beforeSame);

		// Rolling buffer shift (same length 2, new newest/oldest entries) triggers an update.
		getSubagents.mockResolvedValueOnce(
			ok([
				snap({
					id: "live",
					status: "running",
					lastUpdate: 1000,
					progress: {
						...baseProgress,
						recentTools: [
							{ tool: "grep", args: "foo", endMs: 20 },
							{ tool: "edit", args: "b.ts", endMs: 30 },
						],
					},
				}),
			]),
		);
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents.get("live")?.progress?.recentTools[1]?.tool).toBe("edit");

		// Rolling output shift (same length 2) triggers an update.
		getSubagents.mockResolvedValueOnce(
			ok([
				snap({
					id: "live",
					status: "running",
					lastUpdate: 1000,
					progress: {
						...baseProgress,
						recentOutput: ["line-2", "line-3"],
					},
				}),
			]),
		);
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents.get("live")?.progress?.recentOutput[1]).toBe("line-3");

		// currentToolIntent, extractedToolData, modelOverride, and modelRole changes all trigger updates.
		for (const patch of [
			{ currentToolIntent: "Inspecting B" },
			{ extractedToolData: { yield: [{ ok: false }] } },
			{ modelOverride: ["anthropic/claude-sonnet"] },
			{ modelRole: "slow" },
		]) {
			const mapBefore = useSubagentsStore.getState().subagents;
			const curProgress = mapBefore.get("live")!.progress!;
			getSubagents.mockResolvedValueOnce(
				ok([snap({ id: "live", status: "running", lastUpdate: 1000, progress: { ...curProgress, ...patch } })]),
			);
			await useSubagentsStore.getState().refresh();
			expect(useSubagentsStore.getState().subagents).not.toBe(mapBefore);
		}
	});

	it("preserves compactionBoundaries across progress frames, lifecycle frames, and roster polls", async () => {
		const progressPayload = {
			index: 1,
			id: "sub-b",
			agent: "scout",
			agentSource: "bundled" as const,
			status: "running" as const,
			task: "scan",
			recentTools: [],
			recentOutput: [],
			toolCount: 1,
			requests: 1,
			tokens: 500,
			contextTokens: 50_000,
			contextWindow: 200_000,
			cost: 0.01,
			durationMs: 1_000,
		};
		useSubagentsStore.getState().applyFrame({
			type: "subagent_progress",
			payload: {
				index: 1,
				agent: "scout",
				agentSource: "bundled",
				task: "scan",
				progress: progressPayload,
				compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
			},
		});
		expect(useSubagentsStore.getState().subagents.get("sub-b")?.compactionBoundaries).toEqual({
			thresholdPercent: 85,
			speculationPercent: 75,
		});

		// A bare poll lacking compactionBoundaries keeps the frame-delivered value.
		getSubagents.mockResolvedValueOnce(
			ok([snap({ id: "sub-b", status: "running", lastUpdate: 1000, progress: progressPayload })]),
		);
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents.get("sub-b")?.compactionBoundaries).toEqual({
			thresholdPercent: 85,
			speculationPercent: 75,
		});

		// Identical deserialized compactionBoundaries keeps reference identity.
		const beforeSame = useSubagentsStore.getState().subagents;
		getSubagents.mockResolvedValueOnce(
			ok([
				snap({
					id: "sub-b",
					status: "running",
					lastUpdate: 1000,
					progress: { ...progressPayload },
					compactionBoundaries: { thresholdPercent: 85, speculationPercent: 75 },
				}),
			]),
		);
		await useSubagentsStore.getState().refresh();
		expect(useSubagentsStore.getState().subagents).toBe(beforeSame);

		// Explicit null from a progress frame clears boundaries cleanly.
		useSubagentsStore.getState().applyFrame({
			type: "subagent_progress",
			payload: {
				index: 1,
				agent: "scout",
				agentSource: "bundled",
				task: "scan",
				progress: progressPayload,
				compactionBoundaries: null,
			},
		});
		expect(useSubagentsStore.getState().subagents.get("sub-b")?.compactionBoundaries).toBeNull();

		// A lifecycle frame keeps whatever compactionBoundaries the subagent already held.
		useSubagentsStore.getState().applyFrame({
			type: "subagent_progress",
			payload: {
				index: 1,
				agent: "scout",
				agentSource: "bundled",
				task: "scan",
				progress: progressPayload,
				compactionBoundaries: { thresholdPercent: 80, speculationPercent: null },
			},
		});
		useSubagentsStore.getState().applyFrame({
			type: "subagent_lifecycle",
			payload: { id: "sub-b", index: 1, agent: "scout", agentSource: "bundled", status: "completed" },
		});
		expect(useSubagentsStore.getState().subagents.get("sub-b")?.compactionBoundaries).toEqual({
			thresholdPercent: 80,
			speculationPercent: null,
		});
	});
});
