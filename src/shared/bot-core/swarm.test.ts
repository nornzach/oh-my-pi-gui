import { describe, expect, it } from "vitest";
import type { BotProfile } from "../bot-protocol";
import {
	buildSwarmWaveUpdatePrompt,
	isBotOwnedBy,
	parseSwarmFanoutArgs,
	pickReclaimableEphemeralBots,
	resolveUniqueEphemeralBotName,
	SWARM_MAX_EARLY_FAILURE_WAKES_PER_BATCH,
	SWARM_MAX_FANOUT_TASKS,
	SWARM_MAX_TASK_TIMEOUT_SEC,
	SWARM_MIN_TASK_TIMEOUT_SEC,
} from "./swarm";

function makeBot(overrides: Partial<BotProfile> & { id: string; name: string }): BotProfile {
	return {
		avatar: "B",
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("fractal swarm shared helpers", () => {
	it("enforces fractal lineage ownership for isBotOwnedBy (Chief owns all non-main; sub-bots own only descendants)", () => {
		const chief = makeBot({ id: "b-chief", name: "Chief", isMain: true });
		const coder = makeBot({ id: "b-coder", name: "rtc-coder", parentBotId: "b-chief" });
		const ledger = makeBot({ id: "b-ledger", name: "rtc-ledger", parentBotId: "b-chief" });
		const pr1 = makeBot({ id: "b-pr1", name: "pr-1", parentBotId: "b-coder", ephemeral: true });
		const pr1Sub = makeBot({ id: "b-pr1-sub", name: "pr-1-test", parentBotId: "b-pr1", ephemeral: true });
		const all = [chief, coder, ledger, pr1, pr1Sub];

		expect(isBotOwnedBy(chief, chief, all)).toBe(false);
		expect(isBotOwnedBy(coder, chief, all)).toBe(true);
		expect(isBotOwnedBy(pr1Sub, chief, all)).toBe(true);

		expect(isBotOwnedBy(pr1, coder, all)).toBe(true);
		expect(isBotOwnedBy(pr1Sub, coder, all)).toBe(true);
		expect(isBotOwnedBy(chief, coder, all)).toBe(false);
		expect(isBotOwnedBy(ledger, coder, all)).toBe(false);
		expect(isBotOwnedBy(coder, coder, all)).toBe(false);
		expect(isBotOwnedBy(pr1, ledger, all)).toBe(false);

		// Cycle guard never loops forever
		const cycA = makeBot({ id: "c1", name: "c1", parentBotId: "c2" });
		const cycB = makeBot({ id: "c2", name: "c2", parentBotId: "c1" });
		expect(isBotOwnedBy(cycA, coder, [chief, coder, cycA, cycB])).toBe(false);
	});

	it("generates unique ephemeral names and picks oldest idle ephemeral bots for reclamation", () => {
		const chief = makeBot({ id: "b-chief", name: "Chief", isMain: true, updatedAt: 10 });
		const standing = makeBot({ id: "b-stand", name: "pr-fixer", updatedAt: 20 });
		const ephOld = makeBot({ id: "b-e1", name: "pr-fixer-2", ephemeral: true, updatedAt: 30 });
		const ephBusy = makeBot({ id: "b-e2", name: "pr-fixer-3", ephemeral: true, updatedAt: 25 });
		const ephNew = makeBot({ id: "b-e3", name: "pr-fixer-4", ephemeral: true, updatedAt: 40 });
		const all = [chief, standing, ephOld, ephBusy, ephNew];

		expect(resolveUniqueEphemeralBotName("pr-fixer", all)).toBe("pr-fixer-5");
		expect(resolveUniqueEphemeralBotName("fresh-scout", all)).toBe("fresh-scout");

		const reclaimed = pickReclaimableEphemeralBots(all, new Set(["b-e2"]), 2);
		expect(reclaimed.map(b => b.id)).toEqual(["b-e1", "b-e3"]);
	});

	it("parses and validates swarm_fanout arguments cleanly", () => {
		expect(() => parseSwarmFanoutArgs({})).toThrow(/non-empty tasks/);
		expect(() =>
			parseSwarmFanoutArgs({
				tasks: Array.from({ length: SWARM_MAX_FANOUT_TASKS + 1 }, (_, i) => ({ goal: `g${i}` })),
			}),
		).toThrow(/at most/);

		const parsed = parseSwarmFanoutArgs({
			group: "RTC Team HQ",
			on_complete: "wake_all",
			auto_retire: false,
			tasks: [
				{ name: "pr-1", role: "PR Fixer", goal: "Fix PR 1", summary: "Fix #1" },
				{ to: "rtc-ledger", goal: "Audit payouts", trust_zone: "quarantined" },
			],
		});
		expect(parsed.group).toBe("RTC Team HQ");
		expect(parsed.onComplete).toBe("wake_all");
		expect(parsed.autoRetire).toBe(false);
		expect(parsed.tasks).toHaveLength(2);
		expect(parsed.tasks[0]?.name).toBe("pr-1");
		expect(parsed.tasks[1]?.to).toBe("rtc-ledger");
		expect(parsed.tasks[1]?.trustZone).toBe("quarantined");
	});

	it("formats coalesced [Swarm Wave Update] prompts with settled items and live siblings", () => {
		const prompt = buildSwarmWaveUpdatePrompt({
			settled: [
				{
					workRef: "W3",
					toBotName: "rtc-ledger",
					goal: "Build baseline",
					summary: "建台账基线",
					state: "done",
					result: "Open PR 22, paid 10 RTC.",
				},
				{
					workRef: "W1",
					toBotName: "rtc-hunter",
					goal: "Scan bounties",
					state: "failed",
					result: "503 upstream",
				},
			],
			remainingSiblings: [{ workRef: "W2", toBotName: "rtc-coder", state: "running" }],
			waveCount: 2,
			maxWaves: 40,
			groupName: "RTC Team HQ",
		});
		expect(prompt).toContain("[Swarm Wave Update — 2 worker(s) settled | wave 2/40]");
		expect(prompt).toContain("Team Group: RTC Team HQ");
		expect(prompt).toContain("#W3 (rtc-ledger) [done]");
		expect(prompt).toContain("#W1 (rtc-hunter) [failed]");
		expect(prompt).toContain("#W2 (rtc-coder: running)");
		expect(prompt).toContain("[PASS]");
	});

	it("parses and clamps timeout_sec at batch and per-task levels in parseSwarmFanoutArgs", () => {
		expect(SWARM_MAX_EARLY_FAILURE_WAKES_PER_BATCH).toBe(1);
		expect(SWARM_MIN_TASK_TIMEOUT_SEC).toBe(15);
		expect(SWARM_MAX_TASK_TIMEOUT_SEC).toBe(7200);

		const parsed = parseSwarmFanoutArgs({
			timeout_sec: 600,
			tasks: [
				{ name: "inherit-batch", goal: "Use batch timeout" },
				{ name: "too-short", goal: "Clamp minimum", timeout_sec: 3 },
				{ name: "too-long", goal: "Clamp maximum", timeout_sec: 99_999 },
				{ name: "camel-case", goal: "Exact override", timeoutSec: 120.4 },
				{ name: "invalid-falls-back", goal: "Ignore zero", timeout_sec: 0 },
			],
		});
		expect(parsed.timeoutSec).toBe(600);
		expect(parsed.tasks[0]?.timeoutSec).toBe(600);
		expect(parsed.tasks[1]?.timeoutSec).toBe(SWARM_MIN_TASK_TIMEOUT_SEC);
		expect(parsed.tasks[2]?.timeoutSec).toBe(SWARM_MAX_TASK_TIMEOUT_SEC);
		expect(parsed.tasks[3]?.timeoutSec).toBe(120);
		expect(parsed.tasks[4]?.timeoutSec).toBe(600);

		const noBatch = parseSwarmFanoutArgs({
			tasks: [
				{ name: "no-timeout", goal: "Default" },
				{ name: "string-timeout", goal: "Parsed from string", timeout_sec: "90" },
				{ name: "neg-timeout", goal: "Ignored", timeout_sec: -10 },
			],
		});
		expect(noBatch.timeoutSec).toBeUndefined();
		expect(noBatch.tasks[0]?.timeoutSec).toBeUndefined();
		expect(noBatch.tasks[1]?.timeoutSec).toBe(90);
		expect(noBatch.tasks[2]?.timeoutSec).toBeUndefined();
	});

	it("renders partialProgress on failed items, alreadyDeliveredToUser non-echo guidance, and [PASS] instruction", () => {
		const prompt = buildSwarmWaveUpdatePrompt({
			settled: [
				{
					workRef: "W10",
					toBotName: "reporter",
					goal: "Post summary to user",
					state: "done",
					result: "Posted final benchmark table.",
					partialProgress: "should not render on done item",
					alreadyDeliveredToUser: true,
				},
				{
					workRef: "W11",
					toBotName: "fixer",
					goal: "Patch test suite",
					state: "failed",
					result: "Stream stall timeout",
					partialProgress: "Branch bot/w11 edited 2 files; vitest ran 14/15 passing.",
				},
			],
			remainingSiblings: [],
			waveCount: 3,
			maxWaves: 40,
			isAllSettledBatch: true,
		});
		expect(prompt).toContain("[Swarm Wave Complete — 2 worker(s) settled | wave 3/40]");
		expect(prompt).toContain("#W10 (reporter) [done] [already delivered directly to user]");
		expect(prompt).not.toContain("should not render on done item");
		expect(prompt).toContain("do NOT echo or repeat their content verbatim");
		expect(prompt).toContain("Partial progress preserved: Branch bot/w11 edited 2 files; vitest ran 14/15 passing.");
		expect(prompt).toContain("reply with `[PASS]`");
	});
});
