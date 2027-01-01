/**
 * Shared types for the bot-host Omnichannel Messaging Gateway
 * (Telegram, Feishu/Lark, Discord, Slack, and generic JSON webhooks).
 */

import type {
	BotBriefingTier,
	ChannelDeliveryKind,
	ChannelDeliveryRecord,
	ChannelEventFilterType,
	MessagingChannelMode,
} from "../../../shared/bot-protocol";
import { resolveHttpProxyForUrl } from "../../../shared/proxy";

export type { ChannelDeliveryKind, ChannelDeliveryRecord, ChannelEventFilterType, MessagingChannelMode };

export type ChannelKind = "telegram" | "feishu" | "discord" | "slack" | "webhook";

export type BriefingTier = "digest" | "proactive" | "urgent";

export type ChannelEventType = ChannelDeliveryKind;

export interface OutboundBriefingPayload {
	briefingId: string;
	botId?: string;
	botName: string;
	groupId?: string;
	tier: BriefingTier;
	title: string;
	summary: string;
	bodyMd: string;
	speculativeBranch?: string;
	url?: string;
}

export interface OutboundApprovalPayload {
	approvalId: string;
	botId?: string;
	botName: string;
	groupId?: string;
	title: string;
	actionSummary: string;
	riskCategory: string;
	tainted?: boolean;
	speculativeBranch?: string;
}

export interface OutboundHumanRequestPayload {
	requestId: string;
	botId?: string;
	botName: string;
	groupId?: string;
	title: string;
	prompt: string;
	kind?: string;
	url?: string;
}

export interface InboundChannelAttachment {
	id: string;
	kind: "image" | "file" | "audio";
	name: string;
	mimeType: string;
	size: number;
	data: string;
}

export interface InboundChannelMessage {
	channelId: string;
	kind: ChannelKind;
	senderId: string;
	senderName?: string;
	chatId: string;
	text: string;
	voiceUrl?: string;
	attachments?: InboundChannelAttachment[];
	receivedAt: string;
}

export type ChannelActionKind =
	| "briefing_up"
	| "briefing_down"
	| "approve"
	| "reject"
	| "human_request_ack"
	| "human_request_done"
	| "human_request_dismiss";

export interface InboundChannelAction {
	channelId: string;
	kind: ChannelKind;
	senderId: string;
	chatId: string;
	action: ChannelActionKind;
	targetId: string;
}

export interface ChannelActionOutcome {
	ok?: boolean;
	message?: string;
}

export interface ChannelQuietHours {
	/** Defaults to true when quietHours is specified; set false to disable without removing times. */
	enabled?: boolean;
	/** 24-hour wall-clock start time in HH:MM (e.g. "23:00"). */
	start: string;
	/** 24-hour wall-clock end time in HH:MM (e.g. "08:00"). Overnight windows (start > end) are supported. */
	end: string;
	/** Optional IANA time zone (e.g. "Asia/Shanghai"). Falls back to local host time zone when omitted. */
	timeZone?: string;
}

export interface BaseChannelConfig {
	id: string;
	name: string;
	enabled: boolean;
	quietHours?: ChannelQuietHours;
	/** If specified and non-empty, only briefings whose tier is in this list are delivered to this channel. */
	deliverTiers?: BotBriefingTier[];
	/** Optional routing filter: restrict outbound delivery to specific bot IDs. */
	botIds?: string[];
	/** Optional routing filter: restrict outbound delivery to specific group IDs. */
	groupIds?: string[];
	/** Optional routing filter: restrict outbound delivery to specific event types. */
	eventTypes?: Array<ChannelEventFilterType | "text">;
	/** Optional routing filter: minimum briefing tier to deliver (`digest` < `proactive` < `urgent`). */
	minTier?: BriefingTier;
	/** Defaults to true. Set false to skip outbound approval prompts and reject inbound approval callbacks. */
	allowApprovals?: boolean;
	/** Defaults to true. Set false to ignore inbound text/voice commands while keeping rating/approval callbacks. */
	allowInboundCommands?: boolean;
}

