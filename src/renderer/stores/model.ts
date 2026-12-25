import { create } from "zustand";
import { createStore } from "zustand/vanilla";
import type { CustomProviderView } from "../../shared/ipc-types";
import type {
	AvailableModelsResult,
	ModelCatalogUpdateFrame,
	ModelInfo,
	ProviderDiscoveryState,
	ProviderInfo,
	ProvidersResult,
	RpcPreferredModel,
	RpcSessionState,
	ThinkingLevel,
} from "../../shared/rpc-types";
import { translate } from "../lib/i18n";
import { activeTabCommand, createScopedStoreHook, type TabCommand } from "./session-runtime-context";
import { toast } from "./toast";

export type ModelSpeed = "standard" | "fast" | "ultrafast";

export interface ModelStore {
	model: ModelInfo | null;
	/** Primary model standing by for automatic return after usage fallback, or null. */
	preferredModel: RpcPreferredModel | null;
	thinkingLevel: ThinkingLevel | undefined;
	/** Configured selector ("auto" or a level) — what the composer picker checks, vs the effective `thinkingLevel`. */
	thinkingConfigured: ThinkingLevel | "auto" | undefined;
	/** Levels the active model supports; empty = model does not reason. */
	availableThinkingLevels: ThinkingLevel[];
	/** Selectors the active model accepts from `get_state.thinkingLevels`; null when omitted by older sidecars. */
	thinkingLevels: (ThinkingLevel | "auto")[] | null;
	fastModeEnabled: boolean;
	fastModeActive: boolean;
	fastModeSupported: boolean | null;
	fastModeUltrafast: boolean;
	fastModeUltrafastSupported: boolean;
	/** `/slow` applies to the active model (flex tier on OpenAI/Google, low priority on Claude subscriptions). */
	slowModeSupported: boolean;
	slowModeEnabled: boolean;
	slowModeScope: "session" | "global" | null;
	tokensPerSecond: number | null;
	availableModels: ModelInfo[];
	/** Configured providers with auth state and model counts, from the same
	 * catalog generation as `availableModels`. Consumers must never keep a second
	 * copy: a catalog push and a `get_providers` read race, and only this store
	 * knows which generation won. */
	providers: ProviderInfo[];
	discoveryStates: ProviderDiscoveryState[];
	catalogRefreshPending: boolean;
	catalogGeneration: number;
	setFromState: (state: RpcSessionState) => void;
	setPreferredModel: (preferredModel: RpcPreferredModel | null) => void;
	/** Fetch the model list from the active sidecar and commit it under its
	 * catalog generation. Force after any mutation that can change the catalog. */
	refreshAvailableModels: (forceRefresh?: boolean) => Promise<AvailableModelsResult>;
	/** Fetch provider rows and their catalog in one read, then commit both under
	 * the returned generation. `forceRefresh` must be true after any mutation
	 * (credential, models.yml, discovery): a non-forced read is satisfied by a
	 * still-fresh cache row and reports the old catalog. */
	refreshProviders: (forceRefresh?: boolean) => Promise<ProvidersResult>;
	applyCatalogUpdate: (update: ModelCatalogUpdateFrame) => void;
	/** Toggle fast mode via RPC and apply the returned {enabled, active} (fixes
	 * call sites that fired setFastMode and ignored the response, desyncing the store). */
	toggleFastMode: () => Promise<void>;
	setModelSpeed: (speed: ModelSpeed) => Promise<void>;
	reset: () => void;
}

interface CatalogSnapshot {
	models?: ModelInfo[];
	providers?: ProviderInfo[];
	/** Absent means the read did not describe discovery, so the commit must not
	 * clear what an earlier one reported. */
	discoveryStates?: ProviderDiscoveryState[];
	refreshPending?: boolean;
	generation: number;
}

