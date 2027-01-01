import { Clock3 } from "lucide-react";
import {
	Fragment,
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { isHiddenBotStubMessage } from "../../../shared/bot-message-preview";
import type { BotGroupMessage, BotMessage } from "../../../shared/bot-protocol";
import { insertDictated } from "../../lib/dictation";
import { translate, useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useNowTick } from "../../lib/now-tick";
import type { TabRpc } from "../../lib/tab-rpc";
import { useBotHostStore } from "../../stores/bot-host";
import { useSettingsStore } from "../../stores/settings";
import { toast } from "../../stores/toast";
import type { ChatWidth } from "../../stores/ui";
import type { ConversationAnchor } from "../chat/chat-stream-utils";
import { type ComposerDictation, useDictation } from "../layout/use-dictation";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export type BotDrawerFocus = "logs";

export interface LocalDraftComposerHandle {
	flushDraft: () => string;
	setDraftImmediate: (text: string) => void;
}

const DRAFT_SYNC_DEBOUNCE_MS = 250;

/**
 * Keeps composer typing local to the composer leaf component, syncing to
 * `useBotHostStore.setTargetDraft` via 250ms debounce while flushing
 * synchronously on blur, submit, unmount, or target switch so zero draft text
 * is ever lost and keystrokes never re-render the full chat transcript.
 */
export function useLocalDraftText(targetKey: string) {
	const storedText = useBotHostStore(s => s.draftsByTarget[targetKey]?.text ?? "");
	const setTargetDraft = useBotHostStore(s => s.setTargetDraft);
	const [draft, setDraftState] = useState(storedText);
	const draftRef = useRef(storedText);
	const lastSyncedRef = useRef(storedText);
	const targetKeyRef = useRef(targetKey);
	const dirtyByKeyRef = useRef(new Map<string, string>());
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const clearTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	const flushDraft = useCallback(
		(key = targetKeyRef.current): string => {
			clearTimer();
			const pending = dirtyByKeyRef.current.get(key);
			if (pending !== undefined) {
				dirtyByKeyRef.current.delete(key);
				if (key === targetKeyRef.current) lastSyncedRef.current = pending;
				setTargetDraft(key, { text: pending });
				return pending;
			}
			return key === targetKeyRef.current
				? draftRef.current
				: (useBotHostStore.getState().draftsByTarget[key]?.text ?? "");
		},
		[clearTimer, setTargetDraft],
	);

	if (targetKeyRef.current !== targetKey) {
		targetKeyRef.current = targetKey;
		const nextText = dirtyByKeyRef.current.get(targetKey) ?? storedText;
		lastSyncedRef.current = storedText;
		draftRef.current = nextText;
		if (draft !== nextText) setDraftState(nextText);
	} else if (storedText !== lastSyncedRef.current) {
		clearTimer();
		dirtyByKeyRef.current.delete(targetKey);
		lastSyncedRef.current = storedText;
		draftRef.current = storedText;
		if (draft !== storedText) setDraftState(storedText);
	}

	useEffect(() => {
		return () => {
			flushDraft(targetKey);
		};
	}, [targetKey, flushDraft]);

	const setDraftDebounced = useCallback(
		(next: string) => {
			const key = targetKeyRef.current;
			draftRef.current = next;
			dirtyByKeyRef.current.set(key, next);
			setDraftState(next);
			clearTimer();
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				const pending = dirtyByKeyRef.current.get(key);
				if (pending === undefined) return;
				dirtyByKeyRef.current.delete(key);
				if (key === targetKeyRef.current) lastSyncedRef.current = pending;
				setTargetDraft(key, { text: pending });
			}, DRAFT_SYNC_DEBOUNCE_MS);
		},
		[clearTimer, setTargetDraft],
	);

	const setDraftImmediate = useCallback(
		(next: string) => {
			const key = targetKeyRef.current;
			clearTimer();
			dirtyByKeyRef.current.delete(key);
			draftRef.current = next;
			lastSyncedRef.current = next;
			setDraftState(next);
			setTargetDraft(key, { text: next });
		},
		[clearTimer, setTargetDraft],
	);

	return {
		draft,
		draftRef,
		setDraftDebounced,
		setDraftImmediate,
		flushDraft,
	};
}

