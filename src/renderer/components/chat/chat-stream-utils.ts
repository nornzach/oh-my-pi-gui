/** ChatStream row construction and timeline marker derivation. */

import type { AgentMessage, MessageContent, RpcQueuedMessage } from "../../../shared/rpc-types";
import { messageIdentity, messageTimestampMs } from "../../lib/message-identity";
import {
	isNarrationThinkingBlock,
	isReasoningThinkingBlock,
	isRenderableMessageText,
	messageText,
	splitReaction,
} from "../../lib/messages";
import type { ReadGroupEntry, ReadGroupUsage } from "../../lib/read-group";
import type { QueueLane } from "../../stores/queue";
import { isTodoTool } from "../../stores/todo";
import { type ToolEntry, toolEntryKey } from "../../stores/tools";
import type { TranscriptDetail } from "../../stores/ui";
import { isCompletionMessage, launchCompletionFailureCount } from "./completion-events";

interface ProcessMeta {
	lastTool?: Extract<MessageContent, { type: "toolCall" }>;
	stepCount: number;
	failedEvents: number;
	toolCallIds: string[];
	toolNames: string[];
}

type TimelineState = "done" | "running" | "error" | "launch";

export interface TimelineMarkerSeed {
	state: TimelineState;
	timestamp?: number | string;
	toolIds: string[];
}

export interface ConversationAnchor {
	key: string;
	rowIndex: number;
	preview: string;
	timestamp?: number | string;
	entryId?: string;
	label?: string;
}

const CONVERSATION_PREVIEW_LIMIT = 180;

/** Slack still counted as "the live edge" when deciding whether to follow the tail.
 * A single CSS pixel was brittle: row re-measurement, font loading and fractional
 * scrollTop routinely leave a few pixels under the last row, which read as "the
 * user scrolled away" and stopped all tail following. */
export const LIVE_EDGE_SLACK_PX = 24;

/** True at the live edge, within the tail-following slack. */
export function isTranscriptAtLiveEdge(
	metrics: {
		scrollHeight: number;
		scrollTop: number;
		clientHeight: number;
	},
	slack = LIVE_EDGE_SLACK_PX,
): boolean {
	return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < slack;
}

/** Where the transcript ended when a gesture `distance` pixels long headed for it, or `null` when the gesture
 * falls short of the end. Scrolling is animated, so a reply streaming quickly moves the end on before the gesture
 * lands: the reader has come back once they reach where it was, though the live edge is out of reach by then. */
export function aimedTranscriptEnd(
	metrics: {
		scrollHeight: number;
		scrollTop: number;
		clientHeight: number;
	},
	distance: number,
): number | null {
	const end = metrics.scrollHeight - metrics.clientHeight;
	return metrics.scrollTop + distance >= end - LIVE_EDGE_SLACK_PX ? end : null;
}

/** Direction of the reader's last viewport gesture: `true` toward the tail, `false`
 * away from it, `null` when the movement was not attributed to a gesture at all (a
 * restored view, a scrollbar press, a touch flick). */
export type GestureTowardTail = boolean | null;

/** Re-engaging the tail is a claim about reader intent, so it takes a gesture toward
 * the tail rather than a viewport that merely happens to sit there. A tail-follow
 * write that slips into the same frame as an upward gesture lands at the live edge;
 * re-pinning from that position clears the gesture latch, every later append then
 * follows the tail again, and the view the reader just took is lost for the rest of
 * the run. Unattributed moves stay unpinned — releasing a drag or a flick at the edge
 * is the gesture that re-engages there. */
export function shouldRePinTranscript(gestureTowardTail: GestureTowardTail, atLiveEdge: boolean): boolean {
	return atLiveEdge && gestureTowardTail === true;
}

/**
 * How far from the end of the transcript a live commit can hand over rows, and
 * the largest growth that still reads as one turn. A wider jump is a hydrate or
 * a page of history arriving.
 */
export const ROW_ENTRANCE_TAIL_ROWS = 6;

export interface MountedTranscriptRow {
	index: number;
	key: string;
}

/** Bookkeeping for which rows have already been treated as arriving content. */
export interface RowEntranceState {
	sessionId: string | undefined;
	rowCount: number;
	seen: Set<string>;
}

