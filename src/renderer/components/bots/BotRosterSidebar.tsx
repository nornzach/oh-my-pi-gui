import {
	AlertTriangle,
	Archive,
	ArchiveRestore,
	ArrowUpCircle,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Cloud,
	Container,
	Copy,
	Cpu,
	GitBranch,
	Lock,
	MessageSquare,
	Pause,
	Play,
	Plus,
	RefreshCw,
	Search,
	Settings,
	Settings2,
	Square,
	Trash2,
	Users,
	X,
	Zap,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { isSilentBackgroundBotRun, isSilentBackgroundFailureRun } from "../../../shared/bot-core/background-runs";
import {
	BOT_HOST_APP_VERSION,
	evaluateHostUpgradeStatus,
	formatHostVersionLabel,
	normalizeSemverString,
} from "../../../shared/bot-host-version";
import { type BotPreviewInput, summarizeBotMessagePreview } from "../../../shared/bot-message-preview";
import { localizeDefaultChiefPreview } from "../../../shared/bot-presets";
import type {
	BotApproval,
	BotBriefing,
	BotComputer,
	BotCrossCallLink,
	BotDeferredApproval,
	BotDelegation,
	BotGroup,
	BotGroupSession,
	BotHostMode,
	BotHumanRequest,
	BotProfile,
	BotResourceLockWaitInfo,
	BotRoutine,
	BotRoutineProposal,
	BotRun,
	BotTargetSummary,
	SavedRemoteHost,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useLang, useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useMinuteTick } from "../../lib/now-tick";
import { type BotMultiHostSearchHit, resolveActiveHostKey, useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { Button, ConfirmDialog, Spinner } from "../common";
import { BotAvatar, type BotAvatarState, RoomAvatar } from "./avatar/BotAvatar";
import { BotCallPulseOverlay } from "./BotCallPulseOverlay";
import { botErrorMessage } from "./BotFeedback";
import { BotHostActionMenu } from "./BotHostActionMenu";
import { BotWaitingPopover, type OtherHostWaitingItem } from "./BotWaitingPopover";
import { formatBotExactDateTime, formatBotRosterTime } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { WorkingDots } from "./ToolRunGroup";

export interface BotRosterSidebarProps {
	onOpenCreateBot: () => void;
	onOpenCreateGroup: () => void;
	onOpenSettings: () => void;
	onOpenAddRemoteHost?: () => void;
	onOpenSyncLocalBots?: () => void;
	onOpenEditHostSsh?: (host: SavedRemoteHost) => void;
	onSelectTarget?: (target: { kind: "bot" | "group"; id: string }) => void;
	onSelectHostTarget?: (hostKey: string, target?: { kind: "bot" | "group"; id: string } | null) => void;
	onJumpToMessage?: (
		target: { kind: "bot" | "group"; id: string },
		runId: string | null,
		messageId: string | null,
		threadId?: string | null,
		hostKey?: string | null,
	) => void;
	onEditTarget?: (target: { kind: "bot" | "group"; id: string }) => void;
}

type AttentionTier = 1 | 2 | 3 | 4 | 5 | 6;

const MAX_SUBBOT_INDENT_DEPTH = 2;
const SWARM_CLUSTER_THRESHOLD = 4;

interface SubBotSortMetric {
	tier: AttentionTier;
	activityAt: number;
	updatedAt: number;
}

interface OrderedSubBot {
	bot: BotProfile;
	depth: number;
	rawDepth: number;
	parentId: string | null;
}

interface EphemeralRollupStatus {
	tier: AttentionTier;
	working: boolean;
}

type FractalDisplayItem =
	| { kind: "bot"; entry: OrderedSubBot }
	| {
			kind: "swarm-cluster";
			clusterKey: string;
			parentId: string;
			depth: number;
			count: number;
			memberBotIds: string[];
			runningCount: number;
			waitingCount: number;
			failedCount: number;
			hasUrgent: boolean;
			expanded: boolean;
	  };

function subbotIndentClass(depth: number): string | undefined {
	if (depth <= 0) return undefined;
	if (depth === 1) return "ml-3 border-l border-(--omp-border-muted)/70 pl-1.5";
	return "ml-6 border-l border-(--omp-border-muted)/70 pl-1.5";
}

function orderFractalSubBots(
	bots: readonly BotProfile[],
	getMetric: (bot: BotProfile) => SubBotSortMetric,
): OrderedSubBot[] {
	if (bots.length === 0) return [];
	const visibleById = new Map<string, BotProfile>();
	for (const bot of bots) {
		visibleById.set(bot.id, bot);
	}

	const childrenByParent = new Map<string, BotProfile[]>();
	const roots: BotProfile[] = [];
	for (const bot of bots) {
		const parentId = bot.parentBotId ?? null;
		const parent = parentId && parentId !== bot.id ? visibleById.get(parentId) : undefined;
		if (parent && !parent.isMain) {
			let list = childrenByParent.get(parent.id);
			if (!list) {
				list = [];
				childrenByParent.set(parent.id, list);
			}
			list.push(bot);
		} else {
			roots.push(bot);
		}
	}

	// Bottom-up subtree urgency aggregation so an idle specialist whose depth-1/2 worker
	// needs approval or errored bubbles to the top of the sidebar.
	const subtreeMetricById = new Map<string, SubBotSortMetric>();
	const visiting = new Set<string>();
	const computeSubtreeMetric = (bot: BotProfile): SubBotSortMetric => {
		const cached = subtreeMetricById.get(bot.id);
		if (cached) return cached;
		const own = getMetric(bot);
		if (visiting.has(bot.id)) return own;
		visiting.add(bot.id);
		let bestTier: AttentionTier = own.tier;
		let maxActivityAt = own.activityAt;
		let maxUpdatedAt = own.updatedAt;
		const children = childrenByParent.get(bot.id);
		if (children) {
			for (const child of children) {
				const childMetric = computeSubtreeMetric(child);
				if (childMetric.tier < bestTier) bestTier = childMetric.tier;
				if (childMetric.activityAt > maxActivityAt) maxActivityAt = childMetric.activityAt;
				if (childMetric.updatedAt > maxUpdatedAt) maxUpdatedAt = childMetric.updatedAt;
			}
		}
		visiting.delete(bot.id);
		const aggregated: SubBotSortMetric = {
			tier: bestTier,
			activityAt: maxActivityAt,
			updatedAt: maxUpdatedAt,
		};
		subtreeMetricById.set(bot.id, aggregated);
		return aggregated;
	};
	for (const bot of bots) {
		computeSubtreeMetric(bot);
	}

	const compareBySubtree = (a: BotProfile, b: BotProfile): number => {
		const aMetric = subtreeMetricById.get(a.id) ?? getMetric(a);
		const bMetric = subtreeMetricById.get(b.id) ?? getMetric(b);
		if (aMetric.tier !== bMetric.tier) return aMetric.tier - bMetric.tier;
		if (aMetric.activityAt !== bMetric.activityAt) return bMetric.activityAt - aMetric.activityAt;
		return bMetric.updatedAt - aMetric.updatedAt;
	};

	roots.sort(compareBySubtree);
	for (const list of childrenByParent.values()) {
		list.sort(compareBySubtree);
	}

	const ordered: OrderedSubBot[] = [];
	const visited = new Set<string>();

	const visit = (bot: BotProfile, rawDepth: number, resolvedParentId: string | null) => {
		if (visited.has(bot.id)) return;
		visited.add(bot.id);
		ordered.push({
			bot,
			depth: Math.min(rawDepth, MAX_SUBBOT_INDENT_DEPTH),
			rawDepth,
			parentId: resolvedParentId,
		});
		const children = childrenByParent.get(bot.id);
		if (!children) return;
		for (const child of children) {
			visit(child, rawDepth + 1, bot.id);
		}
	};

	for (const root of roots) {
		visit(root, 0, root.parentBotId ?? null);
	}

	// Cycle guard: ensure cyclic sub-trees without an external root still render cleanly.
	if (visited.size < bots.length) {
		const remaining = bots.filter(b => !visited.has(b.id)).sort(compareBySubtree);
		for (const orphan of remaining) {
			if (!visited.has(orphan.id)) {
				visit(orphan, 0, orphan.parentBotId ?? null);
			}
		}
	}

	return ordered;
}

function buildFractalDisplayItems(
	hostKey: string,
	ordered: readonly OrderedSubBot[],
	getStatus: (bot: BotProfile) => { tier: AttentionTier; working: boolean; waiting: boolean; failed: boolean },
	expandedByKey: Readonly<Record<string, boolean>>,
	forceExpandAll: boolean,
): FractalDisplayItem[] {
	if (ordered.length === 0) return [];
	const directEphemeralByParent = new Map<string, OrderedSubBot[]>();
	for (const entry of ordered) {
		if (entry.bot.ephemeral !== true) continue;
		const pKey = entry.parentId ?? "__root__";
		let list = directEphemeralByParent.get(pKey);
		if (!list) {
			list = [];
			directEphemeralByParent.set(pKey, list);
		}
		list.push(entry);
	}

	const clusteredParentKeys = new Set<string>();
	for (const [pKey, list] of directEphemeralByParent) {
		if (list.length >= SWARM_CLUSTER_THRESHOLD) {
			clusteredParentKeys.add(pKey);
		}
	}
	if (clusteredParentKeys.size === 0) {
		return ordered.map(entry => ({ kind: "bot", entry }));
	}

	// Map each entry index to its owning cluster (direct ephemeral child + its DFS descendants).
	const entryClusterOwner = new Map<number, string>();
	const clusterMembers = new Map<string, OrderedSubBot[]>();
	const clusterDepth = new Map<string, number>();
	for (let i = 0; i < ordered.length; i += 1) {
		const entry = ordered[i]!;
		if (entryClusterOwner.has(i)) continue;
		const pKey = entry.parentId ?? "__root__";
		if (entry.bot.ephemeral === true && clusteredParentKeys.has(pKey)) {
			let members = clusterMembers.get(pKey);
			if (!members) {
				members = [];
				clusterMembers.set(pKey, members);
				clusterDepth.set(pKey, entry.depth);
			}
			entryClusterOwner.set(i, pKey);
			members.push(entry);
			// Capture DFS descendants of this ephemeral worker into the same cluster using unclamped rawDepth (P2-36).
			const baseRawDepth = entry.rawDepth;
			for (let j = i + 1; j < ordered.length; j += 1) {
				const desc = ordered[j]!;
				if (desc.rawDepth <= baseRawDepth) break;
				entryClusterOwner.set(j, pKey);
				members.push(desc);
			}
		}
	}

	const items: FractalDisplayItem[] = [];
	const emittedClusters = new Set<string>();
	for (let i = 0; i < ordered.length; i += 1) {
		const ownerParentKey = entryClusterOwner.get(i);
		if (!ownerParentKey) {
			items.push({ kind: "bot", entry: ordered[i]! });
			continue;
		}
		if (emittedClusters.has(ownerParentKey)) continue;
		emittedClusters.add(ownerParentKey);
		const members = clusterMembers.get(ownerParentKey) ?? [];
		const clusterKey = `${hostKey}:${ownerParentKey}`;
		let runningCount = 0;
		let waitingCount = 0;
		let failedCount = 0;
		let hasUrgent = false;
		for (const member of members) {
			const status = getStatus(member.bot);
			if (status.working) runningCount += 1;
			if (status.waiting) waitingCount += 1;
			if (status.failed) failedCount += 1;
			if (status.tier <= 3) hasUrgent = true;
		}
		const explicit = expandedByKey[clusterKey];
		const expanded = forceExpandAll || (explicit !== undefined ? explicit : hasUrgent);
		items.push({
			kind: "swarm-cluster",
			clusterKey,
			parentId: ownerParentKey,
			depth: clusterDepth.get(ownerParentKey) ?? 0,
			count: members.length,
			memberBotIds: members.map(m => m.bot.id),
			runningCount,
			waitingCount,
			failedCount,
			hasUrgent,
			expanded,
		});
		if (expanded) {
			for (const member of members) {
				items.push({ kind: "bot", entry: member });
			}
		}
	}
	return items;
}

const COLLAPSED_HOSTS_STORAGE_KEY = "omp.botHost.collapsedHosts";

const EMPTY_BOTS: BotProfile[] = [];
const EMPTY_GROUPS: BotGroup[] = [];
const EMPTY_GROUP_SESSIONS: BotGroupSession[] = [];
const EMPTY_RUNS: BotRun[] = [];
const EMPTY_ROUTINES: BotRoutine[] = [];
const EMPTY_APPROVALS: BotApproval[] = [];
const EMPTY_PROPOSALS: BotRoutineProposal[] = [];
const EMPTY_BRIEFINGS: BotBriefing[] = [];
const EMPTY_DEFERRED_APPROVALS: BotDeferredApproval[] = [];
const EMPTY_HUMAN_REQUESTS: BotHumanRequest[] = [];
const EMPTY_DELEGATIONS: BotDelegation[] = [];
const EMPTY_CROSS_CALLS: BotCrossCallLink[] = [];
const EMPTY_NUMBER_MAP: Record<string, number> = {};
const EMPTY_COMPUTERS: Record<string, BotComputer> = {};
const EMPTY_STRING_MAP: Record<string, string> = {};
const EMPTY_TRUE_MAP: Record<string, true> = {};
const EMPTY_SUMMARIES_MAP: Record<string, BotTargetSummary> = {};

function readCollapsedHostKeys(): Record<string, true> {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return {};
		const raw = localStorage.getItem(COLLAPSED_HOSTS_STORAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return {};
		const out: Record<string, true> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (v === true) out[k] = true;
		}
		return out;
	} catch {
		return {};
	}
}

function writeCollapsedHostKeys(map: Record<string, true>): void {
	try {
		if (typeof localStorage === "undefined" || typeof localStorage.setItem !== "function") return;
		localStorage.setItem(COLLAPSED_HOSTS_STORAGE_KEY, JSON.stringify(map));
	} catch {
		// ignore storage restrictions
	}
}

function extractHostAddress(baseUrl: string | null | undefined): string {
	if (!baseUrl) return "";
	try {
		return new URL(baseUrl).host || baseUrl;
	} catch {
		return baseUrl.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
	}
}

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
	hostKey: string;
	bot: BotProfile;
	tierKind: "chief" | "sub";
	subbotDepth?: number;
	collapsed: boolean;
	selected: boolean;
	pulsing: boolean;
	unread: number;
	pendingCount: number;
	pendingProposals: number;
	hasPendingExecutiveAttention: boolean;
	logErrors: number;
	working: boolean;
	lockWait?: BotResourceLockWaitInfo | null;
	tier: AttentionTier;
	avatarState: BotAvatarState;
	ephemeralRollup?: EphemeralRollupStatus | null;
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
	onToggleStopStart?: (bot: BotProfile) => void;
	onClone?: (bot: BotProfile) => void;
	onEdit?: (botId: string) => void;
}

