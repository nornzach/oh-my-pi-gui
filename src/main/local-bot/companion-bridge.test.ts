import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { BotBrainFs } from "../../shared/bot-core/brain-fs";
import type { BotActivityWatermark } from "../../shared/bot-core/memory-db";
import type { BotBrainFileEntry } from "../../shared/bot-protocol";
import {
	COMPANION_BRIDGE_PROTOCOL_VERSION,
	type CompanionBridgeFrame,
	type CompanionNodeCapability,
	CompanionRpcPeer,
	parseCompanionBridgeFrame,
	serializeCompanionBridgeFrame,
} from "../../shared/companion-bridge-protocol";
import type { ActivityDigest, ActivitySourceHealth } from "../activity-hub";
import {
	CompanionMeshHub,
	type CompanionSocketLike as HubSocketLike,
	isAllowedSyncBrainPath as isHubAllowedSyncBrainPath,
	WS_CLOSE_TIMEOUT,
} from "../bot-host/companion-hub";
import type { BotStore } from "../bot-host/store";
import {
	type CompanionSocketLike as ClientSocketLike,
	CompanionBridgeClient,
	type CompanionBridgeDeps,
	type CompanionBridgeStatus,
	isAllowedSyncBrainPath as isClientAllowedSyncBrainPath,
} from "./companion-bridge";

type SocketEventListener =
	| (() => void)
	| ((event: { data: unknown }) => void)
	| ((event: { code?: number; reason?: string }) => void)
	| ((event: unknown) => void);

class FakeClientSocket implements ClientSocketLike {
	readonly sent: string[] = [];
	readonly closedWith: Array<{ code?: number; reason?: string }> = [];
	readonly #listeners = new Map<string, Set<SocketEventListener>>();
	readonly #onSend?: (data: string, socket: FakeClientSocket) => void;
	#readyState = 0;

