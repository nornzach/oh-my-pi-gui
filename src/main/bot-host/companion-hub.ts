/**
 * Server-side Companion Mesh Hub managing 1..N connected desktop WebSocket peers
 * over `/api/companion-bridge` with server-side heartbeat & zombie-socket
 * eviction, persistent offline snapshots (with `lastSyncAt`), timeout-safe
 * offline degradation, and conflict-safe bidirectional memory / open-loop /
 * non-SOUL brain synchronization.
 */

import * as crypto from "node:crypto";
import type { BotBrainFs } from "../../shared/bot-core/brain-fs";
import type { ApplySyncDeltaResult } from "../../shared/bot-core/memory-db";
import type {
	ActivitySourceHealth,
	ActivitySourceId,
	BotEvent,
	BotMemoryItem,
	BotMemorySyncDelta,
	BotOpenLoop,
	CompanionNodeInfo,
} from "../../shared/bot-protocol";
import {
	COMPANION_BRIDGE_PROTOCOL_VERSION,
	type CompanionBridgeFrame,
	type CompanionBridgeMethod,
	type CompanionBridgeParamsMap,
	type CompanionBridgeResultMap,
	type CompanionCachedSnapshot,
	type CompanionNodeCapability,
	type CompanionNodeDescriptor,
	type CompanionOmpMemoryQueryParams,
	type CompanionOmpMemoryQueryResult,
	CompanionRpcError,
	CompanionRpcPeer,
	parseCompanionBridgeFrame,
	selectBestNode,
	serializeCompanionBridgeFrame,
} from "../../shared/companion-bridge-protocol";
import type { BotStore, StoredCompanionSnapshot } from "./store";

export interface CompanionSocketLike {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	readonly readyState?: number;
}

export interface CompanionEventEmitter {
	emit(event: BotEvent): unknown;
}

export interface CompanionSyncDeltaOptions {
	chiefBotId?: string;
}

export interface CompanionMeshHubOptions {
	store?: Pick<
		BotStore,
		| "upsertCompanionSnapshot"
		| "getCompanionSnapshot"
		| "listCompanionSnapshots"
		| "exportSyncDelta"
		| "applySyncDelta"
	> & {
		getWatermark?: BotStore["getWatermark"];
		ensureChiefBot?: () => { id: string } | null | undefined;
	};
	events?: CompanionEventEmitter;
	brainFs?: BotBrainFs;
	defaultRpcTimeoutMs?: number;
	pingIntervalMs?: number;
	staleTimeoutMs?: number;
	onNodesChanged?: (nodes: CompanionNodeInfo[]) => void;
	onBrainUpdated?: (paths: string[]) => void;
	chiefBotId?: string | (() => string | undefined);
	now?: () => Date;
}

export interface CompanionCallNodeOptions {
	requiredCapability?: CompanionNodeCapability;
	preferredNodeId?: string;
	/** When true and `preferredNodeId` is set, fail offline instead of falling back to another machine. */
	strictNodeId?: boolean;
	timeoutMs?: number;
}

export type CompanionCallNodeResult<M extends CompanionBridgeMethod> =
	| {
			online: true;
			offline?: false;
			nodeId: string;
			hostname: string;
			result: CompanionBridgeResultMap[M];
	  }
	| {
			online: false;
			offline: true;
			nodeId?: string;
			lastSeenAt?: string;
			cachedSnapshot: CompanionCachedSnapshot | null;
			warning?: string;
			error?: string;
	  };

export interface CompanionActivityHealthResponse {
	online: boolean;
	offline?: boolean;
	nodeId?: string;
	hostname?: string;
	lastSeenAt?: string;
	health: ActivitySourceHealth[];
	cached?: boolean;
	cachedSnapshot?: CompanionCachedSnapshot | null;
	warning?: string;
	error?: string;
}

export interface CompanionOmpMemoryQueryResponse {
	online: boolean;
	offline?: boolean;
	nodeId?: string;
	hostname?: string;
	lastSeenAt?: string;
	result: CompanionOmpMemoryQueryResult | null;
	cachedSnapshot?: CompanionCachedSnapshot | null;
	warning?: string;
	error?: string;
}

export interface CompanionNodeSyncDetail {
	nodeId: string;
	hostname: string;
	ok: boolean;
	memoriesPulled: number;
	memoriesPushed: number;
	openLoopsPulled: number;
	openLoopsPushed: number;
	brainFilesPulled: number;
	brainFilesPushed: number;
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
	message: string;
	error?: string;
	errors: Array<{ nodeId: string; error: string }>;
}

interface BrainFileMeta {
	updatedAt: number;
	sha256: string;
}

interface CollectedBrainFiles {
	files: Record<string, string>;
	fileMeta: Record<string, BrainFileMeta>;
}

interface ActiveConnection {
	socket: CompanionSocketLike;
	peer: CompanionRpcPeer;
	nodeId: string | null;
	connectedAt: string;
	lastActivityAt: number;
	inboundFrameSeq: number;
}

interface KnownNodeState {
	descriptor: CompanionNodeDescriptor;
	snapshot: CompanionCachedSnapshot | null;
	lastSyncAt: number | null;
	lastRemoteBrainHeadSha: string | null;
	cachedHealth: ActivitySourceHealth[] | null;
}

type PersistedSnapshotWithMeta = CompanionCachedSnapshot & {
	lastSyncAt?: number | string | null;
};

type StoredSnapshotWithMeta = StoredCompanionSnapshot & {
	lastSyncAt?: number | string | null;
};

export const WS_CLOSE_AUTH_REVOKED = 4001;
export const WS_CLOSE_TIMEOUT = 4008;

const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_STALE_TIMEOUT_MS = 75_000;
const MAX_SYNC_BRAIN_FILES = 120;
const MAX_SYNC_BRAIN_FILE_BYTES = 256 * 1024;
const READ_ONLY_FALLBACK_METHODS: ReadonlySet<string> = new Set([
	"activity.digest",
	"activity.read",
	"activity.health",
	"omp_memory.query",
	"snapshot.fetch",
]);

function normalizeRelPath(relPath: string): string {
	return relPath
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "");
}

function isSoulRelPath(relPath: string): boolean {
	const normalized = normalizeRelPath(relPath).toLowerCase();
	return normalized === "soul.md" || normalized === "advisor.md" || /(?:^|\/)(?:soul|advisor)\.md$/.test(normalized);
}

export function isAllowedSyncBrainPath(relPath: string): boolean {
	const normalized = normalizeRelPath(relPath);
	if (!normalized || normalized.includes("\0") || /[\r\n]/.test(normalized)) return false;
	if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return false;
	const segments = normalized.split("/");
	if (segments.some(seg => seg === "" || seg === "." || seg === ".." || seg.toLowerCase() === ".git")) {
		return false;
	}
	if (isSoulRelPath(normalized)) return false;
	if (segments.length === 1) return true;
	const topDir = segments[0]?.toLowerCase() ?? "";
	if (topDir === "prompts") {
		if (segments.some(seg => seg.startsWith("."))) return false;
		const base = segments[segments.length - 1]?.toLowerCase() ?? "";
		return base.endsWith(".md") && base.length > 3;
	}
	return topDir === "daily" || topDir === "skills" || topDir === "reflections";
}

function sha256Hex(content: string): string {
	return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function parseIsoMs(iso: string): number {
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : 0;
}

function parseTimestampValue(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return Math.round(value);
	}
	if (typeof value === "string" && value.trim()) {
		const ms = Date.parse(value.trim());
		if (Number.isFinite(ms) && ms > 0) return ms;
	}
	return null;
}

