/**
 * IPC channel definitions shared between main, preload, and renderer.
 * Type-safe contract for the contextBridge API.
 */

import type {
	ActivitySourceId,
	BotAgentWait,
	BotApproval,
	BotAsideSnapshot,
	BotAttachment,
	BotAutonomySnapshot,
	BotBootstrapSnapshot,
	BotBrainCommit,
	BotBrainFileEntry,
	BotBriefing,
	BotCancelDelegationResult,
	BotComputer,
	BotConnectorActionInput,
	BotConnectorActionResult,
	BotConnectorSnapshot,
	BotContainerStats,
	BotContextUsageSnapshot,
	BotDeferredApproval,
	BotDeleteFileOptions,
	BotDoctorHealAction,
	BotDoctorHealResult,
	BotDoctorReport,
	BotEvent,
	BotExecutiveSettings,
	BotExternalVaultProviderConfig,
	BotExternalVaultProviderId,
	BotExternalVaultProviderStatus,
	BotFileEntry,
	BotFileWatch,
	BotFileWatchTestResult,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotHumanRequest,
	BotHumanRequestStatus,
	BotLabServiceAction,
	BotLogEntry,
	BotManageExtensionResult,
	BotManageLabServiceOptions,
	BotManageLabServiceResult,
	BotMcpGrantCallLog,
	BotMcpGrantPublic,
	BotMcpServerStatus,
	BotMemoryFilter,
	BotMemoryItem,
	BotMessage,
	BotMessageSearchHit,
	BotMigrationBundle,
	BotMigrationExportOptions,
	BotMigrationImportOptions,
	BotMigrationResult,
	BotOpenDrawer,
	BotOpenLoop,
	BotOpenTarget,
	BotProfile,
	BotRetryDelegationResult,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotSecretMetaInput,
	BotSelfExtensionAction,
	BotSkillItem,
	BotSpeculativeDiffResult,
	BotTerminalEvent,
	BotTerminalOpenOptions,
	BotTerminalOpenResult,
	BotThread,
	BotUsageRunRecord,
	BotVaultEntry,
	BotVaultSecretMeta,
	BotVaultSecretMetaPatch,
	BotWakeAgentWaitResult,
	BotWorkspaceSettings,
	ChannelDeliveryRecord,
	CompanionNodeInfo,
	CreateBotFileWatchInput,
	CreateBotInput,
	CreateBotMcpGrantInput,
	CreateBotMcpGrantResult,
	CreateBotMemoryInput,
	CreateGroupInput,
	CreateRoutineInput,
	LocalDockerStatus,
	LocalModelAuthSeedSnapshot,
	MessagingChannelConfig,
	RemoteDeployProgress,
	RemoteDeployRequest,
	RemoteDeployResult,
	RemoteExposureMode,
	RemoteHostBackend,
	RemotePreflightReport,
	SavedRemoteHost,
	StartGroupSessionInput,
	UpdateBotFileWatchInput,
	UpdateBotInput,
	UpdateBotMcpGrantInput,
	UpdateBotMemoryInput,
	UpdateGroupInput,
	UpdateRoutineInput,
	UpdateSavedRemoteHostPatch,
} from "./bot-protocol";
import type { KeyEventLike } from "./chord";
import type { CompanionBrainConflict } from "./companion-bridge-protocol";
import type { DocumentPreviewResult } from "./document-preview";
import type { Language } from "./languages";
import type { LaunchProfile } from "./launch-profile";
import type { SessionModelOverride } from "./model-restore";
import type { PluginEffects } from "./plugin-effects";
import type { DroppedProxy } from "./proxy";
import type {
	AgentMessage,
	AgentSessionEvent,
	AudioContent,
	AvailableCommand,
	CommandOutputFrame,
	ConfigUpdateFrame,
	DiscoverProviderModelsParams,
	ExtensionErrorFrame,
	ExtensionUIRequest,
	ExtensionUIResponse,
	HostToolCallRequest,
	HostToolResult,
	HostToolUpdate,
	HostUriRequest,
	HostUriResult,
	ImageContent,
	ModelCatalogUpdateFrame,
	PromptResultFrame,
	RpcBtwFrame,
	RpcChatConfig,
	RpcCommand,
	RpcDebugParams,
	RpcDictationFrame,
	RpcLiveFrame,
	RpcMarketplacePluginComponents,
	RpcMcpServerInput,
	RpcMemoryEdit,
	RpcResponse,
	RpcSecurityDispositionStatus,
	RpcSecurityTargetInput,
	RpcSshHostInput,
	RpcTerminalFrame,
	SessionInfoUpdateFrame,
	SidecarStatus,
	SidecarStatusPayload,
	SubagentFrame,
	ThinkingLevel,
	TodoPhase,
} from "./rpc-types";
import type {
	DraftProblem,
	RunProgress,
	SchedulerInsights,
	SchedulerLimits,
	SchedulerOpenTarget,
	SchedulerSnapshot,
	TaskConfig,
	TaskDraft,
	TaskNotice,
	TaskRevision,
	TaskRun,
	TaskSaveResult,
} from "./scheduler-types";
import type {
	SettingsTransferExportRequest,
	SettingsTransferExportResult,
	SettingsTransferImportApplyRequest,
	SettingsTransferMainApplyResult,
	SettingsTransferPreview,
} from "./settings-transfer";

// ============================================================================
// IPC Channels (main → renderer events)
// ============================================================================

export const IPC_EVENTS = {
	/** Global interface language changed in any app window. */
	LANGUAGE_CHANGED: "prefs:language-changed",
	/** The user's saved shortcuts changed in some app window. */
	KEYMAP_CHANGED: "prefs:keymap-changed",
	/** Sidebar preferences changed in any window (atomic cross-window sync, UX-B01). */
	SIDEBAR_PREFS_CHANGED: "prefs:sidebar-changed",
	/** Local model config (models.yml) or credentials changed in main process. */
	MODELS_CONFIG_CHANGED: "models:config-changed",
	/** Batched agent session events (16ms cadence) */
	EVENTS_BATCH: "rpc:events",
	/** Sidecar connection status change */
	SIDECAR_STATUS: "sidecar:status",
	/** Per-tab sidecar status push (every tab of the window, foreground or background) */
	TAB_STATUS: "tab:status",
	/** Extension UI request from agent */
	EXTENSION_UI: "extension-ui:request",
	/** Scheduled tasks (plan/23): the ledger or a task changed. */
	SCHEDULER_SNAPSHOT: "scheduler:snapshot",
	/** A live scheduled run's progress (turns, last tool). */
	SCHEDULER_PROGRESS: "scheduler:progress",
	/** Open the Tasks window at a task or run (notification click). */
	SCHEDULER_OPEN: "scheduler:open",
	/** The notification list of finished runs changed (a new notice, or some read). */
	SCHEDULER_NOTICES: "scheduler:notices",
	/** Host tool call request */
	HOST_TOOL_CALL: "host-tool:call",
	/** Host URI request */
	HOST_URI_REQUEST: "host-uri:request",
	/** Subagent frame */
	SUBAGENT_FRAME: "subagent:frame",
	/** Available commands updated */
	COMMANDS_UPDATE: "commands:update",
	/** Agent config changed (set_setting, slash-command config edits) */
	CONFIG_UPDATE: "config:update",
	/** Deferred result for locally handled extension slash commands */
	PROMPT_RESULT: "prompt:result",
	/** Text emitted by text-mode slash commands */
	COMMAND_OUTPUT: "command:output",
	/** Current session title/id changed */
	SESSION_INFO_UPDATE: "session-info:update",
	/** Extension runtime hook failed */
	EXTENSION_ERROR: "extension:error",
	/** Realtime voice session state/levels/transcript update. */
	LIVE_FRAME: "live:frame",
	/** Dictation state, composer edits, notices, and model download progress. */
	DICTATION_FRAME: "dictation:frame",
	/** /btw side-question streaming delta or lifecycle record update. */
	BTW_FRAME: "btw:frame",
	/** Model/provider discovery completed after a bounded listing response. */
	MODEL_CATALOG_UPDATE: "model-catalog:update",
	/** Session list changed */
	SESSIONS_CHANGED: "sessions:changed",
	/** Learned skills or a project's memory changed on disk (any omp process). */
	MEMORY_CHANGED: "memory:changed",
	/** A file in the custom themes folder changed (IpcCustomThemes). */
	THEMES_CHANGED: "themes:changed",
	/** Log line appended */
	LOG_LINE: "log:line",
	/** Stats data ready */
	STATS_DATA: "stats:data",
	/** Native application menu action */
	MENU_ACTION: "menu:action",
	/** An omp:// link is waiting for the window, which pulls it with DEEP_LINK_CONSUME */
	DEEP_LINK: "deep-link",
	/** Renderer → main fire-and-forget tray-state snapshot */
	TRAY_STATE_PUSH: "tray:state-push",
	/** Renderer → main fire-and-forget run-progress state (dock badge + progress bar) */
	PROGRESS_SET: "progress:set",
	/** Main → renderer: the window entered or left fullscreen (boolean). */
	WINDOW_FULLSCREEN: "window:fullscreen",
	/** Main → renderer: mouse side-button or macOS trackpad swipe back/forward (-1 | 1). */
	APP_NAVIGATE_HISTORY: "app:navigate-history",
	/** Renderer → main: colors for the window controls drawn over the header (CaptionColors). */
	WINDOW_CAPTION_COLORS: "window:caption-colors",
	/** Renderer → main: open the app menu at a point in the window ({ x, y }). */
	WINDOW_APP_MENU: "window:app-menu",
	/** Auto-update status machine push (idle/checking/available/downloading/downloaded/not-available/error) */
	UPDATER_STATUS: "updater:status",
	/** Sidecar terminal frame for any tab of the window, visible or not (IpcTerminalFramePayload). */
	TERMINAL_FRAME: "terminal:frame",
	/** A tab's built-in browser changed: pages, navigation, agent link (IpcBrowserState). */
	BROWSER_STATE: "browser:state",
	/** A key the focused built-in browser page handed to the app (IpcBrowserKeyPayload). */
	BROWSER_KEY: "browser:key",
	/** Local zero-Docker bot runtime live event stream. */
	BOT_EVENT: "bots:event",
	/** Local interactive PTY terminal output/exit/error events (F-29). */
	BOTS_LOCAL_TERMINAL_EVENT: "bots:local-terminal-event",
	/** Open the Bots window at a specific bot or group (notification click). */
	BOT_OPEN_TARGET: "bots:open-target",
	/** Live SSH remote Bot Host deployment progress updates. */
	BOT_DEPLOY_PROGRESS: "bots:deploy-progress",
	/** Main → Screen Ask overlay: a new one-time capture token is ready to claim. */
	SCREEN_ASK_CAPTURE_READY: "screen-ask:capture-ready",
	/** Main → Screen Ask overlay: reset renderer overlay state (e.g. hotkey toggle-off / dismiss). */
	SCREEN_ASK_RESET: "screen-ask:reset",
} as const;

// ============================================================================
// IPC Channels (renderer → main invoke)
// ============================================================================

