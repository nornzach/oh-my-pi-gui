/**
 * Zero-public-URL two-way Feishu / Lark WebSocket Long Connection (`长连接`)
 * adapter built with pure TypeScript, our zero-dep `feishu-pbbp2.ts` protobuf
 * codec, native `WebSocket`, and `fetch` (zero external Lark/Feishu SDKs).
 *
 * Protocol:
 * - Bootstraps WSS endpoint via `POST /callback/ws/endpoint` (`{ AppID, AppSecret }`).
 * - Sends binary `pbbp2.Frame` CONTROL pings every `PingInterval` seconds.
 * - Reassembles multi-frame DATA payloads (`message_id` / `sum` / `seq`, 30s TTL)
 *   and immediately ACKs DATA frames within Feishu's 3-second deadline.
 * - Handles `im.message.receive_v1` events (dedupe + allowlist -> `onMessage`) and
 *   `card.action.trigger` v2.0 interactive callbacks (`onAction` -> toast response).
 * - Sends outbound messages & Card JSON 2.0 interactive cards via cached
 *   `tenant_access_token` (`POST /open-apis/im/v1/messages?receive_id_type=chat_id`).
 */

import { createHash } from "node:crypto";
import { redactBotSecrets } from "../../../shared/bot-core/secrets";
import {
	decodePbbp2Frame,
	encodePbbp2Frame,
	getPbbp2Header,
	PBBP2_METHOD_CONTROL,
	PBBP2_METHOD_DATA,
	type Pbbp2Frame,
	withPbbp2Header,
} from "./feishu-pbbp2";
import type {
	ChannelActionKind,
	ChannelActionOutcome,
	ChannelInboundCallbacks,
	ChannelSendResult,
	ChannelTestResult,
	ChannelWebSocketFactory,
	ChannelWebSocketLike,
	FeishuChannelConfig,
	FetchLike,
	InboundChannelAction,
	InboundChannelMessage,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
} from "./types";

const FEISHU_CHINA_BASE = "https://open.feishu.cn";
const LARK_INTL_BASE = "https://open.larksuite.com";
const SEND_TIMEOUT_MS = 15_000;
const CARD_ACTION_TIMEOUT_MS = 2_400; // Strictly under Feishu's 3s card callback ACK deadline
const DEFAULT_PING_INTERVAL_SEC = 120;
const CHUNK_REASSEMBLY_TTL_MS = 30_000;
const MAX_INFLIGHT_CHUNK_BUFFERS = 256;
const MAX_CHUNKS_PER_MESSAGE = 128;
const MAX_REASSEMBLED_BYTES = 4 * 1024 * 1024;
const MAX_DEDUPE_EVENTS = 500;
const MAX_HUMAN_REQUEST_KEYS = 500;
const MAX_FEISHU_TEXT_CHARS = 3_900;
const RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 5_000, 15_000, 30_000];
const TOKEN_REFRESH_SKEW_MS = 5 * 60_000;

export interface FeishuWsAdapterOptions {
	callbacks?: ChannelInboundCallbacks;
	fetchImpl?: FetchLike;
	webSocketFactory?: ChannelWebSocketFactory;
	now?: () => Date;
	reconnectDelaysMs?: readonly number[];
}

