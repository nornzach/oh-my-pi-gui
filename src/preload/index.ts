/**
 * Preload script: exposes the OmpApi on window.omp via contextBridge.
 * All RPC commands delegate to ipcRenderer.invoke(IPC_COMMANDS.RPC_COMMAND, ...).
 * Event subscriptions return unsubscribe functions.
 */

import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
	BOT_IPC_CONTRACT,
	BotIpcCommandKey,
	BotIpcEventKey,
	BotIpcEventSubscriber,
	BotIpcPreloadSignature,
} from "../shared/bot-ipc-contract";
import type { BotEvent, BotTerminalEvent, RemoteDeployProgress } from "../shared/bot-protocol";
import type { DocumentPreviewResult } from "../shared/document-preview";
import type {
	BotOpenTarget,
	ConversationSearchQueryOptions,
	ConversationSearchResponse,
	CustomProviderInput,
	CustomProviderView,
	DeepLinkPayload,
	GpuFallbackStatus,
	IpcActiveTabEnvelope,
	IpcBenchmarkRunOptions,
	IpcBenchmarkRunResult,
	IpcBrowserActionPayload,
	IpcBrowserKeyPayload,
	IpcBrowserState,
	IpcBrowserViewportPayload,
	IpcConversationSearchPayload,
	IpcCustomThemes,
	IpcDeleteCustomThemeResult,
	IpcFsEditPayload,
	IpcFsEditResult,
	IpcFsExplorePayload,
	IpcFsListResult,
	IpcFsOpenAudioResult,
	IpcFsOpenVideoResult,
	IpcFsReadImageResult,
	IpcFsReadPlanPayload,
	IpcFsReadPlanResult,
	IpcFsReadResult,
	IpcFsSaveEditPayload,
	IpcMemoryChange,
	IpcNotifyModelsChangedPayload,
	IpcOfflineSessionReadResult,
	IpcOpenPathResult,
	IpcPluginInspection,
	IpcPluginInspectPayload,
	IpcResolvedPath,
	IpcRpcDispatchOptions,
	IpcSaveCustomThemeResult,
	IpcSessionOpenNewWindowPayload,
	IpcSessionOwner,
	IpcSetTabOrderPayload,
	IpcSetTabViewPayload,
	IpcSidebarPrefsBlob,
	IpcSidebarPrefsPatch,
	IpcSidecarRestartPayload,
	IpcSidecarStatusPayload,
	IpcSpawnTabPayload,
	IpcSpawnTabResult,
	IpcStatsUrlResult,
	IpcTabGroup,
	IpcTabInfo,
	IpcTabStatusPayload,
	IpcTerminalFramePayload,
	IpcWindowToggleStatus,
	LogBatch,
	MenuAction,
	MenuActionPayload,
	OmpApi,
	RunProgressState,
	RuntimeErrorReport,
	SessionContentMatch,
	SessionInfo,
	SystemInfo,
	TrayState,
	UpdateStatus,
} from "../shared/ipc-types";
import { type CaptionColors, IPC_COMMANDS, IPC_EVENTS } from "../shared/ipc-types";
import type { Language } from "../shared/languages";
import { createSessionRpcClient, timeoutForCommand } from "../shared/rpc-client";
import type {
	AgentSessionEvent,
	AvailableCommand,
	CommandOutputFrame,
	ConfigUpdateFrame,
	ExtensionErrorFrame,
	ExtensionUIRequest,
	ExtensionUIResponse,
	HostToolCallRequest,
	HostToolResult,
	HostToolUpdate,
	HostUriRequest,
	HostUriResult,
	ModelCatalogUpdateFrame,
	PromptResultFrame,
	RpcBtwFrame,
	RpcCommand,
	RpcDictationFrame,
	RpcLiveFrame,
	RpcResponse,
	SessionInfoUpdateFrame,
	SubagentFrame,
} from "../shared/rpc-types";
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
} from "../shared/scheduler-types";

function rpcCommand(cmd: RpcCommand, timeoutMs?: number): Promise<RpcResponse> {
	return ipcRenderer.invoke(IPC_COMMANDS.RPC_COMMAND, {
		command: cmd,
		timeoutMs: timeoutMs ?? timeoutForCommand(cmd),
	});
}

function reportPreloadError(channel: string, error: unknown): void {
	const failure = error instanceof Error ? error : new Error(String(error));
	ipcRenderer.send(IPC_COMMANDS.RUNTIME_ERROR_REPORT, {
		source: "preload",
		message: `IPC handler for "${channel}" failed: ${failure.message}`,
		stack: failure.stack,
		details: { channel },
	} satisfies RuntimeErrorReport);
}

function subscribe<T>(channel: string, callback: (data: T) => void): () => void {
	const listener = (_event: Electron.IpcRendererEvent, data: T) => {
		// Node aborts the remaining listeners of an emit once one throws, so a
		// single bad handler would silently freeze every other feature listening
		// to the same main->renderer channel. Isolate it and report instead.
		try {
			callback(data);
		} catch (error) {
			reportPreloadError(channel, error);
		}
	};
	ipcRenderer.on(channel, listener);
	return () => {
		ipcRenderer.removeListener(channel, listener);
	};
}

let activeTabId: string | null = null;
let activeTabSeq = 0;

function subscribeActiveTab<T>(channel: string, callback: (data: T) => void): () => void {
	return subscribe<IpcActiveTabEnvelope<T>>(channel, envelope => {
		if (activeTabId === null || envelope.tabId === activeTabId) callback(envelope.payload);
	});
}

function subscribeTab<T>(channel: string, callback: (data: T, tabId: string) => void): () => void {
	return subscribe<IpcActiveTabEnvelope<T>>(channel, envelope => callback(envelope.payload, envelope.tabId));
}

type BotIpcCommandNamespace = (typeof BOT_IPC_CONTRACT.commands)[BotIpcCommandKey]["namespace"];
type BotIpcEventNamespace = (typeof BOT_IPC_CONTRACT.events)[BotIpcEventKey]["namespace"];

type BotIpcCommandMethods<NS extends BotIpcCommandNamespace> = {
	[K in BotIpcCommandKey as (typeof BOT_IPC_CONTRACT.commands)[K]["namespace"] extends NS
		? (typeof BOT_IPC_CONTRACT.commands)[K]["method"]
		: never]: BotIpcPreloadSignature<K>;
};

type BotIpcEventMethods<NS extends BotIpcEventNamespace> = {
	[K in BotIpcEventKey as (typeof BOT_IPC_CONTRACT.events)[K]["namespace"] extends NS
		? (typeof BOT_IPC_CONTRACT.events)[K]["method"]
		: never]: BotIpcEventSubscriber<K>;
};

const prefsBotIpcApi: BotIpcCommandMethods<"prefs"> = {
	screenAskShortcutStatus: () =>
		ipcRenderer.invoke(IPC_COMMANDS.PREFS_SCREEN_ASK_SHORTCUT_STATUS) as Promise<IpcWindowToggleStatus>,
};

