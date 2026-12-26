import { createStore } from "zustand/vanilla";
import type { AgentMessage, AgentSessionEvent, MessagesPage } from "../../shared/rpc-types";
import { isStrippedCopyOf, messageIdentity, sameMessageContent } from "../lib/message-identity";
import { isRenderableMessageText } from "../lib/messages";
import { reportedReasoningTokens } from "../lib/thinking";
import { createScopedStoreHook } from "./session-runtime-context";

/**
 * Session-tab snapshot of committed history plus the active run overlay. The
 * accumulated strings are sufficient
 * to resume after a tab switch; keeping a second chunk-array copy only made
 * every snapshot and every join progressively more expensive.
 */
export interface MessagesSnapshot {
	messages: AgentMessage[];
	liveMessages: AgentMessage[];
	lastAppended: AgentMessage[];
	streamingMessage: AgentMessage | null;
	streamingText: string;
	streamingTextNeedsSeparator?: boolean;
	streamingThinking: string;
	streamingThinkingNeedsSeparator?: boolean;
	streamingThinkingBlockStart?: number | null;
	streamingThinkingStartedAt: number | null;
	streamingThinkingCompletedMs: number;
	streamingThinkingDurationMs: number | null;
	streamingThinkingActive: boolean;
	streamingThinkingTitles?: boolean;
	streamingReasoningTokens?: number;
	totalMessages: number;
	nextCursor: string | undefined;
	isLoadingPage: boolean;
	needsTranscriptSync?: boolean;
	transcriptHydrated?: boolean;
}

export interface MessagesStore {
	messages: AgentMessage[];
	/** Uncommitted local echo and message_end deliveries for the active run. */
	liveMessages: AgentMessage[];
	/**
	 * Messages appended by the most recent applyEvents/appendMessage call —
	 * the voice auto-speak watcher's clean signal: hydration/pagination
	 * replaces `messages` wholesale without touching this field, so watchers
	 * only ever see genuinely new finalized messages (never history).
	 */
	lastAppended: AgentMessage[];
	streamingMessage: AgentMessage | null;
	streamingText: string;
	/** True right after a narration thinking block was promoted into `streamingText`, so a subsequent `text_delta` starts a new paragraph. */
	streamingTextNeedsSeparator: boolean;
	streamingThinking: string;
	/** True right after a thinking block finished so the next thinking block starts a new paragraph. */
	streamingThinkingNeedsSeparator: boolean;
	/** Start offset inside `streamingThinking` of the open thinking block (for narration lift on `thinking_end`). */
	streamingThinkingBlockStart: number | null;
	streamingThinkingStartedAt: number | null;
	streamingThinkingCompletedMs: number;
	streamingThinkingDurationMs: number | null;
	streamingThinkingActive: boolean;
	/** True when the live thinking stream carries newline-delimited titles (`thinkingTitles` setting). */
	streamingThinkingTitles: boolean;
	/** Incremental provider-reported reasoning tokens, kept separate so `streamingMessage` stays referentially stable. */
	streamingReasoningTokens: number | undefined;
	totalMessages: number;
	nextCursor: string | undefined;
	isLoadingPage: boolean;
	/**
	 * A settled run left delivered rows its agent_end did not commit (a retried
	 * or continued run reports only its own messages). They were kept in
	 * `messages` without entry ids; the next transcript fetch replaces them.
	 */
	needsTranscriptSync: boolean;
	/**
	 * True once the current session has completed at least one transcript
	 * hydration (or received messages directly), so ChatStream does not flash
	 * the empty landing page between sidecar `"ready"` and transcript arrival (#139).
	 */
	transcriptHydrated: boolean;
	/**
	 * True while a fast-tail partial page is painted on screen and earlier
	 * history pages are still backfilling backward.
	 */
	transcriptBackfilling: boolean;
	markTranscriptHydrated: () => void;
	setTranscriptHydrated: (hydrated: boolean) => void;
	setTranscriptBackfilling: (backfilling: boolean) => void;
	applyEvents: (events: AgentSessionEvent[]) => void;
	loadPage: (page: MessagesPage) => void;
	appendMessage: (message: AgentMessage) => void;
	removeMessage: (message: AgentMessage) => void;
	appendLiveMessage: (message: AgentMessage) => void;
	removeLiveMessage: (message: AgentMessage) => void;
	/** Clear partial assistant stream buffers without touching committed or live rows. */
	clearStreaming: () => void;
	/** Drop delivered live rows after an idle transcript hydrate; keep unsent local echo. */
	clearDeliveredLiveMessages: () => void;
	/**
	 * Apply a fetched committed transcript. In-flight stable rows are merged by
	 * mergeFetchedTranscript before this replacement.
	 */
	reconcileFetched: (fetched: AgentMessage[], options?: { backfilling?: boolean }) => void;
	/** Capture the full stream state (fields + buffers) for a session-tab switch. */
	snapshot: () => MessagesSnapshot;
	/** Restore a captured snapshot; null resets to the empty initial state. */
	restoreSnapshot: (snapshot: MessagesSnapshot | null) => void;
	reset: () => void;
}

