import { nextFireAfter } from "../../shared/schedule";
import type { BotRoutine } from "./protocol";
import type { BotEventBus } from "./runtime";
import type { BotStore } from "./store";

const TICK_MS = 30_000;
const MAX_DAILY_ROUTINE_RUNS = 24;

export class RoutineScheduler {
	readonly #store: BotStore;
	readonly #onDue: (routine: BotRoutine, scheduledFor: number) => void;
	readonly #events?: BotEventBus;
	#timer: NodeJS.Timeout | null = null;

	constructor(store: BotStore, onDue: (routine: BotRoutine, scheduledFor: number) => void, events?: BotEventBus) {
		this.#store = store;
		this.#onDue = onDue;
		this.#events = events;
	}

	start(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => this.tick(), TICK_MS);
		this.#timer.unref?.();
		this.tick();
	}

	stop(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = null;
	}

	tick(now = Date.now()): void {
		for (const routine of this.#store.dueRoutines(now)) {
			const scheduledFor = routine.nextRunAt ?? now;
			const updated =
				routine.schedule.kind === "once"
					? this.#store.updateRoutine(routine.id, { enabled: false, nextRunAt: null })
					: this.#store.updateRoutine(routine.id, { nextRunAt: nextFireAfter(routine.schedule, now) });
			if (updated) this.#events?.emit({ type: "routine.updated", routine: updated });
			if (!this.#store.tryClaimRoutineOccurrence(routine.id, routine.botId, scheduledFor, now)) continue;
			if (this.#store.countBotRoutineRunsSince(routine.botId, now - 24 * 60 * 60_000) > MAX_DAILY_ROUTINE_RUNS) {
				this.#store.markRoutineOccurrenceStatus(routine.id, scheduledFor, "capped");
				const entry = this.#store.addAudit(
					routine.botId,
					"routine.guardrail_cap",
					"deny",
					`Daily unattended cap (${MAX_DAILY_ROUTINE_RUNS}) reached for ${routine.name}`,
				);
				this.#events?.emit({ type: "audit.created", entry });
				continue;
			}
			this.#onDue(routine, scheduledFor);
		}
	}
}
