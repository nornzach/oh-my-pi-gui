import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NewerDatabaseSchemaError } from "../../shared/bot-db-version";
import { isSupportedHttpProxyUrl, resolveHttpProxyForUrl, rewriteLoopbackProxyForDocker } from "../../shared/proxy";
import { createRemoteCdpSecretInjector, type RemoteCdpBrowserSecretInjector } from "./cdp-secret-injector";
import { waitForAllComputerToolCleanups } from "./computer-tools";
import { ensureNativeForkOmpBinary } from "./native-omp-provisioner";
import { NativeHostSupervisor } from "./native-supervisor";
import type { RemoteHostBackend } from "./protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import {
	BootCrashTracker,
	BotHostSafeModeServer,
	probeDbSchemaVersionReadOnly,
	resolveSafeModeUpgradeCallback,
	type SafeModeUpgradeStatus,
} from "./safe-mode";
import { RoutineScheduler } from "./scheduler";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import { startSupervisor } from "./supervisor";
import { type BotHostSupervisor, SupervisorClient } from "./supervisor-client";

type ProxyFetchInit = RequestInit & { proxy?: string | { url: string; headers?: HeadersInit } };

const BOT_HOST_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"PI_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
] as const;

export function prepareBotHostProxyEnv(
	env: Record<string, string | undefined> = process.env,
	options?: { rewriteLoopbackForDocker?: boolean },
): void {
	const rewriteLoopback = options?.rewriteLoopbackForDocker === true;
	for (const key of BOT_HOST_PROXY_ENV_KEYS) {
		const raw = env[key]?.trim();
		if (!raw) continue;
		if (!isSupportedHttpProxyUrl(raw)) {
			delete env[key];
			continue;
		}
		if (rewriteLoopback) {
			env[key] = rewriteLoopbackProxyForDocker(raw).url;
		}
	}
}

export function sanitizeUnsupportedBotHostProxyEnv(env: Record<string, string | undefined> = process.env): void {
	prepareBotHostProxyEnv(env, { rewriteLoopbackForDocker: false });
}

export function isRunningInsideDockerBackend(
	env: Record<string, string | undefined> = process.env,
	existsFn: (target: string) => boolean = fs.existsSync,
): boolean {
	const rawBackend = env.OMP_BOT_BACKEND?.trim().toLowerCase();
	if (rawBackend === "native") return false;
	return existsFn("/.dockerenv") || existsFn("/run/.containerenv");
}

export function createBotHostProxyFetch(
	baseFetch: typeof globalThis.fetch,
	env: Record<string, string | undefined> = process.env,
): typeof globalThis.fetch {
	const wrapped = ((input: string | URL | Request, init?: ProxyFetchInit): Promise<Response> => {
		if (init && "proxy" in init && init.proxy !== undefined) {
			return baseFetch(input, init);
		}
		const targetUrl =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: typeof Request !== "undefined" && input instanceof Request
						? input.url
						: "";
		const proxy = targetUrl ? resolveHttpProxyForUrl(targetUrl, env) : null;
		if (!proxy) {
			return baseFetch(input, init);
		}
		const nextInit: ProxyFetchInit = { ...init, proxy };
		return baseFetch(input, nextInit);
	}) as typeof globalThis.fetch;
	return Object.assign(wrapped, baseFetch);
}

let botHostProxyFetchInstalled = false;

export function installBotHostProxyFetch(): void {
	if (botHostProxyFetchInstalled) return;
	botHostProxyFetchInstalled = true;
	prepareBotHostProxyEnv(process.env, { rewriteLoopbackForDocker: isRunningInsideDockerBackend(process.env) });
	globalThis.fetch = createBotHostProxyFetch(globalThis.fetch, process.env);
}

function parsePort(raw: string | undefined, fallback: number): number {
	const parsed = Number.parseInt((raw ?? "").trim(), 10);
	if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
	return fallback;
}

const isMainEntry = (import.meta as ImportMeta & { main?: boolean }).main !== false;