const initialState = {
	messages: [] as AgentMessage[],
	liveMessages: [] as AgentMessage[],
	lastAppended: [] as AgentMessage[],
	streamingMessage: null as AgentMessage | null,
	streamingText: "",
	streamingTextNeedsSeparator: false,
	streamingThinking: "",
	streamingThinkingNeedsSeparator: false,
	streamingThinkingBlockStart: null as number | null,
	streamingThinkingStartedAt: null as number | null,
	streamingThinkingCompletedMs: 0,
	streamingThinkingDurationMs: null as number | null,
	streamingThinkingActive: false,
	streamingThinkingTitles: false,
	streamingReasoningTokens: undefined as number | undefined,
	totalMessages: 0,
	nextCursor: undefined as string | undefined,
	isLoadingPage: false,
	needsTranscriptSync: false,
	transcriptHydrated: false,
	transcriptBackfilling: false,
};

function isOptimisticUser(message: AgentMessage): boolean {
	return message.role === "user" && message.optimistic === true;
}

function normalizePromptText(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

function extractMessageText(content: AgentMessage["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map(part => part.text)
		.join("\n");
}

function flattenRichTextParts(value: unknown, options?: { secretToken?: string }): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	const out: string[] = [];
	for (const part of value) {
		if (typeof part === "string") {
			out.push(part);
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		switch (record.type) {
			case "skill":
				if (typeof record.name === "string") out.push(`/skill:${record.name}`);
				break;
			case "paste":
				if (record.content !== undefined) out.push(flattenRichTextParts(record.content, options));
				break;
			case "md":
				if (typeof record.data === "string") out.push(record.data);
				break;
			case "mention":
				if (typeof record.url === "string") out.push(record.url);
				break;
			case "model":
				if (typeof record.selector === "string") out.push(record.selector);
				break;
			case "secret":
				if (options?.secretToken !== undefined) out.push(options.secretToken);
				break;
			default:
				if (typeof record.text === "string") out.push(record.text);
				break;
		}
	}
	return out.join("");
}

function hasSecretRichTextPart(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	for (const part of value) {
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (record.type === "secret") return true;
		if (record.type === "paste" && hasSecretRichTextPart(record.content)) return true;
	}
	return false;
}

function skillPromptDetails(message: AgentMessage): Record<string, unknown> | null {
	if (message.role !== "custom" || message.customType !== "skill-prompt") return null;
	if (message.attribution === "agent") return null;
	return message.details && typeof message.details === "object" && !Array.isArray(message.details)
		? (message.details as Record<string, unknown>)
		: null;
}

function isUserAttributedSkillPrompt(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === "skill-prompt" && message.attribution !== "agent";
}

function stripSkillToken(text: string, skillName: string): string | null {
	const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`(?:^|\\s)(?:/skill:|skill://)${escaped}(?=\\s|$)`);
	if (!re.test(text)) return null;
	return normalizePromptText(text.replace(re, " "));
}

/** True when `optText` matches a masked richText draft whose `{ type: "secret" }` atoms act as wildcards. */
function matchesMaskedSkillRichText(optText: string, richText: unknown, skillName: string): boolean {
	if (!hasSecretRichTextPart(richText)) return false;
	if (stripSkillToken(optText, skillName) === null) return false;
	const sentinel = "\u0000SECRET\u0000";
	const rawPattern = normalizePromptText(flattenRichTextParts(richText, { secretToken: sentinel }));
	if (!rawPattern) return false;
	const pieces = rawPattern.split(sentinel).map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return new RegExp(`^${pieces.join("[\\s\\S]+?")}$`).test(optText);
}

/** True when a canonical user-invoked `skill-prompt` corresponds to an optimistic `user` echo (#131). */
function optimisticMatchesSkillPrompt(optimistic: AgentMessage, candidate: AgentMessage): boolean {
	if (!isOptimisticUser(optimistic) || !isUserAttributedSkillPrompt(candidate)) return false;
	const details = skillPromptDetails(candidate);
	if (!details || details.steering === true) return false;
	const optText = normalizePromptText(extractMessageText(optimistic.content));
	if (typeof details.prompt === "string" && normalizePromptText(details.prompt) === optText) return true;
	const richText = normalizePromptText(flattenRichTextParts(details.richText));
	if (richText && richText === optText) return true;
	const name = typeof details.name === "string" ? details.name.trim() : "";
	if (!name) return false;
	if (matchesMaskedSkillRichText(optText, details.richText, name)) return true;
	const stripped = stripSkillToken(optText, name);
	if (stripped === null) return false;
	const args = typeof details.args === "string" ? normalizePromptText(details.args) : "";
	return stripped === args;
}

/** Matches Core's `SKILL_TOKEN_RE` (`/skill:<name>` or `/skill:<ns>/<name>`, never `skill://` URLs). */
const SKILL_TOKEN_HINT_RE = /(?:^|\s)\/skill:[^\s/]+(?:\/[^\s/]+)?(?=\s|$)/;

/**
 * Find the undelivered optimistic user echo retired by `incoming`. Matches by
 * content first (and by skill invocation metadata for `skill-prompt` rows) so
 * an unrelated earlier optimistic row is never blindly overwritten (#131).
 */
function findMatchingOptimisticIndex(entries: readonly AgentMessage[], incoming: AgentMessage): number {
	const candidates: number[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry && isOptimisticUser(entry) && !entry.optimisticDelivered) candidates.push(i);
	}
	if (candidates.length === 0) return -1;

	if (isUserAttributedSkillPrompt(incoming)) {
		const details = skillPromptDetails(incoming);
		if (details?.steering === true) return -1;
		for (const index of candidates) {
			const entry = entries[index];
			if (entry && optimisticMatchesSkillPrompt(entry, incoming)) return index;
		}
		return -1;
	}

	if (incoming.role === "user" && !incoming.steering) {
		for (const index of candidates) {
			const entry = entries[index];
			if (entry && sameMessageContent(entry, incoming)) return index;
		}
		const incomingNorm = normalizePromptText(extractMessageText(incoming.content));
		if (incomingNorm) {
			for (const index of candidates) {
				const entry = entries[index];
				if (entry && normalizePromptText(extractMessageText(entry.content)) === incomingNorm) return index;
			}
		}
		// Fallback for transformed prompts (e.g. expanded mentions): retire the
		// first non-skill optimistic echo, never stealing an unmatched skill echo.
		for (const index of candidates) {
			const entry = entries[index];
			if (entry && !SKILL_TOKEN_HINT_RE.test(extractMessageText(entry.content))) return index;
		}
	}

	return -1;
}

