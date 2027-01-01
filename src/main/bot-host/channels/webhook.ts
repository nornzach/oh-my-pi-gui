/**
 * Outbound webhook channel adapter supporting:
 * - Feishu (Lark) interactive card JSON with optional HMAC-SHA256 `sign`
 * - Discord embed JSON
 * - Slack Block Kit JSON
 * - Generic JSON webhooks with optional `X-Omp-Signature` HMAC-SHA256 header
 */

import type {
	ChannelSendResult,
	ChannelTestResult,
	FetchLike,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
	WebhookChannelConfig,
} from "./types";

const WEBHOOK_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;

export interface WebhookAdapterOptions {
	fetchImpl?: FetchLike;
	now?: () => Date;
	maxRetries?: number;
	retryBaseDelayMs?: number;
	maxRetryDelayMs?: number;
	sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function parseRetryAfterMs(headerValue: string | null, now: Date): number | null {
	if (!headerValue) return null;
	const trimmed = headerValue.trim();
	if (!trimmed) return null;
	const numeric = Number(trimmed);
	if (Number.isFinite(numeric) && numeric >= 0) {
		return Math.round(numeric * 1000);
	}
	const targetMs = Date.parse(trimmed);
	if (Number.isFinite(targetMs)) {
		return Math.max(0, targetMs - now.getTime());
	}
	return null;
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
	let hex = "";
	for (const byte of bytes) {
		hex += byte.toString(16).padStart(2, "0");
	}
	return hex;
}

/**
 * Compute Feishu/Lark Custom Bot webhook signature:
 * `base64(HMAC-SHA256(key = "${timestampSec}\n${signingSecret}", message = ""))`.
 */
export async function computeFeishuSignature(timestampSec: string, signingSecret: string): Promise<string> {
	const encoder = new TextEncoder();
	const keyMaterial = encoder.encode(`${timestampSec}\n${signingSecret}`);
	const key = await crypto.subtle.importKey("raw", keyMaterial, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const sigBuffer = await crypto.subtle.sign("HMAC", key, new Uint8Array(0));
	return bytesToBase64(new Uint8Array(sigBuffer));
}

/**
 * Compute generic webhook signature header (`sha256=<hex>`).
 * When `timestampSec` is provided, binds `${timestampSec}.${rawBody}` into the HMAC
 * to prevent replay attacks; omitting `timestampSec` preserves legacy raw-body signing.
 */
export async function computeWebhookSignature(
	rawBody: string,
	signingSecret: string,
	timestampSec?: string,
): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(signingSecret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const payload = timestampSec?.trim() ? `${timestampSec.trim()}.${rawBody}` : rawBody;
	const sigBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
	return `sha256=${bytesToHex(new Uint8Array(sigBuffer))}`;
}

function constantTimeStringEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i += 1) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
}

/**
 * Verify a generic webhook HMAC signature. Accepts timestamp-bound `${timestampSec}.${rawBody}`
 * signatures when `timestampSec` is supplied, and falls back cleanly to legacy raw-body verification.
 */
export async function verifyWebhookSignature(
	rawBody: string,
	signingSecret: string,
	signatureHeader: string | null | undefined,
	timestampSec?: string | null,
): Promise<boolean> {
	const actual = signatureHeader?.trim().toLowerCase() ?? "";
	if (!actual) return false;
	const normalizedActual = actual.startsWith("sha256=") ? actual : `sha256=${actual}`;
	if (timestampSec?.trim()) {
		const expectedBound = (await computeWebhookSignature(rawBody, signingSecret, timestampSec.trim())).toLowerCase();
		if (constantTimeStringEqual(normalizedActual, expectedBound)) return true;
	}
	const expectedLegacy = (await computeWebhookSignature(rawBody, signingSecret)).toLowerCase();
	return constantTimeStringEqual(normalizedActual, expectedLegacy);
}

