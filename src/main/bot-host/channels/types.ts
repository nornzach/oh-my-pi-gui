/**
 * Shared types for the bot-host Omnichannel Messaging Gateway
 * (Telegram, Feishu/Lark, Discord, Slack, and generic JSON webhooks).
 */

import type { BotBriefingTier } from "../../../shared/bot-protocol";

export type ChannelKind = "telegram" | "feishu" | "discord" | "slack" | "webhook";

export type BriefingTier = "digest" | "proactive" | "urgent";

export interface OutboundBriefingPayload {
	briefingId: string;
	botName: string;
	tier: BriefingTier;
	title: string;
	summary: string;
	bodyMd: string;
	speculativeBranch?: string;
	url?: string;
}

export interface OutboundApprovalPayload {
	approvalId: string;
	botName: string;
	title: string;
	actionSummary: string;
	riskCategory: string;
	tainted?: boolean;
	speculativeBranch?: string;
}

export interface InboundChannelMessage {
	channelId: string;
	kind: ChannelKind;
	senderId: string;
	senderName?: string;
	chatId: string;
	text: string;
	voiceUrl?: string;
	receivedAt: string;
}

export type ChannelActionKind = "briefing_up" | "briefing_down" | "approve" | "reject";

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
	webhookUrl: string;
	signingSecret?: string;
}

export interface DiscordChannelConfig extends BaseChannelConfig {
	kind: "discord";
	webhookUrl: string;
	headers?: Record<string, string>;
	signingSecret?: string;
}

export interface SlackChannelConfig extends BaseChannelConfig {
	kind: "slack";
	webhookUrl: string;
	headers?: Record<string, string>;
	signingSecret?: string;
}

export interface GenericWebhookChannelConfig extends BaseChannelConfig {
	kind: "webhook";
	webhookUrl: string;
	headers?: Record<string, string>;
	signingSecret?: string;
}

export type WebhookChannelConfig =
	FeishuChannelConfig | DiscordChannelConfig | SlackChannelConfig | GenericWebhookChannelConfig;

export type ChannelConfig = TelegramChannelConfig | WebhookChannelConfig;

export interface ChannelSendResult {
	ok: boolean;
	channelId: string;
	kind: ChannelKind;
	error?: string;
	suppressed?: "quiet_hours" | "dedup" | "disabled";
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
}
