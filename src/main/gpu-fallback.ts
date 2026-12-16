/**
 * Software-rendering escape hatch. When the Chromium GPU process crashes on a
 * machine (typical on Windows 10 with old Intel graphics drivers), every
 * window goes black while the app keeps running — the classic blank-screen
 * failure. Relaunching with hardware acceleration disabled recovers the window.
 *
 * The marker must live on disk and be read before `app.whenReady()` —
 * `app.disableHardwareAcceleration()` is only legal that early.
 *
 * Safeguards (#119):
 * - OS shutdown/logout kills child processes with reason `"killed"` and Windows
 *   `DBG_TERMINATE_PROCESS` (`0x40010004`). Those are lifecycle exits, never
 *   GPU driver crashes.
 * - A single crash triggers a temporary one-launch fallback (`active: false`
 *   written on boot) so the next normal launch retries hardware acceleration
 *   and removes the marker after a healthy window (`HEALTHY_GPU_CLEAR_DELAY_MS`).
 * - Repeated consecutive crashes (`STICKY_CRASH_THRESHOLD`) stay sticky until
 *   the marker expires (`MARKER_MAX_AGE_MS`), `--enable-gpu` is passed, or the
 *   user re-enables hardware acceleration from Settings.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import type { GpuFallbackStatus } from "../shared/ipc-types";
import { writeRuntimeLog } from "./runtime-log";

const MARKER_FILENAME = "gpu-fallback.json";

/** Windows `DBG_TERMINATE_PROCESS` exit code sent to child processes on OS shutdown/logoff. */
export const WINDOWS_SHUTDOWN_EXIT_CODE = 0x40010004;

/** Consecutive real GPU crashes before software rendering becomes sticky across launches. */
export const STICKY_CRASH_THRESHOLD = 3;

/** Maximum age of a GPU fallback marker before hardware acceleration is automatically retried. */
export const MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Delay after `app.whenReady()` before a healthy GPU retry clears its marker. */
export const HEALTHY_GPU_CLEAR_DELAY_MS = 30_000;

export interface GpuFallbackMarker {
	at: string;
	reason: string;
	exitCode: number | null;
	crashes?: number;
	active?: boolean;
}

export type GpuFallbackMarkerAction =
	| { kind: "keep" }
	| { kind: "delete" }
	| { kind: "write"; marker: GpuFallbackMarker };

export interface GpuStartupInput {
	enableGpuSwitch: boolean;
	disableGpuSwitch: boolean;
	rawMarker: string | null;
	nowMs?: number;
}

export interface GpuStartupDecision {
	disabled: boolean;
	disabledBy: "none" | "switch" | "marker";
	sticky: boolean;
	priorCrashes: number;
	scheduleHealthyCleanup: boolean;
	markerAction: GpuFallbackMarkerAction;
	marker: GpuFallbackMarker | null;
	logMessage: string | null;
}

function markerPath(): string {
	return join(app.getPath("userData"), MARKER_FILENAME);
}

function parseMarker(raw: string): GpuFallbackMarker | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return null;
		const record = parsed as Record<string, unknown>;
		const at = typeof record.at === "string" ? record.at : "";
		const reason = typeof record.reason === "string" ? record.reason : "";
		const exitCode = typeof record.exitCode === "number" && Number.isFinite(record.exitCode) ? record.exitCode : null;
		const crashes =
			typeof record.crashes === "number" && Number.isInteger(record.crashes) && record.crashes > 0
				? record.crashes
				: undefined;
		const active = typeof record.active === "boolean" ? record.active : undefined;
		return { at, reason, exitCode, crashes, active };
	} catch {
		return null;
	}
}

/** True when a persisted marker came from an OS shutdown/kill rather than a real GPU crash. */
export function isFalsePositiveGpuMarker(marker: Pick<GpuFallbackMarker, "reason" | "exitCode">): boolean {
	return (
		marker.reason === "killed" || marker.reason === "clean-exit" || marker.exitCode === WINDOWS_SHUTDOWN_EXIT_CODE
	);
}