function buildFeishuBriefingBody(payload: OutboundBriefingPayload): Record<string, unknown> {
	const template = payload.tier === "urgent" ? "red" : payload.tier === "proactive" ? "blue" : "turquoise";
	const tierLabel = payload.tier.toUpperCase();
	const mdParts: string[] = [`**From:** ${payload.botName} · **Tier:** ${tierLabel}`, "", payload.summary];
	const trimmedBody = payload.bodyMd.trim();
	if (trimmedBody && trimmedBody !== payload.summary.trim()) {
		mdParts.push("", truncate(trimmedBody, 3_000));
	}
	if (payload.speculativeBranch) {
		mdParts.push("", `**Speculative Branch:** \`${payload.speculativeBranch}\``);
	}
	if (payload.url) {
		mdParts.push(`[Open Details](${payload.url})`);
	}

	return {
		msg_type: "interactive",
		card: {
			config: { wide_screen_mode: true },
			header: {
				title: { tag: "plain_text", content: truncate(`[${tierLabel}] ${payload.title}`, 120) },
				template,
			},
			elements: [
				{
					tag: "markdown",
					content: mdParts.join("\n"),
				},
			],
		},
	};
}

function buildFeishuApprovalBody(payload: OutboundApprovalPayload): Record<string, unknown> {
	const taintNote = payload.tainted ? "\n⚠️ **Warning:** Triggered from untrusted/tainted input." : "";
	const branchNote = payload.speculativeBranch ? `\n**Branch:** \`${payload.speculativeBranch}\`` : "";
	return {
		msg_type: "interactive",
		card: {
			config: { wide_screen_mode: true },
			header: {
				title: { tag: "plain_text", content: truncate(`Approval Needed: ${payload.title}`, 120) },
				template: payload.tainted ? "red" : "orange",
			},
			elements: [
				{
					tag: "markdown",
					content:
						`**Bot:** ${payload.botName} · **Risk:** ${payload.riskCategory} · **ID:** \`${payload.approvalId}\`${taintNote}${branchNote}\n\n` +
						truncate(payload.actionSummary, 3_000),
				},
			],
		},
	};
}

function buildFeishuHumanRequestBody(payload: OutboundHumanRequestPayload): Record<string, unknown> {
	const parts: string[] = [
		`**Bot:** ${payload.botName}${payload.kind ? ` · **Kind:** ${payload.kind}` : ""} · **ID:** \`${payload.requestId}\``,
		"",
		truncate(payload.prompt, 3_000),
	];
	if (payload.url) {
		parts.push("", `[Open in OMP](${payload.url})`);
	}
	return {
		msg_type: "interactive",
		card: {
			config: { wide_screen_mode: true },
			header: {
				title: { tag: "plain_text", content: truncate(`🙋 Needs Input: ${payload.title}`, 120) },
				template: "purple",
			},
			elements: [
				{
					tag: "markdown",
					content: parts.join("\n"),
				},
			],
		},
	};
}

function buildFeishuTextBody(text: string): Record<string, unknown> {
	return {
		msg_type: "interactive",
		card: {
			config: { wide_screen_mode: true },
			header: {
				title: { tag: "plain_text", content: "OMP Chief of Staff" },
				template: "blue",
			},
			elements: [{ tag: "markdown", content: truncate(text, 3_500) }],
		},
	};
}

function buildDiscordBriefingBody(payload: OutboundBriefingPayload, now: Date): Record<string, unknown> {
	const color = payload.tier === "urgent" ? 0xe74c3c : payload.tier === "proactive" ? 0x3498db : 0x2ecc71;
	const descriptionParts = [payload.summary];
	const trimmedBody = payload.bodyMd.trim();
	if (trimmedBody && trimmedBody !== payload.summary.trim()) {
		descriptionParts.push("", trimmedBody);
	}
	const fields: Array<{ name: string; value: string; inline?: boolean }> = [
		{ name: "Tier", value: payload.tier.toUpperCase(), inline: true },
		{ name: "Briefing ID", value: payload.briefingId, inline: true },
	];
	if (payload.speculativeBranch) {
		fields.push({ name: "Speculative Branch", value: `\`${payload.speculativeBranch}\``, inline: false });
	}
	return {
		username: payload.botName,
		embeds: [
			{
				title: truncate(payload.title, 256),
				description: truncate(descriptionParts.join("\n"), 4_000),
				color,
				...(payload.url ? { url: payload.url } : {}),
				fields,
				timestamp: now.toISOString(),
				footer: { text: `OMP · ${payload.botName}` },
			},
		],
	};
}

