import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Clock3, Paperclip, ShieldAlert, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type { BotApproval, BotAttachment, BotGroup, BotProfile, BotToolStep } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBotHostStore } from "../../stores/bot-host";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button } from "../common";
import { Collapse } from "../common/Collapse";
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";
import { BotAttachmentTray, BotMessageAttachments, readBotAttachmentsFromFiles } from "./BotAttachments";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatRiskReasonLabel, friendlyToolProgressLabel } from "./delegation-format";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export interface GroupChatPanelProps {
	group: BotGroup;
}

const SCROLL_BOTTOM_THRESHOLD = 80;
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

export function GroupChatPanel({ group }: GroupChatPanelProps) {
	const t = useT();
	const bots = useBotHostStore(s => s.bots);
	const runs = useBotHostStore(s => s.runs);
	const toolSteps = useBotHostStore(s => s.toolSteps);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const approvals = useBotHostStore(s => s.approvals);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const rawMessages = useBotHostStore(s => s.groupMessages[group.id]);
	const messages = rawMessages ?? [];
	const rawStreamingMap = useBotHostStore(s => s.groupStreaming[group.id]);
	const streamingMap = rawStreamingMap ?? {};
	const hostMode = useBotHostStore(s => s.hostMode);
	const sendGroupMessage = useBotHostStore(s => s.sendGroupMessage);

	const [draft, setDraft] = useState("");
	const [pendingAttachments, setPendingAttachments] = useState<BotAttachment[]>([]);
	const [dragActive, setDragActive] = useState(false);
	const [sending, setSending] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);
	const [actionError, setActionError] = useState<string | null>(null);
	const [mentionFilter, setMentionFilter] = useState<string | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [approvalNow, setApprovalNow] = useState(() => Date.now());

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const transcriptContentRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const seenMessageIdsRef = useRef<Set<string>>(new Set());
	const hydratedRef = useRef(messages.length > 0);
	const recentLiveRunIdsRef = useRef<Set<string>>(new Set());

	const memberBots = useMemo(() => bots.filter(b => group.memberIds.includes(b.id)), [bots, group.memberIds]);
	const botById = useMemo(() => {
		const map = new Map<string, BotProfile>();
		for (const bot of bots) map.set(bot.id, bot);
		return map;
	}, [bots]);

	const mentionCandidates = useMemo(() => {
		if (mentionFilter === null) return [];
		const needle = mentionFilter.toLowerCase();
		return memberBots.filter(b => b.name.toLowerCase().includes(needle));
	}, [memberBots, mentionFilter]);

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
		const map = new Map<string, string>();
		for (const run of runs) {
			if (
				run.state === "running" &&
				run.groupId === group.id &&
				group.memberIds.includes(run.botId) &&
				!map.has(run.botId)
			) {
				map.set(run.botId, run.id);
			}
		}
		return map;
	}, [runs, group.id, group.memberIds]);

	const unattachedGroupRuns = useMemo(() => {
		const attachedRunIds = new Set<string>();
		for (const msg of messages) {
			if (msg.runId) attachedRunIds.add(msg.runId);
		}
		for (const runId of activeRunByBotId.values()) {
			attachedRunIds.add(runId);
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

	const groupPendingApprovals = useMemo(
		() => approvals.filter((item: BotApproval) => item.state === "pending" && item.groupId === group.id),
		[approvals, group.id],
	);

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
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_BOTTOM_THRESHOLD;
		pinnedToBottomRef.current = nearBottom;
		if (nearBottom) setShowJumpToLatest(false);
	};

	useEffect(() => {
		if (
			messages.length === 0 &&
			streamingChars === 0 &&
			runningMemberBots.length === 0 &&
			groupStepsByRun.size === 0
		) {
			return;
		}
		if (pinnedToBottomRef.current) {
			scrollToBottom();
		} else {
			setShowJumpToLatest(true);
		}
	}, [messages.length, streamingChars, runningMemberBots.length, groupStepsByRun.size, scrollToBottom]);

	const handleDraftChange = (value: string) => {
		setDraft(value);
		const match = value.match(/(?:^|\s)@([^\s@]*)$/);
		setMentionFilter(match ? match[1] : null);
	};

	const insertMention = (botName: string) => {
		const next = draft.replace(/@([^\s@]*)$/, `@${botName} `);
		setDraft(next);
		setMentionFilter(null);
		textareaRef.current?.focus();
	};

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

	const handleSend = async () => {
		const trimmed = draft.trim();
		const list = pendingAttachments;
		if ((!trimmed && list.length === 0) || sending) return;
		setSending(true);
		setActionError(null);
		setDraft("");
		setPendingAttachments([]);
		setMentionFilter(null);
		if (textareaRef.current) textareaRef.current.style.height = "auto";
		pinnedToBottomRef.current = true;
		try {
			if (list.length > 0) await sendGroupMessage(group.id, trimmed, list);
			else await sendGroupMessage(group.id, trimmed);
			scrollToBottom();
		} catch (err) {
			setDraft(trimmed);
			if (list.length > 0) setPendingAttachments(list);
			setActionError(botErrorMessage(err));
		} finally {
			setSending(false);
		}
	};

	const hasTranscript =
		messages.length > 0 ||
		streamingEntries.length > 0 ||
		runningMemberBots.length > 0 ||
		unattachedGroupRuns.length > 0;

	for (const runId of activeRunByBotId.values()) {
		recentLiveRunIdsRef.current.add(runId);
	}
	const shouldAnimateNew = hydratedRef.current;
	useEffect(() => {
		for (const msg of messages) {
			seenMessageIdsRef.current.add(msg.id);
		}
		if (!hydratedRef.current && messages.length > 0) {
			hydratedRef.current = true;
		}
	}, [messages]);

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
			{/* Scrollable transcript */}
			<div
				ref={scrollContainerRef}
				onScroll={handleScroll}
				className="omp-bot-transcript-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6"
			>
				{!hasTranscript ? (
					<div className="mx-auto my-auto flex max-w-md flex-col items-center text-center">
						<RoomAvatar members={memberBots} size={64} />
						<h3 className="mt-3 text-omp-xl font-semibold text-(--omp-text)">{group.name}</h3>
						<p className="mt-1.5 text-omp-sm leading-relaxed text-(--omp-muted)">
							{group.notice || t("bots.groupEmptyHint")}
						</p>
					</div>
				) : (
					<div ref={transcriptContentRef} className="mx-auto flex w-full max-w-[760px] flex-col gap-5">
						{messages
							.filter(msg => !(msg.senderKind === "bot" && PUNCTUATION_ONLY_RE.test(msg.content.trim())))
							.map((msg, index, visibleGroupMsgs) => {
								const isUser = msg.senderKind === "user";
								const isSystem = msg.senderKind === "system";
								const senderBot = msg.senderBotId ? botById.get(msg.senderBotId) : undefined;
								const isFresh = shouldAnimateNew && !seenMessageIdsRef.current.has(msg.id);
								const settledFromLive =
									msg.senderKind === "bot" && Boolean(msg.runId && recentLiveRunIdsRef.current.has(msg.runId));
								const animateItem = isFresh && !settledFromLive;
								if (isSystem) {
									return (
										<div
											key={msg.id}
											className={cx(
												"omp-bot-surface-subtle px-3.5 py-2 text-omp-xs text-(--omp-muted)",
												animateItem && "omp-msg-enter",
											)}
										>
											{msg.content}
										</div>
									);
								}
								if (isUser) {
									return (
										<div
											key={msg.id}
											className={animateItem ? "omp-msg-enter flex justify-end" : "flex justify-end"}
										>
											<div className="flex max-w-[78%] flex-col gap-2 rounded-2xl rounded-br-md border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
												<BotMessageAttachments attachments={msg.attachments} />
												{msg.content && (
													<div className="whitespace-pre-wrap break-words">{msg.content}</div>
												)}
											</div>
										</div>
									);
								}
								const msgSteps = msg.runId ? (groupStepsByRun.get(msg.runId) ?? []) : [];
								const activeBotRunId = msg.senderBotId ? activeRunByBotId.get(msg.senderBotId) : undefined;
								const isPrimaryForRun = !msg.runId || firstBotMsgIdByRun.get(msg.runId) === msg.id;
								const showMsgSteps =
									displayPrefs.showToolSteps &&
									isPrimaryForRun &&
									msgSteps.length > 0 &&
									msg.runId !== activeBotRunId;
								const prevMsg = index > 0 ? visibleGroupMsgs[index - 1] : null;
								const isGroupedContinuation =
									prevMsg?.senderKind === "bot" && prevMsg.senderBotId === msg.senderBotId;
								if (isGroupedContinuation) {
									return (
										<div
											key={msg.id}
											className={
												animateItem
													? "omp-msg-enter -mt-2 flex flex-col gap-2 pl-[46px]"
													: "-mt-2 flex flex-col gap-2 pl-[46px]"
											}
										>
											{showMsgSteps && <ToolRunGroup steps={msgSteps} />}
											<div className="omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
												<MarkdownRenderer content={msg.content} />
											</div>
										</div>
									);
								}
								return (
									<div
										key={msg.id}
										className={
											animateItem
												? "group omp-msg-enter flex items-start gap-3"
												: "group flex items-start gap-3"
										}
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
												<span className="text-omp-xxs tabular-nums text-(--omp-dim) opacity-0 transition-opacity group-hover:opacity-100">
													{formatMessageTime(msg.createdAt)}
												</span>
											</div>
											{showMsgSteps && <ToolRunGroup steps={msgSteps} />}
											<div className="omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
												<MarkdownRenderer content={msg.content} />
											</div>
										</div>
									</div>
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
											{senderBot && (
												<span className="text-omp-sm font-semibold text-(--omp-text-secondary)">
													{senderBot.name}
												</span>
											)}
											<ToolRunGroup steps={entry.steps} />
										</div>
									</div>
								);
							})}

						{runningMemberBots.map(member => {
							const activeRunId = activeRunByBotId.get(member.id);
							const activeSteps = activeRunId ? (groupStepsByRun.get(activeRunId) ?? []) : [];
							const runningStep =
								activeSteps.find(step => step.state === "running") ?? activeSteps[activeSteps.length - 1];
							const progressLabel = displayPrefs.showToolSteps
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
									<div className="flex min-w-0 flex-1 flex-col gap-2">
										<span className="text-omp-sm font-semibold text-(--omp-accent)">{member.name}</span>
										{displayPrefs.showToolSteps && activeSteps.length > 0 && (
											<ToolRunGroup steps={activeSteps} defaultExpanded />
										)}
										<div>
											<div
												data-bot-thinking=""
												className="omp-bot-surface-subtle inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-omp-xs text-(--omp-muted)"
											>
												<WorkingDots />
												<span>{progressLabel}</span>
											</div>
										</div>
									</div>
								</div>
							);
						})}

						{streamingEntries.map(([botId, text]) => {
							const senderBot = botById.get(botId);
							const activeRunId = activeRunByBotId.get(botId);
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
									<div className="flex min-w-0 flex-1 flex-col gap-2">
										<div className="flex items-center gap-2">
											<span className="text-omp-sm font-semibold text-(--omp-accent)">
												{senderBot?.name ?? botId}
											</span>
											<WorkingDots />
										</div>
										{displayPrefs.showToolSteps && activeSteps.length > 0 && (
											<ToolRunGroup steps={activeSteps} defaultExpanded />
										)}
										<div className="omp-streaming omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
											<StreamingMarkdown content={text} />
										</div>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>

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
					className={cx(
						"omp-bot-card omp-card-interactive inline-flex items-center gap-1 px-3 py-1.5 text-omp-xs font-medium text-(--omp-text)",
						showJumpToLatest ? "pointer-events-auto" : "pointer-events-none",
					)}
				>
					<ArrowDown size={13} />
					{t("bots.jumpToLatest")}
				</button>
			</div>

			{/* Sticky group composer + @mention popover */}
			<div className="relative px-6 pt-2 pb-5">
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
								className="omp-bot-card omp-msg-enter flex flex-col px-3.5 py-2.5 text-omp-xs"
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
					{mentionCandidates.length > 0 && (
						<div className="omp-bot-card absolute bottom-full left-0 z-20 mb-2 flex w-64 flex-col gap-1 p-1.5 shadow-(--omp-shadow-lg)">
							{mentionCandidates.map(candidate => (
								<button
									key={candidate.id}
									type="button"
									onClick={() => insertMention(candidate.name)}
									className="omp-bot-row flex items-center gap-2 px-2.5 py-1.5 text-left text-omp-xs text-(--omp-text)"
								>
									<BotAvatar
										botId={candidate.id}
										color={candidate.avatarColor}
										interactive={false}
										shape={candidate.avatarShape}
										size={20}
										still
									/>
									<span className="truncate font-medium">{candidate.name}</span>
									{candidate.role && (
										<span className="truncate text-omp-xxs text-(--omp-muted)">{candidate.role}</span>
									)}
								</button>
							))}
						</div>
					)}

					<div className="omp-bot-composer flex flex-col overflow-hidden">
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
								onChange={event => {
									handleDraftChange(event.target.value);
									const el = event.currentTarget;
									el.style.height = "auto";
									el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
								}}
								onKeyDown={event => {
									if (isImeKeyEvent(event.nativeEvent)) return;
									if (event.key === "Enter" && !event.shiftKey) {
										event.preventDefault();
										void handleSend();
									}
								}}
								className={cx(
									"max-h-40 min-h-[36px] flex-1 resize-none bg-transparent py-[7px] pl-1 text-omp-md leading-[22px] text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none",
								)}
							/>
							<button
								type="button"
								aria-label={t("bots.send")}
								disabled={(!draft.trim() && pendingAttachments.length === 0) || sending}
								onClick={() => void handleSend()}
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
		</section>
	);
}
