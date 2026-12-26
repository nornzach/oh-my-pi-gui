import {
	AlertTriangle,
	ArrowUpCircle,
	Check,
	ChevronDown,
	ChevronRight,
	Cloud,
	Container,
	Copy,
	Cpu,
	Download,
	PlugZap,
	Plus,
	RefreshCw,
	Rocket,
	Settings2,
	Terminal,
	Trash2,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
	DEFAULT_BOT_HOST_PORT,
	findMatchingSavedRemoteHost,
	getSavedHostCandidateUrls,
	matchesSavedRemoteHost,
} from "../../../shared/bot-host-url";
import type { BotMigrationResult, RemoteHostBackend, SavedRemoteHost } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { RemoteDeployModal } from "./RemoteDeployModal";

export interface HostSettingsModalProps {
	open: boolean;
	onClose: () => void;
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
	capabilities?: string[];
	viaFallback?: boolean;
}

function hostNeedsUpgrade(hostVersion: string | null | undefined, capabilities: string[] | undefined): boolean {
	if (Array.isArray(capabilities)) {
		return (
			!capabilities.includes("smart-auto") ||
			!capabilities.includes("migration-import") ||
			!capabilities.includes("seed-merge-v2") ||
			!capabilities.includes("migration-ecosystem-v2") ||
			!capabilities.includes("fork-omp-rpc")
		);
	}
	if (hostVersion) {
		const parsed = Number.parseInt(hostVersion, 10);
		if (Number.isFinite(parsed) && parsed < 2) return true;
	}
	return false;
}

