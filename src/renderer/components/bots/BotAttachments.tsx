import { ExternalLink, FileText, Film, Image as ImageIcon, X } from "lucide-react";
import { memo, useEffect, useState } from "react";
import type { BotAttachment, BotAttachmentKind } from "../../../shared/bot-protocol";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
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

function revokeBlobUrl(url: string | undefined): void {
	if (!url?.startsWith("blob:")) return;
	if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
		try {
			URL.revokeObjectURL(url);
		} catch {
			// ignore revoke failure
		}
	}
}

export function revokeAttachmentBlobUrls(attachments?: BotAttachment[]): void {
	if (!attachments) return;
	for (const att of attachments) revokeBlobUrl(att.previewUrl);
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
			if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
				try {
					previewUrl = URL.createObjectURL(file);
				} catch {
					// fall back to data URL below
				}
			}
			// Only inline base64 when no local path exists or when targeting a remote/Docker host (#26).
			if (!localPath || requireInlineData || !previewUrl) {
				const dataUrl = await fileToDataUrl(file).catch(() => "");
				if (dataUrl) {
					if (!previewUrl) previewUrl = dataUrl;
					if (!localPath || requireInlineData) {
						const comma = dataUrl.indexOf(",");
						if (comma !== -1) data = dataUrl.slice(comma + 1);
					}
				}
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
	const t = useT();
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
						aria-label={t("bots.removeAttachment", { name: att.name })}
						onClick={() => {
							revokeBlobUrl(att.previewUrl);
							onRemove(att.id);
						}}
						className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-full text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<X size={11} />
					</button>
				</div>
			))}
		</div>
	);
}

function BotImageAttachment({ attachment, botId }: { attachment: BotAttachment; botId?: string }) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const [resolvedUrl, setResolvedUrl] = useState<string | null>(attachment.previewUrl ?? null);

	useEffect(() => {
		if (attachment.previewUrl) {
			setResolvedUrl(attachment.previewUrl);
			return;
		}
		if (!attachment.path) {
			setResolvedUrl(null);
			return;
		}
		let cancelled = false;
		let objectUrl: string | null = null;
		if (hostMode !== "local" && botId) {
			void useBotHostStore
				.getState()
				.downloadFile(botId, attachment.path)
				.then(blob => {
					if (cancelled) return;
					if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
						objectUrl = URL.createObjectURL(blob);
						setResolvedUrl(objectUrl);
					}
				})
				.catch(() => {
					if (!cancelled) setResolvedUrl(null);
				});
			return () => {
				cancelled = true;
				if (objectUrl) revokeBlobUrl(objectUrl);
			};
		}
		if (typeof window === "undefined" || !window.omp?.fs?.readImage) {
			setResolvedUrl(null);
			return;
		}
		void window.omp.fs
			.readImage(attachment.path)
			.then(res => {
				if (!cancelled && res?.ok && res.dataUrl) {
					setResolvedUrl(res.dataUrl);
				}
			})
			.catch(() => {
				// fallback to file chip below
			});
		return () => {
			cancelled = true;
		};
	}, [attachment.previewUrl, attachment.path, botId, hostMode]);

	if (resolvedUrl) {
		return (
			<div className="overflow-hidden rounded-xl border border-(--omp-border-muted)/70">
				<ZoomableImage src={resolvedUrl} alt={attachment.name} className="max-h-48 max-w-[240px] object-cover" />
			</div>
		);
	}

	return <BotFileAttachmentPill attachment={attachment} botId={botId} openLabel={t("bots.openFile")} />;
}

