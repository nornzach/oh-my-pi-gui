/**
 * Declarative Single-Source Bot & Screen Ask IPC Contract (M14).
 *
 * Maps every Bot, Bot-Host, and Screen Ask IPC command & event key in `IPC_COMMANDS` /
 * `IPC_EVENTS` to its canonical channel string, preload namespace/method, AND compile-time
 * argument + result signatures (`BotIpcInvokeArgsMap`, `BotIpcInvokeResultMap`,
 * `BotIpcPreloadSignature<K>`, `BotIpcHandlerSignature<K>`).
 *
 * Enforced bidirectionally by:
 * 1. TypeScript (`satisfies` against `keyof typeof IPC_COMMANDS` / `keyof typeof IPC_EVENTS`,
 *    exact key parity assertions against `BotIpcInvokeContract` / `BotIpcEventPayloadMap`,
 *    and typed preload/handler signature helpers).
 * 2. Static & runtime coverage tests in `src/main/ipc-contract-coverage.test.ts` validating
 *    that every contract entry is registered in `src/main/ipc.ts`, exposed in
 *    `src/preload/index.ts`, and has zero orphan/duplicate channels.
 */
import type {
	ActivitySourceHealth,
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
	BotOpenLoop,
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
	CompanionBridgeStatus,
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
import type { CompanionBrainConflict } from "./companion-bridge-protocol";
import {
	type ActivityDigest,
	type BotHostCredential,
	type BotOpenTarget,
	type ChannelStatusSnapshot,
	IPC_COMMANDS,
	IPC_EVENTS,
	type IpcWindowToggleStatus,
	type ScreenAskCapturePayload,
} from "./ipc-types";

export type BotIpcCommandKey = Extract<
	keyof typeof IPC_COMMANDS,
	`BOTS_${string}` | `BOT_HOST_${string}` | `SCREEN_ASK_${string}` | "PREFS_SCREEN_ASK_SHORTCUT_STATUS"
>;

export type BotIpcEventKey = Extract<
	keyof typeof IPC_EVENTS,
	`BOT_${string}` | `BOTS_${string}` | `SCREEN_ASK_${string}`
>;

export interface BotIpcCommandSpec {
	readonly channel: string;
	readonly namespace: "bots" | "botHost" | "screenAsk" | "prefs";
	readonly method?: string;
}

export interface BotIpcEventSpec {
	readonly channel: string;
	readonly namespace: "bots" | "screenAsk";
	readonly method?: string;
}

export const BOT_IPC_COMMANDS = {
	// Screen Ask
	PREFS_SCREEN_ASK_SHORTCUT_STATUS: {
		channel: IPC_COMMANDS.PREFS_SCREEN_ASK_SHORTCUT_STATUS,
		namespace: "prefs",
		method: "screenAskShortcutStatus",
	},
	SCREEN_ASK_OPEN: { channel: IPC_COMMANDS.SCREEN_ASK_OPEN, namespace: "screenAsk", method: "open" },
	SCREEN_ASK_CLAIM_CAPTURE: {
		channel: IPC_COMMANDS.SCREEN_ASK_CLAIM_CAPTURE,
		namespace: "screenAsk",
		method: "claimCapture",
	},
	SCREEN_ASK_CLAIM_PENDING: {
		channel: IPC_COMMANDS.SCREEN_ASK_CLAIM_PENDING,
		namespace: "screenAsk",
		method: "claimPendingToken",
	},
	SCREEN_ASK_DOCK: { channel: IPC_COMMANDS.SCREEN_ASK_DOCK, namespace: "screenAsk", method: "dock" },
	SCREEN_ASK_DISMISS: { channel: IPC_COMMANDS.SCREEN_ASK_DISMISS, namespace: "screenAsk", method: "dismiss" },
	SCREEN_ASK_OPEN_PRIVACY: {
		channel: IPC_COMMANDS.SCREEN_ASK_OPEN_PRIVACY,
		namespace: "screenAsk",
		method: "openPrivacySettings",
	},
	SCREEN_ASK_SUBMIT_CODING: {
		channel: IPC_COMMANDS.SCREEN_ASK_SUBMIT_CODING,
		namespace: "screenAsk",
		method: "submitToCoding",
	},
	SCREEN_ASK_OPEN_BOT: {
		channel: IPC_COMMANDS.SCREEN_ASK_OPEN_BOT,
		namespace: "screenAsk",
		method: "openBotInMain",
	},

	// Bot Host Credentials & Saved Hosts
	BOT_HOST_CREDENTIAL_GET: {
		channel: IPC_COMMANDS.BOT_HOST_CREDENTIAL_GET,
		namespace: "botHost",
		method: "getCredential",
	},
	BOT_HOST_CREDENTIAL_SET: {
		channel: IPC_COMMANDS.BOT_HOST_CREDENTIAL_SET,
		namespace: "botHost",
		method: "setCredential",
	},
	BOT_HOST_CREDENTIAL_CLEAR: {
		channel: IPC_COMMANDS.BOT_HOST_CREDENTIAL_CLEAR,
		namespace: "botHost",
		method: "clearCredential",
	},
	BOT_HOST_SAVED_LIST: { channel: IPC_COMMANDS.BOT_HOST_SAVED_LIST, namespace: "botHost", method: "listSavedHosts" },
	BOT_HOST_SAVED_SELECT: {
		channel: IPC_COMMANDS.BOT_HOST_SAVED_SELECT,
		namespace: "botHost",
		method: "selectSavedHost",
	},
	BOT_HOST_SAVED_UPDATE: {
		channel: IPC_COMMANDS.BOT_HOST_SAVED_UPDATE,
		namespace: "botHost",
		method: "updateSavedHost",
	},
	BOT_HOST_SAVED_REMOVE: {
		channel: IPC_COMMANDS.BOT_HOST_SAVED_REMOVE,
		namespace: "botHost",
		method: "removeSavedHost",
	},
	BOT_HOST_LINK_COMPANION: {
		channel: IPC_COMMANDS.BOT_HOST_LINK_COMPANION,
		namespace: "botHost",
		method: "linkCompanion",
	},

	// Local Bots Core, Branches, Aside, Queue Controls, Waits, MCP
	BOTS_LOCAL_BOOTSTRAP: { channel: IPC_COMMANDS.BOTS_LOCAL_BOOTSTRAP, namespace: "bots", method: "bootstrap" },
	BOTS_LOCAL_CREATE_BOT: { channel: IPC_COMMANDS.BOTS_LOCAL_CREATE_BOT, namespace: "bots", method: "createBot" },
	BOTS_LOCAL_UPDATE_BOT: { channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_BOT, namespace: "bots", method: "updateBot" },
	BOTS_LOCAL_DELETE_BOT: { channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_BOT, namespace: "bots", method: "deleteBot" },
	BOTS_LOCAL_STOP_BOT: { channel: IPC_COMMANDS.BOTS_LOCAL_STOP_BOT, namespace: "bots", method: "stopBot" },
	BOTS_LOCAL_START_BOT: { channel: IPC_COMMANDS.BOTS_LOCAL_START_BOT, namespace: "bots", method: "startBot" },
	BOTS_LOCAL_CLONE_BOT: { channel: IPC_COMMANDS.BOTS_LOCAL_CLONE_BOT, namespace: "bots", method: "cloneBot" },
	BOTS_LOCAL_STOP_ALL_BOTS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_STOP_ALL_BOTS,
		namespace: "bots",
		method: "stopAllBots",
	},
	BOTS_LOCAL_BULK_RETIRE_BOTS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_BULK_RETIRE_BOTS,
		namespace: "bots",
		method: "bulkRetireBots",
	},
	BOTS_LOCAL_SEND_MESSAGE: { channel: IPC_COMMANDS.BOTS_LOCAL_SEND_MESSAGE, namespace: "bots", method: "sendMessage" },
	BOTS_LOCAL_LOAD_MESSAGES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LOAD_MESSAGES,
		namespace: "bots",
		method: "loadMessages",
	},
	BOTS_LOCAL_DELETE_MESSAGE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_MESSAGE,
		namespace: "bots",
		method: "deleteMessage",
	},
	BOTS_LOCAL_RESET_SESSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RESET_SESSION,
		namespace: "bots",
		method: "resetSession",
	},
	BOTS_LOCAL_COMPACT_CONTEXT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_COMPACT_CONTEXT,
		namespace: "bots",
		method: "compactContext",
	},
	BOTS_LOCAL_ASK_ASIDE: { channel: IPC_COMMANDS.BOTS_LOCAL_ASK_ASIDE, namespace: "bots", method: "askAside" },
	BOTS_LOCAL_CANCEL_ASIDE: { channel: IPC_COMMANDS.BOTS_LOCAL_CANCEL_ASIDE, namespace: "bots", method: "cancelAside" },
	BOTS_LOCAL_LIST_THREADS: { channel: IPC_COMMANDS.BOTS_LOCAL_LIST_THREADS, namespace: "bots", method: "listThreads" },
	BOTS_LOCAL_CREATE_BRANCH: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CREATE_BRANCH,
		namespace: "bots",
		method: "createBranch",
	},
	BOTS_LOCAL_UPDATE_THREAD: {
		channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_THREAD,
		namespace: "bots",
		method: "updateThread",
	},
	BOTS_LOCAL_DELETE_THREAD: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_THREAD,
		namespace: "bots",
		method: "deleteThread",
	},
	BOTS_LOCAL_CREATE_ROUTINE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CREATE_ROUTINE,
		namespace: "bots",
		method: "createRoutine",
	},
	BOTS_LOCAL_UPDATE_ROUTINE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_ROUTINE,
		namespace: "bots",
		method: "updateRoutine",
	},
	BOTS_LOCAL_DELETE_ROUTINE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_ROUTINE,
		namespace: "bots",
		method: "deleteRoutine",
	},
	BOTS_LOCAL_TOGGLE_ROUTINE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TOGGLE_ROUTINE,
		namespace: "bots",
		method: "toggleRoutine",
	},
	BOTS_LOCAL_RUN_ROUTINE: { channel: IPC_COMMANDS.BOTS_LOCAL_RUN_ROUTINE, namespace: "bots", method: "runRoutine" },
	BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL,
		namespace: "bots",
		method: "resolveRoutineProposal",
	},
	BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL,
		namespace: "bots",
		method: "undoRoutineProposal",
	},
	BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS,
		namespace: "bots",
		method: "updateWorkspaceSettings",
	},
	BOTS_LOCAL_CANCEL_RUN: { channel: IPC_COMMANDS.BOTS_LOCAL_CANCEL_RUN, namespace: "bots", method: "cancelRun" },
	BOTS_LOCAL_STEER_RUN: { channel: IPC_COMMANDS.BOTS_LOCAL_STEER_RUN, namespace: "bots", method: "steerRun" },
	BOTS_LOCAL_EDIT_QUEUED_RUN: {
		channel: IPC_COMMANDS.BOTS_LOCAL_EDIT_QUEUED_RUN,
		namespace: "bots",
		method: "editQueuedRun",
	},
	BOTS_LOCAL_REORDER_QUEUED_RUNS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_REORDER_QUEUED_RUNS,
		namespace: "bots",
		method: "reorderQueuedRuns",
	},
	BOTS_LOCAL_FORK_QUEUED_RUN: {
		channel: IPC_COMMANDS.BOTS_LOCAL_FORK_QUEUED_RUN,
		namespace: "bots",
		method: "forkQueuedRunToBranch",
	},
	BOTS_LOCAL_RESOLVE_APPROVAL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RESOLVE_APPROVAL,
		namespace: "bots",
		method: "resolveApproval",
	},
	BOTS_LOCAL_TAKEOVER: { channel: IPC_COMMANDS.BOTS_LOCAL_TAKEOVER, namespace: "bots", method: "takeover" },
	BOTS_LOCAL_RELEASE: { channel: IPC_COMMANDS.BOTS_LOCAL_RELEASE, namespace: "bots", method: "release" },
	BOTS_LOCAL_LIST_FILES: { channel: IPC_COMMANDS.BOTS_LOCAL_LIST_FILES, namespace: "bots", method: "listFiles" },
	BOTS_LOCAL_READ_FILE: { channel: IPC_COMMANDS.BOTS_LOCAL_READ_FILE, namespace: "bots", method: "readFile" },
	BOTS_LOCAL_READ_FILE_BYTES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_READ_FILE_BYTES,
		namespace: "bots",
		method: "readFileBytes",
	},
	BOTS_LOCAL_WRITE_FILE: { channel: IPC_COMMANDS.BOTS_LOCAL_WRITE_FILE, namespace: "bots", method: "writeFile" },
	BOTS_LOCAL_DELETE_FILE: { channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_FILE, namespace: "bots", method: "deleteFile" },
	BOTS_LOCAL_MKDIR: { channel: IPC_COMMANDS.BOTS_LOCAL_MKDIR, namespace: "bots", method: "mkdir" },
	BOTS_LOCAL_RENAME_FILE: { channel: IPC_COMMANDS.BOTS_LOCAL_RENAME_FILE, namespace: "bots", method: "renameFile" },
	BOTS_LOCAL_RUN_TERMINAL: { channel: IPC_COMMANDS.BOTS_LOCAL_RUN_TERMINAL, namespace: "bots", method: "runTerminal" },
	BOTS_LOCAL_TERMINAL_OPEN: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TERMINAL_OPEN,
		namespace: "bots",
		method: "openTerminal",
	},
	BOTS_LOCAL_TERMINAL_WRITE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TERMINAL_WRITE,
		namespace: "bots",
		method: "writeTerminal",
	},
	BOTS_LOCAL_TERMINAL_RESIZE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TERMINAL_RESIZE,
		namespace: "bots",
		method: "resizeTerminal",
	},
	BOTS_LOCAL_TERMINAL_CLOSE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TERMINAL_CLOSE,
		namespace: "bots",
		method: "closeTerminal",
	},
	BOTS_LOCAL_CREATE_GROUP: { channel: IPC_COMMANDS.BOTS_LOCAL_CREATE_GROUP, namespace: "bots", method: "createGroup" },
	BOTS_LOCAL_UPDATE_GROUP: { channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_GROUP, namespace: "bots", method: "updateGroup" },
	BOTS_LOCAL_TRANSFER_GROUP_OWNER: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TRANSFER_GROUP_OWNER,
		namespace: "bots",
		method: "transferGroupOwner",
	},
	BOTS_LOCAL_LIST_WAITS: { channel: IPC_COMMANDS.BOTS_LOCAL_LIST_WAITS, namespace: "bots", method: "listWaits" },
	BOTS_LOCAL_CLOSE_WAIT: { channel: IPC_COMMANDS.BOTS_LOCAL_CLOSE_WAIT, namespace: "bots", method: "closeWait" },
	BOTS_LOCAL_WAKE_AGENT_WAIT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WAKE_AGENT_WAIT,
		namespace: "bots",
		method: "wakeAgentWait",
	},
	BOTS_LOCAL_EXTEND_AGENT_WAIT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_EXTEND_AGENT_WAIT,
		namespace: "bots",
		method: "extendAgentWait",
	},
	BOTS_LOCAL_MCP_STATUS: { channel: IPC_COMMANDS.BOTS_LOCAL_MCP_STATUS, namespace: "bots", method: "getMcpStatus" },
	BOTS_LOCAL_MCP_TOGGLE: { channel: IPC_COMMANDS.BOTS_LOCAL_MCP_TOGGLE, namespace: "bots", method: "setMcpEnabled" },
	BOTS_LOCAL_MCP_CREATE_GRANT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MCP_CREATE_GRANT,
		namespace: "bots",
		method: "createMcpGrant",
	},
	BOTS_LOCAL_MCP_UPDATE_GRANT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MCP_UPDATE_GRANT,
		namespace: "bots",
		method: "updateMcpGrant",
	},
	BOTS_LOCAL_MCP_GRANT_LOGS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MCP_GRANT_LOGS,
		namespace: "bots",
		method: "listMcpGrantLogs",
	},
	BOTS_LOCAL_MCP_REVOKE_GRANT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MCP_REVOKE_GRANT,
		namespace: "bots",
		method: "revokeMcpGrant",
	},
	BOTS_LOCAL_MCP_DELETE_GRANT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MCP_DELETE_GRANT,
		namespace: "bots",
		method: "deleteMcpGrant",
	},
	BOTS_LOCAL_DELETE_GROUP: { channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_GROUP, namespace: "bots", method: "deleteGroup" },
	BOTS_LOCAL_SEND_GROUP_MESSAGE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_SEND_GROUP_MESSAGE,
		namespace: "bots",
		method: "sendGroupMessage",
	},
	BOTS_LOCAL_LOAD_GROUP_MESSAGES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LOAD_GROUP_MESSAGES,
		namespace: "bots",
		method: "loadGroupMessages",
	},
	BOTS_LOCAL_CLEAR_GROUP_MESSAGES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CLEAR_GROUP_MESSAGES,
		namespace: "bots",
		method: "clearGroupMessages",
	},
	BOTS_LOCAL_LIST_GROUP_SESSIONS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_GROUP_SESSIONS,
		namespace: "bots",
		method: "listGroupSessions",
	},
	BOTS_LOCAL_START_GROUP_SESSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_START_GROUP_SESSION,
		namespace: "bots",
		method: "startGroupSession",
	},
	BOTS_LOCAL_PAUSE_GROUP_SESSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_PAUSE_GROUP_SESSION,
		namespace: "bots",
		method: "pauseGroupSession",
	},
	BOTS_LOCAL_RESUME_GROUP_SESSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RESUME_GROUP_SESSION,
		namespace: "bots",
		method: "resumeGroupSession",
	},
	BOTS_LOCAL_EXTEND_GROUP_SESSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_EXTEND_GROUP_SESSION,
		namespace: "bots",
		method: "extendGroupSession",
	},
	BOTS_LOCAL_CANCEL_GROUP_SESSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CANCEL_GROUP_SESSION,
		namespace: "bots",
		method: "cancelGroupSession",
	},
	BOTS_LOCAL_ARCHIVE_GROUP: {
		channel: IPC_COMMANDS.BOTS_LOCAL_ARCHIVE_GROUP,
		namespace: "bots",
		method: "archiveGroup",
	},
	BOTS_LOCAL_MARK_READ: { channel: IPC_COMMANDS.BOTS_LOCAL_MARK_READ, namespace: "bots", method: "markRead" },
	BOTS_LOCAL_GET_COMPUTER: { channel: IPC_COMMANDS.BOTS_LOCAL_GET_COMPUTER, namespace: "bots", method: "getComputer" },
	BOTS_LOCAL_GET_STATS: { channel: IPC_COMMANDS.BOTS_LOCAL_GET_STATS, namespace: "bots", method: "getStats" },
	BOTS_LOCAL_LIST_LOGS: { channel: IPC_COMMANDS.BOTS_LOCAL_LIST_LOGS, namespace: "bots", method: "listLogs" },
	BOTS_LOCAL_MEMORY_LIST: { channel: IPC_COMMANDS.BOTS_LOCAL_MEMORY_LIST, namespace: "bots", method: "listMemories" },
	BOTS_LOCAL_MEMORY_ADD: { channel: IPC_COMMANDS.BOTS_LOCAL_MEMORY_ADD, namespace: "bots", method: "addMemory" },
	BOTS_LOCAL_MEMORY_UPDATE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MEMORY_UPDATE,
		namespace: "bots",
		method: "updateMemory",
	},
	BOTS_LOCAL_MEMORY_DELETE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MEMORY_DELETE,
		namespace: "bots",
		method: "deleteMemory",
	},
	BOTS_LOCAL_WATCHES_LIST: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WATCHES_LIST,
		namespace: "bots",
		method: "listFileWatches",
	},
	BOTS_LOCAL_WATCHES_CREATE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WATCHES_CREATE,
		namespace: "bots",
		method: "createFileWatch",
	},
	BOTS_LOCAL_WATCHES_UPDATE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WATCHES_UPDATE,
		namespace: "bots",
		method: "updateFileWatch",
	},
	BOTS_LOCAL_WATCHES_TEST: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WATCHES_TEST,
		namespace: "bots",
		method: "testFileWatch",
	},
	BOTS_LOCAL_WATCHES_DELETE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WATCHES_DELETE,
		namespace: "bots",
		method: "deleteFileWatch",
	},
	BOTS_LOCAL_CONNECTORS_SEARCH: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CONNECTORS_SEARCH,
		namespace: "bots",
		method: "searchConnectors",
	},
	BOTS_LOCAL_CONNECTOR_ACTION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CONNECTOR_ACTION,
		namespace: "bots",
		method: "runConnectorAction",
	},
	BOTS_LOCAL_OAUTH_SUBMIT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_OAUTH_SUBMIT,
		namespace: "bots",
		method: "submitConnectorOAuth",
	},
	BOTS_LOCAL_OAUTH_CANCEL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_OAUTH_CANCEL,
		namespace: "bots",
		method: "cancelConnectorOAuth",
	},
	BOTS_LOCAL_LIST_SKILLS: { channel: IPC_COMMANDS.BOTS_LOCAL_LIST_SKILLS, namespace: "bots", method: "listSkills" },
	BOTS_LOCAL_ANSWER_VIEW_CARD: {
		channel: IPC_COMMANDS.BOTS_LOCAL_ANSWER_VIEW_CARD,
		namespace: "bots",
		method: "answerViewCard",
	},
	BOTS_LOCAL_ANSWER_DELEGATION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_ANSWER_DELEGATION,
		namespace: "bots",
		method: "answerDelegation",
	},
	BOTS_LOCAL_CANCEL_DELEGATION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CANCEL_DELEGATION,
		namespace: "bots",
		method: "cancelDelegation",
	},
	BOTS_LOCAL_RETRY_DELEGATION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RETRY_DELEGATION,
		namespace: "bots",
		method: "retryDelegation",
	},
	BOTS_LOCAL_SEARCH_MESSAGES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_SEARCH_MESSAGES,
		namespace: "bots",
		method: "searchMessages",
	},
	BOTS_LOCAL_EXPORT_MIGRATION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_EXPORT_MIGRATION,
		namespace: "bots",
		method: "exportMigrationBundle",
	},
	BOTS_LOCAL_IMPORT_MIGRATION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_IMPORT_MIGRATION,
		namespace: "bots",
		method: "importMigrationBundle",
	},
	BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED: {
		channel: IPC_COMMANDS.BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED,
		namespace: "bots",
		method: "exportModelAuthSeed",
	},
	BOTS_LOCAL_REFRESH_MODELS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_REFRESH_MODELS,
		namespace: "bots",
		method: "refreshLocalModels",
	},
	BOTS_LOCAL_LIST_BRIEFINGS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_BRIEFINGS,
		namespace: "bots",
		method: "listBriefings",
	},
	BOTS_LOCAL_MARK_BRIEFING_READ: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MARK_BRIEFING_READ,
		namespace: "bots",
		method: "markBriefingRead",
	},
	BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ,
		namespace: "bots",
		method: "markAllBriefingsRead",
	},
	BOTS_LOCAL_RATE_BRIEFING: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RATE_BRIEFING,
		namespace: "bots",
		method: "rateBriefing",
	},
	BOTS_LOCAL_RECORD_BRIEFING_SIGNAL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RECORD_BRIEFING_SIGNAL,
		namespace: "bots",
		method: "recordBriefingSignal",
	},
	BOTS_LOCAL_CURATE_BRIEFING: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CURATE_BRIEFING,
		namespace: "bots",
		method: "curateBriefing",
	},
	BOTS_LOCAL_GENERATE_BRIEFING_AUDIO: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GENERATE_BRIEFING_AUDIO,
		namespace: "bots",
		method: "generateBriefingAudio",
	},
	BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH,
		namespace: "bots",
		method: "mergeSpeculativeBranch",
	},
	BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH,
		namespace: "bots",
		method: "discardSpeculativeBranch",
	},
	BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF: {
		channel: IPC_COMMANDS.BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF,
		namespace: "bots",
		method: "getBriefingSpeculativeDiff",
	},
	BOTS_LOCAL_LIST_OPEN_LOOPS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_OPEN_LOOPS,
		namespace: "bots",
		method: "listOpenLoops",
	},
	BOTS_LOCAL_CREATE_OPEN_LOOP: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CREATE_OPEN_LOOP,
		namespace: "bots",
		method: "createOpenLoop",
	},
	BOTS_LOCAL_UPDATE_OPEN_LOOP: {
		channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_OPEN_LOOP,
		namespace: "bots",
		method: "updateOpenLoop",
	},
	BOTS_LOCAL_LIST_DEFERRED_APPROVALS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_DEFERRED_APPROVALS,
		namespace: "bots",
		method: "listDeferredApprovals",
	},
	BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL,
		namespace: "bots",
		method: "resolveDeferredApproval",
	},
	BOTS_LOCAL_LIST_USAGE_RUNS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_USAGE_RUNS,
		namespace: "bots",
		method: "listUsageRuns",
	},
	BOTS_LOCAL_LIST_HUMAN_REQUESTS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_HUMAN_REQUESTS,
		namespace: "bots",
		method: "listHumanRequests",
	},
	BOTS_LOCAL_FULFILL_HUMAN_REQUEST: {
		channel: IPC_COMMANDS.BOTS_LOCAL_FULFILL_HUMAN_REQUEST,
		namespace: "bots",
		method: "fulfillHumanRequest",
	},
	BOTS_LOCAL_DECLINE_HUMAN_REQUEST: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DECLINE_HUMAN_REQUEST,
		namespace: "bots",
		method: "declineHumanRequest",
	},
	BOTS_LOCAL_LIST_VAULT_SECRETS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_VAULT_SECRETS,
		namespace: "bots",
		method: "listVaultSecrets",
	},
	BOTS_LOCAL_SET_VAULT_SECRET: {
		channel: IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_SECRET,
		namespace: "bots",
		method: "setVaultSecret",
	},
	BOTS_LOCAL_VAULT_UPDATE_META: {
		channel: IPC_COMMANDS.BOTS_LOCAL_VAULT_UPDATE_META,
		namespace: "bots",
		method: "updateVaultSecretMeta",
	},
	BOTS_LOCAL_DELETE_VAULT_SECRET: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DELETE_VAULT_SECRET,
		namespace: "bots",
		method: "deleteVaultSecret",
	},
	BOTS_LOCAL_GET_VAULT_PROVIDERS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GET_VAULT_PROVIDERS,
		namespace: "bots",
		method: "getExternalVaultProviders",
	},
	BOTS_LOCAL_SET_VAULT_PROVIDER: {
		channel: IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_PROVIDER,
		namespace: "bots",
		method: "setExternalVaultProvider",
	},
	BOTS_LOCAL_RUN_DOCTOR: {
		channel: IPC_COMMANDS.BOTS_LOCAL_RUN_DOCTOR,
		namespace: "bots",
		method: "runDoctor",
	},
	BOTS_LOCAL_DOCTOR_HEAL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DOCTOR_HEAL,
		namespace: "bots",
		method: "runDoctorHeal",
	},
	BOTS_LOCAL_MANAGE_EXTENSION: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MANAGE_EXTENSION,
		namespace: "bots",
		method: "manageSelfExtension",
	},
	BOTS_LOCAL_MANAGE_LAB_SERVICE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_MANAGE_LAB_SERVICE,
		namespace: "bots",
		method: "manageBotLabService",
	},
	BOTS_LOCAL_LIST_BRAIN_FILES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_FILES,
		namespace: "bots",
		method: "listBrainFiles",
	},
	BOTS_LOCAL_READ_BRAIN_FILE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_READ_BRAIN_FILE,
		namespace: "bots",
		method: "readBrainFile",
	},
	BOTS_LOCAL_WRITE_BRAIN_FILE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_WRITE_BRAIN_FILE,
		namespace: "bots",
		method: "writeBrainFile",
	},
	BOTS_LOCAL_LIST_BRAIN_COMMITS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_COMMITS,
		namespace: "bots",
		method: "listBrainCommits",
	},
	BOTS_LOCAL_DIFF_BRAIN_COMMIT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_DIFF_BRAIN_COMMIT,
		namespace: "bots",
		method: "diffBrainCommit",
	},
	BOTS_LOCAL_REVERT_BRAIN_COMMIT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_REVERT_BRAIN_COMMIT,
		namespace: "bots",
		method: "revertBrainCommit",
	},
	BOTS_LOCAL_GET_EXECUTIVE_SETTINGS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GET_EXECUTIVE_SETTINGS,
		namespace: "bots",
		method: "getExecutiveSettings",
	},
	BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS,
		namespace: "bots",
		method: "updateExecutiveSettings",
	},
	BOTS_LOCAL_GET_ACTIVITY_HEALTH: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GET_ACTIVITY_HEALTH,
		namespace: "bots",
		method: "getActivityHealth",
	},
	BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT,
		namespace: "bots",
		method: "getAutonomySnapshot",
	},
	BOTS_LOCAL_QUERY_ACTIVITY_DIGEST: {
		channel: IPC_COMMANDS.BOTS_LOCAL_QUERY_ACTIVITY_DIGEST,
		namespace: "bots",
		method: "queryActivityDigest",
	},
	BOTS_LOCAL_TEST_MESSAGING_CHANNEL: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TEST_MESSAGING_CHANNEL,
		namespace: "bots",
		method: "testMessagingChannel",
	},
	BOTS_LOCAL_GET_CHANNEL_STATUSES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GET_CHANNEL_STATUSES,
		namespace: "bots",
		method: "getChannelStatuses",
	},
	BOTS_LOCAL_LIST_COMPANION_NODES: {
		channel: IPC_COMMANDS.BOTS_LOCAL_LIST_COMPANION_NODES,
		namespace: "bots",
		method: "listCompanionNodes",
	},
	BOTS_LOCAL_GET_COMPANION_STATUS: {
		channel: IPC_COMMANDS.BOTS_LOCAL_GET_COMPANION_STATUS,
		namespace: "bots",
		method: "getCompanionStatus",
	},
	BOTS_LOCAL_CONNECT_COMPANION_BRIDGE: {
		channel: IPC_COMMANDS.BOTS_LOCAL_CONNECT_COMPANION_BRIDGE,
		namespace: "bots",
		method: "connectCompanionBridge",
	},
	BOTS_LOCAL_SYNC_COMPANION_NOW: {
		channel: IPC_COMMANDS.BOTS_LOCAL_SYNC_COMPANION_NOW,
		namespace: "bots",
		method: "syncCompanionNow",
	},
	BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK: {
		channel: IPC_COMMANDS.BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK,
		namespace: "bots",
		method: "triggerBackgroundTrack",
	},
	BOTS_CONSUME_PENDING_OPEN_TARGET: {
		channel: IPC_COMMANDS.BOTS_CONSUME_PENDING_OPEN_TARGET,
		namespace: "bots",
		method: "consumePendingOpenTarget",
	},

	// Docker & Remote Deployment
	BOTS_DOCKER_STATUS: { channel: IPC_COMMANDS.BOTS_DOCKER_STATUS, namespace: "bots", method: "dockerStatus" },
	BOTS_DOCKER_START: { channel: IPC_COMMANDS.BOTS_DOCKER_START, namespace: "bots", method: "dockerStart" },
	BOTS_DOCKER_STOP: { channel: IPC_COMMANDS.BOTS_DOCKER_STOP, namespace: "bots", method: "dockerStop" },
	BOTS_REMOTE_PREFLIGHT: { channel: IPC_COMMANDS.BOTS_REMOTE_PREFLIGHT, namespace: "bots", method: "preflightRemote" },
	BOTS_REMOTE_DEPLOY: { channel: IPC_COMMANDS.BOTS_REMOTE_DEPLOY, namespace: "bots", method: "deployRemote" },
	BOTS_REMOTE_DEPLOY_CANCEL: {
		channel: IPC_COMMANDS.BOTS_REMOTE_DEPLOY_CANCEL,
		namespace: "bots",
		method: "cancelRemoteDeploy",
	},
} as const satisfies Record<BotIpcCommandKey, BotIpcCommandSpec>;

