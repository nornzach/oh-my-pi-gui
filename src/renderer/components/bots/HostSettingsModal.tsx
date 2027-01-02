import {
	AlertTriangle,
	ArrowUpCircle,
	Bell,
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Code2,
	Container,
	Copy,
	Cpu,
	Download,
	FileText,
	KeyRound,
	Link2,
	Lock,
	Pencil,
	PlugZap,
	Plus,
	RefreshCw,
	Rocket,
	RotateCcw,
	Send,
	Settings2,
	ShieldCheck,
	Smartphone,
	Stethoscope,
	Terminal,
	Trash2,
	Unplug,
	Upload,
	Wallet,
	Wrench,
} from "lucide-react";
import { type ChangeEvent, type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	parseMigrationBundleJson,
	serializeMigrationBundle,
	summarizeMigrationBundle,
} from "../../../shared/bot-core/migration-bundle";
import { resolveRemoteUrlDisplayName } from "../../../shared/bot-host-display";
import {
	DEFAULT_BOT_HOST_PORT,
	findMatchingSavedRemoteHost,
	getSavedHostCandidateUrls,
	matchesSavedRemoteHost,
} from "../../../shared/bot-host-url";
import {
	BOT_HOST_APP_VERSION,
	evaluateHostUpgradeStatus,
	formatHostVersionLabel,
	type HostUpgradeEvaluation,
	normalizeSemverString,
} from "../../../shared/bot-host-version";
import type {
	BotBriefingTier,
	BotDoctorCheckStatus,
	BotDoctorHealAction,
	BotDoctorReport,
	BotExternalVaultProviderConfig,
	BotExternalVaultProviderId,
	BotExternalVaultProviderStatus,
	BotGlobalApprovalPolicy,
	BotHostSafeModeInfo,
	BotMcpGrantAction,
	BotMcpGrantCallLog,
	BotMcpGrantPublic,
	BotMigrationBundle,
	BotMigrationResult,
	BotVaultSecretKind,
	BotVaultSecretMeta,
	BotVaultSecretMetaPatch,
	ChannelEventFilterType,
	CreateBotMcpGrantResult,
	MessagingChannelConfig,
	MessagingChannelConfigPatch,
	MessagingChannelKind,
	MessagingChannelMode,
	RemoteHostBackend,
	SavedRemoteHost,
	UpdateSavedRemoteHostPatch,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import {
	type BotChannelStatusItem,
	type BotHostApiTokenInfo,
	type BotHostPairingCodeResult,
	type BotHostRotatedTokenResult,
	type MessagingChannelTestInput,
	type SetVaultSecretMeta,
	useBotHostStore,
} from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { BotActionError, BotSafeModeBanner, botErrorMessage } from "./BotFeedback";
import { RemoteDeployModal } from "./RemoteDeployModal";

export type HostSettingsIntent = "overview" | "add-remote" | "sync-local" | "doctor" | { editSshHostId: string };

export interface HostSettingsModalProps {
	open: boolean;
	onClose: () => void;
	initialIntent?: HostSettingsIntent | null;
}

const CHANNEL_KINDS: readonly MessagingChannelKind[] = ["telegram", "feishu", "discord", "slack", "webhook"];

const CHANNEL_EVENT_TYPES: readonly ChannelEventFilterType[] = ["briefing", "approval", "human_request"];

const CHANNEL_MIN_TIERS: readonly BotBriefingTier[] = ["digest", "proactive", "urgent"];

const MCP_GRANT_ACTIONS: readonly BotMcpGrantAction[] = [
	"read_status",
	"chat",
	"delegate",
	"memory_read",
	"routines_read",
	"routines_trigger",
	"files_read",
];

type McpClientFormat = "omp" | "claude-code" | "cursor" | "claude-desktop" | "codex";

const MCP_CLIENT_TABS: ReadonlyArray<{ id: McpClientFormat; label: string }> = [
	{ id: "omp", label: "omp mcp.json" },
	{ id: "claude-code", label: "Claude Code CLI" },
	{ id: "cursor", label: "Cursor" },
	{ id: "claude-desktop", label: "Claude Desktop" },
	{ id: "codex", label: "Codex config.toml" },
];

function buildMcpClientSnippet(format: McpClientFormat, endpointUrl: string, token: string): string {
	switch (format) {
		case "omp":
			return JSON.stringify(
				{
					mcpServers: {
						"omp-bot": {
							type: "http",
							url: endpointUrl,
							headers: {
								Authorization: `Bearer ${token}`,
							},
						},
					},
				},
				null,
				2,
			);
		case "claude-code":
			return `claude mcp add --transport http omp-bot ${JSON.stringify(endpointUrl)} --header ${JSON.stringify(`Authorization: Bearer ${token}`)}`;
		case "cursor":
			return JSON.stringify(
				{
					mcpServers: {
						"omp-bot": {
							url: endpointUrl,
							headers: {
								Authorization: `Bearer ${token}`,
							},
						},
					},
				},
				null,
				2,
			);
		case "claude-desktop":
			return JSON.stringify(
				{
					mcpServers: {
						"omp-bot": {
							command: "npx",
							args: ["-y", "mcp-remote", endpointUrl, "--header", `Authorization: Bearer ${token}`],
						},
					},
				},
				null,
				2,
			);
		case "codex":
			return `[mcp_servers.omp_bot]\nurl = ${JSON.stringify(endpointUrl)}\nhttp_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }`;
	}
}

function toggleBotScopeList(current: readonly string[], targetId: string): string[] {
	if (targetId === "*") {
		return current.includes("*") ? [] : ["*"];
	}
	const withoutWildcard = current.filter(id => id !== "*");
	if (withoutWildcard.includes(targetId)) {
		return withoutWildcard.filter(id => id !== targetId);
	}
	return [...withoutWildcard, targetId];
}

function triggerJsonDownload(filename: string, jsonText: string): void {
	if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
		return;
	}
	const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	if (typeof URL.revokeObjectURL === "function") {
		URL.revokeObjectURL(url);
	}
}

const VAULT_SECRET_KINDS: readonly BotVaultSecretKind[] = ["login", "api_key", "totp", "env"];

const DOCTOR_HEAL_ACTIONS: readonly BotDoctorHealAction[] = [
	"wal_checkpoint",
	"prune_old_data",
	"sweep_orphan_files",
	"clear_stale_locks",
];

function getTwoWayModeForKind(kind: MessagingChannelKind): MessagingChannelMode | null {
	if (kind === "slack") return "socket";
	if (kind === "discord") return "gateway";
	if (kind === "feishu") return "ws";
	return null;
}

function isChannelTwoWay(kind: MessagingChannelKind, mode?: MessagingChannelMode): boolean {
	if (kind === "telegram") return true;
	if (kind === "slack") return mode === "socket";
	if (kind === "discord") return mode === "gateway";
	if (kind === "feishu") return mode === "ws";
	return false;
}

function doctorStatusTone(status: BotDoctorCheckStatus): string {
	if (status === "ok") return "bg-(--omp-success-dim) text-(--omp-success)";
	if (status === "warn") return "bg-(--omp-warning-dim) text-(--omp-warning)";
	return "bg-(--omp-error-dim) text-(--omp-error)";
}

type MessagingChannelWriteConfig = MessagingChannelConfigPatch;

interface ChannelTestPayload extends MessagingChannelTestInput {
	channelId?: string;
}

interface ChannelTestFeedback {
	ok: boolean;
	message: string;
}

function parseChatIds(raw: string): string[] {
	return raw
		.split(/[,\n]+/)
		.map(entry => entry.trim())
		.filter(Boolean);
}

function extractPort(hostUrl: string | null): string {
	const fallback = String(DEFAULT_BOT_HOST_PORT);
	if (!hostUrl) return fallback;
	try {
		return new URL(hostUrl).port || fallback;
	} catch {
		return fallback;
	}
}

interface SavedHostHealthProbe {
	state: "checking" | "online" | "offline";
	latencyMs?: number;
	backend?: RemoteHostBackend;
	hostVersion?: string;
	appVersion?: string;
	gitCommit?: string;
	capabilities?: string[];
	viaFallback?: boolean;
	safeMode?: boolean;
	safeModeReason?: string;
	dbSchemaVersion?: number | null;
	hostSchemaVersion?: number | null;
	recoveryHint?: string;
}

async function probeHostHealth(item: SavedRemoteHost, signal: AbortSignal): Promise<SavedHostHealthProbe> {
	const urls = getSavedHostCandidateUrls(item);
	for (let i = 0; i < urls.length; i += 1) {
		if (signal.aborted) return { state: "offline" };
		const startedAt = Date.now();
		const timeoutController = typeof AbortController !== "undefined" ? new AbortController() : null;
		const timer = timeoutController ? window.setTimeout(() => timeoutController.abort(), 8_000) : null;
		const onParentAbort = () => timeoutController?.abort();
		signal.addEventListener("abort", onParentAbort, { once: true });
		try {
			const res = await fetch(`${urls[i]}/health`, {
				...(timeoutController ? { signal: timeoutController.signal } : {}),
			});
			if (res.ok || res.status === 503) {
				const latencyMs = Math.max(1, Date.now() - startedAt);
				const data = (await res.json().catch(() => ({}))) as {
					ok?: unknown;
					hostBackend?: unknown;
					hostVersion?: unknown;
					appVersion?: unknown;
					gitCommit?: unknown;
					capabilities?: unknown;
					safeMode?: unknown;
					safeModeReason?: unknown;
					reason?: unknown;
					dbSchemaVersion?: unknown;
					hostSchemaVersion?: unknown;
					recoveryHint?: unknown;
				};
				const safeMode = data.safeMode === true;
				if (res.status === 503 && !safeMode) continue;
				if (data.ok === false && !safeMode) continue;
				const backend =
					data.hostBackend === "native" || data.hostBackend === "docker" ? data.hostBackend : undefined;
				const hostVersion =
					typeof data.hostVersion === "string" && data.hostVersion.trim() ? data.hostVersion.trim() : undefined;
				const appVersion =
					typeof data.appVersion === "string" && data.appVersion.trim() ? data.appVersion.trim() : undefined;
				const gitCommit =
					typeof data.gitCommit === "string" && data.gitCommit.trim() ? data.gitCommit.trim() : undefined;
				const capabilities = Array.isArray(data.capabilities)
					? data.capabilities.filter((c): c is string => typeof c === "string")
					: undefined;
				const safeModeReason =
					typeof data.safeModeReason === "string" && data.safeModeReason.trim()
						? data.safeModeReason.trim()
						: typeof data.reason === "string" && data.reason.trim()
							? data.reason.trim()
							: undefined;
				const dbSchemaVersion =
					typeof data.dbSchemaVersion === "number"
						? data.dbSchemaVersion
						: data.dbSchemaVersion === null
							? null
							: undefined;
				const hostSchemaVersion =
					typeof data.hostSchemaVersion === "number"
						? data.hostSchemaVersion
						: data.hostSchemaVersion === null
							? null
							: undefined;
				const recoveryHint =
					typeof data.recoveryHint === "string" && data.recoveryHint.trim() ? data.recoveryHint.trim() : undefined;
				return {
					state: "online",
					latencyMs,
					backend,
					hostVersion,
					appVersion,
					gitCommit,
					capabilities,
					viaFallback: i > 0,
					...(safeMode ? { safeMode: true } : {}),
					...(safeModeReason ? { safeModeReason } : {}),
					...(dbSchemaVersion !== undefined ? { dbSchemaVersion } : {}),
					...(hostSchemaVersion !== undefined ? { hostSchemaVersion } : {}),
					...(recoveryHint ? { recoveryHint } : {}),
				};
			}
		} catch {
			// try next candidate URL
		} finally {
			if (timer !== null) window.clearTimeout(timer);
			signal.removeEventListener("abort", onParentAbort);
		}
	}
	return { state: "offline" };
}

export function HostSettingsModal(props: HostSettingsModalProps) {
	if (!props.open) return null;
	return <HostSettingsModalBody {...props} />;
}

