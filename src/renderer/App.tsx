import { lazy, Suspense, useEffect, useLayoutEffect, useMemo } from "react";
import type { MenuAction, MenuActionPayload, RunProgressState } from "../shared/ipc-types";
import { nextLanguage } from "../shared/languages";
import { AgentHoverCardLayer } from "./components/agents/AgentHoverCard";
import { FloatingActivity } from "./components/chat/dock/WorkspaceDock";
import { PanelErrorBoundary, Spinner, ToastStack } from "./components/common";
import { LinkMenuHost } from "./components/common/LinkMenu";
import { WorkspacePageContext } from "./components/common/Modal";
import { ActiveToolsDialog } from "./components/dialogs/ActiveToolsDialog";
import { BranchPickerDialog } from "./components/dialogs/BranchPickerDialog";
import { BtwDialog } from "./components/dialogs/BtwDialog";
import { ChangelogDialog } from "./components/dialogs/ChangelogDialog";
import { CollabDialog } from "./components/dialogs/CollabDialog";
import { CommandPalette } from "./components/dialogs/CommandPalette";
import { ComposerEditorDialog } from "./components/dialogs/ComposerEditorDialog";
import { ContextReportDialog } from "./components/dialogs/ContextReportDialog";
import { CopySelectorDialog } from "./components/dialogs/CopySelectorDialog";
import { DebugConsoleDialog } from "./components/dialogs/DebugConsoleDialog";
import { ExportSessionDialog } from "./components/dialogs/ExportSessionDialog";
import { ExtensionDialog } from "./components/dialogs/ExtensionDialog";
import { FirstRunOnboardingDialog } from "./components/dialogs/FirstRunOnboardingDialog";
import { ForceToolDialog } from "./components/dialogs/ForceToolDialog";
import { HandoffDialog } from "./components/dialogs/HandoffDialog";
import { HotkeysDialog } from "./components/dialogs/HotkeysDialog";
import { ImportForeignDialog } from "./components/dialogs/ImportForeignDialog";
import { JobsDialog } from "./components/dialogs/JobsDialog";
import { LiveVoiceDialog } from "./components/dialogs/LiveVoiceDialog";
import { LogsDialog } from "./components/dialogs/LogsDialog";
import { ModelPicker } from "./components/dialogs/ModelPicker";
import { ModelRestoreDialog } from "./components/dialogs/ModelRestoreDialog";
import { PlanApprovalDialog } from "./components/dialogs/PlanApprovalDialog";
import { SecretsDialog } from "./components/dialogs/SecretsDialog";
import { SessionInfoDialog } from "./components/dialogs/SessionInfoDialog";
import { SessionPickerDialog } from "./components/dialogs/SessionPickerDialog";
import { SessionSwitchDialog } from "./components/dialogs/SessionSwitchDialog";
import { SessionTreeDialog } from "./components/dialogs/SessionTreeDialog";
import { ShareSessionDialog } from "./components/dialogs/ShareSessionDialog";
import { ThemeEditorDialog } from "./components/dialogs/ThemeEditorDialog";
import { ThemePickerDialog } from "./components/dialogs/ThemePickerDialog";
import { WorkspaceDirsDialog } from "./components/dialogs/WorkspaceDirsDialog";
import { WorktreeCloseDialog } from "./components/dialogs/WorktreeCloseDialog";
import { WorktreeDialog } from "./components/dialogs/WorktreeDialog";
import { ConfigWarningsBanner } from "./components/layout/ConfigWarningsBanner";
import { PanelContainer } from "./components/layout/PanelContainer";
import { EmptyFolderView } from "./components/layout/SessionFolders";
import { Sidebar } from "./components/layout/Sidebar";
import { SidecarBanner } from "./components/layout/SidecarBanner";
import { SplitWorkspace } from "./components/layout/SplitWorkspace";
import { TabBar } from "./components/layout/TabBar";
import { TitleBar } from "./components/layout/TitleBar";
import { UpdateBanner } from "./components/layout/UpdateBanner";
import { connectFileDraftGuard } from "./components/panels/WorkspaceFileEditor";
import { useAwaitingConfirmation } from "./hooks/use-awaiting-confirmation";
import { useExtensionUi } from "./hooks/use-extension-ui";
import { useLearnedSkillsSync } from "./hooks/use-learned-skills";
import { useOverlayPresence } from "./hooks/use-overlay-presence";
import { useQuotaPolling } from "./hooks/use-quota-polling";
import { useRpcEvents } from "./hooks/use-rpc-events";
import { newSessionNow } from "./hooks/use-session-switch";
import { useSidebarRecency } from "./hooks/use-sidebar-recency";
import { useTraySync } from "./hooks/use-tray-sync";
import { useWorkspaceSurfaces } from "./hooks/use-workspace-surfaces";
import { restartSidecarFromGui, retryFailedTurn, runSessionCommand } from "./lib/command-registry";
import { validComposerSize } from "./lib/composer-size";
import { handleDeepLinkAction } from "./lib/deep-link";
import {
	hydrateDisplayPreferences,
	readDisplayPreference,
	setDisplayPreference,
	useDisplayPreference,
} from "./lib/display-preferences";
import { useLang, useT } from "./lib/i18n";
import { isImeKeyEvent } from "./lib/ime";
import { chordFromEvent, compileKeymap, KEYMAP_ACTION_BY_ID, KEYMAP_ACTIONS, type KeymapActionId } from "./lib/keymap";
import { abortActiveTurn, restoreQueuedMessages } from "./lib/messages";
import { watchPluginActivation } from "./lib/plugin-activation";
import { closeActiveTab } from "./lib/tab-close";
import { acceptsActiveTabEvents, onActiveTabRouteSettled, onActiveTabRouteState } from "./lib/tab-routing";
import { focusedTabRpc } from "./lib/tab-rpc";
import {
	applyChatWidth,
	applyCompactDensity,
	applyFontFamilies,
	applyFontSize,
	normalizeFontFamily,
	watchSystemTheme,
} from "./lib/theme";
import {
	applyThemeByName,
	clearPluginThemes,
	getPersistedThemeSelection,
	getThemeSelectionVersion,
	initAgentThemeSync,
	refreshPluginThemes,
	resolveThemeSelection,
} from "./lib/themes";
import { cycleChatWidthPreference, resetFontSizePreference, stepFontSizePreference } from "./lib/view-preferences";
import { startVoiceAutoSpeak } from "./lib/voice";
import { computeBotTotalAttention, useBotHostStore } from "./stores/bot-host";
import type { ComposerStore } from "./stores/composer";
import { initCustomThemes } from "./stores/custom-themes";
import { openHandoffDialog } from "./stores/fork-handoff";
import { useModelStore } from "./stores/model";
import { useSchedulerStore } from "./stores/scheduler";
import { useSessionStore } from "./stores/session";
import { useSessionFolders } from "./stores/session-folders";
import { SessionRuntimeProvider, sessionRuntimeStore } from "./stores/session-runtime-context";
import { useSettingsStore } from "./stores/settings";
import { useTabRuntime } from "./stores/tab-runtime";
import { cycleTab, moveActiveTab, selectTabAt, useSessionTabs, useTabsStore } from "./stores/tabs";
import { applyTerminalFontFamily } from "./stores/terminals";
import { toast } from "./stores/toast";
import { useTranscriptFocusStore } from "./stores/transcript-focus";
import { activeWorkspacePage, type PanelTab, useEffectiveKeymapOverrides, useUiStore } from "./stores/ui";
import { subscribeUpdaterStatus } from "./stores/updater";

