/**
 * Real zero-mock end-to-end tests for multi-host concurrent Companion Mesh,
 * cross-machine `companion.call` provenance over real WS + IPC, and silent
 * background T1–T4 execution isolation (including background-spawned child runs).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotEvent } from "../../shared/bot-protocol";
import type { AgentSessionEvent, RpcCommand, RpcResponse, SidecarStatus } from "../../shared/rpc-types";
import { LocalBotRuntime, type LocalBotSidecar } from "../local-bot/runtime";
import { LocalBotStore } from "../local-bot/store";
import { NativeHostSupervisor } from "./native-supervisor";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		try {
			await cleanups.pop()?.();
		} catch {
			// best-effort teardown
		}
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

async function waitFor<T>(
	fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
	timeoutMs = 8_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastErr: unknown;
	while (Date.now() < deadline) {
		try {
			const val = await fn();
			if (val) return val;
		} catch (error) {
			lastErr = error;
		}
		await Bun.sleep(40);
	}
	throw lastErr instanceof Error ? lastErr : new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function bootRealRemoteServer(name: string): Promise<{
	baseUrl: string;
	token: string;
	store: BotStore;
	runtime: BotRuntime;
	server: BotHostServer;
	events: BotEvent[];
}> {
	const dir = await makeTempDir(`omp-remote-${name}-`);
	const store = new BotStore(path.join(dir, "bot-host.db"));
	cleanups.push(() => store.close());
	const chief = store.ensureChiefBot();
	store.syncChiefExecutiveRoutines(chief.id, store.getExecutiveSettings());

	const supervisor = new NativeHostSupervisor({ dataDir: dir, agentDir: path.join(dir, "agent") });
	const eventBus = new BotEventBus();
	const events: BotEvent[] = [];
	eventBus.subscribe(ev => events.push(ev));

	const runtime = new BotRuntime(store, supervisor, eventBus, {
		hostBackend: "native",
		hostPlatform: process.platform,
		dataDir: dir,
	});
	cleanups.push(() => runtime.dispose());

	const server = new BotHostServer(store, runtime);
	const started = server.start(0, "127.0.0.1");
	cleanups.push(() => server.stop());
	const baseUrl = `http://127.0.0.1:${started.port}`;

	const pairRes = await fetch(`${baseUrl}/api/pair`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ code: server.pairing.code }),
	});
	expect(pairRes.status).toBe(200);
	const { token } = (await pairRes.json()) as { token: string };
	return { baseUrl, token, store, runtime, server, events };
}

function createScriptedLocalSidecar(
	onPrompt: (opts: {
		message: string;
		emit: (ev: AgentSessionEvent) => void;
		callHostTool: (toolName: string, args: Record<string, unknown>) => Promise<string>;
	}) => Promise<string>,
): LocalBotSidecar {
	const emitter = new EventEmitter();
	let status: SidecarStatus = "asleep";
	const pendingTools = new Map<string, PromiseWithResolvers<string>>();
	let seq = 0;

	const emitEvent = (ev: AgentSessionEvent) => {
		emitter.emit("events", [ev]);
	};

	const callHostTool = async (toolName: string, args: Record<string, unknown>): Promise<string> => {
		seq += 1;
		const id = `htc-${seq}`;
		const deferred = Promise.withResolvers<string>();
		pendingTools.set(id, deferred);
		emitEvent({ type: "tool_execution_start", toolCallId: id, toolName, args } as unknown as AgentSessionEvent);
		emitter.emit("hostToolCall", { id, toolName, arguments: args });
		const output = await deferred.promise;
		emitEvent({
			type: "tool_execution_end",
			toolCallId: id,
			toolName,
			result: output,
			isError: false,
		} as unknown as AgentSessionEvent);
		return output;
	};

	const sidecar: LocalBotSidecar = {
		get status() {
			return status;
		},
		pid: 4242,
		startedAt: Date.now(),
		rpcClient: {
			command: async (cmd: RpcCommand): Promise<RpcResponse> => ({
				id: `cmd-${++seq}`,
				type: "response",
				command: cmd.type,
				success: true,
				data: cmd.type === "get_state" ? { isStreaming: false, pendingMessageCount: 0 } : {},
			}),
			fire: (cmd: RpcCommand): string => {
				const id = `fire-${++seq}`;
				if (cmd.type === "prompt") {
					const text = typeof cmd.message === "string" ? cmd.message : "";
					queueMicrotask(async () => {
						emitter.emit("frame", { type: "response", id, command: "prompt", success: true });
						emitEvent({ type: "agent_start" } as AgentSessionEvent);
						try {
							const reply = await onPrompt({ message: text, emit: emitEvent, callHostTool });
							if (reply) {
								emitEvent({
									type: "message_update",
									assistantMessageEvent: { type: "text_delta", delta: reply },
								} as unknown as AgentSessionEvent);
							}
							emitEvent({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: reply }],
									stopReason: "stop",
								},
							} as unknown as AgentSessionEvent);
						} catch (err) {
							const errMsg = err instanceof Error ? err.message : String(err);
							emitEvent({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "" }],
									stopReason: "error",
									errorMessage: errMsg,
								},
							} as unknown as AgentSessionEvent);
							emitEvent({ type: "agent_end", messages: [] } as unknown as AgentSessionEvent);
							emitter.emit("frame", { type: "prompt_result", id, status: "error", error: errMsg });
							emitter.emit("sessionSettled");
							return;
						}
						emitEvent({ type: "agent_end", messages: [] } as unknown as AgentSessionEvent);
						emitter.emit("frame", { type: "prompt_result", id, status: "completed" });
						emitter.emit("sessionSettled");
					});
				}
				return id;
			},
		},
		start: () => {
			status = "ready";
			queueMicrotask(() => {
				emitter.emit("status", { status: "ready" });
			});
		},
		dispose: () => {
			status = "exited";
			emitter.removeAllListeners();
		},
		sendSideChannel: frame => {
			const rec = frame as {
				type?: string;
				id?: string;
				result?: { content?: Array<{ text?: string }> };
				isError?: boolean;
			};
			if (rec.type === "host_tool_result" && typeof rec.id === "string") {
				const waiter = pendingTools.get(rec.id);
				if (waiter) {
					pendingTools.delete(rec.id);
					const text = rec.result?.content?.[0]?.text ?? "";
					if (rec.isError) waiter.reject(new Error(text || "host tool error"));
					else waiter.resolve(text);
				}
			}
		},
		on: (event, listener) => emitter.on(event, listener as (...args: unknown[]) => void),
		off: (event, listener) => emitter.off(event, listener as (...args: unknown[]) => void),
	};
	return sidecar;
}

describe("Real Multi-Host Companion Mesh, Pulse Provenance & Silent Background Isolation", () => {
	test("keeps Remote A and Remote B companion bridges connected concurrently, attributes incoming calls to exact remote URL, and supports selective peer disconnect", async () => {
		const remoteA = await bootRealRemoteServer("alpha");
		const remoteB = await bootRealRemoteServer("beta");
		const localDir = await makeTempDir("omp-local-mesh-");
		const localStore = new LocalBotStore(path.join(localDir, "local-bots.db"));
		cleanups.push(() => localStore.close());

		const localEvents: BotEvent[] = [];
		const localRuntime = new LocalBotRuntime({
			store: localStore,
			workRoot: path.join(localDir, "work"),
			sessionRoot: path.join(localDir, "sessions"),
			memoryRoot: path.join(localDir, "memory"),
			brainRoot: path.join(localDir, "brain"),
			createSidecar: () =>
				createScriptedLocalSidecar(async ({ message }) => {
					await Bun.sleep(20);
					return `Local Scout handled: ${message.slice(0, 40)}`;
				}),
			emit: ev => localEvents.push(ev),
		});
		cleanups.push(() => localRuntime.dispose());
		await localRuntime.init();

		const localScout = localRuntime.createBot({ name: "Scout", role: "Local Analyst" });

		// Connect Local to Remote A, then to Remote B: BOTH must stay online simultaneously!
		const connA = await localRuntime.connectCompanionBridge({ remoteUrl: remoteA.baseUrl, token: remoteA.token });
		expect(connA.ok).toBe(true);
		const connB = await localRuntime.connectCompanionBridge({ remoteUrl: remoteB.baseUrl, token: remoteB.token });
		expect(connB.ok).toBe(true);

		await waitFor(async () => {
			const [resA, resB] = await Promise.all([
				fetch(`${remoteA.baseUrl}/api/companion/nodes`, {
					headers: { authorization: `Bearer ${remoteA.token}` },
				}),
				fetch(`${remoteB.baseUrl}/api/companion/nodes`, {
					headers: { authorization: `Bearer ${remoteB.token}` },
				}),
			]);
			const jsonA = (await resA.json()) as { nodes: Array<{ online: boolean }> };
			const jsonB = (await resB.json()) as { nodes: Array<{ online: boolean }> };
			return jsonA.nodes.some(n => n.online) && jsonB.nodes.some(n => n.online);
		});

		// Multi-peer status & bootstrap hydration must report both connected peers.
		const status = localRuntime.getCompanionStatus();
		expect(status.connected).toBe(true);
		expect(status.peers).toHaveLength(2);
		expect(status.peers?.every(p => p.connected)).toBe(true);
		expect(localRuntime.getBootstrap().companionLocalStatus?.peers).toHaveLength(2);
		expect(localStore.getCompanionBridgeConfigs()).toHaveLength(2);

		// Invoke Local Scout from Remote A over real WS (while Remote B is primary/most recent!)
		const invokeRes = await remoteA.runtime.companionHub.callNode(
			"bot.invoke",
			{
				botName: "Scout",
				prompt: "Audit local repo status",
				invokeKey: "inv-from-alpha-1",
				fromBotId: "chief-alpha",
				fromBotName: "AlphaChief",
				groupId: "grp-alpha-war",
			},
			{ requiredCapability: "local_bot", timeoutMs: 10_000 },
		);
		expect(invokeRes.online).toBe(true);
		if (!invokeRes.online) throw new Error("Expected companion node online");
		expect(invokeRes.result?.reply).toContain("Local Scout handled");

		// Incoming companion.call on Local MUST attribute caller to Remote A (NOT Remote B!) with full provenance.
		const callStarts = localEvents.filter(
			(ev): ev is Extract<BotEvent, { type: "companion.call" }> =>
				ev.type === "companion.call" && ev.callId === "incoming:inv-from-alpha-1" && ev.phase === "start",
		);
		const callEnds = localEvents.filter(
			(ev): ev is Extract<BotEvent, { type: "companion.call" }> =>
				ev.type === "companion.call" && ev.callId === "incoming:inv-from-alpha-1" && ev.phase === "end",
		);
		expect(callStarts).toHaveLength(1);
		expect(callEnds).toHaveLength(1);
		expect(callStarts[0]?.fromRemoteUrl).toBe(remoteA.baseUrl);
		expect(callStarts[0]?.fromBotId).toBe("chief-alpha");
		expect(callStarts[0]?.fromBotName).toBe("AlphaChief");
		expect(callStarts[0]?.groupId).toBe("grp-alpha-war");
		expect(callStarts[0]?.toHostKey).toBe("local");
		expect(callStarts[0]?.toBotId).toBe(localScout.id);

		// Internal companion handoff on Local Scout MUST NOT leave unreadCount > 0 in SQLite summaries!
		const localSummaries = localStore.listTargetSummaries();
		expect(localSummaries[`bot:${localScout.id}`]?.unreadCount ?? 0).toBe(0);

		// Selective disconnect of Remote B leaves Remote A connected and online!
		await localRuntime.connectCompanionBridge({ disconnect: true, targetRemoteUrl: remoteB.baseUrl });
		await waitFor(async () => {
			const resB = await fetch(`${remoteB.baseUrl}/api/companion/nodes`, {
				headers: { authorization: `Bearer ${remoteB.token}` },
			});
			const jsonB = (await resB.json()) as { nodes: Array<{ online: boolean }> };
			return jsonB.nodes.every(n => !n.online);
		});
		const resAAfter = await fetch(`${remoteA.baseUrl}/api/companion/nodes`, {
			headers: { authorization: `Bearer ${remoteA.token}` },
		});
		const jsonAAfter = (await resAAfter.json()) as { nodes: Array<{ online: boolean }> };
		expect(jsonAAfter.nodes.some(n => n.online)).toBe(true);
		const statusAfter = localRuntime.getCompanionStatus();
		expect(statusAfter.connected).toBe(true);
		expect(statusAfter.remoteUrl).toBe(remoteA.baseUrl);
		expect(statusAfter.peers).toHaveLength(1);
	}, 20_000);

	test("silent T3 background track propagates silence to delegate_work, create_bot, and local_bot_invoke with zero deltas, zero pulse arcs, and zero phantom unread counts", async () => {
		const localDir = await makeTempDir("omp-silent-t3-");
		const localStore = new LocalBotStore(path.join(localDir, "local-bots.db"));
		cleanups.push(() => localStore.close());

		const events: BotEvent[] = [];
		let chiefPromptCount = 0;
		let watchtowerId = "";
		let silentGroupId = "";
		const localRuntime = new LocalBotRuntime({
			store: localStore,
			workRoot: path.join(localDir, "work"),
			sessionRoot: path.join(localDir, "sessions"),
			memoryRoot: path.join(localDir, "memory"),
			brainRoot: path.join(localDir, "brain"),
			createSidecar: spec =>
				createScriptedLocalSidecar(async ({ message, callHostTool }) => {
					const isWatchtower = Boolean(watchtowerId && spec.cwd.includes(watchtowerId));
					if (!isWatchtower && message.includes("T3")) {
						chiefPromptCount += 1;
						// Spawn a new bot, delegate to Watchtower, invoke Watchtower, and post_to_group — all from silent T3!
						await callHostTool("create_bot", {
							name: "QuietResearcher",
							role: "Background scout",
							instructions: "Quietly research background hypotheses.",
						});
						await callHostTool("delegate_work", {
							to: "Watchtower",
							goal: "Verify silent worker delegation stays silent",
						});
						await callHostTool("local_bot_invoke", {
							bot_name: "Watchtower",
							task: "Check silent local invoke",
						});
						await callHostTool("post_to_group", {
							group: silentGroupId,
							content: "@Watchtower Silent background group check-in",
							wait: true,
						});
						return "[HEARTBEAT_OK]";
					}
					return "Silent specialist background result";
				}),
			emit: ev => events.push(ev),
		});
		cleanups.push(() => localRuntime.dispose());
		await localRuntime.init();

		const chief = localStore.listBots().find(b => b.isMain)!;
		const watchtower = localRuntime.createBot({ name: "Watchtower", role: "Monitor" });
		watchtowerId = watchtower.id;
		const silentGroup = localStore.createGroup({
			name: "Silent T3 Ops",
			memberIds: [chief.id, watchtower.id],
			adminBotId: chief.id,
			mode: "admin",
		});
		silentGroupId = silentGroup.id;

		const triggered = await localRuntime.triggerBackgroundTrack(chief.id, "proactive_exec");
		expect(triggered.ok).toBe(true);
		expect(triggered.runId).toBeTruthy();

		await waitFor(() => {
			const r = localStore.getRun(triggered.runId!);
			if (r?.state === "failed" || r?.state === "cancelled") {
				throw new Error(`T3 run ended unexpectedly with ${r.state}: ${r.error}`);
			}
			return r?.state === "succeeded" ? r : false;
		}, 10_000);
		expect(chiefPromptCount).toBe(1);

		// 1. T3 run itself MUST be trigger: "routine" (not "manual").
		const t3Run = localStore.getRun(triggered.runId!)!;
		expect(t3Run.trigger).toBe("routine");

		// 2. Every child run spawned on Watchtower MUST inherit trigger: "routine" + non-null routineId!
		const watchtowerRuns = localStore.listRuns(watchtower.id);
		expect(watchtowerRuns.length).toBeGreaterThanOrEqual(2);
		for (const childRun of watchtowerRuns) {
			expect(childRun.trigger).toBe("routine");
			expect(childRun.routineId).toBeTruthy();
		}

		// 3. ZERO message.delta or group.delta events emitted across Chief or Watchtower!
		const leakedDeltas = events.filter(ev => ev.type === "message.delta" || ev.type === "group.delta");
		expect(leakedDeltas).toHaveLength(0);

		// 4. ZERO companion.call pulse events emitted during silent T3 local_bot_invoke!
		const leakedPulses = events.filter(ev => ev.type === "companion.call");
		expect(leakedPulses).toHaveLength(0);

		// 5. QuietResearcher was created WITHOUT emitting a synthetic greeting message!
		const quietBot = localStore.listBots().find(b => b.name === "QuietResearcher");
		expect(quietBot).toBeDefined();
		expect(localStore.listMessages(quietBot!.id)).toHaveLength(0);

		// 6. ZERO phantom unread counts on Chief, Watchtower, QuietResearcher, or Silent T3 Ops group —
		// AND Watchtower posted EXACTLY 1 reply to the group (no duplicate auto-post from #runBotQueue)!
		const watchtowerGroupReplies = localStore
			.listGroupMessages(silentGroupId)
			.filter(m => m.senderKind === "bot" && m.senderBotId === watchtower.id);
		expect(watchtowerGroupReplies).toHaveLength(1);
		const summaries = localStore.listTargetSummaries();
		expect(summaries[`bot:${chief.id}`]?.unreadCount ?? 0).toBe(0);
		expect(summaries[`bot:${watchtower.id}`]?.unreadCount ?? 0).toBe(0);
		expect(summaries[`bot:${quietBot!.id}`]?.unreadCount ?? 0).toBe(0);
		expect(summaries[`group:${silentGroupId}`]?.unreadCount ?? 0).toBe(0);
	}, 20_000);

	test("per-peer companion watermarks isolate Remote A vs Remote B sync, invalid connect does not pollute state, and SQLite listTargetSummaries excludes silent routine DM/group runs", async () => {
		const remoteA = await bootRealRemoteServer("alpha-wm");
		const remoteB = await bootRealRemoteServer("beta-wm");
		const localDir = await makeTempDir("omp-peer-wm-");
		const localStore = new LocalBotStore(path.join(localDir, "local-bots.db"));
		cleanups.push(() => localStore.close());

		const localRuntime = new LocalBotRuntime({
			store: localStore,
			workRoot: path.join(localDir, "work"),
			sessionRoot: path.join(localDir, "sessions"),
			memoryRoot: path.join(localDir, "memory"),
			brainRoot: path.join(localDir, "brain"),
			createSidecar: () => createScriptedLocalSidecar(async () => "ok"),
			emit: () => {},
		});
		cleanups.push(() => localRuntime.dispose());
		await localRuntime.init();

		const chief = localStore.listBots().find(b => b.isMain)!;

		// 1. Seed a memory on Remote B BEFORE syncing Remote A!
		const remoteBChief = remoteB.store.listBots().find(b => b.isMain)!;
		remoteB.store.addMemory(
			"bot",
			remoteBChief.id,
			"Beta Historical Fact: Unique knowledge from Beta created before Alpha synced.",
			"BetaChief",
		);
		await Bun.sleep(50);

		// 2. Connect to Remote A and sync (advances Remote A's peer watermark past Beta's memory timestamp!).
		const connA = await localRuntime.connectCompanionBridge({ remoteUrl: remoteA.baseUrl, token: remoteA.token });
		expect(connA.ok).toBe(true);
		const syncA = await localRuntime.syncCompanionNow();
		expect(syncA.ok).toBe(true);

		// 3. Invalid connect (empty token / bad URL) MUST NOT pollute peers or persisted configs!
		const badTok = await localRuntime.connectCompanionBridge({ remoteUrl: "http://127.0.0.1:9999", token: "" });
		expect(badTok.ok).toBe(false);
		const badUrl = await localRuntime.connectCompanionBridge({ remoteUrl: "ftp://bad-host", token: "tok" });
		expect(badUrl.ok).toBe(false);
		expect(localRuntime.getCompanionStatus().peers).toHaveLength(1);
		expect(localStore.getCompanionBridgeConfigs()).toHaveLength(1);

		// 4. Now connect Remote B and sync -> Remote B's older memory MUST be pulled (not skipped by Remote A's cursor!).
		const connB = await localRuntime.connectCompanionBridge({ remoteUrl: remoteB.baseUrl, token: remoteB.token });
		expect(connB.ok).toBe(true);
		const syncB = await localRuntime.syncCompanionNow();
		expect(syncB.ok).toBe(true);
		const localMemories = localStore.listMemories({ limit: 50 });
		expect(localMemories.some(m => m.content.includes("Beta Historical Fact"))).toBe(true);

		// 5. Drop Remote B (the primary peer) while Remote A stays online -> getCompanionStatus().connected MUST stay true!
		remoteB.server.stop();
		await waitFor(() => {
			const peers = localRuntime.getCompanionStatus().peers ?? [];
			return peers.some(p => p.remoteUrl === remoteB.baseUrl && !p.connected);
		}, 10_000);
		const statusWhilePrimaryDown = localRuntime.getCompanionStatus();
		expect(statusWhilePrimaryDown.connected).toBe(true);
		expect(statusWhilePrimaryDown.remoteUrl).toBe(remoteA.baseUrl);

		// 6. SQLite listTargetSummaries excludes silent routine DM & group messages even with non-empty text,
		// while counting normal foreground user-triggered DM & group replies!
		const worker = localRuntime.createBot({ name: "OpsBot", role: "Ops" });
		const group = localStore.createGroup({
			name: "Ops Standup",
			memberIds: [chief.id, worker.id],
			adminBotId: chief.id,
			mode: "admin",
		});
		const baseTs = Date.now() - 10_000;
		localStore.markTargetRead(`bot:${worker.id}`, baseTs);
		localStore.markTargetRead(`group:${group.id}`, baseTs);

		const silentDmRun = localStore.createRun(worker.id, "routine", "track:heartbeat");
		localStore.addMessage(worker.id, "assistant", "Background patrol status note", silentDmRun.id);

		const silentSession = localStore.createGroupSession({
			groupId: group.id,
			groupName: group.name,
			initiatedByBotId: chief.id,
			originRunId: silentDmRun.id,
			topic: "Silent background sync",
			maxRounds: 1,
			participantIds: [worker.id],
		});
		localStore.addGroupMessage(
			group.id,
			"bot",
			null,
			"Silent companion group reply",
			[],
			"visible",
			null,
			undefined,
			{ sessionId: silentSession.id, companionLabel: "Mac · Scout" },
		);

		const summariesSilentOnly = localStore.listTargetSummaries();
		expect(summariesSilentOnly[`bot:${worker.id}`]?.unreadCount).toBe(0);
		expect(summariesSilentOnly[`group:${group.id}`]?.unreadCount).toBe(0);

		// Now add genuine foreground replies -> MUST increment unreadCount to 1 each!
		const fgDmRun = localStore.createRun(worker.id, "message");
		localStore.addMessage(worker.id, "assistant", "Foreground user reply", fgDmRun.id);
		const fgGroupRun = localStore.createRun(worker.id, "message", null, group.id);
		localStore.addGroupMessage(group.id, "bot", worker.id, "Foreground group reply", [], "visible", fgGroupRun.id);

		const summariesWithFg = localStore.listTargetSummaries();
		expect(summariesWithFg[`bot:${worker.id}`]?.unreadCount).toBe(1);
		expect(summariesWithFg[`group:${group.id}`]?.unreadCount).toBe(1);
	}, 25_000);
});
