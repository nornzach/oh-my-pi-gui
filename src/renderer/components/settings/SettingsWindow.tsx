import { type ComposerSizeKey, composerSizes } from "../../lib/composer-size";
import {
	GUI_DISPLAY_BOOL_FIELDS,
	saveGuiPreference,
	setDisplayPreference,
	useDisplayPreference,
} from "../../lib/display-preferences";
import { useTabRpc } from "../../lib/tab-rpc";
import { ForeignConfigReview } from "./ForeignConfigReview";
/**
 * Settings window (Cmd+,): schema-driven editor for the agent settings
 * schema. Tabs, groups, labels, and control types all come from the
 * sidecar (get_settings_schema / get_settings RPC); writes go through
 * set_setting and apply immediately. Product pages sit beside the schema
 * tabs: "OMP Capabilities" surfaces differentiating workflows first, the
 * management pages (Skills, MCP, Resources, Hooks, Commands, Security, SSH,
 * Updates) own their own data, and "Interface" and "Shortcuts" hold
 * renderer-local preferences persisted via prefs IPC. Entries without UI
 * metadata land in "Advanced".
 * String-typed settings that reference a model or a provider (last path
 * segment ends in Model/Provider) render as searchable dropdowns fed by
 * get_available_models / get_providers instead of free-text inputs.
 */

import {
	AlertTriangle,
	ArrowLeft,
	Blocks,
	BookOpen,
	Braces,
	Cpu,
	Folder,
	HardDriveDownload,
	Keyboard,
	KeyRound,
	Minus,
	Network,
	Palette,
	Plus,
	RefreshCw,
	RotateCw,
	Search,
	Server,
	ShieldCheck,
	SlidersHorizontal,
	Sparkles,
	SquareTerminal,
	Webhook,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GpuFallbackStatus } from "../../../shared/ipc-types";
import { LANGUAGES } from "../../../shared/languages";
import {
	flagsToCommandLine,
	type LaunchProfile,
	parseLaunchProfile,
	profileToFlags,
} from "../../../shared/launch-profile";
import { isUnsupportedProxyUrl } from "../../../shared/proxy";
import type { SettingEntry, SettingsSchemaResult, SidecarStatus } from "../../../shared/rpc-types";
import { forkSessionFromGui, prefillComposer, retryFailedTurn } from "../../lib/command-registry";
import { describeError } from "../../lib/errors";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { platformChord } from "../../lib/keymap";
import { setCodeLineNumbersPref } from "../../lib/markdown";
import { clearSessionContext, retryLastTurn as retryLastTurnShared } from "../../lib/messages";
import { dumpTranscriptToClipboard } from "../../lib/transcript-copy";
import {
	applyFontSizePreference,
	applyThemeModePreference,
	FONT_SIZE_DEFAULT,
	FONT_SIZE_MAX,
	FONT_SIZE_MIN,
	resetFontSizePreference,
	saveFontFamilyPreference,
} from "../../lib/view-preferences";
import { openHandoffDialog } from "../../stores/fork-handoff";
import { useMessagesStore } from "../../stores/messages";
import { useSessionStore } from "../../stores/session";
import {
	focusedSessionRuntime,
	sessionRuntime,
	useRuntimeTabId,
	withSessionRuntime,
} from "../../stores/session-runtime-context";
import { notePendingRestart, type PendingRestart, usePendingRestarts } from "../../stores/settings-restart";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { CodeBlock } from "../chat/CodeBlock";
import { Button, ConfirmDialog, Input, Spinner, type TabItem, TextArea } from "../common";
import {
	floatingPortalForDialog,
	hasBlockingPopup,
	isTopmostDialog,
	registerDialogLayer,
} from "../common/dialog-layer";
import { ExtensionSettingsPage } from "../panels/ExtensionsPanel";
import { InventorySettingsPage, type TabId as InventoryTabId } from "../panels/InventoryPanel";
import { ConfigEditorSetting } from "./ConfigEditorSetting";
import { DefaultModelSetting } from "./DefaultModelSetting";
import { ArrayChipEditor } from "./editors/ArrayChipEditor";
import { Section } from "./editors/Section";
import { SegmentedField } from "./editors/SegmentedField";
import { Toggle } from "./editors/Toggle";
import { ProvidersCatalogBody } from "./ProvidersWindow";
import { AdvancedTab } from "./pages/AdvancedTab";
import { CapabilitiesHome, type CapabilityTarget } from "./pages/CapabilitiesHome";
import { SchemaTabContent } from "./pages/SchemaTabContent";
import { SettingsDirtyContext } from "./SchemaSettingRow";
import { SecuritySettingsPage } from "./SecuritySettingsPage";
import { SettingsTransferSection } from "./SettingsTransferSection";
import { ShortcutsSettingsPage } from "./ShortcutsSettingsPage";
import { SkillsSettingsPage } from "./SkillsSettingsPage";
import { SshSettingsPage } from "./SshSettingsPage";
import { settingTranslation } from "./schema-localization";
import {
	GENERAL_SCHEMA_TABS,
	isSettingVisibleInGui,
	matchesSettingSearch,
	resolveSettingsTarget,
} from "./settings-schema-utils";
import {
	ADVANCED_TAB_ID,
	buildSettingsNavGroups,
	CAPABILITIES_TAB_ID,
	COMMANDS_TAB_ID,
	FILL_HEIGHT_TAB_IDS,
	GUI_SETTING_SEARCH_ITEMS,
	GUI_TAB_ID,
	HOOKS_TAB_ID,
	isAgentSchemaTab,
	LAUNCH_TEXT_FIELDS,
	LAUNCH_VERBATIM_FIELDS,
	type LaunchTextField,
	type LoadState,
	MANAGEMENT_TAB_IDS,
	MCP_TAB_ID,
	matchesGuiSettingSearch,
	PROVIDERS_TAB_ID,
	RESOURCES_TAB_ID,
	SECURITY_TAB_ID,
	type SettingsResponseData,
	SHORTCUTS_TAB_ID,
	SKILLS_TAB_ID,
	SSH_TAB_ID,
	UPDATES_TAB_ID,
} from "./settings-window-model";
import { UpdatesSettingsPage } from "./UpdatesSettingsPage";

const SETTINGS_NAV_ICONS: Record<string, typeof SlidersHorizontal> = {
	[CAPABILITIES_TAB_ID]: Sparkles,
	[SKILLS_TAB_ID]: BookOpen,
	[MCP_TAB_ID]: Network,
	[RESOURCES_TAB_ID]: Blocks,
	[HOOKS_TAB_ID]: Webhook,
	[COMMANDS_TAB_ID]: Braces,
	[SECURITY_TAB_ID]: ShieldCheck,
	[SSH_TAB_ID]: Server,
	[UPDATES_TAB_ID]: HardDriveDownload,
	[SHORTCUTS_TAB_ID]: Keyboard,
	model: Cpu,
	[PROVIDERS_TAB_ID]: KeyRound,
	files: Folder,
	shell: SquareTerminal,
};

/** One GUI display switch; a row that overrides the Agent setting offers to inherit it again. */
function ComposerSizeRow({ field }: { field: ComposerSizeKey }) {
	const t = useT();
	const value = useUiStore(state => state[field]);
	const { min, max, step, initial } = composerSizes[field];
	const label = t(`settings.gui.${field}`);
	const display = (size: number) => (field === "composerRows" ? `${size}` : `${size}%`);
	const save = (size: number) => void saveGuiPreference(field, size, () => useUiStore.setState({ [field]: size }));
	const control =
		"omp-pressable flex size-7 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) disabled:opacity-35";
	return (
		<div
			id={`setting-gui-${field}`}
			className="omp-settings-row flex scroll-mt-4 items-center justify-between gap-4 pt-3"
		>
			<span className="text-omp-md font-medium text-(--omp-text)">{label}</span>
			<div
				role="group"
				aria-label={label}
				className="flex shrink-0 items-center gap-0.5 rounded-lg border border-(--omp-border-muted) p-0.5"
			>
				<button
					type="button"
					className={control}
					title={`${label} −${display(step)}`}
					disabled={value <= min}
					onClick={() => save(value - step)}
				>
					<Minus size={13} />
				</button>
				<button
					type="button"
					className="omp-pressable min-w-12 rounded-md p-1 font-mono text-omp-sm tabular-nums hover:bg-(--omp-selected-bg)"
					title={`${t("common.reset")} (${display(initial)})`}
					onClick={() => save(initial)}
				>
					{display(value)}
				</button>
				<button
					type="button"
					className={control}
					title={`${label} +${display(step)}`}
					disabled={value >= max}
					onClick={() => save(value + step)}
				>
					<Plus size={13} />
				</button>
			</div>
		</div>
	);
}

function DisplayPreferenceRow({ field }: { field: (typeof GUI_DISPLAY_BOOL_FIELDS)[number] }) {
	const t = useT();
	const value = useDisplayPreference(field);
	const overridden = useUiStore(state => state.displayPreferences[field] != null);
	const [saving, setSaving] = useState(false);
	const save = async (next: boolean | null) => {
		setSaving(true);
		const saved = await setDisplayPreference(field, next);
		setSaving(false);
		return saved;
	};
	return (
		<div id={`setting-gui-${field}`}>
			<Toggle
				className="omp-settings-row"
				label={t(`settings.display.${field}`)}
				checked={value}
				disabled={saving}
				onChange={save}
			/>
			{overridden && (
				<div className="flex flex-wrap items-baseline gap-x-2 px-2 text-omp-xs text-(--omp-dim)">
					<span>{t("settings.display.local")}</span>
					<button
						type="button"
						className="text-(--omp-muted) underline decoration-dotted underline-offset-2 hover:text-(--omp-text) disabled:opacity-50"
						disabled={saving}
						onClick={() => void save(null)}
					>
						{t("settings.display.inherit")}
					</button>
				</div>
			)}
		</div>
	);
}

/**
 * Saved settings this session's agent only reads at startup, with the restart
 * that applies them. Stays pinned while the page scrolls; a run in progress
 * holds the restart back rather than cutting it off.
 */
function PendingRestartBanner({
	pending,
	busy,
	onRestart,
}: {
	pending: PendingRestart[];
	busy: boolean;
	onRestart: () => Promise<void>;
}) {
	const t = useT();
	const [restarting, setRestarting] = useState(false);
	if (pending.length === 0) return null;
	const restart = () => {
		if (busy || restarting) return;
		setRestarting(true);
		void onRestart().finally(() => setRestarting(false));
	};
	return (
		<div
			className="omp-fade-in sticky top-0 z-10 mb-4 flex items-start gap-3 rounded-lg border border-[var(--omp-warning)]/35 bg-(--omp-bg-elevated) px-3 py-2.5 shadow-[var(--omp-shadow-sm)]"
			data-settings-restart-banner="true"
			role="status"
		>
			<RotateCw className="mt-0.5 shrink-0 text-[var(--omp-warning)]" size={14} />
			<div className="min-w-0 flex-1">
				<div className="text-omp-sm font-medium text-(--omp-text)">{t("settings.restartBanner.title")}</div>
				<div className="mt-0.5 text-omp-xs text-(--omp-muted)">{pending.map(item => item.label).join(" · ")}</div>
				{busy && <div className="mt-1 text-omp-xs text-(--omp-dim)">{t("settings.restartBanner.busy")}</div>}
			</div>
			<Button
				disabled={busy || restarting}
				icon={<RotateCw size={12} />}
				loading={restarting}
				onClick={restart}
				size="sm"
				variant="primary"
			>
				{t("settings.restartBanner.action")}
			</Button>
		</div>
	);
}

