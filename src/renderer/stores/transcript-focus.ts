/**
 * A request to show one message of a session: set by conversation search, read
 * by the transcript of whichever tab ends up showing that session file. It is
 * window-wide because the message may open in a tab that does not exist yet.
 */
import { create } from "zustand";

/** A request older than this is dropped instead of scrolling a later visit. */
export const TRANSCRIPT_FOCUS_TTL_MS = 60_000;

export interface TranscriptFocusTarget {
	sessionPath: string;
	/** Optional session id fallback when continuation re-rooting or path normalization changes `sessionFile`. */
	sessionId?: string;
	entryId: string;
	/** Suppress the "not on branch" toast when an external anchor cannot be resolved. */
	silent?: boolean;
	/** Distinguishes repeated requests for the same message. */
	nonce: number;
	requestedAt: number;
}

export interface TranscriptFocusOptions {
	sessionId?: string;
	silent?: boolean;
}

interface TranscriptFocusState {
	target: TranscriptFocusTarget | null;
	focus: (sessionPath: string, entryId: string, options?: TranscriptFocusOptions) => void;
	/** Done with this request; a newer one stays. */
	settle: (nonce: number) => void;
}

export const useTranscriptFocusStore = create<TranscriptFocusState>((set, get) => ({
	target: null,
	focus: (sessionPath, entryId, options) =>
		set({
			target: {
				sessionPath,
				...(options?.sessionId ? { sessionId: options.sessionId } : {}),
				entryId,
				...(options?.silent ? { silent: true } : {}),
				nonce: (get().target?.nonce ?? 0) + 1,
				requestedAt: Date.now(),
			},
		}),
	settle: nonce => {
		if (get().target?.nonce === nonce) set({ target: null });
	},
}));