if (isMainEntry) {
	installBotHostProxyFetch();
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
		const dataDir = hostBackend === "native" ? nativeDataDir : path.dirname(dbPath);
		const port = parsePort(process.env.OMP_BOT_PORT, hostBackend === "native" ? 18780 : 8080);
		// Native host defaults to loopback (127.0.0.1) unless OMP_BOT_HOST explicitly binds an interface (e.g. 0.0.0.0 in direct mode).
		const hostname = process.env.OMP_BOT_HOST?.trim() || (hostBackend === "native" ? "127.0.0.1" : "0.0.0.0");

		const crashTracker = new BootCrashTracker(dataDir);

		const enterSafeMode = (params: {
			reason: string;
			dbSchemaVersion?: number | null;
			crashCount: number;
			recoveryHint: string;
		}): void => {
			console.error(`[bot-host] ENTERING SAFE MODE: ${params.reason}`);
			console.warn(`[bot-host] Recovery hint: ${params.recoveryHint}`);
			let safeUpgradeStatus: SafeModeUpgradeStatus = {
				status: "idle",
				state: "idle",
				startedAt: null,
				finishedAt: null,
				error: null,
				updatedAt: Date.now(),
			};
			let safeServerRef: BotHostSafeModeServer | null = null;
			const onUpgrade = resolveSafeModeUpgradeCallback({
				hostBackend,
				dataDir,
				crashTracker,
				onStatusChange: nextStatus => {
					safeUpgradeStatus = nextStatus;
					safeServerRef?.setUpgradeStatus(nextStatus);
				},
			});
			const safeServer = new BotHostSafeModeServer({
				safeModeReason: params.reason,
				dbPath,
				dbSchemaVersion: params.dbSchemaVersion ?? null,
				crashCount: params.crashCount,
				recoveryHint: params.recoveryHint,
				hostBackend,
				hostPlatform: process.platform,
				onUpgrade,
				getUpgradeStatus: () => safeUpgradeStatus,
			});
			safeServerRef = safeServer;
			safeServer.start(port, hostname);
			console.log(`[bot-host] Safe Mode listening on ${hostname}:${port} (read-only recovery endpoint)`);
			const stopSafeMode = () => {
				safeServer.stop();
				process.exit(0);
			};
			process.on("SIGTERM", stopSafeMode);
			process.on("SIGINT", stopSafeMode);
		};

		let bootAttempt = { crashLoopDetected: false, crashCount: 0 };
		try {
			bootAttempt = crashTracker.recordBootAttempt();
		} catch (trackerErr) {
			console.warn("[bot-host] failed to record boot attempt:", trackerErr);
		}

		if (bootAttempt.crashLoopDetected) {
			const probedVersion = probeDbSchemaVersionReadOnly(dbPath);
			enterSafeMode({
				reason: `Crash loop detected (${bootAttempt.crashCount} consecutive boot attempts within 5 minutes).`,
				dbSchemaVersion: probedVersion,
				crashCount: bootAttempt.crashCount,
				recoveryHint:
					"Inspect bot-host logs, trigger an upgrade via POST /api/host/upgrade, or remove boot-crash.json once the underlying fault is fixed.",
			});
		} else {
			let store: BotStore | null = null;
			let scheduler: RoutineScheduler | null = null;
			let server: BotHostServer | null = null;
			let runtime: BotRuntime | null = null;
			let nativeSupervisorRef: NativeHostSupervisor | null = null;
			let cdpSecretInjector: RemoteCdpBrowserSecretInjector | null = null;
			try {
				store = new BotStore(dbPath);
				const recoveredMcp = store.recoverStaleMcpIdempotency();
				if (recoveredMcp > 0) {
					console.warn(
						`[bot-host] marked ${recoveredMcp} stale in-flight MCP idempotency record(s) as outcome_unknown`,
					);
				}
				const chief = store.ensureChiefBot();
				store.syncChiefExecutiveRoutines(chief.id, store.getExecutiveSettings());
				const nativeAgentDir =
					process.env.OMP_BOT_AGENT_DIR?.trim() ||
					process.env.PI_CODING_AGENT_DIR?.trim() ||
					process.env.OMP_CODING_AGENT_DIR?.trim() ||
					undefined;
				const activeStore = store;
				const nativeSupervisor =
					hostBackend === "native"
						? new NativeHostSupervisor({
								dataDir: nativeDataDir,
								agentDir: nativeAgentDir,
								ompBin: process.env.OMP_BOT_BIN?.trim() || undefined,
								getBotWorkDir: botId => activeStore.getBot(botId)?.workDir ?? null,
							})
						: null;
				nativeSupervisorRef = nativeSupervisor;
				const supervisor: BotHostSupervisor =
					nativeSupervisor ??
					new SupervisorClient(
						process.env.OMP_BOT_SUPERVISOR_URL ?? "http://supervisor:7800",
						process.env.SUPERVISOR_TOKEN ?? "",
					);
				const events = new BotEventBus();
				const activeCdpInjector = createRemoteCdpSecretInjector({ supervisor, hostBackend });
				cdpSecretInjector = activeCdpInjector;
				runtime = new BotRuntime(activeStore, supervisor, events, {
					hostBackend,
					hostPlatform: process.platform,
					forkOmpRpcSupported: hostBackend !== "native",
					dataDir,
					browserSecretInjector: activeCdpInjector,
					...(nativeSupervisor ? { agentDir: nativeSupervisor.agentDir } : {}),
				});
				const activeRuntime = runtime;
				scheduler = new RoutineScheduler(
					activeStore,
					(routine, scheduledFor) => {
						void activeRuntime.runRoutine(routine, scheduledFor).catch(error => {
							activeStore.markRoutineOccurrenceStatus(routine.id, scheduledFor, "skipped");
							events.emit({ type: "log", botId: routine.botId, level: "error", message: String(error) });
						});
					},
					events,
					checkBack => {
						void activeRuntime.runCheckBack(checkBack).catch(error => {
							events.emit({ type: "log", botId: checkBack.botId, level: "error", message: String(error) });
						});
					},
					() => activeRuntime.runPeriodicMaintenance(),
					expiredWait => {
						void activeRuntime.handleExpiredAgentWait(expiredWait).catch(error => {
							events.emit({ type: "log", botId: expiredWait.botId, level: "error", message: String(error) });
						});
					},
				);
				server = new BotHostServer(activeStore, activeRuntime);
				const botsToDrain = activeRuntime.reconcileState();
				void activeRuntime.ensureBrainReady().catch(() => undefined);
				// Arm the Native omp ready gate BEFORE starting HTTP, scheduler, or draining recovered runs
				// so startup routines and queued runs wait for sidecar provisioning instead of spawning an old binary.
				if (nativeSupervisor) {
					const nativeHostDir = process.env.OMP_BOT_HOST_DIR?.trim() || path.dirname(nativeDataDir);
					const explicitBin = Boolean(process.env.OMP_BOT_BIN?.trim());
					const ompReadyPromise = ensureNativeForkOmpBinary({
						currentBin: nativeSupervisor.ompBin,
						hostDir: nativeHostDir,
						explicitBin,
					})
						.then(res => {
							activeRuntime.setForkOmpRpcSupported(res.supportsConnectorRpc);
							if (res.upgraded && res.binPath !== nativeSupervisor.ompBin) {
								nativeSupervisor.setOmpBin(res.binPath);
								activeRuntime.recycleSessions({ emitConnectorsUpdated: true });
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
							activeRuntime.setOmpReadyGate(null);
						});
					activeRuntime.setOmpReadyGate(ompReadyPromise);
				}
				server.start(port, hostname);
				scheduler.start();

				const healthyTimer = setTimeout(() => {
					crashTracker.markHealthy();
				}, 15_000);
				healthyTimer.unref?.();

				console.log(
					`[bot-host] ready (${hostBackend}/${process.platform} on ${hostname}:${port}); pairing code ${server.pairing.code}`,
				);
				void activeRuntime.reconcileComputers(botsToDrain).catch(error => {
					console.error("[bot-host] background container reconcile failed:", error);
				});

				let shuttingDown = false;
				const activeScheduler = scheduler;
				const activeServer = server;
				const shutdown = async () => {
					if (shuttingDown) return;
					shuttingDown = true;
					clearTimeout(healthyTimer);
					try {
						activeScheduler.stop();
						activeServer.stop();
						activeCdpInjector.dispose();
						await Promise.race([
							Promise.resolve()
								.then(async () => {
									await activeRuntime.dispose();
									await waitForAllComputerToolCleanups(2_500);
									await nativeSupervisor?.dispose();
								})
								.catch(error => {
									console.error("[bot-host] runtime dispose failed:", error);
								}),
							Bun.sleep(6_000),
						]);
					} finally {
						try {
							activeStore.close();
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
			} catch (err) {
				try {
					scheduler?.stop();
				} catch {
					// ignore partial cleanup error
				}
				try {
					server?.stop();
				} catch {
					// ignore partial cleanup error
				}
				try {
					cdpSecretInjector?.dispose();
				} catch {
					// ignore partial cleanup error
				}
				try {
					void Promise.resolve(runtime?.dispose())
						.then(() => waitForAllComputerToolCleanups(1_500))
						.then(() => nativeSupervisorRef?.dispose())
						.catch(() => undefined);
				} catch {
					// ignore partial cleanup error
				}
				try {
					store?.close();
				} catch {
					// ignore partial cleanup error
				}
				if (err instanceof NewerDatabaseSchemaError) {
					enterSafeMode({
						reason: err.message,
						dbSchemaVersion: err.dbSchemaVersion,
						crashCount: bootAttempt.crashCount,
						recoveryHint: `Upgrade the bot-host binary to a version supporting database schema v${err.dbSchemaVersion} (this binary supports up to v${err.supportedSchemaVersion}). The database was left untouched.`,
					});
				} else {
					const probedVersion = probeDbSchemaVersionReadOnly(dbPath);
					enterSafeMode({
						reason: err instanceof Error ? err.message : String(err),
						dbSchemaVersion: probedVersion,
						crashCount: bootAttempt.crashCount,
						recoveryHint:
							"Inspect bot-host startup logs and trigger an upgrade via POST /api/host/upgrade or repair the data directory before restarting.",
					});
				}
			}
		}
	}
}
