import { create } from "zustand";
import { buildAutonomySnapshot } from "../../shared/bot-core/autonomy-snapshot";
import {
	isInternalHandoffUnreadSuppressed,
	isSilentBackgroundBotRun,
	isSilentBackgroundFailureRun,
	isSilentNoopMessageContent,
	isSilentUnreadBotRun,
} from "../../shared/bot-core/background-runs";
import { formatConcludedSessionSummary, isMidSessionGroupMessage } from "../../shared/bot-core/group-war-room";
import { parseMigrationBundleJson, validateMigrationBundle } from "../../shared/bot-core/migration-bundle";
import { SHADOW_ADVISOR_TOOL_NAME } from "../../shared/bot-core/shadow-advisor";
import {
	findMatchingSavedRemoteHost,
	getSavedHostCandidateUrls,
	isLocalDockerHostUrl,
	matchesSavedRemoteHost,
	normalizeHostUrl,
} from "../../shared/bot-host-url";
import { BOT_HOST_APP_VERSION } from "../../shared/bot-host-version";
import { isHiddenBotStubMessage, summarizeBotMessagePreview } from "../../shared/bot-message-preview";
import type {
	ActivitySourceId,
	ActivitySourcesConfig,
	BotActiveCompanionCall,
	BotActMode,
	BotAgentWait,
	BotApproval,
	BotAsideSnapshot,
	BotAttachment,
	BotAuditEntry,
	BotAutonomySnapshot,
	BotBootstrapSnapshot,
	BotBrainCommit,
	BotBrainFileEntry,
	BotBriefing,
	BotBriefingRating,
	BotBriefingTier,
	BotCancelDelegationResult,
	BotComputer,
	BotComputerTakeover,
	BotConnectorActionInput,
	BotConnectorActionKind,
	BotConnectorActionResult,
	BotConnectorItem,
	BotConnectorOAuthPrompt,
	BotConnectorSnapshot,
	BotContainerProfile,
	BotContainerStats,
	BotContextUsageSnapshot,
	BotCrossCallLink,
	BotDeferredApproval,
	BotDeferredApprovalStatus,
	BotDelegation,
	BotDelegationDisplayMode,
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
	BotHostMode,
	BotHostSafeModeInfo,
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
	BotModelCatalogSyncResult,
	BotOpenLoop,
	BotOpenLoopKind,
	BotOpenLoopStatus,
	BotOpenTarget,
	BotProfile,
	BotQuietHours,
	BotResourceLockWaitInfo,
	BotRetryDelegationResult,
	BotRoutine,
	BotRoutineProposal,
	BotRoutineTrack,
	BotRun,
	BotRunState,
	BotSelfExtensionAction,
	BotSkillItem,
	BotSpeculativeDiffResult,
	BotTargetSummary,
	BotTerminalEvent,
	BotTerminalOpenOptions,
	BotTerminalOpenResult,
	BotTerminalTicketResult,
	BotThread,
	BotToolStep,
	BotTrustZone,
	BotVaultSecretKind,
	BotVaultSecretMeta,
	BotVaultSecretMetaPatch,
	BotWakeAgentWaitResult,
	BotWebhook,
	BotWebhookRotateSecretResult,
	BotWebhookTestResult,
	BotWorkspaceSettings,
	ChannelDeliveryRecord,
	ChannelEventFilterType,
	CompanionNodeInfo,
	CreateBotFileWatchInput,
	CreateBotInput,
	CreateBotMcpGrantInput,
	CreateBotMcpGrantResult,
	CreateBotMemoryInput,
	CreateBotWebhookInput,
	CreateGroupInput,
	CreateRoutineInput,
	LocalDockerStatus,
	LocalHostProfile,
	MessagingChannelConfigPatch,
	MessagingChannelKind,
	MessagingChannelMode,
	RemoteDeployProgress,
	RemoteDeployRequest,
	RemoteDeployResult,
	RemoteExposureMode,
	RemoteHostBackend,
	RemoteHostUpgradeResult,
	RemoteHostUpgradeStatus,
	RemotePreflightReport,
	SavedRemoteHost,
	StartGroupSessionInput,
	UpdateBotFileWatchInput,
	UpdateBotInput,
	UpdateBotMcpGrantInput,
	UpdateBotMemoryInput,
	UpdateBotWebhookInput,
	UpdateGroupInput,
	UpdateRoutineInput,
	UpdateSavedRemoteHostPatch,
} from "../../shared/bot-protocol";
import type { CompanionBrainConflict } from "../../shared/companion-bridge-protocol";
import { inferMcpTransport, isConnectorActive, mergeAuthoritativeConnectorItem } from "../../shared/connector-utils";
import type { BotHostCredential, BotOpenDrawer } from "../../shared/ipc-types";
import { describeError } from "../lib/errors";
import { translate } from "../lib/i18n";
import { useBotAttentionStore } from "./bot-attention";
import { evaluateBotRunCostAlert, recordWorkspaceBudgetAlert } from "./cost-alerts";
import { useToastStore } from "./toast";
import { useUiStore } from "./ui";

const LEGACY_CONNECTION_KEY = "omp.bot-host.connection";
const MODE_PREFERENCE_KEY = "omp.bots.preferredMode";
const ACTIVE_HOST_KEY_STORAGE_KEY = "omp.botHost.activeHostKey";
const DISPLAY_PREFS_KEY = "omp.bots.displayPrefs";
const MODEL_SYNC_HASH_PREFIX = "omp.bot-host.modelSyncHash:";
const MODEL_SYNC_MANIFEST_PREFIX = "omp.botHost.modelSyncManifest.v1:";
const PENDING_MODEL_REMOVALS_PREFIX = "omp.botHost.pendingModelRemovals.v1:";
const MODEL_SYNC_INFLIGHT_PREFIX = "omp.botHost.modelSyncInFlight.v1:";
const MODEL_SYNC_INFLIGHT_TTL_MS = 15_000;

interface StoredModelSyncManifest {
	hash: string;
	customProviders: string[];
	credentialProviders: string[];
	authJsonProviders: string[];
}

interface PendingModelRemovals {
	providers: string[];
	credentialProviders: string[];
}

function uniqueNonEmptyStrings(values: readonly unknown[] | undefined): string[] {
	if (!Array.isArray(values)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of values) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function readStoredModelSyncHash(baseUrl: string): string | null {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return null;
		return localStorage.getItem(`${MODEL_SYNC_HASH_PREFIX}${normalizeHostUrl(baseUrl)}`);
	} catch {
		return null;
	}
}

function writeStoredModelSyncHash(baseUrl: string, hash: string): void {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
		localStorage.setItem(`${MODEL_SYNC_HASH_PREFIX}${normalizeHostUrl(baseUrl)}`, hash);
	} catch {
		// ignore storage restrictions
	}
}

function readStoredModelSyncManifest(baseUrl: string): StoredModelSyncManifest | null {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return null;
		const raw = localStorage.getItem(`${MODEL_SYNC_MANIFEST_PREFIX}${normalizeHostUrl(baseUrl)}`);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<StoredModelSyncManifest>;
		if (typeof parsed.hash !== "string" || !parsed.hash) return null;
		return {
			hash: parsed.hash,
			customProviders: uniqueNonEmptyStrings(parsed.customProviders),
			credentialProviders: uniqueNonEmptyStrings(parsed.credentialProviders),
			authJsonProviders: uniqueNonEmptyStrings(parsed.authJsonProviders),
		};
	} catch {
		return null;
	}
}

function writeStoredModelSyncManifest(baseUrl: string, manifest: StoredModelSyncManifest): void {
	writeStoredModelSyncHash(baseUrl, manifest.hash);
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
		const normalized: StoredModelSyncManifest = {
			hash: manifest.hash,
			customProviders: uniqueNonEmptyStrings(manifest.customProviders),
			credentialProviders: uniqueNonEmptyStrings(manifest.credentialProviders),
			authJsonProviders: uniqueNonEmptyStrings(manifest.authJsonProviders),
		};
		localStorage.setItem(`${MODEL_SYNC_MANIFEST_PREFIX}${normalizeHostUrl(baseUrl)}`, JSON.stringify(normalized));
	} catch {
		// ignore storage restrictions
	}
}

function readPendingModelRemovals(baseUrl: string): PendingModelRemovals {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") {
			return { providers: [], credentialProviders: [] };
		}
		const raw = localStorage.getItem(`${PENDING_MODEL_REMOVALS_PREFIX}${normalizeHostUrl(baseUrl)}`);
		if (!raw) return { providers: [], credentialProviders: [] };
		const parsed = JSON.parse(raw) as Partial<PendingModelRemovals>;
		return {
			providers: uniqueNonEmptyStrings(parsed.providers),
			credentialProviders: uniqueNonEmptyStrings(parsed.credentialProviders),
		};
	} catch {
		return { providers: [], credentialProviders: [] };
	}
}

function appendPendingModelRemovals(
	baseUrl: string,
	additions: { providers?: readonly string[]; credentialProviders?: readonly string[] },
): void {
	const addProviders = uniqueNonEmptyStrings(additions.providers);
	const addCreds = uniqueNonEmptyStrings(additions.credentialProviders);
	if (addProviders.length === 0 && addCreds.length === 0) return;
	const existing = readPendingModelRemovals(baseUrl);
	const next: PendingModelRemovals = {
		providers: uniqueNonEmptyStrings([...existing.providers, ...addProviders]),
		credentialProviders: uniqueNonEmptyStrings([...existing.credentialProviders, ...addCreds]),
	};
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
		localStorage.setItem(`${PENDING_MODEL_REMOVALS_PREFIX}${normalizeHostUrl(baseUrl)}`, JSON.stringify(next));
	} catch {
		// ignore storage restrictions
	}
}

function clearPendingModelRemovals(baseUrl: string): void {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.removeItem !== "function") return;
		localStorage.removeItem(`${PENDING_MODEL_REMOVALS_PREFIX}${normalizeHostUrl(baseUrl)}`);
	} catch {
		// ignore storage restrictions
	}
}

function subtractPendingModelRemovals(
	baseUrl: string,
	removals: { providers?: readonly string[]; credentialProviders?: readonly string[] },
): void {
	const removeProviders = new Set(uniqueNonEmptyStrings(removals.providers));
	const removeCreds = new Set(uniqueNonEmptyStrings(removals.credentialProviders));
	if (removeProviders.size === 0 && removeCreds.size === 0) return;
	const existing = readPendingModelRemovals(baseUrl);
	const nextProviders = existing.providers.filter(p => !removeProviders.has(p));
	const nextCreds = existing.credentialProviders.filter(p => !removeCreds.has(p));
	if (nextProviders.length === 0 && nextCreds.length === 0) {
		clearPendingModelRemovals(baseUrl);
		return;
	}
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
		localStorage.setItem(
			`${PENDING_MODEL_REMOVALS_PREFIX}${normalizeHostUrl(baseUrl)}`,
			JSON.stringify({ providers: nextProviders, credentialProviders: nextCreds }),
		);
	} catch {
		// ignore storage restrictions
	}
}

function isModelSyncInFlightElsewhere(
	baseUrl: string,
	hash: string,
	explicitRemovals: { removedProviders: readonly string[]; removedCredentialProviders: readonly string[] },
	now = Date.now(),
): boolean {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return false;
		const raw = localStorage.getItem(`${MODEL_SYNC_INFLIGHT_PREFIX}${normalizeHostUrl(baseUrl)}`);
		if (!raw) return false;
		const parsed = JSON.parse(raw) as {
			hash?: unknown;
			at?: unknown;
			removedProviders?: unknown;
			removedCredentialProviders?: unknown;
		};
		if (typeof parsed.hash !== "string" || typeof parsed.at !== "number") return false;
		if (parsed.hash !== hash || now - parsed.at < 0 || now - parsed.at >= MODEL_SYNC_INFLIGHT_TTL_MS) {
			return false;
		}
		const inFlightProviders = new Set(
			uniqueNonEmptyStrings(parsed.removedProviders as readonly unknown[] | undefined),
		);
		const inFlightCreds = new Set(
			uniqueNonEmptyStrings(parsed.removedCredentialProviders as readonly unknown[] | undefined),
		);
		for (const provider of explicitRemovals.removedProviders) {
			if (!inFlightProviders.has(provider)) return false;
		}
		for (const cred of explicitRemovals.removedCredentialProviders) {
			if (!inFlightCreds.has(cred)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function writeModelSyncInFlight(
	baseUrl: string,
	hash: string,
	removals: { removedProviders: readonly string[]; removedCredentialProviders: readonly string[] },
	at = Date.now(),
): void {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
		localStorage.setItem(
			`${MODEL_SYNC_INFLIGHT_PREFIX}${normalizeHostUrl(baseUrl)}`,
			JSON.stringify({
				hash,
				at,
				removedProviders: uniqueNonEmptyStrings(removals.removedProviders),
				removedCredentialProviders: uniqueNonEmptyStrings(removals.removedCredentialProviders),
			}),
		);
	} catch {
		// ignore storage restrictions
	}
}

function clearModelSyncInFlight(baseUrl: string, expectedHash?: string): void {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.removeItem !== "function") return;
		const key = `${MODEL_SYNC_INFLIGHT_PREFIX}${normalizeHostUrl(baseUrl)}`;
		if (expectedHash && typeof localStorage.getItem === "function") {
			const raw = localStorage.getItem(key);
			if (raw) {
				const parsed = JSON.parse(raw) as { hash?: unknown };
				if (typeof parsed.hash === "string" && parsed.hash !== expectedHash) return;
			}
		}
		localStorage.removeItem(key);
	} catch {
		// ignore storage restrictions
	}
}

interface CoalescedModelSyncWaiter {
	silent: boolean;
	resolve: (value: BotModelCatalogSyncResult | null) => void;
	reject: (error: unknown) => void;
}

interface CoalescedModelSyncRequest {
	force: boolean;
	silent: boolean;
	removedProviders: string[];
	removedCredentialProviders: string[];
	waiters: CoalescedModelSyncWaiter[];
}

interface ActiveModelSyncFlight {
	gen: number;
	connection: BotHostConnection;
	pendingTrailing: CoalescedModelSyncRequest | null;
}

let activeModelSyncFlight: ActiveModelSyncFlight | null = null;
let lastSelfSeedSyncAt = 0;
let lastSelfSeedSyncUrl = "";
let lastSelfSeedSyncDeferred = false;
const MAX_RECONNECT_DELAY_MS = 20_000;
const BASE_RECONNECT_DELAY_MS = 1000;
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const WS_CLIENT_PING_INTERVAL_MS = 20_000;
const WS_ACTIVE_PROBE_SILENCE_MS = 40_000;
const WS_WATCHDOG_MS = 70_000;
const SYNC_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000] as const;
const MESSAGE_LOAD_RETRY_DELAYS_MS = [1_500, 3_000, 6_000] as const;
const PROBE_HEDGE_STAGGER_MS = 2_500;
const API_IDEMPOTENT_RETRY_DELAYS_MS = [150, 350] as const;
const UNHEALTHY_URL_COOLDOWN_MS = 60_000;
const unhealthyBaseUrlUntil = new Map<string, number>();

function markBaseUrlUnhealthy(baseUrl: string): void {
	if (!baseUrl) return;
	unhealthyBaseUrlUntil.set(baseUrl, Date.now() + UNHEALTHY_URL_COOLDOWN_MS);
}

function markBaseUrlHealthy(baseUrl: string): void {
	if (!baseUrl) return;
	unhealthyBaseUrlUntil.delete(baseUrl);
}

function isBaseUrlInCooldown(baseUrl: string): boolean {
	const until = unhealthyBaseUrlUntil.get(baseUrl);
	if (!until) return false;
	if (Date.now() >= until) {
		unhealthyBaseUrlUntil.delete(baseUrl);
		return false;
	}
	return true;
}
const MAX_GAP_BRIDGE_PAGES = 5;
const MAX_MERGED_RUNS = 500;
const MAX_MERGED_DELEGATIONS = 500;
const MAX_MERGED_APPROVALS = 200;
const MAX_MERGED_ROUTINE_PROPOSALS = 200;
const MAX_TOOL_STEP_RUNS = MAX_MERGED_RUNS;
const MAX_TOOL_STEPS_PER_RUN = 200;
const MAX_MERGED_GROUP_SESSIONS = 100;
const MAX_MERGED_BRIEFINGS = 200;
const WORKING_PHRASE_HOLD_MS = 5000;
const DELTA_FLUSH_MIN_INTERVAL_MS = 16;
const DELTA_FLUSH_BACKGROUND_INTERVAL_MS = 200;
const MESSAGE_PAGE_SIZE = 200;
const GROUP_MESSAGE_PAGE_SIZE = 250;
const MAX_GROUP_SESSIONS = 100;
const MAX_NOTIFIED_CONCLUDED_SESSIONS = 200;
const GROUP_NOTIFY_COALESCE_MS = 5_000;
const ALL_LOCAL_HOST_CAPABILITIES = [
	"smart-auto",
	"memory-fts",
	"logs",
	"skills",
	"view-card-persist",
	"message-pagination",
	"oauth-url",
	"self-config",
	"ask-back-answer",
	"message-search",
	"executive-chief",
	"companion-bridge",
	"channels",
	"model-catalog-sync",
	"autonomy-monitor",
	"bot-compact",
	"prompt-suggestions",
	"bot-aside",
	"bot-threads",
	"bot-resource-locks",
	"group-ownership",
	"agent-waits",
	"structured-precheck",
	"safe-mode",
	"mcp-server",
	"vault-browser-bubble",
	"cache-expiry-compaction",
	"queue-controls",
];

function guessFileMimeType(filePath: string): string {
	const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
	switch (ext) {
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "gif":
			return "image/gif";
		case "webp":
			return "image/webp";
		case "avif":
			return "image/avif";
		case "bmp":
			return "image/bmp";
		case "ico":
			return "image/x-icon";
		default:
			return "application/octet-stream";
	}
}

function revokeBlobUrls(attachments?: BotAttachment[], keepSet?: Set<string>): void {
	if (!attachments || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
	for (const att of attachments) {
		if (!att.previewUrl?.startsWith("blob:")) continue;
		if (keepSet?.has(att.previewUrl)) continue;
		try {
			URL.revokeObjectURL(att.previewUrl);
		} catch {
			// ignore revoke failure
		}
	}
}

function revokeAllDraftBlobUrls(drafts: Record<string, { text: string; attachments: BotAttachment[] }>): void {
	for (const draft of Object.values(drafts)) {
		revokeBlobUrls(draft.attachments);
	}
}

function collectBlobUrls(
	messages: ReadonlyArray<{ attachments?: BotAttachment[] }>,
	extraAttachments?: BotAttachment[],
): Set<string> {
	const urls = new Set<string>();
	for (const msg of messages) {
		for (const att of msg.attachments ?? []) {
			if (att.previewUrl?.startsWith("blob:")) urls.add(att.previewUrl);
		}
	}
	for (const att of extraAttachments ?? []) {
		if (att.previewUrl?.startsWith("blob:")) urls.add(att.previewUrl);
	}
	return urls;
}

function revokeAllSessionBlobUrls(
	state: Pick<BotHostState, "draftsByTarget" | "messages" | "groupMessages" | "threadMessages">,
): void {
	revokeAllDraftBlobUrls(state.draftsByTarget);
	for (const list of Object.values(state.messages)) {
		for (const msg of list) revokeBlobUrls(msg.attachments);
	}
	for (const list of Object.values(state.groupMessages)) {
		for (const msg of list) revokeBlobUrls(msg.attachments);
	}
	for (const list of Object.values(state.threadMessages)) {
		for (const msg of list) revokeBlobUrls(msg.attachments);
	}
}

function stripWireAttachments(attachments?: BotAttachment[]): BotAttachment[] | undefined {
	if (!attachments || attachments.length === 0) return undefined;
	return attachments.map(({ previewUrl: _previewUrl, ...rest }) => rest);
}

export interface BotChatDisplayPrefs {
	showToolSteps: boolean;
	delegationDisplay: BotDelegationDisplayMode;
}

export const DEFAULT_BOT_CHAT_DISPLAY_PREFS: BotChatDisplayPrefs = {
	showToolSteps: false,
	delegationDisplay: "compact",
};

const DEFAULT_WORKSPACE_SETTINGS: BotWorkspaceSettings = {
	defaultApprovalMode: "smart-auto",
	promptSuggestionsEnabled: true,
};

export interface BotHostConnection {
	baseUrl: string;
	token: string;
}

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export type SavedHostClearableField = "publicUrl" | "remoteDir" | "sshIdentityFile" | "hostPort";

export type BotTarget = { kind: "bot"; id: string } | { kind: "group"; id: string };

export type BotTargetWithDrawer = BotTarget & { drawer?: BotOpenDrawer };

export interface CreateBotPayload {
	name: string;
	avatar?: string;
	avatarShape?: string;
	avatarColor?: string;
	role?: string;
	instructions?: string;
	model?: string;
	fallbackModels?: string[];
	thinkingLevel?: string | null;
	approvalMode?: BotProfile["approvalMode"];
	workDir?: string | null;
	actMode?: BotActMode;
	computerEnabled?: boolean;
	computerTakeover?: BotComputerTakeover;
	crossInstance?: boolean;
	approvalTimeoutSec?: number;
	containerProfile?: BotContainerProfile;
	containerCpus?: number;
	containerMemoryMb?: number;
	trustZone?: BotTrustZone;
}

export type CreateRoutinePayload = CreateRoutineInput;

export type BotBudgetAlertEvent = Extract<BotEvent, { type: "budget.alert" }>;

export interface BotMultiHostSearchHit extends BotMessageSearchHit {
	hostKey: string;
	hostName: string;
	hostMode: BotHostMode;
	hostId: string | null;
}

export interface BotStopAllResult {
	ok: boolean;
	stoppedBotIds: string[];
	cancelledRunCount: number;
}

export interface BotBulkRetireResult {
	ok: boolean;
	retiredBotIds: string[];
	skippedBotIds: string[];
	errors?: Array<{ botId: string; error: string }>;
}

export interface BotTerminalWsUrlResult {
	wsUrl: string;
	expiresAt: number;
}

export interface ComputerFilesState {
	botId: string;
	clipboard: string;
	items: BotFileEntry[];
}

export interface UncertainSendRecord {
	clientMessageId: string;
	text: string;
	attachmentIds: string[];
	recordedAt: number;
	threadId?: string | null;
}

export interface LateConfirmedSend {
	clientMessageId: string;
	text: string;
	attachmentIds: string[];
	confirmedAt: number;
	nonce: number;
}

export interface BotHostApiTokenInfo {
	id: string;
	name: string;
	createdAt: number;
	lastUsedAt: number | null;
	revokedAt: number | null;
}

export interface BotHostTokensResult {
	tokens: BotHostApiTokenInfo[];
	currentTokenId: string | null;
}

export interface BotHostRotatedTokenResult {
	id: string;
	name: string;
	token: string;
	createdAt: number;
}

export interface BotHostPairingCodeResult {
	pairingCode: string;
	expiresAt: number;
}

export interface BotActivityHealthItem {
	source: ActivitySourceId;
	enabled: boolean;
	available: boolean;
	itemCount?: number;
	error?: string;
	permissionHint?: string;
}

export interface CompanionLocalStatus {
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
}

export interface BotChannelStatusItem {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
	running: boolean;
	inQuietHours?: boolean;
	queuedBriefings?: number;
	queuedApprovals?: number;
	deliveryHistory?: ChannelDeliveryRecord[];
	lastError?: string | null;
	lastSentAt?: string | null;
}

export interface LoadBriefingsOptions {
	botId?: string;
	tier?: BotBriefingTier | readonly BotBriefingTier[];
	unreadOnly?: boolean;
	sinceMs?: number;
	limit?: number;
}

export interface LoadOpenLoopsOptions {
	botId?: string;
	status?: BotOpenLoopStatus | readonly BotOpenLoopStatus[];
	kind?: BotOpenLoopKind;
	limit?: number;
}

export interface CreateOpenLoopInput {
	botId?: string;
	topic: string;
	kind?: BotOpenLoopKind;
	summary?: string;
	whyItMatters?: string;
	status?: BotOpenLoopStatus;
	checkIntervalMin?: number;
	nextCheckAt?: number | null;
	ownerBotId?: string | null;
	sourceRef?: string | null;
	salience?: number;
}

export interface UpdateOpenLoopPatch {
	topic?: string;
	kind?: BotOpenLoopKind;
	summary?: string;
	whyItMatters?: string;
	status?: BotOpenLoopStatus;
	checkIntervalMin?: number;
	nextCheckAt?: number | null;
	lastSnapshot?: string | null;
	ownerBotId?: string | null;
	sourceRef?: string | null;
	salience?: number;
}

export interface LoadDeferredApprovalsOptions {
	botId?: string;
	status?: BotDeferredApprovalStatus | readonly BotDeferredApprovalStatus[];
	limit?: number;
}

export interface LoadHumanRequestsOptions {
	botId?: string;
	status?: BotHumanRequestStatus | readonly BotHumanRequestStatus[];
	limit?: number;
}

export interface FulfillHumanRequestInput {
	secretValue?: string;
	note?: string;
}

export interface SetVaultSecretMeta {
	description?: string;
	scope?: string;
	kind?: BotVaultSecretKind;
	username?: string | null;
	allowedOrigins?: string[];
	totpSecret?: string | null;
}

export interface WriteBrainFileOptions {
	commitMessage?: string;
	allowProtectedSoul?: boolean;
	allowSoulEdit?: boolean;
	actor?: string;
}

export interface BrainFileWriteResult {
	ok?: boolean;
	path: string;
	bytes?: number;
	sha?: string | null;
	commitSha?: string | null;
	warnings?: string[];
	error?: string;
}

export interface BrainRevertResult {
	ok: boolean;
	commitSha?: string | null;
	commit?: BotBrainCommit | null;
	message?: string;
	error?: string;
}

export interface SpeculativeBranchActionResult {
	ok: boolean;
	branch?: string | null;
	briefing?: BotBriefing | null;
	message?: string;
	output?: string;
	error?: string;
}

export interface CompanionBridgeConnectConfig {
	remoteUrl?: string | null;
	targetRemoteUrl?: string | null;
	token?: string | null;
	disconnect?: boolean;
	enabled?: boolean;
}

export interface CompanionLinkResult {
	ok: boolean;
	remoteUrl?: string;
	status?: CompanionLocalStatus;
	error?: string;
}

export interface CompanionSyncResult {
	ok: boolean;
	syncedAt?: string | null;
	memoriesSynced?: number;
	openLoopsSynced?: number;
	conflicts?: CompanionBrainConflict[];
	message?: string;
	error?: string;
}

export interface MessagingChannelTestInput {
	id?: string;
	kind: MessagingChannelKind;
	mode?: MessagingChannelMode;
	name?: string;
	enabled?: boolean;
	botToken?: string;
	botTokenConfigured?: boolean;
	appToken?: string;
	appTokenConfigured?: boolean;
	appId?: string;
	appSecret?: string;
	appSecretConfigured?: boolean;
	domain?: "feishu" | "lark";
	chatId?: string | null;
	allowedChatIds?: string[];
	allowedChannelIds?: string[];
	allowedUserIds?: string[];
	intents?: number;
	webhookUrl?: string | null;
	signingSecret?: string | null;
	headers?: Record<string, string>;
	deliverTiers?: BotBriefingTier[];
	allowApprovals?: boolean;
	allowInboundCommands?: boolean;
	botIds?: string[];
	groupIds?: string[];
	eventTypes?: ChannelEventFilterType[];
	minTier?: BotBriefingTier;
	updatedAt?: number;
}

export interface MessagingChannelTestResult {
	ok: boolean;
	message?: string;
	latencyMs?: number;
	error?: string;
}

export type BotBackgroundTrack = BotRoutineTrack;

export interface TriggerBackgroundTrackResult {
	ok: boolean;
	runId?: string | null;
	message?: string;
	error?: string;
}

export type UpdateExecutiveSettingsPatch = Partial<
	Omit<BotExecutiveSettings, "quietHours" | "activitySources" | "messagingChannels">
> & {
	quietHours?: Partial<BotQuietHours>;
	activitySources?: Partial<Omit<ActivitySourcesConfig, "enabledSources">> & {
		enabledSources?: Partial<Record<ActivitySourceId, boolean>>;
	};
	messagingChannels?: MessagingChannelConfigPatch[];
};

export interface BotJumpToRunRequest {
	target: BotTarget;
	runId: string | null;
	messageId?: string | null;
	threadId?: string | null;
	archivedThreadId?: string | null;
	archivedThreadTitle?: string | null;
	nonce: number;
}

interface LocalBotsExecutiveBridge {
	listBriefings?: (options?: LoadBriefingsOptions) => Promise<BotBriefing[] | { briefings?: BotBriefing[] }>;
	markBriefingRead?: (id: string) => Promise<BotBriefing | { briefing?: BotBriefing | null; ok?: boolean } | null>;
	rateBriefing?: (
		id: string,
		rating: BotBriefingRating,
	) => Promise<BotBriefing | { briefing?: BotBriefing | null; ok?: boolean } | null>;
	recordBriefingSignal?: (
		id: string,
		signal: "replied" | "dismissed",
	) => Promise<BotBriefing | { briefing?: BotBriefing | null; ok?: boolean } | null>;
	curateBriefing?: (
		id: string,
		followup: string,
	) => Promise<BotBriefing | { briefing?: BotBriefing | null; ok?: boolean } | null>;
	generateBriefingAudio?: (id: string) => Promise<
		| BotBriefing
		| {
				ok?: boolean;
				briefing?: BotBriefing | null;
				audioBase64?: string | null;
				audioMimeType?: string | null;
				mimeType?: string | null;
				error?: string;
		  }
		| null
	>;
	mergeSpeculativeBranch?: (id: string) => Promise<SpeculativeBranchActionResult>;
	discardSpeculativeBranch?: (id: string) => Promise<SpeculativeBranchActionResult>;
	getBriefingSpeculativeDiff?: (briefingId: string) => Promise<BotSpeculativeDiffResult>;
	updateVaultSecretMeta?: (
		keyName: string,
		meta: BotVaultSecretMetaPatch,
	) => Promise<BotVaultSecretMeta | { secret?: BotVaultSecretMeta | null; ok?: boolean; error?: string }>;
	wakeAgentWait?: (waitId: string, note?: string) => Promise<BotWakeAgentWaitResult>;
	extendAgentWait?: (waitId: string, hours: number) => Promise<BotAgentWait | { wait?: BotAgentWait | null } | null>;
	manageSelfExtension?: (
		slug: string,
		action: BotSelfExtensionAction,
		options?: { kind?: "extension" | "mcp" },
	) => Promise<BotManageExtensionResult>;
	manageBotLabService?: (
		name: string,
		action: BotLabServiceAction,
		options?: BotManageLabServiceOptions,
	) => Promise<BotManageLabServiceResult>;
	listOpenLoops?: (options?: LoadOpenLoopsOptions) => Promise<BotOpenLoop[] | { loops?: BotOpenLoop[] }>;
	createOpenLoop?: (input: CreateOpenLoopInput) => Promise<BotOpenLoop | { loop?: BotOpenLoop }>;
	updateOpenLoop?: (
		id: string,
		patch: UpdateOpenLoopPatch,
	) => Promise<BotOpenLoop | { loop?: BotOpenLoop | null } | null>;
	listDeferredApprovals?: (
		options?: LoadDeferredApprovalsOptions,
	) => Promise<BotDeferredApproval[] | { approvals?: BotDeferredApproval[] }>;
	resolveDeferredApproval?: (
		id: string,
		approved: boolean,
		note?: string,
		resolution?: "approved" | "rejected" | "expired",
	) => Promise<
		| BotDeferredApproval
		| {
				ok?: boolean;
				approval?: BotDeferredApproval | null;
				deferred?: BotDeferredApproval | null;
				output?: string;
				error?: string;
		  }
		| null
	>;
	listBrainFiles?: () => Promise<BotBrainFileEntry[] | { files?: BotBrainFileEntry[] }>;
	readBrainFile?: (relPath: string) => Promise<string | { content?: string }>;
	writeBrainFile?: (
		relPath: string,
		content: string,
		options?: WriteBrainFileOptions,
	) => Promise<BrainFileWriteResult>;
	listBrainCommits?: (limit?: number) => Promise<BotBrainCommit[] | { commits?: BotBrainCommit[] }>;
	diffBrainCommit?: (sha: string) => Promise<string | { diff?: string }>;
	revertBrainCommit?: (sha: string) => Promise<BrainRevertResult>;
	getExecutiveSettings?: () => Promise<BotExecutiveSettings | { settings?: BotExecutiveSettings } | null>;
	updateExecutiveSettings?: (
		patch: UpdateExecutiveSettingsPatch,
	) => Promise<BotExecutiveSettings | { settings?: BotExecutiveSettings }>;
	getActivityHealth?: () => Promise<BotActivityHealthItem[] | { health?: BotActivityHealthItem[] }>;
	getAutonomySnapshot?: (options?: {
		botId?: string;
		forceRefresh?: boolean;
	}) => Promise<BotAutonomySnapshot | { snapshot?: BotAutonomySnapshot }>;
	listCompanionNodes?: () => Promise<CompanionNodeInfo[] | { nodes?: CompanionNodeInfo[] }>;
	getCompanionStatus?: () => Promise<CompanionLocalStatus | { status?: CompanionLocalStatus } | null>;
	getCompanionBridgeStatus?: () => Promise<CompanionLocalStatus | { status?: CompanionLocalStatus } | null>;
	connectCompanionBridge?: (
		config: CompanionBridgeConnectConfig,
	) => Promise<CompanionLocalStatus | { status?: CompanionLocalStatus; ok?: boolean } | void>;
	disconnectCompanionBridge?: () => Promise<
		CompanionLocalStatus | { status?: CompanionLocalStatus; ok?: boolean } | void
	>;
	syncCompanionNow?: () => Promise<CompanionSyncResult>;
	getChannelStatuses?: () => Promise<BotChannelStatusItem[] | { channels?: BotChannelStatusItem[] }>;
	testMessagingChannel?: (config: MessagingChannelTestInput) => Promise<MessagingChannelTestResult>;
	triggerBackgroundTrack?: (
		botId: string,
		track: BotBackgroundTrack,
	) => Promise<TriggerBackgroundTrackResult & { run?: { id?: string } }>;
}

type LocalBotsBridge = NonNullable<Window["omp"]>["bots"];
type LocalBotsBridgeWithExecutive = LocalBotsBridge & {
	[K in keyof LocalBotsExecutiveBridge as K extends keyof LocalBotsBridge ? never : K]?: LocalBotsExecutiveBridge[K];
};

export interface MultiHostRosterEntry {
	hostKey: string;
	status: "online" | "offline" | "connecting" | "loading" | "needs-repair";
	latencyMs: number | null;
	appVersion: string | null;
	gitCommit: string | null;
	hostVersion: string | null;
	backend: RemoteHostBackend | "local" | null;
	capabilities: string[];
	canSelfUpgrade: boolean;
	bots: BotProfile[];
	groups: BotGroup[];
	pendingAttentionCount?: number;
	runs?: BotRun[];
	routines?: BotRoutine[];
	delegations?: BotDelegation[];
	approvals?: BotApproval[];
	deferredApprovals?: BotDeferredApproval[];
	humanRequests?: BotHumanRequest[];
	routineProposals?: BotRoutineProposal[];
	groupSessions?: BotGroupSession[];
	briefings?: BotBriefing[];
	targetSummaries?: Record<string, BotTargetSummary>;
	computers?: Record<string, BotComputer>;
	unreadCounts?: Record<string, number>;
	messageUnreadCounts?: Record<string, number>;
	failedAttention?: Record<string, string>;
	dismissedFailedRunIds?: readonly string[];
	resolvedBaseUrl?: string | null;
	latestSeq?: number;
	activeCompanionCalls?: BotActiveCompanionCall[];
	loadedAt: number | null;
	error: string | null;
}

export type BackgroundHostEvent =
	| BotEvent
	| ({
			type: "bootstrap";
			snapshot?: BotBootstrapSnapshot;
			data?: BotBootstrapSnapshot;
	  } & Partial<BotBootstrapSnapshot>);

export interface BotNavHistoryEntry {
	hostKey: string;
	target: BotTarget;
}

const LOCAL_HOST_PROFILE_STORAGE_KEY = "omp.botHost.localProfile";
const LOCAL_HOST_PROFILE_SIDECAR_KEY = "omp.botHost.localProfile.v1";
const LOCAL_HOST_PROFILE_SCHEMA_VERSION = 1;

interface ParsedLocalHostProfileRecord {
	version: number;
	profile: LocalHostProfile;
}

function parseLocalHostProfileRecord(raw: string): ParsedLocalHostProfileRecord | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const rec = parsed as Record<string, unknown>;
		const version =
			typeof rec.schemaVersion === "number" && Number.isFinite(rec.schemaVersion)
				? Math.floor(rec.schemaVersion)
				: 0;
		const payload =
			rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
				? (rec.data as Record<string, unknown>)
				: rec;
		return {
			version,
			profile: {
				name: typeof payload.name === "string" ? payload.name.trim().slice(0, 120) : "",
				description: typeof payload.description === "string" ? payload.description.trim().slice(0, 240) : "",
			},
		};
	} catch {
		return null;
	}
}

function hasNewerLocalHostProfileSchema(): boolean {
	try {
		if (typeof localStorage === "undefined") return false;
		const raw = localStorage.getItem(LOCAL_HOST_PROFILE_STORAGE_KEY);
		if (!raw) return false;
		const parsed = parseLocalHostProfileRecord(raw);
		return Boolean(parsed && parsed.version > LOCAL_HOST_PROFILE_SCHEMA_VERSION);
	} catch {
		return false;
	}
}

export function readLocalHostProfile(): LocalHostProfile {
	try {
		if (typeof localStorage === "undefined") return { name: "", description: "" };
		const raw = localStorage.getItem(LOCAL_HOST_PROFILE_STORAGE_KEY);
		if (!raw) return { name: "", description: "" };
		const primary = parseLocalHostProfileRecord(raw);
		if (!primary) return { name: "", description: "" };
		if (primary.version > LOCAL_HOST_PROFILE_SCHEMA_VERSION) {
			const sidecarRaw = localStorage.getItem(LOCAL_HOST_PROFILE_SIDECAR_KEY);
			if (sidecarRaw) {
				const sidecar = parseLocalHostProfileRecord(sidecarRaw);
				if (sidecar && sidecar.version <= LOCAL_HOST_PROFILE_SCHEMA_VERSION) {
					return sidecar.profile;
				}
			}
			return { name: "", description: "" };
		}
		return primary.profile;
	} catch {
		return { name: "", description: "" };
	}
}

export function writeLocalHostProfile(profile: LocalHostProfile): void {
	try {
		if (typeof localStorage === "undefined") return;
		const envelope = {
			schemaVersion: LOCAL_HOST_PROFILE_SCHEMA_VERSION,
			updatedAt: Date.now(),
			data: {
				name: profile.name,
				description: profile.description,
			},
		};
		const targetKey = hasNewerLocalHostProfileSchema()
			? LOCAL_HOST_PROFILE_SIDECAR_KEY
			: LOCAL_HOST_PROFILE_STORAGE_KEY;
		localStorage.setItem(targetKey, JSON.stringify(envelope));
	} catch {
		// ignore storage quota errors
	}
}

export function resolveActiveHostKey(
	state: Pick<BotHostState, "hostMode" | "connection" | "savedRemoteHosts">,
): string {
	if (state.hostMode === "local") return "local";
	if (state.hostMode === "local-docker") return "local-docker";
	if (state.connection?.baseUrl) {
		const matched = findMatchingSavedRemoteHost(state.savedRemoteHosts, state.connection.baseUrl);
		if (matched) return `remote:${matched.id}`;
		return `remote:${normalizeHostUrl(state.connection.baseUrl)}`;
	}
	return "remote:unconfigured";
}

export interface BotHostState {
	hostMode: BotHostMode;
	hostSessionEpoch: number;
	hostVersion: string | null;
	hostAppVersion: string | null;
	hostGitCommit: string | null;
	hostBackend: RemoteHostBackend | "local" | null;
	hostPlatform: string | null;
	hostCapabilities: string[];
	hostBootstrapLoaded: boolean;
	hostSafeMode: BotHostSafeModeInfo | null;
	mcpStatus: BotMcpServerStatus | null;
	mcpLoading: boolean;
	mcpError: string | null;
	connection: BotHostConnection | null;
	savedRemoteHosts: SavedRemoteHost[];
	activePairingCode: string | null;
	connectionState: ConnectionState;
	reconnectingSince: number | null;
	connected: boolean;
	connecting: boolean;
	error: string | null;
	bots: BotProfile[];
	routines: BotRoutine[];
	routineProposals: BotRoutineProposal[];
	runs: BotRun[];
	approvals: BotApproval[];
	audit: BotAuditEntry[];
	logsByBot: Record<string, BotLogEntry[]>;
	unreadLogErrorsByBot: Record<string, number>;
	dailyRoutineRunsByBot: Record<string, number>;
	dailyCostByBot: Record<string, number>;
	memoryRevByScope: Record<string, number>;
	remoteModels: Array<{ id: string; provider: string; name?: string }>;
	remoteModelsLoaded: boolean;
	remoteModelsLoading: boolean;
	remoteModelsError: string | null;
	syncingModelCatalog: boolean;
	groups: BotGroup[];
	groupSessions: BotGroupSession[];
	delegations: BotDelegation[];
	toolSteps: Record<string, BotToolStep[]>;
	messages: Record<string, BotMessage[]>;
	groupMessages: Record<string, BotGroupMessage[]>;
	computers: Record<string, BotComputer>;
	containerStats: Record<string, BotContainerStats>;
	filesCache: Record<string, Record<string, BotFileEntry[]>>;
	streaming: Record<string, string>;
	groupStreaming: Record<string, Record<string, string>>;
	workingPhrases: Record<string, string>;
	unreadCounts: Record<string, number>;
	failedAttention: Record<string, string>;
	dismissedFailedRunIds: Record<string, true>;
	draftsByTarget: Record<string, { text: string; attachments: BotAttachment[] }>;
	uncertainSendsByTarget: Record<string, UncertainSendRecord[]>;
	lateConfirmedSendsByTarget: Record<string, LateConfirmedSend>;
	unreadDividerMessageIdByTarget: Record<string, string>;
	jumpToRunRequest: BotJumpToRunRequest | null;
	targetSummaries: Record<string, BotTargetSummary>;
	messagesLoadedByBot: Record<string, boolean>;
	groupMessagesLoaded: Record<string, boolean>;
	hasMoreMessagesByBot: Record<string, boolean>;
	hasMoreMessagesByThread: Record<string, boolean>;
	hasMoreGroupMessages: Record<string, boolean>;
	loadingOlderByTarget: Record<string, boolean>;
	optimisticQueuedIds: Record<string, true>;
	skillsByBot: Record<string, BotSkillItem[]>;
	connectorSnapshot: BotConnectorSnapshot | null;
	connectorSnapshotBotId: string | null;
	connectorItemsByKey: Record<string, BotConnectorItem>;
	removedConnectorKeys: Record<string, true>;
	connectorsLoading: boolean;
	connectorsLoadingBotId: string | null;
	connectorsError: string | null;
	busyConnectorKey: string | null;
	pendingOAuth: BotConnectorOAuthPrompt | null;
	activeBotId: string | null;
	activeTarget: BotTarget | null;
	dockerStatus: LocalDockerStatus | null;
	dockerStarting: boolean;
	remotePreflighting: boolean;
	remotePreflightReport: RemotePreflightReport | null;
	remoteDeploying: boolean;
	remoteDeployProgress: RemoteDeployProgress | null;
	remoteDeployLogs: string[];
	remoteUpgradingHostId: string | null;
	switchingHostId: string | null;
	switchingToHostKey: string | null;
	migratingToRemote: boolean;
	lastMigrationResult: BotMigrationResult | null;
	restoreAttempted: boolean;
	briefings: BotBriefing[];
	briefingsLoading: boolean;
	openLoops: BotOpenLoop[];
	openLoopsLoading: boolean;
	deferredApprovals: BotDeferredApproval[];
	humanRequests: BotHumanRequest[];
	brainFiles: BotBrainFileEntry[];
	brainCommits: BotBrainCommit[];
	executiveSettings: BotExecutiveSettings | null;
	activityHealth: BotActivityHealthItem[];
	autonomySnapshot: BotAutonomySnapshot | null;
	autonomySnapshotLoading: boolean;
	autonomySnapshotError: string | null;
	agentWaits: BotAgentWait[];
	companionNodes: CompanionNodeInfo[];
	companionLocalStatus: CompanionLocalStatus | null;
	channelStatuses: BotChannelStatusItem[];
	workspaceSettings: BotWorkspaceSettings;
	lastBudgetAlert: BotBudgetAlertEvent | null;
	contextUsageByBot: Record<string, BotContextUsageSnapshot>;
	promptSuggestionsByBot: Record<string, string | null>;
	asideByBot: Record<string, BotAsideSnapshot | null>;
	threadsByBot: Record<string, BotThread[]>;
	activeThreadIdByBot: Record<string, string | null>;
	threadMessages: Record<string, BotMessage[]>;
	threadMessagesLoaded: Record<string, boolean>;
	streamingByThread: Record<string, string>;
	displayPrefs: BotChatDisplayPrefs;
	localHostProfile: LocalHostProfile;
	hostRostersByKey: Record<string, MultiHostRosterEntry>;
	hostRostersLoading: boolean;
	crossCallLinks: BotCrossCallLink[];
	navHistory: BotNavHistoryEntry[];
	navIndex: number;
	setDisplayPrefs: (patch: Partial<BotChatDisplayPrefs>) => void;
	updateLocalHostProfile: (patch: Partial<LocalHostProfile>) => void;
	loadAllHostRosters: (options?: { hostKey?: string }) => Promise<void>;
	applyBackgroundHostEvent: (hostKey: string, event: BackgroundHostEvent) => void;
	syncBackgroundHostObservers: () => void;
	stopBackgroundHostObservers: () => void;
	selectHostTarget: (hostKey: string, target?: BotTarget | null) => Promise<void>;
	navigateHistory: (direction: -1 | 1) => Promise<void>;
	updateWorkspaceSettings: (patch: Partial<BotWorkspaceSettings>) => Promise<BotWorkspaceSettings>;
	clearError: () => void;
	restoreConnection: (options?: { force?: boolean }) => Promise<void>;
	switchHostMode: (mode: BotHostMode) => Promise<void>;
	connect: (
		baseUrl: string,
		pairingCode: string,
		mode?: BotHostMode,
		metadata?: {
			name?: string;
			description?: string | null;
			sshHost?: string | null;
			sshPort?: number | null;
			sshUser?: string | null;
			sshIdentityFile?: string | null;
			exposureMode?: RemoteExposureMode | null;
			hostPort?: number | null;
			remoteDir?: string | null;
			publicUrl?: string | null;
			backend?: RemoteHostBackend | null;
			hostVersion?: string | null;
			appVersion?: string | null;
			gitCommit?: string | null;
			replaceSavedHostId?: string;
		},
	) => Promise<void>;
	loadSavedRemoteHosts: () => Promise<SavedRemoteHost[]>;
	saveRemoteHostCredential: (credential: BotHostCredential & { replaceSavedHostId?: string }) => Promise<void>;
	connectSavedRemoteHost: (id: string) => Promise<void>;
	cancelHostSwitch: () => void;
	updateSavedRemoteHost: (id: string, patch: UpdateSavedRemoteHostPatch) => Promise<SavedRemoteHost[]>;
	removeSavedRemoteHost: (id: string) => Promise<void>;
	upgradeRemoteHost: (hostId?: string) => Promise<{
		ok: boolean;
		status: "restarting" | "upgraded" | "needs_ssh" | "cancelled" | "failed" | "safe_mode";
		message: string;
		error?: string;
	}>;
	cancelRemoteUpgrade: () => void;
	syncLocalBotsToRemote: (
		options?: BotMigrationExportOptions & BotMigrationImportOptions,
	) => Promise<BotMigrationResult>;
	exportMigrationBundle: (options?: BotMigrationExportOptions) => Promise<BotMigrationBundle>;
	importMigrationBundle: (
		bundle: BotMigrationBundle | string,
		options?: BotMigrationImportOptions,
	) => Promise<BotMigrationResult>;
	disconnect: () => void;
	sync: () => Promise<void>;
	refresh: () => Promise<void>;
	reconnectNow: () => Promise<void>;
	setActiveBotId: (botId: string | null) => void;
	setActiveBot: (botId: string | null) => void;
	setActiveTarget: (target: BotTargetWithDrawer | null) => void;
	clearActiveUnread: () => void;
	setTargetDraft: (targetKey: string, patch: { text?: string; attachments?: BotAttachment[] }) => void;
	clearTargetDraft: (targetKey: string, options?: { preserveBlobUrls?: boolean }) => void;
	ackLateConfirmedSend: (targetKey: string, nonce: number) => void;
	dismissFailedRun: (runId: string, targetKey?: string) => void;
	clearUnreadDivider: (targetKey: string) => void;
	requestJumpToRun: (
		target: BotTarget,
		runId: string | null,
		messageId?: string | null,
		threadId?: string | null,
	) => void;
	clearJumpToRun: () => void;
	createBot: (payload: CreateBotPayload) => Promise<BotProfile>;
	updateBot: (botId: string, patch: UpdateBotInput) => Promise<BotProfile>;
	deleteBot: (botId: string) => Promise<void>;
	stopBot: (botId: string) => Promise<BotProfile | null>;
	startBot: (botId: string) => Promise<BotProfile | null>;
	cloneBot: (botId: string, name?: string) => Promise<BotProfile>;
	stopAllBots: () => Promise<BotStopAllResult>;
	bulkRetireBots: (botIds: string[]) => Promise<BotBulkRetireResult>;
	resetBotSession: (botId: string) => Promise<void>;
	compactBotContext: (botId: string, customInstructions?: string) => Promise<BotContextUsageSnapshot | null>;
	dismissPromptSuggestion: (botId: string) => void;
	askBotAside: (botId: string, question: string) => Promise<BotAsideSnapshot>;
	cancelBotAside: (botId: string) => Promise<void>;
	clearBotAside: (botId: string) => void;
	promoteAsideToChat: (botId: string, options?: { groupId?: string }) => Promise<{ ok: boolean; error?: string }>;
	createBranch: (botId: string, branchMessageId: string, title?: string) => Promise<BotThread>;
	selectThread: (botId: string, threadId: string | null) => Promise<void>;
	loadThreadMessages: (botId: string, threadId: string) => Promise<void>;
	listArchivedThreads: (botId: string) => Promise<BotThread[]>;
	renameThread: (threadId: string, title: string) => Promise<BotThread | null>;
	archiveThread: (threadId: string) => Promise<void>;
	unarchiveThread: (botId: string, threadId: string) => Promise<BotThread | null>;
	deleteThread: (threadId: string) => Promise<void>;
	loadMessages: (botId: string) => Promise<void>;
	loadOlderMessages: (botId: string, threadId?: string | null) => Promise<number | void>;
	sendMessage: (
		botId: string,
		content: string,
		attachments?: BotAttachment[],
		threadId?: string | null,
	) => Promise<void>;
	deleteMessage: (botId: string, messageId: string, threadId?: string | null) => Promise<boolean>;
	createGroup: (input: CreateGroupInput) => Promise<BotGroup>;
	updateGroup: (groupId: string, patch: UpdateGroupInput) => Promise<BotGroup>;
	transferGroupOwner: (groupId: string, ownerBotId: string, reason?: string) => Promise<BotGroup | null>;
	deleteGroup: (groupId: string) => Promise<void>;
	startGroupSession: (groupId: string, input: StartGroupSessionInput) => Promise<BotGroupSession | null>;
	pauseGroupSession: (groupId: string, sessionId: string) => Promise<BotGroupSession | null>;
	resumeGroupSession: (groupId: string, sessionId: string, guidance?: string) => Promise<BotGroupSession | null>;
	extendGroupSession: (groupId: string, sessionId: string, extraRounds?: number) => Promise<BotGroupSession | null>;
	cancelGroupSession: (sessionId: string) => Promise<void>;
	archiveGroup: (groupId: string, archived: boolean) => Promise<void>;
	clearGroupMessages: (groupId: string) => Promise<{ ok: boolean; clearedCount: number }>;
	loadGroupMessages: (groupId: string) => Promise<void>;
	loadOlderGroupMessages: (groupId: string) => Promise<number | void>;
	sendGroupMessage: (groupId: string, content: string, attachments?: BotAttachment[]) => Promise<void>;
	listSkills: (botId?: string) => Promise<BotSkillItem[]>;
	answerViewCard: (
		targetKind: "bot" | "group",
		targetId: string,
		messageId: string,
		answer: string,
		dismissed?: boolean,
	) => Promise<boolean>;
	answerDelegation: (workRef: string, answer: string) => Promise<{ ok: boolean; error?: string }>;
	cancelDelegation: (workRef: string, reason?: string) => Promise<BotCancelDelegationResult>;
	cancelDelegations: (workRefs: string[], reason?: string) => Promise<void>;
	retryDelegation: (workRef: string) => Promise<BotRetryDelegationResult>;
	searchMessages: (query: string, limit?: number) => Promise<BotMessageSearchHit[]>;
	searchMessagesAllHosts: (query: string, limit?: number) => Promise<BotMultiHostSearchHit[]>;
	hasHostCapability: (capability: string) => boolean;
	createRoutine: (payload: CreateRoutinePayload) => Promise<BotRoutine>;
	updateRoutine: (routineId: string, patch: UpdateRoutineInput) => Promise<BotRoutine | null>;
	toggleRoutine: (routineId: string) => Promise<void>;
	runRoutine: (routineId: string) => Promise<void>;
	deleteRoutine: (routineId: string) => Promise<void>;
	resolveRoutineProposal: (proposalId: string, approved: boolean) => Promise<BotRoutineProposal | null | void>;
	undoRoutineProposal: (proposalId: string) => Promise<BotRoutineProposal | null | void>;
	cancelRun: (runId: string) => Promise<void>;
	steerActiveRun: (
		botId: string,
		message: string,
		options?: { queuedRunId?: string; threadId?: string | null },
	) => Promise<{ ok: boolean; steeredRunId: string; removedQueuedRunId?: string | null } | null>;
	editQueuedRun: (runId: string, content: string) => Promise<{ run: BotRun; message: BotMessage | null } | null>;
	reorderQueuedRuns: (botId: string, runIds: string[], threadId?: string | null) => Promise<string[] | null>;
	forkQueuedRunToBranch: (
		runId: string,
		title?: string,
	) => Promise<{ thread: BotThread; messages: BotMessage[]; run: BotRun; message: BotMessage } | null>;
	resolveApproval: (approvalId: string, approved: boolean, choice?: string) => Promise<void>;
	refreshComputer: (botId: string) => Promise<BotComputer>;
	refreshContainerStats: (botId: string) => Promise<BotContainerStats | null>;
	loadLogs: (botId?: string, limit?: number) => Promise<BotLogEntry[]>;
	clearLogErrorBadge: (botId: string) => void;
	listMemories: (filter?: BotMemoryFilter) => Promise<BotMemoryItem[]>;
	addMemory: (input: CreateBotMemoryInput) => Promise<BotMemoryItem>;
	updateMemory: (id: string, patch: UpdateBotMemoryInput) => Promise<BotMemoryItem | null>;
	deleteMemory: (id: string) => Promise<boolean>;
	loadRemoteModels: (
		botId?: string,
		options?: { refresh?: boolean },
	) => Promise<Array<{ id: string; provider: string; name?: string }>>;
	syncModelCatalogToRemote: (options?: {
		force?: boolean;
		removedProviders?: string[];
		removedCredentialProviders?: string[];
		silent?: boolean;
	}) => Promise<BotModelCatalogSyncResult | null>;
	notifyLocalModelsChanged: (options?: {
		reason?: string;
		removedProviders?: string[];
		removedCredentialProviders?: string[];
		skipLocalRefresh?: boolean;
	}) => Promise<void>;
	searchConnectors: (
		query?: string,
		options?: { refresh?: boolean; botId?: string; limit?: number; bootIfNeeded?: boolean; allowSeed?: boolean },
	) => Promise<BotConnectorSnapshot>;
	runConnectorAction: (input: BotConnectorActionInput, botId?: string) => Promise<BotConnectorActionResult>;
	submitConnectorOAuthCode: (
		requestId: string,
		code: string,
		botId?: string,
	) => Promise<{ ok: boolean; error?: string }>;
	cancelConnectorOAuth: (
		botId: string,
		connectorId?: string,
		requestId?: string,
	) => Promise<{ ok: boolean; error?: string }>;
	clearConnectorsError: () => void;
	syncSeed: (botId?: string) => Promise<{ synced: string[]; errors: Array<{ botId: string; error: string }> }>;
	listWebhooks: (botId: string) => Promise<BotWebhook[]>;
	createWebhook: (input: CreateBotWebhookInput) => Promise<{ webhook: BotWebhook; secret: string }>;
	updateWebhook: (id: string, patch: UpdateBotWebhookInput) => Promise<BotWebhook | null>;
	testWebhook: (id: string, payload?: Record<string, unknown>) => Promise<BotWebhookTestResult>;
	rotateWebhookSecret: (id: string) => Promise<BotWebhookRotateSecretResult>;
	deleteWebhook: (id: string) => Promise<boolean>;
	listFileWatches: (botId?: string) => Promise<BotFileWatch[]>;
	createFileWatch: (input: CreateBotFileWatchInput) => Promise<BotFileWatch>;
	updateFileWatch: (id: string, patch: UpdateBotFileWatchInput) => Promise<BotFileWatch | null>;
	testFileWatch: (id: string) => Promise<BotFileWatchTestResult>;
	deleteFileWatch: (id: string) => Promise<boolean>;
	startComputer: (botId: string) => Promise<BotComputer>;
	stopComputer: (botId: string) => Promise<BotComputer>;
	restartComputer: (botId: string) => Promise<BotComputer>;
	recreateComputer: (botId: string, options?: { pull?: boolean }) => Promise<BotComputer>;
	takeover: (botId: string, options?: { preserveActiveRun?: boolean }) => Promise<void>;
	release: (botId: string) => Promise<void>;
	createVncUrl: (botId: string) => Promise<string>;
	createWatchVncUrl: (botId: string) => Promise<string>;
	readClipboard: (botId: string) => Promise<string>;
	writeClipboard: (botId: string, text: string) => Promise<void>;
	listFiles: (botId: string, dirPath?: string) => Promise<BotFileEntry[]>;
	readFile: (botId: string, path: string) => Promise<string>;
	writeFile: (botId: string, path: string, content: string | Uint8Array | ArrayBuffer) => Promise<void>;
	deleteFile: (botId: string, path: string, options?: BotDeleteFileOptions) => Promise<boolean>;
	mkdir: (botId: string, path: string) => Promise<boolean>;
	renameFile: (botId: string, fromPath: string, toPath: string) => Promise<boolean>;
	downloadFile: (botId: string, path: string) => Promise<Blob>;
	runTerminal: (botId: string, command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
	openTerminal: (botId: string, options: BotTerminalOpenOptions) => Promise<BotTerminalOpenResult>;
	writeTerminal: (sessionId: string, data: string) => Promise<{ ok: boolean }>;
	resizeTerminal: (sessionId: string, cols: number, rows: number) => Promise<{ ok: boolean }>;
	closeTerminal: (sessionId: string) => Promise<{ ok: boolean }>;
	onTerminalEvent: (callback: (event: BotTerminalEvent) => void) => () => void;
	createTerminalWsUrl: (
		botId: string,
		options?: { cols?: number; rows?: number; shell?: string },
	) => Promise<BotTerminalWsUrlResult>;
	refreshDockerStatus: () => Promise<LocalDockerStatus | null>;
	startLocalDocker: () => Promise<LocalDockerStatus | null>;
	stopLocalDocker: () => Promise<LocalDockerStatus | null>;
	preflightRemoteHost: (request: RemoteDeployRequest) => Promise<RemotePreflightReport>;
	resetRemotePreflight: () => void;
	deployRemoteHost: (
		request: RemoteDeployRequest,
		meta?: {
			name?: string;
			description?: string | null;
			replaceSavedHostId?: string;
			clearFields?: SavedHostClearableField[];
			connectAfterDeploy?: boolean;
			rePairOnDeploy?: boolean;
		},
	) => Promise<RemoteDeployResult>;
	cancelRemoteDeploy: () => Promise<void>;
	resetRemoteDeploy: () => void;
	loadBriefings: (options?: LoadBriefingsOptions) => Promise<BotBriefing[]>;
	markBriefingRead: (id: string) => Promise<BotBriefing | null>;
	markAllBriefingsRead: (botId?: string) => Promise<{ ok: boolean; count: number }>;
	rateBriefing: (id: string, rating: BotBriefingRating) => Promise<BotBriefing | null>;
	recordBriefingSignal: (id: string, signal: "replied" | "dismissed") => Promise<BotBriefing | null>;
	curateBriefing: (id: string, followup: string) => Promise<BotBriefing | null>;
	generateBriefingAudio: (id: string) => Promise<BotBriefing | null>;
	mergeSpeculativeBranch: (id: string) => Promise<SpeculativeBranchActionResult>;
	discardSpeculativeBranch: (id: string) => Promise<SpeculativeBranchActionResult>;
	getBriefingSpeculativeDiff: (briefingId: string) => Promise<BotSpeculativeDiffResult>;
	loadOpenLoops: (options?: LoadOpenLoopsOptions) => Promise<BotOpenLoop[]>;
	createOpenLoop: (input: CreateOpenLoopInput) => Promise<BotOpenLoop>;
	updateOpenLoop: (id: string, patch: UpdateOpenLoopPatch) => Promise<BotOpenLoop | null>;
	loadDeferredApprovals: (options?: LoadDeferredApprovalsOptions) => Promise<BotDeferredApproval[]>;
	resolveDeferredApproval: (
		id: string,
		approved: boolean,
		note?: string,
		resolution?: "approved" | "rejected" | "expired",
	) => Promise<BotDeferredApproval | null>;
	loadHumanRequests: (options?: LoadHumanRequestsOptions) => Promise<BotHumanRequest[]>;
	fulfillHumanRequest: (id: string, input: FulfillHumanRequestInput) => Promise<BotHumanRequest | null>;
	declineHumanRequest: (id: string, note?: string) => Promise<BotHumanRequest | null>;
	listVaultSecrets: () => Promise<BotVaultSecretMeta[]>;
	setVaultSecret: (keyName: string, value: string, meta?: SetVaultSecretMeta) => Promise<BotVaultSecretMeta | null>;
	updateVaultSecretMeta: (keyName: string, meta: BotVaultSecretMetaPatch) => Promise<BotVaultSecretMeta | null>;
	deleteVaultSecret: (keyName: string) => Promise<boolean>;
	getExternalVaultProviders: () => Promise<BotExternalVaultProviderStatus[]>;
	setExternalVaultProvider: (
		id: BotExternalVaultProviderId,
		config: BotExternalVaultProviderConfig,
	) => Promise<BotExternalVaultProviderStatus>;
	runHostDoctor: () => Promise<BotDoctorReport>;
	runHostDoctorHeal: (action: BotDoctorHealAction) => Promise<BotDoctorHealResult>;
	listHostTokens: () => Promise<BotHostTokensResult>;
	rotateHostToken: (
		tokenId: string,
		options?: { isCurrentToken?: boolean },
	) => Promise<BotHostRotatedTokenResult | null>;
	revokeHostToken: (tokenId: string, options?: { isCurrentToken?: boolean }) => Promise<boolean>;
	getHostPairingCode: () => Promise<BotHostPairingCodeResult | null>;
	regenerateHostPairingCode: () => Promise<BotHostPairingCodeResult | null>;
	manageSelfExtension: (
		slug: string,
		action: BotSelfExtensionAction,
		options?: { kind?: "extension" | "mcp" },
	) => Promise<BotManageExtensionResult>;
	manageBotLabService: (
		name: string,
		action: BotLabServiceAction,
		options?: BotManageLabServiceOptions,
	) => Promise<BotManageLabServiceResult>;
	loadBrainFiles: () => Promise<BotBrainFileEntry[]>;
	readBrainFile: (relPath: string) => Promise<string>;
	writeBrainFile: (relPath: string, content: string, options?: WriteBrainFileOptions) => Promise<BrainFileWriteResult>;
	loadBrainCommits: (limit?: number) => Promise<BotBrainCommit[]>;
	diffBrainCommit: (sha: string) => Promise<string>;
	revertBrainCommit: (sha: string) => Promise<BrainRevertResult>;
	loadExecutiveSettings: () => Promise<BotExecutiveSettings | null>;
	updateExecutiveSettings: (patch: UpdateExecutiveSettingsPatch) => Promise<BotExecutiveSettings>;
	loadActivityHealth: () => Promise<BotActivityHealthItem[]>;
	loadAutonomySnapshot: (options?: {
		botId?: string;
		silent?: boolean;
		forceRefresh?: boolean;
	}) => Promise<BotAutonomySnapshot | null>;
	listAgentWaits: (botId?: string, includeClosed?: boolean) => Promise<BotAgentWait[]>;
	closeAgentWait: (waitId: string, note?: string) => Promise<BotAgentWait | null>;
	wakeAgentWait: (waitId: string, note?: string) => Promise<BotWakeAgentWaitResult>;
	extendAgentWait: (waitId: string, hours: number) => Promise<BotAgentWait | null>;
	loadCompanionNodes: () => Promise<CompanionNodeInfo[]>;
	refreshCompanionLocalStatus: () => Promise<CompanionLocalStatus | null>;
	connectCompanionBridge: (config: CompanionBridgeConnectConfig) => Promise<CompanionLocalStatus | null>;
	disconnectCompanionBridge: (targetRemoteUrl?: string) => Promise<void>;
	linkCompanionToSavedHost: (savedHostId: string) => Promise<CompanionLinkResult>;
	syncCompanionNow: () => Promise<CompanionSyncResult>;
	loadChannelStatuses: () => Promise<BotChannelStatusItem[]>;
	testMessagingChannel: (config: MessagingChannelTestInput) => Promise<MessagingChannelTestResult>;
	triggerBackgroundTrack: (botId: string, track: BotBackgroundTrack) => Promise<TriggerBackgroundTrackResult>;
	loadMcpStatus: () => Promise<BotMcpServerStatus | null>;
	setMcpEnabled: (enabled: boolean, port?: number) => Promise<BotMcpServerStatus | null>;
	setLocalMcpEnabled: (enabled: boolean, port?: number) => Promise<BotMcpServerStatus | null>;
	createMcpGrant: (input: CreateBotMcpGrantInput) => Promise<CreateBotMcpGrantResult | null>;
	updateMcpGrant: (grantId: string, patch: UpdateBotMcpGrantInput) => Promise<BotMcpGrantPublic | null>;
	listMcpGrantLogs: (grantId: string, limit?: number) => Promise<BotMcpGrantCallLog[]>;
	revokeMcpGrant: (grantId: string) => Promise<BotMcpGrantPublic | null>;
	deleteMcpGrant: (grantId: string) => Promise<boolean>;
}

let socket: WebSocket | null = null;
let socketGeneration = 0;
let modeSwitchGeneration = 0;
let pendingSwitchGeneration = 0;
let preflightGeneration = 0;
let deployGeneration = 0;
let migrationGeneration = 0;
let remoteModelsReqSeq = 0;
let briefingsReqSeq = 0;
let briefingsLoadSeq = 0;
let openLoopsReqSeq = 0;
let deferredApprovalsReqSeq = 0;
let humanRequestsReqSeq = 0;
let autonomySnapshotReqSeq = 0;
let mcpStatusReqSeq = 0;
let autonomySnapshot404ForUrl: string | null = null;
let connectionAbortController: AbortController | null = null;
let pendingSwitchAbortController: AbortController | null = null;
let upgradeAbortController: AbortController | null = null;
let upgradingHostIsActive = false;
let upgradeDeployHandoff = false;
let upgradeConnectHandoff = false;
let deployConnectHandoff = false;
let deployConnectCommitGen: number | null = null;
let hostRostersLoadSeq = 0;
let selectHostTargetSeq = 0;
let pendingHostSelection: { hostKey: string; target: BotTarget } | null = null;
let navHistorySeq = 0;
let applyingHistoryNav = false;
const MAX_NAV_HISTORY = 50;
const hostRosterReqSeqByKey = new Map<string, number>();
const lastTargetByHostKey = new Map<string, BotTarget>();
const currentTokenIdByBaseUrl = new Map<string, string | null>();
export const MODEL_SYNC_LEADER_KEY_PREFIX = "omp.botHost.modelSyncLeader:";
export const MODEL_SYNC_LEADER_LEASE_MS = 5_000;
const MODEL_SYNC_WINDOW_OWNER_ID =
	typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
		? crypto.randomUUID()
		: `win-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function tryAcquireModelSyncLeaderLease(baseUrl: string, now = Date.now()): boolean {
	if (typeof localStorage === "undefined") return true;
	const normUrl = normalizeHostUrl(baseUrl);
	if (!normUrl) return true;
	const key = `${MODEL_SYNC_LEADER_KEY_PREFIX}${normUrl}`;
	try {
		const raw = localStorage.getItem(key);
		if (raw) {
			const parsed = JSON.parse(raw) as { owner?: unknown; expiresAt?: unknown };
			if (
				typeof parsed.owner === "string" &&
				parsed.owner !== MODEL_SYNC_WINDOW_OWNER_ID &&
				typeof parsed.expiresAt === "number" &&
				parsed.expiresAt > now
			) {
				return false;
			}
		}
		localStorage.setItem(
			key,
			JSON.stringify({
				owner: MODEL_SYNC_WINDOW_OWNER_ID,
				expiresAt: now + MODEL_SYNC_LEADER_LEASE_MS,
			}),
		);
		const verifyRaw = localStorage.getItem(key);
		if (verifyRaw) {
			const verified = JSON.parse(verifyRaw) as { owner?: unknown };
			if (typeof verified.owner === "string" && verified.owner !== MODEL_SYNC_WINDOW_OWNER_ID) {
				return false;
			}
		}
		return true;
	} catch {
		return true;
	}
}
const dismissedAsideIdsByBot = new Map<string, Set<string>>();
const asideRequestGenByScope = new Map<string, number>();
const asideBotResetGen = new Map<string, number>();
const asideCacheByScope = new Map<string, BotAsideSnapshot>();
const asideScopeById = new Map<string, string>();

function asideScopeKey(botId: string, threadId?: string | null): string {
	return threadId ? `${botId}:thread:${threadId}` : `${botId}:main`;
}

function bumpAsideScopeGen(scopeKey: string): number {
	const next = (asideRequestGenByScope.get(scopeKey) ?? 0) + 1;
	asideRequestGenByScope.set(scopeKey, next);
	return next;
}

function recordDismissedAsideId(botId: string, asideId: string): void {
	let dismissed = dismissedAsideIdsByBot.get(botId);
	if (!dismissed) {
		dismissed = new Set<string>();
		dismissedAsideIdsByBot.set(botId, dismissed);
	}
	dismissed.add(asideId);
	asideScopeById.delete(asideId);
}

function clearAsideStateForBot(botId: string): void {
	asideBotResetGen.set(botId, (asideBotResetGen.get(botId) ?? 0) + 1);
	dismissedAsideIdsByBot.delete(botId);
	const prefix = `${botId}:`;
	for (const key of [...asideCacheByScope.keys()]) {
		if (key.startsWith(prefix)) asideCacheByScope.delete(key);
	}
	for (const key of [...asideRequestGenByScope.keys()]) {
		if (key.startsWith(prefix)) asideRequestGenByScope.delete(key);
	}
	for (const [id, scope] of [...asideScopeById.entries()]) {
		if (scope.startsWith(prefix)) asideScopeById.delete(id);
	}
}

function clearAsideStateForThread(botId: string, threadId: string): void {
	const scope = asideScopeKey(botId, threadId);
	bumpAsideScopeGen(scope);
	const cached = asideCacheByScope.get(scope);
	if (cached) {
		asideScopeById.delete(cached.id);
		asideCacheByScope.delete(scope);
	}
	for (const [id, mappedScope] of [...asideScopeById.entries()]) {
		if (mappedScope === scope) asideScopeById.delete(id);
	}
}

function clearAllAsideState(): void {
	dismissedAsideIdsByBot.clear();
	asideRequestGenByScope.clear();
	asideBotResetGen.clear();
	asideCacheByScope.clear();
	asideScopeById.clear();
}

function syncAsideForThreadSwitch(
	asideByBot: Record<string, BotAsideSnapshot | null>,
	botId: string,
	prevThreadId: string | null,
	nextThreadId: string | null,
	options?: { dropPrev?: boolean },
): Record<string, BotAsideSnapshot | null> {
	if (prevThreadId === nextThreadId) return asideByBot;
	const prevScope = asideScopeKey(botId, prevThreadId);
	const currentAside = asideByBot[botId];
	if (options?.dropPrev) {
		asideCacheByScope.delete(prevScope);
		if (currentAside?.id) asideScopeById.delete(currentAside.id);
	} else if (currentAside) {
		asideCacheByScope.set(prevScope, currentAside);
		asideScopeById.set(currentAside.id, prevScope);
	}
	const nextScope = asideScopeKey(botId, nextThreadId);
	const restored = asideCacheByScope.get(nextScope) ?? null;
	const dismissed = dismissedAsideIdsByBot.get(botId);
	const validRestored = restored && !dismissed?.has(restored.id) ? restored : null;
	if (!validRestored && !(botId in asideByBot)) return asideByBot;
	const next = { ...asideByBot };
	if (validRestored) next[botId] = validRestored;
	else delete next[botId];
	return next;
}

function countPendingAttentionFromCollections(collections: {
	approvals?: readonly BotApproval[];
	deferredApprovals?: readonly BotDeferredApproval[];
	humanRequests?: readonly BotHumanRequest[];
	routineProposals?: readonly BotRoutineProposal[];
	delegations?: readonly BotDelegation[];
}): number {
	let count = 0;
	for (const a of collections.approvals ?? []) {
		if (a.state === "pending") count += 1;
	}
	for (const d of collections.deferredApprovals ?? []) {
		if (d.status === "pending") count += 1;
	}
	for (const h of collections.humanRequests ?? []) {
		if (h.status === "pending") count += 1;
	}
	for (const p of collections.routineProposals ?? []) {
		if (p.state === "pending") count += 1;
	}
	for (const del of collections.delegations ?? []) {
		if (del.state === "waiting") count += 1;
	}
	return count;
}

function sameNavEntry(a: BotNavHistoryEntry | undefined, b: BotNavHistoryEntry): boolean {
	return Boolean(a && a.hostKey === b.hostKey && a.target.kind === b.target.kind && a.target.id === b.target.id);
}

function appendNavHistory(
	state: Pick<
		BotHostState,
		"navHistory" | "navIndex" | "activeTarget" | "hostMode" | "connection" | "savedRemoteHosts"
	>,
	nextHostKey: string,
	nextTarget: BotTarget,
): { navHistory: BotNavHistoryEntry[]; navIndex: number } | null {
	if (applyingHistoryNav || nextHostKey === "remote:unconfigured") return null;
	const nextEntry: BotNavHistoryEntry = {
		hostKey: nextHostKey,
		target: { kind: nextTarget.kind, id: nextTarget.id },
	};
	let base = state.navHistory;
	let baseIdx = state.navIndex;
	// Seed the starting target when the user makes their very first manual navigation jump.
	if (base.length === 0 && state.activeTarget) {
		const prevHostKey = resolveActiveHostKey(state);
		if (prevHostKey !== "remote:unconfigured") {
			const prevEntry: BotNavHistoryEntry = {
				hostKey: prevHostKey,
				target: { kind: state.activeTarget.kind, id: state.activeTarget.id },
			};
			if (!sameNavEntry(prevEntry, nextEntry)) {
				base = [prevEntry];
				baseIdx = 0;
			}
		}
	}
	const current = baseIdx >= 0 ? base[baseIdx] : undefined;
	if (sameNavEntry(current, nextEntry)) return null;
	const pruned = baseIdx >= 0 ? base.slice(0, baseIdx + 1) : [];
	pruned.push(nextEntry);
	if (pruned.length > MAX_NAV_HISTORY) {
		pruned.splice(0, pruned.length - MAX_NAV_HISTORY);
	}
	return { navHistory: pruned, navIndex: pruned.length - 1 };
}
const crossCallFadeTimers = new Map<string, NodeJS.Timeout>();
const crossCallSafetyTimers = new Map<string, NodeJS.Timeout>();
const CROSS_CALL_FADE_MS = 3_500;
const CROSS_CALL_MAX_ACTIVE_MS = 1_800_000;

function isDelegationSettled(state: BotDelegation["state"]): boolean {
	return state === "done" || state === "failed" || state === "cancelled";
}

const MAX_SEEN_BG_UNREAD_IDS_PER_HOST = 200;
const seenBgUnreadIdsByHost = new Map<string, Set<string>>();

function markBgUnreadSeen(hostKey: string, id: string): boolean {
	if (!id) return false;
	let set = seenBgUnreadIdsByHost.get(hostKey);
	if (!set) {
		set = new Set<string>();
		seenBgUnreadIdsByHost.set(hostKey, set);
	}
	if (set.has(id)) return true;
	set.add(id);
	if (set.size > MAX_SEEN_BG_UNREAD_IDS_PER_HOST) {
		const oldest = set.values().next().value;
		if (oldest !== undefined) set.delete(oldest);
	}
	return false;
}

function resolveCompanionCallHostKey(
	rawHostKey: string | null | undefined,
	rawRemoteUrl: string | null | undefined,
	savedRemoteHosts: readonly SavedRemoteHost[],
	fallbackHostKey: string,
): string {
	const explicit = rawHostKey?.trim();
	if (explicit) return explicit;
	if (rawRemoteUrl?.trim()) {
		const normRemoteUrl = normalizeCompanionRemoteUrlForMatch(rawRemoteUrl) ?? rawRemoteUrl.trim();
		if (isLocalDockerHostUrl(normRemoteUrl)) return "local-docker";
		const matchedRemote = findMatchingSavedRemoteHost(savedRemoteHosts, normRemoteUrl);
		return matchedRemote ? `remote:${matchedRemote.id}` : `remote:${normalizeHostUrl(normRemoteUrl)}`;
	}
	return fallbackHostKey;
}

let armCrossCallSafetyTimerHandler: ((callId: string) => void) | null = null;
let persistBgObserverSeqHandler: ((hostKey: string, seq: number) => void) | null = null;

function hydrateActiveCompanionCalls(
	existingLinks: readonly BotCrossCallLink[],
	activeCalls: readonly BotActiveCompanionCall[] | undefined,
	sourceHostKey: string,
	savedRemoteHosts: readonly SavedRemoteHost[],
	getBotsForHost: (hostKey: string) => readonly BotProfile[],
): BotCrossCallLink[] {
	if (!Array.isArray(activeCalls) || activeCalls.length === 0) {
		return existingLinks as BotCrossCallLink[];
	}
	const next = [...existingLinks];
	const now = Date.now();
	for (const call of activeCalls) {
		if (!call?.callId) continue;
		const startedAt = typeof call.startedAt === "number" && Number.isFinite(call.startedAt) ? call.startedAt : now;
		if (now - startedAt > CROSS_CALL_MAX_ACTIVE_MS) continue;
		const isIncoming = call.callId.startsWith("incoming:");
		const bareKey = isIncoming ? call.callId.slice("incoming:".length) : call.callId;
		const incomingAlias = isIncoming ? call.callId : `incoming:${call.callId}`;
		const fromHostKey = resolveCompanionCallHostKey(
			call.fromHostKey,
			call.fromRemoteUrl,
			savedRemoteHosts,
			sourceHostKey,
		);
		const toHostKey = call.toHostKey?.trim() || "local";
		const existingIdx = next.findIndex(
			l => l.id === call.callId || (isIncoming && l.id === bareKey) || (!isIncoming && l.id === incomingAlias),
		);
		if (existingIdx !== -1) {
			const existing = next[existingIdx]!;
			if (existing.state === "fading") continue;
			next[existingIdx] = {
				...existing,
				id: !isIncoming && existing.id === incomingAlias ? call.callId : existing.id,
				fromBotName: existing.fromBotName ?? call.fromBotName ?? null,
				toBotId: existing.toBotId ?? call.toBotId ?? null,
				toBotName: existing.toBotName ?? call.toBotName ?? null,
				groupId: existing.groupId ?? call.groupId ?? null,
				label: existing.label ?? call.label ?? call.summary ?? null,
			};
			continue;
		}
		const callerBot = getBotsForHost(fromHostKey).find(b => b.id === call.fromBotId);
		const link: BotCrossCallLink = {
			id: call.callId,
			fromHostKey,
			fromBotId: call.fromBotId,
			fromBotName: call.fromBotName ?? callerBot?.name ?? null,
			toHostKey,
			toBotId: call.toBotId ?? null,
			toBotName: call.toBotName ?? null,
			groupId: call.groupId ?? null,
			label: call.label ?? call.summary ?? null,
			crossMachine: fromHostKey !== toHostKey,
			state: "active",
			startedAt,
		};
		next.push(link);
		armCrossCallSafetyTimerHandler?.(link.id);
	}
	return next;
}

function clearCrossCallTimers(id?: string): void {
	if (id !== undefined) {
		const fade = crossCallFadeTimers.get(id);
		if (fade) {
			clearTimeout(fade);
			crossCallFadeTimers.delete(id);
		}
		const safety = crossCallSafetyTimers.get(id);
		if (safety) {
			clearTimeout(safety);
			crossCallSafetyTimers.delete(id);
		}
		return;
	}
	for (const timer of crossCallFadeTimers.values()) clearTimeout(timer);
	crossCallFadeTimers.clear();
	for (const timer of crossCallSafetyTimers.values()) clearTimeout(timer);
	crossCallSafetyTimers.clear();
}

function normalizePulseBotName(name: string | null | undefined): string {
	return (name ?? "chief").trim().toLowerCase() || "chief";
}

const MAX_BACKGROUND_RUNS = 80;
const MAX_BACKGROUND_DELEGATIONS = 80;
const BG_OBSERVER_MAX_RECONNECT_ATTEMPTS = 5;
const BG_OBSERVER_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;
const BG_OBSERVER_WATCHDOG_MS = 65_000;
const SAVED_HOST_ENDPOINT_PATCH_KEYS = [
	"baseUrl",
	"publicUrl",
	"hostPort",
	"exposureMode",
	"tailscaleIp",
	"lanIp",
] as const;

interface BackgroundObserverHandle {
	hostKey: string;
	baseUrl: string;
	token: string;
	ws: WebSocket | null;
	afterSeq: number;
	reconnectTimer: NodeJS.Timeout | null;
	watchdogTimer: NodeJS.Timeout | null;
	pingTimer: NodeJS.Timeout | null;
	abortController: AbortController | null;
	attempts: number;
	closed: boolean;
	generation: number;
}

let backgroundObserversActive = false;
let backgroundObserverGeneration = 0;
const backgroundObservers = new Map<string, BackgroundObserverHandle>();
const backgroundHostTokens = new Map<string, string>();

function clearBackgroundWatchdog(handle: BackgroundObserverHandle): void {
	if (handle.watchdogTimer) {
		clearTimeout(handle.watchdogTimer);
		handle.watchdogTimer = null;
	}
	if (handle.pingTimer) {
		clearInterval(handle.pingTimer);
		handle.pingTimer = null;
	}
}

function closeBackgroundObserver(hostKey: string): void {
	const handle = backgroundObservers.get(hostKey);
	if (!handle) return;
	if (handle.afterSeq > 0) {
		persistBgObserverSeqHandler?.(hostKey, handle.afterSeq);
	}
	backgroundObservers.delete(hostKey);
	handle.closed = true;
	clearBackgroundWatchdog(handle);
	if (handle.reconnectTimer) {
		clearTimeout(handle.reconnectTimer);
		handle.reconnectTimer = null;
	}
	if (handle.abortController) {
		try {
			handle.abortController.abort();
		} catch {
			// ignore abort error
		}
		handle.abortController = null;
	}
	if (handle.ws) {
		try {
			handle.ws.close();
		} catch {
			// ignore close error
		}
		handle.ws = null;
	}
}

function closeAllBackgroundObservers(): void {
	backgroundObserverGeneration += 1;
	for (const key of [...backgroundObservers.keys()]) {
		closeBackgroundObserver(key);
	}
}

function botRunStateRank(state: BotRunState): number {
	switch (state) {
		case "queued":
			return 0;
		case "running":
			return 1;
		case "succeeded":
		case "failed":
		case "cancelled":
		case "skipped_overlap":
			return 2;
	}
}

function computeRosterUnreadCounts(
	messageUnreadCounts: Record<string, number> | undefined,
	briefings: readonly BotBriefing[] | undefined,
	validBotIds?: ReadonlySet<string>,
	mainBotId?: string | null,
): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const [key, count] of Object.entries(messageUnreadCounts ?? {})) {
		if (count > 0) merged[key] = count;
	}
	if (briefings && briefings.length > 0) {
		const unreadBriefingsByBot = new Map<string, number>();
		const validMainBotId = mainBotId && (!validBotIds || validBotIds.has(mainBotId)) ? mainBotId : null;
		for (const item of briefings) {
			if (item.tier !== "silent_log" && item.readAt === null && (!validBotIds || validBotIds.has(item.botId))) {
				unreadBriefingsByBot.set(item.botId, (unreadBriefingsByBot.get(item.botId) ?? 0) + 1);
				if (validMainBotId && item.botId !== validMainBotId) {
					unreadBriefingsByBot.set(validMainBotId, (unreadBriefingsByBot.get(validMainBotId) ?? 0) + 1);
				}
			}
		}
		for (const [botId, count] of unreadBriefingsByBot) {
			const key = `bot:${botId}`;
			merged[key] = (merged[key] ?? 0) + count;
		}
	}
	return merged;
}

function upsertBackgroundRun(runs: readonly BotRun[] | undefined, run: BotRun): BotRun[] {
	const current = runs ?? [];
	const prev = current.find(r => r.id === run.id);
	if (prev && botRunStateRank(run.state) < botRunStateRank(prev.state)) {
		return [...current];
	}
	const incoming: BotRun =
		run.state === "queued" && run.queueOrder === undefined && prev?.queueOrder !== undefined
			? { ...run, queueOrder: prev.queueOrder }
			: run;
	const next = upsertById([...current], incoming);
	next.sort((a, b) => b.createdAt - a.createdAt);
	return next.slice(0, MAX_BACKGROUND_RUNS);
}

function upsertBackgroundDelegation(
	delegations: readonly BotDelegation[] | undefined,
	delegation: BotDelegation,
): BotDelegation[] {
	const next = upsertById([...(delegations ?? [])], delegation);
	next.sort((a, b) => b.createdAt - a.createdAt);
	return next.slice(0, MAX_BACKGROUND_DELEGATIONS);
}

function extractLiveRosterFieldsFromBootstrap(
	snap: Partial<BotBootstrapSnapshot>,
	prev?: MultiHostRosterEntry,
): Pick<
	MultiHostRosterEntry,
	| "runs"
	| "routines"
	| "delegations"
	| "approvals"
	| "deferredApprovals"
	| "humanRequests"
	| "routineProposals"
	| "groupSessions"
	| "briefings"
	| "targetSummaries"
	| "computers"
	| "unreadCounts"
	| "messageUnreadCounts"
	| "failedAttention"
	| "dismissedFailedRunIds"
	| "pendingAttentionCount"
	| "latestSeq"
	| "activeCompanionCalls"
> {
	const bots = Array.isArray(snap.bots) ? snap.bots : (prev?.bots ?? []);
	const groups = Array.isArray(snap.groups) ? snap.groups : (prev?.groups ?? []);
	const botIds = new Set(bots.map(b => b.id));
	const groupIds = new Set(groups.map(g => g.id));
	const archivedGroupIds = new Set(groups.filter(g => g.archived).map(g => g.id));
	const isValidKey = (key: string) =>
		(key.startsWith("bot:") && botIds.has(key.slice(4))) || (key.startsWith("group:") && groupIds.has(key.slice(6)));

	const runs = Array.isArray(snap.runs)
		? [...snap.runs].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_BACKGROUND_RUNS)
		: (prev?.runs ?? []);
	const routines = Array.isArray(snap.routines) ? snap.routines : (prev?.routines ?? []);
	const delegations = Array.isArray(snap.delegations)
		? [...snap.delegations].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_BACKGROUND_DELEGATIONS)
		: (prev?.delegations ?? []);
	const approvals = Array.isArray(snap.approvals) ? snap.approvals : (prev?.approvals ?? []);
	const deferredApprovals = Array.isArray(snap.deferredApprovals)
		? snap.deferredApprovals
		: (prev?.deferredApprovals ?? []);
	const humanRequests = Array.isArray(snap.humanRequests) ? snap.humanRequests : (prev?.humanRequests ?? []);
	const routineProposals = Array.isArray(snap.routineProposals)
		? snap.routineProposals
		: (prev?.routineProposals ?? []);
	const groupSessions = Array.isArray(snap.groupSessions)
		? sortAndCapGroupSessions(snap.groupSessions)
		: (prev?.groupSessions ?? []);
	const briefings = Array.isArray(snap.briefings)
		? snap.briefings.filter(b => botIds.has(b.botId)).slice(0, MAX_MERGED_BRIEFINGS)
		: (prev?.briefings ?? []).filter(b => botIds.has(b.botId));

	const targetSummaries: Record<string, BotTargetSummary> = {};
	const rawSummaries = snap.targetSummaries ?? prev?.targetSummaries ?? {};
	for (const [key, summary] of Object.entries(rawSummaries)) {
		if (isValidKey(key)) targetSummaries[key] = summary;
	}
	const mergedTargetSummaries = mergeBriefingSummaryIntoTargets(targetSummaries, briefings, bots);

	const computers: Record<string, BotComputer> = {};
	const rawComputers = snap.computers ?? prev?.computers ?? {};
	for (const [botId, computer] of Object.entries(rawComputers)) {
		if (botIds.has(botId)) computers[botId] = computer;
	}

	const messageUnreadCounts: Record<string, number> = {};
	if (snap.targetSummaries !== undefined) {
		for (const [key, summary] of Object.entries(mergedTargetSummaries)) {
			if (key.startsWith("group:") && archivedGroupIds.has(key.slice(6))) continue;
			if (summary.unreadCount > 0) messageUnreadCounts[key] = summary.unreadCount;
		}
	} else if (prev?.messageUnreadCounts ?? prev?.unreadCounts) {
		for (const [key, count] of Object.entries(prev?.messageUnreadCounts ?? prev?.unreadCounts ?? {})) {
			if (count > 0 && isValidKey(key) && !(key.startsWith("group:") && archivedGroupIds.has(key.slice(6)))) {
				messageUnreadCounts[key] = count;
			}
		}
	}
	const mainBotId = bots.find(b => b.isMain)?.id ?? null;
	const unreadCounts = computeRosterUnreadCounts(messageUnreadCounts, briefings, botIds, mainBotId);

	const snapRunIds = Array.isArray(snap.runs) ? new Set(snap.runs.map(r => r.id)) : null;
	const dismissedFailedRunIds =
		prev?.dismissedFailedRunIds && prev.dismissedFailedRunIds.length > 0
			? snapRunIds
				? prev.dismissedFailedRunIds.filter(id => snapRunIds.has(id))
				: [...prev.dismissedFailedRunIds]
			: undefined;
	const dismissedSet = new Set(dismissedFailedRunIds ?? []);

	const failedAttention: Record<string, string> = {};
	for (const [key, runId] of Object.entries(prev?.failedAttention ?? {})) {
		if (
			isValidKey(key) &&
			!(key.startsWith("group:") && archivedGroupIds.has(key.slice(6))) &&
			!dismissedSet.has(runId) &&
			(!snapRunIds || snapRunIds.has(runId))
		) {
			failedAttention[key] = runId;
		}
	}
	const latestNonSilentByTarget = new Map<string, BotRun>();
	for (const run of runs) {
		if (run.state === "skipped_overlap" || isSilentBackgroundFailureRun(run, routines)) continue;
		const key = run.groupId ? `group:${run.groupId}` : `bot:${run.botId}`;
		if (!isValidKey(key)) continue;
		const prevLatest = latestNonSilentByTarget.get(key);
		const ts = run.endedAt ?? run.createdAt;
		if (!prevLatest || ts > (prevLatest.endedAt ?? prevLatest.createdAt)) {
			latestNonSilentByTarget.set(key, run);
		}
	}
	for (const [key, latest] of latestNonSilentByTarget) {
		if (latest.state === "succeeded" || latest.state === "running" || latest.state === "queued") {
			delete failedAttention[key];
		}
	}

	const pendingAttentionCount = countPendingAttentionFromCollections({
		approvals,
		deferredApprovals,
		humanRequests,
		routineProposals,
		delegations,
	});

	return {
		runs,
		routines,
		delegations,
		approvals,
		deferredApprovals,
		humanRequests,
		routineProposals,
		groupSessions,
		briefings,
		targetSummaries: mergedTargetSummaries,
		computers,
		unreadCounts,
		messageUnreadCounts,
		failedAttention,
		dismissedFailedRunIds,
		pendingAttentionCount,
		latestSeq:
			typeof snap.latestSeq === "number" && Number.isFinite(snap.latestSeq) ? snap.latestSeq : prev?.latestSeq,
		activeCompanionCalls: Array.isArray(snap.activeCompanionCalls) ? snap.activeCompanionCalls : undefined,
	};
}

export function buildActiveHostCacheEntry(state: BotHostState): MultiHostRosterEntry | null {
	if (!state.hostBootstrapLoaded) return null;
	const activeKey = resolveActiveHostKey(state);
	if (activeKey === "remote:unconfigured") return null;
	const prev = state.hostRostersByKey[activeKey];
	const messageUnreadCounts: Record<string, number> = { ...state.unreadCounts };
	const cachedBriefings = state.briefings.slice(0, MAX_MERGED_BRIEFINGS);
	const validBotIds = new Set(state.bots.map(b => b.id));
	const mainBotId = state.bots.find(b => b.isMain)?.id ?? null;
	const mergedUnreadCounts = computeRosterUnreadCounts(messageUnreadCounts, cachedBriefings, validBotIds, mainBotId);
	const dismissedFailedRunIds = Object.keys(state.dismissedFailedRunIds);
	return {
		hostKey: activeKey,
		status:
			state.hostMode === "local"
				? state.connected
					? "online"
					: "offline"
				: state.connected || state.connectionState === "connected"
					? "online"
					: "offline",
		latencyMs: prev?.latencyMs ?? null,
		appVersion: state.hostAppVersion,
		gitCommit: state.hostGitCommit,
		hostVersion: state.hostVersion,
		backend: state.hostMode === "local" ? "local" : state.hostBackend,
		capabilities: state.hostCapabilities,
		canSelfUpgrade: state.hostCapabilities.includes("host-upgrade"),
		bots: state.bots,
		groups: state.groups,
		pendingAttentionCount: countPendingAttentionFromCollections(state),
		runs: state.runs.slice(0, MAX_BACKGROUND_RUNS),
		routines: state.routines,
		delegations: state.delegations.slice(0, MAX_BACKGROUND_DELEGATIONS),
		approvals: state.approvals,
		deferredApprovals: state.deferredApprovals,
		humanRequests: state.humanRequests,
		routineProposals: state.routineProposals,
		groupSessions: state.groupSessions,
		briefings: cachedBriefings,
		targetSummaries: state.targetSummaries,
		computers: state.computers,
		unreadCounts: mergedUnreadCounts,
		messageUnreadCounts,
		failedAttention: state.failedAttention,
		dismissedFailedRunIds,
		resolvedBaseUrl: state.hostMode === "local" ? null : (state.connection?.baseUrl ?? prev?.resolvedBaseUrl ?? null),
		latestSeq: lastEventSeq > 0 ? lastEventSeq : prev?.latestSeq,
		loadedAt: Date.now(),
		error: state.error,
	};
}

/** Current monotonic host-switch generation for guards across async UI actions. */
export function getHostSwitchGeneration(): number {
	return modeSwitchGeneration;
}
let lastWakeReconnectAt = 0;
let jumpToRunNonce = 0;
let connectorSearchSeq = 0;
let reconnectTimer: NodeJS.Timeout | null = null;
let socketWatchdogTimer: NodeJS.Timeout | null = null;
let socketProbeTimer: NodeJS.Timeout | null = null;
let socketPingTimer: NodeJS.Timeout | null = null;
let socketHandshakeTimer: NodeJS.Timeout | null = null;
let postConnectSyncRetryTimer: NodeJS.Timeout | null = null;
let postConnectSyncRetryAttempt = 0;
let gapReconcileTimer: NodeJS.Timeout | null = null;
let messageLoadRetryTimer: NodeJS.Timeout | null = null;
let messageLoadRetryAttempt = 0;
let onlineCleanup: (() => void) | null = null;
let reconnectAttempts = 0;
let lastEventSeq = 0;
let lastSyncFailed = false;
let restorePromise: Promise<void> | null = null;
let syncPromise: Promise<void> | null = null;
let syncPromiseGen = -1;
let syncPromiseEpoch = -1;
let syncEpoch = 0;
let trailingSyncPending = false;
let localUnsubscribe: (() => void) | null = null;
let localSubscribedBridge: LocalBotsBridgeWithExecutive | null = null;
let deltaRafId: number | null = null;
let deltaFallbackTimer: NodeJS.Timeout | null = null;
let lastDeltaFlushAt = 0;
interface PendingDeltaEntry {
	delta: string;
	replace: boolean;
}
const pendingDmDeltas = new Map<string, PendingDeltaEntry>();
const pendingGroupDeltas = new Map<string, Map<string, PendingDeltaEntry>>();
const pendingThreadDeltas = new Map<string, PendingDeltaEntry>();
const phraseHoldTimers = new Map<string, NodeJS.Timeout>();
const pendingUnreadDividerByTarget = new Map<string, { lastReadAt: number | null; unreadCount: number }>();
const groupNotifyCooldownByGroup = new Map<string, number>();
const notifiedConcludedSessionIds = new Set<string>();
interface PendingGroupNotifyEntry {
	timer: NodeJS.Timeout;
	count: number;
	title: string;
	body: string;
	groupId: string;
	lastMsgId: string;
}
const pendingGroupNotifyTimers = new Map<string, PendingGroupNotifyEntry>();
const failedMessageLoadTargets = new Set<string>();
const loadMessagesGenByBot = new Map<string, number>();
const loadGroupMessagesGenByGroup = new Map<string, number>();

function markNotifiedConcludedSession(sessionId: string): void {
	if (notifiedConcludedSessionIds.has(sessionId)) return;
	notifiedConcludedSessionIds.add(sessionId);
	while (notifiedConcludedSessionIds.size > MAX_NOTIFIED_CONCLUDED_SESSIONS) {
		const oldest = notifiedConcludedSessionIds.values().next().value;
		if (oldest === undefined) break;
		notifiedConcludedSessionIds.delete(oldest);
	}
}

function clearPendingGroupNotifyTimer(groupId: string): void {
	const pending = pendingGroupNotifyTimers.get(groupId);
	if (!pending) return;
	clearTimeout(pending.timer);
	pendingGroupNotifyTimers.delete(groupId);
}

function clearAllPendingGroupNotifyTimers(): void {
	for (const pending of pendingGroupNotifyTimers.values()) {
		clearTimeout(pending.timer);
	}
	pendingGroupNotifyTimers.clear();
}

function abortPendingHostSwitch(): void {
	pendingSwitchGeneration += 1;
	if (pendingSwitchAbortController) {
		try {
			pendingSwitchAbortController.abort();
		} catch {
			// ignore abort error
		}
		pendingSwitchAbortController = null;
	}
}

type DeployResetPatch = Partial<Pick<BotHostState, "remoteDeploying" | "remoteDeployProgress" | "remoteDeployLogs">>;
let deployingConnectsActive = false;

function cancelActiveDeployForHostSwitch(wasDeploying: boolean): DeployResetPatch {
	if (!wasDeploying || !deployingConnectsActive) return {};
	deployingConnectsActive = false;
	deployGeneration += 1;
	deployConnectCommitGen = null;
	void getLocalBotsBridge()
		?.cancelRemoteDeploy?.()
		.catch(() => undefined);
	return { remoteDeploying: false, remoteDeployProgress: null, remoteDeployLogs: [] };
}

function abortInFlightConnectionOps(options?: { preserveUpgrade?: boolean }): { abortedUpgrade: boolean } {
	abortPendingHostSwitch();
	connectorSearchSeq += 1;
	remoteModelsReqSeq += 1;
	briefingsReqSeq += 1;
	briefingsLoadSeq += 1;
	openLoopsReqSeq += 1;
	deferredApprovalsReqSeq += 1;
	humanRequestsReqSeq += 1;
	mcpStatusReqSeq += 1;
	if (connectionAbortController) {
		try {
			connectionAbortController.abort();
		} catch {
			// ignore abort error
		}
		connectionAbortController = null;
	}
	if (!options?.preserveUpgrade && upgradingHostIsActive && upgradeAbortController) {
		try {
			upgradeAbortController.abort();
		} catch {
			// ignore abort error
		}
		upgradeAbortController = null;
		upgradingHostIsActive = false;
		return { abortedUpgrade: true };
	}
	return { abortedUpgrade: false };
}

function getConnectionAbortSignal(): AbortSignal | undefined {
	if (typeof AbortController === "undefined") return undefined;
	if (!connectionAbortController || connectionAbortController.signal.aborted) {
		connectionAbortController = new AbortController();
	}
	return connectionAbortController.signal;
}

function combineAbortSignals(timeoutMs: number, ...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
	const active = signals.filter((s): s is AbortSignal => Boolean(s));
	const timeoutSignal =
		typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
			? AbortSignal.timeout(timeoutMs)
			: undefined;
	if (timeoutSignal) active.push(timeoutSignal);
	if (active.length === 0) return undefined;
	if (active.length === 1) return active[0];
	if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
		return AbortSignal.any(active);
	}
	if (typeof AbortController === "undefined") return active[0];
	const controller = new AbortController();
	for (const s of active) {
		if (s.aborted) {
			controller.abort(s.reason);
			return controller.signal;
		}
		s.addEventListener("abort", () => controller.abort(s.reason), { once: true });
	}
	return controller.signal;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const onAbort = () => {
		clearTimeout(timer);
		resolve(false);
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve(true);
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

function emptyTransientHostState() {
	autonomySnapshot404ForUrl = null;
	clearAllAsideState();
	return {
		hostVersion: null as string | null,
		hostAppVersion: null as string | null,
		hostGitCommit: null as string | null,
		hostBackend: null as RemoteHostBackend | "local" | null,
		hostPlatform: null as string | null,
		hostCapabilities: [] as string[],
		hostBootstrapLoaded: false,
		hostSafeMode: null as BotHostSafeModeInfo | null,
		mcpStatus: null as BotMcpServerStatus | null,
		mcpLoading: false,
		mcpError: null as string | null,
		bots: [] as BotProfile[],
		groups: [] as BotGroup[],
		groupSessions: [] as BotGroupSession[],
		routines: [] as BotRoutine[],
		routineProposals: [] as BotRoutineProposal[],
		runs: [] as BotRun[],
		approvals: [] as BotApproval[],
		audit: [] as BotAuditEntry[],
		logsByBot: {} as Record<string, BotLogEntry[]>,
		unreadLogErrorsByBot: {} as Record<string, number>,
		dailyRoutineRunsByBot: {} as Record<string, number>,
		dailyCostByBot: {} as Record<string, number>,
		memoryRevByScope: {} as Record<string, number>,
		remoteModels: [] as Array<{ id: string; provider: string; name?: string }>,
		remoteModelsLoaded: false,
		remoteModelsLoading: false,
		remoteModelsError: null as string | null,
		syncingModelCatalog: false,
		delegations: [] as BotDelegation[],
		messages: {} as Record<string, BotMessage[]>,
		groupMessages: {} as Record<string, BotGroupMessage[]>,
		computers: {} as Record<string, BotComputer>,
		containerStats: {} as Record<string, BotContainerStats>,
		filesCache: {} as Record<string, Record<string, BotFileEntry[]>>,
		streaming: {} as Record<string, string>,
		groupStreaming: {} as Record<string, Record<string, string>>,
		toolSteps: {} as Record<string, BotToolStep[]>,
		workingPhrases: {} as Record<string, string>,
		unreadCounts: {} as Record<string, number>,
		failedAttention: {} as Record<string, string>,
		dismissedFailedRunIds: {} as Record<string, true>,
		draftsByTarget: {} as Record<string, { text: string; attachments: BotAttachment[] }>,
		uncertainSendsByTarget: {} as Record<string, UncertainSendRecord[]>,
		lateConfirmedSendsByTarget: {} as Record<string, LateConfirmedSend>,
		unreadDividerMessageIdByTarget: {} as Record<string, string>,
		jumpToRunRequest: null as BotJumpToRunRequest | null,
		targetSummaries: {} as Record<string, BotTargetSummary>,
		messagesLoadedByBot: {} as Record<string, boolean>,
		groupMessagesLoaded: {} as Record<string, boolean>,
		hasMoreMessagesByBot: {} as Record<string, boolean>,
		hasMoreMessagesByThread: {} as Record<string, boolean>,
		hasMoreGroupMessages: {} as Record<string, boolean>,
		loadingOlderByTarget: {} as Record<string, boolean>,
		optimisticQueuedIds: {} as Record<string, true>,
		reconnectingSince: null as number | null,
		skillsByBot: {} as Record<string, BotSkillItem[]>,
		connectorSnapshot: null as BotConnectorSnapshot | null,
		connectorSnapshotBotId: null as string | null,
		connectorItemsByKey: {} as Record<string, BotConnectorItem>,
		removedConnectorKeys: {} as Record<string, true>,
		connectorsLoading: false,
		connectorsLoadingBotId: null as string | null,
		connectorsError: null as string | null,
		busyConnectorKey: null as string | null,
		pendingOAuth: null as BotConnectorOAuthPrompt | null,
		migratingToRemote: false,
		lastMigrationResult: null as BotMigrationResult | null,
		briefings: [] as BotBriefing[],
		briefingsLoading: false,
		openLoops: [] as BotOpenLoop[],
		openLoopsLoading: false,
		deferredApprovals: [] as BotDeferredApproval[],
		humanRequests: [] as BotHumanRequest[],
		brainFiles: [] as BotBrainFileEntry[],
		brainCommits: [] as BotBrainCommit[],
		executiveSettings: null as BotExecutiveSettings | null,
		activityHealth: [] as BotActivityHealthItem[],
		autonomySnapshot: null as BotAutonomySnapshot | null,
		autonomySnapshotLoading: false,
		autonomySnapshotError: null as string | null,
		agentWaits: [] as BotAgentWait[],
		companionNodes: [] as CompanionNodeInfo[],
		companionLocalStatus: null as CompanionLocalStatus | null,
		channelStatuses: [] as BotChannelStatusItem[],
		workspaceSettings: { ...DEFAULT_WORKSPACE_SETTINGS },
		lastBudgetAlert: null as BotBudgetAlertEvent | null,
		contextUsageByBot: {} as Record<string, BotContextUsageSnapshot>,
		promptSuggestionsByBot: {} as Record<string, string | null>,
		asideByBot: {} as Record<string, BotAsideSnapshot | null>,
		threadsByBot: {} as Record<string, BotThread[]>,
		activeThreadIdByBot: {} as Record<string, string | null>,
		threadMessages: {} as Record<string, BotMessage[]>,
		threadMessagesLoaded: {} as Record<string, boolean>,
		streamingByThread: {} as Record<string, string>,
		activeBotId: null as string | null,
		activeTarget: null as BotTarget | null,
	};
}

function getLocalBotsBridge(): LocalBotsBridgeWithExecutive | undefined {
	return typeof window !== "undefined" ? (window.omp?.bots as LocalBotsBridgeWithExecutive | undefined) : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapArrayPayload<T>(raw: unknown, keys: readonly string[]): T[] {
	if (Array.isArray(raw)) return raw as T[];
	if (isPlainRecord(raw)) {
		for (const key of keys) {
			const candidate = raw[key];
			if (Array.isArray(candidate)) return candidate as T[];
		}
	}
	return [];
}

function unwrapObjectPayload<T extends object>(raw: unknown, keys: readonly string[]): T | null {
	if (!isPlainRecord(raw)) return null;
	for (const key of keys) {
		if (key in raw) {
			const candidate = raw[key];
			return isPlainRecord(candidate) ? (candidate as T) : null;
		}
	}
	return raw as T;
}

function unwrapStringPayload(raw: unknown, keys: readonly string[]): string {
	if (typeof raw === "string") return raw;
	if (isPlainRecord(raw)) {
		for (const key of keys) {
			const candidate = raw[key];
			if (typeof candidate === "string") return candidate;
		}
	}
	return "";
}

function unwrapCompanionLocalStatus(raw: unknown): CompanionLocalStatus | null {
	const candidate = unwrapObjectPayload<Record<string, unknown>>(raw, ["status", "companionStatus"]);
	if (!candidate) return null;
	if (typeof candidate.connected !== "boolean" || typeof candidate.nodeId !== "string") return null;
	const rawPeers = Array.isArray(candidate.peers) ? candidate.peers : null;
	const peers = rawPeers
		? rawPeers
				.filter(
					(item): item is Record<string, unknown> => isPlainRecord(item) && typeof item.remoteUrl === "string",
				)
				.map(item => ({
					remoteUrl: item.remoteUrl as string,
					connected: item.connected === true,
					lastSyncAt: typeof item.lastSyncAt === "string" ? item.lastSyncAt : null,
					error: typeof item.error === "string" ? item.error : null,
				}))
		: undefined;
	return {
		connected: candidate.connected,
		remoteUrl: typeof candidate.remoteUrl === "string" ? candidate.remoteUrl : null,
		nodeId: candidate.nodeId,
		lastSyncAt: typeof candidate.lastSyncAt === "string" ? candidate.lastSyncAt : null,
		error: typeof candidate.error === "string" ? candidate.error : null,
		...(peers && peers.length > 0 ? { peers } : {}),
	};
}

function prependOrUpsertById<T extends { id: string }>(items: T[], item: T, maxLen = 200): T[] {
	const idx = items.findIndex(existing => existing.id === item.id);
	if (idx === -1) return [item, ...items].slice(0, maxLen);
	const next = [...items];
	next[idx] = item;
	return next;
}

function sortAndCapGroupSessions(sessions: readonly BotGroupSession[], maxLen = MAX_GROUP_SESSIONS): BotGroupSession[] {
	return [...sessions].sort((a, b) => b.startedAt - a.startedAt).slice(0, maxLen);
}

function upsertGroupSession(
	sessions: readonly BotGroupSession[],
	incoming: BotGroupSession,
	maxLen = MAX_GROUP_SESSIONS,
): BotGroupSession[] {
	const idx = sessions.findIndex(existing => existing.id === incoming.id);
	const next = idx === -1 ? [...sessions, incoming] : sessions.map((s, i) => (i === idx ? incoming : s));
	return sortAndCapGroupSessions(next, maxLen);
}

function mergeScopedByBotId<T extends { id: string; botId: string }>(
	existing: T[],
	incoming: T[],
	scopedBotId?: string,
): T[] {
	if (!scopedBotId) return incoming;
	const incomingIds = new Set(incoming.map(item => item.id));
	const preserved = existing.filter(item => item.botId !== scopedBotId && !incomingIds.has(item.id));
	return [...incoming, ...preserved];
}

function prependBrainCommit(commits: BotBrainCommit[], commit: BotBrainCommit, maxLen = 200): BotBrainCommit[] {
	return [commit, ...commits.filter(existing => existing.sha !== commit.sha)].slice(0, maxLen);
}

function readPreferredMode(): BotHostMode | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const val = localStorage.getItem(MODE_PREFERENCE_KEY);
		if (val === "local" || val === "local-docker" || val === "remote") return val;
	} catch {
		// ignore storage failure
	}
	return null;
}

function writePreferredMode(mode: BotHostMode): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(MODE_PREFERENCE_KEY, mode);
		}
	} catch {
		// ignore storage failure
	}
}

function writeActiveHostKey(hostKey: string): void {
	if (!hostKey || hostKey === "remote:unconfigured") return;
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(ACTIVE_HOST_KEY_STORAGE_KEY, hostKey);
		}
	} catch {
		// ignore storage failure
	}
}

function readDisplayPrefs(): BotChatDisplayPrefs {
	try {
		if (typeof localStorage === "undefined") return { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS };
		const raw = localStorage.getItem(DISPLAY_PREFS_KEY);
		if (!raw) return { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS };
		const parsed = JSON.parse(raw) as Partial<BotChatDisplayPrefs>;
		const showToolSteps = typeof parsed.showToolSteps === "boolean" ? parsed.showToolSteps : false;
		const delegationDisplay: BotDelegationDisplayMode =
			parsed.delegationDisplay === "compact" ||
			parsed.delegationDisplay === "detailed" ||
			parsed.delegationDisplay === "hidden"
				? parsed.delegationDisplay
				: "compact";
		return { showToolSteps, delegationDisplay };
	} catch {
		return { ...DEFAULT_BOT_CHAT_DISPLAY_PREFS };
	}
}

function writeDisplayPrefs(prefs: BotChatDisplayPrefs): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(DISPLAY_PREFS_KEY, JSON.stringify(prefs));
		}
	} catch {
		// ignore storage failure
	}
}

function defaultHostMode(): BotHostMode {
	if (getLocalBotsBridge()) {
		return readPreferredMode() ?? "local";
	}
	return "remote";
}

function isRemoteTransport(state: BotHostState): boolean {
	if (state.hostMode === "remote" || state.hostMode === "local-docker") {
		if (state.connection || !getLocalBotsBridge()) return true;
	}
	if (!getLocalBotsBridge()) return true;
	return state.connection !== null && state.hostMode !== "local";
}

function safeWsSend(ws: WebSocket | null | undefined, payload: Record<string, unknown>): boolean {
	if (!ws || typeof ws.send !== "function") return false;
	if (typeof ws.readyState === "number" && ws.readyState >= 2) return false;
	try {
		ws.send(JSON.stringify(payload));
		return true;
	} catch {
		return false;
	}
}

function clearTimers(): void {
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
	if (socketWatchdogTimer) {
		clearTimeout(socketWatchdogTimer);
		socketWatchdogTimer = null;
	}
	if (socketProbeTimer) {
		clearTimeout(socketProbeTimer);
		socketProbeTimer = null;
	}
	if (socketPingTimer) {
		clearInterval(socketPingTimer);
		socketPingTimer = null;
	}
	if (socketHandshakeTimer) {
		clearTimeout(socketHandshakeTimer);
		socketHandshakeTimer = null;
	}
	if (postConnectSyncRetryTimer) {
		clearTimeout(postConnectSyncRetryTimer);
		postConnectSyncRetryTimer = null;
	}
	postConnectSyncRetryAttempt = 0;
	if (gapReconcileTimer) {
		clearTimeout(gapReconcileTimer);
		gapReconcileTimer = null;
	}
	if (messageLoadRetryTimer) {
		clearTimeout(messageLoadRetryTimer);
		messageLoadRetryTimer = null;
	}
	messageLoadRetryAttempt = 0;
}

function clearDeltaBuffer(): void {
	if (deltaRafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
		window.cancelAnimationFrame(deltaRafId);
	}
	deltaRafId = null;
	if (deltaFallbackTimer !== null) {
		clearTimeout(deltaFallbackTimer);
		deltaFallbackTimer = null;
	}
	lastDeltaFlushAt = 0;
	pendingDmDeltas.clear();
	pendingGroupDeltas.clear();
	pendingThreadDeltas.clear();
}

function closeSocket(): void {
	socketGeneration += 1;
	clearTimers();
	clearDeltaBuffer();
	lastEventSeq = 0;
	onlineCleanup?.();
	onlineCleanup = null;
	reconnectAttempts = 0;
	if (socket) {
		try {
			socket.close();
		} catch {
			// ignore close failure
		}
		socket = null;
	}
}

function teardownLocalSubscription(): void {
	if (localUnsubscribe) {
		try {
			localUnsubscribe();
		} catch {
			// ignore unsubscribe failure
		}
		localUnsubscribe = null;
	}
	localSubscribedBridge = null;
}

function clearPhraseTimers(): void {
	for (const timer of phraseHoldTimers.values()) clearTimeout(timer);
	phraseHoldTimers.clear();
}

function readLegacyStoredConnection(): BotHostConnection | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const raw = localStorage.getItem(LEGACY_CONNECTION_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<BotHostConnection>;
		if (typeof parsed.baseUrl === "string" && typeof parsed.token === "string") {
			return { baseUrl: normalizeBaseUrl(parsed.baseUrl), token: parsed.token };
		}
	} catch {
		// ignore corrupt storage
	}
	return null;
}

function clearLegacyStoredConnection(): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.removeItem(LEGACY_CONNECTION_KEY);
		}
	} catch {
		// ignore storage cleanup failure
	}
}

interface StoredSecureConnection extends BotHostConnection {
	isLocalDocker: boolean;
}

async function readSecureConnection(): Promise<StoredSecureConnection | null> {
	const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
	const legacy = readLegacyStoredConnection();
	if (legacy) {
		if (store) {
			try {
				await store.setCredential(legacy);
				clearLegacyStoredConnection();
			} catch {
				// ignore legacy migration failure
			}
		}
		return { ...legacy, isLocalDocker: isLocalDockerHostUrl(legacy.baseUrl) };
	}
	if (!store) return null;
	try {
		const saved = await store.getCredential();
		if (saved) {
			const baseUrl = normalizeBaseUrl(saved.baseUrl);
			return {
				baseUrl,
				token: saved.token,
				isLocalDocker: saved.saveToSavedHosts === false || isLocalDockerHostUrl(baseUrl),
			};
		}
	} catch {
		// ignore credential read failure
	}
	return null;
}

async function writeSecureConnection(
	connection: BotHostConnection & {
		name?: string;
		description?: string | null;
		lastPairingCode?: string | null;
		sshHost?: string | null;
		sshPort?: number | null;
		sshUser?: string | null;
		sshIdentityFile?: string | null;
		exposureMode?: RemoteExposureMode | null;
		hostPort?: number | null;
		remoteDir?: string | null;
		publicUrl?: string | null;
		backend?: RemoteHostBackend | null;
		hostVersion?: string | null;
		appVersion?: string | null;
		gitCommit?: string | null;
		saveToSavedHosts?: boolean;
		replaceSavedHostId?: string;
	},
): Promise<void> {
	const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
	if (store) {
		await store.setCredential(connection);
	}
	clearLegacyStoredConnection();
}

async function clearSecureConnection(): Promise<void> {
	clearLegacyStoredConnection();
	const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
	if (store?.clearCredential) {
		try {
			await store.clearCredential();
		} catch {
			// ignore credential clear failure
		}
	}
}

function normalizeBaseUrl(raw: string): string {
	return normalizeHostUrl(raw);
}

/**
 * Build ordered, deduplicated HTTP(S) candidate URLs for a saved remote host.
 * Primary `baseUrl` is tried first, followed by `publicUrl` and direct `sshHost:hostPort`
 * so a dead Quick Tunnel or switched network can fail over seamlessly.
 */
export function buildCandidateHostUrls(
	host?: Pick<SavedRemoteHost, "baseUrl" | "publicUrl" | "sshHost" | "hostPort"> | null,
	primaryUrl?: string | null,
): string[] {
	return getSavedHostCandidateUrls(host, primaryUrl);
}

async function probeSingleEventTicketUrl(
	baseUrl: string,
	token: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ baseUrl: string; ticket: string }> {
	if (signal?.aborted) {
		throw new Error("Connection cancelled.");
	}
	const reqSignal = combineAbortSignals(timeoutMs, signal);
	const res = await fetch(`${baseUrl}/api/events`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
		},
		...(reqSignal ? { signal: reqSignal } : {}),
	});
	if (!res.ok) {
		const body = await res.text();
		const err: BotApiError = new Error(errorMessageFromBody(res.status, body));
		err.status = res.status;
		err.body = body;
		const parsedBody = tryParseJsonRecord(body);
		const safeModeInfo = parseSafeModePayload(parsedBody);
		if (safeModeInfo) {
			err.safeModeInfo = safeModeInfo;
			err.safeModeBaseUrl = baseUrl;
			err.safeModeMeta = extractSafeModeHostMeta(parsedBody);
		}
		throw err;
	}
	const data = (await res.json()) as { ticket?: unknown };
	if (typeof data.ticket !== "string" || !data.ticket) {
		throw new Error("Server returned an invalid event ticket.");
	}
	return { baseUrl, ticket: data.ticket };
}

function isFatalProbeError(error: unknown, outerSignal?: AbortSignal): boolean {
	if (outerSignal?.aborted) return true;
	const apiErr = error as BotApiError | undefined;
	return apiErr?.status === 401 || apiErr?.status === 403 || Boolean(apiErr?.safeModeInfo);
}

async function probeEventTicketOnce(
	urls: string[],
	token: string,
	signal?: AbortSignal,
	primaryTimeoutMs = 15_000,
	fallbackTimeoutMs = 10_000,
): Promise<{ baseUrl: string; ticket: string; usedFallback: boolean }> {
	if (urls.length === 0) {
		throw new Error("Unable to reach remote Bot Host.");
	}
	if (urls.length === 1) {
		const res = await probeSingleEventTicketUrl(urls[0]!, token, primaryTimeoutMs, signal);
		return { ...res, usedFallback: false };
	}

	// Multi-path hedged probing: try primary URL first; if it fails fast or stalls past
	// PROBE_HEDGE_STAGGER_MS (e.g. dead Tailscale route while LAN/publicUrl is healthy),
	// race the remaining candidate URLs in parallel and take the first healthy answer.
	const raceController = typeof AbortController !== "undefined" ? new AbortController() : null;
	const onOuterAbort = () => raceController?.abort(signal?.reason);
	signal?.addEventListener("abort", onOuterAbort, { once: true });
	const combinedSignal = raceController ? raceController.signal : signal;

	const deferred = Promise.withResolvers<{ baseUrl: string; ticket: string; usedFallback: boolean }>();
	let settled = false;
	let fallbackStarted = false;
	let remaining = urls.length;
	let lastError: unknown = null;
	let hedgeTimer: NodeJS.Timeout | null = null;

	const finishSuccess = (result: { baseUrl: string; ticket: string; usedFallback: boolean }) => {
		if (settled) return;
		settled = true;
		if (hedgeTimer) {
			clearTimeout(hedgeTimer);
			hedgeTimer = null;
		}
		markBaseUrlHealthy(result.baseUrl);
		if (result.usedFallback && urls[0] && urls[0] !== result.baseUrl) {
			markBaseUrlUnhealthy(urls[0]);
		}
		raceController?.abort();
		deferred.resolve(result);
	};

	const finishFailure = (err: unknown) => {
		if (settled) return;
		settled = true;
		if (hedgeTimer) {
			clearTimeout(hedgeTimer);
			hedgeTimer = null;
		}
		raceController?.abort();
		deferred.reject(err instanceof Error ? err : new Error("Unable to reach remote Bot Host."));
	};

	const launchFallbackUrls = () => {
		if (settled || fallbackStarted) return;
		fallbackStarted = true;
		if (hedgeTimer) {
			clearTimeout(hedgeTimer);
			hedgeTimer = null;
		}
		for (let i = 1; i < urls.length; i += 1) {
			const url = urls[i]!;
			void probeSingleEventTicketUrl(url, token, fallbackTimeoutMs, combinedSignal).then(
				res => finishSuccess({ ...res, usedFallback: true }),
				err => {
					if (settled) return;
					if (isFatalProbeError(err, signal)) {
						finishFailure(err);
						return;
					}
					lastError = err;
					remaining -= 1;
					if (remaining <= 0) finishFailure(lastError);
				},
			);
		}
	};

	hedgeTimer = setTimeout(launchFallbackUrls, PROBE_HEDGE_STAGGER_MS);
	void probeSingleEventTicketUrl(urls[0]!, token, primaryTimeoutMs, combinedSignal).then(
		res => finishSuccess({ ...res, usedFallback: false }),
		err => {
			if (settled) return;
			if (isFatalProbeError(err, signal)) {
				finishFailure(err);
				return;
			}
			lastError = err;
			remaining -= 1;
			if (remaining <= 0) {
				finishFailure(lastError);
				return;
			}
			launchFallbackUrls();
		},
	);

	try {
		return await deferred.promise;
	} finally {
		signal?.removeEventListener("abort", onOuterAbort);
		if (hedgeTimer) clearTimeout(hedgeTimer);
	}
}

async function probeEventTicket(
	urls: string[],
	token: string,
	signal?: AbortSignal,
	primaryTimeoutMs = 15_000,
	fallbackTimeoutMs = 10_000,
	options?: { transientRetries?: number },
): Promise<{ baseUrl: string; ticket: string; usedFallback: boolean }> {
	const maxRetries = Math.max(0, options?.transientRetries ?? 0);
	let lastError: unknown = null;
	for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
		try {
			return await probeEventTicketOnce(urls, token, signal, primaryTimeoutMs, fallbackTimeoutMs);
		} catch (error) {
			lastError = error;
			if (attempt >= maxRetries || isFatalProbeError(error, signal)) {
				throw error;
			}
			const slept = await abortableSleep(300, signal);
			if (!slept) throw error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error("Unable to reach remote Bot Host.");
}

interface SafeModeHostMeta {
	capabilities?: string[];
	hostVersion?: string;
	appVersion?: string;
}

interface SafeModeProbeResult extends SafeModeHostMeta {
	baseUrl: string;
	safeMode: BotHostSafeModeInfo;
}

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return isPlainRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function extractNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function extractSafeModeHostMeta(data: Record<string, unknown> | null): SafeModeHostMeta {
	if (!data) return {};
	const capabilities = Array.isArray(data.capabilities)
		? data.capabilities.filter((c): c is string => typeof c === "string")
		: undefined;
	const hostVersion = extractNonEmptyString(data.hostVersion);
	const appVersion = extractNonEmptyString(data.appVersion);
	return {
		...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
		...(hostVersion ? { hostVersion } : {}),
		...(appVersion ? { appVersion } : {}),
	};
}

function parseSafeModePayload(raw: unknown): BotHostSafeModeInfo | null {
	if (!isPlainRecord(raw)) return null;
	const nestedSafe = isPlainRecord(raw.safeMode) ? raw.safeMode : null;
	const isSafe = raw.safeMode === true || nestedSafe?.active === true;
	if (!isSafe) return null;
	const nestedInfo = isPlainRecord(raw.safeModeInfo) ? raw.safeModeInfo : null;
	const src: Record<string, unknown> = nestedSafe ?? (nestedInfo ? { ...raw, ...nestedInfo } : raw);
	const reason =
		extractNonEmptyString(src.safeModeReason) ??
		extractNonEmptyString(src.reason) ??
		extractNonEmptyString(raw.safeModeReason) ??
		extractNonEmptyString(raw.reason) ??
		extractNonEmptyString(src.error) ??
		extractNonEmptyString(raw.error) ??
		"Remote host is running in Safe Mode.";
	const dbSchemaVersion =
		typeof src.dbSchemaVersion === "number"
			? src.dbSchemaVersion
			: src.dbSchemaVersion === null
				? null
				: typeof raw.dbSchemaVersion === "number"
					? raw.dbSchemaVersion
					: raw.dbSchemaVersion === null
						? null
						: undefined;
	const hostSchemaVersion =
		typeof src.hostSchemaVersion === "number"
			? src.hostSchemaVersion
			: src.hostSchemaVersion === null
				? null
				: typeof raw.hostSchemaVersion === "number"
					? raw.hostSchemaVersion
					: raw.hostSchemaVersion === null
						? null
						: undefined;
	const crashCount =
		typeof src.crashCount === "number"
			? src.crashCount
			: typeof raw.crashCount === "number"
				? raw.crashCount
				: undefined;
	const recoveryHint =
		extractNonEmptyString(src.recoveryHint) ??
		extractNonEmptyString(raw.recoveryHint) ??
		"Upgrade the remote host to a newer version to recover safely.";
	const enteredAt =
		typeof src.enteredAt === "number"
			? src.enteredAt
			: typeof raw.enteredAt === "number"
				? raw.enteredAt
				: Date.now();
	return {
		active: true,
		reason,
		...(dbSchemaVersion !== undefined ? { dbSchemaVersion } : {}),
		...(hostSchemaVersion !== undefined ? { hostSchemaVersion } : {}),
		...(crashCount !== undefined ? { crashCount } : {}),
		recoveryHint,
		enteredAt,
	};
}

async function probeRemoteSafeMode(
	urls: string[],
	token?: string,
	signal?: AbortSignal,
): Promise<SafeModeProbeResult | null> {
	for (const baseUrl of urls) {
		if (signal?.aborted) return null;
		const healthSignal = combineAbortSignals(6_000, signal);
		try {
			const healthRes = await fetch(`${baseUrl}/health`, healthSignal ? { signal: healthSignal } : undefined);
			const healthText = await healthRes.text().catch(() => "");
			const healthData = tryParseJsonRecord(healthText);
			const safeMode = parseSafeModePayload(healthData);
			if (safeMode) {
				return {
					baseUrl,
					safeMode,
					...extractSafeModeHostMeta(healthData),
				};
			}
		} catch {
			// continue to /api/host/info or next URL
		}
		if (token && !signal?.aborted) {
			const infoSignal = combineAbortSignals(6_000, signal);
			try {
				const infoRes = await fetch(`${baseUrl}/api/host/info`, {
					headers: { authorization: `Bearer ${token}` },
					...(infoSignal ? { signal: infoSignal } : {}),
				});
				const infoText = await infoRes.text().catch(() => "");
				const infoData = tryParseJsonRecord(infoText);
				const safeMode = parseSafeModePayload(infoData);
				if (safeMode) {
					return {
						baseUrl,
						safeMode,
						...extractSafeModeHostMeta(infoData),
					};
				}
			} catch {
				// try next candidate URL
			}
		}
	}
	return null;
}

function unwrapMcpStatusPayload(raw: unknown): BotMcpServerStatus | null {
	const rec = unwrapObjectPayload<Record<string, unknown>>(raw, ["status", "mcp"]);
	if (!rec || typeof rec.enabled !== "boolean") return null;
	const grants = Array.isArray(rec.grants) ? (rec.grants as BotMcpGrantPublic[]) : [];
	const endpointUrl = typeof rec.endpointUrl === "string" && rec.endpointUrl.trim() ? rec.endpointUrl.trim() : null;
	const port = typeof rec.port === "number" ? rec.port : rec.port === null ? null : undefined;
	const requestedPort =
		typeof rec.requestedPort === "number" ? rec.requestedPort : rec.requestedPort === null ? null : undefined;
	const portConflictWarning =
		typeof rec.portConflictWarning === "string"
			? rec.portConflictWarning
			: rec.portConflictWarning === null
				? null
				: undefined;
	return {
		enabled: rec.enabled,
		endpointUrl,
		...(port !== undefined ? { port } : {}),
		...(requestedPort !== undefined ? { requestedPort } : {}),
		...(portConflictWarning !== undefined ? { portConflictWarning } : {}),
		grants,
	};
}

function unwrapMcpGrantPayload(raw: unknown): BotMcpGrantPublic | null {
	const rec = unwrapObjectPayload<Record<string, unknown>>(raw, ["grant"]);
	if (!rec || typeof rec.id !== "string" || typeof rec.name !== "string") return null;
	return rec as unknown as BotMcpGrantPublic;
}

function unwrapCreateMcpGrantResult(raw: unknown): CreateBotMcpGrantResult | null {
	if (!isPlainRecord(raw)) return null;
	const grant = unwrapMcpGrantPayload(raw.grant);
	const token = typeof raw.token === "string" ? raw.token : null;
	if (!grant || !token) return null;
	return { grant, token };
}

function errorMessageFromBody(status: number, body: string): string {
	const trimmed = body.trim();
	if (!trimmed) return `The server rejected the request (${status}).`;
	try {
		const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
		if (typeof parsed.error === "string" && parsed.error.trim()) {
			return `The server rejected the request (${status}). The server said: ${parsed.error.trim()}`;
		}
		if (
			parsed.error &&
			typeof parsed.error === "object" &&
			"message" in parsed.error &&
			typeof (parsed.error as { message?: unknown }).message === "string"
		) {
			const message = (parsed.error as { message: string }).message.trim();
			if (message) return `The server rejected the request (${status}). The server said: ${message}`;
		}
		if (typeof parsed.message === "string" && parsed.message.trim()) {
			return `The server rejected the request (${status}). The server said: ${parsed.message.trim()}`;
		}
	} catch {
		// fall back to text snippet
	}
	return `The server rejected the request (${status}). The server said: ${trimmed.slice(0, 300)}`;
}

interface BotApiError extends Error {
	status?: number;
	body?: string;
	safeModeInfo?: BotHostSafeModeInfo;
	safeModeBaseUrl?: string;
	safeModeMeta?: SafeModeHostMeta;
}

const MAX_UNCERTAIN_SENDS_PER_TARGET = 10;
const UNCERTAIN_SEND_TTL_MS = 10 * 60_000;
let lateConfirmedSendNonce = 0;

function isUncertainSendError(error: unknown): boolean {
	if (!error) return false;
	const apiErr = error as BotApiError;
	if (typeof apiErr.status === "number") {
		return apiErr.status === 408 || apiErr.status === 502 || apiErr.status === 504;
	}
	return true;
}

function appendUncertainSend(
	map: Record<string, UncertainSendRecord[]>,
	targetKey: string,
	entry: UncertainSendRecord,
): Record<string, UncertainSendRecord[]> {
	const cutoff = entry.recordedAt - UNCERTAIN_SEND_TTL_MS;
	const prev = (map[targetKey] ?? []).filter(
		item => item.recordedAt >= cutoff && item.clientMessageId !== entry.clientMessageId,
	);
	const next = [...prev, entry].slice(-MAX_UNCERTAIN_SENDS_PER_TARGET);
	return { ...map, [targetKey]: next };
}

function reconcileUncertainSendsByIds(
	state: Pick<BotHostState, "uncertainSendsByTarget" | "lateConfirmedSendsByTarget">,
	targetKey: string,
	clientMessageIds: Iterable<string>,
): {
	uncertainSendsByTarget?: Record<string, UncertainSendRecord[]>;
	lateConfirmedSendsByTarget?: Record<string, LateConfirmedSend>;
	matched: boolean;
} {
	const entries = state.uncertainSendsByTarget[targetKey];
	if (!entries || entries.length === 0) return { matched: false };
	const incomingSet = new Set<string>();
	for (const id of clientMessageIds) {
		if (id) incomingSet.add(id);
	}
	if (incomingSet.size === 0) return { matched: false };
	let latestMatched: UncertainSendRecord | null = null;
	const remaining: UncertainSendRecord[] = [];
	for (const entry of entries) {
		if (incomingSet.has(entry.clientMessageId)) {
			latestMatched = entry;
		} else {
			remaining.push(entry);
		}
	}
	if (!latestMatched) return { matched: false };
	const nextUncertain = { ...state.uncertainSendsByTarget };
	if (remaining.length > 0) nextUncertain[targetKey] = remaining;
	else delete nextUncertain[targetKey];
	const confirmed: LateConfirmedSend = {
		clientMessageId: latestMatched.clientMessageId,
		text: latestMatched.text,
		attachmentIds: latestMatched.attachmentIds,
		confirmedAt: Date.now(),
		nonce: ++lateConfirmedSendNonce,
	};
	return {
		matched: true,
		uncertainSendsByTarget: nextUncertain,
		lateConfirmedSendsByTarget: {
			...state.lateConfirmedSendsByTarget,
			[targetKey]: confirmed,
		},
	};
}

function isTransientApiError(error: unknown, outerSignal?: AbortSignal): boolean {
	if (outerSignal?.aborted) return false;
	const apiErr = error as BotApiError | undefined;
	if (apiErr?.safeModeInfo) return false;
	if (typeof apiErr?.status === "number") {
		return (
			apiErr.status === 408 ||
			apiErr.status === 429 ||
			apiErr.status === 502 ||
			apiErr.status === 503 ||
			apiErr.status === 504
		);
	}
	return true;
}

async function apiRequest<T>(
	connection: BotHostConnection,
	path: string,
	init?: RequestInit & { timeoutMs?: number; retryable?: boolean; maxRetries?: number; alternateBaseUrls?: string[] },
): Promise<T> {
	const timeoutMs = init?.timeoutMs ?? 30_000;
	const method = (init?.method ?? "GET").toUpperCase();
	const isIdempotent = init?.retryable === true || method === "GET" || method === "HEAD" || method === "OPTIONS";
	const maxRetries = Math.max(0, init?.maxRetries ?? (isIdempotent ? API_IDEMPOTENT_RETRY_DELAYS_MS.length : 0));
	const outerSignal = init?.signal ?? getConnectionAbortSignal();
	const {
		timeoutMs: _timeoutMs,
		retryable: _retryable,
		maxRetries: _maxRetries,
		alternateBaseUrls,
		...fetchInit
	} = init ?? {};
	const healthyAlternates: string[] = [];
	if (isIdempotent && Array.isArray(alternateBaseUrls)) {
		for (const candidate of alternateBaseUrls) {
			if (
				candidate &&
				candidate !== connection.baseUrl &&
				!healthyAlternates.includes(candidate) &&
				!isBaseUrlInCooldown(candidate)
			) {
				healthyAlternates.push(candidate);
			}
		}
	}

	let lastError: unknown = null;
	for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
		// Retry the active primary URL first to absorb momentary single-packet jitter;
		// only fail over to a non-cooldown alternate URL if the primary fails twice in a row.
		const useAlternate = attempt >= 2 && healthyAlternates.length > 0;
		const targetBaseUrl = useAlternate
			? healthyAlternates[(attempt - 2) % healthyAlternates.length]!
			: connection.baseUrl;
		const effectiveTimeoutMs = useAlternate ? Math.min(timeoutMs, 8_000) : timeoutMs;
		const signal = init?.signal ? init.signal : combineAbortSignals(effectiveTimeoutMs, outerSignal);
		try {
			const res = await fetch(`${targetBaseUrl}${path}`, {
				...fetchInit,
				...(signal ? { signal } : {}),
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${connection.token}`,
					...(fetchInit.headers ?? {}),
				},
			});
			if (!res.ok) {
				const body = await res.text();
				const err: BotApiError = new Error(errorMessageFromBody(res.status, body));
				err.status = res.status;
				err.body = body;
				const parsedBody = tryParseJsonRecord(body);
				const safeModeInfo = parseSafeModePayload(parsedBody);
				if (safeModeInfo) {
					err.safeModeInfo = safeModeInfo;
					err.safeModeBaseUrl = targetBaseUrl;
					err.safeModeMeta = extractSafeModeHostMeta(parsedBody);
				}
				throw err;
			}
			markBaseUrlHealthy(targetBaseUrl);
			return (await res.json()) as T;
		} catch (error) {
			lastError = error;
			if (useAlternate && isTransientApiError(error, outerSignal)) {
				markBaseUrlUnhealthy(targetBaseUrl);
			}
			if (attempt >= maxRetries || !isTransientApiError(error, outerSignal)) {
				throw error;
			}
			const delayMs = API_IDEMPOTENT_RETRY_DELAYS_MS[Math.min(attempt, API_IDEMPOTENT_RETRY_DELAYS_MS.length - 1)]!;
			const slept = await abortableSleep(delayMs, outerSignal);
			if (!slept) throw error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error("Remote Bot Host request failed.");
}

export function connectorItemKey(itemType: "plugin" | "mcp", id: string): string {
	return `${itemType}:${id.trim().toLowerCase()}`;
}

function notifyConnectorsUpdated(): void {
	if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
	try {
		const EventCtor =
			typeof window.CustomEvent === "function"
				? window.CustomEvent
				: typeof window.Event === "function"
					? window.Event
					: typeof CustomEvent === "function"
						? CustomEvent
						: Event;
		window.dispatchEvent(new EventCtor("omp:connectors-updated"));
	} catch {
		// Best-effort cross-view refresh notification.
	}
}

// Must exceed the bridge's worst-case internal chains: marketplace_action 300s + refresh,
// mcp_reauth 660s + refresh, mcp_action/add/update/test & set_plugin_enabled 120s + network slack.
function connectorActionTimeoutMs(action: BotConnectorActionKind): number {
	switch (action) {
		case "install":
		case "upgrade":
		case "uninstall":
			return 330_000;
		case "reauth":
			return 690_000;
		case "add_mcp":
		case "update_mcp":
		case "remove_mcp":
		case "connect":
		case "disconnect":
		case "reconnect":
		case "enable":
		case "disable":
		case "test":
			return 150_000;
		case "cancel_reauth":
			return 45_000;
		default:
			return 90_000;
	}
}

function recomputeConnectorSnapshotCounts(
	items: BotConnectorItem[],
	prev?: BotConnectorSnapshot | null,
): Pick<BotConnectorSnapshot, "connectedCount" | "installedPluginCount" | "marketplaceCount"> {
	let connectedCount = 0;
	let installedPluginCount = 0;
	const marketplaces = new Set<string>();
	for (const item of items) {
		if (isConnectorActive(item)) {
			if (item.itemType === "mcp") connectedCount += 1;
			else installedPluginCount += 1;
		}
		if (item.itemType !== "mcp" && item.marketplace) marketplaces.add(item.marketplace);
	}
	return {
		connectedCount,
		installedPluginCount,
		marketplaceCount: prev?.marketplaceCount ?? marketplaces.size,
	};
}

export function applyConnectorMutationToState(
	state: Pick<BotHostState, "connectorItemsByKey" | "connectorSnapshot" | "removedConnectorKeys">,
	mutation: {
		item?: BotConnectorItem;
		removedId?: string;
		itemType?: "plugin" | "mcp";
		action?: BotConnectorActionKind;
	},
): Partial<BotHostState> {
	const mutationKind = mutation.itemType ?? mutation.item?.itemType;
	// Plugin uninstall keeps the catalog entry visible as uninstalled/disabled instead of deleting it,
	// so the Popover Plugins tab shows "Install" and historical chat cards reconcile cleanly.
	if (mutation.action === "uninstall" && mutationKind === "plugin") {
		const targetId = mutation.item?.id ?? mutation.removedId;
		if (!targetId) return {};
		const key = connectorItemKey("plugin", targetId);
		const prevItem = state.connectorItemsByKey[key];
		const updatedItem: BotConnectorItem = {
			...(prevItem ?? { itemType: "plugin", id: targetId, name: targetId }),
			...(mutation.item ?? {}),
			itemType: "plugin",
			installed: false,
			enabled: false,
			proposedMcp: undefined,
		};
		const nextByKey: Record<string, BotConnectorItem> = {
			...state.connectorItemsByKey,
			[key]: updatedItem,
		};
		const nextRemoved = { ...state.removedConnectorKeys };
		delete nextRemoved[key];
		if (!state.connectorSnapshot) {
			return { connectorItemsByKey: nextByKey, removedConnectorKeys: nextRemoved };
		}
		const existingIdx = state.connectorSnapshot.items.findIndex(
			existing => connectorItemKey(existing.itemType, existing.id) === key,
		);
		const nextItems =
			existingIdx !== -1
				? state.connectorSnapshot.items.map((existing, idx) => (idx === existingIdx ? updatedItem : existing))
				: state.connectorSnapshot.items;
		const counts = recomputeConnectorSnapshotCounts(nextItems, state.connectorSnapshot);
		return {
			connectorItemsByKey: nextByKey,
			removedConnectorKeys: nextRemoved,
			connectorSnapshot: {
				...state.connectorSnapshot,
				items: nextItems,
				...counts,
			},
		};
	}

	const nextByKey: Record<string, BotConnectorItem> = { ...state.connectorItemsByKey };
	const nextRemoved: Record<string, true> = { ...state.removedConnectorKeys };
	const nextItems: BotConnectorItem[] | null = state.connectorSnapshot ? [...state.connectorSnapshot.items] : null;
	let removedIdx = -1;
	let changed = false;

	if (mutation.removedId) {
		const kind = mutationKind ?? "mcp";
		const removeKey = connectorItemKey(kind, mutation.removedId);
		if (removeKey in nextByKey) {
			delete nextByKey[removeKey];
			changed = true;
		}
		if (!nextRemoved[removeKey]) {
			nextRemoved[removeKey] = true;
			changed = true;
		}
		if (nextItems) {
			removedIdx = nextItems.findIndex(existing => connectorItemKey(existing.itemType, existing.id) === removeKey);
			if (removedIdx !== -1) {
				nextItems.splice(removedIdx, 1);
				changed = true;
			}
		}
	}

	if (mutation.item) {
		const key = connectorItemKey(mutation.item.itemType, mutation.item.id);
		const prevItem = nextByKey[key];
		const mergedItem = mergeAuthoritativeConnectorItem(prevItem, mutation.item);
		nextByKey[key] = mergedItem;
		delete nextRemoved[key];
		changed = true;

		if (nextItems) {
			const existingIdx = nextItems.findIndex(existing => connectorItemKey(existing.itemType, existing.id) === key);
			if (existingIdx !== -1) {
				nextItems[existingIdx] = mergedItem;
			} else if (removedIdx !== -1) {
				nextItems.splice(removedIdx, 0, mergedItem);
			} else if (mergedItem.itemType === "mcp") {
				const firstPluginIdx = nextItems.findIndex(existing => existing.itemType === "plugin");
				if (firstPluginIdx === -1) {
					nextItems.push(mergedItem);
				} else {
					nextItems.splice(firstPluginIdx, 0, mergedItem);
				}
			} else {
				nextItems.push(mergedItem);
			}
		}
	}

	if (!changed) return {};
	if (!state.connectorSnapshot || !nextItems) {
		return { connectorItemsByKey: nextByKey, removedConnectorKeys: nextRemoved };
	}

	const counts = recomputeConnectorSnapshotCounts(nextItems, state.connectorSnapshot);
	return {
		connectorItemsByKey: nextByKey,
		removedConnectorKeys: nextRemoved,
		connectorSnapshot: {
			...state.connectorSnapshot,
			items: nextItems,
			...counts,
		},
	};
}

export function deriveConnectorItemAfterAction(
	existing: BotConnectorItem | undefined,
	input: BotConnectorActionInput,
	res: BotConnectorActionResult,
): BotConnectorItem | undefined {
	if (res.item) {
		return mergeAuthoritativeConnectorItem(existing, res.item);
	}
	if (!existing) {
		if (input.action === "add_mcp" && input.mcpConfig) {
			const transport = inferMcpTransport(input.mcpConfig.type, input.mcpConfig.url, input.mcpConfig.command);
			return {
				itemType: "mcp",
				id: input.id,
				name: input.id,
				transport,
				target:
					transport === "stdio"
						? [input.mcpConfig.command, ...(input.mcpConfig.args ?? [])].filter(Boolean).join(" ")
						: input.mcpConfig.url,
				scope: input.scope ?? "user",
				installed: true,
				enabled: true,
				status: res.status ?? (res.authRequired ? "disconnected" : "connecting"),
				authState: res.authRequired ? "required" : undefined,
			};
		}
		return undefined;
	}
	return {
		...existing,
		proposedMcp: input.action === "add_mcp" ? undefined : existing.proposedMcp,
		installed:
			input.action === "install" || input.action === "add_mcp"
				? true
				: input.action === "uninstall"
					? false
					: existing.installed,
		enabled:
			input.action === "enable" ||
			input.action === "install" ||
			input.action === "connect" ||
			input.action === "add_mcp"
				? true
				: input.action === "disable" || input.action === "disconnect" || input.action === "uninstall"
					? false
					: existing.enabled,
		// Without a server-reported status, connection-starting actions may only claim
		// "connecting" — claiming "connected"/"authorized" here would fabricate success.
		status:
			existing.itemType === "mcp"
				? (res.status ??
					(input.action === "connect" ||
					input.action === "reconnect" ||
					input.action === "reauth" ||
					input.action === "add_mcp"
						? res.authRequired
							? "disconnected"
							: "connecting"
						: input.action === "disconnect" || input.action === "disable"
							? "disconnected"
							: existing.status))
				: existing.status,
		authState: res.authRequired ? "required" : existing.authState,
		lastError: undefined,
		...(input.action === "enable" || input.action === "connect"
			? { builtinSkipped: undefined, builtinReason: undefined }
			: {}),
		...(input.action === "test" && res.toolNames ? { toolCount: res.toolNames.length } : {}),
	};
}

function upsertById<T extends { id: string }>(items: T[], item: T): T[] {
	const idx = items.findIndex(existing => existing.id === item.id);
	if (idx === -1) return [item, ...items];
	const next = [...items];
	next[idx] = item;
	return next;
}

function capCollectionPreservingActive<T extends { id: string; createdAt: number }>(
	items: T[],
	maxLen: number,
	isActive: (item: T) => boolean,
): T[] {
	if (items.length <= maxLen) return items;
	const active: T[] = [];
	const settled: T[] = [];
	for (const item of items) {
		if (isActive(item)) active.push(item);
		else settled.push(item);
	}
	const remainingBudget = Math.max(0, maxLen - active.length);
	if (remainingBudget === 0) return active;
	settled.sort((a, b) => b.createdAt - a.createdAt);
	return [...active, ...settled.slice(0, remainingBudget)];
}

function upsertDelegation(delegations: BotDelegation[], item: BotDelegation): BotDelegation[] {
	const next = upsertById(delegations, item);
	return capCollectionPreservingActive(next, MAX_MERGED_DELEGATIONS, d => isLiveRunOrDelegationState(d.state));
}

function upsertApproval(approvals: BotApproval[], item: BotApproval): BotApproval[] {
	const next = upsertById(approvals, item);
	return capCollectionPreservingActive(next, MAX_MERGED_APPROVALS, a => a.state === "pending");
}

function upsertRoutineProposal(proposals: BotRoutineProposal[], item: BotRoutineProposal): BotRoutineProposal[] {
	const next = upsertById(proposals, item);
	return capCollectionPreservingActive(next, MAX_MERGED_ROUTINE_PROPOSALS, p => p.state === "pending");
}

function capToolStepsMap(
	toolSteps: Record<string, BotToolStep[]>,
	runs: readonly BotRun[],
	activeRunId: string,
): Record<string, BotToolStep[]> {
	const keys = Object.keys(toolSteps);
	if (keys.length <= MAX_TOOL_STEP_RUNS) return toolSteps;
	const validRunIds = new Set(runs.map(r => r.id));
	validRunIds.add(activeRunId);
	const keptEntries: Array<[string, BotToolStep[]]> = [];
	for (const [runId, steps] of Object.entries(toolSteps)) {
		if (validRunIds.has(runId)) keptEntries.push([runId, steps]);
	}
	if (keptEntries.length > MAX_TOOL_STEP_RUNS) {
		keptEntries.sort((a, b) => {
			if (a[0] === activeRunId) return -1;
			if (b[0] === activeRunId) return 1;
			const aTs = a[1].at(-1)?.startedAt ?? 0;
			const bTs = b[1].at(-1)?.startedAt ?? 0;
			return bTs - aTs;
		});
		keptEntries.length = MAX_TOOL_STEP_RUNS;
	}
	const pruned: Record<string, BotToolStep[]> = {};
	for (const [runId, steps] of keptEntries) {
		pruned[runId] = steps;
	}
	return pruned;
}

function isActiveAgentWait(wait: BotAgentWait): boolean {
	return wait.status === "open" || wait.status === "woken";
}

function syncWaitIntoAutonomySnapshot(
	snapshot: BotAutonomySnapshot | null,
	wait: BotAgentWait,
): BotAutonomySnapshot | null {
	if (!snapshot) return snapshot;
	if (snapshot.botId && wait.botId !== snapshot.botId) return snapshot;
	const current = snapshot.activeWaits ?? [];
	const nextActive = isActiveAgentWait(wait) ? upsertById(current, wait) : current.filter(w => w.id !== wait.id);
	return { ...snapshot, activeWaits: nextActive };
}

function removeWaitFromAutonomySnapshot(
	snapshot: BotAutonomySnapshot | null,
	waitId: string,
): BotAutonomySnapshot | null {
	if (!snapshot?.activeWaits) return snapshot;
	const nextActive = snapshot.activeWaits.filter(w => w.id !== waitId);
	if (nextActive.length === snapshot.activeWaits.length) return snapshot;
	return { ...snapshot, activeWaits: nextActive };
}

function upsertRun(runs: BotRun[], run: BotRun): BotRun[] {
	const prev = runs.find(r => r.id === run.id);
	if (prev && botRunStateRank(run.state) < botRunStateRank(prev.state)) {
		return runs;
	}
	const incoming: BotRun =
		run.state === "queued" && run.queueOrder === undefined && prev?.queueOrder !== undefined
			? { ...run, queueOrder: prev.queueOrder }
			: run;
	const next = upsertById(runs, incoming);
	next.sort((a, b) => b.createdAt - a.createdAt);
	return next.slice(0, MAX_MERGED_RUNS);
}

/**
 * Detects a disjoint chronological gap between already-loaded persisted history (`existing`)
 * and a freshly fetched tail page (`incoming`). When `true`, blindly stitching `existing`
 * onto `incoming` would leave a permanent unrecoverable hole in the middle of the timeline.
 */
export function hasMessageWindowGap<T extends { id: string; createdAt: number }>(
	existing: readonly T[],
	incoming: readonly T[],
	pageSize: number,
): {
	hasGap: boolean;
	prevLatestCreatedAt: number;
	incomingEarliestCreatedAt: number;
	olderExistingIds: Set<string>;
} {
	if (incoming.length < pageSize) {
		return {
			hasGap: false,
			prevLatestCreatedAt: 0,
			incomingEarliestCreatedAt: 0,
			olderExistingIds: new Set<string>(),
		};
	}
	const incomingIds = new Set<string>();
	let incomingEarliestCreatedAt = Number.POSITIVE_INFINITY;
	for (const msg of incoming) {
		incomingIds.add(msg.id);
		if (msg.createdAt < incomingEarliestCreatedAt) incomingEarliestCreatedAt = msg.createdAt;
	}
	if (!Number.isFinite(incomingEarliestCreatedAt)) {
		return {
			hasGap: false,
			prevLatestCreatedAt: 0,
			incomingEarliestCreatedAt: 0,
			olderExistingIds: new Set<string>(),
		};
	}
	const existingIds = new Set<string>();
	const olderExistingIds = new Set<string>();
	let olderLatestCreatedAt = Number.NEGATIVE_INFINITY;
	for (const msg of existing) {
		if (msg.id.startsWith("optimistic:")) continue;
		existingIds.add(msg.id);
		if (!incomingIds.has(msg.id) && msg.createdAt < incomingEarliestCreatedAt) {
			olderExistingIds.add(msg.id);
			if (msg.createdAt > olderLatestCreatedAt) olderLatestCreatedAt = msg.createdAt;
		}
	}
	if (olderExistingIds.size === 0 || !Number.isFinite(olderLatestCreatedAt)) {
		return {
			hasGap: false,
			prevLatestCreatedAt: 0,
			incomingEarliestCreatedAt: 0,
			olderExistingIds,
		};
	}
	// Check left-edge overlap specifically: a single live WS message at the newest tail of `incoming`
	// must NEVER mask a middle hole between `olderExistingIds` and the start of `incoming`.
	const firstIncoming = incoming[0];
	const leftEdgeOverlaps =
		(firstIncoming !== undefined && existingIds.has(firstIncoming.id)) ||
		incoming.some(msg => msg.createdAt === incomingEarliestCreatedAt && existingIds.has(msg.id));
	return {
		hasGap: !leftEdgeOverlaps,
		prevLatestCreatedAt: olderLatestCreatedAt,
		incomingEarliestCreatedAt,
		olderExistingIds,
	};
}

function isLiveRunOrDelegationState(state: string): boolean {
	return state === "running" || state === "queued" || state === "waiting";
}

function mergePreservedRuns(
	existing: readonly BotRun[],
	incoming: readonly BotRun[],
	botIds: ReadonlySet<string>,
	groupIds: ReadonlySet<string>,
	resetBotIds: ReadonlySet<string>,
): BotRun[] {
	const incomingIds = new Set(incoming.map(r => r.id));
	const merged = [...incoming];
	for (const run of existing) {
		if (incomingIds.has(run.id)) continue;
		// Authoritative server list always contains every live run; only preserve settled history.
		if (isLiveRunOrDelegationState(run.state)) continue;
		if (!botIds.has(run.botId)) continue;
		if (run.groupId && !groupIds.has(run.groupId)) continue;
		if (!run.groupId && !run.routineId && resetBotIds.has(run.botId)) continue;
		merged.push(run);
	}
	merged.sort((a, b) => b.createdAt - a.createdAt);
	return merged.slice(0, MAX_MERGED_RUNS);
}

function mergePreservedDelegations(
	existing: readonly BotDelegation[],
	incoming: readonly BotDelegation[],
	botIds: ReadonlySet<string>,
	groupIds: ReadonlySet<string>,
	resetBotIds: ReadonlySet<string>,
): BotDelegation[] {
	const incomingIds = new Set(incoming.map(d => d.id));
	const merged = [...incoming];
	for (const delegation of existing) {
		if (incomingIds.has(delegation.id)) continue;
		if (isLiveRunOrDelegationState(delegation.state)) continue;
		if (!botIds.has(delegation.fromBotId)) continue;
		if (delegation.groupId && !groupIds.has(delegation.groupId)) continue;
		if (!delegation.groupId && resetBotIds.has(delegation.fromBotId)) continue;
		merged.push(delegation);
	}
	merged.sort((a, b) => b.createdAt - a.createdAt);
	return merged.slice(0, MAX_MERGED_DELEGATIONS);
}

function mergePreservedGroupSessions(
	existing: readonly BotGroupSession[],
	incoming: readonly BotGroupSession[],
	groupIds: ReadonlySet<string>,
): BotGroupSession[] {
	const incomingIds = new Set(incoming.map(s => s.id));
	const merged = [...incoming];
	for (const session of existing) {
		if (incomingIds.has(session.id)) continue;
		if (session.status === "running") continue;
		if (!groupIds.has(session.groupId)) continue;
		merged.push(session);
	}
	return sortAndCapGroupSessions(merged).slice(0, MAX_MERGED_GROUP_SESSIONS);
}

function mergePreservedBriefings(
	existing: readonly BotBriefing[],
	incoming: readonly BotBriefing[],
	botIds: ReadonlySet<string>,
): BotBriefing[] {
	const incomingIds = new Set(incoming.map(b => b.id));
	const merged = [...incoming];
	for (const item of existing) {
		if (incomingIds.has(item.id)) continue;
		if (!botIds.has(item.botId)) continue;
		merged.push(item);
	}
	merged.sort((a, b) => b.createdAt - a.createdAt);
	return merged.slice(0, MAX_MERGED_BRIEFINGS);
}

function applyQueueOrder(runs: BotRun[], botId: string, runIds: readonly string[], threadId?: string | null): BotRun[] {
	const targetThreadId = threadId ?? null;
	const orderById = new Map<string, number>();
	runIds.forEach((id, idx) => {
		if (!orderById.has(id)) orderById.set(id, idx);
	});
	let changed = false;
	const next = runs.map(run => {
		if (run.botId !== botId || run.groupId || run.state !== "queued" || (run.threadId ?? null) !== targetThreadId) {
			return run;
		}
		const idx = orderById.get(run.id);
		if (idx === undefined || run.queueOrder === idx) return run;
		changed = true;
		return { ...run, queueOrder: idx };
	});
	return changed ? next : runs;
}

/**
 * Preserves backend run-grouped ordering (`incoming`), prepending previously loaded
 * older history that precedes the incoming window and appending unseen live/optimistic
 * messages arriving mid-fetch in chronological order (#31, #34).
 */
export function mergeMessages(existing: BotMessage[], incoming: BotMessage[]): BotMessage[] {
	if (incoming.length === 0) return existing;
	const seenIds = new Set(incoming.map(msg => msg.id));
	const seenClientIds = new Set(
		incoming.map(msg => msg.clientMessageId).filter((id): id is string => typeof id === "string" && id.length > 0),
	);
	let windowStart = Number.POSITIVE_INFINITY;
	for (const msg of incoming) {
		if (msg.createdAt < windowStart) windowStart = msg.createdAt;
	}
	const matchedIncomingLegacy = new Set<string>();
	const older: BotMessage[] = [];
	const newer: BotMessage[] = [];
	const supersededOptimistic: BotMessage[] = [];
	for (const msg of existing) {
		if (seenIds.has(msg.id)) continue;
		if (msg.id.startsWith("optimistic:")) {
			if (msg.clientMessageId && seenClientIds.has(msg.clientMessageId)) {
				supersededOptimistic.push(msg);
				continue;
			}
			const legacyMatch = incoming.find(
				persisted =>
					!matchedIncomingLegacy.has(persisted.id) &&
					!persisted.clientMessageId &&
					persisted.role === msg.role &&
					persisted.content === msg.content &&
					(persisted.attachments?.length ?? 0) === (msg.attachments?.length ?? 0) &&
					persisted.createdAt >= msg.createdAt - 120_000,
			);
			if (legacyMatch) {
				matchedIncomingLegacy.add(legacyMatch.id);
				supersededOptimistic.push(msg);
				continue;
			}
			newer.push(msg);
			continue;
		}
		if (msg.createdAt < windowStart) older.push(msg);
		else newer.push(msg);
	}
	older.sort((a, b) => a.createdAt - b.createdAt);
	newer.sort((a, b) => a.createdAt - b.createdAt);
	const merged = [...older, ...incoming, ...newer];
	if (supersededOptimistic.length > 0) {
		const keepUrls = new Set<string>();
		for (const msg of merged) {
			for (const att of msg.attachments ?? []) {
				if (att.previewUrl?.startsWith("blob:")) keepUrls.add(att.previewUrl);
			}
		}
		for (const superseded of supersededOptimistic) {
			revokeBlobUrls(superseded.attachments, keepUrls);
		}
	}
	return merged;
}

export function mergeGroupMessages(existing: BotGroupMessage[], incoming: BotGroupMessage[]): BotGroupMessage[] {
	if (incoming.length === 0) return existing;
	const seenIds = new Set(incoming.map(msg => msg.id));
	const seenClientIds = new Set(
		incoming.map(msg => msg.clientMessageId).filter((id): id is string => typeof id === "string" && id.length > 0),
	);
	let windowStart = Number.POSITIVE_INFINITY;
	for (const msg of incoming) {
		if (msg.createdAt < windowStart) windowStart = msg.createdAt;
	}
	const matchedIncomingLegacy = new Set<string>();
	const older: BotGroupMessage[] = [];
	const newer: BotGroupMessage[] = [];
	const supersededOptimistic: BotGroupMessage[] = [];
	for (const msg of existing) {
		if (seenIds.has(msg.id)) continue;
		if (msg.id.startsWith("optimistic:")) {
			if (msg.clientMessageId && seenClientIds.has(msg.clientMessageId)) {
				supersededOptimistic.push(msg);
				continue;
			}
			const legacyMatch = incoming.find(
				persisted =>
					!matchedIncomingLegacy.has(persisted.id) &&
					!persisted.clientMessageId &&
					persisted.senderKind === msg.senderKind &&
					persisted.content === msg.content &&
					(persisted.attachments?.length ?? 0) === (msg.attachments?.length ?? 0) &&
					persisted.createdAt >= msg.createdAt - 120_000,
			);
			if (legacyMatch) {
				matchedIncomingLegacy.add(legacyMatch.id);
				supersededOptimistic.push(msg);
				continue;
			}
			newer.push(msg);
			continue;
		}
		if (msg.createdAt < windowStart) older.push(msg);
		else newer.push(msg);
	}
	older.sort((a, b) => a.createdAt - b.createdAt);
	newer.sort((a, b) => a.createdAt - b.createdAt);
	const merged = [...older, ...incoming, ...newer];
	if (supersededOptimistic.length > 0) {
		const keepUrls = new Set<string>();
		for (const msg of merged) {
			for (const att of msg.attachments ?? []) {
				if (att.previewUrl?.startsWith("blob:")) keepUrls.add(att.previewUrl);
			}
		}
		for (const superseded of supersededOptimistic) {
			revokeBlobUrls(superseded.attachments, keepUrls);
		}
	}
	return merged;
}

function groupStepsByRun(steps?: BotToolStep[]): Record<string, BotToolStep[]> {
	if (!steps || steps.length === 0) return {};
	const grouped: Record<string, BotToolStep[]> = {};
	for (const step of steps) {
		const list = grouped[step.runId] ?? [];
		list.push(step);
		grouped[step.runId] = list;
	}
	return grouped;
}

function groupMessagesByGroup(list?: BotGroupMessage[]): Record<string, BotGroupMessage[]> {
	if (!list || list.length === 0) return {};
	const grouped: Record<string, BotGroupMessage[]> = {};
	for (const msg of list) {
		const bucket = grouped[msg.groupId] ?? [];
		bucket.push(msg);
		grouped[msg.groupId] = bucket;
	}
	return grouped;
}

function targetKey(target: BotTarget | null): string | null {
	if (!target) return null;
	return `${target.kind}:${target.id}`;
}

function normalizeCompanionRemoteUrlForMatch(raw?: string | null): string | null {
	const trimmed = raw?.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === "ws:") parsed.protocol = "http:";
		else if (parsed.protocol === "wss:") parsed.protocol = "https:";
		parsed.pathname = parsed.pathname.replace(/\/api\/companion-bridge\/?$/i, "").replace(/\/+$/, "");
		parsed.search = "";
		parsed.hash = "";
		return normalizeHostUrl(parsed.toString());
	} catch {
		return normalizeHostUrl(trimmed);
	}
}

export interface GroupUnreadRuleOptions {
	latestUserAt?: number | null;
	groupSessions?: readonly BotGroupSession[];
	runs?: readonly BotRun[];
	routines?: readonly BotRoutine[];
	notifiedConcludedSessionIds?: ReadonlySet<string>;
}

/**
 * Single source of truth for whether an individual group message counts toward unread.
 * Shared across live `group.message.created`, `loadGroupMessages`, bootstrap reconciliation,
 * and unread-divider placement so live counts and post-refresh counts always agree.
 */
export function shouldCountGroupMessageUnread(
	msg: BotGroupMessage,
	lastReadAt: number | null,
	options?: GroupUnreadRuleOptions,
): boolean {
	if (msg.senderKind !== "bot") return false;
	if (msg.id.startsWith("optimistic:")) return false;
	if (isHiddenBotStubMessage(msg)) return false;
	const hasRichPayload = Boolean(msg.viewCard || (msg.attachments && msg.attachments.length > 0));
	if (!hasRichPayload && isSilentNoopMessageContent(msg.content)) return false;
	if (isMidSessionGroupMessage(msg, options?.groupSessions)) return false;
	if (options?.runs && options.runs.length > 0) {
		if (msg.runId) {
			const msgRun = options.runs.find(r => r.id === msg.runId);
			if (msgRun && isSilentUnreadBotRun(msgRun, options.routines)) {
				return false;
			}
		}
		if (msg.sessionId && options.groupSessions) {
			const session = options.groupSessions.find(s => s.id === msg.sessionId);
			if (session?.originRunId) {
				const originRun = options.runs.find(r => r.id === session.originRunId);
				if (originRun && isSilentUnreadBotRun(originRun, options.routines)) {
					return false;
				}
			}
		}
	}
	if (msg.sessionId && options?.groupSessions?.some(s => s.id === msg.sessionId && s.syncWithOrigin === true)) {
		return false;
	}
	if (msg.stance === "synthesis" && msg.sessionId && options?.notifiedConcludedSessionIds?.has(msg.sessionId)) {
		return false;
	}
	if (typeof lastReadAt === "number" && Number.isFinite(lastReadAt)) {
		return msg.createdAt > lastReadAt;
	}
	const latestUserAt = options?.latestUserAt;
	if (typeof latestUserAt === "number" && Number.isFinite(latestUserAt) && msg.createdAt <= latestUserAt) {
		return false;
	}
	return true;
}

export function countGroupUnreadMessages(
	messages: readonly BotGroupMessage[],
	lastReadAt: number | null,
	options?: {
		groupSessions?: readonly BotGroupSession[];
		runs?: readonly BotRun[];
		routines?: readonly BotRoutine[];
		groupId?: string;
	},
): number {
	let latestUserAt: number | null = null;
	if (lastReadAt === null || !Number.isFinite(lastReadAt)) {
		for (const msg of messages) {
			if (msg.senderKind === "user" && !msg.id.startsWith("optimistic:")) {
				if (latestUserAt === null || msg.createdAt > latestUserAt) {
					latestUserAt = msg.createdAt;
				}
			}
		}
	}
	const effectiveCursor = typeof lastReadAt === "number" && Number.isFinite(lastReadAt) ? lastReadAt : latestUserAt;
	let count = 0;
	const countedSessionIds = new Set<string>();
	for (const msg of messages) {
		if (
			!shouldCountGroupMessageUnread(msg, lastReadAt, {
				latestUserAt,
				groupSessions: options?.groupSessions,
				runs: options?.runs,
				routines: options?.routines,
			})
		) {
			continue;
		}
		if (msg.sessionId) {
			if (countedSessionIds.has(msg.sessionId)) continue;
			countedSessionIds.add(msg.sessionId);
		}
		count += 1;
	}
	if (options?.groupSessions && options.groupSessions.length > 0) {
		const targetGroupId = options.groupId ?? messages[0]?.groupId;
		for (const session of options.groupSessions) {
			if (targetGroupId && session.groupId !== targetGroupId) continue;
			if (session.status !== "concluded" || session.syncWithOrigin) continue;
			if (session.originRunId && options.runs) {
				const originRun = options.runs.find(r => r.id === session.originRunId);
				if (originRun && isSilentUnreadBotRun(originRun, options.routines)) continue;
			}
			if (countedSessionIds.has(session.id)) continue;
			const sessionTs = session.endedAt ?? session.startedAt;
			if (effectiveCursor === null || sessionTs > effectiveCursor) {
				countedSessionIds.add(session.id);
				count += 1;
			}
		}
	}
	return count;
}

function resolveLatestVisibleGroupMessageMeta(messages: readonly BotGroupMessage[]): {
	lastMessageAt: number | null;
	lastPreview: string | null;
} {
	let lastMessageAt: number | null = null;
	let lastPreview: string | null = null;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (!msg || msg.id.startsWith("optimistic:") || isHiddenBotStubMessage(msg)) continue;
		if (lastMessageAt === null || msg.createdAt > lastMessageAt) {
			lastMessageAt = msg.createdAt;
			lastPreview = summarizeBotMessagePreview(msg);
		}
	}
	return { lastMessageAt, lastPreview };
}

function isTargetActivelyViewed(activeTarget: BotTarget | null, key: string): boolean {
	const ui = useUiStore.getState();
	if (!ui.botsOpen) return false;
	if (targetKey(activeTarget) !== key) return false;
	if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) {
		return false;
	}
	return true;
}

function summarizeNotificationText(raw: string, maxLen = 120): string {
	const clean = raw
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
		.replace(/[*_~]+([^*_~]+)[*_~]+/g, "$1")
		.replace(/^#+\s*/gm, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return "";
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function mergeBriefingSummaryIntoTargets(
	targetSummaries: Record<string, BotTargetSummary>,
	briefings: readonly BotBriefing[],
	bots: readonly BotProfile[],
): Record<string, BotTargetSummary> {
	if (briefings.length === 0) return targetSummaries;
	const botIdSet = bots.length > 0 ? new Set(bots.map(b => b.id)) : null;
	let next: Record<string, BotTargetSummary> | null = null;
	for (const briefing of briefings) {
		if (briefing.tier === "silent_log" || !briefing.botId) continue;
		if (botIdSet && !botIdSet.has(briefing.botId)) continue;
		const key = `bot:${briefing.botId}`;
		const existing = (next ?? targetSummaries)[key];
		if (briefing.createdAt <= (existing?.lastMessageAt ?? 0)) continue;
		const rawText = briefing.title?.trim() || briefing.summary?.trim() || "";
		const preview = summarizeBotMessagePreview({ content: rawText }) ?? existing?.lastPreview ?? null;
		if (!next) next = { ...targetSummaries };
		next[key] = {
			lastMessageAt: briefing.createdAt,
			lastPreview: preview,
			unreadCount: existing?.unreadCount ?? 0,
			lastReadAt: existing?.lastReadAt ?? null,
		};
	}
	return next ?? targetSummaries;
}

export function computeBotTotalAttention(
	state: Pick<
		BotHostState,
		"unreadCounts" | "approvals" | "routineProposals" | "computers" | "failedAttention" | "bots"
	> & {
		groups?: BotGroup[];
		deferredApprovals?: BotDeferredApproval[];
		briefings?: BotBriefing[];
		humanRequests?: BotHumanRequest[];
	},
): number {
	let total = 0;
	const archivedGroupIds = new Set<string>();
	for (const group of state.groups ?? []) {
		if (group.archived) archivedGroupIds.add(group.id);
	}
	for (const [key, count] of Object.entries(state.unreadCounts)) {
		if (key.startsWith("group:") && archivedGroupIds.has(key.slice(6))) continue;
		total += count;
	}
	for (const briefing of state.briefings ?? []) {
		if (briefing.readAt === null && briefing.tier !== "silent_log") {
			total += 1;
		}
	}
	for (const approval of state.approvals) {
		if (approval.state === "pending" && !(approval.groupId && archivedGroupIds.has(approval.groupId))) {
			total += 1;
		}
	}
	for (const deferred of state.deferredApprovals ?? []) {
		if (deferred.status === "pending") total += 1;
	}
	for (const req of state.humanRequests ?? []) {
		if (req.status === "pending") total += 1;
	}
	for (const proposal of state.routineProposals) {
		if (proposal.state === "pending") total += 1;
	}
	const alertedBots = new Set<string>();
	for (const [botId, computer] of Object.entries(state.computers)) {
		if (computer?.controlState === "waiting_human") {
			total += 1;
			alertedBots.add(botId);
		}
	}
	for (const key of Object.keys(state.failedAttention)) {
		if (key.startsWith("group:") && archivedGroupIds.has(key.slice(6))) continue;
		total += 1;
		if (key.startsWith("bot:")) alertedBots.add(key.slice(4));
	}
	for (const bot of state.bots) {
		if (bot.status === "error" && !alertedBots.has(bot.id)) total += 1;
	}
	return total;
}

function notifyIncomingBotActivity(opts: {
	title: string;
	body: string;
	variant?: "info" | "warning" | "error";
	activelyViewing: boolean;
	target?: BotTargetWithDrawer;
	dedupeKey?: string;
}): void {
	const body = summarizeNotificationText(opts.body);
	if (!body) return;
	try {
		const ui = useUiStore.getState();
		const hostState = useBotHostStore.getState();
		const originHostMode = hostState.hostMode;
		const matchedSavedHost =
			originHostMode === "remote" && hostState.connection?.baseUrl
				? findMatchingSavedRemoteHost(hostState.savedRemoteHosts, hostState.connection.baseUrl)
				: undefined;
		const originHostId = originHostMode === "remote" ? (matchedSavedHost?.id ?? null) : null;
		const originHostKey = resolveActiveHostKey(hostState);
		const route: BotOpenTarget | undefined = opts.target
			? {
					...opts.target,
					hostMode: originHostMode,
					hostId: originHostId,
				}
			: undefined;
		const isUrgent = opts.variant === "warning" || opts.variant === "error";
		if (!ui.botsOpen || (!opts.activelyViewing && isUrgent)) {
			useToastStore.getState().push({
				variant: opts.variant ?? "info",
				title: opts.title,
				message: body,
				durationMs: opts.variant === "error" ? 8000 : 6000,
				...(opts.target
					? {
							onClick: () => {
								const curState = useBotHostStore.getState();
								if (resolveActiveHostKey(curState) === originHostKey) {
									curState.setActiveTarget(opts.target!);
								} else if (originHostKey !== "remote:unconfigured") {
									void curState.selectHostTarget(originHostKey, opts.target!);
								} else {
									curState.setActiveTarget(opts.target!);
								}
								useUiStore.getState().openBots();
							},
						}
					: {}),
			});
		}
		if (!ui.notifications) return;
		const focused = typeof document !== "undefined" && typeof document.hasFocus === "function" && document.hasFocus();
		if (focused && (opts.activelyViewing || !ui.notificationsWhenFocused)) return;
		window.omp?.system?.notify?.(opts.title, body, {
			...(opts.dedupeKey ? { dedupeKey: opts.dedupeKey } : {}),
			...(route ? { route } : {}),
		});
	} catch {
		// Best-effort: notifications must never break bot event dispatch.
	}
}

function resolveDefaultBotId(bots: BotProfile[], currentId: string | null): string | null {
	if (currentId && bots.some(b => b.id === currentId)) return currentId;
	const chief = bots.find(b => b.isMain);
	return chief?.id ?? bots[0]?.id ?? null;
}

function resolveDefaultTarget(
	bots: BotProfile[],
	groups: BotGroup[],
	currentTarget: BotTarget | null,
	fallbackBotId: string | null,
): BotTarget | null {
	if (currentTarget) {
		if (currentTarget.kind === "bot" && bots.some(b => b.id === currentTarget.id)) return currentTarget;
		if (currentTarget.kind === "group" && groups.some(g => g.id === currentTarget.id)) return currentTarget;
	}
	return fallbackBotId ? { kind: "bot", id: fallbackBotId } : null;
}

function applyBootstrapSnapshot(
	state: BotHostState,
	data: BotBootstrapSnapshot,
	modeOverride?: BotHostMode,
): Partial<BotHostState> {
	const bots = data.bots ?? [];
	const groups = data.groups ?? [];
	const effectiveMode = modeOverride ?? state.hostMode;
	const activeKey = resolveActiveHostKey({
		hostMode: effectiveMode,
		connection: state.connection,
		savedRemoteHosts: state.savedRemoteHosts,
	});
	const pendingMatch =
		pendingHostSelection && pendingHostSelection.hostKey === activeKey ? pendingHostSelection.target : null;
	const pendingExists = Boolean(
		pendingMatch &&
			(pendingMatch.kind === "group"
				? groups.some(g => g.id === pendingMatch.id)
				: bots.some(b => b.id === pendingMatch.id)),
	);
	let nextActiveBotId: string | null;
	let nextActiveTarget: BotTarget | null;
	if (pendingMatch && pendingExists) {
		pendingHostSelection = null;
		nextActiveTarget = { kind: pendingMatch.kind, id: pendingMatch.id };
		nextActiveBotId = pendingMatch.kind === "bot" ? pendingMatch.id : resolveDefaultBotId(bots, state.activeBotId);
		const pendingKey = targetKey(nextActiveTarget);
		const pendingSummary = pendingKey ? data.targetSummaries?.[pendingKey] : undefined;
		if (pendingKey && pendingSummary && pendingSummary.unreadCount > 0) {
			pendingUnreadDividerByTarget.set(pendingKey, {
				lastReadAt: pendingSummary.lastReadAt ?? null,
				unreadCount: pendingSummary.unreadCount,
			});
		}
	} else {
		if (pendingHostSelection && pendingHostSelection.hostKey === activeKey) {
			pendingHostSelection = null;
		}
		nextActiveBotId = resolveDefaultBotId(bots, state.activeBotId);
		nextActiveTarget = resolveDefaultTarget(bots, groups, state.activeTarget, nextActiveBotId);
	}
	const isSameHostRefresh = state.hostBootstrapLoaded && (!modeOverride || modeOverride === state.hostMode);
	const incomingSteps = groupStepsByRun(data.toolSteps);
	const incomingGroupMessages = groupMessagesByGroup(data.groupMessages);
	const perGroupLimit = Math.max(
		1,
		Math.min(GROUP_MESSAGE_PAGE_SIZE, Math.floor(GROUP_MESSAGE_PAGE_SIZE / Math.max(1, groups.length))),
	);
	const mergedGroupMessages: Record<string, BotGroupMessage[]> = { ...state.groupMessages };
	const gappedGroupIds = new Set<string>();
	for (const [groupId, list] of Object.entries(incomingGroupMessages)) {
		const existingGroupMsgs = state.groupMessages[groupId] ?? [];
		// Avoid gluing a disjoint bootstrap tail slice directly onto older cached group messages;
		// full loadGroupMessages(groupId) will bridge the gap cleanly without creating a middle hole.
		if (hasMessageWindowGap(existingGroupMsgs, list, perGroupLimit).hasGap) {
			mergedGroupMessages[groupId] = existingGroupMsgs;
			gappedGroupIds.add(groupId);
		} else {
			mergedGroupMessages[groupId] = mergeGroupMessages(existingGroupMsgs, list);
		}
	}
	const botIdSet = new Set(bots.map(b => b.id));
	const groupIdSet = new Set(groups.map(g => g.id));
	const archivedGroupIds = new Set(groups.filter(g => g.archived).map(g => g.id));
	const isArchivedGroupKey = (key: string) => key.startsWith("group:") && archivedGroupIds.has(key.slice(6));
	const isValidKey = (key: string) =>
		(key.startsWith("bot:") && botIdSet.has(key.slice(4))) ||
		(key.startsWith("group:") && groupIdSet.has(key.slice(6)));
	const nextSummaries: Record<string, BotTargetSummary> = {};
	const resetBotIds = new Set<string>();
	const resetGroupIds = new Set<string>();
	for (const [key, summary] of Object.entries(data.targetSummaries ?? {})) {
		if (isValidKey(key)) {
			nextSummaries[key] = summary;
			if (key.startsWith("bot:") && summary.lastMessageAt === null) {
				resetBotIds.add(key.slice(4));
			} else if (key.startsWith("group:") && summary.lastMessageAt === null) {
				resetGroupIds.add(key.slice(6));
			}
		}
	}
	let nextMessages = state.messages;
	let nextHasMoreMessagesByBot = state.hasMoreMessagesByBot;
	if (resetBotIds.size > 0) {
		for (const botId of resetBotIds) {
			const existing = state.messages[botId];
			if (existing?.some(m => !m.id.startsWith("optimistic:"))) {
				if (nextMessages === state.messages) nextMessages = { ...state.messages };
				const kept = existing.filter(m => m.id.startsWith("optimistic:"));
				const keepUrls = collectBlobUrls(kept, state.draftsByTarget[`bot:${botId}`]?.attachments);
				for (const msg of existing) {
					if (!msg.id.startsWith("optimistic:")) revokeBlobUrls(msg.attachments, keepUrls);
				}
				nextMessages[botId] = kept;
			}
			if (state.hasMoreMessagesByBot[botId]) {
				if (nextHasMoreMessagesByBot === state.hasMoreMessagesByBot) {
					nextHasMoreMessagesByBot = { ...state.hasMoreMessagesByBot };
				}
				nextHasMoreMessagesByBot[botId] = false;
			}
		}
	}
	let nextHasMoreGroupMessages = state.hasMoreGroupMessages;
	let groupMessagesCleared = false;
	if (resetGroupIds.size > 0) {
		for (const groupId of resetGroupIds) {
			if ((incomingGroupMessages[groupId]?.length ?? 0) > 0) continue;
			const existing = mergedGroupMessages[groupId];
			if (existing?.some(m => !m.id.startsWith("optimistic:"))) {
				const kept = existing.filter(m => m.id.startsWith("optimistic:"));
				const keepUrls = collectBlobUrls(kept, state.draftsByTarget[`group:${groupId}`]?.attachments);
				for (const msg of existing) {
					if (!msg.id.startsWith("optimistic:")) revokeBlobUrls(msg.attachments, keepUrls);
				}
				mergedGroupMessages[groupId] = kept;
				groupMessagesCleared = true;
			}
			if (state.hasMoreGroupMessages[groupId]) {
				if (nextHasMoreGroupMessages === state.hasMoreGroupMessages) {
					nextHasMoreGroupMessages = { ...state.hasMoreGroupMessages };
				}
				nextHasMoreGroupMessages[groupId] = false;
			}
		}
	}
	const nextGroupSessions = isSameHostRefresh
		? mergePreservedGroupSessions(state.groupSessions, data.groupSessions ?? [], groupIdSet)
		: sortAndCapGroupSessions(data.groupSessions ?? []);
	for (const session of nextGroupSessions) {
		if (session.status === "concluded") {
			markNotifiedConcludedSession(session.id);
		}
	}
	const hasServerSummaries = data.targetSummaries !== undefined;
	const nextUnread: Record<string, number> = {};
	if (!hasServerSummaries) {
		for (const [key, count] of Object.entries(state.unreadCounts)) {
			if (
				count > 0 &&
				isValidKey(key) &&
				!isArchivedGroupKey(key) &&
				!isTargetActivelyViewed(nextActiveTarget, key)
			) {
				nextUnread[key] = count;
			}
		}
	} else {
		for (const [key, summary] of Object.entries(nextSummaries)) {
			if (isArchivedGroupKey(key) || isTargetActivelyViewed(nextActiveTarget, key)) {
				if (summary.unreadCount > 0) {
					nextSummaries[key] = { ...summary, unreadCount: 0 };
				}
				continue;
			}
			if (summary.unreadCount > 0) {
				nextUnread[key] = summary.unreadCount;
			}
		}
	}
	// Reconcile group unread counts via the unified message rule whenever the full unread window is already loaded.
	const nextRuns = isSameHostRefresh
		? mergePreservedRuns(state.runs, data.runs ?? [], botIdSet, groupIdSet, resetBotIds)
		: (data.runs ?? []);
	const nextDelegations = isSameHostRefresh
		? mergePreservedDelegations(state.delegations, data.delegations ?? [], botIdSet, groupIdSet, resetBotIds)
		: (data.delegations ?? []);
	const nextBriefings =
		data.briefings !== undefined
			? isSameHostRefresh
				? mergePreservedBriefings(state.briefings, data.briefings, botIdSet)
				: data.briefings
			: undefined;
	const nextRoutines = data.routines ?? state.routines;
	for (const group of groups) {
		const key = `group:${group.id}`;
		if (group.archived || isTargetActivelyViewed(nextActiveTarget, key)) {
			delete nextUnread[key];
			if (nextSummaries[key] && nextSummaries[key].unreadCount > 0) {
				nextSummaries[key] = { ...nextSummaries[key], unreadCount: 0 };
			}
			continue;
		}
		const groupMsgs = mergedGroupMessages[group.id];
		const hasBootstrapMsgs = Boolean(incomingGroupMessages[group.id]?.length);
		const hasLoadedMsgs = Boolean(
			groupMsgs && groupMsgs.length > 0 && (hasBootstrapMsgs || state.groupMessagesLoaded[group.id]),
		);
		if (!hasLoadedMsgs || !groupMsgs) continue;
		const summary = nextSummaries[key] ?? state.targetSummaries[key];
		const lastReadAt = summary?.lastReadAt ?? null;
		const oldestLoaded = groupMsgs[0]?.createdAt ?? Number.POSITIVE_INFINITY;
		const coversUnreadWindow =
			(lastReadAt !== null && oldestLoaded <= lastReadAt) ||
			state.hasMoreGroupMessages[group.id] === false ||
			(Array.isArray(data.groupMessages) && (incomingGroupMessages[group.id]?.length ?? 0) < perGroupLimit);
		if (!coversUnreadWindow) continue;
		const reconciledUnread = countGroupUnreadMessages(groupMsgs, lastReadAt, {
			groupSessions: nextGroupSessions,
			runs: nextRuns,
			routines: nextRoutines,
			groupId: group.id,
		});
		if (reconciledUnread > 0) {
			nextUnread[key] = reconciledUnread;
		} else {
			delete nextUnread[key];
		}
		if (nextSummaries[key]) {
			nextSummaries[key] = { ...nextSummaries[key], unreadCount: reconciledUnread };
		}
	}
	const nextFailedAttention: Record<string, string> = {};
	for (const [key, runId] of Object.entries(state.failedAttention)) {
		if (isValidKey(key) && !isArchivedGroupKey(key)) nextFailedAttention[key] = runId;
	}
	const runningDmBots = new Set(
		nextRuns
			.filter(r => r.state === "running" && !r.groupId && !isSilentBackgroundBotRun(r, nextRoutines))
			.map(r => r.botId),
	);
	const runningGroupBots = new Set(
		nextRuns
			.filter(r => r.state === "running" && r.groupId && !isSilentBackgroundBotRun(r, nextRoutines))
			.map(r => `${r.groupId}:${r.botId}`),
	);
	const allRunningBots = new Set(nextRuns.filter(r => r.state === "running").map(r => r.botId));
	const filteredCrossCallLinks = state.crossCallLinks.filter(link => {
		if (link.groupId && link.fromHostKey === activeKey && !groupIdSet.has(link.groupId)) {
			clearCrossCallTimers(link.id);
			return false;
		}
		if (link.state === "fading") return true;
		if (link.groupId && !link.id.startsWith("toolcall:")) return true;
		if (link.fromHostKey === activeKey && link.fromBotId && !allRunningBots.has(link.fromBotId)) {
			clearCrossCallTimers(link.id);
			return false;
		}
		return true;
	});
	const nextCrossCallLinks = hydrateActiveCompanionCalls(
		filteredCrossCallLinks,
		data.activeCompanionCalls,
		activeKey,
		state.savedRemoteHosts,
		hk => (hk === activeKey ? bots : (state.hostRostersByKey[hk]?.bots ?? [])),
	);
	pendingThreadDeltas.clear();
	const nextStreaming: Record<string, string> = {};
	for (const [botId, text] of Object.entries(state.streaming)) {
		if (runningDmBots.has(botId)) nextStreaming[botId] = text;
		else pendingDmDeltas.delete(botId);
	}
	for (const botId of [...pendingDmDeltas.keys()]) {
		if (!runningDmBots.has(botId)) pendingDmDeltas.delete(botId);
	}
	const nextGroupStreaming: Record<string, Record<string, string>> = {};
	for (const [groupId, byBot] of Object.entries(state.groupStreaming)) {
		if (!groupIdSet.has(groupId)) {
			pendingGroupDeltas.delete(groupId);
			continue;
		}
		const kept: Record<string, string> = {};
		for (const [botId, text] of Object.entries(byBot)) {
			if (runningGroupBots.has(`${groupId}:${botId}`)) kept[botId] = text;
			else pendingGroupDeltas.get(groupId)?.delete(botId);
		}
		if (Object.keys(kept).length > 0) nextGroupStreaming[groupId] = kept;
	}
	for (const [groupId, byBot] of [...pendingGroupDeltas.entries()]) {
		if (!groupIdSet.has(groupId)) {
			pendingGroupDeltas.delete(groupId);
			continue;
		}
		for (const botId of [...byBot.keys()]) {
			if (!runningGroupBots.has(`${groupId}:${botId}`)) byBot.delete(botId);
		}
		if (byBot.size === 0) pendingGroupDeltas.delete(groupId);
	}
	const nextWorkingPhrases: Record<string, string> = {};
	for (const [botId, phrase] of Object.entries(state.workingPhrases)) {
		if (runningDmBots.has(botId)) nextWorkingPhrases[botId] = phrase;
	}
	const nextRunIds = new Set(nextRuns.map(r => r.id));
	const nextToolSteps: Record<string, BotToolStep[]> = {};
	for (const [runId, steps] of Object.entries(state.toolSteps)) {
		if (nextRunIds.has(runId)) nextToolSteps[runId] = steps;
	}
	for (const [runId, steps] of Object.entries(incomingSteps)) {
		nextToolSteps[runId] = steps;
	}
	const nextComputers: Record<string, BotComputer> = {};
	for (const [botId, computer] of Object.entries(data.computers ?? state.computers)) {
		if (botIdSet.has(botId)) nextComputers[botId] = computer;
	}
	const nextMessagesLoadedByBot: Record<string, boolean> = {};
	for (const [botId, loaded] of Object.entries(state.messagesLoadedByBot)) {
		if (loaded && botIdSet.has(botId)) nextMessagesLoadedByBot[botId] = true;
	}
	const nextGroupMessagesLoaded: Record<string, boolean> = {};
	for (const [groupId, loaded] of Object.entries(state.groupMessagesLoaded)) {
		if (loaded && groupIdSet.has(groupId) && !gappedGroupIds.has(groupId)) {
			nextGroupMessagesLoaded[groupId] = true;
		}
	}
	if (hasServerSummaries) {
		for (const b of bots) {
			const summary = nextSummaries[`bot:${b.id}`];
			if (summary && summary.lastMessageAt === null) nextMessagesLoadedByBot[b.id] = true;
		}
		for (const g of groups) {
			const summary = nextSummaries[`group:${g.id}`];
			if (summary && summary.lastMessageAt === null && !gappedGroupIds.has(g.id)) {
				nextGroupMessagesLoaded[g.id] = true;
			}
		}
	}
	const hostCapabilities =
		effectiveMode === "local"
			? [...ALL_LOCAL_HOST_CAPABILITIES]
			: Array.isArray(data.capabilities)
				? data.capabilities
				: [];
	const baseSummaries =
		Object.keys(nextSummaries).length > 0 || hasServerSummaries ? nextSummaries : state.targetSummaries;
	const mergedTargetSummaries = mergeBriefingSummaryIntoTargets(
		baseSummaries,
		data.briefings ?? state.briefings,
		bots,
	);
	const validThreadsByBot: Record<string, BotThread[]> = {};
	const validThreadIdSet = new Set<string>();
	for (const thread of data.threads ?? []) {
		if (thread.archived || !botIdSet.has(thread.botId)) continue;
		validThreadIdSet.add(thread.id);
		const arr = validThreadsByBot[thread.botId] ?? [];
		arr.push(thread);
		validThreadsByBot[thread.botId] = arr;
	}
	const runningThreadIds = new Set(
		nextRuns
			.filter(r => r.state === "running" && !r.groupId && r.threadId && !isSilentBackgroundBotRun(r, nextRoutines))
			.map(r => r.threadId!),
	);
	const nextActiveThreadIdByBot: Record<string, string | null> = {};
	const nextThreadMessages: Record<string, BotMessage[]> = {};
	const nextThreadMessagesLoaded: Record<string, boolean> = {};
	const nextHasMoreMessagesByThread: Record<string, boolean> = {};
	const nextStreamingByThread: Record<string, string> = {};
	const nextAsideByBot: Record<string, BotAsideSnapshot | null> = {};
	if (isSameHostRefresh) {
		for (const [botId, tid] of Object.entries(state.activeThreadIdByBot)) {
			if (!botIdSet.has(botId)) continue;
			if (tid === null || validThreadIdSet.has(tid)) {
				nextActiveThreadIdByBot[botId] = tid;
			}
		}
		for (const [tid, list] of Object.entries(state.threadMessages)) {
			if (validThreadIdSet.has(tid)) {
				nextThreadMessages[tid] = list;
			} else {
				const ownerBotId = list[0]?.botId;
				const keepUrls = ownerBotId
					? collectBlobUrls([], state.draftsByTarget[`bot:${ownerBotId}`]?.attachments)
					: undefined;
				for (const msg of list) revokeBlobUrls(msg.attachments, keepUrls);
			}
		}
		for (const [tid, loaded] of Object.entries(state.threadMessagesLoaded)) {
			if (loaded && validThreadIdSet.has(tid)) nextThreadMessagesLoaded[tid] = true;
		}
		for (const [tid, hasMore] of Object.entries(state.hasMoreMessagesByThread)) {
			if (validThreadIdSet.has(tid)) nextHasMoreMessagesByThread[tid] = hasMore;
		}
		for (const [tid, text] of Object.entries(state.streamingByThread)) {
			if (validThreadIdSet.has(tid) && runningThreadIds.has(tid)) {
				nextStreamingByThread[tid] = text;
			}
		}
		for (const botId of resetBotIds) {
			clearAsideStateForBot(botId);
		}
		for (const [scopeKey, cached] of [...asideCacheByScope.entries()]) {
			const colonIdx = scopeKey.indexOf(":");
			const bId = colonIdx > 0 ? scopeKey.slice(0, colonIdx) : "";
			const threadMarker = ":thread:";
			const thIdx = scopeKey.indexOf(threadMarker);
			const tId = thIdx >= 0 ? scopeKey.slice(thIdx + threadMarker.length) : null;
			if (!botIdSet.has(bId) || resetBotIds.has(bId) || (tId !== null && !validThreadIdSet.has(tId))) {
				asideCacheByScope.delete(scopeKey);
				asideScopeById.delete(cached.id);
			}
		}
		for (const [botId, aside] of Object.entries(state.asideByBot)) {
			if (!botIdSet.has(botId) || resetBotIds.has(botId)) continue;
			const prevTid = state.activeThreadIdByBot[botId] ?? null;
			const nextTid = nextActiveThreadIdByBot[botId] ?? null;
			if (prevTid === nextTid) {
				if (aside) nextAsideByBot[botId] = aside;
			} else {
				const restored = asideCacheByScope.get(asideScopeKey(botId, nextTid)) ?? null;
				if (restored && !dismissedAsideIdsByBot.get(botId)?.has(restored.id)) {
					nextAsideByBot[botId] = restored;
				}
			}
		}
	} else {
		clearAllAsideState();
	}
	return {
		...(modeOverride ? { hostMode: modeOverride } : {}),
		hostVersion: effectiveMode === "local" ? "local" : (data.hostVersion ?? null),
		hostAppVersion:
			effectiveMode === "local"
				? BOT_HOST_APP_VERSION
				: typeof data.appVersion === "string" && data.appVersion.trim()
					? data.appVersion.trim()
					: null,
		hostGitCommit:
			effectiveMode === "local"
				? null
				: typeof data.gitCommit === "string" && data.gitCommit.trim()
					? data.gitCommit.trim()
					: null,
		hostBackend: effectiveMode === "local" ? "local" : (data.hostBackend ?? "docker"),
		hostPlatform: effectiveMode === "local" ? null : (data.hostPlatform ?? null),
		hostCapabilities,
		hostBootstrapLoaded: true,
		bots,
		routines: data.routines ?? [],
		routineProposals: data.routineProposals ?? [],
		runs: nextRuns,
		approvals: data.approvals ?? [],
		audit: data.audit ?? [],
		groups,
		groupSessions: nextGroupSessions,
		delegations: nextDelegations,
		toolSteps: nextToolSteps,
		...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
		...(nextHasMoreMessagesByBot !== state.hasMoreMessagesByBot
			? { hasMoreMessagesByBot: nextHasMoreMessagesByBot }
			: {}),
		groupMessages:
			Object.keys(incomingGroupMessages).length > 0 || groupMessagesCleared
				? mergedGroupMessages
				: state.groupMessages,
		...(nextHasMoreGroupMessages !== state.hasMoreGroupMessages
			? { hasMoreGroupMessages: nextHasMoreGroupMessages }
			: {}),
		messagesLoadedByBot: nextMessagesLoadedByBot,
		groupMessagesLoaded: nextGroupMessagesLoaded,
		computers: nextComputers,
		streaming: nextStreaming,
		groupStreaming: nextGroupStreaming,
		workingPhrases: nextWorkingPhrases,
		crossCallLinks: nextCrossCallLinks,
		targetSummaries: mergedTargetSummaries,
		workspaceSettings: data.workspaceSettings ?? { ...DEFAULT_WORKSPACE_SETTINGS },
		contextUsageByBot: data.contextUsageByBot ?? {},
		promptSuggestionsByBot: {},
		asideByBot: nextAsideByBot,
		threadsByBot: validThreadsByBot,
		activeThreadIdByBot: nextActiveThreadIdByBot,
		threadMessages: nextThreadMessages,
		threadMessagesLoaded: nextThreadMessagesLoaded,
		hasMoreMessagesByThread: nextHasMoreMessagesByThread,
		streamingByThread: nextStreamingByThread,
		...(nextBriefings !== undefined ? { briefings: nextBriefings } : {}),
		...(data.openLoops !== undefined ? { openLoops: data.openLoops } : {}),
		...(data.deferredApprovals !== undefined ? { deferredApprovals: data.deferredApprovals } : {}),
		...(data.humanRequests !== undefined ? { humanRequests: data.humanRequests } : {}),
		...(data.companionNodes !== undefined ? { companionNodes: data.companionNodes } : {}),
		...(data.companionLocalStatus !== undefined ? { companionLocalStatus: data.companionLocalStatus } : {}),
		...(data.executiveSettings !== undefined ? { executiveSettings: data.executiveSettings } : {}),
		agentWaits: data.agentWaits ?? [],
		...(data.dailyRoutineRunsByBot ? { dailyRoutineRunsByBot: data.dailyRoutineRunsByBot } : {}),
		...(data.dailyCostByBot ? { dailyCostByBot: data.dailyCostByBot } : {}),
		...(typeof data.pairingCode === "string" && data.pairingCode ? { activePairingCode: data.pairingCode } : {}),
		unreadCounts: nextUnread,
		failedAttention: nextFailedAttention,
		activeBotId: nextActiveBotId,
		activeTarget: nextActiveTarget,
	};
}

function summarizeToolArgs(args: Record<string, unknown>): string | undefined {
	for (const key of ["path", "command", "query", "url", "name", "toBotId", "goal"]) {
		const val = args[key];
		if (typeof val === "string" && val.trim()) {
			const clean = val.trim();
			return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean;
		}
	}
	return undefined;
}

function clearWorkingPhraseHoldTimer(botId: string): void {
	const prevTimer = phraseHoldTimers.get(botId);
	if (prevTimer) {
		clearTimeout(prevTimer);
		phraseHoldTimers.delete(botId);
	}
}

function scheduleClearWorkingPhrase(botId: string, set: (fn: (s: BotHostState) => Partial<BotHostState>) => void) {
	const prevTimer = phraseHoldTimers.get(botId);
	if (prevTimer) clearTimeout(prevTimer);
	const timer = setTimeout(() => {
		phraseHoldTimers.delete(botId);
		set(state => {
			if (!(botId in state.workingPhrases)) return {};
			const next = { ...state.workingPhrases };
			delete next[botId];
			return { workingPhrases: next };
		});
	}, WORKING_PHRASE_HOLD_MS);
	phraseHoldTimers.set(botId, timer);
}

function scheduleReconnect(connectSocket: () => Promise<boolean>): void {
	if (reconnectTimer) return;
	const baseDelay = Math.min(MAX_RECONNECT_DELAY_MS, BASE_RECONNECT_DELAY_MS * 2 ** reconnectAttempts);
	// Keep the first retry deterministic (1000ms); add ±20% jitter to subsequent backoff retries.
	const delay =
		reconnectAttempts === 0 ? baseDelay : Math.max(500, Math.round(baseDelay * (0.8 + Math.random() * 0.4)));
	reconnectAttempts += 1;
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		void connectSocket();
	}, delay);
}

export const useBotHostStore = create<BotHostState>((set, get) => {
	armCrossCallSafetyTimerHandler = (callId: string) => {
		clearCrossCallTimers(callId);
		const safetyTimer = setTimeout(() => {
			clearCrossCallTimers(callId);
			set(state => ({
				crossCallLinks: state.crossCallLinks.filter(l => l.id !== callId),
			}));
		}, CROSS_CALL_MAX_ACTIVE_MS);
		crossCallSafetyTimers.set(callId, safetyTimer);
	};

	persistBgObserverSeqHandler = (hostKey: string, seq: number) => {
		if (!Number.isFinite(seq) || seq <= 0) return;
		set(state => {
			const prev = state.hostRostersByKey[hostKey];
			if (!prev || (prev.latestSeq ?? 0) >= seq) return {};
			return {
				hostRostersByKey: {
					...state.hostRostersByKey,
					[hostKey]: {
						...prev,
						latestSeq: seq,
					},
				},
			};
		});
	};

	const ensureLocalSubscription = () => {
		const bridge = getLocalBotsBridge();
		if (!bridge || typeof bridge.onEvent !== "function") return;
		if (localUnsubscribe && localSubscribedBridge === bridge) return;
		if (localUnsubscribe) teardownLocalSubscription();
		localSubscribedBridge = bridge;
		localUnsubscribe = bridge.onEvent(event => {
			if (get().hostMode === "local") {
				applyEvent(event);
				return;
			}
			// Keep companion bridge status live even while inspecting a remote/docker host.
			if (event.type === "companion.status") {
				applyEvent(event);
				return;
			}
			// Route Local IPC lifecycle events & cross-machine calls into background roster state.
			applyBackgroundHostEvent("local", event);
		});
	};

	const applyCompanionCallEvent = (
		event: Extract<BotEvent, { type: "companion.call" }>,
		fallbackFromHostKey: string,
	) => {
		const stNow = get();
		let fromHostKey = event.fromHostKey?.trim() || "";
		if (!fromHostKey && event.fromRemoteUrl?.trim()) {
			const normRemoteUrl = normalizeCompanionRemoteUrlForMatch(event.fromRemoteUrl) ?? event.fromRemoteUrl.trim();
			if (isLocalDockerHostUrl(normRemoteUrl)) {
				fromHostKey = "local-docker";
			} else {
				const matchedRemote = findMatchingSavedRemoteHost(stNow.savedRemoteHosts, normRemoteUrl);
				fromHostKey = matchedRemote ? `remote:${matchedRemote.id}` : `remote:${normalizeHostUrl(normRemoteUrl)}`;
			}
		}
		if (!fromHostKey) {
			fromHostKey = fallbackFromHostKey;
		}
		const toHostKey = event.toHostKey?.trim() || "local";
		const isIncomingEvent = event.callId.startsWith("incoming:");
		const bareInvokeKey = isIncomingEvent ? event.callId.slice("incoming:".length) : event.callId;
		const incomingAliasId = isIncomingEvent ? event.callId : `incoming:${event.callId}`;
		const existingBareLink = isIncomingEvent ? stNow.crossCallLinks.find(l => l.id === bareInvokeKey) : undefined;
		if (isIncomingEvent && existingBareLink) {
			if (event.phase === "start") {
				// Authoritative remote companion.call already exists; enrich any missing target fields on start.
				if (
					(!existingBareLink.toBotId && event.toBotId) ||
					(!existingBareLink.toBotName && event.toBotName) ||
					(!existingBareLink.fromBotName && event.fromBotName)
				) {
					set(state => ({
						crossCallLinks: state.crossCallLinks.map(l =>
							l.id === bareInvokeKey
								? {
										...l,
										toBotId: l.toBotId ?? event.toBotId ?? null,
										toBotName: l.toBotName ?? event.toBotName ?? null,
										fromBotName: l.fromBotName ?? event.fromBotName ?? null,
									}
								: l,
						),
					}));
				}
				return;
			}
			// Incoming end arrived while bare link is still active: fade and remove it so the arc never sticks.
			clearCrossCallTimers(bareInvokeKey);
			const endedAt = event.at || Date.now();
			set(state => ({
				crossCallLinks: state.crossCallLinks.map(l =>
					l.id === bareInvokeKey ? { ...l, state: "fading", endedAt } : l,
				),
			}));
			const timer = setTimeout(() => {
				clearCrossCallTimers(bareInvokeKey);
				set(state => ({
					crossCallLinks: state.crossCallLinks.filter(l => l.id !== bareInvokeKey),
				}));
			}, CROSS_CALL_FADE_MS);
			crossCallFadeTimers.set(bareInvokeKey, timer);
			return;
		}
		clearCrossCallTimers(event.callId);
		if (event.phase === "start") {
			const existingIncomingAlias = !isIncomingEvent
				? stNow.crossCallLinks.find(l => l.id === incomingAliasId)
				: undefined;
			const activeHost = resolveActiveHostKey(stNow);
			const callerPool = fromHostKey === activeHost ? stNow.bots : (stNow.hostRostersByKey[fromHostKey]?.bots ?? []);
			const callerBot = callerPool.find(b => b.id === event.fromBotId);
			const resolvedToBotId = event.toBotId ?? existingIncomingAlias?.toBotId ?? null;
			const resolvedToBotName = event.toBotName ?? existingIncomingAlias?.toBotName ?? null;
			const normTo = normalizePulseBotName(resolvedToBotName);
			const targetPool = toHostKey === activeHost ? stNow.bots : (stNow.hostRostersByKey[toHostKey]?.bots ?? []);
			const eventTargetIsMain = Boolean(
				resolvedToBotId && targetPool.some(b => b.id === resolvedToBotId && b.isMain),
			);
			const nextLink: BotCrossCallLink = {
				id: event.callId,
				fromHostKey,
				fromBotId: event.fromBotId,
				fromBotName: event.fromBotName ?? callerBot?.name ?? existingIncomingAlias?.fromBotName ?? null,
				toHostKey,
				toBotId: resolvedToBotId,
				toBotName: resolvedToBotName,
				groupId: event.groupId ?? existingIncomingAlias?.groupId ?? null,
				label: event.label ?? existingIncomingAlias?.label ?? null,
				crossMachine: fromHostKey !== toHostKey,
				state: "active",
				startedAt: event.at || Date.now(),
			};
			set(state => ({
				crossCallLinks: [
					...state.crossCallLinks.filter(l => {
						if (l.id === event.callId) return false;
						if (!isIncomingEvent && l.id === incomingAliasId) {
							clearCrossCallTimers(l.id);
							return false;
						}
						if (
							l.id.startsWith("toolcall:") &&
							l.fromHostKey === fromHostKey &&
							l.fromBotId === event.fromBotId &&
							l.toHostKey === toHostKey
						) {
							const lNorm = normalizePulseBotName(l.toBotName);
							const matchesUuid = Boolean(resolvedToBotId && l.toBotName?.trim() === resolvedToBotId);
							if (
								matchesUuid ||
								lNorm === normTo ||
								(eventTargetIsMain && (lNorm === "chief" || lNorm === "main"))
							) {
								clearCrossCallTimers(l.id);
								return false;
							}
						}
						return true;
					}),
					nextLink,
				],
			}));
			const safetyTimer = setTimeout(() => {
				clearCrossCallTimers(event.callId);
				set(state => ({
					crossCallLinks: state.crossCallLinks.filter(l => l.id !== event.callId),
				}));
			}, CROSS_CALL_MAX_ACTIVE_MS);
			crossCallSafetyTimers.set(event.callId, safetyTimer);
		} else {
			const matchedLinkId = stNow.crossCallLinks.some(l => l.id === event.callId)
				? event.callId
				: !isIncomingEvent && stNow.crossCallLinks.some(l => l.id === incomingAliasId)
					? incomingAliasId
					: null;
			if (matchedLinkId) {
				clearCrossCallTimers(matchedLinkId);
				const endedAt = event.at || Date.now();
				set(state => ({
					crossCallLinks: state.crossCallLinks.map(l =>
						l.id === matchedLinkId ? { ...l, state: "fading", endedAt } : l,
					),
				}));
				const timer = setTimeout(() => {
					clearCrossCallTimers(matchedLinkId);
					set(state => ({
						crossCallLinks: state.crossCallLinks.filter(l => l.id !== matchedLinkId),
					}));
				}, CROSS_CALL_FADE_MS);
				crossCallFadeTimers.set(matchedLinkId, timer);
			}
		}
	};

	const ensureBackgroundEntry = (state: BotHostState, hostKey: string): MultiHostRosterEntry | null => {
		const existing = state.hostRostersByKey[hostKey];
		if (existing) return existing;
		if (hostKey === "local") {
			return {
				hostKey: "local",
				status: "online",
				latencyMs: 0,
				appVersion: BOT_HOST_APP_VERSION,
				gitCommit: null,
				hostVersion: "2",
				backend: "local",
				capabilities: [...ALL_LOCAL_HOST_CAPABILITIES],
				canSelfUpgrade: false,
				bots: [],
				groups: [],
				loadedAt: Date.now(),
				error: null,
			};
		}
		if (hostKey === "local-docker") {
			return {
				hostKey: "local-docker",
				status: "online",
				latencyMs: null,
				appVersion: null,
				gitCommit: null,
				hostVersion: null,
				backend: "docker",
				capabilities: [],
				canSelfUpgrade: false,
				bots: [],
				groups: [],
				resolvedBaseUrl: state.dockerStatus?.hostUrl ? normalizeBaseUrl(state.dockerStatus.hostUrl) : null,
				loadedAt: Date.now(),
				error: null,
			};
		}
		if (hostKey.startsWith("remote:")) {
			const savedId = hostKey.slice("remote:".length);
			const saved = state.savedRemoteHosts.find(h => h.id === savedId);
			if (!saved) return null;
			return {
				hostKey,
				status: "online",
				latencyMs: null,
				appVersion: saved.appVersion ?? null,
				gitCommit: saved.gitCommit ?? null,
				hostVersion: saved.hostVersion ?? null,
				backend: saved.backend ?? null,
				capabilities: [],
				canSelfUpgrade: false,
				bots: [],
				groups: [],
				resolvedBaseUrl: saved.baseUrl,
				loadedAt: Date.now(),
				error: null,
			};
		}
		return null;
	};

	const applyBackgroundHostEvent = (hostKey: string, event: BackgroundHostEvent, eventSeq?: number): void => {
		if (!hostKey || hostKey === "remote:unconfigured") return;
		if (resolveActiveHostKey(get()) === hostKey) return;

		if (event.type === "companion.call") {
			applyCompanionCallEvent(event, hostKey);
			if (typeof eventSeq === "number" && Number.isFinite(eventSeq) && eventSeq > 0) {
				persistBgObserverSeqHandler?.(hostKey, eventSeq);
			}
			return;
		}
		if (event.type === "companion.status") {
			if (hostKey === "local") {
				set({ companionLocalStatus: event.status });
			}
			return;
		}
		if (event.type === "budget.alert") {
			recordWorkspaceBudgetAlert(event);
			if (typeof eventSeq === "number" && Number.isFinite(eventSeq) && eventSeq > 0) {
				persistBgObserverSeqHandler?.(hostKey, eventSeq);
			}
			return;
		}

		// Explicitly ignore high-frequency streaming/tool/log/context frames so background hosts cause zero render storms.
		switch (event.type) {
			case "message.delta":
			case "group.delta":
			case "tool.started":
			case "tool.ended":
			case "log":
			case "audit.created":
			case "bot.context.updated":
			case "bot.suggestion.updated":
			case "bot.aside.updated":
			case "memory.updated":
			case "evolution.recorded":
			case "execution_mode.updated":
			case "wait.updated":
			case "wait.deleted":
			case "thread.created":
			case "thread.updated":
			case "thread.deleted":
			case "queue.reordered":
			case "models.updated":
			case "connectors.updated":
			case "oauth.url":
			case "oauth.pending":
			case "oauth.resolved":
			case "workspace.settings.updated":
			case "open_loop.updated":
			case "brain.committed":
			case "companion.nodes":
			case "message.updated":
			case "message.deleted":
			case "group.message.updated":
				return;
			default:
				break;
		}

		let terminalBotToFade: { botId: string; endedAt: number } | null = null;
		let settledBgRunCost: {
			runId: string;
			botId: string;
			botName?: string | null;
			costUsd: number;
			now?: number;
		} | null = null;
		set(state => {
			if (resolveActiveHostKey(state) === hostKey) return {};
			const entry = ensureBackgroundEntry(state, hostKey);
			if (!entry) return {};
			let nextEntry: MultiHostRosterEntry | null = null;
			let nextCrossCalls: BotCrossCallLink[] | null = null;

			switch (event.type) {
				case "bootstrap": {
					const snap = event.snapshot ?? event.data ?? event;
					const liveFields = extractLiveRosterFieldsFromBootstrap(snap, entry);
					const nextBots = Array.isArray(snap.bots) ? snap.bots : entry.bots;
					const nextGroups = Array.isArray(snap.groups) ? snap.groups : entry.groups;
					const nextCapabilities = Array.isArray(snap.capabilities) ? snap.capabilities : entry.capabilities;
					if (typeof snap.latestSeq === "number" && Number.isFinite(snap.latestSeq)) {
						const bgHandle = backgroundObservers.get(hostKey);
						if (bgHandle) bgHandle.afterSeq = snap.latestSeq;
					}
					if (Array.isArray(snap.activeCompanionCalls) && snap.activeCompanionCalls.length > 0) {
						const activeKey = resolveActiveHostKey(state);
						const hydrated = hydrateActiveCompanionCalls(
							state.crossCallLinks,
							snap.activeCompanionCalls,
							hostKey,
							state.savedRemoteHosts,
							hk =>
								hk === hostKey
									? nextBots
									: hk === activeKey
										? state.bots
										: (state.hostRostersByKey[hk]?.bots ?? []),
						);
						if (hydrated !== state.crossCallLinks) {
							nextCrossCalls = hydrated;
						}
					}
					nextEntry = {
						...entry,
						status: "online",
						appVersion:
							typeof snap.appVersion === "string" && snap.appVersion.trim()
								? snap.appVersion.trim()
								: entry.appVersion,
						gitCommit:
							typeof snap.gitCommit === "string" && snap.gitCommit.trim()
								? snap.gitCommit.trim()
								: entry.gitCommit,
						hostVersion: snap.hostVersion ?? entry.hostVersion,
						backend: hostKey === "local" ? "local" : (snap.hostBackend ?? entry.backend),
						capabilities: nextCapabilities,
						canSelfUpgrade: nextCapabilities.includes("host-upgrade") || entry.canSelfUpgrade,
						bots: nextBots,
						groups: nextGroups,
						...liveFields,
						loadedAt: Date.now(),
						error: null,
					};
					break;
				}
				case "bot.created":
				case "bot.updated": {
					nextEntry = {
						...entry,
						bots: upsertById(entry.bots, event.bot),
					};
					break;
				}
				case "bot.deleted": {
					const nextBots = entry.bots.filter(b => b.id !== event.botId);
					const nextRuns = (entry.runs ?? []).filter(r => r.botId !== event.botId);
					const nextDelegations = (entry.delegations ?? []).filter(
						d => d.fromBotId !== event.botId && (d.toBotId !== event.botId || isDelegationSettled(d.state)),
					);
					const nextApprovals = (entry.approvals ?? []).filter(a => a.botId !== event.botId);
					const nextDeferred = (entry.deferredApprovals ?? []).filter(d => d.botId !== event.botId);
					const nextHumanReqs = (entry.humanRequests ?? []).filter(h => h.botId !== event.botId);
					const nextProposals = (entry.routineProposals ?? []).filter(p => p.botId !== event.botId);
					const nextRoutines = (entry.routines ?? []).filter(r => r.botId !== event.botId);
					const nextBriefings = (entry.briefings ?? []).filter(b => b.botId !== event.botId);
					const nextComputers = { ...(entry.computers ?? {}) };
					delete nextComputers[event.botId];
					const nextSummaries = { ...(entry.targetSummaries ?? {}) };
					delete nextSummaries[`bot:${event.botId}`];
					const nextMessageUnread = { ...(entry.messageUnreadCounts ?? entry.unreadCounts ?? {}) };
					delete nextMessageUnread[`bot:${event.botId}`];
					const nextBotIds = new Set(nextBots.map(b => b.id));
					const nextMainBotId = nextBots.find(b => b.isMain)?.id ?? null;
					const nextUnread = computeRosterUnreadCounts(
						nextMessageUnread,
						nextBriefings,
						nextBotIds,
						nextMainBotId,
					);
					const nextFailed = { ...(entry.failedAttention ?? {}) };
					delete nextFailed[`bot:${event.botId}`];
					const nextGroups = entry.groups.map(g => {
						if (!g.memberIds.includes(event.botId)) return g;
						const memberIds = g.memberIds.filter(id => id !== event.botId);
						return {
							...g,
							memberIds,
							adminBotId: g.adminBotId === event.botId ? (memberIds[0] ?? null) : g.adminBotId,
							ownerBotId: g.ownerBotId === event.botId ? (memberIds[0] ?? null) : g.ownerBotId,
						};
					});
					nextEntry = {
						...entry,
						bots: nextBots,
						groups: nextGroups,
						runs: nextRuns,
						routines: nextRoutines,
						briefings: nextBriefings,
						delegations: nextDelegations,
						approvals: nextApprovals,
						deferredApprovals: nextDeferred,
						humanRequests: nextHumanReqs,
						routineProposals: nextProposals,
						computers: nextComputers,
						targetSummaries: nextSummaries,
						unreadCounts: nextUnread,
						messageUnreadCounts: nextMessageUnread,
						failedAttention: nextFailed,
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: nextApprovals,
							deferredApprovals: nextDeferred,
							humanRequests: nextHumanReqs,
							routineProposals: nextProposals,
							delegations: nextDelegations,
						}),
					};
					const filteredLinks = state.crossCallLinks.filter(link => {
						const remove =
							(link.fromHostKey === hostKey && link.fromBotId === event.botId) ||
							(link.toHostKey === hostKey && link.toBotId === event.botId);
						if (remove) clearCrossCallTimers(link.id);
						return !remove;
					});
					if (filteredLinks.length !== state.crossCallLinks.length) {
						nextCrossCalls = filteredLinks;
					}
					break;
				}
				case "group.created":
				case "group.updated": {
					const nextGroups = upsertById(entry.groups, event.group);
					const gKey = `group:${event.group.id}`;
					let nextUnread = entry.unreadCounts;
					let nextMessageUnread = entry.messageUnreadCounts;
					let nextFailed = entry.failedAttention;
					let nextSummaries = entry.targetSummaries;
					if (event.group.archived) {
						if (nextUnread && gKey in nextUnread) {
							nextUnread = { ...nextUnread };
							delete nextUnread[gKey];
						}
						if (nextMessageUnread && gKey in nextMessageUnread) {
							nextMessageUnread = { ...nextMessageUnread };
							delete nextMessageUnread[gKey];
						}
						if (nextFailed && gKey in nextFailed) {
							nextFailed = { ...nextFailed };
							delete nextFailed[gKey];
						}
						const prevSummary = nextSummaries?.[gKey];
						if (prevSummary && prevSummary.unreadCount > 0 && nextSummaries) {
							nextSummaries = {
								...nextSummaries,
								[gKey]: { ...prevSummary, unreadCount: 0, lastReadAt: Date.now() },
							};
						}
					}
					nextEntry = {
						...entry,
						groups: nextGroups,
						...(nextUnread !== entry.unreadCounts ? { unreadCounts: nextUnread } : {}),
						...(nextMessageUnread !== entry.messageUnreadCounts
							? { messageUnreadCounts: nextMessageUnread }
							: {}),
						...(nextFailed !== entry.failedAttention ? { failedAttention: nextFailed } : {}),
						...(nextSummaries !== entry.targetSummaries ? { targetSummaries: nextSummaries } : {}),
					};
					break;
				}
				case "group.deleted": {
					const gKey = `group:${event.groupId}`;
					const nextGroups = entry.groups.filter(g => g.id !== event.groupId);
					const nextSessions = (entry.groupSessions ?? []).filter(s => s.groupId !== event.groupId);
					const nextRuns = (entry.runs ?? []).filter(r => r.groupId !== event.groupId);
					const nextApprovals = (entry.approvals ?? []).filter(a => a.groupId !== event.groupId);
					const nextDelegations = (entry.delegations ?? []).filter(d => d.groupId !== event.groupId);
					const nextSummaries = { ...(entry.targetSummaries ?? {}) };
					delete nextSummaries[gKey];
					const nextMessageUnread = { ...(entry.messageUnreadCounts ?? entry.unreadCounts ?? {}) };
					delete nextMessageUnread[gKey];
					const mainBotId = entry.bots.find(b => b.isMain)?.id ?? null;
					const nextUnread = computeRosterUnreadCounts(nextMessageUnread, entry.briefings, undefined, mainBotId);
					const nextFailed = { ...(entry.failedAttention ?? {}) };
					delete nextFailed[gKey];
					nextEntry = {
						...entry,
						groups: nextGroups,
						groupSessions: nextSessions,
						runs: nextRuns,
						approvals: nextApprovals,
						delegations: nextDelegations,
						targetSummaries: nextSummaries,
						unreadCounts: nextUnread,
						messageUnreadCounts: nextMessageUnread,
						failedAttention: nextFailed,
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: nextApprovals,
							deferredApprovals: entry.deferredApprovals,
							humanRequests: entry.humanRequests,
							routineProposals: entry.routineProposals,
							delegations: nextDelegations,
						}),
					};
					const filteredLinks = state.crossCallLinks.filter(link => {
						const remove =
							(link.fromHostKey === hostKey || link.toHostKey === hostKey) && link.groupId === event.groupId;
						if (remove) clearCrossCallTimers(link.id);
						return !remove;
					});
					if (filteredLinks.length !== state.crossCallLinks.length) {
						nextCrossCalls = filteredLinks;
					}
					break;
				}
				case "group.session.updated": {
					nextEntry = {
						...entry,
						groupSessions: upsertGroupSession(entry.groupSessions ?? [], event.session),
					};
					break;
				}
				case "group.messages.cleared": {
					const gKey = `group:${event.groupId}`;
					const prevSummary = entry.targetSummaries?.[gKey];
					const nextSummaries = {
						...(entry.targetSummaries ?? {}),
						[gKey]: {
							lastMessageAt: null,
							lastPreview: null,
							unreadCount: 0,
							lastReadAt: prevSummary?.lastReadAt ?? null,
						},
					};
					const nextMessageUnread = { ...(entry.messageUnreadCounts ?? entry.unreadCounts ?? {}) };
					delete nextMessageUnread[gKey];
					const mainBotId = entry.bots.find(b => b.isMain)?.id ?? null;
					const nextUnread = computeRosterUnreadCounts(nextMessageUnread, entry.briefings, undefined, mainBotId);
					const nextFailed = { ...(entry.failedAttention ?? {}) };
					delete nextFailed[gKey];
					nextEntry = {
						...entry,
						targetSummaries: nextSummaries,
						unreadCounts: nextUnread,
						messageUnreadCounts: nextMessageUnread,
						failedAttention: nextFailed,
					};
					break;
				}
				case "routine.updated": {
					nextEntry = {
						...entry,
						routines: upsertById(entry.routines ?? [], event.routine),
					};
					break;
				}
				case "routine.deleted": {
					nextEntry = {
						...entry,
						routines: (entry.routines ?? []).filter(r => r.id !== event.routineId),
					};
					break;
				}
				case "routineProposal.updated": {
					const nextProposals = upsertRoutineProposal(entry.routineProposals ?? [], event.proposal);
					nextEntry = {
						...entry,
						routineProposals: nextProposals,
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: entry.approvals,
							deferredApprovals: entry.deferredApprovals,
							humanRequests: entry.humanRequests,
							routineProposals: nextProposals,
							delegations: entry.delegations,
						}),
					};
					break;
				}
				case "run.updated": {
					const prevBgRun = (entry.runs ?? []).find(r => r.id === event.run.id);
					if (prevBgRun && botRunStateRank(event.run.state) < botRunStateRank(prevBgRun.state)) {
						return {};
					}
					const prevBgWasTerminal =
						prevBgRun?.state === "succeeded" ||
						prevBgRun?.state === "failed" ||
						prevBgRun?.state === "cancelled" ||
						prevBgRun?.state === "skipped_overlap";
					const isTerminal =
						event.run.state === "succeeded" ||
						event.run.state === "failed" ||
						event.run.state === "cancelled" ||
						event.run.state === "skipped_overlap";
					if (isTerminal && !prevBgWasTerminal && typeof event.run.costUsd === "number" && event.run.costUsd > 0) {
						settledBgRunCost = {
							runId: event.run.id,
							botId: event.run.botId,
							botName: entry.bots.find(b => b.id === event.run.botId)?.name ?? null,
							costUsd: event.run.costUsd,
							now: event.run.endedAt ?? Date.now(),
						};
					}
					const normalizedRun: BotRun = isTerminal ? { ...event.run, waitingOnResource: null } : event.run;
					const nextRuns = upsertBackgroundRun(entry.runs, normalizedRun);
					const runTargetKey = event.run.groupId ? `group:${event.run.groupId}` : `bot:${event.run.botId}`;
					const isSilentFailure = isSilentBackgroundFailureRun(event.run, entry.routines);
					const isSilentBg = isSilentBackgroundBotRun(event.run, entry.routines);
					let nextFailed = entry.failedAttention ?? {};
					if (event.run.state === "failed" && !isSilentFailure) {
						nextFailed = { ...nextFailed, [runTargetKey]: event.run.id };
					} else if (
						((event.run.state === "succeeded" && !isSilentFailure) ||
							((event.run.state === "running" || event.run.state === "queued") && !isSilentBg)) &&
						runTargetKey in nextFailed
					) {
						nextFailed = { ...nextFailed };
						delete nextFailed[runTargetKey];
					}
					if (isTerminal) {
						const stillRunning = nextRuns.some(r => r.botId === event.run.botId && r.state === "running");
						if (!stillRunning) {
							terminalBotToFade = { botId: event.run.botId, endedAt: event.run.endedAt ?? Date.now() };
						}
					}
					nextEntry = {
						...entry,
						runs: nextRuns,
						failedAttention: nextFailed,
					};
					break;
				}
				case "delegation.updated": {
					const nextDelegations = upsertBackgroundDelegation(entry.delegations, event.delegation);
					nextEntry = {
						...entry,
						delegations: nextDelegations,
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: entry.approvals,
							deferredApprovals: entry.deferredApprovals,
							humanRequests: entry.humanRequests,
							routineProposals: entry.routineProposals,
							delegations: nextDelegations,
						}),
					};
					break;
				}
				case "approval.requested":
				case "approval.resolved": {
					const nextApprovals = upsertApproval(entry.approvals ?? [], event.approval);
					const nextDeferred =
						event.type === "approval.resolved" && event.deferred
							? prependOrUpsertById(entry.deferredApprovals ?? [], event.deferred)
							: entry.deferredApprovals;
					nextEntry = {
						...entry,
						approvals: nextApprovals,
						...(nextDeferred !== entry.deferredApprovals ? { deferredApprovals: nextDeferred } : {}),
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: nextApprovals,
							deferredApprovals: nextDeferred,
							humanRequests: entry.humanRequests,
							routineProposals: entry.routineProposals,
							delegations: entry.delegations,
						}),
					};
					break;
				}
				case "approval.deferred":
				case "approval.deferred.resolved": {
					const nextDeferred = prependOrUpsertById(entry.deferredApprovals ?? [], event.deferred);
					nextEntry = {
						...entry,
						deferredApprovals: nextDeferred,
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: entry.approvals,
							deferredApprovals: nextDeferred,
							humanRequests: entry.humanRequests,
							routineProposals: entry.routineProposals,
							delegations: entry.delegations,
						}),
					};
					break;
				}
				case "human_request.created":
				case "human_request.resolved": {
					const nextHumanReqs = prependOrUpsertById(entry.humanRequests ?? [], event.request);
					let nextSummaries = entry.targetSummaries;
					if (event.type === "human_request.created") {
						const key = `bot:${event.request.botId}`;
						const prevSummary = entry.targetSummaries?.[key];
						const rawPreview = event.request.title?.trim() || event.request.reason?.trim() || "";
						const preview =
							summarizeBotMessagePreview({ content: rawPreview }) ?? prevSummary?.lastPreview ?? null;
						if (event.request.createdAt >= (prevSummary?.lastMessageAt ?? 0)) {
							nextSummaries = {
								...(entry.targetSummaries ?? {}),
								[key]: {
									lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.request.createdAt),
									lastPreview: preview,
									unreadCount: prevSummary?.unreadCount ?? 0,
									lastReadAt: prevSummary?.lastReadAt ?? null,
								},
							};
						}
					}
					nextEntry = {
						...entry,
						humanRequests: nextHumanReqs,
						...(nextSummaries !== entry.targetSummaries ? { targetSummaries: nextSummaries } : {}),
						pendingAttentionCount: countPendingAttentionFromCollections({
							approvals: entry.approvals,
							deferredApprovals: entry.deferredApprovals,
							humanRequests: nextHumanReqs,
							routineProposals: entry.routineProposals,
							delegations: entry.delegations,
						}),
					};
					break;
				}
				case "computer.updated": {
					nextEntry = {
						...entry,
						computers: { ...(entry.computers ?? {}), [event.computer.botId]: event.computer },
					};
					break;
				}
				case "message.created": {
					if (event.message.threadId) return {};
					const hiddenStub = isHiddenBotStubMessage(event.message);
					const preview = summarizeBotMessagePreview(event.message);
					const msgRun = event.message.runId
						? (entry.runs ?? []).find(r => r.id === event.message.runId)
						: undefined;
					const targetBot = entry.bots.find(b => b.id === event.message.botId);
					const hasRichPayload = Boolean(
						event.message.viewCard || (event.message.attachments && event.message.attachments.length > 0),
					);
					const key = `bot:${event.message.botId}`;
					const nextMessageUnread = { ...(entry.messageUnreadCounts ?? entry.unreadCounts ?? {}) };
					const nextFailed = { ...(entry.failedAttention ?? {}) };
					const nextSummaries = { ...(entry.targetSummaries ?? {}) };
					const shouldIncrementUnread =
						event.message.role === "assistant" &&
						(typeof event.suppressUnread === "boolean"
							? !event.suppressUnread
							: !hiddenStub &&
								(hasRichPayload || !isSilentNoopMessageContent(event.message.content)) &&
								!(msgRun && isSilentUnreadBotRun(msgRun, entry.routines)) &&
								!isInternalHandoffUnreadSuppressed(event.message, Boolean(targetBot?.isMain)) &&
								event.message.runId !== null);
					if (shouldIncrementUnread) {
						delete nextFailed[key];
						if (!markBgUnreadSeen(hostKey, `msg:${event.message.id}`)) {
							nextMessageUnread[key] = (nextMessageUnread[key] ?? 0) + 1;
						}
					}
					const mainBotId = entry.bots.find(b => b.isMain)?.id ?? null;
					const nextUnread = computeRosterUnreadCounts(nextMessageUnread, entry.briefings, undefined, mainBotId);
					if (!hiddenStub) {
						const prevSummary = entry.targetSummaries?.[key];
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.message.createdAt),
							lastPreview: preview ?? prevSummary?.lastPreview ?? null,
							unreadCount: nextMessageUnread[key] ?? prevSummary?.unreadCount ?? 0,
							lastReadAt: prevSummary?.lastReadAt ?? null,
						};
					}
					nextEntry = {
						...entry,
						targetSummaries: nextSummaries,
						unreadCounts: nextUnread,
						messageUnreadCounts: nextMessageUnread,
						failedAttention: nextFailed,
					};
					break;
				}
				case "group.message.created": {
					const hiddenStub = isHiddenBotStubMessage(event.message);
					const preview = summarizeBotMessagePreview(event.message);
					const groupMsgRun = event.message.runId
						? (entry.runs ?? []).find(r => r.id === event.message.runId)
						: undefined;
					const groupMsgSession = event.message.sessionId
						? (entry.groupSessions ?? []).find(s => s.id === event.message.sessionId)
						: undefined;
					const originRun = groupMsgSession?.originRunId
						? (entry.runs ?? []).find(r => r.id === groupMsgSession.originRunId)
						: undefined;
					const hasGroupRichPayload = Boolean(
						event.message.viewCard || (event.message.attachments && event.message.attachments.length > 0),
					);
					const isSyncWithOriginSession = groupMsgSession?.syncWithOrigin === true;
					const key = `group:${event.message.groupId}`;
					const isArchived = Boolean(entry.groups.find(g => g.id === event.message.groupId)?.archived);
					const nextMessageUnread = { ...(entry.messageUnreadCounts ?? entry.unreadCounts ?? {}) };
					const nextFailed = { ...(entry.failedAttention ?? {}) };
					const nextSummaries = { ...(entry.targetSummaries ?? {}) };
					const isGroupUnreadSuppressed =
						typeof event.suppressUnread === "boolean"
							? event.suppressUnread
							: hiddenStub ||
								(!hasGroupRichPayload && isSilentNoopMessageContent(event.message.content)) ||
								Boolean(
									(groupMsgRun && isSilentUnreadBotRun(groupMsgRun, entry.routines)) ||
										(originRun && isSilentUnreadBotRun(originRun, entry.routines)),
								);
					const shouldIncrementGroupUnread =
						typeof event.suppressUnread === "boolean"
							? !event.suppressUnread && !isArchived
							: !isGroupUnreadSuppressed &&
								!isArchived &&
								!isSyncWithOriginSession &&
								!isMidSessionGroupMessage(event.message, entry.groupSessions);
					if (event.message.senderKind === "bot" && !isGroupUnreadSuppressed) {
						delete nextFailed[key];
						if (shouldIncrementGroupUnread && !markBgUnreadSeen(hostKey, `gmsg:${event.message.id}`)) {
							nextMessageUnread[key] = (nextMessageUnread[key] ?? 0) + 1;
						}
					}
					const mainBotId = entry.bots.find(b => b.isMain)?.id ?? null;
					const nextUnread = computeRosterUnreadCounts(nextMessageUnread, entry.briefings, undefined, mainBotId);
					if (!hiddenStub) {
						const prevSummary = entry.targetSummaries?.[key];
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.message.createdAt),
							lastPreview: preview ?? prevSummary?.lastPreview ?? null,
							unreadCount: isArchived ? 0 : (nextMessageUnread[key] ?? prevSummary?.unreadCount ?? 0),
							lastReadAt: prevSummary?.lastReadAt ?? null,
						};
					}
					nextEntry = {
						...entry,
						targetSummaries: nextSummaries,
						unreadCounts: nextUnread,
						messageUnreadCounts: nextMessageUnread,
						failedAttention: nextFailed,
					};
					break;
				}
				case "briefing.created":
				case "briefing.updated": {
					const prevBriefings = entry.briefings ?? [];
					const nextBriefings = prependOrUpsertById(prevBriefings, event.briefing, MAX_MERGED_BRIEFINGS);
					const nextSummaries =
						event.type === "briefing.created"
							? mergeBriefingSummaryIntoTargets(entry.targetSummaries ?? {}, [event.briefing], entry.bots)
							: entry.targetSummaries;
					const mainBotId = entry.bots.find(b => b.isMain)?.id ?? null;
					const baseMessageUnread = entry.messageUnreadCounts
						? { ...entry.messageUnreadCounts }
						: (() => {
								const derived = { ...(entry.unreadCounts ?? {}) };
								if (prevBriefings.length > 0) {
									const prevBriefingCounts = new Map<string, number>();
									for (const item of prevBriefings) {
										if (item.tier !== "silent_log" && item.readAt === null) {
											prevBriefingCounts.set(item.botId, (prevBriefingCounts.get(item.botId) ?? 0) + 1);
											if (mainBotId && item.botId !== mainBotId) {
												prevBriefingCounts.set(mainBotId, (prevBriefingCounts.get(mainBotId) ?? 0) + 1);
											}
										}
									}
									for (const [bId, cnt] of prevBriefingCounts) {
										const k = `bot:${bId}`;
										const remaining = (derived[k] ?? 0) - cnt;
										if (remaining <= 0) delete derived[k];
										else derived[k] = remaining;
									}
								}
								return derived;
							})();
					const nextUnread = computeRosterUnreadCounts(baseMessageUnread, nextBriefings, undefined, mainBotId);
					nextEntry = {
						...entry,
						briefings: nextBriefings,
						messageUnreadCounts: baseMessageUnread,
						unreadCounts: nextUnread,
						...(nextSummaries !== entry.targetSummaries ? { targetSummaries: nextSummaries } : {}),
					};
					break;
				}
				default:
					return {};
			}

			if (!nextEntry) return {};
			if (event.type !== "bootstrap" && typeof eventSeq === "number" && Number.isFinite(eventSeq)) {
				const prevSeq = nextEntry.latestSeq ?? 0;
				if (eventSeq > prevSeq) {
					nextEntry = { ...nextEntry, latestSeq: eventSeq };
				}
			}
			return {
				hostRostersByKey: {
					...state.hostRostersByKey,
					[hostKey]: nextEntry,
				},
				...(nextCrossCalls ? { crossCallLinks: nextCrossCalls } : {}),
			};
		});

		if (settledBgRunCost) {
			evaluateBotRunCostAlert(settledBgRunCost);
		}
		if (terminalBotToFade) {
			const { botId, endedAt } = terminalBotToFade;
			const lingeringLinks = get().crossCallLinks.filter(
				l =>
					l.state === "active" &&
					(!l.groupId || l.id.startsWith("toolcall:")) &&
					l.fromHostKey === hostKey &&
					l.fromBotId === botId,
			);
			if (lingeringLinks.length > 0) {
				const lingeringIds = new Set(lingeringLinks.map(l => l.id));
				set(state => ({
					crossCallLinks: state.crossCallLinks.map(l =>
						lingeringIds.has(l.id) ? { ...l, state: "fading", endedAt } : l,
					),
				}));
				for (const link of lingeringLinks) {
					clearCrossCallTimers(link.id);
					const timer = setTimeout(() => {
						clearCrossCallTimers(link.id);
						set(state => ({
							crossCallLinks: state.crossCallLinks.filter(l => l.id !== link.id),
						}));
					}, CROSS_CALL_FADE_MS);
					crossCallFadeTimers.set(link.id, timer);
				}
			}
		}
	};

	const clearCrossCallLinksForHost = (targetHostKey: string) => {
		set(state => {
			const nextCrossCalls = state.crossCallLinks.filter(link => {
				const drop = link.fromHostKey === targetHostKey || link.toHostKey === targetHostKey;
				if (drop) clearCrossCallTimers(link.id);
				return !drop;
			});
			return nextCrossCalls.length !== state.crossCallLinks.length ? { crossCallLinks: nextCrossCalls } : {};
		});
	};

	const connectBackgroundObserver = async (handle: BackgroundObserverHandle): Promise<void> => {
		const isStillValid = () =>
			!handle.closed &&
			backgroundObserversActive &&
			handle.generation === backgroundObserverGeneration &&
			backgroundObservers.get(handle.hostKey) === handle &&
			resolveActiveHostKey(get()) !== handle.hostKey;

		if (!isStillValid() || typeof WebSocket === "undefined") return;
		if (!handle.token) {
			closeBackgroundObserver(handle.hostKey);
			return;
		}

		let settled = false;
		const scheduleBgReconnect = () => {
			if (settled) return;
			settled = true;
			clearBackgroundWatchdog(handle);
			if (!isStillValid()) {
				if (backgroundObservers.get(handle.hostKey) === handle) {
					closeBackgroundObserver(handle.hostKey);
				}
				return;
			}
			if (handle.attempts >= BG_OBSERVER_MAX_RECONNECT_ATTEMPTS) {
				closeBackgroundObserver(handle.hostKey);
				clearCrossCallLinksForHost(handle.hostKey);
				set(state => {
					const prev = state.hostRostersByKey[handle.hostKey];
					if (!prev || resolveActiveHostKey(state) === handle.hostKey) return {};
					return {
						hostRostersByKey: {
							...state.hostRostersByKey,
							[handle.hostKey]: {
								...prev,
								status: "offline",
								latencyMs: null,
							},
						},
					};
				});
				return;
			}
			const delay = BG_OBSERVER_BACKOFF_MS[Math.min(handle.attempts, BG_OBSERVER_BACKOFF_MS.length - 1)] ?? 30_000;
			handle.attempts += 1;
			handle.reconnectTimer = setTimeout(() => {
				handle.reconnectTimer = null;
				void connectBackgroundObserver(handle);
			}, delay);
		};

		const armBgWatchdog = (ws: WebSocket) => {
			if (handle.watchdogTimer) {
				clearTimeout(handle.watchdogTimer);
				handle.watchdogTimer = null;
			}
			handle.watchdogTimer = setTimeout(() => {
				handle.watchdogTimer = null;
				if (!isStillValid() || handle.ws !== ws) return;
				handle.ws = null;
				try {
					ws.close();
				} catch {
					// ignore close error
				}
				scheduleBgReconnect();
			}, BG_OBSERVER_WATCHDOG_MS);
		};

		const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
		handle.abortController = controller;
		try {
			const matchedSaved = handle.hostKey.startsWith("remote:")
				? get().savedRemoteHosts.find(h => `remote:${h.id}` === handle.hostKey)
				: undefined;
			const bgCandidates = getSavedHostCandidateUrls(matchedSaved, handle.baseUrl);
			const probed = await probeEventTicket(
				bgCandidates.length > 0 ? bgCandidates : [handle.baseUrl],
				handle.token,
				controller?.signal,
				8_000,
				5_000,
				{ transientRetries: 0 },
			);
			if (handle.abortController === controller) {
				handle.abortController = null;
			}
			if (!isStillValid()) return;
			if (probed.baseUrl !== handle.baseUrl) {
				handle.baseUrl = probed.baseUrl;
			}
			const wsUrl = new URL(`${probed.baseUrl}/api/events`);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
			wsUrl.searchParams.set("ticket", probed.ticket);
			if (handle.afterSeq > 0) {
				wsUrl.searchParams.set("afterSeq", String(handle.afterSeq));
			}
			const ws = new WebSocket(wsUrl);
			handle.ws = ws;
			ws.addEventListener("open", () => {
				if (!isStillValid() || handle.ws !== ws) {
					try {
						ws.close();
					} catch {
						// ignore close error
					}
					return;
				}
				handle.attempts = 0;
				armBgWatchdog(ws);
				if (handle.pingTimer) {
					clearInterval(handle.pingTimer);
					handle.pingTimer = null;
				}
				handle.pingTimer = setInterval(() => {
					if (!isStillValid() || handle.ws !== ws) return;
					safeWsSend(ws, { type: "ping", ts: Date.now() });
				}, WS_CLIENT_PING_INTERVAL_MS);
				handle.pingTimer.unref?.();
			});
			ws.addEventListener("message", event => {
				if (handle.closed || handle.ws !== ws) return;
				if (resolveActiveHostKey(get()) === handle.hostKey) {
					closeBackgroundObserver(handle.hostKey);
					return;
				}
				armBgWatchdog(ws);
				try {
					const payload = JSON.parse(String(event.data)) as
						| (BackgroundHostEvent & { seq?: number })
						| { type: "ping"; ts?: number }
						| { type: "pong"; ts?: number }
						| { type: "resync_required"; latestSeq?: number };
					if (!payload) return;
					if (payload.type === "ping") {
						safeWsSend(ws, { type: "pong", ts: typeof payload.ts === "number" ? payload.ts : Date.now() });
						return;
					}
					if (payload.type === "pong") return;
					if (payload.type === "resync_required") {
						const nextSeq =
							typeof payload.latestSeq === "number" && Number.isFinite(payload.latestSeq)
								? payload.latestSeq
								: 0;
						handle.afterSeq = nextSeq;
						set(state => {
							const prev = state.hostRostersByKey[handle.hostKey];
							const nextCrossCalls = state.crossCallLinks.filter(link => {
								const drop = link.fromHostKey === handle.hostKey || link.toHostKey === handle.hostKey;
								if (drop) clearCrossCallTimers(link.id);
								return !drop;
							});
							const crossCallsChanged = nextCrossCalls.length !== state.crossCallLinks.length;
							const latestSeqChanged = Boolean(prev && prev.latestSeq !== nextSeq);
							if (!crossCallsChanged && !latestSeqChanged) return {};
							return {
								...(crossCallsChanged ? { crossCallLinks: nextCrossCalls } : {}),
								...(latestSeqChanged && prev
									? {
											hostRostersByKey: {
												...state.hostRostersByKey,
												[handle.hostKey]: { ...prev, latestSeq: nextSeq },
											},
										}
									: {}),
							};
						});
						void get()
							.loadAllHostRosters({ hostKey: handle.hostKey })
							.catch(() => undefined);
						return;
					}
					let frameSeq: number | undefined;
					if (typeof payload.seq === "number" && Number.isFinite(payload.seq)) {
						if (payload.seq <= handle.afterSeq) return;
						handle.afterSeq = payload.seq;
						frameSeq = payload.seq;
					}
					applyBackgroundHostEvent(handle.hostKey, payload, frameSeq);
				} catch {
					// ignore malformed background frame
				}
			});
			ws.addEventListener("error", () => {
				clearBackgroundWatchdog(handle);
				if (handle.ws === ws) {
					handle.ws = null;
					try {
						ws.close();
					} catch {
						// ignore close error
					}
				}
				scheduleBgReconnect();
			});
			ws.addEventListener("close", () => {
				clearBackgroundWatchdog(handle);
				if (handle.ws === ws) {
					handle.ws = null;
				}
				scheduleBgReconnect();
			});
		} catch (error) {
			if (handle.abortController === controller) {
				handle.abortController = null;
			}
			const apiErr = error as BotApiError | undefined;
			if (apiErr?.status === 401 || apiErr?.status === 403) {
				backgroundHostTokens.delete(handle.hostKey);
				closeBackgroundObserver(handle.hostKey);
				clearCrossCallLinksForHost(handle.hostKey);
				const authErrMsg = error instanceof Error ? error.message : `HTTP ${apiErr.status}`;
				set(state => {
					const prev = state.hostRostersByKey[handle.hostKey];
					if (!prev || resolveActiveHostKey(state) === handle.hostKey) return {};
					return {
						hostRostersByKey: {
							...state.hostRostersByKey,
							[handle.hostKey]: {
								...prev,
								status: "needs-repair",
								latencyMs: null,
								error: authErrMsg,
							},
						},
					};
				});
				return;
			}
			scheduleBgReconnect();
		}
	};

	const startBackgroundObserver = async (handle: BackgroundObserverHandle): Promise<void> => {
		if (!handle.token) {
			let resolvedToken: string | null = null;
			if (handle.hostKey === "local-docker") {
				const cred = await readSecureConnection().catch(() => null);
				if (cred?.isLocalDocker && cred.token) resolvedToken = cred.token;
			} else if (handle.hostKey.startsWith("remote:")) {
				const savedId = handle.hostKey.slice("remote:".length);
				const credStore = typeof window !== "undefined" ? window.omp?.botHost : undefined;
				const selected = await credStore?.selectSavedHost?.(savedId, { commit: false }).catch(() => null);
				if (selected?.token) resolvedToken = selected.token;
			}
			if (
				handle.closed ||
				!backgroundObserversActive ||
				handle.generation !== backgroundObserverGeneration ||
				backgroundObservers.get(handle.hostKey) !== handle ||
				resolveActiveHostKey(get()) === handle.hostKey
			) {
				return;
			}
			if (!resolvedToken) {
				closeBackgroundObserver(handle.hostKey);
				return;
			}
			handle.token = resolvedToken;
			backgroundHostTokens.set(handle.hostKey, resolvedToken);
		}
		await connectBackgroundObserver(handle);
	};

	const initLocalMode = async () => {
		const bridge = getLocalBotsBridge();
		if (!bridge) {
			set({
				hostMode: "local",
				connected: false,
				connecting: false,
				connectionState: "disconnected",
			});
			return;
		}
		const gen = modeSwitchGeneration;
		ensureLocalSubscription();
		set({ hostMode: "local", connecting: true, connectionState: "connecting", error: null });
		try {
			const snap = await bridge.bootstrap();
			if (gen !== modeSwitchGeneration) return;
			flushPendingDeltas();
			const patch = applyBootstrapSnapshot(get(), snap, "local");
			set({
				...patch,
				connected: true,
				connecting: false,
				connectionState: "connected",
				error: null,
			});
			const target = patch.activeTarget ?? get().activeTarget;
			if (target?.kind === "bot") {
				await Promise.all([
					get().loadMessages(target.id),
					get()
						.refreshComputer(target.id)
						.catch(() => undefined),
				]);
			} else if (target?.kind === "group") {
				await get().loadGroupMessages(target.id);
			}
			if (gen !== modeSwitchGeneration) return;
			void get().refreshDockerStatus();
		} catch (error) {
			if (gen !== modeSwitchGeneration) return;
			set({
				connected: false,
				connecting: false,
				connectionState: "disconnected",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const persistMarkRead = (key: string, readAt?: number) => {
		const bridge = getLocalBotsBridge();
		if (!isRemoteTransport(get()) && bridge) {
			void bridge.markRead?.(key, readAt ?? Date.now())?.catch(() => undefined);
			return;
		}
		const connection = get().connection;
		if (!connection) return;
		const payload: { targetKey: string; readAt?: number } = { targetKey: key };
		if (typeof readAt === "number" && Number.isFinite(readAt)) payload.readAt = readAt;
		void apiRequest(connection, "/api/read", {
			method: "POST",
			body: JSON.stringify(payload),
		}).catch(() => undefined);
	};

	const flushPendingDeltas = () => {
		if (deltaRafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
			window.cancelAnimationFrame(deltaRafId);
		}
		deltaRafId = null;
		if (deltaFallbackTimer !== null) {
			clearTimeout(deltaFallbackTimer);
			deltaFallbackTimer = null;
		}
		if (pendingDmDeltas.size === 0 && pendingGroupDeltas.size === 0 && pendingThreadDeltas.size === 0) return;
		const dmBatch = [...pendingDmDeltas.entries()];
		const groupBatch = [...pendingGroupDeltas.entries()];
		const threadBatch = [...pendingThreadDeltas.entries()];
		pendingDmDeltas.clear();
		pendingGroupDeltas.clear();
		pendingThreadDeltas.clear();
		set(state => {
			let nextStreaming = state.streaming;
			if (dmBatch.length > 0) {
				nextStreaming = { ...state.streaming };
				for (const [botId, entry] of dmBatch) {
					nextStreaming[botId] = entry.replace ? entry.delta : `${nextStreaming[botId] ?? ""}${entry.delta}`;
				}
			}
			let nextGroupStreaming = state.groupStreaming;
			if (groupBatch.length > 0) {
				nextGroupStreaming = { ...state.groupStreaming };
				for (const [groupId, botsMap] of groupBatch) {
					const existing = { ...(nextGroupStreaming[groupId] ?? {}) };
					for (const [botId, entry] of botsMap) {
						existing[botId] = entry.replace ? entry.delta : `${existing[botId] ?? ""}${entry.delta}`;
					}
					nextGroupStreaming[groupId] = existing;
				}
			}
			let nextStreamingByThread = state.streamingByThread;
			if (threadBatch.length > 0) {
				nextStreamingByThread = { ...state.streamingByThread };
				for (const [tid, entry] of threadBatch) {
					nextStreamingByThread[tid] = entry.replace
						? entry.delta
						: `${nextStreamingByThread[tid] ?? ""}${entry.delta}`;
				}
			}
			return {
				...(dmBatch.length > 0 ? { streaming: nextStreaming } : {}),
				...(groupBatch.length > 0 ? { groupStreaming: nextGroupStreaming } : {}),
				...(threadBatch.length > 0 ? { streamingByThread: nextStreamingByThread } : {}),
			};
		});
	};

	const scheduleDeltaFlush = () => {
		const isHidden = typeof document !== "undefined" && document.hidden === true;
		if (isHidden) {
			if (deltaFallbackTimer !== null) return;
			deltaFallbackTimer = setTimeout(() => {
				deltaFallbackTimer = null;
				lastDeltaFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
				flushPendingDeltas();
			}, DELTA_FLUSH_BACKGROUND_INTERVAL_MS);
			return;
		}
		if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
			if (deltaRafId !== null) return;
			const tick = (frameTs?: number) => {
				const now =
					typeof frameTs === "number" && Number.isFinite(frameTs) && frameTs > 0
						? frameTs
						: typeof performance !== "undefined"
							? performance.now()
							: Date.now();
				if (
					lastDeltaFlushAt > 0 &&
					now > lastDeltaFlushAt &&
					now - lastDeltaFlushAt < DELTA_FLUSH_MIN_INTERVAL_MS
				) {
					deltaRafId = window.requestAnimationFrame(tick);
					return;
				}
				deltaRafId = null;
				lastDeltaFlushAt = now;
				flushPendingDeltas();
			};
			deltaRafId = window.requestAnimationFrame(tick);
			return;
		}
		flushPendingDeltas();
	};

	const scheduleMessageLoadRetry = () => {
		if (messageLoadRetryTimer || failedMessageLoadTargets.size === 0) return;
		const delay =
			MESSAGE_LOAD_RETRY_DELAYS_MS[Math.min(messageLoadRetryAttempt, MESSAGE_LOAD_RETRY_DELAYS_MS.length - 1)]!;
		if (messageLoadRetryAttempt >= MESSAGE_LOAD_RETRY_DELAYS_MS.length) return;
		messageLoadRetryAttempt += 1;
		const startGen = modeSwitchGeneration;
		messageLoadRetryTimer = setTimeout(() => {
			messageLoadRetryTimer = null;
			if (startGen !== modeSwitchGeneration) return;
			const st = get();
			if (isRemoteTransport(st) && !st.connected && st.connectionState !== "connected") return;
			const active = st.activeTarget;
			const activeKey = targetKey(active);
			if (active && activeKey && failedMessageLoadTargets.has(activeKey)) {
				if (active.kind === "bot") void get().loadMessages(active.id);
				else void get().loadGroupMessages(active.id);
			}
		}, delay);
	};

	const runGuaranteedSync = (expectedGen: number): void => {
		if (postConnectSyncRetryTimer) {
			clearTimeout(postConnectSyncRetryTimer);
			postConnectSyncRetryTimer = null;
		}
		postConnectSyncRetryAttempt = 0;
		syncEpoch += 1;
		const attemptSync = () => {
			if (expectedGen !== socketGeneration || !get().connection || get().hostMode === "local") return;
			void get()
				.sync()
				.then(() => {
					if (expectedGen !== socketGeneration) return;
					if (!lastSyncFailed) {
						postConnectSyncRetryAttempt = 0;
						return;
					}
					if (postConnectSyncRetryAttempt >= SYNC_RETRY_DELAYS_MS.length) return;
					const delay = SYNC_RETRY_DELAYS_MS[postConnectSyncRetryAttempt]!;
					postConnectSyncRetryAttempt += 1;
					postConnectSyncRetryTimer = setTimeout(() => {
						postConnectSyncRetryTimer = null;
						attemptSync();
					}, delay);
				})
				.catch(() => {
					if (expectedGen !== socketGeneration) return;
					if (postConnectSyncRetryAttempt >= SYNC_RETRY_DELAYS_MS.length) return;
					const delay = SYNC_RETRY_DELAYS_MS[postConnectSyncRetryAttempt]!;
					postConnectSyncRetryAttempt += 1;
					postConnectSyncRetryTimer = setTimeout(() => {
						postConnectSyncRetryTimer = null;
						attemptSync();
					}, delay);
				});
		};
		attemptSync();
	};

	const scheduleGapReconcileSync = (expectedGen: number): void => {
		if (gapReconcileTimer) return;
		gapReconcileTimer = setTimeout(() => {
			gapReconcileTimer = null;
			if (expectedGen !== socketGeneration) return;
			runGuaranteedSync(expectedGen);
		}, 250);
	};

	const connectSocket = async (options?: {
		skipOpenSync?: boolean;
		forceSyncOnOpen?: boolean;
		connectTimeoutMs?: number;
		handshakeTimeoutMs?: number;
		prefetchedTicket?: string;
	}): Promise<boolean> => {
		const current = get().connection;
		if (!current) return false;
		const generation = ++socketGeneration;
		clearTimers();
		if (socket) {
			try {
				socket.close();
			} catch {
				// ignore close error
			}
			socket = null;
		}
		const armWatchdog = (ws: WebSocket) => {
			if (socketProbeTimer) clearTimeout(socketProbeTimer);
			if (socketWatchdogTimer) clearTimeout(socketWatchdogTimer);
			// Active two-stage probe: nudge the server with a client ping at 40s of silence before
			// declaring the TCP connection dead at 70s.
			socketProbeTimer = setTimeout(() => {
				socketProbeTimer = null;
				if (generation !== socketGeneration || socket !== ws) return;
				safeWsSend(ws, { type: "ping", ts: Date.now() });
			}, WS_ACTIVE_PROBE_SILENCE_MS);
			socketWatchdogTimer = setTimeout(() => {
				if (generation !== socketGeneration || socket !== ws) return;
				try {
					ws.close();
				} catch {
					// ignore close error
				}
			}, WS_WATCHDOG_MS);
		};
		if (!onlineCleanup && typeof window !== "undefined" && typeof window.addEventListener === "function") {
			const triggerWakeReconnect = () => {
				const st = get();
				if (!st.connection || st.hostMode === "local") return;
				const now = Date.now();
				if (st.connectionState === "connected" && socket) {
					// Actively verify half-open sockets immediately after macOS sleep / Wi-Fi roam.
					if (now - lastWakeReconnectAt >= 5_000) {
						lastWakeReconnectAt = now;
						safeWsSend(socket, { type: "ping", ts: now });
					}
					return;
				}
				if (st.connectionState !== "reconnecting") return;
				if (now - lastWakeReconnectAt < 1500) return;
				lastWakeReconnectAt = now;
				reconnectAttempts = 0;
				clearTimers();
				void connectSocket({ forceSyncOnOpen: true });
			};
			const onVisibility = () => {
				if (typeof document !== "undefined" && document.visibilityState === "visible") {
					triggerWakeReconnect();
				}
			};
			window.addEventListener("online", triggerWakeReconnect);
			window.addEventListener("focus", triggerWakeReconnect);
			if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
				document.addEventListener("visibilitychange", onVisibility);
			}
			onlineCleanup = () => {
				window.removeEventListener("online", triggerWakeReconnect);
				window.removeEventListener("focus", triggerWakeReconnect);
				if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
					document.removeEventListener("visibilitychange", onVisibility);
				}
			};
		}
		let activeConnection = current;
		try {
			let ticket = options?.prefetchedTicket;
			if (!ticket) {
				const matchedSaved =
					get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, current.baseUrl)
						: undefined;
				const candidates = getSavedHostCandidateUrls(matchedSaved, current.baseUrl);
				const probed = await probeEventTicket(
					candidates.length > 0 ? candidates : [current.baseUrl],
					current.token,
					getConnectionAbortSignal(),
					options?.connectTimeoutMs ?? 15_000,
					10_000,
					{ transientRetries: 1 },
				);
				if (generation !== socketGeneration || get().connection !== current) return false;
				ticket = probed.ticket;
				if (probed.baseUrl !== current.baseUrl) {
					activeConnection = { ...current, baseUrl: probed.baseUrl };
					set({ connection: activeConnection });
				}
			}
			if (generation !== socketGeneration || get().connection?.token !== activeConnection.token) return false;
			const wsUrl = new URL(`${activeConnection.baseUrl}/api/events`);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
			wsUrl.searchParams.set("ticket", ticket);
			if (lastEventSeq > 0) {
				wsUrl.searchParams.set("afterSeq", String(lastEventSeq));
			}
			const nextSocket = new WebSocket(wsUrl);
			socket = nextSocket;
			let opened = false;
			const handshakeTimeoutMs = options?.handshakeTimeoutMs ?? WS_HANDSHAKE_TIMEOUT_MS;
			socketHandshakeTimer = setTimeout(() => {
				if (opened || generation !== socketGeneration || socket !== nextSocket) return;
				socketHandshakeTimer = null;
				try {
					nextSocket.close();
				} catch {
					// ignore close error
				}
				if (generation === socketGeneration && socket === nextSocket) {
					clearTimers();
					socket = null;
					if (!get().connection || get().hostMode === "local") return;
					set(state => ({
						connected: false,
						connecting: false,
						connectionState: "reconnecting",
						reconnectingSince: state.reconnectingSince ?? Date.now(),
						pendingOAuth: null,
						error: "WebSocket connection timed out.",
					}));
					scheduleReconnect(() => connectSocket({ forceSyncOnOpen: true }));
				}
			}, handshakeTimeoutMs);
			nextSocket.addEventListener("open", () => {
				if (generation !== socketGeneration || socket !== nextSocket) return;
				opened = true;
				if (socketHandshakeTimer) {
					clearTimeout(socketHandshakeTimer);
					socketHandshakeTimer = null;
				}
				reconnectAttempts = 0;
				armWatchdog(nextSocket);
				socketPingTimer = setInterval(() => {
					if (generation !== socketGeneration || socket !== nextSocket) return;
					safeWsSend(nextSocket, { type: "ping", ts: Date.now() });
				}, WS_CLIENT_PING_INTERVAL_MS);
				socketPingTimer.unref?.();
				const needsBootstrap = !get().hostBootstrapLoaded;
				set(state => ({
					connected: true,
					connecting: false,
					connectionState: "connected",
					reconnectingSince: null,
					...(state.hostBootstrapLoaded ? { error: null } : {}),
				}));
				if (
					options?.forceSyncOnOpen ||
					(!options?.skipOpenSync && lastEventSeq === 0) ||
					(needsBootstrap && !syncPromise)
				) {
					runGuaranteedSync(generation);
				} else {
					const active = get().activeTarget;
					const activeKey = targetKey(active);
					if (active && activeKey && failedMessageLoadTargets.has(activeKey)) {
						if (active.kind === "bot") void get().loadMessages(active.id);
						else void get().loadGroupMessages(active.id);
					}
				}
			});
			nextSocket.addEventListener("message", event => {
				if (generation !== socketGeneration || socket !== nextSocket) return;
				armWatchdog(nextSocket);
				try {
					const payload = JSON.parse(String(event.data)) as
						| (BotEvent & { seq?: number })
						| { type: "ping"; ts?: number }
						| { type: "pong"; ts?: number }
						| { type: "resync_required"; latestSeq?: number };
					if (!payload) return;
					if (payload.type === "ping") {
						safeWsSend(nextSocket, {
							type: "pong",
							ts: typeof payload.ts === "number" ? payload.ts : Date.now(),
						});
						return;
					}
					if (payload.type === "pong") return;
					if (payload.type === "resync_required") {
						lastEventSeq = 0;
						const activeKey = resolveActiveHostKey(get());
						set(state => {
							const nextCrossCalls = state.crossCallLinks.filter(link => {
								const drop = link.fromHostKey === activeKey || link.toHostKey === activeKey;
								if (drop) clearCrossCallTimers(link.id);
								return !drop;
							});
							return {
								...(state.pendingOAuth ? { pendingOAuth: null } : {}),
								...(nextCrossCalls.length !== state.crossCallLinks.length
									? { crossCallLinks: nextCrossCalls }
									: {}),
							};
						});
						runGuaranteedSync(generation);
						return;
					}
					if (typeof payload.seq === "number" && payload.seq > 0) {
						if (payload.seq <= lastEventSeq) return;
						// Detect skipped sequence numbers (e.g. mid-flight drop or server-side truncation)
						// and reconcile automatically so no messages are silently lost.
						if (lastEventSeq > 0 && payload.seq > lastEventSeq + 1) {
							scheduleGapReconcileSync(generation);
						}
						lastEventSeq = payload.seq;
					}
					applyEvent(payload);
				} catch {
					// ignore malformed WS frame
				}
			});
			nextSocket.addEventListener("close", () => {
				if (generation !== socketGeneration || socket !== nextSocket) return;
				clearTimers();
				socket = null;
				if (!get().connection || get().hostMode === "local") return;
				const activeKey = resolveActiveHostKey(get());
				set(state => {
					const nextCrossCalls = state.crossCallLinks.filter(link => {
						const drop = link.fromHostKey === activeKey || link.toHostKey === activeKey;
						if (drop) clearCrossCallTimers(link.id);
						return !drop;
					});
					return {
						connected: false,
						connecting: false,
						connectionState: "reconnecting",
						reconnectingSince:
							state.reconnectingSince ?? (state.connected && state.hostBootstrapLoaded ? Date.now() : null),
						pendingOAuth: null,
						crossCallLinks: nextCrossCalls,
					};
				});
				scheduleReconnect(() => connectSocket({ forceSyncOnOpen: true }));
			});
			return true;
		} catch (error) {
			if (generation !== socketGeneration || get().connection !== activeConnection) return false;
			const apiErr = error as BotApiError | undefined;
			const status = apiErr?.status;
			if (status === 401 || status === 403) {
				set({
					connected: false,
					connecting: false,
					connectionState: "disconnected",
					reconnectingSince: null,
					pendingOAuth: null,
					error: error instanceof Error ? error.message : String(error),
				});
				return false;
			}
			let safeModeResult: SafeModeProbeResult | null = apiErr?.safeModeInfo
				? {
						baseUrl: apiErr.safeModeBaseUrl ?? activeConnection.baseUrl,
						safeMode: apiErr.safeModeInfo,
						...(apiErr.safeModeMeta ?? {}),
					}
				: null;
			if (!safeModeResult) {
				const matchedSaved =
					get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, activeConnection.baseUrl)
						: undefined;
				const candidates = getSavedHostCandidateUrls(matchedSaved, activeConnection.baseUrl);
				safeModeResult = await probeRemoteSafeMode(
					candidates.length > 0 ? candidates : [activeConnection.baseUrl],
					activeConnection.token,
					getConnectionAbortSignal(),
				);
				if (generation !== socketGeneration || get().connection !== activeConnection) return false;
			}
			if (safeModeResult) {
				set({
					connected: false,
					connecting: false,
					connectionState: "disconnected",
					reconnectingSince: null,
					pendingOAuth: null,
					error: null,
					hostSafeMode: safeModeResult.safeMode,
					...(safeModeResult.capabilities ? { hostCapabilities: safeModeResult.capabilities } : {}),
					...(safeModeResult.hostVersion ? { hostVersion: safeModeResult.hostVersion } : {}),
					...(safeModeResult.appVersion ? { hostAppVersion: safeModeResult.appVersion } : {}),
				});
				return false;
			}
			set(state => ({
				connected: false,
				connecting: false,
				connectionState: "reconnecting",
				reconnectingSince: state.reconnectingSince ?? Date.now(),
				pendingOAuth: null,
				error: error instanceof Error ? error.message : String(error),
			}));
			scheduleReconnect(() => connectSocket({ forceSyncOnOpen: true }));
			return false;
		}
	};

	const applyEvent = (event: BotEvent) => {
		if (event.type !== "message.delta" && event.type !== "group.delta") {
			flushPendingDeltas();
		}
		switch (event.type) {
			case "bot.created":
			case "bot.updated": {
				const becameActive = !get().activeTarget && !get().activeBotId;
				set(state => ({
					bots: upsertById(state.bots, event.bot),
					activeBotId: state.activeBotId ?? event.bot.id,
					activeTarget: state.activeTarget ?? { kind: "bot", id: event.bot.id },
					...(event.type === "bot.created" && !(event.bot.id in state.messagesLoadedByBot)
						? {
								messages: { ...state.messages, [event.bot.id]: state.messages[event.bot.id] ?? [] },
								messagesLoadedByBot: { ...state.messagesLoadedByBot, [event.bot.id]: true },
								hasMoreMessagesByBot: { ...state.hasMoreMessagesByBot, [event.bot.id]: false },
							}
						: {}),
				}));
				if (becameActive) {
					void get().loadMessages(event.bot.id);
				}
				if (event.bot.status === "ready" || event.bot.status === "error") {
					scheduleClearWorkingPhrase(event.bot.id, set);
				}
				break;
			}
			case "bot.context.updated": {
				set(state => ({
					contextUsageByBot: {
						...state.contextUsageByBot,
						[event.botId]: event.usage,
					},
				}));
				break;
			}
			case "bot.suggestion.updated": {
				set(state => ({
					promptSuggestionsByBot: {
						...state.promptSuggestionsByBot,
						[event.botId]: event.suggestion,
					},
				}));
				break;
			}
			case "bot.aside.updated": {
				const dismissed = dismissedAsideIdsByBot.get(event.botId);
				if (dismissed?.has(event.aside.id)) {
					break;
				}
				const stNow = get();
				const currentActiveScope = asideScopeKey(event.botId, stNow.activeThreadIdByBot[event.botId] ?? null);
				const mappedScope = asideScopeById.get(event.aside.id);
				const targetScope = mappedScope ?? currentActiveScope;
				const currentScopedAside =
					asideCacheByScope.get(targetScope) ??
					(targetScope === currentActiveScope ? stNow.asideByBot[event.botId] : undefined);
				if (
					event.aside.status === "cancelled" &&
					(!currentScopedAside || currentScopedAside.id !== event.aside.id)
				) {
					break;
				}
				asideScopeById.set(event.aside.id, targetScope);
				asideCacheByScope.set(targetScope, event.aside);
				if (targetScope !== currentActiveScope) {
					break;
				}
				set(state => ({
					asideByBot: {
						...state.asideByBot,
						[event.botId]: event.aside,
					},
				}));
				break;
			}
			case "thread.created": {
				set(state => {
					const existing = state.threadsByBot[event.thread.botId] ?? [];
					if (existing.some(th => th.id === event.thread.id)) return {};
					return {
						threadsByBot: {
							...state.threadsByBot,
							[event.thread.botId]: [event.thread, ...existing],
						},
					};
				});
				break;
			}
			case "thread.updated": {
				set(state => {
					const existing = state.threadsByBot[event.thread.botId] ?? [];
					const nextList = event.thread.archived
						? existing.filter(th => th.id !== event.thread.id)
						: existing.some(th => th.id === event.thread.id)
							? existing.map(th => (th.id === event.thread.id ? event.thread : th))
							: [event.thread, ...existing];
					const wasActive =
						event.thread.archived && state.activeThreadIdByBot[event.thread.botId] === event.thread.id;
					const nextActive = wasActive
						? { ...state.activeThreadIdByBot, [event.thread.botId]: null }
						: state.activeThreadIdByBot;
					const nextAside = wasActive
						? syncAsideForThreadSwitch(state.asideByBot, event.thread.botId, event.thread.id, null)
						: state.asideByBot;
					return {
						threadsByBot: {
							...state.threadsByBot,
							[event.thread.botId]: nextList,
						},
						...(nextActive !== state.activeThreadIdByBot ? { activeThreadIdByBot: nextActive } : {}),
						...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
					};
				});
				break;
			}
			case "thread.deleted": {
				pendingThreadDeltas.delete(event.threadId);
				clearAsideStateForThread(event.botId, event.threadId);
				set(state => {
					const existing = state.threadsByBot[event.botId] ?? [];
					const removedMsgs = state.threadMessages[event.threadId] ?? [];
					const keepDraftUrls = collectBlobUrls([], state.draftsByTarget[`bot:${event.botId}`]?.attachments);
					let nextOptimisticQueued = state.optimisticQueuedIds;
					for (const msg of removedMsgs) {
						revokeBlobUrls(msg.attachments, keepDraftUrls);
						if (msg.id.startsWith("optimistic:") && msg.id in nextOptimisticQueued) {
							if (nextOptimisticQueued === state.optimisticQueuedIds) {
								nextOptimisticQueued = { ...state.optimisticQueuedIds };
							}
							delete nextOptimisticQueued[msg.id];
						}
					}
					const nextThreadMsgs = { ...state.threadMessages };
					delete nextThreadMsgs[event.threadId];
					const nextThreadLoaded = { ...state.threadMessagesLoaded };
					delete nextThreadLoaded[event.threadId];
					const nextHasMoreByThread = { ...state.hasMoreMessagesByThread };
					delete nextHasMoreByThread[event.threadId];
					const nextThreadStreaming = { ...state.streamingByThread };
					delete nextThreadStreaming[event.threadId];
					const wasActive = state.activeThreadIdByBot[event.botId] === event.threadId;
					const nextActive = wasActive
						? { ...state.activeThreadIdByBot, [event.botId]: null }
						: state.activeThreadIdByBot;
					const nextAside = wasActive
						? syncAsideForThreadSwitch(state.asideByBot, event.botId, event.threadId, null, { dropPrev: true })
						: state.asideByBot;
					const botKey = `bot:${event.botId}`;
					const prevUncertain = state.uncertainSendsByTarget[botKey];
					let nextUncertain = state.uncertainSendsByTarget;
					if (prevUncertain?.some(entry => entry.threadId === event.threadId)) {
						const remaining = prevUncertain.filter(entry => entry.threadId !== event.threadId);
						nextUncertain = { ...state.uncertainSendsByTarget };
						if (remaining.length > 0) nextUncertain[botKey] = remaining;
						else delete nextUncertain[botKey];
					}
					return {
						threadsByBot: {
							...state.threadsByBot,
							[event.botId]: existing.filter(th => th.id !== event.threadId),
						},
						threadMessages: nextThreadMsgs,
						threadMessagesLoaded: nextThreadLoaded,
						hasMoreMessagesByThread: nextHasMoreByThread,
						streamingByThread: nextThreadStreaming,
						...(nextOptimisticQueued !== state.optimisticQueuedIds
							? { optimisticQueuedIds: nextOptimisticQueued }
							: {}),
						...(nextUncertain !== state.uncertainSendsByTarget ? { uncertainSendsByTarget: nextUncertain } : {}),
						...(nextActive !== state.activeThreadIdByBot ? { activeThreadIdByBot: nextActive } : {}),
						...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
					};
				});
				break;
			}
			case "wait.updated": {
				set(state => ({
					agentWaits: upsertById(state.agentWaits, event.wait),
					autonomySnapshot: syncWaitIntoAutonomySnapshot(state.autonomySnapshot, event.wait),
				}));
				break;
			}
			case "wait.deleted": {
				set(state => ({
					agentWaits: state.agentWaits.filter(w => w.id !== event.waitId),
					autonomySnapshot: removeWaitFromAutonomySnapshot(state.autonomySnapshot, event.waitId),
				}));
				break;
			}
			case "queue.reordered": {
				set(state => {
					const nextRuns = applyQueueOrder(state.runs, event.botId, event.runIds, event.threadId);
					return nextRuns === state.runs ? {} : { runs: nextRuns };
				});
				break;
			}
			case "bot.deleted": {
				const prevTarget = get().activeTarget;
				const timer = phraseHoldTimers.get(event.botId);
				if (timer) {
					clearTimeout(timer);
					phraseHoldTimers.delete(event.botId);
				}
				pendingDmDeltas.delete(event.botId);
				for (const [groupId, byBot] of pendingGroupDeltas.entries()) {
					byBot.delete(event.botId);
					if (byBot.size === 0) pendingGroupDeltas.delete(groupId);
				}
				pendingUnreadDividerByTarget.delete(`bot:${event.botId}`);
				loadMessagesGenByBot.set(event.botId, (loadMessagesGenByBot.get(event.botId) ?? 0) + 1);
				let fallbackBotId: string | null = null;
				set(state => {
					const bots = state.bots.filter(b => b.id !== event.botId);
					const nextMessages = { ...state.messages };
					delete nextMessages[event.botId];
					const nextComputers = { ...state.computers };
					delete nextComputers[event.botId];
					const nextFiles = { ...state.filesCache };
					delete nextFiles[event.botId];
					const nextStreaming = { ...state.streaming };
					delete nextStreaming[event.botId];
					const nextGroupStreaming: Record<string, Record<string, string>> = {};
					for (const [groupId, byBot] of Object.entries(state.groupStreaming)) {
						const copy = { ...byBot };
						delete copy[event.botId];
						if (Object.keys(copy).length > 0) nextGroupStreaming[groupId] = copy;
					}
					const nextContainerStats = { ...state.containerStats };
					delete nextContainerStats[event.botId];
					const nextLogs = { ...state.logsByBot };
					delete nextLogs[event.botId];
					const nextLogErrors = { ...state.unreadLogErrorsByBot };
					delete nextLogErrors[event.botId];
					const nextDailyRoutineRuns = { ...state.dailyRoutineRunsByBot };
					delete nextDailyRoutineRuns[event.botId];
					const nextDailyCost = { ...state.dailyCostByBot };
					delete nextDailyCost[event.botId];
					const nextPhrases = { ...state.workingPhrases };
					delete nextPhrases[event.botId];
					const nextUnread = { ...state.unreadCounts };
					delete nextUnread[`bot:${event.botId}`];
					const nextFailedAttention = { ...state.failedAttention };
					delete nextFailedAttention[`bot:${event.botId}`];
					const nextSummaries = { ...state.targetSummaries };
					delete nextSummaries[`bot:${event.botId}`];
					const nextLoaded = { ...state.messagesLoadedByBot };
					delete nextLoaded[event.botId];
					const nextDrafts = { ...state.draftsByTarget };
					revokeBlobUrls(nextDrafts[`bot:${event.botId}`]?.attachments);
					delete nextDrafts[`bot:${event.botId}`];
					const nextUncertainSends = { ...state.uncertainSendsByTarget };
					delete nextUncertainSends[`bot:${event.botId}`];
					const nextLateConfirmed = { ...state.lateConfirmedSendsByTarget };
					delete nextLateConfirmed[`bot:${event.botId}`];
					let nextOptimisticQueued = state.optimisticQueuedIds;
					for (const msg of state.messages[event.botId] ?? []) {
						revokeBlobUrls(msg.attachments);
						if (msg.id.startsWith("optimistic:") && msg.id in nextOptimisticQueued) {
							if (nextOptimisticQueued === state.optimisticQueuedIds) {
								nextOptimisticQueued = { ...state.optimisticQueuedIds };
							}
							delete nextOptimisticQueued[msg.id];
						}
					}
					const nextHasMore = { ...state.hasMoreMessagesByBot };
					delete nextHasMore[event.botId];
					const nextSkills = { ...state.skillsByBot };
					delete nextSkills[event.botId];
					const nextDividers = { ...state.unreadDividerMessageIdByTarget };
					delete nextDividers[`bot:${event.botId}`];
					const nextContext = { ...state.contextUsageByBot };
					delete nextContext[event.botId];
					const nextSuggestions = { ...state.promptSuggestionsByBot };
					delete nextSuggestions[event.botId];
					const nextAside = { ...state.asideByBot };
					delete nextAside[event.botId];
					clearAsideStateForBot(event.botId);
					const removedThreadIds = new Set((state.threadsByBot[event.botId] ?? []).map(th => th.id));
					const activeThreadForBot = state.activeThreadIdByBot[event.botId];
					if (activeThreadForBot) removedThreadIds.add(activeThreadForBot);
					for (const [tid, msgs] of Object.entries(state.threadMessages)) {
						if (msgs.some(m => m.botId === event.botId)) removedThreadIds.add(tid);
					}
					const nextThreadsByBot = { ...state.threadsByBot };
					delete nextThreadsByBot[event.botId];
					const nextActiveThreads = { ...state.activeThreadIdByBot };
					delete nextActiveThreads[event.botId];
					const nextThreadMsgs = { ...state.threadMessages };
					const nextThreadLoaded = { ...state.threadMessagesLoaded };
					const nextHasMoreByThread = { ...state.hasMoreMessagesByThread };
					const nextThreadStreaming = { ...state.streamingByThread };
					for (const tid of removedThreadIds) {
						for (const msg of nextThreadMsgs[tid] ?? []) {
							revokeBlobUrls(msg.attachments);
							if (msg.id.startsWith("optimistic:") && msg.id in nextOptimisticQueued) {
								if (nextOptimisticQueued === state.optimisticQueuedIds) {
									nextOptimisticQueued = { ...state.optimisticQueuedIds };
								}
								delete nextOptimisticQueued[msg.id];
							}
						}
						delete nextThreadMsgs[tid];
						delete nextThreadLoaded[tid];
						delete nextHasMoreByThread[tid];
						delete nextThreadStreaming[tid];
						pendingThreadDeltas.delete(tid);
					}
					const removedRunIds = new Set(state.runs.filter(r => r.botId === event.botId).map(r => r.id));
					const nextToolSteps: Record<string, BotToolStep[]> = {};
					for (const [runId, steps] of Object.entries(state.toolSteps)) {
						if (removedRunIds.has(runId)) continue;
						const kept = steps.filter(step => step.botId !== event.botId);
						if (kept.length > 0) nextToolSteps[runId] = kept;
					}
					const nextActiveBotId = resolveDefaultBotId(
						bots,
						state.activeBotId === event.botId ? null : state.activeBotId,
					);
					const wasActiveDeletedBot =
						(state.activeTarget?.kind === "bot" && state.activeTarget.id === event.botId) ||
						(!state.activeTarget && state.activeBotId === event.botId);
					const switchedToFallback = wasActiveDeletedBot && Boolean(nextActiveBotId);
					if (switchedToFallback) fallbackBotId = nextActiveBotId;
					const nextActiveTarget = wasActiveDeletedBot
						? nextActiveBotId
							? ({ kind: "bot", id: nextActiveBotId } as const)
							: null
						: state.activeTarget;
					return {
						bots,
						messages: nextMessages,
						computers: nextComputers,
						filesCache: nextFiles,
						streaming: nextStreaming,
						groupStreaming: nextGroupStreaming,
						containerStats: nextContainerStats,
						logsByBot: nextLogs,
						unreadLogErrorsByBot: nextLogErrors,
						dailyRoutineRunsByBot: nextDailyRoutineRuns,
						dailyCostByBot: nextDailyCost,
						workingPhrases: nextPhrases,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
						messagesLoadedByBot: nextLoaded,
						hasMoreMessagesByBot: nextHasMore,
						hasMoreMessagesByThread: nextHasMoreByThread,
						...(nextOptimisticQueued !== state.optimisticQueuedIds
							? { optimisticQueuedIds: nextOptimisticQueued }
							: {}),
						skillsByBot: nextSkills,
						draftsByTarget: nextDrafts,
						uncertainSendsByTarget: nextUncertainSends,
						lateConfirmedSendsByTarget: nextLateConfirmed,
						unreadDividerMessageIdByTarget: nextDividers,
						contextUsageByBot: nextContext,
						promptSuggestionsByBot: nextSuggestions,
						asideByBot: nextAside,
						threadsByBot: nextThreadsByBot,
						activeThreadIdByBot: nextActiveThreads,
						threadMessages: nextThreadMsgs,
						threadMessagesLoaded: nextThreadLoaded,
						streamingByThread: nextThreadStreaming,
						toolSteps: nextToolSteps,
						runs: state.runs.filter(r => r.botId !== event.botId),
						delegations: state.delegations.filter(
							d => d.fromBotId !== event.botId && (d.toBotId !== event.botId || isDelegationSettled(d.state)),
						),
						crossCallLinks: (() => {
							const activeKey = resolveActiveHostKey(state);
							return state.crossCallLinks.filter(link => {
								const remove =
									(link.fromHostKey === activeKey && link.fromBotId === event.botId) ||
									(link.toHostKey === activeKey && link.toBotId === event.botId);
								if (remove) clearCrossCallTimers(link.id);
								return !remove;
							});
						})(),
						groups: state.groups.map(g => {
							if (!g.memberIds.includes(event.botId)) return g;
							const memberIds = g.memberIds.filter(id => id !== event.botId);
							return {
								...g,
								memberIds,
								adminBotId: g.adminBotId === event.botId ? (memberIds[0] ?? null) : g.adminBotId,
								ownerBotId: g.ownerBotId === event.botId ? (memberIds[0] ?? null) : g.ownerBotId,
							};
						}),
						routines: state.routines.filter(r => r.botId !== event.botId),
						routineProposals: state.routineProposals.filter(p => p.botId !== event.botId),
						approvals: state.approvals.filter(a => a.botId !== event.botId),
						briefings: state.briefings.filter(b => b.botId !== event.botId),
						openLoops: state.openLoops.filter(l => l.botId !== event.botId),
						deferredApprovals: state.deferredApprovals.filter(d => d.botId !== event.botId),
						humanRequests: state.humanRequests.filter(r => r.botId !== event.botId),
						agentWaits: state.agentWaits.filter(w => w.botId !== event.botId),
						autonomySnapshot: state.autonomySnapshot?.activeWaits
							? {
									...state.autonomySnapshot,
									activeWaits: state.autonomySnapshot.activeWaits.filter(w => w.botId !== event.botId),
								}
							: state.autonomySnapshot,
						activeBotId: nextActiveBotId,
						activeTarget: nextActiveTarget,
					};
				});
				briefingsReqSeq += 1;
				deferredApprovalsReqSeq += 1;
				humanRequestsReqSeq += 1;
				if (fallbackBotId && (prevTarget?.kind !== "bot" || prevTarget.id !== fallbackBotId)) {
					void get().loadMessages(fallbackBotId);
					void get()
						.refreshComputer(fallbackBotId)
						.catch(() => undefined);
				}
				break;
			}
			case "computer.updated": {
				const prevControl = get().computers[event.computer.botId]?.controlState;
				set(state => ({
					computers: { ...state.computers, [event.computer.botId]: event.computer },
				}));
				if (event.computer.controlState === "waiting_human" && prevControl !== "waiting_human") {
					const key = `bot:${event.computer.botId}`;
					if (!isTargetActivelyViewed(get().activeTarget, key)) {
						const botName = get().bots.find(b => b.id === event.computer.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							variant: "warning",
							title: `${botName} · ${translate("bots.takeoverConfirmTitle")}`,
							body: event.computer.helpReason || translate("bots.approvalNeeded"),
							activelyViewing: false,
							target: { kind: "bot", id: event.computer.botId },
							dedupeKey: `bot-help:${event.computer.botId}:${event.computer.helpReason ?? ""}`,
						});
					}
				}
				break;
			}
			case "message.created": {
				if (event.message.threadId) {
					const tid = event.message.threadId;
					const key = `bot:${event.message.botId}`;
					set(state => {
						const current = state.threadMessages[tid] ?? [];
						const alreadyExists = current.some(msg => msg.id === event.message.id);
						let nextList: BotMessage[];
						let removedOptimisticId: string | null = null;
						if (alreadyExists) {
							nextList = current.map(msg => (msg.id === event.message.id ? event.message : msg));
						} else {
							const optimisticIdx =
								event.message.role === "user"
									? (() => {
											if (event.message.clientMessageId) {
												const exactIdx = current.findIndex(
													msg =>
														msg.id.startsWith("optimistic:") &&
														msg.clientMessageId === event.message.clientMessageId,
												);
												if (exactIdx !== -1) return exactIdx;
											}
											return current.findIndex(
												msg =>
													msg.id.startsWith("optimistic:") &&
													msg.role === "user" &&
													msg.content === event.message.content &&
													(msg.attachments?.length ?? 0) === (event.message.attachments?.length ?? 0),
											);
										})()
									: -1;
							if (optimisticIdx !== -1) {
								const replaced = current[optimisticIdx];
								removedOptimisticId = replaced?.id ?? null;
								revokeBlobUrls(replaced?.attachments);
								nextList = [...current];
								nextList[optimisticIdx] = event.message;
							} else {
								nextList = [...current, event.message];
							}
						}
						let nextOptimisticQueued = state.optimisticQueuedIds;
						if (removedOptimisticId && removedOptimisticId in state.optimisticQueuedIds) {
							nextOptimisticQueued = { ...state.optimisticQueuedIds };
							delete nextOptimisticQueued[removedOptimisticId];
						}
						const msgRun = event.message.runId ? state.runs.find(r => r.id === event.message.runId) : undefined;
						const isSilentMsg = Boolean(msgRun && isSilentBackgroundBotRun(msgRun, state.routines));
						const otherThreadRunning = state.runs.some(
							r =>
								r.botId === event.message.botId &&
								!r.groupId &&
								r.threadId === tid &&
								r.id !== event.message.runId &&
								r.state === "running" &&
								!isSilentBackgroundBotRun(r, state.routines),
						);
						const nextThreadStreaming = { ...state.streamingByThread };
						if (event.message.role === "assistant" && !isSilentMsg && !otherThreadRunning) {
							delete nextThreadStreaming[tid];
							pendingThreadDeltas.delete(tid);
						}
						const reconciled =
							event.message.role === "user" && event.message.clientMessageId
								? reconcileUncertainSendsByIds(state, key, [event.message.clientMessageId])
								: { matched: false };
						return {
							threadMessages: { ...state.threadMessages, [tid]: nextList },
							...(nextOptimisticQueued !== state.optimisticQueuedIds
								? { optimisticQueuedIds: nextOptimisticQueued }
								: {}),
							streamingByThread: nextThreadStreaming,
							...(reconciled.uncertainSendsByTarget
								? { uncertainSendsByTarget: reconciled.uncertainSendsByTarget }
								: {}),
							...(reconciled.lateConfirmedSendsByTarget
								? { lateConfirmedSendsByTarget: reconciled.lateConfirmedSendsByTarget }
								: {}),
						};
					});
					break;
				}
				let shouldNotify = false;
				let shouldPersistRead = false;
				const preview = summarizeBotMessagePreview(event.message);
				const hiddenStub = isHiddenBotStubMessage(event.message);
				set(state => {
					const current = state.messages[event.message.botId] ?? [];
					const alreadyExists = current.some(msg => msg.id === event.message.id);
					let nextList: BotMessage[];
					let removedOptimisticId: string | null = null;
					if (alreadyExists) {
						nextList = current.map(msg => (msg.id === event.message.id ? event.message : msg));
					} else {
						const optimisticIdx =
							event.message.role === "user"
								? (() => {
										if (event.message.clientMessageId) {
											const exactIdx = current.findIndex(
												msg =>
													msg.id.startsWith("optimistic:") &&
													msg.clientMessageId === event.message.clientMessageId,
											);
											if (exactIdx !== -1) return exactIdx;
										}
										return current.findIndex(
											msg =>
												msg.id.startsWith("optimistic:") &&
												msg.role === "user" &&
												msg.content === event.message.content &&
												(msg.attachments?.length ?? 0) === (event.message.attachments?.length ?? 0),
										);
									})()
								: -1;
						if (optimisticIdx !== -1) {
							const replaced = current[optimisticIdx];
							removedOptimisticId = replaced?.id ?? null;
							revokeBlobUrls(replaced?.attachments);
							nextList = [...current];
							nextList[optimisticIdx] = event.message;
						} else {
							nextList = [...current, event.message];
						}
					}
					let nextOptimisticQueued = state.optimisticQueuedIds;
					if (removedOptimisticId && removedOptimisticId in state.optimisticQueuedIds) {
						nextOptimisticQueued = { ...state.optimisticQueuedIds };
						delete nextOptimisticQueued[removedOptimisticId];
					}
					const msgRun = event.message.runId ? state.runs.find(r => r.id === event.message.runId) : undefined;
					const isSilentMsg = Boolean(msgRun && isSilentBackgroundBotRun(msgRun, state.routines));
					const targetBot = state.bots.find(b => b.id === event.message.botId);
					const hasRichPayload = Boolean(
						event.message.viewCard || (event.message.attachments && event.message.attachments.length > 0),
					);
					const isUnreadEligible =
						event.message.role === "assistant" &&
						(typeof event.suppressUnread === "boolean"
							? !event.suppressUnread
							: !hiddenStub &&
								(hasRichPayload || !isSilentNoopMessageContent(event.message.content)) &&
								!(msgRun && isSilentUnreadBotRun(msgRun, state.routines)) &&
								!isInternalHandoffUnreadSuppressed(event.message, Boolean(targetBot?.isMain)) &&
								event.message.runId !== null);
					const otherForegroundDmRunning = state.runs.some(
						r =>
							r.botId === event.message.botId &&
							!r.groupId &&
							!r.threadId &&
							r.id !== event.message.runId &&
							r.state === "running" &&
							!isSilentBackgroundBotRun(r, state.routines),
					);
					const nextStreaming = { ...state.streaming };
					if (event.message.role === "assistant" && !isSilentMsg && !otherForegroundDmRunning) {
						delete nextStreaming[event.message.botId];
						pendingDmDeltas.delete(event.message.botId);
					}
					const key = `bot:${event.message.botId}`;
					const activelyViewed = isTargetActivelyViewed(state.activeTarget, key);
					const nextUnread = { ...state.unreadCounts };
					const nextFailedAttention = { ...state.failedAttention };
					const nextSummaries = { ...state.targetSummaries };
					if (!hiddenStub) {
						const prevSummary = state.targetSummaries[key];
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.message.createdAt),
							lastPreview: preview ?? prevSummary?.lastPreview ?? null,
							unreadCount: prevSummary?.unreadCount ?? 0,
							lastReadAt: activelyViewed ? event.message.createdAt : (prevSummary?.lastReadAt ?? null),
						};
					}
					if (isUnreadEligible && !alreadyExists) {
						delete nextFailedAttention[key];
						if (!activelyViewed) {
							nextUnread[key] = (nextUnread[key] ?? 0) + 1;
							shouldNotify = true;
						}
					}
					if (isUnreadEligible && activelyViewed) {
						shouldPersistRead = true;
					}
					const reconciled =
						event.message.role === "user" && event.message.clientMessageId
							? reconcileUncertainSendsByIds(state, key, [event.message.clientMessageId])
							: { matched: false };
					return {
						messages: { ...state.messages, [event.message.botId]: nextList },
						optimisticQueuedIds: nextOptimisticQueued,
						streaming: nextStreaming,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
						...(reconciled.uncertainSendsByTarget
							? { uncertainSendsByTarget: reconciled.uncertainSendsByTarget }
							: {}),
						...(reconciled.lateConfirmedSendsByTarget
							? { lateConfirmedSendsByTarget: reconciled.lateConfirmedSendsByTarget }
							: {}),
					};
				});
				if (event.message.role === "assistant") {
					const stAfter = get();
					const msgRunAfter = event.message.runId
						? stAfter.runs.find(r => r.id === event.message.runId)
						: undefined;
					const isSilentMsgAfter = Boolean(msgRunAfter && isSilentBackgroundBotRun(msgRunAfter, stAfter.routines));
					const otherFgRunningAfter = stAfter.runs.some(
						r =>
							r.botId === event.message.botId &&
							!r.groupId &&
							r.id !== event.message.runId &&
							r.state === "running" &&
							!isSilentBackgroundBotRun(r, stAfter.routines),
					);
					if (!isSilentMsgAfter && !otherFgRunningAfter) {
						scheduleClearWorkingPhrase(event.message.botId, set);
					}
					if (shouldNotify && preview) {
						const botName = stAfter.bots.find(b => b.id === event.message.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							title: botName,
							body: preview,
							activelyViewing: false,
							target: { kind: "bot", id: event.message.botId },
							dedupeKey: `bot-msg:${event.message.id}`,
						});
					} else if (shouldPersistRead) {
						persistMarkRead(`bot:${event.message.botId}`, event.message.createdAt);
					}
				}
				break;
			}
			case "message.updated": {
				if (event.message.threadId) {
					const tid = event.message.threadId;
					set(state => {
						const current = state.threadMessages[tid];
						if (!current) return {};
						return {
							threadMessages: {
								...state.threadMessages,
								[tid]: current.map(msg => (msg.id === event.message.id ? event.message : msg)),
							},
						};
					});
					break;
				}
				set(state => {
					const current = state.messages[event.message.botId];
					if (!current) return {};
					return {
						messages: {
							...state.messages,
							[event.message.botId]: current.map(msg => (msg.id === event.message.id ? event.message : msg)),
						},
					};
				});
				break;
			}
			case "message.deleted": {
				const removeDeletedMessages = (current: BotMessage[] | undefined): BotMessage[] | null => {
					if (!current || current.length === 0) return null;
					const matchesId = Boolean(event.messageId) && current.some(msg => msg.id === event.messageId);
					const removed: BotMessage[] = [];
					const nextList = current.filter(msg => {
						const shouldRemove = matchesId
							? msg.id === event.messageId
							: Boolean(event.runId) && msg.role === "user" && msg.runId === event.runId;
						if (shouldRemove) removed.push(msg);
						return !shouldRemove;
					});
					if (removed.length === 0) return null;
					for (const msg of removed) revokeBlobUrls(msg.attachments);
					return nextList;
				};
				if (event.threadId) {
					const tid = event.threadId;
					set(state => {
						const nextList = removeDeletedMessages(state.threadMessages[tid]);
						if (!nextList) return {};
						return {
							threadMessages: {
								...state.threadMessages,
								[tid]: nextList,
							},
						};
					});
					break;
				}
				set(state => {
					const nextList = removeDeletedMessages(state.messages[event.botId]);
					if (!nextList) return {};
					return {
						messages: {
							...state.messages,
							[event.botId]: nextList,
						},
					};
				});
				break;
			}
			case "message.delta": {
				if (event.threadId) {
					const tid = event.threadId;
					if (event.replace) {
						pendingThreadDeltas.set(tid, { delta: event.delta, replace: true });
					} else {
						const prev = pendingThreadDeltas.get(tid);
						pendingThreadDeltas.set(tid, {
							delta: `${prev?.delta ?? ""}${event.delta}`,
							replace: prev?.replace ?? false,
						});
					}
					scheduleDeltaFlush();
					break;
				}
				const st = get();
				const deltaRun = event.runId ? st.runs.find(r => r.id === event.runId) : undefined;
				if (deltaRun && isSilentBackgroundBotRun(deltaRun, st.routines)) {
					break;
				}
				if (!deltaRun) {
					const runningForBot = st.runs.filter(
						r => r.botId === event.botId && !r.groupId && !r.threadId && r.state === "running",
					);
					if (runningForBot.length > 0 && runningForBot.every(r => isSilentBackgroundBotRun(r, st.routines))) {
						break;
					}
				}
				if (event.replace) {
					pendingDmDeltas.set(event.botId, { delta: event.delta, replace: true });
				} else {
					const prev = pendingDmDeltas.get(event.botId);
					pendingDmDeltas.set(event.botId, {
						delta: `${prev?.delta ?? ""}${event.delta}`,
						replace: prev?.replace ?? false,
					});
				}
				scheduleDeltaFlush();
				break;
			}
			case "tool.started": {
				const stStep = get();
				const stepRun = stStep.runs.find(r => r.id === event.runId);
				const resolvedThreadId = event.threadId ?? stepRun?.threadId ?? null;
				const step: BotToolStep = {
					id: event.toolId ?? `${event.runId}:${event.toolName}:${Date.now()}`,
					botId: event.botId,
					groupId: event.groupId ?? null,
					threadId: resolvedThreadId,
					runId: event.runId,
					toolName: event.toolName,
					args: event.args,
					state: "running",
					outputPreview: null,
					startedAt: Date.now(),
					endedAt: null,
				};
				const isShadowAdvisor = event.toolName === SHADOW_ADVISOR_TOOL_NAME;
				const runningForStepTarget = !stepRun
					? stStep.runs.filter(
							r =>
								r.botId === event.botId &&
								(event.groupId
									? r.groupId === event.groupId
									: !r.groupId && (resolvedThreadId ? r.threadId === resolvedThreadId : !r.threadId)) &&
								r.state === "running",
						)
					: [];
				const isBackgroundStep = stepRun
					? isSilentBackgroundBotRun(stepRun, stStep.routines)
					: runningForStepTarget.length > 0 &&
						runningForStepTarget.every(r => isSilentBackgroundBotRun(r, stStep.routines));
				let phrase: string;
				if (isShadowAdvisor) {
					const advSummary = event.args && typeof event.args.summary === "string" ? event.args.summary.trim() : "";
					phrase = advSummary
						? translate("bots.advisor.headline", { summary: advSummary })
						: translate("bots.advisor.headlineSimple");
					// Clear any buffered Pass 1 draft delta so Pass 2 starts with a clean live indicator.
					if (!isBackgroundStep) {
						if (event.groupId) {
							const grp = pendingGroupDeltas.get(event.groupId);
							grp?.delete(event.botId);
							if (grp && grp.size === 0) pendingGroupDeltas.delete(event.groupId);
						} else if (resolvedThreadId) {
							pendingThreadDeltas.delete(resolvedThreadId);
						} else {
							pendingDmDeltas.delete(event.botId);
						}
					}
				} else {
					const argHint = summarizeToolArgs(event.args);
					phrase = argHint
						? `${event.toolName}: ${argHint}`
						: translate("bots.runningTool", { tool: event.toolName });
				}
				if (!isBackgroundStep) {
					clearWorkingPhraseHoldTimer(event.botId);
				}
				set(state => {
					const existing = state.toolSteps[event.runId] ?? [];
					const dupIdx = existing.findIndex(s => s.id === step.id);
					const nextStepsRaw =
						dupIdx >= 0
							? existing.map((item, idx) => (idx === dupIdx ? { ...item, ...step } : item))
							: [...existing, step];
					const nextSteps =
						nextStepsRaw.length > MAX_TOOL_STEPS_PER_RUN
							? nextStepsRaw.slice(-MAX_TOOL_STEPS_PER_RUN)
							: nextStepsRaw;
					let nextStreaming = state.streaming;
					let nextStreamingByThread = state.streamingByThread;
					let nextGroupStreaming = state.groupStreaming;
					if (isShadowAdvisor && !isBackgroundStep) {
						if (event.groupId) {
							const groupMap = state.groupStreaming[event.groupId];
							if (groupMap && event.botId in groupMap) {
								const copy = { ...groupMap };
								delete copy[event.botId];
								nextGroupStreaming = { ...state.groupStreaming, [event.groupId]: copy };
							}
						} else if (resolvedThreadId) {
							if (resolvedThreadId in state.streamingByThread) {
								nextStreamingByThread = { ...state.streamingByThread };
								delete nextStreamingByThread[resolvedThreadId];
							}
						} else if (event.botId in state.streaming) {
							nextStreaming = { ...state.streaming };
							delete nextStreaming[event.botId];
						}
					} else if (!isBackgroundStep) {
						if (resolvedThreadId) {
							const liveThreadText = state.streamingByThread[resolvedThreadId];
							if (liveThreadText && /^[\s.。,，:：;；\-–—•·…!?！？]+$/.test(liveThreadText)) {
								nextStreamingByThread = { ...state.streamingByThread };
								delete nextStreamingByThread[resolvedThreadId];
							}
						} else if (!event.groupId) {
							const liveText = state.streaming[event.botId];
							if (liveText && /^[\s.。,，:：;；\-–—•·…!?！？]+$/.test(liveText)) {
								nextStreaming = { ...state.streaming };
								delete nextStreaming[event.botId];
							}
						}
					}
					const nextWorkingPhrases =
						isBackgroundStep || state.workingPhrases[event.botId] === phrase
							? state.workingPhrases
							: { ...state.workingPhrases, [event.botId]: phrase };
					return {
						toolSteps: capToolStepsMap({ ...state.toolSteps, [event.runId]: nextSteps }, state.runs, event.runId),
						streaming: nextStreaming,
						...(nextStreamingByThread !== state.streamingByThread
							? { streamingByThread: nextStreamingByThread }
							: {}),
						...(nextGroupStreaming !== state.groupStreaming ? { groupStreaming: nextGroupStreaming } : {}),
						workingPhrases: nextWorkingPhrases,
					};
				});
				if (event.toolName === "local_bot_invoke" && !isBackgroundStep) {
					const fromHostKey = resolveActiveHostKey(get());
					const callId = `toolcall:${step.id}`;
					const toBotName =
						(typeof event.args.bot_name === "string" && event.args.bot_name.trim()) ||
						(typeof event.args.botName === "string" && event.args.botName.trim()) ||
						(typeof event.args.bot === "string" && event.args.bot.trim()) ||
						(typeof event.args.target === "string" && event.args.target.trim()) ||
						"Chief";
					const label =
						typeof event.args.task === "string" && event.args.task.trim()
							? event.args.task.trim().slice(0, 80)
							: null;
					const callerBot = get().bots.find(b => b.id === event.botId);
					const normTo = normalizePulseBotName(toBotName);
					let inserted = false;
					set(state => {
						const hasExactCompanionLink = state.crossCallLinks.some(link => {
							if (
								link.state !== "active" ||
								link.id.startsWith("toolcall:") ||
								link.fromHostKey !== fromHostKey ||
								link.fromBotId !== event.botId ||
								link.toHostKey !== "local"
							) {
								return false;
							}
							const linkNorm = normalizePulseBotName(link.toBotName);
							if (linkNorm === normTo) return true;
							if (normTo === "chief" || normTo === "main") {
								const localBots =
									resolveActiveHostKey(state) === "local"
										? state.bots
										: (state.hostRostersByKey.local?.bots ?? []);
								const targetIsMain = Boolean(
									link.toBotId && localBots.some(b => b.id === link.toBotId && b.isMain),
								);
								if (targetIsMain) return true;
							}
							return false;
						});
						if (hasExactCompanionLink) return {};
						inserted = true;
						const nextLink: BotCrossCallLink = {
							id: callId,
							fromHostKey,
							fromBotId: event.botId,
							fromBotName: callerBot?.name ?? null,
							toHostKey: "local",
							toBotId: null,
							toBotName,
							groupId: event.groupId ?? null,
							label,
							crossMachine: fromHostKey !== "local",
							state: "active",
							startedAt: Date.now(),
						};
						return {
							crossCallLinks: [...state.crossCallLinks.filter(l => l.id !== callId), nextLink],
						};
					});
					if (inserted) {
						clearCrossCallTimers(callId);
						const safetyTimer = setTimeout(() => {
							clearCrossCallTimers(callId);
							set(state => ({
								crossCallLinks: state.crossCallLinks.filter(l => l.id !== callId),
							}));
						}, CROSS_CALL_MAX_ACTIVE_MS);
						crossCallSafetyTimers.set(callId, safetyTimer);
					}
				}
				break;
			}
			case "tool.ended": {
				let matchedStepId = event.toolId;
				set(state => {
					const stepRun = state.runs.find(r => r.id === event.runId);
					const resolvedThreadId = event.threadId ?? stepRun?.threadId ?? null;
					const existing = state.toolSteps[event.runId] ?? [];
					let matchIdx = event.toolId ? existing.findIndex(s => s.id === event.toolId) : -1;
					if (matchIdx === -1) {
						matchIdx = existing.findIndex(s => s.state === "running" && s.toolName === event.toolName);
					}
					if (matchIdx !== -1 && existing[matchIdx]?.id) {
						matchedStepId = existing[matchIdx].id;
					}
					const nextState: BotToolStep["state"] = event.ok ? "succeeded" : "failed";
					const now = Date.now();
					let updated: BotToolStep[];
					if (matchIdx !== -1) {
						updated = [...existing];
						updated[matchIdx] = {
							...updated[matchIdx],
							groupId: updated[matchIdx].groupId ?? event.groupId ?? null,
							threadId: updated[matchIdx].threadId ?? resolvedThreadId,
							state: nextState,
							outputPreview: event.outputPreview,
							endedAt: now,
						};
					} else {
						updated = [
							...existing,
							{
								id: event.toolId,
								botId: event.botId,
								groupId: event.groupId ?? null,
								threadId: resolvedThreadId,
								runId: event.runId,
								toolName: event.toolName,
								args: {},
								state: nextState,
								outputPreview: event.outputPreview,
								startedAt: now,
								endedAt: now,
							},
						];
					}
					const cappedSteps =
						updated.length > MAX_TOOL_STEPS_PER_RUN ? updated.slice(-MAX_TOOL_STEPS_PER_RUN) : updated;
					return {
						toolSteps: capToolStepsMap(
							{ ...state.toolSteps, [event.runId]: cappedSteps },
							state.runs,
							event.runId,
						),
					};
				});
				if (event.toolName === "local_bot_invoke") {
					const callId = `toolcall:${matchedStepId}`;
					const hadLink = matchedStepId ? get().crossCallLinks.some(l => l.id === callId) : false;
					if (hadLink) {
						const endedAt = Date.now();
						set(state => ({
							crossCallLinks: state.crossCallLinks.map(l =>
								l.id === callId ? { ...l, state: "fading", endedAt } : l,
							),
						}));
						clearCrossCallTimers(callId);
						const timer = setTimeout(() => {
							clearCrossCallTimers(callId);
							set(state => ({
								crossCallLinks: state.crossCallLinks.filter(l => l.id !== callId),
							}));
						}, CROSS_CALL_FADE_MS);
						crossCallFadeTimers.set(callId, timer);
					}
				}
				break;
			}
			case "run.updated": {
				const prevRun = get().runs.find(r => r.id === event.run.id);
				if (prevRun && botRunStateRank(event.run.state) < botRunStateRank(prevRun.state)) {
					break;
				}
				const prevRetryAttempt = prevRun?.retryAttempt ?? 0;
				const prevWasTerminal =
					prevRun?.state === "succeeded" ||
					prevRun?.state === "failed" ||
					prevRun?.state === "cancelled" ||
					prevRun?.state === "skipped_overlap";
				const isTerminal =
					event.run.state === "succeeded" ||
					event.run.state === "failed" ||
					event.run.state === "cancelled" ||
					event.run.state === "skipped_overlap";
				const runTargetKey = event.run.groupId ? `group:${event.run.groupId}` : `bot:${event.run.botId}`;
				const runTarget: BotTarget = event.run.groupId
					? { kind: "group", id: event.run.groupId }
					: { kind: "bot", id: event.run.botId };
				let shouldNotifyFailure = false;
				const normalizedRun: BotRun = isTerminal ? { ...event.run, waitingOnResource: null } : event.run;
				set(state => {
					const nextRuns = upsertRun(state.runs, normalizedRun);
					const isSilentBgRun = isSilentBackgroundBotRun(event.run, state.routines);
					const runThreadId = event.run.threadId ?? null;
					const hasActiveMainDmRunForBot = nextRuns.some(
						r =>
							r.botId === event.run.botId &&
							!r.groupId &&
							!r.threadId &&
							r.state === "running" &&
							!isSilentBackgroundBotRun(r, state.routines),
					);
					const hasActiveNonThreadRunForBot = nextRuns.some(
						r =>
							r.botId === event.run.botId &&
							!r.threadId &&
							r.state === "running" &&
							!isSilentBackgroundBotRun(r, state.routines),
					);
					const hasActiveRunForThread = runThreadId
						? nextRuns.some(
								r =>
									r.botId === event.run.botId &&
									!r.groupId &&
									r.threadId === runThreadId &&
									r.state === "running" &&
									!isSilentBackgroundBotRun(r, state.routines),
							)
						: false;
					let nextStreaming = state.streaming;
					let nextStreamingByThread = state.streamingByThread;
					let nextGroupStreaming = state.groupStreaming;
					let nextToolSteps = state.toolSteps;
					let nextFailedAttention = state.failedAttention;
					let nextDailyCost = state.dailyCostByBot;
					if (isTerminal) {
						const runSteps = state.toolSteps[event.run.id];
						if (runSteps?.some(step => step.state === "running")) {
							const settledState: BotToolStep["state"] =
								event.run.state === "succeeded" ? "succeeded" : "failed";
							const endedAt = event.run.endedAt ?? Date.now();
							nextToolSteps = {
								...state.toolSteps,
								[event.run.id]: runSteps.map(step =>
									step.state === "running" ? { ...step, state: settledState, endedAt } : step,
								),
							};
						}
						if (!prevWasTerminal && typeof event.run.costUsd === "number" && event.run.costUsd > 0) {
							nextDailyCost = {
								...state.dailyCostByBot,
								[event.run.botId]: (state.dailyCostByBot[event.run.botId] ?? 0) + event.run.costUsd,
							};
						}
					}
					// Prune orphaned toolSteps whose run was evicted from the 150-run window (#29).
					if (Object.keys(nextToolSteps).length > nextRuns.length) {
						const validRunIds = new Set(nextRuns.map(r => r.id));
						const pruned: Record<string, BotToolStep[]> = {};
						let removedAny = false;
						for (const [runId, steps] of Object.entries(nextToolSteps)) {
							if (validRunIds.has(runId)) pruned[runId] = steps;
							else removedAny = true;
						}
						if (removedAny) nextToolSteps = pruned;
					}
					const isSilentFailureRun = isSilentBackgroundFailureRun(event.run, state.routines);
					if (
						((event.run.state === "succeeded" && !isSilentFailureRun) ||
							((event.run.state === "running" || event.run.state === "queued") && !isSilentBgRun)) &&
						runTargetKey in state.failedAttention
					) {
						nextFailedAttention = { ...state.failedAttention };
						delete nextFailedAttention[runTargetKey];
					} else if (event.run.state === "failed" && prevRun?.state !== "failed" && !isSilentFailureRun) {
						if (!isTargetActivelyViewed(state.activeTarget, runTargetKey)) {
							nextFailedAttention = { ...state.failedAttention, [runTargetKey]: event.run.id };
							shouldNotifyFailure = true;
						}
					}
					const isRetrying =
						!isSilentBgRun &&
						event.run.state === "running" &&
						typeof event.run.retryAttempt === "number" &&
						event.run.retryAttempt > 0;
					if (runThreadId) {
						if ((isTerminal && !isSilentBgRun && !hasActiveRunForThread) || isRetrying) {
							pendingThreadDeltas.delete(runThreadId);
							if (runThreadId in state.streamingByThread) {
								nextStreamingByThread = { ...state.streamingByThread };
								delete nextStreamingByThread[runThreadId];
							}
						}
					} else {
						if (
							(isTerminal && !isSilentBgRun && !event.run.groupId && !hasActiveMainDmRunForBot) ||
							(isRetrying && !event.run.groupId)
						) {
							pendingDmDeltas.delete(event.run.botId);
							if (event.run.botId in state.streaming) {
								nextStreaming = { ...state.streaming };
								delete nextStreaming[event.run.botId];
							}
						}
						if ((isTerminal && !isSilentBgRun && !hasActiveNonThreadRunForBot) || isRetrying) {
							let groupChanged = false;
							const updatedGroupStreaming: Record<string, Record<string, string>> = {};
							for (const [groupId, bucket] of Object.entries(state.groupStreaming)) {
								if (
									event.run.botId in bucket &&
									(!isRetrying || !event.run.groupId || event.run.groupId === groupId)
								) {
									groupChanged = true;
									const copy = { ...bucket };
									delete copy[event.run.botId];
									updatedGroupStreaming[groupId] = copy;
									const pendingGrp = pendingGroupDeltas.get(groupId);
									pendingGrp?.delete(event.run.botId);
									if (pendingGrp && pendingGrp.size === 0) pendingGroupDeltas.delete(groupId);
								} else {
									updatedGroupStreaming[groupId] = bucket;
								}
							}
							for (const [groupId, pendingGrp] of [...pendingGroupDeltas.entries()]) {
								if (!isRetrying || !event.run.groupId || event.run.groupId === groupId) {
									pendingGrp.delete(event.run.botId);
									if (pendingGrp.size === 0) pendingGroupDeltas.delete(groupId);
								}
							}
							if (groupChanged) nextGroupStreaming = updatedGroupStreaming;
						}
					}
					let nextWorkingPhrases = state.workingPhrases;
					if (event.run.state === "running" && !isSilentBgRun) {
						let phrase: string | null = null;
						if (typeof event.run.retryAttempt === "number" && event.run.retryAttempt > 0) {
							phrase = translate("bots.retrying", {
								attempt: event.run.retryAttempt,
								max: event.run.retryMaxAttempts ?? 3,
							});
						} else if (prevRetryAttempt > 0 || !state.workingPhrases[event.run.botId]) {
							phrase = translate("bots.thinking");
						}
						if (phrase !== null) {
							clearWorkingPhraseHoldTimer(event.run.botId);
							if (state.workingPhrases[event.run.botId] !== phrase) {
								nextWorkingPhrases = { ...state.workingPhrases, [event.run.botId]: phrase };
							}
						}
					}
					return {
						runs: nextRuns,
						streaming: nextStreaming,
						...(nextStreamingByThread !== state.streamingByThread
							? { streamingByThread: nextStreamingByThread }
							: {}),
						groupStreaming: nextGroupStreaming,
						toolSteps: nextToolSteps,
						failedAttention: nextFailedAttention,
						dailyCostByBot: nextDailyCost,
						workingPhrases: nextWorkingPhrases,
					};
				});
				if (isTerminal) {
					const currentState = get();
					if (!prevWasTerminal && typeof event.run.costUsd === "number" && event.run.costUsd > 0) {
						evaluateBotRunCostAlert({
							runId: event.run.id,
							botId: event.run.botId,
							botName: currentState.bots.find(b => b.id === event.run.botId)?.name ?? null,
							costUsd: event.run.costUsd,
							now: event.run.endedAt ?? Date.now(),
						});
					}
					const activeHost = resolveActiveHostKey(currentState);
					const botStillHasRunning = currentState.runs.some(
						r => r.botId === event.run.botId && r.state === "running",
					);
					const lingeringLinks = botStillHasRunning
						? []
						: currentState.crossCallLinks.filter(
								l =>
									l.state === "active" &&
									(!l.groupId || l.id.startsWith("toolcall:")) &&
									l.fromHostKey === activeHost &&
									l.fromBotId === event.run.botId,
							);
					if (lingeringLinks.length > 0) {
						const endedAt = event.run.endedAt ?? Date.now();
						const lingeringIds = new Set(lingeringLinks.map(l => l.id));
						set(state => ({
							crossCallLinks: state.crossCallLinks.map(l =>
								lingeringIds.has(l.id) ? { ...l, state: "fading", endedAt } : l,
							),
						}));
						for (const link of lingeringLinks) {
							clearCrossCallTimers(link.id);
							const timer = setTimeout(() => {
								clearCrossCallTimers(link.id);
								set(state => ({
									crossCallLinks: state.crossCallLinks.filter(l => l.id !== link.id),
								}));
							}, CROSS_CALL_FADE_MS);
							crossCallFadeTimers.set(link.id, timer);
						}
					}
					if (!isSilentBackgroundBotRun(event.run, currentState.routines)) {
						scheduleClearWorkingPhrase(event.run.botId, set);
					}
					if (shouldNotifyFailure) {
						const botName = get().bots.find(b => b.id === event.run.botId)?.name ?? "Bot";
						const groupName = event.run.groupId
							? get().groups.find(g => g.id === event.run.groupId)?.name
							: undefined;
						notifyIncomingBotActivity({
							variant: "error",
							title: groupName ? `${groupName} · ${botName}` : botName,
							body: event.run.error || translate("bots.delegation.failed"),
							activelyViewing: false,
							target: runTarget,
							dedupeKey: `bot-run-failed:${event.run.id}`,
						});
					}
				}
				break;
			}
			case "routine.updated": {
				set(state => ({ routines: upsertById(state.routines, event.routine) }));
				break;
			}
			case "routine.deleted": {
				set(state => ({ routines: state.routines.filter(r => r.id !== event.routineId) }));
				break;
			}
			case "routineProposal.updated": {
				const prev = get().routineProposals.find(p => p.id === event.proposal.id);
				set(state => ({ routineProposals: upsertRoutineProposal(state.routineProposals, event.proposal) }));
				if (event.proposal.state === "pending" && prev?.state !== "pending") {
					const key = `bot:${event.proposal.botId}`;
					if (!isTargetActivelyViewed(get().activeTarget, key)) {
						const botName = get().bots.find(b => b.id === event.proposal.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							variant: "info",
							title: `${botName} · ${translate("bots.routines")}`,
							body: event.proposal.name || event.proposal.prompt || event.proposal.action,
							activelyViewing: false,
							target: { kind: "bot", id: event.proposal.botId },
							dedupeKey: `bot-proposal:${event.proposal.id}`,
						});
					}
				}
				break;
			}
			case "approval.requested": {
				set(state => ({ approvals: upsertApproval(state.approvals, event.approval) }));
				if (event.approval.state === "pending") {
					const key = event.approval.groupId ? `group:${event.approval.groupId}` : `bot:${event.approval.botId}`;
					const target: BotTarget = event.approval.groupId
						? { kind: "group", id: event.approval.groupId }
						: { kind: "bot", id: event.approval.botId };
					const activelyViewed = isTargetActivelyViewed(get().activeTarget, key);
					if (!activelyViewed) {
						const botName = get().bots.find(b => b.id === event.approval.botId)?.name ?? "Bot";
						notifyIncomingBotActivity({
							variant: "warning",
							title: `${botName} · ${translate("bots.approvalNeeded")}`,
							body: event.approval.title,
							activelyViewing: false,
							target,
							dedupeKey: `bot-approval:${event.approval.id}`,
						});
					}
				}
				break;
			}
			case "approval.resolved": {
				if (event.deferred) {
					deferredApprovalsReqSeq += 1;
				}
				set(state => ({
					approvals: upsertApproval(state.approvals, event.approval),
					...(event.deferred
						? { deferredApprovals: prependOrUpsertById(state.deferredApprovals, event.deferred) }
						: {}),
				}));
				break;
			}
			case "approval.deferred": {
				deferredApprovalsReqSeq += 1;
				const alreadyKnown = get().deferredApprovals.some(item => item.id === event.deferred.id);
				set(state => ({
					deferredApprovals: prependOrUpsertById(state.deferredApprovals, event.deferred),
				}));
				if (!alreadyKnown && event.deferred.status === "pending") {
					const botName = get().bots.find(b => b.id === event.deferred.botId)?.name ?? "Chief";
					notifyIncomingBotActivity({
						variant: "warning",
						title: `${botName} · ${translate("bots.inbox.title")}`,
						body: event.deferred.title || event.deferred.actionSummary,
						activelyViewing: false,
						target: { kind: "bot", id: event.deferred.botId },
						dedupeKey: `bot-deferred:${event.deferred.id}`,
					});
				}
				break;
			}
			case "approval.deferred.resolved": {
				deferredApprovalsReqSeq += 1;
				set(state => ({
					deferredApprovals: prependOrUpsertById(state.deferredApprovals, event.deferred),
				}));
				break;
			}
			case "human_request.created": {
				humanRequestsReqSeq += 1;
				const alreadyKnown = get().humanRequests.some(item => item.id === event.request.id);
				const key = `bot:${event.request.botId}`;
				const activelyViewed = isTargetActivelyViewed(get().activeTarget, key);
				set(state => {
					const nextHumanRequests = prependOrUpsertById(state.humanRequests, event.request);
					const prevSummary = state.targetSummaries[key];
					const rawPreview = event.request.title?.trim() || event.request.reason?.trim() || "";
					const preview = summarizeBotMessagePreview({ content: rawPreview }) ?? prevSummary?.lastPreview ?? null;
					const nextSummaries =
						event.request.createdAt >= (prevSummary?.lastMessageAt ?? 0)
							? {
									...state.targetSummaries,
									[key]: {
										lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.request.createdAt),
										lastPreview: preview,
										unreadCount: prevSummary?.unreadCount ?? 0,
										lastReadAt: prevSummary?.lastReadAt ?? null,
									},
								}
							: state.targetSummaries;
					return {
						humanRequests: nextHumanRequests,
						targetSummaries: nextSummaries,
					};
				});
				if (!alreadyKnown && event.request.status === "pending" && !activelyViewed) {
					const botName = get().bots.find(b => b.id === event.request.botId)?.name ?? "Bot";
					notifyIncomingBotActivity({
						variant: "warning",
						title: translate("bots.inlineHumanRequest.notifyTitle", { name: botName }),
						body: event.request.title || event.request.reason,
						activelyViewing: false,
						target: { kind: "bot", id: event.request.botId },
						dedupeKey: `bot-human-request:${event.request.id}`,
					});
				}
				break;
			}
			case "human_request.resolved": {
				humanRequestsReqSeq += 1;
				set(state => ({
					humanRequests: prependOrUpsertById(state.humanRequests, event.request),
				}));
				break;
			}
			case "evolution.recorded": {
				// Internal self-evolution ledger telemetry; no UI toast or unread noise.
				break;
			}
			case "briefing.created": {
				briefingsReqSeq += 1;
				const currentState = get();
				const alreadyKnown = currentState.briefings.some(item => item.id === event.briefing.id);
				const key = `bot:${event.briefing.botId}`;
				const mainBotId = currentState.bots.find(b => b.isMain)?.id ?? null;
				const activelyViewed =
					isTargetActivelyViewed(currentState.activeTarget, key) ||
					Boolean(mainBotId && isTargetActivelyViewed(currentState.activeTarget, `bot:${mainBotId}`));
				set(state => {
					const nextBriefings = prependOrUpsertById(state.briefings, event.briefing);
					const nextSummaries = mergeBriefingSummaryIntoTargets(
						state.targetSummaries,
						[event.briefing],
						state.bots,
					);
					return {
						briefings: nextBriefings,
						targetSummaries: nextSummaries,
					};
				});
				if (
					!alreadyKnown &&
					!activelyViewed &&
					(event.briefing.tier === "proactive" || event.briefing.tier === "urgent")
				) {
					const botName = get().bots.find(b => b.id === event.briefing.botId)?.name ?? "Chief";
					notifyIncomingBotActivity({
						variant: event.briefing.tier === "urgent" ? "warning" : "info",
						title: `${botName} · ${event.briefing.title}`,
						body: event.briefing.summary || event.briefing.title,
						activelyViewing: false,
						target: { kind: "bot", id: event.briefing.botId },
						dedupeKey: `bot-briefing:${event.briefing.id}`,
					});
				}
				break;
			}
			case "briefing.updated": {
				briefingsReqSeq += 1;
				set(state => ({
					briefings: prependOrUpsertById(state.briefings, event.briefing),
				}));
				break;
			}
			case "open_loop.updated": {
				set(state => ({
					openLoops: prependOrUpsertById(state.openLoops, event.loop),
				}));
				break;
			}
			case "brain.committed": {
				set(state => ({
					brainCommits: prependBrainCommit(state.brainCommits, event.commit),
				}));
				const canRefreshBrainFiles = isRemoteTransport(get())
					? Boolean(get().connection)
					: typeof getLocalBotsBridge()?.listBrainFiles === "function";
				if (canRefreshBrainFiles) {
					void get()
						.loadBrainFiles()
						.catch(() => undefined);
				}
				break;
			}
			case "companion.nodes": {
				set({ companionNodes: event.nodes });
				break;
			}
			case "companion.status": {
				set({ companionLocalStatus: event.status });
				break;
			}
			case "companion.call": {
				applyCompanionCallEvent(event, resolveActiveHostKey(get()));
				break;
			}
			case "audit.created": {
				set(state => ({
					audit: upsertById(state.audit, event.entry).slice(0, 200),
				}));
				break;
			}
			case "group.created":
			case "group.updated": {
				const archivedKey = `group:${event.group.id}`;
				const isArchived = Boolean(event.group.archived);
				if (isArchived) clearPendingGroupNotifyTimer(event.group.id);
				let shouldPersistArchiveRead = false;
				set(state => {
					const nextGroups = upsertById(state.groups, event.group);
					const basePatch: Partial<BotHostState> = {
						groups: nextGroups,
						...(event.type === "group.created" && !(event.group.id in state.groupMessagesLoaded)
							? {
									groupMessages: {
										...state.groupMessages,
										[event.group.id]: state.groupMessages[event.group.id] ?? [],
									},
									groupMessagesLoaded: { ...state.groupMessagesLoaded, [event.group.id]: true },
									hasMoreGroupMessages: { ...state.hasMoreGroupMessages, [event.group.id]: false },
								}
							: {}),
					};
					if (!isArchived) return basePatch;
					const hadUnread = archivedKey in state.unreadCounts;
					const hadFailed = archivedKey in state.failedAttention;
					const prevSummary = state.targetSummaries[archivedKey];
					if (hadUnread || (prevSummary?.unreadCount ?? 0) > 0) {
						shouldPersistArchiveRead = true;
					}
					const nextUnread = hadUnread ? { ...state.unreadCounts } : state.unreadCounts;
					if (hadUnread) delete nextUnread[archivedKey];
					const nextFailed = hadFailed ? { ...state.failedAttention } : state.failedAttention;
					if (hadFailed) delete nextFailed[archivedKey];
					const nextSummaries =
						prevSummary && prevSummary.unreadCount > 0
							? {
									...state.targetSummaries,
									[archivedKey]: { ...prevSummary, unreadCount: 0, lastReadAt: Date.now() },
								}
							: state.targetSummaries;
					return {
						...basePatch,
						unreadCounts: nextUnread,
						failedAttention: nextFailed,
						targetSummaries: nextSummaries,
					};
				});
				if (isArchived && shouldPersistArchiveRead) {
					persistMarkRead(archivedKey);
				}
				break;
			}
			case "group.deleted": {
				const prevTarget = get().activeTarget;
				pendingUnreadDividerByTarget.delete(`group:${event.groupId}`);
				groupNotifyCooldownByGroup.delete(event.groupId);
				clearPendingGroupNotifyTimer(event.groupId);
				loadGroupMessagesGenByGroup.set(event.groupId, (loadGroupMessagesGenByGroup.get(event.groupId) ?? 0) + 1);
				let fallbackBotId: string | null = null;
				set(state => {
					const groups = state.groups.filter(g => g.id !== event.groupId);
					const groupSessions = state.groupSessions.filter(s => s.groupId !== event.groupId);
					for (const msg of state.groupMessages[event.groupId] ?? []) {
						revokeBlobUrls(msg.attachments);
					}
					const nextGroupMessages = { ...state.groupMessages };
					delete nextGroupMessages[event.groupId];
					const nextGroupStreaming = { ...state.groupStreaming };
					delete nextGroupStreaming[event.groupId];
					pendingGroupDeltas.delete(event.groupId);
					const activeKeyForGroupDel = resolveActiveHostKey(state);
					const nextCrossCallLinks = state.crossCallLinks.filter(link => {
						if (
							(link.fromHostKey === activeKeyForGroupDel || link.toHostKey === activeKeyForGroupDel) &&
							link.groupId === event.groupId
						) {
							clearCrossCallTimers(link.id);
							return false;
						}
						return true;
					});
					const removedRunIds = new Set(state.runs.filter(r => r.groupId === event.groupId).map(r => r.id));
					const nextToolSteps: Record<string, BotToolStep[]> = {};
					for (const [runId, steps] of Object.entries(state.toolSteps)) {
						if (removedRunIds.has(runId)) continue;
						const kept = steps.filter(step => step.groupId !== event.groupId);
						if (kept.length > 0) nextToolSteps[runId] = kept;
					}
					const nextUnread = { ...state.unreadCounts };
					delete nextUnread[`group:${event.groupId}`];
					const nextFailedAttention = { ...state.failedAttention };
					delete nextFailedAttention[`group:${event.groupId}`];
					const nextSummaries = { ...state.targetSummaries };
					delete nextSummaries[`group:${event.groupId}`];
					const nextLoaded = { ...state.groupMessagesLoaded };
					delete nextLoaded[event.groupId];
					const nextHasMore = { ...state.hasMoreGroupMessages };
					delete nextHasMore[event.groupId];
					const nextDrafts = { ...state.draftsByTarget };
					revokeBlobUrls(nextDrafts[`group:${event.groupId}`]?.attachments);
					delete nextDrafts[`group:${event.groupId}`];
					const nextUncertainSends = { ...state.uncertainSendsByTarget };
					delete nextUncertainSends[`group:${event.groupId}`];
					const nextLateConfirmed = { ...state.lateConfirmedSendsByTarget };
					delete nextLateConfirmed[`group:${event.groupId}`];
					const nextDividers = { ...state.unreadDividerMessageIdByTarget };
					delete nextDividers[`group:${event.groupId}`];
					const resolvedFallback = resolveDefaultBotId(state.bots, state.activeBotId);
					const switchedToFallback =
						state.activeTarget?.kind === "group" &&
						state.activeTarget.id === event.groupId &&
						Boolean(resolvedFallback);
					if (switchedToFallback) fallbackBotId = resolvedFallback;
					const nextTarget =
						state.activeTarget?.kind === "group" && state.activeTarget.id === event.groupId
							? resolvedFallback
								? ({ kind: "bot", id: resolvedFallback } as const)
								: null
							: state.activeTarget;
					return {
						groups,
						groupSessions,
						groupMessages: nextGroupMessages,
						groupStreaming: nextGroupStreaming,
						runs: state.runs.filter(r => r.groupId !== event.groupId),
						approvals: state.approvals.filter(a => a.groupId !== event.groupId),
						delegations: state.delegations.filter(d => d.groupId !== event.groupId),
						crossCallLinks: nextCrossCallLinks,
						toolSteps: nextToolSteps,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
						groupMessagesLoaded: nextLoaded,
						hasMoreGroupMessages: nextHasMore,
						draftsByTarget: nextDrafts,
						uncertainSendsByTarget: nextUncertainSends,
						lateConfirmedSendsByTarget: nextLateConfirmed,
						unreadDividerMessageIdByTarget: nextDividers,
						activeBotId: resolvedFallback,
						activeTarget: nextTarget,
					};
				});
				if (fallbackBotId && (prevTarget?.kind !== "bot" || prevTarget.id !== fallbackBotId)) {
					void get().loadMessages(fallbackBotId);
					void get()
						.refreshComputer(fallbackBotId)
						.catch(() => undefined);
				}
				break;
			}
			case "group.session.updated": {
				const prevSession = get().groupSessions.find(s => s.id === event.session.id);
				const transitionedFromRunning =
					event.session.status === "concluded" &&
					prevSession?.status === "running" &&
					!notifiedConcludedSessionIds.has(event.session.id);
				let shouldNotifyConcluded = false;
				let shouldPersistRead = false;
				let persistReadTs = event.session.endedAt ?? Date.now();
				const groupKey = `group:${event.session.groupId}`;
				const originKey = event.session.initiatedByBotId ? `bot:${event.session.initiatedByBotId}` : null;
				set(state => {
					const nextGroupSessions = upsertGroupSession(state.groupSessions, event.session);
					const viewingGroup = isTargetActivelyViewed(state.activeTarget, groupKey);
					const viewingOrigin = Boolean(originKey && isTargetActivelyViewed(state.activeTarget, originKey));
					const group = state.groups.find(g => g.id === event.session.groupId);
					const isArchived = Boolean(group?.archived);
					const prevSummary = state.targetSummaries[groupKey];
					const nextUnread = { ...state.unreadCounts };
					let nextSummaries = state.targetSummaries;
					const originRun = event.session.originRunId
						? state.runs.find(r => r.id === event.session.originRunId)
						: undefined;
					const isSilentSession = Boolean(originRun && isSilentUnreadBotRun(originRun, state.routines));
					if (event.session.status === "concluded") {
						if (event.session.syncWithOrigin) {
							if (group?.kind === "mission" && viewingOrigin) {
								delete nextUnread[groupKey];
								shouldPersistRead = true;
								const sessionEndTs = event.session.endedAt ?? Date.now();
								persistReadTs = Math.max(prevSummary?.lastReadAt ?? 0, sessionEndTs);
								nextSummaries = {
									...state.targetSummaries,
									[groupKey]: {
										lastMessageAt: prevSummary?.lastMessageAt ?? sessionEndTs,
										lastPreview: prevSummary?.lastPreview ?? null,
										unreadCount: 0,
										lastReadAt: persistReadTs,
									},
								};
							}
						} else if (
							transitionedFromRunning &&
							!isArchived &&
							!isSilentSession &&
							!viewingGroup &&
							!viewingOrigin
						) {
							const nextCount = (nextUnread[groupKey] ?? 0) + 1;
							nextUnread[groupKey] = nextCount;
							shouldNotifyConcluded = true;
							if (prevSummary) {
								nextSummaries = {
									...state.targetSummaries,
									[groupKey]: { ...prevSummary, unreadCount: nextCount },
								};
							}
						}
					}
					return {
						groupSessions: nextGroupSessions,
						unreadCounts: nextUnread,
						...(nextSummaries !== state.targetSummaries ? { targetSummaries: nextSummaries } : {}),
					};
				});
				if (event.session.status === "concluded") {
					markNotifiedConcludedSession(event.session.id);
				}
				if (shouldNotifyConcluded) {
					groupNotifyCooldownByGroup.set(event.session.groupId, Date.now());
					clearPendingGroupNotifyTimer(event.session.groupId);
					const botById = new Map(get().bots.map(b => [b.id, b]));
					notifyIncomingBotActivity({
						title: translate("bots.groupSession.notifyConcludedTitle", { group: event.session.groupName }),
						body: formatConcludedSessionSummary(event.session, botById),
						activelyViewing: false,
						target: { kind: "group", id: event.session.groupId },
						dedupeKey: `group-session:${event.session.id}`,
					});
				} else if (shouldPersistRead) {
					persistMarkRead(groupKey, persistReadTs);
				}
				break;
			}
			case "group.message.created": {
				let shouldNotify = false;
				let persistReadAt: number | null = null;
				const preview = summarizeBotMessagePreview(event.message);
				const hiddenStub = isHiddenBotStubMessage(event.message);
				set(state => {
					const current = state.groupMessages[event.message.groupId] ?? [];
					const alreadyExists = current.some(msg => msg.id === event.message.id);
					let nextList: BotGroupMessage[];
					if (alreadyExists) {
						nextList = current.map(msg => (msg.id === event.message.id ? event.message : msg));
					} else {
						const optimisticIdx =
							event.message.senderKind === "user"
								? (() => {
										if (event.message.clientMessageId) {
											const exactIdx = current.findIndex(
												msg =>
													msg.id.startsWith("optimistic:") &&
													msg.clientMessageId === event.message.clientMessageId,
											);
											if (exactIdx !== -1) return exactIdx;
										}
										return current.findIndex(
											msg =>
												msg.id.startsWith("optimistic:") &&
												msg.senderKind === "user" &&
												msg.content === event.message.content &&
												(msg.attachments?.length ?? 0) === (event.message.attachments?.length ?? 0),
										);
									})()
								: -1;
						if (optimisticIdx !== -1) {
							revokeBlobUrls(current[optimisticIdx]?.attachments);
							nextList = [...current];
							nextList[optimisticIdx] = event.message;
						} else {
							nextList = [...current, event.message];
						}
					}
					const groupMsgRun = event.message.runId ? state.runs.find(r => r.id === event.message.runId) : undefined;
					const groupMsgSession = event.message.sessionId
						? state.groupSessions.find(s => s.id === event.message.sessionId)
						: undefined;
					const groupSessionOriginRun = groupMsgSession?.originRunId
						? state.runs.find(r => r.id === groupMsgSession.originRunId)
						: undefined;
					const isSilentGroupMsg = Boolean(
						(groupMsgRun && isSilentBackgroundBotRun(groupMsgRun, state.routines)) ||
							(groupSessionOriginRun && isSilentBackgroundBotRun(groupSessionOriginRun, state.routines)),
					);
					const hasGroupRichPayload = Boolean(
						event.message.viewCard || (event.message.attachments && event.message.attachments.length > 0),
					);
					const isSilentGroupUnreadMsg =
						typeof event.suppressUnread === "boolean"
							? event.suppressUnread
							: hiddenStub ||
								(!hasGroupRichPayload && isSilentNoopMessageContent(event.message.content)) ||
								Boolean(
									(groupMsgRun && isSilentUnreadBotRun(groupMsgRun, state.routines)) ||
										(groupSessionOriginRun && isSilentUnreadBotRun(groupSessionOriginRun, state.routines)),
								);
					const otherFgGroupRunRunning = Boolean(
						event.message.senderBotId &&
							state.runs.some(
								r =>
									r.groupId === event.message.groupId &&
									r.botId === event.message.senderBotId &&
									r.id !== event.message.runId &&
									r.state === "running" &&
									!isSilentBackgroundBotRun(r, state.routines),
							),
					);
					const nextGroupStreaming = { ...state.groupStreaming };
					if (
						event.message.senderKind === "bot" &&
						event.message.senderBotId &&
						!isSilentGroupMsg &&
						!otherFgGroupRunRunning
					) {
						const groupMap = { ...(nextGroupStreaming[event.message.groupId] ?? {}) };
						delete groupMap[event.message.senderBotId];
						nextGroupStreaming[event.message.groupId] = groupMap;
						const pendingGrp = pendingGroupDeltas.get(event.message.groupId);
						pendingGrp?.delete(event.message.senderBotId);
						if (pendingGrp && pendingGrp.size === 0) pendingGroupDeltas.delete(event.message.groupId);
					}
					const key = `group:${event.message.groupId}`;
					const activelyViewed = isTargetActivelyViewed(state.activeTarget, key);
					const isArchived = Boolean(state.groups.find(g => g.id === event.message.groupId)?.archived);
					const prevSummary = state.targetSummaries[key];
					const prevLastReadAt = prevSummary?.lastReadAt ?? null;
					let latestUserAt: number | null = null;
					if (prevLastReadAt === null) {
						for (const msg of current) {
							if (msg.senderKind === "user" && !msg.id.startsWith("optimistic:")) {
								if (latestUserAt === null || msg.createdAt > latestUserAt) {
									latestUserAt = msg.createdAt;
								}
							}
						}
					}
					const nextUnread = { ...state.unreadCounts };
					const nextFailedAttention = { ...state.failedAttention };
					const nextSummaries = { ...state.targetSummaries };
					const nextReadAt = activelyViewed
						? Math.max(prevLastReadAt ?? 0, event.message.createdAt)
						: prevLastReadAt;
					const shouldCountGroupUnread =
						typeof event.suppressUnread === "boolean"
							? !event.suppressUnread &&
								!(
									event.message.stance === "synthesis" &&
									event.message.sessionId &&
									notifiedConcludedSessionIds.has(event.message.sessionId)
								) &&
								!(
									typeof prevLastReadAt === "number" &&
									Number.isFinite(prevLastReadAt) &&
									event.message.createdAt <= prevLastReadAt
								)
							: shouldCountGroupMessageUnread(event.message, prevLastReadAt, {
									latestUserAt,
									groupSessions: state.groupSessions,
									runs: state.runs,
									routines: state.routines,
									notifiedConcludedSessionIds,
								});
					if (activelyViewed) {
						delete nextUnread[key];
						if (event.message.senderKind === "bot" && !isSilentGroupUnreadMsg && nextReadAt !== null) {
							persistReadAt = nextReadAt;
						}
					} else if (event.message.senderKind === "bot" && !alreadyExists && !isSilentGroupUnreadMsg) {
						delete nextFailedAttention[key];
						if (!isArchived && shouldCountGroupUnread) {
							nextUnread[key] = (nextUnread[key] ?? 0) + 1;
							shouldNotify = true;
						}
					}
					if (activelyViewed && event.message.senderKind === "bot" && !alreadyExists && !isSilentGroupUnreadMsg) {
						delete nextFailedAttention[key];
					}
					if (!hiddenStub) {
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, event.message.createdAt),
							lastPreview: preview ?? prevSummary?.lastPreview ?? null,
							unreadCount: activelyViewed || isArchived ? 0 : (nextUnread[key] ?? 0),
							lastReadAt: nextReadAt,
						};
					}
					const reconciled =
						event.message.senderKind === "user" && event.message.clientMessageId
							? reconcileUncertainSendsByIds(state, key, [event.message.clientMessageId])
							: { matched: false };
					return {
						groupMessages: { ...state.groupMessages, [event.message.groupId]: nextList },
						groupStreaming: nextGroupStreaming,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						targetSummaries: nextSummaries,
						...(reconciled.uncertainSendsByTarget
							? { uncertainSendsByTarget: reconciled.uncertainSendsByTarget }
							: {}),
						...(reconciled.lateConfirmedSendsByTarget
							? { lateConfirmedSendsByTarget: reconciled.lateConfirmedSendsByTarget }
							: {}),
					};
				});
				if (shouldNotify && preview) {
					const groupId = event.message.groupId;
					const groupName = get().groups.find(g => g.id === groupId)?.name ?? "Group";
					const senderName = event.message.senderBotId
						? get().bots.find(b => b.id === event.message.senderBotId)?.name
						: event.message.companionLabel?.trim() || undefined;
					const title = senderName ? `${groupName} · ${senderName}` : groupName;
					const nowMs = Date.now();
					const lastNotifiedAt = groupNotifyCooldownByGroup.get(groupId) ?? 0;
					const elapsed = nowMs - lastNotifiedAt;
					if (elapsed < 0 || elapsed >= GROUP_NOTIFY_COALESCE_MS) {
						clearPendingGroupNotifyTimer(groupId);
						groupNotifyCooldownByGroup.set(groupId, nowMs);
						notifyIncomingBotActivity({
							title,
							body: preview,
							activelyViewing: false,
							target: { kind: "group", id: groupId },
							dedupeKey: `group-msg:${event.message.id}`,
						});
					} else {
						const existing = pendingGroupNotifyTimers.get(groupId);
						if (existing) {
							existing.count += 1;
							existing.title = title;
							existing.body = preview;
							existing.lastMsgId = event.message.id;
						} else {
							const delayMs = Math.max(50, GROUP_NOTIFY_COALESCE_MS - elapsed);
							const notifyGen = modeSwitchGeneration;
							const entry: PendingGroupNotifyEntry = {
								timer: setTimeout(() => {
									const current = pendingGroupNotifyTimers.get(groupId);
									if (!current) return;
									pendingGroupNotifyTimers.delete(groupId);
									if (notifyGen !== modeSwitchGeneration) return;
									const st = get();
									const group = st.groups.find(g => g.id === groupId);
									if (!group || group.archived) return;
									if (isTargetActivelyViewed(st.activeTarget, `group:${groupId}`)) return;
									groupNotifyCooldownByGroup.set(groupId, Date.now());
									const coalescedTitle =
										current.count > 1 ? `${group.name} (${current.count})` : current.title;
									notifyIncomingBotActivity({
										title: coalescedTitle,
										body: current.body,
										activelyViewing: false,
										target: { kind: "group", id: groupId },
										dedupeKey: `group-msg:${current.lastMsgId}`,
									});
								}, delayMs),
								count: 1,
								title,
								body: preview,
								groupId,
								lastMsgId: event.message.id,
							};
							pendingGroupNotifyTimers.set(groupId, entry);
						}
					}
				} else if (persistReadAt !== null) {
					persistMarkRead(`group:${event.message.groupId}`, persistReadAt);
				}
				break;
			}
			case "group.message.updated": {
				set(state => {
					const current = state.groupMessages[event.message.groupId];
					if (!current) return {};
					return {
						groupMessages: {
							...state.groupMessages,
							[event.message.groupId]: current.map(msg => (msg.id === event.message.id ? event.message : msg)),
						},
					};
				});
				break;
			}
			case "models.updated": {
				const st = get();
				if (isRemoteTransport(st) && st.connectionState === "connected") {
					const connUrl = st.connection ? normalizeHostUrl(st.connection.baseUrl) : "";
					const isRecentSelfSeedSync =
						event.reason === "seed-sync" &&
						(st.syncingModelCatalog ||
							(connUrl !== "" &&
								lastSelfSeedSyncUrl === connUrl &&
								Date.now() - lastSelfSeedSyncAt < 3_000 &&
								(st.remoteModelsLoaded || lastSelfSeedSyncDeferred)));
					if (isRecentSelfSeedSync) {
						break;
					}
					set({ remoteModelsLoaded: false, remoteModelsError: null });
					void get()
						.loadRemoteModels(undefined, { refresh: true })
						.catch(() => undefined);
				}
				break;
			}
			case "connectors.updated": {
				if (event.item || event.removedId) {
					set(state => {
						if (
							event.botId &&
							state.connectorSnapshotBotId !== null &&
							state.connectorSnapshotBotId !== event.botId
						) {
							return {};
						}
						const patch = applyConnectorMutationToState(state, {
							item: event.item,
							removedId: event.removedId,
							itemType: event.itemType,
							action: event.action,
						});
						if (state.connectorSnapshotBotId === null && event.botId) {
							return { ...patch, connectorSnapshotBotId: event.botId };
						}
						return patch;
					});
				} else if (
					get().connectorSnapshot !== null &&
					(!event.botId || get().connectorSnapshotBotId === event.botId)
				) {
					void get()
						.searchConnectors("", { botId: event.botId ?? get().connectorSnapshotBotId ?? undefined, limit: 500 })
						.catch(() => undefined);
				}
				notifyConnectorsUpdated();
				break;
			}
			case "oauth.pending": {
				set({
					pendingOAuth: {
						requestId: event.requestId,
						botId: event.botId,
						connectorId: event.connectorId,
						url: event.url,
						title: event.title,
						placeholder: event.placeholder,
					},
				});
				break;
			}
			case "oauth.resolved": {
				set(state => {
					const current = state.pendingOAuth;
					if (!current) return {};
					const matchesRequest = Boolean(event.requestId && current.requestId === event.requestId);
					const matchesBotAndConnector =
						!event.requestId &&
						current.botId === event.botId &&
						(!event.connectorId || current.connectorId?.toLowerCase() === event.connectorId.toLowerCase());
					return matchesRequest || matchesBotAndConnector ? { pendingOAuth: null } : {};
				});
				break;
			}
			case "oauth.url": {
				const botName = get().bots.find(b => b.id === event.botId)?.name ?? "Bot";
				set(state => {
					if (state.pendingOAuth && state.pendingOAuth.botId === event.botId && !state.pendingOAuth.url) {
						return { pendingOAuth: { ...state.pendingOAuth, url: event.url } };
					}
					return {};
				});
				useToastStore.getState().push({
					variant: "info",
					title: `${botName} · ${translate("bots.oauthRequired")}`,
					message: event.url,
					durationMs: 15_000,
					onClick: () => {
						void window.omp?.system?.openExternal?.(event.url);
					},
				});
				break;
			}
			case "group.delta": {
				const st = get();
				const deltaRun = event.runId ? st.runs.find(r => r.id === event.runId) : undefined;
				if (deltaRun && isSilentBackgroundBotRun(deltaRun, st.routines)) {
					break;
				}
				if (!deltaRun) {
					const runningInGroup = st.runs.filter(
						r => r.groupId === event.groupId && r.botId === event.botId && r.state === "running",
					);
					if (runningInGroup.length > 0 && runningInGroup.every(r => isSilentBackgroundBotRun(r, st.routines))) {
						break;
					}
				}
				let grp = pendingGroupDeltas.get(event.groupId);
				if (!grp) {
					grp = new Map();
					pendingGroupDeltas.set(event.groupId, grp);
				}
				if (event.replace) {
					grp.set(event.botId, { delta: event.delta, replace: true });
				} else {
					const prev = grp.get(event.botId);
					grp.set(event.botId, {
						delta: `${prev?.delta ?? ""}${event.delta}`,
						replace: prev?.replace ?? false,
					});
				}
				scheduleDeltaFlush();
				break;
			}
			case "delegation.updated": {
				set(state => ({ delegations: upsertDelegation(state.delegations, event.delegation) }));
				break;
			}
			case "workspace.settings.updated": {
				set(state => ({
					workspaceSettings: {
						...event.settings,
						promptSuggestionsEnabled:
							event.settings.promptSuggestionsEnabled !== undefined
								? event.settings.promptSuggestionsEnabled
								: state.workspaceSettings.promptSuggestionsEnabled,
					},
				}));
				break;
			}
			case "log": {
				const entry: BotLogEntry = {
					id: `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
					botId: event.botId,
					runId: event.runId ?? null,
					level: event.level,
					message: event.message,
					createdAt: event.createdAt ?? Date.now(),
				};
				set(state => {
					const existing = state.logsByBot[event.botId] ?? [];
					const nextList = [entry, ...existing].slice(0, 500);
					const logRun = event.runId ? state.runs.find(r => r.id === event.runId) : undefined;
					const isSilentLog = Boolean(logRun && isSilentBackgroundBotRun(logRun, state.routines));
					const nextUnread =
						event.level === "error" && !isSilentLog
							? {
									...state.unreadLogErrorsByBot,
									[event.botId]: (state.unreadLogErrorsByBot[event.botId] ?? 0) + 1,
								}
							: state.unreadLogErrorsByBot;
					return {
						logsByBot: { ...state.logsByBot, [event.botId]: nextList },
						unreadLogErrorsByBot: nextUnread,
					};
				});
				break;
			}
			case "memory.updated": {
				const scopeKey = event.scope && event.scopeId ? `${event.scope}:${event.scopeId}` : `bot:${event.botId}`;
				set(state => ({
					memoryRevByScope: {
						...state.memoryRevByScope,
						[scopeKey]: (state.memoryRevByScope[scopeKey] ?? 0) + 1,
						"*": (state.memoryRevByScope["*"] ?? 0) + 1,
					},
				}));
				break;
			}
			case "group.messages.cleared": {
				const key = `group:${event.groupId}`;
				pendingGroupDeltas.delete(event.groupId);
				pendingUnreadDividerByTarget.delete(key);
				clearPendingGroupNotifyTimer(event.groupId);
				loadGroupMessagesGenByGroup.set(event.groupId, (loadGroupMessagesGenByGroup.get(event.groupId) ?? 0) + 1);
				set(state => {
					const existing = state.groupMessages[event.groupId] ?? [];
					const keepDraftUrls = collectBlobUrls([], state.draftsByTarget[key]?.attachments);
					for (const msg of existing) {
						revokeBlobUrls(msg.attachments, keepDraftUrls);
					}
					const nextGroupStreaming = { ...state.groupStreaming };
					delete nextGroupStreaming[event.groupId];
					const nextUnread = { ...state.unreadCounts };
					delete nextUnread[key];
					const nextFailedAttention = { ...state.failedAttention };
					delete nextFailedAttention[key];
					const nextDividers = { ...state.unreadDividerMessageIdByTarget };
					delete nextDividers[key];
					const prevSummary = state.targetSummaries[key];
					return {
						groupMessages: { ...state.groupMessages, [event.groupId]: [] },
						groupMessagesLoaded: { ...state.groupMessagesLoaded, [event.groupId]: true },
						hasMoreGroupMessages: { ...state.hasMoreGroupMessages, [event.groupId]: false },
						groupStreaming: nextGroupStreaming,
						unreadCounts: nextUnread,
						failedAttention: nextFailedAttention,
						unreadDividerMessageIdByTarget: nextDividers,
						targetSummaries: {
							...state.targetSummaries,
							[key]: {
								lastMessageAt: null,
								lastPreview: null,
								unreadCount: 0,
								lastReadAt: prevSummary?.lastReadAt ?? null,
							},
						},
					};
				});
				break;
			}
			case "budget.alert": {
				recordWorkspaceBudgetAlert(event);
				set({ lastBudgetAlert: event });
				break;
			}
		}
	};

	const setActiveBotInternal = (botId: string | null) => {
		get().setActiveTarget(botId ? { kind: "bot", id: botId } : null);
	};

	const linkCompanionBridgeBestEffort = (remoteUrl: string, token: string, expectedGen: number): void => {
		const stNow = get();
		if (stNow.hostCapabilities.length > 0 && !stNow.hasHostCapability("companion-bridge")) {
			return;
		}
		const bridge = getLocalBotsBridge();
		if (typeof bridge?.connectCompanionBridge !== "function") return;
		ensureLocalSubscription();
		void Promise.resolve(bridge.connectCompanionBridge({ remoteUrl, token }))
			.then(async status => {
				if (expectedGen !== modeSwitchGeneration) return;
				const unwrapped = unwrapCompanionLocalStatus(status);
				if (unwrapped) {
					set({ companionLocalStatus: unwrapped });
				}
				if (typeof bridge.getCompanionStatus === "function") {
					const hydrated = unwrapCompanionLocalStatus(await bridge.getCompanionStatus());
					if (expectedGen === modeSwitchGeneration && hydrated) {
						set({ companionLocalStatus: hydrated });
					}
				}
			})
			.catch(() => undefined);
	};

	return {
		hostMode: defaultHostMode(),
		hostSessionEpoch: 0,
		hostVersion: null,
		hostAppVersion: null,
		hostGitCommit: null,
		hostBackend: null,
		hostPlatform: null,
		hostCapabilities: [],
		hostBootstrapLoaded: false,
		hostSafeMode: null,
		mcpStatus: null,
		mcpLoading: false,
		mcpError: null,
		connection: null,
		savedRemoteHosts: [],
		activePairingCode: null,
		connectionState: "disconnected",
		reconnectingSince: null,
		connected: false,
		connecting: false,
		error: null,
		bots: [],
		routines: [],
		routineProposals: [],
		runs: [],
		approvals: [],
		audit: [],
		logsByBot: {},
		unreadLogErrorsByBot: {},
		dailyRoutineRunsByBot: {},
		dailyCostByBot: {},
		memoryRevByScope: {},
		remoteModels: [],
		remoteModelsLoaded: false,
		remoteModelsLoading: false,
		remoteModelsError: null,
		syncingModelCatalog: false,
		groups: [],
		groupSessions: [],
		delegations: [],
		toolSteps: {},
		messages: {},
		groupMessages: {},
		computers: {},
		containerStats: {},
		filesCache: {},
		streaming: {},
		groupStreaming: {},
		workingPhrases: {},
		unreadCounts: {},
		failedAttention: {},
		dismissedFailedRunIds: {},
		draftsByTarget: {},
		uncertainSendsByTarget: {},
		lateConfirmedSendsByTarget: {},
		unreadDividerMessageIdByTarget: {},
		jumpToRunRequest: null,
		targetSummaries: {},
		messagesLoadedByBot: {},
		groupMessagesLoaded: {},
		hasMoreMessagesByBot: {},
		hasMoreMessagesByThread: {},
		hasMoreGroupMessages: {},
		loadingOlderByTarget: {},
		optimisticQueuedIds: {},
		skillsByBot: {},
		connectorSnapshot: null,
		connectorSnapshotBotId: null,
		connectorItemsByKey: {},
		removedConnectorKeys: {},
		connectorsLoading: false,
		connectorsLoadingBotId: null,
		connectorsError: null,
		busyConnectorKey: null,
		pendingOAuth: null,
		activeBotId: null,
		activeTarget: null,
		dockerStatus: null,
		dockerStarting: false,
		remotePreflighting: false,
		remotePreflightReport: null,
		remoteDeploying: false,
		remoteDeployProgress: null,
		remoteUpgradingHostId: null,
		switchingHostId: null,
		switchingToHostKey: null,
		migratingToRemote: false,
		lastMigrationResult: null,
		briefings: [],
		briefingsLoading: false,
		openLoops: [],
		openLoopsLoading: false,
		deferredApprovals: [],
		humanRequests: [],
		brainFiles: [],
		brainCommits: [],
		executiveSettings: null,
		activityHealth: [],
		autonomySnapshot: null,
		autonomySnapshotLoading: false,
		autonomySnapshotError: null,
		agentWaits: [],
		companionNodes: [],
		companionLocalStatus: null,
		channelStatuses: [],
		workspaceSettings: { ...DEFAULT_WORKSPACE_SETTINGS },
		lastBudgetAlert: null,
		contextUsageByBot: {},
		promptSuggestionsByBot: {},
		asideByBot: {},
		threadsByBot: {},
		activeThreadIdByBot: {},
		threadMessages: {},
		threadMessagesLoaded: {},
		streamingByThread: {},
		displayPrefs: readDisplayPrefs(),
		localHostProfile: readLocalHostProfile(),
		hostRostersByKey: {},
		hostRostersLoading: false,
		crossCallLinks: [],
		navHistory: [],
		navIndex: -1,
		setDisplayPrefs: patch => {
			const next: BotChatDisplayPrefs = { ...get().displayPrefs, ...patch };
			writeDisplayPrefs(next);
			set({ displayPrefs: next });
		},
		updateLocalHostProfile: patch => {
			const cur = get().localHostProfile;
			const next: LocalHostProfile = {
				name: patch.name !== undefined ? patch.name.trim().slice(0, 120) : cur.name,
				description: patch.description !== undefined ? patch.description.trim().slice(0, 240) : cur.description,
			};
			writeLocalHostProfile(next);
			set({ localHostProfile: next });
		},
		loadAllHostRosters: async options => {
			const seq = ++hostRostersLoadSeq;
			const targetHostKey = options?.hostKey?.trim() || null;
			const stateNow = get();
			const activeKey = resolveActiveHostKey(stateNow);
			const activeSnapshot = buildActiveHostCacheEntry(stateNow);

			set(state => ({
				hostRostersLoading: true,
				...(activeSnapshot
					? {
							hostRostersByKey: {
								...state.hostRostersByKey,
								[activeKey]: activeSnapshot,
							},
						}
					: {}),
			}));

			const hosts =
				targetHostKey === "local" || targetHostKey === "local-docker"
					? get().savedRemoteHosts
					: await get().loadSavedRemoteHosts();
			// Recompute activeKey AFTER loadSavedRemoteHosts() so a newly-matched saved remote host resolves to remote:<id>.
			const liveActiveKey = resolveActiveHostKey(get());
			const tasks: Array<Promise<void>> = [];

			// 0) Active host live refresh when refreshing all hosts or targeting the active host explicitly.
			if (!targetHostKey || targetHostKey === liveActiveKey) {
				const liveNow = get();
				const canSyncActive =
					liveNow.hostMode === "local" || liveNow.connected || liveNow.connectionState === "connected";
				if (canSyncActive) {
					const startGen = modeSwitchGeneration;
					tasks.push(
						(async () => {
							try {
								await get().sync();
								if (startGen !== modeSwitchGeneration) return;
								const post = get();
								const postKey = resolveActiveHostKey(post);
								const freshEntry = buildActiveHostCacheEntry(post);
								if (freshEntry && postKey === liveActiveKey) {
									set(state => ({
										hostRostersByKey: {
											...state.hostRostersByKey,
											[postKey]: freshEntry,
										},
									}));
								}
							} catch {
								// active sync handles its own error surface
							}
						})(),
					);
				}
			}

			// 0.5) Inactive local-docker status & passive roster refresh when targeted or configured/paired.
			if (liveActiveKey !== "local-docker" && (!targetHostKey || targetHostKey === "local-docker")) {
				const currentDocker = get().dockerStatus;
				const hasCachedDockerRoster = Boolean(get().hostRostersByKey["local-docker"]);
				const hasDockerBridge = typeof getLocalBotsBridge()?.dockerStatus === "function";
				const storedCred = !targetHostKey ? await readSecureConnection().catch(() => null) : null;
				const dockerConfiguredOrPaired = Boolean(
					targetHostKey === "local-docker" ||
						currentDocker?.running ||
						currentDocker?.hostUrl ||
						hasCachedDockerRoster ||
						storedCred?.isLocalDocker,
				);
				if (dockerConfiguredOrPaired) {
					const dockerSeq = (hostRosterReqSeqByKey.get("local-docker") ?? 0) + 1;
					hostRosterReqSeqByKey.set("local-docker", dockerSeq);
					tasks.push(
						(async () => {
							try {
								const status = hasDockerBridge
									? await get()
											.refreshDockerStatus()
											.catch(() => get().dockerStatus)
									: get().dockerStatus;
								if (hostRosterReqSeqByKey.get("local-docker") !== dockerSeq) return;
								if (resolveActiveHostKey(get()) === "local-docker") return;

								const dockerCred = storedCred?.isLocalDocker
									? storedCred
									: await readSecureConnection()
											.then(c => (c?.isLocalDocker ? c : null))
											.catch(() => null);
								const dockerBaseUrl =
									status?.running && status.hostUrl
										? normalizeBaseUrl(status.hostUrl)
										: (dockerCred?.baseUrl ?? null);

								if (!dockerBaseUrl || (status && !status.running)) {
									if (get().hostRostersByKey["local-docker"]) {
										set(state => {
											const prev = state.hostRostersByKey["local-docker"];
											if (!prev) return {};
											return {
												hostRostersByKey: {
													...state.hostRostersByKey,
													"local-docker": {
														...prev,
														status: "offline",
														latencyMs: null,
														pendingAttentionCount: 0,
													},
												},
											};
										});
									}
									return;
								}

								const headers: Record<string, string> | undefined = dockerCred?.token
									? { Authorization: `Bearer ${dockerCred.token}` }
									: undefined;
								const startedAt = Date.now();
								const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
								const timer = setTimeout(() => controller?.abort(), 5_500);
								try {
									const [healthRes, bootstrapRes] = await Promise.all([
										fetch(`${dockerBaseUrl}/health`, { signal: controller?.signal }).catch(() => null),
										headers
											? fetch(`${dockerBaseUrl}/api/bootstrap`, {
													headers,
													signal: controller?.signal,
												}).catch(() => null)
											: Promise.resolve(null),
									]);
									const rawBootstrap = bootstrapRes?.ok
										? ((await bootstrapRes.json().catch(() => null)) as unknown)
										: null;
									const bootstrapSnap =
										isPlainRecord(rawBootstrap) && Array.isArray(rawBootstrap.bots)
											? (rawBootstrap as unknown as BotBootstrapSnapshot)
											: null;
									let botsRes: Response | null = null;
									let groupsRes: Response | null = null;
									if (!bootstrapSnap && headers && (healthRes !== null || bootstrapRes !== null)) {
										[botsRes, groupsRes] = await Promise.all([
											fetch(`${dockerBaseUrl}/api/bots`, { headers, signal: controller?.signal }).catch(
												() => null,
											),
											fetch(`${dockerBaseUrl}/api/groups`, { headers, signal: controller?.signal }).catch(
												() => null,
											),
										]);
									}
									clearTimeout(timer);
									if (hostRosterReqSeqByKey.get("local-docker") !== dockerSeq) return;
									if (resolveActiveHostKey(get()) === "local-docker") return;
									const dockerAuthFailed =
										bootstrapRes?.status === 401 ||
										bootstrapRes?.status === 403 ||
										botsRes?.status === 401 ||
										botsRes?.status === 403;
									const dockerAuthOk = Boolean(bootstrapSnap || botsRes?.ok);
									if (dockerAuthFailed || !dockerCred?.token) {
										backgroundHostTokens.delete("local-docker");
										if (dockerAuthFailed) closeBackgroundObserver("local-docker");
									}
									if (healthRes?.ok || bootstrapSnap || botsRes?.ok) {
										const latencyMs = Math.max(1, Date.now() - startedAt);
										const healthJson = healthRes?.ok
											? ((await healthRes.json().catch(() => null)) as {
													appVersion?: string;
													gitCommit?: string | null;
													hostVersion?: string;
													hostBackend?: RemoteHostBackend;
													capabilities?: string[];
													pendingAttentionCount?: number;
												} | null)
											: null;
										const botsJson =
											!bootstrapSnap && botsRes?.ok
												? ((await botsRes.json().catch(() => null)) as { bots?: BotProfile[] } | null)
												: null;
										const groupsJson =
											!bootstrapSnap && groupsRes?.ok
												? ((await groupsRes.json().catch(() => null)) as { groups?: BotGroup[] } | null)
												: null;
										if (dockerCred?.token && dockerAuthOk && !dockerAuthFailed) {
											backgroundHostTokens.set("local-docker", dockerCred.token);
										}
										const capabilities = Array.isArray(healthJson?.capabilities)
											? healthJson.capabilities
											: Array.isArray(bootstrapSnap?.capabilities)
												? bootstrapSnap.capabilities
												: [];
										set(state => {
											const prev = state.hostRostersByKey["local-docker"];
											const liveFields = bootstrapSnap
												? extractLiveRosterFieldsFromBootstrap(bootstrapSnap, prev)
												: null;
											const dockerBots = bootstrapSnap
												? bootstrapSnap.bots
												: Array.isArray(botsJson?.bots)
													? botsJson.bots
													: (prev?.bots ?? []);
											const activeKeyNow = resolveActiveHostKey(state);
											const hydratedCrossCalls = bootstrapSnap?.activeCompanionCalls?.length
												? hydrateActiveCompanionCalls(
														state.crossCallLinks,
														bootstrapSnap.activeCompanionCalls,
														"local-docker",
														state.savedRemoteHosts,
														hk =>
															hk === "local-docker"
																? dockerBots
																: hk === activeKeyNow
																	? state.bots
																	: (state.hostRostersByKey[hk]?.bots ?? []),
													)
												: state.crossCallLinks;
											return {
												...(hydratedCrossCalls !== state.crossCallLinks
													? { crossCallLinks: hydratedCrossCalls }
													: {}),
												hostRostersByKey: {
													...state.hostRostersByKey,
													"local-docker": {
														...(prev ?? {}),
														hostKey: "local-docker",
														status: dockerAuthFailed ? "needs-repair" : "online",
														latencyMs: dockerAuthFailed ? null : latencyMs,
														appVersion:
															healthJson?.appVersion ??
															bootstrapSnap?.appVersion ??
															prev?.appVersion ??
															null,
														gitCommit:
															healthJson?.gitCommit ??
															bootstrapSnap?.gitCommit ??
															prev?.gitCommit ??
															null,
														hostVersion:
															healthJson?.hostVersion ??
															bootstrapSnap?.hostVersion ??
															prev?.hostVersion ??
															null,
														backend:
															healthJson?.hostBackend ??
															bootstrapSnap?.hostBackend ??
															prev?.backend ??
															"docker",
														capabilities:
															capabilities.length > 0 ? capabilities : (prev?.capabilities ?? []),
														canSelfUpgrade:
															capabilities.includes("host-upgrade") || Boolean(prev?.canSelfUpgrade),
														bots: dockerBots,
														groups: bootstrapSnap
															? (bootstrapSnap.groups ?? [])
															: Array.isArray(groupsJson?.groups)
																? groupsJson.groups
																: (prev?.groups ?? []),
														...(liveFields ?? {}),
														pendingAttentionCount:
															liveFields && Array.isArray(bootstrapSnap?.approvals)
																? liveFields.pendingAttentionCount
																: typeof healthJson?.pendingAttentionCount === "number"
																	? healthJson.pendingAttentionCount
																	: prev?.pendingAttentionCount,
														resolvedBaseUrl: dockerBaseUrl,
														loadedAt: Date.now(),
														error: null,
													},
												},
											};
										});
									}
								} catch {
									clearTimeout(timer);
								}
							} catch {
								// local-docker passive refresh is best-effort
							}
						})(),
					);
				}
			}

			// 1) Local host passive roster (when not currently active)
			const shouldLoadLocal = liveActiveKey !== "local" && (!targetHostKey || targetHostKey === "local");
			const localBridge = getLocalBotsBridge();
			if (shouldLoadLocal && typeof localBridge?.bootstrap === "function") {
				const localSeq = (hostRosterReqSeqByKey.get("local") ?? 0) + 1;
				hostRosterReqSeqByKey.set("local", localSeq);
				if (!get().hostRostersByKey.local) {
					set(state => ({
						hostRostersByKey: {
							...state.hostRostersByKey,
							local: {
								hostKey: "local",
								status: "loading",
								latencyMs: null,
								appVersion: BOT_HOST_APP_VERSION,
								gitCommit: null,
								hostVersion: null,
								backend: "local",
								capabilities: [],
								canSelfUpgrade: false,
								bots: [],
								groups: [],
								loadedAt: null,
								error: null,
							},
						},
					}));
				}
				tasks.push(
					(async () => {
						try {
							const snap = await localBridge.bootstrap();
							if (hostRosterReqSeqByKey.get("local") !== localSeq) return;
							if (resolveActiveHostKey(get()) === "local") return;
							set(state => {
								const prev = state.hostRostersByKey.local;
								const liveFields = extractLiveRosterFieldsFromBootstrap(snap, prev);
								const localBots = snap.bots ?? [];
								const activeKeyNow = resolveActiveHostKey(state);
								const hydratedCrossCalls = snap.activeCompanionCalls?.length
									? hydrateActiveCompanionCalls(
											state.crossCallLinks,
											snap.activeCompanionCalls,
											"local",
											state.savedRemoteHosts,
											hk =>
												hk === "local"
													? localBots
													: hk === activeKeyNow
														? state.bots
														: (state.hostRostersByKey[hk]?.bots ?? []),
										)
									: state.crossCallLinks;
								return {
									...(hydratedCrossCalls !== state.crossCallLinks
										? { crossCallLinks: hydratedCrossCalls }
										: {}),
									hostRostersByKey: {
										...state.hostRostersByKey,
										local: {
											hostKey: "local",
											status: "online",
											latencyMs: 0,
											appVersion: BOT_HOST_APP_VERSION,
											gitCommit: null,
											hostVersion: "2",
											backend: "local",
											capabilities: [...ALL_LOCAL_HOST_CAPABILITIES],
											canSelfUpgrade: false,
											bots: localBots,
											groups: snap.groups ?? [],
											...liveFields,
											resolvedBaseUrl: null,
											loadedAt: Date.now(),
											error: null,
										},
									},
								};
							});
						} catch (err) {
							if (hostRosterReqSeqByKey.get("local") !== localSeq) return;
							if (resolveActiveHostKey(get()) === "local") return;
							set(state => ({
								hostRostersByKey: {
									...state.hostRostersByKey,
									local: {
										...(state.hostRostersByKey.local ?? {
											hostKey: "local",
											latencyMs: null,
											appVersion: BOT_HOST_APP_VERSION,
											gitCommit: null,
											hostVersion: null,
											backend: "local",
											capabilities: [],
											canSelfUpgrade: false,
											bots: [],
											groups: [],
											loadedAt: null,
										}),
										status: "offline",
										error: err instanceof Error ? err.message : String(err),
									},
								},
							}));
						}
					})(),
				);
			}

			// 2) Inactive saved remote hosts passive rosters (probing failover candidate URLs cleanly)
			const credStore = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			for (const saved of hosts) {
				const key = `remote:${saved.id}`;
				if (key === liveActiveKey) continue;
				if (targetHostKey && targetHostKey !== key) continue;
				if (!get().savedRemoteHosts.some(h => h.id === saved.id)) continue;
				const hostSeq = (hostRosterReqSeqByKey.get(key) ?? 0) + 1;
				hostRosterReqSeqByKey.set(key, hostSeq);
				const isStillValidTarget = () => {
					const st = get();
					return (
						hostRosterReqSeqByKey.get(key) === hostSeq &&
						resolveActiveHostKey(st) !== key &&
						st.savedRemoteHosts.some(h => h.id === saved.id)
					);
				};
				if (!saved.needsRepair && !get().hostRostersByKey[key]) {
					set(state => ({
						hostRostersByKey: {
							...state.hostRostersByKey,
							[key]: {
								hostKey: key,
								status: "loading",
								latencyMs: null,
								appVersion: saved.appVersion ?? null,
								gitCommit: saved.gitCommit ?? null,
								hostVersion: saved.hostVersion ?? null,
								backend: saved.backend ?? null,
								capabilities: [],
								canSelfUpgrade: false,
								bots: [],
								groups: [],
								loadedAt: null,
								error: null,
							},
						},
					}));
				}
				tasks.push(
					(async () => {
						if (saved.needsRepair || !credStore?.selectSavedHost) {
							if (!isStillValidTarget()) return;
							if (saved.needsRepair) {
								backgroundHostTokens.delete(key);
								closeBackgroundObserver(key);
							}
							set(state => ({
								hostRostersByKey: {
									...state.hostRostersByKey,
									[key]: {
										...(state.hostRostersByKey[key] ?? {
											hostKey: key,
											latencyMs: null,
											appVersion: saved.appVersion ?? null,
											gitCommit: saved.gitCommit ?? null,
											hostVersion: saved.hostVersion ?? null,
											backend: saved.backend ?? null,
											capabilities: [],
											canSelfUpgrade: false,
											bots: [],
											groups: [],
											loadedAt: null,
										}),
										status: saved.needsRepair ? "needs-repair" : "offline",
										error: null,
									},
								},
							}));
							return;
						}
						const selected = await credStore.selectSavedHost(saved.id, { commit: false }).catch(() => null);
						if (!isStillValidTarget()) return;
						if (!selected?.token) {
							backgroundHostTokens.delete(key);
							closeBackgroundObserver(key);
							set(state => ({
								hostRostersByKey: {
									...state.hostRostersByKey,
									[key]: {
										...(state.hostRostersByKey[key] ?? {
											hostKey: key,
											latencyMs: null,
											appVersion: saved.appVersion ?? null,
											gitCommit: saved.gitCommit ?? null,
											hostVersion: saved.hostVersion ?? null,
											backend: saved.backend ?? null,
											capabilities: [],
											canSelfUpgrade: false,
											bots: [],
											groups: [],
											loadedAt: null,
										}),
										status: "needs-repair",
										error: null,
									},
								},
							}));
							return;
						}
						const candidateUrls = getSavedHostCandidateUrls(saved, selected.baseUrl);
						const urlsToTry = candidateUrls.length > 0 ? candidateUrls : [normalizeBaseUrl(selected.baseUrl)];
						const headers = { Authorization: `Bearer ${selected.token}` };

						interface PassiveHealthPayload {
							appVersion?: string;
							gitCommit?: string | null;
							hostVersion?: string;
							hostBackend?: RemoteHostBackend;
							capabilities?: string[];
							pendingAttentionCount?: number;
						}
						let resolvedHealth: PassiveHealthPayload | null = null;
						let resolvedBootstrap: BotBootstrapSnapshot | null = null;
						let resolvedBots: BotProfile[] | null = null;
						let resolvedGroups: BotGroup[] | null = null;
						let resolvedLatency: number | null = null;
						let resolvedBaseUrl: string | null = null;
						let authFailed = false;
						let isOnline = false;
						let lastError: string | null = null;

						for (const candidateUrl of urlsToTry) {
							if (!isStillValidTarget()) return;
							const startedAt = Date.now();
							const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
							const timer = setTimeout(() => controller?.abort(), 5_500);
							try {
								const [healthRes, bootstrapRes] = await Promise.all([
									fetch(`${candidateUrl}/health`, { signal: controller?.signal }).catch(err => {
										lastError = err instanceof Error ? err.message : String(err);
										return null;
									}),
									fetch(`${candidateUrl}/api/bootstrap`, { headers, signal: controller?.signal }).catch(
										err => {
											lastError = err instanceof Error ? err.message : String(err);
											return null;
										},
									),
								]);
								if (bootstrapRes?.status === 401 || bootstrapRes?.status === 403) {
									clearTimeout(timer);
									authFailed = true;
									lastError = `HTTP ${bootstrapRes.status}`;
									break;
								}
								const rawBootstrap = bootstrapRes?.ok
									? ((await bootstrapRes.json().catch(() => null)) as unknown)
									: null;
								const bootstrapSnap =
									isPlainRecord(rawBootstrap) && Array.isArray(rawBootstrap.bots)
										? (rawBootstrap as unknown as BotBootstrapSnapshot)
										: null;
								let botsRes: Response | null = null;
								let groupsRes: Response | null = null;
								if (!bootstrapSnap && (healthRes !== null || bootstrapRes !== null)) {
									[botsRes, groupsRes] = await Promise.all([
										fetch(`${candidateUrl}/api/bots`, { headers, signal: controller?.signal }).catch(err => {
											lastError = err instanceof Error ? err.message : String(err);
											return null;
										}),
										fetch(`${candidateUrl}/api/groups`, { headers, signal: controller?.signal }).catch(
											err => {
												lastError = err instanceof Error ? err.message : String(err);
												return null;
											},
										),
									]);
								}
								clearTimeout(timer);
								if (botsRes?.status === 401 || botsRes?.status === 403) {
									authFailed = true;
									lastError = `HTTP ${botsRes.status}`;
									break;
								}
								if (healthRes?.ok || bootstrapSnap || botsRes?.ok) {
									resolvedLatency = Math.max(1, Date.now() - startedAt);
									resolvedBaseUrl = candidateUrl;
									resolvedHealth = healthRes?.ok
										? ((await healthRes.json().catch(() => null)) as PassiveHealthPayload | null)
										: null;
									if (bootstrapSnap) {
										resolvedBootstrap = bootstrapSnap;
										resolvedBots = bootstrapSnap.bots;
										resolvedGroups = bootstrapSnap.groups ?? [];
									} else {
										const botsJson = botsRes?.ok
											? ((await botsRes.json().catch(() => null)) as { bots?: BotProfile[] } | null)
											: null;
										const groupsJson = groupsRes?.ok
											? ((await groupsRes.json().catch(() => null)) as { groups?: BotGroup[] } | null)
											: null;
										resolvedBots = Array.isArray(botsJson?.bots) ? botsJson.bots : null;
										resolvedGroups = Array.isArray(groupsJson?.groups) ? groupsJson.groups : null;
									}
									isOnline = true;
									lastError = null;
									break;
								}
								if (healthRes) lastError = `HTTP ${healthRes.status}`;
								else if (bootstrapRes) lastError = `HTTP ${bootstrapRes.status}`;
								else if (botsRes) lastError = `HTTP ${botsRes.status}`;
							} catch (err) {
								clearTimeout(timer);
								lastError = err instanceof Error ? err.message : String(err);
							}
						}

						if (!isStillValidTarget()) return;
						if (authFailed || !selected.token) {
							backgroundHostTokens.delete(key);
							closeBackgroundObserver(key);
						} else if (isOnline) {
							backgroundHostTokens.set(key, selected.token);
						}
						const capabilities = Array.isArray(resolvedHealth?.capabilities)
							? resolvedHealth.capabilities
							: Array.isArray(resolvedBootstrap?.capabilities)
								? resolvedBootstrap.capabilities
								: [];
						set(state => {
							const prev = state.hostRostersByKey[key];
							const liveFields = resolvedBootstrap
								? extractLiveRosterFieldsFromBootstrap(resolvedBootstrap, prev)
								: null;
							const remoteBots = resolvedBots ?? prev?.bots ?? [];
							const activeKeyNow = resolveActiveHostKey(state);
							const hydratedCrossCalls = resolvedBootstrap?.activeCompanionCalls?.length
								? hydrateActiveCompanionCalls(
										state.crossCallLinks,
										resolvedBootstrap.activeCompanionCalls,
										key,
										state.savedRemoteHosts,
										hk =>
											hk === key
												? remoteBots
												: hk === activeKeyNow
													? state.bots
													: (state.hostRostersByKey[hk]?.bots ?? []),
									)
								: state.crossCallLinks;
							return {
								...(hydratedCrossCalls !== state.crossCallLinks ? { crossCallLinks: hydratedCrossCalls } : {}),
								hostRostersByKey: {
									...state.hostRostersByKey,
									[key]: {
										...(prev ?? {}),
										hostKey: key,
										status: authFailed ? "needs-repair" : isOnline ? "online" : "offline",
										latencyMs: isOnline ? resolvedLatency : null,
										appVersion:
											resolvedHealth?.appVersion ??
											resolvedBootstrap?.appVersion ??
											prev?.appVersion ??
											saved.appVersion ??
											null,
										gitCommit:
											resolvedHealth?.gitCommit ??
											resolvedBootstrap?.gitCommit ??
											prev?.gitCommit ??
											saved.gitCommit ??
											null,
										hostVersion:
											resolvedHealth?.hostVersion ??
											resolvedBootstrap?.hostVersion ??
											prev?.hostVersion ??
											saved.hostVersion ??
											null,
										backend:
											resolvedHealth?.hostBackend ??
											resolvedBootstrap?.hostBackend ??
											prev?.backend ??
											saved.backend ??
											null,
										capabilities: capabilities.length > 0 ? capabilities : (prev?.capabilities ?? []),
										canSelfUpgrade: capabilities.includes("host-upgrade") || Boolean(prev?.canSelfUpgrade),
										bots: remoteBots,
										groups: resolvedGroups ?? prev?.groups ?? [],
										...(liveFields ?? {}),
										pendingAttentionCount:
											liveFields && Array.isArray(resolvedBootstrap?.approvals)
												? liveFields.pendingAttentionCount
												: typeof resolvedHealth?.pendingAttentionCount === "number"
													? resolvedHealth.pendingAttentionCount
													: prev?.pendingAttentionCount,
										resolvedBaseUrl: isOnline ? resolvedBaseUrl : (prev?.resolvedBaseUrl ?? null),
										loadedAt: isOnline ? Date.now() : (prev?.loadedAt ?? null),
										error: isOnline ? null : (lastError ?? prev?.error ?? null),
									},
								},
							};
						});
					})(),
				);
			}

			await Promise.allSettled(tasks);
			if (seq === hostRostersLoadSeq) {
				set({ hostRostersLoading: false });
			}
			if (backgroundObserversActive) {
				get().syncBackgroundHostObservers();
			}
		},
		applyBackgroundHostEvent: (hostKey, event) => {
			applyBackgroundHostEvent(hostKey, event);
		},
		syncBackgroundHostObservers: () => {
			backgroundObserversActive = true;
			if (getLocalBotsBridge()) {
				ensureLocalSubscription();
			}
			const state = get();
			const activeKey = resolveActiveHostKey(state);
			const desired = new Map<string, { baseUrl: string; afterSeq: number }>();

			for (const [hostKey, entry] of Object.entries(state.hostRostersByKey)) {
				if (hostKey === activeKey || hostKey === "local") continue;
				if (entry.status !== "online") continue;
				const rawUrl = entry.resolvedBaseUrl?.trim();
				if (!rawUrl) continue;
				if (hostKey.startsWith("remote:")) {
					const savedId = hostKey.slice("remote:".length);
					if (!state.savedRemoteHosts.some(h => h.id === savedId)) continue;
				}
				desired.set(hostKey, {
					baseUrl: normalizeBaseUrl(rawUrl),
					afterSeq: typeof entry.latestSeq === "number" && Number.isFinite(entry.latestSeq) ? entry.latestSeq : 0,
				});
			}

			for (const [hostKey, handle] of [...backgroundObservers.entries()]) {
				const want = desired.get(hostKey);
				const cachedToken = backgroundHostTokens.get(hostKey);
				const tokenChanged = Boolean(cachedToken && handle.token && handle.token !== cachedToken);
				if (!want || handle.baseUrl !== want.baseUrl || tokenChanged) {
					closeBackgroundObserver(hostKey);
				}
			}

			const gen = backgroundObserverGeneration;
			for (const [hostKey, want] of desired) {
				const existing = backgroundObservers.get(hostKey);
				if (existing) {
					existing.afterSeq = Math.max(existing.afterSeq, want.afterSeq);
					continue;
				}
				const handle: BackgroundObserverHandle = {
					hostKey,
					baseUrl: want.baseUrl,
					token: backgroundHostTokens.get(hostKey) ?? "",
					ws: null,
					afterSeq: want.afterSeq,
					reconnectTimer: null,
					watchdogTimer: null,
					pingTimer: null,
					abortController: null,
					attempts: 0,
					closed: false,
					generation: gen,
				};
				backgroundObservers.set(hostKey, handle);
				void startBackgroundObserver(handle);
			}
		},
		stopBackgroundHostObservers: () => {
			backgroundObserversActive = false;
			closeAllBackgroundObservers();
			backgroundHostTokens.clear();
		},
		selectHostTarget: async (hostKey, target) => {
			const reqSeq = ++selectHostTargetSeq;
			const stateNow = get();
			const activeKey = resolveActiveHostKey(stateNow);
			if (stateNow.activeTarget) {
				lastTargetByHostKey.set(activeKey, stateNow.activeTarget);
			}
			// Same host: cancel any in-flight switch to another host and switch target immediately.
			if (hostKey === activeKey) {
				pendingHostSelection = null;
				if (
					stateNow.switchingToHostKey !== null ||
					stateNow.switchingHostId !== null ||
					pendingSwitchAbortController !== null
				) {
					get().cancelHostSwitch();
				}
				if (target) {
					get().setActiveTarget(target);
					lastTargetByHostKey.set(activeKey, target);
				}
				return;
			}
			const intendedTarget = target ?? lastTargetByHostKey.get(hostKey) ?? null;
			pendingHostSelection = intendedTarget
				? { hostKey, target: { kind: intendedTarget.kind, id: intendedTarget.id } }
				: null;
			// Preserve the outgoing active host's bots/groups & live telemetry in cache only if it was actually hydrated.
			const outgoingCache = buildActiveHostCacheEntry(stateNow);
			if (outgoingCache && stateNow.connection && outgoingCache.hostKey !== "local") {
				backgroundHostTokens.set(outgoingCache.hostKey, stateNow.connection.token);
			}
			const seedOutgoingNav =
				!applyingHistoryNav &&
				stateNow.navHistory.length === 0 &&
				stateNow.activeTarget &&
				activeKey !== "remote:unconfigured"
					? {
							navHistory: [
								{
									hostKey: activeKey,
									target: { kind: stateNow.activeTarget.kind, id: stateNow.activeTarget.id },
								},
							],
							navIndex: 0,
						}
					: null;
			set(state => ({
				switchingToHostKey: hostKey,
				...(outgoingCache
					? {
							hostRostersByKey: {
								...state.hostRostersByKey,
								[activeKey]: outgoingCache,
							},
						}
					: {}),
				...(seedOutgoingNav ?? {}),
			}));

			try {
				if (hostKey === "local") {
					await get().switchHostMode("local");
				} else if (hostKey === "local-docker") {
					await get().switchHostMode("local-docker");
				} else if (hostKey.startsWith("remote:")) {
					const savedId = hostKey.slice("remote:".length);
					await get().connectSavedRemoteHost(savedId);
				}
			} catch (err) {
				if (reqSeq === selectHostTargetSeq && pendingHostSelection?.hostKey === hostKey) {
					pendingHostSelection = null;
				}
				if (reqSeq === selectHostTargetSeq && get().switchingToHostKey === hostKey) {
					set({ switchingToHostKey: null });
				}
				if (backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
				throw err;
			}

			if (reqSeq !== selectHostTargetSeq) {
				if (backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
				return;
			}
			if (pendingHostSelection?.hostKey === hostKey) {
				pendingHostSelection = null;
			}
			if (get().switchingToHostKey === hostKey) {
				set({ switchingToHostKey: null });
			}
			const after = get();
			if (resolveActiveHostKey(after) !== hostKey) {
				if (backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
				return;
			}
			const desired = target ?? lastTargetByHostKey.get(hostKey) ?? null;
			const desiredExists = Boolean(
				desired &&
					(desired.kind === "group"
						? after.groups.some(g => g.id === desired.id)
						: after.bots.some(b => b.id === desired.id)),
			);
			const alreadySelected = Boolean(
				desired && after.activeTarget?.kind === desired.kind && after.activeTarget?.id === desired.id,
			);
			if (desired && desiredExists) {
				if (alreadySelected) {
					lastTargetByHostKey.set(hostKey, desired);
					const key = targetKey(desired);
					if (key) persistMarkRead(key);
					if (!applyingHistoryNav) {
						const navUpdate = appendNavHistory(
							{ ...stateNow, navHistory: after.navHistory, navIndex: after.navIndex },
							hostKey,
							desired,
						);
						if (navUpdate) set(navUpdate);
					}
				} else {
					after.setActiveTarget(desired);
					lastTargetByHostKey.set(hostKey, desired);
				}
			} else if (after.activeTarget && !applyingHistoryNav) {
				const navUpdate = appendNavHistory(
					{ ...stateNow, navHistory: after.navHistory, navIndex: after.navIndex },
					hostKey,
					after.activeTarget,
				);
				if (navUpdate) set(navUpdate);
			}
		},
		navigateHistory: async direction => {
			const state = get();
			const { navHistory, navIndex } = state;
			if (navHistory.length === 0) return;
			const activeKey = resolveActiveHostKey(state);
			let cursor = navIndex + direction;
			let chosen: { idx: number; entry: BotNavHistoryEntry } | null = null;
			while (cursor >= 0 && cursor < navHistory.length) {
				const candidate = navHistory[cursor]!;
				const hostReachable =
					candidate.hostKey === "local" ||
					candidate.hostKey === "local-docker" ||
					candidate.hostKey === activeKey ||
					(candidate.hostKey.startsWith("remote:") &&
						state.savedRemoteHosts.some(h => `remote:${h.id}` === candidate.hostKey));
				const targetExistsOnCurrentHost =
					candidate.hostKey !== activeKey ||
					(candidate.target.kind === "group"
						? state.groups.some(g => g.id === candidate.target.id)
						: state.bots.some(b => b.id === candidate.target.id));
				if (hostReachable && targetExistsOnCurrentHost) {
					chosen = { idx: cursor, entry: candidate };
					break;
				}
				cursor += direction;
			}
			if (!chosen) return;
			const seq = ++navHistorySeq;
			const prevNavIndex = navIndex;
			applyingHistoryNav = true;
			set({ navIndex: chosen.idx });
			try {
				if (
					get().switchingToHostKey !== null ||
					get().switchingHostId !== null ||
					pendingSwitchAbortController !== null
				) {
					get().cancelHostSwitch();
				}
				if (chosen.entry.hostKey === activeKey) {
					get().setActiveTarget(chosen.entry.target);
				} else {
					await get().selectHostTarget(chosen.entry.hostKey, chosen.entry.target);
					if (seq === navHistorySeq && resolveActiveHostKey(get()) !== chosen.entry.hostKey) {
						set({ navIndex: prevNavIndex });
					}
				}
			} catch (err) {
				if (seq === navHistorySeq) {
					set({ navIndex: prevNavIndex });
				}
				throw err;
			} finally {
				if (seq === navHistorySeq) {
					applyingHistoryNav = false;
				}
			}
		},
		updateWorkspaceSettings: async patch => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const settings = await bridge.updateWorkspaceSettings(patch);
				if (gen !== modeSwitchGeneration) return settings;
				set({ workspaceSettings: settings });
				return settings;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const supportsSuggestions = get().hasHostCapability("prompt-suggestions");
			const basePatch: Partial<BotWorkspaceSettings> =
				!get().hasHostCapability("smart-auto") && patch.defaultApprovalMode === "smart-auto"
					? { ...patch, defaultApprovalMode: "ask" as const }
					: { ...patch };
			const localSuggestionPatch =
				!supportsSuggestions && basePatch.promptSuggestionsEnabled !== undefined
					? basePatch.promptSuggestionsEnabled
					: undefined;
			if (!supportsSuggestions) {
				delete basePatch.promptSuggestionsEnabled;
			}
			if (Object.keys(basePatch).length === 0) {
				const merged: BotWorkspaceSettings = {
					...get().workspaceSettings,
					...(localSuggestionPatch !== undefined ? { promptSuggestionsEnabled: localSuggestionPatch } : {}),
				};
				set({ workspaceSettings: merged });
				return merged;
			}
			const res = await apiRequest<{ settings: BotWorkspaceSettings }>(connection, "/api/workspace-settings", {
				method: "PATCH",
				body: JSON.stringify(basePatch),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.settings;
			const merged: BotWorkspaceSettings = {
				...res.settings,
				promptSuggestionsEnabled:
					res.settings.promptSuggestionsEnabled !== undefined
						? res.settings.promptSuggestionsEnabled
						: (localSuggestionPatch ?? get().workspaceSettings.promptSuggestionsEnabled),
			};
			set({ workspaceSettings: merged });
			return merged;
		},
		remoteDeployLogs: [],
		restoreAttempted: false,

		clearError: () => set({ error: null }),

		restoreConnection: async options => {
			if (!options?.force && get().restoreAttempted) return;
			if (restorePromise) {
				await restorePromise;
				return;
			}
			const restoreGen = modeSwitchGeneration;
			restorePromise = (async () => {
				const preferred = readPreferredMode() ?? (options?.force ? get().hostMode : null);
				const canLocal = Boolean(getLocalBotsBridge());
				const shouldTryRemote = !canLocal || preferred === "remote" || preferred === "local-docker";
				if (shouldTryRemote) {
					const mode: BotHostMode = preferred === "local-docker" ? "local-docker" : "remote";
					set({
						hostMode: mode,
						connecting: true,
						connected: false,
						connectionState: "connecting",
						error: null,
					});
				} else {
					set({
						hostMode: "local",
						connecting: true,
						connected: false,
						connectionState: "connecting",
						error: null,
					});
				}
				const [stored] = await Promise.all([
					readSecureConnection(),
					shouldTryRemote && preferred !== "local-docker" ? get().loadSavedRemoteHosts() : Promise.resolve([]),
				]);
				if (restoreGen !== modeSwitchGeneration) return;

				if (shouldTryRemote) {
					const mode: BotHostMode = preferred === "local-docker" ? "local-docker" : "remote";
					const modeMatched =
						stored && (mode === "local-docker" ? stored.isLocalDocker : !stored.isLocalDocker)
							? { baseUrl: stored.baseUrl, token: stored.token }
							: null;
					if (modeMatched) {
						set({
							hostMode: mode,
							connection: modeMatched,
							connecting: true,
							connectionState: "connecting",
							connected: false,
							restoreAttempted: true,
						});
						ensureLocalSubscription();
						writeActiveHostKey(resolveActiveHostKey(get()));
						const wsOk = await connectSocket();
						if (wsOk && mode === "remote" && restoreGen === modeSwitchGeneration) {
							const activeConn = get().connection ?? modeMatched;
							linkCompanionBridgeBestEffort(activeConn.baseUrl, activeConn.token, restoreGen);
						}
						if (restoreGen === modeSwitchGeneration && backgroundObserversActive) {
							get().syncBackgroundHostObservers();
						}
						return;
					}
					if (!canLocal || preferred === "remote" || preferred === "local-docker") {
						if (canLocal) {
							ensureLocalSubscription();
						}
						set({
							hostMode: mode,
							connection: null,
							connecting: false,
							connected: false,
							connectionState: "disconnected",
							restoreAttempted: true,
						});
						if (mode === "local-docker" && canLocal) {
							void get().refreshDockerStatus();
						}
						return;
					}
				}

				set({ restoreAttempted: true });
				writeActiveHostKey("local");
				await initLocalMode();
				if (restoreGen === modeSwitchGeneration && backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
			})();
			try {
				await restorePromise;
			} finally {
				restorePromise = null;
			}
		},

		switchHostMode: async mode => {
			const switchGen = ++modeSwitchGeneration;
			lastSelfSeedSyncAt = 0;
			lastSelfSeedSyncUrl = "";
			lastSelfSeedSyncDeferred = false;
			const prevState = get();
			const outgoingCache = buildActiveHostCacheEntry(prevState);
			if (outgoingCache && prevState.connection && outgoingCache.hostKey !== "local") {
				backgroundHostTokens.set(outgoingCache.hostKey, prevState.connection.token);
			}
			if (mode === "local-docker") {
				closeBackgroundObserver("local-docker");
			}
			const deployResetPatch = cancelActiveDeployForHostSwitch(prevState.remoteDeploying);
			const { abortedUpgrade } = abortInFlightConnectionOps();
			const nextSessionEpoch = prevState.hostSessionEpoch + 1;
			writePreferredMode(mode);
			clearPhraseTimers();
			pendingUnreadDividerByTarget.clear();
			groupNotifyCooldownByGroup.clear();
			notifiedConcludedSessionIds.clear();
			clearAllPendingGroupNotifyTimers();
			failedMessageLoadTargets.clear();
			revokeAllSessionBlobUrls(prevState);
			const emptyTransient = emptyTransientHostState();
			const cachedRosterPatch = outgoingCache
				? {
						hostRostersByKey: {
							...get().hostRostersByKey,
							[outgoingCache.hostKey]: outgoingCache,
						},
					}
				: {};
			if (mode === "local") {
				writeActiveHostKey("local");
				closeSocket();
				set({
					...emptyTransient,
					...cachedRosterPatch,
					...deployResetPatch,
					hostMode: "local",
					hostSessionEpoch: nextSessionEpoch,
					connection: null,
					connected: false,
					connecting: false,
					connectionState: "disconnected",
					...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
					switchingHostId: null,
					switchingToHostKey: null,
					error: null,
				});
				await initLocalMode();
				if (switchGen === modeSwitchGeneration && backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
				return;
			}
			if (mode === "local-docker") {
				writeActiveHostKey("local-docker");
				closeSocket();
				ensureLocalSubscription();
				set({
					...emptyTransient,
					...cachedRosterPatch,
					...deployResetPatch,
					hostMode: "local-docker",
					hostSessionEpoch: nextSessionEpoch,
					connection: null,
					connected: false,
					connecting: true,
					connectionState: "connecting",
					...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
					switchingHostId: null,
					switchingToHostKey: null,
					error: null,
				});
				const [status, stored] = await Promise.all([get().refreshDockerStatus(), readSecureConnection()]);
				if (switchGen !== modeSwitchGeneration) return;
				if (status?.running && status.hostUrl) {
					if (stored?.isLocalDocker && normalizeBaseUrl(stored.baseUrl) === normalizeBaseUrl(status.hostUrl)) {
						try {
							const probed = await probeEventTicket(
								[stored.baseUrl],
								stored.token,
								getConnectionAbortSignal(),
								15_000,
								10_000,
							);
							if (switchGen !== modeSwitchGeneration) return;
							closeBackgroundObserver("local-docker");
							set({
								connection: { baseUrl: probed.baseUrl, token: stored.token },
								connecting: true,
								connected: false,
								connectionState: "connecting",
								error: null,
							});
							const wsOk = await connectSocket({
								skipOpenSync: true,
								connectTimeoutMs: 15_000,
								prefetchedTicket: probed.ticket,
							});
							if (switchGen !== modeSwitchGeneration) return;
							if (wsOk) {
								await get().sync();
								if (switchGen !== modeSwitchGeneration) return;
							}
							if (switchGen === modeSwitchGeneration && backgroundObserversActive) {
								get().syncBackgroundHostObservers();
							}
							return;
						} catch {
							if (switchGen !== modeSwitchGeneration) return;
							// Stored local-docker token is invalid/stale; fall through to pairing code.
						}
					}
					if (status.pairingCode) {
						await get().connect(status.hostUrl, status.pairingCode, "local-docker");
						return;
					}
				}
				set({
					...emptyTransient,
					connection: null,
					connected: false,
					connecting: false,
					connectionState: "disconnected",
				});
				if (switchGen === modeSwitchGeneration && backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
				return;
			}
			closeSocket();
			ensureLocalSubscription();
			set({
				...emptyTransient,
				...cachedRosterPatch,
				...deployResetPatch,
				hostMode: "remote",
				hostSessionEpoch: nextSessionEpoch,
				connection: null,
				connected: false,
				connecting: true,
				connectionState: "connecting",
				...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
				switchingHostId: null,
				switchingToHostKey: null,
				error: null,
			});
			const [stored] = await Promise.all([readSecureConnection(), get().loadSavedRemoteHosts()]);
			if (switchGen !== modeSwitchGeneration) return;
			if (stored && !stored.isLocalDocker) {
				const matchedSaved = findMatchingSavedRemoteHost(get().savedRemoteHosts, stored.baseUrl);
				closeBackgroundObserver(
					matchedSaved ? `remote:${matchedSaved.id}` : `remote:${normalizeHostUrl(stored.baseUrl)}`,
				);
				set({
					connection: { baseUrl: stored.baseUrl, token: stored.token },
					connecting: true,
					connectionState: "connecting",
					connected: false,
				});
				const wsOk = await connectSocket();
				if (wsOk && switchGen === modeSwitchGeneration) {
					const activeConn = get().connection ?? { baseUrl: stored.baseUrl, token: stored.token };
					linkCompanionBridgeBestEffort(activeConn.baseUrl, activeConn.token, switchGen);
				}
				if (switchGen === modeSwitchGeneration && backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
			} else {
				set({
					...emptyTransient,
					connection: null,
					connected: false,
					connecting: false,
					connectionState: "disconnected",
				});
				if (switchGen === modeSwitchGeneration && backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
			}
		},

		connect: async (baseUrl, pairingCode, mode = "remote", metadata) => {
			abortPendingHostSwitch();
			const hadLiveSession = get().connected && (get().hostMode === "local" || get().connection !== null);
			const switchController = typeof AbortController !== "undefined" ? new AbortController() : null;
			pendingSwitchAbortController = switchController;
			const pGen = pendingSwitchGeneration;
			const startModeGen = modeSwitchGeneration;
			const preserveUpgrade = upgradeConnectHandoff;
			upgradeConnectHandoff = false;
			const ownedByDeploy = deployConnectHandoff;
			deployConnectHandoff = false;
			let committed = false;
			let commitGen = -1;
			const normalizedUrl = normalizeBaseUrl(baseUrl);
			const pairSignal = combineAbortSignals(30_000, switchController?.signal);
			if (!hadLiveSession) {
				set({
					hostMode: mode,
					connecting: true,
					connectionState: "connecting",
					...(!preserveUpgrade && upgradingHostIsActive ? { remoteUpgradingHostId: null } : {}),
					error: null,
				});
			}
			try {
				const res = await fetch(`${normalizedUrl}/api/pair`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ code: pairingCode.trim() }),
					...(pairSignal ? { signal: pairSignal } : {}),
				});
				if (!res.ok) {
					const pairBody = await res.text();
					const parsedPairBody = tryParseJsonRecord(pairBody);
					let safeModeResult: SafeModeProbeResult | null = null;
					const pairSafeMode = parseSafeModePayload(parsedPairBody);
					if (pairSafeMode) {
						safeModeResult = {
							baseUrl: normalizedUrl,
							safeMode: pairSafeMode,
							...extractSafeModeHostMeta(parsedPairBody),
						};
					} else if (res.status !== 401 && res.status !== 403) {
						safeModeResult = await probeRemoteSafeMode([normalizedUrl], undefined, pairSignal);
					}
					if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;
					if (safeModeResult) {
						const gen = ++modeSwitchGeneration;
						committed = true;
						commitGen = gen;
						const deployResetPatch = ownedByDeploy ? {} : cancelActiveDeployForHostSwitch(get().remoteDeploying);
						if (pendingSwitchAbortController === switchController) {
							pendingSwitchAbortController = null;
						}
						const prevSafeConnectState = get();
						const outgoingCache = buildActiveHostCacheEntry(prevSafeConnectState);
						if (outgoingCache && prevSafeConnectState.connection && outgoingCache.hostKey !== "local") {
							backgroundHostTokens.set(outgoingCache.hostKey, prevSafeConnectState.connection.token);
						}
						closeBackgroundObserver(
							mode === "local-docker"
								? "local-docker"
								: `remote:${findMatchingSavedRemoteHost(prevSafeConnectState.savedRemoteHosts, normalizedUrl)?.id ?? normalizeHostUrl(normalizedUrl)}`,
						);
						const { abortedUpgrade } = abortInFlightConnectionOps({ preserveUpgrade });
						closeSocket();
						ensureLocalSubscription();
						clearPhraseTimers();
						pendingUnreadDividerByTarget.clear();
						groupNotifyCooldownByGroup.clear();
						notifiedConcludedSessionIds.clear();
						clearAllPendingGroupNotifyTimers();
						revokeAllSessionBlobUrls(prevSafeConnectState);
						set(state => ({
							...emptyTransientHostState(),
							...deployResetPatch,
							...(outgoingCache
								? { hostRostersByKey: { ...state.hostRostersByKey, [outgoingCache.hostKey]: outgoingCache } }
								: {}),
							hostMode: mode,
							hostSessionEpoch: state.hostSessionEpoch + 1,
							connection: null,
							activePairingCode: null,
							connecting: false,
							connected: false,
							connectionState: "disconnected",
							...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
							switchingHostId: null,
							switchingToHostKey: null,
							error: null,
							hostSafeMode: safeModeResult.safeMode,
							...(safeModeResult.capabilities ? { hostCapabilities: safeModeResult.capabilities } : {}),
							...(safeModeResult.hostVersion ? { hostVersion: safeModeResult.hostVersion } : {}),
							...(safeModeResult.appVersion ? { hostAppVersion: safeModeResult.appVersion } : {}),
						}));
						if (backgroundObserversActive) {
							get().syncBackgroundHostObservers();
						}
						return;
					}
					throw new Error(errorMessageFromBody(res.status, pairBody));
				}
				const data = (await res.json()) as { token: string };
				if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;

				// Commit switch atomically only after pairing succeeds.
				const gen = ++modeSwitchGeneration;
				committed = true;
				commitGen = gen;
				if (ownedByDeploy) {
					deployConnectCommitGen = gen;
				}
				const deployResetPatch = ownedByDeploy ? {} : cancelActiveDeployForHostSwitch(get().remoteDeploying);
				if (deployResetPatch.remoteDeploying === false) {
					set(deployResetPatch);
				}
				if (pendingSwitchAbortController === switchController) {
					pendingSwitchAbortController = null;
				}
				const prevConnectState = get();
				const replacedHostKey = metadata?.replaceSavedHostId ? `remote:${metadata.replaceSavedHostId}` : null;
				const outgoingCacheRaw = buildActiveHostCacheEntry(prevConnectState);
				const outgoingCache =
					outgoingCacheRaw && outgoingCacheRaw.hostKey !== replacedHostKey ? outgoingCacheRaw : null;
				if (outgoingCache && prevConnectState.connection && outgoingCache.hostKey !== "local") {
					backgroundHostTokens.set(outgoingCache.hostKey, prevConnectState.connection.token);
				}
				const targetHostKey =
					mode === "local-docker"
						? "local-docker"
						: (() => {
								const matched = findMatchingSavedRemoteHost(prevConnectState.savedRemoteHosts, normalizedUrl);
								return matched ? `remote:${matched.id}` : `remote:${normalizeHostUrl(normalizedUrl)}`;
							})();
				closeBackgroundObserver(targetHostKey);
				if (replacedHostKey) {
					closeBackgroundObserver(replacedHostKey);
					backgroundHostTokens.delete(replacedHostKey);
				}
				const { abortedUpgrade } = abortInFlightConnectionOps({ preserveUpgrade });
				closeSocket();
				ensureLocalSubscription();
				clearPhraseTimers();
				pendingUnreadDividerByTarget.clear();
				groupNotifyCooldownByGroup.clear();
				notifiedConcludedSessionIds.clear();
				clearAllPendingGroupNotifyTimers();
				revokeAllSessionBlobUrls(prevConnectState);
				const connection: BotHostConnection = { baseUrl: normalizedUrl, token: data.token };
				await writeSecureConnection({
					...connection,
					...metadata,
					saveToSavedHosts: mode === "remote",
				});
				if (gen !== modeSwitchGeneration) return;
				writePreferredMode(mode);
				set(state => {
					let nextRosters = state.hostRostersByKey;
					if (replacedHostKey && replacedHostKey in nextRosters) {
						nextRosters = { ...nextRosters };
						delete nextRosters[replacedHostKey];
					}
					if (outgoingCache) {
						nextRosters = { ...nextRosters, [outgoingCache.hostKey]: outgoingCache };
					}
					return {
						...emptyTransientHostState(),
						...(nextRosters !== state.hostRostersByKey ? { hostRostersByKey: nextRosters } : {}),
						hostMode: mode,
						hostSessionEpoch: state.hostSessionEpoch + 1,
						connection,
						activePairingCode: null,
						connecting: true,
						connected: false,
						connectionState: "connecting",
						...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
						switchingHostId: null,
						switchingToHostKey: null,
						error: null,
					};
				});
				void get()
					.loadSavedRemoteHosts()
					.then(() => {
						if (gen === modeSwitchGeneration) {
							const resolvedKey = resolveActiveHostKey(get());
							writeActiveHostKey(resolvedKey);
							closeBackgroundObserver(resolvedKey);
						}
					});
				const wsOk = await connectSocket({ skipOpenSync: true, connectTimeoutMs: 15_000 });
				if (gen !== modeSwitchGeneration) return;
				if (!wsOk) {
					if (get().hostSafeMode?.active) {
						if (backgroundObserversActive) get().syncBackgroundHostObservers();
						return;
					}
					throw new Error(get().error || translate("bots.error.notConnected"));
				}
				await get().sync();
				if (gen !== modeSwitchGeneration) return;
				if (!get().hostBootstrapLoaded) {
					closeSocket();
					if (get().hostSafeMode?.active) {
						if (backgroundObserversActive) get().syncBackgroundHostObservers();
						return;
					}
					throw new Error(get().error || translate("bots.error.notConnected"));
				}
				if (mode === "remote") {
					const activeConn = get().connection ?? connection;
					linkCompanionBridgeBestEffort(activeConn.baseUrl, activeConn.token, gen);
				}
				if (backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
			} catch (error) {
				if (committed) {
					if (commitGen !== modeSwitchGeneration) return;
					clearTimers();
					set({
						connecting: false,
						connected: false,
						connectionState: "disconnected",
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				}
				if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;
				if (!hadLiveSession) {
					set({
						connecting: false,
						connected: false,
						connectionState: "disconnected",
						error: error instanceof Error ? error.message : String(error),
					});
				}
				throw error;
			} finally {
				if (ownedByDeploy && deployConnectCommitGen === commitGen) {
					deployConnectCommitGen = null;
				}
				if (pendingSwitchAbortController === switchController) {
					pendingSwitchAbortController = null;
				}
			}
		},

		loadSavedRemoteHosts: async () => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.listSavedHosts) return get().savedRemoteHosts;
			try {
				const hosts = await store.listSavedHosts();
				set({ savedRemoteHosts: hosts });
				return hosts;
			} catch {
				return get().savedRemoteHosts;
			}
		},

		saveRemoteHostCredential: async credential => {
			const normalizedUrl = normalizeBaseUrl(credential.baseUrl);
			if (!normalizedUrl) throw new Error(translate("bots.error.enterHostUrl"));
			if (credential.replaceSavedHostId) {
				const replacedKey = `remote:${credential.replaceSavedHostId}`;
				closeBackgroundObserver(replacedKey);
				backgroundHostTokens.delete(replacedKey);
				set(state => {
					if (!(replacedKey in state.hostRostersByKey)) return {};
					const nextRosters = { ...state.hostRostersByKey };
					delete nextRosters[replacedKey];
					return { hostRostersByKey: nextRosters };
				});
			}
			await writeSecureConnection({
				...credential,
				baseUrl: normalizedUrl,
				saveToSavedHosts: credential.saveToSavedHosts ?? true,
			});
			await get().loadSavedRemoteHosts();
		},

		connectSavedRemoteHost: async id => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.selectSavedHost) throw new Error(translate("bots.error.savedHostsDesktopOnly"));

			// Probe target host without destroying an existing healthy session; commit atomically on success.
			abortPendingHostSwitch();
			const hadLiveSession = get().connected && (get().hostMode === "local" || get().connection !== null);
			const switchController = typeof AbortController !== "undefined" ? new AbortController() : null;
			pendingSwitchAbortController = switchController;
			const pGen = pendingSwitchGeneration;
			const startModeGen = modeSwitchGeneration;
			let committed = false;
			let commitGen = -1;
			set({
				switchingHostId: id,
				switchingToHostKey: `remote:${id}`,
				...(!hadLiveSession
					? { hostMode: "remote", connecting: true, connected: false, connectionState: "connecting", error: null }
					: {}),
			});

			try {
				const selected = await store.selectSavedHost(id, { commit: false });
				if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;
				if (!selected) throw new Error(translate("bots.error.savedHostCredsUnavailable"));

				const savedMeta = selected.host ?? get().savedRemoteHosts.find(h => h.id === id) ?? null;
				const candidateUrls = getSavedHostCandidateUrls(savedMeta, selected.baseUrl);
				const urlsToTry = candidateUrls.length > 0 ? candidateUrls : [normalizeBaseUrl(selected.baseUrl)];
				let probed: { baseUrl: string; ticket: string; usedFallback: boolean };
				try {
					probed = await probeEventTicket(urlsToTry, selected.token, switchController?.signal, 15_000, 10_000);
				} catch (probeErr) {
					if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;
					const apiErr = probeErr as BotApiError | undefined;
					let safeModeResult: SafeModeProbeResult | null = apiErr?.safeModeInfo
						? {
								baseUrl: apiErr.safeModeBaseUrl ?? urlsToTry[0] ?? normalizeBaseUrl(selected.baseUrl),
								safeMode: apiErr.safeModeInfo,
								...(apiErr.safeModeMeta ?? {}),
							}
						: null;
					if (
						!safeModeResult &&
						apiErr?.status !== 401 &&
						apiErr?.status !== 403 &&
						!switchController?.signal.aborted
					) {
						safeModeResult = await probeRemoteSafeMode(urlsToTry, selected.token, switchController?.signal);
					}
					if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;
					if (safeModeResult) {
						const gen = ++modeSwitchGeneration;
						committed = true;
						commitGen = gen;
						const deployResetPatch = cancelActiveDeployForHostSwitch(get().remoteDeploying);
						if (pendingSwitchAbortController === switchController) {
							pendingSwitchAbortController = null;
						}
						const prevSafeSavedState = get();
						const outgoingCache = buildActiveHostCacheEntry(prevSafeSavedState);
						if (outgoingCache && prevSafeSavedState.connection && outgoingCache.hostKey !== "local") {
							backgroundHostTokens.set(outgoingCache.hostKey, prevSafeSavedState.connection.token);
						}
						closeBackgroundObserver(`remote:${id}`);
						const { abortedUpgrade } = abortInFlightConnectionOps();
						closeSocket();
						ensureLocalSubscription();
						clearPhraseTimers();
						pendingUnreadDividerByTarget.clear();
						groupNotifyCooldownByGroup.clear();
						notifiedConcludedSessionIds.clear();
						clearAllPendingGroupNotifyTimers();
						revokeAllSessionBlobUrls(prevSafeSavedState);
						await store.selectSavedHost(id, { commit: true }).catch(() => null);
						if (gen !== modeSwitchGeneration) return;
						const safeConnection: BotHostConnection = {
							baseUrl: safeModeResult.baseUrl,
							token: selected.token,
						};
						writePreferredMode("remote");
						set(state => ({
							...emptyTransientHostState(),
							...deployResetPatch,
							...(outgoingCache
								? { hostRostersByKey: { ...state.hostRostersByKey, [outgoingCache.hostKey]: outgoingCache } }
								: {}),
							hostMode: "remote",
							hostSessionEpoch: state.hostSessionEpoch + 1,
							connection: safeConnection,
							activePairingCode: null,
							connecting: false,
							connected: false,
							connectionState: "disconnected",
							...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
							switchingHostId: null,
							switchingToHostKey: null,
							error: null,
							hostSafeMode: safeModeResult.safeMode,
							...(safeModeResult.capabilities ? { hostCapabilities: safeModeResult.capabilities } : {}),
							...(safeModeResult.hostVersion ? { hostVersion: safeModeResult.hostVersion } : {}),
							...(safeModeResult.appVersion ? { hostAppVersion: safeModeResult.appVersion } : {}),
						}));
						void get().loadSavedRemoteHosts();
						if (backgroundObserversActive) {
							get().syncBackgroundHostObservers();
						}
						return;
					}
					throw probeErr;
				}
				if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;

				// Target host is reachable & token verified — commit switch atomically!
				const gen = ++modeSwitchGeneration;
				committed = true;
				commitGen = gen;
				const deployResetPatch = cancelActiveDeployForHostSwitch(get().remoteDeploying);
				if (deployResetPatch.remoteDeploying === false) {
					set(deployResetPatch);
				}
				if (pendingSwitchAbortController === switchController) {
					pendingSwitchAbortController = null;
				}
				const prevSavedState = get();
				const outgoingCache = buildActiveHostCacheEntry(prevSavedState);
				if (outgoingCache && prevSavedState.connection && outgoingCache.hostKey !== "local") {
					backgroundHostTokens.set(outgoingCache.hostKey, prevSavedState.connection.token);
				}
				closeBackgroundObserver(`remote:${id}`);
				const { abortedUpgrade } = abortInFlightConnectionOps();
				closeSocket();
				ensureLocalSubscription();
				clearPhraseTimers();
				pendingUnreadDividerByTarget.clear();
				groupNotifyCooldownByGroup.clear();
				notifiedConcludedSessionIds.clear();
				clearAllPendingGroupNotifyTimers();
				revokeAllSessionBlobUrls(prevSavedState);
				const committedSelected = await store.selectSavedHost(id, { commit: true });
				if (gen !== modeSwitchGeneration) return;
				if (!committedSelected) throw new Error(translate("bots.error.savedHostCredsUnavailable"));

				const connection: BotHostConnection = {
					baseUrl: probed.baseUrl,
					token: selected.token,
				};
				writePreferredMode("remote");
				writeActiveHostKey(`remote:${id}`);
				set(state => ({
					...emptyTransientHostState(),
					...(outgoingCache
						? { hostRostersByKey: { ...state.hostRostersByKey, [outgoingCache.hostKey]: outgoingCache } }
						: {}),
					hostMode: "remote",
					hostSessionEpoch: state.hostSessionEpoch + 1,
					connection,
					activePairingCode: null,
					connecting: true,
					connected: false,
					connectionState: "connecting",
					...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
					switchingHostId: null,
					switchingToHostKey: null,
					error: null,
				}));
				void get().loadSavedRemoteHosts();
				const wsOk = await connectSocket({
					skipOpenSync: true,
					connectTimeoutMs: 15_000,
					prefetchedTicket: probed.ticket,
				});
				if (gen !== modeSwitchGeneration) return;
				if (!wsOk) {
					if (get().hostSafeMode?.active) {
						if (backgroundObserversActive) get().syncBackgroundHostObservers();
						return;
					}
					throw new Error(get().error || translate("bots.error.notConnected"));
				}
				await get().sync();
				if (gen !== modeSwitchGeneration) return;
				if (!get().hostBootstrapLoaded) {
					closeSocket();
					if (get().hostSafeMode?.active) {
						if (backgroundObserversActive) get().syncBackgroundHostObservers();
						return;
					}
					throw new Error(get().error || translate("bots.error.notConnected"));
				}
				const activeConn = get().connection ?? connection;
				linkCompanionBridgeBestEffort(activeConn.baseUrl, activeConn.token, gen);
				if (backgroundObserversActive) {
					get().syncBackgroundHostObservers();
				}
			} catch (error) {
				if (committed) {
					if (commitGen !== modeSwitchGeneration) return;
					clearTimers();
					set({
						connecting: false,
						connected: false,
						connectionState: "disconnected",
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				}
				if (pGen !== pendingSwitchGeneration || startModeGen !== modeSwitchGeneration) return;
				if (!hadLiveSession) {
					set({
						connecting: false,
						connected: false,
						connectionState: "disconnected",
						error: error instanceof Error ? error.message : String(error),
					});
				}
				throw error;
			} finally {
				if (pendingSwitchAbortController === switchController) {
					pendingSwitchAbortController = null;
				}
				if (get().switchingHostId === id) {
					set(state => ({
						switchingHostId: null,
						...(state.switchingToHostKey === `remote:${id}` ? { switchingToHostKey: null } : {}),
					}));
				}
			}
		},

		cancelHostSwitch: () => {
			selectHostTargetSeq += 1;
			pendingHostSelection = null;
			abortPendingHostSwitch();
			set(state => ({
				switchingHostId: null,
				switchingToHostKey: null,
				...(state.connecting && !state.connected
					? { connecting: false, connectionState: state.connection ? "reconnecting" : "disconnected" }
					: {}),
			}));
			if (backgroundObserversActive) {
				get().syncBackgroundHostObservers();
			}
		},

		updateSavedRemoteHost: async (id, patch) => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.updateSavedHost) return get().savedRemoteHosts;
			const prevHost = get().savedRemoteHosts.find(h => h.id === id);
			const updated = await store.updateSavedHost(id, patch);
			const nextHost = updated.find(h => h.id === id);
			const patchRecord = patch as Record<string, unknown>;
			const prevRecord = prevHost as Record<string, unknown> | undefined;
			const nextRecord = nextHost as Record<string, unknown> | undefined;
			const endpointChanged = SAVED_HOST_ENDPOINT_PATCH_KEYS.some(field => {
				if (field in patchRecord && patchRecord[field] !== undefined) {
					if (!prevRecord) return true;
					return prevRecord[field] !== patchRecord[field];
				}
				if (prevRecord && nextRecord && prevRecord[field] !== nextRecord[field]) {
					return true;
				}
				return false;
			});
			const key = `remote:${id}`;
			if (endpointChanged) {
				backgroundHostTokens.delete(key);
				closeBackgroundObserver(key);
				set(state => {
					const existing = state.hostRostersByKey[key];
					if (!existing) return { savedRemoteHosts: updated };
					return {
						savedRemoteHosts: updated,
						hostRostersByKey: {
							...state.hostRostersByKey,
							[key]: {
								...existing,
								resolvedBaseUrl: null,
							},
						},
					};
				});
				if (backgroundObserversActive) {
					void get()
						.loadAllHostRosters({ hostKey: key })
						.catch(() => undefined);
				}
			} else {
				set({ savedRemoteHosts: updated });
			}
			return updated;
		},

		removeSavedRemoteHost: async id => {
			const store = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (!store?.removeSavedHost) return;
			const target = get().savedRemoteHosts.find(h => h.id === id);
			let companionStatusSnap = get().companionLocalStatus;
			if (!companionStatusSnap?.remoteUrl && !(companionStatusSnap?.peers && companionStatusSnap.peers.length > 0)) {
				const bridge = getLocalBotsBridge();
				const statusReader = bridge?.getCompanionStatus ?? bridge?.getCompanionBridgeStatus;
				if (typeof statusReader === "function") {
					try {
						companionStatusSnap = unwrapCompanionLocalStatus(await statusReader());
					} catch {
						companionStatusSnap = null;
					}
				}
			}
			const candidateCompanionUrls = [
				...(companionStatusSnap?.peers?.map(p => p.remoteUrl) ?? []),
				...(companionStatusSnap?.remoteUrl ? [companionStatusSnap.remoteUrl] : []),
			];
			const remaining = await store.removeSavedHost(id);
			const removedKey = `remote:${id}`;
			closeBackgroundObserver(removedKey);
			backgroundHostTokens.delete(removedKey);
			hostRosterReqSeqByKey.delete(removedKey);
			lastTargetByHostKey.delete(removedKey);
			set(state => {
				const nextRosters = { ...state.hostRostersByKey };
				delete nextRosters[removedKey];
				const nextCrossCalls = state.crossCallLinks.filter(link => {
					const remove = link.fromHostKey === removedKey || link.toHostKey === removedKey;
					if (remove) clearCrossCallTimers(link.id);
					return !remove;
				});
				return {
					savedRemoteHosts: remaining,
					hostRostersByKey: nextRosters,
					crossCallLinks: nextCrossCalls,
				};
			});
			if (get().switchingHostId === id) {
				get().cancelHostSwitch();
			}
			if (get().remoteUpgradingHostId === id) {
				get().cancelRemoteUpgrade();
			}
			const matchedCompanionUrl = target
				? candidateCompanionUrls.find(url => {
						const norm = normalizeCompanionRemoteUrlForMatch(url);
						return Boolean(norm && matchesSavedRemoteHost(target, norm));
					})
				: undefined;
			if (matchedCompanionUrl) {
				const isMultiPeer = (companionStatusSnap?.peers?.length ?? 0) > 1;
				await get()
					.disconnectCompanionBridge(isMultiPeer ? matchedCompanionUrl : undefined)
					.catch(() => undefined);
			}
			if (target && matchesSavedRemoteHost(target, get().connection?.baseUrl)) {
				get().disconnect();
			}
		},

		disconnect: () => {
			const prevState = get();
			const prevConnection = prevState.connection;
			const disconnectedHostKey = resolveActiveHostKey(prevState);
			const rawOutgoingCache = buildActiveHostCacheEntry(prevState);
			const outgoingCache = rawOutgoingCache
				? {
						...rawOutgoingCache,
						status: "offline" as const,
						latencyMs: null,
					}
				: null;
			const prevSavedHost = prevConnection
				? findMatchingSavedRemoteHost(prevState.savedRemoteHosts, prevConnection.baseUrl)
				: undefined;
			const prevCompanionSnap = prevState.companionLocalStatus;
			const prevCompanionUrls = [
				...(prevCompanionSnap?.peers?.map(p => p.remoteUrl) ?? []),
				...(prevCompanionSnap?.remoteUrl ? [prevCompanionSnap.remoteUrl] : []),
			];
			pendingHostSelection = null;
			modeSwitchGeneration += 1;
			const disconnectGen = modeSwitchGeneration;
			lastSelfSeedSyncAt = 0;
			lastSelfSeedSyncUrl = "";
			lastSelfSeedSyncDeferred = false;
			const deployResetPatch = cancelActiveDeployForHostSwitch(prevState.remoteDeploying);
			const { abortedUpgrade } = abortInFlightConnectionOps();
			const keepBackgroundAlive = backgroundObserversActive;
			if (keepBackgroundAlive) {
				if (disconnectedHostKey !== "local" && disconnectedHostKey !== "remote:unconfigured") {
					backgroundHostTokens.delete(disconnectedHostKey);
					closeBackgroundObserver(disconnectedHostKey);
				}
			} else {
				closeAllBackgroundObservers();
				backgroundHostTokens.clear();
				seenBgUnreadIdsByHost.clear();
				clearCrossCallTimers();
			}
			closeSocket();
			if (!keepBackgroundAlive || !getLocalBotsBridge()) {
				teardownLocalSubscription();
			}
			clearPhraseTimers();
			pendingUnreadDividerByTarget.clear();
			groupNotifyCooldownByGroup.clear();
			notifiedConcludedSessionIds.clear();
			clearAllPendingGroupNotifyTimers();
			failedMessageLoadTargets.clear();
			revokeAllSessionBlobUrls(prevState);
			void clearSecureConnection();
			set(state => {
				let nextCrossCalls: BotCrossCallLink[];
				if (!keepBackgroundAlive) {
					nextCrossCalls = [];
				} else if (disconnectedHostKey !== "remote:unconfigured") {
					nextCrossCalls = state.crossCallLinks.filter(link => {
						const drop = link.fromHostKey === disconnectedHostKey || link.toHostKey === disconnectedHostKey;
						if (drop) clearCrossCallTimers(link.id);
						return !drop;
					});
				} else {
					nextCrossCalls = state.crossCallLinks;
				}
				return {
					...emptyTransientHostState(),
					crossCallLinks: nextCrossCalls,
					...(outgoingCache
						? { hostRostersByKey: { ...state.hostRostersByKey, [outgoingCache.hostKey]: outgoingCache } }
						: {}),
					...deployResetPatch,
					hostSessionEpoch: state.hostSessionEpoch + 1,
					connection: null,
					activePairingCode: null,
					connectionState: "disconnected",
					connected: false,
					connecting: false,
					...(abortedUpgrade ? { remoteUpgradingHostId: null } : {}),
					switchingHostId: null,
					switchingToHostKey: null,
					error: null,
					restoreAttempted: false,
				};
			});
			if (keepBackgroundAlive) {
				get().syncBackgroundHostObservers();
			}
			if (prevConnection) {
				const prevNormalizedConnUrl = normalizeCompanionRemoteUrlForMatch(prevConnection.baseUrl);
				const companionMatchesDisconnectedHost = (companionUrl: string | null): boolean => {
					const normalizedCompanionUrl = normalizeCompanionRemoteUrlForMatch(companionUrl);
					if (!normalizedCompanionUrl) return false;
					if (prevNormalizedConnUrl && normalizedCompanionUrl === prevNormalizedConnUrl) return true;
					if (prevSavedHost && matchesSavedRemoteHost(prevSavedHost, normalizedCompanionUrl)) return true;
					return false;
				};
				if (prevCompanionUrls.length > 0) {
					const matchedUrl = prevCompanionUrls.find(u => companionMatchesDisconnectedHost(u));
					if (matchedUrl) {
						const isMultiPeer = (prevCompanionSnap?.peers?.length ?? 0) > 1;
						void get()
							.disconnectCompanionBridge(isMultiPeer ? matchedUrl : undefined)
							.catch(() => undefined);
					}
				} else {
					const bridge = getLocalBotsBridge();
					const statusReader = bridge?.getCompanionStatus ?? bridge?.getCompanionBridgeStatus;
					if (typeof statusReader === "function") {
						void (async () => {
							try {
								const liveSnap = unwrapCompanionLocalStatus(await statusReader());
								if (disconnectGen !== modeSwitchGeneration) return;
								const liveUrls = [
									...(liveSnap?.peers?.map(p => p.remoteUrl) ?? []),
									...(liveSnap?.remoteUrl ? [liveSnap.remoteUrl] : []),
								];
								const matchedUrl = liveUrls.find(u => companionMatchesDisconnectedHost(u));
								if (matchedUrl) {
									const isMultiPeer = (liveSnap?.peers?.length ?? 0) > 1;
									await get()
										.disconnectCompanionBridge(isMultiPeer ? matchedUrl : undefined)
										.catch(() => undefined);
								}
							} catch {
								// best-effort companion status probe on disconnect
							}
						})();
					}
				}
			}
		},

		sync: async () => {
			const gen = modeSwitchGeneration;
			const reqSyncEpoch = syncEpoch;
			if (syncPromise && syncPromiseGen === gen) {
				if (syncPromiseEpoch !== reqSyncEpoch) {
					trailingSyncPending = true;
				}
				await syncPromise;
				if (!trailingSyncPending || gen !== modeSwitchGeneration) return;
			}
			trailingSyncPending = false;
			syncPromiseGen = gen;
			syncPromiseEpoch = syncEpoch;
			const currentSync = (async () => {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get())) {
					if (!bridge) {
						set({
							connected: false,
							connecting: false,
							connectionState: "disconnected",
						});
						return;
					}
					ensureLocalSubscription();
					try {
						const data = await bridge.bootstrap();
						if (gen !== modeSwitchGeneration) return;
						flushPendingDeltas();
						const patch = applyBootstrapSnapshot(get(), data, "local");
						set({
							...patch,
							connected: true,
							connecting: false,
							connectionState: "connected",
							hostSafeMode: null,
							error: null,
						});
						const target = patch.activeTarget ?? get().activeTarget;
						if (target?.kind === "bot") {
							await get().loadMessages(target.id);
						} else if (target?.kind === "group") {
							await get().loadGroupMessages(target.id);
						}
					} catch (error) {
						if (gen !== modeSwitchGeneration) return;
						set({
							connecting: false,
							...(!get().hostBootstrapLoaded
								? { connected: false, connectionState: "disconnected" as const }
								: {}),
							error: error instanceof Error ? error.message : String(error),
						});
					}
					return;
				}
				const connection = get().connection;
				if (!connection) return;
				lastSyncFailed = false;
				const matchedSavedForSync =
					get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl)
						: undefined;
				const syncCandidateUrls = getSavedHostCandidateUrls(matchedSavedForSync, connection.baseUrl);
				try {
					const data = await apiRequest<BotBootstrapSnapshot>(connection, "/api/bootstrap", {
						timeoutMs: 30_000,
						alternateBaseUrls: syncCandidateUrls,
					});
					if (gen !== modeSwitchGeneration || get().connection !== connection) return;
					const bootstrapSafeMode = parseSafeModePayload(data);
					if (bootstrapSafeMode) {
						closeSocket();
						const rawMeta = extractSafeModeHostMeta(isPlainRecord(data) ? data : null);
						set({
							connected: false,
							connecting: false,
							connectionState: "disconnected",
							reconnectingSince: null,
							error: null,
							hostSafeMode: bootstrapSafeMode,
							...(rawMeta.capabilities ? { hostCapabilities: rawMeta.capabilities } : {}),
							...(rawMeta.hostVersion ? { hostVersion: rawMeta.hostVersion } : {}),
							...(rawMeta.appVersion ? { hostAppVersion: rawMeta.appVersion } : {}),
						});
						return;
					}
					if (typeof data.latestSeq === "number" && data.latestSeq > lastEventSeq) {
						lastEventSeq = data.latestSeq;
					}
					flushPendingDeltas();
					const patch = applyBootstrapSnapshot(get(), data);
					lastSyncFailed = false;
					set({
						...patch,
						connected: true,
						connecting: false,
						connectionState: "connected",
						reconnectingSince: null,
						hostSafeMode: null,
						error: null,
					});
					if (get().hostMode === "remote") {
						const matched = findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl);
						const detectedBackend = data.hostBackend ?? null;
						const detectedVersion = data.hostVersion ?? null;
						const detectedAppVersion =
							typeof data.appVersion === "string" && data.appVersion.trim() ? data.appVersion.trim() : null;
						const detectedGitCommit =
							typeof data.gitCommit === "string" && data.gitCommit.trim() ? data.gitCommit.trim() : null;
						if (matched) {
							const metaPatch: UpdateSavedRemoteHostPatch = {};
							if (detectedBackend && matched.backend !== detectedBackend) metaPatch.backend = detectedBackend;
							if (detectedVersion && matched.hostVersion !== detectedVersion) {
								metaPatch.hostVersion = detectedVersion;
							}
							if (detectedAppVersion !== (matched.appVersion ?? null)) {
								metaPatch.appVersion = detectedAppVersion;
							}
							if (detectedGitCommit !== (matched.gitCommit ?? null)) {
								metaPatch.gitCommit = detectedGitCommit;
							}
							if (Object.keys(metaPatch).length > 0) {
								void get()
									.updateSavedRemoteHost(matched.id, metaPatch)
									.catch(() => undefined);
							}
						}
					}
					const target = patch.activeTarget ?? get().activeTarget;
					if (target?.kind === "bot") {
						const activeThreadId = get().activeThreadIdByBot[target.id];
						await Promise.all([
							get().loadMessages(target.id),
							...(activeThreadId
								? [
										get()
											.loadThreadMessages(target.id, activeThreadId)
											.catch(() => undefined),
									]
								: []),
							get()
								.refreshComputer(target.id)
								.catch(() => undefined),
						]);
					} else if (target?.kind === "group") {
						await get().loadGroupMessages(target.id);
					}
					if (
						gen === modeSwitchGeneration &&
						get().connection === connection &&
						get().hasHostCapability("model-catalog-sync") &&
						typeof window !== "undefined" &&
						typeof window.omp?.bots?.exportModelAuthSeed === "function"
					) {
						void get()
							.syncModelCatalogToRemote({ silent: true })
							.catch(() => undefined);
					}
				} catch (error) {
					if (gen !== modeSwitchGeneration) return;
					const apiErr = error as BotApiError | undefined;
					let safeModeResult: SafeModeProbeResult | null = apiErr?.safeModeInfo
						? {
								baseUrl: apiErr.safeModeBaseUrl ?? connection.baseUrl,
								safeMode: apiErr.safeModeInfo,
								...(apiErr.safeModeMeta ?? {}),
							}
						: null;
					if (!safeModeResult && apiErr?.status === 503) {
						safeModeResult = await probeRemoteSafeMode(
							[connection.baseUrl],
							connection.token,
							getConnectionAbortSignal(),
						);
						if (gen !== modeSwitchGeneration || get().connection !== connection) return;
					}
					if (safeModeResult) {
						closeSocket();
						set({
							connected: false,
							connecting: false,
							connectionState: "disconnected",
							error: null,
							hostSafeMode: safeModeResult.safeMode,
							...(safeModeResult.capabilities ? { hostCapabilities: safeModeResult.capabilities } : {}),
							...(safeModeResult.hostVersion ? { hostVersion: safeModeResult.hostVersion } : {}),
							...(safeModeResult.appVersion ? { hostAppVersion: safeModeResult.appVersion } : {}),
						});
						return;
					}
					lastSyncFailed = true;
					set({ error: error instanceof Error ? error.message : String(error) });
				}
			})();
			syncPromise = currentSync;
			try {
				await currentSync;
			} finally {
				if (syncPromise === currentSync) {
					syncPromise = null;
					syncPromiseGen = -1;
					syncPromiseEpoch = -1;
				}
			}
			if (trailingSyncPending && gen === modeSwitchGeneration) {
				trailingSyncPending = false;
				await get().sync();
			}
		},

		refresh: () => get().sync(),

		reconnectNow: async () => {
			if (!isRemoteTransport(get())) {
				await get().sync();
				return;
			}
			const connection = get().connection;
			if (!connection) {
				await get().restoreConnection({ force: true });
				return;
			}
			reconnectAttempts = 0;
			clearTimers();
			clearDeltaBuffer();
			// Preserve `lastEventSeq` so the reconnecting socket replays missed events immediately via
			// `?afterSeq=`, AND force a reconciled post-open `sync()` so nothing is ever skipped.
			set({ connecting: true, connectionState: "connecting", error: null });
			await connectSocket({ forceSyncOnOpen: true });
		},

		setActiveBotId: setActiveBotInternal,
		setActiveBot: setActiveBotInternal,

		setActiveTarget: target => {
			const normalizedTarget: BotTarget | null = target ? { kind: target.kind, id: target.id } : null;
			const key = targetKey(normalizedTarget);
			if (normalizedTarget?.kind === "group") {
				clearPendingGroupNotifyTimer(normalizedTarget.id);
			}
			let persistedReadAt: number | undefined;
			set(state => {
				const nextUnread = { ...state.unreadCounts };
				const nextFailed = { ...state.failedAttention };
				const nextDividers = { ...state.unreadDividerMessageIdByTarget };
				const nextSummaries = { ...state.targetSummaries };
				if (key && normalizedTarget) {
					const unreadCount = state.unreadCounts[key] ?? 0;
					const summary = state.targetSummaries[key];
					const summaryReadAt = summary?.lastReadAt ?? null;
					const isLoaded =
						normalizedTarget.kind === "bot"
							? Boolean(state.messagesLoadedByBot[normalizedTarget.id])
							: Boolean(state.groupMessagesLoaded[normalizedTarget.id]);
					const pendingForKey = pendingUnreadDividerByTarget.get(key);
					if (unreadCount > 0 || pendingForKey) {
						const effectiveUnreadCount = unreadCount > 0 ? unreadCount : (pendingForKey?.unreadCount ?? 0);
						const effectiveReadAt =
							unreadCount > 0 ? summaryReadAt : (pendingForKey?.lastReadAt ?? summaryReadAt);
						if (isLoaded) {
							pendingUnreadDividerByTarget.delete(key);
							if (normalizedTarget.kind === "bot") {
								const list = (state.messages[normalizedTarget.id] ?? []).filter(
									m => m.role === "assistant" && !isHiddenBotStubMessage(m),
								);
								const firstUnread =
									effectiveReadAt !== null
										? list.find(m => m.createdAt > effectiveReadAt)
										: list[Math.max(0, list.length - effectiveUnreadCount)];
								if (firstUnread) nextDividers[key] = firstUnread.id;
							} else {
								const allGroupMsgs = state.groupMessages[normalizedTarget.id] ?? [];
								const list = allGroupMsgs.filter(m =>
									shouldCountGroupMessageUnread(m, null, {
										groupSessions: state.groupSessions,
										runs: state.runs,
										routines: state.routines,
									}),
								);
								const firstUnread =
									effectiveReadAt !== null
										? list.find(m =>
												shouldCountGroupMessageUnread(m, effectiveReadAt, {
													groupSessions: state.groupSessions,
													runs: state.runs,
													routines: state.routines,
												}),
											)
										: list[Math.max(0, list.length - effectiveUnreadCount)];
								if (firstUnread) nextDividers[key] = firstUnread.id;
							}
						} else if (unreadCount > 0) {
							pendingUnreadDividerByTarget.set(key, { lastReadAt: summaryReadAt, unreadCount });
						}
					} else if (state.activeTarget && targetKey(state.activeTarget) !== key) {
						delete nextDividers[key];
					}
					delete nextUnread[key];
					delete nextFailed[key];
					const latestKnownTs =
						normalizedTarget.kind === "bot"
							? (state.messages[normalizedTarget.id]?.at(-1)?.createdAt ?? summary?.lastMessageAt ?? 0)
							: (state.groupMessages[normalizedTarget.id]?.at(-1)?.createdAt ?? summary?.lastMessageAt ?? 0);
					const nextReadAt = Math.max(summary?.lastReadAt ?? 0, latestKnownTs, Date.now());
					persistedReadAt = nextReadAt;
					nextSummaries[key] = {
						lastMessageAt: summary?.lastMessageAt ?? (latestKnownTs || null),
						lastPreview: summary?.lastPreview ?? null,
						unreadCount: 0,
						lastReadAt: nextReadAt,
					};
				}
				const navUpdate = normalizedTarget
					? appendNavHistory(state, resolveActiveHostKey(state), normalizedTarget)
					: null;
				return {
					activeTarget: normalizedTarget,
					activeBotId: normalizedTarget?.kind === "bot" ? normalizedTarget.id : state.activeBotId,
					unreadCounts: nextUnread,
					failedAttention: nextFailed,
					unreadDividerMessageIdByTarget: nextDividers,
					targetSummaries: nextSummaries,
					...(navUpdate ?? {}),
				};
			});
			if (key) persistMarkRead(key, persistedReadAt);
			if (normalizedTarget?.kind === "bot") {
				void get().loadMessages(normalizedTarget.id);
				void get()
					.refreshComputer(normalizedTarget.id)
					.catch(() => undefined);
			} else if (normalizedTarget?.kind === "group") {
				void get().loadGroupMessages(normalizedTarget.id);
			}
		},

		dismissPromptSuggestion: botId => {
			set(state => {
				if (!(botId in state.promptSuggestionsByBot) || state.promptSuggestionsByBot[botId] === null) {
					return {};
				}
				return {
					promptSuggestionsByBot: {
						...state.promptSuggestionsByBot,
						[botId]: null,
					},
				};
			});
		},

		askBotAside: async (botId, question) => {
			const trimmed = question.trim();
			if (!trimmed) throw new Error(translate("bots.error.generic"));
			const gen = modeSwitchGeneration;
			const botResetGen = asideBotResetGen.get(botId) ?? 0;
			const activeThreadId = get().activeThreadIdByBot[botId] ?? null;
			const scopeKey = asideScopeKey(botId, activeThreadId);
			const reqGen = bumpAsideScopeGen(scopeKey);
			const bridge = getLocalBotsBridge();
			const cancelOrphanAside = (asideId: string, conn: BotHostConnection | null) => {
				if (conn) {
					void apiRequest(conn, `/api/bots/${botId}/aside/cancel`, {
						method: "POST",
						body: JSON.stringify({ asideId }),
					}).catch(() => undefined);
				} else if (bridge) {
					void bridge.cancelAside?.(botId, asideId)?.catch(() => undefined);
				}
			};
			const commitAsideResult = (aside: BotAsideSnapshot, conn: BotHostConnection | null) => {
				if (gen !== modeSwitchGeneration || (conn !== null && get().connection !== conn)) {
					return;
				}
				const staleOrDismissed =
					(asideBotResetGen.get(botId) ?? 0) !== botResetGen ||
					asideRequestGenByScope.get(scopeKey) !== reqGen ||
					Boolean(dismissedAsideIdsByBot.get(botId)?.has(aside.id));
				if (staleOrDismissed) {
					recordDismissedAsideId(botId, aside.id);
					if (aside.status === "running") {
						cancelOrphanAside(aside.id, conn);
					}
					return;
				}
				asideScopeById.set(aside.id, scopeKey);
				asideCacheByScope.set(scopeKey, aside);
				if ((get().activeThreadIdByBot[botId] ?? null) === activeThreadId) {
					set(state => ({ asideByBot: { ...state.asideByBot, [botId]: aside } }));
				}
			};
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.askAside !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				const aside = await bridge.askAside(botId, trimmed, activeThreadId);
				commitAsideResult(aside, null);
				return aside;
			}
			const stateNow = get();
			const connection = stateNow.connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			if (!stateNow.hostCapabilities.includes("bot-aside")) {
				throw new Error("This remote host does not support side questions (/btw). Upgrade the host to enable it.");
			}
			const res = await apiRequest<{ ok: boolean; aside: BotAsideSnapshot }>(
				connection,
				`/api/bots/${botId}/aside`,
				{
					method: "POST",
					body: JSON.stringify({ question: trimmed, ...(activeThreadId ? { threadId: activeThreadId } : {}) }),
				},
			);
			commitAsideResult(res.aside, connection);
			return res.aside;
		},

		cancelBotAside: async botId => {
			const cur = get().asideByBot[botId];
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.cancelAside?.(botId, cur?.id);
				return;
			}
			const connection = get().connection;
			if (!connection) return;
			await apiRequest(connection, `/api/bots/${botId}/aside/cancel`, {
				method: "POST",
				body: JSON.stringify(cur?.id ? { asideId: cur.id } : {}),
			}).catch(() => undefined);
		},

		clearBotAside: botId => {
			const stateNow = get();
			const cur = stateNow.asideByBot[botId];
			const activeThreadId = stateNow.activeThreadIdByBot[botId] ?? null;
			const scopeKey = asideScopeKey(botId, activeThreadId);
			bumpAsideScopeGen(scopeKey);
			asideCacheByScope.delete(scopeKey);
			if (cur?.id) {
				recordDismissedAsideId(botId, cur.id);
			}
			if (cur?.status === "running") {
				void get().cancelBotAside(botId);
			}
			set(state => {
				if (!(botId in state.asideByBot)) return {};
				const next = { ...state.asideByBot };
				delete next[botId];
				return { asideByBot: next };
			});
		},

		promoteAsideToChat: async (botId, options) => {
			const aside = get().asideByBot[botId];
			if (!aside) return { ok: false, error: "No active side question to promote." };
			const gen = modeSwitchGeneration;
			const activeThreadId = get().activeThreadIdByBot[botId] ?? null;
			const promotedPrompt = aside.answer.trim()
				? `${aside.question}\n\n> [Side-question context]\n> ${aside.answer.trim().replace(/\n+/g, "\n> ")}`
				: aside.question;
			try {
				if (options?.groupId) {
					await get().sendGroupMessage(options.groupId, promotedPrompt);
				} else {
					await get().sendMessage(botId, promotedPrompt, undefined, activeThreadId);
				}
				if (gen === modeSwitchGeneration && get().asideByBot[botId]?.id === aside.id) {
					get().clearBotAside(botId);
				}
				return { ok: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, error: message };
			}
		},

		loadThreadMessages: async (botId, threadId) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let msgs: BotMessage[] = [];
			let connectionForBridge: BotHostConnection | null = null;
			let candidateUrls: string[] | undefined;
			if (!isRemoteTransport(get()) && bridge) {
				msgs = await bridge.loadMessages(botId, { limit: MESSAGE_PAGE_SIZE, threadId });
			} else {
				const connection = get().connection;
				if (!connection) return;
				connectionForBridge = connection;
				const matchedSaved =
					get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl)
						: undefined;
				candidateUrls = getSavedHostCandidateUrls(matchedSaved, connection.baseUrl);
				const res = await apiRequest<{ messages: BotMessage[] }>(
					connection,
					`/api/bots/${botId}/messages?limit=${MESSAGE_PAGE_SIZE}&threadId=${encodeURIComponent(threadId)}`,
					{ alternateBaseUrls: candidateUrls },
				);
				if (gen !== modeSwitchGeneration || get().connection !== connection) return;
				msgs = res.messages ?? [];
			}
			if (gen !== modeSwitchGeneration) return;
			const initialPrevThread = get().threadMessages[threadId] ?? [];
			const threadGap = hasMessageWindowGap(initialPrevThread, msgs, MESSAGE_PAGE_SIZE);
			let bridgedThreadMsgs = msgs;
			let unbridgedThreadGap = false;
			if (threadGap.hasGap) {
				const seenBridgeIds = new Set(msgs.map(m => m.id));
				let cursor = threadGap.incomingEarliestCreatedAt;
				let inclusiveCursor = true;
				let bridgedFully = false;
				for (let pageIdx = 0; pageIdx < MAX_GAP_BRIDGE_PAGES; pageIdx += 1) {
					const queryBefore = inclusiveCursor ? cursor + 1 : cursor;
					let olderPage: BotMessage[];
					try {
						if (!isRemoteTransport(get()) && bridge) {
							olderPage = await bridge.loadMessages(botId, {
								limit: MESSAGE_PAGE_SIZE,
								beforeCreatedAt: queryBefore,
								threadId,
							});
						} else if (connectionForBridge) {
							const pageRes = await apiRequest<{ messages: BotMessage[] }>(
								connectionForBridge,
								`/api/bots/${botId}/messages?limit=${MESSAGE_PAGE_SIZE}&threadId=${encodeURIComponent(threadId)}&before=${encodeURIComponent(String(queryBefore))}`,
								{ alternateBaseUrls: candidateUrls },
							);
							olderPage = pageRes.messages ?? [];
						} else {
							break;
						}
					} catch {
						break;
					}
					if (gen !== modeSwitchGeneration || (connectionForBridge && get().connection !== connectionForBridge)) {
						return;
					}
					const uniquePage = olderPage.filter(m => !seenBridgeIds.has(m.id));
					for (const m of uniquePage) seenBridgeIds.add(m.id);
					if (uniquePage.length > 0) {
						bridgedThreadMsgs = [...uniquePage, ...bridgedThreadMsgs];
					}
					let pageEarliest = Number.POSITIVE_INFINITY;
					let overlapped = false;
					for (const m of olderPage) {
						if (threadGap.olderExistingIds.has(m.id)) overlapped = true;
						if (m.createdAt < pageEarliest) pageEarliest = m.createdAt;
					}
					if (
						overlapped ||
						olderPage.length < MESSAGE_PAGE_SIZE ||
						(Number.isFinite(pageEarliest) && pageEarliest <= threadGap.prevLatestCreatedAt)
					) {
						bridgedFully = true;
						break;
					}
					if (Number.isFinite(pageEarliest) && pageEarliest < cursor) {
						cursor = pageEarliest;
						inclusiveCursor = true;
					} else if (inclusiveCursor) {
						inclusiveCursor = false;
					} else {
						break;
					}
				}
				unbridgedThreadGap = !bridgedFully;
			}
			set(state => {
				const prevList = state.threadMessages[threadId] ?? [];
				const botKey = `bot:${botId}`;
				let merged: BotMessage[];
				if (unbridgedThreadGap && bridgedThreadMsgs.length > 0) {
					let bridgedEarliest = Number.POSITIVE_INFINITY;
					for (const m of bridgedThreadMsgs) {
						if (m.createdAt < bridgedEarliest) bridgedEarliest = m.createdAt;
					}
					const retained = prevList.filter(m => m.id.startsWith("optimistic:") || m.createdAt >= bridgedEarliest);
					const droppedPreGap = prevList.filter(
						m => !m.id.startsWith("optimistic:") && m.createdAt < bridgedEarliest,
					);
					merged = mergeMessages(retained, bridgedThreadMsgs);
					if (droppedPreGap.length > 0) {
						const keepUrls = collectBlobUrls(merged, state.draftsByTarget[botKey]?.attachments);
						for (const dropped of droppedPreGap) revokeBlobUrls(dropped.attachments, keepUrls);
					}
				} else if (bridgedThreadMsgs.length === 0) {
					const retained = prevList.filter(m => m.id.startsWith("optimistic:"));
					const removed = prevList.filter(m => !m.id.startsWith("optimistic:"));
					if (removed.length > 0) {
						const keepUrls = collectBlobUrls(retained, state.draftsByTarget[botKey]?.attachments);
						for (const dropped of removed) revokeBlobUrls(dropped.attachments, keepUrls);
					}
					merged = retained;
				} else {
					merged = mergeMessages(prevList, bridgedThreadMsgs);
				}
				const remainingIds = new Set(merged.map(m => m.id));
				let nextOptimisticQueued = state.optimisticQueuedIds;
				for (const msg of prevList) {
					if (msg.id.startsWith("optimistic:") && !remainingIds.has(msg.id) && msg.id in nextOptimisticQueued) {
						if (nextOptimisticQueued === state.optimisticQueuedIds) {
							nextOptimisticQueued = { ...state.optimisticQueuedIds };
						}
						delete nextOptimisticQueued[msg.id];
					}
				}
				const prevHasMore = state.hasMoreMessagesByThread[threadId];
				const nextHasMore = unbridgedThreadGap
					? true
					: bridgedThreadMsgs.length === 0
						? false
						: prevHasMore === false
							? false
							: msgs.length >= MESSAGE_PAGE_SIZE;
				const reconciled = reconcileUncertainSendsByIds(
					state,
					botKey,
					bridgedThreadMsgs
						.filter(m => m.role === "user" && typeof m.clientMessageId === "string")
						.map(m => m.clientMessageId!),
				);
				return {
					threadMessages: {
						...state.threadMessages,
						[threadId]: merged,
					},
					...(nextOptimisticQueued !== state.optimisticQueuedIds
						? { optimisticQueuedIds: nextOptimisticQueued }
						: {}),
					threadMessagesLoaded: { ...state.threadMessagesLoaded, [threadId]: true },
					hasMoreMessagesByThread: {
						...state.hasMoreMessagesByThread,
						[threadId]: nextHasMore,
					},
					...(reconciled.uncertainSendsByTarget
						? { uncertainSendsByTarget: reconciled.uncertainSendsByTarget }
						: {}),
					...(reconciled.lateConfirmedSendsByTarget
						? { lateConfirmedSendsByTarget: reconciled.lateConfirmedSendsByTarget }
						: {}),
				};
			});
		},

		selectThread: async (botId, threadId) => {
			const alreadyLoaded = Boolean(threadId && get().threadMessagesLoaded[threadId]);
			set(state => {
				const prevThreadId = state.activeThreadIdByBot[botId] ?? null;
				const nextAside = syncAsideForThreadSwitch(state.asideByBot, botId, prevThreadId, threadId);
				return {
					activeThreadIdByBot: { ...state.activeThreadIdByBot, [botId]: threadId },
					...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
				};
			});
			if (threadId) {
				if (alreadyLoaded) {
					await get()
						.loadThreadMessages(botId, threadId)
						.catch(() => undefined);
				} else {
					await get().loadThreadMessages(botId, threadId);
				}
			}
		},

		createBranch: async (botId, branchMessageId, title) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let created: { thread: BotThread; messages: BotMessage[] };
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.createBranch !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				created = await bridge.createBranch(botId, branchMessageId, title);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				created = await apiRequest<{ thread: BotThread; messages: BotMessage[] }>(
					connection,
					`/api/bots/${botId}/threads`,
					{
						method: "POST",
						body: JSON.stringify({ branchMessageId, ...(title ? { title } : {}) }),
					},
				);
			}
			if (gen === modeSwitchGeneration && (expectedConnection === null || get().connection === expectedConnection)) {
				set(state => {
					const existing = state.threadsByBot[botId] ?? [];
					const nextThreads = existing.some(th => th.id === created.thread.id)
						? existing
						: [created.thread, ...existing];
					const prevThreadId = state.activeThreadIdByBot[botId] ?? null;
					const nextAside = syncAsideForThreadSwitch(state.asideByBot, botId, prevThreadId, created.thread.id);
					return {
						threadsByBot: { ...state.threadsByBot, [botId]: nextThreads },
						threadMessages: { ...state.threadMessages, [created.thread.id]: created.messages },
						threadMessagesLoaded: { ...state.threadMessagesLoaded, [created.thread.id]: true },
						hasMoreMessagesByThread: {
							...state.hasMoreMessagesByThread,
							[created.thread.id]: created.messages.length >= MESSAGE_PAGE_SIZE,
						},
						activeThreadIdByBot: { ...state.activeThreadIdByBot, [botId]: created.thread.id },
						...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
					};
				});
			}
			return created.thread;
		},

		listArchivedThreads: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listThreads !== "function") return [];
				const all = await bridge.listThreads(botId, true);
				return (Array.isArray(all) ? all : []).filter(th => th.botId === botId && Boolean(th.archived));
			}
			const connection = get().connection;
			if (!connection) return [];
			try {
				const res = await apiRequest<{ threads: BotThread[] }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/threads?archived=1`,
				);
				return (Array.isArray(res.threads) ? res.threads : []).filter(
					th => th.botId === botId && Boolean(th.archived),
				);
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return [];
				throw error;
			}
		},

		renameThread: async (threadId, title) => {
			const trimmed = title.trim();
			if (!trimmed) return null;
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let updated: BotThread | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				updated = (await bridge.updateThread?.(threadId, { title: trimmed })) ?? null;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				const res = await apiRequest<{ thread: BotThread }>(connection, `/api/threads/${threadId}`, {
					method: "PATCH",
					body: JSON.stringify({ title: trimmed }),
				});
				updated = res.thread ?? null;
			}
			if (
				updated &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const th = updated;
				set(state => ({
					threadsByBot: {
						...state.threadsByBot,
						[th.botId]: (state.threadsByBot[th.botId] ?? []).map(item => (item.id === th.id ? th : item)),
					},
				}));
			}
			return updated;
		},

		archiveThread: async threadId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let updated: BotThread | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				updated = (await bridge.updateThread?.(threadId, { archived: true })) ?? null;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				const res = await apiRequest<{ thread: BotThread }>(connection, `/api/threads/${threadId}`, {
					method: "PATCH",
					body: JSON.stringify({ archived: true }),
				});
				updated = res.thread ?? null;
			}
			if (
				updated &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const th = updated;
				set(state => {
					const wasActive = state.activeThreadIdByBot[th.botId] === th.id;
					const nextAside = wasActive
						? syncAsideForThreadSwitch(state.asideByBot, th.botId, th.id, null)
						: state.asideByBot;
					return {
						threadsByBot: {
							...state.threadsByBot,
							[th.botId]: (state.threadsByBot[th.botId] ?? []).filter(item => item.id !== th.id),
						},
						...(wasActive ? { activeThreadIdByBot: { ...state.activeThreadIdByBot, [th.botId]: null } } : {}),
						...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
					};
				});
			}
		},

		unarchiveThread: async (botId, threadId) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let updated: BotThread | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				updated = (await bridge.updateThread?.(threadId, { archived: false })) ?? null;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				const res = await apiRequest<{ thread: BotThread }>(
					connection,
					`/api/threads/${encodeURIComponent(threadId)}`,
					{
						method: "PATCH",
						body: JSON.stringify({ archived: false }),
					},
				);
				updated = res.thread ?? null;
			}
			if (
				updated &&
				!updated.archived &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const th = updated;
				const targetBotId = th.botId || botId;
				set(state => {
					const existing = state.threadsByBot[targetBotId] ?? [];
					const nextList = existing.some(item => item.id === th.id)
						? existing.map(item => (item.id === th.id ? th : item))
						: [th, ...existing];
					return {
						threadsByBot: {
							...state.threadsByBot,
							[targetBotId]: nextList,
						},
					};
				});
			}
			return updated;
		},

		deleteThread: async threadId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteThread?.(threadId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				await apiRequest(connection, `/api/threads/${threadId}`, { method: "DELETE" });
			}
			if (gen !== modeSwitchGeneration || (expectedConnection !== null && get().connection !== expectedConnection)) {
				return;
			}
			set(state => {
				let ownerBotId: string | null = state.threadMessages[threadId]?.[0]?.botId ?? null;
				const nextThreadsByBot: Record<string, BotThread[]> = {};
				const nextActive = { ...state.activeThreadIdByBot };
				let nextAside = state.asideByBot;
				for (const [bId, list] of Object.entries(state.threadsByBot)) {
					if (list.some(item => item.id === threadId)) ownerBotId = bId;
					nextThreadsByBot[bId] = list.filter(item => item.id !== threadId);
					if (nextActive[bId] === threadId) {
						nextActive[bId] = null;
						nextAside = syncAsideForThreadSwitch(nextAside, bId, threadId, null, { dropPrev: true });
					}
				}
				if (ownerBotId) {
					clearAsideStateForThread(ownerBotId, threadId);
				}
				const removedMsgs = state.threadMessages[threadId] ?? [];
				const keepDraftUrls = ownerBotId
					? collectBlobUrls([], state.draftsByTarget[`bot:${ownerBotId}`]?.attachments)
					: undefined;
				let nextOptimisticQueued = state.optimisticQueuedIds;
				for (const msg of removedMsgs) {
					revokeBlobUrls(msg.attachments, keepDraftUrls);
					if (msg.id.startsWith("optimistic:") && msg.id in nextOptimisticQueued) {
						if (nextOptimisticQueued === state.optimisticQueuedIds) {
							nextOptimisticQueued = { ...state.optimisticQueuedIds };
						}
						delete nextOptimisticQueued[msg.id];
					}
				}
				const nextMsgs = { ...state.threadMessages };
				delete nextMsgs[threadId];
				const nextLoaded = { ...state.threadMessagesLoaded };
				delete nextLoaded[threadId];
				const nextHasMoreByThread = { ...state.hasMoreMessagesByThread };
				delete nextHasMoreByThread[threadId];
				const nextStreaming = { ...state.streamingByThread };
				delete nextStreaming[threadId];
				pendingThreadDeltas.delete(threadId);
				let nextUncertain = state.uncertainSendsByTarget;
				if (ownerBotId) {
					const botKey = `bot:${ownerBotId}`;
					const prevUncertain = state.uncertainSendsByTarget[botKey];
					if (prevUncertain?.some(entry => entry.threadId === threadId)) {
						const remaining = prevUncertain.filter(entry => entry.threadId !== threadId);
						nextUncertain = { ...state.uncertainSendsByTarget };
						if (remaining.length > 0) nextUncertain[botKey] = remaining;
						else delete nextUncertain[botKey];
					}
				}
				return {
					threadsByBot: nextThreadsByBot,
					activeThreadIdByBot: nextActive,
					...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
					threadMessages: nextMsgs,
					threadMessagesLoaded: nextLoaded,
					hasMoreMessagesByThread: nextHasMoreByThread,
					streamingByThread: nextStreaming,
					...(nextOptimisticQueued !== state.optimisticQueuedIds
						? { optimisticQueuedIds: nextOptimisticQueued }
						: {}),
					...(nextUncertain !== state.uncertainSendsByTarget ? { uncertainSendsByTarget: nextUncertain } : {}),
				};
			});
		},

		compactBotContext: async (botId, customInstructions) => {
			const gen = modeSwitchGeneration;
			const botGen = loadMessagesGenByBot.get(botId) ?? 0;
			get().dismissPromptSuggestion(botId);
			const canWriteUsage = () =>
				gen === modeSwitchGeneration &&
				(loadMessagesGenByBot.get(botId) ?? 0) === botGen &&
				get().bots.some(b => b.id === botId);
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.compactContext !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				const usage = await bridge.compactContext(botId, customInstructions);
				if (!canWriteUsage()) return usage;
				if (usage) {
					set(state => ({
						contextUsageByBot: {
							...state.contextUsageByBot,
							[botId]: usage,
						},
					}));
				}
				return usage;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ ok: boolean; usage: BotContextUsageSnapshot | null }>(
				connection,
				`/api/bots/${botId}/compact`,
				{
					method: "POST",
					body: JSON.stringify(customInstructions ? { customInstructions } : {}),
				},
			);
			if (!canWriteUsage() || get().connection !== connection) return res.usage ?? null;
			if (res.usage) {
				set(state => ({
					contextUsageByBot: {
						...state.contextUsageByBot,
						[botId]: res.usage!,
					},
				}));
			}
			return res.usage ?? null;
		},

		clearActiveUnread: () => {
			const activeTarget = get().activeTarget;
			const key = targetKey(activeTarget);
			if (!key || !activeTarget) return;
			if (activeTarget.kind === "group") {
				clearPendingGroupNotifyTimer(activeTarget.id);
			}
			let persistedReadAt: number | undefined;
			set(state => {
				const summary = state.targetSummaries[key];
				const hadBadge = key in state.unreadCounts || key in state.failedAttention;
				const latestLoadedTs =
					activeTarget.kind === "bot"
						? (state.messages[activeTarget.id]?.at(-1)?.createdAt ?? 0)
						: (state.groupMessages[activeTarget.id]?.at(-1)?.createdAt ?? 0);
				const nextReadAt = Math.max(
					summary?.lastReadAt ?? 0,
					summary?.lastMessageAt ?? 0,
					latestLoadedTs,
					Date.now(),
				);
				persistedReadAt = nextReadAt;
				const summaryNeedsUpdate = Boolean(
					summary
						? summary.unreadCount > 0 || (summary.lastReadAt ?? 0) < nextReadAt
						: latestLoadedTs > 0 || hadBadge,
				);
				if (!hadBadge && !summaryNeedsUpdate) return {};
				const nextUnread = { ...state.unreadCounts };
				const nextFailed = { ...state.failedAttention };
				delete nextUnread[key];
				delete nextFailed[key];
				return {
					unreadCounts: nextUnread,
					failedAttention: nextFailed,
					...(summaryNeedsUpdate
						? {
								targetSummaries: {
									...state.targetSummaries,
									[key]: {
										lastMessageAt: summary?.lastMessageAt ?? (latestLoadedTs || null),
										lastPreview: summary?.lastPreview ?? null,
										unreadCount: 0,
										lastReadAt: nextReadAt,
									},
								},
							}
						: {}),
				};
			});
			persistMarkRead(key, persistedReadAt);
		},

		setTargetDraft: (key, patch) => {
			set(state => {
				const prev = state.draftsByTarget[key] ?? { text: "", attachments: [] };
				const next = {
					text: patch.text !== undefined ? patch.text : prev.text,
					attachments: patch.attachments !== undefined ? patch.attachments : prev.attachments,
				};
				if (patch.attachments !== undefined && prev.attachments.length > 0) {
					const keepUrls = new Set(
						next.attachments.map(att => att.previewUrl).filter((url): url is string => Boolean(url)),
					);
					revokeBlobUrls(prev.attachments, keepUrls);
				}
				if (!next.text && next.attachments.length === 0) {
					if (!(key in state.draftsByTarget)) return {};
					const copy = { ...state.draftsByTarget };
					delete copy[key];
					return { draftsByTarget: copy };
				}
				return { draftsByTarget: { ...state.draftsByTarget, [key]: next } };
			});
		},

		clearTargetDraft: (key, options) => {
			set(state => {
				if (!(key in state.draftsByTarget)) return {};
				if (!options?.preserveBlobUrls) {
					revokeBlobUrls(state.draftsByTarget[key]?.attachments);
				}
				const copy = { ...state.draftsByTarget };
				delete copy[key];
				return { draftsByTarget: copy };
			});
		},

		ackLateConfirmedSend: (key, nonce) => {
			set(state => {
				if (state.lateConfirmedSendsByTarget[key]?.nonce !== nonce) return {};
				const copy = { ...state.lateConfirmedSendsByTarget };
				delete copy[key];
				return { lateConfirmedSendsByTarget: copy };
			});
		},

		dismissFailedRun: (runId, key) => {
			set(state => {
				const nextFailed = { ...state.failedAttention };
				if (key) delete nextFailed[key];
				return {
					dismissedFailedRunIds: { ...state.dismissedFailedRunIds, [runId]: true },
					failedAttention: nextFailed,
				};
			});
		},

		clearUnreadDivider: key => {
			set(state => {
				if (!(key in state.unreadDividerMessageIdByTarget)) return {};
				const next = { ...state.unreadDividerMessageIdByTarget };
				delete next[key];
				return { unreadDividerMessageIdByTarget: next };
			});
		},

		requestJumpToRun: (target, runId, messageId, threadId) => {
			get().setActiveTarget(target);
			const key = targetKey(target);
			if (key) pendingUnreadDividerByTarget.delete(key);
			let threadToLoad: { botId: string; threadId: string } | null = null;
			let archivedToLookup: { botId: string; threadId: string; nonce: number } | null = null;
			set(state => {
				const nextDividers =
					key && key in state.unreadDividerMessageIdByTarget
						? (() => {
								const copy = { ...state.unreadDividerMessageIdByTarget };
								delete copy[key];
								return copy;
							})()
						: state.unreadDividerMessageIdByTarget;
				let nextActiveThreadIdByBot = state.activeThreadIdByBot;
				let nextAside = state.asideByBot;
				let resolvedThreadId: string | null = null;
				let archivedThreadId: string | null = null;
				let archivedThreadTitle: string | null = null;
				const nonce = ++jumpToRunNonce;
				if (target.kind === "bot") {
					const botId = target.id;
					const knownThreads = state.threadsByBot[botId] ?? [];
					const activeThreads = knownThreads.filter(th => !th.archived);
					const activeThreadIdSet = new Set(activeThreads.map(th => th.id));
					const currentThreadId = state.activeThreadIdByBot[botId] ?? null;
					let desiredThreadId: string | null | undefined;
					let missingRequestedThreadId: string | null = null;
					if (threadId !== undefined) {
						if (threadId && activeThreadIdSet.has(threadId)) {
							desiredThreadId = threadId;
						} else if (threadId) {
							missingRequestedThreadId = threadId;
						} else {
							desiredThreadId = null;
						}
					} else if (runId) {
						const matchedRun = state.runs.find(r => r.id === runId && r.botId === botId && !r.groupId);
						if (matchedRun) {
							if (matchedRun.threadId && activeThreadIdSet.has(matchedRun.threadId)) {
								desiredThreadId = matchedRun.threadId;
							} else if (matchedRun.threadId) {
								missingRequestedThreadId = matchedRun.threadId;
							} else {
								desiredThreadId = null;
							}
						} else {
							const currentThreadHasRun = Boolean(
								currentThreadId && state.threadMessages[currentThreadId]?.some(m => m.runId === runId),
							);
							if (currentThreadHasRun) {
								desiredThreadId = currentThreadId;
							} else {
								const matchingThread = activeThreads.find(th =>
									state.threadMessages[th.id]?.some(m => m.runId === runId),
								);
								desiredThreadId = matchingThread ? matchingThread.id : null;
							}
						}
					} else if (messageId) {
						const currentThreadHasMsg = Boolean(
							currentThreadId && state.threadMessages[currentThreadId]?.some(m => m.id === messageId),
						);
						if (currentThreadHasMsg) {
							desiredThreadId = currentThreadId;
						} else if (state.messages[botId]?.some(m => m.id === messageId)) {
							desiredThreadId = null;
						} else {
							const matchingThread = activeThreads.find(th =>
								state.threadMessages[th.id]?.some(m => m.id === messageId),
							);
							desiredThreadId = matchingThread ? matchingThread.id : null;
						}
					}
					if (missingRequestedThreadId) {
						archivedThreadId = missingRequestedThreadId;
						const knownArchived = knownThreads.find(th => th.id === missingRequestedThreadId);
						archivedThreadTitle = knownArchived?.title ?? null;
						resolvedThreadId = missingRequestedThreadId;
						if (!archivedThreadTitle) {
							archivedToLookup = { botId, threadId: missingRequestedThreadId, nonce };
						}
					} else if (desiredThreadId !== undefined) {
						resolvedThreadId = desiredThreadId;
						if (desiredThreadId !== currentThreadId) {
							nextActiveThreadIdByBot = { ...state.activeThreadIdByBot, [botId]: desiredThreadId };
							nextAside = syncAsideForThreadSwitch(state.asideByBot, botId, currentThreadId, desiredThreadId);
							if (desiredThreadId) {
								threadToLoad = { botId, threadId: desiredThreadId };
							}
						}
					} else {
						resolvedThreadId = currentThreadId;
					}
				}
				return {
					unreadDividerMessageIdByTarget: nextDividers,
					...(nextActiveThreadIdByBot !== state.activeThreadIdByBot
						? { activeThreadIdByBot: nextActiveThreadIdByBot }
						: {}),
					...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
					jumpToRunRequest: {
						target,
						runId,
						messageId: messageId ?? null,
						...(target.kind === "bot" ? { threadId: resolvedThreadId } : {}),
						...(archivedThreadId ? { archivedThreadId, archivedThreadTitle } : {}),
						nonce,
					},
				};
			});
			if (threadToLoad) {
				const { botId, threadId: tid } = threadToLoad;
				void get()
					.loadThreadMessages(botId, tid)
					.catch(() => undefined);
			}
			if (archivedToLookup) {
				const lookup: { botId: string; threadId: string; nonce: number } = archivedToLookup;
				const gen = modeSwitchGeneration;
				void get()
					.listArchivedThreads(lookup.botId)
					.then(archivedList => {
						if (gen !== modeSwitchGeneration) return;
						const matched = archivedList.find(th => th.id === lookup.threadId);
						if (!matched) return;
						set(state => {
							if (
								state.jumpToRunRequest?.nonce !== lookup.nonce ||
								state.jumpToRunRequest.archivedThreadId !== lookup.threadId
							) {
								return {};
							}
							return {
								jumpToRunRequest: {
									...state.jumpToRunRequest,
									archivedThreadTitle: matched.title ?? null,
								},
							};
						});
					})
					.catch(() => undefined);
			}
		},

		clearJumpToRun: () => set({ jumpToRunRequest: null }),

		createBot: async payload => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const input: CreateBotInput = {
					name: payload.name,
					avatar: payload.avatar ?? payload.name.slice(0, 2).toUpperCase(),
					avatarShape: payload.avatarShape,
					avatarColor: payload.avatarColor,
					role: payload.role,
					instructions: payload.instructions ?? "",
					model: payload.model ?? "",
					...(payload.fallbackModels !== undefined ? { fallbackModels: payload.fallbackModels } : {}),
					approvalMode: payload.approvalMode,
					workDir: payload.workDir,
					actMode: payload.actMode,
					computerEnabled: payload.computerEnabled,
					computerTakeover: payload.computerTakeover,
					crossInstance: payload.crossInstance,
					approvalTimeoutSec: payload.approvalTimeoutSec,
					trustZone: payload.trustZone,
				};
				const bot = await bridge.createBot(input);
				if (gen !== modeSwitchGeneration) return bot;
				set(state => ({
					bots: upsertById(state.bots, bot),
					messages: { ...state.messages, [bot.id]: state.messages[bot.id] ?? [] },
					messagesLoadedByBot: { ...state.messagesLoadedByBot, [bot.id]: true },
					hasMoreMessagesByBot: { ...state.hasMoreMessagesByBot, [bot.id]: false },
					activeBotId: bot.id,
					activeTarget: { kind: "bot", id: bot.id },
				}));
				void get().loadMessages(bot.id);
				return bot;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const wirePayload =
				!get().hasHostCapability("smart-auto") && payload.approvalMode === "smart-auto"
					? { ...payload, approvalMode: "workspace-auto" as const }
					: payload;
			const res = await apiRequest<{ bot: BotProfile; computer?: BotComputer }>(connection, "/api/bots", {
				method: "POST",
				timeoutMs: 180_000,
				body: JSON.stringify(wirePayload),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.bot;
			set(state => ({
				bots: upsertById(state.bots, res.bot),
				computers: res.computer ? { ...state.computers, [res.bot.id]: res.computer } : state.computers,
				messages: { ...state.messages, [res.bot.id]: state.messages[res.bot.id] ?? [] },
				messagesLoadedByBot: { ...state.messagesLoadedByBot, [res.bot.id]: true },
				hasMoreMessagesByBot: { ...state.hasMoreMessagesByBot, [res.bot.id]: false },
				activeBotId: res.bot.id,
				activeTarget: { kind: "bot", id: res.bot.id },
			}));
			void get().loadMessages(res.bot.id);
			if (!res.computer) {
				void get()
					.refreshComputer(res.bot.id)
					.catch(() => undefined);
			}
			return res.bot;
		},

		updateBot: async (botId, patch) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const bot = await bridge.updateBot(botId, patch);
				if (gen !== modeSwitchGeneration) return bot;
				set(state => ({ bots: upsertById(state.bots, bot) }));
				return bot;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const wirePatch =
				!get().hasHostCapability("smart-auto") && patch.approvalMode === "smart-auto"
					? { ...patch, approvalMode: "workspace-auto" as const }
					: patch;
			const res = await apiRequest<{ bot: BotProfile }>(connection, `/api/bots/${botId}`, {
				method: "PATCH",
				body: JSON.stringify(wirePatch),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.bot;
			set(state => ({ bots: upsertById(state.bots, res.bot) }));
			return res.bot;
		},

		deleteBot: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteBot(botId);
				if (gen !== modeSwitchGeneration) return;
				applyEvent({ type: "bot.deleted", botId });
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest(connection, `/api/bots/${botId}`, { method: "DELETE" });
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			applyEvent({ type: "bot.deleted", botId });
		},

		stopBot: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.stopBot !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.stopBot(botId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotProfile | { bot?: BotProfile }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/stop`,
					{ method: "POST" },
				);
			}
			const bot = unwrapObjectPayload<BotProfile>(raw, ["bot"]);
			if (gen === modeSwitchGeneration && (expectedConnection === null || get().connection === expectedConnection)) {
				pendingDmDeltas.delete(botId);
				clearWorkingPhraseHoldTimer(botId);
				set(state => {
					const nextStreaming = { ...state.streaming };
					delete nextStreaming[botId];
					const nextPhrases = { ...state.workingPhrases };
					delete nextPhrases[botId];
					return {
						...(bot?.id ? { bots: upsertById(state.bots, bot) } : {}),
						streaming: nextStreaming,
						workingPhrases: nextPhrases,
					};
				});
			}
			return bot;
		},

		startBot: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.startBot !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.startBot(botId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotProfile | { bot?: BotProfile }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/start`,
					{ method: "POST" },
				);
			}
			const bot = unwrapObjectPayload<BotProfile>(raw, ["bot"]);
			if (
				bot?.id &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				set(state => ({ bots: upsertById(state.bots, bot) }));
			}
			return bot;
		},

		cloneBot: async (botId, name) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.cloneBot !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.cloneBot(botId, name);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotProfile | { bot?: BotProfile }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/clone`,
					{
						method: "POST",
						body: JSON.stringify(name?.trim() ? { name: name.trim() } : {}),
					},
				);
			}
			const bot = unwrapObjectPayload<BotProfile>(raw, ["bot"]);
			if (!bot?.id) throw new Error("Failed to clone bot.");
			if (gen === modeSwitchGeneration && (expectedConnection === null || get().connection === expectedConnection)) {
				set(state => ({
					bots: upsertById(state.bots, bot),
					messages: { ...state.messages, [bot.id]: state.messages[bot.id] ?? [] },
					messagesLoadedByBot: { ...state.messagesLoadedByBot, [bot.id]: true },
					hasMoreMessagesByBot: { ...state.hasMoreMessagesByBot, [bot.id]: false },
				}));
			}
			return bot;
		},

		stopAllBots: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let result: BotStopAllResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.stopAllBots !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				result = await bridge.stopAllBots();
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				result = await apiRequest<BotStopAllResult>(connection, "/api/bots/stop-all", {
					method: "POST",
					body: JSON.stringify({}),
				});
			}
			if (
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection) &&
				Array.isArray(result.stoppedBotIds) &&
				result.stoppedBotIds.length > 0
			) {
				const stoppedSet = new Set(result.stoppedBotIds);
				for (const id of stoppedSet) {
					pendingDmDeltas.delete(id);
					clearWorkingPhraseHoldTimer(id);
				}
				set(state => {
					const nextStreaming = { ...state.streaming };
					const nextPhrases = { ...state.workingPhrases };
					for (const id of stoppedSet) {
						delete nextStreaming[id];
						delete nextPhrases[id];
					}
					return {
						bots: state.bots.map(b => (stoppedSet.has(b.id) ? { ...b, status: "stopped" as const } : b)),
						streaming: nextStreaming,
						workingPhrases: nextPhrases,
					};
				});
			}
			return result;
		},

		bulkRetireBots: async botIds => {
			const unique = [...new Set(botIds.map(id => id.trim()).filter(Boolean))];
			if (unique.length === 0) {
				return { ok: true, retiredBotIds: [], skippedBotIds: [] };
			}
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let result: BotBulkRetireResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.bulkRetireBots !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				result = await bridge.bulkRetireBots(unique);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				result = await apiRequest<BotBulkRetireResult>(connection, "/api/bots/bulk-retire", {
					method: "POST",
					body: JSON.stringify({ botIds: unique }),
				});
			}
			if (
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection) &&
				Array.isArray(result.retiredBotIds)
			) {
				for (const retiredId of result.retiredBotIds) {
					applyEvent({ type: "bot.deleted", botId: retiredId });
				}
			}
			return result;
		},

		resetBotSession: async botId => {
			const gen = modeSwitchGeneration;
			pendingDmDeltas.delete(botId);
			pendingUnreadDividerByTarget.delete(`bot:${botId}`);
			loadMessagesGenByBot.set(botId, (loadMessagesGenByBot.get(botId) ?? 0) + 1);
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.resetSession(botId);
				if (gen !== modeSwitchGeneration) return;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				await apiRequest(connection, `/api/bots/${botId}/reset-session`, { method: "POST" });
				if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			}
			pendingDmDeltas.delete(botId);
			pendingUnreadDividerByTarget.delete(`bot:${botId}`);
			loadMessagesGenByBot.set(botId, (loadMessagesGenByBot.get(botId) ?? 0) + 1);
			set(state => {
				const existingMessages = state.messages[botId] ?? [];
				const keepDraftUrls = new Set<string>();
				for (const att of state.draftsByTarget[`bot:${botId}`]?.attachments ?? []) {
					if (att.previewUrl?.startsWith("blob:")) keepDraftUrls.add(att.previewUrl);
				}
				let nextOptimisticQueued = state.optimisticQueuedIds;
				for (const msg of existingMessages) {
					revokeBlobUrls(msg.attachments, keepDraftUrls);
					if (msg.id.startsWith("optimistic:") && msg.id in nextOptimisticQueued) {
						if (nextOptimisticQueued === state.optimisticQueuedIds) {
							nextOptimisticQueued = { ...state.optimisticQueuedIds };
						}
						delete nextOptimisticQueued[msg.id];
					}
				}
				const nextMessages = { ...state.messages };
				nextMessages[botId] = [];
				const nextStreaming = { ...state.streaming };
				delete nextStreaming[botId];
				const nextPhrases = { ...state.workingPhrases };
				delete nextPhrases[botId];
				const nextUnread = { ...state.unreadCounts };
				delete nextUnread[`bot:${botId}`];
				const nextFailed = { ...state.failedAttention };
				delete nextFailed[`bot:${botId}`];
				const nextSummaries = { ...state.targetSummaries };
				delete nextSummaries[`bot:${botId}`];
				const removedRunIds = new Set(
					state.runs.filter(r => r.botId === botId && !r.groupId && !r.routineId).map(r => r.id),
				);
				const nextToolSteps: Record<string, BotToolStep[]> = {};
				for (const [runId, steps] of Object.entries(state.toolSteps)) {
					if (!removedRunIds.has(runId)) nextToolSteps[runId] = steps;
				}
				const nextDividers = { ...state.unreadDividerMessageIdByTarget };
				delete nextDividers[`bot:${botId}`];
				const nextContext = { ...state.contextUsageByBot };
				delete nextContext[botId];
				const nextSuggestions = { ...state.promptSuggestionsByBot };
				delete nextSuggestions[botId];
				const nextAside = { ...state.asideByBot };
				delete nextAside[botId];
				clearAsideStateForBot(botId);
				const removedThreadIds = new Set((state.threadsByBot[botId] ?? []).map(th => th.id));
				const activeThreadForBot = state.activeThreadIdByBot[botId];
				if (activeThreadForBot) removedThreadIds.add(activeThreadForBot);
				for (const [tid, msgs] of Object.entries(state.threadMessages)) {
					if (msgs.some(m => m.botId === botId)) removedThreadIds.add(tid);
				}
				const nextThreadsByBot = { ...state.threadsByBot };
				delete nextThreadsByBot[botId];
				const nextActiveThreads = { ...state.activeThreadIdByBot };
				delete nextActiveThreads[botId];
				const nextThreadMsgs = { ...state.threadMessages };
				const nextThreadLoaded = { ...state.threadMessagesLoaded };
				const nextHasMoreByThread = { ...state.hasMoreMessagesByThread };
				const nextThreadStreaming = { ...state.streamingByThread };
				for (const tid of removedThreadIds) {
					for (const msg of nextThreadMsgs[tid] ?? []) {
						revokeBlobUrls(msg.attachments, keepDraftUrls);
						if (msg.id.startsWith("optimistic:") && msg.id in nextOptimisticQueued) {
							if (nextOptimisticQueued === state.optimisticQueuedIds) {
								nextOptimisticQueued = { ...state.optimisticQueuedIds };
							}
							delete nextOptimisticQueued[msg.id];
						}
					}
					delete nextThreadMsgs[tid];
					delete nextThreadLoaded[tid];
					delete nextHasMoreByThread[tid];
					delete nextThreadStreaming[tid];
					pendingThreadDeltas.delete(tid);
				}
				return {
					messages: nextMessages,
					messagesLoadedByBot: { ...state.messagesLoadedByBot, [botId]: true },
					...(nextOptimisticQueued !== state.optimisticQueuedIds
						? { optimisticQueuedIds: nextOptimisticQueued }
						: {}),
					hasMoreMessagesByBot: { ...state.hasMoreMessagesByBot, [botId]: false },
					hasMoreMessagesByThread: nextHasMoreByThread,
					streaming: nextStreaming,
					workingPhrases: nextPhrases,
					unreadCounts: nextUnread,
					failedAttention: nextFailed,
					targetSummaries: nextSummaries,
					unreadDividerMessageIdByTarget: nextDividers,
					contextUsageByBot: nextContext,
					promptSuggestionsByBot: nextSuggestions,
					asideByBot: nextAside,
					threadsByBot: nextThreadsByBot,
					activeThreadIdByBot: nextActiveThreads,
					threadMessages: nextThreadMsgs,
					threadMessagesLoaded: nextThreadLoaded,
					streamingByThread: nextThreadStreaming,
					runs: state.runs.filter(r => !(r.botId === botId && !r.groupId && !r.routineId)),
					delegations: state.delegations.filter(d => !(d.fromBotId === botId && !d.groupId)),
					toolSteps: nextToolSteps,
				};
			});
		},

		loadMessages: async botId => {
			const gen = modeSwitchGeneration;
			const botLoadGen = loadMessagesGenByBot.get(botId) ?? 0;
			const bridge = getLocalBotsBridge();
			const isCurrentlyActive = () => {
				const target = get().activeTarget;
				return (
					(target?.kind === "bot" && target.id === botId) ||
					(!target && (get().activeBotId ?? get().bots[0]?.id) === botId)
				);
			};
			let incoming: BotMessage[];
			if (!isRemoteTransport(get())) {
				if (!bridge) {
					if (isCurrentlyActive()) {
						failedMessageLoadTargets.add(`bot:${botId}`);
						set(state =>
							state.bots.some(b => b.id === botId)
								? { messagesLoadedByBot: { ...state.messagesLoadedByBot, [botId]: true } }
								: state,
						);
					}
					return;
				}
				try {
					incoming = await bridge.loadMessages(botId);
				} catch {
					if (
						gen === modeSwitchGeneration &&
						(loadMessagesGenByBot.get(botId) ?? 0) === botLoadGen &&
						isCurrentlyActive()
					) {
						failedMessageLoadTargets.add(`bot:${botId}`);
						set(state =>
							state.bots.some(b => b.id === botId)
								? { messagesLoadedByBot: { ...state.messagesLoadedByBot, [botId]: true } }
								: state,
						);
					}
					return;
				}
				if (gen !== modeSwitchGeneration || (loadMessagesGenByBot.get(botId) ?? 0) !== botLoadGen) return;
			} else {
				const connection = get().connection;
				if (!connection) return;
				const matchedSaved =
					get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl)
						: undefined;
				const candidateUrls = getSavedHostCandidateUrls(matchedSaved, connection.baseUrl);
				try {
					const res = await apiRequest<{ messages: BotMessage[] }>(connection, `/api/bots/${botId}/messages`, {
						alternateBaseUrls: candidateUrls,
					});
					if (
						gen !== modeSwitchGeneration ||
						get().connection !== connection ||
						(loadMessagesGenByBot.get(botId) ?? 0) !== botLoadGen
					) {
						return;
					}
					incoming = res.messages;
				} catch {
					if (
						gen === modeSwitchGeneration &&
						get().connection === connection &&
						(loadMessagesGenByBot.get(botId) ?? 0) === botLoadGen &&
						isCurrentlyActive()
					) {
						failedMessageLoadTargets.add(`bot:${botId}`);
						set(state =>
							state.bots.some(b => b.id === botId)
								? { messagesLoadedByBot: { ...state.messagesLoadedByBot, [botId]: true } }
								: state,
						);
						scheduleMessageLoadRetry();
					}
					return;
				}
			}
			if (!isCurrentlyActive()) return;
			// Bridge offline gaps automatically when > MESSAGE_PAGE_SIZE rows arrived since our last load,
			// so reconnect NEVER stitches a permanent silent hole in the middle of the chat.
			const initialPrevList = get().messages[botId] ?? [];
			const gapInfo = hasMessageWindowGap(initialPrevList, incoming, MESSAGE_PAGE_SIZE);
			let bridgedIncoming = incoming;
			let unbridgedGap = false;
			if (gapInfo.hasGap) {
				const seenBridgeIds = new Set(incoming.map(m => m.id));
				let cursor = gapInfo.incomingEarliestCreatedAt;
				let inclusiveCursor = true;
				let bridgedFully = false;
				const connectionForBridge = isRemoteTransport(get()) ? get().connection : null;
				const matchedSavedBridge =
					connectionForBridge && get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, connectionForBridge.baseUrl)
						: undefined;
				const bridgeCandidateUrls = connectionForBridge
					? getSavedHostCandidateUrls(matchedSavedBridge, connectionForBridge.baseUrl)
					: undefined;
				for (let pageIdx = 0; pageIdx < MAX_GAP_BRIDGE_PAGES; pageIdx += 1) {
					const queryBefore = inclusiveCursor ? cursor + 1 : cursor;
					let olderPage: BotMessage[];
					try {
						if (!isRemoteTransport(get()) && bridge) {
							olderPage = await bridge.loadMessages(botId, {
								limit: MESSAGE_PAGE_SIZE,
								beforeCreatedAt: queryBefore,
							});
						} else if (connectionForBridge) {
							const pageRes = await apiRequest<{ messages: BotMessage[] }>(
								connectionForBridge,
								`/api/bots/${botId}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(String(queryBefore))}`,
								{ alternateBaseUrls: bridgeCandidateUrls },
							);
							olderPage = pageRes.messages ?? [];
						} else {
							break;
						}
					} catch {
						break;
					}
					if (
						gen !== modeSwitchGeneration ||
						(connectionForBridge && get().connection !== connectionForBridge) ||
						(loadMessagesGenByBot.get(botId) ?? 0) !== botLoadGen
					) {
						return;
					}
					const uniquePage = olderPage.filter(m => !seenBridgeIds.has(m.id));
					for (const m of uniquePage) seenBridgeIds.add(m.id);
					if (uniquePage.length > 0) {
						bridgedIncoming = [...uniquePage, ...bridgedIncoming];
					}
					let pageEarliest = Number.POSITIVE_INFINITY;
					let overlapped = false;
					for (const m of olderPage) {
						if (gapInfo.olderExistingIds.has(m.id)) overlapped = true;
						if (m.createdAt < pageEarliest) pageEarliest = m.createdAt;
					}
					if (
						overlapped ||
						olderPage.length < MESSAGE_PAGE_SIZE ||
						(Number.isFinite(pageEarliest) && pageEarliest <= gapInfo.prevLatestCreatedAt)
					) {
						bridgedFully = true;
						break;
					}
					if (Number.isFinite(pageEarliest) && pageEarliest < cursor) {
						cursor = pageEarliest;
						inclusiveCursor = true;
					} else if (inclusiveCursor) {
						inclusiveCursor = false;
					} else {
						break;
					}
				}
				unbridgedGap = !bridgedFully;
			}
			if (!isCurrentlyActive()) return;
			const key = `bot:${botId}`;
			const pending = pendingUnreadDividerByTarget.get(key);
			let applied = false;
			set(state => {
				if (!state.bots.some(b => b.id === botId)) return state;
				applied = true;
				const prevList = state.messages[botId] ?? [];
				let merged: BotMessage[];
				if (unbridgedGap && bridgedIncoming.length > 0) {
					let bridgedEarliest = Number.POSITIVE_INFINITY;
					for (const m of bridgedIncoming) {
						if (m.createdAt < bridgedEarliest) bridgedEarliest = m.createdAt;
					}
					const retainedForMerge = prevList.filter(
						m => m.id.startsWith("optimistic:") || m.createdAt >= bridgedEarliest,
					);
					const droppedPreGap = prevList.filter(
						m => !m.id.startsWith("optimistic:") && m.createdAt < bridgedEarliest,
					);
					merged = mergeMessages(retainedForMerge, bridgedIncoming);
					if (droppedPreGap.length > 0) {
						const keepUrls = collectBlobUrls(merged, state.draftsByTarget[key]?.attachments);
						for (const dropped of droppedPreGap) revokeBlobUrls(dropped.attachments, keepUrls);
					}
				} else if (bridgedIncoming.length === 0) {
					const retained = prevList.filter(m => m.id.startsWith("optimistic:"));
					const removed = prevList.filter(m => !m.id.startsWith("optimistic:"));
					if (removed.length > 0) {
						const keepUrls = collectBlobUrls(retained, state.draftsByTarget[key]?.attachments);
						for (const dropped of removed) revokeBlobUrls(dropped.attachments, keepUrls);
					}
					merged = retained;
				} else {
					merged = mergeMessages(prevList, bridgedIncoming);
				}
				const remainingIds = new Set(merged.map(m => m.id));
				let nextOptimisticQueued = state.optimisticQueuedIds;
				for (const msg of prevList) {
					if (msg.id.startsWith("optimistic:") && !remainingIds.has(msg.id) && msg.id in nextOptimisticQueued) {
						if (nextOptimisticQueued === state.optimisticQueuedIds) {
							nextOptimisticQueued = { ...state.optimisticQueuedIds };
						}
						delete nextOptimisticQueued[msg.id];
					}
				}
				let nextDividers = state.unreadDividerMessageIdByTarget;
				if (pending) {
					const list = merged.filter(m => m.role === "assistant" && !isHiddenBotStubMessage(m));
					const firstUnread =
						pending.lastReadAt !== null
							? list.find(m => m.createdAt > pending.lastReadAt!)
							: list[Math.max(0, list.length - pending.unreadCount)];
					if (firstUnread) {
						nextDividers = { ...state.unreadDividerMessageIdByTarget, [key]: firstUnread.id };
					}
				}
				const prevHasMore = state.hasMoreMessagesByBot[botId];
				const reconciled = reconcileUncertainSendsByIds(
					state,
					key,
					bridgedIncoming
						.filter(m => m.role === "user" && typeof m.clientMessageId === "string")
						.map(m => m.clientMessageId!),
				);
				return {
					messages: {
						...state.messages,
						[botId]: merged,
					},
					...(nextOptimisticQueued !== state.optimisticQueuedIds
						? { optimisticQueuedIds: nextOptimisticQueued }
						: {}),
					messagesLoadedByBot: {
						...state.messagesLoadedByBot,
						[botId]: true,
					},
					hasMoreMessagesByBot: {
						...state.hasMoreMessagesByBot,
						[botId]: unbridgedGap ? true : prevHasMore === false ? false : incoming.length >= MESSAGE_PAGE_SIZE,
					},
					unreadDividerMessageIdByTarget: nextDividers,
					...(reconciled.uncertainSendsByTarget
						? { uncertainSendsByTarget: reconciled.uncertainSendsByTarget }
						: {}),
					...(reconciled.lateConfirmedSendsByTarget
						? { lateConfirmedSendsByTarget: reconciled.lateConfirmedSendsByTarget }
						: {}),
				};
			});
			if (applied) {
				failedMessageLoadTargets.delete(key);
				if (failedMessageLoadTargets.size === 0) messageLoadRetryAttempt = 0;
				if (pending) pendingUnreadDividerByTarget.delete(key);
			}
		},

		loadOlderMessages: async (botId, threadId) => {
			const resolvedThreadId = threadId ?? null;
			const loadingKey = resolvedThreadId ? `thread:${resolvedThreadId}` : `bot:${botId}`;
			if (get().loadingOlderByTarget[loadingKey]) return 0;
			const existing = resolvedThreadId
				? (get().threadMessages[resolvedThreadId] ?? [])
				: (get().messages[botId] ?? []);
			const persisted = existing.filter(m => !m.id.startsWith("optimistic:"));
			if (persisted.length === 0) return 0;
			let earliest = Number.POSITIVE_INFINITY;
			for (const msg of persisted) {
				if (msg.createdAt < earliest) earliest = msg.createdAt;
			}
			if (!Number.isFinite(earliest)) return 0;
			const gen = modeSwitchGeneration;
			const botLoadGen = loadMessagesGenByBot.get(botId) ?? 0;
			const expectedConnection = isRemoteTransport(get()) ? get().connection : null;
			set(state => ({
				loadingOlderByTarget: { ...state.loadingOlderByTarget, [loadingKey]: true },
			}));
			let loadedCount = 0;
			try {
				const bridge = getLocalBotsBridge();
				const fetchOlderPage = async (beforeTs: number): Promise<BotMessage[]> => {
					if (!isRemoteTransport(get()) && bridge) {
						return await bridge.loadMessages(botId, {
							limit: MESSAGE_PAGE_SIZE,
							beforeCreatedAt: beforeTs,
							...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
						});
					}
					const connection = get().connection;
					if (!connection) throw new Error(translate("bots.error.notConnected"));
					const matchedSaved =
						get().hostMode === "remote"
							? findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl)
							: undefined;
					const threadQuery = resolvedThreadId ? `&threadId=${encodeURIComponent(resolvedThreadId)}` : "";
					const res = await apiRequest<{ messages: BotMessage[] }>(
						connection,
						`/api/bots/${botId}/messages?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(String(beforeTs))}${threadQuery}`,
						{ alternateBaseUrls: getSavedHostCandidateUrls(matchedSaved, connection.baseUrl) },
					);
					return res.messages ?? [];
				};
				const isStale = () =>
					gen !== modeSwitchGeneration ||
					(loadMessagesGenByBot.get(botId) ?? 0) !== botLoadGen ||
					(expectedConnection !== null && get().connection !== expectedConnection);
				let older = await fetchOlderPage(earliest);
				if (isStale()) return 0;
				const currentListNow = resolvedThreadId
					? (get().threadMessages[resolvedThreadId] ?? [])
					: (get().messages[botId] ?? []);
				const currentIds = new Set(currentListNow.map(m => m.id));
				let uniqueOlder = older.filter(m => !currentIds.has(m.id));
				// If run-grouped ordering caused a full page overlap, step cursor once to the page's earliest timestamp
				// instead of prematurely terminating pagination.
				if (older.length >= MESSAGE_PAGE_SIZE && uniqueOlder.length === 0) {
					let pageMin = Number.POSITIVE_INFINITY;
					for (const m of older) {
						if (m.createdAt < pageMin) pageMin = m.createdAt;
					}
					if (Number.isFinite(pageMin) && pageMin < earliest) {
						older = await fetchOlderPage(pageMin);
						if (isStale()) return 0;
						const refreshedList = resolvedThreadId
							? (get().threadMessages[resolvedThreadId] ?? [])
							: (get().messages[botId] ?? []);
						const refreshedIds = new Set(refreshedList.map(m => m.id));
						uniqueOlder = older.filter(m => !refreshedIds.has(m.id));
					}
				}
				set(state => {
					if (resolvedThreadId) {
						const stillHasThread =
							resolvedThreadId in state.threadMessages ||
							(state.threadsByBot[botId] ?? []).some(th => th.id === resolvedThreadId);
						if (!stillHasThread) return {};
						const current = state.threadMessages[resolvedThreadId] ?? [];
						const seen = new Set(current.map(m => m.id));
						const dedupedOlder = uniqueOlder.filter(m => !seen.has(m.id));
						loadedCount = dedupedOlder.length;
						return {
							threadMessages: {
								...state.threadMessages,
								[resolvedThreadId]: dedupedOlder.length > 0 ? [...dedupedOlder, ...current] : current,
							},
							hasMoreMessagesByThread: {
								...state.hasMoreMessagesByThread,
								[resolvedThreadId]: older.length >= MESSAGE_PAGE_SIZE && dedupedOlder.length > 0,
							},
						};
					}
					const current = state.messages[botId] ?? [];
					const seen = new Set(current.map(m => m.id));
					const dedupedOlder = uniqueOlder.filter(m => !seen.has(m.id));
					loadedCount = dedupedOlder.length;
					return {
						messages: {
							...state.messages,
							[botId]: dedupedOlder.length > 0 ? [...dedupedOlder, ...current] : current,
						},
						hasMoreMessagesByBot: {
							...state.hasMoreMessagesByBot,
							[botId]: older.length >= MESSAGE_PAGE_SIZE && dedupedOlder.length > 0,
						},
					};
				});
				return loadedCount;
			} finally {
				set(state => {
					if (!(loadingKey in state.loadingOlderByTarget)) return {};
					const next = { ...state.loadingOlderByTarget };
					delete next[loadingKey];
					return { loadingOlderByTarget: next };
				});
			}
		},

		sendMessage: async (botId, content, attachments, threadId) => {
			const trimmed = content.trim();
			const hasAttachments = Boolean(attachments && attachments.length > 0);
			if (!trimmed && !hasAttachments) return;
			const resolvedThreadId = threadId !== undefined ? threadId : (get().activeThreadIdByBot[botId] ?? null);
			const gen = modeSwitchGeneration;
			const clientMessageId = crypto.randomUUID?.() ?? `cm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			const optimisticId = `optimistic:${clientMessageId}`;
			const isQueuedBehindActive = get().runs.some(
				r =>
					r.botId === botId &&
					!r.groupId &&
					(r.threadId ?? null) === resolvedThreadId &&
					(r.state === "running" || r.state === "queued") &&
					!isSilentBackgroundBotRun(r, get().routines),
			);
			const optimisticMessage: BotMessage = {
				id: optimisticId,
				botId,
				...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
				runId: null,
				role: "user",
				source: "chat",
				content: trimmed,
				clientMessageId,
				...(hasAttachments ? { attachments } : {}),
				createdAt: Date.now(),
			};
			set(state =>
				resolvedThreadId
					? {
							threadMessages: {
								...state.threadMessages,
								[resolvedThreadId]: [...(state.threadMessages[resolvedThreadId] ?? []), optimisticMessage],
							},
							...(isQueuedBehindActive
								? { optimisticQueuedIds: { ...state.optimisticQueuedIds, [optimisticId]: true } }
								: {}),
						}
					: {
							messages: {
								...state.messages,
								[botId]: [...(state.messages[botId] ?? []), optimisticMessage],
							},
							...(isQueuedBehindActive
								? { optimisticQueuedIds: { ...state.optimisticQueuedIds, [optimisticId]: true } }
								: {}),
						},
			);
			const wireAttachments = stripWireAttachments(attachments);
			let requestDispatched = false;
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					await bridge.sendMessage(botId, trimmed, wireAttachments, clientMessageId, resolvedThreadId);
					return;
				}
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				requestDispatched = true;
				await apiRequest(connection, `/api/bots/${botId}/messages`, {
					method: "POST",
					timeoutMs: hasAttachments ? 120_000 : 30_000,
					body: JSON.stringify({
						content: trimmed,
						clientMessageId,
						...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
						...(wireAttachments ? { attachments: wireAttachments } : {}),
					}),
				});
			} catch (error) {
				if (gen === modeSwitchGeneration) {
					const currentList = resolvedThreadId
						? (get().threadMessages[resolvedThreadId] ?? [])
						: (get().messages[botId] ?? []);
					const alreadyConfirmed = currentList.some(
						m => !m.id.startsWith("optimistic:") && m.clientMessageId === clientMessageId,
					);
					if (alreadyConfirmed) {
						set(state => {
							const nextQueued = { ...state.optimisticQueuedIds };
							delete nextQueued[optimisticId];
							return resolvedThreadId
								? {
										threadMessages: {
											...state.threadMessages,
											[resolvedThreadId]: (state.threadMessages[resolvedThreadId] ?? []).filter(
												m => m.id !== optimisticId,
											),
										},
										optimisticQueuedIds: nextQueued,
									}
								: {
										messages: {
											...state.messages,
											[botId]: (state.messages[botId] ?? []).filter(m => m.id !== optimisticId),
										},
										optimisticQueuedIds: nextQueued,
									};
						});
						return;
					}
					const recordUncertain = requestDispatched && isUncertainSendError(error);
					const targetKey = `bot:${botId}`;
					set(state => {
						const nextQueued = { ...state.optimisticQueuedIds };
						delete nextQueued[optimisticId];
						return {
							...(resolvedThreadId
								? {
										threadMessages: {
											...state.threadMessages,
											[resolvedThreadId]: (state.threadMessages[resolvedThreadId] ?? []).filter(
												m => m.id !== optimisticId,
											),
										},
									}
								: {
										messages: {
											...state.messages,
											[botId]: (state.messages[botId] ?? []).filter(m => m.id !== optimisticId),
										},
									}),
							optimisticQueuedIds: nextQueued,
							...(recordUncertain
								? {
										uncertainSendsByTarget: appendUncertainSend(state.uncertainSendsByTarget, targetKey, {
											clientMessageId,
											text: trimmed,
											attachmentIds: (attachments ?? []).map(att => att.id),
											recordedAt: Date.now(),
											...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
										}),
									}
								: {}),
						};
					});
				}
				throw error;
			}
		},

		deleteMessage: async (botId, messageId, threadId) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let deleted = false;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.deleteMessage !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				const res = await bridge.deleteMessage(botId, messageId, threadId);
				deleted = Boolean(res?.ok !== false && res?.deleted !== false);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				const qs = threadId ? `?threadId=${encodeURIComponent(threadId)}` : "";
				const res = await apiRequest<{ ok?: boolean; deleted?: boolean }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/messages/${encodeURIComponent(messageId)}${qs}`,
					{ method: "DELETE" },
				);
				deleted = Boolean(res?.ok !== false && res?.deleted !== false);
			}
			if (
				deleted &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				applyEvent({
					type: "message.deleted",
					botId,
					messageId,
					...(threadId !== undefined ? { threadId } : {}),
				});
			}
			return deleted;
		},

		createGroup: async input => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const group = await bridge.createGroup(input);
				if (gen !== modeSwitchGeneration) return group;
				set(state => ({
					groups: upsertById(state.groups, group),
					groupMessages: { ...state.groupMessages, [group.id]: state.groupMessages[group.id] ?? [] },
					groupMessagesLoaded: { ...state.groupMessagesLoaded, [group.id]: true },
					hasMoreGroupMessages: { ...state.hasMoreGroupMessages, [group.id]: false },
					activeTarget: { kind: "group", id: group.id },
				}));
				void get().loadGroupMessages(group.id);
				return group;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ group: BotGroup }>(connection, "/api/groups", {
				method: "POST",
				body: JSON.stringify(input),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.group;
			set(state => ({
				groups: upsertById(state.groups, res.group),
				groupMessages: { ...state.groupMessages, [res.group.id]: state.groupMessages[res.group.id] ?? [] },
				groupMessagesLoaded: { ...state.groupMessagesLoaded, [res.group.id]: true },
				hasMoreGroupMessages: { ...state.hasMoreGroupMessages, [res.group.id]: false },
				activeTarget: { kind: "group", id: res.group.id },
			}));
			void get().loadGroupMessages(res.group.id);
			return res.group;
		},

		updateGroup: async (groupId, patch) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const group = await bridge.updateGroup(groupId, patch);
				if (gen !== modeSwitchGeneration) return group;
				set(state => ({ groups: upsertById(state.groups, group) }));
				return group;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ group: BotGroup }>(connection, `/api/groups/${groupId}`, {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.group;
			set(state => ({ groups: upsertById(state.groups, res.group) }));
			return res.group;
		},

		transferGroupOwner: async (groupId, ownerBotId, reason) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const raw = await bridge.transferGroupOwner?.(groupId, ownerBotId, reason);
				const group = unwrapObjectPayload<BotGroup>(raw, ["group"]);
				if (!group?.id) return null;
				if (gen !== modeSwitchGeneration) return group;
				set(state => ({ groups: upsertById(state.groups, group) }));
				return group;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const raw = await apiRequest<BotGroup | { group?: BotGroup }>(
				connection,
				`/api/groups/${encodeURIComponent(groupId)}/owner`,
				{
					method: "POST",
					body: JSON.stringify({
						ownerBotId,
						...(reason !== undefined ? { reason } : {}),
					}),
				},
			);
			const group = unwrapObjectPayload<BotGroup>(raw, ["group"]);
			if (!group?.id) return null;
			if (gen !== modeSwitchGeneration || get().connection !== connection) return group;
			set(state => ({ groups: upsertById(state.groups, group) }));
			return group;
		},

		deleteGroup: async groupId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteGroup(groupId);
				if (gen !== modeSwitchGeneration) return;
				applyEvent({ type: "group.deleted", groupId });
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest(connection, `/api/groups/${groupId}`, { method: "DELETE" });
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			applyEvent({ type: "group.deleted", groupId });
		},

		startGroupSession: async (groupId, input) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.startGroupSession !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.startGroupSession(groupId, input);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotGroupSession | { session?: BotGroupSession | null }>(
					connection,
					`/api/groups/${encodeURIComponent(groupId)}/sessions`,
					{
						method: "POST",
						body: JSON.stringify(input),
					},
				);
			}
			const session = unwrapObjectPayload<BotGroupSession>(raw, ["session"]);
			if (
				session?.id &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				set(state => ({ groupSessions: upsertGroupSession(state.groupSessions, session) }));
			}
			return session;
		},

		pauseGroupSession: async (groupId, sessionId) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.pauseGroupSession !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.pauseGroupSession(groupId, sessionId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotGroupSession | { session?: BotGroupSession | null }>(
					connection,
					`/api/groups/${encodeURIComponent(groupId)}/sessions/${encodeURIComponent(sessionId)}/pause`,
					{ method: "POST", body: JSON.stringify({}) },
				);
			}
			const session = unwrapObjectPayload<BotGroupSession>(raw, ["session"]);
			if (
				session?.id &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				set(state => ({ groupSessions: upsertGroupSession(state.groupSessions, session) }));
			}
			return session;
		},

		resumeGroupSession: async (groupId, sessionId, guidance) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.resumeGroupSession !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.resumeGroupSession(groupId, sessionId, guidance);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotGroupSession | { session?: BotGroupSession | null }>(
					connection,
					`/api/groups/${encodeURIComponent(groupId)}/sessions/${encodeURIComponent(sessionId)}/resume`,
					{
						method: "POST",
						body: JSON.stringify(guidance?.trim() ? { guidance: guidance.trim() } : {}),
					},
				);
			}
			const session = unwrapObjectPayload<BotGroupSession>(raw, ["session"]);
			if (
				session?.id &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				set(state => ({ groupSessions: upsertGroupSession(state.groupSessions, session) }));
			}
			return session;
		},

		extendGroupSession: async (groupId, sessionId, extraRounds = 1) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.extendGroupSession !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				raw = await bridge.extendGroupSession(groupId, sessionId, extraRounds);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotGroupSession | { session?: BotGroupSession | null }>(
					connection,
					`/api/groups/${encodeURIComponent(groupId)}/sessions/${encodeURIComponent(sessionId)}/extend`,
					{
						method: "POST",
						body: JSON.stringify({ extraRounds }),
					},
				);
			}
			const session = unwrapObjectPayload<BotGroupSession>(raw, ["session"]);
			if (
				session?.id &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				set(state => ({ groupSessions: upsertGroupSession(state.groupSessions, session) }));
			}
			return session;
		},

		cancelGroupSession: async sessionId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const raw = await bridge.cancelGroupSession?.(sessionId);
				if (gen !== modeSwitchGeneration) return;
				const session = unwrapObjectPayload<BotGroupSession>(raw, ["session"]);
				if (session?.id) {
					set(state => ({ groupSessions: upsertGroupSession(state.groupSessions, session) }));
				}
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const raw = await apiRequest<BotGroupSession | { session?: BotGroupSession | null }>(
				connection,
				`/api/groups/sessions/${encodeURIComponent(sessionId)}/cancel`,
				{ method: "POST" },
			);
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			const session = unwrapObjectPayload<BotGroupSession>(raw, ["session"]);
			if (session?.id) {
				set(state => ({ groupSessions: upsertGroupSession(state.groupSessions, session) }));
			}
		},

		archiveGroup: async (groupId, archived) => {
			const gen = modeSwitchGeneration;
			const applyArchivedState = (group: BotGroup | null) => {
				const archivedKey = `group:${groupId}`;
				if (archived) clearPendingGroupNotifyTimer(groupId);
				set(state => {
					const nextGroups = group?.id ? upsertById(state.groups, group) : state.groups;
					if (!archived) return { groups: nextGroups };
					const nextUnread = { ...state.unreadCounts };
					delete nextUnread[archivedKey];
					const nextFailed = { ...state.failedAttention };
					delete nextFailed[archivedKey];
					const prevSummary = state.targetSummaries[archivedKey];
					const nextSummaries =
						prevSummary && prevSummary.unreadCount > 0
							? {
									...state.targetSummaries,
									[archivedKey]: { ...prevSummary, unreadCount: 0, lastReadAt: Date.now() },
								}
							: state.targetSummaries;
					return {
						groups: nextGroups,
						unreadCounts: nextUnread,
						failedAttention: nextFailed,
						targetSummaries: nextSummaries,
					};
				});
				if (archived) persistMarkRead(archivedKey);
			};
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const raw = bridge.archiveGroup
					? await bridge.archiveGroup(groupId, archived)
					: await bridge.updateGroup(groupId, { archived });
				if (gen !== modeSwitchGeneration) return;
				applyArchivedState(unwrapObjectPayload<BotGroup>(raw, ["group"]));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const raw = await apiRequest<BotGroup | { group?: BotGroup }>(
				connection,
				`/api/groups/${encodeURIComponent(groupId)}/archive`,
				{
					method: "POST",
					body: JSON.stringify({ archived }),
				},
			);
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			applyArchivedState(unwrapObjectPayload<BotGroup>(raw, ["group"]));
		},

		clearGroupMessages: async groupId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let result: { ok: boolean; clearedCount: number };
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.clearGroupMessages !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				result = await bridge.clearGroupMessages(groupId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				result = await apiRequest<{ ok: boolean; clearedCount: number }>(
					connection,
					`/api/groups/${encodeURIComponent(groupId)}/clear`,
					{ method: "POST", body: JSON.stringify({}) },
				);
			}
			if (
				result.ok !== false &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				applyEvent({
					type: "group.messages.cleared",
					groupId,
					clearedCount: result.clearedCount,
				});
			}
			return result;
		},

		loadGroupMessages: async groupId => {
			const gen = modeSwitchGeneration;
			const groupLoadGen = loadGroupMessagesGenByGroup.get(groupId) ?? 0;
			const bridge = getLocalBotsBridge();
			let incoming: BotGroupMessage[];
			if (!isRemoteTransport(get())) {
				if (!bridge) {
					set(state =>
						state.groups.some(g => g.id === groupId)
							? { groupMessagesLoaded: { ...state.groupMessagesLoaded, [groupId]: true } }
							: state,
					);
					return;
				}
				try {
					incoming = await bridge.loadGroupMessages(groupId);
				} catch {
					if (gen === modeSwitchGeneration && (loadGroupMessagesGenByGroup.get(groupId) ?? 0) === groupLoadGen) {
						failedMessageLoadTargets.add(`group:${groupId}`);
						set(state =>
							state.groups.some(g => g.id === groupId)
								? { groupMessagesLoaded: { ...state.groupMessagesLoaded, [groupId]: true } }
								: state,
						);
					}
					return;
				}
				if (gen !== modeSwitchGeneration || (loadGroupMessagesGenByGroup.get(groupId) ?? 0) !== groupLoadGen)
					return;
			} else {
				const connection = get().connection;
				if (!connection) return;
				const matchedSaved =
					get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl)
						: undefined;
				const candidateUrls = getSavedHostCandidateUrls(matchedSaved, connection.baseUrl);
				try {
					const res = await apiRequest<{ messages: BotGroupMessage[] }>(
						connection,
						`/api/groups/${groupId}/messages`,
						{ alternateBaseUrls: candidateUrls },
					);
					if (
						gen !== modeSwitchGeneration ||
						get().connection !== connection ||
						(loadGroupMessagesGenByGroup.get(groupId) ?? 0) !== groupLoadGen
					) {
						return;
					}
					incoming = res.messages;
				} catch {
					if (
						gen === modeSwitchGeneration &&
						get().connection === connection &&
						(loadGroupMessagesGenByGroup.get(groupId) ?? 0) === groupLoadGen
					) {
						failedMessageLoadTargets.add(`group:${groupId}`);
						set(state =>
							state.groups.some(g => g.id === groupId)
								? { groupMessagesLoaded: { ...state.groupMessagesLoaded, [groupId]: true } }
								: state,
						);
						scheduleMessageLoadRetry();
					}
					return;
				}
			}
			// Bridge offline group message gaps so reconnect never creates a silent middle hole.
			const initialPrevGroup = get().groupMessages[groupId] ?? [];
			const groupGapInfo = hasMessageWindowGap(initialPrevGroup, incoming, GROUP_MESSAGE_PAGE_SIZE);
			let bridgedGroupIncoming = incoming;
			let unbridgedGroupGap = false;
			if (groupGapInfo.hasGap) {
				const seenBridgeIds = new Set(incoming.map(m => m.id));
				let cursor = groupGapInfo.incomingEarliestCreatedAt;
				let inclusiveCursor = true;
				let bridgedFully = false;
				const connectionForBridge = isRemoteTransport(get()) ? get().connection : null;
				const matchedSavedBridge =
					connectionForBridge && get().hostMode === "remote"
						? findMatchingSavedRemoteHost(get().savedRemoteHosts, connectionForBridge.baseUrl)
						: undefined;
				const bridgeCandidateUrls = connectionForBridge
					? getSavedHostCandidateUrls(matchedSavedBridge, connectionForBridge.baseUrl)
					: undefined;
				for (let pageIdx = 0; pageIdx < MAX_GAP_BRIDGE_PAGES; pageIdx += 1) {
					const queryBefore = inclusiveCursor ? cursor + 1 : cursor;
					let olderPage: BotGroupMessage[];
					try {
						if (!isRemoteTransport(get()) && bridge) {
							olderPage = await bridge.loadGroupMessages(groupId, {
								limit: GROUP_MESSAGE_PAGE_SIZE,
								beforeCreatedAt: queryBefore,
							});
						} else if (connectionForBridge) {
							const pageRes = await apiRequest<{ messages: BotGroupMessage[] }>(
								connectionForBridge,
								`/api/groups/${groupId}/messages?limit=${GROUP_MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(String(queryBefore))}`,
								{ alternateBaseUrls: bridgeCandidateUrls },
							);
							olderPage = pageRes.messages ?? [];
						} else {
							break;
						}
					} catch {
						break;
					}
					if (
						gen !== modeSwitchGeneration ||
						(connectionForBridge && get().connection !== connectionForBridge) ||
						(loadGroupMessagesGenByGroup.get(groupId) ?? 0) !== groupLoadGen
					) {
						return;
					}
					const uniquePage = olderPage.filter(m => !seenBridgeIds.has(m.id));
					for (const m of uniquePage) seenBridgeIds.add(m.id);
					if (uniquePage.length > 0) {
						bridgedGroupIncoming = [...uniquePage, ...bridgedGroupIncoming];
					}
					let pageEarliest = Number.POSITIVE_INFINITY;
					let overlapped = false;
					for (const m of olderPage) {
						if (groupGapInfo.olderExistingIds.has(m.id)) overlapped = true;
						if (m.createdAt < pageEarliest) pageEarliest = m.createdAt;
					}
					if (
						overlapped ||
						olderPage.length < GROUP_MESSAGE_PAGE_SIZE ||
						(Number.isFinite(pageEarliest) && pageEarliest <= groupGapInfo.prevLatestCreatedAt)
					) {
						bridgedFully = true;
						break;
					}
					if (Number.isFinite(pageEarliest) && pageEarliest < cursor) {
						cursor = pageEarliest;
						inclusiveCursor = true;
					} else if (inclusiveCursor) {
						inclusiveCursor = false;
					} else {
						break;
					}
				}
				unbridgedGroupGap = !bridgedFully;
			}
			const key = `group:${groupId}`;
			const isActiveGroup = get().activeTarget?.kind === "group" && get().activeTarget?.id === groupId;
			const pending = isActiveGroup ? pendingUnreadDividerByTarget.get(key) : undefined;
			let applied = false;
			let persistReadAt: number | null = null;
			set(state => {
				const group = state.groups.find(g => g.id === groupId);
				if (!group) return state;
				applied = true;
				const prevGroupList = state.groupMessages[groupId] ?? [];
				let merged: BotGroupMessage[];
				if (unbridgedGroupGap && bridgedGroupIncoming.length > 0) {
					let bridgedEarliest = Number.POSITIVE_INFINITY;
					for (const m of bridgedGroupIncoming) {
						if (m.createdAt < bridgedEarliest) bridgedEarliest = m.createdAt;
					}
					const retainedForMerge = prevGroupList.filter(
						m => m.id.startsWith("optimistic:") || m.createdAt >= bridgedEarliest,
					);
					const droppedPreGap = prevGroupList.filter(
						m => !m.id.startsWith("optimistic:") && m.createdAt < bridgedEarliest,
					);
					merged = mergeGroupMessages(retainedForMerge, bridgedGroupIncoming);
					if (droppedPreGap.length > 0) {
						const keepUrls = collectBlobUrls(merged, state.draftsByTarget[key]?.attachments);
						for (const dropped of droppedPreGap) revokeBlobUrls(dropped.attachments, keepUrls);
					}
				} else if (bridgedGroupIncoming.length === 0) {
					const retained = prevGroupList.filter(m => m.id.startsWith("optimistic:"));
					const removed = prevGroupList.filter(m => !m.id.startsWith("optimistic:"));
					if (removed.length > 0) {
						const keepUrls = collectBlobUrls(retained, state.draftsByTarget[key]?.attachments);
						for (const dropped of removed) revokeBlobUrls(dropped.attachments, keepUrls);
					}
					merged = retained;
				} else {
					merged = mergeGroupMessages(prevGroupList, bridgedGroupIncoming);
				}
				let nextDividers = state.unreadDividerMessageIdByTarget;
				if (pending && isActiveGroup) {
					const list = merged.filter(m =>
						shouldCountGroupMessageUnread(m, null, {
							groupSessions: state.groupSessions,
							runs: state.runs,
							routines: state.routines,
						}),
					);
					const firstUnread =
						pending.lastReadAt !== null
							? list.find(m =>
									shouldCountGroupMessageUnread(m, pending.lastReadAt, {
										groupSessions: state.groupSessions,
										runs: state.runs,
										routines: state.routines,
									}),
								)
							: list[Math.max(0, list.length - pending.unreadCount)];
					if (firstUnread) {
						nextDividers = { ...state.unreadDividerMessageIdByTarget, [key]: firstUnread.id };
					}
				}
				const prevHasMore = state.hasMoreGroupMessages[groupId];
				const nextHasMore = unbridgedGroupGap
					? true
					: prevHasMore === false
						? false
						: incoming.length >= GROUP_MESSAGE_PAGE_SIZE;
				const activelyViewed = isTargetActivelyViewed(state.activeTarget, key);
				const isArchived = Boolean(group.archived);
				const prevSummary = state.targetSummaries[key];
				const prevLastReadAt = prevSummary?.lastReadAt ?? null;
				const latestMeta = resolveLatestVisibleGroupMessageMeta(merged);
				const nextUnread = { ...state.unreadCounts };
				const nextSummaries = { ...state.targetSummaries };
				if (activelyViewed) {
					const hadUnread = (state.unreadCounts[key] ?? 0) > 0 || (prevSummary?.unreadCount ?? 0) > 0;
					delete nextUnread[key];
					const candidateReadAt = latestMeta.lastMessageAt ?? prevLastReadAt;
					const nextReadAt =
						candidateReadAt !== null ? Math.max(prevLastReadAt ?? 0, candidateReadAt) : prevLastReadAt;
					if (nextReadAt !== null && (hadUnread || prevLastReadAt === null || nextReadAt > prevLastReadAt)) {
						persistReadAt = nextReadAt;
					}
					if (latestMeta.lastMessageAt !== null || prevSummary) {
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, latestMeta.lastMessageAt ?? 0) || null,
							lastPreview:
								latestMeta.lastMessageAt !== null &&
								latestMeta.lastMessageAt >= (prevSummary?.lastMessageAt ?? 0)
									? (latestMeta.lastPreview ?? prevSummary?.lastPreview ?? null)
									: (prevSummary?.lastPreview ?? latestMeta.lastPreview ?? null),
							unreadCount: 0,
							lastReadAt: nextReadAt,
						};
					}
				} else if (isArchived) {
					delete nextUnread[key];
					if (prevSummary && prevSummary.unreadCount > 0) {
						nextSummaries[key] = { ...prevSummary, unreadCount: 0 };
					}
				} else {
					const reconciledUnread = countGroupUnreadMessages(merged, prevLastReadAt, {
						groupSessions: state.groupSessions,
						runs: state.runs,
						routines: state.routines,
						groupId,
					});
					const oldestLoaded = merged[0]?.createdAt ?? Number.POSITIVE_INFINITY;
					const coversUnreadWindow = !nextHasMore || (prevLastReadAt !== null && oldestLoaded <= prevLastReadAt);
					const effectiveUnread = coversUnreadWindow
						? reconciledUnread
						: Math.max(state.unreadCounts[key] ?? 0, reconciledUnread);
					if (effectiveUnread > 0) {
						nextUnread[key] = effectiveUnread;
					} else {
						delete nextUnread[key];
					}
					if (latestMeta.lastMessageAt !== null || prevSummary) {
						nextSummaries[key] = {
							lastMessageAt: Math.max(prevSummary?.lastMessageAt ?? 0, latestMeta.lastMessageAt ?? 0) || null,
							lastPreview:
								latestMeta.lastMessageAt !== null &&
								latestMeta.lastMessageAt >= (prevSummary?.lastMessageAt ?? 0)
									? (latestMeta.lastPreview ?? prevSummary?.lastPreview ?? null)
									: (prevSummary?.lastPreview ?? latestMeta.lastPreview ?? null),
							unreadCount: effectiveUnread,
							lastReadAt: prevLastReadAt,
						};
					}
				}
				const reconciled = reconcileUncertainSendsByIds(
					state,
					key,
					bridgedGroupIncoming
						.filter(m => m.senderKind === "user" && typeof m.clientMessageId === "string")
						.map(m => m.clientMessageId!),
				);
				return {
					groupMessages: {
						...state.groupMessages,
						[groupId]: merged,
					},
					groupMessagesLoaded: {
						...state.groupMessagesLoaded,
						[groupId]: true,
					},
					hasMoreGroupMessages: {
						...state.hasMoreGroupMessages,
						[groupId]: nextHasMore,
					},
					unreadCounts: nextUnread,
					targetSummaries: nextSummaries,
					unreadDividerMessageIdByTarget: nextDividers,
					...(reconciled.uncertainSendsByTarget
						? { uncertainSendsByTarget: reconciled.uncertainSendsByTarget }
						: {}),
					...(reconciled.lateConfirmedSendsByTarget
						? { lateConfirmedSendsByTarget: reconciled.lateConfirmedSendsByTarget }
						: {}),
				};
			});
			if (applied) {
				failedMessageLoadTargets.delete(key);
				if (failedMessageLoadTargets.size === 0) messageLoadRetryAttempt = 0;
				if (pending) pendingUnreadDividerByTarget.delete(key);
				if (persistReadAt !== null) persistMarkRead(key, persistReadAt);
			}
		},

		loadOlderGroupMessages: async groupId => {
			const loadingKey = `group:${groupId}`;
			if (get().loadingOlderByTarget[loadingKey]) return 0;
			const existing = get().groupMessages[groupId] ?? [];
			const persisted = existing.filter(m => !m.id.startsWith("optimistic:"));
			if (persisted.length === 0) return 0;
			let earliest = Number.POSITIVE_INFINITY;
			for (const msg of persisted) {
				if (msg.createdAt < earliest) earliest = msg.createdAt;
			}
			if (!Number.isFinite(earliest)) return 0;
			const gen = modeSwitchGeneration;
			const groupLoadGen = loadGroupMessagesGenByGroup.get(groupId) ?? 0;
			set(state => ({
				loadingOlderByTarget: { ...state.loadingOlderByTarget, [loadingKey]: true },
			}));
			let loadedCount = 0;
			try {
				const bridge = getLocalBotsBridge();
				const fetchOlderPage = async (beforeTs: number): Promise<BotGroupMessage[]> => {
					if (!isRemoteTransport(get()) && bridge) {
						return await bridge.loadGroupMessages(groupId, {
							limit: GROUP_MESSAGE_PAGE_SIZE,
							beforeCreatedAt: beforeTs,
						});
					}
					const connection = get().connection;
					if (!connection) throw new Error(translate("bots.error.notConnected"));
					const matchedSaved =
						get().hostMode === "remote"
							? findMatchingSavedRemoteHost(get().savedRemoteHosts, connection.baseUrl)
							: undefined;
					const res = await apiRequest<{ messages: BotGroupMessage[] }>(
						connection,
						`/api/groups/${groupId}/messages?limit=${GROUP_MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(String(beforeTs))}`,
						{ alternateBaseUrls: getSavedHostCandidateUrls(matchedSaved, connection.baseUrl) },
					);
					return res.messages ?? [];
				};
				let older = await fetchOlderPage(earliest);
				if (gen !== modeSwitchGeneration || (loadGroupMessagesGenByGroup.get(groupId) ?? 0) !== groupLoadGen)
					return 0;
				const currentIds = new Set((get().groupMessages[groupId] ?? []).map(m => m.id));
				let uniqueOlder = older.filter(m => !currentIds.has(m.id));
				if (older.length >= GROUP_MESSAGE_PAGE_SIZE && uniqueOlder.length === 0) {
					let pageMin = Number.POSITIVE_INFINITY;
					for (const m of older) {
						if (m.createdAt < pageMin) pageMin = m.createdAt;
					}
					if (Number.isFinite(pageMin) && pageMin < earliest) {
						older = await fetchOlderPage(pageMin);
						if (gen !== modeSwitchGeneration || (loadGroupMessagesGenByGroup.get(groupId) ?? 0) !== groupLoadGen)
							return 0;
						const refreshedIds = new Set((get().groupMessages[groupId] ?? []).map(m => m.id));
						uniqueOlder = older.filter(m => !refreshedIds.has(m.id));
					}
				}
				set(state => {
					const current = state.groupMessages[groupId] ?? [];
					const seen = new Set(current.map(m => m.id));
					const dedupedOlder = uniqueOlder.filter(m => !seen.has(m.id));
					loadedCount = dedupedOlder.length;
					return {
						groupMessages: {
							...state.groupMessages,
							[groupId]: dedupedOlder.length > 0 ? [...dedupedOlder, ...current] : current,
						},
						hasMoreGroupMessages: {
							...state.hasMoreGroupMessages,
							[groupId]: older.length >= GROUP_MESSAGE_PAGE_SIZE && dedupedOlder.length > 0,
						},
					};
				});
				return loadedCount;
			} finally {
				set(state => {
					if (!(loadingKey in state.loadingOlderByTarget)) return {};
					const next = { ...state.loadingOlderByTarget };
					delete next[loadingKey];
					return { loadingOlderByTarget: next };
				});
			}
		},

		sendGroupMessage: async (groupId, content, attachments) => {
			const trimmed = content.trim();
			const hasAttachments = Boolean(attachments && attachments.length > 0);
			if (!trimmed && !hasAttachments) return;
			const gen = modeSwitchGeneration;
			const clientMessageId = crypto.randomUUID?.() ?? `cm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			const optimisticId = `optimistic:${clientMessageId}`;
			const optimisticMessage: BotGroupMessage = {
				id: optimisticId,
				groupId,
				runId: null,
				senderKind: "user",
				senderBotId: null,
				content: trimmed,
				clientMessageId,
				mentions: [],
				intent: "visible",
				...(hasAttachments ? { attachments } : {}),
				createdAt: Date.now(),
			};
			set(state => ({
				groupMessages: {
					...state.groupMessages,
					[groupId]: [...(state.groupMessages[groupId] ?? []), optimisticMessage],
				},
			}));
			const wireAttachments = stripWireAttachments(attachments);
			let requestDispatched = false;
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					await bridge.sendGroupMessage(groupId, trimmed, wireAttachments, clientMessageId);
					return;
				}
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				requestDispatched = true;
				await apiRequest(connection, `/api/groups/${groupId}/messages`, {
					method: "POST",
					timeoutMs: hasAttachments ? 120_000 : 30_000,
					body: JSON.stringify({
						content: trimmed,
						clientMessageId,
						...(wireAttachments ? { attachments: wireAttachments } : {}),
					}),
				});
			} catch (error) {
				if (gen === modeSwitchGeneration) {
					const alreadyConfirmed = (get().groupMessages[groupId] ?? []).some(
						m => !m.id.startsWith("optimistic:") && m.clientMessageId === clientMessageId,
					);
					if (alreadyConfirmed) {
						set(state => ({
							groupMessages: {
								...state.groupMessages,
								[groupId]: (state.groupMessages[groupId] ?? []).filter(m => m.id !== optimisticId),
							},
						}));
						return;
					}
					const recordUncertain = requestDispatched && isUncertainSendError(error);
					const targetKey = `group:${groupId}`;
					set(state => ({
						groupMessages: {
							...state.groupMessages,
							[groupId]: (state.groupMessages[groupId] ?? []).filter(m => m.id !== optimisticId),
						},
						...(recordUncertain
							? {
									uncertainSendsByTarget: appendUncertainSend(state.uncertainSendsByTarget, targetKey, {
										clientMessageId,
										text: trimmed,
										attachmentIds: (attachments ?? []).map(att => att.id),
										recordedAt: Date.now(),
									}),
								}
							: {}),
					}));
				}
				throw error;
			}
		},

		listSkills: async botId => {
			const gen = modeSwitchGeneration;
			const targetBotId = botId || get().activeBotId || get().bots[0]?.id;
			const cacheKey = targetBotId ?? "__default__";
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listSkills === "function") {
					const skills = await bridge.listSkills(targetBotId).catch(() => []);
					if (gen !== modeSwitchGeneration) return skills;
					set(state => ({ skillsByBot: { ...state.skillsByBot, [cacheKey]: skills } }));
					return skills;
				}
				return [];
			}
			const connection = get().connection;
			if (!connection || !targetBotId) return [];
			try {
				const res = await apiRequest<{ skills: BotSkillItem[] }>(
					connection,
					`/api/bots/${encodeURIComponent(targetBotId)}/skills`,
					{ timeoutMs: 90_000 },
				);
				const skills = Array.isArray(res.skills) ? res.skills : [];
				if (gen !== modeSwitchGeneration || get().connection !== connection) return skills;
				set(state => ({ skillsByBot: { ...state.skillsByBot, [cacheKey]: skills } }));
				return skills;
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return [];
				return [];
			}
		},

		answerViewCard: async (targetKind, targetId, messageId, answer, dismissed = false) => {
			const gen = modeSwitchGeneration;
			const nextState = dismissed ? ("dismissed" as const) : ("answered" as const);
			const applyCardPatch = (patch: { state: "pending" | "answered" | "dismissed"; answer?: string }) => {
				if (targetKind === "group") {
					set(state => ({
						groupMessages: {
							...state.groupMessages,
							[targetId]: (state.groupMessages[targetId] ?? []).map(msg =>
								msg.id === messageId && msg.viewCard
									? { ...msg, viewCard: { ...msg.viewCard, state: patch.state, answer: patch.answer } }
									: msg,
							),
						},
					}));
				} else {
					set(state => {
						let mainChanged = false;
						const nextMainList = (state.messages[targetId] ?? []).map(msg => {
							if (msg.id === messageId && msg.viewCard) {
								mainChanged = true;
								return { ...msg, viewCard: { ...msg.viewCard, state: patch.state, answer: patch.answer } };
							}
							return msg;
						});
						let threadChanged = false;
						let nextThreadMessages = state.threadMessages;
						for (const [tid, list] of Object.entries(state.threadMessages)) {
							let listChanged = false;
							const patchedList = list.map(msg => {
								if (msg.id === messageId && msg.botId === targetId && msg.viewCard) {
									listChanged = true;
									return { ...msg, viewCard: { ...msg.viewCard, state: patch.state, answer: patch.answer } };
								}
								return msg;
							});
							if (listChanged) {
								if (!threadChanged) {
									nextThreadMessages = { ...state.threadMessages };
									threadChanged = true;
								}
								nextThreadMessages[tid] = patchedList;
							}
						}
						if (!mainChanged && !threadChanged) return {};
						return {
							...(mainChanged ? { messages: { ...state.messages, [targetId]: nextMainList } } : {}),
							...(threadChanged ? { threadMessages: nextThreadMessages } : {}),
						};
					});
				}
			};
			let expectedConnection: BotHostConnection | null = null;
			const rollback = () => {
				if (gen !== modeSwitchGeneration) return;
				if (expectedConnection !== null && get().connection !== expectedConnection) return;
				applyCardPatch({ state: "pending", answer: undefined });
			};
			applyCardPatch({ state: nextState, answer });
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.answerViewCard === "function") {
					try {
						const res = await bridge.answerViewCard(targetKind, messageId, answer, dismissed);
						if (!res.ok) rollback();
						return res.ok;
					} catch {
						rollback();
						return false;
					}
				}
				return true;
			}
			const connection = get().connection;
			if (!connection) {
				rollback();
				return false;
			}
			expectedConnection = connection;
			const path =
				targetKind === "group"
					? `/api/groups/${encodeURIComponent(targetId)}/messages/${encodeURIComponent(messageId)}/view-card`
					: `/api/bots/${encodeURIComponent(targetId)}/messages/${encodeURIComponent(messageId)}/view-card`;
			try {
				const res = await apiRequest<{ ok: boolean }>(connection, path, {
					method: "PATCH",
					body: JSON.stringify({ answer, dismissed }),
				});
				if (!res.ok) rollback();
				return res.ok;
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return true;
				rollback();
				return false;
			}
		},

		answerDelegation: async (workRef, answer) => {
			const clean = answer.trim();
			if (!clean) return { ok: false, error: "Answer cannot be empty." };
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.answerDelegation !== "function") {
					return { ok: false, error: translate("bots.error.notConnected") };
				}
				try {
					return await bridge.answerDelegation(workRef, clean);
				} catch (error) {
					return { ok: false, error: error instanceof Error ? error.message : String(error) };
				}
			}
			const connection = get().connection;
			if (!connection) return { ok: false, error: translate("bots.error.notConnected") };
			try {
				return await apiRequest<{ ok: boolean; error?: string }>(
					connection,
					`/api/delegations/${encodeURIComponent(workRef.replace(/^#/, ""))}/answer`,
					{
						method: "POST",
						body: JSON.stringify({ answer: clean }),
					},
				);
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},

		cancelDelegation: async (workRef, reason) => {
			const cleanRef = workRef.replace(/^#/, "").trim();
			if (!cleanRef) {
				return { cancelled: false, workRef: cleanRef, error: "Invalid delegation reference." };
			}
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let result: BotCancelDelegationResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.cancelDelegation !== "function") {
					return { cancelled: false, workRef: cleanRef, error: translate("bots.error.notConnected") };
				}
				try {
					result = await bridge.cancelDelegation(cleanRef, reason);
				} catch (error) {
					return {
						cancelled: false,
						workRef: cleanRef,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					return { cancelled: false, workRef: cleanRef, error: translate("bots.error.notConnected") };
				}
				expectedConnection = connection;
				try {
					result = await apiRequest<BotCancelDelegationResult>(
						connection,
						`/api/delegations/${encodeURIComponent(cleanRef)}/cancel`,
						{
							method: "POST",
							body: JSON.stringify(reason ? { reason } : {}),
						},
					);
				} catch (error) {
					return {
						cancelled: false,
						workRef: cleanRef,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}
			if (
				result.cancelled &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const now = Date.now();
				set(state => {
					const target = state.delegations.find(d => d.workRef === cleanRef);
					if (!target || target.state === "cancelled") return {};
					return {
						delegations: state.delegations.map(d =>
							d.workRef === cleanRef ? { ...d, state: "cancelled", updatedAt: Math.max(d.updatedAt, now) } : d,
						),
					};
				});
			}
			return result;
		},

		cancelDelegations: async (workRefs, reason) => {
			const unique = [...new Set(workRefs.map(r => r.replace(/^#/, "").trim()).filter(Boolean))];
			if (unique.length === 0) return;
			await Promise.allSettled(unique.map(ref => get().cancelDelegation(ref, reason)));
		},

		retryDelegation: async workRef => {
			const cleanRef = workRef.replace(/^#/, "").trim();
			if (!cleanRef) {
				return { ok: false, workRef: "", previousWorkRef: cleanRef, error: "Invalid delegation reference." };
			}
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let result: BotRetryDelegationResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.retryDelegation !== "function") {
					return {
						ok: false,
						workRef: "",
						previousWorkRef: cleanRef,
						error: translate("bots.error.notConnected"),
					};
				}
				try {
					result = await bridge.retryDelegation(cleanRef);
				} catch (error) {
					return {
						ok: false,
						workRef: "",
						previousWorkRef: cleanRef,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					return {
						ok: false,
						workRef: "",
						previousWorkRef: cleanRef,
						error: translate("bots.error.notConnected"),
					};
				}
				expectedConnection = connection;
				try {
					result = await apiRequest<BotRetryDelegationResult>(
						connection,
						`/api/delegations/${encodeURIComponent(cleanRef)}/retry`,
						{ method: "POST", body: JSON.stringify({}) },
					);
				} catch (error) {
					return {
						ok: false,
						workRef: "",
						previousWorkRef: cleanRef,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}
			if (
				result.ok &&
				result.delegation &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const delegation = result.delegation;
				set(state => ({ delegations: upsertDelegation(state.delegations, delegation) }));
			}
			return result;
		},

		searchMessages: async (query, limit = 24) => {
			const trimmed = query.trim();
			if (trimmed.length < 2) return [];
			const localFallback = (): BotMessageSearchHit[] => {
				const needle = trimmed.toLowerCase();
				const state = get();
				const botNames = new Map(state.bots.map(b => [b.id, b.name]));
				const hits: BotMessageSearchHit[] = [];
				for (const [botId, list] of Object.entries(state.messages)) {
					for (const msg of list) {
						if (msg.role !== "user" && msg.role !== "assistant") continue;
						if (isHiddenBotStubMessage(msg)) continue;
						if (!msg.content.toLowerCase().includes(needle)) continue;
						hits.push({
							targetKind: "bot",
							targetId: botId,
							threadId: null,
							messageId: msg.id,
							runId: msg.runId,
							senderName: msg.role === "user" ? "You" : (botNames.get(msg.senderBotId ?? botId) ?? "Bot"),
							senderBotId: msg.role === "user" ? null : (msg.senderBotId ?? botId),
							snippet: msg.content.replace(/\s+/g, " ").trim().slice(0, 140),
							createdAt: msg.createdAt,
						});
					}
				}
				const activeThreadIds = new Set(
					Object.values(state.threadsByBot)
						.flat()
						.filter(th => !th.archived)
						.map(th => th.id),
				);
				for (const [tid, list] of Object.entries(state.threadMessages)) {
					if (!activeThreadIds.has(tid)) continue;
					for (const msg of list) {
						if (msg.role !== "user" && msg.role !== "assistant") continue;
						if (isHiddenBotStubMessage(msg)) continue;
						if (!msg.content.toLowerCase().includes(needle)) continue;
						hits.push({
							targetKind: "bot",
							targetId: msg.botId,
							threadId: tid,
							messageId: msg.id,
							runId: msg.runId,
							senderName: msg.role === "user" ? "You" : (botNames.get(msg.senderBotId ?? msg.botId) ?? "Bot"),
							senderBotId: msg.role === "user" ? null : (msg.senderBotId ?? msg.botId),
							snippet: msg.content.replace(/\s+/g, " ").trim().slice(0, 140),
							createdAt: msg.createdAt,
						});
					}
				}
				for (const [groupId, list] of Object.entries(state.groupMessages)) {
					for (const msg of list) {
						if (msg.senderKind !== "user" && msg.senderKind !== "bot") continue;
						if (!msg.content.toLowerCase().includes(needle)) continue;
						hits.push({
							targetKind: "group",
							targetId: groupId,
							messageId: msg.id,
							runId: msg.runId,
							senderName:
								msg.senderKind === "user"
									? "You"
									: (msg.senderBotId && botNames.get(msg.senderBotId)) || msg.companionLabel?.trim() || "Bot",
							senderBotId: msg.senderBotId,
							snippet: msg.content.replace(/\s+/g, " ").trim().slice(0, 140),
							createdAt: msg.createdAt,
						});
					}
				}
				hits.sort((a, b) => b.createdAt - a.createdAt);
				return hits.slice(0, limit);
			};
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.searchMessages === "function") {
					return await bridge.searchMessages(trimmed, limit);
				}
				return localFallback();
			}
			const connection = get().connection;
			if (!connection) return localFallback();
			try {
				const params = new URLSearchParams({ q: trimmed, limit: String(limit) });
				const res = await apiRequest<{ hits?: BotMessageSearchHit[] }>(
					connection,
					`/api/search/messages?${params.toString()}`,
				);
				return Array.isArray(res.hits) ? res.hits : [];
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return localFallback();
				throw error;
			}
		},

		searchMessagesAllHosts: async (query, limit = 30) => {
			const trimmed = query.trim();
			if (trimmed.length < 2) return [];
			const state = get();
			const activeKey = resolveActiveHostKey(state);
			const localLabel = state.localHostProfile.name.trim() || "Local";
			const resolveHostMeta = (
				hostKey: string,
			): { hostKey: string; hostName: string; hostMode: BotHostMode; hostId: string | null } => {
				if (hostKey === "local") {
					return { hostKey, hostName: localLabel, hostMode: "local", hostId: null };
				}
				if (hostKey === "local-docker") {
					return { hostKey, hostName: "Local Docker", hostMode: "local-docker", hostId: null };
				}
				const savedId = hostKey.startsWith("remote:") ? hostKey.slice("remote:".length) : null;
				const matched =
					(savedId ? state.savedRemoteHosts.find(h => h.id === savedId) : undefined) ??
					(state.connection?.baseUrl
						? findMatchingSavedRemoteHost(state.savedRemoteHosts, state.connection.baseUrl)
						: undefined);
				return {
					hostKey,
					hostName: matched?.name?.trim() || state.connection?.baseUrl || "Remote",
					hostMode: "remote",
					hostId: matched?.id ?? null,
				};
			};

			const tasks: Array<Promise<BotMultiHostSearchHit[]>> = [];

			// 1. Active host
			const activeMeta = resolveHostMeta(activeKey);
			tasks.push(
				get()
					.searchMessages(trimmed, limit)
					.then(hits => hits.map(hit => ({ ...hit, ...activeMeta })))
					.catch(() => []),
			);

			// 2. Local host if not currently active
			const bridge = getLocalBotsBridge();
			if (activeKey !== "local" && typeof bridge?.searchMessages === "function") {
				const localMeta = resolveHostMeta("local");
				tasks.push(
					bridge
						.searchMessages(trimmed, limit)
						.then(hits => (Array.isArray(hits) ? hits.map(hit => ({ ...hit, ...localMeta })) : []))
						.catch(() => []),
				);
			}

			// 3. Background local-docker + saved remote hosts with cached tokens
			const remoteTargets = new Map<string, { baseUrl: string; token: string }>();
			const dockerToken = backgroundHostTokens.get("local-docker");
			const dockerUrl = state.hostRostersByKey["local-docker"]?.resolvedBaseUrl;
			if (activeKey !== "local-docker" && dockerToken && dockerUrl) {
				remoteTargets.set("local-docker", { baseUrl: normalizeHostUrl(dockerUrl), token: dockerToken });
			}
			for (const saved of state.savedRemoteHosts) {
				const key = `remote:${saved.id}`;
				if (key === activeKey) continue;
				const token = backgroundHostTokens.get(key);
				const baseUrl = state.hostRostersByKey[key]?.resolvedBaseUrl ?? saved.baseUrl;
				if (!token || !baseUrl) continue;
				remoteTargets.set(key, { baseUrl: normalizeHostUrl(baseUrl), token });
			}
			const qs = new URLSearchParams({ q: trimmed, limit: String(limit) }).toString();
			for (const [hostKey, target] of remoteTargets) {
				if (!target.baseUrl) continue;
				const meta = resolveHostMeta(hostKey);
				tasks.push(
					apiRequest<{ hits?: BotMessageSearchHit[] }>(
						{ baseUrl: target.baseUrl, token: target.token },
						`/api/search/messages?${qs}`,
						{ timeoutMs: 5_000 },
					)
						.then(res => (Array.isArray(res.hits) ? res.hits.map(hit => ({ ...hit, ...meta })) : []))
						.catch(() => []),
				);
			}

			const settled = await Promise.allSettled(tasks);
			const deduped = new Map<string, BotMultiHostSearchHit>();
			for (const outcome of settled) {
				if (outcome.status !== "fulfilled") continue;
				for (const hit of outcome.value) {
					const dedupeKey = `${hit.hostKey}:${hit.targetKind}:${hit.targetId}:${hit.threadId ?? ""}:${hit.messageId}`;
					if (!deduped.has(dedupeKey)) {
						deduped.set(dedupeKey, hit);
					}
				}
			}
			return [...deduped.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
		},

		hasHostCapability: capability => {
			if (get().hostMode === "local") return true;
			return get().hostCapabilities.includes(capability);
		},

		createRoutine: async payload => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const routine = await bridge.createRoutine(payload);
				if (gen !== modeSwitchGeneration) return routine;
				set(state => ({ routines: upsertById(state.routines, routine) }));
				return routine;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ routine: BotRoutine }>(connection, `/api/bots/${payload.botId}/routines`, {
				method: "POST",
				body: JSON.stringify(payload),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.routine;
			set(state => ({ routines: upsertById(state.routines, res.routine) }));
			return res.routine;
		},

		updateRoutine: async (routineId, patch) => {
			const gen = modeSwitchGeneration;
			const previous = get().routines.find(routine => routine.id === routineId) ?? null;
			set(state => ({
				routines: state.routines.map(routine =>
					routine.id === routineId ? { ...routine, ...patch, updatedAt: Date.now() } : routine,
				),
			}));
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					if (!bridge.updateRoutine) throw new Error(translate("bots.error.routineEditUnavailable"));
					const routine = await bridge.updateRoutine(routineId, patch);
					if (gen !== modeSwitchGeneration) return routine;
					set(state => ({ routines: upsertById(state.routines, routine) }));
					return routine;
				}
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				const res = await apiRequest<{ routine: BotRoutine }>(connection, `/api/routines/${routineId}`, {
					method: "PATCH",
					body: JSON.stringify(patch),
				});
				if (gen !== modeSwitchGeneration || get().connection !== connection) return res.routine ?? null;
				if (res.routine) set(state => ({ routines: upsertById(state.routines, res.routine) }));
				return res.routine ?? null;
			} catch (error) {
				if (previous && gen === modeSwitchGeneration) {
					set(state => ({ routines: upsertById(state.routines, previous) }));
				}
				throw error;
			}
		},

		toggleRoutine: async routineId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const routine = await bridge.toggleRoutine(routineId);
				if (gen !== modeSwitchGeneration) return;
				set(state => ({ routines: upsertById(state.routines, routine) }));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ routine: BotRoutine }>(connection, `/api/routines/${routineId}/pause`, {
				method: "POST",
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			set(state => ({ routines: upsertById(state.routines, res.routine) }));
		},

		runRoutine: async routineId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.runRoutine(routineId);
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest(connection, `/api/routines/${routineId}/run`, { method: "POST" });
		},

		deleteRoutine: async routineId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.deleteRoutine(routineId);
				if (gen !== modeSwitchGeneration) return;
				set(state => ({ routines: state.routines.filter(r => r.id !== routineId) }));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest(connection, `/api/routines/${routineId}`, { method: "DELETE" });
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			set(state => ({ routines: state.routines.filter(r => r.id !== routineId) }));
		},

		resolveRoutineProposal: async (proposalId, approved) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const proposal = await bridge.resolveRoutineProposal(proposalId, approved);
				if (gen === modeSwitchGeneration && proposal) {
					set(state => ({ routineProposals: upsertById(state.routineProposals, proposal) }));
				}
				return proposal;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ proposal: BotRoutineProposal }>(
				connection,
				`/api/routine-proposals/${proposalId}/resolve`,
				{
					method: "POST",
					body: JSON.stringify({ approved }),
				},
			);
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.proposal;
			set(state => ({ routineProposals: upsertById(state.routineProposals, res.proposal) }));
			return res.proposal;
		},

		undoRoutineProposal: async proposalId => {
			const gen = modeSwitchGeneration;
			const applyRevertedState = (proposal: BotRoutineProposal) => {
				set(state => {
					let nextRoutines = state.routines;
					if (proposal.state === "reverted") {
						if (proposal.action === "create" && proposal.resultRoutineId) {
							nextRoutines = state.routines.filter(r => r.id !== proposal.resultRoutineId);
						} else if (proposal.previousRoutine) {
							nextRoutines = upsertById(state.routines, proposal.previousRoutine);
						}
					}
					return {
						routineProposals: upsertById(state.routineProposals, proposal),
						routines: nextRoutines,
					};
				});
			};
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const proposal = await bridge.undoRoutineProposal(proposalId);
				if (gen === modeSwitchGeneration && proposal) applyRevertedState(proposal);
				return proposal;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ proposal: BotRoutineProposal }>(
				connection,
				`/api/routine-proposals/${proposalId}/undo`,
				{ method: "POST" },
			);
			if (gen === modeSwitchGeneration && get().connection === connection) {
				applyRevertedState(res.proposal);
			}
			return res.proposal;
		},

		cancelRun: async runId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.cancelRun(runId);
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest(connection, `/api/runs/${runId}/cancel`, { method: "POST" });
		},

		steerActiveRun: async (botId, message, options) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let result: { ok: boolean; steeredRunId: string; removedQueuedRunId?: string | null } | null = null;
			let expectedConnection: BotHostConnection | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.steerRun !== "function") return null;
				result = (await bridge.steerRun(botId, message, options)) ?? null;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				result = await apiRequest<{ ok: boolean; steeredRunId: string; removedQueuedRunId?: string | null }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/steer`,
					{
						method: "POST",
						body: JSON.stringify({ message, ...(options ?? {}) }),
					},
				);
			}
			if (
				result?.ok &&
				result.removedQueuedRunId &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const removedId = result.removedQueuedRunId;
				set(state => ({
					runs: state.runs.map(r =>
						r.id === removedId && r.state === "queued"
							? {
									...r,
									state: "cancelled",
									endedAt: r.endedAt ?? Date.now(),
									error: r.error ?? "Steered into active run",
								}
							: r,
					),
				}));
			}
			return result;
		},

		editQueuedRun: async (runId, content) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let result: { run: BotRun; message: BotMessage | null } | null = null;
			let expectedConnection: BotHostConnection | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.editQueuedRun !== "function") return null;
				result = (await bridge.editQueuedRun(runId, content)) ?? null;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				result = await apiRequest<{ run: BotRun; message: BotMessage | null }>(
					connection,
					`/api/runs/${encodeURIComponent(runId)}/queued`,
					{
						method: "PATCH",
						body: JSON.stringify({ content }),
					},
				);
			}
			if (
				result &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const edited = result;
				set(state => {
					const patch: Partial<BotHostState> = {};
					if (edited.run) {
						patch.runs = upsertRun(state.runs, edited.run);
					}
					const updatedMsg = edited.message;
					if (updatedMsg) {
						if (updatedMsg.threadId) {
							const tid = updatedMsg.threadId;
							const current = state.threadMessages[tid];
							if (current) {
								const exists = current.some(msg => msg.id === updatedMsg.id);
								patch.threadMessages = {
									...state.threadMessages,
									[tid]: exists
										? current.map(msg => (msg.id === updatedMsg.id ? updatedMsg : msg))
										: [...current, updatedMsg],
								};
							}
						} else {
							const current = state.messages[updatedMsg.botId];
							if (current) {
								const exists = current.some(msg => msg.id === updatedMsg.id);
								patch.messages = {
									...state.messages,
									[updatedMsg.botId]: exists
										? current.map(msg => (msg.id === updatedMsg.id ? updatedMsg : msg))
										: [...current, updatedMsg],
								};
							}
						}
					}
					return patch;
				});
			}
			return result;
		},

		reorderQueuedRuns: async (botId, runIds, threadId) => {
			const gen = modeSwitchGeneration;
			const targetThreadId = threadId ?? null;
			const previousOrders = new Map<string, number | null | undefined>();
			for (const run of get().runs) {
				if (
					run.botId === botId &&
					!run.groupId &&
					run.state === "queued" &&
					(run.threadId ?? null) === targetThreadId
				) {
					previousOrders.set(run.id, run.queueOrder);
				}
			}
			set(state => {
				const nextRuns = applyQueueOrder(state.runs, botId, runIds, targetThreadId);
				return nextRuns === state.runs ? {} : { runs: nextRuns };
			});
			try {
				const bridge = getLocalBotsBridge();
				let returnedIds: string[] | null = null;
				let expectedConnection: BotHostConnection | null = null;
				if (!isRemoteTransport(get()) && bridge) {
					if (typeof bridge.reorderQueuedRuns !== "function") {
						if (gen === modeSwitchGeneration) {
							set(state => ({
								runs: state.runs.map(r =>
									previousOrders.has(r.id) ? { ...r, queueOrder: previousOrders.get(r.id) } : r,
								),
							}));
						}
						return null;
					}
					const raw = await bridge.reorderQueuedRuns(botId, runIds, threadId);
					returnedIds = Array.isArray(raw) ? raw : Array.isArray(raw?.runIds) ? raw.runIds : null;
				} else {
					const connection = get().connection;
					if (!connection) throw new Error(translate("bots.error.notConnected"));
					expectedConnection = connection;
					const raw = await apiRequest<{ runIds?: string[] } | string[]>(
						connection,
						`/api/bots/${encodeURIComponent(botId)}/queue/reorder`,
						{
							method: "POST",
							body: JSON.stringify({ runIds, threadId }),
						},
					);
					returnedIds = Array.isArray(raw) ? raw : Array.isArray(raw?.runIds) ? raw.runIds : null;
				}
				if (
					returnedIds &&
					gen === modeSwitchGeneration &&
					(expectedConnection === null || get().connection === expectedConnection)
				) {
					const canonicalIds = returnedIds;
					set(state => {
						const nextRuns = applyQueueOrder(state.runs, botId, canonicalIds, targetThreadId);
						return nextRuns === state.runs ? {} : { runs: nextRuns };
					});
				}
				return returnedIds;
			} catch (error) {
				if (gen === modeSwitchGeneration) {
					set(state => ({
						runs: state.runs.map(r =>
							previousOrders.has(r.id) ? { ...r, queueOrder: previousOrders.get(r.id) } : r,
						),
					}));
				}
				throw error;
			}
		},

		forkQueuedRunToBranch: async (runId, title) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let created: { thread: BotThread; messages: BotMessage[]; run: BotRun; message: BotMessage } | null = null;
			let expectedConnection: BotHostConnection | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.forkQueuedRunToBranch !== "function") return null;
				created = (await bridge.forkQueuedRunToBranch(runId, title)) ?? null;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				created = await apiRequest<{
					thread: BotThread;
					messages: BotMessage[];
					run: BotRun;
					message: BotMessage;
				}>(connection, `/api/runs/${encodeURIComponent(runId)}/fork-branch`, {
					method: "POST",
					body: JSON.stringify({ title }),
				});
			}
			if (
				created?.thread &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				const result = created;
				const botId = result.thread.botId;
				set(state => {
					const existingThreads = state.threadsByBot[botId] ?? [];
					const nextThreads = existingThreads.some(th => th.id === result.thread.id)
						? existingThreads.map(th => (th.id === result.thread.id ? result.thread : th))
						: [result.thread, ...existingThreads];
					const baseThreadMsgs = Array.isArray(result.messages) ? result.messages : [];
					const hydratedThreadMsgs =
						result.message && !baseThreadMsgs.some(m => m.id === result.message.id)
							? [...baseThreadMsgs, result.message]
							: baseThreadMsgs;
					const forkedSourceRun = state.runs.find(r => r.id === runId);
					const parentThreadId = result.thread.parentThreadId ?? forkedSourceRun?.threadId ?? null;
					const nextThreadMessages: Record<string, BotMessage[]> = {
						...state.threadMessages,
						[result.thread.id]: hydratedThreadMsgs,
					};
					let nextMessages = state.messages;
					if (parentThreadId) {
						const prevParentMsgs = state.threadMessages[parentThreadId];
						if (prevParentMsgs) {
							const removed: BotMessage[] = [];
							const filteredParentMsgs = prevParentMsgs.filter(m => {
								const drop = m.role === "user" && m.runId === runId;
								if (drop) removed.push(m);
								return !drop;
							});
							if (removed.length > 0) {
								for (const msg of removed) revokeBlobUrls(msg.attachments);
								nextThreadMessages[parentThreadId] = filteredParentMsgs;
							}
						}
					} else {
						const prevMainMsgs = state.messages[botId];
						if (prevMainMsgs) {
							const removed: BotMessage[] = [];
							const filteredMainMsgs = prevMainMsgs.filter(m => {
								const drop = m.role === "user" && m.runId === runId;
								if (drop) removed.push(m);
								return !drop;
							});
							if (removed.length > 0) {
								for (const msg of removed) revokeBlobUrls(msg.attachments);
								nextMessages = { ...state.messages, [botId]: filteredMainMsgs };
							}
						}
					}
					let nextRuns = state.runs;
					if (result.run) {
						if (result.run.id !== runId) {
							nextRuns = nextRuns.map(r =>
								r.id === runId && r.state === "queued"
									? {
											...r,
											state: "cancelled",
											endedAt: r.endedAt ?? Date.now(),
											error: r.error ?? "Forked to branch thread",
										}
									: r,
							);
						}
						nextRuns = upsertRun(nextRuns, result.run);
					}
					const prevThreadId = state.activeThreadIdByBot[botId] ?? null;
					const nextAside = syncAsideForThreadSwitch(state.asideByBot, botId, prevThreadId, result.thread.id);
					return {
						threadsByBot: { ...state.threadsByBot, [botId]: nextThreads },
						threadMessages: nextThreadMessages,
						...(nextMessages !== state.messages ? { messages: nextMessages } : {}),
						threadMessagesLoaded: { ...state.threadMessagesLoaded, [result.thread.id]: true },
						hasMoreMessagesByThread: {
							...state.hasMoreMessagesByThread,
							[result.thread.id]: hydratedThreadMsgs.length >= MESSAGE_PAGE_SIZE,
						},
						activeThreadIdByBot: { ...state.activeThreadIdByBot, [botId]: result.thread.id },
						...(nextAside !== state.asideByBot ? { asideByBot: nextAside } : {}),
						runs: nextRuns,
					};
				});
			}
			return created;
		},

		resolveApproval: async (approvalId, approved, choice) => {
			const gen = modeSwitchGeneration;
			const previous = get().approvals.find(a => a.id === approvalId);
			const nextState: BotApproval["state"] = approved ? "approved" : "denied";
			set(state => ({
				approvals: state.approvals.map(a =>
					a.id === approvalId ? { ...a, state: nextState, resolvedAt: Date.now() } : a,
				),
			}));
			try {
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get()) && bridge) {
					await bridge.resolveApproval(approvalId, approved, choice);
					return;
				}
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				await apiRequest(connection, `/api/approvals/${approvalId}/resolve`, {
					method: "POST",
					body: JSON.stringify(choice !== undefined ? { approved, choice } : { approved }),
				});
			} catch (error) {
				if (previous && gen === modeSwitchGeneration) {
					set(state => ({
						approvals: state.approvals.map(a => (a.id === approvalId ? previous : a)),
					}));
				}
				throw error;
			}
		},

		refreshComputer: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.getComputer === "function") {
					const computer = await bridge.getComputer(botId);
					if (gen !== modeSwitchGeneration) return computer;
					set(state => ({
						computers: { ...state.computers, [botId]: computer },
					}));
					return computer;
				}
				const snap = await bridge.bootstrap();
				if (gen !== modeSwitchGeneration) {
					return (
						snap.computers?.[botId] ?? {
							botId,
							mode: "local",
							state: "stopped",
							containerId: null,
							ip: null,
							takeover: false,
							controlState: "bot",
						}
					);
				}
				const bot = snap.bots.find(b => b.id === botId);
				const running = snap.runs.some(r => r.botId === botId && r.state === "running");
				const existing = snap.computers?.[botId] ?? get().computers[botId];
				const computer: BotComputer = existing ?? {
					botId,
					mode: "local",
					state: running || bot?.status === "ready" ? "running" : "stopped",
					containerId: null,
					ip: null,
					takeover: false,
					controlState: "bot",
					workDir: bot?.workDir,
				};
				set(state => ({
					computers: { ...state.computers, [botId]: computer },
				}));
				return computer;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer`);
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.computer;
			if (res.computer) {
				set(state => ({
					computers: { ...state.computers, [botId]: res.computer },
				}));
			}
			return res.computer;
		},

		refreshContainerStats: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get())) {
				if (bridge && typeof bridge.getStats === "function") {
					const stats = await bridge.getStats(botId);
					if (gen !== modeSwitchGeneration) return stats;
					set(state => ({
						containerStats: { ...state.containerStats, [botId]: stats },
					}));
					return stats;
				}
				return null;
			}
			const connection = get().connection;
			if (!connection) return null;
			const res = await apiRequest<{ stats: BotContainerStats }>(connection, `/api/bots/${botId}/computer/stats`);
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.stats;
			set(state => ({
				containerStats: { ...state.containerStats, [botId]: res.stats },
			}));
			return res.stats;
		},

		loadLogs: async (botId, limit = 200) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let logs: BotLogEntry[] = [];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listLogs === "function") {
					logs = await bridge.listLogs(botId, limit);
				}
				if (gen !== modeSwitchGeneration) return logs;
			} else {
				const connection = get().connection;
				if (!connection) return [];
				const path = botId
					? `/api/bots/${encodeURIComponent(botId)}/logs?limit=${encodeURIComponent(String(limit))}`
					: `/api/logs?limit=${encodeURIComponent(String(limit))}`;
				try {
					const res = await apiRequest<{ logs: BotLogEntry[] }>(connection, path);
					logs = res.logs ?? [];
				} catch (error) {
					if ((error as BotApiError | undefined)?.status === 404) {
						logs = [];
					} else {
						throw error;
					}
				}
				if (gen !== modeSwitchGeneration || get().connection !== connection) return logs;
			}
			set(state => {
				if (botId) {
					return { logsByBot: { ...state.logsByBot, [botId]: logs } };
				}
				const grouped: Record<string, BotLogEntry[]> = {};
				for (const item of logs) {
					const arr = grouped[item.botId];
					if (arr) arr.push(item);
					else grouped[item.botId] = [item];
				}
				return { logsByBot: grouped };
			});
			return logs;
		},

		clearLogErrorBadge: botId => {
			set(state => {
				if (!(botId in state.unreadLogErrorsByBot)) return {};
				const next = { ...state.unreadLogErrorsByBot };
				delete next[botId];
				return { unreadLogErrorsByBot: next };
			});
		},

		listMemories: async filter => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listMemories === "function") {
					return await bridge.listMemories(filter);
				}
				return [];
			}
			const stateNow = get();
			const connection = stateNow.connection;
			if (!connection) return [];
			const params = new URLSearchParams();
			if (filter?.scope) params.set("scope", filter.scope);
			if (filter?.scopeId) params.set("scopeId", filter.scopeId);
			if (filter?.kind) params.set("kind", filter.kind);
			if (filter?.query) params.set("q", filter.query);
			if (filter?.includeInvalidated) params.set("includeInvalidated", "true");
			if (filter?.limit) params.set("limit", String(filter.limit));
			const qs = params.toString();
			try {
				const res = await apiRequest<{ items: BotMemoryItem[] }>(connection, `/api/memory${qs ? `?${qs}` : ""}`);
				return res.items ?? [];
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return [];
				throw error;
			}
		},

		addMemory: async input => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.addMemory !== "function") throw new Error(translate("bots.error.localMemoryUnavailable"));
				return await bridge.addMemory(input);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ item: BotMemoryItem }>(connection, "/api/memory", {
				method: "POST",
				body: JSON.stringify(input),
			});
			return res.item;
		},

		updateMemory: async (id, patch) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.updateMemory !== "function")
					throw new Error(translate("bots.error.localMemoryUnavailable"));
				return await bridge.updateMemory(id, patch);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ item: BotMemoryItem }>(connection, `/api/memory/${encodeURIComponent(id)}`, {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			return res.item;
		},

		deleteMemory: async id => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.deleteMemory !== "function")
					throw new Error(translate("bots.error.localMemoryUnavailable"));
				const res = await bridge.deleteMemory(id);
				return res.ok;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest<{ ok: boolean }>(connection, `/api/memory/${encodeURIComponent(id)}`, {
				method: "DELETE",
			});
			return true;
		},

		loadRemoteModels: async (botId, options) => {
			if (!isRemoteTransport(get())) return [];
			const gen = modeSwitchGeneration;
			const reqSeq = ++remoteModelsReqSeq;
			const connection = get().connection;
			if (!connection) return [];
			set({ remoteModelsLoading: true, remoteModelsError: null });
			try {
				const params = new URLSearchParams();
				if (botId) params.set("botId", botId);
				if (options?.refresh) params.set("refresh", "1");
				const qs = params.size > 0 ? `?${params.toString()}` : "";
				const res = await apiRequest<{ models: Array<{ id: string; provider: string; name?: string }> }>(
					connection,
					`/api/models${qs}`,
					{ timeoutMs: 90_000 },
				);
				if (gen !== modeSwitchGeneration || reqSeq !== remoteModelsReqSeq || get().connection !== connection) {
					return get().remoteModels;
				}
				const models = Array.isArray(res.models) ? res.models : [];
				set({
					remoteModels: models,
					remoteModelsLoaded: true,
					remoteModelsLoading: false,
					remoteModelsError: null,
				});
				return models;
			} catch (error) {
				if (gen !== modeSwitchGeneration || reqSeq !== remoteModelsReqSeq || get().connection !== connection) {
					return get().remoteModels;
				}
				const msg = error instanceof Error ? error.message : String(error);
				set({ remoteModelsLoaded: true, remoteModelsLoading: false, remoteModelsError: msg });
				return get().remoteModels;
			}
		},

		syncModelCatalogToRemote: async options => {
			const state = get();
			if (!isRemoteTransport(state) || !state.connection || state.connectionState !== "connected") {
				return null;
			}
			const bridge = getLocalBotsBridge();
			const exportFn = bridge?.exportModelAuthSeed;
			if (typeof exportFn !== "function") {
				if (!options?.silent) throw new Error(translate("bots.migration.desktopOnly"));
				return null;
			}
			if (!state.hasHostCapability("model-catalog-sync")) {
				if (!options?.silent) throw new Error(translate("bots.modelSync.hostUnsupported"));
				return null;
			}
			const explicitRemovedProviders = uniqueNonEmptyStrings(options?.removedProviders);
			const explicitRemovedCredentialProviders = uniqueNonEmptyStrings(options?.removedCredentialProviders);
			const gen = modeSwitchGeneration;
			const connection = state.connection;
			const callerSilent = Boolean(options?.silent);
			const callerForce = Boolean(options?.force);

			if (
				activeModelSyncFlight &&
				activeModelSyncFlight.gen === gen &&
				activeModelSyncFlight.connection === connection
			) {
				const { promise, resolve, reject } = Promise.withResolvers<BotModelCatalogSyncResult | null>();
				const waiter: CoalescedModelSyncWaiter = { silent: callerSilent, resolve, reject };
				if (!activeModelSyncFlight.pendingTrailing) {
					activeModelSyncFlight.pendingTrailing = {
						force: callerForce,
						silent: callerSilent,
						removedProviders: explicitRemovedProviders,
						removedCredentialProviders: explicitRemovedCredentialProviders,
						waiters: [waiter],
					};
				} else {
					const slot = activeModelSyncFlight.pendingTrailing;
					slot.force = slot.force || callerForce;
					slot.silent = slot.silent && callerSilent;
					slot.removedProviders = uniqueNonEmptyStrings([...slot.removedProviders, ...explicitRemovedProviders]);
					slot.removedCredentialProviders = uniqueNonEmptyStrings([
						...slot.removedCredentialProviders,
						...explicitRemovedCredentialProviders,
					]);
					slot.waiters.push(waiter);
				}
				return promise;
			}

			const { promise, resolve, reject } = Promise.withResolvers<BotModelCatalogSyncResult | null>();
			const flight: ActiveModelSyncFlight = {
				gen,
				connection,
				pendingTrailing: null,
			};
			activeModelSyncFlight = flight;
			set({ syncingModelCatalog: true });

			const runSinglePass = async (req: CoalescedModelSyncRequest): Promise<BotModelCatalogSyncResult | null> => {
				let wroteInFlightStamp = false;
				let exportedHashForCleanup: string | undefined;
				try {
					const exported = await exportFn();
					if (gen !== modeSwitchGeneration || get().connection !== connection) return null;
					const pending = readPendingModelRemovals(connection.baseUrl);
					const prevManifest = readStoredModelSyncManifest(connection.baseUrl);
					const prevHash = prevManifest?.hash ?? readStoredModelSyncHash(connection.baseUrl);
					const sealedSet = new Set(uniqueNonEmptyStrings(exported.skippedSealedProviders));
					const explicitRemovedCredSet = new Set(req.removedCredentialProviders);

					const currentCustomProviders = Array.isArray(exported.customProviders)
						? uniqueNonEmptyStrings(exported.customProviders)
						: undefined;
					const currentCredentialProviders = Array.isArray(exported.credentialProviders)
						? uniqueNonEmptyStrings(exported.credentialProviders)
						: undefined;
					const currentAuthJsonProviders = Array.isArray(exported.authJsonProviders)
						? uniqueNonEmptyStrings(exported.authJsonProviders)
						: undefined;

					const inferredRemovedProviders =
						prevManifest && currentCustomProviders !== undefined
							? prevManifest.customProviders.filter(p => !currentCustomProviders.includes(p))
							: [];
					const inferredRemovedCreds =
						prevManifest && currentCredentialProviders !== undefined
							? prevManifest.credentialProviders.filter(
									p => !currentCredentialProviders.includes(p) && !sealedSet.has(p),
								)
							: [];
					const inferredRemovedAuthJson =
						prevManifest && currentAuthJsonProviders !== undefined
							? prevManifest.authJsonProviders.filter(p => !currentAuthJsonProviders.includes(p))
							: [];

					const removedProviders = uniqueNonEmptyStrings([
						...req.removedProviders,
						...pending.providers,
						...inferredRemovedProviders,
					]).filter(p => !(currentCustomProviders ?? []).includes(p));
					const removedCredentialProviders = uniqueNonEmptyStrings([
						...req.removedCredentialProviders,
						...pending.credentialProviders,
						...inferredRemovedCreds,
					]).filter(
						p =>
							!(currentCredentialProviders ?? []).includes(p) &&
							(!sealedSet.has(p) || explicitRemovedCredSet.has(p)),
					);
					const removedAuthJsonProviders = uniqueNonEmptyStrings(inferredRemovedAuthJson).filter(
						p => !(currentAuthJsonProviders ?? []).includes(p),
					);
					const hasAnyRemovals =
						removedProviders.length > 0 ||
						removedCredentialProviders.length > 0 ||
						removedAuthJsonProviders.length > 0;

					const nextManifestCustomProviders =
						currentCustomProviders !== undefined
							? currentCustomProviders
							: (prevManifest?.customProviders ?? []).filter(p => !removedProviders.includes(p));
					const carriedSealedCreds = (prevManifest?.credentialProviders ?? []).filter(
						p => sealedSet.has(p) && !removedCredentialProviders.includes(p),
					);
					const nextManifestCredentialProviders = uniqueNonEmptyStrings([
						...(currentCredentialProviders !== undefined
							? currentCredentialProviders
							: (prevManifest?.credentialProviders ?? []).filter(p => !removedCredentialProviders.includes(p))),
						...carriedSealedCreds,
					]);
					const nextManifestAuthJsonProviders =
						currentAuthJsonProviders !== undefined
							? currentAuthJsonProviders
							: (prevManifest?.authJsonProviders ?? []).filter(p => !removedAuthJsonProviders.includes(p));

					const resolvedPendingProviders = [
						...removedProviders,
						...pending.providers.filter(p => currentCustomProviders?.includes(p)),
					];
					const resolvedPendingCreds = [
						...removedCredentialProviders,
						...pending.credentialProviders.filter(p => currentCredentialProviders?.includes(p)),
					];

					if (!req.force && !hasAnyRemovals && prevHash && prevHash === exported.hash) {
						if (
							!prevManifest &&
							(currentCustomProviders !== undefined ||
								currentCredentialProviders !== undefined ||
								currentAuthJsonProviders !== undefined)
						) {
							writeStoredModelSyncManifest(connection.baseUrl, {
								hash: exported.hash,
								customProviders: nextManifestCustomProviders,
								credentialProviders: nextManifestCredentialProviders,
								authJsonProviders: nextManifestAuthJsonProviders,
							});
						}
						subtractPendingModelRemovals(connection.baseUrl, {
							providers: resolvedPendingProviders,
							credentialProviders: resolvedPendingCreds,
						});
						return null;
					}
					if (!exported.base64 && !hasAnyRemovals) {
						if (req.force) {
							const models = await get().loadRemoteModels(undefined, { refresh: true });
							if (gen !== modeSwitchGeneration || get().connection !== connection) return null;
							writeStoredModelSyncManifest(connection.baseUrl, {
								hash: exported.hash,
								customProviders: nextManifestCustomProviders,
								credentialProviders: nextManifestCredentialProviders,
								authJsonProviders: nextManifestAuthJsonProviders,
							});
							subtractPendingModelRemovals(connection.baseUrl, {
								providers: resolvedPendingProviders,
								credentialProviders: resolvedPendingCreds,
							});
							return {
								ok: true,
								applied: false,
								modelsCount: models.length,
								models,
								warnings: exported.warnings,
							};
						}
						return null;
					}
					if (
						!req.force &&
						isModelSyncInFlightElsewhere(connection.baseUrl, exported.hash, {
							removedProviders: req.removedProviders,
							removedCredentialProviders: req.removedCredentialProviders,
						})
					) {
						return null;
					}
					exportedHashForCleanup = exported.hash;
					writeModelSyncInFlight(connection.baseUrl, exported.hash, {
						removedProviders,
						removedCredentialProviders,
					});
					wroteInFlightStamp = true;

					const result = await apiRequest<BotModelCatalogSyncResult>(connection, "/api/agent-seed/sync", {
						method: "POST",
						timeoutMs: 90_000,
						body: JSON.stringify({
							agentSeedTarGzBase64: exported.base64,
							preferSeed: true,
							...(removedProviders.length > 0 ? { removedProviders } : {}),
							...(removedCredentialProviders.length > 0 ? { removedCredentialProviders } : {}),
							...(removedAuthJsonProviders.length > 0 ? { removedAuthJsonProviders } : {}),
							refreshModels: true,
						}),
					});
					if (gen !== modeSwitchGeneration || get().connection !== connection) return null;
					writeStoredModelSyncManifest(connection.baseUrl, {
						hash: exported.hash,
						customProviders: nextManifestCustomProviders,
						credentialProviders: nextManifestCredentialProviders,
						authJsonProviders: nextManifestAuthJsonProviders,
					});
					subtractPendingModelRemovals(connection.baseUrl, {
						providers: resolvedPendingProviders,
						credentialProviders: resolvedPendingCreds,
					});
					lastSelfSeedSyncAt = Date.now();
					lastSelfSeedSyncUrl = normalizeHostUrl(connection.baseUrl);
					lastSelfSeedSyncDeferred = Boolean(result.modelsDeferred);
					if (result.modelsDeferred) {
						set({
							remoteModelsLoaded: false,
							remoteModelsLoading: false,
							remoteModelsError: null,
						});
					} else if (Array.isArray(result.models)) {
						set({
							remoteModels: result.models,
							remoteModelsLoaded: true,
							remoteModelsLoading: false,
							remoteModelsError: null,
						});
					} else {
						set({ remoteModelsLoaded: false, remoteModelsError: null });
						void get()
							.loadRemoteModels(undefined, { refresh: true })
							.catch(() => undefined);
					}
					return {
						...result,
						warnings: [...exported.warnings, ...(result.warnings ?? [])],
					};
				} finally {
					if (wroteInFlightStamp) {
						clearModelSyncInFlight(connection.baseUrl, exportedHashForCleanup);
					}
				}
			};

			let currentReq: CoalescedModelSyncRequest | null = {
				force: callerForce,
				silent: callerSilent,
				removedProviders: explicitRemovedProviders,
				removedCredentialProviders: explicitRemovedCredentialProviders,
				waiters: [{ silent: callerSilent, resolve, reject }],
			};

			void (async () => {
				try {
					while (currentReq) {
						const req = currentReq;
						currentReq = null;
						try {
							const passResult = await runSinglePass(req);
							for (const waiter of req.waiters) {
								waiter.resolve(passResult);
							}
						} catch (err) {
							const staleConnection = gen !== modeSwitchGeneration || get().connection !== connection;
							for (const waiter of req.waiters) {
								if (staleConnection || waiter.silent) waiter.resolve(null);
								else waiter.reject(err);
							}
						}
						const nextState = get();
						const canContinue =
							gen === modeSwitchGeneration &&
							nextState.connection === connection &&
							nextState.connectionState === "connected";
						if (canContinue && flight.pendingTrailing) {
							currentReq = flight.pendingTrailing;
							flight.pendingTrailing = null;
						} else if (flight.pendingTrailing) {
							const dropped = flight.pendingTrailing;
							flight.pendingTrailing = null;
							for (const waiter of dropped.waiters) {
								waiter.resolve(null);
							}
						}
					}
				} finally {
					if (flight.pendingTrailing) {
						const leftover = flight.pendingTrailing;
						flight.pendingTrailing = null;
						for (const waiter of leftover.waiters) {
							waiter.resolve(null);
						}
					}
					if (activeModelSyncFlight === flight) {
						activeModelSyncFlight = null;
					}
					if (gen === modeSwitchGeneration) {
						set({ syncingModelCatalog: false });
					}
				}
			})();

			return promise;
		},

		notifyLocalModelsChanged: async options => {
			const bridge = getLocalBotsBridge();
			if (options?.skipLocalRefresh !== true) {
				void bridge?.refreshLocalModels?.().catch(() => undefined);
			}
			const removedProviders = uniqueNonEmptyStrings(options?.removedProviders);
			const removedCredentialProviders = uniqueNonEmptyStrings(options?.removedCredentialProviders);
			const hasExplicitRemovals = removedProviders.length > 0 || removedCredentialProviders.length > 0;
			let state = get();
			let savedHosts = state.savedRemoteHosts;
			if (hasExplicitRemovals) {
				if (savedHosts.length === 0) {
					const listSavedHosts = typeof window !== "undefined" ? window.omp?.botHost?.listSavedHosts : undefined;
					if (typeof listSavedHosts === "function") {
						try {
							const fetched = await listSavedHosts();
							if (Array.isArray(fetched) && fetched.length > 0) {
								savedHosts = fetched;
								if (get().savedRemoteHosts.length === 0) {
									set({ savedRemoteHosts: fetched });
								}
							}
						} catch {
							// best-effort hydration for offline pending removals
						}
					}
					state = get();
				}
				const targetUrls = new Set<string>();
				for (const host of savedHosts) {
					if (host.baseUrl) targetUrls.add(normalizeHostUrl(host.baseUrl));
				}
				if (isRemoteTransport(state) && state.connection?.baseUrl) {
					targetUrls.add(normalizeHostUrl(state.connection.baseUrl));
				}
				for (const baseUrl of targetUrls) {
					appendPendingModelRemovals(baseUrl, {
						providers: removedProviders,
						credentialProviders: removedCredentialProviders,
					});
				}
			}
			let activeAttemptedBaseUrl: string | null = null;
			let activeAttemptedHostId: string | null = null;
			if (isRemoteTransport(state) && state.connection && state.connectionState === "connected") {
				const activeNormUrl = normalizeHostUrl(state.connection.baseUrl);
				activeAttemptedBaseUrl = activeNormUrl;
				activeAttemptedHostId = findMatchingSavedRemoteHost(savedHosts, activeNormUrl)?.id ?? null;
				if (tryAcquireModelSyncLeaderLease(state.connection.baseUrl)) {
					await get()
						.syncModelCatalogToRemote({
							removedProviders,
							removedCredentialProviders,
							silent: true,
						})
						.catch(() => null);
				}
			}
			// UX-A03: best-effort background removal push to other saved Remote Hosts with stored credentials.
			if (hasExplicitRemovals && savedHosts.length > 0) {
				const otherHosts = savedHosts.filter(host => {
					if (activeAttemptedHostId && host.id === activeAttemptedHostId) return false;
					const norm = host.baseUrl ? normalizeHostUrl(host.baseUrl) : "";
					return Boolean(norm) && norm !== activeAttemptedBaseUrl;
				});
				if (otherHosts.length > 0) {
					const exportedSeed =
						typeof bridge?.exportModelAuthSeed === "function"
							? await bridge.exportModelAuthSeed().catch(() => null)
							: null;
					const selectSavedHost = typeof window !== "undefined" ? window.omp?.botHost?.selectSavedHost : undefined;
					await Promise.allSettled(
						otherHosts.map(async host => {
							const hostKey = `remote:${host.id}`;
							let token = backgroundHostTokens.get(hostKey) ?? "";
							let hostBaseUrl = normalizeHostUrl(
								get().hostRostersByKey[hostKey]?.resolvedBaseUrl ?? host.baseUrl,
							);
							if (!token && typeof selectSavedHost === "function") {
								const selected = await selectSavedHost(host.id, { commit: false }).catch(() => null);
								if (selected?.token) {
									token = selected.token;
									if (selected.baseUrl) hostBaseUrl = normalizeHostUrl(selected.baseUrl);
								}
							}
							if (!token || !hostBaseUrl) return;
							if (activeAttemptedBaseUrl && hostBaseUrl === activeAttemptedBaseUrl) return;
							if (!tryAcquireModelSyncLeaderLease(hostBaseUrl)) return;
							const pendingResolved = readPendingModelRemovals(hostBaseUrl);
							const origNormUrl = host.baseUrl ? normalizeHostUrl(host.baseUrl) : "";
							const pendingOrig =
								origNormUrl && origNormUrl !== hostBaseUrl
									? readPendingModelRemovals(origNormUrl)
									: { providers: [], credentialProviders: [] };
							const hostRemovedProviders = uniqueNonEmptyStrings([
								...pendingResolved.providers,
								...pendingOrig.providers,
								...removedProviders,
							]);
							const hostRemovedCreds = uniqueNonEmptyStrings([
								...pendingResolved.credentialProviders,
								...pendingOrig.credentialProviders,
								...removedCredentialProviders,
							]);
							if (hostRemovedProviders.length === 0 && hostRemovedCreds.length === 0) return;
							const res = await apiRequest<BotModelCatalogSyncResult>(
								{ baseUrl: hostBaseUrl, token },
								"/api/agent-seed/sync",
								{
									method: "POST",
									timeoutMs: 4_500,
									alternateBaseUrls: getSavedHostCandidateUrls(host, hostBaseUrl),
									body: JSON.stringify({
										agentSeedTarGzBase64: exportedSeed?.base64 ?? "",
										preferSeed: true,
										...(hostRemovedProviders.length > 0 ? { removedProviders: hostRemovedProviders } : {}),
										...(hostRemovedCreds.length > 0 ? { removedCredentialProviders: hostRemovedCreds } : {}),
										refreshModels: true,
									}),
								},
							);
							if (res && res.ok !== false) {
								subtractPendingModelRemovals(hostBaseUrl, {
									providers: hostRemovedProviders,
									credentialProviders: hostRemovedCreds,
								});
								if (origNormUrl && origNormUrl !== hostBaseUrl) {
									subtractPendingModelRemovals(origNormUrl, {
										providers: hostRemovedProviders,
										credentialProviders: hostRemovedCreds,
									});
								}
							}
						}),
					);
				}
			}
		},

		clearConnectorsError: () => set({ connectorsError: null }),

		searchConnectors: async (query = "", options) => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++connectorSearchSeq;
			const isFullQuery = !query.trim();
			const resolvedBotId = options?.botId || get().activeBotId || get().bots[0]?.id || null;
			set({ connectorsLoading: true, connectorsLoadingBotId: resolvedBotId, connectorsError: null });
			try {
				let snap: BotConnectorSnapshot;
				const bridge = getLocalBotsBridge();
				if (!isRemoteTransport(get())) {
					const fn = bridge?.searchConnectors;
					if (!fn) throw new Error(translate("bots.error.connectorsUnavailable"));
					snap = await fn(query, options);
				} else {
					const connection = get().connection;
					if (!connection) throw new Error(translate("bots.error.notConnected"));
					const targetBotId = resolvedBotId;
					if (!targetBotId) throw new Error(translate("bots.error.noActiveBot"));
					const params = new URLSearchParams();
					if (query) params.set("q", query);
					if (options?.refresh) params.set("refresh", "1");
					if (options?.bootIfNeeded) params.set("bootIfNeeded", "1");
					if (options?.allowSeed) params.set("allowSeed", "1");
					if (typeof options?.limit === "number") params.set("limit", String(options.limit));
					const qs = params.toString();
					try {
						snap = await apiRequest<BotConnectorSnapshot>(
							connection,
							`/api/bots/${encodeURIComponent(targetBotId)}/connectors${qs ? `?${qs}` : ""}`,
							{ timeoutMs: options?.refresh ? 330_000 : 120_000 },
						);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							snap = {
								query,
								items: [],
								connectedCount: 0,
								installedPluginCount: 0,
								marketplaceCount: 0,
								unavailableReason: translate("bots.connectors.unavailable"),
							};
						} else {
							throw error;
						}
					}
				}
				// Drop stale out-of-order responses when a host switch or newer bot/refresh search has already started.
				if (reqSeq !== connectorSearchSeq || gen !== modeSwitchGeneration) return snap;
				// A passive empty read (no boot/refresh requested) can arrive while the host is still
				// booting; letting it overwrite a warm cache would erase every cached connector.
				if (snap.items.length === 0 && !snap.unavailableReason && !options?.bootIfNeeded && !options?.refresh) {
					set({ connectorsLoading: false, connectorsLoadingBotId: null, connectorsError: null });
					return snap;
				}
				set(state => {
					const nextByKey: Record<string, BotConnectorItem> = isFullQuery ? {} : { ...state.connectorItemsByKey };
					const nextRemoved: Record<string, true> = isFullQuery ? {} : { ...state.removedConnectorKeys };
					for (const item of snap.items) {
						const key = connectorItemKey(item.itemType, item.id);
						nextByKey[key] = item;
						delete nextRemoved[key];
					}
					return {
						connectorsLoading: false,
						connectorsLoadingBotId: null,
						connectorsError: null,
						connectorItemsByKey: nextByKey,
						removedConnectorKeys: nextRemoved,
						...(isFullQuery || !state.connectorSnapshot
							? { connectorSnapshot: snap, connectorSnapshotBotId: resolvedBotId }
							: {}),
					};
				});
				return snap;
			} catch (error) {
				if (reqSeq !== connectorSearchSeq || gen !== modeSwitchGeneration) throw error;
				const msg = error instanceof Error ? error.message : String(error);
				set({ connectorsLoading: false, connectorsLoadingBotId: null, connectorsError: msg });
				throw error;
			}
		},

		runConnectorAction: async (input, botId) => {
			const gen = modeSwitchGeneration;
			const lockKey = connectorItemKey(input.itemType, input.id);
			const isPreSaveProbe = input.action === "test" && Boolean(input.mcpConfig);
			const lockExempt = input.action === "cancel_reauth" || isPreSaveProbe;
			const resolvedBotId = botId || get().activeBotId || get().bots[0]?.id || null;
			if (!lockExempt) {
				if (get().busyConnectorKey !== null) {
					const busyMsg = translate("plugins.oneAtATime");
					return { ok: false, message: busyMsg, error: busyMsg };
				}
				set({ busyConnectorKey: lockKey });
			}
			try {
				const bridge = getLocalBotsBridge();
				let res: BotConnectorActionResult;
				if (!isRemoteTransport(get())) {
					const fn = bridge?.runConnectorAction;
					if (!fn) throw new Error(translate("bots.error.connectorsUnavailable"));
					res = botId ? await fn(input, botId) : await fn(input);
				} else {
					const connection = get().connection;
					if (!connection) throw new Error(translate("bots.error.notConnected"));
					const targetBotId = resolvedBotId;
					if (!targetBotId) throw new Error(translate("bots.error.noActiveBot"));
					res = await apiRequest<BotConnectorActionResult>(
						connection,
						`/api/bots/${encodeURIComponent(targetBotId)}/connectors/action`,
						{
							method: "POST",
							body: JSON.stringify(input),
							timeoutMs: connectorActionTimeoutMs(input.action),
						},
					);
				}

				if (gen !== modeSwitchGeneration) return res;

				if (res.ok && !isPreSaveProbe) {
					set(state => {
						if (
							resolvedBotId &&
							state.connectorSnapshotBotId !== null &&
							state.connectorSnapshotBotId !== resolvedBotId
						) {
							return {};
						}
						const withBotId = (patch: Partial<BotHostState>): Partial<BotHostState> =>
							state.connectorSnapshotBotId === null && resolvedBotId
								? { ...patch, connectorSnapshotBotId: resolvedBotId }
								: patch;
						const effectiveItemType = res.itemType ?? res.item?.itemType ?? input.itemType;
						if (input.action === "remove_mcp" || (input.action === "uninstall" && effectiveItemType === "mcp")) {
							return withBotId(
								applyConnectorMutationToState(state, {
									removedId: input.id,
									itemType: "mcp",
									action: "remove_mcp",
								}),
							);
						}
						if (input.action === "uninstall" && effectiveItemType === "plugin") {
							return withBotId(
								applyConnectorMutationToState(state, {
									removedId: input.id,
									item: res.item,
									itemType: "plugin",
									action: "uninstall",
								}),
							);
						}
						const targetIdTrimmed = input.targetId?.trim();
						const isMcpRename =
							input.action === "update_mcp" &&
							Boolean(targetIdTrimmed) &&
							targetIdTrimmed!.toLowerCase() !== input.id.trim().toLowerCase();
						const effectiveInput = isMcpRename ? { ...input, id: targetIdTrimmed! } : input;
						const derived = deriveConnectorItemAfterAction(
							state.connectorItemsByKey[lockKey],
							effectiveInput,
							res,
						);
						const nextItem =
							isMcpRename && derived && !res.item
								? { ...derived, id: targetIdTrimmed!, name: targetIdTrimmed! }
								: derived;
						if (!nextItem && !isMcpRename) return {};
						return withBotId(
							applyConnectorMutationToState(state, {
								...(isMcpRename ? { removedId: input.id, itemType: "mcp" as const } : {}),
								...(nextItem ? { item: nextItem } : {}),
								action: input.action,
							}),
						);
					});
					if (input.action !== "test" && input.action !== "cancel_reauth") {
						notifyConnectorsUpdated();
					}
				}
				return res;
			} finally {
				if (gen === modeSwitchGeneration) {
					if (input.action === "reauth" || input.action === "cancel_reauth") {
						set(state => {
							const current = state.pendingOAuth;
							if (!current) return {};
							const matchesBot = !resolvedBotId || !current.botId || current.botId === resolvedBotId;
							const matchesConnector =
								!current.connectorId || current.connectorId.toLowerCase() === input.id.toLowerCase();
							if (matchesBot && matchesConnector) {
								return { pendingOAuth: null };
							}
							return {};
						});
					}
					if (!lockExempt && get().busyConnectorKey === lockKey) {
						set({ busyConnectorKey: null });
					}
				}
			}
		},

		submitConnectorOAuthCode: async (requestId, code, botId) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let res: { ok: boolean; error?: string };
			if (!isRemoteTransport(get())) {
				const fn = bridge?.submitConnectorOAuth;
				if (!fn) return { ok: false, error: translate("bots.error.connectorsUnavailable") };
				res = await fn(requestId, code);
			} else {
				const connection = get().connection;
				if (!connection) return { ok: false, error: translate("bots.error.notConnected") };
				const targetBotId = botId || get().pendingOAuth?.botId || get().activeBotId || get().bots[0]?.id;
				if (!targetBotId) return { ok: false, error: translate("bots.error.noActiveBot") };
				res = await apiRequest<{ ok: boolean; error?: string }>(
					connection,
					`/api/bots/${encodeURIComponent(targetBotId)}/connectors/oauth/submit`,
					{
						method: "POST",
						body: JSON.stringify({ requestId, code }),
						timeoutMs: 30_000,
					},
				);
			}
			if (res.ok && gen === modeSwitchGeneration) {
				set(state => (state.pendingOAuth?.requestId === requestId ? { pendingOAuth: null } : {}));
			}
			return res;
		},

		cancelConnectorOAuth: async (botId, connectorId, requestId) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			const targetBotId = botId || get().pendingOAuth?.botId || get().activeBotId || get().bots[0]?.id;
			let res: { ok: boolean; error?: string };
			if (!isRemoteTransport(get())) {
				const fn = bridge?.cancelConnectorOAuth;
				if (!fn) return { ok: false, error: translate("bots.error.connectorsUnavailable") };
				res = await fn(botId, connectorId, requestId);
			} else {
				const connection = get().connection;
				if (!connection) return { ok: false, error: translate("bots.error.notConnected") };
				if (!targetBotId) return { ok: false, error: translate("bots.error.noActiveBot") };
				res = await apiRequest<{ ok: boolean; error?: string }>(
					connection,
					`/api/bots/${encodeURIComponent(targetBotId)}/connectors/oauth/cancel`,
					{
						method: "POST",
						body: JSON.stringify({ connectorId, requestId }),
						timeoutMs: 30_000,
					},
				);
			}
			if (res.ok && gen === modeSwitchGeneration) {
				set(state => {
					const current = state.pendingOAuth;
					if (!current) return {};
					const matchesRequest = Boolean(requestId && current.requestId === requestId);
					const matchesBot = !targetBotId || current.botId === targetBotId;
					const matchesConnector =
						!connectorId || current.connectorId?.toLowerCase() === connectorId.toLowerCase();
					if (matchesRequest || (matchesBot && matchesConnector)) {
						return { pendingOAuth: null };
					}
					return {};
				});
			}
			return res;
		},

		syncSeed: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			return await apiRequest<{ synced: string[]; errors: Array<{ botId: string; error: string }> }>(
				connection,
				"/api/sync-seed",
				{ method: "POST", timeoutMs: 180_000, body: JSON.stringify(botId ? { botId } : {}) },
			);
		},

		listWebhooks: async botId => {
			const connection = get().connection;
			if (!connection || !isRemoteTransport(get())) return [];
			const res = await apiRequest<{ webhooks: BotWebhook[] }>(
				connection,
				`/api/bots/${encodeURIComponent(botId)}/webhooks`,
			);
			return res.webhooks ?? [];
		},

		createWebhook: async input => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			return await apiRequest<{ webhook: BotWebhook; secret: string }>(
				connection,
				`/api/bots/${encodeURIComponent(input.botId)}/webhooks`,
				{ method: "POST", body: JSON.stringify(input) },
			);
		},

		updateWebhook: async (id, patch) => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ webhook: BotWebhook }>(connection, `/api/webhooks/${encodeURIComponent(id)}`, {
				method: "PATCH",
				body: JSON.stringify(patch),
			});
			return res.webhook ?? null;
		},

		testWebhook: async (id, payload) => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			return await apiRequest<BotWebhookTestResult>(connection, `/api/webhooks/${encodeURIComponent(id)}/test`, {
				method: "POST",
				body: JSON.stringify(payload ?? {}),
			});
		},

		rotateWebhookSecret: async id => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			return await apiRequest<BotWebhookRotateSecretResult>(
				connection,
				`/api/webhooks/${encodeURIComponent(id)}/rotate-secret`,
				{
					method: "POST",
					body: JSON.stringify({}),
				},
			);
		},

		deleteWebhook: async id => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest<{ ok: boolean }>(connection, `/api/webhooks/${encodeURIComponent(id)}`, {
				method: "DELETE",
			});
			return true;
		},

		listFileWatches: async botId => {
			const bridge = getLocalBotsBridge();
			if (isRemoteTransport(get()) || typeof bridge?.listFileWatches !== "function") return [];
			return await bridge.listFileWatches(botId);
		},

		createFileWatch: async input => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.createFileWatch !== "function")
				throw new Error(translate("bots.error.localFileWatchUnavailable"));
			return await bridge.createFileWatch(input);
		},

		updateFileWatch: async (id, patch) => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.updateFileWatch !== "function")
				throw new Error(translate("bots.error.localFileWatchUnavailable"));
			return await bridge.updateFileWatch(id, patch);
		},

		testFileWatch: async id => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.testFileWatch !== "function")
				throw new Error(translate("bots.error.localFileWatchUnavailable"));
			return await bridge.testFileWatch(id);
		},

		deleteFileWatch: async id => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.deleteFileWatch !== "function")
				throw new Error(translate("bots.error.localFileWatchUnavailable"));
			const res = await bridge.deleteFileWatch(id);
			return res.ok;
		},

		startComputer: async botId => {
			const gen = modeSwitchGeneration;
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnectedDocker"));
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/start`, {
				method: "POST",
				timeoutMs: 180_000,
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.computer;
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		stopComputer: async botId => {
			const gen = modeSwitchGeneration;
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnectedDocker"));
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/stop`, {
				method: "POST",
				timeoutMs: 180_000,
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.computer;
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		restartComputer: async botId => {
			const gen = modeSwitchGeneration;
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnectedDocker"));
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/restart`, {
				method: "POST",
				timeoutMs: 180_000,
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.computer;
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		recreateComputer: async (botId, options) => {
			const gen = modeSwitchGeneration;
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnectedDocker"));
			const pull = options?.pull === true;
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/recreate`, {
				method: "POST",
				body: JSON.stringify({ pull }),
				timeoutMs: pull ? 480_000 : 200_000,
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return res.computer;
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
			return res.computer;
		},

		takeover: async (botId, options) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const computer = await bridge.takeover(botId, options);
				if (gen !== modeSwitchGeneration) return;
				set(state => ({
					computers: { ...state.computers, [botId]: computer },
				}));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/takeover`, {
				method: "POST",
				body: JSON.stringify({ preserveActiveRun: options?.preserveActiveRun === true }),
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
		},

		release: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const computer = await bridge.release(botId);
				if (gen !== modeSwitchGeneration) return;
				set(state => ({
					computers: { ...state.computers, [botId]: computer },
				}));
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ computer: BotComputer }>(connection, `/api/bots/${botId}/computer/release`, {
				method: "POST",
			});
			if (gen !== modeSwitchGeneration || get().connection !== connection) return;
			set(state => ({
				computers: { ...state.computers, [botId]: res.computer },
			}));
		},

		createVncUrl: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.vncRequiresRemote"));
			const res = await apiRequest<{ ticket: string; url?: string }>(
				connection,
				`/api/bots/${botId}/computer/vnc/ticket`,
				{
					method: "POST",
					body: JSON.stringify({ mode: "control" }),
				},
			);
			if (res.url) return `${connection.baseUrl}${res.url}`;
			const wsPath = `api/bots/${botId}/computer/vnc/websockify?ticket=${encodeURIComponent(res.ticket)}`;
			return `${connection.baseUrl}/api/bots/${botId}/computer/vnc/vnc.html?ticket=${encodeURIComponent(res.ticket)}&autoconnect=1&resize=scale&path=${encodeURIComponent(wsPath)}`;
		},

		createWatchVncUrl: async botId => {
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.vncRequiresRemote"));
			const res = await apiRequest<{ ticket: string; url?: string }>(
				connection,
				`/api/bots/${botId}/computer/vnc/ticket`,
				{
					method: "POST",
					body: JSON.stringify({ mode: "watch" }),
				},
			);
			if (res.url) return `${connection.baseUrl}${res.url}`;
			const wsPath = `api/bots/${botId}/computer/vnc/websockify?ticket=${encodeURIComponent(res.ticket)}`;
			return `${connection.baseUrl}/api/bots/${botId}/computer/vnc/vnc.html?ticket=${encodeURIComponent(res.ticket)}&autoconnect=1&resize=scale&view_only=1&path=${encodeURIComponent(wsPath)}`;
		},

		readClipboard: async botId => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
					return navigator.clipboard.readText();
				}
				return "";
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ text: string }>(connection, `/api/bots/${botId}/clipboard`);
			return res.text;
		},

		writeClipboard: async (botId, text) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
					await navigator.clipboard.writeText(text);
				}
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			await apiRequest(connection, `/api/bots/${botId}/clipboard`, {
				method: "POST",
				body: JSON.stringify({ text }),
			});
		},

		listFiles: async (botId, dirPath = ".") => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let items: BotFileEntry[];
			if (!isRemoteTransport(get()) && bridge) {
				items = await bridge.listFiles(botId, dirPath);
				if (gen !== modeSwitchGeneration) return items;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				const res = await apiRequest<{ entries?: BotFileEntry[]; items?: BotFileEntry[] }>(
					connection,
					`/api/bots/${botId}/files/list?path=${encodeURIComponent(dirPath)}`,
				);
				items = res.entries ?? res.items ?? [];
				if (gen !== modeSwitchGeneration || get().connection !== connection) return items;
			}
			set(state => ({
				filesCache: {
					...state.filesCache,
					[botId]: {
						...(state.filesCache[botId] ?? {}),
						[dirPath]: items,
					},
				},
			}));
			return items;
		},

		readFile: async (botId, filePath) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				return await bridge.readFile(botId, filePath);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const signal = combineAbortSignals(30_000, getConnectionAbortSignal());
			const res = await fetch(`${connection.baseUrl}/api/bots/${botId}/files?path=${encodeURIComponent(filePath)}`, {
				headers: { authorization: `Bearer ${connection.token}` },
				...(signal ? { signal } : {}),
			});
			if (!res.ok) throw new Error(errorMessageFromBody(res.status, await res.text()));
			return await res.text();
		},

		writeFile: async (botId, filePath, content) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				await bridge.writeFile(botId, filePath, content);
				return;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const body: BodyInit =
				typeof content === "string"
					? content
					: content instanceof Uint8Array
						? new Blob([Uint8Array.from(content)])
						: new Blob([content]);
			const signal = combineAbortSignals(30_000, getConnectionAbortSignal());
			const res = await fetch(`${connection.baseUrl}/api/bots/${botId}/files?path=${encodeURIComponent(filePath)}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${connection.token}`,
					"content-type": "application/octet-stream",
				},
				body,
				...(signal ? { signal } : {}),
			});
			if (!res.ok) throw new Error(errorMessageFromBody(res.status, await res.text()));
		},

		deleteFile: async (botId, filePath, options) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.deleteFile !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				const res = await bridge.deleteFile(botId, filePath, options);
				if (res?.ok === false) return false;
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				const qs = new URLSearchParams({ path: filePath });
				if (options?.recursive) qs.set("recursive", "1");
				await apiRequest<{ ok?: boolean }>(
					connection,
					`/api/bots/${encodeURIComponent(botId)}/files?${qs.toString()}`,
					{ method: "DELETE" },
				);
			}
			if (gen === modeSwitchGeneration && (expectedConnection === null || get().connection === expectedConnection)) {
				set(state => {
					const botCache = state.filesCache[botId];
					if (!botCache) return {};
					const nextBotCache: Record<string, BotFileEntry[]> = {};
					const normalizedTarget = filePath.replace(/^\/+/, "");
					for (const [dir, entries] of Object.entries(botCache)) {
						nextBotCache[dir] = entries.filter(entry => entry.path.replace(/^\/+/, "") !== normalizedTarget);
					}
					return { filesCache: { ...state.filesCache, [botId]: nextBotCache } };
				});
			}
			return true;
		},

		mkdir: async (botId, dirPath) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.mkdir !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				const res = await bridge.mkdir(botId, dirPath);
				return res?.ok !== false;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ ok?: boolean }>(
				connection,
				`/api/bots/${encodeURIComponent(botId)}/files/mkdir`,
				{
					method: "POST",
					body: JSON.stringify({ path: dirPath }),
				},
			);
			return res?.ok !== false;
		},

		renameFile: async (botId, fromPath, toPath) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.renameFile !== "function") {
					throw new Error(translate("bots.error.notConnected"));
				}
				const res = await bridge.renameFile(botId, fromPath, toPath);
				return res?.ok !== false;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const res = await apiRequest<{ ok?: boolean }>(
				connection,
				`/api/bots/${encodeURIComponent(botId)}/files/rename`,
				{
					method: "POST",
					body: JSON.stringify({ fromPath, toPath }),
				},
			);
			return res?.ok !== false;
		},

		downloadFile: async (botId, filePath) => {
			const guessedType = guessFileMimeType(filePath);
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (bridge.readFileBytes) {
					const bytes = await bridge.readFileBytes(botId, filePath);
					return new Blob([Uint8Array.from(bytes)], { type: guessedType });
				}
				const content = await get().readFile(botId, filePath);
				return new Blob([content], { type: "text/plain;charset=utf-8" });
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const signal = combineAbortSignals(60_000, getConnectionAbortSignal());
			const res = await fetch(`${connection.baseUrl}/api/bots/${botId}/files?path=${encodeURIComponent(filePath)}`, {
				headers: { authorization: `Bearer ${connection.token}` },
				...(signal ? { signal } : {}),
			});
			if (!res.ok) throw new Error(errorMessageFromBody(res.status, await res.text()));
			const blob = await res.blob();
			if ((!blob.type || blob.type === "application/octet-stream") && guessedType !== "application/octet-stream") {
				return new Blob([blob], { type: guessedType });
			}
			return blob;
		},

		runTerminal: async (botId, command) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				return await bridge.runTerminal(botId, command);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			return await apiRequest<{ exitCode: number; stdout: string; stderr: string }>(
				connection,
				`/api/bots/${botId}/terminal`,
				{
					method: "POST",
					body: JSON.stringify({ command }),
					timeoutMs: 135_000,
				},
			);
		},

		openTerminal: async (botId, options) => {
			const bridge = getLocalBotsBridge();
			if (isRemoteTransport(get()) || typeof bridge?.openTerminal !== "function") {
				throw new Error(translate("bots.error.notConnected"));
			}
			return await bridge.openTerminal(botId, options);
		},

		writeTerminal: async (sessionId, data) => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.writeTerminal !== "function") {
				return { ok: false };
			}
			return await bridge.writeTerminal(sessionId, data);
		},

		resizeTerminal: async (sessionId, cols, rows) => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.resizeTerminal !== "function") {
				return { ok: false };
			}
			return await bridge.resizeTerminal(sessionId, cols, rows);
		},

		closeTerminal: async sessionId => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.closeTerminal !== "function") {
				return { ok: false };
			}
			return await bridge.closeTerminal(sessionId);
		},

		onTerminalEvent: callback => {
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.onTerminalEvent !== "function") {
				return () => undefined;
			}
			return bridge.onTerminalEvent(callback);
		},

		createTerminalWsUrl: async (botId, options) => {
			const connection = get().connection;
			if (!connection || !isRemoteTransport(get())) {
				throw new Error(translate("bots.error.notConnected"));
			}
			const res = await apiRequest<BotTerminalTicketResult>(
				connection,
				`/api/bots/${encodeURIComponent(botId)}/computer/terminal/ticket`,
				{ method: "POST", body: JSON.stringify({}) },
			);
			const cols = Math.max(10, Math.min(500, Math.floor(options?.cols ?? 80)));
			const rows = Math.max(4, Math.min(200, Math.floor(options?.rows ?? 24)));
			const wsUrl = new URL(`/api/bots/${encodeURIComponent(botId)}/computer/terminal`, connection.baseUrl);
			wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
			wsUrl.searchParams.set("ticket", res.ticket);
			wsUrl.searchParams.set("cols", String(cols));
			wsUrl.searchParams.set("rows", String(rows));
			if (options?.shell?.trim()) {
				wsUrl.searchParams.set("shell", options.shell.trim());
			}
			return { wsUrl: wsUrl.toString(), expiresAt: res.expiresAt };
		},

		refreshDockerStatus: async () => {
			const bridge = getLocalBotsBridge();
			if (!bridge) return null;
			try {
				const status = await bridge.dockerStatus();
				set({ dockerStatus: status });
				return status;
			} catch {
				return null;
			}
		},

		startLocalDocker: async () => {
			const bridge = getLocalBotsBridge();
			if (!bridge) return null;
			if (get().dockerStarting) return get().dockerStatus;
			const startGen = modeSwitchGeneration;
			set({ dockerStarting: true, error: null });
			try {
				const status = await bridge.dockerStart();
				set({ dockerStatus: status });
				if (startGen !== modeSwitchGeneration) return status;
				if (status.running && status.hostUrl && status.pairingCode) {
					await get().connect(status.hostUrl, status.pairingCode, "local-docker");
				}
				return status;
			} catch (error) {
				if (startGen === modeSwitchGeneration) {
					set({
						error: error instanceof Error ? error.message : String(error),
					});
				}
				throw error;
			} finally {
				set({ dockerStarting: false });
			}
		},

		stopLocalDocker: async () => {
			const bridge = getLocalBotsBridge();
			if (!bridge) return null;
			const gen = modeSwitchGeneration;
			const status = await bridge.dockerStop();
			set({ dockerStatus: status });
			if (gen === modeSwitchGeneration && get().hostMode === "local-docker") {
				await get().switchHostMode("local");
			}
			return status;
		},

		preflightRemoteHost: async request => {
			const bridge = getLocalBotsBridge();
			if (!bridge?.preflightRemote) {
				throw new Error(translate("bots.error.sshPreflightDesktopOnly"));
			}
			const pGen = ++preflightGeneration;
			set({ remotePreflighting: true, error: null });
			try {
				const report = await bridge.preflightRemote(request);
				if (pGen === preflightGeneration) {
					set({ remotePreflighting: false, remotePreflightReport: report });
				}
				return report;
			} catch (error) {
				if (pGen === preflightGeneration) {
					set({
						remotePreflighting: false,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				throw error;
			}
		},

		resetRemotePreflight: () => {
			preflightGeneration += 1;
			set({ remotePreflighting: false, remotePreflightReport: null });
		},

		upgradeRemoteHost: async hostId => {
			if (get().remoteUpgradingHostId !== null) {
				return {
					ok: false,
					status: "failed",
					message: translate("bots.hostUpgrade.upgrading"),
				};
			}
			const gen = modeSwitchGeneration;
			const state = get();
			const targetSaved = hostId
				? state.savedRemoteHosts.find(h => h.id === hostId)
				: state.connection
					? findMatchingSavedRemoteHost(state.savedRemoteHosts, state.connection.baseUrl)
					: undefined;
			const targetId = targetSaved?.id ?? hostId ?? "active";
			const isConnectedTarget =
				(state.connectionState === "connected" || Boolean(state.hostSafeMode?.active)) &&
				state.connection !== null &&
				(!targetSaved || matchesSavedRemoteHost(targetSaved, state.connection.baseUrl));

			if (upgradeAbortController) {
				try {
					upgradeAbortController.abort();
				} catch {
					// ignore
				}
			}
			const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
			upgradeAbortController = controller;
			upgradingHostIsActive = isConnectedTarget;
			const upgradeSignal = controller?.signal;
			const isUpgradeCancelled = (): boolean =>
				Boolean(upgradeSignal?.aborted || (isConnectedTarget && gen !== modeSwitchGeneration));
			const reportUpgradeError = (errMsg: string): void => {
				if (isConnectedTarget && gen === modeSwitchGeneration) {
					set({ error: errMsg });
				}
			};
			let inSshFallback = false;
			let shouldRePairOnDeploy = Boolean(
				targetSaved?.needsRepair ||
					(targetSaved && state.hostRostersByKey[`remote:${targetSaved.id}`]?.status === "needs-repair"),
			);

			set({ remoteUpgradingHostId: targetId, ...(isConnectedTarget ? { error: null } : {}) });
			try {
				const attemptInPlaceUpgrade = async (
					baseUrl: string,
					token: string,
					options: {
						isActive: boolean;
						initialBootId?: string | null;
						savedHostId?: string;
					},
				): Promise<
					| {
							outcome: "done";
							result: {
								ok: boolean;
								status: "restarting" | "upgraded" | "needs_ssh" | "cancelled" | "failed" | "safe_mode";
								message: string;
								error?: string;
							};
					  }
					| { outcome: "fallthrough"; rePair?: boolean }
				> => {
					const connSignal = options.isActive ? getConnectionAbortSignal() : undefined;
					let previousBootId: string | null = options.initialBootId ?? null;
					if (!previousBootId) {
						try {
							const preSignal = combineAbortSignals(10_000, upgradeSignal, connSignal);
							const preHealth = await fetch(`${baseUrl}/health`, preSignal ? { signal: preSignal } : undefined);
							if (preHealth.ok) {
								const preData = (await preHealth.json()) as { bootId?: string };
								if (typeof preData.bootId === "string" && preData.bootId) previousBootId = preData.bootId;
							}
						} catch {
							// proceed without pre-bootId; require observing drop->up
						}
					}
					if (isUpgradeCancelled()) {
						return {
							outcome: "done",
							result: { ok: false, status: "cancelled", message: translate("common.cancel") },
						};
					}

					try {
						const postSignal = combineAbortSignals(30_000, upgradeSignal, connSignal);
						const res = await fetch(`${baseUrl}/api/host/upgrade`, {
							method: "POST",
							headers: { authorization: `Bearer ${token}` },
							...(postSignal ? { signal: postSignal } : {}),
						});
						if (!options.isActive && res.status === 401) {
							return { outcome: "fallthrough", rePair: true };
						}
						if (res.status === 404 || res.status === 501) {
							return { outcome: "fallthrough" };
						}
						if (!res.ok) {
							const errMsg = errorMessageFromBody(res.status, await res.text());
							reportUpgradeError(errMsg);
							return { outcome: "done", result: { ok: false, status: "failed", message: errMsg } };
						}
						const data = (await res.json()) as RemoteHostUpgradeResult;
						if (data.ok && data.status === "up-to-date") {
							return { outcome: "done", result: { ok: true, status: "upgraded", message: data.message } };
						}
						if (!data.ok && data.status === "unsupported") {
							return { outcome: "fallthrough" };
						}
						if (!data.ok) {
							const errMsg = data.error || data.message || "Host upgrade failed.";
							reportUpgradeError(errMsg);
							return { outcome: "done", result: { ok: false, status: "failed", message: errMsg } };
						}
						if (data.ok && data.status === "restarting") {
							// Wait until the upgraded process actually restarts (new bootId or observed down -> up).
							// Require 2 consecutive unreachable polls before setting sawDown so a single
							// high-latency tunnel blip never falsely marks the host as restarted.
							let sawDown = false;
							let consecutiveUnreachable = 0;
							const waited = await abortableSleep(2500, upgradeSignal);
							if (!waited || isUpgradeCancelled()) {
								return {
									outcome: "done",
									result: { ok: false, status: "cancelled", message: translate("common.cancel") },
								};
							}
							const deadline = Date.now() + 180_000;
							while (Date.now() < deadline) {
								if (isUpgradeCancelled()) {
									return {
										outcome: "done",
										result: { ok: false, status: "cancelled", message: translate("common.cancel") },
									};
								}
								try {
									const healthSignal = combineAbortSignals(10_000, upgradeSignal, connSignal);
									const health = await fetch(
										`${baseUrl}/health`,
										healthSignal ? { signal: healthSignal } : undefined,
									);
									if (health.ok || health.status === 503) {
										const hData = (await health.json().catch(() => ({}))) as {
											bootId?: string;
											hostBackend?: unknown;
											hostVersion?: unknown;
											appVersion?: unknown;
											gitCommit?: unknown;
											capabilities?: unknown;
											upgradeStatus?: RemoteHostUpgradeStatus;
											safeMode?: unknown;
											safeModeReason?: unknown;
											reason?: unknown;
											dbSchemaVersion?: unknown;
											hostSchemaVersion?: unknown;
											crashCount?: unknown;
											recoveryHint?: unknown;
											enteredAt?: unknown;
										};
										if (health.status === 503 && hData.safeMode !== true) {
											consecutiveUnreachable += 1;
											if (consecutiveUnreachable >= 2) sawDown = true;
										} else {
											consecutiveUnreachable = 0;
											const bootChanged =
												Boolean(previousBootId) && Boolean(hData.bootId) && hData.bootId !== previousBootId;
											if (!bootChanged && !sawDown && hData.upgradeStatus?.status === "failed") {
												if (targetSaved?.sshHost && targetSaved.sshUser && !isUpgradeCancelled()) {
													return { outcome: "fallthrough" };
												}
												const failMsg = hData.upgradeStatus.error || translate("bots.hostUpgrade.failed");
												reportUpgradeError(failMsg);
												return {
													outcome: "done",
													result: {
														ok: false,
														status: "failed",
														message: failMsg,
													},
												};
											}
											if (bootChanged || sawDown) {
												if (hData.safeMode === true) {
													const safeModeReason =
														(typeof hData.safeModeReason === "string" && hData.safeModeReason.trim()) ||
														"Host entered Safe Mode after upgrade";
													const safeModeInfo = parseSafeModePayload(hData) ?? {
														active: true as const,
														reason: safeModeReason,
														recoveryHint: "Upgrade the remote host to a newer version to recover safely.",
														enteredAt: Date.now(),
													};
													if (options.isActive && gen === modeSwitchGeneration) {
														const safeMeta = extractSafeModeHostMeta(hData as Record<string, unknown>);
														closeSocket();
														set({
															connected: false,
															connecting: false,
															connectionState: "disconnected",
															pendingOAuth: null,
															hostSafeMode: safeModeInfo,
															error: null,
															...(safeMeta.capabilities
																? { hostCapabilities: safeMeta.capabilities }
																: {}),
															...(safeMeta.hostVersion ? { hostVersion: safeMeta.hostVersion } : {}),
															...(safeMeta.appVersion ? { hostAppVersion: safeMeta.appVersion } : {}),
														});
													}
													return {
														outcome: "done",
														result: {
															ok: false,
															status: "safe_mode",
															message: safeModeReason,
															error: safeModeReason,
														},
													};
												}
												if (options.isActive) {
													if (gen === modeSwitchGeneration && !upgradeSignal?.aborted) {
														await get().reconnectNow();
													}
												} else if (options.savedHostId) {
													const metaPatch: UpdateSavedRemoteHostPatch = {};
													if (hData.hostBackend === "native" || hData.hostBackend === "docker") {
														metaPatch.backend = hData.hostBackend;
													}
													if (typeof hData.hostVersion === "string" && hData.hostVersion.trim()) {
														metaPatch.hostVersion = hData.hostVersion.trim();
													}
													if (typeof hData.appVersion === "string" && hData.appVersion.trim()) {
														metaPatch.appVersion = hData.appVersion.trim();
													}
													if (typeof hData.gitCommit === "string" && hData.gitCommit.trim()) {
														metaPatch.gitCommit = hData.gitCommit.trim();
													}
													if (Object.keys(metaPatch).length > 0) {
														void get()
															.updateSavedRemoteHost(options.savedHostId, metaPatch)
															.catch(() => undefined);
														const rosterKey = `remote:${options.savedHostId}`;
														set(state => {
															const prevRoster = state.hostRostersByKey[rosterKey];
															if (!prevRoster) return {};
															return {
																hostRostersByKey: {
																	...state.hostRostersByKey,
																	[rosterKey]: {
																		...prevRoster,
																		...(metaPatch.appVersion
																			? { appVersion: metaPatch.appVersion }
																			: {}),
																		...(metaPatch.gitCommit
																			? { gitCommit: metaPatch.gitCommit }
																			: {}),
																		...(metaPatch.hostVersion
																			? { hostVersion: metaPatch.hostVersion }
																			: {}),
																		...(metaPatch.backend ? { backend: metaPatch.backend } : {}),
																	},
																},
															};
														});
													}
												}
												return {
													outcome: "done",
													result: {
														ok: true,
														status: "upgraded",
														message: translate("bots.hostUpgrade.done"),
													},
												};
											}
										}
									} else {
										consecutiveUnreachable += 1;
										if (consecutiveUnreachable >= 2) sawDown = true;
									}
								} catch {
									if (isUpgradeCancelled()) {
										return {
											outcome: "done",
											result: { ok: false, status: "cancelled", message: translate("common.cancel") },
										};
									}
									consecutiveUnreachable += 1;
									if (consecutiveUnreachable >= 2) sawDown = true;
								}
								const slept = await abortableSleep(2000, upgradeSignal);
								if (!slept) {
									return {
										outcome: "done",
										result: { ok: false, status: "cancelled", message: translate("common.cancel") },
									};
								}
							}
							// Timed out without observing a restart; fall back to SSH if saved creds exist, else fail clearly.
							if (targetSaved?.sshHost && targetSaved.sshUser && !isUpgradeCancelled()) {
								return { outcome: "fallthrough" };
							}
							if (options.isActive && gen === modeSwitchGeneration && !upgradeSignal?.aborted) {
								void get()
									.reconnectNow()
									.catch(() => undefined);
							}
							const timeoutMsg = translate("bots.hostUpgrade.timedOut");
							reportUpgradeError(timeoutMsg);
							return { outcome: "done", result: { ok: false, status: "failed", message: timeoutMsg } };
						}
						return {
							outcome: "done",
							result: { ok: false, status: "failed", message: "Unexpected upgrade response." },
						};
					} catch {
						if (isUpgradeCancelled()) {
							return {
								outcome: "done",
								result: { ok: false, status: "cancelled", message: translate("common.cancel") },
							};
						}
						return { outcome: "fallthrough" };
					}
				};

				if (isConnectedTarget && state.connection && state.hasHostCapability("host-upgrade")) {
					const attempt = await attemptInPlaceUpgrade(state.connection.baseUrl, state.connection.token, {
						isActive: true,
						savedHostId: targetSaved?.id,
					});
					if (attempt.outcome === "done") return attempt.result;
				} else if (!isConnectedTarget && targetSaved && !targetSaved.needsRepair) {
					// Support one-click in-place HTTP upgrade for online non-active saved hosts without disrupting the active host.
					const botHostBridge = typeof window !== "undefined" ? window.omp?.botHost : undefined;
					const peeked = await botHostBridge
						?.selectSavedHost?.(targetSaved.id, { commit: false })
						.catch(() => null);
					if (!peeked?.token) {
						shouldRePairOnDeploy = true;
					} else if (!isUpgradeCancelled()) {
						const candidateUrls = Array.from(
							new Set([normalizeBaseUrl(peeked.baseUrl), ...getSavedHostCandidateUrls(targetSaved)]),
						);
						for (const candidateUrl of candidateUrls) {
							if (isUpgradeCancelled()) {
								return { ok: false, status: "cancelled", message: translate("common.cancel") };
							}
							try {
								const probeSignal = combineAbortSignals(6_000, upgradeSignal);
								const probeRes = await fetch(
									`${candidateUrl}/health`,
									probeSignal ? { signal: probeSignal } : undefined,
								);
								if (!probeRes.ok) continue;
								const probeData = (await probeRes.json().catch(() => ({}))) as {
									ok?: unknown;
									bootId?: unknown;
									hostBackend?: unknown;
									capabilities?: unknown;
								};
								if (probeData.ok === false) continue;
								if (
									(probeData.hostBackend === "native" || probeData.hostBackend === "docker") &&
									targetSaved.backend &&
									probeData.hostBackend !== targetSaved.backend
								) {
									shouldRePairOnDeploy = true;
								}
								const caps = Array.isArray(probeData.capabilities)
									? probeData.capabilities.filter((c): c is string => typeof c === "string")
									: [];
								if (!caps.includes("host-upgrade")) break;
								const attempt = await attemptInPlaceUpgrade(candidateUrl, peeked.token, {
									isActive: false,
									initialBootId: typeof probeData.bootId === "string" ? probeData.bootId : null,
									savedHostId: targetSaved.id,
								});
								if (attempt.outcome === "done") return attempt.result;
								if (attempt.rePair) shouldRePairOnDeploy = true;
								break;
							} catch {
								// try next candidate URL
							}
						}
					}
				}

				if (isUpgradeCancelled()) {
					return { ok: false, status: "cancelled", message: translate("common.cancel") };
				}

				if (targetSaved?.sshHost && targetSaved.sshUser) {
					const inferredBackend: RemoteHostBackend | "auto" =
						targetSaved.backend ??
						(isConnectedTarget && (state.hostBackend === "native" || state.hostBackend === "docker")
							? state.hostBackend
							: "auto");
					let inferredExposure: RemoteExposureMode = targetSaved.exposureMode ?? "cloudflare-tunnel";
					let inferredHostPort = targetSaved.hostPort ?? undefined;
					if (!targetSaved.exposureMode && targetSaved.baseUrl) {
						try {
							const parsed = new URL(normalizeBaseUrl(targetSaved.baseUrl));
							if (parsed.protocol === "http:") {
								inferredExposure = "direct";
								if (!inferredHostPort && parsed.port) {
									const p = Number.parseInt(parsed.port, 10);
									if (Number.isInteger(p) && p > 0 && p <= 65535) inferredHostPort = p;
								}
							}
						} catch {
							// keep default exposure mode
						}
					}
					inSshFallback = true;
					upgradeDeployHandoff = true;
					try {
						await get().deployRemoteHost(
							{
								host: targetSaved.sshHost,
								port: targetSaved.sshPort ?? 22,
								username: targetSaved.sshUser,
								identityFile: targetSaved.sshIdentityFile ?? undefined,
								backend: inferredBackend,
								exposureMode: inferredExposure,
								publicUrl: targetSaved.publicUrl ?? undefined,
								remoteDir: targetSaved.remoteDir ?? undefined,
								hostPort: inferredHostPort,
								syncAuth: true,
							},
							{
								name: targetSaved.name,
								replaceSavedHostId: targetSaved.id,
								connectAfterDeploy: isConnectedTarget,
								...(shouldRePairOnDeploy ? { rePairOnDeploy: true } : {}),
							},
						);
					} finally {
						upgradeDeployHandoff = false;
					}
					if (upgradeSignal?.aborted) {
						return { ok: false, status: "cancelled", message: translate("common.cancel") };
					}
					return {
						ok: true,
						status: "upgraded",
						message: translate("bots.hostUpgrade.done"),
					};
				}

				return {
					ok: false,
					status: "needs_ssh",
					message: translate("bots.hostUpgrade.needsSsh"),
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (
					upgradeSignal?.aborted ||
					(!inSshFallback && isConnectedTarget && gen !== modeSwitchGeneration) ||
					(inSshFallback && /^Remote deployment cancelled\.$/i.test(message))
				) {
					return { ok: false, status: "cancelled", message: translate("common.cancel") };
				}
				reportUpgradeError(message);
				return { ok: false, status: "failed", message };
			} finally {
				if (upgradeAbortController === controller) {
					upgradeAbortController = null;
					upgradingHostIsActive = false;
				}
				if (get().remoteUpgradingHostId === targetId) {
					set({ remoteUpgradingHostId: null });
				}
			}
		},

		cancelRemoteUpgrade: () => {
			if (upgradeAbortController) {
				try {
					upgradeAbortController.abort();
				} catch {
					// ignore
				}
				upgradeAbortController = null;
				upgradingHostIsActive = false;
			}
			set({ remoteUpgradingHostId: null });
			if (get().remoteDeploying) {
				void get().cancelRemoteDeploy();
			}
		},

		syncLocalBotsToRemote: async options => {
			if (get().migratingToRemote) {
				throw new Error(translate("bots.migration.syncing"));
			}
			const bridge = getLocalBotsBridge();
			if (!bridge?.exportMigrationBundle) {
				throw new Error(translate("bots.migration.desktopOnly"));
			}
			const state = get();
			if (!state.connection || state.hostMode === "local") {
				throw new Error(translate("bots.migration.connectFirst"));
			}
			if (!state.hasHostCapability("migration-import")) {
				throw new Error(translate("bots.migration.hostUnsupported"));
			}
			const gen = modeSwitchGeneration;
			const migGen = ++migrationGeneration;
			const targetConn = state.connection;
			set({ migratingToRemote: true, lastMigrationResult: null, error: null });
			try {
				const bundle = await bridge.exportMigrationBundle(options);
				if (gen !== modeSwitchGeneration || get().connection !== targetConn) {
					throw new Error("Host switched while preparing migration bundle.");
				}
				const importSignal = combineAbortSignals(180_000, getConnectionAbortSignal());
				const res = await fetch(`${targetConn.baseUrl}/api/migration/import`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${targetConn.token}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ bundle, options }),
					...(importSignal ? { signal: importSignal } : {}),
				});
				if (!res.ok) {
					throw new Error(errorMessageFromBody(res.status, await res.text()));
				}
				const rawResult = (await res.json()) as BotMigrationResult;
				const combinedWarnings = [...(bundle.warnings ?? []), ...(rawResult.warnings ?? [])];
				if (rawResult.ok && options?.pauseLocalRoutines && bridge.updateRoutine) {
					const localRoutineIds = [
						...new Set(
							(bundle.routines ?? [])
								.filter(r => r.enabled !== false && typeof r.sourceRoutineId === "string" && r.sourceRoutineId)
								.map(r => r.sourceRoutineId!),
						),
					];
					for (const routineId of localRoutineIds) {
						try {
							await bridge.updateRoutine(routineId, { enabled: false });
						} catch (pauseErr) {
							combinedWarnings.push(
								`Failed to pause local routine ${routineId}: ${pauseErr instanceof Error ? pauseErr.message : String(pauseErr)}`,
							);
						}
					}
				}
				const result: BotMigrationResult = { ...rawResult, warnings: combinedWarnings };
				if (gen !== modeSwitchGeneration || get().connection !== targetConn) {
					return result;
				}
				set({ lastMigrationResult: result });
				await get().sync();
				return result;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (gen === modeSwitchGeneration) {
					set({ error: message });
				}
				throw err;
			} finally {
				if (migGen === migrationGeneration && gen === modeSwitchGeneration) {
					set({ migratingToRemote: false });
				}
			}
		},

		exportMigrationBundle: async options => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.exportMigrationBundle !== "function") {
					throw new Error(translate("bots.migration.desktopOnly"));
				}
				return await bridge.exportMigrationBundle(options);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const qs = new URLSearchParams();
			if (options?.botIds && options.botIds.length > 0) qs.set("botIds", options.botIds.join(","));
			if (options?.includeWorkspaces !== undefined) {
				qs.set("includeWorkspaces", options.includeWorkspaces ? "1" : "0");
			}
			if (options?.includeAgentSeed !== undefined) {
				qs.set("includeAgentSeed", options.includeAgentSeed ? "1" : "0");
			}
			if (options?.includeMessages !== undefined) {
				qs.set("includeMessages", options.includeMessages ? "1" : "0");
			}
			if (options?.maxMessagesPerBot !== undefined) {
				qs.set("maxMessagesPerBot", String(options.maxMessagesPerBot));
			}
			const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
			const raw = await apiRequest<unknown>(connection, `/api/migration/export${suffix}`, {
				timeoutMs: 180_000,
			});
			const candidate = isPlainRecord(raw) && "bundle" in raw ? raw.bundle : raw;
			const validated = validateMigrationBundle(candidate);
			if (!validated.ok) {
				throw new Error(validated.error);
			}
			return validated.bundle;
		},

		importMigrationBundle: async (bundleOrJson, options) => {
			const validated =
				typeof bundleOrJson === "string"
					? parseMigrationBundleJson(bundleOrJson)
					: validateMigrationBundle(bundleOrJson);
			if (!validated.ok) {
				throw new Error(validated.error);
			}
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let rawResult: BotMigrationResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.importMigrationBundle !== "function") {
					throw new Error(translate("bots.migration.desktopOnly"));
				}
				rawResult = await bridge.importMigrationBundle(validated.bundle, options);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				rawResult = await apiRequest<BotMigrationResult>(connection, "/api/migration/import", {
					method: "POST",
					body: JSON.stringify({ bundle: validated.bundle, options }),
					timeoutMs: 180_000,
				});
			}
			const result: BotMigrationResult = {
				...rawResult,
				warnings: [...new Set([...validated.warnings, ...(rawResult.warnings ?? [])])],
			};
			if (gen === modeSwitchGeneration && (expectedConnection === null || get().connection === expectedConnection)) {
				set({ lastMigrationResult: result });
				if (result.ok) {
					await get().sync();
				}
			}
			return result;
		},

		deployRemoteHost: async (request, meta) => {
			const preserveUpgrade = upgradeDeployHandoff;
			upgradeDeployHandoff = false;
			if (get().remoteDeploying) {
				throw new Error("A remote deployment is already in progress.");
			}
			const bridge = getLocalBotsBridge();
			if (!bridge?.deployRemote) {
				throw new Error(translate("bots.error.sshDeployDesktopOnly"));
			}
			const dGen = ++deployGeneration;
			const startModeGen = modeSwitchGeneration;
			const connectsActive = meta?.connectAfterDeploy !== false;
			deployingConnectsActive = connectsActive;
			const isDeployCancelled = (): boolean =>
				dGen !== deployGeneration || (connectsActive && startModeGen !== modeSwitchGeneration);
			const clearSet = new Set<SavedHostClearableField>(meta?.clearFields ?? []);
			const sshRequest: RemoteDeployRequest = {
				...request,
				identityFile: request.identityFile?.trim() || undefined,
				publicUrl: request.publicUrl?.trim() || undefined,
				remoteDir: request.remoteDir?.trim() || undefined,
			};
			set({
				remoteDeploying: true,
				remoteDeployProgress: {
					phase: "connecting",
					message: translate("bots.deploy.connectingHost", { host: request.host }),
					percent: 5,
					timestamp: Date.now(),
				},
				remoteDeployLogs: [],
				...(connectsActive ? { error: null } : {}),
			});
			const unsubscribe = bridge.onDeployProgress?.(progress => {
				if (isDeployCancelled()) return;
				set(state => ({
					remoteDeployProgress: progress,
					remoteDeployLogs:
						state.remoteDeployLogs.at(-1) === progress.message
							? state.remoteDeployLogs
							: [...state.remoteDeployLogs.slice(-199), progress.message],
				}));
			});
			try {
				const result = await bridge.deployRemote(sshRequest);
				if (isDeployCancelled()) {
					throw new Error("Remote deployment cancelled.");
				}
				const sshIdentityFile =
					request.identityFile !== undefined
						? request.identityFile.trim() || null
						: clearSet.has("sshIdentityFile")
							? null
							: undefined;
				const publicUrl =
					request.publicUrl !== undefined
						? request.publicUrl.trim() || null
						: clearSet.has("publicUrl")
							? null
							: undefined;
				const remoteDir =
					request.remoteDir !== undefined
						? request.remoteDir.trim() || null
						: clearSet.has("remoteDir")
							? null
							: undefined;
				const hostPort =
					request.hostPort !== undefined ? request.hostPort : clearSet.has("hostPort") ? null : undefined;
				if (meta?.connectAfterDeploy === false) {
					const normalizedResultUrl = normalizeBaseUrl(result.hostUrl);
					let detectedBackend: RemoteHostBackend | undefined;
					let detectedHostVersion: string | undefined;
					let detectedAppVersion: string | undefined;
					let detectedGitCommit: string | undefined;
					try {
						const healthSignal = combineAbortSignals(10_000, upgradeAbortController?.signal);
						const healthRes = await fetch(
							`${normalizedResultUrl}/health`,
							healthSignal ? { signal: healthSignal } : undefined,
						);
						if (healthRes.ok) {
							const hData = (await healthRes.json().catch(() => ({}))) as {
								hostBackend?: unknown;
								hostVersion?: unknown;
								appVersion?: unknown;
								gitCommit?: unknown;
							};
							if (hData.hostBackend === "native" || hData.hostBackend === "docker") {
								detectedBackend = hData.hostBackend;
							}
							if (typeof hData.hostVersion === "string" && hData.hostVersion.trim()) {
								detectedHostVersion = hData.hostVersion.trim();
							}
							if (typeof hData.appVersion === "string" && hData.appVersion.trim()) {
								detectedAppVersion = hData.appVersion.trim();
							}
							if (typeof hData.gitCommit === "string" && hData.gitCommit.trim()) {
								detectedGitCommit = hData.gitCommit.trim();
							}
						}
					} catch {
						// best-effort post-deploy health probe
					}
					if (isDeployCancelled()) {
						throw new Error("Remote deployment cancelled.");
					}
					if (meta.replaceSavedHostId) {
						const existingSaved = get().savedRemoteHosts.find(h => h.id === meta.replaceSavedHostId);
						const resolvedBackend =
							detectedBackend ??
							result.backend ??
							(request.backend === "native" || request.backend === "docker" ? request.backend : undefined);
						const metaPatch: UpdateSavedRemoteHostPatch = {
							...(meta.name?.trim() ? { name: meta.name.trim() } : {}),
							...(meta.description !== undefined ? { description: meta.description } : {}),
							...(normalizedResultUrl ? { baseUrl: normalizedResultUrl } : {}),
							sshHost: request.host,
							sshPort: request.port ?? 22,
							sshUser: request.username,
							...(sshIdentityFile !== undefined ? { sshIdentityFile } : {}),
							exposureMode: result.exposureMode,
							...(hostPort !== undefined ? { hostPort } : {}),
							...(remoteDir !== undefined ? { remoteDir } : {}),
							...(publicUrl !== undefined ? { publicUrl } : {}),
							...(resolvedBackend ? { backend: resolvedBackend } : {}),
							...(detectedHostVersion ? { hostVersion: detectedHostVersion } : {}),
							...(detectedAppVersion ? { appVersion: detectedAppVersion } : {}),
							...(detectedGitCommit ? { gitCommit: detectedGitCommit } : {}),
						};
						let repairedCredential = false;
						const botHostStore = typeof window !== "undefined" ? window.omp?.botHost : undefined;
						const shouldRePair =
							Boolean(meta.rePairOnDeploy || existingSaved?.needsRepair) ||
							Boolean(existingSaved?.backend && resolvedBackend && existingSaved.backend !== resolvedBackend);
						if (shouldRePair && result.pairingCode?.trim() && botHostStore?.setCredential) {
							try {
								const prevActiveCred =
									typeof botHostStore.getCredential === "function"
										? await botHostStore.getCredential().catch(() => undefined)
										: undefined;
								const pairSignal = combineAbortSignals(15_000, upgradeAbortController?.signal);
								const pairRes = await fetch(`${normalizedResultUrl}/api/pair`, {
									method: "POST",
									headers: { "content-type": "application/json" },
									body: JSON.stringify({ code: result.pairingCode.trim() }),
									...(pairSignal ? { signal: pairSignal } : {}),
								});
								if (isDeployCancelled()) {
									throw new Error("Remote deployment cancelled.");
								}
								if (pairRes.ok) {
									const pairData = (await pairRes.json().catch(() => ({}))) as { token?: unknown };
									if (typeof pairData.token === "string" && pairData.token.trim()) {
										const freshToken = pairData.token.trim();
										await botHostStore.setCredential({
											...metaPatch,
											baseUrl: normalizedResultUrl,
											token: freshToken,
											saveToSavedHosts: true,
											replaceSavedHostId: meta.replaceSavedHostId,
										});
										backgroundHostTokens.set(`remote:${meta.replaceSavedHostId}`, freshToken);
										repairedCredential = true;
										if (prevActiveCred && normalizeBaseUrl(prevActiveCred.baseUrl) !== normalizedResultUrl) {
											if (prevActiveCred.saveToSavedHosts === false) {
												await botHostStore.setCredential(prevActiveCred).catch(() => undefined);
											} else {
												const prevSaved = findMatchingSavedRemoteHost(
													get().savedRemoteHosts,
													prevActiveCred.baseUrl,
												);
												if (prevSaved && typeof botHostStore.selectSavedHost === "function") {
													await botHostStore
														.selectSavedHost(prevSaved.id, { commit: true })
														.catch(() => undefined);
												} else {
													await botHostStore.setCredential(prevActiveCred).catch(() => undefined);
												}
											}
										} else if (
											prevActiveCred === null &&
											get().hostMode === "local" &&
											typeof botHostStore.clearCredential === "function"
										) {
											await botHostStore.clearCredential().catch(() => undefined);
										}
									}
								}
							} catch (err) {
								if (isDeployCancelled()) {
									throw err;
								}
								// best-effort re-pair for needsRepair host
							}
						}
						if (typeof botHostStore?.updateSavedHost === "function") {
							await get()
								.updateSavedRemoteHost(meta.replaceSavedHostId, metaPatch)
								.catch(() => undefined);
						} else if (repairedCredential) {
							await get()
								.loadSavedRemoteHosts()
								.catch(() => undefined);
						}
						void get()
							.loadAllHostRosters({ hostKey: `remote:${meta.replaceSavedHostId}` })
							.catch(() => undefined);
					}
					return result;
				}
				upgradeConnectHandoff = preserveUpgrade;
				deployConnectHandoff = true;
				try {
					await get().connect(result.hostUrl, result.pairingCode, "remote", {
						name: meta?.name?.trim() || undefined,
						...(meta?.description !== undefined ? { description: meta.description } : {}),
						sshHost: request.host,
						sshPort: request.port ?? 22,
						sshUser: request.username,
						sshIdentityFile,
						exposureMode: result.exposureMode,
						hostPort,
						remoteDir,
						publicUrl,
						replaceSavedHostId: meta?.replaceSavedHostId,
						backend:
							result.backend ??
							(request.backend === "native" || request.backend === "docker" ? request.backend : undefined),
					});
				} finally {
					upgradeConnectHandoff = false;
					deployConnectHandoff = false;
				}
				if (dGen !== deployGeneration) {
					throw new Error("Remote deployment cancelled.");
				}
				return result;
			} catch (error) {
				if (!isDeployCancelled() && connectsActive) {
					set({
						error: describeError(error),
					});
				}
				throw error;
			} finally {
				unsubscribe?.();
				if (dGen === deployGeneration) {
					deployingConnectsActive = false;
					set({ remoteDeploying: false });
				}
			}
		},

		cancelRemoteDeploy: async () => {
			const cancelGen = ++deployGeneration;
			abortPendingHostSwitch();
			if (deployConnectCommitGen !== null) {
				deployConnectCommitGen = null;
				modeSwitchGeneration += 1;
				abortInFlightConnectionOps();
				closeSocket();
				set({
					connecting: false,
					connected: false,
					connectionState: "disconnected",
				});
			} else {
				set(state =>
					state.connecting && !state.connected
						? { connecting: false, connectionState: state.connection ? "reconnecting" : "disconnected" }
						: {},
				);
			}
			const bridge = getLocalBotsBridge();
			try {
				await bridge?.cancelRemoteDeploy?.();
			} catch {
				// ignore cancel bridge errors
			}
			if (cancelGen === deployGeneration) {
				set({ remoteDeploying: false, remoteDeployProgress: null, remoteDeployLogs: [] });
			}
		},

		resetRemoteDeploy: () => {
			if (get().remoteDeploying) return;
			preflightGeneration += 1;
			set({
				remoteDeployProgress: null,
				remoteDeployLogs: [],
				remotePreflighting: false,
				remotePreflightReport: null,
			});
		},

		loadBriefings: async options => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++briefingsReqSeq;
			const loadSeq = ++briefingsLoadSeq;
			const bridge = getLocalBotsBridge();
			set({ briefingsLoading: true });
			try {
				let items: BotBriefing[];
				if (!isRemoteTransport(get()) && bridge) {
					if (typeof bridge.listBriefings === "function") {
						const raw = await bridge.listBriefings(options);
						items = unwrapArrayPayload<BotBriefing>(raw, ["briefings", "items"]);
					} else {
						items = [];
					}
				} else {
					const connection = get().connection;
					if (!connection) {
						items = [];
					} else {
						const params = new URLSearchParams();
						if (options?.botId) params.set("botId", options.botId);
						if (options?.tier) {
							params.set("tier", Array.isArray(options.tier) ? options.tier.join(",") : String(options.tier));
						}
						if (options?.unreadOnly) params.set("unreadOnly", "true");
						if (typeof options?.sinceMs === "number" && Number.isFinite(options.sinceMs)) {
							params.set("sinceMs", String(options.sinceMs));
						}
						if (typeof options?.limit === "number" && Number.isFinite(options.limit)) {
							params.set("limit", String(options.limit));
						}
						const qs = params.toString();
						try {
							const raw = await apiRequest<unknown>(connection, `/api/briefings${qs ? `?${qs}` : ""}`);
							items = unwrapArrayPayload<BotBriefing>(raw, ["briefings", "items"]);
						} catch (error) {
							if ((error as BotApiError | undefined)?.status === 404) {
								items = [];
							} else {
								throw error;
							}
						}
					}
				}
				if (gen === modeSwitchGeneration && reqSeq === briefingsReqSeq) {
					set(state => {
						const nextBriefings = mergeScopedByBotId(state.briefings, items, options?.botId);
						return {
							briefings: nextBriefings,
							targetSummaries: mergeBriefingSummaryIntoTargets(state.targetSummaries, nextBriefings, state.bots),
							briefingsLoading: false,
						};
					});
				}
				return items;
			} finally {
				if (gen === modeSwitchGeneration && loadSeq === briefingsLoadSeq && get().briefingsLoading) {
					set({ briefingsLoading: false });
				}
			}
		},

		markBriefingRead: async id => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.markBriefingRead !== "function") return null;
				raw = await bridge.markBriefingRead(id);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/briefings/${encodeURIComponent(id)}/read`, {
					method: "POST",
				});
			}
			const updated = unwrapObjectPayload<BotBriefing>(raw, ["briefing", "item"]);
			const hasFullBriefing = Boolean(
				updated && typeof updated.id === "string" && typeof updated.title === "string",
			);
			if (gen === modeSwitchGeneration) {
				briefingsReqSeq += 1;
				if (hasFullBriefing && updated) {
					set(state => ({ briefings: prependOrUpsertById(state.briefings, updated) }));
					return updated;
				}
				const now = Date.now();
				let patched: BotBriefing | null = null;
				set(state => ({
					briefings: state.briefings.map(b => {
						if (b.id !== id) return b;
						patched = { ...b, readAt: b.readAt ?? now };
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullBriefing ? updated : null;
		},

		markAllBriefingsRead: async botId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let result: { ok: boolean; count: number };
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.markAllBriefingsRead !== "function") {
					return { ok: false, count: 0 };
				}
				result = await bridge.markAllBriefingsRead(botId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				result = await apiRequest<{ ok: boolean; count: number }>(connection, "/api/briefings/mark-all-read", {
					method: "POST",
					body: JSON.stringify(botId ? { botId } : {}),
				});
			}
			if (
				result.ok !== false &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				briefingsReqSeq += 1;
				const now = Date.now();
				set(state => ({
					briefings: state.briefings.map(item =>
						item.readAt === null && (!botId || item.botId === botId) ? { ...item, readAt: now } : item,
					),
				}));
			}
			return result;
		},

		rateBriefing: async (id, rating) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.rateBriefing !== "function") return null;
				raw = await bridge.rateBriefing(id, rating);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/briefings/${encodeURIComponent(id)}/rate`, {
					method: "POST",
					body: JSON.stringify({ rating }),
				});
			}
			const updated = unwrapObjectPayload<BotBriefing>(raw, ["briefing", "item"]);
			const hasFullBriefing = Boolean(
				updated && typeof updated.id === "string" && typeof updated.title === "string",
			);
			if (gen === modeSwitchGeneration) {
				briefingsReqSeq += 1;
				if (hasFullBriefing && updated) {
					set(state => ({ briefings: prependOrUpsertById(state.briefings, updated) }));
					return updated;
				}
				let patched: BotBriefing | null = null;
				set(state => ({
					briefings: state.briefings.map(b => {
						if (b.id !== id) return b;
						patched = { ...b, rating };
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullBriefing ? updated : null;
		},

		recordBriefingSignal: async (id, signal) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.recordBriefingSignal !== "function") return null;
				raw = await bridge.recordBriefingSignal(id, signal);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/briefings/${encodeURIComponent(id)}/signal`, {
					method: "POST",
					body: JSON.stringify({ signal }),
				});
			}
			const updated = unwrapObjectPayload<BotBriefing>(raw, ["briefing", "item"]);
			const hasFullBriefing = Boolean(
				updated && typeof updated.id === "string" && typeof updated.title === "string",
			);
			const marksRead = signal === "replied" || signal === "dismissed";
			if (gen === modeSwitchGeneration) {
				briefingsReqSeq += 1;
				const now = Date.now();
				if (hasFullBriefing && updated) {
					const normalized = marksRead && updated.readAt === null ? { ...updated, readAt: now } : updated;
					set(state => ({ briefings: prependOrUpsertById(state.briefings, normalized) }));
					return normalized;
				}
				let patched: BotBriefing | null = null;
				set(state => ({
					briefings: state.briefings.map(b => {
						if (b.id !== id) return b;
						patched = marksRead ? { ...b, readAt: b.readAt ?? now } : b;
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullBriefing ? updated : null;
		},

		curateBriefing: async (id, followup) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.curateBriefing !== "function") return null;
				raw = await bridge.curateBriefing(id, followup);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/briefings/${encodeURIComponent(id)}/curate`, {
					method: "POST",
					body: JSON.stringify({ followup }),
				});
			}
			const updated = unwrapObjectPayload<BotBriefing>(raw, ["briefing", "item"]);
			const hasFullBriefing = Boolean(
				updated && typeof updated.id === "string" && typeof updated.title === "string",
			);
			if (gen === modeSwitchGeneration) {
				briefingsReqSeq += 1;
				if (hasFullBriefing && updated) {
					set(state => ({ briefings: prependOrUpsertById(state.briefings, updated) }));
					return updated;
				}
				let patched: BotBriefing | null = null;
				set(state => ({
					briefings: state.briefings.map(b => {
						if (b.id !== id) return b;
						patched = { ...b, curatedFollowup: followup };
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullBriefing ? updated : null;
		},

		generateBriefingAudio: async id => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.generateBriefingAudio !== "function") return null;
				raw = await bridge.generateBriefingAudio(id);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/briefings/${encodeURIComponent(id)}/audio`, {
					method: "POST",
					timeoutMs: 90_000,
				});
			}
			if (isPlainRecord(raw) && raw.ok === false) {
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			const rawAudioMimeType =
				isPlainRecord(raw) && typeof raw.audioMimeType === "string" && raw.audioMimeType
					? raw.audioMimeType
					: isPlainRecord(raw) && typeof raw.mimeType === "string" && raw.mimeType
						? raw.mimeType
						: "audio/wav";
			const updated = unwrapObjectPayload<BotBriefing>(raw, ["briefing", "item"]);
			const hasFullBriefing = Boolean(
				updated && typeof updated.id === "string" && typeof updated.title === "string",
			);
			if (gen === modeSwitchGeneration) {
				if (hasFullBriefing && updated) {
					briefingsReqSeq += 1;
					const hydrated: BotBriefing =
						!updated.audioBase64 && isPlainRecord(raw) && typeof raw.audioBase64 === "string"
							? {
									...updated,
									audioBase64: raw.audioBase64,
									audioMimeType: updated.audioMimeType || rawAudioMimeType,
								}
							: updated;
					set(state => ({ briefings: prependOrUpsertById(state.briefings, hydrated) }));
					return hydrated;
				}
				if (isPlainRecord(raw) && typeof raw.audioBase64 === "string") {
					briefingsReqSeq += 1;
					const audioBase64 = raw.audioBase64;
					let patched: BotBriefing | null = null;
					set(state => ({
						briefings: state.briefings.map(b => {
							if (b.id !== id) return b;
							patched = { ...b, audioBase64, audioMimeType: rawAudioMimeType };
							return patched;
						}),
					}));
					return patched;
				}
			}
			return hasFullBriefing ? updated : null;
		},

		mergeSpeculativeBranch: async id => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.mergeSpeculativeBranch !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = await bridge.mergeSpeculativeBranch(id);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/briefings/${encodeURIComponent(id)}/speculative/merge`, {
					method: "POST",
					timeoutMs: 60_000,
				});
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const ok = rec.ok === true;
			const message =
				typeof rec.message === "string" ? rec.message : typeof rec.output === "string" ? rec.output : undefined;
			const error = typeof rec.error === "string" ? rec.error : undefined;
			const branch = typeof rec.branch === "string" || rec.branch === null ? rec.branch : undefined;
			const rawBriefing = unwrapObjectPayload<BotBriefing>(rec, ["briefing"]);
			const hasFullBriefing = Boolean(
				rawBriefing && typeof rawBriefing.id === "string" && typeof rawBriefing.title === "string",
			);
			const result: SpeculativeBranchActionResult = {
				ok,
				...(branch !== undefined ? { branch } : {}),
				...(hasFullBriefing ? { briefing: rawBriefing } : {}),
				...(message !== undefined ? { message } : {}),
				...(error !== undefined ? { error } : {}),
			};
			if (gen === modeSwitchGeneration) {
				if (hasFullBriefing && rawBriefing) {
					briefingsReqSeq += 1;
					set(state => ({ briefings: prependOrUpsertById(state.briefings, rawBriefing) }));
				} else if (ok) {
					briefingsReqSeq += 1;
					set(state => ({
						briefings: state.briefings.map(b =>
							b.id === id ? { ...b, speculativeBranch: null, speculativeResolution: "merged" } : b,
						),
					}));
				}
			}
			return result;
		},

		discardSpeculativeBranch: async id => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.discardSpeculativeBranch !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = await bridge.discardSpeculativeBranch(id);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(
					connection,
					`/api/briefings/${encodeURIComponent(id)}/speculative/discard`,
					{
						method: "POST",
						timeoutMs: 60_000,
					},
				);
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const ok = rec.ok === true;
			const message =
				typeof rec.message === "string" ? rec.message : typeof rec.output === "string" ? rec.output : undefined;
			const error = typeof rec.error === "string" ? rec.error : undefined;
			const branch = typeof rec.branch === "string" || rec.branch === null ? rec.branch : undefined;
			const rawBriefing = unwrapObjectPayload<BotBriefing>(rec, ["briefing"]);
			const hasFullBriefing = Boolean(
				rawBriefing && typeof rawBriefing.id === "string" && typeof rawBriefing.title === "string",
			);
			const result: SpeculativeBranchActionResult = {
				ok,
				...(branch !== undefined ? { branch } : {}),
				...(hasFullBriefing ? { briefing: rawBriefing } : {}),
				...(message !== undefined ? { message } : {}),
				...(error !== undefined ? { error } : {}),
			};
			if (gen === modeSwitchGeneration) {
				if (hasFullBriefing && rawBriefing) {
					briefingsReqSeq += 1;
					set(state => ({ briefings: prependOrUpsertById(state.briefings, rawBriefing) }));
				} else if (ok) {
					briefingsReqSeq += 1;
					set(state => ({
						briefings: state.briefings.map(b =>
							b.id === id ? { ...b, speculativeBranch: null, speculativeResolution: "discarded" } : b,
						),
					}));
				}
			}
			return result;
		},

		getBriefingSpeculativeDiff: async briefingId => {
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.getBriefingSpeculativeDiff !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.getBriefingSpeculativeDiff(briefingId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(
					connection,
					`/api/briefings/${encodeURIComponent(briefingId)}/speculative/diff`,
					{ timeoutMs: 30_000 },
				);
			}
			const rec = isPlainRecord(raw) ? raw : {};
			if (rec.ok === false) {
				const errText =
					typeof rec.error === "string" && rec.error.trim() ? rec.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			return {
				branch: typeof rec.branch === "string" ? rec.branch : "",
				...(typeof rec.baseBranch === "string" || rec.baseBranch === null ? { baseBranch: rec.baseBranch } : {}),
				commits: Array.isArray(rec.commits)
					? rec.commits.filter((item): item is string => typeof item === "string")
					: [],
				stat: typeof rec.stat === "string" ? rec.stat : "",
				diff: typeof rec.diff === "string" ? rec.diff : "",
				...(typeof rec.truncated === "boolean" ? { truncated: rec.truncated } : {}),
			};
		},

		loadOpenLoops: async options => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++openLoopsReqSeq;
			const bridge = getLocalBotsBridge();
			set({ openLoopsLoading: true });
			try {
				let items: BotOpenLoop[];
				if (!isRemoteTransport(get()) && bridge) {
					if (typeof bridge.listOpenLoops === "function") {
						const raw = await bridge.listOpenLoops(options);
						items = unwrapArrayPayload<BotOpenLoop>(raw, ["loops", "openLoops", "items"]);
					} else {
						items = [];
					}
				} else {
					const connection = get().connection;
					if (!connection) {
						items = [];
					} else {
						const params = new URLSearchParams();
						if (options?.botId) params.set("botId", options.botId);
						if (options?.status) {
							params.set(
								"status",
								Array.isArray(options.status) ? options.status.join(",") : String(options.status),
							);
						}
						if (options?.kind) params.set("kind", options.kind);
						if (typeof options?.limit === "number" && Number.isFinite(options.limit)) {
							params.set("limit", String(options.limit));
						}
						const qs = params.toString();
						try {
							const raw = await apiRequest<unknown>(connection, `/api/open-loops${qs ? `?${qs}` : ""}`);
							items = unwrapArrayPayload<BotOpenLoop>(raw, ["loops", "openLoops", "items"]);
						} catch (error) {
							if ((error as BotApiError | undefined)?.status === 404) {
								items = [];
							} else {
								throw error;
							}
						}
					}
				}
				if (gen === modeSwitchGeneration && reqSeq === openLoopsReqSeq) {
					set(state => ({
						openLoops: mergeScopedByBotId(state.openLoops, items, options?.botId),
						openLoopsLoading: false,
					}));
				}
				return items;
			} finally {
				if (gen === modeSwitchGeneration && reqSeq === openLoopsReqSeq && get().openLoopsLoading) {
					set({ openLoopsLoading: false });
				}
			}
		},

		createOpenLoop: async input => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			const defaultBotId =
				input.botId ?? get().bots.find(b => b.isMain)?.id ?? get().activeBotId ?? get().bots[0]?.id ?? "";
			const payload: CreateOpenLoopInput = { ...input, botId: defaultBotId };
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.createOpenLoop !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.createOpenLoop(payload);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, "/api/open-loops", {
					method: "POST",
					body: JSON.stringify(payload),
				});
			}
			const created = unwrapObjectPayload<BotOpenLoop>(raw, ["loop", "openLoop", "item"]);
			if (!created || typeof created.id !== "string" || typeof created.topic !== "string") {
				throw new Error(translate("bots.error.generic"));
			}
			if (gen === modeSwitchGeneration) {
				set(state => ({ openLoops: prependOrUpsertById(state.openLoops, created) }));
			}
			return created;
		},

		updateOpenLoop: async (id, patch) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.updateOpenLoop !== "function") return null;
				raw = await bridge.updateOpenLoop(id, patch);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/open-loops/${encodeURIComponent(id)}`, {
					method: "PATCH",
					body: JSON.stringify(patch),
				});
			}
			const updated = unwrapObjectPayload<BotOpenLoop>(raw, ["loop", "openLoop", "item"]);
			const hasFullLoop = Boolean(updated && typeof updated.id === "string" && typeof updated.topic === "string");
			if (gen === modeSwitchGeneration) {
				if (hasFullLoop && updated) {
					set(state => ({ openLoops: prependOrUpsertById(state.openLoops, updated) }));
					return updated;
				}
				const now = Date.now();
				let patched: BotOpenLoop | null = null;
				set(state => ({
					openLoops: state.openLoops.map(loop => {
						if (loop.id !== id) return loop;
						patched = { ...loop, ...patch, updatedAt: now };
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullLoop ? updated : null;
		},

		loadDeferredApprovals: async options => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++deferredApprovalsReqSeq;
			const bridge = getLocalBotsBridge();
			let items: BotDeferredApproval[];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listDeferredApprovals === "function") {
					const raw = await bridge.listDeferredApprovals(options);
					items = unwrapArrayPayload<BotDeferredApproval>(raw, ["approvals", "deferredApprovals", "items"]);
				} else {
					items = [];
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					items = [];
				} else {
					const params = new URLSearchParams();
					if (options?.botId) params.set("botId", options.botId);
					if (options?.status) {
						params.set(
							"status",
							Array.isArray(options.status) ? options.status.join(",") : String(options.status),
						);
					}
					if (typeof options?.limit === "number" && Number.isFinite(options.limit)) {
						params.set("limit", String(options.limit));
					}
					const qs = params.toString();
					try {
						const raw = await apiRequest<unknown>(connection, `/api/deferred-approvals${qs ? `?${qs}` : ""}`);
						items = unwrapArrayPayload<BotDeferredApproval>(raw, ["approvals", "deferredApprovals", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							items = [];
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration && reqSeq === deferredApprovalsReqSeq) {
				set(state => ({
					deferredApprovals: mergeScopedByBotId(state.deferredApprovals, items, options?.botId),
				}));
			}
			return items;
		},

		resolveDeferredApproval: async (id, approved, note, resolution) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			const effectiveResolution: Exclude<BotDeferredApprovalStatus, "pending"> =
				resolution ?? (approved ? "approved" : "rejected");
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.resolveDeferredApproval !== "function") return null;
				raw =
					resolution !== undefined
						? await bridge.resolveDeferredApproval(id, approved, note, resolution)
						: await bridge.resolveDeferredApproval(id, approved, note);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/deferred-approvals/${encodeURIComponent(id)}/resolve`, {
					method: "POST",
					body: JSON.stringify({
						approved,
						status: effectiveResolution,
						...(note !== undefined ? { note } : {}),
					}),
					timeoutMs: 60_000,
				});
			}
			const updated = unwrapObjectPayload<BotDeferredApproval>(raw, ["deferred", "approval", "item"]);
			const hasFullItem = Boolean(updated && typeof updated.id === "string" && typeof updated.status === "string");
			if (isPlainRecord(raw) && raw.ok === false) {
				if (gen === modeSwitchGeneration && hasFullItem && updated) {
					deferredApprovalsReqSeq += 1;
					set(state => ({ deferredApprovals: prependOrUpsertById(state.deferredApprovals, updated) }));
				}
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			if (gen === modeSwitchGeneration) {
				deferredApprovalsReqSeq += 1;
				if (hasFullItem && updated) {
					set(state => ({ deferredApprovals: prependOrUpsertById(state.deferredApprovals, updated) }));
					return updated;
				}
				const now = Date.now();
				let patched: BotDeferredApproval | null = null;
				set(state => ({
					deferredApprovals: state.deferredApprovals.map(item => {
						if (item.id !== id) return item;
						patched = {
							...item,
							status: effectiveResolution,
							resolvedAt: now,
							...(note !== undefined ? { resolutionNote: note } : {}),
						};
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullItem ? updated : null;
		},

		loadHumanRequests: async options => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++humanRequestsReqSeq;
			const bridge = getLocalBotsBridge();
			let items: BotHumanRequest[];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listHumanRequests === "function") {
					const raw = await bridge.listHumanRequests(options);
					items = unwrapArrayPayload<BotHumanRequest>(raw, ["requests", "humanRequests", "items"]);
				} else {
					items = [];
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					items = [];
				} else {
					const params = new URLSearchParams();
					if (options?.botId) params.set("botId", options.botId);
					if (options?.status) {
						params.set(
							"status",
							Array.isArray(options.status) ? options.status.join(",") : String(options.status),
						);
					}
					if (typeof options?.limit === "number" && Number.isFinite(options.limit)) {
						params.set("limit", String(options.limit));
					}
					const qs = params.toString();
					try {
						const raw = await apiRequest<unknown>(connection, `/api/human-requests${qs ? `?${qs}` : ""}`);
						items = unwrapArrayPayload<BotHumanRequest>(raw, ["requests", "humanRequests", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							items = [];
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration && reqSeq === humanRequestsReqSeq) {
				set(state => ({
					humanRequests: mergeScopedByBotId(state.humanRequests, items, options?.botId),
				}));
			}
			return items;
		},

		fulfillHumanRequest: async (id, input) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.fulfillHumanRequest !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.fulfillHumanRequest(id, input);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/human-requests/${encodeURIComponent(id)}/fulfill`, {
					method: "POST",
					body: JSON.stringify(input),
					timeoutMs: 60_000,
				});
			}
			const updated = unwrapObjectPayload<BotHumanRequest>(raw, ["request", "humanRequest", "item"]);
			const hasFullItem = Boolean(updated && typeof updated.id === "string" && typeof updated.status === "string");
			if (isPlainRecord(raw) && raw.ok === false) {
				if (gen === modeSwitchGeneration && hasFullItem && updated) {
					humanRequestsReqSeq += 1;
					set(state => ({ humanRequests: prependOrUpsertById(state.humanRequests, updated) }));
				}
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			if (gen === modeSwitchGeneration) {
				humanRequestsReqSeq += 1;
				if (hasFullItem && updated) {
					set(state => ({ humanRequests: prependOrUpsertById(state.humanRequests, updated) }));
					return updated;
				}
				const now = Date.now();
				let patched: BotHumanRequest | null = null;
				set(state => ({
					humanRequests: state.humanRequests.map(item => {
						if (item.id !== id) return item;
						patched = {
							...item,
							status: "fulfilled",
							resolvedAt: now,
							...(input.note !== undefined ? { responseNote: input.note } : {}),
						};
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullItem ? updated : null;
		},

		declineHumanRequest: async (id, note) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.declineHumanRequest !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.declineHumanRequest(id, note);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/human-requests/${encodeURIComponent(id)}/decline`, {
					method: "POST",
					body: JSON.stringify(note !== undefined ? { note } : {}),
				});
			}
			const updated = unwrapObjectPayload<BotHumanRequest>(raw, ["request", "humanRequest", "item"]);
			const hasFullItem = Boolean(updated && typeof updated.id === "string" && typeof updated.status === "string");
			if (isPlainRecord(raw) && raw.ok === false) {
				if (gen === modeSwitchGeneration && hasFullItem && updated) {
					humanRequestsReqSeq += 1;
					set(state => ({ humanRequests: prependOrUpsertById(state.humanRequests, updated) }));
				}
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			if (gen === modeSwitchGeneration) {
				humanRequestsReqSeq += 1;
				if (hasFullItem && updated) {
					set(state => ({ humanRequests: prependOrUpsertById(state.humanRequests, updated) }));
					return updated;
				}
				const now = Date.now();
				let patched: BotHumanRequest | null = null;
				set(state => ({
					humanRequests: state.humanRequests.map(item => {
						if (item.id !== id) return item;
						patched = {
							...item,
							status: "declined",
							resolvedAt: now,
							...(note !== undefined ? { responseNote: note } : {}),
						};
						return patched;
					}),
				}));
				return patched;
			}
			return hasFullItem ? updated : null;
		},

		listVaultSecrets: async () => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listVaultSecrets !== "function") return [];
				const raw = await bridge.listVaultSecrets();
				return unwrapArrayPayload<BotVaultSecretMeta>(raw, ["secrets", "items"]);
			}
			const connection = get().connection;
			if (!connection) return [];
			try {
				const raw = await apiRequest<unknown>(connection, "/api/vault/secrets");
				return unwrapArrayPayload<BotVaultSecretMeta>(raw, ["secrets", "items"]);
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return [];
				throw error;
			}
		},

		setVaultSecret: async (keyName, value, meta) => {
			const bridge = getLocalBotsBridge();
			const normalizedMeta: SetVaultSecretMeta | undefined = meta
				? {
						...(meta.description !== undefined ? { description: meta.description } : {}),
						...(meta.scope !== undefined ? { scope: meta.scope } : {}),
						...(meta.kind !== undefined ? { kind: meta.kind } : {}),
						...(meta.username !== undefined ? { username: meta.username } : {}),
						...(meta.allowedOrigins !== undefined ? { allowedOrigins: meta.allowedOrigins } : {}),
						...(meta.totpSecret !== undefined ? { totpSecret: meta.totpSecret } : {}),
					}
				: undefined;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.setVaultSecret !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				const setVaultSecretFn = bridge.setVaultSecret as (
					keyName: string,
					value: string,
					meta?: SetVaultSecretMeta,
				) => Promise<{ ok: boolean; secret?: BotVaultSecretMeta; error?: string }>;
				raw = await setVaultSecretFn(keyName, value, normalizedMeta);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, "/api/vault/secrets", {
					method: "POST",
					body: JSON.stringify({
						keyName,
						value,
						...(normalizedMeta ?? {}),
					}),
				});
			}
			if (isPlainRecord(raw) && raw.ok === false) {
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			const secret = unwrapObjectPayload<BotVaultSecretMeta>(raw, ["secret", "item"]);
			return secret && typeof secret.keyName === "string" ? secret : null;
		},

		updateVaultSecretMeta: async (keyName, meta) => {
			const bridge = getLocalBotsBridge();
			const normalizedMeta: BotVaultSecretMetaPatch = {
				...(meta.label !== undefined ? { label: meta.label } : {}),
				...(meta.description !== undefined ? { description: meta.description } : {}),
				...(meta.scope !== undefined ? { scope: meta.scope } : {}),
				...(meta.kind !== undefined ? { kind: meta.kind } : {}),
				...(meta.username !== undefined ? { username: meta.username } : {}),
				...(meta.allowedOrigins !== undefined ? { allowedOrigins: meta.allowedOrigins } : {}),
				...(meta.totpSecret !== undefined ? { totpSecret: meta.totpSecret } : {}),
			};
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.updateVaultSecretMeta !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.updateVaultSecretMeta(keyName, normalizedMeta);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/vault/${encodeURIComponent(keyName)}`, {
					method: "PATCH",
					body: JSON.stringify(normalizedMeta),
				});
			}
			if (isPlainRecord(raw) && raw.ok === false) {
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			const secret = unwrapObjectPayload<BotVaultSecretMeta>(raw, ["secret", "entry", "item"]);
			return secret && typeof secret.keyName === "string" ? secret : null;
		},

		deleteVaultSecret: async keyName => {
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.deleteVaultSecret !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.deleteVaultSecret(keyName);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/vault/secrets/${encodeURIComponent(keyName)}`, {
					method: "DELETE",
				});
			}
			if (isPlainRecord(raw) && raw.ok === false) {
				const errText =
					typeof raw.error === "string" && raw.error.trim() ? raw.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			if (isPlainRecord(raw)) {
				return Boolean(raw.deleted ?? raw.ok ?? true);
			}
			return Boolean(raw);
		},

		getExternalVaultProviders: async () => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.getExternalVaultProviders !== "function") return [];
				const raw = await bridge.getExternalVaultProviders();
				return unwrapArrayPayload<BotExternalVaultProviderStatus>(raw, ["providers", "items"]);
			}
			const connection = get().connection;
			if (!connection) return [];
			try {
				const raw = await apiRequest<unknown>(connection, "/api/vault/providers");
				return unwrapArrayPayload<BotExternalVaultProviderStatus>(raw, ["providers", "items"]);
			} catch (error) {
				const status = (error as BotApiError | undefined)?.status;
				if (status === 404 || status === 501) return [];
				throw error;
			}
		},

		setExternalVaultProvider: async (id, config) => {
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.setExternalVaultProvider !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.setExternalVaultProvider(id, config);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/vault/providers/${encodeURIComponent(id)}`, {
					method: "PUT",
					body: JSON.stringify(config),
				});
			}
			const status = unwrapObjectPayload<BotExternalVaultProviderStatus>(raw, ["provider", "status"]);
			if (!status || typeof status.id !== "string") {
				throw new Error(translate("bots.error.generic"));
			}
			return status;
		},

		runHostDoctor: async () => {
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.runDoctor !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.runDoctor();
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, "/api/doctor", { timeoutMs: 30_000 });
			}
			const report = unwrapObjectPayload<BotDoctorReport>(raw, ["report"]);
			if (!report || !Array.isArray(report.checks)) {
				throw new Error(translate("bots.error.generic"));
			}
			return report;
		},

		runHostDoctorHeal: async action => {
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.runDoctorHeal !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.runDoctorHeal(action);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, "/api/doctor/heal", {
					method: "POST",
					body: JSON.stringify({ action }),
					timeoutMs: 60_000,
				});
			}
			const result = unwrapObjectPayload<BotDoctorHealResult>(raw, ["result"]);
			if (!result || typeof result.ok !== "boolean") {
				throw new Error(translate("bots.error.generic"));
			}
			return result;
		},

		listHostTokens: async () => {
			if (!isRemoteTransport(get())) {
				return { tokens: [], currentTokenId: null };
			}
			const connection = get().connection;
			if (!connection) return { tokens: [], currentTokenId: null };
			try {
				const raw = await apiRequest<{ tokens?: unknown; currentTokenId?: unknown }>(connection, "/api/tokens");
				const tokens = Array.isArray(raw.tokens)
					? (raw.tokens as BotHostApiTokenInfo[]).filter(t => isPlainRecord(t) && typeof t.id === "string")
					: [];
				const currentTokenId = typeof raw.currentTokenId === "string" ? raw.currentTokenId : null;
				currentTokenIdByBaseUrl.set(normalizeBaseUrl(connection.baseUrl), currentTokenId);
				return { tokens, currentTokenId };
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) {
					return { tokens: [], currentTokenId: null };
				}
				throw error;
			}
		},

		rotateHostToken: async (tokenId, options) => {
			const gen = modeSwitchGeneration;
			const stateNow = get();
			const connection = stateNow.connection;
			if (!isRemoteTransport(stateNow) || !connection) {
				throw new Error(translate("bots.error.notConnected"));
			}
			const normUrl = normalizeBaseUrl(connection.baseUrl);
			const isCurrent =
				options?.isCurrentToken === true ||
				(options?.isCurrentToken !== false && currentTokenIdByBaseUrl.get(normUrl) === tokenId);
			const raw = await apiRequest<unknown>(connection, `/api/tokens/${encodeURIComponent(tokenId)}/rotate`, {
				method: "POST",
				body: JSON.stringify({}),
			});
			const rec = isPlainRecord(raw) ? raw : {};
			if (typeof rec.id !== "string" || typeof rec.token !== "string" || !rec.token.trim()) {
				return null;
			}
			const rotated: BotHostRotatedTokenResult = {
				id: rec.id,
				name: typeof rec.name === "string" ? rec.name : "",
				token: rec.token.trim(),
				createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
			};
			if (isCurrent && gen === modeSwitchGeneration && get().connection === connection) {
				const nextConn: BotHostConnection = { baseUrl: connection.baseUrl, token: rotated.token };
				const curState = get();
				const matchedSaved =
					curState.hostMode === "remote"
						? findMatchingSavedRemoteHost(curState.savedRemoteHosts, connection.baseUrl)
						: undefined;
				const activeKey = resolveActiveHostKey(curState);
				if (activeKey !== "local" && activeKey !== "remote:unconfigured") {
					backgroundHostTokens.set(activeKey, rotated.token);
				}
				set({ connection: nextConn });
				await writeSecureConnection({
					...nextConn,
					saveToSavedHosts: curState.hostMode !== "local-docker",
					...(matchedSaved ? { replaceSavedHostId: matchedSaved.id, name: matchedSaved.name } : {}),
				}).catch(() => undefined);
				void get()
					.reconnectNow()
					.catch(() => undefined);
			}
			return rotated;
		},

		revokeHostToken: async (tokenId, options) => {
			const gen = modeSwitchGeneration;
			const stateNow = get();
			const connection = stateNow.connection;
			if (!isRemoteTransport(stateNow) || !connection) {
				throw new Error(translate("bots.error.notConnected"));
			}
			const normUrl = normalizeBaseUrl(connection.baseUrl);
			const isCurrent =
				options?.isCurrentToken === true ||
				(options?.isCurrentToken !== false && currentTokenIdByBaseUrl.get(normUrl) === tokenId);
			const raw = await apiRequest<unknown>(connection, `/api/tokens/${encodeURIComponent(tokenId)}`, {
				method: "DELETE",
			});
			const ok = raw === true || (isPlainRecord(raw) && raw.ok !== false);
			if (ok && isCurrent && gen === modeSwitchGeneration && get().connection === connection) {
				get().disconnect();
			}
			return ok;
		},

		getHostPairingCode: async () => {
			const gen = modeSwitchGeneration;
			const stateNow = get();
			const connection = stateNow.connection;
			if (!isRemoteTransport(stateNow) || !connection) return null;
			try {
				const raw = await apiRequest<{ pairingCode?: unknown; expiresAt?: unknown }>(connection, "/api/pairing");
				if (typeof raw.pairingCode !== "string" || !raw.pairingCode.trim()) return null;
				const result: BotHostPairingCodeResult = {
					pairingCode: raw.pairingCode.trim(),
					expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : Date.now() + 10 * 60_000,
				};
				if (gen === modeSwitchGeneration && get().connection === connection) {
					set({ activePairingCode: result.pairingCode });
				}
				return result;
			} catch (error) {
				if ((error as BotApiError | undefined)?.status === 404) return null;
				throw error;
			}
		},

		regenerateHostPairingCode: async () => {
			const gen = modeSwitchGeneration;
			const stateNow = get();
			const connection = stateNow.connection;
			if (!isRemoteTransport(stateNow) || !connection) {
				throw new Error(translate("bots.error.notConnected"));
			}
			const raw = await apiRequest<{ pairingCode?: unknown; expiresAt?: unknown }>(
				connection,
				"/api/pairing/codes",
				{
					method: "POST",
					body: JSON.stringify({}),
				},
			);
			if (typeof raw.pairingCode !== "string" || !raw.pairingCode.trim()) return null;
			const result: BotHostPairingCodeResult = {
				pairingCode: raw.pairingCode.trim(),
				expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : Date.now() + 10 * 60_000,
			};
			if (gen === modeSwitchGeneration && get().connection === connection) {
				set({ activePairingCode: result.pairingCode });
			}
			return result;
		},

		manageSelfExtension: async (slug, action, options) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.manageSelfExtension !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = await bridge.manageSelfExtension(slug, action, options);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<unknown>(connection, `/api/extensions/${encodeURIComponent(slug)}/action`, {
					method: "POST",
					body: JSON.stringify({
						action,
						...(options?.kind ? { kind: options.kind } : {}),
					}),
				});
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const result: BotManageExtensionResult = {
				ok: rec.ok === true,
				...(typeof rec.message === "string" ? { message: rec.message } : {}),
				...(typeof rec.error === "string" ? { error: rec.error } : {}),
			};
			if (
				result.ok &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				void get()
					.loadAutonomySnapshot({ silent: true, forceRefresh: true })
					.catch(() => undefined);
			}
			return result;
		},

		manageBotLabService: async (name, action, options) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.manageBotLabService !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = await bridge.manageBotLabService(name, action, options);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<unknown>(connection, `/api/lab/services/${encodeURIComponent(name)}/action`, {
					method: "POST",
					body: JSON.stringify({
						action,
						...(options?.botId ? { botId: options.botId } : {}),
						...(typeof options?.lines === "number" ? { lines: options.lines } : {}),
					}),
				});
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const result: BotManageLabServiceResult = {
				ok: rec.ok === true,
				...(typeof rec.logs === "string" ? { logs: rec.logs } : {}),
				...(typeof rec.message === "string" ? { message: rec.message } : {}),
				...(typeof rec.error === "string" ? { error: rec.error } : {}),
			};
			if (
				result.ok &&
				action !== "logs" &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				void get()
					.loadAutonomySnapshot({ silent: true, forceRefresh: true })
					.catch(() => undefined);
			}
			return result;
		},

		loadBrainFiles: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let files: BotBrainFileEntry[];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listBrainFiles === "function") {
					const raw = await bridge.listBrainFiles();
					files = unwrapArrayPayload<BotBrainFileEntry>(raw, ["files", "items"]);
				} else {
					files = [];
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					files = [];
				} else {
					try {
						const raw = await apiRequest<unknown>(connection, "/api/brain/files");
						files = unwrapArrayPayload<BotBrainFileEntry>(raw, ["files", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							files = [];
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration) {
				set({ brainFiles: files });
			}
			return files;
		},

		readBrainFile: async relPath => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.readBrainFile !== "function") return "";
				const raw = await bridge.readBrainFile(relPath);
				return unwrapStringPayload(raw, ["content", "text"]);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const raw = await apiRequest<unknown>(connection, `/api/brain/file?path=${encodeURIComponent(relPath)}`);
			return unwrapStringPayload(raw, ["content", "text"]);
		},

		writeBrainFile: async (relPath, content, options) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let result: BrainFileWriteResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.writeBrainFile !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				result = await bridge.writeBrainFile(relPath, content, options);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				result = await apiRequest<BrainFileWriteResult>(connection, "/api/brain/file", {
					method: "PUT",
					body: JSON.stringify({ path: relPath, content, ...(options ?? {}) }),
				});
			}
			if (isPlainRecord(result) && result.ok === false) {
				const errText =
					typeof result.error === "string" && result.error.trim() ? result.error : translate("bots.error.generic");
				throw new Error(errText);
			}
			const normalizedResult: BrainFileWriteResult = {
				...result,
				commitSha: result.commitSha ?? result.sha ?? null,
			};
			if (gen === modeSwitchGeneration) {
				const now = Date.now();
				const nextSize = typeof normalizedResult.bytes === "number" ? normalizedResult.bytes : content.length;
				set(state => {
					const exists = state.brainFiles.some(f => f.path === relPath);
					const nextFiles = exists
						? state.brainFiles.map(f => (f.path === relPath ? { ...f, size: nextSize, updatedAt: now } : f))
						: [...state.brainFiles, { path: relPath, size: nextSize, updatedAt: now }];
					return { brainFiles: nextFiles };
				});
			}
			return normalizedResult;
		},

		loadBrainCommits: async limit => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let commits: BotBrainCommit[];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.listBrainCommits === "function") {
					const raw = await bridge.listBrainCommits(limit);
					commits = unwrapArrayPayload<BotBrainCommit>(raw, ["commits", "items"]);
				} else {
					commits = [];
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					commits = [];
				} else {
					const qs =
						typeof limit === "number" && Number.isFinite(limit)
							? `?limit=${encodeURIComponent(String(limit))}`
							: "";
					try {
						const raw = await apiRequest<unknown>(connection, `/api/brain/commits${qs}`);
						commits = unwrapArrayPayload<BotBrainCommit>(raw, ["commits", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							commits = [];
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration) {
				set({ brainCommits: commits });
			}
			return commits;
		},

		diffBrainCommit: async sha => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.diffBrainCommit !== "function") return "";
				const raw = await bridge.diffBrainCommit(sha);
				return unwrapStringPayload(raw, ["diff", "patch", "content"]);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const raw = await apiRequest<unknown>(connection, `/api/brain/diff/${encodeURIComponent(sha)}`);
			return unwrapStringPayload(raw, ["diff", "patch", "content"]);
		},

		revertBrainCommit: async sha => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let result: BrainRevertResult;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.revertBrainCommit !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				result = await bridge.revertBrainCommit(sha);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				result = await apiRequest<BrainRevertResult>(connection, `/api/brain/revert/${encodeURIComponent(sha)}`, {
					method: "POST",
				});
			}
			if (gen === modeSwitchGeneration && result.commit) {
				const commit = result.commit;
				set(state => ({ brainCommits: prependBrainCommit(state.brainCommits, commit) }));
			}
			return result;
		},

		loadExecutiveSettings: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let settings: BotExecutiveSettings | null;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.getExecutiveSettings === "function") {
					const raw = await bridge.getExecutiveSettings();
					settings = unwrapObjectPayload<BotExecutiveSettings>(raw, ["settings", "executiveSettings"]);
				} else {
					settings = null;
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					settings = null;
				} else {
					try {
						const raw = await apiRequest<unknown>(connection, "/api/executive-settings");
						settings = unwrapObjectPayload<BotExecutiveSettings>(raw, ["settings", "executiveSettings"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							settings = null;
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration) {
				set({ executiveSettings: settings });
			}
			return settings;
		},

		updateExecutiveSettings: async patch => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			const remote = isRemoteTransport(get());
			let raw: unknown;
			if (!remote && bridge) {
				if (typeof bridge.updateExecutiveSettings !== "function") {
					throw new Error(translate("bots.error.generic"));
				}
				raw = await bridge.updateExecutiveSettings(patch);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, "/api/executive-settings", {
					method: "PUT",
					body: JSON.stringify(patch),
				});
				if (patch.activitySources && typeof bridge?.updateExecutiveSettings === "function") {
					void bridge.updateExecutiveSettings({ activitySources: patch.activitySources }).catch(() => undefined);
				}
			}
			const updated = unwrapObjectPayload<BotExecutiveSettings>(raw, ["settings", "executiveSettings"]);
			if (!updated) throw new Error(translate("bots.error.generic"));
			if (gen === modeSwitchGeneration) {
				set({ executiveSettings: updated });
			}
			return updated;
		},

		loadActivityHealth: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let health: BotActivityHealthItem[];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.getActivityHealth === "function") {
					const raw = await bridge.getActivityHealth();
					health = unwrapArrayPayload<BotActivityHealthItem>(raw, ["health", "sources", "items"]);
				} else {
					health = [];
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					health = [];
				} else {
					try {
						const raw = await apiRequest<unknown>(connection, "/api/activity/health");
						health = unwrapArrayPayload<BotActivityHealthItem>(raw, ["health", "sources", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							health = [];
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration) {
				set({ activityHealth: health });
			}
			return health;
		},

		loadAutonomySnapshot: async options => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++autonomySnapshotReqSeq;
			const bridge = getLocalBotsBridge();
			const isSilent = options?.silent === true;
			const forceRefresh = options?.forceRefresh === true;
			const requestedBotId = options?.botId?.trim() || undefined;
			if (!isSilent) {
				set({ autonomySnapshotLoading: true, autonomySnapshotError: null });
			}
			const synthesizePartial = async (refreshLegacySources: boolean): Promise<BotAutonomySnapshot> => {
				const [health, nodes, loops] = refreshLegacySources
					? await Promise.all([
							get()
								.loadActivityHealth()
								.catch(() => get().activityHealth),
							get()
								.loadCompanionNodes()
								.catch(() => get().companionNodes),
							get()
								.loadOpenLoops({ limit: 100 })
								.catch(() => get().openLoops),
						])
					: [get().activityHealth, get().companionNodes, get().openLoops];
				const state = get();
				const synthesized = buildAutonomySnapshot({
					hostMode: state.hostMode,
					hostBackend: state.hostBackend ?? (state.hostMode === "local" ? "local" : null),
					partial: true,
					botId: requestedBotId ?? null,
					executiveSettings: state.executiveSettings,
					bots: state.bots,
					routines: state.routines,
					runs: state.runs,
					toolSteps: Object.values(state.toolSteps).flat(),
					trackRunStepsByRunId: state.toolSteps,
					audit: state.audit,
					brainCommits: state.brainCommits,
					activityHealth: health,
					companionNodes: nodes,
					companionLocalStatus: state.companionLocalStatus,
					openLoops: loops,
					deferredApprovals: state.deferredApprovals,
					humanRequests: state.humanRequests,
				});
				const activeWaits = state.agentWaits.filter(
					w => isActiveAgentWait(w) && (!requestedBotId || w.botId === requestedBotId),
				);
				return {
					...synthesized,
					activeWaits: synthesized.activeWaits ?? activeWaits,
				};
			};
			try {
				let snapshot: BotAutonomySnapshot | null = null;
				if (!isRemoteTransport(get()) && bridge) {
					if (typeof bridge.getAutonomySnapshot === "function") {
						const raw = await bridge.getAutonomySnapshot(
							requestedBotId || forceRefresh
								? {
										...(requestedBotId ? { botId: requestedBotId } : {}),
										...(forceRefresh ? { forceRefresh: true } : {}),
									}
								: undefined,
						);
						snapshot = unwrapObjectPayload<BotAutonomySnapshot>(raw, ["snapshot"]);
					} else {
						snapshot = await synthesizePartial(!isSilent || forceRefresh);
					}
				} else {
					const connection = get().connection;
					if (!connection) {
						snapshot = null;
					} else {
						const stateNow = get();
						const knownLegacyHost =
							!forceRefresh &&
							(autonomySnapshot404ForUrl === connection.baseUrl ||
								(stateNow.hostBootstrapLoaded && !stateNow.hostCapabilities.includes("autonomy-monitor")));

						if (knownLegacyHost) {
							snapshot = await synthesizePartial(!isSilent);
						} else {
							const params = new URLSearchParams();
							if (requestedBotId) params.set("botId", requestedBotId);
							if (forceRefresh) params.set("force", "1");
							const query = params.size > 0 ? `?${params.toString()}` : "";
							try {
								const raw = await apiRequest<unknown>(connection, `/api/autonomy/snapshot${query}`);
								snapshot = unwrapObjectPayload<BotAutonomySnapshot>(raw, ["snapshot"]);
								if (autonomySnapshot404ForUrl === connection.baseUrl) {
									autonomySnapshot404ForUrl = null;
								}
							} catch (error) {
								if ((error as BotApiError | undefined)?.status === 404) {
									autonomySnapshot404ForUrl = connection.baseUrl;
									snapshot = await synthesizePartial(true);
								} else {
									throw error;
								}
							}
						}
						if (snapshot) {
							const liveState = get();
							snapshot = {
								...snapshot,
								hostMode: liveState.hostMode,
								hostBackend: snapshot.hostBackend ?? liveState.hostBackend ?? null,
							};
							if (!snapshot.companionLocalStatus) {
								const localStatusReader = bridge?.getCompanionStatus ?? bridge?.getCompanionBridgeStatus;
								if (typeof localStatusReader === "function") {
									const localStatus = await Promise.resolve(localStatusReader())
										.then(raw => unwrapCompanionLocalStatus(raw))
										.catch(() => null);
									if (localStatus) {
										snapshot = { ...snapshot, companionLocalStatus: localStatus };
									}
								}
							}
						}
					}
				}
				if (gen === modeSwitchGeneration && reqSeq === autonomySnapshotReqSeq) {
					set({
						autonomySnapshot: snapshot,
						autonomySnapshotLoading: false,
						autonomySnapshotError: null,
					});
				}
				return snapshot;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration && reqSeq === autonomySnapshotReqSeq) {
					set({
						autonomySnapshotLoading: false,
						autonomySnapshotError: msg,
					});
				}
				return null;
			}
		},

		listAgentWaits: async (botId, includeClosed) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let waits: BotAgentWait[];
			if (!isRemoteTransport(get()) && bridge) {
				const raw = await bridge.listWaits?.(botId, includeClosed);
				waits = unwrapArrayPayload<BotAgentWait>(raw, ["waits", "agentWaits"]);
				if (gen === modeSwitchGeneration && !botId && !includeClosed) {
					set(state => ({
						agentWaits: waits,
						autonomySnapshot:
							state.autonomySnapshot && !state.autonomySnapshot.botId
								? { ...state.autonomySnapshot, activeWaits: waits.filter(isActiveAgentWait) }
								: state.autonomySnapshot,
					}));
				}
				return waits;
			}
			const stateNow = get();
			const connection = stateNow.connection;
			if (!connection) return [];
			if (!stateNow.hostCapabilities.includes("agent-waits")) return [];
			const params = new URLSearchParams();
			if (botId) params.set("botId", botId);
			if (includeClosed) params.set("includeClosed", "true");
			const query = params.size > 0 ? `?${params.toString()}` : "";
			const raw = await apiRequest<BotAgentWait[] | { waits?: BotAgentWait[]; agentWaits?: BotAgentWait[] }>(
				connection,
				`/api/waits${query}`,
			);
			waits = unwrapArrayPayload<BotAgentWait>(raw, ["waits", "agentWaits"]);
			if (gen === modeSwitchGeneration && get().connection === connection && !botId && !includeClosed) {
				set(state => ({
					agentWaits: waits,
					autonomySnapshot:
						state.autonomySnapshot && !state.autonomySnapshot.botId
							? { ...state.autonomySnapshot, activeWaits: waits.filter(isActiveAgentWait) }
							: state.autonomySnapshot,
				}));
			}
			return waits;
		},

		closeAgentWait: async (waitId, note) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				const closeWaitFn = bridge.closeWait as
					| ((waitId: string, note?: string) => Promise<BotAgentWait | null>)
					| undefined;
				const raw = note !== undefined ? await closeWaitFn?.(waitId, note) : await closeWaitFn?.(waitId);
				const wait = unwrapObjectPayload<BotAgentWait>(raw, ["wait"]);
				if (!wait?.id) return null;
				if (gen !== modeSwitchGeneration) return wait;
				set(state => ({
					agentWaits: upsertById(state.agentWaits, wait),
					autonomySnapshot: syncWaitIntoAutonomySnapshot(state.autonomySnapshot, wait),
				}));
				return wait;
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			const raw = await apiRequest<BotAgentWait | { wait?: BotAgentWait | null }>(
				connection,
				`/api/waits/${encodeURIComponent(waitId)}/close`,
				{
					method: "POST",
					body: JSON.stringify(note !== undefined ? { note } : {}),
				},
			);
			const wait = unwrapObjectPayload<BotAgentWait>(raw, ["wait"]);
			if (!wait?.id) return null;
			if (gen !== modeSwitchGeneration || get().connection !== connection) return wait;
			set(state => ({
				agentWaits: upsertById(state.agentWaits, wait),
				autonomySnapshot: syncWaitIntoAutonomySnapshot(state.autonomySnapshot, wait),
			}));
			return wait;
		},

		wakeAgentWait: async (waitId, note) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.wakeAgentWait !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = note !== undefined ? await bridge.wakeAgentWait(waitId, note) : await bridge.wakeAgentWait(waitId);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<unknown>(connection, `/api/waits/${encodeURIComponent(waitId)}/wake`, {
					method: "POST",
					body: JSON.stringify(note !== undefined ? { note } : {}),
				});
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const wait = unwrapObjectPayload<BotAgentWait>(rec, ["wait"]);
			const validWait = wait && typeof wait.id === "string" ? wait : null;
			const result: BotWakeAgentWaitResult = {
				ok: rec.ok === true,
				...(validWait !== null || "wait" in rec ? { wait: validWait } : {}),
				...(typeof rec.runId === "string" || rec.runId === null ? { runId: rec.runId } : {}),
				...(typeof rec.error === "string" ? { error: rec.error } : {}),
			};
			if (
				validWait &&
				gen === modeSwitchGeneration &&
				(expectedConnection === null || get().connection === expectedConnection)
			) {
				set(state => ({
					agentWaits: upsertById(state.agentWaits, validWait),
					autonomySnapshot: syncWaitIntoAutonomySnapshot(state.autonomySnapshot, validWait),
				}));
			}
			return result;
		},

		extendAgentWait: async (waitId, hours) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let expectedConnection: BotHostConnection | null = null;
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.extendAgentWait !== "function") return null;
				raw = await bridge.extendAgentWait(waitId, hours);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				expectedConnection = connection;
				raw = await apiRequest<BotAgentWait | { wait?: BotAgentWait | null }>(
					connection,
					`/api/waits/${encodeURIComponent(waitId)}/extend`,
					{
						method: "POST",
						body: JSON.stringify({ hours }),
					},
				);
			}
			const wait = unwrapObjectPayload<BotAgentWait>(raw, ["wait"]);
			if (!wait?.id) return null;
			if (gen !== modeSwitchGeneration || (expectedConnection !== null && get().connection !== expectedConnection)) {
				return wait;
			}
			set(state => ({
				agentWaits: upsertById(state.agentWaits, wait),
				autonomySnapshot: syncWaitIntoAutonomySnapshot(state.autonomySnapshot, wait),
			}));
			return wait;
		},

		loadCompanionNodes: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			const localStatusPromise: Promise<CompanionLocalStatus | null | undefined> =
				typeof bridge?.getCompanionStatus === "function"
					? Promise.resolve(bridge.getCompanionStatus())
							.then(raw => unwrapCompanionLocalStatus(raw))
							.catch(() => undefined)
					: Promise.resolve(undefined);

			const nodesPromise: Promise<CompanionNodeInfo[]> = (async () => {
				if (isRemoteTransport(get())) {
					const connection = get().connection;
					if (!connection) return [];
					try {
						const raw = await apiRequest<unknown>(connection, "/api/companion/nodes");
						return unwrapArrayPayload<CompanionNodeInfo>(raw, ["nodes", "companionNodes", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) return [];
						throw error;
					}
				}
				if (typeof bridge?.listCompanionNodes === "function") {
					const raw = await bridge.listCompanionNodes();
					return unwrapArrayPayload<CompanionNodeInfo>(raw, ["nodes", "companionNodes", "items"]);
				}
				return [];
			})();

			const [nodes, localStatus] = await Promise.all([nodesPromise, localStatusPromise]);
			if (gen === modeSwitchGeneration) {
				set({
					companionNodes: nodes,
					...(localStatus !== undefined ? { companionLocalStatus: localStatus } : {}),
				});
			}
			return nodes;
		},

		refreshCompanionLocalStatus: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			const statusReader = bridge?.getCompanionStatus ?? bridge?.getCompanionBridgeStatus;
			if (typeof statusReader !== "function") return get().companionLocalStatus;
			ensureLocalSubscription();
			try {
				const status = unwrapCompanionLocalStatus(await statusReader());
				if (gen === modeSwitchGeneration && status) {
					set({ companionLocalStatus: status });
				}
				return status;
			} catch {
				return get().companionLocalStatus;
			}
		},

		connectCompanionBridge: async config => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			if (typeof bridge?.connectCompanionBridge !== "function") return null;
			ensureLocalSubscription();
			const raw = await bridge.connectCompanionBridge(config);
			let status = unwrapCompanionLocalStatus(raw);
			const statusReader = bridge.getCompanionStatus ?? bridge.getCompanionBridgeStatus;
			if (!status && typeof statusReader === "function") {
				try {
					status = unwrapCompanionLocalStatus(await statusReader());
				} catch {
					status = null;
				}
			}
			if (gen === modeSwitchGeneration) {
				if (status) {
					set({ companionLocalStatus: status });
				} else if ((config?.disconnect === true || config?.enabled === false) && !config?.targetRemoteUrl) {
					set(state => ({
						companionLocalStatus: state.companionLocalStatus
							? {
									...state.companionLocalStatus,
									connected: false,
									remoteUrl: null,
									error: null,
									peers: undefined,
								}
							: null,
					}));
				}
			}
			return status;
		},

		disconnectCompanionBridge: async targetRemoteUrl => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let status: CompanionLocalStatus | null = null;
			if (!targetRemoteUrl && typeof bridge?.disconnectCompanionBridge === "function") {
				const raw = await bridge.disconnectCompanionBridge();
				status = unwrapCompanionLocalStatus(raw);
				const statusReader = bridge.getCompanionStatus ?? bridge.getCompanionBridgeStatus;
				if (!status && typeof statusReader === "function") {
					try {
						status = unwrapCompanionLocalStatus(await statusReader());
					} catch {
						status = null;
					}
				}
			} else {
				status = await get().connectCompanionBridge({
					disconnect: true,
					enabled: false,
					remoteUrl: null,
					token: null,
					...(targetRemoteUrl ? { targetRemoteUrl } : {}),
				});
			}
			if (gen !== modeSwitchGeneration) return;
			if (status) {
				set({ companionLocalStatus: status });
			} else if (!targetRemoteUrl) {
				set(state => ({
					companionLocalStatus: state.companionLocalStatus
						? {
								...state.companionLocalStatus,
								connected: false,
								remoteUrl: null,
								error: null,
								peers: undefined,
							}
						: null,
				}));
			}
		},

		linkCompanionToSavedHost: async savedHostId => {
			const gen = modeSwitchGeneration;
			const hostStore = typeof window !== "undefined" ? window.omp?.botHost : undefined;
			if (typeof hostStore?.linkCompanion !== "function") {
				return { ok: false, error: translate("bots.error.savedHostsDesktopOnly") };
			}
			ensureLocalSubscription();
			const raw = await hostStore.linkCompanion(savedHostId);
			const unwrappedStatus = unwrapCompanionLocalStatus(raw?.status);
			if (gen === modeSwitchGeneration) {
				if (unwrappedStatus) {
					set({ companionLocalStatus: unwrappedStatus });
				}
				await get()
					.loadCompanionNodes()
					.catch(() => []);
			}
			const latestStatus =
				gen === modeSwitchGeneration ? (get().companionLocalStatus ?? unwrappedStatus) : unwrappedStatus;
			return {
				ok: Boolean(raw?.ok),
				...(typeof raw?.remoteUrl === "string" ? { remoteUrl: raw.remoteUrl } : {}),
				...(latestStatus ? { status: latestStatus } : {}),
				...(typeof raw?.error === "string" && raw.error ? { error: raw.error } : {}),
			};
		},

		syncCompanionNow: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.syncCompanionNow !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = await bridge.syncCompanionNow();
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, "/api/companion/sync", {
					method: "POST",
				});
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const ok = rec.ok === true;
			const syncedAt =
				typeof rec.syncedAt === "string" && rec.syncedAt ? rec.syncedAt : ok ? new Date().toISOString() : null;
			const memoriesSynced =
				typeof rec.memoriesSynced === "number"
					? rec.memoriesSynced
					: typeof rec.memoriesPulled === "number" || typeof rec.memoriesPushed === "number"
						? Number(rec.memoriesPulled ?? 0) + Number(rec.memoriesPushed ?? 0)
						: typeof rec.applied === "number"
							? rec.applied
							: undefined;
			const openLoopsSynced =
				typeof rec.openLoopsSynced === "number"
					? rec.openLoopsSynced
					: typeof rec.openLoopsPulled === "number" || typeof rec.openLoopsPushed === "number"
						? Number(rec.openLoopsPulled ?? 0) + Number(rec.openLoopsPushed ?? 0)
						: undefined;
			const joinedErrors =
				Array.isArray(rec.errors) && rec.errors.length > 0
					? rec.errors
							.map(entry =>
								isPlainRecord(entry)
									? `${String(entry.nodeId ?? "node")}: ${String(entry.error ?? "")}`.trim()
									: String(entry),
							)
							.filter(Boolean)
							.join("; ")
					: undefined;
			const error =
				(typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : undefined) || joinedErrors;
			const message = typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : undefined;
			const result: CompanionSyncResult = {
				ok,
				syncedAt,
				...(memoriesSynced !== undefined ? { memoriesSynced } : {}),
				...(openLoopsSynced !== undefined ? { openLoopsSynced } : {}),
				...(message !== undefined ? { message } : {}),
				...(error !== undefined ? { error } : {}),
			};
			if (gen === modeSwitchGeneration && result.ok && typeof result.syncedAt === "string") {
				const nextSyncAt = result.syncedAt;
				set(state =>
					state.companionLocalStatus
						? { companionLocalStatus: { ...state.companionLocalStatus, lastSyncAt: nextSyncAt } }
						: {},
				);
			}
			return result;
		},

		loadChannelStatuses: async () => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			let statuses: BotChannelStatusItem[];
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.getChannelStatuses === "function") {
					const raw = await bridge.getChannelStatuses();
					statuses = unwrapArrayPayload<BotChannelStatusItem>(raw, ["channels", "statuses", "items"]);
				} else {
					statuses = [];
				}
			} else {
				const connection = get().connection;
				if (!connection) {
					statuses = [];
				} else {
					try {
						const raw = await apiRequest<unknown>(connection, "/api/channels/status");
						statuses = unwrapArrayPayload<BotChannelStatusItem>(raw, ["channels", "statuses", "items"]);
					} catch (error) {
						if ((error as BotApiError | undefined)?.status === 404) {
							statuses = [];
						} else {
							throw error;
						}
					}
				}
			}
			if (gen === modeSwitchGeneration) {
				set({ channelStatuses: statuses });
			}
			return statuses;
		},

		testMessagingChannel: async config => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.testMessagingChannel !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				return await bridge.testMessagingChannel(config);
			}
			const connection = get().connection;
			if (!connection) throw new Error(translate("bots.error.notConnected"));
			return await apiRequest<MessagingChannelTestResult>(connection, "/api/channels/test", {
				method: "POST",
				body: JSON.stringify(config),
			});
		},

		triggerBackgroundTrack: async (botId, track) => {
			const bridge = getLocalBotsBridge();
			let raw: unknown;
			if (!isRemoteTransport(get()) && bridge) {
				if (typeof bridge.triggerBackgroundTrack !== "function") {
					return { ok: false, error: translate("bots.error.generic") };
				}
				raw = await bridge.triggerBackgroundTrack(botId, track as Exclude<BotBackgroundTrack, "custom">);
			} else {
				const connection = get().connection;
				if (!connection) throw new Error(translate("bots.error.notConnected"));
				raw = await apiRequest<unknown>(connection, `/api/bots/${encodeURIComponent(botId)}/trigger-track`, {
					method: "POST",
					body: JSON.stringify({ track }),
				});
			}
			const rec = isPlainRecord(raw) ? raw : {};
			const runObj = isPlainRecord(rec.run) ? rec.run : null;
			const runId =
				typeof rec.runId === "string" && rec.runId
					? rec.runId
					: typeof runObj?.id === "string" && runObj.id
						? runObj.id
						: null;
			const ok = rec.ok === true || (rec.ok !== false && Boolean(runId));
			const message = typeof rec.message === "string" ? rec.message : undefined;
			const error = typeof rec.error === "string" ? rec.error : undefined;
			return {
				ok,
				...(runId !== null ? { runId } : {}),
				...(message !== undefined ? { message } : {}),
				...(error !== undefined ? { error } : {}),
			};
		},

		loadMcpStatus: async () => {
			const gen = modeSwitchGeneration;
			const reqSeq = ++mcpStatusReqSeq;
			const bridge = getLocalBotsBridge();
			set({ mcpLoading: true, mcpError: null });
			try {
				if (!isRemoteTransport(get())) {
					if (typeof bridge?.getMcpStatus !== "function") {
						if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq) {
							set({ mcpStatus: null, mcpLoading: false, mcpError: null });
						}
						return null;
					}
					const raw = await bridge.getMcpStatus();
					const status = unwrapMcpStatusPayload(raw);
					if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq) {
						set({ mcpStatus: status, mcpLoading: false, mcpError: null });
					}
					return status;
				}
				const connection = get().connection;
				if (!connection) {
					if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq) {
						set({ mcpStatus: null, mcpLoading: false, mcpError: null });
					}
					return null;
				}
				if (get().hostBootstrapLoaded && !get().hostCapabilities.includes("mcp-server")) {
					if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq) {
						set({ mcpStatus: null, mcpLoading: false, mcpError: null });
					}
					return null;
				}
				try {
					const raw = await apiRequest<unknown>(connection, "/api/mcp/status");
					const status = unwrapMcpStatusPayload(raw);
					if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq && get().connection === connection) {
						set({ mcpStatus: status, mcpLoading: false, mcpError: null });
					}
					return status;
				} catch (error) {
					const statusCode = (error as BotApiError | undefined)?.status;
					if (statusCode === 404 || statusCode === 501) {
						if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq && get().connection === connection) {
							set({ mcpStatus: null, mcpLoading: false, mcpError: null });
						}
						return null;
					}
					throw error;
				}
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration && reqSeq === mcpStatusReqSeq) {
					set({ mcpLoading: false, mcpError: msg });
				}
				return null;
			}
		},

		setMcpEnabled: async (enabled, port) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			set({ mcpLoading: true, mcpError: null });
			try {
				let raw: unknown;
				let expectedConnection: BotHostConnection | null = null;
				if (!isRemoteTransport(get())) {
					if (typeof bridge?.setMcpEnabled !== "function") {
						if (gen === modeSwitchGeneration) set({ mcpLoading: false });
						return null;
					}
					raw =
						port !== undefined ? await bridge.setMcpEnabled(enabled, port) : await bridge.setMcpEnabled(enabled);
				} else {
					const connection = get().connection;
					if (!connection) {
						if (gen === modeSwitchGeneration) {
							set({ mcpLoading: false, mcpError: translate("bots.error.notConnected") });
						}
						return null;
					}
					expectedConnection = connection;
					raw = await apiRequest<unknown>(connection, "/api/mcp/toggle", {
						method: "POST",
						body: JSON.stringify(port !== undefined ? { enabled, port } : { enabled }),
					});
				}
				const status = unwrapMcpStatusPayload(raw);
				if (
					gen === modeSwitchGeneration &&
					(expectedConnection === null || get().connection === expectedConnection)
				) {
					set({ mcpStatus: status, mcpLoading: false, mcpError: null });
				}
				return status;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration) {
					set({ mcpLoading: false, mcpError: msg });
				}
				return null;
			}
		},

		setLocalMcpEnabled: async (enabled, port) => get().setMcpEnabled(enabled, port),

		createMcpGrant: async input => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			set({ mcpError: null });
			try {
				let raw: unknown;
				let expectedConnection: BotHostConnection | null = null;
				if (!isRemoteTransport(get())) {
					if (typeof bridge?.createMcpGrant !== "function") return null;
					raw = await bridge.createMcpGrant(input);
				} else {
					const connection = get().connection;
					if (!connection) {
						if (gen === modeSwitchGeneration) set({ mcpError: translate("bots.error.notConnected") });
						return null;
					}
					expectedConnection = connection;
					raw = await apiRequest<unknown>(connection, "/api/mcp/grants", {
						method: "POST",
						body: JSON.stringify(input),
					});
				}
				const result = unwrapCreateMcpGrantResult(raw);
				if (!result) return null;
				if (
					gen === modeSwitchGeneration &&
					(expectedConnection === null || get().connection === expectedConnection)
				) {
					set(state => ({
						mcpError: null,
						mcpStatus: state.mcpStatus
							? {
									...state.mcpStatus,
									grants: [...state.mcpStatus.grants.filter(g => g.id !== result.grant.id), result.grant],
								}
							: {
									enabled: false,
									endpointUrl: null,
									grants: [result.grant],
								},
					}));
				}
				return result;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration) {
					set({ mcpError: msg });
				}
				return null;
			}
		},

		updateMcpGrant: async (grantId, patch) => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			set({ mcpError: null });
			try {
				let raw: unknown;
				let expectedConnection: BotHostConnection | null = null;
				if (!isRemoteTransport(get())) {
					if (typeof bridge?.updateMcpGrant !== "function") return null;
					raw = await bridge.updateMcpGrant(grantId, patch);
				} else {
					const connection = get().connection;
					if (!connection) {
						if (gen === modeSwitchGeneration) set({ mcpError: translate("bots.error.notConnected") });
						return null;
					}
					expectedConnection = connection;
					raw = await apiRequest<unknown>(connection, `/api/mcp/grants/${encodeURIComponent(grantId)}`, {
						method: "PATCH",
						body: JSON.stringify(patch),
					});
				}
				const grant = unwrapMcpGrantPayload(raw);
				if (!grant) return null;
				if (
					gen === modeSwitchGeneration &&
					(expectedConnection === null || get().connection === expectedConnection)
				) {
					set(state => ({
						mcpError: null,
						mcpStatus: state.mcpStatus
							? {
									...state.mcpStatus,
									grants: state.mcpStatus.grants.map(g => (g.id === grant.id ? grant : g)),
								}
							: state.mcpStatus,
					}));
				}
				return grant;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration) {
					set({ mcpError: msg });
				}
				return null;
			}
		},

		listMcpGrantLogs: async (grantId, limit = 50) => {
			const bridge = getLocalBotsBridge();
			if (!isRemoteTransport(get())) {
				if (typeof bridge?.listMcpGrantLogs !== "function") return [];
				const raw = await bridge.listMcpGrantLogs(grantId, limit);
				return unwrapArrayPayload<BotMcpGrantCallLog>(raw, ["logs", "items"]);
			}
			const connection = get().connection;
			if (!connection) return [];
			const qs = new URLSearchParams({ limit: String(limit) }).toString();
			const raw = await apiRequest<unknown>(connection, `/api/mcp/grants/${encodeURIComponent(grantId)}/logs?${qs}`);
			return unwrapArrayPayload<BotMcpGrantCallLog>(raw, ["logs", "items"]);
		},

		revokeMcpGrant: async grantId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			set({ mcpError: null });
			try {
				let raw: unknown;
				let expectedConnection: BotHostConnection | null = null;
				if (!isRemoteTransport(get())) {
					if (typeof bridge?.revokeMcpGrant !== "function") return null;
					raw = await bridge.revokeMcpGrant(grantId);
				} else {
					const connection = get().connection;
					if (!connection) {
						if (gen === modeSwitchGeneration) set({ mcpError: translate("bots.error.notConnected") });
						return null;
					}
					expectedConnection = connection;
					raw = await apiRequest<unknown>(connection, `/api/mcp/grants/${encodeURIComponent(grantId)}/revoke`, {
						method: "POST",
						body: JSON.stringify({}),
					});
				}
				const grant = unwrapMcpGrantPayload(raw);
				if (!grant) return null;
				if (
					gen === modeSwitchGeneration &&
					(expectedConnection === null || get().connection === expectedConnection)
				) {
					set(state => ({
						mcpError: null,
						mcpStatus: state.mcpStatus
							? {
									...state.mcpStatus,
									grants: state.mcpStatus.grants.map(g => (g.id === grant.id ? grant : g)),
								}
							: state.mcpStatus,
					}));
				}
				return grant;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration) {
					set({ mcpError: msg });
				}
				return null;
			}
		},

		deleteMcpGrant: async grantId => {
			const gen = modeSwitchGeneration;
			const bridge = getLocalBotsBridge();
			set({ mcpError: null });
			try {
				let raw: unknown;
				let expectedConnection: BotHostConnection | null = null;
				if (!isRemoteTransport(get())) {
					if (typeof bridge?.deleteMcpGrant !== "function") return false;
					raw = await bridge.deleteMcpGrant(grantId);
				} else {
					const connection = get().connection;
					if (!connection) {
						if (gen === modeSwitchGeneration) set({ mcpError: translate("bots.error.notConnected") });
						return false;
					}
					expectedConnection = connection;
					raw = await apiRequest<unknown>(connection, `/api/mcp/grants/${encodeURIComponent(grantId)}`, {
						method: "DELETE",
					});
				}
				const ok = raw === true || (isPlainRecord(raw) && raw.ok !== false);
				if (
					ok &&
					gen === modeSwitchGeneration &&
					(expectedConnection === null || get().connection === expectedConnection)
				) {
					set(state => ({
						mcpError: null,
						mcpStatus: state.mcpStatus
							? {
									...state.mcpStatus,
									grants: state.mcpStatus.grants.filter(g => g.id !== grantId),
								}
							: state.mcpStatus,
					}));
				}
				return ok;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				if (gen === modeSwitchGeneration) {
					set({ mcpError: msg });
				}
				return false;
			}
		},
	};
});

function resolveActiveBotTitle(state: Pick<BotHostState, "activeTarget" | "bots" | "groups">): string | null {
	const { activeTarget } = state;
	if (!activeTarget) return null;
	if (activeTarget.kind === "group") {
		return state.groups.find(g => g.id === activeTarget.id)?.name ?? null;
	}
	return state.bots.find(b => b.id === activeTarget.id)?.name ?? null;
}

export interface BotRunSummary {
	running: number;
	queued: number;
	hasActive: boolean;
	waitingOnResource: BotResourceLockWaitInfo | null;
}

const EMPTY_BOT_RUN_SUMMARY: BotRunSummary = Object.freeze({
	running: 0,
	queued: 0,
	hasActive: false,
	waitingOnResource: null,
});

interface MemoizedRunsIndex {
	runningByBot: Map<string, BotRun[]>;
	summaryByBot: Map<string, BotRunSummary>;
	activeCount: number;
}

const runsIndexCache = new WeakMap<BotRun[], MemoizedRunsIndex>();

function getRunsIndex(runs: BotRun[]): MemoizedRunsIndex {
	const cached = runsIndexCache.get(runs);
	if (cached) return cached;
	const runningByBot = new Map<string, BotRun[]>();
	const counts = new Map<
		string,
		{ running: number; queued: number; waitingOnResource: BotResourceLockWaitInfo | null }
	>();
	let activeCount = 0;
	for (const run of runs) {
		if (run.state !== "running" && run.state !== "queued") continue;
		activeCount += 1;
		let entry = counts.get(run.botId);
		if (!entry) {
			entry = { running: 0, queued: 0, waitingOnResource: null };
			counts.set(run.botId, entry);
		}
		if (run.state === "running") {
			entry.running += 1;
			let list = runningByBot.get(run.botId);
			if (!list) {
				list = [];
				runningByBot.set(run.botId, list);
			}
			list.push(run);
		} else {
			entry.queued += 1;
		}
		if (!entry.waitingOnResource && run.waitingOnResource) {
			entry.waitingOnResource = run.waitingOnResource;
		}
	}
	const summaryByBot = new Map<string, BotRunSummary>();
	for (const [botId, c] of counts) {
		summaryByBot.set(
			botId,
			Object.freeze({
				running: c.running,
				queued: c.queued,
				hasActive: c.running > 0 || c.queued > 0,
				waitingOnResource: c.waitingOnResource,
			}),
		);
	}
	const built: MemoizedRunsIndex = { runningByBot, summaryByBot, activeCount };
	runsIndexCache.set(runs, built);
	return built;
}

/**
 * WeakMap-memoized by `runs` array reference so Zustand selectors stay O(1) and
 * allocate zero objects during high-frequency streaming delta `set()` calls (W2-09).
 */
export function selectRunningRunsByBot(runs: BotRun[]): Map<string, BotRun[]> {
	return getRunsIndex(runs).runningByBot;
}

/** WeakMap-memoized per-bot run status summary (stable object identity across streaming deltas; W2-09). */
export function selectBotRunSummary(runs: BotRun[], botId: string): BotRunSummary {
	return getRunsIndex(runs).summaryByBot.get(botId) ?? EMPTY_BOT_RUN_SUMMARY;
}

/** WeakMap-memoized count of active (`running` + `queued`) runs across all bots (W2-09). */
export function selectActiveRunCount(runs: BotRun[]): number {
	return getRunsIndex(runs).activeCount;
}

const pendingApprovalsCountCache = new WeakMap<BotApproval[], number>();
const pendingDeferredCountCache = new WeakMap<BotDeferredApproval[], number>();

/** WeakMap-memoized count of pending interactive + deferred approvals (W2-09). */
export function selectPendingApprovalsCount(
	approvals: BotApproval[],
	deferredApprovals: BotDeferredApproval[],
): number {
	let live = pendingApprovalsCountCache.get(approvals);
	if (live === undefined) {
		live = 0;
		for (const item of approvals) {
			if (item.state === "pending") live += 1;
		}
		pendingApprovalsCountCache.set(approvals, live);
	}
	let deferred = pendingDeferredCountCache.get(deferredApprovals);
	if (deferred === undefined) {
		deferred = 0;
		for (const item of deferredApprovals) {
			if (item.status === "pending") deferred += 1;
		}
		pendingDeferredCountCache.set(deferredApprovals, deferred);
	}
	return live + deferred;
}

const unreadBriefingsCache = new WeakMap<BotBriefing[], { total: number; byBot: Map<string, number> }>();

/** WeakMap-memoized count of unread actionable briefings (excluding `silent_log`; W2-09). */
export function selectUnreadBriefingsCount(briefings: BotBriefing[], botId?: string): number {
	let cached = unreadBriefingsCache.get(briefings);
	if (!cached) {
		let total = 0;
		const byBot = new Map<string, number>();
		for (const item of briefings) {
			if (item.tier === "silent_log" || item.readAt !== null) continue;
			total += 1;
			byBot.set(item.botId, (byBot.get(item.botId) ?? 0) + 1);
		}
		cached = { total, byBot };
		unreadBriefingsCache.set(briefings, cached);
	}
	return botId ? (cached.byBot.get(botId) ?? 0) : cached.total;
}

{
	const initial = useBotHostStore.getState();
	const mirror = useBotAttentionStore.getState();
	mirror.setTotalAttention(computeBotTotalAttention(initial));
	mirror.setActiveBotTitle(resolveActiveBotTitle(initial));
}

useBotHostStore.subscribe((state, prev) => {
	const attentionChanged =
		state.unreadCounts !== prev.unreadCounts ||
		state.approvals !== prev.approvals ||
		state.deferredApprovals !== prev.deferredApprovals ||
		state.humanRequests !== prev.humanRequests ||
		state.briefings !== prev.briefings ||
		state.routineProposals !== prev.routineProposals ||
		state.computers !== prev.computers ||
		state.failedAttention !== prev.failedAttention ||
		state.bots !== prev.bots ||
		state.groups !== prev.groups;
	const titleChanged =
		state.activeTarget !== prev.activeTarget || state.bots !== prev.bots || state.groups !== prev.groups;
	if (!attentionChanged && !titleChanged) return;
	const mirror = useBotAttentionStore.getState();
	if (attentionChanged) {
		mirror.setTotalAttention(computeBotTotalAttention(state));
	}
	if (titleChanged) {
		mirror.setActiveBotTitle(resolveActiveBotTitle(state));
	}
});

if (typeof window !== "undefined") {
	window.omp?.models?.onChanged?.(payload => {
		void useBotHostStore
			.getState()
			.notifyLocalModelsChanged({
				reason: payload?.reason,
				removedProviders: payload?.removedProviders,
				removedCredentialProviders: payload?.removedCredentialProviders,
				skipLocalRefresh: true,
			})
			.catch(() => undefined);
	});
	if (typeof window.addEventListener === "function") {
		window.addEventListener("omp:local-models-changed", event => {
			const detail = (
				event as CustomEvent<{
					reason?: string;
					removedProviders?: string[];
					removedCredentialProviders?: string[];
				}>
			).detail;
			void useBotHostStore
				.getState()
				.notifyLocalModelsChanged({
					reason: detail?.reason,
					removedProviders: detail?.removedProviders,
					removedCredentialProviders: detail?.removedCredentialProviders,
				})
				.catch(() => undefined);
		});
	}
}
