import type {
	BotRoutine,
	BotRoutineMisfirePolicy,
	BotRoutineMode,
	BotRoutineProposal,
	BotRoutineProposalAction,
	BotRoutineTrack,
} from "./bot-protocol";
import { isValidCalendarDatePrefix, isValidTimeZone, nextFireAfter, parseCron, scheduleProblem } from "./schedule";
import type { TaskSchedule } from "./scheduler-types";

export interface RoutineProposalStore {
	getRoutine(id: string): BotRoutine | null;
	listRoutines(botId?: string): BotRoutine[];
}

export interface BotRoutineToolInput {
	action?: unknown;
	routine_id?: unknown;
	routine_name?: unknown;
	target_bot_id?: unknown;
	targetBotId?: unknown;
	name?: unknown;
	instructions?: unknown;
	schedule_type?: unknown;
	at?: unknown;
	every_minutes?: unknown;
	anchor_at?: unknown;
	expression?: unknown;
	timezone?: unknown;
	time?: unknown;
	weekdays?: unknown;
	enabled?: unknown;
	mode?: unknown;
	suppress_noop?: unknown;
	suppressNoop?: unknown;
	precheck_command?: unknown;
	precheckCommand?: unknown;
	model?: unknown;
	gate_model?: unknown;
	gateModel?: unknown;
	misfire_policy?: unknown;
	misfirePolicy?: unknown;
	track?: unknown;
}

export interface PrepareRoutineProposalOptions {
	/** When false, cross-bot targeting via `target_bot_id` / `targetBotId` is rejected. Defaults to true. */
	allowTargetBot?: boolean;
}

export type PreparedRoutineProposal = Omit<
	BotRoutineProposal,
	"id" | "state" | "createdAt" | "resolvedAt" | "resultRoutineId" | "error"
>;

const WEEKDAYS: Record<string, number> = {
	sunday: 0,
	sun: 0,
	monday: 1,
	mon: 1,
	tuesday: 2,
	tue: 2,
	tues: 2,
	wednesday: 3,
	wed: 3,
	thursday: 4,
	thu: 4,
	thur: 4,
	thurs: 4,
	friday: 5,
	fri: 5,
	saturday: 6,
	sat: 6,
};

const ACTIONS = new Set<BotRoutineProposalAction>(["create", "update", "pause", "resume", "delete", "run_now"]);
const ROUTINE_MODES = new Set<BotRoutineMode>(["full", "heartbeat"]);
const MISFIRE_POLICIES = new Set<BotRoutineMisfirePolicy>(["skip", "fire_once"]);
const ROUTINE_TRACKS = new Set<BotRoutineTrack>([
	"heartbeat",
	"sleep_dream",
	"proactive_exec",
	"weekly_evolution",
	"custom",
]);
const SCHEDULE_KEYS = [
	"schedule_type",
	"at",
	"every_minutes",
	"anchor_at",
	"expression",
	"timezone",
	"time",
	"weekdays",
] as const;

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("Routine input must be an object.");
	return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max: number, required = true): string {
	if (value === undefined) {
		if (required) throw new Error(`${field} is required.`);
		return "";
	}
	if (typeof value !== "string") throw new Error(`${field} must be text.`);
	const trimmed = value.trim();
	if (required && !trimmed) throw new Error(`${field} is required.`);
	if (trimmed.length > max) throw new Error(`${field} must be ${max.toLocaleString("en-US")} characters or fewer.`);
	return trimmed;
}

function bool(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`${field} must be true or false.`);
	return value;
}

function optionalMode(value: unknown): BotRoutineMode | undefined {
	if (value === undefined) return undefined;
	const raw = text(value, "mode", 20);
	if (!ROUTINE_MODES.has(raw as BotRoutineMode)) {
		throw new Error("mode must be 'full' or 'heartbeat'.");
	}
	return raw as BotRoutineMode;
}

function optionalMisfirePolicy(value: unknown): BotRoutineMisfirePolicy | undefined {
	if (value === undefined) return undefined;
	const raw = text(value, "misfire_policy", 20);
	if (!MISFIRE_POLICIES.has(raw as BotRoutineMisfirePolicy)) {
		throw new Error("misfire_policy must be 'skip' or 'fire_once'.");
	}
	return raw as BotRoutineMisfirePolicy;
}

function optionalTrack(value: unknown): BotRoutineTrack | undefined {
	if (value === undefined) return undefined;
	const raw = text(value, "track", 32);
	if (!ROUTINE_TRACKS.has(raw as BotRoutineTrack)) {
		throw new Error("track must be heartbeat, sleep_dream, proactive_exec, weekly_evolution, or custom.");
	}
	return raw as BotRoutineTrack;
}

