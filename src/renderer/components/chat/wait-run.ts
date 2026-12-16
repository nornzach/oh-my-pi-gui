import { createContext, useContext } from "react";
import type { AgentMessage, MessageContent } from "../../../shared/rpc-types";
import { resultDetails } from "../../lib/format";
import { messageTimestampMs } from "../../lib/message-identity";
import { isRenderableMessageText } from "../../lib/messages";
import { toolEntryKey } from "../../stores/tools";

const RUN_MAX_LINES = 200;

export interface WaitRunReport {
	readonly type: string;
	readonly id: string;
	readonly lines: readonly string[];
	readonly omitted: number;
	readonly stopped?: boolean;
}

export interface WaitRun {
	readonly waits: number;
	readonly earlierMs: number;
	readonly reports: readonly WaitRunReport[];
}

export interface FoldedWaitStream {
	readonly messages: AgentMessage[];
	readonly waitRuns: ReadonlyMap<string, WaitRun>;
	/** Displaced `wait` or absorbed `async-notify` entryId → surviving `wait` entryId (preserves deep-links). */
	readonly foldedEntryIds: ReadonlyMap<string, string>;
}

const EMPTY_WAIT_RUNS: ReadonlyMap<string, WaitRun> = new Map();
const EMPTY_ENTRY_MAP: ReadonlyMap<string, string> = new Map();

export const WaitRunContext = createContext<ReadonlyMap<string, WaitRun>>(EMPTY_WAIT_RUNS);

