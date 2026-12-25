/**
 * Speech output for the GUI (agent settings `speech.*`); dictation lives in `dictation.ts`.
 *
 * Mirrors the TUI vocalizer/event-controller: `speech.mode` decides what gets
 * spoken — "assistant" speaks finalized assistant text, "all" also speaks
 * tool-result text, "yield" speaks only the last assistant message of a run.
 * Synthesis runs on the sidecar's local TTS (`synthesize_speech` RPC);
 * playback is a plain Audio element.
 *
 * Playback policy: one utterance at a time — a speak request arriving while
 * another is still synthesizing or playing is DROPPED (documented choice;
 * the TUI vocalizer chains utterances, the GUI keeps the transport simple).
 */
import type { SynthesizeSpeechResult } from "../../shared/rpc-types";
import { useMessagesStore } from "../stores/messages";
import { useSessionStore } from "../stores/session";
import { onFocusedSessionRuntimeChange } from "../stores/session-runtime-context";
import { useSettingsStore } from "../stores/settings";
import { toast } from "../stores/toast";
import { translate } from "./i18n";
import { messageText } from "./messages";

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(base64);
	// A fresh ArrayBuffer keeps the type BlobPart-compatible
	// (Uint8Array<ArrayBufferLike> is rejected under TS's generic ArrayBuffer).
	const bytes = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** Read one agent setting at decision time (never cached across a run). */
