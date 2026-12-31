import { Code2, FileText, Globe, Image as ImageIcon } from "lucide-react";
import { useState } from "react";
import {
	basename,
	dirname,
	extractAudioContent,
	extractImageDataUrl,
	extractVideoReference,
	headLines,
	languageFromPath,
	resultDetails,
	resultText,
	sanitizeToolText,
	svgMarkupToDataUrl,
} from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_HEIGHT_LG, PREVIEW_SCROLL_LG, READ_PREVIEW_LINES } from "../../lib/preview";
import { CodeBlock } from "../chat/CodeBlock";
import { ZoomableImage } from "../common/ImageViewer";
import { InlineAudioAttachment, InlineVideoAttachment } from "../common/MediaAttachment";
import { ProcReadRenderer } from "./CoordinationRenderer";
import { GitlabRenderer } from "./GitlabRenderer";
import { PathLink } from "./PathLink";
import type { ToolRendererProps } from "./ToolCard";

/**
 * File read: path header + syntax-highlighted preview. Prefers the sidecar's
 * structured `details.displayContent` (prefix-free text + real start line) so
 * ranged/hashline reads show correct gutter numbers instead of selector
 * prefixes; falls back to the model-facing result text for non-text kinds.
 */
interface ReadToolDetails {
	resolvedPath?: string;
	url?: string;
	finalUrl?: string;
	displayContent?: { text: string; startLine: number; lineNumbers?: Array<number | null> };
	proc?: unknown;
}

/** Strip a trailing read selector (`file.ts:50-100`, `db.sqlite:users`) for
 * display and language detection; drive letters (`C:/x`) stay intact. */
function stripReadSelector(path: string): string {
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return path;
	const index = path.lastIndexOf(":");
	return index > 1 ? path.slice(0, index) : path;
}

/** Build a script-safe `<img>` data URL when a full `.svg` text read contains complete `<svg>…</svg>` markup. */
export function svgPreviewDataUrl(path: string, text: string): string | null {
	if (!/\.svg$/i.test(path)) return null;
	return svgMarkupToDataUrl(text);
}

const INTERNAL_URI_RE =
	/^(git|pr|mr|issue|agent|session|skill|memory|rule|cfg|vault|ssh|history|conflict|security|mcp|omp|help):\/\/(.*)$/i;

