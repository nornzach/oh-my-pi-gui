import {
	AlertTriangle,
	ArrowDown,
	ArrowUp,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	Paperclip,
	RotateCw,
	ShieldAlert,
	Square,
	Users,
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
	BotGroup,
	BotProfile,
	BotRun,
	BotToolStep,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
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
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";
import {
	BotAttachmentTray,
	BotMessageAttachments,
	readBotAttachmentsFromFiles,
	revokeAttachmentBlobUrls,
} from "./BotAttachments";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotInlineFindBar, BotMessageActionBar } from "./BotMessageActions";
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
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export interface GroupChatPanelProps {
	group: BotGroup;
}

const SCROLL_BOTTOM_THRESHOLD = 80;
const JUMP_TO_LATEST_SHOW_THRESHOLD = 160;
const EMPTY_ATTACHMENTS: BotAttachment[] = [];

type MentionCandidate =
	| { kind: "everyone"; id: "__everyone__"; name: "everyone"; role?: string }
	| { kind: "bot"; id: string; name: string; role?: string; bot: BotProfile };

function formatApprovalCountdown(ms: number): string {
	const totalSec = Math.max(0, Math.ceil(ms / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
	return `${secs}s`;
}

export function GroupChatPanel({ group }: GroupChatPanelProps) {
	const t = useT();
	const { lang } = useLang();
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const targetKey = `group:${group.id}`;
	const bots = useBotHostStore(s => s.bots);
	const runs = useBotHostStore(s => s.runs);
	const delegations = useBotHostStore(s => s.delegations);
	const toolSteps = useBotHostStore(s => s.toolSteps);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const approvals = useBotHostStore(s => s.approvals);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const setActiveBotId = useBotHostStore(s => s.setActiveBotId);
	const rawMessages = useBotHostStore(s => s.groupMessages[group.id]);
	const groupMessagesLoaded = useBotHostStore(s => Boolean(s.groupMessagesLoaded[group.id]));
	const messages = rawMessages ?? [];
	const rawStreamingMap = useBotHostStore(s => s.groupStreaming[group.id]);
	const streamingMap = rawStreamingMap ?? {};
	const hostMode = useBotHostStore(s => s.hostMode);
	const dismissedFailedRunIds = useBotHostStore(s => s.dismissedFailedRunIds);
	const storedDraft = useBotHostStore(s => s.draftsByTarget[targetKey]);
	const unreadDividerMessageId = useBotHostStore(s => s.unreadDividerMessageIdByTarget[targetKey]);
	const jumpToRunRequest = useBotHostStore(s => s.jumpToRunRequest);
	const sendGroupMessage = useBotHostStore(s => s.sendGroupMessage);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const clearTargetDraft = useBotHostStore(s => s.clearTargetDraft);
	const dismissFailedRun = useBotHostStore(s => s.dismissFailedRun);
	const clearUnreadDivider = useBotHostStore(s => s.clearUnreadDivider);
	const clearJumpToRun = useBotHostStore(s => s.clearJumpToRun);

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
	const [mentionState, setMentionState] = useState<{ filter: string; start: number; end: number } | null>(null);
	const [mentionSelectedIdx, setMentionSelectedIdx] = useState(0);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [unseenBelowCount, setUnseenBelowCount] = useState(0);
	const [timeNow, setTimeNow] = useState(() => Date.now());
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [approvalNow, setApprovalNow] = useState(() => Date.now());
	const [findOpen, setFindOpen] = useState(false);
	const [findFocusNonce, setFindFocusNonce] = useState(0);
	const [findScrollNonce, setFindScrollNonce] = useState(0);
	const [findQuery, setFindQuery] = useState("");
	const [activeFindIdx, setActiveFindIdx] = useState(0);
	const [pendingJumpRunId, setPendingJumpRunId] = useState<string | null>(null);
	const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
	const mentionContainerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!targetKey) return;
		void useInputHistoryStore.getState().hydrate();
		useInputHistoryStore.getState().resetNav();
		return () => useInputHistoryStore.getState().resetNav();
	}, [targetKey]);

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const transcriptContentRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const seenMessageIdsRef = useRef<Set<string>>(new Set());
	const hydratedRef = useRef(groupMessagesLoaded || messages.length > 0);
	const recentLiveRunIdsRef = useRef<Set<string>>(new Set());

	const visibleGroupMsgs = useMemo(() => messages.filter(msg => !isHiddenBotStubMessage(msg)), [messages]);
	const groupTimelineEntries = useMemo(() => {
		let maxTimelineTs = 0;
		return visibleGroupMsgs.map((msg, index) => {
			const prevMsg = index > 0 ? visibleGroupMsgs[index - 1] : null;
			const effectiveTs = Math.max(msg.createdAt, maxTimelineTs);
			const prevEffectiveTs = index > 0 ? maxTimelineTs : undefined;
			const sameRunAsPrev = Boolean(msg.runId && prevMsg?.runId && msg.runId === prevMsg.runId);
			const showDateDivider = prevEffectiveTs === undefined || !isSameCalendarDay(prevEffectiveTs, effectiveTs);
			const showTimeGap =
				!showDateDivider && !sameRunAsPrev && shouldShowTimeGapDivider(prevEffectiveTs, effectiveTs);
			maxTimelineTs = effectiveTs;
			return { msg, prevMsg, showDateDivider, showTimeGap };
		});
	}, [visibleGroupMsgs]);

	const memberBots = useMemo(() => bots.filter(b => group.memberIds.includes(b.id)), [bots, group.memberIds]);
	const botById = useMemo(() => {
		const map = new Map<string, BotProfile>();
		for (const bot of bots) map.set(bot.id, bot);
		return map;
	}, [bots]);

	const mentionCandidates = useMemo<MentionCandidate[]>(() => {
		if (!mentionState) return [];
		const needle = mentionState.filter.toLowerCase();
		const list: MentionCandidate[] = [];
		if (memberBots.length > 1 && ("everyone".includes(needle) || "all".includes(needle))) {
			list.push({
				kind: "everyone",
				id: "__everyone__",
				name: "everyone",
				role: t("bots.groupMemberCount", { count: memberBots.length }),
			});
		}
		for (const bot of memberBots) {
			if (!needle || bot.name.toLowerCase().includes(needle)) {
				list.push({ kind: "bot", id: bot.id, name: bot.name, role: bot.role, bot });
			}
		}
		return list;
	}, [memberBots, mentionState, t]);

	useEffect(() => {
		setMentionSelectedIdx(prev =>
			mentionCandidates.length === 0 ? 0 : Math.min(prev, mentionCandidates.length - 1),
		);
	}, [mentionCandidates.length]);

	const streamingEntries = useMemo(
		() => Object.entries(streamingMap).filter(([, text]) => text.length > 0),
		[streamingMap],
	);
	const streamingChars = useMemo(
		() => streamingEntries.reduce((sum, [, text]) => sum + text.length, 0),
		[streamingEntries],
	);
	const runningMemberBots = useMemo(() => {
		const streamingIds = new Set(streamingEntries.map(([id]) => id));
		const runningIds = new Set(runs.filter(r => r.state === "running" && r.groupId === group.id).map(r => r.botId));
		return memberBots.filter(b => runningIds.has(b.id) && !streamingIds.has(b.id));
	}, [memberBots, runs, streamingEntries, group.id]);

	const groupStepsByRun = useMemo(() => {
		const map = new Map<string, BotToolStep[]>();
		for (const [runId, steps] of Object.entries(toolSteps)) {
			const groupSteps = steps.filter(step => step.groupId === group.id);
			if (groupSteps.length > 0) map.set(runId, groupSteps);
		}
		return map;
	}, [toolSteps, group.id]);

	const firstBotMsgIdByRun = useMemo(() => {
		const map = new Map<string, string>();
		for (const msg of messages) {
			if (msg.senderKind === "bot" && msg.runId && !map.has(msg.runId)) {
				map.set(msg.runId, msg.id);
			}
		}
		return map;
	}, [messages]);

	const activeRunByBotId = useMemo(() => {
		const map = new Map<string, BotRun>();
		for (const run of runs) {
			if (
				run.state === "running" &&
				run.groupId === group.id &&
				group.memberIds.includes(run.botId) &&
				!map.has(run.botId)
			) {
				map.set(run.botId, run);
			}
		}
		return map;
	}, [runs, group.id, group.memberIds]);

	const activeGroupRuns = useMemo(
		() => runs.filter(run => (run.state === "running" || run.state === "queued") && run.groupId === group.id),
		[runs, group.id],
	);

	const groupDelegations = useMemo(
		() =>
			delegations
				.filter(d => d.groupId === group.id)
				.slice(0, 20)
				.reverse(),
		[delegations, group.id],
	);

	const failedGroupRuns = useMemo(() => {
		const nonSkipped = runs.filter(run => run.groupId === group.id && run.state !== "skipped_overlap");
		if (nonSkipped.length === 0) return [];
		const latestUser = [...messages].reverse().find(m => m.senderKind === "user");
		const turnStart = latestUser?.createdAt ?? 0;
		const latestByBot = new Map<string, BotRun>();
		for (const run of nonSkipped) {
			if (turnStart > 0 && run.createdAt < turnStart) continue;
			const prev = latestByBot.get(run.botId);
			if (!prev || (run.endedAt ?? run.createdAt) > (prev.endedAt ?? prev.createdAt)) {
				latestByBot.set(run.botId, run);
			}
		}
		const failed: BotRun[] = [];
		for (const run of latestByBot.values()) {
			if (run.state !== "failed" || !run.error || dismissedFailedRunIds[run.id]) continue;
			const failedAt = run.endedAt ?? run.createdAt;
			const newerBotReply = [...messages]
				.reverse()
				.find(m => m.senderKind === "bot" && m.senderBotId === run.botId && m.runId !== run.id);
			if (newerBotReply && newerBotReply.createdAt > failedAt) continue;
			failed.push(run);
		}
		return failed.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
	}, [runs, group.id, messages, dismissedFailedRunIds]);

	const retryableGroupUserMessage = useMemo(() => {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const msg = messages[i];
			if (msg?.senderKind === "user" && (msg.content.trim() || (msg.attachments && msg.attachments.length > 0))) {
				return msg;
			}
		}
		return null;
	}, [messages]);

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

	const unattachedGroupRuns = useMemo(() => {
		const attachedRunIds = new Set<string>();
		for (const msg of messages) {
			if (msg.runId) attachedRunIds.add(msg.runId);
		}
		for (const run of activeRunByBotId.values()) {
			attachedRunIds.add(run.id);
		}
		const extras: Array<{ runId: string; botId: string; steps: BotToolStep[] }> = [];
		for (const [runId, steps] of groupStepsByRun) {
			if (attachedRunIds.has(runId)) continue;
			const botId = steps[0]?.botId ?? "";
			extras.push({ runId, botId, steps });
		}
		extras.sort((a, b) => (a.steps[0]?.startedAt ?? 0) - (b.steps[0]?.startedAt ?? 0));
		return extras.slice(-5);
	}, [groupStepsByRun, messages, activeRunByBotId]);

	const groupPendingApprovals = useMemo(() => {
		const activeDelegationTargetBots = new Set(
			groupDelegations.filter(d => d.state === "running" || d.state === "waiting").map(d => d.toBotId),
		);
		return approvals.filter(
			(item: BotApproval) =>
				item.state === "pending" &&
				(item.groupId === group.id || (!item.groupId && activeDelegationTargetBots.has(item.botId))),
		);
	}, [approvals, group.id, groupDelegations]);

	const hasExpiringApproval = useMemo(
		() => groupPendingApprovals.some(item => typeof item.expiresAt === "number"),
		[groupPendingApprovals],
	);

	useEffect(() => {
		if (!hasExpiringApproval) return;
		setApprovalNow(Date.now());
		const timer = setInterval(() => setApprovalNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [hasExpiringApproval]);

	const lastTailVisibleIdRef = useRef<string | null>(
		visibleGroupMsgs.length > 0 ? visibleGroupMsgs[visibleGroupMsgs.length - 1]!.id : null,
	);
	const lastTailVisibleAtRef = useRef<number>(
		visibleGroupMsgs.length > 0 ? visibleGroupMsgs[visibleGroupMsgs.length - 1]!.createdAt : 0,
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
		const tail = visibleGroupMsgs.length > 0 ? visibleGroupMsgs[visibleGroupMsgs.length - 1]! : null;
		const prevTailId = lastTailVisibleIdRef.current;
		const prevTailAt = lastTailVisibleAtRef.current;
		if (!tail) {
			lastTailVisibleIdRef.current = null;
			lastTailVisibleAtRef.current = 0;
		} else {
			if (prevTailId === null) {
				if (hydratedRef.current) {
					newTailCount = visibleGroupMsgs.filter(m => m.senderKind !== "user").length;
				}
			} else if (prevTailId !== tail.id) {
				const prevIdx = visibleGroupMsgs.findIndex(m => m.id === prevTailId);
				if (prevIdx >= 0) {
					newTailCount = visibleGroupMsgs.slice(prevIdx + 1).filter(m => m.senderKind !== "user").length;
				} else {
					newTailCount = visibleGroupMsgs.filter(m => m.senderKind !== "user" && m.createdAt > prevTailAt).length;
				}
			}
			lastTailVisibleIdRef.current = tail.id;
			lastTailVisibleAtRef.current = tail.createdAt;
		}

		if (
			visibleGroupMsgs.length === 0 &&
			streamingChars === 0 &&
			runningMemberBots.length === 0 &&
			groupStepsByRun.size === 0
		) {
			return;
		}
		if (pinnedToBottomRef.current) {
			scrollToBottom();
		} else if (newTailCount > 0 || streamingChars > 0 || runningMemberBots.length > 0) {
			setShowJumpToLatest(true);
			if (newTailCount > 0) setUnseenBelowCount(prev => prev + newTailCount);
		}
	}, [visibleGroupMsgs, streamingChars, runningMemberBots.length, groupStepsByRun.size, scrollToBottom]);

	const findMatches = useMemo(() => {
		const needle = findQuery.trim().toLowerCase();
		if (!findOpen || !needle) return [] as string[];
		return visibleGroupMsgs.filter(m => m.content.toLowerCase().includes(needle)).map(m => m.id);
	}, [findOpen, findQuery, visibleGroupMsgs]);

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
		if (jumpToRunRequest?.target.kind !== "group" || jumpToRunRequest.target.id !== group.id) {
			return;
		}
		const targetRunId = jumpToRunRequest.runId;
		setPendingJumpRunId(targetRunId);
		setHighlightedRunId(targetRunId);
		clearJumpToRun();
	}, [jumpToRunRequest, group.id, clearJumpToRun]);

	useEffect(() => {
		if (!pendingJumpRunId) return;
		const el =
			visibleGroupMsgs.length > 0
				? scrollContainerRef.current?.querySelector<HTMLElement>(`[data-run-id="${pendingJumpRunId}"]`)
				: null;
		if (el) {
			el.scrollIntoView?.({ block: "center", behavior: "smooth" });
			setPendingJumpRunId(null);
		} else if (groupMessagesLoaded) {
			const timer = setTimeout(() => {
				const retryEl = scrollContainerRef.current?.querySelector<HTMLElement>(
					`[data-run-id="${pendingJumpRunId}"]`,
				);
				retryEl?.scrollIntoView?.({ block: "center", behavior: "smooth" });
				setPendingJumpRunId(null);
			}, 60);
			return () => clearTimeout(timer);
		}
	}, [pendingJumpRunId, groupMessagesLoaded, visibleGroupMsgs.length]);

	useEffect(() => {
		if (!highlightedRunId) return;
		const timer = setTimeout(() => setHighlightedRunId(null), 2400);
		return () => clearTimeout(timer);
	}, [highlightedRunId]);

	const mentionPopoverOpen = Boolean(mentionState);
	useEffect(() => {
		if (!mentionPopoverOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			if (mentionContainerRef.current && !mentionContainerRef.current.contains(event.target as Node)) {
				setMentionState(null);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event)) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setMentionState(null);
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [mentionPopoverOpen]);

	const updateMentionAtCaret = useCallback((value: string, caret: number) => {
		const before = value.slice(0, caret);
		const match = before.match(/(?:^|\s)@([^\s@]*)$/);
		if (!match) {
			setMentionState(null);
			return;
		}
		const token = match[1] ?? "";
		const start = caret - token.length - 1;
		setMentionState({ filter: token, start, end: caret });
		setMentionSelectedIdx(0);
	}, []);

	const handleDraftChange = (value: string, caret?: number) => {
		useInputHistoryStore.getState().resetNav();
		setDraft(value);
		updateMentionAtCaret(value, caret ?? value.length);
	};

	const insertMention = (botName: string) => {
		const current = useBotHostStore.getState().draftsByTarget[targetKey]?.text ?? "";
		const active = mentionState;
		let next: string;
		let nextCaret: number;
		if (active && active.start >= 0 && active.end <= current.length) {
			const inserted = `@${botName} `;
			next = `${current.slice(0, active.start)}${inserted}${current.slice(active.end)}`;
			nextCaret = active.start + inserted.length;
		} else {
			const inserted = `@${botName} `;
			const spacer = current && !/\s$/.test(current) ? " " : "";
			next = `${current}${spacer}${inserted}`;
			nextCaret = next.length;
		}
		setDraft(next);
		setMentionState(null);
		requestAnimationFrame(() => {
			textareaRef.current?.focus();
			textareaRef.current?.setSelectionRange?.(nextCaret, nextCaret);
		});
	};

	const handleQuoteInsert = useCallback(
		(quoteMarkdown: string, mentionName?: string) => {
			const current = useBotHostStore.getState().draftsByTarget[targetKey]?.text ?? "";
			const el = textareaRef.current;
			const caret = el ? (el.selectionStart ?? current.length) : current.length;
			const prefixed = mentionName ? `@${mentionName}\n${quoteMarkdown}` : quoteMarkdown;
			const next = insertQuote(current, caret, prefixed);
			setDraft(next.text);
			requestAnimationFrame(() => {
				textareaRef.current?.focus();
				textareaRef.current?.setSelectionRange?.(next.caret, next.caret);
			});
		},
		[targetKey, setDraft],
	);

	const handleEditResend = useCallback(
		(text: string) => {
			setDraft(text);
			requestAnimationFrame(() => {
				textareaRef.current?.focus();
				textareaRef.current?.setSelectionRange?.(text.length, text.length);
			});
		},
		[setDraft],
	);

	const attachFiles = useCallback(
		async (fileList: FileList | File[]) => {
			const files = Array.from(fileList);
			if (files.length === 0) return;
			try {
				const parsed = await readBotAttachmentsFromFiles(files, hostMode !== "local");
				if (parsed.length > 0) setPendingAttachments(prev => [...prev, ...parsed]);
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

	const sendGroupContent = async (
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
			setMentionState(null);
		}
		pinnedToBottomRef.current = true;
		try {
			if (list.length > 0) await sendGroupMessage(group.id, trimmed, list);
			else await sendGroupMessage(group.id, trimmed);
			if (fromComposer && list.length > 0) revokeAttachmentBlobUrls(list);
			scrollToBottom();
		} catch (err) {
			if (fromComposer) {
				setTargetDraft(targetKey, { text: trimmed, attachments: list });
			}
			setActionError(botErrorMessage(err));
		} finally {
			setSending(false);
		}
	};

	const handleSend = () => sendGroupContent(draft, undefined, { fromComposer: true });

	const handleRetryFailedGroupRuns = () => {
		if (!retryableGroupUserMessage || failedGroupRuns.length === 0) return;
		let retryText = retryableGroupUserMessage.content;
		const failedBotIds = new Set(failedGroupRuns.map(run => run.botId));
		const isSubset = memberBots.length > 1 && failedBotIds.size < memberBots.length;
		if (isSubset) {
			const failedNames = failedGroupRuns
				.map(run => botById.get(run.botId)?.name)
				.filter((name): name is string => Boolean(name));
			const missingMentions = failedNames.filter(
				name => !retryText.toLowerCase().includes(`@${name.toLowerCase()}`),
			);
			if (missingMentions.length > 0) {
				const prefix = missingMentions.map(name => `@${name}`).join(" ");
				retryText = retryText.trim() ? `${prefix} ${retryText.trim()}` : prefix;
			}
		}
		void sendGroupContent(retryText, retryableGroupUserMessage.attachments ?? [], { fromComposer: false });
	};

	const handleStopGroupRuns = async () => {
		if (activeGroupRuns.length === 0) return;
		const results = await Promise.allSettled(activeGroupRuns.map(run => cancelRun(run.id)));
		const rejected = results.find((res): res is PromiseRejectedResult => res.status === "rejected");
		if (rejected) setActionError(botErrorMessage(rejected.reason));
	};

	const hasTranscript =
		messages.length > 0 ||
		streamingEntries.length > 0 ||
		runningMemberBots.length > 0 ||
		unattachedGroupRuns.length > 0;

	for (const run of activeRunByBotId.values()) {
		recentLiveRunIdsRef.current.add(run.id);
	}
	const shouldAnimateNew = hydratedRef.current;
	useEffect(() => {
		for (const msg of messages) {
			seenMessageIdsRef.current.add(msg.id);
		}
		if (!hydratedRef.current && (groupMessagesLoaded || messages.length > 0)) {
			hydratedRef.current = true;
		}
	}, [messages, groupMessagesLoaded]);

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

	const hasDraftOrFiles = Boolean(draft.trim() || pendingAttachments.length > 0);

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

			{/* Viewport wrapper keeps Jump-to-Latest and Find bar strictly inside the scroll region */}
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
				<TranscriptQuoteAction transcriptRef={scrollContainerRef} onQuote={quote => handleQuoteInsert(quote)} />

				{/* Scrollable transcript */}
				<div
					ref={scrollContainerRef}
					onScroll={handleScroll}
					className="omp-bot-transcript-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5"
				>
					{!hasTranscript ? (
						<div className="mx-auto my-auto flex max-w-md flex-col items-center text-center">
							<RoomAvatar members={memberBots} size={64} />
							<h3 className="mt-3 text-omp-xl font-semibold text-(--omp-text)">{group.name}</h3>
							<p className="mt-1.5 text-omp-sm leading-relaxed text-(--omp-muted)">
								{group.notice || t("bots.groupEmptyHint")}
							</p>
							{memberBots.length > 0 && (
								<div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
									{memberBots.map(member => (
										<button
											key={member.id}
											type="button"
											onClick={() => insertMention(member.name)}
											className="omp-bot-surface-subtle omp-card-interactive inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-omp-xs font-medium text-(--omp-text-secondary) hover:border-(--omp-border) hover:text-(--omp-text)"
										>
											<BotAvatar
												botId={member.id}
												color={member.avatarColor}
												interactive={false}
												shape={member.avatarShape}
												size={16}
												still
											/>
											<span>@{member.name}</span>
										</button>
									))}
								</div>
							)}
						</div>
					) : (
						<div ref={transcriptContentRef} className="mx-auto flex w-full max-w-[760px] flex-col gap-4">
							{groupTimelineEntries.map(({ msg, prevMsg, showDateDivider, showTimeGap }) => {
								const isUser = msg.senderKind === "user";
								const isSystem = msg.senderKind === "system";
								const senderBot = msg.senderBotId ? botById.get(msg.senderBotId) : undefined;
								const isFresh = shouldAnimateNew && !seenMessageIdsRef.current.has(msg.id);
								const settledFromLive =
									msg.senderKind === "bot" && Boolean(msg.runId && recentLiveRunIdsRef.current.has(msg.runId));
								const animateItem = isFresh && !settledFromLive;
								const isUnreadMarker = unreadDividerMessageId === msg.id;
								const isHighlighted =
									activeFindMsgId === msg.id || (highlightedRunId !== null && msg.runId === highlightedRunId);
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
								const timeSeparator = showDateDivider ? (
									<div
										data-bot-date-divider=""
										className="-my-0.5 flex items-center gap-3 text-omp-xxs font-medium text-(--omp-dim)"
									>
										<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
										<span
											title={formatBotExactDateTime(msg.createdAt)}
											className="px-2.5 py-0.5 tabular-nums"
										>
											{formatBotDateDivider(msg.createdAt, timeNow, lang, timeLabels)}
										</span>
										<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
									</div>
								) : showTimeGap ? (
									<div data-bot-time-gap="" className="-my-1 flex justify-center">
										<span
											title={formatBotExactDateTime(msg.createdAt)}
											className="rounded-full bg-(--omp-selected-bg) px-2.5 py-0.5 text-omp-xxs tabular-nums text-(--omp-dim)"
										>
											{formatClockTime(msg.createdAt)}
										</span>
									</div>
								) : null;

								if (isSystem) {
									return (
										<Fragment key={msg.id}>
											{timeSeparator}
											{unreadSeparator}
											<div
												data-bot-message-id={msg.id}
												data-run-id={msg.runId ?? undefined}
												className={cx(
													"omp-bot-surface-subtle ml-[var(--omp-bot-gutter)] flex items-center justify-between gap-2 px-3.5 py-2 text-omp-xs text-(--omp-muted)",
													animateItem && "omp-msg-enter",
													isHighlighted && "ring-2 ring-(--omp-accent)/60",
												)}
											>
												<span>{msg.content}</span>
												<span
													title={formatBotExactDateTime(msg.createdAt)}
													className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)"
												>
													{formatBotMessageTimestamp(msg.createdAt, timeNow, timeLabels)}
												</span>
											</div>
										</Fragment>
									);
								}
								if (isUser) {
									return (
										<Fragment key={msg.id}>
											{timeSeparator}
											{unreadSeparator}
											<div
												data-bot-message-id={msg.id}
												data-run-id={msg.runId ?? undefined}
												className={cx(
													"group flex flex-col items-end gap-1",
													animateItem && "omp-msg-enter",
													isHighlighted && "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1",
												)}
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
								const msgSteps = msg.runId ? (groupStepsByRun.get(msg.runId) ?? []) : [];
								const activeBotRunId = msg.senderBotId ? activeRunByBotId.get(msg.senderBotId)?.id : undefined;
								const isPrimaryForRun = !msg.runId || firstBotMsgIdByRun.get(msg.runId) === msg.id;
								const showMsgSteps =
									displayPrefs.showToolSteps &&
									isPrimaryForRun &&
									msgSteps.length > 0 &&
									msg.runId !== activeBotRunId;
								const isGroupedContinuation =
									!showDateDivider &&
									!showTimeGap &&
									!isUnreadMarker &&
									!showMsgSteps &&
									prevMsg?.senderKind === "bot" &&
									prevMsg.senderBotId === msg.senderBotId &&
									(!msg.runId || !prevMsg.runId || prevMsg.runId === msg.runId) &&
									!shouldBreakMessageGroup(prevMsg.createdAt, msg.createdAt);
								if (isGroupedContinuation) {
									return (
										<Fragment key={msg.id}>
											{timeSeparator}
											<div
												data-bot-message-id={msg.id}
												data-run-id={msg.runId ?? undefined}
												className={cx(
													"group relative -mt-2 flex flex-col gap-1.5 pl-[var(--omp-bot-gutter)]",
													animateItem && "omp-msg-enter",
													isHighlighted && "rounded-xl ring-2 ring-(--omp-accent)/60 py-1",
												)}
											>
												<span
													title={formatBotExactDateTime(msg.createdAt)}
													className="pointer-events-none absolute top-[4px] left-0 w-[34px] text-right text-omp-xxs tabular-nums text-(--omp-dim) opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
												>
													{formatClockTime(msg.createdAt)}
												</span>
												<BotMessageAttachments attachments={msg.attachments} />
												<div className="omp-bot-prose text-omp-md text-(--omp-text)">
													<MarkdownRenderer content={msg.content} />
												</div>
												<BotMessageActionBar
													content={msg.content}
													disabled={sending}
													onQuote={() => handleQuoteInsert(toBlockquote(msg.content), senderBot?.name)}
												/>
											</div>
										</Fragment>
									);
								}
								return (
									<Fragment key={msg.id}>
										{timeSeparator}
										{unreadSeparator}
										<div
											data-bot-message-id={msg.id}
											data-run-id={msg.runId ?? undefined}
											className={cx(
												"group flex items-start gap-3",
												animateItem && "omp-msg-enter",
												isHighlighted && "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1",
											)}
										>
											<div className="mt-0.5 shrink-0">
												{senderBot ? (
													<BotAvatar
														botId={senderBot.id}
														color={senderBot.avatarColor}
														interactive={false}
														shape={senderBot.avatarShape}
														size={34}
														still
													/>
												) : (
													<div className="size-[34px] rounded-full bg-(--omp-selected-bg)" />
												)}
											</div>
											<div className="flex min-w-0 flex-1 flex-col gap-1.5">
												<div className="flex items-center gap-2">
													<span className="text-omp-sm font-semibold text-(--omp-text)">
														{senderBot?.name ?? msg.senderBotId ?? "Bot"}
													</span>
													{!showTimeGap && (
														<span
															title={formatBotExactDateTime(msg.createdAt)}
															className="text-omp-xxs tabular-nums text-(--omp-dim)"
														>
															{formatBotMessageTimestamp(msg.createdAt, timeNow, timeLabels)}
														</span>
													)}
												</div>
												{showMsgSteps && <ToolRunGroup steps={msgSteps} />}
												<BotMessageAttachments attachments={msg.attachments} />
												<div className="omp-bot-prose text-omp-md text-(--omp-text)">
													<MarkdownRenderer content={msg.content} />
												</div>
												<BotMessageActionBar
													content={msg.content}
													disabled={sending}
													onQuote={() => handleQuoteInsert(toBlockquote(msg.content), senderBot?.name)}
												/>
											</div>
										</div>
									</Fragment>
								);
							})}

							{displayPrefs.showToolSteps &&
								unattachedGroupRuns.map(entry => {
									const senderBot = entry.botId ? botById.get(entry.botId) : undefined;
									return (
										<div key={`group-run-${entry.runId}`} className="flex items-start gap-3">
											<div className="mt-0.5 shrink-0">
												{senderBot ? (
													<BotAvatar
														botId={senderBot.id}
														color={senderBot.avatarColor}
														interactive={false}
														shape={senderBot.avatarShape}
														size={34}
														still
													/>
												) : (
													<div className="size-[34px] rounded-full bg-(--omp-selected-bg)" />
												)}
											</div>
											<div className="flex min-w-0 flex-1 flex-col gap-1.5">
												{(senderBot || entry.steps[0]?.startedAt) && (
													<div className="flex items-center gap-2">
														{senderBot && (
															<span className="text-omp-sm font-semibold text-(--omp-text-secondary)">
																{senderBot.name}
															</span>
														)}
														{entry.steps[0]?.startedAt && (
															<span
																title={formatBotExactDateTime(entry.steps[0].startedAt)}
																className="text-omp-xxs tabular-nums text-(--omp-dim)"
															>
																{formatBotMessageTimestamp(
																	entry.steps[0].startedAt,
																	timeNow,
																	timeLabels,
																)}
															</span>
														)}
													</div>
												)}
												<ToolRunGroup steps={entry.steps} />
											</div>
										</div>
									);
								})}

							{runningMemberBots.map(member => {
								const activeRun = activeRunByBotId.get(member.id);
								const activeRunId = activeRun?.id;
								const activeSteps = activeRunId ? (groupStepsByRun.get(activeRunId) ?? []) : [];
								const runningStep =
									activeSteps.find(step => step.state === "running") ?? activeSteps[activeSteps.length - 1];
								const isRetrying = Boolean(
									activeRun && typeof activeRun.retryAttempt === "number" && activeRun.retryAttempt > 0,
								);
								const progressLabel = isRetrying
									? t("bots.retrying", {
											attempt: activeRun?.retryAttempt ?? 1,
											max: activeRun?.retryMaxAttempts ?? 3,
										})
									: displayPrefs.showToolSteps
										? t("bots.thinking")
										: friendlyToolProgressLabel(runningStep, botById, t) || t("bots.thinking");
								return (
									<div key={`thinking-${member.id}`} className="omp-msg-enter flex items-start gap-3">
										<div className="mt-0.5 shrink-0">
											<BotAvatar
												botId={member.id}
												color={member.avatarColor}
												interactive={false}
												shape={member.avatarShape}
												size={34}
												state="working"
											/>
										</div>
										<div className="flex min-w-0 flex-1 flex-col gap-1.5">
											<div className="flex items-center gap-2">
												<span className="text-omp-sm font-semibold text-(--omp-text)">{member.name}</span>
												{activeRunId && (
													<button
														type="button"
														onClick={() =>
															void cancelRun(activeRunId).catch(err =>
																setActionError(botErrorMessage(err)),
															)
														}
														title={t("bots.stopRun")}
														className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-error)"
													>
														<Square size={9} className="fill-current" />
														<span>{t("bots.stopRun")}</span>
													</button>
												)}
											</div>
											{displayPrefs.showToolSteps && activeSteps.length > 0 && (
												<ToolRunGroup steps={activeSteps} />
											)}
											{(isRetrying || !(displayPrefs.showToolSteps && activeSteps.length > 0)) && (
												<div>
													<div
														data-bot-thinking=""
														className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-omp-xs ${
															isRetrying
																? "border-(--omp-warning)/30 bg-(--omp-warning-dim) text-(--omp-warning)"
																: "border-(--omp-border-muted) bg-transparent text-(--omp-muted)"
														}`}
													>
														{isRetrying ? (
															<RotateCw size={12} className="animate-spin shrink-0" />
														) : (
															<WorkingDots />
														)}
														<span>{progressLabel}</span>
													</div>
												</div>
											)}
										</div>
									</div>
								);
							})}

							{groupDelegations.length > 0 && (
								<div className="flex flex-col gap-2 pl-[46px]">
									{groupDelegations.map(delegation => {
										const pendingSubApproval =
											delegation.state === "running" || delegation.state === "waiting"
												? approvals.find(
														a => a.state === "pending" && !a.groupId && a.botId === delegation.toBotId,
													)
												: undefined;
										return (
											<DelegationCard
												key={delegation.id}
												delegation={delegation}
												fromBot={botById.get(delegation.fromBotId)}
												toBot={botById.get(delegation.toBotId)}
												mode={displayPrefs.delegationDisplay}
												pendingApproval={pendingSubApproval}
												onResolveApproval={(id, approved, choice) =>
													resolveApproval(id, approved, choice).catch(err =>
														setActionError(botErrorMessage(err)),
													)
												}
												onSelectBot={id => setActiveBotId(id)}
											/>
										);
									})}
								</div>
							)}

							{streamingEntries.map(([botId, text]) => {
								const senderBot = botById.get(botId);
								const activeRunId = activeRunByBotId.get(botId)?.id;
								const activeSteps = activeRunId ? (groupStepsByRun.get(activeRunId) ?? []) : [];
								return (
									<div key={`stream-${botId}`} className="flex items-start gap-3">
										<div className="mt-0.5 shrink-0">
											{senderBot ? (
												<BotAvatar
													botId={senderBot.id}
													color={senderBot.avatarColor}
													interactive={false}
													shape={senderBot.avatarShape}
													size={34}
													state="working"
												/>
											) : (
												<div className="size-[34px] rounded-full bg-(--omp-selected-bg)" />
											)}
										</div>
										<div className="flex min-w-0 flex-1 flex-col gap-1.5">
											<div className="flex items-center gap-2">
												<span className="text-omp-sm font-semibold text-(--omp-text)">
													{senderBot?.name ?? botId}
												</span>
												{activeRunId && (
													<button
														type="button"
														onClick={() =>
															void cancelRun(activeRunId).catch(err =>
																setActionError(botErrorMessage(err)),
															)
														}
														title={t("bots.stopRun")}
														className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-error)"
													>
														<Square size={9} className="fill-current" />
														<span>{t("bots.stopRun")}</span>
													</button>
												)}
											</div>
											{displayPrefs.showToolSteps && activeSteps.length > 0 && (
												<ToolRunGroup steps={activeSteps} />
											)}
											<div className="omp-streaming omp-bot-prose text-omp-md text-(--omp-text)">
												<StreamingMarkdown content={text} />
											</div>
										</div>
									</div>
								);
							})}
						</div>
					)}

					{failedGroupRuns.length > 0 && runningMemberBots.length === 0 && streamingEntries.length === 0 && (
						<div
							role="alert"
							className="mx-auto mt-4 flex w-full max-w-[760px] items-center gap-2.5 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3.5 py-2.5 text-omp-xs text-(--omp-text)"
						>
							<AlertTriangle size={14} className="shrink-0 text-(--omp-error)" />
							<div className="min-w-0 flex-1 space-y-1 break-words">
								{failedGroupRuns.map(run => {
									const failedBotName = botById.get(run.botId)?.name;
									const failedAt = run.endedAt ?? run.createdAt;
									return (
										<div key={run.id}>
											{failedBotName && <span className="mr-1.5 font-semibold">{failedBotName}:</span>}
											<span>{run.error}</span>
											<span
												title={formatBotExactDateTime(failedAt)}
												className="ml-2 text-omp-xxs tabular-nums text-(--omp-muted)"
											>
												{formatBotMessageTimestamp(failedAt, timeNow, timeLabels)}
											</span>
										</div>
									);
								})}
							</div>
							{retryableGroupUserMessage && (
								<Button
									size="sm"
									variant="secondary"
									disabled={sending}
									onClick={handleRetryFailedGroupRuns}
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
								onClick={() => {
									for (const run of failedGroupRuns) dismissFailedRun(run.id, targetKey);
								}}
								className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<X size={13} />
							</button>
						</div>
					)}
				</div>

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
						className={cx(
							"omp-bot-card omp-card-interactive inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-omp-xs font-medium shadow-(--omp-shadow-md) hover:border-(--omp-border)",
							unseenBelowCount > 0 ? "border-(--omp-accent)/50 text-(--omp-accent)" : "text-(--omp-text)",
							showJumpToLatest ? "pointer-events-auto" : "pointer-events-none",
						)}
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

			{/* Sticky group composer + @mention popover */}
			<div className="omp-bot-dock-pad relative pt-2 pb-5">
				<div className="relative mx-auto flex w-full max-w-[760px] flex-col gap-2">
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />
					{groupPendingApprovals.map(approval => {
						const requestingBot = botById.get(approval.botId);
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
												{requestingBot && (
													<span className="omp-bot-surface-subtle shrink-0 rounded-full px-2 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
														{requestingBot.name}
													</span>
												)}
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
					<div ref={mentionContainerRef} className="relative">
						{mentionCandidates.length > 0 && (
							<div
								role="listbox"
								aria-label={t("bots.mentionPopover")}
								data-bot-mention-popover=""
								className="omp-bot-card absolute bottom-full left-0 z-20 mb-2 flex max-h-56 w-64 max-w-full flex-col gap-0.5 overflow-y-auto p-1.5 shadow-(--omp-shadow-lg)"
							>
								{mentionCandidates.map((candidate, index) => {
									const active = index === mentionSelectedIdx;
									return (
										<button
											key={candidate.id}
											type="button"
											role="option"
											aria-selected={active}
											onMouseDown={event => {
												event.preventDefault();
												insertMention(candidate.name);
											}}
											onMouseEnter={() => setMentionSelectedIdx(index)}
											className={cx(
												"omp-bot-row flex items-center gap-2 px-2.5 py-1.5 text-left text-omp-xs text-(--omp-text)",
												active && "omp-bot-row-active",
											)}
										>
											{candidate.kind === "bot" ? (
												<BotAvatar
													botId={candidate.bot.id}
													color={candidate.bot.avatarColor}
													interactive={false}
													shape={candidate.bot.avatarShape}
													size={20}
													still
												/>
											) : (
												<span className="flex size-5 items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
													<Users size={11} />
												</span>
											)}
											<span className="truncate font-medium">@{candidate.name}</span>
											{candidate.role && (
												<span className="truncate text-omp-xxs text-(--omp-muted)">{candidate.role}</span>
											)}
										</button>
									);
								})}
							</div>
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
								<textarea
									ref={textareaRef}
									rows={1}
									value={draft}
									placeholder={t("bots.groupMessagePlaceholder", { name: group.name })}
									aria-label={t("bots.groupMessagePlaceholder", { name: group.name })}
									onPaste={handlePaste}
									onChange={event =>
										handleDraftChange(event.target.value, event.target.selectionStart ?? undefined)
									}
									onSelect={event =>
										updateMentionAtCaret(
											event.currentTarget.value,
											event.currentTarget.selectionStart ?? event.currentTarget.value.length,
										)
									}
									onKeyDown={event => {
										if (isImeKeyEvent(event.nativeEvent)) return;
										if (mentionCandidates.length > 0) {
											if (event.key === "ArrowDown") {
												event.preventDefault();
												setMentionSelectedIdx(prev => (prev + 1) % mentionCandidates.length);
												return;
											}
											if (event.key === "ArrowUp") {
												event.preventDefault();
												setMentionSelectedIdx(
													prev => (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
												);
												return;
											}
											if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
												event.preventDefault();
												const picked = mentionCandidates[mentionSelectedIdx] ?? mentionCandidates[0];
												if (picked) insertMention(picked.name);
												return;
											}
											if (event.key === "Escape") {
												event.preventDefault();
												event.stopPropagation();
												setMentionState(null);
												return;
											}
										}
										if (
											event.key === "ArrowUp" &&
											!event.shiftKey &&
											!event.metaKey &&
											!event.ctrlKey &&
											!event.altKey
										) {
											const el = event.currentTarget;
											if (!el.value.slice(0, el.selectionStart ?? 0).includes("\n")) {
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
											if (!el.value.slice(el.selectionEnd ?? el.value.length).includes("\n")) {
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
											void handleSend();
										}
									}}
									className={cx(
										"max-h-40 min-h-[36px] flex-1 resize-none bg-transparent py-[7px] pl-1 text-omp-md leading-[22px] text-(--omp-text) placeholder:text-(--omp-dim) [field-sizing:content] focus:outline-none",
									)}
								/>
								{activeGroupRuns.length > 0 && !hasDraftOrFiles ? (
									<button
										type="button"
										aria-label={t("bots.stopRun")}
										title={t("bots.stopRun")}
										onClick={() => void handleStopGroupRuns()}
										className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full bg-(--omp-btn-danger-bg) text-(--omp-btn-danger-text) shadow-(--omp-shadow-sm) transition-[filter,transform] duration-150 hover:brightness-110"
									>
										<Square size={12} className="fill-current" />
									</button>
								) : (
									<>
										{activeGroupRuns.length > 0 && (
											<button
												type="button"
												aria-label={t("bots.stopRun")}
												title={t("bots.stopRun")}
												onClick={() => void handleStopGroupRuns()}
												className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full border border-(--omp-error)/35 bg-(--omp-error-dim) text-(--omp-error) transition-[filter,transform] duration-150 hover:brightness-110"
											>
												<Square size={11} className="fill-current" />
											</button>
										)}
										<button
											type="button"
											aria-label={t("bots.send")}
											disabled={!hasDraftOrFiles || sending}
											onClick={() => void handleSend()}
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
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}
