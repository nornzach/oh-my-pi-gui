import {
	Archive,
	ArrowUp,
	Box,
	Check,
	ChevronDown,
	Clock,
	CornerDownRight,
	FlaskConical,
	History,
	KeyRound,
	ListEnd,
	Loader2,
	Lock,
	MessagesSquare,
	Mic,
	Paperclip,
	Plus,
	SlidersHorizontal,
	Square,
	SquarePen,
	Volume2,
	Wrench,
	X,
	Zap,
} from "lucide-react";
import type { ClipboardEvent, CSSProperties, DragEvent, KeyboardEvent } from "react";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type {
	AudioContent,
	AvailableCommand,
	ImageContent,
	RpcResponse,
	RpcSaveSecretResult,
	ScheduledPrompt,
} from "../../../shared/rpc-types";
import { useFollowUpModifierHeld } from "../../hooks/use-follow-up-modifier";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { hydrateSession, hydrateTabSession, recordPendingSlashCommand } from "../../hooks/use-rpc-events";
import { splitAttachmentMentions } from "../../lib/attachment-mentions";
import { sendPredictionFeedback } from "../../lib/composer-prediction";
import { useDisplayPreference } from "../../lib/display-preferences";
import { tryEmojiInlineReplace } from "../../lib/emoji";
import { describeError } from "../../lib/errors";
import { cx, formatClock, formatDuration } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { parseComposerMode } from "../../lib/input-modes";
import {
	actionChords,
	effectiveOverrides,
	FOLLOW_UP_CHORD,
	formatChordDisplay,
	isComposerShortcut,
	isFollowUpSend,
	onEscape,
	shortcutEntry,
} from "../../lib/keymap";
import { abortActiveTurn } from "../../lib/messages";
import { useNowTick } from "../../lib/now-tick";
import {
	draftContainsSubstring,
	dropPaste,
	dropReferencedPastes,
	expandPasteMarker,
	expandPasteMarkers,
	findPasteMarkers,
	isMarkerSized,
	pasteMarkerText,
	referencedPasteIds,
	removePasteMarker,
	replaceInPasteBlobs,
	shouldOfferPasteMenu,
	storePaste,
	wrapPasteInAttachmentBlock,
} from "../../lib/paste-blobs";
import { parseQueueShorthand, splitQueuedMessages } from "../../lib/queue-input";
import { insertQuote } from "../../lib/quote-selection";
import { detectPastedSecretCandidates, maskSecretPreview, type PastedSecretCandidate } from "../../lib/secret-detect";
import { hasSessionReferenceDrag, readSessionReferenceDrag, sessionReferenceUrl } from "../../lib/session-reference";
import { useTabRpc } from "../../lib/tab-rpc";
import { useAtomRefsStore } from "../../stores/atom-refs";
import {
	audioContentToComposerAudio,
	type ComposerAudio,
	type ComposerImage,
	type ComposerStore,
	composerFileKey,
	useComposerStore,
} from "../../stores/composer";
import { useInputHistoryStore } from "../../stores/input-history";
import { type ModelSpeed, useModelStore } from "../../stores/model";
import { useQueueStore } from "../../stores/queue";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId, useSessionRuntime } from "../../stores/session-runtime-context";
import { type SettingsStore, useSettingsStore } from "../../stores/settings";
import { isTabClosed, restoreTabComposer, useActiveTabKind, useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { AttachmentAnnotator } from "../common/AttachmentAnnotator";
import { ContextMenu, type ContextMenuAnchor } from "../common/ContextMenu";
import { COLUMN_SLIDEUP_Z, hasBlockingPopup, isTopmostDialog, registerDialogLayer } from "../common/dialog-layer";
import { FileAttachmentCard } from "../common/FileAttachmentCard";
import { ZoomableImage } from "../common/ImageViewer";
import { Kbd } from "../common/Kbd";
import { AdvisorBadge } from "./AdvisorBadge";
import { ApprovalControl } from "./ApprovalControl";
import { ChatContextBar } from "./ChatContextBar";
import { ComposerModes } from "./ComposerModes";
import { ComposerPasteChips } from "./ComposerPasteChips";
import { ComposerSyntaxHighlight } from "./ComposerSyntaxHighlight";
import { ContextStrategyBar } from "./ContextStrategyBar";
import { CurrentWorkspaceControl } from "./CurrentWorkspaceControl";
import { DictationStrip } from "./DictationStrip";
import { HistorySearchOverlay } from "./HistorySearchOverlay";
import {
	AudioTooLargeError,
	audioBase64ToBytes,
	fileToAudio,
	fileToImage,
	isAudioFilePath,
	isInlineAudio,
	listMentionFiles,
	MAX_INLINE_AUDIO_BYTES,
	MAX_TOTAL_INLINE_AUDIO_BYTES,
	mentionFileCache,
	stageInlineAudios,
} from "./input-area-utils";
import { enabledMagicKeywords } from "./magic-keywords";
import { ThinkingControl } from "./ThinkingControl";
import {
	applyCompletion,
	type CompletionItem,
	type CompletionMenu,
	MENTION_SCOPES,
	mentionToken,
	useCompletionMenu,
} from "./use-completion-menu";
import { useComposerFiles } from "./use-composer-files";
import { useComposerSubmit } from "./use-composer-submit";
import { useDictation } from "./use-dictation";

const MENTION_FS_DEBOUNCE_MS = 150;

/**
 * Composer: auto-growing textarea, Enter to send / Shift+Enter for newline,
 * image paste, @file mentions, /command completion, and an abort button while
 * the agent streams. While it streams Enter steers the turn and ⌘Enter (⌃Enter
 * off macOS) queues a follow-up, which holding the modifier previews.
 */
/** Composer preview card for a staged inline WAV/MP3 clip using a CSP-safe revocable Blob URL. */
const ComposerAudioCard = memo(function ComposerAudioCard({
	audio,
	disabled,
	onRemove,
}: {
	audio: ComposerAudio;
	disabled: boolean;
	onRemove: () => void;
}) {
	const t = useT();
	const [blobUrl, setBlobUrl] = useState<string | null>(null);
	const formatLabel = audio.content.mimeType === "audio/wav" ? "WAV" : "MP3";

	useEffect(() => {
		if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
		try {
			const bytes = audioBase64ToBytes(audio.content.data);
			const url = URL.createObjectURL(new Blob([bytes], { type: audio.content.mimeType || "audio/mpeg" }));
			setBlobUrl(url);
			return () => {
				URL.revokeObjectURL(url);
			};
		} catch {
			setBlobUrl(null);
			return;
		}
	}, [audio.content.data, audio.content.mimeType]);

	return (
		<div
			data-audio-attachment
			className="flex max-w-full shrink-0 flex-col gap-1.5 rounded-lg border border-(--omp-border-muted) px-2.5 py-2"
		>
			<div className="flex items-center gap-1.5">
				<Volume2 aria-hidden="true" size={13} className="shrink-0 text-(--omp-accent)" />
				<span className="max-w-36 truncate text-omp-xs font-medium text-(--omp-text)" title={audio.name}>
					{audio.name}
				</span>
				<span className="shrink-0 rounded border border-(--omp-border-muted) px-1 py-px font-mono text-omp-xxs text-(--omp-muted)">
					{formatLabel}
				</span>
				<button
					type="button"
					disabled={disabled}
					aria-label={t("input.removeAttachment")}
					title={t("input.removeAttachment")}
					onClick={onRemove}
					className="omp-pressable ml-auto grid size-5 shrink-0 place-items-center rounded-full text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
				>
					<X size={11} />
				</button>
			</div>
			<audio controls preload="metadata" className="h-7 w-52 max-w-full" src={blobUrl ?? undefined}>
				<track kind="captions" />
			</audio>
		</div>
	);
});

export function InputArea() {
	const { attachFiles, readOnly: collabReadOnly } = useComposerFiles();
	const isStreaming = useSessionStore(s => s.isStreaming);
	const t = useT();
	const rpc = useTabRpc();
	const runtime = useSessionRuntime();
	const contextTabId = useRuntimeTabId();
	const activeTabId = useTabsStore(state => state.activeTabId);
	const runtimeTabId = contextTabId ?? activeTabId;
	const routeReady = runtimeTabId !== null;
	/** Chat tabs are tool-free: approval/mode chrome is meaningless there. */
	const tabKind = useActiveTabKind();
	const isChat = tabKind === "chat";
	const status = useSessionStore(s => s.status);
	const isCompacting = useSessionStore(s => s.isCompacting || s.isBackgroundCompacting);
	const pendingColdCompaction = useSessionStore(s => s.pendingColdCompaction);
	const [cancellingCompaction, setCancellingCompaction] = useState(false);
	const sessionId = useSessionStore(s => s.sessionId);
	const runtimeTabIdRef = useRef(runtimeTabId);
	const sessionIdRef = useRef(sessionId);
	runtimeTabIdRef.current = runtimeTabId;
	sessionIdRef.current = sessionId;
	useEffect(() => {
		const composer = runtime ? sessionRuntimeStore<ComposerStore>(runtime.tabId, "composer") : null;
		const target = composer ?? useComposerStore;
		if (target.getState().readOnly !== collabReadOnly) target.getState().setReadOnly(collabReadOnly);
	}, [collabReadOnly, runtime]);
	const queuedMessageCount = useSessionStore(s => s.queuedMessageCount);
	const scheduledPrompts = useSessionStore(s => s.scheduledPrompts);
	const hasQueuedInput = useQueueStore(state => Boolean(state.steering?.length || state.followUp?.length));
	const cwd = useSessionStore(s => s.cwd);
	const model = useModelStore(s => s.model);
	const fastModeActive = useModelStore(s => s.fastModeActive);
	const modelPickerOpen = useUiStore(s => s.modelPickerOpen) && runtimeTabId === activeTabId;
	/** Agent `stt.enabled` setting: microphone dictation button in the composer. */
	const sttEnabled = useSettingsStore(s => s.sttEnabled);
	// TUI parity: the toggles are read on every render, so a settings change applies at the next edit.
	const magicKeywordsEnabled = useSettingsStore(s => s.magicKeywordsEnabled);
	const magicKeywordsOff = useSettingsStore(s => s.magicKeywordsOff);
	const magicKeywords = useMemo(
		() => enabledMagicKeywords({ magicKeywordsEnabled, magicKeywordsOff }),
		[magicKeywordsEnabled, magicKeywordsOff],
	);
	const steeringTarget = useSettingsStore(s => s.steeringTarget);
	const collabGuest = useSessionStore(s => s.collab?.role === "guest");
	/** Agent `paste.largeMenuThreshold` setting: line count that triggers the paste menu. */
	const pasteMenuThreshold = useDisplayPreference("pasteMenuThreshold");
	const collapseLargePastes = useUiStore(s => s.collapseLargePastes);
	const composerRows = useUiStore(state => state.composerRows);
	const composerFontScale = useUiStore(state => state.composerFontScale);
	const shiftEnterToSend = useUiStore(s => s.shiftEnterToSend);
	const sendKey = shiftEnterToSend ? "Shift+Enter" : "Enter";
	/** Agent `emojiAutocomplete` setting: emoji popup/inline/submit expansion. */
	const emojiAutocomplete = useDisplayPreference("emojiAutocomplete");

	// Draft lives in the composer store (not local state) so session-tab
	// switches snapshot/restore it per tab. Value + updater-form setter are
	// drop-in for the old useState pair.
	const text = useComposerStore(s => s.draft);
	const setText = useComposerStore(s => s.setDraft);
	const [sessionDropActive, setSessionDropActive] = useState(false);
	useEffect(() => {
		const element = textareaRef.current;
		if (!element) return;
		let composing = false;
		const pending: Array<{ operation: "insert" | "replace"; text: string }> = [];
		const apply = (request: (typeof pending)[number]) => {
			const start = element.selectionStart;
			const end = element.selectionEnd;
			const next =
				request.operation === "replace"
					? request.text
					: element.value.slice(0, start) + request.text + element.value.slice(end);
			element.value = next;
			setText(next);
			const caret = (request.operation === "insert" ? start : 0) + request.text.length;
			element.setSelectionRange(caret, caret);
		};
		const start = () => {
			composing = true;
		};
		const end = () => {
			composing = false;
			queueMicrotask(() => pending.splice(0).forEach(apply));
		};
		const edit = (event: Event) => {
			const { tabId, request } = (event as CustomEvent<{ tabId: string; request: (typeof pending)[number] }>).detail;
			if (tabId !== runtimeTabId || event.defaultPrevented) return;
			event.preventDefault();
			if (composing) pending.push(request);
			else apply(request);
		};
		element.addEventListener("compositionstart", start);
		element.addEventListener("compositionend", end);
		window.addEventListener("omp:extension-edit", edit);
		return () => {
			element.removeEventListener("compositionstart", start);
			element.removeEventListener("compositionend", end);
			window.removeEventListener("omp:extension-edit", edit);
			pending.splice(0).forEach(apply);
		};
	}, [runtimeTabId, setText]);
	const images = useComposerStore(s => s.images);
	const [annotating, setAnnotating] = useState<ComposerImage | null>(null);
	const setImages = useComposerStore(s => s.setImages);
	const audios = useComposerStore(s => s.audios);
	const setAudios = useComposerStore(s => s.setAudios);
	const attachedFiles = useComposerStore(s => s.files);
	const removeFile = useComposerStore(s => s.removeFile);
	const [menu, setMenu] = useState<CompletionMenu | null>(null);
	const insertedRef = useRef<{ draft: string; start: number; end: number; sessionId: typeof sessionId } | null>(null);
	useEffect(() => {
		const ref = insertedRef.current;
		if (ref && !ref.sessionId && sessionId) ref.sessionId = sessionId;
		if (ref && (ref.draft !== text || ref.sessionId !== sessionId)) insertedRef.current = null;
	}, [text, sessionId]);
	const menuListRef = useRef<HTMLDivElement>(null);
	// The menu lists every match and scrolls; keep the keyboard selection in view.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the selected index and the item set are what move it.
	useEffect(() => {
		menuListRef.current?.querySelector('[data-menu-active="true"]')?.scrollIntoView?.({ block: "nearest" });
	}, [menu?.index, menu?.items]);
	const commands = useSessionStore(s => s.availableCommands);
	const commandsInflightRef = useRef<WeakSet<object>>(new WeakSet());
	const sending = useComposerStore(state => state.sending);
	const setSending = useComposerStore(state => state.setSending);
	const submissionUncertain = useComposerStore(state => state.submissionUncertain);
	const setSubmissionUncertain = useComposerStore(state => state.setSubmissionUncertain);
	const [filePaths, setFilePaths] = useState<string[]>([]);
	const [historySearchOpen, setHistorySearchOpen] = useState(false);
	const [addMenu, setAddMenu] = useState<ContextMenuAnchor | null>(null);
	const addMenuTriggerRef = useRef<HTMLButtonElement>(null);
	const [stopMenu, setStopMenu] = useState<ContextMenuAnchor | null>(null);
	const stopMenuTriggerRef = useRef<HTMLButtonElement>(null);
	const queueActionPending = useRef(false);
	const steeringTargetSeqRef = useRef(0);
	const steeringTargetBaselineRef = useRef<"steer" | "aside" | null>(null);
	const stopWithQueue = async (restore: boolean) => {
		if (queueActionPending.current) return;
		queueActionPending.current = true;
		setStopMenu(null);
		try {
			const response = await rpc.command({ type: restore ? "abort_and_restore_queue" : "abort_and_deliver_queue" });
			if (!response.success) throw new Error(response.error);
			if (restore) {
				type Entry = { text: string; images?: ImageContent[]; audios?: AudioContent[] };
				const data = response.data as {
					steering: Entry[];
					followUp: Entry[];
					truncated?: boolean;
					imagesDropped?: boolean;
					audiosDropped?: boolean;
				};
				const entries = [...data.steering, ...data.followUp];
				const restoredAudios = entries.flatMap(entry => entry.audios ?? []);
				restoreTabComposer(
					runtimeTabId,
					sessionId,
					entries.map(entry => entry.text).join("\n\n"),
					entries.flatMap(entry =>
						(entry.images ?? []).map(content => ({
							content,
							preview: `data:${content.mimeType};base64,${content.data}`,
						})),
					),
					undefined,
					[],
					restoredAudios.map((content, index) => audioContentToComposerAudio(content, index)),
				);
				if (data.truncated || data.imagesDropped || data.audiosDropped) {
					toast({ variant: "warning", message: t("parity.queueLimited") });
				}
			}
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			queueActionPending.current = false;
		}
	};
	/** Pending large-paste choice: the paste already happened, this picks the form. */
	const [pasteMenu, setPasteMenu] = useState<{ content: string; lineCount: number } | null>(null);
	const pasteMenuRef = useRef<HTMLDivElement>(null);
	/** Likely credentials detected in recent pastes — offers 1-click obfuscation before sending. */
	const [pastedSecrets, setPastedSecrets] = useState<{
		queue: PastedSecretCandidate[];
		seen: boolean;
		sessionId: typeof sessionId;
	} | null>(null);
	const [hidingSecret, setHidingSecret] = useState(false);
	const secretsMode = useSettingsStore(s => s.secretsMode);
	const activePastedSecret = pastedSecrets?.queue[0] ?? null;
	const enqueueSecretCandidates = useCallback(
		(content: string) => {
			if (secretsMode === "off") return;
			const found = detectPastedSecretCandidates(content);
			if (found.length === 0) return;
			setPastedSecrets(prev => {
				const existingValues = new Set((prev && prev.sessionId === sessionId ? prev.queue : []).map(c => c.value));
				const fresh = found.filter(c => !existingValues.has(c.value));
				if (fresh.length === 0) return prev;
				const baseQueue = prev && prev.sessionId === sessionId ? prev.queue : [];
				return { queue: [...baseQueue, ...fresh], seen: false, sessionId };
			});
		},
		[secretsMode, sessionId],
	);
	useEffect(() => {
		if (!pastedSecrets) return;
		if (pastedSecrets.sessionId !== sessionId) {
			setPastedSecrets(null);
			return;
		}
		const current = pastedSecrets.queue[0];
		if (!current) {
			setPastedSecrets(null);
			return;
		}
		if (draftContainsSubstring(text, current.value)) {
			if (!pastedSecrets.seen) setPastedSecrets(prev => (prev ? { ...prev, seen: true } : null));
		} else if (pastedSecrets.seen) {
			const remaining = pastedSecrets.queue.slice(1).filter(c => draftContainsSubstring(text, c.value));
			setPastedSecrets(remaining.length > 0 ? { queue: remaining, seen: true, sessionId } : null);
		}
	}, [text, pastedSecrets, sessionId]);
	const dismissActiveSecret = () => {
		setPastedSecrets(prev => {
			if (!prev) return null;
			const rest = prev.queue.slice(1);
			return rest.length > 0 ? { queue: rest, seen: false, sessionId: prev.sessionId } : null;
		});
	};
	const hidePastedSecret = async (ephemeral: boolean) => {
		if (!activePastedSecret || hidingSecret || status !== "ready") return;
		const candidate = activePastedSecret;
		const originSessionId = sessionId;
		setHidingSecret(true);
		try {
			let res: RpcResponse | null = null;
			if (ephemeral) {
				res = await rpc.saveSecret({ value: candidate.value, ephemeral: true, overwrite: false });
			} else {
				// Auto-suffix on static name collision (e.g. second OpenAI key → openai-api-key-2).
				for (let attempt = 1; attempt <= 5; attempt++) {
					const targetName =
						attempt === 1 ? candidate.suggestedName : `${candidate.suggestedName.slice(0, 61)}-${attempt}`;
					res = await rpc.saveSecret({
						name: targetName,
						value: candidate.value,
						ephemeral: false,
						overwrite: false,
					});
					if (res.success || !/already exists/i.test(res.error ?? "")) break;
				}
			}
			if (!res?.success) {
				toast({ variant: "error", title: t("secrets.title"), message: describeError(res?.error) });
				return;
			}
			const saved = res.data as RpcSaveSecretResult | undefined;
			if (!saved?.ref) return;
			// Replace inside BOTH collapsed paste blobs and plain draft text via functional updater.
			const originSession = sessionRuntimeStore<SessionStore>(runtimeTabId, "session") ?? useSessionStore;
			if (originSession.getState().sessionId === originSessionId) {
				setText(current =>
					replaceInPasteBlobs(current, candidate.value, saved.ref).replaceAll(candidate.value, saved.ref),
				);
			}
			setPastedSecrets(prev => {
				if (!prev) return null;
				const rest = prev.queue.filter(item => item.value !== candidate.value);
				return rest.length > 0 ? { queue: rest, seen: false, sessionId: prev.sessionId } : null;
			});
			useAtomRefsStore.getState().invalidate(`${runtimeTabId ?? "default"}:${originSessionId ?? "none"}`);
			toast({
				variant: "success",
				message: saved.ephemeral
					? t("secrets.savedEphemeral", { ref: saved.ref })
					: t("secrets.saved", { ref: saved.ref }),
			});
		} catch (cause) {
			toast({ variant: "error", title: t("secrets.title"), message: describeError(cause) });
		} finally {
			setHidingSecret(false);
		}
	};
	const [runSettingsOpen, setRunSettingsOpen] = useState(false);
	const { mounted: runSettingsMounted, closing: runSettingsClosing } = useOverlayPresence(runSettingsOpen);
	const [runSettingsPos, setRunSettingsPos] = useState<{ left: number; bottom: number } | null>(null);
	const runSettingsTriggerRef = useRef<HTMLButtonElement>(null);
	const runSettingsMenuRef = useRef<HTMLDivElement>(null);
	const [scheduleOpen, setScheduleOpen] = useState(false);
	const { mounted: scheduleMounted, closing: scheduleClosing } = useOverlayPresence(scheduleOpen);
	const [schedulePos, setSchedulePos] = useState<{
		left: number;
		width: number;
		bottom?: number;
		top?: number;
	} | null>(null);
	const [scheduleWhen, setScheduleWhen] = useState("");
	const [scheduleSubmitting, setScheduleSubmitting] = useState(false);
	const [cancellingScheduleId, setCancellingScheduleId] = useState<number | "all" | null>(null);
	const scheduleTriggerRef = useRef<HTMLButtonElement>(null);
	const schedulePopoverRef = useRef<HTMLDivElement>(null);
	const scheduleNow = useNowTick(scheduledPrompts.length > 0);
	const composerToolbarRef = useRef<HTMLDivElement>(null);
	const [compactRunSettings, setCompactRunSettings] = useState(false);
	const approvalMode = useSettingsStore(s => s.approvalMode);
	const approvalModeOverridden = useSettingsStore(s => s.approvalModeOverridden);
	const planModeEnabled = useSessionStore(s => s.planModeEnabled);
	const preciseModeEnabled = useSessionStore(s => s.preciseModeEnabled);
	const prewalkArmed = useSessionStore(s => s.prewalkArmed);
	const loopActive = useSessionStore(s => s.loopMode?.enabled === true);
	const vibeModeEnabled = useSessionStore(s => s.vibeModeEnabled);
	const goalActive = useSessionStore(s => s.goalState?.status === "active" || !!s.goal);
	const runSettingsActive =
		fastModeActive ||
		planModeEnabled ||
		preciseModeEnabled ||
		prewalkArmed ||
		steeringTarget === "aside" ||
		loopActive ||
		vibeModeEnabled ||
		goalActive ||
		approvalModeOverridden ||
		approvalMode !== "yolo";

	useLayoutEffect(() => {
		const toolbar = composerToolbarRef.current;
		if (!toolbar) return;
		// Below a 680px toolbar the control labels collapse to icons (components.css),
		// so the full row fits in ~560px (420 for chat). Folding earlier hid the run
		// state (model, thinking, approval) whenever the workspace panel was open.
		const inlineMinWidth = isChat ? 420 : 560;
		const measure = () => {
			const measured = toolbar.getBoundingClientRect().width;
			const width = Number.isFinite(measured) && measured > 0 ? measured : window.innerWidth;
			const compact = width < inlineMinWidth;
			setCompactRunSettings(current => (current === compact ? current : compact));
			if (!compact) setRunSettingsOpen(false);
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(toolbar);
		window.addEventListener("resize", measure);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [isChat]);

	useLayoutEffect(() => {
		if (!runSettingsOpen || !runSettingsTriggerRef.current) return;
		const place = () => {
			const trigger = runSettingsTriggerRef.current;
			if (!trigger) return;
			const rect = trigger.getBoundingClientRect();
			const menuWidth = runSettingsMenuRef.current?.offsetWidth || 240;
			const left = Math.min(Math.max(12, rect.left), window.innerWidth - menuWidth - 12);
			setRunSettingsPos({ left, bottom: window.innerHeight - rect.top + 6 });
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [runSettingsOpen]);

	useEffect(() => {
		if (!runSettingsOpen) return;
		const onDown = (event: PointerEvent) => {
			const target = event.target as Node;
			if (runSettingsTriggerRef.current?.contains(target) || runSettingsMenuRef.current?.contains(target)) return;
			setRunSettingsOpen(false);
		};
		const onKey = (event: globalThis.KeyboardEvent) => {
			if (document.querySelector('[role="dialog"]')) return;
			onEscape(event, () => setRunSettingsOpen(false));
		};
		// Close on click rather than pointerdown. The controls inside this menu
		// open their own body-level portals; closing on the nested option's
		// pointerdown unmounted its React handler before the following click could
		// dispatch the selected value.
		document.addEventListener("click", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("click", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [runSettingsOpen]);

	const prevSessionIdRef = useRef(sessionId);
	useEffect(() => {
		if (prevSessionIdRef.current && prevSessionIdRef.current !== sessionId) {
			setScheduleOpen(false);
		}
		prevSessionIdRef.current = sessionId;
	}, [sessionId]);

	useLayoutEffect(() => {
		if (!scheduleOpen || !scheduleTriggerRef.current) return;
		const place = () => {
			const trigger = scheduleTriggerRef.current;
			if (!trigger) return;
			const rect = trigger.getBoundingClientRect();
			const width = Math.min(312, Math.max(0, window.innerWidth - 24));
			const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
			if (rect.top < 200) {
				setSchedulePos({ left, width, top: rect.bottom + 10 });
			} else {
				setSchedulePos({ left, width, bottom: window.innerHeight - rect.top + 12 });
			}
		};
		place();
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [scheduleOpen]);

	useEffect(() => {
		if (!scheduleOpen) return;
		const onDown = (event: PointerEvent) => {
			const target = event.target as Node;
			if (scheduleTriggerRef.current?.contains(target) || schedulePopoverRef.current?.contains(target)) return;
			setScheduleOpen(false);
		};
		const onKey = (event: globalThis.KeyboardEvent) => {
			onEscape(event, () => setScheduleOpen(false));
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [scheduleOpen]);

	const submitSchedule = async (when: string) => {
		if (scheduleSubmitting || !routeReady || collabReadOnly || status !== "ready") return;
		const trimmedWhen = when.trim();
		if (!trimmedWhen) return;
		const promptText = expandPasteMarkers(text).trim();
		if (!promptText) {
			toast({ variant: "warning", message: t("schedule.emptyPrompt") });
			setScheduleOpen(false);
			requestAnimationFrame(() => textareaRef.current?.focus());
			return;
		}
		const hasAttachments = images.length > 0 || audios.length > 0 || attachedFiles.length > 0;
		const originTabId = runtimeTabId;
		const originSessionId = sessionId;
		const submittedDraft = text;
		setScheduleSubmitting(true);
		try {
			const response = await rpc.schedulePrompt({ text: promptText, when: trimmedWhen });
			if (!response.success) throw new Error(response.error);
			const scheduled = (response.data as { prompt?: ScheduledPrompt } | undefined)?.prompt;
			const time = scheduled ? formatClock(scheduled.dueAt) : trimmedWhen;
			dropReferencedPastes(submittedDraft);
			if (runtimeTabIdRef.current === originTabId && sessionIdRef.current === originSessionId) {
				setText("");
				setScheduleWhen("");
				setScheduleOpen(false);
			}
			toast({ variant: "success", message: t("schedule.scheduled", { time }) });
			if (hasAttachments) {
				toast({ variant: "warning", message: t("schedule.attachmentsIgnored") });
			}
		} catch (cause) {
			toast({ variant: "error", title: t("schedule.title"), message: describeError(cause) });
		} finally {
			setScheduleSubmitting(false);
		}
	};

	const formatScheduleCountdown = (dueAt: number): string => {
		const remainingMs = dueAt - scheduleNow;
		if (remainingMs <= 0) return t("schedule.dueNow");
		const seconds = Math.ceil(remainingMs / 1000);
		if (seconds < 60) return `in ${t("time.secondsShort", { count: seconds })}`;
		return `in ${formatDuration(seconds * 1000)}`;
	};

	const cancelScheduled = async (target: number | "all") => {
		if (cancellingScheduleId !== null || !routeReady || collabReadOnly) return;
		setCancellingScheduleId(target);
		try {
			const response =
				target === "all"
					? await rpc.cancelScheduledPrompt({ all: true })
					: await rpc.cancelScheduledPrompt({ promptId: target });
			if (!response.success) throw new Error(response.error);
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			setCancellingScheduleId(null);
		}
	};

	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	// A large-paste choice stays reversible until the user explicitly chooses a
	// representation. Outside click or Escape cancels it instead of silently
	// inserting the default form (or letting Escape abort an active turn).
	useEffect(() => {
		if (!pasteMenu) return;
		const panel = pasteMenuRef.current;
		const unregister = registerDialogLayer(panel);
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (target instanceof Node && pasteMenuRef.current?.contains(target)) return;
			setPasteMenu(null);
		};
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event) || event.key !== "Escape") return;
			const ownPanel = pasteMenuRef.current;
			if (ownPanel && !isTopmostDialog(ownPanel)) return;
			if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
			if (hasBlockingPopup(ownPanel)) return;
			if (onEscape(event, () => setPasteMenu(null))) event.stopPropagation();
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			unregister();
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [pasteMenu]);

	// Load persisted prompt history once (prefs IPC).
	useEffect(() => {
		void useInputHistoryStore.getState().hydrate();
	}, []);

	// `!` → bash / `$` → python / `?` → side-question composer mode (TUI parity): drives the border badge
	// and reroutes sending. Detected from the prefix alone so the badge appears
	// while the user is still typing.
	const composerMode = useMemo(() => parseComposerMode(text), [text]);
	const predictions = useComposerStore(s => s.predictions);
	const predictionsEnabled = useSettingsStore(state => state.composerPredictions);
	const predictionShown = useComposerStore(s => s.predictionShown);
	const markPredictionShown = useComposerStore(s => s.markPredictionShown);
	const acceptedPrediction = useRef<{ choices: string[]; rank: number } | null>(null);
	const suggestionButtonRef = useRef<HTMLButtonElement>(null);
	const [suggestionPopup, setSuggestionPopup] = useState<{
		anchor: ContextMenuAnchor;
		choices: string[];
		draft: string;
	} | null>(null);
	const canSuggest =
		predictionsEnabled &&
		!collabReadOnly &&
		status === "ready" &&
		!isStreaming &&
		!menu &&
		!pasteMenu &&
		!images.length &&
		!audios.length &&
		!attachedFiles.length &&
		!text.includes("\n");
	const matchingPredictions = canSuggest
		? predictions.flatMap((choice, rank) => (choice.startsWith(text) && choice !== text ? [rank] : []))
		: [];
	const predictionRank = matchingPredictions[0];
	const prediction = predictionRank === undefined ? undefined : predictions[predictionRank];
	const predictionMenu =
		canSuggest && suggestionPopup?.choices === predictions && suggestionPopup.draft === text
			? suggestionPopup.anchor
			: null;
	const lastPrediction = acceptedPrediction.current;
	const acceptedRank =
		canSuggest && lastPrediction?.choices === predictions && predictions[lastPrediction.rank] === text
			? lastPrediction.rank
			: null;
	const canCyclePrediction = acceptedRank !== null && predictions.length > 1;
	const acceptPrediction = (rank: number) => {
		const choice = predictions[rank];
		if (!choice) return;
		acceptedPrediction.current = { choices: predictions, rank };
		setText(choice);
		setSuggestionPopup(null);
		sendPredictionFeedback(rpc, "accepted", rank);
		requestAnimationFrame(() => {
			const target = textareaRef.current;
			target?.focus();
			target?.setSelectionRange(choice.length, choice.length);
		});
	};
	useEffect(() => {
		if (!predictionMenu) setSuggestionPopup(null);
	}, [predictionMenu]);
	useEffect(() => {
		if (!prediction || predictionShown) return;
		markPredictionShown();
		sendPredictionFeedback(rpc, "shown");
	}, [prediction, predictionShown, markPredictionShown, rpc]);
	// Inline word completion (`predict_word` / `predict_word_feedback`): fires on
	// non-empty single-line drafts when post-turn predictions, IME composition, and
	// completion menus are inactive and `spelling.autocomplete` is enabled.
	const spellingAutocomplete = useSettingsStore(s => s.spellingAutocomplete);
	const [isComposing, setIsComposing] = useState(false);
	const [caretAtEnd, setCaretAtEnd] = useState(true);
	const [wordPrediction, setWordPrediction] = useState<{ draft: string; suffix: string } | null>(null);
	const canPredictWord =
		status === "ready" &&
		spellingAutocomplete !== "off" &&
		!isComposing &&
		caretAtEnd &&
		!collabReadOnly &&
		!prediction &&
		!canCyclePrediction &&
		!menu &&
		text.length >= 2 &&
		!text.includes("\n") &&
		!/^[/$!?]/.test(text) &&
		typeof rpc.predictWord === "function";
	useEffect(() => {
		if (!canPredictWord) {
			setWordPrediction(null);
			return;
		}
		let cancelled = false;
		const draft = text;
		const timer = window.setTimeout(() => {
			const el = textareaRef.current;
			if (el) {
				if (el.selectionStart !== draft.length || el.selectionEnd !== draft.length) {
					setWordPrediction(null);
					return;
				}
				const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight) || 22;
				if (el.scrollHeight > lineHeight * 1.6) {
					setWordPrediction(null);
					return;
				}
			}
			void rpc
				.predictWord(draft, draft.length)
				.then(res => {
					if (cancelled) return;
					const target = textareaRef.current;
					if (target && (target.selectionStart !== draft.length || target.selectionEnd !== draft.length)) {
						setWordPrediction(null);
						return;
					}
					const suffix = res.success ? (res.data as { suffix?: string | null } | undefined)?.suffix : null;
					setWordPrediction(typeof suffix === "string" && suffix.length > 0 ? { draft, suffix } : null);
				})
				.catch(() => {
					if (!cancelled) setWordPrediction(null);
				});
		}, 280);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [canPredictWord, text, rpc]);
	const activeWordSuffix =
		!isComposing && caretAtEnd && wordPrediction && wordPrediction.draft === text ? wordPrediction.suffix : null;
	const acceptWordPrediction = () => {
		if (!activeWordSuffix) return;
		const next = `${text}${activeWordSuffix}`;
		const base = text;
		const suffix = activeWordSuffix;
		setWordPrediction(null);
		setText(next);
		if (typeof rpc.predictWordFeedback === "function") {
			void rpc.predictWordFeedback(base, base.length, suffix, true).catch(() => {});
		}
		requestAnimationFrame(() => {
			const el = textareaRef.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(next.length, next.length);
		});
	};
	const dismissWordPrediction = () => {
		if (!activeWordSuffix) return;
		const base = text;
		const suffix = activeWordSuffix;
		setWordPrediction(null);
		if (typeof rpc.predictWordFeedback === "function") {
			void rpc.predictWordFeedback(base, base.length, suffix, false).catch(() => {});
		}
	};
	const modeColor =
		composerMode?.mode === "bash"
			? "var(--omp-info)"
			: composerMode?.mode === "python"
				? "var(--omp-warning)"
				: composerMode?.mode === "btw"
					? "var(--omp-accent)"
					: undefined;

	// `->` / `=>` yield-queue shorthand (TUI queue-input.ts parity). The badge
	// preview and the send-path dispatch share this one parser so the "splits
	// into N" promise always matches what actually gets queued.
	const queueBody = useMemo(() => parseQueueShorthand(text), [text]);
	const queueSplitCount = useMemo(() => {
		if (queueBody === undefined || queueBody.length === 0) return 0;
		const items = splitQueuedMessages(queueBody);
		return items.length > 1 ? items.length : 0;
	}, [queueBody]);

	// Contextual argument hint (TUI ghost-text parity): the command's usage
	// hint, or the unique-matching subcommand's remainder + usage. Rendered as
	// a dim row under the textarea — an inline-after-cursor ghost needs
	// pixel-aligned overlay metrics that break with auto-grow/IME (same
	// tradeoff as the queue highlight).
	const argHint = useMemo(() => {
		if (menu || !text.startsWith("/")) return "";
		const cursor = textareaRef.current?.selectionStart ?? text.length;
		if (cursor !== text.length) return "";
		const match = /^\/([a-z-]+)(?:\s(\S*))?$/i.exec(text);
		if (!match) return "";
		const name = (match[1] ?? "").toLowerCase();
		const command = commands.find(
			candidate =>
				candidate.name.toLowerCase() === name || candidate.aliases?.some(alias => alias.toLowerCase() === name),
		);
		if (!command) return "";
		const argPrefix = match[2] ?? "";
		if (argPrefix === "") return command.input?.hint ?? "";
		if (command.subcommands?.length) {
			const lower = argPrefix.toLowerCase();
			const sub = command.subcommands.find(candidate => candidate.name.startsWith(lower));
			if (sub) return [sub.name.slice(lower.length), sub.usage].filter(Boolean).join(" ");
		}
		return "";
	}, [text, menu, commands]);

	// Keep slash commands current across sidecar startup and extension reloads.
	// Pushed `available_commands_update` frames populate the per-tab SessionStore
	// directly; only fall back to `getAvailableCommands()` when empty and not
	// already in flight (avoiding duplicate 50 KB boot fetches on sessionId bind).
	// biome-ignore lint/correctness/useExhaustiveDependencies: sessionId retries only when the initial boot fetch returned empty.
	useEffect(() => {
		let cancelled = false;
		const applyCommands = (next: AvailableCommand[], tabId: string | null) => {
			if (cancelled || tabId !== runtimeTabId) return;
			const targetStore =
				(runtimeTabId ? sessionRuntimeStore<SessionStore>(runtimeTabId, "session") : null) ?? useSessionStore;
			targetStore.getState().setAvailableCommands(next);
		};
		const unsubscribe =
			typeof window.omp.events.onTabCommandsUpdate === "function"
				? window.omp.events.onTabCommandsUpdate(applyCommands)
				: window.omp.events.onCommandsUpdate(next => applyCommands(next, runtimeTabId));
		if (status === "ready" && runtimeTabId) {
			const originTabId = runtimeTabId;
			const originStore = sessionRuntimeStore<SessionStore>(originTabId, "session") ?? useSessionStore;
			if (originStore.getState().availableCommands.length === 0 && !commandsInflightRef.current.has(originStore)) {
				commandsInflightRef.current.add(originStore);
				void rpc
					.getAvailableCommands()
					.then(res => {
						if (!res.success) return;
						// Verify the originating tab still owns `originStore` instead of gating
						// on effect-local `cancelled`, so binding `sessionId` mid-flight never
						// drops the resolving command list.
						const currentStore =
							sessionRuntimeStore<SessionStore>(originTabId, "session") ??
							(isTabClosed(originTabId) ? null : useSessionStore);
						if (currentStore !== originStore) return;
						// Keep a newer pushed list if `available_commands_update` arrived while in flight.
						if (currentStore.getState().availableCommands.length > 0) return;
						const data = res.data as { commands?: AvailableCommand[] } | undefined;
						if (data?.commands) currentStore.getState().setAvailableCommands(data.commands);
					})
					.catch(() => {})
					.finally(() => {
						commandsInflightRef.current.delete(originStore);
					});
			}
		}
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [status, sessionId, runtimeTabId, rpc]);

	const dismissMenu = useCompletionMenu({
		text,
		sessionId,
		filePaths,
		commands,
		emojiAutocomplete,
		tabKind,
		textareaRef,
		setMenu,
	});

	// Reset the mention file list when the session cwd changes (cache is per-cwd).
	useEffect(() => {
		setFilePaths(mentionFileCache.get(cwd) ?? []);
	}, [cwd]);

	// Lazy-load workspace files for @mention completion: debounced so a fleeting
	// "@" doesn't trigger the walk, then cached per cwd for instant filtering.
	useEffect(() => {
		if (!routeReady) return;
		if (mentionFileCache.has(cwd)) return;
		const el = textareaRef.current;
		const before = text.slice(0, el?.selectionStart ?? text.length);
		if (!mentionToken(before)) return;
		const key = cwd;
		const timer = setTimeout(() => {
			void listMentionFiles(key, runtimeTabId).then(paths => {
				if (sessionRuntimeStore<SessionStore>(runtimeTabId, "session")?.getState().cwd === key) setFilePaths(paths);
			});
		}, MENTION_FS_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [text, cwd, routeReady, runtimeTabId]);

	const sendRef = useRef<
		(overrideText?: string, options?: { isolated?: boolean; images?: ComposerImage[] }) => boolean
	>(() => false);

	useEffect(() => {
		const onInsertMention = (event: Event) => {
			const detail = (event as CustomEvent<{ path?: string; text?: string; rawText?: string; tabId?: string }>)
				.detail;
			if ((detail?.tabId ?? useTabsStore.getState().activeTabId) !== runtimeTabId) return;
			const liveComposer =
				(runtimeTabId ? sessionRuntimeStore<ComposerStore>(runtimeTabId, "composer") : null) ?? useComposerStore;
			if (typeof detail?.rawText === "string" && detail.rawText.length > 0) {
				const raw = detail.rawText;
				liveComposer.getState().setDraft(current => {
					if (!current) return raw;
					const sep = raw.includes("\n") || raw.startsWith("```") ? "\n" : /\s$/.test(current) ? "" : " ";
					return `${current}${sep}${raw}`;
				});
				requestAnimationFrame(() => textareaRef.current?.focus());
				return;
			}
			const token = detail?.text ?? (detail?.path ? `@${detail.path}` : null);
			if (!token) return;
			liveComposer
				.getState()
				.setDraft(current => `${current}${current && !/\s$/.test(current) ? " " : ""}${token} `);
			requestAnimationFrame(() => textareaRef.current?.focus());
		};
		window.addEventListener("omp:insert-mention", onInsertMention);
		return () => window.removeEventListener("omp:insert-mention", onInsertMention);
	}, [runtimeTabId]);

	useEffect(() => {
		const fillComposer = (event: Event) => {
			const detail = (
				event as CustomEvent<{
					text?: string;
					images?: ImageContent[];
					replaceImages?: boolean;
					audios?: AudioContent[];
					replaceAudios?: boolean;
					prepend?: boolean;
					clearPastes?: boolean;
					autoSubmit?: boolean;
					tabId?: string;
				}>
			).detail;
			if ((detail?.tabId ?? useTabsStore.getState().activeTabId) !== runtimeTabId) return;
			const next = detail?.text;
			const restoredImages = detail?.images ?? [];
			const restoredAudios = detail?.audios ?? [];
			if (!next && restoredImages.length === 0 && restoredAudios.length === 0) return;
			// Target the tab's current live composer store rather than a render-time
			// setter closure, which can lag behind an in-place replaceTabRuntime()
			// during a session branch or switch.
			const liveComposer =
				(runtimeTabId ? sessionRuntimeStore<ComposerStore>(runtimeTabId, "composer") : null) ?? useComposerStore;
			if (detail?.autoSubmit && (next || restoredImages.length > 0)) {
				const mappedImages: ComposerImage[] = restoredImages.map(content => ({
					content,
					preview: `data:${content.mimeType};base64,${content.data}`,
				}));
				const liveSession =
					(runtimeTabId ? sessionRuntimeStore<SessionStore>(runtimeTabId, "session")?.getState() : null) ??
					useSessionStore.getState();
				if (liveSession.status === "ready" && !liveSession.isStreaming && !liveSession.collab?.readOnly) {
					if (sendRef.current(next ?? "", { isolated: true, images: mappedImages })) return;
				}
				// Sidecar busy/connecting or composer in-flight: preserve both any existing draft/images and the incoming prompt/images.
				if (next) {
					liveComposer.getState().setDraft(current => (current.trim() ? `${next}\n\n${current}` : next));
				}
				if (mappedImages.length > 0) {
					liveComposer.getState().setImages(current => [...current, ...mappedImages]);
				}
				requestAnimationFrame(() => {
					const el = textareaRef.current;
					if (!el) return;
					el.focus();
					if (next) el.setSelectionRange(next.length, next.length);
				});
				return;
			}
			// The editor dialog writes back fully-inline text — consume the blobs.
			if (detail?.clearPastes) dropReferencedPastes(liveComposer.getState().draft);
			// prepend (dequeue restore): queued text goes ahead of any draft, TUI-style;
			// otherwise replace (starter cards, history recall).
			liveComposer.getState().setDraft(current => {
				if (!next) return current;
				return detail?.prepend && current.trim() ? `${next}\n\n${current}` : next;
			});
			if (restoredImages.length > 0) {
				const mapped = restoredImages.map(content => ({
					content,
					preview: `data:${content.mimeType};base64,${content.data}`,
				}));
				liveComposer.getState().setImages(current => (detail?.replaceImages ? mapped : [...current, ...mapped]));
			}
			if (restoredAudios.length > 0) {
				const mappedAudios = restoredAudios.map((content, index) => audioContentToComposerAudio(content, index));
				liveComposer
					.getState()
					.setAudios(current => (detail?.replaceAudios ? mappedAudios : [...current, ...mappedAudios]));
			}
			requestAnimationFrame(() => {
				const el = textareaRef.current;
				if (!el) return;
				el.focus();
				if (next) el.setSelectionRange(next.length, next.length);
			});
		};
		window.addEventListener("omp:fill-composer", fillComposer);
		return () => window.removeEventListener("omp:fill-composer", fillComposer);
	}, [runtimeTabId]);

	// A transcript excerpt quoted from the selection action (#54): it goes in at
	// the caret, so a reply can quote several passages and answer each in turn.
	useEffect(() => {
		const onQuote = (event: Event) => {
			const detail = (event as CustomEvent<{ quote?: string; tabId?: string }>).detail;
			if ((detail?.tabId ?? useTabsStore.getState().activeTabId) !== runtimeTabId) return;
			const quote = detail?.quote;
			if (!quote) return;
			const el = textareaRef.current;
			const liveComposer =
				(runtimeTabId ? sessionRuntimeStore<ComposerStore>(runtimeTabId, "composer") : null) ?? useComposerStore;
			const draft = liveComposer.getState().draft;
			// Selecting the excerpt moved focus to the transcript, but a blurred
			// textarea still holds its caret: that is where the reply was going.
			const caret = el ? el.selectionStart : draft.length;
			const next = insertQuote(draft, caret, quote);
			liveComposer.getState().setDraft(next.text);
			requestAnimationFrame(() => {
				const target = textareaRef.current;
				if (!target) return;
				target.focus();
				target.setSelectionRange(next.caret, next.caret);
			});
		};
		window.addEventListener("omp:quote-composer", onQuote);
		return () => window.removeEventListener("omp:quote-composer", onQuote);
	}, [runtimeTabId]);

	const insertCompletion = useCallback(
		(item: CompletionItem) => {
			const el = textareaRef.current;
			if (!el || !menu) return;
			const completion = applyCompletion(text, el.selectionStart, menu, item);
			if (!completion) {
				setMenu(null);
				return;
			}
			insertedRef.current = /^(?:(?:agent|session|git|pr|mr|issue|mcp|ssh):\/\/\S+|\^\S+\/\S+|@s:\S+) $/u.test(
				item.value,
			)
				? { draft: completion.text, start: menu.rangeStart, end: completion.caret, sessionId }
				: null;
			flushSync(() => {
				setText(completion.text);
				setMenu(null);
			});
			el.focus();
			el.setSelectionRange(completion.caret, completion.caret);
		},
		[text, menu, setText, sessionId],
	);

	const insertTextAtCaret = useCallback(
		(insertion: string) => {
			const el = textareaRef.current;
			const start = el?.selectionStart ?? text.length;
			const end = el?.selectionEnd ?? start;
			setText(current => `${current.slice(0, start)}${insertion}${current.slice(end)}`);
			requestAnimationFrame(() => {
				const target = textareaRef.current;
				if (!target) return;
				target.focus();
				const caret = start + insertion.length;
				target.setSelectionRange(caret, caret);
			});
		},
		[text, setText],
	);
	function switchMentionScope(scope: string) {
		if (menu?.source !== "mention") return;
		const query = text.slice(menu.rangeStart, menu.rangeEnd).replace(/^@(?:\w+:)?/, "");
		insertCompletion({ value: scope ? `@${scope}:${query}` : `@${query}`, label: scope });
	}

	// Collapse a large paste into a `[Paste #N]` marker with the blob held in
	// memory; the marker expands back to full content at submit time (TUI
	// editor.ts parity). Inserted at the caret, replacing any selection.
	const insertPasteBlob = useCallback(
		(content: string) => {
			const blob = storePaste(content);
			insertTextAtCaret(pasteMarkerText(blob.id, blob.content));
		},
		[insertTextAtCaret],
	);

	// Paste menu actions — the paste always inserts something; the menu only
	// picks the form. Keep side effects outside state updaters: React may replay
	// updater functions, which must never duplicate a paste or an RPC write.
	const choosePasteInline = useCallback(() => {
		if (!pasteMenu) return;
		enqueueSecretCandidates(pasteMenu.content);
		if (collapseLargePastes) insertPasteBlob(pasteMenu.content);
		else insertTextAtCaret(pasteMenu.content);
		setPasteMenu(null);
	}, [collapseLargePastes, enqueueSecretCandidates, insertPasteBlob, insertTextAtCaret, pasteMenu]);

	const choosePasteWrapped = useCallback(() => {
		if (!pasteMenu) return;
		enqueueSecretCandidates(pasteMenu.content);
		const wrapped = wrapPasteInAttachmentBlock(pasteMenu.content);
		if (collapseLargePastes) insertPasteBlob(wrapped);
		else insertTextAtCaret(wrapped);
		setPasteMenu(null);
	}, [collapseLargePastes, enqueueSecretCandidates, insertPasteBlob, insertTextAtCaret, pasteMenu]);

	// Save-as-file: the agent writes the blob into the session's local:// store
	// (counter allocated agent-side so two windows can never collide) and the
	// composer gets the returned literal reference. Any protocol or transport
	// failure falls back to the inline marker, so clipboard content is not lost.
	const choosePasteSaveFile = useCallback(() => {
		if (!pasteMenu) return;
		const pendingPaste = pasteMenu;
		if (secretsMode !== "off" && detectPastedSecretCandidates(pendingPaste.content).length > 0) {
			toast({ variant: "warning", title: t("secrets.title"), message: t("secrets.pasteFileWarning") });
		}
		setPasteMenu(null);
		// Capture tab AND session at click time: after the RPC resolves,
		// `setText` may belong to a different tab's draft (tab switch) or a
		// different session's draft (in-place session replace). Both success
		// and fallback paths are gated — a cross-session paste corrupts both.
		const origin = {
			tabId: runtimeTabId,
			sessionId: sessionRuntimeStore<SessionStore>(runtimeTabId, "session")?.getState().sessionId,
		};
		const snapshotStart = textareaRef.current?.selectionStart ?? text.length;
		const snapshotEnd = textareaRef.current?.selectionEnd ?? snapshotStart;
		const stillOrigin = () =>
			origin.tabId !== null &&
			runtimeTabIdRef.current === origin.tabId &&
			sessionRuntimeStore<SessionStore>(origin.tabId, "session")?.getState().sessionId === origin.sessionId;
		void (async () => {
			try {
				const response = await rpc.writeLocalPaste(pendingPaste.content);
				if (!stillOrigin()) return;
				if (!response.success) throw new Error(response.error);
				const data = response.data as { url?: string } | undefined;
				if (!data?.url) throw new Error("write_local_paste returned no URL");
				const el = textareaRef.current;
				const start = el && el.value === text ? (el.selectionStart ?? snapshotStart) : snapshotStart;
				const end = el && el.value === text ? (el.selectionEnd ?? snapshotEnd) : snapshotEnd;
				const insert = `${data.url} `;
				setText(currentText => `${currentText.slice(0, start)}${insert}${currentText.slice(end)}`);
				requestAnimationFrame(() => {
					if (!stillOrigin()) return;
					const target = textareaRef.current;
					if (!target) return;
					target.focus();
					const caret = start + insert.length;
					target.setSelectionRange(caret, caret);
				});
			} catch (cause) {
				// The RPC threw (transport/permission): without the origin gate the
				// inline fallback would splice clipboard content into whichever
				// composer is now foreground.
				if (!stillOrigin()) return;
				toast({
					variant: "error",
					title: t("input.paste.saveFailed"),
					message: describeError(cause),
				});
				insertPasteBlob(pendingPaste.content);
			}
		})();
	}, [insertPasteBlob, pasteMenu, text, t, setText, runtimeTabId, rpc, secretsMode]);

	const send = useComposerSubmit({
		text,
		images,
		sending,
		status,
		isStreaming,
		queuedMessageCount,
		commands,
		emojiAutocomplete,
		routeReady,
		setText,
		setImages,
		setMenu,
		setSending,
	});
	sendRef.current = (draft, options) => send(draft, "steer", options);

	// Mic dictation (stt.enabled): words appear while the user speaks and land at the
	// caret as each phrase ends. Like the TUI composer mic, sending waits until the
	// capture is over, unless stt.submitTrigger sends a spoken message itself.
	const dictation = useDictation({
		rpc,
		tabId: runtimeTabId,
		textareaRef,
		send: draft => send(draft),
		getDraft: () => sessionRuntimeStore<ComposerStore>(runtimeTabId, "composer")?.getState().draft ?? text,
		setDraft: value => setText(value),
	});
	const dictating = dictation.view !== null;
	const dictationPhase = dictation.view?.phase;

	/**
	 * Fullscreen editor dialog (TUI app.editor.external parity, GUI-native form).
	 * Opens with the EXPANDED draft (paste markers resolved). Reached by ⌃G and
	 * by the toolbar button — the chord is genuinely undiscoverable otherwise.
	 */
	const openDraftEditor = () => {
		useUiStore.getState().openComposerEditor(expandPasteMarkers(text));
	};

	const focusComposerRange = (start: number, end = start, originTabId = runtimeTabId, originSessionId = sessionId) => {
		requestAnimationFrame(() => {
			if (runtimeTabIdRef.current !== originTabId || sessionIdRef.current !== originSessionId) return;
			const target = textareaRef.current;
			if (!target) return;
			target.focus();
			target.setSelectionRange(start, end);
		});
	};

	const expandPaste = (start: number, selectContent = false) => {
		const marker = findPasteMarkers(text).find(candidate => candidate.start === start);
		if (!marker) return;
		const next = expandPasteMarker(text, start);
		setText(next);
		if (!referencedPasteIds(next).includes(marker.id)) dropPaste(marker.id);
		const end = marker.start + marker.blob.content.length;
		focusComposerRange(selectContent ? marker.start : end, end);
	};

	const editPaste = (start: number) => expandPaste(start, true);

	const removePaste = (start: number) => {
		const marker = findPasteMarkers(text).find(candidate => candidate.start === start);
		if (!marker) return;
		const next = removePasteMarker(text, start);
		setText(next);
		if (!referencedPasteIds(next).includes(marker.id)) dropPaste(marker.id);
		focusComposerRange(marker.start);
	};

	const expandAllPastes = () => {
		if (findPasteMarkers(text).length === 0) return;
		const next = expandPasteMarkers(text);
		dropReferencedPastes(text);
		setText(next);
		focusComposerRange(next.length);
	};

	/** Types the `/` trigger at the caret so the completion menu opens on every command. */
	const openCommandMenu = () => {
		const el = textareaRef.current;
		const needsSpace = text.length > 0 && !/\s$/.test(text);
		setText(`${text}${needsSpace ? " " : ""}/`);
		requestAnimationFrame(() => {
			el?.focus();
			const end = el?.value.length ?? 0;
			el?.setSelectionRange(end, end);
		});
	};

	const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		// IME composition (Chinese/Japanese/Korean input): while the candidate
		// window is open, Enter and friends belong to the IME — committing the
		// composition must never send the message.
		if (isImeKeyEvent(e)) return;
		if (e.key === "Backspace" && !e.altKey && !e.metaKey && !e.ctrlKey && !collabReadOnly) {
			const el = e.currentTarget;
			const end = el.selectionStart;
			const ref = insertedRef.current;
			if (ref && ref.draft === text && ref.sessionId === sessionId && ref.end === end && end === el.selectionEnd) {
				e.preventDefault();
				const start = ref.start;
				insertedRef.current = null;
				flushSync(() => setText(text.slice(0, start) + text.slice(end)));
				el.setSelectionRange(start, start);
				return;
			}
		}
		// Pending paste choice: Esc cancels the decision without inserting text.
		if (pasteMenu) {
			if (e.key === "Escape") {
				e.preventDefault();
				setPasteMenu(null);
			}
			return;
		}
		const tabPredictionRank = canCyclePrediction ? (acceptedRank + 1) % predictions.length : predictionRank;
		if (
			!menu &&
			tabPredictionRank !== undefined &&
			e.key === "Tab" &&
			!e.shiftKey &&
			!e.altKey &&
			!e.ctrlKey &&
			!e.metaKey
		) {
			e.preventDefault();
			acceptPrediction(tabPredictionRank);
			return;
		}
		if (
			!menu &&
			activeWordSuffix &&
			e.currentTarget.selectionStart === text.length &&
			e.currentTarget.selectionEnd === text.length &&
			(e.key === "Tab" || e.key === "ArrowRight") &&
			!e.shiftKey &&
			!e.altKey &&
			!e.ctrlKey &&
			!e.metaKey
		) {
			e.preventDefault();
			acceptWordPrediction();
			return;
		}
		if (!menu && activeWordSuffix && e.key === "Escape") {
			e.preventDefault();
			dismissWordPrediction();
			return;
		}
		if (menu?.source === "mention" && !isChat && (e.key === "ArrowRight" || e.key === "ArrowLeft") && e.altKey) {
			e.preventDefault();
			const namespace = /^@(\w+):/.exec(text.slice(menu.rangeStart, menu.rangeEnd))?.[1] ?? "";
			const foundIndex = MENTION_SCOPES.findIndex(([scope]) => scope === namespace);
			const index = foundIndex === -1 ? 0 : foundIndex;
			const [next] =
				MENTION_SCOPES[(index + (e.key === "ArrowRight" ? 1 : -1) + MENTION_SCOPES.length) % MENTION_SCOPES.length];
			switchMentionScope(next);
			return;
		}
		if (
			e.key === "Escape" &&
			(menu || mentionToken(e.currentTarget.value.slice(0, e.currentTarget.selectionStart)))
		) {
			if (dismissMenu() || menu) {
				e.preventDefault();
				return;
			}
		}
		if (menu && ["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
			dismissMenu();
			return;
		}
		if (menu) {
			const count = menu.items.length;
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				if (count) {
					const index = (menu.index + (e.key === "ArrowDown" ? 1 : -1) + count) % count;
					setMenu({ ...menu, index, keyboardSelection: menu.items[index].value });
				}
				return;
			}
			if (count > 0 && (e.key === "Tab" || e.key === "Enter")) {
				e.preventDefault();
				const item = menu.items[menu.index];
				if (item) insertCompletion(item);
				return;
			}
		}
		// ⌃R unless remapped or turned off: history search overlay (TUI `app.history.search`).
		const shortcuts = effectiveOverrides(useUiStore.getState().keymapOverrides, useUiStore.getState().keymapDisabled);
		if (!collabReadOnly && isComposerShortcut("composer.history", e, shortcuts)) {
			e.preventDefault();
			setHistorySearchOpen(open => !open);
			return;
		}
		// ⌃G unless remapped or turned off: fullscreen editor dialog.
		if (!collabReadOnly && isComposerShortcut("composer.editor", e, shortcuts)) {
			e.preventDefault();
			openDraftEditor();
			return;
		}
		// Up/Down prompt-history recall: Up from the first line cycles to older
		// entries, Down from the last line cycles back to the stashed draft.
		if (
			!collabReadOnly &&
			(e.key === "ArrowUp" || e.key === "ArrowDown") &&
			!e.ctrlKey &&
			!e.metaKey &&
			!e.altKey &&
			!e.shiftKey
		) {
			const el = textareaRef.current;
			if (el) {
				const caretStart = el.selectionStart ?? 0;
				const caretEnd = el.selectionEnd ?? caretStart;
				const history = useInputHistoryStore.getState();
				let recalled: string | undefined;
				if (e.key === "ArrowUp" && !text.slice(0, caretStart).includes("\n")) {
					recalled = history.prev(text, { cwd, owner: `${runtimeTabId}:${sessionId}` });
				} else if (e.key === "ArrowDown" && !text.slice(caretEnd).includes("\n")) {
					recalled = history.next({ cwd, owner: `${runtimeTabId}:${sessionId}` });
				}
				if (recalled !== undefined) {
					e.preventDefault();
					const recalledText = recalled;
					setText(recalledText);
					requestAnimationFrame(() => {
						el.focus();
						el.setSelectionRange(recalledText.length, recalledText.length);
					});
					return;
				}
			}
		}
		if (e.key === "Enter" && (isFollowUpSend(e) ? !e.shiftKey : e.shiftKey === shiftEnterToSend)) {
			e.preventDefault();
			// While dictating, Enter finishes the capture for review instead of sending; before
			// recording begins (or while finishing) there is nothing to finish yet.
			if (dictating) {
				if (dictationPhase === "recording") dictation.stop();
				return;
			}
			// Enter steers a running turn; ⌘Enter (⌃Enter off macOS) queues a follow-up
			// behind it (TUI app.message.followUp). Idle sessions start either way.
			send(undefined, isFollowUpSend(e) ? "followUp" : "steer");
		}
	};

	const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
		if (collabReadOnly) return;
		const incomingFiles = Array.from(e.clipboardData.files);
		const pastedImages = incomingFiles.filter(f => f.type.startsWith("image/"));
		const pastedAudios = incomingFiles.filter(f => isInlineAudio(f));
		if (pastedImages.length > 0 || pastedAudios.length > 0) {
			e.preventDefault();
			if (pastedImages.length > 0) {
				void Promise.allSettled(pastedImages.map(fileToImage)).then(results => {
					const pasted = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
					if (pasted.length > 0) setImages(prev => [...prev, ...pasted]);
					if (pasted.length < results.length) {
						toast({ variant: "warning", message: t("input.attachmentFailed") });
					}
				});
			}
			if (pastedAudios.length > 0) {
				void Promise.allSettled(pastedAudios.map(fileToAudio)).then(results => {
					const fulfilled = results.flatMap(result => (result.status === "fulfilled" ? [result.value] : []));
					const rejected = results.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
					const hadTooLargeFile = rejected.some(reason => reason instanceof AudioTooLargeError);
					const hadOtherError = rejected.some(reason => !(reason instanceof AudioTooLargeError));
					let exceededTotalLimit = false;
					if (fulfilled.length > 0) {
						setAudios(prev => {
							const staged = stageInlineAudios(prev, fulfilled);
							exceededTotalLimit = staged.exceededTotalLimit;
							return staged.added.length > 0 ? [...prev, ...staged.added] : prev;
						});
					}
					if (hadTooLargeFile || exceededTotalLimit) {
						const maxMb = Math.round(
							(exceededTotalLimit && !hadTooLargeFile ? MAX_TOTAL_INLINE_AUDIO_BYTES : MAX_INLINE_AUDIO_BYTES) /
								(1024 * 1024),
						);
						toast({ variant: "warning", message: t("input.audioTooLarge", { maxMb }) });
					}
					if (hadOtherError) toast({ variant: "warning", message: t("input.attachmentFailed") });
				});
			}
			return;
		}
		// Large TEXT paste (TUI editor.ts:1996-2044 parity): sanitize, then collapse
		// to a `[Paste #N]` marker past the marker threshold; past the (separate,
		// line-count-only) menu threshold, offer the inline/wrapped choice first.
		const pasted = e.clipboardData.getData("text/plain");
		if (!pasted) return;
		const content = pasted
			.replace(/\r\n?/g, "\n")
			.normalize("NFC")
			.replace(/\t/g, "   ")
			.replace(/[\x00-\x08\x0B-\x1F]/g, "");
		const lineCount = content.split("\n").length;
		if (shouldOfferPasteMenu(lineCount, pasteMenuThreshold)) {
			e.preventDefault();
			setPasteMenu({ content, lineCount });
			return;
		}
		enqueueSecretCandidates(content);
		if (!collapseLargePastes || !isMarkerSized(content)) return; // verbatim paste: default textarea behavior
		e.preventDefault();
		insertPasteBlob(content);
	};

	const hasDraft = text.trim().length > 0 || images.length > 0 || audios.length > 0 || attachedFiles.length > 0;
	/** Holding the follow-up modifier over a running turn turns the next send into a follow-up. */
	const followUpHeld = useFollowUpModifierHeld(isStreaming && hasDraft);

	return (
		<div className="omp-composer-region relative shrink-0 bg-transparent pb-1">
			<div className="omp-composer-shell relative w-full">
				{pasteMenu && (
					<div
						ref={pasteMenuRef}
						role="dialog"
						aria-label={t("input.paste.title", { lines: pasteMenu.lineCount, chars: pasteMenu.content.length })}
						className={`omp-pop-in absolute bottom-full left-0 right-0 ${COLUMN_SLIDEUP_Z} mb-2 rounded-xl border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] p-3 shadow-[var(--omp-shadow-lg)]`}
					>
						<div className="flex items-baseline justify-between gap-3">
							<span className="text-omp-md font-medium text-[var(--omp-text)]">
								{t("input.paste.title", { lines: pasteMenu.lineCount, chars: pasteMenu.content.length })}
							</span>
							<span className="shrink-0 text-omp-sm text-[var(--omp-dim)]">{t("input.paste.hint")}</span>
						</div>
						<pre className="mt-2 max-h-32 overflow-hidden rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-code-bg)] px-2.5 py-2 font-mono text-omp-sm leading-[1.5] whitespace-pre-wrap break-all text-[var(--omp-muted)]">
							{(() => {
								const lines = pasteMenu.content.split("\n");
								if (lines.length <= 6) return pasteMenu.content;
								const head = lines.slice(0, 3).join("\n");
								const tail = lines.slice(-2).join("\n");
								return `${head}\n${t("input.paste.moreLines", { count: lines.length - 5 })}\n${tail}`;
							})()}
						</pre>
						<div className="mt-2.5 flex gap-2">
							<button
								type="button"
								onClick={choosePasteInline}
								className="omp-pressable rounded-lg bg-[var(--omp-btn-primary-bg)] px-3 py-1.5 text-omp-md font-medium text-[var(--omp-btn-primary-text)] hover:brightness-110"
							>
								{t("input.paste.inline")}
							</button>
							<button
								type="button"
								onClick={choosePasteWrapped}
								className="omp-pressable rounded-lg border border-[var(--omp-border)] px-3 py-1.5 text-omp-md font-medium text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								{t("input.paste.wrap")}
							</button>
							<button
								type="button"
								onClick={choosePasteSaveFile}
								className="omp-pressable rounded-lg border border-[var(--omp-border)] px-3 py-1.5 text-omp-md font-medium text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								{t("input.paste.saveFile")}
							</button>
							<button
								type="button"
								onClick={() => setPasteMenu(null)}
								className="omp-pressable rounded-lg border border-[var(--omp-border)] px-3 py-1.5 text-omp-md font-medium text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								{t("input.paste.cancel")}
							</button>
						</div>
					</div>
				)}

				{scheduledPrompts.length > 0 && (
					<div className="omp-schedule-strip" role="region" aria-label={t("schedule.title")}>
						{scheduledPrompts.length > 1 && (
							<div className="omp-schedule-strip-row justify-between text-[var(--omp-dim)]">
								<span className="flex items-center gap-1.5 font-medium">
									<Clock aria-hidden size={12} className="shrink-0 text-[var(--omp-accent)]" />
									{t("schedule.stripCount", { count: scheduledPrompts.length })}
								</span>
								{!collabReadOnly && (
									<button
										type="button"
										disabled={cancellingScheduleId !== null || !routeReady}
										onClick={() => void cancelScheduled("all")}
										className="omp-pressable shrink-0 rounded px-1.5 py-0.5 text-omp-xs font-medium text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-error)] disabled:opacity-40"
									>
										{t("schedule.cancelAll")}
									</button>
								)}
							</div>
						)}
						{scheduledPrompts.map(prompt => (
							<div key={prompt.id} className="omp-schedule-strip-row">
								<Clock aria-hidden size={12} className="shrink-0 text-[var(--omp-accent)]" />
								<span className="min-w-0 flex-1 truncate text-[var(--omp-text)]" title={prompt.text}>
									{prompt.text}
								</span>
								<span
									className="shrink-0 tabular-nums text-omp-xs text-[var(--omp-dim)]"
									title={t("schedule.dueAt", { time: formatClock(prompt.dueAt) })}
								>
									{t("schedule.dueAt", { time: formatClock(prompt.dueAt) })} ·{" "}
									{formatScheduleCountdown(prompt.dueAt)}
								</span>
								{!collabReadOnly && (
									<button
										type="button"
										disabled={cancellingScheduleId !== null || !routeReady}
										onClick={() => void cancelScheduled(prompt.id)}
										className="omp-pressable shrink-0 rounded px-1.5 py-0.5 text-omp-xs font-medium text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-error)] disabled:opacity-40"
									>
										{t("schedule.cancel")}
									</button>
								)}
							</div>
						))}
					</div>
				)}

				{activePastedSecret && !collabReadOnly && (
					<div
						role="status"
						data-secret-paste-banner
						className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/40 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xs"
					>
						<div className="flex min-w-0 items-center gap-1.5 text-(--omp-text-secondary)">
							<Lock size={12} aria-hidden className="shrink-0 text-(--omp-warning)" />
							<span className="truncate font-medium text-(--omp-text)">
								{t("secrets.pasteDetected", {
									label: activePastedSecret.labelKey
										? t(activePastedSecret.labelKey)
										: activePastedSecret.label,
									preview: maskSecretPreview(activePastedSecret.value),
								})}
								{pastedSecrets && pastedSecrets.queue.length > 1 ? ` (+${pastedSecrets.queue.length - 1})` : ""}
							</span>
						</div>
						<div className="flex flex-wrap items-center gap-1">
							<button
								type="button"
								disabled={hidingSecret || status !== "ready"}
								onClick={() => void hidePastedSecret(true)}
								className="omp-pressable inline-flex items-center gap-1 rounded-md border border-(--omp-border-muted) bg-(--omp-bg-elevated) px-2 py-0.5 font-medium text-(--omp-text) hover:border-(--omp-accent) hover:text-(--omp-accent) disabled:opacity-40"
							>
								<Lock size={11} aria-hidden />
								{t("secrets.hideForSession")}
							</button>
							<button
								type="button"
								disabled={hidingSecret || status !== "ready"}
								onClick={() => void hidePastedSecret(false)}
								title={t("secrets.saveAsNamed", { ref: `@s:${activePastedSecret.suggestedName}` })}
								className="omp-pressable inline-flex max-w-[220px] items-center gap-1 rounded-md border border-(--omp-accent)/40 bg-(--omp-bg-elevated) px-2 py-0.5 font-medium text-(--omp-accent) hover:border-(--omp-accent) disabled:opacity-40"
							>
								<KeyRound size={11} aria-hidden className="shrink-0" />
								<span className="truncate">
									{t("secrets.saveAsNamed", { ref: `@s:${activePastedSecret.suggestedName}` })}
								</span>
							</button>
							<button
								type="button"
								disabled={hidingSecret}
								onClick={dismissActiveSecret}
								aria-label={t("secrets.keepPlain")}
								title={t("secrets.keepPlain")}
								className="omp-pressable rounded p-0.5 text-(--omp-dim) hover:text-(--omp-text)"
							>
								<X size={12} />
							</button>
						</div>
					</div>
				)}

				{/* Anchoring context for completion/history overlays and floating mode badges:
				    they sit directly on the input box instead of colliding with banners above. */}
				<div className="relative">
					{queueBody !== undefined && (
						<div
							className="absolute -top-2 right-5 z-10 flex items-center gap-1.5 rounded-full border border-(--omp-warning) px-2 py-0.5 text-omp-xs font-semibold text-(--omp-warning)"
							style={{ backgroundColor: "var(--omp-bg-primary)" }}
							title={t("input.queue.title")}
						>
							➤ {t("input.queue.badge")}
						</div>
					)}
					{composerMode && modeColor && (
						<div
							className="absolute -top-2 left-5 z-10 flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-omp-xs font-semibold"
							style={{ borderColor: modeColor, color: modeColor, backgroundColor: "var(--omp-bg-primary)" }}
							title={
								composerMode.mode === "btw" ? t("cmd.btw.desc") : t(`input.mode.${composerMode.mode}.title`)
							}
						>
							<span className="font-mono text-omp-sm leading-none">
								{{ bash: "!", python: "$", btw: "?" }[composerMode.mode]}
							</span>
							{composerMode.mode === "btw" ? t("btw.title") : composerMode.mode}
						</div>
					)}
					{menu && (
						<div
							ref={menuListRef}
							data-completion-menu
							className={`absolute bottom-full left-0 ${COLUMN_SLIDEUP_Z} mb-2 max-h-[60vh] w-[420px] max-w-full overflow-y-auto rounded-xl border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] p-1 shadow-[var(--omp-shadow-lg)]`}
						>
							{menu.source === "mention" && !isChat && (
								<div className="flex flex-wrap gap-1 border-b border-(--omp-border) pb-1">
									{MENTION_SCOPES.map(([scope, key]) => (
										<button
											key={key}
											type="button"
											aria-pressed={(() => {
												const activeToken = text.slice(menu.rangeStart, menu.rangeEnd);
												if (scope) return activeToken.startsWith(`@${scope}:`);
												return !MENTION_SCOPES.some(
													([other]) => other !== "" && activeToken.startsWith(`@${other}:`),
												);
											})()}
											className="rounded px-2 py-1 text-omp-xs text-(--omp-muted) aria-pressed:bg-(--omp-selected-bg)"
											onMouseDown={event => event.preventDefault()}
											onClick={() => switchMentionScope(scope)}
										>
											{key.includes(".") ? t(key) : key}
										</button>
									))}
								</div>
							)}
							{menu.source === "mention" && menu.items.length === 0 && (
								<div className="px-3 py-2.5 text-omp-sm text-(--omp-dim)">{t("input.mentionEmpty")}</div>
							)}
							{menu.items.map((item, index) => (
								<Fragment key={`${menu.source}:${item.group ?? ""}:${item.value}`}>
									{menu.source === "command" && item.group && item.group !== menu.items[index - 1]?.group && (
										<div className="px-3 pt-2.5 pb-1 text-omp-xs font-medium text-(--omp-dim)">
											{t(`input.commandGroup.${item.group}`)}
										</div>
									)}
									<button
										data-menu-active={index === menu.index}
										type="button"
										onMouseDown={event => {
											event.preventDefault();
											insertCompletion(item);
										}}
										className={cx(
											"flex w-full items-baseline gap-3 rounded-lg px-3 py-2.5 text-left",
											index === menu.index ? "bg-[var(--omp-selected-bg)]" : "",
										)}
									>
										<span className="font-mono text-omp-lg font-medium text-[var(--omp-accent)]">
											{item.label}
										</span>
										{item.description && (
											<span className="truncate text-omp-md text-[var(--omp-muted)]">
												{item.description}
											</span>
										)}
										{item.hint && (
											<span className="ml-auto shrink-0 font-mono text-omp-xs text-[var(--omp-dim)]">
												{item.hint}
											</span>
										)}
									</button>
								</Fragment>
							))}
						</div>
					)}

					{historySearchOpen && (
						<HistorySearchOverlay
							cwd={cwd}
							onSelect={prompt => {
								setHistorySearchOpen(false);
								setText(prompt);
								requestAnimationFrame(() => {
									const el = textareaRef.current;
									if (!el) return;
									el.focus();
									el.setSelectionRange(prompt.length, prompt.length);
								});
							}}
							onClose={() => {
								setHistorySearchOpen(false);
								requestAnimationFrame(() => textareaRef.current?.focus());
							}}
						/>
					)}
					<div
						className={cx("omp-composer-box overflow-hidden", sessionDropActive && "ring-2 ring-(--omp-accent)")}
						data-working={isStreaming}
						data-session-drop={sessionDropActive || undefined}
						style={modeColor ? { borderColor: modeColor } : undefined}
						onDragOver={(event: DragEvent<HTMLDivElement>) => {
							if (collabReadOnly || !hasSessionReferenceDrag(event)) return;
							event.preventDefault();
							event.stopPropagation();
							event.dataTransfer.dropEffect = "copy";
							if (!sessionDropActive) setSessionDropActive(true);
						}}
						onDragLeave={(event: DragEvent<HTMLDivElement>) => {
							if (!sessionDropActive) return;
							const related = event.relatedTarget as Node | null;
							if (related && event.currentTarget.contains(related)) return;
							setSessionDropActive(false);
						}}
						onDrop={(event: DragEvent<HTMLDivElement>) => {
							setSessionDropActive(false);
							if (collabReadOnly) return;
							const droppedSessionId = readSessionReferenceDrag(event);
							if (!droppedSessionId) return;
							event.preventDefault();
							event.stopPropagation();
							const refToken = sessionReferenceUrl(droppedSessionId);
							setText(current => `${current}${current && !/\s$/.test(current) ? " " : ""}${refToken} `);
							requestAnimationFrame(() => textareaRef.current?.focus());
						}}
					>
						<div className="relative px-3.5 pt-2">
							{submissionUncertain && (
								<div
									role="alert"
									className="mb-2 flex flex-wrap items-center gap-2 rounded border border-(--omp-warning) p-2 text-omp-sm text-(--omp-warning)"
								>
									<p className="min-w-0 flex-1">{t("input.deliveryUnknown")}</p>
									<button
										type="button"
										className="rounded border border-(--omp-border-muted) px-2 py-1"
										onClick={() => setSubmissionUncertain(false)}
									>
										{t("input.allowResend")}
									</button>
								</div>
							)}
							{(images.length > 0 || audios.length > 0 || attachedFiles.length > 0) && (
								<div className="mb-3 flex flex-wrap items-start gap-2" data-composer-attachments>
									{images.map((image, index) => (
										<div key={index} className="group relative max-w-full shrink-0">
											<ZoomableImage
												src={image.preview}
												alt={t("input.attachmentAlt", { index: index + 1 })}
												decoding="async"
												onOpenInPanel={() =>
													useUiStore
														.getState()
														.openImagePreview(
															`data:${image.content.mimeType};base64,${image.content.data}`,
															t("chat.attachedImage"),
														)
												}
												className="h-[6.25rem] w-28 max-w-full rounded-lg border border-(--omp-border-muted) object-cover"
											/>
											{!collabReadOnly && (
												<button
													type="button"
													aria-label={t("parity.annotate")}
													title={t("parity.annotate")}
													className="absolute bottom-1 right-1 grid size-6 place-items-center rounded bg-(--omp-bg-elevated)"
													onClick={() => setAnnotating(image)}
												>
													<SquarePen size={13} />
												</button>
											)}
											<button
												type="button"
												disabled={collabReadOnly}
												title={t("input.removeAttachment")}
												onClick={() =>
													setImages(previous => previous.filter((_, itemIndex) => itemIndex !== index))
												}
												className="absolute top-1 right-1 grid size-5 place-items-center rounded-full border border-(--omp-border-muted) bg-(--omp-bg-elevated) text-(--omp-muted) hover:text-(--omp-text)"
											>
												<X size={11} />
											</button>
										</div>
									))}
									{audios.map((audio, index) => (
										<ComposerAudioCard
											key={`${audio.name}-${index}`}
											audio={audio}
											disabled={collabReadOnly}
											onRemove={() =>
												setAudios(previous => previous.filter((_, itemIndex) => itemIndex !== index))
											}
										/>
									))}
									{attachedFiles.map(file => (
										<FileAttachmentCard
											key={composerFileKey(file)}
											name={file.name}
											path={file.path ?? splitAttachmentMentions(file.mention).paths[0] ?? file.name}
											onRemove={() => removeFile(composerFileKey(file))}
											removeDisabled={collabReadOnly}
										/>
									))}
								</div>
							)}
							<ComposerPasteChips
								draft={text}
								readOnly={collabReadOnly}
								onExpand={start => expandPaste(start)}
								onEdit={editPaste}
								onRemove={removePaste}
								onExpandAll={expandAllPastes}
							/>
							{pendingColdCompaction && (
								<div className="mb-1.5 flex flex-wrap items-center gap-1.5">
									<div
										title={
											[
												pendingColdCompaction.reason,
												pendingColdCompaction.targetTokens
													? t("compaction.pendingTargetTokens", {
															tokens: pendingColdCompaction.targetTokens.toLocaleString(),
														})
													: undefined,
											]
												.filter(Boolean)
												.join(" · ") || undefined
										}
										className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--omp-warning)_35%,transparent)] bg-[var(--omp-warning-dim)] px-2 py-0.5 text-omp-xs text-[var(--omp-warning)]"
									>
										<Archive size={11} aria-hidden className="shrink-0" />
										<span className="truncate">
											{t("compaction.pendingChip", { method: pendingColdCompaction.method })}
										</span>
										{!collabReadOnly && (
											<button
												type="button"
												disabled={cancellingCompaction}
												aria-label={t("compaction.cancelPending")}
												title={t("compaction.cancelPending")}
												onClick={() => {
													if (cancellingCompaction) return;
													setCancellingCompaction(true);
													void rpc
														.cancelPendingColdCompaction()
														.then(res => {
															if (!res.success) {
																toast({ variant: "error", message: describeError(res.error) });
																return;
															}
															const targetStore = runtime
																? (sessionRuntimeStore<SessionStore>(runtime.tabId, "session") ??
																	useSessionStore)
																: useSessionStore;
															targetStore.setState({ pendingColdCompaction: null });
															const cancelled = (res.data as { cancelled?: boolean } | undefined)
																?.cancelled;
															if (cancelled) {
																toast({ variant: "info", message: t("compaction.cancelledToast") });
															}
														})
														.catch(cause => {
															toast({ variant: "error", message: describeError(cause) });
														})
														.finally(() => setCancellingCompaction(false));
												}}
												className="ml-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded hover:bg-[var(--omp-selected-bg)] disabled:opacity-50"
											>
												<X size={10} />
											</button>
										)}
									</div>
								</div>
							)}
							<div
								className="relative isolate"
								style={
									{
										"--composer-font-scale": composerFontScale / 100,
										"--composer-rows": composerRows,
									} as CSSProperties
								}
							>
								<textarea
									readOnly={collabReadOnly}
									ref={textareaRef}
									autoCapitalize="sentences"
									autoCorrect="on"
									spellCheck
									value={text}
									onChange={event => {
										insertedRef.current = null;
										acceptedPrediction.current = null;
										useInputHistoryStore.getState().resetNav();
										const value = event.target.value;
										setCaretAtEnd(
											event.target.selectionStart === value.length &&
												event.target.selectionEnd === value.length,
										);
										// TUI parity (custom-editor.ts:1001-1007): the moment the buffer
										// becomes exactly the queue prefix, a newline starts the list body.
										if (value === "->" || value === "=>") {
											setText(`${value}\n`);
											return;
										}
										setText(value);
										// Emoji inline replace (TUI parity): `:name:` fires on the closing
										// colon, emoticons fire on a trailing space/tab/newline.
										if (emojiAutocomplete) {
											const caret = event.target.selectionStart ?? value.length;
											const before = value.slice(0, caret);
											const originTabId = runtimeTabId;
											const originSessionId = sessionId;
											void tryEmojiInlineReplace(before)
												.then(hit => {
													if (!hit) return;
													if (
														runtimeTabIdRef.current !== originTabId ||
														sessionIdRef.current !== originSessionId
													)
														return;
													const el = textareaRef.current;
													if (!el) return;
													// Stale-check: the user typed on meanwhile.
													const currentBefore = el.value.slice(0, el.selectionStart ?? el.value.length);
													if (currentBefore !== before) return;
													const nextText =
														before.slice(0, before.length - hit.replaceLen) +
														hit.insert +
														el.value.slice(before.length);
													setText(nextText);
													requestAnimationFrame(() => {
														const target = textareaRef.current;
														if (!target) return;
														const nextCaret = before.length - hit.replaceLen + hit.insert.length;
														target.setSelectionRange(nextCaret, nextCaret);
													});
												})
												.catch(() => {});
										}
									}}
									onCompositionStart={() => setIsComposing(true)}
									onCompositionEnd={event => {
										setIsComposing(false);
										const el = event.currentTarget;
										setCaretAtEnd(
											el.selectionStart === el.value.length && el.selectionEnd === el.value.length,
										);
									}}
									onSelect={event => {
										const el = event.currentTarget;
										setCaretAtEnd(
											el.selectionStart === el.value.length && el.selectionEnd === el.value.length,
										);
									}}
									onKeyDown={handleKeyDown}
									onClick={event => {
										dismissMenu();
										const el = event.currentTarget;
										setCaretAtEnd(
											el.selectionStart === el.value.length && el.selectionEnd === el.value.length,
										);
									}}
									onPaste={handlePaste}
									rows={1}
									placeholder={
										prediction
											? prediction
											: status !== "ready"
												? t("input.placeholder.connecting")
												: isStreaming
													? steeringTarget === "aside" && !collabGuest
														? t("input.placeholder.streamingAside", { chord: FOLLOW_UP_CHORD })
														: t("input.placeholder.streaming", { chord: FOLLOW_UP_CHORD })
													: isChat
														? t("input.placeholder.chat")
														: t("input.placeholder.idle")
									}
									aria-description={prediction ? t("input.prediction.hint") : undefined}
									className={cx(
										"omp-composer-text block max-h-[40cqh] w-full resize-none bg-transparent text-[var(--omp-text)] outline-none [field-sizing:content] placeholder-shown:h-[1lh] placeholder-shown:overflow-hidden placeholder:truncate placeholder:text-[var(--omp-dim)]",
										prediction && "placeholder:opacity-0",
									)}
								/>
								{!isComposing && (
									<ComposerSyntaxHighlight
										text={text}
										commands={commands}
										magicKeywords={magicKeywords}
										textareaRef={textareaRef}
									/>
								)}
								{prediction && (
									<div className="omp-composer-prediction pointer-events-none absolute inset-x-0 top-0 flex h-[1lh] select-none items-center gap-1.5 leading-[1.5] text-(--omp-dim)">
										<span aria-hidden="true" className="truncate whitespace-pre">
											<span className="invisible">{text}</span>
											{prediction.slice(text.length)}
										</span>
										<button
											ref={suggestionButtonRef}
											aria-label={
												matchingPredictions.length > 1
													? t("parity.suggestions")
													: t("parity.insertSuggestion", { suggestion: prediction })
											}
											aria-haspopup={matchingPredictions.length > 1 ? "menu" : undefined}
											aria-expanded={matchingPredictions.length > 1 ? predictionMenu !== null : undefined}
											className="omp-pressable pointer-events-auto flex shrink-0 items-center gap-0.5 rounded hover:bg-(--omp-selected-bg)"
											type="button"
											onClick={event => {
												if (matchingPredictions.length === 1 && predictionRank !== undefined) {
													acceptPrediction(predictionRank);
													return;
												}
												if (predictionMenu) {
													setSuggestionPopup(null);
													return;
												}
												const rect = event.currentTarget.getBoundingClientRect();
												setSuggestionPopup({
													anchor: { x: rect.left, y: rect.top },
													choices: predictions,
													draft: text,
												});
											}}
										>
											<Kbd className="leading-none">⇥ Tab</Kbd>
											{matchingPredictions.length > 1 && <ChevronDown size={11} />}
										</button>
									</div>
								)}
								{!prediction && activeWordSuffix && (
									<div
										data-word-prediction=""
										className="omp-composer-prediction pointer-events-none absolute inset-x-0 top-0 flex h-[1lh] select-none items-center gap-1.5 leading-[1.5] text-(--omp-dim)"
									>
										<span aria-hidden="true" className="truncate whitespace-pre">
											<span className="invisible">{text}</span>
											{activeWordSuffix}
										</span>
										<Kbd className="leading-none">⇥ Tab</Kbd>
									</div>
								)}
								{predictionMenu && prediction && (
									<ContextMenu
										{...predictionMenu}
										placement="above"
										trigger={suggestionButtonRef.current}
										onClose={() => setSuggestionPopup(null)}
										items={matchingPredictions.map(rank => ({
											id: String(rank),
											label: predictions[rank],
											onSelect: () => acceptPrediction(rank),
										}))}
									/>
								)}
								{annotating && images.includes(annotating) && !collabReadOnly && (
									<AttachmentAnnotator
										key={annotating.preview.slice(-24)}
										image={annotating}
										onClose={() => setAnnotating(null)}
										onSave={replacement => {
											setImages(current => current.map(item => (item === annotating ? replacement : item)));
											setAnnotating(null);
										}}
									/>
								)}
							</div>
						</div>

						{dictation.view && (
							<DictationStrip view={dictation.view} onDone={dictation.stop} onCancel={dictation.cancel} />
						)}

						{argHint && (
							<div className="px-3.5 pb-1 font-mono text-omp-sm text-[var(--omp-dim)]">💡 {argHint}</div>
						)}

						<div
							ref={composerToolbarRef}
							aria-busy={!routeReady}
							className="omp-composer-toolbar flex h-9 min-w-0 items-center gap-1 px-2 pb-1"
							inert={!routeReady}
						>
							{/* Left: what goes into the message and how the run is configured.
							    It is the only side that ever gives up room. */}
							<div className="omp-composer-controls flex min-w-0 flex-1 items-center gap-0.5">
								<button
									ref={addMenuTriggerRef}
									type="button"
									disabled={collabReadOnly}
									aria-label={t("input.add")}
									aria-haspopup="menu"
									aria-expanded={addMenu !== null}
									title={t("input.add")}
									onClick={event => {
										if (addMenu) {
											setAddMenu(null);
											return;
										}
										const rect = event.currentTarget.getBoundingClientRect();
										setAddMenu({
											x: Number.isFinite(rect.left) ? rect.left : 8,
											y: Number.isFinite(rect.top) ? rect.top - 4 : 8,
										});
									}}
									className={cx(
										"omp-pressable flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
										addMenu && "bg-[var(--omp-selected-bg)] text-[var(--omp-text)]",
									)}
								>
									<Plus size={17} />
								</button>
								<input
									ref={fileInputRef}
									type="file"
									multiple
									className="hidden"
									onChange={event => {
										attachFiles(Array.from(event.target.files ?? []));
										event.target.value = "";
									}}
								/>
								{addMenu && (
									<ContextMenu
										x={addMenu.x}
										y={addMenu.y}
										placement="above"
										trigger={addMenuTriggerRef.current}
										onClose={() => setAddMenu(null)}
										items={[
											{
												id: "composer-attach",
												label: t("input.attach"),
												icon: Paperclip,
												onSelect: () => {
													setAddMenu(null);
													fileInputRef.current?.click();
												},
											},
											{
												id: "composer-commands",
												label: t("input.commands"),
												hint: "/",
												onSelect: () => {
													setAddMenu(null);
													openCommandMenu();
												},
											},
											{
												id: "composer-editor",
												label: t("editor.title"),
												icon: SquarePen,
												hint: (() => {
													const entry = shortcutEntry("composer.editor");
													const eff = effectiveOverrides(
														useUiStore.getState().keymapOverrides,
														useUiStore.getState().keymapDisabled,
													);
													const chord = entry ? actionChords(entry, eff)[0] : "⌃G";
													return chord ? formatChordDisplay(chord) : undefined;
												})(),
												onSelect: () => {
													setAddMenu(null);
													openDraftEditor();
												},
											},
											{
												id: "composer-history",
												label: t("input.history.title"),
												icon: History,
												hint: (() => {
													const entry = shortcutEntry("composer.history");
													const eff = effectiveOverrides(
														useUiStore.getState().keymapOverrides,
														useUiStore.getState().keymapDisabled,
													);
													const chord = entry ? actionChords(entry, eff)[0] : "⌃R";
													return chord ? formatChordDisplay(chord) : undefined;
												})(),
												onSelect: () => {
													setAddMenu(null);
													setHistorySearchOpen(true);
												},
											},
											{
												id: "composer-tools",
												label: t("toolsHub.title"),
												icon: Wrench,
												onSelect: () => {
													setAddMenu(null);
													useUiStore.getState().openTools();
												},
											},
										]}
									/>
								)}

								{(sttEnabled || dictating) && (
									<button
										type="button"
										onClick={dictation.toggle}
										disabled={
											dictationPhase === "transcribing" || (!dictating && (collabReadOnly || !routeReady))
										}
										aria-pressed={dictating}
										title={
											dictationPhase === "recording"
												? t("voice.mic.stop")
												: dictationPhase === "transcribing"
													? t("voice.dictation.finishing")
													: dictating
														? t("voice.mic.cancelStart")
														: t("voice.mic.start")
										}
										aria-label={dictating ? t("voice.mic.stop") : t("voice.mic.start")}
										className={cx(
											"omp-pressable flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
											dictationPhase === "recording"
												? "bg-[var(--omp-error-dim)] text-[var(--omp-error)]"
												: dictating
													? "bg-[var(--omp-selected-bg)] text-[var(--omp-text)]"
													: "text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
										)}
									>
										{dictationPhase === "recording" ? (
											<Square size={12} fill="currentColor" />
										) : dictating ? (
											<Loader2 size={15} className="animate-spin" />
										) : (
											<Mic size={16} />
										)}
									</button>
								)}

								<ComposerRunControls
									collabReadOnly={collabReadOnly}
									compactRunSettings={compactRunSettings}
									isChat={isChat}
									isCompacting={isCompacting}
									isStreaming={isStreaming}
									modelId={model?.id ?? null}
									modelPickerOpen={modelPickerOpen}
									routeReady={routeReady}
									runSettingsActive={runSettingsActive}
									runSettingsClosing={runSettingsClosing}
									runSettingsMenuRef={runSettingsMenuRef}
									runSettingsMounted={runSettingsMounted}
									runSettingsOpen={runSettingsOpen}
									runSettingsPos={runSettingsPos}
									runSettingsTriggerRef={runSettingsTriggerRef}
									runtimeTabId={runtimeTabId}
									setRunSettingsOpen={setRunSettingsOpen}
									status={status}
								/>
							</div>

							{/* Right: the send cluster. It never shrinks or wraps — at any
							    width the primary action stays where the hand expects it. */}
							<div className="omp-composer-send-cluster flex shrink-0 items-center gap-1.5">
								{queueSplitCount > 1 && (
									<span className="shrink-0 rounded-full border border-[var(--omp-warning)] px-2 py-0.5 text-omp-xs font-medium text-[var(--omp-warning)]">
										{t("input.queue.split", { count: queueSplitCount })}
									</span>
								)}

								{collabReadOnly && (
									<span role="status" className="truncate text-omp-sm text-(--omp-warning)">
										{t("collab.readOnlyInput")}
									</span>
								)}

								{followUpHeld && (
									<span
										role="status"
										className="omp-fade-in flex h-7 shrink-0 items-center gap-1 rounded-full border border-[var(--omp-accent)] px-2.5 text-omp-sm font-medium text-[var(--omp-accent)]"
									>
										<ListEnd aria-hidden size={13} />
										{t("input.followUpHint")}
									</span>
								)}
								{isStreaming && !collabReadOnly && !collabGuest && !followUpHeld && (
									<button
										type="button"
										disabled={!routeReady || status !== "ready"}
										aria-pressed={steeringTarget === "aside"}
										data-steering-target-pill={steeringTarget}
										title={t("input.steeringTarget.toggleHint")}
										onClick={() => {
											const seq = ++steeringTargetSeqRef.current;
											const settingsStore =
												(runtimeTabId
													? sessionRuntimeStore<SettingsStore>(runtimeTabId, "settings")
													: null) ?? useSettingsStore;
											const current = settingsStore.getState().steeringTarget;
											if (steeringTargetBaselineRef.current === null) {
												steeringTargetBaselineRef.current = current;
											}
											const next = current === "aside" ? "steer" : "aside";
											settingsStore.getState().update({ steeringTarget: next });
											void rpc
												.setSetting("steeringTarget", next, "runtime")
												.then(res => {
													if (steeringTargetSeqRef.current !== seq) return;
													const baseline = steeringTargetBaselineRef.current ?? current;
													steeringTargetBaselineRef.current = null;
													if (!res.success) {
														settingsStore.getState().update({ steeringTarget: baseline });
														toast({
															variant: "error",
															title: t("settings.saveFailed"),
															message: res.error,
														});
													}
												})
												.catch(cause => {
													if (steeringTargetSeqRef.current !== seq) return;
													const baseline = steeringTargetBaselineRef.current ?? current;
													steeringTargetBaselineRef.current = null;
													settingsStore.getState().update({ steeringTarget: baseline });
													toast({
														variant: "error",
														title: t("settings.saveFailed"),
														message: describeError(cause),
													});
												});
										}}
										className={cx(
											"omp-pressable omp-fade-in flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-omp-xs font-medium disabled:opacity-40",
											steeringTarget === "aside"
												? "border-(--omp-border-accent) bg-(--omp-accent-dim) text-(--omp-accent)"
												: "border-(--omp-border-muted) text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)",
										)}
									>
										{steeringTarget === "aside" ? (
											<MessagesSquare aria-hidden size={12} />
										) : (
											<CornerDownRight aria-hidden size={12} />
										)}
										<span>
											{steeringTarget === "aside" ? t("input.aside.label") : t("input.steer.label")}
										</span>
									</button>
								)}
								{!collabReadOnly && (
									<>
										<button
											ref={scheduleTriggerRef}
											type="button"
											disabled={!routeReady || status !== "ready" || dictating}
											aria-haspopup="dialog"
											aria-expanded={scheduleOpen}
											aria-label={t("schedule.button")}
											title={t("schedule.button")}
											onClick={() => setScheduleOpen(open => !open)}
											className={cx(
												"omp-pressable flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] disabled:opacity-40",
												(scheduleOpen || scheduledPrompts.length > 0) && "text-[var(--omp-accent)]",
											)}
										>
											<Clock size={15} />
										</button>
										{scheduleMounted &&
											schedulePos &&
											createPortal(
												<div
													ref={schedulePopoverRef}
													role="dialog"
													aria-label={t("schedule.title")}
													aria-hidden={scheduleClosing || undefined}
													inert={scheduleClosing}
													style={{
														left: schedulePos.left,
														width: schedulePos.width,
														top: schedulePos.top,
														bottom: schedulePos.bottom,
													}}
													className={cx(
														"omp-schedule-popover fixed z-[100]",
														scheduleClosing ? "omp-scale-out pointer-events-none" : "omp-pop-in",
													)}
												>
													<div className="flex items-center justify-between gap-2">
														<span className="flex items-center gap-1.5 text-omp-sm font-semibold text-[var(--omp-text)]">
															<Clock aria-hidden size={13} className="text-[var(--omp-accent)]" />
															{t("schedule.title")}
														</span>
														<button
															type="button"
															aria-label={t("common.cancel")}
															onClick={() => setScheduleOpen(false)}
															className="omp-pressable flex h-6 w-6 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
														>
															<X size={13} />
														</button>
													</div>
													<div className="omp-schedule-presets">
														{(
															[
																{ when: "5m", key: "schedule.preset5m" },
																{ when: "15m", key: "schedule.preset15m" },
																{ when: "1h", key: "schedule.preset1h" },
																{ when: "reset", key: "schedule.presetReset" },
															] as const
														).map(preset => (
															<button
																key={preset.when}
																type="button"
																disabled={scheduleSubmitting}
																onClick={() => void submitSchedule(preset.when)}
																className="omp-pressable truncate rounded-lg border border-[var(--omp-border-muted)] px-2.5 py-1.5 text-left text-omp-xs font-medium text-[var(--omp-text)] hover:border-[var(--omp-border)] hover:bg-[var(--omp-selected-bg)] disabled:opacity-50"
															>
																{t(preset.key)}
															</button>
														))}
													</div>
													<form
														className="flex items-center gap-1.5"
														onSubmit={event => {
															event.preventDefault();
															void submitSchedule(scheduleWhen);
														}}
													>
														<input
															type="text"
															value={scheduleWhen}
															disabled={scheduleSubmitting}
															onChange={event => setScheduleWhen(event.target.value)}
															onKeyDown={event => {
																if (event.key === "Enter" && isImeKeyEvent(event))
																	event.preventDefault();
															}}
															placeholder={t("schedule.whenPlaceholder")}
															aria-label={t("schedule.whenPlaceholder")}
															className="min-w-0 flex-1 rounded-lg border border-[var(--omp-border-muted)] bg-[var(--omp-input-bg)] px-2.5 py-1.5 text-omp-xs text-[var(--omp-text)] placeholder:text-[var(--omp-dim)] focus:border-[var(--omp-accent)] focus:outline-none"
														/>
														<button
															type="submit"
															disabled={!scheduleWhen.trim() || scheduleSubmitting}
															className="omp-pressable shrink-0 rounded-lg bg-[var(--omp-btn-primary-bg)] px-2.5 py-1.5 text-omp-xs font-medium text-[var(--omp-btn-primary-text)] hover:brightness-110 disabled:opacity-40"
														>
															{t("schedule.submit")}
														</button>
													</form>
												</div>,
												document.body,
											)}
									</>
								)}
								{(!isStreaming || hasDraft) && (
									<button
										type="button"
										onClick={event => send(undefined, isFollowUpSend(event) ? "followUp" : "steer")}
										disabled={
											!routeReady ||
											collabReadOnly ||
											status !== "ready" ||
											sending ||
											submissionUncertain ||
											dictating ||
											!hasDraft
										}
										aria-label={followUpHeld ? t("input.sendFollowUp") : t("input.send", { sendKey })}
										title={
											isStreaming
												? steeringTarget === "aside" &&
													!collabGuest &&
													audios.length === 0 &&
													!attachedFiles.some(
														file =>
															isAudioFilePath(file.name) ||
															(file.path ? isAudioFilePath(file.path) : false),
													) &&
													!/^[/$!?]/.test(text.trimStart()) &&
													parseQueueShorthand(text) === undefined
													? t("input.sendAside", { chord: FOLLOW_UP_CHORD, sendKey })
													: t("input.sendStreaming", { chord: FOLLOW_UP_CHORD, sendKey })
												: t("input.send", { sendKey })
										}
										className={cx("omp-send-button", followUpHeld && "omp-send-button--follow-up")}
									>
										{followUpHeld ? (
											<ListEnd size={16} strokeWidth={2.2} />
										) : (
											<ArrowUp size={16} strokeWidth={2.2} />
										)}
									</button>
								)}
								{isStreaming && (
									<button
										ref={stopMenuTriggerRef}
										type="button"
										disabled={!routeReady || collabReadOnly}
										aria-haspopup={hasQueuedInput ? "menu" : undefined}
										aria-expanded={hasQueuedInput ? stopMenu !== null : undefined}
										onClick={event => {
											if (!hasQueuedInput) {
												void abortActiveTurn(rpc, runtimeTabId);
												return;
											}
											if (stopMenu) {
												setStopMenu(null);
												return;
											}
											const rect = event.currentTarget.getBoundingClientRect();
											setStopMenu({ x: rect.left, y: rect.top });
										}}
										aria-label={t("input.abort")}
										title={t("input.abort")}
										className={cx("omp-send-button", hasDraft && "omp-send-button--secondary")}
									>
										<Square size={11} fill="currentColor" />
									</button>
								)}
								{isStreaming && stopMenu && (
									<ContextMenu
										{...stopMenu}
										placement="above"
										trigger={stopMenuTriggerRef.current}
										onClose={() => setStopMenu(null)}
										items={[
											{
												id: "abort",
												label: t("input.abort"),
												onSelect: () => {
													setStopMenu(null);
													void abortActiveTurn(rpc, runtimeTabId);
												},
											},
											{
												id: "deliver",
												label: t("parity.deliver"),
												onSelect: () => void stopWithQueue(false),
											},
											{
												id: "restore",
												label: t("parity.restore"),
												onSelect: () => void stopWithQueue(true),
											},
										]}
									/>
								)}
							</div>
						</div>
					</div>
				</div>
				<ComposerFooterBar isChat={isChat} />
			</div>
		</div>
	);
}

const ComposerFooterBar = memo(function ComposerFooterBar({ isChat }: { isChat: boolean }) {
	return isChat ? <ChatContextBar /> : <ContextStrategyBar />;
});

interface ComposerRunControlsProps {
	collabReadOnly: boolean;
	compactRunSettings: boolean;
	isChat: boolean;
	isCompacting: boolean;
	isStreaming: boolean;
	modelId: string | null;
	modelPickerOpen: boolean;
	routeReady: boolean;
	runSettingsActive: boolean;
	runSettingsClosing: boolean;
	runSettingsMenuRef: React.RefObject<HTMLDivElement | null>;
	runSettingsMounted: boolean;
	runSettingsOpen: boolean;
	runSettingsPos: { left: number; bottom: number } | null;
	runSettingsTriggerRef: React.RefObject<HTMLButtonElement | null>;
	runtimeTabId: string | null;
	setRunSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>;
	status: string;
}

const ComposerRunControls = memo(function ComposerRunControls({
	collabReadOnly,
	compactRunSettings,
	isChat,
	isCompacting,
	isStreaming,
	modelId,
	modelPickerOpen,
	routeReady,
	runSettingsActive,
	runSettingsClosing,
	runSettingsMenuRef,
	runSettingsMounted,
	runSettingsOpen,
	runSettingsPos,
	runSettingsTriggerRef,
	runtimeTabId,
	setRunSettingsOpen,
	status,
}: ComposerRunControlsProps) {
	const t = useT();
	return (
		<>
			{!isChat && (
				<CurrentWorkspaceControl
					tabId={runtimeTabId}
					disabled={collabReadOnly || !routeReady || status !== "ready" || isStreaming || isCompacting}
				/>
			)}
			<button
				type="button"
				onClick={() => {
					const ui = useUiStore.getState();
					if (modelPickerOpen) ui.closeModelPicker();
					else ui.openModelPicker();
				}}
				disabled={collabReadOnly}
				aria-controls={modelPickerOpen ? "omp-model-picker" : undefined}
				aria-expanded={modelPickerOpen}
				data-model-picker-trigger={runtimeTabId ?? ""}
				aria-label={`${t("input.model")}: ${modelId ?? t("input.chooseModel")}`}
				title={`${t("input.model")}: ${modelId ?? t("input.chooseModel")}`}
				className="omp-composer-model omp-pressable flex h-8 min-w-0 max-w-52 items-center gap-1.5 rounded-full px-2.5 text-omp-md font-medium text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
			>
				<Box aria-hidden="true" size={14} className="omp-composer-model-icon shrink-0" />
				<span className="omp-composer-model-label min-w-0 truncate">{modelId ?? t("input.chooseModel")}</span>
				<ChevronDown aria-hidden="true" size={13} className="shrink-0 text-[var(--omp-dim)]" />
			</button>
			{!isChat && <AdvisorBadge />}
			<DosesBadge disabled={collabReadOnly || !routeReady || status !== "ready" || isStreaming} />

			{compactRunSettings ? (
				<div className="relative shrink-0">
					<button
						ref={runSettingsTriggerRef}
						type="button"
						aria-expanded={runSettingsOpen}
						aria-haspopup="menu"
						data-run-settings-overflow-trigger
						disabled={collabReadOnly}
						title={t("input.moreModes")}
						aria-label={t("input.moreModes")}
						onClick={() => setRunSettingsOpen(open => !open)}
						className="omp-pressable relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
					>
						<SlidersHorizontal size={15} />
						{runSettingsActive && (
							<span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--omp-accent)]" />
						)}
					</button>
					{runSettingsMounted &&
						runSettingsPos &&
						createPortal(
							<div
								ref={runSettingsMenuRef}
								data-yields-to-dialog=""
								role={runSettingsClosing ? "presentation" : "menu"}
								data-run-settings-menu
								aria-hidden={runSettingsClosing || undefined}
								inert={collabReadOnly || runSettingsClosing}
								style={{ left: runSettingsPos.left, bottom: runSettingsPos.bottom }}
								className={`fixed z-[100] flex min-w-56 flex-col gap-1 rounded-xl border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] p-1.5 shadow-[var(--omp-shadow-md)] ${
									runSettingsClosing ? "omp-scale-out pointer-events-none" : "omp-pop-in"
								}`}
							>
								<ThinkingControl />
								<FastModeControl menuItem />
								{!isChat && <ApprovalControl />}
								{!isChat && <ComposerModes />}
							</div>,
							document.body,
						)}
				</div>
			) : (
				<div data-run-settings-inline inert={collabReadOnly} className="flex shrink-0 items-center gap-0.5">
					<ThinkingControl />
					<FastModeControl />
					{!isChat && <ApprovalControl />}
					{!isChat && <ComposerModes />}
				</div>
			)}
		</>
	);
});

function DosesBadge({ disabled }: { disabled: boolean }) {
	const t = useT();
	const tabRpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const model = useModelStore(s => s.model);
	const doses = useSessionStore(s => s.sampling?.doses ?? null);
	const [clearing, setClearing] = useState(false);
	const clearingRef = useRef(false);
	if (!doses || !model || doses.modelId !== model.id || doses.neurons.length === 0) return null;
	const summary = doses.neurons
		.map(({ layer, neuron, dose }) => `L${layer}N${neuron}${dose < 0 ? "" : "+"}${dose}`)
		.join(" ");
	const clearDoses = () => {
		if (disabled || clearingRef.current) return;
		clearingRef.current = true;
		setClearing(true);
		if (tabId) recordPendingSlashCommand(tabId, "/dose off");
		void tabRpc
			.prompt("/dose off")
			.then(async response => {
				if (!response.success) {
					toast({ variant: "error", message: response.error });
					return;
				}
				if (tabId) await hydrateTabSession(tabId);
				else await hydrateSession();
			})
			.catch(error => toast({ variant: "error", message: describeError(error) }))
			.finally(() => {
				clearingRef.current = false;
				setClearing(false);
			});
	};
	return (
		<button
			type="button"
			data-doses-badge=""
			disabled={disabled || clearing}
			onClick={clearDoses}
			title={t("chat.doses.clearHint", { doses: summary })}
			aria-label={t("chat.doses.clearHint", { doses: summary })}
			className="omp-pressable flex h-7 max-w-36 shrink-0 items-center gap-1 rounded-full border border-(--omp-border-accent) bg-(--omp-accent-dim) px-2 text-omp-xxs font-medium text-(--omp-accent) hover:brightness-110 disabled:opacity-40"
		>
			<FlaskConical aria-hidden="true" size={11} className="shrink-0" />
			<span className="truncate font-mono">{summary}</span>
			<X aria-hidden="true" size={10} className="shrink-0 opacity-75" />
		</button>
	);
}

function FastModeControl({ menuItem = false }: { menuItem?: boolean }) {
	const t = useT();
	const model = useModelStore(s => s.model);
	const enabled = useModelStore(s => s.fastModeEnabled);
	const active = useModelStore(s => s.fastModeActive);
	const ultrafast = useModelStore(s => s.fastModeUltrafast);
	const supportsUltrafast = useModelStore(s => s.fastModeUltrafastSupported);
	const toggleFastMode = useModelStore(s => s.toggleFastMode);
	const setModelSpeed = useModelStore(s => s.setModelSpeed);
	const [menu, setMenu] = useState<ContextMenuAnchor | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const tiers = model?.serviceTiers;
	const multiSpeed =
		model?.api === "openai-codex-responses" ||
		model?.provider === "openai-codex" ||
		Boolean(tiers?.includes("ultrafast")) ||
		(model?.provider === "stencil" && Array.isArray(tiers) && tiers.length > 0);
	const fastUnavailable = Array.isArray(tiers) && !tiers.includes("priority");
	const selected: ModelSpeed = active ? (ultrafast ? "ultrafast" : "fast") : "standard";
	const speeds: ModelSpeed[] = supportsUltrafast ? ["standard", "fast", "ultrafast"] : ["standard", "fast"];
	const options = speeds.map(id => {
		const disabled = id === "ultrafast" ? !tiers?.includes("ultrafast") : id === "fast" && fastUnavailable;
		return {
			id,
			label: t(`input.speed.${id}`),
			disabled,
			disabledReason: disabled ? t("input.speed.unavailable") : undefined,
			icon: id === selected ? Check : undefined,
			onSelect: () => {
				setMenu(null);
				void setModelSpeed(id);
			},
		};
	});
	if (multiSpeed && menuItem) {
		return (
			<div role="group" aria-label={t("input.speed.title")} className="flex flex-wrap gap-0.5 px-1 py-0.5">
				{options.map(item => (
					<button
						key={item.id}
						type="button"
						role="menuitemradio"
						aria-checked={item.id === selected}
						title={item.disabledReason}
						disabled={item.disabled}
						onClick={item.onSelect}
						className={cx(
							"omp-pressable rounded-md px-2 py-1 text-omp-sm disabled:opacity-40",
							item.id === selected && "bg-(--omp-selected-bg) text-(--omp-accent)",
						)}
					>
						{item.label}
					</button>
				))}
			</div>
		);
	}
	const toggleDisabled = !multiSpeed && !enabled && fastUnavailable;
	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				role={menuItem ? "menuitem" : undefined}
				disabled={toggleDisabled}
				aria-pressed={multiSpeed ? undefined : enabled}
				aria-haspopup={multiSpeed ? "menu" : undefined}
				aria-expanded={multiSpeed ? menu !== null : undefined}
				onClick={event => {
					if (!multiSpeed) {
						void toggleFastMode();
						return;
					}
					const rect = event.currentTarget.getBoundingClientRect();
					setMenu(menu ? null : { x: rect.left, y: rect.top - 6 });
				}}
				title={
					toggleDisabled
						? t("input.speed.unavailable")
						: multiSpeed
							? t("input.speed.title")
							: `${enabled ? t("input.fast.on") : t("input.fast.off")}${active ? t("input.fast.active") : ""}`
				}
				className={cx(
					"omp-pressable flex h-8 items-center gap-1.5 rounded-full px-2.5 text-omp-md font-medium hover:bg-[var(--omp-selected-bg)] disabled:opacity-40",
					menuItem && "w-full",
					(multiSpeed ? active : enabled) ? "text-[var(--omp-accent)]" : "text-[var(--omp-muted)]",
				)}
			>
				<Zap size={14} fill={active ? "currentColor" : "none"} />
				<span className="omp-composer-control-label">
					{multiSpeed ? t(`input.speed.${selected}`) : t("input.fast.label")}
				</span>
				{multiSpeed && <ChevronDown aria-hidden size={11} />}
			</button>
			{multiSpeed && menu && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					placement="above"
					trigger={triggerRef.current}
					items={options}
					onClose={() => setMenu(null)}
				/>
			)}
		</>
	);
}
