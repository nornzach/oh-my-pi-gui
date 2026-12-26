/**
 * Composer content. Lives in a store (not InputArea-local state) so session
 * tabs can keep text and attachments together.
 *
 * Writes still flow through the same call sites as the old useState: every
 * producer (typing, paste markers, mentions, history recall, dequeue
 * restore, the `omp:fill-composer` window event) calls setDraft with a value
 * or an updater.
 */
import { createStore } from "zustand/vanilla";
import type { AudioContent, ImageContent } from "../../shared/rpc-types";
import { createScopedStoreHook } from "./session-runtime-context";

export interface ComposerImage {
	content: ImageContent;
	preview: string;
}

/** Release a `blob:` preview URL cleanly when an attachment is removed, replaced, or cleared. */
export function revokeBlobUrl(url: string): void {
	if (!url.startsWith("blob:")) return;
	if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
		try {
			URL.revokeObjectURL(url);
		} catch {
			/* already revoked or unsupported */
		}
	}
}

function revokeRemovedImagePreviews(previous: readonly ComposerImage[], next: readonly ComposerImage[]): void {
	if (previous.length === 0) return;
	const retained = new Set<string>();
	for (const image of next) {
		if (image.preview.startsWith("blob:")) retained.add(image.preview);
	}
	for (const image of previous) {
		if (image.preview.startsWith("blob:") && !retained.has(image.preview)) {
			revokeBlobUrl(image.preview);
		}
	}
}

export interface ComposerAudio {
	name: string;
	content: AudioContent;
}

/** Build a staged composer audio entry from a wire/transcript `AudioContent` block. */
export function audioContentToComposerAudio(content: AudioContent, index = 0): ComposerAudio {
	const ext = content.mimeType === "audio/wav" ? "wav" : "mp3";
	return {
		name: index > 0 ? `audio-${index + 1}.${ext}` : `audio.${ext}`,
		content,
	};
}

export interface ComposerFile {
	name: string;
	mention: string;
	path?: string;
}

export const composerFileKey = (file: ComposerFile): string => file.path ?? file.mention;

export function mergeComposerFiles(first: ComposerFile[], second: ComposerFile[]): ComposerFile[] {
	return [...new Map([...first, ...second].map(file => [composerFileKey(file), file])).values()];
}

export interface ComposerStore {
	draft: string;
	sending: boolean;
	submissionUncertain: boolean;
	readOnly: boolean;
	setSending: (value: boolean) => void;
	setSubmissionUncertain: (value: boolean) => void;
	setReadOnly: (value: boolean) => void;
	images: ComposerImage[];
	audios: ComposerAudio[];
	files: ComposerFile[];
	/** Replace the draft, or compute the next value from the current one
	 * (React setState parity — InputArea's updater-form call sites unchanged). */
	setDraft: (next: string | ((current: string) => string)) => void;
	setImages: (next: ComposerImage[] | ((current: ComposerImage[]) => ComposerImage[])) => void;
	setAudios: (next: ComposerAudio[] | ((current: ComposerAudio[]) => ComposerAudio[])) => void;
	addFiles: (files: ComposerFile[]) => void;
	removeFile: (key: string) => void;
	/**
	 * The agent's guess at the user's next message after a finished run (omp 19
	 * composer predictions), most likely first; empty when there is none. Shown
	 * over the empty composer, never sent unless the user inserts it.
	 */
	predictions: string[];
	/** The composer has displayed the current prediction (reported once as `shown`). */
	predictionShown: boolean;
	setPredictions: (choices: string[]) => void;
	markPredictionShown: () => void;
	reset: () => void;
}

export const createComposerStore = () =>
	createStore<ComposerStore>()(set => ({
		draft: "",
		sending: false,
		submissionUncertain: false,
		readOnly: false,
		setSending: sending => set({ sending }),
		setSubmissionUncertain: submissionUncertain => set({ submissionUncertain }),
		setReadOnly: readOnly => set({ readOnly }),
		images: [],
		audios: [],
		files: [],
		setDraft: next =>
			set(state => (state.readOnly ? state : { draft: typeof next === "function" ? next(state.draft) : next })),
		setImages: next =>
			set(state => {
				if (state.readOnly) return state;
				const nextImages = typeof next === "function" ? next(state.images) : next;
				if (nextImages !== state.images) revokeRemovedImagePreviews(state.images, nextImages);
				return { images: nextImages };
			}),
		setAudios: next =>
			set(state => (state.readOnly ? state : { audios: typeof next === "function" ? next(state.audios) : next })),
		addFiles: files => set(state => (state.readOnly ? state : { files: mergeComposerFiles(state.files, files) })),
		removeFile: key =>
			set(state => (state.readOnly ? state : { files: state.files.filter(file => composerFileKey(file) !== key) })),
		predictions: [],
		predictionShown: false,
		setPredictions: choices => set({ predictions: choices, predictionShown: false }),
		markPredictionShown: () => set({ predictionShown: true }),
		reset: () =>
			set(state => {
				revokeRemovedImagePreviews(state.images, []);
				return {
					draft: "",
					images: [],
					audios: [],
					files: [],
					sending: false,
					submissionUncertain: false,
					predictions: [],
					predictionShown: false,
				};
			}),
	}));

const defaultComposerStore = createComposerStore();
export const useComposerStore = createScopedStoreHook("composer", defaultComposerStore);
