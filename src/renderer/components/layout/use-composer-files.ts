import { useT } from "../../lib/i18n";
import { type ComposerAudio, type ComposerFile, type ComposerImage, useComposerStore } from "../../stores/composer";
import { useSessionStore } from "../../stores/session";
import { toast } from "../../stores/toast";
import {
	AudioTooLargeError,
	droppedFileMention,
	fileToAudio,
	fileToImage,
	isInlineAudio,
	isInlineImage,
	MAX_INLINE_AUDIO_BYTES,
	MAX_TOTAL_INLINE_AUDIO_BYTES,
	stageInlineAudios,
} from "./input-area-utils";

/** Stage local paths, inline images, and WAV/MP3 audio clips in the surrounding session's draft. */
export function useComposerFiles() {
	const t = useT();
	const cwd = useSessionStore(state => state.cwd);
	const readOnly = useSessionStore(state => state.collab?.readOnly === true);
	const addFiles = useComposerStore(state => state.addFiles);
	const setImages = useComposerStore(state => state.setImages);
	const setAudios = useComposerStore(state => state.setAudios);

	const attachFiles = (incoming: File[]) => {
		if (readOnly) return;
		const localFiles: ComposerFile[] = [];
		const imageReads: Promise<ComposerImage>[] = [];
		const audioReads: Promise<ComposerAudio>[] = [];
		let unavailable = false;
		for (const file of incoming) {
			if (isInlineImage(file)) {
				imageReads.push(fileToImage(file));
				continue;
			}
			if (isInlineAudio(file)) {
				audioReads.push(fileToAudio(file));
				continue;
			}
			const path = window.omp.app.pathForFile(file);
			if (path) localFiles.push({ name: file.name, path, mention: droppedFileMention(path, cwd) });
			else unavailable = true;
		}
		if (localFiles.length > 0) addFiles(localFiles);
		const reportFailure = () => toast({ variant: "warning", message: t("input.attachmentFailed") });
		if (unavailable) reportFailure();
		if (imageReads.length > 0) {
			void Promise.allSettled(imageReads).then(results => {
				const added = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
				if (added.length > 0) setImages(previous => [...previous, ...added]);
				if (!unavailable && added.length < results.length) reportFailure();
			});
		}
		if (audioReads.length > 0) {
			void Promise.allSettled(audioReads).then(results => {
				const fulfilled = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
				const rejected = results.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
				const hadTooLargeFile = rejected.some(reason => reason instanceof AudioTooLargeError);
				const hadOtherError = rejected.some(reason => !(reason instanceof AudioTooLargeError));
				let exceededTotalLimit = false;
				if (fulfilled.length > 0) {
					setAudios(previous => {
						const staged = stageInlineAudios(previous, fulfilled);
						exceededTotalLimit = staged.exceededTotalLimit;
						return staged.added.length > 0 ? [...previous, ...staged.added] : previous;
					});
				}
				if (hadTooLargeFile || exceededTotalLimit) {
					const maxMb = Math.round(
						(exceededTotalLimit && !hadTooLargeFile ? MAX_TOTAL_INLINE_AUDIO_BYTES : MAX_INLINE_AUDIO_BYTES) /
							(1024 * 1024),
					);
					toast({ variant: "warning", message: t("input.audioTooLarge", { maxMb }) });
				}
				if (!unavailable && hadOtherError) reportFailure();
			});
		}
	};

	return { attachFiles, readOnly };
}
