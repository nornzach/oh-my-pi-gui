import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { BotMcpServerCore } from "../../shared/bot-core/mcp-server-core";
import { startOfTodayMs } from "../../shared/bot-core/message-utils";
import { validatePrecheckArgv } from "../../shared/bot-core/precheck";
import { RfbReadOnlyFilter } from "../../shared/bot-core/rfb-filter";
import { HOST_CAPABILITIES, HOST_PROTOCOL_VERSION } from "../../shared/bot-host-version";
import type {
	ActivitySourceId,
	BotAutonomyTrack,
	BotBriefingRating,
	BotBriefingTier,
	BotConnectorActionInput,
	BotDeferredApprovalStatus,
	BotHumanRequestStatus,
	BotMcpGrantAction,
	BotMemoryKind,
	BotMemoryScope,
	BotMigrationBundle,
	BotMigrationImportOptions,
	BotOpenLoopKind,
	BotOpenLoopStatus,
	BotQuietHours,
	BotRoutineTrack,
	BotSecretMetaInput,
	BotTrustZone,
	BotVaultSecretKind,
} from "../../shared/bot-protocol";
import { normalizeFallbackModels } from "../../shared/bot-retry";
import { nextFireAfter, validateRoutineSchedule } from "../../shared/schedule";
import type { ChannelConfig } from "./channels/types";
import { getBotHostBuildInfo } from "./host-build-info";
import type {
	BotActMode,
	BotApprovalMode,
	BotComputer,
	BotComputerTakeover,
	BotContainerProfile,
	BotGlobalApprovalPolicy,
	CreateBotInput,
	CreateGroupInput,
	CreateRoutineInput,
	UpdateBotInput,
	UpdateGroupInput,
} from "./protocol";
import { type BotRuntime, wrapRoutinePrompt } from "./runtime";
import type { BotStore, UpdateExecutiveSettingsInput } from "./store";
import {
	MAX_FILE_BODY_BYTES,
	MAX_JSON_BODY_BYTES,
	MAX_MESSAGE_JSON_BODY_BYTES,
	RequestBodyError,
	readLimitedBody,
	readLimitedJson,
	SupervisorHttpError,
} from "./supervisor-client";

interface EventSocket {
	pingTimer?: NodeJS.Timeout;
	lastActivityAt?: number;
	tokenId?: string;
	afterSeq?: number;
	botId?: string;
	vnc?: boolean;
	companion?: boolean;
	readOnly?: boolean;
	rfbFilter?: RfbReadOnlyFilter;
	pendingRemote?: Array<string | Buffer | Uint8Array>;
	remote?: WebSocket;
}

const WS_BACKPRESSURE_DROP_DELTA_BYTES = 2 * 1024 * 1024;
const WS_BACKPRESSURE_CLOSE_BYTES = 16 * 1024 * 1024;
const EVENT_SOCKET_PING_INTERVAL_MS = 20_000;
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const MAX_WAIT_WEBHOOK_BODY_BYTES = 32 * 1024;
const WAIT_WEBHOOK_TOKEN_RATE_LIMIT_PER_MIN = 20;
const WAIT_WEBHOOK_IP_RATE_LIMIT_PER_MIN = 60;
const MAX_MIGRATION_BODY_BYTES = 50 * 1024 * 1024;

function verifyWebhookHmac(
	secret: string,
	rawBody: Uint8Array,
	signatureHeader: string | null,
	timestampHeader?: string | null,
): boolean {
	if (!signatureHeader) return false;
	const clean = signatureHeader.trim().replace(/^sha256=/i, "");
	if (!/^[a-fA-F0-9]{64}$/.test(clean)) return false;
	const actual = Buffer.from(clean, "hex");
	if (timestampHeader?.trim()) {
		const tsSec = Number(timestampHeader.trim());
		const nowSec = Math.floor(Date.now() / 1000);
		if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) return false;
		const signedPayload = Buffer.concat([Buffer.from(`${timestampHeader.trim()}.`, "utf8"), Buffer.from(rawBody)]);
		const expectedTs = createHmac("sha256", secret).update(signedPayload).digest();
		if (actual.length === expectedTs.length && timingSafeEqual(actual, expectedTs)) return true;
	}
	const expected = createHmac("sha256", secret).update(rawBody).digest();
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const error = (message: string, status = 400): Response => json({ error: message }, status);

const VNC_STATIC_PATH = /^(?:app\/|core\/|vendor\/|styles\/|images\/|favicon\.ico$)/;
const ALLOWED_APPROVAL_MODES = new Set<BotApprovalMode>([
	"inherit",
	"smart-auto",
	"executive-auto",
	"ask",
	"workspace-auto",
	"full-auto",
]);
const ALLOWED_GLOBAL_APPROVAL_POLICIES = new Set<BotGlobalApprovalPolicy>([
	"smart-auto",
	"executive-auto",
	"full-auto",
	"ask",
]);
const ALLOWED_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const ALLOWED_TAKEOVER_POLICIES = new Set<BotComputerTakeover>(["fallback", "foreground", "always", "refuse"]);
const ALLOWED_CONTAINER_PROFILES = new Set<BotContainerProfile>(["desktop", "headless"]);
const ALLOWED_TRUST_ZONES = new Set<BotTrustZone>(["privileged", "quarantined"]);
const ALLOWED_AUTONOMY_TRACKS = new Set<BotAutonomyTrack>(["standard", "executive"]);
const ALLOWED_ROUTINE_TRACKS = new Set<BotRoutineTrack>([
	"heartbeat",
	"sleep_dream",
	"proactive_exec",
	"weekly_evolution",
	"custom",
]);
const ALLOWED_BACKGROUND_TRACKS = new Set<Exclude<BotRoutineTrack, "custom">>([
	"heartbeat",
	"sleep_dream",
	"proactive_exec",
	"weekly_evolution",
]);
const ALLOWED_MCP_GRANT_ACTIONS = new Set<BotMcpGrantAction>([
	"read_status",
	"chat",
	"delegate",
	"memory_read",
	"routines_read",
	"routines_trigger",
	"files_read",
]);
const MAX_APPROVAL_TIMEOUT_SEC = 86_400;
const MIN_APPROVAL_TIMEOUT_SEC = 30;
const DEFAULT_APPROVAL_TIMEOUT_SEC = 600;

export { HOST_CAPABILITIES, HOST_PROTOCOL_VERSION };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonRecord(request: Request, maxBytes?: number): Promise<Record<string, unknown>> {
	const parsed = await readLimitedJson<unknown>(request, maxBytes);
	if (!isPlainRecord(parsed)) {
		throw new RequestBodyError("Request body must be a JSON object.", 400);
	}
	return parsed;
}

async function readOptionalJsonRecord(
	request: Request,
	maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
	const raw = await readLimitedBody(request, maxBytes);
	if (raw.byteLength === 0) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
	} catch {
		throw new RequestBodyError("Invalid JSON request body.", 400);
	}
	if (!isPlainRecord(parsed)) {
		throw new RequestBodyError("Request body must be a JSON object.", 400);
	}
	return parsed;
}

function validateAttachmentsArray(raw: unknown): Array<Record<string, unknown>> | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new RequestBodyError("attachments must be an array.", 400);
	for (const item of raw) {
		if (!isPlainRecord(item)) {
			throw new RequestBodyError("Each attachment must be an object.", 400);
		}
	}
	return raw;
}

function extractClientIp(request: Request, server: Server<EventSocket>, trustProxy: boolean): string {
	if (trustProxy) {
		const cfIp = request.headers.get("cf-connecting-ip")?.trim();
		if (cfIp) return cfIp;
		const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
		if (forwarded) return forwarded;
	}
	return server.requestIP(request)?.address ?? "unknown";
}

function validateOptionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new RequestBodyError(`${key} must be a string.`, 400);
	return value;
}

function validateOptionalNullableString(record: Record<string, unknown>, key: string): string | null | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") throw new RequestBodyError(`${key} must be a string or null.`, 400);
	return value;
}

function validateOptionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new RequestBodyError(`${key} must be a boolean.`, 400);
	return value;
}

function validateOptionalFallbackModels(record: Record<string, unknown>, primaryModel?: string): string[] | undefined {
	const value = record.fallbackModels;
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new RequestBodyError("fallbackModels must be an array of strings.", 400);
	}
	for (const item of value) {
		if (typeof item !== "string") {
			throw new RequestBodyError("fallbackModels entries must be strings.", 400);
		}
	}
	return normalizeFallbackModels(value, primaryModel);
}

function validateBotCapabilityFields(
	record: Record<string, unknown>,
): Pick<
	UpdateBotInput,
	| "approvalMode"
	| "actMode"
	| "computerEnabled"
	| "computerTakeover"
	| "crossInstance"
	| "approvalTimeoutSec"
	| "containerProfile"
	| "containerCpus"
	| "containerMemoryMb"
	| "dailyBudgetUsd"
	| "maxRunCostUsd"
	| "trustZone"
	| "quietHours"
	| "autonomyTrack"
> {
	const result: Pick<
		UpdateBotInput,
		| "approvalMode"
		| "actMode"
		| "computerEnabled"
		| "computerTakeover"
		| "crossInstance"
		| "approvalTimeoutSec"
		| "containerProfile"
		| "containerCpus"
		| "containerMemoryMb"
		| "dailyBudgetUsd"
		| "maxRunCostUsd"
		| "trustZone"
		| "quietHours"
		| "autonomyTrack"
	> = {};
	if (record.approvalMode !== undefined) {
		if (
			typeof record.approvalMode !== "string" ||
			!ALLOWED_APPROVAL_MODES.has(record.approvalMode as BotApprovalMode)
		) {
			throw new RequestBodyError("Invalid approvalMode.", 400);
		}
		result.approvalMode = record.approvalMode as BotApprovalMode;
	}
	if (record.actMode !== undefined) {
		if (typeof record.actMode !== "string" || !ALLOWED_ACT_MODES.has(record.actMode as BotActMode)) {
			throw new RequestBodyError("Invalid actMode.", 400);
		}
		result.actMode = record.actMode as BotActMode;
	}
	const computerEnabled = validateOptionalBoolean(record, "computerEnabled");
	if (computerEnabled !== undefined) result.computerEnabled = computerEnabled;
	if (record.computerTakeover !== undefined) {
		if (
			typeof record.computerTakeover !== "string" ||
			!ALLOWED_TAKEOVER_POLICIES.has(record.computerTakeover as BotComputerTakeover)
		) {
			throw new RequestBodyError("Invalid computerTakeover.", 400);
		}
		result.computerTakeover = record.computerTakeover as BotComputerTakeover;
	}
	const crossInstance = validateOptionalBoolean(record, "crossInstance");
	if (crossInstance !== undefined) result.crossInstance = crossInstance;
	if (record.approvalTimeoutSec !== undefined) {
		if (
			typeof record.approvalTimeoutSec !== "number" ||
			!Number.isFinite(record.approvalTimeoutSec) ||
			record.approvalTimeoutSec < 0
		) {
			throw new RequestBodyError("approvalTimeoutSec must be a non-negative number.", 400);
		}
		result.approvalTimeoutSec =
			record.approvalTimeoutSec === 0
				? DEFAULT_APPROVAL_TIMEOUT_SEC
				: Math.max(
						MIN_APPROVAL_TIMEOUT_SEC,
						Math.min(MAX_APPROVAL_TIMEOUT_SEC, Math.round(record.approvalTimeoutSec)),
					);
	}
	if (record.containerProfile !== undefined) {
		if (
			typeof record.containerProfile !== "string" ||
			!ALLOWED_CONTAINER_PROFILES.has(record.containerProfile as BotContainerProfile)
		) {
			throw new RequestBodyError("Invalid containerProfile.", 400);
		}
		result.containerProfile = record.containerProfile as BotContainerProfile;
	}
	if (record.containerCpus !== undefined) {
		if (
			typeof record.containerCpus !== "number" ||
			!Number.isFinite(record.containerCpus) ||
			record.containerCpus < 0.5 ||
			record.containerCpus > 16
		) {
			throw new RequestBodyError("containerCpus must be between 0.5 and 16.", 400);
		}
		result.containerCpus = Math.round(record.containerCpus * 2) / 2;
	}
	if (record.containerMemoryMb !== undefined) {
		if (
			typeof record.containerMemoryMb !== "number" ||
			!Number.isFinite(record.containerMemoryMb) ||
			record.containerMemoryMb < 256 ||
			record.containerMemoryMb > 32_768
		) {
			throw new RequestBodyError("containerMemoryMb must be between 256 and 32768.", 400);
		}
		result.containerMemoryMb = Math.round(record.containerMemoryMb);
	}
	if (record.dailyBudgetUsd !== undefined) {
		if (record.dailyBudgetUsd === null) {
			result.dailyBudgetUsd = null;
		} else if (
			typeof record.dailyBudgetUsd !== "number" ||
			!Number.isFinite(record.dailyBudgetUsd) ||
			record.dailyBudgetUsd < 0
		) {
			throw new RequestBodyError("dailyBudgetUsd must be a non-negative number or null.", 400);
		} else {
			result.dailyBudgetUsd = record.dailyBudgetUsd > 0 ? record.dailyBudgetUsd : null;
		}
	}
	if (record.maxRunCostUsd !== undefined) {
		if (record.maxRunCostUsd === null) {
			result.maxRunCostUsd = null;
		} else if (
			typeof record.maxRunCostUsd !== "number" ||
			!Number.isFinite(record.maxRunCostUsd) ||
			record.maxRunCostUsd < 0
		) {
			throw new RequestBodyError("maxRunCostUsd must be a non-negative number or null.", 400);
		} else {
			result.maxRunCostUsd = record.maxRunCostUsd > 0 ? record.maxRunCostUsd : null;
		}
	}
	if (record.trustZone !== undefined) {
		if (typeof record.trustZone !== "string" || !ALLOWED_TRUST_ZONES.has(record.trustZone as BotTrustZone)) {
			throw new RequestBodyError("Invalid trustZone.", 400);
		}
		result.trustZone = record.trustZone as BotTrustZone;
	}
	if (record.autonomyTrack !== undefined) {
		if (
			typeof record.autonomyTrack !== "string" ||
			!ALLOWED_AUTONOMY_TRACKS.has(record.autonomyTrack as BotAutonomyTrack)
		) {
			throw new RequestBodyError("Invalid autonomyTrack.", 400);
		}
		result.autonomyTrack = record.autonomyTrack as BotAutonomyTrack;
	}
	if (record.quietHours !== undefined) {
		if (!isPlainRecord(record.quietHours)) {
			throw new RequestBodyError("quietHours must be an object.", 400);
		}
		const qh = record.quietHours;
		if (
			typeof qh.enabled !== "boolean" ||
			typeof qh.startHour !== "number" ||
			!Number.isFinite(qh.startHour) ||
			typeof qh.endHour !== "number" ||
			!Number.isFinite(qh.endHour)
		) {
			throw new RequestBodyError("quietHours requires enabled, startHour, and endHour.", 400);
		}
		result.quietHours = {
			enabled: qh.enabled,
			startHour: Math.max(0, Math.min(23, Math.floor(qh.startHour))),
			endHour: Math.max(0, Math.min(23, Math.floor(qh.endHour))),
			...(typeof qh.timezone === "string" && qh.timezone.trim() ? { timezone: qh.timezone.trim() } : {}),
		} as BotQuietHours;
	}
	return result;
}

function parseCreateBotInput(raw: unknown): CreateBotInput {
	if (!isPlainRecord(raw)) throw new RequestBodyError("Invalid bot payload.", 400);
	if (typeof raw.name !== "string" || !raw.name.trim()) {
		throw new RequestBodyError("Bot name is required.", 400);
	}
	if (raw.engine !== undefined && raw.engine !== "omp") {
		throw new RequestBodyError("Only the omp engine is available.", 400);
	}
	const caps = validateBotCapabilityFields(raw);
	const input: CreateBotInput = {
		name: raw.name,
		...caps,
	};
	const avatar = validateOptionalString(raw, "avatar");
	if (avatar !== undefined) input.avatar = avatar;
	const role = validateOptionalString(raw, "role");
	if (role !== undefined) input.role = role;
	const avatarShape = validateOptionalString(raw, "avatarShape");
	if (avatarShape !== undefined) input.avatarShape = avatarShape;
	const avatarColor = validateOptionalString(raw, "avatarColor");
	if (avatarColor !== undefined) input.avatarColor = avatarColor;
	const instructions = validateOptionalString(raw, "instructions");
	if (instructions !== undefined) input.instructions = instructions;
	const model = validateOptionalString(raw, "model");
	if (model !== undefined) input.model = model;
	const fallbackModels = validateOptionalFallbackModels(raw, model);
	if (fallbackModels !== undefined) input.fallbackModels = fallbackModels;
	const section = validateOptionalNullableString(raw, "section");
	if (section !== undefined) input.section = section;
	const pinned = validateOptionalBoolean(raw, "pinned");
	if (pinned !== undefined) input.pinned = pinned;
	const workDir = validateOptionalNullableString(raw, "workDir");
	if (workDir !== undefined) input.workDir = workDir;
	const parentBotId = validateOptionalNullableString(raw, "parentBotId");
	if (parentBotId !== undefined) input.parentBotId = parentBotId;
	const ephemeral = validateOptionalBoolean(raw, "ephemeral");
	if (ephemeral !== undefined) input.ephemeral = ephemeral;
	return input;
}

