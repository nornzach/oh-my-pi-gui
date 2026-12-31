/**
 * Searchable dropdown for model/provider references across Settings, Agent Hub,
 * Model Roles, Bot dialogs, and composer quick controls.
 *
 * Seeds options synchronously from the live model store cache on open (0ms paint)
 * while revalidating the catalog in the background, portals its floating listbox
 * to `document.body` above modal z-index layers, supports full keyboard navigation
 * (Arrow/Home/End/Enter/Escape), and permits custom patterns when `allowCustom` is true.
 */

import { Check, ChevronDown, RefreshCw, Search } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { StoreApi } from "zustand/vanilla";
import type { AvailableModelsResult, ProvidersResult } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { type ModelStore, useModelStore } from "../../stores/model";
import { useSessionRuntime } from "../../stores/session-runtime-context";
import { Spinner } from "../common";
import { isTopmostFloatingLayer, registerFloatingLayer } from "../common/dialog-layer";

export type SettingRefKind = "model" | "provider";

const EXPLICIT_MODEL_SETTING_PATHS = new Set(["prewalk.from", "prewalk.into", "prewalk.autoTarget"]);

/**
 * Classify a setting path as a model/provider reference. Conservative by
 * design: only the last path segment (plus explicit model-target settings such
 * as `prewalk.from` / `prewalk.into` / `prewalk.autoTarget`) is inspected, so
 * `model.loopGuard.*` (a namespace, and boolean/number-typed anyway) or
 * `stt.language` never match. Callers apply this to string-typed, non-secret
 * entries only.
 */
export function settingRefKind(path: string): SettingRefKind | null {
	if (EXPLICIT_MODEL_SETTING_PATHS.has(path)) return "model";
	const segment = path.slice(path.lastIndexOf(".") + 1);
	if (/model$/i.test(segment)) return "model";
	if (/provider$/i.test(segment)) return "provider";
	return null;
}

interface SelectOption {
	value: string;
	detail?: string;
	label?: string;
	disabled?: boolean;
}

type FetchState = "idle" | "loading" | "error" | "ready";

function toModelOptions(models: ReadonlyArray<{ provider?: string; id: string; name?: string }>): SelectOption[] {
	const seen = new Set<string>();
	const options: SelectOption[] = [];
	for (const model of models) {
		const value = model.provider ? `${model.provider}/${model.id}` : model.id;
		if (!value || seen.has(value)) continue;
		seen.add(value);
		options.push({
			value,
			detail: model.provider || undefined,
			label: model.name && model.name !== model.id && model.name !== value ? model.name : undefined,
		});
	}
	return options;
}

function toProviderOptions(providers: ReadonlyArray<{ id: string; name: string; disabled?: boolean }>): SelectOption[] {
	return providers.map(provider => ({
		value: provider.id,
		detail: provider.name,
		disabled: provider.disabled,
	}));
}

async function modelOptions(read: () => Promise<AvailableModelsResult>): Promise<SelectOption[]> {
	const { models } = await read();
	return toModelOptions(models);
}

async function providerOptions(read: () => Promise<ProvidersResult>): Promise<SelectOption[]> {
	const { providers } = await read();
	return toProviderOptions(providers);
}

const PANEL_WIDTH = 288;
const PANEL_MAX_HEIGHT = 264;

const ROW_CLASS =
	"flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-(--omp-bg-tertiary)";

export interface ModelValueCandidate {
	provider?: string;
	id: string;
	name?: string;
}

