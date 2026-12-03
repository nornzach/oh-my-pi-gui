import { FileText, Film, Image as ImageIcon, X } from "lucide-react";
import type { BotAttachment, BotAttachmentKind } from "../../../shared/bot-protocol";
import { ZoomableImage } from "../common/ImageViewer";

const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|m4v|ogv)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic)$/i;
const MAX_INLINE_DATA_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_OBJECT_PREVIEW_BYTES = 100 * 1024 * 1024;

export function inferAttachmentKind(file: { type?: string; name: string }): BotAttachmentKind {
	const mime = (file.type || "").toLowerCase();
	if (mime.startsWith("image/") || IMAGE_EXT_RE.test(file.name)) return "image";
	if (mime.startsWith("video/") || VIDEO_EXT_RE.test(file.name)) return "video";
	return "file";
}

export function formatAttachmentSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileToDataUrl(file: File): Promise<string> {
	const deferred = Promise.withResolvers<string>();
	const reader = new FileReader();
	reader.onload = () => deferred.resolve(typeof reader.result === "string" ? reader.result : "");
	reader.onerror = () => deferred.reject(new Error("Failed to read file."));
	reader.readAsDataURL(file);
	return deferred.promise;
}

/**
 * Convert browser/Electron `File` objects (from picker, drag-drop, or clipboard paste)
 * into `BotAttachment[]`. Supports images, videos, and arbitrary files:
 * - Local paths via `window.omp.pathForFile` enable zero-copy staging even for large videos.
 * - Inline base64 is attached for images and in-memory/remote payloads up to 10 MB.
 */
export async function readBotAttachmentsFromFiles(
	files: Iterable<File>,
	requireInlineData = false,
): Promise<BotAttachment[]> {
	const results: BotAttachment[] = [];
	for (const file of files) {
		const kind = inferAttachmentKind(file);
		const localPath = typeof window !== "undefined" ? window.omp?.app?.pathForFile?.(file) || undefined : undefined;
		const mimeType =
			file.type || (kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "application/octet-stream");
		let data: string | undefined;
		let previewUrl: string | undefined;

		if (kind === "image" && file.size <= MAX_INLINE_DATA_BYTES) {
			const dataUrl = await fileToDataUrl(file).catch(() => "");
			if (dataUrl) {
				previewUrl = dataUrl;
				const comma = dataUrl.indexOf(",");
				if (comma !== -1) data = dataUrl.slice(comma + 1);
			}
		} else if ((!localPath || requireInlineData) && file.size <= MAX_INLINE_DATA_BYTES) {
			const dataUrl = await fileToDataUrl(file).catch(() => "");
			const comma = dataUrl.indexOf(",");
			if (comma !== -1) data = dataUrl.slice(comma + 1);
		}

		if (
			kind === "video" &&
			typeof URL !== "undefined" &&
			typeof URL.createObjectURL === "function" &&
			file.size <= MAX_VIDEO_OBJECT_PREVIEW_BYTES
		) {
			try {
				previewUrl = URL.createObjectURL(file);
			} catch {
				// ignore preview creation failure in test environments
			}
		}

		results.push({
			id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			kind,
			name: file.name || (kind === "image" ? "image.png" : kind === "video" ? "video.mp4" : "file"),
			mimeType,
			size: file.size,
			...(localPath ? { path: localPath } : {}),
			...(data ? { data } : {}),
			...(previewUrl ? { previewUrl } : {}),
		});
	}
	return results;
}

export function BotAttachmentTray({
	attachments,
	onRemove,
}: {
	attachments: BotAttachment[];
	onRemove: (id: string) => void;
}) {
	if (attachments.length === 0) return null;
	return (
		<div
			className="flex flex-wrap items-center gap-2 border-b border-(--omp-border-muted)/70 px-3 pt-2.5 pb-2"
			data-bot-attachment-tray=""
		>
			{attachments.map(att => (
				<div
					key={att.id}
					className="omp-bot-surface-subtle group relative flex items-center gap-2 rounded-xl px-2 py-1.5 pr-7 text-omp-xxs"
				>
					{att.kind === "image" && att.previewUrl ? (
						<img src={att.previewUrl} alt={att.name} className="size-8 shrink-0 rounded-lg object-cover" />
					) : (
						<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-(--omp-accent-dim) text-(--omp-accent)">
							{att.kind === "video" ? (
								<Film size={14} />
							) : att.kind === "image" ? (
								<ImageIcon size={14} />
							) : (
								<FileText size={14} />
							)}
						</span>
					)}
					<div className="min-w-0 max-w-[160px]">
						<div className="truncate font-medium text-(--omp-text)">{att.name}</div>
						<div className="text-(--omp-dim)">{formatAttachmentSize(att.size)}</div>
					</div>
					<button
						type="button"
						aria-label={`Remove ${att.name}`}
						onClick={() => onRemove(att.id)}
						className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-full text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<X size={11} />
					</button>
				</div>
			))}
		</div>
	);
}

export function BotMessageAttachments({ attachments }: { attachments?: BotAttachment[] }) {
	if (!attachments || attachments.length === 0) return null;
	const images = attachments.filter(a => a.kind === "image" && a.previewUrl);
	const videos = attachments.filter(a => a.kind === "video");
	const files = attachments.filter(a => a.kind === "file" || (a.kind === "image" && !a.previewUrl));

	return (
		<div className="flex flex-col gap-2" data-bot-message-attachments="">
			{images.length > 0 && (
				<div className="flex flex-wrap gap-2">
					{images.map(img => (
						<div key={img.id} className="overflow-hidden rounded-xl border border-(--omp-border-muted)/70">
							<ZoomableImage
								src={img.previewUrl!}
								alt={img.name}
								className="max-h-48 max-w-[240px] object-cover"
							/>
						</div>
					))}
				</div>
			)}
			{videos.map(vid => (
				<div
					key={vid.id}
					className="omp-bot-surface-subtle flex flex-col gap-1.5 overflow-hidden rounded-xl p-2 text-omp-xs"
				>
					{vid.previewUrl && (
						<video
							src={vid.previewUrl}
							controls
							preload="metadata"
							className="max-h-52 max-w-[320px] rounded-lg bg-black/80"
						/>
					)}
					<div className="flex items-center gap-2 px-0.5">
						<Film size={13} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate font-medium text-(--omp-text)">{vid.name}</span>
						<span className="shrink-0 text-omp-xxs text-(--omp-dim)">{formatAttachmentSize(vid.size)}</span>
					</div>
				</div>
			))}
			{files.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{files.map(file => (
						<div
							key={file.id}
							className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-omp-xs"
							title={file.path || file.name}
						>
							{file.kind === "image" ? (
								<ImageIcon size={13} className="shrink-0 text-(--omp-accent)" />
							) : (
								<FileText size={13} className="shrink-0 text-(--omp-accent)" />
							)}
							<span className="truncate font-medium text-(--omp-text)">{file.name}</span>
							<span className="shrink-0 text-omp-xxs text-(--omp-dim)">{formatAttachmentSize(file.size)}</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
