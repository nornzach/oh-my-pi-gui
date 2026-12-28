import { describe, expect, it, vi } from "vitest";
import {
	COMPANION_BRIDGE_METHODS,
	COMPANION_BRIDGE_PROTOCOL_VERSION,
	COMPANION_NODE_CAPABILITIES,
	type CompanionBridgeFrame,
	type CompanionNodeDescriptor,
	CompanionRpcError,
	CompanionRpcPeer,
	parseCompanionBridgeFrame,
	selectBestNode,
	serializeCompanionBridgeFrame,
} from "./companion-bridge-protocol";

function makeNode(overrides: Partial<CompanionNodeDescriptor> & { nodeId: string }): CompanionNodeDescriptor {
	return {
		hostname: `${overrides.nodeId}.local`,
		platform: "darwin",
		appVersion: "1.9.1",
		capabilities: ["omp_sessions", "local_git"],
		connectedAt: "2026-12-27T10:00:00.000Z",
		lastSeenAt: "2026-12-27T12:00:00.000Z",
		online: true,
		...overrides,
	};
}

describe("companion-bridge-protocol frame parsing", () => {
	it("round-trips every valid CompanionBridgeFrame variant from JSON text, bytes, and plain objects", () => {
		const frames: CompanionBridgeFrame[] = [
			{
				type: "hello",
				protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION,
				node: {
					nodeId: "macbook-pro",
					hostname: "Zach-MBP.local",
					platform: "darwin",
					appVersion: "1.9.1",
					capabilities: [...COMPANION_NODE_CAPABILITIES],
				},
			},
			{
				type: "hello_ack",
				accepted: true,
				serverTime: "2026-12-27T15:00:00.000Z",
			},
			{
				type: "hello_ack",
				accepted: false,
				serverTime: "2026-12-27T15:00:00.000Z",
				error: "invalid token",
			},
			{ type: "ping", ts: 1798383600000 },
			{ type: "pong", ts: 1798383600001 },
			{
				type: "rpc_request",
				id: "req-1",
				method: "activity.digest",
				params: { since: "2026-12-27T00:00:00.000Z", limitPerSource: 10 },
				timeoutMs: 15_000,
			},
			{
				type: "rpc_request",
				id: "req-health",
				method: "activity.health",
				params: {},
			},
			{
				type: "rpc_request",
				id: "req-omp-mem",
				method: "omp_memory.query",
				params: { action: "overview", cwd: "/Users/zach/repo" },
			},
			{
				type: "rpc_response",
				id: "req-1",
				ok: true,
				result: { digest: { sessions: 4 } },
			},
			{
				type: "rpc_response",
				id: "req-2",
				ok: false,
				error: "node busy",
				code: "BUSY",
			},
			{
				type: "snapshot_push",
				nodeId: "macbook-pro",
				snapshot: {
					capturedAt: "2026-12-27T15:05:00.000Z",
					digestSummary: "Worked on Plan 25 companion bridge.",
					recentProjects: ["oh-my-pi", "oh-my-pi-gui"],
					activeLoopsCount: 3,
				},
			},
		];

		const encoder = new TextEncoder();
		for (const frame of frames) {
			const json = serializeCompanionBridgeFrame(frame);
			expect(parseCompanionBridgeFrame(json)).toEqual(frame);
			expect(parseCompanionBridgeFrame(encoder.encode(json))).toEqual(frame);
			expect(parseCompanionBridgeFrame(frame)).toEqual(frame);
		}
	});

	it("rejects malformed, unknown, or schema-violating frames with null", () => {
		const invalid: unknown[] = [
			"not json{",
			null,
			42,
			[],
			{},
			{ type: "unknown_frame" },
			{
				type: "hello",
				protocolVersion: 2,
				node: { nodeId: "a", hostname: "h", platform: "darwin", capabilities: [] },
			},
			{
				type: "hello",
				protocolVersion: 1,
				node: { nodeId: "a", hostname: "h", platform: "darwin", capabilities: ["made_up_cap"] },
			},
			{
				type: "hello_ack",
				accepted: "yes",
				serverTime: "2026-12-27T15:00:00.000Z",
			},
			{ type: "ping", ts: Number.NaN },
			{ type: "pong", ts: "123" },
			{
				type: "rpc_request",
				id: "req-1",
				method: "shell.exec",
				params: {},
			},
			{
				type: "rpc_request",
				id: "",
				method: "activity.digest",
				params: {},
			},
			{
				type: "rpc_request",
				id: "req-1",
				method: "activity.digest",
				params: ["not", "object"],
			},
			{
				type: "rpc_request",
				id: "req-1",
				method: "activity.digest",
				params: {},
				timeoutMs: 0,
			},
			{
				type: "rpc_response",
				id: "req-1",
				ok: false,
				error: 500,
			},
			{
				type: "snapshot_push",
				nodeId: "macbook-pro",
				snapshot: {
					capturedAt: "2026-12-27T15:05:00.000Z",
					digestSummary: "summary",
					recentProjects: [123],
					activeLoopsCount: 1,
				},
			},
			{
				type: "snapshot_push",
				nodeId: "macbook-pro",
				snapshot: {
					capturedAt: "2026-12-27T15:05:00.000Z",
					digestSummary: "summary",
					recentProjects: [],
					activeLoopsCount: -1,
				},
			},
		];

		for (const sample of invalid) {
			expect(parseCompanionBridgeFrame(sample)).toBeNull();
		}
		expect(COMPANION_BRIDGE_METHODS).toHaveLength(11);
		expect(COMPANION_BRIDGE_METHODS).toContain("bot.cancel");
	});
});

