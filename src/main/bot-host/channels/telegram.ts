/**
 * Telegram Bot API channel adapter with strict `allowedChatIds` allowlist,
 * formatted briefings & approval inline keyboards, outcome-verified callback
 * query routing, offset persistence, 409 Conflict & 429 Retry-After backoff,
 * and resilient long polling.
 */

import { createHash } from "node:crypto";
import type {
	ChannelActionKind,
	ChannelActionOutcome,
	ChannelInboundCallbacks,
	ChannelSendResult,
	ChannelTestResult,
	FetchLike,
	InboundChannelAction,
	InboundChannelAttachment,
	InboundChannelMessage,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
	TelegramChannelConfig,
} from "./types";

const DEFAULT_API_BASE_URL = "https://api.telegram.org";
const SEND_TIMEOUT_MS = 15_000;
const POLL_TIMEOUT_MS = 35_000;
const DEFAULT_ACTION_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_TIMEOUT_SEC = 25;
const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const DEFAULT_CONFLICT_BACKOFF_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 2;
const DEFAULT_MAX_OUTBOUND_RETRY_AFTER_SEC = 60;
const DEFAULT_MAX_CONCURRENT_MESSAGES = 16;
const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 2_000;
const TELEGRAM_MAX_TEXT_CHARS = 3_900;
const TELEGRAM_MAX_CALLBACK_BYTES = 64;
const TELEGRAM_MAX_CALLBACK_ACK_CHARS = 190;
const TELEGRAM_CLOUD_GETFILE_HARD_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_INBOUND_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_HUMAN_REQUEST_SHORT_KEYS = 500;
const VOICE_PLACEHOLDER_TEXT = "[Voice message received via Telegram]";
const MEDIA_PLACEHOLDER_TEXT = "[Media attachment received via Telegram]";

export const TELEGRAM_BOT_COMMANDS: ReadonlyArray<{ command: string; description: string }> = [
	{ command: "status", description: "Show bot host status and active runs" },
	{ command: "bots", description: "List available bots" },
	{ command: "stop", description: "Stop the active run" },
	{ command: "new", description: "Start a fresh conversation session" },
	{ command: "help", description: "Show available commands" },
];

interface TelegramInlineKeyboardButton {
	text: string;
	callback_data: string;
}

interface TelegramInlineKeyboardMarkup {
	inline_keyboard: TelegramInlineKeyboardButton[][];
}

interface TelegramApiResponse<T> {
	ok?: boolean;
	result?: T;
	description?: string;
	error_code?: number;
	parameters?: {
		retry_after?: number;
	};
}

interface TelegramUser {
	id: number;
	username?: string;
	first_name?: string;
	last_name?: string;
}

interface TelegramChat {
	id: number;
}

interface TelegramPhotoSize {
	file_id: string;
	file_size?: number;
	width?: number;
	height?: number;
}

