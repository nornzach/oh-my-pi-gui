import {
	AlertTriangle,
	Archive,
	ArrowUpRight,
	BellRing,
	Check,
	ChevronDown,
	ChevronRight,
	Clock3,
	ExternalLink,
	HelpCircle,
	KeyRound,
	Lock,
	MessageSquareReply,
	Server,
	ShieldAlert,
	X,
} from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type {
	BotApproval,
	BotDeferredApproval,
	BotDelegation,
	BotGroup,
	BotHumanRequest,
	BotProfile,
	BotRoutineProposal,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { type BotTarget, useBotHostStore } from "../../stores/bot-host";
import { Button } from "../common";
import { isTopmostFloatingLayer, registerFloatingLayer } from "../common/dialog-layer";
import { BotAvatar } from "./avatar/BotAvatar";
import { BotBriefingArchiveModal } from "./BotBriefingArchiveModal";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { ApprovalCountdown } from "./bot-chat-helpers";
import { useBotWorkspaceActive } from "./bot-workspace-context";

function sanitizeSafeHttpUrl(raw?: string | null): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			return parsed.href;
		}
	} catch {
		// Invalid URL
	}
	return null;
}

type OptionalShellBridge = { openExternal?: (url: string) => unknown };

function openExternalUrl(safeUrl: string): void {
	const omp = window.omp as (NonNullable<Window["omp"]> & { shell?: OptionalShellBridge }) | undefined;
	if (typeof omp?.shell?.openExternal === "function") {
		void omp.shell.openExternal(safeUrl);
		return;
	}
	if (typeof omp?.system?.openExternal === "function") {
		void omp.system.openExternal(safeUrl);
		return;
	}
	window.open(safeUrl, "_blank", "noopener,noreferrer");
}

export interface OtherHostWaitingItem {
	hostKey: string;
	displayName: string;
	count: number;
}

export interface BotWaitingPopoverProps {
	bots: readonly BotProfile[];
	groups: readonly BotGroup[];
	approvals: readonly BotApproval[];
	deferredApprovals: readonly BotDeferredApproval[];
	humanRequests: readonly BotHumanRequest[];
	routineProposals: readonly BotRoutineProposal[];
	delegations: readonly BotDelegation[];
	otherHostsWaiting?: readonly OtherHostWaitingItem[];
	onSelectTarget: (target: BotTarget) => void;
	onSelectHost?: (hostKey: string) => void;
}

type WaitingEntry =
	| {
			kind: "approval";
			id: string;
			botId: string;
			groupId?: string | null;
			createdAt: number;
			priority: number;
			item: BotApproval;
	  }
	| { kind: "human_request"; id: string; botId: string; createdAt: number; priority: number; item: BotHumanRequest }
	| { kind: "delegation_ask"; id: string; botId: string; createdAt: number; priority: number; item: BotDelegation }
	| { kind: "deferred"; id: string; botId: string; createdAt: number; priority: number; item: BotDeferredApproval }
	| { kind: "proposal"; id: string; botId: string; createdAt: number; priority: number; item: BotRoutineProposal };

/**
 * Compact cross-bot / cross-host attention triage popover anchored at the top of the Bot sidebar.
 * Lets the user approve permissions, answer human requests/secrets, confirm routine proposals, or
 * reply to ask-back delegations directly in place without switching away from the current chat.
 */