export const BOT_IPC_EVENTS = {
	BOT_EVENT: { channel: IPC_EVENTS.BOT_EVENT, namespace: "bots", method: "onEvent" },
	BOTS_LOCAL_TERMINAL_EVENT: {
		channel: IPC_EVENTS.BOTS_LOCAL_TERMINAL_EVENT,
		namespace: "bots",
		method: "onTerminalEvent",
	},
	BOT_OPEN_TARGET: { channel: IPC_EVENTS.BOT_OPEN_TARGET, namespace: "bots", method: "onOpenTarget" },
	BOT_DEPLOY_PROGRESS: { channel: IPC_EVENTS.BOT_DEPLOY_PROGRESS, namespace: "bots", method: "onDeployProgress" },
	SCREEN_ASK_CAPTURE_READY: {
		channel: IPC_EVENTS.SCREEN_ASK_CAPTURE_READY,
		namespace: "screenAsk",
		method: "onCaptureReady",
	},
	SCREEN_ASK_RESET: { channel: IPC_EVENTS.SCREEN_ASK_RESET, namespace: "screenAsk", method: "onReset" },
} as const satisfies Record<BotIpcEventKey, BotIpcEventSpec>;

export const BOT_IPC_CONTRACT = {
	commands: BOT_IPC_COMMANDS,
	events: BOT_IPC_EVENTS,
} as const;

