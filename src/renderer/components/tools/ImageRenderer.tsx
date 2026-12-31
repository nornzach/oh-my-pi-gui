import { Image as ImageIcon } from "lucide-react";
import {
	extractImageDataUrls,
	formatBytes,
	resultDetails,
	resultText,
	sanitizeToolText,
	shortenPath,
} from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_HEIGHT_LG, PREVIEW_SCROLL_SM } from "../../lib/preview";
import { ZoomableImage } from "../common/ImageViewer";
import { PathLink } from "./PathLink";
import type { ToolRendererProps } from "./ToolCard";

interface SavedMediaFile {
	path: string;
	size?: number;
	contentType?: string;
	field?: string;
}

function firstStringList(value: unknown): string {
	return Array.isArray(value) && typeof value[0] === "string" ? value[0] : "";
}

function savedMediaFiles(value: unknown): SavedMediaFile[] {
	if (!Array.isArray(value)) return [];
	const files: SavedMediaFile[] = [];
	for (const entry of value) {
		if (entry == null || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.path !== "string" || record.path.length === 0) continue;
		files.push({
			path: record.path,
			...(typeof record.size === "number" && Number.isFinite(record.size) ? { size: record.size } : {}),
			...(typeof record.contentType === "string" && record.contentType ? { contentType: record.contentType } : {}),
			...(typeof record.field === "string" && record.field ? { field: record.field } : {}),
		});
	}
	return files;
}

function scalarArg(args: Record<string, unknown>, key: string): string {
	const value = args[key];
	return typeof value === "string" && value.length > 0 ? sanitizeToolText(value.split("\n", 1)[0] ?? "") : "";
}

function mediaHeaderTarget(args: Record<string, unknown>): string {
	if (args.op === "models") {
		const pair = [scalarArg(args, "kind"), scalarArg(args, "query")].filter(Boolean).join(" ");
		if (pair) return pair;
	}
	return (
		scalarArg(args, "subject") ||
		scalarArg(args, "prompt") ||
		scalarArg(args, "text") ||
		scalarArg(args, "model") ||
		scalarArg(args, "query") ||
		scalarArg(args, "id") ||
		scalarArg(args, "op")
	);
}

/**
 * Image and historical `generate_media` tools. `generate_image` returns its
 * pictures as `{ data, mimeType }` pairs under `details.images` plus the saved
 * files in `details.imagePaths`; `generate_media` may also report saved files
 * under `details.files`, while an inspection call carries a content image block.
 */
export function ImageRenderer({ args, result, isError, isPartial, partialResult }: ToolRendererProps) {
	const t = useT();
	const safeArgs = args != null && typeof args === "object" && !Array.isArray(args) ? args : {};
	const effective = isPartial ? partialResult : result;
	const details = resultDetails(effective);
	const argsPath = typeof safeArgs.path === "string" ? safeArgs.path : "";
	const inline = argsPath.startsWith("data:image/") ? argsPath : null;
	const files = savedMediaFiles(details?.files);
	const path = inline ? "" : argsPath || firstStringList(details?.imagePaths);
	const target = mediaHeaderTarget(safeArgs);
	const headerPath = path || (!target ? (files[0]?.path ?? "") : "");
	const images = inline ? [...extractImageDataUrls(effective), inline] : extractImageDataUrls(effective);
	const caption = resultText(effective);
	const showSavedFiles = !isError && files.length > 0;

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-center gap-1.5 font-mono text-omp-sm">
				<ImageIcon size={12} className="shrink-0 text-[var(--omp-thinking-xhigh)]" />
				{headerPath && <span className="min-w-0 flex-1 truncate text-[var(--omp-text)]">{headerPath}</span>}
				{!headerPath && target && <span className="min-w-0 flex-1 truncate text-[var(--omp-muted)]">{target}</span>}
				{images.length > 1 && (
					<span className="shrink-0 tabular-nums text-[var(--omp-dim)]">
						{t("tools.image.count", { count: images.length })}
					</span>
				)}
			</div>
			{images.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{images.map((src, index) => (
						<ZoomableImage
							alt={headerPath || target || t("tools.image.alt")}
							className={`${PREVIEW_HEIGHT_LG} rounded-md border border-[var(--omp-border-muted)] object-contain`}
							key={`${index}-${src.slice(-24)}`}
							src={src}
						/>
					))}
				</div>
			)}
			{showSavedFiles && (
				<div className="flex flex-col gap-0.5 rounded bg-[var(--omp-code-bg)] px-2 py-1 font-mono text-omp-sm leading-[1.5]">
					{files.map((file, index) => (
						<div key={`${index}-${file.path}`} className="flex items-center gap-2">
							<PathLink path={file.path} className="min-w-0 flex-1 truncate text-[var(--omp-text)]">
								{sanitizeToolText(shortenPath(file.path))}
							</PathLink>
							{file.size !== undefined && (
								<span className="shrink-0 tabular-nums text-omp-xs text-[var(--omp-dim)]">
									{formatBytes(file.size)}
								</span>
							)}
						</div>
					))}
				</div>
			)}
			{(isError || (images.length === 0 && !showSavedFiles)) && caption && (
				<pre
					className={
						`${PREVIEW_SCROLL_SM} whitespace-pre-wrap rounded px-2 py-1.5 font-mono text-omp-sm leading-[1.45] ` +
						(isError
							? "bg-[var(--omp-tool-error-bg)] text-[var(--omp-error)]"
							: "bg-[var(--omp-code-bg)] text-[var(--omp-tool-output)]")
					}
				>
					{sanitizeToolText(caption)}
				</pre>
			)}
			{isPartial && images.length === 0 && !showSavedFiles && !caption && (
				<div className="text-omp-sm italic text-[var(--omp-accent)]">{t("tools.image.generating")}</div>
			)}
		</div>
	);
}