function stripSnapshotMeta(snapshot: CompanionCachedSnapshot | null): CompanionCachedSnapshot | null {
	if (!snapshot) return null;
	return {
		capturedAt: snapshot.capturedAt,
		digestSummary: snapshot.digestSummary,
		recentProjects: [...snapshot.recentProjects],
		activeLoopsCount: snapshot.activeLoopsCount,
	};
}

function decodeRawJsonObject(raw: unknown): Record<string, unknown> | null {
	let text: string;
	if (typeof raw === "string") {
		text = raw;
	} else if (raw instanceof Uint8Array) {
		text = new TextDecoder().decode(raw);
	} else if (raw instanceof ArrayBuffer) {
		text = new TextDecoder().decode(new Uint8Array(raw));
	} else {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// ignore malformed JSON
	}
	return null;
}

function parseIncomingBrainFileMeta(raw: unknown): Record<string, Partial<BrainFileMeta>> {
	const out: Record<string, Partial<BrainFileMeta>> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value === "number" || typeof value === "string") {
			const updatedAt = parseTimestampValue(value);
			if (updatedAt !== null) out[normalizeRelPath(key)] = { updatedAt };
			continue;
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const rec = value as Record<string, unknown>;
		const updatedAt = parseTimestampValue(rec.updatedAt);
		const sha256 = typeof rec.sha256 === "string" && rec.sha256.trim() ? rec.sha256.trim() : undefined;
		if (updatedAt !== null || sha256 !== undefined) {
			out[normalizeRelPath(key)] = {
				...(updatedAt !== null ? { updatedAt } : {}),
				...(sha256 !== undefined ? { sha256 } : {}),
			};
		}
	}
	return out;
}

function normalizeActivityHealthItems(raw: unknown): ActivitySourceHealth[] {
	const list = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object" && Array.isArray((raw as { health?: unknown }).health)
			? (raw as { health: unknown[] }).health
			: [];
	const items: ActivitySourceHealth[] = [];
	for (const entry of list) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		if (typeof rec.source !== "string" || !rec.source.trim()) continue;
		items.push({
			source: rec.source.trim() as ActivitySourceId,
			enabled: Boolean(rec.enabled),
			available: Boolean(rec.available),
			...(typeof rec.itemCount === "number" && Number.isFinite(rec.itemCount) ? { itemCount: rec.itemCount } : {}),
			...(typeof rec.error === "string" && rec.error.trim() ? { error: rec.error.trim() } : {}),
			...(typeof rec.permissionHint === "string" && rec.permissionHint.trim()
				? { permissionHint: rec.permissionHint.trim() }
				: {}),
		});
	}
	return items;
}

function descriptorToNodeInfo(state: KnownNodeState): CompanionNodeInfo {
	const { descriptor } = state;
	return {
		deviceId: descriptor.nodeId,
		hostname: descriptor.hostname,
		platform: descriptor.platform,
		online: descriptor.online,
		capabilities: [...descriptor.capabilities],
		lastSeenAt: parseIsoMs(descriptor.lastSeenAt),
		...(state.lastSyncAt !== null ? { lastSyncAt: state.lastSyncAt } : {}),
		...(descriptor.appVersion ? { appVersion: descriptor.appVersion } : {}),
	};
}

export class CompanionMeshHub {
	readonly #store?: CompanionMeshHubOptions["store"];
	readonly #events?: CompanionEventEmitter;
	readonly #brainFs?: BotBrainFs;
	readonly #defaultRpcTimeoutMs: number;
	readonly #pingIntervalMs: number;
	readonly #staleTimeoutMs: number;
	readonly #onNodesChanged?: (nodes: CompanionNodeInfo[]) => void;
	readonly #onBrainUpdated?: (paths: string[]) => void;
	readonly #chiefBotId?: string | (() => string | undefined);
	readonly #now: () => Date;

	readonly #connections = new Map<CompanionSocketLike, ActiveConnection>();
	readonly #onlineByNodeId = new Map<string, ActiveConnection>();
	readonly #knownNodes = new Map<string, KnownNodeState>();
	#pingTimer: NodeJS.Timeout | null = null;
	#sweepTimer: NodeJS.Timeout | null = null;
	#disposed = false;

	constructor(options: CompanionMeshHubOptions = {}) {
		this.#store = options.store;
		this.#events = options.events;
		this.#brainFs = options.brainFs;
		this.#defaultRpcTimeoutMs =
			typeof options.defaultRpcTimeoutMs === "number" &&
			Number.isFinite(options.defaultRpcTimeoutMs) &&
			options.defaultRpcTimeoutMs > 0
				? options.defaultRpcTimeoutMs
				: 30_000;
		this.#pingIntervalMs =
			typeof options.pingIntervalMs === "number" &&
			Number.isFinite(options.pingIntervalMs) &&
			options.pingIntervalMs > 0
				? options.pingIntervalMs
				: DEFAULT_PING_INTERVAL_MS;
		this.#staleTimeoutMs =
			typeof options.staleTimeoutMs === "number" &&
			Number.isFinite(options.staleTimeoutMs) &&
			options.staleTimeoutMs > 0
				? options.staleTimeoutMs
				: DEFAULT_STALE_TIMEOUT_MS;
		this.#onNodesChanged = options.onNodesChanged;
		this.#onBrainUpdated = options.onBrainUpdated;
		this.#chiefBotId = options.chiefBotId;
		this.#now = options.now ?? (() => new Date());

		this.#hydrateFromStore();
	}

	#readPersistedLastSyncAt(stored: StoredSnapshotWithMeta | null | undefined, nodeId: string): number | null {
		const fromRecord = parseTimestampValue(stored?.lastSyncAt);
		if (fromRecord !== null) return fromRecord;

		const snapMeta = stored?.snapshot as PersistedSnapshotWithMeta | null | undefined;
		const fromSnapshot = parseTimestampValue(snapMeta?.lastSyncAt);
		if (fromSnapshot !== null) return fromSnapshot;

