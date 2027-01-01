import type {
	BotActMode,
	BotApprovalMode,
	BotAutonomyTrack,
	BotGlobalApprovalPolicy,
	BotGroupKind,
	BotMemoryKind,
	BotMemoryScope,
	BotMigrationBotRecord,
	BotMigrationBundle,
	BotMigrationExportOptions,
	BotMigrationGroupRecord,
	BotMigrationImportOptions,
	BotMigrationMemoryRecord,
	BotMigrationMessageRecord,
	BotMigrationRoutineRecord,
	BotQuietHours,
	BotRoutineMisfirePolicy,
	BotRoutineMode,
	BotRoutineTrack,
	BotTrustZone,
	BotWorkspaceSettings,
} from "../bot-protocol";
import type { TaskSchedule } from "../scheduler-types";

export const BOT_MIGRATION_BUNDLE_VERSION = 1 as const;
export const MAX_MIGRATION_BUNDLE_JSON_BYTES = 50 * 1024 * 1024;
export const MAX_MIGRATION_ARCHIVE_BASE64_BYTES = 44 * 1024 * 1024;
export const MAX_MIGRATION_BOTS = 200;
export const MAX_MIGRATION_GROUPS = 200;
export const MAX_MIGRATION_ROUTINES = 500;
export const MAX_MIGRATION_MEMORIES = 10_000;
export const MAX_MIGRATION_MESSAGES = 20_000;

const VALID_GLOBAL_POLICIES = new Set<BotGlobalApprovalPolicy>(["smart-auto", "executive-auto", "full-auto", "ask"]);
const VALID_APPROVAL_MODES = new Set<BotApprovalMode>([
	"inherit",
	"smart-auto",
	"executive-auto",
	"workspace-auto",
	"full-auto",
	"ask",
]);
const VALID_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const VALID_TAKEOVER_MODES = new Set(["fallback", "foreground", "always", "refuse"]);
const VALID_TRUST_ZONES = new Set<BotTrustZone>(["privileged", "quarantined"]);
const VALID_AUTONOMY_TRACKS = new Set<BotAutonomyTrack>(["standard", "executive"]);
const VALID_GROUP_KINDS = new Set<BotGroupKind>(["persistent", "mission"]);
const VALID_ROUTINE_MODES = new Set<BotRoutineMode>(["full", "heartbeat"]);
const VALID_MISFIRE_POLICIES = new Set<BotRoutineMisfirePolicy>(["skip", "fire_once"]);
const VALID_ROUTINE_TRACKS = new Set<BotRoutineTrack>([
	"heartbeat",
	"sleep_dream",
	"proactive_exec",
	"weekly_evolution",
	"custom",
]);
const VALID_MEMORY_SCOPES = new Set<BotMemoryScope>(["user", "team", "group", "bot"]);
const VALID_MEMORY_KINDS = new Set<BotMemoryKind>(["fact", "preference", "procedure", "decision", "note"]);
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function isValidBase64(value: string): boolean {
	if (value.length === 0 || value.length % 4 !== 0) return false;
	return BASE64_RE.test(value);
}

function parseQuietHours(raw: unknown): BotQuietHours | undefined {
	if (!isPlainRecord(raw)) return undefined;
	if (typeof raw.enabled !== "boolean") return undefined;
	if (typeof raw.startHour !== "number" || !Number.isFinite(raw.startHour)) return undefined;
	if (typeof raw.endHour !== "number" || !Number.isFinite(raw.endHour)) return undefined;
	return {
		enabled: raw.enabled,
		startHour: Math.max(0, Math.min(23, Math.floor(raw.startHour))),
		endHour: Math.max(0, Math.min(23, Math.floor(raw.endHour))),
		...(typeof raw.timezone === "string" && raw.timezone.trim() ? { timezone: raw.timezone.trim() } : {}),
	};
}

