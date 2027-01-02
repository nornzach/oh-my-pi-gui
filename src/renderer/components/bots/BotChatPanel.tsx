import {
	AlertTriangle,
	Archive,
	ArchiveRestore,
	ArrowDown,
	ArrowUp,
	CalendarClock,
	Check,
	ChevronDown,
	ChevronRight,
	GitBranch,
	Hand,
	Lock,
	Mic,
	Monitor,
	Paperclip,
	Pencil,
	Play,
	Plug,
	RotateCw,
	ShieldAlert,
	SlidersHorizontal,
	Sparkles,
	Square,
	Trash2,
	Users,
	X,
	Zap,
} from "lucide-react";
import {
	type ClipboardEvent,
	type CSSProperties,
	type DragEvent,
	Fragment,
	memo,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import { isSilentBackgroundBotRun, isSilentBackgroundFailureRun } from "../../../shared/bot-core/background-runs";
import { SHADOW_ADVISOR_TOOL_NAME } from "../../../shared/bot-core/shadow-advisor";
import { isHiddenBotStubMessage } from "../../../shared/bot-message-preview";
import { defaultChiefWelcomeMessage, isDefaultChiefWelcomeMessage } from "../../../shared/bot-presets";
import type {
	BotApproval,
	BotAttachment,
	BotBriefing,
	BotDeferredApproval,
	BotDelegation,
	BotGroupMessage,
	BotGroupSession,
	BotHumanRequest,
	BotMessage,
	BotProfile,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotThread,
	BotToolStep,
} from "../../../shared/bot-protocol";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { useLang, useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useMinuteTick } from "../../lib/now-tick";
import { insertQuote, toBlockquote } from "../../lib/quote-selection";
import { useTabRpc } from "../../lib/tab-rpc";
import { useBotHostStore } from "../../stores/bot-host";
import { useInputHistoryStore } from "../../stores/input-history";
import { useTabsStore } from "../../stores/tabs";
import { toast, useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ConversationNavigator } from "../chat/ConversationNavigator";
import { StreamingMarkdown } from "../chat/StreamingText";
import { TranscriptQuoteAction } from "../chat/TranscriptQuoteAction";
import { Button, ConfirmDialog, Spinner } from "../common";
import { Collapse } from "../common/Collapse";
import { Glide } from "../common/Glide";
import { DictationStrip } from "../layout/DictationStrip";
import { BotAvatar, inferBotAvatarState } from "./avatar/BotAvatar";
import {
	BotAttachmentTray,
	BotMessageAttachments,
	extractClipboardFiles,
	filterAttachmentsWithinRemoteBudget,
	formatAttachmentSize,
	MAX_REMOTE_ATTACHMENT_BYTES,
	MAX_REMOTE_TOTAL_BASE64_BYTES,
	readBotAttachmentsFromFiles,
	revokeAttachmentBlobUrls,
} from "./BotAttachments";
import { BotCardActions, BotChatCard, type BotChatCardSettledOutcome } from "./BotChatCard";
import { BotConnectorOAuthBar } from "./BotConnectorCard";
import { BotConnectorPopover } from "./BotConnectorPopover";
import { DelegationChainCard } from "./BotDelegationTopology";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotGroupSessionCard } from "./BotGroupSessionCard";
import {
	BotInlineBriefingMessage,
	BotInlineDeferredApprovalCard,
	BotInlineHumanRequestCard,
} from "./BotInlineExecutiveCard";
import {
	BotComposerQuickControls,
	BotInlineFindBar,
	BotMessageActionBar,
	useBotTranscriptFindHighlights,
} from "./BotMessageActions";
import { type BotSlashItem, BotSlashPopover } from "./BotSlashPopover";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import {
	ApprovalCountdown,
	type BotDrawerFocus,
	botChatWidthClass,
	buildBotConversationAnchors,
	handleTablistArrowKey,
	type LocalDraftComposerHandle,
	UserMessageText,
	useBotDictation,
	useLocalDraftText,
} from "./bot-chat-helpers";
import {
	formatBotDateDivider,
	formatBotExactDateTime,
	formatBotMessageTimestamp,
	formatClockTime,
	isSameCalendarDay,
	shouldBreakMessageGroup,
	shouldShowTimeGapDivider,
} from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { DelegationCard } from "./DelegationCard";
import { formatRiskReasonLabel, friendlyToolProgressLabel } from "./delegation-format";
import { RoutineProposalCard } from "./RoutineProposalCard";
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export type BotDrawerTab =
	"computer" | "memory" | "brain" | "routines" | "activity" | "autonomy" | "settings" | "aside" | "teammate";

export interface BotChatPanelProps {
	bot: BotProfile;
	onOpenDrawer?: (tab: BotDrawerTab, focus?: BotDrawerFocus) => void;
	onOpenSideQuestion?: (question?: string) => void;
	onInspectTeammate?: (botId: string) => void;
	onSelectBot?: (botId: string) => void;
	onSelectGroup?: (groupId: string) => void;
}

const SCROLL_BOTTOM_THRESHOLD = 24;
const JUMP_TO_LATEST_SHOW_THRESHOLD = 160;
const AUTO_RECEIPT_WINDOW_MS = 90 * 1000;
const BRIEFING_REPLIED_WINDOW_MS = 12 * 60 * 60_000;
const BRIEFING_DWELL_READ_MS = 1500;
const INITIAL_TIMELINE_WINDOW = 80;
const TIMELINE_WINDOW_STEP = 60;
const TOP_EXPAND_SCROLL_THRESHOLD = 160;
const FETCH_OLDER_WINDOW_EXPAND = 220;
const EMPTY_MESSAGES: BotMessage[] = [];
const EMPTY_THREADS: BotThread[] = [];
const EMPTY_ATTACHMENTS: BotAttachment[] = [];
const EMPTY_STEPS: BotToolStep[] = [];
const EMPTY_RUNS: BotRun[] = [];
const EMPTY_APPROVALS: BotApproval[] = [];
const EMPTY_PROPOSALS: BotRoutineProposal[] = [];
const EMPTY_ROUTINES: BotRoutine[] = [];
const EMPTY_DELEGATIONS: BotDelegation[] = [];
const EMPTY_BRIEFINGS: BotBriefing[] = [];
const EMPTY_DEFERRED_APPROVALS: BotDeferredApproval[] = [];
const EMPTY_HUMAN_REQUESTS: BotHumanRequest[] = [];
const EMPTY_GROUP_SESSIONS: BotGroupSession[] = [];
const EMPTY_GROUP_MESSAGES_BY_ID: Record<string, BotGroupMessage[]> = {};
const EMPTY_TOOL_STEPS_MAP: Record<string, BotToolStep[]> = {};
const FILTER_KEYS = ["all", "chat", "routines"] as const;
const MAX_DELEGATION_ROOTS = 50;

function isDelegationLiveState(state: BotDelegation["state"]): boolean {
	return state === "running" || state === "queued" || state === "waiting";
}

function isDocumentWindowFocused(): boolean {
	if (typeof document === "undefined") return true;
	return !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
}

/** O(D) parent-adjacency BFS replacing O(D²) repeated linear scans. */
function collectBotDelegations(
	allDelegations: readonly BotDelegation[],
	botId: string,
	silentRunIds?: ReadonlySet<string>,
	threadFilter?: {
		activeThreadId: string | null;
		activeThreadRunIds: ReadonlySet<string>;
		branchThreadRunIds: ReadonlySet<string>;
	},
	dmRunIds?: ReadonlySet<string>,
): BotDelegation[] {
	const liveRoots: BotDelegation[] = [];
	const settledRoots: BotDelegation[] = [];
	const childrenByParentRef = new Map<string, BotDelegation[]>();
	const supersedingByRef = new Map<string, BotDelegation[]>();
	const byWorkRef = new Map<string, BotDelegation>();
	for (const d of allDelegations) {
		if (d.fromRunId && silentRunIds?.has(d.fromRunId)) continue;
		byWorkRef.set(d.workRef, d);
		const belongsToDm = d.fromBotId === botId && (!d.groupId || Boolean(d.fromRunId && dmRunIds?.has(d.fromRunId)));
		if (belongsToDm) {
			let passesThread = true;
			if (threadFilter) {
				if (threadFilter.activeThreadId !== null) {
					if (!d.fromRunId || !threadFilter.activeThreadRunIds.has(d.fromRunId)) {
						// Do not leak main-thread or other-branch delegations into an isolated branch thread.
						passesThread = false;
					}
				} else if (d.fromRunId && threadFilter.branchThreadRunIds.has(d.fromRunId)) {
					// Do not leak branch-thread delegations into the main thread.
					passesThread = false;
				}
			}
			if (passesThread) {
				if (isDelegationLiveState(d.state)) {
					liveRoots.push(d);
				} else {
					settledRoots.push(d);
				}
			}
		}
		if (d.parentWorkRef) {
			const list = childrenByParentRef.get(d.parentWorkRef);
			if (list) list.push(d);
			else childrenByParentRef.set(d.parentWorkRef, [d]);
		}
		if (d.supersedesWorkRef) {
			const list = supersedingByRef.get(d.supersedesWorkRef);
			if (list) list.push(d);
			else supersedingByRef.set(d.supersedesWorkRef, [d]);
		}
	}
	const remainingCap = Math.max(0, MAX_DELEGATION_ROOTS - liveRoots.length);
	const roots = [...liveRoots, ...settledRoots.slice(0, remainingCap)];
	if (roots.length === 0) return EMPTY_DELEGATIONS;
	const byId = new Map<string, BotDelegation>();
	const queue: string[] = [];
	const enqueue = (item: BotDelegation) => {
		if (byId.has(item.id)) return;
		byId.set(item.id, item);
		queue.push(item.workRef);
	};
	for (const root of roots) {
		enqueue(root);
	}
	for (let q = 0; q < queue.length; q += 1) {
		const ref = queue[q]!;
		const children = childrenByParentRef.get(ref);
		if (children) {
			for (const child of children) enqueue(child);
		}
		const replacements = supersedingByRef.get(ref);
		if (replacements) {
			for (const rep of replacements) enqueue(rep);
		}
		const current = byWorkRef.get(ref);
		if (current?.supersedesWorkRef) {
			const superseded = byWorkRef.get(current.supersedesWorkRef);
			if (superseded) enqueue(superseded);
		}
	}
	return [...byId.values()].sort((a, b) => {
		if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
		if (b.parentWorkRef === a.workRef) return -1;
		if (a.parentWorkRef === b.workRef) return 1;
		return 0;
	});
}

const BotRelativeTime = memo(function BotRelativeTime({ ts, className }: { ts: number; className?: string }) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive);
	const labels = useMemo(() => ({ yesterday: t("bots.yesterday"), justNow: t("bots.justNow") }), [t]);
	return (
		<span title={formatBotExactDateTime(ts)} className={className}>
			{formatBotMessageTimestamp(ts, now, labels)}
		</span>
	);
});

const BotDateDividerText = memo(function BotDateDividerText({ ts, className }: { ts: number; className?: string }) {
	const t = useT();
	const { lang } = useLang();
	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive);
	const labels = useMemo(() => ({ today: t("bots.today"), yesterday: t("bots.yesterday") }), [t]);
	return (
		<span title={formatBotExactDateTime(ts)} className={className}>
			{formatBotDateDivider(ts, now, lang, labels)}
		</span>
	);
});

function findElementByDataAttr(root: HTMLElement | null, attr: string, value: string): HTMLElement | null {
	if (!root) return null;
	for (const el of root.querySelectorAll<HTMLElement>(`[${attr}]`)) {
		if (el.getAttribute(attr) === value) return el;
	}
	return null;
}

function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
	if (!dt?.types) return false;
	return Array.from(dt.types).includes("Files");
}

/**
 * Isolated live streaming turn — sole subscriber to `streaming[bot.id]`, `workingPhrases[bot.id]`,
 * and `toolSteps[activeRun.id]` so 60–120fps token deltas never re-render historical rows (#24, #28).
 */
const BotLiveTurn = memo(function BotLiveTurn({
	bot,
	threadId = null,
	activeRun,
	showToolSteps,
	hasPendingApproval,
	hasError,
	botsById,
}: {
	bot: BotProfile;
	threadId?: string | null;
	activeRun: BotRun | null;
	showToolSteps: boolean;
	hasPendingApproval: boolean;
	hasError: boolean;
	botsById: Map<string, BotProfile>;
}) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const streamingText = useBotHostStore(s =>
		workspaceActive ? (threadId ? (s.streamingByThread[threadId] ?? "") : (s.streaming[bot.id] ?? "")) : "",
	);
	const workingPhrase = useBotHostStore(s => (workspaceActive ? s.workingPhrases[bot.id] : undefined));
	const activeRunSteps = useBotHostStore(s =>
		workspaceActive && activeRun ? (s.toolSteps[activeRun.id] ?? EMPTY_STEPS) : EMPTY_STEPS,
	);
	const isWorking = Boolean(activeRun) || bot.status === "provisioning";
	const [justFinished, setJustFinished] = useState(false);
	const prevWorkingRef = useRef(isWorking);
	useEffect(() => {
		const wasWorking = prevWorkingRef.current;
		prevWorkingRef.current = isWorking;
		if (hasError) {
			setJustFinished(false);
			return;
		}
		if (wasWorking && !isWorking) setJustFinished(true);
	}, [isWorking, hasError]);
	useEffect(() => {
		if (!justFinished) return;
		const timer = setTimeout(() => setJustFinished(false), 650);
		return () => clearTimeout(timer);
	}, [justFinished]);

	const runningStep = useMemo(
		() => activeRunSteps.find(step => step.state === "running") ?? activeRunSteps[activeRunSteps.length - 1],
		[activeRunSteps],
	);
	const runningToolName = runningStep?.state === "running" ? runningStep.toolName : null;
	const liveAvatarState = useMemo(
		() =>
			inferBotAvatarState({
				isWorking,
				activeToolName: runningToolName,
				hasPendingApproval,
				hasError,
				justFinished,
			}),
		[isWorking, runningToolName, hasPendingApproval, hasError, justFinished],
	);
	const isRetryingRun = Boolean(activeRun && typeof activeRun.retryAttempt === "number" && activeRun.retryAttempt > 0);
	const lockWait = activeRun?.waitingOnResource ?? null;
	const lockWaitLabel = lockWait
		? t(lockWait.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace", {
				holder: lockWait.holderBotName,
			})
		: null;
	const visibleActiveSteps = useMemo(
		() =>
			showToolSteps ? activeRunSteps : activeRunSteps.filter(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME),
		[activeRunSteps, showToolSteps],
	);
	const hasRunningVisibleStep = visibleActiveSteps.some(step => step.state === "running");

	const liveProgressText = useMemo(() => {
		if (activeRun && typeof activeRun.retryAttempt === "number" && activeRun.retryAttempt > 0) {
			return t("bots.retrying", {
				attempt: activeRun.retryAttempt,
				max: activeRun.retryMaxAttempts ?? 3,
			});
		}
		if (showToolSteps) {
			return visibleActiveSteps.length > 0 ? t("bots.thinking") : workingPhrase || t("bots.thinking");
		}
		return friendlyToolProgressLabel(runningStep, botsById, t) || t("bots.thinking");
	}, [activeRun, showToolSteps, visibleActiveSteps.length, workingPhrase, runningStep, botsById, t]);

	if (!isWorking && !streamingText && visibleActiveSteps.length === 0) return null;

	return (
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
				{visibleActiveSteps.length > 0 && <ToolRunGroup steps={visibleActiveSteps} />}
				{lockWait && lockWaitLabel && (
					<div>
						<div
							data-resource-lock-wait={lockWait.kind}
							title={lockWait.target}
							className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-3 py-1 text-omp-xs font-medium text-(--omp-warning)"
						>
							<Lock size={12} className="shrink-0" />
							<span className="truncate">{lockWaitLabel}</span>
						</div>
					</div>
				)}
				{streamingText ? (
					<div className="omp-streaming omp-bot-prose text-omp-md text-(--omp-text)">
						<StreamingMarkdown content={streamingText} smoothReveal />
					</div>
				) : isRetryingRun || (!lockWait && !hasRunningVisibleStep) ? (
					<div>
						<div
							data-bot-thinking=""
							className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-omp-xs ${
								isRetryingRun
									? "border-(--omp-warning)/30 bg-(--omp-warning-dim) text-(--omp-warning)"
									: "border-(--omp-border-muted) bg-transparent text-(--omp-muted)"
							}`}
						>
							{isRetryingRun ? <RotateCw size={12} className="animate-spin shrink-0" /> : <WorkingDots />}
							<span>{liveProgressText}</span>
							{isRetryingRun && activeRun?.retryReason && (
								<span className="truncate text-omp-xxs opacity-80">· {activeRun.retryReason}</span>
							)}
						</div>
					</div>
				) : null}
			</div>
		</div>
	);
});

interface BotMessageRowProps {
	msg: BotMessage;
	bot: BotProfile;
	fromBot?: BotProfile;
	showTimeGap: boolean;
	isGroupedContinuation: boolean;
	animateItem: boolean;
	isHighlighted: boolean;
	showStepsAbove: boolean;
	runSteps: BotToolStep[];
	regeneratePrompt: BotMessage | null;
	handoffExpanded: boolean;
	sending: boolean;
	onQuote: (quoteMarkdown: string) => void;
	onEdit: (msg: BotMessage) => void;
	onRetryPrompt: (prompt: BotMessage) => void;
	onBranch?: (messageId: string) => void;
	onDelete?: (messageId: string) => void;
	onViewCardAction: (messageId: string, value: string, options?: { dismissed?: boolean }) => Promise<void>;
	onOpenRoutines?: () => void;
	onToggleHandoff: (messageId: string) => void;
}

const BotMessageRow = memo(function BotMessageRow({
	msg,
	bot,
	fromBot,
	showTimeGap,
	isGroupedContinuation,
	animateItem,
	isHighlighted,
	showStepsAbove,
	runSteps,
	regeneratePrompt,
	handoffExpanded,
	sending,
	onQuote,
	onEdit,
	onRetryPrompt,
	onBranch,
	onDelete,
	onViewCardAction,
	onOpenRoutines,
	onToggleHandoff,
}: BotMessageRowProps) {
	const t = useT();
	const { lang } = useLang();
	const hostMode = useBotHostStore(s => s.hostMode);
	const displayContent = useMemo(() => {
		if (bot.isMain && msg.role === "assistant" && msg.runId === null && isDefaultChiefWelcomeMessage(msg.content)) {
			return defaultChiefWelcomeMessage(lang, hostMode === "local" ? "local" : "remote");
		}
		return msg.content;
	}, [bot.isMain, msg.role, msg.runId, msg.content, lang, hostMode]);
	const settledClass = !animateItem && !isHighlighted ? "omp-bot-settled-row" : "";
	const handleQuote = useCallback(() => onQuote(toBlockquote(displayContent)), [displayContent, onQuote]);
	const handleEdit = useCallback(() => onEdit(msg), [msg, onEdit]);
	const handleRetry = useCallback(() => {
		if (regeneratePrompt) onRetryPrompt(regeneratePrompt);
	}, [onRetryPrompt, regeneratePrompt]);
	const handleBranch = useMemo(
		() => (onBranch && !msg.id.startsWith("optimistic:") ? () => onBranch(msg.id) : undefined),
		[onBranch, msg.id],
	);
	const handleDelete = useMemo(
		() => (onDelete && !msg.id.startsWith("optimistic:") ? () => onDelete(msg.id) : undefined),
		[onDelete, msg.id],
	);
	const handleCardAction = useCallback(
		(value: string, options?: { dismissed?: boolean }) => onViewCardAction(msg.id, value, options),
		[msg.id, onViewCardAction],
	);

	// Hide duplicate plain text when legacy messages stored viewCard.title verbatim as content (#33).
	const showMarkdownContent = Boolean(
		msg.content && (!msg.viewCard || msg.content.trim() !== (msg.viewCard.title ?? "").trim()),
	);

	if (msg.role === "user") {
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				data-bot-message-role="user"
				className={`group flex flex-col items-end gap-1 ${settledClass} ${animateItem ? "omp-msg-enter" : ""} ${
					isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1" : ""
				}`}
			>
				<div className="flex max-w-[78%] flex-col gap-2 rounded-2xl rounded-br-md border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
					<BotMessageAttachments attachments={msg.attachments} botId={bot.id} />
					{msg.content && (
						<div data-bot-find-text="">
							<UserMessageText content={msg.content} />
						</div>
					)}
				</div>
				<div className="flex items-center gap-1.5 px-1">
					<BotMessageActionBar
						content={msg.content}
						align="end"
						disabled={sending}
						onQuote={handleQuote}
						onEdit={handleEdit}
						onBranch={handleBranch}
						onDelete={handleDelete}
					/>
					{!showTimeGap && (
						<BotRelativeTime ts={msg.createdAt} className="text-omp-xxs tabular-nums text-(--omp-dim)" />
					)}
				</div>
			</div>
		);
	}

	if (msg.role === "system" && msg.source === "handoff") {
		const fromName = fromBot?.name ?? t("bots.chiefBadge");
		const lines = msg.content.split(/\r?\n/).filter(Boolean);
		const hasMoreLines = lines.length > 1 || msg.content.length > 180;
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				data-bot-message-role="system"
				className={`pl-[var(--omp-bot-gutter)] ${settledClass} ${animateItem ? "omp-msg-enter" : ""}`}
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
						<span className="font-medium text-(--omp-text)">{t("bots.handoffFrom", { name: fromName })}</span>
						{msg.workRef && (
							<span className="rounded-md bg-(--omp-accent-dim) px-1.5 py-px font-mono text-omp-xxs font-medium text-(--omp-accent)">
								#{msg.workRef}
							</span>
						)}
						<BotRelativeTime
							ts={msg.createdAt}
							className="ml-auto shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)"
						/>
					</div>
					<div
						data-bot-find-text=""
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
							aria-expanded={handoffExpanded}
							onClick={() => onToggleHandoff(msg.id)}
							className="self-start text-omp-xxs font-medium text-(--omp-accent) hover:underline"
						>
							{handoffExpanded ? t("bots.approval.hideDetails") : t("bots.approval.showDetails")}
						</button>
					)}
				</div>
			</div>
		);
	}

	if (msg.role === "system") {
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				data-bot-message-role="system"
				className={`pl-[var(--omp-bot-gutter)] ${settledClass} ${animateItem ? "omp-msg-enter" : ""}`}
			>
				<div
					className={`omp-bot-surface-subtle flex flex-col gap-1 rounded-xl px-3.5 py-2 text-omp-xs text-(--omp-text-secondary) ${
						isHighlighted ? "ring-2 ring-(--omp-accent)/60" : ""
					}`}
				>
					<div className="flex items-start justify-between gap-2">
						<div data-bot-find-text="" className="min-w-0 flex-1 whitespace-pre-wrap break-words">
							{msg.content}
						</div>
						<BotRelativeTime ts={msg.createdAt} className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)" />
					</div>
				</div>
			</div>
		);
	}

	if (isGroupedContinuation) {
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				data-bot-message-role={msg.role}
				className={`group relative -mt-2 flex flex-col gap-1.5 pl-[var(--omp-bot-gutter)] ${settledClass} ${
					animateItem ? "omp-msg-enter" : ""
				} ${isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 py-1" : ""}`}
			>
				<span
					title={formatBotExactDateTime(msg.createdAt)}
					className="pointer-events-none absolute top-[4px] left-0 w-[34px] text-right text-omp-xxs tabular-nums text-(--omp-dim) opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
				>
					{formatClockTime(msg.createdAt)}
				</span>
				<BotMessageAttachments attachments={msg.attachments} botId={bot.id} />
				{showMarkdownContent && (
					<div className="omp-bot-prose min-w-0 break-words text-omp-md text-(--omp-text)">
						<MarkdownRenderer content={displayContent} />
					</div>
				)}
				{msg.viewCard && (
					<BotViewCardRenderer
						key={msg.viewCard.id}
						card={msg.viewCard}
						botId={bot.id}
						hideConnectorOAuthBar
						onAction={handleCardAction}
					/>
				)}
				<BotMessageActionBar
					content={displayContent}
					disabled={sending}
					onQuote={handleQuote}
					onBranch={handleBranch}
					onRetry={regeneratePrompt ? handleRetry : undefined}
					onDelete={handleDelete}
				/>
			</div>
		);
	}

	return (
		<div
			data-bot-message-id={msg.id}
			data-run-id={msg.runId ?? undefined}
			data-bot-message-role={msg.role}
			className={`group flex items-start gap-3 ${settledClass} ${animateItem ? "omp-msg-enter" : ""} ${
				isHighlighted ? "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1" : ""
			}`}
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
					{msg.source === "routine" &&
						!(msg.routineName && /^(?:T[1-4]\b|Executive Track\b)/i.test(msg.routineName.trim())) && (
							<button
								type="button"
								onClick={onOpenRoutines}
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
						<BotRelativeTime ts={msg.createdAt} className="text-omp-xxs tabular-nums text-(--omp-dim)" />
					)}
				</div>

				{showStepsAbove && <ToolRunGroup steps={runSteps} />}

				<BotMessageAttachments attachments={msg.attachments} botId={bot.id} />
				{showMarkdownContent && (
					<div className="omp-bot-prose min-w-0 break-words text-omp-md text-(--omp-text)">
						<MarkdownRenderer content={displayContent} />
					</div>
				)}
				{msg.viewCard && (
					<BotViewCardRenderer
						key={msg.viewCard.id}
						card={msg.viewCard}
						botId={bot.id}
						hideConnectorOAuthBar
						onAction={handleCardAction}
					/>
				)}
				<BotMessageActionBar
					content={displayContent}
					disabled={sending}
					onQuote={handleQuote}
					onBranch={handleBranch}
					onRetry={regeneratePrompt ? handleRetry : undefined}
					onDelete={handleDelete}
				/>
			</div>
		</div>
	);
});