/**
 * Staged single-source channel & contract shape for `cancelDelegation`.
 *
 * `BOT_IPC_COMMANDS` / `BotIpcInvokeContract` enforce strict 4-way compile-time & test parity
 * with `IPC_COMMANDS` (`src/shared/ipc-types.ts`), `src/main/ipc.ts`, and `src/preload/index.ts`
 * (`BOT_IPC_CONTRACT_PARITY_VERIFIED` + `src/main/ipc-contract-coverage.test.ts`). Wire
 * `BOTS_LOCAL_CANCEL_DELEGATION` into all four files atomically when registering the handler.
 */
export const BOT_LOCAL_CANCEL_DELEGATION_CHANNEL = "bots:local-cancel-delegation" as const;

export const BOT_LOCAL_CANCEL_DELEGATION_SPEC = {
	channel: BOT_LOCAL_CANCEL_DELEGATION_CHANNEL,
	namespace: "bots",
	method: "cancelDelegation",
} as const satisfies BotIpcCommandSpec;

export interface BotCancelDelegationIpcContract {
	args: [workRef: string, reason?: string];
	result: BotCancelDelegationResult;
}

/**
 * Compile-time single-source invoke contract for every Bot, Bot-Host, and Screen Ask IPC command.
 * Both `src/preload/index.ts` (`BotIpcPreloadSignature<K>`) and `src/main/ipc.ts`
 * (`BotIpcHandlerSignature<K>`) bind against these exact argument tuples and return types.
 */
