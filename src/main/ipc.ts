/**
 * Registers all IPC handlers and wires sidecar events to renderer windows.
 */
import { randomUUID } from "node:crypto";
import { type Dirent, existsSync, type FSWatcher, promises as fsp, readFileSync, watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	session as electronSession,
	ipcMain,
	Menu,
	Notification,
	net,
	protocol,
	safeStorage,
	shell,
} from "electron";
import { parseDocument } from "yaml";
import { BOT_IPC_CONTRACT, type BotIpcCommandKey, type BotIpcHandlerSignature } from "../shared/bot-ipc-contract";
import type {
	BotAgentWait,
	BotDeleteFileOptions,
	BotDoctorHealAction,
	BotDoctorHealResult,
	BotDoctorReport,
	BotExternalVaultProviderConfig,
	BotExternalVaultProviderId,
	BotExternalVaultProviderStatus,
	BotFileWatchTestResult,
	BotGroupSession,
	BotLabServiceAction,
	BotManageExtensionResult,
	BotManageLabServiceOptions,
	BotManageLabServiceResult,
	BotMcpGrantCallLog,
	BotMcpGrantPublic,
	BotMigrationBundle,
	BotMigrationImportOptions,
	BotMigrationResult,
	BotProfile,
	BotRetryDelegationResult,
	BotSelfExtensionAction,
	BotSpeculativeDiffResult,
	BotTerminalEvent,
	BotTerminalOpenOptions,
	BotTerminalOpenResult,
	BotVaultEntry,
	BotVaultSecretKind,
	BotVaultSecretMetaPatch,
	BotWakeAgentWaitResult,
	StartGroupSessionInput,
	UpdateBotMcpGrantInput,
} from "../shared/bot-protocol";
import { CONFIG_EDITOR_PREF, readConfigEditor } from "../shared/config-editor";
import { KEYMAP_DISABLED_PREF, KEYMAP_OVERRIDES_PREF } from "../shared/hotkeys";
import type {
	BotOpenTarget,
	ConversationSearchResponse,
	CustomProviderInput,
	FsTreeEntry,
	IpcBenchmarkRunOptions,
	IpcBenchmarkRunResult,
	IpcBrowserActionPayload,
	IpcBrowserViewportPayload,
	IpcCloseTabPayload,
	IpcConversationSearchPayload,
	IpcDeleteCustomThemeResult,
	IpcExtensionUiRespondPayload,
	IpcFsEditPayload,
	IpcFsExplorePayload,
	IpcFsListPayload,
	IpcFsReadImagePayload,
	IpcFsReadImageResult,
	IpcFsReadPayload,
	IpcFsReadPlanPayload,
	IpcFsReadPlanResult,
	IpcFsSaveEditPayload,
	IpcGetSessionOwnerPayload,
	IpcHostToolResultPayload,
	IpcHostToolUpdatePayload,
	IpcHostUriResultPayload,
	IpcNotifyModelsChangedPayload,
	IpcNotifyPayload,
	IpcOfflineSessionMessage,
	IpcOfflineSessionReadResult,
	IpcOpenPathResult,
	IpcPluginInspectPayload,
	IpcPrefsGetPayload,
	IpcPrefsSetPayload,
	IpcResolvedPath,
	IpcRpcCommandForTabPayload,
	IpcRpcCommandPayload,
	IpcSaveCustomThemeRequest,
	IpcSaveCustomThemeResult,
	IpcSessionOpenNewWindowPayload,
	IpcSessionsDeletePayload,
	IpcSessionsListPayload,
	IpcSessionsRenamePayload,
	IpcSessionsSearchPayload,
	IpcSetActiveTabPayload,
	IpcSetTabOrderPayload,
	IpcSetTabViewPayload,
	IpcSidebarPrefsBlob,
	IpcSidebarPrefsPatch,
	IpcSidecarRestartPayload,
	IpcSpawnTabPayload,
	IpcStatsFetchPayload,
	IpcStatsUrlResult,
	IpcUpdateLaunchProfilePayload,
	SessionContentMatch,
} from "../shared/ipc-types";
import {
	type CaptionColors,
	IPC_COMMANDS,
	IPC_EVENTS,
	type ModelsConfigChangedPayload,
	type RunProgressState,
	type TerminalShellOption,
	type TrayState,
} from "../shared/ipc-types";
import { isLanguage } from "../shared/languages";
import { parseLaunchProfile } from "../shared/launch-profile";
import type { DroppedProxy } from "../shared/proxy";
import { timeoutForCommand } from "../shared/rpc-client";
import type { RpcCommand, RpcSessionState } from "../shared/rpc-types";
import { isSessionOutputPath } from "../shared/session-output";
import {
	countBundleItems,
	MAX_SETTINGS_BUNDLE_BYTES,
	parseSettingsTransferBundle,
	type SettingsTransferBundle,
	type SettingsTransferExportRequest,
	type SettingsTransferExportResult,
	type SettingsTransferImportApplyRequest,
	type SettingsTransferPreview,
} from "../shared/settings-transfer";
import { agentDir } from "./agent-paths";
import { requestQuitWithTrigger } from "./app-quit";
import { isWatchedAuthDbFilename, readAuthCredentialsDigest } from "./auth-db-watcher";
import { BenchmarkRunner } from "./benchmark-runner";
import {
	BotHostCredentialStore,
	createFileBackedEncryption,
	createVersionedBotCredentialStorage,
} from "./bot-credentials";
import type { BrowserHost } from "./browser-host";
import {
	bindWorkspaceCheckpointEntry,
	captureWorkspaceCheckpoint,
	listWorkspaceCheckpoints,
	restoreWorkspaceCheckpoint,
} from "./checkpoints";
import type { ConversationIndex } from "./conversation-index";
import {
	type CustomThemesWatcher,
	customThemesDir,
	deleteCustomTheme,
	readCustomThemes,
	saveCustomTheme,
} from "./custom-themes";
import { relaunchArguments } from "./deep-link";
import { ensureDefaultWorkspace } from "./default-workspace";
import { readDocumentPreview } from "./document-preview";
import { openInExternalEditor, openMacConfigEditor } from "./editor";
import { setWindowFileDrafts } from "./file-draft-guard";
import { readImageFile } from "./fs-image";
import { VIDEO_SCHEME, VideoFiles } from "./fs-video";
import {
	gitCheckoutBranch,
	gitCommit,
	gitDiscard,
	gitRevertPatch,
	gitStage,
	gitStash,
	gitStatusDetailed,
	gitSync,
	gitUnstage,
} from "./git-ops";
import {
	clearGpuFallbackMarker,
	filterGpuRelaunchArgs,
	getGpuFallbackStatus,
	markGpuShutdownInProgress,
} from "./gpu-fallback";
import { mainT } from "./i18n";
import { buildLocalModelAuthSeed } from "./local-bot/agent-seed";
import type { LocalDockerManager } from "./local-bot/docker-manager";
import type { LocalBotRuntime } from "./local-bot/runtime";
import type { SshBotDeployer } from "./local-bot/ssh-deployer";
import type { LogWatcher } from "./log-watcher";
import type { MemoryWatcher } from "./memory-watcher";
import { createMenu } from "./menu";
import {
	deleteModelsProvider,
	getFallbackImageCountBudget,
	listModelsProviders,
	modelsPath,
	setFallbackImageCountBudget,
	upsertModelsProvider,
} from "./models-config";
import { PluginCatalog } from "./plugin-catalog";
import { getPrComments, mergePr, submitPrReview } from "./pr-ops";
import { getPrefsCache } from "./prefs-cache";
import { deletePromptTemplate, listPromptTemplates, savePromptTemplate } from "./prompt-templates";
import {
	isQuickLauncherWindow,
	markMainWindowReadyForQuickPrompt,
	submitQuickLauncherPrompt,
	toggleQuickLauncher,
} from "./quick-launcher";
import { fetchRemoteImage } from "./remote-image";
import { RpcPreSendError } from "./rpc-client";
import { runtimeLogPath, writeRuntimeLog } from "./runtime-log";
import type { SchedulerHost } from "./scheduler/host";
import {
	claimPendingScreenAskToken,
	claimScreenAskCapture,
	dismissScreenAsk,
	dockScreenAskWindow,
	isScreenAskWindow,
	openScreenAsk,
	openScreenAskTargetInMain,
	openScreenCapturePrivacySettings,
	submitScreenAskToCoding,
} from "./screen-ask";
import type { SessionIndex } from "./session-index";
import { resolveSessionLocalRoot, resolveSessionOutputPath } from "./session-output-paths";
import { applySettingsTransferBundle, buildSettingsTransferBundle, writeTextAtomically } from "./settings-transfer";
import { resolveEditorCommand } from "./shell-env";
import { applyGlobalShortcuts, screenAskShortcutStatus, updateKeyboardLayout, windowToggleStatus } from "./shortcuts";
import type { SidecarManager } from "./sidecar";
import type { SidecarPool } from "./sidecar-pool";
import type { StatsClient } from "./stats-client";
import type { Revive } from "./stats-restart-policy";
import { spawnTabForWindow } from "./tab-spawn";
import { detectAvailableTerminalShells } from "./terminal-shells";
import { setTrayState } from "./tray";
import { aggregateTrayStatus } from "./tray-labels";
import { appVersion } from "./updater";
import type { SpawnWindow, WindowManager } from "./window";
import { browseWorkspace, searchWorkspace } from "./workspace-explorer";
import { openWorkspaceEdit, saveWorkspaceEdit } from "./workspace-file-editor";
import { createWorkspaceEntry, deleteWorkspaceEntry, renameWorkspaceEntry } from "./workspace-fs-crud";
import { resolveExistingPath, resolveWithin, toAbsolutePath } from "./workspace-paths";

export interface IpcDeps {
	sidecarPool: SidecarPool;
	/** Every agent tab's built-in browser panel. */
	browserHost: BrowserHost;
	sessionIndex: SessionIndex;
	statsClient: StatsClient;
	/** Demand-driven revive for the bundled stats server (no server → "exhausted"). */
	statsRestart: () => Revive;
	/** Reset the stats server's idle shutdown timer on active reads. */
	statsTouch?: () => void;
	logWatcher: LogWatcher;
	memoryWatcher: MemoryWatcher;
	customThemesWatcher: CustomThemesWatcher;
	/** Message-level session search; null when its database could not be opened. */
	conversationIndex: ConversationIndex | null;
	/** Lazy initializer for conversationIndex when deferred past cold boot. */
	ensureConversationIndex?: () => Promise<ConversationIndex | null>;
	/** Live accessor for conversationIndex without forcing initialization. */
	getConversationIndex?: () => ConversationIndex | null;
	windowManager: WindowManager;
	benchmarkBinaryPath: string | null;
	benchmarkEnv: () => Promise<NodeJS.ProcessEnv>;
	/** Resolved GUI proxy env vars for network subprocesses (`git` sync, `gh` CLI). */
	proxyEnv?: () => Promise<Record<string, string>>;
	/** Proxies kept from the agent on its next spawn, for the configuration banner. */
	proxyWarnings: () => Promise<DroppedProxy[]>;
	/** Drop cached system/GUI proxy resolution immediately when proxy prefs change. */
	invalidateProxyCache?: () => void;
	/** Spawn a window with its own sidecar (index.ts's pool-backed helper). */
	spawnWindow: SpawnWindow;
	/** Where to start when the caller has no cwd. Never the volume root: a
	 * Finder-launched app's `process.cwd()` is "/", which no session belongs in. */
	initialCwd: () => string;
	/** Scheduled tasks: owns `schedule_task` calls and hides run sessions from the sidebar. */
	schedulerHost: SchedulerHost | null;
	/** Lazy initializer for schedulerHost when deferred past cold boot. */
	ensureSchedulerReady?: () => Promise<SchedulerHost | null>;
	/** Live accessor for schedulerHost without forcing initialization. */
	getSchedulerHost?: () => SchedulerHost | null;
	localBots?: LocalBotRuntime | null;
	/** Live accessor for localBots without forcing lazy initialization. */
	getLocalBots?: () => LocalBotRuntime | null;
	/** Lazy initializer for local bots/docker/deployer when deferred past cold boot. */
	ensureBotsReady?: () => Promise<LocalBotRuntime | null>;
	/** Actionable error detail when local bots failed initialization (e.g. newer SQLite schema downgrade). */
	getLocalBotsUnavailableReason?: () => string | null;
	localDocker?: LocalDockerManager | null;
	getLocalDocker?: () => LocalDockerManager | null;
	remoteDeployer?: SshBotDeployer | null;
	getRemoteDeployer?: () => SshBotDeployer | null;
	ensurePrivateProxyBypass?: () => Promise<void>;
	/** Optional queue callback so cold-started windows never drop BOT_OPEN_TARGET (W2-14 / W2-15). */
	queuePendingBotOpenTarget?: (target: BotOpenTarget) => void;
	/** Optional one-shot consumer invoked by the renderer on mount (`BOTS_CONSUME_PENDING_OPEN_TARGET`). */
	consumePendingOpenTarget?: () => BotOpenTarget | null;
}

interface Wave2LocalBotRuntimeCapabilities {
	updateSecretMeta(keyName: string, meta: BotVaultSecretMetaPatch): Promise<BotVaultEntry>;
	getSpeculativeDiff(briefingId: string): Promise<BotSpeculativeDiffResult>;
	wakeAgentWait(waitId: string, note?: string): Promise<BotWakeAgentWaitResult>;
	extendAgentWait(waitId: string, hours: number): Promise<BotAgentWait | null>;
	manageSelfExtension(
		slug: string,
		action: BotSelfExtensionAction,
		options?: { kind?: "extension" | "mcp" },
	): Promise<BotManageExtensionResult>;
	manageBotLabService(
		name: string,
		action: BotLabServiceAction,
		options?: BotManageLabServiceOptions,
	): Promise<BotManageLabServiceResult>;
	// Wave 3 runtime capabilities (F-13, F-15, F-16, F-17, F-19, F-20, F-21, F-25, F-29, F-30, F-32)
	onTerminalEvent(listener: (event: BotTerminalEvent) => void): () => void;
	openTerminal(botId: string, options: BotTerminalOpenOptions): Promise<BotTerminalOpenResult>;
	writeTerminal(sessionId: string, data: string): Promise<{ ok: boolean }>;
	resizeTerminal(sessionId: string, cols: number, rows: number): Promise<{ ok: boolean }>;
	closeTerminal(sessionId: string): Promise<{ ok: boolean }>;
	deleteFile(botId: string, relPath: string, options?: BotDeleteFileOptions): Promise<{ ok: boolean }>;
	mkdir(botId: string, relPath: string): Promise<{ ok: boolean }>;
	renameFile(botId: string, fromPath: string, toPath: string): Promise<{ ok: boolean }>;
	startGroupSession(groupId: string, input: StartGroupSessionInput): Promise<BotGroupSession>;
	pauseGroupSession(groupId: string, sessionId: string): Promise<BotGroupSession | null>;
	resumeGroupSession(groupId: string, sessionId: string, guidance?: string): Promise<BotGroupSession | null>;
	extendGroupSession(groupId: string, sessionId: string, extraRounds?: number): Promise<BotGroupSession | null>;
	stopBot(botId: string): Promise<BotProfile>;
	startBot(botId: string): Promise<BotProfile>;
	retryDelegation(workRef: string): Promise<BotRetryDelegationResult>;
	testFileWatch(id: string): Promise<BotFileWatchTestResult>;
	updateMcpGrant(grantId: string, patch: UpdateBotMcpGrantInput): Promise<BotMcpGrantPublic | null>;
	listMcpGrantLogs(grantId: string, limit?: number): Promise<BotMcpGrantCallLog[]>;
	deleteMessage(
		botId: string,
		messageId: string,
		threadId?: string | null,
	): Promise<{ ok: boolean; deleted: boolean }>;
	clearGroupMessages(groupId: string): Promise<{ ok: boolean; clearedCount: number }>;
	cloneBot(botId: string, name?: string): Promise<BotProfile>;
	stopAllBots(): Promise<{ ok: boolean; stoppedBotIds: string[]; cancelledRunCount: number }>;
	bulkRetireBots(botIds: string[]): Promise<{
		ok: boolean;
		retiredBotIds: string[];
		skippedBotIds: string[];
		errors?: Array<{ botId: string; error: string }>;
	}>;
	importMigrationBundle(bundle: BotMigrationBundle, options?: BotMigrationImportOptions): Promise<BotMigrationResult>;
	markAllBriefingsRead(botId?: string): Promise<{ ok: boolean; count: number }>;
	// Wave 4 runtime capabilities (Health Doctor + External Vault Providers)
	getExternalVaultProviders(): Promise<BotExternalVaultProviderStatus[]>;
	setExternalVaultProvider(
		id: BotExternalVaultProviderId,
		config: BotExternalVaultProviderConfig,
	): Promise<BotExternalVaultProviderStatus>;
	runDoctor(): Promise<BotDoctorReport>;
	runDoctorHeal(action: BotDoctorHealAction): Promise<BotDoctorHealResult>;
	recycleSidecarsOnProxyChange(): Promise<void>;
}

interface Wave2LocalBotRuntime
	extends Pick<LocalBotRuntime, "getBootstrap">,
		Partial<Wave2LocalBotRuntimeCapabilities> {}

/**
 * Resolve the sidecar that owns the calling window. Routing derives from
 * `event.sender` (Electron guarantees it is the caller's webContents), never
 * from a client-supplied id. Null when the window has no sidecar bound yet.
 */
function sidecarFor(deps: IpcDeps, event: Electron.IpcMainInvokeEvent): SidecarManager | null {
	const win = BrowserWindow.fromWebContents(event.sender);
	if (!win) return null;
	return deps.sidecarPool.sidecarForWindow(win);
}

/**
 * The calling window's working directory — the bound sidecar's cwd when one
 * exists, else the cwd the window was created with (before its sidecar binds).
 */
function cwdFor(deps: IpcDeps, event: Electron.IpcMainInvokeEvent, tabId?: string): string | null {
	const win = BrowserWindow.fromWebContents(event.sender);
	if (!win) return null;
	if (tabId) return deps.sidecarPool.sidecarForTab(win, tabId)?.cwd ?? null;
	return deps.sidecarPool.sidecarForWindow(win)?.cwd ?? deps.windowManager.recordFor(win)?.cwd ?? null;
}

/** A session URL is scoped to a tab owned by the calling window. */
function sessionFileFor(deps: IpcDeps, event: Electron.IpcMainInvokeEvent, tabId?: string): string | null {
	const win = BrowserWindow.fromWebContents(event.sender);
	if (!win) return null;
	const sidecar = tabId ? deps.sidecarPool.sidecarForTab(win, tabId) : deps.sidecarPool.sidecarForWindow(win);
	return sidecar ? (deps.sidecarPool.tabForSidecar(sidecar)?.sessionFile ?? null) : null;
}

async function previewPathFor(
	deps: IpcDeps,
	event: Electron.IpcMainInvokeEvent,
	target: string,
	tabId?: string,
): Promise<{ path: string } | { error: string }> {
	if (!isSessionOutputPath(target)) return toAbsolutePath(target, cwdFor(deps, event, tabId));
	const resolved = await resolveSessionOutputPath(target, sessionFileFor(deps, event, tabId));
	return resolved ? { path: resolved.absolutePath } : { error: "Session output not found" };
}

const BROWSER_ACTIONS: ReadonlySet<string> = new Set<IpcBrowserActionPayload["action"]>([
	"navigate",
	"back",
	"forward",
	"reload",
	"stop",
	"select",
	"close",
	"devtools",
	"external",
	"find",
	"stopFind",
]);

/** Validate an external URL before handing it to OS `shell.openExternal`. */
export function parseSafeExternalHttpUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim() || /[\x00-\x1f\x7f]/.test(raw)) return null;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
		return parsed.href;
	} catch {
		return null;
	}
}

/** True when `target`'s realpath stays contained inside `root`'s realpath (blocks symlink escape). */
async function isWithinRealRoot(root: string, target: string): Promise<boolean> {
	try {
		const [realRoot, realTarget] = await Promise.all([fsp.realpath(root), fsp.realpath(target)]);
		return resolveWithin(realRoot, realTarget) !== null;
	} catch {
		return false;
	}
}

interface PrefsSchema {
	[key: string]: unknown;
}

const MAX_SIDEBAR_RECENT_WORKSPACES = 100;
const MAX_OFFLINE_SESSION_READ_BYTES = 4 * 1024 * 1024;
const MAX_OFFLINE_SESSION_MESSAGES = 500;

function normalizeSidebarTag(raw: string): string {
	return raw.trim().toLowerCase().replace(/\s+/g, "-").slice(0, 24);
}

function normalizeSidebarPrefsBlob(raw: unknown): IpcSidebarPrefsBlob {
	const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const uniqueStrings = (value: unknown): string[] =>
		Array.isArray(value)
			? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
			: [];

	const groupAliases: Record<string, string> = {};
	if (rec.groupAliases && typeof rec.groupAliases === "object" && !Array.isArray(rec.groupAliases)) {
		for (const [k, v] of Object.entries(rec.groupAliases as Record<string, unknown>)) {
			if (k && typeof v === "string" && v.trim()) groupAliases[k] = v.trim();
		}
	}

	const sessionTags: Record<string, string[]> = {};
	if (rec.sessionTags && typeof rec.sessionTags === "object" && !Array.isArray(rec.sessionTags)) {
		for (const [k, v] of Object.entries(rec.sessionTags as Record<string, unknown>)) {
			if (!k || !Array.isArray(v)) continue;
			const clean = [
				...new Set(
					v
						.filter((t): t is string => typeof t === "string")
						.map(normalizeSidebarTag)
						.filter(Boolean),
				),
			];
			if (clean.length > 0) sessionTags[k] = clean;
		}
	}

	const workspaceLastUsed: Record<string, number> = {};
	if (rec.workspaceLastUsed && typeof rec.workspaceLastUsed === "object" && !Array.isArray(rec.workspaceLastUsed)) {
		for (const [k, v] of Object.entries(rec.workspaceLastUsed as Record<string, unknown>)) {
			if (k && typeof v === "number" && Number.isFinite(v) && v > 0) {
				workspaceLastUsed[k] = v;
			}
		}
	}

	return {
		registeredWorkspaces: uniqueStrings(rec.registeredWorkspaces),
		pinnedGroups: uniqueStrings(rec.pinnedGroups),
		pinnedSessions: uniqueStrings(rec.pinnedSessions),
		pinnedNavIds: Array.isArray(rec.pinnedNavIds) ? uniqueStrings(rec.pinnedNavIds) : null,
		archivedSessions: uniqueStrings(rec.archivedSessions),
		groupAliases,
		sessionTags,
		workspaceLastUsed,
		workspaceSort: rec.workspaceSort === "name" ? "name" : "recent",
	};
}

function applySidebarPrefsPatch(current: IpcSidebarPrefsBlob, patch: IpcSidebarPrefsPatch): IpcSidebarPrefsBlob {
	switch (patch.op) {
		case "addWorkspace": {
			const cwd = typeof patch.cwd === "string" ? patch.cwd : "";
			if (!cwd || current.registeredWorkspaces.includes(cwd)) return current;
			return { ...current, registeredWorkspaces: [...current.registeredWorkspaces, cwd] };
		}
		case "removeWorkspace": {
			const cwd = typeof patch.cwd === "string" ? patch.cwd : "";
			if (!cwd) return current;
			const groupAliases = { ...current.groupAliases };
			delete groupAliases[cwd];
			return {
				...current,
				registeredWorkspaces: current.registeredWorkspaces.filter(item => item !== cwd),
				pinnedGroups: current.pinnedGroups.filter(item => item !== cwd),
				groupAliases,
			};
		}
		case "toggleGroupPin": {
			const cwd = typeof patch.cwd === "string" ? patch.cwd : "";
			if (!cwd) return current;
			return {
				...current,
				pinnedGroups: current.pinnedGroups.includes(cwd)
					? current.pinnedGroups.filter(item => item !== cwd)
					: [...current.pinnedGroups, cwd],
			};
		}
		case "toggleSessionPin": {
			const sessionPath = typeof patch.path === "string" ? patch.path : "";
			if (!sessionPath) return current;
			return {
				...current,
				pinnedSessions: current.pinnedSessions.includes(sessionPath)
					? current.pinnedSessions.filter(item => item !== sessionPath)
					: [...current.pinnedSessions, sessionPath],
			};
		}
		case "toggleSessionTag": {
			const sessionPath = typeof patch.path === "string" ? patch.path : "";
			const tag = typeof patch.tag === "string" ? normalizeSidebarTag(patch.tag) : "";
			if (!sessionPath || !tag) return current;
			const existing = current.sessionTags[sessionPath] ?? [];
			const nextTags = existing.includes(tag) ? existing.filter(t => t !== tag) : [...existing, tag];
			const sessionTags = { ...current.sessionTags };
			if (nextTags.length > 0) sessionTags[sessionPath] = nextTags;
			else delete sessionTags[sessionPath];
			return { ...current, sessionTags };
		}
		case "setSessionTags": {
			const sessionPath = typeof patch.path === "string" ? patch.path : "";
			if (!sessionPath || !Array.isArray(patch.tags)) return current;
			const clean = [
				...new Set(
					patch.tags
						.filter((t): t is string => typeof t === "string")
						.map(normalizeSidebarTag)
						.filter(Boolean),
				),
			];
			const sessionTags = { ...current.sessionTags };
			if (clean.length > 0) sessionTags[sessionPath] = clean;
			else delete sessionTags[sessionPath];
			return { ...current, sessionTags };
		}
		case "setSessionsArchived": {
			if (!Array.isArray(patch.paths)) return current;
			const changed = new Set(patch.paths.filter((p): p is string => typeof p === "string" && p.length > 0));
			if (changed.size === 0) return current;
			const rest = current.archivedSessions.filter(item => !changed.has(item));
			return { ...current, archivedSessions: patch.archived ? [...rest, ...changed] : rest };
		}
		case "forgetSessions": {
			if (!Array.isArray(patch.paths)) return current;
			const gone = new Set(patch.paths.filter((p): p is string => typeof p === "string" && p.length > 0));
			if (gone.size === 0) return current;
			const sessionTags = { ...current.sessionTags };
			for (const p of gone) delete sessionTags[p];
			return {
				...current,
				pinnedSessions: current.pinnedSessions.filter(item => !gone.has(item)),
				archivedSessions: current.archivedSessions.filter(item => !gone.has(item)),
				sessionTags,
			};
		}
		case "inheritSessions": {
			if (!patch.heirs || typeof patch.heirs !== "object" || Array.isArray(patch.heirs)) return current;
			const heirs = new Map<string, string>();
			for (const [oldPath, newPath] of Object.entries(patch.heirs)) {
				if (oldPath && typeof newPath === "string" && newPath) heirs.set(oldPath, newPath);
			}
			if (heirs.size === 0) return current;
			const remap = (list: readonly string[]) => [...new Set(list.map(item => heirs.get(item) ?? item))];
			const sessionTags = { ...current.sessionTags };
			for (const [oldPath, newPath] of heirs.entries()) {
				const moved = sessionTags[oldPath];
				if (!moved) continue;
				sessionTags[newPath] = [...new Set([...(sessionTags[newPath] ?? []), ...moved])];
				delete sessionTags[oldPath];
			}
			return {
				...current,
				pinnedSessions: remap(current.pinnedSessions),
				archivedSessions: remap(current.archivedSessions),
				sessionTags,
			};
		}
		case "setGroupAlias": {
			const cwd = typeof patch.cwd === "string" ? patch.cwd : "";
			if (!cwd) return current;
			const groupAliases = { ...current.groupAliases };
			if (typeof patch.alias === "string" && patch.alias.trim()) groupAliases[cwd] = patch.alias.trim();
			else delete groupAliases[cwd];
			return { ...current, groupAliases };
		}
		case "setWorkspaceSort":
			return { ...current, workspaceSort: patch.sort === "name" ? "name" : "recent" };
		case "setPinnedNavIds":
			return {
				...current,
				pinnedNavIds: Array.isArray(patch.ids)
					? [...new Set(patch.ids.filter((id): id is string => typeof id === "string" && id.length > 0))]
					: null,
			};
		case "touchWorkspace": {
			const cwd = typeof patch.cwd === "string" ? patch.cwd : "";
			if (!cwd) return current;
			let latest = 0;
			for (const v of Object.values(current.workspaceLastUsed)) latest = Math.max(latest, v);
			const requested =
				typeof patch.timestamp === "number" && Number.isFinite(patch.timestamp) && patch.timestamp > 0
					? patch.timestamp
					: Date.now();
			const ts = Math.max(requested, latest + 1);
			const entries = Object.entries({ ...current.workspaceLastUsed, [cwd]: ts })
				.sort((a, b) => b[1] - a[1])
				.slice(0, MAX_SIDEBAR_RECENT_WORKSPACES);
			return { ...current, workspaceLastUsed: Object.fromEntries(entries) };
		}
		default:
			throw new Error("Invalid sidebar preference patch operation");
	}
}