function parseSchedule(raw: unknown): TaskSchedule | null {
	if (!isPlainRecord(raw) || typeof raw.kind !== "string") return null;
	if (raw.kind === "cron") {
		const expr = asNonEmptyString(raw.expr);
		if (!expr) return null;
		const tz =
			asNonEmptyString(raw.tz) ??
			asNonEmptyString(raw.timezone) ??
			Intl.DateTimeFormat().resolvedOptions().timeZone ??
			"UTC";
		return { kind: "cron", expr, tz };
	}
	if (raw.kind === "interval") {
		if (typeof raw.everyMs !== "number" || !Number.isFinite(raw.everyMs) || raw.everyMs <= 0) {
			return null;
		}
		const anchor = typeof raw.anchor === "number" && Number.isFinite(raw.anchor) ? raw.anchor : Date.now();
		return { kind: "interval", everyMs: Math.floor(raw.everyMs), anchor };
	}
	if (raw.kind === "once") {
		const at =
			typeof raw.at === "number" && Number.isFinite(raw.at)
				? raw.at
				: typeof raw.at === "string"
					? Date.parse(raw.at)
					: Number.NaN;
		if (!Number.isFinite(at) || at <= 0) return null;
		return { kind: "once", at };
	}
	return null;
}

function parseWorkspaceSettings(raw: unknown, warnings: string[]): BotWorkspaceSettings | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isPlainRecord(raw)) {
		warnings.push("Ignored malformed workspaceSettings in migration bundle.");
		return undefined;
	}
	const defaultApprovalMode: BotGlobalApprovalPolicy =
		typeof raw.defaultApprovalMode === "string" &&
		VALID_GLOBAL_POLICIES.has(raw.defaultApprovalMode as BotGlobalApprovalPolicy)
			? (raw.defaultApprovalMode as BotGlobalApprovalPolicy)
			: "smart-auto";
	const settings: BotWorkspaceSettings = { defaultApprovalMode };
	if (typeof raw.promptSuggestionsEnabled === "boolean") {
		settings.promptSuggestionsEnabled = raw.promptSuggestionsEnabled;
	}
	if (raw.dailySpendCapUsd === null) {
		settings.dailySpendCapUsd = null;
	} else if (
		typeof raw.dailySpendCapUsd === "number" &&
		Number.isFinite(raw.dailySpendCapUsd) &&
		raw.dailySpendCapUsd >= 0
	) {
		settings.dailySpendCapUsd = raw.dailySpendCapUsd;
	}
	if (raw.monthlySpendCapUsd === null) {
		settings.monthlySpendCapUsd = null;
	} else if (
		typeof raw.monthlySpendCapUsd === "number" &&
		Number.isFinite(raw.monthlySpendCapUsd) &&
		raw.monthlySpendCapUsd >= 0
	) {
		settings.monthlySpendCapUsd = raw.monthlySpendCapUsd;
	}
	if (Array.isArray(raw.budgetAlertThresholds)) {
		const cleanThresholds = raw.budgetAlertThresholds
			.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100)
			.map(n => Math.round(n));
		if (cleanThresholds.length > 0) {
			settings.budgetAlertThresholds = [...new Set(cleanThresholds)].sort((a, b) => a - b);
		}
	}
	return settings;
}

export type BotMigrationValidationResult =
	{ ok: true; bundle: BotMigrationBundle; warnings: string[] } | { ok: false; error: string; warnings: string[] };

export interface NormalizedBotMigrationExportOptions {
	botIds: string[] | null;
	includeWorkspaces: boolean;
	includeAgentSeed: boolean;
	includeMessages: boolean;
	maxMessagesPerBot: number;
}

export interface NormalizedBotMigrationImportOptions {
	conflictStrategy: "merge" | "skip";
	includeWorkspaces: boolean;
	includeAgentSeed: boolean;
	includeMessages: boolean;
	pauseLocalRoutines: boolean;
}

export interface BotMigrationBundleSummary {
	bots: number;
	groups: number;
	routines: number;
	memories: number;
	messages: number;
	workspaces: number;
	hasAgentSeed: boolean;
	estimatedBytes: number;
}

/**
 * Validates and normalizes an untrusted migration bundle object before import or export.
 * Enforces version, array/size caps, base64 integrity, and schema safety across both Local and Remote hosts.
 */
