import { Download, ExternalLink, Eye, FileText, Film, Image as ImageIcon, ShieldAlert, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { BotAttachment, BotAttachmentKind, BotHostMode } from "../../../shared/bot-protocol";
import { describeError } from "../../lib/errors";
import { translate, useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { Button, Modal, Spinner } from "../common";
import { ZoomableImage } from "../common/ImageViewer";

const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|m4v|ogv)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const CSV_EXT_RE = /\.(?:csv|tsv)$/i;
const SVG_EXT_RE = /\.svg$/i;
const PDF_EXT_RE = /\.pdf$/i;
const HTML_EXT_RE = /\.html?$/i;
const MAX_CSV_PREVIEW_ROWS = 500;

const SAFE_SVG_PREVIEW_URL_RE = /^(?:data:image\/svg\+xml;|blob:)/i;
const SAFE_PDF_PREVIEW_URL_RE = /^data:application\/pdf;/i;
const SAFE_IMAGE_PREVIEW_URL_RE = /^(?:data:image\/|blob:)/i;
const SAFE_VIDEO_PREVIEW_URL_RE = /^(?:data:video\/|blob:)/i;
const SAFE_IMAGE_MIME_RE = /^image\/[a-z0-9!#$&^_.+-]+$/i;
const SAFE_VIDEO_MIME_RE = /^video\/[a-z0-9!#$&^_.+-]+$/i;
const SAFE_DOWNLOAD_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

function sanitizeImagePreviewUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	const trimmed = url.trim();
	return SAFE_IMAGE_PREVIEW_URL_RE.test(trimmed) ? trimmed : null;
}

function sanitizeImageMime(mimeType: string | null | undefined): string {
	const trimmed = mimeType?.trim() ?? "";
	return SAFE_IMAGE_MIME_RE.test(trimmed) ? trimmed : "image/png";
}

function sanitizeVideoPreviewUrl(url: string | null | undefined): string | null {
	if (!url) return null;
	const trimmed = url.trim();
	return SAFE_VIDEO_PREVIEW_URL_RE.test(trimmed) ? trimmed : null;
}

function sanitizeVideoMime(mimeType: string | null | undefined): string {
	const trimmed = mimeType?.trim() ?? "";
	return SAFE_VIDEO_MIME_RE.test(trimmed) ? trimmed : "video/mp4";
}

function isSafeArtifactPreviewUrl(kind: BotArtifactPreviewKind, previewUrl: string | undefined): previewUrl is string {
	if (!previewUrl) return false;
	const trimmed = previewUrl.trim();
	if (kind === "svg") return SAFE_SVG_PREVIEW_URL_RE.test(trimmed);
	if (kind === "pdf") return SAFE_PDF_PREVIEW_URL_RE.test(trimmed);
	return false;
}

export type BotArtifactPreviewKind = "markdown" | "csv" | "svg" | "pdf" | "html";

export function detectArtifactPreviewKind(
	attachment: Pick<BotAttachment, "name" | "mimeType">,
): BotArtifactPreviewKind | null {
	const name = attachment.name || "";
	const mime = (attachment.mimeType || "").toLowerCase();
	if (MARKDOWN_EXT_RE.test(name) || mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
	if (CSV_EXT_RE.test(name) || mime === "text/csv" || mime === "text/tab-separated-values") return "csv";
	if (SVG_EXT_RE.test(name) || mime === "image/svg+xml") return "svg";
	if (PDF_EXT_RE.test(name) || mime === "application/pdf") return "pdf";
	if (HTML_EXT_RE.test(name) || mime === "text/html") return "html";
	return null;
}

export function parseCsvPreview(
	text: string,
	options?: { delimiter?: "," | "\t"; maxRows?: number },
): { headers: string[]; rows: string[][]; totalRows: number; truncated: boolean } {
	const delimiter = options?.delimiter ?? ",";
	const maxRows = options?.maxRows ?? MAX_CSV_PREVIEW_ROWS;
	const parsedRows: string[][] = [];
	let currentRow: string[] = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
		} else if (ch === delimiter) {
			currentRow.push(field);
			field = "";
		} else if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && text[i + 1] === "\n") i += 1;
			currentRow.push(field);
			field = "";
			if (currentRow.some(cell => cell.length > 0)) {
				parsedRows.push(currentRow);
			}
			currentRow = [];
		} else {
			field += ch;
		}
	}
	if (field.length > 0 || currentRow.length > 0) {
		currentRow.push(field);
		if (currentRow.some(cell => cell.length > 0)) {
			parsedRows.push(currentRow);
		}
	}
	if (parsedRows.length === 0) {
		return { headers: [], rows: [], totalRows: 0, truncated: false };
	}
	const headers = parsedRows[0] ?? [];
	const bodyRows = parsedRows.slice(1);
	const truncated = bodyRows.length > maxRows;
	return {
		headers,
		rows: truncated ? bodyRows.slice(0, maxRows) : bodyRows,
		totalRows: bodyRows.length,
		truncated,
	};
}