export const IPC_COMMANDS = {
	WINDOW_IS_FULLSCREEN: "window:is-fullscreen",
	/** Persist a renderer runtime failure in the main-process crash log */
	RUNTIME_ERROR_REPORT: "runtime:error-report",
	/** Absolute path to the main-process crash log */
	RUNTIME_LOG_PATH: "runtime:log-path",
	RUNTIME_LOG_TAIL: "runtime:log-tail",
	LOG_SNAPSHOT: "log:snapshot",
	/** Quit the app through the main-process guard, which confirms while sessions work. */
	APP_QUIT: "app:quit",
	/** Synchronous IPC acknowledging dirty-draft state before a native window close can run. */
	APP_FILE_DRAFTS: "app:file-drafts",
	/** Send an RPC command, get response */
	RPC_COMMAND: "rpc:command",
	/** Send an RPC command to a specific tab's sidecar (IpcRpcCommandForTabPayload). */
	RPC_COMMAND_FOR_TAB: "rpc:command-for-tab",
	/** Respond to extension UI request */
	EXTENSION_UI_RESPOND: "extension-ui:respond",
	SCHEDULER_GET_SNAPSHOT: "scheduler:get-snapshot",
	SCHEDULER_VALIDATE: "scheduler:validate",
	SCHEDULER_CREATE: "scheduler:create",
	SCHEDULER_UPDATE: "scheduler:update",
	SCHEDULER_SET_ENABLED: "scheduler:set-enabled",
	SCHEDULER_ARCHIVE: "scheduler:archive",
	SCHEDULER_DELETE: "scheduler:delete",
	SCHEDULER_RUN_NOW: "scheduler:run-now",
	SCHEDULER_CANCEL_RUN: "scheduler:cancel-run",
	SCHEDULER_REVIEW: "scheduler:review",
	SCHEDULER_SET_PAUSED: "scheduler:set-paused",
	SCHEDULER_SET_LIMITS: "scheduler:set-limits",
	SCHEDULER_INSIGHTS: "scheduler:insights",
	SCHEDULER_GET_RUN: "scheduler:get-run",
	SCHEDULER_TASK_RUNS: "scheduler:task-runs",
	SCHEDULER_REVISIONS: "scheduler:revisions",
	SCHEDULER_GET_NOTICES: "scheduler:get-notices",
	SCHEDULER_MARK_NOTICES_READ: "scheduler:mark-notices-read",
	/** Send host tool result */
	HOST_TOOL_RESULT: "host-tool:result",
	/** Send host tool update */
	HOST_TOOL_UPDATE: "host-tool:update",
	/** Send host URI result */
	HOST_URI_RESULT: "host-uri:result",
	/** Get session list */
	SESSIONS_LIST: "sessions:list",
	/** Delete a session file */
	SESSIONS_DELETE: "sessions:delete",
	/** Rename a saved session without switching the active tab */
	SESSIONS_RENAME: "sessions:rename",
	/** Read-only offline transcript loader for sessions whose workspace directory is missing (UX-B02) */
	SESSIONS_READ_OFFLINE: "sessions:read-offline",
	/** Full-content search over session files; returns matching paths with optional snippets */
	SESSIONS_SEARCH: "sessions:search",
	/** Message-level search over what was said in sessions (user and assistant text only). */
	CONVERSATIONS_SEARCH: "conversations:search",
	/** Fetch stats endpoint */
	STATS_FETCH: "stats:fetch",
	/** Stats dashboard base URL (for /trace deep links into the web UI) */
	STATS_URL: "stats:url",
	/** Run/cancel an isolated bundled `omp bench --json` process. */
	BENCH_RUN: "bench:run",
	BENCH_ABORT: "bench:abort",
	/** Write a finished window recording (webm) to a user-picked path */
	RECORDER_SAVE: "recorder:save",
	/** Open external URL */
	SYSTEM_INFO: "system:info",
	/** Current hardware acceleration / GPU fallback state (#119). */
	SYSTEM_GPU_STATUS: "system:gpu-status",
	/** Clear any GPU fallback marker and restart with hardware acceleration (#119). */
	SYSTEM_GPU_REENABLE: "system:gpu-reenable",
	SYSTEM_OPEN_EXTERNAL: "system:open-external",
	SYSTEM_FETCH_REMOTE_IMAGE: "system:fetch-remote-image",
	/** Open a file path in the system editor (relative resolves against the workspace) */
	SYSTEM_OPEN_PATH: "system:open-path",
	/** Resolve paths named in replies and tool output: absolute form, file or folder, existence */
	SYSTEM_RESOLVE_PATHS: "system:resolve-paths",
	/** Show a file or folder in the system file manager */
	SYSTEM_REVEAL_PATH: "system:reveal-path",
	/** Show save dialog */
	SYSTEM_SAVE_DIALOG: "system:save-dialog",
	/** Show save dialog and write UTF-8 text exclusively to the chosen path */
	SYSTEM_SAVE_TEXT_FILE: "system:save-text-file",
	/** Show save dialog and render static HTML to a PDF file */
	SYSTEM_EXPORT_PDF: "system:export-pdf",
	/** Show open dialog */
	SYSTEM_OPEN_DIALOG: "system:open-dialog",
	/** Probe executable shells available on the host for the sidebar terminal picker (#157) */
	SYSTEM_LIST_TERMINAL_SHELLS: "system:list-terminal-shells",
	/** Read clipboard */
	SYSTEM_CLIPBOARD_READ: "system:clipboard-read",
	/** Show notification */
	SYSTEM_NOTIFY: "system:notify",
	/** Read the custom themes folder (IpcCustomThemes) */
	THEMES_LIST: "themes:list",
	/** Create the custom themes folder if needed and open it in the file manager */
	THEMES_OPEN_FOLDER: "themes:open-folder",
	/** Write a theme made in the theme editor (IpcSaveCustomThemeRequest → IpcSaveCustomThemeResult) */
	THEMES_SAVE: "themes:save",
	/** Move a custom theme file to the trash ({ fileName } → IpcDeleteCustomThemeResult) */
	THEMES_DELETE: "themes:delete",
	/** Get GUI preferences */
	PREFS_GET: "prefs:get",
	/** Set GUI preferences */
	PREFS_SET: "prefs:set",
	/** Atomic read-merge-write patch for sidebar preferences with cross-window broadcast (UX-B01). */
	PREFS_PATCH_SIDEBAR: "prefs:patch-sidebar",
	PREFS_UPDATE_LAUNCH_PROFILE: "prefs:update-launch-profile",
	/** Export portable settings JSON bundle via native Save dialog (#104). */
	SETTINGS_EXPORT: "settings:export",
	/** Pick and validate a settings JSON bundle via native Open dialog (#104). */
	SETTINGS_IMPORT_PICK: "settings:import-pick",
	/** Apply selected categories of a previously previewed settings bundle (#104). */
	SETTINGS_IMPORT_APPLY: "settings:import-apply",
	/** Whether the system-wide show/hide shortcut is registered (→ IpcWindowToggleStatus) */
	PREFS_WINDOW_TOGGLE_STATUS: "prefs:window-toggle-status",
	/** Whether the system-wide Screen Ask shortcut is registered (→ IpcWindowToggleStatus) */
	PREFS_SCREEN_ASK_SHORTCUT_STATUS: "prefs:screen-ask-shortcut-status",
	/** The keyboard layout a window read, by physical key code (renderer → main) */
	PREFS_KEYBOARD_LAYOUT: "prefs:keyboard-layout",
	/** Restart sidecar */
	SIDECAR_RESTART: "sidecar:restart",
	/** Get sidecar status */
	SIDECAR_STATUS_GET: "sidecar:status-get",
	/** Proxies kept from the agent because it can't use them */
	SIDECAR_PROXY_WARNINGS: "sidecar:proxy-warnings",
	/** Choose a project directory and restart the sidecar there */
	SIDECAR_SELECT_PROJECT: "sidecar:select-project",
	SIDECAR_SET_PROJECT: "sidecar:set-project",
	/** Resolve and create the GUI-owned Work-mode workspace. */
	SIDECAR_DEFAULT_WORKSPACE: "sidecar:default-workspace",
	/** List custom models.yml providers */
	MODELS_PROVIDERS_LIST: "models:providers-list",
	/** Upsert a custom provider into models.yml */
	MODELS_PROVIDER_UPSERT: "models:provider-upsert",
	/** Delete a custom provider from models.yml */
	MODELS_PROVIDER_DELETE: "models:provider-delete",
	/** Read/write root fallbackImageCountBudget in models.yml */
	MODELS_IMAGE_BUDGET_GET: "models:image-budget-get",
	MODELS_IMAGE_BUDGET_SET: "models:image-budget-set",
	/** Open the agent's models.yml in the system editor (created when missing; falls back to revealing it in the file manager) */
	MODELS_CONFIG_OPEN: "models:config-open",
	/** Broadcast a coalesced local credentials/models change across all open windows (UX-A03). */
	MODELS_NOTIFY_CREDENTIALS_CHANGED: "models:notify-credentials-changed",
	/** List workspace files as a tree (main-process readdir, no sidecar needed) */
	FS_LIST: "fs:list",
	FS_EXPLORE: "fs:explore",
	FS_OPEN_EDIT: "fs:open-edit",
	FS_SAVE_EDIT: "fs:save-edit",
	FS_CREATE_ENTRY: "fs:create-entry",
	FS_RENAME_ENTRY: "fs:rename-entry",
	FS_DELETE_ENTRY: "fs:delete-entry",
	/** Native Git workspace controls */
	GIT_STATUS: "git:status",
	GIT_STAGE: "git:stage",
	GIT_UNSTAGE: "git:unstage",
	GIT_DISCARD: "git:discard",
	GIT_COMMIT: "git:commit",
	GIT_CHECKOUT: "git:checkout",
	GIT_STASH: "git:stash",
	GIT_SYNC: "git:sync",
	GIT_REVERT_PATCH: "git:revert-patch",
	/** Prompt templates CRUD */
	TEMPLATES_LIST: "templates:list",
	TEMPLATES_SAVE: "templates:save",
	TEMPLATES_DELETE: "templates:delete",
	/** PR comments & review mutations */
	PR_COMMENTS: "pr:comments",
	PR_REVIEW: "pr:review",
	PR_MERGE: "pr:merge",
	/** Workspace file checkpoints */
	CHECKPOINT_CAPTURE: "checkpoint:capture",
	CHECKPOINT_BIND_ENTRY: "checkpoint:bind-entry",
	CHECKPOINT_LIST: "checkpoint:list",
	CHECKPOINT_RESTORE: "checkpoint:restore",
	/** Global floating quick-launcher window */
	QUICK_LAUNCHER_TOGGLE: "quick-launcher:toggle",
	QUICK_LAUNCHER_SUBMIT: "quick-launcher:submit",
	SCREEN_ASK_OPEN: "screen-ask:open",
	SCREEN_ASK_CLAIM_CAPTURE: "screen-ask:claim-capture",
	SCREEN_ASK_CLAIM_PENDING: "screen-ask:claim-pending",
	SCREEN_ASK_DOCK: "screen-ask:dock",
	SCREEN_ASK_DISMISS: "screen-ask:dismiss",
	SCREEN_ASK_OPEN_PRIVACY: "screen-ask:open-privacy",
	SCREEN_ASK_SUBMIT_CODING: "screen-ask:submit-coding",
	SCREEN_ASK_OPEN_BOT: "screen-ask:open-bot",
	/** Read a workspace file with a byte cap */
	FS_READ: "fs:read",
	/** Read the plan-mode document off the RPC bus (with session-local fallback) */
	FS_READ_PLAN: "fs:read-plan",
	/** Read an image file as a data URL for markdown <img> rendering (sniffed mime, size cap) */
	FS_READ_IMAGE: "fs:read-image",
	FS_OPEN_VIDEO: "fs:open-video",
	FS_RELEASE_VIDEO: "fs:release-video",
	FS_OPEN_AUDIO: "fs:open-audio",
	FS_RELEASE_AUDIO: "fs:release-audio",
	FS_DOCUMENT_PREVIEW: "fs:document-preview",
	/** A plugin's logo (its GitHub owner's avatar) as a data URL */
	PLUGIN_LOGO: "plugin-catalog:logo",
	/** Preview what installing a plugin would add, from its GitHub repository */
	PLUGIN_INSPECT: "plugin-catalog:inspect",
	/** Open a session (or a fresh window) in a new parallel window with its own sidecar */
	SESSION_OPEN_NEW_WINDOW: "session:open-new-window",
	/** Fresh window pulls the session it was opened for (one-shot) */
	SESSION_CONSUME_PENDING: "session:consume-pending",
	/** The omp:// links waiting for the calling window, each handed out once */
	DEEP_LINK_CONSUME: "deep-link:consume",
	/** Spawn a tab (own sidecar) bound to the calling window */
	SPAWN_TAB: "tab:spawn",
	/** Close a tab: release its sidecar; last tab leaves the window tab-less */
	CLOSE_TAB: "tab:close",
	/** Move full event forwarding to the window's active tab */
	SET_ACTIVE_TAB: "tab:set-active",
	/** Atomically set the focused tab and the one or two tabs receiving full event streams. */
	SET_TAB_VIEW: "tab:set-view",
	/** Reorder the calling window's tabs (strip order, restored on the next launch). */
	SET_TAB_ORDER: "tab:set-order",
	/** List the calling window's tabs (boot reconciliation) */
	GET_TABS: "tab:get-all",
	/** Look up the tab/window currently attached to a session file (F-OWN double-attach guard) */
	GET_SESSION_OWNER: "tab:get-session-owner",
	/** Round-trip a draft through the user's $VISUAL/$EDITOR (temp file, exit-0 read-back) */
	EDITOR_OPEN_EXTERNAL: "editor:open-external",
	/** Manual update check */
	UPDATER_CHECK: "updater:check",
	/** Download the updater-selected payload or architecture-matched macOS installer */
	UPDATER_DOWNLOAD: "updater:download",
	/** Apply an automatic update or reopen a downloaded manual installer */
	UPDATER_APPLY: "updater:apply",
	/** Current updater status (replay for renderer boot) */
	UPDATER_GET_STATUS: "updater:getStatus",
	/** Current app version (settings → updates row) */
	UPDATER_VERSION: "updater:version",
	/** A tab's built-in browser state (IpcBrowserState). */
	BROWSER_GET_STATE: "browser:get-state",
	/** Open a page the user asked for in a tab's built-in browser. */
	BROWSER_OPEN: "browser:open",
	/** Navigate, go back/forward, reload/stop, inspect, or open externally (IpcBrowserActionPayload). */
	BROWSER_ACTION: "browser:action",
	/** Place (or hide, with null bounds) a tab's active page over the panel's viewport. */
	BROWSER_SET_VIEWPORT: "browser:set-viewport",
	/** Still image of a tab's active page, shown while a dialog covers the live view. */
	BROWSER_CAPTURE: "browser:capture",
	/** The app keymap's chords, so a focused page hands them to the app instead of keeping them. */
	BROWSER_SET_SHORTCUTS: "browser:set-shortcuts",
	/** Read the securely stored remote Bot Host credential. */
	BOT_HOST_CREDENTIAL_GET: "bot-host:credential-get",
	/** Persist the remote Bot Host credential with OS-backed encryption. */
	BOT_HOST_CREDENTIAL_SET: "bot-host:credential-set",
	/** Remove the remote Bot Host credential from secure storage. */
	BOT_HOST_CREDENTIAL_CLEAR: "bot-host:credential-clear",
	/** List saved remote Bot Host servers (without exposing tokens). */
	BOT_HOST_SAVED_LIST: "bot-host:saved-list",
	/** Activate and retrieve credentials for a saved remote Bot Host server. */
	BOT_HOST_SAVED_SELECT: "bot-host:saved-select",
	/** Update metadata (name, SSH profile, backend, version) on a saved remote Bot Host server. */
	BOT_HOST_SAVED_UPDATE: "bot-host:saved-update",
	/** Remove a saved remote Bot Host server from encrypted storage. */
	BOT_HOST_SAVED_REMOVE: "bot-host:saved-remove",
	/** Link local companion bridge to a saved remote host inside Electron main (no token exposure to renderer). */
	BOT_HOST_LINK_COMPANION: "bot-host:link-companion",
	/** Local bot runtime IPC endpoints. */
	BOTS_LOCAL_BOOTSTRAP: "bots:local-bootstrap",
	BOTS_LOCAL_CREATE_BOT: "bots:local-create-bot",
	BOTS_LOCAL_UPDATE_BOT: "bots:local-update-bot",
	BOTS_LOCAL_DELETE_BOT: "bots:local-delete-bot",
	BOTS_LOCAL_STOP_BOT: "bots:local-stop-bot",
	BOTS_LOCAL_START_BOT: "bots:local-start-bot",
	BOTS_LOCAL_CLONE_BOT: "bots:local-clone-bot",
	BOTS_LOCAL_STOP_ALL_BOTS: "bots:local-stop-all-bots",
	BOTS_LOCAL_BULK_RETIRE_BOTS: "bots:local-bulk-retire-bots",
	BOTS_LOCAL_SEND_MESSAGE: "bots:local-send-message",
	BOTS_LOCAL_LOAD_MESSAGES: "bots:local-load-messages",
	BOTS_LOCAL_DELETE_MESSAGE: "bots:local-delete-message",
	BOTS_LOCAL_RESET_SESSION: "bots:local-reset-session",
	BOTS_LOCAL_COMPACT_CONTEXT: "bots:local-compact-context",
	BOTS_LOCAL_ASK_ASIDE: "bots:local-ask-aside",
	BOTS_LOCAL_CANCEL_ASIDE: "bots:local-cancel-aside",
	BOTS_LOCAL_LIST_THREADS: "bots:local-list-threads",
	BOTS_LOCAL_CREATE_BRANCH: "bots:local-create-branch",
	BOTS_LOCAL_UPDATE_THREAD: "bots:local-update-thread",
	BOTS_LOCAL_DELETE_THREAD: "bots:local-delete-thread",
	BOTS_LOCAL_CREATE_ROUTINE: "bots:local-create-routine",
	BOTS_LOCAL_UPDATE_ROUTINE: "bots:local-update-routine",
	BOTS_LOCAL_DELETE_ROUTINE: "bots:local-delete-routine",
	BOTS_LOCAL_TOGGLE_ROUTINE: "bots:local-toggle-routine",
	BOTS_LOCAL_RUN_ROUTINE: "bots:local-run-routine",
	BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL: "bots:local-resolve-routine-proposal",
	BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL: "bots:local-undo-routine-proposal",
	BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS: "bots:local-update-workspace-settings",
	BOTS_LOCAL_CANCEL_RUN: "bots:local-cancel-run",
	BOTS_LOCAL_STEER_RUN: "bots:local-steer-run",
	BOTS_LOCAL_EDIT_QUEUED_RUN: "bots:local-edit-queued-run",
	BOTS_LOCAL_REORDER_QUEUED_RUNS: "bots:local-reorder-queued-runs",
	BOTS_LOCAL_FORK_QUEUED_RUN: "bots:local-fork-queued-run",
	BOTS_LOCAL_RESOLVE_APPROVAL: "bots:local-resolve-approval",
	BOTS_LOCAL_TAKEOVER: "bots:local-takeover",
	BOTS_LOCAL_RELEASE: "bots:local-release",
	BOTS_LOCAL_LIST_FILES: "bots:local-list-files",
	BOTS_LOCAL_READ_FILE: "bots:local-read-file",
	BOTS_LOCAL_READ_FILE_BYTES: "bots:local-read-file-bytes",
	BOTS_LOCAL_WRITE_FILE: "bots:local-write-file",
	BOTS_LOCAL_DELETE_FILE: "bots:local-delete-file",
	BOTS_LOCAL_MKDIR: "bots:local-mkdir",
	BOTS_LOCAL_RENAME_FILE: "bots:local-rename-file",
	BOTS_LOCAL_RUN_TERMINAL: "bots:local-run-terminal",
	BOTS_LOCAL_TERMINAL_OPEN: "bots:local-terminal-open",
	BOTS_LOCAL_TERMINAL_WRITE: "bots:local-terminal-write",
	BOTS_LOCAL_TERMINAL_RESIZE: "bots:local-terminal-resize",
	BOTS_LOCAL_TERMINAL_CLOSE: "bots:local-terminal-close",
	BOTS_LOCAL_CREATE_GROUP: "bots:local-create-group",
	BOTS_LOCAL_UPDATE_GROUP: "bots:local-update-group",
	BOTS_LOCAL_TRANSFER_GROUP_OWNER: "bots:local-transfer-group-owner",
	BOTS_LOCAL_LIST_WAITS: "bots:local-list-waits",
	BOTS_LOCAL_CLOSE_WAIT: "bots:local-close-wait",
	BOTS_LOCAL_WAKE_AGENT_WAIT: "bots:local-wake-agent-wait",
	BOTS_LOCAL_EXTEND_AGENT_WAIT: "bots:local-extend-agent-wait",
	BOTS_LOCAL_MCP_STATUS: "bots:local-mcp-status",
	BOTS_LOCAL_MCP_TOGGLE: "bots:local-mcp-toggle",
	BOTS_LOCAL_MCP_CREATE_GRANT: "bots:local-mcp-create-grant",
	BOTS_LOCAL_MCP_UPDATE_GRANT: "bots:local-mcp-update-grant",
	BOTS_LOCAL_MCP_GRANT_LOGS: "bots:local-mcp-grant-logs",
	BOTS_LOCAL_MCP_REVOKE_GRANT: "bots:local-mcp-revoke-grant",
	BOTS_LOCAL_MCP_DELETE_GRANT: "bots:local-mcp-delete-grant",
	BOTS_LOCAL_DELETE_GROUP: "bots:local-delete-group",
	BOTS_LOCAL_SEND_GROUP_MESSAGE: "bots:local-send-group-message",
	BOTS_LOCAL_LOAD_GROUP_MESSAGES: "bots:local-load-group-messages",
	BOTS_LOCAL_CLEAR_GROUP_MESSAGES: "bots:local-clear-group-messages",
	BOTS_LOCAL_LIST_GROUP_SESSIONS: "bots:local-list-group-sessions",
	BOTS_LOCAL_START_GROUP_SESSION: "bots:local-start-group-session",
	BOTS_LOCAL_PAUSE_GROUP_SESSION: "bots:local-pause-group-session",
	BOTS_LOCAL_RESUME_GROUP_SESSION: "bots:local-resume-group-session",
	BOTS_LOCAL_EXTEND_GROUP_SESSION: "bots:local-extend-group-session",
	BOTS_LOCAL_CANCEL_GROUP_SESSION: "bots:local-cancel-group-session",
	BOTS_LOCAL_ARCHIVE_GROUP: "bots:local-archive-group",
	BOTS_LOCAL_MARK_READ: "bots:local-mark-read",
	BOTS_LOCAL_GET_COMPUTER: "bots:local-get-computer",
	BOTS_LOCAL_GET_STATS: "bots:local-get-stats",
	BOTS_LOCAL_LIST_LOGS: "bots:local-list-logs",
	BOTS_LOCAL_MEMORY_LIST: "bots:local-memory-list",
	BOTS_LOCAL_MEMORY_ADD: "bots:local-memory-add",
	BOTS_LOCAL_MEMORY_UPDATE: "bots:local-memory-update",
	BOTS_LOCAL_MEMORY_DELETE: "bots:local-memory-delete",
	BOTS_LOCAL_WATCHES_LIST: "bots:local-watches-list",
	BOTS_LOCAL_WATCHES_CREATE: "bots:local-watches-create",
	BOTS_LOCAL_WATCHES_UPDATE: "bots:local-watches-update",
	BOTS_LOCAL_WATCHES_TEST: "bots:local-watches-test",
	BOTS_LOCAL_WATCHES_DELETE: "bots:local-watches-delete",
	BOTS_LOCAL_CONNECTORS_SEARCH: "bots:local-connectors-search",
	BOTS_LOCAL_CONNECTOR_ACTION: "bots:local-connector-action",
	BOTS_LOCAL_OAUTH_SUBMIT: "bots:local-oauth-submit",
	BOTS_LOCAL_OAUTH_CANCEL: "bots:local-oauth-cancel",
	BOTS_LOCAL_LIST_SKILLS: "bots:local-list-skills",
	BOTS_LOCAL_ANSWER_VIEW_CARD: "bots:local-answer-view-card",
	BOTS_LOCAL_ANSWER_DELEGATION: "bots:local-answer-delegation",
	BOTS_LOCAL_CANCEL_DELEGATION: "bots:local-cancel-delegation",
	BOTS_LOCAL_RETRY_DELEGATION: "bots:local-retry-delegation",
	BOTS_LOCAL_SEARCH_MESSAGES: "bots:local-search-messages",
	BOTS_LOCAL_EXPORT_MIGRATION: "bots:local-export-migration",
	BOTS_LOCAL_IMPORT_MIGRATION: "bots:local-import-migration",
	BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED: "bots:local-export-model-auth-seed",
	BOTS_LOCAL_REFRESH_MODELS: "bots:local-refresh-models",
	BOTS_LOCAL_LIST_BRIEFINGS: "bots:local-list-briefings",
	BOTS_LOCAL_MARK_BRIEFING_READ: "bots:local-mark-briefing-read",
	BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ: "bots:local-mark-all-briefings-read",
	BOTS_LOCAL_RATE_BRIEFING: "bots:local-rate-briefing",
	BOTS_LOCAL_RECORD_BRIEFING_SIGNAL: "bots-local:record-briefing-signal",
	BOTS_LOCAL_CURATE_BRIEFING: "bots:local-curate-briefing",
	BOTS_LOCAL_GENERATE_BRIEFING_AUDIO: "bots:local-generate-briefing-audio",
	BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH: "bots:local-merge-speculative-branch",
	BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH: "bots:local-discard-speculative-branch",
	BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF: "bots:local-briefing-speculative-diff",
	BOTS_LOCAL_LIST_OPEN_LOOPS: "bots:local-list-open-loops",
	BOTS_LOCAL_CREATE_OPEN_LOOP: "bots:local-create-open-loop",
	BOTS_LOCAL_UPDATE_OPEN_LOOP: "bots:local-update-open-loop",
	BOTS_LOCAL_LIST_DEFERRED_APPROVALS: "bots:local-list-deferred-approvals",
	BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL: "bots:local-resolve-deferred-approval",
	BOTS_LOCAL_LIST_USAGE_RUNS: "bots-local:list-usage-runs",
	BOTS_LOCAL_LIST_HUMAN_REQUESTS: "bots-local:list-human-requests",
	BOTS_LOCAL_FULFILL_HUMAN_REQUEST: "bots-local:fulfill-human-request",
	BOTS_LOCAL_DECLINE_HUMAN_REQUEST: "bots-local:decline-human-request",
	BOTS_LOCAL_LIST_VAULT_SECRETS: "bots-local:list-vault-secrets",
	BOTS_LOCAL_SET_VAULT_SECRET: "bots-local:set-vault-secret",
	BOTS_LOCAL_VAULT_UPDATE_META: "bots:local-vault-update-meta",
	BOTS_LOCAL_DELETE_VAULT_SECRET: "bots-local:delete-vault-secret",
	BOTS_LOCAL_GET_VAULT_PROVIDERS: "bots:local-get-vault-providers",
	BOTS_LOCAL_SET_VAULT_PROVIDER: "bots:local-set-vault-provider",
	BOTS_LOCAL_RUN_DOCTOR: "bots:local-run-doctor",
	BOTS_LOCAL_DOCTOR_HEAL: "bots:local-doctor-heal",
	BOTS_LOCAL_MANAGE_EXTENSION: "bots:local-manage-extension",
	BOTS_LOCAL_MANAGE_LAB_SERVICE: "bots:local-manage-lab-service",
	BOTS_LOCAL_LIST_BRAIN_FILES: "bots:local-list-brain-files",
	BOTS_LOCAL_READ_BRAIN_FILE: "bots:local-read-brain-file",
	BOTS_LOCAL_WRITE_BRAIN_FILE: "bots:local-write-brain-file",
	BOTS_LOCAL_LIST_BRAIN_COMMITS: "bots:local-list-brain-commits",
	BOTS_LOCAL_DIFF_BRAIN_COMMIT: "bots:local-diff-brain-commit",
	BOTS_LOCAL_REVERT_BRAIN_COMMIT: "bots:local-revert-brain-commit",
	BOTS_LOCAL_GET_EXECUTIVE_SETTINGS: "bots:local-get-executive-settings",
	BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS: "bots:local-update-executive-settings",
	BOTS_LOCAL_GET_ACTIVITY_HEALTH: "bots:local-get-activity-health",
	BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT: "bots:local-get-autonomy-snapshot",
	BOTS_LOCAL_QUERY_ACTIVITY_DIGEST: "bots:local-query-activity-digest",
	BOTS_LOCAL_TEST_MESSAGING_CHANNEL: "bots:local-test-messaging-channel",
	BOTS_LOCAL_GET_CHANNEL_STATUSES: "bots:local-get-channel-statuses",
	BOTS_LOCAL_LIST_COMPANION_NODES: "bots-local:list-companion-nodes",
	BOTS_LOCAL_GET_COMPANION_STATUS: "bots:local-get-companion-status",
	BOTS_LOCAL_CONNECT_COMPANION_BRIDGE: "bots:local-connect-companion-bridge",
	BOTS_LOCAL_SYNC_COMPANION_NOW: "bots:local-sync-companion-now",
	BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK: "bots:local-trigger-background-track",
	BOTS_CONSUME_PENDING_OPEN_TARGET: "bots:consume-pending-open-target",
	BOTS_DOCKER_STATUS: "bots:docker-status",
	BOTS_DOCKER_START: "bots:docker-start",
	BOTS_DOCKER_STOP: "bots:docker-stop",
	BOTS_REMOTE_PREFLIGHT: "bots:remote-preflight",
	BOTS_REMOTE_DEPLOY: "bots:remote-deploy",
	BOTS_REMOTE_DEPLOY_CANCEL: "bots:remote-deploy-cancel",
} as const;

