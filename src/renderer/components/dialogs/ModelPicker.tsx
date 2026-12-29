import { useTabRpc } from "../../lib/tab-rpc";
/**
 * Model picker: provider groups as collapsible dropdowns with search, auth
 * status from login providers, current model highlighted. Selection calls
 * set_model.
 */

import {
	AtSign,
	Check,
	ChevronRight,
	ClipboardCheck,
	Clock,
	Cpu,
	Film,
	GitCompareArrows,
	History,
	Layers,
	Plus,
	Search,
	Star,
	TestTube2,
	TriangleAlert,
	Volume2,
	Zap,
} from "lucide-react";
import {
	type CSSProperties,
	type KeyboardEvent as ReactKeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { StoreApi } from "zustand/vanilla";
import type {
	ActiveModelPreset,
	LoginProvider,
	ModelInfo,
	ModelRoleEntry,
	RpcModelPickerResult,
	RpcModelPickerRole,
	RpcModelPickerRow,
	ThinkingLevel,
} from "../../../shared/rpc-types";
import { applyModelInfo, hydrateTabSession, refreshModelState } from "../../hooks/use-rpc-events";
import { prefillComposer } from "../../lib/command-registry";
import { describeError, describeProviderError } from "../../lib/errors";
import { cx, formatDuration, formatTokens } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { IS_MAC } from "../../lib/keymap";
import { formatCost as formatModelRate } from "../../lib/model-cost";
import { useNowTick } from "../../lib/now-tick";
import {
	extractPickerRecentRows,
	hasExplicitDefaultRole,
	loadRecentModels,
	MAX_RECENT_MODELS,
	type RecentModelRef,
	rememberRecentModel,
	resolveRecentModels,
} from "../../lib/recent-models";
import { getWorkspaceModelCatalog, type ModelStore, useModelStore } from "../../stores/model";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId, useSessionRuntime } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Spinner } from "../common";

export type ModelPickerSpeed = "standard" | "fast" | "ultrafast" | "slow";

const DEFAULT_MODEL_SHORTCUT = IS_MAC ? "⌥D" : "Alt+D";

const SPEED_SUFFIX_RE = /^(.*?):(fast|std|standard|ultra|ultrafast|slow|flex)$/i;

/**
 * Parse an optional trailing `:fast` / `:std` / `:ultra` / `:slow` speed suffix
 * from the model picker query (mirrors TUI `/model <query>:<speed>` syntax).
 */
export function parseModelPickerQuery(raw: string): { filter: string; speed: ModelPickerSpeed | null } {
	const trimmed = raw.trim();
	const match = SPEED_SUFFIX_RE.exec(trimmed);
	if (!match) return { filter: trimmed, speed: null };
	const suffix = match[2]!.toLowerCase();
	const speed: ModelPickerSpeed =
		suffix === "fast"
			? "fast"
			: suffix === "ultra" || suffix === "ultrafast"
				? "ultrafast"
				: suffix === "slow" || suffix === "flex"
					? "slow"
					: "standard";
	return { filter: match[1]!.trim(), speed };
}

function modelSpeedTiers(model: ModelInfo): ModelPickerSpeed[] {
	const tiers = model.serviceTiers;
	if (!tiers || tiers.length === 0) return [];
	const out: ModelPickerSpeed[] = ["standard"];
	if (tiers.includes("priority")) out.push("fast");
	if (tiers.includes("ultrafast")) out.push("ultrafast");
	if (tiers.includes("flex")) out.push("slow");
	return out.length > 1 ? out : [];
}

function modelTrigger(tabId: string | null | undefined): HTMLButtonElement | undefined {
	return Array.from(document.querySelectorAll<HTMLButtonElement>("[data-model-picker-trigger]")).find(
		button => button.dataset.modelPickerTrigger === (tabId ?? "") && button.getClientRects().length > 0,
	);
}

let persistedExpandedProviders: ReadonlySet<string> = new Set();
let persistedRecentExpanded = true;

export function ModelPicker() {
	const open = useUiStore(state => state.modelPickerOpen);
	if (!open) return null;
	return <ModelPickerOpen open={open} />;
}

