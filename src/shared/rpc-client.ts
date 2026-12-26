import type { OmpApi } from "./ipc-types";
import type { SessionModelOverride } from "./model-restore";
import type {
	AudioContent,
	DiscoverProviderModelsParams,
	ImageContent,
	MessagesPage,
	RpcChatConfig,
	RpcCommand,
	RpcDebugParams,
	RpcMcpServerInput,
	RpcMemoryEdit,
	RpcResponse,
	RpcSecurityDispositionStatus,
	RpcSecurityTargetInput,
	RpcSshHostInput,
	ThinkingLevel,
	TodoPhase,
} from "./rpc-types";

export type SessionRpcClient = Omit<OmpApi["rpc"], "commandForTab">;
export type RpcTransport = (command: RpcCommand, timeoutMs?: number) => Promise<RpcResponse>;

/**
 * Commands below resolve only after long-running model, OAuth, transcript, or
 * human-interaction work finishes. The 8s default would report a false
 * timeout while the sidecar keeps mutating state, so these get windows at
 * least as large as their server-side budgets. Fast commands keep the default.
 */
const RPC_COMMAND_TIMEOUTS: Record<string, number> = {
	bash: 660_000,
	eval: 660_000,
	compact: 660_000,
	set_model: 30_000,
	cycle_model: 30_000,
	apply_model_preset: 30_000,
	clear_model_preset: 30_000,
	search_select_query: 30_000,
	export_html: 120_000,
	branch: 120_000,
	handoff: 660_000,
	predict_word: 155_000,
	reload_plugins: 120_000,
	reload: 120_000,
	btw_aside: 60_000,
	btw_inject: 60_000,
	btw_steer: 60_000,
	plan_approval: 660_000,
	switch_leaf: 660_000,
	login: 660_000,
	get_transcript: 30_000,
	get_messages: 30_000,
	get_transcript_page: 30_000,
	// Both reach the provider's reset-credit API.
	list_reset_credits: 60_000,
	redeem_reset_credit: 60_000,
	// Forced usage refresh hits provider endpoints; secrets may trigger OS keychain unlock prompts.
	get_usage: 30_000,
	get_secrets: 30_000,
	save_secret: 60_000,
	delete_secret: 30_000,
};