export type RuntimeErrorSource =
	| "react-render"
	| "react-uncaught"
	| "react-recoverable"
	| "window-error"
	| "unhandled-rejection"
	| "renderer-console"
	| "renderer-load"
	| "preload"
	| "renderer-process"
	| "renderer-unresponsive"
	| "application-resources"
	| "child-process"
	| "gpu-fallback"
	| "sidecar-restart"
	| "scheduler"
	| "conversation-index"
	| "memory-watcher"
	| "local-bots"
	| "main-process"
	| "main-uncaught"
	| "main-unhandled-rejection"
	| "unknown";

/** Bounded, serializable renderer/main failure payload written as JSONL. */
export interface RuntimeErrorReport {
	source: RuntimeErrorSource;
	message: string;
	stack?: string;
	componentStack?: string;
	url?: string;
	line?: number;
	column?: number;
	details?: Record<string, string | number | boolean | null>;
}

// Update status machine (electron-updater/manual macOS installer → renderer)
// ============================================================================

export type UpdateInstallMode = "automatic" | "manual";

export type UpdateErrorCode =
	| "no-result"
	| "download-failed"
	| "hash-mismatch"
	| "installer-missing"
	| "open-installer-failed"
	| "unsupported-architecture";

export type UpdateStatus =
	| { state: "idle" }
	| { state: "checking" }
	| { state: "available"; version: string; notes?: string; mode: UpdateInstallMode }
	| {
			state: "downloading";
			version: string;
			mode: UpdateInstallMode;
			percent: number;
			bytesPerSecond: number;
			transferred: number;
			total: number;
	  }
	| { state: "downloaded"; version: string; mode: UpdateInstallMode }
	| { state: "not-available"; version: string }
	| { state: "error"; message: string; code?: UpdateErrorCode; showInBanner?: boolean };

export type MenuAction =
	/** Edit → Find / Find Next / Find Previous with no browser page focused: the window picks what to search. */
	| "find"
	| "find-next"
	| "find-previous"
	| "new-session"
	| "new-tab"
	| "new-chat-tab"
	| "reveal-tab"
	| "close-tab"
	| "open-project"
	| "toggle-sidebar"
	| "toggle-panel"
	| "cycle-chat-width"
	| "font-size-increase"
	| "font-size-decrease"
	| "font-size-reset"
	| "open-settings"
	| "open-usage"
	| "open-command-center"
	| "open-context-report"
	| "open-jobs"
	| "open-stats"
	| "open-feedback"
	| "open-hotkeys"
	| "open-session-info"
	| "open-share-session"
	| "open-import"
	| "open-branch-picker"
	| "open-session-tree"
	| "open-capabilities"
	| "open-model-picker"
	| "open-git"
	| "restart-sidecar"
	| "open-workspace-dirs"
	| "open-agent-hub"
	| "open-memory"
	| "open-modes"
	| "open-providers"
	| "open-model-roles"
	| "open-extensions"
	| "open-inventory"
	| "open-pr-center"
	| "open-scheduled-tasks"
	| "open-debug"
	| "export-html"
	| "handoff"
	| "toggle-fast"
	| "cycle-thinking"
	| "set-approval"
	| "toggle-language"
	| "switch-project"
	| "quick-prompt";

/** Action forwarded to the renderer for an omp:// deep link. */
export type DeepLinkPayload =
	{ action: "new-session" } | { action: "switch-session"; sessionId: string; messageId?: string };

/** Optional payload carried alongside a MenuAction (approval mode / project cwd). */
export interface MenuActionPayload {
	tabId?: string;
	folderId?: string;
	sessionPath?: string;
	messageId?: string;
	approvalMode?: "always-ask" | "always-ask-cached" | "write" | "yolo";
	cwd?: string;
	prompt?: string;
	autoSend?: boolean;
	images?: ImageContent[];
}

export interface ScreenAskCapturePayload {
	token: string;
	dataUrl: string | null;
	displayWidth: number;
	displayHeight: number;
	scaleFactor: number;
	permissionDenied: boolean;
	createdAt: number;
}

/** Payload broadcast when local models.yml or provider credentials change. */
export interface ModelsConfigChangedPayload {
	reason: "models-config" | "provider-deleted" | "credentials";
	removedProviders?: string[];
	removedCredentialProviders?: string[];
	at: number;
}

export interface IpcNotifyModelsChangedPayload {
	reason?: ModelsConfigChangedPayload["reason"];
	removedProviders?: string[];
	removedCredentialProviders?: string[];
}

export type SidecarErrorCode = "missing_workspace";

export interface IpcSidebarPrefsBlob {
	registeredWorkspaces: string[];
	pinnedGroups: string[];
	pinnedSessions: string[];
	pinnedNavIds: string[] | null;
	archivedSessions: string[];
	groupAliases: Record<string, string>;
	sessionTags: Record<string, string[]>;
	workspaceLastUsed: Record<string, number>;
	workspaceSort: "recent" | "name";
}

export type IpcSidebarPrefsPatch =
	| { op: "addWorkspace"; cwd: string }
	| { op: "removeWorkspace"; cwd: string }
	| { op: "toggleGroupPin"; cwd: string }
	| { op: "toggleSessionPin"; path: string }
	| { op: "toggleSessionTag"; path: string; tag: string }
	| { op: "setSessionTags"; path: string; tags: string[] }
	| { op: "setSessionsArchived"; paths: string[]; archived: boolean }
	| { op: "forgetSessions"; paths: string[] }
	| { op: "inheritSessions"; heirs: Record<string, string> }
	| { op: "setGroupAlias"; cwd: string; alias: string | null }
	| { op: "setWorkspaceSort"; sort: "recent" | "name" }
	| { op: "setPinnedNavIds"; ids: string[] | null }
	| { op: "touchWorkspace"; cwd: string; timestamp?: number };

export interface IpcOfflineSessionMessage {
	id: string;
	role: "user" | "assistant" | "system";
	text: string;
	timestamp?: number;
}

export interface IpcOfflineSessionReadResult {
	ok: boolean;
	sessionPath: string;
	sessionId?: string;
	title?: string | null;
	cwd?: string;
	messages: IpcOfflineSessionMessage[];
	truncated?: boolean;
	error?: string;
}

/** Run-progress state pushed by the renderer (terminal.showProgress): dock badge + window progress bar. */
export type RunProgressState = "working" | "waiting" | "idle";

export type IpcBenchmarkProfile = "mix" | "chat" | "prefill" | "generation";

export interface IpcBenchmarkRunOptions {
	models: string[];
	profile: IpcBenchmarkProfile;
	runs: number;
	parallel: number;
	maxTokens?: number;
}

export interface IpcBenchmarkMetricStats {
	mean: number;
	min: number;
	p50: number;
	p95: number;
	max: number;
}

export interface IpcBenchmarkStats {
	ttftMs: IpcBenchmarkMetricStats;
	durationMs: IpcBenchmarkMetricStats;
	tokensPerSecond: IpcBenchmarkMetricStats;
	generationTps: IpcBenchmarkMetricStats;
	prefillTps: IpcBenchmarkMetricStats;
	inputTokens: number;
	outputTokens: number;
	cost: number;
}

export interface IpcBenchmarkModelReport {
	selector: string;
	model: string;
	stats: IpcBenchmarkStats | null;
	byChallenge: Partial<Record<Exclude<IpcBenchmarkProfile, "mix">, IpcBenchmarkStats>>;
	results: Array<{ ok: boolean; error?: string }>;
}

export interface IpcBenchmarkSummary {
	runs: number;
	profile?: IpcBenchmarkProfile;
	models: IpcBenchmarkModelReport[];
	failures: number;
}

export type IpcBenchmarkRunResult =
	| { success: true; summary: IpcBenchmarkSummary; exitCode: number | null; stderr?: string }
	| { success: false; error: string; stderr?: string };

/** Compact snapshot the renderer pushes to main to build the tray menu. */
/** One provider limit in a tray quota row. */
export interface TrayQuotaLimit {
	label: string;
	/** Used fraction, clamped to 0..1. */
	fraction: number;
	exhausted: boolean;
	resetsAt?: number;
}

/** The limits of one provider account that share a time window. */
export interface TrayQuotaWindow {
	/** Short window name: "5h", "7d", "wk", "mo". */
	window: string;
	/** The fullest limit's used fraction, 0..1. */
	fraction: number;
	exhausted: boolean;
	/** The window's limits, fullest first. */
	limits: TrayQuotaLimit[];
}

/** A provider account's quota row, in the tray menu and the sidebar strip. */
export interface TrayQuota {
	/** The catalog name without its plan note. */
	name: string;
	/** The account, only when the provider is signed in with several. */
	account?: string;
	/** Shortest window first. */
	windows: TrayQuotaWindow[];
}

export interface TrayState {
	status: "idle" | "streaming" | "waiting" | "error";
	language: Language;
	cwd: string | null;
	projectName: string;
	modelId: string | null;
	thinkingLevel: string;
	fastMode: boolean;
	approvalMode: "always-ask" | "always-ask-cached" | "write" | "yolo";
	contextPercent: number | null;
	contextTokens: number | null;
	workspaces: { cwd: string; name: string; current: boolean }[];
	/** Provider quotas; empty until a provider reports a windowed quota. */
	quotas: TrayQuota[];
	/** When the quotas were read, in epoch ms; 0 before the first reading. */
	quotasAt: number;
}

// ============================================================================
// IPC Payload Types
// ============================================================================

export interface IpcRpcDispatchOptions {
	/** Optional canonical credential-store key (`provider.storeCredentialsAs`) for cross-window sync (UX-A03). */
	credentialTarget?: string;
	/** Optional explicit credential provider IDs removed by this call (UX-A03). */
	removedCredentialProviders?: string[];
	/** When true, suppresses per-call MODELS_CONFIG_CHANGED broadcast so multi-account logouts can emit one coalesced event. */
	suppressBroadcast?: boolean;
}

export interface IpcRpcCommandPayload extends IpcRpcDispatchOptions {
	command: RpcCommand;
	/** Per-call timeout override (ms) for slow commands (voice STT/TTS model load). */
	timeoutMs?: number;
}

/**
 * RPC addressed at a SPECIFIC tab's sidecar (default RPC_COMMAND resolves the
 * window's ACTIVE tab). Needed by flows that act on a background tab — the
 * worktree close prompt queries/removes on the tab being closed without
 * yanking the user onto it (plan/20).
 */
export interface IpcRpcCommandForTabPayload extends IpcRpcDispatchOptions {
	tabId: string;
	command: RpcCommand;
	timeoutMs?: number;
}

export interface IpcEventsBatchPayload {
	events: AgentSessionEvent[];
}

/** The sidecar's `status` event forwarded verbatim (the pool re-stamps `cwd`). */
export interface IpcSidecarStatusPayload extends SidecarStatusPayload {
	errorCode?: SidecarErrorCode | null;
}

