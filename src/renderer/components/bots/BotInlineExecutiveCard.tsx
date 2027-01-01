import {
	AlertTriangle,
	BookmarkCheck,
	BookmarkPlus,
	Check,
	ChevronDown,
	ChevronUp,
	Code2,
	ExternalLink,
	FileDiff,
	GitBranch,
	GitMerge,
	HelpCircle,
	KeyRound,
	LoaderCircle,
	Lock,
	MessageSquare,
	Shield,
	ShieldAlert,
	ThumbsDown,
	ThumbsUp,
	Volume2,
	Wallet,
	X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	BotBriefing,
	BotBriefingRating,
	BotDeferredApproval,
	BotHumanRequest,
	BotHumanRequestKind,
	BotProfile,
	BotSpeculativeDiffResult,
} from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { useMinuteTick } from "../../lib/now-tick";
import { toBlockquote } from "../../lib/quote-selection";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, Modal, Spinner } from "../common";
import { BotAvatar } from "./avatar/BotAvatar";
import { BotCardActions, BotChatCard } from "./BotChatCard";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { formatBotExactDateTime, formatBotMessageTimestamp } from "./bot-time";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotInlineBriefingMessageProps {
	briefing: BotBriefing;
	bot: BotProfile;
	showTimeGap?: boolean;
	animateItem?: boolean;
	onQuote?: (quoteMarkdown: string) => void;
	onMarkRead?: (briefingId: string) => void;
}

export interface BotInlineDeferredApprovalCardProps {
	item: BotDeferredApproval;
	sourceBotName?: string;
	/** When true, resolved items collapse into a compact 1-line settled summary pill instead of unmounting. */
	showSettled?: boolean;
	/** Tighter top corner when attached immediately beneath a bot message bubble. */
	attached?: boolean;
}

export interface BotInlineHumanRequestCardProps {
	item: BotHumanRequest;
	sourceBotName?: string;
	workspaceActive?: boolean;
	/** When true, resolved items collapse into a compact 1-line settled summary pill instead of unmounting. */
	showSettled?: boolean;
	/** Tighter top corner when attached immediately beneath a bot message bubble. */
	attached?: boolean;
}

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

function humanRequestKindIcon(kind: BotHumanRequestKind) {
	switch (kind) {
		case "secret":
			return KeyRound;
		case "account_login":
			return ExternalLink;
		case "payment_budget":
			return Wallet;
		case "permission":
			return Shield;
		case "decision":
			return HelpCircle;
	}
}

