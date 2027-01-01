/**
 * Zero-public-URL two-way Discord Gateway WS v10 adapter built with pure
 * TypeScript, native `WebSocket`, and `fetch` (zero external discord.js SDK).
 *
 * Protocol:
 * - Resolves WS URL via `GET /api/v10/gateway/bot` (`Authorization: Bot <token>`).
 * - Handles op:10 Hello (jittered heartbeat + op:11 ACK zombie detection),
 *   op:2 Identify, op:6 Resume (`resume_gateway_url` + `session_id`), op:7 Reconnect,
 *   op:9 Invalid Session, and fatal close codes 4004 / 4014 (no spin-reconnect).
 * - Routes `MESSAGE_CREATE` (ignoring bots, stripping `<@botId>`, enforcing
 *   channel/user allowlists) -> `onMessage`, and `INTERACTION_CREATE` (type 3
 *   button interactions, immediate <3s callback ACK + follow-up update) -> `onAction`.
 * - Sends outbound embeds & interactive Action Row buttons via REST API v10.
 */

import { createHash } from "node:crypto";
import { redactBotSecrets } from "../../../shared/bot-core/secrets";
import type {
	ChannelActionKind,
	ChannelActionOutcome,
	ChannelInboundCallbacks,
	ChannelSendResult,
	ChannelTestResult,
	ChannelWebSocketFactory,
	ChannelWebSocketLike,
	DiscordChannelConfig,
	FetchLike,
	InboundChannelAction,
	InboundChannelMessage,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
} from "./types";

const DEFAULT_DISCORD_API_BASE = "https://discord.com/api/v10";
const SEND_TIMEOUT_MS = 15_000;
const ACTION_CALLBACK_TIMEOUT_MS = 10_000;
const MAX_DISCORD_CONTENT_CHARS = 1_950;
const MAX_DEDUPE_MESSAGES = 500;
const MAX_HUMAN_REQUEST_KEYS = 500;
const RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 5_000, 15_000, 30_000];

/** GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15) */
export const DISCORD_DEFAULT_INTENTS = (1 << 9) | (1 << 12) | (1 << 15);

/** Discord Gateway close codes that are permanent configuration/auth failures (never auto-reconnect). */
export const DISCORD_FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export interface DiscordGatewayAdapterOptions {
	callbacks?: ChannelInboundCallbacks;
	fetchImpl?: FetchLike;
	webSocketFactory?: ChannelWebSocketFactory;
	now?: () => Date;
	reconnectDelaysMs?: readonly number[];
	heartbeatJitterFn?: () => number;
}

interface DiscordGatewayPayload {
	op: number;
	d?: unknown;
	s?: number | null;
	t?: string | null;
}

