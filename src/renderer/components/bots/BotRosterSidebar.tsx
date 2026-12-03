import { AlertTriangle, ChevronLeft, ChevronRight, Cloud, Container, Cpu, Plus, Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { BotApproval, BotComputer, BotHostMode, BotMessage, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { BotAvatar, type BotAvatarState, RoomAvatar } from "./avatar/BotAvatar";
import { WorkingDots } from "./ToolRunGroup";

export interface BotRosterSidebarProps {
	onOpenCreateBot: () => void;
	onOpenCreateGroup: () => void;
	onOpenSettings: () => void;
}

type AttentionTier = 1 | 2 | 3 | 4 | 5 | 6;

const PUNCTUATION_ONLY_RE = /^[\s.。,，:：;；\-–—•·…!?！？]+$/;

function stripMarkdownPreview(raw: string): string {
	return raw
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
		.replace(/[*_~]+([^*_~]+)[*_~]+/g, "$1")
		.replace(/^#+\s*/gm, "")
		.replace(/^>\s*/gm, "")
		.replace(/\s+/g, " ")
		.trim();
}

function latestPreviewText(list: BotMessage[] | undefined): string | null {
	if (!list || list.length === 0) return null;
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const msg = list[i];
		if (!msg) continue;
		const content = msg.content?.trim();
		if (content) {
			if (msg.role === "assistant" && PUNCTUATION_ONLY_RE.test(content)) continue;
			const clean = stripMarkdownPreview(content);
			if (clean) return clean;
		}
		if (msg.attachments && msg.attachments.length > 0) {
			const first = msg.attachments[0]!;
			return msg.attachments.length > 1 ? `[${first.name} +${msg.attachments.length - 1}]` : `[${first.name}]`;
		}
	}
	return null;
}

function formatShortTime(ts: number): string {
	const d = new Date(ts);
	const now = new Date();
	const sameDay =
		d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
	if (sameDay) {
		return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
	}
	return d.toLocaleDateString([], { month: "numeric", day: "numeric" });
}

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
	const messagesByBot = useBotHostStore(s => s.messages);
	const groupMessagesById = useBotHostStore(s => s.groupMessages);
	const workingPhrases = useBotHostStore(s => s.workingPhrases);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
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

	// Explicit 2-tier hierarchy: Chief Orchestrator (top level) -> Specialist Sub-Bots (subordinate tier).
	const rawChiefBot = useMemo(() => bots.find(b => b.isMain) ?? null, [bots]);
	const chiefBot = useMemo(() => {
		if (!rawChiefBot) return null;
		const needle = query.trim().toLowerCase();
		if (!needle) return rawChiefBot;
		return rawChiefBot.name.toLowerCase().includes(needle) || (rawChiefBot.role ?? "").toLowerCase().includes(needle)
			? rawChiefBot
			: null;
	}, [rawChiefBot, query]);

	const subBots = useMemo(() => {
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

	const renderBotRow = (bot: BotProfile, tierKind: "chief" | "sub") => {
		const selected = activeTarget?.kind === "bot" && activeTarget.id === bot.id;
		const unread = unreadCounts[`bot:${bot.id}`] ?? 0;
		const pendingCount = pendingApprovalsByBot.get(bot.id) ?? 0;
		const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
		const { tier, avatarState } = computeBotAttention(bot, computers[bot.id], pendingCount, unread, working);
		const phrase = workingPhrases[bot.id];
		const botMsgs = messagesByBot[bot.id];
		const lastSnippet = latestPreviewText(botMsgs);
		const lastMsgAt = botMsgs && botMsgs.length > 0 ? botMsgs[botMsgs.length - 1]?.createdAt : undefined;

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
						size={tierKind === "chief" ? 36 : 30}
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

		const subtitle = working
			? (displayPrefs.showToolSteps ? phrase : undefined) || t("bots.thinking")
			: lastSnippet || bot.role || t("bots.idle");
		const isChief = tierKind === "chief";

		return (
			<button
				key={bot.id}
				type="button"
				aria-current={selected ? "page" : undefined}
				onClick={() => setActiveTarget({ kind: "bot", id: bot.id })}
				className={cx(
					"omp-bot-row flex w-full items-center text-left",
					isChief ? "gap-3 px-2.5 py-2.5" : "gap-2.5 px-2 py-2",
					selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
				)}
			>
				<BotAvatar
					botId={bot.id}
					color={bot.avatarColor}
					interactive={selected}
					shape={bot.avatarShape}
					size={isChief ? 40 : 32}
					state={avatarState}
					still={!working}
				/>
				<div className="min-w-0 flex-1">
					<div className="flex items-center justify-between gap-1.5">
						<div className="flex min-w-0 items-center gap-1.5">
							<span
								className={cx(
									"truncate text-(--omp-text)",
									isChief ? "text-omp-sm font-semibold" : "text-omp-xs font-medium",
								)}
							>
								{bot.name}
							</span>
							{isChief && bot.name.trim().toLowerCase() !== t("bots.chiefBadge").trim().toLowerCase() && (
								<span className="shrink-0 rounded-md bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-accent)">
									{t("bots.chiefBadge")}
								</span>
							)}
						</div>
						{tier === 1 || tier === 3 ? (
							<AlertTriangle size={12} className="shrink-0 text-(--omp-error)" />
						) : pendingCount > 0 ? (
							<span className="shrink-0 rounded-full bg-(--omp-warning)/20 px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
								{pendingCount}
							</span>
						) : unread > 0 ? (
							<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-white">
								{unread}
							</span>
						) : lastMsgAt ? (
							<span className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
								{formatShortTime(lastMsgAt)}
							</span>
						) : null}
					</div>
					<div className="mt-0.5 flex items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
						{working && <WorkingDots />}
						<span className="truncate">{subtitle}</span>
					</div>
				</div>
			</button>
		);
	};

	return (
		<aside
			aria-label={t("bots.rosterLabel")}
			className={cx(
				"omp-bot-sidebar flex h-full shrink-0 flex-col transition-[width] duration-200 ease-out",
				collapsed ? "w-[68px]" : "w-[264px]",
			)}
		>
			{/* Clean top mode chip & collapse toggle */}
			<div className="flex items-center justify-between gap-1.5 px-3 pt-3 pb-2">
				{!collapsed ? (
					<>
						<button
							type="button"
							onClick={onOpenSettings}
							className="omp-bot-row flex min-w-0 items-center gap-1.5 px-2 py-1 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-text)"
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
						<button
							type="button"
							aria-label={t("bots.collapseRoster")}
							title={t("bots.collapseRoster")}
							onClick={() => setCollapsed(true)}
							className="omp-bot-row flex size-7 shrink-0 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
						>
							<ChevronLeft size={14} />
						</button>
					</>
				) : (
					<button
						type="button"
						aria-label={t("bots.expandRoster")}
						title={t("bots.expandRoster")}
						onClick={() => setCollapsed(false)}
						className="omp-bot-row mx-auto flex size-7 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
					>
						<ChevronRight size={14} />
					</button>
				)}
			</div>

			{/* Search bar */}
			{!collapsed && (
				<div className="px-3 pb-2">
					<div className="relative flex items-center">
						<Search size={13} className="pointer-events-none absolute left-2.5 text-(--omp-dim)" />
						<input
							type="search"
							value={query}
							onChange={event => setQuery(event.target.value)}
							placeholder={t("bots.searchPlaceholder")}
							aria-label={t("bots.searchPlaceholder")}
							className="h-8 w-full rounded-lg border border-(--omp-border-muted)/70 bg-(--omp-input-bg) pr-2.5 pl-8 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) transition-colors focus:border-(--omp-input-focus-border) focus:outline-none"
						/>
					</div>
				</div>
			)}

			{/* Hierarchical conversation roster: Chief (Tier 1) -> Specialist Sub-Bots (Tier 2) -> Group Chats */}
			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2.5 py-1.5">
				{/* Tier 1: Primary Chief Orchestrator (pinned top, clean hairline divider below) */}
				{chiefBot && (
					<div className={cx(!collapsed && "border-b border-(--omp-border-muted)/70 pb-3")}>
						{!collapsed && (
							<div className="mb-1 px-2 text-omp-xxs font-medium text-(--omp-dim)">
								{t("bots.orchestratorSection")}
							</div>
						)}
						{renderBotRow(chiefBot, "chief")}
						{collapsed && (subBots.length > 0 || filteredGroups.length > 0) && (
							<div className="mx-auto mt-3 h-px w-6 bg-(--omp-border-muted)/80" />
						)}
					</div>
				)}

				{/* Tier 2: Subordinate Specialist Sub-Bots (visual tree rail beneath Chief) */}
				<div>
					{!collapsed && (
						<div className="mb-1 flex items-center justify-between px-2">
							<span className="text-omp-xxs font-medium text-(--omp-dim)">
								{rawChiefBot ? t("bots.subAgentsSection") : t("bots.agentsSection")}
							</span>
							<button
								type="button"
								aria-label={t("bots.newBotShort")}
								title={t("bots.newBotShort")}
								onClick={onOpenCreateBot}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Plus size={14} />
							</button>
						</div>
					)}
					<div
						className={cx(
							"flex flex-col gap-0.5",
							!collapsed &&
								rawChiefBot &&
								subBots.length > 0 &&
								"ml-3 border-l border-(--omp-border-muted)/80 pl-2",
						)}
					>
						{subBots.map(bot => renderBotRow(bot, "sub"))}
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

				{/* Independent Section: Group Chats */}
				<div className={cx(!collapsed && "pt-1")}>
					{!collapsed && (
						<div className="mb-1 flex items-center justify-between px-2">
							<span className="text-omp-xxs font-medium text-(--omp-dim)">{t("bots.groupsSection")}</span>
							<button
								type="button"
								aria-label={t("bots.newGroupShort")}
								title={t("bots.newGroupShort")}
								onClick={onOpenCreateGroup}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Plus size={14} />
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
							const gMsgs = groupMessagesById[group.id];
							const lastGroupMsg = gMsgs && gMsgs.length > 0 ? gMsgs[gMsgs.length - 1] : undefined;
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
										<RoomAvatar members={memberBots} size={32} />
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
										"omp-bot-row flex w-full items-center gap-3 px-2.5 py-2.5 text-left",
										selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
									)}
								>
									<RoomAvatar members={memberBots} size={34} />
									<div className="min-w-0 flex-1">
										<div className="flex items-center justify-between gap-1.5">
											<span className="truncate text-omp-sm font-medium text-(--omp-text)">
												{group.name}
											</span>
											{unread > 0 ? (
												<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-white">
													{unread}
												</span>
											) : lastGroupMsg ? (
												<span className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
													{formatShortTime(lastGroupMsg.createdAt)}
												</span>
											) : null}
										</div>
										<div className="mt-0.5 truncate text-omp-xxs text-(--omp-muted)">
											{(lastGroupMsg?.content ? stripMarkdownPreview(lastGroupMsg.content) : "") ||
												t("bots.groupMemberCount", { count: group.memberIds.length })}
										</div>
									</div>
								</button>
							);
						})}
					</div>
				</div>
			</div>

			{/* Compact collapsed-only add button */}
			{collapsed && (
				<div className="flex items-center justify-center border-t border-(--omp-border-muted) p-2">
					<button
						type="button"
						aria-label={t("bots.newBotShort")}
						title={t("bots.newBotShort")}
						onClick={onOpenCreateBot}
						className="omp-bot-row flex size-9 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
					>
						<Plus size={16} />
					</button>
				</div>
			)}
		</aside>
	);
}
