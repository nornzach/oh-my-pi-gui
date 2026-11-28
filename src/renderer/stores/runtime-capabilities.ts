/**
 * Per-tab RPC capability, mirroring the main process's startup probe. The
 * renderer gates fork-only surfaces (settings editing, terminal, collab, PR,
 * retry, chat …) on this instead of sending commands an official omp build
 * would answer with `Unknown command`. Bundled/default is fork — gating only
 * ever tightens when an external official binary proves otherwise.
 */
import { create } from "zustand";
import type { OmpRuntimeCapabilities } from "../../shared/rpc-types";

interface RuntimeCapabilitiesStore {
	byTab: Record<string, OmpRuntimeCapabilities>;
	setForTab: (tabId: string, capabilities: OmpRuntimeCapabilities) => void;
	clearTab: (tabId: string) => void;
}

export const useRuntimeCapabilitiesStore = create<RuntimeCapabilitiesStore>(() => ({
	byTab: {},
	setForTab: (tabId, capabilities) =>
		useRuntimeCapabilitiesStore.setState(state => ({
			byTab: { ...state.byTab, [tabId]: capabilities },
		})),
	clearTab: tabId =>
		useRuntimeCapabilitiesStore.setState(state => {
			if (!(tabId in state.byTab)) return state;
			const { [tabId]: _cleared, ...rest } = state.byTab;
			return { byTab: rest };
		}),
}));

/** True unless this tab's sidecar is a known official (non-fork) build. */
export function useTabForkExt(tabId: string | null): boolean {
	return useRuntimeCapabilitiesStore(state => (tabId ? (state.byTab[tabId]?.forkExt ?? true) : true));
}

/** Non-hook accessor for imperative paths (command handlers, actions). */
export function tabForkExt(tabId: string | null): boolean {
	return (tabId ? useRuntimeCapabilitiesStore.getState().byTab[tabId]?.forkExt : undefined) !== false;
}
