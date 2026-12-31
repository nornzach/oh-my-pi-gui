import { ChevronRight, Code2, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import { OutputText } from "../../lib/ansi";
import {
	cx,
	extractImageDataUrls,
	formatDuration,
	resultDetails,
	resultText,
	sanitizeToolText,
} from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_SCROLL_SM } from "../../lib/preview";
import { CodeBlock } from "../chat/CodeBlock";
import { FileAttachmentCard } from "../common/FileAttachmentCard";
import { InlineAudioFileAttachment, InlineImageFileAttachment, InlineVideoAttachment } from "../common/MediaAttachment";
import { ResultImages } from "./ResultImages";
import type { ToolRendererProps } from "./ToolCard";

interface EvalHelperSummary {
	readonly op: string;
	readonly target?: string;
	readonly fact?: string;
	readonly failed: boolean;
	readonly error?: string;
	readonly heading?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value != null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function strField(rec: Record<string, unknown>, key: string): string | undefined {
	const value = rec[key];
	return typeof value === "string" && value.trim().length > 0 ? sanitizeToolText(value.trim()) : undefined;
}

function numField(rec: Record<string, unknown>, key: string): number | undefined {
	const value = rec[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function truncateLine(value: string, max = 140): string {
	const single = value.replace(/\s+/g, " ").trim();
	return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

function summarizeStatusEvent(raw: unknown): EvalHelperSummary | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const op = strField(rec, "op");
	if (!op) return undefined;

	const error = strField(rec, "error");
	const exitCode = numField(rec, "exitCode");
	const failed = rec.hasError === true || Boolean(error) || (exitCode !== undefined && exitCode !== 0);

	if (op === "phase") {
		const title = strField(rec, "title") ?? strField(rec, "detail") ?? strField(rec, "name");
		return title ? { op, target: truncateLine(title), failed: false, heading: true } : undefined;
	}

	const target =
		strField(rec, "path") ??
		strField(rec, "command") ??
		strField(rec, "cmd") ??
		strField(rec, "pattern") ??
		strField(rec, "query") ??
		strField(rec, "detail") ??
		strField(rec, "message") ??
		strField(rec, "url") ??
		strField(rec, "name");

	const facts: string[] = [];
	if (exitCode !== undefined && exitCode !== 0) facts.push(`exit ${exitCode}`);
	const count = numField(rec, "count");
	if (count !== undefined) facts.push(String(count));
	const chars = numField(rec, "chars");
	if (chars !== undefined) facts.push(`${chars.toLocaleString()} chars`);
	const durationMs = numField(rec, "durationMs");
	if (durationMs !== undefined && durationMs >= 10) facts.push(formatDuration(durationMs));

	return {
		op,
		target: target ? truncateLine(target) : undefined,
		fact: facts.length > 0 ? facts.join(" · ") : undefined,
		failed,
		error: error ? truncateLine(error, 160) : undefined,
	};
}

function extractHelperCalls(details: Record<string, unknown> | undefined): {
	events: EvalHelperSummary[];
	elided: number;
	notice?: string;
	asyncState?: { state: string; jobId: string };
} {
	if (!details) return { events: [], elided: 0 };
	const rawEvents: unknown[] = [];
	let elided = 0;

	if (Array.isArray(details.cells) && details.cells.length > 0) {
		for (const rawCell of details.cells) {
			const cell = asRecord(rawCell);
			if (!cell) continue;
			if (Array.isArray(cell.statusEvents)) rawEvents.push(...cell.statusEvents);
			const cellElided = numField(cell, "statusEventsElided");
			if (cellElided && cellElided > 0) elided += cellElided;
		}
	}
	if (rawEvents.length === 0 && Array.isArray(details.statusEvents)) {
		rawEvents.push(...details.statusEvents);
		const topElided = numField(details, "statusEventsElided");
		if (topElided && topElided > 0) elided += topElided;
	}

	const events: EvalHelperSummary[] = [];
	for (const raw of rawEvents) {
		const summary = summarizeStatusEvent(raw);
		if (summary) events.push(summary);
	}

	const notice = strField(details, "notice");
	const asyncRec = asRecord(details.async);
	const asyncState =
		asyncRec && strField(asyncRec, "state") && strField(asyncRec, "jobId")
			? { state: strField(asyncRec, "state")!, jobId: strField(asyncRec, "jobId")! }
			: undefined;

	return { events, elided, notice, asyncState };
}

const MAX_COLLAPSED_HELPERS = 6;

type EvalMediaKind = "video" | "audio" | "image" | "file";

const EVAL_VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm"]);
const EVAL_AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav", "aac", "flac", "ogg", "oga", "opus"]);
const EVAL_IMAGE_EXTENSIONS = new Set(["png", "apng", "jpg", "jpeg", "jpe", "jfif", "gif", "webp", "svg"]);

function extensionOf(name: string): string | undefined {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1) : undefined;
}

function classifyMediaPath(filePath: string): EvalMediaKind {
	const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
	const ext = extensionOf(filePath.slice(slash + 1).toLowerCase());
	if (!ext) return "file";
	if (EVAL_VIDEO_EXTENSIONS.has(ext)) return "video";
	if (EVAL_AUDIO_EXTENSIONS.has(ext)) return "audio";
	if (EVAL_IMAGE_EXTENSIONS.has(ext)) return "image";
	return "file";
}

function extractMediaPaths(details: Record<string, unknown> | undefined): string[] {
	if (!details || !Array.isArray(details.mediaPaths)) return [];
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const raw of details.mediaPaths) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		paths.push(trimmed);
	}
	return paths;
}