export interface RowEntrancePass {
	sessionId: string | undefined;
	/**
	 * Whether this commit grew the transcript out of a live run. Hydration and
	 * pagination replace the message list without announcing an arrival, so a
	 * restored view must never cascade.
	 */
	live: boolean;
	rowKeys: readonly string[];
	mounted: readonly MountedTranscriptRow[];
}

export function createRowEntranceState(sessionId: string | undefined, rowKeys: readonly string[]): RowEntranceState {
	return { sessionId, rowCount: rowKeys.length, seen: new Set(rowKeys) };
}

/**
 * Claim the mounted rows whose content just arrived at the tail.
 *
 * Rows are recycled through the viewport, so mounting is not an arrival: an
 * entrance keyed on mount replays on every scroll, which is what made the
 * transcript's entrance motion unusable. A claim therefore needs a live run, a
 * row set that moved by one turn's worth at most, a slot at the end of the
 * transcript, and a key that has never been mounted before.
 */
export function claimRowEntrances(state: RowEntranceState, pass: RowEntrancePass): string[] {
	const { sessionId, live, rowKeys, mounted } = pass;
	if (state.sessionId !== sessionId) {
		// Switching sessions restores a view; none of it is content arriving.
		state.sessionId = sessionId;
		state.rowCount = rowKeys.length;
		state.seen = new Set(rowKeys);
		return [];
	}
	const jumped = Math.abs(rowKeys.length - state.rowCount) > ROW_ENTRANCE_TAIL_ROWS;
	state.rowCount = rowKeys.length;
	const tailFrom = rowKeys.length - 1 - ROW_ENTRANCE_TAIL_ROWS;
	const admitting = live && !jumped;

	const claims: string[] = [];
	for (const row of mounted) {
		if (state.seen.has(row.key)) continue;
		state.seen.add(row.key);
		if (!admitting || row.index < tailFrom) continue;
		claims.push(row.key);
	}
	return claims;
}

/**
 * The row showing the message with this session entry id: its own message row,
 * or the folded process group holding it (which has to open to show it).
 */
export function locateEntryRow(
	rows: readonly Row[],
	entryId: string,
): { index: number; kind: "message" | "process" } | null {
	for (const [index, row] of rows.entries()) {
		if (row.kind === "message" && row.message.entryId === entryId) return { index, kind: "message" };
		if (row.kind === "process" && row.messages.some(message => message.entryId === entryId)) {
			return { index, kind: "process" };
		}
	}
	return null;
}

export type HistoryRow =
	| {
			kind: "message";
			message: AgentMessage;
			reaction?: string;
			repeats?: number;
			intermediate?: boolean;
	  }
	| { kind: "readGroup"; entries: ReadGroupEntry[]; usage?: ReadGroupUsage[] }
	| ({ kind: "process"; messages: AgentMessage[] } & ProcessMeta);

/** What one run changed on disk: distinct files and their line totals. */
export interface TurnChangeSummary {
	files: number;
	/** A call changed more files than it listed, so `files` is a lower bound. */
	more: boolean;
	adds: number;
	removes: number;
}

/**
 * Summarize the file edits a run made since its prompt (`sinceMs`). Failed
 * edits changed nothing and virtual artifacts are not files, so neither
 * counts; a file edited several times counts once, its lines every time.
 * Null when the run changed no file — the transcript then shows no summary.
 */
export function summarizeTurnChanges(
	edits: ReadonlyArray<{
		file: string;
		timestamp: number;
		adds: number;
		removes: number;
		isError: boolean;
		isVirtual: boolean;
		isCapped: boolean;
	}>,
	sinceMs: number,
): TurnChangeSummary | null {
	const files = new Set<string>();
	let more = false;
	let adds = 0;
	let removes = 0;
	for (const edit of edits) {
		if (edit.timestamp < sinceMs || edit.isError || edit.isVirtual) continue;
		files.add(edit.file);
		more ||= edit.isCapped;
		adds += edit.adds;
		removes += edit.removes;
	}
	return files.size > 0 ? { files: files.size, more, adds, removes } : null;
}

/** Virtualized row: finalized history or one of the live streaming rows. */
export type Row =
	| HistoryRow
	| { kind: "streaming"; message: AgentMessage }
	| { kind: "pending" }
	| { kind: "turnChanges"; since: number; summary: TurnChangeSummary }
	| { kind: "expander"; count: number }
	| { kind: "queued"; item: RpcQueuedMessage; lane: QueueLane };
