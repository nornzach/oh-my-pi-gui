import { nextFireAfter } from "../../shared/schedule";
import type { BotRoutine } from "./protocol";
import type { BotStore } from "./store";

const TICK_MS = 30_000;
const MAX_DAILY_ROUTINE_RUNS = 24;

export class RoutineScheduler {
	readonly #store: BotStore;
	readonly #onDue: (routine: BotRoutine, scheduledFor: number) => void;
	#timer: NodeJS.Timeout | null = null;

	constructor(store: BotStore, onDue: (routine: BotRoutine, scheduledFor: number) => void) {
		this.#store = store;
		this.#onDue = onDue;
	}

	start(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => this.tick(), TICK_MS);
		this.tick();
	}

	stop(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = null;
	}

	tick(now = Date.now()): void {
		for (const routine of this.#store.dueRoutines(now)) {
			const scheduledFor = routine.nextRunAt ?? now;
			if (routine.schedule.kind === "once") {
				this.#store.updateRoutine(routine.id, { enabled: false, nextRunAt: null });
			} else {
				this.#store.updateRoutine(routine.id, { nextRunAt: nextFireAfter(routine.schedule, now) });
			}
			if (!this.#store.tryClaimRoutineOccurrence(routine.id, routine.botId, scheduledFor, now)) continue;
			if (this.#store.countBotRoutineRunsSince(routine.botId, now - 24 * 60 * 60_000) > MAX_DAILY_ROUTINE_RUNS) {
				this.#store.markRoutineOccurrenceStatus(routine.id, scheduledFor, "capped");
				this.#store.addAudit(
					routine.botId,
					"routine.guardrail_cap",
					"deny",
					`Daily unattended cap (${MAX_DAILY_ROUTINE_RUNS}) reached for ${routine.name}`,
				);
				continue;
			}
			this.#onDue(routine, scheduledFor);
		}
	}
}