function ModelPickerOpen({ open }: { open: boolean }) {
	const tabRpc = useTabRpc();
	const runtime = useSessionRuntime();
	const tabId = useRuntimeTabId();
	const t = useT();
	const close = useUiStore(state => state.closeModelPicker);
	const storeAvailableModels = useModelStore(state => state.availableModels);
	const storeCatalogProviders = useModelStore(state => state.providers);
	const catalogGeneration = useModelStore(state => state.catalogGeneration);
	const catalogPushCount = useModelStore(state => state.catalogPushCount);
	const cwd = useSessionStore(state => state.cwd);
	const workspaceSeed =
		storeAvailableModels.length === 0 && catalogGeneration === 0 && cwd ? getWorkspaceModelCatalog(cwd) : undefined;
	const availableModels = workspaceSeed ? workspaceSeed.models : storeAvailableModels;
	const catalogProviders =
		storeCatalogProviders.length > 0 ? storeCatalogProviders : (workspaceSeed?.providers ?? storeCatalogProviders);
	const current = useModelStore(state => state.model);
	const preferredModel = useModelStore(state => state.preferredModel);
	const now = useNowTick(open && preferredModel !== null && preferredModel.resetsAt !== undefined);
	const fastModeEnabled = useModelStore(state => state.fastModeEnabled);
	const fastModeUltrafast = useModelStore(state => state.fastModeUltrafast);
	const slowModeEnabled = useModelStore(state => state.slowModeEnabled);
	const currentSpeedTier: ModelPickerSpeed = fastModeEnabled
		? fastModeUltrafast
			? "ultrafast"
			: "fast"
		: slowModeEnabled
			? "slow"
			: "standard";
	const refreshAvailableModels = useModelStore(state => state.refreshAvailableModels);
	const refreshProviders = useModelStore(state => state.refreshProviders);
	const openProviders = useUiStore(state => state.openProviders);
	const openModelRoles = useUiStore(state => state.openModelRoles);
	const openModelCompare = useUiStore(state => state.openModelCompare);
	const openBenchmark = useUiStore(state => state.openBenchmark);
	// Live session usage: models whose window is smaller render with an
	// over-context warning and compact-first on pick (TUI markOverContext parity).
	const contextUsage = useSessionStore(state => state.contextUsage);
	const collabGuest = useSessionStore(state => state.collab?.role === "guest");
	const sidecarReady = useSessionStore(state => state.status) === "ready";
	const modelPresets = useSessionStore(state => state.modelPresets);

	const [query, setQuery] = useState("");
	const [providers, setProviders] = useState<LoginProvider[]>([]);
	const currentTabKey = tabId ?? "__default__";
	const [switchingByTab, setSwitchingByTab] = useState<Record<string, string>>({});
	const switching = switchingByTab[currentTabKey] ?? null;
	const [settingDefault, setSettingDefault] = useState<string | null>(null);
	const [applyingPreset, setApplyingPreset] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [activeIndex, setActiveIndex] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const restoreFocus = useRef<HTMLElement | null>(null);
	const [position, setPosition] = useState<CSSProperties>();
	const listboxId = useId();
	/** Providers the user opened; persists across picker opens. */
	const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string>>(() => persistedExpandedProviders);
	/** While searching every matching provider is open; these were closed for the current query. */
	const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(() => new Set());
	/** Top Recent group starts expanded and stays user-toggleable. */
	const [recentExpanded, setRecentExpanded] = useState(() => persistedRecentExpanded);
	/** Core `get_model_picker` Recent block (`null` when sidecar lacks the command → localStorage fallback). */
	const [pickerRecentRows, setPickerRecentRows] = useState<RpcModelPickerRow[] | null>(null);
	/** Role chips per `provider/id` returned by Core `get_model_picker`. */
	const [rolesByKey, setRolesByKey] = useState<ReadonlyMap<string, RpcModelPickerRole[]>>(() => new Map());
	/** Fallback recent list in localStorage when running against an older sidecar. */
	const [fallbackRecent, setFallbackRecent] = useState<RecentModelRef[]>(loadRecentModels);
	/** Live `@role` quick-role search results from Core `get_model_picker`. */
	const [roleSearch, setRoleSearch] = useState<{
		query: string;
		rows: RpcModelPickerRow[];
		loading: boolean;
	} | null>(null);

	const requestVersion = useRef(0);
	const roleSearchVersion = useRef(0);
	const seenCatalogGenRef = useRef(catalogGeneration);
	const seenCatalogPushCountRef = useRef(catalogPushCount);
	const ownCatalogRefreshVersionRef = useRef(0);
	const switchingTabsRef = useRef(new Set<string>());
	const settingDefaultRef = useRef(false);
	const applyingPresetRef = useRef(false);

	useEffect(() => {
		void tabId;
		setPickerRecentRows(null);
		setRolesByKey(new Map());
	}, [tabId]);

	const dismiss = useCallback(() => {
		if (!useUiStore.getState().modelPickerOpen) return;
		close();
		restoreFocus.current?.focus({ preventScroll: true });
	}, [close]);

	useLayoutEffect(() => {
		if (!open) return;
		const anchor = modelTrigger(tabId);
		const fallback = document.querySelector<HTMLElement>(".omp-workspace-main");
		const composer = anchor?.closest(".omp-composer-box");
		restoreFocus.current = anchor ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
		const place = () => {
			const rect = anchor?.getBoundingClientRect();
			const workspace = fallback?.getBoundingClientRect();
			const viewportW = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
			const viewportH = Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 768;
			const width = Math.min(480, Math.max(0, viewportW - 24));
			const left = Math.max(12, Math.min(rect?.left ?? (workspace?.left ?? 0) + 16, viewportW - width - 12));
			const above = (composer?.getBoundingClientRect().top ?? rect?.top ?? viewportH - 60) - 8;
			const below = (rect?.bottom ?? 0) + 8;
			const spaceAbove = above - 12;
			const spaceBelow = viewportH - below - 12;
			setPosition(
				spaceAbove >= 200 || spaceAbove >= spaceBelow
					? { left, width, bottom: viewportH - above, maxHeight: Math.min(400, spaceAbove) }
					: { left, width, top: below, maxHeight: Math.min(400, spaceBelow) },
			);
		};
		const closeOutside = (event: PointerEvent | FocusEvent) => {
			const target = event.target;
			if (target instanceof Node && (panelRef.current?.contains(target) || anchor?.contains(target))) return;
			close();
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || isImeKeyEvent(event)) return;
			event.preventDefault();
			dismiss();
		};
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		if (fallback) observer?.observe(fallback);
		if (composer) observer?.observe(composer);
		place();
		window.addEventListener("resize", place);
		document.addEventListener("pointerdown", closeOutside);
		document.addEventListener("focusin", closeOutside);
		document.addEventListener("keydown", onEscape);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", place);
			document.removeEventListener("pointerdown", closeOutside);
			document.removeEventListener("focusin", closeOutside);
			document.removeEventListener("keydown", onEscape);
		};
	}, [close, dismiss, open, tabId]);

	const resolveScopedModelStore = useCallback(
		() =>
			(runtime?.stores.get("model") as StoreApi<ModelStore> | undefined) ??
			(tabId ? sessionRuntimeStore<ModelStore>(tabId, "model") : null) ??
			useModelStore,
		[runtime, tabId],
	);

	const applyPickerBrowseData = useCallback(
		(result: RpcModelPickerResult | undefined, fallback: readonly RecentModelRef[]) => {
			if (!result || !Array.isArray(result.rows)) {
				setPickerRecentRows(null);
				setRolesByKey(new Map());
				return;
			}
			if (result.preferredModel !== undefined) {
				resolveScopedModelStore()
					.getState()
					.setPreferredModel(result.preferredModel ?? null);
			}
			setPickerRecentRows(extractPickerRecentRows(result, fallback, MAX_RECENT_MODELS));
			const nextRoles = new Map<string, RpcModelPickerRole[]>();
			for (const row of result.rows) {
				if (row.roles && row.roles.length > 0) {
					nextRoles.set(`${row.provider}/${row.id}`, row.roles);
				}
			}
			setRolesByKey(nextRoles);
		},
		[resolveScopedModelStore],
	);

	const refreshPickerMetadata = useCallback(
		async (expectedVersion: number) => {
			if (!sidecarReady || collabGuest || expectedVersion !== requestVersion.current) return;
			try {
				const res = await tabRpc.getModelPicker("", 1000);
				if (expectedVersion !== requestVersion.current) return;
				if (res.success) {
					applyPickerBrowseData(res.data as RpcModelPickerResult | undefined, loadRecentModels());
				}
			} catch {
				// Best-effort refresh; keep existing roles/recent rows.
			}
		},
		[applyPickerBrowseData, collabGuest, sidecarReady, tabRpc],
	);

	/** Login flows are the picker's own concern, but the model list is shared
	 * catalog state: it commits through the store's generation guard, so a
	 * `model_catalog_update` that lands mid-read can never be reverted by this
	 * response. `forceRefresh` belongs to the retry path, where the user is
	 * disputing what the list shows. */
	const load = useCallback(
		async (forceRefresh: boolean, failedCopy?: string): Promise<void> => {
			const version = ++requestVersion.current;
			const modelStore = resolveScopedModelStore();
			if (cwd) {
				modelStore.getState().bindWorkspaceCwd(cwd);
			}
			const hasCachedModels = modelStore.getState().availableModels.length > 0;
			setLoading(!hasCachedModels);
			setError(null);
			if (!sidecarReady) {
				setError(t("modelPicker.notConnected"));
				setLoading(false);
				return;
			}
			const knownProviderIds = new Set(modelStore.getState().providers.map(item => item.id));
			const needsProviderRefresh =
				forceRefresh ||
				knownProviderIds.size === 0 ||
				modelStore.getState().availableModels.some(model => !knownProviderIds.has(model.provider));
			const providersPromise = tabRpc.getLoginProviders();
			ownCatalogRefreshVersionRef.current = version;
			const modelsPromise = needsProviderRefresh
				? refreshProviders(forceRefresh).catch(() => refreshAvailableModels(forceRefresh))
				: refreshAvailableModels(forceRefresh);
			const pickerPromise = collabGuest ? Promise.resolve(null) : tabRpc.getModelPicker("", 1000);

			// Commit each RPC incrementally so cached models paint on frame 0 and a slow
			// login-provider or recent/roles query never blanks or stalls the list (#142).
			// Record the catalog generation committed by `load()`'s own refresh so the
			// external `model_catalog_update` watcher does not fire a duplicate `get_model_picker`.
			void modelsPromise
				.then(() => {
					if (version !== requestVersion.current) return;
					seenCatalogGenRef.current = modelStore.getState().catalogGeneration;
					if (modelStore.getState().availableModels.length > 0) {
						setLoading(false);
					}
				})
				.catch(() => {})
				.finally(() => {
					if (ownCatalogRefreshVersionRef.current === version) {
						seenCatalogGenRef.current = modelStore.getState().catalogGeneration;
						ownCatalogRefreshVersionRef.current = 0;
					}
				});

			void providersPromise
				.then(res => {
					if (version !== requestVersion.current) return;
					if (res.success) {
						const data = res.data as { providers?: LoginProvider[] } | undefined;
						setProviders(data?.providers ?? []);
					}
				})
				.catch(() => {});

			if (!collabGuest) {
				void pickerPromise
					.then(res => {
						if (version !== requestVersion.current) return;
						if (res?.success) {
							applyPickerBrowseData(res.data as RpcModelPickerResult | undefined, loadRecentModels());
						} else if (res && /unknown command/i.test(res.error ?? "")) {
							setPickerRecentRows(null);
							setRolesByKey(new Map());
						}
					})
					.catch(() => {
						// Keep warm recent/role metadata across transient RPC hiccups;
						// fresh opens start at null so older sidecars still fall back cleanly.
					});
			} else {
				setPickerRecentRows(null);
				setRolesByKey(new Map());
			}

			const [providersResult, modelsResult] = await Promise.allSettled([providersPromise, modelsPromise]);
			if (version !== requestVersion.current) return;
			setLoading(false);
			const providersOk = providersResult.status === "fulfilled" && providersResult.value.success;
			if (providersOk || modelsResult.status === "fulfilled" || modelStore.getState().availableModels.length > 0) {
				return;
			}
			const reason = (settled: PromiseSettledResult<unknown>): string | null => {
				if (settled.status === "rejected") {
					return describeProviderError(settled.reason);
				}
				const failure = (settled.value as { error?: string } | undefined)?.error;
				return failure ? describeProviderError(failure) : null;
			};
			setError(failedCopy ?? reason(providersResult) ?? reason(modelsResult) ?? t("modelPicker.notResponding"));
		},
		[
			applyPickerBrowseData,
			collabGuest,
			cwd,
			refreshAvailableModels,
			refreshProviders,
			resolveScopedModelStore,
			sidecarReady,
			t,
			tabRpc,
		],
	);

	useEffect(() => {
		if (!open) return undefined;
		setQuery("");
		setSearchCollapsed(new Set());
		setRoleSearch(null);
		setSettingDefault(null);
		setApplyingPreset(null);
		setActiveIndex(0);
		setFallbackRecent(loadRecentModels());
		// The current model's provider always opens with the picker. Read via
		// getState so a model switch while open does not re-run this effect.
		const modelStore = resolveScopedModelStore();
		const currentProvider = modelStore.getState().model?.provider;
		if (currentProvider) {
			setExpandedProviders(prev => {
				if (prev.has(currentProvider)) return prev;
				const next = new Set(prev).add(currentProvider);
				persistedExpandedProviders = next;
				return next;
			});
		}
		requestAnimationFrame(() => inputRef.current?.focus());
		void load(false);
		return () => {
			requestVersion.current++;
			roleSearchVersion.current++;
		};
	}, [open, load, resolveScopedModelStore]);

	// When a background `model_catalog_update` lands while the picker is open,
	// refresh picker metadata (recent/role badges) without flashing the list.
	useEffect(() => {
		const isExternalPush = catalogPushCount !== seenCatalogPushCountRef.current;
		seenCatalogPushCountRef.current = catalogPushCount;
		if (catalogGeneration === seenCatalogGenRef.current && !isExternalPush) return;
		seenCatalogGenRef.current = catalogGeneration;
		if (!open) return;
		if (!isExternalPush && ownCatalogRefreshVersionRef.current === requestVersion.current) return;
		void refreshPickerMetadata(requestVersion.current);
	}, [catalogGeneration, catalogPushCount, open, refreshPickerMetadata]);

	const authByProvider = useMemo(() => {
		const map = new Map<string, LoginProvider>();
		const record = (key: string, candidate: LoginProvider) => {
			const existing = map.get(key);
			if (!existing) {
				map.set(key, candidate);
				return;
			}
			if (candidate.authenticated && !existing.authenticated) {
				map.set(key, candidate);
				return;
			}
			if (candidate.authenticated === existing.authenticated) {
				if (candidate.id === key && existing.id !== key) {
					map.set(key, candidate);
				} else if (!existing.available && candidate.available) {
					map.set(key, candidate);
				}
			}
		};
		for (const provider of providers) {
			record(provider.id, provider);
			if (provider.storeCredentialsAs) {
				record(provider.storeCredentialsAs, provider);
			}
		}
		return map;
	}, [providers]);

	const providerLabelById = useMemo(() => {
		const map = new Map<string, string>();
		for (const provider of catalogProviders) {
			if (provider.name?.trim()) map.set(provider.id, provider.name.trim());
		}
		for (const [key, login] of authByProvider) {
			if (!map.has(key) && login.name?.trim()) map.set(key, login.name.trim());
		}
		return map;
	}, [authByProvider, catalogProviders]);

	const availableModelsByKey = useMemo(() => {
		const map = new Map<string, ModelInfo>();
		for (const model of availableModels) map.set(`${model.provider}/${model.id}`, model);
		return map;
	}, [availableModels]);

	const roleQuery = useMemo(() => {
		if (collabGuest) return null;
		const trimmed = query.trim();
		return trimmed.startsWith("@") ? trimmed : null;
	}, [collabGuest, query]);

	// Live `@` quick-role lookup via Core `get_model_picker`, generation-guarded.
	useEffect(() => {
		void catalogGeneration;
		const version = ++roleSearchVersion.current;
		if (!open || roleQuery === null || !sidecarReady || collabGuest) {
			setRoleSearch(null);
			return () => {
				roleSearchVersion.current++;
			};
		}
		setRoleSearch(prev => ({ query: roleQuery, rows: prev?.rows ?? [], loading: true }));
		const timer = window.setTimeout(
			() => {
				tabRpc
					.getModelPicker(roleQuery, 30)
					.then(res => {
						if (roleSearchVersion.current !== version) return;
						const data = res.success ? (res.data as RpcModelPickerResult | undefined) : undefined;
						setRoleSearch({
							query: roleQuery,
							rows: Array.isArray(data?.rows) ? data.rows : [],
							loading: false,
						});
					})
					.catch(() => {
						if (roleSearchVersion.current === version) {
							setRoleSearch({ query: roleQuery, rows: [], loading: false });
						}
					});
			},
			roleQuery === "@" ? 0 : 60,
		);
		return () => {
			clearTimeout(timer);
			roleSearchVersion.current++;
		};
	}, [catalogGeneration, collabGuest, open, roleQuery, sidecarReady, tabRpc]);

	const parsedQuery = useMemo(() => parseModelPickerQuery(query), [query]);

	const groups = useMemo(() => {
		if (roleQuery !== null) return [];
		const q = parsedQuery.filter.toLowerCase();
		const wantedSpeed = parsedQuery.speed;
		const filtered = availableModels.filter(model => {
			if (wantedSpeed === "fast" && !model.serviceTiers?.includes("priority")) return false;
			if (wantedSpeed === "ultrafast" && !model.serviceTiers?.includes("ultrafast")) return false;
			if (wantedSpeed === "slow" && !model.serviceTiers?.includes("flex")) return false;
			const providerLabel = providerLabelById.get(model.provider);
			return (
				q.length === 0 ||
				model.id.toLowerCase().includes(q) ||
				model.provider.toLowerCase().includes(q) ||
				providerLabel?.toLowerCase().includes(q) ||
				model.name?.toLowerCase().includes(q) ||
				model.description?.toLowerCase().includes(q)
			);
		});
		const map = new Map<string, typeof filtered>();
		for (const model of filtered) {
			const list = map.get(model.provider) ?? [];
			list.push(model);
			map.set(model.provider, list);
		}
		return [...map.entries()].sort(([a], [b]) =>
			(providerLabelById.get(a) ?? a).localeCompare(providerLabelById.get(b) ?? b),
		);
	}, [availableModels, parsedQuery, providerLabelById, roleQuery]);

	const searching = roleQuery !== null || parsedQuery.filter.length > 0 || parsedQuery.speed !== null;

	const recentModels = useMemo(() => {
		if (searching || collabGuest) return [];
		return resolveRecentModels(availableModels, pickerRecentRows, fallbackRecent, MAX_RECENT_MODELS);
	}, [availableModels, collabGuest, fallbackRecent, pickerRecentRows, searching]);

	const activeRoleRows = useMemo(() => {
		if (roleQuery === null || !roleSearch) return [];
		return roleSearch.rows;
	}, [roleQuery, roleSearch]);
	const roleRowsStale =
		roleQuery !== null &&
		sidecarReady &&
		(roleSearch === null || roleSearch.loading || roleSearch.query !== roleQuery);

	const openProviderSet = useMemo(
		() =>
			new Set(
				groups
					.map(([provider]) => provider)
					.filter(provider => (searching ? !searchCollapsed.has(provider) : expandedProviders.has(provider))),
			),
		[expandedProviders, groups, searchCollapsed, searching],
	);

	const toggleProvider = (provider: string) => {
		const toggle = (prev: ReadonlySet<string>): ReadonlySet<string> => {
			const next = new Set(prev);
			if (!next.delete(provider)) next.add(provider);
			return next;
		};
		if (searching) {
			setSearchCollapsed(toggle);
		} else {
			setExpandedProviders(prev => {
				const next = toggle(prev);
				persistedExpandedProviders = next;
				return next;
			});
		}
	};

	// Flat row order over open groups (Recent → provider groups, or `@` quick roles) for keyboard navigation.
	const flatOptions = useMemo(() => {
		if (roleQuery !== null) {
			return activeRoleRows.map(row => ({
				provider: row.provider,
				modelId: row.id,
				key: `role:${row.role ?? `${row.provider}/${row.id}`}`,
				role: row.role,
				thinkingLevel: row.thinkingLevel,
			}));
		}
		const recentOpts =
			recentExpanded && recentModels.length > 0
				? recentModels.map(({ model }) => ({
						provider: model.provider,
						modelId: model.id,
						key: `recent:${model.provider}/${model.id}`,
						role: undefined as string | undefined,
						thinkingLevel: undefined as ThinkingLevel | "auto" | undefined,
					}))
				: [];
		const providerOpts = groups
			.filter(([provider]) => openProviderSet.has(provider))
			.flatMap(([provider, models]) =>
				models.map(model => ({
					provider,
					modelId: model.id,
					key: `${provider}/${model.id}`,
					role: undefined as string | undefined,
					thinkingLevel: undefined as ThinkingLevel | "auto" | undefined,
				})),
			);
		return [...recentOpts, ...providerOpts];
	}, [activeRoleRows, groups, openProviderSet, recentExpanded, recentModels, roleQuery]);
	const indexByKey = useMemo(() => new Map(flatOptions.map((option, index) => [option.key, index])), [flatOptions]);

	// Clamp the highlight when the visible list shrinks (search, reload).
	useEffect(() => {
		setActiveIndex(index => Math.min(index, Math.max(0, flatOptions.length - 1)));
	}, [flatOptions.length]);

	useEffect(() => {
		listRef.current?.querySelector(`[data-option-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	const isOverContext = (model: ModelInfo): boolean => {
		const tokens = contextUsage?.tokens ?? 0;
		const contextWindow = model.contextWindow ?? 0;
		return tokens > 0 && contextWindow > 0 && tokens > contextWindow;
	};

	const select = async (
		provider: string,
		modelId: string,
		speedOverride?: ModelPickerSpeed | null,
		roleOptions?: { role?: string; thinkingLevel?: ThinkingLevel | "auto" },
		optionKeyOverride?: string,
	) => {
		const originTabKey = currentTabKey;
		if (!sidecarReady || switchingTabsRef.current.has(originTabKey) || switching !== null) return;
		const version = requestVersion.current;
		const key = optionKeyOverride ?? `${provider}/${modelId}`;
		const desiredSpeed = speedOverride ?? (roleQuery === null ? parsedQuery.speed : null);
		switchingTabsRef.current.add(originTabKey);
		setSwitchingByTab(prev => ({ ...prev, [originTabKey]: key }));
		try {
			// TUI parity: picking a model whose context window is smaller than the
			// live session usage compacts with the CURRENT model first, then
			// switches. The row carries the over-context warning before the pick.
			const target = availableModels.find(m => m.provider === provider && m.id === modelId);
			const overContext = !collabGuest && target !== undefined && isOverContext(target);
			if (overContext) {
				const compactRes = await tabRpc.compact();
				if (!compactRes.success) {
					toast({ variant: "error", title: t("modelPicker.compactFailed"), message: compactRes.error });
					return;
				}
				toast({ variant: "info", message: t("modelPicker.compactedSwitching") });
			}
			const response =
				roleOptions?.role !== undefined || roleOptions?.thinkingLevel !== undefined
					? await tabRpc.setModel(provider, modelId, roleOptions)
					: await tabRpc.setModel(provider, modelId);
			if (!response.success) {
				toast({ variant: "error", title: t("modelPicker.failed"), message: response.error });
				return;
			}
			setFallbackRecent(rememberRecentModel(provider, modelId));
			if (desiredSpeed === "slow") {
				const fastRes = await tabRpc.setFastMode(false);
				if (!fastRes.success) {
					toast({ variant: "warning", title: t("modelPicker.failed"), message: fastRes.error });
				}
				const slowRes = await tabRpc.setSlowMode(true);
				if (!slowRes.success) {
					toast({ variant: "warning", title: t("modelPicker.failed"), message: slowRes.error });
				}
			} else if (desiredSpeed === "standard") {
				const fastRes = await tabRpc.setFastMode(false);
				if (!fastRes.success) {
					toast({ variant: "warning", title: t("modelPicker.failed"), message: fastRes.error });
				}
				const slowRes = await tabRpc.setSlowMode(false);
				if (!slowRes.success) {
					toast({ variant: "warning", title: t("modelPicker.failed"), message: slowRes.error });
				}
			} else if (desiredSpeed) {
				// Clear global Anthropic Slow Mode before arming Fast/UltraFast so both cannot stay on.
				const slowRes = await tabRpc.setSlowMode(false);
				if (!slowRes.success) {
					toast({ variant: "warning", title: t("modelPicker.failed"), message: slowRes.error });
				}
				const fastRes = await tabRpc.setFastMode(true, desiredSpeed === "ultrafast" ? true : undefined);
				if (!fastRes.success) {
					toast({ variant: "warning", title: t("modelPicker.failed"), message: fastRes.error });
				}
			}
			// The response carries the sidecar's live model. Applying it here covers
			// the switch that emits no model_changed at all — re-picking the current
			// model is a server-side no-op, so the event channel can never heal a
			// stale label.
			if (tabId) {
				applyModelInfo(response.data, tabId);
				if (overContext) await hydrateTabSession(tabId);
				else void refreshModelState(tabId);
			}
			if (version === requestVersion.current) dismiss();
		} catch (cause) {
			toast({ variant: "error", title: t("modelPicker.failed"), message: describeError(cause) });
		} finally {
			switchingTabsRef.current.delete(originTabKey);
			setSwitchingByTab(prev => {
				if (!(originTabKey in prev)) return prev;
				const { [originTabKey]: _removed, ...rest } = prev;
				return rest;
			});
		}
	};

	const setAsDefault = async (model: ModelInfo) => {
		if (!sidecarReady || collabGuest || settingDefaultRef.current || settingDefault !== null) return;
		const version = requestVersion.current;
		const key = `${model.provider}/${model.id}`;
		settingDefaultRef.current = true;
		setSettingDefault(key);
		try {
			// Preserve any compatible saved thinking level on `default` (matching DefaultModelSetting),
			// and warn explicitly if the target model does not support the previously saved level.
			let thinkingToSend: ThinkingLevel | "auto" | undefined;
			let droppedLevel: ThinkingLevel | "auto" | undefined;
			try {
				const rolesRes = await tabRpc.getModelRoles();
				if (rolesRes.success) {
					const rolesData = rolesRes.data as { roles?: ModelRoleEntry[] } | undefined;
					const defaultRole = rolesData?.roles?.find(entry => entry.id === "default");
					const savedLevel = defaultRole?.selected?.thinkingLevel;
					if (savedLevel && savedLevel !== "inherit") {
						const candidate = defaultRole.candidates?.find(item => `${item.provider}/${item.id}` === key);
						if (candidate?.thinkingLevels?.includes(savedLevel)) {
							thinkingToSend = savedLevel;
						} else if (candidate) {
							droppedLevel = savedLevel;
						}
					}
				}
			} catch {
				// Best-effort preservation; fall through to bare selector.
			}
			const res = await tabRpc.setModelRole("default", key, thinkingToSend);
			if (!res.success) {
				toast({ variant: "error", title: t("modelRoles.failed"), message: res.error });
				return;
			}
			const receipt = res.data as { savedToPreset?: string; savedToSession?: boolean } | undefined;
			const label = model.name || model.id;
			const message = t("modelPicker.setDefaultSuccess", { model: label });
			if (receipt?.savedToPreset) {
				toast({
					variant: "info",
					title: message,
					message: t("modelRoles.presets.sessionLocalNote", { preset: receipt.savedToPreset }),
				});
			} else if (receipt?.savedToSession) {
				toast({
					variant: "info",
					title: message,
					message: t("modelRoles.sessionOnlyNote"),
				});
			} else {
				toast({ variant: "success", message });
			}
			if (droppedLevel) {
				toast({
					variant: "warning",
					message: t("modelRoles.levelDropped", {
						model: label,
						level: t(`input.thinking.name.${droppedLevel}`),
					}),
				});
			}
			if (version === requestVersion.current) {
				await refreshPickerMetadata(version);
			}
		} catch (cause) {
			toast({ variant: "error", title: t("modelRoles.failed"), message: describeError(cause) });
		} finally {
			settingDefaultRef.current = false;
			if (version === requestVersion.current) setSettingDefault(null);
		}
	};

	const applyPreset = async (name: string) => {
		if (!sidecarReady || collabGuest || applyingPresetRef.current || applyingPreset !== null || switching !== null)
			return;
		const version = requestVersion.current;
		applyingPresetRef.current = true;
		setApplyingPreset(name);
		try {
			const res =
				typeof tabRpc.applyModelPreset === "function"
					? await tabRpc.applyModelPreset(name)
					: await tabRpc.command({ type: "apply_model_preset", name });
			if (!res.success) {
				toast({ variant: "error", title: t("modelRoles.presets.failed"), message: res.error });
				return;
			}
			const data = res.data as
				| {
						kind?: string;
						message?: string;
						activeModelPreset?: ActiveModelPreset | null;
						defaultModelPreset?: string | null;
				  }
				| undefined;
			const sessionStore =
				(runtime?.stores.get("session") as StoreApi<SessionStore> | undefined) ??
				(tabId ? sessionRuntimeStore<SessionStore>(tabId, "session") : null) ??
				useSessionStore;
			const nextActive =
				data?.activeModelPreset !== undefined
					? (data.activeModelPreset?.name ?? null)
					: data?.kind === "failed"
						? (sessionStore.getState().modelPresets?.active ?? null)
						: name;
			sessionStore.setState(prev => ({
				...(data?.activeModelPreset !== undefined ? { activeModelPreset: data.activeModelPreset } : {}),
				...(data?.defaultModelPreset !== undefined ? { defaultModelPreset: data.defaultModelPreset } : {}),
				...(prev.modelPresets ? { modelPresets: { ...prev.modelPresets, active: nextActive } } : {}),
			}));
			const isWarn = Boolean(data?.kind && data.kind !== "switched");
			toast({ variant: isWarn ? "warning" : "success", message: data?.message ?? t("modelRoles.presets.applied") });
			if (tabId) void refreshModelState(tabId);
			if (version === requestVersion.current && data?.kind !== "failed") dismiss();
		} catch (cause) {
			toast({ variant: "error", title: t("modelRoles.presets.failed"), message: describeError(cause) });
		} finally {
			applyingPresetRef.current = false;
			if (version === requestVersion.current) setApplyingPreset(null);
		}
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (isImeKeyEvent(event)) return;
		if (
			event.altKey &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.shiftKey &&
			(event.code === "KeyD" || event.key.toLowerCase() === "d")
		) {
			event.preventDefault();
			if (collabGuest || roleRowsStale) return;
			const option = flatOptions[activeIndex];
			if (!option) return;
			const target = availableModelsByKey.get(`${option.provider}/${option.modelId}`);
			if (target && !hasExplicitDefaultRole(rolesByKey.get(`${target.provider}/${target.id}`))) {
				void setAsDefault(target);
			}
			return;
		}
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				setActiveIndex(index => Math.min(index + 1, Math.max(0, flatOptions.length - 1)));
				break;
			case "ArrowUp":
				event.preventDefault();
				setActiveIndex(index => Math.max(index - 1, 0));
				break;
			case "Home":
				event.preventDefault();
				setActiveIndex(0);
				break;
			case "End":
				event.preventDefault();
				setActiveIndex(Math.max(0, flatOptions.length - 1));
				break;
			case "Enter": {
				event.preventDefault();
				if (roleRowsStale) return;
				const option = flatOptions[activeIndex];
				if (option) {
					void select(
						option.provider,
						option.modelId,
						null,
						option.role !== undefined || option.thinkingLevel !== undefined
							? { role: option.role, thinkingLevel: option.thinkingLevel }
							: undefined,
						option.key,
					);
				}
				break;
			}
		}
	};

	// role="listbox" only when option rows actually render (loading / error /
	// empty states are plain status blocks, not listbox children).
	const hasAnyResults = roleQuery !== null ? activeRoleRows.length > 0 : recentModels.length > 0 || groups.length > 0;
	const showOptions = !error && !loading && hasAnyResults;

	const renderModelRow = (
		model: ModelInfo,
		optionKey: string,
		options: { showProvider?: boolean; roles?: RpcModelPickerRole[] } = {},
	) => {
		const provider = model.provider;
		const modelKey = `${provider}/${model.id}`;
		const isCurrent = current?.provider === provider && current.id === model.id;
		const optionIndex = indexByKey.get(optionKey) ?? 0;
		const isActive = optionIndex === activeIndex;
		const over = !isCurrent && isOverContext(model);
		const speedTiers = modelSpeedTiers(model);
		const roles = options.roles ?? rolesByKey.get(modelKey);
		const isExplicitDefault = hasExplicitDefaultRole(roles);
		const providerLabel = providerLabelById.get(provider) ?? provider;
		const showSubtitle =
			options.showProvider || (model.name && model.name !== model.id) || Boolean(model.description);
		return (
			<div
				key={optionKey}
				aria-selected={isCurrent}
				data-active={isActive || undefined}
				data-option-index={optionIndex}
				id={`${listboxId}-option-${optionIndex}`}
				onMouseEnter={() => setActiveIndex(optionIndex)}
				role="option"
				className={`group/row flex flex-col rounded-md transition-colors ${
					isActive ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-bg-tertiary)"
				}`}
			>
				<div className="flex min-w-0 w-full items-center">
					<button
						className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left"
						disabled={switching !== null || !sidecarReady}
						title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
						onMouseDown={event => event.preventDefault()}
						onClick={() => void select(provider, model.id, undefined, undefined, optionKey)}
						tabIndex={-1}
						type="button"
					>
						<div className="flex min-w-0 flex-1 flex-col gap-0.5">
							<div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
								<span
									className={`min-w-0 truncate text-omp-xs ${isCurrent ? "font-semibold text-(--omp-accent)" : over ? "text-(--omp-dim)" : "text-(--omp-text)"}`}
								>
									{model.name || model.id}
								</span>
								{model.isRecommended && (
									<Badge className="shrink-0 px-1.5 text-omp-xxs leading-3" variant="success">
										{t("modelPicker.badge.recommended")}
									</Badge>
								)}
								{model.isNew && (
									<Badge className="shrink-0 px-1.5 text-omp-xxs leading-3" variant="info">
										{t("modelPicker.badge.new")}
									</Badge>
								)}
								{model.isBeta && (
									<Badge className="shrink-0 px-1.5 text-omp-xxs leading-3" variant="warning">
										{t("modelPicker.badge.beta")}
									</Badge>
								)}
								{model.pricingStatus === "included" && (
									<span
										className="inline-flex shrink-0 items-baseline gap-1 text-omp-xxs"
										title={
											typeof model.cost?.input === "number" &&
											typeof model.cost?.output === "number" &&
											(model.cost.input > 0 || model.cost.output > 0)
												? `${formatModelRate(model.cost.input)} / ${formatModelRate(model.cost.output)} (${t("modelCompare.included")})`
												: t("modelCompare.included")
										}
									>
										{typeof model.cost?.input === "number" &&
											typeof model.cost?.output === "number" &&
											(model.cost.input > 0 || model.cost.output > 0) && (
												<span className="tabular-nums line-through text-(--omp-dim)">
													{formatModelRate(model.cost.input)}/{formatModelRate(model.cost.output)}
												</span>
											)}
										<Badge className="px-1.5 text-omp-xxs leading-3" variant="success">
											{t("modelCompare.included")}
										</Badge>
									</span>
								)}
								{model.input?.includes("audio") && (
									<span
										className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-px text-omp-xxs text-(--omp-muted)"
										title={t("modelPicker.badge.audioHint")}
									>
										<Volume2 aria-hidden="true" size={10} />
										<span>{t("modelPicker.badge.audio")}</span>
									</span>
								)}
								{model.input?.includes("video") && (
									<span
										className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-px text-omp-xxs text-(--omp-muted)"
										title={t("modelPicker.badge.videoHint")}
									>
										<Film aria-hidden="true" size={10} />
										<span>{t("modelPicker.badge.video")}</span>
									</span>
								)}
							</div>
							{roles && roles.length > 0 && (
								<div className="flex flex-wrap items-center gap-1">
									{roles.slice(0, 3).map(roleChip => (
										<Badge
											key={roleChip.role}
											className="shrink-0 px-1.5 text-omp-xxs leading-3"
											variant={roleChip.auto ? "muted" : "default"}
										>
											{roleChip.label}
										</Badge>
									))}
									{roles.length > 3 && (
										<Badge className="shrink-0 px-1.5 text-omp-xxs leading-3" variant="muted">
											+{roles.length - 3}
										</Badge>
									)}
								</div>
							)}
							{showSubtitle && (
								<span className="truncate text-omp-xxs text-(--omp-dim)" title={model.description}>
									{options.showProvider && <span>{providerLabel}</span>}
									{options.showProvider &&
										((model.name && model.name !== model.id) || model.description) &&
										" · "}
									{/* Only the id is code; the description is prose and stays
									    in the interface face, which carries CJK text. */}
									{model.name && model.name !== model.id && <span className="font-mono">{model.id}</span>}
									{model.name && model.name !== model.id && model.description && " · "}
									{model.description}
								</span>
							)}
						</div>
						{model.int != null && Number.isFinite(model.int) && (
							<span className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
								{t("modelPicker.intelligence", { value: Math.round(model.int) })}
							</span>
						)}
						{model.tps != null && Number.isFinite(model.tps) && model.tps > 0 && (
							<span className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
								{t("modelPicker.speed", {
									value: model.tps >= 10 ? Math.round(model.tps) : model.tps.toFixed(1),
								})}
							</span>
						)}
						{over && (
							<span
								className="flex shrink-0 items-center gap-1 text-(--omp-warning)"
								title={t("modelPicker.overContextHint", {
									current: formatTokens(contextUsage?.tokens),
									limit: formatTokens(model.contextWindow),
								})}
							>
								<TriangleAlert size={12} />
								<span className="text-omp-xxs font-medium">{t("modelPicker.overContext")}</span>
							</span>
						)}
						{switching === optionKey && <Spinner size="sm" />}
						{isCurrent && <Check className="shrink-0 text-(--omp-accent)" size={13} />}
					</button>
					{!collabGuest &&
						(isExplicitDefault ? (
							<span
								aria-label={t("modelPicker.defaultModel")}
								className="mr-2 flex size-5 shrink-0 items-center justify-center text-(--omp-accent)"
								role="img"
								title={t("modelPicker.defaultModel")}
							>
								<Star className="fill-current" size={11} />
							</span>
						) : (
							<button
								aria-label={t("modelPicker.setAsDefaultLabel", { model: model.name || model.id })}
								className={cx(
									"mr-2 flex size-5 shrink-0 items-center justify-center rounded text-(--omp-dim) transition-opacity hover:bg-(--omp-bg-tertiary) hover:text-(--omp-accent) disabled:opacity-45",
									settingDefault === modelKey
										? "opacity-100"
										: "opacity-0 group-hover/row:opacity-100 group-data-[active=true]/row:opacity-100 focus-visible:opacity-100",
								)}
								disabled={settingDefault !== null || !sidecarReady}
								onClick={event => {
									event.stopPropagation();
									void setAsDefault(model);
								}}
								onMouseDown={event => event.preventDefault()}
								tabIndex={-1}
								title={`${t("modelPicker.setAsDefault")} (${DEFAULT_MODEL_SHORTCUT})`}
								type="button"
							>
								{settingDefault === modelKey ? <Spinner size="sm" /> : <Star size={11} />}
							</button>
						))}
				</div>
				{speedTiers.length > 0 && (
					<div className="flex flex-wrap items-center gap-1 px-2.5 pb-1.5 pt-0">
						{speedTiers.map(tier => {
							const pillActive =
								parsedQuery.speed === tier ||
								(parsedQuery.speed === null && isCurrent && currentSpeedTier === tier);
							return (
								<button
									key={tier}
									type="button"
									tabIndex={-1}
									data-speed-pill={tier}
									disabled={switching !== null || !sidecarReady}
									onMouseDown={event => event.preventDefault()}
									onClick={event => {
										event.stopPropagation();
										void select(provider, model.id, tier, undefined, optionKey);
									}}
									title={t("modelPicker.pickWithSpeed", {
										model: model.name || model.id,
										speed: t(`modelPicker.speedTier.${tier}`),
									})}
									className={cx(
										"omp-pressable rounded border px-1.5 py-0.25 text-omp-xxs font-medium transition-colors",
										pillActive
											? "border-(--omp-border-accent) bg-(--omp-selected-bg) text-(--omp-accent)"
											: "border-(--omp-border-muted) text-(--omp-dim) hover:border-(--omp-border-accent) hover:text-(--omp-text)",
									)}
								>
									{t(`modelPicker.speedTier.${tier}`)}
								</button>
							);
						})}
					</div>
				)}
			</div>
		);
	};

	if (!open) return null;
	return createPortal(
		<div
			aria-label={t("modelPicker.searchLabel")}
			className="omp-pop-in fixed z-[100] flex flex-col overflow-hidden rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) shadow-(--omp-shadow-md)"
			id="omp-model-picker"
			ref={panelRef}
			role="region"
			style={position ?? { visibility: "hidden" }}
		>
			<div className="flex min-h-0 flex-col">
				<div className="flex items-center gap-2.5 border-b border-(--omp-border-muted) px-3.5 py-2.5">
					<Search className="shrink-0 text-(--omp-dim)" size={14} />
					<input
						aria-activedescendant={
							showOptions && flatOptions.length > 0 ? `${listboxId}-option-${activeIndex}` : undefined
						}
						aria-controls={listboxId}
						aria-expanded={showOptions}
						aria-label={t("modelPicker.searchLabel")}
						className="min-w-0 flex-1 bg-transparent text-omp-md text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
						onChange={event => {
							setQuery(event.target.value);
							setSearchCollapsed(new Set());
							setActiveIndex(0);
						}}
						onKeyDown={onKeyDown}
						placeholder={collabGuest ? t("modelPicker.searchLabel") : t("modelPicker.placeholder")}
						ref={inputRef}
						role="combobox"
						value={query}
					/>
					{roleQuery === null && parsedQuery.speed && (
						<Badge variant="info" className="shrink-0 font-mono text-omp-xxs">
							{(parsedQuery.speed === "fast" || parsedQuery.speed === "ultrafast") && <Zap size={10} />}
							{t(`modelPicker.speedTier.${parsedQuery.speed}`)}
						</Badge>
					)}
				</div>
				{preferredModel && (
					<div
						data-preferred-model-banner=""
						className="flex items-center gap-2 border-b border-(--omp-border-muted) px-3.5 py-1.5 text-omp-xxs text-(--omp-muted)"
					>
						<Clock aria-hidden="true" size={11} className="shrink-0 text-(--omp-accent)" />
						<span className="min-w-0 flex-1 truncate">
							{t(
								preferredModel.returns === false
									? "modelPicker.preferredBannerManual"
									: "modelPicker.preferredBanner",
								{ model: preferredModel.selector },
							)}
							{preferredModel.returns !== false &&
							preferredModel.resetsAt !== undefined &&
							preferredModel.resetsAt > now
								? ` · ${t("modelPicker.preferredBannerResetsIn", {
										duration: formatDuration(preferredModel.resetsAt - now),
									})}`
								: ""}
						</span>
					</div>
				)}
				{modelPresets && modelPresets.names.length > 0 && (
					<div
						data-model-presets-bar=""
						className="flex items-center gap-1.5 overflow-x-auto border-b border-(--omp-border-muted) px-3.5 py-1.5"
					>
						<span className="shrink-0 text-omp-xxs font-semibold text-(--omp-dim)">
							{t("modelPicker.presetsHeading")}
						</span>
						<div
							aria-label={t("modelPicker.presetsHeading")}
							className="flex min-w-0 flex-wrap items-center gap-1"
							role="group"
						>
							{modelPresets.names.map(name => {
								const isActive = modelPresets.active === name;
								const isApplying = applyingPreset === name;
								return (
									<button
										key={name}
										aria-pressed={isActive}
										data-model-preset={name}
										disabled={collabGuest || !sidecarReady || applyingPreset !== null || switching !== null}
										onClick={() => void applyPreset(name)}
										onMouseDown={event => event.preventDefault()}
										title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
										type="button"
										className={cx(
											"omp-pressable inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-omp-xxs font-medium transition-colors disabled:opacity-50",
											isActive
												? "border-(--omp-border-accent) bg-(--omp-selected-bg) text-(--omp-accent)"
												: "border-(--omp-border-muted) text-(--omp-muted) hover:border-(--omp-border-accent) hover:text-(--omp-text)",
										)}
									>
										{isApplying && <Spinner size="sm" />}
										{isActive && !isApplying && <Check aria-hidden="true" size={10} />}
										<span>{name}</span>
									</button>
								);
							})}
						</div>
					</div>
				)}
				<div
					className="min-h-0 flex-1 overflow-y-auto p-1.5"
					id={listboxId}
					ref={listRef}
					role={showOptions ? "listbox" : undefined}
				>
					{error ? (
						<div className="flex flex-col items-center gap-3 py-10">
							<span className="text-omp-xs text-[var(--omp-error)]">{error}</span>
							<span className="text-omp-xs text-[var(--omp-dim)]">{t("modelPicker.notRespondingHint")}</span>
							<button
								type="button"
								className="rounded-md border border-[var(--omp-border-muted)] px-3 py-1 text-omp-sm font-medium text-[var(--omp-text)] hover:bg-[var(--omp-selected-bg)]"
								onClick={() => void load(true, t("modelPicker.stillNotResponding"))}
								disabled={!sidecarReady}
								title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
							>
								{t("modelPicker.retry")}
							</button>
						</div>
					) : loading ? (
						<div className="flex items-center justify-center gap-2 py-10">
							<Spinner size="sm" />
							<span className="text-omp-xs text-(--omp-dim)">{t("modelPicker.loading")}</span>
						</div>
					) : roleQuery !== null ? (
						roleRowsStale && activeRoleRows.length === 0 ? (
							<div className="flex items-center justify-center gap-2 py-10">
								<Spinner size="sm" />
								<span className="text-omp-xs text-(--omp-dim)">{t("modelPicker.loading")}</span>
							</div>
						) : activeRoleRows.length === 0 ? (
							<div className="py-10 text-center text-omp-xs text-(--omp-dim)">
								{t("modelPicker.noMatch", { query })}
							</div>
						) : (
							<section
								aria-label={t("modelPicker.quickRoles")}
								className={cx("mb-1 transition-opacity", roleRowsStale && "opacity-60")}
								role="group"
							>
								<div className="flex items-center gap-2 px-2.5 pt-1 pb-1">
									<AtSign className="shrink-0 text-(--omp-dim)" size={10} />
									<span className="truncate text-omp-xxs font-semibold text-(--omp-dim)">
										{t("modelPicker.quickRoles")}
									</span>
									<span className="ml-auto text-omp-xxs tabular-nums text-(--omp-dim)">
										{activeRoleRows.length}
									</span>
								</div>
								<div className="mt-0.5">
									{activeRoleRows.map(row => {
										const optionKey = `role:${row.role ?? `${row.provider}/${row.id}`}`;
										const optionIndex = indexByKey.get(optionKey) ?? 0;
										const isActive = optionIndex === activeIndex;
										const modelKey = `${row.provider}/${row.id}`;
										const targetModel = availableModelsByKey.get(modelKey);
										const over =
											!row.current &&
											(row.overContext === true ||
												(targetModel !== undefined && isOverContext(targetModel)));
										const providerLabel = providerLabelById.get(row.provider) ?? row.provider;
										const roleTag = row.role ? `@${row.role}` : row.name;
										return (
											<div
												key={optionKey}
												aria-selected={Boolean(row.current)}
												data-option-index={optionIndex}
												id={`${listboxId}-option-${optionIndex}`}
												onMouseEnter={() => setActiveIndex(optionIndex)}
												role="option"
												className={cx(
													"flex flex-col rounded-md transition-colors",
													isActive ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-bg-tertiary)",
												)}
											>
												<button
													className="flex min-w-0 w-full items-center gap-2 px-2.5 py-1.5 text-left"
													disabled={switching !== null || !sidecarReady || roleRowsStale}
													onClick={() =>
														void select(
															row.provider,
															row.id,
															null,
															{
																role: row.role,
																thinkingLevel: row.thinkingLevel,
															},
															optionKey,
														)
													}
													onMouseDown={event => event.preventDefault()}
													tabIndex={-1}
													title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
													type="button"
												>
													<div className="flex min-w-0 flex-1 flex-col gap-0.5">
														<div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
															<Badge
																className="shrink-0 px-1.5 font-mono text-omp-xxs leading-3"
																variant="info"
															>
																{roleTag}
															</Badge>
															<span
																className={cx(
																	"min-w-0 truncate text-omp-xs",
																	row.current
																		? "font-semibold text-(--omp-accent)"
																		: over
																			? "text-(--omp-dim)"
																			: "text-(--omp-text)",
																)}
															>
																{row.name || row.id}
															</span>
															{row.thinkingLevel && (
																<Badge
																	className="shrink-0 px-1.5 text-omp-xxs leading-3"
																	variant="muted"
																>
																	{t(`input.thinking.name.${row.thinkingLevel}`)}
																</Badge>
															)}
															{targetModel?.pricingStatus === "included" && (
																<Badge
																	className="shrink-0 px-1.5 text-omp-xxs leading-3"
																	variant="success"
																>
																	{t("modelCompare.included")}
																</Badge>
															)}
															{targetModel?.input?.includes("audio") && (
																<span
																	role="img"
																	aria-label={t("modelPicker.badge.audioHint")}
																	className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs text-(--omp-muted)"
																	title={t("modelPicker.badge.audioHint")}
																>
																	<Volume2 aria-hidden="true" size={10} />
																</span>
															)}
															{targetModel?.input?.includes("video") && (
																<span
																	role="img"
																	aria-label={t("modelPicker.badge.videoHint")}
																	className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs text-(--omp-muted)"
																	title={t("modelPicker.badge.videoHint")}
																>
																	<Film aria-hidden="true" size={10} />
																</span>
															)}
														</div>
														<span className="truncate text-omp-xxs text-(--omp-dim)">
															{providerLabel} · <span className="font-mono">{row.id}</span>
														</span>
													</div>
													{over && (
														<span
															className="flex shrink-0 items-center gap-1 text-(--omp-warning)"
															title={t("modelPicker.overContextHint", {
																current: formatTokens(contextUsage?.tokens),
																limit: formatTokens(targetModel?.contextWindow),
															})}
														>
															<TriangleAlert size={12} />
															<span className="text-omp-xxs font-medium">
																{t("modelPicker.overContext")}
															</span>
														</span>
													)}
													{switching === optionKey && <Spinner size="sm" />}
													{row.current && <Check className="shrink-0 text-(--omp-accent)" size={13} />}
												</button>
											</div>
										);
									})}
								</div>
							</section>
						)
					) : availableModels.length === 0 ? (
						<div className="py-10 text-center text-omp-xs text-(--omp-dim)">{t("modelPicker.empty")}</div>
					) : groups.length === 0 ? (
						<div className="py-10 text-center text-omp-xs text-(--omp-dim)">
							{t("modelPicker.noMatch", { query })}
						</div>
					) : (
						<>
							{recentModels.length > 0 && (
								<section aria-label={t("modelPicker.recent")} className="mb-1" role="group">
									<div className="flex items-center gap-1 px-1 pt-1">
										<button
											aria-controls={recentExpanded ? `${listboxId}-group-recent` : undefined}
											aria-expanded={recentExpanded}
											className="omp-pressable flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-(--omp-bg-tertiary)"
											onClick={() => {
												setRecentExpanded(prev => {
													const next = !prev;
													persistedRecentExpanded = next;
													return next;
												});
												inputRef.current?.focus();
											}}
											onMouseDown={event => event.preventDefault()}
											tabIndex={-1}
											type="button"
										>
											<ChevronRight
												aria-hidden="true"
												className={cx(
													"omp-disclosure-chevron shrink-0 text-(--omp-dim)",
													recentExpanded && "rotate-90",
												)}
												size={12}
											/>
											<History className="shrink-0 text-(--omp-dim)" size={10} />
											<span className="truncate text-omp-xxs font-semibold text-(--omp-dim)">
												{t("modelPicker.recent")}
											</span>
											<span className="ml-auto text-omp-xxs tabular-nums text-(--omp-dim)">
												{recentModels.length}
											</span>
										</button>
									</div>
									{recentExpanded && (
										<div className="mt-0.5" id={`${listboxId}-group-recent`}>
											{recentModels.map(({ model, roles }) =>
												renderModelRow(model, `recent:${model.provider}/${model.id}`, {
													showProvider: true,
													roles,
												}),
											)}
										</div>
									)}
								</section>
							)}
							{groups.map(([provider, models]) => {
								const auth = authByProvider.get(provider);
								const providerLabel = providerLabelById.get(provider) ?? provider;
								const expanded = openProviderSet.has(provider);
								const groupId = `${listboxId}-group-${provider}`;
								return (
									<section aria-label={providerLabel} className="mb-1" key={provider} role="group">
										<div className="flex items-center gap-1 px-1 pt-1">
											<button
												aria-controls={expanded ? groupId : undefined}
												aria-expanded={expanded}
												className="omp-pressable flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-(--omp-bg-tertiary)"
												onMouseDown={event => event.preventDefault()}
												onClick={() => {
													toggleProvider(provider);
													inputRef.current?.focus();
												}}
												tabIndex={-1}
												title={providerLabel !== provider ? `${providerLabel} (${provider})` : provider}
												type="button"
											>
												<ChevronRight
													aria-hidden="true"
													className={cx(
														"omp-disclosure-chevron shrink-0 text-(--omp-dim)",
														expanded && "rotate-90",
													)}
													size={12}
												/>
												<Cpu className="shrink-0 text-(--omp-dim)" size={10} />
												<span className="truncate text-omp-xxs font-semibold text-(--omp-dim)">
													{providerLabel}
												</span>
												{searching && providerLabel !== provider && (
													<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim)/75">
														{provider}
													</span>
												)}
												{auth && (
													<Badge
														variant={
															auth.authenticated ? "success" : auth.available ? "warning" : "muted"
														}
													>
														{auth.authenticated
															? t("modelPicker.auth.authenticated")
															: auth.available
																? t("modelPicker.auth.notSignedIn")
																: t("modelPicker.auth.unavailable")}
													</Badge>
												)}
												{!expanded && current?.provider === provider && (
													<Check aria-hidden="true" className="shrink-0 text-(--omp-accent)" size={11} />
												)}
												<span className="ml-auto text-omp-xxs tabular-nums text-(--omp-dim)">
													{models.length}
												</span>
											</button>
											{auth?.available && !auth.authenticated && (
												<button
													type="button"
													className="rounded px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:bg-(--omp-selected-bg)"
													onClick={() => {
														close();
														openProviders();
													}}
												>
													{t("providers.login")}
												</button>
											)}
										</div>
										{expanded && (
											<div className="mt-0.5" id={groupId}>
												{models.map(model => renderModelRow(model, `${provider}/${model.id}`))}
											</div>
										)}
									</section>
								);
							})}
						</>
					)}
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-(--omp-border-muted) px-3 py-2">
					<button
						type="button"
						className="omp-pressable flex items-center gap-1.5 rounded-md px-1.5 py-1 text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						onClick={() => {
							close();
							openProviders();
						}}
					>
						<Plus aria-hidden size={13} />
						{t("modelPicker.addModels")}
					</button>
					<button
						type="button"
						className="omp-pressable flex items-center gap-1.5 rounded-md px-1.5 py-1 text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						onClick={() => {
							close();
							openModelRoles();
						}}
					>
						<Layers aria-hidden size={13} />
						{t("cmd.modelRoles")}
					</button>
					<button
						type="button"
						className="omp-pressable flex items-center gap-1.5 rounded-md px-1.5 py-1 text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						onClick={() => {
							close();
							prefillComposer("/modelpreset ");
						}}
					>
						<ClipboardCheck aria-hidden size={13} />
						{t("cmd.modelpreset")}
					</button>
					<button
						type="button"
						className="omp-pressable flex items-center gap-1.5 rounded-md px-1.5 py-1 text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						onClick={() => {
							close();
							openModelCompare();
						}}
					>
						<GitCompareArrows aria-hidden size={13} />
						{t("cmd.modelCompare")}
					</button>
					<button
						type="button"
						className="omp-pressable flex items-center gap-1.5 rounded-md px-1.5 py-1 text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						onClick={() => {
							close();
							openBenchmark();
						}}
					>
						<TestTube2 aria-hidden size={13} />
						{t("cmd.benchmark")}
					</button>
					{!collabGuest && (
						<span className="ml-auto hidden items-center gap-1 text-omp-xxs text-(--omp-dim) sm:inline-flex">
							<kbd className="rounded border border-(--omp-border-muted) px-1 py-px font-mono text-omp-xxs">
								{DEFAULT_MODEL_SHORTCUT}
							</kbd>
							<span>{t("modelPicker.defaultShortcut")}</span>
						</span>
					)}
				</div>
			</div>
		</div>,
		document.body,
	);
}