function messageKey(message: AgentMessage): string {
	const identity = messageIdentity(message);
	if (identity) return identity;
	const firstTool = messageContent(message).find(block => block.type === "toolCall");
	if (firstTool?.type === "toolCall") return toolEntryKey(firstTool);
	return `${message.role}-${String(message.timestamp ?? "untimed")}`;
}

function transcriptRowBaseKey(row: Row): string {
	switch (row.kind) {
		case "queued":
			return `queued-${row.item.id}`;
		case "message":
			return `message-${messageKey(row.message)}`;
		case "process":
			// Compact mode may replace one live assistant row with a process row,
			// or split it into process + answer rows. Key the first finalized row
			// by the same assistant identity so the viewport anchor survives both.
			return `message-${messageKey(row.messages[0]!)}`;
		case "readGroup":
			return `read-${row.entries.map(entry => entry.toolKey).join("-")}`;
		case "streaming":
			// message_start and message_end carry the same assistant identity.
			// Reusing it prevents the virtualizer from replacing one huge measured
			// streaming row with a fresh 72px estimate, briefly clamping scrollTop
			// to the end before the finalized row is measured.
			return `message-${messageKey(row.message)}`;
		case "pending":
			return row.kind;
		case "turnChanges":
			return `turn-changes-${row.since}`;
		case "expander":
			return "pre-compaction-expander";
	}
}

export function buildTranscriptRowKeys(rows: readonly Row[]): string[] {
	const occurrences = new Map<string, number>();
	return rows.map(row => {
		const base = transcriptRowBaseKey(row);
		const occurrence = occurrences.get(base) ?? 0;
		occurrences.set(base, occurrence + 1);
		return occurrence === 0 ? base : `${base}-${occurrence}`;
	});
}

/** True for plain user messages and user-invoked `/skill:` custom turns. */
export function isUserTurnMessage(message: AgentMessage): boolean {
	return (
		message.role === "user" ||
		(message.role === "custom" && message.customType === "skill-prompt" && message.attribution === "user")
	);
}

function userTurnPreviewText(message: AgentMessage): string {
	if (message.role === "custom" && message.customType === "skill-prompt") {
		const details =
			message.details && typeof message.details === "object" && !Array.isArray(message.details)
				? (message.details as Record<string, unknown>)
				: null;
		if (typeof details?.prompt === "string" && details.prompt.trim()) return details.prompt;
		const name = typeof details?.name === "string" && details.name.trim() ? details.name.trim() : "skill";
		const args = typeof details?.args === "string" && details.args.trim() ? details.args.trim() : "";
		return args ? `/skill:${name} ${args}` : `/skill:${name}`;
	}
	return messageText(message);
}

/** One stable minimap anchor per user-authored turn (plus any bookmarked assistant message) in the rendered row set. */
export function buildConversationAnchors(
	rows: readonly Row[],
	rowKeys: readonly string[],
	labels?: Readonly<Record<string, string>>,
): ConversationAnchor[] {
	const anchors: ConversationAnchor[] = [];
	for (const [rowIndex, row] of rows.entries()) {
		if (row.kind !== "message") continue;
		const entryId = row.message.entryId;
		const label = entryId && labels ? labels[entryId] : undefined;
		if (!isUserTurnMessage(row.message) && !label) continue;
		anchors.push({
			key: rowKeys[rowIndex] ?? `conversation-${rowIndex}`,
			rowIndex,
			preview: conversationPreview(userTurnPreviewText(row.message)),
			timestamp: row.message.timestamp,
			...(entryId ? { entryId } : {}),
			...(label ? { label } : {}),
		});
	}
	return anchors;
}

function conversationPreview(text: string): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= CONVERSATION_PREVIEW_LIMIT) return normalized;
	return `${normalized.slice(0, CONVERSATION_PREVIEW_LIMIT - 1).trimEnd()}…`;
}

/** Current user turn at or immediately before the first visible transcript row. */
export function findConversationAnchorIndex(anchors: readonly ConversationAnchor[], visibleRowIndex: number): number {
	if (anchors.length === 0) return -1;
	let low = 0;
	let high = anchors.length - 1;
	let match = 0;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		if (anchors[middle]!.rowIndex <= visibleRowIndex) {
			match = middle;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}
	return match;
}

