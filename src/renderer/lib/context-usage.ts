import type {
	ContextCategory,
	ContextCategoryBreakdown,
	ContextUsage,
	RpcContextUsageBreakdown,
} from "../../shared/rpc-types";
import { formatTokens } from "./format";

/**
 * Context numbers as a display surface should read them.
 *
 * Core reports `contextWindow: 0` for a model whose capacity the host does not
 * publish, while the token reading itself is measured locally and stays valid.
 * Percentages and remainders only mean anything when `capacityKnown` is true.
 */
export interface ContextUsageView {
	capacityKnown: boolean;
	contextWindow: number;
	percent: number;
	remainingTokens: number;
	usedTokens: number;
}

export function contextUsageView(
	usage?: Partial<ContextUsage> | null,
	breakdown?: Pick<RpcContextUsageBreakdown, "contextWindow" | "usedTokens"> | null,
): ContextUsageView {
	const contextWindow = breakdown?.contextWindow || usage?.contextWindow || 0;
	const usedTokens = breakdown?.usedTokens ?? usage?.tokens ?? 0;
	const capacityKnown = contextWindow > 0;
	return {
		capacityKnown,
		contextWindow,
		percent: capacityKnown ? Math.min(100, (usedTokens / contextWindow) * 100) : 0,
		remainingTokens: capacityKnown ? Math.max(0, contextWindow - usedTokens) : 0,
		usedTokens,
	};
}

export type LegacyContextSegmentKey =
	| "messages"
	| "systemTools"
	| "systemPrompt"
	| "systemContext"
	| "instructionFiles"
	| "skills"
	| "autocompact"
	| "free";

export type ContextBreakdownSegmentKey = ContextCategory | "buffer" | "free";

export type ContextSegmentKey = LegacyContextSegmentKey | ContextBreakdownSegmentKey;

export interface ContextSegment {
	key: ContextSegmentKey;
	tokens: number;
	/** Fallback label when a forward-compatible category id has no local translation key. */
	fallbackLabel?: string;
}

/** Translation key for every legacy (`get_context_report`) and 10-category (`get_context_breakdown`) segment. */
export const CONTEXT_SEGMENT_LABEL_KEYS: Record<ContextSegmentKey, string> = {
	// 10-category `get_context_breakdown` keys
	"system-prompt": "context.category.systemPrompt",
	"instruction-files": "context.category.instructionFiles",
	skills: "context.category.skills",
	"built-in-tools": "context.category.builtInTools",
	"custom-tools": "context.category.customTools",
	"user-messages": "context.category.userMessages",
	"assistant-messages": "context.category.assistantMessages",
	"assistant-thinking": "context.category.assistantThinking",
	"tool-calls": "context.category.toolCalls",
	"tool-output": "context.category.toolOutput",
	buffer: "context.buffer",
	free: "context.free",
	// Legacy `get_context_report` keys
	messages: "contextReport.cat.messages",
	systemTools: "contextReport.cat.systemTools",
	systemPrompt: "contextReport.cat.systemPrompt",
	systemContext: "contextReport.cat.systemContext",
	instructionFiles: "contextReport.cat.instructionFiles",
	autocompact: "contextReport.cat.autocompact",
};

/** Runtime wire guard so legacy mocks or pre-19.8.16 responses never masquerade as a 10-category breakdown. */
export function isContextCategoryBreakdown(value: unknown): value is ContextCategoryBreakdown {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	if (
		typeof candidate.contextWindow !== "number" ||
		!Number.isFinite(candidate.contextWindow) ||
		typeof candidate.usedTokens !== "number" ||
		!Number.isFinite(candidate.usedTokens) ||
		typeof candidate.autoCompactBufferTokens !== "number" ||
		!Number.isFinite(candidate.autoCompactBufferTokens) ||
		typeof candidate.freeTokens !== "number" ||
		!Number.isFinite(candidate.freeTokens) ||
		!Array.isArray(candidate.categories)
	) {
		return false;
	}
	return candidate.categories.every(
		item =>
			typeof item === "object" &&
			item !== null &&
			typeof (item as Record<string, unknown>).id === "string" &&
			typeof (item as Record<string, unknown>).label === "string" &&
			typeof (item as Record<string, unknown>).tokens === "number" &&
			Number.isFinite((item as Record<string, unknown>).tokens),
	);
}

/**
 * Segments from Core's 10-category `get_context_breakdown` payload, in Core's
 * canonical display order, followed by the auto-compact buffer and free space.
 * Compact views omit zero-token categories; full views keep every category.
 */
export function contextCategorySegments(
	breakdown: ContextCategoryBreakdown,
	options?: { compact?: boolean },
): ContextSegment[] {
	const compact = options?.compact ?? true;
	const segments: ContextSegment[] = [];
	for (const category of breakdown.categories) {
		if (compact && category.tokens <= 0) continue;
		const key = category.id as ContextSegmentKey;
		if (Object.hasOwn(CONTEXT_SEGMENT_LABEL_KEYS, key)) {
			segments.push({ key, tokens: category.tokens });
		} else {
			segments.push({ key, tokens: category.tokens, fallbackLabel: category.label });
		}
	}
	if (breakdown.contextWindow > 0) {
		if (breakdown.autoCompactBufferTokens > 0) {
			segments.push({ key: "buffer", tokens: breakdown.autoCompactBufferTokens });
		}
		if (breakdown.freeTokens > 0) {
			segments.push({ key: "free", tokens: breakdown.freeTokens });
		}
	}
	return segments;
}

/**
 * The legacy report's categories, conversation first, then — with a
 * known window — the auto-compact buffer and free space, so the segments fill
 * the window exactly as `/context` in the terminal does. The buffer runs from
 * `autoCompactAt` to the window edge but never past what is still unused;
 * `autoCompactAt` is null when auto-compaction is off. Empty categories drop out.
 */
export function contextSegments(
	breakdown: RpcContextUsageBreakdown,
	view: Pick<ContextUsageView, "capacityKnown" | "contextWindow" | "usedTokens">,
	autoCompactAt: number | null,
): ContextSegment[] {
	const segments: ContextSegment[] = [
		{ key: "messages", tokens: breakdown.messagesTokens },
		{ key: "systemTools", tokens: breakdown.systemToolsTokens },
		{ key: "systemPrompt", tokens: breakdown.systemPromptTokens },
		{ key: "systemContext", tokens: breakdown.systemContextTokens },
		{ key: "instructionFiles", tokens: breakdown.instructionFilesTokens ?? 0 },
		{ key: "skills", tokens: breakdown.skillsTokens },
	];
	if (view.capacityKnown) {
		const unused = Math.max(0, view.contextWindow - view.usedTokens);
		const buffer =
			autoCompactAt !== null && autoCompactAt > 0 && autoCompactAt <= view.contextWindow
				? Math.min(view.contextWindow - autoCompactAt, unused)
				: 0;
		segments.push({ key: "autocompact", tokens: buffer }, { key: "free", tokens: unused - buffer });
	}
	return segments.filter(segment => segment.tokens > 0);
}

/** `161.9k/1.0M`, or the bare reading when there is no capacity to compare against. */
export function formatContextUsage(view: ContextUsageView): string {
	return view.capacityKnown
		? `${formatTokens(view.usedTokens)}/${formatTokens(view.contextWindow)}`
		: formatTokens(view.usedTokens);
}
