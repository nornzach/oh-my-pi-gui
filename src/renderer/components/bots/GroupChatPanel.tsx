import {
	AlertTriangle,
	Archive,
	ArchiveRestore,
	ArrowDown,
	ArrowUp,
	Check,
	ChevronDown,
	ChevronRight,
	Crown,
	GitBranch,
	Hand,
	Laptop,
	Lock,
	Mic,
	PanelRightOpen,
	Paperclip,
	Pause,
	Play,
	Plug,
	Plus,
	RotateCw,
	ShieldAlert,
	Sparkles,
	Square,
	Trash2,
	Users,
	X,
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
import { isCompanionParticipantId, parseCompanionParticipantRef } from "../../../shared/bot-core/group-war-room";
import { SHADOW_ADVISOR_TOOL_NAME } from "../../../shared/bot-core/shadow-advisor";
import { isHiddenBotStubMessage } from "../../../shared/bot-message-preview";
import type {
	BotApproval,
	BotAttachment,
	BotDelegation,
	BotGroup,
	BotGroupMessage,
	BotGroupSession,
	BotProfile,
	BotRoutine,
	BotRun,
	BotToolStep,
	CompanionNodeInfo,
} from "../../../shared/bot-protocol";
import { cx, escapeRegExp } from "../../lib/format";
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
import { Button, ConfirmDialog, Input, Modal, Spinner, TextArea } from "../common";
import { Collapse } from "../common/Collapse";
import { isTopmostFloatingLayer, registerFloatingLayer } from "../common/dialog-layer";
import { DictationStrip } from "../layout/DictationStrip";
import { BotAvatar, RoomAvatar } from "./avatar/BotAvatar";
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
import type { BotDrawerTab } from "./BotChatPanel";
import { BotConnectorOAuthBar } from "./BotConnectorCard";
import { BotConnectorPopover } from "./BotConnectorPopover";
import { DelegationChainCard } from "./BotDelegationTopology";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotInlineFindBar, BotMessageActionBar, useBotTranscriptFindHighlights } from "./BotMessageActions";
import { type BotSlashItem, BotSlashPopover } from "./BotSlashPopover";
import { BotViewCardRenderer } from "./BotViewCardRenderer";
import {
	ApprovalCountdown,
	type BotDrawerFocus,
	botChatWidthClass,
	buildGroupConversationAnchors,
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
import { ToolRunGroup, WorkingDots } from "./ToolRunGroup";

export interface GroupChatPanelProps {
	group: BotGroup;
	onOpenDrawer?: (tab: BotDrawerTab, focus?: BotDrawerFocus) => void;
	onOpenSideQuestion?: (question?: string) => void;
	onSelectBot?: (botId: string) => void;
	onInspectTeammate?: (botId: string) => void;
}

const SCROLL_BOTTOM_THRESHOLD = 24;
const JUMP_TO_LATEST_SHOW_THRESHOLD = 160;
const INITIAL_TIMELINE_WINDOW = 80;
const TIMELINE_WINDOW_STEP = 60;
const TOP_EXPAND_SCROLL_THRESHOLD = 160;
const FETCH_OLDER_WINDOW_EXPAND = 260;
const EMPTY_ATTACHMENTS: BotAttachment[] = [];
const EMPTY_GROUP_MESSAGES: BotGroupMessage[] = [];
const EMPTY_STREAMING_MAP: Record<string, string> = {};
const EMPTY_STEPS: BotToolStep[] = [];
const EMPTY_RUNS: BotRun[] = [];
const EMPTY_ROUTINES: BotRoutine[] = [];
const EMPTY_APPROVALS: BotApproval[] = [];
const EMPTY_DELEGATIONS: BotDelegation[] = [];
const EMPTY_GROUP_SESSIONS: BotGroupSession[] = [];
const EMPTY_COMPANION_NODES: CompanionNodeInfo[] = [];
const EMPTY_TOOL_STEPS_MAP: Record<string, BotToolStep[]> = {};
const EMPTY_STRING_LIST: string[] = [];
const MAX_GROUP_DELEGATION_ROOTS = 50;

function isGroupDelegationLive(state: BotDelegation["state"]): boolean {
	return state === "running" || state === "queued" || state === "waiting";
}

/** O(D) parent-adjacency BFS replacing O(D²) repeated linear scans. */
function collectGroupDelegations(
	allDelegations: readonly BotDelegation[],
	groupId: string,
	silentRunIds?: ReadonlySet<string>,
): BotDelegation[] {
	const liveRoots: BotDelegation[] = [];
	const settledRoots: BotDelegation[] = [];
	const childrenByParentRef = new Map<string, BotDelegation[]>();
	const supersedingByRef = new Map<string, BotDelegation[]>();
	const byWorkRef = new Map<string, BotDelegation>();
	for (const d of allDelegations) {
		if (d.fromRunId && silentRunIds?.has(d.fromRunId)) continue;
		byWorkRef.set(d.workRef, d);
		if (d.groupId === groupId) {
			if (isGroupDelegationLive(d.state)) {
				liveRoots.push(d);
			} else {
				settledRoots.push(d);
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
	const remainingCap = Math.max(0, MAX_GROUP_DELEGATION_ROOTS - liveRoots.length);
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

const GroupRelativeTime = memo(function GroupRelativeTime({ ts, className }: { ts: number; className?: string }) {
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

const GroupDateDividerText = memo(function GroupDateDividerText({ ts, className }: { ts: number; className?: string }) {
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

function escapeAttrSelector(value: string): string {
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
		return CSS.escape(value);
	}
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function textContainsMention(text: string, botName: string): boolean {
	const escaped = escapeRegExp(botName);
	const pattern = new RegExp(`(?:^|\\s)@${escaped}(?=$|[\\s,.:;!?()\\[\\]{}"'，。！？；：、])`, "i");
	return pattern.test(text);
}

const BROADCAST_MENTION_RE = /(^|\s)@(?:everyone|all|所有人)(?=$|[\s,.:;!?()[\]{}"'，。！？；：、])/giu;
const COMPANION_MENTION_RE = /(^|\s)@((?:local|companion):[^\s,.:;!?()[\]{}"'，。！？；：、]+)/gi;

function stripNonTargetMentions(
	text: string,
	targetNames: readonly string[],
	candidateNames: readonly string[],
): string {
	const targetSet = new Set(targetNames.map(n => n.trim().toLowerCase()).filter(Boolean));
	let next = text.replace(BROADCAST_MENTION_RE, "$1");
	const toStrip = [...new Set(candidateNames.map(n => n.trim()).filter(Boolean))]
		.filter(name => !targetSet.has(name.toLowerCase()))
		.sort((a, b) => b.length - a.length);
	for (const name of toStrip) {
		const escaped = escapeRegExp(name);
		const re = new RegExp(`(^|\\s)@${escaped}(?=$|[\\s,.:;!?()\\[\\]{}"'，。！？；：、])`, "gi");
		next = next.replace(re, "$1");
	}
	next = next.replace(COMPANION_MENTION_RE, (full, prefix: string, ref: string) =>
		targetSet.has(ref.toLowerCase()) ? full : prefix,
	);
	return next.replace(/[ \t]{2,}/g, " ").trim();
}

type CompanionNodeWithLocalBots = CompanionNodeInfo & {
	localBots?: ReadonlyArray<{ id?: string; name?: string; role?: string }>;
};

type MentionCandidate =
	| { kind: "everyone"; id: "__everyone__"; name: "everyone"; role?: string }
	| { kind: "bot"; id: string; name: string; role?: string; bot: BotProfile }
	| {
			kind: "companion";
			id: string;
			name: string;
			displayName: string;
			nodeLabel: string;
			role?: string;
	  };

type CompanionMentionCandidate = Extract<MentionCandidate, { kind: "companion" }>;

function resolveCompanionMentionHandle(
	msg: BotGroupMessage,
	companionMentionCandidates: readonly CompanionMentionCandidate[],
	sessionsById: ReadonlyMap<string, BotGroupSession>,
): string | undefined {
	const rawLabel = msg.companionLabel?.trim();
	if (!rawLabel) return undefined;
	const labelLower = rawLabel.toLowerCase();

	const session = msg.sessionId ? sessionsById.get(msg.sessionId) : undefined;
	if (session?.participantLabels) {
		for (const [pid, pLabel] of Object.entries(session.participantLabels)) {
			if (!isCompanionParticipantId(pid)) continue;
			if (pLabel.trim().toLowerCase() !== labelLower) continue;
			const byId = companionMentionCandidates.find(c => c.id.toLowerCase() === pid.toLowerCase());
			if (byId) return byId.name;
			const spec = parseCompanionParticipantRef(pid);
			if (spec) {
				const botToken = spec.botName?.trim() || "Chief";
				return spec.nodeId ? `local:${spec.nodeId}:${botToken}` : `local:${botToken}`;
			}
		}
	}

	const sepIdx = rawLabel.indexOf("·");
	const parsedNode = sepIdx >= 0 ? rawLabel.slice(0, sepIdx).trim() : "";
	const parsedBot = (sepIdx >= 0 ? rawLabel.slice(sepIdx + 1) : rawLabel).trim();
	const parsedNodeLower = parsedNode.toLowerCase();
	const parsedBotLower = parsedBot.toLowerCase();

	const exactCandidate = companionMentionCandidates.find(
		c =>
			c.name.toLowerCase() === labelLower ||
			c.displayName.trim().toLowerCase() === labelLower ||
			(parsedNodeLower &&
				parsedBotLower &&
				c.nodeLabel.trim().toLowerCase() === parsedNodeLower &&
				c.displayName.trim().toLowerCase() === parsedBotLower),
	);
	if (exactCandidate) return exactCandidate.name;

	if (parsedBotLower) {
		const botMatches = companionMentionCandidates.filter(c => {
			const cDisplayLower = c.displayName.trim().toLowerCase();
			if (cDisplayLower === parsedBotLower) return true;
			const cSep = cDisplayLower.indexOf("·");
			return cSep >= 0 && cDisplayLower.slice(cSep + 1).trim() === parsedBotLower;
		});
		if (botMatches.length === 1) return botMatches[0]!.name;
		if (botMatches.length > 1 && parsedNodeLower) {
			const nodeMatched = botMatches.find(
				c =>
					c.nodeLabel.trim().toLowerCase() === parsedNodeLower ||
					c.id.toLowerCase().includes(`:${parsedNodeLower}:`),
			);
			if (nodeMatched) return nodeMatched.name;
		}
	}

	const directSpec = parseCompanionParticipantRef(rawLabel);
	if (directSpec) {
		const botToken = directSpec.botName?.trim() || "Chief";
		return directSpec.nodeId ? `local:${directSpec.nodeId}:${botToken}` : `local:${botToken}`;
	}
	return `local:${parsedBot || "Chief"}`;
}

/**
 * Isolated live streaming & thinking turns for a group — sole subscriber to
 * `groupStreaming[group.id]` so 60–120fps deltas never re-render historical rows (#24, #28).
 */
const GroupLiveTurns = memo(function GroupLiveTurns({
	groupId,
	memberBots,
	botById,
	activeRunByBotId,
	showToolSteps,
	cancellingRunIds,
	onCancelRun,
	onInspectTeammate,
}: {
	groupId: string;
	memberBots: BotProfile[];
	botById: Map<string, BotProfile>;
	activeRunByBotId: Map<string, BotRun>;
	showToolSteps: boolean;
	cancellingRunIds: ReadonlySet<string>;
	onCancelRun: (runId: string) => void;
	onInspectTeammate?: (botId: string) => void;
}) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const streamingMap = useBotHostStore(s =>
		workspaceActive ? (s.groupStreaming[groupId] ?? EMPTY_STREAMING_MAP) : EMPTY_STREAMING_MAP,
	);
	const activeToolStepsByRun = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive || activeRunByBotId.size === 0) return EMPTY_TOOL_STEPS_MAP;
			const picked: Record<string, BotToolStep[]> = {};
			for (const run of activeRunByBotId.values()) {
				const steps = s.toolSteps[run.id];
				if (steps && steps.length > 0) picked[run.id] = steps;
			}
			return picked;
		}),
	);
	const groupStepsByRun = useMemo(() => {
		const map = new Map<string, BotToolStep[]>();
		for (const [runId, steps] of Object.entries(activeToolStepsByRun)) {
			const groupSteps = steps.filter(step => step.groupId === groupId);
			if (groupSteps.length > 0) map.set(runId, groupSteps);
		}
		return map;
	}, [activeToolStepsByRun, groupId]);
	const streamingEntries = useMemo(
		() => Object.entries(streamingMap).filter(([, text]) => text.length > 0),
		[streamingMap],
	);
	const runningBotEntries = useMemo(() => {
		const streamingIds = new Set(streamingEntries.map(([id]) => id));
		const entries: Array<{ botId: string; bot?: BotProfile; run: BotRun }> = [];
		const seen = new Set<string>();
		for (const member of memberBots) {
			const run = activeRunByBotId.get(member.id);
			if (run && !streamingIds.has(member.id)) {
				entries.push({ botId: member.id, bot: member, run });
				seen.add(member.id);
			}
		}
		for (const [botId, run] of activeRunByBotId) {
			if (seen.has(botId) || streamingIds.has(botId)) continue;
			entries.push({ botId, bot: botById.get(botId), run });
		}
		return entries;
	}, [memberBots, botById, activeRunByBotId, streamingEntries]);

	return (
		<>
			{runningBotEntries.map(({ botId, bot: member, run: activeRun }) => {
				const activeRunId = activeRun.id;
				const activeSteps = groupStepsByRun.get(activeRunId) ?? EMPTY_STEPS;
				const runningStep =
					activeSteps.find(step => step.state === "running") ?? activeSteps[activeSteps.length - 1];
				const isRetrying = typeof activeRun.retryAttempt === "number" && activeRun.retryAttempt > 0;
				const isCancelling = cancellingRunIds.has(activeRunId);
				const progressLabel = isRetrying
					? t("bots.retrying", {
							attempt: activeRun.retryAttempt ?? 1,
							max: activeRun.retryMaxAttempts ?? 3,
						})
					: showToolSteps
						? t("bots.thinking")
						: friendlyToolProgressLabel(runningStep, botById, t) || t("bots.thinking");
				return (
					<div key={`thinking-${botId}`} className="omp-msg-enter flex items-start gap-3">
						<div className="mt-0.5 shrink-0">
							{member ? (
								<BotAvatar
									botId={member.id}
									color={member.avatarColor}
									interactive={false}
									shape={member.avatarShape}
									size={34}
									state="working"
								/>
							) : (
								<div className="size-[34px] rounded-full bg-(--omp-selected-bg)" />
							)}
						</div>
						<div className="flex min-w-0 flex-1 flex-col gap-1.5">
							<div className="flex min-w-0 items-center gap-2">
								<span className="truncate text-omp-sm font-semibold text-(--omp-text)">
									{member?.name ?? botId}
								</span>
								{member?.role?.trim() && (
									<span className="max-w-[140px] shrink-0 truncate rounded-md bg-(--omp-selected-bg) px-1.5 py-px text-omp-xxs font-normal text-(--omp-muted)">
										{member.role.trim()}
									</span>
								)}
								{member && onInspectTeammate && (
									<button
										type="button"
										data-bot-inspect-teammate={member.id}
										onClick={() => onInspectTeammate(member.id)}
										title={t("bots.teammate.watchInSplit", { name: member.name })}
										aria-label={t("bots.teammate.watchInSplit", { name: member.name })}
										className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-accent)"
									>
										<PanelRightOpen size={11} className="shrink-0" />
										<span className="hidden sm:inline">{t("bots.teammate.splitShort")}</span>
									</button>
								)}
								<button
									type="button"
									disabled={isCancelling}
									onClick={() => onCancelRun(activeRunId)}
									title={t("bots.stopRun")}
									className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
								>
									<Square size={9} className="fill-current" />
									<span>{t("bots.stopRun")}</span>
								</button>
							</div>
							{(() => {
								const visibleActiveSteps = showToolSteps
									? activeSteps
									: activeSteps.filter(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME);
								const hasRunningVisible = visibleActiveSteps.some(step => step.state === "running");
								return (
									<>
										{visibleActiveSteps.length > 0 && <ToolRunGroup steps={visibleActiveSteps} />}
										{(isRetrying || !hasRunningVisible) && (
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
													{isRetrying && activeRun.retryReason && (
														<span className="truncate text-omp-xxs opacity-80">
															· {activeRun.retryReason}
														</span>
													)}
												</div>
											</div>
										)}
									</>
								);
							})()}
						</div>
					</div>
				);
			})}

			{streamingEntries.map(([botId, text]) => {
				const senderBot = botById.get(botId);
				const activeRunId = activeRunByBotId.get(botId)?.id;
				const activeSteps = activeRunId ? (groupStepsByRun.get(activeRunId) ?? EMPTY_STEPS) : EMPTY_STEPS;
				const visibleStreamSteps = showToolSteps
					? activeSteps
					: activeSteps.filter(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME);
				const isCancelling = Boolean(activeRunId && cancellingRunIds.has(activeRunId));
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
							<div className="flex min-w-0 items-center gap-2">
								<span className="truncate text-omp-sm font-semibold text-(--omp-text)">
									{senderBot?.name ?? botId}
								</span>
								{senderBot?.role?.trim() && (
									<span className="max-w-[140px] shrink-0 truncate rounded-md bg-(--omp-selected-bg) px-1.5 py-px text-omp-xxs font-normal text-(--omp-muted)">
										{senderBot.role.trim()}
									</span>
								)}
								{senderBot && onInspectTeammate && (
									<button
										type="button"
										data-bot-inspect-teammate={senderBot.id}
										onClick={() => onInspectTeammate(senderBot.id)}
										title={t("bots.teammate.watchInSplit", { name: senderBot.name })}
										aria-label={t("bots.teammate.watchInSplit", { name: senderBot.name })}
										className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-accent)"
									>
										<PanelRightOpen size={11} className="shrink-0" />
										<span className="hidden sm:inline">{t("bots.teammate.splitShort")}</span>
									</button>
								)}
								{activeRunId && (
									<button
										type="button"
										disabled={isCancelling}
										onClick={() => onCancelRun(activeRunId)}
										title={t("bots.stopRun")}
										className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
									>
										<Square size={9} className="fill-current" />
										<span>{t("bots.stopRun")}</span>
									</button>
								)}
							</div>
							{visibleStreamSteps.length > 0 && <ToolRunGroup steps={visibleStreamSteps} />}
							<div className="omp-streaming omp-bot-prose min-w-0 break-words text-omp-md text-(--omp-text)">
								<StreamingMarkdown content={text} smoothReveal />
							</div>
						</div>
					</div>
				);
			})}
		</>
	);
});

interface GroupMessageRowProps {
	msg: BotGroupMessage;
	senderBot?: BotProfile;
	companionMentionHandle?: string;
	attachmentBotId?: string;
	showTimeGap: boolean;
	isGroupedContinuation: boolean;
	animateItem: boolean;
	isHighlighted: boolean;
	showMsgSteps: boolean;
	msgSteps: BotToolStep[];
	retryPrompt: BotGroupMessage | null;
	sending: boolean;
	archived?: boolean;
	onQuote: (quoteMarkdown: string, mentionName?: string) => void;
	onEdit: (text: string) => void;
	onRetryBotMessage: (prompt: BotGroupMessage, botName?: string) => void;
	onViewCardAction: (messageId: string, value: string, options?: { dismissed?: boolean }) => Promise<void | boolean>;
	onInspectTeammate?: (botId: string) => void;
}

const GroupMessageRow = memo(function GroupMessageRow({
	msg,
	senderBot,
	companionMentionHandle,
	attachmentBotId,
	showTimeGap,
	isGroupedContinuation,
	animateItem,
	isHighlighted,
	showMsgSteps,
	msgSteps,
	retryPrompt,
	sending,
	archived = false,
	onQuote,
	onEdit,
	onRetryBotMessage,
	onViewCardAction,
	onInspectTeammate,
}: GroupMessageRowProps) {
	const t = useT();
	const settledClass = !animateItem && !isHighlighted ? "omp-bot-settled-row" : "";
	const companionLabel = msg.companionLabel?.trim() || null;
	const botMentionName = senderBot?.name ?? companionMentionHandle;
	const handleUserQuote = useCallback(() => onQuote(toBlockquote(msg.content)), [msg.content, onQuote]);
	const handleBotQuote = useCallback(
		() => onQuote(toBlockquote(msg.content), botMentionName),
		[botMentionName, msg.content, onQuote],
	);
	const handleEdit = useCallback(() => onEdit(msg.content), [msg.content, onEdit]);
	const handleRetry = useCallback(() => {
		if (retryPrompt) onRetryBotMessage(retryPrompt, botMentionName);
	}, [botMentionName, onRetryBotMessage, retryPrompt]);
	const handleCardAction = useCallback(
		(value: string, options?: { dismissed?: boolean }) => onViewCardAction(msg.id, value, options),
		[msg.id, onViewCardAction],
	);
	const showMarkdownContent = Boolean(
		msg.content && (!msg.viewCard || msg.content.trim() !== (msg.viewCard.title ?? "").trim()),
	);

	if (msg.senderKind === "system") {
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				className={cx(
					"omp-bot-surface-subtle ml-[var(--omp-bot-gutter)] flex items-center justify-between gap-2 px-3.5 py-2 text-omp-xs text-(--omp-muted)",
					settledClass,
					animateItem && "omp-msg-enter",
					isHighlighted && "ring-2 ring-(--omp-accent)/60",
				)}
			>
				<span data-bot-find-text="" className="min-w-0 flex-1 break-words">
					{msg.content}
				</span>
				<GroupRelativeTime ts={msg.createdAt} className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)" />
			</div>
		);
	}

	if (msg.senderKind === "user") {
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				className={cx(
					"group flex flex-col items-end gap-1",
					settledClass,
					animateItem && "omp-msg-enter",
					isHighlighted && "rounded-xl ring-2 ring-(--omp-accent)/60 p-1 -m-1",
				)}
			>
				<div className="flex max-w-[78%] flex-col gap-2 rounded-2xl rounded-br-md border border-(--omp-user-msg-border)/60 bg-(--omp-user-msg-bg) px-4 py-2.5 text-omp-md leading-relaxed text-(--omp-text)">
					<BotMessageAttachments attachments={msg.attachments} botId={attachmentBotId} />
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
						disabled={sending || archived}
						onQuote={archived ? undefined : handleUserQuote}
						onEdit={archived ? undefined : handleEdit}
					/>
					{!showTimeGap && (
						<GroupRelativeTime ts={msg.createdAt} className="text-omp-xxs tabular-nums text-(--omp-dim)" />
					)}
					{senderBot && onInspectTeammate && (
						<button
							type="button"
							data-bot-inspect-teammate={senderBot.id}
							onClick={() => onInspectTeammate(senderBot.id)}
							title={t("bots.teammate.watchInSplit", { name: senderBot.name })}
							aria-label={t("bots.teammate.watchInSplit", { name: senderBot.name })}
							className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-dim) opacity-0 transition-opacity hover:text-(--omp-accent) group-hover:opacity-100 focus-visible:opacity-100"
						>
							<PanelRightOpen size={11} className="shrink-0" />
							<span className="hidden sm:inline">{t("bots.teammate.splitShort")}</span>
						</button>
					)}
				</div>
			</div>
		);
	}

	if (isGroupedContinuation) {
		return (
			<div
				data-bot-message-id={msg.id}
				data-run-id={msg.runId ?? undefined}
				className={cx(
					"group relative -mt-2 flex flex-col gap-1.5 pl-[var(--omp-bot-gutter)]",
					settledClass,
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
				<BotMessageAttachments attachments={msg.attachments} botId={attachmentBotId} />
				{showMarkdownContent && (
					<div className="omp-bot-prose min-w-0 break-words text-omp-md text-(--omp-text)">
						<MarkdownRenderer content={msg.content} />
					</div>
				)}
				{msg.viewCard && (
					<div
						className={archived ? "pointer-events-none opacity-65" : undefined}
						aria-disabled={archived || undefined}
					>
						<BotViewCardRenderer
							key={msg.viewCard.id}
							card={msg.viewCard}
							botId={attachmentBotId}
							hideConnectorOAuthBar
							onAction={handleCardAction}
						/>
					</div>
				)}
				<BotMessageActionBar
					content={msg.content}
					disabled={sending || archived}
					onQuote={archived ? undefined : handleBotQuote}
					onRetry={!archived && retryPrompt ? handleRetry : undefined}
				/>
			</div>
		);
	}

	return (
		<div
			data-bot-message-id={msg.id}
			data-run-id={msg.runId ?? undefined}
			className={cx(
				"group flex items-start gap-3",
				settledClass,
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
				) : companionLabel ? (
					<div className="flex size-[34px] items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
						<Laptop size={16} />
					</div>
				) : (
					<div className="size-[34px] rounded-full bg-(--omp-selected-bg)" />
				)}
			</div>
			<div className="flex min-w-0 flex-1 flex-col gap-1.5">
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate text-omp-sm font-semibold text-(--omp-text)">
						{senderBot?.name ?? companionLabel ?? msg.senderBotId ?? "Bot"}
					</span>
					{senderBot?.role?.trim() ? (
						<span className="max-w-[140px] shrink-0 truncate rounded-md bg-(--omp-selected-bg) px-1.5 py-px text-omp-xxs font-normal text-(--omp-muted)">
							{senderBot.role.trim()}
						</span>
					) : companionLabel ? (
						<span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-accent)">
							<Laptop size={10} className="shrink-0" />
							<span>{t("bots.groupSession.localCompanionBadge")}</span>
						</span>
					) : null}
					{!showTimeGap && (
						<GroupRelativeTime ts={msg.createdAt} className="text-omp-xxs tabular-nums text-(--omp-dim)" />
					)}
					{senderBot && onInspectTeammate && (
						<button
							type="button"
							data-bot-inspect-teammate={senderBot.id}
							onClick={() => onInspectTeammate(senderBot.id)}
							title={t("bots.teammate.watchInSplit", { name: senderBot.name })}
							aria-label={t("bots.teammate.watchInSplit", { name: senderBot.name })}
							className="omp-bot-row inline-flex items-center gap-1 px-1.5 py-0.5 text-omp-xxs text-(--omp-dim) opacity-0 transition-opacity hover:text-(--omp-accent) group-hover:opacity-100 focus-visible:opacity-100"
						>
							<PanelRightOpen size={11} className="shrink-0" />
							<span className="hidden sm:inline">{t("bots.teammate.splitShort")}</span>
						</button>
					)}
				</div>
				{showMsgSteps && <ToolRunGroup steps={msgSteps} />}
				<BotMessageAttachments attachments={msg.attachments} botId={attachmentBotId} />
				{showMarkdownContent && (
					<div className="omp-bot-prose min-w-0 break-words text-omp-md text-(--omp-text)">
						<MarkdownRenderer content={msg.content} />
					</div>
				)}
				{msg.viewCard && (
					<div
						className={archived ? "pointer-events-none opacity-65" : undefined}
						aria-disabled={archived || undefined}
					>
						<BotViewCardRenderer
							key={msg.viewCard.id}
							card={msg.viewCard}
							botId={attachmentBotId}
							hideConnectorOAuthBar
							onAction={handleCardAction}
						/>
					</div>
				)}
				<BotMessageActionBar
					content={msg.content}
					disabled={sending || archived}
					onQuote={archived ? undefined : handleBotQuote}
					onRetry={!archived && retryPrompt ? handleRetry : undefined}
				/>
			</div>
		</div>
	);
});

interface GroupComposerHandle extends LocalDraftComposerHandle {
	insertMention: (botName: string) => void;
	clearMention: () => void;
}

interface GroupComposerInputProps {
	group: BotGroup;
	targetKey: string;
	primaryGroupBotId?: string;
	memberBots: BotProfile[];
	companionMentionCandidates: readonly CompanionMentionCandidate[];
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	composerHandleRef: RefObject<GroupComposerHandle | null>;
	hasActiveGroupRuns: boolean;
	sending: boolean;
	stopping: boolean;
	shiftEnterToSend: boolean;
	onAttachFiles: (files: FileList | File[]) => Promise<void>;
	onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
	onSendGroupContent: (
		text: string,
		attachmentsToSend?: BotAttachment[],
		options?: { fromComposer?: boolean },
	) => Promise<void>;
	onStopGroupRuns: () => Promise<void>;
	onOpenDrawer?: (tab: BotDrawerTab, focus?: BotDrawerFocus) => void;
	onOpenSideQuestion?: (question?: string) => void;
	onOpenStartRoundtable?: (initialTopic?: string) => void;
}

const GroupComposerInput = memo(function GroupComposerInput({
	group,
	targetKey,
	primaryGroupBotId,
	memberBots,
	companionMentionCandidates,
	textareaRef,
	composerHandleRef,
	hasActiveGroupRuns,
	sending,
	stopping,
	shiftEnterToSend,
	onAttachFiles,
	onPaste,
	onSendGroupContent,
	onStopGroupRuns,
	onOpenDrawer,
	onOpenSideQuestion,
	onOpenStartRoundtable,
}: GroupComposerInputProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const rpc = useTabRpc();
	const activeTabId = useTabsStore(s => s.activeTabId);
	const composerFontScale = useUiStore(s => s.composerFontScale);
	const hostMode = useBotHostStore(s => s.hostMode);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const setDisplayPrefs = useBotHostStore(s => s.setDisplayPrefs);
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const pendingAttachments = useBotHostStore(s => s.draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS);
	const pendingOAuth = useBotHostStore(s => (workspaceActive ? s.pendingOAuth : null));
	const matchingPendingOAuth =
		pendingOAuth &&
		(!pendingOAuth.botId || pendingOAuth.botId === group.adminBotId || group.memberIds.includes(pendingOAuth.botId))
			? pendingOAuth
			: null;
	const activeConnectorCount = useBotHostStore(s =>
		workspaceActive && s.connectorSnapshot && primaryGroupBotId && s.connectorSnapshotBotId === primaryGroupBotId
			? s.connectorSnapshot.connectedCount + s.connectorSnapshot.installedPluginCount
			: null,
	);
	const { draft, setDraftDebounced, setDraftImmediate, flushDraft } = useLocalDraftText(targetKey);

	const fileInputRef = useRef<HTMLInputElement>(null);
	const mentionContainerRef = useRef<HTMLDivElement>(null);
	const [mentionState, setMentionState] = useState<{ filter: string; start: number; end: number } | null>(null);
	const [mentionSelectedIdx, setMentionSelectedIdx] = useState(0);
	const [connectorsOpen, setConnectorsOpen] = useState(false);
	const [slashItems, setSlashItems] = useState<BotSlashItem[]>([]);
	const [slashSelectedIdx, setSlashSelectedIdx] = useState(0);
	const [slashDismissed, setSlashDismissed] = useState(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: clear composer popovers when switching group or host mode
	useEffect(() => {
		setMentionState(null);
		setConnectorsOpen(false);
		setSlashDismissed(false);
	}, [group.id, hostMode]);

	useEffect(() => {
		if (!workspaceActive) {
			setConnectorsOpen(false);
			setMentionState(null);
			setSlashDismissed(true);
		}
	}, [workspaceActive]);

	const setPendingAttachments = useCallback(
		(updater: BotAttachment[] | ((prev: BotAttachment[]) => BotAttachment[])) => {
			const current = useBotHostStore.getState().draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS;
			const next = typeof updater === "function" ? updater(current) : updater;
			setTargetDraft(targetKey, { attachments: next });
		},
		[setTargetDraft, targetKey],
	);

	const mentionCandidates = useMemo<MentionCandidate[]>(() => {
		if (!mentionState) return [];
		const needle = mentionState.filter.toLowerCase();
		const list: MentionCandidate[] = [];
		const totalTargets = memberBots.length + companionMentionCandidates.length;
		if (totalTargets > 1 && ("everyone".includes(needle) || "all".includes(needle))) {
			list.push({
				kind: "everyone",
				id: "__everyone__",
				name: "everyone",
				role: t("bots.groupMemberCount", { count: totalTargets }),
			});
		}
		for (const bot of memberBots) {
			if (!needle || bot.name.toLowerCase().includes(needle)) {
				list.push({ kind: "bot", id: bot.id, name: bot.name, role: bot.role, bot });
			}
		}
		for (const companion of companionMentionCandidates) {
			if (
				!needle ||
				companion.name.toLowerCase().includes(needle) ||
				companion.displayName.toLowerCase().includes(needle) ||
				companion.nodeLabel.toLowerCase().includes(needle) ||
				(companion.role?.toLowerCase().includes(needle) ?? false)
			) {
				list.push(companion);
			}
		}
		return list;
	}, [companionMentionCandidates, memberBots, mentionState, t]);

	useEffect(() => {
		setMentionSelectedIdx(prev =>
			mentionCandidates.length === 0 ? 0 : Math.min(prev, mentionCandidates.length - 1),
		);
	}, [mentionCandidates.length]);

	const mentionPopoverOpen = workspaceActive && Boolean(mentionState);
	useEffect(() => {
		if (!mentionPopoverOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			if (mentionContainerRef.current && !mentionContainerRef.current.contains(event.target as Node)) {
				setMentionState(null);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (event.key !== "Escape") return;
			if (document.querySelector('[role="dialog"], [role="menu"]')) return;
			if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
			event.preventDefault();
			event.stopPropagation();
			setMentionState(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [mentionPopoverOpen]);

	const updateMentionAtCaret = useCallback((value: string, caret: number, selectionEnd?: number) => {
		if (selectionEnd !== undefined && selectionEnd !== caret) {
			setMentionState(null);
			return;
		}
		const before = value.slice(0, caret);
		const match = before.match(/(?:^|\s)@([^\s@]*)$/);
		if (!match) {
			setMentionState(null);
			return;
		}
		const token = match[1] ?? "";
		const start = caret - token.length - 1;
		setMentionState(prev => {
			if (prev && prev.filter === token && prev.start === start && prev.end === caret) {
				return prev;
			}
			setMentionSelectedIdx(0);
			return { filter: token, start, end: caret };
		});
	}, []);

	const handleDraftChange = (value: string, caret?: number, selectionEnd?: number) => {
		useInputHistoryStore.getState().resetNav();
		if (slashDismissed) setSlashDismissed(false);
		setDraftDebounced(value);
		updateMentionAtCaret(value, caret ?? value.length, selectionEnd);
	};

	const insertMention = useCallback(
		(botName: string) => {
			const current = flushDraft();
			const active = mentionState;
			let next: string;
			let nextCaret: number;
			if (active && active.start >= 0 && active.end <= current.length && current[active.start] === "@") {
				const suffix = current.slice(active.end);
				const hasLeadingSpace = /^[ \t]/.test(suffix);
				const inserted = hasLeadingSpace ? `@${botName}` : `@${botName} `;
				next = `${current.slice(0, active.start)}${inserted}${suffix}`;
				nextCaret = active.start + inserted.length + (hasLeadingSpace ? 1 : 0);
			} else {
				const inserted = `@${botName} `;
				const spacer = current && !/\s$/.test(current) ? " " : "";
				next = `${current}${spacer}${inserted}`;
				nextCaret = next.length;
			}
			setDraftImmediate(next);
			setMentionState(null);
			requestAnimationFrame(() => {
				textareaRef.current?.focus();
				textareaRef.current?.setSelectionRange?.(nextCaret, nextCaret);
			});
		},
		[flushDraft, mentionState, setDraftImmediate, textareaRef],
	);

	composerHandleRef.current = {
		flushDraft,
		setDraftImmediate,
		insertMention,
		clearMention: () => setMentionState(null),
	};

	const handleSend = useCallback(() => {
		if (group.archived) return;
		const liveDraft = flushDraft();
		setMentionState(null);
		return onSendGroupContent(liveDraft, undefined, { fromComposer: true }).catch(() => undefined);
	}, [flushDraft, group.archived, onSendGroupContent]);

	const { dictation, canDictate } = useBotDictation({
		rpc,
		tabId: activeTabId,
		textareaRef,
		send: text => {
			const live = flushDraft();
			setMentionState(null);
			void onSendGroupContent(text || live).catch(() => undefined);
		},
		getDraft: () => flushDraft(),
		setDraft: setDraftImmediate,
	});

	const slashOpen =
		!connectorsOpen &&
		!mentionState &&
		!slashDismissed &&
		draft.startsWith("/") &&
		!draft.includes("\n") &&
		!draft.includes(" ");
	const slashQuery = slashOpen ? draft.slice(1) : "";
	useEffect(() => {
		setSlashSelectedIdx(prev => (slashItems.length === 0 ? 0 : Math.min(prev, slashItems.length - 1)));
	}, [slashItems.length]);
	useEffect(() => {
		if (!draft.startsWith("/")) {
			setSlashDismissed(false);
		} else if (!slashDismissed && !mentionState && !draft.includes("\n") && !draft.includes(" ")) {
			setConnectorsOpen(false);
		}
	}, [draft, slashDismissed, mentionState]);
	useEffect(() => {
		if (mentionState) setConnectorsOpen(false);
	}, [mentionState]);

	const handleSelectSlash = (item: BotSlashItem) => {
		setSlashDismissed(false);
		if (item.kind === "skill" && item.insertText) {
			const nextText = item.insertText;
			setDraftImmediate(nextText);
			requestAnimationFrame(() => {
				textareaRef.current?.focus();
				textareaRef.current?.setSelectionRange?.(nextText.length, nextText.length);
			});
			return;
		}
		setDraftImmediate("");
		if (item.id === "btw") {
			onOpenSideQuestion?.();
		} else if (item.id === "memory") {
			onOpenDrawer?.("memory");
		} else if (item.id === "routine") {
			onOpenDrawer?.("routines");
		} else if (item.id === "logs") {
			onOpenDrawer?.("activity", "logs");
		} else if (item.id === "stop") {
			void onStopGroupRuns();
		} else if (item.id === "roundtable") {
			onOpenStartRoundtable?.();
		} else if (item.id === "export") {
			window.dispatchEvent(new CustomEvent("omp:bots-export", { detail: { format: "markdown" } }));
		} else if (item.id === "compact") {
			void onSendGroupContent(t("bots.slash.compactPrompt"), [], { fromComposer: false }).catch(() => undefined);
		}
	};

	const cycleDelegationDisplay = () => {
		const order: Array<"compact" | "detailed" | "hidden"> = ["compact", "detailed", "hidden"];
		const idx = order.indexOf(displayPrefs.delegationDisplay);
		setDisplayPrefs({ delegationDisplay: order[(idx + 1) % order.length]! });
	};

	const hasDraftOrFiles = Boolean(draft.trim() || pendingAttachments.length > 0);

	return (
		<div ref={mentionContainerRef} className="relative">
			{mentionCandidates.length > 0 && (
				<div
					id="bot-group-mention-listbox"
					role="listbox"
					data-yields-to-dialog=""
					aria-label={t("bots.mentionPopover")}
					data-bot-mention-popover=""
					className="omp-bot-card absolute bottom-full left-0 z-20 mb-2 flex max-h-56 w-72 max-w-full flex-col gap-0.5 overflow-y-auto p-1.5 shadow-(--omp-shadow-lg)"
				>
					{mentionCandidates.map((candidate, index) => {
						const active = index === mentionSelectedIdx;
						return (
							<button
								key={candidate.id}
								type="button"
								role="option"
								aria-selected={active}
								data-bot-mention-companion={candidate.kind === "companion" ? candidate.id : undefined}
								title={
									candidate.kind === "companion"
										? `${candidate.displayName} · ${candidate.nodeLabel}${candidate.role ? ` (${candidate.role})` : ""}`
										: undefined
								}
								onMouseDown={event => {
									if (event.button === 0) event.preventDefault();
								}}
								onClick={() => insertMention(candidate.name)}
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
								) : candidate.kind === "companion" ? (
									<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
										<Laptop size={11} />
									</span>
								) : (
									<span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
										<Users size={11} />
									</span>
								)}
								<span className="truncate font-medium">@{candidate.name}</span>
								{candidate.role && (
									<span className="truncate text-omp-xxs text-(--omp-muted)">{candidate.role}</span>
								)}
								{candidate.kind === "companion" && (
									<span className="ml-auto inline-flex max-w-[110px] shrink-0 items-center gap-1 truncate rounded-md bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-accent)">
										<Laptop size={9} className="shrink-0" />
										<span className="truncate">{candidate.nodeLabel}</span>
									</span>
								)}
							</button>
						);
					})}
				</div>
			)}

			{matchingPendingOAuth && !connectorsOpen && (
				<div className="mb-2">
					<BotConnectorOAuthBar prompt={matchingPendingOAuth} compact />
				</div>
			)}

			<BotSlashPopover
				id="bot-group-slash-listbox"
				open={slashOpen}
				query={slashQuery}
				selectedIndex={slashSelectedIdx}
				scope="group"
				botId={primaryGroupBotId}
				onSelect={handleSelectSlash}
				onItemsChange={setSlashItems}
				onDismiss={() => setSlashDismissed(true)}
				onHoverIndex={setSlashSelectedIdx}
			/>
			{primaryGroupBotId && (
				<BotConnectorPopover
					open={connectorsOpen}
					botId={primaryGroupBotId}
					onClose={() => setConnectorsOpen(false)}
				/>
			)}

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
						disabled={group.archived}
						aria-label={t("bots.attachFiles")}
						title={t("bots.attachFiles")}
						onClick={() => fileInputRef.current?.click()}
						className="omp-bot-row omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
					>
						<Paperclip size={16} />
					</button>
					{primaryGroupBotId && (
						<button
							type="button"
							disabled={group.archived}
							data-bot-connector-trigger=""
							aria-label={t("bots.connectors.popoverTitle")}
							aria-expanded={connectorsOpen}
							title={t("bots.connectors.popoverTitle")}
							onClick={() => {
								setConnectorsOpen(prev => {
									const next = !prev;
									if (next) {
										setSlashDismissed(true);
										setMentionState(null);
									}
									return next;
								});
							}}
							className={cx(
								"omp-bot-row omp-pressable relative flex size-9 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40",
								connectorsOpen
									? "omp-bot-row-active text-(--omp-accent)"
									: "text-(--omp-muted) hover:text-(--omp-text)",
							)}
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
						disabled={group.archived}
						placeholder={
							group.archived
								? t("bots.group.archivedComposerHint")
								: t("bots.groupMessagePlaceholder", { name: group.name })
						}
						aria-label={
							group.archived
								? t("bots.group.archivedComposerHint")
								: t("bots.groupMessagePlaceholder", { name: group.name })
						}
						aria-expanded={
							(slashOpen && slashItems.length > 0) || mentionCandidates.length > 0 ? true : undefined
						}
						aria-controls={
							slashOpen && slashItems.length > 0
								? "bot-group-slash-listbox"
								: mentionCandidates.length > 0
									? "bot-group-mention-listbox"
									: undefined
						}
						onPaste={onPaste}
						onBlur={() => flushDraft()}
						onChange={event =>
							handleDraftChange(
								event.target.value,
								event.target.selectionStart ?? undefined,
								event.target.selectionEnd ?? undefined,
							)
						}
						onSelect={event =>
							updateMentionAtCaret(
								event.currentTarget.value,
								event.currentTarget.selectionStart ?? event.currentTarget.value.length,
								event.currentTarget.selectionEnd ?? undefined,
							)
						}
						onKeyDown={event => {
							if (isImeKeyEvent(event.nativeEvent)) return;
							if (dictation.view !== null && event.key === "Enter" && !event.shiftKey) {
								event.preventDefault();
								if (dictation.view.phase === "recording") dictation.stop();
								return;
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
								if (event.key === "Tab" || event.key === "Enter") {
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
								if (!el.value.slice(el.selectionEnd ?? el.value.length).includes("\n")) {
									const recalled = useInputHistoryStore.getState().next({ cwd: targetKey, owner: targetKey });
									if (recalled !== undefined) {
										event.preventDefault();
										setDraftImmediate(recalled);
									}
									return;
								}
							}
							const sendPressed = shiftEnterToSend
								? event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
								: event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;
							if (sendPressed) {
								event.preventDefault();
								void handleSend();
							}
						}}
						className={cx(
							"omp-bot-composer-text max-h-40 min-h-[36px] flex-1 resize-none bg-transparent py-[7px] pl-1 leading-[1.55] text-(--omp-text) placeholder:text-(--omp-dim) [field-sizing:content] focus:outline-none",
						)}
					/>
					{canDictate && (
						<button
							type="button"
							disabled={group.archived}
							aria-label={t("voice.dictation.region")}
							title={t("voice.dictation.region")}
							aria-pressed={dictation.view !== null}
							onClick={dictation.toggle}
							className={`omp-bot-row omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40 ${
								dictation.view !== null
									? "bg-(--omp-error-dim) text-(--omp-error)"
									: "text-(--omp-muted) hover:text-(--omp-text)"
							}`}
						>
							<Mic size={15} />
						</button>
					)}
					{hasActiveGroupRuns && !hasDraftOrFiles ? (
						<button
							type="button"
							disabled={stopping}
							aria-label={t("bots.stopRun")}
							title={t("bots.stopRun")}
							onClick={() => void onStopGroupRuns()}
							className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full bg-(--omp-btn-danger-bg) text-(--omp-btn-danger-text) shadow-(--omp-shadow-sm) transition-[filter,transform] duration-150 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
						>
							<Square size={12} className="fill-current" />
						</button>
					) : (
						<>
							{hasActiveGroupRuns && (
								<button
									type="button"
									disabled={stopping}
									aria-label={t("bots.stopRun")}
									title={t("bots.stopRun")}
									onClick={() => void onStopGroupRuns()}
									className="omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full border border-(--omp-error)/35 bg-(--omp-error-dim) text-(--omp-error) transition-[filter,transform] duration-150 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
								>
									<Square size={11} className="fill-current" />
								</button>
							)}
							<button
								type="button"
								aria-label={t("bots.send")}
								disabled={group.archived || !hasDraftOrFiles || sending}
								onClick={() => void handleSend()}
								className={`omp-pressable flex size-9 shrink-0 items-center justify-center rounded-full transition-[background-color,color,filter,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent) ${
									!group.archived && hasDraftOrFiles && !sending
										? "bg-(--omp-accent) text-(--omp-bg-primary) shadow-(--omp-shadow-sm) hover:brightness-110"
										: "cursor-not-allowed bg-(--omp-selected-bg) text-(--omp-dim)"
								}`}
							>
								<ArrowUp size={16} strokeWidth={2.25} />
							</button>
						</>
					)}
				</div>
				{group.archived && (
					<div
						data-group-archived-composer-hint=""
						className="border-t border-(--omp-border-muted)/55 px-3 py-1.5 text-omp-xxs text-(--omp-muted)"
					>
						{t("bots.group.archivedComposerHint")}
					</div>
				)}
				<div className="flex flex-wrap items-center justify-between gap-1 border-t border-(--omp-border-muted)/55 px-2.5 py-1.5 text-omp-xxs">
					<button
						type="button"
						onClick={cycleDelegationDisplay}
						title={t("bots.settings.delegationDisplay")}
						data-bot-group-delegation-toggle=""
						className="omp-bot-row inline-flex items-center gap-1 px-2 py-0.5 text-(--omp-muted) hover:text-(--omp-text)"
					>
						<GitBranch size={11} className="shrink-0 text-(--omp-accent)" />
						<span>
							{t(`bots.settings.delegationDisplay.${displayPrefs.delegationDisplay}` as Parameters<typeof t>[0])}
						</span>
					</button>
					<button
						type="button"
						aria-pressed={displayPrefs.showToolSteps}
						onClick={() => setDisplayPrefs({ showToolSteps: !displayPrefs.showToolSteps })}
						title={t("bots.settings.showToolSteps")}
						className={cx(
							"omp-bot-row inline-flex items-center gap-1 px-2 py-0.5",
							displayPrefs.showToolSteps ? "text-(--omp-accent)" : "text-(--omp-dim) hover:text-(--omp-text)",
						)}
					>
						<span>{t("bots.display.stepsShort")}</span>
					</button>
				</div>
			</div>
		</div>
	);
});

export function GroupChatPanel({
	group,
	onOpenDrawer,
	onOpenSideQuestion,
	onSelectBot,
	onInspectTeammate,
}: GroupChatPanelProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const workspaceActiveRef = useRef(workspaceActive);
	workspaceActiveRef.current = workspaceActive;
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const chatWidth = useUiStore(s => s.chatWidth);
	const colWidthClass = botChatWidthClass(chatWidth);
	const targetKey = `group:${group.id}`;
	const bots = useBotHostStore(s => s.bots);
	const routines = useBotHostStore(s => (workspaceActive ? s.routines : EMPTY_ROUTINES));
	const groupRuns = useBotHostStore(
		useShallow(s => (workspaceActive ? s.runs.filter(r => r.groupId === group.id) : EMPTY_RUNS)),
	);
	const relevantSilentRunIdList = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive) return EMPTY_STRING_LIST;
			const wanted = new Set<string>();
			for (const gs of s.groupSessions) {
				if (gs.groupId === group.id && gs.originRunId) wanted.add(gs.originRunId);
			}
			for (const d of s.delegations) {
				if (d.groupId === group.id && d.fromRunId) wanted.add(d.fromRunId);
			}
			const ids: string[] = [];
			for (const run of s.runs) {
				if ((run.groupId === group.id || wanted.has(run.id)) && isSilentBackgroundBotRun(run, s.routines)) {
					ids.push(run.id);
				}
			}
			return ids.length > 0 ? ids : EMPTY_STRING_LIST;
		}),
	);
	const silentAllRunIds = useMemo(() => new Set(relevantSilentRunIdList), [relevantSilentRunIdList]);
	const silentGroupRunIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of groupRuns) {
			if (isSilentBackgroundBotRun(run, routines)) set.add(run.id);
		}
		return set;
	}, [groupRuns, routines]);
	const groupSessions = useBotHostStore(
		useShallow(s =>
			workspaceActive
				? s.groupSessions.filter((gs: BotGroupSession) => gs.groupId === group.id)
				: EMPTY_GROUP_SESSIONS,
		),
	);
	const activeSession = useMemo(
		() =>
			groupSessions.find(
				gs =>
					(gs.status === "running" || gs.status === "paused") &&
					!(gs.originRunId && silentAllRunIds.has(gs.originRunId)),
			) ?? null,
		[groupSessions, silentAllRunIds],
	);
	const sessionsById = useMemo(() => {
		const map = new Map<string, BotGroupSession>();
		for (const gs of groupSessions) map.set(gs.id, gs);
		return map;
	}, [groupSessions]);
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const rawDelegations = useBotHostStore(s =>
		workspaceActive && s.displayPrefs.delegationDisplay !== "hidden" ? s.delegations : EMPTY_DELEGATIONS,
	);
	const delegations = useMemo(
		() => collectGroupDelegations(rawDelegations, group.id, silentAllRunIds),
		[rawDelegations, group.id, silentAllRunIds],
	);
	const allApprovals = useBotHostStore(s => (workspaceActive ? s.approvals : EMPTY_APPROVALS));
	const approvals = useMemo(() => allApprovals.filter(a => a.state === "pending"), [allApprovals]);
	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const answerDelegation = useBotHostStore(s => s.answerDelegation);
	const setActiveBotId = useBotHostStore(s => s.setActiveBotId);
	const rawMessages = useBotHostStore(s => s.groupMessages[group.id]);
	const groupMessagesLoaded = useBotHostStore(s => Boolean(s.groupMessagesLoaded[group.id]));
	const hasMoreGroupMessages = useBotHostStore(s => Boolean(s.hasMoreGroupMessages[group.id]));
	const loadingOlder = useBotHostStore(s => Boolean(s.loadingOlderByTarget[targetKey]));
	const messages = rawMessages ?? EMPTY_GROUP_MESSAGES;
	const hasGroupStreaming = useBotHostStore(s => {
		if (!workspaceActive) return false;
		const map = s.groupStreaming[group.id];
		if (!map) return false;
		for (const val of Object.values(map)) {
			if (val.length > 0) return true;
		}
		return false;
	});
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const companionNodes = useBotHostStore(s => (s.hostMode === "remote" ? s.companionNodes : EMPTY_COMPANION_NODES));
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
	const awaitingInitialMessages = !groupMessagesLoaded && canAwaitInitialMessages;
	const dismissedFailedRunIds = useBotHostStore(s => s.dismissedFailedRunIds);
	const unreadDividerMessageId = useBotHostStore(s => s.unreadDividerMessageIdByTarget[targetKey]);
	const jumpToRunRequest = useBotHostStore(s => s.jumpToRunRequest);
	const sendGroupMessage = useBotHostStore(s => s.sendGroupMessage);
	const loadOlderGroupMessages = useBotHostStore(s => s.loadOlderGroupMessages);
	const answerViewCard = useBotHostStore(s => s.answerViewCard);
	const cancelRun = useBotHostStore(s => s.cancelRun);
	const startGroupSession = useBotHostStore(s => s.startGroupSession);
	const pauseGroupSession = useBotHostStore(s => s.pauseGroupSession);
	const resumeGroupSession = useBotHostStore(s => s.resumeGroupSession);
	const extendGroupSession = useBotHostStore(s => s.extendGroupSession);
	const cancelGroupSession = useBotHostStore(s => s.cancelGroupSession);
	const clearGroupMessages = useBotHostStore(s => s.clearGroupMessages);
	const archiveGroup = useBotHostStore(s => s.archiveGroup);
	const transferGroupOwner = useBotHostStore(s => s.transferGroupOwner);
	const storeGroupOwnerId = useBotHostStore(s => s.groups.find(g => g.id === group.id)?.ownerBotId ?? null);
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const clearTargetDraft = useBotHostStore(s => s.clearTargetDraft);
	const lateConfirmedSend = useBotHostStore(s => s.lateConfirmedSendsByTarget[targetKey]);
	const ackLateConfirmedSend = useBotHostStore(s => s.ackLateConfirmedSend);
	const dismissFailedRun = useBotHostStore(s => s.dismissFailedRun);
	const clearUnreadDivider = useBotHostStore(s => s.clearUnreadDivider);
	const clearJumpToRun = useBotHostStore(s => s.clearJumpToRun);

	const composerHandleRef = useRef<GroupComposerHandle | null>(null);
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
	const [stopping, setStopping] = useState(false);
	const [stoppingSession, setStoppingSession] = useState(false);
	const [sessionActionBusy, setSessionActionBusy] = useState(false);
	const [resumeGuidance, setResumeGuidance] = useState("");
	const [startRoundtableOpen, setStartRoundtableOpen] = useState(false);
	const [roundtableTopic, setRoundtableTopic] = useState("");
	const [roundtableOpening, setRoundtableOpening] = useState("");
	const [roundtableMaxRoundsDraft, setRoundtableMaxRoundsDraft] = useState("3");
	const [roundtableParticipants, setRoundtableParticipants] = useState<string[]>([]);
	const [roundtableModalError, setRoundtableModalError] = useState<string | null>(null);
	const [startingRoundtable, setStartingRoundtable] = useState(false);
	const [confirmClearHistoryOpen, setConfirmClearHistoryOpen] = useState(false);
	const [clearingHistory, setClearingHistory] = useState(false);
	const [restoringArchive, setRestoringArchive] = useState(false);
	const [ownerMenuOpen, setOwnerMenuOpen] = useState(false);
	const [transferringOwner, setTransferringOwner] = useState(false);
	const [localOwnerOverride, setLocalOwnerOverride] = useState<{
		groupId: string;
		baseOwnerId: string | null;
		ownerBotId: string;
	} | null>(null);
	const [cancellingRunIds, setCancellingRunIds] = useState<Set<string>>(() => new Set());
	const sendingCountRef = useRef(0);
	const composerSendingRef = useRef(false);
	const stoppingRef = useRef(false);
	const stoppingSessionRef = useRef(false);
	const sessionActionBusyRef = useRef(false);
	const startingRoundtableRef = useRef(false);
	const clearingHistoryRef = useRef(false);
	const restoringArchiveRef = useRef(false);
	const transferringOwnerRef = useRef(false);
	const ownerMenuRef = useRef<HTMLDivElement>(null);
	const ownerTriggerRef = useRef<HTMLButtonElement>(null);
	const ownerPopoverRef = useRef<HTMLDivElement>(null);
	const cancellingRunIdsRef = useRef<Set<string>>(new Set());
	const mountedRef = useRef(true);
	const dragDepthRef = useRef(0);
	const [actionError, setActionError] = useState<string | null>(null);
	const lastSendErrorRef = useRef<string | null>(null);
	const botById = useMemo(() => {
		const map = new Map<string, BotProfile>();
		for (const bot of bots) map.set(bot.id, bot);
		return map;
	}, [bots]);
	const primaryGroupBotId =
		(group.adminBotId && botById.has(group.adminBotId) ? group.adminBotId : undefined) ??
		bots.find(b => group.memberIds.includes(b.id))?.id;
	const [showJumpToLatest, setShowJumpToLatest] = useState(false);
	const [unseenBelowCount, setUnseenBelowCount] = useState(0);
	const [renderedWindowCount, setRenderedWindowCount] = useState(INITIAL_TIMELINE_WINDOW);
	const pendingWindowScrollAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);
	const [expandedApprovals, setExpandedApprovals] = useState<Record<string, boolean>>({});
	const [resolvingApprovals, setResolvingApprovals] = useState<Record<string, boolean>>({});
	const resolvingApprovalsRef = useRef<Set<string>>(new Set());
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

	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const savedScrollTopRef = useRef<number | null>(null);
	const prevWorkspaceActiveRef = useRef(workspaceActive);
	const transcriptContentRef = useRef<HTMLDivElement>(null);
	const pinnedToBottomRef = useRef(true);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const seenMessageIdsRef = useRef<Set<string>>(new Set());
	const seenPendingApprovalIdsRef = useRef<Set<string>>(new Set());
	const hydratedRef = useRef(false);
	const recentLiveRunIdsRef = useRef<Set<string>>(new Set());
	const scrolledUnreadIdRef = useRef<string | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: clear transient UI state when group or host mode changes without remount
	useEffect(() => {
		lastSendErrorRef.current = null;
		setActionError(null);
		setFindOpen(false);
		setFindQuery("");
		setExpandedApprovals({});
		setPendingJumpTarget(null);
		setHighlightedRunId(null);
		setHighlightedMessageId(null);
		setRenderedWindowCount(INITIAL_TIMELINE_WINDOW);
		pendingWindowScrollAnchorRef.current = null;
		savedScrollTopRef.current = null;
		dragDepthRef.current = 0;
		setDragActive(false);
		stoppingSessionRef.current = false;
		setStoppingSession(false);
		sessionActionBusyRef.current = false;
		setSessionActionBusy(false);
		setResumeGuidance("");
		setStartRoundtableOpen(false);
		setRoundtableTopic("");
		setRoundtableOpening("");
		setRoundtableMaxRoundsDraft("3");
		setRoundtableParticipants([]);
		setRoundtableModalError(null);
		startingRoundtableRef.current = false;
		setStartingRoundtable(false);
		setConfirmClearHistoryOpen(false);
		clearingHistoryRef.current = false;
		setClearingHistory(false);
		restoringArchiveRef.current = false;
		setRestoringArchive(false);
		stoppingRef.current = false;
		setStopping(false);
		seenMessageIdsRef.current.clear();
		seenPendingApprovalIdsRef.current.clear();
		hydratedRef.current = false;
		recentLiveRunIdsRef.current.clear();
		pinnedToBottomRef.current = true;
		scrolledUnreadIdRef.current = null;
	}, [group.id, hostMode]);

	// Reconcile false-timeout sends: if WS group.message.created later confirms an uncertain send,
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

	useEffect(() => {
		if (!targetKey) return;
		void useInputHistoryStore.getState().hydrate();
		useInputHistoryStore.getState().resetNav();
		return () => useInputHistoryStore.getState().resetNav();
	}, [targetKey]);

	const visibleGroupMsgs = useMemo(() => messages.filter(msg => !isHiddenBotStubMessage(msg)), [messages]);

	const memberBots = useMemo(() => bots.filter(b => group.memberIds.includes(b.id)), [bots, group.memberIds]);

	const companionMentionCandidates = useMemo<CompanionMentionCandidate[]>(() => {
		if (hostMode !== "remote") return [];
		const list: CompanionMentionCandidate[] = [];
		const seenKeys = new Set<string>();
		const nodeById = new Map<string, CompanionNodeWithLocalBots>();
		const onlineLocalBotNodes: CompanionNodeWithLocalBots[] = [];
		for (const rawNode of companionNodes as CompanionNodeWithLocalBots[]) {
			nodeById.set(rawNode.deviceId.toLowerCase(), rawNode);
			const hasExplicitBots = Array.isArray(rawNode.localBots) && rawNode.localBots.length > 0;
			if (rawNode.online && (hasExplicitBots || rawNode.capabilities.includes("local_bot"))) {
				onlineLocalBotNodes.push(rawNode);
			}
		}
		const multiOnlineNodes = onlineLocalBotNodes.length > 1;
		const pushCompanion = (candidate: CompanionMentionCandidate) => {
			const dedupeKey = candidate.name.toLowerCase();
			if (seenKeys.has(dedupeKey)) return;
			seenKeys.add(dedupeKey);
			list.push(candidate);
		};

		for (const node of onlineLocalBotNodes) {
			const nodeLabel = node.hostname?.trim() || node.deviceId;
			const explicitBots = (node.localBots ?? []).filter(
				item => typeof item?.name === "string" && item.name.trim().length > 0,
			);
			if (explicitBots.length > 0) {
				for (const localBot of explicitBots) {
					const botName = localBot.name!.trim();
					const handle = multiOnlineNodes ? `local:${node.deviceId}:${botName}` : `local:${botName}`;
					pushCompanion({
						kind: "companion",
						id: `companion:${node.deviceId.toLowerCase()}:${(localBot.id ?? botName).toLowerCase()}`,
						name: handle,
						displayName: botName,
						nodeLabel,
						role: localBot.role?.trim() || undefined,
					});
				}
			} else {
				const handle = multiOnlineNodes ? `local:${node.deviceId}:Chief` : "local:Chief";
				pushCompanion({
					kind: "companion",
					id: `companion:${node.deviceId.toLowerCase()}:chief`,
					name: handle,
					displayName: "Chief",
					nodeLabel,
				});
			}
		}

		// Also include companion participant refs already present in group members or group roundtable sessions.
		const refEntries: Array<{ pid: string; label?: string; explicitMember: boolean }> = [];
		for (const memberId of group.memberIds) {
			if (isCompanionParticipantId(memberId)) {
				refEntries.push({ pid: memberId, explicitMember: true });
			}
		}
		for (const session of groupSessions) {
			for (const pid of session.participantIds) {
				if (isCompanionParticipantId(pid)) {
					refEntries.push({
						pid,
						label: session.participantLabels?.[pid],
						explicitMember: false,
					});
				}
			}
		}
		for (const entry of refEntries) {
			const spec = parseCompanionParticipantRef(entry.pid);
			if (!spec) continue;
			const matchedNode = spec.nodeId
				? nodeById.get(spec.nodeId.toLowerCase())
				: onlineLocalBotNodes.length === 1
					? onlineLocalBotNodes[0]
					: undefined;
			if (!entry.explicitMember) {
				if (matchedNode && !matchedNode.online) continue;
				if (!matchedNode && onlineLocalBotNodes.length === 0) continue;
			}
			const botName = spec.botName?.trim() || "Chief";
			const handle =
				spec.nodeId && (multiOnlineNodes || matchedNode) ? `local:${spec.nodeId}:${botName}` : `local:${botName}`;
			const nodeLabel = matchedNode?.hostname?.trim() || spec.nodeId || t("bots.groupSession.localCompanionBadge");
			pushCompanion({
				kind: "companion",
				id: spec.id,
				name: handle,
				displayName: entry.label?.trim() || botName,
				nodeLabel,
			});
		}
		return list;
	}, [companionNodes, group.memberIds, groupSessions, hostMode, t]);

	const activeRunByBotId = useMemo(() => {
		const map = new Map<string, BotRun>();
		for (const run of groupRuns) {
			if (run.state === "running" && !isSilentBackgroundBotRun(run, routines) && !map.has(run.botId)) {
				map.set(run.botId, run);
			}
		}
		return map;
	}, [groupRuns, routines]);
	const activeRunIds = useMemo(() => new Set([...activeRunByBotId.values()].map(r => r.id)), [activeRunByBotId]);
	const settledGroupToolSteps = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive) return EMPTY_TOOL_STEPS_MAP;
			const showAll = s.displayPrefs.showToolSteps;
			let hasAny = false;
			const picked: Record<string, BotToolStep[]> = {};
			for (const [runId, steps] of Object.entries(s.toolSteps)) {
				if (steps.length === 0 || activeRunIds.has(runId) || silentGroupRunIds.has(runId)) continue;
				if (steps[0]?.groupId === group.id || steps.some(step => step.groupId === group.id)) {
					if (showAll || steps.some(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME)) {
						picked[runId] = steps;
						hasAny = true;
					}
				}
			}
			return hasAny ? picked : EMPTY_TOOL_STEPS_MAP;
		}),
	);
	const groupStepsByRun = useMemo(() => {
		const map = new Map<string, BotToolStep[]>();
		for (const [runId, steps] of Object.entries(settledGroupToolSteps)) {
			const groupSteps =
				steps[0]?.groupId === group.id && steps.every(step => step.groupId === group.id)
					? steps
					: steps.filter(step => step.groupId === group.id);
			if (groupSteps.length > 0) map.set(runId, groupSteps);
		}
		return map;
	}, [settledGroupToolSteps, group.id]);

	const visibleGroupStepsByRun = useMemo(() => {
		if (displayPrefs.showToolSteps) return groupStepsByRun;
		const map = new Map<string, BotToolStep[]>();
		for (const [runId, steps] of groupStepsByRun.entries()) {
			const advisorOnly = steps.filter(step => step.toolName === SHADOW_ADVISOR_TOOL_NAME);
			if (advisorOnly.length > 0) map.set(runId, advisorOnly);
		}
		return map;
	}, [groupStepsByRun, displayPrefs.showToolSteps]);

	const { firstBotMsgIdByRun, lastBotMsgIdByRun } = useMemo(() => {
		const first = new Map<string, string>();
		const last = new Map<string, string>();
		for (const msg of visibleGroupMsgs) {
			if (msg.senderKind === "bot" && msg.runId) {
				if (!first.has(msg.runId)) first.set(msg.runId, msg.id);
				last.set(msg.runId, msg.id);
			}
		}
		return { firstBotMsgIdByRun: first, lastBotMsgIdByRun: last };
	}, [visibleGroupMsgs]);

	const queuedGroupRuns = useMemo(
		() =>
			groupRuns
				.filter(run => run.state === "queued" && !isSilentBackgroundBotRun(run, routines))
				.sort((a, b) => a.createdAt - b.createdAt),
		[groupRuns, routines],
	);

	const activeGroupRuns = useMemo(
		() =>
			groupRuns.filter(
				run => (run.state === "running" || run.state === "queued") && !isSilentBackgroundBotRun(run, routines),
			),
		[groupRuns, routines],
	);

	const waitingLockRuns = useMemo(() => {
		const out: Array<{ run: BotRun; lock: NonNullable<BotRun["waitingOnResource"]>; botName: string }> = [];
		const seen = new Set<string>();
		for (const run of activeGroupRuns) {
			if (!run.waitingOnResource || seen.has(run.id)) continue;
			seen.add(run.id);
			out.push({
				run,
				lock: run.waitingOnResource,
				botName: botById.get(run.botId)?.name ?? run.botId,
			});
		}
		return out;
	}, [activeGroupRuns, botById]);

	const rawOwnerBotId = activeSession?.ownerBotId ?? group.ownerBotId ?? storeGroupOwnerId ?? group.adminBotId ?? null;
	useEffect(() => {
		if (!localOwnerOverride) return;
		if (localOwnerOverride.groupId !== group.id || rawOwnerBotId === localOwnerOverride.ownerBotId) {
			setLocalOwnerOverride(null);
		}
	}, [group.id, localOwnerOverride, rawOwnerBotId]);
	const ownerBotId =
		localOwnerOverride && localOwnerOverride.groupId === group.id && localOwnerOverride.baseOwnerId === rawOwnerBotId
			? localOwnerOverride.ownerBotId
			: rawOwnerBotId;
	const ownerBot = useMemo(
		() => (ownerBotId ? (memberBots.find(m => m.id === ownerBotId) ?? botById.get(ownerBotId) ?? null) : null),
		[ownerBotId, memberBots, botById],
	);
	const hasOwnerBot = Boolean(ownerBot);
	const canReassignOwner =
		memberBots.length > 1 && (hostMode === "local" || hostCapabilities.includes("group-ownership"));

	const closeOwnerMenu = useCallback(() => setOwnerMenuOpen(false), []);

	useEffect(() => {
		if (!workspaceActive || !canReassignOwner || !hasOwnerBot) closeOwnerMenu();
	}, [workspaceActive, canReassignOwner, hasOwnerBot, closeOwnerMenu]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: close owner popover when switching groups
	useEffect(() => {
		closeOwnerMenu();
	}, [group.id, closeOwnerMenu]);

	useEffect(() => {
		if (!ownerMenuOpen || !canReassignOwner || !hasOwnerBot) return;
		const unregister = registerFloatingLayer(ownerPopoverRef.current, ownerTriggerRef.current, closeOwnerMenu);
		const onMouseDown = (event: MouseEvent) => {
			if (ownerMenuRef.current && !ownerMenuRef.current.contains(event.target as Node)) {
				closeOwnerMenu();
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !isImeKeyEvent(event)) {
				if (ownerPopoverRef.current && !isTopmostFloatingLayer(ownerPopoverRef.current)) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				closeOwnerMenu();
				ownerTriggerRef.current?.focus();
			}
		};
		document.addEventListener("mousedown", onMouseDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			unregister();
			document.removeEventListener("mousedown", onMouseDown);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [ownerMenuOpen, canReassignOwner, hasOwnerBot, closeOwnerMenu]);

	const handleTransferOwner = useCallback(
		async (nextOwnerId: string) => {
			setOwnerMenuOpen(false);
			if (!canReassignOwner || nextOwnerId === ownerBotId || transferringOwnerRef.current) return;
			transferringOwnerRef.current = true;
			setTransferringOwner(true);
			setActionError(null);
			const baseOwnerId = rawOwnerBotId;
			try {
				const updated = await transferGroupOwner(group.id, nextOwnerId);
				if (mountedRef.current && updated) {
					const resolvedOwnerId = updated.ownerBotId ?? nextOwnerId;
					setLocalOwnerOverride({
						groupId: group.id,
						baseOwnerId,
						ownerBotId: resolvedOwnerId,
					});
					const resolvedName = botById.get(resolvedOwnerId)?.name ?? resolvedOwnerId;
					useToastStore.getState().push({
						variant: "info",
						title: group.name,
						message: t("bots.group.ownerTransferred", { name: resolvedName }),
					});
				}
			} catch (err) {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				transferringOwnerRef.current = false;
				if (mountedRef.current) setTransferringOwner(false);
			}
		},
		[botById, canReassignOwner, group.id, group.name, ownerBotId, rawOwnerBotId, t, transferGroupOwner],
	);

	const hasActiveMemberRun = activeRunByBotId.size > 0;

	const groupDelegations = useMemo(
		() => (displayPrefs.delegationDisplay === "hidden" ? [] : delegations),
		[delegations, displayPrefs.delegationDisplay],
	);

	// Splice group delegations chronologically into messages without re-sorting messages (UI-1),
	// collapsing parallel/chained delegations into a live animated DelegationChainCard.
	const mergedGroupTimeline = useMemo(() => {
		type RawTimelineItem =
			| { kind: "message"; id: string; message: (typeof visibleGroupMsgs)[number] }
			| { kind: "delegation"; id: string; delegation: (typeof groupDelegations)[number] };
		type TimelineItem =
			RawTimelineItem | { kind: "delegation-chain"; id: string; delegations: (typeof groupDelegations)[number][] };
		const raw: RawTimelineItem[] = visibleGroupMsgs.map(message => ({
			kind: "message",
			id: `msg:${message.id}`,
			message,
		}));
		if (groupDelegations.length > 0) {
			const sortedDelegations = [...groupDelegations].sort((a, b) => {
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
						const existingTs =
							existing.kind === "message" ? existing.message.createdAt : existing.delegation.createdAt;
						if (existingTs <= delegation.createdAt) {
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
		const items: TimelineItem[] = [];
		let idx = 0;
		while (idx < raw.length) {
			const cur = raw[idx]!;
			if (cur.kind !== "delegation") {
				items.push(cur);
				idx += 1;
				continue;
			}
			const runGroup: (typeof groupDelegations)[number][] = [cur.delegation];
			const groupRefs = new Set<string>([cur.delegation.workRef]);
			const groupBatchIds = new Set<string>(cur.delegation.swarmBatchId ? [cur.delegation.swarmBatchId] : []);
			const groupSupersededRefs = new Set<string>(
				cur.delegation.supersedesWorkRef ? [cur.delegation.supersedesWorkRef] : [],
			);
			const curRunId = cur.delegation.fromRunId ?? null;
			const curFromBotId = cur.delegation.fromBotId;
			let j = idx + 1;
			while (j < raw.length && raw[j]?.kind === "delegation") {
				const nextDel = (raw[j] as { kind: "delegation"; delegation: (typeof groupDelegations)[number] })
					.delegation;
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
		let maxTimelineTs = 0;
		return items.map((item, index) => {
			const prevItem = index > 0 ? items[index - 1] : null;
			const rawTs =
				item.kind === "delegation"
					? item.delegation.createdAt
					: item.kind === "delegation-chain"
						? (item.delegations[0]?.createdAt ?? maxTimelineTs)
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
	}, [visibleGroupMsgs, groupDelegations]);

	const specialistFallback = t("bots.groupSession.specialistFallback");
	const roundAnnotationsByMsgId = useMemo(() => {
		type PassedBlock = { round: number; names: string[]; needsDivider: boolean };
		const map = new Map<
			string,
			{
				beforeBlocks: PassedBlock[];
				dividerRound: number | null;
				afterBlocks: PassedBlock[];
			}
		>();
		const msgItems: BotGroupMessage[] = [];
		for (const entry of mergedGroupTimeline) {
			if (entry.item.kind === "message") msgItems.push(entry.item.message);
		}
		// Pass 1: global indices per session across the entire timeline so interleaved non-session
		// messages (sessionId: null) never split a session or duplicate [PASS] chips.
		const lastNonSynthesisIdxBySessionAndRound = new Map<string, number>();
		const lastNonSynthesisIdxBySession = new Map<string, number>();
		const firstSynthesisIdxBySession = new Map<string, number>();
		for (let i = 0; i < msgItems.length; i += 1) {
			const msg = msgItems[i]!;
			if (!msg.sessionId) continue;
			if (msg.stance === "synthesis") {
				if (!firstSynthesisIdxBySession.has(msg.sessionId)) {
					firstSynthesisIdxBySession.set(msg.sessionId, i);
				}
			} else if (typeof msg.round === "number") {
				lastNonSynthesisIdxBySessionAndRound.set(`${msg.sessionId}:${msg.round}`, i);
				lastNonSynthesisIdxBySession.set(msg.sessionId, i);
			}
		}

		// Pass 2: walk chronologically tracking last seen round & emitted [PASS] rounds per session.
		const lastSeenRoundBySession = new Map<string, number>();
		const emittedPassedBySession = new Map<string, Set<number>>();
		const getEmittedSet = (sessionId: string): Set<number> => {
			let set = emittedPassedBySession.get(sessionId);
			if (!set) {
				set = new Set<number>();
				emittedPassedBySession.set(sessionId, set);
			}
			return set;
		};
		const resolvePassedNames = (ids: readonly string[], session?: BotGroupSession) =>
			ids.map(id => botById.get(id)?.name ?? session?.participantLabels?.[id] ?? specialistFallback);

		for (let i = 0; i < msgItems.length; i += 1) {
			const msg = msgItems[i]!;
			if (!msg.sessionId) continue;
			const session = sessionsById.get(msg.sessionId);
			const emitted = getEmittedSet(msg.sessionId);
			const beforeBlocks: PassedBlock[] = [];
			let dividerRound: number | null = null;
			const afterBlocks: PassedBlock[] = [];

			if (msg.stance === "synthesis") {
				// Flush any pending passedByRound chips BEFORE the synthesis message,
				// and never give synthesis a critique round divider.
				if (session) {
					const lastSeenRound = lastSeenRoundBySession.get(msg.sessionId) ?? 0;
					const pendingRounds = Object.entries(session.passedByRound)
						.map(([key, ids]) => ({ round: Number(key), ids }))
						.filter(entry => Number.isFinite(entry.round) && entry.ids.length > 0 && !emitted.has(entry.round))
						.sort((a, b) => a.round - b.round);
					for (const pending of pendingRounds) {
						const hasSpokenInRound = lastNonSynthesisIdxBySessionAndRound.has(
							`${msg.sessionId}:${pending.round}`,
						);
						beforeBlocks.push({
							round: pending.round,
							names: resolvePassedNames(pending.ids, session),
							needsDivider: !hasSpokenInRound || pending.round > lastSeenRound,
						});
						emitted.add(pending.round);
					}
				}
			} else if (typeof msg.round === "number") {
				const prevRound = lastSeenRoundBySession.get(msg.sessionId) ?? null;
				// Emit any 100%-[PASS] gap rounds strictly between prevRound and msg.round.
				if (session && prevRound !== null && msg.round > prevRound + 1) {
					const gapRounds = Object.entries(session.passedByRound)
						.map(([key, ids]) => ({ round: Number(key), ids }))
						.filter(
							entry =>
								Number.isFinite(entry.round) &&
								entry.round > prevRound &&
								entry.round < msg.round! &&
								entry.ids.length > 0 &&
								!emitted.has(entry.round),
						)
						.sort((a, b) => a.round - b.round);
					for (const gap of gapRounds) {
						beforeBlocks.push({
							round: gap.round,
							names: resolvePassedNames(gap.ids, session),
							needsDivider: true,
						});
						emitted.add(gap.round);
					}
				}

				if (prevRound === null || prevRound !== msg.round) {
					dividerRound = msg.round;
				}
				lastSeenRoundBySession.set(msg.sessionId, msg.round);

				if (session && lastNonSynthesisIdxBySessionAndRound.get(`${msg.sessionId}:${msg.round}`) === i) {
					const passedIds = session.passedByRound[msg.round] ?? [];
					if (passedIds.length > 0 && !emitted.has(msg.round)) {
						afterBlocks.push({
							round: msg.round,
							names: resolvePassedNames(passedIds, session),
							needsDivider: false,
						});
						emitted.add(msg.round);
					}
				}

				const firstSynthIdx = firstSynthesisIdxBySession.get(msg.sessionId);
				const hasLaterSynthesis = firstSynthIdx !== undefined && firstSynthIdx > i;
				if (session && !hasLaterSynthesis && lastNonSynthesisIdxBySession.get(msg.sessionId) === i) {
					const extraRounds = Object.entries(session.passedByRound)
						.map(([key, ids]) => ({ round: Number(key), ids }))
						.filter(
							entry =>
								Number.isFinite(entry.round) &&
								entry.round > msg.round! &&
								entry.ids.length > 0 &&
								!emitted.has(entry.round),
						)
						.sort((a, b) => a.round - b.round);
					for (const extra of extraRounds) {
						afterBlocks.push({
							round: extra.round,
							names: resolvePassedNames(extra.ids, session),
							needsDivider: true,
						});
						emitted.add(extra.round);
					}
				}
			}

			if (beforeBlocks.length > 0 || dividerRound !== null || afterBlocks.length > 0) {
				map.set(msg.id, { beforeBlocks, dividerRound, afterBlocks });
			}
		}
		return map;
	}, [mergedGroupTimeline, sessionsById, botById, specialistFallback]);

	const activeSessionSpokenIds = useMemo(() => {
		const set = new Set<string>();
		if (!activeSession) return set;
		const labelToCompanionId = new Map<string, string>();
		if (activeSession.participantLabels) {
			for (const [pid, label] of Object.entries(activeSession.participantLabels)) {
				if (label.trim()) labelToCompanionId.set(label.trim(), pid);
			}
		}
		for (const msg of visibleGroupMsgs) {
			if (
				msg.sessionId === activeSession.id &&
				msg.round === activeSession.currentRound &&
				msg.senderKind === "bot" &&
				msg.stance !== "opening"
			) {
				if (msg.senderBotId) {
					set.add(msg.senderBotId);
				} else if (msg.companionLabel?.trim()) {
					const matchedPid = labelToCompanionId.get(msg.companionLabel.trim());
					if (matchedPid) set.add(matchedPid);
				}
			}
		}
		return set;
	}, [activeSession, visibleGroupMsgs]);

	const failedGroupRuns = useMemo(() => {
		const nonSkipped = groupRuns.filter(
			run => run.state !== "skipped_overlap" && !isSilentBackgroundFailureRun(run, routines),
		);
		if (nonSkipped.length === 0) return [];
		let latestUser: BotGroupMessage | undefined;
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			if (messages[i]?.senderKind === "user") {
				latestUser = messages[i];
				break;
			}
		}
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
			let newerBotReply: BotGroupMessage | undefined;
			for (let i = messages.length - 1; i >= 0; i -= 1) {
				const m = messages[i];
				if (m && m.senderKind === "bot" && m.senderBotId === run.botId && m.runId !== run.id) {
					newerBotReply = m;
					break;
				}
			}
			if (newerBotReply && newerBotReply.createdAt > failedAt) continue;
			failed.push(run);
		}
		return failed.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
	}, [groupRuns, routines, messages, dismissedFailedRunIds]);

	const promptByGroupMsgId = useMemo(() => {
		const result = new Map<string, BotGroupMessage>();
		let lastUser: BotGroupMessage | null = null;
		for (const msg of visibleGroupMsgs) {
			if (msg.senderKind === "user" && (msg.content.trim() || msg.attachments?.length)) {
				lastUser = msg;
			} else if (msg.senderKind === "bot" && lastUser) {
				result.set(msg.id, lastUser);
			}
		}
		return result;
	}, [visibleGroupMsgs]);

	const retryableGroupUserMessage = useMemo(() => {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const msg = messages[i];
			if (msg?.senderKind === "user" && (msg.content.trim() || (msg.attachments && msg.attachments.length > 0))) {
				return msg;
			}
		}
		return null;
	}, [messages]);

	const unattachedGroupRuns = useMemo(() => {
		const attachedRunIds = new Set<string>();
		for (const msg of messages) {
			if (msg.runId) attachedRunIds.add(msg.runId);
		}
		for (const run of activeRunByBotId.values()) {
			attachedRunIds.add(run.id);
		}
		for (const silentId of silentGroupRunIds) {
			attachedRunIds.add(silentId);
		}
		const extras: Array<{ runId: string; botId: string; steps: BotToolStep[] }> = [];
		for (const [runId, steps] of groupStepsByRun) {
			if (attachedRunIds.has(runId)) continue;
			const botId = steps[0]?.botId ?? "";
			extras.push({ runId, botId, steps });
		}
		extras.sort((a, b) => (a.steps[0]?.startedAt ?? 0) - (b.steps[0]?.startedAt ?? 0));
		return extras.slice(-5);
	}, [groupStepsByRun, messages, activeRunByBotId, silentGroupRunIds]);

	const subApprovals = useMemo(() => approvals.filter(a => !a.groupId), [approvals]);

	const groupPendingApprovals = useMemo(() => {
		const activeDelegationTargetBots = new Set(
			groupDelegations.filter(d => d.state === "running" || d.state === "waiting").map(d => d.toBotId),
		);
		return approvals.filter(
			(item: BotApproval) =>
				item.groupId === group.id || (!item.groupId && activeDelegationTargetBots.has(item.botId)),
		);
	}, [approvals, group.id, groupDelegations]);

	useEffect(() => {
		for (const ap of groupPendingApprovals) {
			seenPendingApprovalIdsRef.current.add(ap.id);
		}
	}, [groupPendingApprovals]);

	const displayedGroupApprovals = useMemo(() => {
		const pendingIds = new Set(groupPendingApprovals.map(a => a.id));
		const settled = allApprovals.filter(
			a => a.state !== "pending" && !pendingIds.has(a.id) && seenPendingApprovalIdsRef.current.has(a.id),
		);
		return [...groupPendingApprovals, ...settled];
	}, [allApprovals, groupPendingApprovals]);

	const lastTailVisibleIdRef = useRef<string | null>(
		visibleGroupMsgs.length > 0 ? visibleGroupMsgs[visibleGroupMsgs.length - 1]!.id : null,
	);
	const lastTailVisibleAtRef = useRef<number>(
		visibleGroupMsgs.length > 0 ? visibleGroupMsgs[visibleGroupMsgs.length - 1]!.createdAt : 0,
	);
	const scrollRafRef = useRef(0);
	const scrollToBottom = useCallback(() => {
		if (!workspaceActiveRef.current) return;
		const run = () => {
			scrollRafRef.current = 0;
			if (!workspaceActiveRef.current) return;
			const el = scrollContainerRef.current;
			if (!el) return;
			el.scrollTop = el.scrollHeight;
			savedScrollTopRef.current = el.scrollTop;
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

	const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
		if (event.deltaY < 0) {
			pinnedToBottomRef.current = false;
			if (scrollRafRef.current) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
				scrollRafRef.current = 0;
			}
		}
	};

	const findMatches = useMemo(() => {
		const needle = findQuery.trim().toLowerCase();
		if (!findOpen || !needle) return [] as string[];
		return visibleGroupMsgs.filter(m => m.content.toLowerCase().includes(needle)).map(m => m.id);
	}, [findOpen, findQuery, visibleGroupMsgs]);

	useEffect(() => {
		setActiveFindIdx(prev => (findMatches.length === 0 ? 0 : Math.min(prev, findMatches.length - 1)));
	}, [findMatches.length]);

	const activeFindMsgId = findMatches.length > 0 ? (findMatches[activeFindIdx] ?? null) : null;

	useBotTranscriptFindHighlights({
		containerRef: scrollContainerRef,
		open: workspaceActive && findOpen,
		query: findQuery,
		activeMessageId: activeFindMsgId,
		paneKey: `group:${group.id}`,
		version: visibleGroupMsgs.length + activeFindIdx + findScrollNonce,
	});

	const effectiveWindowCount = useMemo(() => {
		let needed = renderedWindowCount;
		const ensureIndexVisible = (idx: number) => {
			if (idx >= 0) needed = Math.max(needed, mergedGroupTimeline.length - idx + 4);
		};
		if (unreadDividerMessageId) {
			ensureIndexVisible(
				mergedGroupTimeline.findIndex(
					e => e.item.kind === "message" && e.item.message.id === unreadDividerMessageId,
				),
			);
		}
		if (activeFindMsgId) {
			ensureIndexVisible(
				mergedGroupTimeline.findIndex(e => e.item.kind === "message" && e.item.message.id === activeFindMsgId),
			);
		}
		if (pendingJumpTarget) {
			if (pendingJumpTarget.messageId) {
				ensureIndexVisible(
					mergedGroupTimeline.findIndex(
						e => e.item.kind === "message" && e.item.message.id === pendingJumpTarget.messageId,
					),
				);
			}
			if (pendingJumpTarget.runId) {
				ensureIndexVisible(
					mergedGroupTimeline.findIndex(
						e => e.item.kind === "message" && e.item.message.runId === pendingJumpTarget.runId,
					),
				);
			}
		}
		return Math.min(mergedGroupTimeline.length, needed);
	}, [renderedWindowCount, mergedGroupTimeline, unreadDividerMessageId, activeFindMsgId, pendingJumpTarget]);
	const hiddenEarlierCount = Math.max(0, mergedGroupTimeline.length - effectiveWindowCount);
	useEffect(() => {
		if (effectiveWindowCount > renderedWindowCount) {
			setRenderedWindowCount(effectiveWindowCount);
		}
	}, [effectiveWindowCount, renderedWindowCount]);
	const windowedGroupTimeline = useMemo(
		() => (hiddenEarlierCount > 0 ? mergedGroupTimeline.slice(hiddenEarlierCount) : mergedGroupTimeline),
		[mergedGroupTimeline, hiddenEarlierCount],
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
	}, [hiddenEarlierCount, mergedGroupTimeline.length, workspaceActive]);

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
			Math.min(mergedGroupTimeline.length, Math.max(prev, effectiveWindowCount) + TIMELINE_WINDOW_STEP),
		);
	}, [mergedGroupTimeline.length, effectiveWindowCount]);

	const groupAnchors = useMemo(
		() => buildGroupConversationAnchors(visibleGroupMsgs, silentGroupRunIds),
		[visibleGroupMsgs, silentGroupRunIds],
	);
	const [activeAnchorIndex, setActiveAnchorIndex] = useState(0);
	useEffect(() => {
		if (groupAnchors.length === 0) {
			setActiveAnchorIndex(0);
		} else if (pinnedToBottomRef.current) {
			setActiveAnchorIndex(groupAnchors.length - 1);
		} else {
			setActiveAnchorIndex(prev => Math.min(prev, groupAnchors.length - 1));
		}
	}, [groupAnchors.length]);

	const handleNavigateAnchor = useCallback(
		(rowIndex: number) => {
			const idx = groupAnchors.findIndex(a => a.rowIndex === rowIndex);
			if (idx === -1) return;
			const anchor = groupAnchors[idx]!;
			setActiveAnchorIndex(idx);
			if (!anchor.entryId) return;
			pinnedToBottomRef.current = false;
			jumpSuppressAutoPinUntilRef.current = Date.now() + 650;
			setPendingJumpTarget({ runId: null, messageId: anchor.entryId });
		},
		[groupAnchors],
	);

	const jumpSuppressAutoPinUntilRef = useRef(0);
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
			if (nearBottom) {
				setShowJumpToLatest(false);
				setUnseenBelowCount(0);
			} else if (distanceFromBottom > JUMP_TO_LATEST_SHOW_THRESHOLD) {
				setShowJumpToLatest(true);
			}
			return;
		}
		if (groupAnchors.length >= 3) {
			if (nearBottom) {
				setActiveAnchorIndex(groupAnchors.length - 1);
			} else {
				const viewportAnchor = el.getBoundingClientRect().top + Math.min(el.clientHeight * 0.52, 260);
				let bestIdx = -1;
				let firstMountedIdx = -1;
				for (let i = 0; i < groupAnchors.length; i += 1) {
					const entryId = groupAnchors[i]?.entryId;
					if (!entryId) continue;
					const node = el.querySelector<HTMLElement>(`[data-bot-message-id="${escapeAttrSelector(entryId)}"]`);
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

		const jumpActive =
			Boolean(pendingJumpTarget) ||
			(jumpToRunRequest?.target.kind === "group" && jumpToRunRequest.target.id === group.id) ||
			Date.now() < jumpSuppressAutoPinUntilRef.current;
		if (visibleGroupMsgs.length === 0 && !hasGroupStreaming && !hasActiveMemberRun && groupStepsByRun.size === 0) {
			return;
		}
		if (jumpActive) return;
		if (unreadDividerMessageId && scrolledUnreadIdRef.current !== unreadDividerMessageId) {
			const dividerEl = scrollContainerRef.current?.querySelector<HTMLElement>("[data-bot-unread-divider]");
			if (dividerEl) {
				scrolledUnreadIdRef.current = unreadDividerMessageId;
				if (scrollRafRef.current) {
					if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafRef.current);
					scrollRafRef.current = 0;
				}
				dividerEl.scrollIntoView({ block: "start" });
				const el = scrollContainerRef.current;
				if (el && el.clientHeight > 0) {
					const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
					pinnedToBottomRef.current = distanceFromBottom <= SCROLL_BOTTOM_THRESHOLD;
					setShowJumpToLatest(distanceFromBottom > JUMP_TO_LATEST_SHOW_THRESHOLD);
				} else {
					pinnedToBottomRef.current = false;
					setShowJumpToLatest(true);
				}
				return;
			}
		}
		if (pinnedToBottomRef.current) {
			scrollToBottom();
		} else if (newTailCount > 0 || hasGroupStreaming || hasActiveMemberRun) {
			setShowJumpToLatest(true);
			if (newTailCount > 0) setUnseenBelowCount(prev => prev + newTailCount);
		}
	}, [
		workspaceActive,
		visibleGroupMsgs,
		hasGroupStreaming,
		hasActiveMemberRun,
		groupStepsByRun.size,
		unreadDividerMessageId,
		pendingJumpTarget,
		jumpToRunRequest,
		group.id,
		scrollToBottom,
	]);

	useEffect(() => {
		if (!activeFindMsgId) return;
		void findScrollNonce;
		const node = scrollContainerRef.current?.querySelector<HTMLElement>(
			`[data-bot-message-id="${escapeAttrSelector(activeFindMsgId)}"]`,
		);
		if (!node) return;
		pinnedToBottomRef.current = false;
		jumpSuppressAutoPinUntilRef.current = Date.now() + 650;
		if (scrollRafRef.current) {
			cancelAnimationFrame(scrollRafRef.current);
			scrollRafRef.current = 0;
		}
		node.scrollIntoView({ block: "center", behavior: "smooth" });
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
			(jumpToRunRequest?.target.kind === "group" && jumpToRunRequest.target.id === group.id);
		const hasPendingUnread = Boolean(
			unreadDividerMessageId && scrolledUnreadIdRef.current !== unreadDividerMessageId,
		);
		if (hasPendingJump || hasPendingUnread) return;
		if (pinnedToBottomRef.current) {
			el.scrollTop = el.scrollHeight;
		} else if (savedScrollTopRef.current !== null) {
			el.scrollTop = savedScrollTopRef.current;
		}
	}, [workspaceActive, pendingJumpTarget, jumpToRunRequest, group.id, unreadDividerMessageId]);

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

	useEffect(() => {
		if (!workspaceActive) return;
		if (jumpToRunRequest?.target.kind !== "group" || jumpToRunRequest.target.id !== group.id) {
			return;
		}
		const targetRunId = jumpToRunRequest.runId || null;
		const targetMessageId = jumpToRunRequest.messageId ?? null;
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
	}, [workspaceActive, jumpToRunRequest, group.id, unreadDividerMessageId, clearJumpToRun]);

	useEffect(() => {
		if (!workspaceActive || !pendingJumpTarget) return;
		const MAX_JUMP_AUTO_PAGES = 10;
		const findJumpEl = (): HTMLElement | null => {
			const root = scrollContainerRef.current;
			if (!root || visibleGroupMsgs.length === 0) return null;
			if (pendingJumpTarget.messageId) {
				const byMsg = root.querySelector<HTMLElement>(
					`[data-bot-message-id="${escapeAttrSelector(pendingJumpTarget.messageId)}"]`,
				);
				if (byMsg) return byMsg;
			}
			if (pendingJumpTarget.runId) {
				return root.querySelector<HTMLElement>(`[data-run-id="${escapeAttrSelector(pendingJumpTarget.runId)}"]`);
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
		if (!groupMessagesLoaded) return;
		if (hasMoreGroupMessages && jumpPagesLoadedRef.current < MAX_JUMP_AUTO_PAGES) {
			if (jumpAutoPagingRef.current) return;
			const reqToken = ++jumpPageReqRef.current;
			const reqGroupId = group.id;
			const targetSnapshot = pendingJumpTarget;
			jumpAutoPagingRef.current = true;
			jumpPagesLoadedRef.current += 1;
			void (async () => {
				try {
					const loaded = await loadOlderGroupMessages(reqGroupId);
					if (!mountedRef.current || reqToken !== jumpPageReqRef.current) return;
					const stillHasMore = Boolean(useBotHostStore.getState().hasMoreGroupMessages[reqGroupId]);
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
						if (mountedRef.current) {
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
		groupMessagesLoaded,
		visibleGroupMsgs.length,
		unreadDividerMessageId,
		hasMoreGroupMessages,
		group.id,
		loadOlderGroupMessages,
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

	const handleQuoteInsert = useCallback(
		(quoteMarkdown: string, mentionName?: string) => {
			const current =
				composerHandleRef.current?.flushDraft() ?? useBotHostStore.getState().draftsByTarget[targetKey]?.text ?? "";
			const el = textareaRef.current;
			const caret = el ? (el.selectionStart ?? current.length) : current.length;
			const prefixed = mentionName ? `@${mentionName}\n${quoteMarkdown}` : quoteMarkdown;
			const next = insertQuote(current, caret, prefixed);
			setDraft(next.text);
			composerHandleRef.current?.clearMention();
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
			composerHandleRef.current?.clearMention();
			requestAnimationFrame(() => {
				textareaRef.current?.focus();
				textareaRef.current?.setSelectionRange?.(text.length, text.length);
			});
		},
		[setDraft],
	);

	const insertMention = useCallback(
		(botName: string) => {
			if (composerHandleRef.current) {
				composerHandleRef.current.insertMention(botName);
				return;
			}
			const current = useBotHostStore.getState().draftsByTarget[targetKey]?.text ?? "";
			const inserted = `@${botName} `;
			const spacer = current && !/\s$/.test(current) ? " " : "";
			const next = `${current}${spacer}${inserted}`;
			setDraft(next);
			requestAnimationFrame(() => {
				textareaRef.current?.focus();
				textareaRef.current?.setSelectionRange?.(next.length, next.length);
			});
		},
		[setDraft, targetKey],
	);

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
						if (accepted.length > 0) setPendingAttachments(prev => [...prev, ...accepted]);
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
			if (group.archived) return;
			const files = extractClipboardFiles(event.clipboardData);
			if (files.length === 0) return;
			event.preventDefault();
			void attachFiles(files);
		},
		[attachFiles, group.archived],
	);

	const handleDragEnter = (event: DragEvent<HTMLElement>) => {
		if (group.archived) return;
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		dragDepthRef.current += 1;
		setDragActive(true);
	};

	const handleDragOver = (event: DragEvent<HTMLElement>) => {
		if (group.archived) return;
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	};

	const handleDragLeave = (event: DragEvent<HTMLElement>) => {
		if (group.archived) return;
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
		if (dragDepthRef.current === 0) setDragActive(false);
	};

	const handleDrop = (event: DragEvent<HTMLElement>) => {
		if (group.archived) return;
		if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) return;
		event.preventDefault();
		dragDepthRef.current = 0;
		setDragActive(false);
		void attachFiles(event.dataTransfer.files);
	};

	const handleStopGroupRuns = useCallback(async () => {
		if ((activeGroupRuns.length === 0 && !activeSession) || stoppingRef.current) return;
		stoppingRef.current = true;
		setStopping(true);
		try {
			const tasks: Promise<unknown>[] = activeGroupRuns.map(run => cancelRun(run.id));
			if (activeSession) tasks.push(cancelGroupSession(activeSession.id));
			const results = await Promise.allSettled(tasks);
			const rejected = results.find((res): res is PromiseRejectedResult => res.status === "rejected");
			if (rejected && mountedRef.current) setActionError(botErrorMessage(rejected.reason));
		} finally {
			stoppingRef.current = false;
			if (mountedRef.current) setStopping(false);
		}
	}, [activeGroupRuns, activeSession, cancelRun, cancelGroupSession]);

	const openStartRoundtable = useCallback(
		(initialTopic?: string) => {
			if (group.archived || memberBots.length === 0) return;
			setRoundtableTopic(initialTopic?.trim() ?? "");
			setRoundtableOpening("");
			setRoundtableMaxRoundsDraft("3");
			setRoundtableParticipants(memberBots.map(b => b.id));
			setRoundtableModalError(null);
			setStartRoundtableOpen(true);
		},
		[group.archived, memberBots],
	);

	const handleSubmitStartRoundtable = useCallback(async () => {
		const topic = roundtableTopic.trim();
		if (!topic || startingRoundtableRef.current) return;
		const parsedRounds = Number.parseInt(roundtableMaxRoundsDraft.trim(), 10);
		const clampedRounds = Number.isFinite(parsedRounds) ? Math.max(1, Math.min(10, parsedRounds)) : 3;
		setRoundtableMaxRoundsDraft(String(clampedRounds));
		startingRoundtableRef.current = true;
		setStartingRoundtable(true);
		setRoundtableModalError(null);
		setActionError(null);
		try {
			const created = await startGroupSession(group.id, {
				topic,
				openingMessage: roundtableOpening.trim() || undefined,
				maxRounds: clampedRounds,
				participantIds: roundtableParticipants.length > 0 ? roundtableParticipants : undefined,
			});
			if (mountedRef.current) {
				if (created) {
					setStartRoundtableOpen(false);
					setRoundtableTopic("");
					setRoundtableOpening("");
					setRoundtableModalError(null);
				} else {
					setRoundtableModalError(t("bots.error.generic"));
				}
			}
		} catch (err) {
			if (mountedRef.current) setRoundtableModalError(botErrorMessage(err));
		} finally {
			startingRoundtableRef.current = false;
			if (mountedRef.current) setStartingRoundtable(false);
		}
	}, [
		group.id,
		roundtableMaxRoundsDraft,
		roundtableOpening,
		roundtableParticipants,
		roundtableTopic,
		startGroupSession,
		t,
	]);

	const handlePauseSession = useCallback(async () => {
		if (!activeSession || sessionActionBusyRef.current) return;
		sessionActionBusyRef.current = true;
		setSessionActionBusy(true);
		setActionError(null);
		try {
			await pauseGroupSession(group.id, activeSession.id);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			sessionActionBusyRef.current = false;
			if (mountedRef.current) setSessionActionBusy(false);
		}
	}, [activeSession, group.id, pauseGroupSession]);

	const handleResumeSession = useCallback(async () => {
		if (!activeSession || sessionActionBusyRef.current) return;
		sessionActionBusyRef.current = true;
		setSessionActionBusy(true);
		setActionError(null);
		const guidance = resumeGuidance.trim() || undefined;
		try {
			await resumeGroupSession(group.id, activeSession.id, guidance);
			if (mountedRef.current) setResumeGuidance("");
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			sessionActionBusyRef.current = false;
			if (mountedRef.current) setSessionActionBusy(false);
		}
	}, [activeSession, group.id, resumeGroupSession, resumeGuidance]);

	const handleExtendSession = useCallback(async () => {
		if (!activeSession || sessionActionBusyRef.current) return;
		sessionActionBusyRef.current = true;
		setSessionActionBusy(true);
		setActionError(null);
		try {
			await extendGroupSession(group.id, activeSession.id, 1);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			sessionActionBusyRef.current = false;
			if (mountedRef.current) setSessionActionBusy(false);
		}
	}, [activeSession, extendGroupSession, group.id]);

	const handleConfirmClearHistory = useCallback(async () => {
		if (clearingHistoryRef.current) return;
		if (activeSession && (activeSession.status === "running" || activeSession.status === "paused")) return;
		clearingHistoryRef.current = true;
		setClearingHistory(true);
		setActionError(null);
		try {
			const res = await clearGroupMessages(group.id);
			if (mountedRef.current) {
				setConfirmClearHistoryOpen(false);
				if (res.ok) {
					useToastStore.getState().push({
						variant: "info",
						title: group.name,
						message: t("bots.group.clearedToast", { count: res.clearedCount }),
					});
				} else {
					setActionError(t("bots.error.generic"));
				}
			}
		} catch (err) {
			if (mountedRef.current) {
				setConfirmClearHistoryOpen(false);
				setActionError(botErrorMessage(err));
			}
		} finally {
			clearingHistoryRef.current = false;
			if (mountedRef.current) setClearingHistory(false);
		}
	}, [activeSession, clearGroupMessages, group.id, group.name, t]);

	const sendGroupContent = useCallback(
		async (text: string, attachmentsToSend?: BotAttachment[], options?: { fromComposer?: boolean }) => {
			if (group.archived) return;
			const fromComposer = options?.fromComposer ?? attachmentsToSend === undefined;
			if (fromComposer && composerSendingRef.current) return;
			let trimmed = text.trim();
			const startState = useBotHostStore.getState();
			const startHostMode = startState.hostMode;
			const startHostUrl = startState.connection?.baseUrl ?? null;
			const list = fromComposer
				? (startState.draftsByTarget[targetKey]?.attachments ?? EMPTY_ATTACHMENTS)
				: (attachmentsToSend ?? []);
			if (!trimmed && list.length === 0) return;
			if (fromComposer && list.length === 0 && trimmed.startsWith("/")) {
				if (/^\/btw(?:\s+|$)/i.test(trimmed)) {
					const canUseAside = startState.hostMode === "local" || startState.hostCapabilities.includes("bot-aside");
					if (canUseAside && onOpenSideQuestion) {
						const sideQuestion = trimmed.replace(/^\/btw\s*/i, "").trim();
						composerHandleRef.current?.setDraftImmediate("");
						clearTargetDraft(targetKey, { preserveBlobUrls: true });
						onOpenSideQuestion(sideQuestion || undefined);
						return;
					}
				}
				if (/^\/memory$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					onOpenDrawer?.("memory");
					return;
				}
				if (/^\/routine$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					onOpenDrawer?.("routines");
					return;
				}
				if (/^\/logs$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					onOpenDrawer?.("activity", "logs");
					return;
				}
				if (/^\/stop$/i.test(trimmed)) {
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					void handleStopGroupRuns();
					return;
				}
				if (/^\/roundtable(?:\s+|$)/i.test(trimmed)) {
					const topicArg = trimmed.replace(/^\/roundtable\s*/i, "").trim();
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					openStartRoundtable(topicArg || undefined);
					return;
				}
				if (/^\/export(?:\s+(markdown|md|html|json))?$/i.test(trimmed)) {
					const fmtMatch = trimmed.match(/^\/export(?:\s+(markdown|md|html|json))?$/i);
					const rawFmt = fmtMatch?.[1]?.toLowerCase() ?? "markdown";
					const format = rawFmt === "md" ? "markdown" : rawFmt;
					composerHandleRef.current?.setDraftImmediate("");
					clearTargetDraft(targetKey, { preserveBlobUrls: true });
					window.dispatchEvent(new CustomEvent("omp:bots-export", { detail: { format } }));
					return;
				}
				if (/^\/compact(?:\s+|$)/i.test(trimmed)) {
					const customInstructions = trimmed.replace(/^\/compact\s*/i, "").trim() || undefined;
					trimmed = customInstructions
						? `${t("bots.slash.compactPrompt")}\n${customInstructions}`
						: t("bots.slash.compactPrompt");
				}
			}
			if (fromComposer) composerSendingRef.current = true;
			sendingCountRef.current += 1;
			setSending(true);
			lastSendErrorRef.current = null;
			setActionError(null);
			clearUnreadDivider(targetKey);
			if (fromComposer) {
				if (trimmed) useInputHistoryStore.getState().record(trimmed, targetKey);
				useInputHistoryStore.getState().resetNav();
				composerHandleRef.current?.setDraftImmediate("");
				clearTargetDraft(targetKey, { preserveBlobUrls: true });
				composerHandleRef.current?.clearMention();
			}
			pinnedToBottomRef.current = true;
			try {
				if (list.length > 0) await sendGroupMessage(group.id, trimmed, list);
				else await sendGroupMessage(group.id, trimmed);
				scrollToBottom();
			} catch (err) {
				if (fromComposer) composerHandleRef.current?.flushDraft();
				const currentState = useBotHostStore.getState();
				const hostChanged =
					currentState.hostMode !== startHostMode || (currentState.connection?.baseUrl ?? null) !== startHostUrl;
				if (!hostChanged) {
					if (fromComposer) {
						const liveDraft = currentState.draftsByTarget[targetKey];
						const nextText = liveDraft?.text?.trim() ? liveDraft.text : trimmed;
						const nextAttachments = liveDraft?.attachments?.length ? liveDraft.attachments : list;
						setDraft(nextText);
						if (nextAttachments.length > 0) {
							setTargetDraft(targetKey, { attachments: nextAttachments });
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
				if (fromComposer) composerSendingRef.current = false;
				sendingCountRef.current = Math.max(0, sendingCountRef.current - 1);
				if (mountedRef.current && sendingCountRef.current === 0) setSending(false);
			}
		},
		[
			clearTargetDraft,
			clearUnreadDivider,
			group.archived,
			group.id,
			handleStopGroupRuns,
			onOpenDrawer,
			onOpenSideQuestion,
			openStartRoundtable,
			scrollToBottom,
			sendGroupMessage,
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
				if (mountedRef.current) setActionError(botErrorMessage(err));
			} finally {
				resolvingApprovalsRef.current.delete(approvalId);
				if (mountedRef.current) {
					setResolvingApprovals(prev => {
						if (!prev[approvalId]) return prev;
						const next = { ...prev };
						delete next[approvalId];
						return next;
					});
				}
			}
		},
		[resolveApproval],
	);

	const handleAnswerDelegation = useCallback(
		async (workRef: string, answer: string) => {
			const res = await answerDelegation(workRef, answer);
			if (!res.ok && res.error && mountedRef.current) setActionError(res.error);
			return res;
		},
		[answerDelegation],
	);

	const handleSelectBot = useCallback(
		(id: string) => {
			if (onSelectBot) onSelectBot(id);
			else setActiveBotId(id);
		},
		[onSelectBot, setActiveBotId],
	);

	const allMentionCandidateNames = useMemo(() => {
		const names: string[] = [];
		for (const member of memberBots) names.push(member.name);
		for (const botItem of bots) names.push(botItem.name);
		for (const candidate of companionMentionCandidates) names.push(candidate.name);
		return names;
	}, [bots, companionMentionCandidates, memberBots]);

	const handleRetryBotMessage = useCallback(
		(prompt: BotGroupMessage, botName?: string) => {
			let retryText = prompt.content;
			const isCompanionMention = Boolean(botName && /^(?:local|companion)(?::|$)/i.test(botName));
			const shouldPrefixMention = Boolean(
				botName && (isCompanionMention || memberBots.length + companionMentionCandidates.length > 1),
			);
			if (shouldPrefixMention && botName) {
				retryText = stripNonTargetMentions(retryText, [botName], allMentionCandidateNames);
				if (!textContainsMention(retryText, botName)) {
					retryText = retryText.trim() ? `@${botName} ${retryText.trim()}` : `@${botName}`;
				}
			}
			void sendGroupContent(retryText, prompt.attachments ?? [], { fromComposer: false }).catch(() => undefined);
		},
		[allMentionCandidateNames, companionMentionCandidates.length, memberBots.length, sendGroupContent],
	);

	const handleViewCardAction = useCallback(
		async (messageId: string, value: string, options?: { dismissed?: boolean }) => {
			if (group.archived) return false;
			const state = useBotHostStore.getState();
			const isDisconnected =
				state.hostMode !== "local" && (!state.connection || state.connectionState !== "connected");
			if (isDisconnected) {
				const msg = t("bots.error.notConnected");
				if (mountedRef.current) setActionError(msg);
				throw new Error(msg);
			}
			if (!options?.dismissed) {
				const groupMsgs = state.groupMessages[group.id] ?? EMPTY_GROUP_MESSAGES;
				const sourceMsg = groupMsgs.find(m => m.id === messageId);
				let replyText = value;
				if (sourceMsg?.senderBotId && sourceMsg.senderBotId !== ownerBotId) {
					const senderName = botById.get(sourceMsg.senderBotId)?.name;
					if (senderName && !textContainsMention(replyText, senderName)) {
						replyText = replyText.trim() ? `@${senderName} ${replyText.trim()}` : `@${senderName}`;
					}
				}
				// Send follow-up message BEFORE marking answered so send failure never permanently locks the card (P1-46 / P2-07).
				await sendGroupContent(replyText, [], { fromComposer: false });
			}
			const ok = await answerViewCard("group", group.id, messageId, value, options?.dismissed);
			if (!ok) {
				const latest = useBotHostStore.getState();
				const latestDisconnected =
					latest.hostMode !== "local" && (!latest.connection || latest.connectionState !== "connected");
				if (mountedRef.current) {
					setActionError(latestDisconnected ? t("bots.error.notConnected") : t("bots.error.generic"));
				}
				throw new Error("View card answer failed.");
			}
		},
		[answerViewCard, botById, group.archived, group.id, ownerBotId, sendGroupContent, t],
	);

	const handleCancelMemberRun = useCallback(
		(runId: string) => {
			if (cancellingRunIdsRef.current.has(runId)) return;
			cancellingRunIdsRef.current.add(runId);
			setCancellingRunIds(new Set(cancellingRunIdsRef.current));
			void cancelRun(runId)
				.catch(err => {
					if (mountedRef.current) setActionError(botErrorMessage(err));
				})
				.finally(() => {
					cancellingRunIdsRef.current.delete(runId);
					if (mountedRef.current) setCancellingRunIds(new Set(cancellingRunIdsRef.current));
				});
		},
		[cancelRun],
	);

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
			await loadOlderGroupMessages(group.id);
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
	}, [effectiveWindowCount, expandEarlierWindow, group.id, hiddenEarlierCount, loadOlderGroupMessages]);

	const handleRetryFailedGroupRuns = () => {
		if (!retryableGroupUserMessage || failedGroupRuns.length === 0 || sending) return;
		let retryText = retryableGroupUserMessage.content;
		const failedBotIds = new Set(failedGroupRuns.map(run => run.botId));
		const isSubset = memberBots.length > 1 && failedBotIds.size < memberBots.length;
		if (isSubset) {
			const failedNames = failedGroupRuns
				.map(run => botById.get(run.botId)?.name)
				.filter((name): name is string => Boolean(name));
			if (failedNames.length === 0) return;
			retryText = stripNonTargetMentions(retryText, failedNames, allMentionCandidateNames);
			const missingMentions = failedNames.filter(name => !textContainsMention(retryText, name));
			if (missingMentions.length > 0) {
				const prefix = missingMentions.map(name => `@${name}`).join(" ");
				retryText = retryText.trim() ? `${prefix} ${retryText.trim()}` : prefix;
			}
		}
		void sendGroupContent(retryText, retryableGroupUserMessage.attachments ?? [], { fromComposer: false }).catch(
			() => undefined,
		);
	};

	const handleStopRoundtableSession = useCallback(async () => {
		if (!activeSession || stoppingSessionRef.current) return;
		stoppingSessionRef.current = true;
		setStoppingSession(true);
		try {
			await cancelGroupSession(activeSession.id);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			stoppingSessionRef.current = false;
			if (mountedRef.current) setStoppingSession(false);
		}
	}, [activeSession, cancelGroupSession]);

	const handleRestoreArchive = useCallback(async () => {
		if (restoringArchiveRef.current) return;
		restoringArchiveRef.current = true;
		setRestoringArchive(true);
		try {
			await archiveGroup(group.id, false);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			restoringArchiveRef.current = false;
			if (mountedRef.current) setRestoringArchive(false);
		}
	}, [archiveGroup, group.id]);

	const hasActiveGroupSteps = useBotHostStore(s => {
		if (!workspaceActive || activeRunByBotId.size === 0) return false;
		for (const run of activeRunByBotId.values()) {
			const steps = s.toolSteps[run.id];
			if (steps?.some(st => st.groupId === group.id)) return true;
		}
		return false;
	});
	const hasTranscript =
		messages.length > 0 ||
		groupDelegations.length > 0 ||
		Boolean(activeSession) ||
		hasGroupStreaming ||
		hasActiveMemberRun ||
		hasActiveGroupSteps ||
		queuedGroupRuns.length > 0 ||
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

			{/* Compact group metadata & owner bar */}
			{(ownerBot || group.notice?.trim() || memberBots.length > 0) && (
				<div
					data-group-header-bar=""
					className="shrink-0 border-b border-(--omp-border-muted) px-5 py-1.5 text-omp-xxs"
				>
					<div className={`mx-auto flex w-full ${colWidthClass} flex-wrap items-center justify-between gap-2`}>
						<div className="flex min-w-0 flex-1 items-center gap-2 text-(--omp-muted)">
							<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--omp-selected-bg) px-2 py-0.5 font-medium tabular-nums text-(--omp-text-secondary)">
								<Users size={11} className="shrink-0" />
								<span>{memberBots.length}</span>
							</span>
							<span
								data-group-dispatch-mode={group.mode}
								className="inline-flex shrink-0 items-center rounded-full border border-(--omp-border-muted) px-2 py-0.5 font-medium text-(--omp-text-secondary)"
							>
								{group.mode === "everyone" ? t("bots.group.dispatchEveryone") : t("bots.group.dispatchAdmin")}
							</span>
							{group.notice?.trim() && (
								<span className="min-w-0 truncate text-(--omp-muted)" title={group.notice.trim()}>
									{group.notice.trim()}
								</span>
							)}
						</div>

						<div className="flex shrink-0 items-center gap-1.5">
							{!activeSession && !group.archived && memberBots.length > 0 && (
								<button
									type="button"
									data-group-start-roundtable=""
									onClick={() => openStartRoundtable()}
									className="omp-bot-surface-subtle inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:border-(--omp-accent)/45"
								>
									<Sparkles size={11} className="shrink-0" />
									<span>{t("bots.groupSession.startButton")}</span>
								</button>
							)}
							{messages.length > 0 &&
								(() => {
									const clearHistoryBlocked = Boolean(
										activeSession &&
											(activeSession.status === "running" || activeSession.status === "paused"),
									);
									return (
										<button
											type="button"
											data-group-clear-history=""
											disabled={clearHistoryBlocked}
											title={
												clearHistoryBlocked
													? t("bots.group.clearHistoryBusyHint")
													: t("bots.group.clearHistory")
											}
											aria-label={t("bots.group.clearHistory")}
											onClick={() => setConfirmClearHistoryOpen(true)}
											className="omp-bot-surface-subtle inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs text-(--omp-muted) transition-colors hover:border-(--omp-error)/40 hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-(--omp-border-muted) disabled:hover:text-(--omp-muted)"
										>
											<Trash2 size={11} className="shrink-0" />
											<span className="hidden sm:inline">{t("bots.group.clearHistory")}</span>
										</button>
									);
								})()}
							{ownerBot && (
								<div ref={ownerMenuRef} className="relative shrink-0">
									{canReassignOwner ? (
										<>
											<button
												ref={ownerTriggerRef}
												type="button"
												data-group-owner-badge=""
												disabled={transferringOwner}
												aria-haspopup="menu"
												aria-expanded={ownerMenuOpen}
												aria-label={`${t("bots.group.ownerLabel")}: ${ownerBot.name} — ${t("bots.group.reassignOwner")}`}
												title={t("bots.group.reassignOwner")}
												onClick={() => setOwnerMenuOpen(prev => !prev)}
												className="omp-bot-surface-subtle inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-omp-xxs transition-colors hover:border-(--omp-border) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-55"
											>
												<Crown size={11} className="shrink-0 text-(--omp-accent)" />
												<span className="text-(--omp-muted)">{t("bots.group.ownerLabel")}:</span>
												<BotAvatar
													botId={ownerBot.id}
													color={ownerBot.avatarColor}
													interactive={false}
													shape={ownerBot.avatarShape}
													size={15}
													still
												/>
												<span className="max-w-[120px] truncate font-medium text-(--omp-text)">
													{ownerBot.name}
												</span>
												{transferringOwner ? (
													<RotateCw size={11} className="shrink-0 animate-spin text-(--omp-accent)" />
												) : (
													<ChevronDown size={11} className="shrink-0 text-(--omp-dim)" />
												)}
											</button>

											{ownerMenuOpen && (
												<div
													ref={ownerPopoverRef}
													role="menu"
													aria-label={t("bots.group.reassignOwner")}
													data-group-owner-popover=""
													onKeyDown={e => {
														const items = Array.from(
															e.currentTarget.querySelectorAll<HTMLButtonElement>(
																'[role="menuitemradio"]',
															),
														);
														if (items.length === 0) return;
														const idx = items.indexOf(document.activeElement as HTMLButtonElement);
														if (e.key === "ArrowDown") {
															e.preventDefault();
															items[(idx + 1) % items.length]?.focus();
														} else if (e.key === "ArrowUp") {
															e.preventDefault();
															items[(idx - 1 + items.length) % items.length]?.focus();
														} else if (e.key === "Home") {
															e.preventDefault();
															items[0]?.focus();
														} else if (e.key === "End") {
															e.preventDefault();
															items[items.length - 1]?.focus();
														}
													}}
													className="absolute top-full right-0 z-30 mt-1 min-w-[190px] rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) p-1 shadow-(--omp-shadow-md)"
												>
													<div className="px-2 py-1 text-omp-xxs font-medium text-(--omp-dim)">
														{t("bots.group.reassignOwner")}
													</div>
													{memberBots.map(member => {
														const isCurrent = member.id === ownerBotId;
														return (
															<button
																key={member.id}
																type="button"
																role="menuitemradio"
																aria-checked={isCurrent}
																data-group-owner-option={member.id}
																onClick={() => void handleTransferOwner(member.id)}
																className={cx(
																	"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-omp-xs transition-colors hover:bg-(--omp-selected-bg)",
																	isCurrent
																		? "font-semibold text-(--omp-text)"
																		: "text-(--omp-text-secondary)",
																)}
															>
																<BotAvatar
																	botId={member.id}
																	color={member.avatarColor}
																	interactive={false}
																	shape={member.avatarShape}
																	size={18}
																	still
																/>
																<span className="min-w-0 flex-1 truncate">{member.name}</span>
																{member.role?.trim() && (
																	<span className="max-w-[72px] shrink-0 truncate text-omp-xxs text-(--omp-dim)">
																		{member.role.trim()}
																	</span>
																)}
																{isCurrent && (
																	<Check size={12} className="shrink-0 text-(--omp-accent)" />
																)}
															</button>
														);
													})}
												</div>
											)}
										</>
									) : (
										<span
											data-group-owner-badge=""
											data-readonly="true"
											className="omp-bot-surface-subtle inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-omp-xxs"
										>
											<Crown size={11} className="shrink-0 text-(--omp-accent)" />
											<span className="text-(--omp-muted)">{t("bots.group.ownerLabel")}:</span>
											<BotAvatar
												botId={ownerBot.id}
												color={ownerBot.avatarColor}
												interactive={false}
												shape={ownerBot.avatarShape}
												size={15}
												still
											/>
											<span className="max-w-[120px] truncate font-medium text-(--omp-text)">
												{ownerBot.name}
											</span>
										</span>
									)}
								</div>
							)}
						</div>
					</div>
				</div>
			)}

			{/* Archived war-room notice banner */}
			{group.archived && (
				<div
					data-group-archived-banner=""
					className="omp-bot-surface-subtle flex shrink-0 items-center justify-between gap-3 rounded-none border-x-0 border-t-0 border-b border-(--omp-border-muted) px-5 py-2 text-omp-xs text-(--omp-muted)"
				>
					<div className="flex min-w-0 items-center gap-2">
						<Archive size={13} className="shrink-0 text-(--omp-dim)" />
						<span className="truncate">{t("bots.groupSession.archivedBanner")}</span>
					</div>
					<Button
						size="sm"
						variant="secondary"
						disabled={restoringArchive}
						onClick={() => void handleRestoreArchive()}
						className="shrink-0"
					>
						<ArchiveRestore size={12} className="mr-1" />
						{t("bots.groupSession.unarchive")}
					</Button>
				</div>
			)}

			{/* Sticky live roundtable banner — mounted strictly while a session is running (0px when idle) */}
			{activeSession && (
				<div
					data-group-roundtable-banner={activeSession.id}
					className={cx(
						"omp-bot-surface-subtle shrink-0 rounded-none border-x-0 border-t-0 border-b border-(--omp-accent)/25 px-5 py-2.5 text-omp-xs",
						activeSession.humanIntervened && "omp-group-costeer-flash",
					)}
				>
					<div className={`mx-auto flex w-full ${colWidthClass} flex-col gap-2`}>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex min-w-0 flex-1 items-center gap-2">
								<span className="truncate font-semibold text-(--omp-text)" title={activeSession.topic}>
									{activeSession.topic}
								</span>
								<div className="hidden shrink-0 items-center gap-1 sm:inline-flex">
									{Array.from({ length: Math.max(1, activeSession.maxRounds) }, (_, idx) => {
										const r = idx + 1;
										const isCurrent = r === Math.max(1, activeSession.currentRound);
										const isDone = r < Math.max(1, activeSession.currentRound);
										return (
											<span
												key={r}
												className={cx(
													"inline-flex items-center gap-0.5 rounded-full px-1.5 py-px text-omp-xxs font-medium tabular-nums",
													isCurrent
														? "bg-(--omp-accent-dim) text-(--omp-accent)"
														: isDone
															? "bg-(--omp-selected-bg) text-(--omp-text-secondary)"
															: "text-(--omp-dim)",
												)}
											>
												{isDone && <Check size={9} className="shrink-0 text-(--omp-success)" />}
												{t("bots.groupSession.roundShort", { round: r })}
											</span>
										);
									})}
								</div>
								<span className="shrink-0 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 text-omp-xxs font-medium tabular-nums text-(--omp-accent) sm:hidden">
									{t("bots.groupSession.roundProgress", {
										current: Math.max(1, activeSession.currentRound),
										max: Math.max(1, activeSession.maxRounds),
									})}
								</span>
							</div>

							<div className="flex shrink-0 flex-wrap items-center gap-1.5">
								{activeSession.status === "paused" ? (
									<span
										data-group-session-paused-badge=""
										className="inline-flex items-center gap-1 rounded-full bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
									>
										<Pause size={10} className="shrink-0" />
										<span>{t("bots.groupSession.pausedStatus")}</span>
									</span>
								) : (
									<button
										type="button"
										data-group-session-pause=""
										disabled={sessionActionBusy || stoppingSession}
										onClick={() => void handlePauseSession()}
										className="omp-bot-row inline-flex shrink-0 items-center gap-1 rounded-lg border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-accent)/45 disabled:cursor-not-allowed disabled:opacity-45"
									>
										<Pause size={11} className="shrink-0" />
										<span>{t("bots.groupSession.pause")}</span>
									</button>
								)}
								<button
									type="button"
									data-group-session-extend=""
									disabled={sessionActionBusy || stoppingSession}
									onClick={() => void handleExtendSession()}
									className="omp-bot-row inline-flex shrink-0 items-center gap-1 rounded-lg border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-accent)/45 disabled:cursor-not-allowed disabled:opacity-45"
								>
									<Plus size={11} className="shrink-0" />
									<span>{t("bots.groupSession.extendOneRound")}</span>
								</button>
								<button
									type="button"
									data-group-session-stop=""
									disabled={stoppingSession || sessionActionBusy}
									onClick={() => void handleStopRoundtableSession()}
									className="omp-bot-row inline-flex shrink-0 items-center gap-1 rounded-lg border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1 text-omp-xxs font-medium text-(--omp-text) hover:border-(--omp-error)/40 hover:text-(--omp-error) disabled:cursor-not-allowed disabled:opacity-45"
								>
									<Square size={10} className="shrink-0 fill-current" />
									<span>{t("bots.groupSession.pauseTakeOver")}</span>
								</button>
							</div>
						</div>

						{activeSession.status === "paused" && (
							<div className="flex flex-wrap items-center gap-2">
								<input
									type="text"
									data-group-session-resume-guidance=""
									value={resumeGuidance}
									onChange={e => setResumeGuidance(e.target.value)}
									onKeyDown={e => {
										if (e.key === "Enter" && !isImeKeyEvent(e.nativeEvent)) {
											e.preventDefault();
											void handleResumeSession();
										}
									}}
									placeholder={t("bots.groupSession.resumeGuidancePlaceholder")}
									className="h-7 min-w-[180px] flex-1 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2.5 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-accent) focus:outline-none"
								/>
								<Button
									size="sm"
									variant="primary"
									data-group-session-resume=""
									disabled={sessionActionBusy || stoppingSession}
									onClick={() => void handleResumeSession()}
								>
									<Play size={11} className="mr-1 shrink-0" />
									{t("bots.groupSession.resume")}
								</Button>
							</div>
						)}

						{/* Thin GPU-compositor scaleX round progress rail */}
						<div className="h-[3px] w-full overflow-hidden rounded-full bg-(--omp-selected-bg)">
							<div
								className="omp-group-round-bar h-full w-full rounded-full bg-(--omp-accent)"
								style={{
									transform: `scaleX(${Math.max(0.14, Math.min(1, Math.max(1, activeSession.currentRound) / Math.max(1, activeSession.maxRounds)))})`,
								}}
							/>
						</div>

						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-2">
								{(activeSession.participantIds.length > 0
									? activeSession.participantIds
									: memberBots.map(b => b.id)
								).map(pid => {
									const participant = botById.get(pid);
									const isCompanion = !participant && isCompanionParticipantId(pid);
									const displayName =
										participant?.name ?? activeSession.participantLabels?.[pid] ?? specialistFallback;
									const isSpeaking = activeSession.activeSpeakerIds.includes(pid) || activeRunByBotId.has(pid);
									const isPassed = (activeSession.passedByRound[activeSession.currentRound] ?? []).includes(
										pid,
									);
									const hasSpoken = activeSessionSpokenIds.has(pid);
									const chipInner = (
										<>
											<span
												className={cx(
													"relative inline-flex shrink-0 rounded-full",
													isSpeaking && "omp-bot-node-live",
												)}
											>
												{isCompanion ? (
													<span className="flex size-[18px] items-center justify-center rounded-full bg-(--omp-accent-dim) text-(--omp-accent)">
														<Laptop size={10} />
													</span>
												) : (
													<BotAvatar
														botId={participant?.id ?? pid}
														color={participant?.avatarColor}
														interactive={false}
														shape={participant?.avatarShape}
														size={18}
														state={isSpeaking ? "working" : "idle"}
														still={!isSpeaking}
													/>
												)}
												{(isPassed || hasSpoken) && !isSpeaking && (
													<span className="absolute -right-0.5 -bottom-0.5 flex size-3 items-center justify-center rounded-full bg-(--omp-bg-elevated) ring-1 ring-(--omp-border-muted)">
														<Check
															size={8}
															className={isPassed ? "text-(--omp-dim)" : "text-(--omp-success)"}
														/>
													</span>
												)}
											</span>
											<span className="max-w-[120px] truncate font-medium text-(--omp-text-secondary)">
												{displayName}
											</span>
										</>
									);
									if (participant && onInspectTeammate) {
										return (
											<button
												key={pid}
												type="button"
												data-bot-inspect-teammate={participant.id}
												onClick={() => onInspectTeammate(participant.id)}
												title={t("bots.teammate.watchInSplit", { name: displayName })}
												className={cx(
													"inline-flex items-center gap-1.5 rounded-full bg-(--omp-bg-elevated)/80 py-0.5 pr-2 pl-1 text-omp-xxs transition-colors hover:bg-(--omp-selected-bg)",
													isPassed && "opacity-55",
												)}
											>
												{chipInner}
											</button>
										);
									}
									return (
										<div
											key={pid}
											title={`${displayName}${participant?.role ? ` · ${participant.role}` : isCompanion ? ` · ${t("bots.groupSession.localCompanionBadge")}` : ""}`}
											className={cx(
												"inline-flex items-center gap-1.5 rounded-full bg-(--omp-bg-elevated)/80 py-0.5 pr-2 pl-1 text-omp-xxs",
												isPassed && "opacity-55",
											)}
										>
											{chipInner}
										</div>
									);
								})}
							</div>

							{activeSession.humanIntervened && (
								<span
									data-group-human-steered=""
									className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--omp-accent-dim) px-2.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent)"
								>
									<Hand size={11} className="shrink-0" />
									<span>{t("bots.groupSession.humanSteered")}</span>
								</span>
							)}
						</div>
					</div>
				</div>
			)}

			{/* Live resource lock waiting strip — mounted strictly while any group run waits on a lock */}
			{waitingLockRuns.length > 0 && (
				<div
					data-group-lock-wait-strip=""
					className="shrink-0 border-b border-(--omp-warning)/25 bg-(--omp-warning-dim)/45 px-5 py-1.5 text-omp-xxs"
				>
					<div className={`mx-auto flex w-full ${colWidthClass} flex-wrap items-center gap-1.5`}>
						{waitingLockRuns.map(({ run, lock, botName }) => {
							const lockLabel = t(
								lock.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace",
								{ holder: lock.holderBotName },
							);
							return (
								<span
									key={`lock-wait-${run.id}`}
									data-resource-lock-wait={lock.kind}
									title={lock.target}
									className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
								>
									<Lock size={11} className="shrink-0" />
									<span className="shrink-0 font-semibold">{botName}</span>
									<span className="opacity-60">·</span>
									<span className="truncate">{lockLabel}</span>
								</span>
							);
						})}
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
					onWheel={handleWheel}
					className="omp-bot-transcript-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-5"
				>
					{!hasTranscript ? (
						awaitingInitialMessages ? (
							<div className="m-auto flex items-center justify-center py-10">
								<Spinner size="sm" />
							</div>
						) : (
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
						)
					) : (
						<div ref={transcriptContentRef} className={`mx-auto flex w-full ${colWidthClass} flex-col gap-4`}>
							{(hiddenEarlierCount > 0 || hasMoreGroupMessages) && (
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
							{windowedGroupTimeline.map(
								({ item, prevItem, rawTs: itemTs, showDateDivider, showTimeGap }, windowIdx) => {
									const effectiveShowDateDivider = showDateDivider || windowIdx === 0;
									const effectiveShowTimeGap = !effectiveShowDateDivider && showTimeGap;
									const timeSeparator = effectiveShowDateDivider ? (
										<div
											data-bot-date-divider=""
											className="-my-0.5 flex items-center gap-3 text-omp-xxs font-medium text-(--omp-dim)"
										>
											<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
											<GroupDateDividerText ts={itemTs} className="px-2.5 py-0.5 tabular-nums" />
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
												<div className="pl-[var(--omp-bot-gutter)]">
													<DelegationChainCard
														delegations={item.delegations}
														botsById={botById}
														mode={displayPrefs.delegationDisplay}
														approvals={subApprovals}
														onResolveApproval={handleResolveApproval}
														onAnswerDelegation={handleAnswerDelegation}
														onSelectBot={handleSelectBot}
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
												? subApprovals.find(a => a.botId === delegation.toBotId)
												: undefined;
										return (
											<Fragment key={item.id}>
												{timeSeparator}
												<div className="pl-[var(--omp-bot-gutter)]">
													<DelegationCard
														delegation={delegation}
														fromBot={botById.get(delegation.fromBotId)}
														toBot={botById.get(delegation.toBotId)}
														mode={displayPrefs.delegationDisplay}
														pendingApproval={pendingSubApproval}
														onResolveApproval={handleResolveApproval}
														onAnswerDelegation={handleAnswerDelegation}
														onSelectBot={handleSelectBot}
														onInspectTeammate={onInspectTeammate}
													/>
												</div>
											</Fragment>
										);
									}
									const msg = item.message;
									const prevMsg = prevItem?.kind === "message" ? prevItem.message : null;
									const senderBot = msg.senderBotId ? botById.get(msg.senderBotId) : undefined;
									const isFresh = shouldAnimateNew && !seenMessageIdsRef.current.has(msg.id);
									const settledFromLive =
										msg.senderKind === "bot" &&
										Boolean(msg.runId && recentLiveRunIdsRef.current.has(msg.runId));
									const animateItem = isFresh && !settledFromLive;
									const isUnreadMarker = unreadDividerMessageId === msg.id;
									const isHighlighted =
										activeFindMsgId === msg.id ||
										(highlightedMessageId !== null && msg.id === highlightedMessageId) ||
										(highlightedRunId !== null && msg.runId === highlightedRunId);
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
									const visibleMsgSteps = msg.runId
										? (visibleGroupStepsByRun.get(msg.runId) ?? EMPTY_STEPS)
										: EMPTY_STEPS;
									const activeBotRunId = msg.senderBotId
										? activeRunByBotId.get(msg.senderBotId)?.id
										: undefined;
									const targetBotMsgId = displayPrefs.showToolSteps
										? firstBotMsgIdByRun.get(msg.runId ?? "")
										: lastBotMsgIdByRun.get(msg.runId ?? "");
									const isPrimaryForRun = !msg.runId || targetBotMsgId === msg.id;
									const showMsgSteps =
										msg.senderKind === "bot" &&
										isPrimaryForRun &&
										visibleMsgSteps.length > 0 &&
										msg.runId !== activeBotRunId;
									const roundAnnotation = roundAnnotationsByMsgId.get(msg.id);
									const effectiveDividerRound =
										roundAnnotation?.dividerRound ??
										(windowIdx === 0 &&
										hiddenEarlierCount > 0 &&
										msg.sessionId &&
										typeof msg.round === "number" &&
										msg.stance !== "synthesis"
											? msg.round
											: null);
									const renderRoundDivider = (sessionId: string, round: number) => (
										<div
											data-group-round-divider={`${sessionId}:${round}`}
											className="-my-0.5 flex items-center gap-3 text-omp-xxs font-medium text-(--omp-muted)"
										>
											<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
											<span className="omp-bot-surface-subtle rounded-full px-2.5 py-0.5">
												{round <= 1
													? t("bots.groupSession.round1Label")
													: round === 2
														? t("bots.groupSession.round2Label")
														: t("bots.groupSession.roundNLabel", { round })}
											</span>
											<span className="h-px flex-1 bg-(--omp-border-muted)/70" />
										</div>
									);
									const roundDivider =
										msg.sessionId && effectiveDividerRound !== null
											? renderRoundDivider(msg.sessionId, effectiveDividerRound)
											: null;
									const isGroupedContinuation =
										windowIdx > 0 &&
										msg.senderKind === "bot" &&
										!effectiveShowDateDivider &&
										!effectiveShowTimeGap &&
										!isUnreadMarker &&
										!roundDivider &&
										!(roundAnnotation && roundAnnotation.beforeBlocks.length > 0) &&
										!showMsgSteps &&
										prevMsg?.senderKind === "bot" &&
										prevMsg.senderBotId === msg.senderBotId &&
										(prevMsg.companionLabel ?? null) === (msg.companionLabel ?? null) &&
										(!msg.runId || !prevMsg.runId || prevMsg.runId === msg.runId) &&
										!shouldBreakMessageGroup(prevMsg.createdAt, msg.createdAt);

									const attachmentBotId =
										(msg.senderBotId && (botById.size === 0 || botById.has(msg.senderBotId))
											? msg.senderBotId
											: undefined) ??
										msg.mentions?.find(id => botById.has(id)) ??
										primaryGroupBotId ??
										msg.senderBotId ??
										msg.mentions?.[0];

									return (
										<Fragment key={msg.id}>
											{timeSeparator}
											{unreadSeparator}
											{msg.sessionId &&
												roundAnnotation?.beforeBlocks.map(chip => (
													<Fragment key={`before-passed-${msg.sessionId}-${chip.round}`}>
														{chip.needsDivider && renderRoundDivider(msg.sessionId!, chip.round)}
														<div
															data-group-passed-chip={`${msg.sessionId}:${chip.round}`}
															className="flex items-center pl-[var(--omp-bot-gutter)] text-omp-xxs text-(--omp-dim)"
														>
															<span className="omp-bot-surface-subtle inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5">
																<Check size={11} className="shrink-0 text-(--omp-success)" />
																<span>
																	{t("bots.groupSession.passedQuietly", {
																		names: chip.names.join(", "),
																	})}
																</span>
															</span>
														</div>
													</Fragment>
												))}
											{roundDivider}
											<GroupMessageRow
												msg={msg}
												senderBot={senderBot}
												companionMentionHandle={
													!senderBot && msg.companionLabel?.trim()
														? resolveCompanionMentionHandle(msg, companionMentionCandidates, sessionsById)
														: undefined
												}
												attachmentBotId={attachmentBotId}
												showTimeGap={effectiveShowTimeGap}
												isGroupedContinuation={isGroupedContinuation}
												animateItem={animateItem}
												isHighlighted={isHighlighted}
												showMsgSteps={showMsgSteps}
												msgSteps={visibleMsgSteps}
												retryPrompt={promptByGroupMsgId.get(msg.id) ?? null}
												sending={sending}
												archived={Boolean(group.archived)}
												onQuote={handleQuoteInsert}
												onEdit={handleEditResend}
												onRetryBotMessage={handleRetryBotMessage}
												onViewCardAction={handleViewCardAction}
												onInspectTeammate={onInspectTeammate}
											/>
											{msg.sessionId &&
												roundAnnotation?.afterBlocks.map(chip => (
													<Fragment key={`passed-${msg.sessionId}-${chip.round}`}>
														{chip.needsDivider && renderRoundDivider(msg.sessionId!, chip.round)}
														<div
															data-group-passed-chip={`${msg.sessionId}:${chip.round}`}
															className="flex items-center pl-[var(--omp-bot-gutter)] text-omp-xxs text-(--omp-dim)"
														>
															<span className="omp-bot-surface-subtle inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5">
																<Check size={11} className="shrink-0 text-(--omp-success)" />
																<span>
																	{t("bots.groupSession.passedQuietly", {
																		names: chip.names.join(", "),
																	})}
																</span>
															</span>
														</div>
													</Fragment>
												))}
										</Fragment>
									);
								},
							)}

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
															<GroupRelativeTime
																ts={entry.steps[0].startedAt}
																className="text-omp-xxs tabular-nums text-(--omp-dim)"
															/>
														)}
													</div>
												)}
												<ToolRunGroup steps={entry.steps} />
											</div>
										</div>
									);
								})}

							<GroupLiveTurns
								groupId={group.id}
								memberBots={memberBots}
								botById={botById}
								activeRunByBotId={activeRunByBotId}
								showToolSteps={displayPrefs.showToolSteps}
								cancellingRunIds={cancellingRunIds}
								onCancelRun={handleCancelMemberRun}
								onInspectTeammate={onInspectTeammate}
							/>

							{queuedGroupRuns.map(run => {
								const queuedBot = botById.get(run.botId);
								const isCancellingQueued = cancellingRunIds.has(run.id);
								return (
									<div
										key={`group-queued-${run.id}`}
										data-bot-queued-run={run.id}
										className="omp-msg-enter flex items-center gap-2.5 pl-[var(--omp-bot-gutter)] text-omp-xs text-(--omp-muted)"
									>
										<div className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-2 rounded-full border-dashed px-3 py-1">
											{queuedBot && (
												<BotAvatar
													botId={queuedBot.id}
													color={queuedBot.avatarColor}
													interactive={false}
													shape={queuedBot.avatarShape}
													size={16}
													still
												/>
											)}
											<span className="truncate font-medium text-(--omp-text)">
												{queuedBot?.name ?? run.botId}
											</span>
											<span className="text-omp-xxs text-(--omp-dim)">{t("bots.runState.queued")}</span>
											<button
												type="button"
												disabled={isCancellingQueued}
												onClick={() => handleCancelMemberRun(run.id)}
												aria-label={t("bots.cancelQueued")}
												title={t("bots.cancelQueued")}
												className="rounded-full p-0.5 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-45"
											>
												<X size={12} />
											</button>
										</div>
									</div>
								);
							})}
						</div>
					)}

					{failedGroupRuns.length > 0 &&
						!hasActiveMemberRun &&
						queuedGroupRuns.length === 0 &&
						!hasGroupStreaming && (
							<div
								role="alert"
								className={`mx-auto mt-4 flex w-full ${colWidthClass} items-center gap-2.5 rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) px-3.5 py-2.5 text-omp-xs text-(--omp-text)`}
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
												<GroupRelativeTime
													ts={failedAt}
													className="ml-2 text-omp-xxs tabular-nums text-(--omp-muted)"
												/>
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

				{/* Minimap turn navigator (appears automatically once 3+ user turns exist) */}
				<ConversationNavigator
					activeIndex={activeAnchorIndex}
					anchors={groupAnchors}
					onNavigate={handleNavigateAnchor}
				/>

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
				<div className={`relative mx-auto flex w-full ${colWidthClass} flex-col gap-2`}>
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />
					{displayedGroupApprovals.map(approval => {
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
									timestamp={<GroupRelativeTime ts={approval.resolvedAt ?? approval.createdAt} />}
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
						const requestingBot = botById.get(approval.botId);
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
										{requestingBot && (
											<span className="omp-bot-surface-subtle shrink-0 rounded-full px-2 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
												{requestingBot.name}
											</span>
										)}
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
					<GroupComposerInput
						group={group}
						targetKey={targetKey}
						primaryGroupBotId={primaryGroupBotId}
						memberBots={memberBots}
						companionMentionCandidates={companionMentionCandidates}
						textareaRef={textareaRef}
						composerHandleRef={composerHandleRef}
						hasActiveGroupRuns={activeGroupRuns.length > 0 || Boolean(activeSession)}
						sending={sending}
						stopping={stopping}
						shiftEnterToSend={shiftEnterToSend}
						onAttachFiles={attachFiles}
						onPaste={handlePaste}
						onSendGroupContent={sendGroupContent}
						onStopGroupRuns={handleStopGroupRuns}
						onOpenDrawer={onOpenDrawer}
						onOpenSideQuestion={onOpenSideQuestion}
						onOpenStartRoundtable={openStartRoundtable}
					/>
				</div>
			</div>

			<Modal
				open={workspaceActive && startRoundtableOpen}
				onClose={() => {
					if (!startingRoundtable) {
						setRoundtableModalError(null);
						setStartRoundtableOpen(false);
					}
				}}
				title={t("bots.groupSession.startTitle")}
				size="md"
			>
				<form
					data-group-roundtable-modal=""
					className="flex flex-col gap-3.5"
					onSubmit={e => {
						e.preventDefault();
						void handleSubmitStartRoundtable();
					}}
				>
					<BotActionError message={roundtableModalError} onDismiss={() => setRoundtableModalError(null)} />
					<div className="flex flex-col gap-1">
						<label htmlFor="roundtable-topic-input" className="text-omp-xs font-medium text-(--omp-text)">
							{t("bots.groupSession.topicLabel")}
						</label>
						<Input
							id="roundtable-topic-input"
							data-roundtable-topic=""
							value={roundtableTopic}
							onChange={e => setRoundtableTopic(e.target.value)}
							placeholder={t("bots.groupSession.topicPlaceholder")}
							required
						/>
					</div>

					<div className="flex flex-col gap-1">
						<label htmlFor="roundtable-opening-input" className="text-omp-xs font-medium text-(--omp-text)">
							{t("bots.groupSession.openingLabel")}
						</label>
						<TextArea
							id="roundtable-opening-input"
							data-roundtable-opening=""
							rows={3}
							value={roundtableOpening}
							onChange={e => setRoundtableOpening(e.target.value)}
							placeholder={t("bots.groupSession.openingPlaceholder")}
						/>
					</div>

					<div className="flex items-center justify-between gap-3">
						<label htmlFor="roundtable-max-rounds" className="text-omp-xs font-medium text-(--omp-text)">
							{t("bots.groupSession.maxRoundsLabel")}
						</label>
						<Input
							id="roundtable-max-rounds"
							data-roundtable-max-rounds=""
							type="number"
							min={1}
							max={10}
							value={roundtableMaxRoundsDraft}
							onChange={e => setRoundtableMaxRoundsDraft(e.target.value)}
							onBlur={() => {
								const parsed = Number.parseInt(roundtableMaxRoundsDraft.trim(), 10);
								const clamped = Number.isFinite(parsed) ? Math.max(1, Math.min(10, parsed)) : 3;
								setRoundtableMaxRoundsDraft(String(clamped));
							}}
							className="w-20 text-center tabular-nums"
						/>
					</div>

					<div className="flex flex-col gap-1.5">
						<span className="text-omp-xs font-medium text-(--omp-text)">
							{t("bots.groupSession.participantsLabel")}
						</span>
						<div className="flex flex-wrap gap-1.5">
							{memberBots.map(member => {
								const checked = roundtableParticipants.includes(member.id);
								return (
									<button
										key={member.id}
										type="button"
										role="checkbox"
										aria-checked={checked}
										data-roundtable-participant={member.id}
										onClick={() => {
											setRoundtableParticipants(prev =>
												prev.includes(member.id)
													? prev.filter(id => id !== member.id)
													: [...prev, member.id],
											);
										}}
										className={cx(
											"inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-omp-xs transition-colors",
											checked
												? "border-(--omp-accent) bg-(--omp-accent-dim) text-(--omp-text)"
												: "border-(--omp-border-muted) text-(--omp-muted) hover:border-(--omp-border)",
										)}
									>
										<BotAvatar
											botId={member.id}
											color={member.avatarColor}
											interactive={false}
											shape={member.avatarShape}
											size={16}
											still
										/>
										<span>{member.name}</span>
										{checked && <Check size={11} className="text-(--omp-accent)" />}
									</button>
								);
							})}
						</div>
					</div>

					<div className="flex items-center justify-end gap-2 pt-1">
						<Button
							type="button"
							variant="secondary"
							disabled={startingRoundtable}
							onClick={() => setStartRoundtableOpen(false)}
						>
							{t("common.cancel")}
						</Button>
						<Button
							type="submit"
							variant="primary"
							data-roundtable-submit=""
							disabled={startingRoundtable || !roundtableTopic.trim() || roundtableParticipants.length === 0}
						>
							<Sparkles size={13} className="mr-1" />
							{t("bots.groupSession.startButton")}
						</Button>
					</div>
				</form>
			</Modal>

			<ConfirmDialog
				open={workspaceActive && confirmClearHistoryOpen}
				title={t("bots.group.clearHistory")}
				message={t("bots.group.clearHistoryConfirm", { name: group.name })}
				confirmLabel={t("bots.group.clearHistory")}
				busy={clearingHistory}
				onCancel={() => {
					if (!clearingHistory) setConfirmClearHistoryOpen(false);
				}}
				onConfirm={() => void handleConfirmClearHistory()}
			/>
		</section>
	);
}
