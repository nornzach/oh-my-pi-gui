/**
 * The GUI's built-in stats dashboard server, spawned from the SAME bundled
 * omp binary as the agent sidecar (`omp stats --no-open`).
 *
 * Internal to the GUI's closed loop: spawned on app start, killed on quit (and
 * exits by itself if the app dies without quitting), localhost-only. No external `omp stats` process is required and none is
 * consulted — if an external process already owns the port, this reports the
 * conflict rather than silently using it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { dropUnsupportedProxies } from "./proxy-env";
import { MAX_RESTART_ATTEMPTS, RestartBudget, type Revive } from "./stats-restart-policy";

// Bind a private ephemeral port; separate GUI instances must not share an index or listener.
const DEFAULT_PORT = 0;
/** Shut down an idle stats server after 30 minutes with no dashboard reads. */
export const DEFAULT_STATS_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** Startup watchdog: recover a stats server child that never announces its port. */
export const DEFAULT_STATS_STARTUP_TIMEOUT_MS = 60_000;
/** Grace period before escalating `SIGTERM` to `SIGKILL` on stop/kill. */
const DEFAULT_STOP_TIMEOUT_MS = 3_500;

export interface StatsServerOptions {
	/** Idle shutdown timeout in ms (0 disables auto-shutdown; default: 30 minutes). */
	idleTimeoutMs?: number;
	/** Startup watchdog timeout in ms (0 disables; default: 60 seconds). */
	startupTimeoutMs?: number;
	/** Grace period before escalating SIGTERM to SIGKILL on teardown (default: 3.5 seconds). */
	stopTimeoutMs?: number;
}

export class StatsServerManager extends EventEmitter {
	#child: ChildProcess | null = null;
	#budget = new RestartBudget();
	#restartTimer: NodeJS.Timeout | null = null;
	#idleTimer: NodeJS.Timeout | null = null;
	#startupTimer: NodeJS.Timeout | null = null;
	#started = false;
	#disposed = false;
	#port = DEFAULT_PORT;
	readonly #binaryPath: string;
	readonly #idleTimeoutMs: number;
	readonly #startupTimeoutMs: number;
	readonly #stopTimeoutMs: number;

	constructor(binaryPath: string, options?: StatsServerOptions) {
		super();
		this.#binaryPath = binaryPath;
		this.#idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_STATS_IDLE_TIMEOUT_MS;
		this.#startupTimeoutMs = options?.startupTimeoutMs ?? DEFAULT_STATS_STARTUP_TIMEOUT_MS;
		this.#stopTimeoutMs = options?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
	}

	get port(): number {
		return this.#port;
	}

