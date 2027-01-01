import type {
	BotDoctorCheck,
	BotDoctorCheckStatus,
	BotDoctorHealAction,
	BotDoctorReport,
	BotHostMode,
	RemoteHostBackend,
} from "../bot-protocol";

export const DOCTOR_WAL_WARN_BYTES = 50 * 1024 * 1024;
export const DOCTOR_WAL_ERROR_BYTES = 200 * 1024 * 1024;
export const DOCTOR_DISK_WARN_BYTES = 1024 * 1024 * 1024;
export const DOCTOR_DISK_ERROR_BYTES = 4 * 1024 * 1024 * 1024;
export const DOCTOR_RETENTION_WARN_ROWS = 500;

export function formatBytesShort(rawBytes: number): string {
	const bytes = Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0;
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const kb = bytes / 1024;
	if (kb < 1024) return `${kb.toFixed(1)} KB`;
	const mb = kb / 1024;
	if (mb < 1024) return `${mb.toFixed(1)} MB`;
	const gb = mb / 1024;
	return `${gb.toFixed(2)} GB`;
}

export interface BuildDoctorReportInput {
	hostMode: BotHostMode;
	hostBackend?: RemoteHostBackend | "local" | null;
	checks: readonly BotDoctorCheck[];
	checkedAt?: number;
}

/**
 * Pure renderer- and runtime-safe aggregator producing a canonical `BotDoctorReport`
 * from structured `BotDoctorCheck` diagnostics.
 */
export function buildDoctorReport(input: BuildDoctorReportInput): BotDoctorReport {
	let okCount = 0;
	let warnCount = 0;
	let errorCount = 0;
	for (const check of input.checks) {
		if (check.status === "error") errorCount += 1;
		else if (check.status === "warn") warnCount += 1;
		else okCount += 1;
	}
	const status: BotDoctorCheckStatus = errorCount > 0 ? "error" : warnCount > 0 ? "warn" : "ok";
	return {
		ok: errorCount === 0,
		status,
		checkedAt: typeof input.checkedAt === "number" && Number.isFinite(input.checkedAt) ? input.checkedAt : Date.now(),
		hostMode: input.hostMode,
		...(input.hostBackend !== undefined ? { hostBackend: input.hostBackend } : {}),
		checks: [...input.checks],
		summary: {
			ok: okCount,
			warn: warnCount,
			error: errorCount,
		},
	};
}

