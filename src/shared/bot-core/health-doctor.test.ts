import { describe, expect, it } from "vitest";
import {
	buildDoctorReport,
	DOCTOR_DISK_ERROR_BYTES,
	DOCTOR_DISK_WARN_BYTES,
	DOCTOR_WAL_ERROR_BYTES,
	DOCTOR_WAL_WARN_BYTES,
	evaluateChannelsHealthCheck,
	evaluateDiskUsageCheck,
	evaluateExtensionsHealthCheck,
	evaluateResourceLocksCheck,
	evaluateRetentionCheck,
	evaluateRoutinesHealthCheck,
	evaluateRuntimeHealthCheck,
	evaluateSqliteHealthCheck,
	formatBytesShort,
} from "./health-doctor";

describe("Health Doctor pure diagnostic engine (Wave 4)", () => {
	it("formats byte sizes readably across B, KB, MB, and GB", () => {
		expect(formatBytesShort(0)).toBe("0 B");
		expect(formatBytesShort(-50)).toBe("0 B");
		expect(formatBytesShort(512)).toBe("512 B");
		expect(formatBytesShort(2048)).toBe("2.0 KB");
		expect(formatBytesShort(15 * 1024 * 1024)).toBe("15.0 MB");
		expect(formatBytesShort(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
	});

	it("grades SQLite quick_check and WAL size thresholds accurately with wal_checkpoint healAction", () => {
		const healthy = evaluateSqliteHealthCheck({
			quickCheckOk: true,
			dbBytes: 12 * 1024 * 1024,
			walBytes: 4 * 1024 * 1024,
		});
		expect(healthy).toMatchObject({ category: "database", status: "ok", healAction: null });

		const warnWal = evaluateSqliteHealthCheck({
			quickCheckOk: true,
			dbBytes: 20 * 1024 * 1024,
			walBytes: DOCTOR_WAL_WARN_BYTES,
		});
		expect(warnWal).toMatchObject({ status: "warn", healAction: "wal_checkpoint" });

		const errWal = evaluateSqliteHealthCheck({
			quickCheckOk: true,
			dbBytes: 20 * 1024 * 1024,
			walBytes: DOCTOR_WAL_ERROR_BYTES,
		});
		expect(errWal).toMatchObject({ status: "error", healAction: "wal_checkpoint" });

		const corrupt = evaluateSqliteHealthCheck({
			quickCheckOk: false,
			quickCheckMessage: "rowid 42 missing from index",
		});
		expect(corrupt).toMatchObject({ status: "error", healAction: "wal_checkpoint" });
		expect(corrupt.detail).toContain("rowid 42");
	});

	it("grades disk usage, orphan files, stale locks, runtime, channels, extensions, routines, and retention", () => {
		expect(
			evaluateDiskUsageCheck({
				sessionsBytes: 1024,
				attachmentsBytes: 2048,
				botLabBytes: 0,
				workspacesBytes: 4096,
				orphanFileCount: 0,
			}),
		).toMatchObject({ category: "disk", status: "ok", healAction: null });

		expect(
			evaluateDiskUsageCheck({
				sessionsBytes: 1024,
				orphanFileCount: 3,
			}),
		).toMatchObject({ status: "warn", healAction: "sweep_orphan_files" });

		expect(
			evaluateDiskUsageCheck({
				sessionsBytes: DOCTOR_DISK_WARN_BYTES,
				orphanFileCount: 0,
			}),
		).toMatchObject({ status: "warn", healAction: "prune_old_data" });

		expect(
			evaluateDiskUsageCheck({
				workspacesBytes: DOCTOR_DISK_ERROR_BYTES,
				orphanFileCount: 0,
			}),
		).toMatchObject({ status: "error", healAction: "prune_old_data" });

		expect(evaluateResourceLocksCheck({ activeLocks: 1, staleLocks: 0 })).toMatchObject({
			category: "runtime",
			status: "ok",
			healAction: null,
		});
		expect(evaluateResourceLocksCheck({ activeLocks: 2, staleLocks: 1 })).toMatchObject({
			status: "warn",
			healAction: "clear_stale_locks",
		});

		expect(
			evaluateRuntimeHealthCheck({
				sidecarReady: false,
				activeBots: 1,
				runningBots: 0,
				errorBots: 0,
			}),
		).toMatchObject({ category: "runtime", status: "error" });

		expect(
			evaluateRuntimeHealthCheck({
				sidecarReady: true,
				activeBots: 2,
				runningBots: 1,
				errorBots: 0,
				dockerRequired: true,
				dockerAvailable: false,
			}),
		).toMatchObject({ status: "error" });

		expect(
			evaluateChannelsHealthCheck({
				enabledCount: 2,
				connectedCount: 1,
				errorChannels: [{ id: "slack", error: "invalid_auth" }],
			}),
		).toMatchObject({ category: "channels", status: "warn" });

		expect(
			evaluateChannelsHealthCheck({
				enabledCount: 1,
				connectedCount: 0,
				errorChannels: [{ id: "feishu", error: "ws refused" }],
			}),
		).toMatchObject({ status: "error" });

		expect(
			evaluateExtensionsHealthCheck({ totalExtensions: 3, quarantinedCount: 1, errorExtensions: ["broken-ext"] }),
		).toMatchObject({ category: "extensions", status: "warn" });

		expect(evaluateRoutinesHealthCheck({ enabledCount: 4, failingCount: 1, circuitBrokenCount: 1 })).toMatchObject({
			category: "runtime",
			status: "warn",
		});

		expect(evaluateRetentionCheck({ agedMessages: 400, agedRuns: 200, agedInvalidatedMemories: 50 })).toMatchObject({
			category: "database",
			status: "warn",
			healAction: "prune_old_data",
		});
	});

	it("aggregates checks into BotDoctorReport with accurate summary counts and overall status", () => {
		const okReport = buildDoctorReport({
			hostMode: "local",
			hostBackend: "local",
			checkedAt: 12345,
			checks: [
				evaluateSqliteHealthCheck({ quickCheckOk: true, dbBytes: 1024, walBytes: 512 }),
				evaluateResourceLocksCheck({ activeLocks: 0, staleLocks: 0 }),
			],
		});
		expect(okReport).toMatchObject({
			ok: true,
			status: "ok",
			checkedAt: 12345,
			hostMode: "local",
			hostBackend: "local",
			summary: { ok: 2, warn: 0, error: 0 },
		});

		const warnReport = buildDoctorReport({
			hostMode: "remote",
			hostBackend: "docker",
			checkedAt: 23456,
			checks: [
				evaluateSqliteHealthCheck({ quickCheckOk: true, dbBytes: 1024, walBytes: DOCTOR_WAL_WARN_BYTES }),
				evaluateResourceLocksCheck({ activeLocks: 0, staleLocks: 0 }),
			],
		});
		expect(warnReport).toMatchObject({
			ok: true,
			status: "warn",
			hostMode: "remote",
			hostBackend: "docker",
			summary: { ok: 1, warn: 1, error: 0 },
		});

		const errReport = buildDoctorReport({
			hostMode: "remote",
			hostBackend: "native",
			checkedAt: 34567,
			checks: [
				evaluateSqliteHealthCheck({ quickCheckOk: false }),
				evaluateResourceLocksCheck({ activeLocks: 1, staleLocks: 1 }),
				evaluateExtensionsHealthCheck({ totalExtensions: 0, quarantinedCount: 0 }),
			],
		});
		expect(errReport).toMatchObject({
			ok: false,
			status: "error",
			summary: { ok: 1, warn: 1, error: 1 },
		});
	});
});