export interface IpcExtensionUiPayload {
	tabId: string;
	request: ExtensionUIRequest;
}

export interface IpcExtensionUiRespondPayload {
	response: ExtensionUIResponse;
}

export interface IpcHostToolCallPayload {
	request: HostToolCallRequest;
}

export interface IpcHostToolResultPayload {
	result: HostToolResult;
}

export interface IpcHostToolUpdatePayload {
	update: HostToolUpdate;
}

export interface IpcHostUriRequestPayload {
	request: HostUriRequest;
}

export interface IpcHostUriResultPayload {
	result: HostUriResult;
}

export interface IpcSubagentFramePayload {
	frame: SubagentFrame;
}

export interface IpcCommandsUpdatePayload {
	commands: AvailableCommand[];
}

/** API protocols accepted by the agent's models.yml (mirror of ApiSchema in
 *  coding-agent/src/config/models-config-schema-bundle.ts — keep in sync). */
import { CUSTOM_PROVIDER_APIS } from "./provider-contract.generated";

export { CUSTOM_PROVIDER_APIS };

export type CustomProviderApi = (typeof CUSTOM_PROVIDER_APIS)[number];

/** Reasoning/thinking effort levels accepted by models.yml (EffortSchema). */
export const CUSTOM_MODEL_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;

export type CustomModelEffort = (typeof CUSTOM_MODEL_EFFORTS)[number];

export type CustomModelThinkingMode =
	"effort" | "budget" | "google-level" | "anthropic-adaptive" | "anthropic-budget-effort";

/** Thinking configuration of a model (ModelThinkingSchema, canonical efforts form). */
export interface CustomProviderModelThinking {
	mode: CustomModelThinkingMode;
	efforts: CustomModelEffort[];
	defaultLevel?: CustomModelEffort;
	supportsDisplay?: boolean;
}