function defaultWebSocketFactory(url: string): ChannelWebSocketLike {
	return new WebSocket(url) as unknown as ChannelWebSocketLike;
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function chunkText(text: string, maxChars = MAX_DISCORD_CONTENT_CHARS): string[] {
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

export function parseDiscordCustomId(customId: string): { action: ChannelActionKind; targetId: string } | null {
	const trimmed = customId.trim();
	if (trimmed.startsWith("ap:ok:")) {
		const id = trimmed.slice(6).trim();
		return id ? { action: "approve", targetId: id } : null;
	}
	if (trimmed.startsWith("ap:no:")) {
		const id = trimmed.slice(6).trim();
		return id ? { action: "reject", targetId: id } : null;
	}
	if (trimmed.startsWith("bf:up:")) {
		const id = trimmed.slice(6).trim();
		return id ? { action: "briefing_up", targetId: id } : null;
	}
	if (trimmed.startsWith("bf:down:")) {
		const id = trimmed.slice(8).trim();
		return id ? { action: "briefing_down", targetId: id } : null;
	}
	if (trimmed.startsWith("hr:")) {
		const parts = trimmed.split(":");
		if (parts.length === 3 && parts[1]) {
			if (parts[2] === "ack") return { action: "human_request_ack", targetId: parts[1] };
			if (parts[2] === "done") return { action: "human_request_done", targetId: parts[1] };
			if (parts[2] === "dismiss") return { action: "human_request_dismiss", targetId: parts[1] };
		}
	}
	return null;
}

function describeFatalCloseCode(code: number): string {
	if (code === 4004) return "Discord authentication failed (close 4004): check Bot Token.";
	if (code === 4014) {
		return "Discord disallowed intents (close 4014): enable Message Content Intent in the Discord Developer Portal.";
	}
	return `Discord Gateway closed with fatal code ${code}.`;
}

function appendGatewayQuery(baseUrl: string): string {
	try {
		const parsed = new URL(baseUrl);
		parsed.searchParams.set("v", "10");
		parsed.searchParams.set("encoding", "json");
		return parsed.toString();
	} catch {
		const sep = baseUrl.includes("?") ? "&" : "?";
		return `${baseUrl}${sep}v=10&encoding=json`;
	}
}

export function isAllowedDiscordWsUrl(wsUrl: string, apiBaseUrl: string): boolean {
	try {
		const parsed = new URL(wsUrl);
		const api = new URL(apiBaseUrl);
		const host = parsed.hostname.toLowerCase();
		const allowPlainWs = api.protocol === "http:" && host === api.hostname.toLowerCase();
		if (parsed.protocol !== "wss:" && !(allowPlainWs && parsed.protocol === "ws:")) {
			return false;
		}
		return (
			host === "discord.gg" ||
			host.endsWith(".discord.gg") ||
			host === "discord.com" ||
			host.endsWith(".discord.com") ||
			host === api.hostname.toLowerCase()
		);
	} catch {
		return false;
	}
}

export class DiscordGatewayAdapter implements MessagingChannelAdapter {
	readonly id: string;
	readonly kind = "discord" as const;

	readonly #botToken: string;
	readonly #apiBaseUrl: string;
	readonly #allowedChannelIds: string[];
	readonly #allowedChannelSet: Set<string>;
	readonly #allowedUserSet: Set<string>;
	readonly #intents: number;
	readonly #allowApprovals: boolean;
	readonly #allowInboundCommands: boolean;
	readonly #callbacks: ChannelInboundCallbacks;
	readonly #fetchImpl: FetchLike;
	readonly #webSocketFactory: ChannelWebSocketFactory;
	readonly #now: () => Date;
	readonly #reconnectDelaysMs: readonly number[];
	readonly #heartbeatJitterFn: () => number;

	#running = false;
	#socket: ChannelWebSocketLike | null = null;
	#heartbeatTimer: NodeJS.Timeout | null = null;
	#heartbeatInitialTimer: NodeJS.Timeout | null = null;
	#reconnectTimer: NodeJS.Timeout | null = null;
	#reconnectAttempt = 0;
	#heartbeatAcked = true;
	#lastSeq: number | null = null;
	#sessionId: string | null = null;
	#resumeGatewayUrl: string | null = null;
	#resumeFailures = 0;
	#botUserId: string | null = null;
	#lastError?: string;
	readonly #seenMessageIds = new Set<string>();
	readonly #humanRequestIdsByShortKey = new Map<string, string>();
	readonly #channelQueues = new Map<string, Promise<void>>();

	constructor(config: DiscordChannelConfig, options: DiscordGatewayAdapterOptions = {}) {
		this.id = config.id;
		this.#botToken = config.botToken?.trim() ?? "";
		this.#apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_DISCORD_API_BASE).replace(/\/+$/, "");
		this.#allowedChannelIds = (config.allowedChannelIds ?? []).map(s => s.trim()).filter(Boolean);
		this.#allowedChannelSet = new Set(this.#allowedChannelIds);
		this.#allowedUserSet = new Set((config.allowedUserIds ?? []).map(s => s.trim()).filter(Boolean));
		this.#intents =
			typeof config.intents === "number" && Number.isInteger(config.intents) && config.intents >= 0
				? config.intents
				: DISCORD_DEFAULT_INTENTS;
		this.#allowApprovals = config.allowApprovals !== false;
		this.#allowInboundCommands = config.allowInboundCommands !== false;
		this.#callbacks = options.callbacks ?? {};
		this.#fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
		this.#webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
		this.#now = options.now ?? (() => new Date());
		this.#reconnectDelaysMs = options.reconnectDelaysMs ?? RECONNECT_BACKOFF_MS;
		this.#heartbeatJitterFn = options.heartbeatJitterFn ?? (() => Math.random());
	}

	get lastError(): string | undefined {
		return this.#lastError;
	}

	async start(): Promise<void> {
		if (this.#running) return;
		if (!this.#botToken) {
			this.#lastError = "Discord Gateway mode requires a botToken.";
			return;
		}
		this.#running = true;
		this.#reconnectAttempt = 0;
		this.#lastError = undefined;
		await this.#connectGateway();
	}

	async stop(): Promise<void> {
		this.#running = false;
		this.#clearHeartbeatTimers();
		if (this.#reconnectTimer !== null) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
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
		const color = payload.tier === "urgent" ? 0xef4444 : payload.tier === "proactive" ? 0xf59e0b : 0x3b82f6;
		const body = {
			embeds: [
				{
					title: truncateText(payload.title, 256),
					description: truncateText(`${payload.summary}\n\n${payload.bodyMd}`, 3_900),
					color,
					footer: { text: `omp · ${payload.botName} · ${payload.tier}` },
					...(payload.url ? { url: payload.url } : {}),
				},
			],
			components: [
				{
					type: 1,
					components: [
						{ type: 2, style: 2, label: "👍 Useful", custom_id: `bf:up:${payload.briefingId}` },
						{ type: 2, style: 2, label: "👎 Noise", custom_id: `bf:down:${payload.briefingId}` },
					],
				},
			],
		};
		return await this.#postToChannels(body, undefined, signal);
	}

	async sendApproval(
		payload: OutboundApprovalPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const taintNote = payload.tainted ? "\n⚠️ **Untrusted external input involved**" : "";
		const body = {
			embeds: [
				{
					title: truncateText(`⚠️ Approval: ${payload.title}`, 256),
					description: truncateText(
						`**Bot:** ${payload.botName}\n**Risk:** \`${payload.riskCategory}\`${taintNote}\n\n${payload.actionSummary}`,
						3_900,
					),
					color: 0xf59e0b,
				},
			],
			components: [
				{
					type: 1,
					components: [
						{ type: 2, style: 3, label: "✅ Approve", custom_id: `ap:ok:${payload.approvalId}` },
						{ type: 2, style: 4, label: "❌ Reject", custom_id: `ap:no:${payload.approvalId}` },
					],
				},
			],
		};
		return await this.#postToChannels(body, chatId, signal);
	}

	async sendHumanRequest(
		payload: OutboundHumanRequestPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const shortKey = this.#registerHumanRequestKey(payload.requestId);
		const urlLine = payload.url ? `\n${payload.url}` : "";
		const body = {
			embeds: [
				{
					title: truncateText(`🙋 Human Input: ${payload.title}`, 256),
					description: truncateText(`**${payload.botName}**\n\n${payload.prompt}${urlLine}`, 3_900),
					color: 0x8b5cf6,
					...(payload.url ? { url: payload.url } : {}),
				},
			],
			components: [
				{
					type: 1,
					components: [
						{ type: 2, style: 3, label: "✅ Done", custom_id: `hr:${shortKey}:done` },
						{ type: 2, style: 2, label: "👀 Ack", custom_id: `hr:${shortKey}:ack` },
						{ type: 2, style: 4, label: "✖️ Dismiss", custom_id: `hr:${shortKey}:dismiss` },
					],
				},
			],
		};
		return await this.#postToChannels(body, chatId, signal);
	}

	async sendText(text: string, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult> {
		const chunks = chunkText(text);
		let lastResult: ChannelSendResult = { ok: true, channelId: this.id, kind: this.kind };
		for (const chunk of chunks) {
			lastResult = await this.#postToChannels({ content: chunk }, chatId, signal);
			if (!lastResult.ok) return lastResult;
		}
		return lastResult;
	}

	async testConnection(): Promise<ChannelTestResult> {
		if (!this.#botToken) {
			return { ok: false, message: "Discord Gateway mode requires a botToken." };
		}
		const startedAt = Date.now();
		const me = await this.#discordRest<{ username?: string; id?: string }>("GET", "/users/@me");
		if (!me.ok || !me.data?.username) {
			return {
				ok: false,
				message: `Discord auth failed: ${me.error ?? "could not resolve bot identity"}`,
				latencyMs: Date.now() - startedAt,
			};
		}
		const gw = await this.#discordRest<{ url?: string }>("GET", "/gateway/bot");
		if (!gw.ok || !gw.data?.url) {
			return {
				ok: false,
				message: `Discord gateway lookup failed: ${gw.error ?? "missing gateway URL"}`,
				latencyMs: Date.now() - startedAt,
			};
		}
		return {
			ok: true,
			message: `Connected to Discord Gateway v10 as @${me.data.username}`,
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

	async #connectGateway(): Promise<void> {
		if (!this.#running) return;
		const usingResumeUrl = Boolean(this.#resumeGatewayUrl);
		let gatewayBase = this.#resumeGatewayUrl;
		if (gatewayBase && !isAllowedDiscordWsUrl(gatewayBase, this.#apiBaseUrl)) {
			this.#resumeGatewayUrl = null;
			gatewayBase = null;
		}
		if (!gatewayBase) {
			const gw = await this.#discordRest<{ url?: string }>("GET", "/gateway/bot");
			if (!this.#running) return;
			if (!gw.ok || !gw.data?.url) {
				this.#lastError = this.#sanitizeError(`Discord /gateway/bot failed: ${gw.error ?? "unknown error"}`);
				if (gw.statusCode === 401 || gw.statusCode === 403) {
					this.#running = false;
					return;
				}
				this.#scheduleReconnect();
				return;
			}
			gatewayBase = gw.data.url;
		}

		const wsUrl = appendGatewayQuery(gatewayBase);
		if (!isAllowedDiscordWsUrl(wsUrl, this.#apiBaseUrl)) {
			this.#lastError = "Rejected untrusted Discord Gateway WebSocket URL.";
			this.#running = false;
			return;
		}
		let ws: ChannelWebSocketLike;
		try {
			ws = this.#webSocketFactory(wsUrl);
		} catch (err) {
			if (usingResumeUrl) {
				this.#resumeGatewayUrl = null;
				this.#resumeFailures += 1;
				if (this.#resumeFailures >= 2) {
					this.#sessionId = null;
					this.#lastSeq = null;
				}
			}
			this.#lastError = this.#sanitizeError(err);
			this.#scheduleReconnect();
			return;
		}
		this.#socket = ws;
		this.#heartbeatAcked = true;
		let socketOpened = false;
		let sessionEstablished = false;

		ws.addEventListener("open", () => {
			if (this.#socket !== ws) return;
			socketOpened = true;
			this.#reconnectAttempt = 0;
			this.#lastError = undefined;
		});

		ws.addEventListener("message", event => {
			if (this.#socket !== ws) return;
			const established = this.#handleGatewayFrame(ws, event.data);
			if (established) {
				sessionEstablished = true;
				this.#resumeFailures = 0;
			}
		});

		ws.addEventListener("error", event => {
			if (this.#socket !== ws) return;
			this.#lastError = this.#sanitizeError(event instanceof Error ? event : "Discord Gateway WebSocket error");
		});

		ws.addEventListener("close", event => {
			if (this.#socket !== ws) return;
			this.#clearHeartbeatTimers();
			this.#socket = null;
			const code = typeof event?.code === "number" ? event.code : 1006;
			if (DISCORD_FATAL_CLOSE_CODES.has(code)) {
				this.#lastError = describeFatalCloseCode(code);
				this.#running = false;
				return;
			}
			if (usingResumeUrl && (!socketOpened || !sessionEstablished)) {
				// Dead or stale resume_gateway_url edge: fall back to fresh GET /gateway/bot (RT4-03).
				this.#resumeGatewayUrl = null;
				this.#resumeFailures += 1;
				if (this.#resumeFailures >= 2) {
					this.#sessionId = null;
					this.#lastSeq = null;
				}
			}
			if (this.#running) {
				this.#scheduleReconnect();
			}
		});
	}

	#clearHeartbeatTimers(): void {
		if (this.#heartbeatInitialTimer !== null) {
			clearTimeout(this.#heartbeatInitialTimer);
			this.#heartbeatInitialTimer = null;
		}
		if (this.#heartbeatTimer !== null) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = null;
		}
	}

	#scheduleReconnect(immediate = false): void {
		if (!this.#running || this.#reconnectTimer !== null) return;
		const delay = immediate
			? 200
			: (this.#reconnectDelaysMs[Math.min(this.#reconnectAttempt, this.#reconnectDelaysMs.length - 1)] ?? 30_000);
		if (!immediate) this.#reconnectAttempt += 1;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (this.#running) {
				void this.#connectGateway();
			}
		}, delay);
		this.#reconnectTimer.unref?.();
	}

	#startHeartbeatLoop(ws: ChannelWebSocketLike, intervalMs: number): void {
		this.#clearHeartbeatTimers();
		const safeInterval = Math.max(50, Math.floor(intervalMs));
		const sendBeat = (): void => {
			if (this.#socket !== ws || !this.#running) return;
			if (!this.#heartbeatAcked) {
				// Missed op:11 ACK -> zombie gateway socket, force reconnect.
				this.#lastError = "Discord Gateway heartbeat ACK missed; reconnecting.";
				this.#clearHeartbeatTimers();
				this.#socket = null;
				try {
					ws.close(4009, "Heartbeat ACK timeout");
				} catch {
					// ignore
				}
				this.#scheduleReconnect(true);
				return;
			}
			this.#heartbeatAcked = false;
			try {
				ws.send(JSON.stringify({ op: 1, d: this.#lastSeq }));
			} catch {
				// close listener handles reconnect
			}
		};

		const jitter = Math.max(0.05, Math.min(1, this.#heartbeatJitterFn()));
		this.#heartbeatInitialTimer = setTimeout(
			() => {
				this.#heartbeatInitialTimer = null;
				sendBeat();
				if (this.#socket !== ws || !this.#running) return;
				this.#heartbeatTimer = setInterval(sendBeat, safeInterval);
				this.#heartbeatTimer.unref?.();
			},
			Math.floor(safeInterval * jitter),
		);
		this.#heartbeatInitialTimer.unref?.();
	}

	#handleGatewayFrame(ws: ChannelWebSocketLike, rawData: unknown): boolean {
		let text: string;
		if (typeof rawData === "string") {
			text = rawData;
		} else if (rawData instanceof Uint8Array) {
			text = new TextDecoder().decode(rawData);
		} else if (rawData instanceof ArrayBuffer) {
			text = new TextDecoder().decode(new Uint8Array(rawData));
		} else {
			return false;
		}
		let payload: DiscordGatewayPayload;
		try {
			payload = JSON.parse(text) as DiscordGatewayPayload;
		} catch {
			return false;
		}
		if (typeof payload.s === "number") {
			this.#lastSeq = payload.s;
		}

		switch (payload.op) {
			case 10: {
				// Hello
				const d = payload.d as { heartbeat_interval?: number } | undefined;
				const interval = typeof d?.heartbeat_interval === "number" ? d.heartbeat_interval : 41_250;
				this.#startHeartbeatLoop(ws, interval);
				if (this.#sessionId && this.#lastSeq !== null) {
					ws.send(
						JSON.stringify({
							op: 6,
							d: { token: this.#botToken, session_id: this.#sessionId, seq: this.#lastSeq },
						}),
					);
				} else {
					ws.send(
						JSON.stringify({
							op: 2,
							d: {
								token: this.#botToken,
								intents: this.#intents,
								properties: {
									os: process.platform,
									browser: "omp-bot-host",
									device: "omp-bot-host",
								},
							},
						}),
					);
				}
				return false;
			}
			case 11: {
				// Heartbeat ACK
				this.#heartbeatAcked = true;
				return false;
			}
			case 1: {
				// Immediate Heartbeat request
				try {
					ws.send(JSON.stringify({ op: 1, d: this.#lastSeq }));
				} catch {
					// ignore
				}
				return false;
			}
			case 7: {
				// Reconnect (preserve sessionId for Resume)
				this.#clearHeartbeatTimers();
				this.#socket = null;
				try {
					ws.close(4000, "Reconnect requested");
				} catch {
					// ignore
				}
				if (this.#running) this.#scheduleReconnect(true);
				return false;
			}
			case 9: {
				// Invalid Session
				const resumable = payload.d === true;
				if (!resumable) {
					this.#sessionId = null;
					this.#resumeGatewayUrl = null;
					this.#lastSeq = null;
				}
				this.#clearHeartbeatTimers();
				this.#socket = null;
				try {
					ws.close(4000, "Invalid session");
				} catch {
					// ignore
				}
				if (this.#running) this.#scheduleReconnect(false);
				return false;
			}
			case 0: {
				// Dispatch
				return this.#handleDispatch(payload.t ?? "", payload.d);
			}
			default:
				return false;
		}
	}

	#handleDispatch(eventName: string, data: unknown): boolean {
		if (eventName === "RESUMED") {
			this.#lastError = undefined;
			return true;
		}
		if (!data || typeof data !== "object" || Array.isArray(data)) return false;
		const rec = data as Record<string, unknown>;

		if (eventName === "READY") {
			if (typeof rec.session_id === "string" && rec.session_id.trim()) {
				this.#sessionId = rec.session_id.trim();
			}
			if (typeof rec.resume_gateway_url === "string" && rec.resume_gateway_url.trim()) {
				const candidate = rec.resume_gateway_url.trim();
				this.#resumeGatewayUrl = isAllowedDiscordWsUrl(candidate, this.#apiBaseUrl) ? candidate : null;
			}
			const user = rec.user && typeof rec.user === "object" ? (rec.user as Record<string, unknown>) : null;
			if (typeof user?.id === "string" && user.id.trim()) {
				this.#botUserId = user.id.trim();
			}
			this.#lastError = undefined;
			return true;
		}

		if (eventName === "MESSAGE_CREATE") {
			this.#handleMessageCreate(rec);
			return false;
		}

		if (eventName === "INTERACTION_CREATE") {
			void this.#handleInteractionCreate(rec);
			return false;
		}
		return false;
	}

	#handleMessageCreate(msg: Record<string, unknown>): void {
		if (!this.#allowInboundCommands) return;
		const author = msg.author && typeof msg.author === "object" ? (msg.author as Record<string, unknown>) : null;
		if (!author || author.bot === true) return;
		const senderId = typeof author.id === "string" ? author.id.trim() : "";
		if (!senderId || (this.#botUserId && senderId === this.#botUserId)) return;

		const messageId = typeof msg.id === "string" ? msg.id.trim() : "";
		if (messageId) {
			if (this.#seenMessageIds.has(messageId)) return;
			this.#seenMessageIds.add(messageId);
			while (this.#seenMessageIds.size > MAX_DEDUPE_MESSAGES) {
				const oldest = this.#seenMessageIds.values().next().value;
				if (!oldest) break;
				this.#seenMessageIds.delete(oldest);
			}
		}

		const chatId = typeof msg.channel_id === "string" ? msg.channel_id.trim() : "";
		if (!chatId) return;
		const isDm = msg.guild_id === undefined || msg.guild_id === null;
		// Fail-closed when both allowlists are empty; DMs require explicit allowedUserIds or explicit DM channelId (RT4-02).
		if (this.#allowedChannelSet.size === 0 && this.#allowedUserSet.size === 0) {
			return;
		}
		if (isDm) {
			const userAllowed = this.#allowedUserSet.size > 0 && this.#allowedUserSet.has(senderId);
			const channelAllowed = this.#allowedChannelSet.size > 0 && this.#allowedChannelSet.has(chatId);
			if (this.#allowedUserSet.size > 0 ? !userAllowed : !channelAllowed) {
				return;
			}
		} else {
			if (this.#allowedChannelSet.size > 0 && !this.#allowedChannelSet.has(chatId)) {
				return;
			}
			if (this.#allowedUserSet.size > 0 && !this.#allowedUserSet.has(senderId)) {
				return;
			}
		}

		let text = typeof msg.content === "string" ? msg.content.trim() : "";
		if (this.#botUserId) {
			text = text.replace(new RegExp(`<@!?${this.#botUserId}>`, "g"), "").trim();
		}
		if (!text) return;

		const senderName =
			typeof author.global_name === "string" && author.global_name.trim()
				? author.global_name.trim()
				: typeof author.username === "string"
					? author.username.trim()
					: undefined;

		const inbound: InboundChannelMessage = {
			channelId: this.id,
			kind: this.kind,
			senderId,
			...(senderName ? { senderName } : {}),
			chatId,
			text,
			receivedAt: this.#now().toISOString(),
		};

		const prev = this.#channelQueues.get(chatId) ?? Promise.resolve();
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
		this.#channelQueues.set(chatId, next);
		void next.finally(() => {
			if (this.#channelQueues.get(chatId) === next) {
				this.#channelQueues.delete(chatId);
			}
		});
	}

	async #handleInteractionCreate(interaction: Record<string, unknown>): Promise<void> {
		if (interaction.type !== 3) return; // MESSAGE_COMPONENT only
		const interactionId = typeof interaction.id === "string" ? interaction.id.trim() : "";
		const interactionToken = typeof interaction.token === "string" ? interaction.token.trim() : "";
		const appId = typeof interaction.application_id === "string" ? interaction.application_id.trim() : "";
		const data =
			interaction.data && typeof interaction.data === "object"
				? (interaction.data as Record<string, unknown>)
				: null;
		const customId = typeof data?.custom_id === "string" ? data.custom_id : "";
		if (!interactionId || !interactionToken || !customId) return;

		const parsed = parseDiscordCustomId(customId);
		if (!parsed) return;

		const member =
			interaction.member && typeof interaction.member === "object"
				? (interaction.member as Record<string, unknown>)
				: null;
		const memberUser =
			member?.user && typeof member.user === "object" ? (member.user as Record<string, unknown>) : null;
		const directUser =
			interaction.user && typeof interaction.user === "object"
				? (interaction.user as Record<string, unknown>)
				: null;
		const senderId =
			typeof memberUser?.id === "string"
				? memberUser.id.trim()
				: typeof directUser?.id === "string"
					? directUser.id.trim()
					: "";
		const chatId = typeof interaction.channel_id === "string" ? interaction.channel_id.trim() : "";

		if (this.#allowedChannelSet.size === 0 && this.#allowedUserSet.size === 0) {
			await this.#discordRest("POST", `/interactions/${interactionId}/${interactionToken}/callback`, {
				type: 4,
				data: { content: "⛔ Channel allowlist is not configured.", flags: 64 },
			});
			return;
		}
		if (this.#allowedUserSet.size > 0 && (!senderId || !this.#allowedUserSet.has(senderId))) {
			await this.#discordRest("POST", `/interactions/${interactionId}/${interactionToken}/callback`, {
				type: 4,
				data: { content: "⛔ Unauthorized user for this action.", flags: 64 },
			});
			return;
		}
		if (this.#allowedChannelSet.size > 0 && (!chatId || !this.#allowedChannelSet.has(chatId))) {
			if (!(this.#allowedUserSet.size > 0 && senderId && this.#allowedUserSet.has(senderId))) {
				await this.#discordRest("POST", `/interactions/${interactionId}/${interactionToken}/callback`, {
					type: 4,
					data: { content: "⛔ Unauthorized channel for this action.", flags: 64 },
				});
				return;
			}
		}
		if (!this.#allowApprovals && (parsed.action === "approve" || parsed.action === "reject")) {
			await this.#discordRest("POST", `/interactions/${interactionId}/${interactionToken}/callback`, {
				type: 4,
				data: { content: "⚠️ Approvals are disabled on this Discord channel.", flags: 64 },
			});
			return;
		}

		// Immediately ACK (<3s Discord interaction deadline) with Deferred Update Message (type 6).
		await this.#discordRest("POST", `/interactions/${interactionId}/${interactionToken}/callback`, { type: 6 });

		let resolvedTargetId = parsed.targetId;
		if (
			parsed.action === "human_request_ack" ||
			parsed.action === "human_request_done" ||
			parsed.action === "human_request_dismiss"
		) {
			resolvedTargetId = this.#humanRequestIdsByShortKey.get(parsed.targetId) ?? parsed.targetId;
		}

		const action: InboundChannelAction = {
			channelId: this.id,
			kind: this.kind,
			senderId,
			chatId,
			action: parsed.action,
			targetId: resolvedTargetId,
		};

		let feedback = "✅ Action recorded.";
		try {
			const outcome = await this.#invokeActionWithTimeout(action);
			if (outcome?.message) {
				feedback = outcome.ok === false ? `⚠️ ${outcome.message}` : `✅ ${outcome.message}`;
			} else if (outcome?.ok === false) {
				feedback = "⚠️ Action could not be applied.";
			}
		} catch (err) {
			this.#lastError = this.#sanitizeError(err);
			feedback = "⚠️ Failed to process action.";
		}

		if (appId) {
			await this.#discordRest("POST", `/webhooks/${appId}/${interactionToken}`, {
				content: feedback,
				flags: 64,
			});
		}
	}

	async #invokeActionWithTimeout(action: InboundChannelAction): Promise<ChannelActionOutcome | undefined> {
		if (!this.#callbacks.onAction) return undefined;
		const timeout = Promise.withResolvers<ChannelActionOutcome>();
		const timer = setTimeout(() => {
			timeout.resolve({ ok: false, message: "Action timed out." });
		}, ACTION_CALLBACK_TIMEOUT_MS);
		timer.unref?.();
		try {
			const outcome = await Promise.race([Promise.resolve(this.#callbacks.onAction(action)), timeout.promise]);
			return outcome ?? undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	async #postToChannels(
		body: Record<string, unknown>,
		explicitChatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		if (!this.#botToken) {
			return { ok: false, channelId: this.id, kind: this.kind, error: "Discord botToken is not configured." };
		}
		const targetChannels = explicitChatId?.trim() ? [explicitChatId.trim()] : this.#allowedChannelIds;
		if (targetChannels.length === 0) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "No target Discord channel IDs configured (set allowedChannelIds).",
			};
		}
		let lastError: string | undefined;
		let lastStatusCode: number | undefined;
		let anySuccess = false;
		for (const channelId of targetChannels) {
			if (signal?.aborted) {
				return { ok: false, channelId: this.id, kind: this.kind, error: "Discord send aborted." };
			}
			const res = await this.#discordRest(
				"POST",
				`/channels/${encodeURIComponent(channelId)}/messages`,
				body,
				signal,
			);
			if (res.ok) {
				anySuccess = true;
			} else {
				lastError = res.error ?? "Discord message delivery failed";
				lastStatusCode = res.statusCode;
			}
		}
		if (!anySuccess) {
			this.#lastError = lastError;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: lastError ?? "Discord delivery failed",
				...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
			};
		}
		return { ok: true, channelId: this.id, kind: this.kind };
	}

	async #discordRest<T = unknown>(
		method: "GET" | "POST" | "PATCH",
		routePath: string,
		body?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ ok: boolean; data?: T; error?: string; statusCode?: number }> {
		const controller = new AbortController();
		const onAbort = (): void => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
		timer.unref?.();
		try {
			const res = await this.#fetchImpl(`${this.#apiBaseUrl}${routePath}`, {
				method,
				headers: {
					Authorization: `Bot ${this.#botToken}`,
					...(body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
				signal: controller.signal,
			});
			const text = await res.text();
			let parsed: unknown;
			if (text) {
				try {
					parsed = JSON.parse(text) as unknown;
				} catch {
					// ignore non-JSON body
				}
			}
			if (!res.ok) {
				const errMsg =
					parsed && typeof parsed === "object" && "message" in parsed && typeof parsed.message === "string"
						? parsed.message
						: `HTTP ${res.status}`;
				return { ok: false, error: this.#sanitizeError(errMsg), statusCode: res.status };
			}
			return { ok: true, data: parsed as T, statusCode: res.status };
		} catch (err) {
			return { ok: false, error: this.#sanitizeError(err) };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	#sanitizeError(err: unknown): string {
		let msg = err instanceof Error ? err.message : String(err);
		if (this.#botToken) msg = msg.replaceAll(this.#botToken, "[REDACTED]");
		return redactBotSecrets(msg);
	}
}
