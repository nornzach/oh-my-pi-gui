import { describe, expect, it } from "vitest";
import {
	buildGpuCrashMarker,
	evaluateGpuFallbackStartup,
	filterGpuRelaunchArgs,
	isFalsePositiveGpuMarker,
	isGpuProcessCrash,
	MARKER_MAX_AGE_MS,
	STICKY_CRASH_THRESHOLD,
	WINDOWS_SHUTDOWN_EXIT_CODE,
} from "./gpu-fallback";

describe("isGpuProcessCrash", () => {
	it("triggers the fallback only for real GPU process crashes", () => {
		expect(isGpuProcessCrash({ type: "GPU", reason: "crashed" })).toBe(true);
		expect(isGpuProcessCrash({ type: "GPU", reason: "oom" })).toBe(true);
		expect(isGpuProcessCrash({ type: "GPU", reason: "launch-failed" })).toBe(true);
		expect(isGpuProcessCrash({ type: "GPU", reason: "abnormal-exit", exitCode: -1073741819 })).toBe(true);

		// Normal lifecycle and OS shutdown/logoff termination are never GPU crashes (#119).
		expect(isGpuProcessCrash({ type: "GPU", reason: "clean-exit" })).toBe(false);
		expect(isGpuProcessCrash({ type: "GPU", reason: "killed" })).toBe(false);
		expect(isGpuProcessCrash({ type: "GPU", reason: "killed", exitCode: WINDOWS_SHUTDOWN_EXIT_CODE })).toBe(false);
		expect(isGpuProcessCrash({ type: "GPU", reason: "abnormal-exit", exitCode: WINDOWS_SHUTDOWN_EXIT_CODE })).toBe(
			false,
		);

		// Renderer/utility process exits take other recovery paths.
		expect(isGpuProcessCrash({ type: "Tab", reason: "crashed" })).toBe(false);
		expect(isGpuProcessCrash({ type: "Utility", reason: "crashed" })).toBe(false);
	});
});

describe("isFalsePositiveGpuMarker", () => {
	it("identifies markers written during OS shutdown or clean exit", () => {
		expect(isFalsePositiveGpuMarker({ reason: "killed", exitCode: WINDOWS_SHUTDOWN_EXIT_CODE })).toBe(true);
		expect(isFalsePositiveGpuMarker({ reason: "killed", exitCode: null })).toBe(true);
		expect(isFalsePositiveGpuMarker({ reason: "clean-exit", exitCode: 0 })).toBe(true);
		expect(isFalsePositiveGpuMarker({ reason: "abnormal-exit", exitCode: WINDOWS_SHUTDOWN_EXIT_CODE })).toBe(true);
		expect(isFalsePositiveGpuMarker({ reason: "crashed", exitCode: -1073741819 })).toBe(false);
	});
});

