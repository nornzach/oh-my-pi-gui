/**
 * Omnichannel Gateway Manager: dynamically manages configured messaging
 * adapters, enforces channel policies (`deliverTiers`, `allowApprovals`,
 * `allowInboundCommands`), Quiet Hours queueing + persistence, concurrent
 * bounded-timeout delivery, and per-channel dedup.
 */

import { randomUUID } from "node:crypto";
import { redactBotSecrets } from "../../../shared/bot-core/secrets";
import { DiscordGatewayAdapter } from "./discord-gateway";
import { FeishuWsAdapter } from "./feishu-ws";
import { SlackSocketAdapter } from "./slack-socket";
import { TelegramChannelAdapter } from "./telegram";
import type {
	BriefingTier,
	ChannelConfig,
	ChannelDeliveryRecord,
	ChannelEventType,
	ChannelInboundCallbacks,
	ChannelManagerPersistedState,
	ChannelQuietHours,
	ChannelSendResult,
	ChannelStatePersistence,
	ChannelStatusSnapshot,
	ChannelTestResult,
	ChannelWebSocketFactory,
	DispatchApprovalOptions,
	DispatchBriefingOptions,
	DispatchHumanRequestOptions,
	FetchLike,
	MessagingChannelAdapter,
	OutboundApprovalPayload,
	OutboundBriefingPayload,
	OutboundHumanRequestPayload,
	PersistedQueuedApproval,
	PersistedQueuedBriefing,
} from "./types";
import { WebhookChannelAdapter } from "./webhook";

const DEFAULT_DEDUP_WINDOW_MS = 5 * 60_000;
const DEFAULT_MAX_QUEUED_BRIEFINGS = 20;
const DEFAULT_MAX_QUEUED_APPROVALS = 20;
const DEFAULT_SEND_TIMEOUT_MS = 20_000;
const MAX_FLUSH_RETRIES = 5;
const MAX_DELIVERY_HISTORY = 50;
const HH_MM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const BRIEFING_TIER_RANK: Record<BriefingTier, number> = {
	digest: 0,
	proactive: 1,
	urgent: 2,
};

