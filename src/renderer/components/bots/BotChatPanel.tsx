import {
	AlertTriangle,
	ArrowDown,
	ArrowUp,
	CalendarClock,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	GitBranch,
	Hand,
	Monitor,
	Paperclip,
	Plug,
	RotateCw,
	ShieldAlert,
	Sparkles,
	Square,
	X,
} from "lucide-react";
import {
	type ClipboardEvent,
	type DragEvent,
	Fragment,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import { isHiddenBotStubMessage } from "../../../shared/bot-message-preview";
import type {
	BotApproval,
	BotAttachment,
	BotDelegation,
	BotMessage,
	BotProfile,
	BotRoutineProposal,
	BotRun,
	BotToolStep,
} from "../../../shared/bot-protocol";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { useLang, useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { insertQuote, toBlockquote } from "../../lib/quote-selection";
import { useBotHostStore } from "../../stores/bot-host";
import { useInputHistoryStore } from "../../stores/input-history";
import { useUiStore } from "../../stores/ui";
import { StreamingMarkdown } from "../chat/StreamingText";
import { TranscriptQuoteAction } from "../chat/TranscriptQuoteAction";
import { Button } from "../common";
import { Collapse } from "../common/Collapse";
import { Glide } from "../common/Glide";
import { BotAvatar, inferBotAvatarState } from "./avatar/BotAvatar";
import {
	BotAttachmentTray,
	BotMessageAttachments,
	readBotAttachmentsFromFiles,
	revokeAttachmentBlobUrls,
} from "./BotAttachments";
import { BotConnectorPopover } from "./BotConnectorPopover";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotComposerQuickControls, BotInlineFindBar, BotMessageActionBar } from "./BotMessageActions";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import {
	formatBotDateDivider,
	formatBotExactDateTime,
	formatBotMessageTimestamp,
	formatClockTime,
	isSameCalendarDay,
	shouldBreakMessageGroup,
	shouldShowTimeGapDivider,
} from "./bot-time";
import { DelegationCard } from "./DelegationCard";
import { formatRiskReasonLabel, friendlyToolProgressLabel } from "./delegation-format";
import { RoutineProposalCard } from "./RoutineProposalCard";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export type BotDrawerTab = "computer" | "routines" | "activity" | "settings";

export interface BotChatPanelProps {
	bot: BotProfile;
	onOpenDrawer?: (tab: BotDrawerTab) => void;
}

const SCROLL_BOTTOM_THRESHOLD = 80;
const JUMP_TO_LATEST_SHOW_THRESHOLD = 160;
const AUTO_RECEIPT_WINDOW_MS = 90 * 1000;
const EMPTY_MESSAGES: BotMessage[] = [];
const EMPTY_ATTACHMENTS: BotAttachment[] = [];

function formatApprovalCountdown(ms: number): string {
	const totalSec = Math.max(0, Math.ceil(ms / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
	return `${secs}s`;
}

export function BotChatPanel({ bot, onOpenDrawer }: BotChatPanelProps) {
	const t = useT();
	const { lang } = useLang();
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const targetKey = `bot:${bot.id}`;
	const rawMessages = useBotHostStore(s => s.messages[bot.id]);
	const messagesLoaded = useBotHostStore(s => Boolean(s.messagesLoadedByBot[bot.id]));
	const messages = rawMessages ?? EMPTY_MESSAGES;
	const streamingText = useBotHostStore(s => s.streaming[bot.id] ?? "");
	const runs = useBotHostStore(s => s.runs);
	const approvals = useBotHostStore(s => s.approvals);
	const routineProposals = useBotHostStore(s => s.routineProposals);
	const bots = useBotHostStore(s => s.bots);
	const delegations = useBotHostStore(s => s.delegations);
	const toolSteps = useBotHostStore(s => s.toolSteps);
	const computer = useBotHostStore(s => s.computers[bot.id]);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const hostMode = useBotHostStore(s => s.hostMode);
	const workingPhrase = useBotHostStore(s => s.workingPhrases[bot.id]);
	const dismissedFailedRunIds = useBotHostStore(s => s.dismissedFailedRunIds);
	const storedDraft = useBotHostStore(s => s.draftsByTarget[targetKey]);
	const unreadDividerMessageId = useBotHostStore(s => s.unreadDividerMessageIdByTarget[targetKey]);
	const jumpToRunRequest = useBotHostStore(s => s.jumpToRunRequest);
	const sendMessage = useBotHostStore(s => s.sendMessage);
	const runRoutine = useBotHostStore(s => s.runRoutine);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const setActiveBotId = useBotHostStore(s => s.setActiveBotId);
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const clearTargetDraft = useBotHostStore(s => s.clearTargetDraft);
	const dismissFailedRun = useBotHostStore(s => s.dismissFailedRun);
	const clearUnreadDivider = useBotHostStore(s => s.clearUnreadDivider);
	const clearJumpToRun = useBotHostStore(s => s.clearJumpToRun);
	const takeover = useBotHostStore(s => s.takeover);
	const release = useBotHostStore(s => s.release);

	const draft = storedDraft?.text ?? "";
	const pendingAttachments = storedDraft?.attachments ?? EMPTY_ATTACHMENTS;
	const setDraft = useCallback(
		(next: string) => setTargetDraft(targetKey, { text: next }),
		[setTargetDraft, targetKey],
	);
	const setPendingAttachments = useCallback(
		(updater: BotAttachment[] | ((prev: BotAttachment[]) => BotAttachment[])) => {
			const current = useBotHostStore.getState().draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS;
			const next = typeof updater === "function" ? updater(current) : updater;
			setTargetDraft(targetKey, { attachments: next });
		},
		[setTargetDraft, targetKey],
	);

	const [dragActive, setDragActive] = useState(false);
	const [sending, setSending] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);
	const [actionError, setActionError] = useState<string | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [unseenBelowCount, setUnseenBelowCount] = useState(0);
	const [timeNow, setTimeNow] = useState(() => Date.now());
	const [transcriptFilter, setTranscriptFilter] = useState<"all" | "chat" | "routines">("all");
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [expandedHandoffs, setExpandedHandoffs] = useState<Record<string, boolean>>({});
	const [dismissedReceipts, setDismissedReceipts] = useState<Record<string, boolean>>({});
	const [approvalNow, setApprovalNow] = useState(() => Date.now());
	const [connectorsOpen, setConnectorsOpen] = useState(false);
	const [activeConnectorCount, setActiveConnectorCount] = useState<number | null>(null);
	const [controlBusy, setControlBusy] = useState(false);
	const [findOpen, setFindOpen] = useState(false);
	const [findFocusNonce, setFindFocusNonce] = useState(0);
	const [findScrollNonce, setFindScrollNonce] = useState(0);
	const [findQuery, setFindQuery] = useState("");
	const [activeFindIdx, setActiveFindIdx] = useState(0);
	const [pendingJumpRunId, setPendingJumpRunId] = useState<string | null>(null);
	const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);

	useEffect(() => {
		if (!targetKey) return;
		void useInputHistoryStore.getState().hydrate();
		useInputHistoryStore.getState().resetNav();
		return () => useInputHistoryStore.getState().resetNav();
	}, [targetKey]);

	const botRuns = useMemo(() => runs.filter((run: BotRun) => run.botId === bot.id && !run.groupId), [runs, bot.id]);
	const activeRun = useMemo(() => botRuns.find(run => run.state === "running") ?? null, [botRuns]);
	const queuedRuns = useMemo(
		() => botRuns.filter(run => run.state === "queued").sort((a, b) => a.createdAt - b.createdAt),
		[botRuns],
	);
	const queuedRunIdSet = useMemo(() => new Set(queuedRuns.map(run => run.id)), [queuedRuns]);

	const cleanedMessages = useMemo(() => messages.filter(m => !isHiddenBotStubMessage(m)), [messages]);
	const queuedUserMessages = useMemo(
		() =>
			queuedRuns.map(run => ({
				run,
				message: cleanedMessages.find(m => m.role === "user" && m.runId === run.id) ?? null,
			})),
		[queuedRuns, cleanedMessages],
	);
	const nonQueuedMessages = useMemo(
		() => cleanedMessages.filter(m => !(m.role === "user" && m.runId && queuedRunIdSet.has(m.runId))),
		[cleanedMessages, queuedRunIdSet],
	);
	const hasRoutineMessages = useMemo(() => nonQueuedMessages.some(m => m.source === "routine"), [nonQueuedMessages]);
	const visibleMessages = useMemo(() => {
		if (!hasRoutineMessages || transcriptFilter === "all") return nonQueuedMessages;
		if (transcriptFilter === "routines") return nonQueuedMessages.filter(m => m.source === "routine");
		return nonQueuedMessages.filter(m => m.source !== "routine");
	}, [nonQueuedMessages, hasRoutineMessages, transcriptFilter]);

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const transcriptContentRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const seenTimelineIdsRef = useRef<Set<string>>(new Set());
	const hydratedRef = useRef(messagesLoaded || messages.length > 0);
	const recentLiveRunIdsRef = useRef<Set<string>>(new Set());

	const latestSettledRun = useMemo(() => {
		const sorted = botRuns
			.filter(run => run.state !== "skipped_overlap" && run.state !== "queued" && run.state !== "running")
			.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
		return sorted[0] ?? null;
	}, [botRuns]);
	const latestFailedRun = useMemo(() => {
		const latest = latestSettledRun;
		if (latest?.state !== "failed" || !latest.error || dismissedFailedRunIds[latest.id]) return null;
		const failedAt = latest.endedAt ?? latest.createdAt;
		const lastAssistant = [...messages].reverse().find(m => m.role === "assistant" && m.runId !== latest.id);
		if (lastAssistant && lastAssistant.createdAt > failedAt) return null;
		return latest;
	}, [latestSettledRun, dismissedFailedRunIds, messages]);
	const latestCancelledRun = useMemo(() => {
		const latest = latestSettledRun;
		if (latest?.state !== "cancelled" || dismissedFailedRunIds[latest.id]) return null;
		const endedAt = latest.endedAt ?? latest.createdAt;
		const lastAssistant = [...messages].reverse().find(m => m.role === "assistant" && m.runId !== latest.id);
		if (lastAssistant && lastAssistant.createdAt > endedAt) return null;
		return latest;
	}, [latestSettledRun, dismissedFailedRunIds, messages]);

	const pendingApprovals = useMemo(
		() => approvals.filter((item: BotApproval) => item.botId === bot.id && item.state === "pending" && !item.groupId),
		[approvals, bot.id],
	);
	const hasExpiringApproval = useMemo(
		() => pendingApprovals.some(item => typeof item.expiresAt === "number"),
		[pendingApprovals],
	);
	useEffect(() => {
		if (!hasExpiringApproval) return;
		setApprovalNow(Date.now());
		const timer = setInterval(() => setApprovalNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [hasExpiringApproval]);
	const botProposals = useMemo(() => {
		const cutoff = Date.now() - AUTO_RECEIPT_WINDOW_MS;
		const pending: BotRoutineProposal[] = [];
		let latestAuto: BotRoutineProposal | null = null;
		let latestAutoAt = -1;
		for (const p of routineProposals as BotRoutineProposal[]) {
			if (p.botId !== bot.id) continue;
			if (p.state === "pending") {
				pending.push(p);
				continue;
			}
			// Never clutter chat with non-undoable `run_now` receipts, and never stack multiple auto receipts.
			if (p.autoApplied && p.action !== "run_now" && (p.state === "applied" || p.state === "reverted")) {
				const ts = p.resolvedAt ?? p.createdAt;
				if (ts >= cutoff && ts >= latestAutoAt) {
					latestAuto = p;
					latestAutoAt = ts;
				}
			}
		}
		return latestAuto ? [...pending, latestAuto] : pending;
	}, [routineProposals, bot.id]);

	useEffect(() => {
		const autoReceipt = botProposals.find(p => p.autoApplied && p.state !== "pending" && !dismissedReceipts[p.id]);
		if (!autoReceipt) return;
		const remaining = Math.max(
			0,
			(autoReceipt.resolvedAt ?? autoReceipt.createdAt) + AUTO_RECEIPT_WINDOW_MS - Date.now(),
		);
		const timer = setTimeout(() => {
			setDismissedReceipts(prev => (prev[autoReceipt.id] ? prev : { ...prev, [autoReceipt.id]: true }));
		}, remaining);
		return () => clearTimeout(timer);
	}, [botProposals, dismissedReceipts]);

	const hasVisibleProposals = useMemo(
		() => botProposals.some(proposal => !dismissedReceipts[proposal.id]),
		[botProposals, dismissedReceipts],
	);
	const proposalsPresence = useOverlayPresence(hasVisibleProposals);

	const activeRunSteps: BotToolStep[] = useMemo(
		() => (activeRun ? (toolSteps[activeRun.id] ?? []) : []),
		[activeRun, toolSteps],
	);
	const botDelegations = useMemo(
		() =>
			delegations
				.filter(d => d.fromBotId === bot.id && !d.groupId)
				.slice(0, 20)
				.reverse(),
		[delegations, bot.id],
	);
	const firstAssistantMsgIdByRun = useMemo(() => {
		const map = new Map<string, string>();
		for (const msg of visibleMessages) {
			if (msg.role !== "user" && msg.runId && !map.has(msg.runId)) {
				map.set(msg.runId, msg.id);
			}
		}
		return map;
	}, [visibleMessages]);
	const timelineItems = useMemo(() => {
		type TimelineItem =
			| { kind: "message"; id: string; message: BotMessage }
			| { kind: "delegation"; id: string; delegation: BotDelegation };
		// Preserve backend run-grouped message ordering as the timeline spine,
		// interleaving delegations chronologically without re-sorting messages.
		const items: TimelineItem[] = visibleMessages.map(message => ({
			kind: "message",
			id: `msg:${message.id}`,
			message,
		}));
		if (displayPrefs.delegationDisplay !== "hidden" && transcriptFilter !== "routines" && botDelegations.length > 0) {
			const sortedDelegations = [...botDelegations].sort((a, b) => a.createdAt - b.createdAt);
			for (const delegation of sortedDelegations) {
				const entry: TimelineItem = { kind: "delegation", id: `del:${delegation.id}`, delegation };
				let insertAt = -1;
				for (let i = items.length - 1; i >= 0; i -= 1) {
					const existing = items[i];
					if (existing.kind !== "message") continue;
					if (existing.message.id.startsWith("optimistic:")) continue;
					if (existing.message.createdAt <= delegation.createdAt) {
						insertAt = i + 1;
						break;
					}
				}
				if (insertAt === -1) {
					const firstNonOptimistic = items.findIndex(
						existing => existing.kind === "message" && !existing.message.id.startsWith("optimistic:"),
					);
					insertAt = firstNonOptimistic === -1 ? 0 : firstNonOptimistic;
				}
				items.splice(insertAt, 0, entry);
			}
		}
		return items;
	}, [visibleMessages, botDelegations, displayPrefs.delegationDisplay, transcriptFilter]);
	const timelineEntries = useMemo(() => {
		let maxTimelineTs = 0;
		return timelineItems.map((item, index) => {
			const prevItem = index > 0 ? timelineItems[index - 1] : null;
			const rawTs = item.kind === "delegation" ? item.delegation.createdAt : item.message.createdAt;
			const effectiveTs = Math.max(rawTs, maxTimelineTs);
			const prevEffectiveTs = index > 0 ? maxTimelineTs : undefined;
			const sameRunAsPrev =
				item.kind === "message" &&
				prevItem?.kind === "message" &&
				Boolean(item.message.runId) &&
				item.message.runId === prevItem.message.runId;
			const showDateDivider = prevEffectiveTs === undefined || !isSameCalendarDay(prevEffectiveTs, effectiveTs);
			const showTimeGap =
				!showDateDivider && !sameRunAsPrev && shouldShowTimeGapDivider(prevEffectiveTs, effectiveTs);
			maxTimelineTs = effectiveTs;
			return { item, prevItem, rawTs, showDateDivider, showTimeGap };
		});
	}, [timelineItems]);
	const botsById = useMemo(() => new Map(bots.map(item => [item.id, item])), [bots]);

	const isWorking = Boolean(activeRun) || bot.status === "provisioning";
	const showLiveTurn = isWorking || Boolean(streamingText) || activeRunSteps.length > 0;
	if (activeRun?.id) {
		recentLiveRunIdsRef.current.add(activeRun.id);
	}
	const shouldAnimateNew = hydratedRef.current;
	useEffect(() => {
		for (const item of timelineItems) {
			seenTimelineIdsRef.current.add(item.id);
		}
		if (!hydratedRef.current && (messagesLoaded || messages.length > 0 || botDelegations.length > 0)) {
			hydratedRef.current = true;
		}
	}, [timelineItems, messagesLoaded, messages.length, botDelegations.length]);
	const runningStep = useMemo(
		() => activeRunSteps.find(step => step.state === "running") ?? activeRunSteps[activeRunSteps.length - 1],
		[activeRunSteps],
	);
	const runningToolName = runningStep?.state === "running" ? runningStep.toolName : null;
	const liveProgressText = useMemo(() => {
		if (activeRun && typeof activeRun.retryAttempt === "number" && activeRun.retryAttempt > 0) {
			return t("bots.retrying", {
				attempt: activeRun.retryAttempt,
				max: activeRun.retryMaxAttempts ?? 3,
			});
		}
		if (displayPrefs.showToolSteps) {
			return workingPhrase || t("bots.thinking");
		}
		return friendlyToolProgressLabel(runningStep, botsById, t) || t("bots.thinking");
	}, [activeRun, displayPrefs.showToolSteps, workingPhrase, runningStep, botsById, t]);
	const isRetryingRun = Boolean(activeRun && typeof activeRun.retryAttempt === "number" && activeRun.retryAttempt > 0);
	const retryTargetRun = latestFailedRun ?? latestCancelledRun;
	const retryableUserMessage = useMemo(() => {
		if (retryTargetRun?.trigger !== "message") return null;
		const exact = [...cleanedMessages]
			.reverse()
			.find(
				msg =>
					msg.role === "user" &&
					msg.runId === retryTargetRun.id &&
					(msg.content.trim() || (msg.attachments && msg.attachments.length > 0)),
			);
		if (exact) return exact;
		for (let i = cleanedMessages.length - 1; i >= 0; i -= 1) {
			const msg = cleanedMessages[i];
			if (
				msg?.role === "user" &&
				(!msg.source || msg.source === "chat") &&
				msg.createdAt <= retryTargetRun.createdAt + 5_000 &&
				(msg.content.trim() || (msg.attachments && msg.attachments.length > 0))
			) {
				return msg;
			}
		}
		return null;
	}, [cleanedMessages, retryTargetRun]);
	const canRetryFailedRun = Boolean(latestFailedRun && (latestFailedRun.routineId || retryableUserMessage));
	const canRetryCancelledRun = Boolean(latestCancelledRun && (latestCancelledRun.routineId || retryableUserMessage));

	const findMatches = useMemo(() => {
		const needle = findQuery.trim().toLowerCase();
		if (!findOpen || !needle) return [] as string[];
		return visibleMessages.filter(m => m.content.toLowerCase().includes(needle)).map(m => m.id);
	}, [findOpen, findQuery, visibleMessages]);

	useEffect(() => {
		setActiveFindIdx(prev => (findMatches.length === 0 ? 0 : Math.min(prev, findMatches.length - 1)));
	}, [findMatches.length]);

	const activeFindMsgId = findMatches.length > 0 ? (findMatches[activeFindIdx] ?? null) : null;

	useEffect(() => {
		if (!activeFindMsgId) return;
		void findScrollNonce;
		const node = scrollContainerRef.current?.querySelector<HTMLElement>(`[data-bot-message-id="${activeFindMsgId}"]`);
		node?.scrollIntoView({ block: "center", behavior: "smooth" });
	}, [activeFindMsgId, findScrollNonce]);

	const stepFind = useCallback(
		(delta: 1 | -1) => {
			if (findMatches.length === 0) return;
			setActiveFindIdx(prev => (prev + delta + findMatches.length) % findMatches.length);
			setFindScrollNonce(prev => prev + 1);
		},
		[findMatches.length],
	);

	useEffect(() => {
		const onBotsFind = (event: Event) => {
			if (document.querySelector('[role="dialog"]')) return;
			const cmd = (event as CustomEvent<"find" | "next" | "previous">).detail;
			if (cmd === "find") {
				setFindOpen(true);
				setFindFocusNonce(prev => prev + 1);
			} else if (cmd === "next") {
				setFindOpen(true);
				stepFind(1);
			} else if (cmd === "previous") {
				setFindOpen(true);
				stepFind(-1);
			}
		};
		window.addEventListener("omp:bots-find", onBotsFind);
		return () => window.removeEventListener("omp:bots-find", onBotsFind);
	}, [stepFind]);

	useEffect(() => {
		if (jumpToRunRequest?.target.kind !== "bot" || jumpToRunRequest.target.id !== bot.id) return;
		if (transcriptFilter !== "all") setTranscriptFilter("all");
		const targetRunId = jumpToRunRequest.runId;
		setPendingJumpRunId(targetRunId);
		setHighlightedRunId(targetRunId);
		clearJumpToRun();
	}, [jumpToRunRequest, bot.id, transcriptFilter, clearJumpToRun]);

	useEffect(() => {
		if (!pendingJumpRunId) return;
		const el =
			visibleMessages.length > 0
				? scrollContainerRef.current?.querySelector<HTMLElement>(`[data-run-id="${pendingJumpRunId}"]`)
				: null;
		if (el) {
			el.scrollIntoView?.({ block: "center", behavior: "smooth" });
			setPendingJumpRunId(null);
		} else if (messagesLoaded) {
			const timer = setTimeout(() => {
				const retryEl = scrollContainerRef.current?.querySelector<HTMLElement>(
					`[data-run-id="${pendingJumpRunId}"]`,
				);
				retryEl?.scrollIntoView?.({ block: "center", behavior: "smooth" });
				setPendingJumpRunId(null);
			}, 60);
			return () => clearTimeout(timer);
		}
	}, [pendingJumpRunId, messagesLoaded, visibleMessages.length]);

	useEffect(() => {
		if (!highlightedRunId) return;
		const timer = setTimeout(() => setHighlightedRunId(null), 2400);
		return () => clearTimeout(timer);
	}, [highlightedRunId]);
	const timeLabels = useMemo(
		() => ({
			today: t("bots.today"),
			yesterday: t("bots.yesterday"),
			justNow: t("bots.justNow"),
			minutesAgo: (count: number) => t("bots.minutesAgo", { count }),
		}),
		[t],
	);
	useEffect(() => {
		const timer = setInterval(() => setTimeNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	const [justFinished, setJustFinished] = useState(false);
	const prevWorkingRef = useRef(isWorking);
	useEffect(() => {
		const wasWorking = prevWorkingRef.current;
		prevWorkingRef.current = isWorking;
		if (latestFailedRun) {
			setJustFinished(false);
			return;
		}
		if (wasWorking && !isWorking) {
			setJustFinished(true);
		}
	}, [isWorking, latestFailedRun]);

	useEffect(() => {
		if (!justFinished) return;
		const timer = setTimeout(() => setJustFinished(false), 650);
		return () => clearTimeout(timer);
	}, [justFinished]);

	const liveAvatarState = useMemo(
		() =>
			inferBotAvatarState({
				isWorking,
				activeToolName: runningToolName,
				hasPendingApproval: pendingApprovals.length > 0,
				hasError: Boolean(latestFailedRun),
				justFinished,
			}),
		[isWorking, runningToolName, pendingApprovals.length, latestFailedRun, justFinished],
	);

	const lastTailVisibleIdRef = useRef<string | null>(
		visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.id : null,
	);
	const lastTailVisibleAtRef = useRef<number>(
		visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.createdAt : 0,
	);
	const scrollRafRef = useRef(0);
	const scrollToBottom = useCallback(() => {
		const run = () => {
			scrollRafRef.current = 0;
			const el = scrollContainerRef.current;
			if (!el) return;
			el.scrollTop = el.scrollHeight;
			pinnedToBottomRef.current = true;
			setShowJumpToLatest(false);
			setUnseenBelowCount(0);
		};
		if (typeof requestAnimationFrame !== "function") {
			run();
			return;
		}
		if (scrollRafRef.current) return;
		scrollRafRef.current = requestAnimationFrame(run);
	}, []);
	useEffect(() => {
		return () => {
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
		};
	}, []);

	const handleScroll = () => {
		const el = scrollContainerRef.current;
		if (!el) return;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		const nearBottom = distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD;
		pinnedToBottomRef.current = nearBottom;
		if (nearBottom) {
			setShowJumpToLatest(false);
			setUnseenBelowCount(0);
		} else if (distanceFromBottom > JUMP_TO_LATEST_SHOW_THRESHOLD) {
			setShowJumpToLatest(true);
		}
	};

	useEffect(() => {
		let newTailCount = 0;
		const tail = visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]! : null;
		const prevTailId = lastTailVisibleIdRef.current;
		const prevTailAt = lastTailVisibleAtRef.current;
		if (!tail) {
			lastTailVisibleIdRef.current = null;
			lastTailVisibleAtRef.current = 0;
		} else {
			if (prevTailId === null) {
				if (hydratedRef.current) {
					newTailCount = visibleMessages.filter(m => m.role !== "user").length;
				}
			} else if (prevTailId !== tail.id) {
				const prevIdx = visibleMessages.findIndex(m => m.id === prevTailId);
				if (prevIdx >= 0) {
					newTailCount = visibleMessages.slice(prevIdx + 1).filter(m => m.role !== "user").length;
				} else {
					newTailCount = visibleMessages.filter(m => m.role !== "user" && m.createdAt > prevTailAt).length;
				}
			}
			lastTailVisibleIdRef.current = tail.id;
			lastTailVisibleAtRef.current = tail.createdAt;
		}

		const contentChanged =
			visibleMessages.length > 0 || showLiveTurn || streamingText.length > 0 || activeRunSteps.length > 0;
		if (!contentChanged) return;
		if (pinnedToBottomRef.current) {
			scrollToBottom();
		} else if (newTailCount > 0 || showLiveTurn || streamingText.length > 0 || activeRunSteps.length > 0) {
			setShowJumpToLatest(true);
			if (newTailCount > 0) setUnseenBelowCount(prev => prev + newTailCount);
		}
	}, [visibleMessages, showLiveTurn, streamingText.length, activeRunSteps.length, scrollToBottom]);

	const latestFailedRunId = latestFailedRun?.id ?? null;
	useEffect(() => {
		if (!pinnedToBottomRef.current && (latestFailedRunId || pendingApprovals.length > 0)) {
			setShowJumpToLatest(true);
		}
	}, [latestFailedRunId, pendingApprovals.length]);

	const hasTranscript = messages.length > 0 || showLiveTurn || botDelegations.length > 0;
	useEffect(() => {
		if (!hasTranscript || typeof ResizeObserver === "undefined") return;
		const contentEl = transcriptContentRef.current;
		if (!contentEl) return;
		const observer = new ResizeObserver(() => {
			if (pinnedToBottomRef.current) scrollToBottom();
		});
		observer.observe(contentEl);
		return () => observer.disconnect();
	}, [hasTranscript, scrollToBottom]);

	const attachFiles = useCallback(
		async (fileList: FileList | File[]) => {
			const files = Array.from(fileList);
			if (files.length === 0) return;
			try {
				const parsed = await readBotAttachmentsFromFiles(files, hostMode !== "local");
				if (parsed.length > 0) {
					setPendingAttachments(prev => [...prev, ...parsed]);
				}
			} catch (err) {
				setActionError(botErrorMessage(err));
			}
		},
		[hostMode, setPendingAttachments],
	);

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const files = event.clipboardData?.files;
		if (!files || files.length === 0) return;
		event.preventDefault();
		void attachFiles(files);
	};

	const handleDragEnter = (event: DragEvent<HTMLElement>) => {
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		dragDepthRef.current += 1;
		setDragActive(true);
	};

	const handleDragOver = (event: DragEvent<HTMLElement>) => {
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	};

	const handleDragLeave = (event: DragEvent<HTMLElement>) => {
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) setDragActive(false);
	};

	const handleDrop = (event: DragEvent<HTMLElement>) => {
		if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) return;
		event.preventDefault();
		dragDepthRef.current = 0;
		setDragActive(false);
		void attachFiles(event.dataTransfer.files);
	};

	const handleQuoteInsert = useCallback(
		(quoteMarkdown: string) => {
			const current = useBotHostStore.getState().draftsByTarget[targetKey]?.text ?? "";
			const el = textareaRef.current;
			const caret = el ? (el.selectionStart ?? current.length) : current.length;
			const next = insertQuote(current, caret, quoteMarkdown);
			setDraft(next.text);
			requestAnimationFrame(() => {
				if (!textareaRef.current) return;
				textareaRef.current.focus();
				textareaRef.current.setSelectionRange?.(next.caret, next.caret);
			});
		},
		[targetKey, setDraft],
	);

	const handleEditResend = useCallback(
		(text: string) => {
			setDraft(text);
			requestAnimationFrame(() => {
				if (!textareaRef.current) return;
				textareaRef.current.focus();
				textareaRef.current.setSelectionRange?.(text.length, text.length);
			});
		},
		[setDraft],
	);

	const findPromptForAssistantMessage = useCallback(
		(msg: BotMessage): BotMessage | null => {
			if (msg.source === "routine") return null;
			if (msg.runId) {
				const sameRunUser = cleanedMessages.find(m => m.role === "user" && m.runId === msg.runId);
				if (sameRunUser) return sameRunUser;
			}
			const idx = cleanedMessages.findIndex(m => m.id === msg.id);
			for (let i = idx - 1; i >= 0; i -= 1) {
				const candidate = cleanedMessages[i];
				if (candidate?.role === "user" && (candidate.content.trim() || candidate.attachments?.length)) {
					return candidate;
				}
			}
			return null;
		},
		[cleanedMessages],
	);

	const handleSendText = async (
		text: string,
		attachmentsToSend?: BotAttachment[],
		options?: { fromComposer?: boolean },
	) => {
		const fromComposer = options?.fromComposer ?? attachmentsToSend === undefined;
		const trimmed = text.trim();
		const list = fromComposer ? pendingAttachments : (attachmentsToSend ?? []);
		if ((!trimmed && list.length === 0) || sending) return;
		setSending(true);
		setActionError(null);
		clearUnreadDivider(targetKey);
		if (fromComposer) {
			if (trimmed) useInputHistoryStore.getState().record(trimmed, targetKey);
			useInputHistoryStore.getState().resetNav();
			clearTargetDraft(targetKey);
		}
		if (transcriptFilter === "routines") setTranscriptFilter("all");
		pinnedToBottomRef.current = true;
		try {
			if (list.length > 0) await sendMessage(bot.id, trimmed, list);
			else await sendMessage(bot.id, trimmed);
			if (fromComposer && list.length > 0) revokeAttachmentBlobUrls(list);
			scrollToBottom();
		} catch (err) {
			if (fromComposer) {
				setTargetDraft(targetKey, { text: trimmed, attachments: list });
			}
			setActionError(botErrorMessage(err));
			throw err;
		} finally {
			setSending(false);
		}
	};

	const handleRetryRun = async (runToRetry: BotRun | null) => {
		if (!runToRetry || sending) return;
		if (runToRetry.routineId) {
			setSending(true);
			setActionError(null);
			try {
				await runRoutine(runToRetry.routineId);
			} catch (err) {
				setActionError(botErrorMessage(err));
			} finally {
				setSending(false);
			}
			return;
		}
		if (retryableUserMessage) {
			await handleSendText(retryableUserMessage.content, retryableUserMessage.attachments ?? [], {
				fromComposer: false,
			}).catch(() => undefined);
		}
	};

	const handleControlAction = async (action: "takeover" | "release") => {
		setControlBusy(true);
		setActionError(null);
		try {
			if (action === "takeover") await takeover(bot.id);
			else await release(bot.id);
		} catch (err) {
			setActionError(botErrorMessage(err));
		} finally {
			setControlBusy(false);
		}
	};

	const starters = [
		{ label: t("bots.suggestion.plan"), prompt: t("bots.suggestion.planPrompt") },
		{ label: t("bots.suggestion.computer"), prompt: t("bots.suggestion.computerPrompt") },
		{ label: t("bots.suggestion.routine"), prompt: t("bots.suggestion.routinePrompt") },
		{ label: t("bots.suggestion.files"), prompt: t("bots.suggestion.filesPrompt") },
	];

	const hasDraftOrFiles = Boolean(draft.trim() || pendingAttachments.length > 0);
	const showTakeoverBanner = Boolean(computer?.controlState === "waiting_human" || computer?.takeover);

	return (
		<section
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			className="omp-surface-enter relative flex h-full min-w-0 flex-1 flex-col"
		>
			{dragActive && (
				<div className="omp-drop-overlay pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-(--omp-accent) bg-(--omp-accent-dim) backdrop-blur-xs">
					<div className="flex items-center gap-2 rounded-full border border-(--omp-accent)/30 bg-(--omp-bg-elevated) px-4 py-2 text-omp-sm font-medium text-(--omp-accent) shadow-(--omp-shadow-md)">
						<Paperclip size={15} />
						<span>{t("bots.dropFilesHint")}</span>
					</div>
				</div>
			)}

			{/* Sticky waiting_human / takeover control banner */}
			{showTakeoverBanner && computer && (
				<div
					data-bot-control-banner=""
					className="flex shrink-0 flex-wrap items-center gap-2 border-b border-(--omp-warning)/30 bg-(--omp-warning-dim) px-5 py-2 text-omp-xs text-(--omp-text)"
				>
					<Hand size={14} className="shrink-0 text-(--omp-warning)" />
					<div className="min-w-0 flex-1">
						<span className="font-semibold">
							{computer.controlState === "waiting_human"
								? t("bots.waitingHumanBannerTitle")
								: t("bots.takeoverBannerTitle")}
						</span>
						{computer.helpReason && (
							<span className="ml-2 text-(--omp-text-secondary)">{computer.helpReason}</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						{onOpenDrawer && (
							<Button size="sm" variant="secondary" onClick={() => onOpenDrawer("computer")}>
								<Monitor size={12} className="mr-1" />
								{t("bots.computer")}
							</Button>
						)}
						{computer.takeover ? (
							<Button
								size="sm"
								variant="primary"
								disabled={controlBusy}
								onClick={() => void handleControlAction("release")}
							>
								{t("bots.release")}
							</Button>
						) : (
							<Button
								size="sm"
								variant="primary"
								disabled={controlBusy}
								onClick={() => void handleControlAction("takeover")}
							>
								{t("bots.takeover")}
							</Button>
						)}
					</div>
				</div>
			)}

			{/* Transcript viewport wrapper — keeps floating Jump-to-Latest & Find bar strictly inside the scroll region */}
			<div className="relative flex min-h-0 flex-1 flex-col">
				<BotInlineFindBar
					open={findOpen}
					focusNonce={findFocusNonce}
					query={findQuery}
					matchCount={findMatches.length}
					activeMatchIndex={activeFindIdx}
					onQueryChange={next => {
						setFindQuery(next);
						setActiveFindIdx(0);
					}}
					onStep={stepFind}
					onClose={() => {
						setFindOpen(false);
						setFindQuery("");
					}}
				/>
				<TranscriptQuoteAction transcriptRef={scrollContainerRef} onQuote={handleQuoteInsert} />

				{/* Scrollable editorial transcript */}
				<div
					ref={scrollContainerRef}
					onScroll={handleScroll}
					className="omp-bot-transcript-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5"
				>
					{nonQueuedMessages.length === 0 &&
					!showLiveTurn &&
					botDelegations.length === 0 &&
					queuedUserMessages.length === 0 ? (
						<div className="omp-msg-enter @container mx-auto my-auto flex w-full max-w-lg flex-col items-center text-center">
							<BotAvatar
								botId={bot.id}
								color={bot.avatarColor}
								interactive
								shape={bot.avatarShape}
								size={72}
								state="done"
							/>
							<h3 className="mt-4 text-omp-xl font-semibold text-(--omp-text)">
								{t("bots.chatEmptyTitle", { name: bot.name })}
							</h3>
							<p className="mt-1.5 text-omp-sm leading-relaxed text-(--omp-muted)">
								{t("bots.greeting", { name: bot.name })}
							</p>
							<div className="mt-6 grid w-full grid-cols-1 gap-2.5 @[460px]:grid-cols-2">
								{starters.map((item, idx) => (
									<button
										key={item.label}
										type="button"
										disabled={sending}
										onClick={() => {
											setDraft(item.prompt);
											requestAnimationFrame(() => textareaRef.current?.focus());
										}}
										className={`omp-bot-card omp-card-interactive omp-msg-enter omp-stagger-${Math.min(idx + 1, 4)} flex items-start gap-2.5 p-3.5 text-left text-omp-xs text-(--omp-text) hover:border-(--omp-border) disabled:opacity-50`}
									>
										<Sparkles size={14} className="mt-0.5 shrink-0 text-(--omp-accent)" />
										<span className="font-medium leading-snug">{item.label}</span>
									</button>
								))}
							</div>
						</div>
					) : (
						<div ref={transcriptContentRef} className="mx-auto flex w-full max-w-[760px] flex-col gap-4">
							{hasRoutineMessages && (
								<div className="flex justify-center">
									<div
										role="tablist"
										aria-label={t("bots.filterAll")}
										className="omp-segmented relative inline-flex items-center gap-0.5 p-0.5 text-omp-xxs"
									>
										<Glide activeKey={transcriptFilter} selector='[aria-selected="true"]' variant="thumb" />
										{(
											[
												["all", t("bots.filterAll")],
												["chat", t("bots.filterChat")],
												["routines", t("bots.filterRoutines")],
											] as const
										).map(([key, label]) => (
											<button
												key={key}
												type="button"
												role="tab"
												aria-selected={transcriptFilter === key}
												onClick={() => setTranscriptFilter(key)}
												className={`relative z-1 px-3 py-1 font-medium transition-colors duration-150 ease-out ${
													transcriptFilter === key
														? "text-(--omp-text)"
														: "text-(--omp-muted) hover:text-(--omp-text)"
												}`}
											>
												{label}
											</button>
										))}
									</div>
								</div>
							)}
							{timelineEntries.length === 0 && !showLiveTurn && queuedUserMessages.length === 0 && (
								<div className="py-10 text-center text-omp-xs text-(--omp-muted)">{t("bots.filterEmpty")}</div>
							)}
							{timelineEntries.map(({ item, prevItem, rawTs: itemTs, showDateDivider, showTimeGap }) => {
								const isFresh = shouldAnimateNew && !seenTimelineIdsRef.current.has(item.id);
								const timeSeparator = showDateDivider ? (
									<div
										data-bot-date-divider=""
										className="-my-0.5 flex items-center gap-3 text-omp-xxs font-medium text-(--omp-dim)"
									>
										<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
										<span title={formatBotExactDateTime(itemTs)} className="px-2.5 py-0.5 tabular-nums">
											{formatBotDateDivider(itemTs, timeNow, lang, timeLabels)}
										</span>
										<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
									</div>
								) : showTimeGap ? (
									<div data-bot-time-gap="" className="-my-1 flex justify-center">
										<span
											title={formatBotExactDateTime(itemTs)}
											className="rounded-full bg-(--omp-selected-bg) px-2.5 py-0.5 text-omp-xxs tabular-nums text-(--omp-dim)"
										>
											{formatClockTime(itemTs)}
										</span>
									</div>
								) : null;

								if (item.kind === "delegation") {
									const delegation = item.delegation;
									const pendingSubApproval =
										delegation.state === "running" || delegation.state === "waiting"
											? approvals.find(
													a => a.state === "pending" && !a.groupId && a.botId === delegation.toBotId,
												)
											: undefined;
									return (
										<Fragment key={item.id}>
											{timeSeparator}
											<div
												className={
													isFresh
														? "omp-msg-enter pl-[var(--omp-bot-gutter)]"
														: "pl-[var(--omp-bot-gutter)]"
												}
											>
												<DelegationCard
													delegation={delegation}
													fromBot={botsById.get(delegation.fromBotId)}
													toBot={botsById.get(delegation.toBotId)}
													mode={displayPrefs.delegationDisplay}
													pendingApproval={pendingSubApproval}
													onResolveApproval={(id, approved, choice) =>
														resolveApproval(id, approved, choice).catch(err =>
															setActionError(botErrorMessage(err)),
														)
													}
													onSelectBot={id => setActiveBotId(id)}
												/>
											</div>
										</Fragment>
									);
								}
								const msg = item.message;
								const isUnreadMarker = unreadDividerMessageId === msg.id;
								const unreadSeparator = isUnreadMarker ? (
									<div
										data-bot-unread-divider=""
										className="-my-0.5 flex items-center gap-3 text-omp-xxs font-medium text-(--omp-accent)"
									>
										<span className="h-px flex-1 bg-(--omp-accent)/40" />
										<span className="rounded-full bg-(--omp-accent-dim) px-2.5 py-0.5">
											{t("bots.unreadDivider")}
										</span>
										<span className="h-px flex-1 bg-(--omp-accent)/40" />
									</div>
								) : null;
								const isHighlighted =
									activeFindMsgId === msg.id || (highlightedRunId !== null && msg.runId === highlightedRunId);
								const isUser = msg.role === "user";
								const settledFromLive =
									!isUser && Boolean(msg.runId && recentLiveRunIdsRef.current.has(msg.runId));
								const animateItem = isFresh && !settledFromLive;
								const runSteps = msg.runId ? (toolSteps[msg.runId] ?? []) : [];
								const isPrimaryForRun = !msg.runId || firstAssistantMsgIdByRun.get(msg.runId) === msg.id;
								const showStepsAbove =
									displayPrefs.showToolSteps &&
									!isUser &&
									isPrimaryForRun &&
									runSteps.length > 0 &&
									msg.runId !== activeRun?.id;
								if (isUser) {
									return (
										<Fragment key={item.id}>
											{timeSeparator}
											{unreadSeparator}
											<div
												data-bot-message-id={msg.id}
												data-run-id={msg.runId ?? undefined}
												data-bot-message-role="user"
												className={
													animateItem
														? `group omp-msg-enter flex flex-col items-end gap-1 ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1" : ""}`
														: `group flex flex-col items-end gap-1 ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1" : ""}`
												}
											>
												<div className="flex max-w-[78%] flex-col gap-2 rounded-2xl rounded-br-md border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
													<BotMessageAttachments attachments={msg.attachments} />
													{msg.content && (
														<div className="omp-user-bubble-content whitespace-pre-wrap break-words">
															{msg.content}
														</div>
													)}
												</div>
												<div className="flex items-center gap-1.5 px-1">
													<BotMessageActionBar
														content={msg.content}
														align="end"
														disabled={sending}
														onQuote={() => handleQuoteInsert(toBlockquote(msg.content))}
														onEdit={() => handleEditResend(msg.content)}
													/>
													{!showTimeGap && (
														<span
															title={formatBotExactDateTime(msg.createdAt)}
															className="text-omp-xxs tabular-nums text-(--omp-dim)"
														>
															{formatBotMessageTimestamp(msg.createdAt, timeNow, timeLabels)}
														</span>
													)}
												</div>
											</div>
										</Fragment>
									);
								}
								if (msg.role === "system" && msg.source === "handoff") {
									const fromBot = msg.senderBotId ? botsById.get(msg.senderBotId) : undefined;
									const fromName = fromBot?.name ?? t("bots.chiefBadge");
									const lines = msg.content.split(/\r?\n/).filter(Boolean);
									const hasMoreLines = lines.length > 1 || msg.content.length > 180;
									const handoffExpanded = Boolean(expandedHandoffs[msg.id]) || activeFindMsgId === msg.id;
									return (
										<Fragment key={item.id}>
											{timeSeparator}
											{unreadSeparator}
											<div
												data-bot-message-id={msg.id}
												data-run-id={msg.runId ?? undefined}
												data-bot-message-role="system"
												className={
													animateItem
														? "omp-msg-enter pl-[var(--omp-bot-gutter)]"
														: "pl-[var(--omp-bot-gutter)]"
												}
											>
												<div
													className={`omp-bot-surface-subtle flex flex-col gap-1.5 rounded-xl px-3.5 py-2.5 text-omp-xs ${
														isHighlighted ? "ring-2 ring-(--omp-accent)/60" : ""
													}`}
												>
													<div className="flex items-center gap-2">
														{fromBot && (
															<BotAvatar
																botId={fromBot.id}
																color={fromBot.avatarColor}
																interactive={false}
																shape={fromBot.avatarShape}
																size={18}
																still
															/>
														)}
														<span className="font-medium text-(--omp-text)">
															{t("bots.handoffFrom", { name: fromName })}
														</span>
														{msg.workRef && (
															<span className="rounded-md bg-(--omp-accent-dim) px-1.5 py-px font-mono text-omp-xxs font-medium text-(--omp-accent)">
																#{msg.workRef}
															</span>
														)}
														<span
															title={formatBotExactDateTime(msg.createdAt)}
															className="ml-auto shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)"
														>
															{formatBotMessageTimestamp(msg.createdAt, timeNow, timeLabels)}
														</span>
													</div>
													<div
														className={
															handoffExpanded
																? "whitespace-pre-wrap break-words text-(--omp-text-secondary)"
																: "line-clamp-3 whitespace-pre-wrap break-words text-(--omp-text-secondary)"
														}
													>
														{handoffExpanded ? msg.content : (lines[0] ?? msg.content)}
													</div>
													{hasMoreLines && (
														<button
															type="button"
															onClick={() =>
																setExpandedHandoffs(prev => ({ ...prev, [msg.id]: !prev[msg.id] }))
															}
															className="self-start text-omp-xxs font-medium text-(--omp-accent) hover:underline"
														>
															{handoffExpanded
																? t("bots.approval.hideDetails")
																: t("bots.approval.showDetails")}
														</button>
													)}
												</div>
											</div>
										</Fragment>
									);
								}
								const regeneratePrompt = findPromptForAssistantMessage(msg);
								const isGroupedContinuation =
									!showDateDivider &&
									!showTimeGap &&
									!isUnreadMarker &&
									!showStepsAbove &&
									prevItem?.kind === "message" &&
									prevItem.message.role === msg.role &&
									prevItem.message.source === msg.source &&
									prevItem.message.routineName === msg.routineName &&
									(!msg.runId || !prevItem.message.runId || prevItem.message.runId === msg.runId) &&
									!msg.workRef &&
									!shouldBreakMessageGroup(prevItem.message.createdAt, msg.createdAt);
								if (isGroupedContinuation) {
									return (
										<Fragment key={item.id}>
											{timeSeparator}
											<div
												data-bot-message-id={msg.id}
												data-run-id={msg.runId ?? undefined}
												data-bot-message-role={msg.role}
												className={
													animateItem
														? `group relative omp-msg-enter -mt-2 flex flex-col gap-1.5 pl-[var(--omp-bot-gutter)] ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 py-1" : ""}`
														: `group relative -mt-2 flex flex-col gap-1.5 pl-[var(--omp-bot-gutter)] ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 py-1" : ""}`
												}
											>
												<span
													title={formatBotExactDateTime(msg.createdAt)}
													className="pointer-events-none absolute top-[4px] left-0 w-[34px] text-right text-omp-xxs tabular-nums text-(--omp-dim) opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
												>
													{formatClockTime(msg.createdAt)}
												</span>
												<BotMessageAttachments attachments={msg.attachments} />
												{msg.content && (
													<div className="omp-bot-prose text-omp-md text-(--omp-text)">
														<MarkdownRenderer content={msg.content} />
													</div>
												)}
												{msg.viewCard && (
													<BotViewCardRenderer
														key={msg.viewCard.id}
														card={msg.viewCard}
														onAction={value => handleSendText(value, [], { fromComposer: false })}
													/>
												)}
												<BotMessageActionBar
													content={msg.content}
													disabled={sending}
													onQuote={() => handleQuoteInsert(toBlockquote(msg.content))}
													onRetry={
														regeneratePrompt
															? () =>
																	void handleSendText(
																		regeneratePrompt.content,
																		regeneratePrompt.attachments ?? [],
																		{ fromComposer: false },
																	).catch(() => undefined)
															: undefined
													}
												/>
											</div>
										</Fragment>
									);
								}
								return (
									<Fragment key={item.id}>
										{timeSeparator}
										{unreadSeparator}
										<div
											data-bot-message-id={msg.id}
											data-run-id={msg.runId ?? undefined}
											data-bot-message-role={msg.role}
											className={
												animateItem
													? `group omp-msg-enter flex items-start gap-3 ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1" : ""}`
													: `group flex items-start gap-3 ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1" : ""}`
											}
										>
											<div className="mt-0.5 shrink-0">
												<BotAvatar
													botId={bot.id}
													color={bot.avatarColor}
													interactive={false}
													shape={bot.avatarShape}
													size={34}
													still
												/>
											</div>
											<div className="flex min-w-0 flex-1 flex-col gap-1.5">
												<div className="flex items-center gap-2">
													<span className="text-omp-sm font-semibold text-(--omp-text)">{bot.name}</span>
													{msg.source === "routine" && (
														<button
															type="button"
															onClick={() => onOpenDrawer?.("routines")}
															title={t("bots.routines")}
															className="omp-bot-surface-subtle inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs text-(--omp-muted) transition-colors hover:border-(--omp-border) hover:text-(--omp-text)"
														>
															<CalendarClock size={11} className="text-(--omp-accent)" />
															{msg.routineName || t("bots.routines")}
														</button>
													)}
													{msg.workRef && (
														<span className="omp-bot-surface-subtle inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-omp-xxs text-(--omp-muted)">
															<GitBranch size={11} className="text-(--omp-accent)" />
															{msg.workRef}
														</span>
													)}
													{!showTimeGap && (
														<span
															title={formatBotExactDateTime(msg.createdAt)}
															className="text-omp-xxs tabular-nums text-(--omp-dim)"
														>
															{formatBotMessageTimestamp(msg.createdAt, timeNow, timeLabels)}
														</span>
													)}
												</div>

												{showStepsAbove && <ToolRunGroup steps={runSteps} />}

												<BotMessageAttachments attachments={msg.attachments} />
												{msg.content && (
													<div className="omp-bot-prose text-omp-md text-(--omp-text)">
														<MarkdownRenderer content={msg.content} />
													</div>
												)}
												{msg.viewCard && (
													<BotViewCardRenderer
														key={msg.viewCard.id}
														card={msg.viewCard}
														onAction={value => handleSendText(value, [], { fromComposer: false })}
													/>
												)}
												<BotMessageActionBar
													content={msg.content}
													disabled={sending}
													onQuote={() => handleQuoteInsert(toBlockquote(msg.content))}
													onRetry={
														regeneratePrompt
															? () =>
																	void handleSendText(
																		regeneratePrompt.content,
																		regeneratePrompt.attachments ?? [],
																		{ fromComposer: false },
																	).catch(() => undefined)
															: undefined
													}
												/>
											</div>
										</div>
									</Fragment>
								);
							})}

							{/* Live thinking / tool calls / streaming assistant turn (calm single pill — no duplicate animation spam) */}
							{showLiveTurn && (
								<div className="omp-msg-enter flex items-start gap-3">
									<div className="mt-0.5 shrink-0">
										<BotAvatar
											botId={bot.id}
											color={bot.avatarColor}
											interactive={false}
											shape={bot.avatarShape}
											size={34}
											state={liveAvatarState}
										/>
									</div>
									<div className="flex min-w-0 flex-1 flex-col gap-1.5">
										<div className="flex items-center gap-2">
											<span className="text-omp-sm font-semibold text-(--omp-text)">{bot.name}</span>
										</div>
										{displayPrefs.showToolSteps && activeRunSteps.length > 0 && (
											<ToolRunGroup steps={activeRunSteps} />
										)}
										{streamingText ? (
											<div className="omp-streaming omp-bot-prose text-omp-md text-(--omp-text)">
												<StreamingMarkdown content={streamingText} />
											</div>
										) : isRetryingRun || !(displayPrefs.showToolSteps && activeRunSteps.length > 0) ? (
											<div>
												<div
													data-bot-thinking=""
													className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-omp-xs ${
														isRetryingRun
															? "border-(--omp-warning)/30 bg-(--omp-warning-dim) text-(--omp-warning)"
															: "border-(--omp-border-muted) bg-transparent text-(--omp-muted)"
													}`}
												>
													{isRetryingRun ? (
														<RotateCw size={12} className="animate-spin shrink-0" />
													) : (
														<WorkingDots />
													)}
													<span>{liveProgressText}</span>
													{isRetryingRun && activeRun?.retryReason && (
														<span className="truncate text-omp-xxs opacity-80">
															· {activeRun.retryReason}
														</span>
													)}
												</div>
											</div>
										) : null}
									</div>
								</div>
							)}

							{/* Queued follow-up messages rendered BELOW the live turn with per-item cancel */}
							{queuedUserMessages.map(({ run, message }) => (
								<div
									key={`queued-${run.id}`}
									data-bot-queued-run={run.id}
									className="omp-msg-enter flex flex-col items-end gap-1"
								>
									<div className="flex max-w-[78%] items-start gap-2 rounded-2xl rounded-br-md border border-dashed border-(--omp-user-msg-border)/70 bg-(--omp-user-msg-bg)/65 px-3.5 py-2 text-omp-md text-(--omp-text)">
										<div className="flex min-w-0 flex-1 flex-col gap-2 opacity-85">
											{message?.attachments && message.attachments.length > 0 && (
												<BotMessageAttachments attachments={message.attachments} />
											)}
											{(message?.content || !message?.attachments?.length) && (
												<div className="whitespace-pre-wrap break-words">
													{message?.content || t("bots.queuedRunFallback")}
												</div>
											)}
										</div>
										<button
											type="button"
											onClick={() =>
												void cancelRun(run.id).catch(err => setActionError(botErrorMessage(err)))
											}
											aria-label={t("bots.cancelQueued")}
											title={t("bots.cancelQueued")}
											className="mt-0.5 shrink-0 rounded-full p-0.5 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
										>
											<X size={13} />
										</button>
									</div>
									<span className="px-1 text-omp-xxs text-(--omp-dim)">{t("bots.runState.queued")}</span>
								</div>
							))}
						</div>
					)}

					{/* Surface recent failed run error in transcript with Retry + Dismiss */}
					{latestFailedRun && !showLiveTurn && (
						<div
							role="alert"
							className="mx-auto mt-4 flex w-full max-w-[760px] items-center gap-2.5 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3.5 py-2.5 text-omp-xs text-(--omp-text)"
						>
							<AlertTriangle size={14} className="shrink-0 text-(--omp-error)" />
							<div className="min-w-0 flex-1 break-words">
								<span>{latestFailedRun.error}</span>
								<span
									title={formatBotExactDateTime(latestFailedRun.endedAt ?? latestFailedRun.createdAt)}
									className="ml-2 text-omp-xxs tabular-nums text-(--omp-muted)"
								>
									{formatBotMessageTimestamp(
										latestFailedRun.endedAt ?? latestFailedRun.createdAt,
										timeNow,
										timeLabels,
									)}
								</span>
							</div>
							{canRetryFailedRun && (
								<Button
									size="sm"
									variant="secondary"
									disabled={sending}
									onClick={() => void handleRetryRun(latestFailedRun)}
									className="shrink-0"
								>
									<RotateCw size={12} className="mr-1" />
									{t("bots.retry")}
								</Button>
							)}
							<button
								type="button"
								aria-label={t("common.close")}
								title={t("common.close")}
								onClick={() => dismissFailedRun(latestFailedRun.id, targetKey)}
								className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<X size={13} />
							</button>
						</div>
					)}

					{/* Surface recent interrupted (cancelled) run with quick Retry + Dismiss */}
					{!latestFailedRun && latestCancelledRun && !showLiveTurn && (
						<div
							data-bot-interrupted=""
							className="omp-bot-surface-subtle mx-auto mt-3 flex w-full max-w-[760px] items-center gap-2 rounded-xl px-3 py-2 text-omp-xs text-(--omp-muted)"
						>
							<span className="flex-1">{t("bots.runInterrupted")}</span>
							{canRetryCancelledRun && (
								<button
									type="button"
									disabled={sending}
									onClick={() => void handleRetryRun(latestCancelledRun)}
									className="omp-bot-row inline-flex items-center gap-1 px-2 py-0.5 font-medium text-(--omp-text) disabled:opacity-50"
								>
									<RotateCw size={11} />
									{t("bots.retry")}
								</button>
							)}
							<button
								type="button"
								aria-label={t("common.close")}
								title={t("common.close")}
								onClick={() => dismissFailedRun(latestCancelledRun.id, targetKey)}
								className="rounded p-0.5 text-(--omp-dim) hover:text-(--omp-text)"
							>
								<X size={12} />
							</button>
						</div>
					)}

					{proposalsPresence.mounted && (
						<div className="omp-msg-enter mx-auto mt-4 flex w-full max-w-[760px] flex-col">
							{botProposals.map(proposal => (
								<Collapse key={proposal.id} open={!dismissedReceipts[proposal.id]}>
									<div className="pb-2.5">
										<RoutineProposalCard
											proposal={proposal}
											onDismiss={id => setDismissedReceipts(prev => ({ ...prev, [id]: true }))}
										/>
									</div>
								</Collapse>
							))}
						</div>
					)}
				</div>

				{/* Jump to latest button — anchored strictly inside the scroll viewport so it never overlaps approvals/composer */}
				<div
					data-visible={showJumpToLatest ? "true" : "false"}
					aria-hidden={!showJumpToLatest}
					inert={!showJumpToLatest || undefined}
					className="omp-pill-float pointer-events-none absolute right-0 bottom-4 left-0 z-10 flex justify-center"
				>
					<button
						type="button"
						tabIndex={showJumpToLatest ? 0 : -1}
						onClick={scrollToBottom}
						className={`omp-bot-card omp-card-interactive inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-omp-xs font-medium shadow-(--omp-shadow-md) hover:border-(--omp-border) ${
							unseenBelowCount > 0 ? "border-(--omp-accent)/50 text-(--omp-accent)" : "text-(--omp-text)"
						} ${showJumpToLatest ? "pointer-events-auto" : "pointer-events-none"}`}
					>
						<ArrowDown size={13} />
						<span>
							{unseenBelowCount > 0
								? t("bots.newMessages", { count: unseenBelowCount })
								: t("bots.jumpToLatest")}
						</span>
					</button>
				</div>
			</div>

			{/* Soft floating bottom composer dock — padded symmetrically with transcript scrollbar gutters */}
			<div className="omp-bot-dock-pad pt-2 pb-5">
				<div className="mx-auto flex w-full max-w-[760px] flex-col gap-2">
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />

					{pendingApprovals.map(approval => {
						const expanded = Boolean(expandedApprovals[approval.id]);
						const hasBody = Boolean(approval.body.trim());
						const riskLabel = formatRiskReasonLabel(approval.riskReason, t);
						const countdown =
							typeof approval.expiresAt === "number"
								? formatApprovalCountdown(approval.expiresAt - approvalNow)
								: null;
						const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
							approval.options,
							t("bots.allow"),
							t("bots.deny"),
						);
						return (
							<div
								key={approval.id}
								role="region"
								aria-label={approval.title}
								className="omp-bot-card omp-msg-enter flex flex-col border-(--omp-warning)/30 px-3.5 py-2.5 text-omp-xs"
							>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex min-w-0 flex-1 items-center gap-2">
										<ShieldAlert size={15} className="shrink-0 text-(--omp-warning)" />
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="max-w-full truncate font-semibold text-(--omp-text)">
													{approval.title}
												</span>
												{riskLabel && (
													<span className="inline-flex shrink-0 items-center rounded-full border border-(--omp-warning)/30 px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
														{riskLabel}
													</span>
												)}
												{countdown && (
													<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--omp-warning-dim) px-2 py-0.5 font-mono tabular-nums text-omp-xxs font-medium text-(--omp-warning)">
														<Clock3 size={10} />
														{t("bots.approval.expiresIn", { time: countdown })}
													</span>
												)}
											</div>
											{hasBody && !expanded && (
												<div className="truncate text-omp-xxs text-(--omp-muted)">{approval.body}</div>
											)}
										</div>
									</div>
									<div className="flex flex-wrap items-center gap-1.5">
										{hasBody && (
											<button
												type="button"
												aria-expanded={expanded}
												onClick={() =>
													setExpandedApprovals(prev => ({ ...prev, [approval.id]: !prev[approval.id] }))
												}
												className="inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-omp-xxs font-medium text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
											>
												{expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
												{expanded ? t("bots.approval.hideDetails") : t("bots.approval.showDetails")}
											</button>
										)}
										<Button
											size="sm"
											variant="secondary"
											onClick={() =>
												void resolveApproval(approval.id, false).catch(err =>
													setActionError(botErrorMessage(err)),
												)
											}
										>
											<X size={12} className="mr-1" />
											{denyLabel}
										</Button>
										{allowOptions.map((option, index) => (
											<Button
												key={option}
												size="sm"
												variant={index === 0 ? "primary" : "secondary"}
												onClick={() =>
													void resolveApproval(
														approval.id,
														true,
														hasExplicitOptions ? option : undefined,
													).catch(err => setActionError(botErrorMessage(err)))
												}
											>
												{index === 0 && <Check size={12} className="mr-1" />}
												{option}
											</Button>
										))}
									</div>
								</div>
								{hasBody && (
									<Collapse open={expanded}>
										<div className="pt-2">
											<pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs text-(--omp-text-secondary)">
												{approval.body}
											</pre>
										</div>
									</Collapse>
								)}
							</div>
						);
					})}

					<div className="relative">
						{hostMode === "local" && (
							<BotConnectorPopover
								open={connectorsOpen}
								botId={bot.id}
								onClose={() => setConnectorsOpen(false)}
								onSummaryChange={setActiveConnectorCount}
							/>
						)}
						<div className="omp-bot-composer flex flex-col">
							<BotAttachmentTray
								attachments={pendingAttachments}
								onRemove={id => setPendingAttachments(prev => prev.filter(item => item.id !== id))}
							/>
							<div className="flex items-end gap-1.5 py-2 pr-2 pl-2">
								<input
									ref={fileInputRef}
									type="file"
									multiple
									accept="image/*,video/*,*/*"
									className="hidden"
									onChange={event => {
										if (event.target.files) void attachFiles(event.target.files);
										event.target.value = "";
									}}
								/>
								<button
									type="button"
									aria-label={t("bots.attachFiles")}
									title={t("bots.attachFiles")}
									onClick={() => fileInputRef.current?.click()}
									className="omp-bot-row omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full text-(--omp-muted) hover:text-(--omp-text)"
								>
									<Paperclip size={16} />
								</button>
								{hostMode === "local" && (
									<button
										type="button"
										data-bot-connector-trigger=""
										aria-label={t("bots.connectors.popoverTitle")}
										aria-expanded={connectorsOpen}
										title={t("bots.connectors.popoverTitle")}
										onClick={() => setConnectorsOpen(prev => !prev)}
										className={`omp-bot-row omp-pressable relative flex size-9 shrink-0 items-center justify-center rounded-full ${
											connectorsOpen
												? "omp-bot-row-active text-(--omp-accent)"
												: "text-(--omp-muted) hover:text-(--omp-text)"
										}`}
									>
										<Plug size={15} />
										{activeConnectorCount !== null && activeConnectorCount > 0 && (
											<span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-(--omp-success)" />
										)}
									</button>
								)}
								<textarea
									ref={textareaRef}
									rows={1}
									value={draft}
									placeholder={t("bots.messagePlaceholder", { name: bot.name })}
									aria-label={t("bots.messagePlaceholder", { name: bot.name })}
									onPaste={handlePaste}
									onChange={event => {
										useInputHistoryStore.getState().resetNav();
										setDraft(event.target.value);
									}}
									onKeyDown={event => {
										if (isImeKeyEvent(event.nativeEvent)) return;
										if (
											event.key === "ArrowUp" &&
											!event.shiftKey &&
											!event.metaKey &&
											!event.ctrlKey &&
											!event.altKey
										) {
											const el = event.currentTarget;
											const beforeCaret = el.value.slice(0, el.selectionStart ?? 0);
											if (!beforeCaret.includes("\n")) {
												const recalled = useInputHistoryStore
													.getState()
													.prev(draft, { cwd: targetKey, owner: targetKey });
												if (recalled !== undefined) {
													event.preventDefault();
													setDraft(recalled);
												}
												return;
											}
										}
										if (
											event.key === "ArrowDown" &&
											!event.shiftKey &&
											!event.metaKey &&
											!event.ctrlKey &&
											!event.altKey
										) {
											const el = event.currentTarget;
											const afterCaret = el.value.slice(el.selectionEnd ?? el.value.length);
											if (!afterCaret.includes("\n")) {
												const recalled = useInputHistoryStore
													.getState()
													.next({ cwd: targetKey, owner: targetKey });
												if (recalled !== undefined) {
													event.preventDefault();
													setDraft(recalled);
												}
												return;
											}
										}
										const sendPressed = shiftEnterToSend
											? event.key === "Enter" && event.shiftKey
											: event.key === "Enter" && !event.shiftKey;
										if (sendPressed) {
											event.preventDefault();
											void handleSendText(draft);
										}
									}}
									className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent py-[7px] pl-1 text-omp-md leading-[22px] text-(--omp-text) placeholder:text-(--omp-dim) [field-sizing:content] focus:outline-none"
								/>
								{activeRun && !hasDraftOrFiles ? (
									<button
										type="button"
										aria-label={t("bots.stopRun")}
										title={t("bots.stopRun")}
										onClick={() =>
											void cancelRun(activeRun.id).catch(err => setActionError(botErrorMessage(err)))
										}
										className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full bg-(--omp-btn-danger-bg) text-(--omp-btn-danger-text) shadow-(--omp-shadow-sm) transition-[filter,transform] duration-150 hover:brightness-110"
									>
										<Square size={12} className="fill-current" />
									</button>
								) : (
									<>
										{activeRun && (
											<button
												type="button"
												aria-label={t("bots.stopRun")}
												title={t("bots.stopRun")}
												onClick={() =>
													void cancelRun(activeRun.id).catch(err => setActionError(botErrorMessage(err)))
												}
												className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full border border-(--omp-error)/35 bg-(--omp-error-dim) text-(--omp-error) transition-[filter,transform] duration-150 hover:brightness-110"
											>
												<Square size={11} className="fill-current" />
											</button>
										)}
										<button
											type="button"
											aria-label={t("bots.send")}
											disabled={!hasDraftOrFiles || sending}
											onClick={() => void handleSendText(draft)}
											className={`omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full transition-[background-color,color,filter,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent) ${
												hasDraftOrFiles && !sending
													? "bg-(--omp-accent) text-(--omp-bg-primary) shadow-(--omp-shadow-sm) hover:brightness-110"
													: "cursor-not-allowed bg-(--omp-selected-bg) text-(--omp-dim)"
											}`}
										>
											<ArrowUp size={16} strokeWidth={2.25} />
										</button>
									</>
								)}
							</div>
							<BotComposerQuickControls bot={bot} onError={setActionError} />
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}