	start(): void {
		if (this.#disposed) return;
		this.#started = true;
		if (this.#port > 0) this.#resetIdleTimer();
		if (this.#child || this.#restartTimer) return;
		this.#spawn();
	}

	/** Reset the idle shutdown timer whenever stats are accessed. */
	touchActivity(): void {
		if (this.#disposed) return;
		if (this.#port > 0) {
			this.#resetIdleTimer();
		}
	}

	/**
	 * Bring the server up because something now wants to read it. Without this,
	 * a manager that spent its restart budget stays at port 0 for the rest of the
	 * session and every dashboard read answers "not ready" forever.
	 * When deferred cold-boot (or idle shutdown) has not spawned the server yet,
	 * starts it immediately without consuming a crash-revive round.
	 */
	ensureRunning(): Revive {
		if (this.#disposed) return "exhausted";
		if (this.#child || this.#restartTimer) {
			if (this.#port > 0) this.#resetIdleTimer();
			return "already-pending";
		}
		if (!this.#started) {
			this.#started = true;
			this.#spawn();
			return "scheduled";
		}
		const verdict = this.#budget.revive(Date.now());
		if (verdict === "scheduled") {
			this.#spawn();
		}
		return verdict;
	}

	#resetIdleTimer(): void {
		this.#clearIdleTimer();
		if (this.#disposed || this.#idleTimeoutMs <= 0) return;
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = null;
			this.stop();
		}, this.#idleTimeoutMs);
		this.#idleTimer.unref?.();
	}

	#clearIdleTimer(): void {
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = null;
		}
	}

	#clearStartupTimer(): void {
		if (this.#startupTimer) {
			clearTimeout(this.#startupTimer);
			this.#startupTimer = null;
		}
	}

	#terminateChild(child: ChildProcess | null): void {
		if (!child) return;
		if (child.exitCode !== null || child.signalCode !== null) return;
		try {
			child.kill("SIGTERM");
		} catch {
			return;
		}
		if (this.#stopTimeoutMs <= 0) return;
		const clearEscalation = () => {
			clearTimeout(escalationTimer);
			child.off("exit", clearEscalation);
			child.off("close", clearEscalation);
		};
		const escalationTimer = setTimeout(() => {
			clearEscalation();
			if (child.exitCode !== null || child.signalCode !== null) return;
			try {
				child.kill("SIGKILL");
			} catch {
				// Process already exited (ESRCH).
			}
		}, this.#stopTimeoutMs);
		escalationTimer.unref?.();
		child.once("exit", clearEscalation);
		child.once("close", clearEscalation);
	}

	#spawn(): void {
		// The bundled omp registers this flag as --no-open (kebab-case, per
		// `omp stats --help`), not the camelCase --noOpen the oclif property
		// name suggests — the latter is rejected as an unknown option.
		const args = ["stats", "--host", "127.0.0.1", "--port", String(DEFAULT_PORT), "--no-open"];
		console.log(`[stats-server] spawning: ${this.#binaryPath} ${args.join(" ")}`);
		let child: ChildProcess;
		try {
			child = spawn(this.#binaryPath, args, {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				env: dropUnsupportedProxies({
					...process.env,
					PI_NOTIFICATIONS: "off",
					// kill() can't run if this process is force-killed or crashes, so the
					// server watches this pid and exits with it.
					PI_STATS_OWNER_PID: String(process.pid),
				}),
			});
		} catch (err) {
			// spawn() throws synchronously (e.g. EBADF/ENOENT) — treat like a
			// failed child so it retries gracefully instead of crashing the main
			// process with an uncaught-exception dialog.
			this.#attemptRestart(err instanceof Error ? err.message : String(err));
			return;
		}
		this.#child = child;
		this.#clearStartupTimer();

		let stdout = "";
		let portCaptured = false;
		if (this.#startupTimeoutMs > 0) {
			this.#startupTimer = setTimeout(() => {
				this.#startupTimer = null;
				if (this.#child !== child || portCaptured || this.#disposed) return;
				this.#child = null;
				this.#terminateChild(child);
				this.#attemptRestart(`startup timed out after ${this.#startupTimeoutMs}ms`);
			}, this.#startupTimeoutMs);
			this.#startupTimer.unref?.();
		}
		child.stdout?.on("data", (chunk: Buffer) => {
			if (portCaptured) return;
			stdout = (stdout + chunk.toString("utf-8")).slice(-4096);
			const text = stripVTControlCharacters(stdout);
			const match = /http:\/\/(?:localhost|127\.0\.0\.1):([0-9]+)(?=[\s/])/.exec(text);
			if (match && Number(match[1]) > 0) {
				portCaptured = true;
				this.#clearStartupTimer();
				this.#port = Number(match[1]);
				this.#budget.noteReady();
				this.#resetIdleTimer();
				console.log(`[stats-server] ready on http://localhost:${this.#port}`);
				this.emit("ready", this.#port);
				stdout = "";
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf-8").trim();
			if (text) console.error(`[stats-server stderr] ${text}`);
		});
		child.on("exit", (code, signal) => {
			if (this.#child !== child) return;
			this.#clearStartupTimer();
			this.#child = null;
			if (this.#disposed) return;
			if (code === 0) {
				this.#port = 0;
				this.emit("exit", code);
				return;
			}
			this.#attemptRestart(`exit code ${code}${signal ? ` (${signal})` : ""}`);
		});
		child.on("error", err => {
			if (this.#child !== child) return;
			this.#clearStartupTimer();
			this.#child = null;
			if (this.#disposed) return;
			this.#attemptRestart(err.message);
		});
	}

	#attemptRestart(reason: string): void {
		this.#port = 0;
		this.emit("exit", null);
		const delay = this.#budget.nextDelay();
		if (delay === null) {
			this.#clearIdleTimer();
			console.error(`[stats-server] failed after ${MAX_RESTART_ATTEMPTS} attempts: ${reason}`);
			return;
		}
		console.warn(`[stats-server] restart in ${delay}ms: ${reason}`);
		this.#restartTimer = setTimeout(() => {
			this.#restartTimer = null;
			if (!this.#disposed) this.#spawn();
		}, delay);
	}

	/**
	 * Gracefully stop the stats server (e.g. after idle timeout) while allowing
	 * future `ensureRunning()` calls to spawn a fresh instance on demand.
	 */
	stop(): void {
		this.#clearIdleTimer();
		this.#clearStartupTimer();
		if (this.#restartTimer) {
			clearTimeout(this.#restartTimer);
			this.#restartTimer = null;
		}
		this.#started = false;
		const child = this.#child;
		this.#child = null;
		const hadPort = this.#port !== 0;
		this.#port = 0;
		if (child) {
			this.#terminateChild(child);
			if (!this.#disposed && hadPort) this.emit("exit", 0);
		}
	}

	kill(): void {
		this.#disposed = true;
		this.#clearIdleTimer();
		this.#clearStartupTimer();
		if (this.#restartTimer) {
			clearTimeout(this.#restartTimer);
			this.#restartTimer = null;
		}
		const child = this.#child;
		this.#child = null;
		this.#port = 0;
		this.#terminateChild(child);
	}
}