export function SettingsConnectionNotice({
	status,
	error,
	hasCachedSchema,
	busy,
	onRetry,
}: {
	status: SidecarStatus;
	error: string | null;
	hasCachedSchema: boolean;
	busy: boolean;
	onRetry: () => void;
}) {
	const t = useT();
	const waiting = status === "starting" || status === "restarting";
	const title = waiting ? t("settings.connection.connecting") : t("settings.connection.unavailable");
	const detail = error
		? describeError(error)
		: waiting
			? t("settings.connection.waiting")
			: t("settings.connection.retryHint");
	return (
		<div
			className="mb-4 flex items-start gap-3 rounded-lg border border-[var(--omp-warning)]/35 bg-[var(--omp-warning)]/10 px-3 py-2.5"
			data-settings-connection-notice="true"
			role={waiting ? "status" : "alert"}
		>
			<AlertTriangle className="mt-0.5 shrink-0 text-[var(--omp-warning)]" size={15} />
			<div className="min-w-0 flex-1">
				<div className="text-omp-sm font-medium text-(--omp-text)">{title}</div>
				<div className="mt-0.5 text-omp-xs text-(--omp-muted)" title={error ?? undefined}>
					{detail}
				</div>
				<div className="mt-1 text-omp-xs text-(--omp-dim)">
					{hasCachedSchema ? t("settings.connection.cached") : t("settings.connection.noSchema")}
				</div>
			</div>
			<Button
				disabled={busy || waiting}
				icon={<RefreshCw size={12} />}
				onClick={onRetry}
				size="sm"
				variant="secondary"
			>
				{t("common.retry")}
			</Button>
		</div>
	);
}

interface CachedSettingsSnapshot {
	schema: SettingsSchemaResult;
	values: Record<string, unknown>;
	advisorActive?: boolean;
}

const MAX_SETTINGS_SWR_ENTRIES = 16;
const settingsSwrCache = new Map<string, CachedSettingsSnapshot>();

function settingsSwrKey(tabId: string | null, cwd: string): string {
	return `${tabId ?? "__default__"}::${cwd}`;
}

function writeSettingsSwrCache(key: string, snapshot: CachedSettingsSnapshot): void {
	if (settingsSwrCache.has(key)) settingsSwrCache.delete(key);
	settingsSwrCache.set(key, snapshot);
	while (settingsSwrCache.size > MAX_SETTINGS_SWR_ENTRIES) {
		const oldest = settingsSwrCache.keys().next().value;
		if (oldest === undefined) break;
		settingsSwrCache.delete(oldest);
	}
}

export function clearSettingsSwrCache(): void {
	settingsSwrCache.clear();
}

export function SettingsWindow() {
	const open = useUiStore(state => state.settingsOpen);
	if (!open) return null;
	return <SettingsWindowOpen open={open} />;
}

