/**
 * useComposerSubmit: the composer submit controller extracted from InputArea.
 * Owns the entire send pipeline: bash/python mode dispatch, yield-queue
 * shorthand, slash-command routing, and the prompt/steer/followUp dispatch.
 */

import { useCallback, useEffect, useRef } from "react";
import type { AgentMessage, AvailableCommand, ScheduledPrompt } from "../../../shared/rpc-types";
import {
	clearPendingSlashCommand,
	hydrateTabSession,
	markPendingSlashCommandSettled,
	recordPendingSlashCommand,
} from "../../hooks/use-rpc-events";
import {
	type ComposerSendMode,
	isGuiOnlyBuiltinCommand,
	planComposerSubmit,
	settleComposerResponse,
} from "../../lib/composer-submit";
import { expandEmoticons } from "../../lib/emoji";
import { describeError } from "../../lib/errors";
import { formatClock } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { parseComposerMode } from "../../lib/input-modes";
import { clearSessionContext } from "../../lib/messages";
import { dropReferencedPastes, expandPasteMarkers } from "../../lib/paste-blobs";
import { parseQueueShorthand, splitQueuedMessages } from "../../lib/queue-input";
import { useTabRpc } from "../../lib/tab-rpc";
import { type BtwStore, useBtwStore } from "../../stores/btw";
import {
	type ComposerAudio,
	type ComposerFile,
	type ComposerImage,
	type ComposerStore,
	type UncertainSubmissionInput,
	type UncertainSubmissionKind,
	useComposerStore,
} from "../../stores/composer";
import { useInputHistoryStore } from "../../stores/input-history";
import { type MessagesStore, useMessagesStore } from "../../stores/messages";
import { type SessionStore, useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { type SettingsStore, useSettingsStore } from "../../stores/settings";
import { restoreTabComposer, useTabsStore } from "../../stores/tabs";
import { toast, useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { appendMentions, droppedFileMention, isAudioFilePath } from "./input-area-utils";

/** Mirror Core's `DIRECT_DOUBLE_ENTER_MS`: second Enter within 400ms steers directly instead of asking aside. */
export const DIRECT_DOUBLE_ENTER_MS = 400;

interface PendingStagedAside {
	tabId: string;
	at: number;
	direct: () => void;
	commitNow: () => void;
	cancel: () => void;
}

/** Mirror Core's `parseScheduleCommand`: `/schedule [list | cancel <id|all> | <when> <prompt…>]`. */
function parseScheduleArgs(
	args: string,
): { kind: "list" } | { kind: "cancel"; target: string } | { kind: "add"; when: string; text: string } {
	const trimmed = args.trim();
	const split = trimmed.search(/\s/);
	const head = split === -1 ? trimmed : trimmed.slice(0, split);
	const rest = split === -1 ? "" : trimmed.slice(split).trim();
	if (!head || head.toLowerCase() === "list") return { kind: "list" };
	if (head.toLowerCase() === "cancel") return { kind: "cancel", target: rest };
	return { kind: "add", when: head, text: rest };
}

/** The agent reads file mentions on the wire. The editable draft keeps text and cards separate. */
function withFileMentions(message: string, files: ComposerFile[], cwd: string): string {
	return appendMentions(
		message,
		files.map(file => (file.path ? droppedFileMention(file.path, cwd) : file.mention)),
	);
}

export function useComposerSubmit({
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
}: {
	text: string;
	images: ComposerImage[];
	sending: boolean;
	status: string;
	isStreaming: boolean;
	queuedMessageCount: number;
	commands: AvailableCommand[];
	emojiAutocomplete: boolean;
	routeReady: boolean;
	setText: (next: string | ((current: string) => string)) => void;
	setImages: (next: ComposerImage[] | ((current: ComposerImage[]) => ComposerImage[])) => void;
	setMenu: (menu: null) => void;
	setSending: (value: boolean) => void;
}) {
	const t = useT();
	const rpc = useTabRpc();
	const contextTabId = useRuntimeTabId();
	const activeTabId = useTabsStore(state => state.activeTabId);
	const runtimeTabId = contextTabId ?? activeTabId;
	const connectingToast = useRef<number | null>(null);
	const pendingStagedAsideRef = useRef<PendingStagedAside | null>(null);
	const stagedAsideSeqRef = useRef(0);
	const asideSendOrderByTabRef = useRef<Map<string, Promise<void>>>(new Map());
	const pendingRestores = useBtwStore(state => state.pendingRestores);
	useEffect(() => {
		if (!runtimeTabId) return;
		return () => {
			const staged = pendingStagedAsideRef.current;
			if (!staged || staged.tabId !== runtimeTabId) return;
			pendingStagedAsideRef.current = null;
			// Tab switch / remount while tab is still alive: flush immediately instead of dropping draft.
			if (useTabsStore.getState().tabs.some(tab => tab.id === staged.tabId)) {
				staged.commitNow();
			} else {
				staged.cancel();
			}
		};
	}, [runtimeTabId]);
	useEffect(() => {
		if (status !== "ready" || connectingToast.current === null) return;
		useToastStore.getState().dismiss(connectingToast.current);
		connectingToast.current = null;
	}, [status]);
	useEffect(() => {
		if (pendingRestores.length === 0) return;
		const btwStore = (runtimeTabId ? sessionRuntimeStore<BtwStore>(runtimeTabId, "btw") : null) ?? useBtwStore;
		const restored = btwStore.getState().consumePendingRestores();
		if (restored.length === 0) return;
		const restoredText = restored
			.map(item => item.text.trim())
			.filter(Boolean)
			.join("\n\n");
		const restoredImages: ComposerImage[] = restored.flatMap(item =>
			(item.images ?? []).map(content => ({
				content,
				preview: `data:${content.mimeType};base64,${content.data}`,
			})),
		);
		if (restoredText) {
			setText(current => (current.trim() ? `${restoredText}\n\n${current}` : restoredText));
		}
		if (restoredImages.length > 0) {
			setImages(current => [...restoredImages, ...current]);
		}
		toast({ variant: "info", message: t("btw.aside.restoredToEditor") });
	}, [pendingRestores, runtimeTabId, setImages, setText, t]);
	const send = useCallback(
		// `overrideText` sends a freshly computed value (voice dictation submit
		// trigger, Quick Launcher, or Screen Ask) instead of the rendered `text` state.
		// `options.isolated` sends `overrideText` (and optional `options.images`) on its own
		// without sweeping up or clearing the composer's existing draft/attachments.
		// Returns `true` if the submission was accepted/dispatched, `false` if blocked.
		(
			overrideText?: string,
			mode: ComposerSendMode = "steer",
			options?: { isolated?: boolean; images?: ComposerImage[] },
		): boolean => {
			const isolated = options?.isolated === true;
			const message = (overrideText ?? text).trim();
			if (sending || !routeReady || !runtimeTabId) return false;
			const originTabId = runtimeTabId;
			const originSession = sessionRuntimeStore<SessionStore>(originTabId, "session");
			const originComposer = sessionRuntimeStore<ComposerStore>(originTabId, "composer") ?? useComposerStore;
			const composerState = originComposer.getState();
			const files = isolated ? [] : composerState.files;
			const audios = isolated ? [] : composerState.audios;
			const activeImages = isolated ? (options?.images ?? []) : images;
			const { sending: inFlight, submissionUncertain } = composerState;
			const emptyDraft = !message && activeImages.length === 0 && audios.length === 0 && files.length === 0;
			// Second Enter on an empty composer within DIRECT_DOUBLE_ENTER_MS promotes
			// the staged aside straight to a direct steer on the main session.
			const staged = pendingStagedAsideRef.current;
			if (staged) {
				if (!isolated && mode === "steer" && emptyDraft && Date.now() - staged.at < DIRECT_DOUBLE_ENTER_MS) {
					pendingStagedAsideRef.current = null;
					staged.direct();
					return true;
				}
				if (!emptyDraft) {
					pendingStagedAsideRef.current = null;
					staged.commitNow();
				}
			}
			if (inFlight || submissionUncertain || emptyDraft) {
				return false;
			}
			if (status !== "ready") {
				connectingToast.current = toast({ variant: "warning", message: t("input.agentConnecting") });
				return false;
			}
			if ((originSession?.getState() ?? useSessionStore.getState()).collab?.readOnly) {
				toast({ variant: "warning", message: t("collab.readOnlyInput") });
				return false;
			}

			const originMessages = sessionRuntimeStore<MessagesStore>(originTabId, "messages") ?? useMessagesStore;
			const originSessionId = originSession?.getState().sessionId ?? useSessionStore.getState().sessionId;
			const originCwd = (originSession?.getState() ?? useSessionStore.getState()).cwd;
			const originStillActive = () =>
				originSession
					? sessionRuntimeStore<ComposerStore>(originTabId, "composer") === originComposer
					: useTabsStore.getState().activeTabId === originTabId &&
						useSessionStore.getState().sessionId === originSessionId;
			const clearComposerOnSend = () => {
				if (isolated) return;
				setText("");
				setImages([]);
				originComposer.setState({ files: [], audios: [] });
				setMenu(null);
			};
			const restoreDraft = (
				draft: string,
				attachments: ComposerImage[],
				localFiles?: ComposerFile[],
				audioAttachments?: ComposerAudio[],
			) => {
				if (isolated) {
					// Write directly to the origin tab's composer store so a failed Quick Launcher
					// or Screen Ask prompt (and its images) are preserved even if the user switched
					// tabs and unmounted InputArea, without clobbering any existing draft/attachments.
					if (originSession) {
						if (draft) {
							originComposer.getState().setDraft(current => (current.trim() ? `${draft}\n\n${current}` : draft));
						}
						if (attachments.length > 0) {
							originComposer.getState().setImages(current => [...current, ...attachments]);
						}
					} else {
						window.dispatchEvent(
							new CustomEvent("omp:fill-composer", {
								detail: {
									...(draft ? { text: draft } : {}),
									...(attachments.length > 0 ? { images: attachments.map(image => image.content) } : {}),
									prepend: true,
									tabId: originTabId,
								},
							}),
						);
					}
					return;
				}
				restoreTabComposer(
					originTabId,
					originSessionId,
					draft,
					attachments,
					originSession ? originComposer : undefined,
					localFiles,
					audioAttachments,
				);
			};

			let uncertain = false;
			const showSendError = (title: string, message: string) =>
				toast({ variant: "error", title: uncertain ? t("input.deliveryUnknownTitle") : title, message });
			const markUncertain = (meta?: UncertainSubmissionInput) => {
				uncertain = true;
				if (!originStillActive()) return;
				if (meta) originComposer.getState().markSubmissionUncertain(meta);
				else originComposer.getState().setSubmissionUncertain(true);
				if (originSession) void hydrateTabSession(originTabId);
			};

			// Paste markers expand to full blob content BEFORE mode/queue parsing and
			// every dispatch path (bash, python, prompt, queue items) — the wire only
			// ever sees expanded text (TUI getExpandedText parity, regression #3737).
			// History stores that same expanded content: markers are transient editor
			// state and their blobs are dropped after a successful send.
			// Emoticon expansion also runs at submit time over the whole message
			// (input-controller.ts:617 — Enter without a trailing space after `:)`).
			const expandedMessage = emojiAutocomplete
				? expandEmoticons(expandPasteMarkers(message))
				: expandPasteMarkers(message);
			const historyMessage = withFileMentions(expandedMessage, files, originCwd);

			// ↑ history is a record of what the model received, so it is written only
			// once delivery is confirmed. Recording up front left every failed or
			// blocked send in the list, and a recalled entry replays a prompt that
			// never ran.
			const parsed = parseComposerMode(expandedMessage);
			if (parsed?.mode === "bash" && parsed.body) {
				const previousImages = activeImages;
				const previousAudios = audios;
				if (!isStreaming) {
					(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
				}
				clearComposerOnSend();
				setSending(true);
				let accepted = false;
				const pending: AgentMessage = {
					role: "bashExecution",
					command: parsed.body,
					excludeFromContext: parsed.excluded,
					timestamp: Date.now(),
					running: true,
				};
				originMessages?.getState().appendMessage(pending);
				const bashUncertainMeta: UncertainSubmissionInput = {
					text: message,
					wireText: parsed.body,
					kind: "bash",
					isSlash: false,
					hasAttachments: previousImages.length > 0 || previousAudios.length > 0 || files.length > 0,
					originCwd,
				};
				void rpc
					.bash(parsed.body, parsed.excluded)
					.then(async response => {
						if (originStillActive()) originMessages?.getState().removeMessage(pending);
						if (!response.success) {
							if (response.code === "rpc_delivery_unknown") markUncertain(bashUncertainMeta);
							restoreDraft(message, previousImages, files, previousAudios);
							showSendError(t("input.bashFailed"), response.error);
							return;
						}
						accepted = true;
						useInputHistoryStore.getState().record(expandedMessage, originCwd);
						dropReferencedPastes(message);
						if (!originStillActive()) return;
						await hydrateTabSession(originTabId);
					})
					.catch(error => {
						if (accepted) {
							toast({ variant: "error", message: String(error) });
							return;
						}
						markUncertain(bashUncertainMeta);
						if (originStillActive()) originMessages?.getState().removeMessage(pending);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.bashFailed"), describeError(error));
					})
					.finally(() => {
						originComposer.getState().setSending(false);
					});
				return true;
			}

			// `$ code` → python mode (TUI parity): run through the eval RPC, showing a
			// running ExecutionBubble (cancel → abortEval) until the transcript record
			// lands. Language is left to the sidecar — interactive eval is python-only
			// today and the GUI tracks no kernel state to source it from.
			if (parsed?.mode === "python" && parsed.body) {
				const previousImages = activeImages;
				const previousAudios = audios;
				if (!isStreaming) {
					(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
				}
				clearComposerOnSend();
				setSending(true);
				let accepted = false;
				const pending: AgentMessage = {
					role: "pythonExecution",
					code: parsed.body,
					timestamp: Date.now(),
					running: true,
				};
				originMessages?.getState().appendMessage(pending);
				const evalUncertainMeta: UncertainSubmissionInput = {
					text: message,
					wireText: parsed.body,
					kind: "eval",
					isSlash: false,
					hasAttachments: previousImages.length > 0 || previousAudios.length > 0 || files.length > 0,
					originCwd,
				};
				void rpc
					.eval(parsed.body, undefined, parsed.excluded)
					.then(async response => {
						if (originStillActive()) originMessages?.getState().removeMessage(pending);
						if (!response.success) {
							if (response.code === "rpc_delivery_unknown") markUncertain(evalUncertainMeta);
							restoreDraft(message, previousImages, files, previousAudios);
							showSendError(t("input.evalFailed"), response.error);
							return;
						}
						accepted = true;
						useInputHistoryStore.getState().record(expandedMessage, originCwd);
						dropReferencedPastes(message);
						if (!originStillActive()) return;
						await hydrateTabSession(originTabId);
					})
					.catch(error => {
						if (accepted) {
							toast({ variant: "error", message: String(error) });
							return;
						}
						markUncertain(evalUncertainMeta);
						if (originStillActive()) originMessages?.getState().removeMessage(pending);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.evalFailed"), describeError(error));
					})
					.finally(() => {
						originComposer.getState().setSending(false);
					});
				return true;
			}

			// `->` / `=>` yield-queue shorthand (TUI #queueForYield parity): split an
			// enumerated list into one queue entry per item; first item prompts with
			// streamingBehavior:"followUp" when idle, everything else followUps;
			// images ride on the first item only.
			const queueBody = parseQueueShorthand(expandedMessage);
			if (queueBody !== undefined) {
				const payload = activeImages.map(image => image.content);
				const audioPayload = audios.map(audio => audio.content);
				const items = splitQueuedMessages(queueBody);
				// With no text, a queued attachment still gets a single item.
				if (items.length === 0 && payload.length === 0 && audioPayload.length === 0 && files.length === 0) {
					toast({ variant: "warning", message: t("input.queue.usage") });
					return false;
				}
				const previousImages = activeImages;
				const previousAudios = audios;
				if (!isStreaming) {
					(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
				}
				const dispatchItems = items.length > 0 ? items : [""];
				if (dispatchItems.some(item => isGuiOnlyBuiltinCommand(item, commands))) {
					toast({ variant: "warning", message: t("input.queue.guiCommand") });
					return false;
				}
				clearComposerOnSend();
				const startImmediately = !isStreaming && queuedMessageCount === 0;
				// session.followUp throws on extension-command text (agent-session.ts:5508-5510),
				// so those items go through prompt, whose slash chain executes them.
				const extensionCommandNames = new Set(
					commands.filter(command => command.source === "extension").map(command => command.name),
				);
				setSending(true);
				const wireQueueItems = dispatchItems.map((draftItem, idx) =>
					idx === dispatchItems.length - 1 ? withFileMentions(draftItem, files, originCwd) : draftItem,
				);
				void (async () => {
					let sent = 0;
					let deliveryPending = false;
					let responseUncertain = false;
					try {
						for (let index = 0; index < dispatchItems.length; index++) {
							if (!originStillActive()) throw new Error("Tab changed during queue dispatch");
							const item = wireQueueItems[index] ?? "";
							const itemImages = index === 0 ? payload : undefined;
							const itemAudios = index === 0 && audioPayload.length > 0 ? audioPayload : undefined;
							const isExtensionCommand =
								item.startsWith("/") && extensionCommandNames.has(/^\/([a-z0-9-]+)/i.exec(item)?.[1] ?? "");
							deliveryPending = true;
							const response =
								startImmediately && index === 0
									? itemAudios
										? await rpc.prompt(item, itemImages, "followUp", itemAudios)
										: await rpc.prompt(item, itemImages, "followUp")
									: isExtensionCommand
										? itemAudios
											? await rpc.prompt(item, itemImages, undefined, itemAudios)
											: await rpc.prompt(item, itemImages)
										: itemAudios
											? await rpc.followUp(item, itemImages, itemAudios)
											: await rpc.followUp(item, itemImages);
							deliveryPending = false;
							if (!response.success) {
								if (response.code === "rpc_delivery_unknown") responseUncertain = true;
								throw new Error(response.error ?? t("rpc.failed"));
							}
							sent += 1;
						}
						// Only a fully dispatched shorthand enters history. A partial run
						// restores the unsent remainder as the draft, so recording the
						// original would offer ↑ a list whose first items already ran.
						useInputHistoryStore.getState().record(historyMessage, originCwd);
						dropReferencedPastes(message);
					} catch (error) {
						const remaining = dispatchItems.slice(sent);
						const remainingWire = wireQueueItems.slice(sent);
						const restoredDraft =
							sent === 0
								? message
								: remaining.length === 1
									? `=> ${remaining[0]}`
									: `=>\n${remaining
											.map((item, index) => `${index + 1}. ${item.replaceAll("\n", "\n   ")}`)
											.join("\n")}`;
						if (deliveryPending || responseUncertain) {
							markUncertain({
								text: restoredDraft,
								wireText: remainingWire.length === 1 ? remainingWire[0] : undefined,
								kind: "queue",
								isSlash: false,
								hasAttachments:
									sent === 0
										? previousImages.length > 0 || previousAudios.length > 0 || files.length > 0
										: files.length > 0,
								originCwd,
								queueItems: remainingWire,
							});
						}
						if (sent === 0) {
							restoreDraft(message, previousImages, files, previousAudios);
						} else {
							// Partial failure: restore the remainder in the exact shorthand
							// shape the parser can consume again. Continuation indentation
							// prevents marker-looking lines inside one item from splitting.
							restoreDraft(restoredDraft, [], files);
							dropReferencedPastes(message);
						}
						toast({
							variant: "error",
							title: uncertain ? t("input.deliveryUnknownTitle") : t("input.sendFailed"),
							message:
								sent > 0
									? t("input.queue.partial", { sent, total: dispatchItems.length })
									: describeError(error),
						});
					} finally {
						originComposer.getState().setSending(false);
					}
				})();
				return true;
			}

			// Native `/schedule`: list, cancel, or schedule a prompt for later delivery.
			const scheduleMatch = /^\/schedule(?:\s+([\s\S]*))?$/i.exec(expandedMessage);
			if (scheduleMatch) {
				const parsedSchedule = parseScheduleArgs(scheduleMatch[1] ?? "");
				const previousImages = activeImages;
				if (!isStreaming) {
					(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
				}
				const hasAttachments = previousImages.length > 0 || audios.length > 0 || files.length > 0;
				// Scheduled prompts carry text only: keep any composer attachments intact.
				if (!isolated) {
					setText("");
					setMenu(null);
				}
				setSending(true);
				void (async () => {
					try {
						if (parsedSchedule.kind === "list") {
							const response = await rpc.getScheduledPrompts();
							if (!response.success) throw new Error(response.error);
							const prompts = (response.data as { prompts?: ScheduledPrompt[] } | undefined)?.prompts ?? [];
							(originSession ?? useSessionStore).setState({ scheduledPrompts: [...prompts] });
							if (prompts.length === 0) {
								toast({ variant: "info", message: t("schedule.stripCount", { count: 0 }) });
							} else {
								const summary = prompts
									.map(
										item =>
											`#${item.id} (${formatClock(item.dueAt)}): ${item.text.replace(/\s+/g, " ").slice(0, 60)}`,
									)
									.join("\n");
								toast({
									variant: "info",
									title: t("schedule.stripCount", { count: prompts.length }),
									message: summary,
								});
							}
							useInputHistoryStore.getState().record(expandedMessage, originCwd);
							dropReferencedPastes(message);
							return;
						}
						if (parsedSchedule.kind === "cancel") {
							const target = parsedSchedule.target.trim().replace(/^#/, "");
							if (target.toLowerCase() === "all") {
								const response = await rpc.cancelScheduledPrompt({ all: true });
								if (!response.success) throw new Error(response.error);
								const cancelled = (response.data as { cancelled?: number } | undefined)?.cancelled;
								toast(
									cancelled === 0
										? { variant: "info", message: t("schedule.nothingToCancel") }
										: {
												variant: "success",
												message: t("schedule.cancelled", {
													count: cancelled ?? 1,
													plural: (cancelled ?? 1) === 1 ? "" : "s",
												}),
											},
								);
							} else {
								const promptId = /^\d+$/.test(target) ? Number(target) : Number.NaN;
								if (!Number.isInteger(promptId)) {
									restoreDraft(message, [], [], []);
									toast({ variant: "warning", message: t("schedule.whenPlaceholder") });
									return;
								}
								const response = await rpc.cancelScheduledPrompt({ promptId });
								if (!response.success) throw new Error(response.error);
								const cancelled = (response.data as { cancelled?: number } | undefined)?.cancelled;
								toast(
									cancelled === 0
										? { variant: "info", message: t("schedule.nothingToCancel") }
										: {
												variant: "success",
												message: t("schedule.cancelled", {
													count: cancelled ?? 1,
													plural: (cancelled ?? 1) === 1 ? "" : "s",
												}),
											},
								);
							}
							useInputHistoryStore.getState().record(expandedMessage, originCwd);
							dropReferencedPastes(message);
							return;
						}
						if (!parsedSchedule.text) {
							restoreDraft(message, [], [], []);
							toast({ variant: "warning", message: t("schedule.emptyPrompt") });
							return;
						}
						const response = await rpc.schedulePrompt({ when: parsedSchedule.when, text: parsedSchedule.text });
						if (!response.success) throw new Error(response.error);
						const scheduled = (response.data as { prompt?: ScheduledPrompt } | undefined)?.prompt;
						const time = scheduled ? formatClock(scheduled.dueAt) : parsedSchedule.when;
						toast({ variant: "success", message: t("schedule.scheduled", { time }) });
						if (hasAttachments) {
							toast({ variant: "warning", message: t("schedule.attachmentsIgnored") });
						}
						useInputHistoryStore.getState().record(expandedMessage, originCwd);
						dropReferencedPastes(message);
					} catch (error) {
						restoreDraft(message, [], [], []);
						toast({ variant: "error", title: t("schedule.title"), message: describeError(error) });
					} finally {
						originComposer.getState().setSending(false);
					}
				})();
				return true;
			}

			// Routing/guarding/hydration policy lives in lib/composer-submit:
			// slash commands always go through prompt (server parses them even
			// while streaming), session-replacing commands are blocked while
			// busy, and local-only resolutions rehydrate the transcript.
			const payload = activeImages.map(image => image.content);
			const audioPayload = audios.map(audio => audio.content);
			const hasAudioAttachment =
				audioPayload.length > 0 || files.some(file => isAudioFilePath(file.path ?? file.name));
			const wireMessage = withFileMentions(expandedMessage, files, originCwd);
			const originSettings = sessionRuntimeStore<SettingsStore>(originTabId, "settings") ?? useSettingsStore;
			const isCollabGuest = (originSession ?? useSessionStore).getState().collab?.role === "guest";
			const submit = planComposerSubmit({
				message: expandedMessage,
				wireMessage,
				images: payload,
				audios: audioPayload,
				hasAudio: hasAudioAttachment,
				hasAttachments: files.length > 0,
				isStreaming,
				mode,
				commands,
				continueShortcuts: originSettings.getState().continueShortcuts,
				steeringTarget: isCollabGuest ? "steer" : originSettings.getState().steeringTarget,
				rpc,
			});
			if (submit.kind === "blocked") return false;
			if (submit.kind === "btw") {
				const originBtw = sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore;
				const previousImages = activeImages;
				const previousAudios = audios;
				clearComposerOnSend();
				setSending(true);
				useUiStore.getState().setPanelTab("btw");
				void originBtw
					.getState()
					.ask(submit.question, undefined, payload.length > 0 ? payload : undefined)
					.then(() => {
						useInputHistoryStore.getState().record(historyMessage, originCwd);
						dropReferencedPastes(message);
					})
					.catch(error => {
						restoreDraft(message, previousImages, files, previousAudios);
						toast({ variant: "error", title: t("btw.title"), message: describeError(error) });
					})
					.finally(() => {
						originComposer.getState().setSending(false);
					});
				return true;
			}
			if (submit.kind === "aside") {
				const originBtw = sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore;
				const originSessionId = (originSession ?? useSessionStore).getState().sessionId;
				const previousImages = activeImages;
				const previousAudios = audios;
				const stagedId = `staged-aside-${++stagedAsideSeqRef.current}`;
				const stagedQuestion = submit.question.trim();
				clearComposerOnSend();
				originBtw.getState().stageAside({
					id: stagedId,
					question: stagedQuestion,
					...(payload.length > 0 ? { images: payload } : {}),
					answer: "",
					status: "running",
					staged: true,
				});

				const { promise: outcomePromise, resolve: resolveOutcome } = Promise.withResolvers<
					"direct" | "aside" | "cancel"
				>();
				const timer = window.setTimeout(() => resolveOutcome("aside"), DIRECT_DOUBLE_ENTER_MS);
				const entry: PendingStagedAside = {
					tabId: originTabId,
					at: Date.now(),
					direct: () => {
						window.clearTimeout(timer);
						resolveOutcome("direct");
					},
					commitNow: () => {
						window.clearTimeout(timer);
						resolveOutcome("aside");
					},
					cancel: () => {
						window.clearTimeout(timer);
						originBtw.getState().unstageAside(stagedId);
						resolveOutcome("cancel");
					},
				};
				pendingStagedAsideRef.current = entry;

				const asideHasAttachments = previousImages.length > 0 || previousAudios.length > 0 || files.length > 0;
				const fallbackUncertainMeta: UncertainSubmissionInput = {
					text: message,
					wireText: wireMessage,
					kind: "prompt",
					isSlash: false,
					hasAttachments: asideHasAttachments,
					originCwd,
				};
				const asideUncertainMeta: UncertainSubmissionInput = {
					text: message,
					wireText: wireMessage,
					kind: "aside",
					isSlash: false,
					hasAttachments: asideHasAttachments,
					originCwd,
				};

				const dispatchFallback = async (asPrompt: boolean) => {
					if (!originStillActive()) {
						restoreDraft(message, previousImages, files, previousAudios);
						return;
					}
					const res = asPrompt ? await submit.fallbackPrompt() : await submit.fallbackSteer();
					if (!res.success) {
						if (res.code === "rpc_delivery_unknown") markUncertain(fallbackUncertainMeta);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.sendFailed"), res.error);
						return;
					}
					useInputHistoryStore.getState().record(historyMessage, originCwd);
					dropReferencedPastes(message);
				};

				const prevChain = asideSendOrderByTabRef.current.get(originTabId) ?? Promise.resolve();
				const runNext = async () => {
					const outcome = await outcomePromise;
					if (pendingStagedAsideRef.current === entry) pendingStagedAsideRef.current = null;
					if (outcome === "cancel") return;
					await prevChain.catch(() => {});
					if (!originStillActive()) {
						originBtw.getState().unstageAside(stagedId);
						restoreDraft(message, previousImages, files, previousAudios);
						return;
					}
					const currentSession = (originSession ?? useSessionStore).getState();
					if (currentSession.sessionId !== originSessionId) {
						originBtw.getState().unstageAside(stagedId);
						restoreDraft(message, previousImages, files, previousAudios);
						return;
					}
					if (!currentSession.isStreaming) {
						originBtw.getState().unstageAside(stagedId);
						// If the run ended due to user Stop/abort or error during staging, restore to composer
						// instead of firing an unintended new LLM turn (matches Core `btw_aside_restore`).
						if (currentSession.lastStopReason === "aborted" || currentSession.lastStopReason === "error") {
							restoreDraft(message, previousImages, files, previousAudios);
							toast({ variant: "info", message: t("btw.aside.restoredToEditor") });
							return;
						}
						try {
							await dispatchFallback(true);
						} catch (error) {
							markUncertain(fallbackUncertainMeta);
							restoreDraft(message, previousImages, files, previousAudios);
							showSendError(t("input.sendFailed"), describeError(error));
						}
						return;
					}
					if (outcome === "direct") {
						originBtw.getState().unstageAside(stagedId);
						try {
							await dispatchFallback(false);
						} catch (error) {
							markUncertain(fallbackUncertainMeta);
							restoreDraft(message, previousImages, files, previousAudios);
							showSendError(t("input.sendFailed"), describeError(error));
						}
						return;
					}
					let fellBackToMain = false;
					try {
						const response = await submit.request();
						originBtw.getState().unstageAside(stagedId);
						const data = response.success ? (response.data as { accepted?: boolean } | undefined) : undefined;
						if (response.success && data?.accepted === true) {
							useInputHistoryStore.getState().record(historyMessage, originCwd);
							dropReferencedPastes(message);
							return;
						}
						// Sidecar declined aside (e.g. main went idle/stopped, or pre-19.8 sidecar).
						if (response.success || /unknown command/i.test(response.error ?? "")) {
							const latestSession = (originSession ?? useSessionStore).getState();
							if (
								!latestSession.isStreaming &&
								(latestSession.lastStopReason === "aborted" || latestSession.lastStopReason === "error")
							) {
								restoreDraft(message, previousImages, files, previousAudios);
								toast({ variant: "info", message: t("btw.aside.restoredToEditor") });
								return;
							}
							fellBackToMain = true;
							await dispatchFallback(!latestSession.isStreaming);
							return;
						}
						if (response.code === "rpc_delivery_unknown") markUncertain(asideUncertainMeta);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.sendFailed"), response.error);
					} catch (error) {
						originBtw.getState().unstageAside(stagedId);
						markUncertain(fellBackToMain ? fallbackUncertainMeta : asideUncertainMeta);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.sendFailed"), describeError(error));
					}
				};
				const nextChain = runNext().catch(() => {});
				asideSendOrderByTabRef.current.set(originTabId, nextChain);
				return true;
			}
			if (submit.kind === "handled") {
				useInputHistoryStore.getState().record(expandedMessage, originCwd);
				clearComposerOnSend();
				dropReferencedPastes(message);
				return true;
			}
			// Native /clear: drop context in place via clear_context RPC; the draft
			// is restored when the server refuses (busy).
			if (submit.kind === "clear") {
				const previousImages = activeImages;
				const previousAudios = audios;
				if (!isStreaming) {
					(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
				}
				clearComposerOnSend();
				setSending(true);
				void clearSessionContext(rpc, () => hydrateTabSession(originTabId))
					.then(cleared => {
						if (cleared) {
							useInputHistoryStore.getState().record(expandedMessage, originCwd);
							dropReferencedPastes(message);
							return;
						}
						restoreDraft(message, previousImages, files, previousAudios);
					})
					.catch(error => {
						restoreDraft(message, previousImages, files, previousAudios);
						toast({ variant: "error", title: t("input.sendFailed"), message: describeError(error) });
					})
					.finally(() => {
						originComposer.getState().setSending(false);
					});
				return true;
			}
			if (submit.kind === "compact") {
				const previousImages = activeImages;
				const previousAudios = audios;
				if (!isStreaming) {
					(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
				}
				clearComposerOnSend();
				setSending(true);
				const compactUncertainMeta: UncertainSubmissionInput = {
					text: message,
					wireText: wireMessage,
					kind: "compact",
					isSlash: false,
					hasAttachments: previousImages.length > 0 || previousAudios.length > 0 || files.length > 0,
					originCwd,
				};
				void submit
					.request()
					.then(async response => {
						if (response.success) {
							useInputHistoryStore.getState().record(expandedMessage, originCwd);
							if (originStillActive())
								await settleComposerResponse(response, () => hydrateTabSession(originTabId));
							dropReferencedPastes(message);
							return;
						}
						if (response.code === "rpc_delivery_unknown") {
							markUncertain(compactUncertainMeta);
							restoreDraft(message, previousImages, files, previousAudios);
							showSendError(t("input.compactNotRun"), response.error);
							return;
						}
						// The agent understood and declined (too small, already compacted):
						// report it; the command itself was not lost.
						toast({ variant: "warning", title: t("input.compactNotRun"), message: response.error });
					})
					.catch(error => {
						markUncertain(compactUncertainMeta);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.compactNotRun"), describeError(error));
					})
					.finally(() => {
						originComposer.getState().setSending(false);
					});
				return true;
			}
			const previousImages = activeImages;
			const previousAudios = audios;
			if (!isStreaming) {
				(sessionRuntimeStore<BtwStore>(originTabId, "btw") ?? useBtwStore).getState().clearSettledAsides();
			}
			const optimisticMessage: AgentMessage | undefined =
				!isStreaming && !expandedMessage.startsWith("/")
					? {
							role: "user",
							content: [
								...(wireMessage ? [{ type: "text" as const, text: wireMessage }] : []),
								...payload,
								...audioPayload,
							],
							timestamp: Date.now(),
							optimistic: true,
							optimisticAfterEntryId:
								originMessages.getState().messages.findLast(entry => entry.entryId)?.entryId ?? null,
						}
					: undefined;
			if (optimisticMessage) originMessages.getState().appendLiveMessage(optimisticMessage);
			// Sending owns the live edge: pull the transcript back to the bottom even
			// when the user had scrolled up through history before pressing Enter.
			(originSession ?? useSessionStore).getState().pinTranscriptToBottom();
			clearComposerOnSend();
			setSending(true);
			let accepted = false;
			// Let React commit the cleared draft before contextBridge serializes the
			// request payload. On large sessions/attachments that synchronous bridge
			// work used to make Enter look ignored for a noticeable beat.
			setTimeout(() => {
				if (!originStillActive()) {
					originComposer.getState().setSending(false);
					if (optimisticMessage) originMessages.getState().removeLiveMessage(optimisticMessage);
					restoreDraft(message, previousImages, files, previousAudios);
					return;
				}
				const isSlash = expandedMessage.startsWith("/");
				if (isSlash) {
					recordPendingSlashCommand(originTabId, expandedMessage);
				} else {
					clearPendingSlashCommand(originTabId);
				}
				const hasAttachments = previousImages.length > 0 || previousAudios.length > 0 || files.length > 0;
				const uncertainKind: UncertainSubmissionKind = submit.isResume ? "resume" : isSlash ? "slash" : "prompt";
				const uncertainMeta: UncertainSubmissionInput = {
					text: message,
					wireText: wireMessage,
					kind: uncertainKind,
					isSlash,
					hasAttachments,
					originCwd,
				};
				void submit
					.request()
					.then(async response => {
						if (!response.success) {
							if (response.code === "rpc_delivery_unknown") markUncertain(uncertainMeta);
							if (optimisticMessage) originMessages.getState().removeLiveMessage(optimisticMessage);
							restoreDraft(message, previousImages, files, previousAudios);
							showSendError(t("input.sendFailed"), response.error);
							return;
						}
						accepted = true;
						if (isSlash) markPendingSlashCommandSettled(originTabId);
						useInputHistoryStore.getState().record(historyMessage, originCwd);
						dropReferencedPastes(message);
						if (!originStillActive()) return;
						await settleComposerResponse(response, () => hydrateTabSession(originTabId));
					})
					.catch(error => {
						if (accepted) {
							toast({ variant: "error", message: String(error) });
							return;
						}
						markUncertain(uncertainMeta);
						if (optimisticMessage) originMessages.getState().removeLiveMessage(optimisticMessage);
						restoreDraft(message, previousImages, files, previousAudios);
						showSendError(t("input.sendFailed"), describeError(error));
					})
					.finally(() => {
						originComposer.getState().setSending(false);
					});
			}, 0);
			return true;
		},
		[
			text,
			images,
			sending,
			status,
			isStreaming,
			queuedMessageCount,
			commands,
			emojiAutocomplete,
			routeReady,
			rpc,
			runtimeTabId,
			t,
			setText,
			setImages,
			setSending,
			setMenu,
		],
	);

	return send;
}