function BotVideoAttachment({ attachment, botId }: { attachment: BotAttachment; botId?: string }) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const inlinePreview =
		attachment.previewUrl && !(attachment.previewUrl.startsWith("blob:") && attachment.path)
			? attachment.previewUrl
			: null;
	const [diskVideoUrl, setDiskVideoUrl] = useState<string | null>(null);
	const [fallbackAttempted, setFallbackAttempted] = useState(false);
	const shouldLoadFromDisk = Boolean(attachment.path && (!inlinePreview || fallbackAttempted));

	useEffect(() => {
		if (!shouldLoadFromDisk || !attachment.path) {
			setDiskVideoUrl(null);
			return;
		}
		let cancelled = false;
		let openedUrl: string | null = null;
		let objectUrl: string | null = null;
		// Remote/Docker containers store attachments inside container paths; fetch via authenticated downloadFile (#26).
		if (hostMode !== "local" && botId) {
			void useBotHostStore
				.getState()
				.downloadFile(botId, attachment.path)
				.then(blob => {
					if (cancelled) return;
					if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
						const typed =
							attachment.mimeType && !blob.type ? new Blob([blob], { type: attachment.mimeType }) : blob;
						objectUrl = URL.createObjectURL(typed);
						setDiskVideoUrl(objectUrl);
					}
				})
				.catch(() => {
					if (!cancelled) setDiskVideoUrl(null);
				});
			return () => {
				cancelled = true;
				if (objectUrl) revokeBlobUrl(objectUrl);
			};
		}
		if (typeof window === "undefined" || !window.omp?.fs?.openVideo) {
			setDiskVideoUrl(null);
			return;
		}
		void window.omp.fs
			.openVideo(attachment.path)
			.then(res => {
				if (cancelled) {
					if (res?.url) void window.omp?.fs?.releaseVideo?.(res.url);
					return;
				}
				if (res?.url) {
					openedUrl = res.url;
					setDiskVideoUrl(res.url);
				}
			})
			.catch(() => {
				// fallback to clickable chip footer
			});
		return () => {
			cancelled = true;
			if (openedUrl) void window.omp?.fs?.releaseVideo?.(openedUrl);
		};
	}, [attachment.mimeType, attachment.path, botId, hostMode, shouldLoadFromDisk]);

	const activeVideoUrl = diskVideoUrl ?? (fallbackAttempted ? null : inlinePreview);

	const openAttachment = () => {
		if (!attachment.path) return;
		if (hostMode !== "local" && botId) {
			void useBotHostStore
				.getState()
				.downloadFile(botId, attachment.path)
				.then(blob => {
					const url = URL.createObjectURL(blob);
					const a = document.createElement("a");
					a.href = url;
					a.download = attachment.name;
					a.click();
					setTimeout(() => URL.revokeObjectURL(url), 1000);
				})
				.catch(() => undefined);
			return;
		}
		void window.omp?.system?.openPath?.(attachment.path);
	};

	return (
		<div className="omp-bot-surface-subtle flex flex-col gap-1.5 overflow-hidden rounded-xl p-2 text-omp-xs">
			{activeVideoUrl && (
				<video
					src={activeVideoUrl}
					controls
					preload="metadata"
					onError={() => {
						if (!fallbackAttempted && attachment.path && activeVideoUrl === inlinePreview) {
							setFallbackAttempted(true);
						}
					}}
					className="max-h-52 max-w-[320px] rounded-lg bg-black/80"
				/>
			)}
			<div className="flex items-center justify-between gap-2 px-0.5">
				<div className="flex min-w-0 items-center gap-2">
					<Film size={13} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate font-medium text-(--omp-text)">{attachment.name}</span>
					<span className="shrink-0 text-omp-xxs text-(--omp-dim)">{formatAttachmentSize(attachment.size)}</span>
				</div>
				{attachment.path && (
					<button
						type="button"
						onClick={openAttachment}
						title={t("bots.openFile")}
						aria-label={t("bots.openFile")}
						className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<ExternalLink size={11} />
					</button>
				)}
			</div>
		</div>
	);
}

function BotFileAttachmentPill({
	attachment,
	botId,
	openLabel,
}: {
	attachment: BotAttachment;
	botId?: string;
	openLabel: string;
}) {
	const hostMode = useBotHostStore(s => s.hostMode);
	const canOpenRemote = Boolean(hostMode !== "local" && botId && attachment.path);
	const canOpenLocal = Boolean(
		hostMode === "local" && attachment.path && typeof window !== "undefined" && window.omp?.system?.openPath,
	);
	const canOpen = canOpenRemote || canOpenLocal;
	const icon =
		attachment.kind === "image" ? (
			<ImageIcon size={13} className="shrink-0 text-(--omp-accent)" />
		) : (
			<FileText size={13} className="shrink-0 text-(--omp-accent)" />
		);

	if (canOpen) {
		return (
			<button
				type="button"
				onClick={() => {
					if (!attachment.path) return;
					if (canOpenRemote && botId) {
						void useBotHostStore
							.getState()
							.downloadFile(botId, attachment.path)
							.then(blob => {
								const url = URL.createObjectURL(blob);
								const a = document.createElement("a");
								a.href = url;
								a.download = attachment.name;
								a.click();
								setTimeout(() => URL.revokeObjectURL(url), 1000);
							})
							.catch(() => undefined);
						return;
					}
					void window.omp?.system?.openPath?.(attachment.path);
				}}
				title={`${openLabel}: ${attachment.path || attachment.name}`}
				className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-omp-xs transition-colors hover:border-(--omp-accent)/60 hover:bg-(--omp-selected-bg)"
			>
				{icon}
				<span className="truncate font-medium text-(--omp-text)">{attachment.name}</span>
				<span className="shrink-0 text-omp-xxs text-(--omp-dim)">{formatAttachmentSize(attachment.size)}</span>
				<ExternalLink size={11} className="shrink-0 text-(--omp-dim)" />
			</button>
		);
	}

	return (
		<div
			className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-omp-xs"
			title={attachment.path || attachment.name}
		>
			{icon}
			<span className="truncate font-medium text-(--omp-text)">{attachment.name}</span>
			<span className="shrink-0 text-omp-xxs text-(--omp-dim)">{formatAttachmentSize(attachment.size)}</span>
		</div>
	);
}

export const BotMessageAttachments = memo(function BotMessageAttachments({
	attachments,
	botId,
}: {
	attachments?: BotAttachment[];
	botId?: string;
}) {
	const t = useT();
	if (!attachments || attachments.length === 0) return null;
	const images = attachments.filter(a => a.kind === "image");
	const videos = attachments.filter(a => a.kind === "video");
	const files = attachments.filter(a => a.kind === "file");

	return (
		<div className="flex flex-col gap-2" data-bot-message-attachments="">
			{images.length > 0 && (
				<div className="flex flex-wrap gap-2">
					{images.map(img => (
						<BotImageAttachment key={img.id} attachment={img} botId={botId} />
					))}
				</div>
			)}
			{videos.map(vid => (
				<BotVideoAttachment key={vid.id} attachment={vid} botId={botId} />
			))}
			{files.length > 0 && (
				<div className="flex flex-wrap gap-1.5">
					{files.map(file => (
						<BotFileAttachmentPill key={file.id} attachment={file} botId={botId} openLabel={t("bots.openFile")} />
					))}
				</div>
			)}
		</div>
	);
});