	constructor(options?: { autoOpen?: boolean; onSend?: (data: string, socket: FakeClientSocket) => void }) {
		this.#onSend = options?.onSend;
		if (options?.autoOpen) {
			queueMicrotask(() => {
				if (this.#readyState === 0) this.emitOpen();
			});
		}
	}

	get readyState(): number {
		return this.#readyState;
	}

	send(data: string): void {
		this.sent.push(data);
		this.#onSend?.(data, this);
	}

	close(code?: number, reason?: string): void {
		this.closedWith.push({ code, reason });
		if (this.#readyState === 3) return;
		this.#readyState = 3;
		this.#emit("close", { code: code ?? 1000, reason: reason ?? "" });
	}

	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
	addEventListener(type: string, listener: SocketEventListener): void {
		let set = this.#listeners.get(type);
		if (!set) {
			set = new Set();
			this.#listeners.set(type, set);
		}
		set.add(listener);
	}

	removeEventListener(type: string, listener: (...args: unknown[]) => void): void {
		this.#listeners.get(type)?.delete(listener as SocketEventListener);
	}

	emitOpen(): void {
		this.#readyState = 1;
		this.#emit("open");
	}

	emitMessage(data: unknown): void {
		this.#emit("message", { data });
	}

	emitError(err: unknown): void {
		this.#emit("error", err);
	}

	emitClose(code?: number, reason?: string): void {
		this.#readyState = 3;
		this.#emit("close", { code, reason });
	}

	#emit(type: string, payload?: unknown): void {
		for (const fn of [...(this.#listeners.get(type) ?? [])]) {
			if (payload === undefined) {
				(fn as () => void)();
			} else {
				(fn as (arg: unknown) => void)(payload);
			}
		}
	}
}

function createFakeClientSocket(options?: {
	autoOpen?: boolean;
	onSend?: (data: string, socket: FakeClientSocket) => void;
}): FakeClientSocket {
	return new FakeClientSocket(options);
}

interface FakeHubSocket extends HubSocketLike {
	readyState: number;
	readonly sent: string[];
	readonly closedWith: Array<{ code?: number; reason?: string }>;
	throwOnSend: boolean;
}

function createFakeHubSocket(): FakeHubSocket {
	const sent: string[] = [];
	const closedWith: Array<{ code?: number; reason?: string }> = [];
	const sock: FakeHubSocket = {
		readyState: 1,
		sent,
		closedWith,
		throwOnSend: false,
		send(data: string) {
			if (sock.throwOnSend) {
				throw new Error("EPIPE: socket write failed");
			}
			sent.push(data);
		},
		close(code?: number, reason?: string) {
			closedWith.push({ code, reason });
			sock.readyState = 3;
		},
	};
	return sock;
}

interface InMemoryBrain {
	brainFs: BotBrainFs;
	files: Map<string, { content: string; updatedAt: number }>;
	writes: Array<{ relPath: string; content: string }>;
}

function createInMemoryBrain(initial: Record<string, { content: string; updatedAt?: number }> = {}): InMemoryBrain {
	const files = new Map<string, { content: string; updatedAt: number }>();
	const writes: Array<{ relPath: string; content: string }> = [];
	let seq = 1;
	for (const [k, v] of Object.entries(initial)) {
		files.set(k, { content: v.content, updatedAt: v.updatedAt ?? 1_000 });
	}
	const brainFs = {
		listFiles: async (): Promise<BotBrainFileEntry[]> =>
			[...files.entries()].map(([p, rec]) => ({
				path: p,
				size: Buffer.byteLength(rec.content, "utf8"),
				updatedAt: rec.updatedAt,
				isDirectory: false,
			})),
		readFile: async (relPath: string): Promise<string | null> => files.get(relPath)?.content ?? null,
		writeFile: async (relPath: string, content: string) => {
			writes.push({ relPath, content });
			files.set(relPath, { content, updatedAt: Date.now() + seq });
			return { path: relPath, bytes: Buffer.byteLength(content, "utf8"), commitSha: `sha-${seq++}`, warnings: [] };
		},
		listCommits: async () => [{ sha: `sha-${seq}`, message: "init", author: "test", date: new Date().toISOString() }],
	} as unknown as BotBrainFs;

	return { brainFs, files, writes };
}

function createMockClientDeps(overrides: Partial<CompanionBridgeDeps> = {}): {
	deps: CompanionBridgeDeps;
	digestSpy: Mock;
	healthSpy: Mock;
	refreshSpy: Mock;
	brain: InMemoryBrain;
	statuses: CompanionBridgeStatus[];
} {
	const brain = createInMemoryBrain({
		"SOUL.md": { content: "# Local SOUL", updatedAt: 5_000 },
		"ADVISOR.md": { content: "# Local ADVISOR", updatedAt: 5_000 },
		"USER.md": { content: "# Local USER", updatedAt: 5_000 },
		"prompts/custom.md": { content: "# Local Custom Prompt", updatedAt: 5_000 },
		"extensions/evil.ts": { content: "export const bad = true;", updatedAt: 5_000 },
	});
	const digestSpy = vi.fn(
		async (): Promise<ActivityDigest> => ({
			generatedAt: new Date().toISOString(),
			items: [],
			bySource: {},
			succeededSources: [],
			failedSources: [],
			warnings: [],
		}),
	);
	const healthSpy = vi.fn(
		async (): Promise<ActivitySourceHealth[]> => [
			{ source: "omp", enabled: true, available: true, itemCount: 3 },
			{ source: "screenpipe", enabled: false, available: false },
		],
	);
	const refreshSpy = vi.fn(async () => {});
	const statuses: CompanionBridgeStatus[] = [];
	const watermarks = new Map<string, BotActivityWatermark>();

	const deps: CompanionBridgeDeps = {
		nodeId: "node-mac-1",
		hostname: "Zach-MBP.local",
		platform: "darwin",
		appVersion: "1.9.1",
		getCapabilities: () => ["omp_sessions", "local_git", "local_bot", "local_memory"],
		activityHub: {
			digest: digestSpy,
			readItem: vi.fn(async () => null),
			healthCheck: healthSpy,
			formatDigestForPrompt: () => "empty",
		},
		brainFs: brain.brainFs,
		store: {
			listOpenLoops: () => [],
			getWatermark: (source: string) => watermarks.get(source) ?? null,
			setWatermark: (source: string, cursor: string, now = Date.now()): BotActivityWatermark => {
				const record: BotActivityWatermark = { source, cursor, updatedAt: now };
				watermarks.set(source, record);
				return record;
			},
			exportSyncDelta: () => ({
				exportedAt: new Date().toISOString(),
				sinceIso: null,
				memories: [],
				openLoops: [],
			}),
			applySyncDelta: () => ({
				memoriesInserted: 0,
				memoriesUpdated: 0,
				memoriesSkipped: 0,
				openLoopsInserted: 0,
				openLoopsUpdated: 0,
				openLoopsSkipped: 0,
			}),
		},
		invokeLocalBot: async () => ({ reply: "ok", botId: "local-chief" }),
		refreshWorkspaces: refreshSpy,
		onStatusChange: status => statuses.push(status),
		...overrides,
	};

	return { deps, digestSpy, healthSpy, refreshSpy, brain, statuses };
}

function createMockHubStore(): BotStore {
	const watermarks = new Map<string, { cursor: string; updatedAt: number }>();
	const snapshots = new Map<string, unknown>();
	return {
		upsertCompanionSnapshot: (record: { nodeId: string }) => {
			snapshots.set(record.nodeId, record);
		},
		getCompanionSnapshot: (nodeId: string) => snapshots.get(nodeId) ?? null,
		listCompanionSnapshots: () => [...snapshots.values()],
		getWatermark: (key: string) => watermarks.get(key) ?? null,
		setWatermark: (key: string, cursor: string, updatedAt = Date.now()) => {
			watermarks.set(key, { cursor, updatedAt });
		},
		exportSyncDelta: () => ({
			exportedAt: new Date().toISOString(),
			sinceIso: null,
			memories: [],
			openLoops: [],
		}),
		applySyncDelta: () => ({
			memoriesInserted: 0,
			memoriesUpdated: 0,
			memoriesSkipped: 0,
			openLoopsInserted: 0,
			openLoopsUpdated: 0,
			openLoopsSkipped: 0,
		}),
	} as unknown as BotStore;
}

async function helloNode(
	hub: CompanionMeshHub,
	socket: FakeHubSocket,
	node: { nodeId: string; hostname: string; capabilities?: CompanionNodeCapability[]; platform?: string },
): Promise<void> {
	hub.attachSocket(socket);
	await hub.handleMessage(
		socket,
		serializeCompanionBridgeFrame({
			type: "hello",
			protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION,
			node: {
				nodeId: node.nodeId,
				hostname: node.hostname,
				platform: node.platform ?? "darwin",
				capabilities: node.capabilities ?? ["omp_sessions", "local_bot", "local_memory"],
			},
		}),
	);
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const fn of cleanups.splice(0)) {
		fn();
	}
	vi.useRealTimers();
});

describe("CompanionMeshHub + CompanionBridgeClient close codes & reconnect hardening (P0-13, P0-14)", () => {
	it("evicts silent/stale/heartbeat-failed sockets with WS close code 4008 (NEVER 4001)", async () => {
		vi.useFakeTimers();
		let nowMs = Date.parse("2026-12-28T10:00:00.000Z");
		const hub = new CompanionMeshHub({
			pingIntervalMs: 1_000,
			staleTimeoutMs: 2_500,
			defaultRpcTimeoutMs: 100,
			now: () => new Date(nowMs),
		});
		cleanups.push(() => hub.dispose());

		// 1. Heartbeat send failure closes with 4008
		const brokenHeartbeatSock = createFakeHubSocket();
		await helloNode(hub, brokenHeartbeatSock, { nodeId: "node-broken", hostname: "broken.local" });
		brokenHeartbeatSock.throwOnSend = true;
		nowMs += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(brokenHeartbeatSock.closedWith[0]?.code).toBe(WS_CLOSE_TIMEOUT);
		expect(brokenHeartbeatSock.closedWith[0]?.code).toBe(4008);
		expect(brokenHeartbeatSock.closedWith[0]?.code).not.toBe(4001);

		// 2. Stale heartbeat sweep timeout closes with 4008
		const staleSock = createFakeHubSocket();
		await helloNode(hub, staleSock, { nodeId: "node-stale", hostname: "stale.local" });
		nowMs += 3_000;
		await vi.advanceTimersByTimeAsync(1_500);
		expect(staleSock.closedWith[0]?.code).toBe(4008);
		expect(staleSock.closedWith[0]?.code).not.toBe(4001);

		// 3. Silent-socket RPC timeouts (callNode, queryActivityHealth, queryOmpMemory) all close with 4008
		const rpcSock = createFakeHubSocket();
		await helloNode(hub, rpcSock, { nodeId: "node-rpc", hostname: "rpc.local" });
		const digestPromise = hub.callNode("activity.digest", {}, { preferredNodeId: "node-rpc", timeoutMs: 80 });
		await vi.advanceTimersByTimeAsync(100);
		const digestRes = await digestPromise;
		expect(digestRes.online).toBe(false);
		expect(rpcSock.closedWith[0]?.code).toBe(4008);

		const healthSock = createFakeHubSocket();
		await helloNode(hub, healthSock, { nodeId: "node-health", hostname: "health.local" });
		const healthPromise = hub.queryActivityHealth("node-health", 80);
		await vi.advanceTimersByTimeAsync(100);
		const healthRes = await healthPromise;
		expect(healthRes.online).toBe(false);
		expect(healthSock.closedWith[0]?.code).toBe(4008);

		const memSock = createFakeHubSocket();
		await helloNode(hub, memSock, { nodeId: "node-mem", hostname: "mem.local" });
		const memPromise = hub.queryOmpMemory({ action: "overview" }, "node-mem", 80);
		await vi.advanceTimersByTimeAsync(100);
		const memRes = await memPromise;
		expect(memRes.online).toBe(false);
		expect(memSock.closedWith[0]?.code).toBe(4008);
	});

	it("reconnects automatically on close code 4008, stops on 4001 and HTTP 401/403 upgrade errors", async () => {
		vi.useFakeTimers();
		const createdSockets: FakeClientSocket[] = [];
		const { deps } = createMockClientDeps({
			reconnectDelaysMs: [50, 100],
			connectTimeoutMs: 1_000,
			webSocketFactory: () => {
				const sock = createFakeClientSocket({
					autoOpen: true,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (frame?.type === "hello") {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
						}
					},
				});
				createdSockets.push(sock);
				return sock;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		const connRes = await client.connect({ remoteUrl: "https://host.example", token: "tok-1" });
		expect(connRes.ok).toBe(true);
		expect(createdSockets).toHaveLength(1);
		expect(client.getStatus().connected).toBe(true);

		// Server evicts socket with 4008 (heartbeat/RPC timeout) -> client MUST schedule reconnect!
		createdSockets[0]!.emitClose(4008, "Companion heartbeat timeout");
		expect(client.getStatus().connected).toBe(false);

		await vi.advanceTimersByTimeAsync(60);
		expect(createdSockets).toHaveLength(2);
		expect(client.getStatus().connected).toBe(true);

		// Server revokes token with 4001 -> client MUST stop reconnecting permanently!
		createdSockets[1]!.emitClose(4001, "Token revoked");
		expect(client.getStatus().connected).toBe(false);
		expect(client.getStatus().error).toContain("Authentication rejected");

		await vi.advanceTimersByTimeAsync(500);
		expect(createdSockets).toHaveLength(2);

		// Direct WS HTTP 401 upgrade error followed by 1006 MUST also stop reconnecting!
		const authFailSockets: FakeClientSocket[] = [];
		const authDeps = createMockClientDeps({
			reconnectDelaysMs: [50, 100],
			connectTimeoutMs: 1_000,
			webSocketFactory: () => {
				const sock = createFakeClientSocket({ autoOpen: false });
				authFailSockets.push(sock);
				queueMicrotask(() => {
					sock.emitError({ message: "WebSocket error", error: new Error("Unexpected server response: 401") });
					sock.emitClose(1006, "");
				});
				return sock;
			},
		});
		const authClient = new CompanionBridgeClient(authDeps.deps);
		cleanups.push(() => authClient.disconnect());

		const authRes = await authClient.connect({ remoteUrl: "https://host.example", token: "bad-tok" });
		expect(authRes.ok).toBe(false);
		expect(authRes.error).toContain("Authentication rejected");
		await vi.advanceTimersByTimeAsync(500);
		expect(authFailSockets).toHaveLength(1);
	});

	it("keeps handshakeTimer active on auto-reconnect (waitForAck: false) so stalled sockets time out, close, and retry", async () => {
		vi.useFakeTimers();
		const sockets: FakeClientSocket[] = [];
		const { deps, statuses } = createMockClientDeps({
			reconnectDelaysMs: [50, 50],
			connectTimeoutMs: 1_000,
			webSocketFactory: () => {
				const attempt = sockets.length;
				const sock = createFakeClientSocket({
					autoOpen: true,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (frame?.type !== "hello") return;
						// Attempt 0 (initial connect) and Attempt 2 (retry after stalled reconnect) succeed;
						// Attempt 1 (first auto-reconnect, waitForAck=false) opens TCP but NEVER sends hello_ack!
						if (attempt === 0 || attempt >= 2) {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
						}
					},
				});
				sockets.push(sock);
				return sock;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		expect((await client.connect({ remoteUrl: "https://host.example", token: "tok-1" })).ok).toBe(true);
		expect(sockets).toHaveLength(1);

		// Drop initial socket -> triggers auto-reconnect (waitForAck: false) after 50ms.
		sockets[0]!.emitClose(4008, "Companion heartbeat timeout");
		await vi.advanceTimersByTimeAsync(60);
		expect(sockets).toHaveLength(2);
		expect(client.getStatus().connected).toBe(false);

		// Attempt 1 never sends hello_ack -> after connectTimeoutMs (1000ms), handshakeTimer MUST close it and retry!
		await vi.advanceTimersByTimeAsync(1_010);
		expect(sockets[1]!.closedWith.length).toBeGreaterThanOrEqual(1);
		expect(statuses.some(s => s.error === "Companion handshake timed out.")).toBe(true);

		// Scheduled retry opens Attempt 2 and succeeds cleanly!
		await vi.advanceTimersByTimeAsync(60);
		expect(sockets).toHaveLength(3);
		expect(client.getStatus().connected).toBe(true);
		expect(client.getStatus().error).toBeNull();
	});

	it("supports reconnectNow() and resumeFromWake() across laptop sleep and resets backoff", async () => {
		vi.useFakeTimers();
		const sockets: FakeClientSocket[] = [];
		const { deps } = createMockClientDeps({
			reconnectDelaysMs: [30_000],
			pingIntervalMs: 1_000,
			connectTimeoutMs: 1_000,
			webSocketFactory: () => {
				const sock = createFakeClientSocket({
					autoOpen: true,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (frame?.type === "hello") {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
						}
					},
				});
				sockets.push(sock);
				return sock;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		expect((await client.connect({ remoteUrl: "https://host.example", token: "tok-1" })).ok).toBe(true);
		expect(sockets).toHaveLength(1);

		// Simulate disconnect with long 30s backoff pending -> reconnectNow() reconnects immediately!
		sockets[0]!.emitClose(1006, "Network changed");
		expect(client.getStatus().connected).toBe(false);

		const wakeRes = await client.reconnectNow();
		expect(wakeRes.ok).toBe(true);
		expect(sockets).toHaveLength(2);
		expect(client.getStatus().connected).toBe(true);

		// Simulate laptop sleep making the open socket stale (> pingIntervalMs since last pong) -> resumeFromWake() reconnects!
		vi.setSystemTime(Date.now() + 5_000);
		client.resumeFromWake();
		await vi.advanceTimersByTimeAsync(10);
		expect(sockets).toHaveLength(3);
		expect(client.getStatus().connected).toBe(true);

		// After manual disconnect, resumeFromWake() & reconnectNow() must NOT reconnect.
		client.disconnect();
		client.resumeFromWake();
		const afterManual = await client.reconnectNow();
		expect(afterManual.ok).toBe(false);
		expect(sockets).toHaveLength(3);
	});

	it("validates remoteUrl and token in connect() BEFORE tearing down an active healthy connection or mutating config", async () => {
		const sockets: FakeClientSocket[] = [];
		const { deps } = createMockClientDeps({
			webSocketFactory: () => {
				const sock = createFakeClientSocket({
					autoOpen: true,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (frame?.type === "hello") {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
						}
					},
				});
				sockets.push(sock);
				return sock;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		expect((await client.connect({ remoteUrl: "https://good.example", token: "valid-token" })).ok).toBe(true);
		expect(client.getStatus().connected).toBe(true);
		expect(client.getStatus().remoteUrl).toBe("https://good.example");

		// Invalid attempts must fail cleanly while keeping the existing healthy connection untouched!
		const emptyToken = await client.connect({ remoteUrl: "https://other.example", token: "   " });
		expect(emptyToken.ok).toBe(false);
		const badUrl = await client.connect({ remoteUrl: "ftp://invalid-protocol", token: "tok" });
		expect(badUrl.ok).toBe(false);
		const emptyUrl = await client.connect({ remoteUrl: "   ", token: "tok" });
		expect(emptyUrl.ok).toBe(false);

		expect(sockets).toHaveLength(1);
		expect(sockets[0]!.closedWith).toHaveLength(0);
		expect(client.getStatus()).toMatchObject({
			connected: true,
			remoteUrl: "https://good.example",
			error: null,
		});
	});
});

describe("CompanionBridgeClient non-Hub activity.digest & prompts/*.md sync (P2-7)", () => {
	it("returns empty ActivityDigest without scanning Hub sources when activity.digest requests only non-Hub sources", async () => {
		let serverPeer!: CompanionRpcPeer;
		let clientSocket!: FakeClientSocket;
		const { deps, digestSpy, healthSpy, refreshSpy } = createMockClientDeps({
			webSocketFactory: () => {
				clientSocket = createFakeClientSocket({
					autoOpen: true,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (!frame) return;
						if (frame.type === "hello") {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
							return;
						}
						if (frame.type === "rpc_request" || frame.type === "rpc_response") {
							void serverPeer.handleFrame(frame);
						}
					},
				});
				serverPeer = new CompanionRpcPeer({
					send: frame => {
						clientSocket.emitMessage(serializeCompanionBridgeFrame(frame));
					},
				});
				return clientSocket;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());
		expect((await client.connect({ remoteUrl: "https://host.example", token: "tok" })).ok).toBe(true);

		// Reset spies after initial snapshot_push triggered on connect.
		await new Promise(resolve => setTimeout(resolve, 10));
		digestSpy.mockClear();
		healthSpy.mockClear();
		refreshSpy.mockClear();

		// Requesting ONLY non-Hub sources (e.g. ["norn-m"] or unknown source) MUST return empty digest WITHOUT calling activityHub.digest!
		const nonHubRes = await serverPeer.call("activity.digest", {
			since: "24h",
			sources: ["norn-m"],
		});
		expect(digestSpy).not.toHaveBeenCalled();
		expect(refreshSpy).not.toHaveBeenCalled();
		expect(nonHubRes.digest).toMatchObject({
			since: "24h",
			items: [],
			bySource: {},
			succeededSources: [],
			failedSources: [],
			warnings: [],
		});

		// Same for activity.health with only non-Hub sources: returns [] without scanning Hub.
		const nonHubHealth = await serverPeer.call("activity.health", { sources: ["norn-m"] });
		expect(nonHubHealth).toEqual([]);
		expect(healthSpy).not.toHaveBeenCalled();

		// Mixed non-Hub + valid Hub source passes ONLY the valid Hub source ("omp") to activityHub.digest.
		await serverPeer.call("activity.digest", { sources: ["norn-m", "omp"] });
		expect(digestSpy).toHaveBeenCalledTimes(1);
		expect(digestSpy).toHaveBeenCalledWith(expect.objectContaining({ sources: ["omp"] }));

		// Valid Hub source "screenpipe" passes ONLY ["screenpipe"], never undefined.
		digestSpy.mockClear();
		await serverPeer.call("activity.digest", { sources: ["screenpipe"] });
		expect(digestSpy).toHaveBeenCalledTimes(1);
		expect(digestSpy).toHaveBeenCalledWith(expect.objectContaining({ sources: ["screenpipe"] }));
	});

	it("syncs prompts/custom.md on both CompanionMeshHub and CompanionBridgeClient while blocking SOUL.md, ADVISOR.md, and extensions/", async () => {
		// Direct allowlist invariants on both sides
		for (const check of [isHubAllowedSyncBrainPath, isClientAllowedSyncBrainPath]) {
			expect(check("prompts/custom.md")).toBe(true);
			expect(check("prompts/nested/guide.md")).toBe(true);
			expect(check("USER.md")).toBe(true);
			expect(check("SOUL.md")).toBe(false);
			expect(check("ADVISOR.md")).toBe(false);
			expect(check("prompts/SOUL.md")).toBe(false);
			expect(check("prompts/ADVISOR.md")).toBe(false);
			expect(check("prompts/.hidden.md")).toBe(false);
			expect(check("prompts/script.js")).toBe(false);
			expect(check("extensions/plugin.ts")).toBe(false);
			expect(check(".git/config")).toBe(false);
			expect(check("../SOUL.md")).toBe(false);
		}

		// End-to-end CompanionMeshHub <-> CompanionBridgeClient wire sync!
		const hubBrain = createInMemoryBrain({
			"SOUL.md": { content: "# Hub SOUL", updatedAt: 5_000 },
			"ADVISOR.md": { content: "# Hub ADVISOR", updatedAt: 5_000 },
			"prompts/from-hub.md": { content: "# Hub Prompt Module", updatedAt: 6_000 },
			"extensions/hub-ext.ts": { content: "console.log('blocked');", updatedAt: 6_000 },
		});
		const hubStore = createMockHubStore();
		const hub = new CompanionMeshHub({ store: hubStore, brainFs: hubBrain.brainFs });
		cleanups.push(() => hub.dispose());

		let hubSocket!: FakeHubSocket;
		let clientSocket!: FakeClientSocket;
		const { deps, brain: clientBrain } = createMockClientDeps({
			webSocketFactory: () => {
				clientSocket = createFakeClientSocket({
					autoOpen: true,
					onSend: raw => {
						queueMicrotask(() => {
							void hub.handleMessage(hubSocket, raw);
						});
					},
				});
				hubSocket = {
					readyState: 1,
					sent: [],
					closedWith: [],
					throwOnSend: false,
					send(data: string) {
						this.sent.push(data);
						queueMicrotask(() => {
							clientSocket.emitMessage(data);
						});
					},
					close(code?: number, reason?: string) {
						this.closedWith.push({ code, reason });
						this.readyState = 3;
						queueMicrotask(() => {
							clientSocket.emitClose(code, reason);
						});
					},
				};
				hub.attachSocket(hubSocket);
				return clientSocket;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		expect((await client.connect({ remoteUrl: "https://host.example", token: "tok" })).ok).toBe(true);

		// 1. CompanionMeshHub.syncAllOnlineNodes() pulls prompts/custom.md from client and pushes prompts/from-hub.md to client
		const hubSync = await hub.syncAllOnlineNodes(hubStore, hubBrain.brainFs, { nodeId: "zach-mbp.local" });
		expect(hubSync.ok).toBe(true);
		expect(hubBrain.files.get("prompts/custom.md")?.content).toBe("# Local Custom Prompt");
		expect(hubBrain.files.get("SOUL.md")?.content).toBe("# Hub SOUL");
		expect(hubBrain.files.get("ADVISOR.md")?.content).toBe("# Hub ADVISOR");
		expect(hubBrain.files.has("extensions/evil.ts")).toBe(false);

		expect(clientBrain.files.get("prompts/from-hub.md")?.content).toBe("# Hub Prompt Module");
		expect(clientBrain.files.get("SOUL.md")?.content).toBe("# Local SOUL");
		expect(clientBrain.files.get("ADVISOR.md")?.content).toBe("# Local ADVISOR");
		expect(clientBrain.files.has("extensions/hub-ext.ts")).toBe(false);

		// 2. Client-initiated syncNow() also syncs new prompts/*.md modules cleanly in both directions
		clientBrain.files.set("prompts/client-new.md", { content: "# Client New Prompt", updatedAt: 9_000 });
		hubBrain.files.set("prompts/hub-new.md", { content: "# Hub New Prompt", updatedAt: 9_000 });
		const clientSync = await client.syncNow();
		expect(clientSync.ok).toBe(true);
		expect(hubBrain.files.get("prompts/client-new.md")?.content).toBe("# Client New Prompt");
		expect(clientBrain.files.get("prompts/hub-new.md")?.content).toBe("# Hub New Prompt");
	});
});

describe("CompanionMeshHub case-insensitive hostname matching & strictNodeId (P2-11)", () => {
	it("prefers exact nodeId match first, matches hostname case-insensitively, and fails cleanly when strictNodeId target is offline", async () => {
		const hub = new CompanionMeshHub();
		cleanups.push(() => hub.dispose());

		const macSock = createFakeHubSocket();
		const winSock = createFakeHubSocket();

		// Wire minimal RPC responders on both sockets
		const wireResponder = (sock: FakeHubSocket, label: string): void => {
			const origSend = sock.send.bind(sock);
			sock.send = (data: string) => {
				origSend(data);
				const frame = parseCompanionBridgeFrame(data) as CompanionBridgeFrame | null;
				if (frame?.type === "rpc_request") {
					queueMicrotask(() => {
						void hub.handleMessage(
							sock,
							serializeCompanionBridgeFrame({
								type: "rpc_response",
								id: frame.id,
								ok: true,
								result: { reply: `handled-by:${label}`, botId: label },
							}),
						);
					});
				}
			};
		};
		wireResponder(macSock, "mac-node");
		wireResponder(winSock, "win-node");

		await helloNode(hub, macSock, {
			nodeId: "mac-node-id",
			hostname: "Zach-MBP.local",
			capabilities: ["local_bot", "omp_sessions"],
		});
		await helloNode(hub, winSock, {
			nodeId: "win-node-id",
			hostname: "Win-Desktop",
			capabilities: ["local_bot", "omp_sessions"],
		});

		// Case-insensitive hostname lookup routes to Zach-MBP.local
		const resolvedCase = hub.resolveNode({ preferredNodeId: "zach-mbp.local", requiredCapability: "local_bot" });
		expect(resolvedCase?.nodeId).toBe("mac-node-id");

		const callByHost = await hub.callNode(
			"bot.invoke",
			{ prompt: "hello" },
			{ preferredNodeId: "ZACH-MBP.LOCAL", requiredCapability: "local_bot", strictNodeId: true },
		);
		expect(callByHost.online).toBe(true);
		if (callByHost.online) {
			expect(callByHost.nodeId).toBe("mac-node-id");
			expect(callByHost.result.reply).toBe("handled-by:mac-node");
		}

		// Exact nodeId match takes precedence over hostname match if another node's hostname collides with a nodeId
		const aliasSock = createFakeHubSocket();
		wireResponder(aliasSock, "alias-node");
		await helloNode(hub, aliasSock, {
			nodeId: "Win-Desktop",
			hostname: "Alias-Box",
			capabilities: ["local_bot"],
		});
		const preferExactId = hub.resolveNode({ preferredNodeId: "Win-Desktop", requiredCapability: "local_bot" });
		expect(preferExactId?.nodeId).toBe("Win-Desktop");

		// Take mac-node-id offline while win-node-id remains online
		hub.handleClose(macSock);

		// strictNodeId: true MUST fail cleanly with error instead of silently routing to win-node-id!
		const strictOffline = await hub.callNode(
			"bot.invoke",
			{ prompt: "run on mac only" },
			{ preferredNodeId: "zach-mbp.local", requiredCapability: "local_bot", strictNodeId: true },
		);
		expect(strictOffline.online).toBe(false);
		if (!strictOffline.online) {
			expect(strictOffline.offline).toBe(true);
			expect(strictOffline.nodeId).toBe("mac-node-id");
			expect(strictOffline.error).toContain("zach-mbp.local");
			expect(strictOffline.error).toContain("offline");
		}

		// strictNodeId: true for completely unknown node must NOT leak another node's nodeId or snapshot
		const strictUnknown = await hub.callNode(
			"bot.invoke",
			{ prompt: "run on ghost" },
			{ preferredNodeId: "nonexistent-machine", requiredCapability: "local_bot", strictNodeId: true },
		);
		expect(strictUnknown.online).toBe(false);
		if (!strictUnknown.online) {
			expect(strictUnknown.nodeId).toBeUndefined();
			expect(strictUnknown.cachedSnapshot).toBeNull();
			expect(strictUnknown.error).toContain("nonexistent-machine");
		}
	});
});

describe("CompanionBridgeClient Round-2 P1-2 handshake teardown & macOS wake collision guards", () => {
	it("settles pending connect() promise cleanly when disconnect() or reconnectNow() runs mid-handshake (never hangs)", async () => {
		const sockets: FakeClientSocket[] = [];
		const { deps } = createMockClientDeps({
			connectTimeoutMs: 60_000,
			webSocketFactory: () => {
				const attempt = sockets.length;
				const sock = createFakeClientSocket({
					// First two sockets stay in CONNECTING (readyState === 0) without ever opening or sending hello_ack;
					// Third socket completes the handshake cleanly.
					autoOpen: attempt >= 2,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (frame?.type === "hello" && attempt >= 2) {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
						}
					},
				});
				sockets.push(sock);
				return sock;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		// 1. disconnect() mid-handshake must immediately settle connect() with ok: false (never hang).
		const pendingConnect1 = client.connect({ remoteUrl: "https://host.example", token: "tok-1" });
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		expect(sockets[0]!.readyState).toBe(0);
		client.disconnect();
		const res1 = await pendingConnect1;
		expect(res1.ok).toBe(false);
		expect(res1.error).toContain("torn down");

		// 2. reconnectNow() mid-handshake must immediately settle the earlier connect() AND complete the new handshake.
		const pendingConnect2 = client.connect({ remoteUrl: "https://host.example", token: "tok-1" });
		await vi.waitFor(() => expect(sockets).toHaveLength(2));
		expect(sockets[1]!.readyState).toBe(0);

		const reconnectPromise = client.reconnectNow();
		const [res2, resReconnect] = await Promise.all([pendingConnect2, reconnectPromise]);
		expect(res2.ok).toBe(false);
		expect(res2.error).toContain("torn down");
		expect(resReconnect.ok).toBe(true);
		expect(sockets).toHaveLength(3);
		expect(client.getStatus().connected).toBe(true);
	});

	it("does not tear down a healthy in-flight wake handshake when resumeFromWake() fires twice within 500ms", async () => {
		vi.useFakeTimers();
		const sockets: FakeClientSocket[] = [];
		const { deps } = createMockClientDeps({
			reconnectDelaysMs: [30_000],
			pingIntervalMs: 5_000,
			connectTimeoutMs: 10_000,
			webSocketFactory: () => {
				const attempt = sockets.length;
				const sock = createFakeClientSocket({
					autoOpen: attempt === 0,
					onSend: (raw, self) => {
						const frame = parseCompanionBridgeFrame(raw);
						if (frame?.type === "hello") {
							queueMicrotask(() => {
								self.emitMessage(
									serializeCompanionBridgeFrame({
										type: "hello_ack",
										accepted: true,
										serverTime: new Date().toISOString(),
									}),
								);
							});
						}
					},
				});
				sockets.push(sock);
				return sock;
			},
		});

		const client = new CompanionBridgeClient(deps);
		cleanups.push(() => client.disconnect());

		expect((await client.connect({ remoteUrl: "https://host.example", token: "tok-1" })).ok).toBe(true);
		expect(sockets).toHaveLength(1);

		// Socket drops while asleep (long 30s backoff pending).
		sockets[0]!.emitClose(1006, "Sleep drop");
		expect(client.getStatus().connected).toBe(false);

		// macOS powerMonitor fires `resume` -> starts fresh wake handshake (socket #2 in readyState === 0).
		client.resumeFromWake();
		await Promise.resolve();
		await Promise.resolve();
		expect(sockets).toHaveLength(2);
		expect(sockets[1]!.readyState).toBe(0);

		// 200ms later macOS powerMonitor fires `unlock-screen` -> MUST NOT tear down socket #2!
		await vi.advanceTimersByTimeAsync(200);
		client.resumeFromWake();
		await Promise.resolve();
		expect(sockets).toHaveLength(2);
		expect(sockets[1]!.closedWith).toHaveLength(0);

		// Socket #2 completes TCP/WS open + hello_ack cleanly!
		sockets[1]!.emitOpen();
		await vi.advanceTimersByTimeAsync(10);
		expect(client.getStatus().connected).toBe(true);
		expect(sockets).toHaveLength(2);
	});
});