describe("evaluateGpuFallbackStartup", () => {
	const NOW = Date.parse("2026-05-01T12:00:00.000Z");

	it("keeps hardware acceleration enabled when no marker exists", () => {
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: null,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(false);
		expect(decision.disabledBy).toBe("none");
		expect(decision.markerAction).toEqual({ kind: "keep" });
	});

	it("clears any marker when --enable-gpu is passed", () => {
		const rawMarker = JSON.stringify({
			at: "2026-05-01T11:00:00.000Z",
			reason: "crashed",
			exitCode: 1,
			crashes: STICKY_CRASH_THRESHOLD,
			active: true,
		});
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: true,
			disableGpuSwitch: false,
			rawMarker,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(false);
		expect(decision.markerAction).toEqual({ kind: "delete" });
	});

	it("honors explicit --disable-gpu without touching the marker", () => {
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: true,
			rawMarker: null,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(true);
		expect(decision.disabledBy).toBe("switch");
		expect(decision.sticky).toBe(true);
		expect(decision.markerAction).toEqual({ kind: "keep" });
	});

	it("auto-heals legacy Windows shutdown markers on first startup (#119)", () => {
		const legacyWindowsShutdown = JSON.stringify({
			at: "2026-05-01T11:55:00.000Z",
			reason: "killed",
			exitCode: WINDOWS_SHUTDOWN_EXIT_CODE,
		});
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: legacyWindowsShutdown,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(false);
		expect(decision.disabledBy).toBe("none");
		expect(decision.markerAction).toEqual({ kind: "delete" });
	});

	it("auto-deletes corrupt or expired markers and retries GPU", () => {
		const corrupt = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: "{not-json",
			nowMs: NOW,
		});
		expect(corrupt.disabled).toBe(false);
		expect(corrupt.markerAction).toEqual({ kind: "delete" });

		const expired = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: JSON.stringify({
				at: new Date(NOW - MARKER_MAX_AGE_MS - 1_000).toISOString(),
				reason: "crashed",
				exitCode: 1,
				crashes: STICKY_CRASH_THRESHOLD,
				active: true,
			}),
			nowMs: NOW,
		});
		expect(expired.disabled).toBe(false);
		expect(expired.markerAction).toEqual({ kind: "delete" });
	});

	it("disables GPU for a single recovery launch after one crash and flips active=false for next launch", () => {
		const firstCrash = JSON.stringify({
			at: "2026-05-01T11:59:00.000Z",
			reason: "crashed",
			exitCode: -1,
			crashes: 1,
			active: true,
		});
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: firstCrash,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(true);
		expect(decision.disabledBy).toBe("marker");
		expect(decision.sticky).toBe(false);
		expect(decision.priorCrashes).toBe(1);
		expect(decision.markerAction).toEqual({
			kind: "write",
			marker: {
				at: "2026-05-01T11:59:00.000Z",
				reason: "crashed",
				exitCode: -1,
				crashes: 1,
				active: false,
			},
		});
	});

	it("retries hardware acceleration on the launch after a temporary fallback and schedules cleanup", () => {
		const retryMarker = JSON.stringify({
			at: "2026-05-01T11:59:00.000Z",
			reason: "crashed",
			exitCode: -1,
			crashes: 1,
			active: false,
		});
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: retryMarker,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(false);
		expect(decision.disabledBy).toBe("none");
		expect(decision.priorCrashes).toBe(1);
		expect(decision.scheduleHealthyCleanup).toBe(true);
		expect(decision.markerAction).toEqual({ kind: "keep" });
	});

	it("stays sticky once consecutive crashes reach STICKY_CRASH_THRESHOLD", () => {
		const repeatedCrash = JSON.stringify({
			at: "2026-05-01T11:59:00.000Z",
			reason: "crashed",
			exitCode: -1,
			crashes: STICKY_CRASH_THRESHOLD,
			active: true,
		});
		const decision = evaluateGpuFallbackStartup({
			enableGpuSwitch: false,
			disableGpuSwitch: false,
			rawMarker: repeatedCrash,
			nowMs: NOW,
		});
		expect(decision.disabled).toBe(true);
		expect(decision.disabledBy).toBe("marker");
		expect(decision.sticky).toBe(true);
		expect(decision.markerAction).toEqual({ kind: "keep" });
	});
});

describe("buildGpuCrashMarker", () => {
	it("increments prior crash counts and marks active=true", () => {
		const first = buildGpuCrashMarker({ reason: "crashed", exitCode: -1 }, 0, "2026-05-01T12:00:00.000Z");
		expect(first).toEqual({
			at: "2026-05-01T12:00:00.000Z",
			reason: "crashed",
			exitCode: -1,
			crashes: 1,
			active: true,
		});

		const second = buildGpuCrashMarker(
			{ reason: "oom", exitCode: undefined },
			first.crashes ?? 0,
			"2026-05-01T12:05:00.000Z",
		);
		expect(second).toEqual({
			at: "2026-05-01T12:05:00.000Z",
			reason: "oom",
			exitCode: null,
			crashes: 2,
			active: true,
		});
	});
});

describe("filterGpuRelaunchArgs", () => {
	it("strips bare and value-bearing GPU flags while preserving unrelated launch arguments", () => {
		expect(
			filterGpuRelaunchArgs(["--user-data-dir=/tmp/profile", "--enable-gpu", "--enable-gpu=1", "."], "enable-gpu"),
		).toEqual(["--user-data-dir=/tmp/profile", "."]);
		expect(filterGpuRelaunchArgs(["--disable-gpu", "--disable-gpu=true", "--inspect"], "disable-gpu")).toEqual([
			"--inspect",
		]);
	});
});
