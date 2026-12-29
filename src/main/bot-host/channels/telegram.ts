/**
 * Telegram Bot API channel adapter with strict `allowedChatIds` allowlist,
 * formatted briefings & approval inline keyboards, outcome-verified callback
 * query routing, offset persistence, 409 Conflict & 429 Retry-After backoff,
 * and resilient long polling.
 */

import type {
	ChannelActionKind,
	ChannelActionOutcome,
	ChannelInboundCallbacks,
	ChannelSendResult,
	ChannelTestResult,
	FetchLike,
	InboundChannelAction,
	InboundChannelMessage,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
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
const VOICE_PLACEHOLDER_TEXT = "[Voice message received via Telegram]";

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

interface TelegramVoice {
	file_id: string;
}

interface TelegramAudio {
	file_id: string;
}

interface TelegramMessage {
	message_id: number;
	date?: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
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
	sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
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

export function parseTelegramCallbackData(data: string): { action: ChannelActionKind; targetId: string } | null {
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
	}
}

function formatBriefingHtml(payload: OutboundBriefingPayload): string {
	const badge =
		payload.tier === "urgent" ? "🚨 [URGENT]" : payload.tier === "proactive" ? "✨ [PROACTIVE]" : "📋 [DIGEST]";
	const lines: string[] = [
		`<b>${badge} ${escapeHtml(payload.title)}</b>`,
		`<i>From ${escapeHtml(payload.botName)}</i>`,
		"",
		escapeHtml(payload.summary),
	];
	const trimmedBody = payload.bodyMd.trim();
	if (trimmedBody && trimmedBody !== payload.summary.trim()) {
		lines.push("", escapeHtml(trimmedBody));
	}
	if (payload.speculativeBranch) {
		lines.push("", `🌿 Branch: <code>${escapeHtml(payload.speculativeBranch)}</code>`);
	}
	if (payload.url) {
		lines.push(`🔗 ${escapeHtml(payload.url)}`);
	}
	return truncateText(lines.join("\n"), TELEGRAM_MAX_TEXT_CHARS);
}

function formatApprovalHtml(payload: OutboundApprovalPayload): string {
	const taintTag = payload.tainted ? " ⚠️ [TAINTED SOURCE]" : "";
	const lines: string[] = [
		`<b>🔐 Approval Needed${taintTag}</b>`,
		`<b>${escapeHtml(payload.title)}</b>`,
		`<i>Bot: ${escapeHtml(payload.botName)} · Risk: ${escapeHtml(payload.riskCategory)}</i>`,
		"",
		escapeHtml(payload.actionSummary),
	];
	if (payload.speculativeBranch) {
		lines.push("", `🌿 Branch: <code>${escapeHtml(payload.speculativeBranch)}</code>`);
	}
	return truncateText(lines.join("\n"), TELEGRAM_MAX_TEXT_CHARS);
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
		this.#pollLoopPromise = this.#pollLoop(this.#pollAbort.signal);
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

	async sendBriefing(payload: OutboundBriefingPayload): Promise<ChannelSendResult> {
		const html = formatBriefingHtml(payload);
		const replyMarkup: TelegramInlineKeyboardMarkup = {
			inline_keyboard: [
				[
					{ text: "👍 有用", callback_data: fitCallbackData("bf:up:", payload.briefingId) },
					{ text: "👎 少推这类", callback_data: fitCallbackData("bf:down:", payload.briefingId) },
				],
			],
		};
		return this.#broadcastMessage(html, "HTML", replyMarkup);
	}

	async sendApproval(payload: OutboundApprovalPayload, chatId?: string): Promise<ChannelSendResult> {
		const html = formatApprovalHtml(payload);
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
				};
			}
			return this.#sendSingleMessage(normalized, html, "HTML", replyMarkup);
		}
		return this.#broadcastMessage(html, "HTML", replyMarkup);
	}

	async sendText(text: string, chatId?: string): Promise<ChannelSendResult> {
		const safeText = truncateText(text, TELEGRAM_MAX_TEXT_CHARS);
		if (chatId !== undefined) {
			const normalized = chatId.trim();
			if (!this.#allowedChatIds.has(normalized)) {
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error: "Target chatId is not in allowedChatIds",
				};
			}
			return this.#sendSingleMessage(normalized, safeText);
		}
		return this.#broadcastMessage(safeText);
	}

	async testConnection(): Promise<ChannelTestResult> {
		const startedAt = Date.now();
		if (!this.#botToken) {
			return { ok: false, message: "Telegram botToken is empty", latencyMs: 0 };
		}
		const res = await this.#callApi<TelegramUser>("getMe", undefined, SEND_TIMEOUT_MS);
		const latencyMs = Date.now() - startedAt;
		if (!res.ok || !res.result) {
			return { ok: false, message: res.error ?? "Telegram getMe failed", latencyMs };
		}
		const handle = res.result.username ? `@${res.result.username}` : String(res.result.id);
		const displayName = res.result.first_name ? ` (${res.result.first_name})` : "";
		return { ok: true, message: `Connected as ${handle}${displayName}`, latencyMs };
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
		if (!rawText && !voiceUrl) return;
		const text = rawText || VOICE_PLACEHOLDER_TEXT;

		const inbound: InboundChannelMessage = {
			channelId: this.id,
			kind: this.kind,
			senderId: String(message.from?.id ?? chatId),
			senderName: formatSenderName(message.from),
			chatId,
			text,
			...(voiceUrl ? { voiceUrl } : {}),
			receivedAt:
				typeof message.date === "number" ? new Date(message.date * 1000).toISOString() : new Date().toISOString(),
		};

		try {
			await this.#callbacks.onMessage?.(inbound);
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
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

		const inbound: InboundChannelAction = {
			channelId: this.id,
			kind: this.kind,
			senderId: String(query.from?.id ?? chatId),
			chatId,
			action: parsed.action,
			targetId: parsed.targetId,
		};

		let ackText = callbackSuccessLabel(parsed.action);
		if (this.#callbacks.onAction) {
			try {
				const outcome = await this.#runActionWithTimeout(this.#callbacks.onAction, inbound);
				ackText = this.#formatActionOutcome(parsed.action, outcome);
			} catch (err) {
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
	): Promise<ChannelSendResult> {
		if (this.#allowedChatIds.size === 0) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "No allowedChatIds configured",
			};
		}

		const errors: string[] = [];
		let lastStatusCode: number | undefined;
		for (const chatId of this.#allowedChatIds) {
			const res = await this.#sendSingleMessage(chatId, text, parseMode, replyMarkup);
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
	): Promise<ChannelSendResult> {
		const body: Record<string, unknown> = {
			chat_id: chatId,
			text,
			disable_web_page_preview: true,
		};
		if (parseMode) body.parse_mode = parseMode;
		if (replyMarkup) body.reply_markup = replyMarkup;

		const stopSignal = this.#stopAbort.signal;
		for (let attempt = 0; attempt <= this.#maxRateLimitRetries; attempt += 1) {
			const res = await this.#callApi<TelegramMessage>("sendMessage", body, SEND_TIMEOUT_MS, stopSignal);
			if (res.ok) {
				this.#lastError = undefined;
				return {
					ok: true,
					channelId: this.id,
					kind: this.kind,
					...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
				};
			}

			const isRateLimited = res.statusCode === 429 || res.errorCode === 429;
			if (isRateLimited && attempt < this.#maxRateLimitRetries && !stopSignal.aborted) {
				const retryAfterSec =
					typeof res.retryAfterSec === "number" && res.retryAfterSec > 0 ? res.retryAfterSec : 1;
				if (retryAfterSec <= this.#maxOutboundRetryAfterSec) {
					const waitMs = retryAfterSec * 1000 + this.#computeRateLimitJitterMs();
					this.#lastError = res.error ?? `Telegram 429 Too Many Requests (retry after ${retryAfterSec}s)`;
					await this.#sleepImpl(waitMs, stopSignal);
					if (stopSignal.aborted) {
						return {
							ok: false,
							channelId: this.id,
							kind: this.kind,
							error: "Telegram adapter stopped during rate-limit backoff",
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
