import type { BotAgentWait, BotRoutine } from "./protocol";
import type { BotEventBus } from "./runtime";
import type { BotCheckBack, BotStore } from "./store";

const TICK_MS = 30_000;
const MAX_DAILY_ROUTINE_RUNS = 24;
const PRUNE_INTERVAL_MS = 24 * 60 * 60_000;

export class RoutineScheduler {
	readonly #store: BotStore;
	readonly #onDue: (routine: BotRoutine, scheduledFor: number) => void;
	readonly #events?: BotEventBus;
	readonly #onCheckBackDue?: (checkBack: BotCheckBack) => void;
	readonly #onTickMaintenance?: (now?: number) => Promise<void> | void;
	readonly #onWaitExpired?: (wait: BotAgentWait) => Promise<void> | void;
	readonly #onDailyPrune?: (now: number) => Promise<void> | void;
	readonly #auditedCappedCheckBacks = new Set<string>();
	readonly #auditedCappedOnceRoutines = new Set<string>();
	#timer: NodeJS.Timeout | null = null;
	#lastPruneAt = 0;
	#maintenanceInFlight = false;

	constructor(
		store: BotStore,
		onDue: (routine: BotRoutine, scheduledFor: number) => void,
		events?: BotEventBus,
		onCheckBackDue?: (checkBack: BotCheckBack) => void,
		onTickMaintenance?: (now?: number) => Promise<void> | void,
		onWaitExpired?: (wait: BotAgentWait) => Promise<void> | void,
		onDailyPrune?: (now: number) => Promise<void> | void,
	) {
		this.#store = store;
		this.#onDue = onDue;
		this.#events = events;
		this.#onCheckBackDue = onCheckBackDue;
		this.#onTickMaintenance = onTickMaintenance;
		this.#onWaitExpired = onWaitExpired;
		this.#onDailyPrune = onDailyPrune;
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

	#dailyBudgetForRoutine(routine: BotRoutine, now: number): { count: number; limit: number } {
		const windowStart = now - 24 * 60 * 60_000;
		if (routine.track === "heartbeat") {
			const heartbeatIntervalMin = Math.max(5, this.#store.getExecutiveSettings().heartbeatIntervalMin || 60);
			const limit = Math.max(48, Math.ceil(1440 / heartbeatIntervalMin) + 16);
			const count = this.#store.countBotRoutineRunsSince(routine.botId, windowStart, {
				onlyTracks: ["heartbeat"],
			});
			return { count, limit };
		}
		const count = this.#store.countBotRoutineRunsSince(routine.botId, windowStart, {
			excludeTracks: ["heartbeat"],
		});
		return { count, limit: MAX_DAILY_ROUTINE_RUNS };
	}

	tick(now = Date.now()): void {
		if (this.#onTickMaintenance && !this.#maintenanceInFlight) {
			this.#maintenanceInFlight = true;
			Promise.resolve()
				.then(() => this.#onTickMaintenance?.(now))
				.catch(() => undefined)
				.finally(() => {
					this.#maintenanceInFlight = false;
				});
		}
		if (this.#onWaitExpired) {
			for (const wait of this.#store.dueExpiredWaits(now)) {
				try {
					const bot = this.#store.getBot(wait.botId);
					if (bot && (bot.status === "stopped" || this.#store.getComputer(wait.botId).takeover)) {
						continue;
					}
					const expired = this.#store.closeAgentWait(
						wait.id,
						"expired",
						"Wait expired before wake event arrived.",
					);
					if (!expired) continue;
					this.#events?.emit({ type: "wait.updated", wait: expired });
					if (bot) {
						void Promise.resolve(this.#onWaitExpired(expired)).catch(() => undefined);
					}
				} catch {
					// isolate failing wait expiry iteration so remaining waits still sweep
				}
			}
		}
		if (now - this.#lastPruneAt >= PRUNE_INTERVAL_MS) {
			this.#lastPruneAt = now;
			try {
				this.#store.pruneOldData(30, now);
			} catch {
				// non-fatal background retention sweep
			}
			if (this.#onDailyPrune) {
				void Promise.resolve(this.#onDailyPrune(now)).catch(() => undefined);
			}
		}
		for (const routine of this.#store.dueRoutines(now)) {
			try {
				// Defer due routines (especially one-shots) while bot is stopped or under human takeover (#10).
				const bot = this.#store.getBot(routine.botId);
				if (!bot || bot.status === "stopped") continue;
				if (this.#store.getComputer(routine.botId).takeover) continue;

				// Defer one-shot routines BEFORE claiming if daily cap is reached so they are not permanently disabled.
				if (routine.schedule.kind === "once") {
					const budget = this.#dailyBudgetForRoutine(routine, now);
					if (budget.count >= budget.limit) {
						if (!this.#auditedCappedOnceRoutines.has(routine.id)) {
							this.#auditedCappedOnceRoutines.add(routine.id);
							const entry = this.#store.addAudit(
								routine.botId,
								"routine.guardrail_cap",
								"deny",
								`Daily unattended cap (${budget.limit}) reached; one-shot "${routine.name}" deferred`,
							);
							this.#events?.emit({ type: "audit.created", entry });
						}
						continue;
					}
				}
				this.#auditedCappedOnceRoutines.delete(routine.id);

				const claim = this.#store.claimDueRoutine(routine, now);
				this.#events?.emit({ type: "routine.updated", routine: claim.routine });
				if (claim.action === "duplicate") continue;
				if (claim.action === "missed") {
					const entry = this.#store.addAudit(
						routine.botId,
						"routine.missed",
						"info",
						`Skipped overdue routine "${routine.name}" (scheduled for ${new Date(claim.scheduledFor).toISOString()})`,
					);
					this.#events?.emit({ type: "audit.created", entry });
					continue;
				}
				const scheduledFor = claim.scheduledFor;
				const budgetAfterClaim = this.#dailyBudgetForRoutine(claim.routine, now);
				if (budgetAfterClaim.count > budgetAfterClaim.limit) {
					this.#store.markRoutineOccurrenceStatus(routine.id, scheduledFor, "capped");
					const entry = this.#store.addAudit(
						routine.botId,
						"routine.guardrail_cap",
						"deny",
						`Daily unattended cap (${budgetAfterClaim.limit}) reached for ${routine.name}`,
					);
					this.#events?.emit({ type: "audit.created", entry });
					continue;
				}
				this.#onDue(claim.routine, scheduledFor);
			} catch {
				// isolate failing routine iteration so remaining due routines still fire
			}
		}
		if (this.#onCheckBackDue) {
			for (const cb of this.#store.dueCheckBacks(now)) {
				try {
					const bot = this.#store.getBot(cb.botId);
					if (!bot) {
						this.#store.markCheckBackFired(cb.id, now);
						continue;
					}
					// Defer check-backs while bot is stopped, under human takeover, or temporarily at daily cap (#10).
					if (bot.status === "stopped") continue;
					if (this.#store.getComputer(cb.botId).takeover) continue;
					const nonHeartbeatCount = this.#store.countBotRoutineRunsSince(cb.botId, now - 24 * 60 * 60_000, {
						excludeTracks: ["heartbeat"],
					});
					if (nonHeartbeatCount >= MAX_DAILY_ROUTINE_RUNS) {
						if (!this.#auditedCappedCheckBacks.has(cb.id)) {
							this.#auditedCappedCheckBacks.add(cb.id);
							const entry = this.#store.addAudit(
								cb.botId,
								"bot.check_back.capped",
								"deny",
								`Daily unattended cap (${MAX_DAILY_ROUTINE_RUNS}) reached; check-back deferred`,
							);
							this.#events?.emit({ type: "audit.created", entry });
						}
						continue;
					}
					this.#auditedCappedCheckBacks.delete(cb.id);
					if (!this.#store.markCheckBackFired(cb.id, now)) continue;
					this.#store.recordUnattendedExecution(`checkback:${cb.id}`, "check_back", cb.botId, null, now);
					this.#onCheckBackDue(cb);
				} catch {
					// isolate failing check-back iteration so remaining check-backs still fire
				}
			}
		}
	}
}
