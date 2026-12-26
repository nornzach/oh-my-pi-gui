import { createStore } from "zustand/vanilla";
import type { AgentMessage, AgentSessionEvent, ToolCallContent } from "../../shared/rpc-types";
import { createScopedStoreHook } from "./session-runtime-context";

export interface ToolEntry {
	toolName: string;
	intent?: string;
	args: Record<string, unknown>;
	/**
	 * `aborted` is the terminal state of a call that never reported a result:
	 * the turn was interrupted, or the process died before execution finished.
	 * History rebuilds must never leave such a call `running` — the card would
	 * spin forever and keep a live clock subscribed.
	 */
	status: "pending" | "running" | "done" | "error" | "aborted";
	partialResult: unknown;
	/** Accumulated raw args JSON string during streaming (before execution starts). */
	streamingArgs: string;
	result: unknown;
	isError: boolean;
	startTime: number;
	endTime: number | null;
}

export interface ToolsStore {
	activeTools: Map<string, ToolEntry>;
	/** O(1) count of active (`pending` | `running`) tool entries in `activeTools`. */
	liveToolCount: number;
	/** Bumped only when tool start/end timestamps or active running states transition. */
	timingVersion: number;
	/** Bumped only when settled tool results change (hydrate, tool_execution_end, reset). */
	settledVersion: number;
	/** Look up the latest/running entry for a raw provider `toolCallId` (handles reused ids across turns). */
	latestToolEntry: (callId: string) => ToolEntry | undefined;
	/**
	 * Rebuild the map from a transcript. `turnIsLive` marks the trailing
	 * unanswered calls of the streaming turn as still running; every other
	 * unanswered call is terminal `aborted`.
	 */
	hydrateMessages: (messages: AgentMessage[], options?: { turnIsLive?: boolean }) => void;
	/**
	 * Incrementally append/pair newly arrived transcript messages without
	 * clearing or rebuilding already-settled `ToolEntry` object identities.
	 */
	appendHydratedMessages: (messages: AgentMessage[], options?: { turnIsLive?: boolean }) => void;
	/**
	 * Parse tool calls/results from historical prepended messages and insert
	 * ONLY entries whose keys are missing from `activeTools` (never overwriting
	 * existing/live entries, keeping `liveToolCount` exact).
	 */
	mergeHistoricalMessages: (messages: AgentMessage[]) => void;
	applyEvents: (events: AgentSessionEvent[]) => void;
	reset: () => void;
}

function isLiveToolStatus(status: ToolEntry["status"]): boolean {
	return status === "pending" || status === "running";
}