/** Stable finalized-row identities used by the virtualizer and regression tests. */
export function buildHistoryRowKeys(rows: readonly HistoryRow[]): string[] {
	return buildTranscriptRowKeys(rows);
}

function messageContent(message: AgentMessage): MessageContent[] {
	if (Array.isArray(message.content)) return message.content;
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return [];
}

function splitMessageReaction(message: AgentMessage): { message: AgentMessage; reaction?: string } {
	if (message.role !== "assistant") return { message };
	if (typeof message.content === "string") {
		const split = splitReaction(message.content);
		return split.emoji ? { message: { ...message, content: split.body }, reaction: split.emoji } : { message };
	}
	if (!Array.isArray(message.content)) return { message };
	const index = message.content.findIndex(
		block =>
			(block.type === "text" && block.text.length > 0) ||
			(isNarrationThinkingBlock(block) && block.thinking.length > 0),
	);
	const block = message.content[index];
	if (!block) return { message };
	if (block.type === "text") {
		const split = splitReaction(block.text);
		if (!split.emoji) return { message };
		const content = message.content.slice();
		content[index] = { ...block, text: split.body };
		return { message: { ...message, content }, reaction: split.emoji };
	}
	if (isNarrationThinkingBlock(block)) {
		const split = splitReaction(block.thinking);
		if (!split.emoji) return { message };
		const content = message.content.slice();
		content[index] = { ...block, thinking: split.body };
		return { message: { ...message, content }, reaction: split.emoji };
	}
	return { message };
}

function messageToolIds(message: AgentMessage): string[] {
	return messageContent(message)
		.filter(block => block.type === "toolCall")
		.map(block => toolEntryKey(block));
}

/** A real narration/reasoning block starts a new visual execution phase. */
function hasProcessNarration(message: AgentMessage): boolean {
	return messageContent(message).some(block => {
		if (block.type === "text") return isRenderableMessageText(block.text);
		if (block.type === "thinking") return isRenderableMessageText(block.thinking);
		return false;
	});
}

/** A failed reply whose provider error is its whole body (nothing streamed). */
function isBareError(message: AgentMessage): boolean {
	return (
		message.role === "assistant" &&
		Boolean(message.errorMessage) &&
		!hasProcessNarration(message) &&
		!messageContent(message).some(block => block.type === "toolCall" || block.type === "image")
	);
}

const SILENT_ABORT_FLAG = 0x0200_0000;

export function isSilentAbort(message: AgentMessage): boolean {
	return ((message.errorId ?? 0) & SILENT_ABORT_FLAG) !== 0 || message.errorMessage === "__omp.silent_abort__";
}

/**
 * Keep zero-height/non-display messages out of the virtualizer. Estimating an
 * invisible toolResult row at 128px was the remaining source of blank bands
 * between cards; its content already lives in the matching ToolCard.
 */
export function isVisibleTranscriptMessage(message: AgentMessage, hideTodoCalls = false): boolean {
	if (message.role === "toolResult") return false;
	if ((message.role === "custom" || message.role === "hookMessage") && message.display === false) return false;
	if (
		message.role === "user" ||
		message.role === "bashExecution" ||
		message.role === "pythonExecution" ||
		message.role === "branchSummary" ||
		message.role === "compactionSummary" ||
		message.role === "fileMention" ||
		message.role === "custom" ||
		message.role === "hookMessage"
	) {
		return true;
	}
	const silentAbort = isSilentAbort(message);
	if (!silentAbort) {
		if (message.errorMessage || message.steering) return true;
		if (message.role === "assistant" && message.stopReason === "aborted") return true;
	} else if (message.steering) {
		return true;
	}
	return messageContent(message).some(block => {
		switch (block.type) {
			case "text":
				return isRenderableMessageText(block.text);
			case "thinking":
				return isRenderableMessageText(block.thinking);
			case "toolCall":
				return !hideTodoCalls || !isTodoTool(block.name);
			case "image":
				return true;
		}
		return false;
	});
}

/** Whether the in-flight turn owns a real visible row right now. */
export function hasStreamingTranscriptContent(
	message: AgentMessage | null,
	streamingText: string,
	streamingThinking: string,
	activeTools: ReadonlyMap<string, ToolEntry>,
	streamingThinkingActive = false,
): boolean {
	if (!message) return false;
	if (isRenderableMessageText(streamingText) || isRenderableMessageText(streamingThinking) || streamingThinkingActive)
		return true;
	if (isVisibleTranscriptMessage(message)) return true;
	const streamStart = messageTimestampMs(message);
	for (const entry of activeTools.values()) {
		if ((entry.status === "pending" || entry.status === "running") && entry.startTime >= streamStart) return true;
	}
	return false;
}

