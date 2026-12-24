import { useMemo } from "react";
import { BLOCKING_UI_METHODS } from "../../shared/rpc-types";
import { useExtensionUiStore, usePendingBlockingTabIds } from "../stores/extension-ui";
import { usePendingPlanApprovalTabIds, usePlanApprovalStore } from "../stores/plan-approval";

/**
 * True while the attached session blocks on a user confirmation — plan
 * approval, ask, or a permission prompt. Shared by the sidebar signal light
 * and the window-title run-state marker.
 */
export function useAwaitingConfirmation(): boolean {
	const planApprovalPending = usePlanApprovalStore(s => s.pending != null);
	const extensionInputPending = useExtensionUiStore(s =>
		s.pendingRequests.some(request => BLOCKING_UI_METHODS[request.method] === true),
	);
	return planApprovalPending || extensionInputPending;
}

/**
 * Set of tab IDs (including background tabs) currently blocked on a pending
 * confirmation such as an inline ask, inline tool approval, or plan proposal (#125, #130).
 */
export function useAwaitingConfirmationTabIds(): ReadonlySet<string> {
	const extensionTabs = usePendingBlockingTabIds();
	const planTabs = usePendingPlanApprovalTabIds();
	return useMemo(() => {
		if (planTabs.size === 0) return extensionTabs;
		if (extensionTabs.size === 0) return planTabs;
		const merged = new Set(extensionTabs);
		for (const id of planTabs) merged.add(id);
		return merged;
	}, [extensionTabs, planTabs]);
}