type SignalAwareChannelAdapter = MessagingChannelAdapter & {
	sendBriefing(payload: OutboundBriefingPayload, signal?: AbortSignal): Promise<ChannelSendResult>;
	sendApproval(payload: OutboundApprovalPayload, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult>;
	sendHumanRequest?(
		payload: OutboundHumanRequestPayload,
		chatId?: string,
		signal?: AbortSignal,
	): Promise<ChannelSendResult>;
	sendText(text: string, chatId?: string, signal?: AbortSignal): Promise<ChannelSendResult>;
};

function matchesChannelRouting(
	config: ChannelConfig,
	ctx: { eventType: ChannelEventType; botId?: string; groupId?: string; tier?: BriefingTier },
): boolean {
	if (ctx.eventType === "text") {
		if (Array.isArray(config.botIds) && config.botIds.length > 0 && ctx.botId && !config.botIds.includes(ctx.botId)) {
			return false;
		}
		if (
			Array.isArray(config.groupIds) &&
			config.groupIds.length > 0 &&
			ctx.groupId &&
			!config.groupIds.includes(ctx.groupId)
		) {
			return false;
		}
		return true;
	}
	if (Array.isArray(config.eventTypes) && config.eventTypes.length > 0 && !config.eventTypes.includes(ctx.eventType)) {
		return false;
	}
	if (Array.isArray(config.botIds) && config.botIds.length > 0) {
		if (!ctx.botId || !config.botIds.includes(ctx.botId)) {
			return false;
		}
	}
	if (Array.isArray(config.groupIds) && config.groupIds.length > 0) {
		if (!ctx.groupId || !config.groupIds.includes(ctx.groupId)) {
			return false;
		}
	}
	if (ctx.eventType === "briefing" && ctx.tier && config.minTier) {
		if (BRIEFING_TIER_RANK[ctx.tier] < BRIEFING_TIER_RANK[config.minTier]) {
			return false;
		}
	}
	return true;
}

function isPermanentChannelFailure(res: ChannelSendResult): boolean {
	if (res.statusCode === undefined) return false;
	return res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 408 && res.statusCode !== 429;
}

export interface ChannelAdapterRuntimeHooks {
	initialOffset?: number;
	onOffsetChange?: (offset: number) => void | Promise<void>;
	webSocketFactory?: ChannelWebSocketFactory;
}

export type ChannelAdapterFactory = (
	config: ChannelConfig,
	callbacks: ChannelInboundCallbacks,
	fetchImpl?: FetchLike,
	now?: () => Date,
	hooks?: ChannelAdapterRuntimeHooks,
) => MessagingChannelAdapter;

export interface ChannelManagerOptions {
	callbacks?: ChannelInboundCallbacks;
	fetchImpl?: FetchLike;
	webSocketFactory?: ChannelWebSocketFactory;
	now?: () => Date;
	dedupWindowMs?: number;
	maxQueuedBriefingsPerChannel?: number;
	maxQueuedApprovalsPerChannel?: number;
	sendTimeoutMs?: number;
	adapterFactory?: ChannelAdapterFactory;
	statePersistence?: ChannelStatePersistence;
}

function parseMinutesOfDay(hhmm: string): number | null {
	if (typeof hhmm !== "string") return null;
	const match = HH_MM_RE.exec(hhmm.trim());
	if (!match) return null;
	return Number(match[1]) * 60 + Number(match[2]);
}

function currentMinutesInTimeZone(now: Date, timeZone?: string): number {
	if (timeZone) {
		try {
			const parts = new Intl.DateTimeFormat("en-US", {
				timeZone,
				hour12: false,
				hour: "2-digit",
				minute: "2-digit",
			}).formatToParts(now);
			const hourPart = parts.find(p => p.type === "hour")?.value;
			const minutePart = parts.find(p => p.type === "minute")?.value;
			if (hourPart !== undefined && minutePart !== undefined) {
				// Some ICU builds emit "24" for midnight under hour12: false.
				const hour = Number(hourPart) % 24;
				const minute = Number(minutePart);
				if (Number.isFinite(hour) && Number.isFinite(minute)) {
					return hour * 60 + minute;
				}
			}
		} catch {
			// Fall back to host local time zone if an invalid IANA zone is provided.
		}
	}
	return now.getHours() * 60 + now.getMinutes();
}

/**
 * Determine whether `now` falls inside a channel's quiet hours window.
 * Supports both same-day (e.g. 13:00–15:00) and overnight (e.g. 23:00–08:00) windows.
 */
export function isWithinQuietHours(quietHours: ChannelQuietHours | undefined, now: Date): boolean {
	if (!quietHours || quietHours.enabled === false) return false;
	const startMin = parseMinutesOfDay(quietHours.start);
	const endMin = parseMinutesOfDay(quietHours.end);
	if (startMin === null || endMin === null || startMin === endMin) return false;

	const currentMin = currentMinutesInTimeZone(now, quietHours.timeZone);
	if (startMin < endMin) {
		return currentMin >= startMin && currentMin < endMin;
	}
	return currentMin >= startMin || currentMin < endMin;
}

/**
 * Compute transport fingerprint WITHOUT `quietHours` so Quiet Hours edits update
 * in-place without stopping/restarting live adapters (e.g. Telegram pollers).
 */
function transportFingerprint(config: ChannelConfig): string {
	const {
		quietHours: _ignoredQuiet,
		botIds: _ignoredBots,
		groupIds: _ignoredGroups,
		eventTypes: _ignoredEventTypes,
		minTier: _ignoredMinTier,
		deliverTiers: _ignoredTiers,
		...transport
	} = config;
	return JSON.stringify(transport);
}

function defaultAdapterFactory(
	config: ChannelConfig,
	callbacks: ChannelInboundCallbacks,
	fetchImpl?: FetchLike,
	now?: () => Date,
	hooks?: ChannelAdapterRuntimeHooks,
): MessagingChannelAdapter {
	if (config.kind === "telegram") {
		return new TelegramChannelAdapter(config, {
			callbacks,
			fetchImpl,
			...(hooks?.initialOffset !== undefined ? { initialOffset: hooks.initialOffset } : {}),
			...(hooks?.onOffsetChange ? { onOffsetChange: hooks.onOffsetChange } : {}),
		});
	}
	if (config.kind === "slack" && config.mode === "socket") {
		return new SlackSocketAdapter(config, {
			callbacks,
			fetchImpl,
			now,
			...(hooks?.webSocketFactory ? { webSocketFactory: hooks.webSocketFactory } : {}),
		});
	}
	if (config.kind === "discord" && config.mode === "gateway") {
		return new DiscordGatewayAdapter(config, {
			callbacks,
			fetchImpl,
			now,
			...(hooks?.webSocketFactory ? { webSocketFactory: hooks.webSocketFactory } : {}),
		});
	}
	if (config.kind === "feishu" && config.mode === "ws") {
		return new FeishuWsAdapter(config, {
			callbacks,
			fetchImpl,
			now,
			...(hooks?.webSocketFactory ? { webSocketFactory: hooks.webSocketFactory } : {}),
		});
	}
	return new WebhookChannelAdapter(config, { fetchImpl, now });
}

interface QueuedBriefingItem {
	briefing: OutboundBriefingPayload;
	queuedAt: number;
	attempts?: number;
}

interface QueuedApprovalItem {
	approval: OutboundApprovalPayload;
	queuedAt: number;
	chatId?: string;
	attempts?: number;
}

interface ManagedChannelEntry {
	config: ChannelConfig;
	fingerprint: string;
	adapter: MessagingChannelAdapter | null;
	running: boolean;
	queuedBriefings: QueuedBriefingItem[];
	queuedApprovals: QueuedApprovalItem[];
	deliveryHistory: ChannelDeliveryRecord[];
	lastError?: string;
	lastSentAt?: string;
}

function normalizePersistedBriefing(raw: unknown): QueuedBriefingItem | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as { briefing?: unknown; queuedAt?: unknown };
	if (!rec.briefing || typeof rec.briefing !== "object") return null;
	const b = rec.briefing as Partial<OutboundBriefingPayload> & { id?: string };
	const briefingId =
		typeof b.briefingId === "string" && b.briefingId.trim()
			? b.briefingId.trim()
			: typeof b.id === "string" && b.id.trim()
				? b.id.trim()
				: "";
	if (!briefingId) return null;
	const tier = b.tier === "urgent" || b.tier === "proactive" || b.tier === "digest" ? b.tier : "proactive";
	const briefing: OutboundBriefingPayload = {
		briefingId,
		...(typeof b.botId === "string" && b.botId.trim() ? { botId: b.botId.trim() } : {}),
		botName: typeof b.botName === "string" && b.botName.trim() ? b.botName : "Chief",
		...(typeof b.groupId === "string" && b.groupId.trim() ? { groupId: b.groupId.trim() } : {}),
		tier,
		title: typeof b.title === "string" ? b.title : "",
		summary: typeof b.summary === "string" ? b.summary : "",
		bodyMd: typeof b.bodyMd === "string" ? b.bodyMd : "",
		...(typeof b.speculativeBranch === "string" && b.speculativeBranch
			? { speculativeBranch: b.speculativeBranch }
			: {}),
		...(typeof b.url === "string" && b.url ? { url: b.url } : {}),
	};
	const queuedAt = typeof rec.queuedAt === "number" && Number.isFinite(rec.queuedAt) ? rec.queuedAt : Date.now();
	return { briefing, queuedAt };
}

