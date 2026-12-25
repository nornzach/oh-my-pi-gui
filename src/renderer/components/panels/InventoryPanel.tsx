import { useTabRpc } from "../../lib/tab-rpc";
/**
 * Inventory window: tabs over the session's installed plugins,
 * configured marketplaces, prompt templates, and memory backend report.
 * Each tab lazy-loads its RPC on first view and caches until refreshed.
 *
 * The Plugins tab is interactive: rows toggle via set_plugin_enabled
 * (optimistic — revert + error toast on failure, re-fetch on success), and
 * clicking a row opens the detail drawer (features + settings editor, see
 * inventory/PluginDetailDrawer). The Marketplaces tab manages sources and
 * catalog installs via marketplace_action (see inventory/MarketplacesSection).
 * Templates and memory stay read-only (no set_* RPC exists for them).
 *
 * Controlled window — the parent owns open state and wires the trigger:
 *   const [inventoryOpen, setInventoryOpen] = useState(false);
 *   <InventoryPanel open={inventoryOpen} onClose={() => setInventoryOpen(false)} />
 */

import {
	ChevronDown,
	ChevronRight,
	CornerDownLeft,
	FileText,
	PackageOpen,
	Pencil,
	Plus,
	RefreshCw,
	Search,
	Store,
	Trash2,
} from "lucide-react";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IpcPromptTemplate } from "../../../shared/ipc-types";
import type {
	RpcMarketplacesResult,
	RpcMemoryReport,
	RpcPluginInfo,
	RpcPluginsResult,
	RpcPromptTemplatesResult,
	RpcResponse,
} from "../../../shared/rpc-types";
import { useActiveTabRouteReady } from "../../hooks/use-active-tab-route";
import { describeError } from "../../lib/errors";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import {
	capturePluginActivationOrigin,
	handlePluginActivation,
	isPluginActivationOriginActive,
} from "../../lib/plugin-activation";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Button, ConfirmDialog, Modal, Spinner, type TabItem, Tabs } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { SettingsPageIntro } from "../settings/SettingsPageIntro";
import { AddMarketplaceForm, MarketplaceCard } from "./inventory/MarketplacesSection";
import { PluginDetailDrawer } from "./inventory/PluginDetailDrawer";
import { filterMarketplaces, filterPlugins, filterTemplates } from "./inventory-utils";

type TFn = (key: string, params?: Record<string, string | number>) => string;

export type TabId = "plugins" | "marketplaces" | "templates" | "memory";

interface RpcResource<T> {
	data: T | null;
	error: string | null;
	loading: boolean;
	ready: boolean;
	routeKey: string;
	/** True once a fetch has succeeded; cached until the next manual refresh. */
	loaded: boolean;
	reload: () => Promise<void>;
}

/** Fetch-on-demand wrapper around a read-only rpc command with stale-on-error caching. */
function useRpcResource<T>(fetcher: () => Promise<RpcResponse>): RpcResource<T> {
	const t = useT();
	const sidecarReady = useSessionStore(s => s.status) === "ready";
	const cwd = useSessionStore(s => s.cwd);
	const activeTabId = useTabsStore(s => s.activeTabId);
	const routeReady = useActiveTabRouteReady();
	const routeKey = `${activeTabId ?? "none"}:${cwd}`;
	const fetcherRef = useRef(fetcher);
	fetcherRef.current = fetcher;
	const requestRef = useRef(0);
	const routeRef = useRef(routeKey);
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [loaded, setLoaded] = useState(false);

	const reload = useCallback(async () => {
		if (!sidecarReady || !routeReady) {
			setError(t("invPanel.notConnected"));
			return;
		}
		const request = ++requestRef.current;
		const requestRoute = routeKey;
		setLoading(true);
		setError(null);
		try {
			const res = await fetcherRef.current();
			if (request !== requestRef.current || requestRoute !== routeRef.current) return;
			if (res.success) {
				setData(res.data as T);
				setLoaded(true);
			} else {
				setError(describeError(res.error));
			}
		} catch (cause) {
			if (request === requestRef.current && requestRoute === routeRef.current) setError(describeError(cause));
		} finally {
			if (request === requestRef.current && requestRoute === routeRef.current) setLoading(false);
		}
	}, [sidecarReady, routeReady, routeKey, t]);

	useEffect(() => {
		routeRef.current = routeKey;
		requestRef.current += 1;
		setData(null);
		setError(null);
		setLoading(false);
		setLoaded(false);
	}, [routeKey]);

	return { data, error, loading, loaded, ready: sidecarReady && routeReady, routeKey, reload };
}

/**
 * Load a tab's resource the first time it becomes visible. Failures leave
 * `loaded` false, so revisiting the tab retries once; successes stay cached.
 */
function useAutoLoad(
	resource: Pick<RpcResource<unknown>, "loaded" | "loading" | "ready" | "reload" | "routeKey">,
	visible: boolean,
): void {
	const attemptedRef = useRef(false);
	const routeRef = useRef(resource.routeKey);
	const { loaded, loading, ready, reload, routeKey } = resource;
	useEffect(() => {
		if (routeRef.current !== routeKey) {
			routeRef.current = routeKey;
			attemptedRef.current = false;
		}
		if (!visible || !ready) {
			attemptedRef.current = false;
			return;
		}
		if (attemptedRef.current || loaded || loading) return;
		attemptedRef.current = true;
		// This hook lives in a child tab while the route-reset effect lives in
		// the parent resource hook. Passive effects mount child-first, so an
		// immediate request can be invalidated by the parent's initial reset and
		// leave the page blank until Refresh is clicked. Start after the current
		// effect flush so route refs are authoritative before the request begins.
		let cancelled = false;
		let started = false;
		queueMicrotask(() => {
			if (cancelled) return;
			started = true;
			void reload();
		});
		return () => {
			cancelled = true;
			if (!started) attemptedRef.current = false;
		};
	}, [visible, loaded, loading, ready, reload, routeKey]);
}

// ============================================================================
// Shared chrome
// ============================================================================

