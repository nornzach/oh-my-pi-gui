import { describe, expect, it } from "vitest";
import type { BotRoutine } from "./bot-protocol";
import { prepareRoutineProposal, type RoutineProposalStore } from "./bot-routine-proposals";

const NOW = Date.parse("2026-03-01T10:00:00Z");

function makeRoutine(id: string, overrides: Partial<BotRoutine> = {}): BotRoutine {
	return {
		id,
		botId: "bot-1",
		name: `Routine ${id}`,
		prompt: "Do work.",
		schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
		enabled: true,
		nextRunAt: NOW + 60_000,
		createdAt: NOW - 1_000,
		updatedAt: NOW - 1_000,
		...overrides,
	};
}

function makeStore(routines: BotRoutine[]): RoutineProposalStore {
	return {
		getRoutine: id => routines.find(routine => routine.id === id) ?? null,
		listRoutines: botId => (botId ? routines.filter(routine => routine.botId === botId) : routines),
	};
}

describe("bot-routine-proposals validation", () => {
	it("rejects calendar rollover dates and out-of-range clock/offset fields in instant()", () => {
		const store = makeStore([]);
		for (const badAt of [
			"2026-02-31T10:00:00Z",
			"2026-02-29T10:00:00Z",
			"2026-04-31T10:00:00+02:00",
			"2026-03-10T24:00:00Z",
			"2026-03-10T10:60:00Z",
			"2026-03-10T10:00:00+25:00",
			"2026-03-10T10:00:00+02:60",
		]) {
			expect(
				() =>
					prepareRoutineProposal(
						{ action: "create", instructions: "Ping", schedule_type: "once", at: badAt },
						store,
						"bot-1",
						"run-1",
						NOW,
					),
				badAt,
			).toThrow();
		}

		// Leap day in a leap year is accepted when in the future.
		const leap = prepareRoutineProposal(
			{ action: "create", instructions: "Ping", schedule_type: "once", at: "2028-02-29T10:00:00Z" },
			store,
			"bot-1",
			"run-1",
			NOW,
		);
		expect(leap.schedule).toEqual({ kind: "once", at: Date.parse("2028-02-29T10:00:00Z") });
	});

	it("rejects action=resume when the bot already has 50 enabled routines", () => {
		const routines = Array.from({ length: 50 }, (_, index) => makeRoutine(`r-${index}`));
		const paused = makeRoutine("paused-one", { enabled: false, nextRunAt: null });
		const store = makeStore([...routines, paused]);

		expect(() =>
			prepareRoutineProposal({ action: "resume", routine_id: paused.id }, store, "bot-1", "run-1", NOW),
		).toThrow("50 enabled routines");
	});

	it("rejects action=resume and action=update(enabled=true) when the existing schedule has no future run", () => {
		const pastOnce = makeRoutine("past-once", {
			enabled: false,
			nextRunAt: null,
			schedule: { kind: "once", at: NOW - 60_000 },
		});
		const store = makeStore([pastOnce]);

		expect(() =>
			prepareRoutineProposal({ action: "resume", routine_id: pastOnce.id }, store, "bot-1", "run-1", NOW),
		).toThrow("no future run");

		expect(() =>
			prepareRoutineProposal(
				{ action: "update", routine_id: pastOnce.id, enabled: true },
				store,
				"bot-1",
				"run-1",
				NOW,
			),
		).toThrow("no future run");
	});

	it("allows action=resume under the cap when the schedule has a future run", () => {
		const paused = makeRoutine("paused-ok", { enabled: false, nextRunAt: null });
		const store = makeStore([paused]);

		const proposal = prepareRoutineProposal(
			{ action: "resume", routine_id: paused.id },
			store,
			"bot-1",
			"run-1",
			NOW,
		);
		expect(proposal).toMatchObject({ action: "resume", routineId: paused.id, enabled: true });
	});
});