function isTitleDistinctFromBody(title: string, body: string): boolean {
	const trimmedTitle = title.trim();
	if (!trimmedTitle) return false;
	const firstLine = body
		.split(/\r?\n/)
		.map(line => line.trim())
		.find(Boolean);
	if (!firstLine) return true;
	const normalizedFirstLine = firstLine
		.replace(/^#+\s*/, "")
		.replace(/^[*_`]+|[*_`]+$/g, "")
		.trim();
	return !normalizedFirstLine.toLowerCase().startsWith(trimmedTitle.toLowerCase());
}

function SpeculativeDiffModal({
	open,
	onClose,
	branchName,
	loading,
	error,
	result,
	onRetry,
}: {
	open: boolean;
	onClose: () => void;
	branchName: string;
	loading: boolean;
	error: string | null;
	result: BotSpeculativeDiffResult | null;
	onRetry: () => void;
}) {
	const t = useT();
	return (
		<Modal open={open} onClose={onClose} title={t("bots.briefings.speculativeDiffTitle")} size="lg">
			<div data-speculative-diff-modal="" className="flex flex-col gap-3 text-omp-xs">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div
						data-speculative-diff-branch=""
						className="inline-flex min-w-0 items-center gap-1.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-1 font-mono text-omp-xxs font-medium text-(--omp-text)"
					>
						<GitBranch size={12} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{result?.branch || branchName}</span>
						{result?.baseBranch && <span className="shrink-0 text-(--omp-muted)">← {result.baseBranch}</span>}
					</div>
					{error && (
						<Button type="button" size="sm" variant="secondary" onClick={onRetry}>
							{t("common.retry")}
						</Button>
					)}
				</div>

				{loading ? (
					<div className="flex items-center justify-center gap-2 py-8 text-(--omp-muted)">
						<Spinner size="sm" />
						<span>{t("common.loading")}</span>
					</div>
				) : error ? (
					<BotActionError message={error} />
				) : result ? (
					<>
						{result.truncated && (
							<div
								data-speculative-diff-truncated=""
								className="flex items-center gap-1.5 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-warning)"
							>
								<AlertTriangle size={12} className="shrink-0" />
								<span>{t("bots.briefings.speculativeDiffTruncated")}</span>
							</div>
						)}

						{result.commits.length > 0 && (
							<div className="flex flex-col gap-1">
								<div className="text-omp-xxs font-semibold text-(--omp-text-secondary)">
									{t("bots.briefings.speculativeDiffCommits", { count: result.commits.length })}
								</div>
								<ul
									data-speculative-diff-commits=""
									className="max-h-32 space-y-0.5 overflow-auto rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs text-(--omp-text)"
								>
									{result.commits.map((line, idx) => (
										<li key={`${idx}-${line}`} className="break-all">
											{line}
										</li>
									))}
								</ul>
							</div>
						)}

						{result.stat.trim() && (
							<div className="flex flex-col gap-1">
								<div className="text-omp-xxs font-semibold text-(--omp-text-secondary)">
									{t("bots.briefings.speculativeDiffStat")}
								</div>
								<pre
									data-speculative-diff-stat=""
									className="max-h-36 overflow-auto rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs leading-relaxed whitespace-pre-wrap break-all text-(--omp-text-secondary)"
								>
									{result.stat}
								</pre>
							</div>
						)}

						<div className="flex flex-col gap-1">
							<div className="text-omp-xxs font-semibold text-(--omp-text-secondary)">
								{t("bots.briefings.speculativeDiffPatch")}
							</div>
							{result.diff.trim() ? (
								<pre
									data-speculative-diff-patch=""
									className="max-h-96 overflow-auto rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 py-2 font-mono text-omp-xxs leading-relaxed whitespace-pre text-(--omp-text)"
								>
									{result.diff}
								</pre>
							) : (
								<div className="rounded-lg border border-dashed border-(--omp-border-muted) px-3 py-4 text-center text-omp-xxs text-(--omp-muted)">
									{t("bots.briefings.speculativeDiffEmpty")}
								</div>
							)}
						</div>
					</>
				) : null}
			</div>
		</Modal>
	);
}

export const BotInlineBriefingMessage = memo(function BotInlineBriefingMessage({
	briefing,
	bot,
	showTimeGap = false,
	animateItem = false,
	onQuote,
	onMarkRead,
}: BotInlineBriefingMessageProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive);

	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const markBriefingRead = useBotHostStore(s => s.markBriefingRead);
	const rateBriefing = useBotHostStore(s => s.rateBriefing);
	const recordBriefingSignal = useBotHostStore(s => s.recordBriefingSignal);
	const curateBriefing = useBotHostStore(s => s.curateBriefing);
	const generateBriefingAudio = useBotHostStore(s => s.generateBriefingAudio);
	const mergeSpeculativeBranch = useBotHostStore(s => s.mergeSpeculativeBranch);
	const discardSpeculativeBranch = useBotHostStore(s => s.discardSpeculativeBranch);
	const getBriefingSpeculativeDiff = useBotHostStore(s => s.getBriefingSpeculativeDiff);

	const canQuery = hostMode === "local" || connected || connectionState === "connected";

	const [artifactOpen, setArtifactOpen] = useState(false);
	const [audioOpen, setAudioOpen] = useState(false);
	const [audioGenerating, setAudioGenerating] = useState(false);
	const [ratingBusy, setRatingBusy] = useState(false);
	const [curateBusy, setCurateBusy] = useState(false);
	const [optimisticCurated, setOptimisticCurated] = useState<boolean | null>(null);
	const [branchBusy, setBranchBusy] = useState<"merge" | "discard" | null>(null);
	const [diffOpen, setDiffOpen] = useState(false);
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffError, setDiffError] = useState<string | null>(null);
	const [diffResult, setDiffResult] = useState<BotSpeculativeDiffResult | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const audioBusyRef = useRef(false);
	const ratingBusyRef = useRef(false);
	const curateBusyRef = useRef(false);
	const branchBusyRef = useRef(false);
	const diffReqIdRef = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: clear optimistic curation when server briefing updates
	useEffect(() => {
		setOptimisticCurated(null);
	}, [briefing.id, briefing.curatedFollowup]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset diff modal state if briefing or branch changes
	useEffect(() => {
		diffReqIdRef.current += 1;
		setDiffOpen(false);
		setDiffLoading(false);
		setDiffError(null);
		setDiffResult(null);
	}, [briefing.id, briefing.speculativeBranch]);

	const timeLabels = useMemo(() => ({ yesterday: t("bots.yesterday"), justNow: t("bots.justNow") }), [t]);
	const bodyContent = useMemo(
		() => (briefing.bodyMd?.trim() ? briefing.bodyMd : briefing.summary || ""),
		[briefing.bodyMd, briefing.summary],
	);
	const showLeadTitle = useMemo(
		() => isTitleDistinctFromBody(briefing.title, bodyContent),
		[briefing.title, bodyContent],
	);

	const triggerMarkRead = useCallback(() => {
		if (briefing.readAt !== null) return;
		onMarkRead?.(briefing.id);
		if (!canQuery) return;
		void markBriefingRead(briefing.id).catch(() => undefined);
	}, [briefing.id, briefing.readAt, canQuery, markBriefingRead, onMarkRead]);

	const handleToggleArtifact = () => {
		triggerMarkRead();
		setArtifactOpen(prev => !prev);
	};

	const handleRate = async (targetRating: Exclude<BotBriefingRating, 0>) => {
		if (!canQuery || ratingBusyRef.current) return;
		triggerMarkRead();
		ratingBusyRef.current = true;
		setRatingBusy(true);
		setActionError(null);
		const nextRating: BotBriefingRating = briefing.rating === targetRating ? 0 : targetRating;
		try {
			await rateBriefing(briefing.id, nextRating);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			ratingBusyRef.current = false;
			if (mountedRef.current) setRatingBusy(false);
		}
	};

	const isCurated = optimisticCurated ?? Boolean(briefing.curatedFollowup?.trim());

	const handleCurate = async () => {
		if (!canQuery || curateBusyRef.current) return;
		triggerMarkRead();
		curateBusyRef.current = true;
		const nextCurated = !isCurated;
		const followup = nextCurated
			? briefing.title.trim() || briefing.summary?.trim() || bodyContent.trim().slice(0, 180)
			: "";
		setCurateBusy(true);
		setOptimisticCurated(nextCurated);
		setActionError(null);
		try {
			await curateBriefing(briefing.id, followup);
		} catch (err) {
			if (mountedRef.current) {
				setOptimisticCurated(null);
				setActionError(botErrorMessage(err));
			}
		} finally {
			curateBusyRef.current = false;
			if (mountedRef.current) setCurateBusy(false);
		}
	};

	const handleToggleAudio = async () => {
		triggerMarkRead();
		if (briefing.audioBase64) {
			setAudioOpen(prev => !prev);
			return;
		}
		if (!canQuery || audioBusyRef.current) return;
		audioBusyRef.current = true;
		setAudioGenerating(true);
		setActionError(null);
		try {
			const updated = await generateBriefingAudio(briefing.id);
			if (!mountedRef.current) return;
			if (updated?.audioBase64) {
				setAudioOpen(true);
			} else {
				setActionError(t("bots.inlineBriefing.audioUnavailable"));
			}
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			audioBusyRef.current = false;
			if (mountedRef.current) setAudioGenerating(false);
		}
	};

	const handleBranchAction = async (kind: "merge" | "discard") => {
		if (!canQuery || branchBusyRef.current) return;
		triggerMarkRead();
		branchBusyRef.current = true;
		setBranchBusy(kind);
		setActionError(null);
		try {
			const res =
				kind === "merge" ? await mergeSpeculativeBranch(briefing.id) : await discardSpeculativeBranch(briefing.id);
			if (!mountedRef.current) return;
			if (!res.ok) {
				setActionError(res.error ?? res.message ?? t("bots.error.generic"));
			}
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		} finally {
			branchBusyRef.current = false;
			if (mountedRef.current) setBranchBusy(null);
		}
	};

	const loadSpeculativeDiff = useCallback(async () => {
		if (!canQuery || typeof getBriefingSpeculativeDiff !== "function") return;
		const reqId = ++diffReqIdRef.current;
		setDiffLoading(true);
		setDiffError(null);
		try {
			const res = await getBriefingSpeculativeDiff(briefing.id);
			if (!mountedRef.current || diffReqIdRef.current !== reqId) return;
			setDiffResult(res);
		} catch (err) {
			if (!mountedRef.current || diffReqIdRef.current !== reqId) return;
			setDiffError(botErrorMessage(err));
		} finally {
			if (mountedRef.current && diffReqIdRef.current === reqId) setDiffLoading(false);
		}
	}, [briefing.id, canQuery, getBriefingSpeculativeDiff]);

	const handleInspectDiff = () => {
		triggerMarkRead();
		setDiffOpen(true);
		void loadSpeculativeDiff();
	};

	const handleReplyQuote = () => {
		triggerMarkRead();
		if (canQuery) {
			void recordBriefingSignal(briefing.id, "replied").catch(() => undefined);
		}
		const source = briefing.title.trim()
			? briefing.summary?.trim() && briefing.summary.trim() !== briefing.title.trim()
				? `${briefing.title.trim()}\n${briefing.summary.trim()}`
				: briefing.title.trim()
			: bodyContent;
		onQuote?.(toBlockquote(source));
	};

	const settledClass = !animateItem ? "omp-bot-settled-row" : "";
	const audioSrc = briefing.audioBase64
		? `data:${briefing.audioMimeType || "audio/wav"};base64,${briefing.audioBase64}`
		: null;
	const hasActiveBranch = Boolean(briefing.speculativeBranch);
	const resolvedState =
		!hasActiveBranch &&
		(briefing.speculativeResolution === "merged" || briefing.speculativeResolution === "discarded")
			? briefing.speculativeResolution
			: null;

	return (
		<div
			data-bot-briefing-id={briefing.id}
			data-unread={briefing.readAt === null ? "true" : "false"}
			className={`group flex items-start gap-3 ${settledClass} ${animateItem ? "omp-msg-enter" : ""}`}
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
				{/* Natural assistant message header */}
				<div className="flex items-center gap-2">
					<span className="text-omp-sm font-semibold text-(--omp-text)">{bot.name}</span>
					{briefing.readAt === null && (
						<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-(--omp-accent)" />
					)}
					{!showTimeGap && (
						<span
							title={formatBotExactDateTime(briefing.createdAt)}
							className="text-omp-xxs tabular-nums text-(--omp-dim)"
						>
							{formatBotMessageTimestamp(briefing.createdAt, now, timeLabels)}
						</span>
					)}
				</div>

				{/* Optional distinct lead-in title */}
				{showLeadTitle && (
					<div className="text-omp-md font-semibold leading-snug text-(--omp-text)">{briefing.title.trim()}</div>
				)}

				{/* Markdown body rendered seamlessly like a normal assistant message */}
				{bodyContent && (
					<div className="omp-bot-prose min-w-0 break-words text-omp-md text-(--omp-text)">
						<MarkdownRenderer content={bodyContent} />
					</div>
				)}

				{/* Inline Interactive Visual (sandboxed iframe) */}
				{briefing.artifactHtml && (
					<div className="mt-0.5 flex flex-col gap-2">
						<div>
							<button
								type="button"
								aria-expanded={artifactOpen}
								data-briefing-artifact-toggle={briefing.id}
								onClick={handleToggleArtifact}
								className="inline-flex items-center gap-1.5 rounded-full border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2.5 py-1 text-omp-xxs font-medium text-(--omp-text-secondary) transition-colors hover:border-(--omp-accent)/50 hover:text-(--omp-text)"
							>
								<Code2 size={12} className="shrink-0 text-(--omp-accent)" />
								<span>
									{artifactOpen
										? t("bots.inlineBriefing.collapseVisual")
										: t("bots.inlineBriefing.expandVisual")}
								</span>
								{artifactOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
							</button>
						</div>
						{artifactOpen && (
							<iframe
								title={briefing.title}
								sandbox="allow-scripts"
								srcDoc={briefing.artifactHtml}
								data-briefing-artifact-frame={briefing.id}
								className="h-[340px] w-full rounded-xl border border-(--omp-border-muted) bg-white"
							/>
						)}
					</div>
				)}

				{/* Inline Speculative Prototype Card (active branch) */}
				{hasActiveBranch && briefing.speculativeBranch && (
					<div
						data-briefing-speculative={briefing.id}
						className="omp-bot-surface-subtle mt-0.5 flex flex-col gap-2 rounded-xl border border-(--omp-border-muted) p-3 text-omp-xs"
					>
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="inline-flex items-center gap-1 font-mono text-omp-xxs font-medium text-(--omp-text)">
								<GitBranch size={12} className="shrink-0 text-(--omp-accent)" />
								{briefing.speculativeBranch}
							</span>
							{typeof briefing.speculativeTestsPassed === "boolean" && (
								<span
									data-briefing-tests-pill={briefing.speculativeTestsPassed ? "passed" : "failed"}
									className={cx(
										"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
										briefing.speculativeTestsPassed
											? "bg-(--omp-success-dim) text-(--omp-success)"
											: "bg-(--omp-error-dim) text-(--omp-error)",
									)}
								>
									{briefing.speculativeTestsPassed ? <Check size={10} /> : <X size={10} />}
									{briefing.speculativeTestsPassed
										? t("bots.briefings.speculativeTestsPassed")
										: t("bots.briefings.speculativeTestsFailed")}
								</span>
							)}
						</div>
						{briefing.speculativeDiffSummary && (
							<p className="whitespace-pre-wrap break-words text-omp-xxs leading-relaxed text-(--omp-text-secondary)">
								{briefing.speculativeDiffSummary}
							</p>
						)}
						<div className="flex flex-wrap items-center gap-2 pt-0.5">
							<Button
								type="button"
								size="sm"
								variant="primary"
								data-briefing-merge={briefing.id}
								loading={branchBusy === "merge"}
								disabled={branchBusy !== null || !canQuery}
								icon={branchBusy === "merge" ? undefined : <GitMerge size={12} />}
								onClick={() => void handleBranchAction("merge")}
							>
								{t("bots.inlineBriefing.mergeToMain")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="secondary"
								data-briefing-inspect-diff={briefing.id}
								disabled={!canQuery}
								icon={<FileDiff size={12} />}
								onClick={handleInspectDiff}
							>
								{t("bots.inlineBriefing.inspectDiff")}
							</Button>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								data-briefing-discard={briefing.id}
								loading={branchBusy === "discard"}
								disabled={branchBusy !== null || !canQuery}
								onClick={() => void handleBranchAction("discard")}
							>
								{t("bots.inlineBriefing.discard")}
							</Button>
						</div>
					</div>
				)}
				{hasActiveBranch && briefing.speculativeBranch && (
					<SpeculativeDiffModal
						open={workspaceActive && diffOpen}
						onClose={() => setDiffOpen(false)}
						branchName={briefing.speculativeBranch}
						loading={diffLoading}
						error={diffError}
						result={diffResult}
						onRetry={() => void loadSpeculativeDiff()}
					/>
				)}

				{/* Quiet resolved speculative prototype pill */}
				{resolvedState && (
					<div className="mt-0.5 flex items-center">
						<span
							data-briefing-speculative-resolved={resolvedState}
							className={cx(
								"inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-omp-xxs font-medium",
								resolvedState === "merged"
									? "bg-(--omp-success-dim) text-(--omp-success)"
									: "bg-(--omp-selected-bg) text-(--omp-muted)",
							)}
						>
							{resolvedState === "merged" ? <Check size={10} /> : <X size={10} />}
							{resolvedState === "merged"
								? t("bots.inlineBriefing.mergedToMain")
								: t("bots.briefings.speculativeDiscarded")}
						</span>
					</div>
				)}

				{/* Inline Voice Player */}
				{audioOpen && audioSrc && (
					<div
						data-briefing-audio-player={briefing.id}
						className="mt-0.5 rounded-xl border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2.5 py-1.5"
					>
						<audio controls src={audioSrc} className="h-8 w-full" />
					</div>
				)}

				{/* Inline error feedback */}
				{actionError && <BotActionError message={actionError} onDismiss={() => setActionError(null)} />}

				{/* Subtle conversational footer */}
				<div className="flex items-center gap-0.5 pt-0.5 text-(--omp-dim)">
					<button
						type="button"
						disabled={ratingBusy || !canQuery}
						aria-pressed={briefing.rating === 1}
						aria-label={t("bots.briefings.thumbsUp")}
						title={t("bots.briefings.thumbsUp")}
						data-briefing-rate-up={briefing.id}
						onClick={() => void handleRate(1)}
						className={cx(
							"omp-pressable flex size-6 items-center justify-center rounded-md transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40",
							briefing.rating === 1 ? "bg-(--omp-accent-dim) text-(--omp-accent)" : "text-(--omp-dim)",
						)}
					>
						<ThumbsUp size={12} />
					</button>
					<button
						type="button"
						disabled={ratingBusy || !canQuery}
						aria-pressed={briefing.rating === -1}
						aria-label={t("bots.briefings.thumbsDown")}
						title={t("bots.briefings.thumbsDown")}
						data-briefing-rate-down={briefing.id}
						onClick={() => void handleRate(-1)}
						className={cx(
							"omp-pressable flex size-6 items-center justify-center rounded-md transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40",
							briefing.rating === -1 ? "bg-(--omp-error-dim) text-(--omp-error)" : "text-(--omp-dim)",
						)}
					>
						<ThumbsDown size={12} />
					</button>
					<button
						type="button"
						disabled={curateBusy || !canQuery}
						aria-pressed={isCurated}
						aria-label={isCurated ? t("bots.inlineBriefing.curated") : t("bots.inlineBriefing.curate")}
						title={isCurated ? t("bots.inlineBriefing.curated") : t("bots.inlineBriefing.curate")}
						data-briefing-curate-btn={briefing.id}
						onClick={() => void handleCurate()}
						className={cx(
							"omp-pressable inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-omp-xxs transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40",
							isCurated ? "bg-(--omp-accent-dim) text-(--omp-accent)" : "text-(--omp-dim)",
						)}
					>
						{curateBusy ? (
							<LoaderCircle size={12} className="animate-spin text-(--omp-accent)" />
						) : isCurated ? (
							<BookmarkCheck size={12} />
						) : (
							<BookmarkPlus size={12} />
						)}
						<span>{isCurated ? t("bots.inlineBriefing.curated") : t("bots.inlineBriefing.curate")}</span>
					</button>
					<button
						type="button"
						disabled={audioGenerating || (!briefing.audioBase64 && !canQuery)}
						aria-pressed={audioOpen && Boolean(audioSrc)}
						aria-label={
							audioGenerating
								? t("bots.briefings.generatingAudio")
								: briefing.audioBase64
									? t("bots.briefings.playAudio")
									: t("bots.briefings.listenAudio")
						}
						title={
							audioGenerating
								? t("bots.briefings.generatingAudio")
								: briefing.audioBase64
									? t("bots.briefings.playAudio")
									: t("bots.briefings.listenAudio")
						}
						data-briefing-audio-btn={briefing.id}
						onClick={() => void handleToggleAudio()}
						className={cx(
							"omp-pressable flex size-6 items-center justify-center rounded-md transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40",
							audioOpen && audioSrc ? "text-(--omp-accent)" : "text-(--omp-dim)",
						)}
					>
						{audioGenerating ? (
							<LoaderCircle size={12} className="animate-spin text-(--omp-accent)" />
						) : (
							<Volume2 size={12} />
						)}
					</button>
					{onQuote && (
						<button
							type="button"
							aria-label={t("bots.inlineBriefing.replyFollowup")}
							title={t("bots.inlineBriefing.replyFollowup")}
							data-briefing-quote-btn={briefing.id}
							onClick={handleReplyQuote}
							className="omp-pressable inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-omp-xxs text-(--omp-dim) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							<MessageSquare size={11} />
							<span>{t("bots.inlineBriefing.replyFollowup")}</span>
						</button>
					)}
				</div>
			</div>
		</div>
	);
});

export const BotInlineDeferredApprovalCard = memo(function BotInlineDeferredApprovalCard({
	item,
	sourceBotName,
	showSettled = false,
	attached = false,
}: BotInlineDeferredApprovalCardProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useMinuteTick(workspaceActive);

	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const resolveDeferredApproval = useBotHostStore(s => s.resolveDeferredApproval);
	const getBriefingSpeculativeDiff = useBotHostStore(s => s.getBriefingSpeculativeDiff);
	const matchedBriefingId = useBotHostStore(s => {
		if (!item.speculativeBranch) return null;
		const exact = s.briefings.find(b => b.speculativeBranch === item.speculativeBranch && b.botId === item.botId);
		if (exact) return exact.id;
		return s.briefings.find(b => b.speculativeBranch === item.speculativeBranch)?.id ?? null;
	});

	const canQuery = hostMode === "local" || connected || connectionState === "connected";

	const [busyAction, setBusyAction] = useState<"approve" | "reject" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [diffOpen, setDiffOpen] = useState(false);
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffError, setDiffError] = useState<string | null>(null);
	const [diffResult, setDiffResult] = useState<BotSpeculativeDiffResult | null>(null);
	const busyRef = useRef(false);
	const diffReqIdRef = useRef(0);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset error and diff modal if a different approval item replaces this card
	useEffect(() => {
		diffReqIdRef.current += 1;
		setError(null);
		setDiffOpen(false);
		setDiffLoading(false);
		setDiffError(null);
		setDiffResult(null);
	}, [item.id, item.status, item.speculativeBranch]);

	const diffTargetId = matchedBriefingId ?? item.id;

	const loadDeferredDiff = useCallback(async () => {
		if (!canQuery || !item.speculativeBranch || typeof getBriefingSpeculativeDiff !== "function") return;
		const reqId = ++diffReqIdRef.current;
		setDiffLoading(true);
		setDiffError(null);
		try {
			const res = await getBriefingSpeculativeDiff(diffTargetId);
			if (!mountedRef.current || diffReqIdRef.current !== reqId) return;
			setDiffResult(res);
		} catch (err) {
			if (!mountedRef.current || diffReqIdRef.current !== reqId) return;
			setDiffError(botErrorMessage(err));
		} finally {
			if (mountedRef.current && diffReqIdRef.current === reqId) setDiffLoading(false);
		}
	}, [canQuery, diffTargetId, getBriefingSpeculativeDiff, item.speculativeBranch]);

	const handleInspectDeferredDiff = () => {
		setDiffOpen(true);
		void loadDeferredDiff();
	};

	const timeLabels = useMemo(() => ({ yesterday: t("bots.yesterday"), justNow: t("bots.justNow") }), [t]);

	if (item.status !== "pending") {
		if (!showSettled) return null;
		const outcome = item.status === "approved" ? "approved" : item.status === "expired" ? "expired" : "rejected";
		const outcomeLabel =
			item.status === "approved"
				? t("bots.card.approved")
				: item.status === "expired"
					? t("bots.card.expired")
					: t("bots.card.rejected");
		return (
			<BotChatCard
				title={item.title}
				timestamp={
					<span title={formatBotExactDateTime(item.resolvedAt ?? item.createdAt)}>
						{formatBotMessageTimestamp(item.resolvedAt ?? item.createdAt, now, timeLabels)}
					</span>
				}
				dataAttrs={{ "data-bot-card-settled": item.id }}
				settled={{
					outcome,
					outcomeLabel,
					detail: item.actionSummary ? (
						<p className="whitespace-pre-wrap break-words">{item.actionSummary}</p>
					) : undefined,
				}}
			/>
		);
	}

	const handleDecision = async (approved: boolean) => {
		if (!canQuery || busyRef.current) return;
		busyRef.current = true;
		setBusyAction(approved ? "approve" : "reject");
		setError(null);
		try {
			await resolveDeferredApproval(item.id, approved, undefined, approved ? "approved" : "rejected");
		} catch (err) {
			if (mountedRef.current) setError(botErrorMessage(err));
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusyAction(null);
		}
	};

	const busy = busyAction !== null;

	return (
		<BotChatCard
			title={item.title}
			icon={<ShieldAlert size={15} className="text-(--omp-warning)" />}
			tone="warning"
			attached={attached}
			dataAttrs={{
				"data-inline-deferred-approval": item.id,
				"data-tainted": item.tainted ? "true" : "false",
			}}
			badges={
				<>
					{sourceBotName?.trim() && (
						<span
							data-inline-card-source-bot={sourceBotName.trim()}
							className="inline-flex items-center rounded-full border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-muted)"
						>
							{t("bots.inlineCard.fromBot", { name: sourceBotName.trim() })}
						</span>
					)}
					{item.speculativeBranch && (
						<span
							data-deferred-branch={item.speculativeBranch}
							className="inline-flex items-center gap-1 rounded-full bg-(--omp-accent-dim) px-2 py-0.5 font-mono text-omp-xxs font-medium text-(--omp-accent)"
						>
							<GitBranch size={10} />
							{item.speculativeBranch}
						</span>
					)}
				</>
			}
			timestamp={
				<span title={formatBotExactDateTime(item.createdAt)}>
					{formatBotMessageTimestamp(item.createdAt, now, timeLabels)}
				</span>
			}
			actions={
				<BotCardActions>
					{item.speculativeBranch && (
						<Button
							type="button"
							size="sm"
							variant="secondary"
							data-deferred-inspect-diff={item.id}
							disabled={!canQuery}
							icon={<FileDiff size={12} />}
							onClick={handleInspectDeferredDiff}
						>
							{t("bots.inlineBriefing.inspectDiff")}
						</Button>
					)}
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-deferred-reject={item.id}
						loading={busyAction === "reject"}
						disabled={busy || !canQuery}
						onClick={() => void handleDecision(false)}
					>
						{t("bots.inlineApproval.skipForNow")}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="primary"
						data-deferred-approve={item.id}
						loading={busyAction === "approve"}
						disabled={busy || !canQuery}
						icon={busyAction === "approve" ? undefined : <Check size={12} />}
						onClick={() => void handleDecision(true)}
					>
						{t("bots.inlineApproval.approveExecute")}
					</Button>
				</BotCardActions>
			}
		>
			{item.actionSummary && (
				<p className="whitespace-pre-wrap break-words text-omp-xs leading-relaxed text-(--omp-text-secondary)">
					{item.actionSummary}
				</p>
			)}

			{item.tainted && (
				<div
					role="alert"
					data-deferred-taint-note={item.id}
					className="flex items-start gap-1.5 rounded-lg border border-(--omp-error)/35 bg-(--omp-error-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-text)"
				>
					<AlertTriangle size={13} className="mt-0.5 shrink-0 text-(--omp-error)" />
					<span className="leading-snug">
						{t("bots.inbox.taintedWarning", { provenance: item.provenance || "external" })}
					</span>
				</div>
			)}

			{error && <BotActionError message={error} onDismiss={() => setError(null)} />}
			{item.speculativeBranch && (
				<SpeculativeDiffModal
					open={workspaceActive && diffOpen}
					onClose={() => setDiffOpen(false)}
					branchName={item.speculativeBranch}
					loading={diffLoading}
					error={diffError}
					result={diffResult}
					onRetry={() => void loadDeferredDiff()}
				/>
			)}
		</BotChatCard>
	);
});

export const BotInlineHumanRequestCard = memo(function BotInlineHumanRequestCard({
	item,
	sourceBotName,
	workspaceActive: workspaceActiveProp,
	showSettled = false,
	attached = false,
}: BotInlineHumanRequestCardProps) {
	const t = useT();
	const contextWorkspaceActive = useBotWorkspaceActive();
	const workspaceActive = workspaceActiveProp ?? contextWorkspaceActive;
	const now = useMinuteTick(workspaceActive);

	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const fulfillHumanRequest = useBotHostStore(s => s.fulfillHumanRequest);
	const declineHumanRequest = useBotHostStore(s => s.declineHumanRequest);

	const canQuery = hostMode === "local" || connected || connectionState === "connected";
	const isSecret = item.kind === "secret";
	const hasValidSecretKey = !isSecret || Boolean(item.secretKeyName?.trim());

	const [secretValue, setSecretValue] = useState("");
	const [note, setNote] = useState("");
	const [alternativesOpen, setAlternativesOpen] = useState(false);
	const [busyAction, setBusyAction] = useState<"fulfill" | "decline" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const busyRef = useRef(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset sensitive local input & error when card identity changes
	useEffect(() => {
		setSecretValue("");
		setNote("");
		setAlternativesOpen(false);
		setError(null);
	}, [item.id, item.status]);

	useEffect(() => {
		if (workspaceActive === false) {
			setSecretValue("");
		}
	}, [workspaceActive]);

	const timeLabels = useMemo(() => ({ yesterday: t("bots.yesterday"), justNow: t("bots.justNow") }), [t]);
	const safeActionUrl = useMemo(() => sanitizeSafeHttpUrl(item.actionUrl), [item.actionUrl]);
	const alternatives = useMemo(
		() => (item.alternativesTried ?? []).map(entry => entry.trim()).filter(Boolean),
		[item.alternativesTried],
	);

	if (item.status !== "pending") {
		if (!showSettled) return null;
		const outcome = item.status === "fulfilled" ? "approved" : item.status === "expired" ? "expired" : "rejected";
		const outcomeLabel =
			item.status === "fulfilled"
				? isSecret
					? t("bots.card.secretSaved")
					: t("bots.card.fulfilled")
				: item.status === "expired"
					? t("bots.card.expired")
					: t("bots.card.declined");
		return (
			<BotChatCard
				title={item.title}
				timestamp={
					<span title={formatBotExactDateTime(item.resolvedAt ?? item.createdAt)}>
						{formatBotMessageTimestamp(item.resolvedAt ?? item.createdAt, now, timeLabels)}
					</span>
				}
				dataAttrs={{ "data-bot-card-settled": item.id }}
				settled={{
					outcome,
					outcomeLabel,
					detail: item.reason ? <p className="whitespace-pre-wrap break-words">{item.reason}</p> : undefined,
				}}
			/>
		);
	}

	const KindIcon = humanRequestKindIcon(item.kind);
	const kindLabel = t(`bots.inlineHumanRequest.kind.${item.kind}`);
	const secretKeyLabel = item.secretKeyName?.trim() || t("bots.inlineHumanRequest.secretLabel");
	const busy = busyAction !== null;
	const canFulfill = canQuery && !busy && hasValidSecretKey && (!isSecret || secretValue.trim().length > 0);
	const hasMetadata = Boolean(item.minimalScope?.trim() || item.estimatedCost?.trim() || alternatives.length > 0);

	const handleFulfill = async () => {
		if (!canQuery || busyRef.current || !hasValidSecretKey) return;
		const trimmedSecret = secretValue.trim();
		if (isSecret && !trimmedSecret) return;
		const trimmedNote = note.trim();
		busyRef.current = true;
		setBusyAction("fulfill");
		setError(null);
		try {
			if (isSecret) {
				await fulfillHumanRequest(item.id, { secretValue: trimmedSecret });
			} else {
				await fulfillHumanRequest(item.id, trimmedNote ? { note: trimmedNote } : {});
			}
			if (mountedRef.current) {
				setNote("");
			}
		} catch (err) {
			if (mountedRef.current) setError(botErrorMessage(err));
		} finally {
			// Immediately scrub plaintext secret from React state even on error.
			if (isSecret && mountedRef.current) {
				setSecretValue("");
			}
			busyRef.current = false;
			if (mountedRef.current) setBusyAction(null);
		}
	};

	const handleDecline = async () => {
		if (!canQuery || busyRef.current) return;
		const trimmedNote = isSecret ? "" : note.trim();
		busyRef.current = true;
		setBusyAction("decline");
		setError(null);
		try {
			await declineHumanRequest(item.id, trimmedNote || undefined);
			if (mountedRef.current) {
				setNote("");
			}
		} catch (err) {
			if (mountedRef.current) setError(botErrorMessage(err));
		} finally {
			if (isSecret && mountedRef.current) {
				setSecretValue("");
			}
			busyRef.current = false;
			if (mountedRef.current) setBusyAction(null);
		}
	};

	const accentTone = item.kind === "secret" || item.kind === "decision";

	return (
		<BotChatCard
			title={item.title}
			icon={<KindIcon size={15} className={cx(accentTone ? "text-(--omp-accent)" : "text-(--omp-warning)")} />}
			tone={accentTone ? "accent" : "warning"}
			attached={attached}
			dataAttrs={{
				"data-inline-human-request": item.id,
				"data-human-request-kind": item.kind,
			}}
			badges={
				<>
					<span
						data-human-request-kind-badge={item.kind}
						className={cx(
							"inline-flex items-center rounded-full px-2 py-0.5 text-omp-xxs font-medium",
							accentTone
								? "bg-(--omp-accent-dim) text-(--omp-accent)"
								: "bg-(--omp-warning-dim) text-(--omp-warning)",
						)}
					>
						{kindLabel}
					</span>
					{sourceBotName?.trim() && (
						<span
							data-inline-card-source-bot={sourceBotName.trim()}
							className="inline-flex items-center rounded-full border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-muted)"
						>
							{t("bots.inlineCard.fromBot", { name: sourceBotName.trim() })}
						</span>
					)}
				</>
			}
			timestamp={
				<span title={formatBotExactDateTime(item.createdAt)}>
					{formatBotMessageTimestamp(item.createdAt, now, timeLabels)}
				</span>
			}
			actions={
				<BotCardActions>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-human-request-decline={item.id}
						loading={busyAction === "decline"}
						disabled={busy || !canQuery}
						onClick={() => void handleDecline()}
					>
						{t("bots.inlineHumanRequest.decline")}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="primary"
						data-human-request-fulfill={item.id}
						loading={busyAction === "fulfill"}
						disabled={!canFulfill}
						icon={busyAction === "fulfill" ? undefined : isSecret ? <Lock size={12} /> : <Check size={12} />}
						onClick={() => void handleFulfill()}
					>
						{isSecret
							? t("bots.inlineHumanRequest.saveSecretAndContinue")
							: t("bots.inlineHumanRequest.doneContinue")}
					</Button>
				</BotCardActions>
			}
		>
			{item.reason && (
				<p className="whitespace-pre-wrap break-words text-omp-xs leading-relaxed text-(--omp-text-secondary)">
					{item.reason}
				</p>
			)}

			{/* Optional concise metadata pills (minimalScope / estimatedCost / alternativesTried) */}
			{hasMetadata && (
				<div className="flex flex-col gap-1.5">
					<div className="flex flex-wrap items-center gap-1.5">
						{item.minimalScope?.trim() && (
							<span
								data-human-request-scope={item.id}
								className="inline-flex items-center rounded-full border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2 py-0.5 text-omp-xxs text-(--omp-text-secondary)"
							>
								{t("bots.inlineHumanRequest.scope", { value: item.minimalScope.trim() })}
							</span>
						)}
						{item.estimatedCost?.trim() && (
							<span
								data-human-request-cost={item.id}
								className="inline-flex items-center rounded-full border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2 py-0.5 text-omp-xxs font-medium text-(--omp-warning)"
							>
								{t("bots.inlineHumanRequest.cost", { value: item.estimatedCost.trim() })}
							</span>
						)}
						{alternatives.length > 0 && (
							<button
								type="button"
								aria-expanded={alternativesOpen}
								data-human-request-alternatives-toggle={item.id}
								onClick={() => setAlternativesOpen(prev => !prev)}
								className="inline-flex items-center gap-1 rounded-full border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2 py-0.5 text-omp-xxs text-(--omp-muted) transition-colors hover:text-(--omp-text)"
							>
								<span>{t("bots.inlineHumanRequest.alternativesTried", { count: alternatives.length })}</span>
								{alternativesOpen ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
							</button>
						)}
					</div>
					{alternativesOpen && alternatives.length > 0 && (
						<ul
							data-human-request-alternatives-list={item.id}
							className="list-disc space-y-0.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) py-1.5 pr-2.5 pl-6 text-omp-xxs text-(--omp-text-secondary)"
						>
							{alternatives.map(alt => (
								<li key={alt} className="break-words">
									{alt}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{/* Safe external action link (http / https only) */}
			{safeActionUrl && (
				<div>
					<button
						type="button"
						title={safeActionUrl}
						data-human-request-open-url={item.id}
						onClick={() => openExternalUrl(safeActionUrl)}
						className="inline-flex items-center gap-1.5 rounded-lg border border-(--omp-border-muted) bg-(--omp-surface-subtle) px-2.5 py-1 text-omp-xxs font-medium text-(--omp-accent) transition-colors hover:border-(--omp-accent)/50 hover:bg-(--omp-selected-bg)"
					>
						<ExternalLink size={12} className="shrink-0" />
						<span>{t("bots.inlineHumanRequest.openLink")}</span>
					</button>
				</div>
			)}

			{/* Encrypted secret input OR optional note input */}
			{isSecret ? (
				<div className="flex flex-col gap-1.5">
					<label
						htmlFor={`human-req-secret-${item.id}`}
						className="font-mono text-omp-xxs font-semibold text-(--omp-text-secondary)"
					>
						{secretKeyLabel}
					</label>
					<input
						id={`human-req-secret-${item.id}`}
						type="password"
						autoComplete="off"
						spellCheck={false}
						value={secretValue}
						disabled={busy || !canQuery || !hasValidSecretKey}
						placeholder={t("bots.inlineHumanRequest.secretPlaceholder", { keyName: secretKeyLabel })}
						aria-label={secretKeyLabel}
						data-human-request-secret-input={item.id}
						onChange={event => setSecretValue(event.target.value)}
						onKeyDown={event => {
							if (event.key === "Enter" && !isImeKeyEvent(event.nativeEvent)) {
								event.preventDefault();
								if (canFulfill) void handleFulfill();
							}
						}}
						className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 font-mono text-omp-xs text-(--omp-text) placeholder:font-sans placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
					/>
					{!hasValidSecretKey && (
						<div
							role="alert"
							data-human-request-missing-secret-key={item.id}
							className="flex items-start gap-1.5 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-text)"
						>
							<AlertTriangle size={13} className="mt-0.5 shrink-0 text-(--omp-warning)" />
							<span className="leading-snug">{t("bots.inlineHumanRequest.missingSecretKey")}</span>
						</div>
					)}
					<div className="flex items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
						<Lock size={11} className="shrink-0 text-(--omp-success)" />
						<span>{t("bots.inlineHumanRequest.vaultCaption")}</span>
					</div>
				</div>
			) : (
				<input
					type="text"
					value={note}
					disabled={busy || !canQuery}
					placeholder={t("bots.inlineHumanRequest.notePlaceholder")}
					aria-label={t("bots.inlineHumanRequest.notePlaceholder")}
					data-human-request-note-input={item.id}
					onChange={event => setNote(event.target.value)}
					onKeyDown={event => {
						if (event.key === "Enter" && !isImeKeyEvent(event.nativeEvent)) {
							event.preventDefault();
							if (canFulfill) void handleFulfill();
						}
					}}
					className="h-8 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2.5 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none disabled:opacity-50"
				/>
			)}

			{error && <BotActionError message={error} onDismiss={() => setError(null)} />}
		</BotChatCard>
	);
});
