import { useEffect, useState } from "react";
import type { AudioContent, VideoReferenceContent } from "../../../shared/rpc-types";
import { basename } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { audioBase64ToBytes } from "../layout/input-area-utils";
import { FileAttachmentCard } from "./FileAttachmentCard";
import { ZoomableImage } from "./ImageViewer";

export function InlineVideoAttachment({
	filePath,
	previewSrc,
	showCard = true,
}: {
	filePath?: string;
	previewSrc?: string;
	showCard?: boolean;
}) {
	const t = useT();
	const tabId = useRuntimeTabId();
	const [videoUrl, setVideoUrl] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		let opened: string | null = null;
		setVideoUrl(null);
		setFailed(false);
		if (!filePath) {
			setFailed(true);
			return;
		}
		const fsApi = typeof window !== "undefined" ? window.omp?.fs : undefined;
		if (!fsApi?.openVideo) {
			setFailed(true);
			return;
		}
		fsApi
			.openVideo(filePath, tabId ?? undefined)
			.then(result => {
				opened = result.url;
				if (cancelled) {
					if (opened) void fsApi.releaseVideo?.(opened);
				} else {
					setVideoUrl(result.url);
				}
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
			if (opened) void fsApi.releaseVideo?.(opened);
		};
	}, [filePath, tabId]);

	const hasVisual = Boolean((videoUrl && !failed) || previewSrc);
	const renderCard = showCard && Boolean(filePath);
	if (!hasVisual && !renderCard) return null;

	return (
		<div className="flex flex-col gap-1 overflow-hidden rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)] p-1.5">
			{videoUrl && !failed ? (
				<video
					controls
					playsInline
					preload="metadata"
					className="max-h-56 max-w-xs rounded"
					src={videoUrl}
					onError={() => setFailed(true)}
				>
					<track kind="captions" />
				</video>
			) : previewSrc ? (
				<ZoomableImage
					src={previewSrc}
					alt={filePath || t("tools.image.alt")}
					className="max-h-48 max-w-xs rounded object-contain"
				/>
			) : null}
			{renderCard && filePath && <FileAttachmentCard path={filePath} />}
		</div>
	);
}

export function InlineVideoReference({ video }: { video: VideoReferenceContent }) {
	const previewSrc = video.preview ? `data:${video.preview.mimeType};base64,${video.preview.data}` : undefined;
	return <InlineVideoAttachment filePath={video.sourcePath} previewSrc={previewSrc} />;
}

export function InlineAudioAttachment({ audio }: { audio: Pick<AudioContent, "data" | "mimeType"> }) {
	const [blobUrl, setBlobUrl] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		setFailed(false);
		if (!audio.data.trim() || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
			setBlobUrl(null);
			return;
		}
		try {
			const bytes = audioBase64ToBytes(audio.data);
			if (bytes.byteLength === 0) {
				setBlobUrl(null);
				return;
			}
			const url = URL.createObjectURL(new Blob([bytes], { type: audio.mimeType || "audio/mpeg" }));
			setBlobUrl(url);
			return () => {
				URL.revokeObjectURL(url);
			};
		} catch {
			setBlobUrl(null);
			return;
		}
	}, [audio.data, audio.mimeType]);

	if (!blobUrl || failed) return null;
	return (
		<audio
			controls
			preload="metadata"
			className="h-9 max-w-xs rounded-md"
			src={blobUrl}
			onError={() => setFailed(true)}
		>
			<track kind="captions" />
		</audio>
	);
}

export function InlineAudioFileAttachment({
	filePath,
	label,
	showCard = true,
}: {
	filePath: string;
	label?: string;
	showCard?: boolean;
}) {
	const tabId = useRuntimeTabId();
	const [audioUrl, setAudioUrl] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		let opened: string | null = null;
		setAudioUrl(null);
		setFailed(false);
		if (!filePath) {
			setFailed(true);
			return;
		}
		const fsApi = typeof window !== "undefined" ? window.omp?.fs : undefined;
		if (!fsApi?.openAudio) {
			setFailed(true);
			return;
		}
		fsApi
			.openAudio(filePath, tabId ?? undefined)
			.then(result => {
				const url = result?.url ?? null;
				opened = url;
				if (cancelled) {
					if (url) void fsApi.releaseAudio?.(url);
				} else if (url) {
					setAudioUrl(url);
				} else {
					setFailed(true);
				}
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
			if (opened) void fsApi.releaseAudio?.(opened);
		};
	}, [filePath, tabId]);

	if (!filePath) return null;
	const displayName = label ?? basename(filePath);
	if (!audioUrl || failed) {
		return showCard ? <FileAttachmentCard path={filePath} name={label} /> : null;
	}

	return (
		<div className="flex flex-col gap-1 overflow-hidden rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)] p-1.5">
			<audio
				aria-label={displayName}
				controls
				preload="metadata"
				className="h-9 max-w-xs rounded-md"
				src={audioUrl}
				onError={() => setFailed(true)}
			>
				<track kind="captions" />
			</audio>
			{showCard && <FileAttachmentCard path={filePath} name={label} />}
		</div>
	);
}

export function InlineImageFileAttachment({
	filePath,
	label,
	showCard = true,
}: {
	filePath: string;
	label?: string;
	showCard?: boolean;
}) {
	const t = useT();
	const tabId = useRuntimeTabId();
	const [dataUrl, setDataUrl] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		setDataUrl(null);
		setFailed(false);
		if (!filePath) {
			setFailed(true);
			return;
		}
		const fsApi = typeof window !== "undefined" ? window.omp?.fs : undefined;
		if (!fsApi?.readImage) {
			setFailed(true);
			return;
		}
		fsApi
			.readImage(filePath, tabId ?? undefined)
			.then(result => {
				if (cancelled) return;
				if (result?.ok && result.dataUrl) {
					setDataUrl(result.dataUrl);
				} else {
					setFailed(true);
				}
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [filePath, tabId]);

	if (!filePath) return null;
	const displayName = label ?? basename(filePath);
	if (!dataUrl || failed) {
		return showCard ? <FileAttachmentCard path={filePath} name={label} /> : null;
	}

	return (
		<div className="flex flex-col gap-1 overflow-hidden rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-bg-elevated)] p-1.5">
			<ZoomableImage
				src={dataUrl}
				alt={displayName || t("tools.image.alt")}
				className="max-h-56 max-w-xs rounded object-contain"
				onError={() => setFailed(true)}
			/>
			{showCard && <FileAttachmentCard path={filePath} name={label} />}
		</div>
	);
}