function HostSettingsModalBody({ open, onClose, initialIntent }: HostSettingsModalProps) {
	const t = useT();
	const fieldId = useId();
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const connection = useBotHostStore(s => s.connection);
	const hostVersion = useBotHostStore(s => s.hostVersion);
	const hostAppVersion = useBotHostStore(s => s.hostAppVersion);
	const hostGitCommit = useBotHostStore(s => s.hostGitCommit);
	const hostBootstrapLoaded = useBotHostStore(s => s.hostBootstrapLoaded);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const hostSafeMode = useBotHostStore(s => s.hostSafeMode);
	const bots = useBotHostStore(s => s.bots);
	const mcpStatus = useBotHostStore(s => s.mcpStatus);
	const mcpLoading = useBotHostStore(s => s.mcpLoading);
	const mcpError = useBotHostStore(s => s.mcpError);
	const loadMcpStatus = useBotHostStore(s => s.loadMcpStatus);
	const setMcpEnabled = useBotHostStore(s => s.setMcpEnabled);
	const createMcpGrant = useBotHostStore(s => s.createMcpGrant);
	const updateMcpGrant = useBotHostStore(s => s.updateMcpGrant);
	const listMcpGrantLogs = useBotHostStore(s => s.listMcpGrantLogs);
	const revokeMcpGrant = useBotHostStore(s => s.revokeMcpGrant);
	const deleteMcpGrant = useBotHostStore(s => s.deleteMcpGrant);
	const listVaultSecrets = useBotHostStore(s => s.listVaultSecrets);
	const setVaultSecret = useBotHostStore(s => s.setVaultSecret);
	const updateVaultSecretMeta = useBotHostStore(s => s.updateVaultSecretMeta);
	const deleteVaultSecret = useBotHostStore(s => s.deleteVaultSecret);
	const getExternalVaultProviders = useBotHostStore(s => s.getExternalVaultProviders);
	const setExternalVaultProvider = useBotHostStore(s => s.setExternalVaultProvider);
	const runHostDoctor = useBotHostStore(s => s.runHostDoctor);
	const runHostDoctorHeal = useBotHostStore(s => s.runHostDoctorHeal);
	const listHostTokens = useBotHostStore(s => s.listHostTokens);
	const rotateHostToken = useBotHostStore(s => s.rotateHostToken);
	const revokeHostToken = useBotHostStore(s => s.revokeHostToken);
	const getHostPairingCode = useBotHostStore(s => s.getHostPairingCode);
	const regenerateHostPairingCode = useBotHostStore(s => s.regenerateHostPairingCode);
	const hasHostCapability = (cap: string) => hostMode === "local" || hostCapabilities.includes(cap);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const localHostProfile = useBotHostStore(s => s.localHostProfile);
	const updateLocalHostProfile = useBotHostStore(s => s.updateLocalHostProfile);
	const activePairingCode = useBotHostStore(s => s.activePairingCode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const workspaceSettings = useBotHostStore(s => s.workspaceSettings);
	const updateWorkspaceSettings = useBotHostStore(s => s.updateWorkspaceSettings);
	const executiveSettings = useBotHostStore(s => s.executiveSettings);
	const channelStatuses = useBotHostStore(s => s.channelStatuses);
	const companionLocalStatus = useBotHostStore(s => s.companionLocalStatus);
	const loadExecutiveSettings = useBotHostStore(s => s.loadExecutiveSettings);
	const updateExecutiveSettings = useBotHostStore(s => s.updateExecutiveSettings);
	const loadChannelStatuses = useBotHostStore(s => s.loadChannelStatuses);
	const testMessagingChannel = useBotHostStore(s => s.testMessagingChannel);
	const loadCompanionNodes = useBotHostStore(s => s.loadCompanionNodes);
	const refreshCompanionLocalStatus = useBotHostStore(s => s.refreshCompanionLocalStatus);
	const linkCompanionToSavedHost = useBotHostStore(s => s.linkCompanionToSavedHost);
	const disconnectCompanionBridge = useBotHostStore(s => s.disconnectCompanionBridge);
	const syncCompanionNow = useBotHostStore(s => s.syncCompanionNow);
	const dockerStatus = useBotHostStore(s => s.dockerStatus);
	const dockerStarting = useBotHostStore(s => s.dockerStarting);
	const remoteDeploying = useBotHostStore(s => s.remoteDeploying);
	const remoteDeployProgress = useBotHostStore(s => s.remoteDeployProgress);
	const remoteDeployLogs = useBotHostStore(s => s.remoteDeployLogs);
	const remoteUpgradingHostId = useBotHostStore(s => s.remoteUpgradingHostId);
	const switchingHostId = useBotHostStore(s => s.switchingHostId);
	const migratingToRemote = useBotHostStore(s => s.migratingToRemote);
	const syncingModelCatalog = useBotHostStore(s => s.syncingModelCatalog);
	const switchHostMode = useBotHostStore(s => s.switchHostMode);
	const connect = useBotHostStore(s => s.connect);
	const loadSavedRemoteHosts = useBotHostStore(s => s.loadSavedRemoteHosts);
	const updateSavedRemoteHost = useBotHostStore(s => s.updateSavedRemoteHost);
	const connectSavedRemoteHost = useBotHostStore(s => s.connectSavedRemoteHost);
	const cancelHostSwitch = useBotHostStore(s => s.cancelHostSwitch);
	const removeSavedRemoteHost = useBotHostStore(s => s.removeSavedRemoteHost);
	const upgradeRemoteHost = useBotHostStore(s => s.upgradeRemoteHost);
	const cancelRemoteUpgrade = useBotHostStore(s => s.cancelRemoteUpgrade);
	const syncLocalBotsToRemote = useBotHostStore(s => s.syncLocalBotsToRemote);
	const exportMigrationBundle = useBotHostStore(s => s.exportMigrationBundle);
	const importMigrationBundle = useBotHostStore(s => s.importMigrationBundle);
	const syncModelCatalogToRemote = useBotHostStore(s => s.syncModelCatalogToRemote);
	const disconnect = useBotHostStore(s => s.disconnect);
	const reconnectNow = useBotHostStore(s => s.reconnectNow);
	const refreshDockerStatus = useBotHostStore(s => s.refreshDockerStatus);
	const startLocalDocker = useBotHostStore(s => s.startLocalDocker);
	const stopLocalDocker = useBotHostStore(s => s.stopLocalDocker);

	const [workspacePolicySaving, setWorkspacePolicySaving] = useState(false);
	const [dailyCapDraft, setDailyCapDraft] = useState(() =>
		workspaceSettings.dailySpendCapUsd != null ? String(workspaceSettings.dailySpendCapUsd) : "",
	);
	const [monthlyCapDraft, setMonthlyCapDraft] = useState(() =>
		workspaceSettings.monthlySpendCapUsd != null ? String(workspaceSettings.monthlySpendCapUsd) : "",
	);
	const [thresholdsDraft, setThresholdsDraft] = useState(() =>
		Array.isArray(workspaceSettings.budgetAlertThresholds) && workspaceSettings.budgetAlertThresholds.length > 0
			? workspaceSettings.budgetAlertThresholds.join(", ")
			: "50, 80, 100",
	);
	const [spendCapsSaving, setSpendCapsSaving] = useState(false);
	const [spendCapsSaved, setSpendCapsSaved] = useState(false);
	const [spendCapsError, setSpendCapsError] = useState<string | null>(null);
	const spendCapsDirtyRef = useRef(false);

	// Symmetric Migration Bundle (.json export/import) state (F-25)
	const [bundleSectionOpen, setBundleSectionOpen] = useState(false);
	const [bundleIncludeWorkspaces, setBundleIncludeWorkspaces] = useState(true);
	const [bundleIncludeAgentSeed, setBundleIncludeAgentSeed] = useState(true);
	const [bundleIncludeMessages, setBundleIncludeMessages] = useState(false);
	const [bundleExporting, setBundleExporting] = useState(false);
	const [bundleExportSummary, setBundleExportSummary] = useState<string | null>(null);
	const [bundleConflictStrategy, setBundleConflictStrategy] = useState<"merge" | "skip">("merge");
	const [parsedImportBundle, setParsedImportBundle] = useState<{
		bundle: BotMigrationBundle;
		fileName: string;
		warnings: string[];
	} | null>(null);
	const [bundleImporting, setBundleImporting] = useState(false);
	const [bundleImportResult, setBundleImportResult] = useState<BotMigrationResult | null>(null);
	const [bundleError, setBundleError] = useState<string | null>(null);
	const [addOpen, setAddOpen] = useState(false);
	const [addTab, setAddTab] = useState<"deploy" | "pair">("deploy");
	const [remoteUrl, setRemoteUrl] = useState("");
	const [pairingCode, setPairingCode] = useState("");
	const [remoteName, setRemoteName] = useState("");
	const [remoteDescription, setRemoteDescription] = useState("");
	const [repairingHostId, setRepairingHostId] = useState<string | null>(null);
	const pairFormRef = useRef<HTMLFormElement | null>(null);
	const [editingMetaHostId, setEditingMetaHostId] = useState<string | null>(null);
	const [metaDraftName, setMetaDraftName] = useState("");
	const [metaDraftDesc, setMetaDraftDesc] = useState("");
	const [savingMeta, setSavingMeta] = useState(false);
	const [pairingBusy, setPairingBusy] = useState(false);
	const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
	const [copiedPairingCode, setCopiedPairingCode] = useState(false);
	const [deployModalOpen, setDeployModalOpen] = useState(false);
	const [deployInitialHost, setDeployInitialHost] = useState<SavedRemoteHost | null>(null);
	const [removeHostTarget, setRemoveHostTarget] = useState<{ id: string; name: string } | null>(null);
	const [removingHost, setRemovingHost] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<{ message: string; warnings?: string[] } | null>(null);
	const [dockerPanelOpen, setDockerPanelOpen] = useState(false);
	const [dockerChecking, setDockerChecking] = useState(false);
	const [dockerStopping, setDockerStopping] = useState(false);
	const [dockerCheckFailed, setDockerCheckFailed] = useState(false);
	const [showFallbackLogs, setShowFallbackLogs] = useState(false);
	const [hostHealthById, setHostHealthById] = useState<Record<string, SavedHostHealthProbe>>({});
	const [probingHosts, setProbingHosts] = useState(false);
	const [desktopAppVersion, setDesktopAppVersion] = useState<string>(BOT_HOST_APP_VERSION);

	// Compact companion bridge quick-link state (Local mode with saved remote hosts)
	const [selectedCompanionHostId, setSelectedCompanionHostId] = useState("");
	const [linkingCompanion, setLinkingCompanion] = useState(false);
	const [disconnectingCompanion, setDisconnectingCompanion] = useState(false);
	const [syncingCompanion, setSyncingCompanion] = useState(false);
	const [companionFeedback, setCompanionFeedback] = useState<{ ok: boolean; message: string } | null>(null);
	const [deleteVaultTarget, setDeleteVaultTarget] = useState<string | null>(null);

	// Collapsed-by-default Optional External Messaging Channels state
	const [channelsOpen, setChannelsOpen] = useState(false);
	const [channelsLoading, setChannelsLoading] = useState(false);
	const [addChannelOpen, setAddChannelOpen] = useState(false);
	const [newChannelKind, setNewChannelKind] = useState<MessagingChannelKind>("telegram");
	const [newChannelMode, setNewChannelMode] = useState<MessagingChannelMode>("webhook");
	const [newChannelName, setNewChannelName] = useState("");
	const [newBotToken, setNewBotToken] = useState("");
	const [newAppToken, setNewAppToken] = useState("");
	const [newAppId, setNewAppId] = useState("");
	const [newAppSecret, setNewAppSecret] = useState("");
	const [newFeishuDomain, setNewFeishuDomain] = useState<"feishu" | "lark">("feishu");
	const [newAllowedChatIds, setNewAllowedChatIds] = useState("");
	const [newAllowedChannelIds, setNewAllowedChannelIds] = useState("");
	const [newAllowedUserIds, setNewAllowedUserIds] = useState("");
	const [newDiscordIntents, setNewDiscordIntents] = useState("");
	const [newWebhookUrl, setNewWebhookUrl] = useState("");
	const [newSigningSecret, setNewSigningSecret] = useState("");
	const [newChannelBotIds, setNewChannelBotIds] = useState<string[]>([]);
	const [newChannelEventTypes, setNewChannelEventTypes] = useState<ChannelEventFilterType[]>([]);
	const [newChannelMinTier, setNewChannelMinTier] = useState<"" | BotBriefingTier>("");
	const [editingChannelId, setEditingChannelId] = useState<string | null>(null);
	const [editChannelMode, setEditChannelMode] = useState<MessagingChannelMode>("webhook");
	const [editChannelName, setEditChannelName] = useState("");
	const [editBotToken, setEditBotToken] = useState("");
	const [editAppToken, setEditAppToken] = useState("");
	const [editAppId, setEditAppId] = useState("");
	const [editAppSecret, setEditAppSecret] = useState("");
	const [editFeishuDomain, setEditFeishuDomain] = useState<"feishu" | "lark">("feishu");
	const [editAllowedChatIds, setEditAllowedChatIds] = useState("");
	const [editAllowedChannelIds, setEditAllowedChannelIds] = useState("");
	const [editAllowedUserIds, setEditAllowedUserIds] = useState("");
	const [editDiscordIntents, setEditDiscordIntents] = useState("");
	const [editWebhookUrl, setEditWebhookUrl] = useState("");
	const [editSigningSecret, setEditSigningSecret] = useState("");
	const [editChannelBotIds, setEditChannelBotIds] = useState<string[]>([]);
	const [editChannelEventTypes, setEditChannelEventTypes] = useState<ChannelEventFilterType[]>([]);
	const [editChannelMinTier, setEditChannelMinTier] = useState<"" | BotBriefingTier>("");
	const [expandedChannelHistoryIds, setExpandedChannelHistoryIds] = useState<Record<string, boolean>>({});
	const [channelSaving, setChannelSaving] = useState(false);
	const [channelError, setChannelError] = useState<string | null>(null);
	const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
	const [channelFeedbackById, setChannelFeedbackById] = useState<Record<string, ChannelTestFeedback>>({});

	// Collapsed-by-default MCP External Access state (M10 + F-19)
	const [mcpSectionOpen, setMcpSectionOpen] = useState(false);
	const [mcpLocalPortInput, setMcpLocalPortInput] = useState("18791");
	const [mcpPortApplying, setMcpPortApplying] = useState(false);
	const [mcpPortError, setMcpPortError] = useState<string | null>(null);
	const [mcpFormError, setMcpFormError] = useState<string | null>(null);
	const [mcpGrantName, setMcpGrantName] = useState("");
	const [mcpSelectedActions, setMcpSelectedActions] = useState<BotMcpGrantAction[]>(["read_status", "chat"]);
	const [mcpAllowedBotIds, setMcpAllowedBotIds] = useState<string[]>(["*"]);
	const [mcpRateLimit, setMcpRateLimit] = useState("30");
	const [mcpMaxConcurrent, setMcpMaxConcurrent] = useState("2");
	const [mcpDailyBudget, setMcpDailyBudget] = useState("");
	const [mcpToggling, setMcpToggling] = useState(false);
	const [mcpSubmitting, setMcpSubmitting] = useState(false);
	const [mcpBusyGrantId, setMcpBusyGrantId] = useState<string | null>(null);
	const [editingMcpGrantId, setEditingMcpGrantId] = useState<string | null>(null);
	const [editMcpName, setEditMcpName] = useState("");
	const [editMcpActions, setEditMcpActions] = useState<BotMcpGrantAction[]>([]);
	const [editMcpBotIds, setEditMcpBotIds] = useState<string[]>(["*"]);
	const [editMcpRateLimit, setEditMcpRateLimit] = useState("30");
	const [editMcpMaxConcurrent, setEditMcpMaxConcurrent] = useState("2");
	const [editMcpDailyBudget, setEditMcpDailyBudget] = useState("");
	const [mcpUpdatingGrantId, setMcpUpdatingGrantId] = useState<string | null>(null);
	const [expandedMcpLogsByGrantId, setExpandedMcpLogsByGrantId] = useState<Record<string, boolean>>({});
	const [mcpLogsByGrantId, setMcpLogsByGrantId] = useState<Record<string, BotMcpGrantCallLog[]>>({});
	const [mcpLogsLoadingByGrantId, setMcpLogsLoadingByGrantId] = useState<Record<string, boolean>>({});
	const [mcpLogsErrorByGrantId, setMcpLogsErrorByGrantId] = useState<Record<string, string | null>>({});
	const [expandedMcpSnippetGrantId, setExpandedMcpSnippetGrantId] = useState<string | null>(null);
	const [mcpCreatedSnippetClient, setMcpCreatedSnippetClient] = useState<McpClientFormat>("omp");
	const [mcpExistingSnippetClient, setMcpExistingSnippetClient] = useState<McpClientFormat>("omp");
	const [createdMcpResult, setCreatedMcpResult] = useState<CreateBotMcpGrantResult | null>(null);
	const [mcpCopiedField, setMcpCopiedField] = useState<string | null>(null);

	// Collapsed-by-default Secret Vault & Browser Logins state (M11)
	const [vaultSectionOpen, setVaultSectionOpen] = useState(false);
	const [vaultSecrets, setVaultSecrets] = useState<BotVaultSecretMeta[]>([]);
	const [vaultLoading, setVaultLoading] = useState(false);
	const [vaultSaving, setVaultSaving] = useState(false);
	const [vaultDeletingKey, setVaultDeletingKey] = useState<string | null>(null);
	const [vaultError, setVaultError] = useState<string | null>(null);
	const [vaultKeyName, setVaultKeyName] = useState("");
	const [vaultKind, setVaultKind] = useState<BotVaultSecretKind>("login");
	const [vaultValue, setVaultValue] = useState("");
	const [vaultUsername, setVaultUsername] = useState("");
	const [vaultAllowedOrigins, setVaultAllowedOrigins] = useState("");
	const [vaultTotpSecret, setVaultTotpSecret] = useState("");
	const [vaultDescription, setVaultDescription] = useState("");
	const [editingVaultKey, setEditingVaultKey] = useState<string | null>(null);
	const [editVaultKind, setEditVaultKind] = useState<BotVaultSecretKind>("api_key");
	const [editVaultScope, setEditVaultScope] = useState("global");
	const [editVaultUsername, setEditVaultUsername] = useState("");
	const [editVaultAllowedOrigins, setEditVaultAllowedOrigins] = useState("");
	const [editVaultTotpSecret, setEditVaultTotpSecret] = useState("");
	const [editVaultDescription, setEditVaultDescription] = useState("");
	const [vaultUpdatingKey, setVaultUpdatingKey] = useState<string | null>(null);
	const [vaultProviders, setVaultProviders] = useState<BotExternalVaultProviderStatus[]>([]);
	const [vaultProvidersLoading, setVaultProvidersLoading] = useState(false);
	const [vaultProviderBusyId, setVaultProviderBusyId] = useState<BotExternalVaultProviderId | null>(null);
	const [editingProviderId, setEditingProviderId] = useState<BotExternalVaultProviderId | null>(null);
	const [providerBinaryDraft, setProviderBinaryDraft] = useState("");
	const [providerVaultDraft, setProviderVaultDraft] = useState("");
	const [providerTokenDraft, setProviderTokenDraft] = useState("");
	const [providerClearToken, setProviderClearToken] = useState(false);
	const [providerFeedback, setProviderFeedback] = useState<{ tone: "success" | "warning"; message: string } | null>(
		null,
	);

	// Collapsed-by-default Health Doctor & Self-Healing state (#94 §5)
	const [doctorSectionOpen, setDoctorSectionOpen] = useState(false);
	const [doctorLoading, setDoctorLoading] = useState(false);
	const [doctorReport, setDoctorReport] = useState<BotDoctorReport | null>(null);
	const [doctorError, setDoctorError] = useState<string | null>(null);
	const [doctorHealingAction, setDoctorHealingAction] = useState<BotDoctorHealAction | null>(null);
	const [doctorHealFeedback, setDoctorHealFeedback] = useState<{ ok: boolean; message: string } | null>(null);

	// Collapsed-by-default Paired Devices / Tokens & Pairing Code state (F-08)
	const [accessSectionOpen, setAccessSectionOpen] = useState(false);
	const [accessLoading, setAccessLoading] = useState(false);
	const [accessError, setAccessError] = useState<string | null>(null);
	const [hostTokens, setHostTokens] = useState<BotHostApiTokenInfo[]>([]);
	const [currentTokenId, setCurrentTokenId] = useState<string | null>(null);
	const [hostPairingInfo, setHostPairingInfo] = useState<BotHostPairingCodeResult | null>(null);
	const [regeneratingPairing, setRegeneratingPairing] = useState(false);
	const [confirmRegeneratePairing, setConfirmRegeneratePairing] = useState(false);
	const [rotatingTokenId, setRotatingTokenId] = useState<string | null>(null);
	const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
	const [revokeTokenTarget, setRevokeTokenTarget] = useState<BotHostApiTokenInfo | null>(null);
	const [rotatedTokenResult, setRotatedTokenResult] = useState<{
		result: BotHostRotatedTokenResult;
		isCurrent: boolean;
	} | null>(null);
	const [accessCopiedField, setAccessCopiedField] = useState<"pairing" | "rotated" | null>(null);

	// Inline Sync Local Bots sheet
	const [syncOpen, setSyncOpen] = useState(false);
	const [includeWorkspaces, setIncludeWorkspaces] = useState(true);
	const [includeAgentSeed, setIncludeAgentSeed] = useState(true);
	const [includeMessages, setIncludeMessages] = useState(false);
	const [pauseLocalRoutines, setPauseLocalRoutines] = useState(true);
	const [syncResult, setSyncResult] = useState<BotMigrationResult | null>(null);

	const copiedTimerRef = useRef<number | null>(null);
	const mcpCopiedTimerRef = useRef<number | null>(null);
	const accessCopiedTimerRef = useRef<number | null>(null);
	const dockerCheckGenRef = useRef(0);
	const connectAttemptGenRef = useRef(0);
	const modalSessionRef = useRef(0);
	const upgradeCancelledRef = useRef(false);
	const healthProbeAbortRef = useRef<AbortController | null>(null);
	const lastPersistedProbeSigRef = useRef<Record<string, string>>({});
	const prevConnUrlRef = useRef<string | null>(connection?.baseUrl ?? null);

	const runHostHealthProbes = useCallback(
		(hosts: SavedRemoteHost[]) => {
			healthProbeAbortRef.current?.abort();
			if (hosts.length === 0 || typeof fetch !== "function" || typeof AbortController === "undefined") {
				setHostHealthById({});
				setProbingHosts(false);
				return;
			}
			const controller = new AbortController();
			healthProbeAbortRef.current = controller;
			setProbingHosts(true);
			setHostHealthById(prev => {
				const next: Record<string, SavedHostHealthProbe> = {};
				for (const h of hosts) {
					next[h.id] = prev[h.id] ?? { state: "checking" };
				}
				return next;
			});
			void Promise.all(
				hosts.map(async h => {
					const result = await probeHostHealth(h, controller.signal);
					if (controller.signal.aborted) return;
					setHostHealthById(prev => ({ ...prev, [h.id]: result }));
					if (result.state === "online") {
						const latest = useBotHostStore.getState().savedRemoteHosts.find(entry => entry.id === h.id) ?? h;
						const patch: UpdateSavedRemoteHostPatch = {};
						if (result.backend && latest.backend !== result.backend) {
							patch.backend = result.backend;
						}
						if (result.hostVersion && latest.hostVersion !== result.hostVersion) {
							patch.hostVersion = result.hostVersion;
						}
						if (result.appVersion && latest.appVersion !== result.appVersion) {
							patch.appVersion = result.appVersion;
						}
						if (result.gitCommit && latest.gitCommit !== result.gitCommit) {
							patch.gitCommit = result.gitCommit;
						}
						if (Object.keys(patch).length > 0) {
							const sig = JSON.stringify(patch);
							if (lastPersistedProbeSigRef.current[h.id] !== sig) {
								lastPersistedProbeSigRef.current[h.id] = sig;
								void updateSavedRemoteHost(h.id, patch).catch(() => {
									if (lastPersistedProbeSigRef.current[h.id] === sig) {
										delete lastPersistedProbeSigRef.current[h.id];
									}
								});
							}
						}
					}
				}),
			).finally(() => {
				if (healthProbeAbortRef.current === controller) {
					setProbingHosts(false);
				}
			});
		},
		[updateSavedRemoteHost],
	);

	useEffect(() => {
		return () => {
			modalSessionRef.current += 1;
			dockerCheckGenRef.current += 1;
			connectAttemptGenRef.current += 1;
			healthProbeAbortRef.current?.abort();
			healthProbeAbortRef.current = null;
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
			if (mcpCopiedTimerRef.current !== null) window.clearTimeout(mcpCopiedTimerRef.current);
			if (accessCopiedTimerRef.current !== null) window.clearTimeout(accessCopiedTimerRef.current);
		};
	}, []);

	// Reset sync drawer state whenever the active connection changes so Host A's summary never leaks into Host B.
	useEffect(() => {
		const nextUrl = connection?.baseUrl ?? null;
		if (prevConnUrlRef.current !== nextUrl) {
			prevConnUrlRef.current = nextUrl;
			setSyncOpen(false);
			setSyncResult(null);
			setBundleExportSummary(null);
			setBundleImportResult(null);
			setBundleError(null);
			setCreatedMcpResult(null);
			setMcpCopiedField(null);
			setEditingMcpGrantId(null);
			setExpandedMcpLogsByGrantId({});
			setMcpLogsByGrantId({});
			setExpandedMcpSnippetGrantId(null);
			setVaultSecrets([]);
			setVaultError(null);
			setVaultProviders([]);
			setEditingProviderId(null);
			setProviderFeedback(null);
			setDoctorReport(null);
			setDoctorError(null);
			setDoctorHealFeedback(null);
			spendCapsDirtyRef.current = false;
		}
	}, [connection?.baseUrl]);

	// Sync workspace spend cap drafts when workspaceSettings updates (unless user has unsaved edits).
	useEffect(() => {
		if (spendCapsDirtyRef.current) return;
		setDailyCapDraft(workspaceSettings.dailySpendCapUsd != null ? String(workspaceSettings.dailySpendCapUsd) : "");
		setMonthlyCapDraft(
			workspaceSettings.monthlySpendCapUsd != null ? String(workspaceSettings.monthlySpendCapUsd) : "",
		);
		setThresholdsDraft(
			Array.isArray(workspaceSettings.budgetAlertThresholds) && workspaceSettings.budgetAlertThresholds.length > 0
				? workspaceSettings.budgetAlertThresholds.join(", ")
				: "50, 80, 100",
		);
	}, [
		workspaceSettings.dailySpendCapUsd,
		workspaceSettings.monthlySpendCapUsd,
		workspaceSettings.budgetAlertThresholds,
	]);

	// Sync local MCP port input when mcpStatus updates.
	const mcpResolvedPort = mcpStatus?.requestedPort ?? mcpStatus?.port;
	useEffect(() => {
		if (hostMode !== "local") return;
		if (typeof mcpResolvedPort === "number" && mcpResolvedPort > 0) {
			setMcpLocalPortInput(String(mcpResolvedPort));
		}
	}, [hostMode, mcpResolvedPort]);

	const runDockerCheck = useCallback(async () => {
		const gen = ++dockerCheckGenRef.current;
		setDockerChecking(true);
		setDockerCheckFailed(false);
		try {
			const status = await refreshDockerStatus();
			if (gen !== dockerCheckGenRef.current) return;
			if (!status) setDockerCheckFailed(true);
		} catch {
			if (gen !== dockerCheckGenRef.current) return;
			setDockerCheckFailed(true);
		} finally {
			if (gen === dockerCheckGenRef.current) setDockerChecking(false);
		}
	}, [refreshDockerStatus]);

	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		const sessionId = ++modalSessionRef.current;
		if (!open) {
			dockerCheckGenRef.current += 1;
			connectAttemptGenRef.current += 1;
			upgradeCancelledRef.current = false;
			healthProbeAbortRef.current?.abort();
			healthProbeAbortRef.current = null;
			lastPersistedProbeSigRef.current = {};
			setProbingHosts(false);
			setPairingBusy(false);
			setConnectingHostId(null);
			setCopiedPairingCode(false);
			setDockerChecking(false);
			setDockerCheckFailed(false);
			setError(null);
			setNotice(null);
			setPairingCode("");
			setRemoteUrl("");
			setRemoteName("");
			setRemoteDescription("");
			setRepairingHostId(null);
			setEditingMetaHostId(null);
			setAddOpen(false);
			setAddTab("deploy");
			setDeployModalOpen(false);
			setDeployInitialHost(null);
			setRemoveHostTarget(null);
			setSyncOpen(false);
			setSyncResult(null);
			setShowFallbackLogs(false);
			setChannelsOpen(false);
			setAddChannelOpen(false);
			setEditingChannelId(null);
			setNewChannelMode("webhook");
			setNewAppToken("");
			setNewAppId("");
			setNewAppSecret("");
			setNewFeishuDomain("feishu");
			setNewAllowedChannelIds("");
			setNewAllowedUserIds("");
			setNewDiscordIntents("");
			setEditChannelMode("webhook");
			setEditAppToken("");
			setEditAppId("");
			setEditAppSecret("");
			setEditFeishuDomain("feishu");
			setEditAllowedChannelIds("");
			setEditAllowedUserIds("");
			setEditDiscordIntents("");
			setNewChannelBotIds([]);
			setNewChannelEventTypes([]);
			setNewChannelMinTier("");
			setEditChannelBotIds([]);
			setEditChannelEventTypes([]);
			setEditChannelMinTier("");
			setExpandedChannelHistoryIds({});
			setChannelError(null);
			setChannelFeedbackById({});
			setCompanionFeedback(null);
			setBundleSectionOpen(false);
			setBundleExportSummary(null);
			setParsedImportBundle(null);
			setBundleImportResult(null);
			setBundleError(null);
			setSpendCapsSaved(false);
			setSpendCapsError(null);
			spendCapsDirtyRef.current = false;
			setMcpSectionOpen(false);
			setMcpPortError(null);
			setMcpFormError(null);
			setMcpGrantName("");
			setMcpSelectedActions(["read_status", "chat"]);
			setMcpAllowedBotIds(["*"]);
			setMcpRateLimit("30");
			setMcpMaxConcurrent("2");
			setMcpDailyBudget("");
			setEditingMcpGrantId(null);
			setExpandedMcpLogsByGrantId({});
			setMcpLogsByGrantId({});
			setMcpLogsErrorByGrantId({});
			setExpandedMcpSnippetGrantId(null);
			setMcpCreatedSnippetClient("omp");
			setMcpExistingSnippetClient("omp");
			setCreatedMcpResult(null);
			setMcpCopiedField(null);
			setVaultSectionOpen(false);
			setVaultSecrets([]);
			setVaultError(null);
			setVaultKeyName("");
			setVaultKind("login");
			setVaultValue("");
			setVaultUsername("");
			setVaultAllowedOrigins("");
			setVaultTotpSecret("");
			setVaultDescription("");
			setEditingVaultKey(null);
			setVaultUpdatingKey(null);
			setVaultProviders([]);
			setEditingProviderId(null);
			setProviderBinaryDraft("");
			setProviderVaultDraft("");
			setProviderTokenDraft("");
			setProviderClearToken(false);
			setProviderFeedback(null);
			setDoctorSectionOpen(false);
			setDoctorReport(null);
			setDoctorError(null);
			setDoctorHealingAction(null);
			setDoctorHealFeedback(null);
			setAccessSectionOpen(false);
			setAccessError(null);
			setHostTokens([]);
			setCurrentTokenId(null);
			setHostPairingInfo(null);
			setConfirmRegeneratePairing(false);
			setRevokeTokenTarget(null);
			setRotatedTokenResult(null);
			setAccessCopiedField(null);
			return;
		}
		const isDirectEditSsh = Boolean(
			initialIntent && typeof initialIntent === "object" && "editSshHostId" in initialIntent,
		);
		let resolvedImmediateEditHost = false;
		if (initialIntent === "add-remote") {
			setAddOpen(true);
			setAddTab("deploy");
		} else if (initialIntent === "sync-local") {
			setSyncResult(null);
			setSyncOpen(true);
		} else if (initialIntent === "doctor") {
			setDoctorSectionOpen(true);
		} else if (
			isDirectEditSsh &&
			initialIntent &&
			typeof initialIntent === "object" &&
			"editSshHostId" in initialIntent
		) {
			const immediate = useBotHostStore.getState().savedRemoteHosts.find(h => h.id === initialIntent.editSshHostId);
			if (immediate) {
				resolvedImmediateEditHost = true;
				setDeployInitialHost(immediate);
				setDeployModalOpen(true);
			}
		}
		if (!resolvedImmediateEditHost) {
			void loadSavedRemoteHosts().then(hosts => {
				if (sessionId !== modalSessionRef.current) return;
				if (!isDirectEditSsh) {
					runHostHealthProbes(hosts);
					return;
				}
				if (initialIntent && typeof initialIntent === "object" && "editSshHostId" in initialIntent) {
					const target = hosts.find(h => h.id === initialIntent.editSshHostId) ?? null;
					if (target) {
						setDeployInitialHost(target);
						setDeployModalOpen(true);
					} else {
						onCloseRef.current();
					}
				}
			});
		}
		const versionFn = typeof window !== "undefined" ? window.omp?.updater?.version : undefined;
		if (typeof versionFn === "function") {
			void versionFn()
				.then(ver => {
					if (sessionId !== modalSessionRef.current) return;
					const normalized = normalizeSemverString(ver);
					if (normalized) setDesktopAppVersion(normalized);
				})
				.catch(() => undefined);
		}
	}, [open, initialIntent, loadSavedRemoteHosts, runHostHealthProbes]);

	useEffect(() => {
		if (!open) return;
		if (hostMode === "local") {
			void loadCompanionNodes().catch(() => undefined);
		} else {
			void refreshCompanionLocalStatus().catch(() => undefined);
		}
	}, [open, hostMode, loadCompanionNodes, refreshCompanionLocalStatus]);

	useEffect(() => {
		if (savedRemoteHosts.length === 0) {
			if (selectedCompanionHostId) setSelectedCompanionHostId("");
			return;
		}
		if (!selectedCompanionHostId || !savedRemoteHosts.some(host => host.id === selectedCompanionHostId)) {
			setSelectedCompanionHostId(savedRemoteHosts[0]?.id ?? "");
		}
	}, [savedRemoteHosts, selectedCompanionHostId]);

	useEffect(() => {
		if (!open || !channelsOpen) return;
		const sessionId = modalSessionRef.current;
		setChannelsLoading(true);
		void Promise.allSettled([loadExecutiveSettings(), loadChannelStatuses()]).finally(() => {
			if (sessionId === modalSessionRef.current) setChannelsLoading(false);
		});
	}, [open, channelsOpen, loadExecutiveSettings, loadChannelStatuses]);

	const canLoadMcpOnOpen =
		hostMode === "local" ||
		((hostMode === "remote" || hostMode === "local-docker") &&
			connectionState === "connected" &&
			Boolean(connection?.baseUrl) &&
			hasHostCapability("mcp-server"));

	useEffect(() => {
		if (!open || !canLoadMcpOnOpen) return;
		if (hostMode !== "local" && !connection?.baseUrl) return;
		void loadMcpStatus().catch(() => undefined);
	}, [open, canLoadMcpOnOpen, hostMode, connection?.baseUrl, loadMcpStatus]);

	const canAccessVault =
		hostMode === "local" ||
		((hostMode === "remote" || hostMode === "local-docker") &&
			connectionState === "connected" &&
			Boolean(connection?.baseUrl));

	const canManageHostAccess =
		(hostMode === "remote" || hostMode === "local-docker") &&
		(connected || connectionState === "connected") &&
		Boolean(connection?.baseUrl);

	const refreshHostAccessData = useCallback(async () => {
		if (!canManageHostAccess) return;
		const sessionId = modalSessionRef.current;
		setAccessLoading(true);
		setAccessError(null);
		try {
			const [tokensRes, pairingRes] = await Promise.all([
				listHostTokens().catch(err => {
					throw err;
				}),
				getHostPairingCode().catch(() => null),
			]);
			if (sessionId !== modalSessionRef.current) return;
			setHostTokens(tokensRes.tokens);
			setCurrentTokenId(tokensRes.currentTokenId);
			setHostPairingInfo(pairingRes);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setAccessError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setAccessLoading(false);
		}
	}, [canManageHostAccess, getHostPairingCode, listHostTokens]);

	useEffect(() => {
		if (!open || !accessSectionOpen || !canManageHostAccess || !connection?.baseUrl) return;
		void refreshHostAccessData();
	}, [open, accessSectionOpen, canManageHostAccess, connection?.baseUrl, refreshHostAccessData]);

	useEffect(() => {
		if (!open || !vaultSectionOpen || !canAccessVault) return;
		if (hostMode !== "local" && !connection?.baseUrl) return;
		const sessionId = modalSessionRef.current;
		setVaultLoading(true);
		setVaultProvidersLoading(true);
		setVaultError(null);
		void listVaultSecrets()
			.then(list => {
				if (sessionId === modalSessionRef.current) setVaultSecrets(list);
			})
			.catch(err => {
				if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
			})
			.finally(() => {
				if (sessionId === modalSessionRef.current) setVaultLoading(false);
			});
		void getExternalVaultProviders()
			.then(providers => {
				if (sessionId === modalSessionRef.current) setVaultProviders(providers);
			})
			.catch(() => {
				if (sessionId === modalSessionRef.current) setVaultProviders([]);
			})
			.finally(() => {
				if (sessionId === modalSessionRef.current) setVaultProvidersLoading(false);
			});
	}, [
		open,
		vaultSectionOpen,
		canAccessVault,
		hostMode,
		connection?.baseUrl,
		listVaultSecrets,
		getExternalVaultProviders,
	]);

	const handleRunDoctor = useCallback(async () => {
		if (hostMode !== "local" && !connection?.baseUrl) return;
		const sessionId = modalSessionRef.current;
		setDoctorLoading(true);
		setDoctorError(null);
		try {
			const report = await runHostDoctor();
			if (sessionId === modalSessionRef.current) {
				setDoctorReport(report);
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setDoctorError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setDoctorLoading(false);
		}
	}, [hostMode, connection?.baseUrl, runHostDoctor]);

	const handleDoctorHeal = async (action: BotDoctorHealAction) => {
		if (doctorHealingAction) return;
		const sessionId = modalSessionRef.current;
		setDoctorHealingAction(action);
		setDoctorError(null);
		setDoctorHealFeedback(null);
		try {
			const res = await runHostDoctorHeal(action);
			if (sessionId !== modalSessionRef.current) return;
			if (res.report) {
				setDoctorReport(res.report);
			} else {
				void handleRunDoctor();
			}
			setDoctorHealFeedback({
				ok: res.ok,
				message: res.ok ? res.message : res.error || res.message || t("common.unknownError"),
			});
		} catch (err) {
			if (sessionId === modalSessionRef.current) {
				setDoctorHealFeedback({ ok: false, message: botErrorMessage(err) });
			}
		} finally {
			if (sessionId === modalSessionRef.current) setDoctorHealingAction(null);
		}
	};

	const canRunDoctor =
		hostMode === "local" ||
		((hostMode === "remote" || hostMode === "local-docker") &&
			(connected || connectionState === "connected") &&
			Boolean(connection?.baseUrl));

	useEffect(() => {
		if (!open || !doctorSectionOpen || !canRunDoctor) return;
		void handleRunDoctor();
	}, [open, doctorSectionOpen, canRunDoctor, handleRunDoctor]);

	useEffect(() => {
		if (!open || hostMode !== "local-docker") return;
		setDockerPanelOpen(true);
		void runDockerCheck();
	}, [open, hostMode, runDockerCheck]);

	const matchedSavedRemote =
		hostMode === "remote" && connection?.baseUrl
			? (findMatchingSavedRemoteHost(savedRemoteHosts, connection.baseUrl) ?? null)
			: null;
	const orphanedActiveConnection =
		hostMode === "remote" && connection !== null && matchedSavedRemote === null ? connection : null;
	const activeSavedProbe = matchedSavedRemote ? hostHealthById[matchedSavedRemote.id] : undefined;
	const activeSafeModeInfo: BotHostSafeModeInfo | null = useMemo(() => {
		if (hostSafeMode?.active) return hostSafeMode;
		if (activeSavedProbe?.safeMode) {
			return {
				active: true,
				reason: activeSavedProbe.safeModeReason || t("bots.safeMode.title"),
				dbSchemaVersion: activeSavedProbe.dbSchemaVersion ?? null,
				hostSchemaVersion: activeSavedProbe.hostSchemaVersion ?? null,
				recoveryHint: activeSavedProbe.recoveryHint || "",
				enteredAt: Date.now(),
			};
		}
		return null;
	}, [hostSafeMode, activeSavedProbe, t]);

	const resetLocalConnectState = useCallback(() => {
		connectAttemptGenRef.current += 1;
		setPairingBusy(false);
		setConnectingHostId(null);
	}, []);

	const handleRemotePair = async (event: FormEvent) => {
		event.preventDefault();
		if (!remoteUrl.trim() || !pairingCode.trim() || pairingBusy) return;
		const attemptGen = ++connectAttemptGenRef.current;
		setPairingBusy(true);
		setError(null);
		setNotice(null);
		try {
			const trimmedName = remoteName.trim();
			const trimmedDesc = remoteDescription.trim();
			const connectOpts = {
				...(trimmedName ? { name: trimmedName } : {}),
				...(trimmedDesc ? { description: trimmedDesc } : {}),
				...(repairingHostId ? { replaceSavedHostId: repairingHostId } : {}),
			};
			if (Object.keys(connectOpts).length > 0) {
				await connect(remoteUrl, pairingCode, "remote", connectOpts);
			} else {
				await connect(remoteUrl, pairingCode, "remote");
			}
			if (attemptGen !== connectAttemptGenRef.current) return;
			setPairingCode("");
			setRemoteUrl("");
			setRemoteName("");
			setRemoteDescription("");
			setRepairingHostId(null);
			setAddOpen(false);
			setSyncOpen(false);
			setSyncResult(null);
		} catch (err) {
			if (attemptGen !== connectAttemptGenRef.current) return;
			setError(botErrorMessage(err));
		} finally {
			if (attemptGen === connectAttemptGenRef.current) {
				setPairingBusy(false);
			}
		}
	};

	const startEditingHostMeta = (hostId: string, name: string, description: string) => {
		setEditingMetaHostId(hostId);
		setMetaDraftName(name);
		setMetaDraftDesc(description);
	};

	const handleSaveHostMeta = async (event: FormEvent, hostId: string) => {
		event.preventDefault();
		if (savingMeta) return;
		const sessionId = modalSessionRef.current;
		setSavingMeta(true);
		setError(null);
		try {
			if (hostId === "local") {
				updateLocalHostProfile({
					name: metaDraftName.trim(),
					description: metaDraftDesc.trim(),
				});
			} else {
				await updateSavedRemoteHost(hostId, {
					...(metaDraftName.trim() ? { name: metaDraftName.trim() } : {}),
					description: metaDraftDesc.trim() || null,
				});
			}
			if (sessionId === modalSessionRef.current) {
				setEditingMetaHostId(null);
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setSavingMeta(false);
		}
	};

	const handleUpgradeHost = async (item?: SavedRemoteHost) => {
		const sessionId = modalSessionRef.current;
		upgradeCancelledRef.current = false;
		setError(null);
		setNotice(null);
		const resolved = item ?? matchedSavedRemote ?? undefined;
		const res = await upgradeRemoteHost(resolved?.id);
		if (sessionId !== modalSessionRef.current) return;
		if (res.ok) {
			setNotice({ message: res.message });
			runHostHealthProbes(useBotHostStore.getState().savedRemoteHosts);
			return;
		}
		if (res.status === "cancelled" || upgradeCancelledRef.current) {
			return;
		}
		if (res.status === "needs_ssh") {
			setDeployInitialHost(resolved ?? null);
			setDeployModalOpen(true);
			return;
		}
		if (res.status === "safe_mode") {
			runHostHealthProbes(useBotHostStore.getState().savedRemoteHosts);
			setError(res.error || res.message);
			return;
		}
		setError(res.message);
	};

	const handleSwitchToLocal = () => {
		const sessionId = modalSessionRef.current;
		resetLocalConnectState();
		setError(null);
		setNotice(null);
		setSyncOpen(false);
		setSyncResult(null);
		void switchHostMode("local").catch(err => {
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
		});
	};

	const handleDisconnect = () => {
		resetLocalConnectState();
		setError(null);
		setNotice(null);
		setSyncOpen(false);
		setSyncResult(null);
		disconnect();
	};

	const handleRunSync = async () => {
		const sessionId = modalSessionRef.current;
		setError(null);
		setNotice(null);
		setSyncResult(null);
		try {
			const res = await syncLocalBotsToRemote({
				includeWorkspaces,
				includeAgentSeed,
				includeMessages,
				pauseLocalRoutines,
				conflictStrategy: "merge",
			});
			if (sessionId !== modalSessionRef.current) return;
			setSyncResult(res);
		} catch (err) {
			if (sessionId !== modalSessionRef.current) return;
			setError(botErrorMessage(err));
		}
	};

	const handleSyncModelCatalog = async () => {
		const sessionId = modalSessionRef.current;
		setError(null);
		setNotice(null);
		try {
			const res = await syncModelCatalogToRemote({ force: true });
			if (sessionId !== modalSessionRef.current) return;
			if (res) {
				const summary = res.modelsDeferred
					? t("bots.modelSync.syncedDeferred")
					: t("bots.modelSync.done", { count: String(res.modelsCount) });
				const warnings = (res.warnings ?? []).map(w => w.trim()).filter(Boolean);
				setNotice({ message: summary, ...(warnings.length > 0 ? { warnings } : {}) });
			}
		} catch (err) {
			if (sessionId !== modalSessionRef.current) return;
			setError(botErrorMessage(err));
		}
	};

	const handleCopyPairing = () => {
		if (!activePairingCode) return;
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard
				.writeText(activePairingCode)
				.then(() => {
					setCopiedPairingCode(true);
					if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
					copiedTimerRef.current = window.setTimeout(() => setCopiedPairingCode(false), 1800);
				})
				.catch(() => undefined);
		}
	};

	const isLocalActive = hostMode === "local";
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const isLocalDockerActive = hostMode === "local-docker";
	const isLocalDockerConnected = isLocalDockerActive && connectionState === "connected";
	const isRemoteSelected = hostMode === "remote" && connection !== null;
	const isRemoteConnected = isRemoteSelected && connectionState === "connected";
	const canSyncMigration = hasHostCapability("migration-import");
	const canSyncModelCatalog = hasHostCapability("model-catalog-sync");
	const activeUpgradeEval = evaluateHostUpgradeStatus({
		targetAppVersion: desktopAppVersion,
		remoteAppVersion: hostAppVersion,
		hostVersion,
		capabilities: hostBootstrapLoaded ? hostCapabilities : undefined,
		isLive: hostMode !== "local" && connectionState === "connected" && hostBootstrapLoaded,
	});
	const activeHostNeedsUpgrade =
		hostMode !== "local" && connectionState === "connected" && hostBootstrapLoaded && activeUpgradeEval.needsUpgrade;
	const remoteActionBusy = migratingToRemote || remoteDeploying || remoteUpgradingHostId !== null;
	const dockerBusy = dockerStarting || dockerStopping;
	const showLegacyHostBanner =
		hostMode !== "local" &&
		connectionState === "connected" &&
		hostBootstrapLoaded &&
		!hasHostCapability("smart-auto");
	const showMcpSection =
		hostMode === "local" || ((isRemoteConnected || isLocalDockerConnected) && hasHostCapability("mcp-server"));
	const rawMcpEndpointUrl = mcpStatus?.endpointUrl?.trim() ?? "";
	const normalizedConnectionBaseUrl = connection?.baseUrl?.trim().replace(/\/+$/, "") ?? "";
	const mcpEndpointUrl =
		rawMcpEndpointUrl.startsWith("/") && normalizedConnectionBaseUrl
			? `${normalizedConnectionBaseUrl}${rawMcpEndpointUrl}`
			: rawMcpEndpointUrl ||
				(hostMode !== "local" && normalizedConnectionBaseUrl
					? `${normalizedConnectionBaseUrl}/mcp`
					: mcpStatus?.port
						? `http://127.0.0.1:${mcpStatus.port}/mcp`
						: "http://127.0.0.1:18791/mcp");
	const mcpConfigSnippet = useMemo(() => {
		if (!createdMcpResult) return "";
		return buildMcpClientSnippet(mcpCreatedSnippetClient, mcpEndpointUrl, createdMcpResult.token);
	}, [createdMcpResult, mcpCreatedSnippetClient, mcpEndpointUrl]);

	const copyMcpText = useCallback((field: string, text: string) => {
		if (!text) return;
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard
				.writeText(text)
				.then(() => {
					setMcpCopiedField(field);
					if (mcpCopiedTimerRef.current !== null) window.clearTimeout(mcpCopiedTimerRef.current);
					mcpCopiedTimerRef.current = window.setTimeout(() => setMcpCopiedField(null), 1800);
				})
				.catch(() => undefined);
		}
	}, []);

	const handleToggleMcpEnabled = async () => {
		if (mcpToggling || mcpLoading || !mcpStatus) return;
		const sessionId = modalSessionRef.current;
		setMcpToggling(true);
		setMcpPortError(null);
		try {
			await setMcpEnabled(!mcpStatus.enabled);
		} finally {
			if (sessionId === modalSessionRef.current) setMcpToggling(false);
		}
	};

	const handleApplyLocalMcpPort = async () => {
		if (hostMode !== "local" || mcpPortApplying || mcpLoading || !mcpStatus) return;
		const parsed = Number.parseInt(mcpLocalPortInput.trim(), 10);
		if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
			setMcpPortError(t("bots.mcp.invalidPort"));
			return;
		}
		const sessionId = modalSessionRef.current;
		setMcpPortApplying(true);
		setMcpPortError(null);
		try {
			await setMcpEnabled(mcpStatus.enabled, parsed);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setMcpPortError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setMcpPortApplying(false);
		}
	};

	const handleToggleMcpAction = (action: BotMcpGrantAction) => {
		setMcpSelectedActions(prev => (prev.includes(action) ? prev.filter(item => item !== action) : [...prev, action]));
	};

	const handleCreateMcpGrant = async (event: FormEvent) => {
		event.preventDefault();
		const trimmedName = mcpGrantName.trim();
		const resolvedBots = mcpAllowedBotIds.length > 0 ? mcpAllowedBotIds : [];
		if (!trimmedName || mcpSelectedActions.length === 0 || resolvedBots.length === 0 || mcpSubmitting) return;
		const parsedRate = Number.parseInt(mcpRateLimit, 10);
		const rateLimitPerHour = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 30;
		const parsedConcurrent = Number.parseInt(mcpMaxConcurrent, 10);
		const maxConcurrent = Number.isFinite(parsedConcurrent) && parsedConcurrent >= 1 ? parsedConcurrent : 2;
		const trimmedBudget = mcpDailyBudget.trim();
		let dailyBudgetUsd: number | null = null;
		if (trimmedBudget !== "") {
			const parsedBudget = Number.parseFloat(trimmedBudget);
			if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
				setMcpFormError(t("bots.mcp.dailyBudgetInvalid"));
				return;
			}
			dailyBudgetUsd = parsedBudget;
		}
		const sessionId = modalSessionRef.current;
		setMcpSubmitting(true);
		setMcpFormError(null);
		try {
			const result = await createMcpGrant({
				name: trimmedName,
				allowedActions: [...mcpSelectedActions],
				allowedBotIds: resolvedBots.includes("*") ? ["*"] : [...resolvedBots],
				rateLimitPerHour,
				maxConcurrent,
				dailyBudgetUsd,
			});
			if (sessionId !== modalSessionRef.current) return;
			if (result) {
				setCreatedMcpResult(result);
				setMcpCreatedSnippetClient("omp");
				setMcpGrantName("");
				setMcpMaxConcurrent("2");
				setMcpDailyBudget("");
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setMcpFormError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setMcpSubmitting(false);
		}
	};

	const startEditingMcpGrant = (grant: BotMcpGrantPublic) => {
		setEditingMcpGrantId(grant.id);
		setEditMcpName(grant.name);
		setEditMcpActions([...grant.allowedActions]);
		setEditMcpBotIds(grant.allowedBotIds.length > 0 ? [...grant.allowedBotIds] : ["*"]);
		setEditMcpRateLimit(String(grant.rateLimitPerHour));
		setEditMcpMaxConcurrent(String(grant.maxConcurrent));
		setEditMcpDailyBudget(grant.dailyBudgetUsd !== null ? String(grant.dailyBudgetUsd) : "");
		setMcpFormError(null);
	};

	const handleUpdateMcpGrant = async (event: FormEvent, grantId: string) => {
		event.preventDefault();
		const trimmedName = editMcpName.trim();
		if (!trimmedName || editMcpActions.length === 0 || editMcpBotIds.length === 0 || mcpUpdatingGrantId) return;
		const parsedRate = Number.parseInt(editMcpRateLimit, 10);
		const rateLimitPerHour = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 30;
		const parsedConcurrent = Number.parseInt(editMcpMaxConcurrent, 10);
		const maxConcurrent = Number.isFinite(parsedConcurrent) && parsedConcurrent >= 1 ? parsedConcurrent : 2;
		const trimmedBudget = editMcpDailyBudget.trim();
		let dailyBudgetUsd: number | null = null;
		if (trimmedBudget !== "") {
			const parsedBudget = Number.parseFloat(trimmedBudget);
			if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
				setMcpFormError(t("bots.mcp.dailyBudgetInvalid"));
				return;
			}
			dailyBudgetUsd = parsedBudget;
		}
		const sessionId = modalSessionRef.current;
		setMcpUpdatingGrantId(grantId);
		setMcpFormError(null);
		try {
			const updated = await updateMcpGrant(grantId, {
				name: trimmedName,
				allowedActions: [...editMcpActions],
				allowedBotIds: editMcpBotIds.includes("*") ? ["*"] : [...editMcpBotIds],
				rateLimitPerHour,
				maxConcurrent,
				dailyBudgetUsd,
			});
			if (sessionId === modalSessionRef.current && updated) {
				setEditingMcpGrantId(null);
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setMcpFormError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setMcpUpdatingGrantId(null);
		}
	};

	const fetchMcpGrantLogs = async (grantId: string) => {
		const sessionId = modalSessionRef.current;
		setMcpLogsLoadingByGrantId(prev => ({ ...prev, [grantId]: true }));
		setMcpLogsErrorByGrantId(prev => ({ ...prev, [grantId]: null }));
		try {
			const logs = await listMcpGrantLogs(grantId, 50);
			if (sessionId === modalSessionRef.current) {
				setMcpLogsByGrantId(prev => ({ ...prev, [grantId]: logs }));
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) {
				setMcpLogsErrorByGrantId(prev => ({ ...prev, [grantId]: botErrorMessage(err) }));
			}
		} finally {
			if (sessionId === modalSessionRef.current) {
				setMcpLogsLoadingByGrantId(prev => ({ ...prev, [grantId]: false }));
			}
		}
	};

	const handleToggleMcpGrantLogs = (grantId: string) => {
		const nextOpen = !expandedMcpLogsByGrantId[grantId];
		setExpandedMcpLogsByGrantId(prev => ({ ...prev, [grantId]: nextOpen }));
		if (nextOpen) {
			void fetchMcpGrantLogs(grantId);
		}
	};

	const handleSaveSpendCaps = async (event: FormEvent) => {
		event.preventDefault();
		if (spendCapsSaving || isRemoteDisconnected) return;
		const parseCap = (raw: string): { ok: true; value: number | null } | { ok: false; reason: "min" | "nan" } => {
			const trimmed = raw.trim();
			if (!trimmed) return { ok: true, value: null };
			const parsed = Number(trimmed);
			if (!Number.isFinite(parsed)) return { ok: false, reason: "nan" };
			const rounded = Math.round(parsed * 100) / 100;
			if (rounded < 0.01) return { ok: false, reason: "min" };
			return { ok: true, value: rounded };
		};
		const dailyCheck = parseCap(dailyCapDraft);
		const monthlyCheck = parseCap(monthlyCapDraft);
		if (!dailyCheck.ok || !monthlyCheck.ok) {
			const isMinErr =
				(!dailyCheck.ok && dailyCheck.reason === "min") || (!monthlyCheck.ok && monthlyCheck.reason === "min");
			setSpendCapsError(isMinErr ? t("bots.spendCap.minError") : t("bots.spendCaps.invalidNumber"));
			return;
		}
		const rawThresholds = thresholdsDraft
			.split(/[,\s]+/)
			.map(part => part.trim())
			.filter(Boolean);
		let parsedThresholds: number[] | undefined;
		if (rawThresholds.length > 0) {
			const nums: number[] = [];
			for (const entry of rawThresholds) {
				const n = Number(entry);
				if (!Number.isFinite(n) || n < 1 || n > 100) {
					setSpendCapsError(t("bots.spendCaps.invalidThresholds"));
					return;
				}
				nums.push(Math.round(n));
			}
			parsedThresholds = [...new Set(nums)].sort((a, b) => a - b);
		}
		const sessionId = modalSessionRef.current;
		setSpendCapsSaving(true);
		setSpendCapsSaved(false);
		setSpendCapsError(null);
		try {
			await updateWorkspaceSettings({
				dailySpendCapUsd: dailyCheck.value,
				monthlySpendCapUsd: monthlyCheck.value,
				...(parsedThresholds ? { budgetAlertThresholds: parsedThresholds } : {}),
			});
			if (sessionId !== modalSessionRef.current) return;
			spendCapsDirtyRef.current = false;
			setSpendCapsSaved(true);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setSpendCapsError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setSpendCapsSaving(false);
		}
	};

	const handleExportMigrationBundle = async () => {
		if (bundleExporting || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setBundleExporting(true);
		setBundleError(null);
		setBundleExportSummary(null);
		try {
			const bundle = await exportMigrationBundle({
				includeWorkspaces: bundleIncludeWorkspaces,
				includeAgentSeed: bundleIncludeAgentSeed,
				includeMessages: bundleIncludeMessages,
			});
			if (sessionId !== modalSessionRef.current) return;
			const jsonText = serializeMigrationBundle(bundle);
			const hostSlug = hostMode === "local" ? "local" : hostMode === "local-docker" ? "docker" : "remote";
			const dateSlug = new Date().toISOString().slice(0, 10);
			triggerJsonDownload(`omp-bots-${hostSlug}-${dateSlug}.json`, jsonText);
			const summary = summarizeMigrationBundle(bundle);
			setBundleExportSummary(
				t("bots.migration.exportDone", {
					bots: String(summary.bots),
					groups: String(summary.groups),
					routines: String(summary.routines),
					memories: String(summary.memories),
				}),
			);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setBundleError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setBundleExporting(false);
		}
	};

	const handleSelectMigrationFile = async (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file) return;
		const sessionId = modalSessionRef.current;
		setBundleError(null);
		setBundleImportResult(null);
		try {
			const text = typeof file.text === "function" ? await file.text() : await new Response(file).text();
			if (sessionId !== modalSessionRef.current) return;
			const parsed = parseMigrationBundleJson(text);
			if (!parsed.ok) {
				setParsedImportBundle(null);
				setBundleError(parsed.error);
				return;
			}
			setParsedImportBundle({ bundle: parsed.bundle, fileName: file.name, warnings: parsed.warnings });
		} catch (err) {
			if (sessionId === modalSessionRef.current) {
				setParsedImportBundle(null);
				setBundleError(botErrorMessage(err));
			}
		}
	};

	const handleImportMigrationBundle = async () => {
		if (!parsedImportBundle || bundleImporting || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setBundleImporting(true);
		setBundleError(null);
		setBundleImportResult(null);
		try {
			const res = await importMigrationBundle(parsedImportBundle.bundle, {
				conflictStrategy: bundleConflictStrategy,
				includeWorkspaces: bundleIncludeWorkspaces,
				includeAgentSeed: bundleIncludeAgentSeed,
				includeMessages: bundleIncludeMessages,
			});
			if (sessionId !== modalSessionRef.current) return;
			setBundleImportResult(res);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setBundleError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setBundleImporting(false);
		}
	};

	const handleSaveVaultSecret = async (event: FormEvent) => {
		event.preventDefault();
		const normalizedKey = vaultKeyName.trim().toUpperCase();
		if (!normalizedKey || !vaultValue || vaultSaving) return;
		const sessionId = modalSessionRef.current;
		setVaultSaving(true);
		setVaultError(null);
		try {
			const parsedOrigins = parseChatIds(vaultAllowedOrigins);
			const meta: SetVaultSecretMeta = {
				kind: vaultKind,
				...(vaultDescription.trim() ? { description: vaultDescription.trim() } : {}),
				...(vaultKind === "login" && vaultUsername.trim() ? { username: vaultUsername.trim() } : {}),
				...(parsedOrigins.length > 0 ? { allowedOrigins: parsedOrigins } : {}),
				...(vaultKind === "login" && vaultTotpSecret.trim() ? { totpSecret: vaultTotpSecret.trim() } : {}),
			};
			const saved = await setVaultSecret(normalizedKey, vaultValue, meta);
			if (sessionId !== modalSessionRef.current) return;
			if (saved) {
				setVaultSecrets(prev => [...prev.filter(item => item.keyName !== saved.keyName), saved]);
			} else {
				const refreshed = await listVaultSecrets().catch(() => null);
				if (sessionId === modalSessionRef.current && refreshed) setVaultSecrets(refreshed);
			}
			setVaultKeyName("");
			setVaultValue("");
			setVaultUsername("");
			setVaultAllowedOrigins("");
			setVaultTotpSecret("");
			setVaultDescription("");
		} catch (err) {
			if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setVaultSaving(false);
		}
	};

	const handleDeleteVaultSecret = async (keyName: string) => {
		if (vaultDeletingKey) return;
		const sessionId = modalSessionRef.current;
		setVaultDeletingKey(keyName);
		setVaultError(null);
		try {
			const deleted = await deleteVaultSecret(keyName);
			if (sessionId === modalSessionRef.current && deleted) {
				setVaultSecrets(prev => prev.filter(item => item.keyName !== keyName));
				if (editingVaultKey === keyName) setEditingVaultKey(null);
				setDeleteVaultTarget(null);
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setVaultDeletingKey(null);
		}
	};

	const startEditingVaultSecret = (secret: BotVaultSecretMeta) => {
		setEditingVaultKey(secret.keyName);
		setEditVaultKind(secret.kind ?? "api_key");
		setEditVaultScope(secret.scope?.trim() || "global");
		setEditVaultUsername(secret.username ?? "");
		setEditVaultAllowedOrigins((secret.allowedOrigins ?? []).join(", "));
		setEditVaultTotpSecret("");
		setEditVaultDescription(secret.description ?? "");
		setVaultError(null);
	};

	const handleUpdateVaultSecretMeta = async (event: FormEvent, keyName: string) => {
		event.preventDefault();
		if (vaultUpdatingKey) return;
		const sessionId = modalSessionRef.current;
		setVaultUpdatingKey(keyName);
		setVaultError(null);
		try {
			const parsedOrigins = parseChatIds(editVaultAllowedOrigins);
			const trimmedDesc = editVaultDescription.trim();
			const trimmedUser = editVaultUsername.trim();
			const trimmedTotp = editVaultTotpSecret.trim();
			const patch: BotVaultSecretMetaPatch = {
				kind: editVaultKind,
				scope: editVaultScope || "global",
				description: trimmedDesc,
				label: trimmedDesc,
				...(editVaultKind === "login" ? { username: trimmedUser || null } : { username: null }),
				allowedOrigins: editVaultKind === "login" || editVaultKind === "totp" ? parsedOrigins : [],
				...(editVaultKind === "login" && trimmedTotp ? { totpSecret: trimmedTotp } : {}),
			};
			const updated = await updateVaultSecretMeta(keyName, patch);
			if (sessionId !== modalSessionRef.current) return;
			if (updated) {
				setVaultSecrets(prev => prev.map(item => (item.keyName === updated.keyName ? updated : item)));
			} else {
				const refreshed = await listVaultSecrets().catch(() => null);
				if (sessionId === modalSessionRef.current && refreshed) setVaultSecrets(refreshed);
			}
			setEditingVaultKey(null);
			setEditVaultTotpSecret("");
		} catch (err) {
			if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setVaultUpdatingKey(null);
		}
	};

	const startConfiguringProvider = (provider: BotExternalVaultProviderStatus) => {
		setEditingProviderId(provider.id);
		setProviderBinaryDraft(provider.binaryPath ?? "");
		setProviderVaultDraft(provider.vault ?? "");
		setProviderTokenDraft("");
		setProviderClearToken(false);
		setProviderFeedback(null);
		setVaultError(null);
	};

	const handleToggleVaultProvider = async (provider: BotExternalVaultProviderStatus) => {
		if (vaultProviderBusyId || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setVaultProviderBusyId(provider.id);
		setVaultError(null);
		setProviderFeedback(null);
		try {
			const config: BotExternalVaultProviderConfig = {
				enabled: !provider.enabled,
				...(provider.binaryPath ? { binaryPath: provider.binaryPath } : {}),
				...(provider.vault ? { vault: provider.vault } : {}),
			};
			const updated = await setExternalVaultProvider(provider.id, config);
			if (sessionId !== modalSessionRef.current) return;
			setVaultProviders(prev =>
				prev.some(item => item.id === updated.id)
					? prev.map(item => (item.id === updated.id ? updated : item))
					: [...prev, updated],
			);
			setProviderFeedback(
				updated.enabled && !updated.available
					? { tone: "warning", message: t("bots.vault.enabledUnavailable") }
					: { tone: "success", message: t("bots.vault.providerSaved") },
			);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setVaultProviderBusyId(null);
		}
	};

	const handleSaveVaultProviderConfig = async (event: FormEvent, provider: BotExternalVaultProviderStatus) => {
		event.preventDefault();
		if (vaultProviderBusyId || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setVaultProviderBusyId(provider.id);
		setVaultError(null);
		setProviderFeedback(null);
		try {
			const trimmedBinary = providerBinaryDraft.trim();
			const trimmedVault = providerVaultDraft.trim();
			const trimmedToken = providerTokenDraft.trim();
			const tokenPatch = trimmedToken
				? provider.id === "1password"
					? { serviceAccountToken: trimmedToken }
					: { sessionToken: trimmedToken }
				: providerClearToken
					? provider.id === "1password"
						? { serviceAccountToken: null }
						: { sessionToken: null }
					: {};
			const config: BotExternalVaultProviderConfig = {
				enabled: provider.enabled,
				binaryPath: trimmedBinary || null,
				...(provider.id === "1password" ? { vault: trimmedVault || null } : {}),
				...tokenPatch,
			};
			const updated = await setExternalVaultProvider(provider.id, config);
			if (sessionId !== modalSessionRef.current) return;
			setVaultProviders(prev =>
				prev.some(item => item.id === updated.id)
					? prev.map(item => (item.id === updated.id ? updated : item))
					: [...prev, updated],
			);
			setEditingProviderId(null);
			setProviderTokenDraft("");
			setProviderClearToken(false);
			setProviderFeedback(
				updated.enabled && !updated.available
					? { tone: "warning", message: t("bots.vault.enabledUnavailable") }
					: { tone: "success", message: t("bots.vault.providerSaved") },
			);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setVaultProviderBusyId(null);
		}
	};

	const copyAccessText = useCallback((field: "pairing" | "rotated", text: string) => {
		if (!text) return;
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			void navigator.clipboard
				.writeText(text)
				.then(() => {
					setAccessCopiedField(field);
					if (accessCopiedTimerRef.current !== null) window.clearTimeout(accessCopiedTimerRef.current);
					accessCopiedTimerRef.current = window.setTimeout(() => setAccessCopiedField(null), 1800);
				})
				.catch(() => undefined);
		}
	}, []);

	const handleRegenerateHostPairingCode = async () => {
		if (regeneratingPairing) return;
		const sessionId = modalSessionRef.current;
		setRegeneratingPairing(true);
		setAccessError(null);
		try {
			const next = await regenerateHostPairingCode();
			if (sessionId !== modalSessionRef.current) return;
			if (next) setHostPairingInfo(next);
			setConfirmRegeneratePairing(false);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setAccessError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setRegeneratingPairing(false);
		}
	};

	const handleRotateHostToken = async (tok: BotHostApiTokenInfo) => {
		if (rotatingTokenId) return;
		const sessionId = modalSessionRef.current;
		const isCurrent = tok.id === currentTokenId;
		setRotatingTokenId(tok.id);
		setAccessError(null);
		try {
			const rotated = await rotateHostToken(tok.id, { isCurrentToken: isCurrent });
			if (sessionId !== modalSessionRef.current) return;
			if (rotated) {
				setRotatedTokenResult({ result: rotated, isCurrent });
				const refreshed = await listHostTokens().catch(() => null);
				if (sessionId === modalSessionRef.current && refreshed) {
					setHostTokens(refreshed.tokens);
					setCurrentTokenId(refreshed.currentTokenId);
				}
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setAccessError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setRotatingTokenId(null);
		}
	};

	const handleConfirmRevokeHostToken = async () => {
		if (!revokeTokenTarget || revokingTokenId) return;
		const sessionId = modalSessionRef.current;
		const target = revokeTokenTarget;
		const isCurrent = target.id === currentTokenId;
		setRevokingTokenId(target.id);
		setAccessError(null);
		try {
			const ok = await revokeHostToken(target.id, { isCurrentToken: isCurrent });
			if (sessionId !== modalSessionRef.current) return;
			if (ok) {
				setRevokeTokenTarget(null);
				if (!isCurrent) {
					setHostTokens(prev =>
						prev.map(item => (item.id === target.id ? { ...item, revokedAt: Date.now() } : item)),
					);
				}
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setAccessError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setRevokingTokenId(null);
		}
	};

	const handleRevokeMcpGrant = async (grantId: string) => {
		if (mcpBusyGrantId) return;
		const sessionId = modalSessionRef.current;
		setMcpBusyGrantId(grantId);
		setMcpFormError(null);
		try {
			await revokeMcpGrant(grantId);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setMcpFormError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setMcpBusyGrantId(null);
		}
	};

	const handleDeleteMcpGrant = async (grantId: string) => {
		if (mcpBusyGrantId) return;
		const sessionId = modalSessionRef.current;
		setMcpBusyGrantId(grantId);
		try {
			const deleted = await deleteMcpGrant(grantId);
			if (sessionId === modalSessionRef.current && deleted && createdMcpResult?.grant.id === grantId) {
				setCreatedMcpResult(null);
			}
		} finally {
			if (sessionId === modalSessionRef.current) setMcpBusyGrantId(null);
		}
	};

	const formatMcpActionLabel = (action: BotMcpGrantAction): string => {
		if (MCP_GRANT_ACTIONS.includes(action)) {
			return t(`bots.mcp.action.${action}`);
		}
		return action;
	};

	const formatMcpBotScope = (allowedBotIds: readonly string[]): string => {
		if (allowedBotIds.length === 0 || allowedBotIds.includes("*")) {
			return t("bots.mcp.allBots");
		}
		return allowedBotIds.map(id => bots.find(b => b.id === id)?.name || id).join(", ");
	};

	const renderVersionBadge = (
		evalResult: HostUpgradeEvaluation,
		gitCommit: string | null | undefined,
		isLive: boolean,
	) => {
		const formattedVersion = formatHostVersionLabel(evalResult.remoteAppVersion);
		const commitSuffix = gitCommit ? ` (${gitCommit})` : "";
		if (formattedVersion) {
			const title = evalResult.needsUpgrade
				? `${t("bots.hostUpgrade.upgradeTo", { version: evalResult.targetAppVersion })}${commitSuffix}`
				: evalResult.isAheadOfDesktop
					? `${t("bots.hostUpgrade.aheadOfDesktop", {
							remote: evalResult.remoteAppVersion ?? "",
							desktop: evalResult.targetAppVersion,
						})}${commitSuffix}`
					: `${t("bots.hostUpgrade.upToDateTitle", { version: evalResult.remoteAppVersion ?? "" })}${commitSuffix}`;
			return (
				<span
					data-host-version-badge=""
					title={title}
					className={cx(
						"shrink-0 rounded px-1.5 py-0.5 font-mono text-omp-xxs font-medium",
						evalResult.needsUpgrade
							? "bg-(--omp-warning-dim) text-(--omp-warning)"
							: "bg-(--omp-surface-subtle) text-(--omp-muted)",
					)}
				>
					{formattedVersion}
				</span>
			);
		}
		if (isLive && evalResult.needsUpgrade) {
			return (
				<span
					data-host-version-badge=""
					title={t("bots.hostUpgrade.versionUnknown", { version: evalResult.targetAppVersion })}
					className="shrink-0 rounded bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
				>
					{t("bots.hostUpgrade.updateAvailable")}
				</span>
			);
		}
		return null;
	};

	const configuredChannels = executiveSettings?.messagingChannels ?? [];
	const statusByChannelId = useMemo(() => {
		const map = new Map<string, BotChannelStatusItem>();
		for (const item of channelStatuses) map.set(item.id, item);
		return map;
	}, [channelStatuses]);
	const parsedNewAllowedChatIds = useMemo(() => parseChatIds(newAllowedChatIds), [newAllowedChatIds]);
	const parsedNewAllowedChannels = useMemo(() => parseChatIds(newAllowedChannelIds), [newAllowedChannelIds]);
	const parsedNewAllowedUsers = useMemo(() => parseChatIds(newAllowedUserIds), [newAllowedUserIds]);
	const hasNewTwoWayAllowlist = parsedNewAllowedChannels.length > 0 || parsedNewAllowedUsers.length > 0;
	const newChannelEffectiveMode: MessagingChannelMode = useMemo(() => {
		const supported = getTwoWayModeForKind(newChannelKind);
		return supported && newChannelMode === supported ? supported : "webhook";
	}, [newChannelKind, newChannelMode]);
	const canSubmitChannel = useMemo(() => {
		if (channelSaving || isRemoteDisconnected) return false;
		if (newChannelKind === "telegram") {
			return Boolean(newBotToken.trim()) && parsedNewAllowedChatIds.length > 0;
		}
		if (newChannelKind === "slack" && newChannelEffectiveMode === "socket") {
			return Boolean(newAppToken.trim()) && Boolean(newBotToken.trim()) && hasNewTwoWayAllowlist;
		}
		if (newChannelKind === "discord" && newChannelEffectiveMode === "gateway") {
			return Boolean(newBotToken.trim()) && hasNewTwoWayAllowlist;
		}
		if (newChannelKind === "feishu" && newChannelEffectiveMode === "ws") {
			return Boolean(newAppId.trim()) && Boolean(newAppSecret.trim()) && hasNewTwoWayAllowlist;
		}
		return Boolean(newWebhookUrl.trim());
	}, [
		channelSaving,
		isRemoteDisconnected,
		newChannelKind,
		newChannelEffectiveMode,
		newBotToken,
		newAppToken,
		newAppId,
		newAppSecret,
		parsedNewAllowedChatIds,
		hasNewTwoWayAllowlist,
		newWebhookUrl,
	]);

	const canSubmitEditedChannel = useCallback(
		(channel: MessagingChannelConfig) => {
			if (channelSaving || isRemoteDisconnected) return false;
			if (channel.kind === "telegram") {
				const hasToken = Boolean(editBotToken.trim() || channel.botTokenConfigured);
				return hasToken && parseChatIds(editAllowedChatIds).length > 0;
			}
			const supported = getTwoWayModeForKind(channel.kind);
			const effectiveMode: MessagingChannelMode = supported && editChannelMode === supported ? supported : "webhook";
			const hasEditTwoWayAllowlist =
				parseChatIds(editAllowedChannelIds).length > 0 || parseChatIds(editAllowedUserIds).length > 0;
			if (channel.kind === "slack" && effectiveMode === "socket") {
				const hasApp = Boolean(editAppToken.trim() || channel.appTokenConfigured);
				const hasBot = Boolean(editBotToken.trim() || channel.botTokenConfigured);
				return hasApp && hasBot && hasEditTwoWayAllowlist;
			}
			if (channel.kind === "discord" && effectiveMode === "gateway") {
				return Boolean(editBotToken.trim() || channel.botTokenConfigured) && hasEditTwoWayAllowlist;
			}
			if (channel.kind === "feishu" && effectiveMode === "ws") {
				const hasSecret = Boolean(editAppSecret.trim() || channel.appSecretConfigured);
				return Boolean(editAppId.trim()) && hasSecret && hasEditTwoWayAllowlist;
			}
			return Boolean(editWebhookUrl.trim());
		},
		[
			channelSaving,
			isRemoteDisconnected,
			editChannelMode,
			editBotToken,
			editAppToken,
			editAppId,
			editAppSecret,
			editAllowedChatIds,
			editAllowedChannelIds,
			editAllowedUserIds,
			editWebhookUrl,
		],
	);

	const handleLinkCompanion = async () => {
		const targetHostId = selectedCompanionHostId || savedRemoteHosts[0]?.id || "";
		if (!targetHostId || linkingCompanion) return;
		const sessionId = modalSessionRef.current;
		setLinkingCompanion(true);
		setCompanionFeedback(null);
		setError(null);
		try {
			const res = await linkCompanionToSavedHost(targetHostId);
			if (sessionId !== modalSessionRef.current) return;
			if (res.ok) {
				const targetHost = savedRemoteHosts.find(host => host.id === targetHostId);
				const friendlyTarget =
					targetHost?.name?.trim() ||
					resolveRemoteUrlDisplayName(res.remoteUrl, savedRemoteHosts, res.remoteUrl || "");
				setCompanionFeedback({
					ok: true,
					message: t("bots.executive.companion.linked", {
						url: friendlyTarget,
					}),
				});
			} else {
				setCompanionFeedback({ ok: false, message: res.error || t("common.unknownError") });
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) {
				setCompanionFeedback({ ok: false, message: botErrorMessage(err) });
			}
		} finally {
			if (sessionId === modalSessionRef.current) setLinkingCompanion(false);
		}
	};

	const handleDisconnectCompanion = async (targetRemoteUrl?: string) => {
		if (disconnectingCompanion) return;
		const sessionId = modalSessionRef.current;
		setDisconnectingCompanion(true);
		setCompanionFeedback(null);
		setError(null);
		try {
			await disconnectCompanionBridge(targetRemoteUrl);
			if (sessionId !== modalSessionRef.current) return;
			if (hostMode === "local") {
				await loadCompanionNodes().catch(() => undefined);
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setDisconnectingCompanion(false);
		}
	};

	const handleSyncCompanionNow = async () => {
		if (syncingCompanion) return;
		const sessionId = modalSessionRef.current;
		setSyncingCompanion(true);
		setCompanionFeedback(null);
		setError(null);
		try {
			const res = await syncCompanionNow();
			if (sessionId !== modalSessionRef.current) return;
			if (res.ok) {
				const detail =
					res.message?.trim() ||
					(typeof res.memoriesSynced === "number" || typeof res.openLoopsSynced === "number"
						? t("bots.executive.companion.syncDone", {
								memories: res.memoriesSynced ?? 0,
								loops: res.openLoopsSynced ?? 0,
							})
						: t("bots.executive.companion.syncComplete"));
				setCompanionFeedback({ ok: true, message: detail });
				void refreshCompanionLocalStatus().catch(() => undefined);
			} else {
				setCompanionFeedback({
					ok: false,
					message: res.error || res.message || t("common.unknownError"),
				});
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) {
				setCompanionFeedback({ ok: false, message: botErrorMessage(err) });
			}
		} finally {
			if (sessionId === modalSessionRef.current) setSyncingCompanion(false);
		}
	};

	const handleToggleChannel = async (channel: MessagingChannelConfig) => {
		if (channelSaving || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setChannelError(null);
		try {
			const nextChannels: MessagingChannelConfig[] = configuredChannels.map(item =>
				item.id === channel.id ? { ...item, enabled: !item.enabled } : item,
			);
			await updateExecutiveSettings({ messagingChannels: nextChannels });
			if (sessionId === modalSessionRef.current) void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setChannelError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const handleDeleteChannel = async (channelId: string) => {
		if (channelSaving || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setChannelError(null);
		try {
			const nextChannels = configuredChannels.filter(item => item.id !== channelId);
			await updateExecutiveSettings({ messagingChannels: nextChannels });
			if (sessionId !== modalSessionRef.current) return;
			if (editingChannelId === channelId) setEditingChannelId(null);
			setChannelFeedbackById(prev => {
				const next = { ...prev };
				delete next[channelId];
				return next;
			});
			void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setChannelError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const startEditingChannel = (channel: MessagingChannelConfig) => {
		const supported = getTwoWayModeForKind(channel.kind);
		setChannelError(null);
		setAddChannelOpen(false);
		setEditingChannelId(channel.id);
		setEditChannelMode(supported && channel.mode === supported ? supported : "webhook");
		setEditChannelName(channel.name);
		setEditBotToken("");
		setEditAppToken("");
		setEditAppId(channel.appId ?? "");
		setEditAppSecret("");
		setEditFeishuDomain(channel.domain === "lark" ? "lark" : "feishu");
		setEditAllowedChatIds(channel.chatId ?? "");
		setEditAllowedChannelIds((channel.allowedChannelIds ?? []).join(", "));
		setEditAllowedUserIds((channel.allowedUserIds ?? []).join(", "));
		setEditDiscordIntents(typeof channel.intents === "number" ? String(channel.intents) : "");
		setEditWebhookUrl(channel.webhookUrl ?? "");
		setEditSigningSecret("");
		setEditChannelBotIds(Array.isArray(channel.botIds) ? [...channel.botIds] : []);
		setEditChannelEventTypes(Array.isArray(channel.eventTypes) ? [...channel.eventTypes] : []);
		setEditChannelMinTier(channel.minTier ?? "");
	};

	const handleSaveEditedChannel = async (event: FormEvent, channel: MessagingChannelConfig) => {
		event.preventDefault();
		if (!canSubmitEditedChannel(channel)) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setChannelError(null);
		try {
			const kindLabel = t(`bots.executive.channels.kind.${channel.kind}`);
			const allowedChatIds = parseChatIds(editAllowedChatIds);
			const allowedChannelIds = parseChatIds(editAllowedChannelIds);
			const allowedUserIds = parseChatIds(editAllowedUserIds);
			const parsedIntents = Number.parseInt(editDiscordIntents.trim(), 10);
			const intentsValue: number | null =
				editDiscordIntents.trim() !== "" && Number.isFinite(parsedIntents) && parsedIntents >= 0
					? parsedIntents
					: null;
			const supportedTwoWay = getTwoWayModeForKind(channel.kind);
			const effectiveMode: MessagingChannelMode =
				supportedTwoWay && editChannelMode === supportedTwoWay ? supportedTwoWay : "webhook";
			const routingPatch: Pick<MessagingChannelConfigPatch, "botIds" | "eventTypes" | "minTier"> = {
				botIds: [...editChannelBotIds],
				eventTypes: [...editChannelEventTypes],
				minTier: editChannelMinTier || null,
			};
			const nextChannels: MessagingChannelWriteConfig[] = configuredChannels.map(item => {
				if (item.id !== channel.id) return item;
				if (item.kind === "telegram") {
					const trimmedToken = editBotToken.trim();
					return {
						...item,
						...routingPatch,
						name: editChannelName.trim() || kindLabel,
						...(trimmedToken ? { botToken: trimmedToken, botTokenConfigured: true } : {}),
						chatId: allowedChatIds.join(","),
						allowedChatIds,
						updatedAt: Date.now(),
					};
				}
				if (item.kind === "slack" && effectiveMode === "socket") {
					const trimmedApp = editAppToken.trim();
					const trimmedBot = editBotToken.trim();
					return {
						...item,
						...routingPatch,
						name: editChannelName.trim() || kindLabel,
						mode: "socket",
						...(trimmedApp ? { appToken: trimmedApp, appTokenConfigured: true } : {}),
						...(trimmedBot ? { botToken: trimmedBot, botTokenConfigured: true } : {}),
						allowedChannelIds,
						allowedUserIds,
						allowApprovals: true,
						allowInboundCommands: true,
						updatedAt: Date.now(),
					};
				}
				if (item.kind === "discord" && effectiveMode === "gateway") {
					const trimmedBot = editBotToken.trim();
					return {
						...item,
						...routingPatch,
						name: editChannelName.trim() || kindLabel,
						mode: "gateway",
						...(trimmedBot ? { botToken: trimmedBot, botTokenConfigured: true } : {}),
						intents: intentsValue,
						allowedChannelIds,
						allowedUserIds,
						allowApprovals: true,
						allowInboundCommands: true,
						updatedAt: Date.now(),
					};
				}
				if (item.kind === "feishu" && effectiveMode === "ws") {
					const trimmedSecret = editAppSecret.trim();
					return {
						...item,
						...routingPatch,
						name: editChannelName.trim() || kindLabel,
						mode: "ws",
						domain: editFeishuDomain,
						appId: editAppId.trim(),
						...(trimmedSecret ? { appSecret: trimmedSecret, appSecretConfigured: true } : {}),
						allowedChannelIds,
						allowedUserIds,
						allowApprovals: true,
						allowInboundCommands: true,
						updatedAt: Date.now(),
					};
				}
				const trimmedSecret = editSigningSecret.trim();
				return {
					...item,
					...routingPatch,
					mode: "webhook",
					name: editChannelName.trim() || kindLabel,
					webhookUrl: editWebhookUrl.trim(),
					...(item.kind === "feishu" || item.kind === "webhook"
						? trimmedSecret
							? { signingSecret: trimmedSecret, botTokenConfigured: true }
							: {}
						: {}),
					updatedAt: Date.now(),
				};
			});
			await updateExecutiveSettings({ messagingChannels: nextChannels });
			if (sessionId !== modalSessionRef.current) return;
			setEditingChannelId(null);
			setEditBotToken("");
			setEditAppToken("");
			setEditAppSecret("");
			setEditSigningSecret("");
			void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setChannelError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const handleTestChannel = async (channel: MessagingChannelConfig) => {
		if (testingChannelId) return;
		const sessionId = modalSessionRef.current;
		setTestingChannelId(channel.id);
		setChannelError(null);
		try {
			const payload: ChannelTestPayload = {
				id: channel.id,
				channelId: channel.id,
				kind: channel.kind,
				name: channel.name,
				enabled: channel.enabled,
				...(channel.mode ? { mode: channel.mode } : {}),
				botTokenConfigured: channel.botTokenConfigured,
				...(channel.appTokenConfigured !== undefined ? { appTokenConfigured: channel.appTokenConfigured } : {}),
				...(channel.appId ? { appId: channel.appId } : {}),
				...(channel.appSecretConfigured !== undefined ? { appSecretConfigured: channel.appSecretConfigured } : {}),
				...(channel.domain ? { domain: channel.domain } : {}),
				...(channel.allowedChannelIds ? { allowedChannelIds: channel.allowedChannelIds } : {}),
				...(channel.allowedUserIds ? { allowedUserIds: channel.allowedUserIds } : {}),
				...(typeof channel.intents === "number" ? { intents: channel.intents } : {}),
				chatId: channel.chatId ?? null,
				webhookUrl: channel.webhookUrl ?? null,
			};
			const res = await testMessagingChannel(payload);
			if (sessionId !== modalSessionRef.current) return;
			setChannelFeedbackById(prev => ({
				...prev,
				[channel.id]: res.ok
					? { ok: true, message: res.message?.trim() || t("bots.executive.channels.testSuccess") }
					: {
							ok: false,
							message: t("bots.executive.channels.testFailed", {
								error: res.error || res.message || t("common.unknownError"),
							}),
						},
			}));
			void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) {
				setChannelFeedbackById(prev => ({
					...prev,
					[channel.id]: {
						ok: false,
						message: t("bots.executive.channels.testFailed", { error: botErrorMessage(err) }),
					},
				}));
			}
		} finally {
			if (sessionId === modalSessionRef.current) setTestingChannelId(prev => (prev === channel.id ? null : prev));
		}
	};

	const handleAddChannel = async (event: FormEvent) => {
		event.preventDefault();
		if (!canSubmitChannel) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setChannelError(null);
		try {
			const kindLabel = t(`bots.executive.channels.kind.${newChannelKind}`);
			const channelId = `ch-${newChannelKind}-${Date.now().toString(36)}`;
			const allowedChatIds = parsedNewAllowedChatIds;
			const allowedChannelIds = parseChatIds(newAllowedChannelIds);
			const allowedUserIds = parseChatIds(newAllowedUserIds);
			const parsedIntents = Number.parseInt(newDiscordIntents.trim(), 10);
			const intentsValue =
				newDiscordIntents.trim() !== "" && Number.isFinite(parsedIntents) && parsedIntents >= 0
					? parsedIntents
					: undefined;
			const routingFields: Partial<Pick<MessagingChannelConfig, "botIds" | "eventTypes" | "minTier">> = {
				...(newChannelBotIds.length > 0 ? { botIds: [...newChannelBotIds] } : {}),
				...(newChannelEventTypes.length > 0 ? { eventTypes: [...newChannelEventTypes] } : {}),
				...(newChannelMinTier ? { minTier: newChannelMinTier } : {}),
			};
			let nextEntry: MessagingChannelWriteConfig;
			if (newChannelKind === "telegram") {
				nextEntry = {
					id: channelId,
					kind: "telegram",
					name: newChannelName.trim() || kindLabel,
					enabled: true,
					botToken: newBotToken.trim(),
					botTokenConfigured: true,
					chatId: allowedChatIds.join(","),
					allowedChatIds,
					...routingFields,
					updatedAt: Date.now(),
				};
			} else if (newChannelKind === "slack" && newChannelEffectiveMode === "socket") {
				nextEntry = {
					id: channelId,
					kind: "slack",
					mode: "socket",
					name: newChannelName.trim() || kindLabel,
					enabled: true,
					appToken: newAppToken.trim(),
					appTokenConfigured: true,
					botToken: newBotToken.trim(),
					botTokenConfigured: true,
					...(allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
					...(allowedUserIds.length > 0 ? { allowedUserIds } : {}),
					allowApprovals: true,
					allowInboundCommands: true,
					...routingFields,
					updatedAt: Date.now(),
				};
			} else if (newChannelKind === "discord" && newChannelEffectiveMode === "gateway") {
				nextEntry = {
					id: channelId,
					kind: "discord",
					mode: "gateway",
					name: newChannelName.trim() || kindLabel,
					enabled: true,
					botToken: newBotToken.trim(),
					botTokenConfigured: true,
					...(intentsValue !== undefined ? { intents: intentsValue } : {}),
					...(allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
					...(allowedUserIds.length > 0 ? { allowedUserIds } : {}),
					allowApprovals: true,
					allowInboundCommands: true,
					...routingFields,
					updatedAt: Date.now(),
				};
			} else if (newChannelKind === "feishu" && newChannelEffectiveMode === "ws") {
				nextEntry = {
					id: channelId,
					kind: "feishu",
					mode: "ws",
					domain: newFeishuDomain,
					name: newChannelName.trim() || kindLabel,
					enabled: true,
					appId: newAppId.trim(),
					appSecret: newAppSecret.trim(),
					appSecretConfigured: true,
					...(allowedChannelIds.length > 0 ? { allowedChannelIds } : {}),
					...(allowedUserIds.length > 0 ? { allowedUserIds } : {}),
					allowApprovals: true,
					allowInboundCommands: true,
					...routingFields,
					updatedAt: Date.now(),
				};
			} else {
				nextEntry = {
					id: channelId,
					kind: newChannelKind,
					name: newChannelName.trim() || kindLabel,
					enabled: true,
					webhookUrl: newWebhookUrl.trim(),
					...(newChannelKind === "feishu" || newChannelKind === "webhook"
						? newSigningSecret.trim()
							? { signingSecret: newSigningSecret.trim(), botTokenConfigured: true }
							: {}
						: {}),
					...routingFields,
					updatedAt: Date.now(),
				};
			}
			const nextChannels: MessagingChannelWriteConfig[] = [...configuredChannels, nextEntry];
			await updateExecutiveSettings({ messagingChannels: nextChannels });
			if (sessionId !== modalSessionRef.current) return;
			setNewChannelName("");
			setNewChannelMode("webhook");
			setNewBotToken("");
			setNewAppToken("");
			setNewAppId("");
			setNewAppSecret("");
			setNewFeishuDomain("feishu");
			setNewAllowedChatIds("");
			setNewAllowedChannelIds("");
			setNewAllowedUserIds("");
			setNewDiscordIntents("");
			setNewWebhookUrl("");
			setNewSigningSecret("");
			setNewChannelBotIds([]);
			setNewChannelEventTypes([]);
			setNewChannelMinTier("");
			setAddChannelOpen(false);
			void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setChannelError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const renderSyncSheet = () => (
		<div className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2.5 text-omp-xxs">
			<div className="font-medium text-(--omp-text)">{t("bots.migration.title")}</div>
			<p className="text-(--omp-muted)">{t("bots.migration.desc")}</p>
			<label className="flex cursor-pointer items-center gap-2 text-(--omp-text-secondary)">
				<input
					type="checkbox"
					checked={includeWorkspaces}
					disabled={migratingToRemote}
					onChange={e => setIncludeWorkspaces(e.target.checked)}
					className="accent-(--omp-accent)"
				/>
				<span>{t("bots.migration.includeWorkspaces")}</span>
			</label>
			<label className="flex cursor-pointer items-center gap-2 text-(--omp-text-secondary)">
				<input
					type="checkbox"
					checked={includeAgentSeed}
					disabled={migratingToRemote}
					onChange={e => setIncludeAgentSeed(e.target.checked)}
					className="accent-(--omp-accent)"
				/>
				<span>{t("bots.migration.includeAgentSeed")}</span>
			</label>
			<label className="flex cursor-pointer items-center gap-2 text-(--omp-text-secondary)">
				<input
					type="checkbox"
					checked={includeMessages}
					disabled={migratingToRemote}
					onChange={e => setIncludeMessages(e.target.checked)}
					className="accent-(--omp-accent)"
				/>
				<span>{t("bots.migration.includeMessages")}</span>
			</label>
			<label className="flex cursor-pointer items-center gap-2 text-(--omp-text-secondary)">
				<input
					type="checkbox"
					checked={pauseLocalRoutines}
					disabled={migratingToRemote}
					onChange={e => setPauseLocalRoutines(e.target.checked)}
					className="accent-(--omp-accent)"
				/>
				<span>{t("bots.migration.pauseLocalRoutines")}</span>
			</label>
			{syncResult && (
				<div
					className={cx(
						"flex flex-col gap-1 rounded-md px-2 py-1.5 text-(--omp-text)",
						!syncResult.ok || syncResult.warnings.length > 0
							? "border border-(--omp-warning)/40 bg-(--omp-warning-dim)"
							: "bg-(--omp-success-dim)",
					)}
				>
					<div>
						{t("bots.migration.summary", {
							bots: String(syncResult.botsCreated + syncResult.botsUpdated),
							groups: String(syncResult.groupsSynced),
							routines: String(syncResult.routinesSynced),
							memories: String(syncResult.memoriesSynced),
							workspaces: String(syncResult.workspacesSynced),
						})}
						{syncResult.messagesImported > 0
							? ` ${t("bots.migration.messagesCount", { count: String(syncResult.messagesImported) })}`
							: ""}
					</div>
					{syncResult.warnings.length > 0 && (
						<ul className="list-disc space-y-0.5 pl-4 text-(--omp-text-secondary)">
							{syncResult.warnings.map((w, idx) => (
								<li key={`${idx}-${w}`}>{w}</li>
							))}
						</ul>
					)}
				</div>
			)}
			<div className="flex items-center justify-end gap-2 pt-1">
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={migratingToRemote}
					onClick={() => setSyncOpen(false)}
				>
					{t("common.close")}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="primary"
					disabled={migratingToRemote}
					onClick={() => void handleRunSync()}
				>
					{migratingToRemote && <Spinner size="sm" className="mr-1.5" />}
					{migratingToRemote ? t("bots.migration.syncing") : t("bots.migration.start")}
				</Button>
			</div>
		</div>
	);

	const isDirectEditSshIntent = Boolean(
		initialIntent && typeof initialIntent === "object" && "editSshHostId" in initialIntent,
	);

	return (
		<>
			<Modal open={open && !isDirectEditSshIntent} onClose={onClose} title={t("bots.hostSettings")} size="md">
				<div className="flex flex-col gap-3">
					{error && <BotActionError message={error} onDismiss={() => setError(null)} />}
					{activeSafeModeInfo && (
						<BotSafeModeBanner
							info={activeSafeModeInfo}
							upgrading={remoteUpgradingHostId !== null || remoteDeploying}
							onUpgrade={() => void handleUpgradeHost(matchedSavedRemote ?? undefined)}
						/>
					)}
					{notice && (
						<div
							data-host-settings-notice=""
							className={cx(
								"flex items-start justify-between gap-2 rounded-xl border px-3 py-2 text-omp-xxs text-(--omp-text)",
								notice.warnings && notice.warnings.length > 0
									? "border-(--omp-warning)/40 bg-(--omp-warning-dim)"
									: "border-(--omp-success)/40 bg-(--omp-success-dim)",
							)}
						>
							<div className="min-w-0 flex-1 space-y-1">
								<div>{notice.message}</div>
								{notice.warnings && notice.warnings.length > 0 && (
									<ul
										data-host-settings-notice-warnings=""
										className="list-disc space-y-0.5 pl-4 text-(--omp-text-secondary)"
									>
										{notice.warnings.map((w, idx) => (
											<li key={`${idx}-${w}`}>{w}</li>
										))}
									</ul>
								)}
							</div>
							<button
								type="button"
								aria-label={t("common.close")}
								onClick={() => setNotice(null)}
								className="shrink-0 text-(--omp-muted) hover:text-(--omp-text)"
							>
								×
							</button>
						</div>
					)}

					{/* Live inline SSH upgrade/deploy progress when triggered from HostSettingsModal */}
					{remoteDeploying && !deployModalOpen && (
						<div className="omp-bot-surface-subtle flex flex-col gap-2 p-2.5 text-omp-xxs">
							<div className="flex items-center justify-between gap-2">
								<span className="inline-flex items-center gap-1.5 font-medium text-(--omp-text)">
									<Spinner size="sm" />
									{remoteDeployProgress?.message || t("bots.hostUpgrade.upgrading")}
								</span>
								<div className="flex items-center gap-2">
									<span className="font-mono text-(--omp-muted)">{remoteDeployProgress?.percent ?? 5}%</span>
									<Button
										type="button"
										size="sm"
										variant="ghost"
										onClick={() => {
											upgradeCancelledRef.current = true;
											cancelRemoteUpgrade();
										}}
									>
										{t("common.cancel")}
									</Button>
								</div>
							</div>
							<div
								role="progressbar"
								aria-valuenow={Math.max(0, Math.min(100, remoteDeployProgress?.percent ?? 5))}
								aria-valuemin={0}
								aria-valuemax={100}
								className="h-1.5 overflow-hidden rounded-full bg-(--omp-border-muted)"
							>
								<div
									className="h-full rounded-full bg-(--omp-accent) transition-all duration-300"
									style={{ width: `${Math.max(4, Math.min(100, remoteDeployProgress?.percent ?? 5))}%` }}
								/>
							</div>
							{remoteDeployLogs.length > 0 && (
								<div>
									<button
										type="button"
										onClick={() => setShowFallbackLogs(prev => !prev)}
										className="inline-flex items-center gap-1 text-(--omp-muted) hover:text-(--omp-text)"
									>
										<Terminal size={11} />
										{t("bots.remoteDeploy.logs")} ({remoteDeployLogs.length})
									</button>
									{showFallbackLogs && (
										<pre className="mt-1 max-h-32 overflow-auto rounded-lg bg-(--omp-input-bg) p-2 font-mono text-omp-xxs text-(--omp-text-secondary)">
											{remoteDeployLogs.slice(-30).join("\n")}
										</pre>
									)}
								</div>
							)}
						</div>
					)}

					{/* Live inline in-place upgrade banner with Cancel when waiting for remote restart */}
					{remoteUpgradingHostId !== null && !remoteDeploying && (
						<div className="omp-bot-surface-subtle flex items-center justify-between gap-2 p-2.5 text-omp-xxs">
							<span className="inline-flex items-center gap-1.5 font-medium text-(--omp-text)">
								<Spinner size="sm" />
								{t("bots.hostUpgrade.upgrading")}
							</span>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => {
									upgradeCancelledRef.current = true;
									cancelRemoteUpgrade();
								}}
							>
								{t("common.cancel")}
							</Button>
						</div>
					)}

					{/* 1. Local Machine Row — always clickable as an escape hatch, with editable name & description */}
					<div
						className={cx(
							"flex flex-col gap-2 rounded-xl border p-2.5 transition-colors",
							isLocalActive
								? "border-(--omp-accent) bg-(--omp-accent-dim)"
								: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
						)}
					>
						<div className="flex items-center justify-between gap-2">
							<button
								type="button"
								aria-pressed={isLocalActive}
								onClick={handleSwitchToLocal}
								className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
							>
								<Cpu
									size={15}
									className={cx("shrink-0", isLocalActive ? "text-(--omp-accent)" : "text-(--omp-muted)")}
								/>
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
										<span className="truncate">{localHostProfile.name.trim() || t("bots.mode.local")}</span>
										{isLocalActive && (
											<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-success-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-success)">
												<span className="size-1.5 rounded-full bg-(--omp-success)" />
												{t("bots.hostSwitcher.connected")}
											</span>
										)}
									</div>
									<div className="truncate text-omp-xxs text-(--omp-muted)">
										{localHostProfile.description.trim() || t("bots.mode.localDesc")}
									</div>
								</div>
							</button>
							<button
								type="button"
								data-edit-host-meta="local"
								aria-label={t("bots.hostTree.editMeta")}
								title={t("bots.hostTree.editMeta")}
								onClick={() =>
									editingMetaHostId === "local"
										? setEditingMetaHostId(null)
										: startEditingHostMeta("local", localHostProfile.name, localHostProfile.description)
								}
								className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Pencil size={12} />
							</button>
						</div>
						{editingMetaHostId === "local" && (
							<form
								data-edit-host-meta-form="local"
								onSubmit={event => void handleSaveHostMeta(event, "local")}
								className="flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2"
							>
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
									<Input
										compact
										autoFocus
										maxLength={120}
										label={t("bots.hostTree.nameLabel")}
										value={metaDraftName}
										onChange={event => setMetaDraftName(event.target.value)}
										placeholder={t("bots.hostTree.namePlaceholder")}
									/>
									<Input
										compact
										maxLength={240}
										label={t("bots.hostTree.descLabel")}
										value={metaDraftDesc}
										onChange={event => setMetaDraftDesc(event.target.value)}
										placeholder={t("bots.hostTree.descPlaceholder")}
									/>
								</div>
								<div className="flex items-center justify-end gap-1.5">
									<Button
										type="button"
										size="sm"
										variant="ghost"
										disabled={savingMeta}
										onClick={() => setEditingMetaHostId(null)}
									>
										{t("common.cancel")}
									</Button>
									<Button type="submit" size="sm" variant="primary" disabled={savingMeta}>
										{t("common.save")}
									</Button>
								</div>
							</form>
						)}
					</div>

					{/* Legacy host notice with 1-click upgrade */}
					{showLegacyHostBanner && (
						<div className="flex items-start gap-2 rounded-xl border border-(--omp-warning)/40 bg-(--omp-warning-dim) p-2.5 text-omp-xxs">
							<AlertTriangle size={14} className="mt-0.5 shrink-0 text-(--omp-warning)" />
							<div className="min-w-0 flex-1 space-y-1.5">
								<div className="font-medium text-(--omp-text)">
									{t("bots.legacyHost.title", { version: hostVersion || "1" })}
								</div>
								<p className="leading-snug text-(--omp-text-secondary)">{t("bots.legacyHost.desc")}</p>
								{hostMode === "remote" && (
									<Button
										type="button"
										size="sm"
										variant="secondary"
										disabled={remoteActionBusy}
										onClick={() => void handleUpgradeHost()}
									>
										{remoteUpgradingHostId !== null ? (
											<Spinner size="sm" className="mr-1" />
										) : (
											<ArrowUpCircle size={11} className="mr-1" />
										)}
										{t("bots.legacyHost.upgrade")}
									</Button>
								)}
							</div>
						</div>
					)}

					{/* 2. Saved Remote Hosts List */}
					<div className="omp-bot-surface-subtle flex flex-col gap-2 p-2.5">
						<div className="flex items-center justify-between gap-2">
							<div className="flex items-center gap-1.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
								<Cloud size={12} />
								<span>{t("bots.savedHostsTitle")}</span>
								{savedRemoteHosts.length > 0 && (
									<button
										type="button"
										aria-label={t("common.refresh")}
										title={t("common.refresh")}
										disabled={probingHosts}
										onClick={() => runHostHealthProbes(savedRemoteHosts)}
										className="rounded p-0.5 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
									>
										<RefreshCw size={10} className={probingHosts ? "animate-spin" : undefined} />
									</button>
								)}
							</div>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => {
									setAddOpen(prev => {
										const next = !prev;
										if (next) {
											setRemoteUrl("");
											setAddTab("deploy");
										}
										return next;
									});
								}}
							>
								<Plus size={12} className="mr-1" />
								{t("bots.hostSwitcher.addRemote")}
							</Button>
						</div>

						{/* Synthetic card if connected to an active remote host not present in savedRemoteHosts */}
						{orphanedActiveConnection && (
							<div className="flex flex-col gap-2 rounded-xl border border-(--omp-accent) bg-(--omp-accent-dim) p-2.5">
								<div className="flex items-center justify-between gap-2">
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
											<span
												aria-hidden="true"
												className={cx(
													"size-1.5 shrink-0 rounded-full",
													isRemoteConnected ? "bg-(--omp-success)" : "bg-(--omp-warning)",
												)}
											/>
											<span className="truncate">{t("bots.remotePaired")}</span>
											{(hostBackend === "native" || hostBackend === "docker") && (
												<span className="shrink-0 rounded bg-(--omp-surface-subtle) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
													{hostBackend === "native"
														? t("bots.hostSwitcher.backendNative")
														: t("bots.hostSwitcher.backendDocker")}
												</span>
											)}
											{isRemoteConnected &&
												renderVersionBadge(activeUpgradeEval, hostGitCommit, hostBootstrapLoaded)}
											{!isRemoteConnected && (
												<span className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-warning)">
													{connectionState === "connecting" && <Spinner size="sm" />}
													{connectionState === "connecting"
														? t("bots.connection.connecting")
														: t("bots.hostSwitcher.reconnecting")}
												</span>
											)}
										</div>
										<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
											{orphanedActiveConnection.baseUrl}
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-1">
										{isRemoteConnected && canSyncMigration && (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												disabled={remoteActionBusy}
												onClick={() => {
													setSyncResult(null);
													setSyncOpen(prev => !prev);
												}}
											>
												<Download size={11} className="mr-1" />
												{t("bots.migration.button")}
											</Button>
										)}
										{isRemoteConnected && (activeHostNeedsUpgrade || remoteUpgradingHostId === "active") ? (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												disabled={remoteActionBusy}
												title={t("bots.hostUpgrade.upgradeTo", { version: desktopAppVersion })}
												onClick={() => void handleUpgradeHost()}
											>
												{remoteUpgradingHostId === "active" ? (
													<Spinner size="sm" className="mr-1" />
												) : (
													<ArrowUpCircle size={11} className="mr-1" />
												)}
												{remoteUpgradingHostId === "active"
													? t("bots.hostUpgrade.upgrading")
													: t("bots.hostUpgrade.action")}
											</Button>
										) : (
											isRemoteConnected &&
											hasHostCapability("host-upgrade") && (
												<button
													type="button"
													data-manual-upgrade-btn=""
													aria-label={t("bots.hostUpgrade.reinstall")}
													title={
														activeUpgradeEval.remoteAppVersion
															? t("bots.hostUpgrade.upToDateTitle", {
																	version: activeUpgradeEval.remoteAppVersion,
																})
															: t("bots.hostUpgrade.reinstall")
													}
													disabled={remoteActionBusy}
													onClick={() => void handleUpgradeHost()}
													className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
												>
													<ArrowUpCircle size={12} />
												</button>
											)
										)}
									</div>
								</div>
								<div className="flex flex-wrap items-center justify-between gap-2 border-t border-(--omp-border-muted)/60 pt-2 text-omp-xxs">
									{isRemoteConnected && activePairingCode ? (
										<div className="flex items-center gap-1.5 text-(--omp-muted)">
											<span>{t("bots.currentPairingCode")}:</span>
											<code className="font-mono font-semibold tracking-wider text-(--omp-text)">
												{activePairingCode}
											</code>
											<button
												type="button"
												aria-label={t("bots.copyPairingCode")}
												onClick={handleCopyPairing}
												className="inline-flex items-center gap-0.5 text-(--omp-text-secondary) hover:text-(--omp-text)"
											>
												{copiedPairingCode ? (
													<Check size={11} className="text-(--omp-success)" />
												) : (
													<Copy size={11} />
												)}
											</button>
										</div>
									) : (
										<span className="text-(--omp-muted)">
											{isRemoteConnected
												? t("bots.remotePaired")
												: connectionState === "connecting"
													? t("bots.connection.connecting")
													: t("bots.hostSwitcher.reconnecting")}
										</span>
									)}
									<div className="flex items-center gap-2.5">
										{isRemoteConnected && canSyncModelCatalog && (
											<button
												type="button"
												data-sync-models-btn=""
												disabled={syncingModelCatalog || remoteActionBusy}
												onClick={() => void handleSyncModelCatalog()}
												className="inline-flex items-center gap-1 text-(--omp-text-secondary) hover:text-(--omp-text) disabled:opacity-50"
											>
												<RefreshCw size={11} className={syncingModelCatalog ? "animate-spin" : undefined} />
												{syncingModelCatalog ? t("bots.modelSync.syncing") : t("bots.modelSync.action")}
											</button>
										)}
										{!isRemoteConnected && connectionState !== "connecting" && (
											<button
												type="button"
												onClick={() => {
													const sessionId = modalSessionRef.current;
													void reconnectNow().catch(err => {
														if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
													});
												}}
												className="text-(--omp-accent) hover:underline"
											>
												{t("bots.reconnect")}
											</button>
										)}
										<button
											type="button"
											onClick={handleDisconnect}
											className="text-(--omp-muted) hover:text-(--omp-error)"
										>
											{connectionState === "connecting" ? t("common.cancel") : t("bots.disconnect")}
										</button>
									</div>
								</div>
								{isRemoteConnected && syncOpen && renderSyncSheet()}
							</div>
						)}

						{savedRemoteHosts.length === 0 && !orphanedActiveConnection ? (
							<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-3 text-center text-omp-xxs text-(--omp-muted)">
								{t("bots.hostSwitcher.noRemoteHosts")}
							</div>
						) : (
							<div className="flex flex-col gap-2">
								{savedRemoteHosts.map(item => {
									const isSelected =
										isRemoteSelected &&
										(matchedSavedRemote
											? matchedSavedRemote.id === item.id
											: matchesSavedRemoteHost(item, connection?.baseUrl));
									const isActive = isSelected && connectionState === "connected";
									const probe = hostHealthById[item.id];
									const itemBackend =
										isActive && (hostBackend === "native" || hostBackend === "docker")
											? hostBackend
											: (probe?.backend ?? item.backend);
									const isUpgradingThis = remoteUpgradingHostId === item.id;
									const isConnectingThis = connectingHostId === item.id || switchingHostId === item.id;
									const itemIsLive = isActive ? hostBootstrapLoaded : probe?.state === "online";
									const itemAppVersion = isActive
										? hostAppVersion
										: probe?.state === "online"
											? (probe.appVersion ?? null)
											: (item.appVersion ?? null);
									const itemGitCommit = isActive
										? hostGitCommit
										: probe?.state === "online"
											? (probe.gitCommit ?? null)
											: (item.gitCommit ?? null);
									const itemUpgradeEval = isActive
										? activeUpgradeEval
										: evaluateHostUpgradeStatus({
												targetAppVersion: desktopAppVersion,
												remoteAppVersion: itemAppVersion,
												hostVersion:
													probe?.state === "online"
														? (probe.hostVersion ?? item.hostVersion)
														: item.hostVersion,
												capabilities: probe?.state === "online" ? probe.capabilities : undefined,
												isLive: probe?.state === "online",
											});
									const itemNeedsUpgrade = isActive ? activeHostNeedsUpgrade : itemUpgradeEval.needsUpgrade;
									const canInPlaceUpgrade = isActive
										? hasHostCapability("host-upgrade")
										: Boolean(
												probe?.state === "online" &&
													probe.capabilities?.includes("host-upgrade") &&
													!item.needsRepair,
											);
									const canSshUpgrade = Boolean(item.sshHost && item.sshUser);
									const canManualUpgrade = canInPlaceUpgrade || canSshUpgrade;
									const manualUpgradeTitle = itemUpgradeEval.remoteAppVersion
										? t("bots.hostUpgrade.upToDateTitle", {
												version: itemUpgradeEval.remoteAppVersion,
											})
										: t("bots.hostUpgrade.reinstall");
									return (
										<div
											key={item.id}
											className={cx(
												"flex flex-col gap-2 rounded-xl border p-2.5 transition-colors",
												isSelected
													? "border-(--omp-accent) bg-(--omp-accent-dim)"
													: "border-(--omp-border-muted) bg-(--omp-input-bg)",
											)}
										>
											<div className="flex items-center justify-between gap-2">
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
														<span
															aria-hidden="true"
															className={cx(
																"size-1.5 shrink-0 rounded-full",
																isActive || probe?.state === "online"
																	? "bg-(--omp-success)"
																	: isSelected || isConnectingThis
																		? "bg-(--omp-warning)"
																		: "bg-(--omp-dim)",
															)}
														/>
														<span className="truncate">{item.name}</span>
														{probe?.safeMode && (
															<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
																{t("bots.safeMode.badge")}
															</span>
														)}
														{itemBackend && (
															<span className="shrink-0 rounded bg-(--omp-surface-subtle) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
																{itemBackend === "native"
																	? t("bots.hostSwitcher.backendNative")
																	: t("bots.hostSwitcher.backendDocker")}
															</span>
														)}
														{renderVersionBadge(itemUpgradeEval, itemGitCommit, itemIsLive)}
														{probe?.state === "online" && typeof probe.latencyMs === "number" && (
															<span className="shrink-0 font-mono text-omp-xxs text-(--omp-muted)">
																{probe.latencyMs}ms
															</span>
														)}
														{!isSelected && !isConnectingThis && probe?.state === "offline" && (
															<span className="shrink-0 text-omp-xxs text-(--omp-muted)">
																{t("bots.connection.offline")}
															</span>
														)}
														{isSelected && !isActive && (
															<span className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-warning)">
																{connectionState === "connecting" && <Spinner size="sm" />}
																{connectionState === "connecting"
																	? t("bots.connection.connecting")
																	: t("bots.hostSwitcher.reconnecting")}
															</span>
														)}
													</div>
													{item.description && (
														<div className="truncate text-omp-xxs text-(--omp-text-secondary)">
															{item.description}
														</div>
													)}
													<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
														{item.baseUrl}
													</div>
												</div>

												<div className="flex shrink-0 items-center gap-1">
													{isActive ? (
														<>
															{canSyncMigration && (
																<Button
																	type="button"
																	size="sm"
																	variant="secondary"
																	disabled={remoteActionBusy}
																	onClick={() => {
																		setSyncResult(null);
																		setSyncOpen(prev => !prev);
																	}}
																>
																	<Download size={11} className="mr-1" />
																	{t("bots.migration.button")}
																</Button>
															)}
															{itemNeedsUpgrade || isUpgradingThis ? (
																<Button
																	type="button"
																	size="sm"
																	variant="secondary"
																	disabled={remoteActionBusy}
																	title={t("bots.hostUpgrade.upgradeTo", {
																		version: desktopAppVersion,
																	})}
																	onClick={() => void handleUpgradeHost(item)}
																>
																	{isUpgradingThis ? (
																		<Spinner size="sm" className="mr-1" />
																	) : (
																		<ArrowUpCircle size={11} className="mr-1" />
																	)}
																	{isUpgradingThis
																		? t("bots.hostUpgrade.upgrading")
																		: t("bots.hostUpgrade.action")}
																</Button>
															) : (
																canManualUpgrade && (
																	<button
																		type="button"
																		data-manual-upgrade-btn=""
																		aria-label={t("bots.hostUpgrade.reinstall")}
																		title={manualUpgradeTitle}
																		disabled={remoteActionBusy}
																		onClick={() => void handleUpgradeHost(item)}
																		className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
																	>
																		<ArrowUpCircle size={12} />
																	</button>
																)
															)}
														</>
													) : (
														<>
															{!isSelected &&
																(isConnectingThis ? (
																	<Button
																		type="button"
																		size="sm"
																		variant="secondary"
																		onClick={() => {
																			resetLocalConnectState();
																			cancelHostSwitch();
																		}}
																	>
																		<Spinner size="sm" className="mr-1" />
																		{t("common.cancel")}
																	</Button>
																) : (
																	<Button
																		type="button"
																		size="sm"
																		variant="primary"
																		disabled={
																			remoteActionBusy || pairingBusy || switchingHostId !== null
																		}
																		onClick={() => {
																			if (
																				remoteActionBusy ||
																				pairingBusy ||
																				switchingHostId !== null
																			)
																				return;
																			setError(null);
																			setNotice(null);
																			setSyncOpen(false);
																			setSyncResult(null);
																			if (item.needsRepair) {
																				setRepairingHostId(item.id);
																				setRemoteUrl(item.baseUrl);
																				setRemoteName(item.name ?? "");
																				setRemoteDescription(item.description ?? "");
																				setAddTab("pair");
																				setAddOpen(true);
																				if (typeof requestAnimationFrame === "function") {
																					requestAnimationFrame(() => {
																						pairFormRef.current?.scrollIntoView?.({
																							behavior: "smooth",
																							block: "nearest",
																						});
																					});
																				}
																				return;
																			}
																			const attemptGen = ++connectAttemptGenRef.current;
																			setPairingBusy(true);
																			setConnectingHostId(item.id);
																			void connectSavedRemoteHost(item.id)
																				.catch(err => {
																					if (attemptGen !== connectAttemptGenRef.current) return;
																					setError(botErrorMessage(err));
																				})
																				.finally(() => {
																					if (attemptGen !== connectAttemptGenRef.current) return;
																					setPairingBusy(false);
																					setConnectingHostId(null);
																				});
																		}}
																	>
																		{item.needsRepair ? t("bots.savedHostRepair") : t("bots.connect")}
																	</Button>
																))}
															{isUpgradingThis ||
															(itemNeedsUpgrade && (canManualUpgrade || probe?.state === "online")) ? (
																<Button
																	type="button"
																	size="sm"
																	variant="secondary"
																	disabled={remoteActionBusy}
																	onClick={() => void handleUpgradeHost(item)}
																	aria-label={t("bots.hostUpgrade.action")}
																	title={t("bots.hostUpgrade.upgradeTo", {
																		version: desktopAppVersion,
																	})}
																>
																	{isUpgradingThis ? (
																		<Spinner size="sm" />
																	) : (
																		<ArrowUpCircle size={12} />
																	)}
																</Button>
															) : (
																canManualUpgrade && (
																	<button
																		type="button"
																		data-manual-upgrade-btn=""
																		aria-label={t("bots.hostUpgrade.reinstall")}
																		title={manualUpgradeTitle}
																		disabled={remoteActionBusy}
																		onClick={() => void handleUpgradeHost(item)}
																		className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
																	>
																		<ArrowUpCircle size={12} />
																	</button>
																)
															)}
														</>
													)}
													<button
														type="button"
														data-edit-host-meta={item.id}
														aria-label={t("bots.hostTree.editMeta")}
														title={t("bots.hostTree.editMeta")}
														disabled={removingHost || remoteActionBusy}
														onClick={() =>
															editingMetaHostId === item.id
																? setEditingMetaHostId(null)
																: startEditingHostMeta(item.id, item.name, item.description ?? "")
														}
														className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
													>
														<Pencil size={12} />
													</button>
													<button
														type="button"
														aria-label={t("bots.hostSwitcher.editSsh")}
														title={t("bots.hostSwitcher.editSsh")}
														disabled={removingHost || remoteActionBusy}
														onClick={() => {
															setDeployInitialHost(item);
															setDeployModalOpen(true);
														}}
														className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
													>
														<Settings2 size={12} />
													</button>
													<button
														type="button"
														aria-label={t("common.delete")}
														title={t("common.delete")}
														disabled={removingHost || isUpgradingThis}
														onClick={() => setRemoveHostTarget({ id: item.id, name: item.name })}
														className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-50"
													>
														<Trash2 size={12} />
													</button>
												</div>
											</div>

											{editingMetaHostId === item.id && (
												<form
													data-edit-host-meta-form={item.id}
													onSubmit={event => void handleSaveHostMeta(event, item.id)}
													className="flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2"
												>
													<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
														<Input
															compact
															autoFocus
															maxLength={120}
															label={t("bots.hostTree.nameLabel")}
															value={metaDraftName}
															onChange={event => setMetaDraftName(event.target.value)}
															placeholder={t("bots.hostTree.namePlaceholder")}
														/>
														<Input
															compact
															maxLength={240}
															label={t("bots.hostTree.descLabel")}
															value={metaDraftDesc}
															onChange={event => setMetaDraftDesc(event.target.value)}
															placeholder={t("bots.hostTree.descPlaceholder")}
														/>
													</div>
													<div className="flex items-center justify-end gap-1.5">
														<Button
															type="button"
															size="sm"
															variant="ghost"
															disabled={savingMeta}
															onClick={() => setEditingMetaHostId(null)}
														>
															{t("common.cancel")}
														</Button>
														<Button
															type="submit"
															size="sm"
															variant="primary"
															disabled={savingMeta || !metaDraftName.trim()}
														>
															{t("common.save")}
														</Button>
													</div>
												</form>
											)}

											{/* Selected/active host pairing code + reconnect/disconnect row */}
											{isSelected && (
												<div className="flex flex-wrap items-center justify-between gap-2 border-t border-(--omp-border-muted)/60 pt-2 text-omp-xxs">
													{isActive && activePairingCode ? (
														<div className="flex items-center gap-1.5 text-(--omp-muted)">
															<span>{t("bots.currentPairingCode")}:</span>
															<code className="font-mono font-semibold tracking-wider text-(--omp-text)">
																{activePairingCode}
															</code>
															<button
																type="button"
																aria-label={t("bots.copyPairingCode")}
																onClick={handleCopyPairing}
																className="inline-flex items-center gap-0.5 text-(--omp-text-secondary) hover:text-(--omp-text)"
															>
																{copiedPairingCode ? (
																	<Check size={11} className="text-(--omp-success)" />
																) : (
																	<Copy size={11} />
																)}
															</button>
														</div>
													) : (
														<span className="text-(--omp-muted)">
															{isActive
																? t("bots.remotePaired")
																: connectionState === "connecting"
																	? t("bots.connection.connecting")
																	: t("bots.hostSwitcher.reconnecting")}
														</span>
													)}
													<div className="flex items-center gap-2.5">
														{isActive && canSyncModelCatalog && (
															<button
																type="button"
																data-sync-models-btn=""
																disabled={syncingModelCatalog || remoteActionBusy}
																onClick={() => void handleSyncModelCatalog()}
																className="inline-flex items-center gap-1 text-(--omp-text-secondary) hover:text-(--omp-text) disabled:opacity-50"
															>
																<RefreshCw
																	size={11}
																	className={syncingModelCatalog ? "animate-spin" : undefined}
																/>
																{syncingModelCatalog
																	? t("bots.modelSync.syncing")
																	: t("bots.modelSync.action")}
															</button>
														)}
														{!isActive && connectionState !== "connecting" && (
															<button
																type="button"
																onClick={() => {
																	const sessionId = modalSessionRef.current;
																	void reconnectNow().catch(err => {
																		if (sessionId === modalSessionRef.current)
																			setError(botErrorMessage(err));
																	});
																}}
																className="text-(--omp-accent) hover:underline"
															>
																{t("bots.reconnect")}
															</button>
														)}
														<button
															type="button"
															onClick={handleDisconnect}
															className="text-(--omp-muted) hover:text-(--omp-error)"
														>
															{connectionState === "connecting"
																? t("common.cancel")
																: t("bots.disconnect")}
														</button>
													</div>
												</div>
											)}

											{/* Inline Sync Local Bots Sheet */}
											{isActive && syncOpen && renderSyncSheet()}
										</div>
									);
								})}
							</div>
						)}

						{/* Collapsible "+ Add Remote Host" panel */}
						{(addOpen || (hostMode === "remote" && savedRemoteHosts.length === 0 && !isRemoteSelected)) && (
							<div className="mt-1 flex flex-col gap-2.5 rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) p-2.5">
								<div className="grid grid-cols-2 gap-1 rounded-lg bg-(--omp-surface-subtle) p-0.5 text-omp-xxs">
									<button
										type="button"
										onClick={() => setAddTab("deploy")}
										className={cx(
											"rounded-md py-1.5 font-medium transition-colors",
											addTab === "deploy"
												? "bg-(--omp-input-bg) text-(--omp-text) shadow-xs"
												: "text-(--omp-muted) hover:text-(--omp-text)",
										)}
									>
										{t("bots.hostSwitcher.deployTab")}
									</button>
									<button
										type="button"
										onClick={() => setAddTab("pair")}
										className={cx(
											"rounded-md py-1.5 font-medium transition-colors",
											addTab === "pair"
												? "bg-(--omp-input-bg) text-(--omp-text) shadow-xs"
												: "text-(--omp-muted) hover:text-(--omp-text)",
										)}
									>
										{t("bots.hostSwitcher.pairTab")}
									</button>
								</div>

								{addTab === "deploy" ? (
									<div className="flex items-center justify-between gap-2">
										<div className="min-w-0 text-omp-xxs text-(--omp-muted)">
											{t("bots.remoteDeploy.ctaDesc")}
										</div>
										<Button
											type="button"
											size="sm"
											variant="primary"
											className="shrink-0"
											onClick={() => {
												setDeployInitialHost(null);
												setDeployModalOpen(true);
											}}
										>
											<Rocket size={12} className="mr-1" />
											{t("bots.remoteDeploy.openWizard")}
										</Button>
									</div>
								) : (
									<form
										ref={pairFormRef}
										className="flex flex-col gap-2"
										onSubmit={event => void handleRemotePair(event)}
									>
										{repairingHostId &&
											(() => {
												const targetRepairHost = savedRemoteHosts.find(h => h.id === repairingHostId);
												const repairHostName =
													targetRepairHost?.name?.trim() ||
													(targetRepairHost
														? resolveRemoteUrlDisplayName(targetRepairHost.baseUrl)
														: remoteName.trim() || remoteUrl.trim());
												return (
													<div
														data-host-repairing-banner={repairingHostId}
														className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning-dim) px-2.5 py-2 text-omp-xxs text-(--omp-warning)"
													>
														<span className="min-w-0 flex-1 leading-snug">
															{t("bots.savedHostRepairingBanner", { name: repairHostName })}
														</span>
														<button
															type="button"
															data-host-repair-cancel=""
															onClick={() => {
																setRepairingHostId(null);
																setRemoteUrl("");
																setRemoteName("");
																setRemoteDescription("");
																setPairingCode("");
															}}
															className="shrink-0 font-medium underline hover:opacity-80"
														>
															{t("bots.savedHostRepairCancel")}
														</button>
													</div>
												);
											})()}
										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											<Input
												compact
												maxLength={120}
												label={t("bots.hostTree.nameOptional")}
												disabled={pairingBusy || remoteActionBusy || switchingHostId !== null}
												value={remoteName}
												onChange={event => setRemoteName(event.target.value)}
												placeholder={t("bots.hostTree.namePlaceholder")}
											/>
											<Input
												compact
												maxLength={240}
												label={t("bots.hostTree.descOptional")}
												disabled={pairingBusy || remoteActionBusy || switchingHostId !== null}
												value={remoteDescription}
												onChange={event => setRemoteDescription(event.target.value)}
												placeholder={t("bots.hostTree.descPlaceholder")}
											/>
										</div>
										<Input
											compact
											label={t("bots.hostUrl")}
											disabled={pairingBusy || remoteActionBusy || switchingHostId !== null}
											value={remoteUrl}
											onChange={event => setRemoteUrl(event.target.value)}
											placeholder="https://bots.example.com"
										/>
										<Input
											compact
											label={t("bots.pairingCode")}
											disabled={pairingBusy || remoteActionBusy || switchingHostId !== null}
											value={pairingCode}
											onChange={event => setPairingCode(event.target.value)}
											placeholder="ABCD-1234"
										/>
										<div className="flex justify-end">
											<Button
												type="submit"
												size="sm"
												variant="primary"
												disabled={
													!remoteUrl.trim() ||
													!pairingCode.trim() ||
													pairingBusy ||
													remoteActionBusy ||
													switchingHostId !== null
												}
											>
												{pairingBusy ? (
													<Spinner size="sm" className="mr-1.5" />
												) : (
													<PlugZap size={12} className="mr-1" />
												)}
												{t("bots.connect")}
											</Button>
										</div>
									</form>
								)}
							</div>
						)}
					</div>

					{/* 3. Local Docker Sandbox (compact collapsible footer option) */}
					<div className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs">
						<div className="flex items-center justify-between gap-2">
							<button
								type="button"
								onClick={() => {
									const next = !dockerPanelOpen;
									setDockerPanelOpen(next);
									if (next) void runDockerCheck();
								}}
								className="inline-flex items-center gap-1.5 font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
							>
								{dockerPanelOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
								<Container size={12} />
								<span>{t("bots.hostSwitcher.localDockerToggle")}</span>
								{isLocalDockerConnected && (
									<span className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs text-(--omp-accent)">
										{t("bots.hostSwitcher.connected")}
									</span>
								)}
							</button>
							{!isLocalDockerConnected && (
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={dockerBusy || remoteActionBusy || pairingBusy || switchingHostId !== null}
									onClick={() => {
										const sessionId = modalSessionRef.current;
										resetLocalConnectState();
										setError(null);
										setNotice(null);
										setSyncOpen(false);
										setSyncResult(null);
										setDockerPanelOpen(true);
										void switchHostMode("local-docker").catch(err => {
											if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
										});
									}}
								>
									{t("bots.connect")}
								</Button>
							)}
						</div>

						{dockerPanelOpen && (
							<div className="mt-2 flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2">
								<div className="flex items-center justify-between gap-2 text-(--omp-muted)">
									<span>
										{dockerChecking && !dockerStatus
											? t("bots.dockerChecking")
											: dockerCheckFailed
												? t("bots.dockerMissing")
												: dockerStatus
													? dockerStatus.available
														? dockerStatus.running
															? t("bots.dockerRunning", {
																	port: extractPort(dockerStatus.hostUrl),
																})
															: t("bots.dockerStopped")
														: dockerStatus.error || t("bots.dockerMissing")
													: t("bots.dockerChecking")}
									</span>
									<button
										type="button"
										aria-label={t("common.refresh")}
										disabled={dockerChecking || dockerBusy}
										onClick={() => void runDockerCheck()}
										className="text-(--omp-muted) hover:text-(--omp-text)"
									>
										<RefreshCw size={11} className={dockerChecking ? "animate-spin" : undefined} />
									</button>
								</div>
								<div className="flex items-center gap-2">
									{dockerStatus?.running && !dockerCheckFailed ? (
										<Button
											size="sm"
											variant="secondary"
											disabled={dockerBusy || remoteActionBusy || pairingBusy || switchingHostId !== null}
											onClick={() => {
												const sessionId = modalSessionRef.current;
												setError(null);
												setDockerStopping(true);
												void stopLocalDocker()
													.catch(err => {
														if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
													})
													.finally(() => setDockerStopping(false));
											}}
										>
											{dockerStopping && <Spinner size="sm" className="mr-1.5" />}
											{t("bots.dockerStop")}
										</Button>
									) : (
										<Button
											size="sm"
											variant="primary"
											disabled={
												dockerBusy ||
												dockerChecking ||
												dockerCheckFailed ||
												!dockerStatus?.available ||
												remoteActionBusy ||
												pairingBusy ||
												switchingHostId !== null
											}
											onClick={() => {
												const sessionId = modalSessionRef.current;
												setError(null);
												void startLocalDocker().catch(err => {
													if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
												});
											}}
										>
											{dockerStarting && <Spinner size="sm" className="mr-1.5" />}
											{t("bots.dockerStart")}
										</Button>
									)}
									{isLocalDockerConnected && canSyncMigration && (
										<Button
											type="button"
											size="sm"
											variant="secondary"
											disabled={remoteActionBusy}
											onClick={() => {
												setSyncResult(null);
												setSyncOpen(prev => !prev);
											}}
										>
											<Download size={11} className="mr-1" />
											{t("bots.migration.button")}
										</Button>
									)}
								</div>
								{isLocalDockerConnected && syncOpen && renderSyncSheet()}
							</div>
						)}
					</div>

					{/* 4. Global Approval Policy (including Executive Autonomy) */}
					<div
						data-host-global-approval=""
						className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-xl p-2.5 text-omp-xxs"
					>
						<label className="flex flex-col gap-1">
							<span className="inline-flex items-center gap-1.5 font-medium text-(--omp-text)">
								<ShieldCheck size={12} className="shrink-0 text-(--omp-accent)" />
								<span>{t("bots.settings.globalApprovalPolicy")}</span>
							</span>
							<select
								data-bot-host-global-approval=""
								disabled={isRemoteDisconnected || workspacePolicySaving}
								value={workspaceSettings.defaultApprovalMode}
								onChange={event => {
									if (workspacePolicySaving || isRemoteDisconnected) return;
									const next = event.target.value as BotGlobalApprovalPolicy;
									const sessionId = modalSessionRef.current;
									setWorkspacePolicySaving(true);
									setError(null);
									void updateWorkspaceSettings({ defaultApprovalMode: next })
										.catch(err => {
											if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
										})
										.finally(() => {
											if (sessionId === modalSessionRef.current) setWorkspacePolicySaving(false);
										});
								}}
								className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
							>
								<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
								<option value="executive-auto">{t("bots.approvalMode.executiveAuto")}</option>
								<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
								<option value="ask">{t("bots.approvalMode.ask")}</option>
							</select>
						</label>
						<p className="leading-snug text-(--omp-muted)">{t("bots.executive.autonomyModeHint")}</p>
						<label className="mt-1.5 flex items-center justify-between gap-2 border-t border-(--omp-border-muted)/70 pt-2">
							<span className="flex min-w-0 flex-col">
								<span className="font-medium text-(--omp-text)">{t("bots.settings.promptSuggestions")}</span>
								<span className="text-(--omp-muted)">{t("bots.settings.promptSuggestionsHint")}</span>
							</span>
							<input
								type="checkbox"
								data-bot-host-prompt-suggestions=""
								disabled={
									isRemoteDisconnected ||
									workspacePolicySaving ||
									(hostMode !== "local" && hostBootstrapLoaded && !hasHostCapability("prompt-suggestions"))
								}
								checked={workspaceSettings.promptSuggestionsEnabled !== false}
								onChange={event => {
									if (workspacePolicySaving || isRemoteDisconnected) return;
									const next = event.target.checked;
									const sessionId = modalSessionRef.current;
									setWorkspacePolicySaving(true);
									setError(null);
									void updateWorkspaceSettings({ promptSuggestionsEnabled: next })
										.catch(err => {
											if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
										})
										.finally(() => {
											if (sessionId === modalSessionRef.current) setWorkspacePolicySaving(false);
										});
								}}
								className="size-3.5 shrink-0 accent-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-50"
							/>
						</label>

						{/* F-26: Host-Wide Spend Caps & Alert Thresholds */}
						<form
							data-host-spend-caps=""
							onSubmit={event => void handleSaveSpendCaps(event)}
							className="mt-1.5 flex flex-col gap-2 border-t border-(--omp-border-muted)/70 pt-2"
						>
							<div className="flex items-center justify-between gap-2">
								<span className="inline-flex items-center gap-1.5 font-medium text-(--omp-text)">
									<Wallet size={12} className="shrink-0 text-(--omp-accent)" />
									<span>{t("bots.spendCaps.title")}</span>
								</span>
								{spendCapsSaved && (
									<span
										data-spend-caps-saved=""
										className="inline-flex items-center gap-1 text-(--omp-success)"
									>
										<Check size={11} />
										{t("bots.spendCaps.saved")}
									</span>
								)}
							</div>
							{spendCapsError && (
								<div role="alert" className="text-(--omp-error)">
									{spendCapsError}
								</div>
							)}
							<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
								<div className="flex flex-col gap-1">
									<label htmlFor={`${fieldId}-cap-daily`} className="text-(--omp-muted)">
										{t("bots.spendCaps.dailyLabel")}
									</label>
									<Input
										id={`${fieldId}-cap-daily`}
										data-spend-cap-daily=""
										compact
										type="number"
										min={0.01}
										step={0.5}
										disabled={spendCapsSaving || isRemoteDisconnected}
										value={dailyCapDraft}
										onChange={event => {
											spendCapsDirtyRef.current = true;
											setSpendCapsSaved(false);
											setDailyCapDraft(event.target.value);
										}}
										placeholder={t("bots.settings.budgetUnlimited")}
									/>
								</div>
								<div className="flex flex-col gap-1">
									<label htmlFor={`${fieldId}-cap-monthly`} className="text-(--omp-muted)">
										{t("bots.spendCaps.monthlyLabel")}
									</label>
									<Input
										id={`${fieldId}-cap-monthly`}
										data-spend-cap-monthly=""
										compact
										type="number"
										min={0.01}
										step={1}
										disabled={spendCapsSaving || isRemoteDisconnected}
										value={monthlyCapDraft}
										onChange={event => {
											spendCapsDirtyRef.current = true;
											setSpendCapsSaved(false);
											setMonthlyCapDraft(event.target.value);
										}}
										placeholder={t("bots.settings.budgetUnlimited")}
									/>
								</div>
								<div className="flex flex-col gap-1">
									<label htmlFor={`${fieldId}-cap-thresholds`} className="text-(--omp-muted)">
										{t("bots.spendCaps.thresholdsLabel")}
									</label>
									<Input
										id={`${fieldId}-cap-thresholds`}
										data-spend-cap-thresholds=""
										compact
										disabled={spendCapsSaving || isRemoteDisconnected}
										value={thresholdsDraft}
										onChange={event => {
											spendCapsDirtyRef.current = true;
											setSpendCapsSaved(false);
											setThresholdsDraft(event.target.value);
										}}
										placeholder="50, 80, 100"
									/>
								</div>
							</div>
							<div className="flex justify-end">
								<Button
									type="submit"
									size="sm"
									variant="secondary"
									data-spend-caps-save=""
									disabled={spendCapsSaving || isRemoteDisconnected}
								>
									{spendCapsSaving && <Spinner size="sm" className="mr-1" />}
									{t("common.save")}
								</Button>
							</div>
						</form>
					</div>

					{/* 4b. Symmetric Migration Bundle Export / Import (.json) (F-25) */}
					<div
						data-host-migration-bundle=""
						className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
					>
						<button
							type="button"
							data-migration-bundle-toggle=""
							aria-expanded={bundleSectionOpen}
							onClick={() => setBundleSectionOpen(prev => !prev)}
							className="flex w-full items-center justify-between gap-2 text-left font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
						>
							<span className="inline-flex min-w-0 items-center gap-1.5">
								{bundleSectionOpen ? (
									<ChevronDown size={12} className="shrink-0" />
								) : (
									<ChevronRight size={12} className="shrink-0" />
								)}
								<Download size={12} className="shrink-0 text-(--omp-accent)" />
								<span className="truncate">{t("bots.migration.bundleToggle")}</span>
							</span>
						</button>

						{bundleSectionOpen && (
							<div
								data-migration-bundle-body=""
								className="mt-2.5 flex flex-col gap-2.5 border-t border-(--omp-border-muted)/60 pt-2.5"
							>
								<p className="leading-snug text-(--omp-muted)">{t("bots.migration.bundleDesc")}</p>
								{bundleError && <BotActionError message={bundleError} onDismiss={() => setBundleError(null)} />}

								<div className="flex flex-wrap gap-x-4 gap-y-1.5">
									<label className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)">
										<input
											type="checkbox"
											checked={bundleIncludeWorkspaces}
											disabled={bundleExporting || bundleImporting}
											onChange={e => setBundleIncludeWorkspaces(e.target.checked)}
											className="accent-(--omp-accent)"
										/>
										<span>{t("bots.migration.includeWorkspaces")}</span>
									</label>
									<label className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)">
										<input
											type="checkbox"
											checked={bundleIncludeAgentSeed}
											disabled={bundleExporting || bundleImporting}
											onChange={e => setBundleIncludeAgentSeed(e.target.checked)}
											className="accent-(--omp-accent)"
										/>
										<span>{t("bots.migration.includeAgentSeed")}</span>
									</label>
									<label className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)">
										<input
											type="checkbox"
											checked={bundleIncludeMessages}
											disabled={bundleExporting || bundleImporting}
											onChange={e => setBundleIncludeMessages(e.target.checked)}
											className="accent-(--omp-accent)"
										/>
										<span>{t("bots.migration.includeMessages")}</span>
									</label>
								</div>

								<div className="flex flex-wrap items-center gap-2">
									<Button
										type="button"
										size="sm"
										variant="secondary"
										data-migration-export-btn=""
										disabled={bundleExporting || isRemoteDisconnected}
										onClick={() => void handleExportMigrationBundle()}
									>
										{bundleExporting ? (
											<Spinner size="sm" className="mr-1" />
										) : (
											<Download size={11} className="mr-1" />
										)}
										{bundleExporting ? t("bots.migration.exporting") : t("bots.migration.exportJson")}
									</Button>

									<label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-(--omp-border) bg-(--omp-surface-subtle) px-2.5 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-accent)">
										<Upload size={11} className="text-(--omp-accent)" />
										<span>{t("bots.migration.chooseFile")}</span>
										<input
											type="file"
											accept=".json,application/json"
											data-migration-import-file=""
											disabled={bundleImporting || isRemoteDisconnected}
											onChange={event => void handleSelectMigrationFile(event)}
											className="sr-only"
										/>
									</label>
								</div>

								{bundleExportSummary && (
									<div
										data-migration-export-summary=""
										className="rounded-md bg-(--omp-success-dim) px-2 py-1 text-(--omp-success)"
									>
										{bundleExportSummary}
									</div>
								)}

								{parsedImportBundle &&
									(() => {
										const preview = summarizeMigrationBundle(parsedImportBundle.bundle);
										return (
											<div
												data-migration-import-preview=""
												className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
											>
												<div className="flex items-center justify-between gap-2">
													<span className="truncate font-mono font-medium text-(--omp-text)">
														{parsedImportBundle.fileName}
													</span>
													<button
														type="button"
														aria-label={t("common.close")}
														onClick={() => setParsedImportBundle(null)}
														className="text-(--omp-muted) hover:text-(--omp-text)"
													>
														×
													</button>
												</div>
												<div className="text-(--omp-text-secondary)">
													{t("bots.migration.bundlePreview", {
														bots: String(preview.bots),
														groups: String(preview.groups),
														routines: String(preview.routines),
														memories: String(preview.memories),
														workspaces: String(preview.workspaces),
													})}
												</div>
												<div className="flex flex-wrap items-center justify-between gap-2">
													<label className="inline-flex items-center gap-1.5 text-(--omp-muted)">
														<span>{t("bots.migration.conflictStrategy")}</span>
														<select
															data-migration-conflict-strategy=""
															value={bundleConflictStrategy}
															disabled={bundleImporting}
															onChange={e =>
																setBundleConflictStrategy(e.target.value as "merge" | "skip")
															}
															className="h-7 rounded-md border border-(--omp-border) bg-(--omp-input-bg) px-1.5 text-omp-xxs text-(--omp-text)"
														>
															<option value="merge">{t("bots.migration.conflictMerge")}</option>
															<option value="skip">{t("bots.migration.conflictSkip")}</option>
														</select>
													</label>
													<Button
														type="button"
														size="sm"
														variant="primary"
														data-migration-import-submit=""
														disabled={bundleImporting || isRemoteDisconnected}
														onClick={() => void handleImportMigrationBundle()}
													>
														{bundleImporting ? (
															<Spinner size="sm" className="mr-1" />
														) : (
															<Upload size={11} className="mr-1" />
														)}
														{bundleImporting
															? t("bots.migration.importing")
															: t("bots.migration.importJson")}
													</Button>
												</div>
											</div>
										);
									})()}

								{bundleImportResult && (
									<div
										data-migration-import-result=""
										className={cx(
											"flex flex-col gap-1 rounded-md px-2 py-1.5 text-(--omp-text)",
											!bundleImportResult.ok || bundleImportResult.warnings.length > 0
												? "border border-(--omp-warning)/40 bg-(--omp-warning-dim)"
												: "bg-(--omp-success-dim)",
										)}
									>
										<div>
											{t("bots.migration.summary", {
												bots: String(bundleImportResult.botsCreated + bundleImportResult.botsUpdated),
												groups: String(bundleImportResult.groupsSynced),
												routines: String(bundleImportResult.routinesSynced),
												memories: String(bundleImportResult.memoriesSynced),
												workspaces: String(bundleImportResult.workspacesSynced),
											})}
										</div>
										{bundleImportResult.warnings.length > 0 && (
											<ul className="list-disc space-y-0.5 pl-4 text-(--omp-text-secondary)">
												{bundleImportResult.warnings.map((w, idx) => (
													<li key={`${idx}-${w}`}>{w}</li>
												))}
											</ul>
										)}
									</div>
								)}
							</div>
						)}
					</div>

					{/* 5. Compact Companion Bridge row (always visible whenever configured/connected/reconnecting/error, or in Local mode with saved hosts) */}
					{(() => {
						const companionPeers = companionLocalStatus?.peers ?? [];
						const isMultiPeerCompanion = companionPeers.length > 1;
						const companionRemoteUrl =
							companionLocalStatus?.remoteUrl?.trim() || companionPeers[0]?.remoteUrl?.trim() || null;
						const hasConfiguredCompanion = Boolean(companionRemoteUrl) || companionPeers.length > 0;
						const showLocalLinkControls = hostMode === "local" && savedRemoteHosts.length > 0;
						if (!hasConfiguredCompanion && !showLocalLinkControls) return null;
						const anyPeerConnected =
							Boolean(companionLocalStatus?.connected) || companionPeers.some(p => p.connected);
						const firstPeerError =
							companionLocalStatus?.error?.trim() ||
							companionPeers.find(p => p.error?.trim())?.error?.trim() ||
							null;
						const companionState: "connected" | "reconnecting" | "error" | "idle" = !hasConfiguredCompanion
							? "idle"
							: anyPeerConnected
								? "connected"
								: firstPeerError
									? "error"
									: "reconnecting";
						const statusBadgeLabel =
							companionState === "connected"
								? t("bots.executive.companion.statusConnected")
								: companionState === "reconnecting"
									? t("bots.executive.companion.statusReconnecting")
									: companionState === "error"
										? t("bots.executive.companion.statusError")
										: null;
						return (
							<div
								data-host-companion-bridge=""
								data-companion-state={companionState}
								className="flex flex-col gap-1.5 rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
							>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex min-w-0 flex-1 items-center gap-1.5">
										<span
											aria-hidden="true"
											className={cx(
												"size-1.5 shrink-0 rounded-full",
												companionState === "connected"
													? "bg-(--omp-success)"
													: companionState === "reconnecting"
														? "animate-pulse bg-(--omp-warning)"
														: companionState === "error"
															? "bg-(--omp-error)"
															: "bg-(--omp-dim)",
											)}
										/>
										<span
											title={companionRemoteUrl ?? undefined}
											className="truncate text-(--omp-text-secondary)"
										>
											{isMultiPeerCompanion
												? `${t("bots.executive.companion.title")} (${companionPeers.filter(p => p.connected).length}/${companionPeers.length})`
												: companionState === "connected"
													? t("bots.executive.companion.linked", {
															url: resolveRemoteUrlDisplayName(
																companionRemoteUrl,
																savedRemoteHosts,
																companionRemoteUrl || "",
															),
														})
													: hasConfiguredCompanion
														? t("bots.executive.companion.bridgeTarget", {
																url: resolveRemoteUrlDisplayName(
																	companionRemoteUrl,
																	savedRemoteHosts,
																	companionRemoteUrl || "",
																),
															})
														: t("bots.hostSettings.companionBridgeHint")}
										</span>
										{statusBadgeLabel && (
											<span
												data-companion-status-badge={companionState}
												className={cx(
													"shrink-0 rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
													companionState === "connected"
														? "bg-(--omp-success-dim) text-(--omp-success)"
														: companionState === "reconnecting"
															? "bg-(--omp-warning-dim) text-(--omp-warning)"
															: "bg-(--omp-error-dim) text-(--omp-error)",
												)}
											>
												{statusBadgeLabel}
											</span>
										)}
									</div>
									<div className="flex shrink-0 items-center gap-1.5">
										{showLocalLinkControls && savedRemoteHosts.length > 1 && (
											<select
												aria-label={t("bots.executive.companion.selectHost")}
												data-companion-saved-host-select=""
												disabled={linkingCompanion}
												value={selectedCompanionHostId}
												onChange={event => setSelectedCompanionHostId(event.target.value)}
												className="h-7 max-w-[150px] rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-1.5 text-omp-xxs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
											>
												{savedRemoteHosts.map(host => (
													<option key={host.id} value={host.id}>
														{host.name}
													</option>
												))}
											</select>
										)}
										{showLocalLinkControls && (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												data-companion-link-btn=""
												disabled={linkingCompanion || !selectedCompanionHostId}
												onClick={() => void handleLinkCompanion()}
											>
												{linkingCompanion ? (
													<Spinner size="sm" className="mr-1" />
												) : (
													<Link2 size={11} className="mr-1" />
												)}
												{linkingCompanion
													? t("bots.executive.companion.linking")
													: t("bots.executive.companion.linkHost")}
											</Button>
										)}
										{hasConfiguredCompanion && (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												data-companion-sync-btn=""
												disabled={syncingCompanion || !anyPeerConnected}
												onClick={() => void handleSyncCompanionNow()}
											>
												{syncingCompanion ? (
													<Spinner size="sm" className="mr-1" />
												) : (
													<RefreshCw size={11} className="mr-1" />
												)}
												{syncingCompanion
													? t("bots.executive.companion.syncing")
													: t("bots.executive.companion.syncNow")}
											</Button>
										)}
										{hasConfiguredCompanion && (
											<Button
												type="button"
												size="sm"
												variant="ghost"
												data-companion-disconnect-btn=""
												disabled={disconnectingCompanion}
												onClick={() => void handleDisconnectCompanion()}
											>
												<Unplug size={11} className="mr-1" />
												{t("bots.executive.companion.disconnect")}
											</Button>
										)}
									</div>
								</div>
								{isMultiPeerCompanion && (
									<div
										data-companion-peer-list=""
										className="flex flex-col gap-1 border-t border-(--omp-border-muted)/60 pt-1.5"
									>
										{companionPeers.map(peer => {
											const peerState: "connected" | "reconnecting" | "error" = peer.connected
												? "connected"
												: peer.error?.trim()
													? "error"
													: "reconnecting";
											const peerLabel = resolveRemoteUrlDisplayName(
												peer.remoteUrl,
												savedRemoteHosts,
												peer.remoteUrl,
											);
											const peerBadge =
												peerState === "connected"
													? t("bots.executive.companion.statusConnected")
													: peerState === "reconnecting"
														? t("bots.executive.companion.statusReconnecting")
														: t("bots.executive.companion.statusError");
											return (
												<div
													key={peer.remoteUrl}
													data-companion-peer-row={peer.remoteUrl}
													className="flex flex-col gap-1 rounded-lg bg-(--omp-surface)/60 px-2 py-1"
												>
													<div className="flex items-center justify-between gap-2">
														<div className="flex min-w-0 flex-1 items-center gap-1.5">
															<span
																aria-hidden="true"
																className={cx(
																	"size-1.5 shrink-0 rounded-full",
																	peerState === "connected"
																		? "bg-(--omp-success)"
																		: peerState === "reconnecting"
																			? "animate-pulse bg-(--omp-warning)"
																			: "bg-(--omp-error)",
																)}
															/>
															<span
																title={peer.remoteUrl}
																className="truncate text-(--omp-text-secondary)"
															>
																{peerLabel}
															</span>
															<span
																title={peer.error ?? undefined}
																className={cx(
																	"shrink-0 rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
																	peerState === "connected"
																		? "bg-(--omp-success-dim) text-(--omp-success)"
																		: peerState === "reconnecting"
																			? "bg-(--omp-warning-dim) text-(--omp-warning)"
																			: "bg-(--omp-error-dim) text-(--omp-error)",
																)}
															>
																{peerBadge}
															</span>
														</div>
														<button
															type="button"
															data-companion-peer-disconnect={peer.remoteUrl}
															disabled={disconnectingCompanion}
															onClick={() => void handleDisconnectCompanion(peer.remoteUrl)}
															className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-50"
														>
															<Unplug size={10} />
															<span>{t("bots.executive.companion.disconnect")}</span>
														</button>
													</div>
													{peerState === "error" && peer.error?.trim() && (
														<div
															data-companion-peer-error={peer.remoteUrl}
															title={peer.error}
															className="truncate pl-3 text-omp-xxs text-(--omp-error)"
														>
															{peer.error}
														</div>
													)}
												</div>
											);
										})}
									</div>
								)}
								{companionState === "error" && firstPeerError && (
									<div
										data-companion-error=""
										className="truncate rounded-md bg-(--omp-error-dim) px-2 py-1 text-omp-xxs text-(--omp-error)"
									>
										{firstPeerError}
									</div>
								)}
								{companionFeedback && (
									<div
										data-companion-feedback={companionFeedback.ok ? "ok" : "error"}
										className={cx(
											"rounded-md px-2 py-1 text-omp-xxs",
											companionFeedback.ok
												? "bg-(--omp-success-dim) text-(--omp-success)"
												: "bg-(--omp-error-dim) text-(--omp-error)",
										)}
									>
										{companionFeedback.message}
									</div>
								)}
							</div>
						);
					})()}

					{/* 6. Collapsed-by-default Optional External Messaging Channels (Telegram / Feishu / Discord / Slack / Webhook) */}
					<div
						data-host-external-channels=""
						className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
					>
						<button
							type="button"
							data-host-channels-toggle=""
							aria-expanded={channelsOpen}
							onClick={() => setChannelsOpen(prev => !prev)}
							className="flex w-full items-center justify-between gap-2 text-left font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
						>
							<span className="inline-flex min-w-0 items-center gap-1.5">
								{channelsOpen ? (
									<ChevronDown size={12} className="shrink-0" />
								) : (
									<ChevronRight size={12} className="shrink-0" />
								)}
								<Bell size={12} className="shrink-0 text-(--omp-accent)" />
								<span className="truncate">{t("bots.hostSettings.externalChannelsToggle")}</span>
							</span>
							{configuredChannels.length > 0 && (
								<span className="shrink-0 rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs tabular-nums text-(--omp-muted)">
									{configuredChannels.length}
								</span>
							)}
						</button>

						{channelsOpen && (
							<div
								data-host-external-channels-body=""
								className="mt-2.5 flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2.5"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="text-(--omp-muted)">{t("bots.executive.channels.subtitle")}</span>
									<Button
										type="button"
										size="sm"
										variant="secondary"
										disabled={isRemoteDisconnected}
										onClick={() => {
											setChannelError(null);
											setEditingChannelId(null);
											setAddChannelOpen(prev => !prev);
										}}
										className="shrink-0"
									>
										<Plus size={12} className="mr-1" />
										{t("bots.executive.channels.add")}
									</Button>
								</div>

								{channelError && (
									<BotActionError message={channelError} onDismiss={() => setChannelError(null)} />
								)}

								{channelsLoading && configuredChannels.length === 0 ? (
									<div className="flex items-center gap-1.5 py-1 text-(--omp-muted)">
										<Spinner size="sm" />
										<span>{t("common.loading")}</span>
									</div>
								) : configuredChannels.length === 0 ? (
									<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
										{t("bots.executive.channels.empty")}
									</div>
								) : (
									<div className="flex flex-col gap-1.5">
										{configuredChannels.map(channel => {
											const liveStatus = statusByChannelId.get(channel.id);
											const feedback = channelFeedbackById[channel.id];
											const isTesting = testingChannelId === channel.id;
											const isEditing = editingChannelId === channel.id;
											const channelTwoWay = isChannelTwoWay(channel.kind, channel.mode);
											const supportedTwoWay = getTwoWayModeForKind(channel.kind);
											const editEffectiveMode: MessagingChannelMode =
												supportedTwoWay && editChannelMode === supportedTwoWay
													? supportedTwoWay
													: "webhook";
											const editIsTwoWay = isChannelTwoWay(channel.kind, editEffectiveMode);
											const targetLabel =
												channel.kind === "telegram"
													? channel.chatId
													: channel.kind === "feishu" && channel.mode === "ws"
														? channel.appId
															? `${channel.domain === "lark" ? "Lark" : "Feishu"} · ${channel.appId}`
															: null
														: channelTwoWay
															? channel.allowedChannelIds && channel.allowedChannelIds.length > 0
																? channel.allowedChannelIds.join(", ")
																: null
															: channel.webhookUrl;
											const deliveryHistory = liveStatus?.deliveryHistory ?? [];
											const historyOpen = Boolean(expandedChannelHistoryIds[channel.id]);
											const queuedBriefings = liveStatus?.queuedBriefings ?? 0;
											const queuedApprovals = liveStatus?.queuedApprovals ?? 0;
											const missingTwoWayAllowlist =
												channel.enabled &&
												channelTwoWay &&
												(channel.kind === "telegram"
													? parseChatIds(channel.chatId ?? "").length === 0
													: (channel.allowedChannelIds?.length ?? 0) === 0 &&
														(channel.allowedUserIds?.length ?? 0) === 0);
											const onlyUserIdsAllowlist =
												channel.enabled &&
												channelTwoWay &&
												channel.kind !== "telegram" &&
												(channel.allowedChannelIds?.length ?? 0) === 0 &&
												(channel.allowedUserIds?.length ?? 0) > 0;
											const editParsedAllowedChannels = parseChatIds(editAllowedChannelIds);
											const editParsedAllowedUsers = parseChatIds(editAllowedUserIds);
											const editMissingAllowlist =
												editParsedAllowedChannels.length === 0 && editParsedAllowedUsers.length === 0;
											const editOnlyUsersAllowlist =
												editParsedAllowedChannels.length === 0 && editParsedAllowedUsers.length > 0;
											return (
												<div
													key={channel.id}
													data-executive-channel={channel.id}
													className="flex flex-col gap-1.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2.5 py-2"
												>
													<div className="flex items-center justify-between gap-2">
														<div className="min-w-0 flex-1">
															<div className="flex flex-wrap items-center gap-1.5">
																<span className="truncate text-omp-xs font-medium text-(--omp-text)">
																	{channel.name}
																</span>
																<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-text-secondary)">
																	{t(`bots.executive.channels.kind.${channel.kind}`)}
																</span>
																{channel.mode && channel.mode !== "webhook" && (
																	<span
																		data-channel-mode={channel.mode}
																		className="rounded border border-(--omp-accent)/35 bg-(--omp-accent-dim)/60 px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)"
																	>
																		{t(
																			`bots.executive.channels.mode.${channel.mode}` as Parameters<
																				typeof t
																			>[0],
																		)}
																	</span>
																)}
																<span
																	data-channel-capability={channelTwoWay ? "two-way" : "outbound-only"}
																	className={cx(
																		"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
																		channelTwoWay
																			? "bg-(--omp-accent-dim) text-(--omp-accent)"
																			: "bg-(--omp-selected-bg) text-(--omp-muted)",
																	)}
																>
																	{channelTwoWay
																		? t("bots.executive.channels.capTwoWay")
																		: t("bots.executive.channels.capOutboundOnly")}
																</span>
																<span
																	className={cx(
																		"rounded-full px-1.5 py-0.5 font-medium",
																		liveStatus?.running
																			? "bg-(--omp-success-dim) text-(--omp-success)"
																			: "bg-(--omp-selected-bg) text-(--omp-muted)",
																	)}
																>
																	{liveStatus?.running
																		? t("bots.executive.channels.running")
																		: t("bots.executive.channels.stopped")}
																</span>
																{missingTwoWayAllowlist && (
																	<span
																		data-channel-allowlist-misconfigured={channel.id}
																		title={t("bots.executive.channels.allowlistMisconfiguredHint")}
																		className="inline-flex items-center gap-0.5 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
																	>
																		<AlertTriangle size={10} />
																		{t("bots.executive.channels.allowlistMisconfigured")}
																	</span>
																)}
																{liveStatus?.inQuietHours && (
																	<span
																		data-channel-quiet-hours={channel.id}
																		className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
																	>
																		{t("bots.executive.channels.quietHoursBadge")}
																	</span>
																)}
																{queuedBriefings > 0 && (
																	<span
																		data-channel-queued-briefings={channel.id}
																		className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-accent) tabular-nums"
																	>
																		{t("bots.executive.channels.queuedBriefings", {
																			count: queuedBriefings,
																		})}
																	</span>
																)}
																{queuedApprovals > 0 && (
																	<span
																		data-channel-queued-approvals={channel.id}
																		className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-warning) tabular-nums"
																	>
																		{t("bots.executive.channels.queuedApprovals", {
																			count: queuedApprovals,
																		})}
																	</span>
																)}
															</div>
															{targetLabel && (
																<div className="mt-0.5 truncate font-mono text-omp-xxs text-(--omp-muted)">
																	{targetLabel}
																</div>
															)}
															{missingTwoWayAllowlist && (
																<div
																	data-channel-allowlist-misconfigured-hint={channel.id}
																	className="mt-0.5 text-omp-xxs leading-snug text-(--omp-warning)"
																>
																	{t("bots.executive.channels.allowlistMisconfiguredHint")}
																</div>
															)}
															{onlyUserIdsAllowlist && (
																<div
																	data-channel-outbound-note={channel.id}
																	className="mt-0.5 text-omp-xxs leading-snug text-(--omp-muted)"
																>
																	{t("bots.executive.channels.outboundChannelNote")}
																</div>
															)}
															<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
																{liveStatus?.lastSentAt && (
																	<span data-channel-last-sent={channel.id} className="tabular-nums">
																		{t("bots.executive.channels.lastSent", {
																			time: new Date(liveStatus.lastSentAt).toLocaleString(),
																		})}
																	</span>
																)}
																{channel.botIds && channel.botIds.length > 0 && (
																	<span className="rounded bg-(--omp-selected-bg) px-1.5 py-px text-(--omp-text-secondary)">
																		{channel.botIds
																			.map(id => bots.find(b => b.id === id)?.name || id)
																			.join(", ")}
																	</span>
																)}
																{channel.eventTypes && channel.eventTypes.length > 0 && (
																	<span className="rounded bg-(--omp-selected-bg) px-1.5 py-px text-(--omp-text-secondary)">
																		{channel.eventTypes
																			.map(ev =>
																				t(
																					`bots.executive.channels.event.${ev}` as Parameters<
																						typeof t
																					>[0],
																				),
																			)
																			.join(", ")}
																	</span>
																)}
																{channel.minTier && (
																	<span className="rounded bg-(--omp-selected-bg) px-1.5 py-px text-(--omp-text-secondary)">
																		≥{" "}
																		{t(
																			`bots.briefings.tier.${channel.minTier}` as Parameters<
																				typeof t
																			>[0],
																		)}
																	</span>
																)}
															</div>
														</div>

														<div className="flex shrink-0 items-center gap-1">
															<Button
																type="button"
																size="sm"
																variant="ghost"
																disabled={
																	isTesting || testingChannelId !== null || isRemoteDisconnected
																}
																onClick={() => void handleTestChannel(channel)}
															>
																{isTesting ? (
																	<Spinner size="sm" className="mr-1" />
																) : (
																	<Send size={11} className="mr-1" />
																)}
																{isTesting
																	? t("bots.executive.channels.testing")
																	: t("bots.executive.channels.test")}
															</Button>
															<button
																type="button"
																data-executive-channel-edit={channel.id}
																disabled={channelSaving || isRemoteDisconnected}
																aria-label={t("bots.executive.channels.edit")}
																title={t("bots.executive.channels.edit")}
																onClick={() =>
																	isEditing ? setEditingChannelId(null) : startEditingChannel(channel)
																}
																className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
															>
																<Pencil size={12} />
															</button>
															<button
																type="button"
																role="switch"
																disabled={channelSaving || isRemoteDisconnected}
																aria-checked={channel.enabled}
																aria-label={channel.name}
																onClick={() => void handleToggleChannel(channel)}
																className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:opacity-50"
															>
																<SwitchTrack on={channel.enabled} />
															</button>
															<button
																type="button"
																disabled={channelSaving || isRemoteDisconnected}
																aria-label={t("bots.executive.channels.delete")}
																title={t("bots.executive.channels.delete")}
																onClick={() => void handleDeleteChannel(channel.id)}
																className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-50"
															>
																<Trash2 size={12} />
															</button>
														</div>
													</div>

													{isEditing && (
														<form
															data-executive-edit-channel-form={channel.id}
															onSubmit={event => void handleSaveEditedChannel(event, channel)}
															className="mt-1 flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2"
														>
															<div className="flex flex-col gap-1">
																<label
																	htmlFor={`${fieldId}-edit-name-${channel.id}`}
																	className="text-(--omp-muted)"
																>
																	{t("bots.executive.channels.name")}
																</label>
																<Input
																	id={`${fieldId}-edit-name-${channel.id}`}
																	compact
																	value={editChannelName}
																	onChange={event => setEditChannelName(event.target.value)}
																	placeholder={t(`bots.executive.channels.kind.${channel.kind}`)}
																/>
															</div>

															{supportedTwoWay && (
																<div className="flex flex-col gap-1">
																	<div className="flex flex-wrap items-center justify-between gap-1.5">
																		<span className="text-(--omp-muted)">
																			{t("bots.executive.channels.mode")}
																		</span>
																		<span
																			data-channel-edit-capability={
																				editIsTwoWay ? "two-way" : "outbound-only"
																			}
																			className={cx(
																				"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
																				editIsTwoWay
																					? "bg-(--omp-accent-dim) text-(--omp-accent)"
																					: "bg-(--omp-selected-bg) text-(--omp-muted)",
																			)}
																		>
																			{editIsTwoWay
																				? t("bots.executive.channels.capTwoWay")
																				: t("bots.executive.channels.capOutboundOnly")}
																		</span>
																	</div>
																	<div className="flex flex-wrap gap-1.5">
																		{(["webhook", supportedTwoWay] as const).map(modeOpt => (
																			<button
																				key={modeOpt}
																				type="button"
																				data-channel-edit-mode-option={modeOpt}
																				aria-pressed={editEffectiveMode === modeOpt}
																				disabled={channelSaving}
																				onClick={() => setEditChannelMode(modeOpt)}
																				className={cx(
																					"rounded-md border px-2 py-1 text-omp-xxs font-medium transition-colors",
																					editEffectiveMode === modeOpt
																						? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
																						: "border-(--omp-border-muted) bg-(--omp-input-bg) text-(--omp-muted) hover:text-(--omp-text)",
																				)}
																			>
																				{t(
																					`bots.executive.channels.mode.${modeOpt}` as Parameters<
																						typeof t
																					>[0],
																				)}
																			</button>
																		))}
																	</div>
																</div>
															)}

															{channel.kind === "telegram" ? (
																<>
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-edit-token-${channel.id}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.botToken")}
																		</label>
																		<Input
																			id={`${fieldId}-edit-token-${channel.id}`}
																			compact
																			type="password"
																			value={editBotToken}
																			onChange={event => setEditBotToken(event.target.value)}
																			placeholder={
																				channel.botTokenConfigured
																					? t("bots.executive.channels.tokenKeepHint")
																					: t("bots.executive.channels.botTokenPlaceholder")
																			}
																		/>
																	</div>
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-edit-chats-${channel.id}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.allowedChatIds")}
																		</label>
																		<Input
																			id={`${fieldId}-edit-chats-${channel.id}`}
																			compact
																			value={editAllowedChatIds}
																			onChange={event => setEditAllowedChatIds(event.target.value)}
																			placeholder={t(
																				"bots.executive.channels.allowedChatIdsPlaceholder",
																			)}
																		/>
																		{parseChatIds(editAllowedChatIds).length === 0 && (
																			<span className="text-(--omp-warning)">
																				{t("bots.executive.channels.allowedChatIdsRequired")}
																			</span>
																		)}
																	</div>
																</>
															) : channel.kind === "slack" && editEffectiveMode === "socket" ? (
																<>
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-edit-app-token-${channel.id}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.appToken")}
																		</label>
																		<Input
																			id={`${fieldId}-edit-app-token-${channel.id}`}
																			data-channel-edit-app-token={channel.id}
																			compact
																			type="password"
																			value={editAppToken}
																			onChange={event => setEditAppToken(event.target.value)}
																			placeholder={
																				channel.appTokenConfigured
																					? t("bots.executive.channels.tokenKeepHint")
																					: t("bots.executive.channels.appTokenPlaceholder")
																			}
																		/>
																	</div>
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-edit-bot-token-${channel.id}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.botToken")}
																		</label>
																		<Input
																			id={`${fieldId}-edit-bot-token-${channel.id}`}
																			data-channel-edit-bot-token={channel.id}
																			compact
																			type="password"
																			value={editBotToken}
																			onChange={event => setEditBotToken(event.target.value)}
																			placeholder={
																				channel.botTokenConfigured
																					? t("bots.executive.channels.tokenKeepHint")
																					: t("bots.executive.channels.botTokenPlaceholder")
																			}
																		/>
																	</div>
																	<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-allow-ch-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.allowedChannelIds")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-allow-ch-${channel.id}`}
																				data-channel-edit-allowed-channels={channel.id}
																				compact
																				value={editAllowedChannelIds}
																				onChange={event =>
																					setEditAllowedChannelIds(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.allowedChannelIdsPlaceholder",
																				)}
																			/>
																		</div>
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-allow-u-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.allowedUserIds")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-allow-u-${channel.id}`}
																				data-channel-edit-allowed-users={channel.id}
																				compact
																				value={editAllowedUserIds}
																				onChange={event =>
																					setEditAllowedUserIds(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.allowedUserIdsPlaceholder",
																				)}
																			/>
																		</div>
																	</div>
																	{editMissingAllowlist && (
																		<span
																			data-channel-edit-allowlist-required={channel.id}
																			className="text-(--omp-warning)"
																		>
																			{t("bots.executive.channels.allowlistRequired")}
																		</span>
																	)}
																	{editOnlyUsersAllowlist && (
																		<span
																			data-channel-edit-outbound-note={channel.id}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.outboundChannelNote")}
																		</span>
																	)}
																</>
															) : channel.kind === "discord" && editEffectiveMode === "gateway" ? (
																<>
																	<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-dc-token-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.botToken")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-dc-token-${channel.id}`}
																				data-channel-edit-bot-token={channel.id}
																				compact
																				type="password"
																				value={editBotToken}
																				onChange={event => setEditBotToken(event.target.value)}
																				placeholder={
																					channel.botTokenConfigured
																						? t("bots.executive.channels.tokenKeepHint")
																						: t("bots.executive.channels.botTokenPlaceholder")
																				}
																			/>
																		</div>
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-dc-intents-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.intents")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-dc-intents-${channel.id}`}
																				data-channel-edit-intents={channel.id}
																				compact
																				type="number"
																				min={0}
																				value={editDiscordIntents}
																				onChange={event =>
																					setEditDiscordIntents(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.intentsPlaceholder",
																				)}
																			/>
																		</div>
																	</div>
																	<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-dc-ch-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.allowedChannelIds")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-dc-ch-${channel.id}`}
																				data-channel-edit-allowed-channels={channel.id}
																				compact
																				value={editAllowedChannelIds}
																				onChange={event =>
																					setEditAllowedChannelIds(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.allowedChannelIdsPlaceholder",
																				)}
																			/>
																		</div>
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-dc-u-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.allowedUserIds")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-dc-u-${channel.id}`}
																				data-channel-edit-allowed-users={channel.id}
																				compact
																				value={editAllowedUserIds}
																				onChange={event =>
																					setEditAllowedUserIds(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.allowedUserIdsPlaceholder",
																				)}
																			/>
																		</div>
																	</div>
																	{editMissingAllowlist && (
																		<span
																			data-channel-edit-allowlist-required={channel.id}
																			className="text-(--omp-warning)"
																		>
																			{t("bots.executive.channels.allowlistRequired")}
																		</span>
																	)}
																	{editOnlyUsersAllowlist && (
																		<span
																			data-channel-edit-outbound-note={channel.id}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.outboundChannelNote")}
																		</span>
																	)}
																</>
															) : channel.kind === "feishu" && editEffectiveMode === "ws" ? (
																<>
																	<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																		<label className="flex flex-col gap-1">
																			<span className="text-(--omp-muted)">
																				{t("bots.executive.channels.domain")}
																			</span>
																			<select
																				data-channel-edit-domain={channel.id}
																				value={editFeishuDomain}
																				onChange={event =>
																					setEditFeishuDomain(
																						event.target.value as "feishu" | "lark",
																					)
																				}
																				className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
																			>
																				<option value="feishu">
																					{t("bots.executive.channels.domain.feishu")}
																				</option>
																				<option value="lark">
																					{t("bots.executive.channels.domain.lark")}
																				</option>
																			</select>
																		</label>
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-fs-appid-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.appId")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-fs-appid-${channel.id}`}
																				data-channel-edit-app-id={channel.id}
																				compact
																				value={editAppId}
																				onChange={event => setEditAppId(event.target.value)}
																				placeholder={t("bots.executive.channels.appIdPlaceholder")}
																			/>
																		</div>
																	</div>
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-edit-fs-secret-${channel.id}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.appSecret")}
																		</label>
																		<Input
																			id={`${fieldId}-edit-fs-secret-${channel.id}`}
																			data-channel-edit-app-secret={channel.id}
																			compact
																			type="password"
																			value={editAppSecret}
																			onChange={event => setEditAppSecret(event.target.value)}
																			placeholder={
																				channel.appSecretConfigured
																					? t("bots.executive.channels.secretKeepHint")
																					: t("bots.executive.channels.appSecretPlaceholder")
																			}
																		/>
																	</div>
																	<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-fs-ch-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.allowedChannelIds")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-fs-ch-${channel.id}`}
																				data-channel-edit-allowed-channels={channel.id}
																				compact
																				value={editAllowedChannelIds}
																				onChange={event =>
																					setEditAllowedChannelIds(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.allowedChannelIdsPlaceholder",
																				)}
																			/>
																		</div>
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-fs-u-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.allowedUserIds")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-fs-u-${channel.id}`}
																				data-channel-edit-allowed-users={channel.id}
																				compact
																				value={editAllowedUserIds}
																				onChange={event =>
																					setEditAllowedUserIds(event.target.value)
																				}
																				placeholder={t(
																					"bots.executive.channels.allowedUserIdsPlaceholder",
																				)}
																			/>
																		</div>
																	</div>
																	{editMissingAllowlist && (
																		<span
																			data-channel-edit-allowlist-required={channel.id}
																			className="text-(--omp-warning)"
																		>
																			{t("bots.executive.channels.allowlistRequired")}
																		</span>
																	)}
																	{editOnlyUsersAllowlist && (
																		<span
																			data-channel-edit-outbound-note={channel.id}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.outboundChannelNote")}
																		</span>
																	)}
																</>
															) : (
																<>
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-edit-url-${channel.id}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.executive.channels.webhookUrl")}
																		</label>
																		<Input
																			id={`${fieldId}-edit-url-${channel.id}`}
																			compact
																			value={editWebhookUrl}
																			onChange={event => setEditWebhookUrl(event.target.value)}
																			placeholder={t(
																				"bots.executive.channels.webhookUrlPlaceholder",
																			)}
																		/>
																	</div>
																	{(channel.kind === "feishu" || channel.kind === "webhook") && (
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-edit-secret-${channel.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.executive.channels.signingSecret")}
																			</label>
																			<Input
																				id={`${fieldId}-edit-secret-${channel.id}`}
																				compact
																				type="password"
																				value={editSigningSecret}
																				onChange={event => setEditSigningSecret(event.target.value)}
																				placeholder={
																					channel.botTokenConfigured
																						? t("bots.executive.channels.secretKeepHint")
																						: t(
																								"bots.executive.channels.signingSecretPlaceholder",
																							)
																				}
																			/>
																		</div>
																	)}
																</>
															)}

															{/* Per-channel Routing Filters (F-23) */}
															<div className="flex flex-col gap-1.5 rounded-lg border border-(--omp-border-muted)/70 bg-(--omp-input-bg) p-2">
																<div className="font-medium text-(--omp-text-secondary)">
																	{t("bots.executive.channels.routingTitle")}
																</div>
																{bots.length > 0 && (
																	<div className="flex flex-col gap-1">
																		<span className="text-(--omp-muted)">
																			{t("bots.executive.channels.filterBots")}
																		</span>
																		<div className="flex flex-wrap gap-x-3 gap-y-1">
																			{bots.map(bot => (
																				<label
																					key={bot.id}
																					className="inline-flex cursor-pointer items-center gap-1 text-(--omp-text-secondary)"
																				>
																					<input
																						type="checkbox"
																						data-channel-edit-filter-bot={bot.id}
																						checked={editChannelBotIds.includes(bot.id)}
																						disabled={channelSaving}
																						onChange={() =>
																							setEditChannelBotIds(prev =>
																								prev.includes(bot.id)
																									? prev.filter(id => id !== bot.id)
																									: [...prev, bot.id],
																							)
																						}
																						className="accent-(--omp-accent)"
																					/>
																					<span>{bot.name}</span>
																				</label>
																			))}
																		</div>
																	</div>
																)}
																<div className="flex flex-col gap-1">
																	<span className="text-(--omp-muted)">
																		{t("bots.executive.channels.filterEvents")}
																	</span>
																	<div className="flex flex-wrap gap-x-3 gap-y-1">
																		{CHANNEL_EVENT_TYPES.map(evType => (
																			<label
																				key={evType}
																				className="inline-flex cursor-pointer items-center gap-1 text-(--omp-text-secondary)"
																			>
																				<input
																					type="checkbox"
																					data-channel-edit-filter-event={evType}
																					checked={editChannelEventTypes.includes(evType)}
																					disabled={channelSaving}
																					onChange={() =>
																						setEditChannelEventTypes(prev =>
																							prev.includes(evType)
																								? prev.filter(item => item !== evType)
																								: [...prev, evType],
																						)
																					}
																					className="accent-(--omp-accent)"
																				/>
																				<span>
																					{t(
																						`bots.executive.channels.event.${evType}` as Parameters<
																							typeof t
																						>[0],
																					)}
																				</span>
																			</label>
																		))}
																	</div>
																</div>
																<label className="flex flex-col gap-1">
																	<span className="text-(--omp-muted)">
																		{t("bots.executive.channels.minTier")}
																	</span>
																	<select
																		data-channel-edit-filter-min-tier=""
																		value={editChannelMinTier}
																		disabled={channelSaving}
																		onChange={e =>
																			setEditChannelMinTier(e.target.value as "" | BotBriefingTier)
																		}
																		className="h-7 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 text-omp-xxs text-(--omp-text)"
																	>
																		<option value="">
																			{t("bots.executive.channels.minTierAll")}
																		</option>
																		{CHANNEL_MIN_TIERS.map(tier => (
																			<option key={tier} value={tier}>
																				{t(
																					`bots.briefings.tier.${tier}` as Parameters<typeof t>[0],
																				)}
																			</option>
																		))}
																	</select>
																</label>
															</div>

															<div className="flex items-center justify-end gap-2 pt-0.5">
																<Button
																	type="button"
																	size="sm"
																	variant="ghost"
																	disabled={channelSaving}
																	onClick={() => setEditingChannelId(null)}
																>
																	{t("common.cancel")}
																</Button>
																<Button
																	type="submit"
																	size="sm"
																	variant="primary"
																	disabled={!canSubmitEditedChannel(channel)}
																>
																	{channelSaving && <Spinner size="sm" className="mr-1.5" />}
																	{t("bots.executive.channels.saveChanges")}
																</Button>
															</div>
														</form>
													)}

													{/* Expandable Delivery History Ring-Buffer Viewer (F-23) */}
													<div className="border-t border-(--omp-border-muted)/50 pt-1">
														<button
															type="button"
															data-channel-delivery-history-toggle={channel.id}
															aria-expanded={historyOpen}
															onClick={() =>
																setExpandedChannelHistoryIds(prev => ({
																	...prev,
																	[channel.id]: !prev[channel.id],
																}))
															}
															className="inline-flex items-center gap-1 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
														>
															{historyOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
															<FileText size={10} />
															<span>
																{t("bots.executive.channels.deliveryHistory", {
																	count: deliveryHistory.length,
																})}
															</span>
														</button>
														{historyOpen && (
															<div
																data-channel-delivery-history={channel.id}
																className="mt-1.5 max-h-40 space-y-1 overflow-y-auto rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) p-2"
															>
																{deliveryHistory.length === 0 ? (
																	<div className="text-(--omp-dim)">
																		{t("bots.executive.channels.deliveryHistoryEmpty")}
																	</div>
																) : (
																	[...deliveryHistory].reverse().map(record => (
																		<div
																			key={record.id}
																			data-channel-delivery-record={record.id}
																			className="flex flex-col gap-0.5 border-b border-(--omp-border-muted)/40 pb-1 last:border-b-0 last:pb-0"
																		>
																			<div className="flex flex-wrap items-center justify-between gap-1.5">
																				<div className="flex items-center gap-1.5">
																					<span
																						className={cx(
																							"rounded-full px-1.5 py-px font-medium",
																							record.suppressed
																								? "bg-(--omp-warning-dim) text-(--omp-warning)"
																								: record.ok
																									? "bg-(--omp-success-dim) text-(--omp-success)"
																									: "bg-(--omp-error-dim) text-(--omp-error)",
																						)}
																					>
																						{record.suppressed
																							? t("bots.executive.channels.deliverySuppressed", {
																									reason: record.suppressed,
																								})
																							: record.ok
																								? t("bots.executive.channels.deliveryOk")
																								: t("bots.executive.channels.deliveryFailed")}
																					</span>
																					<span className="font-mono text-(--omp-text-secondary)">
																						{record.kind}
																					</span>
																					{record.statusCode !== undefined && (
																						<span className="font-mono text-(--omp-dim)">
																							HTTP {record.statusCode}
																						</span>
																					)}
																					{record.botId && (
																						<span className="text-(--omp-muted)">
																							·{" "}
																							{bots.find(b => b.id === record.botId)?.name ??
																								record.botId}
																						</span>
																					)}
																				</div>
																				<span className="font-mono text-(--omp-dim) tabular-nums">
																					{new Date(record.ts).toLocaleTimeString()}
																				</span>
																			</div>
																			{record.summary && (
																				<div className="truncate text-(--omp-text-secondary)">
																					{record.summary}
																				</div>
																			)}
																			{record.error && (
																				<div className="break-words text-(--omp-error)">
																					{record.error}
																				</div>
																			)}
																		</div>
																	))
																)}
															</div>
														)}
													</div>

													{liveStatus?.lastError && (
														<div className="text-(--omp-error)">{liveStatus.lastError}</div>
													)}

													{feedback && (
														<div
															className={cx(
																"rounded-md px-2 py-1",
																feedback.ok
																	? "bg-(--omp-success-dim) text-(--omp-success)"
																	: "bg-(--omp-error-dim) text-(--omp-error)",
															)}
														>
															{feedback.message}
														</div>
													)}
												</div>
											);
										})}
									</div>
								)}

								{addChannelOpen && (
									<form
										data-executive-add-channel-form=""
										onSubmit={event => void handleAddChannel(event)}
										className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) p-2.5"
									>
										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											<label className="flex flex-col gap-1">
												<span className="text-(--omp-muted)">{t("bots.executive.channels.title")}</span>
												<select
													data-channel-add-kind=""
													value={newChannelKind}
													onChange={event => {
														setNewChannelKind(event.target.value as MessagingChannelKind);
														setNewChannelMode("webhook");
													}}
													className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
												>
													{CHANNEL_KINDS.map(kind => (
														<option key={kind} value={kind}>
															{t(`bots.executive.channels.kind.${kind}`)}
														</option>
													))}
												</select>
											</label>
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-ch-name`} className="text-(--omp-muted)">
													{t("bots.executive.channels.name")}
												</label>
												<Input
													id={`${fieldId}-ch-name`}
													compact
													value={newChannelName}
													onChange={event => setNewChannelName(event.target.value)}
													placeholder={t(`bots.executive.channels.kind.${newChannelKind}`)}
												/>
											</div>
										</div>

										{(() => {
											const addSupportedTwoWay = getTwoWayModeForKind(newChannelKind);
											const addIsTwoWay = isChannelTwoWay(newChannelKind, newChannelEffectiveMode);
											return (
												<div className="flex flex-col gap-1.5">
													<div className="flex flex-wrap items-center justify-between gap-1.5">
														{addSupportedTwoWay ? (
															<span className="text-(--omp-muted)">
																{t("bots.executive.channels.mode")}
															</span>
														) : (
															<span />
														)}
														<span
															data-channel-capability={addIsTwoWay ? "two-way" : "outbound-only"}
															className={cx(
																"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
																addIsTwoWay
																	? "bg-(--omp-accent-dim) text-(--omp-accent)"
																	: "bg-(--omp-selected-bg) text-(--omp-muted)",
															)}
														>
															{addIsTwoWay
																? t("bots.executive.channels.capTwoWay")
																: t("bots.executive.channels.capOutboundOnly")}
														</span>
													</div>
													{addSupportedTwoWay && (
														<div className="flex flex-wrap gap-1.5">
															{(["webhook", addSupportedTwoWay] as const).map(modeOpt => (
																<button
																	key={modeOpt}
																	type="button"
																	data-channel-mode-option={modeOpt}
																	aria-pressed={newChannelEffectiveMode === modeOpt}
																	disabled={channelSaving}
																	onClick={() => setNewChannelMode(modeOpt)}
																	className={cx(
																		"rounded-md border px-2 py-1 text-omp-xxs font-medium transition-colors",
																		newChannelEffectiveMode === modeOpt
																			? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
																			: "border-(--omp-border-muted) bg-(--omp-input-bg) text-(--omp-muted) hover:text-(--omp-text)",
																	)}
																>
																	{t(
																		`bots.executive.channels.mode.${modeOpt}` as Parameters<
																			typeof t
																		>[0],
																	)}
																</button>
															))}
														</div>
													)}
												</div>
											);
										})()}

										{newChannelKind === "telegram" ? (
											<>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-tg-token`} className="text-(--omp-muted)">
														{t("bots.executive.channels.botToken")}
													</label>
													<Input
														id={`${fieldId}-tg-token`}
														compact
														type="password"
														value={newBotToken}
														onChange={event => setNewBotToken(event.target.value)}
														placeholder={t("bots.executive.channels.botTokenPlaceholder")}
													/>
												</div>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-tg-chats`} className="text-(--omp-muted)">
														{t("bots.executive.channels.allowedChatIds")}
													</label>
													<Input
														id={`${fieldId}-tg-chats`}
														compact
														required
														value={newAllowedChatIds}
														onChange={event => setNewAllowedChatIds(event.target.value)}
														placeholder={t("bots.executive.channels.allowedChatIdsPlaceholder")}
													/>
													{parsedNewAllowedChatIds.length === 0 && (
														<span className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedChatIdsRequired")}
														</span>
													)}
												</div>
											</>
										) : newChannelKind === "slack" && newChannelEffectiveMode === "socket" ? (
											<>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-sl-app-token`} className="text-(--omp-muted)">
														{t("bots.executive.channels.appToken")}
													</label>
													<Input
														id={`${fieldId}-sl-app-token`}
														data-channel-app-token=""
														compact
														type="password"
														value={newAppToken}
														onChange={event => setNewAppToken(event.target.value)}
														placeholder={t("bots.executive.channels.appTokenPlaceholder")}
													/>
												</div>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-sl-bot-token`} className="text-(--omp-muted)">
														{t("bots.executive.channels.botToken")}
													</label>
													<Input
														id={`${fieldId}-sl-bot-token`}
														data-channel-bot-token=""
														compact
														type="password"
														value={newBotToken}
														onChange={event => setNewBotToken(event.target.value)}
														placeholder={t("bots.executive.channels.botTokenPlaceholder")}
													/>
												</div>
												<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-sl-allow-ch`} className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedChannelIds")}
														</label>
														<Input
															id={`${fieldId}-sl-allow-ch`}
															data-channel-allowed-channels=""
															compact
															value={newAllowedChannelIds}
															onChange={event => setNewAllowedChannelIds(event.target.value)}
															placeholder={t("bots.executive.channels.allowedChannelIdsPlaceholder")}
														/>
													</div>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-sl-allow-u`} className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedUserIds")}
														</label>
														<Input
															id={`${fieldId}-sl-allow-u`}
															data-channel-allowed-users=""
															compact
															value={newAllowedUserIds}
															onChange={event => setNewAllowedUserIds(event.target.value)}
															placeholder={t("bots.executive.channels.allowedUserIdsPlaceholder")}
														/>
													</div>
												</div>
												{!hasNewTwoWayAllowlist && (
													<span data-channel-allowlist-required="" className="text-(--omp-warning)">
														{t("bots.executive.channels.allowlistRequired")}
													</span>
												)}
												{parsedNewAllowedChannels.length === 0 && parsedNewAllowedUsers.length > 0 && (
													<span data-channel-add-outbound-note="" className="text-(--omp-muted)">
														{t("bots.executive.channels.outboundChannelNote")}
													</span>
												)}
											</>
										) : newChannelKind === "discord" && newChannelEffectiveMode === "gateway" ? (
											<>
												<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-dc-bot-token`} className="text-(--omp-muted)">
															{t("bots.executive.channels.botToken")}
														</label>
														<Input
															id={`${fieldId}-dc-bot-token`}
															data-channel-bot-token=""
															compact
															type="password"
															value={newBotToken}
															onChange={event => setNewBotToken(event.target.value)}
															placeholder={t("bots.executive.channels.botTokenPlaceholder")}
														/>
													</div>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-dc-intents`} className="text-(--omp-muted)">
															{t("bots.executive.channels.intents")}
														</label>
														<Input
															id={`${fieldId}-dc-intents`}
															data-channel-intents=""
															compact
															type="number"
															min={0}
															value={newDiscordIntents}
															onChange={event => setNewDiscordIntents(event.target.value)}
															placeholder={t("bots.executive.channels.intentsPlaceholder")}
														/>
													</div>
												</div>
												<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-dc-allow-ch`} className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedChannelIds")}
														</label>
														<Input
															id={`${fieldId}-dc-allow-ch`}
															data-channel-allowed-channels=""
															compact
															value={newAllowedChannelIds}
															onChange={event => setNewAllowedChannelIds(event.target.value)}
															placeholder={t("bots.executive.channels.allowedChannelIdsPlaceholder")}
														/>
													</div>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-dc-allow-u`} className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedUserIds")}
														</label>
														<Input
															id={`${fieldId}-dc-allow-u`}
															data-channel-allowed-users=""
															compact
															value={newAllowedUserIds}
															onChange={event => setNewAllowedUserIds(event.target.value)}
															placeholder={t("bots.executive.channels.allowedUserIdsPlaceholder")}
														/>
													</div>
												</div>
												{!hasNewTwoWayAllowlist && (
													<span data-channel-allowlist-required="" className="text-(--omp-warning)">
														{t("bots.executive.channels.allowlistRequired")}
													</span>
												)}
												{parsedNewAllowedChannels.length === 0 && parsedNewAllowedUsers.length > 0 && (
													<span data-channel-add-outbound-note="" className="text-(--omp-muted)">
														{t("bots.executive.channels.outboundChannelNote")}
													</span>
												)}
											</>
										) : newChannelKind === "feishu" && newChannelEffectiveMode === "ws" ? (
											<>
												<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
													<label className="flex flex-col gap-1">
														<span className="text-(--omp-muted)">
															{t("bots.executive.channels.domain")}
														</span>
														<select
															data-channel-domain=""
															value={newFeishuDomain}
															onChange={event =>
																setNewFeishuDomain(event.target.value as "feishu" | "lark")
															}
															className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
														>
															<option value="feishu">
																{t("bots.executive.channels.domain.feishu")}
															</option>
															<option value="lark">{t("bots.executive.channels.domain.lark")}</option>
														</select>
													</label>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-fs-appid`} className="text-(--omp-muted)">
															{t("bots.executive.channels.appId")}
														</label>
														<Input
															id={`${fieldId}-fs-appid`}
															data-channel-app-id=""
															compact
															value={newAppId}
															onChange={event => setNewAppId(event.target.value)}
															placeholder={t("bots.executive.channels.appIdPlaceholder")}
														/>
													</div>
												</div>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-fs-secret`} className="text-(--omp-muted)">
														{t("bots.executive.channels.appSecret")}
													</label>
													<Input
														id={`${fieldId}-fs-secret`}
														data-channel-app-secret=""
														compact
														type="password"
														value={newAppSecret}
														onChange={event => setNewAppSecret(event.target.value)}
														placeholder={t("bots.executive.channels.appSecretPlaceholder")}
													/>
												</div>
												<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-fs-allow-ch`} className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedChannelIds")}
														</label>
														<Input
															id={`${fieldId}-fs-allow-ch`}
															data-channel-allowed-channels=""
															compact
															value={newAllowedChannelIds}
															onChange={event => setNewAllowedChannelIds(event.target.value)}
															placeholder={t("bots.executive.channels.allowedChannelIdsPlaceholder")}
														/>
													</div>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-fs-allow-u`} className="text-(--omp-muted)">
															{t("bots.executive.channels.allowedUserIds")}
														</label>
														<Input
															id={`${fieldId}-fs-allow-u`}
															data-channel-allowed-users=""
															compact
															value={newAllowedUserIds}
															onChange={event => setNewAllowedUserIds(event.target.value)}
															placeholder={t("bots.executive.channels.allowedUserIdsPlaceholder")}
														/>
													</div>
												</div>
												{!hasNewTwoWayAllowlist && (
													<span data-channel-allowlist-required="" className="text-(--omp-warning)">
														{t("bots.executive.channels.allowlistRequired")}
													</span>
												)}
												{parsedNewAllowedChannels.length === 0 && parsedNewAllowedUsers.length > 0 && (
													<span data-channel-add-outbound-note="" className="text-(--omp-muted)">
														{t("bots.executive.channels.outboundChannelNote")}
													</span>
												)}
											</>
										) : (
											<>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-wh-url`} className="text-(--omp-muted)">
														{t("bots.executive.channels.webhookUrl")}
													</label>
													<Input
														id={`${fieldId}-wh-url`}
														compact
														value={newWebhookUrl}
														onChange={event => setNewWebhookUrl(event.target.value)}
														placeholder={t("bots.executive.channels.webhookUrlPlaceholder")}
													/>
												</div>
												{(newChannelKind === "feishu" || newChannelKind === "webhook") && (
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-wh-secret`} className="text-(--omp-muted)">
															{t("bots.executive.channels.signingSecret")}
														</label>
														<Input
															id={`${fieldId}-wh-secret`}
															compact
															type="password"
															value={newSigningSecret}
															onChange={event => setNewSigningSecret(event.target.value)}
															placeholder={t("bots.executive.channels.signingSecretPlaceholder")}
														/>
													</div>
												)}
											</>
										)}

										{/* Per-channel Routing Filters for Add Channel (F-23) */}
										<div className="flex flex-col gap-1.5 rounded-lg border border-(--omp-border-muted)/70 bg-(--omp-input-bg) p-2">
											<div className="font-medium text-(--omp-text-secondary)">
												{t("bots.executive.channels.routingTitle")}
											</div>
											{bots.length > 0 && (
												<div className="flex flex-col gap-1">
													<span className="text-(--omp-muted)">
														{t("bots.executive.channels.filterBots")}
													</span>
													<div className="flex flex-wrap gap-x-3 gap-y-1">
														{bots.map(bot => (
															<label
																key={bot.id}
																className="inline-flex cursor-pointer items-center gap-1 text-(--omp-text-secondary)"
															>
																<input
																	type="checkbox"
																	data-channel-filter-bot={bot.id}
																	checked={newChannelBotIds.includes(bot.id)}
																	disabled={channelSaving}
																	onChange={() =>
																		setNewChannelBotIds(prev =>
																			prev.includes(bot.id)
																				? prev.filter(id => id !== bot.id)
																				: [...prev, bot.id],
																		)
																	}
																	className="accent-(--omp-accent)"
																/>
																<span>{bot.name}</span>
															</label>
														))}
													</div>
												</div>
											)}
											<div className="flex flex-col gap-1">
												<span className="text-(--omp-muted)">
													{t("bots.executive.channels.filterEvents")}
												</span>
												<div className="flex flex-wrap gap-x-3 gap-y-1">
													{CHANNEL_EVENT_TYPES.map(evType => (
														<label
															key={evType}
															className="inline-flex cursor-pointer items-center gap-1 text-(--omp-text-secondary)"
														>
															<input
																type="checkbox"
																data-channel-filter-event={evType}
																checked={newChannelEventTypes.includes(evType)}
																disabled={channelSaving}
																onChange={() =>
																	setNewChannelEventTypes(prev =>
																		prev.includes(evType)
																			? prev.filter(item => item !== evType)
																			: [...prev, evType],
																	)
																}
																className="accent-(--omp-accent)"
															/>
															<span>
																{t(
																	`bots.executive.channels.event.${evType}` as Parameters<typeof t>[0],
																)}
															</span>
														</label>
													))}
												</div>
											</div>
											<label className="flex flex-col gap-1">
												<span className="text-(--omp-muted)">{t("bots.executive.channels.minTier")}</span>
												<select
													data-channel-filter-min-tier=""
													value={newChannelMinTier}
													disabled={channelSaving}
													onChange={e => setNewChannelMinTier(e.target.value as "" | BotBriefingTier)}
													className="h-7 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 text-omp-xxs text-(--omp-text)"
												>
													<option value="">{t("bots.executive.channels.minTierAll")}</option>
													{CHANNEL_MIN_TIERS.map(tier => (
														<option key={tier} value={tier}>
															{t(`bots.briefings.tier.${tier}` as Parameters<typeof t>[0])}
														</option>
													))}
												</select>
											</label>
										</div>

										<div className="flex items-center justify-end gap-2 pt-0.5">
											<Button
												type="button"
												size="sm"
												variant="ghost"
												disabled={channelSaving}
												onClick={() => setAddChannelOpen(false)}
											>
												{t("common.cancel")}
											</Button>
											<Button type="submit" size="sm" variant="primary" disabled={!canSubmitChannel}>
												{channelSaving && <Spinner size="sm" className="mr-1.5" />}
												{t("bots.executive.channels.add")}
											</Button>
										</div>
									</form>
								)}
							</div>
						)}
					</div>

					{/* 7. Collapsed-by-default MCP External Access (M10) */}
					{showMcpSection && (
						<div
							data-host-mcp-access=""
							className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
						>
							<button
								type="button"
								data-host-mcp-toggle=""
								aria-expanded={mcpSectionOpen}
								onClick={() => setMcpSectionOpen(prev => !prev)}
								className="flex w-full items-center justify-between gap-2 text-left font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
							>
								<span className="inline-flex min-w-0 items-center gap-1.5">
									{mcpSectionOpen ? (
										<ChevronDown size={12} className="shrink-0" />
									) : (
										<ChevronRight size={12} className="shrink-0" />
									)}
									<KeyRound size={12} className="shrink-0 text-(--omp-accent)" />
									<span className="truncate">{t("bots.mcp.title")}</span>
								</span>
								<span
									data-host-mcp-status-pill=""
									className={cx(
										"shrink-0 rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
										mcpStatus?.enabled
											? "bg-(--omp-success-dim) text-(--omp-success)"
											: "bg-(--omp-selected-bg) text-(--omp-muted)",
									)}
								>
									{mcpStatus?.enabled ? t("bots.mcp.enabled") : t("bots.mcp.disabled")}
								</span>
							</button>

							{mcpSectionOpen && (
								<div
									data-host-mcp-body=""
									className="mt-2.5 flex flex-col gap-2.5 border-t border-(--omp-border-muted)/60 pt-2.5"
								>
									<p className="leading-snug text-(--omp-muted)">{t("bots.mcp.subtitle")}</p>

									{(mcpFormError || mcpError) && (
										<BotActionError
											message={mcpFormError ?? mcpError ?? ""}
											onDismiss={mcpFormError ? () => setMcpFormError(null) : undefined}
										/>
									)}

									{mcpLoading && !mcpStatus ? (
										<div className="flex items-center gap-1.5 py-1 text-(--omp-muted)">
											<Spinner size="sm" />
											<span>{t("common.loading")}</span>
										</div>
									) : !mcpStatus ? (
										<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
											{t("bots.mcp.legacyUnsupported")}
										</div>
									) : (
										<>
											{/* Enable/Disable Switch + Local Custom Port + Conflict Warning + Endpoint URL (F-19) */}
											<div className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5">
												<div className="flex items-center justify-between gap-2">
													<div className="flex items-center gap-1.5">
														<span className="font-medium text-(--omp-text)">
															{mcpStatus.enabled ? t("bots.mcp.enabled") : t("bots.mcp.disabled")}
														</span>
														{(!mcpStatus.enabled || !mcpStatus.endpointUrl) && (
															<span
																data-mcp-stopped-badge=""
																className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
															>
																{t("bots.mcp.stoppedBadge")}
															</span>
														)}
													</div>
													<button
														type="button"
														role="switch"
														data-mcp-enable-switch=""
														disabled={mcpToggling || mcpLoading}
														aria-checked={mcpStatus.enabled}
														aria-label={t("bots.mcp.title")}
														onClick={() => void handleToggleMcpEnabled()}
														className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:opacity-50"
													>
														<SwitchTrack on={mcpStatus.enabled} />
													</button>
												</div>

												{hostMode === "local" && (
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-mcp-port`} className="text-(--omp-muted)">
															{t("bots.mcp.portLabel")}
														</label>
														<div className="flex items-center gap-1.5">
															<Input
																id={`${fieldId}-mcp-port`}
																data-mcp-local-port=""
																compact
																type="number"
																min={1024}
																max={65535}
																step={1}
																disabled={mcpPortApplying || mcpLoading}
																value={mcpLocalPortInput}
																onChange={event => {
																	setMcpPortError(null);
																	setMcpLocalPortInput(event.target.value);
																}}
																wrapperClassName="w-28"
															/>
															<Button
																type="button"
																size="sm"
																variant="secondary"
																data-mcp-apply-port=""
																disabled={mcpPortApplying || mcpLoading}
																onClick={() => void handleApplyLocalMcpPort()}
															>
																{mcpPortApplying && <Spinner size="sm" className="mr-1" />}
																{t("bots.mcp.applyPort")}
															</Button>
														</div>
														{mcpPortError && (
															<div role="alert" className="text-omp-xxs text-(--omp-error)">
																{mcpPortError}
															</div>
														)}
													</div>
												)}

												{mcpStatus.portConflictWarning && (
													<div
														role="alert"
														data-mcp-port-conflict-warning=""
														className="flex items-start gap-1.5 rounded-md border border-(--omp-warning)/40 bg-(--omp-warning-dim) px-2 py-1.5 text-omp-xxs text-(--omp-warning)"
													>
														<AlertTriangle size={12} className="mt-0.5 shrink-0" />
														<span>{mcpStatus.portConflictWarning}</span>
													</div>
												)}

												<div className="flex flex-col gap-1">
													<span className="text-(--omp-muted)">{t("bots.mcp.endpoint")}</span>
													<div className="flex items-center gap-1.5">
														<code
															data-mcp-endpoint-url=""
															className="min-w-0 flex-1 truncate rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1 font-mono text-omp-xxs text-(--omp-text)"
														>
															{mcpEndpointUrl}
														</code>
														<Button
															type="button"
															size="sm"
															variant="secondary"
															data-mcp-copy-url=""
															onClick={() => copyMcpText("url", mcpEndpointUrl)}
														>
															{mcpCopiedField === "url" ? (
																<Check size={11} className="mr-1 text-(--omp-success)" />
															) : (
																<Copy size={11} className="mr-1" />
															)}
															{mcpCopiedField === "url" ? t("bots.mcp.copied") : t("bots.mcp.copyUrl")}
														</Button>
													</div>
												</div>
											</div>

											{/* One-time Created Bearer Token + Multi-Client Config Snippet Generator (F-19) */}
											{createdMcpResult && (
												<div
													data-mcp-created-secret=""
													className="flex flex-col gap-2 rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning-dim)/35 p-2.5"
												>
													<div className="flex items-start justify-between gap-2">
														<span className="inline-flex items-start gap-1.5 font-medium text-(--omp-warning)">
															<AlertTriangle size={12} className="mt-0.5 shrink-0" />
															<span>{t("bots.mcp.tokenOnceNotice")}</span>
														</span>
														<button
															type="button"
															aria-label={t("common.close")}
															onClick={() => setCreatedMcpResult(null)}
															className="shrink-0 text-(--omp-muted) hover:text-(--omp-text)"
														>
															×
														</button>
													</div>
													<div className="flex items-center gap-1.5">
														<code
															data-mcp-raw-token=""
															className="min-w-0 flex-1 truncate rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1 font-mono text-omp-xxs text-(--omp-text)"
														>
															{createdMcpResult.token}
														</code>
														<Button
															type="button"
															size="sm"
															variant="secondary"
															data-mcp-copy-token=""
															onClick={() => copyMcpText("token", createdMcpResult.token)}
														>
															{mcpCopiedField === "token" ? (
																<Check size={11} className="mr-1 text-(--omp-success)" />
															) : (
																<Copy size={11} className="mr-1" />
															)}
															{mcpCopiedField === "token"
																? t("bots.mcp.copied")
																: t("bots.mcp.copyToken")}
														</Button>
													</div>
													<div className="flex flex-col gap-1.5">
														<div className="flex flex-wrap items-center justify-between gap-1.5">
															<div className="flex flex-wrap items-center gap-1">
																{MCP_CLIENT_TABS.map(tab => (
																	<button
																		key={tab.id}
																		type="button"
																		data-mcp-created-client-tab={tab.id}
																		aria-pressed={mcpCreatedSnippetClient === tab.id}
																		onClick={() => setMcpCreatedSnippetClient(tab.id)}
																		className={cx(
																			"rounded-md border px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
																			mcpCreatedSnippetClient === tab.id
																				? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
																				: "border-(--omp-border-muted) text-(--omp-muted) hover:text-(--omp-text)",
																		)}
																	>
																		{tab.label}
																	</button>
																))}
															</div>
															<Button
																type="button"
																size="sm"
																variant="secondary"
																data-mcp-copy-snippet=""
																onClick={() => copyMcpText("snippet", mcpConfigSnippet)}
															>
																{mcpCopiedField === "snippet" ? (
																	<Check size={11} className="mr-1 text-(--omp-success)" />
																) : (
																	<Copy size={11} className="mr-1" />
																)}
																{mcpCopiedField === "snippet"
																	? t("bots.mcp.copied")
																	: t("bots.mcp.copyConfig")}
															</Button>
														</div>
														<pre
															data-mcp-json-snippet=""
															className="max-h-36 overflow-auto rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) p-2 font-mono text-omp-xxs text-(--omp-text-secondary)"
														>
															{mcpConfigSnippet}
														</pre>
													</div>
												</div>
											)}

											{/* Compact Create Token Grant Form (Multi-Bot Checkboxes) */}
											<form
												data-mcp-create-grant-form=""
												onSubmit={event => void handleCreateMcpGrant(event)}
												className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
											>
												<div className="font-medium text-(--omp-text)">{t("bots.mcp.createGrant")}</div>
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-mcp-name`} className="text-(--omp-muted)">
														{t("bots.mcp.grantName")}
													</label>
													<Input
														id={`${fieldId}-mcp-name`}
														data-mcp-grant-name=""
														compact
														maxLength={80}
														disabled={mcpSubmitting}
														value={mcpGrantName}
														onChange={event => setMcpGrantName(event.target.value)}
														placeholder={t("bots.mcp.grantNamePlaceholder")}
													/>
												</div>

												<div className="flex flex-col gap-1" data-mcp-bot-scope="">
													<span className="text-(--omp-muted)">{t("bots.mcp.botsScope")}</span>
													<div className="flex flex-wrap gap-x-3 gap-y-1.5">
														<label className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)">
															<input
																type="checkbox"
																data-mcp-bot-option="*"
																checked={mcpAllowedBotIds.includes("*")}
																disabled={mcpSubmitting}
																onChange={() =>
																	setMcpAllowedBotIds(prev => toggleBotScopeList(prev, "*"))
																}
																className="accent-(--omp-accent)"
															/>
															<span>{t("bots.mcp.allBots")}</span>
														</label>
														{bots.map(bot => (
															<label
																key={bot.id}
																className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)"
															>
																<input
																	type="checkbox"
																	data-mcp-bot-option={bot.id}
																	checked={
																		!mcpAllowedBotIds.includes("*") &&
																		mcpAllowedBotIds.includes(bot.id)
																	}
																	disabled={mcpSubmitting}
																	onChange={() =>
																		setMcpAllowedBotIds(prev => toggleBotScopeList(prev, bot.id))
																	}
																	className="accent-(--omp-accent)"
																/>
																<span>{bot.name}</span>
															</label>
														))}
													</div>
												</div>

												<div className="flex flex-col gap-1">
													<span className="text-(--omp-muted)">{t("bots.mcp.actionsLabel")}</span>
													<div className="flex flex-wrap gap-x-3 gap-y-1.5">
														{MCP_GRANT_ACTIONS.map(action => {
															const checked = mcpSelectedActions.includes(action);
															return (
																<label
																	key={action}
																	className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)"
																>
																	<input
																		type="checkbox"
																		data-mcp-action={action}
																		checked={checked}
																		disabled={mcpSubmitting}
																		onChange={() => handleToggleMcpAction(action)}
																		className="accent-(--omp-accent)"
																	/>
																	<span>{t(`bots.mcp.action.${action}`)}</span>
																</label>
															);
														})}
													</div>
												</div>

												<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-mcp-rate`} className="text-(--omp-muted)">
															{t("bots.mcp.rateLimit")}
														</label>
														<Input
															id={`${fieldId}-mcp-rate`}
															data-mcp-rate-limit=""
															compact
															type="number"
															min={1}
															step={1}
															disabled={mcpSubmitting}
															value={mcpRateLimit}
															onChange={event => setMcpRateLimit(event.target.value)}
														/>
													</div>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-mcp-concurrent`} className="text-(--omp-muted)">
															{t("bots.mcp.maxConcurrent")}
														</label>
														<Input
															id={`${fieldId}-mcp-concurrent`}
															data-mcp-max-concurrent=""
															compact
															type="number"
															min={1}
															step={1}
															disabled={mcpSubmitting}
															value={mcpMaxConcurrent}
															onChange={event => setMcpMaxConcurrent(event.target.value)}
														/>
													</div>
													<div className="flex flex-col gap-1">
														<label htmlFor={`${fieldId}-mcp-budget`} className="text-(--omp-muted)">
															{t("bots.mcp.dailyBudget")}
														</label>
														<Input
															id={`${fieldId}-mcp-budget`}
															data-mcp-daily-budget=""
															compact
															type="number"
															min={0}
															step={0.5}
															disabled={mcpSubmitting}
															value={mcpDailyBudget}
															onChange={event => setMcpDailyBudget(event.target.value)}
															placeholder={t("bots.mcp.dailyBudgetPlaceholder")}
														/>
													</div>
												</div>
												<p className="text-omp-xxs text-(--omp-muted)">{t("bots.mcp.dailyBudgetHint")}</p>

												<div className="flex justify-end pt-0.5">
													<Button
														type="submit"
														size="sm"
														variant="primary"
														data-mcp-create-grant-submit=""
														disabled={
															!mcpGrantName.trim() ||
															mcpSelectedActions.length === 0 ||
															mcpAllowedBotIds.length === 0 ||
															mcpSubmitting
														}
													>
														{mcpSubmitting ? (
															<Spinner size="sm" className="mr-1" />
														) : (
															<Plus size={12} className="mr-1" />
														)}
														{t("bots.mcp.createGrant")}
													</Button>
												</div>
											</form>

											{/* Existing Grants List (Edit, Live Spend/Calls/InFlight, Call Log, Multi-Client Snippets) */}
											{mcpStatus.grants.length === 0 ? (
												<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
													{t("bots.mcp.grantsEmpty")}
												</div>
											) : (
												<div data-mcp-grants-list="" className="flex flex-col gap-1.5">
													{mcpStatus.grants.map(grant => {
														const isRevoked = grant.revokedAt !== null;
														const isBusy = mcpBusyGrantId === grant.id || mcpUpdatingGrantId === grant.id;
														const isEditing = editingMcpGrantId === grant.id;
														const logsOpen = Boolean(expandedMcpLogsByGrantId[grant.id]);
														const logsLoading = Boolean(mcpLogsLoadingByGrantId[grant.id]);
														const logsError = mcpLogsErrorByGrantId[grant.id];
														const logs = mcpLogsByGrantId[grant.id] ?? [];
														const snippetOpen = expandedMcpSnippetGrantId === grant.id;
														const existingSnippetText = snippetOpen
															? buildMcpClientSnippet(
																	mcpExistingSnippetClient,
																	mcpEndpointUrl,
																	"<YOUR_MCP_TOKEN>",
																)
															: "";
														return (
															<div
																key={grant.id}
																data-mcp-grant={grant.id}
																className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-lg px-2.5 py-2"
															>
																<div className="flex items-start justify-between gap-2">
																	<div className="min-w-0 flex-1 space-y-1">
																		<div className="flex flex-wrap items-center gap-1.5">
																			<span className="truncate text-omp-xs font-medium text-(--omp-text)">
																				{grant.name}
																			</span>
																			{isRevoked && (
																				<span
																					data-mcp-grant-revoked={grant.id}
																					className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
																				>
																					{t("bots.mcp.revoked")}
																				</span>
																			)}
																			<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-text-secondary)">
																				{formatMcpBotScope(grant.allowedBotIds)}
																			</span>
																			<span className="font-mono text-omp-xxs text-(--omp-muted)">
																				{grant.rateLimitPerHour}/h
																			</span>
																			<span className="font-mono text-omp-xxs text-(--omp-muted)">
																				{grant.maxConcurrent}x
																			</span>
																			{grant.dailyBudgetUsd !== null && (
																				<span className="font-mono text-omp-xxs text-(--omp-muted)">
																					${grant.dailyBudgetUsd}/d
																				</span>
																			)}
																		</div>

																		{/* Live Spend / Calls / In-Flight Badges (F-19) */}
																		{(typeof grant.dailySpendUsd === "number" ||
																			typeof grant.callsLastHour === "number" ||
																			(typeof grant.activeInFlight === "number" &&
																				grant.activeInFlight > 0)) && (
																			<div className="flex flex-wrap items-center gap-1.5 text-omp-xxs">
																				{typeof grant.dailySpendUsd === "number" && (
																					<span
																						data-mcp-grant-spend={grant.id}
																						className="rounded-full bg-(--omp-input-bg) px-1.5 py-px font-mono text-(--omp-text-secondary) tabular-nums"
																					>
																						{t("bots.mcp.liveSpend", {
																							amount: `$${grant.dailySpendUsd.toFixed(2)}`,
																						})}
																					</span>
																				)}
																				{typeof grant.callsLastHour === "number" && (
																					<span
																						data-mcp-grant-calls={grant.id}
																						className="rounded-full bg-(--omp-input-bg) px-1.5 py-px font-mono text-(--omp-muted) tabular-nums"
																					>
																						{t("bots.mcp.liveCallsHour", {
																							used: grant.callsLastHour,
																							limit: grant.rateLimitPerHour,
																						})}
																					</span>
																				)}
																				{typeof grant.activeInFlight === "number" &&
																					grant.activeInFlight > 0 && (
																						<span
																							data-mcp-grant-inflight={grant.id}
																							className="rounded-full bg-(--omp-accent-dim) px-1.5 py-px font-mono font-medium text-(--omp-accent) tabular-nums"
																						>
																							{t("bots.mcp.liveInFlight", {
																								count: grant.activeInFlight,
																							})}
																						</span>
																					)}
																			</div>
																		)}

																		<div className="flex flex-wrap items-center gap-1">
																			{grant.allowedActions.map(action => (
																				<span
																					key={action}
																					className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs text-(--omp-text-secondary)"
																				>
																					{formatMcpActionLabel(action)}
																				</span>
																			))}
																			{grant.lastUsedAt !== null && !isRevoked && (
																				<span className="ml-auto font-mono text-omp-xxs text-(--omp-muted)">
																					{new Date(grant.lastUsedAt).toLocaleString()}
																				</span>
																			)}
																		</div>
																	</div>

																	<div className="flex shrink-0 items-center gap-0.5">
																		{!isRevoked && (
																			<>
																				<button
																					type="button"
																					data-mcp-snippet-toggle={grant.id}
																					aria-expanded={snippetOpen}
																					title={t("bots.mcp.snippets")}
																					aria-label={t("bots.mcp.snippets")}
																					onClick={() =>
																						setExpandedMcpSnippetGrantId(prev =>
																							prev === grant.id ? null : grant.id,
																						)
																					}
																					className={cx(
																						"rounded-md p-1",
																						snippetOpen
																							? "bg-(--omp-accent-dim) text-(--omp-accent)"
																							: "text-(--omp-muted) hover:text-(--omp-text)",
																					)}
																				>
																					<Code2 size={12} />
																				</button>
																				<button
																					type="button"
																					data-mcp-edit={grant.id}
																					disabled={isBusy}
																					aria-label={t("bots.mcp.editGrant")}
																					title={t("bots.mcp.editGrant")}
																					onClick={() =>
																						isEditing
																							? setEditingMcpGrantId(null)
																							: startEditingMcpGrant(grant)
																					}
																					className={cx(
																						"rounded-md p-1 disabled:opacity-50",
																						isEditing
																							? "bg-(--omp-accent-dim) text-(--omp-accent)"
																							: "text-(--omp-muted) hover:text-(--omp-text)",
																					)}
																				>
																					<Pencil size={12} />
																				</button>
																			</>
																		)}
																		<button
																			type="button"
																			data-mcp-logs-toggle={grant.id}
																			aria-expanded={logsOpen}
																			aria-label={t("bots.mcp.callLog")}
																			title={t("bots.mcp.callLog")}
																			onClick={() => handleToggleMcpGrantLogs(grant.id)}
																			className={cx(
																				"rounded-md p-1",
																				logsOpen
																					? "bg-(--omp-accent-dim) text-(--omp-accent)"
																					: "text-(--omp-muted) hover:text-(--omp-text)",
																			)}
																		>
																			<FileText size={12} />
																		</button>
																		{!isRevoked && (
																			<Button
																				type="button"
																				size="sm"
																				variant="ghost"
																				data-mcp-revoke={grant.id}
																				disabled={isBusy}
																				onClick={() => void handleRevokeMcpGrant(grant.id)}
																			>
																				{t("bots.mcp.revoke")}
																			</Button>
																		)}
																		<button
																			type="button"
																			data-mcp-delete={grant.id}
																			disabled={isBusy}
																			aria-label={t("bots.mcp.delete")}
																			title={t("bots.mcp.delete")}
																			onClick={() => void handleDeleteMcpGrant(grant.id)}
																			className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-50"
																		>
																			<Trash2 size={12} />
																		</button>
																	</div>
																</div>

																{/* Inline Edit Grant Form (F-19) */}
																{isEditing && !isRevoked && (
																	<form
																		data-mcp-edit-form={grant.id}
																		onSubmit={event => void handleUpdateMcpGrant(event, grant.id)}
																		className="flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2"
																	>
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-mcp-edit-name-${grant.id}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.mcp.grantName")}
																			</label>
																			<Input
																				id={`${fieldId}-mcp-edit-name-${grant.id}`}
																				data-mcp-edit-name={grant.id}
																				compact
																				maxLength={80}
																				disabled={isBusy}
																				value={editMcpName}
																				onChange={e => setEditMcpName(e.target.value)}
																			/>
																		</div>

																		<div
																			className="flex flex-col gap-1"
																			data-mcp-edit-bot-scope={grant.id}
																		>
																			<span className="text-(--omp-muted)">
																				{t("bots.mcp.botsScope")}
																			</span>
																			<div className="flex flex-wrap gap-x-3 gap-y-1.5">
																				<label className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)">
																					<input
																						type="checkbox"
																						data-mcp-edit-bot-option="*"
																						checked={editMcpBotIds.includes("*")}
																						disabled={isBusy}
																						onChange={() =>
																							setEditMcpBotIds(prev =>
																								toggleBotScopeList(prev, "*"),
																							)
																						}
																						className="accent-(--omp-accent)"
																					/>
																					<span>{t("bots.mcp.allBots")}</span>
																				</label>
																				{bots.map(bot => (
																					<label
																						key={bot.id}
																						className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)"
																					>
																						<input
																							type="checkbox"
																							data-mcp-edit-bot-option={bot.id}
																							checked={
																								!editMcpBotIds.includes("*") &&
																								editMcpBotIds.includes(bot.id)
																							}
																							disabled={isBusy}
																							onChange={() =>
																								setEditMcpBotIds(prev =>
																									toggleBotScopeList(prev, bot.id),
																								)
																							}
																							className="accent-(--omp-accent)"
																						/>
																						<span>{bot.name}</span>
																					</label>
																				))}
																			</div>
																		</div>

																		<div className="flex flex-col gap-1">
																			<span className="text-(--omp-muted)">
																				{t("bots.mcp.actionsLabel")}
																			</span>
																			<div className="flex flex-wrap gap-x-3 gap-y-1.5">
																				{MCP_GRANT_ACTIONS.map(action => (
																					<label
																						key={action}
																						className="inline-flex cursor-pointer items-center gap-1.5 text-(--omp-text-secondary)"
																					>
																						<input
																							type="checkbox"
																							data-mcp-edit-action={action}
																							checked={editMcpActions.includes(action)}
																							disabled={isBusy}
																							onChange={() =>
																								setEditMcpActions(prev =>
																									prev.includes(action)
																										? prev.filter(a => a !== action)
																										: [...prev, action],
																								)
																							}
																							className="accent-(--omp-accent)"
																						/>
																						<span>{t(`bots.mcp.action.${action}`)}</span>
																					</label>
																				))}
																			</div>
																		</div>

																		<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
																			<div className="flex flex-col gap-1">
																				<label
																					htmlFor={`${fieldId}-mcp-edit-rate-${grant.id}`}
																					className="text-(--omp-muted)"
																				>
																					{t("bots.mcp.rateLimit")}
																				</label>
																				<Input
																					id={`${fieldId}-mcp-edit-rate-${grant.id}`}
																					data-mcp-edit-rate-limit={grant.id}
																					compact
																					type="number"
																					min={1}
																					step={1}
																					disabled={isBusy}
																					value={editMcpRateLimit}
																					onChange={e => setEditMcpRateLimit(e.target.value)}
																				/>
																			</div>
																			<div className="flex flex-col gap-1">
																				<label
																					htmlFor={`${fieldId}-mcp-edit-conc-${grant.id}`}
																					className="text-(--omp-muted)"
																				>
																					{t("bots.mcp.maxConcurrent")}
																				</label>
																				<Input
																					id={`${fieldId}-mcp-edit-conc-${grant.id}`}
																					data-mcp-edit-max-concurrent={grant.id}
																					compact
																					type="number"
																					min={1}
																					step={1}
																					disabled={isBusy}
																					value={editMcpMaxConcurrent}
																					onChange={e => setEditMcpMaxConcurrent(e.target.value)}
																				/>
																			</div>
																			<div className="flex flex-col gap-1">
																				<label
																					htmlFor={`${fieldId}-mcp-edit-budget-${grant.id}`}
																					className="text-(--omp-muted)"
																				>
																					{t("bots.mcp.dailyBudget")}
																				</label>
																				<Input
																					id={`${fieldId}-mcp-edit-budget-${grant.id}`}
																					data-mcp-edit-daily-budget={grant.id}
																					compact
																					type="number"
																					min={0}
																					step={0.5}
																					disabled={isBusy}
																					value={editMcpDailyBudget}
																					onChange={e => setEditMcpDailyBudget(e.target.value)}
																					placeholder={t("bots.mcp.dailyBudgetPlaceholder")}
																				/>
																			</div>
																		</div>

																		<div className="flex items-center justify-end gap-1.5">
																			<Button
																				type="button"
																				size="sm"
																				variant="ghost"
																				disabled={isBusy}
																				onClick={() => setEditingMcpGrantId(null)}
																			>
																				{t("common.cancel")}
																			</Button>
																			<Button
																				type="submit"
																				size="sm"
																				variant="primary"
																				data-mcp-edit-save={grant.id}
																				disabled={
																					isBusy ||
																					!editMcpName.trim() ||
																					editMcpActions.length === 0 ||
																					editMcpBotIds.length === 0
																				}
																			>
																				{mcpUpdatingGrantId === grant.id && (
																					<Spinner size="sm" className="mr-1" />
																				)}
																				{t("common.save")}
																			</Button>
																		</div>
																	</form>
																)}

																{/* Existing Grant Multi-Client Config Snippets (F-19) */}
																{snippetOpen && !isRevoked && (
																	<div
																		data-mcp-existing-snippet={grant.id}
																		className="flex flex-col gap-1.5 border-t border-(--omp-border-muted)/60 pt-2"
																	>
																		<div className="text-(--omp-muted)">
																			{t("bots.mcp.snippetExistingHint")}
																		</div>
																		<div className="flex flex-wrap items-center justify-between gap-1.5">
																			<div className="flex flex-wrap items-center gap-1">
																				{MCP_CLIENT_TABS.map(tab => (
																					<button
																						key={tab.id}
																						type="button"
																						data-mcp-existing-client-tab={tab.id}
																						aria-pressed={mcpExistingSnippetClient === tab.id}
																						onClick={() => setMcpExistingSnippetClient(tab.id)}
																						className={cx(
																							"rounded-md border px-1.5 py-0.5 text-omp-xxs font-medium transition-colors",
																							mcpExistingSnippetClient === tab.id
																								? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
																								: "border-(--omp-border-muted) text-(--omp-muted) hover:text-(--omp-text)",
																						)}
																					>
																						{tab.label}
																					</button>
																				))}
																			</div>
																			<Button
																				type="button"
																				size="sm"
																				variant="secondary"
																				data-mcp-copy-existing-snippet={grant.id}
																				onClick={() =>
																					copyMcpText(`existing:${grant.id}`, existingSnippetText)
																				}
																			>
																				{mcpCopiedField === `existing:${grant.id}` ? (
																					<Check size={11} className="mr-1 text-(--omp-success)" />
																				) : (
																					<Copy size={11} className="mr-1" />
																				)}
																				{mcpCopiedField === `existing:${grant.id}`
																					? t("bots.mcp.copied")
																					: t("bots.mcp.copyConfig")}
																			</Button>
																		</div>
																		<pre
																			data-mcp-existing-snippet-code={grant.id}
																			className="max-h-36 overflow-auto rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) p-2 font-mono text-omp-xxs text-(--omp-text-secondary)"
																		>
																			{existingSnippetText}
																		</pre>
																	</div>
																)}

																{/* Expandable Call Log (F-19) */}
																{logsOpen && (
																	<div
																		data-mcp-logs-list={grant.id}
																		className="flex flex-col gap-1.5 border-t border-(--omp-border-muted)/60 pt-2"
																	>
																		<div className="flex items-center justify-between gap-2">
																			<span className="font-medium text-(--omp-text-secondary)">
																				{t("bots.mcp.callLog")}
																			</span>
																			<button
																				type="button"
																				disabled={logsLoading}
																				aria-label={t("bots.autonomy.refresh")}
																				onClick={() => void fetchMcpGrantLogs(grant.id)}
																				className="rounded p-0.5 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
																			>
																				<RefreshCw
																					size={11}
																					className={cx(logsLoading && "animate-spin")}
																				/>
																			</button>
																		</div>
																		{logsError && <BotActionError message={logsError} />}
																		{logsLoading && logs.length === 0 ? (
																			<div className="flex items-center gap-1.5 text-(--omp-muted)">
																				<Spinner size="sm" />
																				<span>{t("common.loading")}</span>
																			</div>
																		) : logs.length === 0 ? (
																			<div className="text-(--omp-dim)">
																				{t("bots.mcp.callLogEmpty")}
																			</div>
																		) : (
																			<div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) p-2">
																				{logs.map(entry => (
																					<div
																						key={entry.id}
																						data-mcp-log-entry={entry.id}
																						className="flex flex-col gap-0.5 border-b border-(--omp-border-muted)/40 pb-1 last:border-b-0 last:pb-0"
																					>
																						<div className="flex flex-wrap items-center justify-between gap-1.5">
																							<div className="flex items-center gap-1.5">
																								<span
																									className={cx(
																										"rounded-full px-1.5 py-px font-medium",
																										entry.ok
																											? "bg-(--omp-success-dim) text-(--omp-success)"
																											: "bg-(--omp-error-dim) text-(--omp-error)",
																									)}
																								>
																									{entry.ok ? "OK" : "ERR"}
																								</span>
																								<span className="font-mono text-(--omp-text)">
																									{entry.toolName || entry.action}
																								</span>
																								{entry.botId && (
																									<span className="text-(--omp-muted)">
																										·{" "}
																										{bots.find(b => b.id === entry.botId)
																											?.name ?? entry.botId}
																									</span>
																								)}
																							</div>
																							<div className="flex items-center gap-2 font-mono text-(--omp-dim) tabular-nums">
																								{typeof entry.durationMs === "number" && (
																									<span>{entry.durationMs}ms</span>
																								)}
																								{typeof entry.costUsd === "number" &&
																									entry.costUsd > 0 && (
																										<span>${entry.costUsd.toFixed(4)}</span>
																									)}
																								<span>
																									{new Date(
																										entry.createdAt,
																									).toLocaleTimeString()}
																								</span>
																							</div>
																						</div>
																						{entry.error && (
																							<div className="break-words text-(--omp-error)">
																								{entry.error}
																							</div>
																						)}
																					</div>
																				))}
																			</div>
																		)}
																	</div>
																)}
															</div>
														);
													})}
												</div>
											)}
										</>
									)}
								</div>
							)}
						</div>
					)}

					{/* 8. Collapsed-by-default Secret Vault & Browser Logins (M11) */}
					{canAccessVault && (
						<div
							data-host-vault-section=""
							className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
						>
							<button
								type="button"
								data-host-vault-toggle=""
								aria-expanded={vaultSectionOpen}
								onClick={() => setVaultSectionOpen(prev => !prev)}
								className="flex w-full items-center justify-between gap-2 text-left font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
							>
								<span className="inline-flex min-w-0 items-center gap-1.5">
									{vaultSectionOpen ? (
										<ChevronDown size={12} className="shrink-0" />
									) : (
										<ChevronRight size={12} className="shrink-0" />
									)}
									<Lock size={12} className="shrink-0 text-(--omp-accent)" />
									<span className="truncate">{t("bots.vault.title")}</span>
								</span>
								{vaultSecrets.length > 0 && (
									<span
										data-host-vault-count=""
										className="shrink-0 rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted)"
									>
										{vaultSecrets.length}
									</span>
								)}
							</button>

							{vaultSectionOpen && (
								<div
									data-host-vault-body=""
									className="mt-2.5 flex flex-col gap-2.5 border-t border-(--omp-border-muted)/60 pt-2.5"
								>
									<p className="leading-snug text-(--omp-muted)">
										{t("bots.inlineHumanRequest.vaultCaption")}
									</p>

									{vaultError && <BotActionError message={vaultError} />}
									{providerFeedback && (
										<div
											data-vault-provider-feedback={providerFeedback.tone}
											className={cx(
												"rounded-md px-2 py-1",
												providerFeedback.tone === "warning"
													? "bg-(--omp-warning-dim) text-(--omp-warning)"
													: "bg-(--omp-success-dim) text-(--omp-success)",
											)}
										>
											{providerFeedback.message}
										</div>
									)}

									{/* External Password Manager Providers (#94 §4) */}
									{(vaultProvidersLoading || vaultProviders.length > 0) && (
										<div
											data-vault-external-providers=""
											className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
										>
											<div className="flex flex-col gap-0.5">
												<span className="font-medium text-(--omp-text)">
													{t("bots.vault.providersTitle")}
												</span>
												<span className="text-(--omp-muted)">{t("bots.vault.providersSubtitle")}</span>
											</div>
											{vaultProvidersLoading && vaultProviders.length === 0 ? (
												<div className="flex items-center gap-1.5 py-1 text-(--omp-muted)">
													<Spinner size="sm" />
													<span>{t("common.loading")}</span>
												</div>
											) : (
												<div className="flex flex-col gap-1.5">
													{vaultProviders.map(provider => {
														const isBusy = vaultProviderBusyId === provider.id;
														const isConfiguring = editingProviderId === provider.id;
														return (
															<div
																key={provider.id}
																data-vault-provider={provider.id}
																className="flex flex-col gap-1.5 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2"
															>
																<div className="flex items-center justify-between gap-2">
																	<div className="min-w-0 flex-1">
																		<div className="flex flex-wrap items-center gap-1.5">
																			<span className="font-medium text-(--omp-text)">
																				{t(
																					`bots.vault.provider.${provider.id}` as Parameters<
																						typeof t
																					>[0],
																				)}
																			</span>
																			<span
																				data-vault-provider-available={
																					provider.available ? "true" : "false"
																				}
																				className={cx(
																					"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
																					provider.available
																						? "bg-(--omp-success-dim) text-(--omp-success)"
																						: "bg-(--omp-selected-bg) text-(--omp-muted)",
																				)}
																			>
																				{provider.available
																					? t("bots.vault.providerAvailable")
																					: t("bots.vault.providerUnavailable")}
																			</span>
																			{provider.configured && (
																				<span className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
																					{t("bots.vault.providerConfigured")}
																				</span>
																			)}
																		</div>
																		{provider.error && (
																			<div className="mt-0.5 break-words text-(--omp-error)">
																				{provider.error}
																			</div>
																		)}
																	</div>
																	<div className="flex shrink-0 items-center gap-1.5">
																		<Button
																			type="button"
																			size="sm"
																			variant="ghost"
																			data-vault-provider-configure={provider.id}
																			disabled={isBusy || isRemoteDisconnected}
																			onClick={() =>
																				isConfiguring
																					? setEditingProviderId(null)
																					: startConfiguringProvider(provider)
																			}
																		>
																			{t("bots.vault.providerConfigure")}
																		</Button>
																		<button
																			type="button"
																			role="switch"
																			data-vault-provider-toggle={provider.id}
																			aria-checked={provider.enabled}
																			aria-label={t(
																				`bots.vault.provider.${provider.id}` as Parameters<
																					typeof t
																				>[0],
																			)}
																			disabled={isBusy || isRemoteDisconnected}
																			onClick={() => void handleToggleVaultProvider(provider)}
																			className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:opacity-50"
																		>
																			<SwitchTrack on={provider.enabled} />
																		</button>
																	</div>
																</div>

																{isConfiguring && (
																	<form
																		data-vault-provider-form={provider.id}
																		onSubmit={event =>
																			void handleSaveVaultProviderConfig(event, provider)
																		}
																		className="flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2"
																	>
																		<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																			<div className="flex flex-col gap-1">
																				<label
																					htmlFor={`${fieldId}-vp-bin-${provider.id}`}
																					className="text-(--omp-muted)"
																				>
																					{t("bots.vault.providerBinaryPath")}
																				</label>
																				<Input
																					id={`${fieldId}-vp-bin-${provider.id}`}
																					data-vault-provider-binary={provider.id}
																					compact
																					disabled={isBusy}
																					value={providerBinaryDraft}
																					onChange={e => setProviderBinaryDraft(e.target.value)}
																					placeholder={provider.id === "1password" ? "op" : "bw"}
																				/>
																			</div>
																			{provider.id === "1password" && (
																				<div className="flex flex-col gap-1">
																					<label
																						htmlFor={`${fieldId}-vp-vault-${provider.id}`}
																						className="text-(--omp-muted)"
																					>
																						{t("bots.vault.providerVault")}
																					</label>
																					<Input
																						id={`${fieldId}-vp-vault-${provider.id}`}
																						data-vault-provider-vault={provider.id}
																						compact
																						disabled={isBusy}
																						value={providerVaultDraft}
																						onChange={e => setProviderVaultDraft(e.target.value)}
																						placeholder="Private"
																					/>
																				</div>
																			)}
																		</div>
																		<div className="flex flex-col gap-1">
																			<div className="flex items-center justify-between gap-2">
																				<label
																					htmlFor={`${fieldId}-vp-tok-${provider.id}`}
																					className="text-(--omp-muted)"
																				>
																					{provider.id === "1password"
																						? t("bots.vault.providerServiceAccountToken")
																						: t("bots.vault.providerSessionToken")}
																				</label>
																				{provider.hasToken && (
																					<button
																						type="button"
																						data-vault-provider-clear-token={provider.id}
																						disabled={isBusy}
																						onClick={() => {
																							setProviderClearToken(prev => {
																								const next = !prev;
																								if (next) setProviderTokenDraft("");
																								return next;
																							});
																						}}
																						className={cx(
																							"text-omp-xxs font-medium hover:underline disabled:opacity-50",
																							providerClearToken
																								? "text-(--omp-warning)"
																								: "text-(--omp-error)",
																						)}
																					>
																						{t("bots.vault.clearToken")}
																					</button>
																				)}
																			</div>
																			<Input
																				id={`${fieldId}-vp-tok-${provider.id}`}
																				data-vault-provider-token={provider.id}
																				compact
																				type="password"
																				disabled={isBusy}
																				value={providerTokenDraft}
																				onChange={e => {
																					setProviderTokenDraft(e.target.value);
																					if (e.target.value.trim()) {
																						setProviderClearToken(false);
																					}
																				}}
																				placeholder={
																					provider.hasToken
																						? t("bots.vault.providerTokenKeepHint")
																						: "••••••••"
																				}
																			/>
																			{providerClearToken && (
																				<span
																					data-vault-provider-clear-queued={provider.id}
																					className="text-omp-xxs text-(--omp-warning)"
																				>
																					{t("bots.vault.clearTokenQueued")}
																				</span>
																			)}
																		</div>
																		<div className="flex items-center justify-end gap-1.5">
																			<Button
																				type="button"
																				size="sm"
																				variant="ghost"
																				disabled={isBusy}
																				onClick={() => setEditingProviderId(null)}
																			>
																				{t("common.cancel")}
																			</Button>
																			<Button
																				type="submit"
																				size="sm"
																				variant="primary"
																				data-vault-provider-save={provider.id}
																				disabled={isBusy}
																			>
																				{isBusy && <Spinner size="sm" className="mr-1" />}
																				{t("common.save")}
																			</Button>
																		</div>
																	</form>
																)}
															</div>
														);
													})}
												</div>
											)}
										</div>
									)}

									<form
										data-vault-entry-form=""
										onSubmit={event => void handleSaveVaultSecret(event)}
										className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
									>
										<div className="font-medium text-(--omp-text)">{t("bots.vault.formTitle")}</div>
										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-key`} className="text-(--omp-muted)">
													{t("bots.vault.keyName")}
												</label>
												<Input
													id={`${fieldId}-vault-key`}
													data-vault-key-name=""
													compact
													maxLength={64}
													disabled={vaultSaving}
													value={vaultKeyName}
													onChange={event => setVaultKeyName(event.target.value)}
													placeholder={t("bots.vault.keyNamePlaceholder")}
												/>
											</div>
											<label className="flex flex-col gap-1">
												<span className="text-(--omp-muted)">{t("bots.vault.kind")}</span>
												<select
													data-vault-kind=""
													disabled={vaultSaving}
													value={vaultKind}
													onChange={event => setVaultKind(event.target.value as BotVaultSecretKind)}
													className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
												>
													{VAULT_SECRET_KINDS.map(kind => (
														<option key={kind} value={kind}>
															{t(`bots.vault.kind.${kind}` as Parameters<typeof t>[0])}
														</option>
													))}
												</select>
											</label>
										</div>

										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											{vaultKind === "login" && (
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-vault-user`} className="text-(--omp-muted)">
														{t("bots.vault.username")}
													</label>
													<Input
														id={`${fieldId}-vault-user`}
														data-vault-username=""
														compact
														disabled={vaultSaving}
														value={vaultUsername}
														onChange={event => setVaultUsername(event.target.value)}
														placeholder={t("bots.vault.usernamePlaceholder")}
													/>
												</div>
											)}
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-value`} className="text-(--omp-muted)">
													{vaultKind === "login"
														? t("bots.vault.password")
														: vaultKind === "totp"
															? t("bots.vault.totpSecret")
															: t("bots.vault.secretValue")}
												</label>
												<Input
													id={`${fieldId}-vault-value`}
													data-vault-value=""
													compact
													type="password"
													disabled={vaultSaving}
													value={vaultValue}
													onChange={event => setVaultValue(event.target.value)}
													placeholder="••••••••"
												/>
											</div>
										</div>

										{(vaultKind === "login" || vaultKind === "totp") && (
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-origins`} className="text-(--omp-muted)">
													{t("bots.vault.allowedOrigins")}
												</label>
												<Input
													id={`${fieldId}-vault-origins`}
													data-vault-allowed-origins=""
													compact
													disabled={vaultSaving}
													value={vaultAllowedOrigins}
													onChange={event => setVaultAllowedOrigins(event.target.value)}
													placeholder="https://github.com, https://accounts.google.com"
												/>
											</div>
										)}

										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											{vaultKind === "login" && (
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-vault-totp`} className="text-(--omp-muted)">
														{t("bots.vault.totpOptional")}
													</label>
													<Input
														id={`${fieldId}-vault-totp`}
														data-vault-totp-secret=""
														compact
														type="password"
														disabled={vaultSaving}
														value={vaultTotpSecret}
														onChange={event => setVaultTotpSecret(event.target.value)}
														placeholder={t("bots.vault.totpPlaceholder")}
													/>
												</div>
											)}
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-desc`} className="text-(--omp-muted)">
													{t("bots.vault.descriptionOptional")}
												</label>
												<Input
													id={`${fieldId}-vault-desc`}
													data-vault-description=""
													compact
													maxLength={240}
													disabled={vaultSaving}
													value={vaultDescription}
													onChange={event => setVaultDescription(event.target.value)}
													placeholder={t("bots.vault.descriptionPlaceholder")}
												/>
											</div>
										</div>

										<div className="flex justify-end pt-0.5">
											<Button
												type="submit"
												size="sm"
												variant="primary"
												data-vault-save-submit=""
												disabled={!vaultKeyName.trim() || !vaultValue || vaultSaving}
											>
												{vaultSaving ? (
													<Spinner size="sm" className="mr-1" />
												) : (
													<Plus size={12} className="mr-1" />
												)}
												{t("common.save")}
											</Button>
										</div>
									</form>

									{vaultLoading && vaultSecrets.length === 0 ? (
										<div className="flex items-center gap-1.5 py-1 text-(--omp-muted)">
											<Spinner size="sm" />
											<span>{t("common.loading")}</span>
										</div>
									) : vaultSecrets.length === 0 ? (
										<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
											{t("bots.vault.empty")}
										</div>
									) : (
										<div data-vault-secrets-list="" className="flex flex-col gap-1.5">
											{vaultSecrets.map(secret => {
												const isDeleting = vaultDeletingKey === secret.keyName;
												const isEditing = editingVaultKey === secret.keyName;
												const isUpdating = vaultUpdatingKey === secret.keyName;
												const scopeLabel =
													!secret.scope || secret.scope === "global"
														? t("bots.vault.scopeGlobal")
														: (bots.find(b => b.id === secret.scope)?.name ?? secret.scope);
												return (
													<div
														key={secret.keyName}
														data-vault-secret={secret.keyName}
														className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg px-2.5 py-2"
													>
														<div className="flex items-start justify-between gap-2">
															<div className="min-w-0 flex-1 space-y-1">
																<div className="flex flex-wrap items-center gap-1.5">
																	<span className="truncate font-mono text-omp-xs font-medium text-(--omp-text)">
																		{secret.keyName}
																	</span>
																	<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-text-secondary)">
																		{t(
																			`bots.vault.kind.${secret.kind ?? "api_key"}` as Parameters<
																				typeof t
																			>[0],
																		)}
																	</span>
																	<span className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs text-(--omp-muted)">
																		{scopeLabel}
																	</span>
																	{secret.username && (
																		<span className="truncate font-mono text-omp-xxs text-(--omp-text-secondary)">
																			{secret.username}
																		</span>
																	)}
																	{secret.hasTotp && (
																		<span className="rounded bg-(--omp-success-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-success)">
																			{t("bots.vault.twoFaBadge")}
																		</span>
																	)}
																	<span className="font-mono text-omp-xxs text-(--omp-muted)">
																		{secret.maskedHint}
																	</span>
																</div>
																{secret.allowedOrigins && secret.allowedOrigins.length > 0 && (
																	<div className="flex flex-wrap items-center gap-1">
																		{secret.allowedOrigins.map(origin => (
																			<span
																				key={origin}
																				className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted)"
																			>
																				{origin}
																			</span>
																		))}
																	</div>
																)}
																{secret.description && (
																	<div className="truncate text-omp-xxs text-(--omp-muted)">
																		{secret.description}
																	</div>
																)}
															</div>
															<div className="flex shrink-0 items-center gap-0.5">
																<button
																	type="button"
																	data-vault-edit={secret.keyName}
																	disabled={isDeleting || isUpdating}
																	aria-label={t("bots.vault.edit")}
																	title={t("bots.vault.edit")}
																	onClick={() =>
																		isEditing
																			? setEditingVaultKey(null)
																			: startEditingVaultSecret(secret)
																	}
																	className={cx(
																		"shrink-0 rounded-md p-1 disabled:opacity-50",
																		isEditing
																			? "bg-(--omp-accent-dim) text-(--omp-accent)"
																			: "text-(--omp-muted) hover:text-(--omp-text)",
																	)}
																>
																	<Pencil size={12} />
																</button>
																<button
																	type="button"
																	data-vault-delete={secret.keyName}
																	disabled={isDeleting || isUpdating}
																	aria-label={t("common.delete")}
																	title={t("common.delete")}
																	onClick={() => setDeleteVaultTarget(secret.keyName)}
																	className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-50"
																>
																	<Trash2 size={12} />
																</button>
															</div>
														</div>

														{isEditing && (
															<form
																data-vault-edit-form={secret.keyName}
																onSubmit={event =>
																	void handleUpdateVaultSecretMeta(event, secret.keyName)
																}
																className="flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2"
															>
																<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																	<label className="flex flex-col gap-1">
																		<span className="text-(--omp-muted)">{t("bots.vault.kind")}</span>
																		<select
																			data-vault-edit-kind={secret.keyName}
																			disabled={isUpdating}
																			value={editVaultKind}
																			onChange={event =>
																				setEditVaultKind(event.target.value as BotVaultSecretKind)
																			}
																			className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
																		>
																			{VAULT_SECRET_KINDS.map(kind => (
																				<option key={kind} value={kind}>
																					{t(`bots.vault.kind.${kind}` as Parameters<typeof t>[0])}
																				</option>
																			))}
																		</select>
																	</label>
																	<label className="flex flex-col gap-1">
																		<span className="text-(--omp-muted)">
																			{t("bots.vault.scope")}
																		</span>
																		<select
																			data-vault-edit-scope={secret.keyName}
																			disabled={isUpdating}
																			value={editVaultScope}
																			onChange={event => setEditVaultScope(event.target.value)}
																			className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
																		>
																			<option value="global">{t("bots.vault.scopeGlobal")}</option>
																			{bots.map(bot => (
																				<option key={bot.id} value={bot.id}>
																					{bot.name}
																				</option>
																			))}
																		</select>
																	</label>
																</div>

																<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
																	{editVaultKind === "login" && (
																		<div className="flex flex-col gap-1">
																			<label
																				htmlFor={`${fieldId}-vault-edit-user-${secret.keyName}`}
																				className="text-(--omp-muted)"
																			>
																				{t("bots.vault.username")}
																			</label>
																			<Input
																				id={`${fieldId}-vault-edit-user-${secret.keyName}`}
																				data-vault-edit-username={secret.keyName}
																				compact
																				disabled={isUpdating}
																				value={editVaultUsername}
																				onChange={event => setEditVaultUsername(event.target.value)}
																				placeholder={t("bots.vault.usernamePlaceholder")}
																			/>
																		</div>
																	)}
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-vault-edit-desc-${secret.keyName}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.vault.descriptionOptional")}
																		</label>
																		<Input
																			id={`${fieldId}-vault-edit-desc-${secret.keyName}`}
																			data-vault-edit-description={secret.keyName}
																			compact
																			maxLength={240}
																			disabled={isUpdating}
																			value={editVaultDescription}
																			onChange={event => setEditVaultDescription(event.target.value)}
																			placeholder={t("bots.vault.descriptionPlaceholder")}
																		/>
																	</div>
																</div>

																{(editVaultKind === "login" || editVaultKind === "totp") && (
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-vault-edit-origins-${secret.keyName}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.vault.allowedOrigins")}
																		</label>
																		<Input
																			id={`${fieldId}-vault-edit-origins-${secret.keyName}`}
																			data-vault-edit-origins={secret.keyName}
																			compact
																			disabled={isUpdating}
																			value={editVaultAllowedOrigins}
																			onChange={event =>
																				setEditVaultAllowedOrigins(event.target.value)
																			}
																			placeholder="https://github.com, https://accounts.google.com"
																		/>
																	</div>
																)}

																{editVaultKind === "login" && (
																	<div className="flex flex-col gap-1">
																		<label
																			htmlFor={`${fieldId}-vault-edit-totp-${secret.keyName}`}
																			className="text-(--omp-muted)"
																		>
																			{t("bots.vault.totpOptional")}
																		</label>
																		<Input
																			id={`${fieldId}-vault-edit-totp-${secret.keyName}`}
																			data-vault-edit-totp={secret.keyName}
																			compact
																			type="password"
																			disabled={isUpdating}
																			value={editVaultTotpSecret}
																			onChange={event => setEditVaultTotpSecret(event.target.value)}
																			placeholder={t("bots.vault.totpKeepHint")}
																		/>
																	</div>
																)}

																<div className="flex items-center justify-end gap-1.5 pt-0.5">
																	<Button
																		type="button"
																		size="sm"
																		variant="ghost"
																		disabled={isUpdating}
																		onClick={() => setEditingVaultKey(null)}
																	>
																		{t("common.cancel")}
																	</Button>
																	<Button
																		type="submit"
																		size="sm"
																		variant="primary"
																		data-vault-edit-save={secret.keyName}
																		disabled={isUpdating}
																	>
																		{isUpdating && <Spinner size="sm" className="mr-1" />}
																		{t("common.save")}
																	</Button>
																</div>
															</form>
														)}
													</div>
												);
											})}
										</div>
									)}
								</div>
							)}
						</div>
					)}

					{/* 8b. Collapsed-by-default Health Doctor & Self-Healing (#94 §5) */}
					{canRunDoctor && (
						<div
							data-host-doctor=""
							className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
						>
							<button
								type="button"
								data-host-doctor-toggle=""
								aria-expanded={doctorSectionOpen}
								onClick={() => setDoctorSectionOpen(prev => !prev)}
								className="flex w-full items-center justify-between gap-2 text-left font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
							>
								<span className="inline-flex min-w-0 items-center gap-1.5">
									{doctorSectionOpen ? (
										<ChevronDown size={12} className="shrink-0" />
									) : (
										<ChevronRight size={12} className="shrink-0" />
									)}
									<Stethoscope size={12} className="shrink-0 text-(--omp-accent)" />
									<span className="truncate">{t("bots.doctor.title")}</span>
								</span>
								{doctorReport && (
									<span
										data-host-doctor-status-pill=""
										className={cx(
											"shrink-0 rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
											doctorStatusTone(doctorReport.status),
										)}
									>
										{t(`bots.doctor.status.${doctorReport.status}` as Parameters<typeof t>[0])}
									</span>
								)}
							</button>

							{doctorSectionOpen && (
								<div
									data-host-doctor-body=""
									className="mt-2.5 flex flex-col gap-2.5 border-t border-(--omp-border-muted)/60 pt-2.5"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<p className="min-w-0 flex-1 leading-snug text-(--omp-muted)">
											{t("bots.doctor.subtitle")}
										</p>
										<Button
											type="button"
											size="sm"
											variant="secondary"
											data-host-doctor-run=""
											disabled={doctorLoading || doctorHealingAction !== null}
											onClick={() => void handleRunDoctor()}
										>
											<RefreshCw size={11} className={cx("mr-1", doctorLoading && "animate-spin")} />
											{doctorLoading ? t("bots.doctor.checking") : t("bots.doctor.runCheck")}
										</Button>
									</div>

									{doctorError && <BotActionError message={doctorError} />}

									{doctorHealFeedback && (
										<div
											data-doctor-heal-feedback=""
											className={cx(
												"rounded-md px-2 py-1",
												doctorHealFeedback.ok
													? "bg-(--omp-success-dim) text-(--omp-success)"
													: "bg-(--omp-error-dim) text-(--omp-error)",
											)}
										>
											{doctorHealFeedback.message}
										</div>
									)}

									{doctorLoading && !doctorReport ? (
										<div className="flex items-center gap-1.5 py-1 text-(--omp-muted)">
											<Spinner size="sm" />
											<span>{t("bots.doctor.checking")}</span>
										</div>
									) : !doctorReport ? (
										<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
											{t("bots.doctor.empty")}
										</div>
									) : (
										<>
											<div
												data-host-doctor-summary=""
												className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2.5 py-1.5"
											>
												<div className="flex flex-wrap items-center gap-1.5">
													<span
														className={cx(
															"rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
															doctorStatusTone(doctorReport.status),
														)}
													>
														{t(`bots.doctor.status.${doctorReport.status}` as Parameters<typeof t>[0])}
													</span>
													<span className="font-mono text-(--omp-text-secondary) tabular-nums">
														{t("bots.doctor.summary", {
															ok: doctorReport.summary.ok,
															warn: doctorReport.summary.warn,
															error: doctorReport.summary.error,
														})}
													</span>
												</div>
												<span className="text-(--omp-dim) tabular-nums">
													{t("bots.doctor.checkedAt", {
														time: new Date(doctorReport.checkedAt).toLocaleTimeString(),
													})}
												</span>
											</div>

											<div data-doctor-checks-list="" className="flex flex-col gap-1.5">
												{doctorReport.checks.map(check => {
													const isHealingThis =
														Boolean(check.healAction) && doctorHealingAction === check.healAction;
													return (
														<div
															key={check.id}
															data-doctor-check={check.id}
															data-doctor-check-status={check.status}
															className="omp-bot-surface-subtle flex items-start justify-between gap-2 rounded-lg px-2.5 py-2"
														>
															<div className="min-w-0 flex-1 space-y-0.5">
																<div className="flex flex-wrap items-center gap-1.5">
																	<span
																		className={cx(
																			"rounded-full px-1.5 py-px text-omp-xxs font-medium",
																			doctorStatusTone(check.status),
																		)}
																	>
																		{t(
																			`bots.doctor.status.${check.status}` as Parameters<
																				typeof t
																			>[0],
																		)}
																	</span>
																	<span className="font-medium text-(--omp-text)">{check.title}</span>
																	{check.metric && (
																		<span className="rounded bg-(--omp-selected-bg) px-1.5 py-px font-mono text-omp-xxs text-(--omp-text-secondary) tabular-nums">
																			{check.metric}
																		</span>
																	)}
																</div>
																<div className="break-words text-(--omp-muted)">{check.detail}</div>
															</div>
															{check.healAction && (
																<Button
																	type="button"
																	size="sm"
																	variant="secondary"
																	data-doctor-heal={check.healAction}
																	disabled={doctorHealingAction !== null || doctorLoading}
																	onClick={() => {
																		if (check.healAction) void handleDoctorHeal(check.healAction);
																	}}
																	className="shrink-0"
																>
																	{isHealingThis ? (
																		<Spinner size="sm" className="mr-1" />
																	) : (
																		<Wrench size={10} className="mr-1" />
																	)}
																	{isHealingThis
																		? t("bots.doctor.healing")
																		: check.healLabel ||
																			t(
																				`bots.doctor.heal.${check.healAction}` as Parameters<
																					typeof t
																				>[0],
																			)}
																</Button>
															)}
														</div>
													);
												})}
											</div>

											{(() => {
												const checkActions = new Set(
													doctorReport.checks
														.map(c => c.healAction)
														.filter((a): a is BotDoctorHealAction => Boolean(a)),
												);
												const extraActions = DOCTOR_HEAL_ACTIONS.filter(a => !checkActions.has(a));
												if (extraActions.length === 0) return null;
												return (
													<div
														data-doctor-quick-heal-bar=""
														className="flex flex-wrap items-center gap-1.5 border-t border-(--omp-border-muted)/60 pt-2"
													>
														{extraActions.map(action => {
															const isHealingThis = doctorHealingAction === action;
															return (
																<Button
																	key={action}
																	type="button"
																	size="sm"
																	variant="ghost"
																	data-doctor-quick-heal={action}
																	disabled={doctorHealingAction !== null || doctorLoading}
																	onClick={() => void handleDoctorHeal(action)}
																>
																	{isHealingThis ? (
																		<Spinner size="sm" className="mr-1" />
																	) : (
																		<Wrench size={10} className="mr-1" />
																	)}
																	{isHealingThis
																		? t("bots.doctor.healing")
																		: t(`bots.doctor.heal.${action}` as Parameters<typeof t>[0])}
																</Button>
															);
														})}
													</div>
												);
											})()}
										</>
									)}
								</div>
							)}
						</div>
					)}

					{/* 9. Collapsed-by-default Paired Devices / Tokens & Pairing Code (F-08) */}
					{canManageHostAccess && (
						<div
							data-host-access-section=""
							className="rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
						>
							<button
								type="button"
								data-host-access-toggle=""
								aria-expanded={accessSectionOpen}
								onClick={() => setAccessSectionOpen(prev => !prev)}
								className="flex w-full items-center justify-between gap-2 text-left font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
							>
								<span className="inline-flex min-w-0 items-center gap-1.5">
									{accessSectionOpen ? (
										<ChevronDown size={12} className="shrink-0" />
									) : (
										<ChevronRight size={12} className="shrink-0" />
									)}
									<Smartphone size={12} className="shrink-0 text-(--omp-accent)" />
									<span className="truncate">{t("bots.hostAccess.title")}</span>
								</span>
								{hostTokens.length > 0 && (
									<span className="shrink-0 rounded-full bg-(--omp-selected-bg) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted)">
										{hostTokens.filter(tok => tok.revokedAt === null).length}
									</span>
								)}
							</button>

							{accessSectionOpen && (
								<div
									data-host-access-body=""
									className="mt-2.5 flex flex-col gap-2.5 border-t border-(--omp-border-muted)/60 pt-2.5"
								>
									<p className="leading-snug text-(--omp-muted)">{t("bots.hostAccess.subtitle")}</p>

									{accessError && <BotActionError message={accessError} />}

									{/* Active Pairing Code */}
									<div
										data-host-pairing-block=""
										className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
									>
										<div className="flex items-center justify-between gap-2">
											<span className="font-medium text-(--omp-text)">
												{t("bots.hostAccess.pairingCode")}
											</span>
											<Button
												type="button"
												size="sm"
												variant="ghost"
												data-host-pairing-regenerate=""
												disabled={regeneratingPairing || accessLoading}
												onClick={() => setConfirmRegeneratePairing(true)}
											>
												<RefreshCw
													size={11}
													className={cx("mr-1", regeneratingPairing && "animate-spin")}
												/>
												{t("bots.hostAccess.regenerate")}
											</Button>
										</div>
										{hostPairingInfo?.pairingCode || activePairingCode ? (
											<div className="flex items-center gap-1.5">
												<code
													data-host-pairing-code=""
													className="min-w-0 flex-1 truncate rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5 font-mono text-omp-xs font-semibold tracking-widest text-(--omp-text)"
												>
													{hostPairingInfo?.pairingCode ?? activePairingCode}
												</code>
												<Button
													type="button"
													size="sm"
													variant="secondary"
													data-host-pairing-copy=""
													onClick={() =>
														copyAccessText(
															"pairing",
															hostPairingInfo?.pairingCode ?? activePairingCode ?? "",
														)
													}
												>
													{accessCopiedField === "pairing" ? (
														<Check size={11} className="mr-1 text-(--omp-success)" />
													) : (
														<Copy size={11} className="mr-1" />
													)}
													{accessCopiedField === "pairing" ? t("bots.mcp.copied") : t("copySelector.copy")}
												</Button>
											</div>
										) : (
											<div className="text-(--omp-muted)">{t("bots.hostAccess.pairingUnavailable")}</div>
										)}
									</div>

									{/* One-time Rotated Token Display */}
									{rotatedTokenResult && (
										<div
											data-host-rotated-token=""
											className="flex flex-col gap-2 rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning-dim)/35 p-2.5"
										>
											<div className="flex items-start justify-between gap-2">
												<span className="inline-flex items-start gap-1.5 font-medium text-(--omp-warning)">
													<AlertTriangle size={12} className="mt-0.5 shrink-0" />
													<span>
														{t("bots.hostAccess.rotatedNotice", {
															name: rotatedTokenResult.result.name || rotatedTokenResult.result.id,
														})}
													</span>
												</span>
												<button
													type="button"
													aria-label={t("common.close")}
													onClick={() => setRotatedTokenResult(null)}
													className="shrink-0 text-(--omp-muted) hover:text-(--omp-text)"
												>
													×
												</button>
											</div>
											{rotatedTokenResult.isCurrent && (
												<div className="text-omp-xxs text-(--omp-success)">
													{t("bots.hostAccess.rotatedCurrentNotice")}
												</div>
											)}
											<div className="flex items-center gap-1.5">
												<code
													data-host-rotated-token-value=""
													className="min-w-0 flex-1 truncate rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1 font-mono text-omp-xxs text-(--omp-text)"
												>
													{rotatedTokenResult.result.token}
												</code>
												<Button
													type="button"
													size="sm"
													variant="secondary"
													data-host-rotated-token-copy=""
													onClick={() => copyAccessText("rotated", rotatedTokenResult.result.token)}
												>
													{accessCopiedField === "rotated" ? (
														<Check size={11} className="mr-1 text-(--omp-success)" />
													) : (
														<Copy size={11} className="mr-1" />
													)}
													{accessCopiedField === "rotated"
														? t("bots.mcp.copied")
														: t("bots.mcp.copyToken")}
												</Button>
											</div>
										</div>
									)}

									{/* Paired Device Tokens List */}
									<div className="flex items-center justify-between gap-2">
										<span className="font-medium text-(--omp-text)">{t("bots.hostAccess.tokensTitle")}</span>
										<button
											type="button"
											disabled={accessLoading}
											onClick={() => void refreshHostAccessData()}
											aria-label={t("bots.autonomy.refresh")}
											title={t("bots.autonomy.refresh")}
											className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-45"
										>
											<RefreshCw size={11} className={cx(accessLoading && "animate-spin")} />
										</button>
									</div>

									{accessLoading && hostTokens.length === 0 ? (
										<div className="flex items-center gap-1.5 py-1 text-(--omp-muted)">
											<Spinner size="sm" />
											<span>{t("common.loading")}</span>
										</div>
									) : hostTokens.length === 0 ? (
										<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
											{t("bots.hostAccess.tokensEmpty")}
										</div>
									) : (
										<div data-host-tokens-list="" className="flex flex-col gap-1.5">
											{hostTokens.map(tok => {
												const isCurrent = tok.id === currentTokenId;
												const isRevoked = tok.revokedAt !== null;
												const isRotating = rotatingTokenId === tok.id;
												const isRevoking = revokingTokenId === tok.id;
												return (
													<div
														key={tok.id}
														data-host-token={tok.id}
														className="omp-bot-surface-subtle flex items-start justify-between gap-2 rounded-lg px-2.5 py-2"
													>
														<div className="min-w-0 flex-1 space-y-0.5">
															<div className="flex flex-wrap items-center gap-1.5">
																<span className="truncate text-omp-xs font-medium text-(--omp-text)">
																	{tok.name || tok.id}
																</span>
																{isCurrent && (
																	<span
																		data-host-token-current={tok.id}
																		className="rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)"
																	>
																		{t("bots.hostAccess.thisDevice")}
																	</span>
																)}
																{isRevoked && (
																	<span
																		data-host-token-revoked={tok.id}
																		className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
																	>
																		{t("bots.hostAccess.revoked")}
																	</span>
																)}
															</div>
															<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-omp-xxs text-(--omp-muted)">
																<span>{tok.id.slice(0, 12)}</span>
																<span>
																	{tok.lastUsedAt !== null
																		? t("bots.hostAccess.lastUsed", {
																				time: new Date(tok.lastUsedAt).toLocaleString(),
																			})
																		: t("bots.hostAccess.neverUsed")}
																</span>
															</div>
														</div>
														{!isRevoked && (
															<div className="flex shrink-0 items-center gap-1">
																<Button
																	type="button"
																	size="sm"
																	variant="secondary"
																	data-host-token-rotate={tok.id}
																	disabled={isRotating || isRevoking}
																	onClick={() => void handleRotateHostToken(tok)}
																>
																	<RotateCcw
																		size={10}
																		className={cx("mr-1", isRotating && "animate-spin")}
																	/>
																	{t("bots.hostAccess.rotate")}
																</Button>
																<Button
																	type="button"
																	size="sm"
																	variant="ghost"
																	data-host-token-revoke={tok.id}
																	disabled={isRotating || isRevoking}
																	onClick={() => setRevokeTokenTarget(tok)}
																>
																	{t("bots.hostAccess.revoke")}
																</Button>
															</div>
														)}
													</div>
												);
											})}
										</div>
									)}
								</div>
							)}
						</div>
					)}
				</div>
			</Modal>

			<RemoteDeployModal
				open={open && deployModalOpen}
				initialHost={deployInitialHost}
				onClose={() => {
					setDeployModalOpen(false);
					setDeployInitialHost(null);
					if (isDirectEditSshIntent) onClose();
				}}
				onDeployed={() => {
					const sessionId = modalSessionRef.current;
					setAddOpen(false);
					void loadSavedRemoteHosts().then(hosts => {
						if (sessionId !== modalSessionRef.current) return;
						runHostHealthProbes(hosts);
					});
				}}
			/>

			<ConfirmDialog
				open={open && confirmRegeneratePairing}
				title={t("bots.hostAccess.regenerateTitle")}
				message={t("bots.hostAccess.regenerateConfirm")}
				confirmLabel={t("bots.hostAccess.regenerate")}
				cancelLabel={t("common.cancel")}
				busy={regeneratingPairing}
				onCancel={() => {
					if (!regeneratingPairing) setConfirmRegeneratePairing(false);
				}}
				onConfirm={() => void handleRegenerateHostPairingCode()}
			/>

			<ConfirmDialog
				open={open && revokeTokenTarget !== null}
				title={t("bots.hostAccess.revokeTitle")}
				message={
					revokeTokenTarget
						? t(
								revokeTokenTarget.id === currentTokenId
									? "bots.hostAccess.revokeCurrentConfirm"
									: "bots.hostAccess.revokeConfirm",
								{ name: revokeTokenTarget.name || revokeTokenTarget.id },
							)
						: ""
				}
				confirmLabel={t("bots.hostAccess.revoke")}
				cancelLabel={t("common.cancel")}
				busy={revokingTokenId !== null}
				onCancel={() => {
					if (!revokingTokenId) setRevokeTokenTarget(null);
				}}
				onConfirm={() => void handleConfirmRevokeHostToken()}
			/>

			<ConfirmDialog
				open={open && deleteVaultTarget !== null}
				title={t("bots.vault.deleteTitle")}
				message={t("bots.vault.deleteConfirm", { key: deleteVaultTarget ?? "" })}
				confirmLabel={t("common.delete")}
				cancelLabel={t("common.cancel")}
				busy={vaultDeletingKey !== null}
				onCancel={() => {
					if (!vaultDeletingKey) setDeleteVaultTarget(null);
				}}
				onConfirm={() => {
					if (deleteVaultTarget) void handleDeleteVaultSecret(deleteVaultTarget);
				}}
			/>

			<ConfirmDialog
				open={removeHostTarget !== null}
				title={t("common.delete")}
				message={t("bots.removeSavedHostConfirm", { name: removeHostTarget?.name ?? "" })}
				confirmLabel={t("common.delete")}
				busy={removingHost}
				onCancel={() => {
					if (!removingHost) setRemoveHostTarget(null);
				}}
				onConfirm={() => {
					if (!removeHostTarget || removingHost) return;
					const sessionId = modalSessionRef.current;
					setRemovingHost(true);
					void removeSavedRemoteHost(removeHostTarget.id)
						.then(() => setRemoveHostTarget(null))
						.catch(err => {
							setRemoveHostTarget(null);
							if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
						})
						.finally(() => setRemovingHost(false));
				}}
			/>
		</>
	);
}