function buildDiscordApprovalBody(payload: OutboundApprovalPayload, now: Date): Record<string, unknown> {
	const fields: Array<{ name: string; value: string; inline?: boolean }> = [
		{ name: "Risk Category", value: payload.riskCategory, inline: true },
		{ name: "Approval ID", value: payload.approvalId, inline: true },
	];
	if (payload.tainted) {
		fields.push({ name: "Provenance", value: "⚠️ Tainted external input", inline: true });
	}
	if (payload.speculativeBranch) {
		fields.push({ name: "Speculative Branch", value: `\`${payload.speculativeBranch}\``, inline: false });
	}
	return {
		username: payload.botName,
		embeds: [
			{
				title: truncate(`🔐 Approval Needed: ${payload.title}`, 256),
				description: truncate(payload.actionSummary, 4_000),
				color: payload.tainted ? 0xe74c3c : 0xf39c12,
				fields,
				timestamp: now.toISOString(),
				footer: { text: `OMP · ${payload.botName}` },
			},
		],
	};
}

function buildDiscordHumanRequestBody(payload: OutboundHumanRequestPayload, now: Date): Record<string, unknown> {
	const fields: Array<{ name: string; value: string; inline?: boolean }> = [
		{ name: "Bot", value: payload.botName, inline: true },
		{ name: "Request ID", value: payload.requestId, inline: true },
	];
	if (payload.kind) {
		fields.push({ name: "Kind", value: payload.kind, inline: true });
	}
	return {
		username: payload.botName,
		embeds: [
			{
				title: truncate(`🙋 Needs Input: ${payload.title}`, 256),
				description: truncate(payload.prompt, 4_000),
				color: 0x9b59b6,
				...(payload.url ? { url: payload.url } : {}),
				fields,
				timestamp: now.toISOString(),
				footer: { text: `OMP · ${payload.botName}` },
			},
		],
	};
}

function buildDiscordTextBody(text: string): Record<string, unknown> {
	return {
		content: truncate(text, 2_000),
	};
}

function buildSlackBriefingBody(payload: OutboundBriefingPayload): Record<string, unknown> {
	const tierBadge =
		payload.tier === "urgent" ? "🚨 URGENT" : payload.tier === "proactive" ? "✨ PROACTIVE" : "📋 DIGEST";
	const bodyParts = [payload.summary];
	const trimmedBody = payload.bodyMd.trim();
	if (trimmedBody && trimmedBody !== payload.summary.trim()) {
		bodyParts.push("", trimmedBody);
	}
	const contextElements: Array<{ type: "mrkdwn"; text: string }> = [
		{ type: "mrkdwn", text: `*Bot:* ${payload.botName}` },
		{ type: "mrkdwn", text: `*Tier:* ${tierBadge}` },
		{ type: "mrkdwn", text: `*ID:* \`${payload.briefingId}\`` },
	];
	if (payload.speculativeBranch) {
		contextElements.push({ type: "mrkdwn", text: `*Branch:* \`${payload.speculativeBranch}\`` });
	}
	if (payload.url) {
		contextElements.push({ type: "mrkdwn", text: `<${payload.url}|Open Details>` });
	}
	return {
		text: `[${tierBadge}] ${payload.title}: ${payload.summary}`,
		blocks: [
			{
				type: "header",
				text: { type: "plain_text", text: truncate(`${tierBadge} · ${payload.title}`, 150) },
			},
			{
				type: "section",
				text: { type: "mrkdwn", text: truncate(bodyParts.join("\n"), 2_900) },
			},
			{
				type: "context",
				elements: contextElements,
			},
		],
	};
}

function buildSlackApprovalBody(payload: OutboundApprovalPayload): Record<string, unknown> {
	const taintPrefix = payload.tainted ? "⚠️ [TAINTED] " : "";
	const contextElements: Array<{ type: "mrkdwn"; text: string }> = [
		{ type: "mrkdwn", text: `*Bot:* ${payload.botName}` },
		{ type: "mrkdwn", text: `*Risk:* ${payload.riskCategory}` },
		{ type: "mrkdwn", text: `*Approval ID:* \`${payload.approvalId}\`` },
	];
	if (payload.speculativeBranch) {
		contextElements.push({ type: "mrkdwn", text: `*Branch:* \`${payload.speculativeBranch}\`` });
	}
	return {
		text: `${taintPrefix}Approval Needed: ${payload.title} (${payload.riskCategory})`,
		blocks: [
			{
				type: "header",
				text: { type: "plain_text", text: truncate(`🔐 ${taintPrefix}${payload.title}`, 150) },
			},
			{
				type: "section",
				text: { type: "mrkdwn", text: truncate(payload.actionSummary, 2_900) },
			},
			{
				type: "context",
				elements: contextElements,
			},
		],
	};
}

