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
	Paperclip,
	Plug,
	ShieldAlert,
	Sparkles,
	Square,
	X,
} from "lucide-react";
import { type ClipboardEvent, type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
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
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBotHostStore } from "../../stores/bot-host";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button } from "../common";
import { Collapse } from "../common/Collapse";
import { Glide } from "../common/Glide";
import { BotAvatar, inferBotAvatarState } from "./avatar/BotAvatar";
import { BotAttachmentTray, BotMessageAttachments, readBotAttachmentsFromFiles } from "./BotAttachments";
import { BotConnectorPopover } from "./BotConnectorPopover";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import { DelegationCard } from "./DelegationCard";
import { formatRiskReasonLabel, friendlyToolProgressLabel } from "./delegation-format";
import { RoutineProposalCard } from "./RoutineProposalCard";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export type BotDrawerTab = "computer" | "routines" | "activity" | "settings";

export interface BotChatPanelProps {
	bot: BotProfile;
}

const SCROLL_BOTTOM_THRESHOLD = 80;
const AUTO_RECEIPT_WINDOW_MS = 90 * 1000;
const EMPTY_MESSAGES: BotMessage[] = [];
const PUNCTUATION_ONLY_RE = /^[\s.。,，:：;；\-–—•·…!?！？]+$/;