export function BotWaitingPopover({
	bots,
	groups,
	approvals,
	deferredApprovals,
	humanRequests,
	routineProposals,
	delegations,
	otherHostsWaiting = [],
	onSelectTarget,
	onSelectHost,
}: BotWaitingPopoverProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();

	const resolveApproval = useBotHostStore(s => s.resolveApproval);
	const resolveDeferredApproval = useBotHostStore(s => s.resolveDeferredApproval);
	const fulfillHumanRequest = useBotHostStore(s => s.fulfillHumanRequest);
	const declineHumanRequest = useBotHostStore(s => s.declineHumanRequest);
	const resolveRoutineProposal = useBotHostStore(s => s.resolveRoutineProposal);
	const answerDelegation = useBotHostStore(s => s.answerDelegation);
	const unreadBriefingsCount = useBotHostStore(s => {
		let count = 0;
		for (const item of s.briefings) {
			if (item.readAt === null) count += 1;
		}
		return count;
	});

	const [open, setOpen] = useState(false);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
	const [draftById, setDraftById] = useState<Record<string, string>>({});
	const [secretById, setSecretById] = useState<Record<string, string>>({});
	const [busyById, setBusyById] = useState<Record<string, boolean>>({});
	const [errorById, setErrorById] = useState<Record<string, string>>({});
	const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);

	const wrapRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);
	const busyIdsRef = useRef<Set<string>>(new Set());
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const botById = useMemo(() => new Map(bots.map(b => [b.id, b])), [bots]);
	const groupById = useMemo(() => new Map(groups.map(g => [g.id, g])), [groups]);

	const entries = useMemo<WaitingEntry[]>(() => {
		const list: WaitingEntry[] = [];
		for (const item of approvals) {
			if (item.state !== "pending") continue;
			list.push({
				kind: "approval",
				id: `ap:${item.id}`,
				botId: item.botId,
				groupId: item.groupId,
				createdAt: item.createdAt,
				priority: typeof item.expiresAt === "number" ? 0 : 1,
				item,
			});
		}
		for (const item of humanRequests) {
			if (item.status !== "pending") continue;
			list.push({
				kind: "human_request",
				id: `hr:${item.id}`,
				botId: item.botId,
				createdAt: item.createdAt,
				priority: 2,
				item,
			});
		}
		for (const item of delegations) {
			if (item.state !== "waiting") continue;
			list.push({
				kind: "delegation_ask",
				id: `del:${item.id}`,
				botId: item.fromBotId,
				createdAt: item.updatedAt || item.createdAt,
				priority: 3,
				item,
			});
		}
		for (const item of deferredApprovals) {
			if (item.status !== "pending") continue;
			list.push({
				kind: "deferred",
				id: `def:${item.id}`,
				botId: item.botId,
				createdAt: item.createdAt,
				priority: 4,
				item,
			});
		}
		for (const item of routineProposals) {
			if (item.state !== "pending") continue;
			list.push({
				kind: "proposal",
				id: `rp:${item.id}`,
				botId: item.botId,
				createdAt: item.createdAt,
				priority: 5,
				item,
			});
		}
		list.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
		return list;
	}, [approvals, humanRequests, delegations, deferredApprovals, routineProposals]);

	const otherHostsTotal = useMemo(
		() => otherHostsWaiting.reduce((sum, item) => sum + item.count, 0),
		[otherHostsWaiting],
	);
	const totalCount = entries.length + otherHostsTotal;

	const close = useCallback(() => {
		setOpen(false);
		setSecretById({});
	}, []);

	// Scrub secret inputs whenever popover closes, or when a pending secret request disappears/switches host.
	useEffect(() => {
		if (!open) {
			setSecretById({});
		}
	}, [open]);

	useEffect(() => {
		const activeSecretKeys = new Set<string>();
		for (const item of humanRequests) {
			if (item.status === "pending" && item.kind === "secret") {
				activeSecretKeys.add(`hr:${item.id}`);
			}
		}
		setSecretById(prev => {
			let changed = false;
			const next: Record<string, string> = {};
			for (const [key, value] of Object.entries(prev)) {
				if (activeSecretKeys.has(key)) next[key] = value;
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [humanRequests]);

	// Auto-close when workspace hides or when all waiting items are cleared.
	useEffect(() => {
		if (!workspaceActive || totalCount === 0) {
			close();
		}
	}, [workspaceActive, totalCount, close]);

	// Auto-expand when there is exactly one active-host item so the user can act in one click.
	useEffect(() => {
		if (open && entries.length === 1) {
			const onlyId = entries[0]!.id;
			setExpandedIds(prev => (prev[onlyId] ? prev : { ...prev, [onlyId]: true }));
		}
	}, [open, entries]);

	const updatePosition = useCallback(() => {
		const trigger = triggerRef.current;
		if (!trigger || typeof window === "undefined") return;
		const rect = trigger.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) {
			setPopoverStyle(null);
			return;
		}
		const popWidth = Math.min(360, Math.max(280, window.innerWidth - 24));
		const left = Math.max(8, Math.min(rect.left, window.innerWidth - popWidth - 8));
		const top = Math.min(window.innerHeight - 160, rect.bottom + 6);
		const maxHeight = Math.max(180, Math.min(440, window.innerHeight - top - 16));
		setPopoverStyle({ position: "fixed", left, top, width: popWidth, maxHeight });
	}, []);

	useLayoutEffect(() => {
		if (!open) {
			setPopoverStyle(null);
			return;
		}
		updatePosition();
	}, [open, updatePosition]);

	useEffect(() => {
		if (!open) return;
		const unregister = registerFloatingLayer(popoverRef.current, triggerRef.current, close);
		const onMouseDown = (event: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
				close();
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !isImeKeyEvent(event)) {
				if (popoverRef.current && !isTopmostFloatingLayer(popoverRef.current)) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				close();
				triggerRef.current?.focus();
			}
		};
		const onScrollOrResize = (event: Event) => {
			if (event.type === "scroll" && popoverRef.current?.contains(event.target as Node)) return;
			updatePosition();
		};
		document.addEventListener("mousedown", onMouseDown);
		document.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("scroll", onScrollOrResize, true);
		window.addEventListener("resize", onScrollOrResize);
		return () => {
			unregister();
			document.removeEventListener("mousedown", onMouseDown);
			document.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("scroll", onScrollOrResize, true);
			window.removeEventListener("resize", onScrollOrResize);
		};
	}, [open, close, updatePosition]);

	if (totalCount === 0) {
		if (!archiveOpen) return null;
		return (
			<BotBriefingArchiveModal
				open={workspaceActive && archiveOpen}
				onClose={() => setArchiveOpen(false)}
				onSelectBot={targetBotId => onSelectTarget({ kind: "bot", id: targetBotId })}
			/>
		);
	}

	const runEntryAction = async (entryId: string, fn: () => Promise<void>) => {
		if (busyIdsRef.current.has(entryId)) return;
		busyIdsRef.current.add(entryId);
		setBusyById(prev => ({ ...prev, [entryId]: true }));
		setErrorById(prev => {
			if (!(entryId in prev)) return prev;
			const next = { ...prev };
			delete next[entryId];
			return next;
		});
		try {
			await fn();
			if (!mountedRef.current) return;
			setDraftById(prev => {
				if (!(entryId in prev)) return prev;
				const next = { ...prev };
				delete next[entryId];
				return next;
			});
		} catch (err) {
			if (mountedRef.current) {
				setErrorById(prev => ({ ...prev, [entryId]: botErrorMessage(err) }));
			}
		} finally {
			busyIdsRef.current.delete(entryId);
			if (mountedRef.current) {
				setSecretById(prev => {
					if (!(entryId in prev)) return prev;
					const next = { ...prev };
					delete next[entryId];
					return next;
				});
				setBusyById(prev => {
					const next = { ...prev };
					delete next[entryId];
					return next;
				});
			}
		}
	};

	const jumpToEntry = (entry: WaitingEntry) => {
		close();
		const targetGroupId =
			entry.kind === "approval" ? entry.groupId : entry.kind === "delegation_ask" ? entry.item.groupId : undefined;
		if (targetGroupId && groupById.has(targetGroupId)) {
			onSelectTarget({ kind: "group", id: targetGroupId });
			return;
		}
		if (botById.has(entry.botId)) {
			onSelectTarget({ kind: "bot", id: entry.botId });
		}
	};

	const toggleExpanded = (id: string) => {
		setExpandedIds(prev => {
			const nextOpen = !prev[id];
			if (!nextOpen) {
				setSecretById(secPrev => {
					if (!(id in secPrev)) return secPrev;
					const nextSec = { ...secPrev };
					delete nextSec[id];
					return nextSec;
				});
			}
			return { ...prev, [id]: nextOpen };
		});
	};

	return (
		<div ref={wrapRef} className="relative px-3 pb-2">
			<button
				ref={triggerRef}
				type="button"
				data-bot-waiting-trigger=""
				aria-expanded={open}
				aria-haspopup="dialog"
				onClick={() => (open ? close() : setOpen(true))}
				className="omp-pressable flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 text-omp-xs font-medium text-(--omp-text) transition-colors hover:border-(--omp-warning)/55"
			>
				<span className="flex min-w-0 items-center gap-1.5">
					<BellRing size={13} className="shrink-0 text-(--omp-warning)" />
					<span className="truncate">{t("bots.waitingInbox.trigger", { count: totalCount })}</span>
				</span>
				<span className="flex shrink-0 items-center gap-1">
					<span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-(--omp-warning) px-1 text-omp-xxs font-semibold tabular-nums text-white">
						{totalCount}
					</span>
					<ChevronDown size={12} className={cx("text-(--omp-muted) transition-transform", open && "rotate-180")} />
				</span>
			</button>

			{open && (
				<div
					ref={popoverRef}
					data-floating-portal=""
					data-escape-popup=""
					data-bot-waiting-popover=""
					style={popoverStyle ?? { position: "fixed", left: 12, top: 88, width: 320, maxHeight: 400 }}
					className="z-[90] flex flex-col overflow-hidden rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) shadow-(--omp-shadow-lg)"
				>
					<div className="flex shrink-0 items-center justify-between gap-2 border-b border-(--omp-border-muted) px-3 py-2">
						<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
							{t("bots.waitingInbox.title", { count: totalCount })}
						</span>
						<div className="flex shrink-0 items-center gap-1">
							<button
								type="button"
								data-waiting-open-briefings=""
								title={t("bots.briefings.archiveTitle")}
								onClick={() => {
									close();
									setArchiveOpen(true);
								}}
								className="inline-flex items-center gap-1 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<Archive size={11} className="shrink-0 text-(--omp-accent)" />
								<span>{t("bots.briefings.archiveOpen")}</span>
								{unreadBriefingsCount > 0 && (
									<span className="rounded-full bg-(--omp-accent-dim) px-1 font-mono text-omp-xxs text-(--omp-accent) tabular-nums">
										{unreadBriefingsCount}
									</span>
								)}
							</button>
							<button
								type="button"
								aria-label={t("common.close")}
								onClick={close}
								className="rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<X size={13} />
							</button>
						</div>
					</div>

					<div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
						{entries.map(entry => {
							const bot = botById.get(entry.botId);
							const group =
								entry.kind === "approval" && entry.groupId ? groupById.get(entry.groupId) : undefined;
							const expanded = Boolean(expandedIds[entry.id]);
							const busy = Boolean(busyById[entry.id]);
							const err = errorById[entry.id];

							const title =
								entry.kind === "approval"
									? entry.item.title
									: entry.kind === "human_request"
										? entry.item.title
										: entry.kind === "deferred"
											? entry.item.title
											: entry.kind === "proposal"
												? `${t(`bots.routineProposal.${entry.item.action}`)}${entry.item.name ? ` · ${entry.item.name}` : ""}`
												: entry.item.result?.trim() || entry.item.goal;

							const KindIcon =
								entry.kind === "approval" || entry.kind === "deferred"
									? ShieldAlert
									: entry.kind === "human_request"
										? entry.item.kind === "secret"
											? KeyRound
											: HelpCircle
										: entry.kind === "proposal"
											? Clock3
											: MessageSquareReply;

							return (
								<div
									key={entry.id}
									data-waiting-item={entry.id}
									data-tainted={
										entry.kind === "deferred" ? (entry.item.tainted ? "true" : "false") : undefined
									}
									className="rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) p-2 text-omp-xs"
								>
									<div className="flex items-start gap-2">
										<button
											type="button"
											aria-expanded={expanded}
											onClick={() => toggleExpanded(entry.id)}
											className="flex min-w-0 flex-1 items-start gap-2 text-left"
										>
											{bot ? (
												<BotAvatar
													botId={bot.id}
													color={bot.avatarColor}
													interactive={false}
													shape={bot.avatarShape}
													size={20}
													still
												/>
											) : (
												<KindIcon size={14} className="mt-0.5 shrink-0 text-(--omp-warning)" />
											)}
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-1.5">
													<span className="truncate font-semibold text-(--omp-text)">{title}</span>
												</div>
												<div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
													<span>{bot?.name ?? "Bot"}</span>
													{group && (
														<>
															<span>·</span>
															<span className="truncate">{group.name}</span>
														</>
													)}
													{entry.kind === "approval" && typeof entry.item.expiresAt === "number" && (
														<ApprovalCountdown expiresAt={entry.item.expiresAt} />
													)}
												</div>
											</div>
											{expanded ? (
												<ChevronDown size={13} className="mt-0.5 shrink-0 text-(--omp-dim)" />
											) : (
												<ChevronRight size={13} className="mt-0.5 shrink-0 text-(--omp-dim)" />
											)}
										</button>
										<button
											type="button"
											data-waiting-jump={entry.id}
											title={t("bots.waitingInbox.jumpToChat")}
											aria-label={t("bots.waitingInbox.jumpToChat")}
											onClick={() => jumpToEntry(entry)}
											className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
										>
											<ArrowUpRight size={13} />
										</button>
									</div>

									{expanded && (
										<div className="mt-2 space-y-2 border-t border-(--omp-border-muted)/60 pt-2">
											{entry.kind === "approval" &&
												(() => {
													const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
														entry.item.options,
														t("bots.allow"),
														t("bots.deny"),
													);
													return (
														<>
															{entry.item.body.trim() && (
																<pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-md bg-(--omp-input-bg) px-2 py-1.5 font-mono text-omp-xxs text-(--omp-text-secondary)">
																	{entry.item.body}
																</pre>
															)}
															<div className="flex flex-wrap justify-end gap-1.5">
																<Button
																	size="sm"
																	variant="ghost"
																	disabled={busy}
																	data-waiting-deny={entry.id}
																	onClick={() =>
																		void runEntryAction(entry.id, () =>
																			resolveApproval(
																				entry.item.id,
																				false,
																				hasExplicitOptions ? denyLabel : undefined,
																			),
																		)
																	}
																>
																	{denyLabel}
																</Button>
																{allowOptions.map((opt, idx) => (
																	<Button
																		key={opt}
																		size="sm"
																		variant={idx === 0 ? "primary" : "secondary"}
																		disabled={busy}
																		data-waiting-allow={idx === 0 ? entry.id : undefined}
																		onClick={() =>
																			void runEntryAction(entry.id, () =>
																				resolveApproval(
																					entry.item.id,
																					true,
																					hasExplicitOptions ? opt : undefined,
																				),
																			)
																		}
																	>
																		{idx === 0 && <Check size={11} className="mr-1" />}
																		{opt}
																	</Button>
																))}
															</div>
														</>
													);
												})()}

											{entry.kind === "deferred" && (
												<>
													{entry.item.actionSummary && (
														<p className="whitespace-pre-wrap break-words text-omp-xxs text-(--omp-text-secondary)">
															{entry.item.actionSummary}
														</p>
													)}
													{entry.item.tainted && (
														<div
															role="alert"
															data-waiting-taint-note={entry.id}
															data-deferred-taint-note={entry.item.id}
															className="flex items-start gap-1.5 rounded-lg border border-(--omp-error)/35 bg-(--omp-error-dim) px-2 py-1.5 text-omp-xxs text-(--omp-text)"
														>
															<AlertTriangle size={12} className="mt-0.5 shrink-0 text-(--omp-error)" />
															<span className="leading-snug">
																{t("bots.inbox.taintedWarning", {
																	provenance: entry.item.provenance || "external",
																})}
															</span>
														</div>
													)}
													<div className="flex justify-end gap-1.5">
														<Button
															size="sm"
															variant="ghost"
															disabled={busy}
															data-waiting-deny={entry.id}
															onClick={() =>
																void runEntryAction(entry.id, async () => {
																	await resolveDeferredApproval(
																		entry.item.id,
																		false,
																		undefined,
																		"rejected",
																	);
																})
															}
														>
															{t("bots.inlineApproval.skipForNow")}
														</Button>
														<Button
															size="sm"
															variant="primary"
															disabled={busy}
															data-waiting-allow={entry.id}
															onClick={() =>
																void runEntryAction(entry.id, async () => {
																	await resolveDeferredApproval(
																		entry.item.id,
																		true,
																		undefined,
																		"approved",
																	);
																})
															}
														>
															<Check size={11} className="mr-1" />
															{t("bots.inlineApproval.approveExecute")}
														</Button>
													</div>
												</>
											)}

											{entry.kind === "human_request" &&
												(() => {
													const isSecret = entry.item.kind === "secret";
													const hasKey = !isSecret || Boolean(entry.item.secretKeyName?.trim());
													const safeActionUrl = sanitizeSafeHttpUrl(entry.item.actionUrl);
													const val = isSecret
														? (secretById[entry.id] ?? "")
														: (draftById[entry.id] ?? "");
													const canSubmit = !busy && hasKey && (!isSecret || val.trim().length > 0);
													return (
														<>
															{entry.item.reason && (
																<p className="whitespace-pre-wrap break-words text-omp-xxs text-(--omp-text-secondary)">
																	{entry.item.reason}
																</p>
															)}
															{safeActionUrl && (
																<div>
																	<button
																		type="button"
																		title={safeActionUrl}
																		data-waiting-open-url={entry.id}
																		onClick={() => openExternalUrl(safeActionUrl)}
																		className="inline-flex items-center gap-1.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-bg-elevated) px-2 py-1 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:border-(--omp-accent)/50 hover:bg-(--omp-selected-bg)"
																	>
																		<ExternalLink size={11} className="shrink-0" />
																		<span>{t("bots.inlineHumanRequest.openLink")}</span>
																	</button>
																</div>
															)}
															<input
																type={isSecret ? "password" : "text"}
																autoComplete="off"
																spellCheck={isSecret ? false : undefined}
																value={val}
																disabled={busy || !hasKey}
																placeholder={
																	isSecret
																		? t("bots.inlineHumanRequest.secretPlaceholder", {
																				keyName:
																					entry.item.secretKeyName?.trim() ||
																					t("bots.inlineHumanRequest.secretLabel"),
																			})
																		: t("bots.inlineHumanRequest.notePlaceholder")
																}
																data-waiting-input={entry.id}
																onChange={ev => {
																	const v = ev.target.value;
																	if (isSecret) {
																		setSecretById(prev => ({ ...prev, [entry.id]: v }));
																	} else {
																		setDraftById(prev => ({ ...prev, [entry.id]: v }));
																	}
																}}
																onKeyDown={ev => {
																	if (
																		ev.key === "Enter" &&
																		!isImeKeyEvent(ev.nativeEvent) &&
																		canSubmit
																	) {
																		ev.preventDefault();
																		void runEntryAction(entry.id, async () => {
																			await fulfillHumanRequest(
																				entry.item.id,
																				isSecret
																					? { secretValue: val.trim() }
																					: val.trim()
																						? { note: val.trim() }
																						: {},
																			);
																		});
																	}
																}}
																className="h-7 w-full rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xxs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
															/>
															{isSecret && !hasKey && (
																<div
																	role="alert"
																	data-waiting-missing-secret-key={entry.id}
																	className="flex items-start gap-1.5 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-1.5 text-omp-xxs text-(--omp-text)"
																>
																	<AlertTriangle
																		size={12}
																		className="mt-0.5 shrink-0 text-(--omp-warning)"
																	/>
																	<span className="leading-snug">
																		{t("bots.inlineHumanRequest.missingSecretKey")}
																	</span>
																</div>
															)}
															<div className="flex justify-end gap-1.5">
																<Button
																	size="sm"
																	variant="ghost"
																	disabled={busy}
																	data-waiting-deny={entry.id}
																	onClick={() =>
																		void runEntryAction(entry.id, async () => {
																			await declineHumanRequest(
																				entry.item.id,
																				isSecret ? undefined : val.trim() || undefined,
																			);
																		})
																	}
																>
																	{t("bots.inlineHumanRequest.decline")}
																</Button>
																<Button
																	size="sm"
																	variant="primary"
																	disabled={!canSubmit}
																	data-waiting-allow={entry.id}
																	onClick={() =>
																		void runEntryAction(entry.id, async () => {
																			await fulfillHumanRequest(
																				entry.item.id,
																				isSecret
																					? { secretValue: val.trim() }
																					: val.trim()
																						? { note: val.trim() }
																						: {},
																			);
																		})
																	}
																>
																	{isSecret ? (
																		<Lock size={11} className="mr-1" />
																	) : (
																		<Check size={11} className="mr-1" />
																	)}
																	{isSecret
																		? t("bots.inlineHumanRequest.saveSecretAndContinue")
																		: t("bots.inlineHumanRequest.doneContinue")}
																</Button>
															</div>
														</>
													);
												})()}

											{entry.kind === "proposal" && (
												<>
													{entry.item.prompt && (
														<p className="line-clamp-3 whitespace-pre-wrap text-omp-xxs text-(--omp-text-secondary)">
															{entry.item.prompt}
														</p>
													)}
													<div className="flex justify-end gap-1.5">
														<Button
															size="sm"
															variant="ghost"
															disabled={busy}
															data-waiting-deny={entry.id}
															onClick={() =>
																void runEntryAction(entry.id, async () => {
																	await resolveRoutineProposal(entry.item.id, false);
																})
															}
														>
															{t("common.cancel")}
														</Button>
														<Button
															size="sm"
															variant="primary"
															disabled={busy}
															data-waiting-allow={entry.id}
															onClick={() =>
																void runEntryAction(entry.id, async () => {
																	await resolveRoutineProposal(entry.item.id, true);
																})
															}
														>
															<Check size={11} className="mr-1" />
															{t("common.confirm")}
														</Button>
													</div>
												</>
											)}

											{entry.kind === "delegation_ask" &&
												(() => {
													const answer = draftById[entry.id] ?? "";
													const questionText = entry.item.result?.trim() || entry.item.goal;
													const formattedWorkRef = entry.item.workRef.startsWith("#")
														? entry.item.workRef
														: `#${entry.item.workRef}`;
													const workerName =
														botById.get(entry.item.toBotId)?.name ??
														entry.item.toBotName ??
														entry.item.toBotId;
													const submitAnswer = () =>
														void runEntryAction(entry.id, async () => {
															const res = await answerDelegation(entry.item.workRef, answer.trim());
															if (!res.ok) {
																throw new Error(res.error || t("bots.error.generic"));
															}
														});
													return (
														<>
															<div
																data-waiting-delegation-meta={entry.id}
																className="flex flex-wrap items-center gap-1.5 text-omp-xxs text-(--omp-muted)"
															>
																<span className="font-mono font-semibold text-(--omp-accent)">
																	{formattedWorkRef}
																</span>
																<span>·</span>
																<span className="truncate font-medium text-(--omp-text-secondary)">
																	{workerName}
																</span>
															</div>
															{questionText && (
																<p
																	data-waiting-delegation-question={entry.id}
																	className="whitespace-pre-wrap break-words text-omp-xxs text-(--omp-text-secondary)"
																>
																	{questionText}
																</p>
															)}
															<input
																type="text"
																value={answer}
																disabled={busy}
																placeholder={t("bots.waitingInbox.replyPlaceholder")}
																data-waiting-input={entry.id}
																onChange={ev =>
																	setDraftById(prev => ({ ...prev, [entry.id]: ev.target.value }))
																}
																onKeyDown={ev => {
																	if (
																		ev.key === "Enter" &&
																		!isImeKeyEvent(ev.nativeEvent) &&
																		!busy &&
																		answer.trim()
																	) {
																		ev.preventDefault();
																		submitAnswer();
																	}
																}}
																className="h-7 w-full rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xxs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
															/>
															<div className="flex justify-end">
																<Button
																	size="sm"
																	variant="primary"
																	disabled={busy || !answer.trim()}
																	data-waiting-allow={entry.id}
																	onClick={submitAnswer}
																>
																	<Check size={11} className="mr-1" />
																	{t("bots.send")}
																</Button>
															</div>
														</>
													);
												})()}

											{err && (
												<BotActionError
													message={err}
													onDismiss={() =>
														setErrorById(prev => {
															const next = { ...prev };
															delete next[entry.id];
															return next;
														})
													}
												/>
											)}
										</div>
									)}
								</div>
							);
						})}

						{otherHostsWaiting.length > 0 && (
							<div
								data-waiting-other-hosts=""
								className="mt-1 space-y-1 border-t border-(--omp-border-muted) pt-2"
							>
								<div className="px-1 text-omp-xxs font-medium text-(--omp-muted)">
									{t("bots.waitingInbox.otherHosts")}
								</div>
								{otherHostsWaiting.map(host => (
									<button
										key={host.hostKey}
										type="button"
										data-waiting-host-jump={host.hostKey}
										onClick={() => {
											close();
											onSelectHost?.(host.hostKey);
										}}
										className="flex w-full items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2.5 py-1.5 text-left text-omp-xs hover:bg-(--omp-selected-bg)"
									>
										<span className="flex min-w-0 items-center gap-1.5">
											<Server size={12} className="shrink-0 text-(--omp-warning)" />
											<span className="truncate font-medium text-(--omp-text)">{host.displayName}</span>
										</span>
										<span className="inline-flex shrink-0 items-center gap-1 text-omp-xxs font-semibold tabular-nums text-(--omp-warning)">
											<span>{host.count}</span>
											<ArrowUpRight size={11} />
										</span>
									</button>
								))}
							</div>
						)}
					</div>
				</div>
			)}

			<BotBriefingArchiveModal
				open={workspaceActive && archiveOpen}
				onClose={() => setArchiveOpen(false)}
				onSelectBot={targetBotId => onSelectTarget({ kind: "bot", id: targetBotId })}
			/>
		</div>
	);
}
