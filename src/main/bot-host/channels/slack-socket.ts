/**
 * Zero-public-URL two-way Slack Socket Mode adapter built with pure TypeScript,
 * native `WebSocket`, and `fetch` (zero external Slack SDK dependencies).
 *
 * Protocol:
 * - Opens a Socket Mode WebSocket via `POST /api/apps.connections.open` (`xapp-` appToken).
 * - Immediately ACKs every frame carrying `envelope_id` (<3s Slack requirement) before
 *   running async message/action callbacks.
 * - Handles `events_api` (`app_mention` / `message` IMs with event_id dedupe and
 *   channel/user allowlists) -> `onMessage`, and `interactive` (`block_actions`) ->
 *   `onAction` + validated `response_url` feedback.
 * - Sends outbound briefings, approvals, human requests, and replies via
 *   `POST /api/chat.postMessage` (`xoxb-` botToken) with interactive Block Kit buttons.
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
	FetchLike,
	InboundChannelAction,
	InboundChannelMessage,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
	SlackChannelConfig,
} from "./types";

const DEFAULT_SLACK_API_BASE = "https://slack.com/api";
const SEND_TIMEOUT_MS = 15_000;
const ACTION_CALLBACK_TIMEOUT_MS = 10_000;
const MAX_DEDUPE_EVENTS = 500;
const MAX_HUMAN_REQUEST_KEYS = 500;
const MAX_SLACK_TEXT_CHARS = 3_800;
const RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 5_000, 15_000, 30_000];
const FATAL_SLACK_ERRORS = new Set([
	"invalid_auth",
	"not_authed",
	"token_revoked",
	"token_expired",
	"account_inactive",
	"missing_scope",
]);

export interface SlackSocketAdapterOptions {
	callbacks?: ChannelInboundCallbacks;
	fetchImpl?: FetchLike;
	webSocketFactory?: ChannelWebSocketFactory;
	now?: () => Date;
	reconnectDelaysMs?: readonly number[];
}

interface SlackApiResponse {
	ok?: boolean;
	error?: string;
	url?: string;
	user?: string;
	user_id?: string;
	team?: string;
}

interface SlackSocketEnvelope {
	type?: string;
	envelope_id?: string;
	reason?: string;
	payload?: Record<string, unknown>;
}

function defaultWebSocketFactory(url: string): ChannelWebSocketLike {
	return new WebSocket(url) as unknown as ChannelWebSocketLike;
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function chunkText(text: string, maxChars = MAX_SLACK_TEXT_CHARS): string[] {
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

export function parseSlackActionId(actionId: string): { action: ChannelActionKind; targetId: string } | null {
	const trimmed = actionId.trim();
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

function isAllowedSlackResponseUrl(rawUrl: string, apiBaseUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (
			parsed.protocol === "https:" &&
			(parsed.hostname === "hooks.slack.com" || parsed.hostname.endsWith(".slack.com"))
		) {
			return true;
		}
		const apiOrigin = new URL(apiBaseUrl).origin;
		return parsed.origin === apiOrigin;
	} catch {
		return false;
	}
}

export function isAllowedSlackWsUrl(wsUrl: string, apiBaseUrl: string): boolean {
	try {
		const parsed = new URL(wsUrl);
		const api = new URL(apiBaseUrl);
		const host = parsed.hostname.toLowerCase();
		const allowPlainWs = api.protocol === "http:" && host === api.hostname.toLowerCase();
		if (parsed.protocol !== "wss:" && !(allowPlainWs && parsed.protocol === "ws:")) {
			return false;
		}
		return host === "slack.com" || host.endsWith(".slack.com") || host === api.hostname.toLowerCase();
	} catch {
		return false;
	}
}

export class SlackSocketAdapter implements MessagingChannelAdapter {
	readonly id: string;
	readonly kind = "slack" as const;

	readonly #appToken: string;
	readonly #botToken: string;
	readonly #apiBaseUrl: string;
	readonly #allowedChannelIds: string[];
	readonly #allowedChannelSet: Set<string>;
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
	#reconnectTimer: NodeJS.Timeout | null = null;
	#reconnectAttempt = 0;
	#botUserId: string | null = null;
	#lastError?: string;
	readonly #seenEventIds = new Set<string>();
	readonly #humanRequestIdsByShortKey = new Map<string, string>();
	readonly #channelQueues = new Map<string, Promise<void>>();

	constructor(config: SlackChannelConfig, options: SlackSocketAdapterOptions = {}) {
		this.id = config.id;
		this.#appToken = config.appToken?.trim() ?? "";
		this.#botToken = config.botToken?.trim() ?? "";
		this.#apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_SLACK_API_BASE).replace(/\/+$/, "");
		this.#allowedChannelIds = (config.allowedChannelIds ?? []).map(s => s.trim()).filter(Boolean);
		this.#allowedChannelSet = new Set(this.#allowedChannelIds);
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
		if (!this.#appToken || !this.#botToken) {
			this.#lastError = "Slack Socket Mode requires both appToken (xapp-...) and botToken (xoxb-...).";
			return;
		}
		this.#running = true;
		this.#reconnectAttempt = 0;
		this.#lastError = undefined;
		await this.#connectSocket();
	}

	async stop(): Promise<void> {
		this.#running = false;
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
				// ignore close error
			}
		}
	}

	async sendBriefing(payload: OutboundBriefingPayload, signal?: AbortSignal): Promise<ChannelSendResult> {
		const tierBadge =
			payload.tier === "urgent" ? "🔴 URGENT" : payload.tier === "proactive" ? "🟡 PROACTIVE" : "📋 DIGEST";
		const blocks: Array<Record<string, unknown>> = [
			{
				type: "header",
				text: { type: "plain_text", text: truncateText(`${tierBadge}: ${payload.title}`, 150) },
			},
			{
				type: "section",
				text: {
					type: "mrkdwn",
					text: truncateText(`*${payload.botName}* — ${payload.summary}\n\n${payload.bodyMd}`, 2_900),
				},
			},
			{
				type: "actions",
				elements: [
					{
						type: "button",
						text: { type: "plain_text", text: "👍 Useful" },
						action_id: `bf:up:${payload.briefingId}`,
						value: payload.briefingId,
					},
					{
						type: "button",
						text: { type: "plain_text", text: "👎 Noise" },
						action_id: `bf:down:${payload.briefingId}`,
						value: payload.briefingId,
					},
				],
			},
		];
		return await this.#postToChannels(
			{ text: `${tierBadge} ${payload.botName}: ${payload.title}`, blocks },
			undefined,
			signal,
		);
	}

	async sendApproval(
		payload: OutboundApprovalPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const taintNote = payload.tainted ? "\n⚠️ *Untrusted external input involved*" : "";
		const blocks: Array<Record<string, unknown>> = [
			{
				type: "header",
				text: { type: "plain_text", text: truncateText(`⚠️ Approval: ${payload.title}`, 150) },
			},
			{
				type: "section",
				text: {
					type: "mrkdwn",
					text: truncateText(
						`*Bot:* ${payload.botName}\n*Risk:* \`${payload.riskCategory}\`${taintNote}\n\n${payload.actionSummary}`,
						2_900,
					),
				},
			},
			{
				type: "actions",
				elements: [
					{
						type: "button",
						style: "primary",
						text: { type: "plain_text", text: "✅ Approve" },
						action_id: `ap:ok:${payload.approvalId}`,
						value: payload.approvalId,
					},
					{
						type: "button",
						style: "danger",
						text: { type: "plain_text", text: "❌ Reject" },
						action_id: `ap:no:${payload.approvalId}`,
						value: payload.approvalId,
					},
				],
			},
		];
		return await this.#postToChannels(
			{ text: `Approval required (${payload.botName}): ${payload.title}`, blocks },
			chatId,
			signal,
		);
	}

	async sendHumanRequest(
		payload: OutboundHumanRequestPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		const shortKey = this.#registerHumanRequestKey(payload.requestId);
		const urlLine = payload.url ? `\n<${payload.url}|Open in omp>` : "";
		const blocks: Array<Record<string, unknown>> = [
			{
				type: "header",
				text: { type: "plain_text", text: truncateText(`🙋 Human Input: ${payload.title}`, 150) },
			},
			{
				type: "section",
				text: {
					type: "mrkdwn",
					text: truncateText(`*${payload.botName}*\n\n${payload.prompt}${urlLine}`, 2_900),
				},
			},
			{
				type: "actions",
				elements: [
					{
						type: "button",
						style: "primary",
						text: { type: "plain_text", text: "✅ Done" },
						action_id: `hr:${shortKey}:done`,
						value: payload.requestId,
					},
					{
						type: "button",
						text: { type: "plain_text", text: "👀 Ack" },
						action_id: `hr:${shortKey}:ack`,
						value: payload.requestId,
					},
					{
						type: "button",
						style: "danger",
						text: { type: "plain_text", text: "✖️ Dismiss" },
						action_id: `hr:${shortKey}:dismiss`,
						value: payload.requestId,
					},
				],
			},
		];
		return await this.#postToChannels(
			{ text: `Human input needed (${payload.botName}): ${payload.title}`, blocks },
			chatId,
			signal,
		);
	}

	async sendText(text: string, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult> {
		const chunks = chunkText(text);
		let lastResult: ChannelSendResult = { ok: true, channelId: this.id, kind: this.kind };
		for (const chunk of chunks) {
			lastResult = await this.#postToChannels({ text: chunk }, chatId, signal);
			if (!lastResult.ok) return lastResult;
		}
		return lastResult;
	}

	async testConnection(): Promise<ChannelTestResult> {
		if (!this.#appToken || !this.#botToken) {
			return { ok: false, message: "Slack Socket Mode requires both appToken (xapp-...) and botToken (xoxb-...)." };
		}
		const startedAt = Date.now();
		const auth = await this.#callSlackApi("auth.test", this.#botToken, {});
		if (!auth.ok) {
			return {
				ok: false,
				message: `Slack auth.test failed: ${auth.error ?? "unknown error"}`,
				latencyMs: Date.now() - startedAt,
			};
		}
		const conn = await this.#callSlackApi("apps.connections.open", this.#appToken, {});
		if (!conn.ok || !conn.url) {
			return {
				ok: false,
				message: `Slack apps.connections.open failed: ${conn.error ?? "missing WebSocket URL"}`,
				latencyMs: Date.now() - startedAt,
			};
		}
		const latencyMs = Date.now() - startedAt;
		const who = auth.user ? `@${auth.user}` : "bot";
		const team = auth.team ? ` (${auth.team})` : "";
		return {
			ok: true,
			message: `Connected to Slack Socket Mode as ${who}${team}`,
			latencyMs,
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

	async #connectSocket(): Promise<void> {
		if (!this.#running) return;
		// Discover our bot user ID once (best-effort) so we can strip <@botUserId> mentions cleanly.
		if (!this.#botUserId) {
			const auth = await this.#callSlackApi("auth.test", this.#botToken, {});
			if (auth.ok && typeof auth.user_id === "string" && auth.user_id.trim()) {
				this.#botUserId = auth.user_id.trim();
			}
		}
		const opened = await this.#callSlackApi("apps.connections.open", this.#appToken, {});
		if (!this.#running) return;
		if (!opened.ok || !opened.url) {
			const errCode = opened.error ?? "failed to open Socket Mode connection";
			this.#lastError = this.#sanitizeError(`Slack Socket Mode connect failed: ${errCode}`);
			if (FATAL_SLACK_ERRORS.has(errCode)) {
				this.#running = false;
				return;
			}
			this.#scheduleReconnect();
			return;
		}
		if (!isAllowedSlackWsUrl(opened.url, this.#apiBaseUrl)) {
			this.#lastError = "Rejected untrusted Slack Socket Mode WebSocket URL.";
			this.#running = false;
			return;
		}

		let ws: ChannelWebSocketLike;
		try {
			ws = this.#webSocketFactory(opened.url);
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
		});

		ws.addEventListener("message", event => {
			if (this.#socket !== ws) return;
			this.#handleRawSocketMessage(ws, event.data);
		});

		ws.addEventListener("error", event => {
			if (this.#socket !== ws) return;
			this.#lastError = this.#sanitizeError(event instanceof Error ? event : "Slack Socket Mode WebSocket error");
		});

		ws.addEventListener("close", () => {
			if (this.#socket !== ws) return;
			this.#socket = null;
			if (this.#running) {
				this.#scheduleReconnect();
			}
		});
	}

	#scheduleReconnect(immediate = false): void {
		if (!this.#running || this.#reconnectTimer !== null) return;
		const delay = immediate
			? 100
			: (this.#reconnectDelaysMs[Math.min(this.#reconnectAttempt, this.#reconnectDelaysMs.length - 1)] ?? 30_000);
		if (!immediate) this.#reconnectAttempt += 1;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (this.#running) {
				void this.#connectSocket();
			}
		}, delay);
		this.#reconnectTimer.unref?.();
	}

	#handleRawSocketMessage(ws: ChannelWebSocketLike, rawData: unknown): void {
		let text: string;
		if (typeof rawData === "string") {
			text = rawData;
		} else if (rawData instanceof Uint8Array) {
			text = new TextDecoder().decode(rawData);
		} else if (rawData instanceof ArrayBuffer) {
			text = new TextDecoder().decode(new Uint8Array(rawData));
		} else {
			return;
		}
		let envelope: SlackSocketEnvelope;
		try {
			envelope = JSON.parse(text) as SlackSocketEnvelope;
		} catch {
			return;
		}

		// Slack requires envelope ACK within 3 seconds before async processing.
		if (typeof envelope.envelope_id === "string" && envelope.envelope_id.trim()) {
			try {
				ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
			} catch {
				// ignore send error on closing socket
			}
		}

		if (envelope.type === "hello") {
			this.#lastError = undefined;
			this.#reconnectAttempt = 0;
			return;
		}

		if (envelope.type === "disconnect") {
			const isCleanRefresh = envelope.reason === "refresh_requested";
			this.#socket = null;
			try {
				ws.close(1000, envelope.reason ?? "disconnect requested");
			} catch {
				// ignore
			}
			if (this.#running) {
				this.#scheduleReconnect(isCleanRefresh);
			}
			return;
		}

		if (envelope.type === "events_api" && envelope.payload) {
			this.#handleEventsApi(envelope.payload);
			return;
		}

		if (envelope.type === "interactive" && envelope.payload) {
			void this.#handleInteractive(envelope.payload);
		}
	}

	#handleEventsApi(payload: Record<string, unknown>): void {
		if (!this.#allowInboundCommands) return;
		const eventId = typeof payload.event_id === "string" ? payload.event_id.trim() : "";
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
			payload.event && typeof payload.event === "object" && !Array.isArray(payload.event)
				? (payload.event as Record<string, unknown>)
				: null;
		if (!event) return;
		if (event.bot_id || event.subtype) return;

		const eventType = typeof event.type === "string" ? event.type : "";
		const channelType = typeof event.channel_type === "string" ? event.channel_type : "";
		if (eventType !== "app_mention" && !(eventType === "message" && channelType === "im")) {
			return;
		}

		const chatId = typeof event.channel === "string" ? event.channel.trim() : "";
		const senderId = typeof event.user === "string" ? event.user.trim() : "";
		if (!chatId || !senderId) return;
		if (this.#botUserId && senderId === this.#botUserId) return;
		// Fail-closed when both allowlists are empty; DMs require explicit allowedUserIds or explicit DM channelId (RT4-02).
		if (this.#allowedChannelSet.size === 0 && this.#allowedUserSet.size === 0) {
			return;
		}
		if (channelType === "im") {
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

		let text = typeof event.text === "string" ? event.text.trim() : "";
		if (this.#botUserId) {
			text = text.replace(new RegExp(`<@${this.#botUserId}>`, "g"), "").trim();
		} else {
			text = text.replace(/^<@[A-Z0-9]+>\s*/, "").trim();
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

		// Serialize per-channel inbound messages in FIFO order.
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

	async #handleInteractive(payload: Record<string, unknown>): Promise<void> {
		if (payload.type !== "block_actions") return;
		const actions = Array.isArray(payload.actions) ? (payload.actions as Array<Record<string, unknown>>) : [];
		const first = actions[0];
		if (!first) return;

		const actionId = typeof first.action_id === "string" ? first.action_id : "";
		const parsed = parseSlackActionId(actionId);
		if (!parsed) return;

		const user =
			payload.user && typeof payload.user === "object" ? (payload.user as Record<string, unknown>) : undefined;
		const channel =
			payload.channel && typeof payload.channel === "object"
				? (payload.channel as Record<string, unknown>)
				: undefined;
		const senderId = typeof user?.id === "string" ? user.id.trim() : "";
		const chatId = typeof channel?.id === "string" ? channel.id.trim() : "";
		const responseUrl = typeof payload.response_url === "string" ? payload.response_url.trim() : "";

		if (this.#allowedChannelSet.size === 0 && this.#allowedUserSet.size === 0) {
			await this.#postSlackResponseUrl(responseUrl, "⛔ Channel allowlist is not configured.");
			return;
		}
		if (this.#allowedUserSet.size > 0 && (!senderId || !this.#allowedUserSet.has(senderId))) {
			await this.#postSlackResponseUrl(responseUrl, "⛔ Unauthorized user for this action.");
			return;
		}
		if (this.#allowedChannelSet.size > 0 && (!chatId || !this.#allowedChannelSet.has(chatId))) {
			if (!(this.#allowedUserSet.size > 0 && senderId && this.#allowedUserSet.has(senderId))) {
				await this.#postSlackResponseUrl(responseUrl, "⛔ Unauthorized channel for this action.");
				return;
			}
		}
		if (!this.#allowApprovals && (parsed.action === "approve" || parsed.action === "reject")) {
			await this.#postSlackResponseUrl(responseUrl, "⚠️ Approvals are disabled on this Slack channel.");
			return;
		}

		let resolvedTargetId = parsed.targetId;
		if (
			parsed.action === "human_request_ack" ||
			parsed.action === "human_request_done" ||
			parsed.action === "human_request_dismiss"
		) {
			resolvedTargetId =
				this.#humanRequestIdsByShortKey.get(parsed.targetId) ??
				(typeof first.value === "string" && first.value.trim() ? first.value.trim() : parsed.targetId);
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
		await this.#postSlackResponseUrl(responseUrl, feedback);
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

	async #postSlackResponseUrl(responseUrl: string, text: string): Promise<void> {
		if (!responseUrl || !isAllowedSlackResponseUrl(responseUrl, this.#apiBaseUrl)) return;
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
			timer.unref?.();
			try {
				await this.#fetchImpl(responseUrl, {
					method: "POST",
					headers: { "Content-Type": "application/json; charset=utf-8" },
					body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
					signal: controller.signal,
				});
			} finally {
				clearTimeout(timer);
			}
		} catch {
			// best-effort ephemeral response
		}
	}

	async #postToChannels(
		body: { text: string; blocks?: Array<Record<string, unknown>> },
		explicitChatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult> {
		if (!this.#botToken) {
			return { ok: false, channelId: this.id, kind: this.kind, error: "Slack botToken is not configured." };
		}
		const targetChannels = explicitChatId?.trim() ? [explicitChatId.trim()] : this.#allowedChannelIds;
		if (targetChannels.length === 0) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "No target Slack channel IDs configured (set allowedChannelIds).",
			};
		}
		if (
			explicitChatId?.trim() &&
			this.#allowedChannelSet.size > 0 &&
			!this.#allowedChannelSet.has(explicitChatId.trim()) &&
			!explicitChatId.trim().startsWith("D")
		) {
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: "Target Slack channel is not in allowedChannelIds.",
			};
		}

		let lastError: string | undefined;
		let lastStatusCode: number | undefined;
		let anySuccess = false;
		for (const channel of targetChannels) {
			if (signal?.aborted) {
				return { ok: false, channelId: this.id, kind: this.kind, error: "Slack send aborted." };
			}
			const res = await this.#callSlackApi("chat.postMessage", this.#botToken, { channel, ...body }, signal);
			if (res.ok) {
				anySuccess = true;
			} else {
				lastError = res.error ?? "Slack chat.postMessage failed";
				lastStatusCode = res.statusCode;
			}
		}
		if (!anySuccess) {
			this.#lastError = lastError;
			return {
				ok: false,
				channelId: this.id,
				kind: this.kind,
				error: lastError ?? "Slack delivery failed",
				...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
			};
		}
		return { ok: true, channelId: this.id, kind: this.kind };
	}

	async #callSlackApi(
		method: string,
		token: string,
		payload: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<SlackApiResponse & { statusCode?: number }> {
		const controller = new AbortController();
		const onAbort = (): void => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
		timer.unref?.();
		try {
			const res = await this.#fetchImpl(`${this.#apiBaseUrl}/${method}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json; charset=utf-8",
				},
				body: JSON.stringify(payload),
				signal: controller.signal,
			});
			const text = await res.text();
			let parsed: SlackApiResponse = {};
			try {
				parsed = JSON.parse(text) as SlackApiResponse;
			} catch {
				// non-JSON response
			}
			if (!res.ok) {
				return {
					ok: false,
					error: this.#sanitizeError(parsed.error || `HTTP ${res.status}`),
					statusCode: res.status,
				};
			}
			if (parsed.ok === false) {
				return {
					ok: false,
					error: this.#sanitizeError(parsed.error || "Slack API returned ok:false"),
					statusCode: res.status,
				};
			}
			return { ...parsed, ok: parsed.ok ?? true, statusCode: res.status };
		} catch (err) {
			return { ok: false, error: this.#sanitizeError(err) };
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	#sanitizeError(err: unknown): string {
		let msg = err instanceof Error ? err.message : String(err);
		if (this.#appToken) msg = msg.replaceAll(this.#appToken, "[REDACTED]");
		if (this.#botToken) msg = msg.replaceAll(this.#botToken, "[REDACTED]");
		return redactBotSecrets(msg);
	}
}
