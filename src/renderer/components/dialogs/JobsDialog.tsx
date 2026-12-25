import { CornerDownRight, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { RpcAsyncJobItem, RpcJobOutput, RpcJobsResult, RpcJobTreeRow } from "../../../shared/rpc-types";
import { AnsiText } from "../../lib/ansi";
import { describeError } from "../../lib/errors";
import { cx, formatClock, formatDuration, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_SCROLL_LG } from "../../lib/preview";
import { useTabRpc } from "../../lib/tab-rpc";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Modal, Spinner } from "../common";
import { JobWidgetCard } from "./JobWidgetCard";

type JobStatusVariant = "success" | "default" | "error" | "warning";

const STATUS_VARIANT: Record<RpcAsyncJobItem["status"], JobStatusVariant> = {
	running: "success",
	completed: "default",
	failed: "error",
	cancelled: "warning",
};

function JobOutput({ job }: { job: RpcAsyncJobItem }) {
	const t = useT();
	const rpc = useTabRpc();
	const [open, setOpen] = useState(false);
	const [streamId, setStreamId] = useState("");
	const [output, setOutput] = useState<RpcJobOutput>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		if (!open) return;
		let disposed = false;
		let pending = false;
		const refresh = async () => {
			if (pending || document.visibilityState === "hidden") return;
			pending = true;
			try {
				const response = await rpc.command({
					type: "inspect_job_output",
					jobId: job.id,
					streamId: streamId || undefined,
				});
				if (!response.success) throw new Error(response.error);
				if (!disposed) {
					const data = response.data as RpcJobOutput;
					if (streamId && !data.streams?.some(stream => stream.id === streamId)) setStreamId("");
					setOutput(data);
					setError(undefined);
				}
			} catch (cause) {
				if (!disposed) setError(describeError(cause));
			} finally {
				pending = false;
			}
		};
		void refresh();
		const poll = job.status === "running" ? window.setInterval(refresh, 2000) : undefined;
		document.addEventListener("visibilitychange", refresh);
		return () => {
			disposed = true;
			window.clearInterval(poll);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [job.id, job.status, open, rpc, streamId]);
	const text = output ? output.text : (job.errorPreview ?? job.resultPreview);
	const isFailed = job.status === "failed";
	return (
		<details className="mt-2 text-omp-sm" onToggle={event => setOpen(event.currentTarget.open)}>
			<summary className={cx("cursor-pointer", isFailed && "text-[var(--omp-error)]")}>{t("jobs.output")}</summary>
			{open && (
				<>
					{Boolean(output?.streams.length) && (
						<select
							className="max-w-full rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-2 py-1 text-omp-xs"
							value={streamId}
							aria-label={t("jobs.output")}
							onChange={event => {
								setStreamId(event.target.value);
								setOutput(current => current && { ...current, text: "", truncated: false });
							}}
						>
							<option value="">{t("jobs.commandOutput")}</option>
							{output?.streams.map(stream => (
								<option key={stream.id} value={stream.id}>
									{sanitizeToolText(
										stream.kind === "file" ? stream.consumer : `${stream.producer} → ${stream.consumer}`,
									)}
								</option>
							))}
						</select>
					)}
					{error && (
						<p role="alert" className="text-[var(--omp-error)]">
							{error}
						</p>
					)}
					<pre
						className={cx(
							`${PREVIEW_SCROLL_LG} whitespace-pre-wrap break-words`,
							isFailed && "text-[var(--omp-error)]",
						)}
					>
						<AnsiText text={(text ?? (output ? t("jobs.outputUnavailable") : "")).replace(/\t/g, "    ")} />
					</pre>
					{(output?.truncated ?? job.previewTruncated) && <p>{t("diffPanel.previewLimited")}</p>}
				</>
			)}
		</details>
	);
}

