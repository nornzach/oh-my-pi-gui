/**
 * Typed bidirectional WebSocket JSON-RPC wire protocol for `/api/companion-bridge`,
 * linking a remote `bot-host` with 1..N desktop Electron companion nodes.
 */

import type { ActivitySourceHealth } from "./bot-protocol";
import type { BotTaintLevel } from "./bot-risk";

export const COMPANION_BRIDGE_PROTOCOL_VERSION = 1 as const;

export const COMPANION_NODE_CAPABILITIES = [
	"omp_sessions",
	"claude_sessions",
	"codex_sessions",
	"orca_sessions",
	"gemini_sessions",
	"local_git",
	"local_bot",
	"local_memory",
	"ambient_screenpipe",
	"ambient_activitywatch",
] as const;

export type CompanionNodeCapability = (typeof COMPANION_NODE_CAPABILITIES)[number];

const CAPABILITY_SET: ReadonlySet<string> = new Set(COMPANION_NODE_CAPABILITIES);

export interface CompanionNodeDescriptor {
	nodeId: string;
	hostname: string;
	platform: string;
	appVersion?: string;
	capabilities: CompanionNodeCapability[];
	connectedAt: string;
	lastSeenAt: string;
	online: boolean;
}

export type CompanionNodeHelloInfo = Omit<CompanionNodeDescriptor, "connectedAt" | "lastSeenAt" | "online">;

export interface CompanionCachedSnapshot {
	capturedAt: string;
	digestSummary: string;
	recentProjects: string[];
	activeLoopsCount: number;
}

export const COMPANION_BRIDGE_METHODS = [
	"activity.digest",
	"activity.read",
	"activity.health",
	"bot.invoke",
	"bot.cancel",
	"memory.sync_pull",
	"memory.sync_push",
	"omp_memory.query",
	"brain.pull",
	"brain.push",
	"snapshot.fetch",
] as const;

export type CompanionBridgeMethod = (typeof COMPANION_BRIDGE_METHODS)[number];

const METHOD_SET: ReadonlySet<string> = new Set(COMPANION_BRIDGE_METHODS);

export type CompanionActivityDigestParams = {
	since?: string;
	sources?: string[];
	limitPerSource?: number;
};

export type CompanionActivityDigestResult = {
	digest: unknown;
};

export type CompanionActivityReadParams = {
	source: string;
	id: string;
	maxChars?: number;
};

export type CompanionActivityReadResult = {
	detail: unknown;
};

export type CompanionActivityHealthParams = {
	sources?: string[];
};

export type CompanionActivityHealthResult = ActivitySourceHealth[];

export type CompanionOmpMemoryQueryParams = {
	action: "overview" | "report";
	cwd?: string;
};

export type CompanionOmpMemoryQueryResult = {
	ok: boolean;
	content?: string;
	error?: string;
};

export type CompanionBotInvokeParams = {
	botName?: string;
	prompt: string;
	timeoutMs?: number;
	executionMode?: unknown;
	/** Optional correlation key allowing remote host to cancel an in-flight local invoke cleanly. */
	invokeKey?: string;
	/** Optional caller provenance for cross-machine pulse rendering and auditability. */
	fromBotId?: string;
	fromBotName?: string;
	groupId?: string | null;
	/** True when invoked from a silent background run (T1-T4 / scheduled routine) so the local bot stays silent. */
	silentBackground?: boolean;
	/** Caller's active CaMeL taint level so cross-machine calls preserve untrusted provenance. */
	taintLevel?: BotTaintLevel;
	/** Legacy boolean mirror of external untrusted taint for callers that track a boolean flag. */
	tainted?: boolean;
	/** Current cross-machine hop count (0 on originating host; F-24 cycle/hop guard). */
	hopCount?: number;
	/** Maximum allowed cross-machine hops (default 2; F-24 cycle/hop guard). */
	maxHops?: number;
	/** Node/host IDs already traversed in this invoke chain (F-24 cycle guard). */
	visitedNodes?: string[];
};

