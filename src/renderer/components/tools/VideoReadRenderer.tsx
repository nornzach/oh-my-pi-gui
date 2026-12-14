import { Film, Volume2 } from "lucide-react";
import { extractImageDataUrls, resultDetails, resultText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { ZoomableImage } from "../common/ImageViewer";
import type { ToolRendererProps } from "./ToolCard";

function formatSec(value: unknown): string | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
	const tenths = Math.round(value * 10);
	const mins = Math.floor(tenths / 600);
	const remTenths = tenths % 600;
	const whole = Math.floor(remTenths / 10);
	const frac = remTenths % 10 === 0 ? "" : `.${remTenths % 10}`;
	return mins > 0 ? `${mins}:${String(whole).padStart(2, "0")}${frac}` : `${whole}${frac}s`;
}

/** Dedicated renderer for Core 19.6 native `video_read` tool calls. */
export function VideoReadRenderer({ args, result, isError, isPartial, partialResult }: ToolRendererProps) {
	const t = useT();
	const effective = isPartial ? partialResult : result;
	const details = resultDetails(effective);
	const action =
		typeof details?.action === "string" ? details.action : typeof args.action === "string" ? args.action : "read";
	const videoId =
		typeof details?.videoId === "string" ? details.videoId : typeof args.video_id === "string" ? args.video_id : "";
	const start = formatSec(details?.startSeconds ?? args.start_seconds);
	const end = formatSec(details?.endSeconds ?? args.end_seconds);
	const range = start && end ? `${start}–${end}` : start ? `${start}–` : end ? `0s–${end}` : "";
	const frameCount = typeof details?.frameCount === "number" ? details.frameCount : undefined;
	const hasAudio = details?.hasAudio === true;
	const frames = extractImageDataUrls(effective);
	const text = resultText(effective);

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex flex-wrap items-center gap-2 font-mono text-omp-sm">
				<Film size={12} className="shrink-0 text-[var(--omp-accent)]" />
				<span className="font-semibold text-[var(--omp-text)]">{action}</span>
				{videoId && <span className="truncate text-[var(--omp-muted)]">{videoId}</span>}
				{range && <span className="tabular-nums text-[var(--omp-dim)]">{range}</span>}
				{frameCount !== undefined && (
					<span className="tabular-nums text-[var(--omp-dim)]">
						{t("tools.video.frames", { count: frameCount })}
					</span>
				)}
				{hasAudio && (
					<span className="inline-flex items-center gap-1 text-[var(--omp-dim)]">
						<Volume2 size={11} />
						{t("tools.video.audio")}
					</span>
				)}
			</div>
			{frames.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{frames.map((src, index) => (
						<ZoomableImage
							alt={videoId || t("tools.video.frameAlt")}
							className="max-h-40 rounded-md border border-[var(--omp-border-muted)] object-contain"
							key={`${index}-${src.slice(-24)}`}
							src={src}
						/>
					))}
				</div>
			)}
			{text && (
				<pre
					className={
						"max-h-40 overflow-auto whitespace-pre-wrap rounded px-2 py-1.5 font-mono text-omp-sm leading-[1.45] " +
						(isError
							? "bg-[var(--omp-tool-error-bg)] text-[var(--omp-error)]"
							: "bg-[var(--omp-code-bg)] text-[var(--omp-tool-output)]")
					}
				>
					{text}
				</pre>
			)}
		</div>
	);
}