interface ChunkAssembly {
	sum: number;
	received: number;
	totalBytes: number;
	chunks: Array<Uint8Array | undefined>;
	expiresAt: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function defaultWebSocketFactory(url: string): ChannelWebSocketLike {
	return new WebSocket(url) as unknown as ChannelWebSocketLike;
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function chunkText(text: string, maxChars = MAX_FEISHU_TEXT_CHARS): string[] {
	if (text.length <= maxChars) return [text];
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > maxChars) {
		const slice = remaining.slice(0, maxChars);
		let splitAt = slice.lastIndexOf("\n");
		if (splitAt < Math.floor(maxChars * 0.4)) splitAt = slice.lastIndexOf(" ");
		if (splitAt <= 0) splitAt = maxChars;
		chunks.push(remaining.slice(0, splitAt).trimEnd());
		remaining = remaining.slice(splitAt).trimStart();
	}
	if (remaining.length > 0) chunks.push(remaining);
	return chunks;
}

function hashShortKey(fullId: string): string {
	return createHash("sha256").update(fullId, "utf8").digest("base64url").slice(0, 10);
}

function bytesToBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function parseServiceIdFromWsUrl(wsUrl: string): number {
	try {
		const parsed = new URL(wsUrl);
		const raw = parsed.searchParams.get("service_id");
		const num = raw ? Number.parseInt(raw, 10) : 0;
		return Number.isFinite(num) ? num : 0;
	} catch {
		return 0;
	}
}

export function isAllowedFeishuWsUrl(wsUrl: string, apiBaseUrl: string): boolean {
	try {
		const parsed = new URL(wsUrl);
		const api = new URL(apiBaseUrl);
		const host = parsed.hostname.toLowerCase();
		const allowPlainWs = api.protocol === "http:" && host === api.hostname.toLowerCase();
		if (parsed.protocol !== "wss:" && !(allowPlainWs && parsed.protocol === "ws:")) {
			return false;
		}
		return (
			host === "feishu.cn" ||
			host.endsWith(".feishu.cn") ||
			host === "larksuite.com" ||
			host.endsWith(".larksuite.com") ||
			host === "larkoffice.com" ||
			host.endsWith(".larkoffice.com") ||
			host === api.hostname.toLowerCase()
		);
	} catch {
		return false;
	}
}

export function parseFeishuCallbackAction(rawValue: unknown): { action: ChannelActionKind; targetId: string } | null {
	let callbackData = "";
	if (typeof rawValue === "string") {
		callbackData = rawValue.trim();
	} else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
		const rec = rawValue as Record<string, unknown>;
		if (typeof rec.callback_data === "string") {
			callbackData = rec.callback_data.trim();
		} else if (typeof rec.action === "string" && typeof rec.targetId === "string" && rec.targetId.trim()) {
			const act = rec.action.trim();
			if (
				act === "approve" ||
				act === "reject" ||
				act === "briefing_up" ||
				act === "briefing_down" ||
				act === "human_request_ack" ||
				act === "human_request_done" ||
				act === "human_request_dismiss"
			) {
				return { action: act, targetId: rec.targetId.trim() };
			}
		}
	}
	if (!callbackData) return null;
	if (callbackData.startsWith("ap:ok:")) {
		const id = callbackData.slice(6).trim();
		return id ? { action: "approve", targetId: id } : null;
	}
	if (callbackData.startsWith("ap:no:")) {
		const id = callbackData.slice(6).trim();
		return id ? { action: "reject", targetId: id } : null;
	}
	if (callbackData.startsWith("bf:up:")) {
		const id = callbackData.slice(6).trim();
		return id ? { action: "briefing_up", targetId: id } : null;
	}
	if (callbackData.startsWith("bf:down:")) {
		const id = callbackData.slice(8).trim();
		return id ? { action: "briefing_down", targetId: id } : null;
	}
	if (callbackData.startsWith("hr:")) {
		const parts = callbackData.split(":");
		if (parts.length === 3 && parts[1]) {
			if (parts[2] === "ack") return { action: "human_request_ack", targetId: parts[1] };
			if (parts[2] === "done") return { action: "human_request_done", targetId: parts[1] };
			if (parts[2] === "dismiss") return { action: "human_request_dismiss", targetId: parts[1] };
		}
	}
	return null;
}

export class FeishuWsAdapter implements MessagingChannelAdapter {
	readonly id: string;
	readonly kind = "feishu" as const;

	readonly #appId: string;
	readonly #appSecret: string;
	readonly #apiBaseUrl: string;
	readonly #allowedChatIds: string[];
	readonly #allowedChatSet: Set<string>;
	readonly #allowedUserSet: Set<string>;
	readonly #allowApprovals: boolean;
	readonly #allowInboundCommands: boolean;
	readonly #callbacks: ChannelInboundCallbacks;
	readonly #fetchImpl: FetchLike;
	readonly #webSocketFactory: ChannelWebSocketFactory;
	readonly #now: () => Date;
	readonly #reconnectDelaysMs: readonly number[];

	#running = false;
	#socket: ChannelWebSocketLike | null = null;
	#serviceId = 0;
	#pingIntervalMs = DEFAULT_PING_INTERVAL_SEC * 1_000;
	#pingTimer: NodeJS.Timeout | null = null;
	#reconnectTimer: NodeJS.Timeout | null = null;
	#reconnectAttempt = 0;
	#seqCounter = 1n;
	#tenantToken: string | null = null;
	#tenantTokenExpiresAt = 0;
	#lastError?: string;
	readonly #seenEventIds = new Set<string>();
	readonly #chunkBuffers = new Map<string, ChunkAssembly>();
	readonly #humanRequestIdsByShortKey = new Map<string, string>();
	readonly #chatQueues = new Map<string, Promise<void>>();

	constructor(config: FeishuChannelConfig, options: FeishuWsAdapterOptions = {}) {
		this.id = config.id;
		this.#appId = config.appId?.trim() ?? "";
		this.#appSecret = config.appSecret?.trim() ?? "";
		const defaultBase = config.domain === "lark" ? LARK_INTL_BASE : FEISHU_CHINA_BASE;
		this.#apiBaseUrl = (config.apiBaseUrl ?? defaultBase).replace(/\/+$/, "");
		const combinedChats = [...(config.allowedChatIds ?? []), ...(config.allowedChannelIds ?? [])]
			.map(s => s.trim())
			.filter(Boolean);
		this.#allowedChatIds = [...new Set(combinedChats)];
		this.#allowedChatSet = new Set(this.#allowedChatIds);
		this.#allowedUserSet = new Set((config.allowedUserIds ?? []).map(s => s.trim()).filter(Boolean));
		this.#allowApprovals = config.allowApprovals !== false;
		this.#allowInboundCommands = config.allowInboundCommands !== false;
		this.#callbacks = options.callbacks ?? {};
		this.#fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
		this.#webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
		this.#now = options.now ?? (() => new Date());
		this.#reconnectDelaysMs = options.reconnectDelaysMs ?? RECONNECT_BACKOFF_MS;
	}

