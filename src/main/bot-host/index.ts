import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureNativeForkOmpBinary } from "./native-omp-provisioner";
import { NativeHostSupervisor } from "./native-supervisor";
import type { RemoteHostBackend } from "./protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import { RoutineScheduler } from "./scheduler";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import { startSupervisor } from "./supervisor";
import { type BotHostSupervisor, SupervisorClient } from "./supervisor-client";

function parsePort(raw: string | undefined, fallback: number): number {
	const parsed = Number.parseInt((raw ?? "").trim(), 10);
	if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
	return fallback;
}

const role = process.env.OMP_BOT_ROLE ?? "host";

if (role === "supervisor") {
	startSupervisor(parsePort(process.env.SUPERVISOR_PORT, 7800));
	console.log("[bot-supervisor] ready");
} else {
	const rawBackend = (process.env.OMP_BOT_BACKEND ?? "docker").trim().toLowerCase();
	const hostBackend: RemoteHostBackend = rawBackend === "native" ? "native" : "docker";
	const nativeDataDir = process.env.OMP_BOT_DATA_DIR?.trim() || path.join(os.homedir(), ".omp-bot-host", "data");
	if (hostBackend === "native") {
		fs.mkdirSync(nativeDataDir, { recursive: true, mode: 0o700 });
	}
	const defaultDbPath = hostBackend === "native" ? path.join(nativeDataDir, "bot-host.db") : "/data/bot-host.db";
	const dbPath = process.env.OMP_BOT_DB?.trim() || defaultDbPath;
	const store = new BotStore(dbPath);
	const chief = store.ensureChiefBot();
	store.syncChiefExecutiveRoutines(chief.id, store.getExecutiveSettings());
	const nativeAgentDir =
		process.env.OMP_BOT_AGENT_DIR?.trim() ||
		process.env.PI_CODING_AGENT_DIR?.trim() ||
		process.env.OMP_CODING_AGENT_DIR?.trim() ||
		undefined;
	const nativeSupervisor =
		hostBackend === "native"
			? new NativeHostSupervisor({
					dataDir: nativeDataDir,
					agentDir: nativeAgentDir,
					ompBin: process.env.OMP_BOT_BIN?.trim() || undefined,
					getBotWorkDir: botId => store.getBot(botId)?.workDir ?? null,
				})
			: null;
	const supervisor: BotHostSupervisor =
		nativeSupervisor ??
		new SupervisorClient(
			process.env.OMP_BOT_SUPERVISOR_URL ?? "http://supervisor:7800",
			process.env.SUPERVISOR_TOKEN ?? "",
		);
	const events = new BotEventBus();
	const runtime = new BotRuntime(store, supervisor, events, {
		hostBackend,
		hostPlatform: process.platform,
		forkOmpRpcSupported: hostBackend !== "native",
		dataDir: hostBackend === "native" ? nativeDataDir : path.dirname(dbPath),
		...(nativeSupervisor ? { agentDir: nativeSupervisor.agentDir } : {}),
	});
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
		() => runtime.runPeriodicMaintenance(),
	);
	const server = new BotHostServer(store, runtime);
	const port = parsePort(process.env.OMP_BOT_PORT, hostBackend === "native" ? 18780 : 8080);
	// Native host defaults to loopback (127.0.0.1) unless OMP_BOT_HOST explicitly binds an interface (e.g. 0.0.0.0 in direct mode).
	const hostname = process.env.OMP_BOT_HOST?.trim() || (hostBackend === "native" ? "127.0.0.1" : "0.0.0.0");
	const botsToDrain = runtime.reconcileState();
	void runtime.ensureBrainReady().catch(() => undefined);
	server.start(port, hostname);
	scheduler.start();
	console.log(
		`[bot-host] ready (${hostBackend}/${process.platform} on ${hostname}:${port}); pairing code ${server.pairing.code}`,
	);
	void runtime.reconcileComputers(botsToDrain).catch(error => {
		console.error("[bot-host] background container reconcile failed:", error);
	});
	if (nativeSupervisor) {
		const nativeHostDir = process.env.OMP_BOT_HOST_DIR?.trim() || path.dirname(nativeDataDir);
		const explicitBin = Boolean(process.env.OMP_BOT_BIN?.trim());
		const ompReadyPromise = ensureNativeForkOmpBinary({
			currentBin: nativeSupervisor.ompBin,
			hostDir: nativeHostDir,
			explicitBin,
		})
			.then(res => {
				runtime.setForkOmpRpcSupported(res.supportsConnectorRpc);
				if (res.upgraded && res.binPath !== nativeSupervisor.ompBin) {
					nativeSupervisor.setOmpBin(res.binPath);
					runtime.recycleSessions({ emitConnectorsUpdated: true });
					console.log(`[bot-host] upgraded native omp sidecar to ${res.binPath} (${res.source})`);
				} else if (!res.supportsConnectorRpc) {
					console.warn(
						`[bot-host] native omp binary (${res.binPath}) lacks connector RPC support (get_mcp_servers/get_plugins).`,
					);
				}
			})
			.catch(error => {
				console.warn("[bot-host] native omp sidecar check failed:", error);
			})
			.finally(() => {
				runtime.setOmpReadyGate(null);
			});
		runtime.setOmpReadyGate(ompReadyPromise);
	}

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		try {
			scheduler.stop();
			server.stop();
			await Promise.race([
				Promise.resolve()
					.then(() => runtime.dispose())
					.catch(error => {
						console.error("[bot-host] runtime dispose failed:", error);
					}),
				Bun.sleep(4_000),
			]);
		} finally {
			try {
				store.close();
			} catch (error) {
				console.error("[bot-host] store close failed:", error);
			}
			process.exit(0);
		}
	};
	process.on("SIGTERM", () => {
		void shutdown();
	});
	process.on("SIGINT", () => {
		void shutdown();
	});
}