function SettingsWindowOpen({ open }: { open: boolean }) {
	const tabRpc = useTabRpc();
	const t = useT();
	const { lang, setLang } = useLang();
	const contentRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const [focusedSetting, setFocusedSetting] = useState<string | null>(null);
	const interfaceFont = useUiStore(state => state.interfaceFont);
	const codeFont = useUiStore(state => state.codeFont);
	const [interfaceFontDraft, setInterfaceFontDraft] = useState(interfaceFont);
	const [codeFontDraft, setCodeFontDraft] = useState(codeFont);
	useEffect(() => setInterfaceFontDraft(interfaceFont), [interfaceFont]);
	useEffect(() => setCodeFontDraft(codeFont), [codeFont]);
	const requestedTab = useUiStore(state => state.settingsTab);
	const botsOpen = useUiStore(state => state.botsOpen);
	const close = useUiStore(state => state.closeSettings);
	const theme = useUiStore(state => state.theme);
	const pasteMenuThreshold = useDisplayPreference("pasteMenuThreshold");
	const [pasteThresholdDraft, setPasteThresholdDraft] = useState<string | null>(null);
	const cancelledPasteThresholdRef = useRef(false);
	const cancelledInterfaceFontRef = useRef(false);
	const cancelledCodeFontRef = useRef(false);
	const cancelledProxyRef = useRef(false);
	const setPanelTab = useUiStore(state => state.setPanelTab);
	const setNotifications = useUiStore(state => state.setNotifications);
	const setNotificationsWhenFocused = useUiStore(state => state.setNotificationsWhenFocused);
	const setNotificationBadges = useUiStore(state => state.setNotificationBadges);
	const setTranscriptDetail = useUiStore(state => state.setTranscriptDetail);
	const setChatWidth = useUiStore(state => state.setChatWidth);
	const fontSize = useUiStore(state => state.fontSize);
	const compactDensity = useUiStore(state => state.compactDensity);
	const colorBlindMode = useUiStore(state => state.colorBlindMode);
	const followAgentTheme = useUiStore(state => state.followAgentTheme);
	const panelTab = useUiStore(state => state.panelTab);
	const notifications = useUiStore(state => state.notifications);
	const notificationsWhenFocused = useUiStore(state => state.notificationsWhenFocused);
	const notificationBadges = useUiStore(state => state.notificationBadges);
	const thinkingExpanded = useUiStore(state => state.thinkingExpanded);
	const autoCollapseProcess = useUiStore(state => state.autoCollapseProcess);
	const sidebarQuotas = useUiStore(state => state.sidebarQuotas);
	const sidebarSessionModel = useUiStore(state => state.sidebarSessionModel);
	const confirmSessionDelete = useUiStore(state => state.confirmSessionDelete);
	const closeToTray = useUiStore(state => state.closeToTray);
	const transcriptDetail = useUiStore(state => state.transcriptDetail);
	const chatWidth = useUiStore(state => state.chatWidth);
	const tabWidth = useUiStore(state => state.tabWidth);
	const tabRows = useUiStore(state => state.tabRows);
	const tabProjectName = useUiStore(state => state.tabProjectName);
	const singleTabMode = useUiStore(state => state.singleTabMode);
	const linkOpenMode = useUiStore(state => state.linkOpenMode);
	const chatImagePopup = useUiStore(state => state.chatImagePopup);
	const externalTextFiles = useUiStore(state => state.externalTextFiles);
	const collapseLargePastes = useUiStore(state => state.collapseLargePastes);
	const askInline = useUiStore(state => state.askInline);
	const approvalInline = useUiStore(state => state.approvalInline);
	const sidecarStatus = useSessionStore(state => state.status);
	const sidecarReady = sidecarStatus === "ready";
	const sidecarError = useUiStore(state => state.sidecarError);
	const clearSidecarError = useUiStore(state => state.clearSidecarError);

	const initialTarget = resolveSettingsTarget(requestedTab);
	const [tab, setTab] = useState(initialTarget.tab);
	const [resourceTab, setResourceTab] = useState<InventoryTabId>(
		initialTarget.resourceTab ? initialTarget.resourceTab : "plugins",
	);
	const [query, setQuery] = useState("");
	const [prevRequestedTab, setPrevRequestedTab] = useState(requestedTab);
	if (requestedTab !== prevRequestedTab) {
		setPrevRequestedTab(requestedTab);
		const target = resolveSettingsTarget(requestedTab);
		if (target.resourceTab) setResourceTab(target.resourceTab);
		setTab(target.tab);
		setQuery("");
		setFocusedSetting(null);
		setPasteThresholdDraft(null);
	}
	const cwd = useSessionStore(state => state.cwd);
	const runtimeTabId = useRuntimeTabId();
	const cacheKey = settingsSwrKey(runtimeTabId, cwd);
	const initialCached = settingsSwrCache.get(cacheKey) ?? null;
	const [loadState, setLoadState] = useState<LoadState>(() =>
		initialCached !== null && sidecarReady ? "ready" : "loading",
	);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [schema, setSchema] = useState<SettingsSchemaResult | null>(() => initialCached?.schema ?? null);
	const schemaRef = useRef<SettingsSchemaResult | null>(schema);
	schemaRef.current = schema;
	const [values, setValues] = useState<Record<string, unknown>>(() =>
		initialCached ? { ...initialCached.values } : {},
	);
	const [proxyDraft, setProxyDraft] = useState<string | null>(null);
	const [savedProxy, setSavedProxy] = useState("");
	const [proxyDirect, setProxyDirect] = useState(false);
	const [proxySaving, setProxySaving] = useState(false);
	const proxyPending = useRef(false);
	const [launchProfile, setLaunchProfile] = useState<LaunchProfile>({});
	const [launchSaving, setLaunchSaving] = useState(false);
	const launchPending = useRef<Promise<boolean> | null>(null);
	const launchVersion = useRef(0);
	const settingsVersion = useRef(0);
	const [launchDrafts, setLaunchDrafts] = useState<Partial<Record<LaunchTextField, string>>>({});
	const [launchRestarting, setLaunchRestarting] = useState(false);
	const [codeLineNumbers, setCodeLineNumbers] = useState(false);
	const [gpuStatus, setGpuStatus] = useState<GpuFallbackStatus | null>(null);
	const [gpuReenabling, setGpuReenabling] = useState(false);
	// Never restart out from under a model run, compaction, or foreground
	// composer execution. Bash/eval pending bubbles are the live execution
	// signal and disappear only after their RPC settles.
	const sessionBusy = useSessionStore(state => state.isStreaming || state.isCompacting);
	const executionBusy = useMessagesStore(state =>
		state.messages.some(
			message =>
				(message.role === "bashExecution" || message.role === "pythonExecution") && message.running === true,
		),
	);
	const sidecarBusy = sessionBusy || executionBusy;
	const pendingRestarts = usePendingRestarts(runtimeTabId);
	const restartForPendingSettings = async () => {
		const runtime = focusedSessionRuntime();
		const sessionFile = useSessionStore.getState().sessionFile;
		try {
			await window.omp.sidecar.restart({ tabId: runtime?.tabId, sessionPath: sessionFile ?? undefined });
		} catch (error) {
			toast({ variant: "error", title: t("settings.connection.restartFailed"), message: describeError(error) });
		}
	};
	const [reloadToken, setReloadToken] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const [advisorActive, setAdvisorActive] = useState<boolean | undefined>(() => initialCached?.advisorActive);
	const [activeCacheKey, setActiveCacheKey] = useState(cacheKey);
	if (cacheKey !== activeCacheKey) {
		setActiveCacheKey(cacheKey);
		const nextCached = settingsSwrCache.get(cacheKey) ?? null;
		schemaRef.current = nextCached?.schema ?? null;
		setSchema(nextCached?.schema ?? null);
		setValues(nextCached ? { ...nextCached.values } : {});
		setAdvisorActive(nextCached?.advisorActive);
		setLoadState(nextCached !== null && sidecarReady ? "ready" : "loading");
		setLoadError(null);
		setAttempt(0);
	}
	const retrySettingsConnection = useCallback(() => {
		clearSidecarError();
		setAttempt(current => current + 1);
		setReloadToken(token => token + 1);
		if (sidecarBusy || sidecarStatus === "ready" || sidecarStatus === "starting" || sidecarStatus === "restarting")
			return;
		const runtime = focusedSessionRuntime();
		const sessionFile = useSessionStore.getState().sessionFile;
		void window.omp.sidecar
			.restart({ tabId: runtime?.tabId, sessionPath: sessionFile ?? undefined })
			.catch(error =>
				toast({ variant: "error", title: t("settings.connection.restartFailed"), message: String(error) }),
			);
	}, [clearSidecarError, sidecarBusy, sidecarStatus, t]);

	// Hydrate the schema, current values, and GUI prefs each time the window
	// opens, switches tab/project, or the sidecar reconnects. Reopens paint the
	// tab+cwd-scoped cached schema on frame 0 and revalidate silently in the
	// background (SWR) so Settings never flashes a blank spinner or serves stale
	// settings from another tab/project.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadToken and attempt are explicit retry triggers.
	useEffect(() => {
		if (!open || !sidecarReady) return;
		let cancelled = false;
		const version = ++settingsVersion.current;
		const targetCacheKey = cacheKey;
		const cachedForScope = attempt === 0 ? (settingsSwrCache.get(targetCacheKey) ?? null) : null;
		const hasCachedSchema = cachedForScope !== null;
		if (!hasCachedSchema && schemaRef.current === null) {
			setLoadState("loading");
		} else if (hasCachedSchema) {
			setLoadState("ready");
		}
		setLoadError(null);
		void (async () => {
			try {
				const [schemaRes, settingsRes] = await Promise.all([tabRpc.getSettingsSchema(), tabRpc.getSettings()]);
				if (cancelled) return;
				if (!schemaRes.success) {
					if (!hasCachedSchema && schemaRef.current === null) {
						setSchema(null);
						setLoadError(schemaRes.error);
						setLoadState("error");
					}
					return;
				}
				const result = schemaRes.data as SettingsSchemaResult | undefined;
				if (!result || !Array.isArray(result.entries) || !Array.isArray(result.tabs)) {
					if (!hasCachedSchema && schemaRef.current === null) {
						setSchema(null);
						setLoadError(t("settings.schemaMalformed"));
						setLoadState("error");
					}
					return;
				}
				const nextValues: Record<string, unknown> = {};
				for (const entry of result.entries) nextValues[entry.path] = entry.value;
				let nextAdvisorActive: boolean | undefined;
				if (settingsRes.success) {
					const data = settingsRes.data as SettingsResponseData | undefined;
					if (data?.values) Object.assign(nextValues, data.values);
					if (typeof data?.advisorEnabled === "boolean") nextValues["advisor.enabled"] = data.advisorEnabled;
					nextAdvisorActive = data?.advisorActive;
					setAdvisorActive(nextAdvisorActive);
				}
				setSchema(result);
				setValues(previous => {
					const merged = version === settingsVersion.current ? nextValues : { ...nextValues, ...previous };
					writeSettingsSwrCache(targetCacheKey, {
						schema: result,
						values: merged,
						advisorActive: nextAdvisorActive,
					});
					return merged;
				});
				setAttempt(0);
				setLoadState("ready");
			} catch (err) {
				if (!cancelled && !hasCachedSchema && schemaRef.current === null) {
					setSchema(null);
					setLoadError(describeError(err));
					setLoadState("error");
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [attempt, cacheKey, open, reloadToken, sidecarReady, t, tabRpc]);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		void window.omp?.system
			?.gpuStatus?.()
			.then(status => {
				if (!cancelled) setGpuStatus(status);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [open]);

	useEffect(() => {
		if (!open || sidecarReady) return;
		// Keep cached schema data for navigation, but never leave the page in a
		// state that looks editable while the RPC owner is unavailable.
		setLoadState("loading");
		setLoadError(null);
	}, [open, sidecarReady]);

	const handleCommitted = useCallback(
		(path: string, value: unknown) => {
			settingsVersion.current++;
			setValues(prev => {
				const next = { ...prev, [path]: value };
				const existing = settingsSwrCache.get(cacheKey);
				if (existing) {
					writeSettingsSwrCache(cacheKey, { ...existing, values: next });
				}
				return next;
			});
		},
		[cacheKey],
	);

	// External edits (TUI selector, composer controls, another window) push
	// config_update — refresh the displayed values or this window goes stale
	// while sitting open. Values-only refetch: schema/labels don't change, and
	// per-row drafts win over `values` so an in-progress edit is never clobbered.
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		const targetCacheKey = cacheKey;
		const unsubscribe = window.omp.events.onConfigUpdate(() => {
			const version = ++settingsVersion.current;
			void tabRpc
				.getSettings()
				.then(res => {
					if (cancelled || version !== settingsVersion.current || !res.success) return;
					const data = res.data as SettingsResponseData | undefined;
					if (!data?.values) return;
					const nextValues = { ...data.values };
					if (typeof data.advisorEnabled === "boolean") nextValues["advisor.enabled"] = data.advisorEnabled;
					let updatedSchema = schemaRef.current;
					if (data.provenance && updatedSchema) {
						updatedSchema = {
							...updatedSchema,
							entries: updatedSchema.entries.map(entry => ({
								...entry,
								provenance: data.provenance?.[entry.path] ?? entry.provenance,
							})),
						};
						setSchema(updatedSchema);
					}
					setValues(prev => {
						const merged = { ...prev, ...nextValues };
						if (updatedSchema) {
							writeSettingsSwrCache(targetCacheKey, {
								schema: updatedSchema,
								values: merged,
								advisorActive: data.advisorActive,
							});
						}
						return merged;
					});
					setAdvisorActive(data.advisorActive);
				})
				.catch(() => {});
		});
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [cacheKey, open, tabRpc.getSettings]);

	const navGroups = useMemo(() => buildSettingsNavGroups(schema), [schema]);
	const navItems = useMemo(() => navGroups.flatMap(group => group.items), [navGroups]);
	const activeNavRef = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (open && navItems.some(item => item.id === tab)) {
			activeNavRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
		}
	}, [open, tab, navItems]);
	// Load the persisted proxy pref each time the window opens.
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setProxyDraft(null);
		void window.omp.prefs
			.get("proxyUrl")
			.then(value => {
				if (!cancelled) setSavedProxy(typeof value === "string" ? value : "");
			})
			.catch(() => {});
		void window.omp.prefs
			.get("proxyDirect")
			.then(value => {
				if (!cancelled) setProxyDirect(value === true);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [open]);

	// Load this workspace's launch profile (prefs `launchProfiles.<cwd>`) and
	// the codeLineNumbers pref each time the window opens or the workspace
	// changes. In-progress blur-commit drafts are workspace-local — reset them.
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		const version = ++launchVersion.current;
		setLaunchDrafts({});
		void window.omp.prefs
			.get("launchProfiles")
			.then(raw => {
				if (cancelled || version !== launchVersion.current) return;
				const map =
					typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
				setLaunchProfile(parseLaunchProfile(map[cwd]));
			})
			.catch(() => {});
		void window.omp.prefs
			.get("codeLineNumbers")
			.then(value => {
				if (!cancelled) setCodeLineNumbers(value === true);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [open, cwd]);

	// ── GUI-local preferences (prefs IPC) ──
	const applyPanelTab = (next: typeof panelTab) => {
		void saveGuiPreference("defaultPanelTab", next, () => setPanelTab(next));
	};
	const applyTabWidth = (next: typeof tabWidth) => {
		void saveGuiPreference("tabWidth", next, () => useUiStore.getState().setTabWidth(next));
	};
	const applyTabRows = (multi: boolean) => {
		const next = multi ? "multi" : "single";
		return saveGuiPreference("tabRows", next, () => useUiStore.getState().setTabRows(next));
	};
	const applyTabProjectName = (next: boolean) => {
		return saveGuiPreference("tabProjectName", next, () => useUiStore.getState().setTabProjectName(next));
	};
	const applySingleTabMode = (next: boolean) => {
		return saveGuiPreference("singleTabMode", next, () => useUiStore.getState().setSingleTabMode(next));
	};
	const applyLinkOpenMode = (next: typeof linkOpenMode) => {
		void saveGuiPreference("linkOpenMode", next, () => useUiStore.getState().setLinkOpenMode(next));
	};
	const applyChatImagePopup = (next: boolean) =>
		saveGuiPreference("chatImagePopup", next, () => useUiStore.setState({ chatImagePopup: next }));
	const applyCollapseLargePastes = (next: boolean) => {
		return saveGuiPreference("collapseLargePastes", next, () => useUiStore.getState().setCollapseLargePastes(next));
	};
	const applyAskInline = (next: boolean) => {
		return saveGuiPreference("askInline", next, () => useUiStore.getState().setAskInline(next));
	};
	const applyApprovalInline = (next: boolean) => {
		return saveGuiPreference("approvalInline", next, () => useUiStore.getState().setApprovalInline(next));
	};
	const applyNotifications = (next: boolean) => {
		return saveGuiPreference("notifications", next, () => setNotifications(next));
	};
	const applyNotificationsWhenFocused = (next: boolean) => {
		return saveGuiPreference("notificationsWhenFocused", next, () => setNotificationsWhenFocused(next));
	};
	const applyNotificationBadges = (next: boolean) => {
		return saveGuiPreference("notificationBadges", next, () => setNotificationBadges(next));
	};
	const applyThinkingExpanded = (next: boolean) => {
		return saveGuiPreference("thinkingExpanded", next, () => useUiStore.getState().setThinkingExpanded(next));
	};
	const applyAutoCollapseProcess = (next: boolean) => {
		return saveGuiPreference("autoCollapseProcess", next, () => useUiStore.getState().setAutoCollapseProcess(next));
	};
	const applySidebarQuotas = (next: boolean) => {
		return saveGuiPreference("sidebarQuotas", next, () => useUiStore.getState().setSidebarQuotas(next));
	};
	const applySidebarSessionModel = (next: boolean) => {
		return saveGuiPreference("sidebarSessionModel", next, () => useUiStore.getState().setSidebarSessionModel(next));
	};
	const applyTranscriptDetail = (next: typeof transcriptDetail) => {
		void saveGuiPreference("transcriptDetail", next, () => setTranscriptDetail(next));
	};
	const applyChatWidth = (next: typeof chatWidth) => {
		void saveGuiPreference("chatWidth", next, () => setChatWidth(next));
	};
	const applyDisplayPreference = (key: "compactDensity" | "colorBlindMode" | "followAgentTheme", value: boolean) => {
		return saveGuiPreference(key, value, () => useUiStore.setState({ [key]: value }));
	};
	// Proxy prefs are spawn-time env: save, then restart the focused agent when it
	// is idle so the change is visible without a manual relaunch.
	const saveProxyPref = async (
		key: "proxyUrl" | "proxyDirect",
		value: unknown,
		apply: () => void,
	): Promise<boolean> => {
		const origin = focusedSessionRuntime();
		proxyPending.current = true;
		setProxySaving(true);
		try {
			const saved = await saveGuiPreference(key, value, apply);
			if (!saved) return false;
			const restart = () => {
				const state = useSessionStore.getState();
				const executing = useMessagesStore
					.getState()
					.messages.some(
						message =>
							(message.role === "bashExecution" || message.role === "pythonExecution") &&
							message.running === true,
					);
				if (state.status !== "ready" || state.isStreaming || state.isCompacting || executing) return null;
				return window.omp.sidecar.restart({ tabId: origin?.tabId, sessionPath: state.sessionFile ?? undefined });
			};
			const restarted = origin
				? sessionRuntime(origin.tabId) === origin
					? withSessionRuntime(origin.tabId, restart)
					: null
				: restart();
			if (restarted) await restarted;
			const restartedTabId = restarted ? origin?.tabId : undefined;
			const openTabs = useTabsStore.getState().tabs;
			const proxyLabel = t("settings.gui.proxy");
			for (const openTab of openTabs) {
				if (openTab.id === restartedTabId) continue;
				notePendingRestart(openTab.id, { path: key, label: proxyLabel });
			}
			if (!restarted && origin?.tabId && !openTabs.some(openTab => openTab.id === origin.tabId)) {
				notePendingRestart(origin.tabId, { path: key, label: proxyLabel });
			}
			toast({
				variant: "info",
				message: t(restarted ? "settings.gui.proxyApplied" : "settings.gui.proxySavedPending"),
			});
			return true;
		} catch (error) {
			toast({ variant: "error", message: t("pluginActivation.restartFailed", { message: describeError(error) }) });
			return false;
		} finally {
			proxyPending.current = false;
			setProxySaving(false);
		}
	};
	const commitProxy = async () => {
		if (cancelledProxyRef.current) {
			cancelledProxyRef.current = false;
			setProxyDraft(null);
			return;
		}
		if (proxyDraft === null || proxyPending.current) return;
		const next = proxyDraft.trim();
		if (next === savedProxy) {
			setProxyDraft(null);
			return;
		}
		// The field says why; the draft stays so the address can be corrected in place.
		if (isUnsupportedProxyUrl(next)) return;
		await saveProxyPref("proxyUrl", next || null, () => {
			setSavedProxy(next);
			setProxyDraft(draft => (draft === proxyDraft ? null : draft));
		});
	};
	const applyProxyDirect = async (next: boolean): Promise<boolean> => {
		if (proxyPending.current) return false;
		return saveProxyPref("proxyDirect", next, () => setProxyDirect(next));
	};

	// ── Launch profile (per-workspace, prefs `launchProfiles.<cwd>`) ──
	// Patch only edited fields; Main owns the atomic per-workspace merge.
	const updateLaunchProfile = async (patch: Partial<LaunchProfile>): Promise<boolean> => {
		const version = ++launchVersion.current;
		const previous = launchPending.current;
		setLaunchSaving(true);
		const pending = (async () => {
			await previous;
			try {
				const saved = await window.omp.prefs.updateLaunchProfile(cwd, patch);
				if (version !== launchVersion.current) return false;
				setLaunchProfile(saved);
				return true;
			} catch (error) {
				toast({ variant: "error", title: t("settings.saveFailed"), message: String(error) });
				return false;
			}
		})();
		launchPending.current = pending;
		try {
			return await pending;
		} finally {
			if (launchPending.current === pending) {
				launchPending.current = null;
				setLaunchSaving(false);
			}
		}
	};
	const commitLaunchField = async (field: LaunchTextField) => {
		const draft = launchDrafts[field];
		if (draft === undefined) return;
		const value = LAUNCH_VERBATIM_FIELDS[field] === true ? draft : draft.trim();
		if (!(await updateLaunchProfile({ [field]: value === "" ? undefined : value }))) return;
		setLaunchDrafts(prev => {
			if (prev[field] !== draft) return prev;
			const next = { ...prev };
			delete next[field];
			return next;
		});
	};
	const pickLaunchAddDirs = async () => {
		const version = launchVersion.current;
		const picked = await window.omp.system.showOpenDialog([], { directory: true }).catch(() => null);
		if (!picked || picked.length === 0 || version !== launchVersion.current) return;
		const current = launchProfile.addDirs ?? [];
		const merged = [...current];
		for (const dir of picked) if (!merged.includes(dir)) merged.push(dir);
		if (merged.length !== current.length) await updateLaunchProfile({ addDirs: merged });
	};
	const restartForLaunchProfile = () => {
		if (sidecarBusy || launchRestarting || launchPending.current || Object.keys(launchDrafts).length) return;
		setLaunchRestarting(true);
		// Preserve the current conversation: the respawned sidecar resumes the
		// active session (--session) instead of starting a fresh one.
		const { sessionFile } = useSessionStore.getState();
		const origin = focusedSessionRuntime();
		void window.omp.sidecar
			.restart({ tabId: origin?.tabId, sessionPath: sessionFile ?? undefined })
			.then(() => {
				toast({ variant: "info", message: t("settings.launch.restarting") });
			})
			.catch(error =>
				toast({
					variant: "error",
					message: t("pluginActivation.restartFailed", { message: describeError(error) }),
				}),
			)
			.finally(() => setLaunchRestarting(false));
	};
	const applyCodeLineNumbers = async (next: boolean) => {
		const saved = await setCodeLineNumbersPref(next);
		if (saved) setCodeLineNumbers(next);
		return saved;
	};

	// Effective command line, refreshed live as fields change: in-progress
	// blur-commit drafts win over persisted values so the preview shows exactly
	// what will run on the next sidecar start.
	const launchPreview = useMemo(() => {
		const effective: LaunchProfile = { ...launchProfile };
		for (const field of LAUNCH_TEXT_FIELDS) {
			const draft = launchDrafts[field];
			if (draft === undefined) continue;
			const value = LAUNCH_VERBATIM_FIELDS[field] === true ? draft : draft.trim();
			if (value === "") delete effective[field];
			else effective[field] = value;
		}
		const suffix = flagsToCommandLine(profileToFlags(effective));
		return suffix === "" ? "omp --mode rpc-ui" : `omp --mode rpc-ui ${suffix}`;
	}, [launchProfile, launchDrafts]);

	const general = tab === GUI_TAB_ID;
	const schemaTabs = schema?.tabs.filter(schemaTab =>
		general ? GENERAL_SCHEMA_TABS.has(schemaTab.id) : schemaTab.id === tab,
	);
	const showsSchemaSettings = general || isAgentSchemaTab(tab, schema);
	const managementTab = MANAGEMENT_TAB_IDS.has(tab);
	const wideTab = managementTab || tab === CAPABILITIES_TAB_ID;
	const showGlobalSearch = true;

	const dialogRef = useRef<HTMLDivElement>(null);
	const dirtyPathsRef = useRef<Set<string>>(new Set());
	const [pendingNavAction, setPendingNavAction] = useState<(() => void) | null>(null);
	const dirtyContextValue = useMemo(
		() => ({
			setDirty: (path: string, dirty: boolean) => {
				if (dirty) dirtyPathsRef.current.add(path);
				else dirtyPathsRef.current.delete(path);
			},
		}),
		[],
	);
	useEffect(() => {
		if (open) return;
		dirtyPathsRef.current.clear();
		setPendingNavAction(null);
	}, [open]);
	const guardDirtyNavigation = useCallback((action: () => void) => {
		if (dirtyPathsRef.current.size > 0) {
			setPendingNavAction(() => action);
			return;
		}
		action();
	}, []);

	// The search field advertises Cmd/Ctrl+K. Capture it while Settings is open
	// so the application's global command palette does not steal the shortcut.
	useEffect(() => {
		if (!open || !showGlobalSearch) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (event.key.toLowerCase() !== "k" || (!event.metaKey && !event.ctrlKey)) return;
			if (!isTopmostDialog(dialogRef.current)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			searchInputRef.current?.focus();
			searchInputRef.current?.select();
		};
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [open]);

	// Global search covers every GUI-relevant schema setting across all tabs,
	// EXCEPT when the user is on a management page (Skills, MCP, Hooks, Commands,
	// Resources) whose internal search bar is hidden in favor of filtering by `query`.
	const isManagementSearchTab =
		tab === SKILLS_TAB_ID ||
		tab === MCP_TAB_ID ||
		tab === RESOURCES_TAB_ID ||
		tab === HOOKS_TAB_ID ||
		tab === COMMANDS_TAB_ID;
	const searchGroups = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q || isManagementSearchTab) return null;
		const matches = (sidecarReady ? (schema?.entries ?? []) : []).filter(entry => {
			if (!isSettingVisibleInGui(entry, values, "global")) return false;
			return matchesSettingSearch(entry, q);
		});
		const byTab = new Map<string, SettingEntry[]>();
		for (const entry of matches) {
			const key = resolveSettingsTarget(entry.tab ?? ADVANCED_TAB_ID).tab;
			const list = byTab.get(key) ?? [];
			list.push(entry);
			byTab.set(key, list);
		}
		return byTab;
	}, [isManagementSearchTab, query, schema, sidecarReady, values]);
	// Master-detail pages size their panes to the window instead of scrolling the page.
	const fillsHeight = searchGroups === null && FILL_HEIGHT_TAB_IDS.has(tab);

	const guiSearchResults = useMemo(() => {
		const q = query.trim().normalize("NFKC").toLowerCase();
		if (!q) return [];
		return GUI_SETTING_SEARCH_ITEMS.filter(
			item =>
				(item.id !== "configEditor" || window.omp?.platform === "darwin") &&
				(item.id !== "closeToTray" || window.omp?.platform !== "darwin") &&
				(item.id !== "hardwareAcceleration" || gpuStatus !== null) &&
				matchesGuiSettingSearch(item, q),
		);
	}, [query, gpuStatus]);
	const locateSetting = (targetTab: string, id: string) => {
		setTab(targetTab);
		setQuery("");
		setFocusedSetting(id);
	};
	// Each page starts at its own top.
	// biome-ignore lint/correctness/useExhaustiveDependencies: page and query changes reset the scroll container.
	useLayoutEffect(() => {
		if (contentRef.current) contentRef.current.scrollTop = 0;
	}, [tab, query, open]);
	// Search navigation then scrolls to the requested control, separately: clearing
	// the request must not send the page back to its top.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the control renders with its page.
	useLayoutEffect(() => {
		if (!focusedSetting || query) return;
		const target = document.getElementById(focusedSetting);
		if (target) {
			const enclosingDetails = target.closest("details");
			if (enclosingDetails && !enclosingDetails.open) enclosingDetails.open = true;
			target.scrollIntoView({ block: "center" });
			target.querySelector<HTMLElement>("button, input, select, textarea")?.focus({ preventScroll: true });
			target.animate?.([{ backgroundColor: "var(--omp-selected-bg)" }, { backgroundColor: "transparent" }], {
				duration: 1600,
			});
			setFocusedSetting(null);
		}
	}, [tab, query, open, focusedSetting, gpuStatus]);

	// Focus management for the fullscreen dialog: initial focus, Tab trap, restore.
	const restoreFocusRef = useRef<HTMLElement | null>(null);
	useEffect(() => {
		if (!open) return;
		const unregisterLayer = registerDialogLayer(dialogRef.current);
		restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const first = searchInputRef.current ?? dialogRef.current?.querySelector<HTMLElement>("button");
		first?.focus();
		return () => {
			const wasTopmost = isTopmostDialog(dialogRef.current);
			unregisterLayer();
			if (wasTopmost) restoreFocusRef.current?.focus();
		};
	}, [open]);
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (!isTopmostDialog(dialogRef.current)) return;
			if (event.key !== "Tab" || !dialogRef.current) return;
			const active = document.activeElement as HTMLElement | null;
			const ownedPortal = floatingPortalForDialog(dialogRef.current, active);
			if (ownedPortal) {
				const portalFocusables = [
					...ownedPortal.querySelectorAll<HTMLElement>(
						'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
					),
				];
				const pFirst = portalFocusables[0];
				const pLast = portalFocusables[portalFocusables.length - 1];
				if (!pFirst) {
					event.preventDefault();
					ownedPortal.focus();
				} else if (event.shiftKey && (active === pFirst || active === ownedPortal)) {
					event.preventDefault();
					(pLast ?? pFirst).focus();
				} else if (!event.shiftKey && (active === pLast || active === ownedPortal)) {
					event.preventDefault();
					pFirst.focus();
				}
				return;
			}
			const focusables = [
				...dialogRef.current.querySelectorAll<HTMLElement>(
					'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
				),
			].filter(el => el.offsetParent !== null);
			if (focusables.length === 0) return;
			const first = focusables[0];
			const last = focusables[focusables.length - 1];
			if (event.shiftKey && (active === first || !dialogRef.current.contains(active))) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && (active === last || !dialogRef.current.contains(active))) {
				event.preventDefault();
				first.focus();
			}
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [open]);

	// Fullscreen page handles its own Escape (no Modal wrapper).
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (event.key === "Escape") {
				if (!isTopmostDialog(dialogRef.current)) return;
				// Inline editors, context menus, and open listboxes handle their own Escape; don't close the page.
				if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
				if (hasBlockingPopup(dialogRef.current, { includeListbox: true })) return;
				event.preventDefault();
				guardDirtyNavigation(close);
			}
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [open, close, guardDirtyNavigation]);

	const openWorkspaceFromSettings = useCallback(
		(openPage: () => void) => {
			// Record the active Settings tab while Settings is still open so
			// workspacePagePatch captures it as the return target before closing Settings.
			useUiStore.setState({ settingsTab: tab });
			openPage();
		},
		[tab],
	);

	const openCapabilityTarget = useCallback(
		(target: CapabilityTarget) => {
			const external = (openWindow: () => void) => {
				close();
				openWindow();
			};
			const workspace = (openPage: () => void) => {
				openWorkspaceFromSettings(openPage);
			};
			const settingsPage = (nextTab: string) => {
				setTab(nextTab);
				setQuery("");
				setFocusedSetting(null);
			};
			const runAsync = (action: () => Promise<unknown>) => {
				close();
				void action().catch(error =>
					toast({ variant: "error", title: t("palette.failed"), message: String(error) }),
				);
			};
			const prefill = (text: string) => {
				close();
				prefillComposer(text);
			};
			switch (target) {
				case "model":
					external(() => useUiStore.getState().openModelPicker());
					return;
				case "modelRoles":
					workspace(() => useUiStore.getState().openModelRoles());
					return;
				case "modelCompare":
					workspace(() => useUiStore.getState().openModelCompare());
					return;
				case "benchmark":
					external(() => useUiStore.getState().openBenchmark());
					return;
				case "providers":
					workspace(() => useUiStore.getState().openProviders());
					return;
				case "providerConfig":
					external(() => useUiStore.getState().openProviderConfig("new"));
					return;
				case "usage":
					workspace(() => useUiStore.getState().openUsage());
					return;
				case "agents":
					workspace(() => useUiStore.getState().openAgentHub());
					return;
				case "skills":
					settingsPage(SKILLS_TAB_ID);
					return;
				case "mcp":
					settingsPage(MCP_TAB_ID);
					return;
				case "resources":
					setResourceTab("plugins");
					settingsPage(RESOURCES_TAB_ID);
					return;
				case "marketplaces":
					setResourceTab("marketplaces");
					settingsPage(RESOURCES_TAB_ID);
					return;
				case "templates":
					setResourceTab("templates");
					settingsPage(RESOURCES_TAB_ID);
					return;
				case "memoryResources":
					setResourceTab("memory");
					settingsPage(RESOURCES_TAB_ID);
					return;
				case "hooks":
					settingsPage(HOOKS_TAB_ID);
					return;
				case "commands":
					settingsPage(COMMANDS_TAB_ID);
					return;
				case "security":
					settingsPage(SECURITY_TAB_ID);
					return;
				case "ssh":
					settingsPage(SSH_TAB_ID);
					return;
				case "updates":
					settingsPage(UPDATES_TAB_ID);
					return;
				case "modes":
					workspace(() => useUiStore.getState().openModes());
					return;
				case "vibe":
					workspace(() => useUiStore.getState().openModes("vibe"));
					return;
				case "collab":
					external(() => useUiStore.getState().openCollab());
					return;
				case "live":
					external(() => useUiStore.getState().openLive());
					return;
				case "debug":
					workspace(() => useUiStore.getState().openDebug());
					return;
				case "clear":
					runAsync(() => clearSessionContext());
					return;
				case "import":
					external(() => useUiStore.getState().openImportDialog());
					return;
				case "sessionInfo":
					workspace(() => useUiStore.getState().openSessionInfo());
					return;
				case "sessionTree":
					workspace(() => useUiStore.getState().openSessionTree());
					return;
				case "share":
					external(() => useUiStore.getState().openShareSession());
					return;
				case "handoff":
					external(() => openHandoffDialog());
					return;
				case "export":
					external(() => useUiStore.getState().openExportSession());
					return;
				case "dump":
					runAsync(() => dumpTranscriptToClipboard());
					return;
				case "fork":
					runAsync(() => forkSessionFromGui());
					return;
				case "retry":
					runAsync(() => retryFailedTurn());
					return;
				case "resend":
					runAsync(() =>
						retryLastTurnShared(() =>
							toast({
								variant: "warning",
								title: t("palette.retryNothing"),
								message: t("palette.retryNothingDesc"),
							}),
						),
					);
					return;
				case "btw":
					prefill("/btw ");
					return;
				case "tan":
					prefill("/tan ");
					return;
				case "omfg":
					prefill("/omfg ");
					return;
				case "guidedGoal":
					prefill("/guided-goal ");
					return;
				case "queue":
					prefill("-> ");
					return;
				case "workspaceDirs":
					workspace(() => useUiStore.getState().openWorkspaceDirs());
					return;
				case "prCenter":
					workspace(() => useUiStore.getState().openPrCenter());
					return;
				case "context":
					workspace(() => useUiStore.getState().openContextReport());
					return;
				case "tools":
					workspace(() => useUiStore.getState().openActiveTools());
					return;
				case "stats":
					workspace(() => useUiStore.getState().openStatsDashboard());
					return;
				case "jobs":
					workspace(() => useUiStore.getState().openJobs());
					return;
				case "hotkeys":
					workspace(() => useUiStore.getState().openHotkeys());
					return;
				case "theme":
					external(() => useUiStore.getState().openThemePicker());
					return;
				case "settings":
					settingsPage(GUI_TAB_ID);
					return;
				case "changelog":
					workspace(() => useUiStore.getState().openChangelog());
					return;
				case "copy":
					external(() => useUiStore.getState().openCopySelector());
					return;
				case "force":
					external(() => useUiStore.getState().openForceTool());
			}
		},
		[close, openWorkspaceFromSettings, t],
	);

	if (!open) return null;

	const tabTitle = (tb: TabItem): string => {
		const key = `settings.tabs.${tb.id}`;
		const translated = t(key);
		return translated === key ? tb.label : translated;
	};

	return createPortal(
		<SettingsDirtyContext.Provider value={dirtyContextValue}>
			<div
				aria-label={t("settings.title")}
				aria-modal="true"
				className={
					"omp-settings-window fixed inset-0 z-50 flex flex-col bg-(--omp-bg-primary) text-(--omp-text)" /* surface-ok: fullscreen settings window canvas */
				}
				ref={dialogRef}
				role="dialog"
			>
				<div className="omp-settings-layout flex min-h-0 flex-1">
					<nav
						aria-label={t("settings.title")}
						className="settings-sidebar flex shrink-0 flex-col border-r border-(--omp-border-muted)"
					>
						<div aria-hidden className="omp-window-caption drag-region" />
						<div className="px-3 pb-3 pt-2">
							<button
								className="no-drag mb-2 flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								onClick={() => guardDirtyNavigation(close)}
								type="button"
							>
								<ArrowLeft aria-hidden="true" size={15} />
								{t(botsOpen ? "settings.backToBots" : "settings.backToChat")}
							</button>
							<div className="mb-2 px-2 text-omp-lg font-semibold">{t("settings.title")}</div>
							{showGlobalSearch && (
								<div className="no-drag relative min-w-0">
									<Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-(--omp-dim)" size={14} />
									<input
										aria-label={t("settings.searchPlaceholder")}
										className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) pl-8 pr-2 text-omp-sm text-(--omp-text) outline-none transition-colors placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) min-[1080px]:pr-10"
										onChange={event => {
											const next = event.target.value;
											if (
												!isManagementSearchTab &&
												query.trim() === "" &&
												next.trim() !== "" &&
												dirtyPathsRef.current.size > 0
											) {
												guardDirtyNavigation(() => setQuery(next));
												return;
											}
											setQuery(next);
										}}
										placeholder={t("settings.searchPlaceholder")}
										ref={searchInputRef}
										spellCheck={false}
										value={query}
									/>
									<span className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 text-omp-xxs text-(--omp-dim) min-[1080px]:inline">
										{platformChord("⌘K")}
									</span>
								</div>
							)}
						</div>
						<div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 pb-4">
							{navGroups.map((group, groupIndex) => (
								<Fragment key={group.id}>
									<div
										className={cx(
											"settings-nav-group-label px-2.5 pb-1 text-omp-xxs font-semibold tracking-[0.04em] text-(--omp-dim) uppercase max-[600px]:hidden",
											groupIndex > 0 ? "pt-3" : "pt-0.5",
										)}
										data-settings-nav-group={group.id}
									>
										{t(group.labelKey)}
									</div>
									{group.items.map(item => {
										const active = item.id === tab;
										const Icon = SETTINGS_NAV_ICONS[item.id] ?? SlidersHorizontal;
										const title = tabTitle(item);
										return (
											<button
												aria-current={active ? "page" : undefined}
												className="settings-nav-item flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-omp-md text-(--omp-muted) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text)"
												key={item.id}
												onClick={() => {
													if (item.id === tab && !query) return;
													guardDirtyNavigation(() => {
														setTab(item.id);
														setQuery("");
														setFocusedSetting(null);
													});
												}}
												ref={active ? activeNavRef : undefined}
												title={title}
												type="button"
											>
												<Icon aria-hidden="true" className="shrink-0" size={15} />
												<span className="settings-nav-label min-w-0 truncate">{title}</span>
											</button>
										);
									})}
								</Fragment>
							))}
						</div>
					</nav>
					<main className="settings-main-canvas flex min-w-0 flex-1 flex-col overflow-hidden">
						<header
							className={cx(
								"settings-page-frame drag-region flex min-h-16 shrink-0 items-center gap-3",
								!wideTab && "settings-page-frame--form",
							)}
						>
							<div className="min-w-0 flex-1">
								<h1 className="truncate text-omp-2xl font-semibold tracking-[-0.025em] text-(--omp-text)">
									{tabTitle({ id: tab, label: tab })}
								</h1>
							</div>
						</header>
						{/* The scroller spans the whole canvas so its bar sits at the window edge;
					    the page inside shares the header's column, so every page title and
					    every page body start on the same left edge. */}
						<div className="settings-scroll min-h-0 flex-1 overflow-y-auto" ref={contentRef}>
							<div
								className={cx(
									"settings-page-frame pb-8 pt-1",
									!wideTab && "settings-page-frame--form",
									fillsHeight && "flex h-full flex-col",
								)}
							>
								<div
									key={searchGroups === null ? tab : "__search__"}
									className={cx(
										"settings-content",
										// Forms keep a reading measure so a switch stays beside its label;
										// management pages (lists with detail panes) use the full column.
										!wideTab && "settings-form-measure",
										fillsHeight && "flex min-h-0 flex-1 flex-col",
									)}
								>
									{!sidecarReady && showsSchemaSettings && (
										<SettingsConnectionNotice
											busy={sidecarBusy}
											error={sidecarError}
											hasCachedSchema={schema !== null}
											onRetry={retrySettingsConnection}
											status={sidecarStatus}
										/>
									)}
									<PendingRestartBanner
										busy={sidecarBusy}
										onRestart={restartForPendingSettings}
										pending={pendingRestarts}
									/>
									{searchGroups === null ? (
										<>
											{tab === SKILLS_TAB_ID && <SkillsSettingsPage query={query} />}
											{open &&
												sidecarReady &&
												(tab === GUI_TAB_ID || tab === CAPABILITIES_TAB_ID || tab === ADVANCED_TAB_ID) && (
													<ForeignConfigReview
														onReview={tab !== ADVANCED_TAB_ID ? () => setTab(ADVANCED_TAB_ID) : undefined}
													/>
												)}
											{tab === MCP_TAB_ID && <ExtensionSettingsPage query={query} tabId="mcp" />}
											{tab === RESOURCES_TAB_ID && (
												<InventorySettingsPage initialTab={resourceTab} query={query} />
											)}
											{tab === HOOKS_TAB_ID && <ExtensionSettingsPage query={query} tabId="hooks" />}
											{tab === COMMANDS_TAB_ID && <ExtensionSettingsPage query={query} tabId="commands" />}
											{tab === SECURITY_TAB_ID && <SecuritySettingsPage />}
											{tab === SSH_TAB_ID && <SshSettingsPage />}
											{tab === UPDATES_TAB_ID && <UpdatesSettingsPage />}
											{tab === SHORTCUTS_TAB_ID && <ShortcutsSettingsPage />}
											{tab === CAPABILITIES_TAB_ID && (
												<CapabilitiesHome
													advisorActive={advisorActive}
													advisorEnabled={values["advisor.enabled"] === true}
													memoryBackend={
														typeof values["memory.backend"] === "string" ? values["memory.backend"] : ""
													}
													onConfigureAdvisor={() => {
														setTab("model");
														setQuery("advisor");
													}}
													onConfigureTtsr={() => {
														setTab("context");
														setQuery("ttsr");
													}}
													onOpenAgents={() =>
														openWorkspaceFromSettings(() =>
															useUiStore.getState().openAgentHub("definitions"),
														)
													}
													onOpenGoal={() =>
														openWorkspaceFromSettings(() => useUiStore.getState().openModes("goal"))
													}
													onOpenLoop={() =>
														openWorkspaceFromSettings(() => useUiStore.getState().openModes("loop"))
													}
													onOpenMemory={() => {
														setTab("memory");
														setQuery("");
													}}
													onOpenTools={() => {
														setTab("tools");
														setQuery("");
													}}
													onOpenCommandCenter={() => {
														close();
														useUiStore.getState().openCommandPalette();
													}}
													onOpenTarget={openCapabilityTarget}
													onOpenModelRoles={() =>
														openWorkspaceFromSettings(() => useUiStore.getState().openModelRoles())
													}
													ready={loadState === "ready" && sidecarReady}
													ttsrEnabled={values["ttsr.enabled"] === true}
												/>
											)}

											{tab === GUI_TAB_ID && (
												<>
													{/* 1. Appearance & Typography */}
													<Section title={t("settings.gui.group.appearance")}>
														<div className="space-y-3 divide-y divide-(--omp-border-muted)/70">
															<div id="setting-gui-language" className="scroll-mt-4 pb-1">
																<SegmentedField
																	label={t("lang.switch")}
																	onChange={setLang}
																	options={LANGUAGES.map(item => ({
																		value: item.id,
																		label: item.name,
																	}))}
																	value={lang}
																/>
															</div>

															<div id="setting-gui-theme" className="scroll-mt-4 space-y-2.5 pt-3">
																<SegmentedField
																	label={t("settings.gui.themeSection")}
																	onChange={applyThemeModePreference}
																	options={[
																		{ value: "light", label: t("chat.quickView.themeLight") },
																		{ value: "dark", label: t("chat.quickView.themeDark") },
																		{ value: "system", label: t("chat.quickView.themeSystem") },
																	]}
																	value={theme}
																/>
																<div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
																	<Button
																		icon={<Palette size={13} />}
																		onClick={() => {
																			close();
																			useUiStore.getState().openThemePicker();
																		}}
																		size="sm"
																		variant="secondary"
																	>
																		{t("settings.gui.theme")}
																	</Button>
																</div>
																<div id="setting-gui-followAgentTheme" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={followAgentTheme}
																		label={t("settings.gui.followAgentTheme")}
																		description={t("settings.gui.followAgentThemeDesc")}
																		onChange={value =>
																			applyDisplayPreference("followAgentTheme", value)
																		}
																	/>
																</div>
															</div>

															<div className="pt-2">
																<SegmentedField
																	id="setting-gui-chatWidth"
																	label={t("settings.gui.chatWidth")}
																	onChange={applyChatWidth}
																	options={[
																		{
																			value: "standard",
																			label: t("settings.gui.chatWidth.standard"),
																			description: t("settings.gui.chatWidth.standardDesc"),
																		},
																		{
																			value: "wide",
																			label: t("settings.gui.chatWidth.wide"),
																			description: t("settings.gui.chatWidth.wideDesc"),
																		},
																		{
																			value: "full",
																			label: t("settings.gui.chatWidth.full"),
																			description: t("settings.gui.chatWidth.fullDesc"),
																		},
																	]}
																	value={chatWidth}
																/>
															</div>

															<div id="setting-gui-fontSize" className="scroll-mt-4 pt-3">
																<div className="omp-settings-row flex items-center justify-between gap-4">
																	<div className="min-w-0">
																		<div className="text-omp-md font-medium text-(--omp-text)">
																			{t("settings.gui.fontSize")}
																		</div>
																		<p className="mt-0.5 text-omp-xs text-(--omp-muted)">
																			{t("settings.gui.fontSizeDesc")}
																		</p>
																	</div>
																	<div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-(--omp-border-muted) p-0.5">
																		<button
																			type="button"
																			disabled={fontSize <= FONT_SIZE_MIN}
																			aria-label={t("chat.quickView.fontDecrease")}
																			onClick={() => applyFontSizePreference(fontSize - 1)}
																			className="omp-pressable flex h-7 w-7 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
																		>
																			<Minus aria-hidden="true" size={13} />
																		</button>
																		<button
																			type="button"
																			title={t("chat.quickView.fontReset", {
																				size: FONT_SIZE_DEFAULT,
																			})}
																			onClick={() => resetFontSizePreference()}
																			className="omp-pressable min-w-[48px] rounded-md px-2 py-1 text-center font-mono text-omp-sm tabular-nums text-(--omp-text) hover:bg-(--omp-selected-bg)"
																		>
																			{fontSize}px
																		</button>
																		<button
																			type="button"
																			disabled={fontSize >= FONT_SIZE_MAX}
																			aria-label={t("chat.quickView.fontIncrease")}
																			onClick={() => applyFontSizePreference(fontSize + 1)}
																			className="omp-pressable flex h-7 w-7 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
																		>
																			<Plus aria-hidden="true" size={13} />
																		</button>
																	</div>
																</div>
															</div>

															<ComposerSizeRow field="composerRows" />
															<ComposerSizeRow field="composerFontScale" />
															<div id="setting-gui-interfaceFont" className="scroll-mt-4 pt-3">
																<div className="omp-settings-row grid grid-cols-[minmax(0,1fr)_minmax(8rem,40%)] items-center gap-4">
																	<div className="min-w-0">
																		<div className="text-omp-md font-medium text-(--omp-text)">
																			{t("settings.gui.interfaceFont")}
																		</div>
																		<p className="mt-0.5 text-omp-xs text-(--omp-muted)">
																			{t("settings.gui.fontFamilyDesc")}
																		</p>
																	</div>
																	<Input
																		aria-label={t("settings.gui.interfaceFont")}
																		compact
																		data-owns-escape={
																			interfaceFontDraft !== interfaceFont || undefined
																		}
																		maxLength={120}
																		onBlur={event => {
																			if (cancelledInterfaceFontRef.current) {
																				cancelledInterfaceFontRef.current = false;
																				setInterfaceFontDraft(interfaceFont);
																				return;
																			}
																			void saveFontFamilyPreference(
																				"interfaceFont",
																				event.currentTarget.value,
																			);
																		}}
																		onChange={event => setInterfaceFontDraft(event.target.value)}
																		onKeyDown={event => {
																			if (isImeKeyEvent(event)) return;
																			if (event.key === "Enter") event.currentTarget.blur();
																			else if (
																				event.key === "Escape" &&
																				interfaceFontDraft !== interfaceFont
																			) {
																				event.preventDefault();
																				event.stopPropagation();
																				cancelledInterfaceFontRef.current = true;
																				setInterfaceFontDraft(interfaceFont);
																				event.currentTarget.blur();
																			}
																		}}
																		placeholder={t("settings.gui.fontFamilyDefault")}
																		spellCheck={false}
																		value={interfaceFontDraft}
																	/>
																</div>
															</div>

															<div id="setting-gui-codeFont" className="scroll-mt-4 pt-3">
																<div className="omp-settings-row grid grid-cols-[minmax(0,1fr)_minmax(8rem,40%)] items-center gap-4">
																	<div className="min-w-0">
																		<div className="text-omp-md font-medium text-(--omp-text)">
																			{t("settings.gui.codeFont")}
																		</div>
																		<p className="mt-0.5 text-omp-xs text-(--omp-muted)">
																			{t("settings.gui.fontFamilyDesc")}
																		</p>
																	</div>
																	<Input
																		aria-label={t("settings.gui.codeFont")}
																		compact
																		data-owns-escape={codeFontDraft !== codeFont || undefined}
																		maxLength={120}
																		onBlur={event => {
																			if (cancelledCodeFontRef.current) {
																				cancelledCodeFontRef.current = false;
																				setCodeFontDraft(codeFont);
																				return;
																			}
																			void saveFontFamilyPreference(
																				"codeFont",
																				event.currentTarget.value,
																			);
																		}}
																		onChange={event => setCodeFontDraft(event.target.value)}
																		onKeyDown={event => {
																			if (isImeKeyEvent(event)) return;
																			if (event.key === "Enter") event.currentTarget.blur();
																			else if (
																				event.key === "Escape" &&
																				codeFontDraft !== codeFont
																			) {
																				event.preventDefault();
																				event.stopPropagation();
																				cancelledCodeFontRef.current = true;
																				setCodeFontDraft(codeFont);
																				event.currentTarget.blur();
																			}
																		}}
																		placeholder={t("settings.gui.fontFamilyDefault")}
																		spellCheck={false}
																		value={codeFontDraft}
																	/>
																</div>
															</div>

															<div id="setting-gui-readability" className="scroll-mt-4 space-y-2 pt-3">
																<Toggle
																	className="omp-settings-row"
																	checked={compactDensity}
																	label={t("settings.gui.compactDensity")}
																	description={t("settings.gui.compactDensityDesc")}
																	onChange={value => applyDisplayPreference("compactDensity", value)}
																/>
																<Toggle
																	className="omp-settings-row"
																	checked={colorBlindMode}
																	label={t("settings.gui.colorBlindMode")}
																	onChange={value => applyDisplayPreference("colorBlindMode", value)}
																/>
															</div>
														</div>
													</Section>

													{/* 2. Conversation & Code */}
													<Section title={t("settings.gui.group.conversation")}>
														<div className="space-y-3 divide-y divide-(--omp-border-muted)/70">
															<div>
																<SegmentedField
																	id="setting-gui-transcriptDetail"
																	label={t("settings.gui.transcriptDetail")}
																	onChange={applyTranscriptDetail}
																	options={[
																		{
																			value: "compact",
																			label: t("settings.gui.transcript.compact"),
																			description: t("settings.gui.transcript.compactDesc"),
																		},
																		{
																			value: "full",
																			label: t("settings.gui.transcript.full"),
																			description: t("settings.gui.transcript.fullDesc"),
																		},
																	]}
																	value={transcriptDetail}
																/>
															</div>

															<div
																id="setting-gui-thinkingExpanded"
																className="scroll-mt-4 space-y-2 pt-3"
															>
																<Toggle
																	className="omp-settings-row"
																	checked={thinkingExpanded}
																	description={t("settings.gui.thinkingExpandedDesc")}
																	label={t("settings.gui.thinkingExpanded")}
																	onChange={applyThinkingExpanded}
																/>
																<div id="setting-gui-autoCollapseProcess" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={autoCollapseProcess}
																		description={t("settings.gui.autoCollapseProcessDesc")}
																		label={t("settings.gui.autoCollapseProcess")}
																		onChange={applyAutoCollapseProcess}
																	/>
																</div>
																<div id="setting-gui-lineNumbers" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={codeLineNumbers}
																		description={t("codeblock.lineNumbersDesc")}
																		label={t("codeblock.lineNumbers")}
																		onChange={applyCodeLineNumbers}
																	/>
																</div>
																<div id="setting-gui-askInline" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={askInline}
																		description={t("settings.gui.askInlineDesc")}
																		label={t("settings.gui.askInline")}
																		onChange={applyAskInline}
																	/>
																</div>
																<div id="setting-gui-approvalInline" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={approvalInline}
																		description={t("settings.gui.approvalInlineDesc")}
																		label={t("settings.gui.approvalInline")}
																		onChange={applyApprovalInline}
																	/>
																</div>
															</div>

															<div id="setting-gui-display" className="scroll-mt-4 pt-3">
																<div className="mb-1 text-omp-sm font-medium text-(--omp-text)">
																	{t("settings.display.title")}
																</div>
																<p className="mb-3 text-omp-xs text-(--omp-muted)">
																	{t("settings.display.scope")}
																</p>
																<div className="space-y-3">
																	{GUI_DISPLAY_BOOL_FIELDS.map(field => (
																		<DisplayPreferenceRow key={field} field={field} />
																	))}
																</div>
															</div>
														</div>
													</Section>

													{/* 3. Workspace & Navigation */}
													<Section title={t("settings.gui.group.workspace")}>
														<div className="space-y-3 divide-y divide-(--omp-border-muted)/70">
															<div id="setting-gui-tabStrip" className="scroll-mt-4 space-y-2">
																<SegmentedField
																	label={t("settings.gui.tabStrip")}
																	onChange={applyTabWidth}
																	options={[
																		{
																			value: "compact",
																			label: t("settings.gui.tabWidth.compact"),
																			description: t("settings.gui.tabWidth.compactDesc"),
																		},
																		{
																			value: "default",
																			label: t("settings.gui.tabWidth.default"),
																			description: t("settings.gui.tabWidth.defaultDesc"),
																		},
																		{
																			value: "wide",
																			label: t("settings.gui.tabWidth.wide"),
																			description: t("settings.gui.tabWidth.wideDesc"),
																		},
																	]}
																	value={tabWidth}
																/>
																<Toggle
																	className="omp-settings-row"
																	checked={tabRows === "multi"}
																	description={t("settings.gui.tabRowsDesc")}
																	label={t("settings.gui.tabRows")}
																	onChange={applyTabRows}
																/>
																<Toggle
																	className="omp-settings-row"
																	checked={tabProjectName}
																	description={t("settings.gui.tabProjectNameDesc")}
																	label={t("settings.gui.tabProjectName")}
																	onChange={applyTabProjectName}
																/>
																<div id="setting-gui-singleTabMode" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={singleTabMode}
																		description={t("settings.gui.singleTabModeDesc")}
																		label={t("settings.gui.singleTabMode")}
																		onChange={applySingleTabMode}
																	/>
																</div>
															</div>

															<div className="pt-2">
																<SegmentedField
																	id="setting-gui-linkOpenMode"
																	label={t("settings.gui.linkOpenMode")}
																	onChange={applyLinkOpenMode}
																	options={[
																		{
																			value: "panel",
																			label: t("settings.gui.linkOpenMode.panel"),
																			description: t("settings.gui.linkOpenMode.panelDesc"),
																		},
																		{
																			value: "external",
																			label: t("settings.gui.linkOpenMode.external"),
																			description: t("settings.gui.linkOpenMode.externalDesc"),
																		},
																	]}
																	value={linkOpenMode}
																/>
																<SegmentedField
																	id="setting-gui-externalTextFiles"
																	label={t("settings.gui.textFileOpenMode")}
																	value={externalTextFiles ? "external" : "panel"}
																	options={[
																		{ value: "panel", label: t("settings.gui.filePanel") },
																		{ value: "external", label: t("links.openWithDefaultApp") },
																	]}
																	onChange={mode => {
																		const next = mode === "external";
																		void saveGuiPreference("externalTextFiles", next, () =>
																			useUiStore.setState({ externalTextFiles: next }),
																		);
																	}}
																/>
																<div id="setting-gui-chatImagePopup" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={chatImagePopup}
																		label={t("settings.gui.chatImagePopup")}
																		onChange={applyChatImagePopup}
																	/>
																</div>
															</div>

															<div className="pt-2">
																<SegmentedField
																	id="setting-gui-panelDefault"
																	label={t("settings.gui.panelDefault")}
																	onChange={applyPanelTab}
																	options={[
																		{ value: "overview", label: t("panel.tabs.overview") },
																		{ value: "diff", label: t("settings.gui.panel.diff") },
																		{ value: "files", label: t("settings.gui.panel.files") },
																	]}
																	value={
																		panelTab === "diff" || panelTab === "files"
																			? panelTab
																			: "overview"
																	}
																/>
															</div>

															<div className="space-y-2.5 pt-3">
																<div id="setting-gui-collapseLargePastes" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={collapseLargePastes}
																		description={t("settings.gui.collapseLargePastesDesc")}
																		label={t("settings.gui.collapseLargePastes")}
																		onChange={applyCollapseLargePastes}
																	/>
																</div>
																<div
																	id="setting-gui-pasteMenuThreshold"
																	className="omp-settings-row flex scroll-mt-4 items-center justify-between gap-4"
																>
																	<span className="text-omp-md font-medium text-(--omp-text)">
																		{t("settings.display.pasteMenuThreshold")}
																	</span>
																	<div className="w-24 shrink-0">
																		<Input
																			compact
																			aria-label={t("settings.display.pasteMenuThreshold")}
																			data-owns-escape={pasteThresholdDraft !== null || undefined}
																			type="number"
																			min={0}
																			step={1}
																			value={pasteThresholdDraft ?? String(pasteMenuThreshold)}
																			onChange={event => setPasteThresholdDraft(event.target.value)}
																			onKeyDown={event => {
																				if (isImeKeyEvent(event)) return;
																				if (event.key === "Enter") event.currentTarget.blur();
																				else if (
																					event.key === "Escape" &&
																					pasteThresholdDraft !== null
																				) {
																					event.preventDefault();
																					event.stopPropagation();
																					cancelledPasteThresholdRef.current = true;
																					setPasteThresholdDraft(null);
																					event.currentTarget.blur();
																				}
																			}}
																			onBlur={() => {
																				if (cancelledPasteThresholdRef.current) {
																					cancelledPasteThresholdRef.current = false;
																					setPasteThresholdDraft(null);
																					return;
																				}
																				if (pasteThresholdDraft === null) return;
																				const value = Number(pasteThresholdDraft);
																				if (
																					pasteThresholdDraft.trim() === "" ||
																					!Number.isInteger(value) ||
																					value < 0
																				) {
																					toast({
																						variant: "error",
																						message: t("settings.editors.errNumber"),
																					});
																					return;
																				}
																				void setDisplayPreference("pasteMenuThreshold", value).then(
																					ok => {
																						if (ok) setPasteThresholdDraft(null);
																					},
																				);
																			}}
																		/>
																	</div>
																</div>
																<div id="setting-gui-sidebarQuotas" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={sidebarQuotas}
																		description={t("settings.gui.sidebarQuotasDesc")}
																		label={t("settings.gui.sidebarQuotas")}
																		onChange={applySidebarQuotas}
																	/>
																</div>
																<div id="setting-gui-sidebarSessionModel" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={sidebarSessionModel}
																		description={t("settings.gui.sidebarSessionModelDesc")}
																		label={t("settings.gui.sidebarSessionModel")}
																		onChange={applySidebarSessionModel}
																	/>
																</div>
															</div>

															{window.omp?.platform === "darwin" && (
																<div className="pt-3">
																	<ConfigEditorSetting key={reloadToken} />
																</div>
															)}
														</div>
													</Section>

													{/* 4. Notifications & Confirmations */}
													<Section title={t("settings.gui.group.notifications")}>
														<div className="space-y-2.5">
															<div id="setting-gui-notifications" className="scroll-mt-4 space-y-2">
																<Toggle
																	className="omp-settings-row"
																	checked={notifications}
																	description={t("settings.gui.notificationsDesc")}
																	label={t("settings.gui.notifications")}
																	onChange={applyNotifications}
																/>
																<Toggle
																	className="omp-settings-row"
																	checked={notificationsWhenFocused}
																	description={t("settings.gui.notificationsWhenFocusedDesc")}
																	disabled={!notifications}
																	label={t("settings.gui.notificationsWhenFocused")}
																	onChange={applyNotificationsWhenFocused}
																/>
																<div id="setting-gui-notificationBadges" className="scroll-mt-4">
																	<Toggle
																		className="omp-settings-row"
																		checked={notificationBadges}
																		description={t("settings.gui.notificationBadgesDesc")}
																		label={t("settings.gui.notificationBadges")}
																		onChange={applyNotificationBadges}
																	/>
																</div>
															</div>
															<div
																id="setting-gui-confirmSessionDelete"
																className="scroll-mt-4 border-t border-(--omp-border-muted)/70 pt-2.5"
															>
																<Toggle
																	className="omp-settings-row"
																	checked={confirmSessionDelete}
																	description={t("settings.gui.confirmSessionDeleteDesc")}
																	label={t("settings.gui.confirmSessionDelete")}
																	onChange={value =>
																		saveGuiPreference("confirmSessionDelete", value, () =>
																			useUiStore.setState({ confirmSessionDelete: value }),
																		)
																	}
																/>
															</div>
															{window.omp?.platform !== "darwin" && (
																<div
																	id="setting-gui-closeToTray"
																	className="scroll-mt-4 border-t border-(--omp-border-muted)/70 pt-2.5"
																>
																	<Toggle
																		className="omp-settings-row"
																		checked={closeToTray}
																		description={t("settings.gui.closeToTrayDesc")}
																		label={t("settings.gui.closeToTray")}
																		onChange={value =>
																			saveGuiPreference("closeToTray", value, () =>
																				useUiStore.setState({ closeToTray: value }),
																			)
																		}
																	/>
																</div>
															)}
															{gpuStatus && (
																<div
																	id="setting-gui-hardwareAcceleration"
																	className="scroll-mt-4 border-t border-(--omp-border-muted)/70 pt-2.5"
																>
																	<div className="omp-settings-row flex items-start justify-between gap-4 py-1">
																		<div className="min-w-0 flex-1 space-y-1">
																			<div className="flex flex-wrap items-center gap-2">
																				<span className="text-omp-sm font-medium text-(--omp-text)">
																					{t("settings.gui.hardwareAcceleration")}
																				</span>
																				<span
																					className={cx(
																						"inline-flex items-center rounded-full border px-2 py-0.5 text-omp-xs font-medium",
																						gpuStatus.hardwareAcceleration
																							? "border-(--omp-success)/35 text-(--omp-success)"
																							: "border-(--omp-warning)/45 text-(--omp-warning)",
																					)}
																				>
																					{gpuStatus.hardwareAcceleration
																						? t("settings.gui.hardwareAccelerationActive")
																						: t("settings.gui.hardwareAccelerationFallback")}
																				</span>
																			</div>
																			<p className="text-omp-xs leading-relaxed text-(--omp-muted)">
																				{gpuStatus.hardwareAcceleration
																					? t("settings.gui.hardwareAccelerationActiveDesc")
																					: gpuStatus.disabledBy === "switch"
																						? t("settings.gui.hardwareAccelerationSwitchDesc")
																						: gpuStatus.sticky
																							? t(
																									"settings.gui.hardwareAccelerationStickyDesc",
																									{
																										crashes: gpuStatus.crashes,
																									},
																								)
																							: t(
																									"settings.gui.hardwareAccelerationTemporaryDesc",
																								)}
																			</p>
																		</div>
																		{!gpuStatus.hardwareAcceleration &&
																			gpuStatus.disabledBy === "marker" && (
																				<Button
																					className="shrink-0"
																					disabled={gpuReenabling}
																					onClick={() => {
																						if (gpuReenabling) return;
																						setGpuReenabling(true);
																						void window.omp.system
																							.reenableGpu()
																							.catch(cause => {
																								toast({
																									variant: "error",
																									title: t("settings.saveFailed"),
																									message: describeError(cause),
																								});
																							})
																							.finally(() => setGpuReenabling(false));
																					}}
																					size="sm"
																					variant="secondary"
																				>
																					<RotateCw
																						className={cx(
																							"h-3.5 w-3.5",
																							gpuReenabling && "animate-spin",
																						)}
																					/>
																					{t("settings.gui.hardwareAccelerationReenable")}
																				</Button>
																			)}
																	</div>
																</div>
															)}
														</div>
													</Section>

													{/* 5. Settings Backup & Transfer (#104) */}
													<Section title={t("settings.gui.group.transfer")}>
														<SettingsTransferSection
															onImported={(appliedGuiPrefs, restartRequired) => {
																if (typeof appliedGuiPrefs.proxyUrl === "string") {
																	setSavedProxy(appliedGuiPrefs.proxyUrl);
																	setProxyDraft(null);
																}
																if (typeof appliedGuiPrefs.proxyDirect === "boolean") {
																	setProxyDirect(appliedGuiPrefs.proxyDirect);
																}
																if (typeof appliedGuiPrefs.codeLineNumbers === "boolean") {
																	setCodeLineNumbers(appliedGuiPrefs.codeLineNumbers);
																}
																const runtime = focusedSessionRuntime();
																if (restartRequired && runtime?.tabId) {
																	notePendingRestart(runtime.tabId, {
																		path: "settingsTransfer",
																		label: t("settings.transfer.title"),
																	});
																}
																setReloadToken(token => token + 1);
															}}
															onRestartAgent={async () => {
																const runtime = focusedSessionRuntime();
																const sessionFile = useSessionStore.getState().sessionFile;
																await window.omp.sidecar.restart({
																	tabId: runtime?.tabId,
																	sessionPath: sessionFile ?? undefined,
																});
															}}
															rpc={tabRpc}
															schema={schema}
														/>
													</Section>
												</>
											)}
											{tab === ADVANCED_TAB_ID && (
												<>
													<Section id="setting-gui-proxy" title={t("settings.gui.proxy")}>
														<Toggle
															className="omp-settings-row"
															checked={proxyDirect}
															description={t("settings.gui.proxyDirectDesc")}
															disabled={proxySaving}
															label={t("settings.gui.proxyDirect")}
															onChange={applyProxyDirect}
														/>
														<Input
															compact
															data-owns-escape={proxyDraft !== null || undefined}
															disabled={proxySaving || proxyDirect}
															onBlur={() => void commitProxy()}
															onChange={event => setProxyDraft(event.target.value)}
															onKeyDown={event => {
																if (isImeKeyEvent(event)) return;
																if (event.key === "Enter") event.currentTarget.blur();
																else if (event.key === "Escape" && proxyDraft !== null) {
																	event.preventDefault();
																	event.stopPropagation();
																	cancelledProxyRef.current = true;
																	setProxyDraft(null);
																	event.currentTarget.blur();
																}
															}}
															placeholder="http://127.0.0.1:7890"
															spellCheck={false}
															value={proxyDraft ?? savedProxy}
														/>
														{isUnsupportedProxyUrl(proxyDraft ?? savedProxy) ? (
															<p className="mt-1.5 text-omp-sm text-(--omp-error)" role="alert">
																{t("settings.gui.proxyUnsupported")}
															</p>
														) : (
															<p className="mt-1.5 text-omp-sm text-(--omp-muted)">
																{t("settings.gui.proxyDesc")}
															</p>
														)}
													</Section>
													<Section id="setting-gui-launch" title={t("settings.launch.title")}>
														<fieldset className="space-y-3" disabled={launchSaving || launchRestarting}>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.systemPrompt")}
																</span>
																<TextArea
																	compact
																	mono
																	onBlur={() => commitLaunchField("systemPrompt")}
																	onChange={event =>
																		setLaunchDrafts(prev => ({
																			...prev,
																			systemPrompt: event.target.value,
																		}))
																	}
																	placeholder={t("settings.launch.systemPromptPlaceholder")}
																	rows={4}
																	spellCheck={false}
																	value={launchDrafts.systemPrompt ?? launchProfile.systemPrompt ?? ""}
																/>
															</div>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.appendSystemPrompt")}
																</span>
																<TextArea
																	compact
																	mono
																	onBlur={() => commitLaunchField("appendSystemPrompt")}
																	onChange={event =>
																		setLaunchDrafts(prev => ({
																			...prev,
																			appendSystemPrompt: event.target.value,
																		}))
																	}
																	placeholder={t("settings.launch.appendSystemPromptPlaceholder")}
																	rows={4}
																	spellCheck={false}
																	value={
																		launchDrafts.appendSystemPrompt ??
																		launchProfile.appendSystemPrompt ??
																		""
																	}
																/>
															</div>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.addDirs")}
																</span>
																<ArrayChipEditor
																	onCommit={dirs => updateLaunchProfile({ addDirs: dirs })}
																	placeholder={t("settings.launch.addDirsPlaceholder")}
																	splitCommas={false}
																	values={launchProfile.addDirs ?? []}
																/>
																<div className="mt-1.5">
																	<Button
																		onClick={() => void pickLaunchAddDirs()}
																		size="sm"
																		type="button"
																		variant="secondary"
																	>
																		{t("settings.launch.addDirPick")}
																	</Button>
																</div>
																<p className="mt-1.5 text-omp-sm text-(--omp-muted)">
																	{t("settings.launch.addDirsDesc")}
																</p>
															</div>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.tools")}
																</span>
																<ArrayChipEditor
																	onCommit={tools => updateLaunchProfile({ tools })}
																	values={launchProfile.tools ?? []}
																/>
																<p className="mt-1.5 text-omp-sm text-(--omp-muted)">
																	{t("settings.launch.toolsDesc")}
																</p>
															</div>
															<Toggle
																className="omp-settings-row"
																checked={launchProfile.noRules === true}
																description={t("settings.launch.noRulesDesc")}
																label={t("settings.launch.noRules")}
																onChange={value => updateLaunchProfile({ noRules: value })}
															/>
															<Toggle
																className="omp-settings-row"
																checked={launchProfile.noLsp === true}
																description={t("settings.launch.noLspDesc")}
																label={t("settings.launch.noLsp")}
																onChange={value => updateLaunchProfile({ noLsp: value })}
															/>
															<Toggle
																className="omp-settings-row"
																checked={launchProfile.planYolo === true}
																description={t("settings.launch.planYoloDesc")}
																label={t("settings.launch.planYolo")}
																onChange={value => updateLaunchProfile({ planYolo: value })}
															/>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.profile")}
																</span>
																<Input
																	compact
																	onBlur={() => commitLaunchField("profile")}
																	onChange={event =>
																		setLaunchDrafts(prev => ({
																			...prev,
																			profile: event.target.value,
																		}))
																	}
																	onKeyDown={event => {
																		if (isImeKeyEvent(event)) return;
																		if (event.key === "Enter") event.currentTarget.blur();
																	}}
																	placeholder={t("settings.launch.profilePlaceholder")}
																	spellCheck={false}
																	value={launchDrafts.profile ?? launchProfile.profile ?? ""}
																/>
															</div>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.sessionDir")}
																</span>
																<Input
																	compact
																	onBlur={() => commitLaunchField("sessionDir")}
																	onChange={event =>
																		setLaunchDrafts(prev => ({
																			...prev,
																			sessionDir: event.target.value,
																		}))
																	}
																	onKeyDown={event => {
																		if (isImeKeyEvent(event)) return;
																		if (event.key === "Enter") event.currentTarget.blur();
																	}}
																	placeholder={t("settings.launch.sessionDirPlaceholder")}
																	spellCheck={false}
																	value={launchDrafts.sessionDir ?? launchProfile.sessionDir ?? ""}
																/>
															</div>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.config")}
																</span>
																<Input
																	compact
																	onBlur={() => commitLaunchField("config")}
																	onChange={event =>
																		setLaunchDrafts(prev => ({ ...prev, config: event.target.value }))
																	}
																	onKeyDown={event => {
																		if (isImeKeyEvent(event)) return;
																		if (event.key === "Enter") event.currentTarget.blur();
																	}}
																	placeholder={t("settings.launch.configPlaceholder")}
																	spellCheck={false}
																	value={launchDrafts.config ?? launchProfile.config ?? ""}
																/>
															</div>
															<div>
																<span className="mb-1 block text-omp-md font-medium text-(--omp-text)">
																	{t("settings.launch.preview")}
																</span>
																<CodeBlock
																	code={launchPreview}
																	language="bash"
																	showCopy={false}
																	showLineNumbers={false}
																/>
															</div>
															<div className="flex items-center gap-3 rounded-md border border-[var(--omp-warning)]/40 px-3 py-2">
																<span className="min-w-0 flex-1 text-omp-sm text-[var(--omp-warning)]">
																	{t("settings.launch.restartNote")}
																</span>
																<Button
																	disabled={
																		sidecarBusy ||
																		launchRestarting ||
																		launchSaving ||
																		Object.keys(launchDrafts).length > 0
																	}
																	onClick={restartForLaunchProfile}
																	size="sm"
																	type="button"
																	variant="secondary"
																>
																	{launchRestarting
																		? t("settings.launch.restarting")
																		: t("settings.launch.restartNow")}
																</Button>
															</div>
															{sidecarBusy && (
																<p className="text-omp-sm text-(--omp-muted)">
																	{t("settings.launch.busyHint")}
																</p>
															)}
														</fieldset>
													</Section>
												</>
											)}

											{tab === PROVIDERS_TAB_ID && <ProvidersCatalogBody active={open} embedded />}

											{showsSchemaSettings && sidecarReady && loadState === "loading" && (
												<div className="flex items-center justify-center gap-2 py-10">
													<Spinner size="sm" />
													<span className="text-omp-xs text-(--omp-muted)">
														{t("settings.schemaLoading")}
													</span>
												</div>
											)}
											{showsSchemaSettings && sidecarReady && loadState === "error" && (
												<div className="flex flex-col items-center gap-3 py-10">
													<span className="text-omp-xs text-(--omp-error)">
														{loadError ?? t("settings.schemaLoadFailed")}
													</span>
													<span className="text-omp-xs text-(--omp-dim)">
														{t("settings.schemaUnavailable")}
													</span>
													<Button
														onClick={() => {
															setAttempt(current => current + 1);
															setReloadToken(token => token + 1);
														}}
														size="sm"
														type="button"
														variant="secondary"
													>
														{t("common.retry")}
													</Button>
												</div>
											)}
											{tab === "model" && !(loadState === "ready" && sidecarReady && schema) && (
												<DefaultModelSetting />
											)}
											{loadState === "ready" &&
												sidecarReady &&
												schema &&
												schemaTabs?.map(schemaTab => {
													if (schemaTab.id === PROVIDERS_TAB_ID) {
														const hasVisibleProtocolEntries = schema.entries.some(
															entry =>
																entry.tab === schemaTab.id &&
																isSettingVisibleInGui(entry, values, "global"),
														);
														if (!hasVisibleProtocolEntries) return null;
														return (
															<details
																key={schemaTab.id}
																className="mt-6 rounded-xl border border-(--omp-border-muted) px-4 py-3"
															>
																<summary className="cursor-pointer select-none text-omp-md font-semibold text-(--omp-text)">
																	{t("settings.providers.advancedProtocol")}
																</summary>
																<div className="mt-4">
																	<SchemaTabContent
																		entries={schema.entries}
																		groups={schemaTab.groups ?? []}
																		onCommitted={handleCommitted}
																		scope="global"
																		tabId={schemaTab.id}
																		values={values}
																	/>
																</div>
															</details>
														);
													}
													return (
														<Fragment key={schemaTab.id}>
															{general && (
																<h2 className="mt-7 mb-3 text-omp-xl font-semibold">
																	{tabTitle(schemaTab)}
																</h2>
															)}
															{schemaTab.id === "model" && <DefaultModelSetting />}
															<SchemaTabContent
																entries={schema.entries}
																groups={schemaTab.groups ?? []}
																onCommitted={handleCommitted}
																scope="global"
																tabId={schemaTab.id}
																values={values}
															/>
														</Fragment>
													);
												})}
											{loadState === "ready" && sidecarReady && schema && tab === ADVANCED_TAB_ID && (
												<AdvancedTab
													entries={schema.entries}
													onCommitted={handleCommitted}
													scope="global"
													values={values}
												/>
											)}
										</>
									) : searchGroups.size === 0 && guiSearchResults.length === 0 ? (
										<div className="py-10 text-center text-omp-xs text-(--omp-dim)">
											{t("settings.noMatches")}
										</div>
									) : (
										<>
											{guiSearchResults.map(item => (
												<button
													key={item.id}
													type="button"
													className="mb-2 block w-full rounded-lg border border-(--omp-border-muted) p-3 text-left hover:bg-(--omp-selected-bg)"
													onClick={() =>
														locateSetting(
															"tabId" in item ? item.tabId : GUI_TAB_ID,
															`setting-gui-${item.id === "followAgentTheme" ? "theme" : item.id}`,
														)
													}
												>
													<span className="text-omp-md">{t(item.labelKey)}</span>
													<span className="mt-1 block text-omp-xs text-(--omp-dim)">
														{t("tabId" in item ? `settings.tabs.${item.tabId}` : "settings.tabs.gui")} ·{" "}
														{item.id}
													</span>
												</button>
											))}
											{[...searchGroups.entries()].map(([tabId, entries]) => (
												<Section key={tabId} title={tabTitle({ id: tabId, label: tabId })}>
													{entries.map(entry => (
														<button
															key={entry.path}
															type="button"
															className="mb-2 block w-full rounded-lg border border-(--omp-border-muted) p-3 text-left hover:bg-(--omp-selected-bg)"
															onClick={() => locateSetting(tabId, `setting-${entry.path}`)}
														>
															<span className="text-omp-md">
																{settingTranslation(lang, entry.path)?.label ??
																	entry.label ??
																	entry.path}
															</span>
															<span className="mt-1 block text-omp-xs text-(--omp-dim)">
																{entry.path}
															</span>
														</button>
													))}
												</Section>
											))}
										</>
									)}
									{!managementTab && (
										<div className="mt-8 border-t border-(--omp-border-muted) pt-4">
											<span className="text-omp-sm text-(--omp-dim)">{t("settings.applyImmediately")}</span>
										</div>
									)}
								</div>
							</div>
						</div>
					</main>
				</div>
				<ConfirmDialog
					cancelLabel={t("common.cancel")}
					confirmLabel={t("settings.unsavedDraftsDiscard")}
					message={t("settings.unsavedDraftsBody")}
					onCancel={() => setPendingNavAction(null)}
					onConfirm={() => {
						const action = pendingNavAction;
						dirtyPathsRef.current.clear();
						setPendingNavAction(null);
						action?.();
					}}
					open={pendingNavAction !== null}
					title={t("settings.unsavedDraftsTitle")}
				/>
			</div>
		</SettingsDirtyContext.Provider>,
		document.body,
	);
}