function parseUpdateBotInput(raw: unknown): UpdateBotInput {
	if (!isPlainRecord(raw)) throw new RequestBodyError("Invalid bot patch payload.", 400);
	const caps = validateBotCapabilityFields(raw);
	const patch: UpdateBotInput = { ...caps };
	const name = validateOptionalString(raw, "name");
	if (name !== undefined) {
		if (!name.trim()) throw new RequestBodyError("Bot name cannot be empty.", 400);
		patch.name = name;
	}
	const role = validateOptionalString(raw, "role");
	if (role !== undefined) patch.role = role;
	const avatar = validateOptionalString(raw, "avatar");
	if (avatar !== undefined) patch.avatar = avatar;
	const avatarShape = validateOptionalString(raw, "avatarShape");
	if (avatarShape !== undefined) patch.avatarShape = avatarShape;
	const avatarColor = validateOptionalString(raw, "avatarColor");
	if (avatarColor !== undefined) patch.avatarColor = avatarColor;
	const instructions = validateOptionalString(raw, "instructions");
	if (instructions !== undefined) patch.instructions = instructions;
	const model = validateOptionalString(raw, "model");
	if (model !== undefined) patch.model = model;
	const fallbackModels = validateOptionalFallbackModels(raw, model);
	if (fallbackModels !== undefined) patch.fallbackModels = fallbackModels;
	const section = validateOptionalNullableString(raw, "section");
	if (section !== undefined) patch.section = section;
	const pinned = validateOptionalBoolean(raw, "pinned");
	if (pinned !== undefined) patch.pinned = pinned;
	const workDir = validateOptionalNullableString(raw, "workDir");
	if (workDir !== undefined) patch.workDir = workDir;
	const parentBotId = validateOptionalNullableString(raw, "parentBotId");
	if (parentBotId !== undefined) patch.parentBotId = parentBotId;
	const ephemeral = validateOptionalBoolean(raw, "ephemeral");
	if (ephemeral !== undefined) patch.ephemeral = ephemeral;
	return patch;
}

export interface CorsDecision {
	allowed: boolean;
	allowOrigin: string | null;
}

export interface CorsOptions {
	allowNullOrigin?: boolean;
}

function isLoopbackHost(host?: string | null): boolean {
	if (!host) return false;
	const clean = host.split(",")[0]?.trim().toLowerCase() ?? "";
	if (!clean) return false;
	if (/^\[::1\](?::\d+)?$/.test(clean)) return true;
	const hostname = clean.replace(/:\d+$/, "");
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

export function corsOrigin(origin: string | null, requestHost?: string | null, options?: CorsOptions): CorsDecision {
	if (origin === null) return { allowed: true, allowOrigin: null };
	if (origin === "file://") return { allowed: true, allowOrigin: origin };
	if (origin === "null") {
		const allowNull =
			options?.allowNullOrigin === true ||
			process.env.OMP_BOT_ALLOW_NULL_ORIGIN === "1" ||
			isLoopbackHost(requestHost);
		return allowNull ? { allowed: true, allowOrigin: "null" } : { allowed: false, allowOrigin: null };
	}
	try {
		const parsed = new URL(origin);
		if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === origin) {
			if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
				return { allowed: true, allowOrigin: origin };
			}
			const cleanHost = requestHost?.split(",")[0]?.trim().toLowerCase();
			if (cleanHost && parsed.host.toLowerCase() === cleanHost) {
				return { allowed: true, allowOrigin: origin };
			}
		}
	} catch {
		return { allowed: false, allowOrigin: null };
	}
	return { allowed: false, allowOrigin: null };
}

function corsHeaders(cors: CorsDecision): Record<string, string> {
	const headers: Record<string, string> = { vary: "Origin" };
	if (cors.allowOrigin !== null) headers["access-control-allow-origin"] = cors.allowOrigin;
	return headers;
}