describe("CompanionRpcPeer", () => {
	it("correlates concurrent out-of-order bidirectional RPC calls and returns typed results", async () => {
		const serverOutbound: CompanionBridgeFrame[] = [];
		const clientOutbound: CompanionBridgeFrame[] = [];

		let clientPeer: CompanionRpcPeer;
		const serverPeer = new CompanionRpcPeer({
			send: frame => {
				serverOutbound.push(frame);
				void clientPeer.handleFrame(frame);
			},
		});

		clientPeer = new CompanionRpcPeer({
			send: frame => {
				clientOutbound.push(frame);
				void serverPeer.handleFrame(frame);
			},
		});

		const slowDeferred = Promise.withResolvers<{ reply: string; botId: string; runId?: string }>();

		clientPeer.registerHandler("bot.invoke", async params => {
			expect(params.prompt).toBe("check local repo");
			return slowDeferred.promise;
		});

		clientPeer.registerHandler("activity.digest", params => ({
			digest: { since: params.since, count: 7 },
		}));

		clientPeer.registerHandler("activity.health", () => [
			{ source: "omp", enabled: true, available: true, itemCount: 12 },
			{ source: "screenpipe", enabled: true, available: false, error: "not running" },
		]);

		clientPeer.registerHandler("omp_memory.query", params => ({
			ok: true,
			content: `memory:${params.action}:${params.cwd ?? "default"}`,
		}));

		serverPeer.registerHandler("memory.sync_pull", params => ({
			memories: [{ id: "m1" }],
			openLoops: [{ id: "l1" }],
			deletedIds: [],
			serverTime: params.since ?? "2026-12-27T15:10:00.000Z",
		}));

		// Server initiates slow call first, then fast call; client simultaneously calls server.
		const slowCall = serverPeer.call("bot.invoke", { botName: "chief", prompt: "check local repo" });
		const fastCall = serverPeer.call("activity.digest", { since: "2026-12-27T00:00:00.000Z" });
		const healthCall = serverPeer.call("activity.health", {});
		const ompMemCall = serverPeer.call("omp_memory.query", { action: "report", cwd: "/repo" });
		const reverseCall = clientPeer.call("memory.sync_pull", { since: "2026-12-27T12:00:00.000Z" });

		// Fast calls and reverse call finish before slow call resolves.
		expect(await fastCall).toEqual({ digest: { since: "2026-12-27T00:00:00.000Z", count: 7 } });
		expect(await healthCall).toEqual([
			{ source: "omp", enabled: true, available: true, itemCount: 12 },
			{ source: "screenpipe", enabled: true, available: false, error: "not running" },
		]);
		expect(await ompMemCall).toEqual({ ok: true, content: "memory:report:/repo" });
		expect(await reverseCall).toEqual({
			memories: [{ id: "m1" }],
			openLoops: [{ id: "l1" }],
			deletedIds: [],
			serverTime: "2026-12-27T12:00:00.000Z",
		});
		expect(serverPeer.pendingCount).toBe(1);

		slowDeferred.resolve({ reply: "all clean", botId: "bot-local-1", runId: "run-9" });
		expect(await slowCall).toEqual({ reply: "all clean", botId: "bot-local-1", runId: "run-9" });
		expect(serverPeer.pendingCount).toBe(0);
		expect(clientPeer.pendingCount).toBe(0);
		expect(serverOutbound.length).toBeGreaterThanOrEqual(3);
		expect(clientOutbound.length).toBeGreaterThanOrEqual(3);
	});

	it("returns METHOD_NOT_FOUND for unhandled methods and propagates handler errors with code", async () => {
		let receiver: CompanionRpcPeer;
		const sender = new CompanionRpcPeer({
			send: frame => {
				void receiver.handleFrame(frame);
			},
		});
		receiver = new CompanionRpcPeer({
			send: frame => {
				void sender.handleFrame(frame);
			},
		});

		receiver.registerHandler("brain.push", () => {
			throw new CompanionRpcError("merge conflict on MEMORY.md", "CONFLICT");
		});

		await expect(sender.call("snapshot.fetch", {})).rejects.toMatchObject({
			name: "CompanionRpcError",
			code: "METHOD_NOT_FOUND",
		});

		await expect(
			sender.call("brain.push", { files: { "MEMORY.md": "x" }, commitMessage: "sync" }),
		).rejects.toMatchObject({
			name: "CompanionRpcError",
			message: "merge conflict on MEMORY.md",
			code: "CONFLICT",
		});

		// Non-RPC frames return false from handleFrame so callers handle control messages.
		expect(await sender.handleFrame({ type: "ping", ts: 123 })).toBe(false);
	});

	it("rejects calls on timeout and clears timers without leaking pending entries", async () => {
		vi.useFakeTimers();
		try {
			const sent: CompanionBridgeFrame[] = [];
			const peer = new CompanionRpcPeer({
				send: frame => {
					sent.push(frame);
				},
				defaultTimeoutMs: 500,
			});

			const promise = peer.call("activity.read", { source: "orca", id: "conv-1" }, 120);
			expect(peer.pendingCount).toBe(1);

			const caught: Promise<CompanionRpcError | null> = promise.then(
				() => null,
				err => (err instanceof CompanionRpcError ? err : null),
			);
			await vi.advanceTimersByTimeAsync(120);

			const err = await caught;
			expect(err).toBeInstanceOf(CompanionRpcError);
			expect(err?.code).toBe("TIMEOUT");
			expect(peer.pendingCount).toBe(0);

			// Late response after timeout is safely ignored.
			const reqFrame = sent[0];
			if (reqFrame?.type === "rpc_request") {
				await expect(
					peer.handleFrame({ type: "rpc_response", id: reqFrame.id, ok: true, result: { detail: "late" } }),
				).resolves.toBe(true);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects all pending calls cleanly on disconnect via rejectAll and cleans up on send error", async () => {
		const peer = new CompanionRpcPeer({
			send: () => {
				// Simulate silent blackhole socket before close.
			},
			defaultTimeoutMs: 60_000,
		});

		const p1 = peer.call("activity.digest", {});
		const p2 = peer.call("snapshot.fetch", {});
		expect(peer.pendingCount).toBe(2);

		const rejectedCount = peer.rejectAll("WebSocket closed (1006)");
		expect(rejectedCount).toBe(2);
		expect(peer.pendingCount).toBe(0);

		await expect(p1).rejects.toMatchObject({
			name: "CompanionRpcError",
			code: "DISCONNECTED",
		});
		await expect(p2).rejects.toMatchObject({
			name: "CompanionRpcError",
			code: "DISCONNECTED",
		});

		const failingPeer = new CompanionRpcPeer({
			send: () => {
				throw new Error("socket is not open");
			},
		});
		await expect(failingPeer.call("snapshot.fetch", {})).rejects.toMatchObject({
			name: "CompanionRpcError",
			code: "SEND_FAILED",
		});
		expect(failingPeer.pendingCount).toBe(0);
	});
});

describe("selectBestNode multi-computer routing", () => {
	const macNode = makeNode({
		nodeId: "macbook-pro",
		platform: "darwin",
		capabilities: ["omp_sessions", "orca_sessions", "claude_sessions", "local_git", "local_bot"],
		lastSeenAt: "2026-12-27T15:00:00.000Z",
		online: true,
	});
	const winNode = makeNode({
		nodeId: "win-desktop",
		platform: "win32",
		capabilities: ["omp_sessions", "codex_sessions", "local_git"],
		lastSeenAt: "2026-12-27T15:05:00.000Z",
		online: true,
	});
	const offlineMac = makeNode({
		nodeId: "mac-studio",
		platform: "darwin",
		capabilities: ["omp_sessions", "orca_sessions", "ambient_screenpipe"],
		lastSeenAt: "2026-12-27T15:09:00.000Z",
		online: false,
	});

	it("returns null when no online node satisfies required capability", () => {
		expect(selectBestNode([])).toBeNull();
		expect(selectBestNode([offlineMac])).toBeNull();
		expect(selectBestNode([macNode, winNode, offlineMac], "ambient_screenpipe")).toBeNull();
	});

	it("routes by required capability across heterogeneous machines", () => {
		expect(selectBestNode([macNode, winNode, offlineMac], "orca_sessions")?.nodeId).toBe("macbook-pro");
		expect(selectBestNode([macNode, winNode, offlineMac], "codex_sessions")?.nodeId).toBe("win-desktop");
	});

	it("honors preferredNodeId only when online and capable, otherwise falls back cleanly", () => {
		// Preferred node is online & capable (even though winNode has newer lastSeenAt).
		expect(selectBestNode([macNode, winNode], "local_git", "macbook-pro")?.nodeId).toBe("macbook-pro");

		// Preferred node is online but lacks required capability -> routes to capable node.
		expect(selectBestNode([macNode, winNode], "orca_sessions", "win-desktop")?.nodeId).toBe("macbook-pro");

		// Preferred node is offline -> falls back to freshest online capable node unless strictNodeId is enabled.
		expect(selectBestNode([macNode, winNode, offlineMac], "omp_sessions", "mac-studio")?.nodeId).toBe("win-desktop");
		expect(
			selectBestNode([macNode, winNode, offlineMac], "omp_sessions", "mac-studio", { strictNodeId: true }),
		).toBeNull();

		// Hostname matching selects the targeted node directly even when another node is fresher.
		const namedMac = makeNode({ ...macNode, hostname: "zach-mbp.local" });
		expect(selectBestNode([namedMac, winNode], "local_git", "zach-mbp.local")?.nodeId).toBe("macbook-pro");
	});

	it("breaks ties by freshest lastSeenAt, then capability count, then nodeId", () => {
		const a = makeNode({
			nodeId: "node-a",
			capabilities: ["omp_sessions"],
			lastSeenAt: "2026-12-27T15:00:00.000Z",
		});
		const b = makeNode({
			nodeId: "node-b",
			capabilities: ["omp_sessions", "local_git", "local_bot"],
			lastSeenAt: "2026-12-27T15:00:00.000Z",
		});
		const c = makeNode({
			nodeId: "node-c",
			capabilities: ["omp_sessions"],
			lastSeenAt: "2026-12-27T15:02:00.000Z",
		});

		expect(selectBestNode([a, b, c])?.nodeId).toBe("node-c");
		expect(selectBestNode([a, b])?.nodeId).toBe("node-b");
	});
});