function TabPanel({ visible, children }: { visible: boolean; children: ReactNode }) {
	return <div className={cx("flex flex-col gap-3 p-4", !visible && "hidden")}>{children}</div>;
}

function SearchBox({
	value,
	onChange,
	placeholder,
}: {
	value: string;
	onChange: (value: string) => void;
	placeholder: string;
}) {
	return (
		<div className="flex min-w-[160px] flex-1 items-center gap-2 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5">
			<Search className="shrink-0 text-(--omp-dim)" size={13} />
			<input
				aria-label={placeholder}
				className="min-w-0 flex-1 bg-transparent text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
				onChange={event => onChange(event.target.value)}
				placeholder={placeholder}
				value={value}
			/>
		</div>
	);
}

function RefreshButton({
	loading,
	onRefresh,
	label,
	ready = true,
	disabledReason,
}: {
	loading: boolean;
	onRefresh: () => void;
	label: string;
	ready?: boolean;
	disabledReason?: string;
}) {
	return (
		<Button
			disabled={!ready}
			size="sm"
			variant="ghost"
			icon={<RefreshCw size={12} />}
			loading={loading}
			onClick={onRefresh}
			title={disabledReason}
		>
			{label}
		</Button>
	);
}

function ListToolbar({
	query,
	onQuery,
	placeholder,
	shown,
	total,
	loading,
	onRefresh,
	t,
	showSearch = true,
	ready,
	disabledReason,
}: {
	query: string;
	onQuery: (value: string) => void;
	placeholder: string;
	shown: number;
	total: number;
	loading: boolean;
	onRefresh: () => void;
	t: TFn;
	showSearch?: boolean;
	ready: boolean;
	disabledReason: string;
}) {
	return (
		<div className="flex items-center gap-2">
			{showSearch ? (
				<SearchBox value={query} onChange={onQuery} placeholder={placeholder} />
			) : (
				<div className="flex-1" />
			)}
			<span className="text-omp-xs whitespace-nowrap tabular-nums text-(--omp-dim)">
				{t("invPanel.count", { shown, total })}
			</span>
			<RefreshButton
				disabledReason={!ready ? disabledReason : undefined}
				loading={loading}
				onRefresh={onRefresh}
				label={t("invPanel.refresh")}
				ready={ready}
			/>
		</div>
	);
}

function EmptyNote({
	children,
	description,
	action,
	icon: Icon = PackageOpen,
}: {
	children: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
	icon?: typeof PackageOpen;
}) {
	return (
		<div className="flex min-h-48 flex-col items-center justify-center rounded-lg border border-dashed border-(--omp-border-muted) px-6 py-8 text-center">
			<div className="mb-3 flex size-9 items-center justify-center rounded-lg border border-(--omp-border-muted) text-(--omp-dim)">
				<Icon aria-hidden="true" size={16} strokeWidth={1.7} />
			</div>
			<div className="text-omp-md font-medium text-(--omp-text)">{children}</div>
			{description && (
				<div className="mt-1 max-w-sm text-omp-sm leading-relaxed text-(--omp-dim)">{description}</div>
			)}
			{action && <div className="mt-4">{action}</div>}
		</div>
	);
}

/** Loading / error+Retry / content gate. Keeps stale data visible behind a refresh error banner. */
function ResourceGate<T>({ resource, children }: { resource: RpcResource<T>; children: (data: T) => ReactNode }) {
	const t = useT();
	if (!resource.data) {
		if (resource.loading) {
			return (
				<div className="flex items-center justify-center py-10">
					<Spinner label={t("common.loading")} />
				</div>
			);
		}
		if (resource.error) {
			return (
				<div className="flex flex-col items-center gap-2.5 py-8">
					<div className="max-w-full rounded-md bg-[var(--omp-tool-error-bg)] px-3 py-2 text-omp-md break-words text-[var(--omp-error)]">
						{resource.error}
					</div>
					<Button
						disabled={!resource.ready}
						size="sm"
						variant="ghost"
						icon={<RefreshCw size={12} />}
						onClick={() => void resource.reload()}
						title={!resource.ready ? t("invPanel.notConnected") : t("invPanel.retry")}
					>
						{t("invPanel.retry")}
					</Button>
				</div>
			);
		}
		return null;
	}
	return (
		<>
			{resource.error && (
				<div className="rounded-md bg-[var(--omp-tool-error-bg)] px-3 py-2 text-omp-md break-words text-[var(--omp-error)]">
					{resource.error}
				</div>
			)}
			{children(resource.data)}
		</>
	);
}

// ============================================================================
// Plugins tab
// ============================================================================

/** Enable/disable switch (Settings-window styling); spinner while its mutation is in flight. */
function PluginToggle({
	enabled,
	busy,
	disabled,
	onToggle,
}: {
	enabled: boolean;
	/** This row's mutation is in flight. */
	busy: boolean;
	/** Another row's mutation is in flight (one at a time). */
	disabled: boolean;
	onToggle: () => void;
}) {
	const t = useT();
	const label = enabled ? t("invPanel.enabled") : t("invPanel.disabled");
	if (busy) {
		return (
			<span className="flex h-5 w-9 shrink-0 items-center justify-center" title={label}>
				<Spinner size="sm" />
			</span>
		);
	}
	return (
		<button
			aria-checked={enabled}
			aria-label={label}
			className="shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-50"
			disabled={disabled}
			onClick={onToggle}
			role="switch"
			title={label}
			type="button"
		>
			<SwitchTrack on={enabled} />
		</button>
	);
}