const botHostApi: BotIpcCommandMethods<"botHost"> = {
	getCredential: () => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_CREDENTIAL_GET),
	setCredential: credential => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_CREDENTIAL_SET, credential),
	clearCredential: () => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_CREDENTIAL_CLEAR),
	listSavedHosts: () => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_SAVED_LIST),
	selectSavedHost: (id, options) => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_SAVED_SELECT, id, options),
	updateSavedHost: (id, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_SAVED_UPDATE, id, patch),
	removeSavedHost: id => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_SAVED_REMOVE, id),
	linkCompanion: savedHostId => ipcRenderer.invoke(IPC_COMMANDS.BOT_HOST_LINK_COMPANION, savedHostId),
};

const botsApi: BotIpcCommandMethods<"bots"> & BotIpcEventMethods<"bots"> = {
	bootstrap: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_BOOTSTRAP),
	createBot: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CREATE_BOT, input),
	updateBot: (botId, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_BOT, botId, patch),
	deleteBot: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_BOT, botId),
	stopBot: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_STOP_BOT, botId),
	startBot: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_START_BOT, botId),
	cloneBot: (botId, name) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CLONE_BOT, botId, name),
	stopAllBots: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_STOP_ALL_BOTS),
	bulkRetireBots: botIds => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_BULK_RETIRE_BOTS, botIds),
	sendMessage: (botId, content, attachments, clientMessageId, threadId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_SEND_MESSAGE, botId, content, attachments, clientMessageId, threadId),
	loadMessages: (botId, options) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LOAD_MESSAGES, botId, options),
	deleteMessage: (botId, messageId, threadId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_MESSAGE, botId, messageId, threadId),
	resetSession: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RESET_SESSION, botId),
	compactContext: (botId, customInstructions) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_COMPACT_CONTEXT, botId, customInstructions),
	askAside: (botId, question, threadId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_ASK_ASIDE, botId, question, threadId),
	cancelAside: (botId, asideId) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CANCEL_ASIDE, botId, asideId),
	listThreads: (botId, includeArchived) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_THREADS, botId, includeArchived),
	createBranch: (botId, branchMessageId, title) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CREATE_BRANCH, botId, branchMessageId, title),
	updateThread: (threadId, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_THREAD, threadId, patch),
	deleteThread: threadId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_THREAD, threadId),
	createRoutine: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CREATE_ROUTINE, input),
	updateRoutine: (routineId, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_ROUTINE, routineId, patch),
	deleteRoutine: routineId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_ROUTINE, routineId),
	toggleRoutine: routineId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TOGGLE_ROUTINE, routineId),
	runRoutine: routineId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RUN_ROUTINE, routineId),
	resolveRoutineProposal: (proposalId, approved) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL, proposalId, approved),
	undoRoutineProposal: proposalId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL, proposalId),
	updateWorkspaceSettings: patch => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS, patch),
	cancelRun: runId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CANCEL_RUN, runId),
	steerRun: (botId, message, options) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_STEER_RUN, botId, message, options),
	editQueuedRun: (runId, content) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_EDIT_QUEUED_RUN, runId, content),
	reorderQueuedRuns: (botId, runIds, threadId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_REORDER_QUEUED_RUNS, botId, runIds, threadId),
	forkQueuedRunToBranch: (runId, title) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_FORK_QUEUED_RUN, runId, title),
	resolveApproval: (approvalId, approved, choice) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RESOLVE_APPROVAL, approvalId, approved, choice),
	takeover: (botId, options) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TAKEOVER, botId, options),
	release: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RELEASE, botId),
	listFiles: (botId, path) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_FILES, botId, path),
	readFile: (botId, path) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_READ_FILE, botId, path),
	readFileBytes: (botId, path) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_READ_FILE_BYTES, botId, path),
	writeFile: (botId, path, content) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WRITE_FILE, botId, path, content),
	deleteFile: (botId, path, options) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_FILE, botId, path, options),
	mkdir: (botId, path) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MKDIR, botId, path),
	renameFile: (botId, fromPath, toPath) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RENAME_FILE, botId, fromPath, toPath),
	runTerminal: (botId, command) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RUN_TERMINAL, botId, command),
	openTerminal: (botId, options) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_OPEN, botId, options),
	writeTerminal: (sessionId, data) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_WRITE, sessionId, data),
	resizeTerminal: (sessionId, cols, rows) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_RESIZE, sessionId, cols, rows),
	closeTerminal: sessionId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TERMINAL_CLOSE, sessionId),
	createGroup: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CREATE_GROUP, input),
	updateGroup: (groupId, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_GROUP, groupId, patch),
	transferGroupOwner: (groupId, ownerBotId, reason) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TRANSFER_GROUP_OWNER, groupId, ownerBotId, reason),
	listWaits: (botId, includeClosed) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_WAITS, botId, includeClosed),
	closeWait: (waitId, note) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CLOSE_WAIT, waitId, note),
	wakeAgentWait: (waitId, note) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WAKE_AGENT_WAIT, waitId, note),
	extendAgentWait: (waitId, hours) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_EXTEND_AGENT_WAIT, waitId, hours),
	getMcpStatus: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_STATUS),
	setMcpEnabled: (enabled, port) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_TOGGLE, enabled, port),
	createMcpGrant: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_CREATE_GRANT, input),
	updateMcpGrant: (grantId, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_UPDATE_GRANT, grantId, patch),
	listMcpGrantLogs: (grantId, limit) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_GRANT_LOGS, grantId, limit),
	revokeMcpGrant: grantId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_REVOKE_GRANT, grantId),
	deleteMcpGrant: grantId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MCP_DELETE_GRANT, grantId),
	deleteGroup: groupId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_GROUP, groupId),
	sendGroupMessage: (groupId, content, attachments, clientMessageId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_SEND_GROUP_MESSAGE, groupId, content, attachments, clientMessageId),
	loadGroupMessages: (groupId, options) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LOAD_GROUP_MESSAGES, groupId, options),
	clearGroupMessages: groupId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CLEAR_GROUP_MESSAGES, groupId),
	listGroupSessions: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_GROUP_SESSIONS, options),
	startGroupSession: (groupId, input) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_START_GROUP_SESSION, groupId, input),
	pauseGroupSession: (groupId, sessionId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_PAUSE_GROUP_SESSION, groupId, sessionId),
	resumeGroupSession: (groupId, sessionId, guidance) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RESUME_GROUP_SESSION, groupId, sessionId, guidance),
	extendGroupSession: (groupId, sessionId, extraRounds) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_EXTEND_GROUP_SESSION, groupId, sessionId, extraRounds),
	cancelGroupSession: sessionId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CANCEL_GROUP_SESSION, sessionId),
	archiveGroup: (groupId, archived) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_ARCHIVE_GROUP, groupId, archived),
	markRead: (targetKey, readAt) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MARK_READ, targetKey, readAt),
	getComputer: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_COMPUTER, botId),
	getStats: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_STATS, botId),
	listLogs: (botId, limit) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_LOGS, botId, limit),
	listMemories: filter => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MEMORY_LIST, filter),
	addMemory: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MEMORY_ADD, input),
	updateMemory: (id, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MEMORY_UPDATE, id, patch),
	deleteMemory: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MEMORY_DELETE, id),
	listFileWatches: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WATCHES_LIST, botId),
	createFileWatch: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WATCHES_CREATE, input),
	updateFileWatch: (id, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WATCHES_UPDATE, id, patch),
	testFileWatch: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WATCHES_TEST, id),
	deleteFileWatch: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WATCHES_DELETE, id),
	onOpenTarget: callback => subscribe<BotOpenTarget>(IPC_EVENTS.BOT_OPEN_TARGET, callback),
	consumePendingOpenTarget: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_CONSUME_PENDING_OPEN_TARGET),
	searchConnectors: (query, options) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CONNECTORS_SEARCH, query, options),
	runConnectorAction: (input, botId) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CONNECTOR_ACTION, input, botId),
	submitConnectorOAuth: (requestId, code) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_OAUTH_SUBMIT, requestId, code),
	cancelConnectorOAuth: (botId, connectorId, requestId) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_OAUTH_CANCEL, botId, connectorId, requestId),
	listSkills: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_SKILLS, botId),
	answerViewCard: (targetKind, messageId, answer, dismissed) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_ANSWER_VIEW_CARD, targetKind, messageId, answer, dismissed),
	answerDelegation: (workRef, answer) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_ANSWER_DELEGATION, workRef, answer),
	cancelDelegation: (workRef, reason) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CANCEL_DELEGATION, workRef, reason),
	retryDelegation: workRef => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RETRY_DELEGATION, workRef),
	searchMessages: (query, limit) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_SEARCH_MESSAGES, query, limit),
	exportMigrationBundle: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_EXPORT_MIGRATION, options),
	importMigrationBundle: (bundle, options) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_IMPORT_MIGRATION, bundle, options),
	exportModelAuthSeed: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED),
	refreshLocalModels: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_REFRESH_MODELS),
	listBriefings: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_BRIEFINGS, options),
	markBriefingRead: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MARK_BRIEFING_READ, id),
	markAllBriefingsRead: botId => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ, botId),
	rateBriefing: (id, rating) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RATE_BRIEFING, id, rating),
	recordBriefingSignal: (id, signal) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RECORD_BRIEFING_SIGNAL, id, signal),
	curateBriefing: (id, followup) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CURATE_BRIEFING, id, followup),
	generateBriefingAudio: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GENERATE_BRIEFING_AUDIO, id),
	mergeSpeculativeBranch: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH, id),
	discardSpeculativeBranch: id => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH, id),
	getBriefingSpeculativeDiff: briefingId =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF, briefingId),
	listOpenLoops: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_OPEN_LOOPS, options),
	createOpenLoop: input => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CREATE_OPEN_LOOP, input),
	updateOpenLoop: (id, patch) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_OPEN_LOOP, id, patch),
	listDeferredApprovals: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_DEFERRED_APPROVALS, options),
	resolveDeferredApproval: (id, approved, note, resolution) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL, id, approved, note, resolution),
	listUsageRuns: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_USAGE_RUNS, options),
	listHumanRequests: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_HUMAN_REQUESTS, options),
	fulfillHumanRequest: (id, input) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_FULFILL_HUMAN_REQUEST, id, input),
	declineHumanRequest: (id, note) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DECLINE_HUMAN_REQUEST, id, note),
	listVaultSecrets: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_VAULT_SECRETS),
	setVaultSecret: (keyName, value, meta) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_SECRET, keyName, value, meta),
	updateVaultSecretMeta: (keyName, meta) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_VAULT_UPDATE_META, keyName, meta),
	deleteVaultSecret: keyName => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DELETE_VAULT_SECRET, keyName),
	getExternalVaultProviders: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_VAULT_PROVIDERS),
	setExternalVaultProvider: (id, config) => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_PROVIDER, id, config),
	runDoctor: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_RUN_DOCTOR),
	runDoctorHeal: action => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DOCTOR_HEAL, action),
	manageSelfExtension: (slug, action, options) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MANAGE_EXTENSION, slug, action, options),
	manageBotLabService: (name, action, options) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_MANAGE_LAB_SERVICE, name, action, options),
	listBrainFiles: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_FILES),
	readBrainFile: relPath => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_READ_BRAIN_FILE, relPath),
	writeBrainFile: (relPath, content, options) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_WRITE_BRAIN_FILE, relPath, content, options),
	listBrainCommits: limit => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_COMMITS, limit),
	diffBrainCommit: sha => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_DIFF_BRAIN_COMMIT, sha),
	revertBrainCommit: sha => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_REVERT_BRAIN_COMMIT, sha),
	getExecutiveSettings: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_EXECUTIVE_SETTINGS),
	updateExecutiveSettings: patch => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS, patch),
	getActivityHealth: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_ACTIVITY_HEALTH),
	getAutonomySnapshot: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT, options),
	queryActivityDigest: options => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_QUERY_ACTIVITY_DIGEST, options),
	testMessagingChannel: config => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TEST_MESSAGING_CHANNEL, config),
	getChannelStatuses: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_CHANNEL_STATUSES),
	listCompanionNodes: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_LIST_COMPANION_NODES),
	getCompanionStatus: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_GET_COMPANION_STATUS),
	connectCompanionBridge: config => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_CONNECT_COMPANION_BRIDGE, config),
	syncCompanionNow: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_SYNC_COMPANION_NOW),
	triggerBackgroundTrack: (botId, track) =>
		ipcRenderer.invoke(IPC_COMMANDS.BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK, botId, track),
	dockerStatus: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_DOCKER_STATUS),
	dockerStart: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_DOCKER_START),
	dockerStop: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_DOCKER_STOP),
	preflightRemote: request => ipcRenderer.invoke(IPC_COMMANDS.BOTS_REMOTE_PREFLIGHT, request),
	deployRemote: request => ipcRenderer.invoke(IPC_COMMANDS.BOTS_REMOTE_DEPLOY, request),
	cancelRemoteDeploy: () => ipcRenderer.invoke(IPC_COMMANDS.BOTS_REMOTE_DEPLOY_CANCEL),
	onEvent: callback => subscribe<BotEvent>(IPC_EVENTS.BOT_EVENT, callback),
	onTerminalEvent: callback => subscribe<BotTerminalEvent>(IPC_EVENTS.BOTS_LOCAL_TERMINAL_EVENT, callback),
	onDeployProgress: callback => subscribe<RemoteDeployProgress>(IPC_EVENTS.BOT_DEPLOY_PROGRESS, callback),
};