interface TelegramDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVoice {
	file_id: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAudio {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramFileInfo {
	file_id: string;
	file_size?: number;
	file_path?: string;
}

interface TelegramMessage {
	message_id: number;
	date?: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	photo?: TelegramPhotoSize[];
	document?: TelegramDocument;
	voice?: TelegramVoice;
	audio?: TelegramAudio;
}

interface TelegramCallbackQuery {
	id: string;
	from: TelegramUser;
	message?: TelegramMessage;
	data?: string;
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	callback_query?: TelegramCallbackQuery;
}

export interface TelegramAdapterOptions {
	callbacks?: ChannelInboundCallbacks;
	fetchImpl?: FetchLike;
	backoffBaseMs?: number;
	backoffMaxMs?: number;
	conflictBackoffMs?: readonly number[];
	maxRateLimitRetries?: number;
	maxOutboundRetryAfterSec?: number;
	rateLimitJitterMs?: number;
	actionTimeoutMs?: number;
	maxConcurrentMessages?: number;
	stopDrainTimeoutMs?: number;
	initialOffset?: number;
	onOffsetChange?: (offset: number) => void | Promise<void>;
	maxMediaBytes?: number;
	sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sliceSafeCodeUnits(text: string, maxLen: number): string {
	if (maxLen <= 0) return "";
	if (text.length <= maxLen) return text;
	let end = maxLen;
	// Avoid splitting a UTF-16 surrogate pair.
	const lastCode = text.charCodeAt(end - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		end -= 1;
	}
	return text.slice(0, Math.max(0, end));
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= 1) return sliceSafeCodeUnits(text, maxChars);
	return `${sliceSafeCodeUnits(text, maxChars - 1)}…`;
}

/**
 * Truncate plain text BEFORE HTML escaping so the escaped output never exceeds
 * `maxEscapedChars` and never splits an HTML tag or `&amp;`/`&lt;`/`&gt;` entity.
 */
function truncatePlainForHtml(plain: string, maxEscapedChars: number): string {
	if (maxEscapedChars <= 0) return "";
	const fullEscaped = escapeHtml(plain);
	if (fullEscaped.length <= maxEscapedChars) return fullEscaped;
	if (maxEscapedChars === 1) return "…";
	let lo = 0;
	let hi = plain.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const candidate = escapeHtml(truncateText(plain, mid));
		if (candidate.length <= maxEscapedChars) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	return escapeHtml(truncateText(plain, lo));
}

/**
 * Split long plain text into Telegram-safe chunks (`<= maxChars`), preferring
 * paragraph (`\n\n`), line (`\n`), and word boundaries over mid-word cuts.
 */
export function chunkTelegramText(text: string, maxChars = TELEGRAM_MAX_TEXT_CHARS): string[] {
	const limit = Math.max(1, Math.floor(maxChars));
	if (text.length <= limit) return [text];
	const chunks: string[] = [];
	let remaining = text;
	const minBreak = Math.max(1, Math.floor(limit * 0.5));
	while (remaining.length > limit) {
		const window = sliceSafeCodeUnits(remaining, limit);
		let splitIdx = -1;
		const paraIdx = window.lastIndexOf("\n\n");
		if (paraIdx >= minBreak) {
			splitIdx = paraIdx + 2;
		} else {
			const nlIdx = window.lastIndexOf("\n");
			if (nlIdx >= minBreak) {
				splitIdx = nlIdx + 1;
			} else {
				let wsIdx = -1;
				for (let i = window.length - 1; i >= minBreak; i -= 1) {
					const ch = window[i]!;
					if (ch === " " || ch === "\t") {
						wsIdx = i + 1;
						break;
					}
				}
				splitIdx = wsIdx >= minBreak ? wsIdx : window.length;
			}
		}
		if (splitIdx <= 0) splitIdx = window.length;
		const piece = remaining.slice(0, splitIdx).trimEnd();
		if (piece.length > 0) {
			chunks.push(piece);
		}
		remaining = remaining.slice(splitIdx).replace(/^[ \t]+/, "");
		if (remaining.startsWith("\n")) {
			remaining = remaining.replace(/^\n+/, "");
		}
	}
	if (remaining.length > 0) {
		chunks.push(remaining);
	}
	return chunks.length > 0 ? chunks : [truncateText(text, limit)];
}

function isTelegramHtmlParseError(res: TelegramCallResult<unknown>): boolean {
	if (res.statusCode !== 400 && res.errorCode !== 400) return false;
	const desc = (res.error ?? "").toLowerCase();
	return (
		desc.includes("can't parse entities") ||
		desc.includes("parse entities") ||
		desc.includes("unsupported start tag") ||
		desc.includes("unexpected end tag") ||
		desc.includes("unclosed")
	);
}

function fitCallbackData(prefix: string, targetId: string): string {
	const encoder = new TextEncoder();
	const prefixBytes = encoder.encode(prefix).byteLength;
	const maxTargetBytes = Math.max(0, TELEGRAM_MAX_CALLBACK_BYTES - prefixBytes);
	let id = targetId;
	while (encoder.encode(id).byteLength > maxTargetBytes && id.length > 0) {
		id = id.slice(0, -1);
	}
	return `${prefix}${id}`;
}

export function formatHumanRequestCallbackData(shortKey: string, act: "ack" | "done" | "dismiss"): string {
	return fitCallbackData(`hr:${shortKey}:`, act);
}

export function isSafeTelegramFilePath(filePath: string): boolean {
	const trimmed = filePath.trim();
	if (!trimmed || trimmed.length > 512) return false;
	if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
		return false;
	}
	if (trimmed.includes("://") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
		return false;
	}
	const segments = trimmed.split("/");
	return segments.every(seg => seg.length > 0 && seg !== "." && seg !== "..");
}

export function parseTelegramCallbackData(data: string): { action: ChannelActionKind; targetId: string } | null {
	const hrMatch = /^hr:([A-Za-z0-9_-]{1,40}):(ack|done|dismiss)$/.exec(data.trim());
	if (hrMatch) {
		const shortKey = hrMatch[1]!;
		const verb = hrMatch[2]!;
		const action: ChannelActionKind =
			verb === "done" ? "human_request_done" : verb === "dismiss" ? "human_request_dismiss" : "human_request_ack";
		return { action, targetId: shortKey };
	}
	const prefixes: ReadonlyArray<{ prefix: string; action: ChannelActionKind }> = [
		{ prefix: "bf:up:", action: "briefing_up" },
		{ prefix: "bf:down:", action: "briefing_down" },
		{ prefix: "br:up:", action: "briefing_up" },
		{ prefix: "br:down:", action: "briefing_down" },
		{ prefix: "ap:ok:", action: "approve" },
		{ prefix: "ap:no:", action: "reject" },
		{ prefix: "approve:", action: "approve" },
		{ prefix: "reject:", action: "reject" },
	];
	for (const entry of prefixes) {
		if (data.startsWith(entry.prefix)) {
			const targetId = data.slice(entry.prefix.length).trim();
			if (targetId.length === 0) return null;
			return { action: entry.action, targetId };
		}
	}
	return null;
}

function callbackSuccessLabel(action: ChannelActionKind): string {
	switch (action) {
		case "briefing_up":
			return "👍 已记录正向反馈";
		case "briefing_down":
			return "👎 已记录，将减少此类推送";
		case "approve":
			return "✅ 已批准";
		case "reject":
			return "❌ 已拒绝";
		case "human_request_ack":
			return "👀 已确认收到";
		case "human_request_done":
			return "✅ 已标记完成";
		case "human_request_dismiss":
			return "✖️ 已忽略";
	}
}

function formatBriefingPlainText(payload: OutboundBriefingPayload): string {
	const badge =
		payload.tier === "urgent" ? "🚨 [URGENT]" : payload.tier === "proactive" ? "✨ [PROACTIVE]" : "📋 [DIGEST]";
	const lines: string[] = [`${badge} ${payload.title}`, `From ${payload.botName}`, "", payload.summary];
	const trimmedBody = payload.bodyMd.trim();
	if (trimmedBody && trimmedBody !== payload.summary.trim()) {
		lines.push("", trimmedBody);
	}
	if (payload.speculativeBranch) {
		lines.push("", `🌿 Branch: ${payload.speculativeBranch}`);
	}
	if (payload.url) {
		lines.push(`🔗 ${payload.url}`);
	}
	return truncateText(lines.join("\n"), TELEGRAM_MAX_TEXT_CHARS);
}

function formatBriefingHtml(payload: OutboundBriefingPayload): string {
	const badge =
		payload.tier === "urgent" ? "🚨 [URGENT]" : payload.tier === "proactive" ? "✨ [PROACTIVE]" : "📋 [DIGEST]";
	const headerTitle = `<b>${badge} ${truncatePlainForHtml(payload.title, 250)}</b>`;
	const headerBot = `<i>From ${truncatePlainForHtml(payload.botName, 120)}</i>`;
	const footerLines: string[] = [];
	if (payload.speculativeBranch) {
		footerLines.push("", `🌿 Branch: <code>${truncatePlainForHtml(payload.speculativeBranch, 200)}</code>`);
	}
	if (payload.url) {
		footerLines.push(`🔗 ${truncatePlainForHtml(payload.url, 400)}`);
	}
	const footerText = footerLines.join("\n");
	const prefixText = `${headerTitle}\n${headerBot}\n\n`;
	const footerOverhead = footerText ? footerText.length + 1 : 0;
	const available = Math.max(0, TELEGRAM_MAX_TEXT_CHARS - prefixText.length - footerOverhead);

	const trimmedBody = payload.bodyMd.trim();
	const hasDistinctBody = Boolean(trimmedBody && trimmedBody !== payload.summary.trim());
	let contentPart = "";
	if (!hasDistinctBody) {
		contentPart = truncatePlainForHtml(payload.summary, available);
	} else {
		const summaryBudget = Math.min(available, Math.max(200, Math.floor(available * 0.4)));
		const summaryHtml = truncatePlainForHtml(payload.summary, summaryBudget);
		const bodyBudget = available - summaryHtml.length - 2; // "\n\n"
		if (bodyBudget > 20) {
			const bodyHtml = truncatePlainForHtml(trimmedBody, bodyBudget);
			contentPart = `${summaryHtml}\n\n${bodyHtml}`;
		} else {
			contentPart = truncatePlainForHtml(payload.summary, available);
		}
	}
	return footerText ? `${prefixText}${contentPart}\n${footerText}` : `${prefixText}${contentPart}`;
}

function formatApprovalPlainText(payload: OutboundApprovalPayload): string {
	const taintTag = payload.tainted ? " ⚠️ [TAINTED SOURCE]" : "";
	const lines: string[] = [
		`🔐 Approval Needed${taintTag}`,
		payload.title,
		`Bot: ${payload.botName} · Risk: ${payload.riskCategory}`,
		"",
		payload.actionSummary,
	];
	if (payload.speculativeBranch) {
		lines.push("", `🌿 Branch: ${payload.speculativeBranch}`);
	}
	return truncateText(lines.join("\n"), TELEGRAM_MAX_TEXT_CHARS);
}

function formatApprovalHtml(payload: OutboundApprovalPayload): string {
	const taintTag = payload.tainted ? " ⚠️ [TAINTED SOURCE]" : "";
	const headerLines = [
		`<b>🔐 Approval Needed${taintTag}</b>`,
		`<b>${truncatePlainForHtml(payload.title, 250)}</b>`,
		`<i>Bot: ${truncatePlainForHtml(payload.botName, 120)} · Risk: ${truncatePlainForHtml(payload.riskCategory, 80)}</i>`,
	];
	const footerText = payload.speculativeBranch
		? `\n\n🌿 Branch: <code>${truncatePlainForHtml(payload.speculativeBranch, 200)}</code>`
		: "";
	const prefixText = `${headerLines.join("\n")}\n\n`;
	const available = Math.max(0, TELEGRAM_MAX_TEXT_CHARS - prefixText.length - footerText.length);
	const summaryHtml = truncatePlainForHtml(payload.actionSummary, available);
	return `${prefixText}${summaryHtml}${footerText}`;
}

function formatHumanRequestPlainText(payload: OutboundHumanRequestPayload): string {
	const lines: string[] = [
		`🙋 Needs Your Input · ${payload.title}`,
		`Bot: ${payload.botName}${payload.kind ? ` · ${payload.kind}` : ""}`,
		"",
		payload.prompt,
	];
	if (payload.url) {
		lines.push("", `🔗 ${payload.url}`);
	}
	return truncateText(lines.join("\n"), TELEGRAM_MAX_TEXT_CHARS);
}

function formatHumanRequestHtml(payload: OutboundHumanRequestPayload): string {
	const headerLines = [
		`<b>🙋 Needs Your Input · ${truncatePlainForHtml(payload.title, 250)}</b>`,
		`<i>Bot: ${truncatePlainForHtml(payload.botName, 120)}${payload.kind ? ` · ${truncatePlainForHtml(payload.kind, 60)}` : ""}</i>`,
	];
	const footerText = payload.url ? `\n\n🔗 ${truncatePlainForHtml(payload.url, 400)}` : "";
	const prefixText = `${headerLines.join("\n")}\n\n`;
	const available = Math.max(0, TELEGRAM_MAX_TEXT_CHARS - prefixText.length - footerText.length);
	const bodyHtml = truncatePlainForHtml(payload.prompt, available);
	return `${prefixText}${bodyHtml}${footerText}`;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	const deferred = Promise.withResolvers<void>();
	const onAbort = (): void => {
		clearTimeout(timer);
		deferred.resolve();
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		deferred.resolve();
	}, ms);
	timer.unref?.();
	signal?.addEventListener("abort", onAbort, { once: true });
	return deferred.promise;
}