function PluginRow({
	plugin,
	t,
	enabled,
	busy,
	disabled,
	onToggle,
	onOpenDetail,
}: {
	plugin: RpcPluginInfo;
	t: TFn;
	/** Enable state with the optimistic overlay applied. */
	enabled: boolean;
	busy: boolean;
	disabled: boolean;
	onToggle: () => void;
	/** Open the detail drawer (features + settings editor). */
	onOpenDetail: () => void;
}) {
	return (
		<div
			className="flex cursor-pointer items-center gap-3 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5 transition-colors hover:border-(--omp-border-strong) hover:bg-[var(--omp-bg-tertiary)]"
			onClick={onOpenDetail}
			onKeyDown={event => {
				// Only the row itself — keydown bubbling from the toggle button must
				// not also open the drawer.
				if (event.target !== event.currentTarget) return;
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					onOpenDetail();
				}
			}}
			role="button"
			tabIndex={0}
			title={t("pluginDetail.openHint")}
		>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="text-omp-lg font-medium text-[var(--omp-text)]">{plugin.name}</span>
					{plugin.marketplace === "npm" ? (
						<Badge variant="info">npm</Badge>
					) : (
						<Badge variant="default">{plugin.marketplace}</Badge>
					)}
					{plugin.scope && <Badge variant="muted">{t(`invPanel.scope.${plugin.scope}`)}</Badge>}
					{plugin.shadowedBy && (
						<Badge variant="warning" dot>
							{t("invPanel.shadowedBy", { scope: t(`invPanel.scope.${plugin.shadowedBy}`) })}
						</Badge>
					)}
				</div>
				<div className="flex items-center gap-3 text-omp-sm text-[var(--omp-dim)]">
					{plugin.version && <span className="tabular-nums">v{plugin.version}</span>}
					{plugin.id && plugin.id !== plugin.name && <span className="truncate font-mono">{plugin.id}</span>}
				</div>
			</div>
			{/* The toggle keeps its own click target — the row click opens the drawer. */}
			<span onClick={event => event.stopPropagation()}>
				<PluginToggle busy={busy} disabled={disabled} enabled={enabled} onToggle={onToggle} />
			</span>
			<ChevronRight className="shrink-0 text-(--omp-dim)" size={13} />
		</div>
	);
}

function PluginsTab({
	resource,
	visible,
	onOpenDetail,
	onBrowseMarketplaces,
	externalQuery,
}: {
	resource: RpcResource<RpcPluginsResult>;
	visible: boolean;
	onOpenDetail: (plugin: RpcPluginInfo) => void;
	onBrowseMarketplaces: () => void;
	externalQuery?: string;
}) {
	const tabRpc = useTabRpc();
	const t = useT();
	const [localQuery, setLocalQuery] = useState("");
	const query = externalQuery ?? localQuery;
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const busyKeyRef = useRef<string | null>(null);
	const [overrides, setOverrides] = useState<Readonly<Record<string, boolean>>>({});
	const [prevRouteKey, setPrevRouteKey] = useState(resource.routeKey);
	if (prevRouteKey !== resource.routeKey) {
		setPrevRouteKey(resource.routeKey);
		setOverrides({});
	}
	useAutoLoad(resource, visible);
	const plugins = useMemo(() => filterPlugins(resource.data?.plugins ?? [], query), [resource.data, query]);
	const total = resource.data?.plugins.length ?? 0;

	const pluginRowKey = (plugin: RpcPluginInfo): string => `${plugin.id ?? `npm:${plugin.name}`}:${plugin.scope ?? ""}`;

	/** Optimistic toggle: overlay → set_plugin_enabled → re-fetch on success, revert + toast on error. */
	const handleToggle = async (plugin: RpcPluginInfo): Promise<void> => {
		if (!resource.ready || busyKeyRef.current !== null) return;
		const origin = capturePluginActivationOrigin();
		if (!origin) {
			toast({ variant: "warning", message: t("pluginActivation.routePending") });
			return;
		}
		const key = pluginRowKey(plugin);
		const next = !(overrides[key] ?? plugin.enabled);
		busyKeyRef.current = key;
		setBusyKey(key);
		setOverrides(prev => ({ ...prev, [key]: next }));
		const clearOverride = (): void =>
			setOverrides(prev => {
				if (!(key in prev)) return prev;
				const rest = { ...prev };
				delete rest[key];
				return rest;
			});
		try {
			const res = await tabRpc.setPluginEnabled(plugin.id ?? plugin.name, next, plugin.scope);
			if (!res.success) {
				clearOverride();
				if (isPluginActivationOriginActive(origin)) {
					toast({ variant: "error", title: t("invPanel.pluginToggleFailed"), message: res.error });
				}
				return;
			}
			const data = res.data as { activation?: string } | undefined;
			await handlePluginActivation(
				data?.activation,
				{ pluginId: plugin.id ?? plugin.name, expected: next ? "enabled" : "disabled", scope: plugin.scope },
				origin,
			);
			if (isPluginActivationOriginActive(origin)) await resource.reload();
			clearOverride();
		} catch (cause) {
			clearOverride();
			if (isPluginActivationOriginActive(origin)) {
				toast({ variant: "error", title: t("invPanel.pluginToggleFailed"), message: String(cause) });
			}
		} finally {
			busyKeyRef.current = null;
			setBusyKey(null);
		}
	};

	return (
		<TabPanel visible={visible}>
			<ListToolbar
				query={query}
				onQuery={setLocalQuery}
				placeholder={t("invPanel.search.plugins")}
				shown={plugins.length}
				total={total}
				loading={resource.loading}
				onRefresh={() => void resource.reload()}
				ready={resource.ready}
				disabledReason={t("invPanel.notConnected")}
				t={t}
				showSearch={externalQuery === undefined}
			/>
			<ResourceGate resource={resource}>
				{() =>
					plugins.length === 0 ? (
						total === 0 ? (
							<EmptyNote
								action={
									<Button onClick={onBrowseMarketplaces} size="sm" variant="ghost">
										{t("invPanel.plugins.browseMarketplaces")}
									</Button>
								}
								description={t("invPanel.plugins.emptyHint")}
							>
								{t("invPanel.plugins.empty")}
							</EmptyNote>
						) : (
							<EmptyNote icon={Search}>{t("invPanel.noMatch")}</EmptyNote>
						)
					) : (
						<div className="flex flex-col gap-2">
							{plugins.map(p => {
								const key = pluginRowKey(p);
								return (
									<PluginRow
										busy={busyKey === key}
										disabled={busyKey !== null || !resource.ready}
										enabled={overrides[key] ?? p.enabled}
										key={key}
										onOpenDetail={() => onOpenDetail(p)}
										onToggle={() => void handleToggle(p)}
										plugin={p}
										t={t}
									/>
								);
							})}
						</div>
					)
				}
			</ResourceGate>
		</TabPanel>
	);
}