function optionalSingleLineNullable(value: unknown, field: string, max: number): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") throw new Error(`${field} must be text or null.`);
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed.length > max || /[\r\n]/.test(trimmed)) {
		throw new Error(`${field} must be a single line of ${max} characters or fewer.`);
	}
	return trimmed;
}

function optionalCommandNullable(value: unknown, field: string, max: number): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") throw new Error(`${field} must be text or null.`);
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed.length > max) {
		throw new Error(`${field} must be ${max.toLocaleString("en-US")} characters or fewer.`);
	}
	return trimmed;
}

const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/i;

function instant(value: unknown, field: string): number {
	const raw = text(value, field, 64);
	const match = ISO_INSTANT_RE.exec(raw);
	if (!match) {
		throw new Error(`${field} must be an ISO date-time with an explicit timezone offset.`);
	}
	if (!isValidCalendarDatePrefix(raw)) {
		throw new Error(`${field} must be a valid calendar date.`);
	}
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	if (hour > 23 || minute > 59 || second > 59) {
		throw new Error(`${field} must be an ISO date-time.`);
	}
	if (match[9] !== undefined && match[10] !== undefined) {
		const offsetHours = Number(match[9]);
		const offsetMinutes = Number(match[10]);
		if (offsetHours > 23 || offsetMinutes > 59) {
			throw new Error(`${field} must be an ISO date-time with an explicit timezone offset.`);
		}
	}
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) throw new Error(`${field} must be an ISO date-time.`);
	return parsed;
}

function defaultTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function routineName(instructions: string): string {
	const firstLine = instructions
		.split(/\r?\n/)
		.map(line => line.trim())
		.find(Boolean);
	return (firstLine || "Routine").replace(/\s+/g, " ").slice(0, 80);
}

function normalizeWeekdays(value: unknown): number[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 7) {
		throw new Error("weekdays must contain one to seven weekday names.");
	}
	const days = value.map(day => {
		if (typeof day !== "string") throw new Error("weekdays must contain weekday names.");
		const normalized = WEEKDAYS[day.trim().toLowerCase()];
		if (normalized === undefined) throw new Error(`Unsupported weekday: ${day}`);
		return normalized;
	});
	return [...new Set(days)].sort((left, right) => left - right);
}

function clock(value: unknown): { hours: number; minutes: number } {
	const raw = text(value, "time", 5);
	if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(raw)) throw new Error("time must use 24-hour HH:MM.");
	const [hours, minutes] = raw.split(":").map(Number);
	return { hours: hours!, minutes: minutes! };
}

function normalizeSchedule(input: BotRoutineToolInput, now: number): TaskSchedule {
	const explicit = typeof input.schedule_type === "string" ? input.schedule_type.trim().toLowerCase() : "";
	const type =
		explicit ||
		(input.expression !== undefined
			? "cron"
			: input.every_minutes !== undefined
				? "interval"
				: input.at !== undefined
					? "once"
					: input.time !== undefined
						? "weekly"
						: "");
	let schedule: TaskSchedule;
	switch (type) {
		case "once": {
			const at = instant(input.at, "at");
			if (at <= now) throw new Error("The scheduled date and time must be in the future.");
			schedule = { kind: "once", at };
			break;
		}
		case "interval": {
			const everyMinutes = input.every_minutes;
			if (
				typeof everyMinutes !== "number" ||
				!Number.isInteger(everyMinutes) ||
				everyMinutes < 5 ||
				everyMinutes > 1_440
			) {
				throw new Error("every_minutes must be a whole number from 5 to 1440.");
			}
			const anchor = input.anchor_at === undefined ? now : instant(input.anchor_at, "anchor_at");
			schedule = { kind: "interval", everyMs: everyMinutes * 60_000, anchor };
			break;
		}
		case "cron": {
			const expression = text(input.expression, "expression", 256);
			const timezone = input.timezone === undefined ? defaultTimeZone() : text(input.timezone, "timezone", 128);
			if (!parseCron(expression) || !isValidTimeZone(timezone))
				throw new Error("Invalid cron expression or timezone.");
			schedule = { kind: "cron", expr: expression, tz: timezone };
			break;
		}
		case "weekly":
		case "daily": {
			const { hours, minutes } = clock(input.time);
			const days = type === "daily" ? [0, 1, 2, 3, 4, 5, 6] : normalizeWeekdays(input.weekdays);
			const timezone = input.timezone === undefined ? defaultTimeZone() : text(input.timezone, "timezone", 128);
			if (!isValidTimeZone(timezone)) throw new Error("Invalid timezone.");
			schedule = {
				kind: "cron",
				expr: `${minutes} ${hours} * * ${type === "daily" ? "*" : days.join(",")}`,
				tz: timezone,
			};
			break;
		}
		default:
			throw new Error("schedule_type must be once, interval, cron, weekly, or daily.");
	}
	const problem = scheduleProblem(schedule, now, 5 * 60_000);
	if (problem === "schedule_in_past") throw new Error("The scheduled date and time must be in the future.");
	if (problem === "too_frequent") throw new Error("Routines may run at most once every five minutes.");
	if (problem) throw new Error("Invalid schedule.");
	if (nextFireAfter(schedule, now) === null) throw new Error("The schedule has no future run.");
	return schedule;
}