function normalizePersistedApproval(raw: unknown): QueuedApprovalItem | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as { approval?: unknown; queuedAt?: unknown; chatId?: unknown };
	if (!rec.approval || typeof rec.approval !== "object") return null;
	const a = rec.approval as Partial<OutboundApprovalPayload> & { id?: string };
	const approvalId =
		typeof a.approvalId === "string" && a.approvalId.trim()
			? a.approvalId.trim()
			: typeof a.id === "string" && a.id.trim()
				? a.id.trim()
				: "";
	if (!approvalId) return null;
	const approval: OutboundApprovalPayload = {
		approvalId,
		...(typeof a.botId === "string" && a.botId.trim() ? { botId: a.botId.trim() } : {}),
		botName: typeof a.botName === "string" && a.botName.trim() ? a.botName : "Chief",
		...(typeof a.groupId === "string" && a.groupId.trim() ? { groupId: a.groupId.trim() } : {}),
		title: typeof a.title === "string" ? a.title : "",
		actionSummary: typeof a.actionSummary === "string" ? a.actionSummary : "",
		riskCategory: typeof a.riskCategory === "string" ? a.riskCategory : "unknown",
		...(typeof a.tainted === "boolean" ? { tainted: a.tainted } : {}),
		...(typeof a.speculativeBranch === "string" && a.speculativeBranch
			? { speculativeBranch: a.speculativeBranch }
			: {}),
	};
	const queuedAt = typeof rec.queuedAt === "number" && Number.isFinite(rec.queuedAt) ? rec.queuedAt : Date.now();
	const chatId = typeof rec.chatId === "string" && rec.chatId.trim() ? rec.chatId.trim() : undefined;
	return { approval, queuedAt, ...(chatId ? { chatId } : {}) };
}

export class ChannelManager {
	#callbacks: ChannelInboundCallbacks;
	#fetchImpl?: FetchLike;
	#webSocketFactory?: ChannelWebSocketFactory;
	#now: () => Date;
	#dedupWindowMs: number;
	#maxQueuedBriefings: number;
	#maxQueuedApprovals: number;
	#sendTimeoutMs: number;
	#adapterFactory: ChannelAdapterFactory;
	#statePersistence?: ChannelStatePersistence;

	#entries = new Map<string, ManagedChannelEntry>();
	#dedupTimestamps = new Map<string, number>();
	#telegramOffsets = new Map<string, number>();
	#pendingPersistedBriefings = new Map<string, QueuedBriefingItem[]>();
	#pendingPersistedApprovals = new Map<string, QueuedApprovalItem[]>();
	#stateLoaded = false;
	#stateLoadPromise: Promise<void> | null = null;
	#saveChain: Promise<void> = Promise.resolve();
	#lifecycleChain: Promise<void> = Promise.resolve();
	#disposed = false;

	constructor(options: ChannelManagerOptions = {}) {
		this.#callbacks = options.callbacks ?? {};
		this.#fetchImpl = options.fetchImpl;
		this.#webSocketFactory = options.webSocketFactory;
		this.#now = options.now ?? (() => new Date());
		this.#dedupWindowMs =
			typeof options.dedupWindowMs === "number" &&
			Number.isFinite(options.dedupWindowMs) &&
			options.dedupWindowMs >= 0
				? options.dedupWindowMs
				: DEFAULT_DEDUP_WINDOW_MS;
		this.#maxQueuedBriefings =
			typeof options.maxQueuedBriefingsPerChannel === "number" &&
			Number.isFinite(options.maxQueuedBriefingsPerChannel) &&
			options.maxQueuedBriefingsPerChannel > 0
				? Math.floor(options.maxQueuedBriefingsPerChannel)
				: DEFAULT_MAX_QUEUED_BRIEFINGS;
		this.#maxQueuedApprovals =
			typeof options.maxQueuedApprovalsPerChannel === "number" &&
			Number.isFinite(options.maxQueuedApprovalsPerChannel) &&
			options.maxQueuedApprovalsPerChannel > 0
				? Math.floor(options.maxQueuedApprovalsPerChannel)
				: DEFAULT_MAX_QUEUED_APPROVALS;
		this.#sendTimeoutMs =
			typeof options.sendTimeoutMs === "number" &&
			Number.isFinite(options.sendTimeoutMs) &&
			options.sendTimeoutMs > 0
				? options.sendTimeoutMs
				: DEFAULT_SEND_TIMEOUT_MS;
		this.#adapterFactory = options.adapterFactory ?? defaultAdapterFactory;
		this.#statePersistence = options.statePersistence;
	}