// ============================================================================
// Marketplaces tab
// ============================================================================

function MarketplacesTab({
	resource,
	visible,
	externalQuery,
	onPluginChanged,
}: {
	resource: RpcResource<RpcMarketplacesResult>;
	visible: boolean;
	externalQuery?: string;
	onPluginChanged?: () => Promise<void>;
}) {
	const t = useT();
	const [localQuery, setLocalQuery] = useState("");
	const query = externalQuery ?? localQuery;
	useAutoLoad(resource, visible);
	const marketplaces = useMemo(
		() => filterMarketplaces(resource.data?.marketplaces ?? [], query),
		[resource.data, query],
	);
	const total = resource.data?.marketplaces.length ?? 0;
	return (
		<TabPanel visible={visible}>
			<ListToolbar
				query={query}
				onQuery={setLocalQuery}
				placeholder={t("invPanel.search.marketplaces")}
				shown={marketplaces.length}
				total={total}
				loading={resource.loading}
				onRefresh={() => void resource.reload()}
				ready={resource.ready}
				disabledReason={t("invPanel.notConnected")}
				t={t}
				showSearch={externalQuery === undefined}
			/>
			<ResourceGate resource={resource}>
				{() => (
					<>
						<AddMarketplaceForm onAdded={resource.reload} ready={resource.ready} />
						{marketplaces.length === 0 ? (
							total === 0 ? (
								<EmptyNote description={t("invPanel.marketplaces.emptyHint")} icon={Store}>
									{t("invPanel.marketplaces.empty")}
								</EmptyNote>
							) : (
								<EmptyNote icon={Search}>{t("invPanel.noMatch")}</EmptyNote>
							)
						) : (
							<div className="flex flex-col gap-2">
								{marketplaces.map(m => (
									<MarketplaceCard
										key={m.name}
										marketplace={m}
										onPluginChanged={onPluginChanged}
										ready={resource.ready}
										reload={resource.reload}
									/>
								))}
							</div>
						)}
					</>
				)}
			</ResourceGate>
		</TabPanel>
	);
}

// ============================================================================
// Prompt templates tab
// ============================================================================

interface MergedTemplate {
	key: string;
	name: string;
	source: string;
	description: string;
	argumentHint?: string;
	disk?: IpcPromptTemplate;
}

export function extractTemplateVariables(body: string): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	for (const match of body.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
		const key = match[1];
		if (key && !seen.has(key)) {
			seen.add(key);
			found.push(key);
		}
	}
	for (const match of body.matchAll(/\$([1-9](?!\d)|@)/g)) {
		const key = `$${match[1]}`;
		if (!seen.has(key)) {
			seen.add(key);
			found.push(key);
		}
	}
	return found;
}

export function substituteTemplateVariables(body: string, values: Record<string, string>): string {
	return body.replace(
		/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}|\$([1-9](?!\d)|@)/g,
		(match, named?: string, positional?: string) => {
			const key = named ?? (positional ? `$${positional}` : "");
			return key && Object.hasOwn(values, key) ? values[key] : match;
		},
	);
}

