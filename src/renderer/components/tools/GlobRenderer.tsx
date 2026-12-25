import { FolderOpen } from "lucide-react";
import { OutputText } from "../../lib/ansi";
import { cx, resultDetails, resultText, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { GLOB_PREVIEW_PATHS, PREVIEW_SCROLL_MD, PREVIEW_SCROLL_SM } from "../../lib/preview";
import { PathLink } from "./PathLink";
import type { ToolRendererProps } from "./ToolCard";

const MAX_PATHS = GLOB_PREVIEW_PATHS;

interface GlobToolDetails {
	timedOut?: boolean;
	fileCount?: number;
	files?: string[];
	truncated?: boolean;
}

/** Glob: matched-path count + the path list. Prefers the structured
 * `details.files` — parsing text lines miscounts appended notices (timeouts,
 * truncation notes) as paths and offers them as file links. */
export function globSummary(args: Record<string, unknown>): string {
	return [args.path, args.pattern]
		.flatMap(value => (typeof value === "string" && value ? [sanitizeToolText(value.split("\n", 1)[0])] : []))
		.join(" · ");
}

export function GlobRenderer({ args, result, isError, isPartial, partialResult }: ToolRendererProps) {
	const t = useT();
	const pattern = globSummary(args);
	const effective = isPartial ? partialResult : result;
	const rawText = resultText(effective);
	const details = resultDetails(effective) as GlobToolDetails | undefined;
	const listedPaths = Array.isArray(details?.files) ? details.files.map(String) : null;
	const totalCount = typeof details?.fileCount === "number" ? details.fileCount : (listedPaths?.length ?? Number.NaN);
	const paths = isError
		? []
		: (
				listedPaths ??
				rawText
					.split("\n")
					.map(l => l.trim())
					.filter(Boolean)
			).slice(0, MAX_PATHS);

	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center gap-1.5 font-mono text-omp-sm">
				<FolderOpen size={12} className="shrink-0 text-[var(--omp-dim)]" />
				<span className="truncate text-[var(--omp-text)]">{pattern}</span>
				{!isError && (
					<span className="ml-auto shrink-0 text-omp-xs text-[var(--omp-dim)]">
						{isPartial
							? t("tools.glob.matching")
							: Number.isFinite(totalCount)
								? t("tools.glob.paths", { count: totalCount, plural: totalCount === 1 ? "" : "s" })
								: t("tools.glob.paths", { count: paths.length, plural: paths.length === 1 ? "" : "s" })}
						{details?.truncated === true ? " +" : ""}
						{details?.timedOut && ` · ${t("tools.hub.timedOut")}`}
					</span>
				)}
			</div>
			{isError ? (
				rawText ? (
					<pre
						className={cx(
							"whitespace-pre-wrap break-words rounded bg-[var(--omp-tool-error-bg)] px-2 py-1.5 font-mono text-omp-sm text-[var(--omp-error)]",
							PREVIEW_SCROLL_SM,
						)}
					>
						<OutputText text={rawText} />
					</pre>
				) : null
			) : (
				paths.length > 0 && (
					<div
						className={cx(
							"rounded bg-[var(--omp-code-bg)] px-2 py-1 font-mono text-omp-sm leading-[1.5]",
							PREVIEW_SCROLL_MD,
						)}
					>
						{paths.map((p, i) => (
							<PathLink
								key={i}
								path={p.endsWith("/") ? p.slice(0, -1) : p}
								className="block truncate whitespace-pre text-[var(--omp-muted)] transition-colors hover:bg-[var(--omp-selected-bg)]/50"
							>
								{p.endsWith("/") ? <span className="text-[var(--omp-status-path)]">{p}</span> : p}
							</PathLink>
						))}
					</div>
				)
			)}
		</div>
	);
}