function asArgsRecord(value: unknown): Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function timestampMs(value: string | number | undefined, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

/**
 * Provider tool-call ids are only required to be unique inside one assistant
 * message. Some providers therefore reuse ids such as `read:0` on every turn.
 * The GUI keeps the full transcript in one map, so raw ids cannot be map keys
 * on their own: later calls would overwrite earlier results.
 *
 * Call objects are bound to occurrence-specific store keys. The first
 * occurrence retains the raw id for compatibility; later occurrences get an
 * internal suffix. Live execution events still arrive with the raw id and are
 * routed through the queues below.
 */
const callEntryKeys = new WeakMap<object, string>();

/** Resolve the occurrence-specific store key for one transcript tool call. */
export function toolEntryKey(call: { id: string }): string {
	return callEntryKeys.get(call) ?? call.id;
}

function streamUpdateToPartialResult(toolName: string, update: unknown): unknown {
	if (update == null || typeof update !== "object") return update;
	const record = update as Record<string, unknown>;
	if (toolName === "edit" && Array.isArray(record.files)) {
		const perFileResults = record.files.flatMap(entry => {
			if (entry == null || typeof entry !== "object") return [];
			const file = entry as Record<string, unknown>;
			if (typeof file.path !== "string") return [];
			return [
				{
					path: file.path,
					diff: typeof file.diff === "string" ? file.diff : "",
					...(typeof file.firstChangedLine === "number" ? { firstChangedLine: file.firstChangedLine } : {}),
					...(file.op === "create" || file.op === "delete" || file.op === "update" ? { op: file.op } : {}),
					...(typeof file.move === "string" ? { move: file.move } : {}),
					...(typeof file.error === "string" && file.error.length > 0
						? { isError: true, errorText: file.error }
						: {}),
				},
			];
		});
		if (perFileResults.length > 0) {
			return { details: { perFileResults } };
		}
	}
	return update;
}

export const createToolsStore = () => {
	let nextOccurrenceByCallId = new Map<string, number>();
	let latestEntryKeyByCallId = new Map<string, string>();
	let streamEntryKeysByIndex = new Map<number, string>();
	/**
	 * Keys of streaming calls whose id is not known yet. Delta `message_update`
	 * frames carry no snapshot, so a call's id and name first arrive on its
	 * `toolcall_end`; until then its args stream into an entry keyed by stream
	 * position, renamed to the call's real key once the call is named.
	 */
	let unnamedStreamKeys = new Set<string>();
	let unnamedStreamSeq = 0;
	let queuedExecutionKeysByCallId = new Map<string, string[]>();
	let runningEntryKeyByCallId = new Map<string, string>();
	let unansweredHydratedKeysByCallId = new Map<string, string[]>();
	let trailingUnansweredHydratedKeys: string[] = [];

	const resetEntryKeyTracking = (): void => {
		nextOccurrenceByCallId = new Map();
		latestEntryKeyByCallId = new Map();
		streamEntryKeysByIndex = new Map();
		unnamedStreamKeys = new Set();
		queuedExecutionKeysByCallId = new Map();
		runningEntryKeyByCallId = new Map();
		unansweredHydratedKeysByCallId = new Map();
		trailingUnansweredHydratedKeys = [];
	};

	const allocateEntryKey = (callId: string): string => {
		const occurrence = nextOccurrenceByCallId.get(callId) ?? 0;
		nextOccurrenceByCallId.set(callId, occurrence + 1);
		const key = occurrence === 0 ? callId : `\u0000omp-tool:${JSON.stringify([callId, occurrence])}`;
		latestEntryKeyByCallId.set(callId, key);
		return key;
	};

	const allocateUnusedHistoricalKey = (callId: string, existing: Map<string, ToolEntry>): string => {
		let occurrence = nextOccurrenceByCallId.get(callId) ?? 0;
		for (;;) {
			const candidate = occurrence === 0 ? callId : `\u0000omp-tool:${JSON.stringify([callId, occurrence])}`;
			occurrence += 1;
			if (!existing.has(candidate)) {
				nextOccurrenceByCallId.set(callId, occurrence);
				return candidate;
			}
		}
	};

	const bindCallEntryKey = (call: object, callId: string, key: string): void => {
		callEntryKeys.set(call, key);
		latestEntryKeyByCallId.set(callId, key);
	};

	const queueExecutionKey = (callId: string, key: string): void => {
		const queue = queuedExecutionKeysByCallId.get(callId);
		if (queue) queue.push(key);
		else queuedExecutionKeysByCallId.set(callId, [key]);
	};

	const takeExecutionKey = (callId: string, tools: Map<string, ToolEntry>): string => {
		const queue = queuedExecutionKeysByCallId.get(callId);
		const queued = queue?.shift();
		if (queue?.length === 0) queuedExecutionKeysByCallId.delete(callId);
		if (queued) return queued;

		const latest = latestEntryKeyByCallId.get(callId);
		const latestEntry = latest ? tools.get(latest) : undefined;
		// Claim any call that has not reported a result yet — including the
		// `aborted` placeholders a history rebuild leaves behind, so a late
		// `tool_execution_start` promotes that card instead of opening a second
		// one for the same invocation.
		if (latest && latestEntry && latestEntry.status !== "done" && latestEntry.status !== "error") return latest;
		return allocateEntryKey(callId);
	};

	/**
	 * Bind the call streaming at `contentIndex` to its store key. A first sight
	 * allocates the key; an unnamed streaming entry moves to it, keeping the
	 * args streamed so far.
	 */
	const nameStreamEntry = (
		contentIndex: number,
		call: ToolCallContent,
		tools: Map<string, ToolEntry>,
		onLiveDelta?: (delta: number) => void,
	): string => {
		const current = streamEntryKeysByIndex.get(contentIndex);
		if (current !== undefined && !unnamedStreamKeys.has(current)) {
			bindCallEntryKey(call, call.id, current);
			return current;
		}
		const key = allocateEntryKey(call.id);
		bindCallEntryKey(call, call.id, key);
		streamEntryKeysByIndex.set(contentIndex, key);
		if (current !== undefined) {
			unnamedStreamKeys.delete(current);
			const entry = tools.get(current);
			tools.delete(current);
			if (entry) {
				const prev = tools.get(key);
				if (prev && isLiveToolStatus(prev.status)) onLiveDelta?.(-1);
				tools.set(key, { ...entry, toolName: call.name });
			} else if (onLiveDelta) {
				// Nothing moved.
			}
		}
		return key;
	};

	/** Drop streaming entries that were never named: their call did not survive the stream. */
	const dropUnnamedStreamEntries = (tools: Map<string, ToolEntry>, onLiveDelta?: (delta: number) => void): void => {
		for (const key of unnamedStreamKeys) {
			const prev = tools.get(key);
			if (prev && isLiveToolStatus(prev.status)) onLiveDelta?.(-1);
			tools.delete(key);
		}
		unnamedStreamKeys.clear();
	};

	return createStore<ToolsStore>()((set, get) => ({
		activeTools: new Map(),
		liveToolCount: 0,
		timingVersion: 0,
		settledVersion: 0,
		latestToolEntry: callId => {
			const map = get().activeTools;
			const key = runningEntryKeyByCallId.get(callId) ?? latestEntryKeyByCallId.get(callId) ?? callId;
			return map.get(key);
		},
		hydrateMessages: (messages, options) => {
			const now = Date.now();
			resetEntryKeyTracking();

			// Pair repeated raw ids by occurrence, not with a last-write-wins map.
			const results = new Map<string, AgentMessage[]>();
			for (const message of messages) {
				if (message.role !== "toolResult" || !message.toolCallId) continue;
				const list = results.get(message.toolCallId);
				if (list) list.push(message);
				else results.set(message.toolCallId, [message]);
			}
			const resultIndexes = new Map<string, number>();

			const tools = new Map<string, ToolEntry>();
			// A committed assistant message whose calls were never answered is a
			// dead letter — unless the turn that produced it is still running and
			// nothing was committed after it. Only that trailing case stays live.
			let trailingUnanswered: string[] = [];
			let trailingMessage: AgentMessage | null = null;
			for (const message of messages) {
				if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
				const unanswered: string[] = [];
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					const key = allocateEntryKey(block.id);
					bindCallEntryKey(block, block.id, key);
					const resultIndex = resultIndexes.get(block.id) ?? 0;
					const result = results.get(block.id)?.[resultIndex];
					resultIndexes.set(block.id, resultIndex + 1);
					const startTime = timestampMs(message.timestamp, now);
					if (!result) {
						unanswered.push(key);
						const queue = unansweredHydratedKeysByCallId.get(block.id);
						if (queue) queue.push(key);
						else unansweredHydratedKeysByCallId.set(block.id, [key]);
					}
					tools.set(key, {
						toolName: block.name,
						intent: block.intent,
						args: asArgsRecord(block.arguments),
						status: result ? (result.isError ? "error" : "done") : "aborted",
						partialResult: null,
						streamingArgs: "",
						// Keep the same `{content, details}` envelope as the live path so
						// renderers read history identically (details: diffs, exit codes,
						// todo phases, counts — previously dropped here).
						result: result ? { content: result.content ?? null, details: result.details ?? null } : null,
						isError: result?.isError ?? false,
						startTime,
						endTime: result ? timestampMs(result.timestamp, startTime) : null,
					});
				}
				if (unanswered.length > 0) {
					trailingUnanswered = unanswered;
					trailingMessage = message;
				}
			}
			let liveToolCount = 0;
			const trailingActive =
				trailingUnanswered.length > 0 &&
				(trailingMessage === messages[messages.length - 1] ||
					messages.slice(messages.lastIndexOf(trailingMessage!) + 1).every(entry => entry.role === "toolResult"));
			trailingUnansweredHydratedKeys = trailingActive ? [...trailingUnanswered] : [];
			if (options?.turnIsLive && trailingActive) {
				for (const key of trailingUnanswered) {
					const entry = tools.get(key);
					if (entry) {
						tools.set(key, { ...entry, status: "running" });
						liveToolCount += 1;
					}
				}
			}
			set(state => ({
				activeTools: tools,
				liveToolCount,
				timingVersion: state.timingVersion + 1,
				settledVersion: state.settledVersion + 1,
			}));
		},
		appendHydratedMessages: (messages, options) => {
			const now = Date.now();
			let tools: Map<string, ToolEntry> | null = null;
			let liveToolCount = get().liveToolCount;
			let timingChanged = false;
			let settledChanged = false;
			const writable = () => (tools ??= new Map(get().activeTools));
			const setEntry = (map: Map<string, ToolEntry>, key: string, next: ToolEntry) => {
				const prev = map.get(key);
				if (prev && isLiveToolStatus(prev.status)) liveToolCount -= 1;
				if (isLiveToolStatus(next.status)) liveToolCount += 1;
				map.set(key, next);
			};

			const abortTrailing = () => {
				if (trailingUnansweredHydratedKeys.length === 0) return;
				const current = tools ?? get().activeTools;
				for (const key of trailingUnansweredHydratedKeys) {
					const entry = current.get(key);
					if (entry && isLiveToolStatus(entry.status)) {
						setEntry(writable(), key, { ...entry, status: "aborted", streamingArgs: "" });
						timingChanged = true;
						settledChanged = true;
					}
				}
				trailingUnansweredHydratedKeys = [];
			};

			for (const message of messages) {
				if (message.role === "toolResult" && message.toolCallId) {
					const queue = unansweredHydratedKeysByCallId.get(message.toolCallId);
					const key = queue?.shift();
					if (queue?.length === 0) unansweredHydratedKeysByCallId.delete(message.toolCallId);
					if (!key) continue;
					const existing = (tools ?? get().activeTools).get(key);
					if (!existing) continue;
					const endTime = timestampMs(message.timestamp, existing.startTime);
					setEntry(writable(), key, {
						...existing,
						status: message.isError ? "error" : "done",
						partialResult: null,
						streamingArgs: "",
						result: { content: message.content ?? null, details: message.details ?? null },
						isError: message.isError ?? false,
						endTime,
					});
					const trailIdx = trailingUnansweredHydratedKeys.indexOf(key);
					if (trailIdx !== -1) trailingUnansweredHydratedKeys.splice(trailIdx, 1);
					timingChanged = true;
					settledChanged = true;
					continue;
				}
				if (message.role === "assistant" && Array.isArray(message.content)) {
					const calls = message.content.filter((block): block is ToolCallContent => block.type === "toolCall");
					if (calls.length === 0) {
						abortTrailing();
						continue;
					}
					abortTrailing();
					const map = writable();
					const startTime = timestampMs(message.timestamp, now);
					const nextTrailing: string[] = [];
					for (const block of calls) {
						const key = allocateEntryKey(block.id);
						bindCallEntryKey(block, block.id, key);
						const queue = unansweredHydratedKeysByCallId.get(block.id);
						if (queue) queue.push(key);
						else unansweredHydratedKeysByCallId.set(block.id, [key]);
						nextTrailing.push(key);
						setEntry(map, key, {
							toolName: block.name,
							intent: block.intent,
							args: asArgsRecord(block.arguments),
							status: "aborted",
							partialResult: null,
							streamingArgs: "",
							result: null,
							isError: false,
							startTime,
							endTime: null,
						});
					}
					trailingUnansweredHydratedKeys = nextTrailing;
					timingChanged = true;
					settledChanged = true;
					continue;
				}
				abortTrailing();
			}

			if (trailingUnansweredHydratedKeys.length > 0) {
				const targetStatus: ToolEntry["status"] = options?.turnIsLive ? "running" : "aborted";
				const current = tools ?? get().activeTools;
				const remaining: string[] = [];
				for (const key of trailingUnansweredHydratedKeys) {
					const entry = current.get(key);
					if (!entry || entry.status === "done" || entry.status === "error") continue;
					remaining.push(key);
					if (entry.status !== targetStatus) {
						setEntry(writable(), key, { ...entry, status: targetStatus });
						timingChanged = true;
						settledChanged = true;
					}
				}
				trailingUnansweredHydratedKeys = options?.turnIsLive ? remaining : [];
			} else if (!options?.turnIsLive && liveToolCount > 0) {
				const current = tools ?? get().activeTools;
				for (const [key, entry] of current.entries()) {
					if (isLiveToolStatus(entry.status)) {
						setEntry(writable(), key, { ...entry, status: "aborted", streamingArgs: "" });
						timingChanged = true;
						settledChanged = true;
					}
				}
			}

			if (tools) {
				const nextTools = tools;
				set(state => ({
					activeTools: nextTools,
					liveToolCount: Math.max(0, liveToolCount),
					...(timingChanged ? { timingVersion: state.timingVersion + 1 } : {}),
					...(settledChanged ? { settledVersion: state.settledVersion + 1 } : {}),
				}));
			}
		},
		mergeHistoricalMessages: messages => {
			const now = Date.now();
			const initialTools = get().activeTools;
			const results = new Map<string, AgentMessage[]>();
			const boundExistingKeys = new Set<string>();
			for (const message of messages) {
				if (message.role === "toolResult" && message.toolCallId) {
					const list = results.get(message.toolCallId);
					if (list) list.push(message);
					else results.set(message.toolCallId, [message]);
					continue;
				}
				if (message.role === "assistant" && Array.isArray(message.content)) {
					for (const block of message.content) {
						if (block.type !== "toolCall") continue;
						const bound = callEntryKeys.get(block);
						if (bound && initialTools.has(bound)) boundExistingKeys.add(bound);
					}
				}
			}

			const resultIndexes = new Map<string, number>();
			const seenCountByCallId = new Map<string, number>();
			let tools: Map<string, ToolEntry> | null = null;
			const writable = () => (tools ??= new Map(initialTools));

			for (const message of messages) {
				if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					const resultIndex = resultIndexes.get(block.id) ?? 0;
					const result = results.get(block.id)?.[resultIndex];
					resultIndexes.set(block.id, resultIndex + 1);

					const occurrenceInTranscript = seenCountByCallId.get(block.id) ?? 0;
					seenCountByCallId.set(block.id, occurrenceInTranscript + 1);

					const bound = callEntryKeys.get(block);
					if (bound && (tools ?? initialTools).has(bound)) continue;

					const naturalKey =
						occurrenceInTranscript === 0
							? block.id
							: `\u0000omp-tool:${JSON.stringify([block.id, occurrenceInTranscript])}`;

					// Unbound block matching an already-present entry (e.g. a live call or
					// a re-parsed tail message): keep the existing entry untouched.
					if (!bound && !boundExistingKeys.has(naturalKey) && initialTools.has(naturalKey)) {
						callEntryKeys.set(block, naturalKey);
						continue;
					}

					const map = writable();
					const key = !map.has(naturalKey) ? naturalKey : allocateUnusedHistoricalKey(block.id, map);
					if (key === naturalKey) {
						nextOccurrenceByCallId.set(
							block.id,
							Math.max(nextOccurrenceByCallId.get(block.id) ?? 0, occurrenceInTranscript + 1),
						);
					}
					callEntryKeys.set(block, key);
					if (!latestEntryKeyByCallId.has(block.id)) {
						latestEntryKeyByCallId.set(block.id, key);
					}
					const startTime = timestampMs(message.timestamp, now);
					map.set(key, {
						toolName: block.name,
						intent: block.intent,
						args: asArgsRecord(block.arguments),
						status: result ? (result.isError ? "error" : "done") : "aborted",
						partialResult: null,
						streamingArgs: "",
						result: result ? { content: result.content ?? null, details: result.details ?? null } : null,
						isError: result?.isError ?? false,
						startTime,
						endTime: result ? timestampMs(result.timestamp, startTime) : null,
					});
				}
			}

			if (tools) {
				const nextTools = tools;
				set(state => ({
					activeTools: nextTools,
					timingVersion: state.timingVersion + 1,
					settledVersion: state.settledVersion + 1,
				}));
			}
		},
		applyEvents: events => {
			// Copy-on-first-write: batches without tool events (the common case —
			// text/thinking deltas) must not pay an O(tools) Map clone per batch.
			let tools: Map<string, ToolEntry> | null = null;
			let liveToolCount = get().liveToolCount;
			let timingChanged = false;
			let settledChanged = false;
			const writable = () => (tools ??= new Map(get().activeTools));
			const onLiveDelta = (delta: number) => {
				liveToolCount += delta;
			};
			const setEntry = (map: Map<string, ToolEntry>, key: string, next: ToolEntry) => {
				const prev = map.get(key);
				if (prev && isLiveToolStatus(prev.status)) liveToolCount -= 1;
				if (isLiveToolStatus(next.status)) liveToolCount += 1;
				map.set(key, next);
			};

			for (const event of events) {
				switch (event.type) {
					case "message_start": {
						if (unnamedStreamKeys.size > 0) dropUnnamedStreamEntries(writable(), onLiveDelta);
						streamEntryKeysByIndex.clear();
						break;
					}
					case "message_update": {
						const ame = event.assistantMessageEvent;
						if (ame.type === "toolcall_start" || ame.type === "toolcall_delta") {
							const map = writable();
							// Delta frames carry no snapshot; a full-mode frame's `partial`
							// already names the call from its first delta.
							const snapshot = Array.isArray(ame.partial?.content)
								? ame.partial.content[ame.contentIndex]
								: null;
							const block = ame.type === "toolcall_start" ? (ame.block ?? snapshot) : snapshot;
							const delta = ame.type === "toolcall_delta" ? ame.delta : "";
							let key = streamEntryKeysByIndex.get(ame.contentIndex);
							if (block?.type === "toolCall" && block.id) {
								key = nameStreamEntry(ame.contentIndex, block, map, onLiveDelta);
							} else if (key === undefined) {
								key = `\u0000omp-tool-stream:${++unnamedStreamSeq}`;
								unnamedStreamKeys.add(key);
								streamEntryKeysByIndex.set(ame.contentIndex, key);
							}
							const existing = map.get(key);
							if (existing) {
								setEntry(map, key, {
									...existing,
									toolName: (block?.type === "toolCall" && block.name) || existing.toolName,
									streamingArgs: existing.streamingArgs + delta,
									args: block?.type === "toolCall" ? asArgsRecord(block.arguments) : existing.args,
								});
							} else {
								timingChanged = true;
								setEntry(map, key, {
									toolName: block?.type === "toolCall" ? block.name : "",
									args: block?.type === "toolCall" ? asArgsRecord(block.arguments) : {},
									intent: block?.type === "toolCall" ? block.intent : undefined,
									status: "pending",
									partialResult: null,
									streamingArgs: delta,
									result: null,
									isError: false,
									startTime: Date.now(),
									endTime: null,
								});
							}
						} else if (ame.type === "toolcall_end") {
							const map = writable();
							const key = nameStreamEntry(ame.contentIndex, ame.toolCall, map, onLiveDelta);
							const entry = map.get(key);
							if (entry)
								setEntry(map, key, {
									...entry,
									args: asArgsRecord(ame.toolCall.arguments),
									intent: ame.toolCall.intent,
								});
						}
						break;
					}
					case "message_end": {
						if (event.message.role !== "assistant" || !Array.isArray(event.message.content)) break;
						const map = writable();
						for (const [contentIndex, block] of event.message.content.entries()) {
							if (block.type !== "toolCall") continue;
							const key = nameStreamEntry(contentIndex, block, map, onLiveDelta);
							queueExecutionKey(block.id, key);
							const existing = map.get(key);
							if (existing) {
								setEntry(map, key, {
									...existing,
									toolName: block.name,
									args: asArgsRecord(block.arguments),
									intent: block.intent ?? existing.intent,
								});
							} else {
								timingChanged = true;
								setEntry(map, key, {
									toolName: block.name,
									intent: block.intent,
									args: asArgsRecord(block.arguments),
									status: "pending",
									partialResult: null,
									streamingArgs: "",
									result: null,
									isError: false,
									startTime: timestampMs(event.message.timestamp, Date.now()),
									endTime: null,
								});
							}
						}
						dropUnnamedStreamEntries(map, onLiveDelta);
						streamEntryKeysByIndex.clear();
						break;
					}
					case "tool_execution_start": {
						const map = writable();
						timingChanged = true;
						const key = takeExecutionKey(event.toolCallId, map);
						latestEntryKeyByCallId.set(event.toolCallId, key);
						runningEntryKeyByCallId.set(event.toolCallId, key);
						const prev = map.get(key);
						setEntry(map, key, {
							toolName: event.toolName,
							intent: event.intent ?? prev?.intent,
							args: asArgsRecord(event.args),
							status: "running",
							partialResult: prev?.partialResult ?? null,
							streamingArgs: "",
							result: null,
							isError: false,
							startTime: Date.now(),
							endTime: null,
						});
						break;
					}
					case "tool_stream_update": {
						if (event.update === undefined) break;
						const key =
							runningEntryKeyByCallId.get(event.toolCallId) ?? latestEntryKeyByCallId.get(event.toolCallId);
						const existing = key ? (tools ?? get().activeTools).get(key) : undefined;
						if (key && existing && (existing.status === "pending" || existing.status === "running")) {
							setEntry(writable(), key, {
								...existing,
								partialResult: streamUpdateToPartialResult(event.toolName, event.update),
							});
						}
						break;
					}
					case "tool_execution_update": {
						const key =
							runningEntryKeyByCallId.get(event.toolCallId) ?? latestEntryKeyByCallId.get(event.toolCallId);
						const existing = key ? (tools ?? get().activeTools).get(key) : undefined;
						if (key && existing) {
							setEntry(writable(), key, { ...existing, partialResult: event.partialResult });
						}
						break;
					}
					case "tool_execution_end": {
						const key =
							runningEntryKeyByCallId.get(event.toolCallId) ?? latestEntryKeyByCallId.get(event.toolCallId);
						const existing = key ? (tools ?? get().activeTools).get(key) : undefined;
						if (key && existing) {
							timingChanged = true;
							settledChanged = true;
							setEntry(writable(), key, {
								...existing,
								status: event.isError ? "error" : "done",
								partialResult: null,
								streamingArgs: "",
								result: event.result,
								isError: event.isError ?? false,
								endTime: Date.now(),
							});
						}
						runningEntryKeyByCallId.delete(event.toolCallId);
						break;
					}
					case "agent_end": {
						if (event.isTerminal === false) break;
						const currentMap = tools ?? get().activeTools;
						for (const [key, entry] of currentMap.entries()) {
							if (entry.status === "pending" || entry.status === "running") {
								timingChanged = true;
								settledChanged = true;
								// Preserve `partialResult` on interrupted tools so streamed output stays visible,
								// while releasing `streamingArgs`.
								setEntry(writable(), key, {
									...entry,
									status: "aborted",
									streamingArgs: "",
									endTime: entry.endTime ?? Date.now(),
								});
							}
						}
						runningEntryKeyByCallId.clear();
						queuedExecutionKeysByCallId.clear();
						break;
					}
					default:
						break;
				}
			}

			if (tools) {
				const nextTools = tools;
				set(state => ({
					activeTools: nextTools,
					liveToolCount: Math.max(0, liveToolCount),
					...(timingChanged ? { timingVersion: state.timingVersion + 1 } : {}),
					...(settledChanged ? { settledVersion: state.settledVersion + 1 } : {}),
				}));
			}
		},
		reset: () => {
			resetEntryKeyTracking();
			set(state => ({
				activeTools: new Map(),
				liveToolCount: 0,
				timingVersion: state.timingVersion + 1,
				settledVersion: state.settledVersion + 1,
			}));
		},
	}));
};

const defaultToolsStore = createToolsStore();
export const useToolsStore = createScopedStoreHook("tools", defaultToolsStore);