function TemplateRow({
	template,
	onInsert,
	onEdit,
	onDelete,
}: {
	template: MergedTemplate;
	onInsert: (text: string) => void;
	onEdit?: (tpl: IpcPromptTemplate) => void;
	onDelete?: (tpl: IpcPromptTemplate) => void;
}) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const [filling, setFilling] = useState(false);
	const [varValues, setVarValues] = useState<Record<string, string>>({});
	const body = template.disk?.body ?? "";
	const variables = useMemo(() => (body ? extractTemplateVariables(body) : []), [body]);

	const closeFilling = () => {
		setFilling(false);
		setVarValues({});
	};

	const handleInsertClick = () => {
		if (variables.length > 0 && !filling) {
			setVarValues({});
			setFilling(true);
			return;
		}
		if (body) {
			onInsert(variables.length > 0 ? substituteTemplateVariables(body, varValues) : body);
		} else {
			onInsert(`/${template.name} `);
		}
		closeFilling();
	};

	return (
		<div className="rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5">
			<div className="flex items-start gap-2">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="text-omp-lg font-medium text-[var(--omp-text)]">{template.name}</span>
						<Badge variant="default">{template.source}</Badge>
						{template.argumentHint && (
							<code className="rounded bg-[var(--omp-code-bg)] px-1.5 py-px font-mono text-omp-xs text-[var(--omp-muted)]">
								{template.argumentHint}
							</code>
						)}
					</div>
					{template.description && (
						<div className="text-omp-sm leading-[1.45] text-[var(--omp-dim)]">{template.description}</div>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<Button icon={<CornerDownLeft size={12} />} onClick={handleInsertClick} size="sm" variant="secondary">
						{t("invPanel.templates.insert")}
					</Button>
					{template.disk && (
						<>
							<Button
								aria-label={t("invPanel.templates.preview")}
								onClick={() => setExpanded(prev => !prev)}
								size="sm"
								variant="ghost"
							>
								{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
							</Button>
							{onEdit && (
								<Button
									aria-label={t("invPanel.templates.edit")}
									onClick={() => onEdit(template.disk!)}
									size="sm"
									variant="ghost"
								>
									<Pencil size={12} />
								</Button>
							)}
							{onDelete && (
								<Button
									aria-label={t("invPanel.templates.delete")}
									onClick={() => onDelete(template.disk!)}
									size="sm"
									variant="ghost"
								>
									<Trash2 size={12} />
								</Button>
							)}
						</>
					)}
				</div>
			</div>
			{filling && variables.length > 0 && (
				<div
					className="mt-2.5 flex flex-col gap-2 border-t border-[var(--omp-border-muted)] pt-2.5"
					data-owns-escape=""
					onKeyDown={e => {
						if (!isImeKeyEvent(e) && e.key === "Escape") {
							e.preventDefault();
							e.stopPropagation();
							closeFilling();
						}
					}}
				>
					<div className="text-omp-xs font-medium text-[var(--omp-muted)]">{t("invPanel.templates.fillArgs")}</div>
					<div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
						{variables.map(variable => (
							<label key={variable} className="flex flex-col gap-0.5 text-omp-xs text-[var(--omp-dim)]">
								<span className="font-mono">{variable}</span>
								<input
									className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
									onChange={e => {
										const nextVal = e.target.value;
										setVarValues(prev => {
											const next = { ...prev };
											if (nextVal) next[variable] = nextVal;
											else delete next[variable];
											return next;
										});
									}}
									onKeyDown={e => {
										if (isImeKeyEvent(e)) return;
										if (e.key === "Enter") {
											e.preventDefault();
											onInsert(substituteTemplateVariables(body, varValues));
											closeFilling();
										}
									}}
									type="text"
									value={varValues[variable] ?? ""}
								/>
							</label>
						))}
					</div>
					<div className="flex justify-end gap-1.5">
						<Button onClick={closeFilling} size="sm" variant="ghost">
							{t("common.cancel")}
						</Button>
						<Button
							onClick={() => {
								onInsert(substituteTemplateVariables(body, varValues));
								closeFilling();
							}}
							size="sm"
							variant="primary"
						>
							{t("invPanel.templates.insert")}
						</Button>
					</div>
				</div>
			)}
			{expanded && body && (
				<pre className="mt-2 max-h-48 overflow-auto rounded border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] p-2 font-mono text-omp-xs whitespace-pre-wrap text-[var(--omp-muted)]">
					{body}
				</pre>
			)}
		</div>
	);
}

interface TemplateEditorDraft {
	tabId: string | null;
	previousName?: string;
	name: string;
	scope: "user" | "project";
	description: string;
	argumentHint: string;
	body: string;
}

function TemplatesTab({
	resource,
	visible,
	externalQuery,
	onInserted,
}: {
	resource: RpcResource<RpcPromptTemplatesResult>;
	visible: boolean;
	externalQuery?: string;
	onInserted?: () => void;
}) {
	const t = useT();
	const activeTabId = useTabsStore(s => s.activeTabId);
	const [localQuery, setLocalQuery] = useState("");
	const query = externalQuery ?? localQuery;
	const hasCrud = typeof window.omp?.templates?.list === "function";
	const [diskTemplates, setDiskTemplates] = useState<IpcPromptTemplate[]>([]);
	const [editor, setEditor] = useState<TemplateEditorDraft | null>(null);
	const [saving, setSaving] = useState(false);
	const savingRef = useRef(false);
	const [deleting, setDeleting] = useState<{ template: IpcPromptTemplate; tabId: string | null } | null>(null);
	const [deletingBusy, setDeletingBusy] = useState(false);
	const deletingBusyRef = useRef(false);

	useAutoLoad(resource, visible);

	const diskReqRef = useRef(0);
	const diskRouteRef = useRef(resource.routeKey);

	const loadDiskTemplates = useCallback(async () => {
		if (!hasCrud) return;
		const reqId = ++diskReqRef.current;
		try {
			const list = await window.omp.templates.list(activeTabId ?? undefined);
			if (reqId !== diskReqRef.current) return;
			if (Array.isArray(list)) setDiskTemplates(list);
		} catch {
			// Best-effort alongside RPC discovery.
		}
	}, [hasCrud, activeTabId]);

	useEffect(() => {
		if (diskRouteRef.current !== resource.routeKey) {
			diskRouteRef.current = resource.routeKey;
			diskReqRef.current += 1;
			setDiskTemplates([]);
		}
		if (visible && hasCrud) void loadDiskTemplates();
		return () => {
			diskReqRef.current += 1;
		};
	}, [visible, hasCrud, loadDiskTemplates, resource.routeKey]);

	const allTemplates = useMemo<MergedTemplate[]>(() => {
		const byKey = new Map<string, MergedTemplate>();
		for (const disk of diskTemplates) {
			const source = disk.scope === "project" ? "(project)" : "(user)";
			const key = `${disk.scope}:${disk.name}`;
			byKey.set(key, {
				key,
				name: disk.name,
				source,
				description: disk.description,
				argumentHint: disk.argumentHint || undefined,
				disk,
			});
		}
		for (const rpcTpl of resource.data?.templates ?? []) {
			const inferredScope = rpcTpl.source.includes("project")
				? "project"
				: rpcTpl.source.includes("user")
					? "user"
					: null;
			const matchingKey = inferredScope ? `${inferredScope}:${rpcTpl.name}` : null;
			if (matchingKey && byKey.has(matchingKey)) continue;
			const key = `${rpcTpl.source}:${rpcTpl.name}`;
			byKey.set(key, {
				key,
				name: rpcTpl.name,
				source: rpcTpl.source,
				description: rpcTpl.description,
				argumentHint: rpcTpl.argumentHint,
			});
		}
		return Array.from(byKey.values());
	}, [diskTemplates, resource.data]);

	const templates = useMemo(() => {
		const filteredNames = new Set(
			filterTemplates(
				allTemplates.map(tpl => ({
					name: tpl.name,
					source: tpl.source,
					description: tpl.description,
					argumentHint: tpl.argumentHint,
				})),
				query,
			).map(tpl => `${tpl.source}:${tpl.name}`),
		);
		return allTemplates
			.filter(tpl => filteredNames.has(`${tpl.source}:${tpl.name}`))
			.sort((a, b) => a.name.localeCompare(b.name));
	}, [allTemplates, query]);
	const total = allTemplates.length;

	const insertIntoComposer = (text: string) => {
		if (!activeTabId) {
			toast({ variant: "warning", message: t("invPanel.notConnected") });
			return;
		}
		const EventCtor = (typeof window !== "undefined" && window.CustomEvent) || CustomEvent;
		window.dispatchEvent(
			new EventCtor("omp:insert-mention", {
				detail: { rawText: text, tabId: activeTabId },
			}),
		);
		toast({ variant: "success", message: t("invPanel.templates.inserted") });
		onInserted?.();
	};

	const saveEditor = async () => {
		if (!editor || !hasCrud || savingRef.current) return;
		const targetTabId = editor.tabId ?? activeTabId ?? undefined;
		savingRef.current = true;
		setSaving(true);
		try {
			const res = await window.omp.templates.save(
				{
					name: editor.name,
					previousName: editor.previousName,
					createOnly: !editor.previousName,
					scope: editor.scope,
					description: editor.description,
					argumentHint: editor.argumentHint,
					body: editor.body,
				},
				targetTabId,
			);
			if (!res.ok) {
				toast({
					variant: "error",
					title: t("invPanel.templates.saveFailed"),
					message: res.error ?? t("common.unknownError"),
				});
				return;
			}
			setEditor(null);
			toast({ variant: "success", message: t("invPanel.templates.saved") });
			await loadDiskTemplates();
			if (resource.ready) void resource.reload();
		} catch (cause) {
			toast({ variant: "error", title: t("invPanel.templates.saveFailed"), message: describeError(cause) });
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	};

	const confirmDelete = async () => {
		const target = deleting;
		if (!target || !hasCrud || deletingBusyRef.current) return;
		deletingBusyRef.current = true;
		setDeletingBusy(true);
		setDeleting(null);
		try {
			const res = await window.omp.templates.remove(
				target.template.scope,
				target.template.name,
				target.tabId ?? undefined,
			);
			if (!res.ok) {
				toast({
					variant: "error",
					title: t("invPanel.templates.deleteFailed"),
					message: res.error ?? t("common.unknownError"),
				});
				return;
			}
			toast({ variant: "success", message: t("invPanel.templates.deleted") });
			await loadDiskTemplates();
			if (resource.ready) void resource.reload();
		} catch (cause) {
			toast({ variant: "error", title: t("invPanel.templates.deleteFailed"), message: describeError(cause) });
		} finally {
			deletingBusyRef.current = false;
			setDeletingBusy(false);
		}
	};

	const listContent =
		templates.length === 0 ? (
			total === 0 ? (
				<EmptyNote description={t("invPanel.templates.emptyHint")} icon={FileText}>
					{t("invPanel.templates.empty")}
				</EmptyNote>
			) : (
				<EmptyNote icon={Search}>{t("invPanel.noMatch")}</EmptyNote>
			)
		) : (
			<div className="flex flex-col gap-2">
				{templates.map(tpl => (
					<TemplateRow
						key={tpl.key}
						onDelete={hasCrud ? disk => setDeleting({ template: disk, tabId: activeTabId }) : undefined}
						onEdit={
							hasCrud
								? disk =>
										setEditor({
											tabId: activeTabId,
											previousName: disk.name,
											name: disk.name,
											scope: disk.scope,
											description: disk.description,
											argumentHint: disk.argumentHint,
											body: disk.body,
										})
								: undefined
						}
						onInsert={insertIntoComposer}
						template={tpl}
					/>
				))}
			</div>
		);

	return (
		<TabPanel visible={visible}>
			<div className="flex flex-wrap items-center gap-2">
				<div className="min-w-0 flex-1">
					<ListToolbar
						query={query}
						onQuery={setLocalQuery}
						placeholder={t("invPanel.search.templates")}
						shown={templates.length}
						total={total}
						loading={resource.loading}
						onRefresh={() => {
							void loadDiskTemplates();
							if (resource.ready) void resource.reload();
						}}
						ready={resource.ready || hasCrud}
						disabledReason={t("invPanel.notConnected")}
						t={t}
						showSearch={externalQuery === undefined}
					/>
				</div>
				{hasCrud && (
					<Button
						icon={<Plus size={12} />}
						onClick={() =>
							setEditor({
								tabId: activeTabId,
								name: "",
								scope: "user",
								description: "",
								argumentHint: "",
								body: "",
							})
						}
						size="sm"
						variant="primary"
					>
						{t("invPanel.templates.new")}
					</Button>
				)}
			</div>
			{editor && (
				<div
					className="flex flex-col gap-2 rounded-lg border border-[var(--omp-border)] p-3"
					data-owns-escape=""
					onKeyDown={e => {
						if (!isImeKeyEvent(e) && e.key === "Escape") {
							e.preventDefault();
							e.stopPropagation();
							setEditor(null);
						}
					}}
				>
					<div className="text-omp-sm font-semibold text-[var(--omp-text)]">
						{t(editor.previousName ? "invPanel.templates.editTitle" : "invPanel.templates.newTitle")}
					</div>
					<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
							<span>{t("invPanel.templates.fieldName")}</span>
							<input
								className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 font-mono text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
								onChange={e => setEditor({ ...editor, name: e.target.value })}
								placeholder="code-review"
								type="text"
								value={editor.name}
							/>
						</label>
						<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
							<span>{t("invPanel.templates.fieldScope")}</span>
							<select
								className="rounded border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] px-2 py-1 text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
								disabled={Boolean(editor.previousName)}
								onChange={e =>
									setEditor({ ...editor, scope: e.target.value === "project" ? "project" : "user" })
								}
								value={editor.scope}
							>
								<option value="user">{t("invPanel.templates.scopeUser")}</option>
								<option value="project">{t("invPanel.templates.scopeProject")}</option>
							</select>
						</label>
						<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
							<span>{t("invPanel.templates.fieldDescription")}</span>
							<input
								className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
								onChange={e => setEditor({ ...editor, description: e.target.value })}
								placeholder={t("invPanel.templates.fieldDescriptionPlaceholder")}
								type="text"
								value={editor.description}
							/>
						</label>
						<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
							<span>{t("invPanel.templates.fieldArgs")}</span>
							<input
								className="rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 font-mono text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
								onChange={e => setEditor({ ...editor, argumentHint: e.target.value })}
								placeholder="<file> [focus]"
								type="text"
								value={editor.argumentHint}
							/>
						</label>
					</div>
					<label className="flex flex-col gap-1 text-omp-xs text-[var(--omp-muted)]">
						<span>{t("invPanel.templates.fieldBody")}</span>
						<textarea
							className="min-h-24 rounded border border-[var(--omp-border)] bg-transparent p-2 font-mono text-omp-sm text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
							onChange={e => setEditor({ ...editor, body: e.target.value })}
							placeholder={t("invPanel.templates.fieldBodyPlaceholder")}
							rows={5}
							value={editor.body}
						/>
					</label>
					<div className="flex justify-end gap-2">
						<Button onClick={() => setEditor(null)} size="sm" variant="ghost">
							{t("common.cancel")}
						</Button>
						<Button
							disabled={saving || !editor.name.trim() || !editor.body.trim()}
							loading={saving}
							onClick={() => void saveEditor()}
							size="sm"
							variant="primary"
						>
							{t("common.save")}
						</Button>
					</div>
				</div>
			)}
			{diskTemplates.length > 0 ? listContent : <ResourceGate resource={resource}>{() => listContent}</ResourceGate>}
			<ConfirmDialog
				busy={deletingBusy}
				confirmLabel={t("invPanel.templates.delete")}
				message={t("invPanel.templates.deleteConfirm", { name: deleting?.template.name ?? "" })}
				onCancel={() => setDeleting(null)}
				onConfirm={() => void confirmDelete()}
				open={deleting !== null}
				title={t("invPanel.templates.delete")}
			/>
		</TabPanel>
	);
}

// ============================================================================
// Memory tab
// ============================================================================

function MemoryStatusCard({ report, t }: { report: RpcMemoryReport; t: TFn }) {
	const status = report.status;
	if (!status) return null;
	const counts: Array<[string, number]> = [];
	if (status.workingCount !== undefined) counts.push([t("invPanel.memory.working"), status.workingCount]);
	if (status.episodicCount !== undefined) counts.push([t("invPanel.memory.episodic"), status.episodicCount]);
	if (status.tripleCount !== undefined) counts.push([t("invPanel.memory.triples"), status.tripleCount]);
	const details: Array<[string, string]> = [];
	if (status.scope) details.push([t("invPanel.memory.scope"), status.scope]);
	if (status.retainBank) details.push([t("invPanel.memory.retainBank"), status.retainBank]);
	if (status.recallBanks && status.recallBanks.length > 0)
		details.push([t("invPanel.memory.recallBanks"), status.recallBanks.join(", ")]);
	if (status.database) details.push([t("invPanel.memory.database"), status.database]);
	if (status.lastMemory) details.push([t("invPanel.memory.lastMemory"), status.lastMemory]);
	if (status.lastRecall !== undefined)
		details.push([
			t("invPanel.memory.lastRecall"),
			status.lastRecall ? t("invPanel.memory.yes") : t("invPanel.memory.no"),
		]);
	if (status.message) details.push([t("invPanel.memory.message"), status.message]);
	return (
		<div className="flex flex-col gap-2 rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5">
			<div className="flex flex-wrap items-center gap-1.5">
				<Badge variant={status.active ? "success" : "error"} dot>
					{status.active ? t("invPanel.memory.active") : t("invPanel.memory.inactive")}
				</Badge>
				<Badge variant={status.writable ? "success" : "muted"} dot={status.writable}>
					{t("invPanel.memory.writable")}: {t(status.writable ? "invPanel.memory.yes" : "invPanel.memory.no")}
				</Badge>
				<Badge variant={status.searchable ? "info" : "muted"} dot={status.searchable}>
					{t("invPanel.memory.searchable")}: {t(status.searchable ? "invPanel.memory.yes" : "invPanel.memory.no")}
				</Badge>
			</div>
			{counts.length > 0 && (
				<div className="flex flex-wrap gap-x-4 gap-y-1 text-omp-sm text-[var(--omp-dim)]">
					{counts.map(([label, value]) => (
						<span key={label}>
							{label}: <span className="tabular-nums text-[var(--omp-text)]">{value}</span>
						</span>
					))}
				</div>
			)}
			{details.length > 0 && (
				<div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-omp-sm">
					{details.map(([label, value]) => (
						<Fragment key={label}>
							<span className="text-[var(--omp-dim)]">{label}</span>
							<span className="break-words text-[var(--omp-text)]">{value}</span>
						</Fragment>
					))}
				</div>
			)}
			{status.error && (
				<div className="text-omp-sm break-words text-[var(--omp-error)]">{describeError(status.error)}</div>
			)}
		</div>
	);
}

function MemoryTab({ resource, visible }: { resource: RpcResource<RpcMemoryReport>; visible: boolean }) {
	const t = useT();
	const [statsOpen, setStatsOpen] = useState(false);
	useAutoLoad(resource, visible);
	const report = resource.data;
	return (
		<TabPanel visible={visible}>
			<div className="flex items-center gap-2">
				<span className="min-w-0 flex-1 truncate text-omp-md font-medium text-[var(--omp-text)]">
					{report?.backend ?? t("invPanel.tabs.memory")}
					{report?.entryCount !== undefined && (
						<span className="ml-2 text-omp-xs font-normal tabular-nums text-[var(--omp-dim)]">
							{t("invPanel.memory.entries", { count: report.entryCount })}
						</span>
					)}
				</span>
				<RefreshButton
					disabledReason={!resource.ready ? t("invPanel.notConnected") : undefined}
					loading={resource.loading}
					onRefresh={() => void resource.reload()}
					label={t("invPanel.refresh")}
					ready={resource.ready}
				/>
			</div>
			<ResourceGate resource={resource}>
				{data => (
					<>
						<MemoryStatusCard report={data} t={t} />
						{data.stats && (
							<div className="overflow-hidden rounded-lg border border-[var(--omp-border-muted)]">
								<button
									className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-omp-sm font-semibold text-[var(--omp-text)] transition-colors hover:bg-[var(--omp-bg-tertiary)]"
									onClick={() => setStatsOpen(open => !open)}
									type="button"
								>
									{statsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
									{t("invPanel.memory.stats")}
								</button>
								{statsOpen && (
									<pre className="max-h-64 overflow-auto border-t border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] px-3 py-2 font-mono text-omp-xs leading-relaxed break-words whitespace-pre-wrap text-[var(--omp-muted)]">
										{data.stats}
									</pre>
								)}
							</div>
						)}
						{data.diagnosis && (
							<div className="rounded-lg border border-[var(--omp-border-muted)] px-3 py-2.5">
								<div className="mb-1.5 text-omp-sm font-semibold text-[var(--omp-text)]">
									{t("invPanel.memory.diagnosis")}
								</div>
								<div className="text-omp-md text-[var(--omp-muted)]">
									<MarkdownRenderer content={data.diagnosis} />
								</div>
							</div>
						)}
						{!data.status && !data.stats && !data.diagnosis && <EmptyNote>{t("invPanel.memory.bare")}</EmptyNote>}
					</>
				)}
			</ResourceGate>
		</TabPanel>
	);
}

// ============================================================================
// Window
// ============================================================================

export interface InventoryPanelProps {
	open: boolean;
	onClose: () => void;
	/** Deep-link a specific tab on open (defaults to "plugins"). */
	initialTab?: TabId;
}

function InventoryContent({
	active,
	initialTab,
	embedded,
	query,
	onClose,
}: {
	active: boolean;
	initialTab: TabId;
	embedded: boolean;
	query?: string;
	onClose?: () => void;
}) {
	const tabRpc = useTabRpc();
	const t = useT();
	const [tab, setTab] = useState<TabId>(initialTab);
	const [detailPlugin, setDetailPlugin] = useState<RpcPluginInfo | null>(null);
	const [prevActive, setPrevActive] = useState(active);
	const [prevInitialTab, setPrevInitialTab] = useState(initialTab);
	// Reopening deep-links to the requested tab and drops any open detail drawer before paint.
	if (active !== prevActive || initialTab !== prevInitialTab) {
		setPrevActive(active);
		setPrevInitialTab(initialTab);
		if (active) {
			setTab(initialTab);
			setDetailPlugin(null);
		}
	}
	const plugins = useRpcResource<RpcPluginsResult>(() => tabRpc.getPlugins());
	const marketplaces = useRpcResource<RpcMarketplacesResult>(() => tabRpc.getMarketplaces());
	const templates = useRpcResource<RpcPromptTemplatesResult>(() => tabRpc.getPromptTemplates());
	const memory = useRpcResource<RpcMemoryReport>(() => tabRpc.getMemoryReport());
	const [prevRouteKey, setPrevRouteKey] = useState(plugins.routeKey);
	if (prevRouteKey !== plugins.routeKey) {
		setPrevRouteKey(plugins.routeKey);
		setDetailPlugin(null);
	}

	const tabs = useMemo<TabItem[]>(
		() => [
			{ id: "plugins", label: t("invPanel.tabs.plugins"), badge: plugins.data?.plugins.length },
			{ id: "marketplaces", label: t("invPanel.tabs.marketplaces"), badge: marketplaces.data?.marketplaces.length },
			{ id: "templates", label: t("invPanel.tabs.templates"), badge: templates.data?.templates.length },
			{ id: "memory", label: t("invPanel.tabs.memory") },
		],
		[t, plugins.data, marketplaces.data, templates.data],
	);

	const footer =
		tab === "plugins"
			? t("invPanel.footer.plugins")
			: tab === "marketplaces"
				? t("marketplace.footerNote")
				: t("invPanel.readonlyNote");

	return (
		<div
			className={cx(
				"relative flex flex-col overflow-hidden",
				embedded ? "settings-embedded-panel" : "omp-docked-fill h-[72vh]",
				detailPlugin && "settings-plugin-detail-open",
			)}
		>
			<Tabs
				tabs={tabs}
				activeId={tab}
				onChange={id => setTab(id as TabId)}
				className="shrink-0 px-2"
				ariaLabel={t("invPanel.title")}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<PluginsTab
					externalQuery={query}
					onBrowseMarketplaces={() => setTab("marketplaces")}
					onOpenDetail={setDetailPlugin}
					resource={plugins}
					visible={active && tab === "plugins"}
				/>
				<MarketplacesTab
					externalQuery={query}
					onPluginChanged={plugins.loaded ? plugins.reload : undefined}
					resource={marketplaces}
					visible={active && tab === "marketplaces"}
				/>
				<TemplatesTab
					externalQuery={query}
					onInserted={() => {
						if (onClose) onClose();
						useUiStore.getState().returnToConversation();
					}}
					resource={templates}
					visible={active && tab === "templates"}
				/>
				<MemoryTab resource={memory} visible={active && tab === "memory"} />
			</div>
			<div className="shrink-0 border-t border-(--omp-border-muted) px-4 py-2 text-omp-xs leading-relaxed text-(--omp-dim)">
				{footer}
			</div>
			{/* Drill-in detail drawer — covers the window body until dismissed. */}
			{detailPlugin && (
				<PluginDetailDrawer
					key={detailPlugin.id ?? detailPlugin.name}
					onChanged={plugins.reload}
					onClose={() => setDetailPlugin(null)}
					plugin={detailPlugin}
				/>
			)}
		</div>
	);
}

export function InventorySettingsPage({ initialTab = "plugins", query }: { initialTab?: TabId; query: string }) {
	const t = useT();
	return (
		<div className="space-y-5">
			<SettingsPageIntro description={t("settings.resources.description")} />
			<InventoryContent active embedded initialTab={initialTab} query={query} />
		</div>
	);
}

export function InventoryPanel({ open, onClose, initialTab = "plugins" }: InventoryPanelProps) {
	const t = useT();
	return (
		<Modal dockable bodyClassName="p-0" open={open} onClose={onClose} title={t("invPanel.title")} size="lg">
			<InventoryContent active={open} embedded={false} initialTab={initialTab} onClose={onClose} />
		</Modal>
	);
}