/**
 * Native /jobs: async background jobs owned by the session — running first,
 * then recent, exactly the snapshot ordering the agent sends. Rows render
 * the job object's own fields (id, type, status, elapsed time, label). When
 * the sidecar sends the job tree, subagent jobs nest under the task that runs
 * them, in the agent's display order.
 */
export function JobsDialog() {
	const t = useT();
	const rpc = useTabRpc();
	const [updatedAt, setUpdatedAt] = useState<number | null>(null);
	const [now, setNow] = useState(Date.now);
	const open = useUiStore(state => state.jobsOpen);
	const close = useUiStore(state => state.closeJobs);
	const [jobs, setJobs] = useState<RpcAsyncJobItem[]>([]);
	const [tree, setTree] = useState<RpcJobTreeRow[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
	const cancellingRef = useRef<Set<string>>(new Set());
	const openGenRef = useRef(0);

	useEffect(() => {
		const gen = ++openGenRef.current;
		cancellingRef.current = new Set();
		setCancellingIds(new Set());
		if (!open) return;
		let cancelled = false;
		let pending = false;
		setNow(Date.now());
		setJobs([]);
		setTree(null);
		setUpdatedAt(null);
		setError(null);
		setLoading(true);
		const refresh = async () => {
			if (pending || document.visibilityState === "hidden") return;
			pending = true;
			try {
				const response = await rpc.getJobs();
				if (cancelled || openGenRef.current !== gen) return;
				if (!response.success) throw new Error(response.error);
				const result = response.data as RpcJobsResult;
				setJobs(result.jobs);
				setTree(result.tree ?? null);
				setUpdatedAt(Date.now());
				setError(null);
			} catch (cause) {
				if (!cancelled && openGenRef.current === gen) setError(describeError(cause));
			} finally {
				pending = false;
				if (!cancelled && openGenRef.current === gen) setLoading(false);
			}
		};
		void refresh();
		const poll = window.setInterval(() => void refresh(), 2000);
		const clock = window.setInterval(() => setNow(Date.now()), 1000);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			cancelled = true;
			openGenRef.current += 1;
			window.clearInterval(poll);
			window.clearInterval(clock);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [open, rpc]);

	const handleCancelJob = async (jobId: string) => {
		if (cancellingRef.current.has(jobId)) return;
		const gen = openGenRef.current;
		const originRpc = rpc;
		cancellingRef.current.add(jobId);
		setCancellingIds(prev => {
			const next = new Set(prev);
			next.add(jobId);
			return next;
		});
		try {
			const response = await originRpc.cancelJob(jobId);
			if (openGenRef.current !== gen) return;
			if (!response.success) throw new Error(response.error);
			const cancelled = (response.data as { cancelled?: boolean } | undefined)?.cancelled;
			if (cancelled === false) {
				toast({ variant: "info", message: t("jobs.stopSkipped") });
			}
			const refreshed = await originRpc.getJobs();
			if (openGenRef.current !== gen) return;
			if (refreshed.success) {
				const result = refreshed.data as RpcJobsResult;
				setJobs(result.jobs);
				setTree(result.tree ?? null);
				setUpdatedAt(Date.now());
			}
		} catch (cause) {
			if (openGenRef.current === gen) {
				setError(describeError(cause));
			}
		} finally {
			if (openGenRef.current === gen) {
				cancellingRef.current.delete(jobId);
				setCancellingIds(prev => {
					if (!prev.has(jobId)) return prev;
					const next = new Set(prev);
					next.delete(jobId);
					return next;
				});
			}
		}
	};

	const isRunning = (job: RpcAsyncJobItem) => job.status === "running" || job.cancellationPending === true;
	const running = jobs.filter(isRunning);
	const recent = jobs.filter(job => !isRunning(job));
	const treeJobs = tree?.flatMap(row => (row.job ? [row.job] : [])) ?? [];
	const total = tree ? treeJobs.length : jobs.length;

	const indent = (depth: number) => (depth > 0 ? { paddingLeft: `${0.75 + (depth - 1) * 1.25}rem` } : undefined);
	const nestMark = (depth: number) =>
		depth > 0 ? <CornerDownRight aria-hidden className="shrink-0 text-(--omp-dim)" size={12} /> : null;

	const renderJob = (job: RpcAsyncJobItem, depth = 0, agentId?: string) => {
		const isFailed = job.status === "failed";
		const isCancelled = job.status === "cancelled" || job.cancellationPending === true;
		const badgeVariant: JobStatusVariant = job.cancellationPending ? "warning" : STATUS_VARIANT[job.status];
		return (
			<div
				className={cx(
					"px-3 py-2",
					isFailed &&
						"border-l-2 border-l-[var(--omp-error)] bg-[color-mix(in_srgb,var(--omp-error)_5%,transparent)]",
					!isFailed &&
						isCancelled &&
						"border-l-2 border-l-[var(--omp-warning)] bg-[color-mix(in_srgb,var(--omp-warning)_5%,transparent)]",
				)}
				data-job-status={job.status}
				key={job.id}
				style={indent(depth)}
			>
				<div className="flex flex-wrap items-center gap-2">
					{nestMark(depth)}
					<span
						className={cx(
							"shrink-0 whitespace-nowrap font-mono text-omp-xs",
							isFailed
								? "text-[var(--omp-error)]"
								: isCancelled
									? "text-[var(--omp-warning)]"
									: "text-(--omp-dim)",
						)}
					>
						[{job.id}]
					</span>
					<span className="shrink-0 text-omp-xs font-medium text-(--omp-text)">{t(`jobs.type.${job.type}`)}</span>
					<Badge dot pulse={job.status === "running" && !job.cancellationPending} variant={badgeVariant}>
						{t(job.cancellationPending ? "jobs.cancelling" : `jobs.status.${job.status}`)}
					</Badge>
					{job.status === "running" &&
					typeof job.completionPercent === "number" &&
					Number.isFinite(job.completionPercent) ? (
						<span className="shrink-0 font-mono text-omp-xs tabular-nums text-(--omp-dim)">
							{Math.max(0, Math.min(100, Math.round(job.completionPercent)))}%
						</span>
					) : null}
					{agentId && agentId !== job.id ? (
						<span className="min-w-0 truncate font-mono text-omp-xs text-(--omp-dim)">{agentId}</span>
					) : null}
					<span className="ml-auto shrink-0 text-omp-xs tabular-nums text-(--omp-dim)">
						{job.status === "running" || job.cancellationPending || job.endedAt !== undefined
							? formatDuration(Math.max(0, (job.endedAt ?? now) - job.startTime))
							: t("jobs.durationUnavailable")}
					</span>
					{job.status === "running" && !job.cancellationPending && (
						<button
							type="button"
							data-cancel-job={job.id}
							disabled={cancellingIds.has(job.id)}
							onClick={() => void handleCancelJob(job.id)}
							title={t("jobs.stop")}
							aria-label={t("jobs.stop")}
							className="omp-pressable inline-flex shrink-0 items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-muted) hover:border-(--omp-error) hover:text-(--omp-error) disabled:opacity-50"
						>
							<Square size={9} />
							<span>{t("jobs.stop")}</span>
						</button>
					)}
				</div>
				{job.intent ? (
					<div data-job-intent="" className="mt-0.5 break-words text-omp-sm text-(--omp-text)">
						{job.intent}
					</div>
				) : null}
				{job.caption ? (
					<div data-job-caption="" className="mt-0.5 break-words text-omp-xs text-(--omp-text-secondary) italic">
						{job.caption}
					</div>
				) : null}
				<div
					className={cx(
						"mt-0.5 break-words whitespace-pre-wrap text-omp-xs",
						isFailed ? "text-[var(--omp-error)]" : isCancelled ? "text-[var(--omp-warning)]" : "text-(--omp-dim)",
						job.intent && "font-mono",
					)}
					title={job.command && job.command !== job.label ? job.command : undefined}
				>
					{job.label}
				</div>
				{job.widget ? <JobWidgetCard widget={job.widget} /> : null}
				{job.type === "bash" ? (
					<JobOutput job={job} />
				) : (
					(job.resultPreview || job.errorPreview) && (
						<details className="mt-2 text-omp-sm">
							<summary className={cx("cursor-pointer", isFailed && "text-[var(--omp-error)]")}>
								{t("jobs.result")}
							</summary>
							<pre
								className={cx(
									`${PREVIEW_SCROLL_LG} whitespace-pre-wrap break-words`,
									isFailed && "text-[var(--omp-error)]",
								)}
							>
								<AnsiText text={(job.errorPreview ?? job.resultPreview ?? "").replace(/\t/g, "    ")} />
							</pre>
							{job.previewTruncated && <p>{t("diffPanel.previewLimited")}</p>}
						</details>
					)
				)}
			</div>
		);
	};

	return (
		<Modal dockable onClose={close} open={open} size="lg" title={t("jobs.title")}>
			{updatedAt && (
				<p className="mb-2 text-omp-xs text-(--omp-dim)">{t("jobs.updated", { time: formatClock(updatedAt) })}</p>
			)}
			{error && (
				<p role="alert" className="text-omp-sm text-(--omp-error)">
					{t("jobs.error")}: {error}
				</p>
			)}
			{loading ? (
				<div className="flex items-center justify-center gap-2 py-8 text-omp-md text-(--omp-dim)">
					<Spinner size="sm" /> {t("jobs.loading")}
				</div>
			) : total === 0 && !error ? (
				<div className="space-y-2 py-4">
					<div className="text-omp-md text-(--omp-text)">{t("jobs.empty")}</div>
					<div className="text-omp-xs text-(--omp-dim)">{t("jobs.emptyHint")}</div>
				</div>
			) : tree ? (
				<section>
					<div className="mb-1.5 flex items-center gap-2">
						<span className="text-omp-xs font-semibold text-(--omp-text)">{t("jobs.tree")}</span>
						<Badge variant="muted">{t("jobs.runningCount", { count: treeJobs.filter(isRunning).length })}</Badge>
					</div>
					<div className="divide-y divide-(--omp-border-muted) rounded-lg border border-(--omp-border-muted)">
						{tree.map(row =>
							row.job ? (
								renderJob(row.job, row.depth, row.agentId)
							) : (
								<div
									className="flex items-center gap-2 px-3 py-2"
									key={`agent:${row.agentId}`}
									style={indent(row.depth)}
								>
									{nestMark(row.depth)}
									<Badge variant="muted">{t("jobs.subagent")}</Badge>
									<span className="truncate font-mono text-omp-xs text-(--omp-text)">{row.agentId}</span>
								</div>
							),
						)}
					</div>
				</section>
			) : (
				<div className="space-y-4">
					{running.length > 0 ? (
						<section>
							<div className="mb-1.5 flex items-center gap-2">
								<span className="text-omp-xs font-semibold text-(--omp-text)">{t("jobs.running")}</span>
								<Badge variant="muted">{running.length}</Badge>
							</div>
							<div className="divide-y divide-(--omp-border-muted) rounded-lg border border-(--omp-border-muted)">
								{running.map(job => renderJob(job))}
							</div>
						</section>
					) : null}
					{recent.length > 0 ? (
						<section>
							<div className="mb-1.5 flex items-center gap-2">
								<span className="text-omp-xs font-semibold text-(--omp-text)">{t("jobs.recentLimited")}</span>
								<Badge variant="muted">{recent.length}</Badge>
							</div>
							<div className="divide-y divide-(--omp-border-muted) rounded-lg border border-(--omp-border-muted)">
								{recent.map(job => renderJob(job))}
							</div>
						</section>
					) : null}
				</div>
			)}
		</Modal>
	);
}
