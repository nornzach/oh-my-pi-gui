/**
 * The newest provider quota reading for this window. The sidebar strip polls
 * it and the Usage window publishes every reading it takes, so both show the
 * same numbers. Quotas belong to accounts, not tabs, so any tab's sidecar can
 * answer.
 */

import { create } from "zustand";
import type { UsageReport } from "../../shared/rpc-types";
import { focusedTabRpc, type TabRpc } from "../lib/tab-rpc";
import { evaluateQuotaAlerts } from "./cost-alerts";

interface QuotaStore {
	/** Null until the first reading; empty when no provider reports quotas. */
	reports: UsageReport[] | null;
	/** When `reports` was read, in epoch ms; 0 before the first reading. */
	fetchedAt: number;
}

export const useQuotaStore = create<QuotaStore>()(() => ({ reports: null, fetchedAt: 0 }));

let inFlight: Promise<void> | null = null;
let latestRequestSeq = 0;

function commitQuotaReports(reports: UsageReport[]): void {
	useQuotaStore.setState({ reports, fetchedAt: Date.now() });
	evaluateQuotaAlerts(reports);
}

/** Publish a fresh quota reading and supersede any older in-flight poll so it cannot overwrite this one. */
export function publishQuotaReports(reports: UsageReport[]): void {
	latestRequestSeq += 1;
	commitQuotaReports(reports);
}

/** Read quotas once; concurrent non-forced callers share the read, and a failure keeps the last reading. */
export function refreshQuotas(rpc: TabRpc = focusedTabRpc(), options?: { force?: boolean }): Promise<void> {
	const force = options?.force === true;
	if (!force && inFlight) return inFlight;
	const seq = ++latestRequestSeq;
	let run: Promise<void> | null = null;
	run = (async () => {
		try {
			const res = await rpc.getUsage(force ? true : undefined);
			if (res.success && seq === latestRequestSeq) {
				commitQuotaReports((res.data as { reports?: UsageReport[] } | undefined)?.reports ?? []);
			}
		} catch {
			// Sidecar busy or gone: the next poll retries.
		} finally {
			if (inFlight === run) inFlight = null;
		}
	})();
	inFlight = run;
	return run;
}
