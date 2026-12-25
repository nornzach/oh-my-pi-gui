import type {
	AgentMessage,
	AudioContent,
	ImageContent,
	MessageContent,
	RpcResponse,
	RpcSessionTreeNode,
	RpcSessionTreeResult,
	ThinkingContent,
} from "../../shared/rpc-types";
import { hydrateSession, hydrateTabSession, resetRetryPending } from "../hooks/use-rpc-events";
import { audioContentToComposerAudio, type ComposerStore } from "../stores/composer";
import { useInputHistoryStore } from "../stores/input-history";
import { useMessagesStore } from "../stores/messages";
import { type SessionStore, useSessionStore } from "../stores/session";
import { sessionRuntime, sessionRuntimeStore } from "../stores/session-runtime-context";
import { preserveComposerDraftAcrossSessionChange } from "../stores/tab-runtime";
import { useTabsStore } from "../stores/tabs";
import { toast } from "../stores/toast";
import { translate } from "./i18n";
import { createTabRpc, focusedTabRpc, type TabRpc } from "./tab-rpc";

/**
 * Message-level actions shared between the command palette and the global
 * keyboard shortcuts (App.tsx), so both ride the same retry semantics.
 */

/**
 * Display-worthy model text. Punctuation/whitespace-only fragments (".",
 * "…", "---") are provider/model filler between tool calls, while letters,
 * numbers, and emoji are user-visible content in any script.
 */
const MESSAGE_TEXT_CONTENT_CHAR = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
export function isRenderableMessageText(text: string): boolean {
	return MESSAGE_TEXT_CONTENT_CHAR.test(text);
}

const REACTION_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const REACTION_GRAPHEME_RE = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3)/u;
const NEXT_REACTION_WHITESPACE_RE = /^[ \t]*\r?\n|^[ \t]+/;

/** Match the TUI contract: an opening emoji reacts to the preceding user bubble. */
export function splitReaction(text: string): { emoji?: string; body: string } {
	const head = text.trimStart();
	const emoji = REACTION_SEGMENTER.segment(head)[Symbol.iterator]().next().value?.segment;
	if (!emoji || !REACTION_GRAPHEME_RE.test(emoji)) return { body: text };
	const rest = head.slice(emoji.length);
	const whitespace = rest.match(NEXT_REACTION_WHITESPACE_RE)?.[0].length ?? 0;
	return { emoji, body: rest.slice(whitespace) };
}
/** True for an Anthropic progress-update thinking block that presents as assistant prose. */
export function isNarrationThinkingBlock(block: MessageContent): block is ThinkingContent & { narration: true } {
	return block.type === "thinking" && block.narration === true;
}

/** True for an ordinary reasoning thinking block (not user-facing narration). */
export function isReasoningThinkingBlock(block: MessageContent): block is ThinkingContent & { narration?: false } {
	return block.type === "thinking" && block.narration !== true;
}

/**
 * Display-only projection matching Core `presentNarrationAsAnswer`: rewrites
 * `thinking` blocks flagged `narration: true` into `text` blocks without
 * mutating the persisted message (keeping signatures intact for replay).
 */
export function presentNarrationAsAnswer(message: AgentMessage): AgentMessage {
	if (!Array.isArray(message.content) || !message.content.some(isNarrationThinkingBlock)) return message;
	return {
		...message,
		content: message.content.map(block =>
			isNarrationThinkingBlock(block) ? { type: "text", text: block.thinking } : block,
		),
	};
}

/** Plain-text content of a message (text blocks plus user-facing narration blocks). */
export function messageText(message: AgentMessage): string {
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(part => part.type === "text" || isNarrationThinkingBlock(part))
		.map(part => (part.type === "text" ? part.text : isNarrationThinkingBlock(part) ? part.thinking : ""))
		.join("\n")
		.trim();
}

/** Raw user-message text for inline editing, keeping interior formatting intact. */
export function editableMessageText(message: AgentMessage): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(part => part.type === "text")
		.map(part => (part.type === "text" ? part.text : ""))
		.join("\n");
}