export function useWaitRun(toolCallId: string | undefined): WaitRun | undefined {
	const map = useContext(WaitRunContext);
	return toolCallId ? map.get(toolCallId) : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value != null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function messageContent(message: AgentMessage): MessageContent[] {
	if (Array.isArray(message.content)) return message.content;
	if (typeof message.content === "string") return [{ type: "text", text: message.content }];
	return [];
}

function singleWaitToolCall(message: AgentMessage): Extract<MessageContent, { type: "toolCall" }> | undefined {
	if (message.role !== "assistant" || message.errorMessage || message.steering) return undefined;
	const blocks = messageContent(message);
	let waitCall: Extract<MessageContent, { type: "toolCall" }> | undefined;
	for (const block of blocks) {
		if (block.type === "toolCall") {
			if (block.name !== "wait" || waitCall) return undefined;
			waitCall = block;
		} else if (block.type === "text" && isRenderableMessageText(block.text)) {
			return undefined;
		} else if (block.type === "thinking" && isRenderableMessageText(block.thinking)) {
			return undefined;
		} else if (block.type === "image" || block.type === "audio") {
			return undefined;
		}
	}
	return waitCall;
}

function isWaitingPollDetails(details: Record<string, unknown> | undefined): boolean {
	if (!details || !Array.isArray(details.jobs) || details.jobs.length === 0) return false;
	if (details.hasNewOutput || (Array.isArray(details.cancelled) && details.cancelled.length > 0)) return false;
	return details.jobs.every(job => asRecord(job)?.status === "running");
}

function isExpiredWaitDetails(details: Record<string, unknown> | undefined): boolean {
	return details?.expired === true;
}

function isOpenWaitResult(result: AgentMessage | undefined): boolean {
	if (!result || result.isError === true) return false;
	const details = resultDetails(result);
	if (!details) return false;
	return details.interrupted === true || isExpiredWaitDetails(details) || isWaitingPollDetails(details);
}

function extractNotifyReports(message: AgentMessage): WaitRunReport[] {
	const reports = resultDetails(message)?.reports;
	if (!Array.isArray(reports)) return [];
	const parsed: WaitRunReport[] = [];
	for (const raw of reports) {
		const rec = asRecord(raw);
		if (!rec || typeof rec.id !== "string" || !rec.id.trim()) continue;
		const lines = Array.isArray(rec.lines)
			? rec.lines.filter((line): line is string => typeof line === "string")
			: [];
		const omitted = typeof rec.omitted === "number" && Number.isFinite(rec.omitted) ? Math.max(0, rec.omitted) : 0;
		parsed.push({
			type: typeof rec.type === "string" && rec.type ? rec.type : "job",
			id: rec.id.trim(),
			lines,
			omitted,
			...(rec.stopped === true ? { stopped: true } : {}),
		});
	}
	return parsed;
}

function mergeReports(earlier: readonly WaitRunReport[], later: readonly WaitRunReport[]): WaitRunReport[] {
	const merged = new Map(earlier.map(report => [`${report.type}:${report.id}`, report]));
	for (const report of later) {
		const key = `${report.type}:${report.id}`;
		const known = merged.get(key);
		const lines = known ? [...known.lines, ...report.lines] : [...report.lines];
		const dropped = Math.max(0, lines.length - RUN_MAX_LINES);
		merged.set(key, {
			...report,
			lines: lines.slice(dropped),
			omitted: (known?.omitted ?? 0) + report.omitted + dropped,
			stopped: known?.stopped === true || report.stopped === true ? true : undefined,
		});
	}
	return [...merged.values()];
}

function waitElapsedMs(callMessage: AgentMessage, resultMessage: AgentMessage | undefined): number {
	const details = resultDetails(resultMessage);
	const detailMs = details?.durationMs;
	if (typeof detailMs === "number" && Number.isFinite(detailMs) && detailMs > 0) return detailMs;
	const start = messageTimestampMs(callMessage);
	const end = resultMessage ? messageTimestampMs(resultMessage) : 0;
	return end > start && start > 0 ? end - start : 0;
}

function isInvisibleTransportMessage(message: AgentMessage): boolean {
	if (message.role === "toolResult") return true;
	return (message.role === "custom" || message.role === "hookMessage") && message.display === false;
}

/**
 * Fold consecutive open `wait` tool calls and intervening `async-notify` custom
 * messages into one surviving `wait` card with summed elapsed time, wait count,
 * and merged notification lines (mirrors Core `modes/utils/displaceable.ts`).
 */
export function foldWaitRuns(messages: readonly AgentMessage[]): FoldedWaitStream {
	let hasWaitOrNotify = false;
	for (const message of messages) {
		if (message.customType === "async-notify" || singleWaitToolCall(message)) {
			hasWaitOrNotify = true;
			break;
		}
	}
	if (!hasWaitOrNotify) {
		return { messages: messages as AgentMessage[], waitRuns: EMPTY_WAIT_RUNS, foldedEntryIds: EMPTY_ENTRY_MAP };
	}

	// Group toolResults by raw toolCallId in arrival order so repeated provider IDs
	// pair by occurrence (matching stores/tools.ts:159-183) rather than last-write-wins.
	const toolResultsByRawId = new Map<string, AgentMessage[]>();
	for (const message of messages) {
		if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const queue = toolResultsByRawId.get(message.toolCallId);
			if (queue) queue.push(message);
			else toolResultsByRawId.set(message.toolCallId, [message]);
		}
	}
	const consumedCounts = new Map<string, number>();
	const nextToolResult = (rawId: string): AgentMessage | undefined => {
		const idx = consumedCounts.get(rawId) ?? 0;
		consumedCounts.set(rawId, idx + 1);
		return toolResultsByRawId.get(rawId)?.[idx];
	};

	interface OpenWait {
		outIndex: number;
		message: AgentMessage;
		toolKey: string;
		result: AgentMessage | undefined;
		run: WaitRun | undefined;
		absorbedEntryIds: string[];
	}

	const out: AgentMessage[] = [];
	const waitRuns = new Map<string, WaitRun>();
	const foldedEntryIds = new Map<string, string>();
	const displacedIndices = new Set<number>();
	let openWait: OpenWait | null = null;

	const recordFoldedIds = (ids: readonly string[], survivorEntryId: string | undefined) => {
		if (!survivorEntryId) return;
		for (const id of ids) {
			if (id !== survivorEntryId) foldedEntryIds.set(id, survivorEntryId);
		}
	};

	const sealOpenWait = () => {
		if (openWait) {
			if (openWait.run) waitRuns.set(openWait.toolKey, openWait.run);
			recordFoldedIds(openWait.absorbedEntryIds, openWait.message.entryId);
		}
		openWait = null;
	};

	for (const message of messages) {
		if (isInvisibleTransportMessage(message)) {
			out.push(message);
			continue;
		}

		// `async-notify` joins the open wait card instead of creating its own row,
		// except when the open wait already expired (notifications belong to the next wait).
		if (
			openWait &&
			message.role === "custom" &&
			message.customType === "async-notify" &&
			!isExpiredWaitDetails(resultDetails(openWait.result))
		) {
			const reports = extractNotifyReports(message);
			const prev: WaitRun | undefined = openWait.run;
			openWait.run = {
				waits: prev?.waits ?? 1,
				earlierMs: prev?.earlierMs ?? 0,
				reports: mergeReports(prev?.reports ?? [], reports),
			};
			if (message.entryId) openWait.absorbedEntryIds.push(message.entryId);
			continue;
		}

		const waitCall = singleWaitToolCall(message);
		if (waitCall) {
			const toolKey = toolEntryKey(waitCall);
			const result = nextToolResult(waitCall.id);
			let carriedRun: WaitRun | undefined;
			let carriedEntryIds: string[] = [];
			if (openWait) {
				const prev: WaitRun | undefined = openWait.run;
				const prevDetails = resultDetails(openWait.result);
				if (prev) {
					displacedIndices.add(openWait.outIndex);
					carriedRun = {
						waits: prev.waits + 1,
						earlierMs: prev.earlierMs + waitElapsedMs(openWait.message, openWait.result),
						reports: prev.reports,
					};
					carriedEntryIds = [...openWait.absorbedEntryIds];
					if (openWait.message.entryId) carriedEntryIds.push(openWait.message.entryId);
				} else if (
					isWaitingPollDetails(prevDetails) ||
					prevDetails?.interrupted === true ||
					isExpiredWaitDetails(prevDetails)
				) {
					displacedIndices.add(openWait.outIndex);
					carriedRun = {
						waits: 2,
						earlierMs: waitElapsedMs(openWait.message, openWait.result),
						reports: [],
					};
					if (openWait.message.entryId) carriedEntryIds.push(openWait.message.entryId);
				} else {
					recordFoldedIds(openWait.absorbedEntryIds, openWait.message.entryId);
				}
				openWait = null;
			}
			const outIndex = out.length;
			out.push(message);
			if (isOpenWaitResult(result)) {
				openWait = { outIndex, message, toolKey, result, run: carriedRun, absorbedEntryIds: carriedEntryIds };
			} else {
				if (carriedRun) waitRuns.set(toolKey, carriedRun);
				recordFoldedIds(carriedEntryIds, message.entryId);
			}
			continue;
		}

		// Consume non-wait assistant tool calls so occurrence counters stay aligned.
		if (message.role === "assistant") {
			for (const block of messageContent(message)) {
				if (block.type === "toolCall") nextToolResult(block.id);
			}
		}

		// Any other visible message seals an open wait holding output/interrupted;
		// a bare waiting poll stays open so the next poll can still replace it.
		if (openWait) {
			const prevDetails = resultDetails(openWait.result);
			if (openWait.run || !isWaitingPollDetails(prevDetails)) {
				sealOpenWait();
			}
		}
		out.push(message);
	}

	sealOpenWait();

	if (displacedIndices.size === 0 && waitRuns.size === 0 && out.length === messages.length) {
		return { messages: messages as AgentMessage[], waitRuns: EMPTY_WAIT_RUNS, foldedEntryIds: EMPTY_ENTRY_MAP };
	}

	const filtered = displacedIndices.size > 0 ? out.filter((_, idx) => !displacedIndices.has(idx)) : out;
	return { messages: filtered, waitRuns, foldedEntryIds };
}