const screenAskApi: BotIpcCommandMethods<"screenAsk"> & BotIpcEventMethods<"screenAsk"> = {
	open: () => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_OPEN),
	claimCapture: (token: string) => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_CLAIM_CAPTURE, token),
	claimPendingToken: () => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_CLAIM_PENDING),
	dock: () => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_DOCK),
	dismiss: () => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_DISMISS),
	openPrivacySettings: () => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_OPEN_PRIVACY),
	submitToCoding: payload => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_SUBMIT_CODING, payload),
	openBotInMain: target => ipcRenderer.invoke(IPC_COMMANDS.SCREEN_ASK_OPEN_BOT, target),
	onCaptureReady: callback => subscribe<{ token: string }>(IPC_EVENTS.SCREEN_ASK_CAPTURE_READY, callback),
	onReset: callback => subscribe<undefined>(IPC_EVENTS.SCREEN_ASK_RESET, () => callback()),
};

const botIpcNamespaces = {
	prefs: prefsBotIpcApi,
	botHost: botHostApi,
	bots: botsApi,
	screenAsk: screenAskApi,
} satisfies Record<BotIpcCommandNamespace, Record<string, unknown>> &
	Record<BotIpcEventNamespace, Record<string, unknown>>;

const api: OmpApi = {
	runtime: {
		report: (error: RuntimeErrorReport) => ipcRenderer.send(IPC_COMMANDS.RUNTIME_ERROR_REPORT, error),
		logPath: () => ipcRenderer.invoke(IPC_COMMANDS.RUNTIME_LOG_PATH) as Promise<string>,
		logSnapshot: () => ipcRenderer.invoke(IPC_COMMANDS.LOG_SNAPSHOT) as Promise<LogBatch>,
		logTail: (maxLines: number) => ipcRenderer.invoke(IPC_COMMANDS.RUNTIME_LOG_TAIL, maxLines) as Promise<string[]>,
	},
	// Fire-and-forget: the guard may show a modal, and the renderer has nothing
	// to learn from the outcome.
	app: {
		quit: () => ipcRenderer.send(IPC_COMMANDS.APP_QUIT),
		setUnsavedFiles: (dirty: boolean) => {
			ipcRenderer.sendSync(IPC_COMMANDS.APP_FILE_DRAFTS, dirty);
		},
		pathForFile: (file: File) => webUtils.getPathForFile(file),
	},

	rpc: {
		...createSessionRpcClient(rpcCommand),
		commandWithOptions: (cmd: RpcCommand, options?: IpcRpcDispatchOptions, timeoutMs?: number) =>
			ipcRenderer.invoke(IPC_COMMANDS.RPC_COMMAND, {
				command: cmd,
				timeoutMs: timeoutMs ?? timeoutForCommand(cmd),
				...(options ?? {}),
			}) as Promise<RpcResponse>,
		commandForTab: (tabId: string, cmd: RpcCommand, timeoutMs?: number, options?: IpcRpcDispatchOptions) =>
			ipcRenderer.invoke(IPC_COMMANDS.RPC_COMMAND_FOR_TAB, {
				tabId,
				command: cmd,
				timeoutMs: timeoutMs ?? timeoutForCommand(cmd),
				...(options ?? {}),
			}) as Promise<RpcResponse>,
	},

	events: {
		onBatch: (callback: (events: AgentSessionEvent[]) => void) =>
			subscribeActiveTab<AgentSessionEvent[]>(IPC_EVENTS.EVENTS_BATCH, callback),
		onSidecarStatus: (callback: (status: IpcSidecarStatusPayload) => void) =>
			subscribeActiveTab<IpcSidecarStatusPayload>(IPC_EVENTS.SIDECAR_STATUS, callback),
		onTabStatus: (callback: (payload: IpcTabStatusPayload) => void) =>
			subscribe<IpcTabStatusPayload>(IPC_EVENTS.TAB_STATUS, callback),
		onExtensionUi: (callback: (request: ExtensionUIRequest, tabId: string) => void) =>
			subscribe<{ request: ExtensionUIRequest; tabId: string }>(IPC_EVENTS.EXTENSION_UI, data =>
				callback(data.request, data.tabId),
			),
		onHostToolCall: (callback: (request: HostToolCallRequest) => void) =>
			subscribe<{ request: HostToolCallRequest }>(IPC_EVENTS.HOST_TOOL_CALL, data => callback(data.request)),
		onHostUriRequest: (callback: (request: HostUriRequest) => void) =>
			subscribe<{ request: HostUriRequest }>(IPC_EVENTS.HOST_URI_REQUEST, data => callback(data.request)),
		onSubagentFrame: (callback: (frame: SubagentFrame) => void) =>
			subscribeActiveTab<SubagentFrame>(IPC_EVENTS.SUBAGENT_FRAME, callback),
		onLiveFrame: (callback: (frame: RpcLiveFrame) => void) =>
			subscribeActiveTab<RpcLiveFrame>(IPC_EVENTS.LIVE_FRAME, callback),
		onBtwFrame: (callback: (frame: RpcBtwFrame) => void) =>
			subscribeActiveTab<RpcBtwFrame>(IPC_EVENTS.BTW_FRAME, callback),
		onModelCatalogUpdate: (callback: (frame: ModelCatalogUpdateFrame) => void) =>
			subscribeActiveTab<ModelCatalogUpdateFrame>(IPC_EVENTS.MODEL_CATALOG_UPDATE, callback),
		onCommandsUpdate: (callback: (commands: AvailableCommand[]) => void) =>
			subscribeActiveTab<AvailableCommand[]>(IPC_EVENTS.COMMANDS_UPDATE, callback),
		onConfigUpdate: (callback: (payload: ConfigUpdateFrame) => void) =>
			subscribeActiveTab<ConfigUpdateFrame>(IPC_EVENTS.CONFIG_UPDATE, callback),
		onSessionsChanged: (callback: () => void) => subscribe<undefined>(IPC_EVENTS.SESSIONS_CHANGED, () => callback()),
		onMemoryChanged: (callback: (change: IpcMemoryChange) => void) =>
			subscribe<IpcMemoryChange>(IPC_EVENTS.MEMORY_CHANGED, callback),
		onLogLines: (callback: (lines: string[]) => void) =>
			subscribe<LogBatch>(IPC_EVENTS.LOG_LINE, batch => callback(batch.lines)),
		onLogBatch: (callback: (batch: LogBatch) => void) => subscribe<LogBatch>(IPC_EVENTS.LOG_LINE, callback),
		onPromptResult: (callback: (frame: PromptResultFrame) => void) =>
			subscribeActiveTab<PromptResultFrame>(IPC_EVENTS.PROMPT_RESULT, callback),
		onCommandOutput: (callback: (frame: CommandOutputFrame) => void) =>
			subscribeActiveTab<CommandOutputFrame>(IPC_EVENTS.COMMAND_OUTPUT, callback),
		onSessionInfoUpdate: (callback: (frame: SessionInfoUpdateFrame) => void) =>
			subscribeActiveTab<SessionInfoUpdateFrame>(IPC_EVENTS.SESSION_INFO_UPDATE, callback),
		onExtensionError: (callback: (frame: ExtensionErrorFrame) => void) =>
			subscribeActiveTab<ExtensionErrorFrame>(IPC_EVENTS.EXTENSION_ERROR, callback),
		onTabBatch: (callback: (events: AgentSessionEvent[], tabId: string) => void) =>
			subscribeTab<AgentSessionEvent[]>(IPC_EVENTS.EVENTS_BATCH, callback),
		onTabSidecarStatus: (callback: (status: IpcSidecarStatusPayload, tabId: string) => void) =>
			subscribeTab<IpcSidecarStatusPayload>(IPC_EVENTS.SIDECAR_STATUS, callback),
		onTabSubagentFrame: (callback: (frame: SubagentFrame, tabId: string) => void) =>
			subscribeTab<SubagentFrame>(IPC_EVENTS.SUBAGENT_FRAME, callback),
		onTabBtwFrame: (callback: (frame: RpcBtwFrame, tabId: string) => void) =>
			subscribeTab<RpcBtwFrame>(IPC_EVENTS.BTW_FRAME, callback),
		onTabDictationFrame: (callback: (frame: RpcDictationFrame, tabId: string) => void) =>
			subscribeTab<RpcDictationFrame>(IPC_EVENTS.DICTATION_FRAME, callback),
		onTabModelCatalogUpdate: (callback: (frame: ModelCatalogUpdateFrame, tabId: string) => void) =>
			subscribeTab<ModelCatalogUpdateFrame>(IPC_EVENTS.MODEL_CATALOG_UPDATE, callback),
		onTabCommandsUpdate: (callback: (commands: AvailableCommand[], tabId: string) => void) =>
			subscribeTab<AvailableCommand[]>(IPC_EVENTS.COMMANDS_UPDATE, callback),
		onTabConfigUpdate: (callback: (frame: ConfigUpdateFrame, tabId: string) => void) =>
			subscribeTab<ConfigUpdateFrame>(IPC_EVENTS.CONFIG_UPDATE, callback),
		onTabPromptResult: (callback: (frame: PromptResultFrame, tabId: string) => void) =>
			subscribeTab<PromptResultFrame>(IPC_EVENTS.PROMPT_RESULT, callback),
		onTabCommandOutput: (callback: (frame: CommandOutputFrame, tabId: string) => void) =>
			subscribeTab<CommandOutputFrame>(IPC_EVENTS.COMMAND_OUTPUT, callback),
		onTabSessionInfoUpdate: (callback: (frame: SessionInfoUpdateFrame, tabId: string) => void) =>
			subscribeTab<SessionInfoUpdateFrame>(IPC_EVENTS.SESSION_INFO_UPDATE, callback),
		onTabExtensionError: (callback: (frame: ExtensionErrorFrame, tabId: string) => void) =>
			subscribeTab<ExtensionErrorFrame>(IPC_EVENTS.EXTENSION_ERROR, callback),
		onMenuAction: (callback: (action: MenuAction, payload?: MenuActionPayload) => void) =>
			subscribe<{ action: MenuAction } & MenuActionPayload>(IPC_EVENTS.MENU_ACTION, data =>
				callback(data.action, data),
			),
		onDeepLink: (callback: (link: DeepLinkPayload) => void) => {
			let disposed = false;
			const pull = async () => {
				try {
					const links: DeepLinkPayload[] = await ipcRenderer.invoke(IPC_COMMANDS.DEEP_LINK_CONSUME);
					if (disposed || !Array.isArray(links)) return;
					for (const link of links) {
						if (disposed) return;
						try {
							callback(link);
						} catch (error) {
							reportPreloadError(IPC_EVENTS.DEEP_LINK, error);
						}
					}
				} catch (error) {
					if (!disposed) reportPreloadError(IPC_COMMANDS.DEEP_LINK_CONSUME, error);
				}
			};
			const unsubscribe = subscribe<undefined>(IPC_EVENTS.DEEP_LINK, () => {
				void pull();
			});
			void pull();
			return () => {
				disposed = true;
				unsubscribe();
			};
		},
		onUpdaterStatus: (callback: (status: UpdateStatus) => void) =>
			subscribe<UpdateStatus>(IPC_EVENTS.UPDATER_STATUS, callback),
		onTerminalFrame: (callback: (payload: IpcTerminalFramePayload) => void) =>
			subscribe<IpcTerminalFramePayload>(IPC_EVENTS.TERMINAL_FRAME, callback),
		onBrowserState: (callback: (state: IpcBrowserState) => void) =>
			subscribe<IpcBrowserState>(IPC_EVENTS.BROWSER_STATE, callback),
		onBrowserKey: (callback: (payload: IpcBrowserKeyPayload) => void) =>
			subscribe<IpcBrowserKeyPayload>(IPC_EVENTS.BROWSER_KEY, callback),
	},

	browser: {
		getState: (tabId: string) => ipcRenderer.invoke(IPC_COMMANDS.BROWSER_GET_STATE, { tabId }),
		open: (tabId: string, url: string) => ipcRenderer.invoke(IPC_COMMANDS.BROWSER_OPEN, { tabId, url }),
		action: (payload: IpcBrowserActionPayload) => ipcRenderer.invoke(IPC_COMMANDS.BROWSER_ACTION, payload),
		// Fire-and-forget: the panel reports its rect on every layout change.
		setViewport: (payload: IpcBrowserViewportPayload) => {
			ipcRenderer.send(IPC_COMMANDS.BROWSER_SET_VIEWPORT, payload);
		},
		capture: (tabId: string) => ipcRenderer.invoke(IPC_COMMANDS.BROWSER_CAPTURE, { tabId }),
		setShortcuts: (chords: string[]) => {
			ipcRenderer.send(IPC_COMMANDS.BROWSER_SET_SHORTCUTS, { chords });
		},
	},

	updater: {
		check: () => ipcRenderer.invoke(IPC_COMMANDS.UPDATER_CHECK),
		download: () => ipcRenderer.invoke(IPC_COMMANDS.UPDATER_DOWNLOAD),
		apply: () => ipcRenderer.invoke(IPC_COMMANDS.UPDATER_APPLY),
		getStatus: () => ipcRenderer.invoke(IPC_COMMANDS.UPDATER_GET_STATUS),
		version: () => ipcRenderer.invoke(IPC_COMMANDS.UPDATER_VERSION),
	},

	ui: {
		respondExtensionUi: (response: ExtensionUIResponse) => {
			void ipcRenderer
				.invoke(IPC_COMMANDS.EXTENSION_UI_RESPOND, { response })
				.catch(error => reportPreloadError(IPC_COMMANDS.EXTENSION_UI_RESPOND, error));
		},
		sendHostToolResult: (result: HostToolResult) => {
			void ipcRenderer
				.invoke(IPC_COMMANDS.HOST_TOOL_RESULT, { result })
				.catch(error => reportPreloadError(IPC_COMMANDS.HOST_TOOL_RESULT, error));
		},
		sendHostToolUpdate: (update: HostToolUpdate) => {
			void ipcRenderer
				.invoke(IPC_COMMANDS.HOST_TOOL_UPDATE, { update })
				.catch(error => reportPreloadError(IPC_COMMANDS.HOST_TOOL_UPDATE, error));
		},
		sendHostUriResult: (result: HostUriResult) => {
			void ipcRenderer
				.invoke(IPC_COMMANDS.HOST_URI_RESULT, { result })
				.catch(error => reportPreloadError(IPC_COMMANDS.HOST_URI_RESULT, error));
		},
	},

	scheduler: {
		snapshot: () => ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_GET_SNAPSHOT) as Promise<SchedulerSnapshot>,
		validate: (draft: TaskDraft, editingId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_VALIDATE, { draft, editingId }) as Promise<DraftProblem[]>,
		create: (draft: TaskDraft) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_CREATE, { draft }) as Promise<TaskSaveResult>,
		update: (taskId: string, config: TaskConfig) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_UPDATE, { taskId, config }) as Promise<TaskSaveResult>,
		setEnabled: (taskId: string, enabled: boolean) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_SET_ENABLED, { taskId, enabled }) as Promise<TaskSaveResult>,
		archive: (taskId: string, cancelLive: boolean) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_ARCHIVE, { taskId, cancelLive }) as Promise<void>,
		remove: (taskId: string) => ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_DELETE, { taskId }) as Promise<boolean>,
		runNow: (taskId: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_RUN_NOW, { taskId }) as Promise<TaskRun | null>,
		cancelRun: (runId: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_CANCEL_RUN, { runId }) as Promise<boolean>,
		review: (runId: string, decision: "accepted" | "rejected", note?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_REVIEW, { runId, decision, note }) as Promise<TaskRun | null>,
		setPaused: (paused: boolean) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_SET_PAUSED, { paused }) as Promise<void>,
		setLimits: (patch: Partial<Pick<SchedulerLimits, "maxConcurrentRuns" | "retainDays">>) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_SET_LIMITS, { patch }) as Promise<void>,
		insights: (periodDays: number, taskId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_INSIGHTS, { periodDays, taskId }) as Promise<SchedulerInsights>,
		getRun: (runId: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_GET_RUN, { runId }) as Promise<TaskRun | null>,
		taskRuns: (taskId: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_TASK_RUNS, { taskId }) as Promise<TaskRun[]>,
		revisions: (taskId: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_REVISIONS, { taskId }) as Promise<TaskRevision[]>,
		onSnapshot: (callback: (snapshot: SchedulerSnapshot) => void) =>
			subscribe<SchedulerSnapshot>(IPC_EVENTS.SCHEDULER_SNAPSHOT, callback),
		onProgress: (callback: (runId: string, progress: RunProgress) => void) =>
			subscribe<{ runId: string; progress: RunProgress }>(IPC_EVENTS.SCHEDULER_PROGRESS, data =>
				callback(data.runId, data.progress),
			),
		onOpen: (callback: (target: SchedulerOpenTarget) => void) =>
			subscribe<SchedulerOpenTarget>(IPC_EVENTS.SCHEDULER_OPEN, callback),
		notices: () => ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_GET_NOTICES) as Promise<TaskNotice[]>,
		markNoticesRead: (ids?: string[]) =>
			ipcRenderer.invoke(IPC_COMMANDS.SCHEDULER_MARK_NOTICES_READ, { ids }) as Promise<void>,
		onNotices: (callback: (notices: TaskNotice[]) => void) =>
			subscribe<TaskNotice[]>(IPC_EVENTS.SCHEDULER_NOTICES, callback),
	},
	sessions: {
		list: (scope: "local" | "global") =>
			ipcRenderer.invoke(IPC_COMMANDS.SESSIONS_LIST, { scope }) as Promise<SessionInfo[]>,
		delete: (sessionPath: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SESSIONS_DELETE, { sessionPath }) as Promise<void>,
		rename: (sessionPath: string, name: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SESSIONS_RENAME, { sessionPath, name }) as Promise<void>,
		readOffline: (sessionPath: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SESSIONS_READ_OFFLINE, {
				sessionPath,
			}) as Promise<IpcOfflineSessionReadResult>,
		search: (query: string, scope: "local" | "global") =>
			ipcRenderer.invoke(IPC_COMMANDS.SESSIONS_SEARCH, { query, scope }) as Promise<SessionContentMatch[]>,
		searchConversations: (query: string, cwd?: string | null, options?: ConversationSearchQueryOptions) =>
			ipcRenderer.invoke(IPC_COMMANDS.CONVERSATIONS_SEARCH, {
				query,
				cwd,
				...(options?.caseSensitive ? { caseSensitive: true } : {}),
				...(options?.regex ? { regex: true } : {}),
				...(options?.sort ? { sort: options.sort } : {}),
			} satisfies IpcConversationSearchPayload) as Promise<ConversationSearchResponse>,
		openInNewWindow: (payload: IpcSessionOpenNewWindowPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.SESSION_OPEN_NEW_WINDOW, payload) as Promise<boolean>,
		consumePendingOpen: () => ipcRenderer.invoke(IPC_COMMANDS.SESSION_CONSUME_PENDING) as Promise<string | null>,
	},

	tabs: {
		list: () => ipcRenderer.invoke(IPC_COMMANDS.GET_TABS) as Promise<IpcTabInfo[]>,
		spawn: (payload: IpcSpawnTabPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.SPAWN_TAB, payload) as Promise<IpcSpawnTabResult | null>,
		close: async (tabId: string) => {
			const closed = (await ipcRenderer.invoke(IPC_COMMANDS.CLOSE_TAB, { tabId })) as boolean;
			if (closed && activeTabId === tabId) activeTabId = null;
			return closed;
		},
		setActive: async (tabId: string) => {
			const seq = ++activeTabSeq;
			const switched = (await ipcRenderer.invoke(IPC_COMMANDS.SET_ACTIVE_TAB, { tabId })) as boolean;
			if (switched && seq === activeTabSeq) activeTabId = tabId;
			return switched;
		},
		setView: async (focusedTabId: string, visibleTabIds: string[], groups?: IpcTabGroup[], folderId?: string) => {
			const seq = ++activeTabSeq;
			const payload: IpcSetTabViewPayload = { focusedTabId, visibleTabIds, groups, folderId };
			const switched = (await ipcRenderer.invoke(IPC_COMMANDS.SET_TAB_VIEW, payload)) as boolean;
			if (switched && seq === activeTabSeq) activeTabId = focusedTabId;
			return switched;
		},
		setOrder: (tabIds: string[]) => {
			const payload: IpcSetTabOrderPayload = { tabIds };
			return ipcRenderer.invoke(IPC_COMMANDS.SET_TAB_ORDER, payload) as Promise<boolean>;
		},
		getSessionOwner: (sessionPath: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GET_SESSION_OWNER, { sessionPath }) as Promise<IpcSessionOwner | null>,
	},

	stats: {
		fetch: (path: string, params?: Record<string, string>) =>
			ipcRenderer.invoke(IPC_COMMANDS.STATS_FETCH, { path, params }),
		url: () => ipcRenderer.invoke(IPC_COMMANDS.STATS_URL) as Promise<IpcStatsUrlResult>,
	},

	bench: {
		run: (options: IpcBenchmarkRunOptions) =>
			ipcRenderer.invoke(IPC_COMMANDS.BENCH_RUN, options) as Promise<IpcBenchmarkRunResult>,
		abort: () => ipcRenderer.invoke(IPC_COMMANDS.BENCH_ABORT) as Promise<boolean>,
	},

	system: {
		info: () => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_INFO) as Promise<SystemInfo>,
		gpuStatus: () => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_GPU_STATUS) as Promise<GpuFallbackStatus>,
		reenableGpu: () => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_GPU_REENABLE) as Promise<{ restarted: boolean }>,
		openExternal: (url: string) => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_OPEN_EXTERNAL, url),
		fetchRemoteImage: (url: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_FETCH_REMOTE_IMAGE, url) as Promise<string | null>,
		openPath: (path: string) => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_OPEN_PATH, path) as Promise<IpcOpenPathResult>,
		resolvePaths: (paths: string[], tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_RESOLVE_PATHS, { paths, tabId }) as Promise<
				Array<IpcResolvedPath | null>
			>,
		revealPath: (path: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_REVEAL_PATH, path) as Promise<IpcOpenPathResult>,
		showSaveDialog: (defaultPath?: string, filters?: { name: string; extensions: string[] }[]) =>
			ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_SAVE_DIALOG, defaultPath, filters),
		saveTextFile: (options: {
			defaultPath: string;
			filters?: { name: string; extensions: string[] }[];
			content: string;
		}) => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_SAVE_TEXT_FILE, options),
		exportPdf: (options: { defaultPath: string; html: string }) =>
			ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_EXPORT_PDF, options),
		showOpenDialog: (
			filters?: { name: string; extensions: string[] }[],
			options?: { directory?: boolean; single?: boolean },
		) => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_OPEN_DIALOG, filters, options),
		listTerminalShells: () => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_LIST_TERMINAL_SHELLS),
		clipboardRead: () => ipcRenderer.invoke(IPC_COMMANDS.SYSTEM_CLIPBOARD_READ),
		recorderSave: (path: string, data: ArrayBuffer) =>
			ipcRenderer.invoke(IPC_COMMANDS.RECORDER_SAVE, { path, data }) as Promise<{ ok: boolean; error?: string }>,
		notify: (title: string, body?: string, options?: { dedupeKey?: string; route?: BotOpenTarget }) => {
			void ipcRenderer
				.invoke(IPC_COMMANDS.SYSTEM_NOTIFY, {
					title,
					body,
					...(options?.dedupeKey ? { dedupeKey: options.dedupeKey } : {}),
					...(options?.route ? { route: options.route } : {}),
				})
				.catch(error => reportPreloadError(IPC_COMMANDS.SYSTEM_NOTIFY, error));
		},
	},

	themes: {
		list: () => ipcRenderer.invoke(IPC_COMMANDS.THEMES_LIST) as Promise<IpcCustomThemes>,
		openFolder: () => ipcRenderer.invoke(IPC_COMMANDS.THEMES_OPEN_FOLDER) as Promise<IpcOpenPathResult>,
		save: request => ipcRenderer.invoke(IPC_COMMANDS.THEMES_SAVE, request) as Promise<IpcSaveCustomThemeResult>,
		delete: fileName =>
			ipcRenderer.invoke(IPC_COMMANDS.THEMES_DELETE, { fileName }) as Promise<IpcDeleteCustomThemeResult>,
		onChanged: callback => subscribe<IpcCustomThemes>(IPC_EVENTS.THEMES_CHANGED, callback),
	},

	prefs: {
		onLanguageChanged: callback => subscribe<Language>(IPC_EVENTS.LANGUAGE_CHANGED, callback),
		onKeymapChanged: callback => subscribe<void>(IPC_EVENTS.KEYMAP_CHANGED, () => callback()),
		onSidebarPrefsChanged: callback => subscribe<IpcSidebarPrefsBlob>(IPC_EVENTS.SIDEBAR_PREFS_CHANGED, callback),
		windowToggleStatus: () =>
			ipcRenderer.invoke(IPC_COMMANDS.PREFS_WINDOW_TOGGLE_STATUS) as Promise<IpcWindowToggleStatus>,
		...botIpcNamespaces.prefs,
		setKeyboardLayout: layout => ipcRenderer.invoke(IPC_COMMANDS.PREFS_KEYBOARD_LAYOUT, layout),
		get: (key?: string) => ipcRenderer.invoke(IPC_COMMANDS.PREFS_GET, { key }),
		set: (key: string, value: unknown) => ipcRenderer.invoke(IPC_COMMANDS.PREFS_SET, { key, value }),
		patchSidebar: (patch: IpcSidebarPrefsPatch) =>
			ipcRenderer.invoke(IPC_COMMANDS.PREFS_PATCH_SIDEBAR, patch) as Promise<IpcSidebarPrefsBlob>,
		updateLaunchProfile: (cwd, patch) => ipcRenderer.invoke(IPC_COMMANDS.PREFS_UPDATE_LAUNCH_PROFILE, { cwd, patch }),
	},

	settingsTransfer: {
		export: request => ipcRenderer.invoke(IPC_COMMANDS.SETTINGS_EXPORT, request),
		pickImport: () => ipcRenderer.invoke(IPC_COMMANDS.SETTINGS_IMPORT_PICK),
		applyImport: request => ipcRenderer.invoke(IPC_COMMANDS.SETTINGS_IMPORT_APPLY, request),
	},

	sidecar: {
		restart: (payload?: IpcSidecarRestartPayload) => ipcRenderer.invoke(IPC_COMMANDS.SIDECAR_RESTART, payload),
		selectProject: () => ipcRenderer.invoke(IPC_COMMANDS.SIDECAR_SELECT_PROJECT),
		setProject: (cwd: string) => ipcRenderer.invoke(IPC_COMMANDS.SIDECAR_SET_PROJECT, { cwd }),
		defaultWorkspace: () => ipcRenderer.invoke(IPC_COMMANDS.SIDECAR_DEFAULT_WORKSPACE) as Promise<string>,
		getStatus: () => ipcRenderer.invoke(IPC_COMMANDS.SIDECAR_STATUS_GET),
		getProxyWarnings: () => ipcRenderer.invoke(IPC_COMMANDS.SIDECAR_PROXY_WARNINGS),
	},

	tray: {
		pushState: (state: TrayState) => ipcRenderer.send(IPC_EVENTS.TRAY_STATE_PUSH, state),
	},

	progress: {
		set: (state: RunProgressState) => ipcRenderer.send(IPC_EVENTS.PROGRESS_SET, state),
	},

	botHost: botIpcNamespaces.botHost,
	bots: botIpcNamespaces.bots,

	platform: process.platform,
	windowChrome: {
		isFullScreen: () => ipcRenderer.invoke(IPC_COMMANDS.WINDOW_IS_FULLSCREEN) as Promise<boolean>,
		onFullScreenChange: (callback: (fullScreen: boolean) => void) =>
			subscribe<boolean>(IPC_EVENTS.WINDOW_FULLSCREEN, callback),
		onNavigateHistory: (callback: (direction: -1 | 1) => void) =>
			subscribe<-1 | 1>(IPC_EVENTS.APP_NAVIGATE_HISTORY, callback),
		setCaptionColors: (colors: CaptionColors) => ipcRenderer.send(IPC_EVENTS.WINDOW_CAPTION_COLORS, colors),
		showAppMenu: (anchor: { x: number; y: number }) => ipcRenderer.send(IPC_EVENTS.WINDOW_APP_MENU, anchor),
	},

	models: {
		listProviders: () => ipcRenderer.invoke(IPC_COMMANDS.MODELS_PROVIDERS_LIST) as Promise<CustomProviderView[]>,
		upsertProvider: (input: CustomProviderInput) =>
			ipcRenderer.invoke(IPC_COMMANDS.MODELS_PROVIDER_UPSERT, input) as Promise<void>,
		deleteProvider: (id: string) => ipcRenderer.invoke(IPC_COMMANDS.MODELS_PROVIDER_DELETE, id) as Promise<void>,
		getFallbackImageCountBudget: () =>
			ipcRenderer.invoke(IPC_COMMANDS.MODELS_IMAGE_BUDGET_GET) as Promise<number | "off" | null>,
		setFallbackImageCountBudget: (value: number | "off" | null) =>
			ipcRenderer.invoke(IPC_COMMANDS.MODELS_IMAGE_BUDGET_SET, value) as Promise<void>,
		openConfig: () =>
			ipcRenderer.invoke(IPC_COMMANDS.MODELS_CONFIG_OPEN) as Promise<{ path: string; opened: boolean }>,
		notifyCredentialsChanged: (payload?: IpcNotifyModelsChangedPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.MODELS_NOTIFY_CREDENTIALS_CHANGED, payload) as Promise<void>,
		onChanged: callback => {
			const handler = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) =>
				callback(payload);
			ipcRenderer.on(IPC_EVENTS.MODELS_CONFIG_CHANGED, handler);
			return () => ipcRenderer.removeListener(IPC_EVENTS.MODELS_CONFIG_CHANGED, handler);
		},
	},

	fs: {
		explore: (payload: IpcFsExplorePayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_EXPLORE, payload) as Promise<IpcFsListResult>,
		openEdit: (payload: IpcFsEditPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_OPEN_EDIT, payload) as Promise<IpcFsEditResult>,
		saveEdit: (payload: IpcFsSaveEditPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_SAVE_EDIT, payload) as Promise<IpcFsEditResult>,
		createEntry: (payload: { path: string; kind: "file" | "directory"; tabId?: string }) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_CREATE_ENTRY, payload),
		renameEntry: (payload: { fromPath: string; toPath: string; tabId?: string }) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_RENAME_ENTRY, payload),
		deleteEntry: (payload: { path: string; tabId?: string }) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_DELETE_ENTRY, payload),
		list: (path?: string, maxDepth?: number, maxEntries?: number, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_LIST, { path, maxDepth, maxEntries, tabId }) as Promise<IpcFsListResult>,
		read: (path: string, maxBytes?: number, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_READ, { path, maxBytes, tabId }) as Promise<IpcFsReadResult>,
		readPlan: (payload: IpcFsReadPlanPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_READ_PLAN, payload) as Promise<IpcFsReadPlanResult>,
		readImage: (path: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_READ_IMAGE, { path, tabId }) as Promise<IpcFsReadImageResult>,
		openVideo: (path: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_OPEN_VIDEO, { path, tabId }) as Promise<IpcFsOpenVideoResult>,
		releaseVideo: (url: string) => ipcRenderer.invoke(IPC_COMMANDS.FS_RELEASE_VIDEO, url) as Promise<void>,
		openAudio: (path: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_OPEN_AUDIO, { path, tabId }) as Promise<IpcFsOpenAudioResult>,
		releaseAudio: (url: string) => ipcRenderer.invoke(IPC_COMMANDS.FS_RELEASE_AUDIO, url) as Promise<void>,
		documentPreview: (path: string, thumbnail: boolean, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.FS_DOCUMENT_PREVIEW, {
				path,
				thumbnail,
				tabId,
			}) as Promise<DocumentPreviewResult>,
	},

	pluginCatalog: {
		logo: (owner: string) => ipcRenderer.invoke(IPC_COMMANDS.PLUGIN_LOGO, owner) as Promise<string | null>,
		inspect: (payload: IpcPluginInspectPayload) =>
			ipcRenderer.invoke(IPC_COMMANDS.PLUGIN_INSPECT, payload) as Promise<IpcPluginInspection>,
	},

	editor: {
		openExternal: (content: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.EDITOR_OPEN_EXTERNAL, { content }) as Promise<{
				ok: boolean;
				unavailable: boolean;
				text: string | null;
				error?: string;
			}>,
	},

	git: {
		status: (tabId?: string) => ipcRenderer.invoke(IPC_COMMANDS.GIT_STATUS, { tabId }),
		stage: (paths?: string[], tabId?: string) => ipcRenderer.invoke(IPC_COMMANDS.GIT_STAGE, { paths, tabId }),
		unstage: (paths?: string[], tabId?: string) => ipcRenderer.invoke(IPC_COMMANDS.GIT_UNSTAGE, { paths, tabId }),
		discard: (targetPath: string, untracked?: boolean, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GIT_DISCARD, { targetPath, untracked, tabId }),
		commit: (message: string, amend?: boolean, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GIT_COMMIT, { message, amend, tabId }),
		checkout: (branch: string, create?: boolean, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GIT_CHECKOUT, { branch, create, tabId }),
		stash: (action: "push" | "pop" | "drop", options?: { message?: string; ref?: string }, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GIT_STASH, { action, options, tabId }),
		sync: (action: "fetch" | "pull" | "push", tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GIT_SYNC, { action, tabId }),
		revertPatch: (patch: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.GIT_REVERT_PATCH, { patch, tabId }),
	},

	templates: {
		list: (tabId?: string) => ipcRenderer.invoke(IPC_COMMANDS.TEMPLATES_LIST, { tabId }),
		save: (payload: Parameters<OmpApi["templates"]["save"]>[0], tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.TEMPLATES_SAVE, { payload, tabId }),
		remove: (scope: "user" | "project", name: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.TEMPLATES_DELETE, { scope, name, tabId }),
	},

	pr: {
		comments: (prNumber: number, tabId?: string, repo?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.PR_COMMENTS, { prNumber, tabId, repo }),
		review: (
			prNumber: number,
			action: "approve" | "request-changes" | "comment",
			body: string,
			tabId?: string,
			repo?: string,
		) => ipcRenderer.invoke(IPC_COMMANDS.PR_REVIEW, { prNumber, action, body, tabId, repo }),
		merge: (prNumber: number, method: "merge" | "squash" | "rebase", tabId?: string, repo?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.PR_MERGE, { prNumber, method, tabId, repo }),
	},

	checkpoints: {
		capture: (sessionKey: string, options: { label: string; entryId?: string; paths?: string[] }, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.CHECKPOINT_CAPTURE, { sessionKey, options, tabId }),
		bindEntry: (sessionKey: string, checkpointId: string, entryId: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.CHECKPOINT_BIND_ENTRY, { sessionKey, checkpointId, entryId, tabId }),
		list: (sessionKey: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.CHECKPOINT_LIST, { sessionKey, tabId }),
		restore: (sessionKey: string, checkpointId: string, tabId?: string) =>
			ipcRenderer.invoke(IPC_COMMANDS.CHECKPOINT_RESTORE, { sessionKey, checkpointId, tabId }),
	},

	quickLauncher: {
		toggle: () => ipcRenderer.invoke(IPC_COMMANDS.QUICK_LAUNCHER_TOGGLE),
		submit: (payload: { prompt: string; cwd?: string; autoSend?: boolean }) =>
			ipcRenderer.invoke(IPC_COMMANDS.QUICK_LAUNCHER_SUBMIT, payload),
	},

	screenAsk: botIpcNamespaces.screenAsk,
};

contextBridge.exposeInMainWorld("omp", api);
