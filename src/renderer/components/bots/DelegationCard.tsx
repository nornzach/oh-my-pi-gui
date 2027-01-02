import {
	ArrowRight,
	ArrowUp,
	ArrowUpRight,
	Check,
	CheckCircle2,
	Clock,
	GitBranch,
	HelpCircle,
	Loader2,
	Lock,
	PanelRightOpen,
	RotateCcw,
	ShieldAlert,
	Square,
	X,
	XCircle,
} from "lucide-react";
import { type FormEvent, memo, useEffect, useRef, useState } from "react";
import { partitionApprovalOptions } from "../../../shared/approval-prompt";
import type { BotApproval, BotDelegation, BotDelegationDisplayMode, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useMinuteTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";
import { formatDelegationSummary } from "./delegation-format";

const LiveDelegationPhrase = memo(function LiveDelegationPhrase({
	botId,
	overridePhrase,
	variant,
}: {
	botId: string;
	overridePhrase?: string;
	variant: "compact" | "detailed";
}) {
	const workspaceActive = useBotWorkspaceActive();
	const storePhrase = useBotHostStore(s => (workspaceActive ? s.workingPhrases[botId] : undefined));
	const phrase = overridePhrase ?? storePhrase;
	if (!phrase) return null;
	if (variant === "compact") {
		return (
			<span className="hidden max-w-[140px] truncate rounded-full bg-(--omp-accent-dim) px-1.5 py-px text-omp-xxs text-(--omp-accent) sm:inline">
				{phrase}
			</span>
		);
	}
	return (
		<div className="inline-flex w-fit items-center gap-1.5 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 text-omp-xxs text-(--omp-accent)">
			<Loader2 size={10} className="animate-spin" />
			<span className="truncate">{phrase}</span>
		</div>
	);
});

const LiveDelegationLockBadge = memo(function LiveDelegationLockBadge({
	botId,
	variant,
}: {
	botId: string;
	variant: "compact" | "detailed";
}) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const lock = useBotHostStore(s => {
		if (!workspaceActive) return null;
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
			className={cx(
				"inline-flex items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) font-medium text-(--omp-warning)",
				variant === "compact"
					? "max-w-[180px] truncate px-1.5 py-px text-omp-xxs"
					: "w-fit max-w-full px-2 py-0.5 text-omp-xxs",
			)}
		>
			<Lock size={10} className="shrink-0" />
			<span className="truncate">{label}</span>
		</span>
	);
});

export interface DelegationCardProps {
	delegation: BotDelegation;
	fromBot?: BotProfile;
	toBot?: BotProfile;
	mode?: BotDelegationDisplayMode;
	livePhrase?: string;
	pendingApproval?: BotApproval;
	onResolveApproval?: (approvalId: string, approved: boolean, choice?: string) => void | Promise<void>;
	onAnswerDelegation?: (workRef: string, answer: string) => void | Promise<unknown>;
	onCancelDelegation?: (workRef: string) => void | Promise<unknown>;
	onRetryDelegation?: (workRef: string) => void | Promise<unknown>;
	onSelectBot?: (botId: string) => void;
	onInspectTeammate?: (botId: string) => void;
}

export const DelegationCard = memo(function DelegationCard({
	delegation,
	fromBot,
	toBot,
	mode = "compact",
	livePhrase,
	pendingApproval,
	onResolveApproval,
	onAnswerDelegation,
	onCancelDelegation,
	onRetryDelegation,
	onSelectBot,
	onInspectTeammate,
}: DelegationCardProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const storeCancelDelegation = useBotHostStore(s => s.cancelDelegation);
	const storeRetryDelegation = useBotHostStore(s => s.retryDelegation);
	const now = useMinuteTick(workspaceActive && mode !== "hidden");
	const [resolvingId, setResolvingId] = useState<string | null>(null);
	const resolvingIdRef = useRef<string | null>(null);
	const [cancelling, setCancelling] = useState(false);
	const cancellingRef = useRef(false);
	const [retrying, setRetrying] = useState(false);
	const retryingRef = useRef(false);
	const [askReply, setAskReply] = useState("");
	const [askBusy, setAskBusy] = useState(false);
	const askBusyRef = useRef(false);
	const [askError, setAskError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const activeWorkRef = useRef(delegation.workRef);
	const mountedRef = useRef(true);
	activeWorkRef.current = delegation.workRef;
	const pendingApprovalId = pendingApproval?.id ?? null;

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (resolvingIdRef.current && resolvingIdRef.current !== pendingApprovalId) {
			resolvingIdRef.current = null;
		}
		setResolvingId(prev => (prev && prev !== pendingApprovalId ? null : prev));
	}, [pendingApprovalId]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset ask-back/cancel/retry draft/error when switching delegations
	useEffect(() => {
		askBusyRef.current = false;
		cancellingRef.current = false;
		retryingRef.current = false;
		setAskReply("");
		setAskBusy(false);
		setAskError(null);
		setActionError(null);
		setCancelling(false);
		setRetrying(false);
	}, [delegation.id, delegation.workRef]);

	useEffect(() => {
		setActionError(null);
		if (delegation.state !== "waiting") {
			askBusyRef.current = false;
			setAskReply("");
			setAskBusy(false);
			setAskError(null);
		}
		if (delegation.state !== "running" && delegation.state !== "queued" && delegation.state !== "waiting") {
			cancellingRef.current = false;
			setCancelling(false);
		}
	}, [delegation.state]);
	if (mode === "hidden") return null;

	const isLive = delegation.state === "running" || delegation.state === "queued" || delegation.state === "waiting";
	const canRetry = delegation.state === "failed" || delegation.state === "cancelled";
	const targetName = toBot?.name ?? delegation.toBotName ?? delegation.toBotId;
	const sourceName = fromBot?.name ?? delegation.fromBotName ?? delegation.fromBotId;

	const formatActionFailure = (raw: unknown): string => {
		const detail =
			raw instanceof Error
				? raw.message
				: typeof raw === "string" && raw.trim()
					? raw.trim()
					: t("bots.error.generic");
		return t("bots.delegation.actionFailed", { error: detail });
	};

	const handleRetry = () => {
		if (!canRetry || retrying || retryingRef.current) return;
		const targetWorkRef = delegation.workRef;
		retryingRef.current = true;
		setRetrying(true);
		setActionError(null);
		const runRetry = onRetryDelegation ?? storeRetryDelegation;
		void Promise.resolve()
			.then(() => runRetry(targetWorkRef))
			.then(res => {
				if (!mountedRef.current || activeWorkRef.current !== targetWorkRef) return;
				if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
					const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
					setActionError(formatActionFailure(rawErr));
				}
			})
			.catch(err => {
				if (!mountedRef.current || activeWorkRef.current !== targetWorkRef) return;
				setActionError(formatActionFailure(err));
			})
			.finally(() => {
				if (activeWorkRef.current === targetWorkRef) {
					retryingRef.current = false;
					if (mountedRef.current) setRetrying(false);
				}
			});
	};

	const handleCancel = () => {
		if (!isLive || cancelling || cancellingRef.current) return;
		const targetWorkRef = delegation.workRef;
		cancellingRef.current = true;
		setCancelling(true);
		setActionError(null);
		const runCancel = onCancelDelegation ?? storeCancelDelegation;
		void Promise.resolve()
			.then(() => runCancel(targetWorkRef))
			.then(res => {
				if (!mountedRef.current || activeWorkRef.current !== targetWorkRef) return;
				if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
					const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
					setActionError(formatActionFailure(rawErr));
				}
			})
			.catch(err => {
				if (!mountedRef.current || activeWorkRef.current !== targetWorkRef) return;
				setActionError(formatActionFailure(err));
			})
			.finally(() => {
				if (activeWorkRef.current === targetWorkRef) {
					cancellingRef.current = false;
					if (mountedRef.current) setCancelling(false);
				}
			});
	};

	const handleSubmitAskReply = (event: FormEvent) => {
		event.preventDefault();
		const text = askReply.trim();
		if (!text || askBusy || askBusyRef.current || !onAnswerDelegation) return;
		const targetWorkRef = delegation.workRef;
		askBusyRef.current = true;
		setAskBusy(true);
		setAskError(null);
		void Promise.resolve()
			.then(() => onAnswerDelegation(targetWorkRef, text))
			.then(res => {
				if (!mountedRef.current || activeWorkRef.current !== targetWorkRef) return;
				if (res && typeof res === "object" && "ok" in res && (res as { ok?: unknown }).ok === false) {
					const rawErr = "error" in res ? (res as { error?: unknown }).error : undefined;
					setAskError(typeof rawErr === "string" && rawErr ? rawErr : t("bots.error.generic"));
					return;
				}
				setAskReply("");
			})
			.catch(err => {
				if (!mountedRef.current || activeWorkRef.current !== targetWorkRef) return;
				setAskError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (activeWorkRef.current === targetWorkRef) {
					askBusyRef.current = false;
					if (mountedRef.current) setAskBusy(false);
				}
			});
	};

	const inlineAskBackBar =
		delegation.state === "waiting" && onAnswerDelegation ? (
			<form
				data-bot-ask-back={delegation.workRef}
				onSubmit={handleSubmitAskReply}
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
						aria-label={t("bots.delegation.answerPlaceholder", { name: targetName })}
						value={askReply}
						disabled={askBusy}
						onChange={e => {
							setAskReply(e.target.value);
							if (askError) setAskError(null);
						}}
						onKeyDown={e => {
							if (e.key === "Enter" && isImeKeyEvent(e.nativeEvent)) {
								e.preventDefault();
							}
						}}
						placeholder={t("bots.delegation.answerPlaceholder", { name: targetName })}
						className="h-7 min-w-0 flex-1 rounded-lg border border-(--omp-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-accent) focus:outline-none focus:ring-2 focus:ring-(--omp-accent)/25"
					/>
					<button
						type="submit"
						disabled={!askReply.trim() || askBusy}
						className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-(--omp-accent) px-2.5 text-omp-xxs font-medium text-(--omp-bg-primary) transition-[filter,opacity] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
					>
						<ArrowUp size={11} />
						<span>{t("bots.delegation.answerSend")}</span>
					</button>
				</div>
				{askError && (
					<div data-bot-ask-error="" className="text-omp-xxs text-(--omp-error)">
						{askError}
					</div>
				)}
			</form>
		) : null;

	const stampTs = delegation.updatedAt || delegation.createdAt;
	const stampText = formatBotMessageTimestamp(stampTs, now, {
		yesterday: t("bots.yesterday"),
		justNow: t("bots.justNow"),
	});
	const stampTitle = formatBotExactDateTime(stampTs);

	const stateLabel =
		delegation.state === "queued"
			? t("bots.delegation.queued")
			: delegation.state === "running"
				? t("bots.delegation.running")
				: delegation.state === "waiting"
					? t("bots.delegation.waiting")
					: delegation.state === "done"
						? t("bots.delegation.done")
						: delegation.state === "cancelled"
							? t("bots.delegation.cancelled")
							: t("bots.delegation.failed");

	const inlineApprovalBar = (() => {
		if (pendingApproval?.state !== "pending" || !onResolveApproval) return null;
		const { allowOptions, denyLabel, hasExplicitOptions } = partitionApprovalOptions(
			pendingApproval.options,
			t("bots.allow"),
			t("bots.deny"),
		);
		const isResolving = resolvingId === pendingApproval.id;
		const triggerResolve = (approved: boolean, choice?: string) => {
			const targetId = pendingApproval.id;
			if (isResolving || resolvingIdRef.current === targetId) return;
			resolvingIdRef.current = targetId;
			setResolvingId(targetId);
			void Promise.resolve()
				.then(() => onResolveApproval(targetId, approved, choice))
				.catch(() => undefined)
				.finally(() => {
					if (resolvingIdRef.current === targetId) resolvingIdRef.current = null;
					if (mountedRef.current) setResolvingId(cur => (cur === targetId ? null : cur));
				});
		};
		return (
			<div className="mt-1.5 flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs">
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					<ShieldAlert size={12} className="shrink-0 text-(--omp-warning)" />
					<span className="truncate font-medium text-(--omp-text)">{pendingApproval.title}</span>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-1">
					<button
						type="button"
						disabled={isResolving}
						onClick={() => triggerResolve(false, hasExplicitOptions ? denyLabel : undefined)}
						className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-0.5 font-medium text-(--omp-text) hover:bg-(--omp-selected-bg) disabled:cursor-not-allowed disabled:opacity-50"
					>
						<X size={10} />
						{denyLabel}
					</button>
					{allowOptions.map((option, index) => (
						<button
							key={option}
							type="button"
							disabled={isResolving}
							onClick={() => triggerResolve(true, hasExplicitOptions ? option : undefined)}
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
	})();

	if (mode === "compact") {
		const summary = formatDelegationSummary(delegation, t);
		const toneClass =
			delegation.state === "done"
				? "text-(--omp-success)"
				: delegation.state === "failed"
					? "text-(--omp-error)"
					: delegation.state === "waiting"
						? "text-(--omp-warning)"
						: isLive
							? "text-(--omp-accent)"
							: "text-(--omp-muted)";
		const statusPhrase =
			delegation.state === "done"
				? t("bots.delegation.compactDone", { name: targetName, summary })
				: delegation.state === "running" || delegation.state === "queued"
					? t("bots.delegation.compactRunning", { name: targetName, summary })
					: delegation.state === "waiting"
						? t("bots.delegation.compactWaiting", { name: targetName, summary })
						: delegation.state === "cancelled"
							? t("bots.delegation.compactCancelled", { name: targetName, summary })
							: t("bots.delegation.compactFailed", { name: targetName, summary });

		return (
			<div className="flex max-w-full flex-col items-start">
				<div
					data-bot-delegation={delegation.workRef}
					data-delegation-mode="compact"
					data-state={delegation.state}
					className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-omp-xs"
				>
					<span className={cx("inline-flex shrink-0 items-center", toneClass)}>
						{delegation.state === "running" && <Loader2 size={12} className="animate-spin" />}
						{delegation.state === "queued" && <Clock size={12} />}
						{delegation.state === "waiting" && <HelpCircle size={12} />}
						{delegation.state === "done" && <CheckCircle2 size={12} />}
						{(delegation.state === "failed" || delegation.state === "cancelled") && <XCircle size={12} />}
					</span>
					<span className="min-w-0 truncate text-(--omp-text-secondary)">{statusPhrase}</span>
					{delegation.state === "running" && (
						<LiveDelegationPhrase botId={delegation.toBotId} overridePhrase={livePhrase} variant="compact" />
					)}
					{isLive && <LiveDelegationLockBadge botId={delegation.toBotId} variant="compact" />}
					<span title={stampTitle} className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
						{stampText}
					</span>
					{isLive && (
						<>
							<span className="h-3 w-px shrink-0 bg-(--omp-border-muted)" />
							<button
								type="button"
								disabled={cancelling}
								data-bot-delegation-cancel={delegation.workRef}
								onClick={handleCancel}
								title={t("bots.delegation.cancel")}
								className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs font-medium text-(--omp-error) transition-opacity hover:underline disabled:cursor-not-allowed disabled:opacity-45"
							>
								<Square size={9} className="fill-current" />
								<span>{t("bots.delegation.cancel")}</span>
							</button>
						</>
					)}
					{canRetry && (
						<>
							<span className="h-3 w-px shrink-0 bg-(--omp-border-muted)" />
							<button
								type="button"
								disabled={retrying}
								data-bot-delegation-retry={delegation.workRef}
								onClick={handleRetry}
								title={t("bots.delegation.retry")}
								className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs font-medium text-(--omp-accent) transition-opacity hover:underline disabled:cursor-not-allowed disabled:opacity-45"
							>
								<RotateCcw size={10} className={cx(retrying && "animate-spin")} />
								<span>{retrying ? t("bots.delegation.retrying") : t("bots.delegation.retry")}</span>
							</button>
						</>
					)}
					{onInspectTeammate && toBot && (
						<>
							<span className="h-3 w-px shrink-0 bg-(--omp-border-muted)" />
							<button
								type="button"
								data-bot-inspect-teammate={toBot.id}
								onClick={() => onInspectTeammate(toBot.id)}
								title={t("bots.teammate.watchInSplit", { name: toBot.name })}
								aria-label={t("bots.teammate.watchInSplit", { name: toBot.name })}
								className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs font-medium text-(--omp-muted) hover:text-(--omp-accent)"
							>
								<PanelRightOpen size={11} />
								<span className="hidden sm:inline">{t("bots.teammate.splitShort")}</span>
							</button>
						</>
					)}
					{onSelectBot && toBot && (
						<>
							<span className="h-3 w-px shrink-0 bg-(--omp-border-muted)" />
							<button
								type="button"
								onClick={() => onSelectBot(toBot.id)}
								title={t("bots.delegation.openTarget", { name: toBot.name })}
								className="inline-flex shrink-0 items-center gap-0.5 text-omp-xxs font-medium text-(--omp-accent) hover:underline"
							>
								<span>{t("bots.delegation.view")}</span>
								<ArrowUpRight size={11} />
							</button>
						</>
					)}
				</div>
				{actionError && (
					<div
						role="alert"
						data-bot-delegation-action-error={delegation.workRef}
						className="mt-1 flex items-center justify-between gap-2 rounded-lg border border-(--omp-error)/30 bg-(--omp-error-dim) px-2.5 py-1 text-omp-xxs text-(--omp-error)"
					>
						<span className="min-w-0 flex-1 break-words">{actionError}</span>
						<button
							type="button"
							onClick={() => setActionError(null)}
							aria-label={t("common.close")}
							className="shrink-0 rounded p-0.5 hover:bg-(--omp-error)/15"
						>
							<X size={10} />
						</button>
					</div>
				)}
				{inlineAskBackBar}
				{inlineApprovalBar}
			</div>
		);
	}

	return (
		<div
			data-bot-delegation={delegation.workRef}
			data-delegation-mode="detailed"
			data-state={delegation.state}
			className="omp-bot-card flex flex-col gap-1.5 px-3.5 py-2.5 text-omp-xs"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					<span className="omp-bot-surface-subtle inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-omp-xxs font-semibold text-(--omp-accent)">
						<GitBranch size={11} />#{delegation.workRef}
					</span>
					<span className="truncate font-medium text-(--omp-text)">{sourceName}</span>
					<ArrowRight
						size={12}
						className={cx("shrink-0 text-(--omp-muted)", isLive && "omp-bot-handoff-arrow text-(--omp-accent)")}
					/>
					{onSelectBot && toBot ? (
						<button
							type="button"
							onClick={() => onSelectBot(toBot.id)}
							title={t("bots.delegation.openTarget", { name: toBot.name })}
							className="truncate font-semibold text-(--omp-accent) hover:underline"
						>
							{toBot.name}
						</button>
					) : (
						<span className="truncate font-semibold text-(--omp-text)">{targetName}</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-2">
					{isLive && (
						<button
							type="button"
							disabled={cancelling}
							data-bot-delegation-cancel={delegation.workRef}
							onClick={handleCancel}
							title={t("bots.delegation.cancel")}
							className="inline-flex items-center gap-1 rounded-md border border-(--omp-error)/35 bg-(--omp-error-dim)/60 px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-error) transition-colors hover:bg-(--omp-error-dim) disabled:cursor-not-allowed disabled:opacity-45"
						>
							<Square size={9} className="fill-current" />
							<span>{t("bots.delegation.cancel")}</span>
						</button>
					)}
					{canRetry && (
						<button
							type="button"
							disabled={retrying}
							data-bot-delegation-retry={delegation.workRef}
							onClick={handleRetry}
							title={t("bots.delegation.retry")}
							className="inline-flex items-center gap-1 rounded-md border border-(--omp-accent)/35 bg-(--omp-accent-dim)/60 px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:bg-(--omp-accent-dim) disabled:cursor-not-allowed disabled:opacity-45"
						>
							<RotateCcw size={10} className={cx(retrying && "animate-spin")} />
							<span>{retrying ? t("bots.delegation.retrying") : t("bots.delegation.retry")}</span>
						</button>
					)}
					{onInspectTeammate && toBot && (
						<button
							type="button"
							data-bot-inspect-teammate={toBot.id}
							onClick={() => onInspectTeammate(toBot.id)}
							title={t("bots.teammate.watchInSplit", { name: toBot.name })}
							className="inline-flex items-center gap-1 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted) transition-colors hover:border-(--omp-accent)/40 hover:text-(--omp-accent)"
						>
							<PanelRightOpen size={11} />
							<span>{t("bots.teammate.splitShort")}</span>
						</button>
					)}
					<span title={stampTitle} className="text-omp-xxs tabular-nums text-(--omp-dim)">
						{stampText}
					</span>
					<span
						className={cx(
							"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
							delegation.state === "done" && "bg-(--omp-success-dim) text-(--omp-success)",
							delegation.state === "failed" && "bg-(--omp-error-dim) text-(--omp-error)",
							delegation.state === "waiting" && "bg-(--omp-warning-dim) text-(--omp-warning)",
							(delegation.state === "running" || delegation.state === "queued") &&
								"bg-(--omp-accent-dim) text-(--omp-accent)",
							delegation.state === "cancelled" && "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{delegation.state === "running" && <Loader2 size={11} className="animate-spin" />}
						{delegation.state === "queued" && <Clock size={11} />}
						{delegation.state === "waiting" && <HelpCircle size={11} />}
						{delegation.state === "done" && <CheckCircle2 size={11} />}
						{(delegation.state === "failed" || delegation.state === "cancelled") && <XCircle size={11} />}
						{stateLabel}
					</span>
				</div>
			</div>
			<div className="line-clamp-2 text-omp-xs text-(--omp-text-secondary)">{delegation.goal}</div>
			{delegation.state === "running" && (
				<LiveDelegationPhrase botId={delegation.toBotId} overridePhrase={livePhrase} variant="detailed" />
			)}
			{isLive && <LiveDelegationLockBadge botId={delegation.toBotId} variant="detailed" />}
			{delegation.result && delegation.state !== "waiting" && (
				<div className="omp-bot-surface-subtle line-clamp-3 rounded-lg px-2.5 py-1.5 text-omp-xxs text-(--omp-muted)">
					{delegation.result}
				</div>
			)}
			{actionError && (
				<div
					role="alert"
					data-bot-delegation-action-error={delegation.workRef}
					className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-error)/30 bg-(--omp-error-dim) px-2.5 py-1 text-omp-xxs text-(--omp-error)"
				>
					<span className="min-w-0 flex-1 break-words">{actionError}</span>
					<button
						type="button"
						onClick={() => setActionError(null)}
						aria-label={t("common.close")}
						className="shrink-0 rounded p-0.5 hover:bg-(--omp-error)/15"
					>
						<X size={10} />
					</button>
				</div>
			)}
			{inlineAskBackBar}
			{inlineApprovalBar}
		</div>
	);
});