export function evaluateSqliteHealthCheck(input: {
	quickCheckOk: boolean;
	quickCheckMessage?: string;
	dbBytes?: number;
	walBytes?: number;
	freelistCount?: number;
}): BotDoctorCheck {
	const dbBytes = Math.max(0, Math.floor(input.dbBytes ?? 0));
	const walBytes = Math.max(0, Math.floor(input.walBytes ?? 0));
	const metric = `${formatBytesShort(dbBytes)} DB · ${formatBytesShort(walBytes)} WAL`;

	if (!input.quickCheckOk) {
		return {
			id: "sqlite_integrity",
			category: "database",
			status: "error",
			title: "SQLite Database & WAL",
			detail: input.quickCheckMessage?.trim() || "SQLite quick_check reported integrity issues.",
			metric,
			healAction: "wal_checkpoint",
			healLabel: "Checkpoint WAL",
		};
	}

	if (walBytes >= DOCTOR_WAL_ERROR_BYTES) {
		return {
			id: "sqlite_integrity",
			category: "database",
			status: "error",
			title: "SQLite Database & WAL",
			detail: `WAL file critically large (${formatBytesShort(walBytes)}). Checkpoint recommended immediately.`,
			metric,
			healAction: "wal_checkpoint",
			healLabel: "Checkpoint WAL",
		};
	}

	if (walBytes >= DOCTOR_WAL_WARN_BYTES) {
		return {
			id: "sqlite_integrity",
			category: "database",
			status: "warn",
			title: "SQLite Database & WAL",
			detail: `WAL file growing (${formatBytesShort(walBytes)}). Run WAL checkpoint to truncate.`,
			metric,
			healAction: "wal_checkpoint",
			healLabel: "Checkpoint WAL",
		};
	}

	return {
		id: "sqlite_integrity",
		category: "database",
		status: "ok",
		title: "SQLite Database & WAL",
		detail: "SQLite integrity check passed and WAL size is healthy.",
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateDiskUsageCheck(input: {
	sessionsBytes?: number;
	attachmentsBytes?: number;
	botLabBytes?: number;
	workspacesBytes?: number;
	orphanFileCount?: number;
}): BotDoctorCheck {
	const sessionsBytes = Math.max(0, Math.floor(input.sessionsBytes ?? 0));
	const attachmentsBytes = Math.max(0, Math.floor(input.attachmentsBytes ?? 0));
	const botLabBytes = Math.max(0, Math.floor(input.botLabBytes ?? 0));
	const workspacesBytes = Math.max(0, Math.floor(input.workspacesBytes ?? 0));
	const orphanFileCount = Math.max(0, Math.floor(input.orphanFileCount ?? 0));
	const totalBytes = sessionsBytes + attachmentsBytes + botLabBytes + workspacesBytes;

	const breakdown = `sessions ${formatBytesShort(sessionsBytes)}, attachments ${formatBytesShort(attachmentsBytes)}, bot-lab ${formatBytesShort(botLabBytes)}, workspaces ${formatBytesShort(workspacesBytes)}`;
	const metric = `${formatBytesShort(totalBytes)}${orphanFileCount > 0 ? ` · ${orphanFileCount} orphan` : ""}`;

	if (totalBytes >= DOCTOR_DISK_ERROR_BYTES) {
		const healAction: BotDoctorHealAction = orphanFileCount > 0 ? "sweep_orphan_files" : "prune_old_data";
		return {
			id: "disk_usage",
			category: "disk",
			status: "error",
			title: "Bot Storage & Artifacts",
			detail: `Storage usage high (${breakdown}${orphanFileCount > 0 ? `; ${orphanFileCount} orphan file(s)` : ""}).`,
			metric,
			healAction,
			healLabel: healAction === "sweep_orphan_files" ? "Sweep orphan files" : "Prune old data",
		};
	}

	if (totalBytes >= DOCTOR_DISK_WARN_BYTES || orphanFileCount > 0) {
		const healAction: BotDoctorHealAction = orphanFileCount > 0 ? "sweep_orphan_files" : "prune_old_data";
		return {
			id: "disk_usage",
			category: "disk",
			status: "warn",
			title: "Bot Storage & Artifacts",
			detail:
				orphanFileCount > 0
					? `${orphanFileCount} unreferenced orphan file(s) found (${breakdown}).`
					: `Elevated storage footprint (${breakdown}).`,
			metric,
			healAction,
			healLabel: healAction === "sweep_orphan_files" ? "Sweep orphan files" : "Prune old data",
		};
	}

	return {
		id: "disk_usage",
		category: "disk",
		status: "ok",
		title: "Bot Storage & Artifacts",
		detail: breakdown,
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateResourceLocksCheck(input: { activeLocks: number; staleLocks: number }): BotDoctorCheck {
	const activeLocks = Math.max(0, Math.floor(input.activeLocks));
	const staleLocks = Math.max(0, Math.floor(input.staleLocks));
	const metric = `${activeLocks} active · ${staleLocks} stale`;

	if (staleLocks > 0) {
		return {
			id: "resource_locks",
			category: "runtime",
			status: "warn",
			title: "Workspace & Browser Locks",
			detail: `${staleLocks} stale lock(s) detected from crashed or timed-out runs.`,
			metric,
			healAction: "clear_stale_locks",
			healLabel: "Clear stale locks",
		};
	}

	return {
		id: "resource_locks",
		category: "runtime",
		status: "ok",
		title: "Workspace & Browser Locks",
		detail: activeLocks > 0 ? `${activeLocks} active lock(s), 0 stale.` : "No active or stale locks.",
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateRuntimeHealthCheck(input: {
	sidecarReady: boolean;
	activeBots: number;
	runningBots: number;
	errorBots: number;
	dockerAvailable?: boolean;
	dockerRequired?: boolean;
	detail?: string;
}): BotDoctorCheck {
	const activeBots = Math.max(0, Math.floor(input.activeBots));
	const runningBots = Math.max(0, Math.floor(input.runningBots));
	const errorBots = Math.max(0, Math.floor(input.errorBots));
	const metric = `${activeBots} bots · ${runningBots} running${errorBots > 0 ? ` · ${errorBots} error` : ""}`;

	if (!input.sidecarReady) {
		return {
			id: "runtime_health",
			category: "runtime",
			status: "error",
			title: "Bot Runtime & Sidecar",
			detail: input.detail?.trim() || "Bot sidecar binary is unavailable or not ready.",
			metric,
			healAction: null,
			healLabel: null,
		};
	}

	if (input.dockerRequired && input.dockerAvailable === false) {
		return {
			id: "runtime_health",
			category: "runtime",
			status: "error",
			title: "Bot Runtime & Sidecar",
			detail: input.detail?.trim() || "Docker daemon is unreachable for container bots.",
			metric,
			healAction: null,
			healLabel: null,
		};
	}

	if (errorBots > 0) {
		return {
			id: "runtime_health",
			category: "runtime",
			status: "warn",
			title: "Bot Runtime & Sidecar",
			detail: input.detail?.trim() || `${errorBots} bot(s) currently in error state.`,
			metric,
			healAction: null,
			healLabel: null,
		};
	}

	return {
		id: "runtime_health",
		category: "runtime",
		status: "ok",
		title: "Bot Runtime & Sidecar",
		detail: input.detail?.trim() || `Sidecar ready with ${activeBots} active bot(s).`,
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateChannelsHealthCheck(input: {
	enabledCount: number;
	connectedCount: number;
	errorChannels?: ReadonlyArray<{ id: string; error: string }>;
}): BotDoctorCheck {
	const enabledCount = Math.max(0, Math.floor(input.enabledCount));
	const connectedCount = Math.max(0, Math.floor(input.connectedCount));
	const errors = input.errorChannels ?? [];
	const metric = `${connectedCount}/${enabledCount} connected`;

	if (enabledCount === 0) {
		return {
			id: "channels",
			category: "channels",
			status: "ok",
			title: "Messaging Channels",
			detail: "No external messaging channels enabled.",
			metric: "0 enabled",
			healAction: null,
			healLabel: null,
		};
	}

	if (errors.length > 0) {
		const status: BotDoctorCheckStatus = errors.length >= enabledCount ? "error" : "warn";
		return {
			id: "channels",
			category: "channels",
			status,
			title: "Messaging Channels",
			detail: errors.map(c => `${c.id}: ${c.error}`).join("; "),
			metric: `${errors.length}/${enabledCount} error`,
			healAction: null,
			healLabel: null,
		};
	}

	return {
		id: "channels",
		category: "channels",
		status: "ok",
		title: "Messaging Channels",
		detail: `All ${enabledCount} enabled channel(s) healthy.`,
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateExtensionsHealthCheck(input: {
	totalExtensions: number;
	quarantinedCount: number;
	errorExtensions?: readonly string[];
}): BotDoctorCheck {
	const totalExtensions = Math.max(0, Math.floor(input.totalExtensions));
	const quarantinedCount = Math.max(0, Math.floor(input.quarantinedCount));
	const errorExtensions = input.errorExtensions ?? [];
	const metric = `${totalExtensions} total · ${quarantinedCount} quarantined`;

	if (quarantinedCount > 0 || errorExtensions.length > 0) {
		return {
			id: "extensions",
			category: "extensions",
			status: "warn",
			title: "Self-Forged Extensions",
			detail:
				errorExtensions.length > 0
					? `${quarantinedCount} quarantined, failing: ${errorExtensions.join(", ")}`
					: `${quarantinedCount} extension(s) currently quarantined.`,
			metric,
			healAction: null,
			healLabel: null,
		};
	}

	return {
		id: "extensions",
		category: "extensions",
		status: "ok",
		title: "Self-Forged Extensions",
		detail: totalExtensions > 0 ? `${totalExtensions} extension(s) healthy.` : "No custom extensions installed.",
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateRoutinesHealthCheck(input: {
	enabledCount: number;
	failingCount: number;
	circuitBrokenCount?: number;
}): BotDoctorCheck {
	const enabledCount = Math.max(0, Math.floor(input.enabledCount));
	const failingCount = Math.max(0, Math.floor(input.failingCount));
	const circuitBrokenCount = Math.max(0, Math.floor(input.circuitBrokenCount ?? 0));
	const metric = `${enabledCount} enabled · ${failingCount} failing`;

	if (circuitBrokenCount > 0 || failingCount > 0) {
		return {
			id: "routines",
			category: "runtime",
			status: "warn",
			title: "Scheduled Routines",
			detail:
				circuitBrokenCount > 0
					? `${circuitBrokenCount} circuit-broken and ${failingCount} failing routine(s).`
					: `${failingCount} failing routine(s) need attention.`,
			metric,
			healAction: null,
			healLabel: null,
		};
	}

	return {
		id: "routines",
		category: "runtime",
		status: "ok",
		title: "Scheduled Routines",
		detail: enabledCount > 0 ? `${enabledCount} routine(s) running cleanly.` : "No active routines.",
		metric,
		healAction: null,
		healLabel: null,
	};
}

export function evaluateRetentionCheck(input: {
	agedMessages?: number;
	agedRuns?: number;
	agedInvalidatedMemories?: number;
}): BotDoctorCheck {
	const agedMessages = Math.max(0, Math.floor(input.agedMessages ?? 0));
	const agedRuns = Math.max(0, Math.floor(input.agedRuns ?? 0));
	const agedInvalidatedMemories = Math.max(0, Math.floor(input.agedInvalidatedMemories ?? 0));
	const agedTotal = agedMessages + agedRuns + agedInvalidatedMemories;
	const metric = `${agedTotal} aged rows`;

	if (agedTotal >= DOCTOR_RETENTION_WARN_ROWS) {
		return {
			id: "data_retention",
			category: "database",
			status: "warn",
			title: "Data Retention & Compaction",
			detail: `${agedTotal} aged rows eligible for pruning (messages: ${agedMessages}, runs: ${agedRuns}, invalidated memories: ${agedInvalidatedMemories}).`,
			metric,
			healAction: "prune_old_data",
			healLabel: "Prune old data",
		};
	}

	return {
		id: "data_retention",
		category: "database",
		status: "ok",
		title: "Data Retention & Compaction",
		detail: agedTotal > 0 ? `${agedTotal} aged rows within threshold.` : "Retention up to date.",
		metric,
		healAction: null,
		healLabel: null,
	};
}