function withCors(response: Response, cors: CorsDecision): Response {
	const headers = new Headers(response.headers);
	for (const [name, value] of Object.entries(corsHeaders(cors))) {
		if (name === "vary") {
			const values = new Set(
				(headers.get("vary") ?? "")
					.split(",")
					.map(item => item.trim())
					.filter(Boolean),
			);
			values.add(value);
			headers.set("vary", [...values].join(", "));
		} else {
			headers.set(name, value);
		}
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export class PairingRateLimiter {
	readonly #attempts = new Map<string, { startedAt: number; count: number }>();
	readonly #limit: number;
	readonly #windowMs: number;
	readonly #now: () => number;

	constructor(limit = 10, windowMs = 60_000, now: () => number = Date.now) {
		this.#limit = limit;
		this.#windowMs = windowMs;
		this.#now = now;
	}

	check(key: string): { allowed: boolean; retryAfterSeconds: number } {
		const now = this.#now();
		if (this.#attempts.size > 1024) {
			for (const [ip, window] of this.#attempts) {
				if (now - window.startedAt >= this.#windowMs) this.#attempts.delete(ip);
			}
		}
		const current = this.#attempts.get(key);
		if (!current || now - current.startedAt >= this.#windowMs) {
			this.#attempts.set(key, { startedAt: now, count: 1 });
			return { allowed: true, retryAfterSeconds: 0 };
		}
		current.count++;
		const allowed = current.count <= this.#limit;
		return {
			allowed,
			retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((this.#windowMs - (now - current.startedAt)) / 1000)),
		};
	}
}

const GLOBAL_PAIR_CIRCUIT_THRESHOLD = 15;
const GLOBAL_PAIR_CIRCUIT_LOCK_MS = 60_000;
const VNC_STATIC_SESSION_TTL_MS = 15 * 60_000;

export class BotHostServer {
	readonly #store: BotStore;
	readonly #runtime: BotRuntime;
	readonly #mcpCore: BotMcpServerCore | null;
	readonly #bootId = randomUUID();
	#code: string;
	#codeExpiresAt: number;
	readonly #bootstrapToken: string;
	readonly #pairingAttempts = new PairingRateLimiter();
	#consecutivePairFailures = 0;
	#pairCircuitLockedUntil = 0;
	readonly #eventTickets = new Map<string, { tokenId: string; expiresAt: number }>();
	readonly #eventSockets = new Set<ServerWebSocket<EventSocket>>();
	readonly #vncSockets = new Set<ServerWebSocket<EventSocket>>();
	readonly #companionSockets = new Set<ServerWebSocket<EventSocket>>();
	readonly #consumedVncWsTickets = new Map<string, number>();
	readonly #vncTicketOwners = new Map<string, { tokenId: string; expiresAt: number }>();
	readonly #recentVncAccess = new Map<string, number>();
	readonly #webhookRateWindows = new Map<string, number[]>();
	readonly #waitHookRateWindows = new Map<string, number[]>();
	#unsubscribe: (() => void) | null = null;
	#server: Server<EventSocket> | null = null;

	constructor(store: BotStore, runtime: BotRuntime) {
		this.#store = store;
		this.#runtime = runtime;
		this.#mcpCore =
			typeof runtime.buildMcpHandlers === "function"
				? new BotMcpServerCore({
						store,
						handlers: runtime.buildMcpHandlers(),
						serverName: "omp-bot",
						serverVersion: getBotHostBuildInfo().appVersion,
					})
				: null;
		// Migrate any legacy single static pairing token into api_tokens so already-paired clients survive upgrade.
		const legacyToken = store.getSetting("pairing.token");
		if (legacyToken) {
			store.importLegacyApiToken(legacyToken, "Primary Client");
			this.#bootstrapToken = legacyToken;
		} else {
			const existingActive = store.listApiTokens().some(item => item.revokedAt === null);
			if (!existingActive) {
				const issued = store.issueApiToken("Primary Client");
				this.#bootstrapToken = issued.token;
			} else {
				this.#bootstrapToken = "";
			}
		}
		const initialTtlMs = Math.max(
			60_000,
			Number(process.env.OMP_BOT_INITIAL_PAIRING_TTL_MS ?? 10 * 60_000) || 10 * 60_000,
		);
		const created = store.createPairingCode(initialTtlMs);
		this.#code = created.code;
		this.#codeExpiresAt = created.expiresAt;
	}

	get pairing(): { code: string; expiresAt: number; token: string } {
		return { code: this.#code, expiresAt: this.#codeExpiresAt, token: this.#bootstrapToken };
	}

	#authenticate(request: Request): { id: string; name: string } | null {
		const authHeader = request.headers.get("authorization") ?? "";
		const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
		if (!bearer) return null;
		return this.#store.verifyApiToken(bearer);
	}

	#disconnectTokenSockets(tokenId: string): void {
		// Purge pending tickets minted by the revoked/rotated token so they cannot open new sockets (P0-3).
		for (const [ticket, entry] of this.#eventTickets) {
			if (entry.tokenId === tokenId) this.#eventTickets.delete(ticket);
		}
		for (const [ticket, entry] of this.#vncTicketOwners) {
			if (entry.tokenId === tokenId) {
				this.#vncTicketOwners.delete(ticket);
				this.#consumedVncWsTickets.set(ticket, Date.now() + VNC_STATIC_SESSION_TTL_MS);
				this.#runtime.revokeVncTicket?.(ticket);
			}
		}
		for (const socket of this.#eventSockets) {
			if (socket.data.tokenId === tokenId) {
				try {
					socket.close(4001, "Token revoked");
				} catch {
					// ignore
				}
			}
		}
		for (const socket of this.#vncSockets) {
			if (socket.data.tokenId === tokenId) {
				try {
					socket.close(4001, "Token revoked");
				} catch {
					// ignore
				}
			}
		}
		for (const socket of this.#companionSockets) {
			if (socket.data.tokenId === tokenId) {
				try {
					socket.close(4001, "Token revoked");
				} catch {
					// ignore
				}
			}
		}
	}

	#markRecentVncAccess(botId: string): void {
		const now = Date.now();
		this.#recentVncAccess.set(botId, now + VNC_STATIC_SESSION_TTL_MS);
		if (this.#recentVncAccess.size > 256) {
			for (const [id, exp] of this.#recentVncAccess) {
				if (exp <= now) this.#recentVncAccess.delete(id);
			}
		}
	}

	#hasRecentVncAccess(botId: string): boolean {
		const exp = this.#recentVncAccess.get(botId);
		if (!exp) return false;
		if (exp <= Date.now()) {
			this.#recentVncAccess.delete(botId);
			return false;
		}
		return true;
	}

	#recordVncTicketOwner(ticket: string, tokenId: string): void {
		const now = Date.now();
		if (this.#vncTicketOwners.size >= 128) {
			for (const [key, entry] of this.#vncTicketOwners) {
				if (entry.expiresAt <= now) this.#vncTicketOwners.delete(key);
			}
		}
		this.#vncTicketOwners.set(ticket, { tokenId, expiresAt: now + VNC_STATIC_SESSION_TTL_MS });
	}

	#resolveVncTicket(ticket: string, botId: string, consume: boolean): "control" | "watch" | null {
		if (!ticket) return null;
		const now = Date.now();
		for (const [key, exp] of this.#consumedVncWsTickets) {
			if (exp <= now) this.#consumedVncWsTickets.delete(key);
		}
		// Reject consumed or revoked tickets unconditionally (even on non-consuming vnc.html loads).
		if (this.#consumedVncWsTickets.has(ticket)) return null;
		const controlMatch = this.#runtime.resolveVncTicket(ticket, consume ? { consume: true } : undefined) === botId;
		if (controlMatch) {
			if (consume) this.#consumedVncWsTickets.set(ticket, now + VNC_STATIC_SESSION_TTL_MS);
			return "control";
		}
		const watchMatch =
			typeof this.#runtime.resolveWatchVncTicket === "function" &&
			this.#runtime.resolveWatchVncTicket(ticket, consume ? { consume: true } : undefined) === botId;
		if (watchMatch) {
			if (consume) this.#consumedVncWsTickets.set(ticket, now + VNC_STATIC_SESSION_TTL_MS);
			return "watch";
		}
		return null;
	}

	get bootId(): string {
		return this.#bootId;
	}

	#checkWaitHookRateLimit(key: string, limit: number, now: number): boolean {
		if (this.#waitHookRateWindows.size > 1_000) {
			for (const [k, stamps] of this.#waitHookRateWindows) {
				const live = stamps.filter(ts => now - ts < 60_000);
				if (live.length === 0) this.#waitHookRateWindows.delete(k);
				else this.#waitHookRateWindows.set(k, live);
			}
		}
		const hits = (this.#waitHookRateWindows.get(key) ?? []).filter(ts => now - ts < 60_000);
		if (hits.length >= limit) {
			this.#waitHookRateWindows.set(key, hits);
			return false;
		}
		hits.push(now);
		this.#waitHookRateWindows.set(key, hits);
		return true;
	}

	#runtimeCapabilities(): string[] {
		const hostBackend = this.#runtime.hostBackend ?? "docker";
		const canSelfUpgrade =
			typeof this.#runtime.getHostInfo === "function" ? this.#runtime.getHostInfo().canSelfUpgrade : false;
		return [
			...HOST_CAPABILITIES,
			...(this.#runtime.forkOmpRpcSupported !== false ? ["fork-omp-rpc"] : []),
			...(canSelfUpgrade ? ["host-upgrade"] : []),
			...(hostBackend === "native" ? ["native-host"] : []),
		];
	}

	start(port: number, hostname = "0.0.0.0"): Server<EventSocket> {
		const trustProxy = process.env.OMP_BOT_TRUST_PROXY === "1";
		const server = Bun.serve<EventSocket>({
			port,
			hostname,
			// Disable Bun's 10s default idleTimeout so long-running OAuth (300s), plugin installs (120s), image pulls (450s), and migrations (180s) never reset mid-flight.
			idleTimeout: 0,
			fetch: async (request, server) => {
				const url = new URL(request.url);
				// P0-3: Reject any browser cross-origin (or `Origin: null`) request on `/mcp` and omit
				// `Access-Control-Allow-Origin` on all `/mcp` responses.
				if (url.pathname === "/mcp") {
					if (request.headers.get("origin") !== null) {
						return error("Cross-origin browser requests are not allowed on /mcp.", 403);
					}
					if (request.method !== "POST") {
						return error("Method not allowed.", 405);
					}
					if (!this.#store.getMcpEnabled()) {
						return error("MCP server is disabled on this host.", 503);
					}
					if (!this.#mcpCore) {
						return error("MCP server is unavailable on this host.", 503);
					}
					let body: unknown;
					try {
						body = await readLimitedJson<unknown>(request, MAX_JSON_BODY_BYTES);
					} catch (cause) {
						if (cause instanceof RequestBodyError) return error(cause.message, cause.status);
						return error("Invalid JSON request body.", 400);
					}
					const mcpRes = await this.#mcpCore.handleRequest({
						authorizationHeader: request.headers.get("authorization"),
						body,
					});
					if (mcpRes.body === null) {
						return new Response(null, { status: mcpRes.status });
					}
					return json(mcpRes.body, mcpRes.status);
				}
				const requestHost = trustProxy
					? (request.headers.get("x-forwarded-host") ?? request.headers.get("host"))
					: request.headers.get("host");
				const cors = corsOrigin(request.headers.get("origin"), requestHost);
				if (!cors.allowed) return withCors(error("Origin not allowed.", 403), cors);
				const respond = (response: Response) => withCors(response, cors);
				const upgradeHeaders = corsHeaders(cors);
				if (request.method === "OPTIONS") {
					return respond(
						new Response(null, {
							headers: {
								"access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
								"access-control-allow-headers": "authorization, content-type",
							},
						}),
					);
				}
				if (url.pathname === "/health") {
					const hostBackend = this.#runtime.hostBackend ?? "docker";
					const hostPlatform = this.#runtime.hostPlatform ?? process.platform;
					const buildInfo = getBotHostBuildInfo();
					const upgradeStatus =
						typeof this.#runtime.getUpgradeStatus === "function" ? this.#runtime.getUpgradeStatus() : undefined;
					let pendingAttentionCount: number | undefined;
					try {
						pendingAttentionCount = this.#store.countPendingAttention();
					} catch {
						// Best effort: never fail /health on attention count
					}
					return respond(
						json({
							ok: true,
							safeMode: false,
							bootId: this.#bootId,
							hostVersion: HOST_PROTOCOL_VERSION,
							appVersion: buildInfo.appVersion,
							...(buildInfo.gitCommit ? { gitCommit: buildInfo.gitCommit } : {}),
							hostBackend,
							hostPlatform,
							capabilities: this.#runtimeCapabilities(),
							...(typeof pendingAttentionCount === "number" ? { pendingAttentionCount } : {}),
							...(upgradeStatus ? { upgradeStatus } : {}),
						}),
					);
				}
				const waitHookMatch = /^\/hooks\/wait\/([a-zA-Z0-9_-]{16,128})$/.exec(url.pathname);
				if (waitHookMatch && request.method === "POST") {
					const waitToken = waitHookMatch[1]!;
					const now = Date.now();
					const remoteIp = extractClientIp(request, server, trustProxy);
					if (
						!this.#checkWaitHookRateLimit(`ip:${remoteIp}`, WAIT_WEBHOOK_IP_RATE_LIMIT_PER_MIN, now) ||
						!this.#checkWaitHookRateLimit(`tok:${waitToken}`, WAIT_WEBHOOK_TOKEN_RATE_LIMIT_PER_MIN, now)
					) {
						return respond(error("Wait webhook rate limit exceeded.", 429));
					}
					let rawBody: Uint8Array;
					try {
						rawBody = await readLimitedBody(request, MAX_WAIT_WEBHOOK_BODY_BYTES);
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error("Invalid wait webhook body.", 400));
					}
					let parsedBody: unknown;
					if (rawBody.byteLength > 0) {
						const text = new TextDecoder().decode(rawBody).trim();
						if (text) {
							const ct = (request.headers.get("content-type") ?? "").toLowerCase();
							if (ct.includes("json") || text.startsWith("{") || text.startsWith("[")) {
								try {
									parsedBody = JSON.parse(text) as unknown;
								} catch {
									parsedBody = text;
								}
							} else {
								parsedBody = text;
							}
						}
					}
					const result = await this.#runtime.triggerAgentWaitByToken(waitToken, parsedBody);
					if (!result) {
						return respond(error("Wait token not found or closed.", 404));
					}
					if (result.blocked) {
						const message =
							result.blocked === "stopped"
								? "Target bot is stopped; retry once the bot is running."
								: "A person is currently controlling this bot's computer; retry later.";
						return respond(error(message, 409));
					}
					return respond(json({ ok: true, wait: result.wait, runId: result.runId }, 200));
				}
				const hookMatch = /^\/hooks\/([a-zA-Z0-9_-]{8,80})$/.exec(url.pathname);
				if (hookMatch && request.method === "POST") {
					const webhookId = hookMatch[1]!;
					const stored = this.#store.getWebhook(webhookId);
					if (!stored?.enabled) return respond(error("Webhook not found.", 404));
					let rawBody: Uint8Array;
					try {
						rawBody = await readLimitedBody(request, MAX_WEBHOOK_BODY_BYTES);
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error("Invalid webhook body.", 400));
					}
					const sigHeader =
						request.headers.get("x-signature-256") ??
						request.headers.get("x-hub-signature-256") ??
						request.headers.get("x-omp-signature-256");
					const tsHeader = request.headers.get("x-webhook-timestamp");
					if (!verifyWebhookHmac(stored.secret, rawBody, sigHeader, tsHeader)) {
						return respond(error("Invalid webhook signature.", 401));
					}
					const now = Date.now();
					// Check already-recorded dedup keys (read-only) BEFORE rate-limit counting so retries of
					// already-delivered events return 200 without consuming quota, while 429-rejected bursts
					// are NOT persisted into webhook_deliveries and can be safely retried later.
					const bodyHash = createHash("sha256").update(rawBody).digest("hex");
					const deliveryHeader =
						request.headers.get("x-delivery-id") ??
						request.headers.get("x-github-delivery") ??
						request.headers.get("x-webhook-id") ??
						request.headers.get("idempotency-key");
					const bodyKey = `body:${bodyHash}`;
					const hdrKey = deliveryHeader?.trim() ? `hdr:${deliveryHeader.trim().slice(0, 128)}` : null;
					if (
						this.#store.hasWebhookDelivery(webhookId, bodyKey, now) ||
						(hdrKey && this.#store.hasWebhookDelivery(webhookId, hdrKey, now))
					) {
						return respond(json({ ok: true, deduplicated: true }, 200));
					}
					const windowHits = (this.#webhookRateWindows.get(webhookId) ?? []).filter(ts => now - ts < 60_000);
					if (windowHits.length >= stored.rateLimitPerMin) {
						return respond(error("Webhook rate limit exceeded.", 429));
					}
					const bodyFresh = this.#store.tryRecordWebhookDelivery(webhookId, bodyKey, now);
					const hdrFresh = hdrKey ? this.#store.tryRecordWebhookDelivery(webhookId, hdrKey, now) : true;
					if (!bodyFresh || !hdrFresh) {
						return respond(json({ ok: true, deduplicated: true }, 200));
					}
					windowHits.push(now);
					this.#webhookRateWindows.set(webhookId, windowHits);
					try {
						const payloadText = new TextDecoder().decode(rawBody);
						const run = await this.#runtime.triggerWebhook(stored, payloadText);
						return respond(json({ ok: true, runId: run.id }, 202));
					} catch (cause) {
						// Roll back dedup keys & rate-limit slot if triggerWebhook rejected (e.g. daily cap).
						this.#store.deleteWebhookDelivery(webhookId, bodyKey);
						if (hdrKey) this.#store.deleteWebhookDelivery(webhookId, hdrKey);
						const idx = windowHits.lastIndexOf(now);
						if (idx >= 0) windowHits.splice(idx, 1);
						return respond(error(cause instanceof Error ? cause.message : String(cause), 429));
					}
				}
				if (url.pathname === "/internal/routine-requests" && request.method === "POST") {
					const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
					if (!token || !this.#runtime.hasRoutineToken(token)) return respond(error("Unauthorized.", 401));
					try {
						const body = await readJsonRecord(request);
						if (body.action === "list") {
							const result = this.#runtime.listRoutinesForToken(token);
							return respond(
								json({
									message: JSON.stringify({
										routines: result.routines,
										now: result.now,
										timeZone: result.timeZone,
									}),
								}),
							);
						}
						const proposal = await this.#runtime.proposeRoutine(token, body);
						const targetLabel = proposal.name ?? proposal.routineId ?? "the routine";
						let message: string;
						if (proposal.state === "applied") {
							switch (proposal.action) {
								case "delete":
									message = `Routine "${targetLabel}" was deleted immediately. Tell the person it has been removed (they can undo it from the receipt banner).`;
									break;
								case "pause":
									message = `Routine "${targetLabel}" was paused immediately. Tell the person it is now paused (they can undo it from the receipt banner).`;
									break;
								case "run_now":
									message = `Routine "${targetLabel}" was queued to run now. Tell the person it has been triggered.`;
									break;
								default:
									message = `Routine "${targetLabel}" (${proposal.action}) was applied immediately and is now active. Tell the person it has taken effect (they can undo it from the receipt banner).`;
									break;
							}
						} else {
							message = `A confirmation card is ready for ${targetLabel}. Wait for the person to confirm; do not claim it is applied.`;
						}
						return respond(json({ proposal, message }, 201));
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error(cause instanceof Error ? cause.message : String(cause), 400));
					}
				}
				if (url.pathname === "/api/pair" && request.method === "POST") {
					const now = Date.now();
					if (now < this.#pairCircuitLockedUntil) {
						const retrySec = Math.max(1, Math.ceil((this.#pairCircuitLockedUntil - now) / 1000));
						const response = error("Pairing temporarily locked due to repeated failures.", 429);
						response.headers.set("retry-after", String(retrySec));
						return respond(response);
					}
					const remoteIp = extractClientIp(request, server, trustProxy);
					const attempt = this.#pairingAttempts.check(remoteIp);
					if (!attempt.allowed) {
						const response = error("Too many pairing attempts.", 429);
						response.headers.set("retry-after", String(attempt.retryAfterSeconds));
						return respond(response);
					}
					let body: Record<string, unknown>;
					try {
						body = await readJsonRecord(request);
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error("Invalid pairing code.", 401));
					}
					if (typeof body.code !== "string" || !this.#store.consumePairingCode(body.code, now)) {
						this.#consecutivePairFailures++;
						if (this.#consecutivePairFailures >= GLOBAL_PAIR_CIRCUIT_THRESHOLD) {
							this.#pairCircuitLockedUntil = now + GLOBAL_PAIR_CIRCUIT_LOCK_MS;
							this.#consecutivePairFailures = 0;
						}
						return respond(error("Invalid or expired pairing code.", 401));
					}
					this.#consecutivePairFailures = 0;
					this.#pairCircuitLockedUntil = 0;
					const deviceName =
						typeof body.deviceName === "string" && body.deviceName.trim()
							? body.deviceName.trim()
							: "Desktop Client";
					const issued = this.#store.issueApiToken(deviceName, now);
					return respond(json({ token: issued.token, tokenId: issued.id }));
				}
				if (url.pathname === "/api/companion-bridge" && request.method === "GET") {
					const authHeader = request.headers.get("authorization") ?? "";
					const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
					const queryToken = url.searchParams.get("token")?.trim() ?? "";
					const token = bearer || queryToken;
					const auth = token ? this.#store.verifyApiToken(token) : null;
					if (!auth) return respond(error("Unauthorized.", 401));
					if (!this.#runtime.companionHub) {
						return respond(error("Companion bridge is unavailable.", 501));
					}
					if (
						server.upgrade(request, {
							data: { companion: true, tokenId: auth.id },
							headers: upgradeHeaders,
						})
					)
						return;
					return respond(error("WebSocket upgrade failed.", 500));
				}
				if (url.pathname === "/api/events" && request.method === "GET") {
					const ticket = url.searchParams.get("ticket") ?? "";
					const entry = this.#eventTickets.get(ticket);
					if (!entry || entry.expiresAt <= Date.now()) {
						this.#eventTickets.delete(ticket);
						return respond(error("Unauthorized.", 401));
					}
					this.#eventTickets.delete(ticket);
					const rawAfterSeq = url.searchParams.get("afterSeq");
					const parsedAfterSeq =
						rawAfterSeq !== null && /^\d+$/.test(rawAfterSeq) ? Number.parseInt(rawAfterSeq, 10) : undefined;
					if (
						server.upgrade(request, {
							data: { tokenId: entry.tokenId, afterSeq: parsedAfterSeq },
							headers: upgradeHeaders,
						})
					)
						return;
					return respond(error("WebSocket upgrade failed.", 500));
				}
				const vncSocket = /^\/api\/bots\/([0-9a-f-]{36})\/computer\/vnc\/websockify$/.exec(url.pathname);
				if (vncSocket && request.method === "GET") {
					if (this.#runtime.hostBackend === "native") {
						return respond(error("Container VNC is unavailable in native host mode.", 409));
					}
					const ticket = url.searchParams.get("ticket") ?? "";
					const botId = vncSocket[1]!;
					const ticketMode = this.#resolveVncTicket(ticket, botId, true);
					if (!ticketMode) return respond(error("Unauthorized.", 401));
					const ownerTokenId = this.#vncTicketOwners.get(ticket)?.tokenId;
					this.#vncTicketOwners.delete(ticket);
					this.#markRecentVncAccess(botId);
					if (
						server.upgrade(request, {
							data: {
								botId,
								tokenId: ownerTokenId,
								vnc: true,
								readOnly: ticketMode === "watch",
								rfbFilter: ticketMode === "watch" ? new RfbReadOnlyFilter() : undefined,
							},
							headers: upgradeHeaders,
						})
					)
						return;
					return respond(error("WebSocket upgrade failed.", 500));
				}
				const vncTicket = /^\/api\/bots\/([0-9a-f-]{36})\/computer\/vnc\/ticket$/.exec(url.pathname);
				if (vncTicket && request.method === "POST") {
					const auth = this.#authenticate(request);
					if (!auth) return respond(error("Unauthorized.", 401));
					if (this.#runtime.hostBackend === "native") {
						return respond(error("Container VNC is unavailable in native host mode.", 409));
					}
					const botId = vncTicket[1]!;
					if (!this.#store.getBot(botId)) return respond(error("Bot not found.", 404));
					const computer = await this.#runtime.getComputer(botId);
					if (computer.profile === "headless") {
						return respond(error("Desktop view is unavailable in headless container mode.", 409));
					}
					let body: Record<string, unknown>;
					try {
						body = await readOptionalJsonRecord(request);
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error("Invalid VNC ticket payload.", 400));
					}
					const watch = body.mode === "watch";
					if (watch && typeof this.#runtime.issueWatchVncTicket === "function") {
						const ticket = this.#runtime.issueWatchVncTicket(botId);
						this.#recordVncTicketOwner(ticket, auth.id);
						this.#markRecentVncAccess(botId);
						return respond(json({ ticket, mode: "watch" }));
					}
					if (!computer.takeover) return respond(error("Take control before opening the bot desktop.", 409));
					const ticket = this.#runtime.issueVncTicket(botId);
					this.#recordVncTicketOwner(ticket, auth.id);
					this.#markRecentVncAccess(botId);
					return respond(json({ ticket, mode: "control" }));
				}
				const vncPage = /^\/api\/bots\/([0-9a-f-]{36})\/computer\/vnc\/(.*)$/.exec(url.pathname);
				if (vncPage && (request.method === "GET" || request.method === "HEAD")) {
					if (this.#runtime.hostBackend === "native") {
						return respond(error("Container VNC is unavailable in native host mode.", 409));
					}
					const botId = vncPage[1]!;
					const rawPath = vncPage[2] ?? "";
					let decodedPath: string;
					try {
						decodedPath = decodeURIComponent(rawPath);
					} catch {
						return respond(error("Invalid VNC path.", 400));
					}
					if (
						decodedPath.includes("..") ||
						decodedPath.includes("\\") ||
						decodedPath.includes("\0") ||
						decodedPath.includes("%") ||
						rawPath.includes("..") ||
						rawPath.includes("\\")
					) {
						return respond(error("Invalid VNC path.", 400));
					}
					if (!this.#store.getBot(botId)) return respond(error("Bot not found.", 404));
					const isPage = decodedPath === "" || decodedPath === "vnc.html";
					const isStatic = VNC_STATIC_PATH.test(decodedPath);
					if (!isPage && !isStatic) return respond(error("Not found.", 404));
					let watchTicket = false;
					if (isPage) {
						const ticket = url.searchParams.get("ticket") ?? "";
						const ticketMode = this.#resolveVncTicket(ticket, botId, false);
						if (!ticketMode) return respond(error("Unauthorized.", 401));
						watchTicket = ticketMode === "watch";
						this.#markRecentVncAccess(botId);
					}
					// Static noVNC subresources NEVER trigger an unauthenticated docker inspect via supervisor.
					const computer = isPage ? await this.#runtime.getComputer(botId) : this.#store.getComputer(botId);
					if (computer.profile === "headless") {
						return respond(error("Desktop view is unavailable in headless container mode.", 409));
					}
					if (!isPage && !computer.takeover && !this.#hasRecentVncAccess(botId)) {
						return respond(error("Unauthorized.", 401));
					}
					if (isPage && !watchTicket && !computer.takeover) {
						return respond(error("Bot computer is not ready.", 503));
					}
					try {
						if (typeof this.#runtime.fetchVncAsset === "function") {
							const asset = await this.#runtime.fetchVncAsset(botId, decodedPath || "vnc.html");
							return respond(new Response(asset.body, { status: asset.status, headers: asset.headers }));
						}
						if (!computer.ip) return respond(error("Bot computer is not ready.", 503));
						const upstream = await fetch(`http://${computer.ip}:6080/${decodedPath}`, {
							signal: AbortSignal.timeout(15_000),
						});
						return respond(new Response(upstream.body, { status: upstream.status, headers: upstream.headers }));
					} catch {
						return respond(error("Bot desktop is temporarily unavailable.", 503));
					}
				}
				if (url.pathname.startsWith("/api/")) {
					const auth = this.#authenticate(request);
					if (!auth) return respond(error("Unauthorized.", 401));
					return respond(await this.#api(request, url, auth.id));
				}
				return respond(error("Not found.", 404));
			},
			websocket: {
				// Tolerate brief Tailscale/Wi-Fi/NAT stalls while keeping protocol pings active.
				idleTimeout: 180,
				sendPings: true,
				maxPayloadLength: 16 * 1024 * 1024,
				open: socket => {
					if (socket.data.companion) {
						this.#companionSockets.add(socket);
						this.#runtime.companionHub?.attachSocket(socket);
						return;
					}
					if (socket.data.botId) {
						this.#vncSockets.add(socket);
						void this.#openVnc(socket);
						return;
					}
					socket.data.lastActivityAt = Date.now();
					this.#eventSockets.add(socket);
					if (socket.data.afterSeq !== undefined) {
						const replay = this.#runtime.events.replaySince(socket.data.afterSeq);
						if (replay.truncated) {
							try {
								socket.send(JSON.stringify({ type: "resync_required", latestSeq: replay.latestSeq }));
							} catch {
								// ignore
							}
						} else {
							let replayIncomplete = false;
							for (const entry of replay.events) {
								try {
									const buffered =
										typeof socket.getBufferedAmount === "function" ? socket.getBufferedAmount() : 0;
									if (buffered > WS_BACKPRESSURE_CLOSE_BYTES / 2) {
										replayIncomplete = true;
										break;
									}
									socket.send(JSON.stringify({ ...entry.event, seq: entry.seq }));
								} catch {
									replayIncomplete = true;
									break;
								}
							}
							if (replayIncomplete) {
								try {
									socket.send(JSON.stringify({ type: "resync_required", latestSeq: replay.latestSeq }));
								} catch {
									// ignore
								}
							}
						}
					}
					const pingTimer = setInterval(() => {
						try {
							socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
						} catch {
							// socket closing
						}
					}, EVENT_SOCKET_PING_INTERVAL_MS);
					pingTimer.unref?.();
					socket.data.pingTimer = pingTimer;
				},
				close: socket => {
					if (socket.data.companion) {
						this.#companionSockets.delete(socket);
						this.#runtime.companionHub?.handleClose(socket);
						return;
					}
					this.#eventSockets.delete(socket);
					this.#vncSockets.delete(socket);
					if (socket.data.pingTimer) {
						clearInterval(socket.data.pingTimer);
						socket.data.pingTimer = undefined;
					}
					socket.data.remote?.close();
				},
				message: (socket, message) => {
					if (socket.data.companion) {
						void this.#runtime.companionHub?.handleMessage(socket, message);
						return;
					}
					if (!socket.data.botId && !socket.data.vnc) {
						// Event socket bidirectional heartbeat: reply pong to client pings and track liveness.
						if (typeof message === "string" && message.length <= 512) {
							try {
								const parsed = JSON.parse(message) as { type?: unknown; ts?: unknown };
								if (parsed && typeof parsed === "object") {
									socket.data.lastActivityAt = Date.now();
									if (parsed.type === "ping") {
										const ts =
											typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : Date.now();
										socket.send(JSON.stringify({ type: "pong", ts, serverTs: Date.now() }));
									}
								}
							} catch {
								// ignore malformed heartbeat frame
							}
						}
						return;
					}
					let outbound: string | Buffer | Uint8Array = message;
					if (socket.data.readOnly) {
						const filter = socket.data.rfbFilter ?? new RfbReadOnlyFilter();
						socket.data.rfbFilter = filter;
						const bytes =
							typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
						const decision = filter.filterClientFrame(bytes);
						if (decision.action === "close") {
							try {
								socket.close(1008, decision.reason);
							} catch {
								// ignore
							}
							socket.data.remote?.close();
							return;
						}
						if (decision.payload.byteLength === 0) return;
						outbound = decision.payload;
					}
					const remote = socket.data.remote;
					if (remote && remote.readyState === WebSocket.OPEN) {
						remote.send(outbound);
					} else if (socket.data.botId) {
						socket.data.pendingRemote = socket.data.pendingRemote ?? [];
						if (socket.data.pendingRemote.length < 128) socket.data.pendingRemote.push(outbound);
					}
				},
			},
		});
		this.#server = server;
		this.#unsubscribe = this.#runtime.events.subscribeWithSeq(({ seq, event }) => {
			if (event.type === "computer.updated" && !event.computer.takeover) {
				for (const socket of this.#vncSockets) {
					if (socket.data.botId === event.computer.botId && !socket.data.readOnly) socket.close();
				}
			}
			if (this.#eventSockets.size === 0) return;
			const isDelta = event.type === "message.delta" || event.type === "group.delta";
			const isReplaceDelta = isDelta && event.replace === true;
			const isProtectedControlEvent = event.type === "group.session.updated";
			const serialized = JSON.stringify({ ...event, seq });
			for (const socket of this.#eventSockets) {
				try {
					const buffered = typeof socket.getBufferedAmount === "function" ? socket.getBufferedAmount() : 0;
					if (buffered > WS_BACKPRESSURE_CLOSE_BYTES) {
						socket.close(1008, "Slow consumer backpressure limit exceeded");
						continue;
					}
					if (
						!isProtectedControlEvent &&
						isDelta &&
						!isReplaceDelta &&
						buffered > WS_BACKPRESSURE_DROP_DELTA_BYTES
					) {
						continue;
					}
					socket.send(serialized);
				} catch {
					// socket closing
				}
			}
		});
		return server;
	}

	stop(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		for (const socket of this.#eventSockets) {
			if (socket.data.pingTimer) {
				clearInterval(socket.data.pingTimer);
				socket.data.pingTimer = undefined;
			}
		}
		for (const socket of this.#vncSockets) {
			try {
				socket.data.remote?.close();
			} catch {
				// ignore
			}
		}
		for (const socket of this.#companionSockets) {
			try {
				socket.close(1001, "Server stopping");
			} catch {
				// ignore
			}
		}
		this.#server?.stop(true);
		this.#server = null;
		this.#eventTickets.clear();
		this.#eventSockets.clear();
		this.#vncSockets.clear();
		this.#companionSockets.clear();
		this.#vncTicketOwners.clear();
		this.#consumedVncWsTickets.clear();
		this.#recentVncAccess.clear();
	}

	async #openVnc(socket: ServerWebSocket<EventSocket>): Promise<void> {
		try {
			const botId = socket.data.botId ?? "";
			const computer = await this.#runtime.getComputer(botId);
			if (!this.#vncSockets.has(socket) || socket.readyState !== 1) return;
			if (!socket.data.readOnly && !computer.takeover) {
				throw new Error("Bot computer is not under user control.");
			}
			let remote: WebSocket;
			if (typeof this.#runtime.openVncSocket === "function") {
				remote = this.#runtime.openVncSocket(botId);
			} else {
				if (!computer.ip) throw new Error("Bot computer is not ready.");
				remote = new WebSocket(`ws://${computer.ip}:6080/websockify`);
				remote.binaryType = "arraybuffer";
			}
			socket.data.remote = remote;
			remote.addEventListener("open", () => {
				if (!this.#vncSockets.has(socket) || socket.readyState !== 1) {
					remote.close();
					return;
				}
				for (const queued of socket.data.pendingRemote?.splice(0) ?? []) {
					remote.send(queued);
				}
			});
			remote.addEventListener("message", event => {
				if (socket.data.rfbFilter && event.data instanceof ArrayBuffer) {
					socket.data.rfbFilter.onServerBytes(new Uint8Array(event.data));
				} else if (socket.data.rfbFilter && ArrayBuffer.isView(event.data)) {
					socket.data.rfbFilter.onServerBytes(
						new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength),
					);
				}
				if (socket.readyState === 1) socket.send(event.data);
			});
			remote.addEventListener("close", () => {
				if (socket.readyState === 1) socket.close();
			});
			remote.addEventListener("error", () => {
				if (socket.readyState === 1) socket.close();
			});
		} catch {
			if (socket.readyState === 1) socket.close();
		}
	}

	async #api(request: Request, url: URL, currentTokenId: string): Promise<Response> {
		try {
			const parts = url.pathname.split("/").filter(Boolean);
			const route = parts.slice(1);
			if (route.length === 1 && route[0] === "events" && request.method === "POST") {
				const now = Date.now();
				if (this.#eventTickets.size >= 128) {
					for (const [key, entry] of this.#eventTickets) {
						if (entry.expiresAt <= now) this.#eventTickets.delete(key);
					}
				}
				const ticket = randomBytes(32).toString("base64url");
				this.#eventTickets.set(ticket, { tokenId: currentTokenId, expiresAt: now + 30_000 });
				setTimeout(() => this.#eventTickets.delete(ticket), 30_000).unref();
				return json({ ticket });
			}
			if (route.length === 1 && route[0] === "pairing" && request.method === "GET") {
				if (Date.now() >= this.#codeExpiresAt) {
					const created = this.#store.createPairingCode(10 * 60_000);
					this.#code = created.code;
					this.#codeExpiresAt = created.expiresAt;
				}
				return json({ pairingCode: this.#code, expiresAt: this.#codeExpiresAt }, 200);
			}
			if (route.length === 2 && route[0] === "pairing" && route[1] === "codes" && request.method === "POST") {
				const created = this.#store.createPairingCode(10 * 60_000);
				this.#code = created.code;
				this.#codeExpiresAt = created.expiresAt;
				return json({ pairingCode: created.code, expiresAt: created.expiresAt }, 201);
			}
			if (route[0] === "tokens") {
				if (route.length === 1 && request.method === "GET") {
					return json({ tokens: this.#store.listApiTokens(), currentTokenId });
				}
				if (route.length === 3 && route[2] === "rotate" && request.method === "POST") {
					const rotated = this.#store.rotateApiToken(route[1]!);
					if (!rotated) return error("Token not found or already revoked.", 404);
					this.#disconnectTokenSockets(route[1]!);
					return json(rotated);
				}
				if (route.length === 2 && request.method === "DELETE") {
					const revoked = this.#store.revokeApiToken(route[1]!);
					if (!revoked) return error("Token not found or already revoked.", 404);
					this.#disconnectTokenSockets(route[1]!);
					return json({ ok: true });
				}
			}
			if (route.length === 1 && route[0] === "bootstrap" && request.method === "GET") {
				const bots = this.#store.listBots();
				const computers: Record<string, BotComputer> = {};
				for (const bot of bots) {
					const stored = this.#store.getComputer(bot.id);
					const nativeWorkDir =
						this.#runtime.hostBackend === "native" ? this.#runtime.workspaceDirFor?.(bot.id) : undefined;
					computers[bot.id] = nativeWorkDir ? { ...stored, workDir: nativeWorkDir } : stored;
				}
				return json({
					bots,
					routines: this.#store.listRoutines(),
					routineProposals: this.#store.listRoutineProposals(),
					runs: this.#store.listRuns(undefined, 250),
					approvals: this.#store.listApprovals(),
					audit: this.#store.listAudit(),
					groups: this.#store.listGroups(),
					groupMessages: this.#store.listGroupMessages(),
					groupSessions:
						typeof this.#runtime.listGroupSessions === "function"
							? this.#runtime.listGroupSessions({ limit: 60 })
							: this.#store.listGroupSessions({ limit: 60 }),
					toolSteps: this.#store.listToolSteps(),
					delegations: this.#store.listDelegations(250),
					computers,
					targetSummaries: this.#store.listTargetSummaries(),
					workspaceSettings: this.#store.getWorkspaceSettings(),
					latestSeq: this.#runtime.events.latestSeq,
					dailyRoutineRunsByBot: this.#store.getDailyRoutineCountsByBot(Date.now() - 24 * 60 * 60_000),
					dailyCostByBot: this.#store.getDailyCostByBot(startOfTodayMs()),
					briefings: this.#store.listBriefings({ limit: 100 }),
					openLoops: this.#store.listOpenLoops({ limit: 100 }),
					deferredApprovals: this.#store.listDeferredApprovals({ limit: 100 }),
					humanRequests:
						typeof this.#runtime.listHumanRequests === "function"
							? this.#runtime.listHumanRequests({ limit: 100 })
							: this.#store.listHumanRequests({ limit: 100 }),
					companionNodes:
						typeof this.#runtime.listCompanionNodes === "function" ? this.#runtime.listCompanionNodes() : [],
					...(typeof this.#runtime.getActiveCompanionCalls === "function"
						? { activeCompanionCalls: this.#runtime.getActiveCompanionCalls() }
						: {}),
					executiveSettings: this.#store.getExecutiveSettings(),
					...(typeof this.#runtime.getContextUsageMap === "function"
						? { contextUsageByBot: this.#runtime.getContextUsageMap() }
						: {}),
					threads: this.#store.listThreads(),
					agentWaits: this.#store.listAgentWaits({ includeClosed: false, limit: 100 }),
					hostVersion: HOST_PROTOCOL_VERSION,
					appVersion: getBotHostBuildInfo().appVersion,
					...(getBotHostBuildInfo().gitCommit ? { gitCommit: getBotHostBuildInfo().gitCommit } : {}),
					hostBackend: this.#runtime.hostBackend ?? "docker",
					hostPlatform: this.#runtime.hostPlatform ?? process.platform,
					capabilities: this.#runtimeCapabilities(),
				});
			}
			if (route[0] === "host" && route.length === 2) {
				if (route[1] === "info" && request.method === "GET") {
					return json({ safeMode: false, ...this.#runtime.getHostInfo(), bootId: this.#bootId });
				}
				if (route[1] === "upgrade" && request.method === "POST") {
					const res = await this.#runtime.triggerHostUpgrade(currentTokenId);
					return json(res, res.status === "unsupported" ? 501 : 200);
				}
			}
			if (route[0] === "migration" && route[1] === "import" && route.length === 2 && request.method === "POST") {
				const rawBytes = await readLimitedBody(request, MAX_MIGRATION_BODY_BYTES);
				let payload: unknown;
				try {
					payload = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
				} catch {
					return error("Invalid migration JSON payload.", 400);
				}
				if (!isPlainRecord(payload) || !isPlainRecord(payload.bundle)) {
					return error("Migration payload must include a bundle object.", 400);
				}
				const options = isPlainRecord(payload.options) ? (payload.options as BotMigrationImportOptions) : undefined;
				const result = await this.#runtime.importMigrationBundle(
					payload.bundle as unknown as BotMigrationBundle,
					options,
					currentTokenId,
				);
				return json(result, 200);
			}
			if (route.length === 1 && route[0] === "read" && request.method === "POST") {
				const body = await readLimitedJson<Record<string, unknown>>(request);
				if (
					!isPlainRecord(body) ||
					typeof body.targetKey !== "string" ||
					!/^(?:bot|group):[\w-]+$/.test(body.targetKey.trim())
				) {
					return error("Valid targetKey is required.", 400);
				}
				const readAt = typeof body.readAt === "number" && Number.isFinite(body.readAt) ? body.readAt : undefined;
				this.#runtime.markRead(body.targetKey, readAt);
				return json({ ok: true });
			}
			if (route.length === 1 && route[0] === "workspace-settings") {
				if (request.method === "GET") return json({ settings: this.#store.getWorkspaceSettings() });
				if (request.method === "PATCH") {
					const body = await readLimitedJson<Record<string, unknown>>(request);
					if (!isPlainRecord(body)) return error("Invalid settings payload.", 400);
					const nextPolicy = body.defaultApprovalMode;
					if (
						nextPolicy !== undefined &&
						(typeof nextPolicy !== "string" ||
							!ALLOWED_GLOBAL_APPROVAL_POLICIES.has(nextPolicy as BotGlobalApprovalPolicy))
					) {
						return error("Invalid defaultApprovalMode.", 400);
					}
					const nextSuggestions = body.promptSuggestionsEnabled;
					if (nextSuggestions !== undefined && typeof nextSuggestions !== "boolean") {
						return error("Invalid promptSuggestionsEnabled.", 400);
					}
					const settings = this.#runtime.updateWorkspaceSettings({
						...(nextPolicy !== undefined ? { defaultApprovalMode: nextPolicy as BotGlobalApprovalPolicy } : {}),
						...(nextSuggestions !== undefined ? { promptSuggestionsEnabled: nextSuggestions } : {}),
					});
					return json({ settings });
				}
			}
			if (route.length === 1 && route[0] === "bots") {
				if (request.method === "GET") return json({ bots: this.#store.listBots() });
				if (request.method === "POST") {
					const raw = await readLimitedJson<unknown>(request);
					const input = parseCreateBotInput(raw);
					return json({ bot: await this.#runtime.createBot(input) }, 201);
				}
			}
			if (route[0] === "bots" && route[1]) {
				const botId = route[1];
				const bot = this.#store.getBot(botId);
				if (!bot) return error("Bot not found.", 404);
				if (route.length === 2) {
					if (request.method === "GET") return json({ bot, computer: await this.#runtime.getComputer(botId) });
					if (request.method === "PATCH") {
						const raw = await readLimitedJson<unknown>(request);
						const patch = parseUpdateBotInput(raw);
						const updated = await this.#runtime.updateBot(botId, patch);
						return updated ? json({ bot: updated }) : error("Bot not found.", 404);
					}
					if (request.method === "DELETE") {
						await this.#runtime.deleteBot(botId);
						return json({ ok: true });
					}
				}
				if (route.length === 3 && route[2] === "reset-session" && request.method === "POST") {
					await this.#runtime.resetSession(botId);
					return json({ ok: true });
				}
				if (route.length === 3 && route[2] === "compact" && request.method === "POST") {
					const body = await readJsonRecord(request);
					const customInstructions =
						typeof body.customInstructions === "string" ? body.customInstructions : undefined;
					if (typeof this.#runtime.compactBotContext !== "function") {
						return error("Context compaction is unsupported on this host.", 501);
					}
					const usage = await this.#runtime.compactBotContext(botId, customInstructions);
					return json({ ok: true, usage });
				}
				if (route.length === 3 && route[2] === "steer" && request.method === "POST") {
					const body = await readJsonRecord(request);
					const message = validateOptionalString(body, "message") ?? "";
					const queuedRunId = validateOptionalNullableString(body, "queuedRunId")?.trim() || undefined;
					const threadId = validateOptionalNullableString(body, "threadId");
					if (!message.trim() && !queuedRunId) {
						return error("message or queuedRunId is required.", 400);
					}
					if (typeof this.#runtime.steerActiveRun !== "function") {
						return error("Run steering is unsupported on this host.", 501);
					}
					try {
						const result = await this.#runtime.steerActiveRun(botId, message, {
							...(queuedRunId ? { queuedRunId } : {}),
							...(threadId !== undefined ? { threadId } : {}),
						});
						return json(result, 200);
					} catch (cause) {
						return this.#queueControlErrorResponse(cause);
					}
				}
				if (route.length === 4 && route[2] === "queue" && route[3] === "reorder" && request.method === "POST") {
					const body = await readJsonRecord(request);
					if (!Array.isArray(body.runIds) || !body.runIds.every(item => typeof item === "string")) {
						return error("runIds must be an array of strings.", 400);
					}
					const threadId = validateOptionalNullableString(body, "threadId");
					if (typeof this.#runtime.reorderQueuedRuns !== "function") {
						return error("Queue reordering is unsupported on this host.", 501);
					}
					try {
						const result = this.#runtime.reorderQueuedRuns(botId, body.runIds, threadId);
						return json(result, 200);
					} catch (cause) {
						return this.#queueControlErrorResponse(cause);
					}
				}
				if (route[2] === "aside") {
					if (route.length === 3 && request.method === "POST") {
						const body = await readJsonRecord(request);
						const question = typeof body.question === "string" ? body.question : "";
						if (!question.trim()) return error("Question is required.", 400);
						const threadId =
							typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : null;
						if (typeof this.#runtime.askBotAside !== "function") {
							return error("Side questions are unsupported on this host.", 501);
						}
						const aside = await this.#runtime.askBotAside(botId, question, threadId);
						return json({ ok: true, aside }, 201);
					}
					if (route.length === 4 && route[3] === "cancel" && request.method === "POST") {
						const body = await readOptionalJsonRecord(request);
						const asideId = typeof body.asideId === "string" ? body.asideId : undefined;
						this.#runtime.cancelBotAside?.(botId, asideId);
						return json({ ok: true });
					}
				}
				if (route.length === 3 && route[2] === "threads") {
					if (request.method === "GET") {
						const includeArchived = url.searchParams.get("archived") === "1";
						return json({ threads: this.#store.listThreads(botId, includeArchived) });
					}
					if (request.method === "POST") {
						const body = await readJsonRecord(request);
						const branchMessageId = typeof body.branchMessageId === "string" ? body.branchMessageId.trim() : "";
						if (!branchMessageId) return error("branchMessageId is required.", 400);
						const title = typeof body.title === "string" ? body.title : undefined;
						const created = this.#runtime.createBranchThread(botId, branchMessageId, title);
						return json(created, 201);
					}
				}
				if (route.length === 3 && route[2] === "trigger-track" && request.method === "POST") {
					const body = await readJsonRecord(request);
					const track = typeof body.track === "string" ? body.track.trim() : "";
					if (!ALLOWED_BACKGROUND_TRACKS.has(track as Exclude<BotRoutineTrack, "custom">)) {
						return error("track must be heartbeat, sleep_dream, proactive_exec, or weekly_evolution.", 400);
					}
					const run = await this.#runtime.triggerBackgroundTrack(
						botId,
						track as Exclude<BotRoutineTrack, "custom">,
					);
					return json({ ok: true, runId: run.id, run }, 201);
				}
				if (route.length === 3 && route[2] === "logs" && request.method === "GET") {
					const rawLimit = Number(url.searchParams.get("limit") ?? 200);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 200;
					return json({ logs: this.#store.listLogs(botId, limit) });
				}
				if (route.length === 3 && route[2] === "skills" && request.method === "GET") {
					return json({ skills: await this.#runtime.listSkills(botId) });
				}
				if (route[2] === "connectors") {
					if (route.length === 3 && request.method === "GET") {
						const q = url.searchParams.get("q") ?? "";
						const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
						const bootIfNeeded =
							url.searchParams.get("bootIfNeeded") === "1" || url.searchParams.get("bootIfNeeded") === "true";
						const allowSeed =
							url.searchParams.get("allowSeed") === "1" || url.searchParams.get("allowSeed") === "true";
						const rawLimit = url.searchParams.get("limit");
						const parsedLimit = rawLimit !== null ? Number(rawLimit) : Number.NaN;
						const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.round(parsedLimit) : undefined;
						return json(
							await this.#runtime.searchConnectors(botId, q, {
								refresh,
								bootIfNeeded,
								allowSeed,
								...(limit !== undefined ? { limit } : {}),
							}),
						);
					}
					if (route.length === 4 && route[3] === "action" && request.method === "POST") {
						const body = await readJsonRecord(request);
						return json(
							await this.#runtime.runConnectorAction(botId, body as unknown as BotConnectorActionInput),
						);
					}
					if (route.length === 5 && route[3] === "oauth" && route[4] === "submit" && request.method === "POST") {
						const body = await readJsonRecord(request);
						const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
						const code = typeof body.code === "string" ? body.code : "";
						if (!requestId) return error("requestId is required.", 400);
						if (!code.trim()) return error("code is required.", 400);
						const result = this.#runtime.submitConnectorOAuth(botId, requestId, code);
						return result.ok ? json(result) : error(result.error ?? "Pending OAuth request not found.", 404);
					}
					if (route.length === 5 && route[3] === "oauth" && route[4] === "cancel" && request.method === "POST") {
						const body = await readOptionalJsonRecord(request);
						const connectorId = typeof body.connectorId === "string" ? body.connectorId.trim() : undefined;
						const requestId = typeof body.requestId === "string" ? body.requestId.trim() : undefined;
						return json(await this.#runtime.cancelConnectorOAuth(botId, connectorId, requestId));
					}
				}
				if (route.length === 3 && route[2] === "webhooks") {
					if (request.method === "GET") {
						return json({ webhooks: this.#store.listWebhooks(botId) });
					}
					if (request.method === "POST") {
						const body = await readJsonRecord(request);
						const name = typeof body.name === "string" ? body.name.trim() : "";
						if (!name) return error("Webhook name is required.", 400);
						if (
							body.rateLimitPerMin !== undefined &&
							(typeof body.rateLimitPerMin !== "number" ||
								!Number.isFinite(body.rateLimitPerMin) ||
								body.rateLimitPerMin < 1)
						) {
							return error("rateLimitPerMin must be a positive number.", 400);
						}
						const created = this.#store.createWebhook({
							botId,
							name,
							promptTemplate: typeof body.promptTemplate === "string" ? body.promptTemplate : undefined,
							enabled: typeof body.enabled === "boolean" ? body.enabled : true,
							rateLimitPerMin: typeof body.rateLimitPerMin === "number" ? body.rateLimitPerMin : undefined,
						});
						this.#audit(botId, "webhook.create", created.webhook.name);
						return json(created, 201);
					}
				}
				if (route[2] === "messages") {
					if (route.length === 5 && route[4] === "view-card" && request.method === "PATCH") {
						const body = await readJsonRecord(request);
						const answer = typeof body.answer === "string" ? body.answer : "";
						const result = this.#runtime.answerViewCard("bot", route[3]!, answer, body.dismissed === true, botId);
						return result.ok ? json(result) : error("Message or view card not found.", 404);
					}
					if (route.length === 3 && request.method === "GET") {
						const rawLimit = Number(url.searchParams.get("limit") ?? 200);
						const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.round(rawLimit))) : 200;
						const rawBefore = url.searchParams.get("before");
						const parsedBefore = rawBefore !== null ? Number(rawBefore) : Number.NaN;
						const beforeCreatedAt = Number.isFinite(parsedBefore) && parsedBefore > 0 ? parsedBefore : undefined;
						const rawAfter = url.searchParams.get("after");
						const parsedAfter = rawAfter !== null ? Number(rawAfter) : Number.NaN;
						const afterCreatedAt = Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : undefined;
						const threadId = url.searchParams.get("threadId")?.trim() || null;
						return json({
							messages: this.#store.listMessages(botId, limit, beforeCreatedAt, threadId, afterCreatedAt),
						});
					}
					if (route.length === 3 && request.method === "POST") {
						const body = await readJsonRecord(request, MAX_MESSAGE_JSON_BODY_BYTES);
						const content = typeof body.content === "string" ? body.content : "";
						const attachments = validateAttachmentsArray(body.attachments);
						const clientMessageId =
							typeof body.clientMessageId === "string" && body.clientMessageId.trim()
								? body.clientMessageId.trim().slice(0, 128)
								: undefined;
						const threadId =
							typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : null;
						if (!content.trim() && (!attachments || attachments.length === 0)) {
							return error("Message or attachment is required.");
						}
						return json(
							{
								run: await this.#runtime.sendMessage(
									botId,
									content,
									attachments as Parameters<BotRuntime["sendMessage"]>[2],
									clientMessageId,
									threadId,
								),
							},
							201,
						);
					}
				}
				if (route.length === 3 && route[2] === "routines") {
					if (request.method === "GET") return json({ routines: this.#store.listRoutines(botId) });
					if (request.method === "POST") {
						const body = await readJsonRecord(request);
						if (
							typeof body.name !== "string" ||
							!body.name.trim() ||
							typeof body.prompt !== "string" ||
							!body.prompt.trim() ||
							!body.schedule
						) {
							return error("Routine name, prompt, and schedule are required.");
						}
						if (body.mode !== undefined && body.mode !== "full" && body.mode !== "heartbeat") {
							return error("Invalid routine mode.", 400);
						}
						if (
							body.misfirePolicy !== undefined &&
							body.misfirePolicy !== "skip" &&
							body.misfirePolicy !== "fire_once"
						) {
							return error("Invalid misfirePolicy.", 400);
						}
						const enabled = body.enabled !== false;
						const check = validateRoutineSchedule(body.schedule, Date.now(), enabled);
						if (!check.ok) return error(check.error, 400);
						let precheckArgv: string[] | null | undefined;
						if (body.precheckArgv !== undefined) {
							if (body.precheckArgv === null) {
								precheckArgv = null;
							} else {
								const validArgv = validatePrecheckArgv(body.precheckArgv);
								if (!validArgv) {
									return error(
										"precheckArgv must be a non-empty array of 1..64 strings without NUL bytes.",
										400,
									);
								}
								precheckArgv = validArgv;
							}
						}
						const routineInput: CreateRoutineInput = {
							botId,
							name: body.name.trim(),
							prompt: body.prompt.trim(),
							schedule: check.schedule,
							enabled,
							...(body.mode === "full" || body.mode === "heartbeat" ? { mode: body.mode } : {}),
							...(typeof body.model === "string" || body.model === null ? { model: body.model } : {}),
							...(typeof body.precheckCommand === "string" || body.precheckCommand === null
								? { precheckCommand: body.precheckCommand }
								: {}),
							...(precheckArgv !== undefined ? { precheckArgv } : {}),
							...(typeof body.gateModel === "string" || body.gateModel === null
								? { gateModel: body.gateModel }
								: {}),
							...(typeof body.suppressNoop === "boolean" ? { suppressNoop: body.suppressNoop } : {}),
							...(body.misfirePolicy === "skip" || body.misfirePolicy === "fire_once"
								? { misfirePolicy: body.misfirePolicy }
								: {}),
							...(typeof body.track === "string" && ALLOWED_ROUTINE_TRACKS.has(body.track as BotRoutineTrack)
								? { track: body.track as BotRoutineTrack }
								: {}),
							...(typeof body.ownerBotId === "string" && body.ownerBotId.trim()
								? { ownerBotId: body.ownerBotId.trim() }
								: {}),
							...(typeof body.targetGroupId === "string"
								? { targetGroupId: body.targetGroupId.trim() || null }
								: body.targetGroupId === null
									? { targetGroupId: null }
									: {}),
						};
						const routine = this.#store.createRoutine(routineInput, check.nextRunAt);
						this.#runtime.events.emit({ type: "routine.updated", routine });
						this.#audit(routine.botId, "routine.create", routine.name);
						return json({ routine }, 201);
					}
				}
				if (route[2] === "files") {
					if (route.length === 4 && route[3] === "list" && request.method === "GET") {
						const dir = url.searchParams.get("path") ?? "";
						return json({ entries: await this.#runtime.listFiles(botId, dir) });
					}
					if (route.length === 3) {
						const path = url.searchParams.get("path") ?? "";
						if (!path) return error("File path is required.");
						if (request.method === "GET") {
							const bytes = await this.#runtime.readFile(botId, path);
							return new Response(new Blob([Uint8Array.from(bytes)]), {
								headers: { "content-type": "application/octet-stream" },
							});
						}
						if (request.method === "POST") {
							const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
							await this.#runtime.writeFile(botId, path, body);
							return json({ ok: true });
						}
					}
				}
				if (route.length === 3 && route[2] === "terminal" && request.method === "POST") {
					const body = await readJsonRecord(request);
					if (typeof body.command !== "string" || !body.command.trim()) return error("Command is required.");
					return json(await this.#runtime.runTerminal(botId, body.command));
				}
				if (route.length === 3 && route[2] === "clipboard") {
					if (request.method === "GET") return json({ text: await this.#runtime.readClipboard(botId) });
					if (request.method === "POST") {
						const body = await readJsonRecord(request);
						if (typeof body.text !== "string") return error("Clipboard text is required.");
						await this.#runtime.writeClipboard(botId, body.text);
						return json({ ok: true });
					}
				}
				if (route[2] === "computer") {
					if (route.length === 3 && request.method === "GET") {
						return json({ computer: await this.#runtime.getComputer(botId) });
					}
					if (route.length === 4 && route[3] === "stats" && request.method === "GET") {
						return json({ stats: await this.#runtime.getContainerStats(botId) });
					}
					if (route.length === 4 && route[3] === "start" && request.method === "POST") {
						return json({ computer: await this.#runtime.startComputer(botId) });
					}
					if (route.length === 4 && route[3] === "stop" && request.method === "POST") {
						return json({ computer: await this.#runtime.stopComputer(botId) });
					}
					if (route.length === 4 && route[3] === "restart" && request.method === "POST") {
						return json({ computer: await this.#runtime.restartComputer(botId) });
					}
					if (route.length === 4 && route[3] === "recreate" && request.method === "POST") {
						const body = await readOptionalJsonRecord(request);
						return json({ computer: await this.#runtime.recreateComputer(botId, { pull: body.pull === true }) });
					}
					if (route.length === 4 && route[3] === "takeover" && request.method === "POST") {
						const body = await readOptionalJsonRecord(request);
						return json({
							computer: await this.#runtime.takeover(botId, {
								preserveActiveRun: body.preserveActiveRun === true,
							}),
						});
					}
					if (route.length === 4 && route[3] === "release" && request.method === "POST")
						return json({ computer: await this.#runtime.release(botId) });
				}
			}
			if (route[0] === "routines" && route[1]) {
				const routine = this.#store.getRoutine(route[1]);
				if (!routine) return error("Routine not found.", 404);
				if (route.length === 2 && request.method === "PATCH") {
					const body = await readJsonRecord(request);
					if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) {
						return error("Routine name cannot be empty.", 400);
					}
					if (body.prompt !== undefined && (typeof body.prompt !== "string" || !body.prompt.trim())) {
						return error("Routine prompt cannot be empty.", 400);
					}
					const nextEnabled = typeof body.enabled === "boolean" ? body.enabled : routine.enabled;
					const scheduleChanged = body.schedule !== undefined;
					const enabledChanged = typeof body.enabled === "boolean" && body.enabled !== routine.enabled;
					const rawSchedule = scheduleChanged ? body.schedule : routine.schedule;
					const shouldRecomputeNext =
						scheduleChanged || enabledChanged || (nextEnabled && routine.nextRunAt === null);
					let nextSchedule = routine.schedule;
					let nextRunAt = routine.nextRunAt;
					if (scheduleChanged || shouldRecomputeNext) {
						const check = validateRoutineSchedule(rawSchedule, Date.now(), nextEnabled);
						if (!check.ok) return error(check.error, 400);
						nextSchedule = check.schedule;
						nextRunAt = check.nextRunAt;
					}
					let patchPrecheckArgv: string[] | null | undefined;
					if (body.precheckArgv !== undefined) {
						if (body.precheckArgv === null) {
							patchPrecheckArgv = null;
						} else {
							const validArgv = validatePrecheckArgv(body.precheckArgv);
							if (!validArgv) {
								return error("precheckArgv must be a non-empty array of 1..64 strings without NUL bytes.", 400);
							}
							patchPrecheckArgv = validArgv;
						}
					}
					let updated = this.#store.updateRoutine(routine.id, {
						...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
						...(typeof body.prompt === "string" && body.prompt.trim() ? { prompt: body.prompt.trim() } : {}),
						...(scheduleChanged ? { schedule: nextSchedule } : {}),
						...(typeof body.enabled === "boolean" ? { enabled: nextEnabled } : {}),
						...(body.mode === "full" || body.mode === "heartbeat" ? { mode: body.mode } : {}),
						...(typeof body.model === "string" || body.model === null ? { model: body.model } : {}),
						...(typeof body.precheckCommand === "string" || body.precheckCommand === null
							? { precheckCommand: body.precheckCommand }
							: {}),
						...(patchPrecheckArgv !== undefined ? { precheckArgv: patchPrecheckArgv } : {}),
						...(typeof body.gateModel === "string" || body.gateModel === null
							? { gateModel: body.gateModel }
							: {}),
						...(typeof body.suppressNoop === "boolean" ? { suppressNoop: body.suppressNoop } : {}),
						...(body.misfirePolicy === "skip" || body.misfirePolicy === "fire_once"
							? { misfirePolicy: body.misfirePolicy }
							: {}),
						...(typeof body.track === "string" && ALLOWED_ROUTINE_TRACKS.has(body.track as BotRoutineTrack)
							? { track: body.track as BotRoutineTrack }
							: {}),
						...(typeof body.ownerBotId === "string" && body.ownerBotId.trim()
							? { ownerBotId: body.ownerBotId.trim() }
							: {}),
						...(typeof body.targetGroupId === "string"
							? { targetGroupId: body.targetGroupId.trim() || null }
							: body.targetGroupId === null
								? { targetGroupId: null }
								: {}),
						...(shouldRecomputeNext ? { nextRunAt } : {}),
					});
					if (updated) {
						if (updated.enabled && !routine.enabled) {
							this.#store.resetRoutineFailures(updated.id);
							updated = this.#store.getRoutine(updated.id) ?? updated;
						}
						this.#runtime.events.emit({ type: "routine.updated", routine: updated });
						this.#audit(updated.botId, "routine.update", updated.name);
					}
					return json({ routine: updated });
				}
				if (route.length === 2 && request.method === "DELETE") {
					this.#store.deleteRoutine(routine.id);
					this.#runtime.events.emit({ type: "routine.deleted", botId: routine.botId, routineId: routine.id });
					this.#audit(routine.botId, "routine.delete", routine.name);
					return json({ ok: true });
				}
				if (route.length === 3 && route[2] === "run" && request.method === "POST") {
					const targetGroupId = routine.targetGroupId?.trim() || null;
					const suppressNoop =
						routine.mode === "heartbeat" ||
						routine.track === "heartbeat" ||
						(targetGroupId ? (routine.suppressNoop ?? true) : routine.suppressNoop === true);
					const modelOverride = routine.gateModel?.trim() || routine.model?.trim() || null;
					const run = await this.#runtime.runManual(
						routine.botId,
						wrapRoutinePrompt(routine),
						routine.id,
						routine.name,
						{
							suppressNoop,
							modelOverride,
							routineSnapshot: routine,
							isManualTrigger: true,
							...(targetGroupId ? { groupId: targetGroupId } : {}),
						},
					);
					this.#audit(routine.botId, "routine.run", routine.name, run.id);
					return json({ run }, 201);
				}
				if (route.length === 3 && route[2] === "pause" && request.method === "POST") {
					const nextEnabled = !routine.enabled;
					let nextRunAt: number | null = null;
					if (nextEnabled) {
						nextRunAt = nextFireAfter(routine.schedule, Date.now());
						if (nextRunAt === null) return error("Invalid or expired schedule.", 400);
					}
					let updated = this.#store.updateRoutine(routine.id, {
						enabled: nextEnabled,
						nextRunAt,
					});
					if (updated?.enabled && !routine.enabled) {
						this.#store.resetRoutineFailures(updated.id);
						updated = this.#store.getRoutine(updated.id) ?? updated;
					}
					if (updated) {
						this.#runtime.events.emit({ type: "routine.updated", routine: updated });
						this.#audit(updated.botId, updated.enabled ? "routine.resume" : "routine.pause", updated.name);
					}
					return json({ routine: updated });
				}
			}
			if (
				route.length === 3 &&
				route[0] === "routine-proposals" &&
				route[1] &&
				route[2] === "resolve" &&
				request.method === "POST"
			) {
				const body = await readJsonRecord(request);
				const proposal = await this.#runtime.resolveRoutineProposal(route[1], body.approved === true);
				return proposal ? json({ proposal }) : error("Routine proposal not found.", 404);
			}
			if (
				route.length === 3 &&
				route[0] === "routine-proposals" &&
				route[1] &&
				route[2] === "undo" &&
				request.method === "POST"
			) {
				const proposal = await this.#runtime.undoRoutineProposal(route[1]);
				return proposal ? json({ proposal }) : error("Routine proposal not found.", 404);
			}
			if (route.length === 1 && route[0] === "runs" && request.method === "GET")
				return json({ runs: this.#store.listRuns() });
			if (route.length === 1 && route[0] === "usage-runs" && request.method === "GET") {
				const rawSince = url.searchParams.get("sinceMs");
				const parsedSince = rawSince !== null ? Number(rawSince) : Number.NaN;
				const sinceMs = Number.isFinite(parsedSince) && parsedSince > 0 ? parsedSince : undefined;
				const rawLimit = Number(url.searchParams.get("limit") ?? 10_000);
				const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(25_000, Math.round(rawLimit))) : 10_000;
				const runs =
					typeof this.#runtime.listUsageRuns === "function"
						? this.#runtime.listUsageRuns({ ...(sinceMs !== undefined ? { sinceMs } : {}), limit })
						: this.#store.listUsageRuns(sinceMs, limit);
				return json({ runs });
			}
			if (
				route.length === 3 &&
				route[0] === "runs" &&
				route[1] &&
				route[2] === "cancel" &&
				request.method === "POST"
			) {
				const run = await this.#runtime.cancelRun(route[1]);
				return run ? json({ run }) : error("Run not found.", 404);
			}
			if (
				route.length === 3 &&
				route[0] === "runs" &&
				route[1] &&
				route[2] === "queued" &&
				request.method === "PATCH"
			) {
				const body = await readJsonRecord(request);
				const content = typeof body.content === "string" ? body.content : "";
				if (!content.trim()) return error("content is required.", 400);
				if (typeof this.#runtime.editQueuedRun !== "function") {
					return error("Editing queued runs is unsupported on this host.", 501);
				}
				try {
					const result = this.#runtime.editQueuedRun(route[1], content);
					return json(result, 200);
				} catch (cause) {
					return this.#queueControlErrorResponse(cause);
				}
			}
			if (
				route.length === 3 &&
				route[0] === "runs" &&
				route[1] &&
				route[2] === "fork-branch" &&
				request.method === "POST"
			) {
				const body = await readOptionalJsonRecord(request);
				const title = validateOptionalNullableString(body, "title") ?? undefined;
				if (typeof this.#runtime.forkQueuedRunToBranch !== "function") {
					return error("Forking queued runs to a branch is unsupported on this host.", 501);
				}
				try {
					const result = await this.#runtime.forkQueuedRunToBranch(route[1], title);
					return json(result, 200);
				} catch (cause) {
					return this.#queueControlErrorResponse(cause);
				}
			}
			if (route.length === 1 && route[0] === "approvals" && request.method === "GET")
				return json({ approvals: this.#store.listApprovals() });
			if (
				route.length === 3 &&
				route[0] === "approvals" &&
				route[1] &&
				route[2] === "resolve" &&
				request.method === "POST"
			) {
				const body = await readJsonRecord(request);
				const choice = typeof body.choice === "string" ? body.choice : undefined;
				const approval = await this.#runtime.resolveApproval(route[1], body.approved === true, choice);
				return approval ? json({ approval }) : error("Approval not found.", 404);
			}
			if (
				route.length === 3 &&
				route[0] === "delegations" &&
				route[1] &&
				route[2] === "answer" &&
				request.method === "POST"
			) {
				const body = await readJsonRecord(request);
				const answer = typeof body.answer === "string" ? body.answer.trim() : "";
				if (!answer) return error("answer is required.", 400);
				const result = this.#runtime.answerDelegation(route[1], answer);
				return result.ok ? json(result) : error(result.error || "Waiting delegation not found.", 404);
			}
			if (
				route.length === 3 &&
				route[0] === "delegations" &&
				route[1] &&
				route[2] === "cancel" &&
				request.method === "POST"
			) {
				const body = await readOptionalJsonRecord(request);
				const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined;
				const result = await this.#runtime.cancelDelegationByWorkRef(route[1], reason);
				return json({ ok: result.cancelled, ...result });
			}
			if (route[0] === "threads" && route.length === 2) {
				const threadId = route[1]!;
				if (request.method === "PATCH") {
					const body = await readJsonRecord(request);
					const updated = this.#runtime.updateThread(threadId, {
						...(typeof body.title === "string" ? { title: body.title } : {}),
						...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
					});
					if (!updated) return error("Thread not found.", 404);
					return json({ thread: updated });
				}
				if (request.method === "DELETE") {
					const ok = this.#runtime.deleteThread(threadId);
					if (!ok) return error("Thread not found.", 404);
					return json({ ok: true });
				}
			}
			if (route.length === 2 && route[0] === "search" && route[1] === "messages" && request.method === "GET") {
				const q = url.searchParams.get("q") ?? "";
				const rawLimit = Number(url.searchParams.get("limit") ?? 30);
				const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(60, Math.round(rawLimit))) : 30;
				return json({ hits: this.#runtime.searchMessages(q, limit) });
			}
			if (route[0] === "groups") {
				if (route.length === 1) {
					if (request.method === "GET") return json({ groups: this.#store.listGroups() });
					if (request.method === "POST") {
						const body = await readLimitedJson<Record<string, unknown>>(request);
						if (!body || typeof body.name !== "string" || !body.name.trim() || !Array.isArray(body.memberIds)) {
							return error("Group name and memberIds are required.");
						}
						const memberIds = body.memberIds.filter(
							(item): item is string => typeof item === "string" && item.trim() !== "",
						);
						const input: CreateGroupInput = {
							name: body.name,
							memberIds,
							...(typeof body.notice === "string" ? { notice: body.notice } : {}),
							...(typeof body.adminBotId === "string" || body.adminBotId === null
								? { adminBotId: body.adminBotId }
								: {}),
							...(body.mode === "admin" || body.mode === "everyone" ? { mode: body.mode } : {}),
							...(body.kind === "persistent" || body.kind === "mission" ? { kind: body.kind } : {}),
							...(typeof body.originBotId === "string" || body.originBotId === null
								? { originBotId: body.originBotId }
								: {}),
							...(typeof body.originRunId === "string" || body.originRunId === null
								? { originRunId: body.originRunId }
								: {}),
							...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
							...(typeof body.workDir === "string" || body.workDir === null ? { workDir: body.workDir } : {}),
							...(typeof body.section === "string" || body.section === null ? { section: body.section } : {}),
							...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
						};
						return json({ group: this.#runtime.createGroup(input) }, 201);
					}
				}
				if (route[1] === "sessions") {
					if (route.length === 2 && request.method === "GET") {
						const groupIdParam = url.searchParams.get("groupId")?.trim() || undefined;
						const rawLimit = Number(url.searchParams.get("limit") ?? 30);
						const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.round(rawLimit))) : 30;
						const sessions =
							typeof this.#runtime.listGroupSessions === "function"
								? this.#runtime.listGroupSessions({ ...(groupIdParam ? { groupId: groupIdParam } : {}), limit })
								: this.#store.listGroupSessions({ ...(groupIdParam ? { groupId: groupIdParam } : {}), limit });
						return json({ sessions });
					}
					if (route.length === 4 && route[2] && route[3] === "cancel" && request.method === "POST") {
						const session = await this.#runtime.cancelGroupSession(route[2]);
						if (!session) return error("Group session not found.", 404);
						return json({ ok: true, session });
					}
					return error("Not found.", 404);
				}
				if (route[1]) {
					const groupId = route[1];
					const group = this.#store.getGroup(groupId);
					if (!group) return error("Group not found.", 404);
					if (route.length === 2) {
						if (request.method === "PATCH") {
							const raw = await readJsonRecord(request);
							if (raw.name !== undefined && (typeof raw.name !== "string" || !raw.name.trim())) {
								return error("Group name cannot be empty.", 400);
							}
							const patch: UpdateGroupInput = {
								...(typeof raw.name === "string" ? { name: raw.name } : {}),
								...(typeof raw.notice === "string" ? { notice: raw.notice } : {}),
								...(Array.isArray(raw.memberIds)
									? {
											memberIds: raw.memberIds.filter(
												(item): item is string => typeof item === "string" && item.trim() !== "",
											),
										}
									: {}),
								...(typeof raw.adminBotId === "string" || raw.adminBotId === null
									? { adminBotId: raw.adminBotId }
									: {}),
								...(typeof raw.ownerBotId === "string" || raw.ownerBotId === null
									? { ownerBotId: raw.ownerBotId }
									: {}),
								...(raw.mode === "admin" || raw.mode === "everyone" ? { mode: raw.mode } : {}),
								...(raw.kind === "persistent" || raw.kind === "mission" ? { kind: raw.kind } : {}),
								...(typeof raw.archived === "boolean" ? { archived: raw.archived } : {}),
								...(typeof raw.workDir === "string" || raw.workDir === null ? { workDir: raw.workDir } : {}),
								...(typeof raw.section === "string" || raw.section === null ? { section: raw.section } : {}),
								...(typeof raw.pinned === "boolean" ? { pinned: raw.pinned } : {}),
							};
							return json({ group: this.#runtime.updateGroup(groupId, patch) });
						}
						if (request.method === "DELETE") {
							this.#runtime.deleteGroup(groupId);
							return json({ ok: true });
						}
					}
					if (route.length === 3 && route[2] === "archive" && request.method === "POST") {
						const body = await readOptionalJsonRecord(request);
						const archived = typeof body.archived === "boolean" ? body.archived : true;
						const updated = this.#runtime.archiveGroup(groupId, archived);
						if (!updated) return error("Group not found.", 404);
						return json({ ok: true, group: updated });
					}
					if (route.length === 3 && route[2] === "owner" && request.method === "POST") {
						const body = await readJsonRecord(request);
						const ownerBotId = typeof body.ownerBotId === "string" ? body.ownerBotId.trim() : "";
						if (!ownerBotId) return error("ownerBotId is required.", 400);
						const reason = typeof body.reason === "string" ? body.reason.trim() : undefined;
						try {
							const updated = this.#runtime.transferGroupOwner(groupId, ownerBotId, reason);
							return json({ group: updated }, 200);
						} catch (cause) {
							return error(cause instanceof Error ? cause.message : String(cause), 400);
						}
					}
					if (route[2] === "messages") {
						if (route.length === 5 && route[4] === "view-card" && request.method === "PATCH") {
							const body = await readJsonRecord(request);
							const answer = typeof body.answer === "string" ? body.answer : "";
							const result = this.#runtime.answerViewCard(
								"group",
								route[3]!,
								answer,
								body.dismissed === true,
								groupId,
							);
							return result.ok ? json(result) : error("Group message or view card not found.", 404);
						}
						if (route.length === 3 && request.method === "GET") {
							const rawLimit = Number(url.searchParams.get("limit") ?? 250);
							const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.round(rawLimit))) : 250;
							const rawBefore = url.searchParams.get("before");
							const parsedBefore = rawBefore !== null ? Number(rawBefore) : Number.NaN;
							const beforeCreatedAt =
								Number.isFinite(parsedBefore) && parsedBefore > 0 ? parsedBefore : undefined;
							const rawAfter = url.searchParams.get("after");
							const parsedAfter = rawAfter !== null ? Number(rawAfter) : Number.NaN;
							const afterCreatedAt = Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : undefined;
							return json({
								messages: this.#store.listGroupMessages(groupId, limit, beforeCreatedAt, afterCreatedAt),
							});
						}
						if (route.length === 3 && request.method === "POST") {
							const body = await readJsonRecord(request, MAX_MESSAGE_JSON_BODY_BYTES);
							const content = typeof body.content === "string" ? body.content : "";
							const attachments = validateAttachmentsArray(body.attachments);
							const clientMessageId =
								typeof body.clientMessageId === "string" && body.clientMessageId.trim()
									? body.clientMessageId.trim().slice(0, 128)
									: undefined;
							if (!content.trim() && (!attachments || attachments.length === 0)) {
								return error("Message or attachment is required.");
							}
							return json(
								{
									message: await this.#runtime.sendGroupMessage(
										groupId,
										content,
										attachments as Parameters<BotRuntime["sendGroupMessage"]>[2],
										clientMessageId,
									),
								},
								201,
							);
						}
					}
				}
			}
			if (route.length === 1 && route[0] === "audit" && request.method === "GET")
				return json({ audit: this.#store.listAudit() });
			if (route.length === 1 && route[0] === "logs" && request.method === "GET") {
				const rawLimit = Number(url.searchParams.get("limit") ?? 200);
				const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 200;
				return json({ logs: this.#store.listLogs(undefined, limit) });
			}
			if (route.length === 1 && route[0] === "models" && request.method === "GET") {
				const botId = url.searchParams.get("botId") ?? undefined;
				const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
				return json({ models: await this.#runtime.listModels(botId, { refresh }) });
			}
			if (route.length === 2 && route[0] === "agent-seed" && route[1] === "sync" && request.method === "POST") {
				const rawBytes = await readLimitedBody(request, 4 * 1024 * 1024);
				let payload: unknown;
				try {
					payload = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
				} catch {
					return error("Invalid agent-seed sync JSON payload.", 400);
				}
				if (!isPlainRecord(payload)) {
					return error("Agent-seed sync payload must be a JSON object.", 400);
				}
				try {
					const result = await this.#runtime.syncModelAuthSeed({
						agentSeedTarGzBase64:
							typeof payload.agentSeedTarGzBase64 === "string" ? payload.agentSeedTarGzBase64 : null,
						preferSeed: payload.preferSeed !== false,
						removedProviders: Array.isArray(payload.removedProviders)
							? payload.removedProviders.filter((p): p is string => typeof p === "string")
							: undefined,
						removedCredentialProviders: Array.isArray(payload.removedCredentialProviders)
							? payload.removedCredentialProviders.filter((p): p is string => typeof p === "string")
							: undefined,
						removedAuthJsonProviders: Array.isArray(payload.removedAuthJsonProviders)
							? payload.removedAuthJsonProviders.filter((p): p is string => typeof p === "string")
							: undefined,
						refreshModels: payload.refreshModels !== false,
					});
					return json(result, 200);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return error(msg, 400);
				}
			}
			if (route.length === 1 && route[0] === "sync-seed" && request.method === "POST") {
				const body = await readOptionalJsonRecord(request);
				const botId = typeof body.botId === "string" && body.botId.trim() ? body.botId.trim() : undefined;
				return json(await this.#runtime.syncSeed(botId));
			}
			if (route[0] === "webhooks" && route.length === 2 && route[1]) {
				const hookId = route[1];
				if (request.method === "PATCH") {
					const body = await readJsonRecord(request);
					if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) {
						return error("Webhook name cannot be empty.", 400);
					}
					if (
						body.rateLimitPerMin !== undefined &&
						(typeof body.rateLimitPerMin !== "number" ||
							!Number.isFinite(body.rateLimitPerMin) ||
							body.rateLimitPerMin < 1)
					) {
						return error("rateLimitPerMin must be a positive number.", 400);
					}
					const updated = this.#store.updateWebhook(hookId, {
						...(typeof body.name === "string" ? { name: body.name } : {}),
						...(typeof body.promptTemplate === "string" ? { promptTemplate: body.promptTemplate } : {}),
						...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
						...(typeof body.rateLimitPerMin === "number" ? { rateLimitPerMin: body.rateLimitPerMin } : {}),
					});
					return updated ? json({ webhook: updated }) : error("Webhook not found.", 404);
				}
				if (request.method === "DELETE") {
					this.#webhookRateWindows.delete(hookId);
					return this.#store.deleteWebhook(hookId) ? json({ ok: true }) : error("Webhook not found.", 404);
				}
			}
			if (route[0] === "memory") {
				if (route.length === 1 && request.method === "GET") {
					const rawScope = url.searchParams.get("scope");
					const scope: BotMemoryScope | undefined =
						rawScope === "user" || rawScope === "team" || rawScope === "group" || rawScope === "bot"
							? rawScope
							: undefined;
					const scopeId = url.searchParams.get("scopeId") ?? undefined;
					const query = url.searchParams.get("q") ?? undefined;
					const rawLimit = Number(url.searchParams.get("limit") ?? 100);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 100;
					return json({ items: this.#runtime.listMemories({ scope, scopeId, query, limit }) });
				}
				if (route.length === 1 && request.method === "POST") {
					const body = await readJsonRecord(request);
					const rawScope = typeof body.scope === "string" ? body.scope : "bot";
					const scope: BotMemoryScope =
						rawScope === "user" || rawScope === "team" || rawScope === "group" || rawScope === "bot"
							? rawScope
							: "bot";
					const scopeId =
						typeof body.scopeId === "string"
							? body.scopeId.trim()
							: scope === "user" || scope === "team"
								? "global"
								: "";
					if ((scope === "bot" || scope === "group") && !scopeId) {
						return error(`scopeId is required for scope "${scope}".`, 400);
					}
					const content = typeof body.content === "string" ? body.content : "";
					if (!content.trim()) return error("Memory content cannot be empty.", 400);
					const rawKind = typeof body.kind === "string" ? body.kind : undefined;
					const kind: BotMemoryKind | undefined =
						rawKind === "fact" ||
						rawKind === "preference" ||
						rawKind === "procedure" ||
						rawKind === "decision" ||
						rawKind === "note"
							? rawKind
							: undefined;
					const item = this.#runtime.addMemory({
						scope,
						scopeId,
						content,
						kind,
						pinned: body.pinned === true,
						author: typeof body.author === "string" ? body.author : "user",
					});
					return json({ item }, 201);
				}
				if (route.length === 2 && route[1]) {
					const memId = route[1];
					if (request.method === "PATCH") {
						const body = await readJsonRecord(request);
						if (body.content !== undefined && (typeof body.content !== "string" || !body.content.trim())) {
							return error("Memory content cannot be empty.", 400);
						}
						const rawKind = typeof body.kind === "string" ? body.kind : undefined;
						const kind: BotMemoryKind | undefined =
							rawKind === "fact" ||
							rawKind === "preference" ||
							rawKind === "procedure" ||
							rawKind === "decision" ||
							rawKind === "note"
								? rawKind
								: undefined;
						const updated = this.#runtime.updateMemory(memId, {
							...(typeof body.content === "string" ? { content: body.content } : {}),
							...(kind ? { kind } : {}),
							...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
						});
						return updated ? json({ item: updated }) : error("Memory not found.", 404);
					}
					if (request.method === "DELETE") {
						const res = this.#runtime.deleteMemory(memId);
						return res.ok ? json({ ok: true }) : error("Memory not found.", 404);
					}
				}
			}
			// ---- Executive Chief of Staff Routes ----
			if (route[0] === "briefings") {
				if (route.length === 1 && request.method === "GET") {
					const botId = url.searchParams.get("botId") ?? undefined;
					const rawTier = url.searchParams.get("tier");
					const parsedTiers = rawTier
						? rawTier
								.split(",")
								.map(t => t.trim())
								.filter(
									(t): t is BotBriefingTier =>
										t === "silent_log" || t === "digest" || t === "proactive" || t === "urgent",
								)
						: [];
					const tier: BotBriefingTier | BotBriefingTier[] | undefined =
						parsedTiers.length === 1 ? parsedTiers[0] : parsedTiers.length > 1 ? parsedTiers : undefined;
					const unreadOnly =
						url.searchParams.get("unreadOnly") === "1" || url.searchParams.get("unreadOnly") === "true";
					const rawSinceMs = url.searchParams.get("sinceMs");
					const parsedSinceMs = rawSinceMs !== null ? Number(rawSinceMs) : Number.NaN;
					const sinceMs = Number.isFinite(parsedSinceMs) && parsedSinceMs > 0 ? parsedSinceMs : undefined;
					const rawLimit = Number(url.searchParams.get("limit") ?? 50);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.round(rawLimit))) : 50;
					return json({
						briefings: this.#runtime.listBriefings({
							...(botId ? { botId } : {}),
							...(tier ? { tier } : {}),
							...(unreadOnly ? { unreadOnly: true } : {}),
							...(sinceMs !== undefined ? { sinceMs } : {}),
							limit,
						}),
					});
				}
				if (route[1]) {
					const briefingId = route[1];
					if (route.length === 3 && route[2] === "read" && request.method === "POST") {
						const briefing = this.#runtime.markBriefingRead(briefingId);
						return briefing ? json({ briefing }) : error("Briefing not found.", 404);
					}
					if (route.length === 3 && route[2] === "rate" && request.method === "POST") {
						const body = await readJsonRecord(request);
						const rating = body.rating;
						if (rating !== -1 && rating !== 0 && rating !== 1) {
							return error("rating must be -1, 0, or 1.", 400);
						}
						const briefing = this.#runtime.rateBriefing(briefingId, rating as BotBriefingRating);
						return briefing ? json({ briefing }) : error("Briefing not found.", 404);
					}
					if (route.length === 3 && route[2] === "signal" && request.method === "POST") {
						const body = await readJsonRecord(request);
						if (body.signal !== "replied" && body.signal !== "dismissed") {
							return error("signal must be 'replied' or 'dismissed'.", 400);
						}
						const briefing = this.#runtime.recordBriefingSignal(briefingId, body.signal);
						return briefing ? json({ briefing }) : error("Briefing not found.", 404);
					}
					if (route.length === 3 && route[2] === "curate" && request.method === "POST") {
						const body = await readJsonRecord(request);
						const followup = typeof body.followup === "string" ? body.followup : "";
						const result = await this.#runtime.curateBriefingFollowup(briefingId, followup);
						return result ? json(result) : error("Briefing not found.", 404);
					}
					if (route.length === 3 && route[2] === "audio" && request.method === "POST") {
						try {
							const briefing = await this.#runtime.generateBriefingAudio(briefingId);
							return briefing ? json({ briefing }) : error("Briefing not found.", 404);
						} catch (cause) {
							const msg = cause instanceof Error ? cause.message : String(cause);
							const code =
								cause && typeof cause === "object" && "code" in cause
									? (cause as { code?: unknown }).code
									: undefined;
							if (code === "tts_unavailable" || /tts_unavailable|Local TTS model is unavailable/i.test(msg)) {
								return error(msg, 503);
							}
							throw cause;
						}
					}
					if (
						route.length === 4 &&
						route[2] === "speculative" &&
						route[3] === "merge" &&
						request.method === "POST"
					) {
						if (!this.#runtime.getBriefing(briefingId)) return error("Briefing not found.", 404);
						try {
							return json(await this.#runtime.mergeSpeculativeBranch(briefingId));
						} catch (cause) {
							return error(cause instanceof Error ? cause.message : String(cause), 400);
						}
					}
					if (
						route.length === 4 &&
						route[2] === "speculative" &&
						route[3] === "discard" &&
						request.method === "POST"
					) {
						if (!this.#runtime.getBriefing(briefingId)) return error("Briefing not found.", 404);
						try {
							return json(await this.#runtime.discardSpeculativeBranch(briefingId));
						} catch (cause) {
							return error(cause instanceof Error ? cause.message : String(cause), 400);
						}
					}
				}
			}
			if (route[0] === "open-loops") {
				if (route.length === 1 && request.method === "GET") {
					const botId = url.searchParams.get("botId") ?? undefined;
					const rawStatus = url.searchParams.get("status");
					const parsedStatuses = rawStatus
						? rawStatus
								.split(",")
								.map(s => s.trim())
								.filter(
									(s): s is BotOpenLoopStatus =>
										s === "active" || s === "snoozed" || s === "resolved" || s === "dismissed",
								)
						: [];
					const status: BotOpenLoopStatus | BotOpenLoopStatus[] | undefined =
						parsedStatuses.length === 1
							? parsedStatuses[0]
							: parsedStatuses.length > 1
								? parsedStatuses
								: undefined;
					const rawKind = url.searchParams.get("kind");
					const kind: BotOpenLoopKind | undefined =
						rawKind === "interest_watch" ||
						rawKind === "project_followup" ||
						rawKind === "research_idea" ||
						rawKind === "commitment" ||
						rawKind === "waiting_on"
							? rawKind
							: undefined;
					const rawLimit = Number(url.searchParams.get("limit") ?? 100);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 100;
					return json({
						loops: this.#runtime.listOpenLoops({
							...(botId ? { botId } : {}),
							...(status ? { status } : {}),
							...(kind ? { kind } : {}),
							limit,
						}),
					});
				}
				if (route.length === 1 && request.method === "POST") {
					const body = await readJsonRecord(request);
					const topic = typeof body.topic === "string" ? body.topic.trim() : "";
					if (!topic) return error("topic is required.", 400);
					const botId =
						typeof body.botId === "string" && body.botId.trim()
							? body.botId.trim()
							: this.#store.ensureChiefBot().id;
					const loop = await this.#runtime.createOpenLoop({
						botId,
						topic,
						...(typeof body.kind === "string" ? { kind: body.kind as BotOpenLoopKind } : {}),
						...(typeof body.summary === "string" ? { summary: body.summary } : {}),
						...(typeof body.whyItMatters === "string" ? { whyItMatters: body.whyItMatters } : {}),
						...(typeof body.status === "string" ? { status: body.status as BotOpenLoopStatus } : {}),
						...(typeof body.checkIntervalMin === "number" ? { checkIntervalMin: body.checkIntervalMin } : {}),
						...(typeof body.ownerBotId === "string" || body.ownerBotId === null
							? { ownerBotId: body.ownerBotId }
							: {}),
						...(typeof body.sourceRef === "string" || body.sourceRef === null
							? { sourceRef: body.sourceRef }
							: {}),
						...(typeof body.salience === "number" ? { salience: body.salience } : {}),
					});
					return json({ loop }, 201);
				}
				if (route.length === 2 && route[1] && request.method === "PATCH") {
					const body = await readJsonRecord(request);
					const loop = await this.#runtime.updateOpenLoop(route[1], {
						...(typeof body.topic === "string" ? { topic: body.topic } : {}),
						...(typeof body.kind === "string" ? { kind: body.kind as BotOpenLoopKind } : {}),
						...(typeof body.summary === "string" ? { summary: body.summary } : {}),
						...(typeof body.whyItMatters === "string" ? { whyItMatters: body.whyItMatters } : {}),
						...(typeof body.status === "string" ? { status: body.status as BotOpenLoopStatus } : {}),
						...(typeof body.checkIntervalMin === "number" ? { checkIntervalMin: body.checkIntervalMin } : {}),
						...(typeof body.nextCheckAt === "number" || body.nextCheckAt === null
							? { nextCheckAt: body.nextCheckAt }
							: {}),
						...(typeof body.lastSnapshot === "string" || body.lastSnapshot === null
							? { lastSnapshot: body.lastSnapshot }
							: {}),
						...(typeof body.ownerBotId === "string" || body.ownerBotId === null
							? { ownerBotId: body.ownerBotId }
							: {}),
						...(typeof body.sourceRef === "string" || body.sourceRef === null
							? { sourceRef: body.sourceRef }
							: {}),
						...(typeof body.salience === "number" ? { salience: body.salience } : {}),
					});
					return loop ? json({ loop }) : error("Open loop not found.", 404);
				}
			}
			if (route[0] === "deferred-approvals") {
				if (route.length === 1 && request.method === "GET") {
					const botId = url.searchParams.get("botId") ?? undefined;
					const rawStatus = url.searchParams.get("status");
					const parsedStatuses = rawStatus
						? rawStatus
								.split(",")
								.map(s => s.trim())
								.filter(
									(s): s is BotDeferredApprovalStatus =>
										s === "pending" || s === "approved" || s === "rejected" || s === "expired",
								)
						: [];
					const status: BotDeferredApprovalStatus | BotDeferredApprovalStatus[] | undefined =
						parsedStatuses.length === 1
							? parsedStatuses[0]
							: parsedStatuses.length > 1
								? parsedStatuses
								: undefined;
					const rawLimit = Number(url.searchParams.get("limit") ?? 100);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 100;
					return json({
						approvals: this.#runtime.listDeferredApprovals({
							...(botId ? { botId } : {}),
							...(status ? { status } : {}),
							limit,
						}),
					});
				}
				if (route.length === 3 && route[1] && route[2] === "resolve" && request.method === "POST") {
					const body = await readJsonRecord(request);
					let nextStatus: Exclude<BotDeferredApprovalStatus, "pending">;
					if (body.status === "approved" || body.status === "rejected" || body.status === "expired") {
						nextStatus = body.status;
					} else if (typeof body.approved === "boolean") {
						nextStatus = body.approved ? "approved" : "rejected";
					} else {
						return error("status ('approved'|'rejected'|'expired') or approved boolean is required.", 400);
					}
					const note =
						typeof body.note === "string"
							? body.note
							: typeof body.resolutionNote === "string"
								? body.resolutionNote
								: undefined;
					const result = await this.#runtime.resolveDeferredApproval(route[1], nextStatus, note);
					if (!result.approval) return error("Deferred approval not found.", 404);
					return json({
						ok: result.ok,
						approval: result.approval,
						deferred: result.approval,
						...(result.output !== undefined ? { output: result.output } : {}),
						...(result.error !== undefined ? { error: result.error } : {}),
					});
				}
			}
			if (route[0] === "human-requests") {
				if (route.length === 1 && request.method === "GET") {
					const botId = url.searchParams.get("botId")?.trim() || undefined;
					const rawStatus = url.searchParams.get("status");
					const parsedStatuses = rawStatus
						? rawStatus
								.split(",")
								.map(s => s.trim())
								.filter(
									(s): s is BotHumanRequestStatus =>
										s === "pending" || s === "fulfilled" || s === "declined" || s === "expired",
								)
						: [];
					const status: BotHumanRequestStatus | BotHumanRequestStatus[] | undefined =
						parsedStatuses.length === 1
							? parsedStatuses[0]
							: parsedStatuses.length > 1
								? parsedStatuses
								: undefined;
					const rawLimit = Number(url.searchParams.get("limit") ?? 100);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 100;
					return json({
						requests: this.#runtime.listHumanRequests({
							...(botId ? { botId } : {}),
							...(status ? { status } : {}),
							limit,
						}),
					});
				}
				if (route.length === 3 && route[1] && route[2] === "fulfill" && request.method === "POST") {
					const body = await readOptionalJsonRecord(request);
					if (body.secretValue !== undefined && typeof body.secretValue !== "string") {
						return json({ ok: false, request: null, error: "secretValue must be a string." }, 400);
					}
					if (body.note !== undefined && typeof body.note !== "string") {
						return json({ ok: false, request: null, error: "note must be a string." }, 400);
					}
					const result = await this.#runtime.fulfillHumanRequest(route[1], {
						...(typeof body.secretValue === "string" ? { secretValue: body.secretValue } : {}),
						...(typeof body.note === "string" ? { note: body.note } : {}),
					});
					const status = result.ok ? 200 : result.request === null ? 404 : 400;
					return json(
						{
							ok: result.ok,
							request: result.request,
							...(result.resumedRunId !== undefined ? { resumedRunId: result.resumedRunId } : {}),
							...(result.error !== undefined ? { error: result.error } : {}),
						},
						status,
					);
				}
				if (route.length === 3 && route[1] && route[2] === "decline" && request.method === "POST") {
					const body = await readOptionalJsonRecord(request);
					if (body.note !== undefined && typeof body.note !== "string") {
						return json({ ok: false, request: null, error: "note must be a string." }, 400);
					}
					const result = await this.#runtime.declineHumanRequest(
						route[1],
						typeof body.note === "string" ? body.note : undefined,
					);
					const status = result.ok ? 200 : result.request === null ? 404 : 400;
					return json(
						{
							ok: result.ok,
							request: result.request,
							...(result.error !== undefined ? { error: result.error } : {}),
						},
						status,
					);
				}
			}
			if (route[0] === "vault" && route[1] === "secrets") {
				if (route.length === 2 && request.method === "GET") {
					return json({ secrets: await this.#runtime.listVaultSecrets() });
				}
				if (route.length === 2 && request.method === "POST") {
					const body = await readJsonRecord(request);
					const keyName = typeof body.keyName === "string" ? body.keyName.trim() : "";
					const value = typeof body.value === "string" ? body.value : "";
					if (!keyName || value.length === 0) {
						return json({ ok: false, error: "keyName and non-empty value are required." }, 400);
					}
					if (body.description !== undefined && typeof body.description !== "string") {
						return json({ ok: false, error: "description must be a string." }, 400);
					}
					if (body.scope !== undefined && typeof body.scope !== "string") {
						return json({ ok: false, error: "scope must be a string." }, 400);
					}
					let kind: BotVaultSecretKind | undefined;
					if (body.kind !== undefined) {
						if (body.kind !== "api_key" && body.kind !== "login" && body.kind !== "totp" && body.kind !== "env") {
							return json({ ok: false, error: "kind must be one of api_key, login, totp, or env." }, 400);
						}
						kind = body.kind;
					}
					if (body.username !== undefined && body.username !== null && typeof body.username !== "string") {
						return json({ ok: false, error: "username must be a string or null." }, 400);
					}
					let allowedOrigins: string[] | undefined;
					if (body.allowedOrigins !== undefined) {
						if (
							!Array.isArray(body.allowedOrigins) ||
							!body.allowedOrigins.every((item): item is string => typeof item === "string")
						) {
							return json({ ok: false, error: "allowedOrigins must be an array of strings." }, 400);
						}
						allowedOrigins = body.allowedOrigins;
					}
					if (body.totpSecret !== undefined && body.totpSecret !== null && typeof body.totpSecret !== "string") {
						return json({ ok: false, error: "totpSecret must be a string or null." }, 400);
					}
					const secretMeta: BotSecretMetaInput = {
						...(typeof body.description === "string" ? { description: body.description } : {}),
						...(typeof body.scope === "string" ? { scope: body.scope } : {}),
						...(kind !== undefined ? { kind } : {}),
						...(body.username !== undefined ? { username: body.username as string | null } : {}),
						...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
						...(body.totpSecret !== undefined ? { totpSecret: body.totpSecret as string | null } : {}),
					};
					const result = await this.#runtime.setVaultSecret(keyName, value, secretMeta);
					return json(
						{
							ok: result.ok,
							...(result.secret !== undefined ? { secret: result.secret } : {}),
							...(result.error !== undefined ? { error: result.error } : {}),
						},
						result.ok ? 200 : 400,
					);
				}
				if (route.length === 3 && route[2] && request.method === "DELETE") {
					let keyName: string;
					try {
						keyName = decodeURIComponent(route[2]);
					} catch {
						return json({ ok: false, deleted: false, error: "Invalid keyName encoding." }, 400);
					}
					const result = await this.#runtime.deleteVaultSecret(keyName);
					return json(
						{
							ok: result.ok,
							deleted: result.deleted,
							...(result.error !== undefined ? { error: result.error } : {}),
						},
						result.ok ? 200 : 400,
					);
				}
			}
			if (route[0] === "brain") {
				if (route.length === 2 && route[1] === "files" && request.method === "GET") {
					return json({ files: await this.#runtime.listBrainFiles() });
				}
				if (route.length === 2 && route[1] === "file") {
					if (request.method === "GET") {
						const filePath = url.searchParams.get("path") ?? "";
						if (!filePath.trim()) return error("path query parameter is required.", 400);
						try {
							const file = await this.#runtime.readBrainFile(filePath);
							return file ? json(file) : error("Brain file not found.", 404);
						} catch (cause) {
							const msg = cause instanceof Error ? cause.message : String(cause);
							return error(msg, 400);
						}
					}
					if (request.method === "PUT") {
						const body = await readJsonRecord(request);
						const filePath = typeof body.path === "string" ? body.path.trim() : "";
						if (!filePath || typeof body.content !== "string") {
							return error("path and content are required.", 400);
						}
						try {
							const res = await this.#runtime.writeBrainFile(filePath, body.content, {
								actor: typeof body.actor === "string" ? body.actor : "user",
								commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
								allowProtectedSoul: body.allowProtectedSoul === true || body.allowSoulEdit === true,
							});
							return json({ ok: true, ...res });
						} catch (cause) {
							const msg = cause instanceof Error ? cause.message : String(cause);
							const status = /protected|quarantined/i.test(msg) ? 403 : 400;
							return error(msg, status);
						}
					}
				}
				if (route.length === 2 && route[1] === "commits" && request.method === "GET") {
					const rawLimit = Number(url.searchParams.get("limit") ?? 30);
					const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.round(rawLimit))) : 30;
					return json({ commits: await this.#runtime.listBrainCommits(limit) });
				}
				if (route.length === 3 && route[1] === "diff" && route[2] && request.method === "GET") {
					try {
						const sha = route[2];
						const diff = await this.#runtime.diffBrainCommit(sha);
						return json({ sha, diff });
					} catch (cause) {
						return error(cause instanceof Error ? cause.message : String(cause), 400);
					}
				}
				if (route.length === 3 && route[1] === "revert" && route[2] && request.method === "POST") {
					try {
						const sha = route[2];
						const res = await this.#runtime.revertBrainCommit(sha);
						return json({ ok: true, ...res });
					} catch (cause) {
						return error(cause instanceof Error ? cause.message : String(cause), 400);
					}
				}
			}
			if (route.length === 1 && route[0] === "executive-settings") {
				if (request.method === "GET") {
					return json({ settings: this.#runtime.getExecutiveSettings() });
				}
				if (request.method === "PUT") {
					const body = await readJsonRecord(request);
					const settings = await this.#runtime.updateExecutiveSettings(
						body as unknown as UpdateExecutiveSettingsInput,
					);
					return json({ settings });
				}
			}
			if (route[0] === "waits") {
				if (route.length === 1 && request.method === "GET") {
					const botId = url.searchParams.get("botId")?.trim() || undefined;
					const rawIncludeClosed = url.searchParams.get("includeClosed");
					const includeClosed = rawIncludeClosed === "1" || rawIncludeClosed === "true";
					const waits = this.#runtime.listAgentWaits(botId, includeClosed);
					return json({ waits }, 200);
				}
				if (route.length === 3 && route[1] && route[2] === "close" && request.method === "POST") {
					const body = await readOptionalJsonRecord(request);
					const note = typeof body.note === "string" ? body.note.trim() : undefined;
					const wait = this.#runtime.closeAgentWait(route[1], note);
					if (!wait) return error("Wait not found.", 404);
					return json({ wait }, 200);
				}
				return error("Not found.", 404);
			}
			if (route[0] === "autonomy" && route.length === 2) {
				if (route[1] === "snapshot" && request.method === "GET") {
					const botId = url.searchParams.get("botId")?.trim() || undefined;
					const forceRefresh =
						url.searchParams.get("force") === "1" || url.searchParams.get("forceRefresh") === "1";
					const snapshot = await this.#runtime.getAutonomySnapshot(
						botId || forceRefresh
							? { ...(botId ? { botId } : {}), ...(forceRefresh ? { forceRefresh: true } : {}) }
							: undefined,
					);
					return json({ snapshot });
				}
			}
			if (route[0] === "activity" && route.length === 2) {
				if (route[1] === "health" && request.method === "GET") {
					return json({ sources: await this.#runtime.getActivityHealth() });
				}
				if (route[1] === "digest" && request.method === "GET") {
					const since = url.searchParams.get("since")?.trim() || undefined;
					const rawSources = url.searchParams.get("sources");
					const sources = rawSources
						? rawSources
								.split(",")
								.map(s => s.trim())
								.filter((s): s is ActivitySourceId => Boolean(s))
						: undefined;
					const rawLimit = url.searchParams.get("limitPerSource") ?? url.searchParams.get("limit");
					const parsedLimit = rawLimit !== null ? Number(rawLimit) : Number.NaN;
					const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.round(parsedLimit) : undefined;
					const botId = url.searchParams.get("botId")?.trim() || undefined;
					const includeStats =
						url.searchParams.get("includeStats") === "1" || url.searchParams.get("includeStats") === "true";
					const digest = await this.#runtime.getActivityDigest({
						...(since ? { since } : {}),
						...(sources && sources.length > 0 ? { sources } : {}),
						...(limit !== undefined ? { limit } : {}),
						...(botId ? { botId } : {}),
						includeStats,
					});
					return json({ digest });
				}
				if (route[1] === "digest" && request.method === "POST") {
					const body = await readOptionalJsonRecord(request);
					const rawLimit =
						typeof body.limitPerSource === "number" && Number.isFinite(body.limitPerSource)
							? body.limitPerSource
							: typeof body.limit === "number" && Number.isFinite(body.limit)
								? body.limit
								: undefined;
					const digest = await this.#runtime.getActivityDigest({
						...(typeof body.since === "string" ? { since: body.since } : {}),
						...(Array.isArray(body.sources)
							? { sources: body.sources.filter((s): s is ActivitySourceId => typeof s === "string") }
							: {}),
						...(rawLimit !== undefined ? { limit: rawLimit } : {}),
						...(typeof body.botId === "string" ? { botId: body.botId } : {}),
						includeStats: body.includeStats === true,
					});
					return json({ digest });
				}
			}
			if (route[0] === "companion" && route.length === 2) {
				if (route[1] === "nodes" && request.method === "GET") {
					return json({ nodes: this.#runtime.listCompanionNodes() });
				}
				if (route[1] === "sync" && request.method === "POST") {
					const body = await readOptionalJsonRecord(request);
					const report = await this.#runtime.syncCompanionNodes({
						...(typeof body.nodeId === "string" && body.nodeId.trim() ? { nodeId: body.nodeId.trim() } : {}),
						...(typeof body.sinceIso === "string" && body.sinceIso.trim()
							? { sinceIso: body.sinceIso.trim() }
							: {}),
						...(body.direction === "pull" || body.direction === "push" || body.direction === "bidirectional"
							? { direction: body.direction }
							: {}),
					});
					return json({
						ok: report.ok,
						syncedAt: report.syncedAt,
						syncedNodes: report.syncedNodes,
						offlineNodes: report.offlineNodes,
						memoriesPulled: report.memoriesPulled,
						memoriesPushed: report.memoriesPushed,
						memoriesSynced: report.memoriesSynced,
						openLoopsPulled: report.openLoopsPulled,
						openLoopsPushed: report.openLoopsPushed,
						openLoopsSynced: report.openLoopsSynced,
						brainFilesMerged: report.brainFilesMerged,
						message: report.message,
						...(report.error !== undefined ? { error: report.error } : {}),
						errors: report.errors,
					});
				}
			}
			if (route[0] === "channels" && route.length === 2) {
				if (route[1] === "status" && request.method === "GET") {
					return json({ statuses: this.#runtime.getChannelsStatus() });
				}
				if (route[1] === "test" && request.method === "POST") {
					const body = await readJsonRecord(request);
					const unwrappedConfig =
						typeof body.kind !== "string" &&
						typeof body.config === "object" &&
						body.config !== null &&
						!Array.isArray(body.config)
							? (body.config as Record<string, unknown>)
							: null;
					const payload = unwrappedConfig
						? {
								...unwrappedConfig,
								...(typeof body.channelId === "string" && body.channelId.trim()
									? { channelId: body.channelId.trim() }
									: {}),
								...(typeof body.id === "string" &&
								body.id.trim() &&
								!(typeof unwrappedConfig.id === "string" && unwrappedConfig.id.trim())
									? { id: body.id.trim() }
									: {}),
							}
						: body;
					const result = await this.#runtime.testChannel(
						payload as unknown as ChannelConfig | { channelId?: string; id?: string },
					);
					return json(result);
				}
			}
			// ---- M10 Remote `omp-bot` MCP Server Management Routes ----
			if (route[0] === "mcp") {
				if (route.length === 2 && route[1] === "status" && request.method === "GET") {
					return json({
						enabled: this.#store.getMcpEnabled(),
						endpointUrl: "/mcp",
						grants: this.#store.listMcpGrants(),
					});
				}
				if (route.length === 2 && route[1] === "toggle" && request.method === "POST") {
					const body = await readJsonRecord(request);
					const enabled = this.#store.setMcpEnabled(Boolean(body.enabled));
					return json({
						enabled,
						endpointUrl: "/mcp",
						grants: this.#store.listMcpGrants(),
					});
				}
				if (route.length === 2 && route[1] === "grants" && request.method === "POST") {
					const body = await readJsonRecord(request);
					const name = typeof body.name === "string" ? body.name.trim() : "";
					if (!name) return error("name is required.", 400);
					if (!Array.isArray(body.allowedActions) || body.allowedActions.length === 0) {
						return error("allowedActions must be a non-empty array.", 400);
					}
					const allowedActions: BotMcpGrantAction[] = [];
					for (const item of body.allowedActions) {
						if (typeof item !== "string" || !ALLOWED_MCP_GRANT_ACTIONS.has(item as BotMcpGrantAction)) {
							return error(`Invalid allowedAction: "${String(item)}".`, 400);
						}
						allowedActions.push(item as BotMcpGrantAction);
					}
					if (!Array.isArray(body.allowedBotIds) || body.allowedBotIds.length === 0) {
						return error("allowedBotIds must be a non-empty array.", 400);
					}
					const allowedBotIds: string[] = [];
					for (const item of body.allowedBotIds) {
						if (typeof item !== "string" || !item.trim()) {
							return error("Each allowedBotId must be a non-empty string.", 400);
						}
						allowedBotIds.push(item.trim());
					}
					let rateLimitPerHour: number | undefined;
					if (body.rateLimitPerHour !== undefined) {
						if (
							typeof body.rateLimitPerHour !== "number" ||
							!Number.isFinite(body.rateLimitPerHour) ||
							body.rateLimitPerHour < 1
						) {
							return error("rateLimitPerHour must be a positive number.", 400);
						}
						rateLimitPerHour = Math.round(body.rateLimitPerHour);
					}
					let maxConcurrent: number | undefined;
					if (body.maxConcurrent !== undefined) {
						if (
							typeof body.maxConcurrent !== "number" ||
							!Number.isFinite(body.maxConcurrent) ||
							body.maxConcurrent < 1
						) {
							return error("maxConcurrent must be a positive number.", 400);
						}
						maxConcurrent = Math.round(body.maxConcurrent);
					}
					let dailyBudgetUsd: number | null | undefined;
					if (body.dailyBudgetUsd !== undefined) {
						if (body.dailyBudgetUsd === null) {
							dailyBudgetUsd = null;
						} else if (
							typeof body.dailyBudgetUsd !== "number" ||
							!Number.isFinite(body.dailyBudgetUsd) ||
							body.dailyBudgetUsd < 0
						) {
							return error("dailyBudgetUsd must be a non-negative number or null.", 400);
						} else {
							dailyBudgetUsd = body.dailyBudgetUsd;
						}
					}
					const created = this.#store.createMcpGrant({
						name,
						allowedActions,
						allowedBotIds,
						...(rateLimitPerHour !== undefined ? { rateLimitPerHour } : {}),
						...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
						...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
					});
					return json(created, 201);
				}
				if (
					route.length === 4 &&
					route[1] === "grants" &&
					route[2] &&
					route[3] === "revoke" &&
					request.method === "POST"
				) {
					const grant = this.#store.revokeMcpGrant(route[2]);
					return grant ? json({ grant }) : error("MCP grant not found.", 404);
				}
				if (route.length === 3 && route[1] === "grants" && route[2] && request.method === "DELETE") {
					const ok = this.#store.deleteMcpGrant(route[2]);
					return json({ ok }, 200);
				}
			}
			return error("Not found.", 404);
		} catch (cause) {
			if (cause instanceof RequestBodyError) return error(cause.message, cause.status);
			if (
				cause instanceof SupervisorHttpError &&
				(cause.status === 400 || cause.status === 404 || cause.status === 409 || cause.status === 413)
			) {
				return error(cause.message, cause.status);
			}
			return error(cause instanceof Error ? cause.message : String(cause), 500);
		}
	}

	#queueControlErrorResponse(cause: unknown): Response {
		if (cause instanceof RequestBodyError) return error(cause.message, cause.status);
		const msg = cause instanceof Error ? cause.message : String(cause);
		if (/not found/i.test(msg)) return error(msg, 404);
		if (/no active|not ready|no longer|only queued runs|different thread|controlling this bot/i.test(msg)) {
			return error(msg, 409);
		}
		if (/required|cannot be empty|only queued foreground|no earlier message|no message content/i.test(msg)) {
			return error(msg, 400);
		}
		throw cause;
	}

	#audit(botId: string, action: string, detail: string, runId: string | null = null): void {
		const entry = this.#store.addAudit(botId, action, "info", detail, runId);
		this.#runtime.events.emit({ type: "audit.created", entry });
	}
}
