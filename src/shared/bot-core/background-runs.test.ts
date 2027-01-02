import { describe, expect, it } from "vitest";
import type { BotRoutine, BotRun } from "../bot-protocol";
import {
	isExecutiveTrackBotRun,
	isForegroundBotRun,
	isInternalHandoffUnreadSuppressed,
	isSilentBackgroundBotRun,
	isSilentNoopMessageContent,
	isSilentUnreadBotRun,
} from "./background-runs";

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

describe("Wave 6 shared unread contract", () => {
	it("isSilentNoopMessageContent matches silent control sentinels case-insensitively and preserves substantive replies", () => {
		expect(isSilentNoopMessageContent("[HEARTBEAT_OK]")).toBe(true);
		expect(isSilentNoopMessageContent("  [heartbeat_ok] \n")).toBe(true);
		expect(isSilentNoopMessageContent("[PASS]")).toBe(true);
		expect(isSilentNoopMessageContent(" [pass] ")).toBe(true);
		expect(isSilentNoopMessageContent("[NOOP]")).toBe(true);
		expect(isSilentNoopMessageContent("[NO_OP]")).toBe(true);
		expect(isSilentNoopMessageContent("`[HEARTBEAT_OK]`.")).toBe(true);

		expect(isSilentNoopMessageContent("[HEARTBEAT_OK] but found 1 incident")).toBe(false);
		expect(isSilentNoopMessageContent("Daily digest ready")).toBe(false);
		expect(isSilentNoopMessageContent("")).toBe(false);
		expect(isSilentNoopMessageContent("   ")).toBe(false);
		expect(isSilentNoopMessageContent(null)).toBe(false);
		expect(isSilentNoopMessageContent(undefined)).toBe(false);
	});

	it("isSilentUnreadBotRun suppresses only executive tracks, heartbeat routines, and untyped background runs while allowing custom scheduled routines", () => {
		const execTrackRoutine = makeRoutine({ id: "rtn-t1", track: "heartbeat", mode: "heartbeat" });
		const sleepRoutine = makeRoutine({ id: "rtn-t2", track: "sleep_dream", mode: "full" });
		const customHeartbeat = makeRoutine({ id: "rtn-hb", track: "custom", mode: "heartbeat" });
		const customSilentNoop = makeRoutine({
			id: "rtn-custom-noop",
			track: "custom",
			mode: "full",
			suppressNoop: true,
		});
		const customGroupRoutine = makeRoutine({
			id: "rtn-custom-group",
			track: "custom",
			mode: "full",
			suppressNoop: true,
			targetGroupId: "grp-1",
		});
		const routines = [execTrackRoutine, sleepRoutine, customHeartbeat, customSilentNoop, customGroupRoutine];
		const routineMap = new Map(routines.map(r => [r.id, r]));

		// Suppressed: executive tracks (by prefix or routine.track), heartbeat mode, untyped routine run
		expect(isSilentUnreadBotRun(makeRun({ routineId: "track:proactive_exec", trigger: "routine" }), routines)).toBe(
			true,
		);
		expect(isSilentUnreadBotRun(makeRun({ routineId: "rtn-t1", trigger: "routine" }), routines)).toBe(true);
		expect(isSilentUnreadBotRun(makeRun({ routineId: "rtn-t2", trigger: "manual" }), routineMap)).toBe(true);
		expect(isSilentUnreadBotRun(makeRun({ routineId: "rtn-hb", trigger: "routine" }), routines)).toBe(true);
		expect(isSilentUnreadBotRun(makeRun({ routineId: "rtn-hb", trigger: "manual" }), routineMap)).toBe(true);
		expect(isSilentUnreadBotRun(makeRun({ routineId: null, trigger: "routine" }), routines)).toBe(true);

		// Eligible for unread badges: foreground chat, manual runs, AND custom non-heartbeat scheduled routines (even with suppressNoop: true)
		expect(isSilentUnreadBotRun(makeRun({ trigger: "message", routineId: null }), routines)).toBe(false);
		expect(isSilentUnreadBotRun(makeRun({ trigger: "manual", routineId: "rtn-custom-noop" }), routines)).toBe(false);
		expect(isSilentUnreadBotRun(makeRun({ trigger: "routine", routineId: "rtn-custom-noop" }), routines)).toBe(false);
		expect(isSilentUnreadBotRun(makeRun({ trigger: "routine", routineId: "rtn-custom-group" }), routineMap)).toBe(
			false,
		);
		// Unknown custom routineId (not track:*) stays eligible rather than silently swallowing unread
		expect(isSilentUnreadBotRun(makeRun({ trigger: "routine", routineId: "rtn-unknown" }), [])).toBe(false);
		expect(isSilentUnreadBotRun(null, routines)).toBe(false);
		expect(isSilentUnreadBotRun(undefined, routines)).toBe(false);

		// Existing streaming/chrome helper keeps suppressing scheduled custom routines unchanged
		expect(isSilentBackgroundBotRun(makeRun({ trigger: "routine", routineId: "rtn-custom-noop" }), routines)).toBe(
			true,
		);
	});

	it("isInternalHandoffUnreadSuppressed keeps sub-bot handoffs and companion:* plumbing silent while allowing sub-bot upward reports to Chief", () => {
		// Sub-bot internal handoff reply (no senderBotId) -> suppressed
		expect(isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: "W-42", senderBotId: null }, false)).toBe(
			true,
		);

		// Companion RPC plumbing -> suppressed on BOTH sub-bots and Chief
		expect(
			isInternalHandoffUnreadSuppressed(
				{ source: "handoff", workRef: "companion:call-1", senderBotId: null },
				false,
			),
		).toBe(true);
		expect(
			isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: "companion:call-1", senderBotId: null }, true),
		).toBe(true);

		// Upward sub-bot report to Chief (targetBotIsMain = true, non-companion workRef) -> NOT suppressed (shows unread!)
		expect(isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: "W-42", senderBotId: null }, true)).toBe(
			false,
		);
		expect(
			isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: "W-42", senderBotId: "bot-worker" }, true),
		).toBe(false);

		// Explicit senderBotId, non-handoff source, or missing workRef -> NOT suppressed
		expect(
			isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: "W-42", senderBotId: "bot-chief" }, false),
		).toBe(false);
		expect(isInternalHandoffUnreadSuppressed({ source: "chat", workRef: "W-42", senderBotId: null }, false)).toBe(
			false,
		);
		expect(isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: null, senderBotId: null }, false)).toBe(
			false,
		);
		expect(isInternalHandoffUnreadSuppressed({ source: "handoff", workRef: "   ", senderBotId: null }, false)).toBe(
			false,
		);
		expect(isInternalHandoffUnreadSuppressed(null, false)).toBe(false);
	});
});
