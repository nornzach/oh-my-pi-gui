import { BotEventBus, BotRuntime } from "./runtime";
import { RoutineScheduler } from "./scheduler";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import { startSupervisor } from "./supervisor";
import { SupervisorClient } from "./supervisor-client";

const role = process.env.OMP_BOT_ROLE ?? "host";

if (role === "supervisor") {
	startSupervisor(Number(process.env.SUPERVISOR_PORT ?? 7800));
	console.log("[bot-supervisor] ready");
} else {
	const store = new BotStore(process.env.OMP_BOT_DB ?? "/data/bot-host.db");
	store.ensureChiefBot();
	const supervisor = new SupervisorClient(
		process.env.OMP_BOT_SUPERVISOR_URL ?? "http://supervisor:7800",
		process.env.SUPERVISOR_TOKEN ?? "",
	);
	const events = new BotEventBus();
	const runtime = new BotRuntime(store, supervisor, events);
	const scheduler = new RoutineScheduler(
		store,
		(routine, scheduledFor) => {
			void runtime.runRoutine(routine, scheduledFor).catch(error => {
				store.markRoutineOccurrenceStatus(routine.id, scheduledFor, "skipped");
				events.emit({ type: "log", botId: routine.botId, level: "error", message: String(error) });
			});
		},
		events,
		checkBack => {
			void runtime.runCheckBack(checkBack).catch(error => {
				events.emit({ type: "log", botId: checkBack.botId, level: "error", message: String(error) });
			});
		},
	);
	const server = new BotHostServer(store, runtime);
	void runtime
		.reconcile()
		.catch(error => {
			console.error("[bot-host] reconcile failed:", error);
		})
		.finally(() => {
			server.start(Number(process.env.OMP_BOT_PORT ?? 8080));
			scheduler.start();
			console.log(`[bot-host] ready; pairing code ${server.pairing.code}`);
		});

	const shutdown = () => {
		scheduler.stop();
		server.stop();
		runtime.dispose();
		store.close();
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