function buildSlackHumanRequestBody(payload: OutboundHumanRequestPayload): Record<string, unknown> {
	const contextElements: Array<{ type: "mrkdwn"; text: string }> = [
		{ type: "mrkdwn", text: `*Bot:* ${payload.botName}` },
		{ type: "mrkdwn", text: `*Request ID:* \`${payload.requestId}\`` },
	];
	if (payload.kind) {
		contextElements.push({ type: "mrkdwn", text: `*Kind:* ${payload.kind}` });
	}
	if (payload.url) {
		contextElements.push({ type: "mrkdwn", text: `<${payload.url}|Open in OMP>` });
	}
	return {
		text: `🙋 Needs Input: ${payload.title}`,
		blocks: [
			{
				type: "header",
				text: { type: "plain_text", text: truncate(`🙋 ${payload.title}`, 150) },
			},
			{
				type: "section",
				text: { type: "mrkdwn", text: truncate(payload.prompt, 2_900) },
			},
			{
				type: "context",
				elements: contextElements,
			},
		],
	};
}

function buildSlackTextBody(text: string): Record<string, unknown> {
	return {
		text: truncate(text, 2_900),
		blocks: [
			{
				type: "section",
				text: { type: "mrkdwn", text: truncate(text, 2_900) },
			},
		],
	};
}

export class WebhookChannelAdapter implements MessagingChannelAdapter {
	readonly id: string;
	readonly kind: WebhookChannelConfig["kind"];

	#config: WebhookChannelConfig;
	#fetchImpl: FetchLike;
	#now: () => Date;
	#maxRetries: number;
	#retryBaseDelayMs: number;
	#maxRetryDelayMs: number;
	#sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
	#running = false;
	#lastError?: string;

	constructor(config: WebhookChannelConfig, options: WebhookAdapterOptions = {}) {
		this.id = config.id;
		this.kind = config.kind;
		this.#config = config;
		this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.#now = options.now ?? (() => new Date());
		this.#maxRetries =
			typeof options.maxRetries === "number" && Number.isFinite(options.maxRetries) && options.maxRetries >= 0
				? Math.floor(options.maxRetries)
				: DEFAULT_MAX_RETRIES;
		this.#retryBaseDelayMs =
			typeof options.retryBaseDelayMs === "number" &&
			Number.isFinite(options.retryBaseDelayMs) &&
			options.retryBaseDelayMs >= 0
				? options.retryBaseDelayMs
				: DEFAULT_RETRY_BASE_DELAY_MS;
		this.#maxRetryDelayMs =
			typeof options.maxRetryDelayMs === "number" &&
			Number.isFinite(options.maxRetryDelayMs) &&
			options.maxRetryDelayMs >= 0
				? options.maxRetryDelayMs
				: DEFAULT_MAX_RETRY_DELAY_MS;
		this.#sleepImpl = options.sleepImpl ?? defaultSleep;
	}

	get isRunning(): boolean {
		return this.#running;
	}

	get lastError(): string | undefined {
		return this.#lastError;
	}

	async start(): Promise<void> {
		this.#running = true;
	}

	async stop(): Promise<void> {
		this.#running = false;
	}

	async sendBriefing(payload: OutboundBriefingPayload, signal?: AbortSignal): Promise<ChannelSendResult> {
		const now = this.#now();
		let body: Record<string, unknown>;
		switch (this.#config.kind) {
			case "feishu":
				body = buildFeishuBriefingBody(payload);
				break;
			case "discord":
				body = buildDiscordBriefingBody(payload, now);
				break;
			case "slack":
				body = buildSlackBriefingBody(payload);
				break;
			case "webhook":
				body = {
					event: "briefing",
					channelId: this.id,
					timestamp: now.toISOString(),
					payload,
				};
				break;
		}
		return this.#post(body, now, signal);
	}