function messagePreview(message: AgentMessage): string {
	const text = messageText(message).replace(/\s+/g, " ").trim();
	return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/**
 * Retry the last turn: re-send the most recent user message, interrupting the
 * active turn when streaming (TUI app.retry parity). `onEmpty` fires when the
 * session has no user message to retry; RPC failures throw for the caller to
 * surface.
 */
export async function retryLastTurn(onEmpty: () => void): Promise<void> {
	const { messages } = useMessagesStore.getState();
	const lastUser = [...messages].reverse().find(message => message.role === "user");
	const text = lastUser ? messageText(lastUser) : "";
	const blocks = Array.isArray(lastUser?.content) ? lastUser.content : [];
	const images = blocks.filter((block): block is ImageContent => block.type === "image");
	const audios = blocks.filter((block): block is AudioContent => block.type === "audio");
	if (!text && images.length === 0 && audios.length === 0) {
		onEmpty();
		return;
	}
	const streaming = useSessionStore.getState().isStreaming;
	const hasImages = images.length > 0;
	const hasAudios = audios.length > 0;
	const response = streaming
		? hasAudios
			? await window.omp.rpc.abortAndPrompt(text, hasImages ? images : undefined, audios)
			: hasImages
				? await window.omp.rpc.abortAndPrompt(text, images)
				: await window.omp.rpc.abortAndPrompt(text)
		: hasAudios
			? await window.omp.rpc.prompt(text, hasImages ? images : undefined, undefined, audios)
			: hasImages
				? await window.omp.rpc.prompt(text, images)
				: await window.omp.rpc.prompt(text);
	if (!response.success) throw new Error(response.error);
}

/** Abort the active turn and synchronously retire any live retry UI. */
export async function abortActiveTurn(
	rpc: Pick<TabRpc, "abort" | "abortRetry"> = window.omp.rpc,
	tabId?: string | null,
): Promise<RpcResponse> {
	const sessionStore = (tabId ? sessionRuntimeStore<SessionStore>(tabId, "session") : null) ?? useSessionStore;
	const retrying = sessionStore.getState().retryInfo !== null;
	if (retrying) {
		resetRetryPending(tabId ?? undefined);
		sessionStore.setState({ retryInfo: null, awaitingModelSince: null });
		try {
			await rpc.abortRetry();
		} catch {
			// Generic abort below also cancels retry server-side.
		}
	}
	return rpc.abort();
}

/**
 * Write restored draft text into a tab's composer and preserve it if the branch's
 * `TAB_STATUS` session-change push arrives afterwards and replaces the runtime.
 */
function fillComposerAfterBranch(
	tabId: string | null | undefined,
	text: string,
	originSessionId: string | null,
	images?: ImageContent[],
	audios?: AudioContent[],
): void {
	const hasImages = Boolean(images && images.length > 0);
	const hasAudios = Boolean(audios && audios.length > 0);
	if (tabId) {
		const liveSessionId = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId ?? null;
		if (originSessionId && liveSessionId === originSessionId) {
			preserveComposerDraftAcrossSessionChange(tabId, {
				text,
				...(hasImages ? { images } : {}),
				...(hasAudios ? { audios } : {}),
				fromSessionId: originSessionId,
			});
		}
		const composer = sessionRuntimeStore<ComposerStore>(tabId, "composer");
		if (composer) {
			composer.getState().setDraft(text);
			if (hasImages && images) {
				composer.getState().setImages(
					images.map(content => ({
						content,
						preview: `data:${content.mimeType};base64,${content.data}`,
					})),
				);
			}
			if (hasAudios && audios) {
				composer.getState().setAudios(audios.map((content, index) => audioContentToComposerAudio(content, index)));
			}
		}
	}
	const detail: {
		text: string;
		images?: ImageContent[];
		replaceImages?: boolean;
		audios?: AudioContent[];
		replaceAudios?: boolean;
		tabId?: string | null;
	} = { text };
	if (hasImages) {
		detail.images = images;
		detail.replaceImages = true;
	}
	if (hasAudios) {
		detail.audios = audios;
		detail.replaceAudios = true;
	}
	if (tabId !== undefined) detail.tabId = tabId;
	window.dispatchEvent(new CustomEvent("omp:fill-composer", { detail }));
}

/** Branch from a user entry, restoring its draft and refreshing the session. */
export async function branchSessionFromEntry(
	entryId: string,
	targetTabId = useTabsStore.getState().activeTabId,
	rpc?: Pick<TabRpc, "branch">,
): Promise<"branched" | "cancelled"> {
	const tabId = targetTabId;
	const runtime = tabId ? sessionRuntime(tabId) : null;
	const effectiveRpc = rpc ?? (runtime ? createTabRpc(runtime.command) : window.omp.rpc);
	const sessionStore = tabId ? sessionRuntimeStore<SessionStore>(tabId, "session") : null;
	const originSessionId = sessionStore?.getState().sessionId ?? useSessionStore.getState().sessionId;
	const isStreaming = sessionStore?.getState().isStreaming ?? useSessionStore.getState().isStreaming;
	const response = isStreaming ? await effectiveRpc.branch(entryId, true) : await effectiveRpc.branch(entryId);
	if (!response.success) throw new Error(response.error);
	const data = response.data as { cancelled?: boolean; text?: string } | undefined;
	if (data?.cancelled) return "cancelled";
	if (data?.text !== undefined) {
		fillComposerAfterBranch(tabId, data.text, originSessionId);
	}
	await (tabId ? hydrateTabSession(tabId) : hydrateSession());
	return "branched";
}

/** Copy the tree path through one message into an independent session and open it in a new tab. */
export async function forkSessionFromEntryInNewTab(
	entryId: string,
	sourceTabId = useTabsStore.getState().activeTabId,
	rpc: Pick<TabRpc, "forkFrom"> = window.omp.rpc,
): Promise<"opened" | "saved"> {
	const tabs = useTabsStore.getState();
	if (!sourceTabId || tabs.activeTabId !== sourceTabId || useSessionStore.getState().switchPending !== null) {
		throw new Error("The active session changed while preparing the branch");
	}
	const sourceTab = tabs.tabs.find(tab => tab.id === sourceTabId);
	if (!sourceTab) throw new Error("The source session is no longer open");
	const response = await rpc.forkFrom(entryId);
	if (!response.success) throw new Error(response.error);
	const data = response.data as { sessionPath?: string } | undefined;
	if (!data?.sessionPath) throw new Error("fork_from did not return a session path");
	if (useTabsStore.getState().activeTabId !== sourceTabId || useSessionStore.getState().switchPending !== null) {
		return "saved";
	}
	const tabId = await useTabsStore.getState().openTab({
		cwd: sourceTab.cwd,
		sessionPath: data.sessionPath,
		kind: sourceTab.kind,
	});
	return tabId ? "opened" : "saved";
}

/** Locate a transcript message's entry in the active session tree (legacy rows carry no entryId). */
async function resolveMessageEntryId(message: AgentMessage, rpc: Pick<TabRpc, "getSessionTree">): Promise<string> {
	let entryId = message.entryId;
	if (!entryId) {
		const response = await rpc.getSessionTree();
		if (!response.success) throw new Error(response.error);
		const data = response.data as RpcSessionTreeResult | undefined;
		const timestamp =
			typeof message.timestamp === "number" ? message.timestamp : Date.parse(message.timestamp ?? "") || 0;
		const candidates = (data?.tree ?? []).filter(
			(node: RpcSessionTreeNode) => node.onActiveBranch && node.role === message.role,
		);
		const timestampMatches = timestamp === 0 ? [] : candidates.filter(node => node.timestamp === timestamp);
		if (timestampMatches.length === 1) entryId = timestampMatches[0]?.entryId;
		const preview = messagePreview(message);
		const previewMatches = candidates.filter(node => node.textPreview === preview);
		if (!entryId && previewMatches.length === 1) entryId = previewMatches[0]?.entryId;
		if (!entryId && previewMatches.length > 1) {
			const transcript = useMessagesStore.getState().messages;
			const targetIndex = transcript.indexOf(message);
			if (targetIndex >= 0) {
				let occurrence = 0;
				for (let index = 0; index < targetIndex; index++) {
					const candidate = transcript[index];
					if (candidate?.role === message.role && messagePreview(candidate) === preview) occurrence++;
				}
				entryId = previewMatches[occurrence]?.entryId;
			}
		}
	}
	if (!entryId) throw new Error("Could not locate this message in the active session tree");
	return entryId;
}

/** Resolve legacy transcript messages through the active OMP session tree, then fork them. */
export async function forkSessionFromMessageInNewTab(
	message: AgentMessage,
	rpc: Pick<TabRpc, "forkFrom" | "getSessionTree"> = window.omp.rpc,
	sourceTabId = useTabsStore.getState().activeTabId,
): Promise<"opened" | "saved"> {
	if (!sourceTabId || useSessionStore.getState().switchPending !== null) {
		throw new Error("The active session changed while preparing the branch");
	}
	const entryId = await resolveMessageEntryId(message, rpc);
	return forkSessionFromEntryInNewTab(entryId, sourceTabId, rpc);
}

/**
 * Rewind this session to just before a user message and put its text back in
 * the composer to edit and resend — the TUI's double-Esc message selector,
 * reached from the message itself.
 */
export async function editFromMessage(
	message: AgentMessage,
	rpc: Pick<TabRpc, "getSessionTree" | "branch"> = window.omp.rpc,
	tabId = useTabsStore.getState().activeTabId,
): Promise<"branched" | "cancelled"> {
	if (useSessionStore.getState().switchPending !== null) {
		throw new Error("The active session changed while preparing the branch");
	}
	const originSessionId = tabId
		? (sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId ?? null)
		: useSessionStore.getState().sessionId;
	// The bubble may sit in a split pane that is not the focused tab, so the
	// branch, the composer fill, and the reload all address its own tab.
	const response = await rpc.branch(await resolveMessageEntryId(message, rpc), true);
	if (!response.success) throw new Error(response.error);
	const data = response.data as { cancelled?: boolean; text?: string } | undefined;
	if (data?.cancelled) return "cancelled";
	if (data?.text !== undefined) {
		fillComposerAfterBranch(tabId, data.text, originSessionId);
	}
	await (tabId ? hydrateTabSession(tabId) : hydrateSession());
	return "branched";
}

/**
 * Fork/rewind the session to just before a user message and immediately submit
 * the edited text (and preserved image attachments) on the new branch. Used by
 * inline chat-bubble editing so clicking Edit never forks until Send (#103).
 */
export async function resendEditedMessage(
	message: AgentMessage,
	editedText: string,
	images: ImageContent[] = [],
	rpc: Pick<TabRpc, "getSessionTree" | "branch" | "prompt"> = window.omp.rpc,
	tabId = useTabsStore.getState().activeTabId,
	audios: AudioContent[] = [],
): Promise<"sent" | "cancelled"> {
	if (editedText.trim().length === 0 && images.length === 0 && audios.length === 0) {
		throw new Error("Edited message cannot be empty");
	}
	if (useSessionStore.getState().switchPending !== null) {
		throw new Error("The active session changed while preparing the branch");
	}
	const originSession = tabId
		? sessionRuntimeStore<SessionStore>(tabId, "session")?.getState()
		: useSessionStore.getState();
	const originSessionId = originSession?.sessionId ?? null;
	const originCwd = originSession?.cwd ?? "";

	const entryId = await resolveMessageEntryId(message, rpc);
	const branchResponse = await rpc.branch(entryId, true);
	if (!branchResponse.success) throw new Error(branchResponse.error);
	const branchData = branchResponse.data as { cancelled?: boolean; text?: string } | undefined;
	if (branchData?.cancelled) return "cancelled";

	const liveSession = (tabId ? sessionRuntimeStore<SessionStore>(tabId, "session") : null) ?? useSessionStore;
	liveSession.getState().pinTranscriptToBottom();

	const sendPostBranchPrompt = async (): Promise<RpcResponse> => {
		// After `branch`, `TAB_STATUS` can replace the tab runtime at any moment.
		// Route through `commandForTab` when a tab runtime exists so the post-branch
		// prompt is not falsely rejected by the retiring runtime's session-id guard.
		if (
			tabId &&
			sessionRuntime(tabId) &&
			typeof window !== "undefined" &&
			typeof window.omp?.rpc?.commandForTab === "function"
		) {
			return window.omp.rpc.commandForTab(tabId, {
				type: "prompt",
				message: editedText,
				...(images.length > 0 ? { images } : {}),
				...(audios.length > 0 ? { audios } : {}),
			});
		}
		return audios.length > 0
			? rpc.prompt(editedText, images.length > 0 ? images : undefined, undefined, audios)
			: rpc.prompt(editedText, images.length > 0 ? images : undefined);
	};

	try {
		const promptResponse = await sendPostBranchPrompt();
		if (!promptResponse.success) {
			throw new Error(promptResponse.error);
		}
	} catch (cause) {
		// The session already branched; preserve the user's edited prompt in the
		// composer so they can retry without retyping.
		fillComposerAfterBranch(tabId, editedText, originSessionId, images, audios);
		await (tabId ? hydrateTabSession(tabId) : hydrateSession()).catch(() => {});
		throw cause;
	}
	if (editedText.trim()) useInputHistoryStore.getState().record(editedText, originCwd);
	await (tabId ? hydrateTabSession(tabId) : hydrateSession()).catch(() => {});
	return "sent";
}

/** One queued steer/follow-up message pulled back by the dequeue RPC. */
interface DequeuedMessage {
	text: string;
	images?: ImageContent[];
	audios?: AudioContent[];
	mode: "steer" | "followUp";
}

/**
 * Restore queued messages into the composer (TUI app.message.dequeue / Alt+Up
 * parity): the RPC drains every user-authored queued steer/follow-up in their
 * cross-lane enqueue order (oldest first); the last (newest) goes back into
 * the composer for editing — text prepended ahead of any draft, images
 * appended to the image strip — and earlier messages are re-queued through
 * their original delivery lane, in order. `onEmpty` fires when nothing was
 * queued; RPC failures throw for the caller to surface.
 */
export async function restoreQueuedMessages(onEmpty: () => void, tabId?: string | null): Promise<void> {
	const originTabId = tabId ?? useTabsStore.getState().activeTabId;
	const originRuntime = originTabId ? sessionRuntime(originTabId) : null;
	const originRpc = originRuntime ? createTabRpc(originRuntime.command) : focusedTabRpc();
	const response = await originRpc.dequeue();
	if (!response.success) throw new Error(response.error);
	const data = response.data as { messages?: DequeuedMessage[] } | undefined;
	const messages = data?.messages ?? [];
	if (messages.length === 0) {
		onEmpty();
		return;
	}
	const restored = messages[messages.length - 1];
	// Fill the composer first so the message being edited is safe even if a
	// re-queue below fails; pin originTabId so switching tabs mid-await never
	// injects into the wrong composer.
	window.dispatchEvent(
		new CustomEvent("omp:fill-composer", {
			detail: {
				...(originTabId ? { tabId: originTabId } : {}),
				text: restored.text,
				images: restored.images,
				...(restored.audios?.length ? { audios: restored.audios } : {}),
				prepend: true,
			},
		}),
	);
	// Re-queue sequentially through each message's original delivery lane on the pinned origin tab.
	for (const queued of messages.slice(0, -1)) {
		const requeue =
			queued.mode === "steer"
				? queued.audios?.length
					? await originRpc.steer(queued.text, queued.images, queued.audios)
					: await originRpc.steer(queued.text, queued.images)
				: queued.audios?.length
					? await originRpc.followUp(queued.text, queued.images, queued.audios)
					: await originRpc.followUp(queued.text, queued.images);
		if (!requeue.success) throw new Error(requeue.error);
	}
}

/**
 * Clear the conversation context in place (TUI /clear parity via the
 * clear_context RPC): drops the context, keeps the session id and transcript
 * file. Refused with a warning while streaming / a foreground execution runs
 * (server code "busy"); on success rehydrates the transcript + context bar
 * and reports the dropped count. Returns whether the context was cleared.
 */
export async function clearSessionContext(
	rpc: Pick<TabRpc, "clearContext"> = window.omp.rpc,
	hydrate: () => Promise<void> = hydrateSession,
): Promise<boolean> {
	const response = await rpc.clearContext();
	if (!response.success) {
		toast({ variant: "warning", message: response.error });
		return false;
	}
	const data = response.data as { droppedCount?: number } | undefined;
	toast({ variant: "success", message: translate("input.clear.done", { count: data?.droppedCount ?? 0 }) });
	await hydrate();
	return true;
}