const BotRosterRow = memo(function BotRosterRow({
	hostKey,
	bot,
	tierKind,
	subbotDepth = 0,
	collapsed,
	selected,
	pulsing,
	unread,
	pendingCount,
	pendingProposals,
	hasPendingExecutiveAttention,
	logErrors,
	working,
	lockWait,
	tier,
	avatarState,
	ephemeralRollup,
	errorSubtitle,
	lastMsgAt,
	now,
	timeLabels,
	onSelect,
	onToggleStopStart,
	onClone,
	onEdit,
}: BotRosterRowProps) {
	const t = useT();
	const { lang: uiLang } = useLang();
	const hostMode = useBotHostStore(s => s.hostMode);
	// Isolated per-row primitive subscriptions (W2-09): updating one bot never re-renders siblings.
	const workingPhrase = useBotHostStore(s =>
		working && s.displayPrefs.showToolSteps ? s.workingPhrases[bot.id] : undefined,
	);
	const rawPreviewSnippet = useBotHostStore(s => {
		const targetKey = `bot:${bot.id}`;
		const summary = s.targetSummaries[targetKey];
		const botMsgs = s.messages[bot.id];
		const lastBotMsgAt = botMsgs && botMsgs.length > 0 ? (botMsgs[botMsgs.length - 1]?.createdAt ?? 0) : 0;
		const summaryAt = summary?.lastMessageAt ?? 0;
		if (summary?.lastPreview && summaryAt > lastBotMsgAt) return summary.lastPreview;
		return latestPreviewText(botMsgs) ?? summary?.lastPreview ?? null;
	});
	const isStopped = bot.status === "stopped";
	const lockLabel = lockWait
		? t(lockWait.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace", {
				holder: lockWait.holderBotName,
			})
		: null;
	const lastSnippet = bot.isMain
		? localizeDefaultChiefPreview(rawPreviewSnippet, uiLang, hostMode === "local" ? "local" : "remote")
		: rawPreviewSnippet;
	const subtitle =
		lockLabel ||
		(working ? workingPhrase || t("bots.thinking") : errorSubtitle || lastSnippet || bot.role || t("bots.idle"));
	const attentionTotal = pendingCount + pendingProposals;
	const rollupTier = ephemeralRollup?.tier ?? 6;
	const rollupWorking = Boolean(ephemeralRollup?.working);
	const hasAnyAlert =
		attentionTotal > 0 ||
		hasPendingExecutiveAttention ||
		Boolean(lockWait) ||
		unread > 0 ||
		logErrors > 0 ||
		tier <= 3 ||
		rollupTier <= 3 ||
		rollupWorking;

	if (collapsed) {
		const isErrorDot = tier === 1 || tier === 3 || rollupTier === 1 || rollupTier === 3 || logErrors > 0;
		const isWarningDot =
			!isErrorDot &&
			(tier === 2 || rollupTier === 2 || attentionTotal > 0 || hasPendingExecutiveAttention || Boolean(lockWait));
		const isWorkingRollupDot = !isErrorDot && !isWarningDot && rollupWorking && unread === 0;
		const effectiveAvatarState: BotAvatarState = avatarState === "idle" && rollupWorking ? "working" : avatarState;
		return (
			<button
				type="button"
				title={`${bot.name}${bot.role ? ` · ${bot.role}` : ""}${lockLabel ? ` · ${lockLabel}` : ""}${isStopped ? ` · ${t("bots.computerState.stopped")}` : ""}`}
				aria-label={bot.name}
				aria-current={selected ? "page" : undefined}
				data-bot-stopped={isStopped ? "true" : undefined}
				data-resource-lock-wait={lockWait?.kind ?? undefined}
				onClick={() => onSelect(bot.id)}
				className={cx(
					"omp-bot-row relative mx-auto flex size-11 shrink-0 items-center justify-center",
					selected && "omp-bot-row-active",
					pulsing && "ring-1 ring-(--omp-accent)/45",
					isStopped && "opacity-65",
				)}
			>
				<BotAvatar
					botId={bot.id}
					color={bot.avatarColor}
					interactive={false}
					shape={bot.avatarShape}
					size={tierKind === "chief" ? 36 : 30}
					state={effectiveAvatarState}
					still={!working && !rollupWorking}
				/>
				{hasAnyAlert ? (
					<span
						data-bot-attention-dot={hasPendingExecutiveAttention ? bot.id : undefined}
						data-ephemeral-rollup={
							ephemeralRollup
								? rollupTier === 1 || rollupTier === 3
									? "error"
									: rollupTier === 2
										? "waiting"
										: rollupWorking
											? "working"
											: undefined
								: undefined
						}
						className={cx(
							"absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-(--omp-sidebar-bg)",
							isErrorDot
								? "bg-(--omp-error)"
								: isWarningDot
									? "bg-(--omp-warning)"
									: isWorkingRollupDot
										? "omp-bot-node-live bg-(--omp-accent)"
										: "bg-(--omp-accent)",
						)}
					/>
				) : isStopped ? (
					<span
						data-bot-stopped-dot={bot.id}
						className="absolute top-1.5 right-1.5 size-2 rounded-full bg-(--omp-dim) ring-2 ring-(--omp-sidebar-bg)"
					/>
				) : null}
			</button>
		);
	}

	const isChief = tierKind === "chief";

	return (
		<div
			className={cx("group/row relative", subbotIndentClass(subbotDepth))}
			data-bot-anchor={`${hostKey}:${bot.id}`}
			data-bot-name-anchor={`${hostKey}:${bot.name.trim().toLowerCase()}`}
			data-bot-chief-anchor={bot.isMain ? hostKey : undefined}
			data-bot-stopped={isStopped ? "true" : undefined}
			data-subbot-depth={subbotDepth > 0 ? subbotDepth : undefined}
		>
			<button
				type="button"
				aria-current={selected ? "page" : undefined}
				onClick={() => onSelect(bot.id)}
				className={cx(
					"omp-bot-row flex w-full items-center text-left",
					isChief ? "gap-2.5 px-2 py-2" : "gap-2 px-1.5 py-1.5",
					onEdit && "pr-7",
					pulsing && "ring-1 ring-(--omp-accent)/40",
					selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
					isStopped && "opacity-75",
				)}
			>
				<span className={cx("shrink-0", isStopped && "opacity-65 grayscale-[40%]")}>
					<BotAvatar
						botId={bot.id}
						color={bot.avatarColor}
						interactive={selected}
						shape={bot.avatarShape}
						size={isChief ? 34 : subbotDepth > 0 ? 24 : 28}
						state={avatarState}
						still={!working}
					/>
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex items-center justify-between gap-1.5">
						<div className="flex min-w-0 items-center gap-1">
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
							{bot.ephemeral === true && (
								<span
									data-bot-ephemeral-badge={bot.id}
									className="shrink-0 rounded bg-(--omp-accent)/10 px-1 py-px text-omp-xxs font-medium text-(--omp-accent)"
								>
									{t("bots.swarmWorkerBadge")}
								</span>
							)}
							{isStopped && (
								<span
									data-bot-stopped-badge={bot.id}
									className="shrink-0 rounded bg-(--omp-selected-bg) px-1.5 py-px text-omp-xxs font-medium text-(--omp-muted)"
								>
									{t("bots.computerState.stopped")}
								</span>
							)}
							{lockWait && lockLabel && (
								<span
									data-resource-lock-wait={lockWait.kind}
									title={lockWait.target ? `${lockLabel} (${lockWait.target})` : lockLabel}
									className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-warning)"
								>
									<Lock size={9} className="shrink-0" />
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
			{(onToggleStopStart || onClone || onEdit) && (
				<div className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-(--omp-bg-elevated)/90 px-0.5 opacity-0 shadow-(--omp-shadow-xs) backdrop-blur-xs transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
					{onToggleStopStart && bot.status !== "provisioning" && (
						<button
							type="button"
							data-bot-row-stop-start={bot.id}
							aria-label={isStopped ? t("bots.settings.startBot") : t("bots.settings.stopBot")}
							title={isStopped ? t("bots.settings.startBot") : t("bots.settings.stopBot")}
							onClick={event => {
								event.stopPropagation();
								onToggleStopStart(bot);
							}}
							className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							{isStopped ? <Play size={11} /> : <Pause size={11} />}
						</button>
					)}
					{onClone && (
						<button
							type="button"
							data-bot-row-clone={bot.id}
							aria-label={t("bots.roster.cloneBot")}
							title={t("bots.roster.cloneBot")}
							onClick={event => {
								event.stopPropagation();
								onClone(bot);
							}}
							className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<Copy size={11} />
						</button>
					)}
					{onEdit && (
						<button
							type="button"
							aria-label={t("bots.settings")}
							title={t("bots.settings")}
							onClick={event => {
								event.stopPropagation();
								onEdit(bot.id);
							}}
							className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<Settings2 size={12} />
						</button>
					)}
				</div>
			)}
		</div>
	);
});

interface GroupRosterRowProps {
	hostKey: string;
	group: BotGroup;
	memberBots: BotProfile[];
	selected: boolean;
	unread: number;
	liveSession: BotGroupSession | null;
	lastGroupAt: number | undefined;
	groupPending: number;
	groupWorking: boolean;
	groupErrorText: string | null;
	hasGroupFailed: boolean;
	groupPulsing: boolean;
	now: number;
	timeLabels: {
		today: string;
		yesterday: string;
		justNow: string;
		minutesAgo: (count: number) => string;
	};
	onSelect: (groupId: string) => void;
	onArchive: (groupId: string) => void;
	onEdit?: (groupId: string) => void;
}

const GroupRosterRow = memo(function GroupRosterRow({
	hostKey,
	group,
	memberBots,
	selected,
	unread,
	liveSession,
	lastGroupAt,
	groupPending,
	groupWorking,
	groupErrorText,
	hasGroupFailed,
	groupPulsing,
	now,
	timeLabels,
	onSelect,
	onArchive,
	onEdit,
}: GroupRosterRowProps) {
	const t = useT();
	// Isolated per-row primitive subscription (W2-09).
	const groupSnippet = useBotHostStore(s => {
		const summary = s.targetSummaries[`group:${group.id}`];
		const gMsgs = s.groupMessages[group.id];
		return latestPreviewText(gMsgs) ?? summary?.lastPreview ?? null;
	});
	const isMission = group.kind === "mission";
	const groupSubtitle = liveSession
		? liveSession.status === "paused"
			? t("bots.groupSession.pausedStatus")
			: t("bots.groupSession.sidebarLive", {
					current: Math.max(1, liveSession.currentRound),
					max: Math.max(1, liveSession.maxRounds),
				})
		: groupWorking
			? t("bots.thinking")
			: groupErrorText || groupSnippet || t("bots.groupMemberCount", { count: group.memberIds.length });
	// F-20: Allow archiving both mission and persistent groups whenever no roundtable is active.
	const canQuickArchive = !liveSession;
	const hasTwoHoverActions = canQuickArchive && Boolean(onEdit);

	return (
		<div data-group-anchor={`${hostKey}:${group.id}`} className="group/row relative">
			<button
				type="button"
				aria-current={selected ? "page" : undefined}
				onClick={() => onSelect(group.id)}
				className={cx(
					"omp-bot-row flex w-full items-center gap-2 px-2 py-2 text-left",
					hasTwoHoverActions ? "pr-13" : (onEdit || canQuickArchive) && "pr-7",
					selected ? "omp-bot-row-active text-(--omp-text)" : "text-(--omp-text-secondary)",
					groupPulsing && "ring-1 ring-(--omp-accent)/45",
				)}
			>
				<RoomAvatar members={memberBots} size={30} />
				<div className="min-w-0 flex-1">
					<div className="flex items-center justify-between gap-1.5">
						<div className="flex min-w-0 items-center gap-1">
							<span className="truncate text-omp-xs font-medium text-(--omp-text)">{group.name}</span>
							{isMission && (
								<span
									title={t("bots.groupSession.missionBadge")}
									className="shrink-0 rounded-md bg-(--omp-accent-dim) px-1 py-px text-omp-xxs font-medium text-(--omp-accent)"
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
									className={cx(
										"ml-0.5 size-1.5 shrink-0 rounded-full",
										liveSession.status === "paused"
											? "bg-(--omp-warning)"
											: "omp-bot-node-live bg-(--omp-accent)",
									)}
								/>
							) : (
								groupWorking && <WorkingDots />
							)}
							<span
								className={cx(
									"truncate",
									liveSession
										? liveSession.status === "paused"
											? "font-medium text-(--omp-warning)"
											: "font-medium text-(--omp-accent)"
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
						data-group-row-archive={group.id}
						aria-label={t("bots.groupSession.archive")}
						title={t("bots.groupSession.archive")}
						onClick={event => {
							event.stopPropagation();
							onArchive(group.id);
						}}
						className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)"
					>
						<Archive size={12} />
					</button>
				)}
				{onEdit && (
					<button
						type="button"
						aria-label={t("bots.groupSettings")}
						title={t("bots.groupSettings")}
						onClick={event => {
							event.stopPropagation();
							onEdit(group.id);
						}}
						className="flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)"
					>
						<Settings2 size={12} />
					</button>
				)}
			</div>
		</div>
	);
});

interface HostTreeNode {
	hostKey: string;
	hostKind: "local" | "local-docker" | "remote";
	mode: BotHostMode;
	isActive: boolean;
	isSwitching: boolean;
	isUpgrading: boolean;
	displayName: string;
	description: string;
	subtitleFallback: string;
	status: "online" | "offline" | "connecting" | "loading" | "needs-repair" | "error" | "safe-mode";
	versionLabel: string | null;
	needsUpgrade: boolean;
	canUpgrade: boolean;
	savedHost?: SavedRemoteHost;
	bots: BotProfile[];
	groups: BotGroup[];
}

