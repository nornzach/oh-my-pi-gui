import type { BotRoutine, BotRun } from "../bot-protocol";
import { isHeartbeatNoopReply } from "./usage";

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

/**
 * Returns `true` when persisted message text is purely a silent control sentinel
 * (`[HEARTBEAT_OK]`, `[PASS]`, `[NOOP]`, `[NO_OP]`, case-insensitive, with optional
 * markdown/punctuation wrappers) that must never trigger an unread badge.
 */
export function isSilentNoopMessageContent(content: string | null | undefined): boolean {
	if (typeof content !== "string") return false;
	const trimmed = content.trim();
	if (!trimmed) return false;
	return isHeartbeatNoopReply(trimmed);
}

/**
 * Determines whether a BotRun's persisted messages should suppress unread badges.
 *
 * Suppressed ONLY for:
 * - Executive subconscious tracks T1–T4 (`isExecutiveTrackBotRun`),
 * - Heartbeat routines (`routine.mode === "heartbeat"`), or
 * - Untyped internal background runs (`trigger === "routine" && !routineId`).
 *
 * Foreground chat, manual runs, and custom non-heartbeat scheduled routines
 * (`track === "custom"`, `mode !== "heartbeat"`, even with `suppressNoop: true`)
 * return `false` so any substantive persisted message reliably increments unread badges.
 */
export function isSilentUnreadBotRun(
	run: Pick<BotRun, "routineId" | "trigger" | "groupId"> | null | undefined,
	routines?: ReadonlyMap<string, RoutineLike> | readonly RoutineLike[],
): boolean {
	if (!run) return false;
	if (isExecutiveTrackBotRun(run, routines)) return true;
	if (run.trigger === "routine" && !run.routineId) return true;
	const routine = lookupRoutine(run.routineId, routines);
	return routine?.mode === "heartbeat";
}

export interface InternalHandoffUnreadMessageLike {
	source?: string | null;
	workRef?: string | null;
	senderBotId?: string | null;
}

/**
 * Returns `true` when a handoff message is purely internal worker-to-caller plumbing
 * (sub-bot handoff replies with `!targetBotIsMain`, or `companion:*` bridge RPC plumbing)
 * and should NOT trigger an unread badge.
 *
 * Upward sub-bot-to-Chief reports (`targetBotIsMain === true` and non-`companion:` `workRef`)
 * return `false` so substantive reports in Chief's dialog always show an unread badge.
 */
export function isInternalHandoffUnreadSuppressed(
	msg: InternalHandoffUnreadMessageLike | null | undefined,
	targetBotIsMain: boolean,
): boolean {
	if (msg?.source !== "handoff") return false;
	const workRef = typeof msg.workRef === "string" ? msg.workRef.trim() : "";
	if (!workRef) return false;
	const hasSenderBotId =
		typeof msg.senderBotId === "string" ? msg.senderBotId.trim().length > 0 : Boolean(msg.senderBotId);
	if (hasSenderBotId) return false;
	return !targetBotIsMain || workRef.startsWith("companion:");
}
