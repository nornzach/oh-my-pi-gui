import { AlertTriangle, Download, Plug, Plus, Puzzle, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isConnectorActive, scoreConnectorMatch, toConnectorMcpConfig } from "../../../shared/connector-utils";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { useUiStore } from "../../stores/ui";
import { Button, Spinner } from "../common";
import { CopyButton } from "../common/CopyButton";
import { McpServerWizard } from "../panels/mcp/McpServerWizard";
import { BotConnectorOAuthBar, BotConnectorRow, resolveConnectorScope } from "./BotConnectorCard";
import { useBotWorkspaceActive } from "./bot-workspace-context";

const CONNECTOR_POPOVER_LIMIT = 500;

export type ConnectorFilterTab = "active" | "mcp" | "plugins";

export interface BotConnectorPopoverProps {
	open: boolean;
	botId: string;
	onClose: () => void;
	onSummaryChange?: (activeCount: number) => void;
}

export function BotConnectorPopover({ open, botId, onClose, onSummaryChange }: BotConnectorPopoverProps) {
	const t = useT();
	const panelRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const userPickedTabRef = useRef(false);
	const prevBotIdRef = useRef(botId);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const snapshot = useBotHostStore(s => s.connectorSnapshot);
	const snapshotBotId = useBotHostStore(s => s.connectorSnapshotBotId);
	const loading = useBotHostStore(s => s.connectorsLoading);
	const error = useBotHostStore(s => s.connectorsError);
	const pendingOAuth = useBotHostStore(s => s.pendingOAuth);
	const connectorScope = resolveConnectorScope(hostMode, hostBackend, hostCapabilities);

	const [query, setQuery] = useState("");
	const [activeTab, setActiveTab] = useState<ConnectorFilterTab>("active");
	const [wizardOpen, setWizardOpen] = useState(false);

	const loadConnectors = useCallback(
		async (refresh = false, allowSeed = false) => {
			try {
				await useBotHostStore.getState().searchConnectors("", {
					refresh,
					botId,
					bootIfNeeded: true,
					...(allowSeed ? { allowSeed: true } : {}),
					limit: CONNECTOR_POPOVER_LIMIT,
				});
			} catch {
				// Error is captured cleanly in store.connectorsError.
			}
		},
		[botId],
	);

	const handleExplicitReload = useCallback(
		(allowSeed = false) => {
			const st = useBotHostStore.getState();
			if (st.connectorsLoading && st.connectorsLoadingBotId === botId) return;
			void loadConnectors(true, allowSeed);
		},
		[botId, loadConnectors],
	);

	// Propagate live active count to any optional caller callback when cached snapshot updates for this bot.
	useEffect(() => {
		if (!snapshot) return;
		if (botId && snapshotBotId !== botId) return;
		onSummaryChange?.(snapshot.connectedCount + snapshot.installedPluginCount);
	}, [snapshot, snapshotBotId, botId, onSummaryChange]);

	// Reset transient UI state when closing or switching bots so stale wizards/filters never leak.
	useEffect(() => {
		if (!open) {
			setWizardOpen(false);
			useBotHostStore.getState().clearConnectorsError();
			return;
		}
		const st = useBotHostStore.getState();
		if (!(st.connectorsLoading && st.connectorsLoadingBotId === botId)) void loadConnectors(false);
	}, [open, botId, loadConnectors]);

	useEffect(() => {
		if (prevBotIdRef.current === botId) return;
		prevBotIdRef.current = botId;
		userPickedTabRef.current = false;
		setActiveTab("active");
		setQuery("");
		setWizardOpen(false);
	}, [botId]);

	const switchingBot = Boolean(botId) && snapshotBotId !== null && snapshotBotId !== botId;

	// Auto-select a non-empty tab on initial load if Active is empty and the user hasn't picked a tab yet.
	useEffect(() => {
		if (!open || !snapshot || switchingBot || userPickedTabRef.current) return;
		const hasActive = snapshot.items.some(isConnectorActive);
		if (hasActive) return;
		const hasMcp = snapshot.items.some(item => item.itemType === "mcp");
		setActiveTab(hasMcp ? "mcp" : "plugins");
	}, [open, snapshot, switchingBot]);

	const workspaceActive = useBotWorkspaceActive();
	const effectiveOpen = workspaceActive && open;

	// Focus search input only when opening (not on parent re-renders or while wizard is open).
	useEffect(() => {
		if (!effectiveOpen) return;
		searchInputRef.current?.focus();
	}, [effectiveOpen]);

	useEffect(() => {
		if (!effectiveOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				// Let ConfirmDialog / McpServerWizard modals own Escape first.
				if (wizardOpen || document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				event.stopPropagation();
				onCloseRef.current();
			}
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as HTMLElement | null;
			if (target?.closest("[data-bot-connector-trigger]")) return;
			// Clicks inside portaled modals (ConfirmDialog, McpServerWizard) must NOT unmount the popover.
			if (target?.closest('[role="dialog"], .omp-dialog-overlay')) return;
			if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
				onCloseRef.current();
			}
		};
		document.addEventListener("keydown", onKeyDown);
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [effectiveOpen, wizardOpen]);

	const allItems = switchingBot ? [] : (snapshot?.items ?? []);

	const activeItems = useMemo(() => allItems.filter(isConnectorActive), [allItems]);
	const mcpItems = useMemo(() => allItems.filter(item => item.itemType === "mcp"), [allItems]);
	const pluginItems = useMemo(() => {
		const list = allItems.filter(item => item.itemType === "plugin");
		return [...list].sort((a, b) => Number(Boolean(b.installed)) - Number(Boolean(a.installed)));
	}, [allItems]);

	const trimmedQuery = query.trim();

	// Instant client-side filtering — zero RPCs per keystroke!
	const visibleItems = useMemo(() => {
		if (trimmedQuery) {
			const terms = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
			return allItems
				.map(item => ({ item, score: scoreConnectorMatch(item, terms) }))
				.filter(entry => entry.score > 0)
				.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
				.map(entry => entry.item);
		}
		if (activeTab === "active") return activeItems;
		if (activeTab === "mcp") return mcpItems;
		return pluginItems;
	}, [trimmedQuery, allItems, activeTab, activeItems, mcpItems, pluginItems]);

	const handleOpenPluginsPage = () => {
		onClose();
		useUiStore.getState().openPlugins();
	};

	const handleOpenMcpSettings = () => {
		onClose();
		useUiStore.getState().openSettings("mcp");
	};

	const unavailableReason = switchingBot ? undefined : snapshot?.unavailableReason;
	const matchingPendingOAuth =
		pendingOAuth && (!pendingOAuth.botId || !botId || pendingOAuth.botId === botId) ? pendingOAuth : null;
	const showSeedCatalogsCta =
		snapshot !== null &&
		!switchingBot &&
		snapshot.marketplaceCount === 0 &&
		!error &&
		!unavailableReason &&
		(activeTab === "plugins" || (!trimmedQuery && visibleItems.length === 0));

	const emptyMessage = trimmedQuery
		? t("bots.connectors.empty")
		: activeTab === "active"
			? t("bots.connectors.emptyActive")
			: activeTab === "mcp"
				? t("bots.connectors.emptyMcp")
				: t("bots.connectors.emptyPlugins");

	if (!open) return null;

	return (
		<div
			ref={panelRef}
			role="region"
			aria-label={t("bots.connectors.popoverTitle")}
			data-bot-connector-popover=""
			className="omp-bot-card omp-msg-enter absolute bottom-full left-0 z-30 mb-2 flex max-h-[min(520px,70vh)] w-[min(520px,calc(100vw-2rem))] flex-col overflow-hidden bg-(--omp-bg-elevated) shadow-(--omp-shadow-lg)"
		>
			{/* Header */}
			<div className="flex items-center justify-between gap-2 border-b border-(--omp-border-muted) px-3 py-2.5">
				<div className="flex min-w-0 items-center gap-1.5">
					<Plug size={14} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
						{t("bots.connectors.popoverTitle")}
					</span>
					<span
						data-connector-scope={connectorScope}
						className="shrink-0 rounded-full bg-(--omp-badge-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-muted)"
					>
						{connectorScope === "per-bot-container"
							? t("bots.connectors.scopePerBotContainer")
							: t("bots.connectors.scopeSharedOnHost")}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					<button
						type="button"
						onClick={() => setWizardOpen(true)}
						className="omp-bot-row inline-flex h-6 items-center gap-1 px-2 text-omp-xxs font-medium text-(--omp-accent) hover:text-(--omp-text)"
					>
						<Plus size={12} />
						{t("bots.connectors.addMcpShort")}
					</button>
					{hostMode === "local" && (
						<>
							<button
								type="button"
								aria-label={t("bots.connectors.openPlugins")}
								title={t("bots.connectors.openPlugins")}
								onClick={handleOpenPluginsPage}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Puzzle size={12} />
							</button>
							<button
								type="button"
								aria-label={t("bots.connectors.openMcpSettings")}
								title={t("bots.connectors.openMcpSettings")}
								onClick={handleOpenMcpSettings}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<SlidersHorizontal size={12} />
							</button>
						</>
					)}
					<button
						type="button"
						aria-label={t("bots.connectors.refresh")}
						title={t("bots.connectors.refresh")}
						disabled={loading}
						onClick={() => handleExplicitReload(false)}
						className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
					>
						<RefreshCw size={12} className={cx(loading && "animate-spin")} />
					</button>
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={onClose}
						className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
					>
						<X size={13} />
					</button>
				</div>
			</div>

			{/* Search bar + filter tabs */}
			<div className="flex flex-col gap-2 border-b border-(--omp-border-muted)/70 px-3 py-2">
				<div className="relative flex items-center">
					<Search size={13} className="pointer-events-none absolute left-2.5 text-(--omp-dim)" />
					<input
						ref={searchInputRef}
						type="search"
						value={query}
						onChange={event => setQuery(event.target.value)}
						placeholder={t("bots.connectors.searchPlaceholder")}
						aria-label={t("bots.connectors.searchPlaceholder")}
						className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) pr-2.5 pl-8 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
					/>
				</div>
				<div className="flex items-center gap-1" role="tablist" aria-label={t("bots.connectors.popoverTitle")}>
					{(
						[
							{ id: "active", label: t("bots.connectors.tabActive"), count: activeItems.length },
							{ id: "mcp", label: t("extPanel.tabs.mcp"), count: mcpItems.length },
							{ id: "plugins", label: t("invPanel.tabs.plugins"), count: pluginItems.length },
						] as const
					).map(tab => {
						const selected = !trimmedQuery && activeTab === tab.id;
						return (
							<button
								key={tab.id}
								type="button"
								role="tab"
								aria-selected={selected}
								data-bot-connector-tab={tab.id}
								onClick={() => {
									userPickedTabRef.current = true;
									setActiveTab(tab.id);
									if (trimmedQuery) setQuery("");
								}}
								className={cx(
									"inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-omp-xxs font-medium transition-colors",
									selected
										? "bg-(--omp-selected-bg) text-(--omp-text)"
										: "text-(--omp-muted) hover:bg-(--omp-selected-bg)/50 hover:text-(--omp-text)",
								)}
							>
								<span>{tab.label}</span>
								<span className="rounded-full bg-(--omp-badge-bg) px-1.5 py-px font-mono text-omp-xxs tabular-nums text-(--omp-dim)">
									{tab.count}
								</span>
							</button>
						);
					})}
				</div>
			</div>

			{/* Global OAuth progress / manual code paste / cancel bar (filtered to active bot) */}
			{matchingPendingOAuth && (
				<div className="border-b border-(--omp-border-muted)/70 px-3 py-2">
					<BotConnectorOAuthBar prompt={matchingPendingOAuth} compact />
				</div>
			)}

			{/* Connector list */}
			<div className="min-h-0 flex-1 overflow-y-auto p-2.5">
				{error && (
					<div
						data-bot-connector-error=""
						className="mb-2 flex items-start gap-2 rounded-lg bg-(--omp-error-dim) px-3 py-2 text-omp-xs text-(--omp-error)"
					>
						<AlertTriangle size={14} className="mt-0.5 shrink-0" />
						<span className="min-w-0 flex-1 break-words">{error}</span>
						<CopyButton text={error} />
						<button
							type="button"
							aria-label={t("common.close")}
							onClick={() => useBotHostStore.getState().clearConnectorsError()}
							className="shrink-0 opacity-75 hover:opacity-100"
						>
							<X size={12} />
						</button>
					</div>
				)}
				{!error && unavailableReason && (
					<div
						data-bot-connector-unavailable=""
						className="mb-2 flex items-start gap-2 rounded-lg bg-(--omp-warning-dim) px-3 py-2 text-omp-xs text-(--omp-warning)"
					>
						<AlertTriangle size={14} className="mt-0.5 shrink-0" />
						<span className="min-w-0 flex-1 break-words">{unavailableReason}</span>
					</div>
				)}

				{loading && (!snapshot || switchingBot) ? (
					<div className="flex items-center justify-center py-8">
						<Spinner label={t("common.loading")} />
					</div>
				) : visibleItems.length > 0 ? (
					<div className="flex flex-col gap-1.5">
						{visibleItems.map(item => (
							<BotConnectorRow
								key={`${botId}:${item.itemType}:${item.id}`}
								item={item}
								botId={botId}
								compact
								hideInlineOAuth
							/>
						))}
						{showSeedCatalogsCta && (
							<div className="flex justify-center pt-2">
								<Button
									type="button"
									size="sm"
									variant="secondary"
									disabled={loading}
									data-bot-connector-seed=""
									onClick={() => handleExplicitReload(true)}
								>
									{loading ? <Spinner size="sm" /> : <Download size={12} className="mr-1" />}
									{t("bots.connectors.loadCatalogs")}
								</Button>
							</div>
						)}
					</div>
				) : !error && !unavailableReason ? (
					<div className="flex flex-col items-center gap-2.5 py-8 text-center text-omp-xs text-(--omp-muted)">
						<span>{emptyMessage}</span>
						{showSeedCatalogsCta && (
							<Button
								type="button"
								size="sm"
								variant="secondary"
								disabled={loading}
								data-bot-connector-seed=""
								onClick={() => handleExplicitReload(true)}
							>
								{loading ? <Spinner size="sm" /> : <Download size={12} className="mr-1" />}
								{t("bots.connectors.loadCatalogs")}
							</Button>
						)}
					</div>
				) : null}
			</div>

			{/* Full MCP Server Wizard Modal (headers, stdio args/env, scope, platforms, pre-save test) */}
			<McpServerWizard
				open={workspaceActive && wizardOpen}
				onClose={() => setWizardOpen(false)}
				onAdded={() => {
					setWizardOpen(false);
					userPickedTabRef.current = true;
					setActiveTab("mcp");
					setQuery("");
				}}
				initialValues={{ transport: "http", scope: "user" }}
				onTestServer={async (name, config, scope) => {
					const res = await useBotHostStore.getState().runConnectorAction(
						{
							itemType: "mcp",
							action: "test",
							id: name,
							scope,
							mcpConfig: toConnectorMcpConfig(config),
						},
						botId,
					);
					if (!res.ok) return { ok: false, error: res.error || res.message };
					return { ok: true, toolNames: res.toolNames, toolCount: res.toolNames?.length ?? 0 };
				}}
				onSaveServer={async (name, config, scope) => {
					const res = await useBotHostStore.getState().runConnectorAction(
						{
							itemType: "mcp",
							action: "add_mcp",
							id: name,
							scope,
							mcpConfig: toConnectorMcpConfig(config),
						},
						botId,
					);
					if (!res.ok) return { ok: false, error: res.error || res.message };
					return { ok: true, message: t("bots.connectors.ok.add_mcp", { name }) };
				}}
			/>
		</div>
	);
}