	get lastError(): string | undefined {
		return this.#lastError;
	}

	async start(): Promise<void> {
		if (this.#running) return;
		if (!this.#appId || !this.#appSecret) {
			this.#lastError = "Feishu/Lark WS mode requires both appId and appSecret.";
			return;
		}
		this.#running = true;
		this.#reconnectAttempt = 0;
		this.#lastError = undefined;
		await this.#connectWs();
	}

	async stop(): Promise<void> {
		this.#running = false;
		this.#clearPingTimer();
		if (this.#reconnectTimer !== null) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		this.#chunkBuffers.clear();
		const sock = this.#socket;
		this.#socket = null;
		if (sock) {
			try {
				sock.close(1000, "Channel stopped");
			} catch {
				// ignore
			}
		}
	}

	async sendBriefing(payload: OutboundBriefingPayload, signal?: AbortSignal): Promise<ChannelSendResult> {
		const template = payload.tier === "urgent" ? "red" : payload.tier === "proactive" ? "orange" : "blue";
		const card = {
			schema: "2.0",
			header: {
				template,
				title: { tag: "plain_text", content: truncateText(`${payload.botName}: ${payload.title}`, 140) },
			},
			body: {
				elements: [
					{
						tag: "markdown",
						content: truncateText(`**${payload.summary}**\n\n${payload.bodyMd}`, 3_200),
					},
					{
						tag: "column_set",
						columns: [
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "👍 Useful" },
										type: "default",
										behaviors: [
											{ type: "callback", value: { callback_data: `bf:up:${payload.briefingId}` } },
										],
									},
								],
							},
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "👎 Noise" },
										type: "default",
										behaviors: [
											{ type: "callback", value: { callback_data: `bf:down:${payload.briefingId}` } },
										],
									},
								],
							},
						],
					},
				],
			},
		};
		return await this.#sendToChats("interactive", JSON.stringify(card), undefined, signal);
	}

	async sendApproval(
		payload: OutboundApprovalPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const taintNote = payload.tainted ? "\n⚠️ **Untrusted external input involved**" : "";
		const card = {
			schema: "2.0",
			header: {
				template: "orange",
				title: { tag: "plain_text", content: truncateText(`⚠️ Approval: ${payload.title}`, 140) },
			},
			body: {
				elements: [
					{
						tag: "markdown",
						content: truncateText(
							`**Bot:** ${payload.botName}\n**Risk:** \`${payload.riskCategory}\`${taintNote}\n\n${payload.actionSummary}`,
							3_200,
						),
					},
					{
						tag: "column_set",
						columns: [
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "✅ Approve" },
										type: "primary",
										behaviors: [
											{ type: "callback", value: { callback_data: `ap:ok:${payload.approvalId}` } },
										],
									},
								],
							},
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "❌ Reject" },
										type: "danger",
										behaviors: [
											{ type: "callback", value: { callback_data: `ap:no:${payload.approvalId}` } },
										],
									},
								],
							},
						],
					},
				],
			},
		};
		return await this.#sendToChats("interactive", JSON.stringify(card), chatId, signal);
	}

	async sendHumanRequest(
		payload: OutboundHumanRequestPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const shortKey = this.#registerHumanRequestKey(payload.requestId);
		const urlLine = payload.url ? `\n\n[Open in omp](${payload.url})` : "";
		const card = {
			schema: "2.0",
			header: {
				template: "purple",
				title: { tag: "plain_text", content: truncateText(`🙋 Human Input: ${payload.title}`, 140) },
			},
			body: {
				elements: [
					{
						tag: "markdown",
						content: truncateText(`**${payload.botName}**\n\n${payload.prompt}${urlLine}`, 3_200),
					},
					{
						tag: "column_set",
						columns: [
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "✅ Done" },
										type: "primary",
										behaviors: [
											{
												type: "callback",
												value: { callback_data: `hr:${shortKey}:done`, requestId: payload.requestId },
											},
										],
									},
								],
							},
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "👀 Ack" },
										type: "default",
										behaviors: [
											{
												type: "callback",
												value: { callback_data: `hr:${shortKey}:ack`, requestId: payload.requestId },
											},
										],
									},
								],
							},
							{
								tag: "column",
								width: "auto",
								elements: [
									{
										tag: "button",
										text: { tag: "plain_text", content: "✖️ Dismiss" },
										type: "danger",
										behaviors: [
											{
												type: "callback",
												value: { callback_data: `hr:${shortKey}:dismiss`, requestId: payload.requestId },
											},
										],
									},
								],
							},
						],
					},
				],
			},
		};
		return await this.#sendToChats("interactive", JSON.stringify(card), chatId, signal);
	}

	async sendText(text: string, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult> {
		const chunks = chunkText(text);
		let lastResult: ChannelSendResult = { ok: true, channelId: this.id, kind: this.kind };
		for (const chunk of chunks) {
			lastResult = await this.#sendToChats("text", JSON.stringify({ text: chunk }), chatId, signal);
			if (!lastResult.ok) return lastResult;
		}
		return lastResult;
	}

	async testConnection(): Promise<ChannelTestResult> {
		if (!this.#appId || !this.#appSecret) {
			return { ok: false, message: "Feishu/Lark WS mode requires both appId and appSecret." };
		}
		const startedAt = Date.now();
		const token = await this.#getTenantAccessToken(true);
		if (!token.ok) {
			return {
				ok: false,
				message: `Feishu/Lark auth failed: ${token.error ?? "could not obtain tenant_access_token"}`,
				latencyMs: Date.now() - startedAt,
			};
		}
		return {
			ok: true,
			message: `Verified Feishu/Lark App credentials (${this.#apiBaseUrl})`,
			latencyMs: Date.now() - startedAt,
		};
	}

	#registerHumanRequestKey(fullId: string): string {
		const shortKey = hashShortKey(fullId);
		if (this.#humanRequestIdsByShortKey.has(shortKey)) {
			this.#humanRequestIdsByShortKey.delete(shortKey);
		}
		this.#humanRequestIdsByShortKey.set(shortKey, fullId);
		while (this.#humanRequestIdsByShortKey.size > MAX_HUMAN_REQUEST_KEYS) {
			const oldest = this.#humanRequestIdsByShortKey.keys().next().value;
			if (!oldest) break;
			this.#humanRequestIdsByShortKey.delete(oldest);
		}
		return shortKey;
	}

	async #connectWs(): Promise<void> {
		if (!this.#running) return;
		const endpoint = await this.#fetchWsEndpoint();
		if (!this.#running) return;
		if (!endpoint.ok || !endpoint.url) {
			this.#lastError = this.#sanitizeError(`Feishu WS bootstrap failed: ${endpoint.error ?? "unknown error"}`);
			if (endpoint.fatal) {
				this.#running = false;
				return;
			}
			this.#scheduleReconnect();
			return;
		}
		if (!isAllowedFeishuWsUrl(endpoint.url, this.#apiBaseUrl)) {
			this.#lastError = "Rejected untrusted Feishu/Lark WebSocket endpoint URL.";
			this.#running = false;
			return;
		}

		this.#serviceId = parseServiceIdFromWsUrl(endpoint.url);
		if (endpoint.pingIntervalSec && endpoint.pingIntervalSec > 0) {
			this.#pingIntervalMs = Math.max(5_000, Math.floor(endpoint.pingIntervalSec * 1_000));
		}

		let ws: ChannelWebSocketLike;
		try {
			ws = this.#webSocketFactory(endpoint.url);
			ws.binaryType = "arraybuffer";
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
			this.#scheduleReconnect();
			return;
		}
		this.#socket = ws;

		ws.addEventListener("open", () => {
			if (this.#socket !== ws) return;
			this.#reconnectAttempt = 0;
			this.#lastError = undefined;
			this.#startPingTimer(ws);
		});

		ws.addEventListener("message", event => {
			if (this.#socket !== ws) return;
			void this.#handleWsMessage(ws, event.data);
		});

		ws.addEventListener("error", event => {
			if (this.#socket !== ws) return;
			this.#lastError = this.#sanitizeError(event instanceof Error ? event : "Feishu WebSocket error");
		});

		ws.addEventListener("close", () => {
			if (this.#socket !== ws) return;
			this.#clearPingTimer();
			this.#socket = null;
			if (this.#running) {
				this.#scheduleReconnect();
			}
		});
	}

	#clearPingTimer(): void {
		if (this.#pingTimer !== null) {
			clearInterval(this.#pingTimer);
			this.#pingTimer = null;
		}
	}

	#startPingTimer(ws: ChannelWebSocketLike): void {
		this.#clearPingTimer();
		this.#pingTimer = setInterval(() => {
			if (this.#socket !== ws || !this.#running) return;
			this.#pruneExpiredChunks();
			const seqId = this.#seqCounter++;
			const pingBytes = encodePbbp2Frame({
				seqId,
				logId: 0n,
				service: this.#serviceId,
				method: PBBP2_METHOD_CONTROL,
				headers: [{ key: "type", value: "ping" }],
			});
			try {
				ws.send(pingBytes);
			} catch {
				// close handler triggers reconnect
			}
		}, this.#pingIntervalMs);
		this.#pingTimer.unref?.();
	}

	#scheduleReconnect(): void {
		if (!this.#running || this.#reconnectTimer !== null) return;
		const delay =
			this.#reconnectDelaysMs[Math.min(this.#reconnectAttempt, this.#reconnectDelaysMs.length - 1)] ?? 30_000;
		this.#reconnectAttempt += 1;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (this.#running) {
				void this.#connectWs();
			}
		}, delay);
		this.#reconnectTimer.unref?.();
	}

	async #handleWsMessage(ws: ChannelWebSocketLike, rawData: unknown): Promise<void> {
		let bytes: Uint8Array;
		if (rawData instanceof Uint8Array) {
			bytes = rawData;
		} else if (rawData instanceof ArrayBuffer) {
			bytes = new Uint8Array(rawData);
		} else if (typeof Blob !== "undefined" && rawData instanceof Blob) {
			bytes = new Uint8Array(await rawData.arrayBuffer());
		} else {
			return;
		}

		let frame: Pbbp2Frame;
		try {
			frame = decodePbbp2Frame(bytes);
		} catch {
			return;
		}

		if (frame.method === PBBP2_METHOD_CONTROL) {
			const msgType = getPbbp2Header(frame, "type");
			if (msgType === "pong" && frame.payload && frame.payload.byteLength > 0) {
				try {
					const cfg = JSON.parse(textDecoder.decode(frame.payload)) as { PingInterval?: number };
					if (typeof cfg.PingInterval === "number" && cfg.PingInterval >= 5) {
						const nextMs = Math.floor(cfg.PingInterval * 1_000);
						if (nextMs !== this.#pingIntervalMs) {
							this.#pingIntervalMs = nextMs;
							this.#startPingTimer(ws);
						}
					}
				} catch {
					// ignore non-JSON pong payload
				}
			} else if (msgType === "ping") {
				const pong = encodePbbp2Frame({
					seqId: frame.seqId,
					logId: frame.logId,
					service: frame.service,
					method: PBBP2_METHOD_CONTROL,
					headers: withPbbp2Header(frame.headers, "type", "pong"),
				});
				try {
					ws.send(pong);
				} catch {
					// ignore
				}
			}
			return;
		}

		if (frame.method !== PBBP2_METHOD_DATA) return;

		const payloadBytes = this.#reassembleDataPayload(frame);
		if (!payloadBytes) return;

		const startedAt = Date.now();
		const frameType = getPbbp2Header(frame, "type") ?? "event";
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(textDecoder.decode(payloadBytes)) as Record<string, unknown>;
		} catch {
			this.#sendDataAck(ws, frame, 200, undefined, Date.now() - startedAt);
			return;
		}

		if (frameType === "card") {
			const cardResp = await this.#handleCardAction(parsed);
			this.#sendDataAck(ws, frame, 200, cardResp, Date.now() - startedAt);
			return;
		}

		// Regular event: ACK immediately (<3s) before running async message handlers.
		this.#sendDataAck(ws, frame, 200, undefined, Date.now() - startedAt);
		this.#handleEventPayload(parsed);
	}

	#reassembleDataPayload(frame: Pbbp2Frame): Uint8Array | null {
		const chunk = frame.payload ?? new Uint8Array(0);
		const sumRaw = Number.parseInt(getPbbp2Header(frame, "sum") ?? "1", 10);
		const seqRaw = Number.parseInt(getPbbp2Header(frame, "seq") ?? "0", 10);
		const sum = Number.isInteger(sumRaw) && sumRaw >= 1 ? sumRaw : 1;
		const seq = Number.isInteger(seqRaw) && seqRaw >= 0 ? seqRaw : 0;
		if (sum > MAX_CHUNKS_PER_MESSAGE) return null;
		if (sum <= 1) return chunk;

		const messageId = getPbbp2Header(frame, "message_id");
		if (!messageId || seq >= sum) return null;

		this.#pruneExpiredChunks();
		let entry = this.#chunkBuffers.get(messageId);
		if (!entry) {
			if (this.#chunkBuffers.size >= MAX_INFLIGHT_CHUNK_BUFFERS) {
				const oldestKey = this.#chunkBuffers.keys().next().value;
				if (oldestKey) this.#chunkBuffers.delete(oldestKey);
			}
			entry = {
				sum,
				received: 0,
				totalBytes: 0,
				chunks: new Array<Uint8Array | undefined>(sum),
				expiresAt: Date.now() + CHUNK_REASSEMBLY_TTL_MS,
			};
			this.#chunkBuffers.set(messageId, entry);
		}
		if (!entry.chunks[seq]) {
			entry.totalBytes += chunk.byteLength;
			if (entry.totalBytes > MAX_REASSEMBLED_BYTES) {
				this.#chunkBuffers.delete(messageId);
				return null;
			}
			entry.chunks[seq] = chunk;
			entry.received += 1;
		}
		if (entry.received < entry.sum) return null;

		this.#chunkBuffers.delete(messageId);
		const combined = new Uint8Array(entry.totalBytes);
		let offset = 0;
		for (const part of entry.chunks) {
			if (!part) return null;
			combined.set(part, offset);
			offset += part.byteLength;
		}
		return combined;
	}

	#pruneExpiredChunks(): void {
		const nowMs = Date.now();
		for (const [key, entry] of this.#chunkBuffers.entries()) {
			if (entry.expiresAt <= nowMs) {
				this.#chunkBuffers.delete(key);
			}
		}
	}

	#sendDataAck(
		ws: ChannelWebSocketLike,
		requestFrame: Pbbp2Frame,
		code: number,
		cardData: Record<string, unknown> | undefined,
		elapsedMs: number,
	): void {
		const ackPayload = JSON.stringify({
			code,
			headers: {},
			...(cardData ? { data: bytesToBase64(textEncoder.encode(JSON.stringify(cardData))) } : {}),
		});
		const ackFrame = encodePbbp2Frame({
			seqId: requestFrame.seqId,
			logId: requestFrame.logId,
			service: requestFrame.service,
			method: PBBP2_METHOD_DATA,
			headers: withPbbp2Header(requestFrame.headers, "biz_rt", String(Math.max(0, Math.round(elapsedMs)))),
			payload: textEncoder.encode(ackPayload),
			...(requestFrame.logIdNew ? { logIdNew: requestFrame.logIdNew } : {}),
		});
		try {
			ws.send(ackFrame);
		} catch {
			// ignore send error on closing socket
		}
	}

	#handleEventPayload(payload: Record<string, unknown>): void {
		if (!this.#allowInboundCommands) return;
		const header =
			payload.header && typeof payload.header === "object" ? (payload.header as Record<string, unknown>) : null;
		const eventType = typeof header?.event_type === "string" ? header.event_type : "";
		if (eventType !== "im.message.receive_v1") return;

		const eventId = typeof header?.event_id === "string" ? header.event_id.trim() : "";
		if (eventId) {
			if (this.#seenEventIds.has(eventId)) return;
			this.#seenEventIds.add(eventId);
			while (this.#seenEventIds.size > MAX_DEDUPE_EVENTS) {
				const oldest = this.#seenEventIds.values().next().value;
				if (!oldest) break;
				this.#seenEventIds.delete(oldest);
			}
		}

		const event =
			payload.event && typeof payload.event === "object" ? (payload.event as Record<string, unknown>) : null;
		if (!event) return;
		const sender =
			event.sender && typeof event.sender === "object" ? (event.sender as Record<string, unknown>) : null;
		if (sender?.sender_type === "app") return;
		const senderIdObj =
			sender?.sender_id && typeof sender.sender_id === "object"
				? (sender.sender_id as Record<string, unknown>)
				: null;
		const senderId =
			(typeof senderIdObj?.open_id === "string" && senderIdObj.open_id.trim()) ||
			(typeof senderIdObj?.user_id === "string" && senderIdObj.user_id.trim()) ||
			"";

		const message =
			event.message && typeof event.message === "object" ? (event.message as Record<string, unknown>) : null;
		if (!message) return;
		const chatId = typeof message.chat_id === "string" ? message.chat_id.trim() : "";
		const chatType = typeof message.chat_type === "string" ? message.chat_type : "";
		if (!chatId || !senderId) return;

		// Fail-closed when both allowlists are empty; DMs require explicit allowedUserIds or explicit DM chatId match (RT4-02).
		if (this.#allowedChatSet.size === 0 && this.#allowedUserSet.size === 0) {
			return;
		}
		if (chatType === "p2p") {
			const userAllowed = this.#allowedUserSet.size > 0 && this.#allowedUserSet.has(senderId);
			const chatAllowed = this.#allowedChatSet.size > 0 && this.#allowedChatSet.has(chatId);
			if (this.#allowedUserSet.size > 0 ? !userAllowed : !chatAllowed) {
				return;
			}
		} else {
			if (this.#allowedChatSet.size > 0 && !this.#allowedChatSet.has(chatId)) {
				return;
			}
			if (this.#allowedUserSet.size > 0 && !this.#allowedUserSet.has(senderId)) {
				return;
			}
		}

		let text = "";
		if (typeof message.content === "string") {
			try {
				const contentObj = JSON.parse(message.content) as { text?: unknown };
				if (typeof contentObj.text === "string") {
					text = contentObj.text.replace(/@_user_\d+\s*/g, "").trim();
				}
			} catch {
				text = message.content.trim();
			}
		}
		if (!text) return;

		const inbound: InboundChannelMessage = {
			channelId: this.id,
			kind: this.kind,
			senderId,
			chatId,
			text,
			receivedAt: this.#now().toISOString(),
		};

		const prev = this.#chatQueues.get(chatId) ?? Promise.resolve();
		const next = prev
			.catch(() => undefined)
			.then(async () => {
				if (!this.#running) return;
				try {
					await this.#callbacks.onMessage?.(inbound);
				} catch (err) {
					this.#lastError = this.#sanitizeError(err);
				}
			});
		this.#chatQueues.set(chatId, next);
		void next.finally(() => {
			if (this.#chatQueues.get(chatId) === next) {
				this.#chatQueues.delete(chatId);
			}
		});
	}

	async #handleCardAction(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
		const event =
			payload.event && typeof payload.event === "object" ? (payload.event as Record<string, unknown>) : payload;
		const operator =
			event.operator && typeof event.operator === "object" ? (event.operator as Record<string, unknown>) : null;
		const context =
			event.context && typeof event.context === "object" ? (event.context as Record<string, unknown>) : null;
		const actionObj =
			event.action && typeof event.action === "object" ? (event.action as Record<string, unknown>) : null;

		const senderId =
			(typeof operator?.open_id === "string" && operator.open_id.trim()) ||
			(typeof operator?.user_id === "string" && operator.user_id.trim()) ||
			"";
		const chatId = typeof context?.open_chat_id === "string" ? context.open_chat_id.trim() : "";

		const parsed = parseFeishuCallbackAction(actionObj?.value);
		if (!parsed) {
			return { toast: { type: "info", content: "Ignored unrecognized card action." } };
		}

		if (this.#allowedChatSet.size === 0 && this.#allowedUserSet.size === 0) {
			return { toast: { type: "error", content: "Channel allowlist is not configured." } };
		}
		if (this.#allowedUserSet.size > 0 && (!senderId || !this.#allowedUserSet.has(senderId))) {
			return { toast: { type: "error", content: "Unauthorized user for this action." } };
		}
		if (this.#allowedChatSet.size > 0 && (!chatId || !this.#allowedChatSet.has(chatId))) {
			if (!(this.#allowedUserSet.size > 0 && senderId && this.#allowedUserSet.has(senderId))) {
				return { toast: { type: "error", content: "Unauthorized chat for this action." } };
			}
		}
		if (!this.#allowApprovals && (parsed.action === "approve" || parsed.action === "reject")) {
			return { toast: { type: "warning", content: "Approvals are disabled on this channel." } };
		}

		let resolvedTargetId = parsed.targetId;
		if (
			parsed.action === "human_request_ack" ||
			parsed.action === "human_request_done" ||
			parsed.action === "human_request_dismiss"
		) {
			const rawValue =
				actionObj?.value && typeof actionObj.value === "object"
					? (actionObj.value as Record<string, unknown>)
					: null;
			resolvedTargetId =
				this.#humanRequestIdsByShortKey.get(parsed.targetId) ??
				(typeof rawValue?.requestId === "string" && rawValue.requestId.trim()
					? rawValue.requestId.trim()
					: parsed.targetId);
		}

		const inboundAction: InboundChannelAction = {
			channelId: this.id,
			kind: this.kind,
			senderId,
			chatId,
			action: parsed.action,
			targetId: resolvedTargetId,
		};

		try {
			const outcome = await this.#invokeActionWithTimeout(inboundAction);
			if (outcome?.ok === false) {
				return { toast: { type: "error", content: outcome.message || "Action failed." } };
			}
			return { toast: { type: "success", content: outcome?.message || "Action recorded." } };
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
			return { toast: { type: "error", content: "Failed to process action." } };
		}
	}

	async #invokeActionWithTimeout(action: InboundChannelAction): Promise<ChannelActionOutcome | undefined> {
		if (!this.#callbacks.onAction) return undefined;
		const timeout = Promise.withResolvers<ChannelActionOutcome>();
		const timer = setTimeout(() => {
			timeout.resolve({ ok: true, message: "Action queued." });
		}, CARD_ACTION_TIMEOUT_MS);
		timer.unref?.();
		try {
			const outcome = await Promise.race([Promise.resolve(this.#callbacks.onAction(action)), timeout.promise]);
			return outcome ?? undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	async #fetchWsEndpoint(): Promise<{
		ok: boolean;
		url?: string;
		pingIntervalSec?: number;
		fatal?: boolean;
		error?: string;
	}> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
		timer.unref?.();
		try {
			const res = await this.#fetchImpl(`${this.#apiBaseUrl}/callback/ws/endpoint`, {
				method: "POST",
				headers: { "Content-Type": "application/json; charset=utf-8" },
				body: JSON.stringify({ AppID: this.#appId, AppSecret: this.#appSecret }),
				signal: controller.signal,
			});
			const text = await res.text();
			let parsed: {
				code?: number;
				msg?: string;
				data?: { URL?: string; ClientConfig?: { PingInterval?: number } };
			} = {};
			try {
				parsed = JSON.parse(text) as typeof parsed;
			} catch {
				// ignore
			}
			if (!res.ok) {
				return {
					ok: false,
					fatal: res.status === 401 || res.status === 403,
					error: this.#sanitizeError(parsed.msg || `HTTP ${res.status}`),
				};
			}
			if (parsed.code !== 0 || !parsed.data?.URL) {
				return {
					ok: false,
					fatal: parsed.code === 1000040343 || parsed.code === 1000040344,
					error: this.#sanitizeError(parsed.msg || `Feishu WS endpoint error (code=${parsed.code ?? "unknown"})`),
				};
			}
			return {
				ok: true,
				url: parsed.data.URL,
				pingIntervalSec: parsed.data.ClientConfig?.PingInterval,
			};
		} catch (err) {
			return { ok: false, error: this.#sanitizeError(err) };
		} finally {
			clearTimeout(timer);
		}
	}

	async #getTenantAccessToken(forceRefresh = false): Promise<{ ok: boolean; token?: string; error?: string }> {
		const nowMs = this.#now().getTime();
		if (!forceRefresh && this.#tenantToken && nowMs < this.#tenantTokenExpiresAt - TOKEN_REFRESH_SKEW_MS) {
			return { ok: true, token: this.#tenantToken };
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
		timer.unref?.();
		try {
			const res = await this.#fetchImpl(`${this.#apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
				method: "POST",
				headers: { "Content-Type": "application/json; charset=utf-8" },
				body: JSON.stringify({ app_id: this.#appId, app_secret: this.#appSecret }),
				signal: controller.signal,
			});
			const text = await res.text();
			let parsed: { code?: number; msg?: string; tenant_access_token?: string; expire?: number } = {};
			try {
				parsed = JSON.parse(text) as typeof parsed;
			} catch {
				// ignore
			}
			if (!res.ok || parsed.code !== 0 || !parsed.tenant_access_token) {
				return {
					ok: false,
					error: this.#sanitizeError(parsed.msg || `HTTP ${res.status}`),
				};
			}
			const expireSec = typeof parsed.expire === "number" && parsed.expire > 0 ? parsed.expire : 7200;
			this.#tenantToken = parsed.tenant_access_token;
			this.#tenantTokenExpiresAt = nowMs + expireSec * 1_000;
			return { ok: true, token: this.#tenantToken };
		} catch (err) {
			return { ok: false, error: this.#sanitizeError(err) };
		} finally {
			clearTimeout(timer);
		}
	}

	async #sendToChats(
		msgType: "text" | "interactive",
		content: string,
		explicitChatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		if (!this.#appId || !this.#appSecret) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "Feishu/Lark credentials are not configured.",
			};
		}
		const targetChats = explicitChatId?.trim() ? [explicitChatId.trim()] : this.#allowedChatIds;
		if (targetChats.length === 0) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "No target Feishu chat IDs configured (set allowedChatIds or allowedChannelIds).",
			};
		}
		const tokenRes = await this.#getTenantAccessToken();
		if (!tokenRes.ok || !tokenRes.token) {
			this.#lastError = tokenRes.error;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: tokenRes.error ?? "Failed to obtain Feishu tenant_access_token",
			};
		}

		let anySuccess = false;
		let lastError: string | undefined;
		let lastStatusCode: number | undefined;
		for (const receiveId of targetChats) {
			if (signal?.aborted) {
				return { ok: false, channelId: this.id, kind: this.kind, error: "Feishu send aborted." };
			}
			const controller = new AbortController();
			const onAbort = (): void => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
			timer.unref?.();
			try {
				const res = await this.#fetchImpl(`${this.#apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${tokenRes.token}`,
						"Content-Type": "application/json; charset=utf-8",
					},
					body: JSON.stringify({ receive_id: receiveId, msg_type: msgType, content }),
					signal: controller.signal,
				});
				const rawText = await res.text();
				let parsed: { code?: number; msg?: string } = {};
				try {
					parsed = JSON.parse(rawText) as typeof parsed;
				} catch {
					// ignore
				}
				if (res.ok && (parsed.code === undefined || parsed.code === 0)) {
					anySuccess = true;
				} else {
					lastError = this.#sanitizeError(parsed.msg || `HTTP ${res.status}`);
					lastStatusCode = res.status;
				}
			} catch (err) {
				lastError = this.#sanitizeError(err);
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		}

		if (!anySuccess) {
			this.#lastError = lastError;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: lastError ?? "Feishu message delivery failed",
				...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
			};
		}
		return { ok: true, channelId: this.id, kind: this.kind };
	}

	#sanitizeError(err: unknown): string {
		let msg = err instanceof Error ? err.message : String(err);
		if (this.#appSecret) msg = msg.replaceAll(this.#appSecret, "[REDACTED]");
		if (this.#tenantToken) msg = msg.replaceAll(this.#tenantToken, "[REDACTED]");
		return redactBotSecrets(msg);
	}
}