function decodeBase64ToUtf8(base64: string): string {
	const bin = atob(base64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i += 1) {
		bytes[i] = bin.charCodeAt(i);
	}
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function encodeUtf8ToBase64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return btoa(binary);
}
export const MAX_REMOTE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_REMOTE_TOTAL_BASE64_BYTES = 15 * 1024 * 1024;
const MAX_INLINE_DATA_BYTES = MAX_REMOTE_ATTACHMENT_BYTES;

export function extractClipboardFiles(clipboardData: DataTransfer | null | undefined): File[] {
	if (!clipboardData) return [];
	if (clipboardData.files && clipboardData.files.length > 0) {
		return Array.from(clipboardData.files);
	}
	const files: File[] = [];
	if (clipboardData.items) {
		for (const item of Array.from(clipboardData.items)) {
			if (item.kind === "file") {
				const file = item.getAsFile();
				if (file) files.push(file);
			}
		}
	}
	return files;
}

export function estimateAttachmentBase64Bytes(attachment: Pick<BotAttachment, "data" | "size">): number {
	if (typeof attachment.data === "string") return attachment.data.length;
	if (Number.isFinite(attachment.size) && attachment.size > 0) {
		return Math.ceil((attachment.size * 4) / 3);
	}
	return 0;
}

export function filterAttachmentsWithinRemoteBudget(
	existing: readonly BotAttachment[],
	incoming: readonly BotAttachment[],
	maxBytes = MAX_REMOTE_TOTAL_BASE64_BYTES,
): { accepted: BotAttachment[]; rejected: BotAttachment[] } {
	let used = 0;
	for (const item of existing) used += estimateAttachmentBase64Bytes(item);
	const accepted: BotAttachment[] = [];
	const rejected: BotAttachment[] = [];
	for (const item of incoming) {
		const itemBytes = estimateAttachmentBase64Bytes(item);
		if (used + itemBytes <= maxBytes) {
			used += itemBytes;
			accepted.push(item);
		} else {
			rejected.push(item);
		}
	}
	return { accepted, rejected };
}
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