async function readSetting(path: string): Promise<unknown> {
	try {
		const response = await window.omp.rpc.getSettings([path]);
		if (!response.success) return undefined;
		return (response.data as { values?: Record<string, unknown> } | undefined)?.values?.[path];
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Speech output (speech.enabled, speech.mode, speech.voice, tts.localModel)
// ---------------------------------------------------------------------------

let speaking = false;
let speechGeneration = 0;
let activeAudio: HTMLAudioElement | null = null;
let activeAudioUrl: string | null = null;
let activeAbort: (() => void) | null = null;

export function isVoiceSpeaking(): boolean {
	return speaking;
}

export function stopSpeaking(): void {
	speechGeneration += 1;
	const abort = activeAbort;
	activeAbort = null;
	abort?.();
	if (activeAudio) {
		try {
			activeAudio.pause();
			activeAudio.currentTime = 0;
		} catch {
			// ignore
		}
		activeAudio = null;
	}
	if (activeAudioUrl) {
		URL.revokeObjectURL(activeAudioUrl);
		activeAudioUrl = null;
	}
	if (typeof window !== "undefined" && "speechSynthesis" in window) {
		try {
			window.speechSynthesis.cancel();
		} catch {
			// ignore
		}
	}
	speaking = false;
}

/**
 * Strip Markdown syntax (code fences, tables, inline code, links, headings, emphasis)
 * so TTS reads clean natural prose instead of raw punctuation (#22).
 */
export function sanitizeTextForSpeech(raw: string): string {
	return raw
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^\s*\|(?:[^|\n]*\|)+\s*$/gm, " ")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/[*_~]+([^*_~]+)[*_~]+/g, "$1")
		.replace(/^\s{0,3}(?:#{1,6}|>+|\*|-|\d+\.)\s+/gm, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Speak one utterance through the sidecar's local TTS (falling back to Web Speech API
 * when running outside an active sidecar RPC context).
 */
export function speakText(text: string, onDone?: () => void, options?: { interrupt?: boolean }): void {
	const trimmed = sanitizeTextForSpeech(text);
	if (!trimmed) {
		onDone?.();
		return;
	}
	if (speaking) {
		if (options?.interrupt) {
			stopSpeaking();
		} else {
			onDone?.();
			return;
		}
	}
	const gen = ++speechGeneration;
	speaking = true;
	let doneCalled = false;
	const notifyDone = (): void => {
		if (doneCalled) return;
		doneCalled = true;
		onDone?.();
	};
	let currentCancel: (() => void) | null = null;
	activeAbort = () => {
		const cancel = currentCancel;
		currentCancel = null;
		cancel?.();
		notifyDone();
	};
	void (async () => {
		try {
			const synthesize = window.omp?.rpc?.synthesizeSpeech;
			if (typeof synthesize === "function") {
				const response = await synthesize(trimmed);
				if (gen !== speechGeneration) return;
				if (response.success) {
					const data = response.data as SynthesizeSpeechResult | undefined;
					if (data?.audioBase64) {
						const url = URL.createObjectURL(
							new Blob([base64ToBytes(data.audioBase64)], { type: data.mimeType || "audio/wav" }),
						);
						if (gen !== speechGeneration) {
							URL.revokeObjectURL(url);
							return;
						}
						const audio = new Audio(url);
						activeAudio = audio;
						activeAudioUrl = url;
						const playback = Promise.withResolvers<void>();
						const finish = (): void => {
							audio.onended = null;
							audio.onerror = null;
							if (activeAudio === audio) activeAudio = null;
							if (activeAudioUrl === url) {
								URL.revokeObjectURL(url);
								activeAudioUrl = null;
							}
							playback.resolve();
						};
						currentCancel = () => {
							try {
								audio.pause();
								audio.currentTime = 0;
							} catch {
								// ignore
							}
							finish();
						};
						audio.onended = finish;
						audio.onerror = finish;
						audio.play().catch(finish);
						await playback.promise;
						return;
					}
				}
			}
			if (gen !== speechGeneration) return;
			// Fallback to native browser speech synthesis when local TTS RPC is unavailable.
			if (
				typeof window !== "undefined" &&
				"speechSynthesis" in window &&
				typeof SpeechSynthesisUtterance !== "undefined"
			) {
				const snippet = trimmed.slice(0, 4000);
				const utterance = new SpeechSynthesisUtterance(snippet);
				const playback = Promise.withResolvers<void>();
				let settled = false;
				const maxWaitMs = Math.max(15_000, Math.min(180_000, snippet.length * 140));
				let stallTimer: number | undefined;
				const finish = (): void => {
					if (settled) return;
					settled = true;
					utterance.onend = null;
					utterance.onerror = null;
					if (stallTimer !== undefined) window.clearTimeout(stallTimer);
					playback.resolve();
				};
				stallTimer = window.setTimeout(finish, maxWaitMs);
				currentCancel = () => {
					try {
						window.speechSynthesis.cancel();
					} catch {
						// ignore
					}
					finish();
				};
				utterance.onend = finish;
				utterance.onerror = finish;
				window.speechSynthesis.speak(utterance);
				await playback.promise;
			}
		} catch (cause) {
			if (gen === speechGeneration) {
				toast({ variant: "error", title: translate("voice.speak.failed"), message: String(cause) });
			}
		} finally {
			currentCancel = null;
			if (gen === speechGeneration) {
				activeAbort = null;
				speaking = false;
			}
			notifyDone();
		}
	})();
}

// ---------------------------------------------------------------------------
// Auto-speak watcher: finalized store messages → speakText, gated on
// `speech.enabled` (synced store) and `speech.mode` (read at decision time).
// ---------------------------------------------------------------------------

/**
 * Subscribe to the messages store and speak new finalized output while
 * `speech.enabled` is on (TUI event-controller parity):
 * - assistant|all: each finalized assistant message speaks as it lands
 *   (all also speaks tool-result text);
 * - yield: only the last assistant message of a run speaks, when the run
 *   goes idle.
 * Returns the unsubscribe function.
 */
export function startVoiceAutoSpeak(): () => void {
	// Last assistant text of the in-flight run, buffered SYNCHRONOUSLY as
	// messages land and spoken at run end (yield mode). Must not wait on the
	// async mode read: agent_end flips isStreaming in the same batch tick as
	// the final message_end append, ahead of any awaited continuation.
	let lastRunAssistantText: string | null = null;
	let disposed = false;

	const unsubscribeMessages = useMessagesStore.subscribe((state, previous) => {
		if (disposed) return;
		// lastAppended changes only on genuinely new finalized messages —
		// hydration/pagination replaces `messages` without touching it, so
		// history is never spoken.
		if (state.lastAppended === previous.lastAppended) return;
		const appended = state.lastAppended;
		for (const message of appended) {
			// TUI: never speak the aborted partial.
			if (message.role === "assistant" && message.stopReason !== "aborted") {
				const text = messageText(message);
				if (text) lastRunAssistantText = text;
			}
		}
		void (async () => {
			if (disposed || !useSettingsStore.getState().speechEnabled) return;
			const modeValue = await readSetting("speech.mode");
			if (disposed || !useSettingsStore.getState().speechEnabled) return;
			// Yield messages are spoken by the run-end watcher below.
			if (modeValue === "yield") return;
			const all = modeValue === "all";
			for (const message of appended) {
				if (message.stopReason === "aborted") continue;
				const isAssistant = message.role === "assistant";
				if (!isAssistant && !(all && message.role === "toolResult")) continue;
				const text = messageText(message);
				if (text) speakText(text);
			}
		})();
	});

	const unsubscribeSession = useSessionStore.subscribe((state, previous) => {
		if (disposed) return;
		// Run end (agent_end): yield mode speaks the run's final assistant text.
		if (!previous.isStreaming || state.isStreaming) return;
		const pending = lastRunAssistantText;
		lastRunAssistantText = null;
		if (!pending) return;
		void (async () => {
			if (disposed || !useSettingsStore.getState().speechEnabled) return;
			if ((await readSetting("speech.mode")) !== "yield") return;
			if (disposed || !useSettingsStore.getState().speechEnabled) return;
			speakText(pending);
		})();
	});

	// Clear buffered yield-mode assistant text on tab switch so Tab A's reply
	// is never spoken when Tab B's turn finishes without a new assistant message.
	const unsubscribeFocus = onFocusedSessionRuntimeChange(() => {
		lastRunAssistantText = null;
	});

	return () => {
		disposed = true;
		lastRunAssistantText = null;
		unsubscribeFocus();
		unsubscribeMessages();
		unsubscribeSession();
	};
}