export function validateMigrationBundle(raw: unknown): BotMigrationValidationResult {
	const warnings: string[] = [];
	if (!isPlainRecord(raw)) {
		return { ok: false, error: "Migration bundle must be a JSON object.", warnings };
	}
	if (raw.version !== BOT_MIGRATION_BUNDLE_VERSION) {
		return {
			ok: false,
			error: `Unsupported migration bundle version: ${String(raw.version)} (expected ${BOT_MIGRATION_BUNDLE_VERSION}).`,
			warnings,
		};
	}

	const exportedAt =
		typeof raw.exportedAt === "number" && Number.isFinite(raw.exportedAt) && raw.exportedAt > 0
			? raw.exportedAt
			: Date.now();
	if (typeof raw.exportedAt !== "number" || !Number.isFinite(raw.exportedAt)) {
		warnings.push("Migration bundle was missing a valid exportedAt timestamp; defaulted to current time.");
	}

	if (!Array.isArray(raw.bots)) {
		return { ok: false, error: "Migration bundle must contain a bots array.", warnings };
	}
	if (raw.bots.length > MAX_MIGRATION_BOTS) {
		return {
			ok: false,
			error: `Migration bundle exceeds maximum bot limit (${MAX_MIGRATION_BOTS}).`,
			warnings,
		};
	}

	const bots: BotMigrationBotRecord[] = [];
	const seenBotIds = new Set<string>();
	for (const item of raw.bots) {
		if (!isPlainRecord(item)) {
			warnings.push("Skipped non-object bot entry in migration bundle.");
			continue;
		}
		const sourceBotId = asNonEmptyString(item.sourceBotId);
		const name = asNonEmptyString(item.name);
		if (!sourceBotId || !name) {
			warnings.push("Skipped bot entry missing sourceBotId or name.");
			continue;
		}
		if (seenBotIds.has(sourceBotId)) {
			warnings.push(`Skipped duplicate bot entry for sourceBotId "${sourceBotId}".`);
			continue;
		}
		seenBotIds.add(sourceBotId);

		const approvalMode: BotApprovalMode =
			typeof item.approvalMode === "string" && VALID_APPROVAL_MODES.has(item.approvalMode as BotApprovalMode)
				? (item.approvalMode as BotApprovalMode)
				: "inherit";

		const fallbackModels = Array.isArray(item.fallbackModels)
			? item.fallbackModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
			: undefined;

		const quietHours = parseQuietHours(item.quietHours);

		const rawParentBotId =
			item.parentBotId === null || typeof item.parentBotId === "string"
				? item.parentBotId
				: item.parentSourceBotId === null || typeof item.parentSourceBotId === "string"
					? item.parentSourceBotId
					: undefined;

		const record: BotMigrationBotRecord = {
			sourceBotId,
			name,
			avatar: typeof item.avatar === "string" && item.avatar.trim() ? item.avatar : name.slice(0, 2).toUpperCase(),
			instructions: typeof item.instructions === "string" ? item.instructions : "",
			model: typeof item.model === "string" ? item.model : "",
			approvalMode,
			...(typeof item.sourceWorkspaceDir === "string" && item.sourceWorkspaceDir.trim()
				? { sourceWorkspaceDir: item.sourceWorkspaceDir }
				: {}),
			...(typeof item.isMain === "boolean" ? { isMain: item.isMain } : {}),
			...(typeof item.role === "string" ? { role: item.role } : {}),
			...(typeof item.avatarShape === "string" ? { avatarShape: item.avatarShape } : {}),
			...(typeof item.avatarColor === "string" ? { avatarColor: item.avatarColor } : {}),
			...(fallbackModels && fallbackModels.length > 0 ? { fallbackModels } : {}),
			...(item.thinkingLevel === null || typeof item.thinkingLevel === "string"
				? { thinkingLevel: item.thinkingLevel }
				: {}),
			...(item.section === null || typeof item.section === "string" ? { section: item.section } : {}),
			...(typeof item.pinned === "boolean" ? { pinned: item.pinned } : {}),
			...(typeof item.actMode === "string" && VALID_ACT_MODES.has(item.actMode as BotActMode)
				? { actMode: item.actMode as BotActMode }
				: {}),
			...(typeof item.computerEnabled === "boolean" ? { computerEnabled: item.computerEnabled } : {}),
			...(typeof item.computerTakeover === "string" && VALID_TAKEOVER_MODES.has(item.computerTakeover)
				? { computerTakeover: item.computerTakeover as BotMigrationBotRecord["computerTakeover"] }
				: {}),
			...(typeof item.crossInstance === "boolean" ? { crossInstance: item.crossInstance } : {}),
			...(typeof item.approvalTimeoutSec === "number" && Number.isFinite(item.approvalTimeoutSec)
				? { approvalTimeoutSec: item.approvalTimeoutSec }
				: {}),
			...(item.dailyBudgetUsd === null ||
			(typeof item.dailyBudgetUsd === "number" && Number.isFinite(item.dailyBudgetUsd))
				? { dailyBudgetUsd: item.dailyBudgetUsd }
				: {}),
			...(item.maxRunCostUsd === null ||
			(typeof item.maxRunCostUsd === "number" && Number.isFinite(item.maxRunCostUsd))
				? { maxRunCostUsd: item.maxRunCostUsd }
				: {}),
			...(typeof item.trustZone === "string" && VALID_TRUST_ZONES.has(item.trustZone as BotTrustZone)
				? { trustZone: item.trustZone as BotTrustZone }
				: {}),
			...(quietHours ? { quietHours } : {}),
			...(typeof item.autonomyTrack === "string" && VALID_AUTONOMY_TRACKS.has(item.autonomyTrack as BotAutonomyTrack)
				? { autonomyTrack: item.autonomyTrack as BotAutonomyTrack }
				: {}),
			...(rawParentBotId !== undefined ? { parentBotId: rawParentBotId } : {}),
			...(typeof item.ephemeral === "boolean" ? { ephemeral: item.ephemeral } : {}),
		};
		bots.push(record);
	}

	const groups: BotMigrationGroupRecord[] = [];
	const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
	if (rawGroups.length > MAX_MIGRATION_GROUPS) {
		return {
			ok: false,
			error: `Migration bundle exceeds maximum group limit (${MAX_MIGRATION_GROUPS}).`,
			warnings,
		};
	}
	for (const item of rawGroups) {
		if (!isPlainRecord(item)) continue;
		const sourceGroupId = asNonEmptyString(item.sourceGroupId);
		const name = asNonEmptyString(item.name);
		if (!sourceGroupId || !name) {
			warnings.push("Skipped group entry missing sourceGroupId or name.");
			continue;
		}
		const memberSourceBotIds = Array.isArray(item.memberSourceBotIds)
			? item.memberSourceBotIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
			: [];
		const ownerSourceBotId =
			item.ownerSourceBotId === null || typeof item.ownerSourceBotId === "string"
				? item.ownerSourceBotId
				: item.ownerBotId === null || typeof item.ownerBotId === "string"
					? item.ownerBotId
					: undefined;
		groups.push({
			sourceGroupId,
			name,
			memberSourceBotIds,
			mode: item.mode === "everyone" ? "everyone" : "admin",
			...(typeof item.notice === "string" ? { notice: item.notice } : {}),
			...(item.adminSourceBotId === null || typeof item.adminSourceBotId === "string"
				? { adminSourceBotId: item.adminSourceBotId }
				: {}),
			...(ownerSourceBotId !== undefined ? { ownerSourceBotId, ownerBotId: ownerSourceBotId } : {}),
			...(typeof item.kind === "string" && VALID_GROUP_KINDS.has(item.kind as BotGroupKind)
				? { kind: item.kind as BotGroupKind }
				: {}),
			...(typeof item.archived === "boolean" ? { archived: item.archived } : {}),
			...(item.section === null || typeof item.section === "string" ? { section: item.section } : {}),
			...(typeof item.pinned === "boolean" ? { pinned: item.pinned } : {}),
		});
	}

	const routines: BotMigrationRoutineRecord[] = [];
	const rawRoutines = Array.isArray(raw.routines) ? raw.routines : [];
	if (rawRoutines.length > MAX_MIGRATION_ROUTINES) {
		return {
			ok: false,
			error: `Migration bundle exceeds maximum routine limit (${MAX_MIGRATION_ROUTINES}).`,
			warnings,
		};
	}
	for (const item of rawRoutines) {
		if (!isPlainRecord(item)) continue;
		const sourceBotId = asNonEmptyString(item.sourceBotId);
		const name = asNonEmptyString(item.name);
		const prompt = typeof item.prompt === "string" ? item.prompt : "";
		const schedule = parseSchedule(item.schedule);
		if (!sourceBotId || !name || !schedule) {
			warnings.push(`Skipped routine entry "${String(item.name ?? "")}" with invalid schedule or bot reference.`);
			continue;
		}
		const precheckArgv =
			item.precheckArgv === null
				? null
				: Array.isArray(item.precheckArgv)
					? item.precheckArgv.filter((arg): arg is string => typeof arg === "string")
					: undefined;
		routines.push({
			sourceBotId,
			name,
			prompt,
			schedule,
			enabled: item.enabled !== false,
			...(typeof item.sourceRoutineId === "string" && item.sourceRoutineId.trim()
				? { sourceRoutineId: item.sourceRoutineId.trim() }
				: {}),
			...(typeof item.mode === "string" && VALID_ROUTINE_MODES.has(item.mode as BotRoutineMode)
				? { mode: item.mode as BotRoutineMode }
				: {}),
			...(item.model === null || typeof item.model === "string" ? { model: item.model } : {}),
			...(item.precheckCommand === null || typeof item.precheckCommand === "string"
				? { precheckCommand: item.precheckCommand }
				: {}),
			...(precheckArgv !== undefined ? { precheckArgv } : {}),
			...(item.gateModel === null || typeof item.gateModel === "string" ? { gateModel: item.gateModel } : {}),
			...(typeof item.suppressNoop === "boolean" ? { suppressNoop: item.suppressNoop } : {}),
			...(typeof item.misfirePolicy === "string" &&
			VALID_MISFIRE_POLICIES.has(item.misfirePolicy as BotRoutineMisfirePolicy)
				? { misfirePolicy: item.misfirePolicy as BotRoutineMisfirePolicy }
				: {}),
			...(typeof item.track === "string" && VALID_ROUTINE_TRACKS.has(item.track as BotRoutineTrack)
				? { track: item.track as BotRoutineTrack }
				: {}),
			...(typeof item.ownerBotId === "string" ? { ownerBotId: item.ownerBotId } : {}),
			...(item.ownerSourceBotId === null || typeof item.ownerSourceBotId === "string"
				? { ownerSourceBotId: item.ownerSourceBotId }
				: {}),
			...(item.targetGroupId === null || typeof item.targetGroupId === "string"
				? { targetGroupId: item.targetGroupId }
				: {}),
			...(item.targetSourceGroupId === null || typeof item.targetSourceGroupId === "string"
				? { targetSourceGroupId: item.targetSourceGroupId }
				: {}),
		});
	}

	const memories: BotMigrationMemoryRecord[] = [];
	const rawMemories = Array.isArray(raw.memories) ? raw.memories : [];
	if (rawMemories.length > MAX_MIGRATION_MEMORIES) {
		return {
			ok: false,
			error: `Migration bundle exceeds maximum memory limit (${MAX_MIGRATION_MEMORIES}).`,
			warnings,
		};
	}
	for (const item of rawMemories) {
		if (!isPlainRecord(item)) continue;
		const scope =
			typeof item.scope === "string" && VALID_MEMORY_SCOPES.has(item.scope as BotMemoryScope)
				? (item.scope as BotMemoryScope)
				: null;
		const scopeId = typeof item.scopeId === "string" ? item.scopeId : "";
		const kind =
			typeof item.kind === "string" && VALID_MEMORY_KINDS.has(item.kind as BotMemoryKind)
				? (item.kind as BotMemoryKind)
				: "note";
		const content = asNonEmptyString(item.content);
		if (!scope || !content) continue;
		memories.push({
			scope,
			scopeId,
			kind,
			content,
			...(typeof item.pinned === "boolean" ? { pinned: item.pinned } : {}),
			...(typeof item.author === "string" ? { author: item.author } : {}),
		});
	}

	let messages: BotMigrationMessageRecord[] | undefined;
	if (Array.isArray(raw.messages)) {
		if (raw.messages.length > MAX_MIGRATION_MESSAGES) {
			return {
				ok: false,
				error: `Migration bundle exceeds maximum message limit (${MAX_MIGRATION_MESSAGES}).`,
				warnings,
			};
		}
		const validMessages: BotMigrationMessageRecord[] = [];
		for (const item of raw.messages) {
			if (!isPlainRecord(item)) continue;
			const sourceBotId = asNonEmptyString(item.sourceBotId);
			const role = item.role === "user" || item.role === "assistant" || item.role === "system" ? item.role : null;
			const content = typeof item.content === "string" ? item.content : "";
			const createdAt =
				typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : exportedAt;
			if (!sourceBotId || !role || !content.trim()) continue;
			validMessages.push({ sourceBotId, role, content, createdAt });
		}
		if (validMessages.length > 0) messages = validMessages;
	}

	let totalArchiveBase64Bytes = 0;
	let agentSeedTarGzBase64: string | undefined;
	if (raw.agentSeedTarGzBase64 !== undefined && raw.agentSeedTarGzBase64 !== null) {
		if (typeof raw.agentSeedTarGzBase64 !== "string" || !isValidBase64(raw.agentSeedTarGzBase64)) {
			return { ok: false, error: "Invalid base64 agentSeedTarGzBase64 in migration bundle.", warnings };
		}
		totalArchiveBase64Bytes += raw.agentSeedTarGzBase64.length;
		if (totalArchiveBase64Bytes > MAX_MIGRATION_ARCHIVE_BASE64_BYTES) {
			return { ok: false, error: "Migration bundle archives exceed transfer size limit.", warnings };
		}
		agentSeedTarGzBase64 = raw.agentSeedTarGzBase64;
	}

	let workspaceArchives: Record<string, string> | undefined;
	if (raw.workspaceArchives !== undefined && raw.workspaceArchives !== null) {
		if (!isPlainRecord(raw.workspaceArchives)) {
			return { ok: false, error: "Invalid workspaceArchives map in migration bundle.", warnings };
		}
		const validatedArchives: Record<string, string> = {};
		for (const [botKey, encoded] of Object.entries(raw.workspaceArchives)) {
			if (typeof encoded !== "string" || !isValidBase64(encoded)) {
				return {
					ok: false,
					error: `Invalid base64 workspace archive for "${botKey}" in migration bundle.`,
					warnings,
				};
			}
			totalArchiveBase64Bytes += encoded.length;
			if (totalArchiveBase64Bytes > MAX_MIGRATION_ARCHIVE_BASE64_BYTES) {
				return { ok: false, error: "Migration bundle archives exceed transfer size limit.", warnings };
			}
			validatedArchives[botKey] = encoded;
		}
		if (Object.keys(validatedArchives).length > 0) {
			workspaceArchives = validatedArchives;
		}
	}

	const workspaceSettings = parseWorkspaceSettings(raw.workspaceSettings, warnings);
	const incomingWarnings = Array.isArray(raw.warnings)
		? raw.warnings.filter((w): w is string => typeof w === "string" && w.trim().length > 0)
		: [];
	const combinedWarnings = [...incomingWarnings, ...warnings];

	const bundle: BotMigrationBundle = {
		version: BOT_MIGRATION_BUNDLE_VERSION,
		exportedAt,
		...(workspaceSettings ? { workspaceSettings } : {}),
		bots,
		groups,
		routines,
		memories,
		...(messages ? { messages } : {}),
		...(workspaceArchives ? { workspaceArchives } : {}),
		...(agentSeedTarGzBase64 ? { agentSeedTarGzBase64 } : {}),
		...(combinedWarnings.length > 0 ? { warnings: combinedWarnings } : {}),
	};

	return { ok: true, bundle, warnings: combinedWarnings };
}

