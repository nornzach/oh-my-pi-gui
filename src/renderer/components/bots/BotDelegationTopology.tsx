import {
	ArrowUp,
	ArrowUpRight,
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Clock,
	GitBranch,
	HelpCircle,
	Loader2,
	Lock,
	Network,
	PanelRightOpen,
	RotateCcw,
	ShieldAlert,
	Square,
	X,
	XCircle,
} from "lucide-react";
import { type FormEvent, type KeyboardEvent, memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type {
	BotApproval,
	BotDelegation,
	BotDelegationDisplayMode,
	BotProfile,
	BotResourceLockWaitInfo,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { BotAvatar } from "./avatar/BotAvatar";
import { formatDelegationSummary } from "./delegation-format";

const EMPTY_DELEGATIONS: BotDelegation[] = [];

function isDelegationLive(state: BotDelegation["state"]): boolean {
	return state === "running" || state === "queued" || state === "waiting";
}

function edgeColorVar(state: BotDelegation["state"]): string {
	switch (state) {
		case "done":
			return "var(--omp-success)";
		case "failed":
			return "var(--omp-error)";
		case "waiting":
			return "var(--omp-warning)";
		case "running":
			return "var(--omp-accent)";
		default:
			return "var(--omp-border)";
	}
}

function StateGlyph({ state, size = 12 }: { state: BotDelegation["state"]; size?: number }) {
	switch (state) {
		case "running":
			return <Loader2 size={size} className="shrink-0 animate-spin text-(--omp-accent)" />;
		case "queued":
			return <Clock size={size} className="shrink-0 text-(--omp-muted)" />;
		case "waiting":
			return <HelpCircle size={size} className="shrink-0 text-(--omp-warning)" />;
		case "done":
			return <CheckCircle2 size={size} className="shrink-0 text-(--omp-success)" />;
		case "failed":
			return <XCircle size={size} className="shrink-0 text-(--omp-error)" />;
		case "cancelled":
			return <XCircle size={size} className="shrink-0 text-(--omp-muted)" />;
	}
}

function LiveToolBadge({ botId }: { botId: string }) {
	const phrase = useBotHostStore(s => s.workingPhrases[botId]);
	if (!phrase) return null;
	return (
		<span className="max-w-[160px] truncate rounded-full bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs text-(--omp-accent)">
			{phrase}
		</span>
	);
}

function LiveLockBadge({ botId }: { botId: string }) {
	const t = useT();
	const lock = useBotHostStore(s => {
		const run = s.runs.find(
			r => r.botId === botId && (r.state === "running" || r.state === "queued") && Boolean(r.waitingOnResource),
		);
		return run?.waitingOnResource ?? null;
	});
	if (!lock) return null;
	const label = t(lock.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace", {
		holder: lock.holderBotName,
	});
	return (
		<span
			data-resource-lock-wait={lock.kind}
			title={lock.target ? `${label} (${lock.target})` : label}
			className="inline-flex max-w-[190px] items-center gap-1 truncate rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-1.5 py-px text-omp-xxs font-medium text-(--omp-warning)"
		>
			<Lock size={9} className="shrink-0" />
			<span className="truncate">{label}</span>
		</span>
	);
}

function truncateDisplayWidth(text: string, maxUnits: number): string {
	let units = 0;
	let out = "";
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		const isWide =
			(cp >= 0x1100 && cp <= 0x11ff) ||
			(cp >= 0x2e80 && cp <= 0xa4cf) ||
			(cp >= 0xac00 && cp <= 0xd7af) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe10 && cp <= 0xfe6f) ||
			(cp >= 0xff00 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			cp >= 0x20000;
		const w = isWide ? 2 : 1;
		if (units + w > maxUnits) {
			return `${out}…`;
		}
		units += w;
		out += ch;
	}
	return out;
}

interface TreeNode {
	delegation: BotDelegation;
	children: TreeNode[];
}

function buildDelegationForest(delegations: readonly BotDelegation[]): TreeNode[] {
	const byId = new Map<string, TreeNode>();
	const firstByRef = new Map<string, TreeNode>();
	for (const d of delegations) {
		const node: TreeNode = { delegation: d, children: [] };
		byId.set(d.id, node);
		if (!firstByRef.has(d.workRef)) {
			firstByRef.set(d.workRef, node);
		}
	}
	const parentOf = new Map<string, TreeNode>();
	for (const d of delegations) {
		const node = byId.get(d.id)!;
		const parent = d.parentWorkRef ? firstByRef.get(d.parentWorkRef) : undefined;
		if (!parent || parent === node) continue;
		// Walk existing parent chain to guarantee acyclicity before attaching.
		let cursor: TreeNode | undefined = parent;
		let createsCycle = false;
		const seen = new Set<string>([node.delegation.id]);
		while (cursor) {
			if (seen.has(cursor.delegation.id)) {
				createsCycle = true;
				break;
			}
			seen.add(cursor.delegation.id);
			cursor = parentOf.get(cursor.delegation.id);
		}
		if (!createsCycle) {
			parentOf.set(node.delegation.id, parent);
			parent.children.push(node);
		}
	}
	const roots: TreeNode[] = [];
	for (const d of delegations) {
		if (!parentOf.has(d.id)) {
			roots.push(byId.get(d.id)!);
		}
	}
	return roots;
}

export interface DelegationChainCardProps {
	delegations: readonly BotDelegation[];
	botsById: ReadonlyMap<string, BotProfile>;
	mode: BotDelegationDisplayMode;
	approvals: readonly BotApproval[];
	onResolveApproval?: (approvalId: string, approved: boolean, choice?: string) => void | Promise<void>;
	onAnswerDelegation?: (workRef: string, answer: string) => void | { ok: boolean; error?: string } | Promise<unknown>;
	onCancelDelegation?: (workRef: string) => void | Promise<unknown>;
	onCancelDelegations?: (workRefs: string[]) => void | Promise<unknown>;
	onRetryDelegation?: (workRef: string) => void | Promise<unknown>;
	onSelectBot?: (botId: string) => void;
	onInspectTeammate?: (botId: string) => void;
}