export interface TelegramChannelConfig extends BaseChannelConfig {
	kind: "telegram";
	botToken: string;
	allowedChatIds: string[];
	apiBaseUrl?: string;
	pollTimeoutSec?: number;
}

export interface FeishuChannelConfig extends BaseChannelConfig {
	kind: "feishu";
	/** `"webhook"` (default, outbound-only) or `"ws"` (zero-public-URL two-way Feishu/Lark WebSocket long connection). */
	mode?: "webhook" | "ws";
	webhookUrl?: string;
	signingSecret?: string;
	/** Feishu / Lark Open Platform App ID (required when `mode === "ws"`). */
	appId?: string;
	/** Feishu / Lark Open Platform App Secret (required when `mode === "ws"`). */
	appSecret?: string;
	/** `"feishu"` (`open.feishu.cn`, default) or `"lark"` (`open.larksuite.com`). */
	domain?: "feishu" | "lark";
	apiBaseUrl?: string;
	allowedChatIds?: string[];
	allowedChannelIds?: string[];
	allowedUserIds?: string[];
}

export interface DiscordChannelConfig extends BaseChannelConfig {
	kind: "discord";
	/** `"webhook"` (default, outbound-only) or `"gateway"` (zero-public-URL two-way Discord Gateway WS v10). */
	mode?: "webhook" | "gateway";
	webhookUrl?: string;
	headers?: Record<string, string>;
	signingSecret?: string;
	/** Discord Bot Token (required when `mode === "gateway"`). */
	botToken?: string;
	apiBaseUrl?: string;
	allowedChannelIds?: string[];
	allowedUserIds?: string[];
	/** Optional Discord Gateway v10 intents bitmask override (default: GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT). */
	intents?: number;
}

export interface SlackChannelConfig extends BaseChannelConfig {
	kind: "slack";
	/** `"webhook"` (default, outbound-only) or `"socket"` (zero-public-URL two-way Slack Socket Mode). */
	mode?: "webhook" | "socket";
	webhookUrl?: string;
	headers?: Record<string, string>;
	signingSecret?: string;
	/** Slack App-Level Token (`xapp-...`, scope `connections:write`, required when `mode === "socket"`). */
	appToken?: string;
	/** Slack Bot User OAuth Token (`xoxb-...`, required when `mode === "socket"`). */
	botToken?: string;
	apiBaseUrl?: string;
	allowedChannelIds?: string[];
	allowedUserIds?: string[];
}

export interface GenericWebhookChannelConfig extends BaseChannelConfig {
	kind: "webhook";
	mode?: "webhook";
	webhookUrl: string;
	headers?: Record<string, string>;
	signingSecret?: string;
}

export type WebhookChannelConfig =
	FeishuChannelConfig | DiscordChannelConfig | SlackChannelConfig | GenericWebhookChannelConfig;

export type ChannelConfig = TelegramChannelConfig | WebhookChannelConfig;