function summarizeProcess(messages: AgentMessage[]): ProcessMeta {
	let thinkingCount = 0;
	let failedEvents = 0;
	const toolCallIds: string[] = [];
	const toolNames: string[] = [];
	let lastTool: ProcessMeta["lastTool"];
	for (const message of messages) {
		failedEvents += launchCompletionFailureCount(message);
		for (const block of messageContent(message)) {
			if (isReasoningThinkingBlock(block) && isRenderableMessageText(block.thinking)) thinkingCount++;
			if (block.type !== "toolCall") continue;
			toolCallIds.push(toolEntryKey(block));
			toolNames.push(block.name);
			lastTool = block;
		}
	}
	return { stepCount: thinkingCount + toolCallIds.length, failedEvents, toolCallIds, toolNames, lastTool };
}

/**
 * Build finalized transcript rows. Compact mode groups a run's reasoning and
 * tool-call messages into one visual phase while preserving the final answer.
 * A final assistant message containing both thinking and text is split: only
 * the thinking fragment joins the process row.
 */
export function buildHistoryRows(
	messages: AgentMessage[],
	detail: TranscriptDetail,
	preservedProcessStarts?: Pick<ReadonlySet<string>, "has">,
	visibleTodoCalls?: ReadonlySet<string>,
): HistoryRow[] {
	const rows: HistoryRow[] = [];
	let processMessages: AgentMessage[] = [];
	let reactionTargetIndex: number | undefined;
	const flushProcess = () => {
		if (processMessages.length === 0) return;
		rows.push({ kind: "process", messages: processMessages, ...summarizeProcess(processMessages) });
		processMessages = [];
	};

	for (let index = 0; index < messages.length; index++) {
		const incoming = messages[index];
		if (!incoming) continue;
		// Keep an explicitly opened live phase in place when it finalizes.
		if (preservedProcessStarts?.has(`message-${messageKey(incoming)}`)) flushProcess();
		let message = incoming;
		const ranTools = message.role === "assistant" && messageContent(message).some(block => block.type === "toolCall");
		if (visibleTodoCalls && message.role === "assistant" && Array.isArray(message.content)) {
			const content = message.content.filter(
				block => block.type !== "toolCall" || !isTodoTool(block.name) || visibleTodoCalls.has(toolEntryKey(block)),
			);
			if (content.length !== message.content.length) message = { ...message, content };
		}
		if (message.role === "assistant") {
			if (reactionTargetIndex !== undefined) {
				const split = splitMessageReaction(message);
				const target = rows[reactionTargetIndex];
				if (split.reaction && target?.kind === "message" && target.message.role === "user") {
					rows[reactionTargetIndex] = { ...target, reaction: split.reaction };
					message = split.message;
				}
			}
			reactionTargetIndex = undefined;
		}
		// toolResult/display:false/empty-filler messages must not split a process
		// run — they are invisible transport records, not transcript boundaries.
		if (!isVisibleTranscriptMessage(message)) continue;
		// Completion notifications are transport events inside the current run,
		// not semantic phase boundaries. Keep them with the tools they report on;
		// an out-of-band completion with no active run remains a standalone row.
		if (
			detail === "compact" &&
			processMessages.length > 0 &&
			(isCompletionMessage(message) || message.customType === "async-notify")
		) {
			processMessages.push(message);
			continue;
		}
		if (
			detail !== "compact" ||
			message.role !== "assistant" ||
			message.errorMessage ||
			message.steering ||
			!Array.isArray(message.content)
		) {
			flushProcess();
			// Auto-retry leaves one failed reply per attempt. The same bare error
			// back to back reads as one card with an attempt count, not a stack.
			const previous = rows.at(-1);
			if (
				isBareError(message) &&
				previous?.kind === "message" &&
				isBareError(previous.message) &&
				previous.message.errorMessage === message.errorMessage
			) {
				rows[rows.length - 1] = { kind: "message", message, repeats: (previous.repeats ?? 1) + 1 };
				continue;
			}
			rows.push({ kind: "message", message, intermediate: ranTools || undefined });
			if (message.role === "user") reactionTargetIndex = rows.length - 1;
			continue;
		}

		const hasToolCall = message.content.some(block => block.type === "toolCall");
		const hasAskTool = message.content.some(block => block.type === "toolCall" && block.name === "ask");
		const hasImage = message.content.some(block => block.type === "image");
		if (hasToolCall && !hasImage && !hasAskTool) {
			processMessages.push(message);
			continue;
		}

		const thinking = message.content.filter(
			block => isReasoningThinkingBlock(block) && isRenderableMessageText(block.thinking),
		);
		if (thinking.length > 0) {
			processMessages.push({ ...message, content: thinking });
			const coreMessage: AgentMessage = {
				...message,
				content: message.content.filter(block => !isReasoningThinkingBlock(block)),
			};
			if (isVisibleTranscriptMessage(coreMessage)) {
				flushProcess();
				rows.push({ kind: "message", message: coreMessage, intermediate: ranTools || undefined });
			}
			continue;
		}

		flushProcess();
		rows.push({ kind: "message", message, intermediate: ranTools || undefined });
	}
	flushProcess();
	return rows;
}