// Heavy overlays code-split: they render null while closed, so they download
// only on first open instead of bloating the eager bundle.
const SettingsWindow = lazy(() =>
	import("./components/settings/SettingsWindow").then(m => ({ default: m.SettingsWindow })),
);
const StatsDashboard = lazy(() =>
	import("./components/stats/StatsDashboard").then(m => ({ default: m.StatsDashboard })),
);
const FeedbackDialog = lazy(() =>
	import("./components/dialogs/FeedbackDialog").then(m => ({ default: m.FeedbackDialog })),
);
const ModelCompare = lazy(() => import("./components/settings/ModelCompare").then(m => ({ default: m.ModelCompare })));
const BenchmarkDialog = lazy(() =>
	import("./components/dialogs/BenchmarkDialog").then(m => ({ default: m.BenchmarkDialog })),
);
const ExtensionsPanel = lazy(() =>
	import("./components/panels/ExtensionsPanel").then(m => ({ default: m.ExtensionsPanel })),
);
const InventoryPanel = lazy(() =>
	import("./components/panels/InventoryPanel").then(m => ({ default: m.InventoryPanel })),
);
const ModesPanel = lazy(() => import("./components/panels/ModesPanel").then(m => ({ default: m.ModesPanel })));
const AgentHubWindow = lazy(() =>
	import("./components/panels/AgentHubWindow").then(m => ({ default: m.AgentHubWindow })),
);
const ConversationSearchDialog = lazy(() =>
	import("./components/dialogs/ConversationSearchDialog").then(m => ({ default: m.ConversationSearchDialog })),
);
const MemoryWindow = lazy(() => import("./components/memory/MemoryWindow").then(m => ({ default: m.MemoryWindow })));
const PrCenterWindow = lazy(() =>
	import("./components/panels/PrCenterWindow").then(m => ({ default: m.PrCenterWindow })),
);
const PluginsWindow = lazy(() => import("./components/panels/PluginsWindow").then(m => ({ default: m.PluginsWindow })));
const TasksWindow = lazy(() => import("./components/tasks/TasksWindow").then(m => ({ default: m.TasksWindow })));
const ToolsHub = lazy(() => import("./components/tools/ToolsHub").then(m => ({ default: m.ToolsHub })));
const BotWindow = lazy(() => import("./components/bots/BotWindow").then(m => ({ default: m.BotWindow })));
const TaskEditorDialog = lazy(() =>
	import("./components/tasks/TaskEditorDialog").then(m => ({ default: m.TaskEditorDialog })),
);
const ProviderConfigDialog = lazy(() =>
	import("./components/settings/ProviderConfigDialog").then(m => ({ default: m.ProviderConfigDialog })),
);
const UsageWindow = lazy(() => import("./components/settings/UsageWindow").then(m => ({ default: m.UsageWindow })));
const ModelRolesWindow = lazy(() =>
	import("./components/settings/ModelRolesWindow").then(m => ({ default: m.ModelRolesWindow })),
);
const ProvidersWindow = lazy(() =>
	import("./components/settings/ProvidersWindow").then(m => ({ default: m.ProvidersWindow })),
);

function FocusedSessionEffects() {
	const t = useT();
	useTraySync();
	useQuotaPolling();
	useLearnedSkillsSync();
	useSidebarRecency();
	const titleRunState = useDisplayPreference("titleState");
	const titleStreaming = useSessionStore(s => s.isStreaming);
	const titleSessionName = useSessionStore(s => s.sessionName);
	const activeTabId = useTabsStore(s => s.activeTabId);
	const titleAwaiting = useAwaitingConfirmation();
	const botsOpen = useUiStore(s => s.botsOpen);
	const notificationBadges = useUiStore(s => s.notificationBadges);
	const activeBotTitle = useBotHostStore(s => {
		if (!s.activeTarget) return null;
		if (s.activeTarget.kind === "group") return s.groups.find(g => g.id === s.activeTarget?.id)?.name ?? null;
		return s.bots.find(b => b.id === s.activeTarget?.id)?.name ?? null;
	});
	const botAttentionCount = useBotHostStore(computeBotTotalAttention);
	const progressEnabled = useDisplayPreference("showProgress");
	const progressStreaming = useSessionStore(s => s.isStreaming);
	const progressAwaiting = useAwaitingConfirmation();
	const compactDensity = useUiStore(s => s.compactDensity);
	const colorBlindMode = useUiStore(s => s.colorBlindMode);

	useEffect(() => {
		const attentionPrefix = notificationBadges && botAttentionCount > 0 ? `(${botAttentionCount}) ` : "";
		if (botsOpen) {
			document.title = `${attentionPrefix}${activeBotTitle ? `${activeBotTitle} · omp` : `${t("bots.title")} · omp`}`;
			return;
		}
		if (!activeTabId && !titleSessionName) {
			document.title = `${attentionPrefix}omp`;
			return;
		}
		const name = titleSessionName ?? "omp";
		const base = !titleRunState ? name : titleAwaiting ? `! ${name}` : titleStreaming ? `● ${name}` : `› ${name}`;
		document.title = `${attentionPrefix}${base}`;
	}, [
		titleRunState,
		titleAwaiting,
		titleStreaming,
		titleSessionName,
		activeTabId,
		botsOpen,
		notificationBadges,
		activeBotTitle,
		botAttentionCount,
		t,
	]);
	useEffect(() => startVoiceAutoSpeak(), []);
	useEffect(() => {
		const state: RunProgressState = !progressEnabled
			? "idle"
			: progressAwaiting
				? "waiting"
				: progressStreaming
					? "working"
					: "idle";
		const timer = setTimeout(() => window.omp.progress.set(state), 200);
		return () => clearTimeout(timer);
	}, [progressEnabled, progressAwaiting, progressStreaming]);
	useLayoutEffect(() => {
		applyCompactDensity(compactDensity);
		document.documentElement.dataset.colorblind = colorBlindMode ? "true" : "false";
	}, [compactDensity, colorBlindMode]);
	return null;
}

/** Isolated subscriber so Light/Dark theme toggles never re-render App() (#138). */
function SystemThemeWatcher() {
	const theme = useUiStore(s => s.theme);
	useEffect(() => watchSystemTheme(theme, () => applyThemeByName("system", { persist: false })), [theme]);
	return null;
}