export interface ModelValueSelectProps {
	kind: SettingRefKind;
	/** Current committed value; "" means unset. */
	value: string;
	disabled?: boolean;
	/** Commit a new value via the row's setSetting flow ("" clears). */
	onCommit: (value: string) => void;
	/** Trigger text shown while value is "" (defaults to the unset label). */
	placeholder?: string;
	/** `field` sizes the trigger like the shared `Input`; `inline` is a borderless pill trigger. */
	size?: "compact" | "field" | "inline";
	/**
	 * Optional pre-resolved candidate pool (e.g. from `get_model_roles` or a
	 * remote Bot Host). When supplied (including an empty array), options come
	 * exclusively from this pool instead of the local sidecar's model store.
	 */
	candidates?: ReadonlyArray<ModelValueCandidate>;
	/**
	 * Optional schema-declared preset choices (e.g. `spotlight.model`'s `"default"`
	 * sentinel) prepended to the live catalog without masking live models.
	 */
	presetOptions?: ReadonlyArray<ModelValueCandidate>;
	/** Loading flag for an externally supplied `candidates` pool. */
	candidatesLoading?: boolean;
	/** Error message for an externally supplied `candidates` pool. */
	candidatesError?: string | null;
	/** Retry callback for an externally supplied `candidates` pool. */
	onRetryCandidates?: () => void;
	/** Optional explicit refresh callback (forces reload of external/remote candidates). */
	onRefreshCandidates?: () => void;
	/** True while an explicit refresh is in flight for externally supplied candidates. */
	refreshingCandidates?: boolean;
	/** When false, suppresses arbitrary free-text commits outside the candidate pool. */
	allowCustom?: boolean;
	/** Allow choosing providers flagged `disabled` (e.g. for `enabledProviders` / `auth.unpausedProviders`). */
	allowDisabledOptions?: boolean;
	/** Optional set of option values to exclude from dropdown choices (e.g. already-selected models). */
	excludeValues?: ReadonlySet<string>;
	/** Group model options under provider headers (used by `ModelRolesWindow`). */
	groupByProvider?: boolean;
	/** Optional explicit default (`""`) option shown at the top of the listbox. */
	defaultOptionLabel?: string;
	/** Optional custom label formatter for a pinned saved value outside the candidate pool. */
	savedOptionLabel?: (value: string) => string;
	/** Optional custom trigger inner content (replaces default value/placeholder span). */
	triggerContent?: ReactNode;
	/** Optional custom search input placeholder / aria-label. */
	searchPlaceholder?: string;
	/** Optional custom loading text shown while options are loading. */
	loadingLabel?: string;
	/** Optional custom empty text shown when options list is empty. */
	emptyLabel?: string;
	/** Optional data-* attributes forwarded to the trigger button. */
	triggerProps?: Record<string, string | undefined>;
	/** Optional DOM id applied to the trigger button (for `<label htmlFor>`). */
	id?: string;
	/** Optional accessible label applied to the trigger button. */
	ariaLabel?: string;
	/** Optional tooltip title applied to the trigger button. */
	title?: string;
	/** Optional extra classes on the trigger button. */
	triggerClassName?: string;
	/** Optional callback fired when open state changes. */
	onOpenChange?: (open: boolean) => void;
}

const TRIGGER_CLASS = {
	compact:
		"flex w-full items-center gap-1.5 rounded-lg border border-(--omp-input-border) bg-(--omp-input-bg) px-2.5 py-1.5 text-omp-md leading-[1.45] text-left transition-colors duration-100 hover:border-(--omp-border-strong) focus:border-(--omp-input-focus-border) focus:outline-none disabled:cursor-not-allowed disabled:opacity-50",
	field: "flex w-full items-center gap-2 rounded-lg border border-(--omp-input-border) bg-(--omp-input-bg) px-3 py-[9px] text-left text-omp-lg leading-[1.45] shadow-(--omp-shadow-sm) transition-[border-color,box-shadow] duration-150 hover:border-(--omp-border-strong) focus:border-(--omp-input-focus-border) focus:shadow-[0_0_0_3px_var(--omp-input-glow)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50",
	inline: "inline-flex items-center gap-1 text-left transition-colors disabled:opacity-50",
};

interface PanelPlacement {
	top?: number;
	bottom?: number;
	left: number;
	width: number;
	maxHeight: number;
}