/**
 * A transcript fetch answered after the run persisted this message but before
 * its batched message_end arrived: the committed row already shows it.
 */
function alreadyCommitted(message: AgentMessage, committed: AgentMessage[]): boolean {
	const identity = messageIdentity(message);
	if (identity === undefined) return false;
	return committed.some(
		entry => entry.entryId !== undefined && messageIdentity(entry) === identity && sameMessageContent(message, entry),
	);
}

/**
 * A transcript read while a reply's tools run returns that reply without its
 * tool calls. Put the delivered reply back in its place under the committed
 * entry id, so the row keeps its tool rows and matches the live delivery.
 */
function restoreStrippedReplies(committed: AgentMessage[], delivered: readonly AgentMessage[]): AgentMessage[] {
	let next = committed;
	for (const message of delivered) {
		const index = next.findIndex(entry => entry.entryId !== undefined && isStrippedCopyOf(entry, message));
		const entry = next[index];
		if (!entry) continue;
		if (next === committed) next = [...committed];
		next[index] = { ...message, entryId: entry.entryId };
	}
	return next;
}

function appendLiveMessages(
	messages: AgentMessage[],
	delivered: AgentMessage[],
	committed: AgentMessage[],
): AgentMessage[] {
	let next = messages;
	for (const message of delivered) {
		const shown = alreadyCommitted(message, committed);
		const optimisticIndex = findMatchingOptimisticIndex(next, message);
		if (optimisticIndex >= 0) {
			const optimistic = next[optimisticIndex];
			next = [...next];
			// The delivery still retires its echo, even when it adds no row of its own.
			if (shown) next.splice(optimisticIndex, 1);
			else if (message.role === "user") {
				next[optimisticIndex] = {
					...message,
					optimistic: true,
					optimisticDelivered: true,
					optimisticAfterEntryId: optimistic?.optimisticAfterEntryId,
				};
			} else {
				// Canonical custom prompt (e.g. `skill-prompt`) replaces the optimistic user bubble in place.
				next[optimisticIndex] = message;
			}
			continue;
		}
		if (!shown) next = [...next, message];
	}
	return next;
}

