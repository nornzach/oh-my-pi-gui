import { ArrowUp, ArrowUpRight, Check, Lock, Play, ShieldAlert, Square, X } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import { isSilentBackgroundBotRun } from "../../../shared/bot-core/background-runs";
import { isHiddenBotStubMessage } from "../../../shared/bot-message-preview";
import type { BotApproval, BotMessage, BotProfile, BotToolStep } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button } from "../common";
import { BotAvatar } from "./avatar/BotAvatar";
import { BotMessageAttachments } from "./BotAttachments";
import { botErrorMessage } from "./BotFeedback";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export interface BotTeammateSplitPanelProps {
	bot: BotProfile;
	onOpenInMain: (botId: string) => void;
}

const EMPTY_MESSAGES: BotMessage[] = [];
const EMPTY_TOOL_STEPS_BY_RUN: Record<string, BotToolStep[]> = {};

export function BotTeammateSplitPanel({ bot, onOpenInMain }: BotTeammateSplitPanelProps) {
	const t = useT();
	const messages = useBotHostStore(s => s.messages[bot.id] ?? EMPTY_MESSAGES);
	const loaded = useBotHostStore(s => Boolean(s.messagesLoadedByBot[bot.id]));
	const dmStreamingText = useBotHostStore(s => s.streaming[bot.id] ?? "");
	const groups = useBotHostStore(s => s.groups);
	const workingPhrase = useBotHostStore(s => s.workingPhrases[bot.id]);
	const routines = useBotHostStore(s => s.routines);
	const runs = useBotHostStore(useShallow(s => s.runs.filter(r => r.botId === bot.id && !r.threadId)));
	const pendingApprovals = useBotHostStore(
		useShallow(s =>
			s.approvals.filter((a: BotApproval) => a.botId === bot.id && a.state === "pending" && !a.groupId),
		),
	);
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const loadMessages = useBotHostStore(s => s.loadMessages);
	const sendMessage = useBotHostStore(s => s.sendMessage);
	const startBot = useBotHostStore(s => s.startBot);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);

	const [reply, setReply] = useState("");
	const [sending, setSending] = useState(false);
	const [startingBot, setStartingBot] = useState(false);
	const [resolvingApprovals, setResolvingApprovals] = useState<Record<string, boolean>>({});
	const startingBotRef = useRef(false);
	const resolvingApprovalsRef = useRef<Set<string>>(new Set());
	const mountedRef = useRef(true);
	const scrollRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (!loaded) {
			void loadMessages(bot.id).catch(() => undefined);
		}
	}, [bot.id, loaded, loadMessages]);

	const activeRuns = useMemo(
		() => runs.filter(r => (r.state === "running" || r.state === "queued") && !isSilentBackgroundBotRun(r, routines)),
		[runs, routines],
	);
	const isWorking = activeRuns.length > 0 || bot.status === "provisioning";
	const latestActiveRun = activeRuns.find(r => r.state === "running") ?? activeRuns[0] ?? null;
	const lockWait =
		latestActiveRun?.waitingOnResource ??
		activeRuns.find(r => Boolean(r.waitingOnResource))?.waitingOnResource ??
		null;
	const lockWaitLabel = lockWait
		? t(lockWait.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace", {
				holder: lockWait.holderBotName,
			})
		: null;
	const latestActiveGroupId = latestActiveRun?.groupId ?? null;
	const botRunIdSet = useMemo(() => new Set(runs.map(r => r.id)), [runs]);

	const groupStreamingText = useBotHostStore(s => {
		if (latestActiveGroupId) {
			const activeGroupStream = s.groupStreaming[latestActiveGroupId]?.[bot.id];
			if (activeGroupStream) return activeGroupStream;
		}
		for (const map of Object.values(s.groupStreaming)) {
			const text = map[bot.id];
			if (text) return text;
		}
		return "";
	});

	const toolStepsByRun = useBotHostStore(
		useShallow(s => {
			if (botRunIdSet.size === 0) return EMPTY_TOOL_STEPS_BY_RUN;
			let hasAny = false;
			const picked: Record<string, BotToolStep[]> = {};
			for (const runId of botRunIdSet) {
				const steps = s.toolSteps[runId];
				if (steps && steps.length > 0) {
					picked[runId] = steps;
					hasAny = true;
				}
			}
			return hasAny ? picked : EMPTY_TOOL_STEPS_BY_RUN;
		}),
	);

	const groupById = useMemo(() => new Map(groups.map(g => [g.id, g])), [groups]);

	const recentGroupActivity = useMemo(() => {
		const groupRuns = runs
			.filter(r => Boolean(r.groupId) && !isSilentBackgroundBotRun(r, routines))
			.sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt));
		for (const run of groupRuns) {
			const steps = toolStepsByRun[run.id];
			if (steps && steps.length > 0) {
				return {
					run,
					groupName: (run.groupId ? groupById.get(run.groupId)?.name : undefined) ?? null,
					steps,
				};
			}
		}
		return null;
	}, [runs, routines, toolStepsByRun, groupById]);

	const streamingText = dmStreamingText || groupStreamingText;

	const activeGroupName = latestActiveRun?.groupId ? (groupById.get(latestActiveRun.groupId)?.name ?? null) : null;

	const visibleMessages = useMemo(() => {
		const filtered = messages.filter(m => !isHiddenBotStubMessage(m));
		return filtered.slice(-30);
	}, [messages]);

	const liveToolSteps: BotToolStep[] = useMemo(() => {
		if (latestActiveRun) {
			const steps = toolStepsByRun[latestActiveRun.id];
			if (steps && steps.length > 0) return steps;
		}
		return [];
	}, [latestActiveRun, toolStepsByRun]);

	const settledGroupToolSteps = useMemo(() => {
		if (!recentGroupActivity) return null;
		if (latestActiveRun && recentGroupActivity.run.id === latestActiveRun.id) return null;
		return recentGroupActivity;
	}, [recentGroupActivity, latestActiveRun]);

	useEffect(() => {
		void visibleMessages.length;
		void streamingText;
		void liveToolSteps.length;
		const el = scrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [visibleMessages.length, streamingText, liveToolSteps.length]);

	const handleSubmit = async (event?: FormEvent) => {
		event?.preventDefault();
		const trimmed = reply.trim();
		if (!trimmed || sending) return;
		setSending(true);
		try {
			await sendMessage(bot.id, trimmed, undefined, null);
			setReply("");
		} catch (err) {
			toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
		} finally {
			setSending(false);
		}
	};

	const handleStop = () => {
		for (const run of activeRuns) {
			void cancelRun(run.id).catch(() => undefined);
		}
	};

	const handleStartBot = async () => {
		if (startingBotRef.current) return;
		startingBotRef.current = true;
		setStartingBot(true);
		try {
			await startBot(bot.id);
		} catch (err) {
			toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
		} finally {
			startingBotRef.current = false;
			if (mountedRef.current) setStartingBot(false);
		}
	};

	const handleResolveApproval = async (approvalId: string, approved: boolean, choice?: string) => {
		if (resolvingApprovalsRef.current.has(approvalId)) return;
		resolvingApprovalsRef.current.add(approvalId);
		setResolvingApprovals(prev => ({ ...prev, [approvalId]: true }));
		try {
			await resolveApproval(approvalId, approved, choice);
		} catch (err) {
			toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
		} finally {
			resolvingApprovalsRef.current.delete(approvalId);
			if (mountedRef.current) {
				setResolvingApprovals(prev => {
					if (!(approvalId in prev)) return prev;
					const next = { ...prev };
					delete next[approvalId];
					return next;
				});
			}
		}
	};

	return (
		<div data-bot-teammate-split={bot.id} className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<div className="flex items-center justify-between gap-2 border-b border-(--omp-border-muted) px-3.5 py-2.5">
				<div className="flex min-w-0 items-center gap-2">
					<BotAvatar
						botId={bot.id}
						color={bot.avatarColor}
						shape={bot.avatarShape}
						size={24}
						interactive={false}
						state={isWorking ? "working" : bot.status === "error" ? "error" : "idle"}
						still={!isWorking}
					/>
					<div className="min-w-0">
						<div className="flex items-center gap-1.5">
							<span className="truncate text-omp-xs font-semibold text-(--omp-text)">{bot.name}</span>
							{activeGroupName && (
								<span
									data-bot-teammate-group-badge=""
									className="max-w-[110px] shrink-0 truncate rounded-full bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-accent)"
								>
									{activeGroupName}
								</span>
							)}
						</div>
						<div className="truncate text-omp-xxs text-(--omp-dim)">
							{isWorking ? workingPhrase || t("bots.thinking") : bot.role || t("bots.teammate.liveView")}
						</div>
					</div>
				</div>
				<Button size="sm" variant="secondary" data-bot-teammate-open-main="" onClick={() => onOpenInMain(bot.id)}>
					<ArrowUpRight size={12} className="mr-1" />
					{t("bots.teammate.openMain")}
				</Button>
			</div>

			{bot.status === "stopped" && (
				<div
					data-bot-paused-banner=""
					className="flex items-center justify-between gap-2 border-b border-(--omp-warning)/30 bg-(--omp-warning-dim) px-3.5 py-2 text-omp-xs"
				>
					<span className="min-w-0 flex-1 text-(--omp-warning)">{t("bots.pausedBanner")}</span>
					<Button
						size="sm"
						variant="secondary"
						data-bot-paused-start=""
						disabled={startingBot}
						onClick={() => void handleStartBot()}
					>
						<Play size={11} className="mr-1" />
						{t("bots.pausedBannerStart")}
					</Button>
				</div>
			)}

			<div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3.5 py-3">
				{visibleMessages.length === 0 && !isWorking && !streamingText && !settledGroupToolSteps ? (
					<div className="flex flex-1 items-center justify-center text-omp-xs text-(--omp-dim)">
						{t("bots.teammate.noMessages", { name: bot.name })}
					</div>
				) : (
					visibleMessages.map(msg => (
						<div
							key={msg.id}
							className={cx(
								"flex flex-col gap-1.5 rounded-xl px-3 py-2 text-omp-xs",
								msg.role === "user"
									? "ml-6 self-end bg-(--omp-accent-dim) text-(--omp-text)"
									: "mr-2 border border-(--omp-border-muted) bg-(--omp-bg-elevated) text-(--omp-text)",
							)}
						>
							{msg.attachments && msg.attachments.length > 0 && (
								<BotMessageAttachments attachments={msg.attachments} botId={bot.id} />
							)}
							{msg.content &&
								(msg.role === "assistant" ? (
									<MarkdownRenderer content={msg.content} />
								) : (
									<div className="whitespace-pre-wrap break-words">{msg.content}</div>
								))}
						</div>
					))
				)}

				{settledGroupToolSteps && (
					<div data-bot-teammate-group-steps={settledGroupToolSteps.run.id} className="mr-2 space-y-1">
						{settledGroupToolSteps.groupName && (
							<div className="px-1 text-omp-xxs font-medium text-(--omp-dim)">
								{settledGroupToolSteps.groupName}
							</div>
						)}
						<ToolRunGroup steps={settledGroupToolSteps.steps} />
					</div>
				)}

				{liveToolSteps.length > 0 && (
					<div className="mr-2">
						<ToolRunGroup steps={liveToolSteps} />
					</div>
				)}

				{lockWait && lockWaitLabel && (
					<div className="mr-2">
						<div
							data-resource-lock-wait={lockWait.kind}
							title={lockWait.target}
							className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-1 text-omp-xxs font-medium text-(--omp-warning)"
						>
							<Lock size={11} className="shrink-0" />
							<span className="truncate">{lockWaitLabel}</span>
						</div>
					</div>
				)}

				{pendingApprovals.map(approval => {
					const busy = Boolean(resolvingApprovals[approval.id]);
					const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
						approval.options,
						t("bots.allow"),
						t("bots.deny"),
					);
					return (
						<div
							key={approval.id}
							data-teammate-approval={approval.id}
							className="mr-2 flex flex-col gap-1.5 rounded-xl border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-2 text-omp-xxs"
						>
							<div className="flex items-start gap-1.5">
								<ShieldAlert size={13} className="mt-0.5 shrink-0 text-(--omp-warning)" />
								<div className="min-w-0 flex-1">
									<div className="font-semibold text-(--omp-text)">{approval.title}</div>
									{approval.body.trim() && (
										<div className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-(--omp-text-secondary)">
											{approval.body}
										</div>
									)}
								</div>
							</div>
							<div className="flex flex-wrap items-center justify-end gap-1">
								<button
									type="button"
									data-teammate-approval-deny={approval.id}
									disabled={busy}
									onClick={() =>
										void handleResolveApproval(approval.id, false, hasExplicitOptions ? denyLabel : undefined)
									}
									className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-0.5 font-medium text-(--omp-text) hover:bg-(--omp-selected-bg) disabled:cursor-not-allowed disabled:opacity-50"
								>
									<X size={10} />
									{denyLabel}
								</button>
								{allowOptions.map((option, index) => (
									<button
										key={option}
										type="button"
										data-teammate-approval-allow={approval.id}
										disabled={busy}
										onClick={() =>
											void handleResolveApproval(approval.id, true, hasExplicitOptions ? option : undefined)
										}
										className={cx(
											"inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 font-medium disabled:cursor-not-allowed disabled:opacity-50",
											index === 0
												? "bg-(--omp-accent) text-(--omp-bg-primary) hover:brightness-110"
												: "border border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-text) hover:bg-(--omp-selected-bg)",
										)}
									>
										{index === 0 && <Check size={10} />}
										{option}
									</button>
								))}
							</div>
						</div>
					);
				})}

				{streamingText ? (
					<div
						data-bot-teammate-streaming=""
						className="mr-2 rounded-xl border border-(--omp-border-muted) bg-(--omp-bg-elevated) px-3 py-2 text-omp-xs text-(--omp-text)"
					>
						<StreamingMarkdown content={streamingText} smoothReveal />
					</div>
				) : isWorking ? (
					<div className="flex items-center gap-2 px-1 text-omp-xxs text-(--omp-muted)">
						<WorkingDots />
						<span>{workingPhrase || t("bots.thinking")}</span>
					</div>
				) : null}
			</div>

			<form
				onSubmit={e => void handleSubmit(e)}
				className="border-t border-(--omp-border-muted) bg-(--omp-bg-primary) p-2.5" // surface-ok: docked teammate quick-reply footer covers scrolling transcript
			>
				<div className="flex items-end gap-1.5 rounded-xl border border-(--omp-border) bg-(--omp-input-bg) px-2.5 py-1.5 focus-within:border-(--omp-accent)">
					<textarea
						rows={1}
						value={reply}
						disabled={sending}
						data-bot-teammate-input=""
						onChange={e => setReply(e.target.value)}
						onKeyDown={e => {
							if (isImeKeyEvent(e.nativeEvent)) return;
							if (e.key === "Enter" && (shiftEnterToSend ? e.shiftKey : !e.shiftKey)) {
								e.preventDefault();
								void handleSubmit();
							}
						}}
						placeholder={t("bots.teammate.quickReply", { name: bot.name })}
						className="max-h-24 min-w-0 flex-1 resize-none bg-transparent text-omp-xs leading-5 text-(--omp-text) outline-none placeholder:text-(--omp-dim)"
					/>
					{isWorking ? (
						<button
							type="button"
							onClick={handleStop}
							aria-label={t("bots.stop")}
							className="omp-pressable flex size-6 shrink-0 items-center justify-center rounded-md bg-(--omp-btn-danger-bg) text-(--omp-btn-danger-text)"
						>
							<Square size={10} />
						</button>
					) : (
						<button
							type="submit"
							disabled={!reply.trim() || sending}
							aria-label={t("bots.send")}
							className="omp-pressable flex size-6 shrink-0 items-center justify-center rounded-md bg-(--omp-accent) text-(--omp-bg-primary) disabled:opacity-40"
						>
							<ArrowUp size={12} />
						</button>
					)}
				</div>
			</form>
		</div>
	);
}