const initialState = {
	model: null as ModelInfo | null,
	preferredModel: null as RpcPreferredModel | null,
	thinkingLevel: undefined as ThinkingLevel | undefined,
	thinkingConfigured: undefined as ThinkingLevel | "auto" | undefined,
	availableThinkingLevels: [] as ThinkingLevel[],
	thinkingLevels: null as (ThinkingLevel | "auto")[] | null,
	fastModeEnabled: false,
	fastModeActive: false,
	fastModeSupported: null as boolean | null,
	fastModeUltrafast: false,
	fastModeUltrafastSupported: false,
	slowModeSupported: false,
	slowModeEnabled: false,
	slowModeScope: null as "session" | "global" | null,
	tokensPerSecond: null as number | null,
	availableModels: [] as ModelInfo[],
	providers: [] as ProviderInfo[],
	discoveryStates: [] as ProviderDiscoveryState[],
	catalogRefreshPending: false,
	catalogGeneration: 0,
};

export const createModelStore = (command: TabCommand = activeTabCommand) =>
	createStore<ModelStore>()((set, get) => {
		let catalogPushSeq = 0;
		let resetEpoch = 0;
		let speedSeq = 0;
		/** Commit one catalog read or push, dropping stale generations and stale in-flight reads. */
		const applyCatalog = (
			snapshot: CatalogSnapshot,
			source: "push" | { readAtPushSeq: number; forceRefresh: boolean },
		): void => {
			set(state => {
				if (snapshot.generation < state.catalogGeneration) return {};
				if (source === "push" && snapshot.refreshPending === false) {
					catalogPushSeq += 1;
				}
				const sameGen = snapshot.generation === state.catalogGeneration;
				if (
					sameGen &&
					source !== "push" &&
					!source.forceRefresh &&
					snapshot.refreshPending === true &&
					!state.catalogRefreshPending &&
					source.readAtPushSeq < catalogPushSeq
				) {
					// A settling push (`refreshPending: false`) landed for this generation while the read was in flight;
					// drop the entire stale pre-settle read snapshot so models/providers/discoveryStates do not regress.
					return {};
				}
				return {
					...(snapshot.models ? { availableModels: snapshot.models } : {}),
					...(snapshot.providers ? { providers: snapshot.providers } : {}),
					...(snapshot.discoveryStates ? { discoveryStates: snapshot.discoveryStates } : {}),
					...(snapshot.refreshPending !== undefined ? { catalogRefreshPending: snapshot.refreshPending } : {}),
					catalogGeneration: snapshot.generation,
				};
			});
		};
		const readCatalog = async (
			type: "get_available_models" | "get_providers",
			forceRefresh: boolean,
		): Promise<CatalogSnapshot> => {
			const response = await command({ type, forceRefresh });
			if (!response.success) throw new Error(response.error);
			const data = response.data as Partial<ProvidersResult> | undefined;
			return {
				models: data?.models,
				providers: data?.providers,
				discoveryStates: data?.discoveryStates,
				refreshPending: data?.refreshPending,
				generation: data?.generation ?? 0,
			};
		};
		return {
			...initialState,
			setFromState: state => {
				speedSeq += 1;
				set({
					model: state.model ?? null,
					...(state.preferredModel !== undefined ? { preferredModel: state.preferredModel } : {}),
					thinkingLevel: state.thinkingLevel,
					thinkingConfigured: state.thinkingConfigured,
					availableThinkingLevels: state.availableThinkingLevels ?? [],
					thinkingLevels: Array.isArray(state.thinkingLevels) ? state.thinkingLevels : null,
					fastModeEnabled: state.fastModeEnabled,
					fastModeActive: state.fastModeActive,
					fastModeSupported: typeof state.fastModeSupported === "boolean" ? state.fastModeSupported : null,
					fastModeUltrafast: state.fastModeUltrafast === true,
					fastModeUltrafastSupported: typeof state.fastModeUltrafast === "boolean",
					slowModeSupported: state.slowModeSupported ?? false,
					slowModeEnabled: state.slowModeEnabled ?? false,
					slowModeScope: state.slowModeScope ?? null,
					tokensPerSecond: state.tokensPerSecond,
				});
			},
			setPreferredModel: preferredModel => set({ preferredModel }),
			/** Both catalog reads describe the same generation axis, so they commit
			 * through one path: whatever a response actually carried is applied, and
			 * anything older than the applied generation is dropped. */
			refreshAvailableModels: async (forceRefresh = false) => {
				const epoch = resetEpoch;
				const readAtPushSeq = catalogPushSeq;
				const snapshot = await readCatalog("get_available_models", forceRefresh);
				if (epoch === resetEpoch) applyCatalog(snapshot, { readAtPushSeq, forceRefresh });
				const current = get();
				return {
					models: current.availableModels,
					discoveryStates: current.discoveryStates,
					refreshPending: current.catalogRefreshPending,
					generation: current.catalogGeneration,
				} satisfies AvailableModelsResult;
			},
			refreshProviders: async (forceRefresh = false) => {
				const epoch = resetEpoch;
				const readAtPushSeq = catalogPushSeq;
				const snapshot = await readCatalog("get_providers", forceRefresh);
				if (epoch === resetEpoch) applyCatalog(snapshot, { readAtPushSeq, forceRefresh });
				const current = get();
				return {
					providers: current.providers,
					models: current.availableModels,
					discoveryStates: current.discoveryStates,
					refreshPending: current.catalogRefreshPending,
					generation: current.catalogGeneration,
				} satisfies ProvidersResult;
			},
			applyCatalogUpdate: update =>
				applyCatalog(
					{
						models: update.models,
						providers: update.providers,
						discoveryStates: update.discoveryStates,
						refreshPending: update.refreshPending,
						generation: update.generation,
					},
					"push",
				),
			toggleFastMode: async () => get().setModelSpeed(get().fastModeEnabled ? "standard" : "fast"),
			setModelSpeed: async speed => {
				if (speed === "ultrafast" && !get().fastModeUltrafastSupported) return;
				const seq = ++speedSeq;
				const epoch = resetEpoch;
				const model = get().model;
				const res = await command({
					type: "set_fast_mode",
					enabled: speed !== "standard",
					...(speed === "ultrafast" ? { ultrafast: true } : {}),
				});
				if (epoch !== resetEpoch || seq !== speedSeq) return;
				if (res.success) {
					if (get().model?.id !== model?.id || get().model?.provider !== model?.provider) return;
					const data = res.data as { enabled?: boolean; active?: boolean; ultrafast?: boolean } | undefined;
					set({
						fastModeEnabled: data?.enabled ?? false,
						fastModeActive: data?.active ?? false,
						fastModeUltrafast: data?.ultrafast === true,
					});
				} else {
					toast({ variant: "error", title: translate("model.fastMode"), message: res.error });
				}
			},
			reset: () => {
				catalogPushSeq = 0;
				resetEpoch += 1;
				speedSeq += 1;
				set(initialState);
			},
		};
	});

export type CustomProvidersLoadStatus = "idle" | "loaded" | "error";

export interface CustomProvidersStore {
	/** Global `models.yml` custom provider entries shared across all tabs (#132). */
	configs: CustomProviderView[];
	status: CustomProvidersLoadStatus;
	setConfigs: (configs: CustomProviderView[]) => void;
	markError: () => void;
	reset: () => void;
}

export const useCustomProvidersStore = create<CustomProvidersStore>(set => ({
	configs: [],
	status: "idle",
	setConfigs: configs => set({ configs, status: "loaded" }),
	markError: () => set(state => (state.status === "loaded" ? state : { status: "error" })),
	reset: () => set({ configs: [], status: "idle" }),
}));

const defaultModelStore = createModelStore();
const baseDefaultReset = defaultModelStore.getState().reset;
defaultModelStore.setState({
	reset: () => {
		baseDefaultReset();
		useCustomProvidersStore.getState().reset();
	},
});
export const useModelStore = createScopedStoreHook("model", defaultModelStore);
