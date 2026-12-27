import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcClient } from "./rpc-client";

describe("RpcClient", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("correlates responses by generated id and clears pending state", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const client = new RpcClient(frame => sent.push(frame as Record<string, unknown>), 5_000);

		const pending = client.command({ type: "get_state" });
		expect(client.pendingCount).toBe(1);
		const id = sent[0]?.id as string;
		expect(id).toMatch(/^gui-\d+$/);

		expect(client.onResponse({ id, type: "response", command: "get_state", success: true, data: { ok: true } })).toBe(
			true,
		);
		expect(client.pendingCount).toBe(0);
		await expect(pending).resolves.toMatchObject({ id, success: true });
	});

	it("sanitizes invalid timeoutMs values instead of firing immediately or overflowing", async () => {
		const sent: Array<Record<string, unknown>> = [];
		const client = new RpcClient(frame => sent.push(frame as Record<string, unknown>), 1_000);

		const pNaN = client.command({ type: "get_state" }, Number.NaN);
		const pZero = client.command({ type: "get_state" }, 0);
		const pNeg = client.command({ type: "get_state" }, -500);
		const pInf = client.command({ type: "get_state" }, Number.POSITIVE_INFINITY);

		// None should time out at 100ms — they fall back to the 1000ms default.
		await vi.advanceTimersByTimeAsync(100);
		expect(client.pendingCount).toBe(4);

		// Resolve them before 1000ms to confirm they stayed pending.
		for (const frame of sent) {
			client.onResponse({ id: frame.id as string, type: "response", command: "get_state", success: true });
		}
		await expect(Promise.all([pNaN, pZero, pNeg, pInf])).resolves.toHaveLength(4);
	});

	it("clears pending entries before rejecting in rejectAll (re-entrancy safe)", async () => {
		const client = new RpcClient(() => {}, 5_000);
		const seenPendingDuringCatch: number[] = [];

		const p1 = client.command({ type: "get_state" }).catch(err => {
			seenPendingDuringCatch.push(client.pendingCount);
			return err as Error;
		});
		const p2 = client.command({ type: "get_messages" }).catch(err => {
			seenPendingDuringCatch.push(client.pendingCount);
			return err as Error;
		});

		client.rejectAll("sidecar exited");
		expect(client.pendingCount).toBe(0);
		const results = await Promise.all([p1, p2]);
		expect(results.every(err => err instanceof Error && err.message === "sidecar exited")).toBe(true);
		expect(seenPendingDuringCatch).toEqual([0, 0]);
	});

	it("cleans up pending entry and timer when send throws synchronously", async () => {
		const client = new RpcClient(() => {
			throw new Error("broken pipe");
		}, 5_000);

		await expect(client.command({ type: "get_state" })).rejects.toThrow("broken pipe");
		expect(client.pendingCount).toBe(0);
	});

	it("inherits per-command timeouts from shared timeoutForCommand when timeoutMs is omitted", async () => {
		const client = new RpcClient(() => {});

		const reload = client.command({ type: "reload_plugins" });
		const wtPrompt = client.command({ type: "prompt", message: "/wt create feat" });
		const unmapped = client.command({ type: "abort" });

		// Attach rejection assertions before advancing fake timers to avoid unhandled rejection warnings.
		const unmappedCheck = expect(unmapped).rejects.toThrow("RPC timeout (20000ms): abort");
		const reloadCheck = expect(reload).rejects.toThrow("RPC timeout (180000ms): reload_plugins");
		const wtPromptCheck = expect(wtPrompt).rejects.toThrow("RPC timeout (660000ms): prompt");

		// Unmapped commands fall back to DEFAULT_TIMEOUT_MS (20s).
		await vi.advanceTimersByTimeAsync(20_000);
		await unmappedCheck;
		// Long commands stay pending well past 20s.
		expect(client.pendingCount).toBe(2);

		// reload_plugins uses 180s from RPC_COMMAND_TIMEOUTS.
		await vi.advanceTimersByTimeAsync(160_000);
		await reloadCheck;
		expect(client.pendingCount).toBe(1);

		// /wt prompt uses 660s from LONG_SLASH_COMMANDS.
		await vi.advanceTimersByTimeAsync(480_000);
		await wtPromptCheck;
		expect(client.pendingCount).toBe(0);
	});

	it("allows an explicit timeoutMs to override timeoutForCommand", async () => {
		const client = new RpcClient(() => {});
		const pending = client.command({ type: "reload_plugins" }, 2_500);
		const check = expect(pending).rejects.toThrow("RPC timeout (2500ms): reload_plugins");
		await vi.advanceTimersByTimeAsync(2_500);
		await check;
	});
});