export interface BotIpcInvokeContract {
	// Screen Ask
	PREFS_SCREEN_ASK_SHORTCUT_STATUS: { args: []; result: IpcWindowToggleStatus };
	SCREEN_ASK_OPEN: { args: []; result: void };
	SCREEN_ASK_CLAIM_CAPTURE: { args: [token: string]; result: ScreenAskCapturePayload | null };
	SCREEN_ASK_CLAIM_PENDING: { args: []; result: { token: string } | null };
	SCREEN_ASK_DOCK: { args: []; result: void };
	SCREEN_ASK_DISMISS: { args: []; result: void };
	SCREEN_ASK_OPEN_PRIVACY: { args: []; result: void };
	SCREEN_ASK_SUBMIT_CODING: {
		args: [payload: { prompt: string; imageBase64: string; mimeType?: string; autoSend?: boolean }];
		result: void;
	};
	SCREEN_ASK_OPEN_BOT: {
		args: [target: string | { id: string; hostMode?: "local" | "remote"; hostId?: string }];
		result: void;
	};

	// Bot Host Credentials & Saved Hosts
	BOT_HOST_CREDENTIAL_GET: { args: []; result: BotHostCredential | null };
	BOT_HOST_CREDENTIAL_SET: { args: [credential: BotHostCredential]; result: void };
	BOT_HOST_CREDENTIAL_CLEAR: { args: []; result: void };
	BOT_HOST_SAVED_LIST: { args: []; result: SavedRemoteHost[] };
	BOT_HOST_SAVED_SELECT: {
		args: [id: string, options?: { commit?: boolean }];
		result: (BotHostCredential & { host: SavedRemoteHost }) | null;
	};
	BOT_HOST_SAVED_UPDATE: {
		args: [id: string, patch: UpdateSavedRemoteHostPatch];
		result: SavedRemoteHost[];
	};
	BOT_HOST_SAVED_REMOVE: { args: [id: string]; result: SavedRemoteHost[] };
	BOT_HOST_LINK_COMPANION: {
		args: [savedHostId: string];
		result: { ok: boolean; remoteUrl?: string; status?: CompanionBridgeStatus; error?: string };
	};