export type CompanionBotInvokeResult = {
	reply: string;
	botId: string;
	runId?: string;
	/** True when the local bot run inherited or produced external_untrusted CaMeL taint. */
	tainted?: boolean;
	/** Trust zone of the executed local bot so remote callers preserve CaMeL boundaries. */
	trustZone?: "privileged" | "quarantined";
};

export type CompanionBotCancelParams = {
	invokeKey: string;
};

export type CompanionBotCancelResult = {
	cancelled: boolean;
};

export type CompanionMemorySyncPullParams = {
	since?: string;
};

export type CompanionMemorySyncPullResult = {
	memories: unknown[];
	openLoops: unknown[];
	deletedIds: string[];
	serverTime: string;
};

export type CompanionMemorySyncPushParams = {
	memories: unknown[];
	openLoops: unknown[];
	deletedIds?: string[];
};

export type CompanionMemorySyncPushResult = {
	applied: number;
	conflicts: number;
};

export interface CompanionBrainConflict {
	path: string;
	conflictPath: string;
	nodeId?: string;
}

export interface CompanionNodeSyncDetail {
	nodeId: string;
	hostname: string;
	memoriesPulled: number;
	memoriesPushed: number;
	openLoopsPulled: number;
	openLoopsPushed: number;
	brainFilesPulled: number;
	brainFilesPushed: number;
	conflicts?: CompanionBrainConflict[];
	error?: string;
}

export interface CompanionSyncReport {
	ok: boolean;
	syncedAt: string;
	syncedNodes: CompanionNodeSyncDetail[];
	offlineNodes: string[];
	memoriesPulled: number;
	memoriesPushed: number;
	memoriesSynced: number;
	openLoopsPulled: number;
	openLoopsPushed: number;
	openLoopsSynced: number;
	brainFilesMerged: number;
	conflicts?: CompanionBrainConflict[];
	message: string;
	error?: string;
	errors: Array<{ nodeId: string; error: string }>;
}

export type CompanionBrainPullParams = {
	sinceSha?: string;
};

export type CompanionBrainPullResult = {
	files: Record<string, string>;
	headSha?: string | null;
	fileShas?: Record<string, string>;
};

export type CompanionBrainPushParams = {
	files: Record<string, string>;
	commitMessage: string;
	baseShas?: Record<string, string>;
};

export type CompanionBrainPushResult = {
	applied: boolean;
	headSha?: string | null;
	conflicts?: CompanionBrainConflict[];
};

export type CompanionSnapshotFetchParams = Record<string, never>;
export type CompanionSnapshotFetchResult = CompanionCachedSnapshot;

export interface CompanionBridgeParamsMap {
	"activity.digest": CompanionActivityDigestParams;
	"activity.read": CompanionActivityReadParams;
	"activity.health": CompanionActivityHealthParams;
	"bot.invoke": CompanionBotInvokeParams;
	"bot.cancel": CompanionBotCancelParams;
	"memory.sync_pull": CompanionMemorySyncPullParams;
	"memory.sync_push": CompanionMemorySyncPushParams;
	"omp_memory.query": CompanionOmpMemoryQueryParams;
	"brain.pull": CompanionBrainPullParams;
	"brain.push": CompanionBrainPushParams;
	"snapshot.fetch": CompanionSnapshotFetchParams;
}

export interface CompanionBridgeResultMap {
	"activity.digest": CompanionActivityDigestResult;
	"activity.read": CompanionActivityReadResult;
	"activity.health": CompanionActivityHealthResult;
	"bot.invoke": CompanionBotInvokeResult;
	"bot.cancel": CompanionBotCancelResult;
	"memory.sync_pull": CompanionMemorySyncPullResult;
	"memory.sync_push": CompanionMemorySyncPushResult;
	"omp_memory.query": CompanionOmpMemoryQueryResult;
	"brain.pull": CompanionBrainPullResult;
	"brain.push": CompanionBrainPushResult;
	"snapshot.fetch": CompanionSnapshotFetchResult;
}

