import {
	AlertTriangle,
	ArrowUpCircle,
	Bell,
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Container,
	Copy,
	Cpu,
	Download,
	KeyRound,
	Link2,
	Lock,
	Pencil,
	PlugZap,
	Plus,
	RefreshCw,
	Rocket,
	Send,
	Settings2,
	ShieldCheck,
	Terminal,
	Trash2,
	Unplug,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
	BotGlobalApprovalPolicy,
	BotHostSafeModeInfo,
	BotMcpGrantAction,
	BotMigrationResult,
	BotVaultSecretKind,
	BotVaultSecretMeta,
	CreateBotMcpGrantResult,
	MessagingChannelConfig,
	MessagingChannelKind,
	RemoteHostBackend,
	SavedRemoteHost,
	UpdateSavedRemoteHostPatch,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import {
	type BotChannelStatusItem,
	type MessagingChannelTestInput,
	type SetVaultSecretMeta,
	useBotHostStore,
} from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { BotActionError, BotSafeModeBanner, botErrorMessage } from "./BotFeedback";
import { RemoteDeployModal } from "./RemoteDeployModal";

export type HostSettingsIntent = "overview" | "add-remote" | "sync-local" | { editSshHostId: string };

export interface HostSettingsModalProps {
	open: boolean;
	onClose: () => void;
	initialIntent?: HostSettingsIntent | null;
}

const CHANNEL_KINDS: readonly MessagingChannelKind[] = ["telegram", "feishu", "discord", "slack", "webhook"];

const MCP_GRANT_ACTIONS: readonly BotMcpGrantAction[] = [
	"read_status",
	"chat",
	"memory_read",
	"routines_read",
	"routines_trigger",
];

const VAULT_SECRET_KINDS: readonly { value: BotVaultSecretKind; label: string }[] = [
	{ value: "login", label: "Login (Browser)" },
	{ value: "api_key", label: "API Key" },
	{ value: "totp", label: "TOTP / 2FA" },
	{ value: "env", label: "Environment" },
];

interface MessagingChannelWriteConfig extends MessagingChannelConfig {
	botToken?: string;
	allowedChatIds?: string[];
	signingSecret?: string;
}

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
	const revokeMcpGrant = useBotHostStore(s => s.revokeMcpGrant);
	const deleteMcpGrant = useBotHostStore(s => s.deleteMcpGrant);
	const listVaultSecrets = useBotHostStore(s => s.listVaultSecrets);
	const setVaultSecret = useBotHostStore(s => s.setVaultSecret);
	const deleteVaultSecret = useBotHostStore(s => s.deleteVaultSecret);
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
	const syncModelCatalogToRemote = useBotHostStore(s => s.syncModelCatalogToRemote);
	const disconnect = useBotHostStore(s => s.disconnect);
	const reconnectNow = useBotHostStore(s => s.reconnectNow);
	const refreshDockerStatus = useBotHostStore(s => s.refreshDockerStatus);
	const startLocalDocker = useBotHostStore(s => s.startLocalDocker);
	const stopLocalDocker = useBotHostStore(s => s.stopLocalDocker);

	const [workspacePolicySaving, setWorkspacePolicySaving] = useState(false);
	const [addOpen, setAddOpen] = useState(false);
	const [addTab, setAddTab] = useState<"deploy" | "pair">("deploy");
	const [remoteUrl, setRemoteUrl] = useState("");
	const [pairingCode, setPairingCode] = useState("");
	const [remoteName, setRemoteName] = useState("");
	const [remoteDescription, setRemoteDescription] = useState("");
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
	const [companionFeedback, setCompanionFeedback] = useState<{ ok: boolean; message: string } | null>(null);

	// Collapsed-by-default Optional External Messaging Channels state
	const [channelsOpen, setChannelsOpen] = useState(false);
	const [channelsLoading, setChannelsLoading] = useState(false);
	const [addChannelOpen, setAddChannelOpen] = useState(false);
	const [newChannelKind, setNewChannelKind] = useState<MessagingChannelKind>("telegram");
	const [newChannelName, setNewChannelName] = useState("");
	const [newBotToken, setNewBotToken] = useState("");
	const [newAllowedChatIds, setNewAllowedChatIds] = useState("");
	const [newWebhookUrl, setNewWebhookUrl] = useState("");
	const [newSigningSecret, setNewSigningSecret] = useState("");
	const [editingChannelId, setEditingChannelId] = useState<string | null>(null);
	const [editChannelName, setEditChannelName] = useState("");
	const [editBotToken, setEditBotToken] = useState("");
	const [editAllowedChatIds, setEditAllowedChatIds] = useState("");
	const [editWebhookUrl, setEditWebhookUrl] = useState("");
	const [editSigningSecret, setEditSigningSecret] = useState("");
	const [channelSaving, setChannelSaving] = useState(false);
	const [testingChannelId, setTestingChannelId] = useState<string | null>(null);
	const [channelFeedbackById, setChannelFeedbackById] = useState<Record<string, ChannelTestFeedback>>({});

	// Collapsed-by-default MCP External Access state (M10)
	const [mcpSectionOpen, setMcpSectionOpen] = useState(false);
	const [mcpGrantName, setMcpGrantName] = useState("");
	const [mcpSelectedActions, setMcpSelectedActions] = useState<BotMcpGrantAction[]>(["read_status", "chat"]);
	const [mcpBotScope, setMcpBotScope] = useState("*");
	const [mcpRateLimit, setMcpRateLimit] = useState("30");
	const [mcpMaxConcurrent, setMcpMaxConcurrent] = useState("2");
	const [mcpDailyBudget, setMcpDailyBudget] = useState("");
	const [mcpToggling, setMcpToggling] = useState(false);
	const [mcpSubmitting, setMcpSubmitting] = useState(false);
	const [mcpBusyGrantId, setMcpBusyGrantId] = useState<string | null>(null);
	const [createdMcpResult, setCreatedMcpResult] = useState<CreateBotMcpGrantResult | null>(null);
	const [mcpCopiedField, setMcpCopiedField] = useState<"url" | "token" | "snippet" | null>(null);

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

	// Inline Sync Local Bots sheet
	const [syncOpen, setSyncOpen] = useState(false);
	const [includeWorkspaces, setIncludeWorkspaces] = useState(true);
	const [includeAgentSeed, setIncludeAgentSeed] = useState(true);
	const [includeMessages, setIncludeMessages] = useState(false);
	const [pauseLocalRoutines, setPauseLocalRoutines] = useState(true);
	const [syncResult, setSyncResult] = useState<BotMigrationResult | null>(null);

	const copiedTimerRef = useRef<number | null>(null);
	const mcpCopiedTimerRef = useRef<number | null>(null);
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
		};
	}, []);

	// Reset sync drawer state whenever the active connection changes so Host A's summary never leaks into Host B.
	useEffect(() => {
		const nextUrl = connection?.baseUrl ?? null;
		if (prevConnUrlRef.current !== nextUrl) {
			prevConnUrlRef.current = nextUrl;
			setSyncOpen(false);
			setSyncResult(null);
			setCreatedMcpResult(null);
			setMcpCopiedField(null);
			setVaultSecrets([]);
			setVaultError(null);
		}
	}, [connection?.baseUrl]);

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
			setChannelFeedbackById({});
			setCompanionFeedback(null);
			setMcpSectionOpen(false);
			setMcpGrantName("");
			setMcpSelectedActions(["read_status", "chat"]);
			setMcpBotScope("*");
			setMcpRateLimit("30");
			setMcpMaxConcurrent("2");
			setMcpDailyBudget("");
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

	useEffect(() => {
		if (!open || !vaultSectionOpen || !canAccessVault) return;
		if (hostMode !== "local" && !connection?.baseUrl) return;
		const sessionId = modalSessionRef.current;
		setVaultLoading(true);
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
	}, [open, vaultSectionOpen, canAccessVault, hostMode, connection?.baseUrl, listVaultSecrets]);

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
			if (trimmedName || trimmedDesc) {
				await connect(remoteUrl, pairingCode, "remote", {
					...(trimmedName ? { name: trimmedName } : {}),
					...(trimmedDesc ? { description: trimmedDesc } : {}),
				});
			} else {
				await connect(remoteUrl, pairingCode, "remote");
			}
			if (attemptGen !== connectAttemptGenRef.current) return;
			setPairingCode("");
			setRemoteUrl("");
			setRemoteName("");
			setRemoteDescription("");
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
		return JSON.stringify(
			{
				mcpServers: {
					"omp-bot": {
						type: "http",
						url: mcpEndpointUrl,
						headers: {
							Authorization: `Bearer ${createdMcpResult.token}`,
						},
					},
				},
			},
			null,
			2,
		);
	}, [createdMcpResult, mcpEndpointUrl]);

	const copyMcpText = useCallback((field: "url" | "token" | "snippet", text: string) => {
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
		try {
			await setMcpEnabled(!mcpStatus.enabled);
		} finally {
			if (sessionId === modalSessionRef.current) setMcpToggling(false);
		}
	};

	const handleToggleMcpAction = (action: BotMcpGrantAction) => {
		setMcpSelectedActions(prev => (prev.includes(action) ? prev.filter(item => item !== action) : [...prev, action]));
	};

	const handleCreateMcpGrant = async (event: FormEvent) => {
		event.preventDefault();
		const trimmedName = mcpGrantName.trim();
		if (!trimmedName || mcpSelectedActions.length === 0 || mcpSubmitting) return;
		const parsedRate = Number.parseInt(mcpRateLimit, 10);
		const rateLimitPerHour = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 30;
		const parsedConcurrent = Number.parseInt(mcpMaxConcurrent, 10);
		const maxConcurrent = Number.isFinite(parsedConcurrent) && parsedConcurrent >= 1 ? parsedConcurrent : 2;
		const trimmedBudget = mcpDailyBudget.trim();
		let dailyBudgetUsd: number | null = null;
		if (trimmedBudget !== "") {
			const parsedBudget = Number.parseFloat(trimmedBudget);
			if (!Number.isFinite(parsedBudget) || parsedBudget < 0) {
				setError("Daily budget must be 0 or greater, or left blank for unlimited.");
				return;
			}
			dailyBudgetUsd = parsedBudget;
		}
		const sessionId = modalSessionRef.current;
		setMcpSubmitting(true);
		setError(null);
		try {
			const result = await createMcpGrant({
				name: trimmedName,
				allowedActions: [...mcpSelectedActions],
				allowedBotIds: mcpBotScope === "*" ? ["*"] : [mcpBotScope],
				rateLimitPerHour,
				maxConcurrent,
				dailyBudgetUsd,
			});
			if (sessionId !== modalSessionRef.current) return;
			if (result) {
				setCreatedMcpResult(result);
				setMcpGrantName("");
				setMcpMaxConcurrent("2");
				setMcpDailyBudget("");
			}
		} finally {
			if (sessionId === modalSessionRef.current) setMcpSubmitting(false);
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
			}
		} catch (err) {
			if (sessionId === modalSessionRef.current) setVaultError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setVaultDeletingKey(null);
		}
	};

	const handleRevokeMcpGrant = async (grantId: string) => {
		if (mcpBusyGrantId) return;
		const sessionId = modalSessionRef.current;
		setMcpBusyGrantId(grantId);
		try {
			await revokeMcpGrant(grantId);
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
	const canSubmitChannel = useMemo(() => {
		if (channelSaving || isRemoteDisconnected) return false;
		if (newChannelKind === "telegram") {
			return Boolean(newBotToken.trim()) && parsedNewAllowedChatIds.length > 0;
		}
		return Boolean(newWebhookUrl.trim());
	}, [channelSaving, isRemoteDisconnected, newChannelKind, newBotToken, parsedNewAllowedChatIds, newWebhookUrl]);

	const canSubmitEditedChannel = useCallback(
		(channel: MessagingChannelConfig) => {
			if (channelSaving || isRemoteDisconnected) return false;
			if (channel.kind === "telegram") {
				const hasToken = Boolean(editBotToken.trim() || channel.botTokenConfigured);
				return hasToken && parseChatIds(editAllowedChatIds).length > 0;
			}
			return Boolean(editWebhookUrl.trim());
		},
		[channelSaving, isRemoteDisconnected, editBotToken, editAllowedChatIds, editWebhookUrl],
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

	const handleToggleChannel = async (channel: MessagingChannelConfig) => {
		if (channelSaving || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setError(null);
		try {
			const nextChannels: MessagingChannelConfig[] = configuredChannels.map(item =>
				item.id === channel.id ? { ...item, enabled: !item.enabled } : item,
			);
			await updateExecutiveSettings({ messagingChannels: nextChannels });
			if (sessionId === modalSessionRef.current) void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const handleDeleteChannel = async (channelId: string) => {
		if (channelSaving || isRemoteDisconnected) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setError(null);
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
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const startEditingChannel = (channel: MessagingChannelConfig) => {
		setAddChannelOpen(false);
		setEditingChannelId(channel.id);
		setEditChannelName(channel.name);
		setEditBotToken("");
		setEditAllowedChatIds(channel.chatId ?? "");
		setEditWebhookUrl(channel.webhookUrl ?? "");
		setEditSigningSecret("");
	};

	const handleSaveEditedChannel = async (event: FormEvent, channel: MessagingChannelConfig) => {
		event.preventDefault();
		if (!canSubmitEditedChannel(channel)) return;
		const sessionId = modalSessionRef.current;
		setChannelSaving(true);
		setError(null);
		try {
			const kindLabel = t(`bots.executive.channels.kind.${channel.kind}`);
			const allowedChatIds = parseChatIds(editAllowedChatIds);
			const nextChannels: MessagingChannelWriteConfig[] = configuredChannels.map(item => {
				if (item.id !== channel.id) return item;
				if (item.kind === "telegram") {
					const trimmedToken = editBotToken.trim();
					return {
						...item,
						name: editChannelName.trim() || kindLabel,
						...(trimmedToken ? { botToken: trimmedToken, botTokenConfigured: true } : {}),
						chatId: allowedChatIds.join(","),
						allowedChatIds,
						updatedAt: Date.now(),
					};
				}
				const trimmedSecret = editSigningSecret.trim();
				return {
					...item,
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
			setEditSigningSecret("");
			void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
		} finally {
			if (sessionId === modalSessionRef.current) setChannelSaving(false);
		}
	};

	const handleTestChannel = async (channel: MessagingChannelConfig) => {
		if (testingChannelId) return;
		const sessionId = modalSessionRef.current;
		setTestingChannelId(channel.id);
		setError(null);
		try {
			const payload: ChannelTestPayload = {
				id: channel.id,
				channelId: channel.id,
				kind: channel.kind,
				name: channel.name,
				enabled: channel.enabled,
				botTokenConfigured: channel.botTokenConfigured,
				chatId: channel.chatId ?? null,
				webhookUrl: channel.webhookUrl ?? null,
			};
			const res = await testMessagingChannel(payload);
			if (sessionId !== modalSessionRef.current) return;
			setChannelFeedbackById(prev => ({
				...prev,
				[channel.id]: res.ok
					? { ok: true, message: t("bots.executive.channels.testSuccess") }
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
		setError(null);
		try {
			const kindLabel = t(`bots.executive.channels.kind.${newChannelKind}`);
			const channelId = `ch-${newChannelKind}-${Date.now().toString(36)}`;
			const allowedChatIds = parsedNewAllowedChatIds;
			const nextEntry: MessagingChannelWriteConfig =
				newChannelKind === "telegram"
					? {
							id: channelId,
							kind: "telegram",
							name: newChannelName.trim() || kindLabel,
							enabled: true,
							botToken: newBotToken.trim(),
							botTokenConfigured: true,
							chatId: allowedChatIds.join(","),
							allowedChatIds,
							updatedAt: Date.now(),
						}
					: {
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
							updatedAt: Date.now(),
						};
			const nextChannels: MessagingChannelWriteConfig[] = [...configuredChannels, nextEntry];
			await updateExecutiveSettings({ messagingChannels: nextChannels });
			if (sessionId !== modalSessionRef.current) return;
			setNewChannelName("");
			setNewBotToken("");
			setNewAllowedChatIds("");
			setNewWebhookUrl("");
			setNewSigningSecret("");
			setAddChannelOpen(false);
			void loadChannelStatuses().catch(() => undefined);
		} catch (err) {
			if (sessionId === modalSessionRef.current) setError(botErrorMessage(err));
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
																				setRemoteUrl(item.baseUrl);
																				setAddTab("pair");
																				setAddOpen(true);
																				setError(t("bots.savedHostRepairHint"));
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
									<form className="flex flex-col gap-2" onSubmit={event => void handleRemotePair(event)}>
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
											setEditingChannelId(null);
											setAddChannelOpen(prev => !prev);
										}}
										className="shrink-0"
									>
										<Plus size={12} className="mr-1" />
										{t("bots.executive.channels.add")}
									</Button>
								</div>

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
											const targetLabel = channel.kind === "telegram" ? channel.chatId : channel.webhookUrl;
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
															</div>
															{targetLabel && (
																<div className="mt-0.5 truncate font-mono text-omp-xxs text-(--omp-muted)">
																	{targetLabel}
																</div>
															)}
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
													value={newChannelKind}
													onChange={event => setNewChannelKind(event.target.value as MessagingChannelKind)}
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

									{mcpError && <BotActionError message={mcpError} />}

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
											{/* Enable/Disable Switch + Endpoint URL */}
											<div className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5">
												<div className="flex items-center justify-between gap-2">
													<span className="font-medium text-(--omp-text)">
														{mcpStatus.enabled ? t("bots.mcp.enabled") : t("bots.mcp.disabled")}
													</span>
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

											{/* One-time Created Bearer Token + Ready-to-copy JSON Snippet */}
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
													<div className="flex flex-col gap-1">
														<div className="flex items-center justify-end">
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
																	: t("bots.mcp.copySnippet")}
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

											{/* Compact Create Token Grant Form */}
											<form
												data-mcp-create-grant-form=""
												onSubmit={event => void handleCreateMcpGrant(event)}
												className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
											>
												<div className="font-medium text-(--omp-text)">{t("bots.mcp.createGrant")}</div>
												<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
													<label className="flex flex-col gap-1">
														<span className="text-(--omp-muted)">{t("bots.mcp.botsScope")}</span>
														<select
															data-mcp-bot-scope=""
															disabled={mcpSubmitting}
															value={mcpBotScope}
															onChange={event => setMcpBotScope(event.target.value)}
															className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
														>
															<option value="*">{t("bots.mcp.allBots")}</option>
															{bots.map(bot => (
																<option key={bot.id} value={bot.id}>
																	{bot.name}
																</option>
															))}
														</select>
													</label>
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
															Max concurrent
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
															placeholder="Blank = unlimited (0 = $0)"
														/>
													</div>
												</div>
												<p className="text-omp-xxs text-(--omp-muted)">
													Leave daily budget blank for unlimited; enter 0 to enforce a strict $0 cap.
												</p>

												<div className="flex justify-end pt-0.5">
													<Button
														type="submit"
														size="sm"
														variant="primary"
														data-mcp-create-grant-submit=""
														disabled={
															!mcpGrantName.trim() || mcpSelectedActions.length === 0 || mcpSubmitting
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

											{/* Existing Grants List */}
											{mcpStatus.grants.length === 0 ? (
												<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-2 text-center text-(--omp-muted)">
													{t("bots.mcp.grantsEmpty")}
												</div>
											) : (
												<div data-mcp-grants-list="" className="flex flex-col gap-1.5">
													{mcpStatus.grants.map(grant => {
														const isRevoked = grant.revokedAt !== null;
														const isBusy = mcpBusyGrantId === grant.id;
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

																	<div className="flex shrink-0 items-center gap-1">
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
									<span className="truncate">Secret Vault & Browser Logins</span>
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

									<form
										data-vault-entry-form=""
										onSubmit={event => void handleSaveVaultSecret(event)}
										className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-2.5"
									>
										<div className="font-medium text-(--omp-text)">Add or update vault secret</div>
										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-key`} className="text-(--omp-muted)">
													Key name
												</label>
												<Input
													id={`${fieldId}-vault-key`}
													data-vault-key-name=""
													compact
													maxLength={64}
													disabled={vaultSaving}
													value={vaultKeyName}
													onChange={event => setVaultKeyName(event.target.value)}
													placeholder="e.g. GITHUB_LOGIN"
												/>
											</div>
											<label className="flex flex-col gap-1">
												<span className="text-(--omp-muted)">Kind</span>
												<select
													data-vault-kind=""
													disabled={vaultSaving}
													value={vaultKind}
													onChange={event => setVaultKind(event.target.value as BotVaultSecretKind)}
													className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
												>
													{VAULT_SECRET_KINDS.map(opt => (
														<option key={opt.value} value={opt.value}>
															{opt.label}
														</option>
													))}
												</select>
											</label>
										</div>

										<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
											{vaultKind === "login" && (
												<div className="flex flex-col gap-1">
													<label htmlFor={`${fieldId}-vault-user`} className="text-(--omp-muted)">
														Username / Email
													</label>
													<Input
														id={`${fieldId}-vault-user`}
														data-vault-username=""
														compact
														disabled={vaultSaving}
														value={vaultUsername}
														onChange={event => setVaultUsername(event.target.value)}
														placeholder="user@example.com"
													/>
												</div>
											)}
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-value`} className="text-(--omp-muted)">
													{vaultKind === "login"
														? "Password"
														: vaultKind === "totp"
															? "TOTP Secret (Base32)"
															: "Secret value"}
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
													Allowed origins (comma-separated)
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
														TOTP 2FA secret (optional)
													</label>
													<Input
														id={`${fieldId}-vault-totp`}
														data-vault-totp-secret=""
														compact
														type="password"
														disabled={vaultSaving}
														value={vaultTotpSecret}
														onChange={event => setVaultTotpSecret(event.target.value)}
														placeholder="Base32 TOTP seed"
													/>
												</div>
											)}
											<div className="flex flex-col gap-1">
												<label htmlFor={`${fieldId}-vault-desc`} className="text-(--omp-muted)">
													Description (optional)
												</label>
												<Input
													id={`${fieldId}-vault-desc`}
													data-vault-description=""
													compact
													maxLength={240}
													disabled={vaultSaving}
													value={vaultDescription}
													onChange={event => setVaultDescription(event.target.value)}
													placeholder="e.g. Prod GitHub account"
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
											No vault secrets saved yet.
										</div>
									) : (
										<div data-vault-secrets-list="" className="flex flex-col gap-1.5">
											{vaultSecrets.map(secret => {
												const isDeleting = vaultDeletingKey === secret.keyName;
												return (
													<div
														key={secret.keyName}
														data-vault-secret={secret.keyName}
														className="omp-bot-surface-subtle flex items-start justify-between gap-2 rounded-lg px-2.5 py-2"
													>
														<div className="min-w-0 flex-1 space-y-1">
															<div className="flex flex-wrap items-center gap-1.5">
																<span className="truncate font-mono text-omp-xs font-medium text-(--omp-text)">
																	{secret.keyName}
																</span>
																<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-text-secondary)">
																	{secret.kind ?? "api_key"}
																</span>
																{secret.username && (
																	<span className="truncate font-mono text-omp-xxs text-(--omp-text-secondary)">
																		{secret.username}
																	</span>
																)}
																{secret.hasTotp && (
																	<span className="rounded bg-(--omp-success-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-success)">
																		2FA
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
														<button
															type="button"
															data-vault-delete={secret.keyName}
															disabled={isDeleting}
															aria-label={t("common.delete")}
															title={t("common.delete")}
															onClick={() => void handleDeleteVaultSecret(secret.keyName)}
															className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error) disabled:opacity-50"
														>
															<Trash2 size={12} />
														</button>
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
