import { afterEach, describe, expect, test } from "bun:test";
import {
	COMPANION_BRIDGE_PROTOCOL_VERSION,
	type CompanionBridgeFrame,
	type CompanionCachedSnapshot,
	type CompanionNodeCapability,
	parseCompanionBridgeFrame,
	serializeCompanionBridgeFrame,
} from "../../shared/companion-bridge-protocol";
import {
	buildConflictCopyPath,
	CompanionMeshHub,
	type CompanionSocketLike,
	isAllowedSyncBrainPath,
	isConflictBrainPath,
	WS_CLOSE_TIMEOUT,
} from "./companion-hub";

interface MockHubSocket extends CompanionSocketLike {
	readyState: number;
	sent: string[];
	closedWith: Array<{ code?: number; reason?: string }>;
	throwOnSend: boolean;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

function createSocket(): MockHubSocket {
	return {
		readyState: 1,
		sent: [],
		closedWith: [],
		throwOnSend: false,
		send(data: string) {
			if (this.throwOnSend) throw new Error("socket write EPIPE");
			this.sent.push(data);
		},
		close(code?: number, reason?: string) {
			this.closedWith.push({ code, reason });
			this.readyState = 3;
		},
	};
}

async function sendHello(
	hub: CompanionMeshHub,
	socket: MockHubSocket,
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

describe("CompanionMeshHub Tier-1 protocol, routing, eviction & security suite", () => {
	test("validates brain path allowlist and conflict copy naming invariants", () => {
		expect(isAllowedSyncBrainPath("USER.md")).toBe(true);
		expect(isAllowedSyncBrainPath("prompts/coding.md")).toBe(true);
		expect(isAllowedSyncBrainPath("daily/2027-01-01.md")).toBe(true);
		expect(isAllowedSyncBrainPath("skills/foo/SKILL.md")).toBe(true);
		expect(isAllowedSyncBrainPath("SOUL.md")).toBe(false);
		expect(isAllowedSyncBrainPath("ADVISOR.md")).toBe(false);
		expect(isAllowedSyncBrainPath("prompts/SOUL.md")).toBe(false);
		expect(isAllowedSyncBrainPath("../escape.md")).toBe(false);
		expect(isAllowedSyncBrainPath(".git/HEAD")).toBe(false);

		const conflict = buildConflictCopyPath("prompts/plan.md", "MacBook Pro!", new Date("2027-01-02T03:04:05Z"));
		expect(conflict).toBe("prompts/plan.conflict.macbook-pro-20270102-030405.md");
		expect(isConflictBrainPath(conflict)).toBe(true);
		expect(isConflictBrainPath("prompts/plan.md")).toBe(false);
		expect(isAllowedSyncBrainPath(conflict)).toBe(true);
	});

	test("rejects unsupported hello protocolVersion with hello_ack(accepted:false) and blocks pre-hello RPC/snapshot frames", async () => {
		const hub = new CompanionMeshHub();
		cleanups.push(() => hub.dispose());

		const badSock = createSocket();
		hub.attachSocket(badSock);
		await hub.handleMessage(
			badSock,
			JSON.stringify({
				type: "hello",
				protocolVersion: 99,
				node: { nodeId: "n1", hostname: "h1", platform: "darwin", capabilities: [] },
			}),
		);
		const ack = parseCompanionBridgeFrame(badSock.sent[0] ?? "");
		expect(ack?.type === "hello_ack" && ack.accepted === false).toBe(true);
		expect(badSock.closedWith[0]?.code).toBe(1002);

		const preSock = createSocket();
		hub.attachSocket(preSock);
		await hub.handleMessage(
			preSock,
			serializeCompanionBridgeFrame({
				type: "rpc_request",
				id: "pre-1",
				method: "snapshot.fetch",
				params: {},
			}),
		);
		const errFrame = parseCompanionBridgeFrame(preSock.sent[0] ?? "");
		expect(errFrame?.type === "rpc_response" && errFrame.ok === false && errFrame.code === "UNAUTHORIZED").toBe(true);

		// snapshot_push before hello is ignored silently
		await hub.handleMessage(
			preSock,
			serializeCompanionBridgeFrame({
				type: "snapshot_push",
				nodeId: "spoofed",
				snapshot: {
					capturedAt: "2027-01-01T00:00:00Z",
					digestSummary: "evil",
					recentProjects: [],
					activeLoopsCount: 0,
				},
			}),
		);
		expect(hub.getCachedSnapshot("spoofed")).toBeNull();
	});

	test("prevents cross-node snapshot spoofing, evicts silent timed-out sockets with WS_CLOSE_TIMEOUT (4008), and degrades cleanly to cached snapshot", async () => {
		const hub = new CompanionMeshHub({ defaultRpcTimeoutMs: 40 });
		cleanups.push(() => hub.dispose());

		const sockA = createSocket();
		await sendHello(hub, sockA, { nodeId: "node-a", hostname: "Alpha" });

		const snapA: CompanionCachedSnapshot = {
			capturedAt: "2027-01-02T00:00:00.000Z",
			digestSummary: "Alpha cached digest",
			recentProjects: ["oh-my-pi"],
			activeLoopsCount: 2,
		};
		// Valid snapshot push for own nodeId
		await hub.handleMessage(
			sockA,
			serializeCompanionBridgeFrame({ type: "snapshot_push", nodeId: "node-a", snapshot: snapA }),
		);
		// Spoofed snapshot push targeting node-b from sockA must be ignored
		await hub.handleMessage(
			sockA,
			serializeCompanionBridgeFrame({ type: "snapshot_push", nodeId: "node-b", snapshot: snapA }),
		);
		expect(hub.getCachedSnapshot("node-a")?.digestSummary).toBe("Alpha cached digest");
		expect(hub.getCachedSnapshot("node-b")).toBeNull();

		// Read-only RPC timing out on a completely silent socket evicts it with 4008 and returns cachedSnapshot
		const res = await hub.callNode(
			"activity.digest",
			{},
			{ preferredNodeId: "node-a", strictNodeId: true, timeoutMs: 30 },
		);
		expect(res.online).toBe(false);
		if (!res.online) {
			expect(res.offline).toBe(true);
			expect(res.cachedSnapshot?.digestSummary).toBe("Alpha cached digest");
		}
		expect(sockA.closedWith.some(c => c.code === WS_CLOSE_TIMEOUT)).toBe(true);
		expect(hub.listDescriptors().find(n => n.nodeId === "node-a")?.online).toBe(false);
	});

	test("routes queryActivityHealth & queryOmpMemory live when online and falls back to cached/offline cleanly when disconnected", async () => {
		const hub = new CompanionMeshHub();
		cleanups.push(() => hub.dispose());

		const sock = createSocket();
		const origSend = sock.send.bind(sock);
		sock.send = (data: string) => {
			origSend(data);
			const frame = parseCompanionBridgeFrame(data) as CompanionBridgeFrame | null;
			if (frame?.type !== "rpc_request") return;
			if (frame.method === "activity.health") {
				queueMicrotask(() => {
					void hub.handleMessage(
						sock,
						serializeCompanionBridgeFrame({
							type: "rpc_response",
							id: frame.id,
							ok: true,
							result: [{ source: "omp", enabled: true, available: true, itemCount: 7 }],
						}),
					);
				});
			} else if (frame.method === "omp_memory.query") {
				queueMicrotask(() => {
					void hub.handleMessage(
						sock,
						serializeCompanionBridgeFrame({
							type: "rpc_response",
							id: frame.id,
							ok: true,
							result: { ok: true, content: "# Memory Overview" },
						}),
					);
				});
			}
		};

		await sendHello(hub, sock, {
			nodeId: "mac-studio",
			hostname: "Mac-Studio",
			capabilities: ["local_memory", "omp_sessions"],
		});

		const liveHealth = await hub.queryActivityHealth("mac-studio");
		expect(liveHealth.online).toBe(true);
		expect(liveHealth.health[0]).toMatchObject({ source: "omp", available: true, itemCount: 7 });

		const liveMem = await hub.queryOmpMemory({ action: "overview" }, "mac-studio");
		expect(liveMem.online).toBe(true);
		expect(liveMem.result?.content).toBe("# Memory Overview");

		// Disconnect -> queryActivityHealth returns cached health and queryOmpMemory returns offline fallback
		hub.handleClose(sock);
		const cachedHealth = await hub.queryActivityHealth("mac-studio");
		expect(cachedHealth.online).toBe(false);
		expect(cachedHealth.cached).toBe(true);
		expect(cachedHealth.health[0]?.itemCount).toBe(7);

		const offlineMem = await hub.queryOmpMemory({ action: "overview" }, "mac-studio", undefined, {
			strictNodeId: true,
		});
		expect(offlineMem.online).toBe(false);
		expect(offlineMem.error).toContain("offline");
	});

	test("enforces inbound bot.invoke NOT_CONFIGURED, INVALID_PARAMS, CYCLE_DETECTED, and CaMeL taint propagation", async () => {
		const hubUnconfigured = new CompanionMeshHub({ hostNodeId: "hub-a" });
		cleanups.push(() => hubUnconfigured.dispose());
		const s0 = createSocket();
		await sendHello(hubUnconfigured, s0, { nodeId: "desk-0", hostname: "Desk0" });
		await hubUnconfigured.handleMessage(
			s0,
			serializeCompanionBridgeFrame({
				type: "rpc_request",
				id: "inv-unconf",
				method: "bot.invoke",
				params: { prompt: "hello" },
			}),
		);
		const unconfResp = parseCompanionBridgeFrame(s0.sent.find(raw => raw.includes("inv-unconf")) ?? "");
		expect(
			unconfResp?.type === "rpc_response" && unconfResp.ok === false && unconfResp.code === "NOT_CONFIGURED",
		).toBe(true);

		const hub = new CompanionMeshHub({
			hostNodeId: "hub-main",
			invokeRemoteBot: async params => ({
				reply: `ok:${params.prompt}`,
				botId: "chief",
				trustZone: "privileged",
			}),
		});
		cleanups.push(() => hub.dispose());
		const s1 = createSocket();
		await sendHello(hub, s1, { nodeId: "desk-1", hostname: "Desk1" });

		// Cycle via visitedNodes containing hostNodeId
		await hub.handleMessage(
			s1,
			serializeCompanionBridgeFrame({
				type: "rpc_request",
				id: "inv-cyc",
				method: "bot.invoke",
				params: { prompt: "loop", visitedNodes: ["hub-main"] },
			}),
		);
		const cycResp = parseCompanionBridgeFrame(s1.sent.find(raw => raw.includes("inv-cyc")) ?? "");
		expect(cycResp?.type === "rpc_response" && cycResp.ok === false && cycResp.code === "CYCLE_DETECTED").toBe(true);

		// Valid tainted inbound invoke propagates tainted: true onto result
		await hub.handleMessage(
			s1,
			serializeCompanionBridgeFrame({
				type: "rpc_request",
				id: "inv-taint",
				method: "bot.invoke",
				params: { prompt: "summarize", taintLevel: "external_untrusted" },
			}),
		);
		const okResp = parseCompanionBridgeFrame(s1.sent.find(raw => raw.includes("inv-taint")) ?? "");
		expect(okResp?.type === "rpc_response" && okResp.ok === true).toBe(true);
		if (okResp?.type === "rpc_response" && okResp.ok) {
			expect((okResp.result as { tainted?: boolean }).tainted).toBe(true);
		}
	});
});