function hasSchedule(input: BotRoutineToolInput): boolean {
	return SCHEDULE_KEYS.some(key => input[key] !== undefined);
}

function ownedRoutine(store: RoutineProposalStore, botId: string, input: BotRoutineToolInput): BotRoutine {
	const id = input.routine_id === undefined ? "" : text(input.routine_id, "routine_id", 128);
	if (id) {
		const routine = store.getRoutine(id);
		if (!routine || routine.botId !== botId) throw new Error("That routine does not exist for this bot.");
		return routine;
	}
	const name = input.routine_name === undefined ? "" : text(input.routine_name, "routine_name", 80);
	if (!name) throw new Error("routine_id or routine_name is required. Call action=list to find the routine.");
	const matches = store.listRoutines(botId).filter(routine => routine.name.toLowerCase() === name.toLowerCase());
	if (matches.length === 0) throw new Error(`No routine named “${name}” exists for this bot.`);
	if (matches.length > 1) throw new Error(`More than one routine is named “${name}”. Use its routine_id.`);
	return matches[0]!;
}

export function prepareRoutineProposal(
	value: unknown,
	store: RoutineProposalStore,
	botId: string,
	runId: string,
	now = Date.now(),
	options?: PrepareRoutineProposalOptions,
): PreparedRoutineProposal {
	const input = record(value) as BotRoutineToolInput;
	const action = text(input.action, "action", 20);
	if (!ACTIONS.has(action as BotRoutineProposalAction)) {
		throw new Error("action must be create, update, pause, resume, delete, or run_now.");
	}
	const normalizedAction = action as BotRoutineProposalAction;

	const rawTargetBot = input.target_bot_id !== undefined ? input.target_bot_id : input.targetBotId;
	const requestedTargetBotId =
		rawTargetBot === undefined || rawTargetBot === null ? undefined : text(rawTargetBot, "target_bot_id", 128);
	if (requestedTargetBotId && requestedTargetBotId !== botId && options?.allowTargetBot === false) {
		throw new Error("Only the Chief bot may manage routines for another bot.");
	}
	const effectiveBotId = requestedTargetBotId || botId;
	const targetBotField = requestedTargetBotId ? { targetBotId: requestedTargetBotId } : {};

	const mode = optionalMode(input.mode);
	const rawSuppressNoop = input.suppress_noop !== undefined ? input.suppress_noop : input.suppressNoop;
	const suppressNoop = rawSuppressNoop === undefined ? undefined : bool(rawSuppressNoop, "suppress_noop");
	const rawPrecheck = input.precheck_command !== undefined ? input.precheck_command : input.precheckCommand;
	const precheckCommand = optionalCommandNullable(rawPrecheck, "precheck_command", 2_000);
	const model = optionalSingleLineNullable(input.model, "model", 160);
	const rawGateModel = input.gate_model !== undefined ? input.gate_model : input.gateModel;
	const gateModel = optionalSingleLineNullable(rawGateModel, "gate_model", 160);
	const rawMisfire = input.misfire_policy !== undefined ? input.misfire_policy : input.misfirePolicy;
	const misfirePolicy = optionalMisfirePolicy(rawMisfire);
	const track = optionalTrack(input.track);

	if (normalizedAction === "create") {
		const instructions = text(input.instructions, "instructions", 20_000);
		const name = input.name === undefined ? routineName(instructions) : text(input.name, "name", 80);
		const schedule = normalizeSchedule(input, now);
		const enabled = input.enabled === undefined ? true : bool(input.enabled, "enabled");
		if (enabled && store.listRoutines(effectiveBotId).filter(routine => routine.enabled).length >= 50) {
			throw new Error("This bot already has 50 enabled routines. Pause or delete one first.");
		}
		return {
			botId: effectiveBotId,
			runId,
			action: normalizedAction,
			routineId: null,
			name,
			prompt: instructions,
			schedule,
			enabled,
			expectedUpdatedAt: null,
			...targetBotField,
			...(mode !== undefined ? { mode } : {}),
			...(suppressNoop !== undefined ? { suppressNoop } : {}),
			...(precheckCommand !== undefined ? { precheckCommand } : {}),
			...(model !== undefined ? { model } : {}),
			...(gateModel !== undefined ? { gateModel } : {}),
			...(misfirePolicy !== undefined ? { misfirePolicy } : {}),
			...(track !== undefined ? { track } : {}),
		};
	}

	const current = ownedRoutine(store, effectiveBotId, input);
	if (normalizedAction === "update") {
		const name = input.name === undefined ? current.name : text(input.name, "name", 80);
		const prompt =
			input.instructions === undefined ? current.prompt : text(input.instructions, "instructions", 20_000);
		const schedule = hasSchedule(input) ? normalizeSchedule(input, now) : current.schedule;
		const enabled = input.enabled === undefined ? current.enabled : bool(input.enabled, "enabled");

		const nextMode = mode !== undefined ? mode : current.mode;
		const nextSuppressNoop = suppressNoop !== undefined ? suppressNoop : current.suppressNoop;
		const nextPrecheck = precheckCommand !== undefined ? precheckCommand : (current.precheckCommand ?? null);
		const nextModel = model !== undefined ? model : (current.model ?? null);
		const nextGateModel = gateModel !== undefined ? gateModel : (current.gateModel ?? null);
		const nextMisfire = misfirePolicy !== undefined ? misfirePolicy : current.misfirePolicy;
		const nextTrack = track !== undefined ? track : current.track;

		const metadataChanged =
			nextMode !== current.mode ||
			nextSuppressNoop !== current.suppressNoop ||
			nextPrecheck !== (current.precheckCommand ?? null) ||
			nextModel !== (current.model ?? null) ||
			nextGateModel !== (current.gateModel ?? null) ||
			nextMisfire !== current.misfirePolicy ||
			nextTrack !== current.track;

		if (
			name === current.name &&
			prompt === current.prompt &&
			schedule === current.schedule &&
			enabled === current.enabled &&
			!metadataChanged
		) {
			throw new Error("Choose at least one routine field to update.");
		}
		if (
			enabled &&
			!current.enabled &&
			store.listRoutines(effectiveBotId).filter(routine => routine.enabled).length >= 50
		) {
			throw new Error("This bot already has 50 enabled routines. Pause or delete one first.");
		}
		if (enabled && !hasSchedule(input) && nextFireAfter(schedule, now) === null) {
			throw new Error("The schedule has no future run.");
		}
		return {
			botId: effectiveBotId,
			runId,
			action: normalizedAction,
			routineId: current.id,
			name,
			prompt,
			schedule,
			enabled,
			expectedUpdatedAt: current.updatedAt,
			...targetBotField,
			...(mode !== undefined ? { mode: nextMode } : {}),
			...(suppressNoop !== undefined ? { suppressNoop: nextSuppressNoop } : {}),
			...(precheckCommand !== undefined ? { precheckCommand: nextPrecheck } : {}),
			...(model !== undefined ? { model: nextModel } : {}),
			...(gateModel !== undefined ? { gateModel: nextGateModel } : {}),
			...(misfirePolicy !== undefined ? { misfirePolicy: nextMisfire } : {}),
			...(track !== undefined ? { track: nextTrack } : {}),
		};
	}

	if (normalizedAction === "resume") {
		if (!current.enabled && store.listRoutines(effectiveBotId).filter(routine => routine.enabled).length >= 50) {
			throw new Error("This bot already has 50 enabled routines. Pause or delete one first.");
		}
		if (nextFireAfter(current.schedule, now) === null) {
			throw new Error("The schedule has no future run.");
		}
	}

	return {
		botId: effectiveBotId,
		runId,
		action: normalizedAction,
		routineId: current.id,
		name: current.name,
		prompt: current.prompt,
		schedule: current.schedule,
		enabled: normalizedAction === "pause" ? false : normalizedAction === "resume" ? true : current.enabled,
		expectedUpdatedAt: current.updatedAt,
		...targetBotField,
	};
}
