import {
	Archive,
	ArrowUpRight,
	Check,
	CheckCheck,
	ChevronDown,
	ChevronRight,
	RefreshCw,
	Search,
	ThumbsDown,
	ThumbsUp,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotBriefing, BotBriefingRating, BotBriefingTier } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, Input, Modal, Spinner } from "../common";
import { BotAvatar } from "./avatar/BotAvatar";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotBriefingArchiveModalProps {
	open: boolean;
	onClose: () => void;
	botId?: string | null;
	onSelectBot?: (botId: string) => void;
}

const TIER_FILTERS: ReadonlyArray<"all" | BotBriefingTier> = ["all", "urgent", "proactive", "digest", "silent_log"];

function tierBadgeTone(tier: BotBriefingTier): string {
	switch (tier) {
		case "urgent":
			return "bg-(--omp-error-dim) text-(--omp-error)";
		case "proactive":
			return "bg-(--omp-accent-dim) text-(--omp-accent)";
		case "digest":
			return "bg-(--omp-success-dim) text-(--omp-success)";
		case "silent_log":
			return "bg-(--omp-warning-dim) text-(--omp-warning)";
	}
}

export function BotBriefingArchiveModal({ open, onClose, botId, onSelectBot }: BotBriefingArchiveModalProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive && open);

	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const bots = useBotHostStore(s => s.bots);
	const briefings = useBotHostStore(s => s.briefings);
	const briefingsLoading = useBotHostStore(s => s.briefingsLoading);
	const loadBriefings = useBotHostStore(s => s.loadBriefings);
	const markBriefingRead = useBotHostStore(s => s.markBriefingRead);
	const markAllBriefingsRead = useBotHostStore(s => s.markAllBriefingsRead);
	const rateBriefing = useBotHostStore(s => s.rateBriefing);

	const [query, setQuery] = useState("");
	const [tierFilter, setTierFilter] = useState<"all" | BotBriefingTier>("all");
	const [selectedBotId, setSelectedBotId] = useState<string>(botId ?? "");
	const [unreadOnly, setUnreadOnly] = useState(false);
	const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
	const [markingAll, setMarkingAll] = useState(false);
	const [busyBriefingId, setBusyBriefingId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const markingAllRef = useRef(false);
	const wasOpenRef = useRef(false);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const refresh = useCallback(
		async (targetBotId?: string) => {
			if (isRemoteDisconnected) return;
			setError(null);
			try {
				await loadBriefings({
					limit: 200,
					...(targetBotId ? { botId: targetBotId } : {}),
				});
			} catch (err) {
				if (mountedRef.current) setError(botErrorMessage(err));
			}
		},
		[isRemoteDisconnected, loadBriefings],
	);

	useEffect(() => {
		if (open && !wasOpenRef.current) {
			const nextBot = botId ?? "";
			setSelectedBotId(nextBot);
			setQuery("");
			setTierFilter("all");
			setUnreadOnly(false);
			setExpandedIds({});
			setError(null);
			void refresh(nextBot || undefined);
		}
		wasOpenRef.current = open;
	}, [open, botId, refresh]);

	const botById = useMemo(() => new Map(bots.map(b => [b.id, b])), [bots]);
	const timeLabels = useMemo(() => ({ yesterday: t("bots.yesterday"), justNow: t("bots.justNow") }), [t]);

	const botScopedBriefings = useMemo(() => {
		const list = selectedBotId ? briefings.filter(b => b.botId === selectedBotId) : briefings;
		return [...list].sort((a, b) => b.createdAt - a.createdAt);
	}, [briefings, selectedBotId]);

	const tierCounts = useMemo(() => {
		const counts: Record<"all" | BotBriefingTier, number> = {
			all: botScopedBriefings.length,
			urgent: 0,
			proactive: 0,
			digest: 0,
			silent_log: 0,
		};
		for (const item of botScopedBriefings) {
			counts[item.tier] = (counts[item.tier] ?? 0) + 1;
		}
		return counts;
	}, [botScopedBriefings]);

	const unreadCount = useMemo(
		() => botScopedBriefings.filter(item => item.readAt === null).length,
		[botScopedBriefings],
	);

	const filteredBriefings = useMemo(() => {
		const q = query.trim().toLowerCase();
		return botScopedBriefings.filter(item => {
			if (tierFilter !== "all" && item.tier !== tierFilter) return false;
			if (unreadOnly && item.readAt !== null) return false;
			if (!q) return true;
			const botName = botById.get(item.botId)?.name ?? "";
			const haystack = [item.title, item.summary, item.bodyMd, botName, ...item.topicTags].join(" ").toLowerCase();
			return haystack.includes(q);
		});
	}, [botScopedBriefings, tierFilter, unreadOnly, query, botById]);

	const handleMarkAllRead = async () => {
		if (markingAllRef.current || isRemoteDisconnected || unreadCount === 0) return;
		markingAllRef.current = true;
		setMarkingAll(true);
		setError(null);
		try {
			await markAllBriefingsRead(selectedBotId || undefined);
		} catch (err) {
			if (mountedRef.current) setError(botErrorMessage(err));
		} finally {
			markingAllRef.current = false;
			if (mountedRef.current) setMarkingAll(false);
		}
	};

	const handleMarkOneRead = async (item: BotBriefing) => {
		if (item.readAt !== null || isRemoteDisconnected) return;
		setBusyBriefingId(item.id);
		setError(null);
		try {
			await markBriefingRead(item.id);
		} catch (err) {
			if (mountedRef.current) setError(botErrorMessage(err));
		} finally {
			if (mountedRef.current) setBusyBriefingId(prev => (prev === item.id ? null : prev));
		}
	};

	const handleRate = async (item: BotBriefing, rating: Exclude<BotBriefingRating, 0>) => {
		if (isRemoteDisconnected) return;
		const nextRating: BotBriefingRating = item.rating === rating ? 0 : rating;
		setBusyBriefingId(item.id);
		setError(null);
		try {
			await rateBriefing(item.id, nextRating);
		} catch (err) {
			if (mountedRef.current) setError(botErrorMessage(err));
		} finally {
			if (mountedRef.current) setBusyBriefingId(prev => (prev === item.id ? null : prev));
		}
	};

	const toggleExpanded = (item: BotBriefing) => {
		const nextOpen = !expandedIds[item.id];
		setExpandedIds(prev => ({ ...prev, [item.id]: nextOpen }));
		if (nextOpen && item.readAt === null && !isRemoteDisconnected) {
			void markBriefingRead(item.id).catch(() => undefined);
		}
	};

	return (
		<Modal open={workspaceActive && open} onClose={onClose} title={t("bots.briefings.archiveTitle")} size="lg">
			<div data-briefing-archive-modal="" className="flex max-h-[75vh] flex-col gap-3 text-omp-xs">
				<BotActionError message={error} onDismiss={() => setError(null)} />

				{/* Top Toolbar: Search + Bot filter + Unread toggle + Mark all read + Refresh */}
				<div className="flex flex-wrap items-center gap-2">
					<div className="relative min-w-[180px] flex-1">
						<Search
							size={13}
							className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-(--omp-dim)"
						/>
						<Input
							fieldSize="xs"
							data-briefing-archive-search=""
							aria-label={t("bots.briefings.searchPlaceholder")}
							value={query}
							onChange={event => setQuery(event.target.value)}
							placeholder={t("bots.briefings.searchPlaceholder")}
							className="min-h-8 pl-8"
						/>
					</div>

					{bots.length > 1 && (
						<select
							data-briefing-bot-filter=""
							aria-label={t("bots.briefings.filterAllBots")}
							value={selectedBotId}
							onChange={event => {
								const next = event.target.value;
								setSelectedBotId(next);
								void refresh(next || undefined);
							}}
							className="h-8 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
						>
							<option value="">{t("bots.briefings.filterAllBots")}</option>
							{bots.map(bot => (
								<option key={bot.id} value={bot.id}>
									{bot.name}
								</option>
							))}
						</select>
					)}

					<label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1.5 text-omp-xxs text-(--omp-text-secondary)">
						<input
							type="checkbox"
							data-briefing-unread-toggle=""
							checked={unreadOnly}
							onChange={event => setUnreadOnly(event.target.checked)}
							className="accent-(--omp-accent)"
						/>
						<span>{t("bots.briefings.unreadOnly")}</span>
					</label>

					<Button
						type="button"
						size="sm"
						variant="secondary"
						data-briefing-mark-all-read=""
						disabled={markingAll || unreadCount === 0 || isRemoteDisconnected}
						onClick={() => void handleMarkAllRead()}
					>
						{markingAll ? <Spinner size="sm" className="mr-1" /> : <CheckCheck size={12} className="mr-1" />}
						<span>{t("bots.briefings.markAllRead")}</span>
						{unreadCount > 0 && (
							<span className="ml-1 rounded-full bg-(--omp-accent-dim) px-1.5 py-px font-mono text-omp-xxs text-(--omp-accent) tabular-nums">
								{unreadCount}
							</span>
						)}
					</Button>

					<button
						type="button"
						aria-label={t("bots.autonomy.refresh")}
						title={t("bots.autonomy.refresh")}
						disabled={briefingsLoading || isRemoteDisconnected}
						onClick={() => void refresh(selectedBotId || undefined)}
						className="rounded-lg border border-(--omp-border-muted) p-1.5 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-45"
					>
						<RefreshCw size={12} className={cx(briefingsLoading && "animate-spin")} />
					</button>
				</div>

				{/* Tier Filter Pills (including Quiet Hours silent_log) */}
				<div className="flex flex-wrap items-center gap-1.5">
					{TIER_FILTERS.map(tier => {
						const active = tierFilter === tier;
						const count = tierCounts[tier];
						const label =
							tier === "all"
								? t("bots.briefings.filterAllTiers")
								: t(`bots.briefings.tier.${tier}` as Parameters<typeof t>[0]);
						return (
							<button
								key={tier}
								type="button"
								data-briefing-tier-filter={tier}
								aria-pressed={active}
								onClick={() => setTierFilter(tier)}
								className={cx(
									"inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-omp-xxs font-medium transition-colors",
									active
										? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
										: "border-(--omp-border-muted) text-(--omp-muted) hover:border-(--omp-border) hover:text-(--omp-text)",
								)}
							>
								<span>{label}</span>
								<span className="font-mono tabular-nums opacity-75">{count}</span>
							</button>
						);
					})}
				</div>

				{/* Archive List */}
				<div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
					{briefingsLoading && briefings.length === 0 ? (
						<div className="flex items-center justify-center gap-2 py-8 text-(--omp-muted)">
							<Spinner size="sm" />
							<span>{t("bots.briefings.loading")}</span>
						</div>
					) : filteredBriefings.length === 0 ? (
						<div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-(--omp-border-muted) px-4 py-8 text-center text-(--omp-muted)">
							<Archive size={18} className="text-(--omp-dim)" />
							<span>{t("bots.briefings.archiveEmpty")}</span>
						</div>
					) : (
						filteredBriefings.map(item => {
							const bot = botById.get(item.botId);
							const expanded = Boolean(expandedIds[item.id]);
							const isBusy = busyBriefingId === item.id;
							const isUnread = item.readAt === null;
							const bodyContent = item.bodyMd?.trim() ? item.bodyMd : item.summary;
							return (
								<div
									key={item.id}
									data-briefing-archive-item={item.id}
									data-briefing-tier={item.tier}
									data-briefing-unread={isUnread ? "true" : "false"}
									className={cx(
										"omp-bot-surface-subtle rounded-xl border p-2.5 transition-colors",
										isUnread ? "border-(--omp-accent)/40" : "border-(--omp-border-muted)",
									)}
								>
									<div className="flex items-start justify-between gap-2">
										<button
											type="button"
											aria-expanded={expanded}
											onClick={() => toggleExpanded(item)}
											className="flex min-w-0 flex-1 items-start gap-2 text-left"
										>
											<span className="mt-0.5 shrink-0 text-(--omp-muted)">
												{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
											</span>
											{bot && (
												<BotAvatar
													botId={bot.id}
													color={bot.avatarColor}
													interactive={false}
													shape={bot.avatarShape}
													size={20}
													still
												/>
											)}
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-1.5">
													{isUnread && (
														<span
															aria-hidden="true"
															className="size-1.5 shrink-0 rounded-full bg-(--omp-accent)"
														/>
													)}
													<span className="truncate font-semibold text-(--omp-text)">{item.title}</span>
													<span
														className={cx(
															"shrink-0 rounded-full px-1.5 py-0.5 text-omp-xxs font-medium",
															tierBadgeTone(item.tier),
														)}
													>
														{t(`bots.briefings.tier.${item.tier}` as Parameters<typeof t>[0])}
													</span>
												</div>
												<div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-omp-xxs text-(--omp-dim)">
													<span>{bot?.name ?? item.botId}</span>
													<span aria-hidden="true">·</span>
													<span title={formatBotExactDateTime(item.createdAt)} className="tabular-nums">
														{formatBotMessageTimestamp(item.createdAt, now, timeLabels)}
													</span>
												</div>
												{!expanded && item.summary && (
													<p className="mt-1 line-clamp-2 text-omp-xxs text-(--omp-text-secondary)">
														{item.summary}
													</p>
												)}
											</div>
										</button>

										<div className="flex shrink-0 items-center gap-1">
											{isUnread && (
												<button
													type="button"
													data-briefing-archive-mark-read={item.id}
													disabled={isBusy || isRemoteDisconnected}
													title={t("bots.briefings.markRead")}
													aria-label={t("bots.briefings.markRead")}
													onClick={() => void handleMarkOneRead(item)}
													className="rounded-md p-1 text-(--omp-accent) hover:bg-(--omp-accent-dim) disabled:opacity-45"
												>
													<Check size={12} />
												</button>
											)}
											<button
												type="button"
												disabled={isBusy || isRemoteDisconnected}
												aria-pressed={item.rating === 1}
												aria-label={t("bots.briefings.thumbsUp")}
												title={t("bots.briefings.thumbsUp")}
												onClick={() => void handleRate(item, 1)}
												className={cx(
													"rounded-md p-1 hover:bg-(--omp-selected-bg) disabled:opacity-45",
													item.rating === 1 ? "text-(--omp-accent)" : "text-(--omp-dim)",
												)}
											>
												<ThumbsUp size={11} />
											</button>
											<button
												type="button"
												disabled={isBusy || isRemoteDisconnected}
												aria-pressed={item.rating === -1}
												aria-label={t("bots.briefings.thumbsDown")}
												title={t("bots.briefings.thumbsDown")}
												onClick={() => void handleRate(item, -1)}
												className={cx(
													"rounded-md p-1 hover:bg-(--omp-selected-bg) disabled:opacity-45",
													item.rating === -1 ? "text-(--omp-error)" : "text-(--omp-dim)",
												)}
											>
												<ThumbsDown size={11} />
											</button>
											{onSelectBot && bot && (
												<button
													type="button"
													title={t("bots.jumpToChat")}
													aria-label={t("bots.jumpToChat")}
													onClick={() => {
														onSelectBot(bot.id);
														onClose();
													}}
													className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-accent)"
												>
													<ArrowUpRight size={12} />
												</button>
											)}
										</div>
									</div>

									{item.topicTags.length > 0 && (
										<div className="mt-1.5 flex flex-wrap gap-1 pl-5">
											{item.topicTags.map(tag => (
												<span
													key={tag}
													className="rounded bg-(--omp-selected-bg) px-1.5 py-px text-omp-xxs text-(--omp-muted)"
												>
													#{tag}
												</span>
											))}
										</div>
									)}

									{expanded && bodyContent && (
										<div className="omp-bot-prose mt-2 border-t border-(--omp-border-muted)/70 pt-2 pl-5 text-omp-xs text-(--omp-text)">
											<MarkdownRenderer content={bodyContent} />
										</div>
									)}
								</div>
							);
						})
					)}
				</div>
			</div>
		</Modal>
	);
}
