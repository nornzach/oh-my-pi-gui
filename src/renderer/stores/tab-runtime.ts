import { useSyncExternalStore } from "react";
import { extractSlashCommandName, timeoutForCommand } from "../../shared/rpc-client";
import type { AudioContent, ImageContent, RpcCommand, RpcResponse, RpcResponseError } from "../../shared/rpc-types";
import { dropUnreferencedPastes, expandPasteMarkers, hasStoredPastes } from "../lib/paste-blobs";
import { createBtwStore } from "./btw";
import { audioContentToComposerAudio, type ComposerStore, createComposerStore, revokeBlobUrl } from "./composer";
import { createExtensionUiStore } from "./extension-ui";
import { createMessagesStore } from "./messages";
import { createModelStore } from "./model";
import { createPlanApprovalStore } from "./plan-approval";
import { createQueueStore } from "./queue";
import { createSessionStore, type ManualMaintenance, type SessionStore } from "./session";
import {
	activeTabCommand,
	addRuntimeStore,
	allSessionRuntimes,
	deleteSessionRuntime,
	onSessionRuntimeListChange,
	registerSessionRuntime,
	type SessionRuntime,
	sessionRuntime,
	sessionRuntimeStore,
} from "./session-runtime-context";
import { createSettingsStore } from "./settings";
import { createSubagentGraphStore } from "./subagent-graph";
import { createSubagentsStore } from "./subagents";
import { createTodoStore } from "./todo";
import { createToolsStore } from "./tools";

const SESSION_CHANGING_COMMANDS = new Set<RpcCommand["type"]>([
	"new_session",
	"switch_session",
	"branch",
	"fork",
	"handoff",
	"btw_branch",
	"fresh",
	"tan",
	"drop_session",
	"switch_leaf",
	"clear_context",
	"collab_join",
	"collab_leave",
	"plan_approval",
]);

const SESSION_CHANGING_SLASH_COMMANDS = new Set(["new", "fresh", "handoff", "fork", "branch", "tan", "clear"]);

function isSessionChangingCommand(cmd: RpcCommand): boolean {
	if (SESSION_CHANGING_COMMANDS.has(cmd.type)) return true;
	if (cmd.type === "prompt" && typeof cmd.message === "string") {
		const slashName = extractSlashCommandName(cmd.message);
		return slashName !== null && SESSION_CHANGING_SLASH_COMMANDS.has(slashName);
	}
	return false;
}

const LONG_RPC_THRESHOLD_MS = 60_000;
const inFlightLongRpcs = new WeakMap<SessionRuntime, number>();

/** True while the tab's live runtime has an in-flight long RPC (>= 60s timeout or manual maintenance). */
export function hasInFlightLongRpc(tabId: string | null): boolean {
	const runtime = sessionRuntime(tabId);
	return runtime ? (inFlightLongRpcs.get(runtime) ?? 0) > 0 : false;
}

/** Requests that run a long manual maintenance pass with no agent event of its own. */
function manualMaintenanceKind(command: RpcCommand): ManualMaintenance["kind"] | null {
	if (command.type === "compact") return "compact";
	if (command.type === "handoff") return "handoff";
	if (command.type === "plan_approval" && command.approved && command.option === "compact") return "compact";
	return null;
}

function replacedSessionResponse(command: RpcCommand): RpcResponseError {
	return {
		type: "response",
		command: command.type,
		success: false,
		error: "The originating session was replaced or closed. Refresh this view before retrying.",
	};
}

/** Drop every paste blob that is not referenced by another live runtime. */
export function prunePastesExcept(tabId: string | null): void {
	const drafts: string[] = [];
	for (const runtime of allSessionRuntimes()) {
		if (runtime.tabId === tabId) continue;
		const composer = sessionRuntimeStore<ComposerStore>(runtime.tabId, "composer");
		if (composer) drafts.push(composer.getState().draft);
	}
	dropUnreferencedPastes(drafts);
}

export function releaseTabPastes(tabId: string): void {
	prunePastesExcept(tabId);
}

const DRAFT_SYNC_DEBOUNCE_MS = 120;
const DRAFT_SYNC_PASTE_DEBOUNCE_MS = 600;

