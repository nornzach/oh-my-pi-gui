import {
	Activity,
	ArrowLeft,
	CalendarClock,
	ChevronLeft,
	ChevronRight,
	Cpu,
	MessageCircleQuestion,
	Monitor,
	PanelRightOpen,
	Plus,
	RotateCcw,
	Settings,
	Users,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isSilentBackgroundBotRun, isSilentBackgroundFailureRun } from "../../../shared/bot-core/background-runs";
import { findMatchingSavedRemoteHost } from "../../../shared/bot-host-url";
import type { BotMessage, BotRoutine, BotRun } from "../../../shared/bot-protocol";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownDisableLocalPathsProvider } from "../../lib/markdown";
import { resolveActiveHostKey, useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, ConfirmDialog, Spinner } from "../common";
import { DIALOG_FOCUSABLE, isTopmostDialog, registerDialogLayer, trapDialogTab } from "../common/dialog-layer";
import { Glide } from "../common/Glide";
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";
import { BotBrandLogo } from "./avatar/BotBrandLogo";
import { setAvatarClockPaused } from "./avatar/engine/dom/clock";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotAutonomyMonitor } from "./BotAutonomyMonitor";
import { BotChatPanel, type BotDrawerTab } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotConnectionBadge, BotConnectionBanner, BotSafeModeBanner, botErrorMessage } from "./BotFeedback";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { BotSideQuestionPanel } from "./BotSideQuestionPanel";
import { BotTeammateSplitPanel } from "./BotTeammateSplitPanel";
import type { BotDrawerFocus } from "./bot-chat-helpers";
import { BotWorkspaceActiveContext } from "./bot-workspace-context";
import { CreateBotDialog } from "./CreateBotDialog";
import { CreateGroupDialog } from "./CreateGroupDialog";
import { GroupChatPanel } from "./GroupChatPanel";
import { type HostSettingsIntent, HostSettingsModal } from "./HostSettingsModal";
import { RoutinesPanel } from "./RoutinesPanel";

export interface BotWindowProps {
	/** False while warm-mounted beneath the coding workspace (#140). */
	active?: boolean;
}

const EMPTY_RUNS: BotRun[] = [];
const EMPTY_ROUTINES: BotRoutine[] = [];
const EMPTY_TRUE_MAP: Record<string, true> = {};