export function ModelValueSelect({
	kind,
	value,
	disabled,
	onCommit,
	placeholder,
	size = "compact",
	candidates,
	presetOptions,
	candidatesLoading = false,
	candidatesError = null,
	onRetryCandidates,
	onRefreshCandidates,
	refreshingCandidates = false,
	allowCustom = true,
	allowDisabledOptions = false,
	excludeValues,
	groupByProvider = false,
	defaultOptionLabel,
	savedOptionLabel,
	triggerContent,
	searchPlaceholder,
	loadingLabel,
	emptyLabel,
	triggerProps,
	id,
	ariaLabel,
	title,
	triggerClassName,
	onOpenChange,
}: ModelValueSelectProps) {
	const t = useT();
	const runtime = useSessionRuntime();
	const refreshAvailableModels = useModelStore(state => state.refreshAvailableModels);
	const refreshProviders = useModelStore(state => state.refreshProviders);
	const [open, setOpenState] = useState(false);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(-1);
	const [fetchedOptions, setFetchedOptions] = useState<SelectOption[]>([]);
	const [fetchState, setFetchState] = useState<FetchState>("idle");
	const [fetchError, setFetchError] = useState<string | null>(null);
	const [placement, setPlacement] = useState<PanelPlacement | null>(null);
	const [inModalOverlay, setInModalOverlay] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const requestIdRef = useRef(0);
	const openRef = useRef(false);
	openRef.current = open;
	const onOpenChangeRef = useRef(onOpenChange);
	onOpenChangeRef.current = onOpenChange;
	const usingExternalCandidates = kind === "model" && candidates !== undefined;

	const setOpen = useCallback((next: boolean) => {
		if (openRef.current === next) return;
		openRef.current = next;
		setOpenState(next);
		if (!next) {
			setQuery("");
			setActiveIndex(-1);
		}
		onOpenChangeRef.current?.(next);
	}, []);

	// Close immediately if the control becomes disabled while open (#141).
	useEffect(() => {
		if (disabled) setOpen(false);
	}, [disabled, setOpen]);

	const externalOptions = useMemo(
		() => (usingExternalCandidates ? toModelOptions(candidates) : []),
		[candidates, usingExternalCandidates],
	);

	const mergedCatalogOptions = useMemo(() => {
		if (!presetOptions || presetOptions.length === 0) return fetchedOptions;
		const presets = toModelOptions(presetOptions);
		const seen = new Set(presets.map(option => option.value));
		const combined = [...presets];
		for (const option of fetchedOptions) {
			if (seen.has(option.value)) continue;
			seen.add(option.value);
			combined.push(option);
		}
		return combined;
	}, [fetchedOptions, presetOptions]);

	const rawOptions = usingExternalCandidates ? externalOptions : mergedCatalogOptions;
	const options = useMemo(
		() =>
			excludeValues && excludeValues.size > 0
				? rawOptions.filter(option => !excludeValues.has(option.value))
				: rawOptions,
		[excludeValues, rawOptions],
	);
	const hasPresetSeed = !usingExternalCandidates && Boolean(presetOptions && presetOptions.length > 0);
	const effectiveFetchState: FetchState = usingExternalCandidates
		? candidatesLoading && externalOptions.length === 0
			? "loading"
			: candidatesError && externalOptions.length === 0
				? "error"
				: "ready"
		: fetchState === "idle" && hasPresetSeed
			? "ready"
			: fetchState;
	const effectiveFetchError = usingExternalCandidates ? candidatesError : fetchError;

	const fetchOptions = useCallback(
		(forceRefresh = false) => {
			const requestId = ++requestIdRef.current;
			if (usingExternalCandidates) {
				return Promise.resolve();
			}
			// Read cache from the same React-Context session runtime store as the hooks (#141).
			const scopedStore = (runtime?.stores.get("model") as StoreApi<ModelStore> | undefined) ?? useModelStore;
			const storeState = scopedStore.getState();
			const cached =
				kind === "model" ? toModelOptions(storeState.availableModels) : toProviderOptions(storeState.providers);
			if ((cached.length > 0 || hasPresetSeed) && !forceRefresh) {
				setFetchedOptions(cached);
				setFetchState("ready");
			} else {
				setFetchState("loading");
			}
			setFetchError(null);
			const load =
				kind === "model"
					? modelOptions(() => refreshAvailableModels(forceRefresh))
					: providerOptions(() => refreshProviders(forceRefresh));
			return load
				.then(result => {
					if (requestIdRef.current !== requestId) return;
					setFetchedOptions(result);
					setFetchState("ready");
				})
				.catch((cause: unknown) => {
					if (requestIdRef.current !== requestId) return;
					if ((cached.length > 0 || hasPresetSeed) && !forceRefresh) return;
					setFetchError(describeError(cause));
					setFetchState("error");
				});
		},
		[hasPresetSeed, kind, refreshAvailableModels, refreshProviders, runtime, usingExternalCandidates],
	);

	// Revalidate on open (non-forced: Core still reloads models.yml & auth changes
	// without triggering redundant online provider discovery on every click).
	useEffect(() => {
		if (!open) return;
		setActiveIndex(defaultOptionLabel !== undefined ? 0 : -1);
		void fetchOptions(false);
		return () => {
			requestIdRef.current++;
		};
	}, [defaultOptionLabel, fetchOptions, open]);

	// Focus the filter input once the panel is up.
	useEffect(() => {
		if (!open) return;
		if (typeof requestAnimationFrame === "function") {
			const frame = requestAnimationFrame(() => searchRef.current?.focus());
			return () => {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
			};
		}
		searchRef.current?.focus();
		return undefined;
	}, [open]);

	const updatePosition = useCallback(() => {
		const trigger = triggerRef.current;
		const rect = trigger?.getBoundingClientRect();
		setInModalOverlay(Boolean(trigger?.closest(".omp-dialog-overlay")));
		if (!rect) return;
		const vw = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : PANEL_WIDTH + 16;
		const vh =
			Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : PANEL_MAX_HEIGHT + 32;
		const rectTop = Number.isFinite(rect.top) ? rect.top : 0;
		const rectBottom = Number.isFinite(rect.bottom) ? rect.bottom : 0;
		const rectLeft = Number.isFinite(rect.left) ? rect.left : 8;
		const rectRight = Number.isFinite(rect.right) ? rect.right : PANEL_WIDTH + 8;
		const rectWidth = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 0;
		const width = Math.min(vw - 16, Math.max(PANEL_WIDTH, Math.round(rectWidth)));
		const spaceBelow = Math.max(0, vh - rectBottom - 12);
		const spaceAbove = Math.max(0, rectTop - 12);
		const openUp = spaceBelow < PANEL_MAX_HEIGHT && spaceAbove > spaceBelow;
		const maxHeight = Math.max(120, Math.min(PANEL_MAX_HEIGHT, openUp ? spaceAbove : spaceBelow));
		const preferredLeft = rectLeft + width <= vw - 8 ? rectLeft : rectRight - width;
		const left = Math.max(8, Math.min(preferredLeft, vw - width - 8));
		setPlacement(
			openUp
				? { left, bottom: Math.max(8, vh - rectTop + 4), width, maxHeight }
				: { left, top: rectBottom + 4, width, maxHeight },
		);
	}, []);

	// Register with dialog-layer so Escape closes this dropdown ahead of its parent
	// dialog, Tab cycles inside the portal without triggering Modal's focus yank,
	// and a newly opened ConfirmDialog/ApprovalDialog dismisses underlying dropdowns.
	const panelMounted = open && placement !== null;
	useLayoutEffect(() => {
		if (!panelMounted) return;
		return registerFloatingLayer(panelRef.current, triggerRef.current, () => setOpen(false));
	}, [panelMounted, setOpen]);

	// Close on outside click, LIFO Escape, and scroll of any ancestor that moves
	// the trigger (#141), and reposition on window resize while open.
	useEffect(() => {
		if (!open) return;
		const onMouseDown = (event: MouseEvent) => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
			setOpen(false);
		};
		const onScroll = (event: Event) => {
			const target = event.target;
			if (target instanceof Node && panelRef.current?.contains(target)) return;
			const trigger = triggerRef.current;
			if (trigger && target instanceof Node && !target.contains(trigger)) return;
			setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (!isTopmostFloatingLayer(panelRef.current)) return;
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
				triggerRef.current?.focus();
			}
		};
		window.addEventListener("resize", updatePosition);
		document.addEventListener("mousedown", onMouseDown);
		document.addEventListener("scroll", onScroll, true);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("resize", updatePosition);
			document.removeEventListener("mousedown", onMouseDown);
			document.removeEventListener("scroll", onScroll, true);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [open, setOpen, updatePosition]);

	const openPanel = () => {
		updatePosition();
		setOpen(true);
	};

	const choose = useCallback(
		(next: string) => {
			setOpen(false);
			setQuery("");
			setActiveIndex(-1);
			if (next !== value) onCommit(next);
		},
		[onCommit, setOpen, value],
	);

	const trimmedQuery = query.trim();
	const loweredQuery = trimmedQuery.toLowerCase();
	const filtered = useMemo(() => {
		if (loweredQuery.length === 0) return options;
		return options.filter(
			option =>
				option.value.toLowerCase().includes(loweredQuery) ||
				(option.detail ?? "").toLowerCase().includes(loweredQuery) ||
				(option.label ?? "").toLowerCase().includes(loweredQuery),
		);
	}, [options, loweredQuery]);

	const groupedFiltered = useMemo(() => {
		if (!groupByProvider) return null;
		const map = new Map<string, SelectOption[]>();
		for (const option of filtered) {
			const key = option.detail ?? "";
			const list = map.get(key) ?? [];
			list.push(option);
			map.set(key, list);
		}
		return [...map.entries()];
	}, [filtered, groupByProvider]);

	// The current value is pinned as a custom row when the fetched catalog
	// does not contain it (hand-written overrides stay selectable/clearable).
	const currentIsCustom =
		value !== "" && !options.some(option => option.value === value) && !excludeValues?.has(value);
	// The search text doubles as a custom-value entry when it is not an exact
	// known option (and not explicitly excluded).
	const queryIsExcluded =
		trimmedQuery !== "" &&
		Boolean(
			excludeValues &&
				(excludeValues.has(trimmedQuery) ||
					Array.from(excludeValues).some(excluded => excluded.toLowerCase() === loweredQuery)),
		);
	const queryIsCustom =
		trimmedQuery !== "" && !queryIsExcluded && !options.some(option => option.value.toLowerCase() === loweredQuery);

	// Flat keyboard-navigable values in visual order for Arrow/Home/End/Enter.
	const navigableValues = useMemo(() => {
		if (effectiveFetchState !== "ready") {
			return allowCustom && queryIsCustom ? [trimmedQuery] : [];
		}
		const values: string[] = [];
		if (defaultOptionLabel !== undefined && loweredQuery.length === 0) {
			values.push("");
		}
		if (currentIsCustom && loweredQuery.length === 0) {
			values.push(value);
		}
		const ordered = groupedFiltered ? groupedFiltered.flatMap(([, list]) => list) : filtered;
		for (const option of ordered) {
			if (option.disabled === true && !allowDisabledOptions) continue;
			values.push(option.value);
		}
		if (allowCustom && queryIsCustom) {
			values.push(trimmedQuery);
		}
		return values;
	}, [
		allowCustom,
		allowDisabledOptions,
		currentIsCustom,
		defaultOptionLabel,
		effectiveFetchState,
		filtered,
		groupedFiltered,
		loweredQuery.length,
		queryIsCustom,
		trimmedQuery,
		value,
	]);

	// Keep activeIndex in bounds when the filtered list shrinks.
	useEffect(() => {
		if (activeIndex >= navigableValues.length) {
			setActiveIndex(navigableValues.length > 0 ? navigableValues.length - 1 : -1);
		}
	}, [activeIndex, navigableValues.length]);

	// Scroll keyboard-highlighted option into view.
	useEffect(() => {
		if (!open || activeIndex < 0) return;
		const el = listRef.current?.querySelector<HTMLElement>(`[data-mv-nav-idx="${activeIndex}"]`);
		el?.scrollIntoView?.({ block: "nearest" });
	}, [activeIndex, open]);

	const navIndexByValue = useMemo(() => {
		const map = new Map<string, number>();
		navigableValues.forEach((val, idx) => {
			if (!map.has(val)) map.set(val, idx);
		});
		return map;
	}, [navigableValues]);

	const noun = kind === "model" ? t("modelValue.noun.models") : t("modelValue.noun.providers");

	const renderOption = (option: SelectOption, customDisplay?: string) => {
		const selected = option.value === value;
		const unavailable = option.disabled === true && !allowDisabledOptions;
		const navIdx = unavailable ? -1 : (navIndexByValue.get(option.value) ?? -1);
		const highlighted = navIdx >= 0 && navIdx === activeIndex;
		return (
			<button
				aria-selected={selected}
				className={`${ROW_CLASS} ${selected || highlighted ? "bg-(--omp-selected-bg)" : ""} disabled:cursor-not-allowed disabled:opacity-50`}
				data-mv-nav-idx={navIdx >= 0 ? navIdx : undefined}
				disabled={unavailable}
				key={option.value || "__default__"}
				onClick={() => choose(option.value)}
				onMouseEnter={() => {
					if (navIdx >= 0) setActiveIndex(navIdx);
				}}
				role="option"
				type="button"
			>
				<span
					className={`min-w-0 flex-1 truncate font-mono text-omp-xs ${
						selected ? "font-semibold text-(--omp-accent)" : "text-(--omp-text)"
					}`}
				>
					{customDisplay ?? option.value}
				</span>
				{option.label !== undefined && kind === "model" && !customDisplay && (
					<span className="max-w-[42%] shrink-0 truncate text-omp-xxs text-(--omp-dim)">{option.label}</span>
				)}
				{option.detail !== undefined && kind === "provider" && (
					<span className="shrink-0 text-omp-xs text-(--omp-dim)">
						{option.disabled ? t("modelValue.providerDisabled", { name: option.detail }) : option.detail}
					</span>
				)}
				{selected && <Check className="shrink-0 text-(--omp-accent)" size={13} />}
			</button>
		);
	};

	const customNavIdx = allowCustom && queryIsCustom ? (navIndexByValue.get(trimmedQuery) ?? -1) : -1;

	const panel =
		open && placement !== null ? (
			// Escape closes this panel, not a dialog or drawer it sits in (#141).
			<div
				className={`fixed ${inModalOverlay ? "z-[130]" : "z-[110]"} flex flex-col overflow-hidden rounded-md border border-(--omp-border-muted) bg-(--omp-bg-elevated) shadow-xl shadow-black/40`}
				data-escape-popup=""
				data-floating-portal=""
				data-owns-escape=""
				ref={panelRef}
				style={{
					...(placement.top !== undefined ? { top: placement.top } : {}),
					...(placement.bottom !== undefined ? { bottom: placement.bottom } : {}),
					left: placement.left,
					width: placement.width,
					maxHeight: placement.maxHeight,
				}}
			>
				<div className="flex items-center gap-2 border-b border-(--omp-border-muted) px-2.5 py-2">
					<Search className="shrink-0 text-(--omp-dim)" size={12} />
					<input
						aria-label={searchPlaceholder ?? t("modelValue.searchAria", { noun })}
						className="min-w-0 flex-1 bg-transparent text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
						onChange={event => {
							setQuery(event.target.value);
							setActiveIndex(-1);
						}}
						onKeyDown={event => {
							if (isImeKeyEvent(event.nativeEvent ?? event)) return;
							if (event.key === "Escape") {
								if (!isTopmostFloatingLayer(panelRef.current)) return;
								event.preventDefault();
								event.stopPropagation();
								setOpen(false);
								triggerRef.current?.focus();
								return;
							}
							if (event.key === "ArrowDown") {
								event.preventDefault();
								if (navigableValues.length > 0) {
									setActiveIndex(prev => (prev < 0 ? 0 : (prev + 1) % navigableValues.length));
								}
							} else if (event.key === "ArrowUp") {
								event.preventDefault();
								if (navigableValues.length > 0) {
									setActiveIndex(prev => (prev <= 0 ? navigableValues.length - 1 : prev - 1));
								}
							} else if (event.key === "Home") {
								if (navigableValues.length > 0) {
									event.preventDefault();
									setActiveIndex(0);
								}
							} else if (event.key === "End") {
								if (navigableValues.length > 0) {
									event.preventDefault();
									setActiveIndex(navigableValues.length - 1);
								}
							} else if (event.key === "Enter") {
								// Prevent enclosing forms (e.g. CreateBotDialog) from submitting on Enter.
								event.preventDefault();
								if (activeIndex >= 0 && activeIndex < navigableValues.length) {
									choose(navigableValues[activeIndex]!);
									return;
								}
								if (trimmedQuery === "") return;
								const exact = filtered.find(
									option =>
										(allowDisabledOptions || !option.disabled) && option.value.toLowerCase() === loweredQuery,
								);
								if (exact) {
									choose(exact.value);
								} else if (filtered.length === 1 && (allowDisabledOptions || !filtered[0]?.disabled)) {
									choose(filtered[0]!.value);
								} else if (allowCustom && queryIsCustom && filtered.length === 0) {
									choose(trimmedQuery);
								}
							}
						}}
						placeholder={searchPlaceholder ?? t("modelValue.searchPlaceholder", { noun })}
						ref={searchRef}
						value={query}
					/>
					{(!usingExternalCandidates || onRefreshCandidates) && (
						<button
							aria-label={t("bots.modelsRefresh")}
							className="shrink-0 rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text) disabled:opacity-50"
							data-mv-refresh=""
							disabled={
								usingExternalCandidates ? refreshingCandidates || candidatesLoading : fetchState === "loading"
							}
							onClick={() => (usingExternalCandidates ? onRefreshCandidates?.() : void fetchOptions(true))}
							title={t("bots.modelsRefresh")}
							type="button"
						>
							<RefreshCw
								className={
									(
										usingExternalCandidates
											? refreshingCandidates || candidatesLoading
											: fetchState === "loading"
									)
										? "animate-spin"
										: undefined
								}
								size={12}
							/>
						</button>
					)}
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto p-1" data-owns-escape="" ref={listRef} role="listbox">
					{defaultOptionLabel !== undefined &&
						loweredQuery.length === 0 &&
						renderOption({ value: "" }, defaultOptionLabel)}
					{effectiveFetchState === "error" ? (
						<div className="flex flex-col items-center gap-2 py-4" role="alert">
							<span className="px-3 text-center text-omp-xs text-(--omp-error)">
								{effectiveFetchError ?? t("modelValue.loadFailed", { noun })}
							</span>
							{(!usingExternalCandidates || onRetryCandidates) && (
								<button
									className="rounded-md border border-(--omp-border-muted) px-2.5 py-1 text-omp-sm font-medium text-(--omp-text) hover:bg-(--omp-bg-tertiary)"
									onClick={() => (usingExternalCandidates ? onRetryCandidates?.() : void fetchOptions(true))}
									type="button"
								>
									{t("modelValue.retry")}
								</button>
							)}
							{allowCustom && queryIsCustom && (
								<button
									className={`${ROW_CLASS} ${customNavIdx === activeIndex && activeIndex >= 0 ? "bg-(--omp-selected-bg)" : ""}`}
									data-mv-nav-idx={customNavIdx >= 0 ? customNavIdx : undefined}
									onClick={() => choose(trimmedQuery)}
									type="button"
								>
									<span className="min-w-0 flex-1 truncate text-omp-xs text-(--omp-text)">
										{t("modelValue.useCustom", { query: trimmedQuery })}
									</span>
								</button>
							)}
						</div>
					) : effectiveFetchState !== "ready" ? (
						<div className="flex flex-col items-center gap-2 py-4">
							<div className="flex items-center justify-center gap-2 py-2">
								<Spinner size="sm" />
								<span className="text-omp-xs text-(--omp-dim)">
									{loadingLabel ?? t("modelValue.loading", { noun })}
								</span>
							</div>
							{allowCustom && queryIsCustom && (
								<button
									className={`${ROW_CLASS} ${customNavIdx === activeIndex && activeIndex >= 0 ? "bg-(--omp-selected-bg)" : ""}`}
									data-mv-nav-idx={customNavIdx >= 0 ? customNavIdx : undefined}
									onClick={() => choose(trimmedQuery)}
									type="button"
								>
									<span className="min-w-0 flex-1 truncate text-omp-xs text-(--omp-text)">
										{t("modelValue.useCustom", { query: trimmedQuery })}
									</span>
								</button>
							)}
						</div>
					) : (
						<>
							{currentIsCustom && loweredQuery.length === 0 && (
								<>
									{!savedOptionLabel && (
										<div className="px-2 pt-1 pb-0.5 text-omp-xxs font-semibold text-(--omp-dim)">
											{t("modelValue.currentCustom")}
										</div>
									)}
									{renderOption({ value }, savedOptionLabel?.(value))}
								</>
							)}
							{groupedFiltered
								? groupedFiltered.map(([provider, groupOptions]) => (
										<div aria-label={provider || undefined} key={provider || "__ungrouped__"} role="group">
											{provider && (
												<div className="px-2 pt-2 pb-0.5 text-omp-xxs font-semibold text-(--omp-dim)">
													{provider}
												</div>
											)}
											{groupOptions.map(option => renderOption(option))}
										</div>
									))
								: filtered.map(option => renderOption(option))}
							{filtered.length === 0 && (!allowCustom || !queryIsCustom) && (
								<div className="px-2 py-6 text-center text-omp-xs text-(--omp-dim)">
									{options.length === 0
										? (emptyLabel ?? t("modelValue.noneAvailable", { noun }))
										: t("modelValue.noMatch", { noun, query: trimmedQuery })}
								</div>
							)}
							{allowCustom && queryIsCustom && (
								<button
									className={`${ROW_CLASS} ${customNavIdx === activeIndex && activeIndex >= 0 ? "bg-(--omp-selected-bg)" : ""}`}
									data-mv-nav-idx={customNavIdx >= 0 ? customNavIdx : undefined}
									onClick={() => choose(trimmedQuery)}
									onMouseEnter={() => {
										if (customNavIdx >= 0) setActiveIndex(customNavIdx);
									}}
									type="button"
								>
									<span className="min-w-0 flex-1 truncate text-omp-xs text-(--omp-text)">
										{t("modelValue.useCustom", { query: trimmedQuery })}
									</span>
								</button>
							)}
						</>
					)}
				</div>
				{value !== "" && defaultOptionLabel === undefined && (
					<div className="border-t border-(--omp-border-muted) p-1">
						<button className={ROW_CLASS} onClick={() => choose("")} type="button">
							<span className="min-w-0 flex-1 text-omp-xs text-(--omp-dim)">{t("modelValue.clear")}</span>
						</button>
					</div>
				)}
			</div>
		) : null;

	return (
		<div className="relative" ref={rootRef}>
			<button
				{...triggerProps}
				aria-expanded={open}
				aria-haspopup="listbox"
				aria-label={ariaLabel}
				className={triggerClassName ? `${TRIGGER_CLASS[size]} ${triggerClassName}` : TRIGGER_CLASS[size]}
				disabled={disabled}
				id={id}
				onClick={() => (open ? setOpen(false) : openPanel())}
				ref={triggerRef}
				title={title}
				type="button"
			>
				{triggerContent ?? (
					<span
						className={`min-w-0 flex-1 truncate ${value === "" ? "text-(--omp-dim)" : "text-(--omp-text)"} ${value === "" && size === "field" ? "" : "font-mono"}`}
					>
						{value === "" ? (placeholder ?? t("modelValue.unset")) : value}
					</span>
				)}
				<ChevronDown className="shrink-0 text-(--omp-dim)" size={12} />
			</button>
			{panel && typeof document !== "undefined" ? createPortal(panel, document.body) : panel}
		</div>
	);
}