export interface CompanionHelloFrame {
	type: "hello";
	node: CompanionNodeHelloInfo;
	protocolVersion: typeof COMPANION_BRIDGE_PROTOCOL_VERSION;
}

export interface CompanionHelloAckFrame {
	type: "hello_ack";
	accepted: boolean;
	serverTime: string;
	error?: string;
}

export interface CompanionPingFrame {
	type: "ping";
	ts: number;
}

export interface CompanionPongFrame {
	type: "pong";
	ts: number;
}

export interface CompanionRpcRequestFrame {
	type: "rpc_request";
	id: string;
	method: CompanionBridgeMethod;
	params: Record<string, unknown>;
	timeoutMs?: number;
}

export interface CompanionRpcSuccessFrame {
	type: "rpc_response";
	id: string;
	ok: true;
	result: unknown;
}

export interface CompanionRpcErrorFrame {
	type: "rpc_response";
	id: string;
	ok: false;
	error: string;
	code?: string;
}

export type CompanionRpcResponseFrame = CompanionRpcSuccessFrame | CompanionRpcErrorFrame;

export interface CompanionSnapshotPushFrame {
	type: "snapshot_push";
	nodeId: string;
	snapshot: CompanionCachedSnapshot;
}

export type CompanionBridgeFrame =
	| CompanionHelloFrame
	| CompanionHelloAckFrame
	| CompanionPingFrame
	| CompanionPongFrame
	| CompanionRpcRequestFrame
	| CompanionRpcResponseFrame
	| CompanionSnapshotPushFrame;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function isCompanionNodeCapability(value: unknown): value is CompanionNodeCapability {
	return typeof value === "string" && CAPABILITY_SET.has(value);
}

export function isCompanionBridgeMethod(value: unknown): value is CompanionBridgeMethod {
	return typeof value === "string" && METHOD_SET.has(value);
}

function parseSnapshot(value: unknown): CompanionCachedSnapshot | null {
	if (!isPlainRecord(value)) return null;
	if (!isNonEmptyString(value.capturedAt)) return null;
	if (typeof value.digestSummary !== "string") return null;
	if (!Array.isArray(value.recentProjects)) return null;
	for (const project of value.recentProjects) {
		if (typeof project !== "string") return null;
	}
	if (!isFiniteNumber(value.activeLoopsCount) || value.activeLoopsCount < 0) return null;
	return {
		capturedAt: value.capturedAt,
		digestSummary: value.digestSummary,
		recentProjects: [...value.recentProjects],
		activeLoopsCount: value.activeLoopsCount,
	};
}

function parseHelloNode(value: unknown): CompanionNodeHelloInfo | null {
	if (!isPlainRecord(value)) return null;
	if (!isNonEmptyString(value.nodeId)) return null;
	if (!isNonEmptyString(value.hostname)) return null;
	if (!isNonEmptyString(value.platform)) return null;
	if (value.appVersion !== undefined && typeof value.appVersion !== "string") return null;
	if (!Array.isArray(value.capabilities)) return null;
	const capabilities: CompanionNodeCapability[] = [];
	for (const cap of value.capabilities) {
		if (!isCompanionNodeCapability(cap)) return null;
		capabilities.push(cap);
	}
	return {
		nodeId: value.nodeId,
		hostname: value.hostname,
		platform: value.platform,
		...(value.appVersion !== undefined ? { appVersion: value.appVersion } : {}),
		capabilities,
	};
}

/**
 * Parse and validate an inbound wire frame from JSON text, UTF-8 bytes, or an
 * already-decoded value. Returns `null` for malformed or unknown frames.
 */
