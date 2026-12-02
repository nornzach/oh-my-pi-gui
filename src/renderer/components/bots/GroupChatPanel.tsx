import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Clock3, ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type { BotApproval, BotGroup, BotProfile, BotToolStep } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBotHostStore } from "../../stores/bot-host";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button } from "../common";
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export interface GroupChatPanelProps {
	group: BotGroup;
}

const SCROLL_BOTTOM_THRESHOLD = 80;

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
	const approvals = useBotHostStore(s => s.approvals);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const rawMessages = useBotHostStore(s => s.groupMessages[group.id]);
	const messages = rawMessages ?? [];
	const rawStreamingMap = useBotHostStore(s => s.groupStreaming[group.id]);
	const streamingMap = rawStreamingMap ?? {};
	const sendGroupMessage = useBotHostStore(s => s.sendGroupMessage);

	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [mentionFilter, setMentionFilter] = useState<string | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [approvalNow, setApprovalNow] = useState(() => Date.now());

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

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

	const handleSend = async () => {
		const trimmed = draft.trim();
		if (!trimmed || sending) return;
		setSending(true);
		setActionError(null);
		setDraft("");
		setMentionFilter(null);
		if (textareaRef.current) textareaRef.current.style.height = "auto";
		pinnedToBottomRef.current = true;
		try {
			await sendGroupMessage(group.id, trimmed);
			scrollToBottom();
		} catch (err) {
			setDraft(trimmed);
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

	return (
		<section className="relative flex h-full min-w-0 flex-1 flex-col">
			{/* Scrollable transcript */}
			<div
				ref={scrollContainerRef}
				onScroll={handleScroll}
				className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6"
			>
				{!hasTranscript ? (
					<div className="mx-auto my-auto flex max-w-md flex-col items-center text-center">
						<RoomAvatar members={memberBots} size={56} />
						<h3 className="mt-3 text-omp-xl font-semibold text-(--omp-text)">{group.name}</h3>
						<p className="mt-1.5 text-omp-sm leading-relaxed text-(--omp-muted)">
							{group.notice || t("bots.groupEmptyHint")}
						</p>
					</div>
				) : (
					<div className="mx-auto flex w-full max-w-[740px] flex-col gap-5">
						{messages.map(msg => {
							const isUser = msg.senderKind === "user";
							const isSystem = msg.senderKind === "system";
							const senderBot = msg.senderBotId ? botById.get(msg.senderBotId) : undefined;
							if (isSystem) {
								return (
									<div
										key={msg.id}
										className="omp-bot-surface-subtle px-3.5 py-2 text-omp-xs text-(--omp-muted)"
									>
										{msg.content}
									</div>
								);
							}
							if (isUser) {
								return (
									<div key={msg.id} className="flex justify-end">
										<div className="max-w-[80%] rounded-2xl border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
											<div className="whitespace-pre-wrap break-words">{msg.content}</div>
										</div>
									</div>
								);
							}
							const msgSteps = msg.runId ? (groupStepsByRun.get(msg.runId) ?? []) : [];
							const activeBotRunId = msg.senderBotId ? activeRunByBotId.get(msg.senderBotId) : undefined;
							const showMsgSteps = msgSteps.length > 0 && msg.runId !== activeBotRunId;
							return (
								<div key={msg.id} className="flex flex-col items-start gap-2">
									<div className="flex items-center gap-2">
										{senderBot && (
											<BotAvatar
												botId={senderBot.id}
												color={senderBot.avatarColor}
												interactive={false}
												shape={senderBot.avatarShape}
												size={22}
												still
											/>
										)}
										<span className="text-omp-xs font-semibold text-(--omp-text)">
											{senderBot?.name ?? msg.senderBotId ?? "Bot"}
										</span>
									</div>
									{showMsgSteps && (
										<div className="w-full pl-7">
											<ToolRunGroup steps={msgSteps} />
										</div>
									)}
									<div className="w-full pl-7">
										<div className="omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
											<MarkdownRenderer content={msg.content} />
										</div>
									</div>
								</div>
							);
						})}

						{unattachedGroupRuns.map(entry => {
							const senderBot = entry.botId ? botById.get(entry.botId) : undefined;
							return (
								<div key={`group-run-${entry.runId}`} className="flex flex-col items-start gap-1.5">
									{senderBot && (
										<div className="flex items-center gap-2">
											<BotAvatar
												botId={senderBot.id}
												color={senderBot.avatarColor}
												interactive={false}
												shape={senderBot.avatarShape}
												size={20}
												still
											/>
											<span className="text-omp-xs font-semibold text-(--omp-text-secondary)">
												{senderBot.name}
											</span>
										</div>
									)}
									<div className="w-full pl-7">
										<ToolRunGroup steps={entry.steps} />
									</div>
								</div>
							);
						})}

						{runningMemberBots.map(member => {
							const activeRunId = activeRunByBotId.get(member.id);
							const activeSteps = activeRunId ? (groupStepsByRun.get(activeRunId) ?? []) : [];
							return (
								<div key={`thinking-${member.id}`} className="flex flex-col items-start gap-2">
									<div className="flex items-center gap-2">
										<BotAvatar
											botId={member.id}
											color={member.avatarColor}
											interactive={false}
											shape={member.avatarShape}
											size={22}
											state="working"
										/>
										<span className="text-omp-xs font-semibold text-(--omp-accent)">{member.name}</span>
									</div>
									{activeSteps.length > 0 && (
										<div className="w-full pl-7">
											<ToolRunGroup steps={activeSteps} defaultExpanded />
										</div>
									)}
									<div className="w-full pl-7">
										<div
											data-bot-thinking=""
											className="omp-bot-surface-subtle inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-omp-xs text-(--omp-muted)"
										>
											<WorkingDots />
											<span>{t("bots.thinking")}</span>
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
								<div key={`stream-${botId}`} className="flex flex-col items-start gap-2">
									<div className="flex items-center gap-2">
										{senderBot && (
											<BotAvatar
												botId={senderBot.id}
												color={senderBot.avatarColor}
												interactive={false}
												shape={senderBot.avatarShape}
												size={22}
												state="working"
											/>
										)}
										<span className="text-omp-xs font-semibold text-(--omp-accent)">
											{senderBot?.name ?? botId}
										</span>
										<WorkingDots />
									</div>
									{activeSteps.length > 0 && (
										<div className="w-full pl-7">
											<ToolRunGroup steps={activeSteps} defaultExpanded />
										</div>
									)}
									<div className="w-full pl-7">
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

			{showJumpToLatest && (
				<div className="pointer-events-none absolute right-0 bottom-32 left-0 flex justify-center">
					<button
						type="button"
						onClick={scrollToBottom}
						className="omp-bot-card pointer-events-auto inline-flex items-center gap-1 px-3 py-1.5 text-omp-xs font-medium text-(--omp-text)"
					>
						<ArrowDown size={13} />
						{t("bots.jumpToLatest")}
					</button>
				</div>
			)}

			{/* Sticky group composer + @mention popover */}
			<div className="relative px-6 pt-2 pb-5">
				<div className="relative mx-auto flex w-full max-w-[740px] flex-col gap-2">
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />
					{groupPendingApprovals.map(approval => {
						const requestingBot = botById.get(approval.botId);
						const expanded = Boolean(expandedApprovals[approval.id]);
						const hasBody = Boolean(approval.body.trim());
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
								className="omp-bot-card flex flex-col gap-2 px-3.5 py-2.5 text-omp-xs"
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
								{hasBody && expanded && (
									<pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs text-(--omp-text-secondary)">
										{approval.body}
									</pre>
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

					<div className="omp-bot-composer flex items-end gap-2 px-3 py-2">
						<textarea
							ref={textareaRef}
							rows={1}
							value={draft}
							placeholder={t("bots.groupMessagePlaceholder", { name: group.name })}
							aria-label={t("bots.groupMessagePlaceholder", { name: group.name })}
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
								"max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-1.5 py-1.5 text-omp-md text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none",
							)}
						/>
						<Button
							type="button"
							size="sm"
							variant="primary"
							aria-label={t("bots.send")}
							disabled={!draft.trim() || sending}
							onClick={() => void handleSend()}
						>
							<ArrowUp size={14} />
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