		try {
			const watermark = this.#store?.getWatermark?.(`companion_sync:${nodeId}`);
			if (watermark) {
				const fromCursor = parseTimestampValue(watermark.cursor);
				if (fromCursor !== null) return fromCursor;
				const fromUpdated = parseTimestampValue(watermark.updatedAt);
				if (fromUpdated !== null) return fromUpdated;
			}
		} catch {
			// Minimal mock stores may not implement getWatermark
		}
		return null;
	}

	#hydrateFromStore(): void {
		if (!this.#store) return;
		try {
			for (const stored of this.#store.listCompanionSnapshots()) {
				const lastSyncAt = this.#readPersistedLastSyncAt(stored as StoredSnapshotWithMeta, stored.nodeId);
				this.#knownNodes.set(stored.nodeId, {
					descriptor: {
						nodeId: stored.nodeId,
						hostname: stored.hostname,
						platform: stored.platform,
						capabilities: [...stored.capabilities],
						connectedAt: stored.lastSeenAt,
						lastSeenAt: stored.lastSeenAt,
						online: false,
					},
					snapshot: stripSnapshotMeta(stored.snapshot),
					lastSyncAt,
					lastRemoteBrainHeadSha: null,
					cachedHealth: null,
				});
			}
		} catch {
			// Ignore hydration error if store is unavailable in minimal mocks
		}
	}

	#sendFrame(socket: CompanionSocketLike, frame: CompanionBridgeFrame): void {
		socket.send(serializeCompanionBridgeFrame(frame));
	}

	#persistNode(state: KnownNodeState): void {
		if (!this.#store) return;
		const snapshotToPersist: PersistedSnapshotWithMeta | null = state.snapshot
			? {
					...state.snapshot,
					...(state.lastSyncAt !== null ? { lastSyncAt: state.lastSyncAt } : {}),
				}
			: null;
		const record: StoredSnapshotWithMeta = {
			nodeId: state.descriptor.nodeId,
			hostname: state.descriptor.hostname,
			platform: state.descriptor.platform,
			capabilities: [...state.descriptor.capabilities],
			snapshot: snapshotToPersist,
			lastSeenAt: state.descriptor.lastSeenAt,
			...(state.lastSyncAt !== null ? { lastSyncAt: state.lastSyncAt } : {}),
		};
		try {
			this.#store.upsertCompanionSnapshot(record);
		} catch {
			// non-fatal persistence failure
		}
	}

	#emitNodes(): void {
		const nodes = this.listNodes();
		this.#events?.emit({
			type: "companion.nodes",
			nodes,
		});
		try {
			this.#onNodesChanged?.(nodes);
		} catch {
			// callback failures must never disrupt hub state transitions
		}
	}

	#ensureTimersStarted(): void {
		if (this.#disposed || this.#connections.size === 0) return;
		if (!this.#pingTimer) {
			this.#pingTimer = setInterval(() => {
				this.#sendHeartbeats();
			}, this.#pingIntervalMs);
			this.#pingTimer.unref?.();
		}
		if (!this.#sweepTimer) {
			const sweepIntervalMs = Math.min(this.#pingIntervalMs, Math.max(10, Math.floor(this.#staleTimeoutMs / 2)));
			this.#sweepTimer = setInterval(() => {
				this.#sweepStaleSockets();
			}, sweepIntervalMs);
			this.#sweepTimer.unref?.();
		}
	}

	#stopTimers(): void {
		if (this.#pingTimer) {
			clearInterval(this.#pingTimer);
			this.#pingTimer = null;
		}
		if (this.#sweepTimer) {
			clearInterval(this.#sweepTimer);
			this.#sweepTimer = null;
		}
	}

	#sendHeartbeats(): void {
		if (this.#disposed) return;
		const nowMs = this.#now().getTime();
		const brokenSockets: CompanionSocketLike[] = [];
		for (const [socket] of [...this.#connections.entries()]) {
			if (socket.readyState === 2 || socket.readyState === 3) {
				brokenSockets.push(socket);
				continue;
			}
			try {
				this.#sendFrame(socket, { type: "ping", ts: nowMs });
			} catch {
				brokenSockets.push(socket);
			}
		}
		for (const socket of brokenSockets) {
			this.#evictSocket(socket, WS_CLOSE_TIMEOUT, "Companion socket send failed during heartbeat");
		}
	}

	#sweepStaleSockets(): void {
		if (this.#disposed) return;
		const nowMs = this.#now().getTime();
		const staleSockets: CompanionSocketLike[] = [];
		for (const [socket, conn] of [...this.#connections.entries()]) {
			if (socket.readyState === 2 || socket.readyState === 3 || nowMs - conn.lastActivityAt > this.#staleTimeoutMs) {
				staleSockets.push(socket);
			}
		}
		for (const socket of staleSockets) {
			this.#evictSocket(socket, WS_CLOSE_TIMEOUT, "Companion heartbeat timeout");
		}
	}

	#evictSocket(socket: CompanionSocketLike, code: number, reason: string): void {
		try {
			socket.close(code, reason);
		} catch {
			// ignore close error on dead/half-open socket
		}
		// Immediately transition through handleClose() without waiting for an async close callback.
		this.handleClose(socket);
	}

	#resolveChiefBotId(store?: { ensureChiefBot?: () => { id: string } | null | undefined }): string | undefined {
		if (typeof this.#chiefBotId === "function") {
			try {
				const id = this.#chiefBotId();
				if (id?.trim()) return id.trim();
			} catch {
				// ignore callback errors
			}
		} else if (typeof this.#chiefBotId === "string" && this.#chiefBotId.trim()) {
			return this.#chiefBotId.trim();
		}
		const targetStore = store ?? this.#store;
		try {
			const chief = targetStore?.ensureChiefBot?.();
			if (chief?.id?.trim()) return chief.id.trim();
		} catch {
			// Minimal mock stores may not implement ensureChiefBot
		}
		return undefined;
	}

	#exportSyncDelta(
		store: Pick<BotStore, "exportSyncDelta"> & { ensureChiefBot?: () => { id: string } | null | undefined },
		sinceIso: string | number | null,
	): BotMemorySyncDelta {
		const chiefBotId = this.#resolveChiefBotId(store);
		const nowMs = this.#now().getTime();
		const exportFn = store.exportSyncDelta as (
			sinceIso?: string | number | null,
			now?: number,
			options?: CompanionSyncDeltaOptions,
		) => BotMemorySyncDelta;
		return chiefBotId ? exportFn.call(store, sinceIso, nowMs, { chiefBotId }) : exportFn.call(store, sinceIso, nowMs);
	}

	#applySyncDelta(
		store: Pick<BotStore, "applySyncDelta"> & { ensureChiefBot?: () => { id: string } | null | undefined },
		delta: BotMemorySyncDelta,
	): ApplySyncDeltaResult {
		const chiefBotId = this.#resolveChiefBotId(store);
		const applyFn = store.applySyncDelta as (
			delta: BotMemorySyncDelta,
			options?: CompanionSyncDeltaOptions,
		) => ApplySyncDeltaResult;
		return chiefBotId ? applyFn.call(store, delta, { chiefBotId }) : applyFn.call(store, delta);
	}

	/** Register a newly upgraded WebSocket peer before its `hello` handshake arrives. */
	attachSocket(socket: CompanionSocketLike): void {
		if (this.#disposed) {
			try {
				socket.close(1001, "Hub shutting down");
			} catch {
				// ignore
			}
			return;
		}
		const now = this.#now();
		const connectedAt = now.toISOString();
		const peer = new CompanionRpcPeer({
			send: frame => this.#sendFrame(socket, frame),
			defaultTimeoutMs: this.#defaultRpcTimeoutMs,
		});
		this.#registerInboundHandlers(peer);
		this.#connections.set(socket, {
			socket,
			peer,
			nodeId: null,
			connectedAt,
			lastActivityAt: now.getTime(),
			inboundFrameSeq: 0,
		});
		this.#ensureTimersStarted();
	}

	#registerInboundHandlers(peer: CompanionRpcPeer): void {
		if (this.#store) {
			const store = this.#store;
			peer.registerHandler("memory.sync_pull", params => {
				const delta = this.#exportSyncDelta(store, params.since ?? null);
				return {
					memories: delta.memories,
					openLoops: delta.openLoops,
					deletedIds: [],
					serverTime: delta.exportedAt,
				};
			});
			peer.registerHandler("memory.sync_push", params => {
				const delta: BotMemorySyncDelta = {
					exportedAt: this.#now().toISOString(),
					sinceIso: null,
					memories: Array.isArray(params.memories) ? (params.memories as BotMemoryItem[]) : [],
					openLoops: Array.isArray(params.openLoops) ? (params.openLoops as BotOpenLoop[]) : [],
				};
				const res = this.#applySyncDelta(store, delta);
				return {
					applied: res.memoriesInserted + res.memoriesUpdated + res.openLoopsInserted + res.openLoopsUpdated,
					conflicts: res.memoriesSkipped + res.openLoopsSkipped,
				};
			});
		}
		if (this.#brainFs) {
			const brainFs = this.#brainFs;
			peer.registerHandler("brain.pull", async () => {
				const collected = await this.#collectNonSoulBrainFiles(brainFs);
				const commits = await brainFs.listCommits(1).catch(() => []);
				return {
					files: collected.files,
					fileMeta: collected.fileMeta,
					headSha: commits[0]?.sha ?? null,
				};
			});
			peer.registerHandler("brain.push", async params => {
				const paramsRec = params as Record<string, unknown>;
				const incomingMeta = parseIncomingBrainFileMeta(
					paramsRec.fileMeta ?? paramsRec.updatedAtByFile ?? paramsRec.mtimes ?? paramsRec.fileMtimes,
				);
				const localMeta = await this.#buildLocalBrainMetaMap(brainFs);
				let appliedAny = false;
				let headSha: string | null = null;
				const writtenPaths: string[] = [];
				for (const [rawRelPath, content] of Object.entries(params.files ?? {})) {
					if (typeof content !== "string" || !isAllowedSyncBrainPath(rawRelPath)) continue;
					const relPath = normalizeRelPath(rawRelPath);
					try {
						const existing = await brainFs.readFile(relPath);
						if (existing !== null && sha256Hex(existing) === sha256Hex(content)) {
							continue;
						}
						const incomingUpdatedAt = incomingMeta[relPath]?.updatedAt;
						const localUpdatedAt = localMeta.get(relPath);
						if (
							incomingUpdatedAt !== undefined &&
							localUpdatedAt !== undefined &&
							incomingUpdatedAt < localUpdatedAt
						) {
							// Conflict guard: never let an older edit overwrite a newer local file.
							continue;
						}
						const res = await brainFs.writeFile(relPath, content, {
							actor: "companion-sync",
							commitMessage: params.commitMessage || `brain(sync): merge ${relPath}`,
							protectedSoulWrite: true,
						});
						appliedAny = true;
						writtenPaths.push(relPath);
						if (res.commitSha) headSha = res.commitSha;
					} catch {
						// Skip invalid or protected paths safely
					}
				}
				if (appliedAny && writtenPaths.length > 0) {
					try {
						this.#onBrainUpdated?.(writtenPaths);
					} catch {
						// Callback errors must never disrupt companion sync
					}
				}
				return { applied: appliedAny, headSha };
			});
		}
	}

	async handleMessage(socket: CompanionSocketLike, raw: string | Uint8Array | Buffer | ArrayBuffer): Promise<void> {
		let conn = this.#connections.get(socket);
		if (!conn) {
			this.attachSocket(socket);
			conn = this.#connections.get(socket);
			if (!conn) return;
		}
		const normalizedRaw: unknown = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
		const frame = parseCompanionBridgeFrame(normalizedRaw);
		const now = this.#now();
		const nowMs = now.getTime();
		const nowIso = now.toISOString();

		if (!frame) {
			// Explicitly reject invalid-version hello frames with a structured hello_ack before closing.
			const rawObj = decodeRawJsonObject(normalizedRaw);
			if (rawObj && rawObj.type === "hello") {
				const reason =
					rawObj.protocolVersion !== COMPANION_BRIDGE_PROTOCOL_VERSION
						? `Unsupported protocolVersion (${String(rawObj.protocolVersion)}); expected ${COMPANION_BRIDGE_PROTOCOL_VERSION}.`
						: "Invalid hello node descriptor.";
				try {
					this.#sendFrame(socket, {
						type: "hello_ack",
						accepted: false,
						serverTime: nowIso,
						error: reason,
					});
				} catch {
					// ignore send failure
				}
				try {
					socket.close(1002, reason);
				} catch {
					// ignore close failure
				}
			}
			return;
		}

		// Record activity on ANY valid inbound frame (including pong / ping / rpc / snapshot).
		conn.lastActivityAt = nowMs;
		conn.inboundFrameSeq += 1;

		switch (frame.type) {
			case "hello": {
				const { node } = frame;
				const previousOnline = this.#onlineByNodeId.get(node.nodeId);
				if (previousOnline && previousOnline.socket !== socket) {
					previousOnline.peer.rejectAll("Companion node reconnected on a newer socket", "REPLACED");
					this.#connections.delete(previousOnline.socket);
					try {
						previousOnline.socket.close(4000, "Replaced by newer connection");
					} catch {
						// ignore
					}
				}

				conn.nodeId = node.nodeId;
				const existingKnown = this.#knownNodes.get(node.nodeId);
				const storedSnap = this.#store?.getCompanionSnapshot(node.nodeId) as StoredSnapshotWithMeta | null;
				const descriptor: CompanionNodeDescriptor = {
					nodeId: node.nodeId,
					hostname: node.hostname,
					platform: node.platform,
					...(node.appVersion !== undefined ? { appVersion: node.appVersion } : {}),
					capabilities: [...node.capabilities],
					connectedAt: conn.connectedAt,
					lastSeenAt: nowIso,
					online: true,
				};
				const state: KnownNodeState = {
					descriptor,
					snapshot: existingKnown?.snapshot ?? stripSnapshotMeta(storedSnap?.snapshot ?? null),
					lastSyncAt: existingKnown?.lastSyncAt ?? this.#readPersistedLastSyncAt(storedSnap, node.nodeId),
					lastRemoteBrainHeadSha: existingKnown?.lastRemoteBrainHeadSha ?? null,
					cachedHealth: existingKnown?.cachedHealth ?? null,
				};
				this.#knownNodes.set(node.nodeId, state);
				this.#onlineByNodeId.set(node.nodeId, conn);
				this.#persistNode(state);

				try {
					this.#sendFrame(socket, {
						type: "hello_ack",
						accepted: true,
						serverTime: nowIso,
					});
				} catch {
					// socket may have closed concurrently
				}
				this.#emitNodes();
				return;
			}

			case "ping": {
				if (conn.nodeId) {
					const known = this.#knownNodes.get(conn.nodeId);
					if (known) known.descriptor.lastSeenAt = nowIso;
				}
				try {
					this.#sendFrame(socket, { type: "pong", ts: frame.ts });
				} catch {
					// ignore send failure
				}
				return;
			}

			case "pong": {
				if (conn.nodeId) {
					const known = this.#knownNodes.get(conn.nodeId);
					if (known) known.descriptor.lastSeenAt = nowIso;
				}
				return;
			}

			case "snapshot_push": {
				const targetNodeId = conn.nodeId ?? frame.nodeId;
				if (conn.nodeId && frame.nodeId !== conn.nodeId) {
					// Do not let one connected node overwrite another node's snapshot.
					return;
				}
				const known = this.#knownNodes.get(targetNodeId);
				if (known) {
					known.snapshot = stripSnapshotMeta(frame.snapshot);
					known.descriptor.lastSeenAt = nowIso;
					this.#persistNode(known);
					this.#emitNodes();
				}
				return;
			}

			case "rpc_request":
			case "rpc_response": {
				if (conn.nodeId) {
					const known = this.#knownNodes.get(conn.nodeId);
					if (known) known.descriptor.lastSeenAt = nowIso;
				}
				await conn.peer.handleFrame(frame);
				return;
			}

			case "hello_ack":
				return;
		}
	}

	handleClose(socket: CompanionSocketLike): void {
		const conn = this.#connections.get(socket);
		if (!conn) return;
		this.#connections.delete(socket);
		if (this.#connections.size === 0) {
			this.#stopTimers();
		}
		conn.peer.rejectAll("Companion node disconnected", "DISCONNECTED");

		if (conn.nodeId && this.#onlineByNodeId.get(conn.nodeId)?.socket === socket) {
			this.#onlineByNodeId.delete(conn.nodeId);
			const known = this.#knownNodes.get(conn.nodeId);
			if (known) {
				known.descriptor = {
					...known.descriptor,
					online: false,
					lastSeenAt: this.#now().toISOString(),
				};
				this.#persistNode(known);
			}
			this.#emitNodes();
		}
	}

	listDescriptors(): CompanionNodeDescriptor[] {
		return [...this.#knownNodes.values()]
			.map(state => ({
				...state.descriptor,
				capabilities: [...state.descriptor.capabilities],
			}))
			.sort((a, b) => {
				if (a.online !== b.online) return a.online ? -1 : 1;
				return parseIsoMs(b.lastSeenAt) - parseIsoMs(a.lastSeenAt);
			});
	}

	listNodes(): CompanionNodeInfo[] {
		return [...this.#knownNodes.values()].map(descriptorToNodeInfo).sort((a, b) => {
			if (a.online !== b.online) return a.online ? -1 : 1;
			return b.lastSeenAt - a.lastSeenAt;
		});
	}

	getCachedSnapshot(nodeId?: string): CompanionCachedSnapshot | null {
		if (nodeId) {
			const known = this.#findKnownNode(nodeId);
			if (known?.snapshot) return known.snapshot;
			return stripSnapshotMeta(
				this.#store?.getCompanionSnapshot(known?.descriptor.nodeId ?? nodeId)?.snapshot ?? null,
			);
		}
		let latest: CompanionCachedSnapshot | null = null;
		let latestMs = -1;
		for (const state of this.#knownNodes.values()) {
			if (!state.snapshot) continue;
			const ms = parseIsoMs(state.snapshot.capturedAt);
			if (ms >= latestMs) {
				latestMs = ms;
				latest = state.snapshot;
			}
		}
		if (latest) return latest;
		if (this.#store) {
			for (const stored of this.#store.listCompanionSnapshots()) {
				if (!stored.snapshot) continue;
				const ms = parseIsoMs(stored.snapshot.capturedAt);
				if (ms >= latestMs) {
					latestMs = ms;
					latest = stripSnapshotMeta(stored.snapshot);
				}
			}
		}
		return latest;
	}

	#findKnownNode(target?: string): KnownNodeState | undefined {
		const trimmed = target?.trim();
		if (!trimmed) return undefined;
		const exactId = this.#knownNodes.get(trimmed);
		if (exactId) return exactId;
		const lower = trimmed.toLowerCase();
		let caseInsensitiveHostMatch: KnownNodeState | undefined;
		for (const state of this.#knownNodes.values()) {
			if (state.descriptor.hostname === trimmed) return state;
			if (!caseInsensitiveHostMatch && state.descriptor.hostname.toLowerCase() === lower) {
				caseInsensitiveHostMatch = state;
			}
		}
		return caseInsensitiveHostMatch;
	}

	#pickFallbackKnownNode(preferredNodeId?: string): KnownNodeState | undefined {
		if (preferredNodeId) {
			const matched = this.#findKnownNode(preferredNodeId);
			if (matched) return matched;
		}
		return [...this.#knownNodes.values()].sort(
			(a, b) => parseIsoMs(b.descriptor.lastSeenAt) - parseIsoMs(a.descriptor.lastSeenAt),
		)[0];
	}

	/**
	 * Resolve an online companion node matching optional capability and nodeId/hostname.
	 * Prefers exact `nodeId` match first, then exact hostname, then case-insensitive hostname.
	 * When `strictNodeId` is true and `preferredNodeId` does not match an online capable node,
	 * returns `null` instead of falling back to another computer.
	 */
	resolveNode(options?: {
		requiredCapability?: CompanionNodeCapability;
		preferredNodeId?: string;
		strictNodeId?: boolean;
	}): CompanionNodeDescriptor | null {
		const descriptors = this.listDescriptors();
		const preferredTarget = options?.preferredNodeId?.trim() || undefined;
		if (!preferredTarget) {
			return selectBestNode(descriptors, options?.requiredCapability);
		}
		const eligible = descriptors.filter(node => {
			if (!node.online) return false;
			if (options?.requiredCapability && !node.capabilities.includes(options.requiredCapability)) return false;
			return true;
		});
		const lowerTarget = preferredTarget.toLowerCase();
		const matched =
			eligible.find(node => node.nodeId === preferredTarget) ??
			eligible.find(node => node.hostname === preferredTarget) ??
			eligible.find(node => node.hostname.toLowerCase() === lowerTarget);
		if (matched) {
			return matched;
		}
		if (options?.strictNodeId) {
			return null;
		}
		return selectBestNode(descriptors, options?.requiredCapability);
	}

	#buildOfflineWarning(reason: string, cachedSnapshot: CompanionCachedSnapshot | null): string {
		if (cachedSnapshot) {
			return `Using cached companion snapshot from ${cachedSnapshot.capturedAt} (${reason}).`;
		}
		return `Companion node unavailable (${reason}) and no cached companion snapshot is available.`;
	}

	#buildStrictNodeUnavailableReason(
		preferredTarget: string,
		matchedKnown: KnownNodeState | undefined,
		requiredCapability?: CompanionNodeCapability,
	): string {
		if (matchedKnown?.descriptor.online && requiredCapability) {
			return `Requested companion node "${preferredTarget}" (${matchedKnown.descriptor.nodeId}) does not support required capability "${requiredCapability}"`;
		}
		if (matchedKnown) {
			return `Requested companion node "${preferredTarget}" (${matchedKnown.descriptor.nodeId}) is offline`;
		}
		return `Requested companion node "${preferredTarget}" not found or offline`;
	}

	async callNode<M extends CompanionBridgeMethod>(
		method: M,
		params: CompanionBridgeParamsMap[M],
		options?: CompanionCallNodeOptions,
	): Promise<CompanionCallNodeResult<M>> {
		const preferredTarget = options?.preferredNodeId?.trim() || undefined;
		const selected = this.resolveNode({
			requiredCapability: options?.requiredCapability,
			preferredNodeId: preferredTarget,
			strictNodeId: options?.strictNodeId,
		});
		if (!selected) {
			if (options?.strictNodeId && preferredTarget) {
				const matchedKnown = this.#findKnownNode(preferredTarget);
				const cachedSnapshot = matchedKnown ? this.getCachedSnapshot(matchedKnown.descriptor.nodeId) : null;
				const reason = this.#buildStrictNodeUnavailableReason(
					preferredTarget,
					matchedKnown,
					options.requiredCapability,
				);
				return {
					online: false,
					offline: true,
					...(matchedKnown
						? { nodeId: matchedKnown.descriptor.nodeId, lastSeenAt: matchedKnown.descriptor.lastSeenAt }
						: {}),
					cachedSnapshot,
					warning: this.#buildOfflineWarning(reason, cachedSnapshot),
					error: reason,
				};
			}
			const fallbackKnown = this.#pickFallbackKnownNode(preferredTarget);
			const cachedSnapshot = this.getCachedSnapshot(preferredTarget ?? fallbackKnown?.descriptor.nodeId);
			return {
				online: false,
				offline: true,
				...(fallbackKnown
					? { nodeId: fallbackKnown.descriptor.nodeId, lastSeenAt: fallbackKnown.descriptor.lastSeenAt }
					: {}),
				cachedSnapshot,
				warning: this.#buildOfflineWarning("no online companion node", cachedSnapshot),
			};
		}

		const active = this.#onlineByNodeId.get(selected.nodeId);
		if (!active) {
			const cachedSnapshot = this.getCachedSnapshot(selected.nodeId);
			return {
				online: false,
				offline: true,
				nodeId: selected.nodeId,
				lastSeenAt: selected.lastSeenAt,
				cachedSnapshot,
				warning: this.#buildOfflineWarning("companion node not connected", cachedSnapshot),
			};
		}

		const seqBefore = active.inboundFrameSeq;
		try {
			const result = await active.peer.call(method, params, options?.timeoutMs);
			const known = this.#knownNodes.get(selected.nodeId);
			if (known) known.descriptor.lastSeenAt = this.#now().toISOString();
			return {
				online: true,
				nodeId: selected.nodeId,
				hostname: selected.hostname,
				result,
			};
		} catch (err) {
			if (err instanceof CompanionRpcError) {
				if (err.code === "TIMEOUT") {
					// If the socket sent zero inbound frames during the entire RPC wait, evict it immediately
					// so subsequent calls degrade instantly instead of hanging on a dead connection.
					if (active.inboundFrameSeq === seqBefore && this.#connections.get(active.socket) === active) {
						this.#evictSocket(
							active.socket,
							WS_CLOSE_TIMEOUT,
							`Companion RPC "${method}" timed out on silent socket`,
						);
					}
					if (READ_ONLY_FALLBACK_METHODS.has(method)) {
						const cachedSnapshot = this.getCachedSnapshot(selected.nodeId);
						return {
							online: false,
							offline: true,
							nodeId: selected.nodeId,
							lastSeenAt: selected.lastSeenAt,
							cachedSnapshot,
							warning: this.#buildOfflineWarning(`RPC "${method}" timed out`, cachedSnapshot),
							error: err.message,
						};
					}
				}
				if (err.code === "DISCONNECTED" || err.code === "SEND_FAILED") {
					const cachedSnapshot = this.getCachedSnapshot(selected.nodeId);
					return {
						online: false,
						offline: true,
						nodeId: selected.nodeId,
						lastSeenAt: selected.lastSeenAt,
						cachedSnapshot,
						warning: this.#buildOfflineWarning(`RPC "${method}" failed (${err.code})`, cachedSnapshot),
						error: err.message,
					};
				}
			}
			throw err;
		}
	}

	/**
	 * Query real activity source health over the Companion Bridge (`activity.health`),
	 * falling back cleanly to cached health / empty state when offline or timed out.
	 */
	async queryActivityHealth(
		nodeId?: string,
		timeoutMs?: number,
		options?: { strictNodeId?: boolean },
	): Promise<CompanionActivityHealthResponse> {
		const preferredTarget = nodeId?.trim() || undefined;
		const selected = this.resolveNode({
			preferredNodeId: preferredTarget,
			strictNodeId: options?.strictNodeId,
		});
		const fallbackKnown = selected
			? this.#knownNodes.get(selected.nodeId)
			: options?.strictNodeId && preferredTarget
				? this.#findKnownNode(preferredTarget)
				: this.#pickFallbackKnownNode(preferredTarget);
		const cachedHealth = fallbackKnown?.cachedHealth ? [...fallbackKnown.cachedHealth] : [];
		const cachedSnapshot = fallbackKnown
			? this.getCachedSnapshot(fallbackKnown.descriptor.nodeId)
			: options?.strictNodeId && preferredTarget
				? null
				: this.getCachedSnapshot(preferredTarget);

		if (!selected) {
			const strictReason =
				options?.strictNodeId && preferredTarget
					? this.#buildStrictNodeUnavailableReason(preferredTarget, fallbackKnown)
					: undefined;
			return {
				online: false,
				offline: true,
				...(fallbackKnown
					? { nodeId: fallbackKnown.descriptor.nodeId, lastSeenAt: fallbackKnown.descriptor.lastSeenAt }
					: {}),
				health: cachedHealth,
				cached: cachedHealth.length > 0,
				cachedSnapshot,
				warning:
					strictReason ??
					(cachedHealth.length > 0
						? "Using cached companion activity health (no online companion node)."
						: "No online companion node available to report activity health."),
				...(strictReason ? { error: strictReason } : {}),
			};
		}

		const active = this.#onlineByNodeId.get(selected.nodeId);
		if (!active) {
			return {
				online: false,
				offline: true,
				nodeId: selected.nodeId,
				lastSeenAt: selected.lastSeenAt,
				health: cachedHealth,
				cached: cachedHealth.length > 0,
				cachedSnapshot,
				warning:
					cachedHealth.length > 0
						? "Using cached companion activity health (companion node offline)."
						: "Companion node is offline.",
			};
		}

		const seqBefore = active.inboundFrameSeq;
		try {
			const rawResult = await active.peer.call("activity.health", {}, timeoutMs);
			const health = normalizeActivityHealthItems(rawResult);
			const known = this.#knownNodes.get(selected.nodeId);
			if (known) {
				known.cachedHealth = health;
				known.descriptor.lastSeenAt = this.#now().toISOString();
			}
			return {
				online: true,
				nodeId: selected.nodeId,
				hostname: selected.hostname,
				health,
				cached: false,
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (
				err instanceof CompanionRpcError &&
				err.code === "TIMEOUT" &&
				active.inboundFrameSeq === seqBefore &&
				this.#connections.get(active.socket) === active
			) {
				this.#evictSocket(
					active.socket,
					WS_CLOSE_TIMEOUT,
					'Companion RPC "activity.health" timed out on silent socket',
				);
			}
			return {
				online: false,
				offline: true,
				nodeId: selected.nodeId,
				lastSeenAt: selected.lastSeenAt,
				health: cachedHealth,
				cached: cachedHealth.length > 0,
				cachedSnapshot,
				warning:
					cachedHealth.length > 0
						? `Using cached companion activity health (${message}).`
						: `Companion activity health query unavailable (${message}).`,
				error: message,
			};
		}
	}

	/**
	 * Forward an `omp_memory.query` RPC to an online desktop companion node,
	 * degrading cleanly to an offline response when no node is reachable.
	 */
	async queryOmpMemory(
		params: CompanionOmpMemoryQueryParams,
		nodeId?: string,
		timeoutMs?: number,
		options?: { strictNodeId?: boolean },
	): Promise<CompanionOmpMemoryQueryResponse> {
		const preferredTarget = nodeId?.trim() || undefined;
		const selected =
			this.resolveNode({
				requiredCapability: "local_memory",
				preferredNodeId: preferredTarget,
				strictNodeId: options?.strictNodeId,
			}) ??
			this.resolveNode({
				preferredNodeId: preferredTarget,
				strictNodeId: options?.strictNodeId,
			});
		const fallbackKnown = selected
			? this.#knownNodes.get(selected.nodeId)
			: options?.strictNodeId && preferredTarget
				? this.#findKnownNode(preferredTarget)
				: this.#pickFallbackKnownNode(preferredTarget);
		const cachedSnapshot = fallbackKnown
			? this.getCachedSnapshot(fallbackKnown.descriptor.nodeId)
			: options?.strictNodeId && preferredTarget
				? null
				: this.getCachedSnapshot(preferredTarget);

		if (!selected) {
			const strictReason =
				options?.strictNodeId && preferredTarget
					? this.#buildStrictNodeUnavailableReason(preferredTarget, fallbackKnown)
					: undefined;
			return {
				online: false,
				offline: true,
				...(fallbackKnown
					? { nodeId: fallbackKnown.descriptor.nodeId, lastSeenAt: fallbackKnown.descriptor.lastSeenAt }
					: {}),
				result: null,
				cachedSnapshot,
				warning: this.#buildOfflineWarning(
					strictReason ?? "no online companion node for omp_memory.query",
					cachedSnapshot,
				),
				...(strictReason ? { error: strictReason } : {}),
			};
		}

		const active = this.#onlineByNodeId.get(selected.nodeId);
		if (!active) {
			return {
				online: false,
				offline: true,
				nodeId: selected.nodeId,
				lastSeenAt: selected.lastSeenAt,
				result: null,
				cachedSnapshot,
				warning: this.#buildOfflineWarning("companion node not connected", cachedSnapshot),
			};
		}

		const seqBefore = active.inboundFrameSeq;
		try {
			const result = await active.peer.call("omp_memory.query", params, timeoutMs);
			const known = this.#knownNodes.get(selected.nodeId);
			if (known) known.descriptor.lastSeenAt = this.#now().toISOString();
			return {
				online: true,
				nodeId: selected.nodeId,
				hostname: selected.hostname,
				result,
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (
				err instanceof CompanionRpcError &&
				err.code === "TIMEOUT" &&
				active.inboundFrameSeq === seqBefore &&
				this.#connections.get(active.socket) === active
			) {
				this.#evictSocket(
					active.socket,
					WS_CLOSE_TIMEOUT,
					'Companion RPC "omp_memory.query" timed out on silent socket',
				);
			}
			return {
				online: false,
				offline: true,
				nodeId: selected.nodeId,
				lastSeenAt: selected.lastSeenAt,
				result: null,
				cachedSnapshot,
				warning: this.#buildOfflineWarning(`omp_memory.query failed (${message})`, cachedSnapshot),
				error: message,
			};
		}
	}

	async #buildLocalBrainMetaMap(brainFs: BotBrainFs): Promise<Map<string, number>> {
		const map = new Map<string, number>();
		const entries = await brainFs.listFiles().catch(() => []);
		for (const entry of entries) {
			const normalized = normalizeRelPath(entry.path);
			map.set(normalized, entry.updatedAt);
		}
		return map;
	}

	async #collectNonSoulBrainFiles(brainFs: BotBrainFs): Promise<CollectedBrainFiles> {
		const files: Record<string, string> = {};
		const fileMeta: Record<string, BrainFileMeta> = {};
		const entries = await brainFs.listFiles().catch(() => []);

		// Prioritize core root markdown files first, then self-authored prompts/*.md modules,
		// then most recently updated daily/, skills/, and reflections/ files so large daily logs
		// never starve core prompts, skills, or reflections.
		const rankTier = (rawPath: string): number => {
			const rel = normalizeRelPath(rawPath);
			if (!rel.includes("/")) return 0;
			if (rel.toLowerCase().startsWith("prompts/")) return 1;
			return 2;
		};
		const eligible = entries
			.filter(entry => isAllowedSyncBrainPath(entry.path) && entry.size <= MAX_SYNC_BRAIN_FILE_BYTES)
			.sort((a, b) => {
				const tierDiff = rankTier(a.path) - rankTier(b.path);
				if (tierDiff !== 0) return tierDiff;
				if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
				return a.path.localeCompare(b.path);
			});

		for (const entry of eligible) {
			if (Object.keys(files).length >= MAX_SYNC_BRAIN_FILES) break;
			const relPath = normalizeRelPath(entry.path);
			const content = await brainFs.readFile(relPath).catch(() => null);
			if (content !== null) {
				files[relPath] = content;
				fileMeta[relPath] = {
					updatedAt: entry.updatedAt,
					sha256: sha256Hex(content),
				};
			}
		}
		return { files, fileMeta };
	}

	async syncAllOnlineNodes(
		store: BotStore,
		brainFs: BotBrainFs,
		options?: { nodeId?: string; sinceIso?: string; direction?: "pull" | "push" | "bidirectional" },
	): Promise<CompanionSyncReport> {
		const direction = options?.direction ?? "bidirectional";
		const allDescriptors = this.listDescriptors();
		const targetFilter = options?.nodeId?.trim() || undefined;
		const resolvedFilterNodeId = targetFilter
			? (this.#findKnownNode(targetFilter)?.descriptor.nodeId ?? targetFilter)
			: undefined;
		const matchesTarget = (node: CompanionNodeDescriptor): boolean => {
			if (!resolvedFilterNodeId) return true;
			return (
				node.nodeId === resolvedFilterNodeId ||
				node.hostname.toLowerCase() === (targetFilter ?? resolvedFilterNodeId).toLowerCase()
			);
		};
		const targetOnline = allDescriptors.filter(node => node.online && matchesTarget(node));
		const offlineNodes = allDescriptors.filter(node => !node.online && matchesTarget(node)).map(node => node.nodeId);

		const report: CompanionSyncReport = {
			ok: targetOnline.length > 0,
			syncedAt: this.#now().toISOString(),
			syncedNodes: [],
			offlineNodes,
			memoriesPulled: 0,
			memoriesPushed: 0,
			memoriesSynced: 0,
			openLoopsPulled: 0,
			openLoopsPushed: 0,
			openLoopsSynced: 0,
			brainFilesMerged: 0,
			message: "",
			errors: [],
		};

		if (targetOnline.length === 0) {
			report.ok = false;
			report.message = "No online companion desktop nodes to sync";
			report.error = "No online companion desktop nodes connected.";
			return report;
		}

		for (const node of targetOnline) {
			const detail: CompanionNodeSyncDetail = {
				nodeId: node.nodeId,
				hostname: node.hostname,
				ok: true,
				memoriesPulled: 0,
				memoriesPushed: 0,
				openLoopsPulled: 0,
				openLoopsPushed: 0,
				brainFilesPulled: 0,
				brainFilesPushed: 0,
			};
			try {
				const watermarkKey = `companion_sync:${node.nodeId}`;
				const sinceIso = options?.sinceIso ?? store.getWatermark(watermarkKey)?.cursor ?? undefined;
				const knownNode = this.#knownNodes.get(node.nodeId);
				const lastSyncMs = knownNode?.lastSyncAt ?? (sinceIso ? parseIsoMs(sinceIso) : 0);

				// 1. Pull memories & open loops from desktop node
				if (direction === "pull" || direction === "bidirectional") {
					const pulled = await this.callNode("memory.sync_pull", sinceIso ? { since: sinceIso } : {}, {
						preferredNodeId: node.nodeId,
						strictNodeId: true,
					});
					if (pulled.online) {
						const delta: BotMemorySyncDelta = {
							exportedAt: pulled.result.serverTime || this.#now().toISOString(),
							sinceIso: sinceIso ?? null,
							memories: Array.isArray(pulled.result.memories) ? (pulled.result.memories as BotMemoryItem[]) : [],
							openLoops: Array.isArray(pulled.result.openLoops)
								? (pulled.result.openLoops as BotOpenLoop[])
								: [],
						};
						const applied = this.#applySyncDelta(store, delta);
						detail.memoriesPulled = applied.memoriesInserted + applied.memoriesUpdated;
						detail.openLoopsPulled = applied.openLoopsInserted + applied.openLoopsUpdated;
					}
				}

				// 2. Push local remote-host memories & open loops to desktop node
				if (direction === "push" || direction === "bidirectional") {
					const localDelta = this.#exportSyncDelta(store, sinceIso ?? null);
					if (localDelta.memories.length > 0 || localDelta.openLoops.length > 0) {
						const pushed = await this.callNode(
							"memory.sync_push",
							{
								memories: localDelta.memories,
								openLoops: localDelta.openLoops,
							},
							{ preferredNodeId: node.nodeId, strictNodeId: true },
						);
						if (pushed.online) {
							detail.memoriesPushed = localDelta.memories.length;
							detail.openLoopsPushed = localDelta.openLoops.length;
						}
					}
				}

				// 3. Conflict-safe bidirectional non-SOUL brain files merge (core + prompts/*.md + daily/ + skills/ + reflections/; SOUL.md & ADVISOR.md strictly skipped)
				let pulledBrainFiles: Record<string, string> | null = null;
				let pulledBrainMeta: Record<string, Partial<BrainFileMeta>> = {};
				let pulledHeadSha: string | null = null;

				if (direction === "pull" || direction === "bidirectional") {
					const pulledBrain = await this.callNode(
						"brain.pull",
						{},
						{ preferredNodeId: node.nodeId, strictNodeId: true },
					).catch(() => null);
					if (pulledBrain?.online && pulledBrain.result.files) {
						pulledBrainFiles = pulledBrain.result.files;
						pulledHeadSha = typeof pulledBrain.result.headSha === "string" ? pulledBrain.result.headSha : null;
						const pulledResRec = pulledBrain.result as Record<string, unknown>;
						pulledBrainMeta = parseIncomingBrainFileMeta(
							pulledResRec.fileMeta ??
								pulledResRec.updatedAtByFile ??
								pulledResRec.mtimes ??
								pulledResRec.fileMtimes,
						);
						const sameRemoteHead =
							pulledHeadSha !== null &&
							knownNode?.lastRemoteBrainHeadSha !== null &&
							knownNode?.lastRemoteBrainHeadSha === pulledHeadSha;
						const localMeta = await this.#buildLocalBrainMetaMap(brainFs);
						const pulledPaths: string[] = [];

						for (const [rawRelPath, content] of Object.entries(pulledBrain.result.files)) {
							if (typeof content !== "string" || !isAllowedSyncBrainPath(rawRelPath)) continue;
							const relPath = normalizeRelPath(rawRelPath);
							try {
								const existing = await brainFs.readFile(relPath);
								if (existing !== null && sha256Hex(existing) === sha256Hex(content)) {
									continue;
								}
								const localUpdatedAt = localMeta.get(relPath);
								const remoteUpdatedAt = pulledBrainMeta[relPath]?.updatedAt;
								if (
									remoteUpdatedAt !== undefined &&
									localUpdatedAt !== undefined &&
									remoteUpdatedAt < localUpdatedAt
								) {
									// Never overwrite a newer local edit with an older remote edit.
									continue;
								}
								if (
									remoteUpdatedAt === undefined &&
									sameRemoteHead &&
									localUpdatedAt !== undefined &&
									lastSyncMs > 0 &&
									localUpdatedAt > lastSyncMs
								) {
									// Remote brain HEAD hasn't moved since last sync while local file changed -> preserve local edit.
									continue;
								}
								await brainFs.writeFile(relPath, content, {
									actor: "companion-sync",
									commitMessage: `brain(sync): merge ${relPath} from ${node.hostname}`,
									protectedSoulWrite: true,
								});
								detail.brainFilesPulled += 1;
								pulledPaths.push(relPath);
							} catch {
								// ignore protected/invalid brain paths
							}
						}
						if (pulledPaths.length > 0) {
							try {
								this.#onBrainUpdated?.(pulledPaths);
							} catch {
								// Callback errors must never disrupt companion sync
							}
						}
					}
				}

				if (direction === "push" || direction === "bidirectional") {
					const collectedLocal = await this.#collectNonSoulBrainFiles(brainFs);
					const filesToPush: Record<string, string> = {};
					const metaToPush: Record<string, BrainFileMeta> = {};

					for (const [relPath, content] of Object.entries(collectedLocal.files)) {
						const localMeta = collectedLocal.fileMeta[relPath];
						const remoteContent = pulledBrainFiles?.[relPath];
						if (typeof remoteContent === "string" && sha256Hex(remoteContent) === localMeta?.sha256) {
							continue;
						}
						const remoteUpdatedAt = pulledBrainMeta[relPath]?.updatedAt;
						if (
							remoteUpdatedAt !== undefined &&
							localMeta !== undefined &&
							localMeta.updatedAt < remoteUpdatedAt
						) {
							// Never push an older local file over a newer remote edit.
							continue;
						}
						filesToPush[relPath] = content;
						if (localMeta) metaToPush[relPath] = localMeta;
					}

					if (Object.keys(filesToPush).length > 0) {
						const pushPayload = {
							files: filesToPush,
							fileMeta: metaToPush,
							commitMessage: "brain(sync): merge from remote bot-host",
						};
						const pushedBrain = await this.callNode("brain.push", pushPayload, {
							preferredNodeId: node.nodeId,
							strictNodeId: true,
						}).catch(() => null);
						if (pushedBrain?.online && pushedBrain.result.applied) {
							detail.brainFilesPushed = Object.keys(filesToPush).length;
						}
					}
				}

				// 4. Refresh cached offline snapshot (best-effort)
				const fetchedSnap = await this.callNode(
					"snapshot.fetch",
					{},
					{ preferredNodeId: node.nodeId, strictNodeId: true },
				).catch(() => null);
				const now = this.#now();
				const known = this.#knownNodes.get(node.nodeId);
				if (known) {
					if (fetchedSnap?.online && fetchedSnap.result) {
						known.snapshot = stripSnapshotMeta(fetchedSnap.result);
					}
					if (pulledHeadSha) {
						known.lastRemoteBrainHeadSha = pulledHeadSha;
					}
					known.lastSyncAt = now.getTime();
					known.descriptor.lastSeenAt = now.toISOString();
					this.#persistNode(known);
				}

				store.setWatermark(watermarkKey, now.toISOString(), now.getTime());
				report.memoriesPulled += detail.memoriesPulled;
				report.memoriesPushed += detail.memoriesPushed;
				report.openLoopsPulled += detail.openLoopsPulled;
				report.openLoopsPushed += detail.openLoopsPushed;
				report.brainFilesMerged += detail.brainFilesPulled + detail.brainFilesPushed;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				detail.ok = false;
				detail.error = message;
				report.ok = false;
				report.errors.push({ nodeId: node.nodeId, error: message });
			}
			report.syncedNodes.push(detail);
		}

		report.syncedAt = this.#now().toISOString();
		report.memoriesSynced = report.memoriesPulled + report.memoriesPushed;
		report.openLoopsSynced = report.openLoopsPulled + report.openLoopsPushed;
		if (report.errors.length > 0) {
			report.ok = false;
			report.error = report.errors.map(e => `${e.nodeId}: ${e.error}`).join("; ");
			report.message = `Sync completed with ${report.errors.length} error(s) across ${report.syncedNodes.length} companion node(s).`;
		} else {
			report.ok = true;
			report.message = `Synced ${report.syncedNodes.length} companion node(s): ${report.memoriesSynced} memories, ${report.openLoopsSynced} open loops, ${report.brainFilesMerged} brain files.`;
		}

		this.#emitNodes();
		return report;
	}

	dispose(): void {
		this.#disposed = true;
		this.#stopTimers();
		for (const conn of [...this.#connections.values()]) {
			conn.peer.rejectAll("Companion mesh hub disposed", "DISCONNECTED");
			try {
				conn.socket.close(1001, "Server shutting down");
			} catch {
				// ignore
			}
		}
		this.#connections.clear();
		this.#onlineByNodeId.clear();
	}
}