	async sendApproval(
		payload: OutboundApprovalPayload,
		_chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const now = this.#now();
		let body: Record<string, unknown>;
		switch (this.#config.kind) {
			case "feishu":
				body = buildFeishuApprovalBody(payload);
				break;
			case "discord":
				body = buildDiscordApprovalBody(payload, now);
				break;
			case "slack":
				body = buildSlackApprovalBody(payload);
				break;
			case "webhook":
				body = {
					event: "approval",
					channelId: this.id,
					timestamp: now.toISOString(),
					payload,
				};
				break;
		}
		return this.#post(body, now, signal);
	}

	async sendHumanRequest(
		payload: OutboundHumanRequestPayload,
		_chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const now = this.#now();
		let body: Record<string, unknown>;
		switch (this.#config.kind) {
			case "feishu":
				body = buildFeishuHumanRequestBody(payload);
				break;
			case "discord":
				body = buildDiscordHumanRequestBody(payload, now);
				break;
			case "slack":
				body = buildSlackHumanRequestBody(payload);
				break;
			case "webhook":
				body = {
					event: "human_request",
					channelId: this.id,
					timestamp: now.toISOString(),
					payload,
				};
				break;
		}
		return this.#post(body, now, signal);
	}

	async sendText(text: string, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult> {
		const now = this.#now();
		let body: Record<string, unknown>;
		switch (this.#config.kind) {
			case "feishu":
				body = buildFeishuTextBody(text);
				break;
			case "discord":
				body = buildDiscordTextBody(text);
				break;
			case "slack":
				body = buildSlackTextBody(text);
				break;
			case "webhook":
				body = {
					event: "text",
					channelId: this.id,
					timestamp: now.toISOString(),
					payload: {
						text,
						...(chatId !== undefined ? { chatId } : {}),
					},
				};
				break;
		}
		return this.#post(body, now, signal);
	}

	async testConnection(): Promise<ChannelTestResult> {
		const startedAt = Date.now();
		if (!(this.#config.webhookUrl?.trim() ?? "")) {
			return { ok: false, message: "Webhook URL is empty", latencyMs: 0 };
		}
		const res = await this.sendText("OMP Chief of Staff channel connection test.");
		const latencyMs = Date.now() - startedAt;
		if (!res.ok) {
			return { ok: false, message: res.error ?? "Webhook test failed", latencyMs };
		}
		return { ok: true, message: `Webhook (${this.kind}) responded with HTTP ${res.statusCode ?? 200}`, latencyMs };
	}

	async #post(
		bodyObj: Record<string, unknown>,
		initialNow: Date,
		callerSignal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const webhookUrl = this.#config.webhookUrl?.trim() ?? "";
		if (!webhookUrl) {
			const error = "Webhook URL is empty";
			this.#lastError = error;
			return { ok: false, channelId: this.id, kind: this.kind, error };
		}

		for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
			if (callerSignal?.aborted) {
				const error = "Webhook delivery aborted";
				this.#lastError = error;
				return { ok: false, channelId: this.id, kind: this.kind, error };
			}
			const attemptNow = attempt === 0 ? initialNow : this.#now();
			try {
				const payloadObj: Record<string, unknown> = { ...bodyObj };
				const headers: Record<string, string> = {};

				if (this.#config.kind !== "feishu" && this.#config.headers) {
					for (const [k, v] of Object.entries(this.#config.headers)) {
						headers[k] = v;
					}
				}
				headers["content-type"] = "application/json";

				const timestampSec = String(Math.floor(attemptNow.getTime() / 1000));
				if (this.#config.kind === "feishu" && this.#config.signingSecret) {
					payloadObj.timestamp = timestampSec;
					payloadObj.sign = await computeFeishuSignature(timestampSec, this.#config.signingSecret);
				}

				const rawBody = JSON.stringify(payloadObj);

				if (this.#config.kind !== "feishu" && this.#config.signingSecret) {
					const signature = await computeWebhookSignature(rawBody, this.#config.signingSecret, timestampSec);
					headers["X-Omp-Timestamp"] = timestampSec;
					headers["X-Webhook-Timestamp"] = timestampSec;
					headers["X-Omp-Signature"] = signature;
					headers["X-Omp-Signature-256"] = signature;
				}

				const timeoutSignal = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
				const fetchSignal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
				const response = await this.#fetchImpl(webhookUrl, {
					method: "POST",
					headers,
					body: rawBody,
					signal: fetchSignal,
				});

				if (!response.ok) {
					const detail = await this.#readErrorBody(response);
					const error = detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;

					if (response.status === 429) {
						if (attempt < this.#maxRetries && !callerSignal?.aborted) {
							const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null, attemptNow);
							const delayMs =
								retryAfterMs !== null
									? retryAfterMs
									: Math.min(this.#maxRetryDelayMs, this.#retryBaseDelayMs * 2 ** attempt);
							if (delayMs <= this.#maxRetryDelayMs) {
								this.#lastError = error;
								await this.#sleepImpl(delayMs, callerSignal);
								if (callerSignal?.aborted) {
									return {
										ok: false,
										channelId: this.id,
										kind: this.kind,
										error: "Webhook delivery aborted",
										statusCode: 429,
									};
								}
								continue;
							}
						}
						this.#lastError = error;
						return {
							ok: false,
							channelId: this.id,
							kind: this.kind,
							error,
							statusCode: response.status,
						};
					}

					if (response.status >= 500 && response.status < 600) {
						if (attempt < this.#maxRetries && !callerSignal?.aborted) {
							const delayMs = Math.min(this.#maxRetryDelayMs, this.#retryBaseDelayMs * 2 ** attempt);
							this.#lastError = error;
							await this.#sleepImpl(delayMs, callerSignal);
							if (callerSignal?.aborted) {
								return {
									ok: false,
									channelId: this.id,
									kind: this.kind,
									error: "Webhook delivery aborted",
									statusCode: response.status,
								};
							}
							continue;
						}
						this.#lastError = error;
						return {
							ok: false,
							channelId: this.id,
							kind: this.kind,
							error,
							statusCode: response.status,
						};
					}

					// Fail fast on 4xx client errors (other than 429).
					this.#lastError = error;
					return {
						ok: false,
						channelId: this.id,
						kind: this.kind,
						error,
						statusCode: response.status,
					};
				}

				if (this.#config.kind === "feishu") {
					const feishuError = await this.#checkFeishuLogicalError(response);
					if (feishuError) {
						this.#lastError = feishuError;
						return {
							ok: false,
							channelId: this.id,
							kind: this.kind,
							error: feishuError,
							statusCode: response.status,
						};
					}
				}

				this.#lastError = undefined;
				return {
					ok: true,
					channelId: this.id,
					kind: this.kind,
					statusCode: response.status,
				};
			} catch (err) {
				const error = err instanceof Error ? err.message : String(err);
				if (callerSignal?.aborted) {
					this.#lastError = error;
					return {
						ok: false,
						channelId: this.id,
						kind: this.kind,
						error,
					};
				}
				if (attempt < this.#maxRetries) {
					const delayMs = Math.min(this.#maxRetryDelayMs, this.#retryBaseDelayMs * 2 ** attempt);
					this.#lastError = error;
					await this.#sleepImpl(delayMs, callerSignal);
					if (callerSignal?.aborted) {
						return { ok: false, channelId: this.id, kind: this.kind, error: "Webhook delivery aborted" };
					}
					continue;
				}
				this.#lastError = error;
				return {
					ok: false,
					channelId: this.id,
					kind: this.kind,
					error,
				};
			}
		}

		return {
			ok: false,
			channelId: this.id,
			kind: this.kind,
			error: this.#lastError ?? "Webhook delivery failed after retries",
		};
	}

	async #readErrorBody(response: Response): Promise<string> {
		try {
			const text = (await response.text()).trim();
			return truncate(text, 240);
		} catch {
			return "";
		}
	}

	async #checkFeishuLogicalError(response: Response): Promise<string | null> {
		try {
			const text = (await response.text()).trim();
			if (!text) return null;
			const parsed = JSON.parse(text) as Record<string, unknown>;
			if (typeof parsed.code === "number" && parsed.code !== 0) {
				const msg = typeof parsed.msg === "string" ? parsed.msg : "Feishu API error";
				return `Feishu error ${parsed.code}: ${msg}`;
			}
			if (typeof parsed.StatusCode === "number" && parsed.StatusCode !== 0) {
				const msg = typeof parsed.StatusMessage === "string" ? parsed.StatusMessage : "Feishu webhook error";
				return `Feishu error ${parsed.StatusCode}: ${msg}`;
			}
			return null;
		} catch {
			return null;
		}
	}
}