function formatMessageTime(ts: number): string {
	return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatApprovalCountdown(ms: number): string {
	const totalSec = Math.max(0, Math.ceil(ms / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
	return `${secs}s`;
}

export function BotChatPanel({ bot }: BotChatPanelProps) {
	const t = useT();
	const rawMessages = useBotHostStore(s => s.messages[bot.id]);
	const messages = rawMessages ?? EMPTY_MESSAGES;
	const streamingText = useBotHostStore(s => s.streaming[bot.id] ?? "");
	const runs = useBotHostStore(s => s.runs);
	const approvals = useBotHostStore(s => s.approvals);
	const routineProposals = useBotHostStore(s => s.routineProposals);
	const bots = useBotHostStore(s => s.bots);
	const delegations = useBotHostStore(s => s.delegations);
	const toolSteps = useBotHostStore(s => s.toolSteps);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const hostMode = useBotHostStore(s => s.hostMode);
	const workingPhrase = useBotHostStore(s => s.workingPhrases[bot.id]);
	const sendMessage = useBotHostStore(s => s.sendMessage);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const setActiveBotId = useBotHostStore(s => s.setActiveBotId);

	const [draft, setDraft] = useState("");
	const [pendingAttachments, setPendingAttachments] = useState<BotAttachment[]>([]);
	const [dragActive, setDragActive] = useState(false);
	const [sending, setSending] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);
	const [actionError, setActionError] = useState<string | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [transcriptFilter, setTranscriptFilter] = useState<"all" | "chat" | "routines">("all");
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [dismissedReceipts, setDismissedReceipts] = useState<Record<string, boolean>>({});
	const [approvalNow, setApprovalNow] = useState(() => Date.now());
	const [connectorsOpen, setConnectorsOpen] = useState(false);
	const [activeConnectorCount, setActiveConnectorCount] = useState<number | null>(null);

	const cleanedMessages = useMemo(
		() =>
			messages.filter(m => !(m.role === "assistant" && !m.viewCard && PUNCTUATION_ONLY_RE.test(m.content.trim()))),
		[messages],
	);
	const hasRoutineMessages = useMemo(() => cleanedMessages.some(m => m.source === "routine"), [cleanedMessages]);
	const visibleMessages = useMemo(() => {
		if (!hasRoutineMessages || transcriptFilter === "all") return cleanedMessages;
		if (transcriptFilter === "routines") return cleanedMessages.filter(m => m.source === "routine");
		return cleanedMessages.filter(m => m.source !== "routine");
	}, [cleanedMessages, hasRoutineMessages, transcriptFilter]);

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const transcriptContentRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const seenTimelineIdsRef = useRef<Set<string>>(new Set());
	const hydratedRef = useRef(messages.length > 0);
	const recentLiveRunIdsRef = useRef<Set<string>>(new Set());

	const botRuns = useMemo(() => runs.filter((run: BotRun) => run.botId === bot.id && !run.groupId), [runs, bot.id]);
	const activeRun = useMemo(() => botRuns.find(run => run.state === "running") ?? null, [botRuns]);
	const latestFailedRun = useMemo(() => {
		const latest = botRuns[0];
		if (latest?.state !== "failed" || !latest.error) return null;
		const lastAssistant = [...messages].reverse().find(m => m.role === "assistant");
		if (lastAssistant && lastAssistant.createdAt >= (latest.endedAt ?? latest.createdAt)) return null;
		return latest;
	}, [botRuns, messages]);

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
				.filter(d => d.fromBotId === bot.id)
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
				for (let i = 0; i < items.length; i += 1) {
					const existing = items[i];
					if (existing.kind !== "message") continue;
					if (existing.message.id.startsWith("optimistic:")) continue;
					if (existing.message.createdAt > delegation.createdAt) {
						insertAt = i;
						break;
					}
				}
				if (insertAt === -1) {
					const firstTrailingOptimistic = items.findIndex(
						existing => existing.kind === "message" && existing.message.id.startsWith("optimistic:"),
					);
					insertAt = firstTrailingOptimistic === -1 ? items.length : firstTrailingOptimistic;
				}
				items.splice(insertAt, 0, entry);
			}
		}
		return items;
	}, [visibleMessages, botDelegations, displayPrefs.delegationDisplay, transcriptFilter]);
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
		if (!hydratedRef.current && (messages.length > 0 || botDelegations.length > 0)) {
			hydratedRef.current = true;
		}
	}, [timelineItems, messages.length, botDelegations.length]);
	const runningStep = useMemo(
		() => activeRunSteps.find(step => step.state === "running") ?? activeRunSteps[activeRunSteps.length - 1],
		[activeRunSteps],
	);
	const runningToolName = runningStep?.state === "running" ? runningStep.toolName : null;
	const liveProgressText = useMemo(() => {
		if (displayPrefs.showToolSteps) {
			return workingPhrase || t("bots.thinking");
		}
		return friendlyToolProgressLabel(runningStep, botsById, t) || t("bots.thinking");
	}, [displayPrefs.showToolSteps, workingPhrase, runningStep, botsById, t]);
	const [justFinished, setJustFinished] = useState(false);
	const prevWorkingRef = useRef(isWorking);
	useEffect(() => {
		const wasWorking = prevWorkingRef.current;
		prevWorkingRef.current = isWorking;
		if (wasWorking && !isWorking && !latestFailedRun) {
			setJustFinished(true);
			const timer = setTimeout(() => setJustFinished(false), 650);
			return () => clearTimeout(timer);
		}
	}, [isWorking, latestFailedRun]);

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

	const scrollToBottom = useCallback(() => {
		const el = scrollContainerRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
		pinnedToBottomRef.current = true;
		setShowJumpToLatest(false);
	}, []);

	const handleScroll = () => {
		const el = scrollContainerRef.current;
		if (!el) return;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		const nearBottom = distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD;
		pinnedToBottomRef.current = nearBottom;
		if (nearBottom) setShowJumpToLatest(false);
	};

	useEffect(() => {
		const contentChanged =
			messages.length > 0 || showLiveTurn || streamingText.length > 0 || activeRunSteps.length > 0;
		if (!contentChanged) return;
		if (pinnedToBottomRef.current) {
			scrollToBottom();
		} else {
			setShowJumpToLatest(true);
		}
	}, [messages.length, showLiveTurn, streamingText.length, activeRunSteps.length, scrollToBottom]);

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
		[hostMode],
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

	const handleSendText = async (text: string, attachmentsToSend?: BotAttachment[]) => {
		const trimmed = text.trim();
		const list = attachmentsToSend ?? pendingAttachments;
		if ((!trimmed && list.length === 0) || sending) return;
		setSending(true);
		setActionError(null);
		setDraft("");
		if (!attachmentsToSend) setPendingAttachments([]);
		if (transcriptFilter === "routines") setTranscriptFilter("all");
		if (textareaRef.current) textareaRef.current.style.height = "auto";
		pinnedToBottomRef.current = true;
		try {
			if (list.length > 0) await sendMessage(bot.id, trimmed, list);
			else await sendMessage(bot.id, trimmed);
			scrollToBottom();
		} catch (err) {
			setDraft(trimmed);
			if (!attachmentsToSend && list.length > 0) setPendingAttachments(list);
			setActionError(botErrorMessage(err));
			throw err;
		} finally {
			setSending(false);
		}
	};

	const starters = [
		{ label: t("bots.suggestion.plan"), prompt: t("bots.suggestion.planPrompt") },
		{ label: t("bots.suggestion.computer"), prompt: t("bots.suggestion.computerPrompt") },
		{ label: t("bots.suggestion.routine"), prompt: t("bots.suggestion.routinePrompt") },
		{ label: t("bots.suggestion.files"), prompt: t("bots.suggestion.filesPrompt") },
	];

	return (
		<section
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			className="omp-surface-enter relative flex h-full min-w-0 flex-1 flex-col"
		>
			{dragActive && (
				<div className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-(--omp-accent) bg-(--omp-accent-dim) backdrop-blur-xs">
					<div className="flex items-center gap-2 rounded-full bg-(--omp-accent-dim) px-4 py-2 text-omp-sm font-medium text-(--omp-accent)">
						<Paperclip size={15} />
						<span>{t("bots.dropFilesHint")}</span>
					</div>
				</div>
			)}
			{/* Scrollable editorial transcript */}
			<div
				ref={scrollContainerRef}
				onScroll={handleScroll}
				className="omp-bot-transcript-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6"
			>
				{cleanedMessages.length === 0 && !showLiveTurn && botDelegations.length === 0 ? (
					<div className="omp-msg-enter mx-auto my-auto flex max-w-lg flex-col items-center text-center">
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
						<div className="mt-6 grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2">
							{starters.map((item, idx) => (
								<button
									key={item.label}
									type="button"
									onClick={() => void handleSendText(item.prompt)}
									className={`omp-bot-card omp-card-interactive omp-msg-enter omp-stagger-${Math.min(idx + 1, 4)} flex items-start gap-2.5 p-3.5 text-left text-omp-xs text-(--omp-text) hover:border-(--omp-border)`}
								>
									<Sparkles size={14} className="mt-0.5 shrink-0 text-(--omp-accent)" />
									<span className="font-medium leading-snug">{item.label}</span>
								</button>
							))}
						</div>
					</div>
				) : (
					<div ref={transcriptContentRef} className="mx-auto flex w-full max-w-[760px] flex-col gap-5">
						{hasRoutineMessages && (
							<div className="flex justify-center">
								<div
									role="tablist"
									aria-label={t("bots.filterAll")}
									className="omp-segmented omp-bot-surface-subtle relative inline-flex items-center gap-0.5 p-0.5 text-omp-xxs"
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
						{timelineItems.map((item, index) => {
							const isFresh = shouldAnimateNew && !seenTimelineIdsRef.current.has(item.id);
							if (item.kind === "delegation") {
								const delegation = item.delegation;
								return (
									<div key={item.id} className={isFresh ? "omp-msg-enter pl-[46px]" : "pl-[46px]"}>
										<DelegationCard
											delegation={delegation}
											fromBot={botsById.get(delegation.fromBotId)}
											toBot={botsById.get(delegation.toBotId)}
											mode={displayPrefs.delegationDisplay}
											onSelectBot={id => setActiveBotId(id)}
										/>
									</div>
								);
							}
							const msg = item.message;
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
									<div
										key={item.id}
										data-bot-message-role="user"
										className={animateItem ? "omp-msg-enter flex justify-end" : "flex justify-end"}
									>
										<div className="flex max-w-[78%] flex-col gap-2 rounded-2xl rounded-br-md border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
											<BotMessageAttachments attachments={msg.attachments} />
											{msg.content && <div className="whitespace-pre-wrap break-words">{msg.content}</div>}
										</div>
									</div>
								);
							}
							if (msg.role === "system" && msg.source === "handoff") {
								const fromBot = msg.senderBotId ? botsById.get(msg.senderBotId) : undefined;
								const fromName = fromBot?.name ?? "Chief";
								const firstLine = msg.content.split(/\r?\n/)[0]?.trim() || msg.content;
								return (
									<div
										key={item.id}
										data-bot-message-role="system"
										className={animateItem ? "omp-msg-enter pl-[46px]" : "pl-[46px]"}
									>
										<div className="omp-bot-surface-subtle flex flex-col gap-1.5 rounded-xl px-3.5 py-2.5 text-omp-xs">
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
											</div>
											<div className="line-clamp-3 whitespace-pre-wrap break-words text-(--omp-text-secondary)">
												{firstLine}
											</div>
										</div>
									</div>
								);
							}
							const prevItem = index > 0 ? timelineItems[index - 1] : null;
							const isGroupedContinuation =
								prevItem?.kind === "message" &&
								prevItem.message.role === msg.role &&
								prevItem.message.source === msg.source &&
								!msg.workRef;
							if (isGroupedContinuation) {
								return (
									<div
										key={item.id}
										data-bot-message-role={msg.role}
										className={
											animateItem
												? "omp-msg-enter -mt-2 flex flex-col gap-2 pl-[46px]"
												: "-mt-2 flex flex-col gap-2 pl-[46px]"
										}
									>
										{showStepsAbove && <ToolRunGroup steps={runSteps} />}
										{msg.content && (
											<div className="omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
												<MarkdownRenderer content={msg.content} />
											</div>
										)}
										{msg.viewCard && (
											<BotViewCardRenderer
												key={msg.viewCard.id}
												card={msg.viewCard}
												onAction={value => handleSendText(value)}
											/>
										)}
									</div>
								);
							}
							return (
								<div
									key={item.id}
									data-bot-message-role={msg.role}
									className={
										animateItem
											? "group omp-msg-enter flex items-start gap-3"
											: "group flex items-start gap-3"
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
												<span className="omp-bot-surface-subtle inline-flex items-center gap-1 px-2 py-0.5 text-omp-xxs text-(--omp-muted)">
													<CalendarClock size={11} className="text-(--omp-accent)" />
													{msg.routineName || t("bots.routines")}
												</span>
											)}
											{msg.workRef && (
												<span className="omp-bot-surface-subtle inline-flex items-center gap-1 px-2 py-0.5 font-mono text-omp-xxs text-(--omp-muted)">
													<GitBranch size={11} className="text-(--omp-accent)" />
													{msg.workRef}
												</span>
											)}
											<span className="text-omp-xxs tabular-nums text-(--omp-dim) opacity-0 transition-opacity group-hover:opacity-100">
												{formatMessageTime(msg.createdAt)}
											</span>
										</div>

										{showStepsAbove && <ToolRunGroup steps={runSteps} />}

										{msg.content && (
											<div className="omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
												<MarkdownRenderer content={msg.content} />
											</div>
										)}
										{msg.viewCard && (
											<BotViewCardRenderer
												key={msg.viewCard.id}
												card={msg.viewCard}
												onAction={value => handleSendText(value)}
											/>
										)}
									</div>
								</div>
							);
						})}

						{/* Live thinking / tool calls / streaming assistant turn */}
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
								<div className="flex min-w-0 flex-1 flex-col gap-2">
									<div className="flex items-center gap-2">
										<span className="text-omp-sm font-semibold text-(--omp-text)">{bot.name}</span>
									</div>
									{displayPrefs.showToolSteps && activeRunSteps.length > 0 && (
										<ToolRunGroup steps={activeRunSteps} defaultExpanded />
									)}
									{streamingText ? (
										<div className="omp-streaming omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
											<StreamingMarkdown content={streamingText} />
										</div>
									) : (
										<div>
											<div
												data-bot-thinking=""
												className="omp-bot-surface-subtle inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-omp-xs text-(--omp-muted)"
											>
												<WorkingDots />
												<span>{liveProgressText}</span>
											</div>
										</div>
									)}
								</div>
							</div>
						)}
					</div>
				)}

				{/* Surface recent failed run error in transcript even if messages list is empty */}
				{latestFailedRun && !showLiveTurn && (
					<div
						role="alert"
						className="mx-auto mt-4 flex w-full max-w-[760px] items-start gap-2.5 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3.5 py-2.5 text-omp-xs text-(--omp-error)"
					>
						<AlertTriangle size={14} className="mt-0.5 shrink-0" />
						<div className="min-w-0 flex-1 break-words">{latestFailedRun.error}</div>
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

			{/* Jump to latest button */}
			<div
				data-visible={showJumpToLatest ? "true" : "false"}
				aria-hidden={!showJumpToLatest}
				inert={!showJumpToLatest || undefined}
				className="omp-pill-float pointer-events-none absolute right-0 bottom-32 left-0 flex justify-center"
			>
				<button
					type="button"
					tabIndex={showJumpToLatest ? 0 : -1}
					onClick={scrollToBottom}
					className={`omp-bot-card omp-card-interactive inline-flex items-center gap-1 px-3 py-1.5 text-omp-xs font-medium text-(--omp-text) hover:border-(--omp-border) ${
						showJumpToLatest ? "pointer-events-auto" : "pointer-events-none"
					}`}
				>
					<ArrowDown size={13} />
					{t("bots.jumpToLatest")}
				</button>
			</div>

			{/* Soft floating bottom composer dock */}
			<div className="px-6 pt-2 pb-5">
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
								className="omp-bot-card omp-msg-enter flex flex-col px-3.5 py-2.5 text-omp-xs"
							>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex min-w-0 flex-1 items-center gap-2">
										<ShieldAlert size={15} className="shrink-0 text-(--omp-warning)" />
										<div className="min-w-0 flex-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span className="truncate font-semibold text-(--omp-text)">{approval.title}</span>
												{riskLabel && (
													<span className="inline-flex shrink-0 items-center rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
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
						<div className="omp-bot-composer flex flex-col overflow-hidden">
							<BotAttachmentTray
								attachments={pendingAttachments}
								onRemove={id => setPendingAttachments(prev => prev.filter(item => item.id !== id))}
							/>
							<div className="flex items-end gap-1 py-2 pr-2 pl-2">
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
										setDraft(event.target.value);
										const el = event.currentTarget;
										el.style.height = "auto";
										el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
									}}
									onKeyDown={event => {
										if (isImeKeyEvent(event.nativeEvent)) return;
										if (event.key === "Enter" && !event.shiftKey) {
											event.preventDefault();
											void handleSendText(draft);
										}
									}}
									className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent py-[7px] pl-1 text-omp-md leading-[22px] text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
								/>
								{activeRun && (
									<button
										type="button"
										aria-label={t("bots.stopRun")}
										onClick={() =>
											void cancelRun(activeRun.id).catch(err => setActionError(botErrorMessage(err)))
										}
										className="omp-pressable inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-(--omp-btn-danger-bg) px-3 text-omp-xs font-medium text-(--omp-btn-danger-text) transition-[filter,transform] duration-150 hover:brightness-110"
									>
										<Square size={11} className="fill-current" />
										<span>{t("bots.stopRun")}</span>
									</button>
								)}
								<button
									type="button"
									aria-label={t("bots.send")}
									disabled={(!draft.trim() && pendingAttachments.length === 0) || sending}
									onClick={() => void handleSendText(draft)}
									className={`omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full transition-[background-color,color,filter,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent) ${
										(draft.trim() || pendingAttachments.length > 0) && !sending
											? "bg-(--omp-accent) text-(--omp-bg-primary) shadow-(--omp-shadow-sm) hover:brightness-110"
											: "cursor-not-allowed bg-(--omp-selected-bg) text-(--omp-dim)"
									}`}
								>
									<ArrowUp size={16} strokeWidth={2.25} />
								</button>
							</div>
						</div>
					</div>
				</div>
			</div>
		</section>
	);
}
