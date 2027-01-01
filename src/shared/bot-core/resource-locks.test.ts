import { describe, expect, it, vi } from "vitest";
import { BotResourceLockManager, normalizeResourceTarget, resourceTargetsOverlap } from "./resource-locks";

describe("BotResourceLockManager (M7)", () => {
	it("detects ancestor/descendant workspace overlap without false positives on sibling prefixes", () => {
		expect(normalizeResourceTarget("workspace", "/repo/packages/gui/../gui/")).toBe("/repo/packages/gui");
		expect(resourceTargetsOverlap("workspace", "/repo", "/repo/packages/gui")).toBe(true);
		expect(resourceTargetsOverlap("workspace", "/repo/src", "/repo")).toBe(true);
		expect(resourceTargetsOverlap("workspace", "/repo", "/repo-other")).toBe(false);
		expect(resourceTargetsOverlap("browser", "Main", "main")).toBe(true);
		expect(resourceTargetsOverlap("browser", "main", "work")).toBe(false);
	});

	it("queues overlapping workspace runs FIFO, reports waiting holder, and releases cleanly on finish or cancel", async () => {
		const locks = new BotResourceLockManager();
		const order: string[] = [];

		const release1 = await locks.acquire({
			kind: "workspace",
			target: "/Users/zach/repo",
			botId: "b1",
			botName: "Watchtower",
			runId: "r1",
		});
		order.push("r1:acquired");

		// Non-overlapping sibling repo acquires immediately in parallel!
		const releaseSibling = await locks.acquire({
			kind: "workspace",
			target: "/Users/zach/repo-docs",
			botId: "b3",
			botName: "Scout",
			runId: "r3",
		});
		order.push("r3:acquired");
		releaseSibling();

		const onWait = vi.fn();
		const p2 = locks
			.acquire({
				kind: "workspace",
				target: "/Users/zach/repo/packages/gui",
				botId: "b2",
				botName: "Builder",
				runId: "r2",
				onWait,
			})
			.then(rel => {
				order.push("r2:acquired");
				return rel;
			});

		expect(onWait).toHaveBeenCalledTimes(1);
		expect(onWait.mock.calls[0]?.[0]?.botName).toBe("Watchtower");

		// r2 must stay queued while r1 holds `/Users/zach/repo`
		await Promise.resolve();
		expect(order).toEqual(["r1:acquired", "r3:acquired"]);

		// Releasing r1 immediately unblocks r2
		release1();
		const release2 = await p2;
		expect(order).toEqual(["r1:acquired", "r3:acquired", "r2:acquired"]);

		// releaseRun safety net clears active locks
		expect(locks.releaseRun("r2")).toBe(1);
		expect(locks.listActiveLocks()).toHaveLength(0);
		release2(); // idempotent
	});

	it("pumps unblocked downstream waiters immediately when an earlier queued waiter is cancelled (P0-5)", async () => {
		const locks = new BotResourceLockManager();
		const releaseH = await locks.acquire({
			kind: "workspace",
			target: "/repo/sub1",
			botId: "h",
			botName: "Holder",
			runId: "run-h",
		});

		// W1 waits on `/repo` (conflicts with `/repo/sub1` and blocks `/repo/sub2` via FIFO)
		const pW1 = locks.acquire({
			kind: "workspace",
			target: "/repo",
			botId: "w1",
			botName: "Waiter1",
			runId: "run-w1",
		});
		let w2Acquired = false;
		const pW2 = locks
			.acquire({
				kind: "workspace",
				target: "/repo/sub2",
				botId: "w2",
				botName: "Waiter2",
				runId: "run-w2",
			})
			.then(rel => {
				w2Acquired = true;
				return rel;
			});

		await Promise.resolve();
		expect(w2Acquired).toBe(false);

		// Cancelling queued W1 must immediately pump W2 (non-overlapping with H) without deadlocking!
		locks.releaseRun("run-w1");
		await expect(pW1).rejects.toThrow(/cancelled/i);
		const releaseW2 = await pW2;
		expect(w2Acquired).toBe(true);

		releaseW2();
		releaseH();
		expect(locks.listActiveLocks()).toHaveLength(0);
	});

	it("handles dot-root relative paths and bare Windows drive targets cleanly (P1-24)", () => {
		expect(normalizeResourceTarget("workspace", ".")).toBe(".");
		expect(normalizeResourceTarget("workspace", "./sub/dir")).toBe("sub/dir");
		expect(resourceTargetsOverlap("workspace", ".", "./sub")).toBe(true);
		expect(resourceTargetsOverlap("workspace", ".", "sub/nested")).toBe(true);
		expect(resourceTargetsOverlap("workspace", "./sub", ".")).toBe(true);
		expect(resourceTargetsOverlap("workspace", ".", "../outside")).toBe(false);
		expect(resourceTargetsOverlap("workspace", ".", "/abs/path")).toBe(false);

		expect(normalizeResourceTarget("workspace", "C:")).toBe("c:/");
		expect(normalizeResourceTarget("workspace", "C:\\")).toBe("c:/");
		expect(normalizeResourceTarget("workspace", "C:\\repo\\app")).toBe("c:/repo/app");
		expect(resourceTargetsOverlap("workspace", "C:", "c:/repo")).toBe(true);
		expect(resourceTargetsOverlap("workspace", "c:/repo", "C:")).toBe(true);
		expect(resourceTargetsOverlap("workspace", "C:", "D:/repo")).toBe(false);
	});
});
