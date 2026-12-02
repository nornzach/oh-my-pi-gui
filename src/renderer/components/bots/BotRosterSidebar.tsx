import {
	AlertTriangle,
	ArrowLeftRight,
	ChevronLeft,
	ChevronRight,
	Cloud,
	Container,
	Cpu,
	MessageSquarePlus,
	Plus,
	Search,
	Settings,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { BotApproval, BotComputer, BotHostMode, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { BotAvatar, type BotAvatarState, RoomAvatar } from "./avatar/BotAvatar";
import { BotBrandLogo } from "./avatar/BotBrandLogo";
import { WorkingDots } from "./ToolRunGroup";

export interface BotRosterSidebarProps {
	onOpenCreateBot: () => void;
	onOpenCreateGroup: () => void;
	onOpenSettings: () => void;
}

type AttentionTier = 1 | 2 | 3 | 4 | 5 | 6;

function computeBotAttention(
	bot: BotProfile,
	computer: BotComputer | undefined,
	pendingApprovals: number,
	unreadCount: number,
	activeWorking: boolean,
): { tier: AttentionTier; avatarState: BotAvatarState } {
	if (computer?.controlState === "waiting_human") return { tier: 1, avatarState: "waiting" };
	if (pendingApprovals > 0) return { tier: 2, avatarState: "waiting" };
	if (bot.status === "error") return { tier: 3, avatarState: "error" };
	if (activeWorking || bot.status === "provisioning") {
		return { tier: 4, avatarState: "working" };
	}
	if (unreadCount > 0) return { tier: 5, avatarState: "done" };
	return { tier: 6, avatarState: "idle" };
}

function ModeIcon({ mode }: { mode: BotHostMode }) {
	if (mode === "local-docker") return <Container size={12} className="shrink-0 text-(--omp-accent)" />;
	if (mode === "remote") return <Cloud size={12} className="shrink-0 text-(--omp-accent)" />;
	return <Cpu size={12} className="shrink-0 text-(--omp-success)" />;
}

export function BotRosterSidebar({ onOpenCreateBot, onOpenCreateGroup, onOpenSettings }: BotRosterSidebarProps) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const bots = useBotHostStore(s => s.bots);
	const groups = useBotHostStore(s => s.groups);
	const runs = useBotHostStore(s => s.runs);
	const approvals = useBotHostStore(s => s.approvals);
	const computers = useBotHostStore(s => s.computers);
	const workingPhrases = useBotHostStore(s => s.workingPhrases);
	const unreadCounts = useBotHostStore(s => s.unreadCounts);
	const activeTarget = useBotHostStore(s => s.activeTarget);
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);

	const [collapsed, setCollapsed] = useState(false);
	const [query, setQuery] = useState("");

	const pendingApprovalsByBot = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of approvals as BotApproval[]) {
			if (item.state === "pending") {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
			}
		}
		return counts;
	}, [approvals]);

	const activeRunBotIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of runs) {
			if (run.state === "running") set.add(run.botId);
		}
		return set;
	}, [runs]);

	const botsById = useMemo(() => {
		const map = new Map<string, BotProfile>();
		for (const b of bots) map.set(b.id, b);
		return map;
	}, [bots]);

	const rawChiefBot = useMemo(() => bots.find(b => b.isMain) ?? null, [bots]);
	const chiefBot = useMemo(() => {
		if (!rawChiefBot) return null;
		const needle = query.trim().toLowerCase();
		if (!needle) return rawChiefBot;
		return rawChiefBot.name.toLowerCase().includes(needle) || (rawChiefBot.role ?? "").toLowerCase().includes(needle)
			? rawChiefBot
			: null;
	}, [rawChiefBot, query]);
	const workerBots = useMemo(() => {
		const needle = query.trim().toLowerCase();
		const rest = rawChiefBot ? bots.filter(b => b.id !== rawChiefBot.id) : bots;
		if (!needle) return rest;
		return rest.filter(b => b.name.toLowerCase().includes(needle) || (b.role ?? "").toLowerCase().includes(needle));
	}, [bots, rawChiefBot, query]);

	const filteredGroups = useMemo(() => {
		const needle = query.trim().toLowerCase();
		if (!needle) return groups;
		return groups.filter(g => g.name.toLowerCase().includes(needle) || g.notice.toLowerCase().includes(needle));
	}, [groups, query]);

	const modeLabel =
		hostMode === "local-docker"
			? t("bots.mode.docker")
			: hostMode === "remote"
				? t("bots.mode.remote")
				: t("bots.mode.local");

	const renderBotRow = (bot: BotProfile, isHero = false) => {
		const selected = activeTarget?.kind === "bot" && activeTarget.id === bot.id;
		const unread = unreadCounts[`bot:${bot.id}`] ?? 0;
		const pendingCount = pendingApprovalsByBot.get(bot.id) ?? 0;
		const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
		const { tier, avatarState } = computeBotAttention(bot, computers[bot.id], pendingCount, unread, working);
		const phrase = workingPhrases[bot.id];

		if (collapsed) {
			return (
				<button
					key={bot.id}
					type="button"
					title={`${bot.name}${bot.role ? ` · ${bot.role}` : ""}`}
					aria-label={bot.name}
					aria-current={selected ? "page" : undefined}
					onClick={() => setActiveTarget({ kind: "bot", id: bot.id })}
					className={cx(
						"omp-bot-row relative mx-auto flex size-11 items-center justify-center",
						selected && "omp-bot-row-active",
					)}
				>
					<BotAvatar
						botId={bot.id}
						color={bot.avatarColor}
						interactive={false}
						shape={bot.avatarShape}
						size={32}
						state={avatarState}
						still={!working}
					/>
					{(pendingCount > 0 || unread > 0 || tier <= 3) && (
						<span
							className={cx(
								"absolute top-1.5 right-1.5 size-2 rounded-full",
								tier <= 3 ? "bg-(--omp-error)" : "bg-(--omp-accent)",
							)}
						/>
					)}
				</button>
			);
		}

		if (isHero) {
			return (
				<button
					key={bot.id}
					type="button"
					aria-current={selected ? "page" : undefined}
					onClick={() => setActiveTarget({ kind: "bot", id: bot.id })}
					className={cx(
						"omp-bot-card flex w-full items-center gap-3 p-3 text-left transition-colors",
						selected ? "border-(--omp-border) bg-(--omp-selected-bg)" : "hover:border-(--omp-border)",
					)}
				>
					<BotAvatar
						botId={bot.id}
						color={bot.avatarColor}
						interactive={selected}
						shape={bot.avatarShape}
						size={44}
						state={avatarState}
						still={!working}
					/>
					<div className="min-w-0 flex-1">
						<div className="flex items-center gap-1.5">
							<span className="truncate text-omp-sm font-semibold text-(--omp-text)">{bot.name}</span>
							<span className="shrink-0 rounded-full bg-(--omp-accent-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
								{t("bots.chiefBadge")}
							</span>
						</div>
						<div className="mt-0.5 flex items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
							{working && <WorkingDots />}
							<span className="truncate">
								{(working ? phrase : undefined) || bot.role || (working ? t("bots.running") : t("bots.idle"))}
							</span>
						</div>
					</div>
					{pendingCount > 0 ? (
						<span className="shrink-0 rounded-full bg-(--omp-warning)/20 px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
							{pendingCount}
						</span>
					) : unread > 0 ? (
						<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-white">
							{unread}
						</span>
					) : null}
				</button>
			);
		}

		return (
			<button
				key={bot.id}
				type="button"
				aria-current={selected ? "page" : undefined}
				onClick={() => setActiveTarget({ kind: "bot", id: bot.id })}
				className={cx(
					"omp-bot-row flex w-full items-center gap-2.5 px-2.5 py-2 text-left",
					selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
				)}
			>
				<BotAvatar
					botId={bot.id}
					color={bot.avatarColor}
					interactive={false}
					shape={bot.avatarShape}
					size={30}
					state={avatarState}
					still={!working}
				/>
				<div className="min-w-0 flex-1">
					<div className="flex items-center justify-between gap-1.5">
						<span className="truncate text-omp-xs font-medium text-(--omp-text)">{bot.name}</span>
						{tier === 1 || tier === 3 ? (
							<AlertTriangle size={12} className="shrink-0 text-(--omp-error)" />
						) : pendingCount > 0 ? (
							<span className="shrink-0 rounded-full bg-(--omp-warning)/20 px-1.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
								{pendingCount}
							</span>
						) : unread > 0 ? (
							<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 text-omp-xxs font-semibold tabular-nums text-white">
								{unread}
							</span>
						) : null}
					</div>
					<div className="mt-0.5 flex items-center gap-1 text-omp-xxs text-(--omp-muted)">
						{working && <WorkingDots />}
						<span className="truncate">
							{(working ? phrase : undefined) || bot.role || (working ? t("bots.running") : t("bots.idle"))}
						</span>
					</div>
				</div>
			</button>
		);
	};

	return (
		<aside
			aria-label={t("bots.rosterLabel")}
			className={cx(
				"omp-bot-sidebar flex h-full shrink-0 flex-col transition-[width] duration-150",
				collapsed ? "w-[68px]" : "w-[256px]",
			)}
		>
			{/* Top mode & collapse header */}
			<div className="flex items-center justify-between gap-1.5 px-3 pt-3 pb-2">
				{!collapsed ? (
					<>
						<button
							type="button"
							onClick={onOpenSettings}
							className="omp-bot-surface-subtle flex min-w-0 items-center gap-1.5 px-2.5 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-border)"
							title={t("bots.hostSettings")}
						>
							<ModeIcon mode={hostMode} />
							<span className="truncate">{modeLabel}</span>
							{hostMode !== "local" && (
								<span
									className={cx(
										"size-1.5 shrink-0 rounded-full",
										connectionState === "connected" ? "bg-(--omp-success)" : "bg-(--omp-warning)",
									)}
								/>
							)}
						</button>
						<div className="flex items-center gap-0.5">
							<button
								type="button"
								aria-label={t("bots.hostSettings")}
								title={t("bots.hostSettings")}
								onClick={onOpenSettings}
								className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Settings size={14} />
							</button>
							<button
								type="button"
								aria-label={t("bots.collapseRoster")}
								onClick={() => setCollapsed(true)}
								className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<ChevronLeft size={14} />
							</button>
						</div>
					</>
				) : (
					<div className="mx-auto flex flex-col items-center gap-1.5">
						<BotBrandLogo size={20} tile />
						<button
							type="button"
							aria-label={t("bots.expandRoster")}
							onClick={() => setCollapsed(false)}
							className="omp-bot-row flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
						>
							<ChevronRight size={14} />
						</button>
					</div>
				)}
			</div>

			{/* Search bar */}
			{!collapsed && (
				<div className="px-3 pb-1.5">
					<div className="relative flex items-center">
						<Search size={13} className="pointer-events-none absolute left-2.5 text-(--omp-dim)" />
						<input
							type="search"
							value={query}
							onChange={event => setQuery(event.target.value)}
							placeholder={t("bots.searchPlaceholder")}
							aria-label={t("bots.searchPlaceholder")}
							className="h-8 w-full rounded-xl border border-(--omp-border-muted) bg-(--omp-input-bg) pr-2.5 pl-8 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
						/>
					</div>
				</div>
			)}

			{/* Scrollable roster */}
			<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-2">
				{chiefBot && <div>{renderBotRow(chiefBot, true)}</div>}

				{/* Worker bots */}
				<div>
					{!collapsed && (
						<div className="mb-1 flex items-center justify-between px-1.5">
							<span className="text-omp-xxs font-medium text-(--omp-dim)">{t("bots.agentsSection")}</span>
							<button
								type="button"
								onClick={onOpenCreateBot}
								className="inline-flex items-center gap-0.5 rounded-lg px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim)"
							>
								<Plus size={12} />
								{t("bots.newBotShort")}
							</button>
						</div>
					)}
					<div className="flex flex-col gap-0.5">
						{workerBots.map(bot => renderBotRow(bot, false))}
						{bots.length === 0 && !collapsed && (
							<div className="rounded-xl border border-dashed border-(--omp-border) p-3.5 text-center text-omp-xs text-(--omp-muted)">
								<p>{t("bots.empty")}</p>
								<Button className="mt-2.5" size="sm" variant="primary" onClick={onOpenCreateBot}>
									<Plus size={13} className="mr-1" />
									{t("bots.create")}
								</Button>
							</div>
						)}
					</div>
				</div>

				{/* Group chats */}
				<div>
					{!collapsed && (
						<div className="mb-1 flex items-center justify-between px-1.5">
							<span className="text-omp-xxs font-medium text-(--omp-dim)">{t("bots.groupsSection")}</span>
							<button
								type="button"
								onClick={onOpenCreateGroup}
								className="inline-flex items-center gap-0.5 rounded-lg px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim)"
							>
								<MessageSquarePlus size={12} />
								{t("bots.newGroupShort")}
							</button>
						</div>
					)}
					<div className="flex flex-col gap-0.5">
						{filteredGroups.map(group => {
							const selected = activeTarget?.kind === "group" && activeTarget.id === group.id;
							const unread = unreadCounts[`group:${group.id}`] ?? 0;
							const memberBots = group.memberIds
								.map(id => botsById.get(id))
								.filter((b): b is BotProfile => Boolean(b));
							if (collapsed) {
								return (
									<button
										key={group.id}
										type="button"
										title={group.name}
										aria-label={group.name}
										aria-current={selected ? "page" : undefined}
										onClick={() => setActiveTarget({ kind: "group", id: group.id })}
										className={cx(
											"omp-bot-row relative mx-auto flex size-11 items-center justify-center",
											selected && "omp-bot-row-active",
										)}
									>
										<RoomAvatar members={memberBots} size={28} />
										{unread > 0 && (
											<span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-(--omp-accent)" />
										)}
									</button>
								);
							}
							return (
								<button
									key={group.id}
									type="button"
									aria-current={selected ? "page" : undefined}
									onClick={() => setActiveTarget({ kind: "group", id: group.id })}
									className={cx(
										"omp-bot-row flex w-full items-center gap-2.5 px-2.5 py-2 text-left",
										selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
									)}
								>
									<RoomAvatar members={memberBots} size={28} />
									<div className="min-w-0 flex-1">
										<div className="flex items-center justify-between gap-1.5">
											<span className="truncate text-omp-xs font-medium text-(--omp-text)">
												{group.name}
											</span>
											{unread > 0 && (
												<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 text-omp-xxs font-semibold tabular-nums text-white">
													{unread}
												</span>
											)}
										</div>
										<div className="truncate text-omp-xxs text-(--omp-muted)">
											{t("bots.groupMemberCount", { count: group.memberIds.length })}
										</div>
									</div>
								</button>
							);
						})}
					</div>
				</div>
			</div>

			{/* Footer actions */}
			<div className="flex items-center gap-1.5 border-t border-(--omp-border-muted) p-2.5">
				{collapsed ? (
					<button
						type="button"
						aria-label={t("bots.hostSettings")}
						onClick={onOpenSettings}
						className="omp-bot-row mx-auto flex size-9 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
					>
						<ArrowLeftRight size={15} />
					</button>
				) : (
					<>
						<Button className="flex-1" size="sm" variant="secondary" onClick={onOpenCreateBot}>
							<Plus size={13} className="mr-1" />
							{t("bots.newBotShort")}
						</Button>
						<Button className="flex-1" size="sm" variant="secondary" onClick={onOpenCreateGroup}>
							<MessageSquarePlus size={13} className="mr-1" />
							{t("bots.newGroupShort")}
						</Button>
					</>
				)}
			</div>
		</aside>
	);
}