interface BotComposerInputProps {
	bot: BotProfile;
	activeThreadId?: string | null;
	targetKey: string;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	composerHandleRef: RefObject<LocalDraftComposerHandle | null>;
	activeRun: BotRun | null;
	cancellingActiveRun: boolean;
	sending: boolean;
	sendingRef: RefObject<boolean>;
	shiftEnterToSend: boolean;
	onAttachFiles: (files: FileList | File[]) => Promise<void>;
	onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
	onSendText: (
		text: string,
		attachmentsToSend?: BotAttachment[],
		options?: { fromComposer?: boolean },
	) => Promise<void>;
	onCancelRun: (runId: string) => Promise<void>;
	onOpenDrawer?: (tab: BotDrawerTab, focus?: BotDrawerFocus) => void;
	onOpenSideQuestion?: (question?: string) => void;
	onConfirmReset: () => void;
	onActionError: (msg: string | null) => void;
}

const BotComposerInput = memo(function BotComposerInput({
	bot,
	activeThreadId = null,
	targetKey,
	textareaRef,
	composerHandleRef,
	activeRun,
	cancellingActiveRun,
	sending,
	sendingRef,
	shiftEnterToSend,
	onAttachFiles,
	onPaste,
	onSendText,
	onCancelRun,
	onOpenDrawer,
	onOpenSideQuestion,
	onConfirmReset,
	onActionError,
}: BotComposerInputProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const rpc = useTabRpc();
	const activeTabId = useTabsStore(s => s.activeTabId);
	const composerFontScale = useUiStore(s => s.composerFontScale);
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const compactBotContext = useBotHostStore(s => s.compactBotContext);
	const dismissPromptSuggestion = useBotHostStore(s => s.dismissPromptSuggestion);
	const hasCompactCapability = useBotHostStore(
		s => s.hostMode === "local" || s.hostCapabilities.includes("bot-compact"),
	);
	const promptSuggestionsEnabled = useBotHostStore(s => s.workspaceSettings.promptSuggestionsEnabled !== false);
	const ghostSuggestion = useBotHostStore(s => (workspaceActive ? (s.promptSuggestionsByBot[bot.id] ?? null) : null));
	const pendingAttachments = useBotHostStore(s => s.draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS);
	const pendingOAuth = useBotHostStore(s => (workspaceActive ? s.pendingOAuth : null));
	const matchingPendingOAuth =
		pendingOAuth && (!pendingOAuth.botId || pendingOAuth.botId === bot.id) ? pendingOAuth : null;
	const activeConnectorCount = useBotHostStore(s =>
		workspaceActive && s.connectorSnapshot && s.connectorSnapshotBotId === bot.id
			? s.connectorSnapshot.connectedCount + s.connectorSnapshot.installedPluginCount
			: null,
	);
	const { draft, setDraftDebounced, setDraftImmediate, flushDraft } = useLocalDraftText(targetKey);
	composerHandleRef.current = { flushDraft, setDraftImmediate };

	const fileInputRef = useRef<HTMLInputElement>(null);
	const [connectorsOpen, setConnectorsOpen] = useState(false);
	const [slashItems, setSlashItems] = useState<BotSlashItem[]>([]);
	const [slashSelectedIdx, setSlashSelectedIdx] = useState(0);
	const [slashDismissed, setSlashDismissed] = useState(false);
	const [composing, setComposing] = useState(false);

	useEffect(() => {
		if (!workspaceActive) {
			setConnectorsOpen(false);
			setSlashDismissed(true);
		}
	}, [workspaceActive]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset composer popovers when switching bots
	useEffect(() => {
		setConnectorsOpen(false);
		setSlashDismissed(false);
	}, [bot.id]);

	const setPendingAttachments = useCallback(
		(updater: BotAttachment[] | ((prev: BotAttachment[]) => BotAttachment[])) => {
			const current = useBotHostStore.getState().draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS;
			const next = typeof updater === "function" ? updater(current) : updater;
			setTargetDraft(targetKey, { attachments: next });
		},
		[setTargetDraft, targetKey],
	);

	const submitComposer = useCallback(() => {
		const text = flushDraft();
		dismissPromptSuggestion(bot.id);
		void onSendText(text).catch(() => undefined);
	}, [bot.id, dismissPromptSuggestion, flushDraft, onSendText]);

	const { dictation, canDictate } = useBotDictation({
		rpc,
		tabId: activeTabId,
		textareaRef,
		send: text => {
			const live = flushDraft();
			dismissPromptSuggestion(bot.id);
			void onSendText(text || live).catch(() => undefined);
		},
		getDraft: () => flushDraft(),
		setDraft: setDraftImmediate,
	});

	const slashOpen =
		!connectorsOpen && !slashDismissed && draft.startsWith("/") && !draft.includes("\n") && !draft.includes(" ");
	const slashQuery = slashOpen ? draft.slice(1) : "";
	useEffect(() => {
		setSlashSelectedIdx(prev => (slashItems.length === 0 ? 0 : Math.min(prev, slashItems.length - 1)));
	}, [slashItems.length]);
	useEffect(() => {
		if (!draft.startsWith("/")) {
			setSlashDismissed(false);
		} else if (!slashDismissed && !draft.includes("\n") && !draft.includes(" ")) {
			setConnectorsOpen(false);
		}
	}, [draft, slashDismissed]);

	const handleSelectSlash = (item: BotSlashItem) => {
		setSlashDismissed(false);
		if (item.insertText) {
			const inserted = item.insertText;
			setDraftImmediate(inserted);
			requestAnimationFrame(() => {
				if (!textareaRef.current) return;
				textareaRef.current.focus();
				textareaRef.current.setSelectionRange?.(inserted.length, inserted.length);
			});
			return;
		}
		setDraftImmediate("");
		if (item.id === "btw") {
			onOpenSideQuestion?.();
		} else if (item.id === "reset") {
			onConfirmReset();
		} else if (item.id === "memory") {
			onOpenDrawer?.("memory");
		} else if (item.id === "routine") {
			onOpenDrawer?.("routines");
		} else if (item.id === "logs") {
			onOpenDrawer?.("activity", "logs");
		} else if (item.id === "stop") {
			if (activeRun) void onCancelRun(activeRun.id);
		} else if (item.id === "export") {
			window.dispatchEvent(new CustomEvent("omp:bots-export", { detail: { format: "markdown" } }));
		} else if (item.id === "compact") {
			if (hasCompactCapability && !activeThreadId) {
				void compactBotContext(bot.id).catch(err => onActionError(botErrorMessage(err)));
			} else {
				void onSendText(t("bots.slash.compactPrompt"), [], { fromComposer: false }).catch(() => undefined);
			}
		}
	};

	const activeGhostSuggestion =
		promptSuggestionsEnabled &&
		!activeThreadId &&
		!activeRun &&
		!draft &&
		!composing &&
		dictation.view === null &&
		pendingAttachments.length === 0 &&
		!slashOpen &&
		!connectorsOpen &&
		ghostSuggestion
			? ghostSuggestion
			: null;

	const acceptGhostSuggestion = useCallback(() => {
		if (!activeGhostSuggestion) return;
		const text = activeGhostSuggestion;
		dismissPromptSuggestion(bot.id);
		setDraftImmediate(text);
		requestAnimationFrame(() => {
			if (!textareaRef.current) return;
			textareaRef.current.focus();
			textareaRef.current.setSelectionRange?.(text.length, text.length);
		});
	}, [activeGhostSuggestion, bot.id, dismissPromptSuggestion, setDraftImmediate, textareaRef]);

	const hasDraftOrFiles = Boolean(draft.trim() || pendingAttachments.length > 0);

	return (
		<>
			{matchingPendingOAuth && !connectorsOpen && (
				<div className="mb-2">
					<BotConnectorOAuthBar prompt={matchingPendingOAuth} compact />
				</div>
			)}

			<div className="relative">
				<BotSlashPopover
					id="bot-slash-listbox"
					open={slashOpen}
					query={slashQuery}
					selectedIndex={slashSelectedIdx}
					scope="bot"
					botId={bot.id}
					onSelect={handleSelectSlash}
					onItemsChange={setSlashItems}
					onDismiss={() => setSlashDismissed(true)}
					onHoverIndex={setSlashSelectedIdx}
				/>
				<BotConnectorPopover open={connectorsOpen} botId={bot.id} onClose={() => setConnectorsOpen(false)} />
				<div
					className="omp-bot-composer flex flex-col"
					style={{ "--composer-font-scale": composerFontScale / 100 } as CSSProperties}
				>
					{dictation.view && (
						<div className="px-2 pt-2">
							<DictationStrip view={dictation.view} onDone={dictation.stop} onCancel={dictation.cancel} />
						</div>
					)}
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
								if (event.target.files) void onAttachFiles(event.target.files);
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
						<button
							type="button"
							data-bot-connector-trigger=""
							aria-label={t("bots.connectors.popoverTitle")}
							aria-expanded={connectorsOpen}
							title={t("bots.connectors.popoverTitle")}
							onClick={() => {
								setConnectorsOpen(prev => {
									const next = !prev;
									if (next) setSlashDismissed(true);
									return next;
								});
							}}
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
						<div className="relative flex min-w-0 flex-1 items-center">
							<textarea
								ref={textareaRef}
								rows={1}
								value={draft}
								placeholder={activeGhostSuggestion ? "" : t("bots.messagePlaceholder", { name: bot.name })}
								aria-label={t("bots.messagePlaceholder", { name: bot.name })}
								aria-expanded={slashOpen && slashItems.length > 0 ? true : undefined}
								aria-controls={slashOpen && slashItems.length > 0 ? "bot-slash-listbox" : undefined}
								aria-activedescendant={
									slashOpen && slashItems.length > 0
										? `bot-slash-listbox-option-${slashSelectedIdx}`
										: undefined
								}
								onPaste={onPaste}
								onBlur={() => {
									setComposing(false);
									flushDraft();
								}}
								onCompositionStart={() => setComposing(true)}
								onCompositionEnd={() => setComposing(false)}
								onChange={event => {
									useInputHistoryStore.getState().resetNav();
									if (event.target.value && ghostSuggestion) dismissPromptSuggestion(bot.id);
									if (slashDismissed) setSlashDismissed(false);
									setDraftDebounced(event.target.value);
								}}
								onKeyDown={event => {
									if (isImeKeyEvent(event.nativeEvent)) return;
									if (dictation.view !== null && event.key === "Enter" && !event.shiftKey) {
										event.preventDefault();
										if (dictation.view.phase === "recording") dictation.stop();
										return;
									}
									if (activeGhostSuggestion) {
										if (
											(event.key === "Tab" &&
												!event.shiftKey &&
												!event.metaKey &&
												!event.ctrlKey &&
												!event.altKey) ||
											(event.key === "ArrowRight" &&
												!event.shiftKey &&
												!event.metaKey &&
												!event.ctrlKey &&
												!event.altKey &&
												(event.currentTarget.selectionStart ?? 0) === 0)
										) {
											event.preventDefault();
											acceptGhostSuggestion();
											return;
										}
										if (event.key === "Escape") {
											event.preventDefault();
											event.stopPropagation();
											dismissPromptSuggestion(bot.id);
											return;
										}
									}
									if (slashOpen && slashItems.length > 0) {
										if (event.key === "ArrowDown") {
											event.preventDefault();
											setSlashSelectedIdx(prev => (prev + 1) % slashItems.length);
											return;
										}
										if (event.key === "ArrowUp") {
											event.preventDefault();
											setSlashSelectedIdx(prev => (prev - 1 + slashItems.length) % slashItems.length);
											return;
										}
										if (event.key === "Tab" || event.key === "Enter") {
											event.preventDefault();
											const picked = slashItems[slashSelectedIdx] ?? slashItems[0];
											if (picked) handleSelectSlash(picked);
											return;
										}
										if (event.key === "Escape") {
											event.preventDefault();
											event.stopPropagation();
											setSlashDismissed(true);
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
										const beforeCaret = el.value.slice(0, el.selectionStart ?? 0);
										if (!beforeCaret.includes("\n")) {
											const recalled = useInputHistoryStore
												.getState()
												.prev(draft, { cwd: targetKey, owner: targetKey });
											if (recalled !== undefined) {
												event.preventDefault();
												setDraftImmediate(recalled);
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
												setDraftImmediate(recalled);
											}
											return;
										}
									}
									const hasModifier = event.metaKey || event.ctrlKey || event.altKey;
									const sendPressed =
										!hasModifier &&
										(shiftEnterToSend
											? event.key === "Enter" && event.shiftKey
											: event.key === "Enter" && !event.shiftKey);
									if (sendPressed) {
										event.preventDefault();
										if (!event.repeat && !sendingRef.current) {
											submitComposer();
										}
									}
								}}
								className="omp-bot-composer-text max-h-40 min-h-[36px] w-full flex-1 resize-none bg-transparent py-[7px] pl-1 leading-[1.55] text-(--omp-text) placeholder:text-(--omp-dim) [field-sizing:content] focus:outline-none"
							/>
							{activeGhostSuggestion && (
								<div
									data-bot-ghost-suggestion=""
									className="pointer-events-none absolute inset-y-0 right-1 left-1 flex items-center justify-between gap-2 overflow-hidden"
								>
									<span className="omp-composer-prediction truncate leading-[1.55] text-(--omp-dim)/75">
										{activeGhostSuggestion}
									</span>
									<button
										type="button"
										tabIndex={-1}
										data-bot-ghost-tab=""
										title={t("bots.suggestion.tabHint")}
										onClick={acceptGhostSuggestion}
										className="pointer-events-auto shrink-0 rounded border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-1.5 py-0.5 font-mono text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:border-(--omp-accent)/50 hover:text-(--omp-text)"
									>
										Tab
									</button>
								</div>
							)}
						</div>
						{canDictate && (
							<button
								type="button"
								aria-label={t("voice.dictation.region")}
								title={t("voice.dictation.region")}
								aria-pressed={dictation.view !== null}
								onClick={dictation.toggle}
								className={`omp-bot-row omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full ${
									dictation.view !== null
										? "bg-(--omp-error-dim) text-(--omp-error)"
										: "text-(--omp-muted) hover:text-(--omp-text)"
								}`}
							>
								<Mic size={15} />
							</button>
						)}
						{activeRun && !hasDraftOrFiles ? (
							<button
								type="button"
								disabled={cancellingActiveRun}
								aria-label={t("bots.stopRun")}
								title={t("bots.stopRun")}
								onClick={() => void onCancelRun(activeRun.id)}
								className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full bg-(--omp-btn-danger-bg) text-(--omp-btn-danger-text) shadow-(--omp-shadow-sm) transition-[filter,transform] duration-150 hover:brightness-110 disabled:opacity-50"
							>
								<Square size={12} className="fill-current" />
							</button>
						) : (
							<>
								{activeRun && (
									<button
										type="button"
										disabled={cancellingActiveRun}
										aria-label={t("bots.stopRun")}
										title={t("bots.stopRun")}
										onClick={() => void onCancelRun(activeRun.id)}
										className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full border border-(--omp-error)/35 bg-(--omp-error-dim) text-(--omp-error) transition-[filter,transform] duration-150 hover:brightness-110 disabled:opacity-50"
									>
										<Square size={11} className="fill-current" />
									</button>
								)}
								<button
									type="button"
									aria-label={t("bots.send")}
									disabled={!hasDraftOrFiles || sending}
									onClick={submitComposer}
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
					<BotComposerQuickControls
						bot={bot}
						busy={Boolean(activeRun) || sending}
						hideContextRing={Boolean(activeThreadId)}
						onRequestReset={onConfirmReset}
						onOpenSideQuestion={onOpenSideQuestion ? () => onOpenSideQuestion() : undefined}
						onError={onActionError}
					/>
				</div>
			</div>
		</>
	);
});

export function BotChatPanel({
	bot,
	onOpenDrawer,
	onOpenSideQuestion,
	onInspectTeammate,
	onSelectBot,
	onSelectGroup,
}: BotChatPanelProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const workspaceActiveRef = useRef(workspaceActive);
	workspaceActiveRef.current = workspaceActive;
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const chatWidth = useUiStore(s => s.chatWidth);
	const colWidthClass = botChatWidthClass(chatWidth);
	const targetKey = `bot:${bot.id}`;
	const botThreads = useBotHostStore(s => s.threadsByBot[bot.id] ?? EMPTY_THREADS);
	const activeThreadId = useBotHostStore(s => s.activeThreadIdByBot[bot.id] ?? null);
	const activeThreadIdRef = useRef<string | null>(activeThreadId);
	activeThreadIdRef.current = activeThreadId;
	const activeThread = useMemo(
		() => (activeThreadId ? (botThreads.find(th => th.id === activeThreadId) ?? null) : null),
		[activeThreadId, botThreads],
	);
	const rawMainMessages = useBotHostStore(s => s.messages[bot.id]);
	const rawThreadMessages = useBotHostStore(s => (activeThreadId ? s.threadMessages[activeThreadId] : undefined));
	const mainMessagesLoaded = useBotHostStore(s => Boolean(s.messagesLoadedByBot[bot.id]));
	const threadMessagesLoaded = useBotHostStore(s =>
		activeThreadId ? Boolean(s.threadMessagesLoaded[activeThreadId]) : true,
	);
	const rawMessages = activeThreadId ? rawThreadMessages : rawMainMessages;
	const messagesLoaded = activeThreadId ? threadMessagesLoaded : mainMessagesLoaded;
	const hasMoreMessages = useBotHostStore(s =>
		activeThreadId ? Boolean(s.hasMoreMessagesByThread[activeThreadId]) : Boolean(s.hasMoreMessagesByBot[bot.id]),
	);
	const loadingOlder = useBotHostStore(s =>
		Boolean(s.loadingOlderByTarget[activeThreadId ? `thread:${activeThreadId}` : targetKey]),
	);
	const optimisticQueuedIds = useBotHostStore(s => s.optimisticQueuedIds);
	const messages = rawMessages ?? EMPTY_MESSAGES;
	const hasStreamingText = useBotHostStore(
		s => workspaceActive && Boolean(activeThreadId ? s.streamingByThread[activeThreadId] : s.streaming[bot.id]),
	);
	const allBotRuns = useBotHostStore(
		useShallow(s =>
			workspaceActive ? s.runs.filter((run: BotRun) => run.botId === bot.id && !run.groupId) : EMPTY_RUNS,
		),
	);
	const botRuns = useMemo(
		() => allBotRuns.filter(run => (activeThreadId ? run.threadId === activeThreadId : !run.threadId)),
		[allBotRuns, activeThreadId],
	);
	const botRunIdSet = useMemo(() => new Set(botRuns.map(run => run.id)), [botRuns]);
	const branchThreadRunIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of allBotRuns) {
			if (run.threadId) set.add(run.id);
		}
		return set;
	}, [allBotRuns]);
	const selectThread = useBotHostStore(s => s.selectThread);
	const createBranch = useBotHostStore(s => s.createBranch);
	const listArchivedThreads = useBotHostStore(s => s.listArchivedThreads);
	const renameThread = useBotHostStore(s => s.renameThread);
	const archiveThread = useBotHostStore(s => s.archiveThread);
	const unarchiveThread = useBotHostStore(s => s.unarchiveThread);
	const deleteThread = useBotHostStore(s => s.deleteThread);
	const compactBotContext = useBotHostStore(s => s.compactBotContext);
	const requestJumpToRun = useBotHostStore(s => s.requestJumpToRun);
	const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);
	const [archivedPopoverOpen, setArchivedPopoverOpen] = useState(false);
	const [archivedThreads, setArchivedThreads] = useState<BotThread[]>([]);
	const [archivedLoading, setArchivedLoading] = useState(false);
	const [restoringThreadId, setRestoringThreadId] = useState<string | null>(null);
	const archivedReqIdRef = useRef(0);
	const archivedPopoverRef = useRef<HTMLDivElement>(null);
	const approvals = useBotHostStore(
		useShallow(s =>
			workspaceActive
				? s.approvals.filter((item: BotApproval) => item.state === "pending" && !item.groupId)
				: EMPTY_APPROVALS,
		),
	);
	const botScopedApprovalsAll = useBotHostStore(
		useShallow(s =>
			workspaceActive
				? s.approvals.filter((item: BotApproval) => item.botId === bot.id && !item.groupId)
				: EMPTY_APPROVALS,
		),
	);
	const botRawProposals = useBotHostStore(
		useShallow(s =>
			workspaceActive && !activeThreadId
				? s.routineProposals.filter((p: BotRoutineProposal) => bot.isMain || p.botId === bot.id)
				: EMPTY_PROPOSALS,
		),
	);
	const botBriefings = useBotHostStore(
		useShallow(s =>
			workspaceActive && !activeThreadId
				? s.briefings.filter((b: BotBriefing) => b.tier !== "silent_log" && (bot.isMain || b.botId === bot.id))
				: EMPTY_BRIEFINGS,
		),
	);
	const botDeferredApprovalsAll = useBotHostStore(
		useShallow(s =>
			workspaceActive && !activeThreadId
				? s.deferredApprovals.filter((a: BotDeferredApproval) => bot.isMain || a.botId === bot.id)
				: EMPTY_DEFERRED_APPROVALS,
		),
	);
	const botHumanRequestsAll = useBotHostStore(
		useShallow(s =>
			workspaceActive && !activeThreadId
				? s.humanRequests.filter((r: BotHumanRequest) => bot.isMain || r.botId === bot.id)
				: EMPTY_HUMAN_REQUESTS,
		),
	);
	const pendingDeferredApprovals = useMemo(
		() => (!activeThreadId ? botDeferredApprovalsAll.filter(a => a.status === "pending") : EMPTY_DEFERRED_APPROVALS),
		[activeThreadId, botDeferredApprovalsAll],
	);
	const pendingHumanRequests = useMemo(
		() => (!activeThreadId ? botHumanRequestsAll.filter(r => r.status === "pending") : EMPTY_HUMAN_REQUESTS),
		[activeThreadId, botHumanRequestsAll],
	);
	const seenPendingExecIdsRef = useRef<Set<string>>(new Set());
	const seenPendingApprovalIdsRef = useRef<Set<string>>(new Set());
	const seenPendingProposalIdsRef = useRef<Set<string>>(new Set());
	const settledDeferredApprovals = useMemo(
		() =>
			!activeThreadId
				? botDeferredApprovalsAll.filter(
						a => a.status !== "pending" && seenPendingExecIdsRef.current.has(`def:${a.id}`),
					)
				: EMPTY_DEFERRED_APPROVALS,
		[activeThreadId, botDeferredApprovalsAll],
	);
	const settledHumanRequests = useMemo(
		() =>
			!activeThreadId
				? botHumanRequestsAll.filter(r => r.status !== "pending" && seenPendingExecIdsRef.current.has(`hr:${r.id}`))
				: EMPTY_HUMAN_REQUESTS,
		[activeThreadId, botHumanRequestsAll],
	);
	const botGroupSessions = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive || activeThreadId) return EMPTY_GROUP_SESSIONS;
			return s.groupSessions.filter((gs: BotGroupSession) => {
				if (gs.initiatedByBotId !== bot.id || !gs.originRunId) return false;
				const originRun = s.runs.find((r: BotRun) => r.id === gs.originRunId);
				if (originRun) {
					if (originRun.groupId) return false;
					if (isSilentBackgroundBotRun(originRun, s.routines)) return false;
				}
				return true;
			});
		}),
	);
	const sessionGroupIds = useMemo(() => [...new Set(botGroupSessions.map(gs => gs.groupId))], [botGroupSessions]);
	const sessionGroupMessagesById = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive || sessionGroupIds.length === 0) return EMPTY_GROUP_MESSAGES_BY_ID;
			const picked: Record<string, BotGroupMessage[]> = {};
			for (const gid of sessionGroupIds) {
				const list = s.groupMessages[gid];
				if (list && list.length > 0) picked[gid] = list;
			}
			return picked;
		}),
	);
	const bots = useBotHostStore(s => s.bots);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const rawDelegations = useBotHostStore(s =>
		workspaceActive && s.displayPrefs.delegationDisplay !== "hidden" ? s.delegations : EMPTY_DELEGATIONS,
	);
	const routines = useBotHostStore(s => (workspaceActive ? s.routines : EMPTY_ROUTINES));
	const silentBotRunIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of allBotRuns) {
			if (isSilentBackgroundBotRun(run, routines)) set.add(run.id);
		}
		return set;
	}, [allBotRuns, routines]);
	const dmRunIds = useMemo(() => new Set(allBotRuns.map(run => run.id)), [allBotRuns]);
	const botDelegations = useMemo(
		() =>
			collectBotDelegations(
				rawDelegations,
				bot.id,
				silentBotRunIds,
				{
					activeThreadId,
					activeThreadRunIds: botRunIdSet,
					branchThreadRunIds,
				},
				dmRunIds,
			),
		[rawDelegations, bot.id, silentBotRunIds, activeThreadId, botRunIdSet, branchThreadRunIds, dmRunIds],
	);
	const computer = useBotHostStore(s => s.computers[bot.id]);
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isDockerHost = hostMode === "local-docker" || (hostMode === "remote" && !isNativeRemote);
	const connected = useBotHostStore(s => s.connected);
	const connecting = useBotHostStore(s => s.connecting);
	const connectionState = useBotHostStore(s => s.connectionState);
	const restoreAttempted = useBotHostStore(s => s.restoreAttempted);
	const hostError = useBotHostStore(s => s.error);
	const canAwaitInitialMessages =
		connected ||
		connectionState === "connected" ||
		connecting ||
		connectionState === "connecting" ||
		(hostMode === "local" &&
			!restoreAttempted &&
			hostError === null &&
			typeof window !== "undefined" &&
			Boolean(window.omp?.bots));
	const awaitingInitialMessages = !messagesLoaded && canAwaitInitialMessages;
	const dismissedFailedRunIds = useBotHostStore(s => s.dismissedFailedRunIds);
	const unreadDividerMessageId = useBotHostStore(s =>
		activeThreadId ? undefined : s.unreadDividerMessageIdByTarget[targetKey],
	);
	const jumpToRunRequest = useBotHostStore(s => s.jumpToRunRequest);
	const sendMessage = useBotHostStore(s => s.sendMessage);
	const deleteMessage = useBotHostStore(s => s.deleteMessage);
	const loadOlderMessages = useBotHostStore(s => s.loadOlderMessages);
	const loadGroupMessages = useBotHostStore(s => s.loadGroupMessages);
	const answerViewCard = useBotHostStore(s => s.answerViewCard);
	const runRoutine = useBotHostStore(s => s.runRoutine);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const steerActiveRun = useBotHostStore(s => s.steerActiveRun);
	const editQueuedRun = useBotHostStore(s => s.editQueuedRun);
	const reorderQueuedRuns = useBotHostStore(s => s.reorderQueuedRuns);
	const forkQueuedRunToBranch = useBotHostStore(s => s.forkQueuedRunToBranch);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const answerDelegation = useBotHostStore(s => s.answerDelegation);
	const cancelGroupSession = useBotHostStore(s => s.cancelGroupSession);
	const pauseGroupSession = useBotHostStore(s => s.pauseGroupSession);
	const resumeGroupSession = useBotHostStore(s => s.resumeGroupSession);
	const extendGroupSession = useBotHostStore(s => s.extendGroupSession);
	const setActiveBotId = useBotHostStore(s => s.setActiveBotId);
	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const clearTargetDraft = useBotHostStore(s => s.clearTargetDraft);
	const lateConfirmedSend = useBotHostStore(s => s.lateConfirmedSendsByTarget[targetKey]);
	const ackLateConfirmedSend = useBotHostStore(s => s.ackLateConfirmedSend);
	const dismissFailedRun = useBotHostStore(s => s.dismissFailedRun);
	const clearUnreadDivider = useBotHostStore(s => s.clearUnreadDivider);
	const clearJumpToRun = useBotHostStore(s => s.clearJumpToRun);
	const resetBotSession = useBotHostStore(s => s.resetBotSession);
	const startBot = useBotHostStore(s => s.startBot);
	const takeover = useBotHostStore(s => s.takeover);
	const release = useBotHostStore(s => s.release);
	const markBriefingRead = useBotHostStore(s => s.markBriefingRead);
	const recordBriefingSignal = useBotHostStore(s => s.recordBriefingSignal);

	const composerHandleRef = useRef<LocalDraftComposerHandle | null>(null);
	const setDraft = useCallback(
		(next: string) => {
			if (composerHandleRef.current) {
				composerHandleRef.current.setDraftImmediate(next);
			} else {
				setTargetDraft(targetKey, { text: next });
			}
		},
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
	const sendingRef = useRef(false);
	const mountedRef = useRef(true);
	const dragDepthRef = useRef(0);
	const [actionError, setActionError] = useState<string | null>(null);
	const lastSendErrorRef = useRef<string | null>(null);
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [isNearBottom, setIsNearBottom] = useState(true);
	const [windowFocused, setWindowFocused] = useState(isDocumentWindowFocused);
	const windowFocusedRef = useRef(windowFocused);
	windowFocusedRef.current = windowFocused;
	const [unseenBelowCount, setUnseenBelowCount] = useState(0);
	const autoMarkedBriefingIdsRef = useRef<Set<string>>(new Set());
	const [renderedWindowCount, setRenderedWindowCount] = useState(INITIAL_TIMELINE_WINDOW);
	const pendingWindowScrollAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
	const [transcriptFilter, setTranscriptFilter] = useState<"all" | "chat" | "routines">("all");
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [resolvingApprovals, setResolvingApprovals] = useState<Record<string, boolean>>({});
	const resolvingApprovalsRef = useRef<Set<string>>(new Set());
	const [cancellingRunIds, setCancellingRunIds] = useState<Record<string, boolean>>({});
	const cancellingRunIdsRef = useRef<Set<string>>(new Set());
	const [busyQueuedRunIds, setBusyQueuedRunIds] = useState<Record<string, boolean>>({});
	const busyQueuedRunIdsRef = useRef<Set<string>>(new Set());
	const [reorderingQueue, setReorderingQueue] = useState(false);
	const reorderingQueueRef = useRef(false);
	const [draggingQueuedRunId, setDraggingQueuedRunId] = useState<string | null>(null);
	const [dragOverQueuedRunId, setDragOverQueuedRunId] = useState<string | null>(null);
	const draggingQueuedRunIdRef = useRef<string | null>(null);
	const [editingQueuedRunId, setEditingQueuedRunId] = useState<string | null>(null);
	const [editingQueuedDraft, setEditingQueuedDraft] = useState("");
	const [expandedHandoffs, setExpandedHandoffs] = useState<Record<string, boolean>>({});
	const [dismissedReceipts, setDismissedReceipts] = useState<Record<string, boolean>>({});
	const [confirmResetOpen, setConfirmResetOpen] = useState(false);
	const [resettingSession, setResettingSession] = useState(false);
	const resettingSessionRef = useRef(false);
	const [startingBot, setStartingBot] = useState(false);
	const startingBotRef = useRef(false);
	const [archivedJumpBanner, setArchivedJumpBanner] = useState<{
		threadId: string;
		title: string | null;
		runId: string | null;
		messageId: string | null;
	} | null>(null);
	const [unarchivingJump, setUnarchivingJump] = useState(false);
	const [deleteMessageTargetId, setDeleteMessageTargetId] = useState<string | null>(null);
	const [deletingMessage, setDeletingMessage] = useState(false);
	const deletingMessageRef = useRef(false);
	const [editForkOrigin, setEditForkOrigin] = useState<{
		branchBeforeMessageId: string;
		editingMessageId: string;
	} | null>(null);
	const [controlBusy, setControlBusy] = useState(false);
	const controlBusyRef = useRef(false);
	const [findOpen, setFindOpen] = useState(false);
	const [findFocusNonce, setFindFocusNonce] = useState(0);
	const [findScrollNonce, setFindScrollNonce] = useState(0);
	const [findQuery, setFindQuery] = useState("");
	const [activeFindIdx, setActiveFindIdx] = useState(0);
	const [pendingJumpTarget, setPendingJumpTarget] = useState<{
		runId: string | null;
		messageId: string | null;
		tick?: number;
	} | null>(null);
	const jumpPagesLoadedRef = useRef(0);
	const jumpAutoPagingRef = useRef(false);
	const jumpPageReqRef = useRef(0);
	const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
	const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
	const [emptyAvatarHovered, setEmptyAvatarHovered] = useState(false);

	useEffect(() => {
		if (!targetKey) return;
		void useInputHistoryStore.getState().hydrate();
		useInputHistoryStore.getState().resetNav();
		return () => useInputHistoryStore.getState().resetNav();
	}, [targetKey]);

	const activeRun = useMemo(
		() => botRuns.find(run => run.state === "running" && !isSilentBackgroundBotRun(run, routines)) ?? null,
		[botRuns, routines],
	);
	const queuedRuns = useMemo(
		() =>
			botRuns
				.filter(run => run.state === "queued" && !isSilentBackgroundBotRun(run, routines))
				.sort(
					(a, b) =>
						(a.queueOrder ?? Number.MAX_SAFE_INTEGER) - (b.queueOrder ?? Number.MAX_SAFE_INTEGER) ||
						a.createdAt - b.createdAt,
				),
		[botRuns, routines],
	);
	// When no foreground run is active (e.g. a silent background track holds the bot lock),
	// promote the first queued foreground run into the live slot so the user's message renders normally with a Stop button.
	const effectiveActiveRun = activeRun ?? (queuedRuns.length > 0 ? queuedRuns[0]! : null);
	const waitingQueuedRuns = useMemo(
		() =>
			(activeRun ? queuedRuns : queuedRuns.slice(1)).filter(
				run => run.source !== "handoff" && run.source !== "routine" && run.source !== "manual",
			),
		[activeRun, queuedRuns],
	);
	const activeRunId = effectiveActiveRun?.id ?? null;
	const toolSteps = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive) return EMPTY_TOOL_STEPS_MAP;
			const showAll = s.displayPrefs.showToolSteps;
			let hasAny = false;
			const picked: Record<string, BotToolStep[]> = {};
			for (const [runId, steps] of Object.entries(s.toolSteps)) {
				if (runId === activeRunId || silentBotRunIds.has(runId) || steps.length === 0) continue;
				const first = steps[0]!;
				if (first.botId !== bot.id || first.groupId) continue;
				if (activeThreadId ? first.threadId !== activeThreadId : Boolean(first.threadId)) continue;
				if (showAll || steps.some(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME)) {
					picked[runId] = steps;
					hasAny = true;
				}
			}
			return hasAny ? picked : EMPTY_TOOL_STEPS_MAP;
		}),
	);
	const queuedRunIdSet = useMemo(() => new Set(waitingQueuedRuns.map(run => run.id)), [waitingQueuedRuns]);

	const cleanedMessages = useMemo(() => messages.filter(m => !isHiddenBotStubMessage(m)), [messages]);
	const optimisticQueuedMessages = useMemo(
		() => cleanedMessages.filter(m => Boolean(optimisticQueuedIds[m.id])),
		[cleanedMessages, optimisticQueuedIds],
	);
	const queuedUserMessages = useMemo(
		() => [
			...waitingQueuedRuns
				.filter(run => run.trigger === "message" && !run.routineId)
				.map(run => ({
					key: `queued-${run.id}`,
					run,
					message: cleanedMessages.find(m => m.role === "user" && m.runId === run.id) ?? null,
				}))
				.filter(entry => !messagesLoaded || entry.message !== null),
			...optimisticQueuedMessages.map(message => ({
				key: `queued-opt-${message.id}`,
				run: null as BotRun | null,
				message,
			})),
		],
		[waitingQueuedRuns, cleanedMessages, messagesLoaded, optimisticQueuedMessages],
	);
	const nonQueuedMessages = useMemo(
		() =>
			cleanedMessages.filter(
				m => !optimisticQueuedIds[m.id] && !(m.role === "user" && m.runId && queuedRunIdSet.has(m.runId)),
			),
		[cleanedMessages, queuedRunIdSet, optimisticQueuedIds],
	);
	const hasRoutineMessages = useMemo(() => nonQueuedMessages.some(m => m.source === "routine"), [nonQueuedMessages]);
	const effectiveTranscriptFilter = hasRoutineMessages ? transcriptFilter : "all";
	const visibleMessages = useMemo(() => {
		if (effectiveTranscriptFilter === "all") return nonQueuedMessages;
		if (effectiveTranscriptFilter === "routines") return nonQueuedMessages.filter(m => m.source === "routine");
		return nonQueuedMessages.filter(m => m.source !== "routine");
	}, [nonQueuedMessages, effectiveTranscriptFilter]);

	const conversationAnchors = useMemo(
		() => buildBotConversationAnchors(visibleMessages, silentBotRunIds),
		[visibleMessages, silentBotRunIds],
	);
	const [activeAnchorIndex, setActiveAnchorIndex] = useState(0);
	useEffect(() => {
		if (conversationAnchors.length === 0) {
			setActiveAnchorIndex(0);
		} else if (pinnedToBottomRef.current) {
			setActiveAnchorIndex(conversationAnchors.length - 1);
		} else {
			setActiveAnchorIndex(prev => Math.min(prev, conversationAnchors.length - 1));
		}
	}, [conversationAnchors.length]);

	const handleNavigateAnchor = useCallback(
		(rowIndex: number) => {
			const idx = conversationAnchors.findIndex(a => a.rowIndex === rowIndex);
			if (idx === -1) return;
			const anchor = conversationAnchors[idx]!;
			setActiveAnchorIndex(idx);
			if (!anchor.entryId) return;
			pinnedToBottomRef.current = false;
			jumpSuppressAutoPinUntilRef.current = Date.now() + 650;
			setPendingJumpTarget({ runId: null, messageId: anchor.entryId });
		},
		[conversationAnchors],
	);

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const savedScrollTopRef = useRef<number | null>(null);
	const prevWorkspaceActiveRef = useRef(workspaceActive);
	const transcriptContentRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const seenTimelineIdsRef = useRef<Set<string>>(new Set());
	const hydratedRef = useRef(false);
	const recentLiveRunIdsRef = useRef<Set<string>>(new Set());

	const latestSettledRun = useMemo(() => {
		const sorted = botRuns
			.filter(
				run =>
					run.state !== "skipped_overlap" &&
					run.state !== "queued" &&
					run.state !== "running" &&
					!isSilentBackgroundFailureRun(run, routines),
			)
			.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
		return sorted[0] ?? null;
	}, [botRuns, routines]);
	const latestFailedRun = useMemo(() => {
		const latest = latestSettledRun;
		if (latest?.state !== "failed" || !latest.error || dismissedFailedRunIds[latest.id]) return null;
		const failedAt = latest.endedAt ?? latest.createdAt;
		let lastAssistant: BotMessage | undefined;
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const m = messages[i];
			if (m && m.role === "assistant" && m.runId !== latest.id) {
				lastAssistant = m;
				break;
			}
		}
		if (lastAssistant && lastAssistant.createdAt > failedAt) return null;
		return latest;
	}, [latestSettledRun, dismissedFailedRunIds, messages]);
	const latestCancelledRun = useMemo(() => {
		const latest = latestSettledRun;
		if (
			latest?.state !== "cancelled" ||
			latest.error === "Forked to branch thread" ||
			latest.error === "Steered into active run" ||
			dismissedFailedRunIds[latest.id]
		) {
			return null;
		}
		const endedAt = latest.endedAt ?? latest.createdAt;
		let lastAssistant: BotMessage | undefined;
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const m = messages[i];
			if (m && m.role === "assistant" && m.runId !== latest.id) {
				lastAssistant = m;
				break;
			}
		}
		if (lastAssistant && lastAssistant.createdAt > endedAt) return null;
		return latest;
	}, [latestSettledRun, dismissedFailedRunIds, messages]);

	const threadScopedApprovals = useMemo(
		() =>
			botScopedApprovalsAll.filter((item: BotApproval) => {
				if (activeThreadId !== null) return botRunIdSet.has(item.runId);
				return !branchThreadRunIds.has(item.runId);
			}),
		[botScopedApprovalsAll, activeThreadId, botRunIdSet, branchThreadRunIds],
	);
	const pendingApprovals = useMemo(
		() => threadScopedApprovals.filter(item => item.state === "pending"),
		[threadScopedApprovals],
	);
	const displayedApprovals = useMemo(
		() =>
			threadScopedApprovals.filter(
				item => item.state === "pending" || seenPendingApprovalIdsRef.current.has(item.id),
			),
		[threadScopedApprovals],
	);
	const pendingManualProposals = useMemo(() => botRawProposals.filter(p => p.state === "pending"), [botRawProposals]);
	const botProposals = useMemo(() => {
		const cutoff = Date.now() - AUTO_RECEIPT_WINDOW_MS;
		const visible: BotRoutineProposal[] = [];
		let latestAuto: BotRoutineProposal | null = null;
		let latestAutoAt = -1;
		for (const p of botRawProposals) {
			if (p.state === "pending") {
				visible.push(p);
				continue;
			}
			// Collapse recently settled manual proposals into their compact 1-line settled pill instead of unmounting.
			if (!p.autoApplied && seenPendingProposalIdsRef.current.has(p.id)) {
				visible.push(p);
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
		return latestAuto ? [...visible, latestAuto] : visible;
	}, [botRawProposals]);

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

	const hasActiveRunSteps = useBotHostStore(s =>
		Boolean(workspaceActive && effectiveActiveRun && (s.toolSteps[effectiveActiveRun.id]?.length ?? 0) > 0),
	);
	const { firstAssistantMsgIdByRun, lastAssistantMsgIdByRun } = useMemo(() => {
		const first = new Map<string, string>();
		const last = new Map<string, string>();
		for (const msg of visibleMessages) {
			if (msg.role === "assistant" && msg.runId) {
				if (!first.has(msg.runId)) first.set(msg.runId, msg.id);
				last.set(msg.runId, msg.id);
			}
		}
		return { firstAssistantMsgIdByRun: first, lastAssistantMsgIdByRun: last };
	}, [visibleMessages]);
	const visibleStepsByRun = useMemo(() => {
		if (displayPrefs.showToolSteps) return toolSteps;
		const filtered: Record<string, BotToolStep[]> = {};
		for (const [runId, steps] of Object.entries(toolSteps)) {
			const advisorOnly = steps.filter(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME);
			if (advisorOnly.length > 0) filtered[runId] = advisorOnly;
		}
		return filtered;
	}, [toolSteps, displayPrefs.showToolSteps]);
	const visibleBotGroupSessions = useMemo(() => {
		if (botGroupSessions.length === 0) return EMPTY_GROUP_SESSIONS;
		const loadedMessageRunIds = new Set<string>();
		const routineMsgRunIds = new Set<string>();
		let oldestLoadedMsgTs: number | null = null;
		for (const msg of nonQueuedMessages) {
			if (msg.runId) {
				loadedMessageRunIds.add(msg.runId);
				if (msg.source === "routine") routineMsgRunIds.add(msg.runId);
			}
			if (!msg.id.startsWith("optimistic:") && (oldestLoadedMsgTs === null || msg.createdAt < oldestLoadedMsgTs)) {
				oldestLoadedMsgTs = msg.createdAt;
			}
		}
		const botRunById = new Map<string, BotRun>();
		for (const run of botRuns) botRunById.set(run.id, run);

		const filtered: BotGroupSession[] = [];
		for (const gs of botGroupSessions) {
			if (gs.originRunId && silentBotRunIds.has(gs.originRunId)) continue;
			const isRunning = gs.status === "running" || gs.status === "paused";
			if (!isRunning) {
				// Prevent stale historical sessions from resurfacing as ghost cards after /reset.
				if (nonQueuedMessages.length === 0) continue;
				const matchesLoadedMessage = Boolean(gs.originRunId && loadedMessageRunIds.has(gs.originRunId));
				const withinLoadedWindow = oldestLoadedMsgTs !== null && gs.startedAt >= oldestLoadedMsgTs;
				if (!matchesLoadedMessage && !withinLoadedWindow) continue;
			}
			const isRoutineSession = Boolean(
				gs.originRunId && (botRunById.get(gs.originRunId)?.routineId || routineMsgRunIds.has(gs.originRunId)),
			);
			if (effectiveTranscriptFilter === "routines" && !isRoutineSession) continue;
			if (effectiveTranscriptFilter === "chat" && isRoutineSession) continue;
			filtered.push(gs);
		}
		filtered.sort((a, b) => (a.startedAt !== b.startedAt ? a.startedAt - b.startedAt : a.id.localeCompare(b.id)));
		return filtered;
	}, [botGroupSessions, nonQueuedMessages, botRuns, silentBotRunIds, effectiveTranscriptFilter]);

	const timelineItems = useMemo(() => {
		type RawTimelineItem =
			| { kind: "message"; id: string; message: BotMessage }
			| { kind: "delegation"; id: string; delegation: BotDelegation }
			| { kind: "briefing"; id: string; createdAt: number; briefing: BotBriefing }
			| { kind: "group-session"; id: string; session: BotGroupSession };
		type TimelineItem = RawTimelineItem | { kind: "delegation-chain"; id: string; delegations: BotDelegation[] };
		const itemTimestamp = (item: RawTimelineItem): number =>
			item.kind === "message"
				? item.message.createdAt
				: item.kind === "delegation"
					? item.delegation.createdAt
					: item.kind === "group-session"
						? item.session.startedAt
						: item.createdAt;
		// Preserve backend run-grouped message ordering as the timeline spine,
		// interleaving delegations, proactive briefings, and war-room sessions chronologically.
		const raw: RawTimelineItem[] = visibleMessages.map(message => ({
			kind: "message",
			id: `msg:${message.id}`,
			message,
		}));
		if (
			displayPrefs.delegationDisplay !== "hidden" &&
			effectiveTranscriptFilter !== "routines" &&
			botDelegations.length > 0
		) {
			const sortedDelegations = [...botDelegations].sort((a, b) => {
				if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
				if (b.parentWorkRef === a.workRef) return -1;
				if (a.parentWorkRef === b.workRef) return 1;
				return 0;
			});
			for (const delegation of sortedDelegations) {
				const entry: RawTimelineItem = { kind: "delegation", id: `del:${delegation.id}`, delegation };
				let insertAt = -1;
				if (delegation.parentWorkRef) {
					const parentRef = delegation.parentWorkRef;
					const chainRefs = new Set<string>([parentRef]);
					let lastChainIdx = -1;
					for (let i = 0; i < raw.length; i += 1) {
						const existing = raw[i];
						if (existing?.kind !== "delegation") continue;
						if (
							existing.delegation.workRef === parentRef ||
							(existing.delegation.parentWorkRef && chainRefs.has(existing.delegation.parentWorkRef))
						) {
							chainRefs.add(existing.delegation.workRef);
							lastChainIdx = i;
						}
					}
					if (lastChainIdx >= 0) insertAt = lastChainIdx + 1;
				}
				if (insertAt === -1 && delegation.supersedesWorkRef) {
					const supersededRef = delegation.supersedesWorkRef;
					let lastMatchIdx = -1;
					for (let i = 0; i < raw.length; i += 1) {
						const existing = raw[i];
						if (existing?.kind !== "delegation") continue;
						if (
							existing.delegation.workRef === supersededRef ||
							existing.delegation.supersedesWorkRef === supersededRef
						) {
							lastMatchIdx = i;
						}
					}
					if (lastMatchIdx >= 0) insertAt = lastMatchIdx + 1;
				}
				if (insertAt === -1 && delegation.swarmBatchId) {
					const batchId = delegation.swarmBatchId;
					let lastBatchIdx = -1;
					for (let i = 0; i < raw.length; i += 1) {
						const existing = raw[i];
						if (existing?.kind === "delegation" && existing.delegation.swarmBatchId === batchId) {
							lastBatchIdx = i;
						}
					}
					if (lastBatchIdx >= 0) insertAt = lastBatchIdx + 1;
				}
				if (insertAt === -1) {
					for (let i = raw.length - 1; i >= 0; i -= 1) {
						const existing = raw[i];
						if (!existing) continue;
						if (existing.kind === "message" && existing.message.id.startsWith("optimistic:")) continue;
						if (itemTimestamp(existing) <= delegation.createdAt) {
							insertAt = i + 1;
							break;
						}
					}
				}
				if (insertAt === -1) {
					const firstNonOptimistic = raw.findIndex(
						existing => existing.kind === "message" && !existing.message.id.startsWith("optimistic:"),
					);
					insertAt = firstNonOptimistic === -1 ? 0 : firstNonOptimistic;
				}
				raw.splice(insertAt, 0, entry);
			}
		}
		if (
			(effectiveTranscriptFilter === "all" || effectiveTranscriptFilter === "routines") &&
			botBriefings.length > 0
		) {
			const sortedBriefings = [...botBriefings].sort((a, b) => a.createdAt - b.createdAt);
			for (const briefing of sortedBriefings) {
				const entry: RawTimelineItem = {
					kind: "briefing",
					id: `briefing:${briefing.id}`,
					createdAt: briefing.createdAt,
					briefing,
				};
				let insertAt = -1;
				for (let i = raw.length - 1; i >= 0; i -= 1) {
					const existing = raw[i];
					if (!existing) continue;
					if (existing.kind === "message" && existing.message.id.startsWith("optimistic:")) continue;
					if (itemTimestamp(existing) <= briefing.createdAt) {
						insertAt = i + 1;
						break;
					}
				}
				if (insertAt === -1) {
					const firstNonOptimistic = raw.findIndex(
						existing => existing.kind === "message" && !existing.message.id.startsWith("optimistic:"),
					);
					insertAt = firstNonOptimistic === -1 ? 0 : firstNonOptimistic;
				}
				raw.splice(insertAt, 0, entry);
			}
		}
		if (visibleBotGroupSessions.length > 0) {
			for (const session of visibleBotGroupSessions) {
				const entry: RawTimelineItem = {
					kind: "group-session",
					id: `gs:${session.id}`,
					session,
				};
				let insertAt = -1;
				if (session.originRunId) {
					// Anchor before the FIRST assistant message for originRunId, keeping chronological order
					// relative to delegations and earlier sessions of the same run.
					let firstAssistantIdx = -1;
					let userIdx = -1;
					for (let i = 0; i < raw.length; i += 1) {
						const existing = raw[i];
						if (existing?.kind !== "message" || existing.message.runId !== session.originRunId) continue;
						if (existing.message.role === "user") {
							userIdx = i;
						} else if (existing.message.role === "assistant" && firstAssistantIdx === -1) {
							firstAssistantIdx = i;
						}
					}
					if (firstAssistantIdx !== -1) {
						const floorIdx = userIdx !== -1 && userIdx < firstAssistantIdx ? userIdx + 1 : 0;
						insertAt = firstAssistantIdx;
						while (insertAt > floorIdx) {
							const prev = raw[insertAt - 1];
							if (!prev || (prev.kind !== "delegation" && prev.kind !== "group-session")) break;
							if (itemTimestamp(prev) > session.startedAt) {
								insertAt -= 1;
							} else {
								break;
							}
						}
					} else if (userIdx !== -1) {
						// Active run or failed run with no assistant message: preserve chronological order after user msg.
						insertAt = userIdx + 1;
						while (insertAt < raw.length) {
							const next = raw[insertAt];
							if (!next || next.kind === "message") break;
							if (itemTimestamp(next) <= session.startedAt) {
								insertAt += 1;
							} else {
								break;
							}
						}
					}
				}
				if (insertAt === -1) {
					for (let i = raw.length - 1; i >= 0; i -= 1) {
						const existing = raw[i];
						if (!existing) continue;
						if (existing.kind === "message" && existing.message.id.startsWith("optimistic:")) continue;
						if (itemTimestamp(existing) <= session.startedAt) {
							insertAt = i + 1;
							break;
						}
					}
				}
				if (insertAt === -1) {
					const firstNonOptimistic = raw.findIndex(
						existing => existing.kind === "message" && !existing.message.id.startsWith("optimistic:"),
					);
					insertAt = firstNonOptimistic === -1 ? raw.length : firstNonOptimistic;
				}
				raw.splice(insertAt, 0, entry);
			}
		}
		const items: TimelineItem[] = [];
		let idx = 0;
		while (idx < raw.length) {
			const cur = raw[idx]!;
			if (cur.kind !== "delegation") {
				items.push(cur);
				idx += 1;
				continue;
			}
			const runGroup: BotDelegation[] = [cur.delegation];
			const groupRefs = new Set<string>([cur.delegation.workRef]);
			const groupBatchIds = new Set<string>(cur.delegation.swarmBatchId ? [cur.delegation.swarmBatchId] : []);
			const groupSupersededRefs = new Set<string>(
				cur.delegation.supersedesWorkRef ? [cur.delegation.supersedesWorkRef] : [],
			);
			const curRunId = cur.delegation.fromRunId ?? null;
			const curFromBotId = cur.delegation.fromBotId;
			let j = idx + 1;
			while (j < raw.length && raw[j]?.kind === "delegation") {
				const nextDel = (raw[j] as { kind: "delegation"; delegation: BotDelegation }).delegation;
				const isChild = Boolean(nextDel.parentWorkRef && groupRefs.has(nextDel.parentWorkRef));
				const sameRun = Boolean(curRunId && nextDel.fromRunId && nextDel.fromRunId === curRunId);
				const sameBatch = Boolean(nextDel.swarmBatchId && groupBatchIds.has(nextDel.swarmBatchId));
				const isSupersedesLink = Boolean(
					(nextDel.supersedesWorkRef && groupRefs.has(nextDel.supersedesWorkRef)) ||
						groupSupersededRefs.has(nextDel.workRef),
				);
				const sameLegacyBot = !curRunId && !nextDel.fromRunId && nextDel.fromBotId === curFromBotId;
				if (!isChild && !sameRun && !sameBatch && !isSupersedesLink && !sameLegacyBot) break;
				runGroup.push(nextDel);
				groupRefs.add(nextDel.workRef);
				if (nextDel.swarmBatchId) groupBatchIds.add(nextDel.swarmBatchId);
				if (nextDel.supersedesWorkRef) groupSupersededRefs.add(nextDel.supersedesWorkRef);
				j += 1;
			}
			if (runGroup.length >= 2) {
				items.push({
					kind: "delegation-chain",
					id: `chain:${runGroup.map(d => d.id).join(",")}`,
					delegations: runGroup,
				});
			} else {
				items.push(cur);
			}
			idx = j;
		}
		return items;
	}, [
		visibleMessages,
		botDelegations,
		botBriefings,
		visibleBotGroupSessions,
		displayPrefs.delegationDisplay,
		effectiveTranscriptFilter,
	]);
	const timelineEntries = useMemo(() => {
		let maxTimelineTs = 0;
		return timelineItems.map((item, index) => {
			const prevItem = index > 0 ? timelineItems[index - 1] : null;
			const rawTs =
				item.kind === "delegation"
					? item.delegation.createdAt
					: item.kind === "delegation-chain"
						? (item.delegations[0]?.createdAt ?? maxTimelineTs)
						: item.kind === "briefing"
							? item.createdAt
							: item.kind === "group-session"
								? item.session.startedAt
								: item.message.createdAt;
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

	const isWorking = Boolean(effectiveActiveRun) || bot.status === "provisioning";
	const rawShowLiveTurn = isWorking || hasStreamingText || hasActiveRunSteps;
	const activeRunIsRoutine = Boolean(effectiveActiveRun?.routineId);
	const showLiveTurn =
		rawShowLiveTurn &&
		(effectiveTranscriptFilter === "all" ||
			(effectiveTranscriptFilter === "routines" ? activeRunIsRoutine : !activeRunIsRoutine));
	const visibleQueuedUserMessages = useMemo(
		() => (effectiveTranscriptFilter === "routines" ? [] : queuedUserMessages),
		[queuedUserMessages, effectiveTranscriptFilter],
	);
	const visibleFailedRun =
		latestFailedRun &&
		(effectiveTranscriptFilter === "all" ||
			(effectiveTranscriptFilter === "routines" ? Boolean(latestFailedRun.routineId) : !latestFailedRun.routineId))
			? latestFailedRun
			: null;
	const visibleCancelledRun =
		latestCancelledRun &&
		(effectiveTranscriptFilter === "all" ||
			(effectiveTranscriptFilter === "routines"
				? Boolean(latestCancelledRun.routineId)
				: !latestCancelledRun.routineId))
			? latestCancelledRun
			: null;

	if (effectiveActiveRun?.id) {
		recentLiveRunIdsRef.current.add(effectiveActiveRun.id);
	}
	const shouldAnimateNew = hydratedRef.current;
	const retryTargetRun = visibleFailedRun ?? visibleCancelledRun;
	const retryableUserMessage = useMemo(() => {
		if (retryTargetRun?.trigger !== "message") return null;
		for (let i = cleanedMessages.length - 1; i >= 0; i -= 1) {
			const msg = cleanedMessages[i];
			if (
				msg &&
				msg.role === "user" &&
				msg.runId === retryTargetRun.id &&
				(msg.content.trim() || (msg.attachments && msg.attachments.length > 0))
			) {
				return msg;
			}
		}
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
	const isRetryableRoutineRun = useCallback(
		(run: BotRun | null): boolean =>
			Boolean(run?.routineId && !run.routineId.startsWith("track:") && routines.some(r => r.id === run.routineId)),
		[routines],
	);
	const canRetryFailedRun = Boolean(
		visibleFailedRun &&
			(visibleFailedRun.routineId ? isRetryableRoutineRun(visibleFailedRun) : Boolean(retryableUserMessage)),
	);
	const canRetryCancelledRun = Boolean(
		visibleCancelledRun &&
			(visibleCancelledRun.routineId ? isRetryableRoutineRun(visibleCancelledRun) : Boolean(retryableUserMessage)),
	);

	const findMatches = useMemo(() => {
		const needle = findQuery.trim().toLowerCase();
		if (!findOpen || !needle) return [] as string[];
		return visibleMessages.filter(m => m.content.toLowerCase().includes(needle)).map(m => m.id);
	}, [findOpen, findQuery, visibleMessages]);

	useEffect(() => {
		setActiveFindIdx(prev => (findMatches.length === 0 ? 0 : Math.min(prev, findMatches.length - 1)));
	}, [findMatches.length]);

	const activeFindMsgId = findMatches.length > 0 ? (findMatches[activeFindIdx] ?? null) : null;

	useBotTranscriptFindHighlights({
		containerRef: scrollContainerRef,
		open: workspaceActive && findOpen,
		query: findQuery,
		activeMessageId: activeFindMsgId,
		paneKey: `bot:${bot.id}`,
		version: visibleMessages.length + activeFindIdx + findScrollNonce,
	});

	useEffect(() => {
		if (!activeFindMsgId) return;
		void findScrollNonce;
		const node = findElementByDataAttr(scrollContainerRef.current, "data-bot-message-id", activeFindMsgId);
		if (!node) return;
		pinnedToBottomRef.current = false;
		jumpSuppressAutoPinUntilRef.current = Date.now() + 650;
		if (scrollRafRef.current) {
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
			scrollRafRef.current = 0;
		}
		node.scrollIntoView?.({ block: "center", behavior: "smooth" });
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
		if (!workspaceActive) {
			setFindOpen(false);
		}
	}, [workspaceActive]);

	// Restore scrollTop when returning to a warm-mounted BotWindow hidden via display:none (#140).
	useLayoutEffect(() => {
		const wasActive = prevWorkspaceActiveRef.current;
		prevWorkspaceActiveRef.current = workspaceActive;
		if (!workspaceActive || wasActive) return;
		const el = scrollContainerRef.current;
		if (!el) return;
		const hasPendingJump =
			Boolean(pendingJumpTarget) ||
			(jumpToRunRequest?.target.kind === "bot" && jumpToRunRequest.target.id === bot.id);
		const hasPendingUnread = Boolean(
			unreadDividerMessageId && scrolledUnreadIdRef.current !== unreadDividerMessageId,
		);
		if (hasPendingJump || hasPendingUnread) return;
		if (pinnedToBottomRef.current) {
			el.scrollTop = el.scrollHeight;
		} else if (savedScrollTopRef.current !== null) {
			el.scrollTop = savedScrollTopRef.current;
		}
	}, [workspaceActive, pendingJumpTarget, jumpToRunRequest, bot.id, unreadDividerMessageId]);

	useEffect(() => {
		if (!workspaceActive) return;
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
	}, [stepFind, workspaceActive]);

	const lastTailVisibleIdRef = useRef<string | null>(
		visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.id : null,
	);
	const lastTailVisibleAtRef = useRef<number>(
		visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.createdAt : 0,
	);
	const scrollRafRef = useRef(0);
	const scrolledUnreadIdRef = useRef<string | null>(null);
	const jumpSuppressAutoPinUntilRef = useRef(0);

	// Reset view-scoped state BEFORE jumpToRunRequest runs so simultaneous thread switch + origin jump preserves the jump target.
	const prevViewScopeRef = useRef(`${bot.id}:${activeThreadId ?? ""}`);
	useEffect(() => {
		const nextScope = `${bot.id}:${activeThreadId ?? ""}`;
		if (prevViewScopeRef.current === nextScope) return;
		prevViewScopeRef.current = nextScope;
		dragDepthRef.current = 0;
		setDragActive(false);
		lastSendErrorRef.current = null;
		setActionError(null);
		setRenamingThreadId(null);
		setRenameDraft("");
		setConfirmDeleteThreadId(null);
		setEditingQueuedRunId(null);
		setEditingQueuedDraft("");
		draggingQueuedRunIdRef.current = null;
		setDraggingQueuedRunId(null);
		setDragOverQueuedRunId(null);
		setShowJumpToLatest(false);
		setIsNearBottom(true);
		setUnseenBelowCount(0);
		autoMarkedBriefingIdsRef.current.clear();
		seenPendingExecIdsRef.current.clear();
		seenPendingApprovalIdsRef.current.clear();
		seenPendingProposalIdsRef.current.clear();
		setActiveAnchorIndex(0);
		setRenderedWindowCount(INITIAL_TIMELINE_WINDOW);
		pendingWindowScrollAnchorRef.current = null;
		savedScrollTopRef.current = null;
		setTranscriptFilter("all");
		setConfirmResetOpen(false);
		setDeleteMessageTargetId(null);
		setEditForkOrigin(null);
		setFindOpen(false);
		setFindQuery("");
		setActiveFindIdx(0);
		setPendingJumpTarget(null);
		setArchivedJumpBanner(null);
		jumpPagesLoadedRef.current = 0;
		jumpAutoPagingRef.current = false;
		jumpPageReqRef.current += 1;
		setHighlightedRunId(null);
		setHighlightedMessageId(null);
		pinnedToBottomRef.current = true;
		jumpSuppressAutoPinUntilRef.current = 0;
		scrolledUnreadIdRef.current = null;
		seenTimelineIdsRef.current.clear();
		hydratedRef.current = false;
		recentLiveRunIdsRef.current.clear();
		lastTailVisibleIdRef.current = null;
		lastTailVisibleAtRef.current = 0;
	}, [bot.id, activeThreadId]);

	// Track IDs observed while pending in useEffect (never mutate refs during render)
	// so resolving an approval, manual proposal, deferred approval, or human request
	// collapses cleanly into a 1-line settled record instead of vanishing.
	useEffect(() => {
		for (const a of pendingDeferredApprovals) seenPendingExecIdsRef.current.add(`def:${a.id}`);
		for (const r of pendingHumanRequests) seenPendingExecIdsRef.current.add(`hr:${r.id}`);
		for (const ap of pendingApprovals) seenPendingApprovalIdsRef.current.add(ap.id);
		for (const p of pendingManualProposals) seenPendingProposalIdsRef.current.add(p.id);
	}, [pendingDeferredApprovals, pendingHumanRequests, pendingApprovals, pendingManualProposals]);

	useEffect(() => {
		if (!workspaceActive) return;
		if (jumpToRunRequest?.target.kind !== "bot" || jumpToRunRequest.target.id !== bot.id) return;
		if (transcriptFilter !== "all") setTranscriptFilter("all");
		const targetRunId = jumpToRunRequest.runId || null;
		const targetMessageId = jumpToRunRequest.messageId ?? null;
		if (jumpToRunRequest.archivedThreadId) {
			const archivedId = jumpToRunRequest.archivedThreadId;
			const resolvedTitle =
				jumpToRunRequest.archivedThreadTitle ?? archivedThreads.find(th => th.id === archivedId)?.title ?? null;
			setPendingJumpTarget(null);
			setHighlightedRunId(null);
			setHighlightedMessageId(null);
			setArchivedJumpBanner({
				threadId: archivedId,
				title: resolvedTitle,
				runId: targetRunId,
				messageId: targetMessageId,
			});
			clearJumpToRun();
			if (resolvedTitle === null && typeof listArchivedThreads === "function") {
				const reqId = ++archivedReqIdRef.current;
				void listArchivedThreads(bot.id)
					.then(list => {
						if (!mountedRef.current || archivedReqIdRef.current !== reqId) return;
						const next = Array.isArray(list) ? list : [];
						setArchivedThreads(next);
						const matched = next.find(th => th.id === archivedId);
						if (matched?.title) {
							setArchivedJumpBanner(prev =>
								prev && prev.threadId === archivedId && !prev.title ? { ...prev, title: matched.title } : prev,
							);
						}
					})
					.catch(() => undefined);
			}
			return;
		}
		setArchivedJumpBanner(null);
		if (targetRunId || targetMessageId) {
			pinnedToBottomRef.current = false;
			jumpSuppressAutoPinUntilRef.current = Date.now() + 650;
			if (unreadDividerMessageId) scrolledUnreadIdRef.current = unreadDividerMessageId;
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
			jumpPagesLoadedRef.current = 0;
			jumpAutoPagingRef.current = false;
			jumpPageReqRef.current += 1;
			setPendingJumpTarget({ runId: targetRunId, messageId: targetMessageId, tick: 0 });
			setHighlightedRunId(targetMessageId ? null : targetRunId);
			setHighlightedMessageId(targetMessageId);
		}
		clearJumpToRun();
	}, [
		workspaceActive,
		jumpToRunRequest,
		bot.id,
		transcriptFilter,
		unreadDividerMessageId,
		archivedThreads,
		listArchivedThreads,
		clearJumpToRun,
	]);

	const effectiveWindowCount = useMemo(() => {
		let needed = renderedWindowCount;
		const ensureIndexVisible = (idx: number) => {
			if (idx >= 0) needed = Math.max(needed, timelineEntries.length - idx + 4);
		};
		if (unreadDividerMessageId) {
			ensureIndexVisible(
				timelineEntries.findIndex(e => e.item.kind === "message" && e.item.message.id === unreadDividerMessageId),
			);
		}
		if (activeFindMsgId) {
			ensureIndexVisible(
				timelineEntries.findIndex(e => e.item.kind === "message" && e.item.message.id === activeFindMsgId),
			);
		}
		if (pendingJumpTarget) {
			if (pendingJumpTarget.messageId) {
				ensureIndexVisible(
					timelineEntries.findIndex(
						e => e.item.kind === "message" && e.item.message.id === pendingJumpTarget.messageId,
					),
				);
			}
			if (pendingJumpTarget.runId) {
				ensureIndexVisible(
					timelineEntries.findIndex(
						e => e.item.kind === "message" && e.item.message.runId === pendingJumpTarget.runId,
					),
				);
			}
		}
		return Math.min(timelineEntries.length, needed);
	}, [renderedWindowCount, timelineEntries, unreadDividerMessageId, activeFindMsgId, pendingJumpTarget]);
	const hiddenEarlierCount = Math.max(0, timelineEntries.length - effectiveWindowCount);
	useEffect(() => {
		if (effectiveWindowCount > renderedWindowCount) {
			setRenderedWindowCount(effectiveWindowCount);
		}
	}, [effectiveWindowCount, renderedWindowCount]);
	const windowedTimelineEntries = useMemo(
		() => (hiddenEarlierCount > 0 ? timelineEntries.slice(hiddenEarlierCount) : timelineEntries),
		[timelineEntries, hiddenEarlierCount],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: preserve scroll anchor immediately after progressive tail window expansion
	useLayoutEffect(() => {
		const anchor = pendingWindowScrollAnchorRef.current;
		if (!anchor) return;
		pendingWindowScrollAnchorRef.current = null;
		const el = scrollContainerRef.current;
		if (!el || !workspaceActive) return;
		const delta = el.scrollHeight - anchor.prevHeight;
		if (delta > 0) {
			el.scrollTop = anchor.prevTop + delta;
			savedScrollTopRef.current = el.scrollTop;
		}
	}, [hiddenEarlierCount, timelineEntries.length, workspaceActive]);

	useEffect(() => {
		if (!workspaceActive || !pendingJumpTarget) return;
		const MAX_JUMP_AUTO_PAGES = 10;
		const findJumpEl = (): HTMLElement | null => {
			const root = scrollContainerRef.current;
			if (!root || visibleMessages.length === 0) return null;
			if (pendingJumpTarget.messageId) {
				const byMsg = findElementByDataAttr(root, "data-bot-message-id", pendingJumpTarget.messageId);
				if (byMsg) return byMsg;
			}
			if (pendingJumpTarget.runId) {
				return findElementByDataAttr(root, "data-run-id", pendingJumpTarget.runId);
			}
			return null;
		};
		const scrollToEl = (el: HTMLElement) => {
			pinnedToBottomRef.current = false;
			jumpSuppressAutoPinUntilRef.current = Date.now() + 650;
			if (unreadDividerMessageId) scrolledUnreadIdRef.current = unreadDividerMessageId;
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
			el.scrollIntoView?.({ block: "center", behavior: "smooth" });
		};
		const el = findJumpEl();
		if (el) {
			scrollToEl(el);
			jumpPagesLoadedRef.current = 0;
			setPendingJumpTarget(null);
			return;
		}
		if (!messagesLoaded) return;
		if (hasMoreMessages && jumpPagesLoadedRef.current < MAX_JUMP_AUTO_PAGES) {
			if (jumpAutoPagingRef.current) return;
			const reqToken = ++jumpPageReqRef.current;
			const reqScope = `${bot.id}:${activeThreadId ?? ""}`;
			const targetSnapshot = pendingJumpTarget;
			jumpAutoPagingRef.current = true;
			jumpPagesLoadedRef.current += 1;
			void (async () => {
				try {
					const loaded = await (activeThreadId
						? loadOlderMessages(bot.id, activeThreadId)
						: loadOlderMessages(bot.id));
					if (
						!mountedRef.current ||
						reqToken !== jumpPageReqRef.current ||
						prevViewScopeRef.current !== reqScope
					) {
						return;
					}
					const st = useBotHostStore.getState();
					const stillHasMore = activeThreadId
						? Boolean(st.hasMoreMessagesByThread[activeThreadId])
						: Boolean(st.hasMoreMessagesByBot[bot.id]);
					if (loaded === 0 || !stillHasMore) {
						jumpPagesLoadedRef.current = MAX_JUMP_AUTO_PAGES;
					}
				} catch {
					if (reqToken === jumpPageReqRef.current) {
						jumpPagesLoadedRef.current = MAX_JUMP_AUTO_PAGES;
					}
				} finally {
					if (reqToken === jumpPageReqRef.current) {
						jumpAutoPagingRef.current = false;
						if (mountedRef.current && prevViewScopeRef.current === reqScope) {
							setPendingJumpTarget(prev =>
								prev && prev.runId === targetSnapshot.runId && prev.messageId === targetSnapshot.messageId
									? { ...prev, tick: (prev.tick ?? 0) + 1 }
									: prev,
							);
						}
					}
				}
			})();
			return;
		}
		const timer = setTimeout(() => {
			const retryEl = findJumpEl();
			if (retryEl) {
				scrollToEl(retryEl);
			} else {
				toast({ variant: "info", message: t("bots.jump.messageNotFound") });
			}
			jumpPagesLoadedRef.current = 0;
			setPendingJumpTarget(null);
		}, 60);
		return () => clearTimeout(timer);
	}, [
		workspaceActive,
		pendingJumpTarget,
		messagesLoaded,
		visibleMessages.length,
		unreadDividerMessageId,
		hasMoreMessages,
		bot.id,
		activeThreadId,
		loadOlderMessages,
		t,
	]);

	useEffect(() => {
		if (!workspaceActive || (!highlightedRunId && !highlightedMessageId)) return;
		const timer = setTimeout(() => {
			setHighlightedRunId(null);
			setHighlightedMessageId(null);
		}, 2400);
		return () => clearTimeout(timer);
	}, [workspaceActive, highlightedRunId, highlightedMessageId]);

	const scrollToBottom = useCallback(() => {
		if (!workspaceActiveRef.current) return;
		jumpSuppressAutoPinUntilRef.current = 0;
		const run = () => {
			scrollRafRef.current = 0;
			if (!workspaceActiveRef.current) return;
			const el = scrollContainerRef.current;
			if (!el) return;
			el.scrollTop = el.scrollHeight;
			savedScrollTopRef.current = el.scrollTop;
			pinnedToBottomRef.current = true;
			setIsNearBottom(true);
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
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
		};
	}, []);

	// Reconcile false-timeout sends: if WS message.created later confirms an uncertain send,
	// clear the stale send error banner and clear the auto-restored draft ONLY if the user hasn't edited it.
	useEffect(() => {
		if (!lateConfirmedSend) return;
		const liveText = (
			composerHandleRef.current?.flushDraft() ??
			useBotHostStore.getState().draftsByTarget[targetKey]?.text ??
			""
		).trim();
		const liveAttachments = useBotHostStore.getState().draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS;
		const attachmentsUnchanged =
			liveAttachments.length === lateConfirmedSend.attachmentIds.length &&
			liveAttachments.every((att, idx) => att.id === lateConfirmedSend.attachmentIds[idx]);
		if (liveText === lateConfirmedSend.text && attachmentsUnchanged) {
			composerHandleRef.current?.setDraftImmediate("");
			clearTargetDraft(targetKey);
		}
		if (lastSendErrorRef.current !== null) {
			const sendErr = lastSendErrorRef.current;
			lastSendErrorRef.current = null;
			setActionError(prev => (prev === sendErr ? null : prev));
		}
		ackLateConfirmedSend(targetKey, lateConfirmedSend.nonce);
	}, [ackLateConfirmedSend, clearTargetDraft, lateConfirmedSend, targetKey]);

	useEffect(() => {
		if (!dragActive) return;
		const resetDrag = () => {
			dragDepthRef.current = 0;
			setDragActive(false);
		};
		window.addEventListener("dragend", resetDrag);
		window.addEventListener("drop", resetDrag);
		window.addEventListener("blur", resetDrag);
		return () => {
			window.removeEventListener("dragend", resetDrag);
			window.removeEventListener("drop", resetDrag);
			window.removeEventListener("blur", resetDrag);
		};
	}, [dragActive]);

	const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
		// Immediately unlock auto-scroll on upward wheel intent so ResizeObserver never fights the user (#30).
		if (event.deltaY < 0) {
			pinnedToBottomRef.current = false;
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
		}
	};

	const expandEarlierWindow = useCallback(() => {
		const el = scrollContainerRef.current;
		if (el && el.clientHeight > 0) {
			pendingWindowScrollAnchorRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
		}
		pinnedToBottomRef.current = false;
		jumpSuppressAutoPinUntilRef.current = Date.now() + 350;
		if (scrollRafRef.current) {
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
			scrollRafRef.current = 0;
		}
		setRenderedWindowCount(prev =>
			Math.min(timelineEntries.length, Math.max(prev, effectiveWindowCount) + TIMELINE_WINDOW_STEP),
		);
	}, [timelineEntries.length, effectiveWindowCount]);

	const handleScroll = () => {
		const el = scrollContainerRef.current;
		if (!el || !workspaceActive || el.clientHeight <= 0) return;
		savedScrollTopRef.current = el.scrollTop;
		const jumpSuppressed = Date.now() < jumpSuppressAutoPinUntilRef.current;
		if (
			!jumpSuppressed &&
			hiddenEarlierCount > 0 &&
			el.scrollTop <= TOP_EXPAND_SCROLL_THRESHOLD &&
			!pendingWindowScrollAnchorRef.current
		) {
			expandEarlierWindow();
			return;
		}
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		const nearBottom = distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD;
		if (jumpSuppressed) {
			setIsNearBottom(nearBottom);
			if (nearBottom) {
				setShowJumpToLatest(false);
				setUnseenBelowCount(0);
			} else if (distanceFromBottom > JUMP_TO_LATEST_SHOW_THRESHOLD) {
				setShowJumpToLatest(true);
			}
			return;
		}
		if (conversationAnchors.length >= 3) {
			if (nearBottom) {
				setActiveAnchorIndex(conversationAnchors.length - 1);
			} else {
				const viewportAnchor = el.getBoundingClientRect().top + Math.min(el.clientHeight * 0.52, 260);
				let bestIdx = -1;
				let firstMountedIdx = -1;
				for (let i = 0; i < conversationAnchors.length; i += 1) {
					const entryId = conversationAnchors[i]?.entryId;
					if (!entryId) continue;
					const node = findElementByDataAttr(el, "data-bot-message-id", entryId);
					if (!node) continue;
					if (firstMountedIdx === -1) firstMountedIdx = i;
					if (node.getBoundingClientRect().top <= viewportAnchor) {
						bestIdx = i;
					} else {
						break;
					}
				}
				if (bestIdx >= 0 || firstMountedIdx >= 0) {
					setActiveAnchorIndex(bestIdx >= 0 ? bestIdx : firstMountedIdx);
				}
			}
		}
		pinnedToBottomRef.current = nearBottom;
		setIsNearBottom(nearBottom);
		if (nearBottom) {
			setShowJumpToLatest(false);
			setUnseenBelowCount(0);
		} else if (distanceFromBottom > JUMP_TO_LATEST_SHOW_THRESHOLD) {
			setShowJumpToLatest(true);
		}
	};

	useEffect(() => {
		if (!workspaceActive) return;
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

		const jumpActive =
			Boolean(pendingJumpTarget) ||
			(jumpToRunRequest?.target.kind === "bot" && jumpToRunRequest.target.id === bot.id) ||
			Date.now() < jumpSuppressAutoPinUntilRef.current;
		const contentChanged =
			visibleMessages.length > 0 ||
			botBriefings.length > 0 ||
			visibleBotGroupSessions.length > 0 ||
			pendingDeferredApprovals.length > 0 ||
			pendingHumanRequests.length > 0 ||
			showLiveTurn ||
			hasStreamingText ||
			hasActiveRunSteps;
		if (!contentChanged) return;
		if (jumpActive) return;
		if (unreadDividerMessageId && scrolledUnreadIdRef.current !== unreadDividerMessageId) {
			const dividerEl = scrollContainerRef.current?.querySelector<HTMLElement>("[data-bot-unread-divider]");
			if (dividerEl) {
				scrolledUnreadIdRef.current = unreadDividerMessageId;
				if (scrollRafRef.current) {
					if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
					scrollRafRef.current = 0;
				}
				dividerEl.scrollIntoView?.({ block: "start" });
				const el = scrollContainerRef.current;
				if (el && el.clientHeight > 0) {
					const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
					pinnedToBottomRef.current = distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD;
					setIsNearBottom(pinnedToBottomRef.current);
					setShowJumpToLatest(distanceFromBottom > JUMP_TO_LATEST_SHOW_THRESHOLD);
				} else {
					pinnedToBottomRef.current = false;
					setIsNearBottom(false);
					setShowJumpToLatest(true);
				}
				return;
			}
		}
		if (pinnedToBottomRef.current) {
			scrollToBottom();
		} else if (newTailCount > 0 || showLiveTurn || hasStreamingText || hasActiveRunSteps) {
			setShowJumpToLatest(true);
			if (newTailCount > 0) setUnseenBelowCount(prev => prev + newTailCount);
		}
	}, [
		workspaceActive,
		visibleMessages,
		botBriefings.length,
		visibleBotGroupSessions.length,
		pendingDeferredApprovals.length,
		pendingHumanRequests.length,
		showLiveTurn,
		hasStreamingText,
		hasActiveRunSteps,
		unreadDividerMessageId,
		pendingJumpTarget,
		jumpToRunRequest,
		bot.id,
		scrollToBottom,
	]);

	useEffect(() => {
		for (const item of timelineItems) {
			seenTimelineIdsRef.current.add(item.id);
		}
		if (
			!hydratedRef.current &&
			(messagesLoaded ||
				messages.length > 0 ||
				botDelegations.length > 0 ||
				visibleBotGroupSessions.length > 0 ||
				botBriefings.length > 0)
		) {
			hydratedRef.current = true;
		}
	}, [
		timelineItems,
		messagesLoaded,
		messages.length,
		botDelegations.length,
		visibleBotGroupSessions.length,
		botBriefings.length,
	]);

	useEffect(() => {
		if (!workspaceActive || typeof window === "undefined" || typeof document === "undefined") return;
		const syncFocus = () => {
			const focused = isDocumentWindowFocused();
			windowFocusedRef.current = focused;
			setWindowFocused(focused);
		};
		const onBlur = () => {
			windowFocusedRef.current = false;
			setWindowFocused(false);
		};
		syncFocus();
		window.addEventListener("focus", syncFocus);
		window.addEventListener("blur", onBlur);
		document.addEventListener("visibilitychange", syncFocus);
		return () => {
			window.removeEventListener("focus", syncFocus);
			window.removeEventListener("blur", onBlur);
			document.removeEventListener("visibilitychange", syncFocus);
		};
	}, [workspaceActive]);

	const unreadVisibleBriefingKey = useMemo(() => {
		const ids: string[] = [];
		for (const briefing of botBriefings) {
			if (briefing.tier !== "silent_log" && briefing.readAt === null) {
				ids.push(briefing.id);
			}
		}
		return ids.join(",");
	}, [botBriefings]);
	const canSyncBriefingState = hostMode === "local" || connected || connectionState === "connected";

	useEffect(() => {
		if (
			activeThreadId ||
			!workspaceActive ||
			!windowFocused ||
			!isDocumentWindowFocused() ||
			!isNearBottom ||
			!canSyncBriefingState ||
			!unreadVisibleBriefingKey
		) {
			return;
		}
		const pendingIds = unreadVisibleBriefingKey
			.split(",")
			.filter(id => id && !autoMarkedBriefingIdsRef.current.has(id));
		if (pendingIds.length === 0) return;
		const timer = setTimeout(() => {
			if (
				activeThreadIdRef.current ||
				!mountedRef.current ||
				!workspaceActiveRef.current ||
				!windowFocusedRef.current ||
				!isDocumentWindowFocused() ||
				!pinnedToBottomRef.current
			) {
				return;
			}
			for (const id of pendingIds) {
				autoMarkedBriefingIdsRef.current.add(id);
				void markBriefingRead(id).catch(() => {
					autoMarkedBriefingIdsRef.current.delete(id);
				});
			}
		}, BRIEFING_DWELL_READ_MS);
		return () => clearTimeout(timer);
	}, [
		activeThreadId,
		workspaceActive,
		windowFocused,
		isNearBottom,
		canSyncBriefingState,
		unreadVisibleBriefingKey,
		markBriefingRead,
	]);

	const latestFailedRunId = latestFailedRun?.id ?? null;
	useEffect(() => {
		if (
			!pinnedToBottomRef.current &&
			(latestFailedRunId ||
				pendingApprovals.length > 0 ||
				pendingDeferredApprovals.length > 0 ||
				pendingHumanRequests.length > 0)
		) {
			setShowJumpToLatest(true);
		}
	}, [latestFailedRunId, pendingApprovals.length, pendingDeferredApprovals.length, pendingHumanRequests.length]);

	const hasTranscript =
		messages.length > 0 ||
		showLiveTurn ||
		botDelegations.length > 0 ||
		visibleBotGroupSessions.length > 0 ||
		botBriefings.length > 0 ||
		pendingDeferredApprovals.length > 0 ||
		pendingHumanRequests.length > 0;
	useEffect(() => {
		if (!workspaceActive || !hasTranscript || typeof ResizeObserver === "undefined") return;
		const contentEl = transcriptContentRef.current;
		if (!contentEl) return;
		const observer = new ResizeObserver(() => {
			const scroller = scrollContainerRef.current;
			if (!scroller || scroller.clientHeight <= 0) return;
			if (pinnedToBottomRef.current) scrollToBottom();
		});
		observer.observe(contentEl);
		return () => observer.disconnect();
	}, [workspaceActive, hasTranscript, scrollToBottom]);

	const attachFiles = useCallback(
		async (fileList: FileList | File[]) => {
			const files = Array.from(fileList);
			if (files.length === 0) return;
			const startHostMode = hostMode;
			try {
				const parsed = await readBotAttachmentsFromFiles(files, startHostMode !== "local", {
					onOversized: skipped => {
						if (!mountedRef.current || useBotHostStore.getState().hostMode !== startHostMode) return;
						setActionError(
							t("bots.attachmentTooLarge", {
								names: skipped.map(item => item.name).join(", "),
								max: formatAttachmentSize(MAX_REMOTE_ATTACHMENT_BYTES),
							}),
						);
					},
				});
				if (!mountedRef.current || useBotHostStore.getState().hostMode !== startHostMode) {
					revokeAttachmentBlobUrls(parsed);
					return;
				}
				if (parsed.length > 0) {
					if (startHostMode !== "local") {
						const existing =
							useBotHostStore.getState().draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS;
						const { accepted, rejected } = filterAttachmentsWithinRemoteBudget(
							existing,
							parsed,
							MAX_REMOTE_TOTAL_BASE64_BYTES,
						);
						if (rejected.length > 0) {
							revokeAttachmentBlobUrls(rejected);
							setActionError(
								t("bots.attachmentPayloadTooLarge", {
									max: formatAttachmentSize(MAX_REMOTE_TOTAL_BASE64_BYTES),
								}),
							);
						}
						if (accepted.length > 0) {
							setPendingAttachments(prev => [...prev, ...accepted]);
						}
					} else {
						setPendingAttachments(prev => [...prev, ...parsed]);
					}
				}
			} catch (err) {
				if (mountedRef.current && useBotHostStore.getState().hostMode === startHostMode) {
					setActionError(botErrorMessage(err));
				}
			}
		},
		[hostMode, setPendingAttachments, t, targetKey],
	);

	const handlePaste = useCallback(
		(event: ClipboardEvent<HTMLTextAreaElement>) => {
			const files = extractClipboardFiles(event.clipboardData);
			if (files.length === 0) return;
			event.preventDefault();
			void attachFiles(files);
		},
		[attachFiles],
	);

	const handleDragEnter = (event: DragEvent<HTMLElement>) => {
		if (!hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		dragDepthRef.current += 1;
		setDragActive(true);
	};

	const handleDragOver = (event: DragEvent<HTMLElement>) => {
		if (!hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	};

	const handleDragLeave = (event: DragEvent<HTMLElement>) => {
		if (!hasDraggedFiles(event.dataTransfer)) return;
		event.preventDefault();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) setDragActive(false);
	};

	const handleDrop = (event: DragEvent<HTMLElement>) => {
		const hadDrag = dragDepthRef.current > 0 || dragActive;
		dragDepthRef.current = 0;
		if (dragActive) setDragActive(false);
		if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) {
			if (hadDrag) event.preventDefault();
			return;
		}
		event.preventDefault();
		void attachFiles(event.dataTransfer.files);
	};

	const handleQuoteInsert = useCallback(
		(quoteMarkdown: string) => {
			const current =
				composerHandleRef.current?.flushDraft() ?? useBotHostStore.getState().draftsByTarget[targetKey]?.text ?? "";
			const el = textareaRef.current;
			const caret = el && el.value === current ? (el.selectionStart ?? current.length) : current.length;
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
		(msg: BotMessage) => {
			setDraft(msg.content);
			if (msg.attachments && msg.attachments.length > 0) {
				setTargetDraft(targetKey, { attachments: [...msg.attachments] });
			}
			const canFork = hostMode === "local" || hostCapabilities.includes("bot-threads");
			let prevPersistedId: string | null = null;
			if (canFork) {
				const idx = nonQueuedMessages.findIndex(m => m.id === msg.id);
				for (let i = idx - 1; i >= 0; i -= 1) {
					const candidate = nonQueuedMessages[i];
					if (candidate && !candidate.id.startsWith("optimistic:")) {
						prevPersistedId = candidate.id;
						break;
					}
				}
			}
			setEditForkOrigin(
				prevPersistedId ? { branchBeforeMessageId: prevPersistedId, editingMessageId: msg.id } : null,
			);
			requestAnimationFrame(() => {
				if (!textareaRef.current) return;
				textareaRef.current.focus();
				textareaRef.current.setSelectionRange?.(msg.content.length, msg.content.length);
			});
		},
		[hostCapabilities, hostMode, nonQueuedMessages, setDraft, setTargetDraft, targetKey],
	);

	// Precompute prompt lookup in O(N) once instead of O(N^2) per assistant message per render (#24).
	const promptByMessageId = useMemo(() => {
		const byRunId = new Map<string, BotMessage>();
		const result = new Map<string, BotMessage>();
		let lastUser: BotMessage | null = null;
		for (const msg of cleanedMessages) {
			if (msg.role === "user" && (msg.content.trim() || msg.attachments?.length)) {
				lastUser = msg;
				if (msg.runId) byRunId.set(msg.runId, msg);
			} else if (msg.role === "assistant" && msg.source !== "routine") {
				const matched = (msg.runId ? byRunId.get(msg.runId) : undefined) ?? lastUser;
				if (matched) result.set(msg.id, matched);
			}
		}
		return result;
	}, [cleanedMessages]);

	const handleCancelRun = useCallback(
		async (runId: string) => {
			if (cancellingRunIdsRef.current.has(runId)) return;
			cancellingRunIdsRef.current.add(runId);
			setCancellingRunIds(prev => ({ ...prev, [runId]: true }));
			try {
				await cancelRun(runId);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				cancellingRunIdsRef.current.delete(runId);
				if (mountedRef.current) {
					setCancellingRunIds(prev => {
						if (!prev[runId]) return prev;
						const next = { ...prev };
						delete next[runId];
						return next;
					});
				}
			}
		},
		[cancelRun],
	);

	const handleSendText = useCallback(
		async (text: string, attachmentsToSend?: BotAttachment[], options?: { fromComposer?: boolean }) => {
			if (sendingRef.current) return;
			const fromComposer = options?.fromComposer ?? attachmentsToSend === undefined;
			const startState = useBotHostStore.getState();
			const startHostMode = startState.hostMode;
			const startHostUrl = startState.connection?.baseUrl ?? null;
			const rawText = fromComposer ? (startState.draftsByTarget[targetKey]?.text ?? text) : text;
			let trimmed = rawText.trim();
			const list = fromComposer
				? (startState.draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS)
				: (attachmentsToSend ?? []);
			if (!trimmed && list.length === 0) return;
			// Intercept exact slash commands when typed/submitted directly from the composer (P1-51 / F-02)
			if (fromComposer && list.length === 0 && trimmed.startsWith("/")) {
				if (/^\/btw(?:\s+|$)/i.test(trimmed)) {
					const canUseAside = startState.hostMode === "local" || startState.hostCapabilities.includes("bot-aside");
					if (canUseAside) {
						const sideQuestion = trimmed.replace(/^\/btw\s*/i, "").trim();
						composerHandleRef.current?.setDraftImmediate("");
						clearTargetDraft(targetKey, { preserveBlobUrls: true });
						onOpenSideQuestion?.(sideQuestion || undefined);
						return;
					}
				} else if (/^\/reset$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					setConfirmResetOpen(true);
					return;
				} else if (/^\/memory$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					onOpenDrawer?.("memory");
					return;
				} else if (/^\/routine$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					onOpenDrawer?.("routines");
					return;
				} else if (/^\/logs$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					onOpenDrawer?.("activity", "logs");
					return;
				} else if (/^\/stop$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					if (effectiveActiveRun) {
						void handleCancelRun(effectiveActiveRun.id);
					}
					return;
				} else if (/^\/export(?:\s+(markdown|md|html|json))?$/i.test(trimmed)) {
					const fmtMatch = trimmed.match(/^\/export(?:\s+(markdown|md|html|json))?$/i);
					const rawFmt = fmtMatch?.[1]?.toLowerCase() ?? "markdown";
					const format = rawFmt === "md" ? "markdown" : rawFmt;
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					window.dispatchEvent(new CustomEvent("omp:bots-export", { detail: { format } }));
					return;
				} else if (/^\/compact(?:\s+|$)/i.test(trimmed)) {
					const customInstructions = trimmed.replace(/^\/compact\s*/i, "").trim() || undefined;
					const canUseCompact =
						!activeThreadId &&
						(startState.hostMode === "local" || startState.hostCapabilities.includes("bot-compact"));
					if (canUseCompact) {
						composerHandleRef.current?.setDraftImmediate("");
						clearTargetDraft(targetKey, { preserveBlobUrls: true });
						lastSendErrorRef.current = null;
						setActionError(null);
						try {
							if (customInstructions) {
								await compactBotContext(bot.id, customInstructions);
							} else {
								await compactBotContext(bot.id);
							}
						} catch (err) {
							if (mountedRef.current) setActionError(botErrorMessage(err));
						}
						return;
					}
					trimmed = customInstructions
						? `${t("bots.slash.compactPrompt")}\n${customInstructions}`
						: t("bots.slash.compactPrompt");
				}
			}
			const nowMs = Date.now();
			const recentUnreadBriefingIds = activeThreadId
				? []
				: startState.briefings
						.filter(
							b =>
								b.tier !== "silent_log" &&
								(bot.isMain || b.botId === bot.id) &&
								b.readAt === null &&
								nowMs - b.createdAt < BRIEFING_REPLIED_WINDOW_MS,
						)
						.map(b => b.id);
			sendingRef.current = true;
			setSending(true);
			lastSendErrorRef.current = null;
			setActionError(null);
			const forkOrigin = fromComposer ? editForkOrigin : null;
			if (forkOrigin) setEditForkOrigin(null);
			if (!activeThreadId) clearUnreadDivider(targetKey);
			if (fromComposer) {
				if (trimmed) useInputHistoryStore.getState().record(trimmed, targetKey);
				useInputHistoryStore.getState().resetNav();
				composerHandleRef.current?.setDraftImmediate("");
				clearTargetDraft(targetKey, { preserveBlobUrls: true });
			}
			setTranscriptFilter(prev => (prev === "routines" ? "all" : prev));
			jumpSuppressAutoPinUntilRef.current = 0;
			pinnedToBottomRef.current = true;
			const previousThreadId = activeThreadId;
			let createdBranchId: string | null = null;
			try {
				let targetThreadId = activeThreadId;
				if (forkOrigin) {
					const createdBranch = await createBranch(bot.id, forkOrigin.branchBeforeMessageId);
					createdBranchId = createdBranch.id;
					targetThreadId = createdBranch.id;
				}
				if (targetThreadId) {
					await sendMessage(bot.id, trimmed, list.length > 0 ? list : undefined, targetThreadId);
				} else if (list.length > 0) {
					await sendMessage(bot.id, trimmed, list);
				} else {
					await sendMessage(bot.id, trimmed);
				}
				for (const briefingId of recentUnreadBriefingIds) {
					void recordBriefingSignal(briefingId, "replied").catch(() => undefined);
				}
				if (mountedRef.current) scrollToBottom();
			} catch (err) {
				if (fromComposer) composerHandleRef.current?.flushDraft();
				const currentState = useBotHostStore.getState();
				const hostChanged =
					currentState.hostMode !== startHostMode || (currentState.connection?.baseUrl ?? null) !== startHostUrl;
				if (hostChanged) {
					if (fromComposer) revokeAttachmentBlobUrls(list);
				} else {
					let cleanedUpBranch = false;
					if (createdBranchId) {
						try {
							await deleteThread(createdBranchId);
							cleanedUpBranch = true;
							const latestActiveThread = useBotHostStore.getState().activeThreadIdByBot[bot.id] ?? null;
							if (latestActiveThread !== previousThreadId) {
								await selectThread(bot.id, previousThreadId).catch(() => undefined);
							}
						} catch {
							cleanedUpBranch = false;
						}
					}
					if (fromComposer) {
						const postCatchState = useBotHostStore.getState();
						const restoreTargetKey =
							createdBranchId && !cleanedUpBranch ? `bot:${bot.id}:thread:${createdBranchId}` : targetKey;
						if (forkOrigin && (!createdBranchId || cleanedUpBranch) && mountedRef.current) {
							setEditForkOrigin(forkOrigin);
						}
						const existing = postCatchState.draftsByTarget[restoreTargetKey];
						const mergedText = existing?.text?.trim() ? existing.text : trimmed;
						const mergedAttachments =
							existing?.attachments && existing.attachments.length > 0
								? [...list, ...existing.attachments]
								: list;
						if (restoreTargetKey === targetKey) {
							setDraft(mergedText);
							if (mergedAttachments.length > 0) {
								setTargetDraft(targetKey, { attachments: mergedAttachments });
							}
						} else {
							setTargetDraft(restoreTargetKey, {
								text: mergedText,
								...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
							});
						}
					}
					if (mountedRef.current) {
						const errMsg = botErrorMessage(err);
						lastSendErrorRef.current = errMsg;
						setActionError(errMsg);
					}
				}
				throw err;
			} finally {
				sendingRef.current = false;
				if (mountedRef.current) setSending(false);
			}
		},
		[
			activeThreadId,
			bot.id,
			bot.isMain,
			clearTargetDraft,
			clearUnreadDivider,
			compactBotContext,
			createBranch,
			deleteThread,
			editForkOrigin,
			effectiveActiveRun,
			handleCancelRun,
			onOpenDrawer,
			onOpenSideQuestion,
			recordBriefingSignal,
			scrollToBottom,
			selectThread,
			sendMessage,
			setDraft,
			setTargetDraft,
			t,
			targetKey,
		],
	);

	const handleResolveApproval = useCallback(
		async (approvalId: string, approved: boolean, choice?: string) => {
			if (resolvingApprovalsRef.current.has(approvalId)) return;
			resolvingApprovalsRef.current.add(approvalId);
			setResolvingApprovals(prev => ({ ...prev, [approvalId]: true }));
			try {
				await resolveApproval(approvalId, approved, choice);
			} catch (err) {
				setActionError(botErrorMessage(err));
			} finally {
				resolvingApprovalsRef.current.delete(approvalId);
				setResolvingApprovals(prev => {
					if (!prev[approvalId]) return prev;
					const next = { ...prev };
					delete next[approvalId];
					return next;
				});
			}
		},
		[resolveApproval],
	);

	const handleRetryPromptMessage = useCallback(
		(prompt: BotMessage) => {
			void handleSendText(prompt.content, prompt.attachments ?? [], { fromComposer: false }).catch(() => undefined);
		},
		[handleSendText],
	);

	const handleViewCardAction = useCallback(
		async (messageId: string, value: string, options?: { dismissed?: boolean }) => {
			const st = useBotHostStore.getState();
			const isDisconnected = st.hostMode !== "local" && (!st.connection || st.connectionState !== "connected");
			if (isDisconnected) {
				const msg = t("bots.error.notConnected");
				if (mountedRef.current) setActionError(msg);
				throw new Error(msg);
			}
			if (!options?.dismissed) {
				if (sendingRef.current) {
					throw new Error(t("bots.error.generic"));
				}
				// Send follow-up message BEFORE marking answered so send failure never permanently locks the card (P1-46).
				await handleSendText(value, [], { fromComposer: false });
			}
			const ok = await answerViewCard("bot", bot.id, messageId, value, options?.dismissed);
			if (!ok) {
				const latest = useBotHostStore.getState();
				const msg =
					latest.hostMode !== "local" && (!latest.connection || latest.connectionState !== "connected")
						? t("bots.error.notConnected")
						: t("bots.error.generic");
				if (mountedRef.current) setActionError(msg);
				throw new Error(msg);
			}
		},
		[answerViewCard, bot.id, handleSendText, t],
	);

	const handleAnswerDelegation = useCallback(
		async (workRef: string, answer: string) => {
			const res = await answerDelegation(workRef, answer);
			if (!res.ok && res.error && mountedRef.current) setActionError(res.error);
			return res;
		},
		[answerDelegation],
	);
	const handleSelectDelegationBot = useCallback(
		(id: string) => {
			if (onSelectBot) onSelectBot(id);
			else setActiveBotId(id);
		},
		[onSelectBot, setActiveBotId],
	);
	const handleSelectGroup = useCallback(
		(groupId: string) => {
			if (onSelectGroup) onSelectGroup(groupId);
			else setActiveTarget({ kind: "group", id: groupId });
		},
		[onSelectGroup, setActiveTarget],
	);
	const handleCancelGroupSession = useCallback(
		async (sessionId: string) => {
			try {
				await cancelGroupSession(sessionId);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
				throw err;
			}
		},
		[cancelGroupSession],
	);
	const handlePauseGroupSession = useCallback(
		async (groupId: string, sessionId: string) => {
			try {
				await pauseGroupSession(groupId, sessionId);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
				throw err;
			}
		},
		[pauseGroupSession],
	);
	const handleResumeGroupSession = useCallback(
		async (groupId: string, sessionId: string) => {
			try {
				await resumeGroupSession(groupId, sessionId);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
				throw err;
			}
		},
		[resumeGroupSession],
	);
	const handleExtendGroupSession = useCallback(
		async (groupId: string, sessionId: string, extraRounds?: number) => {
			try {
				await extendGroupSession(groupId, sessionId, extraRounds);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
				throw err;
			}
		},
		[extendGroupSession],
	);
	const handleRequestDeleteMessage = useCallback((messageId: string) => {
		setDeleteMessageTargetId(messageId);
	}, []);
	const handleConfirmDeleteMessage = useCallback(async () => {
		if (!deleteMessageTargetId || deletingMessageRef.current) return;
		const targetId = deleteMessageTargetId;
		deletingMessageRef.current = true;
		setDeletingMessage(true);
		setActionError(null);
		try {
			const ok = await deleteMessage(bot.id, targetId, activeThreadId);
			if (!ok && mountedRef.current) {
				setActionError(t("bots.error.generic"));
			}
			if (mountedRef.current) setDeleteMessageTargetId(null);
		} catch (err) {
			if (mountedRef.current) {
				setDeleteMessageTargetId(null);
				setActionError(botErrorMessage(err));
			}
		} finally {
			deletingMessageRef.current = false;
			if (mountedRef.current) setDeletingMessage(false);
		}
	}, [activeThreadId, bot.id, deleteMessage, deleteMessageTargetId, t]);
	const handleExpandGroupSession = useCallback(
		(groupId: string, sessionId?: string) => {
			const st = useBotHostStore.getState();
			const existingMsgs = st.groupMessages[groupId] ?? [];
			const hasSessionMsgs = sessionId ? existingMsgs.some(m => m.sessionId === sessionId) : existingMsgs.length > 0;
			if (!st.groupMessagesLoaded[groupId] || !hasSessionMsgs) {
				void loadGroupMessages(groupId).catch(() => undefined);
			}
		},
		[loadGroupMessages],
	);

	const handleOpenRoutines = useCallback(() => onOpenDrawer?.("routines"), [onOpenDrawer]);
	const handleToggleHandoff = useCallback((messageId: string) => {
		setExpandedHandoffs(prev => ({ ...prev, [messageId]: !prev[messageId] }));
	}, []);
	const handleLoadOlder = useCallback(async () => {
		if (hiddenEarlierCount > 0) {
			expandEarlierWindow();
			return;
		}
		const el = scrollContainerRef.current;
		const prevHeight = el?.scrollHeight ?? 0;
		const prevTop = el?.scrollTop ?? 0;
		pinnedToBottomRef.current = false;
		jumpSuppressAutoPinUntilRef.current = Date.now() + 500;
		if (scrollRafRef.current) {
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
			scrollRafRef.current = 0;
		}
		setRenderedWindowCount(prev => Math.max(prev, effectiveWindowCount) + FETCH_OLDER_WINDOW_EXPAND);
		try {
			await (activeThreadId ? loadOlderMessages(bot.id, activeThreadId) : loadOlderMessages(bot.id));
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
			return;
		}
		requestAnimationFrame(() => {
			const nextEl = scrollContainerRef.current;
			if (!nextEl) return;
			const delta = nextEl.scrollHeight - prevHeight;
			if (delta > 0) nextEl.scrollTop = prevTop + delta;
		});
	}, [activeThreadId, bot.id, effectiveWindowCount, expandEarlierWindow, hiddenEarlierCount, loadOlderMessages]);

	const handleRetryRun = async (runToRetry: BotRun | null) => {
		if (!runToRetry || sendingRef.current) return;
		if (runToRetry.routineId) {
			if (!isRetryableRoutineRun(runToRetry)) return;
			sendingRef.current = true;
			setSending(true);
			lastSendErrorRef.current = null;
			setActionError(null);
			try {
				await runRoutine(runToRetry.routineId);
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				sendingRef.current = false;
				if (mountedRef.current) setSending(false);
			}
			return;
		}
		if (retryableUserMessage) {
			await handleSendText(retryableUserMessage.content, retryableUserMessage.attachments ?? [], {
				fromComposer: false,
			}).catch(() => undefined);
		}
	};

	const handleStartBot = useCallback(async () => {
		if (startingBotRef.current) return;
		startingBotRef.current = true;
		setStartingBot(true);
		setActionError(null);
		try {
			await startBot(bot.id);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			startingBotRef.current = false;
			if (mountedRef.current) setStartingBot(false);
		}
	}, [bot.id, startBot]);

	const handleUnarchiveAndJump = useCallback(async () => {
		if (!archivedJumpBanner || unarchivingJump || typeof unarchiveThread !== "function") return;
		const banner = archivedJumpBanner;
		setUnarchivingJump(true);
		setActionError(null);
		try {
			const restored = await unarchiveThread(bot.id, banner.threadId);
			if (!mountedRef.current) return;
			const targetThreadId = restored?.id ?? banner.threadId;
			setArchivedThreads(prev => prev.filter(item => item.id !== banner.threadId));
			setArchivedJumpBanner(null);
			await selectThread(bot.id, targetThreadId);
			requestJumpToRun({ kind: "bot", id: bot.id }, banner.runId ?? "", banner.messageId, targetThreadId);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			if (mountedRef.current) setUnarchivingJump(false);
		}
	}, [archivedJumpBanner, bot.id, requestJumpToRun, selectThread, unarchiveThread, unarchivingJump]);

	const handleControlAction = async (action: "takeover" | "release") => {
		if (controlBusyRef.current) return;
		controlBusyRef.current = true;
		setControlBusy(true);
		setActionError(null);
		try {
			if (action === "takeover") await takeover(bot.id, { preserveActiveRun: hostMode !== "local" });
			else await release(bot.id);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			controlBusyRef.current = false;
			if (mountedRef.current) setControlBusy(false);
		}
	};

	const starters = bot.isMain
		? [
				{ icon: Users, label: t("bots.suggestion.team"), prompt: t("bots.suggestion.teamPrompt") },
				{ icon: CalendarClock, label: t("bots.suggestion.routine"), prompt: t("bots.suggestion.routinePrompt") },
				{ icon: Plug, label: t("bots.suggestion.connectors"), prompt: t("bots.suggestion.connectorsPrompt") },
				{
					icon: SlidersHorizontal,
					label: t("bots.suggestion.selfConfig"),
					prompt: t("bots.suggestion.selfConfigPrompt"),
				},
			]
		: [
				{ icon: Sparkles, label: t("bots.suggestion.plan"), prompt: t("bots.suggestion.planPrompt") },
				{ icon: Monitor, label: t("bots.suggestion.computer"), prompt: t("bots.suggestion.computerPrompt") },
				{ icon: CalendarClock, label: t("bots.suggestion.routine"), prompt: t("bots.suggestion.routinePrompt") },
				{
					icon: SlidersHorizontal,
					label: t("bots.suggestion.selfConfig"),
					prompt: t("bots.suggestion.selfConfigPrompt"),
				},
			];
	const showInlineOnboardingStarters =
		nonQueuedMessages.length > 0 &&
		nonQueuedMessages.every(m => m.role === "assistant" && (!m.source || m.source === "chat") && !m.runId) &&
		!showLiveTurn &&
		!visibleFailedRun &&
		!visibleCancelledRun &&
		botDelegations.length === 0 &&
		visibleBotGroupSessions.length === 0 &&
		botBriefings.length === 0 &&
		pendingDeferredApprovals.length === 0 &&
		pendingHumanRequests.length === 0 &&
		visibleQueuedUserMessages.length === 0 &&
		effectiveTranscriptFilter === "all";

	const supportsQueueControls = hostMode === "local" || hostCapabilities.includes("queue-controls");
	const supportsThreads = hostMode === "local" || hostCapabilities.includes("bot-threads");
	const canAside = hostMode === "local" || hostCapabilities.includes("bot-aside");
	const persistedQueuedRunIds = useMemo(
		() =>
			visibleQueuedUserMessages.filter(item => item.run !== null && item.message !== null).map(item => item.run!.id),
		[visibleQueuedUserMessages],
	);

	useEffect(() => {
		if (confirmDeleteThreadId && !botThreads.some(th => th.id === confirmDeleteThreadId)) {
			setConfirmDeleteThreadId(null);
		}
	}, [botThreads, confirmDeleteThreadId]);

	useEffect(() => {
		if (draggingQueuedRunId && !persistedQueuedRunIds.includes(draggingQueuedRunId)) {
			draggingQueuedRunIdRef.current = null;
			setDraggingQueuedRunId(null);
			setDragOverQueuedRunId(null);
		}
	}, [draggingQueuedRunId, persistedQueuedRunIds]);

	useEffect(() => {
		if (!editingQueuedRunId) return;
		if (!persistedQueuedRunIds.includes(editingQueuedRunId)) {
			setEditingQueuedRunId(null);
			setEditingQueuedDraft("");
		}
	}, [editingQueuedRunId, persistedQueuedRunIds]);

	const handleSteerQueuedRun = useCallback(
		async (runId: string, content: string) => {
			if (busyQueuedRunIdsRef.current.has(runId)) return;
			busyQueuedRunIdsRef.current.add(runId);
			setBusyQueuedRunIds(prev => ({ ...prev, [runId]: true }));
			try {
				await steerActiveRun(bot.id, content, { queuedRunId: runId, threadId: activeThreadId });
				if (mountedRef.current && editingQueuedRunId === runId) {
					setEditingQueuedRunId(null);
					setEditingQueuedDraft("");
				}
			} catch (err) {
				if (mountedRef.current) {
					const msg = botErrorMessage(err);
					setActionError(msg);
					useToastStore.getState().push({ variant: "error", message: msg });
				}
			} finally {
				busyQueuedRunIdsRef.current.delete(runId);
				if (mountedRef.current) {
					setBusyQueuedRunIds(prev => {
						if (!prev[runId]) return prev;
						const next = { ...prev };
						delete next[runId];
						return next;
					});
				}
			}
		},
		[activeThreadId, bot.id, editingQueuedRunId, steerActiveRun],
	);

	const handleSaveQueuedEdit = useCallback(
		async (runId: string) => {
			const nextContent = editingQueuedDraft.trim();
			if (!nextContent) return;
			if (busyQueuedRunIdsRef.current.has(runId)) return;
			busyQueuedRunIdsRef.current.add(runId);
			setBusyQueuedRunIds(prev => ({ ...prev, [runId]: true }));
			try {
				await editQueuedRun(runId, nextContent);
				if (mountedRef.current) {
					setEditingQueuedRunId(prev => (prev === runId ? null : prev));
					setEditingQueuedDraft("");
				}
			} catch (err) {
				if (mountedRef.current) {
					const msg = botErrorMessage(err);
					setActionError(msg);
					useToastStore.getState().push({ variant: "error", message: msg });
				}
			} finally {
				busyQueuedRunIdsRef.current.delete(runId);
				if (mountedRef.current) {
					setBusyQueuedRunIds(prev => {
						if (!prev[runId]) return prev;
						const next = { ...prev };
						delete next[runId];
						return next;
					});
				}
			}
		},
		[editQueuedRun, editingQueuedDraft],
	);

	const commitQueuedOrder = useCallback(
		async (reorderedIds: string[]) => {
			if (reorderingQueueRef.current) return;
			const promotedQueuedId =
				!activeRun &&
				effectiveActiveRun?.state === "queued" &&
				effectiveActiveRun.trigger === "message" &&
				!effectiveActiveRun.routineId
					? effectiveActiveRun.id
					: null;
			const nextOrder =
				promotedQueuedId && !reorderedIds.includes(promotedQueuedId)
					? [promotedQueuedId, ...reorderedIds]
					: reorderedIds;
			reorderingQueueRef.current = true;
			setReorderingQueue(true);
			try {
				await reorderQueuedRuns(bot.id, nextOrder, activeThreadId);
			} catch (err) {
				if (mountedRef.current) {
					const msg = botErrorMessage(err);
					setActionError(msg);
					useToastStore.getState().push({ variant: "error", message: msg });
				}
			} finally {
				reorderingQueueRef.current = false;
				if (mountedRef.current) setReorderingQueue(false);
			}
		},
		[activeRun, activeThreadId, bot.id, effectiveActiveRun, reorderQueuedRuns],
	);

	const handleReorderQueuedRun = useCallback(
		async (runId: string, direction: -1 | 1) => {
			const idx = persistedQueuedRunIds.indexOf(runId);
			const swapIdx = idx + direction;
			if (idx < 0 || swapIdx < 0 || swapIdx >= persistedQueuedRunIds.length) return;
			const swapped = [...persistedQueuedRunIds];
			const moved = swapped[idx]!;
			swapped[idx] = swapped[swapIdx]!;
			swapped[swapIdx] = moved;
			await commitQueuedOrder(swapped);
		},
		[commitQueuedOrder, persistedQueuedRunIds],
	);

	const handleReorderQueuedRunTo = useCallback(
		async (sourceRunId: string, targetRunId: string) => {
			const fromIdx = persistedQueuedRunIds.indexOf(sourceRunId);
			const toIdx = persistedQueuedRunIds.indexOf(targetRunId);
			if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
			const reordered = [...persistedQueuedRunIds];
			const [moved] = reordered.splice(fromIdx, 1);
			if (!moved) return;
			reordered.splice(toIdx, 0, moved);
			await commitQueuedOrder(reordered);
		},
		[commitQueuedOrder, persistedQueuedRunIds],
	);

	const handleForkQueuedRun = useCallback(
		async (runId: string) => {
			if (busyQueuedRunIdsRef.current.has(runId)) return;
			busyQueuedRunIdsRef.current.add(runId);
			setBusyQueuedRunIds(prev => ({ ...prev, [runId]: true }));
			try {
				await forkQueuedRunToBranch(runId);
				if (mountedRef.current && editingQueuedRunId === runId) {
					setEditingQueuedRunId(null);
					setEditingQueuedDraft("");
				}
			} catch (err) {
				if (mountedRef.current) {
					const msg = botErrorMessage(err);
					setActionError(msg);
					useToastStore.getState().push({ variant: "error", message: msg });
				}
			} finally {
				busyQueuedRunIdsRef.current.delete(runId);
				if (mountedRef.current) {
					setBusyQueuedRunIds(prev => {
						if (!prev[runId]) return prev;
						const next = { ...prev };
						delete next[runId];
						return next;
					});
				}
			}
		},
		[editingQueuedRunId, forkQueuedRunToBranch],
	);

	const canBranch = supportsThreads;
	const handleBranchFromMessage = useCallback(
		(messageId: string) => {
			if (!canBranch) return;
			void createBranch(bot.id, messageId).catch(err => {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			});
		},
		[bot.id, canBranch, createBranch],
	);
	const handleJumpToBranchOrigin = useCallback(() => {
		if (!activeThread) return;
		const rawParentId = activeThread.parentThreadId ?? null;
		const parentExists = rawParentId !== null && botThreads.some(th => th.id === rawParentId && !th.archived);
		const targetThreadId = parentExists ? rawParentId : null;
		const originMsgId = activeThread.branchMessageId;
		void selectThread(bot.id, targetThreadId).then(() => {
			if (originMsgId && (parentExists || rawParentId === null)) {
				requestJumpToRun({ kind: "bot", id: bot.id }, null, originMsgId, targetThreadId);
			}
		});
	}, [activeThread, bot.id, botThreads, requestJumpToRun, selectThread]);
	const handleCommitThreadRename = useCallback(
		(threadId: string) => {
			const trimmed = renameDraft.trim();
			setRenamingThreadId(null);
			if (!trimmed) return;
			void renameThread(threadId, trimmed).catch(err => {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			});
		},
		[renameDraft, renameThread],
	);

	const handleDeleteThread = useCallback(
		(threadId: string) => {
			setConfirmDeleteThreadId(null);
			void deleteThread(threadId).catch(err => {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			});
		},
		[deleteThread],
	);

	const refreshArchivedThreads = useCallback(
		async (showLoading: boolean) => {
			if (!supportsThreads || typeof listArchivedThreads !== "function") {
				if (mountedRef.current) setArchivedThreads([]);
				return;
			}
			const reqId = ++archivedReqIdRef.current;
			if (showLoading && mountedRef.current) setArchivedLoading(true);
			try {
				const list = await listArchivedThreads(bot.id);
				if (!mountedRef.current || archivedReqIdRef.current !== reqId) return;
				setArchivedThreads(Array.isArray(list) ? list : []);
			} catch (err) {
				if (!mountedRef.current || archivedReqIdRef.current !== reqId) return;
				if (showLoading) setActionError(botErrorMessage(err));
			} finally {
				if (mountedRef.current && archivedReqIdRef.current === reqId) {
					setArchivedLoading(false);
				}
			}
		},
		[bot.id, listArchivedThreads, supportsThreads],
	);

	useEffect(() => {
		setArchivedPopoverOpen(false);
		setArchivedThreads([]);
		setArchivedLoading(false);
		setRestoringThreadId(null);
		if (!workspaceActive || !supportsThreads) return;
		void refreshArchivedThreads(false);
	}, [workspaceActive, supportsThreads, refreshArchivedThreads]);

	useEffect(() => {
		if (!archivedPopoverOpen) return;
		const onMouseDown = (event: MouseEvent) => {
			if (archivedPopoverRef.current && !archivedPopoverRef.current.contains(event.target as Node)) {
				setArchivedPopoverOpen(false);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event)) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setArchivedPopoverOpen(false);
			}
		};
		document.addEventListener("mousedown", onMouseDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("mousedown", onMouseDown);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [archivedPopoverOpen]);

	const handleToggleArchivedPopover = useCallback(() => {
		setArchivedPopoverOpen(prev => {
			const next = !prev;
			if (next) void refreshArchivedThreads(true);
			return next;
		});
	}, [refreshArchivedThreads]);

	const handleArchiveThread = useCallback(
		(thread: BotThread) => {
			void archiveThread(thread.id)
				.then(() => {
					if (!mountedRef.current) return;
					setArchivedThreads(prev =>
						prev.some(item => item.id === thread.id) ? prev : [{ ...thread, archived: true }, ...prev],
					);
					void refreshArchivedThreads(false);
				})
				.catch(err => {
					if (mountedRef.current) setActionError(botErrorMessage(err));
				});
		},
		[archiveThread, refreshArchivedThreads],
	);

	const handleRestoreArchivedThread = useCallback(
		async (threadId: string) => {
			if (restoringThreadId || typeof unarchiveThread !== "function") return;
			setRestoringThreadId(threadId);
			try {
				const restored = await unarchiveThread(bot.id, threadId);
				if (!mountedRef.current) return;
				setArchivedThreads(prev => {
					const next = prev.filter(item => item.id !== threadId);
					if (next.length === 0) setArchivedPopoverOpen(false);
					return next;
				});
				if (restored?.id) {
					void selectThread(bot.id, restored.id);
				}
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				if (mountedRef.current) setRestoringThreadId(null);
			}
		},
		[bot.id, restoringThreadId, selectThread, unarchiveThread],
	);

	const showTakeoverBanner = Boolean(computer?.controlState === "waiting_human" || computer?.takeover);
	const lastTimelineItem = timelineEntries.length > 0 ? timelineEntries[timelineEntries.length - 1]!.item : null;
	const attachFirstInlineCard =
		!visibleFailedRun &&
		!visibleCancelledRun &&
		visibleQueuedUserMessages.length === 0 &&
		(showLiveTurn ||
			(lastTimelineItem !== null &&
				((lastTimelineItem.kind === "message" && lastTimelineItem.message.role === "assistant") ||
					lastTimelineItem.kind === "briefing")));
	const handleOpenConfirmReset = useCallback(() => setConfirmResetOpen(true), []);

	const handleConfirmReset = async () => {
		if (resettingSessionRef.current) return;
		resettingSessionRef.current = true;
		setResettingSession(true);
		try {
			await resetBotSession(bot.id);
			if (mountedRef.current) setConfirmResetOpen(false);
		} catch (err) {
			if (mountedRef.current) {
				setConfirmResetOpen(false);
				setActionError(botErrorMessage(err));
			}
		} finally {
			resettingSessionRef.current = false;
			if (mountedRef.current) setResettingSession(false);
		}
	};

	return (
		<section
			onDragEnter={handleDragEnter}
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
			className="relative flex h-full min-w-0 flex-1 flex-col"
		>
			{dragActive && (
				<div className="omp-drop-overlay pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-(--omp-accent) bg-(--omp-accent-dim) backdrop-blur-xs">
					<div className="flex items-center gap-2 rounded-full border border-(--omp-accent)/30 bg-(--omp-bg-elevated) px-4 py-2 text-omp-sm font-medium text-(--omp-accent) shadow-(--omp-shadow-md)">
						<Paperclip size={15} />
						<span>{t("bots.dropFilesHint")}</span>
					</div>
				</div>
			)}

			{bot.status === "stopped" && (
				<div
					data-bot-paused-banner=""
					className="flex shrink-0 items-center justify-between gap-2 border-b border-(--omp-warning)/30 bg-(--omp-warning-dim) px-4 py-2 text-omp-xs"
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

			{archivedJumpBanner && (
				<div
					data-bot-archived-jump-banner=""
					role="status"
					className="flex shrink-0 items-center justify-between gap-2 border-b border-(--omp-accent)/30 bg-(--omp-accent-dim) px-4 py-2 text-omp-xs text-(--omp-text)"
				>
					<span className="min-w-0 flex-1">
						{t("bots.jump.archivedBranchNotice", {
							title:
								archivedJumpBanner.title ??
								archivedThreads.find(th => th.id === archivedJumpBanner.threadId)?.title ??
								t("bots.branch.untitled"),
						})}
					</span>
					<div className="flex shrink-0 items-center gap-1.5">
						<Button
							size="sm"
							variant="primary"
							data-bot-archived-jump-unarchive=""
							disabled={unarchivingJump}
							onClick={() => void handleUnarchiveAndJump()}
						>
							<ArchiveRestore size={11} className="mr-1" />
							{t("bots.jump.unarchiveAndJump")}
						</Button>
						<button
							type="button"
							aria-label={t("common.close")}
							onClick={() => setArchivedJumpBanner(null)}
							className="rounded p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<X size={12} />
						</button>
					</div>
				</div>
			)}

			{/* Conditional Branch Thread Tab Strip — rendered ONLY when active or archived branch threads exist */}
			{(botThreads.length > 0 || archivedThreads.length > 0) && (
				<div
					data-bot-thread-strip=""
					className="relative flex shrink-0 items-center gap-1 border-b border-(--omp-border-muted) px-4 py-1.5"
				>
					<div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
						<button
							type="button"
							data-bot-thread-tab="main"
							aria-pressed={activeThreadId === null}
							onClick={() => void selectThread(bot.id, null)}
							className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-omp-xxs font-medium transition-colors ${
								activeThreadId === null
									? "bg-(--omp-bg-elevated) text-(--omp-text) shadow-(--omp-shadow-xs)"
									: "text-(--omp-muted) hover:bg-(--omp-selected-bg)/60 hover:text-(--omp-text)"
							}`}
						>
							<span>{t("bots.branch.mainTab")}</span>
						</button>
						{botThreads.map(thread => {
							const isCurrent = activeThreadId === thread.id;
							const isEditing = renamingThreadId === thread.id;
							return (
								<div
									key={thread.id}
									data-bot-thread-tab={thread.id}
									className={`group/tab inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-omp-xxs font-medium transition-colors ${
										isCurrent
											? "bg-(--omp-bg-elevated) text-(--omp-text) shadow-(--omp-shadow-xs)"
											: "text-(--omp-muted) hover:bg-(--omp-selected-bg)/60 hover:text-(--omp-text)"
									}`}
								>
									<GitBranch size={11} className="shrink-0 text-(--omp-accent)" />
									{isEditing ? (
										<input
											type="text"
											autoFocus
											data-bot-thread-rename-input={thread.id}
											value={renameDraft}
											onChange={e => setRenameDraft(e.target.value)}
											onBlur={() => handleCommitThreadRename(thread.id)}
											onKeyDown={e => {
												if (isImeKeyEvent(e.nativeEvent)) return;
												if (e.key === "Enter") {
													e.preventDefault();
													handleCommitThreadRename(thread.id);
												} else if (e.key === "Escape") {
													e.preventDefault();
													setRenamingThreadId(null);
												}
											}}
											className="w-28 rounded border border-(--omp-accent) bg-(--omp-input-bg) px-1 py-0 text-omp-xxs text-(--omp-text) outline-none"
										/>
									) : (
										<button
											type="button"
											aria-pressed={isCurrent}
											onClick={() => void selectThread(bot.id, thread.id)}
											onDoubleClick={() => {
												setRenamingThreadId(thread.id);
												setRenameDraft(thread.title);
											}}
											title={t("bots.branch.renameHint")}
											className="max-w-[140px] truncate text-left"
										>
											{thread.title}
										</button>
									)}
									{confirmDeleteThreadId === thread.id ? (
										<span className="inline-flex items-center gap-0.5">
											<button
												type="button"
												data-bot-thread-delete-confirm={thread.id}
												aria-label={t("common.delete")}
												title={t("common.delete")}
												onClick={() => handleDeleteThread(thread.id)}
												className="rounded bg-(--omp-error-dim) px-1 py-0.5 text-omp-xxs font-medium text-(--omp-error) hover:brightness-110"
											>
												<Check size={10} />
											</button>
											<button
												type="button"
												aria-label={t("common.cancel")}
												title={t("common.cancel")}
												onClick={() => setConfirmDeleteThreadId(null)}
												className="rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
											>
												<X size={10} />
											</button>
										</span>
									) : !isEditing ? (
										<>
											<button
												type="button"
												data-bot-thread-rename={thread.id}
												aria-label={t("bots.branch.rename")}
												title={t("bots.branch.rename")}
												onClick={() => {
													setRenamingThreadId(thread.id);
													setRenameDraft(thread.title);
												}}
												className="rounded p-0.5 text-(--omp-dim) opacity-60 transition-opacity hover:bg-(--omp-selected-bg) hover:text-(--omp-text) group-hover/tab:opacity-100 focus-visible:opacity-100"
											>
												<Pencil size={10} />
											</button>
											<button
												type="button"
												aria-label={t("bots.branch.archive")}
												title={t("bots.branch.archive")}
												onClick={() => handleArchiveThread(thread)}
												className="rounded p-0.5 text-(--omp-dim) opacity-60 transition-opacity hover:bg-(--omp-selected-bg) hover:text-(--omp-text) group-hover/tab:opacity-100"
											>
												<X size={10} />
											</button>
											<button
												type="button"
												data-bot-thread-delete={thread.id}
												aria-label={t("common.delete")}
												title={t("common.delete")}
												onClick={event => {
													if (event.shiftKey) {
														handleDeleteThread(thread.id);
													} else {
														setConfirmDeleteThreadId(thread.id);
													}
												}}
												className="rounded p-0.5 text-(--omp-dim) opacity-0 transition-opacity hover:bg-(--omp-error-dim) hover:text-(--omp-error) group-hover/tab:opacity-100 focus-visible:opacity-100"
											>
												<Trash2 size={10} />
											</button>
										</>
									) : null}
								</div>
							);
						})}
					</div>

					{/* Archived branches trigger + popover (F-14) */}
					<div ref={archivedPopoverRef} className="relative shrink-0">
						<button
							type="button"
							data-bot-archived-threads-btn=""
							aria-expanded={archivedPopoverOpen}
							aria-label={t("bots.branch.archived")}
							title={t("bots.branch.archived")}
							onClick={handleToggleArchivedPopover}
							className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-omp-xxs font-medium transition-colors ${
								archivedPopoverOpen
									? "bg-(--omp-bg-elevated) text-(--omp-text) shadow-(--omp-shadow-xs)"
									: "text-(--omp-muted) hover:bg-(--omp-selected-bg)/60 hover:text-(--omp-text)"
							}`}
						>
							<Archive size={11} className="shrink-0" />
							<span className="hidden sm:inline">{t("bots.branch.archived")}</span>
							{archivedThreads.length > 0 && (
								<span className="rounded-full bg-(--omp-selected-bg) px-1.5 py-px font-mono text-omp-xxs tabular-nums text-(--omp-text-secondary)">
									{archivedThreads.length}
								</span>
							)}
						</button>

						{archivedPopoverOpen && (
							<div
								data-bot-archived-threads-popover=""
								className="absolute right-0 top-full z-30 mt-1.5 flex w-72 flex-col gap-1.5 rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) p-2.5 text-omp-xs shadow-(--omp-shadow-lg)"
							>
								<div className="flex items-center justify-between gap-2 px-0.5 text-omp-xxs font-semibold text-(--omp-text)">
									<span className="inline-flex items-center gap-1.5">
										<Archive size={11} className="text-(--omp-accent)" />
										{t("bots.branch.archived")}
									</span>
									<button
										type="button"
										aria-label={t("common.close")}
										onClick={() => setArchivedPopoverOpen(false)}
										className="rounded p-0.5 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
									>
										<X size={11} />
									</button>
								</div>
								{archivedLoading && archivedThreads.length === 0 ? (
									<div className="flex items-center justify-center gap-1.5 py-3 text-omp-xxs text-(--omp-muted)">
										<Spinner size="sm" />
										<span>{t("common.loading")}</span>
									</div>
								) : archivedThreads.length === 0 ? (
									<div className="py-3 text-center text-omp-xxs text-(--omp-muted)">
										{t("bots.branch.archivedEmpty")}
									</div>
								) : (
									<div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
										{archivedThreads.map(th => {
											const restoring = restoringThreadId === th.id;
											return (
												<div
													key={th.id}
													data-bot-archived-thread={th.id}
													className="omp-bot-surface-subtle flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-omp-xxs"
												>
													<div className="flex min-w-0 flex-1 items-center gap-1.5">
														<GitBranch size={11} className="shrink-0 text-(--omp-muted)" />
														<span className="truncate font-medium text-(--omp-text)">{th.title}</span>
													</div>
													<button
														type="button"
														data-bot-unarchive-thread={th.id}
														disabled={restoringThreadId !== null}
														onClick={() => void handleRestoreArchivedThread(th.id)}
														className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--omp-border-muted) px-2 py-0.5 font-medium text-(--omp-accent) transition-colors hover:bg-(--omp-accent-dim) disabled:opacity-45"
													>
														{restoring ? <Spinner size="sm" /> : <ArchiveRestore size={10} />}
														<span>{t("bots.branch.restore")}</span>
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
			)}

			{/* Branch origin divider banner when viewing a branched thread */}
			{activeThread && (
				<div
					data-bot-branch-divider={activeThread.id}
					className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-(--omp-border-muted) bg-(--omp-accent-dim)/35 px-4 py-1.5 text-omp-xxs text-(--omp-text-secondary)"
				>
					<div className="flex min-w-0 items-center gap-1.5">
						<GitBranch size={12} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate font-medium text-(--omp-text)">{activeThread.title}</span>
						<button
							type="button"
							data-bot-branch-rename={activeThread.id}
							aria-label={t("bots.branch.rename")}
							title={t("bots.branch.rename")}
							onClick={() => {
								setRenamingThreadId(activeThread.id);
								setRenameDraft(activeThread.title);
							}}
							className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<Pencil size={10} />
						</button>
						<span className="hidden truncate text-(--omp-dim) sm:inline">· {t("bots.branch.filesNote")}</span>
					</div>
					{activeThread.branchMessageId && (
						<button
							type="button"
							data-bot-branch-jump-origin=""
							onClick={handleJumpToBranchOrigin}
							className="shrink-0 font-medium text-(--omp-accent) hover:underline"
						>
							{t("bots.branch.jumpOrigin")}
						</button>
					)}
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
						{onOpenDrawer && isDockerHost && (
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
					onWheel={handleWheel}
					className="omp-bot-transcript-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5"
				>
					{nonQueuedMessages.length === 0 &&
					!showLiveTurn &&
					botDelegations.length === 0 &&
					visibleBotGroupSessions.length === 0 &&
					botBriefings.length === 0 &&
					pendingDeferredApprovals.length === 0 &&
					pendingHumanRequests.length === 0 &&
					visibleQueuedUserMessages.length === 0 ? (
						awaitingInitialMessages ? (
							<div className="m-auto flex items-center justify-center py-10">
								<Spinner size="sm" />
							</div>
						) : (
							<div className="omp-msg-enter @container mx-auto my-auto flex w-full max-w-lg flex-col items-center text-center">
								<div
									onMouseEnter={() => setEmptyAvatarHovered(true)}
									onMouseLeave={() => setEmptyAvatarHovered(false)}
								>
									<BotAvatar
										botId={bot.id}
										color={bot.avatarColor}
										interactive
										shape={bot.avatarShape}
										size={72}
										state="done"
										still={!emptyAvatarHovered}
									/>
								</div>
								<h3 className="mt-4 text-omp-xl font-semibold text-(--omp-text)">
									{t("bots.chatEmptyTitle", { name: bot.name })}
								</h3>
								<p className="mt-1.5 text-omp-sm leading-relaxed text-(--omp-muted)">
									{t("bots.greeting", { name: bot.name })}
								</p>
								<div className="mt-6 grid w-full grid-cols-1 gap-2.5 @[460px]:grid-cols-2">
									{starters.map((item, idx) => {
										const StarterIcon = item.icon;
										return (
											<button
												key={item.label}
												type="button"
												disabled={sending}
												onClick={() => {
													setDraft(item.prompt);
													requestAnimationFrame(() => textareaRef.current?.focus());
												}}
												className={`omp-bot-card omp-card-interactive omp-stagger-${Math.min(idx + 1, 4)} flex items-center gap-2.5 p-3.5 text-left text-omp-xs text-(--omp-text) hover:border-(--omp-accent)/45 disabled:opacity-50`}
											>
												<StarterIcon size={14} className="shrink-0 text-(--omp-accent)" />
												<span className="min-w-0 break-words font-medium leading-snug">{item.label}</span>
											</button>
										);
									})}
								</div>
							</div>
						)
					) : (
						<div ref={transcriptContentRef} className={`mx-auto flex w-full ${colWidthClass} flex-col gap-4`}>
							{(hiddenEarlierCount > 0 || hasMoreMessages) && (
								<div className="flex justify-center">
									<Button
										size="sm"
										variant="secondary"
										disabled={loadingOlder}
										onClick={() => void handleLoadOlder()}
									>
										{loadingOlder ? t("common.loading") : t("bots.loadOlderMessages")}
									</Button>
								</div>
							)}
							{hasRoutineMessages && (
								<div className="flex justify-center">
									<div
										role="tablist"
										aria-label={t("bots.filterAll")}
										onKeyDown={event =>
											handleTablistArrowKey(event, FILTER_KEYS, transcriptFilter, next => {
												setRenderedWindowCount(INITIAL_TIMELINE_WINDOW);
												setTranscriptFilter(next);
											})
										}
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
												onClick={() => {
													setRenderedWindowCount(INITIAL_TIMELINE_WINDOW);
													setTranscriptFilter(key);
												}}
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
							{timelineEntries.length === 0 &&
								!showLiveTurn &&
								visibleQueuedUserMessages.length === 0 &&
								pendingDeferredApprovals.length === 0 &&
								pendingHumanRequests.length === 0 && (
									<div className="py-10 text-center text-omp-xs text-(--omp-muted)">
										{t("bots.filterEmpty")}
									</div>
								)}
							{windowedTimelineEntries.map(
								({ item, prevItem, rawTs: itemTs, showDateDivider, showTimeGap }, windowIdx) => {
									const effectiveShowDateDivider = showDateDivider || windowIdx === 0;
									const effectiveShowTimeGap = !effectiveShowDateDivider && showTimeGap;
									const isFresh = shouldAnimateNew && !seenTimelineIdsRef.current.has(item.id);
									const timeSeparator = effectiveShowDateDivider ? (
										<div
											data-bot-date-divider=""
											className="-my-0.5 flex items-center gap-3 text-omp-xxs font-medium text-(--omp-dim)"
										>
											<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
											<BotDateDividerText ts={itemTs} className="px-2.5 py-0.5 tabular-nums" />
											<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
										</div>
									) : effectiveShowTimeGap ? (
										<div data-bot-time-gap="" className="-my-1 flex justify-center">
											<span
												title={formatBotExactDateTime(itemTs)}
												className="rounded-full bg-(--omp-selected-bg) px-2.5 py-0.5 text-omp-xxs tabular-nums text-(--omp-dim)"
											>
												{formatClockTime(itemTs)}
											</span>
										</div>
									) : null;

									if (item.kind === "delegation-chain") {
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
													<DelegationChainCard
														delegations={item.delegations}
														botsById={botsById}
														mode={displayPrefs.delegationDisplay}
														approvals={approvals}
														onResolveApproval={handleResolveApproval}
														onAnswerDelegation={handleAnswerDelegation}
														onSelectBot={handleSelectDelegationBot}
														onInspectTeammate={onInspectTeammate}
													/>
												</div>
											</Fragment>
										);
									}
									if (item.kind === "delegation") {
										const delegation = item.delegation;
										const pendingSubApproval =
											delegation.state === "running" || delegation.state === "waiting"
												? approvals.find(a => a.botId === delegation.toBotId)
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
														onResolveApproval={handleResolveApproval}
														onAnswerDelegation={handleAnswerDelegation}
														onSelectBot={handleSelectDelegationBot}
														onInspectTeammate={onInspectTeammate}
													/>
												</div>
											</Fragment>
										);
									}
									if (item.kind === "briefing") {
										return (
											<Fragment key={item.id}>
												{timeSeparator}
												<BotInlineBriefingMessage
													briefing={item.briefing}
													bot={botsById.get(item.briefing.botId) ?? bot}
													showTimeGap={effectiveShowTimeGap}
													animateItem={isFresh}
													onQuote={handleQuoteInsert}
												/>
											</Fragment>
										);
									}
									if (item.kind === "group-session") {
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
													<BotGroupSessionCard
														session={item.session}
														botsById={botsById}
														groupMessages={sessionGroupMessagesById[item.session.groupId]}
														onOpenGroup={handleSelectGroup}
														onCancel={handleCancelGroupSession}
														onPause={handlePauseGroupSession}
														onResume={handleResumeGroupSession}
														onExtend={handleExtendGroupSession}
														onExpand={handleExpandGroupSession}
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
										activeFindMsgId === msg.id ||
										(highlightedMessageId !== null && msg.id === highlightedMessageId) ||
										(highlightedRunId !== null && msg.runId === highlightedRunId);
									const isUser = msg.role === "user";
									const settledFromLive =
										!isUser && Boolean(msg.runId && recentLiveRunIdsRef.current.has(msg.runId));
									const animateItem = isFresh && !settledFromLive;
									const visibleRunSteps = msg.runId
										? (visibleStepsByRun[msg.runId] ?? EMPTY_STEPS)
										: EMPTY_STEPS;
									const targetMsgIdForRun = displayPrefs.showToolSteps
										? firstAssistantMsgIdByRun.get(msg.runId ?? "")
										: lastAssistantMsgIdByRun.get(msg.runId ?? "");
									const isPrimaryForRun = !msg.runId || targetMsgIdForRun === msg.id;
									const showStepsAbove =
										!isUser && isPrimaryForRun && visibleRunSteps.length > 0 && msg.runId !== activeRun?.id;
									const isGroupedContinuation =
										windowIdx > 0 &&
										!isUser &&
										msg.role !== "system" &&
										!effectiveShowDateDivider &&
										!effectiveShowTimeGap &&
										!isUnreadMarker &&
										!showStepsAbove &&
										prevItem?.kind === "message" &&
										prevItem.message.role === msg.role &&
										prevItem.message.source === msg.source &&
										prevItem.message.routineName === msg.routineName &&
										(!msg.runId || !prevItem.message.runId || prevItem.message.runId === msg.runId) &&
										!msg.workRef &&
										!shouldBreakMessageGroup(prevItem.message.createdAt, msg.createdAt);

									return (
										<Fragment key={item.id}>
											{timeSeparator}
											{unreadSeparator}
											<BotMessageRow
												msg={msg}
												bot={bot}
												fromBot={msg.senderBotId ? botsById.get(msg.senderBotId) : undefined}
												showTimeGap={effectiveShowTimeGap}
												isGroupedContinuation={isGroupedContinuation}
												animateItem={animateItem}
												isHighlighted={isHighlighted}
												showStepsAbove={showStepsAbove}
												runSteps={visibleRunSteps}
												regeneratePrompt={promptByMessageId.get(msg.id) ?? null}
												handoffExpanded={Boolean(expandedHandoffs[msg.id]) || activeFindMsgId === msg.id}
												sending={sending}
												onQuote={handleQuoteInsert}
												onEdit={handleEditResend}
												onRetryPrompt={handleRetryPromptMessage}
												onBranch={canBranch ? handleBranchFromMessage : undefined}
												onDelete={handleRequestDeleteMessage}
												onViewCardAction={handleViewCardAction}
												onOpenRoutines={handleOpenRoutines}
												onToggleHandoff={handleToggleHandoff}
											/>
										</Fragment>
									);
								},
							)}

							{showInlineOnboardingStarters && (
								<div data-bot-inline-starters="" className="@container pl-[var(--omp-bot-gutter)]">
									<div className="grid w-full max-w-lg grid-cols-1 gap-2 @[420px]:grid-cols-2">
										{starters.map((item, idx) => {
											const StarterIcon = item.icon;
											return (
												<button
													key={item.label}
													type="button"
													disabled={sending}
													onClick={() => {
														setDraft(item.prompt);
														requestAnimationFrame(() => textareaRef.current?.focus());
													}}
													className={`omp-bot-card omp-card-interactive omp-stagger-${Math.min(idx + 1, 4)} flex items-center gap-2.5 px-3 py-2.5 text-left text-omp-xs text-(--omp-text) hover:border-(--omp-accent)/45 disabled:opacity-50`}
												>
													<StarterIcon size={14} className="shrink-0 text-(--omp-accent)" />
													<span className="min-w-0 break-words font-medium leading-snug">
														{item.label}
													</span>
												</button>
											);
										})}
									</div>
								</div>
							)}

							{/* Isolated live thinking / tool calls / streaming assistant turn */}
							{showLiveTurn && (
								<BotLiveTurn
									bot={bot}
									threadId={activeThreadId}
									activeRun={effectiveActiveRun}
									showToolSteps={displayPrefs.showToolSteps}
									hasPendingApproval={pendingApprovals.length > 0}
									hasError={Boolean(visibleFailedRun)}
									botsById={botsById}
								/>
							)}

							{/* Queued follow-up messages rendered BELOW the live turn with compact queue controls */}
							{visibleQueuedUserMessages.map(({ key, run, message }) => {
								const canControl = run !== null && message !== null && supportsQueueControls;
								const isEditing = canControl && editingQueuedRunId === run.id;
								const isRowBusy = Boolean(
									run && (cancellingRunIds[run.id] || busyQueuedRunIds[run.id] || reorderingQueue),
								);
								const persistedIdx = run ? persistedQueuedRunIds.indexOf(run.id) : -1;
								const showReorderControls =
									canControl && persistedQueuedRunIds.length >= 2 && persistedIdx >= 0;
								const canMoveUp = showReorderControls && persistedIdx > 0;
								const canMoveDown = showReorderControls && persistedIdx < persistedQueuedRunIds.length - 1;
								const canDragReorder = showReorderControls && !isEditing && !isRowBusy && Boolean(run);
								const isDraggingThis = Boolean(run && draggingQueuedRunId === run.id);
								const isDropTarget = Boolean(
									run && dragOverQueuedRunId === run.id && draggingQueuedRunId !== run.id,
								);
								const showForkControl = canControl && supportsThreads && visibleMessages.length > 0;
								const showSteerControl =
									canControl &&
									Boolean(
										activeRun &&
											activeRun.trigger === "message" &&
											!activeRun.routineId &&
											(!activeRun.source || activeRun.source === "chat"),
									);
								return (
									<div
										key={key}
										data-bot-queued-run={run?.id ?? message?.id}
										data-bot-queue-dragging={isDraggingThis ? "true" : undefined}
										data-bot-queue-drop-target={isDropTarget ? "true" : undefined}
										draggable={canDragReorder || undefined}
										onDragStart={
											canDragReorder && run
												? e => {
														draggingQueuedRunIdRef.current = run.id;
														setDraggingQueuedRunId(run.id);
														if (e.dataTransfer) {
															e.dataTransfer.effectAllowed = "move";
															try {
																e.dataTransfer.setData("application/x-omp-queued-run", run.id);
																e.dataTransfer.setData("text/plain", run.id);
															} catch {
																// synthetic DragEvent in tests
															}
														}
													}
												: undefined
										}
										onDragOver={
											canDragReorder && run
												? e => {
														const sourceId =
															draggingQueuedRunIdRef.current ||
															e.dataTransfer?.getData?.("application/x-omp-queued-run") ||
															"";
														if (
															!sourceId ||
															sourceId === run.id ||
															!persistedQueuedRunIds.includes(sourceId)
														) {
															return;
														}
														e.preventDefault();
														e.stopPropagation();
														if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
														if (dragOverQueuedRunId !== run.id) setDragOverQueuedRunId(run.id);
													}
												: undefined
										}
										onDragLeave={
											canDragReorder && run
												? e => {
														if (
															dragOverQueuedRunId === run.id &&
															!e.currentTarget.contains(e.relatedTarget as Node | null)
														) {
															setDragOverQueuedRunId(null);
														}
													}
												: undefined
										}
										onDrop={
											canDragReorder && run
												? e => {
														const sourceId =
															draggingQueuedRunIdRef.current ||
															e.dataTransfer?.getData?.("application/x-omp-queued-run") ||
															e.dataTransfer?.getData?.("text/plain") ||
															"";
														draggingQueuedRunIdRef.current = null;
														setDraggingQueuedRunId(null);
														setDragOverQueuedRunId(null);
														if (
															!sourceId ||
															sourceId === run.id ||
															!persistedQueuedRunIds.includes(sourceId)
														) {
															return;
														}
														e.preventDefault();
														e.stopPropagation();
														void handleReorderQueuedRunTo(sourceId, run.id);
													}
												: undefined
										}
										onDragEnd={
											canDragReorder
												? () => {
														draggingQueuedRunIdRef.current = null;
														setDraggingQueuedRunId(null);
														setDragOverQueuedRunId(null);
													}
												: undefined
										}
										tabIndex={canControl ? 0 : undefined}
										onKeyDown={
											canControl && run
												? e => {
														if (isEditing || isRowBusy || isImeKeyEvent(e.nativeEvent)) return;
														if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
														if (e.key === "ArrowUp" && canMoveUp) {
															e.preventDefault();
															void handleReorderQueuedRun(run.id, -1);
														} else if (e.key === "ArrowDown" && canMoveDown) {
															e.preventDefault();
															void handleReorderQueuedRun(run.id, 1);
														}
													}
												: undefined
										}
										className={`omp-msg-enter flex flex-col items-end gap-1 rounded-2xl transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent) ${
											canDragReorder ? "cursor-grab active:cursor-grabbing" : ""
										} ${isDraggingThis ? "opacity-55" : ""}`}
									>
										<div
											className={`flex max-w-[78%] items-start gap-2 rounded-2xl rounded-br-md border border-dashed bg-(--omp-user-msg-bg)/65 px-3.5 py-2 text-omp-md text-(--omp-text) transition-[border-color,box-shadow] ${
												isDropTarget
													? "border-(--omp-accent) ring-2 ring-(--omp-accent)/60"
													: "border-(--omp-user-msg-border)/70"
											} ${isEditing ? "w-full flex-col" : ""}`}
										>
											{isEditing && run ? (
												<div className="flex w-full flex-col gap-2">
													{message?.attachments && message.attachments.length > 0 && (
														<BotMessageAttachments attachments={message.attachments} botId={bot.id} />
													)}
													<textarea
														data-bot-queue-edit-input={run.id}
														aria-label={t("bots.queue.edit")}
														autoFocus
														rows={2}
														disabled={isRowBusy}
														value={editingQueuedDraft}
														onChange={e => setEditingQueuedDraft(e.target.value)}
														onKeyDown={e => {
															if (isImeKeyEvent(e.nativeEvent)) return;
															if (e.key === "Enter" && !e.shiftKey) {
																e.preventDefault();
																void handleSaveQueuedEdit(run.id);
															} else if (e.key === "Escape") {
																e.preventDefault();
																e.stopPropagation();
																setEditingQueuedRunId(null);
																setEditingQueuedDraft("");
															}
														}}
														className="w-full resize-y rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1.5 text-omp-sm leading-relaxed text-(--omp-text) outline-none focus:border-(--omp-accent) disabled:opacity-50"
													/>
													<div className="flex items-center justify-end gap-1.5">
														<button
															type="button"
															data-bot-queue-edit-cancel={run.id}
															disabled={isRowBusy}
															onClick={() => {
																setEditingQueuedRunId(null);
																setEditingQueuedDraft("");
															}}
															className="rounded-md px-2 py-0.5 text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
														>
															{t("bots.queue.cancelEdit")}
														</button>
														<button
															type="button"
															data-bot-queue-edit-save={run.id}
															disabled={isRowBusy || !editingQueuedDraft.trim()}
															onClick={() => void handleSaveQueuedEdit(run.id)}
															className="inline-flex items-center gap-1 rounded-md bg-(--omp-accent) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-bg-primary) transition-opacity hover:brightness-110 disabled:opacity-40"
														>
															<Check size={11} />
															<span>{t("bots.queue.saveEdit")}</span>
														</button>
													</div>
												</div>
											) : (
												<>
													<div className="flex min-w-0 flex-1 flex-col gap-2 opacity-85">
														{message?.attachments && message.attachments.length > 0 && (
															<BotMessageAttachments attachments={message.attachments} botId={bot.id} />
														)}
														{(message?.content || !message?.attachments?.length) && (
															<div className="whitespace-pre-wrap break-words">
																{message?.content || t("bots.queuedRunFallback")}
															</div>
														)}
													</div>
													{run && !canControl && (
														<button
															type="button"
															disabled={Boolean(cancellingRunIds[run.id])}
															onClick={() => void handleCancelRun(run.id)}
															aria-label={t("bots.cancelQueued")}
															title={t("bots.cancelQueued")}
															className="mt-0.5 shrink-0 rounded-full p-0.5 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
														>
															<X size={13} />
														</button>
													)}
												</>
											)}
										</div>
										<div className="flex flex-wrap items-center justify-end gap-1 px-1">
											<span className="text-omp-xxs text-(--omp-dim)">{t("bots.runState.queued")}</span>
											{canControl && run && !isEditing && (
												<div
													data-bot-queue-controls={run.id}
													className="omp-bot-surface-subtle inline-flex items-center gap-0.5 rounded-full px-1 py-0.5"
												>
													{showSteerControl && (
														<button
															type="button"
															data-bot-queue-steer={run.id}
															disabled={isRowBusy}
															onClick={() => void handleSteerQueuedRun(run.id, message?.content ?? "")}
															aria-label={t("bots.queue.steer")}
															title={t("bots.queue.steerTitle")}
															className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:bg-(--omp-accent-dim) disabled:pointer-events-none disabled:opacity-40"
														>
															<Zap size={11} />
															<span>{t("bots.queue.steer")}</span>
														</button>
													)}
													<button
														type="button"
														data-bot-queue-edit={run.id}
														disabled={isRowBusy}
														onClick={() => {
															setEditingQueuedRunId(run.id);
															setEditingQueuedDraft(message?.content ?? "");
														}}
														aria-label={t("bots.queue.edit")}
														title={t("bots.queue.edit")}
														className="inline-flex size-5 items-center justify-center rounded-full text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
													>
														<Pencil size={11} />
													</button>
													{showReorderControls && (
														<>
															<button
																type="button"
																data-bot-queue-move-up={run.id}
																disabled={isRowBusy || !canMoveUp}
																onClick={() => void handleReorderQueuedRun(run.id, -1)}
																aria-label={t("bots.queue.moveUp")}
																title={t("bots.queue.moveUp")}
																className="inline-flex size-5 items-center justify-center rounded-full text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
															>
																<ArrowUp size={11} />
															</button>
															<button
																type="button"
																data-bot-queue-move-down={run.id}
																disabled={isRowBusy || !canMoveDown}
																onClick={() => void handleReorderQueuedRun(run.id, 1)}
																aria-label={t("bots.queue.moveDown")}
																title={t("bots.queue.moveDown")}
																className="inline-flex size-5 items-center justify-center rounded-full text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
															>
																<ArrowDown size={11} />
															</button>
														</>
													)}
													{showForkControl && (
														<button
															type="button"
															data-bot-queue-fork={run.id}
															disabled={isRowBusy}
															onClick={() => void handleForkQueuedRun(run.id)}
															aria-label={t("bots.queue.forkBranch")}
															title={t("bots.queue.forkBranch")}
															className="inline-flex size-5 items-center justify-center rounded-full text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
														>
															<GitBranch size={11} />
														</button>
													)}
													<button
														type="button"
														data-bot-queue-cancel={run.id}
														disabled={isRowBusy}
														onClick={() => void handleCancelRun(run.id)}
														aria-label={t("bots.cancelQueued")}
														title={t("bots.cancelQueued")}
														className="inline-flex size-5 items-center justify-center rounded-full text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-35"
													>
														<X size={12} />
													</button>
												</div>
											)}
										</div>
									</div>
								);
							})}
						</div>
					)}

					{/* Surface recent failed run error in transcript with Retry + Dismiss */}
					{visibleFailedRun && !showLiveTurn && (
						<div
							role="alert"
							className={`mx-auto mt-4 flex w-full ${colWidthClass} items-center gap-2.5 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3.5 py-2.5 text-omp-xs text-(--omp-text)`}
						>
							<AlertTriangle size={14} className="shrink-0 text-(--omp-error)" />
							<div className="min-w-0 flex-1 break-words">
								<span>{visibleFailedRun.error}</span>
								<BotRelativeTime
									ts={visibleFailedRun.endedAt ?? visibleFailedRun.createdAt}
									className="ml-2 text-omp-xxs tabular-nums text-(--omp-muted)"
								/>
							</div>
							{canRetryFailedRun && (
								<Button
									size="sm"
									variant="secondary"
									disabled={sending}
									onClick={() => void handleRetryRun(visibleFailedRun)}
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
								onClick={() => dismissFailedRun(visibleFailedRun.id, targetKey)}
								className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<X size={13} />
							</button>
						</div>
					)}

					{/* Surface recent interrupted (cancelled) run with quick Retry + Dismiss */}
					{!visibleFailedRun && visibleCancelledRun && !showLiveTurn && (
						<div
							data-bot-interrupted=""
							className={`omp-bot-surface-subtle mx-auto mt-3 flex w-full ${colWidthClass} items-center gap-2 rounded-xl px-3 py-2 text-omp-xs text-(--omp-muted)`}
						>
							<span className="flex-1">{t("bots.runInterrupted")}</span>
							{canRetryCancelledRun && (
								<button
									type="button"
									disabled={sending}
									onClick={() => void handleRetryRun(visibleCancelledRun)}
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
								onClick={() => dismissFailedRun(visibleCancelledRun.id, targetKey)}
								className="rounded p-0.5 text-(--omp-dim) hover:text-(--omp-text)"
							>
								<X size={12} />
							</button>
						</div>
					)}

					{proposalsPresence.mounted && (
						<div className={`omp-msg-enter mx-auto mt-4 flex w-full ${colWidthClass} flex-col`}>
							{botProposals.map((proposal, idx) => (
								<Collapse key={proposal.id} open={!dismissedReceipts[proposal.id]}>
									<div className="pb-2.5">
										<RoutineProposalCard
											proposal={proposal}
											attached={attachFirstInlineCard && idx === 0}
											onDismiss={id => setDismissedReceipts(prev => ({ ...prev, [id]: true }))}
										/>
									</div>
								</Collapse>
							))}
						</div>
					)}

					{(pendingDeferredApprovals.length > 0 || settledDeferredApprovals.length > 0) && (
						<div
							data-bot-inline-deferred-approvals=""
							className={`omp-msg-enter mx-auto mt-4 flex w-full ${colWidthClass} flex-col gap-2.5`}
						>
							{pendingDeferredApprovals.map((item, idx) => {
								const ownerBot = item.botId !== bot.id ? botsById.get(item.botId) : undefined;
								return (
									<BotInlineDeferredApprovalCard
										key={item.id}
										item={item}
										sourceBotName={ownerBot?.name}
										attached={attachFirstInlineCard && !hasVisibleProposals && idx === 0}
									/>
								);
							})}
							{settledDeferredApprovals.map(item => {
								const ownerBot = item.botId !== bot.id ? botsById.get(item.botId) : undefined;
								return (
									<BotInlineDeferredApprovalCard
										key={item.id}
										item={item}
										sourceBotName={ownerBot?.name}
										showSettled
									/>
								);
							})}
						</div>
					)}

					{(pendingHumanRequests.length > 0 || settledHumanRequests.length > 0) && (
						<div
							data-bot-inline-human-requests=""
							className={`omp-msg-enter mx-auto mt-4 flex w-full ${colWidthClass} flex-col gap-2.5`}
						>
							{pendingHumanRequests.map((item, idx) => {
								const ownerBot = item.botId !== bot.id ? botsById.get(item.botId) : undefined;
								return (
									<BotInlineHumanRequestCard
										key={item.id}
										item={item}
										sourceBotName={ownerBot?.name}
										workspaceActive={workspaceActive}
										attached={
											attachFirstInlineCard &&
											!hasVisibleProposals &&
											pendingDeferredApprovals.length === 0 &&
											settledDeferredApprovals.length === 0 &&
											idx === 0
										}
									/>
								);
							})}
							{settledHumanRequests.map(item => {
								const ownerBot = item.botId !== bot.id ? botsById.get(item.botId) : undefined;
								return (
									<BotInlineHumanRequestCard
										key={item.id}
										item={item}
										sourceBotName={ownerBot?.name}
										workspaceActive={workspaceActive}
										showSettled
									/>
								);
							})}
						</div>
					)}
				</div>

				{/* Minimap turn navigator (appears automatically once 3+ user turns exist) */}
				<ConversationNavigator
					activeIndex={activeAnchorIndex}
					anchors={conversationAnchors}
					onNavigate={handleNavigateAnchor}
				/>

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
				<div className={`mx-auto flex w-full ${colWidthClass} flex-col gap-2`}>
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />

					{displayedApprovals.map(approval => {
						const hasBody = Boolean(approval.body.trim());
						if (approval.state !== "pending") {
							const outcome: BotChatCardSettledOutcome =
								approval.state === "approved"
									? "approved"
									: approval.state === "timed_out"
										? "expired"
										: "rejected";
							const outcomeLabel =
								approval.state === "approved"
									? t("bots.card.approved")
									: approval.state === "timed_out"
										? t("bots.card.expired")
										: t("bots.card.declined");
							return (
								<BotChatCard
									key={approval.id}
									title={approval.title}
									timestamp={<BotRelativeTime ts={approval.resolvedAt ?? approval.createdAt} />}
									dataAttrs={{ "data-bot-card-settled": approval.id }}
									settled={{
										outcome,
										outcomeLabel,
										detail: hasBody ? (
											<pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-omp-xxs text-(--omp-text-secondary)">
												{approval.body}
											</pre>
										) : undefined,
									}}
								/>
							);
						}
						const expanded = Boolean(expandedApprovals[approval.id]);
						const riskLabel = formatRiskReasonLabel(approval.riskReason, t);
						const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
							approval.options,
							t("bots.allow"),
							t("bots.deny"),
						);
						const primaryAllowOption = allowOptions[0];
						const secondaryAllowOptions = allowOptions.slice(1);
						return (
							<BotChatCard
								key={approval.id}
								title={approval.title}
								icon={<ShieldAlert size={15} className="text-(--omp-warning)" />}
								tone="warning"
								badges={
									<>
										{riskLabel && (
											<span className="inline-flex shrink-0 items-center rounded-full border border-(--omp-warning)/30 px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
												{riskLabel}
											</span>
										)}
										{typeof approval.expiresAt === "number" && (
											<ApprovalCountdown expiresAt={approval.expiresAt} />
										)}
									</>
								}
								actions={
									<BotCardActions>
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
											disabled={Boolean(resolvingApprovals[approval.id])}
											onClick={() =>
												void handleResolveApproval(
													approval.id,
													false,
													hasExplicitOptions ? denyLabel : undefined,
												)
											}
										>
											<X size={12} className="mr-1" />
											{denyLabel}
										</Button>
										{secondaryAllowOptions.map(option => (
											<Button
												key={option}
												size="sm"
												variant="secondary"
												disabled={Boolean(resolvingApprovals[approval.id])}
												onClick={() =>
													void handleResolveApproval(
														approval.id,
														true,
														hasExplicitOptions ? option : undefined,
													)
												}
											>
												{option}
											</Button>
										))}
										{primaryAllowOption && (
											<Button
												key={primaryAllowOption}
												size="sm"
												variant="primary"
												data-bot-card-primary=""
												disabled={Boolean(resolvingApprovals[approval.id])}
												onClick={() =>
													void handleResolveApproval(
														approval.id,
														true,
														hasExplicitOptions ? primaryAllowOption : undefined,
													)
												}
											>
												<Check size={12} className="mr-1" />
												{primaryAllowOption}
											</Button>
										)}
									</BotCardActions>
								}
							>
								{hasBody && !expanded && (
									<div className="truncate text-omp-xxs text-(--omp-muted)">{approval.body}</div>
								)}
								{hasBody && (
									<Collapse open={expanded}>
										<pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs text-(--omp-text-secondary)">
											{approval.body}
										</pre>
									</Collapse>
								)}
							</BotChatCard>
						);
					})}

					{editForkOrigin && (
						<div
							data-bot-edit-fork-banner={editForkOrigin.branchBeforeMessageId}
							className="omp-bot-surface-subtle flex items-center justify-between gap-2 rounded-xl border border-(--omp-accent)/35 px-3 py-1.5 text-omp-xxs"
						>
							<div className="flex min-w-0 items-center gap-1.5 text-(--omp-text)">
								<GitBranch size={12} className="shrink-0 text-(--omp-accent)" />
								<span className="truncate font-medium">{t("bots.editFork.banner")}</span>
								<span className="hidden truncate text-(--omp-muted) sm:inline">
									· {t("bots.editFork.hint")}
								</span>
							</div>
							<button
								type="button"
								data-bot-edit-fork-cancel=""
								onClick={() => setEditForkOrigin(null)}
								className="shrink-0 rounded-md px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								{t("bots.editFork.cancel")}
							</button>
						</div>
					)}

					<BotComposerInput
						bot={bot}
						activeThreadId={activeThreadId}
						targetKey={targetKey}
						textareaRef={textareaRef}
						composerHandleRef={composerHandleRef}
						activeRun={effectiveActiveRun}
						cancellingActiveRun={Boolean(effectiveActiveRun && cancellingRunIds[effectiveActiveRun.id])}
						sending={sending}
						sendingRef={sendingRef}
						shiftEnterToSend={shiftEnterToSend}
						onAttachFiles={attachFiles}
						onPaste={handlePaste}
						onSendText={handleSendText}
						onCancelRun={handleCancelRun}
						onOpenDrawer={onOpenDrawer}
						onOpenSideQuestion={canAside ? onOpenSideQuestion : undefined}
						onConfirmReset={handleOpenConfirmReset}
						onActionError={setActionError}
					/>
				</div>
			</div>
			<ConfirmDialog
				open={workspaceActive && confirmResetOpen}
				title={t("bots.resetConversation")}
				message={
					activeThreadId !== null ? (
						<div className="space-y-1.5">
							<p>{t("bots.resetConversationHint")}</p>
							<p data-bot-reset-in-branch-hint="" className="text-(--omp-text-secondary)">
								{t("bots.resetConversationInBranchHint")}
							</p>
						</div>
					) : (
						t("bots.resetConversationHint")
					)
				}
				warning={
					botThreads.length > 0 ? (
						<span data-bot-reset-branches-warning="">
							{t("bots.resetConversationBranchesWarning", { count: botThreads.length })}
						</span>
					) : undefined
				}
				confirmLabel={t("bots.resetConfirm")}
				busy={resettingSession}
				onCancel={() => {
					if (!resettingSession) setConfirmResetOpen(false);
				}}
				onConfirm={() => void handleConfirmReset()}
			/>
			<ConfirmDialog
				open={workspaceActive && deleteMessageTargetId !== null}
				title={t("bots.message.deleteConfirmTitle")}
				message={t("bots.message.deleteConfirm")}
				confirmLabel={t("common.delete")}
				busy={deletingMessage}
				onCancel={() => {
					if (!deletingMessage) setDeleteMessageTargetId(null);
				}}
				onConfirm={() => void handleConfirmDeleteMessage()}
			/>
		</section>
	);
}