/** Pure startup decision for GPU fallback — unit-tested without Electron. */
export function evaluateGpuFallbackStartup(input: GpuStartupInput): GpuStartupDecision {
	const nowMs = input.nowMs ?? Date.now();
	if (input.enableGpuSwitch) {
		return {
			disabled: false,
			disabledBy: "none",
			sticky: false,
			priorCrashes: 0,
			scheduleHealthyCleanup: false,
			markerAction: input.rawMarker !== null ? { kind: "delete" } : { kind: "keep" },
			marker: null,
			logMessage: input.rawMarker !== null ? "Cleared GPU fallback marker (--enable-gpu)" : null,
		};
	}

	const parsed = input.rawMarker !== null ? parseMarker(input.rawMarker) : null;
	if (input.disableGpuSwitch) {
		return {
			disabled: true,
			disabledBy: "switch",
			sticky: true,
			priorCrashes: parsed?.crashes ?? 0,
			scheduleHealthyCleanup: false,
			markerAction: { kind: "keep" },
			marker: parsed,
			logMessage: "Hardware acceleration disabled (--disable-gpu)",
		};
	}

	if (input.rawMarker === null) {
		return {
			disabled: false,
			disabledBy: "none",
			sticky: false,
			priorCrashes: 0,
			scheduleHealthyCleanup: false,
			markerAction: { kind: "keep" },
			marker: null,
			logMessage: null,
		};
	}

	if (!parsed) {
		return {
			disabled: false,
			disabledBy: "none",
			sticky: false,
			priorCrashes: 0,
			scheduleHealthyCleanup: false,
			markerAction: { kind: "delete" },
			marker: null,
			logMessage: "Removed unreadable GPU fallback marker; using hardware acceleration",
		};
	}

	if (isFalsePositiveGpuMarker(parsed)) {
		return {
			disabled: false,
			disabledBy: "none",
			sticky: false,
			priorCrashes: 0,
			scheduleHealthyCleanup: false,
			markerAction: { kind: "delete" },
			marker: null,
			logMessage: "Removed shutdown GPU fallback marker; hardware acceleration restored",
		};
	}

	const recordedAtMs = Date.parse(parsed.at);
	if (!Number.isFinite(recordedAtMs) || nowMs - recordedAtMs > MARKER_MAX_AGE_MS) {
		return {
			disabled: false,
			disabledBy: "none",
			sticky: false,
			priorCrashes: 0,
			scheduleHealthyCleanup: false,
			markerAction: { kind: "delete" },
			marker: null,
			logMessage: "GPU fallback marker expired; retrying hardware acceleration",
		};
	}

	const crashes = parsed.crashes ?? 1;
	if (parsed.active === false) {
		return {
			disabled: false,
			disabledBy: "none",
			sticky: false,
			priorCrashes: crashes,
			scheduleHealthyCleanup: true,
			markerAction: { kind: "keep" },
			marker: parsed,
			logMessage: "Retrying hardware acceleration after temporary GPU fallback",
		};
	}

	const sticky = crashes >= STICKY_CRASH_THRESHOLD;
	if (!sticky) {
		return {
			disabled: true,
			disabledBy: "marker",
			sticky: false,
			priorCrashes: crashes,
			scheduleHealthyCleanup: false,
			markerAction: {
				kind: "write",
				marker: {
					at: parsed.at,
					reason: parsed.reason,
					exitCode: parsed.exitCode,
					crashes,
					active: false,
				},
			},
			marker: parsed,
			logMessage: `Hardware acceleration temporarily disabled after GPU crash (${crashes}/${STICKY_CRASH_THRESHOLD}); next launch will retry GPU`,
		};
	}

	return {
		disabled: true,
		disabledBy: "marker",
		sticky: true,
		priorCrashes: crashes,
		scheduleHealthyCleanup: false,
		markerAction: { kind: "keep" },
		marker: parsed,
		logMessage: `Hardware acceleration disabled after ${crashes} consecutive GPU crashes (re-enable in Settings or with --enable-gpu)`,
	};
}