export function parseCompanionBridgeFrame(raw: unknown): CompanionBridgeFrame | null {
	let decoded: unknown = raw;
	if (raw instanceof Uint8Array) {
		try {
			decoded = JSON.parse(new TextDecoder().decode(raw));
		} catch {
			return null;
		}
	} else if (typeof raw === "string") {
		try {
			decoded = JSON.parse(raw);
		} catch {
			return null;
		}
	}

	if (!isPlainRecord(decoded) || typeof decoded.type !== "string") return null;

	switch (decoded.type) {
		case "hello": {
			if (decoded.protocolVersion !== COMPANION_BRIDGE_PROTOCOL_VERSION) return null;
			const node = parseHelloNode(decoded.node);
			if (!node) return null;
			return {
				type: "hello",
				node,
				protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION,
			};
		}

		case "hello_ack": {
			if (typeof decoded.accepted !== "boolean") return null;
			if (!isNonEmptyString(decoded.serverTime)) return null;
			if (decoded.error !== undefined && typeof decoded.error !== "string") return null;
			return {
				type: "hello_ack",
				accepted: decoded.accepted,
				serverTime: decoded.serverTime,
				...(decoded.error !== undefined ? { error: decoded.error } : {}),
			};
		}

		case "ping": {
			if (!isFiniteNumber(decoded.ts)) return null;
			return { type: "ping", ts: decoded.ts };
		}

		case "pong": {
			if (!isFiniteNumber(decoded.ts)) return null;
			return { type: "pong", ts: decoded.ts };
		}

		case "rpc_request": {
			if (!isNonEmptyString(decoded.id)) return null;
			if (!isCompanionBridgeMethod(decoded.method)) return null;
			if (!isPlainRecord(decoded.params)) return null;
			if (decoded.timeoutMs !== undefined && (!isFiniteNumber(decoded.timeoutMs) || decoded.timeoutMs <= 0)) {
				return null;
			}
			return {
				type: "rpc_request",
				id: decoded.id,
				method: decoded.method,
				params: decoded.params,
				...(decoded.timeoutMs !== undefined ? { timeoutMs: decoded.timeoutMs } : {}),
			};
		}

		case "rpc_response": {
			if (!isNonEmptyString(decoded.id)) return null;
			if (typeof decoded.ok !== "boolean") return null;
			if (decoded.ok) {
				return {
					type: "rpc_response",
					id: decoded.id,
					ok: true,
					result: decoded.result,
				};
			}
			if (typeof decoded.error !== "string") return null;
			if (decoded.code !== undefined && typeof decoded.code !== "string") return null;
			return {
				type: "rpc_response",
				id: decoded.id,
				ok: false,
				error: decoded.error,
				...(decoded.code !== undefined ? { code: decoded.code } : {}),
			};
		}

		case "snapshot_push": {
			if (!isNonEmptyString(decoded.nodeId)) return null;
			const snapshot = parseSnapshot(decoded.snapshot);
			if (!snapshot) return null;
			return {
				type: "snapshot_push",
				nodeId: decoded.nodeId,
				snapshot,
			};
		}

		default:
			return null;
	}
}

export function serializeCompanionBridgeFrame(frame: CompanionBridgeFrame): string {
	return JSON.stringify(frame);
}

export class CompanionRpcError extends Error {
	readonly code?: string;

	constructor(message: string, code?: string) {
		super(message);
		this.name = "CompanionRpcError";
		this.code = code;
	}
}

export type CompanionRpcFallbackHandler = (
	method: CompanionBridgeMethod,
	params: Record<string, unknown>,
	request: CompanionRpcRequestFrame,
) => Promise<unknown> | unknown;

export type CompanionRpcMethodHandler<M extends CompanionBridgeMethod> = (
	params: CompanionBridgeParamsMap[M],
	request: CompanionRpcRequestFrame,
) => Promise<CompanionBridgeResultMap[M]> | CompanionBridgeResultMap[M];

export interface CompanionRpcPeerOptions {
	send: (frame: CompanionBridgeFrame) => void | Promise<void>;
	defaultTimeoutMs?: number;
	onRequest?: CompanionRpcFallbackHandler;
	onSendError?: (error: unknown, frame: CompanionBridgeFrame) => void;
}