function formatSenderName(user?: TelegramUser): string | undefined {
	if (!user) return undefined;
	const full = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
	if (full) return full;
	return user.username ? `@${user.username}` : undefined;
}

function parseRetryAfterHeaderSec(headerValue: string | null): number | undefined {
	if (!headerValue) return undefined;
	const trimmed = headerValue.trim();
	if (!trimmed) return undefined;
	const numeric = Number(trimmed);
	if (Number.isFinite(numeric) && numeric > 0) {
		return numeric;
	}
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs)) {
		const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
		if (deltaSec > 0) return deltaSec;
	}
	return undefined;
}

interface TelegramCallResult<T> {
	ok: boolean;
	result?: T;
	error?: string;
	statusCode?: number;
	errorCode?: number;
	retryAfterSec?: number;
}

export class TelegramChannelAdapter implements MessagingChannelAdapter {
	readonly id: string;
	readonly kind = "telegram" as const;

	#botToken: string;
	#apiBaseUrl: string;
	#allowedChatIds: Set<string>;
	#pollTimeoutSec: number;
	#allowApprovals: boolean;
	#allowInboundCommands: boolean;
	#callbacks: ChannelInboundCallbacks;
	#fetchImpl: FetchLike;
	#backoffBaseMs: number;
	#backoffMaxMs: number;
	#conflictBackoffMs: readonly number[];
	#maxRateLimitRetries: number;
	#maxOutboundRetryAfterSec: number;
	#rateLimitJitterMs?: number;
	#actionTimeoutMs: number;
	#maxConcurrentMessages: number;
	#stopDrainTimeoutMs: number;
	#maxMediaBytes: number;
	#onOffsetChange?: (offset: number) => void | Promise<void>;
	#sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;

	#running = false;
	#offset = 0;
	#stopAbort = new AbortController();
	#pollAbort: AbortController | null = null;
	#pollLoopPromise: Promise<void> | null = null;
	#inFlightTasks = new Set<Promise<void>>();
	#chatQueues = new Map<string, Promise<void>>();
	#activeMessageTasks = 0;
	#messageSlotWaiters: Array<() => void> = [];
	#humanRequestIdsByShortKey = new Map<string, string>();
	#commandsRegistered = false;
	#lastError?: string;

	constructor(config: TelegramChannelConfig, options: TelegramAdapterOptions = {}) {
		this.id = config.id;
		this.#botToken = config.botToken.trim();
		this.#apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
		this.#allowedChatIds = new Set(config.allowedChatIds.map(id => id.trim()).filter(id => id.length > 0));
		const rawPollSec = config.pollTimeoutSec ?? DEFAULT_POLL_TIMEOUT_SEC;
		this.#pollTimeoutSec = Number.isFinite(rawPollSec) ? Math.max(1, Math.min(25, Math.floor(rawPollSec))) : 25;
		this.#allowApprovals = config.allowApprovals !== false;
		this.#allowInboundCommands = config.allowInboundCommands !== false;
		this.#callbacks = options.callbacks ?? {};
		this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.#backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
		this.#backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
		this.#conflictBackoffMs =
			options.conflictBackoffMs && options.conflictBackoffMs.length > 0
				? options.conflictBackoffMs
				: DEFAULT_CONFLICT_BACKOFF_MS;
		this.#maxRateLimitRetries =
			typeof options.maxRateLimitRetries === "number" &&
			Number.isFinite(options.maxRateLimitRetries) &&
			options.maxRateLimitRetries >= 0
				? Math.floor(options.maxRateLimitRetries)
				: DEFAULT_MAX_RATE_LIMIT_RETRIES;
		this.#maxOutboundRetryAfterSec =
			typeof options.maxOutboundRetryAfterSec === "number" &&
			Number.isFinite(options.maxOutboundRetryAfterSec) &&
			options.maxOutboundRetryAfterSec > 0
				? options.maxOutboundRetryAfterSec
				: DEFAULT_MAX_OUTBOUND_RETRY_AFTER_SEC;
		this.#rateLimitJitterMs =
			typeof options.rateLimitJitterMs === "number" &&
			Number.isFinite(options.rateLimitJitterMs) &&
			options.rateLimitJitterMs >= 0
				? options.rateLimitJitterMs
				: undefined;
		this.#actionTimeoutMs =
			typeof options.actionTimeoutMs === "number" &&
			Number.isFinite(options.actionTimeoutMs) &&
			options.actionTimeoutMs > 0
				? options.actionTimeoutMs
				: DEFAULT_ACTION_TIMEOUT_MS;
		this.#maxConcurrentMessages =
			typeof options.maxConcurrentMessages === "number" &&
			Number.isFinite(options.maxConcurrentMessages) &&
			options.maxConcurrentMessages > 0
				? Math.floor(options.maxConcurrentMessages)
				: DEFAULT_MAX_CONCURRENT_MESSAGES;
		this.#stopDrainTimeoutMs =
			typeof options.stopDrainTimeoutMs === "number" &&
			Number.isFinite(options.stopDrainTimeoutMs) &&
			options.stopDrainTimeoutMs >= 0
				? Math.floor(options.stopDrainTimeoutMs)
				: DEFAULT_STOP_DRAIN_TIMEOUT_MS;
		const requestedMaxMedia =
			typeof options.maxMediaBytes === "number" &&
			Number.isFinite(options.maxMediaBytes) &&
			options.maxMediaBytes > 0
				? Math.floor(options.maxMediaBytes)
				: DEFAULT_MAX_INBOUND_MEDIA_BYTES;
		this.#maxMediaBytes = Math.min(TELEGRAM_CLOUD_GETFILE_HARD_MAX_BYTES, requestedMaxMedia);
		if (
			typeof options.initialOffset === "number" &&
			Number.isFinite(options.initialOffset) &&
			options.initialOffset > 0
		) {
			this.#offset = Math.floor(options.initialOffset);
		}
		this.#onOffsetChange = options.onOffsetChange;
		this.#sleepImpl = options.sleepImpl ?? defaultAbortableSleep;
	}