export interface ChannelWebSocketLike {
	readonly readyState: number;
	binaryType?: string;
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type ChannelWebSocketFactory = (url: string) => ChannelWebSocketLike;

export type BunWebSocketConstructor = new (url: string, options?: { proxy?: string }) => ChannelWebSocketLike;

/**
 * Default WebSocket factory for omnichannel WS adapters (Slack Socket Mode,
 * Discord Gateway v10, Feishu WS). Passes Bun's `{ proxy }` option when
 * `PI_PROXY`/`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` resolves to an HTTP/HTTPS
 * proxy for `url` (respecting `NO_PROXY` and skipping unsupported `socks*://`).
 */
export function createDefaultChannelWebSocket(
	url: string,
	env?: Record<string, string | undefined>,
	WebSocketCtor: BunWebSocketConstructor = WebSocket as unknown as BunWebSocketConstructor,
	options?: { isBunRuntime?: boolean },
): ChannelWebSocketLike {
	// Only pass Bun's `{ proxy }` WebSocket option when running on Bun;
	// Node/Electron WHATWG WebSocket ignores non-protocol options objects (#148 Finding #3).
	const isBun = options?.isBunRuntime ?? typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
	const proxy = isBun ? resolveHttpProxyForUrl(url, env) : null;
	if (proxy) {
		return new WebSocketCtor(url, { proxy });
	}
	return new WebSocketCtor(url);
}

export interface ChannelSendResult {
	ok: boolean;
	channelId: string;
	kind: ChannelKind;
	error?: string;
	suppressed?: "quiet_hours" | "dedup" | "disabled" | "filtered";
	statusCode?: number;
}

export interface ChannelTestResult {
	ok: boolean;
	message: string;
	latencyMs?: number;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ChannelInboundCallbacks {
	onMessage?: (message: InboundChannelMessage) => void | Promise<void>;
	onAction?: (action: InboundChannelAction) => void | ChannelActionOutcome | Promise<void | ChannelActionOutcome>;
}

export interface DispatchBriefingOptions {
	/** Deliver immediately even during Quiet Hours (e.g. manual triggers or urgent alerts). */
	bypassQuietHours?: boolean;
	/** Optional specific channel ID to target. */
	channelId?: string;
}

export interface DispatchApprovalOptions {
	/** Marks approvals emitted by background tracks so non-urgent ones queue cleanly during Quiet Hours. */
	isBackground?: boolean;
	/** Deliver immediately even during Quiet Hours when true. */
	urgent?: boolean;
	/** Optional specific channel ID to target (e.g. replying to an inbound Telegram message's originating channel). */
	channelId?: string;
	/** Optional specific chat ID to target (e.g. only the originating Telegram chat rather than broadcasting to all allowedChatIds). */
	chatId?: string;
}

export interface DispatchHumanRequestOptions {
	/** Deliver immediately even during Quiet Hours (defaults to true for human requests). */
	bypassQuietHours?: boolean;
	/** Optional specific channel ID to target. */
	channelId?: string;
	/** Optional specific chat ID to target. */
	chatId?: string;
}

export interface PersistedQueuedBriefing {
	channelId: string;
	briefing: OutboundBriefingPayload;
	queuedAt: number;
}

export interface PersistedQueuedApproval {
	channelId: string;
	approval: OutboundApprovalPayload;
	queuedAt: number;
	chatId?: string;
}

export interface ChannelManagerPersistedState {
	telegramOffsets: Record<string, number>;
	queuedBriefings: PersistedQueuedBriefing[];
	queuedApprovals: PersistedQueuedApproval[];
}

export interface ChannelStatePersistence {
	load: () => Promise<Partial<ChannelManagerPersistedState> | null> | Partial<ChannelManagerPersistedState> | null;
	save: (state: ChannelManagerPersistedState) => Promise<void> | void;
}

export interface MessagingChannelAdapter {
	readonly id: string;
	readonly kind: ChannelKind;
	readonly lastError?: string;
	start(): Promise<void>;
	stop(): Promise<void>;
	sendBriefing(payload: OutboundBriefingPayload): Promise<ChannelSendResult>;
	sendApproval(payload: OutboundApprovalPayload, chatId?: string): Promise<ChannelSendResult>;
	sendHumanRequest?(payload: OutboundHumanRequestPayload, chatId?: string): Promise<ChannelSendResult>;
	sendText(text: string, chatId?: string): Promise<ChannelSendResult>;
	testConnection(): Promise<ChannelTestResult>;
}

export interface ChannelStatusSnapshot {
	id: string;
	name: string;
	kind: ChannelKind;
	enabled: boolean;
	running: boolean;
	inQuietHours: boolean;
	queuedBriefings: number;
	queuedApprovals?: number;
	lastError?: string;
	lastSentAt?: string;
	deliveryHistory?: ChannelDeliveryRecord[];
}
