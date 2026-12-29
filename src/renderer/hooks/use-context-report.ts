import { useEffect, useState } from "react";
import type {
	ContextCategoryBreakdown,
	ContextUsage,
	RpcContextReportResult,
	RpcResponse,
} from "../../shared/rpc-types";
import { isContextCategoryBreakdown } from "../lib/context-usage";
import { describeError } from "../lib/errors";
import { type TabRpc, useTabRpc } from "../lib/tab-rpc";
import { useSessionStore } from "../stores/session";

type RpcWithOptionalBreakdown = TabRpc & {
	getContextBreakdown?: () => Promise<RpcResponse>;
};

export interface ContextDataResult {
	/** Rich 10-category breakdown (`get_context_breakdown`), or null on unknown window / older sidecar. */
	breakdown: ContextCategoryBreakdown | null;
	/** Legacy provider-anchored report (`get_context_report`), or null when unavailable. */
	report: RpcContextReportResult | null;
	/** Non-null only when neither `get_context_breakdown` nor `get_context_report` succeeded. */
	error: string | null;
}

export function fetchContextBreakdown(rpc: TabRpc): Promise<RpcResponse | null> {
	const candidate = rpc as RpcWithOptionalBreakdown;
	if (typeof candidate.getContextBreakdown === "function") {
		return candidate.getContextBreakdown();
	}
	if (typeof rpc.command === "function") {
		return rpc.command({ type: "get_context_breakdown" });
	}
	return Promise.resolve(null);
}

function fetchContextReport(rpc: TabRpc): Promise<RpcResponse | null> {
	if (typeof rpc.getContextReport === "function") {
		return rpc.getContextReport();
	}
	if (typeof rpc.command === "function") {
		return rpc.command({ type: "get_context_report" });
	}
	return Promise.resolve(null);
}

function isContextReportResult(value: unknown): value is RpcContextReportResult {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.contextWindow === "number" && typeof candidate.model === "string";
}

/**
 * Fetch Core's 10-category `get_context_breakdown` alongside `get_context_report`.
 * Older pre-19.8.16 sidecars or models with unknown context windows fail
 * `get_context_breakdown`, in which case `get_context_report` serves seamlessly
 * with no error.
 */
export async function fetchContextData(rpc: TabRpc): Promise<ContextDataResult> {
	const [breakdownResult, reportResult] = await Promise.allSettled([
		fetchContextBreakdown(rpc),
		fetchContextReport(rpc),
	]);

	let breakdown: ContextCategoryBreakdown | null = null;
	let breakdownError: string | null = null;
	if (breakdownResult.status === "fulfilled") {
		const response = breakdownResult.value;
		if (response?.success && isContextCategoryBreakdown(response.data)) {
			breakdown = response.data;
		} else if (response && !response.success) {
			breakdownError = describeError(response.error);
		}
	} else {
		breakdownError = describeError(breakdownResult.reason);
	}

	let report: RpcContextReportResult | null = null;
	let reportError: string | null = null;
	if (reportResult.status === "fulfilled") {
		const response = reportResult.value;
		if (response?.success && isContextReportResult(response.data)) {
			report = response.data;
		} else if (response && !response.success) {
			reportError = describeError(response.error);
		}
	} else {
		reportError = describeError(reportResult.reason);
	}

	if (breakdown !== null || report !== null) {
		return { breakdown, report, error: null };
	}

	return {
		breakdown: null,
		report: null,
		error: reportError ?? breakdownError ?? "Context breakdown unavailable",
	};
}

export interface ContextReportHandle {
	/** The session's live reading; null until the session reports one. */
	contextUsage: ContextUsage | null;
	/** Rich 10-category breakdown (`get_context_breakdown`), or null until loaded / when unavailable. */
	breakdown: ContextCategoryBreakdown | null;
	/** Legacy provider-anchored report (`get_context_report`), or null until it loads. */
	report: RpcContextReportResult | null;
	loading: boolean;
	error: boolean;
	retry: () => void;
}

/**
 * The provider-anchored breakdown behind the session's context reading. While
 * `enabled`, it is re-read whenever the reading changes (a turn, a compaction,
 * a session switch), and a breakdown for an older reading is never shown.
 */
export function useContextReport(enabled: boolean): ContextReportHandle {
	const rpc = useTabRpc();
	const contextUsage = useSessionStore(state => state.contextUsage);
	const sessionId = useSessionStore(state => state.sessionId);
	const ready = useSessionStore(state => state.status) === "ready";
	const [breakdown, setBreakdown] = useState<ContextCategoryBreakdown | null>(null);
	const [report, setReport] = useState<RpcContextReportResult | null>(null);
	const [loadedKey, setLoadedKey] = useState("");
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState(false);
	const [attempt, setAttempt] = useState(0);

	const usageKey = contextUsage ? `${sessionId}:${contextUsage.tokens}:${contextUsage.contextWindow}` : "";

	/* The retry bump is the only reason this effect re-runs; nothing inside reads it. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: retry re-reads by bump
	useEffect(() => {
		if (!enabled || !ready || !usageKey || usageKey === loadedKey) return;
		let cancelled = false;
		setLoading(true);
		setError(false);
		void fetchContextData(rpc)
			.then(result => {
				if (cancelled) return;
				if (result.error === null) {
					setBreakdown(result.breakdown);
					setReport(result.report);
					setLoadedKey(usageKey);
				} else {
					setError(true);
				}
			})
			.catch(() => {
				if (!cancelled) setError(true);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [attempt, enabled, loadedKey, ready, usageKey, rpc]);

	const fresh = loadedKey === usageKey;
	return {
		contextUsage,
		breakdown: fresh ? breakdown : null,
		report: fresh ? report : null,
		loading,
		error,
		retry: () => setAttempt(count => count + 1),
	};
}