	async #ensureStateLoaded(): Promise<void> {
		if (this.#stateLoaded) return;
		if (!this.#statePersistence) {
			this.#stateLoaded = true;
			return;
		}
		if (!this.#stateLoadPromise) {
			this.#stateLoadPromise = (async () => {
				try {
					const loaded = await this.#statePersistence?.load();
					if (!loaded || typeof loaded !== "object") return;
					if (loaded.telegramOffsets && typeof loaded.telegramOffsets === "object") {
						for (const [channelId, offset] of Object.entries(loaded.telegramOffsets)) {
							if (
								channelId.trim() &&
								typeof offset === "number" &&
								Number.isFinite(offset) &&
								offset > 0 &&
								!this.#telegramOffsets.has(channelId)
							) {
								this.#telegramOffsets.set(channelId, Math.floor(offset));
							}
						}
					}
					if (Array.isArray(loaded.queuedBriefings)) {
						for (const rawItem of loaded.queuedBriefings) {
							if (!rawItem || typeof rawItem !== "object") continue;
							const channelId = typeof rawItem.channelId === "string" ? rawItem.channelId.trim() : "";
							const item = normalizePersistedBriefing(rawItem);
							if (!channelId || !item) continue;
							const existingEntry = this.#entries.get(channelId);
							if (existingEntry) {
								this.#enqueueBriefing(existingEntry.queuedBriefings, item);
							} else {
								const list = this.#pendingPersistedBriefings.get(channelId) ?? [];
								this.#enqueueBriefing(list, item);
								this.#pendingPersistedBriefings.set(channelId, list);
							}
						}
					}
					if (Array.isArray(loaded.queuedApprovals)) {
						for (const rawItem of loaded.queuedApprovals) {
							if (!rawItem || typeof rawItem !== "object") continue;
							const channelId = typeof rawItem.channelId === "string" ? rawItem.channelId.trim() : "";
							const item = normalizePersistedApproval(rawItem);
							if (!channelId || !item) continue;
							const existingEntry = this.#entries.get(channelId);
							if (existingEntry) {
								this.#enqueueApproval(existingEntry.queuedApprovals, item);
							} else {
								const list = this.#pendingPersistedApprovals.get(channelId) ?? [];
								this.#enqueueApproval(list, item);
								this.#pendingPersistedApprovals.set(channelId, list);
							}
						}
					}
				} catch {
					// Non-fatal state load failure; operate cleanly with empty in-memory state.
				} finally {
					this.#stateLoaded = true;
				}
			})();
		}
		await this.#stateLoadPromise;
	}

	#buildPersistedState(): ChannelManagerPersistedState {
		const telegramOffsets: Record<string, number> = {};
		for (const [channelId, offset] of this.#telegramOffsets.entries()) {
			telegramOffsets[channelId] = offset;
		}
		const queuedBriefings: PersistedQueuedBriefing[] = [];
		const queuedApprovals: PersistedQueuedApproval[] = [];
		for (const entry of this.#entries.values()) {
			for (const item of entry.queuedBriefings) {
				queuedBriefings.push({
					channelId: entry.config.id,
					briefing: item.briefing,
					queuedAt: item.queuedAt,
				});
			}
			for (const item of entry.queuedApprovals) {
				queuedApprovals.push({
					channelId: entry.config.id,
					approval: item.approval,
					queuedAt: item.queuedAt,
					...(item.chatId ? { chatId: item.chatId } : {}),
				});
			}
		}
		for (const [channelId, items] of this.#pendingPersistedBriefings.entries()) {
			if (this.#entries.has(channelId)) continue;
			for (const item of items) {
				queuedBriefings.push({ channelId, briefing: item.briefing, queuedAt: item.queuedAt });
			}
		}
		for (const [channelId, items] of this.#pendingPersistedApprovals.entries()) {
			if (this.#entries.has(channelId)) continue;
			for (const item of items) {
				queuedApprovals.push({
					channelId,
					approval: item.approval,
					queuedAt: item.queuedAt,
					...(item.chatId ? { chatId: item.chatId } : {}),
				});
			}
		}
		return { telegramOffsets, queuedBriefings, queuedApprovals };
	}

	#persistState(): Promise<void> {
		const persistence = this.#statePersistence;
		if (!persistence) return Promise.resolve();
		const snapshot = this.#buildPersistedState();
		const run = async (): Promise<void> => {
			try {
				await persistence.save(snapshot);
			} catch {
				// Persistence failures must never break live channel operations.
			}
		};
		this.#saveChain = this.#saveChain.then(run, run);
		return this.#saveChain;
	}

	#enqueueBriefing(queue: QueuedBriefingItem[], item: QueuedBriefingItem): boolean {
		if (queue.some(existing => existing.briefing.briefingId === item.briefing.briefingId)) {
			return false;
		}
		queue.push(item);
		while (queue.length > this.#maxQueuedBriefings) {
			queue.shift();
		}
		return true;
	}

	#enqueueApproval(queue: QueuedApprovalItem[], item: QueuedApprovalItem): boolean {
		if (queue.some(existing => existing.approval.approvalId === item.approval.approvalId)) {
			return false;
		}
		queue.push(item);
		while (queue.length > this.#maxQueuedApprovals) {
			queue.shift();
		}
		return true;
	}

	/**
	 * Reconcile the live set of channels against `configs`.
	 * Serialized via `#lifecycleChain` so overlapping `configure()` / `dispose()` calls
	 * never leak orphan pollers (e.g. duplicate Telegram 409 Conflict loops).
	 */
	configure(configs: ReadonlyArray<ChannelConfig>): Promise<void> {
		const snapshot = [...configs];
		const run = async (): Promise<void> => {
			if (this.#disposed) return;
			await this.#configureSerial(snapshot);
		};
		const next = this.#lifecycleChain.then(run, run);
		this.#lifecycleChain = next.catch(() => undefined);
		return next;
	}

	async #configureSerial(configs: ReadonlyArray<ChannelConfig>): Promise<void> {
		await this.#ensureStateLoaded();
		if (this.#disposed) return;
		const now = this.#now();

		const nextById = new Map<string, ChannelConfig>();
		for (const config of configs) {
			nextById.set(config.id, config);
		}

		let stateChanged = false;

		// Stop and drop channels removed from config.
		for (const [id, entry] of [...this.#entries.entries()]) {
			if (!nextById.has(id)) {
				await this.#stopEntry(entry);
				this.#entries.delete(id);
				if (
					this.#telegramOffsets.delete(id) ||
					entry.queuedBriefings.length > 0 ||
					entry.queuedApprovals.length > 0
				) {
					stateChanged = true;
				}
			}
		}

		let shouldFlushQueued = false;

		// Reconcile remaining / newly added channels.
		for (const config of configs) {
			const fingerprint = transportFingerprint(config);
			const existing = this.#entries.get(config.id);

			if (existing && existing.fingerprint === fingerprint) {
				const prevQuietHours = existing.config.quietHours;
				const wasInQuiet = isWithinQuietHours(prevQuietHours, now);
				const prevEnabledQuiet = Boolean(prevQuietHours && prevQuietHours.enabled !== false);
				existing.config = config;
				const nowInQuiet = isWithinQuietHours(config.quietHours, now);
				const quietDisabled = prevEnabledQuiet && (!config.quietHours || config.quietHours.enabled === false);

				// Ensure enabled state matches running state.
				if (config.enabled && !existing.running) {
					await this.#startEntry(existing);
				} else if (!config.enabled && existing.running) {
					await this.#stopEntry(existing);
				}

				if (
					config.enabled &&
					!nowInQuiet &&
					(wasInQuiet || quietDisabled) &&
					(existing.queuedBriefings.length > 0 || existing.queuedApprovals.length > 0)
				) {
					shouldFlushQueued = true;
				}
				continue;
			}

			const preservedBriefings = existing ? [...existing.queuedBriefings] : [];
			const preservedApprovals = existing ? [...existing.queuedApprovals] : [];
			const preservedHistory = existing ? [...existing.deliveryHistory] : [];

			const pendingBriefings = this.#pendingPersistedBriefings.get(config.id);
			if (pendingBriefings) {
				this.#pendingPersistedBriefings.delete(config.id);
				for (const item of pendingBriefings) {
					this.#enqueueBriefing(preservedBriefings, item);
				}
			}
			const pendingApprovals = this.#pendingPersistedApprovals.get(config.id);
			if (pendingApprovals) {
				this.#pendingPersistedApprovals.delete(config.id);
				for (const item of pendingApprovals) {
					this.#enqueueApproval(preservedApprovals, item);
				}
			}

			if (existing) {
				await this.#stopEntry(existing);
			}

			const entry: ManagedChannelEntry = {
				config,
				fingerprint,
				adapter: null,
				running: false,
				queuedBriefings: preservedBriefings,
				queuedApprovals: preservedApprovals,
				deliveryHistory: preservedHistory,
			};
			this.#entries.set(config.id, entry);

			if (config.enabled) {
				await this.#startEntry(entry);
				if (
					!isWithinQuietHours(config.quietHours, now) &&
					(entry.queuedBriefings.length > 0 || entry.queuedApprovals.length > 0)
				) {
					shouldFlushQueued = true;
				}
			}
		}

		if (stateChanged) {
			await this.#persistState();
		}

		if (shouldFlushQueued) {
			void this.flushQueuedBriefings();
		}
	}

	async dispatchBriefing(
		payload: OutboundBriefingPayload,
		opts?: DispatchBriefingOptions,
	): Promise<ChannelSendResult[]> {
		if (!this.#stateLoaded) {
			await this.#ensureStateLoaded();
		}
		const now = this.#now();
		this.#pruneDedup(now.getTime());

		const bypassQuietHours = opts?.bypassQuietHours === true || payload.tier === "urgent";
		let queueDirty = false;
		const tasks: Array<Promise<ChannelSendResult>> = [];

		for (const entry of this.#entries.values()) {
			if (opts?.channelId && entry.config.id !== opts.channelId) {
				continue;
			}
			if (!entry.config.enabled || !entry.adapter) {
				continue;
			}
			if (
				Array.isArray(entry.config.deliverTiers) &&
				entry.config.deliverTiers.length > 0 &&
				!entry.config.deliverTiers.includes(payload.tier)
			) {
				continue;
			}
			if (
				!matchesChannelRouting(entry.config, {
					eventType: "briefing",
					botId: payload.botId,
					groupId: payload.groupId,
					tier: payload.tier,
				})
			) {
				continue;
			}

			const dedupKey = `${entry.config.id}:briefing:${payload.briefingId}`;
			if (this.#isDuplicate(dedupKey, now.getTime())) {
				const res: ChannelSendResult = {
					ok: true,
					channelId: entry.config.id,
					kind: entry.config.kind,
					suppressed: "dedup",
				};
				this.#recordDelivery(entry, "briefing", res, now, {
					botId: payload.botId,
					groupId: payload.groupId,
					summary: payload.title,
				});
				tasks.push(Promise.resolve(res));
				continue;
			}

			// Urgent briefings and bypassQuietHours break through Quiet Hours; others queue cleanly.
			if (!bypassQuietHours && isWithinQuietHours(entry.config.quietHours, now)) {
				const added = this.#enqueueBriefing(entry.queuedBriefings, {
					briefing: payload,
					queuedAt: now.getTime(),
				});
				if (!added) {
					const res: ChannelSendResult = {
						ok: true,
						channelId: entry.config.id,
						kind: entry.config.kind,
						suppressed: "dedup",
					};
					this.#recordDelivery(entry, "briefing", res, now, {
						botId: payload.botId,
						groupId: payload.groupId,
						summary: payload.title,
					});
					tasks.push(Promise.resolve(res));
					continue;
				}
				queueDirty = true;
				const res: ChannelSendResult = {
					ok: true,
					channelId: entry.config.id,
					kind: entry.config.kind,
					suppressed: "quiet_hours",
				};
				this.#recordDelivery(entry, "briefing", res, now, {
					botId: payload.botId,
					groupId: payload.groupId,
					summary: payload.title,
				});
				tasks.push(Promise.resolve(res));
				continue;
			}

			const adapter = entry.adapter as SignalAwareChannelAdapter;
			tasks.push(
				this.#safeSendWithTimeout(signal => adapter.sendBriefing(payload, signal), entry, now).then(res => {
					if (res.ok) {
						this.#markSent(dedupKey, now.getTime());
					}
					this.#recordDelivery(entry, "briefing", res, now, {
						botId: payload.botId,
						groupId: payload.groupId,
						summary: payload.title,
					});
					return res;
				}),
			);
		}

		const results = await this.#collectSettledResults(tasks);
		if (queueDirty) {
			await this.#persistState();
		}
		return results;
	}

	/**
	 * Flush any briefings and non-urgent background approvals that were queued
	 * during Quiet Hours for channels that are currently outside Quiet Hours.
	 */
	async flushQueuedBriefings(channelId?: string): Promise<ChannelSendResult[]> {
		if (!this.#stateLoaded) {
			await this.#ensureStateLoaded();
		}
		const now = this.#now();
		this.#pruneDedup(now.getTime());

		let queueChanged = false;
		const channelFlushTasks: Array<Promise<ChannelSendResult[]>> = [];

		for (const entry of this.#entries.values()) {
			if (channelId && entry.config.id !== channelId) continue;
			if (!entry.config.enabled || !entry.adapter) continue;
			if (entry.queuedBriefings.length === 0 && entry.queuedApprovals.length === 0) continue;
			if (isWithinQuietHours(entry.config.quietHours, now)) continue;

			const pendingBriefings = entry.queuedBriefings.splice(0);
			const pendingApprovals = entry.queuedApprovals.splice(0);
			if (pendingBriefings.length > 0 || pendingApprovals.length > 0) {
				queueChanged = true;
			}

			const entryId = entry.config.id;
			const adapter = entry.adapter as SignalAwareChannelAdapter;
			channelFlushTasks.push(
				(async () => {
					const channelResults: ChannelSendResult[] = [];
					const retryBriefings: QueuedBriefingItem[] = [];
					const retryApprovals: QueuedApprovalItem[] = [];

					for (const item of pendingBriefings) {
						const payload = item.briefing;
						if (
							Array.isArray(entry.config.deliverTiers) &&
							entry.config.deliverTiers.length > 0 &&
							!entry.config.deliverTiers.includes(payload.tier)
						) {
							continue;
						}
						if (
							!matchesChannelRouting(entry.config, {
								eventType: "briefing",
								botId: payload.botId,
								groupId: payload.groupId,
								tier: payload.tier,
							})
						) {
							continue;
						}
						const dedupKey = `${entryId}:briefing:${payload.briefingId}`;
						if (this.#isDuplicate(dedupKey, now.getTime())) {
							channelResults.push({
								ok: true,
								channelId: entryId,
								kind: entry.config.kind,
								suppressed: "dedup",
							});
							continue;
						}
						const res = await this.#safeSendWithTimeout(
							signal => adapter.sendBriefing(payload, signal),
							entry,
							now,
						);
						this.#recordDelivery(entry, "briefing", res, now, {
							botId: payload.botId,
							groupId: payload.groupId,
							summary: payload.title,
						});
						if (res.ok) {
							this.#markSent(dedupKey, now.getTime());
						} else if (!isPermanentChannelFailure(res) && (item.attempts ?? 0) + 1 < MAX_FLUSH_RETRIES) {
							retryBriefings.push({ ...item, attempts: (item.attempts ?? 0) + 1 });
						}
						channelResults.push(res);
					}

					for (const item of pendingApprovals) {
						const payload = item.approval;
						if (entry.config.allowApprovals === false) {
							continue;
						}
						if (
							!matchesChannelRouting(entry.config, {
								eventType: "approval",
								botId: payload.botId,
								groupId: payload.groupId,
							})
						) {
							continue;
						}
						const dedupKey = `${entryId}:approval:${payload.approvalId}`;
						if (this.#isDuplicate(dedupKey, now.getTime())) {
							channelResults.push({
								ok: true,
								channelId: entryId,
								kind: entry.config.kind,
								suppressed: "dedup",
							});
							continue;
						}
						const res = await this.#safeSendWithTimeout(
							signal => adapter.sendApproval(payload, item.chatId, signal),
							entry,
							now,
						);
						this.#recordDelivery(entry, "approval", res, now, {
							botId: payload.botId,
							groupId: payload.groupId,
							summary: payload.title,
						});
						if (res.ok) {
							this.#markSent(dedupKey, now.getTime());
						} else if (!isPermanentChannelFailure(res) && (item.attempts ?? 0) + 1 < MAX_FLUSH_RETRIES) {
							retryApprovals.push({ ...item, attempts: (item.attempts ?? 0) + 1 });
						}
						channelResults.push(res);
					}

					// Re-lookup live entry in case configure() replaced or removed the channel during flush.
					const liveEntry = this.#entries.get(entryId);
					if (liveEntry) {
						if (retryBriefings.length > 0) {
							liveEntry.queuedBriefings.unshift(...retryBriefings);
						}
						if (retryApprovals.length > 0) {
							liveEntry.queuedApprovals.unshift(...retryApprovals);
						}
					}
					return channelResults;
				})(),
			);
		}

		const settled = await Promise.allSettled(channelFlushTasks);
		const results: ChannelSendResult[] = [];
		for (const outcome of settled) {
			if (outcome.status === "fulfilled") {
				results.push(...outcome.value);
			}
		}

		if (queueChanged) {
			await this.#persistState();
		}
		return results;
	}

	async dispatchApproval(
		payload: OutboundApprovalPayload,
		opts?: DispatchApprovalOptions,
	): Promise<ChannelSendResult[]> {
		if (!this.#stateLoaded) {
			await this.#ensureStateLoaded();
		}
		const now = this.#now();
		this.#pruneDedup(now.getTime());

		const shouldQueueDuringQuiet = opts?.isBackground === true && opts?.urgent !== true;
		const normalizedChatId = typeof opts?.chatId === "string" && opts.chatId.trim() ? opts.chatId.trim() : undefined;
		let queueDirty = false;
		const tasks: Array<Promise<ChannelSendResult>> = [];

		for (const entry of this.#entries.values()) {
			if (opts?.channelId && entry.config.id !== opts.channelId) {
				continue;
			}
			if (!entry.config.enabled || !entry.adapter) {
				continue;
			}
			if (entry.config.allowApprovals === false) {
				continue;
			}
			if (
				!matchesChannelRouting(entry.config, {
					eventType: "approval",
					botId: payload.botId,
					groupId: payload.groupId,
				})
			) {
				continue;
			}

			const dedupKey = `${entry.config.id}:approval:${payload.approvalId}`;
			if (this.#isDuplicate(dedupKey, now.getTime())) {
				const res: ChannelSendResult = {
					ok: true,
					channelId: entry.config.id,
					kind: entry.config.kind,
					suppressed: "dedup",
				};
				this.#recordDelivery(entry, "approval", res, now, {
					botId: payload.botId,
					groupId: payload.groupId,
					summary: payload.title,
				});
				tasks.push(Promise.resolve(res));
				continue;
			}

			if (shouldQueueDuringQuiet && isWithinQuietHours(entry.config.quietHours, now)) {
				const added = this.#enqueueApproval(entry.queuedApprovals, {
					approval: payload,
					queuedAt: now.getTime(),
					...(normalizedChatId ? { chatId: normalizedChatId } : {}),
				});
				if (!added) {
					const res: ChannelSendResult = {
						ok: true,
						channelId: entry.config.id,
						kind: entry.config.kind,
						suppressed: "dedup",
					};
					this.#recordDelivery(entry, "approval", res, now, {
						botId: payload.botId,
						groupId: payload.groupId,
						summary: payload.title,
					});
					tasks.push(Promise.resolve(res));
					continue;
				}
				queueDirty = true;
				const res: ChannelSendResult = {
					ok: true,
					channelId: entry.config.id,
					kind: entry.config.kind,
					suppressed: "quiet_hours",
				};
				this.#recordDelivery(entry, "approval", res, now, {
					botId: payload.botId,
					groupId: payload.groupId,
					summary: payload.title,
				});
				tasks.push(Promise.resolve(res));
				continue;
			}

			const adapter = entry.adapter as SignalAwareChannelAdapter;
			tasks.push(
				this.#safeSendWithTimeout(
					signal => adapter.sendApproval(payload, normalizedChatId, signal),
					entry,
					now,
				).then(res => {
					if (res.ok) {
						this.#markSent(dedupKey, now.getTime());
					}
					this.#recordDelivery(entry, "approval", res, now, {
						botId: payload.botId,
						groupId: payload.groupId,
						summary: payload.title,
					});
					return res;
				}),
			);
		}

		const results = await this.#collectSettledResults(tasks);
		if (queueDirty) {
			await this.#persistState();
		}
		return results;
	}

	async dispatchHumanRequest(
		payload: OutboundHumanRequestPayload,
		opts?: DispatchHumanRequestOptions,
	): Promise<ChannelSendResult[]> {
		if (!this.#stateLoaded) {
			await this.#ensureStateLoaded();
		}
		const now = this.#now();
		this.#pruneDedup(now.getTime());
		const normalizedChatId = typeof opts?.chatId === "string" && opts.chatId.trim() ? opts.chatId.trim() : undefined;
		const bypassQuietHours = opts?.bypassQuietHours !== false;
		const tasks: Array<Promise<ChannelSendResult>> = [];

		for (const entry of this.#entries.values()) {
			if (opts?.channelId && entry.config.id !== opts.channelId) continue;
			if (!entry.config.enabled || !entry.adapter) continue;
			if (
				!matchesChannelRouting(entry.config, {
					eventType: "human_request",
					botId: payload.botId,
					groupId: payload.groupId,
				})
			) {
				continue;
			}
			const dedupKey = `${entry.config.id}:human_request:${payload.requestId}`;
			if (this.#isDuplicate(dedupKey, now.getTime())) {
				const res: ChannelSendResult = {
					ok: true,
					channelId: entry.config.id,
					kind: entry.config.kind,
					suppressed: "dedup",
				};
				this.#recordDelivery(entry, "human_request", res, now, {
					botId: payload.botId,
					groupId: payload.groupId,
					summary: payload.title,
				});
				tasks.push(Promise.resolve(res));
				continue;
			}
			if (!bypassQuietHours && isWithinQuietHours(entry.config.quietHours, now)) {
				const res: ChannelSendResult = {
					ok: true,
					channelId: entry.config.id,
					kind: entry.config.kind,
					suppressed: "quiet_hours",
				};
				this.#recordDelivery(entry, "human_request", res, now, {
					botId: payload.botId,
					groupId: payload.groupId,
					summary: payload.title,
				});
				tasks.push(Promise.resolve(res));
				continue;
			}

			const adapter = entry.adapter as SignalAwareChannelAdapter;
			tasks.push(
				this.#safeSendWithTimeout(
					signal =>
						adapter.sendHumanRequest
							? adapter.sendHumanRequest(payload, normalizedChatId, signal)
							: adapter.sendText(
									`🙋 ${payload.botName}: ${payload.title}\n\n${payload.prompt}${payload.url ? `\n${payload.url}` : ""}`,
									normalizedChatId,
									signal,
								),
					entry,
					now,
				).then(res => {
					if (res.ok) {
						this.#markSent(dedupKey, now.getTime());
					}
					this.#recordDelivery(entry, "human_request", res, now, {
						botId: payload.botId,
						groupId: payload.groupId,
						summary: payload.title,
					});
					return res;
				}),
			);
		}
		return this.#collectSettledResults(tasks);
	}

	async dispatchText(
		text: string,
		options?: { channelId?: string; chatId?: string; botId?: string; groupId?: string },
	): Promise<ChannelSendResult[]> {
		const now = this.#now();
		const tasks: Array<Promise<ChannelSendResult>> = [];
		const summary = redactBotSecrets(text.trim()).slice(0, 120) || undefined;
		for (const entry of this.#entries.values()) {
			if (options?.channelId && entry.config.id !== options.channelId) continue;
			if (!entry.config.enabled || !entry.adapter) continue;
			if (
				!matchesChannelRouting(entry.config, {
					eventType: "text",
					botId: options?.botId,
					groupId: options?.groupId,
				})
			) {
				continue;
			}
			const adapter = entry.adapter as SignalAwareChannelAdapter;
			tasks.push(
				this.#safeSendWithTimeout(signal => adapter.sendText(text, options?.chatId, signal), entry, now).then(
					res => {
						this.#recordDelivery(entry, "text", res, now, {
							botId: options?.botId,
							groupId: options?.groupId,
							summary,
						});
						return res;
					},
				),
			);
		}
		return this.#collectSettledResults(tasks);
	}

	async testChannel(config: ChannelConfig): Promise<ChannelTestResult> {
		const adapter = this.#adapterFactory(config, {}, this.#fetchImpl, this.#now, {
			...(this.#webSocketFactory ? { webSocketFactory: this.#webSocketFactory } : {}),
		});
		try {
			return await adapter.testConnection();
		} catch (err) {
			return {
				ok: false,
				message: redactBotSecrets(err instanceof Error ? err.message : String(err)),
			};
		}
	}

	status(): ChannelStatusSnapshot[] {
		const now = this.#now();
		const out: ChannelStatusSnapshot[] = [];
		for (const entry of this.#entries.values()) {
			const rawLastError = entry.adapter?.lastError ?? entry.lastError;
			const lastError = rawLastError ? redactBotSecrets(rawLastError) : undefined;
			out.push({
				id: entry.config.id,
				name: entry.config.name,
				kind: entry.config.kind,
				enabled: entry.config.enabled,
				running: entry.running,
				inQuietHours: isWithinQuietHours(entry.config.quietHours, now),
				queuedBriefings: entry.queuedBriefings.length,
				queuedApprovals: entry.queuedApprovals.length,
				...(lastError ? { lastError } : {}),
				...(entry.lastSentAt ? { lastSentAt: entry.lastSentAt } : {}),
				deliveryHistory: [...entry.deliveryHistory],
			});
		}
		return out;
	}

	#recordDelivery(
		entry: ManagedChannelEntry,
		kind: ChannelEventType,
		res: ChannelSendResult,
		now: Date,
		meta?: { botId?: string; groupId?: string; summary?: string },
	): void {
		const liveEntry = this.#entries.get(entry.config.id) ?? entry;
		const scrubbedError = res.error ? redactBotSecrets(res.error) : undefined;
		const scrubbedSummary = meta?.summary ? redactBotSecrets(meta.summary).slice(0, 140) : undefined;
		liveEntry.deliveryHistory.push({
			id: randomUUID(),
			ts: now.getTime(),
			kind,
			ok: res.ok,
			...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
			...(scrubbedError ? { error: scrubbedError } : {}),
			...(res.suppressed ? { suppressed: res.suppressed } : {}),
			...(meta?.botId ? { botId: meta.botId } : {}),
			...(meta?.groupId ? { groupId: meta.groupId } : {}),
			...(scrubbedSummary ? { summary: scrubbedSummary } : {}),
		});
		if (liveEntry.deliveryHistory.length > MAX_DELIVERY_HISTORY) {
			liveEntry.deliveryHistory.splice(0, liveEntry.deliveryHistory.length - MAX_DELIVERY_HISTORY);
		}
	}

	dispose(): Promise<void> {
		this.#disposed = true;
		const run = async (): Promise<void> => {
			await this.#saveChain;
			const entries = [...this.#entries.values()];
			this.#entries.clear();
			this.#dedupTimestamps.clear();
			for (const entry of entries) {
				await this.#stopEntry(entry);
			}
		};
		const next = this.#lifecycleChain.then(run, run);
		this.#lifecycleChain = next.catch(() => undefined);
		return next;
	}

	async #startEntry(entry: ManagedChannelEntry): Promise<void> {
		try {
			const hooks: ChannelAdapterRuntimeHooks = {
				...(this.#telegramOffsets.has(entry.config.id)
					? { initialOffset: this.#telegramOffsets.get(entry.config.id) }
					: {}),
				onOffsetChange: offset => {
					this.#telegramOffsets.set(entry.config.id, offset);
					return this.#persistState();
				},
				...(this.#webSocketFactory ? { webSocketFactory: this.#webSocketFactory } : {}),
			};
			const adapter = this.#adapterFactory(entry.config, this.#callbacks, this.#fetchImpl, this.#now, hooks);
			entry.adapter = adapter;
			await adapter.start();
			entry.running = true;
			entry.lastError = undefined;
		} catch (err) {
			entry.running = false;
			entry.lastError = err instanceof Error ? err.message : String(err);
		}
	}

	async #stopEntry(entry: ManagedChannelEntry): Promise<void> {
		const adapter = entry.adapter;
		entry.adapter = null;
		entry.running = false;
		if (!adapter) return;
		try {
			await adapter.stop();
		} catch (err) {
			entry.lastError = err instanceof Error ? err.message : String(err);
		}
	}

	#safeSendWithTimeout(
		fn: (signal: AbortSignal) => Promise<ChannelSendResult>,
		entry: ManagedChannelEntry,
		now: Date,
	): Promise<ChannelSendResult> {
		const deferred = Promise.withResolvers<ChannelSendResult>();
		const abortController = new AbortController();
		const timer = setTimeout(() => {
			const error = `Channel delivery timed out after ${this.#sendTimeoutMs}ms`;
			abortController.abort(new Error(error));
			entry.lastError = error;
			deferred.resolve({
				ok: false,
				channelId: entry.config.id,
				kind: entry.config.kind,
				error,
			});
		}, this.#sendTimeoutMs);
		timer.unref?.();

		let pending: Promise<ChannelSendResult>;
		try {
			pending = fn(abortController.signal);
		} catch (err) {
			clearTimeout(timer);
			const error = err instanceof Error ? err.message : String(err);
			entry.lastError = error;
			deferred.resolve({
				ok: false,
				channelId: entry.config.id,
				kind: entry.config.kind,
				error,
			});
			return deferred.promise;
		}

		pending.then(
			res => {
				clearTimeout(timer);
				if (res.ok) {
					entry.lastSentAt = now.toISOString();
					entry.lastError = undefined;
				} else if (res.error) {
					entry.lastError = res.error;
				}
				deferred.resolve(res);
			},
			err => {
				clearTimeout(timer);
				const error = err instanceof Error ? err.message : String(err);
				entry.lastError = error;
				deferred.resolve({
					ok: false,
					channelId: entry.config.id,
					kind: entry.config.kind,
					error,
				});
			},
		);

		return deferred.promise;
	}

	async #collectSettledResults(tasks: Array<Promise<ChannelSendResult>>): Promise<ChannelSendResult[]> {
		const settled = await Promise.allSettled(tasks);
		const results: ChannelSendResult[] = [];
		for (const outcome of settled) {
			if (outcome.status === "fulfilled") {
				results.push(outcome.value);
			}
		}
		return results;
	}

	#isDuplicate(key: string, nowMs: number): boolean {
		if (this.#dedupWindowMs <= 0) return false;
		const seenAt = this.#dedupTimestamps.get(key);
		if (seenAt === undefined) return false;
		return nowMs - seenAt < this.#dedupWindowMs;
	}

	#markSent(key: string, nowMs: number): void {
		if (this.#dedupWindowMs <= 0) return;
		this.#dedupTimestamps.set(key, nowMs);
	}

	#pruneDedup(nowMs: number): void {
		if (this.#dedupWindowMs <= 0) {
			this.#dedupTimestamps.clear();
			return;
		}
		for (const [key, ts] of this.#dedupTimestamps.entries()) {
			if (nowMs - ts >= this.#dedupWindowMs) {
				this.#dedupTimestamps.delete(key);
			}
		}
	}
}
