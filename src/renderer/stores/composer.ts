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

export type UncertainSubmissionKind = "prompt" | "slash" | "bash" | "eval" | "compact" | "aside" | "queue" | "resume";

export type ReconcileUncertainKind =
	"slash" | "user_text" | "compact" | "aside" | "bash" | "eval" | "agent_start" | "cwd_changed";

export interface UncertainSubmissionMeta {
	/** Original composer draft text that was restored when delivery became uncertain. */
	text: string;
	/** Wire text actually sent to the sidecar (after paste/file-mention expansion). */
	wireText?: string;
	/** Submission channel that became unconfirmed. */
	kind: UncertainSubmissionKind;
	/** Whether the unconfirmed submission was a `/` slash command. */
	isSlash: boolean;
	/** True when images, audios, or file mentions rode along with the submission. */
	hasAttachments?: boolean;
	/** Workspace cwd at submission time (detects relocation commands such as `/wt` or `/move`). */
	originCwd?: string;
	/** Remaining unconfirmed queue wire items; all must be confirmed before reconciling a multi-item queue. */
	queueItems?: readonly string[];
	at: number;
}

export type UncertainSubmissionInput = Omit<UncertainSubmissionMeta, "at" | "kind" | "isSlash"> & {
	kind?: UncertainSubmissionKind;
	isSlash?: boolean;
};

export interface ComposerStore {
	draft: string;
	sending: boolean;
	submissionUncertain: boolean;
	uncertainSubmission: UncertainSubmissionMeta | null;
	readOnly: boolean;
	setSending: (value: boolean) => void;
	setSubmissionUncertain: (value: boolean) => void;
	markSubmissionUncertain: (meta: UncertainSubmissionInput) => void;
	/**
	 * Reconcile a previously uncertain submission when the sidecar later confirms
	 * delivery out-of-band (e.g. a slow `/wt` command or prompt whose RPC timed out
	 * client-side before finishing). Clears the uncertain gate and—only if the
	 * user has not edited the auto-restored draft—drops the duplicate draft.
	 */
	reconcileUncertainSubmission: (kind: ReconcileUncertainKind, detail?: readonly string[] | string) => boolean;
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
	createStore<ComposerStore>()((set, get) => ({
		draft: "",
		sending: false,
		submissionUncertain: false,
		uncertainSubmission: null,
		readOnly: false,
		setSending: sending => set({ sending }),
		setSubmissionUncertain: submissionUncertain =>
			set(state => ({
				submissionUncertain,
				uncertainSubmission: submissionUncertain ? state.uncertainSubmission : null,
			})),
		markSubmissionUncertain: meta => {
			const kind: UncertainSubmissionKind = meta.kind ?? (meta.isSlash ? "slash" : "prompt");
			const isSlash = meta.isSlash ?? kind === "slash";
			set({
				submissionUncertain: true,
				uncertainSubmission: { ...meta, kind, isSlash, at: Date.now() },
			});
		},
		reconcileUncertainSubmission: (kind, detail) => {
			const state = get();
			const meta = state.uncertainSubmission;
			if (!state.submissionUncertain || !meta) return false;
			const candidates = typeof detail === "string" ? [detail] : (detail ?? []);
			const matchesExpectedText = (): boolean => {
				const expected = new Set([meta.text.trim(), (meta.wireText ?? "").trim()].filter(Boolean));
				if (expected.size === 0) return false;
				return candidates.some(candidate => expected.has(candidate.trim()));
			};
			switch (kind) {
				case "slash":
					if (meta.kind !== "slash") return false;
					break;
				case "user_text":
					if (candidates.length === 0) return false;
					if (meta.kind === "prompt") {
						if (!matchesExpectedText()) return false;
					} else if (meta.kind === "queue") {
						if (meta.queueItems && meta.queueItems.length > 0) {
							const required = meta.queueItems.map(item => item.trim()).filter(Boolean);
							if (required.length === 0) return false;
							const confirmed = new Set(candidates.map(candidate => candidate.trim()).filter(Boolean));
							if (!required.every(item => confirmed.has(item))) return false;
						} else if (!matchesExpectedText()) {
							return false;
						}
					} else {
						return false;
					}
					break;
				case "compact":
					if (meta.kind !== "compact") return false;
					break;
				case "aside":
					if (meta.kind !== "aside") return false;
					if (candidates.length > 0 && !matchesExpectedText()) return false;
					break;
				case "bash":
					if (meta.kind !== "bash") return false;
					if (candidates.length > 0 && !matchesExpectedText()) return false;
					break;
				case "eval":
					if (meta.kind !== "eval") return false;
					if (candidates.length > 0 && !matchesExpectedText()) return false;
					break;
				case "agent_start":
					if (
						!(
							meta.kind === "resume" ||
							(meta.kind === "prompt" && meta.hasAttachments === true && !meta.text.trim())
						)
					) {
						return false;
					}
					break;
				case "cwd_changed": {
					if (meta.kind !== "slash" || !meta.originCwd) return false;
					const newCwd = candidates.find(candidate => candidate.trim().length > 0)?.trim();
					if (!newCwd || newCwd === meta.originCwd.trim()) return false;
					break;
				}
			}
			const draftUnchanged = state.draft.trim() === meta.text.trim();
			set(current => {
				if (draftUnchanged) {
					revokeRemovedImagePreviews(current.images, []);
				}
				return {
					submissionUncertain: false,
					uncertainSubmission: null,
					...(draftUnchanged ? { draft: "", images: [], audios: [], files: [] } : {}),
				};
			});
			return true;
		},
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
					uncertainSubmission: null,
					predictions: [],
					predictionShown: false,
				};
			}),
	}));

const defaultComposerStore = createComposerStore();
export const useComposerStore = createScopedStoreHook("composer", defaultComposerStore);