export function timeoutForCommand(cmd: RpcCommand): number | undefined {
	if (
		(cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up" || cmd.type === "abort_and_prompt") &&
		cmd.audios?.length
	) {
		return 30_000;
	}
	return RPC_COMMAND_TIMEOUTS[cmd.type];
}

const TRANSCRIPT_PAGE_LIMIT = 256;
const TRANSCRIPT_TAIL_PAGE_LIMIT = 128;
const MAX_STALE_CURSOR_RETRIES = 2;

export interface TranscriptPartialPage {
	messages: MessagesPage["messages"];
	totalMessages: number;
	startOffset?: number;
	sessionId?: string;
	bodyRevision?: number;
}

export interface TranscriptFetchOptions {
	afterEntryId?: string;
	expectedSessionId?: string;
	expectedBodyRevision?: number;
	tailLimit?: number;
	onPartialPage?: (page: TranscriptPartialPage) => void;
}

function transcriptPageData(response: RpcResponse): MessagesPage | undefined {
	if (!response.success || typeof response.data !== "object" || response.data === null) return undefined;
	const data = response.data as {
		messages?: unknown;
		nextCursor?: unknown;
		prevCursor?: unknown;
		startOffset?: unknown;
		totalMessages?: unknown;
		sessionId?: unknown;
		bodyRevision?: unknown;
		incremental?: unknown;
		anchorFound?: unknown;
	};
	if (
		!Array.isArray(data.messages) ||
		!Number.isSafeInteger(data.totalMessages) ||
		(data.totalMessages as number) < 0 ||
		(data.nextCursor !== undefined && typeof data.nextCursor !== "string") ||
		(data.prevCursor !== undefined && typeof data.prevCursor !== "string") ||
		(data.startOffset !== undefined &&
			(typeof data.startOffset !== "number" || !Number.isSafeInteger(data.startOffset) || data.startOffset < 0)) ||
		(data.sessionId !== undefined && typeof data.sessionId !== "string") ||
		(data.bodyRevision !== undefined &&
			(typeof data.bodyRevision !== "number" ||
				!Number.isSafeInteger(data.bodyRevision) ||
				data.bodyRevision < 0)) ||
		(data.incremental !== undefined && typeof data.incremental !== "boolean") ||
		(data.anchorFound !== undefined && typeof data.anchorFound !== "boolean")
	)
		return undefined;
	return data as unknown as MessagesPage;
}

/** Entry id of the exact last collected message, so a resume never duplicates an un-id'd tail. */
function trailingEntryIdOf(messages: readonly MessagesPage["messages"][number][]): string | undefined {
	const last = messages[messages.length - 1];
	const id = last?.entryId;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function messageHasStrippedToolCalls(message: MessagesPage["messages"][number]): boolean {
	return (
		message.role === "assistant" &&
		"strippedToolCalls" in message &&
		typeof (message as { strippedToolCalls?: unknown }).strippedToolCalls === "number" &&
		((message as { strippedToolCalls?: number }).strippedToolCalls ?? 0) > 0
	);
}

async function fetchTranscript(
	transport: RpcTransport,
	options?: TranscriptFetchOptions,
	allowFullFallback = true,
): Promise<RpcResponse> {
	const legacy = () => transport({ type: "get_transcript" });
	const fallbackFull = () => (allowFullFallback ? fetchTranscript(transport, undefined, false) : legacy());
	const requestedAnchor = options?.afterEntryId && options.afterEntryId.length > 0 ? options.afterEntryId : undefined;
	const useTailFirst = !requestedAnchor && typeof options?.onPartialPage === "function";
	let staleRetries = 0;

	let page = await transport({
		type: "get_transcript_page",
		limit: useTailFirst ? (options?.tailLimit ?? TRANSCRIPT_TAIL_PAGE_LIMIT) : TRANSCRIPT_PAGE_LIMIT,
		...(useTailFirst ? { tail: true } : {}),
		...(requestedAnchor
			? {
					afterEntryId: requestedAnchor,
					...(options?.expectedSessionId ? { expectedSessionId: options.expectedSessionId } : {}),
					...(options?.expectedBodyRevision !== undefined
						? { expectedBodyRevision: options.expectedBodyRevision }
						: {}),
				}
			: {}),
	});
	if (!page.success) {
		// Never degrade a transient session_busy into an unbounded monolithic get_transcript frame.
		if (page.code === "session_busy") return page;
		return legacy();
	}

	const firstData = transcriptPageData(page);
	if (!firstData) return legacy();

	// Fast-tail path: if the sidecar honored `tail: true` and returned earlier pages via
	// `prevCursor`, paint the tail page immediately and backfill earlier pages backward.
	// Older sidecars that ignore `tail: true` return `nextCursor` without `prevCursor`
	// and fall seamlessly into the standard forward loop below.
	if (useTailFirst && firstData.prevCursor && (firstData.startOffset ?? 1) > 0) {
		options?.onPartialPage?.({
			messages: firstData.messages,
			totalMessages: firstData.totalMessages,
			startOffset: firstData.startOffset,
			sessionId: firstData.sessionId,
			bodyRevision: firstData.bodyRevision,
		});
		const totalMessages = firstData.totalMessages;
		const snapshotSessionId = firstData.sessionId;
		const snapshotBodyRevision = firstData.bodyRevision;
		const chunks: MessagesPage["messages"][] = [firstData.messages];
		const seenCursors = new Set<string>();
		let prevCursor: string | undefined = firstData.prevCursor;
		while (prevCursor) {
			if (seenCursors.has(prevCursor)) return fallbackFull();
			seenCursors.add(prevCursor);
			page = await transport({ type: "get_transcript_page", cursor: prevCursor, limit: TRANSCRIPT_PAGE_LIMIT });
			if (!page.success) {
				if (page.code === "session_busy") return page;
				return fallbackFull();
			}
			const data = transcriptPageData(page);
			if (
				!data ||
				data.totalMessages !== totalMessages ||
				data.sessionId !== snapshotSessionId ||
				data.bodyRevision !== snapshotBodyRevision
			) {
				return fallbackFull();
			}
			chunks.push(data.messages);
			prevCursor = data.prevCursor;
		}
		const messages: MessagesPage["messages"] = [];
		for (let i = chunks.length - 1; i >= 0; i -= 1) {
			messages.push(...chunks[i]!);
		}
		if (messages.length !== totalMessages) return fallbackFull();
		return {
			id: page.id,
			type: "response",
			command: "get_transcript",
			success: true,
			data: {
				messages,
				...(snapshotSessionId !== undefined ? { sessionId: snapshotSessionId } : {}),
				...(snapshotBodyRevision !== undefined ? { bodyRevision: snapshotBodyRevision } : {}),
			},
		};
	}

	const isIncremental = Boolean(requestedAnchor && firstData.incremental === true && firstData.anchorFound === true);
	const messages: MessagesPage["messages"] = [];
	const seenCursors = new Set<string>();
	let totalMessages: number | undefined;
	let snapshotSessionId = firstData.sessionId;
	let snapshotBodyRevision = firstData.bodyRevision;
	let currentData: MessagesPage | undefined = firstData;

	for (;;) {
		if (
			!currentData ||
			(!isIncremental && totalMessages !== undefined && totalMessages !== currentData.totalMessages)
		) {
			return legacy();
		}
		totalMessages = currentData.totalMessages;
		if (currentData.sessionId !== undefined) snapshotSessionId = currentData.sessionId;
		if (currentData.bodyRevision !== undefined) snapshotBodyRevision = currentData.bodyRevision;
		messages.push(...currentData.messages);
		const cursor = currentData.nextCursor;
		if (!cursor) {
			if (isIncremental) {
				return {
					id: page.id,
					type: "response",
					command: "get_transcript",
					success: true,
					data: {
						messages,
						...(snapshotSessionId !== undefined ? { sessionId: snapshotSessionId } : {}),
						...(snapshotBodyRevision !== undefined ? { bodyRevision: snapshotBodyRevision } : {}),
						incremental: true,
						anchorEntryId: requestedAnchor,
					},
				};
			}
			if (messages.length !== totalMessages) return legacy();
			return {
				id: page.id,
				type: "response",
				command: "get_transcript",
				success: true,
				data: {
					messages,
					...(snapshotSessionId !== undefined ? { sessionId: snapshotSessionId } : {}),
					...(snapshotBodyRevision !== undefined ? { bodyRevision: snapshotBodyRevision } : {}),
				},
			};
		}
		if (seenCursors.has(cursor)) return legacy();
		seenCursors.add(cursor);
		page = await transport({ type: "get_transcript_page", cursor, limit: TRANSCRIPT_PAGE_LIMIT });
		if (!page.success) {
			// A live turn can commit a new entry between pages and invalidate the cursor.
			// Resume incrementally only when no collected message carries strippedToolCalls
			// (a toolResult commit can retroactively restore toolCall blocks on an earlier
			// stripped assistant message, which requires a clean full paged fetch).
			if (page.code === "stale_cursor" && staleRetries < MAX_STALE_CURSOR_RETRIES) {
				const resumeAnchor = messages.length === 0 ? requestedAnchor : trailingEntryIdOf(messages);
				if (!resumeAnchor || messages.some(messageHasStrippedToolCalls)) return fallbackFull();
				staleRetries += 1;
				seenCursors.clear();
				totalMessages = undefined;
				page = await transport({
					type: "get_transcript_page",
					limit: TRANSCRIPT_PAGE_LIMIT,
					afterEntryId: resumeAnchor,
					...(snapshotSessionId !== undefined ? { expectedSessionId: snapshotSessionId } : {}),
					...(snapshotBodyRevision !== undefined ? { expectedBodyRevision: snapshotBodyRevision } : {}),
				});
				const resumed = transcriptPageData(page);
				if (!page.success) {
					if (page.code === "session_busy") return page;
					return fallbackFull();
				}
				if (resumed?.incremental !== true || resumed.anchorFound !== true) {
					return fallbackFull();
				}
				currentData = resumed;
				continue;
			}
			if (page.code === "session_busy") return page;
			return fallbackFull();
		}
		currentData = transcriptPageData(page);
	}
}

/** Fetch a transcript starting from the newest tail page (1 RTT first paint), backfilling older pages backward. */
export function getTranscriptTail(
	transport: RpcTransport,
	options?: {
		limit?: number;
		afterEntryId?: string;
		expectedSessionId?: string;
		expectedBodyRevision?: number;
		onPartialPage?: (page: TranscriptPartialPage) => void;
	},
): Promise<RpcResponse> {
	return fetchTranscript(transport, {
		afterEntryId: options?.afterEntryId,
		expectedSessionId: options?.expectedSessionId,
		expectedBodyRevision: options?.expectedBodyRevision,
		tailLimit: options?.limit,
		onPartialPage: options?.onPartialPage ?? (() => {}),
	});
}

/** One wire adapter shared by preload and task-bound renderer clients. */
export function createSessionRpcClient(transport: RpcTransport): SessionRpcClient {
	const rpcCommand: RpcTransport = (command, timeoutMs) => transport(command, timeoutMs ?? timeoutForCommand(command));
	return {
		command: rpcCommand,
		getState: () => rpcCommand({ type: "get_state" }),
		prompt: (
			message: string,
			images?: ImageContent[],
			streamingBehavior?: "steer" | "followUp",
			audios?: AudioContent[],
		) => rpcCommand({ type: "prompt", message, images, ...(audios?.length ? { audios } : {}), streamingBehavior }),
		steer: (message: string, images?: ImageContent[], audios?: AudioContent[]) =>
			rpcCommand({ type: "steer", message, images, ...(audios?.length ? { audios } : {}) }),
		followUp: (message: string, images?: ImageContent[], audios?: AudioContent[]) =>
			rpcCommand({ type: "follow_up", message, images, ...(audios?.length ? { audios } : {}) }),
		abort: () => rpcCommand({ type: "abort" }),
		abortCompaction: () => rpcCommand({ type: "abort_compaction" }),
		resume: () => rpcCommand({ type: "resume" }),
		abortAndPrompt: (message: string, images?: ImageContent[], audios?: AudioContent[]) =>
			rpcCommand({
				type: "abort_and_prompt",
				message,
				...(images?.length ? { images } : {}),
				...(audios?.length ? { audios } : {}),
			}),
		newSession: (parentSession?: string) => rpcCommand({ type: "new_session", parentSession }),
		dropSession: () => rpcCommand({ type: "drop_session" }),
		switchSession: (sessionPath: string, model?: SessionModelOverride) =>
			rpcCommand({ type: "switch_session", sessionPath, ...model }),
		branch: (entryId: string, interrupt?: boolean) => rpcCommand({ type: "branch", entryId, interrupt }),
		fork: () => rpcCommand({ type: "fork" }),
		eval: (code: string, language?: "python" | "js" | "ruby" | "julia", excluded?: boolean) =>
			rpcCommand({ type: "eval", code, language, excluded }),
		abortEval: () => rpcCommand({ type: "abort_eval" }),
		dequeue: () => rpcCommand({ type: "dequeue" }),
		getQueue: () => rpcCommand({ type: "get_queue" }),
		queueEdit: (queueId: string, text: string) => rpcCommand({ type: "queue_edit", queueId, text }),
		queueRemove: (queueId: string) => rpcCommand({ type: "queue_remove", queueId }),
		queueMove: (queueId: string, toIndex: number, toLane?: "steering" | "followUp") =>
			rpcCommand({ type: "queue_move", queueId, toIndex, toLane }),
		queueClear: (lane?: "steering" | "followUp") => rpcCommand({ type: "queue_clear", lane }),
		setModel: (
			provider: string,
			modelId: string,
			options?: { thinkingLevel?: ThinkingLevel | "auto"; role?: string },
		) =>
			rpcCommand({
				type: "set_model",
				provider,
				modelId,
				...(options?.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
				...(options?.role !== undefined ? { role: options.role } : {}),
			}),
		getModelPicker: (query?: string, limit?: number) =>
			rpcCommand({
				type: "get_model_picker",
				...(query !== undefined ? { query } : {}),
				...(limit !== undefined ? { limit } : {}),
			}),
		cycleModel: (direction?: "forward" | "backward") => rpcCommand({ type: "cycle_model", direction }),
		retry: () => rpcCommand({ type: "retry" }),
		clearContext: () => rpcCommand({ type: "clear_context" }),
		abortSubagent: (agentId: string) => rpcCommand({ type: "abort_subagent", agentId }),
		reviveSubagent: (agentId: string) => rpcCommand({ type: "revive_subagent", agentId }),
		writeLocalPaste: (content: string) => rpcCommand({ type: "write_local_paste", content }),
		getActiveTools: () => rpcCommand({ type: "get_active_tools" }),
		setPrewalk: (enabled: boolean) => rpcCommand({ type: "set_prewalk", enabled }),
		fresh: () => rpcCommand({ type: "fresh" }),
		shakeContext: (mode: "elide" | "images" | "thinking") => rpcCommand({ type: "shake_context", mode }),
		reloadPlugins: () => rpcCommand({ type: "reload_plugins" }),
		reload: (options?: { keep?: boolean; tree?: boolean }) => rpcCommand({ type: "reload", ...options }),
		btwSteer: (recordId: string) => rpcCommand({ type: "btw_steer", recordId }),
		btwAside: (question: string, images?: ImageContent[]) =>
			rpcCommand({ type: "btw_aside", question, ...(images?.length ? { images } : {}) }),
		setForceTool: (payload: { tool: string } | { clear: true }) => rpcCommand({ type: "set_force_tool", ...payload }),
		getForceTool: () => rpcCommand({ type: "get_force_tool" }),
		listForeignSessions: (source: "claude" | "codex") =>
			rpcCommand({ type: "list_foreign_sessions", source }, 60_000),
		importForeignSession: (source: "claude" | "codex", foreignId: string) =>
			rpcCommand({ type: "import_foreign_session", source, foreignId }, 120_000),
		forkFrom: (entryId: string) => rpcCommand({ type: "fork_from", entryId }),
		switchLeaf: (entryId: string, options?: { summarize?: boolean; customInstructions?: string }) =>
			rpcCommand({ type: "switch_leaf", entryId, ...options }),
		resumeAfterAskReanswer: () => rpcCommand({ type: "resume_after_ask_reanswer" }),
		getCommandArgCompletions: (command: string, prefix: string) =>
			rpcCommand({ type: "get_command_arg_completions", command, prefix }),
		mcpAdd: (name: string, config: RpcMcpServerInput, scope?: "user" | "project") =>
			rpcCommand({ type: "mcp_add", name, config, scope }, 60_000),
		mcpUpdate: (
			name: string,
			config: RpcMcpServerInput,
			options?: { scope?: "user" | "project"; targetName?: string },
		) =>
			rpcCommand(
				{
					type: "mcp_update",
					name,
					config,
					...(options?.scope ? { scope: options.scope } : {}),
					...(options?.targetName ? { targetName: options.targetName } : {}),
				},
				60_000,
			),
		mcpTest: (probe: { name?: string; config?: RpcMcpServerInput }) =>
			rpcCommand({ type: "mcp_test", ...probe }, 60_000),
		mcpReauth: (name: string) => rpcCommand({ type: "mcp_reauth", name }, 360_000),
		mcpReauthCancel: (name: string) => rpcCommand({ type: "mcp_reauth_cancel", name }, 10_000),
		marketplaceAction: (payload: {
			action: "add" | "remove" | "update" | "install" | "uninstall" | "upgrade" | "list_available";
			marketplace?: string;
			plugin?: string;
			source?: string;
			scope?: "user" | "project";
		}) => rpcCommand({ type: "marketplace_action", ...payload }, 180_000),
		getPluginDetail: (pluginId: string, scope?: "user" | "project") =>
			rpcCommand({ type: "get_plugin_detail", pluginId, ...(scope ? { scope } : {}) }, 30_000),
		setPluginFeatures: (pluginId: string, features: string[], scope?: "user" | "project") =>
			rpcCommand({ type: "set_plugin_features", pluginId, features, ...(scope ? { scope } : {}) }),
		setPluginSetting: (pluginId: string, key: string, value: unknown, scope?: "user" | "project") =>
			rpcCommand({ type: "set_plugin_setting", pluginId, key, value, ...(scope ? { scope } : {}) }),
		deletePluginSetting: (pluginId: string, key: string, scope?: "user" | "project") =>
			rpcCommand({ type: "delete_plugin_setting", pluginId, key, ...(scope ? { scope } : {}) }),
		getDirectories: () => rpcCommand({ type: "get_directories" }),
		addDirectory: (path: string) => rpcCommand({ type: "add_directory", path }),
		removeDirectory: (path: string) => rpcCommand({ type: "remove_directory", path }),
		moveSession: (path: string) => rpcCommand({ type: "move_session", path }, 30_000),
		getGitStatus: () => rpcCommand({ type: "get_git_status" }),
		getGitChanges: () => rpcCommand({ type: "get_git_changes" }),
		getGitDiff: path => rpcCommand({ type: "get_git_diff", path }),
		getGitlabDiffSlice: url => rpcCommand({ type: "get_gitlab_diff_slice", url }, 30_000),
		// Worktree mutations are background RPC commands — generous timeouts for
		// large repos (git worktree add copies the index, remove walks the tree).
		worktreeCreate: (name: string, options?: { baseCwd?: string; baseRef?: "HEAD" | "default" }) =>
			rpcCommand({ type: "worktree_create", name, baseCwd: options?.baseCwd, baseRef: options?.baseRef }, 120_000),
		worktreeRemove: (path: string, force?: boolean) => rpcCommand({ type: "worktree_remove", path, force }, 60_000),
		// PR Center (plan/21): all network ops, background dispatched sidecar-side.
		prRepo: () => rpcCommand({ type: "pr_repo" }),
		prList: (state?: "open" | "closed" | "merged" | "all", limit?: number) =>
			rpcCommand({ type: "pr_list", state, limit }, 60_000),
		prGet: (number: number) => rpcCommand({ type: "pr_get", number }, 60_000),
		prDiff: (number: number, path: string) => rpcCommand({ type: "pr_diff", number, path }, 60_000),
		prDraft: (options?: { base?: string; head?: string }) =>
			rpcCommand({ type: "pr_draft", base: options?.base, head: options?.head }, 180_000),
		prCreate: (input: { title: string; body: string; base?: string; head?: string; draft?: boolean }) =>
			rpcCommand({ type: "pr_create", ...input }, 120_000),
		prCheckout: (number: number) => rpcCommand({ type: "pr_checkout", number }, 180_000),
		liveStart: (options?: { voice?: string; instructions?: string }) =>
			rpcCommand({ type: "live_start", ...options }, 60_000),
		liveMute: (muted?: boolean) => rpcCommand({ type: "live_mute", muted }),
		liveStop: () => rpcCommand({ type: "live_stop" }, 30_000),
		// Start waits on the model (a first use may download it); stop waits on the final words.
		dictationStart: () => rpcCommand({ type: "host_dictation_start" }, 30 * 60_000),
		dictationAudio: (pcm16Base64: string) => rpcCommand({ type: "host_dictation_audio", pcm16Base64 }),
		dictationStop: () => rpcCommand({ type: "host_dictation_stop" }, 120_000),
		dictationCancel: () => rpcCommand({ type: "host_dictation_cancel" }),
		debug: (params: RpcDebugParams) => rpcCommand({ type: "debug", params }, 120_000),
		collabStart: (relayUrl?: string, view?: boolean) => rpcCommand({ type: "collab_start", relayUrl, view }, 60_000),
		collabJoin: (link: string) => rpcCommand({ type: "collab_join", link }, 120_000),
		collabLeave: () => rpcCommand({ type: "collab_leave" }, 60_000),
		getCollabState: () => rpcCommand({ type: "get_collab_state" }),
		getAvailableModels: (forceRefresh?: boolean) => rpcCommand({ type: "get_available_models", forceRefresh }),
		discoverProviderModels: (params: DiscoverProviderModelsParams) =>
			rpcCommand({ type: "discover_provider_models", ...params }, 30_000),
		setThinkingLevel: (level: ThinkingLevel | "auto") => rpcCommand({ type: "set_thinking_level", level }),
		cycleThinkingLevel: () => rpcCommand({ type: "cycle_thinking_level" }),
		setFastMode: (enabled: boolean, ultrafast?: boolean) => rpcCommand({ type: "set_fast_mode", enabled, ultrafast }),
		setSlowMode: (enabled: boolean) => rpcCommand({ type: "set_slow_mode", enabled }),
		setSamplingOverride: (parameter: "temperature" | "topP" | "topK", value: number | null) =>
			rpcCommand({ type: "set_sampling_override", parameter, value }),
		getSessionOAuthAccounts: () => rpcCommand({ type: "get_session_oauth_accounts" }),
		setSessionOAuthAccount: (credentialId: number | null) =>
			rpcCommand({ type: "set_session_oauth_account", credentialId }),
		setSteeringMode: (mode: "all" | "one-at-a-time") => rpcCommand({ type: "set_steering_mode", mode }),
		setFollowUpMode: (mode: "all" | "one-at-a-time") => rpcCommand({ type: "set_follow_up_mode", mode }),
		setInterruptMode: (mode: "immediate" | "wait") => rpcCommand({ type: "set_interrupt_mode", mode }),
		compact: (customInstructions?: string) => rpcCommand({ type: "compact", customInstructions }),
		setAutoCompaction: (enabled: boolean) => rpcCommand({ type: "set_auto_compaction", enabled }),
		setAutoRetry: (enabled: boolean) => rpcCommand({ type: "set_auto_retry", enabled }),
		abortRetry: () => rpcCommand({ type: "abort_retry" }),
		bash: (command: string, excluded?: boolean) =>
			rpcCommand({ type: "bash", command, excludeFromContext: excluded }),
		abortBash: () => rpcCommand({ type: "abort_bash" }),
		getSessionStats: () => rpcCommand({ type: "get_session_stats" }),
		setSessionPinned: (sessionId: string, pinned: boolean) =>
			rpcCommand({ type: "set_session_pinned", sessionId, pinned }),
		getChatConfig: () => rpcCommand({ type: "get_chat_config" }),
		setChatConfig: (config: Partial<RpcChatConfig>) => rpcCommand({ type: "set_chat_config", config }),
		exportHtml: (outputPath?: string) => rpcCommand({ type: "export_html", outputPath }),
		getBranchMessages: () => rpcCommand({ type: "get_branch_messages" }),
		getLastAssistantText: () => rpcCommand({ type: "get_last_assistant_text" }),
		getCopyTargets: () => rpcCommand({ type: "get_copy_targets" }),
		setSessionName: (name: string) => rpcCommand({ type: "set_session_name", name }),
		setEntryLabel: (entryId: string, label?: string) => rpcCommand({ type: "set_entry_label", entryId, label }),
		handoff: (customInstructions?: string, local?: boolean) =>
			rpcCommand({ type: "handoff", customInstructions, ...(local !== undefined ? { local } : {}) }),
		getMessages: () => rpcCommand({ type: "get_messages" }),
		getMessagesPage: (cursor?: string, limit?: number, tail?: boolean) =>
			rpcCommand({ type: "get_messages_page", cursor, limit, ...(tail !== undefined ? { tail } : {}) }),
		getLoginProviders: () => rpcCommand({ type: "get_login_providers" }),
		login: (providerId: string) => rpcCommand({ type: "login", providerId }),
		setApiKey: (providerId: string, apiKey: string) => rpcCommand({ type: "set_api_key", providerId, apiKey }),
		getLogoutAccounts: (providerId: string) => rpcCommand({ type: "get_logout_accounts", providerId }),
		logout: (providerId: string, credentialId: number, action: "sign-out-local" | "disconnect" = "sign-out-local") =>
			rpcCommand({ type: "logout", providerId, credentialId, action }),
		getUsage: (force?: boolean) => rpcCommand({ type: "get_usage", ...(force ? { force: true } : {}) }),
		getSettingsSchema: () => rpcCommand({ type: "get_settings_schema" }),
		reviewForeignConfig: (choices?: Record<string, "copy" | "symlink" | "skip">) =>
			rpcCommand({ type: "review_foreign_config", choices }),
		getMentionCandidates: (token: string) => rpcCommand({ type: "get_mention_candidates", token }),
		getInternalUrlCandidates: (token: string) => rpcCommand({ type: "get_internal_url_candidates", token }),
		cancelJob: (jobId: string) => rpcCommand({ type: "cancel_job", jobId }),
		setCacheWarming: (mode: "off" | "streaming" | "idle") => rpcCommand({ type: "set_cache_warming", mode }),
		getSessionLease: (sessionIds: string[]) => rpcCommand({ type: "get_session_lease", sessionIds }),
		browserHostStop: () => rpcCommand({ type: "browser_host_stop" }),
		predictWord: (text: string, cursor: number) => rpcCommand({ type: "predict_word", text, cursor }),
		predictWordFeedback: (text: string, cursor: number, suggestion: string, accepted: boolean) =>
			rpcCommand({ type: "predict_word_feedback", text, cursor, suggestion, accepted }),
		getAtomRefs: () => rpcCommand({ type: "get_atom_refs" }),
		getSecrets: () => rpcCommand({ type: "get_secrets" }),
		saveSecret: (payload: { name?: string; value: string; ephemeral?: boolean; overwrite?: boolean }) =>
			rpcCommand({ type: "save_secret", ...payload }),
		deleteSecret: (name: string) => rpcCommand({ type: "delete_secret", name }),
		getWorkspacePresets: (cwd: string) => rpcCommand({ type: "get_workspace_presets", cwd }),
		getSettings: (paths?: string[]) => rpcCommand({ type: "get_settings", paths }),
		setSetting: (path: string, value: unknown, scope?: "global" | "runtime") =>
			rpcCommand({ type: "set_setting", path, value, ...(scope ? { scope } : {}) }),
		getProviders: (forceRefresh?: boolean) => rpcCommand({ type: "get_providers", forceRefresh }),
		setPlanMode: (enabled: boolean) => rpcCommand({ type: "set_plan_mode", enabled }),
		getPlanMode: () => rpcCommand({ type: "get_plan_mode" }),
		setPreciseMode: (enabled: boolean) => rpcCommand({ type: "set_precise_mode", enabled }),
		getPreciseMode: () => rpcCommand({ type: "get_precise_mode" }),
		cancelPendingColdCompaction: () => rpcCommand({ type: "cancel_pending_cold_compaction" }),
		searchSelectQuery: (requestId: string, query: string, cursor?: string) =>
			rpcCommand({ type: "search_select_query", requestId, query, ...(cursor ? { cursor } : {}) }),
		getModelRoles: async () => {
			const res = await rpcCommand({ type: "get_model_roles", deduplicatePools: true });
			if (res.success && res.data && typeof res.data === "object") {
				const data = res.data as {
					roles?: Array<{ candidates?: unknown[]; candidatePool?: string }>;
					candidatePools?: Record<string, unknown[]>;
				};
				if (data.candidatePools && Array.isArray(data.roles)) {
					const pools = data.candidatePools;
					data.roles = data.roles.map(role =>
						(!role.candidates || role.candidates.length === 0) && role.candidatePool && pools[role.candidatePool]
							? { ...role, candidates: pools[role.candidatePool]! }
							: role,
					);
				}
			}
			return res;
		},
		setModelRole: (role: string, modelId: string | null, thinkingLevel?: ThinkingLevel | "auto") =>
			rpcCommand({ type: "set_model_role", role, modelId, thinkingLevel }),
		getModelPresets: () => rpcCommand({ type: "get_model_presets" }),
		applyModelPreset: (name: string) => rpcCommand({ type: "apply_model_preset", name }),
		saveModelPreset: (name: string) => rpcCommand({ type: "save_model_preset", name }),
		clearModelPreset: () => rpcCommand({ type: "clear_model_preset" }),
		deleteModelPreset: (name: string) => rpcCommand({ type: "delete_model_preset", name }),
		getModelRoleMetadata: () => rpcCommand({ type: "get_model_role_metadata" }),
		getAvailableCommands: () => rpcCommand({ type: "get_available_commands" }),
		getSkills: () => rpcCommand({ type: "get_skills" }),
		getSkillDetail: (name: string) => rpcCommand({ type: "get_skill_detail", name }),
		getAgentDefinitions: () => rpcCommand({ type: "get_agent_definitions" }),
		getHooks: () => rpcCommand({ type: "get_hooks" }),
		getMcpServers: () => rpcCommand({ type: "get_mcp_servers" }),
		getGuiThemes: () => rpcCommand({ type: "get_gui_themes" }),
		getPlugins: () => rpcCommand({ type: "get_plugins" }),
		getMarketplaces: () => rpcCommand({ type: "get_marketplaces" }),
		getPromptTemplates: () => rpcCommand({ type: "get_prompt_templates" }),
		getMemoryReport: () => rpcCommand({ type: "get_memory_report" }),
		getMemoryOverview: (cwd?: string) => rpcCommand({ type: "get_memory_overview", cwd }),
		getMemoryActivity: (cwd?: string) => rpcCommand({ type: "get_memory_activity", cwd }),
		editMemory: (edit: RpcMemoryEdit, cwd?: string) => rpcCommand({ type: "edit_memory", edit, cwd }, 30_000),
		updateMemory: (cwd?: string, minIdleMinutes?: number) =>
			rpcCommand({ type: "update_memory", cwd, minIdleMinutes }),
		getSecurityDashboard: () => rpcCommand({ type: "get_security_dashboard" }, 60_000),
		getSecurityScan: (scanId: string) => rpcCommand({ type: "get_security_scan", scanId }, 30_000),
		securityStart: (target: RpcSecurityTargetInput) => rpcCommand({ type: "security_start", target }, 120_000),
		securityCancel: (operationId: string) => rpcCommand({ type: "security_cancel", operationId }),
		securityValidate: (scanId: string, findingId: string) =>
			rpcCommand({ type: "security_validate", scanId, findingId }, 30_000),
		securitySetDisposition: (
			scanId: string,
			findingId: string,
			status: RpcSecurityDispositionStatus,
			rationale?: string,
		) => rpcCommand({ type: "security_set_disposition", scanId, findingId, status, rationale }),
		getSshHosts: () => rpcCommand({ type: "get_ssh_hosts" }, 30_000),
		sshManage: (payload: {
			action: "create" | "update" | "delete";
			scope: "user" | "project";
			name: string;
			previousName?: string;
			previousScope?: "user" | "project";
			host?: RpcSshHostInput;
		}) => rpcCommand({ type: "ssh_manage", ...payload }, 30_000),
		sshTest: (host: RpcSshHostInput & { name: string }) => rpcCommand({ type: "ssh_test", host }, 60_000),
		getOmpUpdate: () => rpcCommand({ type: "get_omp_update" }, 60_000),
		getContextReport: () => rpcCommand({ type: "get_context_report" }),
		// Uploads + seals the session snapshot to the share server — network-bound.
		previewShareSession: () => rpcCommand({ type: "preview_share_session" }),
		shareSession: snapshotId => rpcCommand({ type: "share_session", snapshotId }, 120_000),
		getJobs: () => rpcCommand({ type: "get_jobs" }),
		getSessionTree: () => rpcCommand({ type: "get_session_tree" }),
		getThemes: () => rpcCommand({ type: "get_themes" }),
		getThemeColors: (name: string) => rpcCommand({ type: "get_theme_colors", name }),
		getTranscript: (options?: TranscriptFetchOptions) => fetchTranscript(rpcCommand, options),
		planApproval: (
			approved: boolean,
			option?: "execute" | "compact" | "keep_context" | "save",
			feedback?: string,
			savePath?: string,
		) => rpcCommand({ type: "plan_approval", approved, option, feedback, savePath }),
		getVibeMode: () => rpcCommand({ type: "get_vibe_mode" }),
		setVibeMode: (enabled: boolean) => rpcCommand({ type: "set_vibe_mode", enabled }),
		getGoal: () => rpcCommand({ type: "get_goal" }),
		guidedGoal: (initial?: string) => rpcCommand({ type: "guided_goal", initial }),
		setAgentsPaused: (enabled: boolean) => rpcCommand({ type: "set_agents_paused", enabled }),
		getScheduledPrompts: () => rpcCommand({ type: "get_scheduled_prompts" }),
		schedulePrompt: (args: { text: string; when?: string; dueAt?: number }) =>
			rpcCommand({ type: "schedule_prompt", ...args }),
		cancelScheduledPrompt: (args: { promptId?: number; all?: boolean }) =>
			rpcCommand({ type: "cancel_scheduled_prompt", ...args }),
		setGoal: (args: { objective?: string; tokenBudget?: number | null; action?: "pause" | "resume" | "drop" }) =>
			rpcCommand({ type: "set_goal", ...args }),
		btw: (question: string, options?: { recordId?: string; inject?: boolean; images?: ImageContent[] }) =>
			rpcCommand({
				type: "btw",
				question,
				...(options?.recordId !== undefined ? { recordId: options.recordId } : {}),
				...(options?.inject !== undefined ? { inject: options.inject } : {}),
				...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
			}),
		btwBranch: () => rpcCommand({ type: "btw_branch" }),
		tan: (work: string) => rpcCommand({ type: "tan", work }),
		omfg: (complaint: string) => rpcCommand({ type: "omfg", complaint }),
		getLoopMode: () => rpcCommand({ type: "get_loop_mode" }),
		setLoopMode: (enabled: boolean, args?: string) => rpcCommand({ type: "set_loop_mode", enabled, args }),
		setSkillEnabled: (name: string, enabled: boolean) => rpcCommand({ type: "set_skill_enabled", name, enabled }),
		manageSkill: (args: {
			action: "create" | "update" | "delete";
			name: string;
			description?: string;
			body?: string;
		}) => rpcCommand({ type: "manage_skill", ...args }),
		setHookEnabled: (hookId: string, enabled: boolean) => rpcCommand({ type: "set_hook_enabled", hookId, enabled }),
		setPluginEnabled: (pluginId: string, enabled: boolean, scope?: "user" | "project") =>
			rpcCommand({ type: "set_plugin_enabled", pluginId, enabled, scope }),
		mcpAction: (name: string, action: "enable" | "disable" | "reconnect" | "remove", scope?: "user" | "project") =>
			rpcCommand({ type: "mcp_action", name, action, scope }),
		setTodos: (phases: TodoPhase[]) => rpcCommand({ type: "set_todos", phases }),
		setSubagentSubscription: (level: "off" | "progress" | "events") =>
			rpcCommand({ type: "set_subagent_subscription", level }),
		getSubagents: () => rpcCommand({ type: "get_subagents" }),
		getSubagentMessages: (
			subagentId?: string,
			sessionFile?: string,
			fromByte?: number,
			options?: { includeEntries?: boolean; maxBytes?: number },
		) =>
			rpcCommand({
				type: "get_subagent_messages",
				subagentId,
				sessionFile,
				fromByte,
				...(options?.includeEntries !== undefined ? { includeEntries: options.includeEntries } : {}),
				...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
			}),
		setHostTools: (tools: unknown[]) => rpcCommand({ type: "set_host_tools", tools: tools as never }),
		setHostUriSchemes: (schemes: unknown[]) =>
			rpcCommand({ type: "set_host_uri_schemes", schemes: schemes as never }),
		// Voice (speech in/out) — AgentVoice region; keep at the end of the rpc object.
		// Generous timeouts: the first call on a fresh sidecar loads the STT/TTS
		// model into the worker, far beyond the default 8s RPC timeout.
		synthesizeSpeech: (text: string) => rpcCommand({ type: "synthesize_speech", text }, 60_000),
	};
}
