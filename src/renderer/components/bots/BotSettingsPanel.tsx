import {
	Check,
	ChevronRight,
	Cloud,
	Container,
	Cpu,
	Eye,
	Maximize2,
	Palette,
	SlidersHorizontal,
	Sparkles,
	Trash2,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
	BOT_ROLE_PRESETS,
	type BotRolePreset,
	buildLayeredPromptPreview,
	isChineseLocale,
} from "../../../shared/bot-presets";
import type {
	BotApprovalMode,
	BotComputerTakeover,
	BotContainerProfile,
	BotDelegationDisplayMode,
	BotGlobalApprovalPolicy,
	BotGroup,
	BotProfile,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { Button, ConfirmDialog, Input, Modal, TextArea } from "../common";
import { Glide } from "../common/Glide";
import { SwitchTrack } from "../common/SwitchTrack";
import { BotAvatar } from "./avatar/BotAvatar";
import { AVATAR_COLORS, AVATAR_PRESETS } from "./avatar/presets";
import { BotActionError, botErrorMessage } from "./BotFeedback";

export interface BotSettingsPanelProps {
	activeBot: BotProfile | null;
	activeGroup: BotGroup | null;
	onOpenHostSettings?: () => void;
	onDirtyChange?: (dirty: boolean) => void;
}

function normalizeBotApprovalDraft(mode: BotApprovalMode | undefined): BotApprovalMode {
	if (!mode || mode === "inherit") return "inherit";
	if (mode === "workspace-auto" || mode === "smart-auto") return "smart-auto";
	return mode;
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
 * Host/Docker/VPS setup lives in `HostSettingsModal`, Memory lives in its own drawer tab,
 * and low-frequency engineering knobs sit quietly under the collapsed `Advanced` section
 * with optimal defaults (plus conversational self-configuration via `configure_self`).
 */
export function BotSettingsPanel({ activeBot, activeGroup, onOpenHostSettings, onDirtyChange }: BotSettingsPanelProps) {
	const t = useT();
	const { lang } = useLang();
	const fieldId = useId();
	const isZh = isChineseLocale(lang);
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const dailyCostByBot = useBotHostStore(s => s.dailyCostByBot);
	const bots = useBotHostStore(s => s.bots);
	const workspaceSettings = useBotHostStore(s => s.workspaceSettings);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const setDisplayPrefs = useBotHostStore(s => s.setDisplayPrefs);
	const updateWorkspaceSettings = useBotHostStore(s => s.updateWorkspaceSettings);
	const updateBot = useBotHostStore(s => s.updateBot);
	const deleteBot = useBotHostStore(s => s.deleteBot);
	const updateGroup = useBotHostStore(s => s.updateGroup);
	const deleteGroup = useBotHostStore(s => s.deleteGroup);
	const remoteModels = useBotHostStore(s => s.remoteModels);
	const remoteModelsLoaded = useBotHostStore(s => s.remoteModelsLoaded);
	const loadRemoteModels = useBotHostStore(s => s.loadRemoteModels);
	const availableModels = useModelStore(s => s.availableModels);

	// Active bot draft state
	const [botName, setBotName] = useState("");
	const [botRole, setBotRole] = useState("");
	const [botModel, setBotModel] = useState("");
	const [botCustomModel, setBotCustomModel] = useState("");
	const [botShape, setBotShape] = useState("");
	const [botColor, setBotColor] = useState("");
	const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
	const [botApprovalMode, setBotApprovalMode] = useState<BotApprovalMode>("inherit");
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
	const [pendingPreset, setPendingPreset] = useState<BotRolePreset | null>(null);
	const [settingsError, setSettingsError] = useState<string | null>(null);
	const onDirtyChangeRef = useRef(onDirtyChange);
	onDirtyChangeRef.current = onDirtyChange;

	useEffect(() => {
		if (hostMode !== "local" && connectionState === "connected") {
			void loadRemoteModels(activeBot?.id);
		}
	}, [hostMode, connectionState, activeBot?.id, loadRemoteModels]);

	const modelsLoading = hostMode !== "local" && connectionState === "connected" && !remoteModelsLoaded;
	const modelOptions = useMemo(() => {
		const source = hostMode !== "local" && remoteModels.length > 0 ? remoteModels : availableModels;
		const seen = new Set<string>();
		const list: Array<{ id: string; label: string }> = [];
		for (const item of source) {
			const full = item.provider ? `${item.provider}/${item.id}` : item.id;
			if (!seen.has(full)) {
				seen.add(full);
				list.push({ id: full, label: item.name ? `${item.name} (${full})` : full });
			}
		}
		return list;
	}, [availableModels, hostMode, remoteModels]);

	const activeBotId = activeBot?.id;
	const activeGroupId = activeGroup?.id;
	const syncedBotRef = useRef<BotProfile | null>(null);
	const syncedGroupRef = useRef<BotGroup | null>(null);
	const botSavedTimerRef = useRef<number | null>(null);
	const groupSavedTimerRef = useRef<number | null>(null);

	useEffect(() => {
		return () => {
			if (botSavedTimerRef.current !== null) window.clearTimeout(botSavedTimerRef.current);
			if (groupSavedTimerRef.current !== null) window.clearTimeout(groupSavedTimerRef.current);
		};
	}, []);

	const isDirty = useMemo(() => {
		const synced = syncedBotRef.current;
		if (!synced || !activeBot || synced.id !== activeBot.id) return false;
		const draftModel = botModel === "__custom__" ? botCustomModel.trim() : botModel.trim();
		const syncedProfile: BotContainerProfile = synced.containerProfile === "headless" ? "headless" : "desktop";
		const syncedQuota = `${synced.containerCpus ?? (syncedProfile === "headless" ? 1 : 2)}-${synced.containerMemoryMb ?? (syncedProfile === "headless" ? 1024 : 4096)}`;
		const syncedDaily = synced.dailyBudgetUsd != null ? String(synced.dailyBudgetUsd) : "";
		const syncedMaxRun = synced.maxRunCostUsd != null ? String(synced.maxRunCostUsd) : "";
		return (
			botName !== synced.name ||
			botRole !== (synced.role ?? "") ||
			botShape !== (synced.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle") ||
			botColor !== (synced.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3") ||
			draftModel !== (synced.model ?? "") ||
			botApprovalMode !== normalizeBotApprovalDraft(synced.approvalMode) ||
			botComputerEnabled !== Boolean(synced.computerEnabled) ||
			botComputerTakeover !== (synced.computerTakeover ?? "fallback") ||
			botCrossInstance !== Boolean(synced.crossInstance) ||
			botContainerProfile !== syncedProfile ||
			botContainerQuota !== syncedQuota ||
			botDailyBudgetUsd.trim() !== syncedDaily ||
			botMaxRunCostUsd.trim() !== syncedMaxRun ||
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
		botComputerEnabled,
		botComputerTakeover,
		botCrossInstance,
		botContainerProfile,
		botContainerQuota,
		botDailyBudgetUsd,
		botMaxRunCostUsd,
		botInstructions,
	]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: sync drafts when switching bots or when activeBot updates externally (e.g. configure_self)
	useEffect(() => {
		if (!activeBot) {
			syncedBotRef.current = null;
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
				const draftModel = botModel === "__custom__" ? botCustomModel.trim() : botModel.trim();
				if (activeBot.model !== prevSynced.model) {
					if (draftModel === (prevSynced.model ?? "")) {
						const nextModel = activeBot.model ?? "";
						if (!nextModel || modelsLoading || modelOptions.some(opt => opt.id === nextModel)) {
							setBotModel(nextModel);
							setBotCustomModel("");
						} else {
							setBotModel("__custom__");
							setBotCustomModel(nextModel);
						}
						patched = { ...patched, model: activeBot.model };
					} else if (draftModel === (activeBot.model ?? "")) {
						patched = { ...patched, model: activeBot.model };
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
				if ((activeBot.instructions ?? "") !== (prevSynced.instructions ?? "")) {
					if (botInstructions === (prevSynced.instructions ?? "")) {
						setBotInstructions(activeBot.instructions ?? "");
						patched = { ...patched, instructions: activeBot.instructions };
					} else if (botInstructions === (activeBot.instructions ?? "")) {
						patched = { ...patched, instructions: activeBot.instructions };
					}
				}
				if (patched !== prevSynced) syncedBotRef.current = patched;
			}
			return;
		}
		syncedBotRef.current = activeBot;
		setBotName(activeBot.name);
		setBotRole(activeBot.role ?? "");
		setBotShape(activeBot.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle");
		setBotColor(activeBot.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3");
		const nextModel = activeBot.model ?? "";
		if (!nextModel || modelsLoading || modelOptions.some(opt => opt.id === nextModel)) {
			setBotModel(nextModel);
			setBotCustomModel("");
		} else {
			setBotModel("__custom__");
			setBotCustomModel(nextModel);
		}
		setBotApprovalMode(normalizeBotApprovalDraft(activeBot.approvalMode));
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
			setBotSaved(false);
			setDeleteBotOpen(false);
			setPendingPreset(null);
			setAvatarPickerOpen(false);
			setSettingsError(null);
		}
	}, [activeBot, activeBotId, modelOptions, modelsLoading]);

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

	// biome-ignore lint/correctness/useExhaustiveDependencies: sync group drafts when switching groups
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
		const validIds = new Set(bots.map(b => b.id));
		if (syncedGroupRef.current) {
			const prunedSynced = syncedGroupRef.current.memberIds.filter(id => validIds.has(id));
			if (prunedSynced.length !== syncedGroupRef.current.memberIds.length) {
				syncedGroupRef.current = { ...syncedGroupRef.current, memberIds: prunedSynced };
			}
		}
		setGroupMembers(prev => {
			const next = prev.filter(id => validIds.has(id));
			return next.length === prev.length ? prev : next;
		});
	}, [bots]);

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

	const handleSaveBot = async (): Promise<boolean> => {
		if (!activeBot || !botName.trim() || botSaving) return false;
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
		setBotSaving(true);
		setSettingsError(null);
		try {
			const resolvedModel = botModel === "__custom__" ? botCustomModel.trim() : botModel.trim();
			const updated = await updateBot(activeBot.id, {
				name: botName.trim(),
				role: botRole.trim().slice(0, 48),
				avatarShape: botShape,
				avatarColor: botColor,
				model: resolvedModel,
				approvalMode: botApprovalMode,
				computerEnabled: hostMode !== "local" && botContainerProfile === "headless" ? false : botComputerEnabled,
				computerTakeover: botComputerTakeover,
				...(hostMode === "local" ? { crossInstance: botCrossInstance } : {}),
				dailyBudgetUsd: dailyCheck.value,
				maxRunCostUsd: maxRunCheck.value,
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
				setBotShape(updated.avatarShape ?? AVATAR_PRESETS[0]?.id ?? "squircle");
				setBotColor(updated.avatarColor ?? AVATAR_COLORS[0] ?? "#4F7DF3");
				const nextModel = updated.model ?? "";
				if (!nextModel || modelsLoading || modelOptions.some(opt => opt.id === nextModel)) {
					setBotModel(nextModel);
					setBotCustomModel("");
				} else {
					setBotModel("__custom__");
					setBotCustomModel(nextModel);
				}
				setBotApprovalMode(normalizeBotApprovalDraft(updated.approvalMode));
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

	const computerUnavailable = hostMode !== "local" && botContainerProfile === "headless";
	const todaySpend = activeBot ? (dailyCostByBot[activeBot.id] ?? 0) : 0;
	const parsedDailyBudget = Number.parseFloat(botDailyBudgetUsd.trim());
	const isOverDailyBudget =
		Number.isFinite(parsedDailyBudget) && parsedDailyBudget > 0 && todaySpend >= parsedDailyBudget;

	const hostModeLabel =
		hostMode === "local-docker"
			? t("bots.mode.docker")
			: hostMode === "remote"
				? t("bots.mode.remote")
				: t("bots.mode.local");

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
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.botProfileSettings")}</h3>
						{isDirty && (
							<span className="rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
								{t("bots.unsavedChanges")}
							</span>
						)}
					</div>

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
							<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.model")}</span>
								<select
									value={botModel}
									onChange={event => setBotModel(event.target.value)}
									className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
								>
									<option value="">{t("bots.modelDefault")}</option>
									{botModel && botModel !== "__custom__" && !modelOptions.some(opt => opt.id === botModel) && (
										<option value={botModel}>{botModel}</option>
									)}
									{modelOptions.map(opt => (
										<option key={opt.id} value={opt.id}>
											{opt.label}
										</option>
									))}
									<option value="__custom__">{t("bots.modelCustom")}</option>
								</select>
							</label>

							<label className="flex min-w-0 flex-col gap-1 text-omp-xxs">
								<span className="text-(--omp-muted)">{t("bots.approvalMode")}</span>
								<select
									value={botApprovalMode}
									onChange={event => setBotApprovalMode(event.target.value as BotApprovalMode)}
									className="h-8 w-full min-w-0 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
								>
									<option value="inherit">{t("bots.approvalMode.inherit")}</option>
									<option value="smart-auto">{t("bots.approvalMode.smartAuto")}</option>
									<option value="full-auto">{t("bots.approvalMode.autoAll")}</option>
									<option value="ask">{t("bots.approvalMode.ask")}</option>
								</select>
							</label>
						</div>

						{botModel === "__custom__" && (
							<Input
								compact
								aria-label={t("bots.modelCustomLabel")}
								value={botCustomModel}
								onChange={event => setBotCustomModel(event.target.value)}
								placeholder="provider/model-id"
							/>
						)}

						{/* Instructions + Role Presets */}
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
								{BOT_ROLE_PRESETS.map(preset => (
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

						<div className="flex items-center justify-between gap-2 pt-0.5">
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
									onChange={event => setGroupAdminBotId(event.target.value)}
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

							{hostMode !== "local" && (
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
					</label>

					{activeBot?.workDir && (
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
									{BOT_ROLE_PRESETS.map(preset => (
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

			{pendingPreset && (
				<ConfirmDialog
					open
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