	// Local Bots Core, Branches, Aside, Queue Controls, Waits, MCP
	BOTS_LOCAL_BOOTSTRAP: { args: []; result: BotBootstrapSnapshot };
	BOTS_LOCAL_CREATE_BOT: { args: [input: CreateBotInput]; result: BotProfile };
	BOTS_LOCAL_UPDATE_BOT: { args: [botId: string, patch: UpdateBotInput]; result: BotProfile };
	BOTS_LOCAL_DELETE_BOT: { args: [botId: string]; result: void };
	BOTS_LOCAL_STOP_BOT: { args: [botId: string]; result: BotProfile };
	BOTS_LOCAL_START_BOT: { args: [botId: string]; result: BotProfile };
	BOTS_LOCAL_CLONE_BOT: { args: [botId: string, name?: string]; result: BotProfile };
	BOTS_LOCAL_STOP_ALL_BOTS: { args: []; result: { ok: boolean; stoppedBotIds: string[]; cancelledRunCount: number } };
	BOTS_LOCAL_BULK_RETIRE_BOTS: {
		args: [botIds: string[]];
		result: {
			ok: boolean;
			retiredBotIds: string[];
			skippedBotIds: string[];
			errors?: Array<{ botId: string; error: string }>;
		};
	};
	BOTS_LOCAL_SEND_MESSAGE: {
		args: [
			botId: string,
			content: string,
			attachments?: BotAttachment[],
			clientMessageId?: string,
			threadId?: string | null,
		];
		result: BotRun;
	};
	BOTS_LOCAL_LOAD_MESSAGES: {
		args: [botId: string, options?: { limit?: number; beforeCreatedAt?: number; threadId?: string | null }];
		result: BotMessage[];
	};
	BOTS_LOCAL_DELETE_MESSAGE: {
		args: [botId: string, messageId: string, threadId?: string | null];
		result: { ok: boolean; deleted: boolean };
	};
	BOTS_LOCAL_RESET_SESSION: { args: [botId: string]; result: void };
	BOTS_LOCAL_COMPACT_CONTEXT: {
		args: [botId: string, customInstructions?: string];
		result: BotContextUsageSnapshot | null;
	};
	BOTS_LOCAL_ASK_ASIDE: {
		args: [botId: string, question: string, threadId?: string | null];
		result: BotAsideSnapshot;
	};
	BOTS_LOCAL_CANCEL_ASIDE: { args: [botId: string, asideId?: string]; result: void };
	BOTS_LOCAL_LIST_THREADS: { args: [botId?: string, includeArchived?: boolean]; result: BotThread[] };
	BOTS_LOCAL_CREATE_BRANCH: {
		args: [botId: string, branchMessageId: string, title?: string];
		result: { thread: BotThread; messages: BotMessage[] };
	};
	BOTS_LOCAL_UPDATE_THREAD: {
		args: [threadId: string, patch: { title?: string; archived?: boolean }];
		result: BotThread | null;
	};
	BOTS_LOCAL_DELETE_THREAD: { args: [threadId: string]; result: boolean };
	BOTS_LOCAL_CREATE_ROUTINE: { args: [input: CreateRoutineInput]; result: BotRoutine };
	BOTS_LOCAL_UPDATE_ROUTINE: { args: [routineId: string, patch: UpdateRoutineInput]; result: BotRoutine };
	BOTS_LOCAL_DELETE_ROUTINE: { args: [routineId: string]; result: void };
	BOTS_LOCAL_TOGGLE_ROUTINE: { args: [routineId: string]; result: BotRoutine };
	BOTS_LOCAL_RUN_ROUTINE: { args: [routineId: string]; result: BotRun };
	BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL: {
		args: [proposalId: string, approved: boolean];
		result: BotRoutineProposal | null;
	};
	BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL: { args: [proposalId: string]; result: BotRoutineProposal | null };
	BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS: {
		args: [patch: Partial<BotWorkspaceSettings>];
		result: BotWorkspaceSettings;
	};
	BOTS_LOCAL_CANCEL_RUN: { args: [runId: string]; result: BotRun | null };
	BOTS_LOCAL_STEER_RUN: {
		args: [botId: string, message: string, options?: { queuedRunId?: string; threadId?: string | null }];
		result: { ok: boolean; steeredRunId: string; removedQueuedRunId?: string | null };
	};
	BOTS_LOCAL_EDIT_QUEUED_RUN: {
		args: [runId: string, content: string];
		result: { run: BotRun; message: BotMessage | null };
	};
	BOTS_LOCAL_REORDER_QUEUED_RUNS: {
		args: [botId: string, runIds: string[], threadId?: string | null];
		result: { runIds: string[] };
	};
	BOTS_LOCAL_FORK_QUEUED_RUN: {
		args: [runId: string, title?: string];
		result: { thread: BotThread; messages: BotMessage[]; run: BotRun; message: BotMessage };
	};
	BOTS_LOCAL_RESOLVE_APPROVAL: {
		args: [approvalId: string, approved: boolean, choice?: string];
		result: BotApproval | null;
	};
	BOTS_LOCAL_TAKEOVER: {
		args: [botId: string, options?: { preserveActiveRun?: boolean }];
		result: BotComputer;
	};
	BOTS_LOCAL_RELEASE: { args: [botId: string]; result: BotComputer };
	BOTS_LOCAL_LIST_FILES: { args: [botId: string, path?: string]; result: BotFileEntry[] };
	BOTS_LOCAL_READ_FILE: { args: [botId: string, path: string]; result: string };
	BOTS_LOCAL_READ_FILE_BYTES: { args: [botId: string, path: string]; result: Uint8Array };
	BOTS_LOCAL_WRITE_FILE: {
		args: [botId: string, path: string, content: string | Uint8Array | ArrayBuffer];
		result: void;
	};
	BOTS_LOCAL_DELETE_FILE: {
		args: [botId: string, path: string, options?: BotDeleteFileOptions];
		result: { ok: boolean };
	};
	BOTS_LOCAL_MKDIR: { args: [botId: string, path: string]; result: { ok: boolean } };
	BOTS_LOCAL_RENAME_FILE: { args: [botId: string, fromPath: string, toPath: string]; result: { ok: boolean } };
	BOTS_LOCAL_RUN_TERMINAL: {
		args: [botId: string, command: string];
		result: { stdout: string; stderr: string; exitCode: number };
	};
	BOTS_LOCAL_TERMINAL_OPEN: {
		args: [botId: string, options: BotTerminalOpenOptions];
		result: BotTerminalOpenResult;
	};
	BOTS_LOCAL_TERMINAL_WRITE: { args: [sessionId: string, data: string]; result: { ok: boolean } };
	BOTS_LOCAL_TERMINAL_RESIZE: { args: [sessionId: string, cols: number, rows: number]; result: { ok: boolean } };
	BOTS_LOCAL_TERMINAL_CLOSE: { args: [sessionId: string]; result: { ok: boolean } };
	BOTS_LOCAL_CREATE_GROUP: { args: [input: CreateGroupInput]; result: BotGroup };
	BOTS_LOCAL_UPDATE_GROUP: { args: [groupId: string, patch: UpdateGroupInput]; result: BotGroup };
	BOTS_LOCAL_TRANSFER_GROUP_OWNER: {
		args: [groupId: string, ownerBotId: string, reason?: string];
		result: BotGroup;
	};
	BOTS_LOCAL_LIST_WAITS: { args: [botId?: string, includeClosed?: boolean]; result: BotAgentWait[] };
	BOTS_LOCAL_CLOSE_WAIT: { args: [waitId: string, note?: string]; result: BotAgentWait | null };
	BOTS_LOCAL_WAKE_AGENT_WAIT: { args: [waitId: string, note?: string]; result: BotWakeAgentWaitResult };
	BOTS_LOCAL_EXTEND_AGENT_WAIT: { args: [waitId: string, hours: number]; result: BotAgentWait | null };
	BOTS_LOCAL_MCP_STATUS: { args: []; result: BotMcpServerStatus };
	BOTS_LOCAL_MCP_TOGGLE: { args: [enabled: boolean, port?: number]; result: BotMcpServerStatus };
	BOTS_LOCAL_MCP_CREATE_GRANT: { args: [input: CreateBotMcpGrantInput]; result: CreateBotMcpGrantResult };
	BOTS_LOCAL_MCP_UPDATE_GRANT: {
		args: [grantId: string, patch: UpdateBotMcpGrantInput];
		result: BotMcpGrantPublic | null;
	};
	BOTS_LOCAL_MCP_GRANT_LOGS: { args: [grantId: string, limit?: number]; result: BotMcpGrantCallLog[] };
	BOTS_LOCAL_MCP_REVOKE_GRANT: { args: [grantId: string]; result: BotMcpGrantPublic | null };
	BOTS_LOCAL_MCP_DELETE_GRANT: { args: [grantId: string]; result: { ok: boolean } };
	BOTS_LOCAL_DELETE_GROUP: { args: [groupId: string]; result: void };
	BOTS_LOCAL_SEND_GROUP_MESSAGE: {
		args: [groupId: string, content: string, attachments?: BotAttachment[], clientMessageId?: string];
		result: BotGroupMessage;
	};
	BOTS_LOCAL_LOAD_GROUP_MESSAGES: {
		args: [groupId: string, options?: { limit?: number; beforeCreatedAt?: number }];
		result: BotGroupMessage[];
	};
	BOTS_LOCAL_CLEAR_GROUP_MESSAGES: { args: [groupId: string]; result: { ok: boolean; clearedCount: number } };
	BOTS_LOCAL_LIST_GROUP_SESSIONS: {
		args: [options?: { groupId?: string; limit?: number }];
		result: BotGroupSession[];
	};
	BOTS_LOCAL_START_GROUP_SESSION: {
		args: [groupId: string, input: StartGroupSessionInput];
		result: BotGroupSession;
	};
	BOTS_LOCAL_PAUSE_GROUP_SESSION: { args: [groupId: string, sessionId: string]; result: BotGroupSession | null };
	BOTS_LOCAL_RESUME_GROUP_SESSION: {
		args: [groupId: string, sessionId: string, guidance?: string];
		result: BotGroupSession | null;
	};
	BOTS_LOCAL_EXTEND_GROUP_SESSION: {
		args: [groupId: string, sessionId: string, extraRounds?: number];
		result: BotGroupSession | null;
	};
	BOTS_LOCAL_CANCEL_GROUP_SESSION: { args: [sessionId: string]; result: BotGroupSession | null };
	BOTS_LOCAL_ARCHIVE_GROUP: { args: [groupId: string, archived: boolean]; result: BotGroup };
	BOTS_LOCAL_MARK_READ: { args: [targetKey: string, readAt?: number]; result: void };
	BOTS_LOCAL_GET_COMPUTER: { args: [botId: string]; result: BotComputer };
	BOTS_LOCAL_GET_STATS: { args: [botId: string]; result: BotContainerStats };
	BOTS_LOCAL_LIST_LOGS: { args: [botId?: string, limit?: number]; result: BotLogEntry[] };
	BOTS_LOCAL_MEMORY_LIST: {
		args: [filter?: BotMemoryFilter];
		result: BotMemoryItem[];
	};
	BOTS_LOCAL_MEMORY_ADD: { args: [input: CreateBotMemoryInput]; result: BotMemoryItem };
	BOTS_LOCAL_MEMORY_UPDATE: { args: [id: string, patch: UpdateBotMemoryInput]; result: BotMemoryItem | null };
	BOTS_LOCAL_MEMORY_DELETE: { args: [id: string]; result: { ok: boolean } };
	BOTS_LOCAL_WATCHES_LIST: { args: [botId?: string]; result: BotFileWatch[] };
	BOTS_LOCAL_WATCHES_CREATE: { args: [input: CreateBotFileWatchInput]; result: BotFileWatch };
	BOTS_LOCAL_WATCHES_UPDATE: { args: [id: string, patch: UpdateBotFileWatchInput]; result: BotFileWatch | null };
	BOTS_LOCAL_WATCHES_TEST: { args: [id: string]; result: BotFileWatchTestResult };
	BOTS_LOCAL_WATCHES_DELETE: { args: [id: string]; result: { ok: boolean } };
	BOTS_LOCAL_CONNECTORS_SEARCH: {
		args: [
			query?: string,
			options?: { refresh?: boolean; botId?: string; limit?: number; bootIfNeeded?: boolean; allowSeed?: boolean },
		];
		result: BotConnectorSnapshot;
	};
	BOTS_LOCAL_CONNECTOR_ACTION: {
		args: [input: BotConnectorActionInput, botId?: string];
		result: BotConnectorActionResult;
	};
	BOTS_LOCAL_OAUTH_SUBMIT: { args: [requestId: string, code: string]; result: { ok: boolean; error?: string } };
	BOTS_LOCAL_OAUTH_CANCEL: {
		args: [botId: string, connectorId?: string, requestId?: string];
		result: { ok: boolean; error?: string };
	};
	BOTS_LOCAL_LIST_SKILLS: { args: [botId?: string]; result: BotSkillItem[] };
	BOTS_LOCAL_ANSWER_VIEW_CARD: {
		args: [targetKind: "bot" | "group", messageId: string, answer: string, dismissed?: boolean];
		result: { ok: boolean };
	};
	BOTS_LOCAL_ANSWER_DELEGATION: { args: [workRef: string, answer: string]; result: { ok: boolean; error?: string } };
	BOTS_LOCAL_CANCEL_DELEGATION: BotCancelDelegationIpcContract;
	BOTS_LOCAL_RETRY_DELEGATION: { args: [workRef: string]; result: BotRetryDelegationResult };
	BOTS_LOCAL_SEARCH_MESSAGES: { args: [query: string, limit?: number]; result: BotMessageSearchHit[] };
	BOTS_LOCAL_EXPORT_MIGRATION: { args: [options?: BotMigrationExportOptions]; result: BotMigrationBundle };
	BOTS_LOCAL_IMPORT_MIGRATION: {
		args: [bundle: BotMigrationBundle, options?: BotMigrationImportOptions];
		result: BotMigrationResult;
	};
	BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED: { args: []; result: LocalModelAuthSeedSnapshot };
	BOTS_LOCAL_REFRESH_MODELS: { args: []; result: { refreshed: number; deferred: number } };
	BOTS_LOCAL_LIST_BRIEFINGS: { args: [options?: { botId?: string; limit?: number }]; result: BotBriefing[] };
	BOTS_LOCAL_MARK_BRIEFING_READ: { args: [id: string]; result: BotBriefing | null };
	BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ: { args: [botId?: string]; result: { ok: boolean; count: number } };
	BOTS_LOCAL_RATE_BRIEFING: { args: [id: string, rating: -1 | 0 | 1]; result: BotBriefing | null };
	BOTS_LOCAL_RECORD_BRIEFING_SIGNAL: {
		args: [id: string, signal: "replied" | "dismissed"];
		result: BotBriefing | null;
	};
	BOTS_LOCAL_CURATE_BRIEFING: { args: [id: string, followup: string]; result: BotBriefing | null };
	BOTS_LOCAL_GENERATE_BRIEFING_AUDIO: {
		args: [id: string];
		result: { ok: boolean; briefing?: BotBriefing | null; audioBase64?: string; mimeType?: string; error?: string };
	};
	BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH: {
		args: [id: string];
		result: {
			ok: boolean;
			branch?: string | null;
			briefing?: BotBriefing | null;
			message?: string;
			output?: string;
			error?: string;
		};
	};
	BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH: {
		args: [id: string];
		result: {
			ok: boolean;
			branch?: string | null;
			briefing?: BotBriefing | null;
			message?: string;
			output?: string;
			error?: string;
		};
	};
	BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF: {
		args: [briefingId: string];
		result: BotSpeculativeDiffResult;
	};
	BOTS_LOCAL_LIST_OPEN_LOOPS: {
		args: [options?: { botId?: string; status?: string | readonly string[] }];
		result: BotOpenLoop[];
	};
	BOTS_LOCAL_CREATE_OPEN_LOOP: {
		args: [
			input: {
				botId: string;
				topic: string;
				kind: BotOpenLoop["kind"];
				summary: string;
				whyItMatters?: string;
				checkIntervalMin?: number;
			},
		];
		result: BotOpenLoop;
	};
	BOTS_LOCAL_UPDATE_OPEN_LOOP: {
		args: [
			id: string,
			patch: Partial<
				Pick<BotOpenLoop, "topic" | "summary" | "whyItMatters" | "status" | "checkIntervalMin" | "nextCheckAt">
			>,
		];
		result: BotOpenLoop | null;
	};
	BOTS_LOCAL_LIST_DEFERRED_APPROVALS: {
		args: [options?: { botId?: string; status?: string | readonly string[] }];
		result: BotDeferredApproval[];
	};
	BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL: {
		args: [id: string, approved: boolean, note?: string, resolution?: "approved" | "rejected" | "expired"];
		result: {
			ok: boolean;
			approval?: BotDeferredApproval;
			deferred?: BotDeferredApproval | null;
			output?: string;
			error?: string;
		};
	};
	BOTS_LOCAL_LIST_USAGE_RUNS: { args: [options?: { sinceMs?: number; limit?: number }]; result: BotUsageRunRecord[] };
	BOTS_LOCAL_LIST_HUMAN_REQUESTS: {
		args: [
			options?: {
				botId?: string;
				status?: BotHumanRequestStatus | readonly BotHumanRequestStatus[];
				limit?: number;
			},
		];
		result: BotHumanRequest[];
	};
	BOTS_LOCAL_FULFILL_HUMAN_REQUEST: {
		args: [id: string, input: { secretValue?: string; note?: string }];
		result: { ok: boolean; request?: BotHumanRequest | null; resumedRunId?: string | null; error?: string };
	};
	BOTS_LOCAL_DECLINE_HUMAN_REQUEST: {
		args: [id: string, note?: string];
		result: { ok: boolean; request?: BotHumanRequest | null; error?: string };
	};
	BOTS_LOCAL_LIST_VAULT_SECRETS: { args: []; result: BotVaultSecretMeta[] };
	BOTS_LOCAL_SET_VAULT_SECRET: {
		args: [keyName: string, value: string, meta?: BotSecretMetaInput];
		result: { ok: boolean; secret?: BotVaultSecretMeta; error?: string };
	};
	BOTS_LOCAL_VAULT_UPDATE_META: {
		args: [keyName: string, meta: BotVaultSecretMetaPatch];
		result: BotVaultEntry;
	};
	BOTS_LOCAL_DELETE_VAULT_SECRET: {
		args: [keyName: string];
		result: { ok: boolean; deleted?: boolean; error?: string };
	};
	BOTS_LOCAL_GET_VAULT_PROVIDERS: { args: []; result: BotExternalVaultProviderStatus[] };
	BOTS_LOCAL_SET_VAULT_PROVIDER: {
		args: [id: BotExternalVaultProviderId, config: BotExternalVaultProviderConfig];
		result: BotExternalVaultProviderStatus;
	};
	BOTS_LOCAL_RUN_DOCTOR: { args: []; result: BotDoctorReport };
	BOTS_LOCAL_DOCTOR_HEAL: { args: [action: BotDoctorHealAction]; result: BotDoctorHealResult };
	BOTS_LOCAL_MANAGE_EXTENSION: {
		args: [slug: string, action: BotSelfExtensionAction, options?: { kind?: "extension" | "mcp" }];
		result: BotManageExtensionResult;
	};
	BOTS_LOCAL_MANAGE_LAB_SERVICE: {
		args: [name: string, action: BotLabServiceAction, options?: BotManageLabServiceOptions];
		result: BotManageLabServiceResult;
	};
	BOTS_LOCAL_LIST_BRAIN_FILES: { args: []; result: BotBrainFileEntry[] };
	BOTS_LOCAL_READ_BRAIN_FILE: {
		args: [relPath: string];
		result: { path: string; content: string; protected?: boolean } | null;
	};
	BOTS_LOCAL_WRITE_BRAIN_FILE: {
		args: [
			relPath: string,
			content: string,
			options?: { commitMessage?: string; allowProtectedSoul?: boolean; allowSoulEdit?: boolean; actor?: string },
		];
		result: {
			ok: boolean;
			path: string;
			bytes?: number;
			sha?: string | null;
			commitSha?: string | null;
			warnings?: string[];
			error?: string;
		};
	};
	BOTS_LOCAL_LIST_BRAIN_COMMITS: { args: [limit?: number]; result: BotBrainCommit[] };
	BOTS_LOCAL_DIFF_BRAIN_COMMIT: { args: [sha: string]; result: { sha: string; diff: string } };
	BOTS_LOCAL_REVERT_BRAIN_COMMIT: {
		args: [sha: string];
		result: {
			ok: boolean;
			sha?: string | null;
			commitSha?: string | null;
			commit?: BotBrainCommit | null;
			error?: string;
		};
	};
	BOTS_LOCAL_GET_EXECUTIVE_SETTINGS: { args: []; result: BotExecutiveSettings };
	BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS: { args: [patch: Partial<BotExecutiveSettings>]; result: BotExecutiveSettings };
	BOTS_LOCAL_GET_ACTIVITY_HEALTH: { args: []; result: ActivitySourceHealth[] };
	BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT: {
		args: [options?: { botId?: string; forceRefresh?: boolean }];
		result: BotAutonomySnapshot;
	};
	BOTS_LOCAL_QUERY_ACTIVITY_DIGEST: {
		args: [options?: { since?: string; sources?: ActivitySourceId[]; limitPerSource?: number }];
		result: ActivityDigest;
	};
	BOTS_LOCAL_TEST_MESSAGING_CHANNEL: {
		args: [config: MessagingChannelConfig];
		result: { ok: boolean; error?: string; latencyMs?: number; message?: string };
	};
	BOTS_LOCAL_GET_CHANNEL_STATUSES: { args: []; result: ChannelStatusSnapshot[] };
	BOTS_LOCAL_LIST_COMPANION_NODES: { args: []; result: CompanionNodeInfo[] };
	BOTS_LOCAL_GET_COMPANION_STATUS: { args: []; result: CompanionBridgeStatus };
	BOTS_LOCAL_CONNECT_COMPANION_BRIDGE: {
		args: [
			config: {
				remoteUrl?: string | null;
				targetRemoteUrl?: string | null;
				token?: string | null;
				disconnect?: boolean;
				enabled?: boolean;
			} | null,
		];
		result: { ok: boolean; error?: string };
	};
	BOTS_LOCAL_SYNC_COMPANION_NOW: {
		args: [];
		result: {
			ok: boolean;
			applied?: number;
			syncedAt?: string | null;
			memoriesSynced?: number;
			openLoopsSynced?: number;
			conflicts?: CompanionBrainConflict[];
			error?: string;
		};
	};
	BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK: {
		args: [botId: string, track: "heartbeat" | "sleep_dream" | "proactive_exec" | "weekly_evolution"];
		result: { ok: boolean; runId?: string; error?: string };
	};
	BOTS_CONSUME_PENDING_OPEN_TARGET: {
		args: [];
		result: BotOpenTarget | null;
	};

