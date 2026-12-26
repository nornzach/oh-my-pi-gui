import {
	Command,
	FolderOpen,
	Gauge,
	GitBranch,
	Info,
	Menu,
	MoreHorizontal,
	PanelLeft,
	PanelRight,
	Pencil,
	Share2,
	SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SessionStats } from "../../../shared/rpc-types";
import { useActiveTabRouteReady } from "../../hooks/use-active-tab-route";
import { useSessionList } from "../../hooks/use-session-list";
import { useWorkingTreeChangeCount } from "../../hooks/use-working-tree-changes";
import { cx, formatCost, formatDuration, formatPercent, formatTokens } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { onEscape } from "../../lib/keymap";
import { useNowTick } from "../../lib/now-tick";
import { isRecording, subscribeRecording, toggleRecording } from "../../lib/recording";
import { sessionDisplayTitle } from "../../lib/session-title";
import { useTabRpc } from "../../lib/tab-rpc";
import { headerHasAppMenu } from "../../lib/window-chrome";
import { pickAndMoveSession } from "../../lib/workspace-dirs";
import { useAgentPagesStore, useShownAgentPage } from "../../stores/agent-pages";
import { useMessagesStore } from "../../stores/messages";
import { useModelStore } from "../../stores/model";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { useActiveTabKind } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { type ToolsStore, useToolsStore } from "../../stores/tools";
import { activeWorkspacePage, useUiStore } from "../../stores/ui";
import { AgentCrumbs, AgentTitleStatus } from "../agents/AgentTitle";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuItem } from "../common/ContextMenu";
import { NotificationBell } from "./NotificationBell";
import {
	buildSettledExecutionRanges,
	sessionCacheHitPercent,
	sessionExecutionDurationFromSettled,
} from "./session-metrics";
import { TokenMeterPopover } from "./TokenMeterPopover";
import { ViewControlsPopover } from "./ViewControlsPopover";

/**
 * Unified compact desktop toolbar (36px single-row with embedded tabs).
 * Right cluster holds only global notifications + current-session controls:
 * [status dot] [NotificationBell] ["..." session & view menu] [PanelRight].
 */
