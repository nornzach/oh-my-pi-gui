import type { BotRoutine, BotRun } from "../bot-protocol";

type RoutineLike = Pick<BotRoutine, "id" | "track" | "mode" | "suppressNoop" | "targetGroupId">;

function lookupRoutine(
	routineId: string | null | undefined,
	routines?: ReadonlyMap<string, RoutineLike> | readonly RoutineLike[],
): RoutineLike | undefined {
	if (!routineId || !routines) return undefined;
	if (Array.isArray(routines)) {
		return routines.find(r => r.id === routineId);
	}
	return (routines as ReadonlyMap<string, RoutineLike>).get(routineId);
}

/**
 * True when a BotRun belongs to one of the 4 autonomous subconscious executive tracks
 * (`heartbeat`, `sleep_dream`, `proactive_exec`, `weekly_evolution`).
 */
export function isExecutiveTrackBotRun(
	run: Pick<BotRun, "routineId" | "trigger" | "groupId"> | null | undefined,
	routines?: ReadonlyMap<string, RoutineLike> | readonly RoutineLike[],
): boolean {
	if (!run) return false;
	if (run.routineId?.startsWith("track:")) return true;
	const routine = lookupRoutine(run.routineId, routines);
	return Boolean(routine?.track && routine.track !== "custom");
}

/**
 * Determines whether a BotRun represents a silent background execution
 * (executive subconscious tracks T1–T4, scheduled routines, or heartbeat/suppressNoop routines)
 * that must NEVER hijack the foreground chat dialog with an "executing / thinking" spinner
 * or replace the composer's Send button with Stop.
 */
export function isSilentBackgroundBotRun(
	run: Pick<BotRun, "routineId" | "trigger" | "groupId"> | null | undefined,
	routines?: ReadonlyMap<string, RoutineLike> | readonly RoutineLike[],
): boolean {
	if (!run) return false;
	if (isExecutiveTrackBotRun(run, routines)) return true;
	if (run.trigger === "routine") return true;
	const routine = lookupRoutine(run.routineId, routines);
	if (
		routine &&
		(routine.suppressNoop === true ||
			routine.mode === "heartbeat" ||
			Boolean(routine.targetGroupId && routine.suppressNoop !== false))
	) {
		return true;
	}
	return false;
}

/**
 * Determines whether a BotRun's failure/settlement should stay silent in foreground chat chrome
 * (executive tracks T1-T4, heartbeat/suppressNoop routines, silent group routines, and
 * background-propagated child runs) while still allowing explicit custom non-heartbeat routines
 * to surface a failure card + Retry action if they break.
 */
export function isSilentBackgroundFailureRun(
	run: Pick<BotRun, "routineId" | "trigger" | "groupId"> | null | undefined,
	routines?: ReadonlyMap<string, RoutineLike> | readonly RoutineLike[],
): boolean {
	if (!run) return false;
	if (isExecutiveTrackBotRun(run, routines)) return true;
	if (run.trigger === "routine" && !run.routineId) return true;
	const routine = lookupRoutine(run.routineId, routines);
	if (
		routine &&
		(routine.suppressNoop === true ||
			routine.mode === "heartbeat" ||
			Boolean(routine.targetGroupId && routine.suppressNoop !== false))
	) {
		return true;
	}
	return false;
}

/**
 * Returns true when a run belongs to foreground interactive chat.
 */
export function isForegroundBotRun(
	run: Pick<BotRun, "routineId" | "trigger" | "groupId"> | null | undefined,
	routines?: ReadonlyMap<string, RoutineLike> | readonly RoutineLike[],
): boolean {
	if (!run) return false;
	return !isSilentBackgroundBotRun(run, routines);
}