export function normalizeMigrationExportOptions(
	options?: BotMigrationExportOptions | null,
): NormalizedBotMigrationExportOptions {
	const safe = isPlainRecord(options) ? options : {};
	const rawBotIds = Array.isArray(safe.botIds)
		? safe.botIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
		: [];
	const rawMaxMessages = typeof safe.maxMessagesPerBot === "number" ? safe.maxMessagesPerBot : 80;
	return {
		botIds: rawBotIds.length > 0 ? rawBotIds : null,
		includeWorkspaces: safe.includeWorkspaces !== false,
		includeAgentSeed: safe.includeAgentSeed !== false,
		includeMessages: safe.includeMessages === true,
		maxMessagesPerBot: Number.isFinite(rawMaxMessages) ? Math.max(1, Math.min(200, Math.floor(rawMaxMessages))) : 80,
	};
}

export function normalizeMigrationImportOptions(
	options?: BotMigrationImportOptions | null,
): NormalizedBotMigrationImportOptions {
	const safe = isPlainRecord(options) ? options : {};
	return {
		conflictStrategy: safe.conflictStrategy === "skip" ? "skip" : "merge",
		includeWorkspaces: safe.includeWorkspaces !== false,
		includeAgentSeed: safe.includeAgentSeed !== false,
		includeMessages: safe.includeMessages !== false,
		pauseLocalRoutines: safe.pauseLocalRoutines === true,
	};
}