function InlineAskBackInput({
	delegation,
	toBotName,
	onAnswerDelegation,
}: {
	delegation: BotDelegation;
	toBotName: string;
	onAnswerDelegation: (workRef: string, answer: string) => void | { ok: boolean; error?: string } | Promise<unknown>;
}) {
	const t = useT();
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const [error, setError] = useState<string | null>(null);
	const workRefRef = useRef(delegation.workRef);
	const mountedRef = useRef(true);
	workRefRef.current = delegation.workRef;

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset ask-back state when switching delegation target
	useEffect(() => {
		busyRef.current = false;
		setDraft("");
		setBusy(false);
		setError(null);
	}, [delegation.id, delegation.workRef]);

	const submit = (event: FormEvent) => {
		event.preventDefault();
		const text = draft.trim();
		if (!text || busy || busyRef.current) return;
		const targetWorkRef = delegation.workRef;
		busyRef.current = true;
		setBusy(true);
		setError(null);
		void Promise.resolve()
			.then(() => onAnswerDelegation(targetWorkRef, text))
			.then(res => {
				if (!mountedRef.current || workRefRef.current !== targetWorkRef) return;
				if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
					const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
					setError(typeof rawErr === "string" && rawErr ? rawErr : t("bots.error.generic"));
					return;
				}
				setDraft("");
			})
			.catch(err => {
				if (!mountedRef.current || workRefRef.current !== targetWorkRef) return;
				setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (workRefRef.current === targetWorkRef) {
					busyRef.current = false;
					if (mountedRef.current) setBusy(false);
				}
			});
	};

	return (
		<form
			data-bot-ask-back={delegation.workRef}
			onSubmit={submit}
			className="mt-1.5 flex w-full flex-col gap-1.5 rounded-xl border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-2 text-omp-xxs"
		>
			<div className="flex items-start gap-1.5 text-(--omp-text)">
				<HelpCircle size={12} className="mt-0.5 shrink-0 text-(--omp-warning)" />
				<span className="min-w-0 flex-1 whitespace-pre-wrap break-words font-medium">
					{delegation.result || t("bots.delegation.waitingQuestionFallback")}
				</span>
			</div>
			<div className="flex items-center gap-1.5">
				<input
					type="text"
					aria-label={t("bots.delegation.answerPlaceholder", { name: toBotName })}
					value={draft}
					disabled={busy}
					onChange={e => {
						setDraft(e.target.value);
						if (error) setError(null);
					}}
					onKeyDown={e => {
						if (e.key === "Enter" && isImeKeyEvent(e.nativeEvent)) {
							e.preventDefault();
						}
					}}
					placeholder={t("bots.delegation.answerPlaceholder", { name: toBotName })}
					className="h-7 min-w-0 flex-1 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-accent) focus:outline-none focus:ring-2 focus:ring-(--omp-accent)/25"
				/>
				<button
					type="submit"
					disabled={!draft.trim() || busy}
					className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-(--omp-accent) px-2.5 text-omp-xxs font-medium text-(--omp-bg-primary) transition-[filter,opacity] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
				>
					<ArrowUp size={11} />
					<span>{t("bots.delegation.answerSend")}</span>
				</button>
			</div>
			{error && (
				<div data-bot-ask-error="" className="text-omp-xxs text-(--omp-error)">
					{error}
				</div>
			)}
		</form>
	);
}

function InlineApprovalStrip({
	approval,
	onResolveApproval,
}: {
	approval: BotApproval;
	onResolveApproval: (approvalId: string, approved: boolean, choice?: string) => void | Promise<void>;
}) {
	const t = useT();
	const [busyId, setBusyId] = useState<string | null>(null);
	const busyIdRef = useRef<string | null>(null);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (busyIdRef.current && busyIdRef.current !== approval.id) {
			busyIdRef.current = null;
		}
		setBusyId(prev => (prev && prev !== approval.id ? null : prev));
	}, [approval.id]);

	const busy = busyId === approval.id;
	const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
		approval.options,
		t("bots.allow"),
		t("bots.deny"),
	);
	const trigger = (approved: boolean, choice?: string) => {
		const targetId = approval.id;
		if (busy || busyIdRef.current === targetId) return;
		busyIdRef.current = targetId;
		setBusyId(targetId);
		void Promise.resolve()
			.then(() => onResolveApproval(targetId, approved, choice))
			.catch(() => undefined)
			.finally(() => {
				if (busyIdRef.current === targetId) busyIdRef.current = null;
				if (mountedRef.current) setBusyId(cur => (cur === targetId ? null : cur));
			});
	};
	return (
		<div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs">
			<div className="flex min-w-0 flex-1 items-center gap-1.5">
				<ShieldAlert size={12} className="shrink-0 text-(--omp-warning)" />
				<span className="truncate font-medium text-(--omp-text)">{approval.title}</span>
			</div>
			<div className="flex shrink-0 flex-wrap items-center gap-1">
				<button
					type="button"
					disabled={busy}
					onClick={() => trigger(false, hasExplicitOptions ? denyLabel : undefined)}
					className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-0.5 font-medium text-(--omp-text) hover:bg-(--omp-selected-bg) disabled:opacity-50"
				>
					<X size={10} />
					{denyLabel}
				</button>
				{allowOptions.map((option, idx) => (
					<button
						key={option}
						type="button"
						disabled={busy}
						onClick={() => trigger(true, hasExplicitOptions ? option : undefined)}
						className={cx(
							"inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 font-medium disabled:opacity-50",
							idx === 0
								? "bg-(--omp-accent) text-(--omp-bg-primary) hover:brightness-110"
								: "border border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-text) hover:bg-(--omp-selected-bg)",
						)}
					>
						{idx === 0 && <Check size={10} />}
						{option}
					</button>
				))}
			</div>
		</div>
	);
}

/**
 * In-conversation animated Delegation Chain & Mini-Topology card.
 * Groups parallel and multi-hop delegations spawned from a turn into a single kinetic visual flow,
 * keeping chat clean while revealing live progress, tool pulse, inline approvals, and ask_back replies.
 */
