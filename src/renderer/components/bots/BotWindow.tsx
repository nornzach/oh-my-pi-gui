import { Activity, ArrowLeft, CalendarClock, Monitor, Plus, RotateCcw, Settings, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { useUiStore } from "../../stores/ui";
import { Button, Spinner } from "../common";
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
	const restoreConnection = useBotHostStore(s => s.restoreConnection);
	const resetBotSession = useBotHostStore(s => s.resetBotSession);

	const [drawerTab, setDrawerTab] = useState<BotDrawerTab | null>(null);
	const [createBotOpen, setCreateBotOpen] = useState(false);
	const [createGroupOpen, setCreateGroupOpen] = useState(false);
	const [confirmReset, setConfirmReset] = useState(false);
	const [resetting, setResetting] = useState(false);

	useEffect(() => {
		void restoreConnection();
	}, [restoreConnection]);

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

	const handleResetSession = async () => {
		if (!activeBot) return;
		if (!confirmReset) {
			setConfirmReset(true);
			return;
		}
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
							<span className="hidden items-center gap-1 rounded-full bg-(--omp-selected-bg) px-2 py-0.5 text-omp-xxs text-(--omp-muted) sm:inline-flex">
								<Users size={11} />
								{activeGroupMembers.length}
							</span>
						</div>
					) : activeBot ? (
						<div className="flex min-w-0 items-center gap-2.5">
							<BotAvatar
								botId={activeBot.id}
								color={activeBot.avatarColor}
								interactive={false}
								shape={activeBot.avatarShape}
								size={28}
								state={activeBotWorking ? "working" : activeBot.status === "error" ? "error" : "idle"}
								still={!activeBotWorking}
							/>
							<span className="truncate text-omp-sm font-semibold text-(--omp-text)">{activeBot.name}</span>
							<span
								className="hidden truncate text-omp-xs text-(--omp-dim) md:inline"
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
							</span>
						</div>
					) : (
						<div className="flex items-center gap-2">
							<BotBrandLogo size={18} className="text-(--omp-accent)" />
							<h1 className="text-omp-sm font-semibold text-(--omp-text)">{t("bots.title")}</h1>
						</div>
					)}
				</div>

				<div className="no-drag flex items-center gap-2">
					<BotConnectionBadge />

					{activeBot &&
						(confirmReset ? (
							<Button
								size="sm"
								variant="danger"
								disabled={resetting}
								onClick={() => void handleResetSession()}
								onBlur={() => setConfirmReset(false)}
								aria-label={t("bots.resetConfirm")}
								title={t("bots.resetConversation")}
							>
								<RotateCcw size={13} className="mr-1" />
								<span>{t("bots.resetConfirm")}</span>
							</Button>
						) : (
							<button
								type="button"
								disabled={resetting}
								onClick={() => void handleResetSession()}
								aria-label={t("bots.resetConversation")}
								title={t("bots.resetConversation")}
								className="omp-bot-row omp-pressable flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
							>
								<RotateCcw size={14} />
							</button>
						))}

					<div className="omp-segmented omp-bot-surface-subtle relative flex items-center gap-0.5 p-0.5">
						<Glide activeKey={effectiveDrawerTab} selector='[aria-pressed="true"]' variant="thumb" />
						{drawerTabs.map(tab => {
							const Icon = tab.icon;
							const disabled = Boolean(tab.requiresBot && !activeBot);
							const active = effectiveDrawerTab === tab.id;
							return (
								<button
									key={tab.id}
									type="button"
									aria-label={tab.label}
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

			<BotConnectionBanner />

			{/* 3-Column Body */}
			<div className="flex min-h-0 flex-1 overflow-hidden">
				<BotRosterSidebar
					onOpenCreateBot={() => setCreateBotOpen(true)}
					onOpenCreateGroup={() => setCreateGroupOpen(true)}
					onOpenSettings={() => setDrawerTab("settings")}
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
						<BotChatPanel key={activeBot.id} bot={activeBot} />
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
										botId={activeBot?.id}
										groupId={activeGroup?.id}
										groupMemberIds={activeGroup?.memberIds}
									/>
								) : (
									<BotSettingsPanel activeBot={activeBot} activeGroup={activeGroup} />
								)}
							</div>
						</div>
					)}
				</aside>
			</div>

			<CreateBotDialog open={createBotOpen} onClose={() => setCreateBotOpen(false)} />
			<CreateGroupDialog open={createGroupOpen} onClose={() => setCreateGroupOpen(false)} />
		</div>
	);
}
