/**
 * Plan-approval store: holds the pending structured plan proposal emitted by
 * the agent (`plan_proposal` event) for the PlanApprovalDialog. The sidecar
 * can only have one plan awaiting approval at a time, so a new proposal
 * replaces the previous one (latest wins). The refine feedback lives here too
 * so it resets with the proposal lifecycle and survives dialog remounts.
 */

import { useSyncExternalStore } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import { allSessionRuntimes, createScopedStoreHook, onSessionRuntimeListChange } from "./session-runtime-context";

export interface PendingPlanProposal {
	planFilePath: string;
	title?: string;
	suggestedFileName?: string;
	planContent: string;
	/** Approval choices advertised on the frame, including GUI save-only review. */
	options: string[];
}

export type PlanApprovalOption = "execute" | "compact" | "keep_context" | "save";
export type PlanApprovalSubmitState = { kind: "approve"; option?: PlanApprovalOption } | { kind: "refine" | "dismiss" };

export interface PlanApprovalSnapshot {
	/** The proposal awaiting a host decision; null when the dialog is closed. */
	pending: PendingPlanProposal | null;
	/** Refine feedback sent back to the agent when the host asks for changes. */
	feedback: string;
	/** A successful approval that could not dispatch remains actionable. */
	notice: string | null;
	/** Submission state follows its owning tab so switching away cannot re-submit it. */
	submitting: PlanApprovalSubmitState | null;
}

export interface PlanApprovalStore extends PlanApprovalSnapshot {
	/** Show a proposal, replacing any previous one (latest wins). */
	showProposal: (proposal: PendingPlanProposal) => void;
	setFeedback: (feedback: string) => void;
	setNotice: (notice: string | null) => void;
	setSubmitting: (submitting: PlanApprovalSubmitState | null) => void;
	/** Drop the pending proposal once it has been answered or dismissed. */
	clearProposal: () => void;
}

export const createPlanApprovalStore = () =>
	createStore<PlanApprovalStore>()(set => ({
		pending: null,
		feedback: "",
		notice: null,
		submitting: null,
		showProposal: proposal => set({ pending: proposal, feedback: "", notice: null, submitting: null }),
		setFeedback: feedback => set({ feedback }),
		setNotice: notice => set({ notice }),
		setSubmitting: submitting => set({ submitting }),
		clearProposal: () => set({ pending: null, feedback: "", notice: null, submitting: null }),
	}));

const defaultPlanApprovalStore = createPlanApprovalStore();
export const usePlanApprovalStore = createScopedStoreHook("planApproval", defaultPlanApprovalStore);

let pendingPlanTabsCache: ReadonlySet<string> = new Set();
const planAggregateListeners = new Set<() => void>();
const perPlanStoreUnsubs = new Map<StoreApi<PlanApprovalStore>, () => void>();

function runtimePlanStores(): Array<{ tabId: string; store: StoreApi<PlanApprovalStore> }> {
	return allSessionRuntimes()
		.map(runtime => ({
			tabId: runtime.tabId,
			store: runtime.stores.get("planApproval") as StoreApi<PlanApprovalStore> | undefined,
		}))
		.filter((entry): entry is { tabId: string; store: StoreApi<PlanApprovalStore> } => Boolean(entry.store));
}

function recomputePendingPlanTabs(): void {
	const next = new Set<string>();
	for (const { tabId, store } of runtimePlanStores()) {
		if (tabId && store.getState().pending !== null) next.add(tabId);
	}
	const same = next.size === pendingPlanTabsCache.size && Array.from(next).every(id => pendingPlanTabsCache.has(id));
	if (!same) pendingPlanTabsCache = next;
}

function notifyPlanAggregate(): void {
	recomputePendingPlanTabs();
	for (const listener of planAggregateListeners) listener();
}

function attachPlanSubscriptions(): void {
	const wanted = new Set<StoreApi<PlanApprovalStore>>([defaultPlanApprovalStore]);
	for (const { store } of runtimePlanStores()) wanted.add(store);
	for (const [store, unsubscribe] of perPlanStoreUnsubs) {
		if (!wanted.has(store)) {
			unsubscribe();
			perPlanStoreUnsubs.delete(store);
		}
	}
	for (const store of wanted) {
		if (!perPlanStoreUnsubs.has(store)) perPlanStoreUnsubs.set(store, store.subscribe(notifyPlanAggregate));
	}
}

function subscribePlanAggregate(onChange: () => void): () => void {
	planAggregateListeners.add(onChange);
	attachPlanSubscriptions();
	recomputePendingPlanTabs();
	const unRuntimeList = onSessionRuntimeListChange(() => {
		attachPlanSubscriptions();
		notifyPlanAggregate();
	});
	return () => {
		planAggregateListeners.delete(onChange);
		unRuntimeList();
		if (planAggregateListeners.size === 0) {
			for (const unsubscribe of perPlanStoreUnsubs.values()) unsubscribe();
			perPlanStoreUnsubs.clear();
		}
	};
}

/** Tab IDs currently waiting on a pending plan proposal approval. */
export function usePendingPlanApprovalTabIds(): ReadonlySet<string> {
	return useSyncExternalStore(subscribePlanAggregate, () => pendingPlanTabsCache);
}
