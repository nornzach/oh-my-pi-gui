import { afterEach, describe, expect, test } from "bun:test";
import { prepareRoutineProposal } from "./routine-proposals";
import { BotStore } from "./store";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
	const store = new BotStore(":memory:");
	cleanups.push(() => store.close());
	const bot = store.createBot({ name: "Routine Bot" });
	return { store, bot };
}

describe("routine proposal preparation", () => {
	test("derives a name and normalizes a weekly request without writing a routine", () => {
		const { store, bot } = fixture();
		const proposal = prepareRoutineProposal(
			{
				action: "create",
				instructions: "Summarize unread messages.",
				schedule_type: "weekly",
				time: "09:00",
				weekdays: ["monday", "wednesday", "friday"],
				timezone: "Asia/Kolkata",
			},
			store,
			bot.id,
			"run-1",
			1_800_000_000_000,
		);

		expect(proposal).toMatchObject({
			botId: bot.id,
			runId: "run-1",
			action: "create",
			name: "Summarize unread messages.",
			prompt: "Summarize unread messages.",
			schedule: { kind: "cron", expr: "0 9 * * 1,3,5", tz: "Asia/Kolkata" },
			enabled: true,
			expectedUpdatedAt: null,
		});
		expect(store.listRoutines(bot.id)).toEqual([]);
	});

	test("normalizes daily language to a daily cron instead of an enumerated weekday list", () => {
		const { store, bot } = fixture();
		const proposal = prepareRoutineProposal(
			{
				action: "create",
				instructions: "Check the inbox.",
				schedule_type: "daily",
				time: "09:00",
				timezone: "UTC",
			},
			store,
			bot.id,
			"run-1",
			1_800_000_000_000,
		);

		expect(proposal.schedule).toEqual({ kind: "cron", expr: "0 9 * * *", tz: "UTC" });
	});

	test("rejects intervals below the five-minute floor and invalid timezones", () => {
		const { store, bot } = fixture();
		expect(() =>
			prepareRoutineProposal(
				{ action: "create", instructions: "Check", schedule_type: "interval", every_minutes: 1 },
				store,
				bot.id,
				"run-1",
			),
		).toThrow("from 5 to 1440");
		expect(() =>
			prepareRoutineProposal(
				{
					action: "create",
					instructions: "Check",
					schedule_type: "cron",
					expression: "0 9 * * *",
					timezone: "Mars/Olympus",
				},
				store,
				bot.id,
				"run-1",
			),
		).toThrow("Invalid cron expression or timezone");
	});

	test("updates by unique name while preserving omitted fields and the expected revision", () => {
		const { store, bot } = fixture();
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "Morning brief",
				prompt: "Summarize the inbox.",
				schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
			},
			1_800_000_060_000,
		);
		const proposal = prepareRoutineProposal(
			{ action: "update", routine_name: "morning brief", instructions: "Summarize the inbox and calendar." },
			store,
			bot.id,
			"run-1",
		);

		expect(proposal).toMatchObject({
			action: "update",
			routineId: routine.id,
			name: "Morning brief",
			prompt: "Summarize the inbox and calendar.",
			schedule: routine.schedule,
			enabled: true,
			expectedUpdatedAt: routine.updatedAt,
		});
	});

	test("refuses a routine owned by another bot", () => {
		const { store, bot } = fixture();
		const other = store.createBot({ name: "Other Bot" });
		const routine = store.createRoutine(
			{
				botId: other.id,
				name: "Private routine",
				prompt: "Do not touch.",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
			},
			Date.now() + 60_000,
		);

		expect(() => prepareRoutineProposal({ action: "pause", routine_id: routine.id }, store, bot.id, "run-1")).toThrow(
			"does not exist for this bot",
		);
	});
});