function extractModelsYamlProviderIds(rawYaml: string): Set<string> {
	const ids = new Set<string>();
	if (!rawYaml.trim()) return ids;
	try {
		const doc = parseDocument(rawYaml);
		if (doc.errors.length > 0) return ids;
		const js = doc.toJS();
		if (js && typeof js === "object" && !Array.isArray(js)) {
			const providers = (js as Record<string, unknown>).providers;
			if (providers && typeof providers === "object" && !Array.isArray(providers)) {
				for (const key of Object.keys(providers)) {
					if (key.trim()) ids.add(key.trim());
				}
			}
		}
	} catch {
		// ignore malformed YAML during watcher diff
	}
	return ids;
}

function extractOfflineMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		} else if (rec.type === "toolCall" && typeof rec.name === "string") {
			parts.push(`[Tool: ${rec.name}]`);
		}
	}
	return parts.join("\n\n").trim();
}

async function readOfflineSessionFile(sessionsDir: string, sessionPath: string): Promise<IpcOfflineSessionReadResult> {
	if (typeof sessionPath !== "string" || !sessionPath.endsWith(".jsonl")) {
		return { ok: false, sessionPath: String(sessionPath ?? ""), messages: [], error: "Invalid session path" };
	}
	const allowed = await isWithinRealRoot(sessionsDir, sessionPath);
	if (!allowed) {
		return { ok: false, sessionPath, messages: [], error: "Session path escapes sessions directory" };
	}
	try {
		const st = await fsp.stat(sessionPath);
		if (!st.isFile()) {
			return { ok: false, sessionPath, messages: [], error: "Session path is not a file" };
		}
		const truncated = st.size > MAX_OFFLINE_SESSION_READ_BYTES;
		const readBytes = Math.min(st.size, MAX_OFFLINE_SESSION_READ_BYTES);
		const fh = await fsp.open(sessionPath, "r");
		let raw = "";
		try {
			const buf = Buffer.alloc(readBytes);
			await fh.read(buf, 0, readBytes, 0);
			raw = buf.toString("utf8");
		} finally {
			await fh.close();
		}

		let sessionId: string | undefined;
		let title: string | null = null;
		let cwd: string | undefined;
		const messages: IpcOfflineSessionMessage[] = [];
		const lines = raw.split(/\r?\n/);

		for (let i = 0; i < lines.length; i++) {
			const trimmed = lines[i]?.trim();
			if (trimmed?.charCodeAt(0) !== 123) continue;
			let entry: Record<string, unknown>;
			try {
				entry = JSON.parse(trimmed) as Record<string, unknown>;
			} catch {
				continue;
			}
			const type = entry.type;
			if (type === "session") {
				if (typeof entry.id === "string" && entry.id) sessionId = entry.id;
				if (typeof entry.cwd === "string" && entry.cwd) cwd = entry.cwd;
				if (typeof entry.title === "string" && entry.title.trim()) title = entry.title.trim();
				continue;
			}
			if ((type === "title_change" || type === "title") && typeof entry.title === "string" && entry.title.trim()) {
				title = entry.title.trim();
				continue;
			}
			if (type === "message") {
				const msg =
					entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : null;
				if (!msg) continue;
				const role = msg.role === "user" || msg.role === "assistant" ? msg.role : null;
				if (!role) continue;
				const text = extractOfflineMessageText(msg.content);
				if (!text) continue;
				const tsRaw = entry.timestamp ?? msg.timestamp;
				const ts =
					typeof tsRaw === "number" && Number.isFinite(tsRaw)
						? tsRaw
						: typeof tsRaw === "string" && Number.isFinite(Date.parse(tsRaw))
							? Date.parse(tsRaw)
							: undefined;
				messages.push({
					id: typeof entry.id === "string" && entry.id ? entry.id : `line-${i}`,
					role,
					text,
					...(ts !== undefined ? { timestamp: ts } : {}),
				});
			} else if (type === "branch_summary" && typeof entry.summary === "string" && entry.summary.trim()) {
				messages.push({
					id: typeof entry.id === "string" && entry.id ? entry.id : `line-${i}`,
					role: "system",
					text: entry.summary.trim(),
				});
			}
		}

		const clipped = messages.length > MAX_OFFLINE_SESSION_MESSAGES;
		return {
			ok: true,
			sessionPath,
			...(sessionId ? { sessionId } : {}),
			title,
			...(cwd ? { cwd } : {}),
			messages: clipped ? messages.slice(-MAX_OFFLINE_SESSION_MESSAGES) : messages,
			...(truncated || clipped ? { truncated: true } : {}),
		};
	} catch (err) {
		return {
			ok: false,
			sessionPath,
			messages: [],
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

async function appendOfflineSessionRename(sessionsDir: string, sessionPath: string, name: string): Promise<void> {
	const allowed = await isWithinRealRoot(sessionsDir, sessionPath);
	if (!allowed) {
		throw new Error("Session path escapes sessions directory");
	}
	const st = await fsp.stat(sessionPath);
	if (!st.isFile()) {
		throw new Error("Session not found");
	}
	const entry = {
		type: "title_change",
		id: randomUUID().slice(0, 8),
		parentId: null,
		timestamp: new Date().toISOString(),
		title: name,
		source: "user",
		trigger: "external-rename",
	};
	let prefix = "";
	if (st.size > 0) {
		const fh = await fsp.open(sessionPath, "r");
		try {
			const lastByte = Buffer.alloc(1);
			await fh.read(lastByte, 0, 1, st.size - 1);
			if (lastByte[0] !== 0x0a) prefix = "\n";
		} finally {
			await fh.close();
		}
	}
	await fsp.appendFile(sessionPath, `${prefix}${JSON.stringify(entry)}\n`, "utf8");
}

// ============================================================================
// Workspace filesystem (fs:list / fs:read) — node:fs based, no sidecar session
// required, cross-platform. Rooted at the sidecar's cwd.
// ============================================================================

const FS_LIST_DEFAULT_DEPTH = 8;
const FS_LIST_MAX_DEPTH = 16;
const FS_LIST_DEFAULT_MAX_FILES = 2000;
const FS_LIST_MAX_FILES_CAP = 20_000;
const FS_READ_DEFAULT_MAX_BYTES = 200_000;
const FS_READ_MAX_BYTES_CAP = 2_000_000;

/** Always-skipped names, applied like root .gitignore patterns. */
const FS_IGNORED_DEFAULTS = [
	"node_modules",
	".git",
	".hg",
	".svn",
	"dist",
	"out",
	".next",
	"target",
	"build",
	".turbo",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
	".cache",
	".codegraph",
	"bazel-*",
];

interface IgnoreRule {
	negated: boolean;
	dirOnly: boolean;
	regex: RegExp;
}

const REGEX_SPECIALS = "\\^$.|+()[]{}";

/**
 * Compile one gitignore pattern line into a rule. Minimal but faithful to the
 * common semantics: `!` negation, trailing `/` dir-only, any slash anchors the
 * pattern to the root, `*`/`?` match within a segment, `**` crosses segments.
 */
function compileIgnoreRule(rawLine: string): IgnoreRule | null {
	let line = rawLine.trimEnd();
	if (!line || line.startsWith("#")) return null;
	let negated = false;
	if (line.startsWith("!")) {
		negated = true;
		line = line.slice(1);
	} else if (line.startsWith("\\!") || line.startsWith("\\#")) {
		line = line.slice(1);
	}
	let dirOnly = false;
	if (line.endsWith("/")) {
		dirOnly = true;
		line = line.slice(0, -1);
	}
	if (!line) return null;
	const anchored = line.includes("/");
	if (line.startsWith("/")) line = line.slice(1);
	let body = "";
	let i = 0;
	while (i < line.length) {
		const char = line[i];
		if (char === "*") {
			if (line[i + 1] === "*") {
				if (line[i + 2] === "/") {
					body += "(?:[^/]+/)*";
					i += 3;
				} else {
					body += ".*";
					i += 2;
				}
			} else {
				body += "[^/]*";
				i += 1;
			}
		} else if (char === "?") {
			body += "[^/]";
			i += 1;
		} else if (REGEX_SPECIALS.includes(char)) {
			body += `\\${char}`;
			i += 1;
		} else {
			body += char;
			i += 1;
		}
	}
	// A matching directory also ignores everything beneath it.
	const source = anchored ? `^${body}(?:/.*)?$` : `(?:^|/)${body}(?:/.*)?$`;
	return { negated, dirOnly, regex: new RegExp(source) };
}

/** Last matching rule wins, per gitignore semantics. */
function isIgnored(rules: IgnoreRule[], relPath: string, isDir: boolean): boolean {
	let ignored = false;
	for (const rule of rules) {
		if (rule.dirOnly && !isDir) continue;
		if (rule.regex.test(relPath)) ignored = !rule.negated;
	}
	return ignored;
}

async function loadIgnoreRules(rootAbs: string, defaults = FS_IGNORED_DEFAULTS): Promise<IgnoreRule[]> {
	const rules: IgnoreRule[] = [];
	for (const pattern of defaults) {
		const rule = compileIgnoreRule(pattern);
		if (rule) rules.push(rule);
	}
	try {
		const content = await fsp.readFile(path.join(rootAbs, ".gitignore"), "utf8");
		for (const line of content.split(/\r?\n/)) {
			const rule = compileIgnoreRule(line);
			if (rule) rules.push(rule);
		}
	} catch {
		// No readable root .gitignore — defaults only.
	}
	return rules;
}

/** `abs` when it exists and is a regular file, else null. */
async function statFile(abs: string): Promise<string | null> {
	try {
		return (await fsp.stat(abs)).isFile() ? abs : null;
	} catch {
		return null;
	}
}

/**
 * Newest top-level `*plan.md` (case-insensitive) in `dirAbs`, mirroring the
 * agent-side `listPlanFiles` fallback (the agent names its own
 * `local://<slug>-plan.md`, so the configured path alone often misses it).
 */
async function newestPlanFile(dirAbs: string): Promise<string | null> {
	let dirents: Dirent[];
	try {
		dirents = await fsp.readdir(dirAbs, { withFileTypes: true });
	} catch {
		return null;
	}
	let best: { abs: string; mtimeMs: number } | null = null;
	for (const dirent of dirents) {
		if (!dirent.isFile() || !/plan\.md$/i.test(dirent.name)) continue;
		const abs = path.join(dirAbs, dirent.name);
		try {
			const { mtimeMs } = await fsp.stat(abs);
			if (!best || mtimeMs > best.mtimeMs) best = { abs, mtimeMs };
		} catch {
			// Vanished between readdir and stat — skip.
		}
	}
	return best?.abs ?? null;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(value)));
}

interface WalkState {
	rules: IgnoreRule[];
	maxDepth: number;
	maxFiles: number;
	fileCount: number;
	truncated: boolean;
}

/** Recursive readdir → sorted tree (dirs first, then files, each alphabetical). */
async function walkWorkspace(
	dirAbs: string,
	relPrefix: string,
	depth: number,
	state: WalkState,
): Promise<FsTreeEntry[]> {
	let dirents: Dirent[];
	try {
		dirents = await fsp.readdir(dirAbs, { withFileTypes: true });
	} catch {
		return []; // Unreadable directory (permissions) — skip, don't fail the walk.
	}
	const dirs: FsTreeEntry[] = [];
	const files: FsTreeEntry[] = [];
	const sorted = dirents.filter(dirent => !dirent.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name));
	for (const dirent of sorted) {
		if (state.truncated) break;
		const isDir = dirent.isDirectory();
		if (!isDir && !dirent.isFile()) continue;
		const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
		if (isIgnored(state.rules, rel, isDir)) continue;
		if (isDir) {
			const children =
				depth < state.maxDepth ? await walkWorkspace(path.join(dirAbs, dirent.name), rel, depth + 1, state) : [];
			dirs.push({ name: dirent.name, path: rel, kind: "dir", children });
		} else {
			if (state.fileCount >= state.maxFiles) {
				state.truncated = true;
				break;
			}
			state.fileCount += 1;
			files.push({ name: dirent.name, path: rel, kind: "file" });
		}
	}
	return [...dirs, ...files];
}

// Dedupe state for SYSTEM_NOTIFY across multiple windows (see the handler).
let lastNotifyKey = "";
let lastNotifyAt = 0;

// Per-window tray/progress snapshots, aggregated for the app-global tray/dock.
const trayStates = new Map<number, TrayState>();
const progressStates = new Map<number, RunProgressState>();

/** Collapse per-window run-progress to one: any working > waiting > idle. */
function aggregateProgress(states: RunProgressState[]): RunProgressState {
	if (states.some(s => s === "working")) return "working";
	if (states.some(s => s === "waiting")) return "waiting";
	return "idle";
}