/** Build the next on-disk crash marker when a genuine GPU process crash occurs. */
export function buildGpuCrashMarker(
	details: { reason: string; exitCode?: number | null },
	priorCrashes: number,
	nowIso = new Date().toISOString(),
): GpuFallbackMarker {
	return {
		at: nowIso,
		reason: details.reason,
		exitCode: typeof details.exitCode === "number" && Number.isFinite(details.exitCode) ? details.exitCode : null,
		crashes: Math.max(1, priorCrashes + 1),
		active: true,
	};
}

let relaunchedForGpu = false;
let shuttingDown = false;
let priorCrashes = 0;
let pendingHealthyCleanup = false;
let healthyCleanupTimer: NodeJS.Timeout | null = null;
let currentStatus: GpuFallbackStatus = {
	hardwareAcceleration: true,
	disabledBy: "none",
	sticky: false,
	crashes: 0,
	lastCrashAt: null,
	lastCrashReason: null,
};

/** Mark app/OS shutdown in progress so GPU termination during teardown is never logged as a crash. */
export function markGpuShutdownInProgress(): void {
	shuttingDown = true;
	if (healthyCleanupTimer !== null) {
		clearTimeout(healthyCleanupTimer);
		healthyCleanupTimer = null;
	}
}

export function getGpuFallbackStatus(): GpuFallbackStatus {
	return { ...currentStatus };
}

/** Delete any persisted GPU fallback marker (used by Settings → Re-enable hardware acceleration). */
export function clearGpuFallbackMarker(): void {
	priorCrashes = 0;
	pendingHealthyCleanup = false;
	if (healthyCleanupTimer !== null) {
		clearTimeout(healthyCleanupTimer);
		healthyCleanupTimer = null;
	}
	if (currentStatus.hardwareAcceleration) {
		currentStatus = {
			...currentStatus,
			crashes: 0,
			lastCrashAt: null,
			lastCrashReason: null,
		};
	}
	try {
		rmSync(markerPath(), { force: true });
	} catch {
		// Marker is advisory; failing to remove it must not block restart.
	}
}

/**
 * Call before `app.whenReady()`: disables GPU compositing when a valid previous
 * GPU crash tripped the fallback, or when `--disable-gpu` was passed explicitly.
 * Automatically heals stale shutdown markers and expired markers.
 */
export function applyGpuFallbackIfNeeded(): boolean {
	let rawMarker: string | null = null;
	try {
		rawMarker = readFileSync(markerPath(), "utf8");
	} catch {
		// No marker → normal hardware-accelerated path.
	}

	const decision = evaluateGpuFallbackStartup({
		enableGpuSwitch: app.commandLine.hasSwitch("enable-gpu"),
		disableGpuSwitch: app.commandLine.hasSwitch("disable-gpu"),
		rawMarker,
	});

	if (decision.markerAction.kind === "delete") {
		try {
			rmSync(markerPath(), { force: true });
		} catch {
			// Advisory cleanup; never block startup.
		}
	} else if (decision.markerAction.kind === "write") {
		try {
			writeFileSync(markerPath(), JSON.stringify(decision.markerAction.marker));
		} catch {
			// Failing to flip active=false only keeps the previous file on disk.
		}
	}

	priorCrashes = decision.priorCrashes;
	pendingHealthyCleanup = decision.scheduleHealthyCleanup;
	currentStatus = {
		hardwareAcceleration: !decision.disabled,
		disabledBy: decision.disabledBy,
		sticky: decision.sticky,
		crashes: decision.marker?.crashes ?? (decision.disabledBy === "marker" ? 1 : 0),
		lastCrashAt: decision.marker?.at || null,
		lastCrashReason: decision.marker?.reason || null,
	};

	if (decision.disabled) {
		app.disableHardwareAcceleration();
	}
	if (decision.logMessage) {
		writeRuntimeLog({
			source: "gpu-fallback",
			message: decision.logMessage,
			details: {
				disabled: decision.disabled,
				disabledBy: decision.disabledBy,
				sticky: decision.sticky,
				priorCrashes: decision.priorCrashes,
			},
		});
	}
	return decision.disabled;
}