/** Per-model pricing in USD per million tokens (all four required when cost is set). */
export interface CustomProviderModelCost {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export type CustomProviderDiscoveryType =
	"openrouter" | "ollama" | "llama.cpp" | "lm-studio" | "openai-models-list" | "proxy" | "litellm";

export interface CustomProviderDiscovery {
	type: CustomProviderDiscoveryType;
	timeoutMs?: number;
}

export const CUSTOM_MODEL_INPUT_MODALITIES = ["text", "image", "audio", "video"] as const;
export type CustomModelInputModality = (typeof CUSTOM_MODEL_INPUT_MODALITIES)[number];

export interface CustomProviderModelInput {
	kind?: string;
	id: string;
	name?: string;
	/** Per-model protocol override (falls back to the provider's api). */
	api?: string;
	/** Per-model endpoint override. */
	baseUrl?: string;
	reasoning?: boolean;
	/** Structured thinking config; required `efforts` when present. */
	thinking?: CustomProviderModelThinking;
	/** Input modalities the model accepts. */
	input?: CustomModelInputModality[];
	supportsTools?: boolean;
	cost?: CustomProviderModelCost;
	premiumMultiplier?: number;
	contextWindow?: number;
	maxTokens?: number;
	omitMaxOutputTokens?: boolean;
	/** compat.supportsNoneToolChoice — whether this anthropic-messages endpoint accepts `tool_choice: { type: "none" }`. */
	supportsNoneToolChoice?: boolean;
	headers?: Record<string, string>;
}

export interface CustomProviderInput {
	id: string;
	api: CustomProviderApi;
	/** Optional serving engine / gateway endpoint type (`vllm`, `sglang`, `ollama`, `openrouter`, …). */
	type?: string;
	baseUrl: string;
	apiKey?: string;
	/** Erase the stored key. Blank `apiKey` alone cannot mean "delete": the field
	 * is masked, so an untouched edit submits empty and must keep the secret. */
	clearApiKey?: boolean;
	clearDiscovery?: boolean;
	auth?: "apiKey" | "none" | "oauth";
	/** Send the key in an Authorization header instead of the provider default. */
	authHeader?: boolean;
	headers?: Record<string, string>;
	discovery?: CustomProviderDiscovery;
	disableStrictTools?: boolean;
	/** Route every model through the auth-gateway's /v1/pi/stream endpoint. */
	transport?: "pi-native";
	/** compat.extraBody — extra request-body parameters merged into every call. */
	extraBody?: Record<string, unknown>;
	models: CustomProviderModelInput[];
}

/** A provider entry as shown in the GUI (apiKey masked, never the real value). */
export interface CustomProviderView {
	id: string;
	api: string;
	/** Serving engine / gateway endpoint type when explicitly configured in models.yml. */
	type?: string;
	baseUrl: string;
	hasApiKey: boolean;
	apiKeyPreview?: string;
	auth?: "apiKey" | "none" | "oauth";
	authHeader?: boolean;
	headers?: Record<string, string>;
	discovery?: CustomProviderDiscovery;
	hasUnrecognizedDiscovery?: boolean;
	disableStrictTools?: boolean;
	transport?: "pi-native";
	extraBody?: Record<string, unknown>;
	models: CustomProviderModelInput[];
	builtin: boolean;
}

export interface IpcSessionsListPayload {
	scope: "local" | "global";
}

export interface IpcSessionsDeletePayload {
	sessionPath: string;
}

export interface IpcSessionsRenamePayload {
	sessionPath: string;
	name: string;
}

export interface IpcSessionsSearchPayload {
	query: string;
	scope: "local" | "global";
}

export interface IpcStatsFetchPayload {
	path: string;
	params?: Record<string, string>;
}

export interface IpcStatsUrlResult {
	url: string | null;
	/** Server is restarting; the caller may retry shortly. */
	unavailable?: boolean;
}

export type { BotOpenDrawer, BotOpenTarget };

export interface IpcNotifyPayload {
	title: string;
	body?: string;
	/** Optional cross-window dedupe key (suppresses duplicate OS notifications across windows). */
	dedupeKey?: string;
	/** Optional Bots target to focus when the user clicks the OS notification. */
	route?: BotOpenTarget;
}

export interface IpcPrefsGetPayload {
	key?: string;
}

export interface IpcPrefsSetPayload {
	key: string;
	value: unknown;
}

/** The system-wide show/hide shortcut as the main process applied it. */
export interface IpcWindowToggleStatus {
	/** Electron accelerator in use; absent when the user turned the shortcut off. */
	accelerator?: string;
	/** False when another app already holds the accelerator. */
	registered: boolean;
}

export interface IpcUpdateLaunchProfilePayload {
	cwd: string;
	patch: Partial<LaunchProfile>;
}

// ============================================================================
// Workspace Filesystem Types
// ============================================================================

export interface IpcFsListPayload {
	/** Visible tab whose workspace roots this operation. */
	tabId?: string;
	/** Directory to walk, relative to the workspace root; defaults to the root. */
	path?: string;
	/** Max directory depth to descend into (root level = 0). */
	maxDepth?: number;
	/** Max number of files to include before truncating. */
	maxEntries?: number;
}

export interface FsTreeEntry {
	name: string;
	/** Workspace-relative path using POSIX separators. */
	path: string;
	kind: "file" | "dir";
	/** Internal symlink; global search does not recurse through directory links. */
	symlink?: boolean;
	/** Directories only; omitted or empty beyond the depth cap. */
	children?: FsTreeEntry[];
}

export interface IpcFsListResult {
	ok: boolean;
	entries: FsTreeEntry[];
	/** True when the file cap stopped the walk early. */
	truncated: boolean;
	error?: string;
}

export interface IpcFsExplorePayload {
	tabId?: string;
	path?: string;
	showIgnored?: boolean;
	/** Present for project-wide search. An empty query cancels the current search. */
	query?: string;
}

export interface IpcFsEditPayload {
	tabId?: string;
	path: string;
}

export interface IpcFsSaveEditPayload extends IpcFsEditPayload {
	revision: string;
	content: string;
}

export type FileEditFailure = "outside" | "readOnly" | "notText" | "tooLarge" | "changed" | "io";
export type IpcFsEditResult =
	{ ok: true; content: string; revision: string } | { ok: false; reason: FileEditFailure; detail?: string };

export interface IpcFsReadPayload {
	/** Visible tab whose workspace resolves relative paths. */
	tabId?: string;
	/** Workspace-relative path, or an absolute/~/ path selected for local preview. */
	path: string;
	/** Max bytes to read; hard-capped in main. */
	maxBytes?: number;
}

export interface IpcFsReadResult {
	ok: boolean;
	content: string;
	/** File exceeded maxBytes; content is a prefix. */
	truncated: boolean;
	/** NUL byte found in the read region; content is empty. */
	binary: boolean;
	/** Total file size in bytes. */
	size: number;
	error?: string;
}

export interface TerminalShellOption {
	/** Absolute path to the shell executable. */
	path: string;
	/** Friendly display label (e.g. "PowerShell 7", "Git Bash", "zsh"). */
	label: string;
	/** Platform classification for icons/ordering. */
	kind: "pwsh" | "powershell" | "cmd" | "git-bash" | "posix" | "custom";
}

export interface IpcOpenPathResult {
	ok: boolean;
	/** The absolute path that was opened/revealed, when successful. */
	resolvedPath?: string;
	error?: string;
}

/** A path that exists on disk, as `system:resolve-paths` reports it. */
export interface IpcResolvedPath {
	absolutePath: string;
	kind: "file" | "directory";
	/** The path relative to the tab's workspace, when it lies inside it. */
	relativePath?: string;
}

export interface IpcFsReadPlanPayload {
	/** Visible tab whose workspace is an allowed root. */
	tabId?: string;
	/** Absolute path of the configured plan file. */
	fsPath: string;
	/** Session-local artifacts root for the newest-`*plan.md` fallback (plan under `local://`); null disables the fallback. */
	localRoot: string | null;
}

export interface IpcFsReadImagePayload {
	/** Visible tab whose workspace resolves relative paths. */
	tabId?: string;
	/**
	 * Image path from a markdown `![alt](src)` in model output, or a file opened
	 * in the Files panel. Relative paths resolve against the session workspace;
	 * absolute paths (and `~`) are read as-is — the bytes only ever reach a local
	 * <img>, so there is no exfil channel, but the file must sniff as a real
	 * image type.
	 */
	path: string;
}

export interface IpcFsReadImageResult {
	ok: boolean;
	/** `data:<mime>;base64,…` ready for <img src>. */
	dataUrl: string | null;
	mime: string | null;
	/** Total file size in bytes. */
	size: number;
	/** A real image, refused only for its size. */
	tooLarge?: boolean;
	error?: string;
}

export interface IpcFsOpenVideoResult {
	url: string | null;
	error?: string;
}

export interface IpcFsOpenAudioResult {
	url: string | null;
	error?: string;
}

export interface IpcPluginInspectPayload {
	owner: string;
	repo: string;
	ref?: string;
	/** Plugin folder inside the repository; empty or absent for the repository root. */
	path?: string;
	/** What the catalog entry declares itself; wins over the plugin's own manifest. */
	components?: RpcMarketplacePluginComponents;
}

export type IpcPluginInspection =
	| {
			status: "ok";
			effects: PluginEffects;
			/** Start of the plugin's README, as Markdown. */
			readme?: string;
			/** Part of the plugin couldn't be read, so this may not be everything it adds. */
			partial: boolean;
	  }
	| { status: "rate-limited" | "not-found" | "unavailable" };

export interface IpcFsReadPlanResult {
	ok: boolean;
	/** The file actually read (fsPath or the fallback pick); null when no plan file exists. */
	path: string | null;
	/** File content ("" for an empty file); null when no plan file exists. */
	content: string | null;
	error?: string;
}

// ============================================================================
// Session Index Types
// ============================================================================

/**
 * Open a session (or a fresh project window) in a new parallel window.
 * `sessionPath` opens that specific session; `cwd` chooses the project for a
 * fresh window. Both optional — omit both for a fresh window in the caller's cwd.
 */
export interface IpcSessionOpenNewWindowPayload {
	sessionPath?: string;
	folderId?: string;
	cwd?: string;
	messageId?: string;
}

// ============================================================================
// Session Tab Types (in-window parallel sessions, one sidecar per tab)
// ============================================================================

/**
 * Tab chip status: the sidecar's connection status plus a main-synthesized
 * "running" (connection ready + agent run in flight, from the event stream).
 */
export type TabStatus = SidecarStatus | "running";

/** Session kind: "agent" (tools enabled) or "chat" (tool-free conversation). */
export type SessionKind = "agent" | "chat";

/** One message that matched a conversation search. */
export interface ConversationHit {
	/** The session entry id, used to open the transcript at this message. */
	entryId: string;
	role: "user" | "assistant";
	/** One line around the match; matches are wrapped in \u0001…\u0002. */
	snippet: string;
	/** ms since epoch; 0 when unknown. */
	timestamp: number;
}

/** A session with matching messages, newest activity first. */
export interface ConversationSearchResult {
	path: string;
	sessionId: string;
	cwd: string;
	title: string | null;
	kind?: "chat";
	/** File modification time, ms since epoch. */
	modified: number;
	hits: ConversationHit[];
	/** Further matching messages not shown. */
	more: number;
}

/** Sort order for conversation search results. */
export type ConversationSearchSort = "newest" | "oldest";

/** Optional modifiers for conversation search queries. */
export interface ConversationSearchQueryOptions {
	/** Match case exactly when true; case-insensitive by default. */
	caseSensitive?: boolean;
	/** Treat the query as a regular expression when true. */
	regex?: boolean;
	/** Order sessions by newest (default) or oldest matching message. */
	sort?: ConversationSearchSort;
}

export interface ConversationSearchResponse {
	results: ConversationSearchResult[];
	/** Sessions in the index. */
	indexed: number;
	/** Present while sessions are still being read into the index. */
	indexing: { done: number; total: number } | null;
	/** The index could not be opened; search is off for this run. */
	unavailable?: boolean;
	/** Present when regex mode is active and the pattern is invalid. */
	regexError?: string;
	/** True when a regex or case-sensitive scan hit the time budget and stopped early. */
	truncated?: boolean;
}

export interface IpcConversationSearchPayload extends ConversationSearchQueryOptions {
	query: string;
	/** Limit to one project; omitted or null searches every project. */
	cwd?: string | null;
}

/** One session matched by full-content search in the Session Picker. */
export interface SessionContentMatch {
	path: string;
	/** Optional one-line snippet around the match; matches are wrapped in \u0001…\u0002. */
	snippet?: string;
}

/**
 * A tab's git-worktree binding (tab × worktree, plan/20). Immutable, set at
 * spawn like `kind`; main-held so it survives renderer reloads. `name` is the
 * user-facing slug (chip label for untitled tabs), `branch` the created
 * omp/gui/<name> ref, `baseCwd` the repo checkout the worktree forked from.
 */
export interface IpcTabWorktree {
	name: string;
	branch: string;
	baseCwd: string;
}

/** One tab of a window: its sidecar's cwd, last status, and cached session meta. */
export interface IpcTabInfo {
	/** Opaque snowflake id minted by main at acquire. */
	tabId: string;
	folderTabId?: string;
	windowFolderId?: string;
	cwd: string;
	status: TabStatus;
	/** Present on GET_TABS for the tab main currently routes as active. */
	active?: boolean;
	/** Present on GET_TABS for the one or two tabs whose full stream is visible. */
	visible?: boolean;
	/** This tab's split pair: its pane (0 = left/top) and its partner. */
	group?: { axis: "columns" | "rows"; index: 0 | 1; ratio: number; partnerTabId: string };
	/** True while automatic transcript compaction is mutating this session. */
	compacting?: boolean;
	/** In-place handoff that can coexist with a live response. */
	backgroundCompacting?: boolean;
	/** Immutable session kind, fixed when the tab's sidecar was spawned. */
	kind: SessionKind;
	/** Disposable untargeted startup tab. Cleared permanently when its first run starts. */
	placeholder?: boolean;
	/** Present when the tab was spawned bound to a git worktree. */
	worktree?: IpcTabWorktree;
	/** Authoritative transcript attached to this tab, available before session_info_update; null clears it. */
	sessionPath?: string | null;
	/** Present once the tab's sidecar reported session_info_update. */
	sessionId?: string;
	/** Null explicitly clears the previous session's cached title. */
	title?: string | null;
	/** Run outcome a background chip shows: auto-retry in flight, or the last run failed. Null clears it. */
	attention?: "retrying" | "failed" | null;
	/** Provider error behind `attention: "failed"`. */
	attentionDetail?: string;
	/** Structured error code when `status === "error"` (e.g. `"missing_workspace"`, UX-B02). Null clears it. */
	errorCode?: SidecarErrorCode | null;
	/** The auto-retry in flight (null clears), so a tab shown mid-saga can render it. */
	retry?: IpcTabRetry | null;
}

/** One auto-retry wait, as the agent announced it; `startedAt` is main's clock. */
export interface IpcTabRetry {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
	startedAt: number;
}

/** TAB_STATUS push payload — a full tab snapshot from any tab, active or background. */
export type IpcTabStatusPayload = IpcTabInfo & { relocatedFrom?: string };

/** TERMINAL_FRAME push: one sidecar terminal frame and the tab it belongs to. */
export interface IpcTerminalFramePayload {
	tabId: string;
	frame: RpcTerminalFrame;
}

/** One page in a tab's built-in browser. */
export interface IpcBrowserPage {
	/** Stable for the page's life (its webContents id). */
	pageId: number;
	url: string;
	title: string;
	loading: boolean;
	canGoBack: boolean;
	canGoForward: boolean;
	/** Who opened it: the agent's browser tool, or the user. */
	openedBy: "agent" | "user";
	/** The agent is driving the page right now: it opened it, or adopted one the user opened. */
	agentDriving: boolean;
	/** The last main-frame load failure, cleared by the next navigation. */
	error?: string;
	/** Find in page: the current match (1-based; 0 while none is selected) and the total. */
	find?: { active: number; matches: number };
}

/** A tab's built-in browser: its pages and the active one. */
export interface IpcBrowserState {
	tabId: string;
	pages: IpcBrowserPage[];
	activePageId: number | null;
	/** The agent can reach this browser (its sidecar serves the relay and the GUI is linked). */
	agentLinked: boolean;
}

export type IpcBrowserAction =
	| { action: "navigate"; url: string }
	| { action: "back" }
	| { action: "forward" }
	| { action: "reload" }
	| { action: "stop" }
	| { action: "select" }
	| { action: "close" }
	| { action: "devtools" }
	| { action: "external" }
	/** Search the page: a new search, or with `next` the following match of the current one. Empty text clears it. */
	| { action: "find"; text: string; backward?: boolean; next?: boolean }
	/** End the search, keeping the current match selected; `focusPage` gives the page the keyboard back. */
	| { action: "stopFind"; focusPage?: boolean };

export type IpcBrowserActionPayload = { tabId: string; pageId: number } & IpcBrowserAction;

/**
 * BROWSER_KEY push. Keystrokes in a focused page go to the page, not the app's
 * window, so the host hands back the ones that belong to the app: a chord of
 * the app keymap (replayed as a keydown), ⌘L/Ctrl+L for the address bar, and
 * the Edit menu's Find commands for the page on screen.
 */
export type IpcBrowserKeyPayload =
	| { tabId: string; kind: "shortcut"; key: KeyEventLike }
	| { tabId: string; kind: "focusAddress" }
	| { tabId: string; kind: "find" }
	| { tabId: string; kind: "findNext"; backward: boolean };

/** Where the active page sits, in the window's CSS pixels; null hides it (panel closed, dialog open). */
export interface IpcBrowserViewportPayload {
	tabId: string;
	bounds: { x: number; y: number; width: number; height: number } | null;
}

/** Full sidecar event tagged with the tab that emitted it. The preload drops
 * envelopes from a previously active tab after SET_ACTIVE_TAB resolves. */
export interface IpcActiveTabEnvelope<T> {
	tabId: string;
	payload: T;
}

/** Spawn a tab bound to the calling window. Defaults: caller's cwd, fresh session. */
export interface IpcSpawnTabPayload {
	preset?: string;
	cwd?: string;
	sessionPath?: string;
	/** Session kind for the new tab; omitted = "agent". Immutable once spawned. */
	kind?: SessionKind;
	/** Spawn a full agent in the GUI-owned default Work workspace. */
	defaultWorkspace?: boolean;
	/**
	 * Worktree binding minted by a prior worktree_create RPC: cwd is the
	 * worktree path and the tab carries the binding for chip rendering and
	 * the close-time cleanup prompt.
	 */
	worktree?: IpcTabWorktree;
}

/** Owner of a session file: the tab (and its window) currently attached to it. */
export interface IpcSessionOwner {
	tabId: string;
	/** Owner window's webContents.id. */
	winId: number;
}

export interface IpcSpawnTabResult {
	/**
	 * Minted tab id. Null when the requested sessionPath is already attached
	 * to a tab — the renderer switches to/focuses the owner instead of
	 * spawning a second sidecar for the same file (F-OWN).
	 */
	tabId: string | null;
	/** Resolved cwd when main selected the default Work workspace. */
	cwd?: string;
	/** Present iff tabId is null: the tab/window owning the requested sessionPath. */
	ownerTabId?: string;
	ownerWinId?: number;
	/**
	 * Why the spawn was refused (tabId null). `owned` = the session file is
	 * already attached elsewhere (F-OWN); `kind-mismatch` = the requested kind
	 * disagrees with the target session file's stamped kind.
	 */
	refusal?: "owned" | "kind-mismatch";
}

/** Look up which tab/window owns a session file (F-OWN renderer belt-guards). */
export interface IpcGetSessionOwnerPayload {
	sessionPath: string;
}

export interface IpcCloseTabPayload {
	tabId: string;
}

export interface IpcSetActiveTabPayload {
	tabId: string;
}

/** Two tabs shown side by side whenever either is selected (gui#30). */
export interface IpcTabGroup {
	axis: "columns" | "rows";
	/** The left (columns) or top (rows) pane. */
	firstTabId: string;
	secondTabId: string;
	ratio: number;
}

export interface IpcSetTabViewPayload {
	focusedTabId: string;
	folderId?: string;
	visibleTabIds: string[];
	/** The window's split pairs; omitted keeps the ones main already has. */
	groups?: IpcTabGroup[];
}

export interface IpcSetTabOrderPayload {
	tabIds: string[];
}

export interface IpcSidecarRestartPayload {
	/** Omitted for manual active-tab restarts; plugin activation always supplies the origin tab. */
	tabId?: string;
	sessionPath?: string;
}

/** What changed under ~/.omp/agent: learned skills, and which project memory folders. */
export interface IpcMemoryChange {
	skills: boolean;
	/** Memory folder names (encoded project paths) that changed. */
	memoryRoots: string[];
}

/**
 * One `.json` file in the custom themes folder, as read from disk. The
 * renderer checks its colors and fills it from a built-in theme.
 */
export interface IpcCustomThemeFile {
	/** File name without `.json`: the theme's stable id. */
	id: string;
	fileName: string;
	/** Parsed JSON; absent when the file could not be read or parsed. */
	data?: unknown;
	/** Why the file could not be read or parsed. */
	error?: string;
}

export interface IpcCustomThemes {
	/** The custom themes folder (~/.omp/gui/themes). */
	dir: string;
	files: IpcCustomThemeFile[];
}

export interface IpcSaveCustomThemeRequest {
	/** The file to replace; a new theme leaves it out and gets a file named after it. */
	fileName?: string;
	/** The theme file's JSON. */
	theme: Record<string, unknown>;
}

export type IpcSaveCustomThemeResult =
	{ ok: true; fileName: string; themes: IpcCustomThemes } | { ok: false; error: string };

export type IpcDeleteCustomThemeResult = { ok: true; themes: IpcCustomThemes } | { ok: false; error: string };

export type SessionForkTrigger =
	"rewind" | "edit" | "retry" | "fork" | "btw" | "tan" | "transfer" | "collab" | "task" | "linked";

export interface SessionInfo {
	path: string;
	id: string;
	title: string | null;
	cwd: string;
	created: string;
	modified: string;
	messageCount: number;
	size: number;
	status: "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";
	/** Session kind read from the file header; absent = agent (legacy sessions). */
	kind?: "chat";
	parentSessionPath?: string;
	/** What created this session from `parentSession` (e.g. `rewind`, `edit`, `retry`, `fork`). */
	forkTrigger?: SessionForkTrigger;
	/** For rewind/edit/retry forks: the last kept entry id from `parentSession` (`null` = rewound to start). */
	forkedAt?: string | null;
	/** For rewind/edit/retry forks: the conversation root session this branch diverged from. */
	branchOf?: string;
	/** The session this file carries on: the agent moved off that file and kept going here. */
	continuationOf?: string;
	/** A subagent's transcript, found in a session's artifact directory. */
	subagent?: boolean;
	/** Short handle allocated to a subagent (e.g. `parity2` from `parity2.jsonl`). */
	subagentHandle?: string;
	/** Last-used `provider/model` from the session's final assistant reply, when available. */
	model?: string;
	firstMessage: string;
}

// ============================================================================
// Preload API Shape (what window.omp exposes)
// ============================================================================

export interface LogBatch {
	lines: string[];
	nextSequence: number;
}

/** Hardware acceleration status and crash-fallback state (#119). */
export interface GpuFallbackStatus {
	hardwareAcceleration: boolean;
	disabledBy: "none" | "switch" | "marker";
	sticky: boolean;
	crashes: number;
	lastCrashAt: string | null;
	lastCrashReason: string | null;
}

/** Versions/environment the feedback dialog attaches to bug reports. */
export interface SystemInfo {
	appVersion: string;
	platform: string;
	arch: string;
	osRelease: string;
	electron: string;
	chrome: string;
	node: string;
}

/** Colors of the window controls Electron draws over the header on Windows and Linux, as `#rrggbb`. */
export interface CaptionColors {
	color: string;
	symbolColor: string;
}

export interface BotHostCredential {
	baseUrl: string;
	token: string;
	name?: string;
	description?: string | null;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	sshIdentityFile?: string | null;
	hostPort?: number | null;
	remoteDir?: string | null;
	publicUrl?: string | null;
	backend?: RemoteHostBackend | null;
	hostVersion?: string | null;
	appVersion?: string | null;
	gitCommit?: string | null;
	exposureMode?: RemoteExposureMode | null;
	/** Set to false for loopback local-docker credentials so they never pollute Saved Remote Hosts. */
	saveToSavedHosts?: boolean;
	/** Optional existing saved host id to update in place (e.g. when a Quick Tunnel URL rotates on redeploy). */
	replaceSavedHostId?: string;
}

export interface IpcFsCrudResult {
	ok: boolean;
	path?: string;
	error?: string;
}

export interface IpcGitFileEntry {
	path: string;
	status: string;
	oldPath?: string;
	untracked?: boolean;
}

export interface IpcGitStashEntry {
	index: number;
	ref: string;
	label: string;
}

export interface IpcGitStatusDetailed {
	isRepo: boolean;
	branch: string;
	upstream?: string;
	ahead: number;
	behind: number;
	staged: IpcGitFileEntry[];
	unstaged: IpcGitFileEntry[];
	branches: string[];
	stashes: IpcGitStashEntry[];
	error?: string;
}

export interface IpcGitOpResult {
	ok: boolean;
	output?: string;
	error?: string;
}

export interface IpcPromptTemplate {
	name: string;
	scope: "user" | "project";
	path: string;
	description: string;
	argumentHint: string;
	body: string;
}

export interface IpcPromptTemplateSavePayload {
	name: string;
	previousName?: string;
	createOnly?: boolean;
	scope: "user" | "project";
	description?: string;
	argumentHint?: string;
	body: string;
}

export interface IpcPrComment {
	id: string;
	author: string;
	body: string;
	createdAt: string;
	url?: string;
}

export interface IpcPrReviewEntry {
	id: string;
	author: string;
	body: string;
	state: string;
	submittedAt: string;
}

export interface IpcPrCommentsResult {
	ok: boolean;
	comments: IpcPrComment[];
	reviews: IpcPrReviewEntry[];
	state?: string;
	error?: string;
}

export interface IpcPrActionResult {
	ok: boolean;
	output?: string;
	error?: string;
}

export interface IpcCheckpointSummary {
	id: string;
	label: string;
	entryId?: string;
	createdAt: number;
	fileCount: number;
	hasGitTree: boolean;
}

export interface ActivitySourceHealth {
	source: ActivitySourceId;
	enabled: boolean;
	available: boolean;
	itemCount?: number;
	error?: string;
	permissionHint?: string;
}

export interface ActivityItem {
	source: ActivitySourceId;
	id: string;
	title: string;
	summary: string;
	cwd?: string;
	project?: string;
	timestamp: string;
	updatedAt: string;
	metadata?: Record<string, unknown>;
}

export interface ActivityStatsSummary {
	totalSessions?: number;
	totalMessages?: number;
	topModels?: Array<{ model: string; count: number }>;
	errorCount?: number;
}

export interface ActivityDigest {
	generatedAt: string;
	since?: string;
	items: ActivityItem[];
	bySource: Partial<Record<ActivitySourceId, number>>;
	statsSummary?: ActivityStatsSummary;
	warnings: string[];
}

export interface ChannelStatusSnapshot {
	id: string;
	name: string;
	kind: MessagingChannelConfig["kind"];
	enabled: boolean;
	running: boolean;
	inQuietHours: boolean;
	queuedBriefings: number;
	queuedApprovals?: number;
	deliveryHistory?: ChannelDeliveryRecord[];
	lastError?: string;
	lastSentAt?: string;
}

export interface OmpApi {
	/** `process.platform`: which window controls sit over the header. */
	platform: string;
	botHost: {
		/** OS-backed credential storage; never persisted in renderer localStorage. */
		getCredential(): Promise<BotHostCredential | null>;
		setCredential(credential: BotHostCredential): Promise<void>;
		clearCredential(): Promise<void>;
		listSavedHosts(): Promise<SavedRemoteHost[]>;
		selectSavedHost(
			id: string,
			options?: { commit?: boolean },
		): Promise<(BotHostCredential & { host: SavedRemoteHost }) | null>;
		updateSavedHost?(id: string, patch: UpdateSavedRemoteHostPatch): Promise<SavedRemoteHost[]>;
		removeSavedHost(id: string): Promise<SavedRemoteHost[]>;
		/** Look up a saved remote host's URL + decrypted token in main and link the local companion bridge. */
		linkCompanion(savedHostId: string): Promise<{
			ok: boolean;
			remoteUrl?: string;
			status?: {
				connected: boolean;
				remoteUrl: string | null;
				nodeId: string;
				lastSyncAt: string | null;
				error: string | null;
			};
			error?: string;
		}>;
	};
	bots?: {
		bootstrap(): Promise<BotBootstrapSnapshot>;
		createBot(input: CreateBotInput): Promise<BotProfile>;
		updateBot(botId: string, patch: UpdateBotInput): Promise<BotProfile>;
		deleteBot(botId: string): Promise<void>;
		stopBot?(botId: string): Promise<BotProfile>;
		startBot?(botId: string): Promise<BotProfile>;
		cloneBot?(botId: string, name?: string): Promise<BotProfile>;
		stopAllBots?(): Promise<{ ok: boolean; stoppedBotIds: string[]; cancelledRunCount: number }>;
		bulkRetireBots?(botIds: string[]): Promise<{
			ok: boolean;
			retiredBotIds: string[];
			skippedBotIds: string[];
			errors?: Array<{ botId: string; error: string }>;
		}>;
		sendMessage(
			botId: string,
			content: string,
			attachments?: BotAttachment[],
			clientMessageId?: string,
			threadId?: string | null,
		): Promise<BotRun>;
		loadMessages(
			botId: string,
			options?: { limit?: number; beforeCreatedAt?: number; threadId?: string | null },
		): Promise<BotMessage[]>;
		deleteMessage?(
			botId: string,
			messageId: string,
			threadId?: string | null,
		): Promise<{ ok: boolean; deleted: boolean }>;
		resetSession(botId: string): Promise<void>;
		compactContext?(botId: string, customInstructions?: string): Promise<BotContextUsageSnapshot | null>;
		askAside?(botId: string, question: string, threadId?: string | null): Promise<BotAsideSnapshot>;
		cancelAside?(botId: string, asideId?: string): Promise<void>;
		listThreads?(botId?: string, includeArchived?: boolean): Promise<BotThread[]>;
		createBranch?(
			botId: string,
			branchMessageId: string,
			title?: string,
		): Promise<{ thread: BotThread; messages: BotMessage[] }>;
		updateThread?(threadId: string, patch: { title?: string; archived?: boolean }): Promise<BotThread | null>;
		deleteThread?(threadId: string): Promise<boolean>;
		createRoutine(input: CreateRoutineInput): Promise<BotRoutine>;
		updateRoutine?(routineId: string, patch: UpdateRoutineInput): Promise<BotRoutine>;
		deleteRoutine(routineId: string): Promise<void>;
		toggleRoutine(routineId: string): Promise<BotRoutine>;
		runRoutine(routineId: string): Promise<BotRun>;
		resolveRoutineProposal(proposalId: string, approved: boolean): Promise<BotRoutineProposal | null>;
		undoRoutineProposal(proposalId: string): Promise<BotRoutineProposal | null>;
		updateWorkspaceSettings(patch: Partial<BotWorkspaceSettings>): Promise<BotWorkspaceSettings>;
		cancelRun(runId: string): Promise<BotRun | null>;
		steerRun?(
			botId: string,
			message: string,
			options?: { queuedRunId?: string; threadId?: string | null },
		): Promise<{ ok: boolean; steeredRunId: string; removedQueuedRunId?: string | null }>;
		editQueuedRun?(runId: string, content: string): Promise<{ run: BotRun; message: BotMessage | null }>;
		reorderQueuedRuns?(botId: string, runIds: string[], threadId?: string | null): Promise<{ runIds: string[] }>;
		forkQueuedRunToBranch?(
			runId: string,
			title?: string,
		): Promise<{ thread: BotThread; messages: BotMessage[]; run: BotRun; message: BotMessage }>;
		resolveApproval(approvalId: string, approved: boolean, choice?: string): Promise<BotApproval | null>;
		takeover(botId: string, options?: { preserveActiveRun?: boolean }): Promise<BotComputer>;
		release(botId: string): Promise<BotComputer>;
		listFiles(botId: string, path?: string): Promise<BotFileEntry[]>;
		readFile(botId: string, path: string): Promise<string>;
		readFileBytes?(botId: string, path: string): Promise<Uint8Array>;
		writeFile(botId: string, path: string, content: string | Uint8Array | ArrayBuffer): Promise<void>;
		deleteFile?(botId: string, path: string, options?: BotDeleteFileOptions): Promise<{ ok: boolean }>;
		mkdir?(botId: string, path: string): Promise<{ ok: boolean }>;
		renameFile?(botId: string, fromPath: string, toPath: string): Promise<{ ok: boolean }>;
		runTerminal(botId: string, command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
		openTerminal?(botId: string, options: BotTerminalOpenOptions): Promise<BotTerminalOpenResult>;
		writeTerminal?(sessionId: string, data: string): Promise<{ ok: boolean }>;
		resizeTerminal?(sessionId: string, cols: number, rows: number): Promise<{ ok: boolean }>;
		closeTerminal?(sessionId: string): Promise<{ ok: boolean }>;
		createGroup(input: CreateGroupInput): Promise<BotGroup>;
		updateGroup(groupId: string, patch: UpdateGroupInput): Promise<BotGroup>;
		transferGroupOwner?(groupId: string, ownerBotId: string, reason?: string): Promise<BotGroup>;
		listWaits?(botId?: string, includeClosed?: boolean): Promise<BotAgentWait[]>;
		closeWait?(waitId: string, note?: string): Promise<BotAgentWait | null>;
		wakeAgentWait?(waitId: string, note?: string): Promise<BotWakeAgentWaitResult>;
		extendAgentWait?(waitId: string, hours: number): Promise<BotAgentWait | null>;
		getMcpStatus?(): Promise<BotMcpServerStatus>;
		setMcpEnabled?(enabled: boolean, port?: number): Promise<BotMcpServerStatus>;
		createMcpGrant?(input: CreateBotMcpGrantInput): Promise<CreateBotMcpGrantResult>;
		updateMcpGrant?(grantId: string, patch: UpdateBotMcpGrantInput): Promise<BotMcpGrantPublic | null>;
		listMcpGrantLogs?(grantId: string, limit?: number): Promise<BotMcpGrantCallLog[]>;
		revokeMcpGrant?(grantId: string): Promise<BotMcpGrantPublic | null>;
		deleteMcpGrant?(grantId: string): Promise<{ ok: boolean }>;
		deleteGroup(groupId: string): Promise<void>;
		sendGroupMessage(
			groupId: string,
			content: string,
			attachments?: BotAttachment[],
			clientMessageId?: string,
		): Promise<BotGroupMessage>;
		loadGroupMessages(
			groupId: string,
			options?: { limit?: number; beforeCreatedAt?: number },
		): Promise<BotGroupMessage[]>;
		clearGroupMessages?(groupId: string): Promise<{ ok: boolean; clearedCount: number }>;
		listGroupSessions?(options?: { groupId?: string; limit?: number }): Promise<BotGroupSession[]>;
		startGroupSession?(groupId: string, input: StartGroupSessionInput): Promise<BotGroupSession>;
		pauseGroupSession?(groupId: string, sessionId: string): Promise<BotGroupSession | null>;
		resumeGroupSession?(groupId: string, sessionId: string, guidance?: string): Promise<BotGroupSession | null>;
		extendGroupSession?(groupId: string, sessionId: string, extraRounds?: number): Promise<BotGroupSession | null>;
		cancelGroupSession?(sessionId: string): Promise<BotGroupSession | null>;
		archiveGroup?(groupId: string, archived: boolean): Promise<BotGroup>;
		markRead(targetKey: string, readAt?: number): Promise<void>;
		getComputer?(botId: string): Promise<BotComputer>;
		getStats?(botId: string): Promise<BotContainerStats>;
		listLogs?(botId?: string, limit?: number): Promise<BotLogEntry[]>;
		listMemories?(filter?: BotMemoryFilter): Promise<BotMemoryItem[]>;
		addMemory?(input: CreateBotMemoryInput): Promise<BotMemoryItem>;
		updateMemory?(id: string, patch: UpdateBotMemoryInput): Promise<BotMemoryItem | null>;
		deleteMemory?(id: string): Promise<{ ok: boolean }>;
		listFileWatches?(botId?: string): Promise<BotFileWatch[]>;
		createFileWatch?(input: CreateBotFileWatchInput): Promise<BotFileWatch>;
		updateFileWatch?(id: string, patch: UpdateBotFileWatchInput): Promise<BotFileWatch | null>;
		testFileWatch?(id: string): Promise<BotFileWatchTestResult>;
		deleteFileWatch?(id: string): Promise<{ ok: boolean }>;
		onOpenTarget?(callback: (target: BotOpenTarget) => void): () => void;
		consumePendingOpenTarget?(): Promise<BotOpenTarget | null>;
		searchConnectors(
			query?: string,
			options?: { refresh?: boolean; botId?: string; limit?: number; bootIfNeeded?: boolean; allowSeed?: boolean },
		): Promise<BotConnectorSnapshot>;
		runConnectorAction(input: BotConnectorActionInput, botId?: string): Promise<BotConnectorActionResult>;
		submitConnectorOAuth(requestId: string, code: string): Promise<{ ok: boolean; error?: string }>;
		cancelConnectorOAuth(
			botId: string,
			connectorId?: string,
			requestId?: string,
		): Promise<{ ok: boolean; error?: string }>;
		listSkills?(botId?: string): Promise<BotSkillItem[]>;
		answerViewCard?(
			targetKind: "bot" | "group",
			messageId: string,
			answer: string,
			dismissed?: boolean,
		): Promise<{ ok: boolean }>;
		answerDelegation?(workRef: string, answer: string): Promise<{ ok: boolean; error?: string }>;
		cancelDelegation(workRef: string, reason?: string): Promise<BotCancelDelegationResult>;
		retryDelegation?(workRef: string): Promise<BotRetryDelegationResult>;
		searchMessages?(query: string, limit?: number): Promise<BotMessageSearchHit[]>;
		exportMigrationBundle?(options?: BotMigrationExportOptions): Promise<BotMigrationBundle>;
		importMigrationBundle?(
			bundle: BotMigrationBundle,
			options?: BotMigrationImportOptions,
		): Promise<BotMigrationResult>;
		exportModelAuthSeed?(): Promise<LocalModelAuthSeedSnapshot>;
		refreshLocalModels?(): Promise<{ refreshed: number; deferred: number }>;
		listBriefings(options?: { botId?: string; limit?: number }): Promise<BotBriefing[]>;
		markBriefingRead(id: string): Promise<BotBriefing | null>;
		markAllBriefingsRead?(botId?: string): Promise<{ ok: boolean; count: number }>;
		rateBriefing(id: string, rating: -1 | 0 | 1): Promise<BotBriefing | null>;
		recordBriefingSignal(id: string, signal: "replied" | "dismissed"): Promise<BotBriefing | null>;
		curateBriefing(id: string, followup: string): Promise<BotBriefing | null>;
		generateBriefingAudio(id: string): Promise<{
			ok: boolean;
			briefing?: BotBriefing | null;
			audioBase64?: string;
			mimeType?: string;
			error?: string;
		}>;
		mergeSpeculativeBranch(id: string): Promise<{
			ok: boolean;
			branch?: string | null;
			briefing?: BotBriefing | null;
			message?: string;
			output?: string;
			error?: string;
		}>;
		discardSpeculativeBranch(id: string): Promise<{
			ok: boolean;
			branch?: string | null;
			briefing?: BotBriefing | null;
			message?: string;
			output?: string;
			error?: string;
		}>;
		getBriefingSpeculativeDiff?(briefingId: string): Promise<BotSpeculativeDiffResult>;
		listOpenLoops(options?: { botId?: string; status?: string | readonly string[] }): Promise<BotOpenLoop[]>;
		createOpenLoop(input: {
			botId: string;
			topic: string;
			kind: BotOpenLoop["kind"];
			summary: string;
			whyItMatters?: string;
			checkIntervalMin?: number;
		}): Promise<BotOpenLoop>;
		updateOpenLoop(
			id: string,
			patch: Partial<
				Pick<BotOpenLoop, "topic" | "summary" | "whyItMatters" | "status" | "checkIntervalMin" | "nextCheckAt">
			>,
		): Promise<BotOpenLoop | null>;
		listDeferredApprovals(options?: {
			botId?: string;
			status?: string | readonly string[];
		}): Promise<BotDeferredApproval[]>;
		resolveDeferredApproval(
			id: string,
			approved: boolean,
			note?: string,
			resolution?: "approved" | "rejected" | "expired",
		): Promise<{
			ok: boolean;
			approval?: BotDeferredApproval;
			deferred?: BotDeferredApproval | null;
			output?: string;
			error?: string;
		}>;
		listUsageRuns(options?: { sinceMs?: number; limit?: number }): Promise<BotUsageRunRecord[]>;
		listHumanRequests(options?: {
			botId?: string;
			status?: BotHumanRequestStatus | readonly BotHumanRequestStatus[];
			limit?: number;
		}): Promise<BotHumanRequest[]>;
		fulfillHumanRequest(
			id: string,
			input: { secretValue?: string; note?: string },
		): Promise<{ ok: boolean; request?: BotHumanRequest | null; resumedRunId?: string | null; error?: string }>;
		declineHumanRequest(
			id: string,
			note?: string,
		): Promise<{ ok: boolean; request?: BotHumanRequest | null; error?: string }>;
		listVaultSecrets(): Promise<BotVaultSecretMeta[]>;
		setVaultSecret(
			keyName: string,
			value: string,
			meta?: BotSecretMetaInput,
		): Promise<{ ok: boolean; secret?: BotVaultSecretMeta; error?: string }>;
		updateVaultSecretMeta?(keyName: string, meta: BotVaultSecretMetaPatch): Promise<BotVaultEntry>;
		deleteVaultSecret(keyName: string): Promise<{ ok: boolean; deleted?: boolean; error?: string }>;
		getExternalVaultProviders?(): Promise<BotExternalVaultProviderStatus[]>;
		setExternalVaultProvider?(
			id: BotExternalVaultProviderId,
			config: BotExternalVaultProviderConfig,
		): Promise<BotExternalVaultProviderStatus>;
		runDoctor?(): Promise<BotDoctorReport>;
		runDoctorHeal?(action: BotDoctorHealAction): Promise<BotDoctorHealResult>;
		manageSelfExtension?(
			slug: string,
			action: BotSelfExtensionAction,
			options?: { kind?: "extension" | "mcp" },
		): Promise<BotManageExtensionResult>;
		manageBotLabService?(
			name: string,
			action: BotLabServiceAction,
			options?: BotManageLabServiceOptions,
		): Promise<BotManageLabServiceResult>;
		listBrainFiles(): Promise<BotBrainFileEntry[]>;
		readBrainFile(relPath: string): Promise<{ path: string; content: string; protected?: boolean } | null>;
		writeBrainFile(
			relPath: string,
			content: string,
			options?: { commitMessage?: string; allowProtectedSoul?: boolean; allowSoulEdit?: boolean; actor?: string },
		): Promise<{
			ok: boolean;
			path: string;
			bytes?: number;
			sha?: string | null;
			commitSha?: string | null;
			warnings?: string[];
			error?: string;
		}>;
		listBrainCommits(limit?: number): Promise<BotBrainCommit[]>;
		diffBrainCommit(sha: string): Promise<{ sha: string; diff: string }>;
		revertBrainCommit(sha: string): Promise<{
			ok: boolean;
			sha?: string | null;
			commitSha?: string | null;
			commit?: BotBrainCommit | null;
			error?: string;
		}>;
		getExecutiveSettings(): Promise<BotExecutiveSettings>;
		updateExecutiveSettings(patch: Partial<BotExecutiveSettings>): Promise<BotExecutiveSettings>;
		getActivityHealth(): Promise<ActivitySourceHealth[]>;
		getAutonomySnapshot(options?: { botId?: string; forceRefresh?: boolean }): Promise<BotAutonomySnapshot>;
		queryActivityDigest(options?: {
			since?: string;
			sources?: ActivitySourceId[];
			limitPerSource?: number;
		}): Promise<ActivityDigest>;
		testMessagingChannel(
			config: MessagingChannelConfig,
		): Promise<{ ok: boolean; error?: string; latencyMs?: number; message?: string }>;
		getChannelStatuses(): Promise<ChannelStatusSnapshot[]>;
		listCompanionNodes(): Promise<CompanionNodeInfo[]>;
		getCompanionStatus(): Promise<{
			connected: boolean;
			remoteUrl: string | null;
			nodeId: string;
			lastSyncAt: string | null;
			error: string | null;
			peers?: Array<{
				remoteUrl: string;
				connected: boolean;
				lastSyncAt: string | null;
				error: string | null;
			}>;
		}>;
		connectCompanionBridge(
			config: {
				remoteUrl?: string | null;
				targetRemoteUrl?: string | null;
				token?: string | null;
				disconnect?: boolean;
				enabled?: boolean;
			} | null,
		): Promise<{
			ok: boolean;
			error?: string;
		}>;
		syncCompanionNow(): Promise<{
			ok: boolean;
			applied?: number;
			syncedAt?: string | null;
			memoriesSynced?: number;
			openLoopsSynced?: number;
			conflicts?: CompanionBrainConflict[];
			error?: string;
		}>;
		triggerBackgroundTrack(
			botId: string,
			track: "heartbeat" | "sleep_dream" | "proactive_exec" | "weekly_evolution",
		): Promise<{ ok: boolean; runId?: string; error?: string }>;
		dockerStatus(): Promise<LocalDockerStatus>;
		dockerStart(): Promise<LocalDockerStatus>;
		dockerStop(): Promise<LocalDockerStatus>;
		preflightRemote(request: RemoteDeployRequest): Promise<RemotePreflightReport>;
		deployRemote(request: RemoteDeployRequest): Promise<RemoteDeployResult>;
		cancelRemoteDeploy(): Promise<void>;
		onEvent(callback: (event: BotEvent) => void): () => void;
		onTerminalEvent?(callback: (event: BotTerminalEvent) => void): () => void;
		onDeployProgress(callback: (progress: RemoteDeployProgress) => void): () => void;
	};
	windowChrome: {
		isFullScreen(): Promise<boolean>;
		onFullScreenChange(callback: (fullScreen: boolean) => void): () => void;
		onNavigateHistory?(callback: (direction: -1 | 1) => void): () => void;
		setCaptionColors(colors: CaptionColors): void;
		showAppMenu(anchor: { x: number; y: number }): void;
	};
	runtime: {
		/** Best-effort fire-and-forget reporting so fatal render paths never wait on IPC. */
		report(error: RuntimeErrorReport): void;
		logPath(): Promise<string>;
		logSnapshot(): Promise<LogBatch>;
		/** Last `maxLines` runtime-error lines for the feedback dialog's opt-in diagnostics. */
		logTail(maxLines: number): Promise<string[]>;
	};
	app: {
		/**
		 * Quit the whole app through the main-process guard, which confirms while
		 * any session is still working. `window.close()` is NOT a quit: it only
		 * shuts the focused window and leaves the rest of the session behind.
		 */
		quit(): void;
		/** Synchronously acknowledge dirty-state changes before a native close can run. */
		setUnsavedFiles(dirty: boolean): void;
		/** Filesystem path of a dropped or picked `File`; empty for in-memory files (e.g. pasted images). */
		pathForFile(file: File): string;
	};
	rpc: {
		command(cmd: RpcCommand, timeoutMs?: number): Promise<RpcResponse>;
		commandWithOptions?(cmd: RpcCommand, options?: IpcRpcDispatchOptions, timeoutMs?: number): Promise<RpcResponse>;
		commandForTab(
			tabId: string,
			cmd: RpcCommand,
			timeoutMs?: number,
			options?: IpcRpcDispatchOptions,
		): Promise<RpcResponse>;
		getState(): Promise<RpcResponse>;
		prompt(
			message: string,
			images?: ImageContent[],
			streamingBehavior?: "steer" | "followUp",
			audios?: AudioContent[],
		): Promise<RpcResponse>;
		steer(message: string, images?: ImageContent[], audios?: AudioContent[]): Promise<RpcResponse>;
		followUp(message: string, images?: ImageContent[], audios?: AudioContent[]): Promise<RpcResponse>;
		abort(): Promise<RpcResponse>;
		abortCompaction(): Promise<RpcResponse>;
		resume(): Promise<RpcResponse>;
		abortAndPrompt(message: string, images?: ImageContent[], audios?: AudioContent[]): Promise<RpcResponse>;
		newSession(parentSession?: string): Promise<RpcResponse>;
		dropSession(): Promise<RpcResponse>;
		switchSession(sessionPath: string, model?: SessionModelOverride): Promise<RpcResponse>;
		branch(entryId: string, interrupt?: boolean): Promise<RpcResponse>;
		fork(): Promise<RpcResponse>;
		eval(code: string, language?: "python" | "js" | "ruby" | "julia", excluded?: boolean): Promise<RpcResponse>;
		abortEval(): Promise<RpcResponse>;
		dequeue(): Promise<RpcResponse>;
		getQueue(): Promise<RpcResponse>;
		queueEdit(queueId: string, text: string): Promise<RpcResponse>;
		queueRemove(queueId: string): Promise<RpcResponse>;
		queueMove(queueId: string, toIndex: number, toLane?: "steering" | "followUp"): Promise<RpcResponse>;
		queueClear(lane?: "steering" | "followUp"): Promise<RpcResponse>;
		setModel(
			provider: string,
			modelId: string,
			options?: { thinkingLevel?: ThinkingLevel | "auto"; role?: string },
		): Promise<RpcResponse>;
		getModelPicker(query?: string, limit?: number): Promise<RpcResponse>;
		cycleModel(direction?: "forward" | "backward"): Promise<RpcResponse>;
		retry(): Promise<RpcResponse>;
		clearContext(): Promise<RpcResponse>;
		abortSubagent(agentId: string): Promise<RpcResponse>;
		reviveSubagent(agentId: string): Promise<RpcResponse>;
		writeLocalPaste(content: string): Promise<RpcResponse>;
		getActiveTools(): Promise<RpcResponse>;
		setPrewalk(enabled: boolean): Promise<RpcResponse>;
		fresh(): Promise<RpcResponse>;
		shakeContext(mode: "elide" | "images" | "thinking"): Promise<RpcResponse>;
		reloadPlugins(): Promise<RpcResponse>;
		reload(options?: { keep?: boolean; tree?: boolean }): Promise<RpcResponse>;
		btwSteer(recordId: string): Promise<RpcResponse>;
		btwAside(question: string, images?: ImageContent[]): Promise<RpcResponse>;
		setForceTool(payload: { tool: string } | { clear: true }): Promise<RpcResponse>;
		getForceTool(): Promise<RpcResponse>;
		listForeignSessions(source: "claude" | "codex"): Promise<RpcResponse>;
		importForeignSession(source: "claude" | "codex", foreignId: string): Promise<RpcResponse>;
		forkFrom(entryId: string): Promise<RpcResponse>;
		switchLeaf(entryId: string, options?: { summarize?: boolean; customInstructions?: string }): Promise<RpcResponse>;
		resumeAfterAskReanswer(): Promise<RpcResponse>;
		getCommandArgCompletions(command: string, prefix: string): Promise<RpcResponse>;
		mcpAdd(name: string, config: RpcMcpServerInput, scope?: "user" | "project"): Promise<RpcResponse>;
		mcpUpdate(
			name: string,
			config: RpcMcpServerInput,
			options?: { scope?: "user" | "project"; targetName?: string },
		): Promise<RpcResponse>;
		mcpTest(probe: { name?: string; config?: RpcMcpServerInput }): Promise<RpcResponse>;
		mcpReauth(name: string): Promise<RpcResponse>;
		mcpReauthCancel(name: string): Promise<RpcResponse>;
		marketplaceAction(payload: {
			action: "add" | "remove" | "update" | "install" | "uninstall" | "upgrade" | "list_available";
			marketplace?: string;
			plugin?: string;
			source?: string;
			scope?: "user" | "project";
		}): Promise<RpcResponse>;
		getPluginDetail(pluginId: string, scope?: "user" | "project"): Promise<RpcResponse>;
		setPluginFeatures(pluginId: string, features: string[], scope?: "user" | "project"): Promise<RpcResponse>;
		setPluginSetting(pluginId: string, key: string, value: unknown, scope?: "user" | "project"): Promise<RpcResponse>;
		deletePluginSetting(pluginId: string, key: string, scope?: "user" | "project"): Promise<RpcResponse>;
		getDirectories(): Promise<RpcResponse>;
		addDirectory(path: string): Promise<RpcResponse>;
		removeDirectory(path: string): Promise<RpcResponse>;
		moveSession(path: string): Promise<RpcResponse>;
		getGitStatus(): Promise<RpcResponse>;
		getGitChanges(): Promise<RpcResponse>;
		getGitDiff(path: string): Promise<RpcResponse>;
		getGitlabDiffSlice(url: string): Promise<RpcResponse>;
		worktreeCreate(name: string, options?: { baseCwd?: string; baseRef?: "HEAD" | "default" }): Promise<RpcResponse>;
		worktreeRemove(path: string, force?: boolean): Promise<RpcResponse>;
		prRepo(): Promise<RpcResponse>;
		prList(state?: "open" | "closed" | "merged" | "all", limit?: number): Promise<RpcResponse>;
		prGet(number: number): Promise<RpcResponse>;
		prDiff(number: number, path: string): Promise<RpcResponse>;
		prDraft(options?: { base?: string; head?: string }): Promise<RpcResponse>;
		prCreate(input: {
			title: string;
			body: string;
			base?: string;
			head?: string;
			draft?: boolean;
		}): Promise<RpcResponse>;
		prCheckout(number: number): Promise<RpcResponse>;
		liveStart(options?: { voice?: string; instructions?: string }): Promise<RpcResponse>;
		liveMute(muted?: boolean): Promise<RpcResponse>;
		liveStop(): Promise<RpcResponse>;
		dictationStart(): Promise<RpcResponse>;
		dictationAudio(pcm16Base64: string): Promise<RpcResponse>;
		dictationStop(): Promise<RpcResponse>;
		dictationCancel(): Promise<RpcResponse>;
		debug(params: RpcDebugParams): Promise<RpcResponse>;
		collabStart(relayUrl?: string, view?: boolean): Promise<RpcResponse>;
		collabJoin(link: string): Promise<RpcResponse>;
		collabLeave(): Promise<RpcResponse>;
		getCollabState(): Promise<RpcResponse>;
		getAvailableModels(forceRefresh?: boolean): Promise<RpcResponse>;
		discoverProviderModels(params: DiscoverProviderModelsParams): Promise<RpcResponse>;
		setThinkingLevel(level: ThinkingLevel | "auto"): Promise<RpcResponse>;
		cycleThinkingLevel(): Promise<RpcResponse>;
		setFastMode(enabled: boolean, ultrafast?: boolean): Promise<RpcResponse>;
		setSlowMode(enabled: boolean): Promise<RpcResponse>;
		setSamplingOverride(parameter: "temperature" | "topP" | "topK", value: number | null): Promise<RpcResponse>;
		getSessionOAuthAccounts(): Promise<RpcResponse>;
		setSessionOAuthAccount(credentialId: number | null): Promise<RpcResponse>;
		setSteeringMode(mode: "all" | "one-at-a-time"): Promise<RpcResponse>;
		setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<RpcResponse>;
		setInterruptMode(mode: "immediate" | "wait"): Promise<RpcResponse>;
		compact(customInstructions?: string): Promise<RpcResponse>;
		setAutoCompaction(enabled: boolean): Promise<RpcResponse>;
		setAutoRetry(enabled: boolean): Promise<RpcResponse>;
		abortRetry(): Promise<RpcResponse>;
		bash(command: string, excluded?: boolean): Promise<RpcResponse>;
		abortBash(): Promise<RpcResponse>;
		getSessionStats(): Promise<RpcResponse>;
		setSessionPinned(sessionId: string, pinned: boolean): Promise<RpcResponse>;
		getChatConfig(): Promise<RpcResponse>;
		setChatConfig(config: Partial<RpcChatConfig>): Promise<RpcResponse>;
		exportHtml(outputPath?: string): Promise<RpcResponse>;
		getBranchMessages(): Promise<RpcResponse>;
		getLastAssistantText(): Promise<RpcResponse>;
		getCopyTargets(): Promise<RpcResponse>;
		setSessionName(name: string): Promise<RpcResponse>;
		setEntryLabel(entryId: string, label?: string): Promise<RpcResponse>;
		handoff(customInstructions?: string, local?: boolean): Promise<RpcResponse>;
		getMessages(): Promise<RpcResponse>;
		getMessagesPage(cursor?: string, limit?: number, tail?: boolean): Promise<RpcResponse>;
		getLoginProviders(): Promise<RpcResponse>;
		login(providerId: string): Promise<RpcResponse>;
		/** Sign a provider in with an API key the GUI collected itself; works where `login` cannot ask for a secret. */
		setApiKey(providerId: string, apiKey: string): Promise<RpcResponse>;
		getLogoutAccounts(providerId: string): Promise<RpcResponse>;
		logout(providerId: string, credentialId: number): Promise<RpcResponse>;
		getUsage(force?: boolean): Promise<RpcResponse>;
		getSettingsSchema(): Promise<RpcResponse>;
		reviewForeignConfig(choices?: Record<string, "copy" | "symlink" | "skip">): Promise<RpcResponse>;
		getMentionCandidates(token: string): Promise<RpcResponse>;
		getInternalUrlCandidates(token: string): Promise<RpcResponse>;
		cancelJob(jobId: string): Promise<RpcResponse>;
		setCacheWarming(mode: "off" | "streaming" | "idle"): Promise<RpcResponse>;
		getSessionLease(sessionIds: string[]): Promise<RpcResponse>;
		browserHostStop(): Promise<RpcResponse>;
		predictWord(text: string, cursor: number): Promise<RpcResponse>;
		predictWordFeedback(text: string, cursor: number, suggestion: string, accepted: boolean): Promise<RpcResponse>;
		getAtomRefs(): Promise<RpcResponse>;
		getSecrets(): Promise<RpcResponse>;
		saveSecret(payload: {
			name?: string;
			value: string;
			ephemeral?: boolean;
			overwrite?: boolean;
		}): Promise<RpcResponse>;
		deleteSecret(name: string): Promise<RpcResponse>;
		getWorkspacePresets(cwd: string): Promise<RpcResponse>;
		getSettings(paths?: string[]): Promise<RpcResponse>;
		setSetting(path: string, value: unknown, scope?: "global" | "runtime"): Promise<RpcResponse>;
		getProviders(forceRefresh?: boolean): Promise<RpcResponse>;
		setPlanMode(enabled: boolean): Promise<RpcResponse>;
		getPlanMode(): Promise<RpcResponse>;
		setPreciseMode(enabled: boolean): Promise<RpcResponse>;
		getPreciseMode(): Promise<RpcResponse>;
		cancelPendingColdCompaction(): Promise<RpcResponse>;
		searchSelectQuery(requestId: string, query: string, cursor?: string): Promise<RpcResponse>;
		getModelRoles(): Promise<RpcResponse>;
		setModelRole(role: string, modelId: string | null, thinkingLevel?: ThinkingLevel | "auto"): Promise<RpcResponse>;
		getModelRoleMetadata(): Promise<RpcResponse>;
		getModelPresets(): Promise<RpcResponse>;
		applyModelPreset(name: string): Promise<RpcResponse>;
		saveModelPreset(name: string): Promise<RpcResponse>;
		clearModelPreset(): Promise<RpcResponse>;
		deleteModelPreset(name: string): Promise<RpcResponse>;
		getAvailableCommands(): Promise<RpcResponse>;
		getSkills(): Promise<RpcResponse>;
		getSkillDetail(name: string): Promise<RpcResponse>;
		getAgentDefinitions(): Promise<RpcResponse>;
		getHooks(): Promise<RpcResponse>;
		getMcpServers(): Promise<RpcResponse>;
		getGuiThemes(): Promise<RpcResponse>;
		getPlugins(): Promise<RpcResponse>;
		getMarketplaces(): Promise<RpcResponse>;
		getPromptTemplates(): Promise<RpcResponse>;
		getMemoryReport(): Promise<RpcResponse>;
		getMemoryOverview(cwd?: string): Promise<RpcResponse>;
		getMemoryActivity(cwd?: string): Promise<RpcResponse>;
		editMemory(edit: RpcMemoryEdit, cwd?: string): Promise<RpcResponse>;
		updateMemory(cwd?: string, minIdleMinutes?: number): Promise<RpcResponse>;
		getSecurityDashboard(): Promise<RpcResponse>;
		getSecurityScan(scanId: string): Promise<RpcResponse>;
		securityStart(target: RpcSecurityTargetInput): Promise<RpcResponse>;
		securityCancel(operationId: string): Promise<RpcResponse>;
		securityValidate(scanId: string, findingId: string): Promise<RpcResponse>;
		securitySetDisposition(
			scanId: string,
			findingId: string,
			status: RpcSecurityDispositionStatus,
			rationale?: string,
		): Promise<RpcResponse>;
		getSshHosts(): Promise<RpcResponse>;
		sshManage(payload: {
			action: "create" | "update" | "delete";
			scope: "user" | "project";
			name: string;
			previousName?: string;
			previousScope?: "user" | "project";
			host?: RpcSshHostInput;
		}): Promise<RpcResponse>;
		sshTest(host: RpcSshHostInput & { name: string }): Promise<RpcResponse>;
		getOmpUpdate(): Promise<RpcResponse>;
		getContextReport(): Promise<RpcResponse>;
		previewShareSession(): Promise<RpcResponse>;
		shareSession(snapshotId?: string): Promise<RpcResponse>;
		getJobs(): Promise<RpcResponse>;
		getSessionTree(): Promise<RpcResponse>;
		getThemes(): Promise<RpcResponse>;
		getThemeColors(name: string): Promise<RpcResponse>;
		getTranscript(options?: {
			afterEntryId?: string;
			expectedSessionId?: string;
			expectedBodyRevision?: number;
			tailLimit?: number;
			onPartialPage?: (page: {
				messages: AgentMessage[];
				totalMessages: number;
				startOffset?: number;
				sessionId?: string;
				bodyRevision?: number;
			}) => void;
		}): Promise<RpcResponse>;
		planApproval(
			approved: boolean,
			option?: "execute" | "compact" | "keep_context" | "save",
			feedback?: string,
			savePath?: string,
		): Promise<RpcResponse>;
		getVibeMode(): Promise<RpcResponse>;
		setVibeMode(enabled: boolean): Promise<RpcResponse>;
		getGoal(): Promise<RpcResponse>;
		guidedGoal(initial?: string): Promise<RpcResponse>;
		setAgentsPaused(enabled: boolean): Promise<RpcResponse>;
		getScheduledPrompts(): Promise<RpcResponse>;
		schedulePrompt(args: { text: string; when?: string; dueAt?: number }): Promise<RpcResponse>;
		cancelScheduledPrompt(args: { promptId?: number; all?: boolean }): Promise<RpcResponse>;
		setGoal(args: {
			objective?: string;
			tokenBudget?: number | null;
			action?: "pause" | "resume" | "drop";
		}): Promise<RpcResponse>;
		btw(
			question: string,
			options?: { recordId?: string; inject?: boolean; images?: ImageContent[] },
		): Promise<RpcResponse>;
		btwBranch(): Promise<RpcResponse>;
		tan(work: string): Promise<RpcResponse>;
		omfg(complaint: string): Promise<RpcResponse>;
		getLoopMode(): Promise<RpcResponse>;
		setLoopMode(enabled: boolean, args?: string): Promise<RpcResponse>;
		setSkillEnabled(name: string, enabled: boolean): Promise<RpcResponse>;
		manageSkill(args: {
			action: "create" | "update" | "delete";
			name: string;
			description?: string;
			body?: string;
		}): Promise<RpcResponse>;
		setHookEnabled(hookId: string, enabled: boolean): Promise<RpcResponse>;
		setPluginEnabled(pluginId: string, enabled: boolean, scope?: "user" | "project"): Promise<RpcResponse>;
		mcpAction(
			name: string,
			action: "enable" | "disable" | "reconnect" | "remove",
			scope?: "user" | "project",
		): Promise<RpcResponse>;
		setTodos(phases: TodoPhase[]): Promise<RpcResponse>;
		setSubagentSubscription(level: "off" | "progress" | "events"): Promise<RpcResponse>;
		getSubagents(): Promise<RpcResponse>;
		getSubagentMessages(
			subagentId?: string,
			sessionFile?: string,
			fromByte?: number,
			options?: { includeEntries?: boolean; maxBytes?: number },
		): Promise<RpcResponse>;
		setHostTools(tools: unknown[]): Promise<RpcResponse>;
		setHostUriSchemes(schemes: unknown[]): Promise<RpcResponse>;
		// Voice (speech in/out): audio is canonical PCM16 mono 16 kHz WAV, base64.
		synthesizeSpeech(text: string): Promise<RpcResponse>;
	};
	events: {
		onBatch(callback: (events: AgentSessionEvent[]) => void): () => void;
		onSidecarStatus(callback: (status: IpcSidecarStatusPayload) => void): () => void;
		onTabStatus(callback: (payload: IpcTabStatusPayload) => void): () => void;
		onExtensionUi(callback: (request: ExtensionUIRequest, tabId: string) => void): () => void;
		onHostToolCall(callback: (request: HostToolCallRequest) => void): () => void;
		onHostUriRequest(callback: (request: HostUriRequest) => void): () => void;
		onLiveFrame(callback: (frame: RpcLiveFrame) => void): () => void;
		onBtwFrame(callback: (frame: RpcBtwFrame) => void): () => void;
		onModelCatalogUpdate(callback: (frame: ModelCatalogUpdateFrame) => void): () => void;
		onSubagentFrame(callback: (frame: SubagentFrame) => void): () => void;
		onCommandsUpdate(callback: (commands: AvailableCommand[]) => void): () => void;
		onConfigUpdate(callback: (payload: ConfigUpdateFrame) => void): () => void;
		onPromptResult(callback: (frame: PromptResultFrame) => void): () => void;
		onCommandOutput(callback: (frame: CommandOutputFrame) => void): () => void;
		onSessionInfoUpdate(callback: (frame: SessionInfoUpdateFrame) => void): () => void;
		onExtensionError(callback: (frame: ExtensionErrorFrame) => void): () => void;
		/** Full-stream variants keep the originating visible tab id. */
		onTabBatch(callback: (events: AgentSessionEvent[], tabId: string) => void): () => void;
		onTabSidecarStatus(callback: (status: IpcSidecarStatusPayload, tabId: string) => void): () => void;
		onTabSubagentFrame(callback: (frame: SubagentFrame, tabId: string) => void): () => void;
		onTabBtwFrame(callback: (frame: RpcBtwFrame, tabId: string) => void): () => void;
		onTabDictationFrame(callback: (frame: RpcDictationFrame, tabId: string) => void): () => void;
		onTabModelCatalogUpdate(callback: (frame: ModelCatalogUpdateFrame, tabId: string) => void): () => void;
		onTabCommandsUpdate(callback: (commands: AvailableCommand[], tabId: string) => void): () => void;
		onTabConfigUpdate(callback: (payload: ConfigUpdateFrame, tabId: string) => void): () => void;
		onTabPromptResult(callback: (frame: PromptResultFrame, tabId: string) => void): () => void;
		onTabCommandOutput(callback: (frame: CommandOutputFrame, tabId: string) => void): () => void;
		onTabSessionInfoUpdate(callback: (frame: SessionInfoUpdateFrame, tabId: string) => void): () => void;
		onTabExtensionError(callback: (frame: ExtensionErrorFrame, tabId: string) => void): () => void;
		onSessionsChanged(callback: () => void): () => void;
		onMemoryChanged(callback: (change: IpcMemoryChange) => void): () => void;
		onLogBatch(callback: (batch: LogBatch) => void): () => void;
		onLogLines(callback: (lines: string[]) => void): () => void;
		onMenuAction(callback: (action: MenuAction, payload?: MenuActionPayload) => void): () => void;
		/** Links opened before this call reach the callback too. */
		onDeepLink(callback: (link: DeepLinkPayload) => void): () => void;
		onUpdaterStatus(callback: (status: UpdateStatus) => void): () => void;
		onTerminalFrame(callback: (payload: IpcTerminalFramePayload) => void): () => void;
		onBrowserState(callback: (state: IpcBrowserState) => void): () => void;
		onBrowserKey(callback: (payload: IpcBrowserKeyPayload) => void): () => void;
	};
	browser: {
		getState(tabId: string): Promise<IpcBrowserState | null>;
		open(tabId: string, url: string): Promise<IpcBrowserState | null>;
		action(payload: IpcBrowserActionPayload): Promise<IpcBrowserState | null>;
		setViewport(payload: IpcBrowserViewportPayload): void;
		capture(tabId: string): Promise<string | null>;
		/** Fire-and-forget: the chords the app keymap dispatches. */
		setShortcuts(chords: string[]): void;
	};
	updater: {
		check(): Promise<UpdateStatus>;
		download(): Promise<UpdateStatus>;
		apply(): Promise<void>;
		getStatus(): Promise<UpdateStatus>;
		version(): Promise<string>;
	};
	ui: {
		respondExtensionUi(response: ExtensionUIResponse): void;
		sendHostToolResult(result: HostToolResult): void;
		sendHostToolUpdate(update: HostToolUpdate): void;
		sendHostUriResult(result: HostUriResult): void;
	};
	/** Scheduled tasks (plan/23), owned by the main-process scheduler. */
	scheduler: {
		snapshot(): Promise<SchedulerSnapshot>;
		validate(draft: TaskDraft, editingId?: string): Promise<DraftProblem[]>;
		create(draft: TaskDraft): Promise<TaskSaveResult>;
		update(taskId: string, config: TaskConfig): Promise<TaskSaveResult>;
		setEnabled(taskId: string, enabled: boolean): Promise<TaskSaveResult>;
		archive(taskId: string, cancelLive: boolean): Promise<void>;
		/** Permanently delete an archived task with its runs, sessions and branches. */
		remove(taskId: string): Promise<boolean>;
		runNow(taskId: string): Promise<TaskRun | null>;
		cancelRun(runId: string): Promise<boolean>;
		review(runId: string, decision: "accepted" | "rejected", note?: string): Promise<TaskRun | null>;
		setPaused(paused: boolean): Promise<void>;
		setLimits(patch: Partial<Pick<SchedulerLimits, "maxConcurrentRuns" | "retainDays">>): Promise<void>;
		insights(periodDays: number, taskId?: string): Promise<SchedulerInsights>;
		getRun(runId: string): Promise<TaskRun | null>;
		taskRuns(taskId: string): Promise<TaskRun[]>;
		revisions(taskId: string): Promise<TaskRevision[]>;
		onSnapshot(callback: (snapshot: SchedulerSnapshot) => void): () => void;
		onProgress(callback: (runId: string, progress: RunProgress) => void): () => void;
		onOpen(callback: (target: SchedulerOpenTarget) => void): () => void;
		/** Finished runs worth a look, newest first, with their read state. */
		notices(): Promise<TaskNotice[]>;
		/** Mark these notices read, or all of them when `ids` is omitted. */
		markNoticesRead(ids?: string[]): Promise<void>;
		onNotices(callback: (notices: TaskNotice[]) => void): () => void;
	};
	sessions: {
		list(scope: "local" | "global"): Promise<SessionInfo[]>;
		delete(sessionPath: string): Promise<void>;
		rename(sessionPath: string, name: string): Promise<void>;
		/** Read-only transcript fallback when the session's workspace directory is missing and sidecar cannot boot (UX-B02). */
		readOffline(sessionPath: string): Promise<IpcOfflineSessionReadResult>;
		search(query: string, scope: "local" | "global"): Promise<SessionContentMatch[]>;
		/** Message-level search over user and assistant text; `cwd` limits it to one project. */
		searchConversations(
			query: string,
			cwd?: string | null,
			options?: ConversationSearchQueryOptions,
		): Promise<ConversationSearchResponse>;
		/**
		 * Open a session (or a fresh project window) in a new parallel window.
		 * False at the cap. When `sessionPath` is already attached to a tab,
		 * the owner window is focused instead of spawning (F-OWN) and the
		 * call resolves true — the session is foregrounded either way.
		 */
		openInNewWindow(payload: IpcSessionOpenNewWindowPayload): Promise<boolean>;
		/** One-shot: the session this window was opened to display, if any. */
		consumePendingOpen(): Promise<string | null>;
	};
	tabs: {
		/** The calling window's tabs in acquisition order (boot reconciliation). */
		list(): Promise<IpcTabInfo[]>;
		/**
		 * Spawn a background tab bound to this window. Null at the pool cap.
		 * When `sessionPath` is already attached to a tab, resolves with
		 * `{ tabId: null, ownerTabId, ownerWinId }` instead of spawning (F-OWN).
		 */
		spawn(payload: IpcSpawnTabPayload): Promise<IpcSpawnTabResult | null>;
		/** Release a tab's sidecar. False when the tab is unknown or foreign. */
		close(tabId: string): Promise<boolean>;
		/** Move full event forwarding to this tab. False when unknown or foreign. */
		setActive(tabId: string): Promise<boolean>;
		/** Set the focused tab plus the one or two tabs rendered by the window, and its split pairs. */
		setView(
			focusedTabId: string,
			visibleTabIds: string[],
			groups?: IpcTabGroup[],
			folderId?: string,
		): Promise<boolean>;
		/** Reorder this window's tabs. False when the window has none. */
		setOrder(tabIds: string[]): Promise<boolean>;
		/** The tab/window currently attached to a session file, if any (F-OWN). */
		getSessionOwner(sessionPath: string): Promise<IpcSessionOwner | null>;
	};
	stats: {
		fetch(path: string, params?: Record<string, string>): Promise<unknown>;
		/** Base URL of the bundled stats dashboard (null while the server is down). */
		url(): Promise<IpcStatsUrlResult>;
	};
	bench: {
		run(options: IpcBenchmarkRunOptions): Promise<IpcBenchmarkRunResult>;
		abort(): Promise<boolean>;
	};
	system: {
		info(): Promise<SystemInfo>;
		gpuStatus(): Promise<GpuFallbackStatus>;
		reenableGpu(): Promise<{ restarted: boolean }>;
		openExternal(url: string): Promise<void>;
		fetchRemoteImage(url: string): Promise<string | null>;
		/** Open a file in the system editor; relative paths resolve against the workspace. */
		openPath(path: string): Promise<IpcOpenPathResult>;
		/** Resolve paths like fs reads do (tab workspace for relative ones); null for paths that do not exist. */
		resolvePaths(paths: string[], tabId?: string): Promise<Array<IpcResolvedPath | null>>;
		/** Show a file or folder in the system file manager. */
		revealPath(path: string): Promise<IpcOpenPathResult>;
		showSaveDialog(defaultPath?: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null>;
		saveTextFile(options: {
			defaultPath: string;
			filters?: { name: string; extensions: string[] }[];
			content: string;
		}): Promise<{ saved: boolean; path?: string; error?: string }>;
		exportPdf(options: {
			defaultPath: string;
			html: string;
		}): Promise<{ saved: boolean; path?: string; error?: string }>;
		showOpenDialog(
			filters?: { name: string; extensions: string[] }[],
			options?: { directory?: boolean; single?: boolean },
		): Promise<string[] | null>;
		/** List executable shells detected on the host machine (#157). */
		listTerminalShells(): Promise<TerminalShellOption[]>;
		clipboardRead(): Promise<string>;
		/** Write a finished recording blob to the user-picked path. */
		recorderSave(path: string, data: ArrayBuffer): Promise<{ ok: boolean; error?: string }>;
		notify(title: string, body?: string, options?: { dedupeKey?: string; route?: BotOpenTarget }): void;
	};
	themes: {
		list(): Promise<IpcCustomThemes>;
		openFolder(): Promise<IpcOpenPathResult>;
		save(request: IpcSaveCustomThemeRequest): Promise<IpcSaveCustomThemeResult>;
		/** Moves the file to the trash. */
		delete(fileName: string): Promise<IpcDeleteCustomThemeResult>;
		onChanged(callback: (themes: IpcCustomThemes) => void): () => void;
	};
	prefs: {
		get(key?: string): Promise<unknown>;
		set(key: string, value: unknown): Promise<void>;
		/** Atomically read-merge-write sidebar preferences in Main and broadcast to peer windows (UX-B01). */
		patchSidebar(patch: IpcSidebarPrefsPatch): Promise<IpcSidebarPrefsBlob>;
		onLanguageChanged(callback: (language: Language) => void): () => void;
		/** Fires in every window after any window saves shortcut changes. */
		onKeymapChanged(callback: () => void): () => void;
		/** Fires in every peer window after any window mutates sidebar preferences (UX-B01). */
		onSidebarPrefsChanged(callback: (blob: IpcSidebarPrefsBlob) => void): () => void;
		windowToggleStatus(): Promise<IpcWindowToggleStatus>;
		screenAskShortcutStatus(): Promise<IpcWindowToggleStatus>;
		/** Report the keyboard layout in use: code → the character its key types unshifted. */
		setKeyboardLayout(layout: Record<string, string>): Promise<void>;
		updateLaunchProfile(cwd: string, patch: Partial<LaunchProfile>): Promise<LaunchProfile>;
	};
	settingsTransfer: {
		export(request: SettingsTransferExportRequest): Promise<SettingsTransferExportResult>;
		pickImport(): Promise<SettingsTransferPreview | null>;
		applyImport(request: SettingsTransferImportApplyRequest): Promise<SettingsTransferMainApplyResult>;
	};
	sidecar: {
		restart(payload?: IpcSidecarRestartPayload): Promise<void>;
		selectProject(): Promise<string | null>;
		setProject(cwd: string): Promise<boolean>;
		defaultWorkspace(): Promise<string>;
		getStatus(): Promise<IpcSidecarStatusPayload>;
		getProxyWarnings(): Promise<DroppedProxy[]>;
	};
	tray: {
		pushState(state: TrayState): void;
	};
	progress: {
		set(state: RunProgressState): void;
	};
	models: {
		listProviders(): Promise<CustomProviderView[]>;
		upsertProvider(input: CustomProviderInput): Promise<void>;
		deleteProvider(id: string): Promise<void>;
		getFallbackImageCountBudget(): Promise<number | "off" | null>;
		setFallbackImageCountBudget(value: number | "off" | null): Promise<void>;
		openConfig(): Promise<{ path: string; opened: boolean }>;
		notifyCredentialsChanged?(payload?: IpcNotifyModelsChangedPayload): Promise<void>;
		onChanged?(callback: (payload: ModelsConfigChangedPayload) => void): () => void;
	};
	fs: {
		list(path?: string, maxDepth?: number, maxEntries?: number, tabId?: string): Promise<IpcFsListResult>;
		explore(payload: IpcFsExplorePayload): Promise<IpcFsListResult>;
		openEdit(payload: IpcFsEditPayload): Promise<IpcFsEditResult>;
		saveEdit(payload: IpcFsSaveEditPayload): Promise<IpcFsEditResult>;
		createEntry(payload: { path: string; kind: "file" | "directory"; tabId?: string }): Promise<IpcFsCrudResult>;
		renameEntry(payload: { fromPath: string; toPath: string; tabId?: string }): Promise<IpcFsCrudResult>;
		deleteEntry(payload: { path: string; tabId?: string }): Promise<IpcFsCrudResult>;
		read(path: string, maxBytes?: number, tabId?: string): Promise<IpcFsReadResult>;
		readPlan(payload: IpcFsReadPlanPayload): Promise<IpcFsReadPlanResult>;
		readImage(path: string, tabId?: string): Promise<IpcFsReadImageResult>;
		openVideo(path: string, tabId?: string): Promise<IpcFsOpenVideoResult>;
		releaseVideo(url: string): Promise<void>;
		openAudio(path: string, tabId?: string): Promise<IpcFsOpenAudioResult>;
		releaseAudio(url: string): Promise<void>;
		documentPreview(path: string, thumbnail: boolean, tabId?: string): Promise<DocumentPreviewResult>;
	};
	pluginCatalog: {
		logo(owner: string): Promise<string | null>;
		inspect(payload: IpcPluginInspectPayload): Promise<IpcPluginInspection>;
	};
	editor: {
		openExternal(content: string): Promise<{
			ok: boolean;
			unavailable: boolean;
			text: string | null;
			error?: string;
		}>;
	};
	git: {
		status(tabId?: string): Promise<IpcGitStatusDetailed>;
		stage(paths?: string[], tabId?: string): Promise<IpcGitOpResult>;
		unstage(paths?: string[], tabId?: string): Promise<IpcGitOpResult>;
		discard(targetPath: string, untracked?: boolean, tabId?: string): Promise<IpcGitOpResult>;
		commit(message: string, amend?: boolean, tabId?: string): Promise<IpcGitOpResult>;
		checkout(branch: string, create?: boolean, tabId?: string): Promise<IpcGitOpResult>;
		stash(
			action: "push" | "pop" | "drop",
			options?: { message?: string; ref?: string },
			tabId?: string,
		): Promise<IpcGitOpResult>;
		sync(action: "fetch" | "pull" | "push", tabId?: string): Promise<IpcGitOpResult>;
		revertPatch(patch: string, tabId?: string): Promise<IpcGitOpResult>;
	};
	templates: {
		list(tabId?: string): Promise<IpcPromptTemplate[]>;
		save(
			payload: IpcPromptTemplateSavePayload,
			tabId?: string,
		): Promise<{ ok: boolean; template?: IpcPromptTemplate; error?: string }>;
		remove(scope: "user" | "project", name: string, tabId?: string): Promise<{ ok: boolean; error?: string }>;
	};
	pr: {
		comments(prNumber: number, tabId?: string, repo?: string): Promise<IpcPrCommentsResult>;
		review(
			prNumber: number,
			action: "approve" | "request-changes" | "comment",
			body: string,
			tabId?: string,
			repo?: string,
		): Promise<IpcPrActionResult>;
		merge(
			prNumber: number,
			method: "merge" | "squash" | "rebase",
			tabId?: string,
			repo?: string,
		): Promise<IpcPrActionResult>;
	};
	checkpoints: {
		capture(
			sessionKey: string,
			options: { label: string; entryId?: string; paths?: string[] },
			tabId?: string,
		): Promise<IpcCheckpointSummary | null>;
		bindEntry(sessionKey: string, checkpointId: string, entryId: string, tabId?: string): Promise<boolean>;
		list(sessionKey: string, tabId?: string): Promise<IpcCheckpointSummary[]>;
		restore(sessionKey: string, checkpointId: string, tabId?: string): Promise<IpcGitOpResult>;
	};
	quickLauncher: {
		toggle(): Promise<void>;
		submit(payload: { prompt: string; cwd?: string; autoSend?: boolean }): Promise<void>;
	};
	screenAsk?: {
		open(): Promise<void>;
		claimCapture(token: string): Promise<ScreenAskCapturePayload | null>;
		claimPendingToken(): Promise<{ token: string } | null>;
		dock(): Promise<void>;
		dismiss(): Promise<void>;
		openPrivacySettings(): Promise<void>;
		submitToCoding(payload: {
			prompt: string;
			imageBase64: string;
			mimeType?: string;
			autoSend?: boolean;
		}): Promise<void>;
		openBotInMain(target: string | { id: string; hostMode?: "local" | "remote"; hostId?: string }): Promise<void>;
		onCaptureReady(callback: (payload: { token: string }) => void): () => void;
		onReset(callback: () => void): () => void;
	};
}