export function summarizeMigrationBundle(bundle: BotMigrationBundle): BotMigrationBundleSummary {
	const workspaceArchiveValues = bundle.workspaceArchives ? Object.values(bundle.workspaceArchives) : [];
	let estimatedBytes = 512 + bundle.bots.length * 400 + bundle.groups.length * 250 + bundle.routines.length * 300;
	estimatedBytes += bundle.memories.length * 200 + (bundle.messages?.length ?? 0) * 300;
	for (const b64 of workspaceArchiveValues) estimatedBytes += b64.length;
	if (bundle.agentSeedTarGzBase64) estimatedBytes += bundle.agentSeedTarGzBase64.length;
	return {
		bots: bundle.bots.length,
		groups: bundle.groups.length,
		routines: bundle.routines.length,
		memories: bundle.memories.length,
		messages: bundle.messages?.length ?? 0,
		workspaces: workspaceArchiveValues.length,
		hasAgentSeed: Boolean(bundle.agentSeedTarGzBase64),
		estimatedBytes,
	};
}

export function serializeMigrationBundle(bundle: BotMigrationBundle): string {
	return JSON.stringify(bundle);
}

function utf8ByteLength(text: string): number {
	if (typeof Buffer !== "undefined") {
		return Buffer.byteLength(text, "utf8");
	}
	return new TextEncoder().encode(text).byteLength;
}

export function parseMigrationBundleJson(rawJson: string): BotMigrationValidationResult {
	if (typeof rawJson !== "string" || !rawJson.trim()) {
		return { ok: false, error: "Migration bundle JSON is empty.", warnings: [] };
	}
	if (rawJson.length > MAX_MIGRATION_BUNDLE_JSON_BYTES || utf8ByteLength(rawJson) > MAX_MIGRATION_BUNDLE_JSON_BYTES) {
		return {
			ok: false,
			error: `Migration bundle JSON exceeds maximum size (${Math.round(MAX_MIGRATION_BUNDLE_JSON_BYTES / (1024 * 1024))} MiB).`,
			warnings: [],
		};
	}
	let decoded: unknown;
	try {
		decoded = JSON.parse(rawJson);
	} catch {
		return { ok: false, error: "Invalid migration bundle JSON.", warnings: [] };
	}
	return validateMigrationBundle(decoded);
}