interface PendingRpcCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnTypeLikeTimer;
	method: CompanionBridgeMethod;
}

type ReturnTypeLikeTimer = NodeJS.Timeout | number;

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

function generateRequestId(seq: number): string {
	const uuid = typeof globalThis.crypto?.randomUUID === "function" ? globalThis.crypto.randomUUID() : null;
	return uuid ? `rpc-${uuid}` : `rpc-${Date.now().toString(36)}-${seq}`;
}

/**
 * Bidirectional JSON-RPC peer reusable on both the remote `bot-host` server
 * and each desktop Electron companion client.
 */
export class CompanionRpcPeer {
	#send: (frame: CompanionBridgeFrame) => void | Promise<void>;
	#defaultTimeoutMs: number;
	#fallbackHandler?: CompanionRpcFallbackHandler;
	#onSendError?: (error: unknown, frame: CompanionBridgeFrame) => void;
	#handlers = new Map<
		CompanionBridgeMethod,
		(params: Record<string, unknown>, req: CompanionRpcRequestFrame) => Promise<unknown> | unknown
	>();
	#pending = new Map<string, PendingRpcCall>();
	#seq = 0;

	constructor(options: CompanionRpcPeerOptions) {
		this.#send = options.send;
		this.#defaultTimeoutMs =
			typeof options.defaultTimeoutMs === "number" &&
			Number.isFinite(options.defaultTimeoutMs) &&
			options.defaultTimeoutMs > 0
				? options.defaultTimeoutMs
				: DEFAULT_RPC_TIMEOUT_MS;
		this.#fallbackHandler = options.onRequest;
		this.#onSendError = options.onSendError;
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	registerHandler<M extends CompanionBridgeMethod>(method: M, handler: CompanionRpcMethodHandler<M>): () => void {
		const wrapped = (
			params: Record<string, unknown>,
			request: CompanionRpcRequestFrame,
		): Promise<unknown> | unknown => handler(params as CompanionBridgeParamsMap[M], request);
		this.#handlers.set(method, wrapped);
		return () => {
			if (this.#handlers.get(method) === wrapped) {
				this.#handlers.delete(method);
			}
		};
	}

	call<M extends CompanionBridgeMethod>(
		method: M,
		params: CompanionBridgeParamsMap[M],
		timeoutMs?: number,
	): Promise<CompanionBridgeResultMap[M]> {
		const effectiveTimeout =
			typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
				? timeoutMs
				: this.#defaultTimeoutMs;
		this.#seq += 1;
		const id = generateRequestId(this.#seq);
		const deferred = Promise.withResolvers<CompanionBridgeResultMap[M]>();

		const timer = setTimeout(() => {
			const entry = this.#pending.get(id);
			if (!entry) return;
			this.#pending.delete(id);
			entry.reject(
				new CompanionRpcError(`Companion RPC "${method}" timed out after ${effectiveTimeout}ms`, "TIMEOUT"),
			);
		}, effectiveTimeout);
		timer.unref?.();

		this.#pending.set(id, {
			resolve: value => deferred.resolve(value as CompanionBridgeResultMap[M]),
			reject: deferred.reject,
			timer,
			method,
		});

		const frame: CompanionRpcRequestFrame = {
			type: "rpc_request",
			id,
			method,
			params: params as Record<string, unknown>,
			timeoutMs: effectiveTimeout,
		};

		const failSend = (err: unknown): void => {
			const entry = this.#pending.get(id);
			if (!entry) return;
			this.#pending.delete(id);
			clearTimeout(entry.timer);
			const message = err instanceof Error ? err.message : String(err);
			entry.reject(new CompanionRpcError(`Failed to send companion RPC "${method}": ${message}`, "SEND_FAILED"));
		};

		try {
			const maybePromise = this.#send(frame);
			if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
				void (maybePromise as Promise<void>).catch(failSend);
			}
		} catch (err) {
			failSend(err);
		}

