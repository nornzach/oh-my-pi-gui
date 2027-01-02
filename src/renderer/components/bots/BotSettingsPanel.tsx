import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronRight,
	Cloud,
	Container,
	Cpu,
	Eye,
	Maximize2,
	Palette,
	Play,
	SlidersHorizontal,
	Sparkles,
	Square,
	Trash2,
	X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { resolveActiveHostDisplayName } from "../../../shared/bot-host-display";
import {
	BOT_ROLE_PRESETS,
	type BotRolePreset,
	buildLayeredPromptPreview,
	isChineseLocale,
} from "../../../shared/bot-presets";
import type {
	BotActMode,
	BotApprovalMode,
	BotComputerTakeover,
	BotContainerProfile,
	BotDelegationDisplayMode,
	BotGlobalApprovalPolicy,
	BotGroup,
	BotProfile,
	BotTrustZone,
} from "../../../shared/bot-protocol";
import { MAX_FALLBACK_MODELS, normalizeFallbackModels } from "../../../shared/bot-retry";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, TextArea } from "../common";
import { Glide } from "../common/Glide";
import { SwitchTrack } from "../common/SwitchTrack";
import { ModelValueSelect } from "../settings/ModelValueSelect";
import { BotAvatar } from "./avatar/BotAvatar";
import { AVATAR_COLORS, AVATAR_PRESETS } from "./avatar/presets";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotSettingsPanelProps {
	activeBot: BotProfile | null;
	activeGroup: BotGroup | null;
	onOpenHostSettings?: () => void;
	onDirtyChange?: (dirty: boolean) => void;
}

function sameStringList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
	return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

function normalizeBotApprovalDraft(mode: BotApprovalMode | undefined): BotApprovalMode {
	if (!mode || mode === "inherit") return "inherit";
	if (mode === "workspace-auto" || mode === "smart-auto") return "smart-auto";
	return mode;
}

function normalizeTrustZoneDraft(bot: Pick<BotProfile, "isMain" | "trustZone">): BotTrustZone {
	if (bot.isMain) return "privileged";
	return bot.trustZone === "quarantined" ? "quarantined" : "privileged";
}

function tWithFallback(t: (key: string) => string, key: string, fallback: string): string {
	const resolved = t(key);
	return resolved === key ? fallback : resolved;
}

function isBuiltInPresetInstructions(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	return BOT_ROLE_PRESETS.some(
		preset => preset.instructions.zh.trim() === trimmed || preset.instructions.en.trim() === trimmed,
	);
}

/**
 * Streamlined Bot & Group profile inspector.
 * Host/Docker/VPS setup lives in `HostSettingsModal`, Memory lives natively in chat (via `/memory` and conversation),
 * and low-frequency engineering knobs sit quietly under the collapsed `Advanced` section
 * with optimal defaults (plus conversational self-configuration via `configure_self`).
 */