export function BotRosterSidebar({
	onOpenCreateBot,
	onOpenCreateGroup,
	onOpenSettings,
	onOpenAddRemoteHost,
	onOpenSyncLocalBots,
	onOpenEditHostSsh,
	onSelectTarget,
	onSelectHostTarget,
	onJumpToMessage,
	onEditTarget,
}: BotRosterSidebarProps) {
	const t = useT();
	const { lang: uiLang } = useLang();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connection = useBotHostStore(s => (workspaceActive ? s.connection : null));
	const connectionBaseUrl = connection?.baseUrl ?? "";
	const connectionState = useBotHostStore(s => (workspaceActive ? s.connectionState : "disconnected"));
	const connected = useBotHostStore(s => (workspaceActive ? s.connected : false));
	const connecting = useBotHostStore(s => (workspaceActive ? s.connecting : false));
	const connectionError = useBotHostStore(s => (workspaceActive ? s.error : null));
	const hostSafeMode = useBotHostStore(s => (workspaceActive ? s.hostSafeMode : null));
	const hostVersion = useBotHostStore(s => (workspaceActive ? s.hostVersion : null));
	const hostAppVersion = useBotHostStore(s => (workspaceActive ? s.hostAppVersion : null));
	const hostBootstrapLoaded = useBotHostStore(s => (workspaceActive ? s.hostBootstrapLoaded : false));
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const savedRemoteHosts = useBotHostStore(s => s.savedRemoteHosts);
	const localHostProfile = useBotHostStore(s => s.localHostProfile);
	const hostRostersByKey = useBotHostStore(s => s.hostRostersByKey);
	const hostRostersLoading = useBotHostStore(s => s.hostRostersLoading);
	const remoteUpgradingHostId = useBotHostStore(s => s.remoteUpgradingHostId);
	const switchingHostId = useBotHostStore(s => s.switchingHostId);
	const switchingToHostKey = useBotHostStore(s => s.switchingToHostKey);
	const syncingModelCatalog = useBotHostStore(s => s.syncingModelCatalog);
	const dockerStatus = useBotHostStore(s => s.dockerStatus);
	const crossCallLinks = useBotHostStore(s => (workspaceActive ? s.crossCallLinks : EMPTY_CROSS_CALLS));
	const delegations = useBotHostStore(s => (workspaceActive ? s.delegations : EMPTY_DELEGATIONS));
	const bots = useBotHostStore(s => (workspaceActive ? s.bots : EMPTY_BOTS));
	const groups = useBotHostStore(s => (workspaceActive ? s.groups : EMPTY_GROUPS));
	const groupSessions = useBotHostStore(s => (workspaceActive ? s.groupSessions : EMPTY_GROUP_SESSIONS));
	const runs = useBotHostStore(s => (workspaceActive ? s.runs : EMPTY_RUNS));
	const routines = useBotHostStore(s => (workspaceActive ? s.routines : EMPTY_ROUTINES));
	const approvals = useBotHostStore(s => (workspaceActive ? s.approvals : EMPTY_APPROVALS));
	const routineProposals = useBotHostStore(s => (workspaceActive ? s.routineProposals : EMPTY_PROPOSALS));
	const briefings = useBotHostStore(s => (workspaceActive ? s.briefings : EMPTY_BRIEFINGS));
	const deferredApprovals = useBotHostStore(s => (workspaceActive ? s.deferredApprovals : EMPTY_DEFERRED_APPROVALS));
	const humanRequests = useBotHostStore(s => (workspaceActive ? s.humanRequests : EMPTY_HUMAN_REQUESTS));
	const unreadLogErrorsByBot = useBotHostStore(s => (workspaceActive ? s.unreadLogErrorsByBot : EMPTY_NUMBER_MAP));
	const computers = useBotHostStore(s => (workspaceActive ? s.computers : EMPTY_COMPUTERS));
	// W2-09: Subscribe only to primitive per-target lastMessageAt maps instead of full message arrays / workingPhrases.
	const botLastMessageAtById = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive) return EMPTY_NUMBER_MAP;
			const out: Record<string, number> = {};
			for (const [botId, list] of Object.entries(s.messages)) {
				if (list && list.length > 0) {
					const last = list[list.length - 1];
					if (last) out[botId] = last.createdAt;
				}
			}
			return out;
		}),
	);
	const groupLastMessageAtById = useBotHostStore(
		useShallow(s => {
			if (!workspaceActive) return EMPTY_NUMBER_MAP;
			const out: Record<string, number> = {};
			for (const [groupId, list] of Object.entries(s.groupMessages)) {
				if (list && list.length > 0) {
					const last = list[list.length - 1];
					if (last) out[groupId] = last.createdAt;
				}
			}
			return out;
		}),
	);
	const unreadCounts = useBotHostStore(s => (workspaceActive ? s.unreadCounts : EMPTY_NUMBER_MAP));
	const failedAttention = useBotHostStore(s => (workspaceActive ? s.failedAttention : EMPTY_STRING_MAP));
	const dismissedFailedRunIds = useBotHostStore(s => (workspaceActive ? s.dismissedFailedRunIds : EMPTY_TRUE_MAP));
	const targetSummaries = useBotHostStore(s => (workspaceActive ? s.targetSummaries : EMPTY_SUMMARIES_MAP));
	const activeBotId = useBotHostStore(s => (workspaceActive ? s.activeBotId : null));
	const activeTarget = useBotHostStore(s => (workspaceActive ? s.activeTarget : null));

	const setActiveTarget = useBotHostStore(s => s.setActiveTarget);
	const archiveGroup = useBotHostStore(s => s.archiveGroup);
	const stopBot = useBotHostStore(s => s.stopBot);
	const startBot = useBotHostStore(s => s.startBot);
	const cloneBot = useBotHostStore(s => s.cloneBot);
	const stopAllBots = useBotHostStore(s => s.stopAllBots);
	const bulkRetireBots = useBotHostStore(s => s.bulkRetireBots);
	const requestJumpToRun = useBotHostStore(s => s.requestJumpToRun);
	const searchMessages = useBotHostStore(s => s.searchMessages);
	const searchMessagesAllHosts = useBotHostStore(s => s.searchMessagesAllHosts);
	const updateLocalHostProfile = useBotHostStore(s => s.updateLocalHostProfile);
	const updateSavedRemoteHost = useBotHostStore(s => s.updateSavedRemoteHost);
	const loadAllHostRosters = useBotHostStore(s => s.loadAllHostRosters);
	const selectHostTarget = useBotHostStore(s => s.selectHostTarget);
	const upgradeRemoteHost = useBotHostStore(s => s.upgradeRemoteHost);
	const cancelRemoteUpgrade = useBotHostStore(s => s.cancelRemoteUpgrade);
	const syncModelCatalogToRemote = useBotHostStore(s => s.syncModelCatalogToRemote);
	const disconnect = useBotHostStore(s => s.disconnect);
	const removeSavedRemoteHost = useBotHostStore(s => s.removeSavedRemoteHost);

	const activeHostKey = useMemo(
		() => resolveActiveHostKey({ hostMode, connection, savedRemoteHosts }),
		[hostMode, connection, savedRemoteHosts],
	);

	const isHostReady = hostMode === "local" || connectionState === "connected" || connected;
	const connectionDotClass = hostSafeMode?.active
		? "bg-(--omp-warning)"
		: connectionError && connectionState !== "reconnecting"
			? "bg-(--omp-error)"
			: connectionState === "connecting" || connectionState === "reconnecting"
				? "bg-(--omp-warning)"
				: connectionState === "connected" || connected
					? "bg-(--omp-success)"
					: "bg-(--omp-border-strong)";

	const [collapsed, setCollapsed] = useState(() => (typeof window !== "undefined" ? window.innerWidth < 900 : false));
	const [collapsedHostKeys, setCollapsedHostKeys] = useState<Record<string, true>>(readCollapsedHostKeys);
	const [swarmClusterExpandedByKey, setSwarmClusterExpandedByKey] = useState<Record<string, boolean>>({});
	const [archivedDrawerOpen, setArchivedDrawerOpen] = useState(false);
	const [desktopAppVersion, setDesktopAppVersion] = useState<string>(BOT_HOST_APP_VERSION);
	const [confirmStopAllOpen, setConfirmStopAllOpen] = useState(false);
	const [stoppingAll, setStoppingAll] = useState(false);
	const stoppingAllRef = useRef(false);
	const togglingStopStartIdsRef = useRef<Set<string>>(new Set());
	const cloningBotIdsRef = useRef<Set<string>>(new Set());
	const [bulkRetireTarget, setBulkRetireTarget] = useState<{ clusterKey: string; botIds: string[] } | null>(null);
	const [retiringBulk, setRetiringBulk] = useState(false);
	const retiringBulkRef = useRef(false);
	const userToggledCollapseRef = useRef(false);
	const [query, setQuery] = useState("");
	const [messageHits, setMessageHits] = useState<BotMultiHostSearchHit[]>([]);
	const [searchingMessages, setSearchingMessages] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);
	const searchSeqRef = useRef(0);
	const hostSearchKey = `${hostMode}:${connectionBaseUrl}`;
	const prevHostSearchKeyRef = useRef(hostSearchKey);
	const now = useMinuteTick(workspaceActive);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const rosterInnerRef = useRef<HTMLDivElement>(null);
	const activeQuery = collapsed ? "" : query.trim();

	const toggleHostExpanded = useCallback((key: string) => {
		setCollapsedHostKeys(prev => {
			const next = { ...prev };
			if (next[key]) delete next[key];
			else next[key] = true;
			writeCollapsedHostKeys(next);
			return next;
		});
	}, []);

	const toggleSwarmCluster = useCallback((clusterKey: string, currentlyExpanded: boolean) => {
		setSwarmClusterExpandedByKey(prev => ({
			...prev,
			[clusterKey]: !currentlyExpanded,
		}));
	}, []);

	const expandHostKey = useCallback((key: string) => {
		setCollapsedHostKeys(prev => {
			if (!prev[key]) return prev;
			const next = { ...prev };
			delete next[key];
			writeCollapsedHostKeys(next);
			return next;
		});
	}, []);

	// Fetch desktop app version once for accurate per-host upgrade evaluation.
	useEffect(() => {
		if (!workspaceActive) return;
		const versionFn = typeof window !== "undefined" ? window.omp?.updater?.version : undefined;
		if (typeof versionFn !== "function") return;
		let alive = true;
		void versionFn()
			.then(ver => {
				if (!alive) return;
				const normalized = normalizeSemverString(ver);
				if (normalized) setDesktopAppVersion(normalized);
			})
			.catch(() => undefined);
		return () => {
			alive = false;
		};
	}, [workspaceActive]);

	// Hydrate passive rosters for all machines on mount without double-fetching when loadSavedRemoteHosts resolves.
	const savedHostIdsSig = useMemo(() => savedRemoteHosts.map(h => h.id).join(","), [savedRemoteHosts]);
	const hasMultiHostBridge =
		savedRemoteHosts.length > 0 ||
		(typeof window !== "undefined" && typeof window.omp?.botHost?.listSavedHosts === "function");
	const rosterInitializedRef = useRef(false);
	const rosterInitInFlightRef = useRef(false);
	const knownSavedHostIdsRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		if (!workspaceActive) {
			rosterInitializedRef.current = false;
			rosterInitInFlightRef.current = false;
			knownSavedHostIdsRef.current = new Set();
			return;
		}
		if (!hasMultiHostBridge) return;
		const currentIds = savedHostIdsSig ? savedHostIdsSig.split(",") : [];
		if (!rosterInitializedRef.current) {
			rosterInitializedRef.current = true;
			rosterInitInFlightRef.current = true;
			const initialIdSet = new Set(currentIds);
			knownSavedHostIdsRef.current = new Set(currentIds);
			void loadAllHostRosters()
				.finally(() => {
					rosterInitInFlightRef.current = false;
					const latestState = useBotHostStore.getState();
					const settledIds = latestState.savedRemoteHosts.map(h => h.id);
					knownSavedHostIdsRef.current = new Set(settledIds);
					const latestActiveKey = resolveActiveHostKey(latestState);
					const hasProbedAnyRemote = Object.keys(latestState.hostRostersByKey).some(k => k.startsWith("remote:"));
					// Catch any remote host added mid-flight during initial hydration (P2-34) without double-probing the initial loadSavedRemoteHosts() hydration (P1-A).
					if (hasProbedAnyRemote || initialIdSet.size > 0) {
						for (const id of settledIds) {
							if (initialIdSet.has(id)) continue;
							const hostKey = `remote:${id}`;
							if (hostKey === latestActiveKey) continue;
							if (!(hostKey in latestState.hostRostersByKey)) {
								void loadAllHostRosters({ hostKey }).catch(() => undefined);
							}
						}
					}
				})
				.catch(() => undefined);
			return;
		}
		// While the initial loadAllHostRosters() is still running, don't re-fire when its own loadSavedRemoteHosts() updates the list.
		if (rosterInitInFlightRef.current) return;
		const newlyAdded = currentIds.filter(id => !knownSavedHostIdsRef.current.has(id));
		knownSavedHostIdsRef.current = new Set(currentIds);
		for (const id of newlyAdded) {
			void loadAllHostRosters({ hostKey: `remote:${id}` }).catch(() => undefined);
		}
	}, [workspaceActive, hasMultiHostBridge, savedHostIdsSig, loadAllHostRosters]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: invalidate & re-run message search when switching hosts or reconnecting
	useEffect(() => {
		if (!workspaceActive) return;
		if (prevHostSearchKeyRef.current !== hostSearchKey) {
			prevHostSearchKeyRef.current = hostSearchKey;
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
			const state = useBotHostStore.getState();
			const activeKey = resolveActiveHostKey(state);
			const activeHostName =
				activeKey === "local"
					? state.localHostProfile.name.trim() || t("bots.mode.local")
					: activeKey === "local-docker"
						? t("bots.mode.docker")
						: (state.savedRemoteHosts.find(h => `remote:${h.id}` === activeKey)?.name ??
							extractHostAddress(state.connection?.baseUrl) ??
							t("bots.mode.remote"));
			const searchPromise: Promise<BotMultiHostSearchHit[]> =
				typeof searchMessagesAllHosts === "function"
					? searchMessagesAllHosts(activeQuery, 24)
					: searchMessages(activeQuery, 16).then(hits =>
							hits.map(hit => ({
								...hit,
								hostKey: activeKey,
								hostName: activeHostName,
								hostMode: state.hostMode,
								hostId: activeKey.startsWith("remote:") ? activeKey.slice("remote:".length) : null,
							})),
						);
			void searchPromise
				.then(rawHits => {
					if (seq !== searchSeqRef.current) return;
					const deduped: BotMultiHostSearchHit[] = [];
					const seen = new Set<string>();
					for (const hit of rawHits) {
						const hKey = hit.hostKey || activeKey;
						const key = `${hKey}:${hit.targetKind}:${hit.targetId}:${hit.threadId ?? ""}:${hit.messageId}`;
						if (seen.has(key)) continue;
						seen.add(key);
						deduped.push({ ...hit, hostKey: hKey, hostName: hit.hostName || activeHostName });
					}
					setMessageHits(deduped);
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
	}, [workspaceActive, activeQuery, searchMessages, searchMessagesAllHosts, hostSearchKey, isHostReady, t]);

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
		const mainBotId = bots.find(b => b.isMain)?.id ?? null;
		for (const item of briefings) {
			if (item.tier !== "silent_log" && item.readAt === null) {
				counts.set(item.botId, (counts.get(item.botId) ?? 0) + 1);
				if (mainBotId && item.botId !== mainBotId) {
					counts.set(mainBotId, (counts.get(mainBotId) ?? 0) + 1);
				}
			}
		}
		return counts;
	}, [briefings, bots]);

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
			if (run.groupId || isSilentBackgroundBotRun(run, routines)) continue;
			const ts = run.endedAt ?? run.startedAt ?? run.createdAt;
			const prev = map.get(run.botId) ?? 0;
			if (ts > prev) map.set(run.botId, ts);
		}
		return map;
	}, [runs, routines]);

	const latestRunAtByGroup = useMemo(() => {
		const map = new Map<string, number>();
		for (const run of runs) {
			if (!run.groupId || isSilentBackgroundBotRun(run, routines)) continue;
			const ts = run.endedAt ?? run.startedAt ?? run.createdAt;
			const prev = map.get(run.groupId) ?? 0;
			if (ts > prev) map.set(run.groupId, ts);
		}
		return map;
	}, [runs, routines]);

	// Foreground-only active runs: background self-thinking / evolution tracks must NOT mark the chat row "Thinking…".
	const activeRunBotIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of runs) {
			if (
				(run.state === "running" || run.state === "queued") &&
				!run.groupId &&
				!isSilentBackgroundBotRun(run, routines)
			) {
				set.add(run.botId);
			}
		}
		return set;
	}, [runs, routines]);

	const lockWaitByBot = useMemo(() => {
		const map = new Map<string, BotResourceLockWaitInfo>();
		for (const run of runs) {
			if ((run.state === "running" || run.state === "queued") && run.waitingOnResource && !map.has(run.botId)) {
				map.set(run.botId, run.waitingOnResource);
			}
		}
		return map;
	}, [runs]);

	const activeRunGroupIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of runs) {
			if (
				(run.state === "running" || run.state === "queued") &&
				run.groupId &&
				!isSilentBackgroundBotRun(run, routines)
			) {
				set.add(run.groupId);
			}
		}
		return set;
	}, [runs, routines]);

	const silentRunIds = useMemo(() => {
		const set = new Set<string>();
		for (const run of runs) {
			if (isSilentBackgroundBotRun(run, routines)) set.add(run.id);
		}
		return set;
	}, [runs, routines]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: botLastMessageAtById invalidates failed run check when new assistant messages arrive without subscribing to full message arrays
	const failedRunByBot = useMemo(() => {
		const latestByBot = new Map<string, BotRun>();
		for (const run of runs) {
			if (run.groupId || run.state === "skipped_overlap" || isSilentBackgroundFailureRun(run, routines)) continue;
			const ts = run.endedAt ?? run.createdAt;
			const prev = latestByBot.get(run.botId);
			if (!prev || ts > (prev.endedAt ?? prev.createdAt)) {
				latestByBot.set(run.botId, run);
			}
		}
		const failed = new Map<string, BotRun>();
		const storeMessages = useBotHostStore.getState().messages;
		for (const [botId, latest] of latestByBot) {
			if (latest.state !== "failed" || dismissedFailedRunIds[latest.id]) continue;
			const failedAt = latest.endedAt ?? latest.createdAt;
			const msgs = storeMessages[botId] ?? [];
			let newerAssistant: (typeof msgs)[number] | undefined;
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
	}, [runs, routines, botLastMessageAtById, dismissedFailedRunIds]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: groupLastMessageAtById invalidates failed group run check when new messages arrive without subscribing to full group message arrays
	const failedRunByGroup = useMemo(() => {
		const runsByGroup = new Map<string, BotRun[]>();
		for (const run of runs) {
			if (!run.groupId || run.state === "skipped_overlap" || isSilentBackgroundFailureRun(run, routines)) continue;
			const list = runsByGroup.get(run.groupId) ?? [];
			list.push(run);
			runsByGroup.set(run.groupId, list);
		}
		const failed = new Map<string, BotRun>();
		const storeGroupMessages = useBotHostStore.getState().groupMessages;
		for (const [groupId, list] of runsByGroup) {
			const gMsgs = storeGroupMessages[groupId] ?? [];
			let latestUser: (typeof gMsgs)[number] | undefined;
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
				let newerReply: (typeof gMsgs)[number] | undefined;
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
	}, [runs, routines, groupLastMessageAtById, dismissedFailedRunIds]);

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

	const activeHostMatchesQuery = useMemo(() => {
		const needle = activeQuery.toLowerCase();
		if (!needle) return false;
		if (activeHostKey === "local") {
			const name = (localHostProfile.name.trim() || t("bots.mode.local")).toLowerCase();
			const desc = localHostProfile.description.trim().toLowerCase();
			return name.includes(needle) || desc.includes(needle);
		}
		if (activeHostKey === "local-docker") {
			return t("bots.mode.docker").toLowerCase().includes(needle);
		}
		if (activeHostKey.startsWith("remote:")) {
			if (activeHostKey === "remote:unconfigured" && savedRemoteHosts.length > 0) {
				return false;
			}
			const savedId = activeHostKey.slice("remote:".length);
			const saved = savedRemoteHosts.find(h => h.id === savedId);
			if (saved) {
				return (
					saved.name.toLowerCase().includes(needle) ||
					(saved.description?.trim().toLowerCase() ?? "").includes(needle)
				);
			}
			const fallbackName = (extractHostAddress(connectionBaseUrl) || t("bots.mode.remote")).toLowerCase();
			return fallbackName.includes(needle);
		}
		return false;
	}, [activeQuery, activeHostKey, localHostProfile, savedRemoteHosts, connectionBaseUrl, t]);

	const rawChiefBot = useMemo(() => bots.find(b => b.isMain) ?? null, [bots]);
	const chiefBot = useMemo(() => {
		if (!rawChiefBot) return null;
		const needle = activeQuery.toLowerCase();
		if (!needle || activeHostMatchesQuery) return rawChiefBot;
		return rawChiefBot.name.toLowerCase().includes(needle) || (rawChiefBot.role ?? "").toLowerCase().includes(needle)
			? rawChiefBot
			: null;
	}, [rawChiefBot, activeQuery, activeHostMatchesQuery]);

	const subBots = useMemo<OrderedSubBot[]>(() => {
		const needle = activeQuery.toLowerCase();
		const rest = rawChiefBot ? bots.filter(b => b.id !== rawChiefBot.id) : bots;
		const filtered =
			!needle || activeHostMatchesQuery
				? rest
				: rest.filter(b => b.name.toLowerCase().includes(needle) || (b.role ?? "").toLowerCase().includes(needle));
		const getSubBotSortMetric = (bot: BotProfile): SubBotSortMetric => {
			const pending =
				(pendingApprovalsByBot.get(bot.id) ?? 0) +
				(pendingProposalsByBot.get(bot.id) ?? 0) +
				(pendingExecutiveByBot.get(bot.id) ?? 0);
			const unread = (unreadCounts[`bot:${bot.id}`] ?? 0) + (unreadBriefingsByBot.get(bot.id) ?? 0);
			const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
			const failed = Boolean(failedRunByBot.get(bot.id) || failedAttention[`bot:${bot.id}`]);
			const tier = computeBotAttention(bot, computers[bot.id], pending, unread, working, failed).tier;
			const activityAt = Math.max(
				botLastMessageAtById[bot.id] ?? 0,
				targetSummaries[`bot:${bot.id}`]?.lastMessageAt ?? 0,
				latestRunAtByBot.get(bot.id) ?? 0,
			);
			return { tier, activityAt, updatedAt: bot.updatedAt };
		};
		return orderFractalSubBots(filtered, getSubBotSortMetric);
	}, [
		bots,
		rawChiefBot,
		activeQuery,
		activeHostMatchesQuery,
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
		botLastMessageAtById,
		latestRunAtByBot,
	]);

	const activeSubBotDisplayItems = useMemo<FractalDisplayItem[]>(
		() =>
			buildFractalDisplayItems(
				activeHostKey,
				subBots,
				bot => {
					const pending =
						(pendingApprovalsByBot.get(bot.id) ?? 0) +
						(pendingProposalsByBot.get(bot.id) ?? 0) +
						(pendingExecutiveByBot.get(bot.id) ?? 0);
					const unread = (unreadCounts[`bot:${bot.id}`] ?? 0) + (unreadBriefingsByBot.get(bot.id) ?? 0);
					const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
					const failed = Boolean(failedRunByBot.get(bot.id) || failedAttention[`bot:${bot.id}`]);
					const { tier } = computeBotAttention(bot, computers[bot.id], pending, unread, working, failed);
					return { tier, working, waiting: tier === 1 || tier === 2, failed: tier === 3 || failed };
				},
				swarmClusterExpandedByKey,
				activeQuery.length > 0,
			),
		[
			activeHostKey,
			subBots,
			pendingApprovalsByBot,
			pendingProposalsByBot,
			pendingExecutiveByBot,
			unreadCounts,
			unreadBriefingsByBot,
			activeRunBotIds,
			failedRunByBot,
			failedAttention,
			computers,
			swarmClusterExpandedByKey,
			activeQuery.length,
		],
	);

	// In the 68px collapsed icon rail, hide ephemeral sub-workers and roll their status dots onto their nearest standing ancestor.
	const collapsedEphemeralRollupByParentId = useMemo(() => {
		const map = new Map<string, EphemeralRollupStatus>();
		if (!collapsed) return map;
		for (const bot of bots) {
			if (bot.ephemeral !== true) continue;
			let ancestor: BotProfile | undefined;
			let cursorId = bot.parentBotId ?? null;
			const visited = new Set<string>([bot.id]);
			while (cursorId && !visited.has(cursorId)) {
				visited.add(cursorId);
				const candidate = botsById.get(cursorId);
				if (!candidate) break;
				if (candidate.ephemeral !== true) {
					ancestor = candidate;
					break;
				}
				cursorId = candidate.parentBotId ?? null;
			}
			const targetParentId = ancestor?.id ?? rawChiefBot?.id ?? null;
			if (!targetParentId) continue;
			const pending =
				(pendingApprovalsByBot.get(bot.id) ?? 0) +
				(pendingProposalsByBot.get(bot.id) ?? 0) +
				(pendingExecutiveByBot.get(bot.id) ?? 0);
			const unread = (unreadCounts[`bot:${bot.id}`] ?? 0) + (unreadBriefingsByBot.get(bot.id) ?? 0);
			const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
			const failed = Boolean(failedRunByBot.get(bot.id) || failedAttention[`bot:${bot.id}`]);
			const { tier } = computeBotAttention(bot, computers[bot.id], pending, unread, working, failed);
			const prev = map.get(targetParentId);
			map.set(targetParentId, {
				tier: prev ? (Math.min(prev.tier, tier) as AttentionTier) : tier,
				working: Boolean(prev?.working || working),
			});
		}
		return map;
	}, [
		collapsed,
		bots,
		botsById,
		rawChiefBot?.id,
		pendingApprovalsByBot,
		pendingProposalsByBot,
		pendingExecutiveByBot,
		unreadCounts,
		unreadBriefingsByBot,
		activeRunBotIds,
		failedRunByBot,
		failedAttention,
		computers,
	]);

	const collapsedRailSubBots = useMemo(
		() => (collapsed ? subBots.filter(({ bot }) => bot.ephemeral !== true) : subBots),
		[collapsed, subBots],
	);

	const activeSessionByGroup = useMemo(() => {
		const map = new Map<string, BotGroupSession>();
		for (const session of groupSessions) {
			if (session.originRunId && silentRunIds.has(session.originRunId)) continue;
			if ((session.status === "running" || session.status === "paused") && !map.has(session.groupId)) {
				map.set(session.groupId, session);
			}
		}
		return map;
	}, [groupSessions, silentRunIds]);

	const hasAnyActiveForegroundRun =
		activeRunBotIds.size > 0 || activeRunGroupIds.size > 0 || activeSessionByGroup.size > 0;

	const { activeGroupsList, archivedGroupsList } = useMemo(() => {
		const needle = activeQuery.toLowerCase();
		const filtered =
			!needle || activeHostMatchesQuery
				? groups
				: groups.filter(g => g.name.toLowerCase().includes(needle) || g.notice.toLowerCase().includes(needle));
		const active: BotGroup[] = [];
		const archived: BotGroup[] = [];
		for (const g of filtered) {
			if (g.archived) archived.push(g);
			else active.push(g);
		}
		const groupActivityAt = (g: BotGroup) =>
			Math.max(
				groupLastMessageAtById[g.id] ?? 0,
				targetSummaries[`group:${g.id}`]?.lastMessageAt ?? 0,
				latestRunAtByGroup.get(g.id) ?? 0,
			);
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
		activeHostMatchesQuery,
		activeSessionByGroup,
		pendingApprovalsByGroup,
		failedRunByGroup,
		failedAttention,
		activeRunGroupIds,
		unreadCounts,
		groupLastMessageAtById,
		targetSummaries,
		latestRunAtByGroup,
	]);

	// Combine live cross-machine companion calls + active foreground same-machine delegations (across ALL hosts) into SVG pulse links.
	// Stabilize the returned array reference by structural signature key so unrelated store ticks don't churn BotCallPulseOverlay.
	const rawPulseLinks = useMemo<BotCrossCallLink[]>(() => {
		const combined: BotCrossCallLink[] = [...crossCallLinks];
		const seen = new Set(combined.map(l => l.id));
		for (const del of delegations) {
			if (del.state !== "running" && del.state !== "queued") continue;
			if (del.fromRunId && silentRunIds.has(del.fromRunId)) continue;
			const id = `delegation:${del.id}`;
			if (seen.has(id)) continue;
			seen.add(id);
			combined.push({
				id,
				fromHostKey: activeHostKey,
				fromBotId: del.fromBotId,
				toHostKey: activeHostKey,
				toBotId: del.toBotId,
				crossMachine: false,
				label: del.goal || null,
				state: "active",
				startedAt: del.createdAt,
				endedAt: null,
			});
		}
		for (const [hostKey, cached] of Object.entries(hostRostersByKey)) {
			if (hostKey === activeHostKey) continue;
			if (cached.status !== "online") continue;
			const cachedDelegations = cached.delegations;
			if (!cachedDelegations || cachedDelegations.length === 0) continue;
			const cachedRuns = cached.runs;
			const cachedRoutines = cached.routines;
			const cachedSilentRunIds = new Set<string>();
			if (cachedRuns) {
				for (const run of cachedRuns) {
					if (isSilentBackgroundBotRun(run, cachedRoutines)) {
						cachedSilentRunIds.add(run.id);
					}
				}
			}
			for (const del of cachedDelegations) {
				if (del.state !== "running" && del.state !== "queued") continue;
				if (del.fromRunId && cachedSilentRunIds.has(del.fromRunId)) continue;
				const id = `delegation:${hostKey}:${del.id}`;
				if (seen.has(id)) continue;
				seen.add(id);
				combined.push({
					id,
					fromHostKey: hostKey,
					fromBotId: del.fromBotId,
					toHostKey: hostKey,
					toBotId: del.toBotId,
					crossMachine: false,
					label: del.goal || null,
					state: "active",
					startedAt: del.createdAt,
					endedAt: null,
				});
			}
		}
		return combined;
	}, [crossCallLinks, delegations, activeHostKey, silentRunIds, hostRostersByKey]);

	const pulseLinksKey = useMemo(
		() =>
			rawPulseLinks
				.map(
					l =>
						`${l.id}|${l.fromHostKey}|${l.fromBotId ?? ""}|${l.fromBotName ?? ""}|${l.toHostKey}|${l.toBotId ?? ""}|${l.toBotName ?? ""}|${l.groupId ?? ""}|${l.crossMachine ? 1 : 0}|${l.state}`,
				)
				.join(";"),
		[rawPulseLinks],
	);
	const stablePulseLinksRef = useRef<{ key: string; links: BotCrossCallLink[] }>({
		key: "",
		links: EMPTY_CROSS_CALLS,
	});
	if (stablePulseLinksRef.current.key !== pulseLinksKey) {
		stablePulseLinksRef.current = {
			key: pulseLinksKey,
			links: rawPulseLinks.length === 0 ? EMPTY_CROSS_CALLS : rawPulseLinks,
		};
	}
	const allPulseLinks = stablePulseLinksRef.current.links;

	const pulsingHostKeys = useMemo(() => {
		const set = new Set<string>();
		for (const link of allPulseLinks) {
			if (link.state === "active") {
				set.add(link.fromHostKey);
				set.add(link.toHostKey);
			}
		}
		return set;
	}, [allPulseLinks]);

	const activePulseKeys = useMemo(() => {
		const set = new Set<string>();
		for (const link of allPulseLinks) {
			if (link.groupId) set.add(`group:${link.fromHostKey}:${link.groupId}`);
			if (link.fromBotId) set.add(`id:${link.fromHostKey}:${link.fromBotId}`);
			const fromNorm = link.fromBotName?.trim().toLowerCase() ?? "";
			if (fromNorm) set.add(`name:${link.fromHostKey}:${fromNorm}`);
			if (!link.fromBotId && !link.groupId && (!fromNorm || fromNorm === "chief" || fromNorm === "main")) {
				set.add(`chief:${link.fromHostKey}`);
			}
			if (link.toBotId) set.add(`id:${link.toHostKey}:${link.toBotId}`);
			const toNorm = link.toBotName?.trim().toLowerCase() ?? "";
			if (toNorm) set.add(`name:${link.toHostKey}:${toNorm}`);
			if (!link.toBotId && (!toNorm || toNorm === "chief" || toNorm === "main")) {
				set.add(`chief:${link.toHostKey}`);
			}
		}
		return set;
	}, [allPulseLinks]);

	const isBotPulsing = useCallback(
		(hKey: string, bot: BotProfile) =>
			activePulseKeys.has(`id:${hKey}:${bot.id}`) ||
			activePulseKeys.has(`name:${hKey}:${bot.name.trim().toLowerCase()}`) ||
			(Boolean(bot.isMain) && activePulseKeys.has(`chief:${hKey}`)),
		[activePulseKeys],
	);

	// Build unified Level-1 Machine tree nodes (Local + every Saved Remote Host + Docker/orphaned active host).
	const hostNodes = useMemo<HostTreeNode[]>(() => {
		const nodes: HostTreeNode[] = [];
		const activeRemoteEval = evaluateHostUpgradeStatus({
			targetAppVersion: desktopAppVersion,
			remoteAppVersion: hostAppVersion,
			hostVersion,
			capabilities: hostBootstrapLoaded ? hostCapabilities : undefined,
			isLive: hostMode !== "local" && connectionState === "connected" && hostBootstrapLoaded,
		});

		// 1. Local Machine (always present unless hidden in an unconfigured remote-only view with 0 saved hosts? Keep visible when local is active or multiple hosts exist)
		const localIsActive = activeHostKey === "local";
		const localCached = hostRostersByKey.local;
		const showLocalNode = localIsActive || savedRemoteHosts.length > 0 || Boolean(localCached);
		if (showLocalNode) {
			nodes.push({
				hostKey: "local",
				hostKind: "local",
				mode: "local",
				isActive: localIsActive,
				isSwitching: switchingToHostKey === "local",
				isUpgrading: false,
				displayName: localHostProfile.name.trim() || t("bots.mode.local"),
				description: localHostProfile.description.trim(),
				subtitleFallback: "",
				status: localIsActive
					? connectionError
						? "error"
						: connected || connectionState === "connected"
							? "online"
							: connecting || connectionState === "connecting" || connectionState === "reconnecting"
								? "connecting"
								: "offline"
					: (localCached?.status ?? "online"),
				versionLabel: null,
				needsUpgrade: false,
				canUpgrade: false,
				bots: localIsActive ? bots : (localCached?.bots ?? EMPTY_BOTS),
				groups: localIsActive ? groups : (localCached?.groups ?? EMPTY_GROUPS),
			});
		}

		// 2. Saved Remote Hosts
		for (const saved of savedRemoteHosts) {
			const hKey = `remote:${saved.id}`;
			const isActive = activeHostKey === hKey;
			const cached = hostRostersByKey[hKey];
			const evalResult = isActive
				? activeRemoteEval
				: evaluateHostUpgradeStatus({
						targetAppVersion: desktopAppVersion,
						remoteAppVersion: cached?.appVersion ?? saved.appVersion ?? null,
						hostVersion: cached?.hostVersion ?? saved.hostVersion ?? null,
						capabilities: cached?.status === "online" ? cached.capabilities : undefined,
						isLive: cached?.status === "online",
					});
			const needsUpgrade = isActive
				? connectionState === "connected" && hostBootstrapLoaded && evalResult.needsUpgrade
				: evalResult.needsUpgrade;
			const canUpgrade = isActive
				? hostCapabilities.includes("host-upgrade") || Boolean(saved.sshHost && saved.sshUser)
				: Boolean(cached?.canSelfUpgrade || (saved.sshHost && saved.sshUser));
			const hostAddr = extractHostAddress(saved.baseUrl);
			const nameHasAddr = Boolean(hostAddr && saved.name.toLowerCase().includes(hostAddr.split(":")[0] ?? ""));
			const versionLabel = formatHostVersionLabel(evalResult.remoteAppVersion);
			const latencySuffix =
				cached?.status === "online" && typeof cached.latencyMs === "number" ? `${cached.latencyMs}ms` : "";
			const fallbackParts: string[] = [];
			if (!nameHasAddr && hostAddr) fallbackParts.push(hostAddr);
			if (versionLabel) fallbackParts.push(versionLabel);
			if (latencySuffix) fallbackParts.push(latencySuffix);
			const subtitleFallback = fallbackParts.join(" · ");

			nodes.push({
				hostKey: hKey,
				hostKind: "remote",
				mode: "remote",
				isActive,
				isSwitching: switchingHostId === saved.id || switchingToHostKey === hKey,
				isUpgrading: remoteUpgradingHostId === saved.id,
				displayName: saved.name,
				description: saved.description?.trim() ?? "",
				subtitleFallback,
				status: isActive
					? hostSafeMode?.active
						? "safe-mode"
						: connectionError && connectionState !== "reconnecting"
							? "error"
							: connectionState === "connected" || connected
								? "online"
								: connectionState === "connecting" || connectionState === "reconnecting" || connecting
									? "connecting"
									: "offline"
					: saved.needsRepair
						? "needs-repair"
						: (cached?.status ?? "offline"),
				versionLabel,
				needsUpgrade,
				canUpgrade,
				savedHost: saved,
				bots: isActive ? bots : (cached?.bots ?? EMPTY_BOTS),
				groups: isActive ? groups : (cached?.groups ?? EMPTY_GROUPS),
			});
		}

		// 3. Local Docker Sandbox (shown when active or currently running)
		if (activeHostKey === "local-docker" || dockerStatus?.running) {
			const isActive = activeHostKey === "local-docker";
			const cached = hostRostersByKey["local-docker"];
			nodes.push({
				hostKey: "local-docker",
				hostKind: "local-docker",
				mode: "local-docker",
				isActive,
				isSwitching: switchingToHostKey === "local-docker",
				isUpgrading: false,
				displayName: t("bots.mode.docker"),
				description: "",
				subtitleFallback: "",
				status: isActive
					? connectionError && connectionState !== "reconnecting"
						? "error"
						: connectionState === "connected" || connected
							? "online"
							: connecting || connectionState === "connecting" || connectionState === "reconnecting"
								? "connecting"
								: "offline"
					: (cached?.status ?? "online"),
				versionLabel: null,
				needsUpgrade: false,
				canUpgrade: false,
				bots: isActive ? bots : (cached?.bots ?? EMPTY_BOTS),
				groups: isActive ? groups : (cached?.groups ?? EMPTY_GROUPS),
			});
		}

		// 4. Synthetic active host node (orphaned remote connection, or unconfigured remote mode when no other hosts are listed)
		const shouldSynthesizeActive =
			!nodes.some(n => n.hostKey === activeHostKey) &&
			(activeHostKey !== "remote:unconfigured" || nodes.length === 0);
		if (shouldSynthesizeActive) {
			const hostAddr = extractHostAddress(connectionBaseUrl);
			const versionLabel = formatHostVersionLabel(activeRemoteEval.remoteAppVersion);
			nodes.push({
				hostKey: activeHostKey,
				hostKind: "remote",
				mode: "remote",
				isActive: true,
				isSwitching: false,
				isUpgrading: remoteUpgradingHostId === "active",
				displayName: hostAddr || t("bots.mode.remote"),
				description: "",
				subtitleFallback: versionLabel ?? "",
				status: hostSafeMode?.active
					? "safe-mode"
					: connectionError && connectionState !== "reconnecting"
						? "error"
						: connectionState === "connected" || connected
							? "online"
							: connectionState === "connecting" || connectionState === "reconnecting" || connecting
								? "connecting"
								: "offline",
				versionLabel,
				needsUpgrade: connectionState === "connected" && hostBootstrapLoaded && activeRemoteEval.needsUpgrade,
				canUpgrade: hostCapabilities.includes("host-upgrade"),
				bots,
				groups,
			});
		}

		return nodes;
	}, [
		activeHostKey,
		desktopAppVersion,
		hostAppVersion,
		hostVersion,
		hostBootstrapLoaded,
		hostCapabilities,
		hostMode,
		connectionState,
		connected,
		connecting,
		connectionError,
		hostSafeMode,
		connectionBaseUrl,
		localHostProfile,
		savedRemoteHosts,
		hostRostersByKey,
		switchingHostId,
		switchingToHostKey,
		remoteUpgradingHostId,
		dockerStatus,
		bots,
		groups,
		t,
	]);

	const otherHostsWaiting = useMemo<OtherHostWaitingItem[]>(() => {
		const out: OtherHostWaitingItem[] = [];
		for (const node of hostNodes) {
			if (node.isActive) continue;
			const count = hostRostersByKey[node.hostKey]?.pendingAttentionCount ?? 0;
			if (count > 0) {
				out.push({ hostKey: node.hostKey, displayName: node.displayName, count });
			}
		}
		return out;
	}, [hostNodes, hostRostersByKey]);

	const selectTarget = useCallback(
		(target: { kind: "bot" | "group"; id: string }) => {
			const st = useBotHostStore.getState();
			if (st.switchingToHostKey !== null || st.switchingHostId !== null) {
				st.cancelHostSwitch();
			}
			if (onSelectTarget) onSelectTarget(target);
			else setActiveTarget(target);
		},
		[onSelectTarget, setActiveTarget],
	);

	const handleSelectBot = useCallback((botId: string) => selectTarget({ kind: "bot", id: botId }), [selectTarget]);
	const handleSelectGroup = useCallback(
		(groupId: string) => selectTarget({ kind: "group", id: groupId }),
		[selectTarget],
	);
	const handleEditBot = useMemo(
		() => (onEditTarget ? (botId: string) => onEditTarget({ kind: "bot", id: botId }) : undefined),
		[onEditTarget],
	);
	const handleEditGroup = useMemo(
		() => (onEditTarget ? (groupId: string) => onEditTarget({ kind: "group", id: groupId }) : undefined),
		[onEditTarget],
	);
	const handleArchiveGroup = useCallback(
		(groupId: string) => {
			void archiveGroup(groupId, true).catch(err => {
				toast({
					variant: "error",
					title: t("bots.actionFailed"),
					message: botErrorMessage(err),
				});
			});
		},
		[archiveGroup, t],
	);
	const handleToggleBotStopStart = useCallback(
		(bot: BotProfile) => {
			if (togglingStopStartIdsRef.current.has(bot.id)) return;
			togglingStopStartIdsRef.current.add(bot.id);
			const action = bot.status === "stopped" ? startBot(bot.id) : stopBot(bot.id);
			void action
				.catch(err => {
					toast({
						variant: "error",
						title: t("bots.actionFailed"),
						message: botErrorMessage(err),
					});
				})
				.finally(() => {
					togglingStopStartIdsRef.current.delete(bot.id);
				});
		},
		[startBot, stopBot, t],
	);
	const handleCloneBot = useCallback(
		(bot: BotProfile) => {
			if (cloningBotIdsRef.current.has(bot.id)) return;
			cloningBotIdsRef.current.add(bot.id);
			void cloneBot(bot.id)
				.then(cloned => {
					toast({
						variant: "success",
						title: bot.name,
						message: t("bots.roster.clonedToast", { name: cloned.name }),
					});
				})
				.catch(err => {
					toast({
						variant: "error",
						title: t("bots.actionFailed"),
						message: botErrorMessage(err),
					});
				})
				.finally(() => {
					cloningBotIdsRef.current.delete(bot.id);
				});
		},
		[cloneBot, t],
	);
	const handleConfirmStopAll = useCallback(async () => {
		if (stoppingAllRef.current) return;
		stoppingAllRef.current = true;
		setStoppingAll(true);
		try {
			await stopAllBots();
			setConfirmStopAllOpen(false);
		} catch (err) {
			setConfirmStopAllOpen(false);
			toast({
				variant: "error",
				title: t("bots.actionFailed"),
				message: botErrorMessage(err),
			});
		} finally {
			stoppingAllRef.current = false;
			setStoppingAll(false);
		}
	}, [stopAllBots, t]);
	const handleConfirmBulkRetire = useCallback(async () => {
		if (!bulkRetireTarget || retiringBulkRef.current) return;
		const ids = bulkRetireTarget.botIds;
		retiringBulkRef.current = true;
		setRetiringBulk(true);
		try {
			await bulkRetireBots(ids);
			setBulkRetireTarget(null);
		} catch (err) {
			setBulkRetireTarget(null);
			toast({
				variant: "error",
				title: t("bots.actionFailed"),
				message: botErrorMessage(err),
			});
		} finally {
			retiringBulkRef.current = false;
			setRetiringBulk(false);
		}
	}, [bulkRetireBots, bulkRetireTarget, t]);

	const handleSelectHostTarget = useCallback(
		(targetHostKey: string, target?: { kind: "bot" | "group"; id: string } | null) => {
			expandHostKey(targetHostKey);
			if (targetHostKey === activeHostKey) {
				const st = useBotHostStore.getState();
				if (st.switchingToHostKey !== null || st.switchingHostId !== null) {
					st.cancelHostSwitch();
				}
				if (target) selectTarget(target);
				return;
			}
			if (onSelectHostTarget) {
				onSelectHostTarget(targetHostKey, target);
				return;
			}
			void selectHostTarget(targetHostKey, target).catch(err => {
				toast({
					variant: "error",
					title: t("bots.actionFailed"),
					message: botErrorMessage(err),
				});
			});
		},
		[activeHostKey, expandHostKey, onSelectHostTarget, selectHostTarget, selectTarget, t],
	);

	const handleQuickUpgrade = useCallback(
		(node: HostTreeNode) => {
			void upgradeRemoteHost(node.savedHost?.id).then(res => {
				if (res.ok) {
					toast({ variant: "success", title: node.displayName, message: res.message });
					void loadAllHostRosters({ hostKey: node.hostKey }).catch(() => undefined);
				} else if (res.status === "needs_ssh") {
					if (node.savedHost && onOpenEditHostSsh) onOpenEditHostSsh(node.savedHost);
					else onOpenSettings();
				} else if (res.status !== "cancelled") {
					toast({ variant: "error", title: t("bots.actionFailed"), message: res.message });
				}
			});
		},
		[upgradeRemoteHost, loadAllHostRosters, onOpenEditHostSsh, onOpenSettings, t],
	);

	const handleQuickSyncModels = useCallback(
		(node: HostTreeNode) => {
			void syncModelCatalogToRemote({ force: true })
				.then(res => {
					if (!res) return;
					const msg = res.modelsDeferred
						? t("bots.modelSync.syncedDeferred")
						: t("bots.modelSync.done", { count: String(res.modelsCount) });
					toast({ variant: "success", title: node.displayName, message: msg });
				})
				.catch(err => {
					toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
				});
		},
		[syncModelCatalogToRemote, t],
	);

	const renderActiveBotRow = (bot: BotProfile, tierKind: "chief" | "sub", subbotDepth = 0) => {
		const selected = effectiveTarget?.kind === "bot" && effectiveTarget.id === bot.id;
		const targetKey = `bot:${bot.id}`;
		const unread = (unreadCounts[targetKey] ?? 0) + (unreadBriefingsByBot.get(bot.id) ?? 0);
		const pendingCount = pendingApprovalsByBot.get(bot.id) ?? 0;
		const pendingProposals = pendingProposalsByBot.get(bot.id) ?? 0;
		const pendingExecutive = pendingExecutiveByBot.get(bot.id) ?? 0;
		const hasPendingExecutiveAttention = pendingExecutive > 0;
		const logErrors = unreadLogErrorsByBot[bot.id] ?? 0;
		const working = activeRunBotIds.has(bot.id) || bot.status === "provisioning";
		const lockWait = lockWaitByBot.get(bot.id) ?? null;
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
		const lastBotMsgAt = botLastMessageAtById[bot.id] ?? 0;
		const summaryAt = targetSummaries[targetKey]?.lastMessageAt ?? 0;
		const lastMsgAt = Math.max(lastBotMsgAt, summaryAt, latestRunAtByBot.get(bot.id) ?? 0) || undefined;
		const errorSubtitle = !working
			? failedRun?.error || (failedAttention[targetKey] ? t("bots.runState.failed") : null)
			: null;

		return (
			<BotRosterRow
				key={bot.id}
				hostKey={activeHostKey}
				bot={bot}
				tierKind={tierKind}
				subbotDepth={subbotDepth}
				collapsed={collapsed}
				selected={selected}
				pulsing={isBotPulsing(activeHostKey, bot)}
				unread={unread}
				pendingCount={pendingCount}
				pendingProposals={pendingProposals}
				hasPendingExecutiveAttention={hasPendingExecutiveAttention}
				logErrors={logErrors}
				working={working}
				lockWait={lockWait}
				tier={tier}
				avatarState={avatarState}
				ephemeralRollup={collapsed ? (collapsedEphemeralRollupByParentId.get(bot.id) ?? null) : null}
				errorSubtitle={errorSubtitle}
				lastMsgAt={lastMsgAt}
				now={now}
				timeLabels={timeLabels}
				onSelect={handleSelectBot}
				onToggleStopStart={isHostReady ? handleToggleBotStopStart : undefined}
				onClone={isHostReady ? handleCloneBot : undefined}
				onEdit={handleEditBot}
			/>
		);
	};

	const hasSearchQuery = activeQuery.length > 0;
	const searchNeedle = activeQuery.toLowerCase();
	const archivedExpanded = archivedDrawerOpen || (hasSearchQuery && archivedGroupsList.length > 0);

	// Check whether any inactive host has search matches so "No matches" only displays when ALL machines are empty.
	const inactiveSearchMatchCount = useMemo(() => {
		if (!hasSearchQuery) return 0;
		let total = 0;
		for (const node of hostNodes) {
			if (node.isActive) continue;
			if (
				node.displayName.toLowerCase().includes(searchNeedle) ||
				node.description.toLowerCase().includes(searchNeedle)
			) {
				total += 1;
				continue;
			}
			if (node.status === "needs-repair") continue;
			for (const b of node.bots) {
				if (b.name.toLowerCase().includes(searchNeedle) || (b.role ?? "").toLowerCase().includes(searchNeedle)) {
					total += 1;
				}
			}
			for (const g of node.groups) {
				if (g.name.toLowerCase().includes(searchNeedle) || g.notice.toLowerCase().includes(searchNeedle)) {
					total += 1;
				}
			}
		}
		return total;
	}, [hasSearchQuery, hostNodes, searchNeedle]);

	const activeHostHasSearchMatch =
		!hasSearchQuery ||
		activeHostMatchesQuery ||
		Boolean(chiefBot) ||
		subBots.length > 0 ||
		activeGroupsList.length > 0 ||
		archivedGroupsList.length > 0;

	const searchEmpty =
		hasSearchQuery &&
		!searchingMessages &&
		!searchError &&
		!activeHostHasSearchMatch &&
		inactiveSearchMatchCount === 0 &&
		messageHits.length === 0;

	const pulseLayoutVersion = useMemo(
		() =>
			[
				collapsed ? "c" : "e",
				activeHostKey,
				Object.keys(collapsedHostKeys).sort().join(","),
				Object.entries(swarmClusterExpandedByKey)
					.map(([k, v]) => `${k}:${v ? 1 : 0}`)
					.sort()
					.join(","),
				chiefBot?.id ?? "",
				subBots.map(({ bot, depth }) => `${bot.id}:${depth}`).join(","),
				activeGroupsList.map(g => g.id).join(","),
				hostNodes
					.map(n => {
						const cached = n.isActive ? undefined : hostRostersByKey[n.hostKey];
						const cachedRuns = cached?.runs ?? EMPTY_RUNS;
						const cachedRoutines = cached?.routines ?? EMPTY_ROUTINES;
						const cachedSummaries = cached?.targetSummaries ?? EMPTY_SUMMARIES_MAP;
						const cachedSessions = cached?.groupSessions ?? EMPTY_GROUP_SESSIONS;
						const cachedFailed = cached?.failedAttention ?? EMPTY_STRING_MAP;
						const cachedApprovals = cached?.approvals ?? EMPTY_APPROVALS;
						const cachedDeferred = cached?.deferredApprovals ?? EMPTY_DEFERRED_APPROVALS;
						const cachedHumanReqs = cached?.humanRequests ?? EMPTY_HUMAN_REQUESTS;
						const cachedProposals = cached?.routineProposals ?? EMPTY_PROPOSALS;
						const cachedUnread = cached?.unreadCounts ?? EMPTY_NUMBER_MAP;
						const cachedComputers = cached?.computers ?? EMPTY_COMPUTERS;
						const cachedDismissed = cached?.dismissedFailedRunIds;
						const activeBotSig = n.isActive
							? ""
							: cachedRuns
									.filter(
										r =>
											(r.state === "running" || r.state === "queued" || r.state === "failed") &&
											!isSilentBackgroundBotRun(r, cachedRoutines),
									)
									.map(r => `${r.botId}:${r.groupId ?? ""}:${r.state}`)
									.slice(0, 12)
									.join(",");
						const liveSessionSig = n.isActive
							? ""
							: cachedSessions
									.filter(s => s.status === "running")
									.map(s => s.groupId)
									.join(",");
						const pendingSig = n.isActive
							? ""
							: [
									cachedApprovals
										.filter(a => a.state === "pending")
										.map(a => `${a.botId}:${a.groupId ?? ""}`)
										.sort()
										.join(","),
									cachedDeferred
										.filter(d => d.status === "pending")
										.map(d => d.botId)
										.sort()
										.join(","),
									cachedHumanReqs
										.filter(h => h.status === "pending")
										.map(h => h.botId)
										.sort()
										.join(","),
									cachedProposals
										.filter(p => p.state === "pending")
										.map(p => p.botId)
										.sort()
										.join(","),
								].join(";");
						const dismissedSig =
							n.isActive || !cachedDismissed || cachedDismissed.length === 0
								? ""
								: [...cachedDismissed].sort().join(",");
						const orderedBots = [...n.bots].sort((a, b) => {
							if (Boolean(a.isMain) !== Boolean(b.isMain)) return a.isMain ? -1 : 1;
							return b.updatedAt - a.updatedAt;
						});
						const botLayoutSig = orderedBots
							.map(b => {
								if (n.isActive) return `${b.id}:${b.parentBotId ?? ""}`;
								const tKey = `bot:${b.id}`;
								const summary = cachedSummaries[tKey];
								const hasSub = Boolean(summary?.lastPreview || cachedFailed[tKey] || b.role);
								const unread = cachedUnread[tKey] ?? 0;
								const lastAt = summary?.lastMessageAt ?? 0;
								const waitingHuman = cachedComputers[b.id]?.controlState === "waiting_human" ? 1 : 0;
								return `${b.id}:${b.parentBotId ?? ""}:${hasSub ? 1 : 0}:${unread}:${lastAt}:${waitingHuman}`;
							})
							.join(",");
						const groupLayoutSig = n.groups
							.map(g => {
								if (n.isActive) return g.id;
								const tKey = `group:${g.id}`;
								const summary = cachedSummaries[tKey];
								const hasSub = Boolean(summary?.lastPreview || cachedFailed[tKey]);
								const unread = cachedUnread[tKey] ?? 0;
								const lastAt = summary?.lastMessageAt ?? 0;
								return `${g.id}:${hasSub ? 1 : 0}:${unread}:${lastAt}`;
							})
							.join(",");
						return `${n.hostKey}:${n.status}:${n.isUpgrading ? "u1" : "u0"}:${n.description ? "d1" : "d0"}:${botLayoutSig}:${groupLayoutSig}:${activeBotSig}:${liveSessionSig}:${pendingSig}:${dismissedSig}`;
					})
					.join("|"),
				activeQuery,
				archivedExpanded ? "a1" : "a0",
			].join("#"),
		[
			collapsed,
			activeHostKey,
			collapsedHostKeys,
			swarmClusterExpandedByKey,
			chiefBot,
			subBots,
			activeGroupsList,
			hostNodes,
			hostRostersByKey,
			activeQuery,
			archivedExpanded,
		],
	);

	const statusDotForNode = (node: HostTreeNode) => {
		if (node.isSwitching || node.status === "connecting" || node.status === "loading") {
			return "animate-pulse bg-(--omp-warning)";
		}
		if (node.status === "safe-mode") return "bg-(--omp-warning)";
		if (node.status === "error" || node.status === "needs-repair") return "bg-(--omp-error)";
		if (node.status === "online") return "bg-(--omp-success)";
		return "bg-(--omp-border-strong)";
	};

	const renderSwarmClusterPill = (
		item: Extract<FractalDisplayItem, { kind: "swarm-cluster" }>,
		allowBulkRetire = false,
	) => (
		<div key={`cluster:${item.clusterKey}`} className={cx("flex items-center gap-1", subbotIndentClass(item.depth))}>
			<button
				type="button"
				aria-expanded={item.expanded}
				data-swarm-cluster-toggle={item.clusterKey}
				onClick={() => toggleSwarmCluster(item.clusterKey, item.expanded)}
				className={cx(
					"omp-bot-row flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-left text-omp-xxs transition-colors",
					item.failedCount > 0
						? "bg-(--omp-error-dim)/45 text-(--omp-error)"
						: item.waitingCount > 0
							? "bg-(--omp-warning-dim)/50 text-(--omp-warning)"
							: "bg-(--omp-accent-dim)/45 text-(--omp-text-secondary) hover:text-(--omp-text)",
				)}
			>
				<span className="flex min-w-0 items-center gap-1 truncate">
					<Zap size={11} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate font-medium">
						{t("bots.swarmClusterCount", { count: item.count })}
						{item.runningCount > 0 ? ` · ${t("bots.swarmClusterRunning", { count: item.runningCount })}` : ""}
						{item.waitingCount > 0 ? ` · ${t("bots.swarmClusterWaiting", { count: item.waitingCount })}` : ""}
						{item.failedCount > 0 ? ` · ${t("bots.swarmClusterFailed", { count: item.failedCount })}` : ""}
					</span>
				</span>
				{item.expanded ? (
					<ChevronDown size={11} className="shrink-0 text-(--omp-dim)" />
				) : (
					<ChevronRight size={11} className="shrink-0 text-(--omp-dim)" />
				)}
			</button>
			{allowBulkRetire && item.memberBotIds.length > 0 && (
				<button
					type="button"
					data-swarm-bulk-retire={item.clusterKey}
					aria-label={t("bots.roster.bulkRetire")}
					title={t("bots.roster.bulkRetire")}
					onClick={() => setBulkRetireTarget({ clusterKey: item.clusterKey, botIds: item.memberBotIds })}
					className="omp-bot-row flex size-6 shrink-0 items-center justify-center rounded-md text-(--omp-dim) hover:text-(--omp-error)"
				>
					<Trash2 size={11} />
				</button>
			)}
		</div>
	);

	const renderActiveHostContents = () => (
		<div className="mt-1 ml-2.5 flex flex-col gap-2 border-l border-(--omp-border-muted)/70 pl-2">
			{/* Chief Bot */}
			{chiefBot && (
				<div>
					<div className="mb-0.5 px-1.5 text-omp-xxs font-medium text-(--omp-dim)">
						{t("bots.orchestratorSection")}
					</div>
					{renderActiveBotRow(chiefBot, "chief")}
				</div>
			)}

			{/* Specialist Sub-Bots */}
			{(!hasSearchQuery || subBots.length > 0) && (
				<div>
					<div className="mb-0.5 flex items-center justify-between px-1.5">
						<span className="text-omp-xxs font-medium text-(--omp-dim)">
							{rawChiefBot ? t("bots.subAgentsSection") : t("bots.agentsSection")}
						</span>
						<button
							type="button"
							aria-label={t("bots.newBotShort")}
							title={t("bots.newBotShort")}
							disabled={!isHostReady}
							onClick={onOpenCreateBot}
							className="omp-bot-row flex size-5 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
						>
							<Plus size={13} />
						</button>
					</div>
					<div className="flex flex-col gap-0.5">
						{activeSubBotDisplayItems.map(item =>
							item.kind === "swarm-cluster"
								? renderSwarmClusterPill(item, isHostReady)
								: renderActiveBotRow(item.entry.bot, "sub", item.entry.depth),
						)}
						{bots.length === 0 && !hasSearchQuery && !connecting && (
							<div className="rounded-xl border border-dashed border-(--omp-border) p-3 text-center text-omp-xs text-(--omp-muted)">
								<p>
									{hostSafeMode?.active
										? t("bots.safeMode.title")
										: isHostReady
											? t("bots.empty")
											: t("bots.connectBody")}
								</p>
								{isHostReady && !hostSafeMode?.active ? (
									<Button className="mt-2" size="sm" variant="secondary" onClick={onOpenCreateBot}>
										<Plus size={13} className="mr-1" />
										{t("bots.create")}
									</Button>
								) : (
									<Button className="mt-2" size="sm" variant="secondary" onClick={onOpenSettings}>
										<Settings size={13} className="mr-1" />
										{t("bots.hostSettings")}
									</Button>
								)}
							</div>
						)}
					</div>
				</div>
			)}

			{/* Group Chats */}
			{(!hasSearchQuery || activeGroupsList.length > 0 || archivedGroupsList.length > 0) && (
				<div>
					<div className="mb-0.5 flex items-center justify-between px-1.5">
						<span className="text-omp-xxs font-medium text-(--omp-dim)">{t("bots.groupsSection")}</span>
						<button
							type="button"
							aria-label={t("bots.newGroupShort")}
							title={t("bots.newGroupShort")}
							disabled={!isHostReady || bots.length === 0}
							onClick={onOpenCreateGroup}
							className="omp-bot-row flex size-5 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:cursor-not-allowed disabled:opacity-40"
						>
							<Plus size={13} />
						</button>
					</div>
					<div className="flex flex-col gap-0.5">
						{activeGroupsList.map(group => {
							const selected = effectiveTarget?.kind === "group" && effectiveTarget.id === group.id;
							const targetKey = `group:${group.id}`;
							const unread = unreadCounts[targetKey] ?? 0;
							const liveSession = activeSessionByGroup.get(group.id) ?? null;
							const memberBots = group.memberIds
								.map(id => botsById.get(id))
								.filter((b): b is BotProfile => Boolean(b));
							const lastGroupAt =
								Math.max(
									groupLastMessageAtById[group.id] ?? 0,
									targetSummaries[targetKey]?.lastMessageAt ?? 0,
									latestRunAtByGroup.get(group.id) ?? 0,
									liveSession?.startedAt ?? 0,
								) || undefined;
							const groupPending = pendingApprovalsByGroup.get(group.id) ?? 0;
							const groupWorking = Boolean(liveSession) || activeRunGroupIds.has(group.id);
							const groupFailedRun = failedRunByGroup.get(group.id);
							const groupErrorText = !groupWorking
								? groupFailedRun?.error || (failedAttention[targetKey] ? t("bots.runState.failed") : null)
								: null;
							const hasGroupFailed = Boolean(groupFailedRun || failedAttention[targetKey]);
							const groupPulsing = activePulseKeys.has(`group:${activeHostKey}:${group.id}`);
							return (
								<GroupRosterRow
									key={group.id}
									hostKey={activeHostKey}
									group={group}
									memberBots={memberBots}
									selected={selected}
									unread={unread}
									liveSession={liveSession}
									lastGroupAt={lastGroupAt}
									groupPending={groupPending}
									groupWorking={groupWorking}
									groupErrorText={groupErrorText}
									hasGroupFailed={hasGroupFailed}
									groupPulsing={groupPulsing}
									now={now}
									timeLabels={timeLabels}
									onSelect={handleSelectGroup}
									onArchive={handleArchiveGroup}
									onEdit={handleEditGroup}
								/>
							);
						})}

						{archivedGroupsList.length > 0 && (
							<div className="mt-0.5">
								<button
									type="button"
									aria-expanded={archivedExpanded}
									data-archived-groups-toggle=""
									onClick={() => setArchivedDrawerOpen(prev => !prev)}
									className="omp-bot-row flex w-full items-center gap-1.5 px-2 py-1 text-omp-xxs font-medium text-(--omp-dim) hover:text-(--omp-text)"
								>
									{archivedExpanded ? (
										<ChevronDown size={11} className="shrink-0" />
									) : (
										<ChevronRight size={11} className="shrink-0" />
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
															"omp-bot-row flex w-full items-center gap-2 px-2 py-1.5 pr-8 text-left opacity-75 hover:opacity-100",
															selected
																? "omp-bot-row-active text-(--omp-text) opacity-100"
																: "text-(--omp-muted)",
														)}
													>
														<RoomAvatar members={memberBots} size={22} />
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
			)}
		</div>
	);

	const renderInactiveHostContents = (node: HostTreeNode) => {
		const cached = hostRostersByKey[node.hostKey];
		const isHostOnline = node.status === "online" && cached?.status === "online";
		const cachedRuns = cached?.runs ?? EMPTY_RUNS;
		const cachedRoutines = cached?.routines ?? EMPTY_ROUTINES;
		const cachedApprovals = cached?.approvals ?? EMPTY_APPROVALS;
		const cachedDeferred = cached?.deferredApprovals ?? EMPTY_DEFERRED_APPROVALS;
		const cachedHumanReqs = cached?.humanRequests ?? EMPTY_HUMAN_REQUESTS;
		const cachedProposals = cached?.routineProposals ?? EMPTY_PROPOSALS;
		const cachedComputers = cached?.computers ?? EMPTY_COMPUTERS;
		const cachedSummaries = cached?.targetSummaries ?? EMPTY_SUMMARIES_MAP;
		const cachedGroupSessions = cached?.groupSessions ?? EMPTY_GROUP_SESSIONS;
		const cachedUnread = cached?.unreadCounts ?? EMPTY_NUMBER_MAP;
		const cachedFailedAttention = cached?.failedAttention ?? EMPTY_STRING_MAP;
		const dismissedRunIdSet = new Set(cached?.dismissedFailedRunIds ?? []);

		const nodeSilentRunIds = new Set<string>();
		const nodeActiveRunBotIds = new Set<string>();
		const nodeActiveRunGroupIds = new Set<string>();
		const nodeLatestRunAtByBot = new Map<string, number>();
		const nodeLatestRunAtByGroup = new Map<string, number>();
		const latestNonSilentDmRunByBot = new Map<string, BotRun>();
		const latestNonSilentGroupRunByGroup = new Map<string, BotRun>();

		for (const run of cachedRuns) {
			const isSilent = isSilentBackgroundBotRun(run, cachedRoutines);
			if (isSilent) nodeSilentRunIds.add(run.id);
			if (!isSilent) {
				const ts = run.endedAt ?? run.startedAt ?? run.createdAt;
				if (run.groupId) {
					if (isHostOnline && (run.state === "running" || run.state === "queued")) {
						nodeActiveRunGroupIds.add(run.groupId);
					}
					if (ts > (nodeLatestRunAtByGroup.get(run.groupId) ?? 0)) nodeLatestRunAtByGroup.set(run.groupId, ts);
				} else {
					if (isHostOnline && (run.state === "running" || run.state === "queued")) {
						nodeActiveRunBotIds.add(run.botId);
					}
					if (ts > (nodeLatestRunAtByBot.get(run.botId) ?? 0)) nodeLatestRunAtByBot.set(run.botId, ts);
				}
			}
			if (run.state !== "skipped_overlap" && !isSilentBackgroundFailureRun(run, cachedRoutines)) {
				const ts = run.endedAt ?? run.createdAt;
				if (run.groupId) {
					const prev = latestNonSilentGroupRunByGroup.get(run.groupId);
					if (!prev || ts > (prev.endedAt ?? prev.createdAt)) {
						latestNonSilentGroupRunByGroup.set(run.groupId, run);
					}
				} else {
					const prev = latestNonSilentDmRunByBot.get(run.botId);
					if (!prev || ts > (prev.endedAt ?? prev.createdAt)) {
						latestNonSilentDmRunByBot.set(run.botId, run);
					}
				}
			}
		}

		const nodeFailedRunByBot = new Map<string, BotRun>();
		for (const [botId, latest] of latestNonSilentDmRunByBot) {
			if (latest.state !== "failed" || dismissedRunIdSet.has(latest.id)) continue;
			const failedAt = latest.endedAt ?? latest.createdAt;
			const summary = cachedSummaries[`bot:${botId}`];
			if (summary?.lastMessageAt && failedAt && summary.lastMessageAt > failedAt) continue;
			nodeFailedRunByBot.set(botId, latest);
		}
		const nodeFailedRunByGroup = new Map<string, BotRun>();
		for (const [groupId, latest] of latestNonSilentGroupRunByGroup) {
			if (latest.state !== "failed" || dismissedRunIdSet.has(latest.id)) continue;
			const failedAt = latest.endedAt ?? latest.createdAt;
			const summary = cachedSummaries[`group:${groupId}`];
			if (summary?.lastMessageAt && failedAt && summary.lastMessageAt > failedAt) continue;
			nodeFailedRunByGroup.set(groupId, latest);
		}
		const hasActiveFailedAttention = (tKey: string): boolean => {
			const attentionRunId = cachedFailedAttention[tKey];
			if (!attentionRunId || dismissedRunIdSet.has(attentionRunId)) return false;
			const matchingRun = cachedRuns.find(r => r.id === attentionRunId);
			if (matchingRun) {
				const failedAt = matchingRun.endedAt ?? matchingRun.createdAt;
				const summary = cachedSummaries[tKey];
				if (summary?.lastMessageAt && failedAt && summary.lastMessageAt > failedAt) return false;
			}
			return true;
		};

		const nodePendingApprovalsByBot = new Map<string, number>();
		const nodePendingApprovalsByGroup = new Map<string, number>();
		for (const item of cachedApprovals) {
			if (item.state !== "pending") continue;
			if (item.groupId) {
				nodePendingApprovalsByGroup.set(item.groupId, (nodePendingApprovalsByGroup.get(item.groupId) ?? 0) + 1);
			} else {
				nodePendingApprovalsByBot.set(item.botId, (nodePendingApprovalsByBot.get(item.botId) ?? 0) + 1);
			}
		}
		for (const item of cachedProposals) {
			if (item.state === "pending") {
				nodePendingApprovalsByBot.set(item.botId, (nodePendingApprovalsByBot.get(item.botId) ?? 0) + 1);
			}
		}
		const nodePendingExecutiveByBot = new Map<string, number>();
		for (const item of cachedDeferred) {
			if (item.status === "pending") {
				nodePendingExecutiveByBot.set(item.botId, (nodePendingExecutiveByBot.get(item.botId) ?? 0) + 1);
			}
		}
		for (const item of cachedHumanReqs) {
			if (item.status === "pending") {
				nodePendingExecutiveByBot.set(item.botId, (nodePendingExecutiveByBot.get(item.botId) ?? 0) + 1);
			}
		}

		const nodeActiveSessionByGroup = new Map<string, BotGroupSession>();
		if (isHostOnline) {
			for (const session of cachedGroupSessions) {
				if (session.originRunId && nodeSilentRunIds.has(session.originRunId)) continue;
				if (session.status === "running" && !nodeActiveSessionByGroup.has(session.groupId)) {
					nodeActiveSessionByGroup.set(session.groupId, session);
				}
			}
		}

		const hostMatchesQuery =
			hasSearchQuery &&
			(node.displayName.toLowerCase().includes(searchNeedle) ||
				node.description.toLowerCase().includes(searchNeedle));
		const filteredBots =
			hasSearchQuery && !hostMatchesQuery
				? node.bots.filter(
						b =>
							b.name.toLowerCase().includes(searchNeedle) || (b.role ?? "").toLowerCase().includes(searchNeedle),
					)
				: node.bots;
		const effectiveInactiveBot = (bot: BotProfile): BotProfile =>
			!isHostOnline && bot.status === "provisioning" ? { ...bot, status: "ready" } : bot;
		const getInactiveBotSortMetric = (bot: BotProfile): SubBotSortMetric => {
			const pending = (nodePendingApprovalsByBot.get(bot.id) ?? 0) + (nodePendingExecutiveByBot.get(bot.id) ?? 0);
			const unread = cachedUnread[`bot:${bot.id}`] ?? 0;
			const working = isHostOnline && (nodeActiveRunBotIds.has(bot.id) || bot.status === "provisioning");
			const failed = Boolean(nodeFailedRunByBot.get(bot.id) || hasActiveFailedAttention(`bot:${bot.id}`));
			const tier = computeBotAttention(
				effectiveInactiveBot(bot),
				cachedComputers[bot.id],
				pending,
				unread,
				working,
				failed,
			).tier;
			const activityAt = Math.max(
				cachedSummaries[`bot:${bot.id}`]?.lastMessageAt ?? 0,
				nodeLatestRunAtByBot.get(bot.id) ?? 0,
			);
			return { tier, activityAt, updatedAt: bot.updatedAt };
		};
		const compareInactiveMainBots = (a: BotProfile, b: BotProfile) => {
			const aMetric = getInactiveBotSortMetric(a);
			const bMetric = getInactiveBotSortMetric(b);
			if (aMetric.tier !== bMetric.tier) return aMetric.tier - bMetric.tier;
			if (aMetric.activityAt !== bMetric.activityAt) return bMetric.activityAt - aMetric.activityAt;
			return bMetric.updatedAt - aMetric.updatedAt;
		};
		const mainBots = filteredBots.filter(b => b.isMain).sort(compareInactiveMainBots);
		const nonMainBots = filteredBots.filter(b => !b.isMain);
		const orderedSubBots = orderFractalSubBots(nonMainBots, getInactiveBotSortMetric);
		const inactiveDisplayItems: FractalDisplayItem[] = [
			...mainBots.map(bot => ({
				kind: "bot" as const,
				entry: { bot, depth: 0, rawDepth: 0, parentId: null },
			})),
			...buildFractalDisplayItems(
				node.hostKey,
				orderedSubBots,
				bot => {
					const pending =
						(nodePendingApprovalsByBot.get(bot.id) ?? 0) + (nodePendingExecutiveByBot.get(bot.id) ?? 0);
					const unread = cachedUnread[`bot:${bot.id}`] ?? 0;
					const working = isHostOnline && (nodeActiveRunBotIds.has(bot.id) || bot.status === "provisioning");
					const failed = Boolean(nodeFailedRunByBot.get(bot.id) || hasActiveFailedAttention(`bot:${bot.id}`));
					const { tier } = computeBotAttention(
						effectiveInactiveBot(bot),
						cachedComputers[bot.id],
						pending,
						unread,
						working,
						failed,
					);
					return { tier, working, waiting: tier === 1 || tier === 2, failed: tier === 3 || failed };
				},
				swarmClusterExpandedByKey,
				hasSearchQuery,
			),
		];
		const orderedBotsCount = mainBots.length + orderedSubBots.length;
		const nodeBotsById = new Map<string, BotProfile>();
		for (const b of node.bots) nodeBotsById.set(b.id, b);
		const filteredGroups = node.groups.filter(g => {
			if (!hasSearchQuery) return !g.archived;
			if (hostMatchesQuery) return !g.archived;
			return g.name.toLowerCase().includes(searchNeedle) || g.notice.toLowerCase().includes(searchNeedle);
		});

		return (
			<div className="mt-1 ml-2.5 flex flex-col gap-0.5 border-l border-(--omp-border-muted)/60 pl-2">
				{node.isSwitching ? (
					<div className="flex items-center gap-1.5 px-2 py-1.5 text-omp-xxs text-(--omp-muted)">
						<Spinner size="sm" />
						<span>{t("bots.connection.connecting")}</span>
					</div>
				) : cached?.status === "loading" && orderedBotsCount === 0 && filteredGroups.length === 0 ? (
					<div className="flex items-center gap-1.5 px-2 py-1.5 text-omp-xxs text-(--omp-dim)">
						<Spinner size="sm" />
						<span>{t("common.loading")}</span>
					</div>
				) : node.status === "needs-repair" ? (
					<button
						type="button"
						onClick={onOpenSettings}
						className="rounded-lg px-2 py-1.5 text-left text-omp-xxs text-(--omp-warning) hover:bg-(--omp-selected-bg)"
					>
						{t("bots.savedHostRepair")}
					</button>
				) : orderedBotsCount === 0 && filteredGroups.length === 0 ? (
					<div className="flex items-center justify-between gap-2 px-2 py-1 text-omp-xxs text-(--omp-dim)">
						<span className="truncate">
							{node.status === "offline" ? t("bots.connection.offline") : t("bots.hostTree.noBotsYet")}
						</span>
						{node.status === "offline" && (
							<button
								type="button"
								onClick={() => void loadAllHostRosters({ hostKey: node.hostKey })}
								className="shrink-0 text-(--omp-accent) hover:underline"
							>
								{t("bots.retry")}
							</button>
						)}
					</div>
				) : (
					<>
						{node.status === "offline" && (
							<div
								data-host-offline-banner={node.hostKey}
								className="flex items-center justify-between gap-2 rounded-md bg-(--omp-warning-dim)/60 px-2 py-1 text-omp-xxs text-(--omp-muted)"
							>
								<span className="truncate">{t("bots.connection.offline")}</span>
								<button
									type="button"
									onClick={() => void loadAllHostRosters({ hostKey: node.hostKey })}
									className="shrink-0 font-medium text-(--omp-accent) hover:underline"
								>
									{t("bots.retry")}
								</button>
							</div>
						)}
						{inactiveDisplayItems.map(item => {
							if (item.kind === "swarm-cluster") {
								return renderSwarmClusterPill(item);
							}
							const { bot, depth } = item.entry;
							const botTargetKey = `bot:${bot.id}`;
							const working = isHostOnline && (nodeActiveRunBotIds.has(bot.id) || bot.status === "provisioning");
							const failedRun = nodeFailedRunByBot.get(bot.id);
							const botFailedAttention = hasActiveFailedAttention(botTargetKey);
							const hasFailed = Boolean(failedRun || botFailedAttention);
							const pendingApprovals = nodePendingApprovalsByBot.get(bot.id) ?? 0;
							const pendingExecutive = nodePendingExecutiveByBot.get(bot.id) ?? 0;
							const unread = cachedUnread[botTargetKey] ?? 0;
							const { tier, avatarState } = computeBotAttention(
								effectiveInactiveBot(bot),
								cachedComputers[bot.id],
								pendingApprovals + pendingExecutive,
								unread,
								working,
								hasFailed,
							);
							const summary = cachedSummaries[botTargetKey];
							const lastMsgAt =
								Math.max(summary?.lastMessageAt ?? 0, nodeLatestRunAtByBot.get(bot.id) ?? 0) || undefined;
							const errorSubtitle = !working
								? failedRun?.error || (botFailedAttention ? t("bots.runState.failed") : null)
								: null;
							const previewText = bot.isMain
								? localizeDefaultChiefPreview(
										summary?.lastPreview,
										uiLang,
										node.hostKey === "local" ? "local" : "remote",
									)
								: summary?.lastPreview;
							const subtitle = working ? t("bots.thinking") : errorSubtitle || previewText || bot.role || null;
							const pulsing = isHostOnline && isBotPulsing(node.hostKey, bot);
							return (
								<div
									key={bot.id}
									className={subbotIndentClass(depth)}
									data-bot-anchor={`${node.hostKey}:${bot.id}`}
									data-bot-name-anchor={`${node.hostKey}:${bot.name.trim().toLowerCase()}`}
									data-bot-chief-anchor={bot.isMain ? node.hostKey : undefined}
									data-subbot-depth={depth > 0 ? depth : undefined}
								>
									<button
										type="button"
										onClick={() => handleSelectHostTarget(node.hostKey, { kind: "bot", id: bot.id })}
										title={`${node.displayName} · ${bot.name}${bot.role ? ` (${bot.role})` : ""}`}
										className={cx(
											"omp-bot-row flex w-full items-center gap-2 px-1.5 py-1.5 text-left text-(--omp-text-secondary) hover:text-(--omp-text)",
											pulsing && "ring-1 ring-(--omp-accent)/45",
										)}
									>
										<BotAvatar
											botId={bot.id}
											color={bot.avatarColor}
											interactive={false}
											shape={bot.avatarShape}
											size={bot.isMain ? 26 : depth > 0 ? 22 : 24}
											state={avatarState}
											still={!working}
										/>
										<div className="min-w-0 flex-1">
											<div className="flex items-center justify-between gap-1.5">
												<div className="flex min-w-0 items-center gap-1">
													<span className="truncate text-omp-xs font-medium text-(--omp-text)">
														{bot.name}
													</span>
													{bot.isMain &&
														bot.name.trim().toLowerCase() !==
															t("bots.chiefBadge").trim().toLowerCase() && (
															<span className="shrink-0 rounded bg-(--omp-accent-dim) px-1 py-px text-omp-xxs font-medium text-(--omp-accent)">
																{t("bots.chiefBadge")}
															</span>
														)}
													{bot.ephemeral === true && (
														<span
															data-bot-ephemeral-badge={bot.id}
															className="shrink-0 rounded bg-(--omp-accent)/10 px-1 py-px text-omp-xxs font-medium text-(--omp-accent)"
														>
															{t("bots.swarmWorkerBadge")}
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
											{(working ||
												subtitle ||
												pendingApprovals > 0 ||
												pendingExecutive > 0 ||
												unread > 0 ||
												tier <= 3) && (
												<div className="mt-0.5 flex items-center justify-between gap-1.5 text-omp-xxs text-(--omp-muted)">
													<div className="flex min-w-0 items-center gap-1.5">
														{working && <WorkingDots />}
														{subtitle && (
															<span
																className={cx(
																	"truncate",
																	errorSubtitle
																		? "font-medium text-(--omp-error)"
																		: unread > 0
																			? "font-medium text-(--omp-text)"
																			: !working && !summary?.lastPreview && "text-(--omp-dim)",
																)}
															>
																{subtitle}
															</span>
														)}
													</div>
													<div className="flex shrink-0 items-center gap-1.5">
														{pendingExecutive > 0 && (
															<span
																data-bot-attention-dot={bot.id}
																title={t("bots.approvalNeeded")}
																aria-label={t("bots.approvalNeeded")}
																className="size-2 shrink-0 rounded-full bg-(--omp-warning)"
															/>
														)}
														{tier === 1 || tier === 3 ? (
															<AlertTriangle size={12} className="shrink-0 text-(--omp-error)" />
														) : pendingApprovals > 0 ? (
															<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
																{pendingApprovals}
															</span>
														) : unread > 0 ? (
															<span
																data-bot-unread-badge={bot.id}
																className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-bg-primary)"
															>
																{unread}
															</span>
														) : null}
													</div>
												</div>
											)}
										</div>
									</button>
								</div>
							);
						})}
						{filteredGroups.map(group => {
							const groupTargetKey = `group:${group.id}`;
							const memberBots = group.memberIds
								.map(id => nodeBotsById.get(id))
								.filter((b): b is BotProfile => Boolean(b));
							const liveSession = isHostOnline ? (nodeActiveSessionByGroup.get(group.id) ?? null) : null;
							const groupWorking = isHostOnline && (Boolean(liveSession) || nodeActiveRunGroupIds.has(group.id));
							const groupFailedRun = nodeFailedRunByGroup.get(group.id);
							const groupFailedAttention = hasActiveFailedAttention(groupTargetKey);
							const groupErrorText = !groupWorking
								? groupFailedRun?.error || (groupFailedAttention ? t("bots.runState.failed") : null)
								: null;
							const hasGroupFailed = Boolean(groupFailedRun || groupFailedAttention);
							const groupPending = nodePendingApprovalsByGroup.get(group.id) ?? 0;
							const groupUnread = cachedUnread[groupTargetKey] ?? 0;
							const summary = cachedSummaries[groupTargetKey];
							const lastGroupAt =
								Math.max(
									summary?.lastMessageAt ?? 0,
									nodeLatestRunAtByGroup.get(group.id) ?? 0,
									liveSession?.startedAt ?? 0,
								) || undefined;
							const groupSubtitle = liveSession
								? t("bots.groupSession.sidebarLive", {
										current: Math.max(1, liveSession.currentRound),
										max: Math.max(1, liveSession.maxRounds),
									})
								: groupWorking
									? t("bots.thinking")
									: groupErrorText || summary?.lastPreview || null;
							const groupPulsing = isHostOnline && activePulseKeys.has(`group:${node.hostKey}:${group.id}`);
							return (
								<div key={group.id} data-group-anchor={`${node.hostKey}:${group.id}`}>
									<button
										type="button"
										onClick={() => handleSelectHostTarget(node.hostKey, { kind: "group", id: group.id })}
										title={`${node.displayName} · ${group.name}`}
										className={cx(
											"omp-bot-row flex w-full items-center gap-2 px-1.5 py-1.5 text-left text-(--omp-text-secondary) hover:text-(--omp-text)",
											groupPulsing && "ring-1 ring-(--omp-accent)/45",
										)}
									>
										<RoomAvatar members={memberBots} size={22} />
										<div className="min-w-0 flex-1">
											<div className="flex items-center justify-between gap-1.5">
												<span className="truncate text-omp-xs font-medium text-(--omp-text)">
													{group.name}
												</span>
												{lastGroupAt ? (
													<span
														title={formatBotExactDateTime(lastGroupAt)}
														className={cx(
															"shrink-0 text-omp-xxs tabular-nums",
															groupUnread > 0 ? "font-medium text-(--omp-accent)" : "text-(--omp-dim)",
														)}
													>
														{formatBotRosterTime(lastGroupAt, now, timeLabels)}
													</span>
												) : null}
											</div>
											{(groupWorking ||
												groupSubtitle ||
												hasGroupFailed ||
												groupPending > 0 ||
												groupUnread > 0) && (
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
														{groupSubtitle && (
															<span
																className={cx(
																	"truncate",
																	liveSession
																		? "font-medium text-(--omp-accent)"
																		: groupErrorText
																			? "font-medium text-(--omp-error)"
																			: groupUnread > 0 && "font-medium text-(--omp-text)",
																)}
															>
																{groupSubtitle}
															</span>
														)}
													</div>
													{hasGroupFailed ? (
														<AlertTriangle size={12} className="shrink-0 text-(--omp-error)" />
													) : groupPending > 0 ? (
														<span className="shrink-0 rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
															{groupPending}
														</span>
													) : groupUnread > 0 ? (
														<span className="shrink-0 rounded-full bg-(--omp-accent) px-1.5 py-0.5 text-omp-xxs font-semibold tabular-nums text-(--omp-bg-primary)">
															{groupUnread}
														</span>
													) : null}
												</div>
											)}
										</div>
									</button>
								</div>
							);
						})}
					</>
				)}
			</div>
		);
	};

	return (
		<aside
			aria-label={t("bots.rosterLabel")}
			className={cx(
				"omp-bot-sidebar flex h-full shrink-0 flex-col overflow-hidden transition-[width] duration-(--omp-motion-med) ease-out",
				collapsed ? "w-[68px]" : "w-[264px]",
			)}
		>
			{/* Compact top header bar */}
			<div className="flex items-center justify-between gap-1 px-3 pt-3 pb-2">
				{!collapsed ? (
					<>
						<div className="flex min-w-0 items-center gap-1.5">
							<span className="truncate text-omp-xxs font-semibold tracking-wider text-(--omp-dim) uppercase">
								{t("bots.hostTree.machinesTitle")}
							</span>
							{hostNodes.length > 1 && (
								<span className="shrink-0 rounded-full bg-(--omp-selected-bg) px-1.5 py-px font-mono text-omp-xxs tabular-nums text-(--omp-muted)">
									{hostNodes.length}
								</span>
							)}
						</div>
						<div className="flex shrink-0 items-center gap-0.5">
							<button
								type="button"
								aria-label={t("bots.hostSwitcher.addRemote")}
								title={t("bots.hostSwitcher.addRemote")}
								onClick={() => (onOpenAddRemoteHost ? onOpenAddRemoteHost() : onOpenSettings())}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Plus size={13} />
							</button>
							<button
								type="button"
								aria-label={t("bots.hostTree.refreshAll")}
								title={t("bots.hostTree.refreshAll")}
								disabled={hostRostersLoading}
								onClick={() => void loadAllHostRosters()}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
							>
								<RefreshCw size={12} className={hostRostersLoading ? "animate-spin" : undefined} />
							</button>
							<button
								type="button"
								aria-label={t("bots.hostSettings")}
								title={t("bots.hostSettings")}
								onClick={onOpenSettings}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<Settings size={13} />
							</button>
							<button
								type="button"
								aria-label={t("bots.collapseRoster")}
								title={t("bots.collapseRoster")}
								onClick={() => {
									userToggledCollapseRef.current = true;
									setCollapsed(true);
								}}
								className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
							>
								<ChevronLeft size={14} />
							</button>
						</div>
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

			{/* Cross-bot & cross-host Waiting Inbox Popover */}
			{!collapsed && (
				<BotWaitingPopover
					bots={bots}
					groups={groups}
					approvals={approvals}
					deferredApprovals={deferredApprovals}
					humanRequests={humanRequests}
					routineProposals={routineProposals}
					delegations={delegations}
					otherHostsWaiting={otherHostsWaiting}
					onSelectTarget={selectTarget}
					onSelectHost={hostKey => handleSelectHostTarget(hostKey, null)}
				/>
			)}

			{/* Collapsed Icon Rail vs Expanded Multi-Machine Tree */}
			{collapsed ? (
				<div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 py-1.5">
					{hostNodes.length > 1 && (
						<div
							data-collapsed-host-strip=""
							className="flex shrink-0 flex-col items-center gap-1 border-b border-(--omp-border-muted)/80 pb-2"
						>
							{hostNodes.map(node => {
								const cached = node.isActive ? undefined : hostRostersByKey[node.hostKey];
								const isNodeOnline = node.status === "online" && cached?.status === "online";
								const cachedRuns = cached?.runs ?? EMPTY_RUNS;
								const cachedRoutines = cached?.routines ?? EMPTY_ROUTINES;
								const cachedSessions = cached?.groupSessions ?? EMPTY_GROUP_SESSIONS;
								const cachedSummaries = cached?.targetSummaries ?? EMPTY_SUMMARIES_MAP;
								const dismissedRunIdSet = new Set(cached?.dismissedFailedRunIds ?? []);
								const hasLiveWorking =
									!node.isActive &&
									isNodeOnline &&
									(cachedRuns.some(
										r =>
											(r.state === "running" || r.state === "queued") &&
											!isSilentBackgroundBotRun(r, cachedRoutines),
									) ||
										cachedSessions.some(s => {
											if (s.status !== "running") return false;
											const origin = s.originRunId
												? cachedRuns.find(r => r.id === s.originRunId)
												: undefined;
											return !(origin && isSilentBackgroundBotRun(origin, cachedRoutines));
										}));
								const hasActiveFailedEntry = Object.entries(cached?.failedAttention ?? EMPTY_STRING_MAP).some(
									([tKey, runId]) => {
										if (!runId || dismissedRunIdSet.has(runId)) return false;
										const matchingRun = cachedRuns.find(r => r.id === runId);
										if (matchingRun) {
											const failedAt = matchingRun.endedAt ?? matchingRun.createdAt;
											const summary = cachedSummaries[tKey];
											if (summary?.lastMessageAt && failedAt && summary.lastMessageAt > failedAt) {
												return false;
											}
										}
										return true;
									},
								);
								const hasLiveError =
									!node.isActive &&
									(hasActiveFailedEntry ||
										node.bots.some(b => b.status === "error") ||
										(() => {
											const latestByTarget = new Map<string, BotRun>();
											for (const r of cachedRuns) {
												if (
													r.state === "skipped_overlap" ||
													isSilentBackgroundFailureRun(r, cachedRoutines)
												) {
													continue;
												}
												const tKey = r.groupId ? `group:${r.groupId}` : `bot:${r.botId}`;
												const prev = latestByTarget.get(tKey);
												const ts = r.endedAt ?? r.createdAt;
												if (!prev || ts > (prev.endedAt ?? prev.createdAt)) {
													latestByTarget.set(tKey, r);
												}
											}
											for (const [tKey, latest] of latestByTarget) {
												if (latest.state !== "failed" || dismissedRunIdSet.has(latest.id)) continue;
												const failedAt = latest.endedAt ?? latest.createdAt;
												const summary = cachedSummaries[tKey];
												if (summary?.lastMessageAt && failedAt && summary.lastMessageAt > failedAt) {
													continue;
												}
												return true;
											}
											return false;
										})());
								const hasLivePending = !node.isActive && (cached?.pendingAttentionCount ?? 0) > 0;
								const liveActivityTone: "error" | "pending" | "working" | null = hasLiveError
									? "error"
									: hasLivePending
										? "pending"
										: hasLiveWorking
											? "working"
											: null;
								return (
									<button
										key={node.hostKey}
										type="button"
										data-collapsed-host={node.hostKey}
										aria-label={node.displayName}
										aria-current={node.isActive ? "true" : undefined}
										title={
											node.status === "safe-mode"
												? `${node.displayName} · ${t("bots.safeMode.badge")}`
												: node.description
													? `${node.displayName} · ${node.description}`
													: node.displayName
										}
										onClick={() => handleSelectHostTarget(node.hostKey, null)}
										className={cx(
											"omp-bot-row relative flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors",
											node.isActive
												? "bg-(--omp-selected-bg) text-(--omp-text) ring-1 ring-(--omp-accent)/45"
												: "text-(--omp-muted) hover:text-(--omp-text)",
										)}
									>
										<ModeIcon mode={node.mode} />
										{liveActivityTone && (
											<span
												data-collapsed-host-activity={liveActivityTone}
												className={cx(
													"absolute top-1.5 right-1.5 size-1.5 rounded-full ring-2 ring-(--omp-sidebar-bg)",
													liveActivityTone === "error"
														? "bg-(--omp-error)"
														: liveActivityTone === "pending"
															? "bg-(--omp-warning)"
															: "omp-bot-node-live bg-(--omp-accent)",
												)}
											/>
										)}
										<span
											className={cx(
												"absolute right-1.5 bottom-1.5 size-1.5 rounded-full ring-2 ring-(--omp-sidebar-bg)",
												statusDotForNode(node),
											)}
										/>
									</button>
								);
							})}
						</div>
					)}
					{chiefBot && (
						<div>
							{renderActiveBotRow(chiefBot, "chief")}
							{(collapsedRailSubBots.length > 0 || activeGroupsList.length > 0) && (
								<div className="mx-auto mt-2.5 h-px w-6 bg-(--omp-border-muted)/80" />
							)}
						</div>
					)}
					<div className="flex flex-col gap-0.5">
						{collapsedRailSubBots.map(({ bot, depth }) => renderActiveBotRow(bot, "sub", depth))}
					</div>
					<div className="flex flex-col gap-0.5">
						{activeGroupsList.map(group => {
							const selected = effectiveTarget?.kind === "group" && effectiveTarget.id === group.id;
							const targetKey = `group:${group.id}`;
							const unread = unreadCounts[targetKey] ?? 0;
							const liveSession = activeSessionByGroup.get(group.id) ?? null;
							const memberBots = group.memberIds
								.map(id => botsById.get(id))
								.filter((b): b is BotProfile => Boolean(b));
							const groupPending = pendingApprovalsByGroup.get(group.id) ?? 0;
							const hasGroupFailed = Boolean(failedRunByGroup.get(group.id) || failedAttention[targetKey]);
							const groupPulsing = activePulseKeys.has(`group:${activeHostKey}:${group.id}`);
							return (
								<button
									key={group.id}
									type="button"
									title={group.name}
									aria-label={group.name}
									aria-current={selected ? "page" : undefined}
									onClick={() => selectTarget({ kind: "group", id: group.id })}
									className={cx(
										"omp-bot-row relative mx-auto flex size-11 shrink-0 items-center justify-center",
										selected && "omp-bot-row-active",
										groupPulsing && "ring-1 ring-(--omp-accent)/45",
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
						})}
					</div>
				</div>
			) : (
				<div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
					<div ref={rosterInnerRef} className="relative flex flex-col gap-2.5 pl-3">
						<BotCallPulseOverlay
							containerRef={rosterInnerRef}
							links={allPulseLinks}
							layoutVersion={pulseLayoutVersion}
						/>

						{searchEmpty && (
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

						{hostNodes.map(node => {
							const isExpanded = hasSearchQuery ? true : !collapsedHostKeys[node.hostKey];
							// While searching, hide any machine (active or inactive) with zero matches.
							if (hasSearchQuery) {
								if (node.isActive) {
									if (!activeHostHasSearchMatch) return null;
								} else {
									const hostHit =
										node.displayName.toLowerCase().includes(searchNeedle) ||
										node.description.toLowerCase().includes(searchNeedle);
									const canSearchChildren = node.status !== "needs-repair";
									const botHit =
										canSearchChildren &&
										node.bots.some(
											b =>
												b.name.toLowerCase().includes(searchNeedle) ||
												(b.role ?? "").toLowerCase().includes(searchNeedle),
										);
									const groupHit =
										canSearchChildren &&
										node.groups.some(
											g =>
												g.name.toLowerCase().includes(searchNeedle) ||
												g.notice.toLowerCase().includes(searchNeedle),
										);
									if (!hostHit && !botHit && !groupHit) return null;
								}
							}

							const tooltipParts = [node.displayName];
							if (node.versionLabel) tooltipParts.push(node.versionLabel);
							if (node.description) tooltipParts.push(node.description);
							if (node.savedHost?.baseUrl) tooltipParts.push(node.savedHost.baseUrl);
							const headerTooltip = tooltipParts.join(" · ");
							const collapsedHostPulsing = !isExpanded && pulsingHostKeys.has(node.hostKey);

							return (
								<section
									key={node.hostKey}
									data-host-node={node.hostKey}
									data-host-active={node.isActive ? "true" : "false"}
									data-host-status={node.status}
									className="flex flex-col"
								>
									{/* Level 1: Machine Header with inline status, description & compact action menu */}
									<div
										data-host-anchor={node.hostKey}
										data-host-pulsing={collapsedHostPulsing ? "true" : undefined}
										className={cx(
											"group/host rounded-lg px-1.5 py-1.5 transition-colors",
											node.isActive
												? "bg-(--omp-selected-bg)/70 ring-1 ring-(--omp-border-muted)/80"
												: "hover:bg-(--omp-selected-bg)/45",
											collapsedHostPulsing && "ring-1 ring-(--omp-accent)/45",
										)}
									>
										<div className="flex items-center gap-1">
											<button
												type="button"
												aria-label={
													isExpanded ? t("bots.hostTree.collapseHost") : t("bots.hostTree.expandHost")
												}
												aria-expanded={isExpanded}
												onClick={() => toggleHostExpanded(node.hostKey)}
												className="flex size-4 shrink-0 items-center justify-center rounded text-(--omp-dim) hover:text-(--omp-text)"
											>
												{isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
											</button>

											<button
												type="button"
												title={headerTooltip}
												onClick={() => {
													if (node.isActive) {
														const st = useBotHostStore.getState();
														if (st.switchingToHostKey !== null || st.switchingHostId !== null) {
															st.cancelHostSwitch();
														} else {
															toggleHostExpanded(node.hostKey);
														}
													} else {
														handleSelectHostTarget(node.hostKey, null);
													}
												}}
												className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
											>
												<span
													className={cx(
														"size-1.5 shrink-0 rounded-full",
														statusDotForNode(node),
														collapsedHostPulsing && "omp-bot-node-live ring-2 ring-(--omp-accent)/50",
													)}
												/>
												<ModeIcon mode={node.mode} />
												<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
													{node.displayName}
												</span>
											</button>

											{node.status === "safe-mode" && (
												<span
													data-host-safe-mode-badge={node.hostKey}
													data-safe-mode-badge=""
													title={hostSafeMode?.reason || t("bots.safeMode.title")}
													className="shrink-0 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-warning)"
												>
													{t("bots.safeMode.badge")}
												</span>
											)}

											{node.isActive && hasAnyActiveForegroundRun && (
												<button
													type="button"
													data-bot-stop-all=""
													aria-label={t("bots.roster.stopAll")}
													title={t("bots.roster.stopAll")}
													onClick={event => {
														event.stopPropagation();
														setConfirmStopAllOpen(true);
													}}
													className="flex size-5 shrink-0 items-center justify-center rounded-md text-(--omp-error) hover:bg-(--omp-error-dim)"
												>
													<Square size={10} className="fill-current" />
												</button>
											)}

											{/* Inline 1-click upgrade indicator when remote host needs upgrade */}
											{node.hostKind === "remote" && (node.needsUpgrade || node.isUpgrading) && (
												<button
													type="button"
													data-host-quick-upgrade={node.hostKey}
													disabled={node.isUpgrading || remoteUpgradingHostId !== null}
													aria-label={t("bots.hostUpgrade.action")}
													title={t("bots.hostUpgrade.upgradeTo", { version: desktopAppVersion })}
													onClick={event => {
														event.stopPropagation();
														handleQuickUpgrade(node);
													}}
													className="flex size-5 shrink-0 items-center justify-center rounded-md text-(--omp-warning) hover:bg-(--omp-warning-dim) disabled:opacity-60"
												>
													{node.isUpgrading ? (
														<RefreshCw size={11} className="animate-spin" />
													) : (
														<ArrowUpCircle size={12} />
													)}
												</button>
											)}

											<BotHostActionMenu
												hostKey={node.hostKey}
												hostKind={node.hostKind}
												isActive={node.isActive}
												isReady={node.isActive ? isHostReady : node.status === "online"}
												currentName={node.hostKind === "local" ? localHostProfile.name : node.displayName}
												currentDescription={node.description}
												needsUpgrade={node.needsUpgrade}
												upgrading={node.isUpgrading}
												upgradeBusy={remoteUpgradingHostId !== null && !node.isUpgrading}
												canUpgrade={node.canUpgrade}
												canSyncModels={
													node.isActive &&
													node.hostKind === "remote" &&
													hostCapabilities.includes("model-catalog-sync")
												}
												syncingModels={syncingModelCatalog}
												canSyncLocalBots={
													node.isActive &&
													node.hostKind === "remote" &&
													hostCapabilities.includes("migration-import")
												}
												hasBots={node.bots.length > 0}
												onSaveMeta={
													node.hostKind === "local"
														? patch => updateLocalHostProfile(patch)
														: node.savedHost
															? async patch => {
																	const savedId = node.savedHost?.id;
																	if (!savedId) return;
																	await updateSavedRemoteHost(savedId, {
																		...(patch.name ? { name: patch.name } : {}),
																		description: patch.description || null,
																	});
																}
															: undefined
												}
												onNewBot={node.isActive ? onOpenCreateBot : undefined}
												onNewGroup={node.isActive ? onOpenCreateGroup : undefined}
												onRefresh={() => void loadAllHostRosters({ hostKey: node.hostKey })}
												onUpgrade={node.hostKind === "remote" ? () => handleQuickUpgrade(node) : undefined}
												onSyncModels={
													node.isActive && node.hostKind === "remote"
														? () => handleQuickSyncModels(node)
														: undefined
												}
												onSyncLocalBots={
													node.isActive && node.hostKind === "remote"
														? () => (onOpenSyncLocalBots ? onOpenSyncLocalBots() : onOpenSettings())
														: undefined
												}
												onEditSsh={
													node.savedHost
														? () => {
																if (onOpenEditHostSsh && node.savedHost) {
																	onOpenEditHostSsh(node.savedHost);
																} else {
																	onOpenSettings();
																}
															}
														: undefined
												}
												onDisconnect={
													node.isActive &&
													node.hostKind !== "local" &&
													(connected || connecting || connectionState === "reconnecting")
														? () => disconnect()
														: undefined
												}
												onRemove={
													node.savedHost
														? () => {
																const savedId = node.savedHost?.id;
																if (!savedId) return;
																void removeSavedRemoteHost(savedId).catch(err => {
																	toast({
																		variant: "error",
																		title: t("bots.actionFailed"),
																		message: botErrorMessage(err),
																	});
																});
															}
														: undefined
												}
											/>
										</div>

										{(node.description || node.subtitleFallback) && (
											<div
												data-host-description={node.hostKey}
												className={cx(
													"mt-0.5 truncate pl-5 text-omp-xxs",
													node.description ? "text-(--omp-muted)" : "font-mono text-(--omp-dim)/80",
												)}
											>
												{node.description || node.subtitleFallback}
											</div>
										)}

										{node.isUpgrading && (
											<div
												data-host-upgrade-progress={node.hostKey}
												className="mt-1 flex items-center justify-between gap-2 rounded-md bg-(--omp-warning-dim)/70 px-2 py-1 text-omp-xxs text-(--omp-text-secondary)"
											>
												<span className="inline-flex min-w-0 items-center gap-1.5">
													<Spinner size="sm" />
													<span className="truncate">{t("bots.hostUpgrade.upgrading")}</span>
												</span>
												<button
													type="button"
													onClick={event => {
														event.stopPropagation();
														cancelRemoteUpgrade();
													}}
													className="shrink-0 font-medium text-(--omp-muted) hover:text-(--omp-text)"
												>
													{t("common.cancel")}
												</button>
											</div>
										)}
									</div>

									{/* Level 2: Subordinate Bots & Groups under this Machine */}
									{isExpanded &&
										(node.isActive ? renderActiveHostContents() : renderInactiveHostContents(node))}
								</section>
							);
						})}

						{/* Cross-Bot / Cross-Host Message Search Results (shown when searching >= 2 chars) */}
						{query.trim().length >= 2 && (messageHits.length > 0 || searchingMessages || searchError) && (
							<div className="border-t border-(--omp-border-muted)/70 pt-2.5" data-bot-message-search-results="">
								<div className="mb-1 flex items-center justify-between gap-1.5 px-2">
									<span className="inline-flex items-center gap-1 text-omp-xxs font-medium text-(--omp-dim)">
										<MessageSquare size={11} />
										{t("bots.searchMessagesSection")}
										{hostNodes.length > 1 && (
											<span
												data-bot-search-all-hosts=""
												className="rounded-full bg-(--omp-selected-bg) px-1.5 py-px text-omp-xxs font-normal text-(--omp-muted)"
											>
												{t("bots.search.allHostsBadge")}
											</span>
										)}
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
											const isOtherHost = Boolean(hit.hostKey && hit.hostKey !== activeHostKey);
											const cachedRoster = isOtherHost ? hostRostersByKey[hit.hostKey] : undefined;
											const targetName =
												hit.targetKind === "group"
													? ((isOtherHost ? cachedRoster?.groups : groups)?.find(
															g => g.id === hit.targetId,
														)?.name ?? hit.targetId)
													: ((isOtherHost
															? cachedRoster?.bots?.find(b => b.id === hit.targetId)
															: botsById.get(hit.targetId)
														)?.name ?? hit.targetId);
											return (
												<button
													key={`${hit.hostKey}:${hit.targetKind}:${hit.targetId}:${hit.threadId ?? ""}:${hit.messageId}`}
													type="button"
													data-bot-search-hit={hit.messageId}
													onClick={() => {
														const target = { kind: hit.targetKind, id: hit.targetId };
														if (onJumpToMessage) {
															onJumpToMessage(
																target,
																hit.runId,
																hit.messageId,
																hit.threadId ?? null,
																isOtherHost ? hit.hostKey : null,
															);
														} else if (isOtherHost) {
															void selectHostTarget(hit.hostKey, target)
																.then(() => {
																	requestJumpToRun(
																		target,
																		hit.runId,
																		hit.messageId,
																		hit.threadId ?? null,
																	);
																})
																.catch(err => {
																	toast({
																		variant: "error",
																		title: t("bots.actionFailed"),
																		message: botErrorMessage(err),
																	});
																});
														} else {
															requestJumpToRun(target, hit.runId, hit.messageId, hit.threadId ?? null);
														}
													}}
													className="omp-bot-row flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left"
												>
													<div className="flex w-full min-w-0 items-center justify-between gap-1.5 text-omp-xxs">
														<div className="flex min-w-0 items-center gap-1">
															<span className="min-w-0 truncate font-medium text-(--omp-text)">
																{targetName}
															</span>
															{isOtherHost && hit.hostName && (
																<span
																	data-search-hit-host={hit.hostKey}
																	className="shrink-0 rounded bg-(--omp-selected-bg) px-1 py-px text-omp-xxs text-(--omp-muted)"
																>
																	{hit.hostName}
																</span>
															)}
															{hit.threadId && (
																<span
																	data-search-hit-branch={hit.threadId}
																	className="inline-flex shrink-0 items-center gap-0.5 rounded bg-(--omp-accent-dim) px-1 py-px text-omp-xxs text-(--omp-accent)"
																>
																	<GitBranch size={9} className="shrink-0" />
																	<span>{t("bots.search.branchBadge")}</span>
																</span>
															)}
														</div>
														<span className="shrink-0 tabular-nums text-(--omp-dim)">
															{formatBotRosterTime(hit.createdAt, now, timeLabels)}
														</span>
													</div>
													<div className="line-clamp-2 w-full min-w-0 break-words text-omp-xxs leading-snug text-(--omp-muted) [overflow-wrap:anywhere]">
														<span className="font-medium text-(--omp-text-secondary)">
															{hit.senderName}:{" "}
														</span>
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
				</div>
			)}

			{/* Compact collapsed-only rail actions */}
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
			<ConfirmDialog
				open={workspaceActive && confirmStopAllOpen}
				title={t("bots.roster.stopAllTitle")}
				message={t("bots.roster.stopAllConfirm")}
				confirmLabel={t("bots.roster.stopAll")}
				busy={stoppingAll}
				onCancel={() => {
					if (!stoppingAll) setConfirmStopAllOpen(false);
				}}
				onConfirm={() => void handleConfirmStopAll()}
			/>
			<ConfirmDialog
				open={workspaceActive && bulkRetireTarget !== null}
				title={t("bots.roster.bulkRetireTitle")}
				message={t("bots.roster.bulkRetireConfirm", { count: bulkRetireTarget?.botIds.length ?? 0 })}
				confirmLabel={t("bots.roster.bulkRetire")}
				busy={retiringBulk}
				onCancel={() => {
					if (!retiringBulk) setBulkRetireTarget(null);
				}}
				onConfirm={() => void handleConfirmBulkRetire()}
			/>
		</aside>
	);
}
