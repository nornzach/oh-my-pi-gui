import { Terminal } from "lucide-react";
import { memo, useMemo } from "react";
import { truncateMiddle } from "../../../shared/text";
import { OutputText } from "../../lib/ansi";
import { cx, extractImageDataUrls, formatBytes, resultText, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_SCROLL_MD } from "../../lib/preview";
import { PathLink } from "./PathLink";
import { ResultImages } from "./ResultImages";
import { resultDetails } from "./result";
import { ShellTracePreview } from "./ShellTracePreview";
import type { ToolRendererProps } from "./ToolCard";

/**
 * Bash wire shape: `{ content: [{ type: "text", text }], details }` where
 * `details` is `BashToolDetails` (packages/coding-agent/src/tools/bash.ts):
 *   { meta?: { truncation?, minimized? }, timeoutSeconds?, requestedTimeoutSeconds?,
 *     timeoutDisabled?, wallTimeMs?, exitCode?, timedOut?, terminalId?,
 *     async?: { state, jobId } }
 * The text body carries the combined stdout/stderr stream plus LLM-facing
 * notices (background / truncation / exit code / wall time / raw artifact).
 * Like the TUI, strip those notices and re-state them from `details` as a
 * stats line instead.
 */

interface BashParsed {
	output: string;
	exitCode: number | null;
	stats: string[];
	truncation: string | null;
	artifactPath: string | null;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * `git 120.4 KB → 3.2 KB`: the output minimizer's filter and the bytes it took
 * the output from and to (`meta.minimized`). The label is a short word from the
 * agent, but a rehydrated session or extension may carry any text, so it is
 * kept to one plain line with home paths shortened.
 */
function formatMinimized(minimized: Record<string, unknown> | undefined): string | null {
	const inputBytes = asNumber(minimized?.inputBytes);
	const outputBytes = asNumber(minimized?.outputBytes);
	if (typeof minimized?.filter !== "string" || inputBytes == null || outputBytes == null) return null;
	const label = sanitizeToolText(minimized.filter)
		.replace(/\/(?:Users|home)\/[^/\s]+/g, "~")
		.replace(/\s+/g, " ")
		.trim();
	return `${truncateMiddle(label, 40)} ${formatBytes(inputBytes)} → ${formatBytes(outputBytes)}`;
}

/**
 * The notices the agent (tools/details/bash.ts) adds to the text body. Only a
 * notice `details` vouches for is stripped, so a lookalike the command printed
 * stays. Wire order: output, then `[took …]` and other mid-body notices, then
 * `[exit code N]` (which shaped output leads with instead), then the byte cap's
 * `[raw output: …]` footer, and wrappedExecute's `[Showing …]` line OUTERMOST.
 * Sessions saved before the bracketed wording carry the sentence forms.
 */
const LEGACY_BACKGROUND_NOTICE_RE = /\n?Backgrounded as job [^\n]*; result will be delivered automatically\.\s*$/;
const LEGACY_EXIT_CODE_NOTICE_RE = /\n?Command exited with code -?\d+\s*$/;
const LEGACY_WALL_TIME_NOTICE_RE = /\n?Wall time: \d+(?:\.\d+)? seconds/;

/** Strip `[backgrounded as <job>, …]` (or `[backgrounded as <job> (<reason>), …]`) from the end. */
function stripBackgroundNotice(text: string, jobId: string): string {
	const trimmed = text.trimEnd();
	const lineStart = trimmed.lastIndexOf("\n") + 1;
	const prefix = `[backgrounded as ${jobId}`;
	if (trimmed.startsWith(prefix, lineStart) && /[ ,]/.test(trimmed[lineStart + prefix.length] ?? "")) {
		return trimmed.slice(0, lineStart).trimEnd();
	}
	return text.replace(LEGACY_BACKGROUND_NOTICE_RE, "").trimEnd();
}

/** Remove the last line reading exactly `notice`; undefined when no line does. */
function stripNoticeLine(text: string, notice: string): string | undefined {
	const lines = text.split("\n");
	const index = lines.lastIndexOf(notice);
	if (index === -1) return undefined;
	lines.splice(index, 1);
	return lines.join("\n").trimEnd();
}

/** Strip the LAST occurrence of a non-terminal notice (wall time). */
function stripLastOccurrence(text: string, re: RegExp): string {
	const matches = [...text.matchAll(new RegExp(re.source, "g"))];
	if (matches.length === 0) return text;
	const last = matches[matches.length - 1];
	const index = last.index ?? 0;
	return (text.slice(0, index) + text.slice(index + last[0].length)).trimEnd();
}

/** The footer naming the raw output's file; `:raw` only tells the agent how to read it. */
const RAW_ARTIFACT_RE = /\n?\[raw output: ((?:artifact:\/\/\d+)|(?:local:\/\/\d+\.log))(?::raw)?\]\s*$/;
/** Trailing `[Showing …]` / limits notice line appended by wrappedExecute. */
const GENERATED_NOTICE_RE =
	/^\[(?:Showing .+|\d+ (?:matches|results) limit reached\. .+|Some lines truncated to .+)\]$/;

function stripGeneratedOutputNotice(text: string): string {
	const trimmed = text.trimEnd();
	const lineStart = trimmed.lastIndexOf("\n");
	const candidate = trimmed.slice(lineStart === -1 ? 0 : lineStart + 1);
	if (!GENERATED_NOTICE_RE.test(candidate)) return text;
	return trimmed.slice(0, lineStart === -1 ? 0 : lineStart).trimEnd();
}

function formatTruncation(truncation: Record<string, unknown>): string | null {
	const totalLines = asNumber(truncation.totalLines);
	const outputLines = asNumber(truncation.outputLines);
	const shownRange = truncation.shownRange as { start?: number; end?: number } | undefined;
	if (truncation.direction === "middle") {
		return totalLines != null && outputLines != null
			? `Showing ${outputLines} of ${totalLines} lines; middle elided`
			: "Middle of output elided";
	}
	if (shownRange && asNumber(shownRange.start) != null && asNumber(shownRange.end) != null && totalLines != null) {
		return `Showing lines ${shownRange.start}-${shownRange.end} of ${totalLines}`;
	}
	if (outputLines != null && totalLines != null) return `Showing ${outputLines} of ${totalLines} lines`;
	return null;
}

function parseBashResult(result: unknown, isError: boolean | undefined): BashParsed {
	const details = resultDetails(result);
	let text = resultText(result);

	const wallTimeMs = asNumber(details?.wallTimeMs);
	const exitCode = asNumber(details?.exitCode) ?? null;
	const timeoutSeconds = asNumber(details?.timeoutSeconds);
	const requestedTimeoutSeconds = asNumber(details?.requestedTimeoutSeconds);
	const timeoutDisabled = details?.timeoutDisabled === true;
	const asyncInfo =
		details?.async != null && typeof details.async === "object"
			? (details.async as { state?: unknown; jobId?: unknown })
			: undefined;
	const backgroundJobId = typeof asyncInfo?.jobId === "string" ? asyncInfo.jobId : undefined;
	const liveJobId = typeof details?.job === "string" ? details.job : undefined;
	const meta =
		details?.meta != null && typeof details.meta === "object" ? (details.meta as Record<string, unknown>) : undefined;
	const truncation =
		meta?.truncation != null && typeof meta.truncation === "object"
			? (meta.truncation as Record<string, unknown>)
			: undefined;

	const minimized =
		meta?.minimized != null && typeof meta.minimized === "object"
			? (meta.minimized as Record<string, unknown>)
			: undefined;

	// Strip trailer notices only when `details` confirms they were appended;
	// re-stated below from the structured fields instead. Reverse wire order:
	// wrappedExecute's notice, then the artifact footer, then the inner
	// background/exit/wall lines.
	if (meta) text = stripGeneratedOutputNotice(text);
	const artifactId = [details?.artifactId, truncation?.artifactId, minimized?.artifactId].find(
		(id): id is string => typeof id === "string",
	);
	let artifactPath: string | null = null;
	const stripArtifactFooter = (): void => {
		const match = artifactId && !artifactPath ? text.match(RAW_ARTIFACT_RE) : null;
		if (!match || artifactIdFromPath(match[1]) !== artifactId) return;
		artifactPath = match[1];
		text = text.slice(0, match.index).trimEnd();
	};
	stripArtifactFooter();
	if (asyncInfo?.state === "running" && backgroundJobId) {
		text = stripBackgroundNotice(text, backgroundJobId);
	}
	if (exitCode != null) {
		text = stripNoticeLine(text, `[exit code ${exitCode}]`) ?? text.replace(LEGACY_EXIT_CODE_NOTICE_RE, "").trimEnd();
	}
	if (wallTimeMs != null && details?.wallTimeNoticeEmitted !== false) {
		text =
			stripNoticeLine(text, `[took ${(wallTimeMs / 1000).toFixed(2)}s]`) ??
			stripLastOccurrence(text, LEGACY_WALL_TIME_NOTICE_RE);
	}
	// The minimizer's footer is part of the output, so the notices above followed it.
	stripArtifactFooter();

	const stats: string[] = [];
	if (artifactId && !artifactPath) stats.push(`Artifact: ${artifactId}`);
	if (asyncInfo?.state === "running" && backgroundJobId) stats.push(`Backgrounded: ${backgroundJobId}`);
	else if (liveJobId) stats.push(`Job: ${liveJobId}`);
	if (wallTimeMs != null) stats.push(`Wall: ${(wallTimeMs / 1000).toFixed(2)}s`);
	if (timeoutDisabled) stats.push("Timeout: disabled");
	if (timeoutSeconds != null) {
		stats.push(
			requestedTimeoutSeconds != null && requestedTimeoutSeconds !== timeoutSeconds
				? `Timeout: ${timeoutSeconds}s (requested ${requestedTimeoutSeconds}s clamped)`
				: `Timeout: ${timeoutSeconds}s`,
		);
	}

	const minimizedLabel = formatMinimized(minimized);
	if (minimizedLabel) stats.push(`Minimized: ${minimizedLabel}`);
	if (isError && exitCode != null) stats.push(`Exit: ${exitCode}`);

	return {
		output: text.trimEnd(),
		artifactPath,
		exitCode,
		stats,
		truncation: truncation ? formatTruncation(truncation) : null,
	};
}

function artifactIdFromPath(path: string): string {
	return path.replace(/^(?:artifact|local):\/\//, "").replace(/\.log$/, "");
}

/** Bash: command line, terminal-style output, exit-code badge, stats footer. */
export const BashRenderer = memo(function BashRenderer({
	args,
	result,
	isError,
	isPartial,
	partialResult,
}: ToolRendererProps) {
	const t = useT();
	const command = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
	const effective = isPartial ? partialResult : result;
	const parsed = useMemo(() => parseBashResult(effective, isError), [effective, isError]);
	const images = useMemo(() => extractImageDataUrls(effective), [effective]);
	const hasOutput = parsed.output.length > 0;

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-start gap-1.5 rounded bg-[var(--omp-code-bg)] px-2 py-1.5 font-mono text-omp-sm leading-[1.45]">
				<Terminal size={12} className="mt-0.5 shrink-0 text-[var(--omp-success)]" />
				<span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-[var(--omp-text)]">$ {command}</span>
				{parsed.exitCode != null && (
					<span
						className={cx(
							"ml-1 shrink-0 rounded px-1 py-px text-omp-xxs font-semibold tabular-nums",
							parsed.exitCode === 0 && !isError
								? "bg-[var(--omp-success)]/15 text-[var(--omp-success)]"
								: "bg-[var(--omp-error)]/15 text-[var(--omp-error)]",
						)}
					>
						{t("tools.bash.exit", { code: parsed.exitCode })}
					</span>
				)}
				{isPartial && parsed.exitCode == null && (
					<span className="ml-1 shrink-0 text-omp-xs text-[var(--omp-accent)]">{t("tools.bash.running")}</span>
				)}
			</div>
			{hasOutput && (
				<div
					className={cx(
						"rounded bg-[var(--omp-code-bg)] px-2 py-1.5 font-mono text-omp-sm leading-[1.5]",
						PREVIEW_SCROLL_MD,
					)}
				>
					<div className="whitespace-pre-wrap text-[var(--omp-tool-output)]">
						<OutputText text={parsed.output} />
					</div>
				</div>
			)}
			<ResultImages images={images} />
			<ShellTracePreview trace={resultDetails(effective)?.trace} />
			{parsed.stats.length > 0 && (
				<div className="font-mono text-omp-xs text-[var(--omp-dim)]">[{parsed.stats.join(" | ")}]</div>
			)}
			{parsed.artifactPath && (
				<PathLink
					path={parsed.artifactPath}
					className="font-mono text-omp-xs text-[var(--omp-dim)]"
				>{`Artifact: ${artifactIdFromPath(parsed.artifactPath)}`}</PathLink>
			)}
			{parsed.truncation && (
				<div className="font-mono text-omp-xs text-[var(--omp-warning)]">[{parsed.truncation}]</div>
			)}
			{isError && !hasOutput && <div className="text-omp-sm text-[var(--omp-error)]">{t("tools.bash.failed")}</div>}
		</div>
	);
});
