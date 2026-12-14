import { Activity, ArrowLeft, CalendarClock, Monitor, Plus, RotateCcw, Settings, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { useUiStore } from "../../stores/ui";
import { Button, ConfirmDialog, Spinner } from "../common";
import { Glide } from "../common/Glide";
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";
import { BotBrandLogo } from "./avatar/BotBrandLogo";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotChatPanel, type BotDrawerTab } from "./BotChatPanel";
import { BotComputerPanel } from "./BotComputerPanel";
import { BotConnectionBadge, BotConnectionBanner } from "./BotFeedback";
import { BotRosterSidebar } from "./BotRosterSidebar";
import { BotSettingsPanel } from "./BotSettingsPanel";
import { CreateBotDialog } from "./CreateBotDialog";
import { CreateGroupDialog } from "./CreateGroupDialog";
import { GroupChatPanel } from "./GroupChatPanel";
import { RoutinesPanel } from "./RoutinesPanel";

export function BotWindow() {
	const t = useT();
	const closeBots = useUiStore(s => s.closeBots);

	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const connecting = useBotHostStore(s => s.connecting);
	const bots = useBotHostStore(s => s.bots);
	const groups = useBotHostStore(s => s.groups);
	const runs = useBotHostStore(s => s.runs);
	const workingPhrases = useBotHostStore(s => s.workingPhrases);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const activeBotId = useBotHostStore(s => s.activeBotId);
	const activeTarget = useBotHostStore(s => s.activeTarget);
	const messagesByBot = useBotHostStore(s => s.messages);
	const dismissedFailedRunIds = useBotHostStore(s => s.dismissedFailedRunIds);
	const restoreConnection = useBotHostStore(s => s.restoreConnection);
	const clearActiveUnread = useBotHostStore(s => s.clearActiveUnread);
	const resetBotSession = useBotHostStore(s => s.resetBotSession);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);

	const [drawerTab, setDrawerTab] = useState<BotDrawerTab | null>(null);
	const [createBotOpen, setCreateBotOpen] = useState(false);
	const [createGroupOpen, setCreateGroupOpen] = useState(false);
	const [confirmReset, setConfirmReset] = useState(false);
	const [resetting, setResetting] = useState(false);

	useEffect(() => {
		void restoreConnection();
	}, [restoreConnection]);

	const activeTargetKey = activeTarget ? `${activeTarget.kind}:${activeTarget.id}` : "";
	useEffect(() => {
		if (!activeTargetKey) return;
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
	}, [clearActiveUnread, activeTargetKey]);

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

	const activeBotWorking = useMemo(() => {
		if (!activeBot) return false;
		return (
			activeBot.status === "provisioning" || runs.some(run => run.botId === activeBot.id && run.state === "running")
		);
	}, [activeBot, runs]);

	const activeBotHasError = useMemo(() => {
		if (!activeBot) return false;
		if (activeBot.status === "error") return true;
		const botRuns = runs
			.filter(run => run.botId === activeBot.id && !run.groupId && run.state !== "skipped_overlap")
			.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
		const latest = botRuns[0];
		if (latest?.state !== "failed" || dismissedFailedRunIds[latest.id]) return false;
		const msgs = messagesByBot[activeBot.id] ?? [];
		const lastAssistant = [...msgs].reverse().find(m => m.role === "assistant" && m.runId !== latest.id);
		if (lastAssistant && lastAssistant.createdAt > (latest.endedAt ?? latest.createdAt)) return false;
		return true;
	}, [activeBot, runs, messagesByBot, dismissedFailedRunIds]);

	const currentBotId = activeBot?.id;
	useEffect(() => {
		if (currentBotId === undefined) return;
		setConfirmReset(false);
	}, [currentBotId]);

	useEffect(() => {
		if (hostMode !== "local" && bots.length === 0 && connectionState === "disconnected") {
			setDrawerTab("settings");
		}
	}, [hostMode, bots.length, connectionState]);

	const drawerTabs: Array<{ id: BotDrawerTab; label: string; icon: typeof Monitor; requiresBot?: boolean }> = [
		{ id: "computer", label: t("bots.computer"), icon: Monitor, requiresBot: true },
		{ id: "routines", label: t("bots.routines"), icon: CalendarClock, requiresBot: true },
		{ id: "activity", label: t("bots.activity"), icon: Activity },
		{ id: "settings", label: t("bots.settings"), icon: Settings },
	];
	const visibleDrawerTabs = activeGroup ? drawerTabs.filter(tab => !tab.requiresBot) : drawerTabs;

	const effectiveDrawerTab: BotDrawerTab | null = useMemo(() => {
		if (!drawerTab) return null;
		if (!activeBot && (drawerTab === "computer" || drawerTab === "routines")) {
			return "settings";
		}
		return drawerTab;
	}, [drawerTab, activeBot]);

	const drawerOpen = Boolean(effectiveDrawerTab);
	const { mounted: drawerMounted } = useOverlayPresence(drawerOpen);
	const lastDrawerTabRef = useRef<BotDrawerTab>("settings");
	if (effectiveDrawerTab) lastDrawerTabRef.current = effectiveDrawerTab;
	const renderedDrawerTab = effectiveDrawerTab ?? lastDrawerTabRef.current;

	const handleConfirmResetSession = async () => {
		if (!activeBot) return;
		setResetting(true);
		try {
			await resetBotSession(activeBot.id);
			setConfirmReset(false);
		} catch {
			setConfirmReset(false);
		} finally {
			setResetting(false);
		}
	};

	// Bots-scoped keyboard shortcuts: Esc chain (close drawer -> stop active run) & Cmd/Ctrl+K quick focus roster search.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.repeat || isImeKeyEvent(event)) return;
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.shiftKey && !event.altKey) {
				event.preventDefault();
				window.dispatchEvent(new CustomEvent("omp:bots-focus-search"));
				return;
			}
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector('[role="dialog"]')) return;
			if (effectiveDrawerTab) {
				event.preventDefault();
				setDrawerTab(null);
				return;
			}
			const runningForTarget = activeGroup
				? runs.filter(r => r.groupId === activeGroup.id && (r.state === "running" || r.state === "queued"))
				: activeBot
					? runs.filter(r => r.botId === activeBot.id && !r.groupId && r.state === "running")
					: [];
			if (runningForTarget.length > 0) {
				event.preventDefault();
				for (const run of runningForTarget) {
					void cancelRun(run.id).catch(() => undefined);
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [effectiveDrawerTab, activeGroup, activeBot, runs, cancelRun]);

	return (
		<div className="omp-bot-shell flex h-full w-full flex-col overflow-hidden">
			{/* Single Unified macOS Chrome Header */}
			<header className="omp-bot-header drag-region flex h-12 shrink-0 items-center justify-between gap-3 pl-[calc(var(--omp-caption-left,12px)+12px)] pr-[calc(var(--omp-caption-right,12px)+12px)]">
				<div className="no-drag flex min-w-0 items-center gap-2.5">
					<button
						type="button"
						onClick={closeBots}
						className="omp-bot-row inline-flex items-center gap-1.5 px-2.5 py-1 text-omp-xs font-medium text-(--omp-muted) hover:text-(--omp-text)"
					>
						<ArrowLeft size={14} />
						<span className="hidden sm:inline">{t("bots.backToCode")}</span>
					</button>

					<div className="h-4 w-px bg-(--omp-border-muted)" />

					{activeGroup ? (
						<div className="flex min-w-0 items-center gap-2.5">
							<RoomAvatar members={activeGroupMembers} size={28} />
							<span className="truncate text-omp-sm font-semibold text-(--omp-text)">{activeGroup.name}</span>
							<button
								type="button"
								onClick={() => setDrawerTab("settings")}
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
							<span className="truncate text-omp-sm font-semibold text-(--omp-text)">{activeBot.name}</span>
							<button
								type="button"
								onClick={() => setDrawerTab("settings")}
								className="hidden truncate rounded-md px-1.5 py-0.5 text-omp-xs text-(--omp-dim) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) md:inline"
								title={activeBot.model || t("bots.modelDefault")}
							>
								{activeBotWorking
									? (displayPrefs.showToolSteps ? workingPhrases[activeBot.id] : undefined) ||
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
					<BotConnectionBadge />

					{activeBot && (
						<button
							type="button"
							disabled={resetting}
							onClick={() => setConfirmReset(true)}
							aria-label={t("bots.resetConversation")}
							title={t("bots.resetConversation")}
							className="omp-bot-row omp-pressable flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
						>
							<RotateCcw size={14} />
						</button>
					)}

					<div className="omp-segmented relative flex items-center gap-0.5 p-0.5">
						<Glide activeKey={effectiveDrawerTab} selector='[aria-pressed="true"]' variant="thumb" />
						{visibleDrawerTabs.map(tab => {
							const Icon = tab.icon;
							const disabled = Boolean(tab.requiresBot && !activeBot);
							const active = effectiveDrawerTab === tab.id;
							return (
								<button
									key={tab.id}
									type="button"
									aria-label={tab.label}
									title={tab.label}
									disabled={disabled}
									aria-pressed={active}
									onClick={() => setDrawerTab(effectiveDrawerTab === tab.id ? null : tab.id)}
									className={cx(
										"relative z-1 inline-flex items-center gap-1 rounded-[8px] px-2.5 py-1 text-omp-xxs font-medium transition-colors duration-150 ease-out",
										active ? "text-(--omp-text)" : "text-(--omp-muted) hover:text-(--omp-text)",
										disabled && "cursor-not-allowed opacity-40",
									)}
								>
									<Icon size={12} />
									<span className="hidden lg:inline">{tab.label}</span>
								</button>
							);
						})}
					</div>
				</div>
			</header>

			<BotConnectionBanner onOpenSettings={() => setDrawerTab("settings")} />

			{/* 3-Column Body */}
			<div className="relative flex min-h-0 flex-1 overflow-hidden">
				<BotRosterSidebar
					onOpenCreateBot={() => setCreateBotOpen(true)}
					onOpenCreateGroup={() => setCreateGroupOpen(true)}
					onOpenSettings={() => setDrawerTab("settings")}
					onEditTarget={target => {
						setActiveTarget(target);
						setDrawerTab("settings");
					}}
				/>

				{/* Center conversation workspace */}
				<main className="flex min-w-0 flex-1 flex-col overflow-hidden">
					{connecting && bots.length === 0 ? (
						<div className="flex flex-1 flex-col items-center justify-center gap-2 text-omp-xs text-(--omp-muted)">
							<Spinner size="md" />
							<span>{t("bots.connection.connecting")}</span>
						</div>
					) : activeGroup ? (
						<GroupChatPanel key={activeGroup.id} group={activeGroup} />
					) : activeBot ? (
						<BotChatPanel key={activeBot.id} bot={activeBot} onOpenDrawer={tab => setDrawerTab(tab)} />
					) : (
						<div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
							<BotBrandLogo size={56} tile />
							<h2 className="mt-4 text-omp-xl font-semibold text-(--omp-text)">{t("bots.title")}</h2>
							<p className="mt-1.5 max-w-md text-omp-sm text-(--omp-muted)">
								{hostMode === "local" ? t("bots.empty") : t("bots.connectBody")}
							</p>
							<div className="mt-5 flex flex-wrap items-center justify-center gap-2">
								<Button variant="primary" onClick={() => setCreateBotOpen(true)}>
									<Plus size={14} className="mr-1.5" />
									{t("bots.create")}
								</Button>
								<Button variant="secondary" onClick={() => setDrawerTab("settings")}>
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
						onClick={() => setDrawerTab(null)}
						className="hidden max-[1080px]:block absolute inset-0 z-20 bg-black/25"
					/>
				)}

				{/* Right Inspector / Control Drawer */}
				<aside
					aria-label={t("bots.inspectorLabel")}
					aria-hidden={!drawerOpen}
					data-open={drawerOpen ? "true" : "false"}
					inert={!drawerOpen || undefined}
					className="omp-bot-drawer-shell flex h-full shrink-0 flex-col"
				>
					{drawerMounted && (
						<div className="omp-bot-drawer flex h-full w-[360px] min-w-[360px] flex-col xl:w-[400px] xl:min-w-[400px]">
							<div className="flex items-center justify-between border-b border-(--omp-border-muted) px-4 py-2.5">
								<span className="text-omp-xs font-semibold text-(--omp-text)">
									{renderedDrawerTab === "computer"
										? t("bots.computer")
										: renderedDrawerTab === "routines"
											? t("bots.routines")
											: renderedDrawerTab === "activity"
												? t("bots.activity")
												: t("bots.settings")}
								</span>
								<button
									type="button"
									aria-label={t("common.close")}
									onClick={() => setDrawerTab(null)}
									className="omp-bot-row omp-pressable p-1 text-(--omp-muted) hover:text-(--omp-text)"
								>
									<X size={14} />
								</button>
							</div>

							<div
								key={renderedDrawerTab}
								className="omp-surface-enter flex min-h-0 flex-1 flex-col overflow-hidden"
							>
								{renderedDrawerTab === "computer" && activeBot ? (
									<BotComputerPanel
										key={activeBot.id}
										bot={activeBot}
										onOpenSettings={() => setDrawerTab("settings")}
									/>
								) : renderedDrawerTab === "routines" && activeBot ? (
									<RoutinesPanel key={activeBot.id} bot={activeBot} onClose={() => setDrawerTab(null)} />
								) : renderedDrawerTab === "activity" ? (
									<BotActivityPanel
										key={activeGroup?.id ?? activeBot?.id ?? "all"}
										botId={activeBot?.id}
										groupId={activeGroup?.id}
										groupMemberIds={activeGroup?.memberIds}
										onClose={() => setDrawerTab(null)}
									/>
								) : (
									<BotSettingsPanel
										key={activeGroup?.id ?? activeBot?.id ?? "settings"}
										activeBot={activeBot}
										activeGroup={activeGroup}
									/>
								)}
							</div>
						</div>
					)}
				</aside>
			</div>

			<CreateBotDialog open={createBotOpen} onClose={() => setCreateBotOpen(false)} />
			<CreateGroupDialog open={createGroupOpen} onClose={() => setCreateGroupOpen(false)} />
			<ConfirmDialog
				open={confirmReset && Boolean(activeBot)}
				title={t("bots.resetConversation")}
				message={t("bots.resetConversationHint")}
				confirmLabel={t("bots.resetConfirm")}
				busy={resetting}
				onCancel={() => setConfirmReset(false)}
				onConfirm={() => void handleConfirmResetSession()}
			/>
		</div>
	);
}