	// Docker & Remote Deployment
	BOTS_DOCKER_STATUS: { args: []; result: LocalDockerStatus };
	BOTS_DOCKER_START: { args: []; result: LocalDockerStatus };
	BOTS_DOCKER_STOP: { args: []; result: LocalDockerStatus };
	BOTS_REMOTE_PREFLIGHT: { args: [request: RemoteDeployRequest]; result: RemotePreflightReport };
	BOTS_REMOTE_DEPLOY: { args: [request: RemoteDeployRequest]; result: RemoteDeployResult };
	BOTS_REMOTE_DEPLOY_CANCEL: { args: []; result: void };
}

export interface BotIpcEventPayloadMap {
	BOT_EVENT: BotEvent;
	BOTS_LOCAL_TERMINAL_EVENT: BotTerminalEvent;
	BOT_OPEN_TARGET: BotOpenTarget;
	BOT_DEPLOY_PROGRESS: RemoteDeployProgress;
	SCREEN_ASK_CAPTURE_READY: { token: string };
	SCREEN_ASK_RESET: undefined;
}

type AssertExactKeys<Actual extends PropertyKey, Expected extends PropertyKey> =
	Exclude<Actual, Expected> extends never ? (Exclude<Expected, Actual> extends never ? true : never) : never;

export type BotIpcInvokeContractParityCheck = AssertExactKeys<keyof BotIpcInvokeContract, BotIpcCommandKey>;
export type BotIpcEventContractParityCheck = AssertExactKeys<keyof BotIpcEventPayloadMap, BotIpcEventKey>;

