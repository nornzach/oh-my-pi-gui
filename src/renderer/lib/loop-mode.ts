import type {
	AgentSessionEvent,
	RpcLoopCondition,
	RpcLoopLimit,
	RpcLoopModeState,
	RpcLoopState,
} from "../../shared/rpc-types";
import { formatDuration } from "./format";

export type LoopLimitInfo =
	| { kind: "count"; count: number }
	| { kind: "iterations"; initial: number; remaining: number }
	| { kind: "duration"; durationMs: number; deadlineMs: number };

export function parseLoopLimit(limit: unknown): LoopLimitInfo | null {
	if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
		return { kind: "count", count: limit };
	}
	if (limit !== null && typeof limit === "object") {
		const record = limit as Record<string, unknown>;
		if (record.kind === "iterations" && typeof record.initial === "number" && typeof record.remaining === "number") {
			return { kind: "iterations", initial: record.initial, remaining: record.remaining };
		}
		if (
			record.kind === "duration" &&
			typeof record.durationMs === "number" &&
			typeof record.deadlineMs === "number"
		) {
			return { kind: "duration", durationMs: record.durationMs, deadlineMs: record.deadlineMs };
		}
	}
	return null;
}

function parseLoopCondition(condition: unknown): RpcLoopCondition | undefined {
	if (condition === null || typeof condition !== "object") return undefined;
	const record = condition as Record<string, unknown>;
	if (typeof record.command === "string" && typeof record.until === "boolean") {
		return { command: record.command, until: record.until };
	}
	return undefined;
}

export function loopConditionText(condition: RpcLoopCondition): string {
	return `${condition.until ? "--until" : "--while"} ${condition.command}`;
}

export function loopModeFromRpcState(loop: RpcLoopState | null | undefined, previousPrompt?: string): RpcLoopModeState {
	if (!loop) return { enabled: false, state: "off" };
	return {
		enabled: true,
		state: loop.state,
		...(loop.state === "running" && previousPrompt ? { prompt: previousPrompt } : {}),
		...(loop.limit ? { limit: loop.limit } : {}),
		...(parseLoopCondition(loop.condition) ? { condition: parseLoopCondition(loop.condition) } : {}),
	};
}

type LoopModeUpdateEvent = Extract<AgentSessionEvent, { type: "loop_mode_update" | "loop_updated" }>;

/** Accept upstream `loop_updated` frames as well as legacy flattened/nested `loop_mode_update` frames. */
export function normalizeLoopUpdate(event: LoopModeUpdateEvent, previousPrompt?: string): RpcLoopModeState | null {
	if (event.type === "loop_updated") {
		return loopModeFromRpcState(event.loop, previousPrompt);
	}
	const raw = event as unknown as {
		enabled?: boolean;
		state?:
			| RpcLoopModeState["state"]
			| {
					enabled?: boolean;
					state?: string;
					prompt?: string;
					limit?: number | RpcLoopLimit;
					condition?: unknown;
			  };
		prompt?: string;
		limit?: number | RpcLoopLimit;
		condition?: unknown;
	};
	const toLimit = (limit: number | RpcLoopLimit | undefined): RpcLoopLimit | undefined =>
		typeof limit === "number" ? { kind: "iterations", initial: limit, remaining: limit } : limit;
	if (raw.state !== null && typeof raw.state === "object") {
		const nested = raw.state;
		if (typeof nested.enabled !== "boolean" || typeof nested.state !== "string") return null;
		const condition = parseLoopCondition(nested.condition);
		return {
			enabled: nested.enabled,
			state: nested.state as RpcLoopModeState["state"],
			prompt: nested.prompt,
			limit: toLimit(nested.limit),
			...(condition ? { condition } : {}),
		};
	}
	if (typeof raw.enabled !== "boolean" || typeof raw.state !== "string") return null;
	const condition = parseLoopCondition(raw.condition);
	return {
		enabled: raw.enabled,
		state: raw.state as RpcLoopModeState["state"],
		prompt: raw.prompt,
		limit: toLimit(raw.limit),
		...(condition ? { condition } : {}),
	};
}

export function loopLimitText(
	t: (key: string, params?: Record<string, string | number>) => string,
	limit: LoopLimitInfo,
): string {
	switch (limit.kind) {
		case "count":
			return t("modesPanel.loop.limitValue.count", { count: limit.count });
		case "iterations":
			return t("modesPanel.loop.limitValue.iterations", { remaining: limit.remaining, initial: limit.initial });
		case "duration":
			return t("modesPanel.loop.limitValue.duration", { duration: formatDuration(limit.durationMs) });
	}
}