	get isRunning(): boolean {
		return this.#running;
	}

	get offset(): number {
		return this.#offset;
	}

	get lastError(): string | undefined {
		return this.#lastError;
	}

	async start(): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		if (this.#stopAbort.signal.aborted) {
			this.#stopAbort = new AbortController();
		}
		this.#pollAbort = new AbortController();
		if (!this.#commandsRegistered && this.#botToken) {
			this.#commandsRegistered = true;
			void this.#registerBotCommands(this.#stopAbort.signal);
		}
		this.#pollLoopPromise = this.#pollLoop(this.#pollAbort.signal);
	}

	async #registerBotCommands(signal: AbortSignal): Promise<void> {
		try {
			await this.#callApi("setMyCommands", { commands: TELEGRAM_BOT_COMMANDS }, SEND_TIMEOUT_MS, signal);
		} catch {
			// Fail-open: command registration is cosmetic and must never disrupt polling.
		}
	}

	#registerHumanRequestShortKey(requestId: string): string {
		const shortKey = createHash("sha256").update(requestId).digest("base64url").slice(0, 10);
		if (this.#humanRequestIdsByShortKey.has(shortKey)) {
			// Refresh LRU position.
			this.#humanRequestIdsByShortKey.delete(shortKey);
		}
		this.#humanRequestIdsByShortKey.set(shortKey, requestId);
		while (this.#humanRequestIdsByShortKey.size > MAX_HUMAN_REQUEST_SHORT_KEYS) {
			const oldest = this.#humanRequestIdsByShortKey.keys().next().value;
			if (!oldest) break;
			this.#humanRequestIdsByShortKey.delete(oldest);
		}
		return shortKey;
	}

	async stop(): Promise<void> {
		if (!this.#running && !this.#pollLoopPromise && this.#inFlightTasks.size === 0) return;
		this.#running = false;
		this.#stopAbort.abort();
		this.#pollAbort?.abort();
		const loop = this.#pollLoopPromise;
		this.#pollLoopPromise = null;
		this.#pollAbort = null;
		if (loop) {
			await loop;
		}
		if (this.#inFlightTasks.size > 0 && this.#stopDrainTimeoutMs > 0) {
			const drainTimer = Promise.withResolvers<void>();
			const timer = setTimeout(() => {
				drainTimer.resolve();
			}, this.#stopDrainTimeoutMs);
			timer.unref?.();
			try {
				await Promise.race([Promise.allSettled([...this.#inFlightTasks]), drainTimer.promise]);
			} finally {
				clearTimeout(timer);
			}
		}
	}

	async sendBriefing(payload: OutboundBriefingPayload, signal?: AbortSignal): Promise<ChannelSendResult> {
		const html = formatBriefingHtml(payload);
		const plainFallback = formatBriefingPlainText(payload);
		const replyMarkup: TelegramInlineKeyboardMarkup = {
			inline_keyboard: [
				[
					{ text: "👍 有用", callback_data: fitCallbackData("bf:up:", payload.briefingId) },
					{ text: "👎 少推这类", callback_data: fitCallbackData("bf:down:", payload.briefingId) },
				],
			],
		};
		return this.#broadcastMessage(html, "HTML", replyMarkup, plainFallback, signal);
	}

	async sendApproval(
		payload: OutboundApprovalPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const html = formatApprovalHtml(payload);
		const plainFallback = formatApprovalPlainText(payload);
		const replyMarkup: TelegramInlineKeyboardMarkup = {
			inline_keyboard: [
				[
					{ text: "✅ 批准执行", callback_data: fitCallbackData("ap:ok:", payload.approvalId) },
					{ text: "❌ 拒绝", callback_data: fitCallbackData("ap:no:", payload.approvalId) },
				],
			],
		};
		const normalized = chatId?.trim();
		if (normalized) {
			if (!this.#allowedChatIds.has(normalized)) {
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error: "Target chatId is not in allowedChatIds",
					statusCode: 403,
				};
			}
			return this.#sendSingleMessage(normalized, html, "HTML", replyMarkup, plainFallback, signal);
		}
		return this.#broadcastMessage(html, "HTML", replyMarkup, plainFallback, signal);
	}

	async sendHumanRequest(
		payload: OutboundHumanRequestPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const html = formatHumanRequestHtml(payload);
		const plainFallback = formatHumanRequestPlainText(payload);
		const shortKey = this.#registerHumanRequestShortKey(payload.requestId);
		const replyMarkup: TelegramInlineKeyboardMarkup = {
			inline_keyboard: [
				[
					{ text: "✅ 已完成", callback_data: formatHumanRequestCallbackData(shortKey, "done") },
					{ text: "👀 已收到", callback_data: formatHumanRequestCallbackData(shortKey, "ack") },
					{ text: "✖️ 忽略", callback_data: formatHumanRequestCallbackData(shortKey, "dismiss") },
				],
			],
		};
		const normalized = chatId?.trim();
		if (normalized) {
			if (!this.#allowedChatIds.has(normalized)) {
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error: "Target chatId is not in allowedChatIds",
					statusCode: 403,
				};
			}
			return this.#sendSingleMessage(normalized, html, "HTML", replyMarkup, plainFallback, signal);
		}
		return this.#broadcastMessage(html, "HTML", replyMarkup, plainFallback, signal);
	}

	async sendText(text: string, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult> {
		const chunks = chunkTelegramText(text, TELEGRAM_MAX_TEXT_CHARS);
		if (chatId !== undefined) {
			const normalized = chatId.trim();
			if (!this.#allowedChatIds.has(normalized)) {
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error: "Target chatId is not in allowedChatIds",
					statusCode: 403,
				};
			}
			return this.#sendChunkedToChat(normalized, chunks, signal);
		}
		if (this.#allowedChatIds.size === 0) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "No allowedChatIds configured",
				statusCode: 400,
			};
		}
		const errors: string[] = [];
		let lastStatusCode: number | undefined;
		for (const targetChatId of this.#allowedChatIds) {
			if (signal?.aborted || this.#stopAbort.signal.aborted) {
				errors.push(`chat ${targetChatId}: delivery aborted`);
				break;
			}
			const res = await this.#sendChunkedToChat(targetChatId, chunks, signal);
			if (res.statusCode !== undefined) lastStatusCode = res.statusCode;
			if (!res.ok) {
				errors.push(`chat ${targetChatId}: ${res.error ?? "send failed"}`);
			}
		}
		if (errors.length > 0) {
			const combined = errors.join("; ");
			this.#lastError = combined;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: combined,
				...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
			};
		}
		return {
			ok: true,
			channelId: this.id,
			kind: this.kind,
			...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
		};
	}

	async #sendChunkedToChat(
		chatId: string,
		chunks: readonly string[],
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		let lastStatusCode: number | undefined;
		for (const chunk of chunks) {
			if (signal?.aborted || this.#stopAbort.signal.aborted) {
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error: "Telegram send aborted",
				};
			}
			const res = await this.#sendSingleMessage(chatId, chunk, undefined, undefined, undefined, signal);
			if (res.statusCode !== undefined) lastStatusCode = res.statusCode;
			if (!res.ok) return res;
		}
		return {
			ok: true,
			channelId: this.id,
			kind: this.kind,
			...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
		};
	}

	async testConnection(): Promise<ChannelTestResult> {
		const startedAt = Date.now();
		if (!this.#botToken) {
			return { ok: false, message: "Telegram botToken is empty", latencyMs: 0 };
		}
		const res = await this.#callApi<TelegramUser>("getMe", undefined, SEND_TIMEOUT_MS);
		if (!res.ok || !res.result) {
			return { ok: false, message: res.error ?? "Telegram getMe failed", latencyMs: Date.now() - startedAt };
		}
		const handle = res.result.username ? `@${res.result.username}` : String(res.result.id);
		const displayName = res.result.first_name ? ` (${res.result.first_name})` : "";
		if (this.#allowedChatIds.size === 0) {
			return {
				ok: true,
				message: `Connected as ${handle}${displayName} (no allowedChatIds configured; delivery not tested)`,
				latencyMs: Date.now() - startedAt,
			};
		}
		const deliveryRes = await this.#broadcastMessage(`OMP Chief of Staff connection test (${handle}).`);
		const latencyMs = Date.now() - startedAt;
		if (!deliveryRes.ok) {
			return {
				ok: false,
				message: `Authenticated as ${handle}${displayName}, but test message delivery failed: ${deliveryRes.error ?? "sendMessage failed"}`,
				latencyMs,
			};
		}
		return {
			ok: true,
			message: `Connected as ${handle}${displayName} · Test message delivered to ${this.#allowedChatIds.size} chat(s)`,
			latencyMs,
		};
	}

	/**
	 * Process a single Telegram update enforcing the `allowedChatIds` allowlist.
	 * Exposed so unit tests and webhook-bridged callers can feed updates directly.
	 */
	async processUpdate(update: TelegramUpdate): Promise<void> {
		if (typeof update.update_id === "number" && update.update_id >= this.#offset) {
			this.#offset = update.update_id + 1;
			await this.#notifyOffsetChange(this.#offset);
		}
		await this.#processUpdateInternal(update);
	}

	async #processUpdateInternal(update: TelegramUpdate): Promise<void> {
		if (typeof update.update_id === "number" && update.update_id >= this.#offset) {
			this.#offset = update.update_id + 1;
		}

		if (update.callback_query) {
			await this.#handleCallbackQuery(update.callback_query);
			return;
		}

		if (update.message) {
			await this.#handleMessage(update.message);
		}
	}

	#trackInFlightTask(run: () => Promise<void>): Promise<void> {
		const task = (async () => {
			try {
				await run();
			} catch (err) {
				this.#lastError = this.#sanitizeError(err);
			}
		})();
		this.#inFlightTasks.add(task);
		void task.finally(() => {
			this.#inFlightTasks.delete(task);
		});
		return task;
	}

	async #acquireMessageSlot(): Promise<void> {
		if (this.#activeMessageTasks < this.#maxConcurrentMessages) {
			this.#activeMessageTasks += 1;
			return;
		}
		const waiter = Promise.withResolvers<void>();
		this.#messageSlotWaiters.push(waiter.resolve);
		await waiter.promise;
	}

	#releaseMessageSlot(): void {
		const next = this.#messageSlotWaiters.shift();
		if (next) {
			// Transfer the active slot directly to the next queued waiter.
			next();
			return;
		}
		this.#activeMessageTasks = Math.max(0, this.#activeMessageTasks - 1);
	}

	#dispatchUpdateNonBlocking(update: TelegramUpdate): void {
		// Callback queries (approve / reject / briefing feedback) ALWAYS run immediately in parallel,
		// never queued behind an active LLM turn in #chatQueues and never blocking #pollLoop.
		if (update.callback_query) {
			const query = update.callback_query;
			void this.#trackInFlightTask(() => this.#handleCallbackQuery(query));
			return;
		}

		if (update.message) {
			const message = update.message;
			const chatId = String(message.chat?.id ?? "");
			if (!this.#allowedChatIds.has(chatId) || !this.#allowInboundCommands) {
				return;
			}
			const prev = this.#chatQueues.get(chatId);
			const next = this.#trackInFlightTask(async () => {
				if (prev) {
					await prev;
				}
				if (!this.#running || this.#stopAbort.signal.aborted) {
					return;
				}
				await this.#acquireMessageSlot();
				try {
					if (!this.#running || this.#stopAbort.signal.aborted) {
						return;
					}
					await this.#handleMessage(message);
				} finally {
					this.#releaseMessageSlot();
				}
			});
			this.#chatQueues.set(chatId, next);
			void next.finally(() => {
				if (this.#chatQueues.get(chatId) === next) {
					this.#chatQueues.delete(chatId);
				}
			});
		}
	}

	async #notifyOffsetChange(offset: number): Promise<void> {
		if (!this.#onOffsetChange) return;
		try {
			await this.#onOffsetChange(offset);
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
		}
	}

	async #handleMessage(message: TelegramMessage): Promise<void> {
		const chatId = String(message.chat?.id ?? "");
		if (!this.#allowedChatIds.has(chatId)) {
			// Strict allowlist: silently drop unauthorized chats.
			return;
		}

		if (!this.#allowInboundCommands) {
			// Channel policy disables inbound text/voice commands while keeping callbacks active.
			return;
		}

		const rawText = (message.text ?? message.caption ?? "").trim();
		const mediaFileId = message.voice?.file_id ?? message.audio?.file_id;
		const voiceUrl = mediaFileId ? `telegram-file:${mediaFileId}` : undefined;
		const mediaCandidate = this.#extractInboundMediaCandidate(message);
		if (!rawText && !voiceUrl && !mediaCandidate) return;

		let attachments: InboundChannelAttachment[] | undefined;
		if (mediaCandidate) {
			if (mediaCandidate.declaredSize !== undefined && mediaCandidate.declaredSize > this.#maxMediaBytes) {
				const sizeMb = (mediaCandidate.declaredSize / (1024 * 1024)).toFixed(1);
				const maxMb = (this.#maxMediaBytes / (1024 * 1024)).toFixed(1);
				await this.#sendSingleMessage(
					chatId,
					`⚠️ Attachment "${mediaCandidate.name}" is too large (${sizeMb} MiB; max ${maxMb} MiB). Please send a smaller file.`,
				);
				if (!rawText && !voiceUrl) return;
			} else {
				const downloaded = await this.#downloadTelegramMedia(mediaCandidate, chatId);
				if (downloaded) {
					attachments = [downloaded];
				}
			}
		}

		const text = rawText || (voiceUrl ? VOICE_PLACEHOLDER_TEXT : MEDIA_PLACEHOLDER_TEXT);

		const inbound: InboundChannelMessage = {
			channelId: this.id,
			kind: this.kind,
			senderId: String(message.from?.id ?? chatId),
			senderName: formatSenderName(message.from),
			chatId,
			text,
			...(voiceUrl ? { voiceUrl } : {}),
			...(attachments && attachments.length > 0 ? { attachments } : {}),
			receivedAt:
				typeof message.date === "number" ? new Date(message.date * 1000).toISOString() : new Date().toISOString(),
		};

		try {
			await this.#callbacks.onMessage?.(inbound);
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
		}
	}

	#extractInboundMediaCandidate(message: TelegramMessage): {
		fileId: string;
		kind: "image" | "file" | "audio";
		name: string;
		mimeType: string;
		declaredSize?: number;
	} | null {
		if (Array.isArray(message.photo) && message.photo.length > 0) {
			// Pick the highest-resolution photo within the configured size cap (falling back to largest so oversize notice fires).
			const sorted = [...message.photo].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0));
			const chosen = sorted.find(p => p.file_size === undefined || p.file_size <= this.#maxMediaBytes) ?? sorted[0]!;
			return {
				fileId: chosen.file_id,
				kind: "image",
				name: `telegram-photo-${message.message_id}.jpg`,
				mimeType: "image/jpeg",
				...(typeof chosen.file_size === "number" ? { declaredSize: chosen.file_size } : {}),
			};
		}
		if (message.document?.file_id) {
			const mime = message.document.mime_type?.trim() || "application/octet-stream";
			const name = message.document.file_name?.trim() || `telegram-file-${message.message_id}`;
			return {
				fileId: message.document.file_id,
				kind: mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : "file",
				name,
				mimeType: mime,
				...(typeof message.document.file_size === "number" ? { declaredSize: message.document.file_size } : {}),
			};
		}
		if (message.voice?.file_id) {
			return {
				fileId: message.voice.file_id,
				kind: "audio",
				name: `telegram-voice-${message.message_id}.ogg`,
				mimeType: message.voice.mime_type?.trim() || "audio/ogg",
				...(typeof message.voice.file_size === "number" ? { declaredSize: message.voice.file_size } : {}),
			};
		}
		if (message.audio?.file_id) {
			return {
				fileId: message.audio.file_id,
				kind: "audio",
				name: message.audio.file_name?.trim() || `telegram-audio-${message.message_id}.mp3`,
				mimeType: message.audio.mime_type?.trim() || "audio/mpeg",
				...(typeof message.audio.file_size === "number" ? { declaredSize: message.audio.file_size } : {}),
			};
		}
		return null;
	}

	async #downloadTelegramMedia(
		candidate: {
			fileId: string;
			kind: "image" | "file" | "audio";
			name: string;
			mimeType: string;
			declaredSize?: number;
		},
		chatId: string,
	): Promise<InboundChannelAttachment | null> {
		if (!this.#botToken) return null;
		const metaRes = await this.#callApi<TelegramFileInfo>("getFile", { file_id: candidate.fileId }, SEND_TIMEOUT_MS);
		if (!metaRes.ok || !metaRes.result || typeof metaRes.result.file_path !== "string") {
			return null;
		}
		const filePath = metaRes.result.file_path.trim();
		if (!isSafeTelegramFilePath(filePath)) {
			this.#lastError = "Rejected unsafe Telegram file_path from getFile";
			return null;
		}
		if (typeof metaRes.result.file_size === "number" && metaRes.result.file_size > this.#maxMediaBytes) {
			const sizeMb = (metaRes.result.file_size / (1024 * 1024)).toFixed(1);
			const maxMb = (this.#maxMediaBytes / (1024 * 1024)).toFixed(1);
			await this.#sendSingleMessage(
				chatId,
				`⚠️ Attachment "${candidate.name}" is too large (${sizeMb} MiB; max ${maxMb} MiB). Please send a smaller file.`,
			);
			return null;
		}

		const encodedPath = filePath
			.split("/")
			.map(seg => encodeURIComponent(seg))
			.join("/");
		const downloadUrl = `${this.#apiBaseUrl}/file/bot${this.#botToken}/${encodedPath}`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
		timer.unref?.();
		try {
			const res = await this.#fetchImpl(downloadUrl, { method: "GET", signal: controller.signal });
			if (!res.ok) return null;
			const contentLength = Number(res.headers.get("content-length") ?? "");
			if (Number.isFinite(contentLength) && contentLength > this.#maxMediaBytes) {
				const sizeMb = (contentLength / (1024 * 1024)).toFixed(1);
				const maxMb = (this.#maxMediaBytes / (1024 * 1024)).toFixed(1);
				await this.#sendSingleMessage(
					chatId,
					`⚠️ Attachment "${candidate.name}" is too large (${sizeMb} MiB; max ${maxMb} MiB).`,
				);
				return null;
			}
			const chunks: Uint8Array[] = [];
			let total = 0;
			if (res.body) {
				const reader = res.body.getReader();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						if (!value || value.byteLength === 0) continue;
						total += value.byteLength;
						if (total > this.#maxMediaBytes) {
							await reader.cancel().catch(() => undefined);
							const maxMb = (this.#maxMediaBytes / (1024 * 1024)).toFixed(1);
							await this.#sendSingleMessage(
								chatId,
								`⚠️ Attachment "${candidate.name}" exceeded the ${maxMb} MiB download limit.`,
							);
							return null;
						}
						chunks.push(value);
					}
				} finally {
					reader.releaseLock();
				}
			} else {
				const raw = new Uint8Array(await res.arrayBuffer());
				if (raw.byteLength > this.#maxMediaBytes) return null;
				total = raw.byteLength;
				chunks.push(raw);
			}
			const merged = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				merged.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return {
				id: `tg-media-${candidate.fileId.slice(0, 24)}`,
				kind: candidate.kind,
				name: candidate.name,
				mimeType: candidate.mimeType,
				size: total,
				data: Buffer.from(merged).toString("base64"),
			};
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	async #handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
		const chatId = String(query.message?.chat?.id ?? "");
		if (!chatId || !this.#allowedChatIds.has(chatId)) {
			// Strict allowlist: drop unauthorized callback queries without acknowledging.
			return;
		}

		const parsed = typeof query.data === "string" ? parseTelegramCallbackData(query.data) : null;
		if (!parsed) {
			await this.#callApi(
				"answerCallbackQuery",
				{
					callback_query_id: query.id,
					text: "已收到",
				},
				SEND_TIMEOUT_MS,
			);
			return;
		}

		if ((parsed.action === "approve" || parsed.action === "reject") && !this.#allowApprovals) {
			await this.#callApi(
				"answerCallbackQuery",
				{
					callback_query_id: query.id,
					text: "❌ 此通道已禁用审批操作",
				},
				SEND_TIMEOUT_MS,
			);
			return;
		}

		const isHumanRequestAction =
			parsed.action === "human_request_ack" ||
			parsed.action === "human_request_done" ||
			parsed.action === "human_request_dismiss";
		const resolvedTargetId = isHumanRequestAction
			? (this.#humanRequestIdsByShortKey.get(parsed.targetId) ?? parsed.targetId)
			: parsed.targetId;

		const inbound: InboundChannelAction = {
			channelId: this.id,
			kind: this.kind,
			senderId: String(query.from?.id ?? chatId),
			chatId,
			action: parsed.action,
			targetId: resolvedTargetId,
		};

		let ackText = callbackSuccessLabel(parsed.action);
		let outcomeOk = true;
		if (this.#callbacks.onAction) {
			try {
				const outcome = await this.#runActionWithTimeout(this.#callbacks.onAction, inbound);
				if (outcome && typeof outcome === "object" && outcome.ok === false) {
					outcomeOk = false;
				}
				ackText = this.#formatActionOutcome(parsed.action, outcome);
			} catch (err) {
				outcomeOk = false;
				const sanitized = this.#sanitizeError(err);
				this.#lastError = sanitized;
				ackText = truncateText(`❌ ${sanitized}`, TELEGRAM_MAX_CALLBACK_ACK_CHARS);
			}
		}

		await this.#callApi(
			"answerCallbackQuery",
			{
				callback_query_id: query.id,
				text: ackText,
			},
			SEND_TIMEOUT_MS,
		);

		// Disable inline keyboard buttons after resolving a human_request action so users don't double-submit.
		if (isHumanRequestAction && outcomeOk && query.message?.message_id) {
			await this.#callApi(
				"editMessageReplyMarkup",
				{
					chat_id: chatId,
					message_id: query.message.message_id,
					reply_markup: { inline_keyboard: [] },
				},
				SEND_TIMEOUT_MS,
			).catch(() => undefined);
		}
	}

	#runActionWithTimeout(
		handler: NonNullable<ChannelInboundCallbacks["onAction"]>,
		action: InboundChannelAction,
	): Promise<ChannelActionOutcome | void> {
		const deferred = Promise.withResolvers<ChannelActionOutcome | void>();
		const timer = setTimeout(() => {
			deferred.reject(new Error(`Action handler timed out after ${this.#actionTimeoutMs}ms`));
		}, this.#actionTimeoutMs);
		timer.unref?.();

		let pending: ChannelActionOutcome | void | Promise<ChannelActionOutcome | void>;
		try {
			pending = handler(action);
		} catch (err) {
			clearTimeout(timer);
			deferred.reject(err);
			return deferred.promise;
		}

		Promise.resolve(pending).then(
			result => {
				clearTimeout(timer);
				deferred.resolve(result);
			},
			err => {
				clearTimeout(timer);
				deferred.reject(err);
			},
		);

		return deferred.promise;
	}

	#formatActionOutcome(action: ChannelActionKind, outcome: ChannelActionOutcome | void): string {
		if (!outcome || typeof outcome !== "object") {
			return callbackSuccessLabel(action);
		}
		const rawMsg = typeof outcome.message === "string" ? this.#sanitizeText(outcome.message.trim()) : "";
		if (outcome.ok === false) {
			if (!rawMsg) return "❌ 操作执行失败";
			const prefixed = rawMsg.startsWith("❌") || rawMsg.startsWith("⚠️") ? rawMsg : `❌ ${rawMsg}`;
			return truncateText(prefixed, TELEGRAM_MAX_CALLBACK_ACK_CHARS);
		}
		if (!rawMsg) {
			return callbackSuccessLabel(action);
		}
		const hasEmojiPrefix =
			rawMsg.startsWith("✅") ||
			rawMsg.startsWith("❌") ||
			rawMsg.startsWith("👍") ||
			rawMsg.startsWith("👎") ||
			rawMsg.startsWith("⚠️");
		const prefixed = hasEmojiPrefix ? rawMsg : `✅ ${rawMsg}`;
		return truncateText(prefixed, TELEGRAM_MAX_CALLBACK_ACK_CHARS);
	}

	#computeRateLimitJitterMs(): number {
		if (this.#rateLimitJitterMs !== undefined) {
			return this.#rateLimitJitterMs;
		}
		return 100 + Math.floor(Math.random() * 400);
	}

	async #pollLoop(stopSignal: AbortSignal): Promise<void> {
		let backoffMs = this.#backoffBaseMs;
		let conflictAttempt = 0;
		while (this.#running && !stopSignal.aborted) {
			const pollStartedAt = Date.now();
			const res = await this.#callApi<TelegramUpdate[]>(
				"getUpdates",
				{
					offset: this.#offset,
					timeout: this.#pollTimeoutSec,
					allowed_updates: ["message", "callback_query"],
				},
				POLL_TIMEOUT_MS,
				stopSignal,
			);

			if (!this.#running || stopSignal.aborted) break;

			if (res.ok && Array.isArray(res.result)) {
				backoffMs = this.#backoffBaseMs;
				conflictAttempt = 0;
				this.#lastError = undefined;
				// Commit and persist the advanced offset IMMEDIATELY before dispatching any
				// handlers so a mid-turn crash or restart never replays already-received updates.
				let nextOffset = this.#offset;
				for (const update of res.result) {
					if (typeof update.update_id === "number" && update.update_id >= nextOffset) {
						nextOffset = update.update_id + 1;
					}
				}
				if (nextOffset !== this.#offset) {
					this.#offset = nextOffset;
					await this.#notifyOffsetChange(this.#offset);
				}
				for (const update of res.result) {
					if (!this.#running || stopSignal.aborted) break;
					this.#dispatchUpdateNonBlocking(update);
				}
				if (res.result.length === 0 && Date.now() - pollStartedAt < 20) {
					// Guard against broken proxies returning instant empty 200s from spinning the event loop.
					await defaultAbortableSleep(25, stopSignal);
				}
				continue;
			}

			if (res.statusCode === 409 || res.errorCode === 409) {
				const detail = res.error ?? "Conflict: duplicate poller or active webhook";
				this.#lastError = `Telegram 409 Conflict (duplicate poller or active webhook): ${detail}`;
				const conflictDelay =
					this.#conflictBackoffMs[Math.min(conflictAttempt, this.#conflictBackoffMs.length - 1)] ?? 60_000;
				conflictAttempt += 1;
				await this.#sleepImpl(conflictDelay, stopSignal);
				continue;
			}

			if (res.statusCode === 429 || res.errorCode === 429) {
				const retryAfterMs =
					typeof res.retryAfterSec === "number" && res.retryAfterSec > 0 ? res.retryAfterSec * 1000 : backoffMs;
				const waitMs = retryAfterMs + this.#computeRateLimitJitterMs();
				this.#lastError =
					res.error ?? `Telegram 429 Too Many Requests (retry after ${Math.ceil(retryAfterMs / 1000)}s)`;
				await this.#sleepImpl(waitMs, stopSignal);
				continue;
			}

			this.#lastError = res.error ?? "Telegram getUpdates failed";
			await this.#sleepImpl(backoffMs, stopSignal);
			backoffMs = Math.min(this.#backoffMaxMs, backoffMs * 2);
		}
	}

	async #broadcastMessage(
		text: string,
		parseMode?: "HTML",
		replyMarkup?: TelegramInlineKeyboardMarkup,
		plainFallbackText?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		if (this.#allowedChatIds.size === 0) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "No allowedChatIds configured",
				statusCode: 400,
			};
		}

		const errors: string[] = [];
		let lastStatusCode: number | undefined;
		for (const chatId of this.#allowedChatIds) {
			if (signal?.aborted || this.#stopAbort.signal.aborted) {
				errors.push(`chat ${chatId}: delivery aborted`);
				break;
			}
			const res = await this.#sendSingleMessage(chatId, text, parseMode, replyMarkup, plainFallbackText, signal);
			if (res.statusCode !== undefined) lastStatusCode = res.statusCode;
			if (!res.ok) {
				errors.push(`chat ${chatId}: ${res.error ?? "send failed"}`);
			}
		}

		if (errors.length > 0) {
			const combined = errors.join("; ");
			this.#lastError = combined;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: combined,
				...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
			};
		}

		return {
			ok: true,
			channelId: this.id,
			kind: this.kind,
			...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
		};
	}

	async #sendSingleMessage(
		chatId: string,
		text: string,
		parseMode?: "HTML",
		replyMarkup?: TelegramInlineKeyboardMarkup,
		plainFallbackText?: string,
		callerSignal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const body: Record<string, unknown> = {
			chat_id: chatId,
			text,
			disable_web_page_preview: true,
		};
		if (parseMode) body.parse_mode = parseMode;
		if (replyMarkup) body.reply_markup = replyMarkup;

		const combinedSignal = callerSignal
			? AbortSignal.any([this.#stopAbort.signal, callerSignal])
			: this.#stopAbort.signal;
		let fellBackToPlain = false;
		for (let attempt = 0; attempt <= this.#maxRateLimitRetries; attempt += 1) {
			if (combinedSignal.aborted) {
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error: "Telegram send aborted",
				};
			}
			const res = await this.#callApi<TelegramMessage>("sendMessage", body, SEND_TIMEOUT_MS, combinedSignal);
			if (res.ok) {
				this.#lastError = undefined;
				return {
					ok: true,
					channelId: this.id,
					kind: this.kind,
					...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
				};
			}

			// Fallback cleanly to plain text if Telegram rejects HTML entities with HTTP 400.
			if (
				!fellBackToPlain &&
				body.parse_mode === "HTML" &&
				isTelegramHtmlParseError(res) &&
				!combinedSignal.aborted
			) {
				fellBackToPlain = true;
				delete body.parse_mode;
				body.text = truncateText(plainFallbackText ?? text.replace(/<[^>]+>/g, ""), TELEGRAM_MAX_TEXT_CHARS);
				attempt -= 1;
				continue;
			}

			const isRateLimited = res.statusCode === 429 || res.errorCode === 429;
			if (isRateLimited && attempt < this.#maxRateLimitRetries && !combinedSignal.aborted) {
				const retryAfterSec =
					typeof res.retryAfterSec === "number" && res.retryAfterSec > 0 ? res.retryAfterSec : 1;
				if (retryAfterSec <= this.#maxOutboundRetryAfterSec) {
					const waitMs = retryAfterSec * 1000 + this.#computeRateLimitJitterMs();
					this.#lastError = res.error ?? `Telegram 429 Too Many Requests (retry after ${retryAfterSec}s)`;
					await this.#sleepImpl(waitMs, combinedSignal);
					if (combinedSignal.aborted) {
						return {
							ok: false,
							channelId: this.id,
							kind: this.kind,
							error: "Telegram delivery aborted during rate-limit backoff",
							statusCode: 429,
						};
					}
					continue;
				}
			}

			this.#lastError = res.error;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: res.error ?? "Telegram sendMessage failed",
				...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
			};
		}

		return {
			ok: false,
			channelId: this.id,
			kind: this.kind,
			error: this.#lastError ?? "Telegram sendMessage failed after rate-limit retries",
			statusCode: 429,
		};
	}

	async #callApi<T>(
		method: string,
		body: Record<string, unknown> | undefined,
		timeoutMs: number,
		stopSignal?: AbortSignal,
	): Promise<TelegramCallResult<T>> {
		const url = `${this.#apiBaseUrl}/bot${this.#botToken}/${method}`;
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const signal = stopSignal ? AbortSignal.any([stopSignal, timeoutSignal]) : timeoutSignal;

		try {
			const response = await this.#fetchImpl(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: body ? JSON.stringify(body) : "{}",
				signal,
			});

			let parsed: TelegramApiResponse<T> | null = null;
			try {
				parsed = (await response.json()) as TelegramApiResponse<T>;
			} catch {
				parsed = null;
			}

			const retryAfterParam = parsed?.parameters?.retry_after;
			const retryAfterSec =
				typeof retryAfterParam === "number" && Number.isFinite(retryAfterParam) && retryAfterParam > 0
					? retryAfterParam
					: parseRetryAfterHeaderSec(response.headers?.get?.("retry-after") ?? null);

			if (!response.ok || !parsed?.ok) {
				const description = parsed?.description ?? `HTTP ${response.status}`;
				return {
					ok: false,
					error: this.#sanitizeText(description),
					statusCode: response.status,
					...(typeof parsed?.error_code === "number" ? { errorCode: parsed.error_code } : {}),
					...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
				};
			}

			return {
				ok: true,
				result: parsed.result,
				statusCode: response.status,
			};
		} catch (err) {
			return {
				ok: false,
				error: this.#sanitizeError(err),
			};
		}
	}

	#sanitizeError(err: unknown): string {
		const raw = err instanceof Error ? err.message : String(err);
		return this.#sanitizeText(raw);
	}

	#sanitizeText(text: string): string {
		if (!this.#botToken) return text;
		return text.split(this.#botToken).join("[REDACTED_TOKEN]");
	}
}