/** Match the delivered prompt after its anchor, without consuming an unrelated queued prompt. */
function optimisticUserWasCommitted(message: AgentMessage, fetched: AgentMessage[]): boolean {
	if (!isOptimisticUser(message) || message.optimisticAfterEntryId === undefined) return false;
	const anchorIndex =
		message.optimisticAfterEntryId === null
			? -1
			: fetched.findIndex(entry => entry.entryId === message.optimisticAfterEntryId);
	if (message.optimisticAfterEntryId !== null && anchorIndex < 0) return false;
	return fetched
		.slice(anchorIndex + 1)
		.some(
			entry =>
				entry.entryId !== undefined &&
				(sameMessageContent(message, entry) || optimisticMatchesSkillPrompt(message, entry)),
		);
}

/** A delivered live row as a plain transcript row: the local-echo markers only mean something in `liveMessages`. */
function settledLiveRow(message: AgentMessage): AgentMessage {
	if (!isOptimisticUser(message)) return message;
	const {
		optimistic: _optimistic,
		optimisticDelivered: _delivered,
		optimisticAfterEntryId: _anchor,
		...row
	} = message;
	return row;
}

/**
 * Delivered live rows the run's commit does not cover. An auto-retry or other
 * continuation runs a fresh agent loop, and the deferred agent_end carries only
 * that last loop's messages — never the prompt that started the saga.
 */
function uncommittedLiveRows(liveMessages: AgentMessage[], committed: AgentMessage[]): AgentMessage[] {
	const pending = committed.filter(message => message.entryId);
	return liveMessages.filter(message => {
		if (isOptimisticUser(message) && !message.optimisticDelivered) return false;
		const identity = messageIdentity(message);
		const index = pending.findIndex(
			entry => messageIdentity(entry) === identity && sameMessageContent(message, entry),
		);
		if (index < 0) return true;
		pending.splice(index, 1);
		return false;
	});
}

function upsertCommittedMessages(current: AgentMessage[], committed: AgentMessage[]): AgentMessage[] {
	const persisted = committed.filter(message => message.entryId);
	if (persisted.length === 0) return current;
	const indexByEntryId = new Map<string, number>();
	current.forEach((message, index) => {
		if (message.entryId) indexByEntryId.set(message.entryId, index);
	});
	const next = [...current];
	for (const message of persisted) {
		if (!message.entryId) continue;
		const index = indexByEntryId.get(message.entryId);
		if (index === undefined) {
			indexByEntryId.set(message.entryId, next.length);
			next.push(message);
		} else {
			next[index] = message;
		}
	}
	return next;
}

/** A row the persisted transcript will never carry, so a fetch must not replace it. */
function isLocalOnly(message: AgentMessage): boolean {
	return message.localOnly === true;
}

/** Put local-only rows back after the committed row they followed, in creation order. */
function reinsertLocalRows(merged: AgentMessage[], locals: AgentMessage[]): AgentMessage[] {
	if (locals.length === 0) return merged;
	let next = merged;
	for (const row of locals) {
		const anchor = row.localAfterEntryId;
		const index = anchor == null ? -1 : next.findIndex(entry => entry.entryId === anchor);
		let at = anchor != null && index < 0 ? next.length : index + 1;
		while (at < next.length && isLocalOnly(next[at])) at++;
		if (next === merged) next = [...merged];
		next.splice(at, 0, row);
	}
	return next;
}

/** Preserve committed rows and never-persisted local rows appended around a transcript request. */
export function mergeFetchedTranscript(
	fetched: AgentMessage[],
	before: AgentMessage[],
	current: AgentMessage[],
): AgentMessage[] {
	const prefixIntact =
		current.length >= before.length &&
		before.every((message, index) => {
			const currentMessage = current[index];
			if (!currentMessage) return false;
			return message.entryId || currentMessage.entryId
				? message.entryId !== undefined && message.entryId === currentMessage.entryId
				: message === currentMessage;
		});
	if (!prefixIntact) return reinsertLocalRows(fetched, current.filter(isLocalOnly));
	const fetchedIds = new Set(fetched.flatMap(message => (message.entryId ? [message.entryId] : [])));
	const tail = current
		.slice(before.length)
		.filter(message => (message.entryId && !fetchedIds.has(message.entryId)) || isLocalOnly(message));
	const merged = tail.length === 0 ? fetched : [...fetched, ...tail];
	return reinsertLocalRows(merged, current.slice(0, before.length).filter(isLocalOnly));
}