/**
 * Map finalized history rows onto semantic timeline phases. Full detail keeps
 * every tool message visible, but punctuation-only continuations share the
 * phase's first marker and timestamp. Tool state is aggregated so a later
 * running/error call still updates that one marker.
 */
export function buildTimelineMarkers(rows: readonly HistoryRow[]): Array<TimelineMarkerSeed | null> {
	const markers: Array<TimelineMarkerSeed | null> = rows.map(() => null);
	let phaseOwner: number | null = null;

	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		if (!row) continue;

		if (row.kind === "message" && (row.message.errorMessage || isCompletionMessage(row.message))) {
			phaseOwner = null;
			markers[index] = {
				state: row.message.errorMessage || launchCompletionFailureCount(row.message) > 0 ? "error" : "launch",
				timestamp: row.message.timestamp,
				toolIds: messageToolIds(row.message),
			};
			continue;
		}

		let timestamp: number | string | undefined;
		let toolIds: string[] = [];
		let startsPhase = false;
		let state: TimelineState = "done";
		if (row.kind === "process") {
			timestamp = row.messages[0]?.timestamp;
			toolIds = row.toolCallIds;
			startsPhase = true;
			if (row.failedEvents > 0) state = "error";
		} else if (row.kind === "readGroup") {
			timestamp = row.usage?.[0]?.timestamp;
			toolIds = row.entries.map(entry => entry.toolKey);
		} else if (row.kind === "message") {
			timestamp = row.message.timestamp;
			toolIds = messageToolIds(row.message);
			startsPhase = hasProcessNarration(row.message);
		}

		if (toolIds.length === 0 && row.kind !== "process") {
			phaseOwner = null;
			continue;
		}

		if (phaseOwner === null || startsPhase) {
			phaseOwner = index;
			markers[index] = { state, timestamp, toolIds: [...toolIds] };
			continue;
		}

		const owner = markers[phaseOwner];
		if (!owner) continue;
		owner.toolIds.push(...toolIds);
		owner.timestamp ??= timestamp;
	}

	return markers;
}

/**
 * Whether a tab has a transcript on its way. A tab spawned onto a session
 * file, or bound to a session id, must wait for that history; a fresh tab has
 * nothing to load, so its start screen can show while the sidecar boots
 * instead of a spinner on a blank page.
 */
export function tabAwaitsTranscript(
	tab: { sessionPath?: string; pendingSessionPath?: string; sessionId?: string } | undefined,
): boolean {
	return !tab || Boolean(tab.sessionPath || tab.pendingSessionPath || tab.sessionId);
}

/**
 * Whether the transcript pane must keep the loading view instead of the empty
 * landing page. `hydrated` becomes true once a transcript hydrate has landed
 * for the current session (including a genuinely empty one), so a ready
 * sidecar never shows the landing page while its history is still in flight.
 */
export function awaitsTranscriptView(params: {
	status: string;
	readOnly: boolean;
	hydrated: boolean;
	tabHasHistory: boolean;
	sessionIdentity: string;
}): boolean {
	if (params.status === "error" || params.status === "exited") return false;
	if (params.readOnly) return true;
	return !params.hydrated && (params.tabHasHistory || params.sessionIdentity !== "");
}