async function probeHostHealth(item: SavedRemoteHost, signal: AbortSignal): Promise<SavedHostHealthProbe> {
	const urls = getSavedHostCandidateUrls(item);
	for (let i = 0; i < urls.length; i += 1) {
		if (signal.aborted) return { state: "offline" };
		const startedAt = Date.now();
		const timeoutController = typeof AbortController !== "undefined" ? new AbortController() : null;
		const timer = timeoutController ? window.setTimeout(() => timeoutController.abort(), 3_500) : null;
		const onParentAbort = () => timeoutController?.abort();
		signal.addEventListener("abort", onParentAbort, { once: true });
		try {
			const res = await fetch(`${urls[i]}/health`, {
				...(timeoutController ? { signal: timeoutController.signal } : {}),
			});
			if (res.ok) {
				const latencyMs = Math.max(1, Date.now() - startedAt);
				const data = (await res.json().catch(() => ({}))) as {
					ok?: unknown;
					hostBackend?: unknown;
					hostVersion?: unknown;
					capabilities?: unknown;
				};
				if (data.ok === false) continue;
				const backend =
					data.hostBackend === "native" || data.hostBackend === "docker" ? data.hostBackend : undefined;
				const hostVersion = typeof data.hostVersion === "string" ? data.hostVersion : undefined;
				const capabilities = Array.isArray(data.capabilities)
					? data.capabilities.filter((c): c is string => typeof c === "string")
					: undefined;
				return { state: "online", latencyMs, backend, hostVersion, capabilities, viaFallback: i > 0 };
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

function HostSettingsModalBody({ open, onClose }: HostSettingsModalProps) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const connection = useBotHostStore(s => s.connection);
	const hostVersion = useBotHostStore(s => s.hostVersion);
	const hostBootstrapLoaded = useBotHostStore(s => s.hostBootstrapLoaded);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const hasHostCapability = (cap: string) => hostMode === "local" || hostCapabilities.includes(cap);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const activePairingCode = useBotHostStore(s => s.activePairingCode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const dockerStatus = useBotHostStore(s => s.dockerStatus);
	const dockerStarting = useBotHostStore(s => s.dockerStarting);
	const remoteDeploying = useBotHostStore(s => s.remoteDeploying);
	const remoteDeployProgress = useBotHostStore(s => s.remoteDeployProgress);
	const remoteDeployLogs = useBotHostStore(s => s.remoteDeployLogs);
	const remoteUpgradingHostId = useBotHostStore(s => s.remoteUpgradingHostId);
	const switchingHostId = useBotHostStore(s => s.switchingHostId);
	const migratingToRemote = useBotHostStore(s => s.migratingToRemote);
	const switchHostMode = useBotHostStore(s => s.switchHostMode);
	const connect = useBotHostStore(s => s.connect);
	const loadSavedRemoteHosts = useBotHostStore(s => s.loadSavedRemoteHosts);
	const connectSavedRemoteHost = useBotHostStore(s => s.connectSavedRemoteHost);
	const cancelHostSwitch = useBotHostStore(s => s.cancelHostSwitch);
	const removeSavedRemoteHost = useBotHostStore(s => s.removeSavedRemoteHost);
	const upgradeRemoteHost = useBotHostStore(s => s.upgradeRemoteHost);
	const cancelRemoteUpgrade = useBotHostStore(s => s.cancelRemoteUpgrade);
	const syncLocalBotsToRemote = useBotHostStore(s => s.syncLocalBotsToRemote);
	const disconnect = useBotHostStore(s => s.disconnect);
	const reconnectNow = useBotHostStore(s => s.reconnectNow);
	const refreshDockerStatus = useBotHostStore(s => s.refreshDockerStatus);
	const startLocalDocker = useBotHostStore(s => s.startLocalDocker);
	const stopLocalDocker = useBotHostStore(s => s.stopLocalDocker);

	const [addOpen, setAddOpen] = useState(false);
	const [addTab, setAddTab] = useState<"deploy" | "pair">("deploy");
	const [remoteUrl, setRemoteUrl] = useState("");
	const [pairingCode, setPairingCode] = useState("");
	const [pairingBusy, setPairingBusy] = useState(false);
	const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
	const [copiedPairingCode, setCopiedPairingCode] = useState(false);
	const [deployModalOpen, setDeployModalOpen] = useState(false);
	const [deployInitialHost, setDeployInitialHost] = useState<SavedRemoteHost | null>(null);
	const [removeHostTarget, setRemoveHostTarget] = useState<{ id: string; name: string } | null>(null);
	const [removingHost, setRemovingHost] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [dockerPanelOpen, setDockerPanelOpen] = useState(false);
	const [dockerChecking, setDockerChecking] = useState(false);
	const [dockerStopping, setDockerStopping] = useState(false);
	const [dockerCheckFailed, setDockerCheckFailed] = useState(false);
	const [showFallbackLogs, setShowFallbackLogs] = useState(false);
	const [hostHealthById, setHostHealthById] = useState<Record<string, SavedHostHealthProbe>>({});
	const [probingHosts, setProbingHosts] = useState(false);

	// Inline Sync Local Bots sheet
	const [syncOpen, setSyncOpen] = useState(false);
	const [includeWorkspaces, setIncludeWorkspaces] = useState(true);
	const [includeAgentSeed, setIncludeAgentSeed] = useState(true);
	const [includeMessages, setIncludeMessages] = useState(false);
	const [pauseLocalRoutines, setPauseLocalRoutines] = useState(true);
	const [syncResult, setSyncResult] = useState<BotMigrationResult | null>(null);

	const copiedTimerRef = useRef<number | null>(null);
	const dockerCheckGenRef = useRef(0);
	const connectAttemptGenRef = useRef(0);
	const modalSessionRef = useRef(0);
	const upgradeCancelledRef = useRef(false);
	const healthProbeAbortRef = useRef<AbortController | null>(null);
	const prevConnUrlRef = useRef<string | null>(connection?.baseUrl ?? null);

	const runHostHealthProbes = useCallback((hosts: SavedRemoteHost[]) => {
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
			}),
		).finally(() => {
			if (healthProbeAbortRef.current === controller) {
				setProbingHosts(false);
			}
		});
	}, []);

	useEffect(() => {
		return () => {
			modalSessionRef.current += 1;
			dockerCheckGenRef.current += 1;
			connectAttemptGenRef.current += 1;
			healthProbeAbortRef.current?.abort();
			healthProbeAbortRef.current = null;
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
		};
	}, []);

	// Reset sync drawer state whenever the active connection changes so Host A's summary never leaks into Host B.
	useEffect(() => {
		const nextUrl = connection?.baseUrl ?? null;
		if (prevConnUrlRef.current !== nextUrl) {
			prevConnUrlRef.current = nextUrl;
			setSyncOpen(false);
			setSyncResult(null);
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

	useEffect(() => {
		const sessionId = ++modalSessionRef.current;
		if (!open) {
			dockerCheckGenRef.current += 1;
			connectAttemptGenRef.current += 1;
			upgradeCancelledRef.current = false;
			healthProbeAbortRef.current?.abort();
			healthProbeAbortRef.current = null;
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
			setAddOpen(false);
			setAddTab("deploy");
			setDeployModalOpen(false);
			setDeployInitialHost(null);
			setRemoveHostTarget(null);
			setSyncOpen(false);
			setSyncResult(null);
			setShowFallbackLogs(false);
			return;
		}
		void loadSavedRemoteHosts().then(hosts => {
			if (sessionId !== modalSessionRef.current) return;
			runHostHealthProbes(hosts);
		});
	}, [open, loadSavedRemoteHosts, runHostHealthProbes]);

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
			await connect(remoteUrl, pairingCode, "remote");
			if (attemptGen !== connectAttemptGenRef.current) return;
			setPairingCode("");
			setRemoteUrl("");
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

	const handleUpgradeHost = async (item?: SavedRemoteHost) => {
		const sessionId = modalSessionRef.current;
		upgradeCancelledRef.current = false;
		setError(null);
		setNotice(null);
		const resolved = item ?? matchedSavedRemote ?? undefined;
		const res = await upgradeRemoteHost(resolved?.id);
		if (sessionId !== modalSessionRef.current) return;
		if (res.ok) {
			setNotice(res.message);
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
	const isLocalDockerActive = hostMode === "local-docker";
	const isLocalDockerConnected = isLocalDockerActive && connectionState === "connected";
	const isRemoteSelected = hostMode === "remote" && connection !== null;
	const isRemoteConnected = isRemoteSelected && connectionState === "connected";
	const canSyncMigration = hasHostCapability("migration-import");
	const activeHostNeedsUpgrade =
		hostMode !== "local" &&
		connectionState === "connected" &&
		hostBootstrapLoaded &&
		(!hasHostCapability("smart-auto") ||
			!hasHostCapability("migration-import") ||
			!hasHostCapability("seed-merge-v2") ||
			!hasHostCapability("migration-ecosystem-v2") ||
			!hasHostCapability("fork-omp-rpc"));
	const remoteActionBusy = migratingToRemote || remoteDeploying || remoteUpgradingHostId !== null;
	const dockerBusy = dockerStarting || dockerStopping;
	const showLegacyHostBanner =
		hostMode !== "local" &&
		connectionState === "connected" &&
		hostBootstrapLoaded &&
		!hasHostCapability("smart-auto");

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

	return (
		<>
			<Modal open={open} onClose={onClose} title={t("bots.hostSettings")} size="md">
				<div className="flex flex-col gap-3">
					{error && <BotActionError message={error} onDismiss={() => setError(null)} />}
					{notice && (
						<div className="flex items-center justify-between gap-2 rounded-xl border border-(--omp-success)/40 bg-(--omp-success-dim) px-3 py-2 text-omp-xxs text-(--omp-text)">
							<span>{notice}</span>
							<button
								type="button"
								aria-label={t("common.close")}
								onClick={() => setNotice(null)}
								className="text-(--omp-muted) hover:text-(--omp-text)"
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

					{/* 1. Local Machine Row — always clickable as an escape hatch */}
					<button
						type="button"
						aria-pressed={isLocalActive}
						onClick={handleSwitchToLocal}
						className={cx(
							"flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-colors",
							isLocalActive
								? "border-(--omp-accent) bg-(--omp-accent-dim)"
								: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
						)}
					>
						<Cpu
							size={15}
							className={cx("shrink-0", isLocalActive ? "text-(--omp-accent)" : "text-(--omp-muted)")}
						/>
						<div className="min-w-0 flex-1">
							<div className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
								<span>{t("bots.mode.local")}</span>
								{isLocalActive && (
									<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-success-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-success)">
										<span className="size-1.5 rounded-full bg-(--omp-success)" />
										{t("bots.hostSwitcher.connected")}
									</span>
								)}
							</div>
							<div className="text-omp-xxs text-(--omp-muted)">{t("bots.mode.localDesc")}</div>
						</div>
					</button>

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
										{isRemoteConnected && (activeHostNeedsUpgrade || remoteUpgradingHostId === "active") && (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												disabled={remoteActionBusy}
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
									const itemNeedsUpgrade = isActive
										? activeHostNeedsUpgrade
										: probe?.state === "online"
											? hostNeedsUpgrade(probe.hostVersion ?? item.hostVersion, probe.capabilities)
											: hostNeedsUpgrade(item.hostVersion, undefined);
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
														{itemBackend && (
															<span className="shrink-0 rounded bg-(--omp-surface-subtle) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
																{itemBackend === "native"
																	? t("bots.hostSwitcher.backendNative")
																	: t("bots.hostSwitcher.backendDocker")}
															</span>
														)}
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
															{(itemNeedsUpgrade || isUpgradingThis) && (
																<Button
																	type="button"
																	size="sm"
																	variant="secondary"
																	disabled={remoteActionBusy}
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
															{item.sshHost && item.sshUser && (itemNeedsUpgrade || isUpgradingThis) && (
																<Button
																	type="button"
																	size="sm"
																	variant="ghost"
																	disabled={remoteActionBusy}
																	onClick={() => void handleUpgradeHost(item)}
																	aria-label={t("bots.hostUpgrade.action")}
																	title={t("bots.hostUpgrade.action")}
																>
																	{isUpgradingThis ? (
																		<Spinner size="sm" />
																	) : (
																		<ArrowUpCircle size={12} />
																	)}
																</Button>
															)}
														</>
													)}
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
															? t("bots.dockerRunning", { port: extractPort(dockerStatus.hostUrl) })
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
				</div>
			</Modal>

			<RemoteDeployModal
				open={open && deployModalOpen}
				initialHost={deployInitialHost}
				onClose={() => {
					setDeployModalOpen(false);
					setDeployInitialHost(null);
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