/**
 * Call once inside `app.whenReady()`: when this launch retried GPU after a
 * temporary fallback, clear the marker after the session runs stably.
 */
export function scheduleGpuHealthyCleanup(): void {
	if (!pendingHealthyCleanup || shuttingDown || healthyCleanupTimer !== null) return;
	healthyCleanupTimer = setTimeout(() => {
		healthyCleanupTimer = null;
		if (shuttingDown || relaunchedForGpu) return;
		clearGpuFallbackMarker();
		writeRuntimeLog({
			source: "gpu-fallback",
			message: "Hardware acceleration stayed healthy after retry; cleared GPU fallback marker",
		});
	}, HEALTHY_GPU_CLEAR_DELAY_MS);
	healthyCleanupTimer.unref?.();
}

/** GPU-process exits that indicate a real GPU failure (never OS shutdown or clean exit). */
export function isGpuProcessCrash(details: { type: string; reason: string; exitCode?: number | null }): boolean {
	if (details.type !== "GPU") return false;
	if (details.reason === "clean-exit" || details.reason === "killed") return false;
	if (details.exitCode === WINDOWS_SHUTDOWN_EXIT_CODE) return false;
	return true;
}

/** Strip a CLI GPU switch (`--enable-gpu` / `--disable-gpu`) and any `=value` form from relaunch argv. */
export function filterGpuRelaunchArgs(args: readonly string[], stripSwitch: "enable-gpu" | "disable-gpu"): string[] {
	const flag = `--${stripSwitch}`;
	const prefix = `${flag}=`;
	return args.filter(arg => arg !== flag && !arg.startsWith(prefix));
}

/**
 * Called from the `child-process-gone` handler. A dead hardware GPU process is
 * unrecoverable in place — mark software rendering and relaunch once so the
 * user gets a usable window back instead of a black screen.
 */
export function handleGpuProcessGone(
	details: { type: string; reason: string; exitCode: number | undefined },
	options?: { shuttingDown?: boolean; onBeforeRelaunch?: () => void; relaunchArgs?: () => string[] },
): void {
	if (shuttingDown || options?.shuttingDown) return;
	if (!currentStatus.hardwareAcceleration) return;
	if (!isGpuProcessCrash(details) || relaunchedForGpu) return;
	relaunchedForGpu = true;
	if (healthyCleanupTimer !== null) {
		clearTimeout(healthyCleanupTimer);
		healthyCleanupTimer = null;
	}
	const nextMarker = buildGpuCrashMarker(details, priorCrashes);
	try {
		writeFileSync(markerPath(), JSON.stringify(nextMarker));
	} catch {
		// Without the marker the relaunch just retries hardware acceleration.
	}
	writeRuntimeLog({
		source: "gpu-fallback",
		message: `GPU process exited (${details.reason}) — relaunching with software rendering`,
		details: {
			reason: details.reason,
			exitCode: details.exitCode ?? null,
			crashes: nextMarker.crashes ?? 1,
		},
	});
	try {
		options?.onBeforeRelaunch?.();
	} catch {
		// Never let teardown errors block crash recovery relaunch.
	}
	// Strip --enable-gpu so an explicit launch flag cannot delete the marker we just wrote and loop forever.
	const baseArgs = options?.relaunchArgs ? options.relaunchArgs() : process.argv.slice(1);
	app.relaunch({ args: filterGpuRelaunchArgs(baseArgs, "enable-gpu") });
	app.exit(0);
}
