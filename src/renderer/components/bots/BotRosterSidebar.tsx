import {
	AlertTriangle,
	Archive,
	ArchiveRestore,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Cloud,
	Container,
	Cpu,
	MessageSquare,
	Plus,
	Search,
	Settings,
	Settings2,
	Users,
	X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { type BotPreviewInput, summarizeBotMessagePreview } from "../../../shared/bot-message-preview";
import type {
	BotApproval,
	BotBriefing,
	BotComputer,
	BotDeferredApproval,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotHostMode,
	BotHumanRequest,
	BotMessage,
	BotMessageSearchHit,
	BotProfile,
	BotRoutineProposal,
	BotRun,
	BotTargetSummary,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { Button } from "../common";
import { BotAvatar, type BotAvatarState, RoomAvatar } from "./avatar/BotAvatar";
import { botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotRosterTime } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { WorkingDots } from "./ToolRunGroup";

export interface BotRosterSidebarProps {
	onOpenCreateBot: () => void;
	onOpenCreateGroup: () => void;
	onOpenSettings: () => void;
	onSelectTarget?: (target: { kind: "bot" | "group"; id: string }) => void;
	onJumpToMessage?: (
		target: { kind: "bot" | "group"; id: string },
		runId: string | null,
		messageId: string | null,
	) => void;
	onEditTarget?: (target: { kind: "bot" | "group"; id: string }) => void;
}

type AttentionTier = 1 | 2 | 3 | 4 | 5 | 6;

const EMPTY_BOTS: BotProfile[] = [];
const EMPTY_GROUPS: BotGroup[] = [];
const EMPTY_GROUP_SESSIONS: BotGroupSession[] = [];
const EMPTY_RUNS: BotRun[] = [];
const EMPTY_APPROVALS: BotApproval[] = [];
const EMPTY_PROPOSALS: BotRoutineProposal[] = [];
const EMPTY_BRIEFINGS: BotBriefing[] = [];
const EMPTY_DEFERRED_APPROVALS: BotDeferredApproval[] = [];
const EMPTY_HUMAN_REQUESTS: BotHumanRequest[] = [];
const EMPTY_NUMBER_MAP: Record<string, number> = {};
const EMPTY_COMPUTERS: Record<string, BotComputer> = {};
const EMPTY_MESSAGES_MAP: Record<string, BotMessage[]> = {};
const EMPTY_GROUP_MESSAGES_MAP: Record<string, BotGroupMessage[]> = {};
const EMPTY_STRING_MAP: Record<string, string> = {};
const EMPTY_TRUE_MAP: Record<string, true> = {};
const EMPTY_SUMMARIES_MAP: Record<string, BotTargetSummary> = {};

function latestPreviewText(list: BotPreviewInput[] | undefined): string | null {
	if (!list || list.length === 0) return null;
	for (let i = list.length - 1; i >= 0; i -= 1) {
		const msg = list[i];
		if (!msg) continue;
		const preview = summarizeBotMessagePreview(msg);
		if (preview) return preview;
	}
	return null;
}

function computeBotAttention(
	bot: BotProfile,
	computer: BotComputer | undefined,
	pendingApprovals: number,
	unreadCount: number,
	activeWorking: boolean,
	hasFailedRun: boolean,
): { tier: AttentionTier; avatarState: BotAvatarState } {
	if (computer?.controlState === "waiting_human") return { tier: 1, avatarState: "waiting" };
	if (pendingApprovals > 0) return { tier: 2, avatarState: "waiting" };
	if (bot.status === "error" || hasFailedRun) return { tier: 3, avatarState: "error" };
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

interface BotRosterRowProps {
	bot: BotProfile;
	tierKind: "chief" | "sub";
	collapsed: boolean;
	selected: boolean;
	unread: number;
	pendingCount: number;
	pendingProposals: number;
	hasPendingExecutiveAttention: boolean;
	logErrors: number;
	working: boolean;
	tier: AttentionTier;
	avatarState: BotAvatarState;
	subtitle: string;
	errorSubtitle: string | null;
	lastMsgAt: number | undefined;
	now: number;
	timeLabels: {
		today: string;
		yesterday: string;
		justNow: string;
		minutesAgo: (count: number) => string;
	};
	onSelect: (botId: string) => void;
	onEdit?: (botId: string) => void;
}

const BotRosterRow = memo(function BotRosterRow({
	bot,
	tierKind,
	collapsed,
	selected,
	unread,
	pendingCount,
	pendingProposals,
	hasPendingExecutiveAttention,
	logErrors,
	working,
	tier,
	avatarState,
	subtitle,
	errorSubtitle,
	lastMsgAt,
	now,
	timeLabels,
	onSelect,
	onEdit,
}: BotRosterRowProps) {
	const t = useT();
	const attentionTotal = pendingCount + pendingProposals;
	const hasAnyAlert = attentionTotal > 0 || hasPendingExecutiveAttention || unread > 0 || logErrors > 0 || tier <= 3;

	if (collapsed) {
		return (
			<button
				type="button"
				title={`${bot.name}${bot.role ? ` · ${bot.role}` : ""}`}
				aria-label={bot.name}
				aria-current={selected ? "page" : undefined}
				onClick={() => onSelect(bot.id)}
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
				{hasAnyAlert && (
					<span
						data-bot-attention-dot={hasPendingExecutiveAttention ? bot.id : undefined}
						className={cx(
							"absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-(--omp-sidebar-bg)",
							tier === 1 || tier === 3 || logErrors > 0
								? "bg-(--omp-error)"
								: tier === 2 || attentionTotal > 0 || hasPendingExecutiveAttention
									? "bg-(--omp-warning)"
									: "bg-(--omp-accent)",
						)}
					/>
				)}
			</button>
		);
	}

	const isChief = tierKind === "chief";

	return (
		<div className="group/row relative">
			<button
				type="button"
				aria-current={selected ? "page" : undefined}
				onClick={() => onSelect(bot.id)}
				className={cx(
					"omp-bot-row flex w-full items-center text-left",
					isChief ? "gap-3 px-2.5 py-2.5" : "gap-2.5 px-2 py-2",
					onEdit && "pr-7",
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
						{lastMsgAt ? (
							<span
								title={formatBotExactDateTime(lastMsgAt)}
								className={cx(
									"shrink-0 text-omp-xxs tabular-nums",
									unread > 0 ? "font-medium text-(--omp-accent)" : "text-(--omp-dim)",
								)}
							>
								{formatBotRosterTime(lastMsgAt, now, timeLabels)}
							</span>
						) : null}
					</div>
					<div className="mt-0.5 flex items-center justify-between gap-1.5 text-omp-xxs text-(--omp-muted)">
						<div className="flex min-w-0 items-center gap-1.5">
							{working && <WorkingDots />}
							<span
								className={cx(
									"truncate",
									errorSubtitle
										? "font-medium text-(--omp-error)"
										: unread > 0 && "font-medium text-(--omp-text)",
								)}
							>
								{subtitle}
							</span>
						</div>
						<div className="flex shrink-0 items-center gap-1.5">
							{hasPendingExecutiveAttention && (
								<span
									data-bot-attention-dot={bot.id}
									title={t("bots.approvalNeeded")}
									aria-label={t("bots.approvalNeeded")}
									className="size-2 shrink-0 rounded-full bg-(--omp-warning)"
								/>
							)}
							{tier === 1 || tier === 3 ? (
								<AlertTriangle size={12} className="shrink-0 text-(--omp-error)" />
							) : attentionTotal > 0 ? (
								<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
									{attentionTotal}
								</span>
							) : unread > 0 ? (
								<span
									data-bot-unread-badge={bot.id}
									className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-bg-primary)"
								>
									{unread}
								</span>
							) : logErrors > 0 ? (
								<span
									title={t("bots.logs")}
									className="shrink-0 rounded-full bg-(--omp-error-dim) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-error)"
								>
									{logErrors > 99 ? "99+" : logErrors}
								</span>
							) : null}
						</div>
					</div>
				</div>
			</button>
			{onEdit && (
				<button
					type="button"
					aria-label={t("bots.settings")}
					title={t("bots.settings")}
					onClick={event => {
						event.stopPropagation();
						onEdit(bot.id);
					}}
					className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-(--omp-dim) opacity-0 transition-opacity hover:bg-(--omp-bg-elevated) hover:text-(--omp-text) group-hover/row:opacity-100 focus-visible:opacity-100"
				>
					<Settings2 size={12} />
				</button>
			)}
		</div>
	);
});

export function BotRosterSidebar({
	onOpenCreateBot,
	onOpenCreateGroup,
	onOpenSettings,
	onSelectTarget,
	onJumpToMessage,
	onEditTarget,
}: BotRosterSidebarProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionBaseUrl = useBotHostStore(s => (workspaceActive ? (s.connection?.baseUrl ?? "") : ""));
	const connectionState = useBotHostStore(s => (workspaceActive ? s.connectionState : "disconnected"));
	const connected = useBotHostStore(s => (workspaceActive ? s.connected : false));
	const connectionError = useBotHostStore(s => (workspaceActive ? s.error : null));
	const bots = useBotHostStore(s => (workspaceActive ? s.bots : EMPTY_BOTS));
	const groups = useBotHostStore(s => (workspaceActive ? s.groups : EMPTY_GROUPS));
	const groupSessions = useBotHostStore(s => (workspaceActive ? s.groupSessions : EMPTY_GROUP_SESSIONS));
	const runs = useBotHostStore(s => (workspaceActive ? s.runs : EMPTY_RUNS));
	const approvals = useBotHostStore(s => (workspaceActive ? s.approvals : EMPTY_APPROVALS));
	const routineProposals = useBotHostStore(s => (workspaceActive ? s.routineProposals : EMPTY_PROPOSALS));
	const briefings = useBotHostStore(s => (workspaceActive ? s.briefings : EMPTY_BRIEFINGS));
	const deferredApprovals = useBotHostStore(s => (workspaceActive ? s.deferredApprovals : EMPTY_DEFERRED_APPROVALS));
	const humanRequests = useBotHostStore(s => (workspaceActive ? s.humanRequests : EMPTY_HUMAN_REQUESTS));
	const unreadLogErrorsByBot = useBotHostStore(s => (workspaceActive ? s.unreadLogErrorsByBot : EMPTY_NUMBER_MAP));
	const computers = useBotHostStore(s => (workspaceActive ? s.computers : EMPTY_COMPUTERS));
	const messagesByBot = useBotHostStore(s => (workspaceActive ? s.messages : EMPTY_MESSAGES_MAP));
	const groupMessagesById = useBotHostStore(s => (workspaceActive ? s.groupMessages : EMPTY_GROUP_MESSAGES_MAP));
	const workingPhrases = useBotHostStore(s => (workspaceActive ? s.workingPhrases : EMPTY_STRING_MAP));
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const unreadCounts = useBotHostStore(s => (workspaceActive ? s.unreadCounts : EMPTY_NUMBER_MAP));
	const failedAttention = useBotHostStore(s => (workspaceActive ? s.failedAttention : EMPTY_STRING_MAP));
	const dismissedFailedRunIds = useBotHostStore(s => (workspaceActive ? s.dismissedFailedRunIds : EMPTY_TRUE_MAP));
	const targetSummaries = useBotHostStore(s => (workspaceActive ? s.targetSummaries : EMPTY_SUMMARIES_MAP));
	const activeBotId = useBotHostStore(s => (workspaceActive ? s.activeBotId : null));
	const activeTarget = useBotHostStore(s => (workspaceActive ? s.activeTarget : null));
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);
	const archiveGroup = useBotHostStore(s => s.archiveGroup);
	const requestJumpToRun = useBotHostStore(s => s.requestJumpToRun);
	const searchMessages = useBotHostStore(s => s.searchMessages);

	const connecting = useBotHostStore(s => (workspaceActive ? s.connecting : false));
	const isHostReady = hostMode === "local" || connectionState === "connected" || connected;
	const connectionDotClass =
		connectionError && connectionState !== "reconnecting"
			? "bg-(--omp-error)"
			: connectionState === "connecting" || connectionState === "reconnecting"
				? "bg-(--omp-warning)"
				: connectionState === "connected" || connected
					? "bg-(--omp-success)"
					: "bg-(--omp-border-strong)";

	const [collapsed, setCollapsed] = useState(() => (typeof window !== "undefined" ? window.innerWidth < 900 : false));
	const [archivedDrawerOpen, setArchivedDrawerOpen] = useState(false);
	const userToggledCollapseRef = useRef(false);
	const [query, setQuery] = useState("");
	const [messageHits, setMessageHits] = useState<BotMessageSearchHit[]>([]);
	const [searchingMessages, setSearchingMessages] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);
	const searchSeqRef = useRef(0);
	const hostKey = `${hostMode}:${connectionBaseUrl}`;
	const prevHostKeyRef = useRef(hostKey);
	const now = useMinuteTick(workspaceActive);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const activeQuery = collapsed ? "" : query.trim();

	// biome-ignore lint/correctness/useExhaustiveDependencies: invalidate & re-run message search when switching hosts or reconnecting
	useEffect(() => {
		if (!workspaceActive) return;
		if (prevHostKeyRef.current !== hostKey) {
			prevHostKeyRef.current = hostKey;
			setMessageHits([]);
		}
		if (activeQuery.length < 2) {
			searchSeqRef.current += 1;
			setMessageHits([]);
			setSearchingMessages(false);
			setSearchError(null);
			return;
		}
		const seq = ++searchSeqRef.current;
		setSearchingMessages(true);
		setSearchError(null);
		const timer = window.setTimeout(() => {
			void searchMessages(activeQuery, 16)
				.then(hits => {
					if (seq !== searchSeqRef.current) return;
					setMessageHits(hits);
				})
				.catch(err => {
					if (seq !== searchSeqRef.current) return;
					setMessageHits([]);
					setSearchError(err instanceof Error ? err.message : String(err));
				})
				.finally(() => {
					if (seq === searchSeqRef.current) setSearchingMessages(false);
				});
		}, 180);
		return () => {
			searchSeqRef.current += 1;
			window.clearTimeout(timer);
		};
	}, [workspaceActive, activeQuery, searchMessages, hostKey, isHostReady]);

	useEffect(() => {
		if (!workspaceActive || typeof window === "undefined") return;
		const onResize = () => {
			if (userToggledCollapseRef.current) return;
			setCollapsed(window.innerWidth < 900);
		};
		onResize();
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [workspaceActive]);

	useEffect(() => {
		if (!workspaceActive) return;
		let rafId: number | null = null;
		const onFocusSearch = () => {
			userToggledCollapseRef.current = true;
			setCollapsed(false);
			if (rafId !== null) cancelAnimationFrame(rafId);
			rafId = requestAnimationFrame(() => {
				rafId = null;
				searchInputRef.current?.focus();
				searchInputRef.current?.select();
			});
		};
		window.addEventListener("omp:bots-focus-search", onFocusSearch);
		return () => {
			window.removeEventListener("omp:bots-focus-search", onFocusSearch);
			if (rafId !== null) cancelAnimationFrame(rafId);
		};
	}, [workspaceActive]);

	const timeLabels = useMemo(
		() => ({
			today: t("bots.today"),
			yesterday: t("bots.yesterday"),
			justNow: t("bots.justNow"),
			minutesAgo: (count: number) => t("bots.minutesAgo", { count }),
		}),
		[t],
	);

	const pendingApprovalsByBot = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of approvals as BotApproval[]) {
			if (item.state === "pending" && !item.groupId) {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
			}
		}
		return counts;
	}, [approvals]);

	const pendingProposalsByBot = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of routineProposals as BotRoutineProposal[]) {
			if (item.state === "pending") {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
			}
		}
		return counts;
	}, [routineProposals]);

	const unreadBriefingsByBot = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of briefings) {
			if (item.tier !== "silent_log" && item.readAt === null) {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
			}
		}
		return counts;
	}, [briefings]);

	const pendingExecutiveByBot = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of deferredApprovals) {
			if (item.status === "pending") {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
			}
		}
		for (const item of humanRequests) {
			if (item.status === "pending") {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
			}
		}
		return counts;
	}, [deferredApprovals, humanRequests]);

	const pendingApprovalsByGroup = useMemo(() => {
		const counts = new Map<string, number>();
		for (const item of approvals as BotApproval[]) {
			if (item.state === "pending" && item.groupId) {
				counts.set(item.groupId, (counts.get(item.groupId) ?? 0) + 1);
			}
		}
		return counts;
	}, [approvals]);

	const latestRunAtByBot = useMemo(() => {
		const map = new Map<string, number>();
		for (const run of runs) {
			if (run.groupId) continue;
			const ts = run.endedAt ?? run.startedAt ?? run.createdAt;
			const prev = map.get(run.botId) ?? 0;
			if (ts > prev) map.set(run.botId, ts);
		}
		return map;
	}, [runs]);

	const latestRunAtByGroup = useMemo(() => {
		const map = new Map<string, number>();
		for (const run of runs) {
			if (!run.groupId) continue;
			const ts = run.endedAt ?? run.startedAt ?? run.createdAt;
			const prev = map.get(run.groupId) ?? 0;
			if (ts > prev) map.set(run.groupId, ts);
		}
		return map;
	}, [runs]);

	const activeRunBotIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of runs) {
			if (run.state === "running" && !run.groupId) set.add(run.botId);
		}
		return set;
	}, [runs]);

	const activeRunGroupIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of runs) {
			if (run.state === "running" && run.groupId) set.add(run.groupId);
		}
		return set;
	}, [runs]);

	const failedRunByBot = useMemo(() => {
		const latestByBot = new Map<string, BotRun>();
		for (const run of runs) {
			if (run.groupId || run.state === "skipped_overlap") continue;
			const ts = run.endedAt ?? run.createdAt;
			const prev = latestByBot.get(run.botId);
			if (!prev || ts > (prev.endedAt ?? prev.createdAt)) {
				latestByBot.set(run.botId, run);
			}
		}
		const failed = new Map<string, BotRun>();
		for (const [botId, latest] of latestByBot) {
			if (latest.state !== "failed" || dismissedFailedRunIds[latest.id]) continue;
			const failedAt = latest.endedAt ?? latest.createdAt;
			const msgs = messagesByBot[botId] ?? [];
			let newerAssistant: BotMessage | undefined;
			for (let i = msgs.length - 1; i >= 0; i -= 1) {
				const m = msgs[i];
				if (m && m.role === "assistant" && m.runId !== latest.id) {
					newerAssistant = m;
					break;
				}
			}
			if (newerAssistant && newerAssistant.createdAt > failedAt) continue;
			failed.set(botId, latest);
		}
		return failed;
	}, [runs, messagesByBot, dismissedFailedRunIds]);

	const failedRunByGroup = useMemo(() => {
		const runsByGroup = new Map<string, BotRun[]>();
		for (const run of runs) {
			if (!run.groupId || run.state === "skipped_overlap") continue;
			const list = runsByGroup.get(run.groupId) ?? [];
			list.push(run);
			runsByGroup.set(run.groupId, list);
		}
		const failed = new Map<string, BotRun>();
		for (const [groupId, list] of runsByGroup) {
			const gMsgs = groupMessagesById[groupId] ?? [];
			let latestUser: BotGroupMessage | undefined;
			for (let i = gMsgs.length - 1; i >= 0; i -= 1) {
				if (gMsgs[i]?.senderKind === "user") {
					latestUser = gMsgs[i];
					break;
				}
			}
			const turnStart = latestUser?.createdAt ?? 0;
			const latestByBot = new Map<string, BotRun>();
			for (const run of list) {
				if (turnStart > 0 && run.createdAt < turnStart) continue;
				const prev = latestByBot.get(run.botId);
				if (!prev || (run.endedAt ?? run.createdAt) > (prev.endedAt ?? prev.createdAt)) {
					latestByBot.set(run.botId, run);
				}
			}
			let latestFailed: BotRun | null = null;
			for (const run of latestByBot.values()) {
				if (run.state !== "failed" || dismissedFailedRunIds[run.id]) continue;
				const failedAt = run.endedAt ?? run.createdAt;
				let newerReply: BotGroupMessage | undefined;
				for (let i = gMsgs.length - 1; i >= 0; i -= 1) {
					const m = gMsgs[i];
					if (m && m.senderKind === "bot" && m.senderBotId === run.botId && m.runId !== run.id) {
						newerReply = m;
						break;
					}
				}
				if (newerReply && newerReply.createdAt > failedAt) continue;
				if (!latestFailed || failedAt > (latestFailed.endedAt ?? latestFailed.createdAt)) {
					latestFailed = run;
				}
			}
			if (latestFailed) failed.set(groupId, latestFailed);
		}
		return failed;
	}, [runs, groupMessagesById, dismissedFailedRunIds]);

	const botsById = useMemo(() => {
		const map = new Map<string, BotProfile>();
		for (const b of bots) map.set(b.id, b);
		return map;
	}, [bots]);

	const effectiveTarget = useMemo(() => {
		if (activeTarget?.kind === "group" && groups.some(g => g.id === activeTarget.id)) {
			return activeTarget;
		}
		const resolvedBotId = activeTarget?.kind === "bot" ? activeTarget.id : activeBotId;
		const resolvedBot = (resolvedBotId ? botsById.get(resolvedBotId) : undefined) ?? bots[0] ?? null;
		return resolvedBot ? ({ kind: "bot", id: resolvedBot.id } as const) : null;
	}, [activeTarget, activeBotId, groups, botsById, bots]);

	// Explicit 2-tier hierarchy: Chief Orchestrator (top level) -> Specialist Sub-Bots (subordinate tier).
	const rawChiefBot = useMemo(() => bots.find(b => b.isMain) ?? null, [bots]);
	const chiefBot = useMemo(() => {
		if (!rawChiefBot) return null;
		const needle = activeQuery.toLowerCase();
		if (!needle) return rawChiefBot;
		return rawChiefBot.name.toLowerCase().includes(needle) || (rawChiefBot.role ?? "").toLowerCase().includes(needle)
			? rawChiefBot
			: null;
	}, [rawChiefBot, activeQuery]);

	const subBots = useMemo(() => {
		const needle = activeQuery.toLowerCase();
		const rest = rawChiefBot ? bots.filter(b => b.id !== rawChiefBot.id) : bots;
		const filtered = !needle
			? rest
			: rest.filter(b => b.name.toLowerCase().includes(needle) || (b.role ?? "").toLowerCase().includes(needle));
		return [...filtered].sort((a, b) => {
			const aPending =
				(pendingApprovalsByBot.get(a.id) ?? 0) +
				(pendingProposalsByBot.get(a.id) ?? 0) +
				(pendingExecutiveByBot.get(a.id) ?? 0);
			const bPending =
				(pendingApprovalsByBot.get(b.id) ?? 0) +
				(pendingProposalsByBot.get(b.id) ?? 0) +
				(pendingExecutiveByBot.get(b.id) ?? 0);
			const aUnread = Math.max(unreadCounts[`bot:${a.id}`] ?? 0, unreadBriefingsByBot.get(a.id) ?? 0);
			const bUnread = Math.max(unreadCounts[`bot:${b.id}`] ?? 0, unreadBriefingsByBot.get(b.id) ?? 0);
			const aWorking = activeRunBotIds.has(a.id) || a.status === "provisioning";
			const bWorking = activeRunBotIds.has(b.id) || b.status === "provisioning";
			const aFailed = Boolean(failedRunByBot.get(a.id) || failedAttention[`bot:${a.id}`]);
			const bFailed = Boolean(failedRunByBot.get(b.id) || failedAttention[`bot:${b.id}`]);
			const aTier = computeBotAttention(a, computers[a.id], aPending, aUnread, aWorking, aFailed).tier;
			const bTier = computeBotAttention(b, computers[b.id], bPending, bUnread, bWorking, bFailed).tier;
			if (aTier !== bTier) return aTier - bTier;
			const aMsgs = messagesByBot[a.id];
			const bMsgs = messagesByBot[b.id];
			const aActivity = Math.max(
				aMsgs && aMsgs.length > 0 ? (aMsgs[aMsgs.length - 1]?.createdAt ?? 0) : 0,
				targetSummaries[`bot:${a.id}`]?.lastMessageAt ?? 0,
				latestRunAtByBot.get(a.id) ?? 0,
			);
			const bActivity = Math.max(
				bMsgs && bMsgs.length > 0 ? (bMsgs[bMsgs.length - 1]?.createdAt ?? 0) : 0,
				targetSummaries[`bot:${b.id}`]?.lastMessageAt ?? 0,
				latestRunAtByBot.get(b.id) ?? 0,
			);
			if (aActivity !== bActivity) return bActivity - aActivity;
			return b.updatedAt - a.updatedAt;
		});
	}, [
		bots,
		rawChiefBot,
		activeQuery,
		pendingApprovalsByBot,
		pendingProposalsByBot,
		pendingExecutiveByBot,
		unreadBriefingsByBot,
		unreadCounts,
		activeRunBotIds,
		failedRunByBot,
		failedAttention,
		targetSummaries,
		computers,
		messagesByBot,
		latestRunAtByBot,
	]);

	const activeSessionByGroup = useMemo(() => {
		const map = new Map<string, BotGroupSession>();
		for (const session of groupSessions) {
			if (session.status === "running" && !map.has(session.groupId)) {
				map.set(session.groupId, session);
			}
		}
		return map;
	}, [groupSessions]);

	const { activeGroupsList, archivedGroupsList } = useMemo(() => {
		const needle = activeQuery.toLowerCase();
		const filtered = !needle
			? groups
			: groups.filter(g => g.name.toLowerCase().includes(needle) || g.notice.toLowerCase().includes(needle));
		const active: BotGroup[] = [];
		const archived: BotGroup[] = [];
		for (const g of filtered) {
			if (g.archived) archived.push(g);
			else active.push(g);
		}
		const groupActivityAt = (g: BotGroup) => {
			const msgs = groupMessagesById[g.id];
			return Math.max(
				msgs && msgs.length > 0 ? (msgs[msgs.length - 1]?.createdAt ?? 0) : 0,
				targetSummaries[`group:${g.id}`]?.lastMessageAt ?? 0,
				latestRunAtByGroup.get(g.id) ?? 0,
			);
		};
		active.sort((a, b) => {
			const aLiveSession = activeSessionByGroup.has(a.id);
			const bLiveSession = activeSessionByGroup.has(b.id);
			if (aLiveSession !== bLiveSession) return aLiveSession ? -1 : 1;
			const aPending = pendingApprovalsByGroup.get(a.id) ?? 0;
			const bPending = pendingApprovalsByGroup.get(b.id) ?? 0;
			if (aPending > 0 !== bPending > 0) return aPending > 0 ? -1 : 1;
			const aFailed = Boolean(failedRunByGroup.get(a.id) || failedAttention[`group:${a.id}`]);
			const bFailed = Boolean(failedRunByGroup.get(b.id) || failedAttention[`group:${b.id}`]);
			if (aFailed !== bFailed) return aFailed ? -1 : 1;
			const aWorking = activeRunGroupIds.has(a.id);
			const bWorking = activeRunGroupIds.has(b.id);
			if (aWorking !== bWorking) return aWorking ? -1 : 1;
			const aUnread = unreadCounts[`group:${a.id}`] ?? 0;
			const bUnread = unreadCounts[`group:${b.id}`] ?? 0;
			if (aUnread > 0 !== bUnread > 0) return aUnread > 0 ? -1 : 1;
			const aActivity = groupActivityAt(a);
			const bActivity = groupActivityAt(b);
			if (aActivity !== bActivity) return bActivity - aActivity;
			return b.updatedAt - a.updatedAt;
		});
		archived.sort((a, b) => {
			const aActivity = groupActivityAt(a);
			const bActivity = groupActivityAt(b);
			if (aActivity !== bActivity) return bActivity - aActivity;
			return b.updatedAt - a.updatedAt;
		});
		return { activeGroupsList: active, archivedGroupsList: archived };
	}, [
		groups,
		activeQuery,
		activeSessionByGroup,
		pendingApprovalsByGroup,
		failedRunByGroup,
		failedAttention,
		activeRunGroupIds,
		unreadCounts,
		groupMessagesById,
		targetSummaries,
		latestRunAtByGroup,
	]);

	const modeLabel =
		hostMode === "local-docker"
			? t("bots.mode.docker")
			: hostMode === "remote"
				? t("bots.mode.remote")
				: t("bots.mode.local");

	const selectTarget = useMemo(
		() => (target: { kind: "bot" | "group"; id: string }) => {
			if (onSelectTarget) onSelectTarget(target);
			else setActiveTarget(target);
		},
		[onSelectTarget, setActiveTarget],
	);
	const handleSelectBot = useMemo(() => (botId: string) => selectTarget({ kind: "bot", id: botId }), [selectTarget]);
	const handleEditBot = useMemo(
		() => (onEditTarget ? (botId: string) => onEditTarget({ kind: "bot", id: botId }) : undefined),
		[onEditTarget],
	);

	const renderBotRow = (bot: BotProfile, tierKind: "chief" | "sub") => {
		const selected = effectiveTarget?.kind === "bot" && effectiveTarget.id === bot.id;
		const targetKey = `bot:${bot.id}`;
		const unread = Math.max(unreadCounts[targetKey] ?? 0, unreadBriefingsByBot.get(bot.id) ?? 0);
		const pendingCount = pendingApprovalsByBot.get(bot.id) ?? 0;
		const pendingProposals = pendingProposalsByBot.get(bot.id) ?? 0;
		const pendingExecutive = pendingExecutiveByBot.get(bot.id) ?? 0;
		const hasPendingExecutiveAttention = pendingExecutive > 0;
		const logErrors = unreadLogErrorsByBot[bot.id] ?? 0;
		const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
		const failedRun = failedRunByBot.get(bot.id);
		const hasFailed = Boolean(failedRun || failedAttention[targetKey]);
		const { tier, avatarState } = computeBotAttention(
			bot,
			computers[bot.id],
			pendingCount + pendingProposals + pendingExecutive,
			unread,
			working,
			hasFailed,
		);
		const phrase = workingPhrases[bot.id];
		const botMsgs = messagesByBot[bot.id];
		const summary = targetSummaries[targetKey];
		const lastBotMsgAt = botMsgs && botMsgs.length > 0 ? (botMsgs[botMsgs.length - 1]?.createdAt ?? 0) : 0;
		const summaryAt = summary?.lastMessageAt ?? 0;
		const msgSnippet = latestPreviewText(botMsgs);
		const lastSnippet =
			summary?.lastPreview && summaryAt > lastBotMsgAt
				? summary.lastPreview
				: (msgSnippet ?? summary?.lastPreview ?? null);
		const lastMsgAt = Math.max(lastBotMsgAt, summaryAt, latestRunAtByBot.get(bot.id) ?? 0) || undefined;
		const errorSubtitle = !working ? failedRun?.error || failedAttention[targetKey] || null : null;
		const subtitle = working
			? (displayPrefs.showToolSteps ? phrase : undefined) || t("bots.thinking")
			: errorSubtitle || lastSnippet || bot.role || t("bots.idle");

		return (
			<BotRosterRow
				key={bot.id}
				bot={bot}
				tierKind={tierKind}
				collapsed={collapsed}
				selected={selected}
				unread={unread}
				pendingCount={pendingCount}
				pendingProposals={pendingProposals}
				hasPendingExecutiveAttention={hasPendingExecutiveAttention}
				logErrors={logErrors}
				working={working}
				tier={tier}
				avatarState={avatarState}
				subtitle={subtitle}
				errorSubtitle={errorSubtitle}
				lastMsgAt={lastMsgAt}
				now={now}
				timeLabels={timeLabels}
				onSelect={handleSelectBot}
				onEdit={handleEditBot}
			/>
		);
	};

	const hasSearchQuery = activeQuery.length > 0;
	const archivedExpanded = archivedDrawerOpen || (hasSearchQuery && archivedGroupsList.length > 0);
	const searchEmpty =
		hasSearchQuery &&
		!searchingMessages &&
		!searchError &&
		!chiefBot &&
		subBots.length === 0 &&
		activeGroupsList.length === 0 &&
		archivedGroupsList.length === 0 &&
		messageHits.length === 0;

	return (
		<aside
			aria-label={t("bots.rosterLabel")}
			className={cx(
				"omp-bot-sidebar flex h-full shrink-0 flex-col overflow-hidden transition-[width] duration-(--omp-motion-med) ease-out",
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
								<span className={cx("size-1.5 shrink-0 rounded-full", connectionDotClass)} />
							)}
						</button>
						<button
							type="button"
							aria-label={t("bots.collapseRoster")}
							title={t("bots.collapseRoster")}
							onClick={() => {
								userToggledCollapseRef.current = true;
								setCollapsed(true);
							}}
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
						onClick={() => {
							userToggledCollapseRef.current = true;
							setCollapsed(false);
						}}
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
							ref={searchInputRef}
							type="search"
							data-bot-roster-search=""
							value={query}
							onChange={event => setQuery(event.target.value)}
							onKeyDown={event => {
								if (event.key !== "Escape" || isImeKeyEvent(event)) return;
								if (query.length > 0) {
									event.preventDefault();
									event.stopPropagation();
									setQuery("");
								}
							}}
							placeholder={t("bots.searchPlaceholder")}
							aria-label={t("bots.searchPlaceholder")}
							className="h-8 w-full rounded-lg border border-(--omp-border-muted)/70 bg-(--omp-input-bg) pr-7 pl-8 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) transition-colors focus:border-(--omp-input-focus-border) focus:outline-none [&::-webkit-search-cancel-button]:appearance-none"
						/>
						{query.length > 0 && (
							<button
								type="button"
								aria-label={t("common.clear")}
								onClick={() => {
									setQuery("");
									searchInputRef.current?.focus();
								}}
								className="absolute right-1.5 flex size-5 items-center justify-center rounded-md text-(--omp-dim) transition-colors hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)"
							>
								<X size={12} />
							</button>
						)}
					</div>
				</div>
			)}

			{/* Hierarchical conversation roster: Chief (Tier 1) -> Specialist Sub-Bots (Tier 2) -> Group Chats */}
			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2.5 py-1.5">
				{searchEmpty && !collapsed && (
					<div className="rounded-xl border border-dashed border-(--omp-border) px-3 py-6 text-center text-omp-xs text-(--omp-muted)">
						<p>{t("bots.searchEmpty")}</p>
						<button
							type="button"
							onClick={() => setQuery("")}
							className="mt-2 text-omp-xxs font-medium text-(--omp-accent) hover:underline"
						>
							{t("common.reset")}
						</button>
					</div>
				)}
				{/* Tier 1: Primary Chief Orchestrator (pinned top, clean hairline divider below) */}
				{chiefBot && (
					<div className={cx(!collapsed && "border-b border-(--omp-border-muted)/70 pb-3")}>
						{!collapsed && (
							<div className="mb-1 px-2 text-omp-xxs font-medium text-(--omp-dim)">
								{t("bots.orchestratorSection")}
							</div>
						)}
						{renderBotRow(chiefBot, "chief")}
						{collapsed && (subBots.length > 0 || activeGroupsList.length > 0) && (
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
								disabled={!isHostReady}
								onClick={onOpenCreateBot}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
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
						{bots.length === 0 && !collapsed && !hasSearchQuery && !connecting && (
							<div className="rounded-xl border border-dashed border-(--omp-border) p-3.5 text-center text-omp-xs text-(--omp-muted)">
								<p>{isHostReady ? t("bots.empty") : t("bots.connectBody")}</p>
								{isHostReady ? (
									<Button className="mt-2.5" size="sm" variant="secondary" onClick={onOpenCreateBot}>
										<Plus size={13} className="mr-1" />
										{t("bots.create")}
									</Button>
								) : (
									<Button className="mt-2.5" size="sm" variant="secondary" onClick={onOpenSettings}>
										<Settings size={13} className="mr-1" />
										{t("bots.hostSettings")}
									</Button>
								)}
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
								disabled={!isHostReady || bots.length === 0}
								onClick={onOpenCreateGroup}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
							>
								<Plus size={14} />
							</button>
						</div>
					)}
					<div className="flex flex-col gap-0.5">
						{activeGroupsList.map(group => {
							const selected = effectiveTarget?.kind === "group" && effectiveTarget.id === group.id;
							const targetKey = `group:${group.id}`;
							const unread = unreadCounts[targetKey] ?? 0;
							const liveSession = activeSessionByGroup.get(group.id) ?? null;
							const isMission = group.kind === "mission";
							const memberBots = group.memberIds
								.map(id => botsById.get(id))
								.filter((b): b is BotProfile => Boolean(b));
							const gMsgs = groupMessagesById[group.id];
							const summary = targetSummaries[targetKey];
							const lastGroupMsg = gMsgs && gMsgs.length > 0 ? gMsgs[gMsgs.length - 1] : undefined;
							const lastGroupAt =
								Math.max(
									lastGroupMsg?.createdAt ?? 0,
									summary?.lastMessageAt ?? 0,
									latestRunAtByGroup.get(group.id) ?? 0,
									liveSession?.startedAt ?? 0,
								) || undefined;
							const groupPending = pendingApprovalsByGroup.get(group.id) ?? 0;
							const groupWorking = Boolean(liveSession) || activeRunGroupIds.has(group.id);
							const groupFailedRun = failedRunByGroup.get(group.id);
							const groupErrorText = !groupWorking
								? groupFailedRun?.error || failedAttention[targetKey] || null
								: null;
							const hasGroupFailed = Boolean(groupFailedRun || failedAttention[targetKey]);
							const groupSnippet = latestPreviewText(gMsgs) ?? summary?.lastPreview ?? null;
							const groupSubtitle = liveSession
								? t("bots.groupSession.sidebarLive", {
										current: Math.max(1, liveSession.currentRound),
										max: Math.max(1, liveSession.maxRounds),
									})
								: groupWorking
									? t("bots.thinking")
									: groupErrorText ||
										groupSnippet ||
										t("bots.groupMemberCount", { count: group.memberIds.length });
							if (collapsed) {
								return (
									<button
										key={group.id}
										type="button"
										title={group.name}
										aria-label={group.name}
										aria-current={selected ? "page" : undefined}
										onClick={() => selectTarget({ kind: "group", id: group.id })}
										className={cx(
											"omp-bot-row relative mx-auto flex size-11 items-center justify-center",
											selected && "omp-bot-row-active",
										)}
									>
										<RoomAvatar members={memberBots} size={32} />
										{(liveSession || hasGroupFailed || groupPending > 0 || unread > 0) && (
											<span
												className={cx(
													"absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-(--omp-sidebar-bg)",
													liveSession
														? "omp-bot-node-live bg-(--omp-accent)"
														: hasGroupFailed
															? "bg-(--omp-error)"
															: groupPending > 0
																? "bg-(--omp-warning)"
																: "bg-(--omp-accent)",
												)}
											/>
										)}
									</button>
								);
							}
							const canQuickArchive = isMission && !liveSession;
							const hasTwoHoverActions = canQuickArchive && Boolean(onEditTarget);
							return (
								<div key={group.id} className="group/row relative">
									<button
										type="button"
										aria-current={selected ? "page" : undefined}
										onClick={() => selectTarget({ kind: "group", id: group.id })}
										className={cx(
											"omp-bot-row flex w-full items-center gap-3 px-2.5 py-2.5 text-left",
											hasTwoHoverActions ? "pr-13" : (onEditTarget || canQuickArchive) && "pr-7",
											selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
										)}
									>
										<RoomAvatar members={memberBots} size={34} />
										<div className="min-w-0 flex-1">
											<div className="flex items-center justify-between gap-1.5">
												<div className="flex min-w-0 items-center gap-1.5">
													<span className="truncate text-omp-sm font-medium text-(--omp-text)">
														{group.name}
													</span>
													{isMission && (
														<span
															title={t("bots.groupSession.missionBadge")}
															className="shrink-0 rounded-md bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-accent)"
														>
															{t("bots.groupSession.missionBadge")}
														</span>
													)}
												</div>
												{lastGroupAt ? (
													<span
														title={formatBotExactDateTime(lastGroupAt)}
														className={cx(
															"shrink-0 text-omp-xxs tabular-nums",
															unread > 0 ? "font-medium text-(--omp-accent)" : "text-(--omp-dim)",
														)}
													>
														{formatBotRosterTime(lastGroupAt, now, timeLabels)}
													</span>
												) : null}
											</div>
											<div className="mt-0.5 flex items-center justify-between gap-1.5 text-omp-xxs text-(--omp-muted)">
												<div className="flex min-w-0 items-center gap-1.5">
													{liveSession ? (
														<span
															data-group-live-pulse={group.id}
															className="omp-bot-node-live ml-0.5 size-1.5 shrink-0 rounded-full bg-(--omp-accent)"
														/>
													) : (
														groupWorking && <WorkingDots />
													)}
													<span
														className={cx(
															"truncate",
															liveSession
																? "font-medium text-(--omp-accent)"
																: groupErrorText
																	? "font-medium text-(--omp-error)"
																	: unread > 0 && "font-medium text-(--omp-text)",
														)}
													>
														{groupSubtitle}
													</span>
												</div>
												{hasGroupFailed ? (
													<AlertTriangle size={12} className="shrink-0 text-(--omp-error)" />
												) : groupPending > 0 ? (
													<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
														{groupPending}
													</span>
												) : unread > 0 ? (
													<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-bg-primary)">
														{unread}
													</span>
												) : null}
											</div>
										</div>
									</button>
									<div className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
										{canQuickArchive && (
											<button
												type="button"
												aria-label={t("bots.groupSession.archive")}
												title={t("bots.groupSession.archive")}
												onClick={event => {
													event.stopPropagation();
													void archiveGroup(group.id, true).catch(err => {
														toast({
															variant: "error",
															title: t("bots.actionFailed"),
															message: botErrorMessage(err),
														});
													});
												}}
												className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)"
											>
												<Archive size={12} />
											</button>
										)}
										{onEditTarget && (
											<button
												type="button"
												aria-label={t("bots.groupSettings")}
												title={t("bots.groupSettings")}
												onClick={event => {
													event.stopPropagation();
													onEditTarget({ kind: "group", id: group.id });
												}}
												className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)"
											>
												<Settings2 size={12} />
											</button>
										)}
									</div>
								</div>
							);
						})}

						{/* Collapsed disclosure drawer for archived war-rooms */}
						{!collapsed && archivedGroupsList.length > 0 && (
							<div className="mt-1">
								<button
									type="button"
									aria-expanded={archivedExpanded}
									data-archived-groups-toggle=""
									onClick={() => setArchivedDrawerOpen(prev => !prev)}
									className="omp-bot-row flex w-full items-center gap-1.5 px-2 py-1.5 text-omp-xxs font-medium text-(--omp-dim) hover:text-(--omp-text)"
								>
									{archivedExpanded ? (
										<ChevronDown size={12} className="shrink-0" />
									) : (
										<ChevronRight size={12} className="shrink-0" />
									)}
									<Archive size={11} className="shrink-0" />
									<span className="truncate">
										{t("bots.groupSession.archivedDrawer", { count: archivedGroupsList.length })}
									</span>
								</button>
								{archivedExpanded && (
									<div className="mt-0.5 flex flex-col gap-0.5 pl-1">
										{archivedGroupsList.map(group => {
											const selected = effectiveTarget?.kind === "group" && effectiveTarget.id === group.id;
											const memberBots = group.memberIds
												.map(id => botsById.get(id))
												.filter((b): b is BotProfile => Boolean(b));
											return (
												<div key={group.id} className="group/row relative">
													<button
														type="button"
														aria-current={selected ? "page" : undefined}
														onClick={() => selectTarget({ kind: "group", id: group.id })}
														className={cx(
															"omp-bot-row flex w-full items-center gap-2.5 px-2 py-1.5 pr-8 text-left opacity-75 hover:opacity-100",
															selected
																? "omp-bot-row-active text-(--omp-text) opacity-100"
																: "text-(--omp-muted)",
														)}
													>
														<RoomAvatar members={memberBots} size={24} />
														<span className="min-w-0 flex-1 truncate text-omp-xs font-medium">
															{group.name}
														</span>
													</button>
													<button
														type="button"
														aria-label={t("bots.groupSession.unarchive")}
														title={t("bots.groupSession.unarchive")}
														onClick={event => {
															event.stopPropagation();
															void archiveGroup(group.id, false).catch(err => {
																toast({
																	variant: "error",
																	title: t("bots.actionFailed"),
																	message: botErrorMessage(err),
																});
															});
														}}
														className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-(--omp-dim) opacity-0 transition-opacity hover:bg-(--omp-bg-elevated) hover:text-(--omp-text) group-hover/row:opacity-100 focus-visible:opacity-100"
													>
														<ArchiveRestore size={12} />
													</button>
												</div>
											);
										})}
									</div>
								)}
							</div>
						)}
					</div>
				</div>

				{/* Cross-Bot Message Search Results (shown when searching >= 2 chars) */}
				{!collapsed && query.trim().length >= 2 && (messageHits.length > 0 || searchingMessages || searchError) && (
					<div className="border-t border-(--omp-border-muted)/70 pt-2.5" data-bot-message-search-results="">
						<div className="mb-1 flex items-center justify-between px-2">
							<span className="inline-flex items-center gap-1 text-omp-xxs font-medium text-(--omp-dim)">
								<MessageSquare size={11} />
								{t("bots.searchMessagesSection")}
							</span>
							{!searchingMessages && !searchError && (
								<span className="text-omp-xxs tabular-nums text-(--omp-dim)">{messageHits.length}</span>
							)}
						</div>
						{searchError ? (
							<div className="px-2 py-1.5 text-omp-xxs text-(--omp-error)">{searchError}</div>
						) : searchingMessages && messageHits.length === 0 ? (
							<div className="px-2 py-2 text-omp-xxs text-(--omp-muted)">{t("common.loading")}</div>
						) : (
							<div className="flex flex-col gap-0.5">
								{messageHits.map(hit => {
									const targetName =
										hit.targetKind === "group"
											? (groups.find(g => g.id === hit.targetId)?.name ?? hit.targetId)
											: (botsById.get(hit.targetId)?.name ?? hit.targetId);
									return (
										<button
											key={`${hit.targetKind}:${hit.targetId}:${hit.messageId}`}
											type="button"
											onClick={() => {
												const target = { kind: hit.targetKind, id: hit.targetId };
												if (onJumpToMessage) {
													onJumpToMessage(target, hit.runId, hit.messageId);
												} else {
													requestJumpToRun(target, hit.runId, hit.messageId);
												}
											}}
											className="omp-bot-row flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left"
										>
											<div className="flex w-full min-w-0 items-center justify-between gap-1.5 text-omp-xxs">
												<span className="min-w-0 truncate font-medium text-(--omp-text)">{targetName}</span>
												<span className="shrink-0 tabular-nums text-(--omp-dim)">
													{formatBotRosterTime(hit.createdAt, now, timeLabels)}
												</span>
											</div>
											<div className="line-clamp-2 w-full min-w-0 break-words text-omp-xxs leading-snug text-(--omp-muted) [overflow-wrap:anywhere]">
												<span className="font-medium text-(--omp-text-secondary)">{hit.senderName}: </span>
												{hit.snippet}
											</div>
										</button>
									);
								})}
							</div>
						)}
					</div>
				)}
			</div>

			{/* Compact collapsed-only rail actions: keep + Bot, + Group, and Host Settings reachable (#37) */}
			{collapsed && (
				<div className="flex flex-col items-center gap-1 border-t border-(--omp-border-muted) p-2">
					<button
						type="button"
						aria-label={t("bots.newBotShort")}
						title={t("bots.newBotShort")}
						disabled={!isHostReady}
						onClick={onOpenCreateBot}
						className="omp-bot-row flex size-9 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
					>
						<Plus size={16} />
					</button>
					<button
						type="button"
						aria-label={t("bots.newGroupShort")}
						title={t("bots.newGroupShort")}
						disabled={!isHostReady || bots.length === 0}
						onClick={onOpenCreateGroup}
						className="omp-bot-row flex size-9 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
					>
						<Users size={15} />
					</button>
					<button
						type="button"
						aria-label={t("bots.hostSettings")}
						title={t("bots.hostSettings")}
						onClick={onOpenSettings}
						className="omp-bot-row relative flex size-9 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
					>
						<Settings size={15} />
						{hostMode !== "local" && (
							<span className={cx("absolute top-2 right-2 size-1.5 rounded-full", connectionDotClass)} />
						)}
					</button>
				</div>
			)}
		</aside>
	);
}
