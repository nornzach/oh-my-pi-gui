import {
	Check,
	Cloud,
	Container,
	Copy,
	Cpu,
	Eye,
	Maximize2,
	PlugZap,
	RefreshCw,
	Rocket,
	Shield,
	SlidersHorizontal,
	Sparkles,
	Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { BOT_ROLE_PRESETS, buildLayeredPromptPreview, isChineseLocale } from "../../../shared/bot-presets";
import type {
	BotActMode,
	BotApprovalMode,
	BotComputerTakeover,
	BotContainerProfile,
	BotDelegationDisplayMode,
	BotGlobalApprovalPolicy,
	BotGroup,
	BotHostMode,
	BotProfile,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { Button, ConfirmDialog, Input, Modal, Spinner, TextArea } from "../common";
import { SwitchTrack } from "../common/SwitchTrack";
import { BotAvatar } from "./avatar/BotAvatar";
import { AVATAR_COLORS, AVATAR_PRESETS } from "./avatar/presets";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { RemoteDeployModal } from "./RemoteDeployModal";

export interface BotSettingsPanelProps {
	activeBot: BotProfile | null;
	activeGroup: BotGroup | null;
}

function extractPort(hostUrl: string | null): string {
	if (!hostUrl) return "4195";
	try {
		return new URL(hostUrl).port || "4195";
	} catch {
		return "4195";
	}
}

function normalizeBotApprovalDraft(mode: BotApprovalMode | undefined): BotApprovalMode {
	if (!mode || mode === "inherit") return "inherit";
	if (mode === "workspace-auto" || mode === "smart-auto") return "smart-auto";
	return mode;
}

export function BotSettingsPanel({ activeBot, activeGroup }: BotSettingsPanelProps) {
	const t = useT();
	const { lang } = useLang();
	const isZh = isChineseLocale(lang);
	const hostMode = useBotHostStore(s => s.hostMode);
	const connection = useBotHostStore(s => s.connection);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const activePairingCode = useBotHostStore(s => s.activePairingCode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const dockerStatus = useBotHostStore(s => s.dockerStatus);
	const dockerStarting = useBotHostStore(s => s.dockerStarting);
	const bots = useBotHostStore(s => s.bots);
	const workspaceSettings = useBotHostStore(s => s.workspaceSettings);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const setDisplayPrefs = useBotHostStore(s => s.setDisplayPrefs);
	const updateWorkspaceSettings = useBotHostStore(s => s.updateWorkspaceSettings);
	const switchHostMode = useBotHostStore(s => s.switchHostMode);
	const connect = useBotHostStore(s => s.connect);
	const loadSavedRemoteHosts = useBotHostStore(s => s.loadSavedRemoteHosts);
	const connectSavedRemoteHost = useBotHostStore(s => s.connectSavedRemoteHost);
	const removeSavedRemoteHost = useBotHostStore(s => s.removeSavedRemoteHost);
	const disconnect = useBotHostStore(s => s.disconnect);
	const refreshDockerStatus = useBotHostStore(s => s.refreshDockerStatus);
	const startLocalDocker = useBotHostStore(s => s.startLocalDocker);
	const stopLocalDocker = useBotHostStore(s => s.stopLocalDocker);
	const updateBot = useBotHostStore(s => s.updateBot);
	const deleteBot = useBotHostStore(s => s.deleteBot);
	const updateGroup = useBotHostStore(s => s.updateGroup);
	const deleteGroup = useBotHostStore(s => s.deleteGroup);

	const availableModels = useModelStore(s => s.availableModels);

	// Remote pairing state
	const [remoteUrl, setRemoteUrl] = useState(connection?.baseUrl ?? "");
	const [pairingCode, setPairingCode] = useState("");
	const [pairingError, setPairingError] = useState<string | null>(null);
	const [pairingBusy, setPairingBusy] = useState(false);
	const [copiedPairingCode, setCopiedPairingCode] = useState(false);
	const [deployModalOpen, setDeployModalOpen] = useState(false);

	// Active bot draft state
	const [botName, setBotName] = useState("");
	const [botRole, setBotRole] = useState("");
	const [botModel, setBotModel] = useState("");
	const [botCustomModel, setBotCustomModel] = useState("");
	const [botShape, setBotShape] = useState("");
	const [botColor, setBotColor] = useState("");
	const [botApprovalMode, setBotApprovalMode] = useState<BotApprovalMode>("inherit");
	const [botActMode, setBotActMode] = useState<BotActMode>("auto");
	const [botComputerEnabled, setBotComputerEnabled] = useState(false);
	const [botComputerTakeover, setBotComputerTakeover] = useState<BotComputerTakeover>("fallback");
	const [botCrossInstance, setBotCrossInstance] = useState(false);
	const [botApprovalTimeoutSec, setBotApprovalTimeoutSec] = useState(600);
	const [botContainerProfile, setBotContainerProfile] = useState<BotContainerProfile>("desktop");
	const [botContainerQuota, setBotContainerQuota] = useState("2-4096");
	const [botInstructions, setBotInstructions] = useState("");
	const [promptEditorOpen, setPromptEditorOpen] = useState(false);
	const [promptEditorTab, setPromptEditorTab] = useState<"edit" | "preview">("edit");
	const [botSaving, setBotSaving] = useState(false);
	const [botSaved, setBotSaved] = useState(false);
	const [deleteBotOpen, setDeleteBotOpen] = useState(false);
	const [deletingBot, setDeletingBot] = useState(false);

	// Active group draft state
	const [groupName, setGroupName] = useState("");
	const [groupNotice, setGroupNotice] = useState("");
	const [groupMode, setGroupMode] = useState<"admin" | "everyone">("admin");
	const [groupMembers, setGroupMembers] = useState<string[]>([]);
	const [groupAdminBotId, setGroupAdminBotId] = useState<string>("");
	const [groupSaving, setGroupSaving] = useState(false);
	const [groupSaved, setGroupSaved] = useState(false);
	const [deleteGroupOpen, setDeleteGroupOpen] = useState(false);
	const [deletingGroup, setDeletingGroup] = useState(false);
	const [removeHostTarget, setRemoveHostTarget] = useState<{ id: string; name: string } | null>(null);
	const [removingHost, setRemovingHost] = useState(false);
	const [settingsError, setSettingsError] = useState<string | null>(null);

	const modelOptions = useMemo(() => {
		const seen = new Set<string>();
		const list: Array<{ id: string; label: string }> = [];
		for (const item of availableModels) {
			const full = item.provider ? `${item.provider}/${item.id}` : item.id;
			if (!seen.has(full)) {
				seen.add(full);
				list.push({ id: full, label: item.name ? `${item.name} (${full})` : full });
			}
		}
		return list;
	}, [availableModels]);

	const activeBotId = activeBot?.id;
	const activeGroupId = activeGroup?.id;
	const syncedBotRef = useRef<BotProfile | null>(null);
	const syncedGroupRef = useRef<BotGroup | null>(null);
	const botSavedTimerRef = useRef<number | null>(null);
	const groupSavedTimerRef = useRef<number | null>(null);
	const copiedPairingTimerRef = useRef<number | null>(null);

	useEffect(() => {
		return () => {
			if (botSavedTimerRef.current !== null) window.clearTimeout(botSavedTimerRef.current);
			if (groupSavedTimerRef.current !== null) window.clearTimeout(groupSavedTimerRef.current);
			if (copiedPairingTimerRef.current !== null) window.clearTimeout(copiedPairingTimerRef.current);
		};
	}, []);

	const isDirty = useMemo(() => {
		const synced = syncedBotRef.current;
		if (!synced || !activeBot || synced.id !== activeBot.id) return false;
		const draftModel = botModel === "__custom__" ? botCustomModel.trim() : botModel.trim();
		const syncedProfile: BotContainerProfile = synced.containerProfile === "headless" ? "headless" : "desktop";
		const syncedQuota = `${synced.containerCpus ?? (syncedProfile === "headless" ? 1 : 2)}-${synced.containerMemoryMb ?? (syncedProfile === "headless" ? 1024 : 4096)}`;
		return (
			botName !== synced.name ||
			botRole !== (synced.role ?? "") ||
			botShape !== (synced.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle") ||
			botColor !== (synced.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3") ||
			draftModel !== (synced.model ?? "") ||
			botApprovalMode !== normalizeBotApprovalDraft(synced.approvalMode) ||
			botActMode !== (synced.actMode ?? "auto") ||
			botComputerEnabled !== Boolean(synced.computerEnabled) ||
			botComputerTakeover !== (synced.computerTakeover ?? "fallback") ||
			botCrossInstance !== Boolean(synced.crossInstance) ||
			botApprovalTimeoutSec !== (synced.approvalTimeoutSec ?? 600) ||
			botContainerProfile !== syncedProfile ||
			botContainerQuota !== syncedQuota ||
			botInstructions !== (synced.instructions ?? "")
		);
	}, [
		activeBot,
		botName,
		botRole,
		botShape,
		botColor,
		botModel,
		botCustomModel,
		botApprovalMode,
		botActMode,
		botComputerEnabled,
		botComputerTakeover,
		botCrossInstance,
		botApprovalTimeoutSec,
		botContainerProfile,
		botContainerQuota,
		botInstructions,
	]);

	useEffect(() => {
		if (hostMode === "remote") {
			void loadSavedRemoteHosts();
		}
	}, [hostMode, loadSavedRemoteHosts]);

	useEffect(() => {
		if (connection?.baseUrl) setRemoteUrl(connection.baseUrl);
	}, [connection?.baseUrl]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: sync drafts when switching bots or when activeBot updates externally without unsaved edits
	useEffect(() => {
		if (!activeBot) {
			syncedBotRef.current = null;
			return;
		}
		const switchedBot = syncedBotRef.current?.id !== activeBot.id;
		if (!switchedBot && isDirty) return;
		syncedBotRef.current = activeBot;
		setBotName(activeBot.name);
		setBotRole(activeBot.role ?? "");
		setBotShape(activeBot.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle");
		setBotColor(activeBot.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3");
		const nextModel = activeBot.model ?? "";
		if (!nextModel || modelOptions.some(opt => opt.id === nextModel)) {
			setBotModel(nextModel);
			setBotCustomModel("");
		} else {
			setBotModel("__custom__");
			setBotCustomModel(nextModel);
		}
		setBotApprovalMode(normalizeBotApprovalDraft(activeBot.approvalMode));
		setBotActMode(activeBot.actMode ?? "auto");
		setBotComputerEnabled(Boolean(activeBot.computerEnabled));
		setBotComputerTakeover(activeBot.computerTakeover ?? "fallback");
		setBotCrossInstance(Boolean(activeBot.crossInstance));
		setBotApprovalTimeoutSec(activeBot.approvalTimeoutSec ?? 600);
		const syncedProfile: BotContainerProfile = activeBot.containerProfile === "headless" ? "headless" : "desktop";
		setBotContainerProfile(syncedProfile);
		setBotContainerQuota(
			`${activeBot.containerCpus ?? (syncedProfile === "headless" ? 1 : 2)}-${activeBot.containerMemoryMb ?? (syncedProfile === "headless" ? 1024 : 4096)}`,
		);
		setBotInstructions(activeBot.instructions ?? "");
		if (switchedBot) {
			setBotSaved(false);
			setDeleteBotOpen(false);
			setSettingsError(null);
		}
	}, [activeBot, activeBotId, modelOptions]);

	const groupIsDirty = useMemo(() => {
		const synced = syncedGroupRef.current;
		if (!synced || !activeGroup || synced.id !== activeGroup.id) return false;
		const sameMembers =
			groupMembers.length === synced.memberIds.length &&
			groupMembers.every((id, idx) => id === synced.memberIds[idx]);
		const expectedAdmin = groupMode === "admin" ? groupAdminBotId || groupMembers[0] || null : null;
		const currentAdmin = synced.mode === "admin" ? (synced.adminBotId ?? synced.memberIds[0] ?? null) : null;
		return (
			groupName !== synced.name ||
			groupNotice !== synced.notice ||
			groupMode !== synced.mode ||
			!sameMembers ||
			expectedAdmin !== currentAdmin
		);
	}, [activeGroup, groupName, groupNotice, groupMode, groupMembers, groupAdminBotId]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: sync group drafts when switching groups or when activeGroup updates externally without unsaved edits
	useEffect(() => {
		if (!activeGroup) {
			syncedGroupRef.current = null;
			return;
		}
		const switchedGroup = syncedGroupRef.current?.id !== activeGroup.id;
		if (!switchedGroup && groupIsDirty) return;
		syncedGroupRef.current = activeGroup;
		setGroupName(activeGroup.name);
		setGroupNotice(activeGroup.notice);
		setGroupMode(activeGroup.mode);
		setGroupMembers(activeGroup.memberIds);
		setGroupAdminBotId(activeGroup.adminBotId ?? activeGroup.memberIds[0] ?? "");
		if (switchedGroup) {
			setGroupSaved(false);
			setDeleteGroupOpen(false);
			setSettingsError(null);
		}
	}, [activeGroup, activeGroupId]);

	useEffect(() => {
		if (groupMembers.length === 0) {
			setGroupAdminBotId("");
			return;
		}
		if (!groupMembers.includes(groupAdminBotId)) {
			const chiefMember = bots.find(b => b.isMain && groupMembers.includes(b.id))?.id;
			setGroupAdminBotId(chiefMember ?? groupMembers[0] ?? "");
		}
	}, [groupMembers, groupAdminBotId, bots]);

	const handleRemoteConnect = async (event: FormEvent) => {
		event.preventDefault();
		if (!remoteUrl.trim() || !pairingCode.trim() || pairingBusy) return;
		setPairingBusy(true);
		setPairingError(null);
		try {
			await connect(remoteUrl, pairingCode, "remote");
			setPairingCode("");
		} catch (err) {
			setPairingError(err instanceof Error ? err.message : String(err));
		} finally {
			setPairingBusy(false);
		}
	};

	const handleSaveBot = async (): Promise<boolean> => {
		if (!activeBot || !botName.trim() || botSaving) return false;
		setBotSaving(true);
		setSettingsError(null);
		try {
			const resolvedModel = botModel === "__custom__" ? botCustomModel.trim() : botModel.trim();
			const updated = await updateBot(activeBot.id, {
				name: botName.trim(),
				role: botRole.trim(),
				avatarShape: botShape,
				avatarColor: botColor,
				model: resolvedModel,
				approvalMode: botApprovalMode,
				actMode: botActMode,
				computerEnabled: botComputerEnabled,
				computerTakeover: botComputerTakeover,
				crossInstance: botCrossInstance,
				approvalTimeoutSec: botApprovalTimeoutSec,
				...(hostMode !== "local"
					? {
							containerProfile: botContainerProfile,
							containerCpus: Number(botContainerQuota.split("-")[0]) || undefined,
							containerMemoryMb: Number(botContainerQuota.split("-")[1]) || undefined,
						}
					: {}),
				instructions: botInstructions,
			});
			if (updated) {
				syncedBotRef.current = updated;
				setBotName(updated.name);
				setBotRole(updated.role ?? "");
				const nextModel = updated.model ?? "";
				if (!nextModel || modelOptions.some(opt => opt.id === nextModel)) {
					setBotModel(nextModel);
					setBotCustomModel("");
				} else {
					setBotModel("__custom__");
					setBotCustomModel(nextModel);
				}
			}
			setBotSaved(true);
			if (botSavedTimerRef.current !== null) window.clearTimeout(botSavedTimerRef.current);
			botSavedTimerRef.current = window.setTimeout(() => setBotSaved(false), 1500);
			return true;
		} catch (err) {
			setSettingsError(botErrorMessage(err));
			return false;
		} finally {
			setBotSaving(false);
		}
	};

	const handleSaveGroup = async () => {
		if (!activeGroup || !groupName.trim() || groupMembers.length === 0 || groupSaving) return;
		setGroupSaving(true);
		setSettingsError(null);
		try {
			const updated = await updateGroup(activeGroup.id, {
				name: groupName.trim(),
				notice: groupNotice.trim(),
				mode: groupMode,
				memberIds: groupMembers,
				adminBotId: groupMode === "admin" ? groupAdminBotId || groupMembers[0] || null : null,
			});
			if (updated) {
				syncedGroupRef.current = updated;
				setGroupName(updated.name);
				setGroupNotice(updated.notice);
				setGroupMode(updated.mode);
				setGroupMembers(updated.memberIds);
				setGroupAdminBotId(updated.adminBotId ?? updated.memberIds[0] ?? "");
			}
			setGroupSaved(true);
			if (groupSavedTimerRef.current !== null) window.clearTimeout(groupSavedTimerRef.current);
			groupSavedTimerRef.current = window.setTimeout(() => setGroupSaved(false), 1500);
		} catch (err) {
			setSettingsError(botErrorMessage(err));
		} finally {
			setGroupSaving(false);
		}
	};

	const modeCards: Array<{ mode: BotHostMode; label: string; desc: string; icon: typeof Cpu }> = [
		{ mode: "local", label: t("bots.mode.local"), desc: t("bots.mode.localDesc"), icon: Cpu },
		{ mode: "local-docker", label: t("bots.mode.docker"), desc: t("bots.mode.dockerDesc"), icon: Container },
		{ mode: "remote", label: t("bots.mode.remote"), desc: t("bots.mode.remoteDesc"), icon: Cloud },
	];

	return (
		<div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-3">
			{settingsError && (
				<div className="sticky top-0 z-10 bg-(--omp-panel-bg) pb-1">
					<BotActionError message={settingsError} onDismiss={() => setSettingsError(null)} />
				</div>
			)}
			{/* Always reachable Host / Execution Mode section */}
			<section className="omp-bot-card p-3">
				<h3 className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.hostSettings")}</h3>
				<div className="mt-2 flex flex-col gap-1.5">
					{modeCards.map(item => {
						const Icon = item.icon;
						const active = hostMode === item.mode;
						return (
							<button
								key={item.mode}
								type="button"
								onClick={() =>
									void switchHostMode(item.mode).catch(err => setSettingsError(botErrorMessage(err)))
								}
								className={cx(
									"flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors",
									active
										? "border-(--omp-accent) bg-(--omp-accent-dim)"
										: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
								)}
							>
								<Icon
									size={15}
									className={cx("mt-0.5 shrink-0", active ? "text-(--omp-accent)" : "text-(--omp-muted)")}
								/>
								<div className="min-w-0 flex-1">
									<div className="text-omp-xs font-medium text-(--omp-text)">{item.label}</div>
									<div className="text-omp-xxs text-(--omp-muted)">{item.desc}</div>
								</div>
							</button>
						);
					})}
				</div>

				{hostMode === "local-docker" && (
					<div className="omp-bot-surface-subtle mt-3 p-2.5 text-omp-xs">
						<div className="flex items-center justify-between gap-2">
							<span className="font-medium text-[var(--omp-text)]">{t("bots.dockerStatusTitle")}</span>
							<button
								type="button"
								aria-label={t("bots.refreshFiles")}
								onClick={() => void refreshDockerStatus()}
								className="text-[var(--omp-muted)] hover:text-[var(--omp-text)]"
							>
								<RefreshCw size={12} />
							</button>
						</div>
						<div className="mt-1.5 text-omp-xxs text-[var(--omp-muted)]">
							{dockerStatus
								? dockerStatus.available
									? dockerStatus.running
										? t("bots.dockerRunning", { port: extractPort(dockerStatus.hostUrl) })
										: t("bots.dockerStopped")
									: dockerStatus.error || t("bots.dockerMissing")
								: t("bots.dockerChecking")}
						</div>
						{dockerStatus?.pairingCode && (
							<div className="mt-1 font-mono text-omp-xxs text-[var(--omp-text)]">
								{t("bots.pairingCode")}: {dockerStatus.pairingCode}
							</div>
						)}
						<div className="mt-2.5 flex items-center gap-2">
							{dockerStatus?.running ? (
								<Button
									size="sm"
									variant="secondary"
									onClick={() => void stopLocalDocker().catch(err => setSettingsError(botErrorMessage(err)))}
								>
									{t("bots.dockerStop")}
								</Button>
							) : (
								<Button
									size="sm"
									variant="primary"
									disabled={dockerStarting || (dockerStatus !== null && !dockerStatus.available)}
									onClick={() => void startLocalDocker().catch(err => setSettingsError(botErrorMessage(err)))}
								>
									{dockerStarting && <Spinner size="sm" className="mr-1.5" />}
									{t("bots.dockerStart")}
								</Button>
							)}
						</div>
					</div>
				)}

				{hostMode === "remote" && (
					<div className="mt-3 flex flex-col gap-3">
						<div className="omp-bot-surface-subtle flex items-center justify-between gap-2 p-2.5">
							<div className="min-w-0">
								<div className="text-omp-xs font-medium text-(--omp-text)">
									{t("bots.remoteDeploy.ctaTitle")}
								</div>
								<div className="text-omp-xxs text-(--omp-muted)">{t("bots.remoteDeploy.ctaDesc")}</div>
							</div>
							<Button type="button" size="sm" variant="secondary" onClick={() => setDeployModalOpen(true)}>
								<Rocket size={12} className="mr-1" />
								{t("bots.remoteDeploy.openWizard")}
							</Button>
						</div>

						{savedRemoteHosts.length > 0 && (
							<div className="omp-bot-surface-subtle flex flex-col gap-1.5 p-2.5">
								<div className="text-omp-xxs font-medium text-(--omp-text-secondary)">
									{t("bots.savedHostsTitle")}
								</div>
								<div className="flex flex-col gap-1.5">
									{savedRemoteHosts.map(item => {
										const isActive =
											connectionState === "connected" &&
											connection?.baseUrl.replace(/\/+$/, "") === item.baseUrl.replace(/\/+$/, "");
										return (
											<div
												key={item.id}
												className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5"
											>
												<div className="min-w-0 flex-1">
													<div className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
														<span
															aria-hidden="true"
															className={cx(
																"size-1.5 shrink-0 rounded-full",
																isActive ? "bg-(--omp-success)" : "bg-(--omp-dim)",
															)}
														/>
														<span className="truncate">{item.name}</span>
													</div>
													<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
														{item.baseUrl}
													</div>
												</div>
												<div className="flex shrink-0 items-center gap-1">
													{!isActive && (
														<Button
															type="button"
															size="sm"
															variant="secondary"
															disabled={pairingBusy}
															onClick={() => {
																setRemoteUrl(item.baseUrl);
																if (item.needsRepair) {
																	setPairingError(t("bots.savedHostRepairHint"));
																	return;
																}
																setPairingBusy(true);
																setPairingError(null);
																void connectSavedRemoteHost(item.id)
																	.catch(err => setPairingError(botErrorMessage(err)))
																	.finally(() => setPairingBusy(false));
															}}
														>
															{item.needsRepair ? t("bots.savedHostRepair") : t("bots.connect")}
														</Button>
													)}
													<button
														type="button"
														aria-label={t("common.delete")}
														title={t("common.delete")}
														disabled={pairingBusy}
														onClick={() => setRemoveHostTarget({ id: item.id, name: item.name })}
														className="rounded-md p-1 text-(--omp-muted) hover:text-(--omp-error)"
													>
														<Trash2 size={12} />
													</button>
												</div>
											</div>
										);
									})}
								</div>
							</div>
						)}

						{connection && connectionState === "connected" && (
							<div className="omp-bot-surface-subtle flex flex-col gap-2 p-2.5">
								<div className="flex items-center justify-between gap-2 text-omp-xs">
									<span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-(--omp-text)">
										<span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-(--omp-success)" />
										<span className="truncate">{t("bots.remotePaired")}</span>
									</span>
									<span className="truncate font-mono text-omp-xxs text-(--omp-muted)">
										{connection.baseUrl}
									</span>
								</div>
								{activePairingCode && (
									<div className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5">
										<div className="min-w-0">
											<div className="text-omp-xxs text-(--omp-muted)">{t("bots.currentPairingCode")}</div>
											<div className="font-mono text-omp-sm font-semibold tracking-widest text-(--omp-text)">
												{activePairingCode}
											</div>
										</div>
										<Button
											type="button"
											size="sm"
											variant="ghost"
											onClick={() => {
												if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
													void navigator.clipboard.writeText(activePairingCode).then(() => {
														setCopiedPairingCode(true);
														if (copiedPairingTimerRef.current !== null) {
															window.clearTimeout(copiedPairingTimerRef.current);
														}
														copiedPairingTimerRef.current = window.setTimeout(
															() => setCopiedPairingCode(false),
															1800,
														);
													});
												}
											}}
										>
											{copiedPairingCode ? (
												<Check size={12} className="mr-1 text-(--omp-success)" />
											) : (
												<Copy size={12} className="mr-1" />
											)}
											{copiedPairingCode ? t("bots.remoteDeploy.copied") : t("bots.copyPairingCode")}
										</Button>
									</div>
								)}
							</div>
						)}

						<form className="flex flex-col gap-2" onSubmit={event => void handleRemoteConnect(event)}>
							<label className="flex flex-col gap-1 text-omp-xxs">
								<span className="text-[var(--omp-muted)]">{t("bots.hostUrl")}</span>
								<Input
									value={remoteUrl}
									onChange={event => setRemoteUrl(event.target.value)}
									placeholder="https://bots.example.com"
								/>
							</label>
							<label className="flex flex-col gap-1 text-omp-xxs">
								<span className="text-[var(--omp-muted)]">{t("bots.pairingCode")}</span>
								<Input
									value={pairingCode}
									onChange={event => setPairingCode(event.target.value)}
									placeholder="ABCD-1234"
								/>
							</label>
							{pairingError && <div className="text-omp-xxs text-(--omp-error)">{pairingError}</div>}
							<div className="flex items-center justify-between gap-2 pt-1">
								{connection && (
									<Button type="button" size="sm" variant="ghost" onClick={disconnect}>
										{t("bots.disconnect")}
									</Button>
								)}
								<Button
									type="submit"
									size="sm"
									variant="primary"
									disabled={pairingBusy || !remoteUrl.trim() || !pairingCode.trim()}
								>
									<PlugZap size={12} className="mr-1" />
									{connectionState === "connected" ? t("bots.reconnect") : t("bots.connect")}
								</Button>
							</div>
						</form>
					</div>
				)}
			</section>

			{/* Global Safety & Chat Display */}
			<section className="omp-bot-card p-3" data-bot-global-preferences="">
				<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
					<SlidersHorizontal size={13} className="shrink-0 text-(--omp-accent)" />
					<h3>{t("bots.settings.globalSectionTitle")}</h3>
				</div>
				<div className="mt-2.5 flex flex-col gap-3">
					<label className="flex flex-col gap-1 text-omp-xxs">
						<span className="font-medium text-(--omp-text)">{t("bots.settings.globalApprovalPolicy")}</span>
						<select
							data-bot-global-approval=""
							disabled={hostMode !== "local" && connectionState !== "connected"}
							value={workspaceSettings.defaultApprovalMode}
							onChange={event => {
								const next = event.target.value as BotGlobalApprovalPolicy;
								setSettingsError(null);
								void updateWorkspaceSettings({ defaultApprovalMode: next }).catch(err =>
									setSettingsError(botErrorMessage(err)),
								);
							}}
							className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
						>
							<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
							<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
							<option value="ask">{t("bots.approvalMode.ask")}</option>
						</select>
						<span className="text-omp-xxs leading-snug text-(--omp-muted)">
							{t("bots.settings.globalApprovalHint")}
						</span>
					</label>

					<div className="flex items-start justify-between gap-2">
						<div className="min-w-0">
							<div className="text-omp-xxs font-medium text-(--omp-text)">
								{t("bots.settings.showToolSteps")}
							</div>
							<div className="text-omp-xxs leading-snug text-(--omp-muted)">
								{t("bots.settings.showToolStepsHint")}
							</div>
						</div>
						<button
							type="button"
							role="switch"
							data-bot-toggle-tool-steps=""
							aria-checked={displayPrefs.showToolSteps}
							aria-label={t("bots.settings.showToolSteps")}
							onClick={() => setDisplayPrefs({ showToolSteps: !displayPrefs.showToolSteps })}
							className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
						>
							<SwitchTrack on={displayPrefs.showToolSteps} />
						</button>
					</div>

					<label className="flex flex-col gap-1 text-omp-xxs">
						<span className="font-medium text-(--omp-text)">{t("bots.settings.delegationDisplay")}</span>
						<select
							data-bot-delegation-display=""
							value={displayPrefs.delegationDisplay}
							onChange={event =>
								setDisplayPrefs({ delegationDisplay: event.target.value as BotDelegationDisplayMode })
							}
							className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
						>
							<option value="compact">{t("bots.settings.delegationDisplay.compact")}</option>
							<option value="hidden">{t("bots.settings.delegationDisplay.hidden")}</option>
							<option value="detailed">{t("bots.settings.delegationDisplay.detailed")}</option>
						</select>
						<span className="text-omp-xxs leading-snug text-(--omp-muted)">
							{t("bots.settings.delegationDisplayHint")}
						</span>
					</label>
				</div>
			</section>

			{/* Active Bot Settings */}
			{activeBot && (
				<section className="omp-bot-card p-3">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.botProfileSettings")}</h3>
						{isDirty && (
							<span className="rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
								{t("bots.unsavedChanges")}
							</span>
						)}
					</div>
					<div className="mt-2.5 flex flex-col gap-2.5">
						<div className="flex items-center gap-2.5">
							<BotAvatar
								botId={activeBot.id}
								color={botColor}
								interactive
								shape={botShape}
								size={44}
								state="done"
								still
							/>
							<div className="min-w-0 flex-1">
								<div className="truncate text-omp-xs font-semibold text-(--omp-text)">
									{botName || activeBot.name}
								</div>
								{activeBot.workDir && (
									<div className="truncate font-mono text-omp-xxs text-(--omp-dim)">
										{activeBot.workDir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")}
									</div>
								)}
							</div>
						</div>

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-[var(--omp-muted)]">{t("bots.name")}</span>
							<Input value={botName} onChange={event => setBotName(event.target.value)} />
						</label>

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-[var(--omp-muted)]">{t("bots.role")}</span>
							<Input value={botRole} onChange={event => setBotRole(event.target.value)} />
						</label>

						<div>
							<div className="mb-1 text-omp-xxs text-[var(--omp-muted)]">{t("bots.avatarShape")}</div>
							<div className="flex flex-wrap gap-1">
								{AVATAR_PRESETS.map(preset => (
									<button
										key={preset.id}
										type="button"
										onClick={() => setBotShape(preset.id)}
										className={cx(
											"rounded-md border px-1.5 py-0.5 text-omp-xxs",
											preset.id === botShape
												? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
												: "border-[var(--omp-border)] text-[var(--omp-muted)]",
										)}
									>
										{preset.id}
									</button>
								))}
							</div>
						</div>

						<div>
							<div className="mb-1 text-omp-xxs text-[var(--omp-muted)]">{t("bots.avatarColor")}</div>
							<div className="flex flex-wrap gap-1.5">
								{AVATAR_COLORS.map(hex => (
									<button
										key={hex}
										type="button"
										aria-label={hex}
										onClick={() => setBotColor(hex)}
										className={cx(
											"size-5 rounded-full border-2",
											hex === botColor ? "border-[var(--omp-text)]" : "border-transparent",
										)}
										style={{ backgroundColor: hex }}
									/>
								))}
							</div>
						</div>

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-[var(--omp-muted)]">{t("bots.model")}</span>
							<select
								value={botModel}
								onChange={event => setBotModel(event.target.value)}
								className="h-8 rounded-lg border border-[var(--omp-border)] bg-[var(--omp-input-bg)] px-2 text-omp-xs text-[var(--omp-text)]"
							>
								<option value="">{t("bots.modelDefault")}</option>
								{modelOptions.map(opt => (
									<option key={opt.id} value={opt.id}>
										{opt.label}
									</option>
								))}
								<option value="__custom__">{t("bots.modelCustom")}</option>
							</select>
						</label>

						{botModel === "__custom__" && (
							<Input
								value={botCustomModel}
								onChange={event => setBotCustomModel(event.target.value)}
								placeholder="provider/model-id"
							/>
						)}

						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-[var(--omp-muted)]">{t("bots.approvalMode")}</span>
							<select
								value={botApprovalMode}
								onChange={event => setBotApprovalMode(event.target.value as BotApprovalMode)}
								className="h-8 rounded-lg border border-[var(--omp-border)] bg-[var(--omp-input-bg)] px-2 text-omp-xs text-[var(--omp-text)]"
							>
								<option value="inherit">{t("bots.approvalMode.inherit")}</option>
								<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
								<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
								<option value="ask">{t("bots.approvalMode.ask")}</option>
							</select>
						</label>

						{/* Capabilities & Safety */}
						<div className="omp-bot-surface-subtle flex flex-col gap-2.5 p-2.5">
							<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
								<Shield size={13} className="shrink-0 text-(--omp-accent)" />
								<span>{t("bots.settings.capabilitiesTitle")}</span>
							</div>

							<label className="flex flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.settings.actMode")}</span>
								<select
									value={botActMode}
									onChange={event => setBotActMode(event.target.value as BotActMode)}
									className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
								>
									<option value="auto">{t("bots.settings.actMode.auto")}</option>
									<option value="on">{t("bots.settings.actMode.on")}</option>
									<option value="off">{t("bots.settings.actMode.off")}</option>
								</select>
							</label>

							<div className="flex flex-col gap-2">
								<div className="flex items-center justify-between gap-2">
									<span className="text-omp-xxs font-medium text-(--omp-text)">
										{t("bots.settings.computerEnabled")}
									</span>
									<button
										type="button"
										role="switch"
										aria-checked={botComputerEnabled}
										aria-label={t("bots.settings.computerEnabled")}
										onClick={() => setBotComputerEnabled(prev => !prev)}
										className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
									>
										<SwitchTrack on={botComputerEnabled} />
									</button>
								</div>

								<label className={cx("flex flex-col gap-1 text-omp-xxs", !botComputerEnabled && "opacity-60")}>
									<span className="text-(--omp-muted)">{t("bots.settings.computerTakeover")}</span>
									<select
										value={botComputerTakeover}
										disabled={!botComputerEnabled}
										onChange={event => setBotComputerTakeover(event.target.value as BotComputerTakeover)}
										className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) disabled:cursor-not-allowed"
									>
										<option value="fallback">{t("bots.settings.computerTakeover.fallback")}</option>
										<option value="foreground">{t("bots.settings.computerTakeover.foreground")}</option>
										<option value="always">{t("bots.settings.computerTakeover.always")}</option>
										<option value="refuse">{t("bots.settings.computerTakeover.refuse")}</option>
									</select>
								</label>
							</div>

							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0">
									<div className="text-omp-xxs font-medium text-(--omp-text)">
										{t("bots.settings.crossInstance")}
									</div>
									<div className="text-omp-xxs leading-snug text-(--omp-muted)">
										{t("bots.settings.crossInstanceHint")}
									</div>
								</div>
								<button
									type="button"
									role="switch"
									aria-checked={botCrossInstance}
									aria-label={t("bots.settings.crossInstance")}
									onClick={() => setBotCrossInstance(prev => !prev)}
									className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
								>
									<SwitchTrack on={botCrossInstance} />
								</button>
							</div>

							<label className="flex flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.settings.approvalTimeout")}</span>
								<select
									value={String(botApprovalTimeoutSec)}
									onChange={event => setBotApprovalTimeoutSec(Number(event.target.value))}
									className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
								>
									<option value="120">2m</option>
									<option value="600">10m</option>
									<option value="1800">30m</option>
									<option value="0">{t("bots.settings.approvalTimeoutNever")}</option>
									{![120, 600, 1800, 0].includes(botApprovalTimeoutSec) && (
										<option value={String(botApprovalTimeoutSec)}>{botApprovalTimeoutSec}s</option>
									)}
								</select>
							</label>

							{hostMode !== "local" && (
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
									<label className="flex flex-col gap-1 text-omp-xxs">
										<span className="text-(--omp-muted)">{t("bots.container.profile")}</span>
										<select
											value={botContainerProfile}
											onChange={event => {
												const next = event.target.value as BotContainerProfile;
												setBotContainerProfile(next);
												if (next === "headless") setBotComputerEnabled(false);
											}}
											className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
										>
											<option value="desktop">{t("bots.container.profile.desktop")}</option>
											<option value="headless">{t("bots.container.profile.headless")}</option>
										</select>
									</label>
									<label className="flex flex-col gap-1 text-omp-xxs">
										<span className="text-(--omp-muted)">{t("bots.container.resources")}</span>
										<select
											value={botContainerQuota}
											onChange={event => setBotContainerQuota(event.target.value)}
											className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
										>
											<option value="1-1024">1 CPU · 1 GB RAM</option>
											<option value="2-4096">2 CPU · 4 GB RAM</option>
											<option value="4-8192">4 CPU · 8 GB RAM</option>
											{!["1-1024", "2-4096", "4-8192"].includes(botContainerQuota) && (
												<option value={botContainerQuota}>
													{botContainerQuota.replace("-", " CPU · ")} MB
												</option>
											)}
										</select>
									</label>
								</div>
							)}
						</div>

						<div className="flex flex-col gap-1.5 text-omp-xxs">
							<div className="flex items-center justify-between gap-2">
								<span className="font-medium text-(--omp-text)">{t("bots.instructions")}</span>
								<button
									type="button"
									onClick={() => {
										setPromptEditorTab("edit");
										setPromptEditorOpen(true);
									}}
									className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim)"
								>
									<Maximize2 size={11} />
									<span>{t("bots.prompt.expand")}</span>
								</button>
							</div>
							<div className="flex flex-wrap gap-1" data-bot-role-presets="">
								{BOT_ROLE_PRESETS.map(preset => (
									<button
										key={preset.id}
										type="button"
										title={isZh ? preset.tagline.zh : preset.tagline.en}
										onClick={() => {
											setBotInstructions(isZh ? preset.instructions.zh : preset.instructions.en);
											if (!botRole.trim()) {
												setBotRole(isZh ? preset.defaultRole.zh : preset.defaultRole.en);
											}
										}}
										className="inline-flex items-center gap-1 rounded-full border border-(--omp-border-muted) px-2 py-0.5 text-omp-xxs text-(--omp-muted) transition-colors hover:border-(--omp-accent) hover:text-(--omp-accent)"
									>
										<Sparkles size={10} />
										<span>{isZh ? preset.label.zh : preset.label.en}</span>
									</button>
								))}
							</div>
							<TextArea
								rows={6}
								value={botInstructions}
								placeholder={t("bots.instructionsPlaceholder")}
								onChange={event => setBotInstructions(event.target.value)}
								className="font-mono text-omp-xs leading-relaxed"
							/>
						</div>

						<div className="flex items-center justify-between gap-2 pt-1">
							<span title={activeBot.isMain ? t("bots.chiefCannotDelete") : undefined} className="inline-flex">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={Boolean(activeBot.isMain)}
									onClick={() => setDeleteBotOpen(true)}
									className="text-(--omp-error)"
								>
									<Trash2 size={12} className="mr-1" />
									{t("bots.delete")}
								</Button>
							</span>
							<Button
								type="button"
								size="sm"
								variant="primary"
								disabled={botSaving || !botName.trim()}
								onClick={() => void handleSaveBot()}
							>
								{botSaved && <Check size={12} className="mr-1" />}
								{t("common.save")}
							</Button>
						</div>
					</div>
				</section>
			)}

			{/* Active Group Settings */}
			{activeGroup && (
				<section className="omp-bot-card p-3">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.groupSettings")}</h3>
						{groupIsDirty && (
							<span className="rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
								{t("bots.unsavedChanges")}
							</span>
						)}
					</div>
					<div className="mt-2.5 flex flex-col gap-2.5">
						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.groupName")}</span>
							<Input value={groupName} onChange={event => setGroupName(event.target.value)} />
						</label>
						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.groupDescription")}</span>
							<TextArea rows={2} value={groupNotice} onChange={event => setGroupNotice(event.target.value)} />
						</label>
						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.dispatchMode")}</span>
							<select
								value={groupMode}
								onChange={event => setGroupMode(event.target.value as "admin" | "everyone")}
								className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
							>
								<option value="admin">{t("bots.dispatchMode.admin")}</option>
								<option value="everyone">{t("bots.dispatchMode.everyone")}</option>
							</select>
						</label>
						{groupMode === "admin" && groupMembers.length > 0 && (
							<label className="flex flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.groupCoordinator")}</span>
								<select
									value={groupAdminBotId}
									onChange={event => setGroupAdminBotId(event.target.value)}
									className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
								>
									{bots
										.filter(b => groupMembers.includes(b.id))
										.map(bot => (
											<option key={bot.id} value={bot.id}>
												{bot.name}
											</option>
										))}
								</select>
							</label>
						)}
						<div className="flex flex-col gap-1">
							<span className="text-omp-xxs text-(--omp-muted)">{t("bots.groupMembers")}</span>
							<div className="flex flex-wrap gap-1">
								{bots.map(bot => {
									const included = groupMembers.includes(bot.id);
									return (
										<button
											key={bot.id}
											type="button"
											onClick={() =>
												setGroupMembers(prev =>
													prev.includes(bot.id) ? prev.filter(id => id !== bot.id) : [...prev, bot.id],
												)
											}
											className={cx(
												"rounded-full border px-2 py-0.5 text-omp-xxs",
												included
													? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
													: "border-(--omp-border) text-(--omp-muted)",
											)}
										>
											{bot.name}
										</button>
									);
								})}
							</div>
							{groupMembers.length === 0 && (
								<div className="text-omp-xxs text-(--omp-warning)">{t("bots.groupMinMembers")}</div>
							)}
						</div>
						<div className="flex items-center justify-between gap-2 pt-1">
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => setDeleteGroupOpen(true)}
								className="text-(--omp-error)"
							>
								<Trash2 size={12} className="mr-1" />
								{t("bots.deleteGroup")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="primary"
								disabled={groupSaving || !groupName.trim() || groupMembers.length === 0}
								onClick={() => void handleSaveGroup()}
							>
								{groupSaved && <Check size={12} className="mr-1" />}
								{t("common.save")}
							</Button>
						</div>
					</div>
				</section>
			)}

			{activeBot && (
				<ConfirmDialog
					open={deleteBotOpen}
					busy={deletingBot}
					onCancel={() => {
						if (!deletingBot) setDeleteBotOpen(false);
					}}
					onConfirm={() => {
						setDeletingBot(true);
						setSettingsError(null);
						void deleteBot(activeBot.id)
							.then(() => setDeleteBotOpen(false))
							.catch(err => {
								setDeleteBotOpen(false);
								setSettingsError(botErrorMessage(err));
							})
							.finally(() => setDeletingBot(false));
					}}
					title={t("bots.deleteNamed", { name: activeBot.name })}
					message={t("bots.deleteConfirm", { name: activeBot.name })}
					confirmLabel={t("bots.delete")}
					cancelLabel={t("common.cancel")}
				/>
			)}

			{activeGroup && (
				<ConfirmDialog
					open={deleteGroupOpen}
					busy={deletingGroup}
					onCancel={() => {
						if (!deletingGroup) setDeleteGroupOpen(false);
					}}
					onConfirm={() => {
						setDeletingGroup(true);
						setSettingsError(null);
						void deleteGroup(activeGroup.id)
							.then(() => setDeleteGroupOpen(false))
							.catch(err => {
								setDeleteGroupOpen(false);
								setSettingsError(botErrorMessage(err));
							})
							.finally(() => setDeletingGroup(false));
					}}
					title={t("bots.deleteGroup")}
					message={t("bots.deleteGroupConfirm", { name: activeGroup.name })}
					confirmLabel={t("common.delete")}
					cancelLabel={t("common.cancel")}
				/>
			)}

			{removeHostTarget && (
				<ConfirmDialog
					open
					busy={removingHost}
					onCancel={() => {
						if (!removingHost) setRemoveHostTarget(null);
					}}
					onConfirm={() => {
						const targetId = removeHostTarget.id;
						setRemovingHost(true);
						setSettingsError(null);
						void removeSavedRemoteHost(targetId)
							.then(() => setRemoveHostTarget(null))
							.catch(err => {
								setRemoveHostTarget(null);
								setSettingsError(botErrorMessage(err));
							})
							.finally(() => setRemovingHost(false));
					}}
					title={t("common.delete")}
					message={t("bots.removeSavedHostConfirm", { name: removeHostTarget.name })}
					confirmLabel={t("common.delete")}
					cancelLabel={t("common.cancel")}
				/>
			)}

			{activeBot && (
				<Modal
					open={promptEditorOpen}
					onClose={() => setPromptEditorOpen(false)}
					title={t("bots.prompt.modalTitle", { name: botName.trim() || activeBot.name })}
					size="lg"
				>
					<div className="flex flex-col gap-3">
						{settingsError && <BotActionError message={settingsError} onDismiss={() => setSettingsError(null)} />}
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="omp-segmented omp-bot-surface-subtle inline-flex items-center gap-0.5 p-0.5 text-omp-xs">
								<button
									type="button"
									aria-pressed={promptEditorTab === "edit"}
									onClick={() => setPromptEditorTab("edit")}
									className={cx(
										"rounded-[8px] px-3 py-1 font-medium transition-colors",
										promptEditorTab === "edit" ? "text-(--omp-text)" : "text-(--omp-muted)",
									)}
								>
									{t("bots.prompt.roleTab")}
								</button>
								<button
									type="button"
									aria-pressed={promptEditorTab === "preview"}
									onClick={() => setPromptEditorTab("preview")}
									className={cx(
										"inline-flex items-center gap-1 rounded-[8px] px-3 py-1 font-medium transition-colors",
										promptEditorTab === "preview" ? "text-(--omp-text)" : "text-(--omp-muted)",
									)}
								>
									<Eye size={12} />
									<span>{t("bots.prompt.previewTab")}</span>
								</button>
							</div>
							<span className="text-omp-xxs tabular-nums text-(--omp-dim)">
								{t("bots.prompt.charCount", { count: botInstructions.length })}
							</span>
						</div>

						{promptEditorTab === "edit" ? (
							<>
								<div className="flex flex-wrap items-center gap-1.5">
									<span className="text-omp-xxs text-(--omp-muted)">{t("bots.presets.label")}:</span>
									{BOT_ROLE_PRESETS.map(preset => (
										<button
											key={preset.id}
											type="button"
											title={isZh ? preset.tagline.zh : preset.tagline.en}
											onClick={() => {
												setBotInstructions(isZh ? preset.instructions.zh : preset.instructions.en);
												if (!botRole.trim()) {
													setBotRole(isZh ? preset.defaultRole.zh : preset.defaultRole.en);
												}
											}}
											className="inline-flex items-center gap-1 rounded-full border border-(--omp-border) px-2.5 py-1 text-omp-xxs font-medium text-(--omp-text-secondary) transition-colors hover:border-(--omp-accent) hover:text-(--omp-accent)"
										>
											<Sparkles size={11} className="text-(--omp-accent)" />
											<span>{isZh ? preset.label.zh : preset.label.en}</span>
										</button>
									))}
								</div>
								<TextArea
									rows={15}
									value={botInstructions}
									placeholder={t("bots.instructionsPlaceholder")}
									onChange={event => setBotInstructions(event.target.value)}
									className="font-mono text-omp-xs leading-relaxed"
								/>
							</>
						) : (
							<pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) p-4 font-mono text-omp-xs leading-relaxed text-(--omp-text-secondary)">
								{buildLayeredPromptPreview(
									{
										name: botName.trim() || activeBot.name,
										role: botRole.trim() || activeBot.role,
										isMain: activeBot.isMain,
										instructions: botInstructions,
									},
									lang,
								)}
							</pre>
						)}

						<div className="flex items-center justify-end gap-2 pt-1">
							<Button type="button" size="sm" variant="secondary" onClick={() => setPromptEditorOpen(false)}>
								{t("common.close")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="primary"
								disabled={botSaving || !botName.trim()}
								onClick={() => {
									void handleSaveBot().then(ok => {
										if (ok) setPromptEditorOpen(false);
									});
								}}
							>
								<Check size={12} className="mr-1" />
								{t("common.save")}
							</Button>
						</div>
					</div>
				</Modal>
			)}

			<RemoteDeployModal
				open={deployModalOpen}
				onClose={() => setDeployModalOpen(false)}
				onDeployed={deployedUrl => setRemoteUrl(deployedUrl)}
			/>
		</div>
	);
}