		return deferred.promise;
	}

	/**
	 * Handle an inbound frame if it is an `rpc_request` or `rpc_response`.
	 * Returns `true` when the peer consumed the frame, `false` for control frames
	 * (`hello`, `hello_ack`, `ping`, `pong`, `snapshot_push`).
	 */
	async handleFrame(frame: CompanionBridgeFrame): Promise<boolean> {
		if (frame.type === "rpc_response") {
			this.#handleResponse(frame);
			return true;
		}
		if (frame.type === "rpc_request") {
			await this.#handleRequest(frame);
			return true;
		}
		return false;
	}

	/**
	 * Reject and clear every in-flight RPC call (e.g. when the WebSocket closes).
	 * Returns the number of pending calls rejected.
	 */
	rejectAll(reason = "Companion bridge disconnected", code = "DISCONNECTED"): number {
		const entries = [...this.#pending.values()];
		this.#pending.clear();
		for (const entry of entries) {
			clearTimeout(entry.timer);
			entry.reject(new CompanionRpcError(`${reason} (method: ${entry.method})`, code));
		}
		return entries.length;
	}

	#handleResponse(frame: CompanionRpcResponseFrame): void {
		const entry = this.#pending.get(frame.id);
		if (!entry) return;
		this.#pending.delete(frame.id);
		clearTimeout(entry.timer);
		if (frame.ok) {
			entry.resolve(frame.result);
		} else {
			entry.reject(new CompanionRpcError(frame.error, frame.code));
		}
	}

	async #handleRequest(frame: CompanionRpcRequestFrame): Promise<void> {
		const handler = this.#handlers.get(frame.method);
		let response: CompanionRpcResponseFrame;
		if (!handler && !this.#fallbackHandler) {
			response = {
				type: "rpc_response",
				id: frame.id,
				ok: false,
				error: `Unsupported companion RPC method: ${frame.method}`,
				code: "METHOD_NOT_FOUND",
			};
		} else {
			try {
				const result = handler
					? await handler(frame.params, frame)
					: await this.#fallbackHandler!(frame.method, frame.params, frame);
				response = {
					type: "rpc_response",
					id: frame.id,
					ok: true,
					result,
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const code = err instanceof CompanionRpcError ? err.code : "INTERNAL_ERROR";
				response = {
					type: "rpc_response",
					id: frame.id,
					ok: false,
					error: message,
					...(code ? { code } : {}),
				};
			}
		}

		try {
			await this.#send(response);
		} catch (err) {
			this.#onSendError?.(err, response);
		}
	}
}

function parseTimestampMs(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pick the best online companion node matching an optional capability and
 * preferred node ID. Always enforces online status and `requiredCapability`.
 */
export function selectBestNode(
	nodes: ReadonlyArray<CompanionNodeDescriptor>,
	requiredCapability?: CompanionNodeCapability,
	preferredNodeId?: string,
	options?: { strictNodeId?: boolean },
): CompanionNodeDescriptor | null {
	const eligible = nodes.filter(node => {
		if (!node.online) return false;
		if (requiredCapability && !node.capabilities.includes(requiredCapability)) return false;
		return true;
	});

	if (eligible.length === 0) return null;

	if (preferredNodeId) {
		const preferred =
			eligible.find(node => node.nodeId === preferredNodeId) ??
			eligible.find(node => node.hostname === preferredNodeId);
		if (preferred) return preferred;
		if (options?.strictNodeId) return null;
	}

	eligible.sort((a, b) => {
		const lastSeenDiff = parseTimestampMs(b.lastSeenAt) - parseTimestampMs(a.lastSeenAt);
		if (lastSeenDiff !== 0) return lastSeenDiff;
		const capDiff = b.capabilities.length - a.capabilities.length;
		if (capDiff !== 0) return capDiff;
		const connectedDiff = parseTimestampMs(b.connectedAt) - parseTimestampMs(a.connectedAt);
		if (connectedDiff !== 0) return connectedDiff;
		return a.nodeId.localeCompare(b.nodeId);
	});

	return eligible[0] ?? null;
}
