import { afterEach, describe, expect, test } from "bun:test";
import type { BotAgentWait } from "../../shared/bot-protocol";
import { RoutineScheduler } from "./scheduler";
import { BotStore } from "./store";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) {
		cleanup();
	}
});

describe("RoutineScheduler agent_waits expiration deferral (P1-22)", () => {
	test("defers wait expiration while bot is stopped or under takeover, and expires once resumed", async () => {
		const store = new BotStore(":memory:");
		cleanups.push(() => store.close());

		const bot = store.createBot({ name: "Worker" });
		const wait = store.createAgentWait({
			botId: bot.id,
			requestSummary: "Wait for webhook",
			note: "Notify on timeout",
			wakeSource: "webhook",
			expiresAt: Date.now() - 5_000,
		});

		const expiredCallbacks: BotAgentWait[] = [];
		const scheduler = new RoutineScheduler(
			store,
			async () => {},
			undefined,
			undefined,
			undefined,
			async w => {
				expiredCallbacks.push(w);
			},
		);

		// 1) Bot is stopped -> expiration MUST be deferred
		store.updateBot(bot.id, { status: "stopped" });
		await scheduler.tick();
		expect(expiredCallbacks.length).toBe(0);
		expect(store.getAgentWait(wait.id)?.status).toBe("open");

		// 2) Bot is running but under user takeover -> expiration MUST still be deferred
		store.updateBot(bot.id, { status: "ready" });
		store.setComputer({ ...store.getComputer(bot.id), takeover: true });
		await scheduler.tick();
		expect(expiredCallbacks.length).toBe(0);
		expect(store.getAgentWait(wait.id)?.status).toBe("open");

		// 3) Takeover released -> next tick expires the wait and fires callback
		store.setComputer({ ...store.getComputer(bot.id), takeover: false });
		await scheduler.tick();
		expect(expiredCallbacks.map(w => w.id)).toEqual([wait.id]);
		expect(store.getAgentWait(wait.id)?.status).toBe("expired");
	});
});