function formatApprovalCountdown(ms: number): string {
	const totalSec = Math.max(0, Math.ceil(ms / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
	return `${secs}s`;
}

/**
 * Leaf countdown pill for expiring approvals — isolates 1Hz `useNowTick` so
 * ticking never re-renders the parent chat transcript (#24, #29).
 */
export const ApprovalCountdown = memo(function ApprovalCountdown({ expiresAt }: { expiresAt: number }) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useNowTick(workspaceActive);
	return (
		<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--omp-warning-dim) px-2 py-0.5 font-mono tabular-nums text-omp-xxs font-medium text-(--omp-warning)">
			<Clock3 size={10} />
			{t("bots.approval.expiresIn", { time: formatApprovalCountdown(expiresAt - now) })}
		</span>
	);
});

/**
 * Map the global Reading Width preference to the bot chat column width (#37).
 */
export function botChatWidthClass(chatWidth: ChatWidth): string {
	switch (chatWidth) {
		case "full":
			return "max-w-none";
		case "wide":
			return "max-w-[960px]";
		default:
			return "max-w-[760px]";
	}
}

/**
 * Render user message text with lightweight `> blockquote` styling so quoted
 * replies render cleanly instead of raw `>` prefixes (#37).
 */
export const UserMessageText = memo(function UserMessageText({ content }: { content: string }) {
	if (!content.includes(">")) {
		return <div className="omp-user-bubble-content whitespace-pre-wrap break-words">{content}</div>;
	}
	const lines = content.split(/\r?\n/);
	const segments: Array<{ kind: "quote" | "text"; lines: string[] }> = [];
	for (const line of lines) {
		const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
		const kind = quoteMatch ? "quote" : "text";
		const value = quoteMatch ? quoteMatch[1]! : line;
		const last = segments[segments.length - 1];
		if (last && last.kind === kind) {
			last.lines.push(value);
		} else {
			segments.push({ kind, lines: [value] });
		}
	}
	if (!segments.some(seg => seg.kind === "quote")) {
		return <div className="omp-user-bubble-content whitespace-pre-wrap break-words">{content}</div>;
	}
	return (
		<div className="omp-user-bubble-content flex flex-col gap-1.5 break-words">
			{segments.map((seg, idx) =>
				seg.kind === "quote" ? (
					<blockquote
						key={`q-${idx}`}
						className="border-l-2 border-(--omp-accent)/60 pl-2.5 text-omp-sm text-(--omp-text-secondary) whitespace-pre-wrap"
					>
						{seg.lines.join("\n")}
					</blockquote>
				) : (
					<Fragment key={`t-${idx}`}>
						{seg.lines.join("\n").trim() !== "" && (
							<div className="whitespace-pre-wrap">{seg.lines.join("\n")}</div>
						)}
					</Fragment>
				),
			)}
		</div>
	);
});

/**
 * Standard ARIA horizontal tablist ArrowLeft / ArrowRight / Home / End navigation (#38).
 */
export function handleTablistArrowKey<T extends string>(
	event: ReactKeyboardEvent<HTMLElement>,
	keys: readonly T[],
	activeKey: T,
	onSelect: (next: T) => void,
): void {
	if (keys.length === 0 || isImeKeyEvent(event.nativeEvent)) return;
	const idx = keys.indexOf(activeKey);
	const safeIdx = Math.max(idx, 0);
	let nextIdx = -1;
	if (event.key === "ArrowRight") nextIdx = (safeIdx + 1) % keys.length;
	else if (event.key === "ArrowLeft") nextIdx = (safeIdx - 1 + keys.length) % keys.length;
	else if (event.key === "Home") nextIdx = 0;
	else if (event.key === "End") nextIdx = keys.length - 1;
	if (nextIdx === -1) return;
	event.preventDefault();
	const nextKey = keys[nextIdx];
	if (nextKey !== undefined) {
		onSelect(nextKey);
		const tabs = event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]');
		tabs[nextIdx]?.focus();
	}
}

