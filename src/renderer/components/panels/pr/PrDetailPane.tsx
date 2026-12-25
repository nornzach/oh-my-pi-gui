/**
 * PR detail pane (plan/21): header card (title/badges/branches/actions),
 * collapsible markdown body, checks list, and the files index with per-file
 * lazy DiffView expansion. Diff text loads on first expand via pr_diff —
 * the wire stays small and closed files cost nothing.
 */

import {
	Check,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Circle,
	ExternalLink,
	GitBranch,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	MessageSquare,
	RefreshCw,
	Sparkles,
	XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { IpcPrComment, IpcPrReviewEntry } from "../../../../shared/ipc-types";
import { DiffView } from "../../../lib/diff";
import { describeError } from "../../../lib/errors";
import { formatTimeAgo } from "../../../lib/format";
import { useT } from "../../../lib/i18n";
import { MarkdownRenderer } from "../../../lib/markdown";
import { usePrCenterStore } from "../../../stores/pr-center";
import { useTabsStore } from "../../../stores/tabs";
import { toast } from "../../../stores/toast";
import { useUiStore } from "../../../stores/ui";
import { Badge, Button, ConfirmDialog, Spinner } from "../../common";

const BODY_COLLAPSE_LINES = 12;

function checkIcon(conclusion: string | null, status: string) {
	if (conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED") {
		return <CheckCircle2 size={12} className="shrink-0 text-(--omp-success)" />;
	}
	if (conclusion) return <XCircle size={12} className="shrink-0 text-(--omp-error)" />;
	if (status === "IN_PROGRESS" || status === "QUEUED")
		return <Circle size={9} className="shrink-0 fill-current text-(--omp-warning)" />;
	return <Circle size={12} className="shrink-0 text-(--omp-dim)" />;
}

function FileRow({ path, additions, deletions }: { path: string; additions: number; deletions: number }) {
	const t = useT();
	const expanded = usePrCenterStore(state => state.expandedFiles[path]);
	return (
		<div className="rounded-md border border-(--omp-border-muted)">
			<button
				type="button"
				onClick={() => void usePrCenterStore.getState().toggleFile(path)}
				className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-(--omp-selected-bg)"
			>
				{expanded ? (
					<ChevronDown size={11} className="shrink-0" />
				) : (
					<ChevronRight size={11} className="shrink-0" />
				)}
				<span className="min-w-0 flex-1 truncate font-mono text-omp-sm text-(--omp-text)">{path}</span>
				<span className="shrink-0 text-omp-xs text-(--omp-success)">+{additions}</span>
				<span className="shrink-0 text-omp-xs text-(--omp-error)">-{deletions}</span>
			</button>
			{expanded?.phase === "loading" && (
				<div className="flex items-center gap-2 border-t border-(--omp-border-muted) px-3 py-2 text-omp-sm text-(--omp-dim)">
					<Spinner size="sm" /> {t("prCenter.diffLoading")}
				</div>
			)}
			{expanded?.phase === "error" && (
				<div className="border-t border-(--omp-border-muted) px-3 py-2 text-omp-sm text-(--omp-error)">
					{t("prCenter.diffFailed")}
				</div>
			)}
			{expanded?.phase === "ready" && (
				<div className="overflow-x-auto border-t border-(--omp-border-muted) bg-(--omp-code-bg) py-1">
					<DiffView diff={expanded.diff} filePath={path} />
				</div>
			)}
		</div>
	);
}

export function PrDetailPane({ onCreateOpen }: { onCreateOpen: () => void }) {
	const t = useT();
	const detail = usePrCenterStore(state => state.detail);
	const detailLoading = usePrCenterStore(state => state.detailLoading);
	const checkingOut = usePrCenterStore(state => state.checkingOut);
	const listState = usePrCenterStore(state => state.listState);
	const selected = usePrCenterStore(state => state.selected);
	const repo = usePrCenterStore(state => state.repo);
	const repoSlug = repo?.available ? repo.repo : undefined;
	const error = usePrCenterStore(state => state.error);
	const activeTabId = useTabsStore(state => state.activeTabId);
	const [bodyExpanded, setBodyExpanded] = useState(false);
	const hasPrOps = typeof window.omp?.pr?.comments === "function";
	const [comments, setComments] = useState<IpcPrComment[]>([]);
	const [reviews, setReviews] = useState<IpcPrReviewEntry[]>([]);
	const [prState, setPrState] = useState<string | null>(null);
	const [commentsLoading, setCommentsLoading] = useState(false);
	const [commentsError, setCommentsError] = useState<string | null>(null);
	const [reviewBody, setReviewBody] = useState("");
	const [reviewBusy, setReviewBusy] = useState(false);
	const reviewBusyRef = useRef(false);
	const [mergeMethod, setMergeMethod] = useState<"squash" | "merge" | "rebase">("squash");
	const [confirmMerge, setConfirmMerge] = useState(false);
	const commentsReqRef = useRef(0);
	const selectedPrRef = useRef<number | null>(null);
	selectedPrRef.current = detail?.number ?? null;

	const loadComments = useCallback(
		async (prNumber: number) => {
			if (!hasPrOps) return;
			const reqId = ++commentsReqRef.current;
			setCommentsLoading(true);
			setCommentsError(null);
			try {
				const res = await window.omp.pr.comments(prNumber, activeTabId ?? undefined, repoSlug);
				if (reqId !== commentsReqRef.current || selectedPrRef.current !== prNumber) return;
				if (res.ok) {
					setComments(res.comments);
					setReviews(res.reviews);
					setPrState(res.state ?? null);
					setCommentsError(null);
				} else {
					setCommentsError(res.error ?? t("common.unknownError"));
				}
			} catch (cause) {
				if (reqId === commentsReqRef.current && selectedPrRef.current === prNumber) {
					setCommentsError(describeError(cause));
				}
			} finally {
				if (reqId === commentsReqRef.current) setCommentsLoading(false);
			}
		},
		[hasPrOps, activeTabId, repoSlug, t],
	);

	useEffect(() => {
		commentsReqRef.current += 1;
		setComments([]);
		setReviews([]);
		setPrState(null);
		setCommentsLoading(false);
		setCommentsError(null);
		setReviewBody("");
		setBodyExpanded(false);
		setConfirmMerge(false);
		if (detail?.number && hasPrOps) {
			void loadComments(detail.number);
		}
	}, [detail?.number, hasPrOps, loadComments]);

	const handleReviewWithAi = () => {
		if (!detail) return;
		const prompt = t("prCenter.reviewWithAiPrompt", {
			number: String(detail.number),
			title: detail.title,
			head: detail.headRefName,
			base: detail.baseRefName,
		});
		const EventCtor = (typeof window !== "undefined" && window.CustomEvent) || CustomEvent;
		window.dispatchEvent(
			new EventCtor("omp:insert-mention", {
				detail: { rawText: prompt, tabId: activeTabId ?? undefined },
			}),
		);
		useUiStore.getState().returnToConversation();
	};

	const submitReview = async (action: "approve" | "request-changes" | "comment") => {
		if (!detail || !hasPrOps || reviewBusyRef.current) return;
		if ((action === "request-changes" || action === "comment") && !reviewBody.trim()) {
			toast({ variant: "warning", message: t("prCenter.reviewBodyRequired") });
			return;
		}
		const targetNumber = detail.number;
		const body = reviewBody;
		reviewBusyRef.current = true;
		setReviewBusy(true);
		try {
			const res = await window.omp.pr.review(targetNumber, action, body, activeTabId ?? undefined, repoSlug);
			if (!res.ok) {
				toast({
					variant: "error",
					title: t("prCenter.reviewFailed"),
					message: res.error ?? t("common.unknownError"),
				});
				return;
			}
			if (selectedPrRef.current === targetNumber) setReviewBody("");
			toast({ variant: "success", message: t("prCenter.reviewSubmitted") });
			if (selectedPrRef.current === targetNumber) {
				await Promise.allSettled([
					loadComments(targetNumber),
					usePrCenterStore.getState().refreshDetail(targetNumber),
				]);
			}
			void usePrCenterStore.getState().refresh();
		} catch (cause) {
			toast({ variant: "error", title: t("prCenter.reviewFailed"), message: describeError(cause) });
		} finally {
			reviewBusyRef.current = false;
			setReviewBusy(false);
		}
	};

	const doMerge = async () => {
		setConfirmMerge(false);
		if (!detail || !hasPrOps || reviewBusyRef.current) return;
		const targetNumber = detail.number;
		reviewBusyRef.current = true;
		setReviewBusy(true);
		try {
			const res = await window.omp.pr.merge(targetNumber, mergeMethod, activeTabId ?? undefined, repoSlug);
			if (!res.ok) {
				toast({
					variant: "error",
					title: t("prCenter.mergeFailed"),
					message: res.error ?? t("common.unknownError"),
				});
				return;
			}
			toast({ variant: "success", message: t("prCenter.merged", { number: String(targetNumber) }) });
			if (selectedPrRef.current === targetNumber) {
				setPrState("MERGED");
				if (usePrCenterStore.getState().listState === "open") {
					usePrCenterStore.setState({ selected: null, detail: null, expandedFiles: {} });
				} else {
					void usePrCenterStore.getState().select(targetNumber);
				}
			}
			void usePrCenterStore.getState().refresh();
		} catch (cause) {
			toast({ variant: "error", title: t("prCenter.mergeFailed"), message: describeError(cause) });
		} finally {
			reviewBusyRef.current = false;
			setReviewBusy(false);
		}
	};

	if (selected === null) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-3 text-center">
				<GitPullRequestDraft size={28} className="text-(--omp-dim)" />
				<p className="text-omp-md text-(--omp-dim)">{t("prCenter.noSelection")}</p>
				<Button variant="secondary" size="sm" onClick={onCreateOpen}>
					{t("prCenter.create")}
				</Button>
			</div>
		);
	}
	// A selected PR whose detail read failed must not sit on "Loading…" forever.
	if (detailLoading || (!detail && !error)) {
		return (
			<div className="flex h-full items-center justify-center gap-2 text-omp-md text-(--omp-dim)">
				<Spinner size="sm" /> {t("prCenter.loading")}
			</div>
		);
	}
	if (!detail) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-3 text-center">
				<p role="alert" className="max-w-sm text-omp-md text-(--omp-error)">
					{error}
				</p>
				<Button
					icon={<RefreshCw size={12} />}
					onClick={() => void usePrCenterStore.getState().select(selected)}
					size="sm"
					variant="secondary"
				>
					{t("common.retry")}
				</Button>
			</div>
		);
	}

	const bodyLines = detail.body.split("\n");
	const collapsible = bodyLines.length > BODY_COLLAPSE_LINES;
	const shownBody = bodyExpanded || !collapsible ? detail.body : bodyLines.slice(0, BODY_COLLAPSE_LINES).join("\n");

	return (
		// Keyed on the selection so switching PRs replays the entrance instead of
		// mutating the previous PR's body in place, and resets the local body
		// expansion that belongs to the PR being left behind.
		<div key={selected} className="flex flex-col gap-4 p-4">
			{/* Header card */}
			<div className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) bg-transparent p-3">
				<div className="flex items-start gap-2">
					{detail.isDraft ? (
						<GitPullRequestDraft size={14} className="mt-0.5 shrink-0 text-(--omp-muted)" />
					) : prState === "MERGED" ? (
						<GitMerge size={14} className="mt-0.5 shrink-0 text-(--omp-accent)" />
					) : prState === "CLOSED" ? (
						<GitPullRequestClosed size={14} className="mt-0.5 shrink-0 text-(--omp-error)" />
					) : (
						<GitPullRequest size={14} className="mt-0.5 shrink-0 text-(--omp-success)" />
					)}
					<h2 className="min-w-0 flex-1 text-omp-lg font-medium leading-snug text-(--omp-text)">
						<span className="text-(--omp-dim)">#{detail.number}</span> {detail.title}
					</h2>
					{detail.isDraft && (
						<span className="shrink-0 rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xs text-(--omp-muted)">
							{t("prCenter.draft")}
						</span>
					)}
				</div>
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-omp-sm text-(--omp-dim)">
					<span className="text-(--omp-muted)">@{detail.authorLogin}</span>
					<span>·</span>
					<GitBranch size={10} className="shrink-0" />
					<span className="font-mono">{detail.headRefName}</span>
					<span>→</span>
					<span className="font-mono">{detail.baseRefName}</span>
					<span>·</span>
					<span className="text-(--omp-success)">+{detail.additions}</span>
					<span className="text-(--omp-error)">-{detail.deletions}</span>
					{detail.reviewDecision && (
						<>
							<span>·</span>
							<span>{detail.reviewDecision.toLowerCase().replace(/_/g, " ")}</span>
						</>
					)}
				</div>
				<div className="mt-1 flex flex-wrap items-center gap-2">
					<Button
						variant="secondary"
						size="sm"
						disabled={!/^https?:\/\//i.test(detail.url)}
						onClick={() => {
							if (/^https?:\/\//i.test(detail.url)) void window.omp.system.openExternal(detail.url);
						}}
					>
						<ExternalLink size={11} /> {t("prCenter.openInBrowser")}
					</Button>
					<Button
						variant="primary"
						size="sm"
						disabled={checkingOut !== null}
						loading={checkingOut === detail.number}
						onClick={() => void usePrCenterStore.getState().checkout(detail.number)}
					>
						<GitBranch size={11} /> {t("prCenter.checkout")}
					</Button>
					<Button variant="secondary" size="sm" onClick={handleReviewWithAi}>
						<Sparkles size={11} /> {t("prCenter.reviewWithAi")}
					</Button>
					{hasPrOps &&
						!detail.isDraft &&
						(listState === "open" ? prState !== "CLOSED" && prState !== "MERGED" : prState === "OPEN") && (
							<div className="ml-auto flex items-center gap-1">
								<select
									aria-label={t("prCenter.mergeMethod")}
									className="rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1 text-omp-xs text-(--omp-text) outline-none"
									disabled={reviewBusy}
									onChange={e => setMergeMethod(e.target.value as "squash" | "merge" | "rebase")}
									value={mergeMethod}
								>
									<option value="squash">{t("prCenter.mergeMethodSquash")}</option>
									<option value="merge">{t("prCenter.mergeMethodMerge")}</option>
									<option value="rebase">{t("prCenter.mergeMethodRebase")}</option>
								</select>
								<Button
									disabled={reviewBusy}
									onClick={() => setConfirmMerge(true)}
									size="sm"
									variant="secondary"
								>
									<GitMerge size={11} /> {t("prCenter.merge")}
								</Button>
							</div>
						)}
				</div>
			</div>

			{/* Body */}
			{detail.body.trim().length > 0 && (
				<section>
					<h3 className="mb-1.5 text-omp-sm font-medium text-(--omp-dim)">{t("prCenter.section.body")}</h3>
					<div className="rounded-lg border border-(--omp-border-muted) p-3 text-omp-md">
						<MarkdownRenderer content={shownBody} />
						{collapsible && (
							<button
								type="button"
								onClick={() => setBodyExpanded(expanded => !expanded)}
								className="mt-1.5 text-omp-sm text-(--omp-accent) hover:underline"
							>
								{bodyExpanded
									? t("prCenter.collapse")
									: t("prCenter.expand", { count: String(bodyLines.length - BODY_COLLAPSE_LINES) })}
							</button>
						)}
					</div>
				</section>
			)}

			{/* Checks */}
			{detail.checks.length > 0 && (
				<section>
					<h3 className="mb-1.5 text-omp-sm font-medium text-(--omp-dim)">
						{t("prCenter.section.checks", { count: String(detail.checks.length) })}
					</h3>
					<div className="flex flex-col gap-0.5 rounded-lg border border-(--omp-border-muted) p-2">
						{detail.checks.map((check, index) => (
							<div key={`${check.name}-${index}`} className="flex items-center gap-2 px-1 py-0.5 text-omp-sm">
								{checkIcon(check.conclusion, check.status)}
								<span className="min-w-0 truncate text-(--omp-text)">{check.name}</span>
								<span className="ml-auto shrink-0 text-omp-xs text-(--omp-dim)">
									{check.conclusion ?? check.status}
								</span>
							</div>
						))}
					</div>
				</section>
			)}

			{/* Files */}
			<section>
				<h3 className="mb-1.5 text-omp-sm font-medium text-(--omp-dim)">
					{t("prCenter.section.files", { count: String(detail.files.length) })}
				</h3>
				<div className="flex flex-col gap-1.5">
					{detail.files.map(file => (
						<FileRow key={file.path} path={file.path} additions={file.additions} deletions={file.deletions} />
					))}
				</div>
			</section>

			{/* Discussion & Review */}
			{hasPrOps && (
				<section className="flex flex-col gap-2">
					<div className="flex items-center justify-between">
						<h3 className="text-omp-sm font-medium text-(--omp-dim)">
							{t("prCenter.section.discussion", { count: String(reviews.length + comments.length) })}
						</h3>
						{commentsLoading && <Spinner size="sm" />}
					</div>
					{commentsError && (
						<div className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-error)/40 bg-(--omp-error)/5 px-3 py-2 text-omp-xs text-(--omp-error)">
							<span className="min-w-0 truncate">{commentsError}</span>
							<Button
								size="sm"
								variant="ghost"
								disabled={commentsLoading}
								onClick={() => void loadComments(detail.number)}
							>
								{t("common.retry")}
							</Button>
						</div>
					)}
					{(reviews.length > 0 || comments.length > 0) && (
						<div className="flex flex-col gap-2">
							{reviews.map(review => (
								<div
									key={review.id}
									className="rounded-lg border border-(--omp-border-muted) px-3 py-2 text-omp-sm"
								>
									<div className="mb-1 flex flex-wrap items-center gap-2 text-omp-xs text-(--omp-dim)">
										<span className="font-medium text-(--omp-text)">@{review.author}</span>
										<Badge
											variant={
												review.state === "APPROVED"
													? "success"
													: review.state === "CHANGES_REQUESTED"
														? "error"
														: "default"
											}
										>
											{review.state.toLowerCase().replace(/_/g, " ")}
										</Badge>
										{review.submittedAt && <span>{formatTimeAgo(review.submittedAt)}</span>}
									</div>
									{review.body.trim() && <MarkdownRenderer content={review.body} />}
								</div>
							))}
							{comments.map(comment => (
								<div
									key={comment.id}
									className="rounded-lg border border-(--omp-border-muted) px-3 py-2 text-omp-sm"
								>
									<div className="mb-1 flex items-center gap-2 text-omp-xs text-(--omp-dim)">
										<span className="font-medium text-(--omp-text)">@{comment.author}</span>
										{comment.createdAt && <span>{formatTimeAgo(comment.createdAt)}</span>}
									</div>
									<MarkdownRenderer content={comment.body} />
								</div>
							))}
						</div>
					)}
					<div className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) p-3">
						<textarea
							aria-label={t("prCenter.reviewPlaceholder")}
							className="min-h-16 w-full resize-y rounded border border-(--omp-border) bg-transparent p-2 text-omp-sm text-(--omp-text) outline-none focus:border-(--omp-accent)"
							disabled={reviewBusy}
							onChange={e => setReviewBody(e.target.value)}
							placeholder={t("prCenter.reviewPlaceholder")}
							rows={3}
							value={reviewBody}
						/>
						<div className="flex flex-wrap items-center justify-end gap-1.5">
							<Button
								disabled={reviewBusy || !reviewBody.trim()}
								onClick={() => void submitReview("comment")}
								size="sm"
								variant="secondary"
							>
								<MessageSquare size={11} /> {t("prCenter.action.comment")}
							</Button>
							<Button
								disabled={reviewBusy || !reviewBody.trim()}
								onClick={() => void submitReview("request-changes")}
								size="sm"
								variant="danger"
							>
								<XCircle size={11} /> {t("prCenter.action.requestChanges")}
							</Button>
							<Button
								disabled={reviewBusy}
								onClick={() => void submitReview("approve")}
								size="sm"
								variant="primary"
							>
								<Check size={11} /> {t("prCenter.action.approve")}
							</Button>
						</div>
					</div>
				</section>
			)}
			<ConfirmDialog
				confirmLabel={t("prCenter.merge")}
				message={t("prCenter.mergeConfirm", {
					number: String(detail.number),
					method: mergeMethod,
				})}
				onCancel={() => setConfirmMerge(false)}
				onConfirm={() => void doMerge()}
				open={confirmMerge}
				title={t("prCenter.merge")}
			/>
		</div>
	);
}
