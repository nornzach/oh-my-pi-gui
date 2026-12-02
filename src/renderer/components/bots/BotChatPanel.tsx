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
	ShieldAlert,
	Sparkles,
	Square,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type {
	BotApproval,
	BotMessage,
	BotProfile,
	BotRoutineProposal,
	BotRun,
	BotToolStep,
} from "../../../shared/bot-protocol";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBotHostStore } from "../../stores/bot-host";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button } from "../common";
import { BotAvatar, inferBotAvatarState } from "./avatar/BotAvatar";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import { DelegationCard } from "./DelegationCard";
import { RoutineProposalCard } from "./RoutineProposalCard";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export type BotDrawerTab = "computer" | "routines" | "activity" | "settings";

export interface BotChatPanelProps {
	bot: BotProfile;
}

const SCROLL_BOTTOM_THRESHOLD = 80;
const EMPTY_MESSAGES: BotMessage[] = [];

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
	const workingPhrase = useBotHostStore(s => s.workingPhrases[bot.id]);
	const sendMessage = useBotHostStore(s => s.sendMessage);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const setActiveBotId = useBotHostStore(s => s.setActiveBotId);

	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [transcriptFilter, setTranscriptFilter] = useState<"all" | "chat" | "routines">("all");
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [approvalNow, setApprovalNow] = useState(() => Date.now());

	const hasRoutineMessages = useMemo(() => messages.some(m => m.source === "routine"), [messages]);
	const visibleMessages = useMemo(() => {
		if (!hasRoutineMessages || transcriptFilter === "all") return messages;
		if (transcriptFilter === "routines") return messages.filter(m => m.source === "routine");
		return messages.filter(m => m.source !== "routine");
	}, [messages, hasRoutineMessages, transcriptFilter]);

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const botRuns = useMemo(() => runs.filter((run: BotRun) => run.botId === bot.id && !run.groupId), [runs, bot.id]);
	const activeRun = useMemo(() => botRuns.find(run => run.state === "running") ?? null, [botRuns]);
	const queuedRuns = useMemo(
		() => botRuns.filter(run => run.state === "queued").sort((a, b) => a.createdAt - b.createdAt),
		[botRuns],
	);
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
	const botProposals = useMemo(
		() => routineProposals.filter((p: BotRoutineProposal) => p.botId === bot.id && p.state === "pending"),
		[routineProposals, bot.id],
	);

	const activeRunSteps: BotToolStep[] = useMemo(
		() => (activeRun ? (toolSteps[activeRun.id] ?? []) : []),
		[activeRun, toolSteps],
	);
	const botDelegations = useMemo(
		() =>
			delegations
				.filter(d => d.fromBotId === bot.id)
				.slice(0, 6)
				.reverse(),
		[delegations, bot.id],
	);
	const botsById = useMemo(() => new Map(bots.map(item => [item.id, item])), [bots]);

	const isWorking = Boolean(activeRun) || bot.status === "provisioning";
	const showLiveTurn = isWorking || Boolean(streamingText) || activeRunSteps.length > 0;
	const runningToolName = useMemo(
		() => activeRunSteps.find(step => step.state === "running")?.toolName ?? null,
		[activeRunSteps],
	);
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

	const handleSendText = async (text: string) => {
		const trimmed = text.trim();
		if (!trimmed || sending) return;
		setSending(true);
		setActionError(null);
		setDraft("");
		if (transcriptFilter === "routines") setTranscriptFilter("all");
		if (textareaRef.current) textareaRef.current.style.height = "auto";
		pinnedToBottomRef.current = true;
		try {
			await sendMessage(bot.id, trimmed);
			scrollToBottom();
		} catch (err) {
			setDraft(trimmed);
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
		<section className="relative flex h-full min-w-0 flex-1 flex-col">
			{/* Scrollable editorial transcript */}
			<div
				ref={scrollContainerRef}
				onScroll={handleScroll}
				className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6"
			>
				{messages.length === 0 && !showLiveTurn && botDelegations.length === 0 ? (
					<div className="mx-auto my-auto flex max-w-lg flex-col items-center text-center">
						<BotAvatar
							botId={bot.id}
							color={bot.avatarColor}
							interactive
							shape={bot.avatarShape}
							size={68}
							state="done"
						/>
						<h3 className="mt-4 text-omp-xl font-semibold text-(--omp-text)">
							{t("bots.chatEmptyTitle", { name: bot.name })}
						</h3>
						<p className="mt-1.5 text-omp-sm leading-relaxed text-(--omp-muted)">
							{t("bots.greeting", { name: bot.name })}
						</p>
						<div className="mt-6 grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2">
							{starters.map(item => (
								<button
									key={item.label}
									type="button"
									onClick={() => void handleSendText(item.prompt)}
									className="omp-bot-card flex items-start gap-2.5 p-3.5 text-left text-omp-xs text-(--omp-text) transition-colors hover:border-(--omp-border)"
								>
									<Sparkles size={14} className="mt-0.5 shrink-0 text-(--omp-accent)" />
									<span className="font-medium leading-snug">{item.label}</span>
								</button>
							))}
						</div>
					</div>
				) : (
					<div className="mx-auto flex w-full max-w-[740px] flex-col gap-5">
						{hasRoutineMessages && (
							<div className="flex justify-center">
								<div
									role="tablist"
									aria-label={t("bots.filterAll")}
									className="omp-bot-surface-subtle inline-flex items-center gap-0.5 rounded-full p-0.5 text-omp-xxs"
								>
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
											className={`rounded-full px-3 py-1 font-medium transition-colors ${
												transcriptFilter === key
													? "bg-(--omp-bg-elevated) text-(--omp-text) shadow-xs"
													: "text-(--omp-muted) hover:text-(--omp-text)"
											}`}
										>
											{label}
										</button>
									))}
								</div>
							</div>
						)}
						{visibleMessages.map(msg => {
							const isUser = msg.role === "user";
							const runSteps = msg.runId ? (toolSteps[msg.runId] ?? []) : [];
							const showStepsAbove = !isUser && runSteps.length > 0 && msg.runId !== activeRun?.id;
							if (isUser) {
								return (
									<div key={msg.id} data-bot-message-role="user" className="flex justify-end">
										<div className="max-w-[80%] rounded-2xl border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
											<div className="whitespace-pre-wrap break-words">{msg.content}</div>
										</div>
									</div>
								);
							}
							return (
								<div key={msg.id} data-bot-message-role={msg.role} className="flex flex-col items-start gap-2">
									<div className="flex items-center gap-2">
										<BotAvatar
											botId={bot.id}
											color={bot.avatarColor}
											interactive={false}
											shape={bot.avatarShape}
											size={22}
											still
										/>
										<span className="text-omp-xs font-semibold text-(--omp-text)">{bot.name}</span>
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
									</div>

									{showStepsAbove && (
										<div className="w-full pl-7">
											<ToolRunGroup steps={runSteps} />
										</div>
									)}

									<div className="w-full pl-7">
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

						{/* Live or recent delegations initiated by this bot */}
						{botDelegations.length > 0 && (
							<div className="flex flex-col gap-2">
								{botDelegations.map(delegation => (
									<DelegationCard
										key={delegation.id}
										delegation={delegation}
										fromBot={botsById.get(delegation.fromBotId)}
										toBot={botsById.get(delegation.toBotId)}
										onSelectBot={id => setActiveBotId(id)}
									/>
								))}
							</div>
						)}

						{/* Live thinking / tool calls / streaming assistant turn */}
						{showLiveTurn && (
							<div className="flex flex-col items-start gap-2">
								<div className="flex items-center gap-2">
									<BotAvatar
										botId={bot.id}
										color={bot.avatarColor}
										interactive={false}
										shape={bot.avatarShape}
										size={22}
										state={liveAvatarState}
									/>
									<span className="text-omp-xs font-semibold text-(--omp-text)">{bot.name}</span>
								</div>
								{activeRunSteps.length > 0 && (
									<div className="w-full pl-7">
										<ToolRunGroup steps={activeRunSteps} defaultExpanded />
									</div>
								)}
								<div className="w-full pl-7">
									{streamingText ? (
										<div className="omp-streaming omp-markdown-prose text-omp-md leading-[1.68] text-(--omp-text)">
											<StreamingMarkdown content={streamingText} />
										</div>
									) : (
										<div
											data-bot-thinking=""
											className="omp-bot-surface-subtle inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-omp-xs text-(--omp-muted)"
										>
											<WorkingDots />
											<span>{workingPhrase || t("bots.thinking")}</span>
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
						className="mx-auto mt-4 flex w-full max-w-[740px] items-start gap-2.5 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3.5 py-2.5 text-omp-xs text-(--omp-error)"
					>
						<AlertTriangle size={14} className="mt-0.5 shrink-0" />
						<div className="min-w-0 flex-1 break-words">{latestFailedRun.error}</div>
					</div>
				)}

				{botProposals.length > 0 && (
					<div className="mx-auto mt-4 flex w-full max-w-[740px] flex-col gap-3">
						{botProposals.map(proposal => (
							<RoutineProposalCard key={proposal.id} proposal={proposal} />
						))}
					</div>
				)}
			</div>

			{/* Jump to latest button */}
			{showJumpToLatest && (
				<div className="pointer-events-none absolute right-0 bottom-32 left-0 flex justify-center">
					<button
						type="button"
						onClick={scrollToBottom}
						className="omp-bot-card pointer-events-auto inline-flex items-center gap-1 px-3 py-1.5 text-omp-xs font-medium text-(--omp-text) hover:border-(--omp-border)"
					>
						<ArrowDown size={13} />
						{t("bots.jumpToLatest")}
					</button>
				</div>
			)}

			{/* Soft floating bottom composer dock */}
			<div className="px-6 pt-2 pb-5">
				<div className="mx-auto flex w-full max-w-[740px] flex-col gap-2">
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />

					{pendingApprovals.map(approval => {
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

					{queuedRuns.length > 0 && (
						<div className="omp-bot-surface-subtle px-3 py-2 text-omp-xxs text-(--omp-muted)">
							<div className="flex items-center justify-between gap-2">
								<span className="font-medium text-(--omp-text)">
									{t("bots.queuedCount", { count: queuedRuns.length })}
								</span>
								<button
									type="button"
									onClick={() =>
										void cancelRun(queuedRuns[0].id).catch(err => setActionError(botErrorMessage(err)))
									}
									className="font-medium text-(--omp-error) hover:underline"
								>
									{t("bots.stopRun")}
								</button>
							</div>
							<ol className="mt-1 flex flex-wrap gap-1.5">
								{queuedRuns.map((run, index) => (
									<li
										key={run.id}
										className="rounded-md bg-(--omp-bg-elevated) px-2 py-0.5 tabular-nums text-(--omp-text-secondary)"
									>
										{t("bots.queuePosition", {
											position: index + 1,
											time: new Date(run.createdAt).toLocaleTimeString(),
										})}
									</li>
								))}
							</ol>
						</div>
					)}

					<div className="omp-bot-composer flex items-end gap-2 px-3 py-2">
						<textarea
							ref={textareaRef}
							rows={1}
							value={draft}
							placeholder={t("bots.messagePlaceholder", { name: bot.name })}
							aria-label={t("bots.messagePlaceholder", { name: bot.name })}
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
							className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-1.5 py-1.5 text-omp-md text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
						/>
						{activeRun && (
							<Button
								type="button"
								size="sm"
								variant="danger"
								aria-label={t("bots.stopRun")}
								onClick={() => void cancelRun(activeRun.id).catch(err => setActionError(botErrorMessage(err)))}
							>
								<Square size={12} className="mr-1 fill-current" />
								{t("bots.stopRun")}
							</Button>
						)}
						<Button
							type="button"
							size="sm"
							variant="primary"
							aria-label={t("bots.send")}
							disabled={!draft.trim() || sending}
							onClick={() => void handleSendText(draft)}
						>
							<ArrowUp size={14} />
						</Button>
					</div>
				</div>
			</div>
		</section>
	);
}