export const createMessagesStore = () => {
	// Per-store-instance guards for streaming thinking block boundaries and duplicate thinking_end frames.
	let streamingThinkingContentStart: number | null = null;
	let lastClosedThinkingIndex: number | null = null;

	return createStore<MessagesStore>()((set, get) => ({
		...initialState,
		applyEvents: events => {
			const state = get();
			let {
				messages,
				liveMessages,
				streamingMessage,
				streamingText,
				streamingTextNeedsSeparator,
				streamingThinking,
				streamingThinkingNeedsSeparator,
				streamingThinkingBlockStart,
				streamingThinkingStartedAt,
				streamingThinkingCompletedMs,
				streamingThinkingDurationMs,
				streamingThinkingActive,
				streamingThinkingTitles,
				streamingReasoningTokens,
				needsTranscriptSync,
			} = state;
			for (const event of events) {
				switch (event.type) {
					case "message_start":
						// Only assistant messages stream. Other deliveries are atomic.
						if (event.message.role !== "assistant") break;
						streamingMessage = event.message;
						streamingText = "";
						streamingTextNeedsSeparator = false;
						streamingThinking = "";
						streamingThinkingNeedsSeparator = false;
						streamingThinkingBlockStart = null;
						streamingThinkingContentStart = null;
						lastClosedThinkingIndex = null;
						streamingThinkingStartedAt = null;
						streamingThinkingCompletedMs = 0;
						streamingThinkingDurationMs = null;
						streamingThinkingActive = false;
						streamingThinkingTitles = false;
						streamingReasoningTokens = reportedReasoningTokens(event.message.usage);
						break;
					case "message_update": {
						const update = event.assistantMessageEvent;
						const usage = update.partial?.usage ?? ("usage" in event.message ? event.message.usage : undefined);
						const reported = reportedReasoningTokens(usage);
						if (streamingMessage && reported !== undefined && reported !== streamingReasoningTokens) {
							streamingReasoningTokens = reported;
						}
						if (update.type === "text_delta") {
							if (update.delta.length > 0 && streamingThinkingActive) {
								streamingThinkingActive = false;
								streamingThinkingStartedAt = null;
								streamingThinkingBlockStart = null;
								streamingThinkingContentStart = null;
								streamingThinkingNeedsSeparator = streamingThinking.length > 0;
							}
							if (streamingTextNeedsSeparator && streamingText.length > 0 && update.delta.length > 0) {
								streamingText += "\n\n";
								streamingTextNeedsSeparator = false;
							}
							streamingText += update.delta;
						} else if (update.type === "thinking_start") {
							if (!streamingThinkingActive) {
								streamingThinkingActive = true;
								streamingThinkingStartedAt = Date.now();
							}
							const partialBlock = Array.isArray(update.partial?.content)
								? update.partial.content[update.contentIndex]
								: undefined;
							if (
								update.block?.titles === true ||
								(partialBlock?.type === "thinking" && partialBlock.titles === true)
							) {
								streamingThinkingTitles = true;
							}
							streamingThinkingBlockStart = streamingThinking.length;
							streamingThinkingContentStart = streamingThinking.length;
							if (lastClosedThinkingIndex === update.contentIndex) lastClosedThinkingIndex = null;
						} else if (update.type === "thinking_delta") {
							const partialBlock = Array.isArray(update.partial?.content)
								? update.partial.content[update.contentIndex]
								: undefined;
							if (partialBlock?.type === "thinking" && partialBlock.titles === true) {
								streamingThinkingTitles = true;
							}
							if (!streamingThinkingActive) {
								streamingThinkingActive = true;
								streamingThinkingStartedAt = Date.now();
								streamingThinkingBlockStart = streamingThinking.length;
								streamingThinkingContentStart = streamingThinking.length;
							} else if (streamingThinkingStartedAt === null) {
								streamingThinkingStartedAt = Date.now();
							}
							if (streamingThinkingBlockStart === null) {
								streamingThinkingBlockStart = streamingThinking.length;
								streamingThinkingContentStart = streamingThinking.length;
							}
							if (streamingThinkingNeedsSeparator && streamingThinking.length > 0 && update.delta.length > 0) {
								streamingThinking += "\n\n";
								streamingThinkingContentStart = streamingThinking.length;
								streamingThinkingNeedsSeparator = false;
							}
							streamingThinking += update.delta;
						} else if (update.type === "thinking_end") {
							if (streamingThinkingBlockStart === null && lastClosedThinkingIndex === update.contentIndex) {
								break;
							}
							lastClosedThinkingIndex = update.contentIndex;
							const partialBlock = Array.isArray(update.partial?.content)
								? update.partial.content[update.contentIndex]
								: undefined;
							const isNarration =
								update.block?.narration === true ||
								(partialBlock?.type === "thinking" && partialBlock.narration === true);
							if (isNarration) {
								const blockStart = streamingThinkingBlockStart ?? streamingThinking.length;
								const contentStart = streamingThinkingContentStart ?? blockStart;
								const priorThinking = streamingThinking.slice(0, blockStart);
								const streamedSlice = streamingThinking.slice(contentStart);
								const narrationText =
									typeof update.content === "string"
										? update.content
										: partialBlock?.type === "thinking" && typeof partialBlock.thinking === "string"
											? partialBlock.thinking
											: streamedSlice;
								streamingThinking = priorThinking;
								streamingThinkingNeedsSeparator = priorThinking.length > 0;
								if (isRenderableMessageText(narrationText)) {
									streamingText =
										streamingText.length > 0 ? `${streamingText}\n\n${narrationText}` : narrationText;
									streamingTextNeedsSeparator = true;
								}
								streamingThinkingStartedAt = null;
								streamingThinkingActive = false;
								streamingThinkingBlockStart = null;
								streamingThinkingContentStart = null;
							} else {
								const partialDuration = partialBlock?.type === "thinking" ? partialBlock.duration : undefined;
								const blockDuration = update.block?.duration ?? partialDuration;
								const elapsed =
									typeof blockDuration === "number" && Number.isFinite(blockDuration) && blockDuration >= 0
										? blockDuration
										: streamingThinkingStartedAt !== null
											? Math.max(0, Date.now() - streamingThinkingStartedAt)
											: 0;
								streamingThinkingCompletedMs += elapsed;
								streamingThinkingDurationMs = streamingThinkingCompletedMs;
								streamingThinkingNeedsSeparator = streamingThinking.length > 0;
								streamingThinkingStartedAt = null;
								streamingThinkingActive = false;
								streamingThinkingBlockStart = null;
								streamingThinkingContentStart = null;
							}
						}
						break;
					}
					case "message_end":
						// A transcript read that overtook this delivery may hold the reply without its tool calls.
						if (event.message.role === "assistant") messages = restoreStrippedReplies(messages, [event.message]);
						liveMessages = appendLiveMessages(liveMessages, [event.message], messages);
						if (event.message.role === "assistant") {
							streamingMessage = null;
							streamingText = "";
							streamingTextNeedsSeparator = false;
							streamingThinking = "";
							streamingThinkingNeedsSeparator = false;
							streamingThinkingBlockStart = null;
							streamingThinkingContentStart = null;
							lastClosedThinkingIndex = null;
							streamingThinkingStartedAt = null;
							streamingThinkingCompletedMs = 0;
							streamingThinkingDurationMs = null;
							streamingThinkingActive = false;
							streamingThinkingTitles = false;
							streamingReasoningTokens = undefined;
						}
						break;
					case "agent_end":
						if (event.messages) {
							const committed = event.messages.some(message => message.entryId);
							// Keep what the commit missed in wire order, ahead of the rows it adds.
							const uncommitted = committed
								? uncommittedLiveRows(liveMessages, event.messages).map(settledLiveRow)
								: [];
							if (uncommitted.length > 0) needsTranscriptSync = true;
							messages = upsertCommittedMessages(
								uncommitted.length > 0 ? [...messages, ...uncommitted] : messages,
								event.messages,
							);
							if (committed) {
								// A prompt queued locally after this run ended is not part of its commit.
								liveMessages = liveMessages.filter(
									message =>
										isOptimisticUser(message) &&
										!message.optimisticDelivered &&
										!optimisticUserWasCommitted(message, messages),
								);
							}
						}
						streamingMessage = null;
						streamingText = "";
						streamingTextNeedsSeparator = false;
						streamingThinking = "";
						streamingThinkingNeedsSeparator = false;
						streamingThinkingBlockStart = null;
						streamingThinkingContentStart = null;
						lastClosedThinkingIndex = null;
						streamingThinkingStartedAt = null;
						streamingThinkingCompletedMs = 0;
						streamingThinkingDurationMs = null;
						streamingThinkingActive = false;
						streamingThinkingTitles = false;
						streamingReasoningTokens = undefined;
						break;
				}
			}
			if (
				messages === state.messages &&
				liveMessages === state.liveMessages &&
				streamingMessage === state.streamingMessage &&
				streamingText === state.streamingText &&
				streamingTextNeedsSeparator === state.streamingTextNeedsSeparator &&
				streamingThinking === state.streamingThinking &&
				streamingThinkingNeedsSeparator === state.streamingThinkingNeedsSeparator &&
				streamingThinkingBlockStart === state.streamingThinkingBlockStart &&
				streamingThinkingStartedAt === state.streamingThinkingStartedAt &&
				streamingThinkingCompletedMs === state.streamingThinkingCompletedMs &&
				streamingThinkingDurationMs === state.streamingThinkingDurationMs &&
				streamingThinkingActive === state.streamingThinkingActive &&
				streamingThinkingTitles === state.streamingThinkingTitles &&
				streamingReasoningTokens === state.streamingReasoningTokens &&
				needsTranscriptSync === state.needsTranscriptSync
			)
				return;
			// Preserve wire order above; publish only once per presentation frame.
			const appended = messages.slice(state.messages.length);
			set({
				messages,
				liveMessages,
				streamingMessage,
				streamingText,
				streamingTextNeedsSeparator,
				streamingThinking,
				streamingThinkingNeedsSeparator,
				streamingThinkingBlockStart,
				streamingThinkingStartedAt,
				streamingThinkingCompletedMs,
				streamingThinkingDurationMs,
				streamingThinkingActive,
				streamingThinkingTitles,
				streamingReasoningTokens,
				needsTranscriptSync,
				...(messages !== state.messages ? { totalMessages: messages.length, transcriptHydrated: true } : {}),
				...(liveMessages !== state.liveMessages && liveMessages.length > 0 ? { transcriptHydrated: true } : {}),
				...(appended.length > 0 ? { lastAppended: appended } : {}),
			});
		},
		markTranscriptHydrated: () =>
			set(s =>
				s.transcriptHydrated && !s.transcriptBackfilling
					? s
					: { transcriptHydrated: true, transcriptBackfilling: false },
			),
		setTranscriptHydrated: hydrated =>
			set(s => (s.transcriptHydrated === hydrated ? s : { transcriptHydrated: hydrated })),
		setTranscriptBackfilling: backfilling =>
			set(s => (s.transcriptBackfilling === backfilling ? s : { transcriptBackfilling: backfilling })),
		loadPage: page =>
			set({
				messages: page.messages,
				liveMessages: [],
				lastAppended: [],
				totalMessages: page.totalMessages,
				nextCursor: page.nextCursor,
				isLoadingPage: false,
				needsTranscriptSync: false,
				transcriptHydrated: true,
				transcriptBackfilling: false,
			}),
		appendMessage: message =>
			set(s => ({
				messages: [...s.messages, message],
				lastAppended: [message],
				totalMessages: s.totalMessages + 1,
				transcriptHydrated: true,
			})),
		/** Drop a locally appended placeholder (e.g. the composer's running-eval bubble) by identity. */
		removeMessage: message =>
			set(s => {
				const messages = s.messages.filter(entry => entry !== message);
				const removed = s.messages.length - messages.length;
				if (removed === 0) return s;
				return { messages, totalMessages: Math.max(0, s.totalMessages - removed) };
			}),
		appendLiveMessage: message =>
			set(s => ({ liveMessages: [...s.liveMessages, message], transcriptHydrated: true })),
		removeLiveMessage: message => set(s => ({ liveMessages: s.liveMessages.filter(entry => entry !== message) })),
		clearStreaming: () => {
			streamingThinkingContentStart = null;
			lastClosedThinkingIndex = null;
			set({
				streamingMessage: null,
				streamingText: "",
				streamingTextNeedsSeparator: false,
				streamingThinking: "",
				streamingThinkingNeedsSeparator: false,
				streamingThinkingBlockStart: null,
				streamingThinkingStartedAt: null,
				streamingThinkingCompletedMs: 0,
				streamingThinkingDurationMs: null,
				streamingThinkingActive: false,
				streamingThinkingTitles: false,
				streamingReasoningTokens: undefined,
			});
		},
		clearDeliveredLiveMessages: () =>
			set(s => ({
				liveMessages: s.liveMessages.filter(message => isOptimisticUser(message) && !message.optimisticDelivered),
			})),
		reconcileFetched: (transcript, options) => {
			const state = get();
			const nextBackfilling = options?.backfilling === true;
			const fetched = restoreStrippedReplies(transcript, state.liveMessages);
			const committedByIdentity = new Map<string, AgentMessage[]>();
			for (const message of fetched) {
				const identity = messageIdentity(message);
				if (!message.entryId || !identity) continue;
				const matches = committedByIdentity.get(identity);
				if (matches) matches.push(message);
				else committedByIdentity.set(identity, [message]);
			}
			const liveMessages = state.liveMessages.filter(message => {
				const identity = messageIdentity(message);
				const matches = identity ? committedByIdentity.get(identity) : undefined;
				const index = matches?.findIndex(entry => sameMessageContent(message, entry)) ?? -1;
				if (index >= 0) {
					matches?.splice(index, 1);
					return false;
				}
				return !optimisticUserWasCommitted(message, fetched);
			});
			const messagesUnchanged =
				fetched.length === state.messages.length &&
				fetched.every((message, index) => message === state.messages[index]);
			if (messagesUnchanged && liveMessages.length === state.liveMessages.length && !state.needsTranscriptSync) {
				if (!state.transcriptHydrated || state.transcriptBackfilling !== nextBackfilling) {
					set({ transcriptHydrated: true, transcriptBackfilling: nextBackfilling });
				}
				return;
			}
			set({
				messages: fetched,
				needsTranscriptSync: false,
				transcriptHydrated: true,
				transcriptBackfilling: nextBackfilling,
				liveMessages: liveMessages.length === state.liveMessages.length ? state.liveMessages : liveMessages,
				totalMessages: fetched.length,
			});
		},
		snapshot: () => {
			const state = get();
			return {
				messages: state.messages,
				liveMessages: state.liveMessages,
				lastAppended: state.lastAppended,
				streamingMessage: state.streamingMessage,
				streamingText: state.streamingText,
				streamingTextNeedsSeparator: state.streamingTextNeedsSeparator,
				streamingThinking: state.streamingThinking,
				streamingThinkingNeedsSeparator: state.streamingThinkingNeedsSeparator,
				streamingThinkingBlockStart: state.streamingThinkingBlockStart,
				streamingThinkingStartedAt: state.streamingThinkingStartedAt,
				streamingThinkingCompletedMs: state.streamingThinkingCompletedMs,
				streamingThinkingDurationMs: state.streamingThinkingDurationMs,
				streamingThinkingActive: state.streamingThinkingActive,
				streamingThinkingTitles: state.streamingThinkingTitles,
				streamingReasoningTokens: state.streamingReasoningTokens,
				totalMessages: state.totalMessages,
				nextCursor: state.nextCursor,
				isLoadingPage: state.isLoadingPage,
				needsTranscriptSync: state.needsTranscriptSync,
				transcriptHydrated: state.transcriptHydrated,
			};
		},
		restoreSnapshot: snapshot => {
			streamingThinkingContentStart = null;
			lastClosedThinkingIndex = null;
			if (!snapshot) {
				get().reset();
				return;
			}
			set({
				messages: snapshot.messages,
				liveMessages: snapshot.liveMessages,
				lastAppended: snapshot.lastAppended,
				streamingMessage: snapshot.streamingMessage,
				streamingText: snapshot.streamingText,
				streamingTextNeedsSeparator: snapshot.streamingTextNeedsSeparator ?? false,
				streamingThinking: snapshot.streamingThinking,
				streamingThinkingNeedsSeparator: snapshot.streamingThinkingNeedsSeparator ?? false,
				streamingThinkingBlockStart: snapshot.streamingThinkingBlockStart ?? null,
				streamingThinkingStartedAt: snapshot.streamingThinkingStartedAt ?? null,
				streamingThinkingCompletedMs: snapshot.streamingThinkingCompletedMs ?? 0,
				streamingThinkingDurationMs: snapshot.streamingThinkingDurationMs ?? null,
				streamingThinkingActive: snapshot.streamingThinkingActive ?? false,
				streamingThinkingTitles: snapshot.streamingThinkingTitles ?? false,
				streamingReasoningTokens: snapshot.streamingReasoningTokens,
				totalMessages: snapshot.totalMessages,
				nextCursor: snapshot.nextCursor,
				isLoadingPage: snapshot.isLoadingPage,
				needsTranscriptSync: snapshot.needsTranscriptSync ?? false,
				transcriptHydrated:
					snapshot.transcriptHydrated ?? (snapshot.messages.length > 0 || snapshot.liveMessages.length > 0),
				transcriptBackfilling: false,
			});
		},
		reset: () => {
			streamingThinkingContentStart = null;
			lastClosedThinkingIndex = null;
			set(initialState);
		},
	}));
};

const defaultMessagesStore = createMessagesStore();
export const useMessagesStore = createScopedStoreHook("messages", defaultMessagesStore);