export function createTabRuntime(tabId: string, composer = createComposerStore()): SessionRuntime {
	let generation = 0;
	const sessionStore = createSessionStore();
	let timer: NodeJS.Timeout | undefined;
	let lastSnapshot: { sessionId: string; draft: string } | undefined;
	const flushDraft = () => {
		clearTimeout(timer);
		const { sessionId, status, collab } = sessionStore.getState();
		if (status !== "ready" || !sessionId || collab?.role === "guest" || sessionRuntime(tabId) !== runtime) return;
		const draft = composer.getState().draft;
		if (lastSnapshot?.sessionId === sessionId && lastSnapshot.draft === draft) return;
		if (!lastSnapshot && !draft) return;
		const snapshot = { sessionId, draft };
		lastSnapshot = snapshot;
		void send({ type: "sync_editor_draft", sessionId, text: expandPasteMarkers(draft) })
			.then(response => {
				if (!response.success && lastSnapshot === snapshot) lastSnapshot = undefined;
			})
			.catch(() => {
				if (lastSnapshot === snapshot) lastSnapshot = undefined;
			});
	};
	const schedule = () => {
		clearTimeout(timer);
		timer = setTimeout(flushDraft, hasStoredPastes() ? DRAFT_SYNC_PASTE_DEBOUNCE_MS : DRAFT_SYNC_DEBOUNCE_MS);
	};
	// The chat's status row shows a manual compaction or handoff for as long as
	// its request is out, however it was started (composer, palette, dialogs).
	const command = async (rpcCommand: RpcCommand, timeoutMs?: number): Promise<RpcResponse> => {
		if (rpcCommand.type === "prompt") flushDraft();
		const kind = manualMaintenanceKind(rpcCommand);
		const isLong = kind !== null || (timeoutMs ?? timeoutForCommand(rpcCommand) ?? 0) >= LONG_RPC_THRESHOLD_MS;
		if (isLong) {
			inFlightLongRpcs.set(runtime, (inFlightLongRpcs.get(runtime) ?? 0) + 1);
		}
		const session = kind ? sessionRuntimeStore<SessionStore>(tabId, "session") : undefined;
		const marker: ManualMaintenance | null = kind && session ? { kind, startedAt: Date.now() } : null;
		if (marker && session) session.setState({ manualMaintenance: marker });
		try {
			return await send(rpcCommand, timeoutMs);
		} finally {
			if (isLong) {
				const remaining = (inFlightLongRpcs.get(runtime) ?? 0) - 1;
				if (remaining > 0) inFlightLongRpcs.set(runtime, remaining);
				else inFlightLongRpcs.delete(runtime);
			}
			if (marker && session && session.getState().manualMaintenance === marker) {
				session.setState({ manualMaintenance: null });
			}
		}
	};
	const send = async (rpcCommand: RpcCommand, timeoutMs?: number): Promise<RpcResponse> => {
		// An old dialog/continuation must not send a mutation to this tab's new owner.
		if (sessionRuntime(tabId) !== runtime) return replacedSessionResponse(rpcCommand);
		const changesSession = isSessionChangingCommand(rpcCommand);
		if (changesSession) generation++;
		const requestGeneration = generation;
		const origin = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId;
		const response =
			typeof window.omp.rpc.commandForTab === "function"
				? await window.omp.rpc.commandForTab(tabId, rpcCommand, timeoutMs)
				: await activeTabCommand(rpcCommand, timeoutMs);
		// Session metadata can retire this runtime before its own lifecycle ACK.
		// Preserve the execution outcome; callers guard any subsequent UI writes.
		if (changesSession) return response;
		if (
			response.success &&
			rpcCommand.type === "prompt" &&
			typeof response.data === "object" &&
			response.data !== null &&
			(response.data as { agentInvoked?: boolean }).agentInvoked === false &&
			sessionRuntime(tabId) === runtime
		) {
			return response;
		}
		if (
			requestGeneration !== generation ||
			sessionRuntime(tabId) !== runtime ||
			(origin && sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId !== origin)
		) {
			return {
				...replacedSessionResponse(rpcCommand),
				code: response.success ? "rpc_delivery_unknown" : response.code,
			};
		}
		return response;
	};

	const runtime: SessionRuntime = { tabId, command, stores: new Map() };
	addRuntimeStore(runtime, "btw", createBtwStore(command));
	addRuntimeStore(runtime, "composer", composer);
	addRuntimeStore(runtime, "extensionUi", createExtensionUiStore());
	addRuntimeStore(runtime, "messages", createMessagesStore());
	addRuntimeStore(runtime, "model", createModelStore(command));
	addRuntimeStore(runtime, "planApproval", createPlanApprovalStore());
	addRuntimeStore(runtime, "queue", createQueueStore(command));
	addRuntimeStore(runtime, "session", sessionStore);
	addRuntimeStore(runtime, "settings", createSettingsStore(command));
	addRuntimeStore(runtime, "subagentGraph", createSubagentGraphStore());
	addRuntimeStore(runtime, "subagents", createSubagentsStore(command));
	addRuntimeStore(runtime, "todo", createTodoStore());
	addRuntimeStore(runtime, "tools", createToolsStore());
	const stopDraft = composer.subscribe((next, previous) => {
		if (next.draft !== previous.draft) schedule();
	});
	const stopSession = sessionStore.subscribe((next, previous) => {
		if (next.sessionId !== previous.sessionId || next.status !== previous.status) schedule();
	});
	runtime.dispose = () => {
		clearTimeout(timer);
		inFlightLongRpcs.delete(runtime);
		stopDraft();
		stopSession();
		if (!runtime.recovering) {
			for (const image of composer.getState().images) revokeBlobUrl(image.preview);
		}
	};
	return registerSessionRuntime(runtime);
}