async function fileToDataUrl(file: File): Promise<string> {
	if (typeof FileReader === "undefined") {
		const buf = await file.arrayBuffer();
		const bytes = new Uint8Array(buf);
		let binary = "";
		for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
		const mime = file.type || "application/octet-stream";
		return `data:${mime};base64,${btoa(binary)}`;
	}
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
	options?: { onOversized?: (files: Array<{ name: string; size: number }>) => void },
): Promise<BotAttachment[]> {
	const results: BotAttachment[] = [];
	const oversized: Array<{ name: string; size: number }> = [];
	for (const file of files) {
		const kind = inferAttachmentKind(file);
		const fallbackName = file.name || (kind === "image" ? "image.png" : kind === "video" ? "video.mp4" : "file");
		const localPath = typeof window !== "undefined" ? window.omp?.app?.pathForFile?.(file) || undefined : undefined;
		const needsInlineData = requireInlineData || !localPath;
		if (needsInlineData && file.size > MAX_INLINE_DATA_BYTES) {
			oversized.push({ name: fallbackName, size: file.size });
			continue;
		}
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
			if (needsInlineData || !previewUrl) {
				const dataUrl = await fileToDataUrl(file).catch(() => "");
				if (dataUrl) {
					if (!previewUrl) previewUrl = dataUrl;
					if (needsInlineData) {
						const comma = dataUrl.indexOf(",");
						if (comma !== -1) data = dataUrl.slice(comma + 1);
					}
				}
			}
		} else if (needsInlineData && file.size <= MAX_INLINE_DATA_BYTES) {
			const dataUrl = await fileToDataUrl(file).catch(() => "");
			const comma = dataUrl.indexOf(",");
			if (comma !== -1) data = dataUrl.slice(comma + 1);
		}

		// Never stage a phantom attachment without either a local disk path or inline payload bytes.
		if (needsInlineData && data === undefined) {
			revokeBlobUrl(previewUrl);
			revokeAttachmentBlobUrls(results);
			throw new Error(`Failed to read ${fallbackName}.`);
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
			name: fallbackName,
			mimeType,
			size: file.size,
			...(localPath ? { path: localPath } : {}),
			...(data !== undefined ? { data } : {}),
			...(previewUrl ? { previewUrl } : {}),
		});
	}
	if (oversized.length > 0) {
		if (options?.onOversized) {
			options.onOversized(oversized);
		} else {
			revokeAttachmentBlobUrls(results);
			throw new Error(
				translate("bots.attachmentTooLarge", {
					names: oversized.map(item => item.name).join(", "),
					max: formatAttachmentSize(MAX_INLINE_DATA_BYTES),
				}),
			);
		}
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
			{attachments.map(att => {
				const safeThumbUrl = att.kind === "image" ? sanitizeImagePreviewUrl(att.previewUrl) : null;
				return (
					<div
						key={att.id}
						className="omp-bot-surface-subtle group relative flex items-center gap-2 rounded-xl px-2 py-1.5 pr-7 text-omp-xxs"
					>
						{safeThumbUrl ? (
							<img src={safeThumbUrl} alt={att.name} className="size-8 shrink-0 rounded-lg object-cover" />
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
				);
			})}
		</div>
	);
}

const DOWNLOAD_REVOKE_DELAY_MS = 15_000;

async function openOrDownloadAttachment(
	attachment: BotAttachment,
	hostMode: BotHostMode,
	botId?: string,
): Promise<void> {
	if (!attachment.path) return;
	if (hostMode !== "local") {
		if (!botId) return;
		try {
			const blob = await useBotHostStore.getState().downloadFile(botId, attachment.path);
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = attachment.name;
			a.click();
			setTimeout(() => revokeBlobUrl(url), DOWNLOAD_REVOKE_DELAY_MS);
		} catch (err) {
			toast({ variant: "error", title: translate("bots.actionFailed"), message: describeError(err) });
		}
		return;
	}
	try {
		const res = await window.omp?.system?.openPath?.(attachment.path);
		if (res && !res.ok && res.error) {
			toast({ variant: "error", title: translate("bots.actionFailed"), message: res.error });
		}
	} catch (err) {
		toast({ variant: "error", title: translate("bots.actionFailed"), message: describeError(err) });
	}
}

function BotImageAttachment({ attachment, botId }: { attachment: BotAttachment; botId?: string }) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const safeMime = sanitizeImageMime(attachment.mimeType);
	const inlinePreview =
		sanitizeImagePreviewUrl(attachment.previewUrl) ??
		(attachment.data ? `data:${safeMime};base64,${attachment.data}` : null);
	const [diskImageUrl, setDiskImageUrl] = useState<string | null>(null);
	const [fallbackAttempted, setFallbackAttempted] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset recovery state when switching attachment or host mode
	useEffect(() => {
		setFallbackAttempted(false);
		setLoadFailed(false);
	}, [attachment.id, attachment.path, attachment.previewUrl, attachment.data, hostMode]);

	const shouldLoadFromDisk = Boolean(attachment.path && (!inlinePreview || fallbackAttempted));

	useEffect(() => {
		if (!shouldLoadFromDisk || !attachment.path) {
			setDiskImageUrl(null);
			return;
		}
		setDiskImageUrl(null);
		let cancelled = false;
		let objectUrl: string | null = null;
		if (hostMode !== "local") {
			if (!botId) {
				setDiskImageUrl(null);
				return;
			}
			void useBotHostStore
				.getState()
				.downloadFile(botId, attachment.path)
				.then(blob => {
					if (cancelled) return;
					if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
						const typed =
							!blob.type || !SAFE_IMAGE_MIME_RE.test(blob.type) ? new Blob([blob], { type: safeMime }) : blob;
						objectUrl = URL.createObjectURL(typed);
						setDiskImageUrl(objectUrl);
					}
				})
				.catch(() => {
					if (!cancelled) setDiskImageUrl(null);
				});
			return () => {
				cancelled = true;
				if (objectUrl) revokeBlobUrl(objectUrl);
			};
		}
		if (typeof window === "undefined" || !window.omp?.fs?.readImage) {
			setDiskImageUrl(null);
			return;
		}
		void window.omp.fs
			.readImage(attachment.path)
			.then(res => {
				const safeDiskUrl = res?.ok ? sanitizeImagePreviewUrl(res.dataUrl) : null;
				if (!cancelled && safeDiskUrl) {
					setDiskImageUrl(safeDiskUrl);
				}
			})
			.catch(() => {
				// fallback to file chip below
			});
		return () => {
			cancelled = true;
		};
	}, [attachment.path, botId, hostMode, safeMime, shouldLoadFromDisk]);

	const resolvedUrl = loadFailed ? null : (diskImageUrl ?? (fallbackAttempted ? null : inlinePreview));

	const handleDownloadImage = () => {
		if (!resolvedUrl) return;
		if (hostMode !== "local" && botId && attachment.path) {
			void openOrDownloadAttachment(attachment, hostMode, botId);
			return;
		}
		const safeHref = sanitizeImagePreviewUrl(resolvedUrl);
		if (!safeHref || typeof document === "undefined") return;
		const a = document.createElement("a");
		a.href = safeHref;
		a.download = attachment.name || "image.png";
		document.body.appendChild(a);
		a.click();
		a.remove();
	};

	if (resolvedUrl) {
		return (
			<div className="group/img relative inline-block overflow-hidden rounded-xl border border-(--omp-border-muted)/70">
				<ZoomableImage
					src={resolvedUrl}
					alt={attachment.name}
					onError={() => {
						if (!fallbackAttempted && attachment.path && resolvedUrl === inlinePreview) {
							setFallbackAttempted(true);
						} else {
							setLoadFailed(true);
						}
					}}
					className="max-h-48 max-w-[240px] object-cover"
				/>
				<button
					type="button"
					data-bot-image-download={attachment.id}
					aria-label={t("bots.download")}
					title={t("bots.download")}
					onClick={event => {
						event.stopPropagation();
						handleDownloadImage();
					}}
					className="absolute right-1.5 bottom-1.5 inline-flex size-6 items-center justify-center rounded-md border border-(--omp-border) bg-(--omp-bg-elevated)/90 text-(--omp-text) opacity-0 shadow-(--omp-shadow-xs) transition-opacity hover:bg-(--omp-selected-bg) group-hover/img:opacity-100 focus-visible:opacity-100"
				>
					<Download size={12} />
				</button>
			</div>
		);
	}

	return <BotFileAttachmentPill attachment={attachment} botId={botId} openLabel={t("bots.openFile")} />;
}