/**
 * Shell: Sidebar | (TitleBar / ChatStream / InputArea) | PanelContainer,
 * with command palette, extension dialogs, and the model picker overlaid.
 * useRpcEvents() wires the IPC event stream into the stores exactly once.
 */
export function App() {
	useEffect(connectFileDraftGuard, []);
	useRpcEvents();
	useExtensionUi();
	// Session tabs: GET_TABS boot reconciliation + TAB_STATUS subscription.
	useSessionTabs();
	// Terminal output and browser state for every tab, plus drawer reveals.
	useWorkspaceSurfaces();
	// Scheduled tasks: the main-process snapshot, live run progress, agent drafts.
	useEffect(() => useSchedulerStore.getState().connect(), []);
	// Bots: keep the event stream connected in Coding mode so unread badges and notifications work proactively.
	useEffect(() => {
		void useBotHostStore
			.getState()
			.restoreConnection()
			.catch(() => undefined);
		const unsubscribeOpen = window.omp?.bots?.onOpenTarget?.(target => {
			useBotHostStore.getState().setActiveTarget(target);
			useUiStore.getState().openBots();
		});
		return () => unsubscribeOpen?.();
	}, []);
	const sidebarVisible = useUiStore(s => s.sidebarVisible);
	const panelVisible = useUiStore(s => s.panelVisible);
	const workspacePage = useUiStore(activeWorkspacePage);
	const botsOpen = useUiStore(s => s.botsOpen);
	const fontSize = useUiStore(s => s.fontSize);
	const interfaceFont = useUiStore(s => s.interfaceFont);
	const codeFont = useUiStore(s => s.codeFont);
	const chatWidth = useUiStore(s => s.chatWidth);
	const followAgentTheme = useUiStore(s => s.followAgentTheme);
	const statsDashboardOpen = useUiStore(s => s.statsDashboardOpen);
	const closeStatsDashboard = useUiStore(s => s.closeStatsDashboard);
	const feedbackOpen = useUiStore(s => s.feedbackOpen);
	const modelCompareOpen = useUiStore(s => s.modelCompareOpen);
	const closeModelCompare = useUiStore(s => s.closeModelCompare);
	const benchmarkOpen = useUiStore(s => s.benchmarkOpen);
	const closeBenchmark = useUiStore(s => s.closeBenchmark);
	const extensionsOpen = useUiStore(s => s.extensionsOpen);
	const extensionsTab = useUiStore(s => s.extensionsTab);
	const closeExtensions = useUiStore(s => s.closeExtensions);
	const inventoryOpen = useUiStore(s => s.inventoryOpen);
	const inventoryTab = useUiStore(s => s.inventoryTab);
	const closeInventory = useUiStore(s => s.closeInventory);
	const modesOpen = useUiStore(s => s.modesOpen);
	const modesTab = useUiStore(s => s.modesTab);
	const closeModes = useUiStore(s => s.closeModes);
	const agentHubOpen = useUiStore(s => s.agentHubOpen);
	const agentHubTab = useUiStore(s => s.agentHubTab);
	const closeAgentHub = useUiStore(s => s.closeAgentHub);
	const hotkeysOpen = useUiStore(s => s.hotkeysOpen);
	const importDialogOpen = useUiStore(s => s.importDialogOpen);
	const composerEditorOpen = useUiStore(s => s.composerEditorOpen);
	const providerConfigOpen = useUiStore(s => s.providerConfigOpen);
	const providerConfigEdit = useUiStore(s => s.providerConfigEdit);
	const closeProviderConfig = useUiStore(s => s.closeProviderConfig);
	const activeTabId = useTabsStore(s => s.activeTabId);
	const emptyFolderView = useSessionFolders(state => state.folders.length > 0) && !activeTabId;
	const activeTabStatus = useTabsStore(s => s.tabs.find(tab => tab.id === s.activeTabId)?.status);
	const themeSidecarReady = activeTabStatus === "ready" || activeTabStatus === "running";
	const { lang, setLang } = useLang();
	const t = useT();

	// Pause infinite CSS animations while the window is hidden/minimized (#120),
	// and mark software-rendering mode so blur filters are disabled on CPU compositors.
	useEffect(() => {
		const syncVisibility = () => {
			if (document.hidden) {
				document.documentElement.dataset.windowHidden = "true";
			} else {
				delete document.documentElement.dataset.windowHidden;
			}
		};
		syncVisibility();
		document.addEventListener("visibilitychange", syncVisibility);
		let cancelled = false;
		void window.omp?.system
			?.gpuStatus?.()
			.then(status => {
				if (cancelled) return;
				if (status && !status.hardwareAcceleration) {
					document.documentElement.dataset.softwareRendering = "true";
				} else {
					delete document.documentElement.dataset.softwareRendering;
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			document.removeEventListener("visibilitychange", syncVisibility);
			delete document.documentElement.dataset.windowHidden;
		};
	}, []);

	// Seed theme/font preferences from persisted prefs once at boot.
	useEffect(() => {
		let cancelled = false;
		const changedPreferences = new Set<string>();
		const unsubscribe = useUiStore.subscribe((next, previous) => {
			for (const key of [
				"compactDensity",
				"colorBlindMode",
				"followAgentTheme",
				"fontSize",
				"composerRows",
				"composerFontScale",
				"interfaceFont",
				"codeFont",
				"notifications",
				"notificationsWhenFocused",
				"notificationBadges",
				"thinkingExpanded",
				"autoCollapseProcess",
				"sidebarQuotas",
				"sidebarSessionModel",
				"confirmSessionDelete",
				"closeToTray",
				"transcriptDetail",
				"chatWidth",
				"tabWidth",
				"tabRows",
				"tabProjectName",
				"singleTabMode",
				"linkOpenMode",
				"collapseLargePastes",
				"askInline",
				"approvalInline",
				"chatImagePopup",
				"shiftEnterToSend",
				"externalTextFiles",
				"panelTab",
			] as const) {
				if (next[key] !== previous[key]) changedPreferences.add(key);
			}
		});
		const initialThemeVersion = getThemeSelectionVersion();
		void window.omp.prefs
			.get()
			.then(async raw => {
				if (cancelled) return;
				const prefs = (raw ?? {}) as Partial<Record<string, unknown>>;
				hydrateDisplayPreferences(prefs.displayPreferences);
				const selection = await getPersistedThemeSelection(prefs);
				if (cancelled) return;
				if (getThemeSelectionVersion() === initialThemeVersion) {
					// Remembered for the pre-paint canvas, so the next launch opens on it.
					applyThemeByName(selection, { persist: false, remember: true });
					useUiStore.setState({
						theme: selection === "system" ? "system" : resolveThemeSelection(selection).scheme,
					});
				}
				for (const key of [
					"compactDensity",
					"colorBlindMode",
					"followAgentTheme",
					"chatImagePopup",
					"shiftEnterToSend",
					"externalTextFiles",
				] as const) {
					if (typeof prefs[key] === "boolean" && !changedPreferences.has(key))
						useUiStore.setState({ [key]: prefs[key] });
				}
				if (typeof prefs.fontSize === "number" && !changedPreferences.has("fontSize")) {
					useUiStore.setState({ fontSize: prefs.fontSize });
				}
				for (const key of ["composerRows", "composerFontScale"] as const) {
					const value = prefs[key];
					if (validComposerSize(key, value) && !changedPreferences.has(key)) useUiStore.setState({ [key]: value });
				}
				if (typeof prefs.interfaceFont === "string" && !changedPreferences.has("interfaceFont")) {
					useUiStore.setState({ interfaceFont: normalizeFontFamily(prefs.interfaceFont) });
				}
				if (typeof prefs.codeFont === "string" && !changedPreferences.has("codeFont")) {
					useUiStore.setState({ codeFont: normalizeFontFamily(prefs.codeFont) });
				}
				if (typeof prefs.notifications === "boolean" && !changedPreferences.has("notifications")) {
					useUiStore.setState({ notifications: prefs.notifications });
				}
				if (
					typeof prefs.notificationsWhenFocused === "boolean" &&
					!changedPreferences.has("notificationsWhenFocused")
				) {
					useUiStore.setState({ notificationsWhenFocused: prefs.notificationsWhenFocused });
				}
				if (typeof prefs.notificationBadges === "boolean" && !changedPreferences.has("notificationBadges")) {
					useUiStore.setState({ notificationBadges: prefs.notificationBadges });
				}
				if (typeof prefs.thinkingExpanded === "boolean" && !changedPreferences.has("thinkingExpanded")) {
					useUiStore.setState({ thinkingExpanded: prefs.thinkingExpanded });
				}
				if (typeof prefs.autoCollapseProcess === "boolean" && !changedPreferences.has("autoCollapseProcess")) {
					useUiStore.setState({ autoCollapseProcess: prefs.autoCollapseProcess });
				}
				if (typeof prefs.confirmSessionDelete === "boolean" && !changedPreferences.has("confirmSessionDelete")) {
					useUiStore.setState({ confirmSessionDelete: prefs.confirmSessionDelete });
				}
				if (typeof prefs.closeToTray === "boolean" && !changedPreferences.has("closeToTray")) {
					useUiStore.setState({ closeToTray: prefs.closeToTray });
				}
				if (typeof prefs.sidebarQuotas === "boolean" && !changedPreferences.has("sidebarQuotas")) {
					useUiStore.setState({ sidebarQuotas: prefs.sidebarQuotas });
				}
				if (typeof prefs.sidebarSessionModel === "boolean" && !changedPreferences.has("sidebarSessionModel")) {
					useUiStore.setState({ sidebarSessionModel: prefs.sidebarSessionModel });
				}
				if (
					(prefs.transcriptDetail === "compact" || prefs.transcriptDetail === "full") &&
					!changedPreferences.has("transcriptDetail")
				) {
					useUiStore.setState({ transcriptDetail: prefs.transcriptDetail });
				}
				if (
					(prefs.chatWidth === "standard" || prefs.chatWidth === "wide" || prefs.chatWidth === "full") &&
					!changedPreferences.has("chatWidth")
				) {
					useUiStore.setState({ chatWidth: prefs.chatWidth });
				}
				if (
					(prefs.tabWidth === "compact" || prefs.tabWidth === "default" || prefs.tabWidth === "wide") &&
					!changedPreferences.has("tabWidth")
				) {
					useUiStore.setState({ tabWidth: prefs.tabWidth });
				}
				if ((prefs.tabRows === "single" || prefs.tabRows === "multi") && !changedPreferences.has("tabRows")) {
					useUiStore.setState({ tabRows: prefs.tabRows });
				}
				if (typeof prefs.tabProjectName === "boolean" && !changedPreferences.has("tabProjectName")) {
					useUiStore.setState({ tabProjectName: prefs.tabProjectName });
				}
				if (typeof prefs.singleTabMode === "boolean" && !changedPreferences.has("singleTabMode")) {
					useUiStore.setState({ singleTabMode: prefs.singleTabMode });
				}
				if (
					(prefs.linkOpenMode === "panel" || prefs.linkOpenMode === "external") &&
					!changedPreferences.has("linkOpenMode")
				) {
					useUiStore.setState({ linkOpenMode: prefs.linkOpenMode });
				}
				if (typeof prefs.collapseLargePastes === "boolean" && !changedPreferences.has("collapseLargePastes")) {
					useUiStore.setState({ collapseLargePastes: prefs.collapseLargePastes });
				}
				if (typeof prefs.askInline === "boolean" && !changedPreferences.has("askInline")) {
					useUiStore.setState({ askInline: prefs.askInline });
				}
				if (typeof prefs.approvalInline === "boolean" && !changedPreferences.has("approvalInline")) {
					useUiStore.setState({ approvalInline: prefs.approvalInline });
				}
				// Restore the default workspace panel tab (written by Settings → GUI).
				if (
					!changedPreferences.has("panelTab") &&
					typeof prefs.defaultPanelTab === "string" &&
					["overview", "diff", "files"].includes(prefs.defaultPanelTab)
				) {
					useUiStore.setState({ panelTab: prefs.defaultPanelTab as PanelTab });
				}
			})
			.catch(() => {})
			.finally(unsubscribe);
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, []);

	useEffect(() => initCustomThemes(), []);

	// Terminal palettes affect the application only when explicitly requested.
	useEffect(
		() => (followAgentTheme && themeSidecarReady ? initAgentThemeSync() : undefined),
		[followAgentTheme, themeSidecarReady],
	);
	useEffect(
		() =>
			onActiveTabRouteState(ready => {
				if (!ready) clearPluginThemes();
			}),
		[],
	);

	// Restart-required plugin installs queue while a run is in flight; restart
	// the active sidecar (resuming its session) once the run settles.
	useEffect(() => watchPluginActivation(), []);

	// Plugin themes are session-scoped: refresh only when the selected tab is
	// both routed and ready. Route settlement and sidecar readiness can arrive
	// in either order, so each transition owns one half of the closed loop.
	useEffect(() => {
		if (!activeTabId) return;
		if ((activeTabStatus === "ready" || activeTabStatus === "running") && acceptsActiveTabEvents()) {
			void refreshPluginThemes();
		}
	}, [activeTabId, activeTabStatus]);
	useEffect(
		() =>
			onActiveTabRouteSettled(() => {
				const tabs = useTabsStore.getState();
				const status = tabs.tabs.find(tab => tab.id === tabs.activeTabId)?.status;
				if ((status === "ready" || status === "running") && acceptsActiveTabEvents()) {
					void refreshPluginThemes();
				}
			}),
		[],
	);

	// Font, width, and density apply synchronously before paint so ResizeObserver
	// and travelling Glide thumbs measure the updated geometry in the same frame.
	useLayoutEffect(() => applyFontSize(fontSize), [fontSize]);
	useLayoutEffect(() => {
		applyFontFamilies(interfaceFont, codeFont);
		applyTerminalFontFamily(getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim());
	}, [interfaceFont, codeFont]);
	useLayoutEffect(() => applyChatWidth(chatWidth), [chatWidth]);

	// Handle omp:// deep links (omp://new → new session; omp://session/<id>[?message=<entry-id>] → switch + focus).
	// Where one opens depends on the window's tabs, so the link that started the app waits for them.
	const tabsKnown = useTabsStore(s => s.reconciled);
	useEffect(() => {
		if (tabsKnown) return window.omp.events.onDeepLink(link => void handleDeepLinkAction(link));
	}, [tabsKnown]);
	// Compile shortcuts on preference changes so keydown dispatch is a lookup.
	// Turned-off shortcuts hold [] and compile to no chord.
	const keymapOverrides = useEffectiveKeymapOverrides();
	const keymap = useMemo(() => compileKeymap(KEYMAP_ACTIONS, keymapOverrides), [keymapOverrides]);

	// Another window saved shortcut changes: re-read them so every window agrees.
	useEffect(() => window.omp?.prefs?.onKeymapChanged?.(() => void useUiStore.getState().hydrateKeymap(true)), []);

	// Boot hydration of the saved shortcuts (prefs keys "keymapOverrides" / "keymapDisabled").
	useEffect(() => {
		void useUiStore.getState().hydrateKeymap();
	}, []);

	useEffect(() => {
		// One dispatch switch keyed by actionId: the compiled-map lookup below and
		// the default chords share these handlers (they were the hardcoded chains).
		const dispatchKeymapAction = (actionId: KeymapActionId, chord: string) => {
			// Tab navigation only moves the route, which switchTab already
			// serializes, so it keeps working while a switch is still settling.
			switch (actionId) {
				case "tab.next":
					cycleTab(1);
					return;
				case "tab.previous":
					cycleTab(-1);
					return;
				case "tab.select": {
					// The chord's digit is the position, whatever modifiers it was remapped to.
					const position = Number(chord.at(-1));
					if (position >= 1) selectTabAt(position);
					return;
				}
				case "tab.moveLeft":
					moveActiveTab(-1);
					return;
				case "tab.moveRight":
					moveActiveTab(1);
					return;
			}
			const ui = useUiStore.getState();
			// Window-level actions work even when Bots is open or no Coding tab is routed.
			switch (actionId) {
				case "settings":
					ui.openSettings();
					return;
				case "view.fontSizeIncrease": {
					const next = stepFontSizePreference(1);
					toast({ variant: "info", message: t("chat.quickView.fontChanged", { size: next }) });
					return;
				}
				case "view.fontSizeDecrease": {
					const next = stepFontSizePreference(-1);
					toast({ variant: "info", message: t("chat.quickView.fontChanged", { size: next }) });
					return;
				}
				case "view.fontSizeReset": {
					const next = resetFontSizePreference();
					toast({ variant: "info", message: t("chat.quickView.fontChanged", { size: next }) });
					return;
				}
				case "hotkeys":
					if (ui.botsOpen) {
						ui.openSettings("shortcuts");
						return;
					}
					if (activeWorkspacePage(ui) === "hotkeysOpen") ui.closeHotkeys();
					else ui.openHotkeys();
					return;
			}
			// The visible tab changes before main finishes moving the RPC/event route.
			// Never let a shortcut mutate the outgoing sidecar during that gap.
			if (!acceptsActiveTabEvents()) return;
			switch (actionId) {
				case "model.cycleForward":
					// ⌃P — cycle to the next model (TUI parity).
					void runSessionCommand(focusedTabRpc().cycleModel(), t("palette.failed"));
					return;
				case "model.cycleBackward":
					// ⇧⌃P — cycle model backward (TUI app.model.cycleBackward), via the
					// cycle_model direction arg (A1 RPC).
					void runSessionCommand(focusedTabRpc().cycleModel("backward"), t("palette.failed"));
					return;
				case "retry":
					// ⌥R — retry the last failed turn (TUI app.retry) via the retry RPC.
					// Distinct from the palette's re-send-last-message action: this knows
					// what "failed turn" means server-side.
					void retryFailedTurn().catch(error =>
						toast({ variant: "error", title: t("palette.failed"), message: String(error) }),
					);
					return;
				case "dequeue":
					// ⌥↑ — restore queued messages to the composer (TUI app.message.dequeue):
					// newest queued steer/follow-up back into the composer, rest re-queued.
					void restoreQueuedMessages(() => toast({ variant: "info", message: t("input.dequeueEmpty") })).catch(
						error => toast({ variant: "error", title: t("palette.failed"), message: String(error) }),
					);
					return;
				case "plan.toggle": {
					// ⌥⇧P — toggle plan mode (TUI app.plan.toggle).
					const enabled = !useSessionStore.getState().planModeEnabled;
					void runSessionCommand(focusedTabRpc().setPlanMode(enabled), t("settings.runtime.planMode"), data => {
						const result = data as { enabled?: boolean } | undefined;
						if (typeof result?.enabled === "boolean")
							useSessionStore.setState({ planModeEnabled: result.enabled });
					});
					return;
				}
				case "tools.expand":
					// ⌃O — expand/collapse all tool cards (TUI app.tools.expand).
					ui.toggleToolsExpandAll();
					return;
				case "thinking.toggle": {
					// ⌃T (⌥⇧T off macOS) — show/hide thinking blocks (TUI app.thinking.toggle).
					void setDisplayPreference("hideThinkingBlock", !readDisplayPreference("hideThinkingBlock"));
					return;
				}
				case "tab.new":
					// ⌘T (⌃T off macOS) — new agent tab (type chosen at creation, immutable).
					void useTabsStore.getState().openTab();
					return;
				case "tab.newChat":
					void useTabsStore.getState().openTab({ kind: "chat" });
					return;
				case "tab.newWorktree":
					useUiStore.getState().openWorktreeDialog();
					return;
				case "tab.close":
					// ⌘W — close the active tab, arming the chip's inline confirm
					// while its run is live (⇧⌘W closes the window from the menu).
					closeActiveTab();
					return;
				case "pr.center":
					useUiStore.getState().openPrCenter();
					return;
				case "model.select":
					// ⌥M — model picker (TUI app.model.select).
					ui.openModelPicker();
					return;
				case "agents.hub":
					// ⌥A — agent hub (TUI app.agents.hub).
					ui.openAgentHub("hub");
					return;
				case "memory.open":
					// ⌥⇧M — what omp remembers about this project.
					ui.openMemory();
					return;
				case "search.conversations":
					// ⇧⌘F — find something said in any session.
					ui.openConversationSearch();
					return;
				case "palette":
					if (ui.commandPaletteOpen) ui.closeCommandPalette();
					else ui.openCommandPalette();
					return;
				case "sidebar.toggle":
					ui.toggleSidebar();
					return;
				case "panel.toggle":
					ui.togglePanel();
					return;
				case "view.chatWidth": {
					const next = cycleChatWidthPreference();
					toast({
						variant: "info",
						message: t("chat.quickView.widthChanged", { width: t(`settings.gui.chatWidth.${next}`) }),
					});
					return;
				}
			}
		};

		const onKey = (event: KeyboardEvent) => {
			// One physical shortcut dispatches once; IME composition owns Escape.
			if (event.repeat || isImeKeyEvent(event)) return;
			const ui = useUiStore.getState();
			const overlayOpen =
				ui.botsOpen ||
				activeWorkspacePage(ui) !== null ||
				ui.commandPaletteOpen ||
				ui.modelPickerOpen ||
				ui.settingsOpen ||
				ui.benchmarkOpen ||
				ui.sessionPickerOpen ||
				ui.branchPickerOpen;
			if (event.key === "Escape") {
				// Don't abort when an overlay/dropdown already consumed this Escape to
				// dismiss itself (its handler ran first + preventDefault).
				if (
					(useSessionFolders.getState().folders.length === 0 || useTabsStore.getState().activeTabId) &&
					acceptsActiveTabEvents() &&
					!event.defaultPrevented &&
					!overlayOpen &&
					!document.querySelector('[role="dialog"]')
				)
					void abortActiveTurn();
				return;
			}

			// ⇧Tab — cycle thinking level (TUI app.thinking.cycle). In the TUI the
			// binding lives in the editor, so hijack it only while a textarea (the
			// composer) owns focus; elsewhere Shift+Tab keeps its focus-traversal
			// role. Focus-gated and NOT remappable.
			if (event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
				if (
					acceptsActiveTabEvents() &&
					!overlayOpen &&
					!event.defaultPrevented &&
					!document.querySelector('[role="dialog"]') &&
					document.activeElement instanceof HTMLTextAreaElement &&
					document.activeElement.closest(".omp-composer-box") !== null
				) {
					event.preventDefault();
					void runSessionCommand(focusedTabRpc().cycleThinkingLevel(), t("palette.failed"));
				}
				return;
			}

			// Remappable chords (B3): one O(1) lookup in the compiled keymap. The
			// overlayOpen / defaultPrevented / [role=dialog] guards apply exactly
			// as the pre-B3 hardcoded chains — overlay-safe actions (the old
			// unguarded ⌘ block: palette, settings, sidebar, panel, hotkeys, ⌃P)
			// still fire anywhere, the rest stay suppressed.
			const chord = chordFromEvent(event);
			if (!chord) return;
			const actionId = keymap.get(chord);
			if (!actionId) return;
			// While inside the Bots workspace, keep Coding-mode overlaySafe shortcuts
			// (command palette, sidebar/panel toggle, model picker, etc.) from hijacking
			// or mutating hidden Coding tabs — allow only window-level actions.
			if (ui.botsOpen) {
				if (
					actionId === "settings" ||
					actionId === "hotkeys" ||
					actionId === "view.fontSizeIncrease" ||
					actionId === "view.fontSizeDecrease" ||
					actionId === "view.fontSizeReset"
				) {
					event.preventDefault();
					dispatchKeymapAction(actionId, chord);
				}
				return;
			}
			if (KEYMAP_ACTION_BY_ID[actionId].overlaySafe) {
				event.preventDefault();
				dispatchKeymapAction(actionId, chord);
				return;
			}
			if (!overlayOpen && !event.defaultPrevented && !document.querySelector('[role="dialog"]')) {
				event.preventDefault();
				dispatchKeymapAction(actionId, chord);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [t, keymap]);

	// A focused browser page keeps every keystroke: tell the host which chords
	// are the app's, and replay the ones it hands back through the same dispatch.
	useEffect(() => {
		const browser = window.omp?.browser;
		if (typeof browser?.setShortcuts === "function") browser.setShortcuts([...keymap.keys()]);
	}, [keymap]);
	useEffect(() => {
		const events = window.omp?.events;
		if (typeof events?.onBrowserKey !== "function") return;
		return events.onBrowserKey(payload => {
			if (payload.kind !== "shortcut") return;
			window.dispatchEvent(new KeyboardEvent("keydown", { ...payload.key, bubbles: true, cancelable: true }));
		});
	}, []);

	// Updater status: main-process push + boot replay, unsubscribed on unmount.
	useEffect(() => subscribeUpdaterStatus(), []);

	useEffect(() => {
		const run = async (action: MenuAction, payload?: MenuActionPayload) => {
			const ui = useUiStore.getState();
			if (action === "reveal-tab" && payload?.tabId) {
				const tabs = useTabsStore.getState();
				const tab = tabs.tabs.find(entry => entry.id === payload.tabId);
				if (tab) {
					ui.returnToConversation();
					const focusPath = tab.sessionPath ?? payload.sessionPath;
					if (payload.messageId && focusPath) {
						useTranscriptFocusStore.getState().focus(focusPath, payload.messageId, { silent: true });
					}
					if (tab.sessionPath && useSessionFolders.getState().folders.length > 0)
						await tabs.openTab({ sessionPath: tab.sessionPath, folderId: payload.folderId });
					else await tabs.switchTab(tab.id);
				}
				return;
			}
			if (action === "toggle-sidebar") {
				if (!ui.botsOpen) ui.toggleSidebar();
				return;
			}
			if (action === "toggle-panel") {
				if (!ui.botsOpen) ui.togglePanel();
				return;
			}
			if (action === "cycle-chat-width") {
				if (ui.botsOpen) return;
				const next = cycleChatWidthPreference();
				toast({
					variant: "info",
					message: t("chat.quickView.widthChanged", { width: t(`settings.gui.chatWidth.${next}`) }),
				});
				return;
			}
			if (action === "font-size-increase") {
				const next = stepFontSizePreference(1);
				toast({ variant: "info", message: t("chat.quickView.fontChanged", { size: next }) });
				return;
			}
			if (action === "font-size-decrease") {
				const next = stepFontSizePreference(-1);
				toast({ variant: "info", message: t("chat.quickView.fontChanged", { size: next }) });
				return;
			}
			if (action === "font-size-reset") {
				const next = resetFontSizePreference();
				toast({ variant: "info", message: t("chat.quickView.fontChanged", { size: next }) });
				return;
			}
			if (action === "toggle-language") {
				setLang(nextLanguage(lang));
				return;
			}
			// Edit → Find / Find Next / Find Previous with no browser page focused.
			// Focus in the browser panel's controls searches its page; otherwise
			// Find opens the conversation's find bar, and Next/Previous step that bar
			// while it is open, else the panel's page.
			if (action === "find" || action === "find-next" || action === "find-previous") {
				const command = action === "find" ? "find" : action === "find-next" ? "next" : "previous";
				if (ui.botsOpen) {
					window.dispatchEvent(new CustomEvent("omp:bots-find", { detail: command }));
					return;
				}
				if (document.activeElement?.closest("[data-terminal-panel]") != null) {
					window.dispatchEvent(new CustomEvent("omp:terminal-find", { detail: command }));
					return;
				}
				if (document.activeElement?.closest("[data-file-editor]") != null) {
					window.dispatchEvent(new CustomEvent("omp:editor-find", { detail: command }));
					return;
				}
				const inBrowserPanel = document.activeElement?.closest("[data-browser-panel]") != null;
				const transcriptFindOpen = document.querySelector("[data-transcript-find]") !== null;
				if (!inBrowserPanel && (command === "find" || transcriptFindOpen)) ui.requestTranscriptFind(command);
				else ui.requestBrowserFind(command);
				return;
			}
			// While inside Bots, ignore Coding-only menu commands so Cmd+N / Export / Sidecar
			// actions never silently mutate hidden Coding tabs behind the Bots workspace.
			if (ui.botsOpen) {
				if (action === "open-settings") ui.openSettings();
				else if (action === "open-hotkeys") ui.openSettings("hotkeys");
				else if (action === "open-feedback") ui.openFeedback();
				return;
			}
			// New tab actions never touch the live run — they must stay OUT of the
			// streaming busy-guard below (unlike new-session/open-project).
			if (action === "new-tab") {
				void useTabsStore.getState().openTab();
				return;
			}
			if (action === "new-chat-tab") {
				void useTabsStore.getState().openTab({ kind: "chat" });
				return;
			}
			// Window-only surfaces do not require a live sidecar. Keep these actions
			// usable while the agent is starting, asleep, or recovering.
			if (action === "open-settings") {
				ui.openSettings();
				return;
			}
			if (action === "open-usage") {
				ui.openUsage();
				return;
			}
			if (action === "open-model-picker") {
				ui.openModelPicker();
				return;
			}
			if (action === "open-import") {
				ui.openImportDialog();
				return;
			}
			if (action === "open-branch-picker") {
				ui.openBranchPicker();
				return;
			}
			if (action === "open-session-tree") {
				ui.openSessionTree();
				return;
			}
			if (action === "open-capabilities") {
				ui.openSettings("capabilities");
				return;
			}
			if (action === "open-git") {
				const active = useTabsStore.getState().tabs.find(tab => tab.id === useTabsStore.getState().activeTabId);
				if (active?.kind === "chat") {
					toast({ variant: "warning", message: t("unavailable.chatSession") });
					return;
				}
				ui.setPanelTab("diff");
				return;
			}
			if (action === "restart-sidecar") {
				void restartSidecarFromGui();
				return;
			}
			if (action === "open-command-center") {
				ui.openCommandPalette();
				return;
			}
			if (action === "open-context-report") {
				ui.openContextReport();
				return;
			}
			if (action === "open-jobs") {
				ui.openJobs();
				return;
			}
			if (action === "open-stats") {
				ui.openStatsDashboard();
				return;
			}
			if (action === "open-feedback") {
				ui.openFeedback();
				return;
			}
			if (action === "open-hotkeys") {
				ui.openHotkeys();
				return;
			}
			if (action === "open-session-info") {
				ui.openSessionInfo();
				return;
			}
			if (action === "open-share-session") {
				ui.openShareSession();
				return;
			}
			if (action === "open-workspace-dirs") {
				ui.openWorkspaceDirs();
				return;
			}
			if (action === "open-agent-hub") {
				ui.openAgentHub();
				return;
			}
			if (action === "open-memory") {
				ui.openMemory();
				return;
			}
			if (action === "open-modes") {
				ui.openModes();
				return;
			}
			if (action === "open-providers") {
				ui.openProviders();
				return;
			}
			if (action === "open-model-roles") {
				ui.openModelRoles();
				return;
			}
			if (action === "open-extensions") {
				ui.openExtensions();
				return;
			}
			if (action === "open-inventory") {
				ui.openInventory();
				return;
			}
			if (action === "open-pr-center") {
				ui.openPrCenter();
				return;
			}
			if (action === "open-scheduled-tasks") {
				useSchedulerStore.getState().openTasks();
				return;
			}
			if (action === "open-debug") {
				ui.openDebug();
				return;
			}
			if (action === "quick-prompt") {
				const text = payload?.prompt?.trim();
				if (!text) return;
				useUiStore.getState().returnToConversation();
				const autoSubmit = payload?.autoSend === true;
				const deliverToTab = (targetTabId: string) => {
					let attempts = 0;
					const tryDispatch = () => {
						const hasComposerTextarea = document.querySelector(".omp-composer-box textarea") !== null;
						if (hasComposerTextarea) {
							window.dispatchEvent(
								new CustomEvent("omp:fill-composer", {
									detail: { text, tabId: targetTabId, autoSubmit },
								}),
							);
							return;
						}
						if (attempts < 12) {
							attempts += 1;
							requestAnimationFrame(tryDispatch);
							return;
						}
						// Fallback: preserve the prompt directly in the tab's composer store if InputArea still hasn't mounted.
						const composer = sessionRuntimeStore<ComposerStore>(targetTabId, "composer");
						composer?.getState().setDraft(current => (current.trim() ? `${text}\n\n${current}` : text));
					};
					requestAnimationFrame(tryDispatch);
				};
				const routeToActiveOrNewTab = () => {
					const currentTabId = useTabsStore.getState().activeTabId;
					if (currentTabId) {
						deliverToTab(currentTabId);
					} else {
						void useTabsStore
							.getState()
							.openTab()
							.then(openedId => {
								if (openedId) deliverToTab(openedId);
							});
					}
				};
				if (useTabsStore.getState().reconciled) {
					routeToActiveOrNewTab();
				} else {
					const unsubscribe = useTabsStore.subscribe(state => {
						if (!state.reconciled) return;
						unsubscribe();
						routeToActiveOrNewTab();
					});
				}
				return;
			}
			// Menu commands below read or mutate the selected sidecar. Ignore the
			// short selected-vs-routed gap instead of sending them to the old tab.
			if (!acceptsActiveTabEvents()) return;
			if (action === "close-tab") {
				closeActiveTab();
				return;
			}
			if (action === "toggle-fast") {
				void useModelStore.getState().toggleFastMode();
				return;
			}
			if (action === "cycle-thinking") {
				void runSessionCommand(focusedTabRpc().cycleThinkingLevel(), t("palette.failed"));
				return;
			}
			if (action === "set-approval") {
				if (payload?.approvalMode) useSettingsStore.getState().setApprovalMode(payload.approvalMode);
				return;
			}
			if (
				useSessionStore.getState().isStreaming &&
				(action === "new-session" ||
					action === "open-project" ||
					action === "handoff" ||
					action === "switch-project")
			) {
				toast({ variant: "warning", message: t("sessionSwitch.busyBlocked") });
				return;
			}

			try {
				if (action === "open-project") {
					await window.omp.sidecar.selectProject();
				} else if (action === "switch-project") {
					if (payload?.cwd) await window.omp.sidecar.setProject(payload.cwd);
				} else if (action === "new-session") {
					await newSessionNow();
				} else if (action === "export-html") {
					useUiStore.getState().openExportSession();
				} else if (action === "handoff") {
					openHandoffDialog();
				}
			} catch (error) {
				toast({ variant: "error", title: t("app.actionFailed"), message: String(error) });
			}
		};
		return window.omp.events.onMenuAction((action, payload) => void run(action, payload));
	}, [lang, setLang, t]);

	const focusedRuntime = useTabRuntime(activeTabId);
	const workspace = workspacePage
		? {
				activeToolsOpen: <ActiveToolsDialog />,
				agentHubOpen: <AgentHubWindow open={agentHubOpen} onClose={closeAgentHub} initialTab={agentHubTab} />,
				changelogOpen: <ChangelogDialog />,
				contextReportOpen: <ContextReportDialog />,
				debugOpen: <DebugConsoleDialog />,
				extensionsOpen: (
					<ExtensionsPanel open={extensionsOpen} onClose={closeExtensions} initialTab={extensionsTab} />
				),
				hotkeysOpen: <HotkeysDialog open={hotkeysOpen} />,
				inventoryOpen: <InventoryPanel open={inventoryOpen} onClose={closeInventory} initialTab={inventoryTab} />,
				jobsOpen: <JobsDialog />,
				logsOpen: <LogsDialog />,
				memoryOpen: <MemoryWindow />,
				modelCompareOpen: <ModelCompare open={modelCompareOpen} onClose={closeModelCompare} />,
				modelRolesOpen: <ModelRolesWindow />,
				modesOpen: <ModesPanel open={modesOpen} onClose={closeModes} initialTab={modesTab} />,
				pluginsOpen: <PluginsWindow />,
				prCenterOpen: <PrCenterWindow />,
				providersOpen: <ProvidersWindow />,
				sessionInfoOpen: <SessionInfoDialog />,
				sessionTreeOpen: <SessionTreeDialog />,
				statsDashboardOpen: <StatsDashboard open={statsDashboardOpen} onClose={closeStatsDashboard} />,
				tasks: <TasksWindow />,
				toolsOpen: <ToolsHub />,
				usageOpen: <UsageWindow />,
				workspaceDirsOpen: <WorkspaceDirsDialog />,
			}[workspacePage]
		: null;
	const inspectorOpen = panelVisible && !workspace && !botsOpen;
	const { mounted: inspectorMounted, closing: inspectorClosing } = useOverlayPresence(inspectorOpen);
	const surface = (
		<div
			className="relative flex h-screen w-screen overflow-hidden text-[var(--omp-text)]"
			data-inspector={inspectorOpen ? "open" : "closed"}
			data-sidebar={sidebarVisible && !botsOpen ? "open" : "closed"}
		>
			<SystemThemeWatcher />
			{focusedRuntime && <FocusedSessionEffects />}
			<div
				aria-hidden={botsOpen || undefined}
				inert={botsOpen || undefined}
				className={
					botsOpen
						? "invisible pointer-events-none relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden"
						: "relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden"
				}
			>
				{sidebarVisible && <Sidebar />}

				<main className="omp-workspace-main relative flex min-w-0 flex-1 flex-col">
					<div
						aria-hidden={Boolean(workspace) || undefined}
						inert={Boolean(workspace) || undefined}
						className={
							workspace
								? "invisible pointer-events-none flex min-h-0 flex-1 flex-col"
								: "flex min-h-0 flex-1 flex-col"
						}
					>
						<TitleBar />
						<TabBar />
						<div className="shrink-0" data-toast-clearance>
							<SidecarBanner />
							<ConfigWarningsBanner />
							<UpdateBanner />
						</div>
						<div className="omp-conversation-layout flex min-h-0 flex-1">
							{emptyFolderView ? <EmptyFolderView /> : <SplitWorkspace />}
							{focusedRuntime && <FloatingActivity />}
						</div>
					</div>
					{workspace && (
						<div
							key={workspacePage ?? "workspace"}
							className={
								"omp-workspace-page omp-surface-enter no-drag absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-(--omp-bg-primary)" /* surface-ok: workspace page overlay covers inert conversation */
							}
							data-workspace-page=""
						>
							<WorkspacePageContext.Provider value>
								<PanelErrorBoundary key={workspacePage}>
									<Suspense
										fallback={
											<div className="flex h-full items-center justify-center">
												<Spinner size="sm" />
											</div>
										}
									>
										{workspace}
									</Suspense>
								</PanelErrorBoundary>
							</WorkspacePageContext.Provider>
						</div>
					)}
				</main>

				{inspectorMounted && <PanelContainer closing={inspectorClosing} />}
			</div>
			{botsOpen && (
				<div
					className={
						"omp-surface-enter no-drag absolute inset-0 z-40 flex h-full min-h-0 flex-col overflow-hidden bg-(--omp-bg-primary)" /* surface-ok: fullscreen bots workspace overlay covers inert coding shell */
					}
					data-bots-overlay=""
				>
					<PanelErrorBoundary key="bots-workspace">
						<Suspense
							fallback={
								<div className="flex h-full items-center justify-center">
									<Spinner size="sm" />
								</div>
							}
						>
							<BotWindow />
						</Suspense>
					</PanelErrorBoundary>
				</div>
			)}

			<CommandPalette />
			<ExtensionDialog />
			<LinkMenuHost />
			<FirstRunOnboardingDialog />
			<ModelPicker />
			<WorktreeDialog />
			<WorktreeCloseDialog />
			<SessionPickerDialog />
			<SessionSwitchDialog />
			<ModelRestoreDialog />
			<BranchPickerDialog />
			<BtwDialog />
			<CollabDialog />
			<LiveVoiceDialog />
			<CopySelectorDialog />
			<ShareSessionDialog />
			<ExportSessionDialog />
			<ForceToolDialog />
			<SecretsDialog />
			<HandoffDialog />
			<Suspense fallback={null}>
				<SettingsWindow />
				<BenchmarkDialog open={benchmarkOpen} onClose={closeBenchmark} />
				<TaskEditorDialog />
				<ConversationSearchDialog />
				<ProviderConfigDialog
					open={providerConfigOpen}
					editProvider={providerConfigEdit}
					onClose={closeProviderConfig}
				/>
			</Suspense>
			<ThemePickerDialog />
			<ThemeEditorDialog />
			<PlanApprovalDialog />
			{importDialogOpen && <ImportForeignDialog />}
			{composerEditorOpen && <ComposerEditorDialog />}
			<Suspense fallback={null}>{feedbackOpen && <FeedbackDialog />}</Suspense>
			<ToastStack />
			<AgentHoverCardLayer />
		</div>
	);
	return <SessionRuntimeProvider runtime={focusedRuntime}>{surface}</SessionRuntimeProvider>;
}
