import { describe, expect, it } from "vitest";
import type { BotRoutine, BotRun } from "../bot-protocol";
import { isExecutiveTrackBotRun, isForegroundBotRun, isSilentBackgroundBotRun } from "./background-runs";

function makeRun(overrides: Partial<BotRun> = {}): BotRun {
	const now = Date.now();
	return {
		id: "run-1",
		botId: "bot-chief",
		routineId: null,
		trigger: "message",
		state: "running",
		createdAt: now,
		startedAt: now,
		endedAt: null,
		error: null,
		...overrides,
	};
}

function makeRoutine(overrides: Partial<BotRoutine> = {}): BotRoutine {
	const now = Date.now();
	return {
		id: "rtn-1",
		botId: "bot-chief",
		name: "Custom routine",
		prompt: "Run daily report",
		schedule: { kind: "interval", everyMs: 60_000, anchor: now },
		enabled: true,
		createdAt: now,
		updatedAt: now,
		nextRunAt: null,
		...overrides,
	};
}

describe("background-runs classification", () => {
	it("classifies T1–T4 executive track runs as both executive tracks and silent background runs", () => {
		const sleepRoutine = makeRoutine({ id: "rtn-sleep", track: "sleep_dream" });
		const byPrefix = makeRun({ routineId: "track:weekly_evolution", trigger: "manual" });
		const byRoutineTrack = makeRun({ routineId: "rtn-sleep", trigger: "manual" });

		expect(isExecutiveTrackBotRun(byPrefix, [])).toBe(true);
		expect(isSilentBackgroundBotRun(byPrefix, [])).toBe(true);
		expect(isForegroundBotRun(byPrefix, [])).toBe(false);

		expect(isExecutiveTrackBotRun(byRoutineTrack, [sleepRoutine])).toBe(true);
		expect(isSilentBackgroundBotRun(byRoutineTrack, [sleepRoutine])).toBe(true);
		expect(isForegroundBotRun(byRoutineTrack, [sleepRoutine])).toBe(false);
	});

	it("classifies scheduled routines and suppressNoop/heartbeat routines as silent background runs", () => {
		const scheduledCustom = makeRun({ routineId: "rtn-custom", trigger: "routine" });
		const heartbeatRoutine = makeRoutine({ id: "rtn-hb", mode: "heartbeat" });
		const silentRoutine = makeRoutine({ id: "rtn-silent", suppressNoop: true });
		const manualHeartbeat = makeRun({ routineId: "rtn-hb", trigger: "manual" });
		const manualSilent = makeRun({ routineId: "rtn-silent", trigger: "manual" });

		expect(isExecutiveTrackBotRun(scheduledCustom, [])).toBe(false);
		expect(isSilentBackgroundBotRun(scheduledCustom, [])).toBe(true);
		expect(isSilentBackgroundBotRun(manualHeartbeat, [heartbeatRoutine])).toBe(true);
		expect(isSilentBackgroundBotRun(manualSilent, [silentRoutine])).toBe(true);
	});

	it("keeps foreground chat messages and non-silent manual custom routines visible", () => {
		const chatRun = makeRun({ trigger: "message", routineId: null });
		const groupRun = makeRun({ trigger: "message", groupId: "grp-1", routineId: null });
		const visibleRoutine = makeRoutine({ id: "rtn-visible", track: "custom", suppressNoop: false });
		const manualCustom = makeRun({ trigger: "manual", routineId: "rtn-visible" });

		expect(isForegroundBotRun(chatRun, [visibleRoutine])).toBe(true);
		expect(isForegroundBotRun(groupRun, [visibleRoutine])).toBe(true);
		expect(isForegroundBotRun(manualCustom, [visibleRoutine])).toBe(true);
	});
});