export function registerIpcHandlers(deps: IpcDeps): void {
	const videos = new VideoFiles();
	const videoOwners = new Set<number>();
	const openMediaForSender = async (
		event: Electron.IpcMainInvokeEvent,
		payload: { path: string; tabId?: string },
		kind: "video" | "audio",
	): Promise<{ url: string | null; error?: string }> => {
		try {
			if (typeof payload?.path !== "string" || !payload.path) return { url: null, error: "Invalid path" };
			const tabId = typeof payload.tabId === "string" ? payload.tabId : undefined;
			const absolute = await previewPathFor(deps, event, payload.path, tabId);
			if ("error" in absolute) return { url: null, error: absolute.error };
			if (event.sender.isDestroyed()) return { url: null, error: "Window closed" };
			const owner = event.sender.id;
			if (!videoOwners.has(owner)) {
				videoOwners.add(owner);
				event.sender.once("destroyed", () => {
					videos.releaseOwner(owner);
					videoOwners.delete(owner);
				});
			}
			const url =
				kind === "audio" ? await videos.openAudio(absolute.path, owner) : await videos.open(absolute.path, owner);
			if (event.sender.isDestroyed()) {
				videos.release(url, owner);
				return { url: null, error: "Window closed" };
			}
			return { url };
		} catch (error) {
			return { url: null, error: error instanceof Error ? error.message : String(error) };
		}
	};
	protocol.handle(VIDEO_SCHEME, request => videos.respond(request));
	ipcMain.handle(IPC_COMMANDS.FS_OPEN_VIDEO, (event, payload: { path: string; tabId?: string }) =>
		openMediaForSender(event, payload, "video"),
	);
	ipcMain.handle(IPC_COMMANDS.FS_RELEASE_VIDEO, (event, url: unknown) => {
		if (typeof url === "string") videos.release(url, event.sender.id);
	});
	ipcMain.handle(IPC_COMMANDS.FS_OPEN_AUDIO, (event, payload: { path: string; tabId?: string }) =>
		openMediaForSender(event, payload, "audio"),
	);
	ipcMain.handle(IPC_COMMANDS.FS_RELEASE_AUDIO, (event, url: unknown) => {
		if (typeof url === "string") videos.release(url, event.sender.id);
	});

	const benchmarkRunners = new Map<number, BenchmarkRunner>();
	const fileSearches = new Map<number, AbortController>();
	const sessionSearches = new Map<number, AbortController>();
	const approvedSavePaths = new Map<number, Set<string>>();
	const savePathOwners = new Set<number>();
	const recordApprovedSavePath = (sender: Electron.WebContents, filePath: string) => {
		const ownerId = sender.id;
		let paths = approvedSavePaths.get(ownerId);
		if (!paths) {
			paths = new Set<string>();
			approvedSavePaths.set(ownerId, paths);
		}
		paths.add(path.resolve(filePath));
		if (paths.size > 32) {
			const oldest = paths.values().next().value;
			if (oldest) paths.delete(oldest);
		}
		if (!savePathOwners.has(ownerId)) {
			savePathOwners.add(ownerId);
			sender.once("destroyed", () => {
				approvedSavePaths.delete(ownerId);
				savePathOwners.delete(ownerId);
			});
		}
	};
	const { sidecarPool, sessionIndex, statsClient, logWatcher, memoryWatcher, customThemesWatcher, windowManager } =
		deps;
	const prefsStore = getPrefsCache<PrefsSchema>();
	const botHostEncryption =
		process.platform === "darwin"
			? createFileBackedEncryption(path.join(app.getPath("userData"), ".bot-host.key"))
			: safeStorage;
	const botHostCredentials = new BotHostCredentialStore(
		createVersionedBotCredentialStorage(path.join(app.getPath("userData"), "bot-host-credentials.json")),
		botHostEncryption,
	);

	let resolvedLocalBots: LocalBotRuntime | null = deps.localBots ?? null;
	let fallbackPendingBotOpenTarget: BotOpenTarget | null = null;
	let terminalEventUnsub: (() => void) | null = null;
	let terminalEventBoundRuntime: LocalBotRuntime | null = null;
	const ensureTerminalEventForwarded = (runtime: LocalBotRuntime): void => {
		if (terminalEventBoundRuntime === runtime) return;
		terminalEventUnsub?.();
		terminalEventUnsub = null;
		terminalEventBoundRuntime = runtime;
		const wave3Runtime: Wave2LocalBotRuntime = runtime;
		if (typeof wave3Runtime.onTerminalEvent === "function") {
			terminalEventUnsub = wave3Runtime.onTerminalEvent(payload => {
				for (const win of windowManager.getAllWindows()) {
					if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
						win.webContents.send(IPC_EVENTS.BOTS_LOCAL_TERMINAL_EVENT, payload);
					}
				}
			});
		}
	};
	const requireLocalBots = async (): Promise<LocalBotRuntime> => {
		const runtime = deps.ensureBotsReady
			? await deps.ensureBotsReady()
			: (deps.getLocalBots?.() ?? deps.localBots ?? null);
		if (!runtime) {
			const reason = deps.getLocalBotsUnavailableReason?.();
			throw new Error(reason || "Local bot runtime is unavailable.");
		}
		resolvedLocalBots = runtime;
		ensureTerminalEventForwarded(runtime);
		return runtime;
	};
	const notifyModelsConfigChanged = (payload: Omit<ModelsConfigChangedPayload, "at">): void => {
		const eventPayload: ModelsConfigChangedPayload = { ...payload, at: Date.now() };
		const liveLocalBots = deps.getLocalBots?.() ?? resolvedLocalBots;
		void liveLocalBots?.refreshModels().catch(() => undefined);
		for (const win of BrowserWindow.getAllWindows()) {
			if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
				win.webContents.send(IPC_EVENTS.MODELS_CONFIG_CHANGED, eventPayload);
			}
		}
	};
	let modelsConfigWatcher: FSWatcher | null = null;
	let modelsWatchDebounce: NodeJS.Timeout | null = null;
	let authWatchDebounce: NodeJS.Timeout | null = null;
	let lastWatchedModelsContent: string | null = null;
	let lastWatchedModelsProviders = new Set<string>();
	let lastWatchedAuthDigest: string | null | undefined;
	/** Cache of provider.id → provider.storeCredentialsAs learned from get_providers RPC responses (UX-A03). */
	const providerCredentialTargets = new Map<string, string>();
	const readWatchedModelsState = (): { content: string | null; providers: Set<string> } => {
		const dir = path.dirname(modelsPath());
		const ymlFile = path.join(dir, "models.yml");
		const yamlFile = path.join(dir, "models.yaml");
		const parts: string[] = [];
		const providers = new Set<string>();
		for (const candidate of [ymlFile, yamlFile]) {
			if (!existsSync(candidate)) continue;
			try {
				const raw = readFileSync(candidate, "utf8");
				parts.push(`${candidate}\0${raw}`);
				for (const id of extractModelsYamlProviderIds(raw)) providers.add(id);
			} catch {
				// ignore transient read failure
			}
		}
		return {
			content: parts.length > 0 ? parts.join("\0\0") : null,
			providers,
		};
	};
	const syncWatchedModelsState = (): void => {
		const next = readWatchedModelsState();
		lastWatchedModelsContent = next.content;
		lastWatchedModelsProviders = next.providers;
	};
	const ensureModelsFileWatcher = (): void => {
		if (modelsConfigWatcher) return;
		const file = modelsPath();
		const dir = path.dirname(file);
		if (!existsSync(dir)) return;
		syncWatchedModelsState();
		lastWatchedAuthDigest = readAuthCredentialsDigest(dir);
		try {
			modelsConfigWatcher = watch(dir, { persistent: false }, (_eventType, filename) => {
				const name = typeof filename === "string" ? filename : "";
				const mayAffectModels = !name || name === "models.yml" || name === "models.yaml";
				const mayAffectAuth = isWatchedAuthDbFilename(name);
				if (!mayAffectModels && !mayAffectAuth) return;
				if (mayAffectModels) {
					if (modelsWatchDebounce) clearTimeout(modelsWatchDebounce);
					modelsWatchDebounce = setTimeout(() => {
						modelsWatchDebounce = null;
						const nextState = readWatchedModelsState();
						if (nextState.content === lastWatchedModelsContent) return;
						const removedProviders = [...lastWatchedModelsProviders].filter(id => !nextState.providers.has(id));
						lastWatchedModelsContent = nextState.content;
						lastWatchedModelsProviders = nextState.providers;
						if (removedProviders.length > 0) {
							notifyModelsConfigChanged({ reason: "provider-deleted", removedProviders });
						} else {
							notifyModelsConfigChanged({ reason: "models-config" });
						}
					}, 900);
					modelsWatchDebounce.unref?.();
				}
				if (mayAffectAuth) {
					if (authWatchDebounce) clearTimeout(authWatchDebounce);
					authWatchDebounce = setTimeout(() => {
						authWatchDebounce = null;
						const nextDigest = readAuthCredentialsDigest(dir);
						if (nextDigest === undefined || nextDigest === lastWatchedAuthDigest) return;
						lastWatchedAuthDigest = nextDigest;
						notifyModelsConfigChanged({ reason: "credentials" });
					}, 700);
					authWatchDebounce.unref?.();
				}
			});
			modelsConfigWatcher.on("error", () => {
				try {
					modelsConfigWatcher?.close();
				} catch {
					// ignore
				}
				modelsConfigWatcher = null;
			});
		} catch {
			// directory may not exist yet; watcher is best-effort
		}
	};
	const syncWatchedAuthDigest = (): void => {
		if (authWatchDebounce) {
			clearTimeout(authWatchDebounce);
			authWatchDebounce = null;
		}
		const dir = path.dirname(modelsPath());
		if (existsSync(dir)) {
			lastWatchedAuthDigest = readAuthCredentialsDigest(dir);
		}
	};
	ensureModelsFileWatcher();
	const resolveLocalDocker = async (): Promise<LocalDockerManager | null> => {
		if (deps.ensureBotsReady) await deps.ensureBotsReady();
		return deps.getLocalDocker ? deps.getLocalDocker() : (deps.localDocker ?? null);
	};
	const resolveRemoteDeployer = async (): Promise<SshBotDeployer | null> => {
		if (deps.ensureBotsReady) await deps.ensureBotsReady();
		return deps.getRemoteDeployer ? deps.getRemoteDeployer() : (deps.remoteDeployer ?? null);
	};

	const botIpcHandlers: {
		[K in BotIpcCommandKey]: BotIpcHandlerSignature<K, Electron.IpcMainInvokeEvent>;
	} = {
		// Screen Ask
		PREFS_SCREEN_ASK_SHORTCUT_STATUS: () => screenAskShortcutStatus(),
		SCREEN_ASK_OPEN: async () => {
			await openScreenAsk();
		},
		SCREEN_ASK_CLAIM_CAPTURE: (_event, token) => {
			return typeof token === "string" ? claimScreenAskCapture(token) : null;
		},
		SCREEN_ASK_CLAIM_PENDING: () => {
			return claimPendingScreenAskToken();
		},
		SCREEN_ASK_DOCK: () => {
			dockScreenAskWindow();
		},
		SCREEN_ASK_DISMISS: () => {
			dismissScreenAsk();
		},
		SCREEN_ASK_OPEN_PRIVACY: async () => {
			await openScreenCapturePrivacySettings();
		},
		SCREEN_ASK_SUBMIT_CODING: (_event, payload) => {
			submitScreenAskToCoding(windowManager, deps.spawnWindow, payload);
		},
		SCREEN_ASK_OPEN_BOT: (_event, payload) => {
			if (typeof payload === "string") {
				const id = payload.trim();
				if (id) openScreenAskTargetInMain(windowManager, deps.spawnWindow, { kind: "bot", id });
				return;
			}
			if (!payload || typeof payload !== "object") return;
			const id = typeof payload.id === "string" ? payload.id.trim() : "";
			if (!id) return;
			const hostMode = payload.hostMode === "local" || payload.hostMode === "remote" ? payload.hostMode : undefined;
			const hostId = typeof payload.hostId === "string" && payload.hostId.trim() ? payload.hostId.trim() : undefined;
			openScreenAskTargetInMain(windowManager, deps.spawnWindow, {
				kind: "bot",
				id,
				...(hostMode ? { hostMode } : {}),
				...(hostId ? { hostId } : {}),
			});
		},

		// Bot Host Credentials & Saved Hosts
		BOT_HOST_CREDENTIAL_GET: async () => {
			const cred = botHostCredentials.read();
			if (cred) {
				await deps.ensurePrivateProxyBypass?.();
			}
			return cred;
		},
		BOT_HOST_CREDENTIAL_SET: async (_event, credential) => {
			if (
				typeof credential !== "object" ||
				credential === null ||
				!("baseUrl" in credential) ||
				typeof credential.baseUrl !== "string" ||
				!("token" in credential) ||
				typeof credential.token !== "string" ||
				!credential.token
			) {
				throw new Error("Invalid Bot Host credential.");
			}
			const rec = credential as unknown as Record<string, unknown>;
			botHostCredentials.write({
				baseUrl: credential.baseUrl,
				token: credential.token,
				name: typeof rec.name === "string" ? rec.name : undefined,
				description: rec.description === null || typeof rec.description === "string" ? rec.description : undefined,
				lastPairingCode:
					rec.lastPairingCode === null || typeof rec.lastPairingCode === "string"
						? rec.lastPairingCode
						: undefined,
				sshHost: rec.sshHost === null || typeof rec.sshHost === "string" ? rec.sshHost : undefined,
				sshPort:
					rec.sshPort === null || rec.sshPort === ""
						? null
						: typeof rec.sshPort === "number" && Number.isFinite(rec.sshPort)
							? rec.sshPort
							: undefined,
				sshUser: rec.sshUser === null || typeof rec.sshUser === "string" ? rec.sshUser : undefined,
				sshIdentityFile:
					rec.sshIdentityFile === null || typeof rec.sshIdentityFile === "string"
						? rec.sshIdentityFile
						: undefined,
				hostPort:
					rec.hostPort === null || rec.hostPort === ""
						? null
						: typeof rec.hostPort === "number" && Number.isFinite(rec.hostPort)
							? rec.hostPort
							: undefined,
				remoteDir: rec.remoteDir === null || typeof rec.remoteDir === "string" ? rec.remoteDir : undefined,
				publicUrl: rec.publicUrl === null || typeof rec.publicUrl === "string" ? rec.publicUrl : undefined,
				backend:
					rec.backend === null || rec.backend === "native" || rec.backend === "docker" ? rec.backend : undefined,
				hostVersion: rec.hostVersion === null || typeof rec.hostVersion === "string" ? rec.hostVersion : undefined,
				appVersion: rec.appVersion === null || typeof rec.appVersion === "string" ? rec.appVersion : undefined,
				gitCommit: rec.gitCommit === null || typeof rec.gitCommit === "string" ? rec.gitCommit : undefined,
				exposureMode:
					rec.exposureMode === null || rec.exposureMode === "cloudflare-tunnel" || rec.exposureMode === "direct"
						? rec.exposureMode
						: undefined,
				saveToSavedHosts: typeof rec.saveToSavedHosts === "boolean" ? rec.saveToSavedHosts : undefined,
				replaceSavedHostId: typeof rec.replaceSavedHostId === "string" ? rec.replaceSavedHostId : undefined,
			});
			await deps.ensurePrivateProxyBypass?.();
		},
		BOT_HOST_CREDENTIAL_CLEAR: () => botHostCredentials.clear(),
		BOT_HOST_SAVED_LIST: () => botHostCredentials.listSavedHosts(),
		BOT_HOST_SAVED_SELECT: async (_event, id, options) => {
			if (typeof id !== "string" || !id.trim()) throw new Error("Saved host id is required.");
			const commit =
				options && typeof options === "object" && !Array.isArray(options) && "commit" in options
					? (options as { commit?: unknown }).commit !== false
					: true;
			const selected = botHostCredentials.selectSavedHost(id.trim(), { commit });
			if (selected) {
				await deps.ensurePrivateProxyBypass?.();
			}
			return selected;
		},
		BOT_HOST_SAVED_UPDATE: async (_event, id, patch) => {
			if (typeof id !== "string" || !id.trim()) throw new Error("Saved host id is required.");
			if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
				throw new Error("Invalid host update payload.");
			}
			const rec = patch as unknown as Record<string, unknown>;
			let safeBaseUrl: string | undefined;
			if (rec.baseUrl !== undefined) {
				if (typeof rec.baseUrl !== "string") {
					throw new Error("Invalid host baseUrl.");
				}
				const trimmed = rec.baseUrl.trim();
				let parsed: URL;
				try {
					parsed = new URL(trimmed);
				} catch {
					throw new Error("Invalid host baseUrl.");
				}
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
					throw new Error("Host baseUrl must use http:// or https://.");
				}
				safeBaseUrl = trimmed;
			}
			const updated = botHostCredentials.updateSavedHost(id.trim(), {
				...(typeof rec.name === "string" ? { name: rec.name } : {}),
				...(rec.description === null || typeof rec.description === "string"
					? { description: rec.description }
					: {}),
				...(safeBaseUrl !== undefined ? { baseUrl: safeBaseUrl } : {}),
				...(rec.sshHost === null || typeof rec.sshHost === "string" ? { sshHost: rec.sshHost } : {}),
				...(rec.sshPort === null || (typeof rec.sshPort === "number" && Number.isFinite(rec.sshPort))
					? { sshPort: rec.sshPort }
					: {}),
				...(rec.sshUser === null || typeof rec.sshUser === "string" ? { sshUser: rec.sshUser } : {}),
				...(rec.sshIdentityFile === null || typeof rec.sshIdentityFile === "string"
					? { sshIdentityFile: rec.sshIdentityFile }
					: {}),
				...(rec.hostPort === null || rec.hostPort === ""
					? { hostPort: null }
					: typeof rec.hostPort === "number" && Number.isFinite(rec.hostPort)
						? { hostPort: rec.hostPort }
						: {}),
				...(rec.remoteDir === null || typeof rec.remoteDir === "string" ? { remoteDir: rec.remoteDir } : {}),
				...(rec.publicUrl === null || typeof rec.publicUrl === "string" ? { publicUrl: rec.publicUrl } : {}),
				...(rec.backend === null || rec.backend === "native" || rec.backend === "docker"
					? { backend: rec.backend }
					: {}),
				...(rec.hostVersion === null || typeof rec.hostVersion === "string"
					? { hostVersion: rec.hostVersion }
					: {}),
				...(rec.appVersion === null || typeof rec.appVersion === "string" ? { appVersion: rec.appVersion } : {}),
				...(rec.gitCommit === null || typeof rec.gitCommit === "string" ? { gitCommit: rec.gitCommit } : {}),
				...(rec.exposureMode === null || rec.exposureMode === "cloudflare-tunnel" || rec.exposureMode === "direct"
					? { exposureMode: rec.exposureMode }
					: {}),
			});
			if (safeBaseUrl !== undefined) {
				await deps.ensurePrivateProxyBypass?.();
			}
			return updated;
		},
		BOT_HOST_SAVED_REMOVE: (_event, id) => {
			if (typeof id !== "string" || !id.trim()) throw new Error("Saved host id is required.");
			return botHostCredentials.removeSavedHost(id.trim());
		},
		BOT_HOST_LINK_COMPANION: async (_event, savedHostId) => {
			if (typeof savedHostId !== "string" || !savedHostId.trim()) {
				return { ok: false, error: "Saved remote host id is required." };
			}
			const selected = botHostCredentials.selectSavedHost(savedHostId.trim(), { commit: false });
			if (!selected) {
				return { ok: false, error: "Saved remote host not found or credentials need repair." };
			}
			await deps.ensurePrivateProxyBypass?.();
			const runtime = await requireLocalBots();
			const result = await runtime.connectCompanionBridge({
				remoteUrl: selected.baseUrl,
				token: selected.token,
			});
			return {
				ok: result.ok,
				remoteUrl: selected.baseUrl,
				status: runtime.getCompanionStatus(),
				...(result.error ? { error: result.error } : {}),
			};
		},

		// Local Bots Core, Branches, Aside, Queue Controls, Waits, MCP
		BOTS_LOCAL_BOOTSTRAP: async () => (await requireLocalBots()).getBootstrap(),
		BOTS_LOCAL_CREATE_BOT: async (_event, input) => (await requireLocalBots()).createBot(input),
		BOTS_LOCAL_UPDATE_BOT: async (_event, botId, patch) => (await requireLocalBots()).updateBot(botId, patch),
		BOTS_LOCAL_DELETE_BOT: async (_event, botId) => (await requireLocalBots()).deleteBot(botId),
		BOTS_LOCAL_STOP_BOT: async (_event, botId) => {
			if (typeof botId !== "string" || !botId.trim()) throw new Error("Bot id is required.");
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.stopBot !== "function") {
				throw new Error("Local bot runtime does not support stopping bots.");
			}
			return runtime.stopBot(botId.trim());
		},
		BOTS_LOCAL_START_BOT: async (_event, botId) => {
			if (typeof botId !== "string" || !botId.trim()) throw new Error("Bot id is required.");
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.startBot !== "function") {
				throw new Error("Local bot runtime does not support starting bots.");
			}
			return runtime.startBot(botId.trim());
		},
		BOTS_LOCAL_CLONE_BOT: async (_event, botId, name) => {
			if (typeof botId !== "string" || !botId.trim()) throw new Error("Bot id is required.");
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.cloneBot !== "function") {
				throw new Error("Local bot runtime does not support cloning bots.");
			}
			return runtime.cloneBot(botId.trim(), typeof name === "string" && name.trim() ? name.trim() : undefined);
		},
		BOTS_LOCAL_STOP_ALL_BOTS: async () => {
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.stopAllBots !== "function") {
				throw new Error("Local bot runtime does not support stopping all bots.");
			}
			return runtime.stopAllBots();
		},
		BOTS_LOCAL_BULK_RETIRE_BOTS: async (_event, botIds) => {
			if (!Array.isArray(botIds)) throw new Error("botIds array is required.");
			const cleanIds = botIds
				.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
				.map(id => id.trim());
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.bulkRetireBots !== "function") {
				throw new Error("Local bot runtime does not support bulk retiring bots.");
			}
			return runtime.bulkRetireBots(cleanIds);
		},
		BOTS_LOCAL_SEND_MESSAGE: async (_event, botId, content, attachments, clientMessageId, threadId) =>
			(await requireLocalBots()).sendMessage(botId, content, attachments, clientMessageId, threadId),
		BOTS_LOCAL_LOAD_MESSAGES: async (_event, botId, options) =>
			(await requireLocalBots()).listMessages(botId, options?.limit, options?.beforeCreatedAt, options?.threadId),
		BOTS_LOCAL_DELETE_MESSAGE: async (_event, botId, messageId, threadId) => {
			if (typeof botId !== "string" || !botId.trim() || typeof messageId !== "string" || !messageId.trim()) {
				return { ok: false, deleted: false };
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.deleteMessage !== "function") {
				throw new Error("Local bot runtime does not support deleting messages.");
			}
			return runtime.deleteMessage(
				botId.trim(),
				messageId.trim(),
				threadId === null || typeof threadId === "string" ? threadId : undefined,
			);
		},
		BOTS_LOCAL_RESET_SESSION: async (_event, botId) => (await requireLocalBots()).resetSession(botId),
		BOTS_LOCAL_COMPACT_CONTEXT: async (_event, botId, customInstructions) =>
			(await requireLocalBots()).compactBotContext(botId, customInstructions),
		BOTS_LOCAL_ASK_ASIDE: async (_event, botId, question, threadId) =>
			(await requireLocalBots()).askBotAside(botId, question, threadId),
		BOTS_LOCAL_CANCEL_ASIDE: async (_event, botId, asideId) => {
			(await requireLocalBots()).cancelBotAside(botId, asideId);
		},
		BOTS_LOCAL_LIST_THREADS: async (_event, botId, includeArchived) =>
			(await requireLocalBots()).listThreads(botId, includeArchived),
		BOTS_LOCAL_CREATE_BRANCH: async (_event, botId, branchMessageId, title) =>
			(await requireLocalBots()).createBranchThread(botId, branchMessageId, title),
		BOTS_LOCAL_UPDATE_THREAD: async (_event, threadId, patch) =>
			(await requireLocalBots()).updateThread(threadId, patch),
		BOTS_LOCAL_DELETE_THREAD: async (_event, threadId) => (await requireLocalBots()).deleteThread(threadId),
		BOTS_LOCAL_CREATE_ROUTINE: async (_event, input) => (await requireLocalBots()).createRoutine(input),
		BOTS_LOCAL_UPDATE_ROUTINE: async (_event, routineId, patch) =>
			(await requireLocalBots()).updateRoutine(routineId, patch),
		BOTS_LOCAL_DELETE_ROUTINE: async (_event, routineId) => (await requireLocalBots()).deleteRoutine(routineId),
		BOTS_LOCAL_TOGGLE_ROUTINE: async (_event, routineId) => (await requireLocalBots()).toggleRoutine(routineId),
		BOTS_LOCAL_RUN_ROUTINE: async (_event, routineId) => (await requireLocalBots()).runManualRoutine(routineId),
		BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL: async (_event, proposalId, approved) =>
			(await requireLocalBots()).resolveRoutineProposal(proposalId, approved),
		BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL: async (_event, proposalId) =>
			(await requireLocalBots()).undoRoutineProposal(proposalId),
		BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS: async (_event, patch) =>
			(await requireLocalBots()).updateWorkspaceSettings(patch),
		BOTS_LOCAL_CANCEL_RUN: async (_event, runId) => (await requireLocalBots()).cancelRun(runId),
		BOTS_LOCAL_STEER_RUN: async (_event, botId, message, options) =>
			(await requireLocalBots()).steerActiveRun(botId, message, options),
		BOTS_LOCAL_EDIT_QUEUED_RUN: async (_event, runId, content) =>
			(await requireLocalBots()).editQueuedRun(runId, content),
		BOTS_LOCAL_REORDER_QUEUED_RUNS: async (_event, botId, runIds, threadId) =>
			(await requireLocalBots()).reorderQueuedRuns(botId, runIds, threadId),
		BOTS_LOCAL_FORK_QUEUED_RUN: async (_event, runId, title) =>
			(await requireLocalBots()).forkQueuedRunToBranch(runId, title),
		BOTS_LOCAL_RESOLVE_APPROVAL: async (_event, approvalId, approved, choice) =>
			(await requireLocalBots()).resolveApproval(approvalId, approved, choice),
		BOTS_LOCAL_TAKEOVER: async (_event, botId, options) => (await requireLocalBots()).takeover(botId, options),
		BOTS_LOCAL_RELEASE: async (_event, botId) => (await requireLocalBots()).release(botId),
		BOTS_LOCAL_LIST_FILES: async (_event, botId, relPath) => (await requireLocalBots()).listFiles(botId, relPath),
		BOTS_LOCAL_READ_FILE: async (_event, botId, relPath) => (await requireLocalBots()).readFile(botId, relPath),
		BOTS_LOCAL_READ_FILE_BYTES: async (_event, botId, relPath) =>
			(await requireLocalBots()).readFileBytes(botId, relPath),
		BOTS_LOCAL_WRITE_FILE: async (_event, botId, relPath, content) =>
			(await requireLocalBots()).writeFile(botId, relPath, content),
		BOTS_LOCAL_DELETE_FILE: async (_event, botId, relPath, options) => {
			if (typeof botId !== "string" || !botId.trim() || typeof relPath !== "string" || !relPath.trim()) {
				throw new Error("Bot id and file path are required.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.deleteFile !== "function") {
				throw new Error("Local bot runtime does not support deleting workspace files.");
			}
			const safeOpts: BotDeleteFileOptions | undefined =
				options && typeof options === "object" && !Array.isArray(options)
					? { ...(typeof options.recursive === "boolean" ? { recursive: options.recursive } : {}) }
					: undefined;
			return runtime.deleteFile(botId.trim(), relPath, safeOpts);
		},
		BOTS_LOCAL_MKDIR: async (_event, botId, relPath) => {
			if (typeof botId !== "string" || !botId.trim() || typeof relPath !== "string" || !relPath.trim()) {
				throw new Error("Bot id and directory path are required.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.mkdir !== "function") {
				throw new Error("Local bot runtime does not support creating directories.");
			}
			return runtime.mkdir(botId.trim(), relPath);
		},
		BOTS_LOCAL_RENAME_FILE: async (_event, botId, fromPath, toPath) => {
			if (
				typeof botId !== "string" ||
				!botId.trim() ||
				typeof fromPath !== "string" ||
				!fromPath.trim() ||
				typeof toPath !== "string" ||
				!toPath.trim()
			) {
				throw new Error("Bot id, fromPath, and toPath are required.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.renameFile !== "function") {
				throw new Error("Local bot runtime does not support renaming workspace files.");
			}
			return runtime.renameFile(botId.trim(), fromPath, toPath);
		},
		BOTS_LOCAL_RUN_TERMINAL: async (_event, botId, command) => (await requireLocalBots()).runTerminal(botId, command),
		BOTS_LOCAL_TERMINAL_OPEN: async (_event, botId, options) => {
			if (typeof botId !== "string" || !botId.trim()) throw new Error("Bot id is required.");
			const cols =
				typeof options?.cols === "number" && Number.isFinite(options.cols)
					? Math.max(20, Math.min(500, Math.floor(options.cols)))
					: 80;
			const rows =
				typeof options?.rows === "number" && Number.isFinite(options.rows)
					? Math.max(5, Math.min(200, Math.floor(options.rows)))
					: 24;
			const shell = typeof options?.shell === "string" && options.shell.trim() ? options.shell.trim() : undefined;
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.openTerminal !== "function") {
				throw new Error("Local bot runtime does not support interactive PTY terminals.");
			}
			return runtime.openTerminal(botId.trim(), { cols, rows, ...(shell ? { shell } : {}) });
		},
		BOTS_LOCAL_TERMINAL_WRITE: async (_event, sessionId, data) => {
			if (typeof sessionId !== "string" || !sessionId.trim() || typeof data !== "string") {
				return { ok: false };
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.writeTerminal !== "function") {
				throw new Error("Local bot runtime does not support interactive PTY terminals.");
			}
			return runtime.writeTerminal(sessionId.trim(), data);
		},
		BOTS_LOCAL_TERMINAL_RESIZE: async (_event, sessionId, cols, rows) => {
			if (
				typeof sessionId !== "string" ||
				!sessionId.trim() ||
				typeof cols !== "number" ||
				!Number.isFinite(cols) ||
				typeof rows !== "number" ||
				!Number.isFinite(rows)
			) {
				return { ok: false };
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.resizeTerminal !== "function") {
				throw new Error("Local bot runtime does not support interactive PTY terminals.");
			}
			return runtime.resizeTerminal(
				sessionId.trim(),
				Math.max(20, Math.min(500, Math.floor(cols))),
				Math.max(5, Math.min(200, Math.floor(rows))),
			);
		},
		BOTS_LOCAL_TERMINAL_CLOSE: async (_event, sessionId) => {
			if (typeof sessionId !== "string" || !sessionId.trim()) return { ok: false };
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.closeTerminal !== "function") {
				throw new Error("Local bot runtime does not support interactive PTY terminals.");
			}
			return runtime.closeTerminal(sessionId.trim());
		},
		BOTS_LOCAL_CREATE_GROUP: async (_event, input) => (await requireLocalBots()).createGroup(input),
		BOTS_LOCAL_UPDATE_GROUP: async (_event, groupId, patch) => (await requireLocalBots()).updateGroup(groupId, patch),
		BOTS_LOCAL_TRANSFER_GROUP_OWNER: async (_event, groupId, ownerBotId, reason) =>
			(await requireLocalBots()).transferGroupOwner(groupId, ownerBotId, reason),
		BOTS_LOCAL_LIST_WAITS: async (_event, botId, includeClosed) =>
			(await requireLocalBots()).listAgentWaits(botId, includeClosed),
		BOTS_LOCAL_CLOSE_WAIT: async (_event, waitId, note) => (await requireLocalBots()).closeAgentWait(waitId, note),
		BOTS_LOCAL_WAKE_AGENT_WAIT: async (_event, waitId, note) => {
			if (typeof waitId !== "string" || !waitId.trim()) {
				return { ok: false, error: "Wait id is required." };
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.wakeAgentWait !== "function") {
				return { ok: false, error: "Local bot runtime does not support waking waits." };
			}
			return runtime.wakeAgentWait(waitId.trim(), typeof note === "string" ? note : undefined);
		},
		BOTS_LOCAL_EXTEND_AGENT_WAIT: async (_event, waitId, hours) => {
			if (typeof waitId !== "string" || !waitId.trim()) {
				throw new Error("Wait id is required.");
			}
			if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0) {
				throw new Error("Extend hours must be a positive number.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.extendAgentWait !== "function") {
				throw new Error("Local bot runtime does not support extending waits.");
			}
			return runtime.extendAgentWait(waitId.trim(), hours);
		},
		BOTS_LOCAL_MCP_STATUS: async () => (await requireLocalBots()).getMcpStatus(),
		BOTS_LOCAL_MCP_TOGGLE: async (_event, enabled, port) =>
			(await requireLocalBots()).setMcpEnabled(Boolean(enabled), port),
		BOTS_LOCAL_MCP_CREATE_GRANT: async (_event, input) => (await requireLocalBots()).createMcpGrant(input),
		BOTS_LOCAL_MCP_UPDATE_GRANT: async (_event, grantId, patch) => {
			if (typeof grantId !== "string" || !grantId.trim()) throw new Error("Grant id is required.");
			if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
				throw new Error("MCP grant patch object is required.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.updateMcpGrant !== "function") {
				throw new Error("Local bot runtime does not support updating MCP grants.");
			}
			return runtime.updateMcpGrant(grantId.trim(), patch);
		},
		BOTS_LOCAL_MCP_GRANT_LOGS: async (_event, grantId, limit) => {
			if (typeof grantId !== "string" || !grantId.trim()) return [];
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.listMcpGrantLogs !== "function") {
				return [];
			}
			const safeLimit =
				typeof limit === "number" && Number.isFinite(limit) && limit > 0
					? Math.min(500, Math.floor(limit))
					: undefined;
			return runtime.listMcpGrantLogs(grantId.trim(), safeLimit);
		},
		BOTS_LOCAL_MCP_REVOKE_GRANT: async (_event, grantId) => (await requireLocalBots()).revokeMcpGrant(grantId),
		BOTS_LOCAL_MCP_DELETE_GRANT: async (_event, grantId) => (await requireLocalBots()).deleteMcpGrant(grantId),
		BOTS_LOCAL_DELETE_GROUP: async (_event, groupId) => (await requireLocalBots()).deleteGroup(groupId),
		BOTS_LOCAL_SEND_GROUP_MESSAGE: async (_event, groupId, content, attachments, clientMessageId) =>
			(await requireLocalBots()).sendGroupMessage(groupId, content, attachments, clientMessageId),
		BOTS_LOCAL_LOAD_GROUP_MESSAGES: async (_event, groupId, options) =>
			(await requireLocalBots()).listGroupMessages(groupId, options?.limit, options?.beforeCreatedAt),
		BOTS_LOCAL_CLEAR_GROUP_MESSAGES: async (_event, groupId) => {
			if (typeof groupId !== "string" || !groupId.trim()) throw new Error("Group id is required.");
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.clearGroupMessages !== "function") {
				throw new Error("Local bot runtime does not support clearing group history.");
			}
			return runtime.clearGroupMessages(groupId.trim());
		},
		BOTS_LOCAL_LIST_GROUP_SESSIONS: async (_event, options) => (await requireLocalBots()).listGroupSessions(options),
		BOTS_LOCAL_START_GROUP_SESSION: async (_event, groupId, input) => {
			if (typeof groupId !== "string" || !groupId.trim()) throw new Error("Group id is required.");
			if (!input || typeof input !== "object" || typeof input.topic !== "string" || !input.topic.trim()) {
				throw new Error("Group session topic is required.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.startGroupSession !== "function") {
				throw new Error("Local bot runtime does not support starting war-room sessions.");
			}
			return runtime.startGroupSession(groupId.trim(), {
				topic: input.topic.trim(),
				...(typeof input.openingMessage === "string" ? { openingMessage: input.openingMessage } : {}),
				...(Array.isArray(input.participantIds)
					? { participantIds: input.participantIds.filter((id): id is string => typeof id === "string") }
					: {}),
				...(typeof input.maxRounds === "number" && Number.isFinite(input.maxRounds)
					? { maxRounds: Math.floor(input.maxRounds) }
					: {}),
			});
		},
		BOTS_LOCAL_PAUSE_GROUP_SESSION: async (_event, groupId, sessionId) => {
			if (typeof groupId !== "string" || !groupId.trim() || typeof sessionId !== "string" || !sessionId.trim()) {
				return null;
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.pauseGroupSession !== "function") {
				throw new Error("Local bot runtime does not support pausing war-room sessions.");
			}
			return runtime.pauseGroupSession(groupId.trim(), sessionId.trim());
		},
		BOTS_LOCAL_RESUME_GROUP_SESSION: async (_event, groupId, sessionId, guidance) => {
			if (typeof groupId !== "string" || !groupId.trim() || typeof sessionId !== "string" || !sessionId.trim()) {
				return null;
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.resumeGroupSession !== "function") {
				throw new Error("Local bot runtime does not support resuming war-room sessions.");
			}
			return runtime.resumeGroupSession(
				groupId.trim(),
				sessionId.trim(),
				typeof guidance === "string" ? guidance : undefined,
			);
		},
		BOTS_LOCAL_EXTEND_GROUP_SESSION: async (_event, groupId, sessionId, extraRounds) => {
			if (typeof groupId !== "string" || !groupId.trim() || typeof sessionId !== "string" || !sessionId.trim()) {
				return null;
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.extendGroupSession !== "function") {
				throw new Error("Local bot runtime does not support extending war-room sessions.");
			}
			const safeExtra =
				typeof extraRounds === "number" && Number.isFinite(extraRounds) ? Math.floor(extraRounds) : undefined;
			return runtime.extendGroupSession(groupId.trim(), sessionId.trim(), safeExtra);
		},
		BOTS_LOCAL_CANCEL_GROUP_SESSION: async (_event, sessionId) =>
			(await requireLocalBots()).cancelGroupSession(sessionId),
		BOTS_LOCAL_ARCHIVE_GROUP: async (_event, groupId, archived) =>
			(await requireLocalBots()).archiveGroup(groupId, archived),
		BOTS_LOCAL_MARK_READ: async (_event, targetKey, readAt) => {
			(await requireLocalBots()).markRead(targetKey, readAt);
		},
		BOTS_LOCAL_GET_COMPUTER: async (_event, botId) => (await requireLocalBots()).getComputer(botId),
		BOTS_LOCAL_GET_STATS: async (_event, botId) => (await requireLocalBots()).getResourceStats(botId),
		BOTS_LOCAL_LIST_LOGS: async (_event, botId, limit) => (await requireLocalBots()).listLogs(botId, limit),
		BOTS_LOCAL_MEMORY_LIST: async (_event, filter) => (await requireLocalBots()).listMemories(filter),
		BOTS_LOCAL_MEMORY_ADD: async (_event, input) => (await requireLocalBots()).addMemory(input),
		BOTS_LOCAL_MEMORY_UPDATE: async (_event, id, patch) => (await requireLocalBots()).updateMemory(id, patch),
		BOTS_LOCAL_MEMORY_DELETE: async (_event, id) => (await requireLocalBots()).deleteMemory(id),
		BOTS_LOCAL_WATCHES_LIST: async (_event, botId) => (await requireLocalBots()).listFileWatches(botId),
		BOTS_LOCAL_WATCHES_CREATE: async (_event, input) => (await requireLocalBots()).createFileWatch(input),
		BOTS_LOCAL_WATCHES_UPDATE: async (_event, id, patch) => (await requireLocalBots()).updateFileWatch(id, patch),
		BOTS_LOCAL_WATCHES_TEST: async (_event, id) => {
			if (typeof id !== "string" || !id.trim()) {
				return { ok: false, watchId: "", error: "File watch id is required." };
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.testFileWatch !== "function") {
				return { ok: false, watchId: id.trim(), error: "Local bot runtime does not support testing file watches." };
			}
			return runtime.testFileWatch(id.trim());
		},
		BOTS_LOCAL_WATCHES_DELETE: async (_event, id) => (await requireLocalBots()).deleteFileWatch(id),
		BOTS_LOCAL_CONNECTORS_SEARCH: async (_event, query, options) =>
			(await requireLocalBots()).searchConnectors(query, options),
		BOTS_LOCAL_CONNECTOR_ACTION: async (_event, input, botId) =>
			(await requireLocalBots()).runConnectorAction(input, botId),
		BOTS_LOCAL_OAUTH_SUBMIT: async (_event, requestId, code) =>
			(await requireLocalBots()).submitConnectorOAuth(requestId, code),
		BOTS_LOCAL_OAUTH_CANCEL: async (_event, botId, connectorId, requestId) =>
			(await requireLocalBots()).cancelConnectorOAuth(botId, connectorId, requestId),
		BOTS_LOCAL_LIST_SKILLS: async (_event, botId) => (await requireLocalBots()).listSkills(botId),
		BOTS_LOCAL_ANSWER_VIEW_CARD: async (_event, targetKind, messageId, answer, dismissed) =>
			(await requireLocalBots()).answerViewCard(targetKind, messageId, answer, dismissed),
		BOTS_LOCAL_ANSWER_DELEGATION: async (_event, workRef, answer) =>
			(await requireLocalBots()).answerDelegation(workRef, answer),
		BOTS_LOCAL_CANCEL_DELEGATION: async (_event, workRef, reason) =>
			(await requireLocalBots()).cancelDelegationByWorkRef(workRef, reason),
		BOTS_LOCAL_RETRY_DELEGATION: async (_event, workRef) => {
			if (typeof workRef !== "string" || !workRef.trim()) {
				return { ok: false, workRef: "", previousWorkRef: "", error: "Delegation workRef is required." };
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.retryDelegation !== "function") {
				return {
					ok: false,
					workRef: "",
					previousWorkRef: workRef.trim(),
					error: "Local bot runtime does not support retrying delegations.",
				};
			}
			return runtime.retryDelegation(workRef.trim());
		},
		BOTS_LOCAL_SEARCH_MESSAGES: async (_event, query, limit) =>
			(await requireLocalBots()).searchMessages(query, limit),
		BOTS_LOCAL_EXPORT_MIGRATION: async (_event, options) => (await requireLocalBots()).exportMigrationBundle(options),
		BOTS_LOCAL_IMPORT_MIGRATION: async (_event, bundle, options) => {
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.importMigrationBundle !== "function") {
				throw new Error("Local bot runtime does not support importing migration bundles.");
			}
			return runtime.importMigrationBundle(bundle, options);
		},
		BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED: async () => await buildLocalModelAuthSeed(agentDir()),
		BOTS_LOCAL_REFRESH_MODELS: async () => {
			const liveLocalBots = deps.getLocalBots?.() ?? resolvedLocalBots;
			if (!liveLocalBots) return { refreshed: 0, deferred: 0 };
			return await liveLocalBots.refreshModels();
		},
		BOTS_LOCAL_LIST_BRIEFINGS: async (_event, options) => (await requireLocalBots()).listBriefings(options),
		BOTS_LOCAL_MARK_BRIEFING_READ: async (_event, id) => (await requireLocalBots()).markBriefingRead(id),
		BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ: async (_event, botId) => {
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.markAllBriefingsRead !== "function") {
				throw new Error("Local bot runtime does not support marking all briefings read.");
			}
			return runtime.markAllBriefingsRead(typeof botId === "string" && botId.trim() ? botId.trim() : undefined);
		},
		BOTS_LOCAL_RATE_BRIEFING: async (_event, id, rating) => (await requireLocalBots()).rateBriefing(id, rating),
		BOTS_LOCAL_RECORD_BRIEFING_SIGNAL: async (_event, id, signal) => {
			if (typeof id !== "string" || !id.trim()) return null;
			if (signal !== "replied" && signal !== "dismissed") {
				throw new Error(`Invalid briefing signal: "${String(signal)}"`);
			}
			return (await requireLocalBots()).recordBriefingSignal(id, signal);
		},
		BOTS_LOCAL_CURATE_BRIEFING: async (_event, id, followup) =>
			(await requireLocalBots()).curateBriefing(id, followup),
		BOTS_LOCAL_GENERATE_BRIEFING_AUDIO: async (_event, id) => (await requireLocalBots()).generateBriefingAudio(id),
		BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH: async (_event, id) => (await requireLocalBots()).mergeSpeculativeBranch(id),
		BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH: async (_event, id) =>
			(await requireLocalBots()).discardSpeculativeBranch(id),
		BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF: async (_event, briefingId) => {
			if (typeof briefingId !== "string" || !briefingId.trim()) {
				throw new Error("Briefing id is required.");
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.getSpeculativeDiff !== "function") {
				throw new Error("Local bot runtime does not support speculative diff inspection.");
			}
			return runtime.getSpeculativeDiff(briefingId.trim());
		},
		BOTS_LOCAL_LIST_OPEN_LOOPS: async (_event, options) => (await requireLocalBots()).listOpenLoops(options),
		BOTS_LOCAL_CREATE_OPEN_LOOP: async (_event, input) => (await requireLocalBots()).createOpenLoop(input),
		BOTS_LOCAL_UPDATE_OPEN_LOOP: async (_event, id, patch) => (await requireLocalBots()).updateOpenLoop(id, patch),
		BOTS_LOCAL_LIST_DEFERRED_APPROVALS: async (_event, options) =>
			(await requireLocalBots()).listDeferredApprovals(options),
		BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL: async (_event, id, approved, noteOrResolution, resolution) => {
			const isResolutionOnly =
				resolution === undefined &&
				(noteOrResolution === "approved" || noteOrResolution === "rejected" || noteOrResolution === "expired");
			const effectiveResolution: "approved" | "rejected" | "expired" =
				resolution === "approved" || resolution === "rejected" || resolution === "expired"
					? resolution
					: isResolutionOnly
						? noteOrResolution
						: approved
							? "approved"
							: "rejected";
			const effectiveNote = isResolutionOnly ? undefined : noteOrResolution;
			return (await requireLocalBots()).resolveDeferredApproval(id, approved, effectiveNote, effectiveResolution);
		},
		BOTS_LOCAL_LIST_USAGE_RUNS: async (_event, options) => {
			let runtime: LocalBotRuntime | null = null;
			try {
				runtime = deps.ensureBotsReady ? await deps.ensureBotsReady() : (deps.localBots ?? null);
			} catch {
				return [];
			}
			if (!runtime) return [];
			const safe = options && typeof options === "object" && !Array.isArray(options) ? options : {};
			return runtime.listUsageRuns({
				...(typeof safe.sinceMs === "number" && Number.isFinite(safe.sinceMs) ? { sinceMs: safe.sinceMs } : {}),
				...(typeof safe.limit === "number" && Number.isFinite(safe.limit) ? { limit: safe.limit } : {}),
			});
		},
		BOTS_LOCAL_LIST_HUMAN_REQUESTS: async (_event, options) => (await requireLocalBots()).listHumanRequests(options),
		BOTS_LOCAL_FULFILL_HUMAN_REQUEST: async (_event, id, input) => {
			if (typeof id !== "string" || !id.trim()) {
				return { ok: false, error: "Human request id is required." };
			}
			const safeInput = input && typeof input === "object" && !Array.isArray(input) ? input : {};
			return (await requireLocalBots()).fulfillHumanRequest(id.trim(), {
				...(typeof safeInput.secretValue === "string" ? { secretValue: safeInput.secretValue } : {}),
				...(typeof safeInput.note === "string" ? { note: safeInput.note } : {}),
			});
		},
		BOTS_LOCAL_DECLINE_HUMAN_REQUEST: async (_event, id, note) => {
			if (typeof id !== "string" || !id.trim()) {
				return { ok: false, error: "Human request id is required." };
			}
			return (await requireLocalBots()).declineHumanRequest(id.trim(), typeof note === "string" ? note : undefined);
		},
		BOTS_LOCAL_LIST_VAULT_SECRETS: async () => (await requireLocalBots()).listVaultSecrets(),
		BOTS_LOCAL_SET_VAULT_SECRET: async (_event, keyName, value, meta) => {
			if (typeof keyName !== "string" || !keyName.trim()) {
				return { ok: false, error: "Secret key name is required." };
			}
			if (typeof value !== "string") {
				return { ok: false, error: "Secret value must be a string." };
			}
			const safeKind: BotVaultSecretKind | undefined =
				meta?.kind === "api_key" || meta?.kind === "login" || meta?.kind === "totp" || meta?.kind === "env"
					? meta.kind
					: undefined;
			const safeMeta =
				meta && typeof meta === "object" && !Array.isArray(meta)
					? {
							...(typeof meta.description === "string" ? { description: meta.description } : {}),
							...(typeof meta.scope === "string" ? { scope: meta.scope } : {}),
							...(safeKind ? { kind: safeKind } : {}),
							...(meta.username === null || typeof meta.username === "string"
								? { username: meta.username }
								: {}),
							...(Array.isArray(meta.allowedOrigins)
								? {
										allowedOrigins: meta.allowedOrigins.filter(
											(item): item is string => typeof item === "string",
										),
									}
								: {}),
							...(meta.totpSecret === null || typeof meta.totpSecret === "string"
								? { totpSecret: meta.totpSecret }
								: {}),
						}
					: undefined;
			return (await requireLocalBots()).setVaultSecret(keyName.trim(), value, safeMeta);
		},
		BOTS_LOCAL_VAULT_UPDATE_META: async (_event, keyName, meta) => {
			if (typeof keyName !== "string" || !keyName.trim()) {
				throw new Error("Secret key name is required.");
			}
			if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
				throw new Error("Vault metadata patch is required.");
			}
			const safeKind: BotVaultSecretKind | undefined =
				meta.kind === "api_key" || meta.kind === "login" || meta.kind === "totp" || meta.kind === "env"
					? meta.kind
					: undefined;
			const resolvedLabel =
				typeof meta.label === "string"
					? meta.label
					: typeof meta.description === "string"
						? meta.description
						: undefined;
			const safeMeta: BotVaultSecretMetaPatch = {
				...(resolvedLabel !== undefined ? { label: resolvedLabel, description: resolvedLabel } : {}),
				...(typeof meta.scope === "string" ? { scope: meta.scope } : {}),
				...(safeKind ? { kind: safeKind } : {}),
				...(meta.username === null || typeof meta.username === "string" ? { username: meta.username } : {}),
				...(Array.isArray(meta.allowedOrigins)
					? { allowedOrigins: meta.allowedOrigins.filter((item): item is string => typeof item === "string") }
					: {}),
				...(meta.totpSecret === null || typeof meta.totpSecret === "string" ? { totpSecret: meta.totpSecret } : {}),
			};
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.updateSecretMeta !== "function") {
				throw new Error("Local bot runtime does not support updating vault secret metadata.");
			}
			return runtime.updateSecretMeta(keyName.trim(), safeMeta);
		},
		BOTS_LOCAL_DELETE_VAULT_SECRET: async (_event, keyName) => {
			if (typeof keyName !== "string" || !keyName.trim()) {
				return { ok: false, error: "Secret key name is required." };
			}
			return (await requireLocalBots()).deleteVaultSecret(keyName.trim());
		},
		BOTS_LOCAL_GET_VAULT_PROVIDERS: async () => {
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.getExternalVaultProviders !== "function") {
				return [];
			}
			return runtime.getExternalVaultProviders();
		},
		BOTS_LOCAL_SET_VAULT_PROVIDER: async (_event, id, config) => {
			if (id !== "1password" && id !== "bitwarden") {
				throw new Error(`Unsupported external vault provider: "${String(id)}".`);
			}
			if (!config || typeof config !== "object" || Array.isArray(config)) {
				throw new Error("External vault provider config object is required.");
			}
			const safeConfig: BotExternalVaultProviderConfig = {
				enabled: Boolean(config.enabled),
				...(config.binaryPath === null || typeof config.binaryPath === "string"
					? { binaryPath: config.binaryPath }
					: {}),
				...(config.vault === null || typeof config.vault === "string" ? { vault: config.vault } : {}),
				...(config.sessionToken === null || typeof config.sessionToken === "string"
					? { sessionToken: config.sessionToken }
					: {}),
				...(config.serviceAccountToken === null || typeof config.serviceAccountToken === "string"
					? { serviceAccountToken: config.serviceAccountToken }
					: {}),
				...(typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
					? { timeoutMs: Math.max(500, Math.min(30_000, Math.floor(config.timeoutMs))) }
					: {}),
			};
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.setExternalVaultProvider !== "function") {
				throw new Error("Local bot runtime does not support external vault providers.");
			}
			return runtime.setExternalVaultProvider(id, safeConfig);
		},
		BOTS_LOCAL_RUN_DOCTOR: async () => {
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.runDoctor !== "function") {
				throw new Error("Local bot runtime does not support Health Doctor diagnostics.");
			}
			return runtime.runDoctor();
		},
		BOTS_LOCAL_DOCTOR_HEAL: async (_event, action) => {
			if (
				action !== "wal_checkpoint" &&
				action !== "prune_old_data" &&
				action !== "sweep_orphan_files" &&
				action !== "clear_stale_locks"
			) {
				return {
					ok: false,
					action,
					message: `Unsupported doctor heal action: "${String(action)}".`,
					error: "invalid_action",
				};
			}
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.runDoctorHeal !== "function") {
				return {
					ok: false,
					action,
					message: "Local bot runtime does not support Health Doctor self-heal.",
					error: "unsupported",
				};
			}
			return runtime.runDoctorHeal(action);
		},
		BOTS_LOCAL_MANAGE_EXTENSION: async (_event, slug, action, options) => {
			if (typeof slug !== "string" || !slug.trim()) {
				return { ok: false, error: "Extension slug is required." };
			}
			if (action !== "enable" && action !== "disable" && action !== "rollback" && action !== "remove") {
				return { ok: false, error: `Unsupported extension action: "${String(action)}".` };
			}
			const safeOptions =
				options && typeof options === "object" && !Array.isArray(options)
					? {
							...(options.kind === "extension" || options.kind === "mcp" ? { kind: options.kind } : {}),
						}
					: undefined;
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.manageSelfExtension !== "function") {
				return { ok: false, error: "Local bot runtime does not support managing extensions." };
			}
			return runtime.manageSelfExtension(slug.trim(), action, safeOptions);
		},
		BOTS_LOCAL_MANAGE_LAB_SERVICE: async (_event, name, action, options) => {
			if (typeof name !== "string" || !name.trim()) {
				return { ok: false, error: "Lab service name is required." };
			}
			if (action !== "stop" && action !== "restart" && action !== "logs") {
				return { ok: false, error: `Unsupported lab service action: "${String(action)}".` };
			}
			const safeOptions: BotManageLabServiceOptions | undefined =
				options && typeof options === "object" && !Array.isArray(options)
					? {
							...(typeof options.botId === "string" && options.botId.trim()
								? { botId: options.botId.trim() }
								: {}),
							...(typeof options.lines === "number" && Number.isFinite(options.lines) && options.lines > 0
								? { lines: Math.floor(options.lines) }
								: {}),
						}
					: undefined;
			const runtime: Wave2LocalBotRuntime = await requireLocalBots();
			if (typeof runtime.manageBotLabService !== "function") {
				return { ok: false, error: "Local bot runtime does not support managing BotLab services." };
			}
			return runtime.manageBotLabService(name.trim(), action, safeOptions);
		},
		BOTS_LOCAL_LIST_BRAIN_FILES: async () => (await requireLocalBots()).listBrainFiles(),
		BOTS_LOCAL_READ_BRAIN_FILE: async (_event, relPath) => (await requireLocalBots()).readBrainFile(relPath),
		BOTS_LOCAL_WRITE_BRAIN_FILE: async (_event, relPath, content, options) =>
			(await requireLocalBots()).writeBrainFile(relPath, content, options),
		BOTS_LOCAL_LIST_BRAIN_COMMITS: async (_event, limit) => (await requireLocalBots()).listBrainCommits(limit),
		BOTS_LOCAL_DIFF_BRAIN_COMMIT: async (_event, sha) => (await requireLocalBots()).diffBrainCommit(sha),
		BOTS_LOCAL_REVERT_BRAIN_COMMIT: async (_event, sha) => (await requireLocalBots()).revertBrainCommit(sha),
		BOTS_LOCAL_GET_EXECUTIVE_SETTINGS: async () => (await requireLocalBots()).getExecutiveSettings(),
		BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS: async (_event, patch) =>
			(await requireLocalBots()).updateExecutiveSettings(patch),
		BOTS_LOCAL_GET_ACTIVITY_HEALTH: async () => (await requireLocalBots()).getActivityHealth(),
		BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT: async (_event, options) =>
			(await requireLocalBots()).getAutonomySnapshot(options),
		BOTS_LOCAL_QUERY_ACTIVITY_DIGEST: async (_event, options) =>
			(await requireLocalBots()).queryActivityDigest(options),
		BOTS_LOCAL_TEST_MESSAGING_CHANNEL: async (_event, config) =>
			(await requireLocalBots()).testMessagingChannel(config),
		BOTS_LOCAL_GET_CHANNEL_STATUSES: async () => (await requireLocalBots()).getChannelStatuses(),
		BOTS_LOCAL_LIST_COMPANION_NODES: async () => (await requireLocalBots()).listCompanionNodes(),
		BOTS_LOCAL_GET_COMPANION_STATUS: async () => (await requireLocalBots()).getCompanionStatus(),
		BOTS_LOCAL_CONNECT_COMPANION_BRIDGE: async (_event, config) =>
			(await requireLocalBots()).connectCompanionBridge(config),
		BOTS_LOCAL_SYNC_COMPANION_NOW: async () => (await requireLocalBots()).syncCompanionNow(),
		BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK: async (_event, botId, track) =>
			(await requireLocalBots()).triggerBackgroundTrack(botId, track),
		BOTS_CONSUME_PENDING_OPEN_TARGET: () => {
			const fromDeps = deps.consumePendingOpenTarget?.() ?? null;
			if (fromDeps) return fromDeps;
			const local = fallbackPendingBotOpenTarget;
			fallbackPendingBotOpenTarget = null;
			return local;
		},

		// Docker & Remote Deployment
		BOTS_DOCKER_STATUS: async () => {
			const docker = await resolveLocalDocker();
			return docker
				? docker.getStatus()
				: {
						available: false,
						running: false,
						runtime: null,
						hostUrl: null,
						pairingCode: null,
						imageReady: false,
						error: "Docker manager unavailable.",
					};
		},
		BOTS_DOCKER_START: async () => {
			const docker = await resolveLocalDocker();
			if (!docker) throw new Error("Docker manager unavailable.");
			return docker.start();
		},
		BOTS_DOCKER_STOP: async () => {
			const docker = await resolveLocalDocker();
			if (!docker) throw new Error("Docker manager unavailable.");
			return docker.stop();
		},
		BOTS_REMOTE_PREFLIGHT: async (_event, request) => {
			const deployer = await resolveRemoteDeployer();
			if (!deployer) throw new Error("Remote SSH deployer is unavailable.");
			return await deployer.preflight(request);
		},
		BOTS_REMOTE_DEPLOY: async (_event, request) => {
			const deployer = await resolveRemoteDeployer();
			if (!deployer) throw new Error("Remote SSH deployer is unavailable.");
			const result = await deployer.deploy(request);
			if (result.exposureMode === "direct") {
				await deps.ensurePrivateProxyBypass?.();
			}
			return result;
		},
		BOTS_REMOTE_DEPLOY_CANCEL: () => {
			const deployer = deps.getRemoteDeployer ? deps.getRemoteDeployer() : (deps.remoteDeployer ?? null);
			deployer?.cancel();
		},
	};

	const registeredBotCommands = new Set<string>();
	const bindBotHandler = <K extends BotIpcCommandKey>(
		key: K,
		channel: (typeof BOT_IPC_CONTRACT.commands)[K]["channel"],
	): BotIpcHandlerSignature<K, Electron.IpcMainInvokeEvent> => {
		if (BOT_IPC_CONTRACT.commands[key].channel !== channel) {
			throw new Error(`BOT_IPC_CONTRACT channel mismatch for ${key}`);
		}
		registeredBotCommands.add(key);
		return botIpcHandlers[key];
	};

	// Screen Ask
	ipcMain.handle(
		IPC_COMMANDS.PREFS_SCREEN_ASK_SHORTCUT_STATUS,
		bindBotHandler("PREFS_SCREEN_ASK_SHORTCUT_STATUS", IPC_COMMANDS.PREFS_SCREEN_ASK_SHORTCUT_STATUS),
	);
	ipcMain.handle(IPC_COMMANDS.SCREEN_ASK_OPEN, bindBotHandler("SCREEN_ASK_OPEN", IPC_COMMANDS.SCREEN_ASK_OPEN));
	ipcMain.handle(
		IPC_COMMANDS.SCREEN_ASK_CLAIM_CAPTURE,
		bindBotHandler("SCREEN_ASK_CLAIM_CAPTURE", IPC_COMMANDS.SCREEN_ASK_CLAIM_CAPTURE),
	);
	ipcMain.handle(
		IPC_COMMANDS.SCREEN_ASK_CLAIM_PENDING,
		bindBotHandler("SCREEN_ASK_CLAIM_PENDING", IPC_COMMANDS.SCREEN_ASK_CLAIM_PENDING),
	);
	ipcMain.handle(IPC_COMMANDS.SCREEN_ASK_DOCK, bindBotHandler("SCREEN_ASK_DOCK", IPC_COMMANDS.SCREEN_ASK_DOCK));
	ipcMain.handle(
		IPC_COMMANDS.SCREEN_ASK_DISMISS,
		bindBotHandler("SCREEN_ASK_DISMISS", IPC_COMMANDS.SCREEN_ASK_DISMISS),
	);
	ipcMain.handle(
		IPC_COMMANDS.SCREEN_ASK_OPEN_PRIVACY,
		bindBotHandler("SCREEN_ASK_OPEN_PRIVACY", IPC_COMMANDS.SCREEN_ASK_OPEN_PRIVACY),
	);
	ipcMain.handle(
		IPC_COMMANDS.SCREEN_ASK_SUBMIT_CODING,
		bindBotHandler("SCREEN_ASK_SUBMIT_CODING", IPC_COMMANDS.SCREEN_ASK_SUBMIT_CODING),
	);
	ipcMain.handle(
		IPC_COMMANDS.SCREEN_ASK_OPEN_BOT,
		bindBotHandler("SCREEN_ASK_OPEN_BOT", IPC_COMMANDS.SCREEN_ASK_OPEN_BOT),
	);

	// Bot Host Credentials & Saved Hosts
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_CREDENTIAL_GET,
		bindBotHandler("BOT_HOST_CREDENTIAL_GET", IPC_COMMANDS.BOT_HOST_CREDENTIAL_GET),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_CREDENTIAL_SET,
		bindBotHandler("BOT_HOST_CREDENTIAL_SET", IPC_COMMANDS.BOT_HOST_CREDENTIAL_SET),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_CREDENTIAL_CLEAR,
		bindBotHandler("BOT_HOST_CREDENTIAL_CLEAR", IPC_COMMANDS.BOT_HOST_CREDENTIAL_CLEAR),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_SAVED_LIST,
		bindBotHandler("BOT_HOST_SAVED_LIST", IPC_COMMANDS.BOT_HOST_SAVED_LIST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_SAVED_SELECT,
		bindBotHandler("BOT_HOST_SAVED_SELECT", IPC_COMMANDS.BOT_HOST_SAVED_SELECT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_SAVED_UPDATE,
		bindBotHandler("BOT_HOST_SAVED_UPDATE", IPC_COMMANDS.BOT_HOST_SAVED_UPDATE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_SAVED_REMOVE,
		bindBotHandler("BOT_HOST_SAVED_REMOVE", IPC_COMMANDS.BOT_HOST_SAVED_REMOVE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOT_HOST_LINK_COMPANION,
		bindBotHandler("BOT_HOST_LINK_COMPANION", IPC_COMMANDS.BOT_HOST_LINK_COMPANION),
	);

	// Local Bots Core, Branches, Aside, Queue Controls, Waits, MCP
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_BOOTSTRAP,
		bindBotHandler("BOTS_LOCAL_BOOTSTRAP", IPC_COMMANDS.BOTS_LOCAL_BOOTSTRAP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CREATE_BOT,
		bindBotHandler("BOTS_LOCAL_CREATE_BOT", IPC_COMMANDS.BOTS_LOCAL_CREATE_BOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_BOT,
		bindBotHandler("BOTS_LOCAL_UPDATE_BOT", IPC_COMMANDS.BOTS_LOCAL_UPDATE_BOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_BOT,
		bindBotHandler("BOTS_LOCAL_DELETE_BOT", IPC_COMMANDS.BOTS_LOCAL_DELETE_BOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_STOP_BOT,
		bindBotHandler("BOTS_LOCAL_STOP_BOT", IPC_COMMANDS.BOTS_LOCAL_STOP_BOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_START_BOT,
		bindBotHandler("BOTS_LOCAL_START_BOT", IPC_COMMANDS.BOTS_LOCAL_START_BOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CLONE_BOT,
		bindBotHandler("BOTS_LOCAL_CLONE_BOT", IPC_COMMANDS.BOTS_LOCAL_CLONE_BOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_STOP_ALL_BOTS,
		bindBotHandler("BOTS_LOCAL_STOP_ALL_BOTS", IPC_COMMANDS.BOTS_LOCAL_STOP_ALL_BOTS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_BULK_RETIRE_BOTS,
		bindBotHandler("BOTS_LOCAL_BULK_RETIRE_BOTS", IPC_COMMANDS.BOTS_LOCAL_BULK_RETIRE_BOTS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_SEND_MESSAGE,
		bindBotHandler("BOTS_LOCAL_SEND_MESSAGE", IPC_COMMANDS.BOTS_LOCAL_SEND_MESSAGE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LOAD_MESSAGES,
		bindBotHandler("BOTS_LOCAL_LOAD_MESSAGES", IPC_COMMANDS.BOTS_LOCAL_LOAD_MESSAGES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_MESSAGE,
		bindBotHandler("BOTS_LOCAL_DELETE_MESSAGE", IPC_COMMANDS.BOTS_LOCAL_DELETE_MESSAGE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RESET_SESSION,
		bindBotHandler("BOTS_LOCAL_RESET_SESSION", IPC_COMMANDS.BOTS_LOCAL_RESET_SESSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_COMPACT_CONTEXT,
		bindBotHandler("BOTS_LOCAL_COMPACT_CONTEXT", IPC_COMMANDS.BOTS_LOCAL_COMPACT_CONTEXT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_ASK_ASIDE,
		bindBotHandler("BOTS_LOCAL_ASK_ASIDE", IPC_COMMANDS.BOTS_LOCAL_ASK_ASIDE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CANCEL_ASIDE,
		bindBotHandler("BOTS_LOCAL_CANCEL_ASIDE", IPC_COMMANDS.BOTS_LOCAL_CANCEL_ASIDE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_THREADS,
		bindBotHandler("BOTS_LOCAL_LIST_THREADS", IPC_COMMANDS.BOTS_LOCAL_LIST_THREADS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CREATE_BRANCH,
		bindBotHandler("BOTS_LOCAL_CREATE_BRANCH", IPC_COMMANDS.BOTS_LOCAL_CREATE_BRANCH),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_THREAD,
		bindBotHandler("BOTS_LOCAL_UPDATE_THREAD", IPC_COMMANDS.BOTS_LOCAL_UPDATE_THREAD),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_THREAD,
		bindBotHandler("BOTS_LOCAL_DELETE_THREAD", IPC_COMMANDS.BOTS_LOCAL_DELETE_THREAD),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CREATE_ROUTINE,
		bindBotHandler("BOTS_LOCAL_CREATE_ROUTINE", IPC_COMMANDS.BOTS_LOCAL_CREATE_ROUTINE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_ROUTINE,
		bindBotHandler("BOTS_LOCAL_UPDATE_ROUTINE", IPC_COMMANDS.BOTS_LOCAL_UPDATE_ROUTINE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_ROUTINE,
		bindBotHandler("BOTS_LOCAL_DELETE_ROUTINE", IPC_COMMANDS.BOTS_LOCAL_DELETE_ROUTINE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TOGGLE_ROUTINE,
		bindBotHandler("BOTS_LOCAL_TOGGLE_ROUTINE", IPC_COMMANDS.BOTS_LOCAL_TOGGLE_ROUTINE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RUN_ROUTINE,
		bindBotHandler("BOTS_LOCAL_RUN_ROUTINE", IPC_COMMANDS.BOTS_LOCAL_RUN_ROUTINE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL,
		bindBotHandler("BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL", IPC_COMMANDS.BOTS_LOCAL_RESOLVE_ROUTINE_PROPOSAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL,
		bindBotHandler("BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL", IPC_COMMANDS.BOTS_LOCAL_UNDO_ROUTINE_PROPOSAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS,
		bindBotHandler("BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS", IPC_COMMANDS.BOTS_LOCAL_UPDATE_WORKSPACE_SETTINGS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CANCEL_RUN,
		bindBotHandler("BOTS_LOCAL_CANCEL_RUN", IPC_COMMANDS.BOTS_LOCAL_CANCEL_RUN),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_STEER_RUN,
		bindBotHandler("BOTS_LOCAL_STEER_RUN", IPC_COMMANDS.BOTS_LOCAL_STEER_RUN),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_EDIT_QUEUED_RUN,
		bindBotHandler("BOTS_LOCAL_EDIT_QUEUED_RUN", IPC_COMMANDS.BOTS_LOCAL_EDIT_QUEUED_RUN),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_REORDER_QUEUED_RUNS,
		bindBotHandler("BOTS_LOCAL_REORDER_QUEUED_RUNS", IPC_COMMANDS.BOTS_LOCAL_REORDER_QUEUED_RUNS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_FORK_QUEUED_RUN,
		bindBotHandler("BOTS_LOCAL_FORK_QUEUED_RUN", IPC_COMMANDS.BOTS_LOCAL_FORK_QUEUED_RUN),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RESOLVE_APPROVAL,
		bindBotHandler("BOTS_LOCAL_RESOLVE_APPROVAL", IPC_COMMANDS.BOTS_LOCAL_RESOLVE_APPROVAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TAKEOVER,
		bindBotHandler("BOTS_LOCAL_TAKEOVER", IPC_COMMANDS.BOTS_LOCAL_TAKEOVER),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RELEASE,
		bindBotHandler("BOTS_LOCAL_RELEASE", IPC_COMMANDS.BOTS_LOCAL_RELEASE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_FILES,
		bindBotHandler("BOTS_LOCAL_LIST_FILES", IPC_COMMANDS.BOTS_LOCAL_LIST_FILES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_READ_FILE,
		bindBotHandler("BOTS_LOCAL_READ_FILE", IPC_COMMANDS.BOTS_LOCAL_READ_FILE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_READ_FILE_BYTES,
		bindBotHandler("BOTS_LOCAL_READ_FILE_BYTES", IPC_COMMANDS.BOTS_LOCAL_READ_FILE_BYTES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WRITE_FILE,
		bindBotHandler("BOTS_LOCAL_WRITE_FILE", IPC_COMMANDS.BOTS_LOCAL_WRITE_FILE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_FILE,
		bindBotHandler("BOTS_LOCAL_DELETE_FILE", IPC_COMMANDS.BOTS_LOCAL_DELETE_FILE),
	);
	ipcMain.handle(IPC_COMMANDS.BOTS_LOCAL_MKDIR, bindBotHandler("BOTS_LOCAL_MKDIR", IPC_COMMANDS.BOTS_LOCAL_MKDIR));
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RENAME_FILE,
		bindBotHandler("BOTS_LOCAL_RENAME_FILE", IPC_COMMANDS.BOTS_LOCAL_RENAME_FILE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RUN_TERMINAL,
		bindBotHandler("BOTS_LOCAL_RUN_TERMINAL", IPC_COMMANDS.BOTS_LOCAL_RUN_TERMINAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TERMINAL_OPEN,
		bindBotHandler("BOTS_LOCAL_TERMINAL_OPEN", IPC_COMMANDS.BOTS_LOCAL_TERMINAL_OPEN),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TERMINAL_WRITE,
		bindBotHandler("BOTS_LOCAL_TERMINAL_WRITE", IPC_COMMANDS.BOTS_LOCAL_TERMINAL_WRITE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TERMINAL_RESIZE,
		bindBotHandler("BOTS_LOCAL_TERMINAL_RESIZE", IPC_COMMANDS.BOTS_LOCAL_TERMINAL_RESIZE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TERMINAL_CLOSE,
		bindBotHandler("BOTS_LOCAL_TERMINAL_CLOSE", IPC_COMMANDS.BOTS_LOCAL_TERMINAL_CLOSE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CREATE_GROUP,
		bindBotHandler("BOTS_LOCAL_CREATE_GROUP", IPC_COMMANDS.BOTS_LOCAL_CREATE_GROUP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_GROUP,
		bindBotHandler("BOTS_LOCAL_UPDATE_GROUP", IPC_COMMANDS.BOTS_LOCAL_UPDATE_GROUP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TRANSFER_GROUP_OWNER,
		bindBotHandler("BOTS_LOCAL_TRANSFER_GROUP_OWNER", IPC_COMMANDS.BOTS_LOCAL_TRANSFER_GROUP_OWNER),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_WAITS,
		bindBotHandler("BOTS_LOCAL_LIST_WAITS", IPC_COMMANDS.BOTS_LOCAL_LIST_WAITS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CLOSE_WAIT,
		bindBotHandler("BOTS_LOCAL_CLOSE_WAIT", IPC_COMMANDS.BOTS_LOCAL_CLOSE_WAIT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WAKE_AGENT_WAIT,
		bindBotHandler("BOTS_LOCAL_WAKE_AGENT_WAIT", IPC_COMMANDS.BOTS_LOCAL_WAKE_AGENT_WAIT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_EXTEND_AGENT_WAIT,
		bindBotHandler("BOTS_LOCAL_EXTEND_AGENT_WAIT", IPC_COMMANDS.BOTS_LOCAL_EXTEND_AGENT_WAIT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_STATUS,
		bindBotHandler("BOTS_LOCAL_MCP_STATUS", IPC_COMMANDS.BOTS_LOCAL_MCP_STATUS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_TOGGLE,
		bindBotHandler("BOTS_LOCAL_MCP_TOGGLE", IPC_COMMANDS.BOTS_LOCAL_MCP_TOGGLE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_CREATE_GRANT,
		bindBotHandler("BOTS_LOCAL_MCP_CREATE_GRANT", IPC_COMMANDS.BOTS_LOCAL_MCP_CREATE_GRANT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_UPDATE_GRANT,
		bindBotHandler("BOTS_LOCAL_MCP_UPDATE_GRANT", IPC_COMMANDS.BOTS_LOCAL_MCP_UPDATE_GRANT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_GRANT_LOGS,
		bindBotHandler("BOTS_LOCAL_MCP_GRANT_LOGS", IPC_COMMANDS.BOTS_LOCAL_MCP_GRANT_LOGS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_REVOKE_GRANT,
		bindBotHandler("BOTS_LOCAL_MCP_REVOKE_GRANT", IPC_COMMANDS.BOTS_LOCAL_MCP_REVOKE_GRANT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MCP_DELETE_GRANT,
		bindBotHandler("BOTS_LOCAL_MCP_DELETE_GRANT", IPC_COMMANDS.BOTS_LOCAL_MCP_DELETE_GRANT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_GROUP,
		bindBotHandler("BOTS_LOCAL_DELETE_GROUP", IPC_COMMANDS.BOTS_LOCAL_DELETE_GROUP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_SEND_GROUP_MESSAGE,
		bindBotHandler("BOTS_LOCAL_SEND_GROUP_MESSAGE", IPC_COMMANDS.BOTS_LOCAL_SEND_GROUP_MESSAGE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LOAD_GROUP_MESSAGES,
		bindBotHandler("BOTS_LOCAL_LOAD_GROUP_MESSAGES", IPC_COMMANDS.BOTS_LOCAL_LOAD_GROUP_MESSAGES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CLEAR_GROUP_MESSAGES,
		bindBotHandler("BOTS_LOCAL_CLEAR_GROUP_MESSAGES", IPC_COMMANDS.BOTS_LOCAL_CLEAR_GROUP_MESSAGES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_GROUP_SESSIONS,
		bindBotHandler("BOTS_LOCAL_LIST_GROUP_SESSIONS", IPC_COMMANDS.BOTS_LOCAL_LIST_GROUP_SESSIONS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_START_GROUP_SESSION,
		bindBotHandler("BOTS_LOCAL_START_GROUP_SESSION", IPC_COMMANDS.BOTS_LOCAL_START_GROUP_SESSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_PAUSE_GROUP_SESSION,
		bindBotHandler("BOTS_LOCAL_PAUSE_GROUP_SESSION", IPC_COMMANDS.BOTS_LOCAL_PAUSE_GROUP_SESSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RESUME_GROUP_SESSION,
		bindBotHandler("BOTS_LOCAL_RESUME_GROUP_SESSION", IPC_COMMANDS.BOTS_LOCAL_RESUME_GROUP_SESSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_EXTEND_GROUP_SESSION,
		bindBotHandler("BOTS_LOCAL_EXTEND_GROUP_SESSION", IPC_COMMANDS.BOTS_LOCAL_EXTEND_GROUP_SESSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CANCEL_GROUP_SESSION,
		bindBotHandler("BOTS_LOCAL_CANCEL_GROUP_SESSION", IPC_COMMANDS.BOTS_LOCAL_CANCEL_GROUP_SESSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_ARCHIVE_GROUP,
		bindBotHandler("BOTS_LOCAL_ARCHIVE_GROUP", IPC_COMMANDS.BOTS_LOCAL_ARCHIVE_GROUP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MARK_READ,
		bindBotHandler("BOTS_LOCAL_MARK_READ", IPC_COMMANDS.BOTS_LOCAL_MARK_READ),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_COMPUTER,
		bindBotHandler("BOTS_LOCAL_GET_COMPUTER", IPC_COMMANDS.BOTS_LOCAL_GET_COMPUTER),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_STATS,
		bindBotHandler("BOTS_LOCAL_GET_STATS", IPC_COMMANDS.BOTS_LOCAL_GET_STATS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_LOGS,
		bindBotHandler("BOTS_LOCAL_LIST_LOGS", IPC_COMMANDS.BOTS_LOCAL_LIST_LOGS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MEMORY_LIST,
		bindBotHandler("BOTS_LOCAL_MEMORY_LIST", IPC_COMMANDS.BOTS_LOCAL_MEMORY_LIST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MEMORY_ADD,
		bindBotHandler("BOTS_LOCAL_MEMORY_ADD", IPC_COMMANDS.BOTS_LOCAL_MEMORY_ADD),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MEMORY_UPDATE,
		bindBotHandler("BOTS_LOCAL_MEMORY_UPDATE", IPC_COMMANDS.BOTS_LOCAL_MEMORY_UPDATE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MEMORY_DELETE,
		bindBotHandler("BOTS_LOCAL_MEMORY_DELETE", IPC_COMMANDS.BOTS_LOCAL_MEMORY_DELETE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WATCHES_LIST,
		bindBotHandler("BOTS_LOCAL_WATCHES_LIST", IPC_COMMANDS.BOTS_LOCAL_WATCHES_LIST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WATCHES_CREATE,
		bindBotHandler("BOTS_LOCAL_WATCHES_CREATE", IPC_COMMANDS.BOTS_LOCAL_WATCHES_CREATE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WATCHES_UPDATE,
		bindBotHandler("BOTS_LOCAL_WATCHES_UPDATE", IPC_COMMANDS.BOTS_LOCAL_WATCHES_UPDATE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WATCHES_TEST,
		bindBotHandler("BOTS_LOCAL_WATCHES_TEST", IPC_COMMANDS.BOTS_LOCAL_WATCHES_TEST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WATCHES_DELETE,
		bindBotHandler("BOTS_LOCAL_WATCHES_DELETE", IPC_COMMANDS.BOTS_LOCAL_WATCHES_DELETE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CONNECTORS_SEARCH,
		bindBotHandler("BOTS_LOCAL_CONNECTORS_SEARCH", IPC_COMMANDS.BOTS_LOCAL_CONNECTORS_SEARCH),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CONNECTOR_ACTION,
		bindBotHandler("BOTS_LOCAL_CONNECTOR_ACTION", IPC_COMMANDS.BOTS_LOCAL_CONNECTOR_ACTION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_OAUTH_SUBMIT,
		bindBotHandler("BOTS_LOCAL_OAUTH_SUBMIT", IPC_COMMANDS.BOTS_LOCAL_OAUTH_SUBMIT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_OAUTH_CANCEL,
		bindBotHandler("BOTS_LOCAL_OAUTH_CANCEL", IPC_COMMANDS.BOTS_LOCAL_OAUTH_CANCEL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_SKILLS,
		bindBotHandler("BOTS_LOCAL_LIST_SKILLS", IPC_COMMANDS.BOTS_LOCAL_LIST_SKILLS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_ANSWER_VIEW_CARD,
		bindBotHandler("BOTS_LOCAL_ANSWER_VIEW_CARD", IPC_COMMANDS.BOTS_LOCAL_ANSWER_VIEW_CARD),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_ANSWER_DELEGATION,
		bindBotHandler("BOTS_LOCAL_ANSWER_DELEGATION", IPC_COMMANDS.BOTS_LOCAL_ANSWER_DELEGATION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CANCEL_DELEGATION,
		bindBotHandler("BOTS_LOCAL_CANCEL_DELEGATION", IPC_COMMANDS.BOTS_LOCAL_CANCEL_DELEGATION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RETRY_DELEGATION,
		bindBotHandler("BOTS_LOCAL_RETRY_DELEGATION", IPC_COMMANDS.BOTS_LOCAL_RETRY_DELEGATION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_SEARCH_MESSAGES,
		bindBotHandler("BOTS_LOCAL_SEARCH_MESSAGES", IPC_COMMANDS.BOTS_LOCAL_SEARCH_MESSAGES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_EXPORT_MIGRATION,
		bindBotHandler("BOTS_LOCAL_EXPORT_MIGRATION", IPC_COMMANDS.BOTS_LOCAL_EXPORT_MIGRATION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_IMPORT_MIGRATION,
		bindBotHandler("BOTS_LOCAL_IMPORT_MIGRATION", IPC_COMMANDS.BOTS_LOCAL_IMPORT_MIGRATION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED,
		bindBotHandler("BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED", IPC_COMMANDS.BOTS_LOCAL_EXPORT_MODEL_AUTH_SEED),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_REFRESH_MODELS,
		bindBotHandler("BOTS_LOCAL_REFRESH_MODELS", IPC_COMMANDS.BOTS_LOCAL_REFRESH_MODELS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_BRIEFINGS,
		bindBotHandler("BOTS_LOCAL_LIST_BRIEFINGS", IPC_COMMANDS.BOTS_LOCAL_LIST_BRIEFINGS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MARK_BRIEFING_READ,
		bindBotHandler("BOTS_LOCAL_MARK_BRIEFING_READ", IPC_COMMANDS.BOTS_LOCAL_MARK_BRIEFING_READ),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ,
		bindBotHandler("BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ", IPC_COMMANDS.BOTS_LOCAL_MARK_ALL_BRIEFINGS_READ),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RATE_BRIEFING,
		bindBotHandler("BOTS_LOCAL_RATE_BRIEFING", IPC_COMMANDS.BOTS_LOCAL_RATE_BRIEFING),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RECORD_BRIEFING_SIGNAL,
		bindBotHandler("BOTS_LOCAL_RECORD_BRIEFING_SIGNAL", IPC_COMMANDS.BOTS_LOCAL_RECORD_BRIEFING_SIGNAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CURATE_BRIEFING,
		bindBotHandler("BOTS_LOCAL_CURATE_BRIEFING", IPC_COMMANDS.BOTS_LOCAL_CURATE_BRIEFING),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GENERATE_BRIEFING_AUDIO,
		bindBotHandler("BOTS_LOCAL_GENERATE_BRIEFING_AUDIO", IPC_COMMANDS.BOTS_LOCAL_GENERATE_BRIEFING_AUDIO),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH,
		bindBotHandler("BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH", IPC_COMMANDS.BOTS_LOCAL_MERGE_SPECULATIVE_BRANCH),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH,
		bindBotHandler("BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH", IPC_COMMANDS.BOTS_LOCAL_DISCARD_SPECULATIVE_BRANCH),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF,
		bindBotHandler("BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF", IPC_COMMANDS.BOTS_LOCAL_BRIEFING_SPECULATIVE_DIFF),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_OPEN_LOOPS,
		bindBotHandler("BOTS_LOCAL_LIST_OPEN_LOOPS", IPC_COMMANDS.BOTS_LOCAL_LIST_OPEN_LOOPS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CREATE_OPEN_LOOP,
		bindBotHandler("BOTS_LOCAL_CREATE_OPEN_LOOP", IPC_COMMANDS.BOTS_LOCAL_CREATE_OPEN_LOOP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_OPEN_LOOP,
		bindBotHandler("BOTS_LOCAL_UPDATE_OPEN_LOOP", IPC_COMMANDS.BOTS_LOCAL_UPDATE_OPEN_LOOP),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_DEFERRED_APPROVALS,
		bindBotHandler("BOTS_LOCAL_LIST_DEFERRED_APPROVALS", IPC_COMMANDS.BOTS_LOCAL_LIST_DEFERRED_APPROVALS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL,
		bindBotHandler("BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL", IPC_COMMANDS.BOTS_LOCAL_RESOLVE_DEFERRED_APPROVAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_USAGE_RUNS,
		bindBotHandler("BOTS_LOCAL_LIST_USAGE_RUNS", IPC_COMMANDS.BOTS_LOCAL_LIST_USAGE_RUNS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_HUMAN_REQUESTS,
		bindBotHandler("BOTS_LOCAL_LIST_HUMAN_REQUESTS", IPC_COMMANDS.BOTS_LOCAL_LIST_HUMAN_REQUESTS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_FULFILL_HUMAN_REQUEST,
		bindBotHandler("BOTS_LOCAL_FULFILL_HUMAN_REQUEST", IPC_COMMANDS.BOTS_LOCAL_FULFILL_HUMAN_REQUEST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DECLINE_HUMAN_REQUEST,
		bindBotHandler("BOTS_LOCAL_DECLINE_HUMAN_REQUEST", IPC_COMMANDS.BOTS_LOCAL_DECLINE_HUMAN_REQUEST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_VAULT_SECRETS,
		bindBotHandler("BOTS_LOCAL_LIST_VAULT_SECRETS", IPC_COMMANDS.BOTS_LOCAL_LIST_VAULT_SECRETS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_SECRET,
		bindBotHandler("BOTS_LOCAL_SET_VAULT_SECRET", IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_SECRET),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_VAULT_UPDATE_META,
		bindBotHandler("BOTS_LOCAL_VAULT_UPDATE_META", IPC_COMMANDS.BOTS_LOCAL_VAULT_UPDATE_META),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DELETE_VAULT_SECRET,
		bindBotHandler("BOTS_LOCAL_DELETE_VAULT_SECRET", IPC_COMMANDS.BOTS_LOCAL_DELETE_VAULT_SECRET),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_VAULT_PROVIDERS,
		bindBotHandler("BOTS_LOCAL_GET_VAULT_PROVIDERS", IPC_COMMANDS.BOTS_LOCAL_GET_VAULT_PROVIDERS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_PROVIDER,
		bindBotHandler("BOTS_LOCAL_SET_VAULT_PROVIDER", IPC_COMMANDS.BOTS_LOCAL_SET_VAULT_PROVIDER),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_RUN_DOCTOR,
		bindBotHandler("BOTS_LOCAL_RUN_DOCTOR", IPC_COMMANDS.BOTS_LOCAL_RUN_DOCTOR),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DOCTOR_HEAL,
		bindBotHandler("BOTS_LOCAL_DOCTOR_HEAL", IPC_COMMANDS.BOTS_LOCAL_DOCTOR_HEAL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MANAGE_EXTENSION,
		bindBotHandler("BOTS_LOCAL_MANAGE_EXTENSION", IPC_COMMANDS.BOTS_LOCAL_MANAGE_EXTENSION),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_MANAGE_LAB_SERVICE,
		bindBotHandler("BOTS_LOCAL_MANAGE_LAB_SERVICE", IPC_COMMANDS.BOTS_LOCAL_MANAGE_LAB_SERVICE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_FILES,
		bindBotHandler("BOTS_LOCAL_LIST_BRAIN_FILES", IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_FILES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_READ_BRAIN_FILE,
		bindBotHandler("BOTS_LOCAL_READ_BRAIN_FILE", IPC_COMMANDS.BOTS_LOCAL_READ_BRAIN_FILE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_WRITE_BRAIN_FILE,
		bindBotHandler("BOTS_LOCAL_WRITE_BRAIN_FILE", IPC_COMMANDS.BOTS_LOCAL_WRITE_BRAIN_FILE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_COMMITS,
		bindBotHandler("BOTS_LOCAL_LIST_BRAIN_COMMITS", IPC_COMMANDS.BOTS_LOCAL_LIST_BRAIN_COMMITS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_DIFF_BRAIN_COMMIT,
		bindBotHandler("BOTS_LOCAL_DIFF_BRAIN_COMMIT", IPC_COMMANDS.BOTS_LOCAL_DIFF_BRAIN_COMMIT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_REVERT_BRAIN_COMMIT,
		bindBotHandler("BOTS_LOCAL_REVERT_BRAIN_COMMIT", IPC_COMMANDS.BOTS_LOCAL_REVERT_BRAIN_COMMIT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_EXECUTIVE_SETTINGS,
		bindBotHandler("BOTS_LOCAL_GET_EXECUTIVE_SETTINGS", IPC_COMMANDS.BOTS_LOCAL_GET_EXECUTIVE_SETTINGS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS,
		bindBotHandler("BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS", IPC_COMMANDS.BOTS_LOCAL_UPDATE_EXECUTIVE_SETTINGS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_ACTIVITY_HEALTH,
		bindBotHandler("BOTS_LOCAL_GET_ACTIVITY_HEALTH", IPC_COMMANDS.BOTS_LOCAL_GET_ACTIVITY_HEALTH),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT,
		bindBotHandler("BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT", IPC_COMMANDS.BOTS_LOCAL_GET_AUTONOMY_SNAPSHOT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_QUERY_ACTIVITY_DIGEST,
		bindBotHandler("BOTS_LOCAL_QUERY_ACTIVITY_DIGEST", IPC_COMMANDS.BOTS_LOCAL_QUERY_ACTIVITY_DIGEST),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TEST_MESSAGING_CHANNEL,
		bindBotHandler("BOTS_LOCAL_TEST_MESSAGING_CHANNEL", IPC_COMMANDS.BOTS_LOCAL_TEST_MESSAGING_CHANNEL),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_CHANNEL_STATUSES,
		bindBotHandler("BOTS_LOCAL_GET_CHANNEL_STATUSES", IPC_COMMANDS.BOTS_LOCAL_GET_CHANNEL_STATUSES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_LIST_COMPANION_NODES,
		bindBotHandler("BOTS_LOCAL_LIST_COMPANION_NODES", IPC_COMMANDS.BOTS_LOCAL_LIST_COMPANION_NODES),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_GET_COMPANION_STATUS,
		bindBotHandler("BOTS_LOCAL_GET_COMPANION_STATUS", IPC_COMMANDS.BOTS_LOCAL_GET_COMPANION_STATUS),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_CONNECT_COMPANION_BRIDGE,
		bindBotHandler("BOTS_LOCAL_CONNECT_COMPANION_BRIDGE", IPC_COMMANDS.BOTS_LOCAL_CONNECT_COMPANION_BRIDGE),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_SYNC_COMPANION_NOW,
		bindBotHandler("BOTS_LOCAL_SYNC_COMPANION_NOW", IPC_COMMANDS.BOTS_LOCAL_SYNC_COMPANION_NOW),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK,
		bindBotHandler("BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK", IPC_COMMANDS.BOTS_LOCAL_TRIGGER_BACKGROUND_TRACK),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_CONSUME_PENDING_OPEN_TARGET,
		bindBotHandler("BOTS_CONSUME_PENDING_OPEN_TARGET", IPC_COMMANDS.BOTS_CONSUME_PENDING_OPEN_TARGET),
	);

	// Docker & Remote Deployment
	ipcMain.handle(
		IPC_COMMANDS.BOTS_DOCKER_STATUS,
		bindBotHandler("BOTS_DOCKER_STATUS", IPC_COMMANDS.BOTS_DOCKER_STATUS),
	);
	ipcMain.handle(IPC_COMMANDS.BOTS_DOCKER_START, bindBotHandler("BOTS_DOCKER_START", IPC_COMMANDS.BOTS_DOCKER_START));
	ipcMain.handle(IPC_COMMANDS.BOTS_DOCKER_STOP, bindBotHandler("BOTS_DOCKER_STOP", IPC_COMMANDS.BOTS_DOCKER_STOP));
	ipcMain.handle(
		IPC_COMMANDS.BOTS_REMOTE_PREFLIGHT,
		bindBotHandler("BOTS_REMOTE_PREFLIGHT", IPC_COMMANDS.BOTS_REMOTE_PREFLIGHT),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_REMOTE_DEPLOY,
		bindBotHandler("BOTS_REMOTE_DEPLOY", IPC_COMMANDS.BOTS_REMOTE_DEPLOY),
	);
	ipcMain.handle(
		IPC_COMMANDS.BOTS_REMOTE_DEPLOY_CANCEL,
		bindBotHandler("BOTS_REMOTE_DEPLOY_CANCEL", IPC_COMMANDS.BOTS_REMOTE_DEPLOY_CANCEL),
	);

	for (const key of Object.keys(BOT_IPC_CONTRACT.commands)) {
		if (!registeredBotCommands.has(key)) {
			throw new Error(`Unregistered BOT_IPC_CONTRACT command in main IPC: ${key}`);
		}
	}

	// Track last applied progress aggregate so redundant pushes don't churn OS dock/taskbar APIs.
	let lastAppliedProgress: RunProgressState | null = null;
	const applyRunProgressAggregate = () => {
		const next = aggregateProgress([...progressStates.values()]);
		if (next === lastAppliedProgress) return;
		lastAppliedProgress = next;
		windowManager.setRunProgress(next);
	};

	const applyTrayStateAggregate = (preferred?: TrayState) => {
		const values = [...trayStates.values()];
		if (values.length === 0) {
			if (preferred) setTrayState({ ...preferred, status: "idle" });
			return;
		}
		const base = preferred ?? values[values.length - 1];
		if (!base) return;
		setTrayState({ ...base, status: aggregateTrayStatus(values) });
	};

	// Drop a closed window's tray/progress snapshot so the aggregate reflects
	// only live windows (and re-render the tray/dock with the new aggregate).
	windowManager.subscribeWindowClosed(record => {
		const removedTray = trayStates.get(record.id);
		const hadTray = trayStates.delete(record.id);
		const hadProgress = progressStates.delete(record.id);
		if (hadTray) applyTrayStateAggregate(trayStates.size === 0 ? removedTray : undefined);
		if (hadProgress) applyRunProgressAggregate();
		benchmarkRunners.get(record.id)?.abort();
		benchmarkRunners.delete(record.id);
	});

	// Sidecar → owning-window event forwarding (events/status/extensionUi/
	// hostUriRequest/subagentFrame/commandsUpdate/configUpdate) is wired by
	// SidecarPool at acquire time. hostToolCall needs the main-process executor,
	// so the pool routes it through this callback (set once at startup). The
	// boolean tells the pool whether the tool was answered inline; only
	// renderer-forwarded calls get request-id → origin tracking (F-UI-ORIGIN).
	sidecarPool.hostToolExecutor = (sidecar, request, win) => {
		const schedulerHost = deps.getSchedulerHost ? deps.getSchedulerHost() : deps.schedulerHost;
		if (schedulerHost?.handleToolCall(sidecar, request, sidecarPool.tabForSidecar(sidecar))) return true;
		const result = executeGuiHostTool(request.toolName, request.arguments);
		if (result !== undefined) {
			// The agent reads `result` as an AgentToolResult and drops a frame without a content array.
			sidecar.sendSideChannel({
				type: "host_tool_result",
				id: request.id,
				result: { content: [{ type: "text", text: result }] },
			});
			return true;
		}
		// Unknown host tools → forward to the owning renderer.
		if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
			win.webContents.send(IPC_EVENTS.HOST_TOOL_CALL, { request });
		}
		return false;
	};

	// Session index changes — skip hidden/minimized windows (renderer refreshes on visibilitychange).
	sessionIndex.onChange = () => {
		broadcastVisible(windowManager, IPC_EVENTS.SESSIONS_CHANGED, undefined);
	};

	// Log lines (batched by LogWatcher)
	memoryWatcher.onChange = change => {
		broadcast(windowManager, IPC_EVENTS.MEMORY_CHANGED, change);
	};

	customThemesWatcher.onChange = themes => {
		broadcast(windowManager, IPC_EVENTS.THEMES_CHANGED, themes);
	};
	ipcMain.handle(IPC_COMMANDS.THEMES_LIST, () => readCustomThemes(customThemesWatcher.dir));
	ipcMain.handle(IPC_COMMANDS.THEMES_OPEN_FOLDER, async (): Promise<IpcOpenPathResult> => {
		const dir = customThemesWatcher.dir;
		try {
			await fsp.mkdir(dir, { recursive: true });
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
		const openError = await shell.openPath(dir);
		return openError ? { ok: false, error: openError } : { ok: true, resolvedPath: dir };
	});
	ipcMain.handle(
		IPC_COMMANDS.THEMES_SAVE,
		async (_event, request: IpcSaveCustomThemeRequest): Promise<IpcSaveCustomThemeResult> => {
			if (!request || typeof request !== "object") return { ok: false, error: "Invalid theme payload" };
			const dir = customThemesWatcher.dir;
			try {
				const fileName = await saveCustomTheme(dir, request);
				return { ok: true, fileName, themes: await readCustomThemes(dir) };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
	);
	ipcMain.handle(
		IPC_COMMANDS.THEMES_DELETE,
		async (_event, request: { fileName: string }): Promise<IpcDeleteCustomThemeResult> => {
			if (typeof request?.fileName !== "string" || !request.fileName) {
				return { ok: false, error: "Invalid theme file name" };
			}
			const dir = customThemesWatcher.dir;
			try {
				await deleteCustomTheme(dir, request.fileName, filePath => shell.trashItem(filePath));
				return { ok: true, themes: await readCustomThemes(dir) };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
	);

	logWatcher.onLines = lines => {
		broadcastVisible(windowManager, IPC_EVENTS.LOG_LINE, { lines, nextSequence: logWatcher.nextSequence });
	};

	// ========================================================================
	// IPC Command Handlers
	// ========================================================================
	ipcMain.on(IPC_COMMANDS.RUNTIME_ERROR_REPORT, (event, report: unknown) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		writeRuntimeLog(report, {
			windowId: win?.webContents.id,
			cwd: win ? windowManager.recordFor(win)?.cwd : undefined,
		});
	});

	ipcMain.handle(IPC_COMMANDS.RUNTIME_LOG_PATH, () => runtimeLogPath());
	// Feedback dialog: last few runtime-error lines for the opt-in diagnostics
	// block. Tail-read so a large log doesn't have to be parsed end to end.
	ipcMain.handle(IPC_COMMANDS.RUNTIME_LOG_TAIL, async (_event, maxLines: unknown) => {
		const limit =
			typeof maxLines === "number" && Number.isFinite(maxLines) && maxLines >= 1
				? Math.min(Math.floor(maxLines), 50)
				: 20;
		try {
			const stat = await fsp.stat(runtimeLogPath());
			const fd = await fsp.open(runtimeLogPath(), "r");
			try {
				const size = Math.min(stat.size, 256 * 1024);
				const { bytesRead, buffer } = await fd.read(Buffer.alloc(size), 0, size, stat.size - size);
				return buffer.subarray(0, bytesRead).toString("utf8").split("\n").filter(Boolean).slice(-limit);
			} finally {
				await fd.close();
			}
		} catch {
			return [];
		}
	});
	ipcMain.handle(IPC_COMMANDS.LOG_SNAPSHOT, async () => {
		if (typeof logWatcher.ensureStarted === "function") {
			await logWatcher.ensureStarted();
		}
		return logWatcher.getSnapshot();
	});

	// RPC command passthrough — always returns a response, never throws.
	// Throwing here causes "Error occurred in handler" console spam AND
	// Tray/dock are app-global OS surfaces; with N parallel windows each pushing
	// its own state, aggregate per-window instead of last-write-wins (which made
	// the indicator flap with push order) or focus-gating (which let it go
	// stale). Status aggregates across windows: any error > streaming > waiting
	// > idle; the displayed blob is the most recently pushed one, with its
	// status replaced by the aggregate.
	ipcMain.on(IPC_EVENTS.TRAY_STATE_PUSH, (event, state: TrayState) => {
		if (!state || typeof state !== "object") return;
		const winId = BrowserWindow.fromWebContents(event.sender)?.webContents.id;
		if (winId === undefined) return;
		trayStates.set(winId, state);
		applyTrayStateAggregate(state);
	});

	// Run-progress (terminal.showProgress): aggregate per-window the same way —
	// any window working → working, else any waiting → waiting, else idle.
	ipcMain.on(IPC_EVENTS.PROGRESS_SET, (event, state: RunProgressState) => {
		if (state !== "working" && state !== "waiting" && state !== "idle") return;
		const winId = BrowserWindow.fromWebContents(event.sender)?.webContents.id;
		if (winId === undefined) return;
		progressStates.set(winId, state);
		applyRunProgressAggregate();
	});

	ipcMain.handle(
		IPC_COMMANDS.WINDOW_IS_FULLSCREEN,
		event => BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false,
	);
	ipcMain.on(IPC_EVENTS.WINDOW_CAPTION_COLORS, (event, colors: CaptionColors) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		const hex = /^#[0-9a-f]{6}$/i;
		if (
			win &&
			!win.isDestroyed() &&
			typeof colors?.color === "string" &&
			typeof colors?.symbolColor === "string" &&
			hex.test(colors.color) &&
			hex.test(colors.symbolColor)
		) {
			windowManager.setCaptionColors(win, colors);
		}
	});
	ipcMain.on(IPC_EVENTS.WINDOW_APP_MENU, (event, anchor: { x: number; y: number }) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (
			!win ||
			win.isDestroyed() ||
			!anchor ||
			typeof anchor !== "object" ||
			!Number.isFinite(anchor.x) ||
			!Number.isFinite(anchor.y)
		) {
			return;
		}
		Menu.getApplicationMenu()?.popup({ window: win, x: Math.round(anchor.x), y: Math.round(anchor.y) });
	});

	const dispatchRpcCommand = async (
		win: BrowserWindow,
		sidecar: SidecarManager | null,
		issuerTabId: string | null,
		payload: IpcRpcCommandPayload,
	) => {
		const client = sidecar?.rpcClient;
		if (!client || !sidecar) {
			return { id: payload.command.id, type: "response", success: false, error: "Sidecar not connected" };
		}
		if (sidecar.status !== "ready") {
			return {
				id: payload.command.id,
				type: "response",
				success: false,
				error: `Sidecar not ready (${sidecar.status})`,
			};
		}
		const { id: _id, ...cmd } = payload.command;
		// F-OWN refuse-or-focus backstop: a switch_session onto a file a
		// DIFFERENT tab owns would double-attach it (the owner itself re-attaches
		// freely). Refuse BEFORE dispatch — the sidecar would attach for real
		// and silently diverge the owner's file. The renderer pre-check routes
		// to the owner; this catches the race.
		let switchClaimPath: string | null = null;
		if (cmd.type === "switch_session") {
			if (typeof cmd.sessionPath !== "string" || !cmd.sessionPath) {
				return {
					id: _id,
					type: "response",
					command: "switch_session",
					success: false,
					error: "Invalid session path",
				};
			}
			const blocker = sidecarPool.foreignSessionOwner(issuerTabId, cmd.sessionPath);
			if (blocker) {
				return {
					id: _id,
					type: "response",
					command: "switch_session",
					success: false,
					error: "Session is already open in another tab",
					code: "session_owned_elsewhere",
					data: { ownerTabId: blocker.tabId, ownerWinId: blocker.winId },
				};
			}
			if (issuerTabId) {
				const claimBlocker = sidecarPool.claimSessionPath(cmd.sessionPath, {
					tabId: issuerTabId,
					winId: win.webContents.id,
				});
				if (claimBlocker) {
					return {
						id: _id,
						type: "response",
						command: "switch_session",
						success: false,
						error: "Session is already open in another tab",
						code: "session_owned_elsewhere",
						data: { ownerTabId: claimBlocker.tabId, ownerWinId: claimBlocker.winId },
					};
				}
				switchClaimPath = cmd.sessionPath;
			}
		}
		try {
			const response = await client.command({ ...cmd, id: _id } as RpcCommand, payload.timeoutMs);
			ensureModelsFileWatcher();
			if (response.success) {
				const cmdType = cmd.type as string;
				if (cmdType === "get_providers" && response.data && typeof response.data === "object") {
					const providers = (response.data as { providers?: unknown }).providers;
					if (Array.isArray(providers)) {
						for (const entry of providers) {
							if (!entry || typeof entry !== "object") continue;
							const rec = entry as { id?: unknown; storeCredentialsAs?: unknown };
							if (
								typeof rec.id === "string" &&
								rec.id.trim() &&
								typeof rec.storeCredentialsAs === "string" &&
								rec.storeCredentialsAs.trim()
							) {
								providerCredentialTargets.set(rec.id.trim(), rec.storeCredentialsAs.trim());
							}
						}
					}
				}
				if (
					cmdType === "login" ||
					cmdType === "set_api_key" ||
					cmdType === "logout" ||
					cmdType === "delete_api_key"
				) {
					syncWatchedAuthDigest();
					if (payload.suppressBroadcast !== true) {
						const rawProvider =
							"providerId" in cmd && typeof (cmd as { providerId?: unknown }).providerId === "string"
								? (cmd as { providerId: string }).providerId.trim()
								: "provider" in cmd && typeof (cmd as { provider?: unknown }).provider === "string"
									? (cmd as { provider: string }).provider.trim()
									: "";
						const isClearingApiKey =
							cmdType === "set_api_key" &&
							"apiKey" in cmd &&
							typeof (cmd as { apiKey?: unknown }).apiKey === "string" &&
							!(cmd as { apiKey: string }).apiKey.trim();
						const isRemoval = cmdType === "logout" || cmdType === "delete_api_key" || isClearingApiKey;
						const removedSet = new Set<string>();
						if (isRemoval) {
							if (rawProvider) removedSet.add(rawProvider);
							const mappedTarget = rawProvider ? providerCredentialTargets.get(rawProvider) : undefined;
							if (mappedTarget) removedSet.add(mappedTarget);
							if (typeof payload.credentialTarget === "string" && payload.credentialTarget.trim()) {
								removedSet.add(payload.credentialTarget.trim());
							}
							if (Array.isArray(payload.removedCredentialProviders)) {
								for (const p of payload.removedCredentialProviders) {
									if (typeof p === "string" && p.trim()) removedSet.add(p.trim());
								}
							}
						}
						notifyModelsConfigChanged({
							reason: "credentials",
							...(removedSet.size > 0 ? { removedCredentialProviders: [...removedSet] } : {}),
						});
					}
				}
			}
			// F-OWN registration points carried by this passthrough: a successful
			// switch_session attaches the issuer to that file; get_state is how
			// the renderer's attach/hydrate reports the file (session_info_update
			// itself carries only the session id, never the path).
			if (issuerTabId && response.success) {
				if (cmd.type === "switch_session") {
					const cancelled = (response.data as { cancelled?: boolean } | undefined)?.cancelled ?? false;
					if (!cancelled) sidecarPool.noteSessionFile(issuerTabId, cmd.sessionPath);
				} else if (cmd.type === "move_session") {
					const data = response.data as { cwd?: unknown; sessionFile?: unknown; sessionId?: unknown } | undefined;
					const fallbackCwd =
						typeof cmd.path === "string" && cmd.path.length > 0
							? path.isAbsolute(cmd.path)
								? cmd.path
								: path.resolve(sidecar.cwd, cmd.path)
							: undefined;
					const nextCwd = typeof data?.cwd === "string" && data.cwd.length > 0 ? data.cwd : fallbackCwd;
					if (
						nextCwd &&
						sidecarPool.adoptSessionCwd(issuerTabId, nextCwd) &&
						!win.isDestroyed() &&
						issuerTabId === sidecarPool.activeTabForWindow(win)
					) {
						windowManager.setRecordCwd(win, nextCwd);
					}
					if (typeof data?.sessionFile === "string" && data.sessionFile.length > 0) {
						sidecarPool.noteSessionFile(
							issuerTabId,
							data.sessionFile,
							typeof data.sessionId === "string" ? data.sessionId : undefined,
						);
					}
				} else if (cmd.type === "get_state") {
					const state = response.data as RpcSessionState | undefined;
					sidecarPool.noteSessionFile(issuerTabId, state?.sessionFile ?? null, state?.sessionId);
					// switch_session re-roots the agent with no main-observable
					// event; get_state (run by every hydrate) carries the live
					// cwd. Adopt it so the tab chip tracks the session, and sync
					// the window record (menu "New Window" reads cwd from it) —
					// the same tail as a project switch, minus the respawn.
					if (
						state?.cwd &&
						sidecarPool.adoptSessionCwd(issuerTabId, state.cwd) &&
						!win.isDestroyed() &&
						issuerTabId === sidecarPool.activeTabForWindow(win)
					) {
						windowManager.setRecordCwd(win, state.cwd);
					}
				}
			}
			return response;
		} catch (err) {
			if (err instanceof RpcPreSendError) {
				return {
					id: _id,
					type: "response",
					success: false,
					code: err.code,
					error: err.message,
				};
			}
			return {
				id: _id,
				type: "response",
				success: false,
				code: "rpc_delivery_unknown",
				error: err instanceof Error ? err.message : String(err),
			};
		} finally {
			if (switchClaimPath && issuerTabId) {
				sidecarPool.releaseSessionClaim(switchClaimPath, issuerTabId);
			}
		}
	};

	ipcMain.handle(IPC_COMMANDS.RPC_COMMAND, async (event, payload: IpcRpcCommandPayload) => {
		if (!payload?.command || typeof payload.command !== "object" || typeof payload.command.type !== "string") {
			return { id: payload?.command?.id, type: "response", success: false, error: "Invalid RPC payload" };
		}
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) return { id: payload.command.id, type: "response", success: false, error: "No window" };
		const issuerTabId = sidecarPool.activeTabForWindow(win);
		const sidecar = sidecarPool.sidecarForWindow(win);
		// When no coding-tab sidecar is ready (e.g. Bot-only session), route stateless voice/skill RPCs
		// through the local bot sidecar so TTS and /skill:* still work (#22).
		if (
			(sidecar?.status !== "ready" || !sidecar.rpcClient) &&
			(payload.command.type === "synthesize_speech" ||
				payload.command.type === "get_skills" ||
				payload.command.type === "get_settings")
		) {
			const localBots = deps.ensureBotsReady ? await deps.ensureBotsReady() : (deps.localBots ?? null);
			if (localBots) {
				try {
					return await localBots.runSidecarCommand(
						payload.command,
						undefined,
						payload.timeoutMs ?? timeoutForCommand(payload.command) ?? 30_000,
					);
				} catch {
					// Fall through to standard error response below.
				}
			}
		}
		return dispatchRpcCommand(win, sidecar, issuerTabId, payload);
	});

	// RPC addressed at a specific tab. Split panes use this for every command;
	// the shared dispatcher preserves the same ownership/cwd bookkeeping as the
	// focused-tab path.
	ipcMain.handle(IPC_COMMANDS.RPC_COMMAND_FOR_TAB, async (event, payload: IpcRpcCommandForTabPayload) => {
		if (
			typeof payload?.tabId !== "string" ||
			!payload.tabId ||
			!payload?.command ||
			typeof payload.command !== "object" ||
			typeof payload.command.type !== "string"
		) {
			return { id: payload?.command?.id, type: "response", success: false, error: "Invalid RPC payload" };
		}
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) return { id: payload.command.id, type: "response", success: false, error: "No window" };
		const sidecar = sidecarPool.sidecarForTab(win, payload.tabId);
		return dispatchRpcCommand(win, sidecar, payload.tabId, payload);
	});

	// Extension UI respond — F-UI-ORIGIN: route to the sidecar that RAISED the
	// request (tracked by request id), not the window's active tab; the user
	// may have switched tabs while the dialog was open. Unknown ids (raised
	// before tracking, or after a restart) fall back to the active sidecar.
	ipcMain.handle(IPC_COMMANDS.EXTENSION_UI_RESPOND, (event, payload: IpcExtensionUiRespondPayload) => {
		const response = payload?.response;
		if (!response || typeof response !== "object") return;
		if (
			typeof response.id === "string" &&
			sidecarPool.routeSideChannel(response.id, response, !("actionId" in response))
		)
			return;
		if ("actionId" in response) return;
		sidecarFor(deps, event)?.sendSideChannel(response);
	});

	// Host tool result — same origin routing as extension UI (verified: the
	// raise path is per-sidecar, but a naive sidecarFor response route would
	// misroute to the active tab after a switch).
	ipcMain.handle(IPC_COMMANDS.HOST_TOOL_RESULT, (event, payload: IpcHostToolResultPayload) => {
		const result = payload?.result;
		if (!result || typeof result !== "object") return;
		if (typeof result.id === "string" && sidecarPool.routeSideChannel(result.id, result, true)) return;
		sidecarFor(deps, event)?.sendSideChannel(result);
	});

	// Host tool update — origin routing without unregistering: the result
	// frame follows and still needs the route.
	ipcMain.handle(IPC_COMMANDS.HOST_TOOL_UPDATE, (event, payload: IpcHostToolUpdatePayload) => {
		const update = payload?.update;
		if (!update || typeof update !== "object") return;
		if (typeof update.id === "string" && sidecarPool.routeSideChannel(update.id, update, false)) return;
		sidecarFor(deps, event)?.sendSideChannel(update);
	});

	// Host URI result — same origin routing as extension UI.
	ipcMain.handle(IPC_COMMANDS.HOST_URI_RESULT, (event, payload: IpcHostUriResultPayload) => {
		const result = payload?.result;
		if (!result || typeof result !== "object") return;
		if (typeof result.id === "string" && sidecarPool.routeSideChannel(result.id, result, true)) return;
		sidecarFor(deps, event)?.sendSideChannel(result);
	});

	// Sessions
	ipcMain.handle(IPC_COMMANDS.SESSIONS_LIST, async (event, payload: IpcSessionsListPayload) => {
		const scope = payload?.scope === "local" ? "local" : "global";
		const [sessions, schedulerHost] = await Promise.all([
			sessionIndex.list(scope, cwdFor(deps, event) ?? undefined),
			deps.ensureSchedulerReady ? deps.ensureSchedulerReady() : Promise.resolve(deps.schedulerHost),
		]);
		// Scheduled runs write ordinary session files; they open from the Tasks window instead.
		const runSessions = schedulerHost?.runSessionPaths();
		return runSessions?.size ? sessions.filter(session => !runSessions.has(session.path)) : sessions;
	});

	ipcMain.handle(IPC_COMMANDS.SESSIONS_DELETE, async (_event, payload: IpcSessionsDeletePayload) => {
		if (typeof payload?.sessionPath !== "string" || !payload.sessionPath.endsWith(".jsonl")) {
			throw new Error("Invalid session path");
		}
		const owner = sidecarPool.sessionOwner(payload.sessionPath);
		if (owner && sidecarPool.sessionOwnerIsLive(payload.sessionPath)) {
			const response = await sidecarPool.commandForIdleSession(payload.sessionPath, { type: "drop_session" });
			if (!response) throw new Error("Session is currently running");
			if (!response.success) throw new Error(response.error);
			const cancelled = (response.data as { cancelled?: boolean } | undefined)?.cancelled ?? false;
			if (cancelled) throw new Error("Session deletion was cancelled");
			// Clear the tab's session ownership claim immediately (even if entry.sessionId was not yet hydrated).
			sidecarPool.noteSessionFile(owner.tabId, null);
			return;
		}
		// Either no tab claims the file, or the claiming tab has no process (a
		// restored tab that was never shown). Nothing is loaded anywhere, so the
		// file IS the session — drop the tab's claim first so it cannot wake into
		// a path that no longer exists.
		if (owner) sidecarPool.noteSessionFile(owner.tabId, null);
		return sessionIndex.deleteSession(payload.sessionPath);
	});

	ipcMain.handle(IPC_COMMANDS.SESSIONS_RENAME, async (event, payload: IpcSessionsRenamePayload) => {
		if (typeof payload?.sessionPath !== "string" || !payload.sessionPath.endsWith(".jsonl")) {
			throw new Error("Invalid session path");
		}
		const name = typeof payload.name === "string" ? payload.name.trim() : "";
		if (!name) throw new Error("Session name cannot be empty");
		const command: RpcCommand = { type: "set_session_name", name, sessionPath: payload.sessionPath };
		// An owner with no process has no in-memory title to keep in step, so the
		// rename is the same file edit it is for an unowned session.
		const liveOwner =
			sidecarPool.sessionOwner(payload.sessionPath) && sidecarPool.sessionOwnerIsLive(payload.sessionPath);
		let response = liveOwner ? await sidecarPool.commandForIdleSession(payload.sessionPath, command) : null;
		if (!liveOwner) {
			const caller = sidecarFor(deps, event);
			const readySidecar =
				caller?.status === "ready" && caller.rpcClient ? caller : (sidecarPool.anyReadySidecar?.() ?? null);
			if (readySidecar?.rpcClient) {
				response = await readySidecar.rpcClient.command(command);
			} else {
				// UX-B02: When no live sidecar is ready anywhere (e.g. active tab's workspace
				// directory was deleted), safely append Core's canonical `title_change` entry
				// directly on disk so renaming unrelated past sessions never fails.
				await appendOfflineSessionRename(sessionIndex.sessionsDir, payload.sessionPath, name);
				sessionIndex.onChange?.();
				return;
			}
		}
		if (!response) throw new Error(liveOwner ? "Session is currently running" : "Sidecar not connected");
		if (!response.success) throw new Error(response.error);
	});

	ipcMain.handle(IPC_COMMANDS.SESSIONS_READ_OFFLINE, async (_event, payload: { sessionPath?: string }) => {
		return readOfflineSessionFile(sessionIndex.sessionsDir, payload?.sessionPath ?? "");
	});

	// Open a session (or a fresh project window) in a NEW parallel window with
	// its own sidecar. The calling window's sidecar is left running untouched —
	// this is the explicit parallel action. Returns false when the window
	// could not be created.
	// F-OWN: when the session is already attached to a tab, focus the owner
	// window (win.show()+win.focus() — the codebase's focus pattern, see
	// deep-link.ts/tray.ts) instead of spawning a second sidecar for the same
	// file; resolves true because the session ends up foregrounded either way.
	ipcMain.handle(IPC_COMMANDS.SESSION_OPEN_NEW_WINDOW, async (event, payload: IpcSessionOpenNewWindowPayload) => {
		const sessionPath = typeof payload?.sessionPath === "string" ? payload.sessionPath : undefined;
		const messageId =
			typeof payload?.messageId === "string" && payload.messageId.trim() ? payload.messageId.trim() : undefined;
		let claimId: string | null = null;
		try {
			if (sessionPath) {
				const owner = deps.sidecarPool.sessionOwner(sessionPath);
				if (
					owner &&
					deps.windowManager.focusWindowById(
						owner.winId,
						owner.tabId,
						payload?.folderId,
						messageId ? { sessionPath, messageId } : undefined,
					)
				) {
					return true;
				}
				const pendingId = `win-claim:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
				const blocker = deps.sidecarPool.claimSessionPath(sessionPath, {
					tabId: pendingId,
					winId: event.sender.id,
				});
				if (blocker) {
					if (
						deps.windowManager.focusWindowById(
							blocker.winId,
							blocker.tabId,
							payload?.folderId,
							messageId ? { sessionPath, messageId } : undefined,
						)
					) {
						return true;
					}
					return false;
				}
				claimId = pendingId;
			}
			const callerCwd = cwdFor(deps, event) ?? deps.initialCwd();
			const cwd = typeof payload?.cwd === "string" && payload.cwd.length > 0 ? payload.cwd : callerCwd;
			// The new window's sidecar must spawn with the target file's kind, or the
			// boot-time switch_session hits the agent-side kind guard and the pool
			// entry would lie about its kind (I1).
			const kind = sessionPath ? await sessionIndex.kindFor(sessionPath) : undefined;
			if (claimId && sessionPath) {
				deps.sidecarPool.releaseSessionClaim(sessionPath, claimId);
				claimId = null;
			}
			return deps.spawnWindow(cwd, sessionPath, kind) !== null;
		} finally {
			if (claimId && sessionPath) {
				deps.sidecarPool.releaseSessionClaim(sessionPath, claimId);
			}
		}
	});

	// The renderer uses the one-shot launch target to reveal its folder on boot.
	ipcMain.handle(IPC_COMMANDS.SESSION_CONSUME_PENDING, event => {
		const win = BrowserWindow.fromWebContents(event.sender);
		return win ? (deps.windowManager.consumePendingSession(win) ?? null) : null;
	});

	ipcMain.handle(IPC_COMMANDS.DEEP_LINK_CONSUME, event => {
		const win = BrowserWindow.fromWebContents(event.sender);
		return win ? deps.windowManager.consumeDeepLinks(win) : [];
	});

	// ========================================================================
	// Session tabs — in-window parallel sessions. Each tab owns a pooled
	// sidecar bound to the CALLING window (no new BrowserWindow); the pool
	// moves full event forwarding to the window's active tab. Routing derives
	// from event.sender, so a renderer can only touch its own window's tabs.
	// ========================================================================

	// Spawn a background tab. Null when the sidecar could not be created; the renderer decides
	// whether to activate it (SET_ACTIVE_TAB) — spawn itself never switches.
	// F-OWN: a sessionPath already attached to a tab returns
	// { tabId: null, ownerTabId, ownerWinId, refusal: "owned" } — the renderer
	// switches to (or focuses) the owner instead of double-attaching the file.
	// F-KIND: an explicit payload kind that disagrees with the file's stamped
	// kind returns { tabId: null, refusal: "kind-mismatch" } (I3); an omitted
	// payload kind defers to the file. Decision logic lives in tab-spawn.ts so
	// both refusal contracts are unit-testable without an Electron runtime.
	ipcMain.handle(IPC_COMMANDS.SPAWN_TAB, (event, payload: IpcSpawnTabPayload) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) return null;
		return spawnTabForWindow(
			{
				sidecarPool: deps.sidecarPool,
				sessionIndex,
				fallbackCwd: () => cwdFor(deps, event) ?? deps.initialCwd(),
				defaultWorkspace: ensureDefaultWorkspace,
			},
			win,
			payload,
		);
	});

	// Release a tab's sidecar. The window falls back to its initial no-tab
	// state when its last tab closes (welcome screen; handlers tolerate null).
	ipcMain.handle(IPC_COMMANDS.CLOSE_TAB, (event, payload: IpcCloseTabPayload) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win || typeof payload?.tabId !== "string") return false;
		if (!deps.sidecarPool.sidecarForTab(win, payload.tabId)) return false;
		return deps.sidecarPool.releaseTab(payload.tabId);
	});

	// Move full event forwarding to the window's active tab (listeners move,
	// never duplicate). The renderer calls this before hydrateSession().
	ipcMain.handle(IPC_COMMANDS.SET_ACTIVE_TAB, (event, payload: IpcSetActiveTabPayload) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win || typeof payload?.tabId !== "string") return false;
		return deps.sidecarPool.setActiveTab(win, payload.tabId);
	});

	ipcMain.handle(IPC_COMMANDS.SET_TAB_VIEW, (event, payload: IpcSetTabViewPayload) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win || typeof payload?.focusedTabId !== "string" || !Array.isArray(payload.visibleTabIds)) return false;
		const groups = Array.isArray(payload.groups) ? payload.groups : undefined;
		return deps.sidecarPool.setTabView(win, payload.focusedTabId, payload.visibleTabIds, groups, payload.folderId);
	});

	ipcMain.handle(IPC_COMMANDS.SET_TAB_ORDER, (event, payload: IpcSetTabOrderPayload) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win || !Array.isArray(payload?.tabIds)) return false;
		return deps.sidecarPool.setTabOrder(win, payload.tabIds);
	});

	// Built-in browser. Every call names its tab, and the tab must belong to
	// the calling window.
	const browserTabWindow = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, tabId: unknown) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win || typeof tabId !== "string" || !deps.sidecarPool.sidecarForTab(win, tabId)) return null;
		return win;
	};
	ipcMain.handle(IPC_COMMANDS.BROWSER_GET_STATE, (event, payload: { tabId: string }) => {
		return browserTabWindow(event, payload?.tabId) ? deps.browserHost.state(payload.tabId) : null;
	});
	ipcMain.handle(IPC_COMMANDS.BROWSER_OPEN, (event, payload: { tabId: string; url: string }) => {
		const win = browserTabWindow(event, payload?.tabId);
		if (!win || typeof payload.url !== "string") return null;
		return deps.browserHost.open(payload.tabId, win, payload.url);
	});
	ipcMain.handle(IPC_COMMANDS.BROWSER_ACTION, (event, payload: IpcBrowserActionPayload) => {
		if (!browserTabWindow(event, payload?.tabId) || typeof payload.pageId !== "number") return null;
		if (!BROWSER_ACTIONS.has(payload.action)) return null;
		if (payload.action === "navigate" && typeof payload.url !== "string") return null;
		if (payload.action === "find" && typeof payload.text !== "string") return null;
		return deps.browserHost.action(payload.tabId, payload.pageId, payload);
	});
	ipcMain.on(IPC_COMMANDS.BROWSER_SET_VIEWPORT, (event, payload: IpcBrowserViewportPayload) => {
		const win = browserTabWindow(event, payload?.tabId);
		if (!win) return;
		const bounds = payload.bounds;
		const valid =
			bounds !== null &&
			typeof bounds === "object" &&
			[bounds.x, bounds.y, bounds.width, bounds.height].every(value => Number.isFinite(value));
		deps.browserHost.setViewport(payload.tabId, win, valid ? bounds : null);
	});
	ipcMain.handle(IPC_COMMANDS.BROWSER_CAPTURE, (event, payload: { tabId: string }) => {
		return browserTabWindow(event, payload?.tabId) ? deps.browserHost.capture(payload.tabId) : null;
	});
	ipcMain.on(IPC_COMMANDS.BROWSER_SET_SHORTCUTS, (_event, payload: { chords: unknown }) => {
		const chords = Array.isArray(payload?.chords) ? payload.chords : [];
		deps.browserHost.setAppShortcuts(chords.filter((chord): chord is string => typeof chord === "string"));
	});

	// Boot reconciliation: the window's tabs in acquisition order (the initial
	// sidecar is tab 0 — main minted its tabId at acquire).
	ipcMain.handle(IPC_COMMANDS.GET_TABS, event => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (win) markMainWindowReadyForQuickPrompt(win);
		return win ? deps.sidecarPool.tabsForWindow(win) : [];
	});

	// F-OWN: which tab/window owns a session file, if any. The renderer
	// belt-guards (open tab / open-in-new-window rows) consult this before
	// attempting an attach.
	ipcMain.handle(IPC_COMMANDS.GET_SESSION_OWNER, (_event, payload: IpcGetSessionOwnerPayload) => {
		return typeof payload?.sessionPath === "string" ? deps.sidecarPool.sessionOwner(payload.sessionPath) : null;
	});

	// Full-content search over session files (raw JSONL grep in main, scoped to
	// the same candidate set the list view would show), enriched with one-line
	// snippets from the conversation index or matching JSONL entry.
	ipcMain.handle(
		IPC_COMMANDS.SESSIONS_SEARCH,
		async (event, payload: IpcSessionsSearchPayload): Promise<SessionContentMatch[]> => {
			const senderId = event.sender.id;
			sessionSearches.get(senderId)?.abort();
			const scope = payload?.scope === "local" ? "local" : "global";
			const query = typeof payload?.query === "string" ? payload.query : "";
			if (!query.trim()) return [];
			const search = new AbortController();
			const cancel = () => search.abort();
			sessionSearches.set(senderId, search);
			event.sender.once("destroyed", cancel);
			try {
				const [allCandidates, schedulerHost] = await Promise.all([
					sessionIndex.list(scope, cwdFor(deps, event) ?? undefined),
					deps.ensureSchedulerReady ? deps.ensureSchedulerReady() : Promise.resolve(deps.schedulerHost),
				]);
				if (search.signal.aborted) return [];
				const runSessions = schedulerHost?.runSessionPaths();
				const candidates = runSessions?.size
					? allCandidates.filter(session => !runSessions.has(session.path))
					: allCandidates;
				const matchedPaths = await sessionIndex.searchContent(
					query,
					candidates.map(info => info.path),
					search.signal,
				);
				if (search.signal.aborted || matchedPaths.length === 0) return [];
				let snippets = new Map<string, string>();
				const convIndex = deps.getConversationIndex ? deps.getConversationIndex() : deps.conversationIndex;
				if (convIndex) {
					try {
						snippets =
							typeof convIndex.snippetsForPathsAsync === "function"
								? await convIndex.snippetsForPathsAsync(query, matchedPaths)
								: convIndex.snippetsForPaths(query, matchedPaths);
					} catch {
						// Best-effort enrichment: keep matched paths even if SQLite lookup fails.
					}
				}
				if (search.signal.aborted) return [];
				// Bounded fallback extraction (4 concurrent files, max 15) to avoid memory spikes.
				const missing = matchedPaths.filter(filePath => !snippets.has(filePath)).slice(0, 15);
				const fallbackBatch = 4;
				for (let i = 0; i < missing.length; i += fallbackBatch) {
					if (search.signal.aborted) return [];
					const chunk = missing.slice(i, i + fallbackBatch);
					const extracted = await Promise.all(
						chunk.map(
							async filePath => [filePath, await sessionIndex.extractContentSnippet(filePath, query)] as const,
						),
					);
					for (const [filePath, snippet] of extracted) {
						if (snippet) snippets.set(filePath, snippet);
					}
				}
				if (search.signal.aborted) return [];
				return matchedPaths.map(filePath => {
					const snippet = snippets.get(filePath);
					return snippet ? { path: filePath, snippet } : { path: filePath };
				});
			} finally {
				if (!event.sender.isDestroyed()) event.sender.removeListener("destroyed", cancel);
				if (sessionSearches.get(senderId) === search) sessionSearches.delete(senderId);
			}
		},
	);

	ipcMain.handle(
		IPC_COMMANDS.CONVERSATIONS_SEARCH,
		async (_event, payload: IpcConversationSearchPayload): Promise<ConversationSearchResponse> => {
			const index = deps.ensureConversationIndex ? await deps.ensureConversationIndex() : deps.conversationIndex;
			if (!index) return { results: [], indexed: 0, indexing: null, unavailable: true };
			const rawQuery = typeof payload?.query === "string" ? payload.query : "";
			const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : null;
			const caseSensitive = payload?.caseSensitive === true;
			const regex = payload?.regex === true;
			const sort = payload?.sort === "oldest" ? "oldest" : "newest";
			// Preserve full regex up to MAX_REGEX_LENGTH + 1 so ConversationIndex can
			// report an explicit length error instead of silently slicing a pattern in half.
			const query = regex ? rawQuery.slice(0, 501) : rawQuery.slice(0, 200);
			return index.searchFresh(query, { cwd, caseSensitive, regex, sort });
		},
	);

	// Stats
	ipcMain.handle(IPC_COMMANDS.STATS_FETCH, async (_event, payload: IpcStatsFetchPayload) => {
		if (typeof payload?.path !== "string") {
			throw new Error("Invalid stats path");
		}
		if (!statsClient.port) {
			// Nothing is listening: ask for it and let the caller keep waiting — but
			// only while a revive is actually possible, so a permanently dead stats
			// server ends in an error instead of an endless "loading".
			const revive = deps.statsRestart();
			return {
				error:
					revive === "exhausted"
						? "The bundled stats server is not running."
						: "The bundled stats server is not ready. Please retry shortly.",
				unavailable: revive !== "exhausted",
			};
		}
		deps.statsTouch?.();
		try {
			return await statsClient.fetch(payload.path, payload.params);
		} catch (err) {
			// If the stats server stopped mid-request (e.g. idle timeout raced with the
			// request), revive it on demand so the caller retries cleanly.
			if (!statsClient.port) {
				const revive = deps.statsRestart();
				return {
					error:
						revive === "exhausted"
							? "The bundled stats server is not running."
							: "The bundled stats server is not ready. Please retry shortly.",
					unavailable: revive !== "exhausted",
				};
			}
			// A request that reached the server and failed is a failure, not a
			// booting server: the dashboard must show it, not retry for a budget.
			const msg = err instanceof Error ? err.message : String(err);
			return { error: msg, unavailable: false };
		}
	});

	// The dashboard's base URL (/trace deep-links into its hash routes).
	ipcMain.handle(IPC_COMMANDS.STATS_URL, (): IpcStatsUrlResult => {
		if (!statsClient.port) {
			const revive = deps.statsRestart();
			return { url: null, unavailable: revive !== "exhausted" };
		}
		deps.statsTouch?.();
		return { url: `http://127.0.0.1:${statsClient.port}` };
	});

	ipcMain.handle(
		IPC_COMMANDS.BENCH_RUN,
		async (event, options: IpcBenchmarkRunOptions): Promise<IpcBenchmarkRunResult> => {
			const binaryPath = deps.benchmarkBinaryPath;
			const cwd = cwdFor(deps, event);
			if (!binaryPath) return { success: false, error: "Bundled omp is unavailable" };
			if (!cwd) return { success: false, error: "No active workspace" };
			const sender = event.sender;
			const senderId = sender.id;
			if (benchmarkRunners.has(senderId)) {
				return { success: false, error: "A benchmark is already running" };
			}
			const runner = new BenchmarkRunner();
			benchmarkRunners.set(senderId, runner);
			const onDestroyed = () => {
				runner.abort();
				if (benchmarkRunners.get(senderId) === runner && !runner.running) {
					benchmarkRunners.delete(senderId);
				}
			};
			sender.once("destroyed", onDestroyed);
			try {
				const env = await deps.benchmarkEnv();
				if (sender.isDestroyed()) {
					return { success: false, error: "Window closed" };
				}
				return await runner.run(binaryPath, cwd, options, env);
			} catch (err) {
				return { success: false, error: err instanceof Error ? err.message : String(err) };
			} finally {
				if (!sender.isDestroyed()) sender.removeListener("destroyed", onDestroyed);
				if (benchmarkRunners.get(senderId) === runner && !runner.running) {
					benchmarkRunners.delete(senderId);
				}
			}
		},
	);
	ipcMain.handle(IPC_COMMANDS.BENCH_ABORT, event => benchmarkRunners.get(event.sender.id)?.abort() ?? false);

	ipcMain.on(IPC_COMMANDS.APP_FILE_DRAFTS, (event, dirty: unknown) => {
		const owner = BrowserWindow.fromWebContents(event.sender);
		if (owner && event.senderFrame === event.sender.mainFrame && typeof dirty === "boolean")
			setWindowFileDrafts(owner.webContents.id, dirty);
		event.returnValue = null;
	});

	// Renderer-initiated quit (the `quit` command). Straight to `app.quit()` so
	// `before-quit` runs the active-sessions / running-tasks / unsaved-drafts guard,
	// never `window.close()` (which only closes the focused window).
	ipcMain.on(IPC_COMMANDS.APP_QUIT, () => {
		app.quit();
	});

	// System
	ipcMain.handle(IPC_COMMANDS.SYSTEM_INFO, () => ({
		appVersion: appVersion(),
		platform: process.platform,
		arch: process.arch,
		osRelease: os.release(),
		electron: process.versions.electron ?? "?",
		chrome: process.versions.chrome ?? "?",
		node: process.versions.node ?? "?",
	}));
	ipcMain.handle(IPC_COMMANDS.SYSTEM_GPU_STATUS, () => getGpuFallbackStatus());
	ipcMain.handle(IPC_COMMANDS.SYSTEM_GPU_REENABLE, async () => {
		const restarted = await requestQuitWithTrigger(() => {
			clearGpuFallbackMarker();
			markGpuShutdownInProgress();
			app.relaunch({ args: filterGpuRelaunchArgs(relaunchArguments(), "disable-gpu") });
			app.quit();
		});
		return { restarted };
	});
	ipcMain.handle(IPC_COMMANDS.SYSTEM_OPEN_EXTERNAL, async (_event, url: string) => {
		const safeUrl = parseSafeExternalHttpUrl(url);
		if (safeUrl) {
			await shell.openExternal(safeUrl);
		}
	});
	ipcMain.handle(IPC_COMMANDS.SYSTEM_FETCH_REMOTE_IMAGE, (_event, url: unknown) => fetchRemoteImage(url));

	// Tool-card path links — open a file in the system editor. "~" expands,
	// relative paths resolve inside the calling window's workspace (escapes
	// refused), absolute paths pass through: the agent can legitimately touch
	// files outside the workspace. When no editor association exists, reveal
	// the file in the file manager instead of failing.
	ipcMain.handle(IPC_COMMANDS.SYSTEM_OPEN_PATH, async (event, target: string): Promise<IpcOpenPathResult> => {
		if (typeof target !== "string" || !target.trim()) return { ok: false, error: "Empty path" };
		const absolute = toAbsolutePath(target, cwdFor(deps, event));
		if ("error" in absolute) return { ok: false, error: absolute.error };
		const resolved = absolute.path;
		// A stale tool card can reference a file that no longer exists (or never
		// did outside the workspace). Both openPath and showItemInFolder fail
		// silently on missing paths, so detect it here and let the link toast.
		try {
			await fsp.access(resolved);
		} catch {
			return { ok: false, error: "File not found" };
		}
		const openError = await shell.openPath(resolved);
		if (!openError) return { ok: true, resolvedPath: resolved };
		shell.showItemInFolder(resolved);
		return { ok: true, resolvedPath: resolved };
	});

	// Paths in replies and tool output become links only once they name
	// something on disk, so prose like "and/or" never links to nothing.
	ipcMain.handle(
		IPC_COMMANDS.SYSTEM_RESOLVE_PATHS,
		async (event, payload: { paths?: unknown; tabId?: string }): Promise<Array<IpcResolvedPath | null>> => {
			const paths = Array.isArray(payload?.paths) ? payload.paths.slice(0, 500) : [];
			const cwd = cwdFor(deps, event, payload?.tabId);
			return Promise.all(
				paths.map(target =>
					typeof target === "string" && isSessionOutputPath(target)
						? resolveSessionOutputPath(target, sessionFileFor(deps, event, payload?.tabId))
						: resolveExistingPath(target, cwd),
				),
			);
		},
	);

	ipcMain.handle(IPC_COMMANDS.SYSTEM_REVEAL_PATH, async (event, target: string): Promise<IpcOpenPathResult> => {
		const resolved = await resolveExistingPath(target, cwdFor(deps, event));
		if (!resolved) return { ok: false, error: "File not found" };
		shell.showItemInFolder(resolved.absolutePath);
		return { ok: true, resolvedPath: resolved.absolutePath };
	});

	ipcMain.handle(
		IPC_COMMANDS.SYSTEM_SAVE_DIALOG,
		async (event, defaultPath?: string, filters?: { name: string; extensions: string[] }[]) => {
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!win || win.isDestroyed()) return null;
			const result = await dialog.showSaveDialog(win, {
				defaultPath: typeof defaultPath === "string" && defaultPath ? defaultPath : "session.html",
				filters: Array.isArray(filters) ? filters : [{ name: "HTML", extensions: ["html"] }],
			});
			if (result.canceled || !result.filePath) return null;
			if (!event.sender.isDestroyed()) {
				recordApprovedSavePath(event.sender, result.filePath);
			}
			return result.filePath;
		},
	);

	ipcMain.handle(
		IPC_COMMANDS.SYSTEM_SAVE_TEXT_FILE,
		async (
			event,
			options: { defaultPath: string; filters?: { name: string; extensions: string[] }[]; content: string },
		) => {
			if (!options || typeof options !== "object" || typeof options.content !== "string") {
				return { saved: false, error: "Invalid file save payload" };
			}
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!win) return { saved: false, error: "No active window" };
			const result = await dialog.showSaveDialog(win, {
				defaultPath: typeof options.defaultPath === "string" ? options.defaultPath : "export.txt",
				filters: Array.isArray(options.filters) ? options.filters : undefined,
			});
			if (result.canceled || !result.filePath) return { saved: false };
			try {
				await fsp.writeFile(result.filePath, options.content, "utf-8");
				return { saved: true, path: result.filePath };
			} catch (cause) {
				return { saved: false, error: cause instanceof Error ? cause.message : String(cause) };
			}
		},
	);

	const PDF_EXPORT_PARTITION = "omp-pdf-export";
	const PDF_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`;
	const activePdfExportPaths = new Set<string>();
	let pdfPartitionInitialized = false;
	const normalizePdfPath = (filePath: string): string => {
		const resolved = path.resolve(filePath);
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const isAllowedPdfUrl = (url: string): boolean => {
		if (!url.startsWith("file://")) return false;
		try {
			return activePdfExportPaths.has(normalizePdfPath(fileURLToPath(url)));
		} catch {
			return false;
		}
	};
	const injectPdfCsp = (html: string): string => {
		const tokenRe = /<!--[\s\S]*?-->|<head(?=\s|\/?>)[^>]*>/gi;
		let match = tokenRe.exec(html);
		while (match !== null) {
			if (!match[0].startsWith("<!--")) {
				const insertAt = match.index + match[0].length;
				return `${html.slice(0, insertAt)}\n${PDF_CSP_META}${html.slice(insertAt)}`;
			}
			match = tokenRe.exec(html);
		}
		return `<!DOCTYPE html><html><head><meta charset="utf-8" />${PDF_CSP_META}</head><body>${html}</body></html>`;
	};

	ipcMain.handle(IPC_COMMANDS.SYSTEM_EXPORT_PDF, async (event, options: { defaultPath: string; html: string }) => {
		if (!options || typeof options !== "object" || typeof options.html !== "string") {
			return { saved: false, error: "Invalid PDF export payload" };
		}
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) return { saved: false, error: "No active window" };
		const result = await dialog.showSaveDialog(win, {
			defaultPath:
				typeof options.defaultPath === "string" && options.defaultPath ? options.defaultPath : "session.pdf",
			filters: [{ name: "PDF", extensions: ["pdf"] }],
		});
		if (result.canceled || !result.filePath) return { saved: false };

		let tmpDir: string | null = null;
		let registeredKey: string | null = null;
		let pdfWin: BrowserWindow | null = null;
		try {
			const hardenedHtml = injectPdfCsp(options.html);
			tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-pdf-"));
			const tmpHtml = path.join(tmpDir, "export.html");
			await fsp.writeFile(tmpHtml, hardenedHtml, "utf-8");
			const realHtml = await fsp.realpath(tmpHtml).catch(() => tmpHtml);
			registeredKey = normalizePdfPath(realHtml);
			activePdfExportPaths.add(registeredKey);
			const rawKey = normalizePdfPath(tmpHtml);
			if (rawKey !== registeredKey) activePdfExportPaths.add(rawKey);

			if (!pdfPartitionInitialized) {
				const pdfSession = electronSession.fromPartition(PDF_EXPORT_PARTITION, { cache: false });
				pdfSession.webRequest.onBeforeRequest((details, callback) => {
					callback({ cancel: !isAllowedPdfUrl(details.url) });
				});
				pdfPartitionInitialized = true;
			}

			pdfWin = new BrowserWindow({
				show: false,
				focusable: false,
				skipTaskbar: true,
				width: 960,
				height: 1200,
				webPreferences: {
					partition: PDF_EXPORT_PARTITION,
					javascript: false,
					sandbox: true,
					contextIsolation: true,
					nodeIntegration: false,
				},
			});
			pdfWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
			pdfWin.webContents.on("will-navigate", navEvent => {
				if (!isAllowedPdfUrl(navEvent.url)) navEvent.preventDefault();
			});

			await pdfWin.loadFile(realHtml);
			const pdfBuffer = await pdfWin.webContents.printToPDF({
				printBackground: true,
				margins: { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 },
			});
			await fsp.writeFile(result.filePath, pdfBuffer);
			return { saved: true, path: result.filePath };
		} catch (cause) {
			return { saved: false, error: cause instanceof Error ? cause.message : String(cause) };
		} finally {
			if (registeredKey) activePdfExportPaths.delete(registeredKey);
			if (tmpDir) activePdfExportPaths.delete(normalizePdfPath(path.join(tmpDir, "export.html")));
			if (pdfWin && !pdfWin.isDestroyed()) pdfWin.destroy();
			if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	});

	ipcMain.handle(
		IPC_COMMANDS.SYSTEM_OPEN_DIALOG,
		async (
			event,
			filters?: { name: string; extensions: string[] }[],
			options?: { directory?: boolean; single?: boolean },
		) => {
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!win || win.isDestroyed()) return null;
			const properties: Electron.OpenDialogOptions["properties"] = options?.directory
				? ["openDirectory", "createDirectory"]
				: options?.single
					? ["openFile"]
					: ["openFile", "multiSelections"];
			const result = await dialog.showOpenDialog(win, {
				properties,
				filters: Array.isArray(filters) ? filters : [],
			});
			return result.canceled ? null : result.filePaths;
		},
	);

	ipcMain.handle(IPC_COMMANDS.SYSTEM_LIST_TERMINAL_SHELLS, (): TerminalShellOption[] => {
		return detectAvailableTerminalShells();
	});

	ipcMain.handle(IPC_COMMANDS.SYSTEM_CLIPBOARD_READ, () => {
		return clipboard.readText();
	});

	// /record output: only write to a path explicitly chosen by the user in this
	// window's own save dialog, preventing arbitrary file overwrites via IPC.
	ipcMain.handle(
		IPC_COMMANDS.RECORDER_SAVE,
		async (event, payload: { path?: string; data?: ArrayBuffer | ArrayBufferView }) => {
			if (typeof payload?.path !== "string" || payload.path.length === 0) return { ok: false, error: "No path" };
			const resolved = path.resolve(payload.path);
			const granted = approvedSavePaths.get(event.sender.id);
			if (!granted?.has(resolved)) {
				return { ok: false, error: "Save path was not approved by save dialog" };
			}
			let bytes: Buffer;
			if (payload.data instanceof ArrayBuffer) {
				bytes = Buffer.from(payload.data);
			} else if (ArrayBuffer.isView(payload.data)) {
				bytes = Buffer.from(payload.data.buffer, payload.data.byteOffset, payload.data.byteLength);
			} else {
				return { ok: false, error: "No recording data" };
			}
			granted.delete(resolved);
			try {
				await fsp.writeFile(resolved, bytes);
				return { ok: true };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		},
	);

	const recentNotifyKeys = new Map<string, number>();
	ipcMain.handle(IPC_COMMANDS.SYSTEM_NOTIFY, (event, payload: IpcNotifyPayload) => {
		if (typeof payload?.title === "string" && Notification.isSupported()) {
			// Dedupe within a window by default; when payload.dedupeKey is provided
			// (e.g. shared Bot events broadcast to every window), dedupe across windows.
			const senderWin = BrowserWindow.fromWebContents(event.sender);
			const winId = senderWin?.webContents.id ?? 0;
			const key =
				typeof payload.dedupeKey === "string" && payload.dedupeKey.trim()
					? `global:${payload.dedupeKey.trim()}`
					: `${winId}${payload.title}${payload.body ?? ""}`;
			const now = Date.now();
			const lastSeen = recentNotifyKeys.get(key);
			if (lastSeen !== undefined && now - lastSeen < 3000) return;
			if (key === lastNotifyKey && now - lastNotifyAt < 1500) return;
			recentNotifyKeys.set(key, now);
			if (recentNotifyKeys.size > 64) {
				for (const [entryKey, ts] of recentNotifyKeys) {
					if (now - ts >= 5000) recentNotifyKeys.delete(entryKey);
				}
			}
			lastNotifyKey = key;
			lastNotifyAt = now;
			const notification = new Notification({
				title: payload.title,
				body: typeof payload.body === "string" ? payload.body : "",
			});
			notification.on("click", () => {
				const rawRoute = payload.route;
				let targetRoute: BotOpenTarget | null = null;
				if (
					rawRoute &&
					(rawRoute.kind === "bot" || rawRoute.kind === "group") &&
					typeof rawRoute.id === "string" &&
					rawRoute.id.trim()
				) {
					const drawer =
						rawRoute.drawer === "inbox" || rawRoute.drawer === "briefings" || rawRoute.drawer === "brain"
							? rawRoute.drawer
							: undefined;
					const hostMode =
						rawRoute.hostMode === "local" ||
						rawRoute.hostMode === "local-docker" ||
						rawRoute.hostMode === "remote"
							? rawRoute.hostMode
							: undefined;
					const hostId =
						rawRoute.hostId === null
							? null
							: typeof rawRoute.hostId === "string" && rawRoute.hostId.trim()
								? rawRoute.hostId.trim()
								: undefined;
					targetRoute = {
						kind: rawRoute.kind,
						id: rawRoute.id.trim(),
						...(drawer ? { drawer } : {}),
						...(hostMode ? { hostMode } : {}),
						...(hostId !== undefined ? { hostId } : {}),
					};
				}

				let targetWin =
					(senderWin &&
					!senderWin.isDestroyed() &&
					!isQuickLauncherWindow(senderWin) &&
					!isScreenAskWindow(senderWin)
						? senderWin
						: null) ??
					windowManager.getTargetWindow() ??
					BrowserWindow.getAllWindows().find(
						win =>
							!win.isDestroyed() && !isQuickLauncherWindow(win) && !isScreenAskWindow(win) && win.isFocusable(),
					) ??
					null;
				const freshlySpawned = !targetWin || targetWin.isDestroyed();
				if (freshlySpawned) {
					targetWin = deps.spawnWindow();
				}
				if (!targetWin || targetWin.isDestroyed()) return;
				if (targetWin.isMinimized()) targetWin.restore();
				targetWin.show();
				targetWin.focus();
				if (!targetRoute || targetWin.webContents.isDestroyed()) return;
				if (freshlySpawned || targetWin.webContents.isLoading()) {
					if (deps.queuePendingBotOpenTarget) {
						deps.queuePendingBotOpenTarget(targetRoute);
					} else {
						fallbackPendingBotOpenTarget = targetRoute;
					}
				} else {
					targetWin.webContents.send(IPC_EVENTS.BOT_OPEN_TARGET, targetRoute);
				}
			});
			notification.show();
		}
	});

	// Preferences
	ipcMain.handle(IPC_COMMANDS.PREFS_GET, (_event, payload: IpcPrefsGetPayload) => {
		if (typeof payload?.key === "string" && payload.key.length > 0) {
			return prefsStore.get(payload.key);
		}
		return prefsStore.store;
	});

	const broadcastSidebarPrefs = (blob: IpcSidebarPrefsBlob, excludeSender?: Electron.WebContents): void => {
		for (const window of BrowserWindow.getAllWindows()) {
			if (window.webContents !== excludeSender && !window.isDestroyed() && !window.webContents.isDestroyed()) {
				window.webContents.send(IPC_EVENTS.SIDEBAR_PREFS_CHANGED, blob);
			}
		}
	};

	ipcMain.handle(IPC_COMMANDS.PREFS_SET, (event, payload: IpcPrefsSetPayload) => {
		if (typeof payload?.key !== "string" || payload.key.length === 0) {
			throw new Error("Invalid preference key");
		}
		prefsStore.set(payload.key, payload.value);
		// The proxy is spawn-time env: invalidate cached PAC resolution, refresh warm spares,
		// and recycle idle/cached Local Bot sidecars so they immediately pick up the new proxy config.
		if (payload.key === "proxyUrl" || payload.key === "proxyDirect") {
			deps.invalidateProxyCache?.();
			sidecarPool.refreshSpare();
			const liveLocalBots: Wave2LocalBotRuntime | null =
				deps.getLocalBots?.() ?? resolvedLocalBots ?? deps.localBots ?? null;
			void liveLocalBots?.recycleSidecarsOnProxyChange?.().catch(() => undefined);
		}
		if (payload.key === "sidebar") {
			broadcastSidebarPrefs(normalizeSidebarPrefsBlob(payload.value), event.sender);
		}
		if (payload.key === "language" && isLanguage(payload.value)) {
			deps.getLocalBots?.()?.syncLanguage(payload.value);
			createMenu(windowManager, deps.spawnWindow, deps.browserHost);
			for (const window of BrowserWindow.getAllWindows()) {
				if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
					window.webContents.send(IPC_EVENTS.LANGUAGE_CHANGED, payload.value);
				}
			}
		}
		// Saved shortcuts: menu accelerators and system-wide global shortcuts
		// follow at once, and every other window re-reads its keymap.
		if (payload.key === KEYMAP_OVERRIDES_PREF || payload.key === KEYMAP_DISABLED_PREF) {
			applyGlobalShortcuts();
			createMenu(windowManager, deps.spawnWindow, deps.browserHost);
			// Not the saving window: it already holds the newer state, and a reload
			// racing its next save would flash the older one back.
			for (const window of BrowserWindow.getAllWindows()) {
				if (window.webContents !== event.sender && !window.isDestroyed() && !window.webContents.isDestroyed()) {
					window.webContents.send(IPC_EVENTS.KEYMAP_CHANGED);
				}
			}
		}
	});

	ipcMain.handle(IPC_COMMANDS.PREFS_PATCH_SIDEBAR, (event, patch: IpcSidebarPrefsPatch) => {
		if (!patch || typeof patch !== "object" || typeof (patch as { op?: unknown }).op !== "string") {
			throw new Error("Invalid sidebar preference patch");
		}
		const current = normalizeSidebarPrefsBlob(prefsStore.get("sidebar"));
		const next = applySidebarPrefsPatch(current, patch);
		prefsStore.set("sidebar", next);
		broadcastSidebarPrefs(next, event.sender);
		return next;
	});

	ipcMain.handle(IPC_COMMANDS.PREFS_WINDOW_TOGGLE_STATUS, () => windowToggleStatus());
	ipcMain.handle(IPC_COMMANDS.PREFS_KEYBOARD_LAYOUT, (_event, layout: unknown) => updateKeyboardLayout(layout));

	ipcMain.handle(IPC_COMMANDS.PREFS_UPDATE_LAUNCH_PROFILE, (_event, payload: IpcUpdateLaunchProfilePayload) => {
		if (
			typeof payload?.cwd !== "string" ||
			!path.isAbsolute(payload.cwd) ||
			!payload.patch ||
			typeof payload.patch !== "object" ||
			Array.isArray(payload.patch)
		)
			throw new Error("Invalid launch profile update");
		// The entire read/merge/write stays synchronous in Main: concurrent windows
		// can change different fields or workspaces without replacing each other.
		const raw = prefsStore.get("launchProfiles");
		const profiles: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
		const profile = parseLaunchProfile({ ...parseLaunchProfile(profiles[payload.cwd]), ...payload.patch });
		if (Object.keys(profile).length) profiles[payload.cwd] = profile;
		else delete profiles[payload.cwd];
		prefsStore.set("launchProfiles", profiles);
		sidecarPool.refreshSpare();
		return profile;
	});

	// Settings Export / Import (#104)
	const stagedSettingsImports = new Map<string, { bundle: SettingsTransferBundle; createdAt: number }>();
	const settingsTransferEnv = () => ({
		prefsStore: {
			get: (key: string) => prefsStore.get(key),
			set: (key: string, value: unknown) => prefsStore.set(key, value),
			store: prefsStore.store as Record<string, unknown>,
		},
		agentDir: agentDir(),
		customThemesDir: customThemesDir(),
		platform: process.platform,
		homeDir: os.homedir(),
		appVersion: app.getVersion(),
	});

	ipcMain.handle(
		IPC_COMMANDS.SETTINGS_EXPORT,
		async (event, request: SettingsTransferExportRequest): Promise<SettingsTransferExportResult> => {
			const win = BrowserWindow.fromWebContents(event.sender);
			if (!win) throw new Error("No window");
			if (!request || !Array.isArray(request.categories)) {
				throw new Error("Invalid export request");
			}
			const { bundle, counts, sealedCredentialsCount } = await buildSettingsTransferBundle(
				settingsTransferEnv(),
				request,
			);
			const dateStamp = new Date().toISOString().slice(0, 10);
			const dialogResult = await dialog.showSaveDialog(win, {
				defaultPath: `omp-settings-${dateStamp}.json`,
				filters: [{ name: "JSON", extensions: ["json"] }],
			});
			if (dialogResult.canceled || !dialogResult.filePath) {
				return { cancelled: true, counts, sealedCredentialsCount };
			}
			const text = `${JSON.stringify(bundle, null, 2)}\n`;
			await writeTextAtomically(dialogResult.filePath, text, 0o600);
			return { filePath: dialogResult.filePath, counts, sealedCredentialsCount };
		},
	);

	ipcMain.handle(IPC_COMMANDS.SETTINGS_IMPORT_PICK, async (event): Promise<SettingsTransferPreview | null> => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) return null;
		const dialogResult = await dialog.showOpenDialog(win, {
			properties: ["openFile"],
			filters: [{ name: "JSON", extensions: ["json"] }],
		});
		const filePath = dialogResult.canceled ? undefined : dialogResult.filePaths[0];
		if (!filePath) return null;
		const stats = await fsp.stat(filePath);
		if (!stats.isFile()) throw new Error("Selected path is not a file");
		if (stats.size > MAX_SETTINGS_BUNDLE_BYTES) {
			throw new Error(
				`Settings file exceeds maximum size (${Math.round(MAX_SETTINGS_BUNDLE_BYTES / (1024 * 1024))} MB)`,
			);
		}
		const rawText = await fsp.readFile(filePath, "utf8");
		const bundle = parseSettingsTransferBundle(rawText);
		const previewId = randomUUID();
		stagedSettingsImports.set(previewId, { bundle, createdAt: Date.now() });
		while (stagedSettingsImports.size > 8) {
			const oldest = stagedSettingsImports.keys().next().value;
			if (oldest) stagedSettingsImports.delete(oldest);
			else break;
		}
		return {
			previewId,
			filePath,
			fileName: path.basename(filePath),
			schemaVersion: bundle.schemaVersion,
			exportedAt: bundle.exportedAt,
			appVersion: bundle.appVersion,
			sourcePlatform: bundle.sourcePlatform,
			targetPlatform: process.platform,
			crossPlatform: bundle.sourcePlatform !== "unknown" && bundle.sourcePlatform !== process.platform,
			counts: countBundleItems(bundle),
			sealedCredentialsCount: bundle.credentials?.sealedCount ?? 0,
		};
	});

	ipcMain.handle(IPC_COMMANDS.SETTINGS_IMPORT_APPLY, async (_event, request: SettingsTransferImportApplyRequest) => {
		if (!request || typeof request.previewId !== "string" || !Array.isArray(request.categories)) {
			throw new Error("Invalid import request");
		}
		const staged = stagedSettingsImports.get(request.previewId);
		if (!staged) throw new Error("Import preview expired. Please pick the settings file again.");
		const result = await applySettingsTransferBundle(settingsTransferEnv(), staged.bundle, request.categories);
		stagedSettingsImports.delete(request.previewId);
		if ("proxyUrl" in result.appliedGuiPrefs || "proxyDirect" in result.appliedGuiPrefs) {
			deps.invalidateProxyCache?.();
			const liveLocalBots: Wave2LocalBotRuntime | null =
				deps.getLocalBots?.() ?? resolvedLocalBots ?? deps.localBots ?? null;
			void liveLocalBots?.recycleSidecarsOnProxyChange?.().catch(() => undefined);
		}
		if (
			"proxyUrl" in result.appliedGuiPrefs ||
			"proxyDirect" in result.appliedGuiPrefs ||
			result.restartRequired ||
			result.importedCounts.credentials > 0 ||
			result.importedCounts.environment > 0
		) {
			sidecarPool.refreshSpare();
		}
		if (result.importedCounts.credentials > 0) {
			syncWatchedModelsState();
			syncWatchedAuthDigest();
			notifyModelsConfigChanged({ reason: "credentials" });
		}
		if (result.appliedSidebarPortable || result.appliedWorkspaces) {
			broadcastSidebarPrefs(normalizeSidebarPrefsBlob(prefsStore.get("sidebar")));
		}
		let menuRebuilt = false;
		if (isLanguage(result.appliedGuiPrefs.language)) {
			deps.getLocalBots?.()?.syncLanguage(result.appliedGuiPrefs.language);
			createMenu(windowManager, deps.spawnWindow, deps.browserHost);
			menuRebuilt = true;
			for (const window of BrowserWindow.getAllWindows()) {
				if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
					window.webContents.send(IPC_EVENTS.LANGUAGE_CHANGED, result.appliedGuiPrefs.language);
				}
			}
		}
		if (KEYMAP_OVERRIDES_PREF in result.appliedGuiPrefs || KEYMAP_DISABLED_PREF in result.appliedGuiPrefs) {
			applyGlobalShortcuts();
			if (!menuRebuilt) createMenu(windowManager, deps.spawnWindow, deps.browserHost);
			for (const window of BrowserWindow.getAllWindows()) {
				if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
					window.webContents.send(IPC_EVENTS.KEYMAP_CHANGED);
				}
			}
		}
		return result;
	});

	// Sidecar control
	ipcMain.handle(IPC_COMMANDS.SIDECAR_RESTART, (event, payload?: IpcSidecarRestartPayload) => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) throw new Error("No window");
		const sidecar =
			typeof payload?.tabId === "string"
				? sidecarPool.sidecarForTab(win, payload.tabId)
				: sidecarPool.sidecarForWindow(win);
		if (!sidecar) throw new Error("Unknown tab");
		const sessionPath =
			typeof payload?.sessionPath === "string" && payload.sessionPath ? payload.sessionPath : undefined;
		// A tab's session file is written with its first message. Restarted
		// before then, it has no file for `--session` to open (the agent exits
		// "Session not found") and nothing to keep, so it starts as a new
		// session rather than auto-resuming an older one from the folder.
		if (sessionPath && !existsSync(sessionPath)) sidecar.restart(undefined, undefined, { fresh: true });
		else sidecar.restart(undefined, sessionPath);
	});

	ipcMain.handle(IPC_COMMANDS.SIDECAR_SELECT_PROJECT, async event => {
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win) return null;
		const sidecar = sidecarFor(deps, event);
		if (!sidecar) return null;
		const result = await dialog.showOpenDialog(win, {
			title: mainT("dialog.openProject"),
			defaultPath: sidecar.cwd,
			properties: ["openDirectory", "createDirectory"],
		});
		if (result.canceled || !result.filePaths[0] || win.isDestroyed() || sidecarFor(deps, event) !== sidecar) {
			return null;
		}

		const cwd = result.filePaths[0];
		prefsStore.set("lastProject", cwd);
		// Per-window project switch: restart only this window's sidecar and keep
		// the window record in sync (menu "New Window" reads cwd from it).
		windowManager.setRecordCwd(win, cwd);
		deps.sidecarPool.resetTabForProjectSwitch(win);
		sidecar.restart(cwd);
		return cwd;
	});

	// Switch to a KNOWN workspace directory (no native picker): used by the
	// workspace manager to jump to a recent project. Validates the directory
	// exists, then restarts the sidecar there (same tail as select-project).
	ipcMain.handle(IPC_COMMANDS.SIDECAR_SET_PROJECT, async (event, payload: { cwd?: string }) => {
		const cwd = payload?.cwd;
		if (typeof cwd !== "string" || cwd.length === 0) return false;
		const sidecar = sidecarFor(deps, event);
		if (!sidecar) return false;
		try {
			if (!(await fsp.stat(cwd)).isDirectory()) return false;
		} catch {
			return false;
		}
		const win = BrowserWindow.fromWebContents(event.sender);
		if (!win || win.isDestroyed() || sidecarFor(deps, event) !== sidecar) return false;
		prefsStore.set("lastProject", cwd);
		windowManager.setRecordCwd(win, cwd);
		deps.sidecarPool.resetTabForProjectSwitch(win);
		sidecar.restart(cwd);
		return true;
	});

	ipcMain.handle(IPC_COMMANDS.SIDECAR_DEFAULT_WORKSPACE, () => ensureDefaultWorkspace());

	ipcMain.handle(IPC_COMMANDS.MODELS_PROVIDERS_LIST, () => {
		return listModelsProviders();
	});

	ipcMain.handle(IPC_COMMANDS.MODELS_PROVIDER_UPSERT, async (_event, input: CustomProviderInput) => {
		const res = await upsertModelsProvider(input);
		syncWatchedModelsState();
		ensureModelsFileWatcher();
		notifyModelsConfigChanged({ reason: "models-config" });
		return res;
	});

	ipcMain.handle(IPC_COMMANDS.MODELS_PROVIDER_DELETE, async (_event, id: string) => {
		const res = await deleteModelsProvider(id);
		syncWatchedModelsState();
		ensureModelsFileWatcher();
		notifyModelsConfigChanged({ reason: "provider-deleted", removedProviders: id?.trim() ? [id.trim()] : undefined });
		return res;
	});

	ipcMain.handle(IPC_COMMANDS.MODELS_IMAGE_BUDGET_GET, () => {
		return getFallbackImageCountBudget();
	});

	ipcMain.handle(IPC_COMMANDS.MODELS_IMAGE_BUDGET_SET, async (_event, value: number | "off" | null) => {
		const res = await setFallbackImageCountBudget(value);
		syncWatchedModelsState();
		ensureModelsFileWatcher();
		notifyModelsConfigChanged({ reason: "models-config" });
		return res;
	});

	// "Edit config" — open the agent's models.yml in the configured editor. The
	// file is created with a minimal skeleton when missing so there is always
	// something to edit; when no editor association exists, reveal it in the
	// file manager instead.
	ipcMain.handle(IPC_COMMANDS.MODELS_CONFIG_OPEN, async () => {
		const file = modelsPath();
		if (!existsSync(file)) {
			await fsp.mkdir(path.dirname(file), { recursive: true });
			await fsp.writeFile(file, "# Custom model providers.\nproviders: {}\n", "utf8");
			syncWatchedModelsState();
		}
		ensureModelsFileWatcher();
		const editor = readConfigEditor(prefsStore.get(CONFIG_EDITOR_PREF));
		const opened =
			process.platform === "darwin" && editor !== "system"
				? await openMacConfigEditor(file, editor)
				: (await shell.openPath(file)) === "";
		if (!opened) shell.showItemInFolder(file);
		return { path: file, opened };
	});

	ipcMain.handle(IPC_COMMANDS.MODELS_NOTIFY_CREDENTIALS_CHANGED, (_event, payload?: IpcNotifyModelsChangedPayload) => {
		syncWatchedAuthDigest();
		syncWatchedModelsState();
		const reason =
			payload?.reason === "models-config" ||
			payload?.reason === "provider-deleted" ||
			payload?.reason === "credentials"
				? payload.reason
				: "credentials";
		const cleanStrings = (raw: unknown): string[] | undefined => {
			if (!Array.isArray(raw)) return undefined;
			const items = [
				...new Set(raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map(v => v.trim())),
			];
			return items.length > 0 ? items : undefined;
		};
		const removedProviders = cleanStrings(payload?.removedProviders);
		const removedCredentialProviders = cleanStrings(payload?.removedCredentialProviders);
		notifyModelsConfigChanged({
			reason,
			...(removedProviders ? { removedProviders } : {}),
			...(removedCredentialProviders ? { removedCredentialProviders } : {}),
		});
	});

	// Workspace filesystem — node:fs against the calling window's cwd; works
	// without a live sidecar session and never throws (renderer reads ok/error).
	ipcMain.handle(IPC_COMMANDS.FS_LIST, async (event, payload: IpcFsListPayload) => {
		const rootAbs = cwdFor(deps, event, payload?.tabId);
		if (!rootAbs) return { ok: false, entries: [], truncated: false, error: "No workspace" };
		const prefix = (typeof payload?.path === "string" ? payload.path : "")
			.replace(/\\/g, "/")
			.replace(/^\.\//, "")
			.replace(/^\/+|\/+$/g, "");
		const dirAbs = resolveWithin(rootAbs, prefix);
		if (!dirAbs) {
			return { ok: false, entries: [], truncated: false, error: "Path escapes the workspace" };
		}
		const state: WalkState = {
			rules: await loadIgnoreRules(rootAbs),
			maxDepth: clampInt(payload?.maxDepth, 1, FS_LIST_MAX_DEPTH, FS_LIST_DEFAULT_DEPTH),
			maxFiles: clampInt(payload?.maxEntries, 1, FS_LIST_MAX_FILES_CAP, FS_LIST_DEFAULT_MAX_FILES),
			fileCount: 0,
			truncated: false,
		};
		try {
			const stat = await fsp.stat(dirAbs);
			if (!stat.isDirectory()) {
				return { ok: false, entries: [], truncated: false, error: "Not a directory" };
			}
			if (!(await isWithinRealRoot(rootAbs, dirAbs))) {
				return { ok: false, entries: [], truncated: false, error: "Path escapes the workspace" };
			}
			const entries = await walkWorkspace(dirAbs, prefix, 0, state);
			return { ok: true, entries, truncated: state.truncated };
		} catch (err) {
			return {
				ok: false,
				entries: [],
				truncated: state.truncated,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	});

	ipcMain.handle(IPC_COMMANDS.FS_EXPLORE, async (event, payload: IpcFsExplorePayload) => {
		const senderId = event.sender.id;
		const query = typeof payload?.query === "string" ? payload.query.trim() : undefined;
		if (query !== undefined) fileSearches.get(senderId)?.abort();
		if (query === "") return { ok: true, entries: [], truncated: false };
		const root = cwdFor(deps, event, payload?.tabId);
		if (!root) return { ok: false, entries: [], truncated: false, error: "No workspace" };
		const search = query ? new AbortController() : undefined;
		const cancel = () => search?.abort();
		if (search) {
			fileSearches.set(senderId, search);
			event.sender.once("destroyed", cancel);
		}
		try {
			const defaults = FS_IGNORED_DEFAULTS.filter(name => !["build", "dist", "out", "target"].includes(name));
			const rules = payload?.showIgnored === true ? [] : await loadIgnoreRules(root, defaults);
			const ignored = (relative: string, directory: boolean) => isIgnored(rules, relative, directory);
			const entries = query
				? await searchWorkspace(root, query, ignored, search?.signal)
				: await browseWorkspace(root, typeof payload?.path === "string" ? payload.path : "", ignored);
			return { ok: true, entries, truncated: false };
		} catch (error) {
			return {
				ok: false,
				entries: [],
				truncated: false,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			if (search) {
				if (!event.sender.isDestroyed()) event.sender.removeListener("destroyed", cancel);
				if (fileSearches.get(senderId) === search) fileSearches.delete(senderId);
			}
		}
	});

	ipcMain.handle(IPC_COMMANDS.FS_OPEN_EDIT, async (event, payload: IpcFsEditPayload) => {
		if (isSessionOutputPath(payload?.path ?? "")) return { ok: false, reason: "readOnly" };
		const sessionLocalRoot = await resolveSessionLocalRoot(sessionFileFor(deps, event, payload?.tabId));
		return openWorkspaceEdit(cwdFor(deps, event, payload?.tabId), payload?.path, sessionLocalRoot);
	});
	ipcMain.handle(IPC_COMMANDS.FS_SAVE_EDIT, async (event, payload: IpcFsSaveEditPayload) => {
		if (isSessionOutputPath(payload?.path ?? "")) return { ok: false, reason: "readOnly" };
		const sessionLocalRoot = await resolveSessionLocalRoot(sessionFileFor(deps, event, payload?.tabId));
		return saveWorkspaceEdit(
			cwdFor(deps, event, payload?.tabId),
			payload?.path,
			payload?.revision,
			payload?.content,
			sessionLocalRoot,
		);
	});
	ipcMain.handle(
		IPC_COMMANDS.FS_CREATE_ENTRY,
		(event, payload: { path: string; kind: "file" | "directory"; tabId?: string }) =>
			createWorkspaceEntry(cwdFor(deps, event, payload?.tabId), payload?.path, payload?.kind),
	);
	ipcMain.handle(
		IPC_COMMANDS.FS_RENAME_ENTRY,
		(event, payload: { fromPath: string; toPath: string; tabId?: string }) =>
			renameWorkspaceEntry(cwdFor(deps, event, payload?.tabId), payload?.fromPath, payload?.toPath),
	);
	ipcMain.handle(IPC_COMMANDS.FS_DELETE_ENTRY, (event, payload: { path: string; tabId?: string }) =>
		deleteWorkspaceEntry(cwdFor(deps, event, payload?.tabId), payload?.path),
	);

	// Native Git workspace controls
	ipcMain.handle(IPC_COMMANDS.GIT_STATUS, (event, payload?: { tabId?: string }) =>
		gitStatusDetailed(cwdFor(deps, event, payload?.tabId)),
	);
	ipcMain.handle(IPC_COMMANDS.GIT_STAGE, (event, payload?: { paths?: string[]; tabId?: string }) =>
		gitStage(cwdFor(deps, event, payload?.tabId), payload?.paths),
	);
	ipcMain.handle(IPC_COMMANDS.GIT_UNSTAGE, (event, payload?: { paths?: string[]; tabId?: string }) =>
		gitUnstage(cwdFor(deps, event, payload?.tabId), payload?.paths),
	);
	ipcMain.handle(
		IPC_COMMANDS.GIT_DISCARD,
		(event, payload: { targetPath: string; untracked?: boolean; tabId?: string }) =>
			gitDiscard(cwdFor(deps, event, payload?.tabId), payload?.targetPath, payload?.untracked),
	);
	ipcMain.handle(IPC_COMMANDS.GIT_COMMIT, (event, payload: { message: string; amend?: boolean; tabId?: string }) =>
		gitCommit(cwdFor(deps, event, payload?.tabId), payload?.message, payload?.amend),
	);
	ipcMain.handle(IPC_COMMANDS.GIT_CHECKOUT, (event, payload: { branch: string; create?: boolean; tabId?: string }) =>
		gitCheckoutBranch(cwdFor(deps, event, payload?.tabId), payload?.branch, payload?.create),
	);
	ipcMain.handle(
		IPC_COMMANDS.GIT_STASH,
		(
			event,
			payload: { action: "push" | "pop" | "drop"; options?: { message?: string; ref?: string }; tabId?: string },
		) => gitStash(cwdFor(deps, event, payload?.tabId), payload?.action, payload?.options),
	);
	ipcMain.handle(IPC_COMMANDS.GIT_SYNC, (event, payload: { action: "fetch" | "pull" | "push"; tabId?: string }) =>
		gitSync(cwdFor(deps, event, payload?.tabId), payload?.action, deps.proxyEnv),
	);
	ipcMain.handle(IPC_COMMANDS.GIT_REVERT_PATCH, (event, payload: { patch: string; tabId?: string }) =>
		gitRevertPatch(cwdFor(deps, event, payload?.tabId), payload?.patch),
	);

	// Prompt templates CRUD
	ipcMain.handle(IPC_COMMANDS.TEMPLATES_LIST, (event, payload?: { tabId?: string }) =>
		listPromptTemplates(cwdFor(deps, event, payload?.tabId)),
	);
	ipcMain.handle(
		IPC_COMMANDS.TEMPLATES_SAVE,
		(event, payload: { payload: Parameters<typeof savePromptTemplate>[1]; tabId?: string }) =>
			savePromptTemplate(cwdFor(deps, event, payload?.tabId), payload?.payload),
	);
	ipcMain.handle(
		IPC_COMMANDS.TEMPLATES_DELETE,
		(event, payload: { scope: "user" | "project"; name: string; tabId?: string }) =>
			deletePromptTemplate(cwdFor(deps, event, payload?.tabId), payload?.scope, payload?.name),
	);

	// PR comments & review mutations
	ipcMain.handle(IPC_COMMANDS.PR_COMMENTS, (event, payload: { prNumber: number; tabId?: string; repo?: string }) =>
		getPrComments(cwdFor(deps, event, payload?.tabId), payload?.prNumber, deps.proxyEnv, payload?.repo),
	);
	ipcMain.handle(
		IPC_COMMANDS.PR_REVIEW,
		(
			event,
			payload: {
				prNumber: number;
				action: "approve" | "request-changes" | "comment";
				body: string;
				tabId?: string;
				repo?: string;
			},
		) =>
			submitPrReview(
				cwdFor(deps, event, payload?.tabId),
				payload?.prNumber,
				payload?.action,
				payload?.body,
				deps.proxyEnv,
				payload?.repo,
			),
	);
	ipcMain.handle(
		IPC_COMMANDS.PR_MERGE,
		(event, payload: { prNumber: number; method: "merge" | "squash" | "rebase"; tabId?: string; repo?: string }) =>
			mergePr(cwdFor(deps, event, payload?.tabId), payload?.prNumber, payload?.method, deps.proxyEnv, payload?.repo),
	);

	// Workspace file checkpoints
	ipcMain.handle(
		IPC_COMMANDS.CHECKPOINT_CAPTURE,
		(
			event,
			payload: {
				sessionKey: string;
				options: { label: string; entryId?: string; paths?: string[] };
				tabId?: string;
			},
		) =>
			captureWorkspaceCheckpoint(cwdFor(deps, event, payload?.tabId), payload?.sessionKey, {
				...payload?.options,
				tabId: payload?.tabId,
			}),
	);
	ipcMain.handle(
		IPC_COMMANDS.CHECKPOINT_BIND_ENTRY,
		(event, payload: { sessionKey: string; checkpointId: string; entryId: string; tabId?: string }) =>
			bindWorkspaceCheckpointEntry(
				payload?.sessionKey,
				payload?.checkpointId,
				payload?.entryId,
				cwdFor(deps, event, payload?.tabId),
			),
	);
	ipcMain.handle(IPC_COMMANDS.CHECKPOINT_LIST, (event, payload: { sessionKey: string; tabId?: string }) =>
		listWorkspaceCheckpoints(payload?.sessionKey, cwdFor(deps, event, payload?.tabId)),
	);
	ipcMain.handle(
		IPC_COMMANDS.CHECKPOINT_RESTORE,
		(event, payload: { sessionKey: string; checkpointId: string; tabId?: string }) =>
			restoreWorkspaceCheckpoint(payload?.sessionKey, payload?.checkpointId, cwdFor(deps, event, payload?.tabId)),
	);

	ipcMain.handle(IPC_COMMANDS.FS_READ, async (event, payload: IpcFsReadPayload) => {
		const fail = (error: string) => ({ ok: false, content: "", truncated: false, binary: false, size: 0, error });
		if (typeof payload?.path !== "string" || payload.path.length === 0) {
			return fail("Invalid path");
		}
		const absolute = await previewPathFor(deps, event, payload.path, payload.tabId);
		if ("error" in absolute) return fail(absolute.error);
		const abs = absolute.path;
		const maxBytes = clampInt(payload.maxBytes, 1, FS_READ_MAX_BYTES_CAP, FS_READ_DEFAULT_MAX_BYTES);
		try {
			const stat = await fsp.stat(abs);
			if (!stat.isFile()) {
				return fail("Not a file");
			}
			const handle = await fsp.open(abs, "r");
			try {
				const length = Math.min(stat.size, maxBytes + 1);
				const buffer = Buffer.alloc(length);
				const { bytesRead } = await handle.read(buffer, 0, length, 0);
				const slice = buffer.subarray(0, bytesRead);
				if (slice.includes(0)) {
					return { ok: true, content: "", truncated: false, binary: true, size: stat.size };
				}
				return {
					ok: true,
					content: slice.subarray(0, Math.min(bytesRead, maxBytes)).toString("utf8"),
					truncated: stat.size > maxBytes,
					binary: false,
					size: stat.size,
				};
			} finally {
				await handle.close();
			}
		} catch (err) {
			return fail(err instanceof Error ? err.message : String(err));
		}
	});

	// Image read for markdown images in model output (`![alt](…)`) and the Files
	// panel. Relative paths stay workspace-confined; absolute paths and `~` are
	// readable because the bytes never leave the local <img> (no exfil channel),
	// and readImageFile only lets real images under its size cap through.
	ipcMain.handle(IPC_COMMANDS.FS_READ_IMAGE, async (event, payload: IpcFsReadImagePayload) => {
		const fail = (error: string): IpcFsReadImageResult => ({ ok: false, dataUrl: null, mime: null, size: 0, error });
		if (typeof payload?.path !== "string" || payload.path.length === 0) return fail("Invalid path");
		const absolute = await previewPathFor(deps, event, payload.path, payload.tabId);
		if ("error" in absolute) return fail(absolute.error);
		try {
			return await readImageFile(absolute.path);
		} catch (err) {
			return fail(err instanceof Error ? err.message : String(err));
		}
	});

	ipcMain.handle(
		IPC_COMMANDS.FS_DOCUMENT_PREVIEW,
		async (event, payload: { path: string; thumbnail: boolean; tabId?: string }) => {
			if (typeof payload?.path !== "string" || !payload.path || typeof payload.thumbnail !== "boolean")
				return { kind: "unavailable" };
			const absolute = await previewPathFor(deps, event, payload.path, payload.tabId);
			if ("error" in absolute) return { kind: "unavailable" };
			return readDocumentPreview(absolute.path, payload.thumbnail);
		},
	);

	const pluginCatalog = new PluginCatalog({
		fetch: (url, init) => net.fetch(url, init),
		logoCacheDir: path.join(app.getPath("userData"), "plugin-logos"),
	});
	ipcMain.handle(IPC_COMMANDS.PLUGIN_LOGO, (_event, owner: unknown) => pluginCatalog.logo(owner));
	ipcMain.handle(IPC_COMMANDS.PLUGIN_INSPECT, (_event, payload: IpcPluginInspectPayload) =>
		pluginCatalog.inspect(payload),
	);

	// Plan-mode document read — deliberately OFF the RPC bus: reading via the
	// bash RPC injected the plan into the model context and appended
	// bashExecution entries to the transcript on every poll. Reads the
	// configured path, else the newest `*plan.md` in the session-local root.
	// Confined to the workspace and the sessions dir (plan artifacts live there).
	ipcMain.handle(
		IPC_COMMANDS.FS_READ_PLAN,
		async (event, payload: IpcFsReadPlanPayload): Promise<IpcFsReadPlanResult> => {
			const fail = (error: string): IpcFsReadPlanResult => ({ ok: false, path: null, content: null, error });
			if (typeof payload?.fsPath !== "string" || payload.fsPath.length === 0) {
				return fail("Invalid path");
			}
			const cwd = cwdFor(deps, event, payload.tabId);
			if (!cwd) return fail("No workspace");
			const withinAllowedRoots = (value: string): string | null =>
				resolveWithin(cwd, value) ?? resolveWithin(sessionIndex.sessionsDir, value);
			const target = withinAllowedRoots(payload.fsPath);
			if (!target) return fail("Path escapes allowed roots");
			let localRoot: string | null = null;
			if (typeof payload.localRoot === "string" && payload.localRoot.length > 0) {
				localRoot = withinAllowedRoots(payload.localRoot);
				if (!localRoot) return fail("Path escapes allowed roots");
			}
			try {
				const picked = (await statFile(target)) ?? (localRoot ? await newestPlanFile(localRoot) : null);
				if (!picked) return { ok: true, path: null, content: null };
				const allowedReal =
					(await isWithinRealRoot(cwd, picked)) || (await isWithinRealRoot(sessionIndex.sessionsDir, picked));
				if (!allowedReal) return fail("Path escapes allowed roots");
				const pickedStat = await fsp.stat(picked);
				if (pickedStat.size > FS_READ_MAX_BYTES_CAP) return fail("Plan file exceeds maximum readable size");
				return { ok: true, path: picked, content: await fsp.readFile(picked, "utf8") };
			} catch (err) {
				return fail(err instanceof Error ? err.message : String(err));
			}
		},
	);

	ipcMain.handle(IPC_COMMANDS.SIDECAR_STATUS_GET, event => {
		const sidecar = sidecarFor(deps, event);
		return {
			status: sidecar?.status ?? "starting",
			cwd: cwdFor(deps, event) ?? "",
			...(sidecar?.errorCode ? { errorCode: sidecar.errorCode } : {}),
		};
	});

	ipcMain.handle(IPC_COMMANDS.SIDECAR_PROXY_WARNINGS, () => deps.proxyWarnings());

	ipcMain.handle(IPC_COMMANDS.QUICK_LAUNCHER_TOGGLE, () => {
		toggleQuickLauncher();
	});

	ipcMain.handle(
		IPC_COMMANDS.QUICK_LAUNCHER_SUBMIT,
		(_event, payload: { prompt: string; cwd?: string; autoSend?: boolean }) => {
			submitQuickLauncherPrompt(windowManager, deps.spawnWindow, payload);
		},
	);

	// External-editor round trip ($VISUAL/$EDITOR, temp file, exit-0 read-back)
	// for the composer editor dialog. Result shape carries availability +
	// cancellation so the renderer never has to catch.
	ipcMain.handle(IPC_COMMANDS.EDITOR_OPEN_EXTERNAL, async (_event, payload: { content?: string }) => {
		if (!(await resolveEditorCommand())) {
			return {
				ok: false,
				unavailable: true as const,
				text: null,
				error: "Set $VISUAL or $EDITOR to use an external editor",
			};
		}
		try {
			const { text } = await openInExternalEditor(typeof payload?.content === "string" ? payload.content : "");
			return { ok: true, unavailable: false as const, text };
		} catch (err) {
			return {
				ok: false,
				unavailable: false as const,
				text: null,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	});
}

function broadcast(windowManager: WindowManager, channel: string, data: unknown): void {
	for (const win of windowManager.getAllWindows()) {
		if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
			win.webContents.send(channel, data);
		}
	}
}

function broadcastVisible(windowManager: WindowManager, channel: string, data: unknown): void {
	for (const win of windowManager.getAllWindows()) {
		if (!win.isDestroyed() && !win.webContents.isDestroyed() && win.isVisible() && !win.isMinimized()) {
			win.webContents.send(channel, data);
		}
	}
}

/** Execute GUI-registered host tools. Returns undefined for unknown tools. */
function executeGuiHostTool(name: string, args: Record<string, unknown>): string | undefined {
	switch (name) {
		case "gui_notify": {
			const title = typeof args?.title === "string" ? args.title : "Notification";
			const body = typeof args?.body === "string" ? args.body : "";
			if (Notification.isSupported()) {
				new Notification({ title, body }).show();
			}
			return "Notification shown";
		}
		case "gui_clipboard_read": {
			return clipboard.readText();
		}
		default:
			return undefined;
	}
}