/** Eval: code cell with language badge, helper-call summary trace, and output below. */
export function EvalRenderer({ args, result, isError, isPartial, partialResult }: ToolRendererProps) {
	const t = useT();
	const code = typeof args.code === "string" ? args.code : "";
	const language =
		typeof args.language === "string" ? (args.language === "py" ? "python" : args.language) : "javascript";
	const title = typeof args.title === "string" ? args.title : "";
	const effective = isPartial ? partialResult : result;
	const details = resultDetails(effective);
	const output = resultText(effective);
	const images = extractImageDataUrls(effective);
	const mediaPaths = useMemo(() => extractMediaPaths(details), [details]);
	const { events, elided, notice, asyncState } = useMemo(() => extractHelperCalls(details), [details]);
	const [showAllHelpers, setShowAllHelpers] = useState(false);

	const visibleHelpers =
		showAllHelpers || events.length <= MAX_COLLAPSED_HELPERS ? events : events.slice(-MAX_COLLAPSED_HELPERS);

	return (
		<div className="flex flex-col gap-1.5">
			{(title || asyncState) && (
				<div className="flex items-center gap-1.5 text-omp-sm">
					<Code2 size={12} className="shrink-0 text-[var(--omp-dim)]" />
					{title && <span className="min-w-0 truncate font-medium text-[var(--omp-text)]">{title}</span>}
					{asyncState && (
						<span className="ml-auto shrink-0 rounded bg-[var(--omp-selected-bg)] px-1.5 py-0.5 font-mono text-omp-2xs text-[var(--omp-muted)]">
							{asyncState.jobId} · {asyncState.state}
						</span>
					)}
				</div>
			)}
			{code && <CodeBlock code={code} language={language} showCopy={false} maxHeightClass="max-h-64" />}
			{notice && (
				<div className="rounded border border-[var(--omp-border-muted)] px-2 py-1 text-omp-xs text-[var(--omp-muted)]">
					{notice}
				</div>
			)}
			{events.length > 0 && (
				<div className="rounded border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] px-2 py-1.5">
					<div className="mb-1 flex items-center gap-1.5 text-omp-xxs font-semibold text-[var(--omp-dim)]">
						<Terminal size={10} aria-hidden className="shrink-0" />
						<span>{t("tools.eval.helpers", { count: events.length + elided })}</span>
						{events.length > MAX_COLLAPSED_HELPERS && (
							<button
								type="button"
								onClick={() => setShowAllHelpers(v => !v)}
								className="ml-auto inline-flex items-center gap-0.5 font-normal text-[var(--omp-md-link)] hover:underline"
							>
								<ChevronRight
									size={10}
									aria-hidden
									className={cx("transition-transform duration-150", showAllHelpers && "rotate-90")}
								/>
								{showAllHelpers
									? t("chat.custom.showLess")
									: t("tools.eval.showAllHelpers", { count: events.length })}
							</button>
						)}
					</div>
					{elided > 0 && (
						<div className="mb-0.5 font-mono text-omp-2xs text-[var(--omp-dim)]">
							{t("tools.eval.helpersElided", { count: elided })}
						</div>
					)}
					<div
						className={cx(
							"flex flex-col gap-0.5 font-mono text-omp-xs leading-[1.45]",
							showAllHelpers && "max-h-60 overflow-y-auto pr-0.5",
						)}
					>
						{visibleHelpers.map((item, idx) =>
							item.heading ? (
								<div key={idx} className="mt-0.5 font-semibold text-[var(--omp-accent)]">
									▸ {item.target}
								</div>
							) : (
								<div key={idx} className="flex min-w-0 items-baseline gap-1.5">
									<span
										className={cx(
											"shrink-0 rounded px-1 py-px text-omp-2xs font-medium",
											item.failed
												? "bg-[var(--omp-error-dim)] text-[var(--omp-error)]"
												: "bg-[var(--omp-selected-bg)] text-[var(--omp-text-secondary)]",
										)}
									>
										{item.op}
									</span>
									{item.target && (
										<span
											className="min-w-0 flex-1 truncate text-[var(--omp-tool-output)]"
											title={item.target}
										>
											{item.target}
										</span>
									)}
									{item.fact && (
										<span className="shrink-0 text-omp-2xs tabular-nums text-[var(--omp-dim)]">
											{item.fact}
										</span>
									)}
									{item.error && (
										<span className="truncate text-omp-2xs text-[var(--omp-error)]" title={item.error}>
											{item.error}
										</span>
									)}
								</div>
							),
						)}
					</div>
				</div>
			)}
			{output && (
				<div>
					<div
						className={
							"mb-0.5 text-omp-xxs font-semibold " +
							(isError ? "text-[var(--omp-error)]" : "text-[var(--omp-dim)]")
						}
					>
						{isError ? t("tools.eval.error") : t("tools.eval.output")}
					</div>
					<pre
						className={cx(
							"whitespace-pre-wrap rounded px-2 py-1.5 font-mono text-omp-sm leading-[1.45]",
							PREVIEW_SCROLL_SM,
							isError
								? "bg-[var(--omp-tool-error-bg)] text-[var(--omp-error)]"
								: "bg-[var(--omp-code-bg)] text-[var(--omp-tool-output)]",
						)}
					>
						<OutputText text={output} />
					</pre>
				</div>
			)}
			<ResultImages images={images} />
			{mediaPaths.length > 0 && (
				<div className="flex flex-wrap items-start gap-2">
					{mediaPaths.map(filePath => {
						const kind = classifyMediaPath(filePath);
						if (kind === "video") return <InlineVideoAttachment key={filePath} filePath={filePath} />;
						if (kind === "audio") return <InlineAudioFileAttachment key={filePath} filePath={filePath} />;
						if (kind === "image") return <InlineImageFileAttachment key={filePath} filePath={filePath} />;
						return <FileAttachmentCard key={filePath} path={filePath} />;
					})}
				</div>
			)}
			{isPartial && !output && images.length === 0 && events.length === 0 && mediaPaths.length === 0 && (
				<div className="text-omp-sm italic text-[var(--omp-accent)]">{t("tools.eval.evaluating")}</div>
			)}
		</div>
	);
}