interface SpeechRecognitionAlternativeLike {
	transcript: string;
}
interface SpeechRecognitionResultLike {
	isFinal: boolean;
	0?: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
	resultIndex: number;
	results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult: ((event: SpeechRecognitionEventLike) => void) | null;
	onend: (() => void) | null;
	onerror: (() => void) | null;
	start: () => void;
	stop: () => void;
	abort: () => void;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getBrowserSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
	if (typeof window === "undefined") return null;
	const w = window as unknown as {
		SpeechRecognition?: SpeechRecognitionCtor;
		webkitSpeechRecognition?: SpeechRecognitionCtor;
	};
	return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * Decouples bot dictation from active coding tabs (#22):
 * - Uses the tab sidecar `useDictation` when an active tab exists.
 * - Reads `stt.enabled` via local bot sidecar fallback when no coding tab is open,
 *   and falls back to browser Web Speech Recognition if available.
 */
export function useBotDictation(options: {
	rpc: TabRpc;
	tabId: string | null;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	send: (text: string) => void;
	getDraft: () => string;
	setDraft: (value: string) => void;
}): { dictation: ComposerDictation; canDictate: boolean } {
	const workspaceActive = useBotWorkspaceActive();
	const storeSttEnabled = useSettingsStore(s => s.sttEnabled);
	const [fallbackSttEnabled, setFallbackSttEnabled] = useState(false);
	const [browserRecording, setBrowserRecording] = useState(false);
	const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
	const getDraftRef = useRef(options.getDraft);
	getDraftRef.current = options.getDraft;
	const setDraftRef = useRef(options.setDraft);
	setDraftRef.current = options.setDraft;

	useEffect(() => {
		if (options.tabId || storeSttEnabled) return;
		const getSettings = window.omp?.rpc?.getSettings;
		if (typeof getSettings !== "function") return;
		let cancelled = false;
		void getSettings(["stt.enabled"])
			.then(res => {
				if (cancelled || !res?.success) return;
				const values = (res.data as { values?: Record<string, unknown> } | undefined)?.values;
				if (values?.["stt.enabled"] === true) setFallbackSttEnabled(true);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [options.tabId, storeSttEnabled]);

	const tabDictation = useDictation(options);

	const stopBrowser = useCallback(() => {
		const rec = recognitionRef.current;
		recognitionRef.current = null;
		setBrowserRecording(false);
		try {
			rec?.stop();
		} catch {
			// ignore
		}
	}, []);

	const cancelBrowser = useCallback(() => {
		const rec = recognitionRef.current;
		recognitionRef.current = null;
		setBrowserRecording(false);
		try {
			rec?.abort();
		} catch {
			// ignore
		}
	}, []);

	const toggleBrowser = useCallback(() => {
		if (recognitionRef.current) {
			stopBrowser();
			return;
		}
		const Ctor = getBrowserSpeechRecognitionCtor();
		if (!Ctor) {
			toast({
				variant: "info",
				title: translate("voice.dictation.region"),
				message: translate("bots.voice.sttUnavailable"),
			});
			return;
		}
		try {
			const rec = new Ctor();
			rec.continuous = true;
			rec.interimResults = false;
			rec.lang = typeof navigator !== "undefined" ? navigator.language || "en-US" : "en-US";
			rec.onresult = event => {
				if (recognitionRef.current !== rec) return;
				let appended = "";
				for (let i = event.resultIndex; i < event.results.length; i += 1) {
					const res = event.results[i];
					if (res?.isFinal && res[0]?.transcript) {
						appended += (appended ? " " : "") + res[0].transcript.trim();
					}
				}
				if (appended) {
					const draft = getDraftRef.current();
					const el = options.textareaRef.current;
					const start = el && el.value === draft ? (el.selectionStart ?? draft.length) : draft.length;
					const end = el && el.value === draft ? (el.selectionEnd ?? start) : start;
					const next = insertDictated(draft, start, end, appended);
					setDraftRef.current(next.value);
					requestAnimationFrame(() => {
						const curEl = options.textareaRef.current;
						if (curEl && curEl.value === next.value) {
							curEl.setSelectionRange?.(next.caret, next.caret);
						}
					});
				}
			};
			rec.onend = () => {
				if (recognitionRef.current !== rec) return;
				recognitionRef.current = null;
				setBrowserRecording(false);
			};
			rec.onerror = () => {
				if (recognitionRef.current !== rec) return;
				recognitionRef.current = null;
				setBrowserRecording(false);
				toast({
					variant: "warning",
					title: translate("voice.dictation.region"),
					message: translate("bots.voice.sttUnavailable"),
				});
			};
			recognitionRef.current = rec;
			setBrowserRecording(true);
			rec.start();
		} catch {
			recognitionRef.current = null;
			setBrowserRecording(false);
			toast({
				variant: "warning",
				title: translate("voice.dictation.region"),
				message: translate("bots.voice.sttUnavailable"),
			});
		}
	}, [options.textareaRef, stopBrowser]);

	useEffect(() => {
		if (options.tabId) cancelBrowser();
	}, [cancelBrowser, options.tabId]);

	useEffect(() => {
		if (!workspaceActive) {
			cancelBrowser();
			if (tabDictation.view) tabDictation.cancel();
		}
	}, [workspaceActive, cancelBrowser, tabDictation]);

	useEffect(() => {
		if (!workspaceActive || options.tabId || !browserRecording) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				event.stopPropagation();
				cancelBrowser();
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [workspaceActive, browserRecording, cancelBrowser, options.tabId]);

	useEffect(() => () => cancelBrowser(), [cancelBrowser]);

	const sttEnabled = storeSttEnabled || fallbackSttEnabled;
	if (options.tabId) {
		return { dictation: tabDictation, canDictate: sttEnabled };
	}
	return {
		canDictate: sttEnabled,
		dictation: {
			view: browserRecording ? { phase: "recording", level: 0.4, partial: "" } : null,
			toggle: toggleBrowser,
			stop: stopBrowser,
			cancel: cancelBrowser,
		},
	};
}

function compactAnchorLine(raw: string, maxLen = 140): string {
	const cleaned = raw
		.replace(/\r?\n+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "";
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Builds jumpable ConversationNavigator anchors for a Bot DM transcript:
 * one anchor per foreground user turn, annotated with the first clean line of the following assistant reply.
 */
export function buildBotConversationAnchors(
	messages: readonly BotMessage[],
	silentRunIds?: ReadonlySet<string>,
): ConversationAnchor[] {
	const anchors: ConversationAnchor[] = [];
	for (let i = 0; i < messages.length; i += 1) {
		const msg = messages[i];
		if (msg?.role !== "user") continue;
		if (msg.source && msg.source !== "chat") continue;
		if (msg.runId && silentRunIds?.has(msg.runId)) continue;
		if (isHiddenBotStubMessage(msg)) continue;

		let replyPreview: string | undefined;
		for (let j = i + 1; j < messages.length; j += 1) {
			const next = messages[j];
			if (!next) continue;
			if (next.role === "user" && (!next.source || next.source === "chat")) break;
			if (
				next.role === "assistant" &&
				!isHiddenBotStubMessage(next) &&
				!(next.runId && silentRunIds?.has(next.runId))
			) {
				const line = compactAnchorLine(next.content, 110);
				if (line) {
					replyPreview = line;
					break;
				}
			}
		}

		anchors.push({
			key: msg.id,
			rowIndex: i,
			preview: compactAnchorLine(msg.content, 140),
			...(replyPreview ? { replyPreview } : {}),
			timestamp: msg.createdAt,
			entryId: msg.id,
		});
	}
	return anchors;
}

/**
 * Builds jumpable ConversationNavigator anchors for a Group chat transcript:
 * one anchor per user message, annotated with the first substantive bot reply that follows it.
 */
export function buildGroupConversationAnchors(
	messages: readonly BotGroupMessage[],
	silentRunIds?: ReadonlySet<string>,
): ConversationAnchor[] {
	const anchors: ConversationAnchor[] = [];
	for (let i = 0; i < messages.length; i += 1) {
		const msg = messages[i];
		if (msg?.senderKind !== "user") continue;
		if (msg.runId && silentRunIds?.has(msg.runId)) continue;
		if (isHiddenBotStubMessage(msg)) continue;

		let replyPreview: string | undefined;
		for (let j = i + 1; j < messages.length; j += 1) {
			const next = messages[j];
			if (!next) continue;
			if (next.senderKind === "user") {
				if (!(next.runId && silentRunIds?.has(next.runId)) && !isHiddenBotStubMessage(next)) break;
				continue;
			}
			if (
				next.senderKind === "bot" &&
				next.intent !== "invite" &&
				next.intent !== "call" &&
				!isHiddenBotStubMessage(next) &&
				!(next.runId && silentRunIds?.has(next.runId))
			) {
				const line = compactAnchorLine(next.content, 110);
				if (line) {
					replyPreview = line;
					break;
				}
			}
		}

		anchors.push({
			key: msg.id,
			rowIndex: i,
			preview: compactAnchorLine(msg.content, 140),
			...(replyPreview ? { replyPreview } : {}),
			timestamp: msg.createdAt,
			entryId: msg.id,
		});
	}
	return anchors;
}