export function BotWindow({ active = true }: BotWindowProps = {}) {
	const t = useT();
	const closeBots = useUiStore(s => s.closeBots);

	const hostMode = useBotHostStore(s => s.hostMode);
	const hostSessionEpoch = useBotHostStore(s => s.hostSessionEpoch);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isDockerHost = hostMode === "local-docker" || (hostMode === "remote" && !isNativeRemote);
	const connection = useBotHostStore(s => s.connection);
	const connectionState = useBotHostStore(s => s.connectionState);
	const connected = useBotHostStore(s => s.connected);
	const connecting = useBotHostStore(s => s.connecting);
	const hostError = useBotHostStore(s => s.error);
	const hostSafeMode = useBotHostStore(s => s.hostSafeMode);
	const remoteUpgradingHostId = useBotHostStore(s => s.remoteUpgradingHostId);
	const upgradeRemoteHost = useBotHostStore(s => s.upgradeRemoteHost);
	const clearBotAside = useBotHostStore(s => s.clearBotAside);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const localHostProfile = useBotHostStore(s => s.localHostProfile);
	const restoreAttempted = useBotHostStore(s => s.restoreAttempted);
	const switchHostMode = useBotHostStore(s => s.switchHostMode);
	const bots = useBotHostStore(s => s.bots);
	const groups = useBotHostStore(s => s.groups);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const activeBotId = useBotHostStore(s => s.activeBotId);
	const activeTarget = useBotHostStore(s => s.activeTarget);
	const dismissedFailedRunIds = useBotHostStore(s => (active ? s.dismissedFailedRunIds : EMPTY_TRUE_MAP));
	const restoreConnection = useBotHostStore(s => s.restoreConnection);
	const syncBackgroundHostObservers = useBotHostStore(s => s.syncBackgroundHostObservers);
	const stopBackgroundHostObservers = useBotHostStore(s => s.stopBackgroundHostObservers);
	const loadBriefings = useBotHostStore(s => s.loadBriefings);
	const loadDeferredApprovals = useBotHostStore(s => s.loadDeferredApprovals);
	const loadHumanRequests = useBotHostStore(s => s.loadHumanRequests);
	const clearActiveUnread = useBotHostStore(s => s.clearActiveUnread);
	const resetBotSession = useBotHostStore(s => s.resetBotSession);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const cancelGroupSession = useBotHostStore(s => s.cancelGroupSession);
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);
	const selectHostTarget = useBotHostStore(s => s.selectHostTarget);
	const navHistory = useBotHostStore(s => s.navHistory);
	const navIndex = useBotHostStore(s => s.navIndex);
	const navigateHistory = useBotHostStore(s => s.navigateHistory);
	const { canGoBack, canGoForward } = useMemo(() => {
		if (navHistory.length === 0 || navIndex < 0) return { canGoBack: false, canGoForward: false };
		const activeKey = resolveActiveHostKey({ hostMode, connection, savedRemoteHosts });
		const isEntryValid = (entry: (typeof navHistory)[number] | undefined): boolean => {
			if (!entry) return false;
			const hostReachable =
				entry.hostKey === "local" ||
				entry.hostKey === "local-docker" ||
				entry.hostKey === activeKey ||
				(entry.hostKey.startsWith("remote:") && savedRemoteHosts.some(h => `remote:${h.id}` === entry.hostKey));
			if (!hostReachable) return false;
			if (entry.hostKey !== activeKey) return true;
			return entry.target.kind === "group"
				? groups.some(g => g.id === entry.target.id)
				: bots.some(b => b.id === entry.target.id);
		};
		let back = false;
		for (let i = navIndex - 1; i >= 0; i -= 1) {
			if (isEntryValid(navHistory[i])) {
				back = true;
				break;
			}
		}
		let forward = false;
		for (let i = navIndex + 1; i < navHistory.length; i += 1) {
			if (isEntryValid(navHistory[i])) {
				forward = true;
				break;
			}
		}
		return { canGoBack: back, canGoForward: forward };
	}, [navHistory, navIndex, hostMode, connection, savedRemoteHosts, groups, bots]);

	const [drawerTab, setDrawerTab] = useState<BotDrawerTab | null>(null);
	const [sideQuestionSeed, setSideQuestionSeed] = useState<string | null>(null);
	const [teammateSplitBotId, setTeammateSplitBotId] = useState<string | null>(null);
	const [activityInitialTab, setActivityInitialTab] = useState<"logs" | undefined>(undefined);
	const [activityLogsNonce, setActivityLogsNonce] = useState(0);
	const [hostSettingsOpen, setHostSettingsOpen] = useState(false);
	const [hostSettingsIntent, setHostSettingsIntent] = useState<HostSettingsIntent | null>(null);
	const [createBotOpen, setCreateBotOpen] = useState(false);
	const [createGroupOpen, setCreateGroupOpen] = useState(false);
	const [confirmReset, setConfirmReset] = useState(false);
	const [resetting, setResetting] = useState(false);
	const [resetError, setResetError] = useState<string | null>(null);
	const resettingRef = useRef(false);
	const resetSeqRef = useRef(0);
	const [pendingSettingsAction, setPendingSettingsAction] = useState<(() => void) | null>(null);
	const [pendingUnsavedSource, setPendingUnsavedSource] = useState<"settings" | "file">("settings");
	const [discardNonce, setDiscardNonce] = useState(0);
	const settingsDirtyRef = useRef(false);
	const computerDirtyRef = useRef(false);
	const [isNarrowOverlay, setIsNarrowOverlay] = useState(() =>
		typeof window !== "undefined" ? window.innerWidth <= 1080 : false,
	);
	const drawerAsideRef = useRef<HTMLElement>(null);
	const previousFocusRef = useRef<HTMLElement | null>(null);
	const wasDrawerOpenRef = useRef(false);

	const runWithUnsavedGuard = useCallback((action: () => void) => {
		if (settingsDirtyRef.current || computerDirtyRef.current) {
			setPendingUnsavedSource(computerDirtyRef.current && !settingsDirtyRef.current ? "file" : "settings");
			setPendingSettingsAction(() => action);
			return;
		}
		action();
	}, []);

	const openDrawer = useCallback(
		(tab: BotDrawerTab | null, focus?: BotDrawerFocus) => {
			const normalizedTab: BotDrawerTab | null = tab === "computer" && !isDockerHost ? "settings" : tab;
			const apply = () => {
				setDrawerTab(normalizedTab);
				if (normalizedTab === null) {
					setSideQuestionSeed(null);
					setTeammateSplitBotId(null);
				}
				if (normalizedTab === "activity") {
					if (focus === "logs") {
						setActivityInitialTab("logs");
						setActivityLogsNonce(n => n + 1);
					} else {
						setActivityInitialTab(undefined);
					}
				}
			};
			if (
				(normalizedTab !== "settings" && settingsDirtyRef.current) ||
				(normalizedTab !== "computer" && computerDirtyRef.current)
			) {
				runWithUnsavedGuard(apply);
				return;
			}
			apply();
		},
		[isDockerHost, runWithUnsavedGuard],
	);

	const initialRestoreRanRef = useRef(false);
	const executiveHydratedKeyRef = useRef<string | null>(null);
	const matchedSavedHostId = useMemo(
		() =>
			hostMode === "remote" && connection?.baseUrl
				? (findMatchingSavedRemoteHost(savedRemoteHosts, connection.baseUrl)?.id ?? null)
				: null,
		[hostMode, connection?.baseUrl, savedRemoteHosts],
	);
	const executiveConnectionKey = `${hostMode}:${hostSessionEpoch}:${matchedSavedHostId ?? connection?.baseUrl ?? "local"}`;

	useEffect(() => {
		const unsubscribe = window.omp?.bots?.onOpenTarget?.(target => {
			const state = useBotHostStore.getState();
			if (target.hostMode) {
				const activeHostKey = resolveActiveHostKey(state);
				const targetHostKey =
					target.hostMode === "local"
						? "local"
						: target.hostMode === "remote" && target.hostId
							? `remote:${target.hostId}`
							: null;
				if (
					(targetHostKey !== null && targetHostKey !== activeHostKey) ||
					(targetHostKey === null && target.hostMode !== state.hostMode)
				) {
					return;
				}
			}
			const alreadySameTarget = state.activeTarget?.kind === target.kind && state.activeTarget?.id === target.id;
			const apply = () => {
				if (!alreadySameTarget) {
					setActiveTarget({ kind: target.kind, id: target.id });
				}
				setDrawerTab(null);
				setSideQuestionSeed(null);
				setTeammateSplitBotId(null);
			};
			if (settingsDirtyRef.current || computerDirtyRef.current) {
				runWithUnsavedGuard(apply);
				return;
			}
			apply();
		});
		return () => {
			unsubscribe?.();
		};
	}, [setActiveTarget, runWithUnsavedGuard]);

	useEffect(() => {
		setAvatarClockPaused(!active);
		return () => setAvatarClockPaused(false);
	}, [active]);

	useEffect(() => {
		if (!connected) {
			executiveHydratedKeyRef.current = null;
			return;
		}
		if (!active) return;
		if (executiveHydratedKeyRef.current === executiveConnectionKey) return;
		executiveHydratedKeyRef.current = executiveConnectionKey;
		void loadBriefings().catch(() => undefined);
		void loadDeferredApprovals().catch(() => undefined);
		void loadHumanRequests().catch(() => undefined);
	}, [active, connected, executiveConnectionKey, loadBriefings, loadDeferredApprovals, loadHumanRequests]);

	useEffect(() => {
		if (!active || typeof window === "undefined") return;
		const onResize = () => setIsNarrowOverlay(window.innerWidth <= 1080);
		onResize();
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [active]);

	useEffect(() => {
		if (!active) return;
		const state = useBotHostStore.getState();
		if (
			!initialRestoreRanRef.current ||
			(state.connectionState === "disconnected" && !state.connecting && !state.connected)
		) {
			initialRestoreRanRef.current = true;
			void restoreConnection().catch(() => undefined);
		}
	}, [active, restoreConnection]);

	useEffect(() => {
		if (!active) {
			stopBackgroundHostObservers();
			return;
		}
		syncBackgroundHostObservers();
		return () => {
			stopBackgroundHostObservers();
		};
	}, [active, syncBackgroundHostObservers, stopBackgroundHostObservers]);

	const lastWakeRosterRefreshRef = useRef(0);
	useEffect(() => {
		if (!active || typeof window === "undefined") return;
		const triggerWakeRefresh = () => {
			const now = Date.now();
			if (now - lastWakeRosterRefreshRef.current < 2_000) return;
			const st = useBotHostStore.getState();
			if (st.hostRostersLoading) return;
			const hasMultiHost =
				st.savedRemoteHosts.length > 0 ||
				Object.keys(st.hostRostersByKey).length > 0 ||
				st.hostMode !== "local" ||
				Boolean(st.dockerStatus?.running);
			if (!hasMultiHost) return;
			lastWakeRosterRefreshRef.current = now;
			void st.loadAllHostRosters().catch(() => undefined);
		};
		const onOnline = () => triggerWakeRefresh();
		const onVisibilityChange = () => {
			if (typeof document !== "undefined" && document.visibilityState === "visible") {
				triggerWakeRefresh();
			}
		};
		window.addEventListener("online", onOnline);
		if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
			document.addEventListener("visibilitychange", onVisibilityChange);
		}
		const offlineProbeTimer = window.setInterval(() => {
			if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
			const st = useBotHostStore.getState();
			if (st.hostRostersLoading) return;
			const activeKey = resolveActiveHostKey(st);
			const offlineHostKeys: string[] = [];
			for (const saved of st.savedRemoteHosts) {
				if (saved.needsRepair) continue;
				const key = `remote:${saved.id}`;
				if (key === activeKey) continue;
				if (st.hostRostersByKey[key]?.status === "offline") {
					offlineHostKeys.push(key);
				}
			}
			if (offlineHostKeys.length === 0) return;
			for (const hostKey of offlineHostKeys) {
				void st.loadAllHostRosters({ hostKey }).catch(() => undefined);
			}
		}, 45_000);
		return () => {
			window.clearInterval(offlineProbeTimer);
			window.removeEventListener("online", onOnline);
			if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
				document.removeEventListener("visibilitychange", onVisibilityChange);
			}
		};
	}, [active]);

	const activeTargetKey = activeTarget ? `${activeTarget.kind}:${activeTarget.id}` : "";
	useEffect(() => {
		if (!active || !activeTargetKey) return;
		if (typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus()) {
			clearActiveUnread();
		}
		const onFocus = () => clearActiveUnread();
		const onVisibilityChange = () => {
			if (!document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus())) {
				clearActiveUnread();
			}
		};
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [active, clearActiveUnread, activeTargetKey]);

	const activeGroup = useMemo(
		() => (activeTarget?.kind === "group" ? (groups.find(g => g.id === activeTarget.id) ?? null) : null),
		[activeTarget, groups],
	);

	const activeBot = useMemo(() => {
		if (activeGroup) return null;
		const id = activeTarget?.kind === "bot" ? activeTarget.id : activeBotId;
		return (id ? bots.find(b => b.id === id) : undefined) ?? bots[0] ?? null;
	}, [activeGroup, activeTarget, activeBotId, bots]);

	const activeGroupMembers = useMemo(
		() => (activeGroup ? bots.filter(b => activeGroup.memberIds.includes(b.id)) : []),
		[activeGroup, bots],
	);

	const activeBotIdResolved = activeBot?.id ?? null;
	const activeAside = useBotHostStore(s => (activeBotIdResolved ? (s.asideByBot[activeBotIdResolved] ?? null) : null));
	const teammateSplitBot = useMemo(
		() => (teammateSplitBotId ? (bots.find(b => b.id === teammateSplitBotId) ?? null) : null),
		[teammateSplitBotId, bots],
	);
	const handleOpenSideQuestion = useCallback(
		(initialQuestion?: string) => {
			if (!activeBot) return;
			const trimmed = initialQuestion?.trim() || "";
			// When auto-submitting via askBotAside, clear seed so the panel draft is not prefilled with the same question.
			setSideQuestionSeed(null);
			openDrawer("aside");
			if (trimmed) {
				void useBotHostStore
					.getState()
					.askBotAside(activeBot.id, trimmed)
					.catch(err => {
						toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
					});
			}
		},
		[activeBot, openDrawer, t],
	);
	const handleInspectTeammate = useCallback(
		(botId: string) => {
			if (activeBot?.id === botId) {
				setTeammateSplitBotId(null);
				setDrawerTab(prev => (prev === "teammate" ? null : prev));
				return;
			}
			setTeammateSplitBotId(botId);
			openDrawer("teammate");
		},
		[activeBot?.id, openDrawer],
	);
	const activeBotRuns = useBotHostStore(
		useShallow(s =>
			active && activeBotIdResolved ? s.runs.filter(r => r.botId === activeBotIdResolved && !r.groupId) : EMPTY_RUNS,
		),
	);
	const activeBotMessages = useBotHostStore(s =>
		active && activeBotIdResolved ? s.messages[activeBotIdResolved] : undefined,
	);
	const activeBotWorkingPhrase = useBotHostStore(s =>
		active && activeBotIdResolved ? s.workingPhrases[activeBotIdResolved] : undefined,
	);
	const pendingRoutineProposalCount = useBotHostStore(s =>
		active && activeBotIdResolved
			? s.routineProposals.filter(p => p.botId === activeBotIdResolved && p.state === "pending").length
			: 0,
	);
	const activeLogErrorCount = useBotHostStore(s => {
		if (!active) return 0;
		if (activeBotIdResolved) return s.unreadLogErrorsByBot[activeBotIdResolved] ?? 0;
		if (activeGroup) {
			let sum = 0;
			for (const id of activeGroup.memberIds) sum += s.unreadLogErrorsByBot[id] ?? 0;
			return sum;
		}
		return 0;
	});
	const autonomyAlertCount = useBotHostStore(s => {
		if (!active) return 0;
		const circuitBroken = s.routines.filter(
			r => r.track && r.track !== "custom" && (r.consecutiveFailures ?? 0) >= 3,
		).length;
		const quarantined = (s.autonomySnapshot?.extensions ?? []).filter(ext => ext.quarantined).length;
		return circuitBroken + quarantined;
	});
	const autonomyRunningCount = useBotHostStore(s => {
		if (!active) return 0;
		const execRoutineIds = new Set<string>();
		for (const r of s.routines) {
			if (r.track && r.track !== "custom") execRoutineIds.add(r.id);
		}
		let count = 0;
		for (const run of s.runs) {
			if (run.state !== "running" && run.state !== "queued") continue;
			if (run.routineId && (run.routineId.startsWith("track:") || execRoutineIds.has(run.routineId))) {
				count += 1;
			}
		}
		return count;
	});

	const routines = useBotHostStore(s => (active ? s.routines : EMPTY_ROUTINES));
	const activeBotWorking = useMemo(() => {
		if (!activeBot) return false;
		return (
			activeBot.status === "provisioning" ||
			activeBotRuns.some(
				run => (run.state === "running" || run.state === "queued") && !isSilentBackgroundBotRun(run, routines),
			)
		);
	}, [activeBot, activeBotRuns, routines]);

	const activeBotHasError = useMemo(() => {
		if (!activeBot) return false;
		if (activeBot.status === "error") return true;
		const botRuns = activeBotRuns
			.filter(run => run.state !== "skipped_overlap" && !isSilentBackgroundFailureRun(run, routines))
			.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
		const latest = botRuns[0];
		if (latest?.state !== "failed" || dismissedFailedRunIds[latest.id]) return false;
		const msgs = activeBotMessages ?? [];
		let lastAssistant: BotMessage | undefined;
		for (let i = msgs.length - 1; i >= 0; i -= 1) {
			const m = msgs[i];
			if (m && m.role === "assistant" && m.runId !== latest.id) {
				lastAssistant = m;
				break;
			}
		}
		if (lastAssistant && lastAssistant.createdAt > (latest.endedAt ?? latest.createdAt)) return false;
		return true;
	}, [activeBot, activeBotRuns, activeBotMessages, dismissedFailedRunIds, routines]);

	const openHostSettings = useCallback((intent: HostSettingsIntent = "overview") => {
		setHostSettingsIntent(intent);
		setHostSettingsOpen(true);
	}, []);

	const closeHostSettings = useCallback(() => {
		setHostSettingsOpen(false);
		setHostSettingsIntent(null);
	}, []);

	const localHostDisplayLabel = localHostProfile.name.trim() || t("bots.mode.local");

	const prevHostKeyRef = useRef<string>(executiveConnectionKey);
	useEffect(() => {
		if (prevHostKeyRef.current === executiveConnectionKey) return;
		prevHostKeyRef.current = executiveConnectionKey;
		setSideQuestionSeed(null);
		setTeammateSplitBotId(null);
	}, [executiveConnectionKey]);

	useEffect(() => {
		if (teammateSplitBotId && activeBot?.id === teammateSplitBotId) {
			setTeammateSplitBotId(null);
			setDrawerTab(prev => (prev === "teammate" ? null : prev));
		}
	}, [activeBot?.id, teammateSplitBotId]);

	const currentBotScopeKey = `${executiveConnectionKey}:${activeBot?.id ?? ""}`;
	const prevBotScopeRef = useRef<string>(currentBotScopeKey);
	useEffect(() => {
		if (prevBotScopeRef.current === currentBotScopeKey) return;
		prevBotScopeRef.current = currentBotScopeKey;
		resetSeqRef.current += 1;
		resettingRef.current = false;
		setResetting(false);
		setResetError(null);
		setConfirmReset(false);
		setSideQuestionSeed(null);
	}, [currentBotScopeKey]);

	useEffect(() => {
		if (!active) return;
		if (
			hostMode !== "local" &&
			bots.length === 0 &&
			savedRemoteHosts.length === 0 &&
			connectionState === "disconnected" &&
			!connecting &&
			!connected
		) {
			openHostSettings("overview");
		}
	}, [
		active,
		hostMode,
		bots.length,
		savedRemoteHosts.length,
		connectionState,
		connecting,
		connected,
		openHostSettings,
	]);

	const drawerTabs: Array<{
		id: BotDrawerTab;
		label: string;
		icon: typeof Monitor;
		requiresBot?: boolean;
		badge?: number;
		badgeTone?: "accent" | "warning" | "error";
	}> = [
		{ id: "settings", label: t("bots.settings"), icon: Settings },
		{
			id: "routines",
			label: t("bots.routines"),
			icon: CalendarClock,
			requiresBot: true,
			badge: pendingRoutineProposalCount > 0 ? pendingRoutineProposalCount : undefined,
			badgeTone: "warning",
		},
		{
			id: "activity",
			label: t("bots.activity"),
			icon: Activity,
			badge: activeLogErrorCount > 0 ? activeLogErrorCount : undefined,
			badgeTone: "error",
		},
		{
			id: "autonomy",
			label: t("bots.autonomy.tab"),
			icon: Cpu,
			badge:
				autonomyAlertCount > 0 ? autonomyAlertCount : autonomyRunningCount > 0 ? autonomyRunningCount : undefined,
			badgeTone: autonomyAlertCount > 0 ? "error" : "accent",
		},
		...(isDockerHost
			? [
					{
						id: "computer" as const,
						label: t("bots.computer"),
						icon: Monitor,
						requiresBot: true,
					},
				]
			: []),
		...(activeBot && (drawerTab === "aside" || Boolean(activeAside))
			? [
					{
						id: "aside" as const,
						label: t("bots.aside.tab"),
						icon: MessageCircleQuestion,
						requiresBot: true,
					},
				]
			: []),
		...(teammateSplitBot
			? [
					{
						id: "teammate" as const,
						label: teammateSplitBot.name,
						icon: PanelRightOpen,
					},
				]
			: []),
	];
	const visibleDrawerTabs = activeGroup ? drawerTabs.filter(tab => !tab.requiresBot) : drawerTabs;

	const effectiveDrawerTab: BotDrawerTab | null = useMemo(() => {
		if (!drawerTab) return null;
		if (!activeBot && (drawerTab === "computer" || drawerTab === "routines" || drawerTab === "aside")) {
			return "settings";
		}
		if (drawerTab === "teammate" && !teammateSplitBot) {
			return null;
		}
		if (drawerTab === "computer" && !isDockerHost) {
			return "settings";
		}
		return drawerTab;
	}, [drawerTab, activeBot, isDockerHost, teammateSplitBot]);

	const drawerOpen = Boolean(effectiveDrawerTab);
	const { mounted: drawerMounted } = useOverlayPresence(drawerOpen);
	const lastDrawerTabRef = useRef<BotDrawerTab>("settings");
	if (effectiveDrawerTab) lastDrawerTabRef.current = effectiveDrawerTab;
	const renderedDrawerTab = effectiveDrawerTab ?? lastDrawerTabRef.current;

	const handleConfirmResetSession = async () => {
		if (!activeBot || resettingRef.current) return;
		const seq = ++resetSeqRef.current;
		resettingRef.current = true;
		setResetting(true);
		setResetError(null);
		try {
			await resetBotSession(activeBot.id);
			if (seq !== resetSeqRef.current) return;
			setConfirmReset(false);
		} catch (err) {
			if (seq !== resetSeqRef.current) return;
			setResetError(botErrorMessage(err));
		} finally {
			if (seq === resetSeqRef.current) {
				resettingRef.current = false;
				setResetting(false);
			}
		}
	};

	const lastNavTriggerRef = useRef<{ dir: -1 | 1; at: number }>({ dir: -1, at: 0 });
	const handleNavigateHistory = useCallback(
		(direction: -1 | 1) => {
			const now = Date.now();
			if (lastNavTriggerRef.current.dir === direction && now - lastNavTriggerRef.current.at < 100) {
				return;
			}
			lastNavTriggerRef.current = { dir: direction, at: now };
			const run = () => {
				void navigateHistory(direction).catch(err => {
					toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
				});
			};
			if (settingsDirtyRef.current || computerDirtyRef.current) {
				runWithUnsavedGuard(run);
				return;
			}
			run();
		},
		[navigateHistory, runWithUnsavedGuard, t],
	);

	// Bots-scoped keyboard shortcuts: Esc chain (close drawer -> stop active run), Cmd/Ctrl+K search,
	// and browser-style cross-host/cross-bot back/forward (Cmd+[/], Alt+Left/Right, mouse side buttons, macOS swipe).
	// Read `runs` lazily from store state so run progress updates never rebind the global keydown listener (#28).
	useEffect(() => {
		if (!active) return;
		const isEditableElement = (target: EventTarget | null): boolean => {
			if (!(target instanceof HTMLElement)) return false;
			const tag = target.tagName;
			return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.repeat || isImeKeyEvent(event)) return;
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.shiftKey && !event.altKey) {
				if (document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				window.dispatchEvent(new CustomEvent("omp:bots-focus-search"));
				return;
			}
			// Cmd+[ / Cmd+] or Alt+ArrowLeft / Alt+ArrowRight (skip Alt+Arrow while typing in inputs)
			if (!document.querySelector('[role="dialog"]')) {
				const isCmdBracketBack =
					event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "[";
				const isCmdBracketForward =
					event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "]";
				const isAltArrowBack =
					event.altKey &&
					!event.metaKey &&
					!event.ctrlKey &&
					!event.shiftKey &&
					event.key === "ArrowLeft" &&
					!isEditableElement(event.target);
				const isAltArrowForward =
					event.altKey &&
					!event.metaKey &&
					!event.ctrlKey &&
					!event.shiftKey &&
					event.key === "ArrowRight" &&
					!isEditableElement(event.target);
				if (isCmdBracketBack || isAltArrowBack) {
					event.preventDefault();
					handleNavigateHistory(-1);
					return;
				}
				if (isCmdBracketForward || isAltArrowForward) {
					event.preventDefault();
					handleNavigateHistory(1);
					return;
				}
			}
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector('[role="dialog"]')) return;
			if (effectiveDrawerTab) {
				event.preventDefault();
				openDrawer(null);
				return;
			}
			const latestState = useBotHostStore.getState();
			const latestRuns = latestState.runs;
			const runningSession = activeGroup
				? (latestState.groupSessions.find(s => {
						if (s.groupId !== activeGroup.id || s.status !== "running") return false;
						const originRun = s.originRunId ? latestRuns.find(r => r.id === s.originRunId) : undefined;
						return !(originRun && isSilentBackgroundBotRun(originRun, latestState.routines));
					}) ?? null)
				: null;
			const runningForTarget = activeGroup
				? latestRuns.filter(
						r =>
							r.groupId === activeGroup.id &&
							(r.state === "running" || r.state === "queued") &&
							!isSilentBackgroundBotRun(r, latestState.routines),
					)
				: activeBot
					? (() => {
							const botRunning = latestRuns.filter(
								r =>
									r.botId === activeBot.id &&
									!r.groupId &&
									r.state === "running" &&
									!isSilentBackgroundBotRun(r, latestState.routines),
							);
							if (botRunning.length > 0) return botRunning;
							const botQueued = latestRuns
								.filter(
									r =>
										r.botId === activeBot.id &&
										!r.groupId &&
										r.state === "queued" &&
										!isSilentBackgroundBotRun(r, latestState.routines),
								)
								.sort((a, b) => a.createdAt - b.createdAt);
							return botQueued.length > 0 ? [botQueued[0]] : [];
						})()
					: [];
			if (runningSession || runningForTarget.length > 0) {
				event.preventDefault();
				if (runningSession) {
					void cancelGroupSession(runningSession.id).catch(err => {
						toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
					});
				}
				for (const run of runningForTarget) {
					void cancelRun(run.id).catch(err => {
						toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
					});
				}
			}
		};
		const onMouseUp = (event: MouseEvent) => {
			// On Windows/Linux Electron emits app-command -> onNavigateHistory for Mouse 4/5;
			// avoid double-stepping by letting onNavigateHistory handle non-macOS side buttons.
			if (window.omp?.platform && window.omp.platform !== "darwin") return;
			if (document.querySelector('[role="dialog"]')) return;
			if (event.button === 3) {
				event.preventDefault();
				handleNavigateHistory(-1);
			} else if (event.button === 4) {
				event.preventDefault();
				handleNavigateHistory(1);
			}
		};
		const unsubNativeHistory = window.omp?.windowChrome?.onNavigateHistory?.(direction => {
			if (document.querySelector('[role="dialog"]')) return;
			handleNavigateHistory(direction);
		});
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("mouseup", onMouseUp);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("mouseup", onMouseUp);
			unsubNativeHistory?.();
		};
	}, [
		active,
		effectiveDrawerTab,
		activeGroup,
		activeBot,
		cancelRun,
		cancelGroupSession,
		openDrawer,
		handleNavigateHistory,
		t,
	]);

	const overlayActive = active && drawerOpen && isNarrowOverlay;
	useEffect(() => {
		const container = drawerAsideRef.current;
		if (!overlayActive) {
			if (wasDrawerOpenRef.current && !drawerOpen && previousFocusRef.current?.isConnected) {
				previousFocusRef.current.focus();
			}
			if (!drawerOpen) {
				previousFocusRef.current = null;
				wasDrawerOpenRef.current = false;
			}
			return;
		}
		wasDrawerOpenRef.current = true;
		if (!previousFocusRef.current) {
			previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		}
		const unregister = registerDialogLayer(container);
		const firstFocusable = container?.querySelector<HTMLElement>(DIALOG_FOCUSABLE);
		(firstFocusable ?? container)?.focus();
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event)) return;
			if (!isTopmostDialog(container)) return;
			if (event.key === "Escape") {
				if (event.defaultPrevented) return;
				event.preventDefault();
				event.stopPropagation();
				openDrawer(null);
				return;
			}
			if (event.key === "Tab") {
				trapDialogTab(event, container);
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			unregister();
		};
	}, [overlayActive, drawerOpen, openDrawer]);

	return (
		<BotWorkspaceActiveContext.Provider value={active}>
			<MarkdownDisableLocalPathsProvider disabled={hostMode !== "local"}>
				<div
					data-bots-overlay={active ? "" : undefined}
					className="omp-bot-shell flex h-full w-full flex-col overflow-hidden"
				>
					{/* Single Unified macOS Chrome Header */}
					<header className="omp-bot-header drag-region flex h-12 shrink-0 items-center justify-between gap-3 pl-[calc(var(--omp-caption-left,12px)+12px)] pr-[calc(var(--omp-caption-right,12px)+12px)]">
						<div className="no-drag flex min-w-0 items-center gap-2.5">
							<button
								type="button"
								onClick={() => runWithUnsavedGuard(closeBots)}
								title={t("bots.backToCode")}
								className="omp-bot-row inline-flex shrink-0 items-center gap-1.5 px-2.5 py-1 text-omp-xs font-medium text-(--omp-muted) hover:text-(--omp-text)"
							>
								<ArrowLeft size={14} className="shrink-0" />
								<span className="hidden xl:inline">{t("bots.backToCode")}</span>
							</button>

							<div className="flex shrink-0 items-center gap-0.5">
								<button
									type="button"
									data-bot-nav-back=""
									disabled={!canGoBack}
									onClick={() => handleNavigateHistory(-1)}
									aria-label={t("bots.nav.back")}
									title={t("bots.nav.back")}
									className="omp-bot-row omp-pressable flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-30"
								>
									<ChevronLeft size={14} />
								</button>
								<button
									type="button"
									data-bot-nav-forward=""
									disabled={!canGoForward}
									onClick={() => handleNavigateHistory(1)}
									aria-label={t("bots.nav.forward")}
									title={t("bots.nav.forward")}
									className="omp-bot-row omp-pressable flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-30"
								>
									<ChevronRight size={14} />
								</button>
							</div>

							<div className="h-4 w-px bg-(--omp-border-muted)" />

							{activeGroup ? (
								<div className="flex min-w-0 items-center gap-2.5">
									<RoomAvatar members={activeGroupMembers} size={28} />
									<span className="truncate text-omp-sm font-semibold text-(--omp-text)">
										{activeGroup.name}
									</span>
									<button
										type="button"
										onClick={() => openDrawer("settings")}
										title={t("bots.settings")}
										className="hidden items-center gap-1 rounded-full bg-(--omp-selected-bg) px-2 py-0.5 text-omp-xxs text-(--omp-muted) transition-colors hover:text-(--omp-text) sm:inline-flex"
									>
										<Users size={11} />
										{activeGroupMembers.length}
									</button>
								</div>
							) : activeBot ? (
								<div className="flex min-w-0 items-center gap-2.5">
									<BotAvatar
										botId={activeBot.id}
										color={activeBot.avatarColor}
										interactive={false}
										shape={activeBot.avatarShape}
										size={28}
										state={activeBotWorking ? "working" : activeBotHasError ? "error" : "idle"}
										still={!activeBotWorking}
									/>
									<span className="truncate text-omp-sm font-semibold text-(--omp-text)">
										{activeBot.name}
									</span>
									<button
										type="button"
										onClick={() => openDrawer("settings")}
										className="hidden truncate rounded-md px-1.5 py-0.5 text-omp-xs text-(--omp-dim) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) md:inline"
										title={activeBot.model || t("bots.modelDefault")}
									>
										{activeBotWorking
											? (displayPrefs.showToolSteps ? activeBotWorkingPhrase : undefined) ||
												t("bots.thinking")
											: activeBot.role
												? activeBot.model
													? `${activeBot.role} · ${activeBot.model}`
													: activeBot.role
												: activeBot.model || t("bots.modelDefault")}
									</button>
								</div>
							) : (
								<div className="flex items-center gap-2">
									<BotBrandLogo size={18} className="text-(--omp-accent)" />
									<h1 className="text-omp-sm font-semibold text-(--omp-text)">{t("bots.title")}</h1>
								</div>
							)}
						</div>

						<div className="no-drag flex shrink-0 items-center gap-2">
							<button
								type="button"
								onClick={() => openHostSettings("overview")}
								title={t("bots.hostSettings")}
								className="rounded-full transition-opacity hover:opacity-85"
							>
								<BotConnectionBadge />
							</button>

							{activeBot && (
								<button
									type="button"
									disabled={resetting}
									onClick={() => {
										setResetError(null);
										setConfirmReset(true);
									}}
									aria-label={t("bots.resetConversation")}
									title={t("bots.resetConversation")}
									className="omp-bot-row omp-pressable flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
								>
									<RotateCcw size={14} />
								</button>
							)}

							<button
								type="button"
								data-bot-drawer-toggle=""
								aria-label={t("bots.settings")}
								title={t("bots.settings")}
								aria-pressed={drawerOpen}
								onClick={() => openDrawer(drawerOpen ? null : "settings")}
								className={cx(
									"omp-bot-row omp-pressable relative flex size-7 items-center justify-center transition-colors",
									drawerOpen
										? "bg-(--omp-selected-bg) text-(--omp-text)"
										: "text-(--omp-muted) hover:text-(--omp-text)",
								)}
							>
								<Settings size={14} />
								{!drawerOpen &&
									(activeLogErrorCount > 0 ||
										pendingRoutineProposalCount > 0 ||
										autonomyAlertCount > 0 ||
										autonomyRunningCount > 0) && (
										<span
											aria-hidden="true"
											className={cx(
												"absolute top-1 right-1 size-1.5 rounded-full ring-2 ring-(--omp-bg-primary)",
												activeLogErrorCount > 0 || autonomyAlertCount > 0
													? "bg-(--omp-error)"
													: pendingRoutineProposalCount > 0
														? "bg-(--omp-warning)"
														: "bg-(--omp-accent)",
											)}
										/>
									)}
							</button>
						</div>
					</header>

					<BotConnectionBanner onOpenSettings={() => openHostSettings("overview")} />

					{hostSafeMode?.active && (
						<div className="shrink-0 border-b border-(--omp-warning)/30 px-4 py-2 sm:px-6">
							<BotSafeModeBanner
								info={hostSafeMode}
								upgrading={remoteUpgradingHostId !== null}
								onUpgrade={() => {
									void upgradeRemoteHost(matchedSavedHostId ?? undefined)
										.then(res => {
											if (res.ok) {
												toast({
													variant: "success",
													title: t("bots.safeMode.badge"),
													message: res.message,
												});
											} else if (res.status === "needs_ssh") {
												if (matchedSavedHostId) openHostSettings({ editSshHostId: matchedSavedHostId });
												else openHostSettings("overview");
											} else if (res.status !== "cancelled") {
												toast({ variant: "error", title: t("bots.actionFailed"), message: res.message });
											}
										})
										.catch(err => {
											toast({
												variant: "error",
												title: t("bots.actionFailed"),
												message: botErrorMessage(err),
											});
										});
								}}
							/>
						</div>
					)}

					{/* 3-Column Body */}
					<div className="relative flex min-h-0 flex-1 overflow-hidden">
						<BotRosterSidebar
							onOpenCreateBot={() => setCreateBotOpen(true)}
							onOpenCreateGroup={() => setCreateGroupOpen(true)}
							onOpenSettings={() => openHostSettings("overview")}
							onOpenAddRemoteHost={() => openHostSettings("add-remote")}
							onOpenSyncLocalBots={() => openHostSettings("sync-local")}
							onOpenEditHostSsh={host => openHostSettings({ editSshHostId: host.id })}
							onSelectHostTarget={(targetHostKey, target) => {
								const apply = () => {
									void selectHostTarget(targetHostKey, target).catch(err => {
										toast({
											variant: "error",
											title: t("bots.actionFailed"),
											message: botErrorMessage(err),
										});
									});
								};
								if (settingsDirtyRef.current || computerDirtyRef.current) {
									runWithUnsavedGuard(apply);
									return;
								}
								apply();
							}}
							onSelectTarget={target => {
								const resolvedActiveTarget = activeGroup
									? ({ kind: "group", id: activeGroup.id } as const)
									: activeBot
										? ({ kind: "bot", id: activeBot.id } as const)
										: null;
								const sameTarget =
									resolvedActiveTarget?.kind === target.kind && resolvedActiveTarget.id === target.id;
								if (sameTarget) {
									setActiveTarget(target);
									return;
								}
								if (settingsDirtyRef.current || computerDirtyRef.current) {
									runWithUnsavedGuard(() => setActiveTarget(target));
									return;
								}
								setActiveTarget(target);
							}}
							onJumpToMessage={(target, runId, messageId) => {
								const resolvedActiveTarget = activeGroup
									? ({ kind: "group", id: activeGroup.id } as const)
									: activeBot
										? ({ kind: "bot", id: activeBot.id } as const)
										: null;
								const sameTarget =
									resolvedActiveTarget?.kind === target.kind && resolvedActiveTarget.id === target.id;
								const apply = () => useBotHostStore.getState().requestJumpToRun(target, runId, messageId);
								if (!sameTarget && (settingsDirtyRef.current || computerDirtyRef.current)) {
									runWithUnsavedGuard(apply);
									return;
								}
								apply();
							}}
							onEditTarget={target => {
								const resolvedActiveTarget = activeGroup
									? ({ kind: "group", id: activeGroup.id } as const)
									: activeBot
										? ({ kind: "bot", id: activeBot.id } as const)
										: null;
								const sameTarget =
									resolvedActiveTarget?.kind === target.kind && resolvedActiveTarget.id === target.id;
								const apply = () => {
									setActiveTarget(target);
									setDrawerTab("settings");
								};
								if (
									(!sameTarget && (settingsDirtyRef.current || computerDirtyRef.current)) ||
									(sameTarget && computerDirtyRef.current)
								) {
									runWithUnsavedGuard(apply);
									return;
								}
								apply();
							}}
						/>

						{/* Center conversation workspace */}
						<main className="flex min-w-0 flex-1 flex-col overflow-hidden">
							{(connecting || (!restoreAttempted && hostMode === "local" && !connected && hostError === null)) &&
							bots.length === 0 ? (
								<div className="flex flex-1 flex-col items-center justify-center gap-3 text-omp-xs text-(--omp-muted)">
									<Spinner size="md" />
									<span>{t("bots.connection.connecting")}</span>
									{hostMode !== "local" && (
										<div className="mt-1 flex flex-wrap items-center justify-center gap-2">
											<Button size="sm" variant="secondary" onClick={() => openHostSettings("overview")}>
												<Settings size={12} className="mr-1.5" />
												{t("bots.hostSettings")}
											</Button>
											<Button
												size="sm"
												variant="ghost"
												onClick={() =>
													void switchHostMode("local").catch(err => {
														toast({
															variant: "error",
															title: t("bots.actionFailed"),
															message: botErrorMessage(err),
														});
													})
												}
											>
												{localHostDisplayLabel}
											</Button>
										</div>
									)}
								</div>
							) : activeGroup ? (
								<GroupChatPanel
									key={`${executiveConnectionKey}:group:${activeGroup.id}`}
									group={activeGroup}
									onOpenDrawer={openDrawer}
									onSelectBot={id => runWithUnsavedGuard(() => setActiveTarget({ kind: "bot", id }))}
									onInspectTeammate={handleInspectTeammate}
								/>
							) : activeBot ? (
								<BotChatPanel
									key={`${executiveConnectionKey}:bot:${activeBot.id}`}
									bot={activeBot}
									onOpenDrawer={openDrawer}
									onOpenSideQuestion={handleOpenSideQuestion}
									onInspectTeammate={handleInspectTeammate}
									onSelectBot={id => {
										if (activeBot.id === id) {
											setActiveTarget({ kind: "bot", id });
											return;
										}
										runWithUnsavedGuard(() => setActiveTarget({ kind: "bot", id }));
									}}
									onSelectGroup={id => {
										runWithUnsavedGuard(() => setActiveTarget({ kind: "group", id }));
									}}
								/>
							) : (
								<div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
									<BotBrandLogo size={56} tile />
									<h2 className="mt-4 text-omp-xl font-semibold text-(--omp-text)">{t("bots.title")}</h2>
									<p className="mt-1.5 max-w-md text-omp-sm text-(--omp-muted)">
										{hostMode === "local" ? t("bots.empty") : t("bots.connectBody")}
									</p>
									<div className="mt-5 flex flex-wrap items-center justify-center gap-2">
										{hostMode === "local" || connectionState === "connected" || connected ? (
											<Button variant="primary" onClick={() => setCreateBotOpen(true)}>
												<Plus size={14} className="mr-1.5" />
												{t("bots.create")}
											</Button>
										) : (
											<Button
												variant="primary"
												onClick={() =>
													void switchHostMode("local").catch(err => {
														toast({
															variant: "error",
															title: t("bots.actionFailed"),
															message: botErrorMessage(err),
														});
													})
												}
											>
												{localHostDisplayLabel}
											</Button>
										)}
										<Button variant="secondary" onClick={() => openHostSettings("overview")}>
											<Settings size={14} className="mr-1.5" />
											{t("bots.hostSettings")}
										</Button>
									</div>
								</div>
							)}
						</main>

						{/* Click-outside backdrop when inspector drawer overlays chat on narrow viewports */}
						{drawerOpen && (
							<div
								aria-hidden="true"
								onClick={() => openDrawer(null)}
								className="hidden max-[1080px]:block absolute inset-0 z-20 bg-(--omp-overlay-bg)"
							/>
						)}

						{/* Right Inspector / Control Drawer */}
						<aside
							ref={drawerAsideRef}
							role={overlayActive ? "dialog" : undefined}
							aria-modal={overlayActive ? true : undefined}
							tabIndex={overlayActive ? -1 : undefined}
							data-bot-inspector-drawer=""
							aria-label={t("bots.inspectorLabel")}
							aria-hidden={!drawerOpen}
							data-open={drawerOpen ? "true" : "false"}
							inert={!drawerOpen || undefined}
							className="omp-bot-drawer-shell flex h-full shrink-0 flex-col"
						>
							{drawerMounted && (
								<div className="omp-bot-drawer flex h-full w-[min(360px,100vw)] min-w-0 flex-col xl:w-[400px]">
									<div className="flex items-center justify-between gap-2 border-b border-(--omp-border-muted) px-3 py-2">
										<div
											data-bot-drawer-tabs=""
											className="omp-segmented relative flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
										>
											<Glide
												activeKey={renderedDrawerTab}
												selector='[aria-pressed="true"]'
												variant="thumb"
											/>
											{visibleDrawerTabs.map(tab => {
												const Icon = tab.icon;
												const disabled = Boolean(tab.requiresBot && !activeBot);
												const isCurrent = renderedDrawerTab === tab.id;
												return (
													<button
														key={tab.id}
														type="button"
														aria-label={tab.label}
														title={tab.label}
														disabled={disabled}
														aria-pressed={isCurrent}
														onClick={() => openDrawer(tab.id)}
														className={cx(
															"relative z-1 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[8px] px-2 py-1 text-omp-xxs font-medium transition-colors duration-150 ease-out",
															isCurrent
																? "text-(--omp-text)"
																: "text-(--omp-muted) hover:text-(--omp-text)",
															disabled && "cursor-not-allowed opacity-40",
														)}
													>
														<Icon size={12} className="shrink-0" />
														<span>{tab.label}</span>
														{tab.badge !== undefined && (
															<span
																className={cx(
																	"ml-0.5 rounded-full px-1 text-omp-xxs font-semibold tabular-nums",
																	tab.badgeTone === "error"
																		? "bg-(--omp-btn-danger-bg) text-(--omp-btn-danger-text)"
																		: tab.badgeTone === "accent"
																			? "bg-(--omp-accent-dim) text-(--omp-accent)"
																			: "bg-(--omp-warning-dim) text-(--omp-warning)",
																)}
															>
																{tab.badge > 99 ? "99+" : tab.badge}
															</span>
														)}
													</button>
												);
											})}
										</div>
										<button
											type="button"
											aria-label={t("common.close")}
											onClick={() => {
												if (effectiveDrawerTab === "aside" && activeBot) {
													clearBotAside(activeBot.id);
												}
												openDrawer(null);
											}}
											className="omp-bot-row omp-pressable shrink-0 p-1 text-(--omp-muted) hover:text-(--omp-text)"
										>
											<X size={14} />
										</button>
									</div>

									<div
										key={`${executiveConnectionKey}:${renderedDrawerTab}`}
										className="flex min-h-0 flex-1 flex-col overflow-hidden"
									>
										{renderedDrawerTab === "aside" && activeBot ? (
											<BotSideQuestionPanel
												key={`${executiveConnectionKey}:aside:${activeBot.id}`}
												bot={activeBot}
												initialQuestion={sideQuestionSeed}
												onClose={() => openDrawer(null)}
											/>
										) : renderedDrawerTab === "teammate" && teammateSplitBot ? (
											<BotTeammateSplitPanel
												key={`${executiveConnectionKey}:teammate:${teammateSplitBot.id}`}
												bot={teammateSplitBot}
												onOpenInMain={id => {
													setTeammateSplitBotId(null);
													openDrawer(null);
													runWithUnsavedGuard(() => setActiveTarget({ kind: "bot", id }));
												}}
											/>
										) : renderedDrawerTab === "computer" && activeBot && isDockerHost ? (
											<BotComputerPanel
												key={`${executiveConnectionKey}:${activeBot.id}:${discardNonce}`}
												bot={activeBot}
												onOpenSettings={() => openHostSettings("overview")}
												onDirtyChange={dirty => {
													computerDirtyRef.current = dirty;
												}}
											/>
										) : renderedDrawerTab === "routines" && activeBot ? (
											<RoutinesPanel
												key={`${executiveConnectionKey}:${activeBot.id}`}
												bot={activeBot}
												onClose={() => openDrawer(null)}
											/>
										) : renderedDrawerTab === "activity" ? (
											<BotActivityPanel
												key={`${executiveConnectionKey}:${activeGroup?.id ?? activeBot?.id ?? "all"}`}
												botId={activeBot?.id}
												groupId={activeGroup?.id}
												groupMemberIds={activeGroup?.memberIds}
												initialTab={activityInitialTab}
												initialTabNonce={activityLogsNonce}
												onClose={() => openDrawer(null)}
											/>
										) : renderedDrawerTab === "autonomy" ? (
											<div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
												<BotAutonomyMonitor
													key={`${executiveConnectionKey}:${activeBot?.id ?? "all"}`}
													botId={activeBot?.id}
													onClose={() => openDrawer(null)}
												/>
											</div>
										) : (
											<BotSettingsPanel
												key={`${executiveConnectionKey}:${activeGroup?.id ?? activeBot?.id ?? "settings"}:${discardNonce}`}
												activeBot={activeBot}
												activeGroup={activeGroup}
												onOpenHostSettings={() => openHostSettings("overview")}
												onDirtyChange={dirty => {
													settingsDirtyRef.current = dirty;
												}}
											/>
										)}
									</div>
								</div>
							)}
						</aside>
					</div>

					<HostSettingsModal
						open={active && hostSettingsOpen}
						initialIntent={hostSettingsIntent}
						onClose={closeHostSettings}
					/>
					<CreateBotDialog
						key={`${executiveConnectionKey}:create-bot`}
						open={active && createBotOpen}
						onClose={() => setCreateBotOpen(false)}
					/>
					<CreateGroupDialog
						key={`${executiveConnectionKey}:create-group`}
						open={active && createGroupOpen}
						onClose={() => setCreateGroupOpen(false)}
					/>
					<ConfirmDialog
						open={active && pendingSettingsAction !== null}
						title={t("bots.unsavedChangesTitle")}
						message={t(
							pendingUnsavedSource === "file" ? "bots.unsavedFileChangesMessage" : "bots.unsavedSettingsMessage",
						)}
						confirmLabel={t("bots.discardChanges")}
						cancelLabel={t("common.cancel")}
						onCancel={() => setPendingSettingsAction(null)}
						onConfirm={() => {
							const action = pendingSettingsAction;
							setPendingSettingsAction(null);
							settingsDirtyRef.current = false;
							computerDirtyRef.current = false;
							setDiscardNonce(n => n + 1);
							action?.();
						}}
					/>
					<ConfirmDialog
						open={active && confirmReset && Boolean(activeBot)}
						title={t("bots.resetConversation")}
						message={t("bots.resetConversationHint")}
						warning={
							resetError ? (
								<span role="alert" data-bot-action-error="" className="text-(--omp-error)">
									{resetError}
								</span>
							) : undefined
						}
						confirmLabel={t("bots.resetConfirm")}
						busy={resetting}
						allowCancelWhileBusy
						onCancel={() => {
							resetSeqRef.current += 1;
							resettingRef.current = false;
							setResetting(false);
							setResetError(null);
							setConfirmReset(false);
						}}
						onConfirm={() => void handleConfirmResetSession()}
					/>
				</div>
			</MarkdownDisableLocalPathsProvider>
		</BotWorkspaceActiveContext.Provider>
	);
}