export function ensureTabRuntime(tabId: string): SessionRuntime {
	return sessionRuntime(tabId) ?? createTabRuntime(tabId);
}

/**
 * The tab's runtime for a provider, re-rendering when it is replaced. A session
 * switch in place replaces it with no other change the caller watches, and a
 * provider left on the old one serves that session's stores (gui#29).
 */
export function useTabRuntime(tabId: string | null): SessionRuntime | null {
	useSyncExternalStore(
		onSessionRuntimeListChange,
		() => sessionRuntime(tabId),
		() => sessionRuntime(tabId),
	);
	return tabId ? ensureTabRuntime(tabId) : null;
}

export interface PendingComposerFill {
	text: string;
	images?: ImageContent[];
	audios?: AudioContent[];
	/** Apply only when the replaced runtime still belonged to this pre-branch session. */
	fromSessionId?: string | null;
}

const pendingComposerFills = new Map<string, PendingComposerFill>();

/**
 * Keep a restored draft alive across an in-place session replacement (such as
 * `branch`, whose `session_info_update` → `TAB_STATUS` can arrive right after
 * the RPC reply and rebuild the tab runtime with a fresh empty composer).
 */
export function preserveComposerDraftAcrossSessionChange(tabId: string, fill: PendingComposerFill): void {
	pendingComposerFills.set(tabId, fill);
}

/** Discard any stashed branch draft for a closed or manually reset tab. */
export function clearPendingComposerFill(tabId: string): void {
	pendingComposerFills.delete(tabId);
}

/** Replace stale session state, retaining unsent input across restarts and staged branch restores. */
export function replaceTabRuntime(tabId: string): SessionRuntime {
	const recovering = sessionRuntime(tabId)?.recovering;
	const previousSessionId = sessionRuntimeStore<SessionStore>(tabId, "session")?.getState().sessionId ?? null;
	const composer = recovering ? sessionRuntimeStore<ComposerStore>(tabId, "composer") : null;
	const pendingFill = pendingComposerFills.get(tabId);
	if (pendingFill) pendingComposerFills.delete(tabId);
	if (!recovering) releaseTabPastes(tabId);
	deleteSessionRuntime(tabId);
	const nextComposer = composer ?? createComposerStore();
	if (
		!composer &&
		pendingFill &&
		(pendingFill.fromSessionId === undefined || pendingFill.fromSessionId === previousSessionId)
	) {
		nextComposer.setState({
			draft: pendingFill.text,
			...(pendingFill.images && pendingFill.images.length > 0
				? {
						images: pendingFill.images.map(content => ({
							content,
							preview: `data:${content.mimeType};base64,${content.data}`,
						})),
					}
				: {}),
			...(pendingFill.audios && pendingFill.audios.length > 0
				? {
						audios: pendingFill.audios.map((content, index) => audioContentToComposerAudio(content, index)),
					}
				: {}),
		});
	}
	const runtime = createTabRuntime(tabId, nextComposer);
	runtime.recovering = recovering;
	return runtime;
}