/** Compile-time guard: fails `tsc --noEmit` whenever a command/event key is missing or extraneous. */
export const BOT_IPC_CONTRACT_PARITY_VERIFIED: BotIpcInvokeContractParityCheck & BotIpcEventContractParityCheck = true;

/** Argument tuple map indexed by `BotIpcCommandKey`. */
export type BotIpcInvokeArgsMap = {
	[K in BotIpcCommandKey]: BotIpcInvokeContract[K]["args"];
};

/** Resolved return value map indexed by `BotIpcCommandKey`. */
export type BotIpcInvokeResultMap = {
	[K in BotIpcCommandKey]: BotIpcInvokeContract[K]["result"];
};

/** Typed preload/renderer invoker signature for a Bot or Screen Ask IPC command. */
export type BotIpcPreloadSignature<K extends BotIpcCommandKey> = (
	...args: BotIpcInvokeArgsMap[K]
) => Promise<BotIpcInvokeResultMap[K]>;

/** Typed main-process `ipcMain.handle` handler signature for a Bot or Screen Ask IPC command. */
export type BotIpcHandlerSignature<K extends BotIpcCommandKey, TEvent = unknown> = (
	event: TEvent,
	...args: BotIpcInvokeArgsMap[K]
) => Promise<BotIpcInvokeResultMap[K]> | BotIpcInvokeResultMap[K];

/** Typed preload event subscription signature for a Bot or Screen Ask IPC event. */
export type BotIpcEventSubscriber<K extends BotIpcEventKey> = BotIpcEventPayloadMap[K] extends undefined
	? (callback: () => void) => () => void
	: (callback: (payload: BotIpcEventPayloadMap[K]) => void) => () => void;