export function ReadRenderer({ args, result, isError, isPartial, partialResult }: ToolRendererProps) {
	const t = useT();
	const [showSvgSourceFor, setShowSvgSourceFor] = useState<string | null>(null);
	const [failedSvgUrl, setFailedSvgUrl] = useState<string | null>(null);
	const path = typeof args.path === "string" ? args.path : "";
	if (path.startsWith("mr://"))
		return (
			<GitlabRenderer
				args={args}
				result={result}
				partialResult={partialResult}
				isError={isError}
				isPartial={isPartial}
			/>
		);
	const effective = isPartial ? partialResult : result;
	const details = (resultDetails(effective) ?? {}) as ReadToolDetails;
	if (/^proc:\/\//i.test(path) || details.proc !== undefined) {
		return (
			<ProcReadRenderer
				args={args}
				id={path.replace(/^proc:\/\//i, "")}
				isError={isError}
				isPartial={isPartial}
				partialResult={partialResult}
				procDetails={details.proc}
				result={result}
			/>
		);
	}
	const structuredPath = details.resolvedPath ?? details.finalUrl ?? details.url;
	const basePath = typeof structuredPath === "string" && structuredPath ? structuredPath : stripReadSelector(path);
	const internalUriMatch = INTERNAL_URI_RE.exec(path) ?? INTERNAL_URI_RE.exec(basePath);
	const isInternalUri = internalUriMatch !== null && !details.resolvedPath;
	const display = details.displayContent;
	const image = extractImageDataUrl(effective);
	const audio = !image ? extractAudioContent(effective) : null;
	const video = !image && !audio ? extractVideoReference(effective) : null;
	const rawText = display?.text ?? resultText(effective);
	const isRangedRead =
		(display?.startLine !== undefined && display.startLine > 1) ||
		args.offset !== undefined ||
		args.limit !== undefined ||
		stripReadSelector(path) !== path;
	const svgUrl =
		!image && !audio && !video && !isError && !isPartial && !isRangedRead && !isInternalUri
			? svgPreviewDataUrl(basePath, rawText)
			: null;
	const canShowSvgDrawing = Boolean(svgUrl) && failedSvgUrl !== svgUrl;
	const showSvgSource = Boolean(svgUrl) && showSvgSourceFor === svgUrl;
	const { head, omitted } = headLines(rawText, READ_PREVIEW_LINES);

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-center gap-1.5 font-mono text-omp-sm">
				{isInternalUri ? (
					<>
						<Globe size={12} className="shrink-0 text-[var(--omp-accent)]" />
						<span className="shrink-0 rounded border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] px-1 py-0.25 text-omp-xxs font-semibold text-[var(--omp-accent)]">
							{internalUriMatch[1]!.toLowerCase()}://
						</span>
						<span className="truncate text-[var(--omp-text)]" title={path || basePath}>
							{internalUriMatch[2] || "/"}
						</span>
					</>
				) : (
					<>
						<FileText size={12} className="shrink-0 text-[var(--omp-dim)]" />
						<PathLink path={basePath} className="truncate">
							<span className="text-[var(--omp-text)]">{basename(basePath)}</span>
							<span className="text-[var(--omp-dim)]"> {dirname(basePath)}</span>
						</PathLink>
					</>
				)}
				{canShowSvgDrawing && svgUrl && (
					<button
						type="button"
						onClick={() => setShowSvgSourceFor(prev => (prev === svgUrl ? null : svgUrl))}
						className="omp-pressable ml-auto inline-flex shrink-0 items-center gap-1 rounded border border-[var(--omp-border-muted)] px-1.5 py-0.5 font-sans text-omp-xs text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
					>
						{showSvgSource ? <ImageIcon aria-hidden size={11} /> : <Code2 aria-hidden size={11} />}
						<span>{showSvgSource ? t("tools.read.viewDrawing") : t("tools.read.viewSource")}</span>
					</button>
				)}
			</div>
			{image ? (
				<ZoomableImage
					src={image}
					alt={path || t("tools.image.alt")}
					className={`${PREVIEW_HEIGHT_LG} rounded-md border border-[var(--omp-border-muted)] object-contain`}
				/>
			) : audio ? (
				<div className="flex flex-col gap-1.5" data-read-audio="">
					<InlineAudioAttachment audio={audio} />
					{head && <div className="text-omp-xs text-[var(--omp-dim)]">{head}</div>}
				</div>
			) : video ? (
				<div className="flex flex-col gap-1.5" data-read-video="">
					<InlineVideoAttachment
						filePath={video.sourcePath ?? basePath}
						previewSrc={video.previewDataUrl}
						showCard={false}
					/>
					{head && <div className="text-omp-xs text-[var(--omp-dim)]">{head}</div>}
				</div>
			) : canShowSvgDrawing && svgUrl && !showSvgSource ? (
				<ZoomableImage
					src={svgUrl}
					alt={basename(basePath) || t("tools.image.alt")}
					onError={() => setFailedSvgUrl(svgUrl)}
					viewerBackground="rgba(255, 255, 255, 0.95)"
					className={`${PREVIEW_HEIGHT_LG} rounded-md border border-[var(--omp-border-muted)] bg-white/95 object-contain p-2`} // surface-ok: light canvas so dark-stroke SVGs stay visible on dark themes
				/>
			) : isError ? (
				<div
					className={`${PREVIEW_SCROLL_LG} whitespace-pre-wrap break-words rounded bg-[var(--omp-tool-error-bg)] px-2 py-1.5 font-mono text-omp-sm text-[var(--omp-error)]`}
				>
					{head ? sanitizeToolText(head) : t("tools.read.empty")}
				</div>
			) : head ? (
				<>
					<CodeBlock
						code={head}
						language={languageFromPath(basePath)}
						showLanguage={false}
						maxHeightClass={PREVIEW_HEIGHT_LG}
						startLine={display?.startLine}
						lineNumbers={display?.lineNumbers?.slice(0, head.split("\n").length)}
					/>
					{omitted > 0 && (
						<div className="text-center font-mono text-omp-xs text-[var(--omp-dim)]">
							{t("tools.read.more", { count: omitted, plural: omitted === 1 ? "" : "s" })}
						</div>
					)}
				</>
			) : (
				<div className="text-omp-sm italic text-[var(--omp-dim)]">
					{isPartial ? t("tools.read.reading") : t("tools.read.empty")}
				</div>
			)}
		</div>
	);
}