export function TitleBar({ tabs }: { tabs?: ReactNode } = {}) {
	const tabRpc = useTabRpc();
	const t = useT();
	const tabId = useRuntimeTabId();
	// A shown subagent page puts its agent in the breadcrumb and its facts in the slots.
	const pageAgentId = useShownAgentPage(tabId);
	const sessionId = useSessionStore(s => s.sessionId);
	const sessionName = useSessionStore(s => s.sessionName);
	const status = useSessionStore(s => s.status);
	const isStreaming = useSessionStore(s => s.isStreaming);
	const advisorStatus = useSessionStore(s => s.advisorStatus);
	const recording = useSyncExternalStore(subscribeRecording, isRecording, () => false);
	const isCompacting = useSessionStore(s => s.isCompacting);
	const isBackgroundCompacting = useSessionStore(s => s.isBackgroundCompacting);
	const collabReadOnly = useSessionStore(s => s.collab?.readOnly === true);
	// A manual compaction or handoff sends no agent event; its request marks the tab busy.
	const manualMaintenance = useSessionStore(s => s.manualMaintenance);
	const statsPulse = useSessionStore(s => s.statsPulse);
	const isChat = useActiveTabKind() === "chat";
	const routeReady = useActiveTabRouteReady();

	const planModeEnabled = useSessionStore(s => s.planModeEnabled);
	const awaitingModelSince = useSessionStore(s => s.awaitingModelSince);
	const messages = useMessagesStore(s => s.messages);
	const streamingMessage = useMessagesStore(s => s.streamingMessage);
	// Subscribe only to tool start/end transitions (O(1) version counter; ignores 16ms streamingArgs/partialResult churn).
	const toolsTimingVersion = useToolsStore(s => s.timingVersion);
	const hasRunningTool = useToolsStore(s => {
		if (s.liveToolCount === 0) return false;
		for (const tool of s.activeTools.values()) {
			if ((tool.status === "running" || tool.status === "pending") && tool.endTime === null) return true;
		}
		return false;
	});
	const sidebarVisible = useUiStore(s => s.sidebarVisible);
	const toggleSidebar = useUiStore(s => s.toggleSidebar);
	const panelVisible = useUiStore(s => s.panelVisible);
	const panelTab = useUiStore(s => s.panelTab);
	const workspacePageOpen = useUiStore(s => activeWorkspacePage(s) !== null);
	const togglePanel = useUiStore(s => s.togglePanel);
	const openChanges = useUiStore(s => s.openChanges);
	const openCommandPalette = useUiStore(s => s.openCommandPalette);
	const openShareSession = useUiStore(s => s.openShareSession);
	const openSessionInfo = useUiStore(s => s.openSessionInfo);
	const openBranchPicker = useUiStore(s => s.openBranchPicker);
	const openSessionTree = useUiStore(s => s.openSessionTree);
	const { sessions } = useSessionList("local");

	const renameRequested = useUiStore(state => state.renameDialogOpen);
	const [nameTarget, setNameTarget] = useState<{ tabId: string | null; sessionId: string } | null>(null);
	const editingName = nameTarget !== null && nameTarget.tabId === tabId && nameTarget.sessionId === sessionId;
	const [actionsMenu, setActionsMenu] = useState<ContextMenuAnchor | null>(null);
	const [viewControlsOpen, setViewControlsOpen] = useState(false);
	const [movingWorkspace, setMovingWorkspace] = useState(false);
	const actionsButtonRef = useRef<HTMLButtonElement | null>(null);
	const [meterAnchor, setMeterAnchor] = useState<{ x: number; y: number } | null>(null);
	const nameSettledRef = useRef(false);
	const [draft, setDraft] = useState("");
	const [stats, setStats] = useState<SessionStats | null>(null);
	const now = useNowTick(isStreaming || hasRunningTool);
	const nameInputRef = useRef<HTMLInputElement>(null);
	const statsMessageCount = messages.length;
	// A settled transcript append and a fresh sidecar snapshot are the two things
	// that can move these figures. Mid-run appends come several times a turn, so
	// only the pulse may re-queue a stats command there — the serial command queue
	// has to stay free for the agent's own traffic.
	const statsTrigger = isStreaming ? `streaming:${statsPulse}` : `idle:${statsMessageCount}:${statsPulse}`;
	const prevSessionRef = useRef<string | null>(null);

	useEffect(() => {
		if (!renameRequested) return;
		useUiStore.getState().closeRenameDialog();
		if (status !== "ready") {
			toast({ variant: "warning", message: t("sidecar.notResponding") });
			return;
		}
		setDraft(sessionName ?? "");
		setNameTarget({ tabId, sessionId });
	}, [renameRequested, status, tabId, sessionId, sessionName, t]);
	useEffect(() => {
		if (!editingName && nameTarget) setNameTarget(null);
	}, [editingName, nameTarget]);
	useEffect(() => {
		if (editingName) {
			nameSettledRef.current = false;
			nameInputRef.current?.focus();
			nameInputRef.current?.select();
		}
	}, [editingName]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: close transient popovers when switching tabs or entering an agent page.
	useEffect(() => {
		setMeterAnchor(null);
		setViewControlsOpen(false);
	}, [pageAgentId, tabId]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the settled transcript and the snapshot pulse both refresh the cost figures even when the session ID is stable.
	useEffect(() => {
		if (!sessionId || status !== "ready") {
			setStats(null);
			prevSessionRef.current = null;
			return;
		}
		// Cross-session staleness is the bug: session A's tokens/cost must never
		// display over session B. Within ONE session, keeping the previous read
		// while the refetch is in flight beats a clear-refetch flicker on every
		// message append; the session-id guard rejects mismatched responses.
		if (prevSessionRef.current !== sessionId) setStats(null);
		prevSessionRef.current = sessionId;
		// Compaction rewrites the journal, so a reading taken mid-shake is noise.
		// Streaming is no longer a reason to freeze the figures — the pulse paces it.
		if (isCompacting) return;
		let cancelled = false;
		const requestedSessionId = sessionId;
		const originSession = sessionRuntimeStore<SessionStore>(tabId, "session") ?? useSessionStore;
		void tabRpc
			.getSessionStats()
			.then(response => {
				if (!cancelled && response.success && originSession.getState().sessionId === requestedSessionId) {
					setStats(response.data as SessionStats);
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [sessionId, statsTrigger, status, tabRpc.getSessionStats, tabId, isCompacting]);

	const current = sessions.find(s => s.id === sessionId);
	const displayName = sessionName || (current ? sessionDisplayTitle(current, "") : "") || t("sidebar.newSession");
	const visibleStats = stats?.sessionId === sessionId ? stats : null;
	const modelCost = useModelStore(state => state.model?.cost);
	const modelPricingStatus = useModelStore(state => state.model?.pricingStatus);
	const cacheHit = sessionCacheHitPercent(visibleStats);
	const usedTokens = visibleStats ? (visibleStats.history?.totalTokens ?? visibleStats.tokens.total) : 0;
	const toolsStore = sessionRuntimeStore<ToolsStore>(tabId, "tools") ?? useToolsStore;
	// Pre-memoize settled execution ranges so 1Hz streaming ticks merge in O(1).
	const settledExecution = useMemo(() => {
		void toolsTimingVersion;
		return buildSettledExecutionRanges(messages, toolsStore.getState().activeTools);
	}, [messages, toolsTimingVersion, toolsStore]);
	const executionDuration = sessionExecutionDurationFromSettled(settledExecution, {
		streamingMessage,
		awaitingModelSince,
		isStreaming,
		now,
	});

	const usedCost = visibleStats ? (visibleStats.history?.cost ?? visibleStats.cost) : 0;
	const isIncludedPlan = modelPricingStatus === "included";
	const advisorCost = advisorStatus?.cost ?? 0;
	const metricParts = [
		usedTokens > 0 ? t("titlebar.metric.tokensShort", { count: formatTokens(usedTokens) }) : null,
		isIncludedPlan
			? usedTokens > 0 || usedCost > 0
				? t("modelCompare.included")
				: null
			: usedCost > 0
				? formatCost(usedCost, usedCost < 1 ? 3 : 2)
				: null,
		executionDuration > 0 ? formatDuration(executionDuration) : null,
	].filter((part): part is string => part !== null);
	const metricsSummary = metricParts.join(" · ");
	const metricsTitle = [
		`${t(visibleStats?.history ? "titlebar.metric.historyTokens" : "titlebar.metric.tokens")}: ${visibleStats ? formatTokens(usedTokens) : "—"}`,
		`${t(visibleStats?.history ? "titlebar.metric.historyCost" : "titlebar.metric.cost")}: ${isIncludedPlan ? t("modelCompare.included") : visibleStats ? formatCost(usedCost, 4) : "—"}`,
		advisorCost > 0 ? `${t("advisor.badge.cost")}: ${formatCost(advisorCost, 4)}` : null,
		`${t("titlebar.metric.cacheHit")}: ${formatPercent(cacheHit, 0)}`,
		`${t("titlebar.metric.duration")}: ${formatDuration(executionDuration)}`,
	]
		.filter((line): line is string => line !== null)
		.join("\n");
	const changeCount = useWorkingTreeChangeCount(!isChat);
	const hasChanges = changeCount != null && changeCount > 0;
	const togglePanelLabel = t("titlebar.togglePanel");
	const reviewLabel = hasChanges
		? t("titlebar.review.changes", { count: changeCount, plural: changeCount === 1 ? "" : "s" })
		: togglePanelLabel;
	const inspectorOpen = panelVisible && !workspacePageOpen;
	const diffActive = inspectorOpen && panelTab === "diff";
	const changeWorkspaceDisabled =
		collabReadOnly ||
		!routeReady ||
		status !== "ready" ||
		isStreaming ||
		isCompacting ||
		isBackgroundCompacting ||
		movingWorkspace;

	const commitName = () => {
		if (nameSettledRef.current) return;
		nameSettledRef.current = true;
		const name = draft.trim();
		setNameTarget(null);
		if (!editingName || !name || name === displayName || status !== "ready") return;
		const originSession = sessionRuntimeStore<SessionStore>(tabId, "session") ?? useSessionStore;
		const originId = originSession.getState().sessionId;
		void tabRpc
			.setSessionName(name)
			.then(response => {
				if (response.success) {
					if (originSession.getState().sessionId === originId) originSession.setState({ sessionName: name });
				} else toast({ variant: "error", title: t("titlebar.renameFailed"), message: response.error });
			})
			.catch(error => {
				toast({ variant: "error", title: t("titlebar.renameFailed"), message: String(error) });
			});
	};

	const openMeterFromActions = () => {
		const rect = actionsButtonRef.current?.getBoundingClientRect();
		const viewportWidth = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
		const right = rect && Number.isFinite(rect.right) ? rect.right : viewportWidth - 12;
		const bottom = rect && Number.isFinite(rect.bottom) ? rect.bottom : 36;
		setMeterAnchor({
			x: Math.max(8, Math.min(right - 360, viewportWidth - 368)),
			y: bottom + 6,
		});
	};

	const iconButton =
		"no-drag omp-pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]";
	const working = isStreaming || isCompacting || manualMaintenance != null;
	const statusActive = working || status === "starting" || status === "restarting";
	const statusLabel = working
		? t("titlebar.status.working")
		: status === "ready"
			? t("titlebar.status.ready")
			: status === "starting"
				? t("titlebar.status.connecting")
				: status === "error" || status === "exited" || status === "restarting"
					? t(`titlebar.status.${status}`)
					: status;
	const statusColor = working
		? "var(--omp-accent)"
		: status === "ready"
			? "var(--omp-success)"
			: status === "error" || status === "exited"
				? "var(--omp-error)"
				: "var(--omp-warning)";
	const statusTooltip = metricsSummary ? `${statusLabel}\n${metricsTitle}` : statusLabel;

	// Streamlined overflow menu: strictly current-session & reading-view actions,
	// single-line and scroll-free (workspace/global/experimental tools stay in
	// Sidebar, Command Palette, and the composer context meter).
	const actionMenuItems: ContextMenuItem[] = [
		...(!pageAgentId && (metricParts.length > 0 || isStreaming)
			? [
					{
						id: "session-metrics",
						label: metricsSummary || t("titlebar.metric.tokens"),
						icon: Gauge,
						onSelect: () => {
							setActionsMenu(null);
							openMeterFromActions();
						},
					},
				]
			: []),
		{
			id: "view-controls",
			label: t("chat.quickView.label"),
			icon: SlidersHorizontal,
			onSelect: () => {
				setActionsMenu(null);
				setMeterAnchor(null);
				setViewControlsOpen(true);
			},
		},
		{
			id: "rename-session",
			dividerBefore: true,
			label: t("titlebar.rename"),
			disabled: status !== "ready",
			icon: Pencil,
			onSelect: () => {
				setActionsMenu(null);
				setDraft(sessionName ?? "");
				setNameTarget({ tabId, sessionId });
			},
		},
		...(!isChat && !pageAgentId
			? [
					{
						id: "change-workspace",
						label: t("titlebar.changeWorkspace"),
						disabled: changeWorkspaceDisabled,
						icon: FolderOpen,
						onSelect: () => {
							setActionsMenu(null);
							if (changeWorkspaceDisabled) return;
							setMovingWorkspace(true);
							void pickAndMoveSession(tabId).finally(() => setMovingWorkspace(false));
						},
					},
				]
			: []),
		{
			id: "branch",
			label: t("cmd.branch"),
			icon: GitBranch,
			onSelect: () => {
				setActionsMenu(null);
				openBranchPicker();
			},
		},
		{
			id: "tree",
			label: t("cmd.tree"),
			disabled: isChat,
			icon: GitBranch,
			onSelect: () => {
				setActionsMenu(null);
				openSessionTree();
			},
		},
		{
			id: "share",
			label: t("cmd.share"),
			icon: Share2,
			onSelect: () => {
				setActionsMenu(null);
				openShareSession();
			},
		},
		{
			id: "session-info",
			label: t("cmd.session"),
			icon: Info,
			onSelect: () => {
				setActionsMenu(null);
				openSessionInfo();
			},
		},
	];

	return (
		<header className="omp-titlebar drag-region flex min-h-9 min-w-0 shrink-0 items-start gap-1 overflow-hidden bg-[var(--omp-titlebar-bg)] px-2 py-1.5">
			{headerHasAppMenu() && (
				<button
					type="button"
					aria-label={t("titlebar.appMenu")}
					onClick={event => {
						const { left, bottom } = event.currentTarget.getBoundingClientRect();
						window.omp.windowChrome.showAppMenu({ x: left, y: bottom });
					}}
					title={t("titlebar.appMenu")}
					className={iconButton}
				>
					<Menu size={14} />
				</button>
			)}
			{/* When the sidebar is open, its collapse button lives inside the sidebar's
			    top-left whitespace. When closed, keep the expand toggle here. */}
			{!sidebarVisible && (
				<div className="flex h-6 shrink-0 items-center gap-0.5">
					<button
						type="button"
						aria-label={t("titlebar.toggleSidebar")}
						onClick={toggleSidebar}
						title={t("titlebar.toggleSidebar")}
						className={iconButton}
					>
						<PanelLeft size={14} />
					</button>
					<button
						type="button"
						aria-label={t("titlebar.commands")}
						title={t("titlebar.commands")}
						onClick={openCommandPalette}
						className={iconButton}
					>
						<Command aria-hidden="true" size={14} />
					</button>
				</div>
			)}

			{editingName && (
				<input
					ref={nameInputRef}
					aria-label={t("rename.label")}
					maxLength={120}
					value={draft}
					onChange={event => setDraft(event.target.value)}
					onBlur={commitName}
					onKeyDown={event => {
						if (isImeKeyEvent(event)) return;
						if (event.key === "Enter") commitName();
						onEscape(event, () => {
							nameSettledRef.current = true;
							setNameTarget(null);
						});
					}}
					className="no-drag h-6 min-w-0 max-w-56 shrink-0 rounded-md border border-[var(--omp-input-focus-border)] bg-[var(--omp-input-bg)] px-2 text-omp-xs font-medium text-[var(--omp-text)] outline-none"
				/>
			)}

			{!editingName && pageAgentId && tabId && (
				<div className="omp-titlebar-identity no-drag flex h-6 min-w-0 shrink-0 items-center gap-1">
					<button
						type="button"
						title={t("agents.title.showConversation")}
						onClick={() => useAgentPagesStore.getState().show(tabId, null)}
						className="omp-pressable min-w-0 max-w-40 truncate rounded-md px-1.5 py-0.5 text-omp-xs font-medium text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
					>
						{displayName}
					</button>
					<AgentCrumbs agentId={pageAgentId} tabId={tabId} />
				</div>
			)}

			{tabs ?? <div className="flex-1" />}

			{/* Right cluster: status dot + notifications + overflow ("...") + right panel toggle. */}
			<div className="flex h-6 shrink-0 items-center gap-1">
				{planModeEnabled && (
					<span
						className="no-drag shrink-0 rounded-full border border-[var(--omp-border-accent)] bg-[var(--omp-accent-dim)] px-1.5 py-0.5 text-omp-xxs font-semibold text-[var(--omp-accent)]"
						title={t("titlebar.planMode")}
					>
						{t("titlebar.plan")}
					</span>
				)}

				{recording && (
					<button
						type="button"
						className="no-drag flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[var(--omp-error)] px-1.5 py-0.5 text-omp-xxs font-semibold text-[var(--omp-error)]"
						title={t("record.stopHint")}
						onClick={() => void toggleRecording()}
					>
						<span className="omp-rec-dot inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--omp-error)]" />
						{t("record.badge")}
					</button>
				)}

				{tabs && <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--omp-border-muted)]" />}

				{pageAgentId ? (
					<AgentTitleStatus agentId={pageAgentId} dotOnly />
				) : (
					<span
						role="img"
						aria-label={statusLabel}
						title={statusTooltip}
						className={cx(
							"omp-titlebar-status omp-signal-light no-drag mx-1 shrink-0",
							statusActive && "omp-signal-light--active",
						)}
						style={{ color: statusColor }}
					/>
				)}
				<NotificationBell className={iconButton} iconSize={14} />
				<button
					ref={actionsButtonRef}
					type="button"
					aria-label={t("titlebar.actions")}
					aria-expanded={actionsMenu !== null}
					aria-haspopup="menu"
					title={t("titlebar.actions")}
					onClick={event => {
						setViewControlsOpen(false);
						setMeterAnchor(null);
						if (actionsMenu) {
							setActionsMenu(null);
							return;
						}
						const rect = event.currentTarget.getBoundingClientRect();
						setActionsMenu({
							x: Number.isFinite(rect.left) ? rect.left : 8,
							y: (Number.isFinite(rect.bottom) ? rect.bottom : 36) + 4,
						});
					}}
					className={iconButton}
				>
					<MoreHorizontal aria-hidden="true" size={14} />
				</button>
				{actionsMenu && (
					<ContextMenu
						x={actionsMenu.x}
						y={actionsMenu.y}
						trigger={actionsButtonRef.current}
						onClose={() => setActionsMenu(null)}
						items={actionMenuItems}
					/>
				)}
				{meterAnchor && !pageAgentId && (
					<TokenMeterPopover
						anchor={meterAnchor}
						anchorRef={actionsButtonRef}
						cost={modelCost}
						pricingStatus={modelPricingStatus}
						isStreaming={isStreaming}
						messages={messages}
						onClose={() => setMeterAnchor(null)}
						stats={visibleStats}
					/>
				)}
				<ViewControlsPopover
					hideTrigger
					controlledOpen={viewControlsOpen}
					onControlledClose={() => setViewControlsOpen(false)}
					anchorRef={actionsButtonRef}
				/>
				{/* Right inspector panel toggle + dedicated uncommitted-changes review badge when dirty. */}
				{hasChanges ? (
					<div className="omp-review-toggle no-drag flex h-6 shrink-0 items-center overflow-hidden rounded-md border border-[var(--omp-border-muted)]">
						<button
							type="button"
							aria-label={togglePanelLabel}
							aria-pressed={inspectorOpen}
							onClick={togglePanel}
							title={togglePanelLabel}
							className={cx(
								"omp-pressable flex h-full w-6 shrink-0 items-center justify-center text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
								inspectorOpen && "bg-[var(--omp-selected-bg)] text-[var(--omp-text)]",
							)}
						>
							<PanelRight size={14} />
						</button>
						<span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--omp-border-muted)]" />
						<button
							type="button"
							aria-label={reviewLabel}
							aria-pressed={diffActive}
							onClick={() => openChanges("repository")}
							title={reviewLabel}
							className={cx(
								"omp-review-count omp-pressable flex h-full shrink-0 items-center justify-center px-1.5 font-mono text-omp-xxs tabular-nums text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
								diffActive && "bg-[var(--omp-selected-bg)] font-medium text-[var(--omp-text)]",
							)}
						>
							{changeCount > 99 ? "99+" : changeCount}
						</button>
					</div>
				) : (
					<button
						type="button"
						aria-label={togglePanelLabel}
						aria-pressed={inspectorOpen}
						onClick={togglePanel}
						title={togglePanelLabel}
						className={cx(
							"omp-review-toggle no-drag omp-pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
							inspectorOpen && "bg-[var(--omp-selected-bg)] text-[var(--omp-text)]",
						)}
					>
						<PanelRight size={14} />
					</button>
				)}
			</div>
		</header>
	);
}