export const DelegationChainCard = memo(function DelegationChainCard({
	delegations,
	botsById,
	mode,
	approvals,
	onResolveApproval,
	onAnswerDelegation,
	onCancelDelegation,
	onCancelDelegations,
	onRetryDelegation,
	onSelectBot,
	onInspectTeammate,
}: DelegationChainCardProps) {
	const t = useT();
	const storeCancelDelegation = useBotHostStore(s => s.cancelDelegation);
	const storeCancelDelegations = useBotHostStore(s => s.cancelDelegations);
	const storeRetryDelegation = useBotHostStore(s => s.retryDelegation);
	const liveWorkRefs = useMemo(
		() => delegations.filter(d => isDelegationLive(d.state)).map(d => d.workRef),
		[delegations],
	);
	const hasLive = liveWorkRefs.length > 0;
	const hasWaiting = delegations.some(d => d.state === "waiting");
	const [expanded, setExpanded] = useState(mode === "detailed" || hasLive || hasWaiting);
	const [stoppingAll, setStoppingAll] = useState(false);
	const stoppingAllRef = useRef(false);
	const [cancellingRefs, setCancellingRefs] = useState<Record<string, boolean>>({});
	const cancellingRefsRef = useRef<Set<string>>(new Set());
	const [retryingRefs, setRetryingRefs] = useState<Record<string, boolean>>({});
	const retryingRefsRef = useRef<Set<string>>(new Set());
	const [actionErrorsByRef, setActionErrorsByRef] = useState<Record<string, string>>({});
	const [chainActionError, setChainActionError] = useState<string | null>(null);
	const mountedRef = useRef(true);
	const prevAttentionRef = useRef(hasLive || hasWaiting);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		const attention = hasLive || hasWaiting;
		if (attention && !prevAttentionRef.current) {
			setExpanded(true);
		}
		prevAttentionRef.current = attention;
	}, [hasLive, hasWaiting]);

	const failedWorkRefs = useMemo(
		() => delegations.filter(d => d.state === "failed").map(d => d.workRef),
		[delegations],
	);
	const externalReplacements = useBotHostStore(
		useShallow(s => {
			if (failedWorkRefs.length === 0) return EMPTY_DELEGATIONS;
			const set = new Set(failedWorkRefs);
			const matches = s.delegations.filter(d => Boolean(d.supersedesWorkRef && set.has(d.supersedesWorkRef)));
			return matches.length > 0 ? matches : EMPTY_DELEGATIONS;
		}),
	);
	const replacementByFailedRef = useMemo(() => {
		const map = new Map<string, BotDelegation>();
		for (const d of [...delegations, ...externalReplacements]) {
			if (!d.supersedesWorkRef) continue;
			const prev = map.get(d.supersedesWorkRef);
			if (!prev || d.createdAt >= prev.createdAt) {
				map.set(d.supersedesWorkRef, d);
			}
		}
		return map;
	}, [delegations, externalReplacements]);

	const forest = useMemo(() => buildDelegationForest(delegations), [delegations]);
	if (mode === "hidden" || delegations.length === 0) return null;

	const formatActionFailure = (raw: unknown): string => {
		const detail =
			raw instanceof Error
				? raw.message
				: typeof raw === "string" && raw.trim()
					? raw.trim()
					: t("bots.error.generic");
		return t("bots.delegation.actionFailed", { error: detail });
	};

	const setNodeActionError = (workRef: string, message: string) => {
		setActionErrorsByRef(prev => ({ ...prev, [workRef]: message }));
	};

	const clearNodeActionError = (workRef: string) => {
		setActionErrorsByRef(prev => {
			if (!(workRef in prev)) return prev;
			const next = { ...prev };
			delete next[workRef];
			return next;
		});
	};

	const handleCancelOne = (workRef: string) => {
		if (cancellingRefsRef.current.has(workRef)) return;
		cancellingRefsRef.current.add(workRef);
		setCancellingRefs(prev => ({ ...prev, [workRef]: true }));
		clearNodeActionError(workRef);
		const cancelFn = onCancelDelegation ?? storeCancelDelegation;
		void Promise.resolve()
			.then(() => cancelFn(workRef))
			.then(res => {
				if (!mountedRef.current) return;
				if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
					const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
					setNodeActionError(workRef, formatActionFailure(rawErr));
				}
			})
			.catch(err => {
				if (!mountedRef.current) return;
				setNodeActionError(workRef, formatActionFailure(err));
			})
			.finally(() => {
				cancellingRefsRef.current.delete(workRef);
				if (mountedRef.current) {
					setCancellingRefs(prev => {
						if (!(workRef in prev)) return prev;
						const next = { ...prev };
						delete next[workRef];
						return next;
					});
				}
			});
	};

	const handleRetryOne = (workRef: string) => {
		if (retryingRefsRef.current.has(workRef)) return;
		retryingRefsRef.current.add(workRef);
		setRetryingRefs(prev => ({ ...prev, [workRef]: true }));
		clearNodeActionError(workRef);
		const retryFn = onRetryDelegation ?? storeRetryDelegation;
		void Promise.resolve()
			.then(() => retryFn(workRef))
			.then(res => {
				if (!mountedRef.current) return;
				if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
					const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
					setNodeActionError(workRef, formatActionFailure(rawErr));
				}
			})
			.catch(err => {
				if (!mountedRef.current) return;
				setNodeActionError(workRef, formatActionFailure(err));
			})
			.finally(() => {
				retryingRefsRef.current.delete(workRef);
				if (mountedRef.current) {
					setRetryingRefs(prev => {
						if (!(workRef in prev)) return prev;
						const next = { ...prev };
						delete next[workRef];
						return next;
					});
				}
			});
	};

	const handleStopAll = () => {
		if (liveWorkRefs.length === 0 || stoppingAllRef.current) return;
		stoppingAllRef.current = true;
		setStoppingAll(true);
		setChainActionError(null);
		const cancelAllFn = onCancelDelegations ?? storeCancelDelegations;
		void Promise.resolve()
			.then(() => cancelAllFn(liveWorkRefs))
			.then(res => {
				if (!mountedRef.current) return;
				if (res && typeof res === "object") {
					if ("ok" in res && (res as { ok?: unknown }).ok === false) {
						const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
						setChainActionError(formatActionFailure(rawErr));
					} else if ("failed" in res && typeof (res as { failed?: unknown }).failed === "number") {
						const failed = (res as { failed: number }).failed;
						if (failed > 0) {
							const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
							setChainActionError(formatActionFailure(rawErr));
						}
					}
				}
			})
			.catch(err => {
				if (!mountedRef.current) return;
				setChainActionError(formatActionFailure(err));
			})
			.finally(() => {
				stoppingAllRef.current = false;
				if (mountedRef.current) setStoppingAll(false);
			});
	};

	const doneCount = delegations.filter(d => d.state === "done").length;
	const failedCount = delegations.filter(d => {
		if (d.state !== "failed") return false;
		const replacement = replacementByFailedRef.get(d.workRef);
		if (replacement && (replacement.state === "done" || isDelegationLive(replacement.state))) {
			return false;
		}
		return true;
	}).length;
	const supersededRecoveredCount = delegations.filter(d => {
		if (d.state !== "failed") return false;
		const replacement = replacementByFailedRef.get(d.workRef);
		return Boolean(replacement && replacement.state === "done");
	}).length;
	const rootDelegation = forest[0]?.delegation ?? delegations[0]!;
	const rootBot = botsById.get(rootDelegation.fromBotId);
	const rootFromName = rootBot?.name ?? rootDelegation.fromBotName ?? rootDelegation.fromBotId ?? "Bot";
	const showBody = expanded;
	const claimedApprovalIds = new Set<string>();

	const renderBranch = (node: TreeNode, depth: number, isLast: boolean, visited: Set<string>) => {
		const { delegation, children } = node;
		if (visited.has(delegation.id) || depth > 6) return null;
		const nextVisited = new Set(visited);
		nextVisited.add(delegation.id);
		const toBot = botsById.get(delegation.toBotId);
		const targetName = toBot?.name ?? delegation.toBotName ?? delegation.toBotId;
		const live = isDelegationLive(delegation.state);
		const replacement = delegation.state === "failed" ? replacementByFailedRef.get(delegation.workRef) : undefined;
		const isSuperseded = Boolean(replacement);
		const summary = formatDelegationSummary(delegation, t);
		const pendingApproval = live
			? approvals.find(a => a.state === "pending" && a.botId === delegation.toBotId && !claimedApprovalIds.has(a.id))
			: undefined;
		if (pendingApproval) claimedApprovalIds.add(pendingApproval.id);
		const indentClass = depth === 0 ? "" : depth === 1 ? "ml-4" : "ml-5";
		const elbowStroke = isSuperseded ? "var(--omp-border)" : edgeColorVar(delegation.state);

		return (
			<div key={delegation.id} className={cx("relative", indentClass)}>
				{!isLast && (
					<span
						aria-hidden="true"
						className="pointer-events-none absolute top-0.5 bottom-[-8px] left-[3.25px] w-[1.75px] bg-(--omp-border)"
					/>
				)}
				<div className="flex items-start gap-2">
					{/* Animated SVG branch elbow */}
					<svg
						aria-hidden="true"
						width="18"
						height="28"
						viewBox="0 0 18 28"
						className="mt-0.5 shrink-0 overflow-visible"
					>
						<path
							d="M 4 0 V 14 Q 4 18 8 18 H 17"
							fill="none"
							stroke={elbowStroke}
							strokeWidth="1.75"
							strokeLinecap="round"
							className={cx(live && "omp-bot-flow-edge-live")}
						/>
						<circle cx="16.5" cy="18" r="2.2" fill={elbowStroke} />
					</svg>

					<div
						data-bot-delegation={delegation.workRef}
						data-state={delegation.state}
						data-delegation-superseded={replacement?.workRef ?? undefined}
						className={cx(
							"omp-bot-surface-subtle min-w-0 flex-1 rounded-xl px-2.5 py-2 transition-colors",
							delegation.state === "running" && "border border-(--omp-accent)/30",
							delegation.state === "waiting" && "border border-(--omp-warning)/40",
							isSuperseded && "opacity-65",
						)}
					>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex min-w-0 items-center gap-2">
								<div className={cx("inline-flex shrink-0 rounded-full", live && "omp-bot-node-live")}>
									<BotAvatar
										botId={toBot?.id ?? delegation.toBotId}
										color={toBot?.avatarColor}
										interactive={false}
										shape={toBot?.avatarShape}
										size={22}
										state={
											delegation.state === "running"
												? "working"
												: delegation.state === "waiting"
													? "waiting"
													: delegation.state === "failed" && !isSuperseded
														? "error"
														: "done"
										}
										still={!live}
									/>
								</div>
								<span
									className={cx(
										"font-mono text-omp-xxs font-semibold",
										isSuperseded ? "text-(--omp-dim) line-through" : "text-(--omp-accent)",
									)}
								>
									#{delegation.workRef}
								</span>
								{onSelectBot && toBot ? (
									<button
										type="button"
										onClick={() => onSelectBot(toBot.id)}
										className="inline-flex min-w-0 items-center gap-0.5 truncate text-omp-xs font-semibold text-(--omp-text) hover:text-(--omp-accent)"
									>
										<span className="truncate">{targetName}</span>
										<ArrowUpRight size={11} className="shrink-0 text-(--omp-muted)" />
									</button>
								) : (
									<span className="truncate text-omp-xs font-semibold text-(--omp-text)">{targetName}</span>
								)}
								{onInspectTeammate && toBot && (
									<button
										type="button"
										data-bot-inspect-teammate={toBot.id}
										onClick={() => onInspectTeammate(toBot.id)}
										title={t("bots.teammate.watchInSplit", { name: toBot.name })}
										className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted) hover:border-(--omp-accent)/40 hover:text-(--omp-accent)"
									>
										<PanelRightOpen size={10} />
										<span className="hidden sm:inline">{t("bots.teammate.splitShort")}</span>
									</button>
								)}
								{delegation.state === "running" && <LiveToolBadge botId={delegation.toBotId} />}
								{live && <LiveLockBadge botId={delegation.toBotId} />}
							</div>
							<div className="flex shrink-0 items-center gap-1.5 text-omp-xxs">
								{live && (
									<button
										type="button"
										disabled={Boolean(cancellingRefs[delegation.workRef]) || stoppingAll}
										data-bot-delegation-cancel={delegation.workRef}
										onClick={() => handleCancelOne(delegation.workRef)}
										title={t("bots.delegation.cancel")}
										className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-error)/35 bg-(--omp-error-dim)/60 px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-error) transition-colors hover:bg-(--omp-error-dim) disabled:cursor-not-allowed disabled:opacity-45"
									>
										<Square size={8} className="fill-current" />
										<span>{t("bots.delegation.cancel")}</span>
									</button>
								)}
								{(delegation.state === "failed" || delegation.state === "cancelled") && !isSuperseded && (
									<button
										type="button"
										disabled={Boolean(retryingRefs[delegation.workRef])}
										data-bot-delegation-retry={delegation.workRef}
										onClick={() => handleRetryOne(delegation.workRef)}
										title={t("bots.delegation.retry")}
										className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-accent)/35 bg-(--omp-accent-dim)/60 px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:bg-(--omp-accent-dim) disabled:cursor-not-allowed disabled:opacity-45"
									>
										<RotateCcw
											size={9}
											className={cx(Boolean(retryingRefs[delegation.workRef]) && "animate-spin")}
										/>
										<span>
											{retryingRefs[delegation.workRef]
												? t("bots.delegation.retrying")
												: t("bots.delegation.retry")}
										</span>
									</button>
								)}
								{isSuperseded && replacement ? (
									<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-selected-bg) px-1.5 py-px font-mono text-omp-xxs text-(--omp-dim)">
										<XCircle size={11} className="shrink-0 text-(--omp-dim)" />
										{t("bots.delegation.retriedAs", { ref: replacement.workRef })}
									</span>
								) : (
									<>
										<StateGlyph state={delegation.state} size={12} />
										<span className="text-(--omp-muted)">
											{t(`bots.delegation.${delegation.state}` as Parameters<typeof t>[0])}
										</span>
									</>
								)}
							</div>
						</div>

						<div className="mt-1 line-clamp-2 text-omp-xs text-(--omp-text-secondary)">
							{mode === "detailed" ? delegation.goal : summary}
						</div>

						{mode === "detailed" && delegation.result && delegation.state !== "waiting" && (
							<div className="mt-1.5 line-clamp-3 rounded-lg border border-(--omp-border-muted)/60 bg-(--omp-input-bg) px-2 py-1 text-omp-xxs text-(--omp-muted)">
								{delegation.result}
							</div>
						)}

						{actionErrorsByRef[delegation.workRef] && (
							<div
								role="alert"
								data-bot-delegation-action-error={delegation.workRef}
								className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-(--omp-error)/30 bg-(--omp-error-dim) px-2 py-1 text-omp-xxs text-(--omp-error)"
							>
								<span className="min-w-0 flex-1 break-words">{actionErrorsByRef[delegation.workRef]}</span>
								<button
									type="button"
									onClick={() => clearNodeActionError(delegation.workRef)}
									aria-label={t("common.close")}
									className="shrink-0 rounded p-0.5 hover:bg-(--omp-error)/15"
								>
									<X size={10} />
								</button>
							</div>
						)}

						{delegation.state === "waiting" && onAnswerDelegation && (
							<InlineAskBackInput
								key={delegation.id}
								delegation={delegation}
								toBotName={targetName}
								onAnswerDelegation={onAnswerDelegation}
							/>
						)}

						{pendingApproval && onResolveApproval && (
							<InlineApprovalStrip
								key={pendingApproval.id}
								approval={pendingApproval}
								onResolveApproval={onResolveApproval}
							/>
						)}
					</div>
				</div>

				{children.length > 0 && (
					<div className="mt-1.5 space-y-1.5">
						{children.map((child, idx) =>
							renderBranch(child, depth + 1, idx === children.length - 1, nextVisited),
						)}
					</div>
				)}
			</div>
		);
	};

	const allEffectivelyDone =
		failedCount === 0 && !hasLive && doneCount + supersededRecoveredCount === delegations.length;

	return (
		<div
			data-bot-delegation-chain=""
			data-live={hasLive ? "true" : "false"}
			className="omp-bot-card flex flex-wrap items-center gap-x-1.5 gap-y-2 px-3 py-2.5"
		>
			<button
				type="button"
				aria-expanded={showBody}
				onClick={() => setExpanded(prev => !prev)}
				className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
			>
				<div className="flex min-w-0 items-center gap-2">
					<span className="text-(--omp-muted)">
						{showBody ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
					</span>
					{rootBot && (
						<BotAvatar
							botId={rootBot.id}
							color={rootBot.avatarColor}
							interactive={false}
							shape={rootBot.avatarShape}
							size={20}
							state={hasLive ? "working" : "done"}
							still={!hasLive}
						/>
					)}
					<GitBranch size={12} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate text-omp-xs font-semibold text-(--omp-text)">
						{t("bots.topology.chainTitle", {
							from: rootFromName,
							count: delegations.length,
						})}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-1.5 text-omp-xxs">
					{hasLive && (
						<span className="inline-flex items-center gap-1 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 font-medium text-(--omp-accent)">
							<Loader2 size={10} className="animate-spin" />
							{t("bots.topology.live")}
						</span>
					)}
					<span
						className={cx(
							"rounded-full px-2 py-0.5 font-mono tabular-nums",
							failedCount > 0
								? "bg-(--omp-error-dim) text-(--omp-error)"
								: allEffectivelyDone
									? "bg-(--omp-success-dim) text-(--omp-success)"
									: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{doneCount}/{delegations.length}
					</span>
				</div>
			</button>
			{hasLive && (
				<button
					type="button"
					disabled={stoppingAll}
					data-bot-delegation-stop-all=""
					onClick={handleStopAll}
					className="inline-flex shrink-0 items-center gap-1 rounded-full border border-(--omp-error)/35 bg-(--omp-error-dim)/70 px-2 py-0.5 text-omp-xxs font-medium text-(--omp-error) transition-colors hover:bg-(--omp-error-dim) disabled:cursor-not-allowed disabled:opacity-45"
				>
					<Square size={8} className="fill-current" />
					{t("bots.delegation.stopAll", { count: liveWorkRefs.length })}
				</button>
			)}

			{chainActionError && (
				<div
					role="alert"
					data-bot-delegation-chain-error=""
					className="flex w-full items-center justify-between gap-2 rounded-lg border border-(--omp-error)/30 bg-(--omp-error-dim) px-2.5 py-1 text-omp-xxs text-(--omp-error)"
				>
					<span className="min-w-0 flex-1 break-words">{chainActionError}</span>
					<button
						type="button"
						onClick={() => setChainActionError(null)}
						aria-label={t("common.close")}
						className="shrink-0 rounded p-0.5 hover:bg-(--omp-error)/15"
					>
						<X size={10} />
					</button>
				</div>
			)}

			{showBody && (
				<div className="flex w-full basis-full flex-col gap-1.5 pl-1">
					{forest.map((root, idx) => renderBranch(root, 0, idx === forest.length - 1, new Set()))}
				</div>
			)}
		</div>
	);
});

export interface BotTeamTopologyGraphProps {
	delegations: readonly BotDelegation[];
	bots: readonly BotProfile[];
	onSelectBot?: (botId: string) => void;
}

/**
 * Interactive SVG + layered DAG Topology Canvas for BotActivityPanel.
 * Visualizes multi-bot delegation flow (depth columns, animated Bezier links, live pulsing nodes).
 */
export const BotTeamTopologyGraph = memo(function BotTeamTopologyGraph({
	delegations,
	bots,
	onSelectBot,
}: BotTeamTopologyGraphProps) {
	const t = useT();
	const svgUid = useId().replace(/:/g, "");
	const [selectedBotId, setSelectedBotId] = useState<string | null>(null);

	const recentDelegations = useMemo(() => delegations.slice(0, 40), [delegations]);
	const botsById = useMemo(() => new Map(bots.map(b => [b.id, b])), [bots]);
	const lockedRuns = useBotHostStore(
		useShallow(s =>
			s.runs.filter(r => (r.state === "running" || r.state === "queued") && Boolean(r.waitingOnResource)),
		),
	);
	const lockByBotId = useMemo(() => {
		const map = new Map<string, BotResourceLockWaitInfo>();
		for (const run of lockedRuns) {
			if (run.waitingOnResource && !map.has(run.botId)) {
				map.set(run.botId, run.waitingOnResource);
			}
		}
		return map;
	}, [lockedRuns]);
	const fallbackNameById = useMemo(() => {
		const map = new Map<string, string>();
		for (const d of recentDelegations) {
			if (d.fromBotName && !map.has(d.fromBotId)) map.set(d.fromBotId, d.fromBotName);
			if (d.toBotName && !map.has(d.toBotId)) map.set(d.toBotId, d.toBotName);
		}
		return map;
	}, [recentDelegations]);

	const graph = useMemo(() => {
		if (recentDelegations.length === 0) return null;
		const nodeIds = new Set<string>();
		const incoming = new Map<string, Set<string>>();
		const outgoing = new Map<string, Set<string>>();
		for (const d of recentDelegations) {
			nodeIds.add(d.fromBotId);
			nodeIds.add(d.toBotId);
			if (!incoming.has(d.toBotId)) incoming.set(d.toBotId, new Set());
			incoming.get(d.toBotId)!.add(d.fromBotId);
			if (!outgoing.has(d.fromBotId)) outgoing.set(d.fromBotId, new Set());
			outgoing.get(d.fromBotId)!.add(d.toBotId);
		}

		// Assign columns via BFS from roots (Chief or zero-in-degree nodes)
		const depthById = new Map<string, number>();
		const roots = [...nodeIds].filter(id => {
			const bot = botsById.get(id);
			return bot?.isMain || (incoming.get(id)?.size ?? 0) === 0;
		});
		if (roots.length === 0) roots.push(recentDelegations[0]!.fromBotId);

		const queue: Array<{ id: string; depth: number }> = [];
		for (const id of roots) {
			depthById.set(id, 0);
			queue.push({ id, depth: 0 });
		}
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const nextId of outgoing.get(cur.id) ?? []) {
				const candidate = Math.min(3, cur.depth + 1);
				if (!depthById.has(nextId)) {
					depthById.set(nextId, candidate);
					queue.push({ id: nextId, depth: candidate });
				}
			}
		}
		for (const id of nodeIds) {
			if (!depthById.has(id)) depthById.set(id, 1);
		}

		const columns = new Map<number, string[]>();
		for (const [id, depth] of depthById) {
			const list = columns.get(depth) ?? [];
			list.push(id);
			columns.set(depth, list);
		}
		const colIndices = [...columns.keys()].sort((a, b) => a - b);

		// Deduplicate edges by (from, to) keeping most-active/latest delegation
		const edgeMap = new Map<string, { delegation: BotDelegation; count: number }>();
		for (const d of recentDelegations) {
			const key = `${d.fromBotId}->${d.toBotId}`;
			const prev = edgeMap.get(key);
			if (!prev) {
				edgeMap.set(key, { delegation: d, count: 1 });
			} else {
				const dLive = isDelegationLive(d.state);
				const prevLive = isDelegationLive(prev.delegation.state);
				const preferNew =
					(dLive && !prevLive) ||
					(dLive === prevLive &&
						(d.updatedAt || d.createdAt) > (prev.delegation.updatedAt || prev.delegation.createdAt));
				edgeMap.set(key, {
					delegation: preferNew ? d : prev.delegation,
					count: prev.count + 1,
				});
			}
		}
		const edges = [...edgeMap.values()];
		const edgeKeySet = new Set(edgeMap.keys());

		const pillHalfW = 48;
		const colWidth = 148;
		const rowHeight = 58;
		const padX = 20;
		const padTop = 24;
		const padBottom = 24;
		const hasRightmostSameCol = edges.some(
			({ delegation }) =>
				delegation.fromBotId !== delegation.toBotId &&
				depthById.get(delegation.fromBotId) === depthById.get(delegation.toBotId) &&
				depthById.get(delegation.fromBotId) === colIndices[colIndices.length - 1],
		);
		const extraRight = hasRightmostSameCol ? 48 : 0;
		const maxRows = Math.max(...[...columns.values()].map(c => c.length), 1);
		const width = Math.max(300, colIndices.length * colWidth + padX * 2 + extraRight);
		const height = Math.max(116, maxRows * rowHeight + padTop + padBottom);

		const positions = new Map<string, { x: number; y: number; col: number }>();
		const usableRight = width - extraRight;
		colIndices.forEach((colKey, colIdx) => {
			const list = columns.get(colKey) ?? [];
			const totalH = list.length * rowHeight;
			const startY = (height - totalH) / 2 + rowHeight / 2;
			const x =
				colIndices.length === 1
					? usableRight / 2
					: padX + pillHalfW + (colIdx * (usableRight - (padX + pillHalfW) * 2)) / (colIndices.length - 1);
			list.forEach((id, rowIdx) => {
				positions.set(id, { x, y: startY + rowIdx * rowHeight, col: colIdx });
			});
		});

		const liveNodes = new Set<string>();
		for (const d of recentDelegations) {
			if (isDelegationLive(d.state)) {
				liveNodes.add(d.fromBotId);
				liveNodes.add(d.toBotId);
			}
		}

		return { width, height, pillHalfW, positions, edges, edgeKeySet, liveNodes };
	}, [recentDelegations, botsById]);

	const lockedGraphBots = useMemo(() => {
		if (!graph) return [];
		const items: Array<{ botId: string; botName: string; lock: BotResourceLockWaitInfo }> = [];
		for (const botId of graph.positions.keys()) {
			const lock = lockByBotId.get(botId);
			if (!lock) continue;
			items.push({
				botId,
				botName: botsById.get(botId)?.name ?? fallbackNameById.get(botId) ?? botId,
				lock,
			});
		}
		return items;
	}, [graph, lockByBotId, botsById, fallbackNameById]);

	if (!graph) return null;

	const effectiveSelectedBotId = selectedBotId && graph.positions.has(selectedBotId) ? selectedBotId : null;
	const selectedBot = effectiveSelectedBotId ? botsById.get(effectiveSelectedBotId) : null;
	const pillClipId = `${svgUid}-pill-clip`;
	const markerStates: BotDelegation["state"][] = ["queued", "running", "waiting", "done", "failed", "cancelled"];

	const handleNodeKeyDown = (event: KeyboardEvent<SVGGElement>, id: string) => {
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			setSelectedBotId(prev => (prev === id ? null : id));
		} else if (event.key === "Escape" && effectiveSelectedBotId !== null) {
			event.preventDefault();
			setSelectedBotId(null);
		}
	};

	return (
		<div className="omp-bot-card p-3" data-bot-topology-graph="">
			<div className="mb-2 flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
					<Network size={13} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate">{t("bots.topology.title")}</span>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					{selectedBot && onSelectBot && (
						<button
							type="button"
							onClick={() => onSelectBot(selectedBot.id)}
							className="inline-flex items-center gap-0.5 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:brightness-110"
						>
							<span className="max-w-[96px] truncate">{selectedBot.name}</span>
							<ArrowUpRight size={10} className="shrink-0" />
						</button>
					)}
					<span className="text-omp-xxs tabular-nums text-(--omp-dim)">
						{t("bots.topology.edgeCount", { count: recentDelegations.length })}
					</span>
				</div>
			</div>

			<div className="omp-bot-surface-subtle relative overflow-x-auto rounded-xl p-1">
				<svg
					viewBox={`0 0 ${graph.width} ${graph.height}`}
					style={{ minWidth: `${graph.width}px` }}
					className="block h-auto w-full"
					role="img"
					aria-label={t("bots.topology.title")}
				>
					<defs>
						<clipPath id={pillClipId}>
							<rect x="-25" y="-12" width="66" height="24" />
						</clipPath>
						{markerStates.map(state => (
							<marker
								key={state}
								id={`${svgUid}-arrow-${state}`}
								viewBox="0 0 8 8"
								refX="6.5"
								refY="4"
								markerWidth="6"
								markerHeight="6"
								orient="auto"
							>
								<path d="M 0.5 1 L 7 4 L 0.5 7 z" fill={edgeColorVar(state)} />
							</marker>
						))}
					</defs>

					{graph.edges.map(({ delegation, count }) => {
						const from = graph.positions.get(delegation.fromBotId);
						const to = graph.positions.get(delegation.toBotId);
						if (!from || !to) return null;
						const live = isDelegationLive(delegation.state);
						const dimmed =
							effectiveSelectedBotId !== null &&
							delegation.fromBotId !== effectiveSelectedBotId &&
							delegation.toBotId !== effectiveSelectedBotId;
						const halfW = graph.pillHalfW;
						const isSelf = delegation.fromBotId === delegation.toBotId;
						const sameCol = !isSelf && Math.abs(to.x - from.x) < 4;
						const isReverse = !isSelf && !sameCol && to.x < from.x;
						const hasBidirectional =
							!isSelf && graph.edgeKeySet.has(`${delegation.toBotId}->${delegation.fromBotId}`);

						let dPath: string;
						let labelX: number;
						let labelY: number;

						if (isSelf) {
							dPath = `M ${from.x - 16} ${from.y - 14} C ${from.x - 24} ${from.y - 36}, ${from.x + 24} ${from.y - 36}, ${from.x + 16} ${from.y - 16}`;
							labelX = from.x;
							labelY = from.y - 30;
						} else if (sameCol) {
							const arcOut = hasBidirectional && from.y > to.y ? 44 : 30;
							const startX = from.x + halfW;
							const endX = to.x + halfW + 3;
							dPath = `M ${startX} ${from.y} C ${startX + arcOut} ${from.y}, ${endX + arcOut} ${to.y}, ${endX} ${to.y}`;
							labelX = startX + arcOut * 0.78;
							labelY = (from.y + to.y) / 2 + (hasBidirectional ? (from.y > to.y ? 9 : -9) : 0);
						} else if (isReverse) {
							const startX = from.x - halfW;
							const endX = to.x + halfW + 3;
							const span = Math.max(24, Math.abs(startX - endX) * 0.42);
							const bowY = hasBidirectional ? 18 : -16;
							dPath = `M ${startX} ${from.y} C ${startX - span} ${from.y + bowY}, ${endX + span} ${to.y + bowY}, ${endX} ${to.y}`;
							labelX = (startX + endX) / 2;
							labelY = (from.y + to.y) / 2 + bowY * 0.78;
						} else {
							const startX = from.x + halfW;
							const endX = to.x - halfW - 3;
							const span = Math.max(24, Math.abs(endX - startX) * 0.45);
							const bowY = hasBidirectional ? -16 : 0;
							dPath = `M ${startX} ${from.y} C ${startX + span} ${from.y + bowY}, ${endX - span} ${to.y + bowY}, ${endX} ${to.y}`;
							labelX = (startX + endX) / 2;
							labelY = (from.y + to.y) / 2 + (hasBidirectional ? bowY * 0.78 : -8);
						}

						const stroke = edgeColorVar(delegation.state);
						const labelText = `#${delegation.workRef}${count > 1 ? ` ×${count}` : ""}`;
						const labelW = Math.max(28, labelText.length * 5.8 + 8);
						return (
							<g key={`${delegation.fromBotId}-${delegation.toBotId}`} opacity={dimmed ? 0.22 : 1}>
								<path
									d={dPath}
									fill="none"
									stroke={stroke}
									strokeWidth={live ? 2.1 : 1.5}
									strokeLinecap="round"
									markerEnd={`url(#${svgUid}-arrow-${delegation.state})`}
									className={cx(live && "omp-bot-flow-edge-live")}
								/>
								<rect
									x={labelX - labelW / 2}
									y={labelY - 7}
									width={labelW}
									height={13}
									rx={4}
									fill="var(--omp-bg-elevated)"
									opacity="0.92"
								/>
								<text
									x={labelX}
									y={labelY + 2.5}
									textAnchor="middle"
									fill="var(--omp-muted)"
									fontSize="8.5"
									fontFamily="var(--font-mono)"
								>
									{labelText}
								</text>
							</g>
						);
					})}

					{[...graph.positions.entries()].map(([id, pos]) => {
						const bot = botsById.get(id);
						const name = bot?.name ?? fallbackNameById.get(id) ?? id;
						const displayLabel = truncateDisplayWidth(name, 11);
						const live = graph.liveNodes.has(id);
						const nodeLock = lockByBotId.get(id) ?? null;
						const nodeLockLabel = nodeLock
							? t(nodeLock.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace", {
									holder: nodeLock.holderBotName,
								})
							: null;
						const isSelected = effectiveSelectedBotId === id;
						return (
							<g
								key={id}
								role="button"
								tabIndex={0}
								aria-pressed={isSelected}
								aria-label={nodeLockLabel ? `${name} · ${nodeLockLabel}` : name}
								data-topology-node-lock={nodeLock?.kind ?? undefined}
								transform={`translate(${pos.x}, ${pos.y})`}
								onClick={() => setSelectedBotId(prev => (prev === id ? null : id))}
								onDoubleClick={() => {
									if (bot) onSelectBot?.(bot.id);
								}}
								onKeyDown={event => handleNodeKeyDown(event, id)}
								className="group cursor-pointer focus:outline-none"
							>
								<title>{nodeLockLabel ? `${name} · ${nodeLockLabel}` : name}</title>
								<rect
									x="-51"
									y="-17"
									width="102"
									height="34"
									rx="17"
									fill="none"
									stroke="var(--omp-accent)"
									strokeWidth="2"
									className="pointer-events-none opacity-0 transition-opacity group-focus-visible:opacity-100"
								/>
								{live && (
									<rect
										x="-51"
										y="-17"
										width="102"
										height="34"
										rx="17"
										fill="none"
										stroke={nodeLock ? "var(--omp-warning)" : "var(--omp-accent)"}
										strokeWidth="1.5"
										className="omp-bot-svg-halo-live"
									/>
								)}
								<rect
									x="-48"
									y="-14"
									width="96"
									height="28"
									rx="14"
									fill="var(--omp-bg-elevated)"
									stroke={
										nodeLock
											? "var(--omp-warning)"
											: isSelected || live
												? "var(--omp-accent)"
												: "var(--omp-border)"
									}
									strokeWidth={isSelected || nodeLock ? 1.8 : 1.1}
								/>
								<circle cx="-34" cy="0" r="5" fill={bot?.avatarColor || "var(--omp-accent)"} />
								<text
									x="-25"
									y="3.5"
									fill="var(--omp-text)"
									fontSize="10"
									fontWeight="600"
									clipPath={`url(#${pillClipId})`}
								>
									{displayLabel}
								</text>
								{nodeLock && (
									<g transform="translate(42, -11)">
										<circle r="6" fill="var(--omp-warning)" />
										<rect x="-2.6" y="-0.6" width="5.2" height="3.8" rx="0.8" fill="var(--omp-bg-primary)" />
										<path
											d="M -1.5 -0.6 V -2.1 A 1.5 1.5 0 0 1 1.5 -2.1 V -0.6"
											fill="none"
											stroke="var(--omp-bg-primary)"
											strokeWidth="1.1"
										/>
									</g>
								)}
							</g>
						);
					})}
				</svg>
			</div>

			{lockedGraphBots.length > 0 && (
				<div className="mt-2 flex flex-wrap items-center gap-1.5">
					{lockedGraphBots.map(({ botId, botName, lock }) => {
						const label = t(lock.kind === "browser" ? "bots.lock.waitingBrowser" : "bots.lock.waitingWorkspace", {
							holder: lock.holderBotName,
						});
						return (
							<span
								key={botId}
								data-resource-lock-wait={lock.kind}
								title={lock.target ? `${label} (${lock.target})` : label}
								className="inline-flex max-w-full items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
							>
								<Lock size={10} className="shrink-0" />
								<span className="truncate">
									{botName}: {label}
								</span>
							</span>
						);
					})}
				</div>
			)}
		</div>
	);
});