export function BotSettingsPanel({ activeBot, activeGroup, onOpenHostSettings, onDirtyChange }: BotSettingsPanelProps) {
	const t = useT();
	const { lang } = useLang();
	const workspaceActive = useBotWorkspaceActive();
	const fieldId = useId();
	const isZh = isChineseLocale(lang);
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionUrl = useBotHostStore(s => s.connection?.baseUrl ?? null);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const localHostProfile = useBotHostStore(s => s.localHostProfile);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const hostBootstrapLoaded = useBotHostStore(s => s.hostBootstrapLoaded);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const supportsPromptSuggestions =
		hostMode === "local" || !hostBootstrapLoaded || hostCapabilities.includes("prompt-suggestions");
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isDockerHost = hostMode === "local-docker" || (hostMode === "remote" && !isNativeRemote);
	const dailyCostByBot = useBotHostStore(s => s.dailyCostByBot);
	const bots = useBotHostStore(s => s.bots);
	const workspaceSettings = useBotHostStore(s => s.workspaceSettings);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const setDisplayPrefs = useBotHostStore(s => s.setDisplayPrefs);
	const updateWorkspaceSettings = useBotHostStore(s => s.updateWorkspaceSettings);
	const updateBot = useBotHostStore(s => s.updateBot);
	const deleteBot = useBotHostStore(s => s.deleteBot);
	const stopBot = useBotHostStore(s => s.stopBot);
	const startBot = useBotHostStore(s => s.startBot);
	const updateGroup = useBotHostStore(s => s.updateGroup);
	const deleteGroup = useBotHostStore(s => s.deleteGroup);
	const remoteModels = useBotHostStore(s => s.remoteModels);
	const remoteModelsLoaded = useBotHostStore(s => s.remoteModelsLoaded);
	const remoteModelsLoading = useBotHostStore(s => s.remoteModelsLoading);
	const remoteModelsError = useBotHostStore(s => s.remoteModelsError);
	const loadRemoteModels = useBotHostStore(s => s.loadRemoteModels);

	// Active bot draft state
	const [botName, setBotName] = useState("");
	const [botRole, setBotRole] = useState("");
	const [botModel, setBotModel] = useState("");
	const [botFallbackModels, setBotFallbackModels] = useState<string[]>([]);
	const [botThinkingLevel, setBotThinkingLevel] = useState("");
	const [botWorkDir, setBotWorkDir] = useState("");
	const [botActMode, setBotActMode] = useState<BotActMode>("auto");
	const [botApprovalTimeoutSec, setBotApprovalTimeoutSec] = useState("600");
	const [botShape, setBotShape] = useState("");
	const [botColor, setBotColor] = useState("");
	const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
	const [botApprovalMode, setBotApprovalMode] = useState<BotApprovalMode>("inherit");
	const [botTrustZone, setBotTrustZone] = useState<BotTrustZone>("privileged");
	const [botComputerEnabled, setBotComputerEnabled] = useState(false);
	const [botComputerTakeover, setBotComputerTakeover] = useState<BotComputerTakeover>("fallback");
	const [botCrossInstance, setBotCrossInstance] = useState(false);
	const [botContainerProfile, setBotContainerProfile] = useState<BotContainerProfile>("desktop");
	const [botContainerQuota, setBotContainerQuota] = useState("2-4096");
	const [botDailyBudgetUsd, setBotDailyBudgetUsd] = useState("");
	const [botMaxRunCostUsd, setBotMaxRunCostUsd] = useState("");
	const [botInstructions, setBotInstructions] = useState("");
	const [promptEditorOpen, setPromptEditorOpen] = useState(false);
	const [promptEditorTab, setPromptEditorTab] = useState<"edit" | "preview">("edit");
	const [savingBotId, setSavingBotId] = useState<string | null>(null);
	const [togglingBotStatus, setTogglingBotStatus] = useState(false);
	const [promotingBot, setPromotingBot] = useState(false);
	const [botSaved, setBotSaved] = useState(false);
	const [deleteBotOpen, setDeleteBotOpen] = useState(false);
	const [deletingBot, setDeletingBot] = useState(false);

	// Active group draft state
	const [groupName, setGroupName] = useState("");
	const [groupNotice, setGroupNotice] = useState("");
	const [groupWorkDir, setGroupWorkDir] = useState("");
	const [groupMode, setGroupMode] = useState<"admin" | "everyone">("admin");
	const [groupMembership, setGroupMembership] = useState<{ memberIds: string[]; adminBotId: string }>({
		memberIds: [],
		adminBotId: "",
	});
	const groupMembers = groupMembership.memberIds;
	const groupAdminBotId = groupMembership.adminBotId;
	const [savingGroupId, setSavingGroupId] = useState<string | null>(null);
	const [groupSaved, setGroupSaved] = useState(false);
	const [deleteGroupOpen, setDeleteGroupOpen] = useState(false);
	const [deletingGroup, setDeletingGroup] = useState(false);
	const [workspacePolicySaving, setWorkspacePolicySaving] = useState(false);
	const [pendingPreset, setPendingPreset] = useState<BotRolePreset | null>(null);
	const [settingsError, setSettingsError] = useState<string | null>(null);
	const onDirtyChangeRef = useRef(onDirtyChange);
	onDirtyChangeRef.current = onDirtyChange;
	const mountedRef = useRef(true);
	const botSavingRef = useRef(false);
	const groupSavingRef = useRef(false);
	const deletingBotRef = useRef(false);
	const deletingGroupRef = useRef(false);
	const togglingBotStatusRef = useRef(false);
	const promotingBotRef = useRef(false);

	useEffect(() => {
		if (hostMode !== "local" && connectionState === "connected") {
			void loadRemoteModels(activeBot?.id);
		}
	}, [hostMode, connectionState, activeBot?.id, loadRemoteModels]);

	const modelsLoading = hostMode !== "local" && connectionState === "connected" && !remoteModelsLoaded;
	const remoteCandidates = useMemo(
		() => remoteModels.map(item => ({ provider: item.provider, id: item.id, name: item.name })),
		[remoteModels],
	);

	const activeBotId = activeBot?.id;
	const activeGroupId = activeGroup?.id;
	const activeBotIdRef = useRef<string | undefined>(activeBotId);
	activeBotIdRef.current = activeBotId;
	const activeGroupIdRef = useRef<string | undefined>(activeGroupId);
	activeGroupIdRef.current = activeGroupId;
	const syncedBotRef = useRef<BotProfile | null>(null);
	const syncedGroupRef = useRef<BotGroup | null>(null);
	const [syncedBotRev, setSyncedBotRev] = useState(0);
	const [syncedGroupRev, setSyncedGroupRev] = useState(0);
	const workerRolePresets = useMemo(() => BOT_ROLE_PRESETS.filter(preset => preset.id !== "chief"), []);
	const botSavedTimerRef = useRef<number | null>(null);
	const groupSavedTimerRef = useRef<number | null>(null);

	const botSaving = savingBotId !== null && savingBotId === activeBotId;
	const groupSaving = savingGroupId !== null && savingGroupId === activeGroupId;

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (botSavedTimerRef.current !== null) window.clearTimeout(botSavedTimerRef.current);
			if (groupSavedTimerRef.current !== null) window.clearTimeout(groupSavedTimerRef.current);
		};
	}, []);

	const isDirty = useMemo(() => {
		void syncedBotRev;
		const synced = syncedBotRef.current;
		if (!synced || !activeBot || synced.id !== activeBot.id) return false;
		const draftModel = botModel.trim();
		const draftFallbacks = normalizeFallbackModels(botFallbackModels, draftModel);
		const syncedFallbacks = normalizeFallbackModels(synced.fallbackModels, synced.model ?? "");
		const syncedProfile: BotContainerProfile = synced.containerProfile === "headless" ? "headless" : "desktop";
		const syncedQuota = `${synced.containerCpus ?? (syncedProfile === "headless" ? 1 : 2)}-${synced.containerMemoryMb ?? (syncedProfile === "headless" ? 1024 : 4096)}`;
		const syncedDaily = synced.dailyBudgetUsd != null ? String(synced.dailyBudgetUsd) : "";
		const syncedMaxRun = synced.maxRunCostUsd != null ? String(synced.maxRunCostUsd) : "";
		const syncedThinking = synced.thinkingLevel ?? "";
		const syncedWorkDir = synced.workDir ?? "";
		const syncedActMode: BotActMode = synced.actMode ?? "auto";
		const syncedApprovalTimeout = synced.approvalTimeoutSec != null ? String(synced.approvalTimeoutSec) : "600";
		return (
			botName !== synced.name ||
			botRole !== (synced.role ?? "") ||
			botShape !== (synced.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle") ||
			botColor !== (synced.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3") ||
			draftModel !== (synced.model ?? "") ||
			!sameStringList(draftFallbacks, syncedFallbacks) ||
			botThinkingLevel !== syncedThinking ||
			(!isDockerHost && botWorkDir.trim() !== syncedWorkDir) ||
			botActMode !== syncedActMode ||
			botApprovalTimeoutSec.trim() !== syncedApprovalTimeout ||
			botApprovalMode !== normalizeBotApprovalDraft(synced.approvalMode) ||
			(!synced.isMain && botTrustZone !== normalizeTrustZoneDraft(synced)) ||
			botComputerEnabled !== Boolean(synced.computerEnabled) ||
			botComputerTakeover !== (synced.computerTakeover ?? "fallback") ||
			botCrossInstance !== Boolean(synced.crossInstance) ||
			(isDockerHost && (botContainerProfile !== syncedProfile || botContainerQuota !== syncedQuota)) ||
			botDailyBudgetUsd.trim() !== syncedDaily ||
			botMaxRunCostUsd.trim() !== syncedMaxRun ||
			(!synced.isMain && botInstructions !== (synced.instructions ?? ""))
		);
	}, [
		activeBot,
		botName,
		botRole,
		botShape,
		botColor,
		botModel,
		botFallbackModels,
		botThinkingLevel,
		botWorkDir,
		botActMode,
		botApprovalTimeoutSec,
		botApprovalMode,
		botTrustZone,
		botComputerEnabled,
		botComputerTakeover,
		botCrossInstance,
		isDockerHost,
		botContainerProfile,
		botContainerQuota,
		botDailyBudgetUsd,
		botMaxRunCostUsd,
		botInstructions,
		syncedBotRev,
	]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: sync drafts when switching bots or when activeBot updates externally (e.g. configure_self)
	useEffect(() => {
		if (!activeBot) {
			syncedBotRef.current = null;
			setSyncedBotRev(r => r + 1);
			setBotSaved(false);
			setDeleteBotOpen(false);
			setPromptEditorOpen(false);
			setPendingPreset(null);
			setAvatarPickerOpen(false);
			return;
		}
		const prevSynced = syncedBotRef.current;
		const switchedBot = prevSynced?.id !== activeBot.id;
		if (!switchedBot && isDirty) {
			if (prevSynced) {
				let patched = prevSynced;
				if (activeBot.name !== prevSynced.name) {
					if (botName === prevSynced.name) {
						setBotName(activeBot.name);
						patched = { ...patched, name: activeBot.name };
					} else if (botName === activeBot.name) {
						patched = { ...patched, name: activeBot.name };
					}
				}
				if ((activeBot.role ?? "") !== (prevSynced.role ?? "")) {
					if (botRole === (prevSynced.role ?? "")) {
						setBotRole(activeBot.role ?? "");
						patched = { ...patched, role: activeBot.role };
					} else if (botRole === (activeBot.role ?? "")) {
						patched = { ...patched, role: activeBot.role };
					}
				}
				const prevShape = prevSynced.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle";
				const nextShape = activeBot.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle";
				if (nextShape !== prevShape) {
					if (botShape === prevShape) {
						setBotShape(nextShape);
						patched = { ...patched, avatarShape: activeBot.avatarShape };
					} else if (botShape === nextShape) {
						patched = { ...patched, avatarShape: activeBot.avatarShape };
					}
				}
				const prevColor = prevSynced.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3";
				const nextColor = activeBot.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3";
				if (nextColor !== prevColor) {
					if (botColor === prevColor) {
						setBotColor(nextColor);
						patched = { ...patched, avatarColor: activeBot.avatarColor };
					} else if (botColor === nextColor) {
						patched = { ...patched, avatarColor: activeBot.avatarColor };
					}
				}
				const draftModel = botModel.trim();
				if (activeBot.model !== prevSynced.model) {
					const nextModel = activeBot.model ?? "";
					if (draftModel === (prevSynced.model ?? "")) {
						setBotModel(nextModel);
						setBotFallbackModels(prev => {
							const pruned = normalizeFallbackModels(prev, nextModel);
							return sameStringList(prev, pruned) ? prev : pruned;
						});
						patched = { ...patched, model: activeBot.model };
					} else if (draftModel === nextModel) {
						patched = { ...patched, model: activeBot.model };
					}
				}
				const prevFallbacks = normalizeFallbackModels(prevSynced.fallbackModels, prevSynced.model ?? "");
				const nextFallbacks = normalizeFallbackModels(activeBot.fallbackModels, activeBot.model ?? "");
				if (!sameStringList(nextFallbacks, prevFallbacks)) {
					const draftFallbacks = normalizeFallbackModels(botFallbackModels, draftModel);
					if (sameStringList(draftFallbacks, prevFallbacks)) {
						setBotFallbackModels(nextFallbacks);
						patched = { ...patched, fallbackModels: activeBot.fallbackModels };
					} else if (sameStringList(draftFallbacks, nextFallbacks)) {
						patched = { ...patched, fallbackModels: activeBot.fallbackModels };
					}
				}
				const nextApproval = normalizeBotApprovalDraft(activeBot.approvalMode);
				const prevApproval = normalizeBotApprovalDraft(prevSynced.approvalMode);
				if (nextApproval !== prevApproval) {
					if (botApprovalMode === prevApproval) {
						setBotApprovalMode(nextApproval);
						patched = { ...patched, approvalMode: activeBot.approvalMode };
					} else if (botApprovalMode === nextApproval) {
						patched = { ...patched, approvalMode: activeBot.approvalMode };
					}
				}
				const nextTrustZone = normalizeTrustZoneDraft(activeBot);
				const prevTrustZone = normalizeTrustZoneDraft(prevSynced);
				if (nextTrustZone !== prevTrustZone) {
					if (botTrustZone === prevTrustZone) {
						setBotTrustZone(nextTrustZone);
						patched = { ...patched, trustZone: activeBot.trustZone };
					} else if (botTrustZone === nextTrustZone) {
						patched = { ...patched, trustZone: activeBot.trustZone };
					}
				}
				if (Boolean(activeBot.computerEnabled) !== Boolean(prevSynced.computerEnabled)) {
					if (botComputerEnabled === Boolean(prevSynced.computerEnabled)) {
						setBotComputerEnabled(Boolean(activeBot.computerEnabled));
						patched = { ...patched, computerEnabled: activeBot.computerEnabled };
					} else if (botComputerEnabled === Boolean(activeBot.computerEnabled)) {
						patched = { ...patched, computerEnabled: activeBot.computerEnabled };
					}
				}
				if ((activeBot.computerTakeover ?? "fallback") !== (prevSynced.computerTakeover ?? "fallback")) {
					if (botComputerTakeover === (prevSynced.computerTakeover ?? "fallback")) {
						setBotComputerTakeover(activeBot.computerTakeover ?? "fallback");
						patched = { ...patched, computerTakeover: activeBot.computerTakeover };
					} else if (botComputerTakeover === (activeBot.computerTakeover ?? "fallback")) {
						patched = { ...patched, computerTakeover: activeBot.computerTakeover };
					}
				}
				if (Boolean(activeBot.crossInstance) !== Boolean(prevSynced.crossInstance)) {
					if (botCrossInstance === Boolean(prevSynced.crossInstance)) {
						setBotCrossInstance(Boolean(activeBot.crossInstance));
						patched = { ...patched, crossInstance: activeBot.crossInstance };
					} else if (botCrossInstance === Boolean(activeBot.crossInstance)) {
						patched = { ...patched, crossInstance: activeBot.crossInstance };
					}
				}
				const prevProfile: BotContainerProfile =
					prevSynced.containerProfile === "headless" ? "headless" : "desktop";
				const nextProfile: BotContainerProfile = activeBot.containerProfile === "headless" ? "headless" : "desktop";
				if (nextProfile !== prevProfile) {
					if (botContainerProfile === prevProfile) {
						setBotContainerProfile(nextProfile);
						patched = { ...patched, containerProfile: activeBot.containerProfile };
					} else if (botContainerProfile === nextProfile) {
						patched = { ...patched, containerProfile: activeBot.containerProfile };
					}
				}
				const prevQuota = `${prevSynced.containerCpus ?? (prevProfile === "headless" ? 1 : 2)}-${prevSynced.containerMemoryMb ?? (prevProfile === "headless" ? 1024 : 4096)}`;
				const nextQuota = `${activeBot.containerCpus ?? (nextProfile === "headless" ? 1 : 2)}-${activeBot.containerMemoryMb ?? (nextProfile === "headless" ? 1024 : 4096)}`;
				if (nextQuota !== prevQuota) {
					if (botContainerQuota === prevQuota) {
						setBotContainerQuota(nextQuota);
						patched = {
							...patched,
							containerCpus: activeBot.containerCpus,
							containerMemoryMb: activeBot.containerMemoryMb,
						};
					} else if (botContainerQuota === nextQuota) {
						patched = {
							...patched,
							containerCpus: activeBot.containerCpus,
							containerMemoryMb: activeBot.containerMemoryMb,
						};
					}
				}
				const prevDailyStr = prevSynced.dailyBudgetUsd != null ? String(prevSynced.dailyBudgetUsd) : "";
				const nextDailyStr = activeBot.dailyBudgetUsd != null ? String(activeBot.dailyBudgetUsd) : "";
				if (nextDailyStr !== prevDailyStr) {
					if (botDailyBudgetUsd.trim() === prevDailyStr) {
						setBotDailyBudgetUsd(nextDailyStr);
						patched = { ...patched, dailyBudgetUsd: activeBot.dailyBudgetUsd };
					} else if (botDailyBudgetUsd.trim() === nextDailyStr) {
						patched = { ...patched, dailyBudgetUsd: activeBot.dailyBudgetUsd };
					}
				}
				const prevMaxRunStr = prevSynced.maxRunCostUsd != null ? String(prevSynced.maxRunCostUsd) : "";
				const nextMaxRunStr = activeBot.maxRunCostUsd != null ? String(activeBot.maxRunCostUsd) : "";
				if (nextMaxRunStr !== prevMaxRunStr) {
					if (botMaxRunCostUsd.trim() === prevMaxRunStr) {
						setBotMaxRunCostUsd(nextMaxRunStr);
						patched = { ...patched, maxRunCostUsd: activeBot.maxRunCostUsd };
					} else if (botMaxRunCostUsd.trim() === nextMaxRunStr) {
						patched = { ...patched, maxRunCostUsd: activeBot.maxRunCostUsd };
					}
				}
				if ((activeBot.thinkingLevel ?? "") !== (prevSynced.thinkingLevel ?? "")) {
					if (botThinkingLevel === (prevSynced.thinkingLevel ?? "")) {
						setBotThinkingLevel(activeBot.thinkingLevel ?? "");
						patched = { ...patched, thinkingLevel: activeBot.thinkingLevel };
					} else if (botThinkingLevel === (activeBot.thinkingLevel ?? "")) {
						patched = { ...patched, thinkingLevel: activeBot.thinkingLevel };
					}
				}
				if ((activeBot.workDir ?? "") !== (prevSynced.workDir ?? "")) {
					if (botWorkDir.trim() === (prevSynced.workDir ?? "")) {
						setBotWorkDir(activeBot.workDir ?? "");
						patched = { ...patched, workDir: activeBot.workDir };
					} else if (botWorkDir.trim() === (activeBot.workDir ?? "")) {
						patched = { ...patched, workDir: activeBot.workDir };
					}
				}
				if ((activeBot.actMode ?? "auto") !== (prevSynced.actMode ?? "auto")) {
					if (botActMode === (prevSynced.actMode ?? "auto")) {
						setBotActMode(activeBot.actMode ?? "auto");
						patched = { ...patched, actMode: activeBot.actMode };
					} else if (botActMode === (activeBot.actMode ?? "auto")) {
						patched = { ...patched, actMode: activeBot.actMode };
					}
				}
				const prevTimeoutStr =
					prevSynced.approvalTimeoutSec != null ? String(prevSynced.approvalTimeoutSec) : "600";
				const nextTimeoutStr = activeBot.approvalTimeoutSec != null ? String(activeBot.approvalTimeoutSec) : "600";
				if (nextTimeoutStr !== prevTimeoutStr) {
					if (botApprovalTimeoutSec.trim() === prevTimeoutStr) {
						setBotApprovalTimeoutSec(nextTimeoutStr);
						patched = { ...patched, approvalTimeoutSec: activeBot.approvalTimeoutSec };
					} else if (botApprovalTimeoutSec.trim() === nextTimeoutStr) {
						patched = { ...patched, approvalTimeoutSec: activeBot.approvalTimeoutSec };
					}
				}
				if ((activeBot.instructions ?? "") !== (prevSynced.instructions ?? "")) {
					if (botInstructions === (prevSynced.instructions ?? "")) {
						setBotInstructions(activeBot.instructions ?? "");
						patched = { ...patched, instructions: activeBot.instructions };
					} else if (botInstructions === (activeBot.instructions ?? "")) {
						patched = { ...patched, instructions: activeBot.instructions };
					}
				}
				if (patched !== prevSynced) {
					syncedBotRef.current = patched;
					setSyncedBotRev(r => r + 1);
				}
			}
			return;
		}
		syncedBotRef.current = activeBot;
		setSyncedBotRev(r => r + 1);
		setBotName(activeBot.name);
		setBotRole(activeBot.role ?? "");
		setBotShape(activeBot.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle");
		setBotColor(activeBot.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3");
		setBotModel(activeBot.model ?? "");
		const nextFallbacks = normalizeFallbackModels(activeBot.fallbackModels, activeBot.model ?? "");
		setBotFallbackModels(prev => (sameStringList(prev, nextFallbacks) ? prev : nextFallbacks));
		setBotThinkingLevel(activeBot.thinkingLevel ?? "");
		setBotWorkDir(activeBot.workDir ?? "");
		setBotActMode(activeBot.actMode ?? "auto");
		setBotApprovalTimeoutSec(activeBot.approvalTimeoutSec != null ? String(activeBot.approvalTimeoutSec) : "600");
		setBotApprovalMode(normalizeBotApprovalDraft(activeBot.approvalMode));
		setBotTrustZone(normalizeTrustZoneDraft(activeBot));
		setBotComputerEnabled(Boolean(activeBot.computerEnabled));
		setBotComputerTakeover(activeBot.computerTakeover ?? "fallback");
		setBotCrossInstance(Boolean(activeBot.crossInstance));
		const syncedProfile: BotContainerProfile = activeBot.containerProfile === "headless" ? "headless" : "desktop";
		setBotContainerProfile(syncedProfile);
		setBotContainerQuota(
			`${activeBot.containerCpus ?? (syncedProfile === "headless" ? 1 : 2)}-${activeBot.containerMemoryMb ?? (syncedProfile === "headless" ? 1024 : 4096)}`,
		);
		setBotDailyBudgetUsd(activeBot.dailyBudgetUsd != null ? String(activeBot.dailyBudgetUsd) : "");
		setBotMaxRunCostUsd(activeBot.maxRunCostUsd != null ? String(activeBot.maxRunCostUsd) : "");
		setBotInstructions(activeBot.instructions ?? "");
		if (switchedBot) {
			if (botSavedTimerRef.current !== null) {
				window.clearTimeout(botSavedTimerRef.current);
				botSavedTimerRef.current = null;
			}
			setBotSaved(false);
			setDeleteBotOpen(false);
			setPromptEditorOpen(false);
			setPendingPreset(null);
			setAvatarPickerOpen(false);
			setSettingsError(null);
		}
	}, [activeBot, activeBotId]);

	const resolvePreferredGroupAdmin = (memberIds: string[], preferredAdminId: string | null | undefined): string => {
		if (memberIds.length === 0) return "";
		if (preferredAdminId && memberIds.includes(preferredAdminId)) return preferredAdminId;
		const chiefMember = bots.find(b => b.isMain && memberIds.includes(b.id))?.id;
		return chiefMember ?? memberIds[0] ?? "";
	};

	const groupIsDirty = useMemo(() => {
		void syncedGroupRev;
		const synced = syncedGroupRef.current;
		if (!synced || !activeGroup || synced.id !== activeGroup.id) return false;
		const sameMembers =
			groupMembers.length === synced.memberIds.length &&
			groupMembers.every((id, idx) => id === synced.memberIds[idx]);
		const expectedAdmin = groupMode === "admin" ? groupAdminBotId || groupMembers[0] || null : null;
		const currentAdmin =
			synced.mode === "admin" ? (synced.ownerBotId ?? synced.adminBotId ?? synced.memberIds[0] ?? null) : null;
		return (
			groupName !== synced.name ||
			groupNotice !== synced.notice ||
			(!isDockerHost && groupWorkDir.trim() !== (synced.workDir ?? "")) ||
			groupMode !== synced.mode ||
			!sameMembers ||
			expectedAdmin !== currentAdmin
		);
	}, [
		activeGroup,
		groupName,
		groupNotice,
		groupWorkDir,
		groupMode,
		groupMembers,
		groupAdminBotId,
		syncedGroupRev,
		isDockerHost,
	]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: sync group drafts when switching groups
	useEffect(() => {
		if (!activeGroup) {
			syncedGroupRef.current = null;
			setSyncedGroupRev(r => r + 1);
			setGroupSaved(false);
			setDeleteGroupOpen(false);
			return;
		}
		const switchedGroup = syncedGroupRef.current?.id !== activeGroup.id;
		if (!switchedGroup && groupIsDirty) return;
		syncedGroupRef.current = activeGroup;
		setSyncedGroupRev(r => r + 1);
		setGroupName(activeGroup.name);
		setGroupNotice(activeGroup.notice);
		setGroupWorkDir(activeGroup.workDir ?? "");
		setGroupMode(activeGroup.mode);
		setGroupMembership({
			memberIds: activeGroup.memberIds,
			adminBotId: resolvePreferredGroupAdmin(
				activeGroup.memberIds,
				activeGroup.ownerBotId ?? activeGroup.adminBotId,
			),
		});
		if (switchedGroup) {
			if (groupSavedTimerRef.current !== null) {
				window.clearTimeout(groupSavedTimerRef.current);
				groupSavedTimerRef.current = null;
			}
			setGroupSaved(false);
			setDeleteGroupOpen(false);
			setSettingsError(null);
		}
	}, [activeGroup, activeGroupId]);

	useEffect(() => {
		const validIds = new Set(bots.map(b => b.id));
		if (syncedGroupRef.current) {
			const prunedSynced = syncedGroupRef.current.memberIds.filter(id => validIds.has(id));
			if (prunedSynced.length !== syncedGroupRef.current.memberIds.length) {
				syncedGroupRef.current = { ...syncedGroupRef.current, memberIds: prunedSynced };
				setSyncedGroupRev(r => r + 1);
			}
		}
		setGroupMembership(prev => {
			const nextMembers = prev.memberIds.filter(id => validIds.has(id));
			const nextAdmin =
				nextMembers.length === 0
					? ""
					: nextMembers.includes(prev.adminBotId)
						? prev.adminBotId
						: (bots.find(b => b.isMain && nextMembers.includes(b.id))?.id ?? nextMembers[0] ?? "");
			if (nextMembers.length === prev.memberIds.length && nextAdmin === prev.adminBotId) {
				return prev;
			}
			return { memberIds: nextMembers, adminBotId: nextAdmin };
		});
	}, [bots]);

	useEffect(() => {
		onDirtyChangeRef.current?.(isDirty || groupIsDirty);
	}, [isDirty, groupIsDirty]);

	useEffect(() => {
		return () => {
			onDirtyChangeRef.current?.(false);
		};
	}, []);

	const presetLabel = (preset: BotRolePreset) => t(`bots.preset.${preset.id}.label` as Parameters<typeof t>[0]);
	const presetTagline = (preset: BotRolePreset) => t(`bots.preset.${preset.id}.tagline` as Parameters<typeof t>[0]);
	const presetDefaultRole = (preset: BotRolePreset) =>
		t(`bots.preset.${preset.id}.defaultRole` as Parameters<typeof t>[0]);

	const applyPresetNow = (preset: BotRolePreset) => {
		setBotInstructions(isZh ? preset.instructions.zh : preset.instructions.en);
		if (!botRole.trim()) {
			setBotRole(presetDefaultRole(preset));
		}
	};

	const requestApplyPreset = (preset: BotRolePreset) => {
		if (!isBuiltInPresetInstructions(botInstructions)) {
			setPendingPreset(preset);
			return;
		}
		applyPresetNow(preset);
	};

	const addFallbackModel = (nextModel: string) => {
		const trimmed = nextModel.trim();
		if (!trimmed) return;
		setBotFallbackModels(prev => normalizeFallbackModels([...prev, trimmed], botModel));
	};

	const excludedFallbackModels = useMemo(
		() => new Set([botModel.trim(), ...botFallbackModels].filter(Boolean)),
		[botModel, botFallbackModels],
	);

	const removeFallbackModel = (targetModel: string) => {
		setBotFallbackModels(prev => prev.filter(item => item !== targetModel));
	};

	const moveFallbackModel = (index: number, delta: -1 | 1) => {
		setBotFallbackModels(prev => {
			const targetIndex = index + delta;
			if (index < 0 || index >= prev.length || targetIndex < 0 || targetIndex >= prev.length) return prev;
			const next = [...prev];
			const [item] = next.splice(index, 1);
			if (item === undefined) return prev;
			next.splice(targetIndex, 0, item);
			return next;
		});
	};

	const handleSaveBot = async (): Promise<boolean> => {
		if (!activeBot || !botName.trim() || isRemoteDisconnected || botSavingRef.current) return false;
		const parseBudgetInput = (
			raw: string,
			label: string,
		): { ok: true; value: number | null } | { ok: false; error: string } => {
			const trimmed = raw.trim();
			if (!trimmed) return { ok: true, value: null };
			if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
				return { ok: false, error: t("bots.settings.budgetInvalid", { label }) };
			}
			const parsed = Number(trimmed);
			const rounded = Math.round(parsed * 100) / 100;
			if (!Number.isFinite(parsed) || rounded < 0.01) {
				return { ok: false, error: t("bots.settings.budgetInvalid", { label }) };
			}
			return { ok: true, value: rounded };
		};
		const dailyCheck = parseBudgetInput(botDailyBudgetUsd, t("bots.settings.dailyBudgetUsd"));
		if (!dailyCheck.ok) {
			setSettingsError(dailyCheck.error);
			return false;
		}
		const maxRunCheck = parseBudgetInput(botMaxRunCostUsd, t("bots.settings.maxRunCostUsd"));
		if (!maxRunCheck.ok) {
			setSettingsError(maxRunCheck.error);
			return false;
		}
		const parsedTimeoutRaw = botApprovalTimeoutSec.trim();
		let resolvedApprovalTimeoutSec = 600;
		if (parsedTimeoutRaw) {
			if (!/^\d+$/.test(parsedTimeoutRaw)) {
				setSettingsError(t("bots.settings.approvalTimeoutRangeError"));
				return false;
			}
			const parsedTimeout = Number.parseInt(parsedTimeoutRaw, 10);
			if (!Number.isFinite(parsedTimeout) || parsedTimeout < 30 || parsedTimeout > 86400) {
				setSettingsError(t("bots.settings.approvalTimeoutRangeError"));
				return false;
			}
			resolvedApprovalTimeoutSec = parsedTimeout;
		}
		const targetBotId = activeBot.id;
		botSavingRef.current = true;
		setSavingBotId(targetBotId);
		setSettingsError(null);
		try {
			const resolvedModel = botModel.trim();
			const resolvedFallbackModels = normalizeFallbackModels(botFallbackModels, resolvedModel);
			const synced = syncedBotRef.current;
			const thinkingLevelChanged = botThinkingLevel !== (synced?.thinkingLevel ?? "");
			const workDirChanged = botWorkDir.trim() !== (synced?.workDir ?? "");
			const actModeChanged = botActMode !== (synced?.actMode ?? "auto");
			const timeoutChanged =
				resolvedApprovalTimeoutSec !== (synced?.approvalTimeoutSec != null ? synced.approvalTimeoutSec : 600);
			const updated = await updateBot(targetBotId, {
				name: botName.trim(),
				role: botRole.trim().slice(0, 48),
				avatarShape: botShape,
				avatarColor: botColor,
				model: resolvedModel,
				fallbackModels: resolvedFallbackModels,
				...(thinkingLevelChanged ? { thinkingLevel: botThinkingLevel || null } : {}),
				...(!isDockerHost && workDirChanged ? { workDir: botWorkDir.trim() || null } : {}),
				...(actModeChanged ? { actMode: botActMode } : {}),
				...(timeoutChanged ? { approvalTimeoutSec: resolvedApprovalTimeoutSec } : {}),
				approvalMode: botApprovalMode,
				trustZone: activeBot.isMain ? "privileged" : botTrustZone,
				computerEnabled: isDockerHost && botContainerProfile === "headless" ? false : botComputerEnabled,
				computerTakeover: botComputerTakeover,
				...(hostMode === "local" ? { crossInstance: botCrossInstance } : {}),
				dailyBudgetUsd: dailyCheck.value,
				maxRunCostUsd: maxRunCheck.value,
				...(isDockerHost
					? {
							containerProfile: botContainerProfile,
							containerCpus: Number(botContainerQuota.split("-")[0]) || undefined,
							containerMemoryMb: Number(botContainerQuota.split("-")[1]) || undefined,
						}
					: {}),
				instructions: activeBot.isMain ? (activeBot.instructions ?? "") : botInstructions,
			});
			if (!mountedRef.current || activeBotIdRef.current !== targetBotId) return false;
			if (updated) {
				syncedBotRef.current = updated;
				setSyncedBotRev(r => r + 1);
				setBotName(updated.name);
				setBotRole(updated.role ?? "");
				setBotShape(updated.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle");
				setBotColor(updated.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3");
				setBotModel(updated.model ?? "");
				setBotFallbackModels(normalizeFallbackModels(updated.fallbackModels, updated.model ?? ""));
				setBotThinkingLevel(updated.thinkingLevel ?? "");
				setBotWorkDir(updated.workDir ?? "");
				setBotActMode(updated.actMode ?? "auto");
				setBotApprovalTimeoutSec(updated.approvalTimeoutSec != null ? String(updated.approvalTimeoutSec) : "600");
				setBotApprovalMode(normalizeBotApprovalDraft(updated.approvalMode));
				setBotTrustZone(normalizeTrustZoneDraft(updated));
				setBotComputerEnabled(Boolean(updated.computerEnabled));
				setBotComputerTakeover(updated.computerTakeover ?? "fallback");
				setBotCrossInstance(Boolean(updated.crossInstance));
				const updatedProfile: BotContainerProfile =
					updated.containerProfile === "headless" ? "headless" : "desktop";
				setBotContainerProfile(updatedProfile);
				setBotContainerQuota(
					`${updated.containerCpus ?? (updatedProfile === "headless" ? 1 : 2)}-${updated.containerMemoryMb ?? (updatedProfile === "headless" ? 1024 : 4096)}`,
				);
				setBotDailyBudgetUsd(updated.dailyBudgetUsd != null ? String(updated.dailyBudgetUsd) : "");
				setBotMaxRunCostUsd(updated.maxRunCostUsd != null ? String(updated.maxRunCostUsd) : "");
				setBotInstructions(updated.instructions ?? "");
			}
			setBotSaved(true);
			if (botSavedTimerRef.current !== null) window.clearTimeout(botSavedTimerRef.current);
			botSavedTimerRef.current = window.setTimeout(() => {
				if (mountedRef.current) setBotSaved(false);
			}, 1500);
			return true;
		} catch (err) {
			if (mountedRef.current && activeBotIdRef.current === targetBotId) {
				setSettingsError(botErrorMessage(err));
			}
			return false;
		} finally {
			botSavingRef.current = false;
			if (mountedRef.current) {
				setSavingBotId(prev => (prev === targetBotId ? null : prev));
			}
		}
	};

	const handleSaveGroup = async () => {
		if (
			!activeGroup ||
			!groupName.trim() ||
			groupMembers.length === 0 ||
			isRemoteDisconnected ||
			groupSavingRef.current
		)
			return;
		const targetGroupId = activeGroup.id;
		groupSavingRef.current = true;
		setSavingGroupId(targetGroupId);
		setSettingsError(null);
		try {
			const nextCoordinatorId = groupMode === "admin" ? groupAdminBotId || groupMembers[0] || null : null;
			const syncedGroup = syncedGroupRef.current;
			const groupWorkDirChanged = groupWorkDir.trim() !== (syncedGroup?.workDir ?? "");
			const updated = await updateGroup(targetGroupId, {
				name: groupName.trim(),
				notice: groupNotice.trim(),
				...(!isDockerHost && groupWorkDirChanged ? { workDir: groupWorkDir.trim() || null } : {}),
				mode: groupMode,
				memberIds: groupMembers,
				adminBotId: nextCoordinatorId,
				ownerBotId: nextCoordinatorId,
			});
			if (!mountedRef.current || activeGroupIdRef.current !== targetGroupId) return;
			if (updated) {
				syncedGroupRef.current = updated;
				setSyncedGroupRev(r => r + 1);
				setGroupName(updated.name);
				setGroupNotice(updated.notice);
				setGroupWorkDir(updated.workDir ?? "");
				setGroupMode(updated.mode);
				setGroupMembership({
					memberIds: updated.memberIds,
					adminBotId: resolvePreferredGroupAdmin(updated.memberIds, updated.ownerBotId ?? updated.adminBotId),
				});
			}
			setGroupSaved(true);
			if (groupSavedTimerRef.current !== null) window.clearTimeout(groupSavedTimerRef.current);
			groupSavedTimerRef.current = window.setTimeout(() => {
				if (mountedRef.current) setGroupSaved(false);
			}, 1500);
		} catch (err) {
			if (mountedRef.current && activeGroupIdRef.current === targetGroupId) {
				setSettingsError(botErrorMessage(err));
			}
		} finally {
			groupSavingRef.current = false;
			if (mountedRef.current) {
				setSavingGroupId(prev => (prev === targetGroupId ? null : prev));
			}
		}
	};

	const handleToggleBotStatus = async () => {
		if (
			!activeBot ||
			togglingBotStatusRef.current ||
			togglingBotStatus ||
			isRemoteDisconnected ||
			activeBot.status === "provisioning"
		) {
			return;
		}
		const targetBotId = activeBot.id;
		const isStopped = activeBot.status === "stopped";
		togglingBotStatusRef.current = true;
		setTogglingBotStatus(true);
		setSettingsError(null);
		try {
			await (isStopped ? startBot(targetBotId) : stopBot(targetBotId));
		} catch (err) {
			if (mountedRef.current && activeBotIdRef.current === targetBotId) {
				setSettingsError(botErrorMessage(err));
			}
		} finally {
			togglingBotStatusRef.current = false;
			if (mountedRef.current) setTogglingBotStatus(false);
		}
	};

	const handleDiscardBot = () => {
		const synced = syncedBotRef.current;
		if (!synced) return;
		setBotName(synced.name);
		setBotRole(synced.role ?? "");
		setBotShape(synced.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle");
		setBotColor(synced.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3");
		setBotModel(synced.model ?? "");
		setBotFallbackModels(normalizeFallbackModels(synced.fallbackModels, synced.model ?? ""));
		setBotThinkingLevel(synced.thinkingLevel ?? "");
		setBotWorkDir(synced.workDir ?? "");
		setBotActMode(synced.actMode ?? "auto");
		setBotApprovalTimeoutSec(synced.approvalTimeoutSec != null ? String(synced.approvalTimeoutSec) : "600");
		setBotApprovalMode(normalizeBotApprovalDraft(synced.approvalMode));
		setBotTrustZone(normalizeTrustZoneDraft(synced));
		setBotComputerEnabled(Boolean(synced.computerEnabled));
		setBotComputerTakeover(synced.computerTakeover ?? "fallback");
		setBotCrossInstance(Boolean(synced.crossInstance));
		const syncedProfile: BotContainerProfile = synced.containerProfile === "headless" ? "headless" : "desktop";
		setBotContainerProfile(syncedProfile);
		setBotContainerQuota(
			`${synced.containerCpus ?? (syncedProfile === "headless" ? 1 : 2)}-${synced.containerMemoryMb ?? (syncedProfile === "headless" ? 1024 : 4096)}`,
		);
		setBotDailyBudgetUsd(synced.dailyBudgetUsd != null ? String(synced.dailyBudgetUsd) : "");
		setBotMaxRunCostUsd(synced.maxRunCostUsd != null ? String(synced.maxRunCostUsd) : "");
		setBotInstructions(synced.instructions ?? "");
		setSettingsError(null);
	};

	const handleDiscardGroup = () => {
		const synced = syncedGroupRef.current;
		if (!synced) return;
		setGroupName(synced.name);
		setGroupNotice(synced.notice);
		setGroupWorkDir(synced.workDir ?? "");
		setGroupMode(synced.mode);
		setGroupMembership({
			memberIds: synced.memberIds,
			adminBotId: resolvePreferredGroupAdmin(synced.memberIds, synced.ownerBotId ?? synced.adminBotId),
		});
		setSettingsError(null);
	};

	const handlePromoteEphemeral = async () => {
		if (!activeBot?.ephemeral || promotingBotRef.current || promotingBot || isRemoteDisconnected) return;
		const targetBotId = activeBot.id;
		promotingBotRef.current = true;
		setPromotingBot(true);
		setSettingsError(null);
		try {
			await updateBot(targetBotId, { ephemeral: false });
		} catch (err) {
			if (mountedRef.current && activeBotIdRef.current === targetBotId) {
				setSettingsError(botErrorMessage(err));
			}
		} finally {
			promotingBotRef.current = false;
			if (mountedRef.current) setPromotingBot(false);
		}
	};

	const computerUnavailable = isDockerHost && botContainerProfile === "headless";
	const todaySpend = activeBot ? (dailyCostByBot[activeBot.id] ?? 0) : 0;
	const parsedDailyBudget = botDailyBudgetUsd.trim() ? Number(botDailyBudgetUsd.trim()) : Number.NaN;
	const isOverDailyBudget =
		Number.isFinite(parsedDailyBudget) && parsedDailyBudget > 0 && todaySpend >= parsedDailyBudget;

	const hostModeLabel = resolveActiveHostDisplayName({
		hostMode,
		connectionBaseUrl: connectionUrl,
		savedRemoteHosts,
		localHostName: localHostProfile.name,
		localFallback: t("bots.mode.local"),
		dockerFallback: t("bots.mode.docker"),
		remoteFallback: t("bots.mode.remote"),
	});

	return (
		<div className="@container flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
			{settingsError && (
				<div className="sticky top-0 z-10 bg-(--omp-panel-bg) pb-1">
					<BotActionError message={settingsError} onDismiss={() => setSettingsError(null)} />
				</div>
			)}

			{/* Active Bot Profile (streamlined essentials) */}
			{activeBot && (
				<section className="omp-bot-card p-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-center gap-1.5">
							<h3 className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.botProfileSettings")}</h3>
							{activeBot.status === "stopped" && (
								<span
									data-bot-stopped-badge=""
									className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
								>
									{t("bots.settings.statusStopped")}
								</span>
							)}
						</div>
						<div className="flex items-center gap-1.5">
							{isDirty && (
								<span className="rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
									{t("bots.unsavedChanges")}
								</span>
							)}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								data-bot-stop-start-toggle=""
								disabled={
									togglingBotStatus ||
									botSaving ||
									deletingBot ||
									isRemoteDisconnected ||
									activeBot.status === "provisioning"
								}
								onClick={() => void handleToggleBotStatus()}
							>
								{activeBot.status === "stopped" ? (
									<>
										<Play size={11} className="mr-1 text-(--omp-success)" />
										{t("bots.settings.startBot")}
									</>
								) : (
									<>
										<Square size={10} className="mr-1 text-(--omp-warning)" />
										{t("bots.settings.stopBot")}
									</>
								)}
							</Button>
						</div>
					</div>

					{activeBot.ephemeral && (
						<div
							data-bot-ephemeral-banner=""
							className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-2 text-omp-xxs"
						>
							<div className="min-w-0 flex-1">
								<div className="font-semibold text-(--omp-warning)">{t("bots.settings.ephemeralBadge")}</div>
								<div className="text-(--omp-text-secondary)">{t("bots.settings.ephemeralHint")}</div>
							</div>
							<Button
								type="button"
								size="sm"
								variant="secondary"
								data-bot-promote-standing=""
								disabled={promotingBot || botSaving || isRemoteDisconnected}
								onClick={() => void handlePromoteEphemeral()}
							>
								<Sparkles size={11} className="mr-1" />
								{t("bots.settings.promoteToStanding")}
							</Button>
						</div>
					)}

					<div className="mt-2.5 flex flex-col gap-3">
						{/* Compact Avatar + Name + Role row */}
						<div className="flex items-center gap-3">
							<button
								type="button"
								aria-expanded={avatarPickerOpen}
								aria-label={t("bots.avatarShape")}
								title={t("bots.avatarShape")}
								onClick={() => setAvatarPickerOpen(prev => !prev)}
								className="group relative shrink-0 rounded-2xl p-0.5 transition-transform hover:scale-[1.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
							>
								<BotAvatar
									botId={activeBot.id}
									color={botColor}
									interactive={false}
									shape={botShape}
									size={44}
									state="done"
									still
								/>
								<span className="absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full border border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-muted) shadow-xs group-hover:text-(--omp-accent)">
									<Palette size={9} />
								</span>
							</button>
							<div className="grid min-w-0 flex-1 grid-cols-1 gap-2 @[340px]:grid-cols-2">
								<div className="flex min-w-0 flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-bot-name`} className="text-(--omp-muted)">
										{t("bots.name")}
									</label>
									<Input
										id={`${fieldId}-bot-name`}
										compact
										value={botName}
										onChange={event => setBotName(event.target.value)}
									/>
								</div>
								<div className="flex min-w-0 flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-bot-role`} className="text-(--omp-muted)">
										{t("bots.role")}
									</label>
									<Input
										id={`${fieldId}-bot-role`}
										compact
										maxLength={48}
										value={botRole}
										onChange={event => setBotRole(event.target.value)}
									/>
								</div>
							</div>
						</div>

						{avatarPickerOpen && (
							<div className="omp-bot-surface-subtle flex flex-col gap-2.5 rounded-xl p-2.5">
								<div className="grid grid-cols-5 gap-1.5">
									{AVATAR_PRESETS.map(preset => {
										const active = preset.id === botShape;
										return (
											<button
												key={preset.id}
												type="button"
												aria-label={preset.id}
												title={preset.name}
												aria-pressed={active}
												onClick={() => setBotShape(preset.id)}
												className={cx(
													"flex h-8 items-center justify-center rounded-lg border transition-colors",
													active
														? "border-(--omp-accent) bg-(--omp-accent-dim)"
														: "border-(--omp-border-muted) bg-(--omp-input-bg) hover:border-(--omp-border)",
												)}
											>
												<svg viewBox="0 0 100 100" className="size-5 shrink-0" aria-hidden="true">
													<path d={preset.body.path} fill={active ? botColor : "var(--omp-muted)"} />
												</svg>
											</button>
										);
									})}
								</div>
								<div className="flex flex-wrap gap-2">
									{AVATAR_COLORS.map(hex => {
										const active = hex === botColor;
										return (
											<button
												key={hex}
												type="button"
												aria-label={hex}
												aria-pressed={active}
												onClick={() => setBotColor(hex)}
												className={cx(
													"size-5 rounded-full transition-transform hover:scale-110",
													active &&
														"scale-110 ring-2 ring-(--omp-text) ring-offset-2 ring-offset-(--omp-bg-secondary)",
												)}
												style={{ backgroundColor: hex }}
											/>
										);
									})}
								</div>
							</div>
						)}

						{/* Model & Approval */}
						<div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2">
							<div className="flex min-w-0 flex-col gap-1 text-omp-xxs">
								<label htmlFor={`${fieldId}-bot-model`} className="text-(--omp-muted)">
									{t("bots.model")}
								</label>
								<ModelValueSelect
									id={`${fieldId}-bot-model`}
									kind="model"
									value={botModel}
									onCommit={nextModel => {
										setBotModel(nextModel);
										const trimmedPrimary = nextModel.trim();
										if (trimmedPrimary) {
											setBotFallbackModels(prev => prev.filter(item => item !== trimmedPrimary));
										}
									}}
									placeholder={t("bots.modelDefault")}
									candidates={hostMode !== "local" ? remoteCandidates : undefined}
									candidatesLoading={hostMode !== "local" ? modelsLoading : undefined}
									candidatesError={hostMode !== "local" ? remoteModelsError : undefined}
									refreshingCandidates={hostMode !== "local" ? remoteModelsLoading : false}
									onRefreshCandidates={
										hostMode !== "local" && !isRemoteDisconnected
											? () => void loadRemoteModels(activeBot?.id, { refresh: true })
											: undefined
									}
									onRetryCandidates={
										hostMode !== "local" && !isRemoteDisconnected
											? () => void loadRemoteModels(activeBot?.id)
											: undefined
									}
									allowCustom
									triggerClassName="h-8 py-1 text-omp-xs"
								/>
								{hostMode !== "local" && remoteModelsError && !modelsLoading && (
									<div
										role="alert"
										className="flex items-center justify-between gap-2 text-omp-xxs text-(--omp-error)"
									>
										<span className="min-w-0 truncate" title={remoteModelsError}>
											{remoteModelsError}
										</span>
										<button
											type="button"
											disabled={isRemoteDisconnected}
											onClick={() => void loadRemoteModels(activeBot?.id)}
											className="shrink-0 font-medium text-(--omp-accent) hover:underline disabled:opacity-50"
										>
											{t("bots.retry")}
										</button>
									</div>
								)}
							</div>

							<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.approvalMode")}</span>
								<select
									value={botApprovalMode}
									onChange={event => setBotApprovalMode(event.target.value as BotApprovalMode)}
									className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
								>
									<option value="inherit">{t("bots.approvalMode.inherit")}</option>
									<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
									<option value="executive-auto">{t("bots.approvalMode.executiveAuto")}</option>
									<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
									<option value="ask">{t("bots.approvalMode.ask")}</option>
								</select>
							</label>
						</div>

						{/* Thinking Level (F-10) */}
						<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.settings.thinkingLevel")}</span>
							<select
								data-bot-thinking-level=""
								value={botThinkingLevel}
								onChange={event => setBotThinkingLevel(event.target.value)}
								className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
							>
								<option value="">{t("bots.settings.thinkingLevel.inherit")}</option>
								<option value="auto">{t("bots.settings.thinkingLevel.auto")}</option>
								<option value="off">{t("bots.settings.thinkingLevel.off")}</option>
								<option value="minimal">{t("bots.settings.thinkingLevel.minimal")}</option>
								<option value="low">{t("bots.settings.thinkingLevel.low")}</option>
								<option value="medium">{t("bots.settings.thinkingLevel.medium")}</option>
								<option value="high">{t("bots.settings.thinkingLevel.high")}</option>
								<option value="xhigh">{t("bots.settings.thinkingLevel.xhigh")}</option>
							</select>
						</label>

						{/* Ordered Fallback Models (failover chain) */}
						<div className="flex flex-col gap-1.5 text-omp-xxs" data-bot-fallback-models="">
							<div className="flex items-center justify-between gap-2">
								{botFallbackModels.length < MAX_FALLBACK_MODELS ? (
									<label htmlFor={`${fieldId}-bot-fallback-add`} className="text-(--omp-muted)">
										{t("bots.fallbackModels")}
									</label>
								) : (
									<span className="text-(--omp-muted)">{t("bots.fallbackModels")}</span>
								)}
								{botFallbackModels.length > 0 && (
									<span className="font-mono tabular-nums text-(--omp-dim)">
										{botFallbackModels.length}/{MAX_FALLBACK_MODELS}
									</span>
								)}
							</div>

							{botFallbackModels.length > 0 && (
								<div className="flex flex-col gap-1">
									{botFallbackModels.map((modelId, index) => (
										<div
											key={modelId}
											data-bot-fallback-item={modelId}
											className="flex items-center gap-1.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1"
										>
											<span className="shrink-0 font-mono tabular-nums text-(--omp-dim)">#{index + 1}</span>
											<span
												className="min-w-0 flex-1 truncate font-mono text-omp-xs text-(--omp-text)"
												title={modelId}
											>
												{modelId}
											</span>
											{botFallbackModels.length > 1 && (
												<div className="flex shrink-0 items-center gap-0.5">
													<button
														type="button"
														disabled={index === 0}
														aria-label={`${t("queuePanel.moveUp")}: ${modelId}`}
														title={t("queuePanel.moveUp")}
														onClick={() => moveFallbackModel(index, -1)}
														className="rounded p-0.5 text-(--omp-muted) transition-colors hover:bg-(--omp-sidebar-item-hover) hover:text-(--omp-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-35"
													>
														<ArrowUp size={11} />
													</button>
													<button
														type="button"
														disabled={index === botFallbackModels.length - 1}
														aria-label={`${t("queuePanel.moveDown")}: ${modelId}`}
														title={t("queuePanel.moveDown")}
														onClick={() => moveFallbackModel(index, 1)}
														className="rounded p-0.5 text-(--omp-muted) transition-colors hover:bg-(--omp-sidebar-item-hover) hover:text-(--omp-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-35"
													>
														<ArrowDown size={11} />
													</button>
												</div>
											)}
											<button
												type="button"
												aria-label={`${t("bots.removeFallbackModel")}: ${modelId}`}
												title={t("bots.removeFallbackModel")}
												onClick={() => removeFallbackModel(modelId)}
												className="shrink-0 rounded p-0.5 text-(--omp-muted) transition-colors hover:bg-(--omp-sidebar-item-hover) hover:text-(--omp-error) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent)"
											>
												<X size={11} />
											</button>
										</div>
									))}
								</div>
							)}

							{botFallbackModels.length < MAX_FALLBACK_MODELS && (
								<ModelValueSelect
									id={`${fieldId}-bot-fallback-add`}
									kind="model"
									value=""
									onCommit={addFallbackModel}
									placeholder={t("bots.addFallbackModel")}
									excludeValues={excludedFallbackModels}
									candidates={hostMode !== "local" ? remoteCandidates : undefined}
									candidatesLoading={hostMode !== "local" ? modelsLoading : undefined}
									candidatesError={hostMode !== "local" ? remoteModelsError : undefined}
									refreshingCandidates={hostMode !== "local" ? remoteModelsLoading : false}
									onRefreshCandidates={
										hostMode !== "local" && !isRemoteDisconnected
											? () => void loadRemoteModels(activeBot?.id, { refresh: true })
											: undefined
									}
									onRetryCandidates={
										hostMode !== "local" && !isRemoteDisconnected
											? () => void loadRemoteModels(activeBot?.id)
											: undefined
									}
									allowCustom
									triggerProps={{ "data-bot-add-fallback-model": "" }}
									triggerClassName="h-8 py-1 text-omp-xs"
								/>
							)}

							<p className="leading-snug text-(--omp-dim)">{t("bots.fallbackModelsHint")}</p>
						</div>

						{/* CaMeL Trust Zone (worker bots only; hidden on Chief) */}
						{!activeBot.isMain && (
							<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">
									{tWithFallback(
										t,
										"bots.trustZone.label",
										isZh ? "安全隔离区 (CaMeL)" : "Trust Zone (CaMeL)",
									)}
								</span>
								<select
									data-bot-trust-zone=""
									value={botTrustZone}
									onChange={event => setBotTrustZone(event.target.value as BotTrustZone)}
									className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
								>
									<option value="privileged">
										{tWithFallback(
											t,
											"bots.trustZone.privileged",
											isZh ? "特权工作区 (privileged)" : "Privileged (full workspace)",
										)}
									</option>
									<option value="quarantined">
										{tWithFallback(
											t,
											"bots.trustZone.quarantined",
											isZh ? "只读隔离区 (quarantined)" : "Quarantined (read-only research)",
										)}
									</option>
								</select>
							</label>
						)}

						{/* Chief self-evolving identity note vs. custom worker Instructions + Role Presets */}
						{activeBot.isMain ? (
							<>
								{hostMode === "local" && activeBot.workDir && (
									<div
										data-chief-workdir=""
										className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5 text-omp-xxs"
									>
										<span className="shrink-0 text-(--omp-muted)">{t("bots.workspace")}</span>
										<span
											className="min-w-0 truncate font-mono text-(--omp-text-secondary)"
											title={activeBot.workDir}
										>
											{activeBot.workDir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")}
										</span>
									</div>
								)}
								<div
									data-chief-autonomous-note=""
									className="omp-bot-surface-subtle flex items-start gap-2 rounded-xl px-2.5 py-2 text-omp-xxs text-(--omp-muted)"
								>
									<Sparkles size={12} className="mt-0.5 shrink-0 text-(--omp-accent)" />
									<span className="leading-snug">{t("bots.settings.chiefAutonomousNote")}</span>
								</div>
							</>
						) : (
							<>
								<div className="flex flex-col gap-1.5 text-omp-xxs">
									<div className="flex items-center justify-between gap-2">
										<label htmlFor={`${fieldId}-bot-instructions`} className="font-medium text-(--omp-text)">
											{t("bots.instructions")}
										</label>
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
										{workerRolePresets.map(preset => (
											<button
												key={preset.id}
												type="button"
												title={presetTagline(preset)}
												onClick={() => requestApplyPreset(preset)}
												className="inline-flex items-center gap-1 rounded-full border border-(--omp-border-muted) px-2 py-0.5 text-omp-xxs text-(--omp-muted) transition-colors hover:border-(--omp-accent) hover:text-(--omp-accent)"
											>
												<Sparkles size={10} />
												<span>{presetLabel(preset)}</span>
											</button>
										))}
									</div>
									<TextArea
										id={`${fieldId}-bot-instructions`}
										rows={5}
										value={botInstructions}
										placeholder={t("bots.instructionsPlaceholder")}
										onChange={event => setBotInstructions(event.target.value)}
										className="font-mono text-omp-xs leading-relaxed"
									/>
								</div>

								<div className="omp-bot-surface-subtle flex items-start gap-2 rounded-xl px-2.5 py-2 text-omp-xxs text-(--omp-muted)">
									<Sparkles size={12} className="mt-0.5 shrink-0 text-(--omp-accent)" />
									<span className="leading-snug">{t("bots.settings.selfConfigHint")}</span>
								</div>
							</>
						)}

						<div className="flex items-center justify-between gap-2 pt-0.5">
							<span title={activeBot.isMain ? t("bots.chiefCannotDelete") : undefined} className="inline-flex">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={Boolean(activeBot.isMain) || deletingBot || botSaving || isRemoteDisconnected}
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
								disabled={botSaving || !botName.trim() || isRemoteDisconnected}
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
						<div className="flex flex-col gap-1 text-omp-xxs">
							<label htmlFor={`${fieldId}-group-name`} className="text-(--omp-muted)">
								{t("bots.groupName")}
							</label>
							<Input
								id={`${fieldId}-group-name`}
								compact
								value={groupName}
								onChange={event => setGroupName(event.target.value)}
							/>
						</div>
						<div className="flex flex-col gap-1 text-omp-xxs">
							<label htmlFor={`${fieldId}-group-description`} className="text-(--omp-muted)">
								{t("bots.groupDescription")}
							</label>
							<TextArea
								id={`${fieldId}-group-description`}
								rows={2}
								value={groupNotice}
								onChange={event => setGroupNotice(event.target.value)}
							/>
						</div>
						{isDockerHost ? (
							<div
								data-group-workdir-docker-fixed=""
								className="flex flex-col gap-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="text-(--omp-muted)">{t("bots.settings.workDir")}</span>
									<code className="font-mono text-(--omp-text-secondary)">/data/workspace</code>
								</div>
								<span className="leading-snug text-(--omp-dim)">{t("bots.workDir.dockerFixedHint")}</span>
							</div>
						) : (
							<div className="flex flex-col gap-1 text-omp-xxs">
								<label htmlFor={`${fieldId}-group-workdir`} className="text-(--omp-muted)">
									{t("bots.settings.workDir")}
								</label>
								<Input
									id={`${fieldId}-group-workdir`}
									data-group-workdir=""
									compact
									value={groupWorkDir}
									onChange={event => setGroupWorkDir(event.target.value)}
									placeholder={t("bots.settings.workDirPlaceholder")}
									className="font-mono"
								/>
							</div>
						)}
						<label className="flex flex-col gap-1 text-omp-xxs">
							<span className="text-(--omp-muted)">{t("bots.dispatchMode")}</span>
							<select
								value={groupMode}
								onChange={event => setGroupMode(event.target.value as "admin" | "everyone")}
								className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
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
									onChange={event => setGroupMembership(prev => ({ ...prev, adminBotId: event.target.value }))}
									className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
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
											aria-pressed={included}
											onClick={() =>
												setGroupMembership(prev => {
													const nextMembers = prev.memberIds.includes(bot.id)
														? prev.memberIds.filter(id => id !== bot.id)
														: [...prev.memberIds, bot.id];
													return {
														memberIds: nextMembers,
														adminBotId: resolvePreferredGroupAdmin(nextMembers, prev.adminBotId),
													};
												})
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
								disabled={deletingGroup || groupSaving || isRemoteDisconnected}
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
								disabled={groupSaving || !groupName.trim() || groupMembers.length === 0 || isRemoteDisconnected}
								onClick={() => void handleSaveGroup()}
							>
								{groupSaved && <Check size={12} className="mr-1" />}
								{t("common.save")}
							</Button>
						</div>
					</div>
				</section>
			)}

			{/* Collapsed Advanced & Preferences disclosure (optimal defaults stay out of the user's way) */}
			<details className="omp-bot-card omp-bot-details group overflow-hidden p-0" data-bot-global-preferences="">
				<summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2.5 text-omp-xs font-semibold text-(--omp-text) select-none transition-colors hover:bg-(--omp-sidebar-item-hover) focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-(--omp-accent) group-open:border-b group-open:border-(--omp-border-muted)/70">
					<span className="inline-flex items-center gap-1.5">
						<SlidersHorizontal size={13} className="shrink-0 text-(--omp-muted)" />
						<span>{t("bots.settings.advancedTitle")}</span>
					</span>
					<ChevronRight
						size={13}
						className="shrink-0 text-(--omp-muted) transition-transform group-open:rotate-90"
					/>
				</summary>

				<div className="flex flex-col gap-3 p-3">
					{activeBot && (
						<>
							<div
								data-bot-advanced-heading=""
								className="text-omp-xxs font-semibold uppercase tracking-wide text-(--omp-muted)"
							>
								{t("bots.settings.advancedBotHeading")}
							</div>
							{isDockerHost ? (
								<div
									data-bot-workdir-docker-fixed=""
									className="flex flex-col gap-1 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 text-omp-xxs"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="text-(--omp-muted)">{t("bots.settings.workDir")}</span>
										<code className="font-mono text-(--omp-text-secondary)">/data/workspace</code>
									</div>
									<span className="leading-snug text-(--omp-dim)">{t("bots.workDir.dockerFixedHint")}</span>
								</div>
							) : (
								<div className="flex flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-bot-workdir`} className="text-(--omp-muted)">
										{t("bots.settings.workDir")}
									</label>
									<Input
										id={`${fieldId}-bot-workdir`}
										data-bot-workdir-input=""
										fieldSize="xs"
										value={botWorkDir}
										onChange={event => setBotWorkDir(event.target.value)}
										placeholder={t("bots.settings.workDirPlaceholder")}
										className="min-h-8 font-mono"
									/>
								</div>
							)}

							<div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2">
								<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
									<span className="text-(--omp-muted)">{t("bots.settings.actMode")}</span>
									<select
										data-bot-act-mode=""
										value={botActMode}
										onChange={event => setBotActMode(event.target.value as BotActMode)}
										className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
									>
										<option value="auto">{t("bots.settings.actMode.auto")}</option>
										<option value="on">{t("bots.settings.actMode.on")}</option>
										<option value="off">{t("bots.settings.actMode.off")}</option>
									</select>
								</label>
								<div className="flex min-w-0 flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-approval-timeout`} className="text-(--omp-muted)">
										{t("bots.settings.approvalTimeoutSec")}
									</label>
									<Input
										id={`${fieldId}-approval-timeout`}
										data-bot-approval-timeout=""
										fieldSize="xs"
										type="number"
										min={30}
										max={86400}
										step={10}
										value={botApprovalTimeoutSec}
										onChange={event => setBotApprovalTimeoutSec(event.target.value)}
										placeholder="600"
										className="min-h-8"
									/>
									<span className="leading-snug text-(--omp-dim)">
										{t("bots.settings.approvalTimeoutHint")}
									</span>
								</div>
							</div>

							<div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2">
								<div className="flex min-w-0 flex-col gap-1 text-omp-xxs">
									<div className="flex items-center justify-between gap-1 text-(--omp-muted)">
										<label htmlFor={`${fieldId}-daily-budget`} className="truncate">
											{t("bots.settings.dailyBudgetUsd")}
										</label>
										{(todaySpend > 0 || botDailyBudgetUsd.trim().length > 0) && (
											<span
												className={cx(
													"shrink-0 rounded-full px-1.5 py-0.5 font-mono tabular-nums",
													isOverDailyBudget
														? "bg-(--omp-error-dim) text-(--omp-error)"
														: "bg-(--omp-input-bg) text-(--omp-text-secondary)",
												)}
											>
												{t("bots.settings.todaySpend", { amount: `$${todaySpend.toFixed(2)}` })}
											</span>
										)}
									</div>
									<Input
										id={`${fieldId}-daily-budget`}
										fieldSize="xs"
										type="text"
										inputMode="decimal"
										value={botDailyBudgetUsd}
										onChange={event => setBotDailyBudgetUsd(event.target.value)}
										placeholder={t("bots.settings.budgetUnlimited")}
										className="min-h-8"
									/>
								</div>
								<div className="flex min-w-0 flex-col gap-1 text-omp-xxs">
									<label htmlFor={`${fieldId}-max-run-cost`} className="text-(--omp-muted)">
										{t("bots.settings.maxRunCostUsd")}
									</label>
									<Input
										id={`${fieldId}-max-run-cost`}
										fieldSize="xs"
										type="text"
										inputMode="decimal"
										value={botMaxRunCostUsd}
										onChange={event => setBotMaxRunCostUsd(event.target.value)}
										placeholder={t("bots.settings.budgetUnlimited")}
										className="min-h-8"
									/>
								</div>
							</div>

							<div className="flex flex-col gap-2">
								<div
									className={cx(
										"flex items-center justify-between gap-2",
										computerUnavailable && "opacity-60",
									)}
									title={computerUnavailable ? t("bots.container.headlessNoComputer") : undefined}
								>
									<span className="text-omp-xxs font-medium text-(--omp-text)">
										{t("bots.settings.computerEnabled")}
									</span>
									<button
										type="button"
										role="switch"
										disabled={computerUnavailable}
										aria-checked={computerUnavailable ? false : botComputerEnabled}
										aria-label={t("bots.settings.computerEnabled")}
										onClick={() => {
											if (!computerUnavailable) setBotComputerEnabled(prev => !prev);
										}}
										className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:cursor-not-allowed"
									>
										<SwitchTrack on={!computerUnavailable && botComputerEnabled} />
									</button>
								</div>

								{botComputerEnabled && !computerUnavailable && (
									<label className="flex flex-col gap-1 text-omp-xxs">
										<span className="text-(--omp-muted)">{t("bots.settings.computerTakeover")}</span>
										<select
											value={botComputerTakeover}
											onChange={event => setBotComputerTakeover(event.target.value as BotComputerTakeover)}
											className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
										>
											<option value="fallback">{t("bots.settings.computerTakeover.fallback")}</option>
											<option value="foreground">{t("bots.settings.computerTakeover.foreground")}</option>
											<option value="always">{t("bots.settings.computerTakeover.always")}</option>
											<option value="refuse">{t("bots.settings.computerTakeover.refuse")}</option>
										</select>
									</label>
								)}
							</div>

							{hostMode === "local" && (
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
							)}

							{isDockerHost && (
								<div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2">
									<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
										<span className="text-(--omp-muted)">{t("bots.container.profile")}</span>
										<select
											value={botContainerProfile}
											onChange={event => {
												const next = event.target.value as BotContainerProfile;
												setBotContainerProfile(next);
												if (next === "headless") setBotComputerEnabled(false);
											}}
											className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
										>
											<option value="desktop">{t("bots.container.profile.desktop")}</option>
											<option value="headless">{t("bots.container.profile.headless")}</option>
										</select>
									</label>
									<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
										<span className="text-(--omp-muted)">{t("bots.container.resources")}</span>
										<select
											value={botContainerQuota}
											onChange={event => setBotContainerQuota(event.target.value)}
											className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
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

							<div className="h-px bg-(--omp-border-muted)/70" />
						</>
					)}

					<div
						data-host-display-heading=""
						className="text-omp-xxs font-semibold uppercase tracking-wide text-(--omp-muted)"
					>
						{t("bots.settings.hostDisplayHeading")}
					</div>

					<label className="flex flex-col gap-1 text-omp-xxs">
						<span className="font-medium text-(--omp-text)">{t("bots.settings.globalApprovalPolicy")}</span>
						<select
							data-bot-global-approval=""
							disabled={isRemoteDisconnected || workspacePolicySaving}
							value={workspaceSettings.defaultApprovalMode}
							onChange={event => {
								if (workspacePolicySaving || isRemoteDisconnected) return;
								const next = event.target.value as BotGlobalApprovalPolicy;
								setWorkspacePolicySaving(true);
								setSettingsError(null);
								void updateWorkspaceSettings({ defaultApprovalMode: next })
									.catch(err => {
										if (mountedRef.current) setSettingsError(botErrorMessage(err));
									})
									.finally(() => {
										if (mountedRef.current) setWorkspacePolicySaving(false);
									});
							}}
							className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-50"
						>
							<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
							<option value="executive-auto">{t("bots.approvalMode.executiveAuto")}</option>
							<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
							<option value="ask">{t("bots.approvalMode.ask")}</option>
						</select>
					</label>

					<div className="flex items-start justify-between gap-2">
						<div className="min-w-0">
							<div className="text-omp-xxs font-medium text-(--omp-text)">
								{t("bots.settings.promptSuggestions")}
							</div>
							<div className="text-omp-xxs leading-snug text-(--omp-muted)">
								{t("bots.settings.promptSuggestionsHint")}
							</div>
						</div>
						<button
							type="button"
							role="switch"
							data-bot-toggle-prompt-suggestions=""
							disabled={isRemoteDisconnected || workspacePolicySaving || !supportsPromptSuggestions}
							aria-checked={workspaceSettings.promptSuggestionsEnabled !== false}
							aria-label={t("bots.settings.promptSuggestions")}
							onClick={() => {
								if (workspacePolicySaving || isRemoteDisconnected || !supportsPromptSuggestions) return;
								const next = workspaceSettings.promptSuggestionsEnabled === false;
								setWorkspacePolicySaving(true);
								setSettingsError(null);
								void updateWorkspaceSettings({ promptSuggestionsEnabled: next })
									.catch(err => {
										if (mountedRef.current) setSettingsError(botErrorMessage(err));
									})
									.finally(() => {
										if (mountedRef.current) setWorkspacePolicySaving(false);
									});
							}}
							className="mt-0.5 shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-50"
						>
							<SwitchTrack on={workspaceSettings.promptSuggestionsEnabled !== false} />
						</button>
					</div>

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
					</label>

					{!isDockerHost && activeBot?.workDir && (
						<div className="truncate font-mono text-omp-xxs text-(--omp-dim)" title={activeBot.workDir}>
							{activeBot.workDir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")}
						</div>
					)}
				</div>
			</details>

			{/* Compact Host Mode Launcher Row (keeps Settings razor-focused while staying 1-click reachable) */}
			{onOpenHostSettings && (
				<button
					type="button"
					onClick={onOpenHostSettings}
					className="omp-bot-card omp-bot-row flex items-center justify-between gap-2 px-3 py-2.5 text-left"
				>
					<div className="flex min-w-0 items-center gap-2">
						{hostMode === "local-docker" ? (
							<Container size={14} className="shrink-0 text-(--omp-accent)" />
						) : hostMode === "remote" ? (
							<Cloud size={14} className="shrink-0 text-(--omp-accent)" />
						) : (
							<Cpu size={14} className="shrink-0 text-(--omp-success)" />
						)}
						<div className="min-w-0">
							<div className="text-omp-xs font-medium text-(--omp-text)">{t("bots.hostSettings")}</div>
							<div className="truncate text-omp-xxs text-(--omp-muted)">{hostModeLabel}</div>
						</div>
					</div>
					<ChevronRight size={13} className="shrink-0 text-(--omp-muted)" />
				</button>
			)}

			{((isDirty && activeBot) || (groupIsDirty && activeGroup)) && (
				<div
					data-bot-unsaved-sticky-bar=""
					className="sticky bottom-0 z-10 -mx-3 -mb-3 mt-auto flex items-center justify-between gap-2 border-t border-(--omp-warning)/35 bg-(--omp-panel-bg)/95 px-3 py-2 backdrop-blur-xs"
				>
					<span className="min-w-0 truncate text-omp-xxs font-medium text-(--omp-warning)">
						{t("bots.settings.unsavedBarHint")}
					</span>
					<div className="flex shrink-0 items-center gap-1.5">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							data-bot-discard-changes=""
							disabled={botSaving || groupSaving}
							onClick={() => {
								if (isDirty && activeBot) handleDiscardBot();
								if (groupIsDirty && activeGroup) handleDiscardGroup();
							}}
						>
							{t("bots.settings.discardChanges")}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="primary"
							data-bot-sticky-save=""
							disabled={
								isRemoteDisconnected ||
								(isDirty && activeBot ? botSaving || !botName.trim() : false) ||
								(groupIsDirty && activeGroup
									? groupSaving || !groupName.trim() || groupMembers.length === 0
									: false)
							}
							onClick={() => {
								if (isDirty && activeBot) void handleSaveBot();
								if (groupIsDirty && activeGroup) void handleSaveGroup();
							}}
						>
							{t("common.save")}
						</Button>
					</div>
				</div>
			)}

			{activeBot && (
				<ConfirmDialog
					open={workspaceActive && deleteBotOpen}
					busy={deletingBot}
					confirmDisabled={isRemoteDisconnected}
					warning={isRemoteDisconnected ? t("bots.error.notConnected") : undefined}
					onCancel={() => {
						if (!deletingBot) setDeleteBotOpen(false);
					}}
					onConfirm={() => {
						if (deletingBotRef.current) return;
						if (isRemoteDisconnected) {
							setSettingsError(t("bots.error.notConnected"));
							return;
						}
						const targetId = activeBot.id;
						deletingBotRef.current = true;
						setDeletingBot(true);
						setSettingsError(null);
						void deleteBot(targetId)
							.then(() => {
								if (mountedRef.current) setDeleteBotOpen(false);
							})
							.catch(err => {
								if (!mountedRef.current) return;
								setDeleteBotOpen(false);
								if (activeBotIdRef.current === targetId) {
									setSettingsError(botErrorMessage(err));
								}
							})
							.finally(() => {
								deletingBotRef.current = false;
								if (mountedRef.current) setDeletingBot(false);
							});
					}}
					title={t("bots.deleteNamed", { name: activeBot.name })}
					message={t(hostMode === "remote" && !isNativeRemote ? "bots.deleteConfirm" : "bots.deleteConfirmLocal", {
						name: activeBot.name,
					})}
					confirmLabel={t("bots.delete")}
					cancelLabel={t("common.cancel")}
				/>
			)}

			{activeGroup && (
				<ConfirmDialog
					open={workspaceActive && deleteGroupOpen}
					busy={deletingGroup}
					confirmDisabled={isRemoteDisconnected}
					warning={isRemoteDisconnected ? t("bots.error.notConnected") : undefined}
					onCancel={() => {
						if (!deletingGroup) setDeleteGroupOpen(false);
					}}
					onConfirm={() => {
						if (deletingGroupRef.current) return;
						if (isRemoteDisconnected) {
							setSettingsError(t("bots.error.notConnected"));
							return;
						}
						const targetId = activeGroup.id;
						deletingGroupRef.current = true;
						setDeletingGroup(true);
						setSettingsError(null);
						void deleteGroup(targetId)
							.then(() => {
								if (mountedRef.current) setDeleteGroupOpen(false);
							})
							.catch(err => {
								if (!mountedRef.current) return;
								setDeleteGroupOpen(false);
								if (activeGroupIdRef.current === targetId) {
									setSettingsError(botErrorMessage(err));
								}
							})
							.finally(() => {
								deletingGroupRef.current = false;
								if (mountedRef.current) setDeletingGroup(false);
							});
					}}
					title={t("bots.deleteGroup")}
					message={t("bots.deleteGroupConfirm", { name: activeGroup.name })}
					confirmLabel={t("common.delete")}
					cancelLabel={t("common.cancel")}
				/>
			)}

			{activeBot && !activeBot.isMain && (
				<Modal
					open={workspaceActive && promptEditorOpen}
					onClose={() => setPromptEditorOpen(false)}
					title={t("bots.prompt.modalTitle", { name: botName.trim() || activeBot.name })}
					size="lg"
				>
					<div className="flex flex-col gap-3">
						{settingsError && <BotActionError message={settingsError} onDismiss={() => setSettingsError(null)} />}
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="omp-segmented relative inline-flex items-center gap-0.5 border border-(--omp-border-muted)/80 p-0.5 text-omp-xs">
								<Glide activeKey={promptEditorTab} selector='[aria-pressed="true"]' variant="thumb" />
								<button
									type="button"
									aria-pressed={promptEditorTab === "edit"}
									onClick={() => setPromptEditorTab("edit")}
									className={cx(
										"relative z-1 rounded-[8px] px-3 py-1 font-medium transition-colors",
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
										"relative z-1 inline-flex items-center gap-1 rounded-[8px] px-3 py-1 font-medium transition-colors",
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
									{workerRolePresets.map(preset => (
										<button
											key={preset.id}
											type="button"
											title={presetTagline(preset)}
											onClick={() => requestApplyPreset(preset)}
											className="inline-flex items-center gap-1 rounded-full border border-(--omp-border) px-2.5 py-1 text-omp-xxs font-medium text-(--omp-text-secondary) transition-colors hover:border-(--omp-accent) hover:text-(--omp-accent)"
										>
											<Sparkles size={11} className="text-(--omp-accent)" />
											<span>{presetLabel(preset)}</span>
										</button>
									))}
								</div>
								<TextArea
									aria-label={t("bots.instructions")}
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
								disabled={botSaving || !botName.trim() || isRemoteDisconnected}
								onClick={() => {
									void handleSaveBot().then(ok => {
										if (ok && mountedRef.current) setPromptEditorOpen(false);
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

			{pendingPreset && (
				<ConfirmDialog
					open={workspaceActive}
					onCancel={() => setPendingPreset(null)}
					onConfirm={() => {
						applyPresetNow(pendingPreset);
						setPendingPreset(null);
					}}
					title={t("bots.presets.overwriteTitle")}
					message={t("bots.presets.overwriteConfirm", { name: presetLabel(pendingPreset) })}
					confirmLabel={t("bots.presets.overwriteAction")}
					cancelLabel={t("common.cancel")}
				/>
			)}
		</div>
	);
}
