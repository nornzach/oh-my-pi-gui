import type { AgentMessage, SessionStats } from "../../../shared/rpc-types";
import type { ToolEntry } from "../../stores/tools";

export interface TimeRange {
	start: number;
	end: number;
}

export interface SettledExecutionMetrics {
	/** Sorted, merged, non-overlapping settled time ranges. */
	ranges: readonly TimeRange[];
	/** Pre-summed total duration of `ranges` in milliseconds. */
	totalMs: number;
	/** Earliest start timestamp among currently open (`pending` | `running`) tools, or null. */
	earliestActiveToolStart: number | null;
}

function timestampMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function addRange(ranges: TimeRange[], start: number | null, end: number | null): void {
	if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
	ranges.push({ start, end });
}

/** Cache reads divided by every prompt token eligible for caching. */
export function sessionCacheHitPercent(stats: SessionStats | null): number | null {
	if (!stats) return null;
	const denominator = stats.tokens.input + stats.tokens.cacheRead + stats.tokens.cacheWrite;
	return denominator > 0 ? (stats.tokens.cacheRead / denominator) * 100 : 0;
}

/**
 * Precompute sorted, merged settled execution ranges once per message/tool
 * timing change so the 1Hz streaming clock computes live elapsed duration in
 * O(1) without rescanning or sorting the whole session every second.
 */
export function buildSettledExecutionRanges(
	messages: readonly AgentMessage[],
	tools: ReadonlyMap<string, Pick<ToolEntry, "startTime" | "endTime"> & { status?: ToolEntry["status"] }>,
): SettledExecutionMetrics {
	const raw: TimeRange[] = [];
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const start = timestampMs(message.timestamp);
		const duration = typeof message.duration === "number" && Number.isFinite(message.duration) ? message.duration : 0;
		addRange(raw, start, start === null ? null : start + Math.max(0, duration));
	}
	let earliestActiveToolStart: number | null = null;
	for (const tool of tools.values()) {
		if (tool.endTime !== null) {
			addRange(raw, tool.startTime, tool.endTime);
			continue;
		}
		const isActive = tool.status === undefined || tool.status === "running" || tool.status === "pending";
		if (isActive && Number.isFinite(tool.startTime)) {
			earliestActiveToolStart =
				earliestActiveToolStart === null ? tool.startTime : Math.min(earliestActiveToolStart, tool.startTime);
		}
	}
	if (raw.length === 0) {
		return { ranges: [], totalMs: 0, earliestActiveToolStart };
	}
	raw.sort((left, right) => left.start - right.start || left.end - right.end);
	const merged: TimeRange[] = [];
	let totalMs = 0;
	let current = { start: raw[0]!.start, end: raw[0]!.end };
	for (let index = 1; index < raw.length; index += 1) {
		const next = raw[index]!;
		if (next.start <= current.end) {
			current.end = Math.max(current.end, next.end);
			continue;
		}
		merged.push(current);
		totalMs += current.end - current.start;
		current = { start: next.start, end: next.end };
	}
	merged.push(current);
	totalMs += current.end - current.start;
	return { ranges: merged, totalMs, earliestActiveToolStart };
}

/** O(1) merge of the single live streaming/active-tool span onto pre-merged settled ranges. */
export function sessionExecutionDurationFromSettled(
	settled: SettledExecutionMetrics,
	live: {
		streamingMessage: AgentMessage | null;
		awaitingModelSince: number | null;
		isStreaming: boolean;
		now: number;
	},
): number {
	if (!live.isStreaming || !Number.isFinite(live.now)) return settled.totalMs;
	let liveStart = settled.earliestActiveToolStart;
	const streamingStart = timestampMs(live.streamingMessage?.timestamp) ?? live.awaitingModelSince;
	if (streamingStart !== null) {
		liveStart = liveStart === null ? streamingStart : Math.min(liveStart, streamingStart);
	}
	if (liveStart === null || live.now <= liveStart) return settled.totalMs;
	let added = live.now - liveStart;
	for (let index = settled.ranges.length - 1; index >= 0; index -= 1) {
		const range = settled.ranges[index]!;
		if (range.end <= liveStart) break;
		if (range.start >= live.now) continue;
		const overlapStart = Math.max(range.start, liveStart);
		const overlapEnd = Math.min(range.end, live.now);
		if (overlapEnd > overlapStart) added -= overlapEnd - overlapStart;
	}
	return settled.totalMs + added;
}

/** Sum real model/tool activity, merging overlaps so parallel tools count once. */
export function sessionExecutionDurationMs({
	messages,
	streamingMessage,
	tools,
	awaitingModelSince,
	isStreaming,
	now,
}: {
	messages: AgentMessage[];
	streamingMessage: AgentMessage | null;
	tools: ReadonlyMap<string, Pick<ToolEntry, "startTime" | "endTime"> & { status?: ToolEntry["status"] }>;
	awaitingModelSince: number | null;
	isStreaming: boolean;
	now: number;
}): number {
	const settled = buildSettledExecutionRanges(messages, tools);
	return sessionExecutionDurationFromSettled(settled, { streamingMessage, awaitingModelSince, isStreaming, now });
}