function BotVideoAttachment({ attachment, botId }: { attachment: BotAttachment; botId?: string }) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const safeVideoMime = sanitizeVideoMime(attachment.mimeType);
	const safeVideoPreview = sanitizeVideoPreviewUrl(attachment.previewUrl);
	const inlinePreview =
		safeVideoPreview && !(safeVideoPreview.startsWith("blob:") && attachment.path) ? safeVideoPreview : null;
	const [diskVideoUrl, setDiskVideoUrl] = useState<string | null>(null);
	const [fallbackAttempted, setFallbackAttempted] = useState(false);
	const [opening, setOpening] = useState(false);
	const openingRef = useRef(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset fallback state when switching attachment or host mode
	useEffect(() => {
		setFallbackAttempted(false);
	}, [attachment.id, attachment.path, attachment.previewUrl, hostMode]);

	const shouldLoadFromDisk = Boolean(attachment.path && (!inlinePreview || fallbackAttempted));

	useEffect(() => {
		if (!shouldLoadFromDisk || !attachment.path) {
			setDiskVideoUrl(null);
			return;
		}
		setDiskVideoUrl(null);
		let cancelled = false;
		let openedUrl: string | null = null;
		let objectUrl: string | null = null;
		// Remote/Docker containers store attachments inside container paths; fetch via authenticated downloadFile (#26).
		if (hostMode !== "local") {
			if (!botId) {
				setDiskVideoUrl(null);
				return;
			}
			void useBotHostStore
				.getState()
				.downloadFile(botId, attachment.path)
				.then(blob => {
					if (cancelled) return;
					if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
						const typed =
							!blob.type || !SAFE_VIDEO_MIME_RE.test(blob.type)
								? new Blob([blob], { type: safeVideoMime })
								: blob;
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
	}, [attachment.path, botId, hostMode, safeVideoMime, shouldLoadFromDisk]);

	const activeVideoUrl = diskVideoUrl ?? (fallbackAttempted ? null : inlinePreview);
	const canOpenRemote = Boolean(hostMode !== "local" && botId && attachment.path);
	const canOpenLocal = Boolean(
		hostMode === "local" && attachment.path && typeof window !== "undefined" && window.omp?.system?.openPath,
	);
	const canOpen = canOpenRemote || canOpenLocal;

	const openAttachment = () => {
		if (!canOpen || openingRef.current) return;
		openingRef.current = true;
		setOpening(true);
		void openOrDownloadAttachment(attachment, hostMode, botId).finally(() => {
			openingRef.current = false;
			setOpening(false);
		});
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
				{canOpen && (
					<button
						type="button"
						disabled={opening}
						onClick={openAttachment}
						title={t("bots.openFile")}
						aria-label={t("bots.openFile")}
						className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
					>
						<ExternalLink size={11} />
					</button>
				)}
			</div>
		</div>
	);
}

async function downloadAttachmentDirect(
	attachment: BotAttachment,
	hostMode: BotHostMode,
	botId?: string,
): Promise<void> {
	if (typeof document === "undefined") return;
	if (attachment.data) {
		const rawMime = attachment.mimeType?.trim() ?? "";
		const mime = SAFE_DOWNLOAD_MIME_RE.test(rawMime) ? rawMime : "application/octet-stream";
		const a = document.createElement("a");
		a.href = `data:${mime};base64,${attachment.data}`;
		a.download = attachment.name || "artifact";
		document.body.appendChild(a);
		a.click();
		a.remove();
		return;
	}
	if (!attachment.path) return;
	if (hostMode !== "local" && botId) {
		await openOrDownloadAttachment(attachment, hostMode, botId);
		return;
	}
	if (botId) {
		try {
			const rawMime = attachment.mimeType?.trim() ?? "";
			const blobMime = SAFE_DOWNLOAD_MIME_RE.test(rawMime) ? rawMime : "application/octet-stream";
			let blob: Blob;
			try {
				const downloaded = await useBotHostStore.getState().downloadFile(botId, attachment.path);
				blob = new Blob([downloaded], { type: blobMime });
			} catch {
				const content = await useBotHostStore.getState().readFile(botId, attachment.path);
				blob = new Blob([content], {
					type: SAFE_DOWNLOAD_MIME_RE.test(rawMime) ? rawMime : "text/plain;charset=utf-8",
				});
			}
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = attachment.name || "artifact";
			document.body.appendChild(a);
			a.click();
			a.remove();
			setTimeout(() => revokeBlobUrl(url), DOWNLOAD_REVOKE_DELAY_MS);
			return;
		} catch {
			// Fall back to system openPath
		}
	}
	await openOrDownloadAttachment(attachment, hostMode, botId);
}

function BotArtifactPreviewModal({
	open,
	attachment,
	kind,
	botId,
	onClose,
}: {
	open: boolean;
	attachment: BotAttachment;
	kind: BotArtifactPreviewKind;
	botId?: string;
	onClose: () => void;
}) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [textContent, setTextContent] = useState<string | null>(null);
	const [mediaUrl, setMediaUrl] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		let createdBlobUrl: string | null = null;
		setLoading(true);
		setError(null);
		setTextContent(null);
		setMediaUrl(null);

		const load = async () => {
			if (kind === "markdown" || kind === "csv" || kind === "html") {
				if (attachment.data) {
					if (!cancelled) setTextContent(decodeBase64ToUtf8(attachment.data));
					return;
				}
				if (attachment.path && botId) {
					try {
						const content = await useBotHostStore.getState().readFile(botId, attachment.path);
						if (!cancelled) setTextContent(content);
						return;
					} catch (err) {
						if (hostMode !== "local") {
							const blob = await useBotHostStore.getState().downloadFile(botId, attachment.path);
							const text = await blob.text();
							if (!cancelled) setTextContent(text);
							return;
						}
						throw err;
					}
				}
				throw new Error(t("bots.attachments.previewUnavailable"));
			}

			// SVG or PDF binary/data URL preview — always force the hardcoded canonical MIME
			// so a spoofed attachment.mimeType (e.g. text/html on a .pdf filename) can never
			// execute active content inside an unsandboxed iframe.
			const canonicalMime = kind === "svg" ? "image/svg+xml" : "application/pdf";
			if (attachment.data) {
				if (!cancelled) setMediaUrl(`data:${canonicalMime};base64,${attachment.data}`);
				return;
			}
			if (isSafeArtifactPreviewUrl(kind, attachment.previewUrl)) {
				if (!cancelled) setMediaUrl(attachment.previewUrl.trim());
				return;
			}
			if (attachment.path && botId) {
				if (kind === "svg" && hostMode === "local") {
					const content = await useBotHostStore.getState().readFile(botId, attachment.path);
					if (!cancelled) setMediaUrl(`data:image/svg+xml;base64,${encodeUtf8ToBase64(content)}`);
					return;
				}
				// Works for BOTH remote (HTTP file download) AND local (bridge.readFileBytes) PDFs & SVGs.
				const blob = await useBotHostStore.getState().downloadFile(botId, attachment.path);
				const typed = new Blob([blob], { type: canonicalMime });
				createdBlobUrl = URL.createObjectURL(typed);
				if (!cancelled) setMediaUrl(createdBlobUrl);
				return;
			}
			throw new Error(t("bots.attachments.previewUnavailable"));
		};

		void load()
			.catch(err => {
				if (!cancelled) setError(describeError(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});

		return () => {
			cancelled = true;
			if (createdBlobUrl) revokeBlobUrl(createdBlobUrl);
		};
	}, [attachment.data, attachment.path, attachment.previewUrl, botId, hostMode, kind, open, t]);

	const csvData = useMemo(() => {
		if (kind !== "csv" || textContent === null) return null;
		const delimiter: "," | "\t" =
			attachment.name.toLowerCase().endsWith(".tsv") || attachment.mimeType === "text/tab-separated-values"
				? "\t"
				: ",";
		return parseCsvPreview(textContent, { delimiter });
	}, [attachment.mimeType, attachment.name, kind, textContent]);

	return (
		<Modal
			open={open}
			onClose={onClose}
			size="lg"
			title={
				<div className="flex min-w-0 items-center justify-between gap-3 pr-6">
					<span className="truncate font-mono text-omp-sm">{attachment.name}</span>
					<Button
						type="button"
						size="sm"
						variant="secondary"
						data-artifact-preview-download={attachment.id}
						onClick={() => void downloadAttachmentDirect(attachment, hostMode, botId)}
					>
						<Download size={12} className="mr-1" />
						{t("bots.download")}
					</Button>
				</div>
			}
		>
			<div data-bot-artifact-preview-modal={attachment.id} className="flex min-h-[260px] flex-col gap-2">
				{loading ? (
					<div className="flex flex-1 items-center justify-center py-12">
						<Spinner size="md" />
					</div>
				) : error ? (
					<div className="flex flex-col items-center justify-center gap-3 py-10 text-center text-omp-xs text-(--omp-muted)">
						<p>{error}</p>
						{attachment.path && (
							<Button
								type="button"
								size="sm"
								variant="secondary"
								onClick={() => void openOrDownloadAttachment(attachment, hostMode, botId)}
							>
								<ExternalLink size={12} className="mr-1" />
								{t("bots.openFile")}
							</Button>
						)}
					</div>
				) : kind === "markdown" ? (
					<div
						data-artifact-preview-kind="markdown"
						className="omp-bot-prose max-h-[65vh] overflow-y-auto rounded-lg border border-(--omp-border-muted) p-4 text-omp-sm text-(--omp-text)"
					>
						{textContent?.trim() ? (
							<MarkdownRenderer content={textContent} />
						) : (
							<p className="text-omp-xs text-(--omp-muted)">{t("bots.attachments.previewEmpty")}</p>
						)}
					</div>
				) : kind === "csv" ? (
					<div data-artifact-preview-kind="csv" className="flex flex-col gap-2">
						{csvData && csvData.headers.length > 0 ? (
							<>
								<div className="max-h-[65vh] overflow-auto rounded-lg border border-(--omp-border-muted)">
									<table className="w-full border-collapse text-left text-omp-xs tabular-nums">
										<thead>
											<tr className="border-b border-(--omp-border-muted) bg-(--omp-selected-bg)/60 text-(--omp-muted)">
												{csvData.headers.map((col, idx) => (
													<th key={`${col}-${idx}`} className="whitespace-nowrap px-3 py-1.5 font-medium">
														{col}
													</th>
												))}
											</tr>
										</thead>
										<tbody className="divide-y divide-(--omp-border-muted)">
											{csvData.rows.map((row, rowIdx) => (
												<tr key={`r-${rowIdx}`} className="hover:bg-(--omp-selected-bg)/40">
													{csvData.headers.map((_, colIdx) => (
														<td key={`c-${rowIdx}-${colIdx}`} className="px-3 py-1.5 text-(--omp-text)">
															{row[colIdx] ?? ""}
														</td>
													))}
												</tr>
											))}
										</tbody>
									</table>
								</div>
								{csvData.truncated && (
									<p className="text-omp-xxs text-(--omp-muted)">
										{t("bots.attachments.csvTruncated", {
											shown: csvData.rows.length,
											total: csvData.totalRows,
										})}
									</p>
								)}
							</>
						) : (
							<p className="py-6 text-center text-omp-xs text-(--omp-muted)">
								{t("bots.attachments.previewEmpty")}
							</p>
						)}
					</div>
				) : kind === "svg" ? (
					<div
						data-artifact-preview-kind="svg"
						className="flex max-h-[65vh] items-center justify-center overflow-auto rounded-lg border border-(--omp-border-muted) p-4"
					>
						{mediaUrl ? (
							<img src={mediaUrl} alt={attachment.name} className="max-h-[58vh] max-w-full object-contain" />
						) : (
							<p className="text-omp-xs text-(--omp-muted)">{t("bots.attachments.previewUnavailable")}</p>
						)}
					</div>
				) : kind === "pdf" ? (
					<div data-artifact-preview-kind="pdf" className="flex flex-col gap-2">
						{mediaUrl ? (
							<iframe
								src={mediaUrl}
								title={attachment.name}
								className="h-[65vh] w-full rounded-lg border border-(--omp-border-muted)"
							/>
						) : (
							<p className="py-6 text-center text-omp-xs text-(--omp-muted)">
								{t("bots.attachments.previewUnavailable")}
							</p>
						)}
					</div>
				) : (
					<div data-artifact-preview-kind="html" className="flex flex-col gap-2">
						<div className="inline-flex items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
							<ShieldAlert size={12} className="shrink-0 text-(--omp-accent)" />
							<span>{t("bots.attachments.sandboxedHtmlHint")}</span>
						</div>
						<iframe
							srcDoc={textContent ?? ""}
							sandbox=""
							title={attachment.name}
							className="h-[62vh] w-full rounded-lg border border-(--omp-border-muted) bg-white"
						/>
					</div>
				)}
			</div>
		</Modal>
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
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const [opening, setOpening] = useState(false);
	const [previewOpen, setPreviewOpen] = useState(false);
	const openingRef = useRef(false);
	const previewKind = detectArtifactPreviewKind(attachment);
	const canPreview = Boolean(previewKind && (attachment.data || attachment.previewUrl || (attachment.path && botId)));
	const canDownload = Boolean(attachment.data || attachment.path);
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

	const triggerOpen = () => {
		if (!canOpen || openingRef.current) return;
		openingRef.current = true;
		setOpening(true);
		void openOrDownloadAttachment(attachment, hostMode, botId).finally(() => {
			openingRef.current = false;
			setOpening(false);
		});
	};

	return (
		<>
			<div
				className="omp-bot-surface-subtle inline-flex max-w-full items-center gap-1 rounded-xl px-2 py-1 text-omp-xs"
				title={attachment.path || attachment.name}
			>
				{canPreview ? (
					<button
						type="button"
						data-bot-attachment-preview={attachment.id}
						onClick={() => setPreviewOpen(true)}
						title={`${t("bots.attachments.preview")}: ${attachment.name}`}
						className="inline-flex min-w-0 items-center gap-1.5 rounded-lg px-0.5 py-0.5 text-left transition-colors hover:text-(--omp-accent)"
					>
						{icon}
						<span className="truncate font-medium text-(--omp-text)">{attachment.name}</span>
						<span className="shrink-0 text-omp-xxs text-(--omp-dim)">
							{formatAttachmentSize(attachment.size)}
						</span>
						<Eye size={11} className="shrink-0 text-(--omp-accent)" />
					</button>
				) : canOpen ? (
					<button
						type="button"
						disabled={opening}
						onClick={triggerOpen}
						title={`${openLabel}: ${attachment.path || attachment.name}`}
						className="inline-flex min-w-0 items-center gap-1.5 rounded-lg px-0.5 py-0.5 text-left transition-colors hover:text-(--omp-accent) disabled:opacity-50"
					>
						{icon}
						<span className="truncate font-medium text-(--omp-text)">{attachment.name}</span>
						<span className="shrink-0 text-omp-xxs text-(--omp-dim)">
							{formatAttachmentSize(attachment.size)}
						</span>
						<ExternalLink size={11} className="shrink-0 text-(--omp-dim)" />
					</button>
				) : (
					<div className="inline-flex min-w-0 items-center gap-1.5 px-0.5 py-0.5">
						{icon}
						<span className="truncate font-medium text-(--omp-text)">{attachment.name}</span>
						<span className="shrink-0 text-omp-xxs text-(--omp-dim)">
							{formatAttachmentSize(attachment.size)}
						</span>
					</div>
				)}
				{canDownload && (
					<button
						type="button"
						data-bot-attachment-download={attachment.id}
						aria-label={t("bots.download")}
						title={t("bots.download")}
						onClick={() => void downloadAttachmentDirect(attachment, hostMode, botId)}
						className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-(--omp-dim) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<Download size={11} />
					</button>
				)}
			</div>
			{previewKind && (
				<BotArtifactPreviewModal
					open={previewOpen}
					attachment={attachment}
					kind={previewKind}
					botId={botId}
					onClose={() => setPreviewOpen(false)}
				/>
			)}
		</>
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
