import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isReadOnlyPluginsApproval, parseBotConfigToolArgs } from "../../shared/bot-core/team-tools";
import type { BotEvent } from "../../shared/bot-protocol";
import type { HostToolCallRequest, RpcCommand, RpcResponse, SidecarStatus } from "../../shared/rpc-types";
import { buildLocalShellSpawnSpec, LocalBotRuntime, type LocalBotSidecar, type LocalBotSidecarSpec } from "./runtime";
import { LocalBotStore } from "./store";

type SidecarHandler = (sidecar: FakeSidecar, cmd: RpcCommand, spec: LocalBotSidecarSpec) => Promise<void> | void;

class FakeSidecar extends EventEmitter implements LocalBotSidecar {
	status: SidecarStatus = "asleep";
	readonly commands: RpcCommand[] = [];
	readonly sideChannels: object[] = [];
	rpcClient: LocalBotSidecar["rpcClient"];

	constructor(
		private readonly spec: LocalBotSidecarSpec,
		private readonly handler: SidecarHandler,
	) {
		super();
		this.rpcClient = {
			command: async (cmd: RpcCommand): Promise<RpcResponse> => {
				this.commands.push(cmd);
				await this.handler(this, cmd, this.spec);
				return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true };
			},
			fire: (cmd: RpcCommand) => {
				this.commands.push(cmd);
				void this.handler(this, cmd, this.spec);
				return cmd.id ?? "fire-1";
			},
		};
	}

	start(): void {
		this.status = "ready";
		queueMicrotask(() => this.emit("status", { status: "ready" }));
	}

	dispose(): void {
		this.status = "exited";
		this.removeAllListeners();
	}

	sendSideChannel(frame: object): void {
		this.sideChannels.push(frame);
	}

	emitHostToolCall(request: HostToolCallRequest): void {
		this.emit("hostToolCall", request);
	}
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function setupRuntime(handler: SidecarHandler) {
	const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-runtime-"));
	const store = new LocalBotStore(":memory:");
	const events: BotEvent[] = [];
	const runtime = new LocalBotRuntime({
		store,
		workRoot: path.join(rootDir, "work"),
		sessionRoot: path.join(rootDir, "sessions"),
		memoryRoot: path.join(rootDir, "memory"),
		createSidecar: spec => new FakeSidecar(spec, handler),
		emit: event => events.push(event),
	});
	cleanups.push(async () => {
		runtime.dispose();
		store.close();
		await fs.rm(rootDir, { recursive: true, force: true });
	});
	runtime.init();
	return { runtime, store, events, rootDir };
}

describe("LocalBotRuntime", () => {
	it("auto-bootstraps Chief and streams text + tool steps + show_view card", async () => {
		const { runtime, events } = await setupRuntime((sidecar, cmd) => {
			if (cmd.type === "prompt") {
				sidecar.emit("events", [
					{
						type: "tool_execution_start",
						toolCallId: "tc-1",
						toolName: "read",
						args: { path: "README.md" },
					},
					{
						type: "tool_execution_end",
						toolCallId: "tc-1",
						toolName: "read",
						result: { content: [{ type: "text", text: "ok" }] },
						isError: false,
					},
					{
						type: "message_update",
						assistantMessageEvent: { type: "text_delta", delta: "Summary ready." },
					},
					{
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Summary ready." }] },
					},
				] as never);
				sidecar.emitHostToolCall({
					type: "host_tool_call",
					id: "ht-1",
					toolCallId: "ht-1",
					toolName: "show_view",
					arguments: {
						kind: "metrics",
						title: "Health",
						data: { items: [{ label: "Status", value: "OK" }] },
					},
				});
				queueMicrotask(() => {
					sidecar.emit("events", [{ type: "agent_end", messages: [] }] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
			}
		});

		const snap = runtime.getBootstrap();
		expect(snap.bots).toHaveLength(1);
		const chief = snap.bots[0]!;
		expect(chief.isMain).toBe(true);

		const run = await runtime.sendMessage(chief.id, "Check status");
		await vi.waitFor(() => {
			const done = runtime.getBootstrap().runs.find(r => r.id === run.id);
			expect(done?.state).toBe("succeeded");
		});

		expect(events.some(e => e.type === "tool.started" && e.toolName === "read")).toBe(true);
		expect(events.some(e => e.type === "tool.ended" && e.toolName === "read" && e.ok)).toBe(true);
		expect(events.some(e => e.type === "message.delta" && e.delta === "Summary ready.")).toBe(true);

		const msgs = runtime.listMessages(chief.id);
		expect(msgs.some(m => m.viewCard?.kind === "metrics")).toBe(true);
		expect(msgs.some(m => m.role === "assistant" && m.content.includes("Summary ready."))).toBe(true);
	});

	it("enforces cycle protection in delegate_work and routes #W1 delegations", async () => {
		const { runtime, store } = await setupRuntime((sidecar, cmd) => {
			if (cmd.type === "prompt") {
				const text = (cmd as { message?: string }).message ?? "";
				if (text.includes("self-loop")) {
					sidecar.emitHostToolCall({
						type: "host_tool_call",
						id: "ht-cycle",
						toolCallId: "ht-cycle",
						toolName: "delegate_work",
						arguments: { to: "Chief", goal: "recurse" },
					});
				} else if (text.includes("ask worker")) {
					sidecar.emitHostToolCall({
						type: "host_tool_call",
						id: "ht-delegate",
						toolCallId: "ht-delegate",
						toolName: "delegate_work",
						arguments: { to: "Reviewer", goal: "Audit PR #1" },
					});
				}
				const replyText = text.includes("Audit PR #1") ? "Audit LGTM" : "Done";
				queueMicrotask(() => {
					sidecar.emit("events", [
						{
							type: "message_update",
							assistantMessageEvent: { type: "text_delta", delta: replyText },
						},
						{
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: replyText }] },
						},
						{ type: "agent_end", messages: [] },
					] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
			}
		});

		const chief = runtime.getBootstrap().bots[0]!;
		const reviewer = runtime.createBot({ name: "Reviewer", role: "Code reviewer" });

		// Cycle check: Chief delegating to itself must return error on side channel
		const cycleRun = await runtime.sendMessage(chief.id, "self-loop");
		await vi.waitFor(() => {
			expect(store.getRun(cycleRun.id)?.state).toBe("succeeded");
		});
		expect(store.listDelegations()).toHaveLength(0);

		// Valid delegation: Chief -> Reviewer creates #W1 and settles to done
		const validRun = await runtime.sendMessage(chief.id, "ask worker");
		await vi.waitFor(() => {
			expect(store.getRun(validRun.id)?.state).toBe("succeeded");
			expect(store.listDelegations()[0]?.state).toBe("done");
		});
		const delegation = store.listDelegations()[0]!;
		expect(delegation.workRef).toBe("W1");
		expect(delegation.fromBotId).toBe(chief.id);
		expect(delegation.toBotId).toBe(reviewer.id);
		expect(delegation.result).toContain("Audit LGTM");
	});

	it("routes @mention group messages only to mentioned bots and supports non-destructive takeover", async () => {
		const promptedBots: string[] = [];
		const { runtime, store } = await setupRuntime((sidecar, cmd, spec) => {
			if (cmd.type === "prompt") {
				promptedBots.push(path.basename(spec.cwd));
				queueMicrotask(() => {
					sidecar.emit("events", [
						{
							type: "message_update",
							assistantMessageEvent: { type: "text_delta", delta: "Group reply ok" },
						},
						{
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Group reply ok" }] },
						},
						{ type: "agent_end", messages: [] },
					] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
			}
		});

		const chief = runtime.getBootstrap().bots[0]!;
		const ops = runtime.createBot({ name: "Ops" });
		const group = runtime.createGroup({
			name: "Ops Room",
			memberIds: [chief.id, ops.id],
			adminBotId: chief.id,
			mode: "admin",
		});

		await runtime.sendGroupMessage(group.id, "@Ops check deploy");
		await vi.waitFor(() => {
			const groupMsgs = store.listGroupMessages(group.id);
			expect(groupMsgs.some(m => m.senderKind === "bot" && m.senderBotId === ops.id)).toBe(true);
		});
		expect(promptedBots.some(dir => dir.includes(ops.id))).toBe(true);
		expect(promptedBots.some(dir => dir.includes(chief.id))).toBe(false);

		const paused = runtime.takeover(chief.id);
		expect(paused.takeover).toBe(true);
		expect(paused.controlState).toBe("human");
		const resumed = runtime.release(chief.id);
		expect(resumed.takeover).toBe(false);
		expect(resumed.controlState).toBe("bot");
	});

	it("unblocks queued runs when cancelRun or resetSession cancels a mid-flight run", async () => {
		let callCount = 0;
		const { runtime, store } = await setupRuntime((sidecar, cmd) => {
			if (cmd.type === "prompt") {
				callCount += 1;
				if (callCount === 1) {
					// Simulate hung provider call that never emits prompt_result even on abort
					return;
				}
				queueMicrotask(() => {
					sidecar.emit("events", [
						{
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Second run ok" }] },
						},
						{ type: "agent_end", messages: [] },
					] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
			}
		});

		const chief = runtime.getBootstrap().bots[0]!;
		const run1 = await runtime.sendMessage(chief.id, "first hung");
		const run2 = await runtime.sendMessage(chief.id, "second ok");

		await vi.waitFor(() => {
			expect(store.getRun(run1.id)?.state).toBe("running");
			expect(callCount).toBe(1);
		});

		await runtime.cancelRun(run1.id);

		await vi.waitFor(() => {
			expect(store.getRun(run1.id)?.state).toBe("cancelled");
			expect(store.getRun(run2.id)?.state).toBe("succeeded");
		});
		expect(store.listMessages(chief.id).some(m => m.content === "Second run ok")).toBe(true);

		// Reset session also clears messages and allows fresh follow-up turns
		await runtime.resetSession(chief.id);
		expect(store.listMessages(chief.id)).toHaveLength(0);
	});

	it("defers sidecar disposal across updateBot until the active run completes and persists text_delta fallback", async () => {
		const spawnedModels: string[] = [];
		const holdFirst = Promise.withResolvers<void>();
		let activeSidecar: FakeSidecar | null = null;
		let turn = 0;

		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-update-"));
		const store = new LocalBotStore(":memory:");
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			createSidecar: spec => {
				const modelFlagIdx = spec.flags.indexOf("--model");
				spawnedModels.push(modelFlagIdx >= 0 ? (spec.flags[modelFlagIdx + 1] ?? "") : "");
				return new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					turn += 1;
					if (turn === 1) {
						activeSidecar = sidecar;
						return holdFirst.promise;
					}
					queueMicrotask(() => {
						// Emit text_delta only (no message_end) to verify streamed fallback persistence
						sidecar.emit("events", [
							{
								type: "message_update",
								assistantMessageEvent: { type: "text_delta", delta: "Streamed fallback" },
							},
						] as never);
						sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
					});
				});
			},
			emit: () => {},
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();

		const chief = runtime.getBootstrap().bots[0]!;
		const run1 = await runtime.sendMessage(chief.id, "first");
		await vi.waitFor(() => {
			expect(activeSidecar).not.toBeNull();
		});

		// Updating model during run1 must NOT interrupt activeSidecar mid-flight
		runtime.updateBot(chief.id, { model: "new/model" });
		expect((activeSidecar as FakeSidecar | null)?.status).toBe("ready");

		activeSidecar!.emit("events", [
			{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "First done" }] } },
		] as never);
		activeSidecar!.emit("frame", { type: "prompt_result", status: "completed" });
		holdFirst.resolve();

		await vi.waitFor(() => {
			expect(store.getRun(run1.id)?.state).toBe("succeeded");
		});

		const run2 = await runtime.sendMessage(chief.id, "second");
		await vi.waitFor(() => {
			expect(store.getRun(run2.id)?.state).toBe("succeeded");
		});
		expect(spawnedModels).toContain("new/model");
		expect(store.listMessages(chief.id).some(m => m.content === "Streamed fallback")).toBe(true);
	});

	it("supports workspace_exec_bg polling and enforces takeover refusal on mutating host tools", async () => {
		let bgProcessId = "";
		let mutatingRefused = false;
		let readOnlyAllowed = false;
		let activeSidecar: FakeSidecar | null = null;
		const hold = Promise.withResolvers<void>();

		const { runtime, store } = await setupRuntime((sidecar, cmd) => {
			if (cmd.type !== "prompt") return;
			activeSidecar = sidecar;
			return hold.promise;
		});

		const chief = runtime.getBootstrap().bots[0]!;
		const run = await runtime.sendMessage(chief.id, "run bg job");
		await vi.waitFor(() => {
			expect(activeSidecar).not.toBeNull();
		});
		const sc = activeSidecar!;

		// Start background command
		sc.emitHostToolCall({
			type: "host_tool_call",
			id: "bg-start",
			toolCallId: "bg-start",
			toolName: "workspace_exec_bg",
			arguments: { command: "printf 'hello-bg'" },
		});
		await vi.waitFor(() => {
			const res = sc.sideChannels.find(
				(f): f is { type: string; id: string; result?: { content?: Array<{ text?: string }> } } =>
					(f as { id?: string }).id === "bg-start",
			);
			expect(res).toBeDefined();
			const parsed = JSON.parse(res!.result?.content?.[0]?.text ?? "{}") as { processId?: string };
			bgProcessId = parsed.processId ?? "";
			expect(bgProcessId).toMatch(/^bg-/);
		});

		// Take control with preserveActiveRun: mutating host tool must be refused, read-only status poll must still work
		runtime.takeover(chief.id, { preserveActiveRun: true });
		sc.emitHostToolCall({
			type: "host_tool_call",
			id: "mut-refused",
			toolCallId: "mut-refused",
			toolName: "bot_remember",
			arguments: { text: "blocked during takeover" },
		});
		sc.emitHostToolCall({
			type: "host_tool_call",
			id: "ro-poll",
			toolCallId: "ro-poll",
			toolName: "workspace_exec_status",
			arguments: { processId: bgProcessId },
		});

		await vi.waitFor(() => {
			const mut = sc.sideChannels.find(
				(f): f is { id?: string; isError?: boolean; result?: { content?: Array<{ text?: string }> } } =>
					(f as { id?: string }).id === "mut-refused",
			);
			const ro = sc.sideChannels.find(
				(f): f is { id?: string; isError?: boolean; result?: { content?: Array<{ text?: string }> } } =>
					(f as { id?: string }).id === "ro-poll",
			);
			expect(mut).toBeDefined();
			expect(ro).toBeDefined();
			mutatingRefused = mut!.isError === true && Boolean(mut!.result?.content?.[0]?.text?.includes("Takeover"));
			readOnlyAllowed = ro!.isError !== true;
		});

		expect(mutatingRefused).toBe(true);
		expect(readOnlyAllowed).toBe(true);

		runtime.release(chief.id);
		sc.emit("frame", { type: "prompt_result", status: "completed" });
		hold.resolve();
		await vi.waitFor(() => {
			expect(store.getRun(run.id)?.state).toBe("succeeded");
		});
	});

	it("re-drains persisted queued runs across restart, reclaims idle sidecars, and fires check_back timers", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-phase3-"));
		const dbPath = path.join(rootDir, "bots.db");
		const store1 = new LocalBotStore(dbPath);
		const holdFirst = Promise.withResolvers<void>();
		let firstSidecar: FakeSidecar | null = null;
		const runtime1 = new LocalBotRuntime({
			store: store1,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			idleSidecarTimeoutMs: 500,
			createSidecar: spec =>
				new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					firstSidecar = sidecar;
					return holdFirst.promise;
				}),
			emit: () => {},
		});
		runtime1.init();
		const chief = runtime1.getBootstrap().bots[0]!;
		const run1 = await runtime1.sendMessage(chief.id, "in-flight");
		const run2 = await runtime1.sendMessage(chief.id, "queued-for-recovery");
		await vi.waitFor(() => expect(firstSidecar).not.toBeNull());
		expect(store1.listQueuedRuns(chief.id).map(q => q.runId)).toEqual([run2.id]);

		// Simulate app restart while run1 is running and run2 is queued
		runtime1.dispose();
		store1.close();

		const resumedPrompts: string[] = [];
		const spawnedSidecars: FakeSidecar[] = [];
		const store2 = new LocalBotStore(dbPath);
		const runtime2 = new LocalBotRuntime({
			store: store2,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			idleSidecarTimeoutMs: 500,
			createSidecar: spec => {
				const sc = new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = (cmd as { message?: string }).message ?? "";
					resumedPrompts.push(msg);
					if (msg === "queued-for-recovery") {
						sidecar.emitHostToolCall({
							type: "host_tool_call",
							id: "cb-1",
							toolCallId: "cb-1",
							toolName: "check_back",
							arguments: { in_minutes: 5, note: "Check deploy health" },
						});
					}
					queueMicrotask(() => {
						sidecar.emit("events", [
							{
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: `ok:${msg}` }] },
							},
						] as never);
						sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
					});
				});
				spawnedSidecars.push(sc);
				return sc;
			},
			emit: () => {},
		});
		cleanups.push(async () => {
			runtime2.dispose();
			store2.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});

		runtime2.init();
		await vi.waitFor(() => {
			expect(store2.getRun(run1.id)?.state).toBe("failed");
			expect(store2.getRun(run2.id)?.state).toBe("succeeded");
		});
		expect(resumedPrompts).toContain("queued-for-recovery");

		// Idle sidecar reclamation after timeout
		expect(spawnedSidecars[0]?.status).toBe("ready");
		const reclaimed = runtime2.sweepIdleSidecars(Date.now() + 1_000);
		expect(reclaimed).toBe(1);
		expect(spawnedSidecars[0]?.status).toBe("exited");

		// Advance clock past 5 minutes so check_back wakes the bot
		await vi.waitFor(() => expect(store2.listCheckBacks(chief.id)).toHaveLength(1));
		runtime2.tickScheduler(Date.now() + 6 * 60_000);
		await vi.waitFor(() => {
			expect(resumedPrompts.some(p => p.includes("Check deploy health"))).toBe(true);
		});
	});

	it("enforces idempotent routine occurrences, daily guardrail cap, and failure backoff", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-guardrails-"));
		const store = new LocalBotStore(":memory:");
		const fired: string[] = [];
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxDailyRoutineRuns: 1,
			maxRunRetries: 0,
			createSidecar: spec =>
				new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					fired.push((cmd as { message?: string }).message ?? "");
					queueMicrotask(() => {
						sidecar.emit("frame", {
							type: "prompt_result",
							id: cmd.id,
							status: "failed",
							error: { message: "provider timeout" },
						});
					});
				}),
			emit: () => {},
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;

		const now = Date.now();
		const r1 = store.createRoutine(
			{
				botId: chief.id,
				name: "Hourly Check",
				prompt: "Check status",
				schedule: { kind: "interval", everyMs: 5 * 60_000, anchor: now - 10 * 60_000 },
				enabled: true,
			},
			now - 1_000,
		);

		runtime.tickScheduler(now);
		await vi.waitFor(() => expect(fired).toHaveLength(1));
		await vi.waitFor(() => expect(store.listRuns(chief.id).some(r => r.state === "failed")).toBe(true));

		// Exponential backoff pushed nextRunAt at least 15 minutes into the future
		const afterFail = store.getRoutine(r1.id)!;
		expect((afterFail.nextRunAt ?? 0) - now).toBeGreaterThanOrEqual(14 * 60_000);

		// A second routine on the same bot exceeds maxDailyRoutineRuns=1 and gets capped with an audit entry
		store.createRoutine(
			{
				botId: chief.id,
				name: "Second Routine",
				prompt: "Should be capped",
				schedule: { kind: "interval", everyMs: 5 * 60_000, anchor: now - 10 * 60_000 },
				enabled: true,
			},
			now - 1_000,
		);
		runtime.tickScheduler(now + 1_000);
		expect(store.listAudit(chief.id).some(a => a.action === "routine.guardrail_cap")).toBe(true);
	});

	it("supports parallel dispatch_work/wait_work, request_id idempotency, ask_back/answer_work, and group [PASS] silence", async () => {
		let chiefSidecar: FakeSidecar | null = null;
		const workerAnswered = Promise.withResolvers<string>();

		const { runtime, store } = await setupRuntime((sidecar, cmd, spec) => {
			if (cmd.type !== "prompt") return;
			const msg = (cmd as { message?: string }).message ?? "";
			if (msg.includes("fanout")) {
				chiefSidecar = sidecar;
				// Dispatch two parallel tasks + duplicate request_id
				sidecar.emitHostToolCall({
					type: "host_tool_call",
					id: "d1",
					toolCallId: "d1",
					toolName: "dispatch_work",
					arguments: { to: "Researcher", goal: "Gather stats", request_id: "req-alpha" },
				});
				sidecar.emitHostToolCall({
					type: "host_tool_call",
					id: "d1-dup",
					toolCallId: "d1-dup",
					toolName: "dispatch_work",
					arguments: { to: "Researcher", goal: "Gather stats", request_id: "req-alpha" },
				});
				sidecar.emitHostToolCall({
					type: "host_tool_call",
					id: "d2",
					toolCallId: "d2",
					toolName: "dispatch_work",
					arguments: { to: "Reviewer", goal: "Audit PR" },
				});
				return;
			}
			if (msg.includes("Gather stats")) {
				queueMicrotask(() => {
					sidecar.emit("events", [
						{
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "stats=42" }] },
						},
					] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
				return;
			}
			if (msg.includes("Audit PR")) {
				sidecar.emitHostToolCall({
					type: "host_tool_call",
					id: "ask-1",
					toolCallId: "ask-1",
					toolName: "ask_back",
					arguments: { question: "Strict mode?" },
				});
				void workerAnswered.promise.then(ans => {
					sidecar.emit("events", [
						{
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: `audit:${ans}` }] },
						},
					] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
				return;
			}
			if (msg.includes("Quiet Squad")) {
				const reply = spec.cwd.includes("silent") ? "[PASS]" : "Active reply";
				queueMicrotask(() => {
					sidecar.emit("events", [
						{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply }] } },
					] as never);
					sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
				});
			}
		});

		const chief = runtime.getBootstrap().bots[0]!;
		const researcher = runtime.createBot({ name: "Researcher", workDir: path.join(os.tmpdir(), "omp-silent-bot") });
		const reviewer = runtime.createBot({ name: "Reviewer" });

		const run = await runtime.sendMessage(chief.id, "fanout");
		await vi.waitFor(() => {
			expect(chiefSidecar).not.toBeNull();
			const d1 = chiefSidecar!.sideChannels.find(f => (f as { id?: string }).id === "d1");
			const d1Dup = chiefSidecar!.sideChannels.find(f => (f as { id?: string }).id === "d1-dup");
			const d2 = chiefSidecar!.sideChannels.find(f => (f as { id?: string }).id === "d2");
			expect(d1 && d1Dup && d2).toBeTruthy();
		});

		const getText = (id: string) => {
			const frame = chiefSidecar!.sideChannels.find(f => (f as { id?: string }).id === id) as {
				result?: { content?: Array<{ text?: string }> };
			};
			return JSON.parse(frame.result?.content?.[0]?.text ?? "{}") as { workRef?: string };
		};
		const ref1 = getText("d1").workRef!;
		const ref1Dup = getText("d1-dup").workRef!;
		const ref2 = getText("d2").workRef!;
		// Idempotent request_id returns the exact same workRef
		expect(ref1Dup).toBe(ref1);
		expect(ref2).not.toBe(ref1);

		// Wait until Reviewer pauses in ask_back ("waiting"), then answer via answer_work
		await vi.waitFor(() => {
			const w2 = store.listDelegations().find(d => d.workRef === ref2);
			expect(w2?.state).toBe("waiting");
			expect(w2?.result).toBe("Strict mode?");
		});
		chiefSidecar!.emitHostToolCall({
			type: "host_tool_call",
			id: "ans-1",
			toolCallId: "ans-1",
			toolName: "answer_work",
			arguments: { work_ref: ref2, answer: "yes" },
		});
		workerAnswered.resolve("yes");

		chiefSidecar!.emitHostToolCall({
			type: "host_tool_call",
			id: "wait-all",
			toolCallId: "wait-all",
			toolName: "wait_work",
			arguments: { work_refs: [ref1, ref2] },
		});
		await vi.waitFor(() => {
			const waitFrame = chiefSidecar!.sideChannels.find(f => (f as { id?: string }).id === "wait-all") as
				| { result?: { content?: Array<{ text?: string }> } }
				| undefined;
			expect(waitFrame).toBeDefined();
			const parsed = JSON.parse(waitFrame!.result?.content?.[0]?.text ?? "{}") as {
				results?: Array<{ workRef: string; state: string; result: string }>;
			};
			expect(parsed.results).toHaveLength(2);
			expect(parsed.results?.find(r => r.workRef === ref1)?.result).toBe("stats=42");
			expect(parsed.results?.find(r => r.workRef === ref2)?.result).toBe("audit:yes");
		});

		chiefSidecar!.emit("frame", { type: "prompt_result", status: "completed" });
		await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("succeeded"));

		// Verify group [PASS] silence suppresses researcher's silent turn while reviewer responds
		const group = runtime.createGroup({
			name: "Quiet Squad",
			memberIds: [researcher.id, reviewer.id],
			mode: "everyone",
		});
		await runtime.sendGroupMessage(group.id, "Status check");
		await vi.waitFor(() => {
			const msgs = runtime.listGroupMessages(group.id);
			expect(msgs.some(m => m.senderBotId === reviewer.id && m.content === "Active reply")).toBe(true);
		});
		expect(runtime.listGroupMessages(group.id).some(m => m.senderBotId === researcher.id)).toBe(false);
	});

	it("automatically retries transient API disconnects and emits live retry progress", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-retry-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		let attempts = 0;
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			retryBaseDelayMs: 5,
			createSidecar: spec =>
				new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					attempts += 1;
					const currentAttempt = attempts;
					queueMicrotask(() => {
						if (currentAttempt === 1) {
							sidecar.emit("frame", {
								type: "prompt_result",
								id: cmd.id,
								status: "failed",
								error: { message: "503 Service Unavailable: fetch failed" },
							});
							return;
						}
						sidecar.emit("events", [
							{
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Recovered after retry" }] },
							},
						]);
						sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
					});
				}),
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;

		const run = await runtime.sendMessage(chief.id, "Check API health");
		await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("succeeded"));

		expect(attempts).toBe(2);
		expect(
			events.some(
				e =>
					e.type === "run.updated" &&
					e.run.id === run.id &&
					e.run.retryAttempt === 1 &&
					e.run.retryMaxAttempts === 3,
			),
		).toBe(true);
		expect(
			store.listMessages(chief.id).some(m => m.role === "assistant" && m.content === "Recovered after retry"),
		).toBe(true);
		expect(store.listAudit(chief.id).some(a => a.action === "run.retry")).toBe(true);
	});

	it("recovers immediately from mid-run sidecar restarting crash, skips error-stop message_end, and tracks read cursors", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-crash-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		let attempts = 0;
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			retryBaseDelayMs: 5,
			createSidecar: spec =>
				new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					attempts += 1;
					const currentAttempt = attempts;
					queueMicrotask(() => {
						if (currentAttempt === 1) {
							// Emit an error-stopped message_end followed by mid-run sidecar restarting crash.
							sidecar.emit("events", [
								{
									type: "message_end",
									message: {
										role: "assistant",
										stopReason: "error",
										content: [{ type: "text", text: "Corrupted partial error text" }],
									},
								},
							]);
							sidecar.status = "restarting";
							sidecar.emit("status", { status: "restarting", message: "Sidecar crashed (exit 1)" });
							return;
						}
						sidecar.emit("events", [
							{
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Clean recovery reply" }] },
							},
						]);
						sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
					});
				}),
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;

		const run = await runtime.sendMessage(chief.id, "Run crash resilience check");
		await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("succeeded"));

		expect(attempts).toBe(2);
		const msgs = store.listMessages(chief.id);
		expect(msgs.some(m => m.content.includes("Corrupted partial error text"))).toBe(false);
		expect(msgs.some(m => m.role === "assistant" && m.content === "Clean recovery reply")).toBe(true);
		// Retry banner must be cleared before attempt 2 starts.
		expect(events.some(e => e.type === "run.updated" && e.run.id === run.id && e.run.retryAttempt === null)).toBe(
			true,
		);

		// Verify read_cursors and targetSummaries persistence.
		const beforeRead = runtime.getBootstrap().targetSummaries?.[`bot:${chief.id}`];
		expect(beforeRead?.unreadCount).toBeGreaterThanOrEqual(1);
		expect(beforeRead?.lastPreview).toBe("Clean recovery reply");

		runtime.markRead(`bot:${chief.id}`);
		const afterRead = runtime.getBootstrap().targetSummaries?.[`bot:${chief.id}`];
		expect(afterRead?.unreadCount).toBe(0);
	});

	it("cancels a sleeping retry immediately when takeover or resetSession is invoked", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-sleep-cancel-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		let attempts = 0;
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			retryBaseDelayMs: 5_000,
			createSidecar: spec =>
				new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					attempts += 1;
					queueMicrotask(() => {
						sidecar.emit("frame", {
							type: "prompt_result",
							id: cmd.id,
							status: "failed",
							error: { message: "503 Service Unavailable" },
						});
					});
				}),
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;

		const run = await runtime.sendMessage(chief.id, "Retry then cancel");
		await vi.waitFor(() =>
			expect(events.some(e => e.type === "run.updated" && e.run.id === run.id && e.run.retryAttempt === 1)).toBe(
				true,
			),
		);

		// Reset session while the run is sleeping in retry backoff must cancel immediately without a 2nd attempt
		// and clear stale DM run history so failed/cancelled runs do not resurrect on reload.
		await runtime.resetSession(chief.id);
		await vi.waitFor(() =>
			expect(events.some(e => e.type === "run.updated" && e.run.id === run.id && e.run.state === "cancelled")).toBe(
				true,
			),
		);
		expect(store.getRun(run.id)).toBeNull();
		expect(attempts).toBe(1);
	});

	it("updates routines persistently, writes binary files verbatim, and strips blob previewUrl when staging attachments", async () => {
		const { runtime, store, events } = await setupRuntime((sidecar, cmd) => {
			if (cmd.type !== "prompt") return;
			queueMicrotask(() => {
				sidecar.emit("events", [
					{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ack" }] } },
				] as never);
				sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
			});
		});

		const chief = runtime.getBootstrap().bots[0]!;
		const routine = runtime.createRoutine({
			botId: chief.id,
			name: "Initial Check",
			prompt: "Run status",
			schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
		});
		const updated = runtime.updateRoutine(routine.id, {
			name: "Updated Check",
			prompt: "Run deep status",
			schedule: { kind: "interval", everyMs: 900_000, anchor: Date.now() },
		});
		expect(updated?.name).toBe("Updated Check");
		expect(updated?.prompt).toBe("Run deep status");
		expect(store.getRoutine(routine.id)?.name).toBe("Updated Check");
		expect(
			events.some(
				e => e.type === "routine.updated" && e.routine.id === routine.id && e.routine.name === "Updated Check",
			),
		).toBe(true);

		// Binary writeFile + readFileBytes preserve raw bytes verbatim (e.g. PNG magic header + high bytes).
		const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
		await runtime.writeFile(chief.id, "sample.bin", rawBytes);
		const written = await fs.readFile(path.join(chief.workDir!, "sample.bin"));
		expect(Array.from(written)).toEqual(Array.from(rawBytes));
		const readBack = await runtime.readFileBytes(chief.id, "sample.bin");
		expect(Array.from(readBack)).toEqual(Array.from(rawBytes));

		// Metadata-only routine edit preserves nextRunAt; invalid schedule is rejected even when paused.
		const savedNextRun = store.getRoutine(routine.id)?.nextRunAt;
		const renamed = runtime.updateRoutine(routine.id, { name: "Renamed Only" });
		expect(renamed?.nextRunAt).toBe(savedNextRun);
		expect(() =>
			runtime.updateRoutine(routine.id, {
				enabled: false,
				schedule: { kind: "interval", everyMs: 5_000, anchor: Date.now() },
			}),
		).toThrow();
		expect(() =>
			runtime.updateRoutine(routine.id, {
				enabled: false,
				schedule: { kind: "cron", expr: "invalid cron", tz: "UTC" },
			}),
		).toThrow();

		// Sending an attachment with an ephemeral blob: previewUrl must strip previewUrl before SQLite persistence.
		const run = await runtime.sendMessage(chief.id, "Check video", [
			{
				id: "att-vid-1",
				kind: "video",
				name: "demo.mp4",
				mimeType: "video/mp4",
				size: 4,
				data: Buffer.from([1, 2, 3, 4]).toString("base64"),
				previewUrl: "blob:http://localhost/ephemeral-video",
			},
		]);
		await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("succeeded"));
		const userMsg = store.listMessages(chief.id).find(m => m.role === "user");
		expect(userMsg?.attachments?.[0]?.path).toBeTruthy();
		expect(userMsg?.attachments?.[0]?.previewUrl).toBeUndefined();
	});

	it("pauses parent run timeout while waiting on delegated sub-bots (#114)", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-delegate-timeout-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		let chiefPromptId: string | undefined;
		let workerPromptCount = 0;

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			runTimeoutMs: 140,
			maxRunRetries: 0,
			createSidecar: spec =>
				new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type !== "prompt") return;
					const prompt = String(cmd.message ?? "");
					if (prompt.includes("Coordinate slow workers")) {
						chiefPromptId = cmd.id;
						sidecar.sendSideChannel = frame => {
							const record = frame as { type?: string; id?: string };
							if (record.type === "host_tool_result" && record.id === "del-timeout-1") {
								sidecar.emit("hostToolCall", {
									id: "del-timeout-2",
									toolName: "delegate_work",
									arguments: { to: "SlowWorker", goal: "Do step 2" },
								});
								return;
							}
							if (record.type === "host_tool_result" && record.id === "del-timeout-2") {
								sidecar.emit("events", [
									{
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Group task completed" }] },
									},
								]);
								sidecar.emit("frame", { type: "prompt_result", id: chiefPromptId, status: "completed" });
							}
						};
						queueMicrotask(() => {
							sidecar.emit("hostToolCall", {
								id: "del-timeout-1",
								toolName: "delegate_work",
								arguments: { to: "SlowWorker", goal: "Do step 1" },
							});
						});
						return;
					}
					workerPromptCount += 1;
					// Each worker stays within the 140ms budget (90ms), while two sequential
					// delegations (180ms total) exceed the parent's 140ms wall-clock budget
					// unless the parent timer pauses during delegate_work.
					setTimeout(() => {
						sidecar.emit("events", [
							{
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: `Worker step ${workerPromptCount}` }],
								},
							},
						]);
						sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
					}, 90);
				}),
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		const worker = runtime.createBot({ name: "SlowWorker", role: "Worker", instructions: "Execute tasks" });
		const group = runtime.createGroup({
			name: "Collab",
			memberIds: [chief.id, worker.id],
			adminBotId: chief.id,
			mode: "admin",
		});

		await runtime.sendGroupMessage(group.id, "Coordinate slow workers");
		await vi.waitFor(() => {
			const groupMessages = store.listGroupMessages(group.id);
			expect(groupMessages.some(m => m.senderKind === "bot" && m.content === "Group task completed")).toBe(true);
		});

		expect(workerPromptCount).toBe(2);
		const runs = store.listRuns().filter(r => r.groupId === group.id);
		expect(runs.some(r => r.botId === chief.id && r.state === "succeeded")).toBe(true);
		expect(runs.some(r => r.error?.includes("time limit"))).toBe(false);
	});

	it("breaks cross-bot wait cycles immediately, wakes multi-ref wait_work on ask_back, and cascades parent cancellation", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-audit-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		const toolResults: Array<{ id?: string; isError?: boolean; text?: string }> = [];
		const sidecarsByCwd = new Map<string, FakeSidecar>();

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxRunRetries: 0,
			createSidecar: (spec: LocalBotSidecarSpec) => {
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const prompt = String(cmd.message ?? "");
					if (prompt === "start A") {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "a-to-b",
								toolName: "delegate_work",
								arguments: { to: "BotB", goal: "ask B" },
							});
						});
					} else if (prompt === "start B") {
						// Wait briefly so A's wait edge A->B is registered, then B tries B->A.
						setTimeout(() => {
							sc.emit("hostToolCall", {
								id: "b-to-a",
								toolName: "delegate_work",
								arguments: { to: "BotA", goal: "cycle back" },
							});
						}, 40);
					} else if (prompt.includes("ask B")) {
						queueMicrotask(() => {
							sc.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "B done" }] },
								},
							]);
							sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						});
					} else if (prompt === "multi-ask") {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "disp-1",
								toolName: "dispatch_work",
								arguments: { to: "BotA", goal: "ask-worker" },
							});
							sc.emit("hostToolCall", {
								id: "disp-2",
								toolName: "dispatch_work",
								arguments: { to: "BotB", goal: "slow-worker" },
							});
						});
					} else if (prompt.includes("ask-worker")) {
						setTimeout(() => {
							sc.emit("hostToolCall", {
								id: "ask-1",
								toolName: "ask_back",
								arguments: { question: "Need input?" },
							});
						}, 30);
					}
					// slow-worker intentionally stays pending until cancelled by parent cancelRun
				});
				const origSend = sidecar.sendSideChannel.bind(sidecar);
				sidecar.sendSideChannel = frame => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result") {
						const text = rec.result?.content?.[0]?.text;
						toolResults.push({ id: rec.id, isError: rec.isError, text });
						if (rec.id === "b-to-a") {
							sidecar.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "B handled cycle" }] },
								},
							]);
							sidecar.emit("frame", { type: "prompt_result", status: "completed" });
						} else if (rec.id === "a-to-b") {
							sidecar.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "A finished" }] },
								},
							]);
							sidecar.emit("frame", { type: "prompt_result", status: "completed" });
						}
					}
				};
				sidecarsByCwd.set(spec.cwd, sidecar);
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		const botA = runtime.createBot({ name: "BotA", role: "A", instructions: "A" });
		const botB = runtime.createBot({ name: "BotB", role: "B", instructions: "B" });

		// 1. Cross-request wait cycle: A -> B while B -> A must immediately reject B->A instead of deadlocking.
		const runA = await runtime.sendMessage(botA.id, "start A");
		const runB = await runtime.sendMessage(botB.id, "start B");
		await vi.waitFor(() => {
			expect(store.getRun(runA.id)?.state).toBe("succeeded");
			expect(store.getRun(runB.id)?.state).toBe("succeeded");
		});
		const cycleRes = toolResults.find(r => r.id === "b-to-a");
		expect(cycleRes?.isError).toBe(true);
		expect(cycleRes?.text).toContain("Wait cycle detected");

		// 2. Multi-ref wait_work returns immediately on W1 ask_back without waiting for slow W2,
		//    and cancelling Chief cascade-cancels both workers.
		const chiefRun = await runtime.sendMessage(chief.id, "multi-ask");
		await vi.waitFor(() => {
			expect(toolResults.some(r => r.id === "disp-1")).toBe(true);
			expect(toolResults.some(r => r.id === "disp-2")).toBe(true);
		});
		const ref1 = (JSON.parse(toolResults.find(r => r.id === "disp-1")!.text!) as { workRef: string }).workRef;
		const ref2 = (JSON.parse(toolResults.find(r => r.id === "disp-2")!.text!) as { workRef: string }).workRef;
		const chiefSidecar = [...sidecarsByCwd.values()].find(sc =>
			sc.commands.some(c => c.type === "prompt" && c.message === "multi-ask"),
		)!;
		chiefSidecar.emit("hostToolCall", {
			id: "wait-both",
			toolName: "wait_work",
			arguments: { work_refs: [ref1, ref2] },
		});
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "wait-both")).toBe(true));
		const waitPayload = JSON.parse(toolResults.find(r => r.id === "wait-both")!.text!) as {
			results: Array<{ workRef: string; state: string; question?: string }>;
		};
		expect(waitPayload.results.find(r => r.workRef === ref1)?.state).toBe("waiting");
		expect(waitPayload.results.find(r => r.workRef === ref1)?.question).toBe("Need input?");
		expect(waitPayload.results.find(r => r.workRef === ref2)?.state).toBe("running");

		await runtime.cancelRun(chiefRun.id);
		await vi.waitFor(() => {
			const dels = store.listDelegations(20).filter(d => d.workRef === ref1 || d.workRef === ref2);
			expect(dels).toHaveLength(2);
			expect(dels.every(d => d.state === "cancelled")).toBe(true);
		});
	});

	it("isolates group delegation worker runs from group cancellation and deep-cleans deleteGroup", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bot-group-del-"));
		const store = new LocalBotStore(path.join(rootDir, "local-bots.db"));
		const events: BotEvent[] = [];
		const toolResults: Array<{ id: string; isError?: boolean; text?: string }> = [];
		let chiefSidecar: FakeSidecar | null = null;
		let workerRunStarted = false;
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxRunRetries: 0,
			createSidecar: spec => {
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");
					if (msg.includes("group-delegate-check")) {
						chiefSidecar = sc;
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "grp-disp-1",
								toolName: "dispatch_work",
								arguments: { to: "Helper", goal: "Do group subtask" },
							});
						});
					} else if (msg.includes("Do group subtask")) {
						workerRunStarted = true;
						// Stay running until explicitly cancelled.
					}
				});
				const origSend = sidecar.sendSideChannel.bind(sidecar);
				sidecar.sendSideChannel = (frame: object) => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result" && rec.id) {
						toolResults.push({ id: rec.id, isError: rec.isError, text: rec.result?.content?.[0]?.text });
					}
				};
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		const helper = runtime.createBot({ name: "Helper", role: "Helper", instructions: "Help" });
		const group = runtime.createGroup({
			name: "Design",
			memberIds: [chief.id, helper.id],
			adminBotId: chief.id,
		});

		await runtime.sendGroupMessage(group.id, "group-delegate-check");
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "grp-disp-1")).toBe(true));
		await vi.waitFor(() => expect(workerRunStarted).toBe(true));

		const delegation = store.listDelegations(10)[0];
		expect(delegation?.groupId).toBe(group.id);

		const workerRun = store.listRuns().find(r => r.botId === helper.id);
		expect(workerRun).toBeDefined();
		expect(workerRun?.groupId ?? null).toBeNull();

		const chiefGroupRun = store.listRuns().find(r => r.botId === chief.id && r.groupId === group.id);
		expect(chiefGroupRun?.state).toBe("running");

		// Cancelling the single delegated worker must NOT cancel Chief's group turn.
		await runtime.cancelRun(workerRun!.id);
		await vi.waitFor(() => expect(store.getRun(workerRun!.id)?.state).toBe("cancelled"));
		expect(store.getRun(chiefGroupRun!.id)?.state).toBe("running");
		expect(chiefSidecar).not.toBeNull();

		// Deleting the group aborts active group runs and wipes group messages/runs/delegations.
		runtime.deleteGroup(group.id);
		expect(store.getGroup(group.id)).toBeNull();
		expect(store.listGroupMessages(group.id)).toEqual([]);
		expect(store.listRuns().filter(r => r.groupId === group.id)).toEqual([]);
		expect(store.listDelegations(50).filter(d => d.groupId === group.id)).toEqual([]);
		expect(events.some(e => e.type === "group.deleted" && e.groupId === group.id)).toBe(true);
	});

	it("injects live FTS5 memory context on subsequent turns without restarting sidecar and cancels active run on default takeover", async () => {
		const seenPrompts: string[] = [];
		let holdTurn = false;
		const { runtime, store } = await setupRuntime((sidecar, cmd) => {
			if (cmd.type !== "prompt") return;
			seenPrompts.push(String(cmd.message ?? ""));
			if (holdTurn) return;
			queueMicrotask(() => {
				sidecar.emit("events", [
					{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
				] as never);
				sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
			});
		});
		const chief = runtime.getBootstrap().bots[0]!;

		const run1 = await runtime.sendMessage(chief.id, "hello first turn");
		await vi.waitFor(() => expect(store.getRun(run1.id)?.state).toBe("succeeded"));

		// Add memory AFTER sidecar is already booted — next turn must see it via live <memory-context> without restart.
		runtime.addMemory({
			scope: "team",
			scopeId: "global",
			content: "Production database migrations always require zero-downtime expand/contract steps.",
			kind: "decision",
			pinned: true,
			author: "user",
		});

		const run2 = await runtime.sendMessage(chief.id, "How should we handle database migrations?");
		await vi.waitFor(() => expect(store.getRun(run2.id)?.state).toBe("succeeded"));
		expect(seenPrompts[1]).toContain("<memory-context>");
		expect(seenPrompts[1]).toContain("zero-downtime expand/contract");

		// Default takeover cancels active run (parity with bot-host) & getResourceStats returns telemetry
		const stats = await runtime.getResourceStats(chief.id);
		expect(stats.botId).toBe(chief.id);
		expect(stats.state).toBe("running");

		holdTurn = true;
		const run3 = await runtime.sendMessage(chief.id, "long task");
		await vi.waitFor(() => expect(store.getRun(run3.id)?.state).toBe("running"));
		runtime.takeover(chief.id);
		expect(store.getRun(run3.id)?.state).toBe("cancelled");
	});

	it("isolates routine sessions from DM sessions, enforces delegation ownership, and unblocks orphan ask_back on parent failure", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bot-isolation-"));
		const store = new LocalBotStore(path.join(rootDir, "local-bots.db"));
		const events: BotEvent[] = [];
		const spawnedSessionDirs: string[] = [];
		const spawnedSidecars: FakeSidecar[] = [];
		const toolResults: Array<{ id: string; isError?: boolean; text?: string }> = [];
		let chiefSidecar: FakeSidecar | null = null;
		let workerSidecar: FakeSidecar | null = null;
		let bystanderSidecar: FakeSidecar | null = null;
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxRunRetries: 0,
			createSidecar: spec => {
				const sdIdx = spec.flags.indexOf("--session-dir");
				if (sdIdx >= 0 && spec.flags[sdIdx + 1]) spawnedSessionDirs.push(spec.flags[sdIdx + 1]!);
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");
					if (msg.includes("dm-hello") || msg.includes("routine-ping")) {
						queueMicrotask(() => {
							sc.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "done" }] },
								},
							] as never);
							sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						});
						return;
					}
					if (msg.includes("owner-dispatch")) {
						chiefSidecar = sc;
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "own-disp",
								toolName: "dispatch_work",
								arguments: { to: "Worker", goal: "ask-parent-back", deliver_to: "user" },
							});
						});
						return;
					}
					if (msg.includes("ask-parent-back")) {
						workerSidecar = sc;
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "worker-ask",
								toolName: "ask_back",
								arguments: { question: "Need clarification" },
							});
						});
						return;
					}
					if (msg.includes("bystander-probe")) {
						bystanderSidecar = sc;
					}
				});
				const origSend = sidecar.sendSideChannel.bind(sidecar);
				spawnedSidecars.push(sidecar);
				sidecar.sendSideChannel = (frame: object) => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result" && rec.id) {
						toolResults.push({ id: rec.id, isError: rec.isError, text: rec.result?.content?.[0]?.text });
						if (rec.id === "worker-ask") {
							sidecar.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "unblocked" }] },
								},
							] as never);
							sidecar.emit("frame", { type: "prompt_result", status: "completed" });
						}
					}
				};
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		const worker = runtime.createBot({ name: "Worker", role: "Worker", instructions: "Work" });
		const bystander = runtime.createBot({ name: "Bystander", role: "Other", instructions: "Other" });

		// 1. DM uses sessions/chat, routine isolates via new_session (or sessions/ephemeral on cold boot).
		const dmRun = await runtime.sendMessage(chief.id, "dm-hello");
		await vi.waitFor(() => expect(store.getRun(dmRun.id)?.state).toBe("succeeded"));
		const routine = runtime.createRoutine({
			botId: chief.id,
			name: "Ping",
			prompt: "routine-ping",
			schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
		});
		const routineRun = await runtime.runRoutine(routine);
		await vi.waitFor(() => expect(store.getRun(routineRun.id)?.state).toBe("succeeded"));
		const chiefDirs = spawnedSessionDirs.filter(dir => dir.includes(chief.id));
		expect(chiefDirs.some(dir => dir.endsWith("/chat") || dir.endsWith("\\chat"))).toBe(true);
		const allCommands = spawnedSidecars.flatMap(sc => sc.commands.map(c => c.type));
		expect(allCommands).toContain("new_session");
		// Cold routine on a fresh bot boots into sessions/ephemeral, never sessions/chat.
		const coldBot = runtime.createBot({ name: "Watcher", role: "Watcher", instructions: "Watch" });
		const coldRoutine = runtime.createRoutine({
			botId: coldBot.id,
			name: "ColdPing",
			prompt: "routine-ping",
			schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
		});
		const coldRun = await runtime.runRoutine(coldRoutine);
		await vi.waitFor(() => expect(store.getRun(coldRun.id)?.state).toBe("succeeded"));
		const coldDirs = spawnedSessionDirs.filter(dir => dir.includes(coldBot.id));
		expect(coldDirs.some(dir => dir.endsWith("/ephemeral") || dir.endsWith("\\ephemeral"))).toBe(true);

		// 2. Unrelated bystander bot cannot answer_work or cancel_work on Chief's delegation,
		//    and when Chief's parent run fails/cancels, worker's ask_back unblocks immediately.
		const parentRun = await runtime.sendMessage(chief.id, "owner-dispatch");
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "own-disp")).toBe(true));
		const workRef = (JSON.parse(toolResults.find(r => r.id === "own-disp")!.text!) as { workRef: string }).workRef;
		await vi.waitFor(() => expect(workerSidecar).not.toBeNull());
		await vi.waitFor(() => expect(store.listDelegations(10).find(d => d.workRef === workRef)?.state).toBe("waiting"));

		const bystanderRun = await runtime.sendMessage(bystander.id, "bystander-probe");
		await vi.waitFor(() => expect(bystanderSidecar).not.toBeNull());
		bystanderSidecar!.emit("hostToolCall", {
			id: "bad-answer",
			toolName: "answer_work",
			arguments: { work_ref: workRef, answer: "hijack" },
		});
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "bad-answer")).toBe(true));
		expect(toolResults.find(r => r.id === "bad-answer")?.isError).toBe(true);

		// Parent fails without answering ask_back — worker's pending ask_back MUST unblock with error instead of hanging.
		chiefSidecar!.emit("frame", { type: "prompt_result", status: "error", error: "Parent failed" });
		await vi.waitFor(() => expect(store.getRun(parentRun.id)?.state).toBe("failed"));
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "worker-ask")).toBe(true));
		expect(toolResults.find(r => r.id === "worker-ask")?.isError).toBe(true);
		expect(toolResults.find(r => r.id === "worker-ask")?.text).toContain("Caller turn ended");
		await runtime.cancelRun(bystanderRun.id);
		expect(worker.id).toBeTruthy();
	});

	it("supports conversational configure_self (immediate safe edits + approval-gated privilege escalation), human answerDelegation, and cross-target searchMessages", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bot-selfcfg-"));
		const store = new LocalBotStore(path.join(rootDir, "local-bots.db"));
		const events: BotEvent[] = [];
		const toolResults: Array<{ id: string; isError?: boolean; text?: string }> = [];
		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxRunRetries: 0,
			createSidecar: spec => {
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");
					if (msg.includes("tune-safe")) {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "cfg-safe",
								toolName: "configure_self",
								arguments: {
									name: "Sentinel",
									role: "Security Guard",
									avatarShape: "shield",
									avatarColor: "#22B573",
									dailyBudgetUsd: 7.5,
									reason: "User asked to tune persona and budget",
								},
							});
						});
					} else if (msg.includes("tune-escalate")) {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "cfg-esc",
								toolName: "configure_self",
								arguments: { approvalMode: "full-auto" },
							});
						});
					} else if (msg.includes("human-ask-dispatch")) {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "disp-human",
								toolName: "dispatch_work",
								arguments: { to: "Helper", goal: "ask-human-now" },
							});
						});
					} else if (msg.includes("ask-human-now")) {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "ask-human-q",
								toolName: "ask_back",
								arguments: { question: "Deploy to staging or prod?" },
							});
						});
					} else {
						queueMicrotask(() => {
							sc.emit("events", [
								{
									type: "message_end",
									message: {
										role: "assistant",
										content: [{ type: "text", text: "Acknowledged deploy plan" }],
									},
								},
							] as never);
							sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						});
					}
				});
				const origSend = sidecar.sendSideChannel.bind(sidecar);
				sidecar.sendSideChannel = (frame: object) => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result" && rec.id) {
						toolResults.push({ id: rec.id, isError: rec.isError, text: rec.result?.content?.[0]?.text });
						if (rec.id === "cfg-safe" || rec.id === "cfg-esc" || rec.id === "ask-human-q") {
							sidecar.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: `Done ${rec.id}` }] },
								},
							] as never);
							sidecar.emit("frame", { type: "prompt_result", status: "completed" });
						}
					}
				};
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		const helper = runtime.createBot({ name: "Helper", role: "Helper", instructions: "Help" });
		const group = runtime.createGroup({ name: "DeployRoom", memberIds: [chief.id, helper.id], adminBotId: chief.id });

		// 1. Safe configure_self applies immediately and renders an inline config receipt card in chat.
		const run1 = await runtime.sendMessage(chief.id, "tune-safe");
		await vi.waitFor(() => expect(store.getRun(run1.id)?.state).toBe("succeeded"));
		const updatedChief = store.getBot(chief.id)!;
		expect(updatedChief.name).toBe("Sentinel");
		expect(updatedChief.role).toBe("Security Guard");
		expect(updatedChief.avatarColor).toBe("#22B573");
		expect(updatedChief.dailyBudgetUsd).toBe(7.5);
		expect(store.listMessages(chief.id).some(m => m.viewCard?.kind === "callout")).toBe(true);

		// 2. Privilege escalation (full-auto) MUST pause for in-chat user approval before applying.
		const run2 = await runtime.sendMessage(chief.id, "tune-escalate");
		await vi.waitFor(() => expect(store.listPendingApprovals(run2.id)).toHaveLength(1));
		const escApproval = store.listPendingApprovals(run2.id)[0]!;
		runtime.resolveApproval(escApproval.id, true);
		await vi.waitFor(() => expect(store.getRun(run2.id)?.state).toBe("succeeded"));
		expect(store.getBot(chief.id)?.approvalMode).toBe("full-auto");

		// 3. Human directly answers a waiting ask_back via answerDelegation(workRef, answer).
		const run3 = await runtime.sendMessage(chief.id, "human-ask-dispatch");
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "disp-human")).toBe(true));
		const workRef = (JSON.parse(toolResults.find(r => r.id === "disp-human")!.text!) as { workRef: string }).workRef;
		await vi.waitFor(() => expect(store.listDelegations(10).find(d => d.workRef === workRef)?.state).toBe("waiting"));
		expect(runtime.answerDelegation(workRef, "Deploy to staging first")).toEqual({ ok: true });
		await vi.waitFor(() => expect(toolResults.some(r => r.id === "ask-human-q")).toBe(true));
		expect(toolResults.find(r => r.id === "ask-human-q")?.text).toContain("Deploy to staging first");
		await runtime.cancelRun(run3.id);

		// 4. Cross-target searchMessages returns matches across DM and Group chats.
		await runtime.sendGroupMessage(group.id, "Release checklist 100% ready");
		const hits = runtime.searchMessages("100%");
		expect(hits.some(h => h.targetKind === "group" && h.targetId === group.id)).toBe(true);
		const dmHits = runtime.searchMessages("tune-safe");
		expect(dmHits.some(h => h.targetKind === "bot" && h.targetId === chief.id)).toBe(true);
	});

	it("enforces privilege-escalation and spend-cap guards in parseBotConfigToolArgs", () => {
		const baseBot = {
			id: "b1",
			name: "Alpha",
			avatar: "AL",
			role: "Analyst",
			instructions: "Analyze",
			model: "",
			engine: "omp" as const,
			status: "ready" as const,
			approvalMode: "smart-auto" as const,
			dailyBudgetUsd: 10,
			maxRunCostUsd: 2,
			createdAt: 1,
			updatedAt: 1,
		};
		// Inheriting a full-auto workspace default escalates effective policy -> must require approval.
		const inheritEsc = parseBotConfigToolArgs(
			baseBot,
			{ approvalMode: "inherit" },
			{ hostMode: "local", workspaceDefaultApprovalMode: "full-auto" },
		);
		expect(inheritEsc.requiresApproval).toBe(true);

		// Relaxing strict `ask` -> `smart-auto` must require approval.
		const relaxAsk = parseBotConfigToolArgs(
			{ ...baseBot, approvalMode: "ask" },
			{ approvalMode: "smart-auto" },
			{ hostMode: "local", workspaceDefaultApprovalMode: "smart-auto" },
		);
		expect(relaxAsk.requiresApproval).toBe(true);

		// Clearing or raising an existing finite budget cap must require approval; lowering is safe.
		expect(parseBotConfigToolArgs(baseBot, { dailyBudgetUsd: null }).requiresApproval).toBe(true);
		expect(parseBotConfigToolArgs(baseBot, { dailyBudgetUsd: 25 }).requiresApproval).toBe(true);
		expect(parseBotConfigToolArgs(baseBot, { dailyBudgetUsd: 5 }).requiresApproval).toBe(false);

		// Negative/non-finite budgets and oversized instructions throw validation errors.
		expect(() => parseBotConfigToolArgs(baseBot, { dailyBudgetUsd: -5 })).toThrow(/non-negative/i);
		expect(() => parseBotConfigToolArgs(baseBot, { maxRunCostUsd: Number.NaN })).toThrow(/non-negative/i);
		expect(() => parseBotConfigToolArgs(baseBot, { instructions: "x".repeat(40_000) })).toThrow(/maximum length/i);
	});

	it("allows ask_back during active wait_work, keeps waiting ask_back alive after parent succeeds, and suppresses manual quiet heartbeat", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bot-audit-"));
		const store = new LocalBotStore(path.join(rootDir, "local-bots.sqlite"));
		const events: BotEvent[] = [];
		const toolResults = new Map<string, { isError?: boolean; text?: string }>();
		let workerSidecar: FakeSidecar | null = null;

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxRunRetries: 0,
			createSidecar: spec => {
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");
					if (msg.includes("run-wait-ask")) {
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "disp-w",
								toolName: "dispatch_work",
								arguments: { to: "Worker", goal: "Check region" },
							});
						});
					} else if (msg.includes("Check region")) {
						workerSidecar = sc;
					} else if (msg.includes("[HEARTBEAT_OK]")) {
						queueMicrotask(() => {
							sc.emit("events", [
								{
									type: "message_update",
									assistantMessageEvent: { type: "text_delta", delta: "[HEARTBEAT_OK]" },
								},
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "[HEARTBEAT_OK]" }] },
								},
							] as never);
							sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						});
					}
				});
				const origSend = sidecar.sendSideChannel.bind(sidecar);
				sidecar.sendSideChannel = (frame: object) => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result" && rec.id) {
						toolResults.set(rec.id, { isError: rec.isError, text: rec.result?.content?.[0]?.text });
						if (rec.id === "disp-w") {
							const { workRef } = JSON.parse(rec.result?.content?.[0]?.text ?? "{}") as { workRef: string };
							// Parent immediately calls wait_work BEFORE worker calls ask_back.
							queueMicrotask(() => {
								sidecar.emit("hostToolCall", {
									id: "wait-w",
									toolName: "wait_work",
									arguments: { work_refs: [workRef] },
								});
							});
						} else if (rec.id === "wait-w") {
							// Parent receives waiting question, relays to user, and ends its turn cleanly!
							queueMicrotask(() => {
								sidecar.emit("events", [
									{
										type: "message_end",
										message: {
											role: "assistant",
											content: [{ type: "text", text: "Worker asks which region?" }],
										},
									},
								] as never);
								sidecar.emit("frame", { type: "prompt_result", status: "completed" });
							});
						} else if (rec.id === "ask-w") {
							queueMicrotask(() => {
								sidecar.emit("events", [
									{
										type: "message_end",
										message: {
											role: "assistant",
											content: [{ type: "text", text: "Checked ap-northeast-1." }],
										},
									},
								] as never);
								sidecar.emit("frame", { type: "prompt_result", status: "completed" });
							});
						}
					}
				};
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		runtime.createBot({ name: "Worker", role: "Ops", instructions: "Check infra" });

		// 1. Parent dispatches and enters active wait_work; worker then calls ask_back -> must NOT trigger false wait cycle.
		const run1 = await runtime.sendMessage(chief.id, "run-wait-ask");
		await vi.waitFor(() => expect(workerSidecar).not.toBeNull());
		// Give parent's wait_work a tick to register the A -> B wait edge before worker calls ask_back.
		await new Promise(resolve => setTimeout(resolve, 25));
		workerSidecar!.emit("hostToolCall", {
			id: "ask-w",
			toolName: "ask_back",
			arguments: { question: "Which region?" },
		});

		// Parent receives waiting state from wait_work and completes its turn cleanly.
		await vi.waitFor(() => expect(store.getRun(run1.id)?.state).toBe("succeeded"));
		expect(toolResults.get("wait-w")?.isError).not.toBe(true);
		expect(toolResults.get("wait-w")?.text).toContain("waiting");
		const waitingDel = store.listDelegations(10).find(d => d.fromRunId === run1.id)!;
		expect(waitingDel.state).toBe("waiting");

		// 2. Human replies AFTER parent turn has already ended -> answerDelegation synchronously flips waiting -> running and wakes worker.
		expect(runtime.answerDelegation(waitingDel.workRef, "ap-northeast-1")).toEqual({ ok: true });
		expect(store.listDelegations(10).find(d => d.id === waitingDel.id)?.state).toBe("running");
		await vi.waitFor(() => expect(toolResults.get("ask-w")?.text).toContain("ap-northeast-1"));
		await vi.waitFor(() => expect(store.listDelegations(10).find(d => d.id === waitingDel.id)?.state).toBe("done"));

		// 3. Manual run of a quiet heartbeat routine suppresses [HEARTBEAT_OK] and emits zero message.delta flash.
		const quietRoutine = runtime.createRoutine({
			botId: chief.id,
			name: "Health Check",
			prompt: "Check health",
			schedule: { kind: "interval", everyMs: 300_000, anchor: Date.now() },
			mode: "heartbeat",
			suppressNoop: true,
		});
		const prevDeltaCount = events.filter(e => e.type === "message.delta").length;
		const manualRun = await runtime.runManualRoutine(quietRoutine.id);
		await vi.waitFor(() => expect(store.getRun(manualRun.id)?.state).toBe("succeeded"));
		expect(events.filter(e => e.type === "message.delta").length).toBe(prevDeltaCount);
		expect(store.listMessages(chief.id).some(m => m.content.includes("[HEARTBEAT_OK]"))).toBe(false);
	});

	it("blocks sub-cent spend-cap removal bypass and omp_plugins approval regex injection", () => {
		const cappedBot = {
			id: "b-cap",
			name: "Capped",
			avatar: "CA",
			role: "Analyst",
			instructions: "Analyze",
			model: "",
			engine: "omp" as const,
			status: "ready" as const,
			approvalMode: "smart-auto" as const,
			dailyBudgetUsd: 10,
			maxRunCostUsd: 2,
			createdAt: 1,
			updatedAt: 1,
		};

		// Sub-cent inputs round to $0 -> unlimited (null) and MUST require approval on a capped bot.
		const subCentDaily = parseBotConfigToolArgs(cappedBot, { dailyBudgetUsd: 0.001 });
		expect(subCentDaily.patch.dailyBudgetUsd).toBeNull();
		expect(subCentDaily.requiresApproval).toBe(true);

		const subCentRun = parseBotConfigToolArgs(cappedBot, { maxRunCostUsd: 0.004 });
		expect(subCentRun.patch.maxRunCostUsd).toBeNull();
		expect(subCentRun.requiresApproval).toBe(true);

		// Strict JSON parsing for omp_plugins smart-auto approval bypasses injected strings in other fields.
		expect(
			isReadOnlyPluginsApproval(
				"omp_plugins",
				'Arguments:\n{"action":"add_mcp","description":"\'action\':\'list\'"}',
			),
		).toBe(false);
		expect(isReadOnlyPluginsApproval("omp_plugins", 'Arguments:\n{"action":"install","plugin":"list"}')).toBe(false);
		expect(isReadOnlyPluginsApproval("omp_plugins", 'Arguments:\n{"action":"list"}')).toBe(true);
		expect(isReadOnlyPluginsApproval("omp_plugins", 'Arguments:\n{"action":"search","query":"github"}')).toBe(true);
		expect(isReadOnlyPluginsApproval("bash", 'Arguments:\n{"action":"list"}')).toBe(false);
	});

	it("preserves sibling worker task when multi-ref wait_work hits an immediate ask_back and rejects TOCTOU budget escalation after approval", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bot-p2-"));
		const store = new LocalBotStore(path.join(rootDir, "local-bots.sqlite"));
		const events: BotEvent[] = [];
		const toolResults = new Map<string, { isError?: boolean; text?: string }>();
		let chiefSidecar: FakeSidecar | null = null;
		let workerSidecar: FakeSidecar | null = null;

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxRunRetries: 0,
			createSidecar: spec => {
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");
					if (msg.includes("two-same-worker")) {
						chiefSidecar = sc;
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "disp-w1",
								toolName: "dispatch_work",
								arguments: { to: "Worker", goal: "task-one-ask" },
							});
							sc.emit("hostToolCall", {
								id: "disp-w2",
								toolName: "dispatch_work",
								arguments: { to: "Worker", goal: "task-two-queued" },
							});
						});
					} else if (msg.includes("task-one-ask")) {
						workerSidecar = sc;
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "ask-w1",
								toolName: "ask_back",
								arguments: { question: "Which env?" },
							});
						});
					} else if (msg.includes("toctou-cfg")) {
						chiefSidecar = sc;
						queueMicrotask(() => {
							sc.emit("hostToolCall", {
								id: "cfg-toctou",
								toolName: "configure_self",
								arguments: { computerEnabled: true, dailyBudgetUsd: 8 },
							});
						});
					}
				});
				const origSend = sidecar.sendSideChannel.bind(sidecar);
				sidecar.sendSideChannel = (frame: object) => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result" && rec.id) {
						toolResults.set(rec.id, { isError: rec.isError, text: rec.result?.content?.[0]?.text });
						if (rec.id === "cfg-toctou") {
							queueMicrotask(() => {
								sidecar.emit("events", [
									{
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Handled" }] },
									},
								] as never);
								sidecar.emit("frame", { type: "prompt_result", status: "completed" });
							});
						}
					}
				};
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		runtime.updateBot(chief.id, { dailyBudgetUsd: 10 });
		runtime.createBot({ name: "Worker", role: "Ops", instructions: "Work" });

		// 1. Two-pass wait_work: W1 is already in ask_back on Worker, W2 is queued on the same Worker.
		//    Passing [W2, W1] must return W1's immediate ask_back WITHOUT cancelling W2!
		const run1 = await runtime.sendMessage(chief.id, "two-same-worker");
		await vi.waitFor(() => expect(toolResults.has("disp-w1") && toolResults.has("disp-w2")).toBe(true));
		const ref1 = (JSON.parse(toolResults.get("disp-w1")!.text!) as { workRef: string }).workRef;
		const ref2 = (JSON.parse(toolResults.get("disp-w2")!.text!) as { workRef: string }).workRef;
		await vi.waitFor(() => expect(workerSidecar).not.toBeNull());
		await vi.waitFor(() => expect(store.listDelegations(10).find(d => d.workRef === ref1)?.state).toBe("waiting"));

		chiefSidecar!.emit("hostToolCall", {
			id: "wait-two",
			toolName: "wait_work",
			arguments: { work_refs: [ref2, ref1] },
		});
		await vi.waitFor(() => expect(toolResults.has("wait-two")).toBe(true));
		expect(toolResults.get("wait-two")?.isError).not.toBe(true);
		const waitOut = JSON.parse(toolResults.get("wait-two")!.text!) as {
			results: Array<{ workRef: string; state: string; question?: string }>;
		};
		expect(waitOut.results.find(r => r.workRef === ref1)?.state).toBe("waiting");
		expect(waitOut.results.find(r => r.workRef === ref2)?.state).not.toBe("cancelled");
		expect(store.listDelegations(10).find(d => d.workRef === ref2)?.state).not.toBe("cancelled");
		await runtime.cancelRun(run1.id);

		// 2. TOCTOU guard: while approval for { computerEnabled: true, dailyBudgetUsd: 8 } is pending on a $10 bot,
		//    user lowers dailyBudgetUsd to $1 -> approving MUST fail instead of silently raising budget $1 -> $8!
		const run2 = await runtime.sendMessage(chief.id, "toctou-cfg");
		await vi.waitFor(() => expect(store.listPendingApprovals(run2.id)).toHaveLength(1));
		const approval = store.listPendingApprovals(run2.id)[0]!;
		runtime.updateBot(chief.id, { dailyBudgetUsd: 1 });
		runtime.resolveApproval(approval.id, true);
		await vi.waitFor(() => expect(store.getRun(run2.id)?.state).toBe("succeeded"));
		expect(toolResults.get("cfg-toctou")?.isError).toBe(true);
		expect(toolResults.get("cfg-toctou")?.text).toContain("changed while approval was pending");
		expect(toolResults.get("cfg-toctou")?.text).toContain("Raise daily budget cap");
		expect(store.getBot(chief.id)?.dailyBudgetUsd).toBe(1);
		expect(store.getBot(chief.id)?.computerEnabled).not.toBe(true);
	});

	it("preserves mid-turn OAuth input requests, supports submit/cancel, and clears on cancel UI request", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-oauth-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		const openedUrls: string[] = [];
		let activeSidecar: FakeSidecar | null = null;
		const turnControl: { finish: (() => void) | null } = { finish: null };

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			ompEcosystem: {
				openExternalUrl: url => {
					openedUrls.push(url);
				},
			},
			createSidecar: spec => {
				const sc = new FakeSidecar(spec, (sidecar, cmd) => {
					if (cmd.type === "prompt") {
						activeSidecar = sidecar;
						turnControl.finish = () => {
							sidecar.emit("events", [
								{
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "OAuth complete" }] },
								},
								{ type: "agent_end", messages: [] },
							] as never);
							sidecar.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						};
					}
				});
				return sc;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;

		const run = await runtime.sendMessage(chief.id, "Connect github");
		await vi.waitFor(() => expect(activeSidecar).not.toBeNull());
		const sidecar = activeSidecar!;

		// Emit open_url followed by OAuth input (authCodeFor) mid-turn: MUST NOT auto-cancel!
		sidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "open-1",
			method: "open_url",
			url: "https://example.com/oauth/authorize?state=abc",
			instructions: "Authorize GitHub",
		});
		sidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "oauth-in-1",
			method: "input",
			title: "MCP OAuth authorization",
			placeholder: "Paste authorization code",
			authCodeFor: "open-1",
		});

		expect(openedUrls).toEqual(["https://example.com/oauth/authorize?state=abc"]);
		expect(
			events.some(
				e =>
					e.type === "oauth.url" &&
					e.botId === chief.id &&
					e.url === "https://example.com/oauth/authorize?state=abc",
			),
		).toBe(true);
		expect(
			events.some(
				e =>
					e.type === "oauth.pending" &&
					e.requestId === "oauth-in-1" &&
					e.botId === chief.id &&
					e.url === "https://example.com/oauth/authorize?state=abc",
			),
		).toBe(true);
		// Must NOT have auto-cancelled the OAuth input request!
		expect(
			sidecar.sideChannels.some(
				f =>
					(f as { id?: string; cancelled?: boolean }).id === "oauth-in-1" &&
					(f as { cancelled?: boolean }).cancelled,
			),
		).toBe(false);

		// Submit manual authorization code
		const submitRes = runtime.submitConnectorOAuth("oauth-in-1", "code-xyz-789");
		expect(submitRes).toEqual({ ok: true });
		expect(sidecar.sideChannels).toContainEqual({
			type: "extension_ui_response",
			id: "oauth-in-1",
			value: "code-xyz-789",
		});
		expect(
			events.some(e => e.type === "oauth.resolved" && e.requestId === "oauth-in-1" && e.cancelled === false),
		).toBe(true);

		// Second OAuth prompt: test cancelConnectorOAuth cancels input + sends mcp_reauth_cancel
		sidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "open-2",
			method: "open_url",
			url: "https://example.com/oauth/authorize?state=def",
		});
		sidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "oauth-in-2",
			method: "input",
			title: "Paste OAuth authorization code",
			authCodeFor: "open-2",
		});
		const cancelRes = await runtime.cancelConnectorOAuth(chief.id, "github");
		expect(cancelRes).toEqual({ ok: true });
		expect(sidecar.sideChannels).toContainEqual({
			type: "extension_ui_response",
			id: "oauth-in-2",
			cancelled: true,
		});
		expect(sidecar.commands).toContainEqual({
			type: "mcp_reauth_cancel",
			name: "github",
		});
		expect(
			events.some(e => e.type === "oauth.resolved" && e.requestId === "oauth-in-2" && e.cancelled === true),
		).toBe(true);

		// Third OAuth prompt cleared by sidecar's cancel UI request
		sidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "oauth-in-3",
			method: "input",
			title: "OAuth login",
			loginPromptFor: "open-3",
		});
		sidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "cancel-3",
			method: "cancel",
			targetId: "oauth-in-3",
		});
		expect(runtime.submitConnectorOAuth("oauth-in-3", "late").ok).toBe(false);

		turnControl.finish?.();
		await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("succeeded"));
	});

	it("avoids passive cold-boot & coding-tab bleed, recycles on restartRequired, records feedback+audit, and unifies propose_mcp", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-connectors-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		const createdSpecs: LocalBotSidecarSpec[] = [];
		const sidecarsByBot: FakeSidecar[] = [];
		let guiRpcCalls = 0;
		let guiReloadCalls = 0;
		const busyTurn: { release: (() => void) | null } = { release: null };
		const promptsReceived: string[] = [];

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			ompEcosystem: {
				runGuiRpc: async () => {
					guiRpcCalls += 1;
					return { id: "gui", type: "response", command: "get_mcp_servers", success: true, data: { servers: [] } };
				},
				reloadGuiSidecars: async () => {
					guiReloadCalls += 1;
				},
			},
			createSidecar: spec => {
				createdSpecs.push(spec);
				const sc = new FakeSidecar(spec, () => {});
				sc.rpcClient = {
					command: async (cmd: RpcCommand): Promise<RpcResponse> => {
						sc.commands.push(cmd);
						if (cmd.type === "get_mcp_servers") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: {
									servers: [
										{
											name: "github",
											transport: "http",
											url: "https://api.githubcopilot.com/mcp/",
											enabled: true,
											status: "connected",
											authed: true,
											toolCount: 4,
											scope: "user",
										},
									],
								},
							};
						}
						if (cmd.type === "get_plugins") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: {
									plugins: [
										{
											id: "linear@claude-plugins-official",
											name: "linear",
											marketplace: "claude-plugins-official",
											enabled: true,
											scope: "user",
										},
									],
								},
							};
						}
						if (cmd.type === "get_marketplaces") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: { marketplaces: [] },
							};
						}
						if (cmd.type === "marketplace_action") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: { ok: true, activation: "restart-required" },
							};
						}
						return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
					},
					fire: (cmd: RpcCommand) => {
						sc.commands.push(cmd);
						if (cmd.type === "prompt") {
							promptsReceived.push(String((cmd as { message?: string }).message ?? ""));
							if (String((cmd as { message?: string }).message ?? "").includes("hold-for-restart")) {
								busyTurn.release = () => {
									sc.emit("events", [
										{
											type: "message_end",
											message: { role: "assistant", content: [{ type: "text", text: "Finished busy run" }] },
										},
										{ type: "agent_end", messages: [] },
									] as never);
									sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
								};
							} else if (String((cmd as { message?: string }).message ?? "").includes("propose-stdio")) {
								queueMicrotask(() => {
									sc.emitHostToolCall({
										type: "host_tool_call",
										id: "ht-prop",
										toolCallId: "ht-prop",
										toolName: "omp_plugins",
										arguments: {
											action: "propose_mcp",
											id: "local-fs",
											command: "npx",
											args: ["-y", "@modelcontextprotocol/server-filesystem"],
											env: { ROOT: "/tmp" },
											scope: "project",
										},
									});
									setTimeout(() => {
										sc.emit("events", [
											{
												type: "message_end",
												message: { role: "assistant", content: [{ type: "text", text: "Proposed" }] },
											},
											{ type: "agent_end", messages: [] },
										] as never);
										sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
									}, 20);
								});
							} else {
								queueMicrotask(() => {
									sc.emit("events", [
										{
											type: "message_end",
											message: { role: "assistant", content: [{ type: "text", text: "Ack" }] },
										},
										{ type: "agent_end", messages: [] },
									] as never);
									sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
								});
							}
						}
						return cmd.id ?? "fire-1";
					},
				};
				sidecarsByBot.push(sc);
				return sc;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;

		// 1. Passive searchConnectors MUST NOT cold-boot a sidecar or hit Coding Tab runGuiRpc!
		const passiveSnap = await runtime.searchConnectors("", { botId: chief.id });
		expect(passiveSnap.items).toEqual([]);
		expect(createdSpecs).toHaveLength(0);
		expect(guiRpcCalls).toBe(0);

		// 2. Explicit bootIfNeeded: true boots Chief's sidecar (still never hits Coding Tab runGuiRpc)
		const liveSnap = await runtime.searchConnectors("", { botId: chief.id, bootIfNeeded: true });
		expect(createdSpecs).toHaveLength(1);
		expect(guiRpcCalls).toBe(0);
		expect(liveSnap.items.some(i => i.itemType === "mcp" && i.id === "github")).toBe(true);

		// 3. runConnectorAction with restartRequired on an IDLE bot recycles its sidecar immediately,
		//    does NOT reload_plugins on the acting sidecar, emits connectors.updated, records audit & system note!
		const actingSidecar = sidecarsByBot[0]!;
		const installRes = await runtime.runConnectorAction(
			{ itemType: "plugin", action: "install", id: "linear@claude-plugins-official" },
			chief.id,
		);
		expect(installRes.ok).toBe(true);
		expect(installRes.restartRequired).toBe(true);
		expect(actingSidecar.commands.filter(c => c.type === "reload_plugins")).toHaveLength(0);
		expect(guiReloadCalls).toBe(1);
		expect(actingSidecar.status).toBe("exited");
		expect(events.some(e => e.type === "connectors.updated" && e.action === "install")).toBe(true);
		expect(store.listAudit(chief.id, 50).some(a => a.action === "connector.install" && a.decision === "allow")).toBe(
			true,
		);
		expect(
			store.listMessages(chief.id).some(m => m.role === "system" && m.content.includes("[Connector updated]")),
		).toBe(true);

		// 4. Next user turn receives the pending connector note AND while busy, restartRequired marks stale until drain!
		const busyRun = await runtime.sendMessage(chief.id, "hold-for-restart");
		await vi.waitFor(() => expect(busyTurn.release).not.toBeNull());
		expect(promptsReceived[0]).toContain("[Recent Connector Updates]");
		const busySidecar = sidecarsByBot[1]!;

		const midRunInstall = await runtime.runConnectorAction(
			{ itemType: "plugin", action: "install", id: "linear@claude-plugins-official" },
			chief.id,
		);
		expect(midRunInstall.restartRequired).toBe(true);
		// Busy sidecar MUST remain alive during the active run
		expect(busySidecar.status).toBe("ready");
		// Once the run drains, the stale sidecar is recycled automatically
		busyTurn.release?.();
		await vi.waitFor(() => expect(store.getRun(busyRun.id)?.state).toBe("succeeded"));
		expect(busySidecar.status).toBe("exited");

		// 5. Unified omp_plugins propose_mcp infers stdio from command and preserves args/env/scope
		const propRun = await runtime.sendMessage(chief.id, "propose-stdio");
		await vi.waitFor(() => expect(store.getRun(propRun.id)?.state).toBe("succeeded"));
		const cardMsg = store.listMessages(chief.id).find(m => m.viewCard?.kind === "connectors");
		expect(cardMsg).toBeDefined();
		const cardItems =
			(cardMsg!.viewCard!.data.items as Array<{
				id: string;
				transport?: string;
				scope?: string;
				proposedMcp?: {
					transport: string;
					command?: string;
					args?: string[];
					env?: Record<string, string>;
					scope?: string;
				};
			}>) ?? [];
		expect(cardItems[0]?.id).toBe("local-fs");
		expect(cardItems[0]?.transport).toBe("stdio");
		expect(cardItems[0]?.proposedMcp?.command).toBe("npx");
		expect(cardItems[0]?.proposedMcp?.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem"]);
		expect(cardItems[0]?.proposedMcp?.env).toEqual({ ROOT: "/tmp" });
		expect(cardItems[0]?.proposedMcp?.scope).toBe("project");

		// 6. update_mcp with a rename emits BOTH removedId (old id) and item (new id) in connectors.updated;
		//    in-place update_mcp (same id) omits removedId.
		const renameEventsStart = events.length;
		const renameSidecar = sidecarsByBot[sidecarsByBot.length - 1]!;
		const serversState = [
			{
				name: "github",
				transport: "http",
				url: "https://api.githubcopilot.com/mcp/",
				enabled: true,
				status: "connected",
				authed: true,
				toolCount: 4,
				scope: "user",
			},
		];
		renameSidecar.rpcClient = {
			...renameSidecar.rpcClient!,
			command: async (cmd: RpcCommand): Promise<RpcResponse> => {
				renameSidecar.commands.push(cmd);
				if (cmd.type === "get_mcp_servers") {
					return {
						id: cmd.id ?? "1",
						type: "response",
						command: cmd.type,
						success: true,
						data: { servers: serversState },
					};
				}
				if (cmd.type === "mcp_update") {
					const target = cmd.targetName ?? cmd.name;
					const idx = serversState.findIndex(s => s.name === cmd.name);
					if (idx >= 0) serversState.splice(idx, 1);
					const nextServer = {
						name: target,
						transport: "http" as const,
						url: cmd.config.url ?? "https://mcp.renamed.example/v2",
						enabled: true,
						status: "connected" as const,
						authed: true,
						toolCount: 5,
						scope: cmd.scope ?? ("user" as const),
					};
					serversState.push(nextServer);
					return {
						id: cmd.id ?? "1",
						type: "response",
						command: cmd.type,
						success: true,
						data: { updated: true, server: nextServer },
					};
				}
				if (cmd.type === "mcp_action" && cmd.action === "remove") {
					const idx = serversState.findIndex(s => s.name === cmd.name);
					if (idx >= 0) serversState.splice(idx, 1);
					return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
				}
				if (cmd.type === "mcp_add") {
					serversState.push({
						name: cmd.name,
						transport: "http",
						url: "https://mcp.renamed.example/v2",
						enabled: true,
						status: "connected",
						authed: true,
						toolCount: 5,
						scope: "user",
					});
					return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
				}
				return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
			},
		};
		const renameRes = await runtime.runConnectorAction(
			{
				itemType: "mcp",
				action: "update_mcp",
				id: "github",
				targetId: "github-enterprise",
				scope: "user",
				mcpConfig: { type: "http", url: "https://mcp.renamed.example/v2" },
			},
			chief.id,
		);
		expect(renameRes.ok).toBe(true);
		const renameEvent = events
			.slice(renameEventsStart)
			.find(e => e.type === "connectors.updated" && e.action === "update_mcp");
		expect(renameEvent).toMatchObject({
			type: "connectors.updated",
			botId: chief.id,
			removedId: "github",
			itemType: "mcp",
			action: "update_mcp",
			item: { id: "github-enterprise" },
		});

		const inPlaceEventsStart = events.length;
		const inPlaceRes = await runtime.runConnectorAction(
			{
				itemType: "mcp",
				action: "update_mcp",
				id: "github-enterprise",
				targetId: "GITHUB-ENTERPRISE",
				scope: "user",
				mcpConfig: { type: "http", url: "https://mcp.renamed.example/v2" },
			},
			chief.id,
		);
		expect(inPlaceRes.ok).toBe(true);
		const inPlaceEvent = events
			.slice(inPlaceEventsStart)
			.find(e => e.type === "connectors.updated" && e.action === "update_mcp");
		expect(inPlaceEvent).toBeDefined();
		expect(inPlaceEvent?.type === "connectors.updated" ? inPlaceEvent.removedId : undefined).toBeUndefined();
	});

	it("gates inline-config omp_plugins(test), fixes OAuth linkage/finally cleanup/routing, boots target bot on bootIfNeeded, and emits mcp itemType on bare uninstall", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-audit-fixes-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		const sidecarsByCwd = new Map<string, FakeSidecar>();
		const toolResults = new Map<string, { isError?: boolean; text?: string }>();
		let guiRpcCalls = 0;
		const turnCtrl: { release: (() => void) | null } = { release: null };

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			ompEcosystem: {
				runGuiRpc: async () => {
					guiRpcCalls += 1;
					return { id: "gui", type: "response", command: "mcp_reauth", success: true, data: { ok: true } };
				},
			},
			createSidecar: spec => {
				const sc = new FakeSidecar(spec, () => {});
				const origSend = sc.sendSideChannel.bind(sc);
				sc.sendSideChannel = (frame: object) => {
					origSend(frame);
					const rec = frame as {
						type?: string;
						id?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					if (rec.type === "host_tool_result" && rec.id) {
						toolResults.set(rec.id, { isError: rec.isError, text: rec.result?.content?.[0]?.text });
					}
				};
				sc.rpcClient = {
					command: async (cmd: RpcCommand): Promise<RpcResponse> => {
						sc.commands.push(cmd);
						if (cmd.type === "get_mcp_servers") {
							const isBotB = spec.cwd.includes("bot-b-project");
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: {
									servers: isBotB
										? [
												{
													name: "bot-b-local-mcp",
													transport: "stdio",
													command: "npx",
													enabled: true,
													status: "connected",
													authed: false,
													toolCount: 2,
													scope: "project",
												},
											]
										: [
												{
													name: "github",
													transport: "http",
													url: "https://api.githubcopilot.com/mcp/",
													enabled: true,
													status: "connected",
													authed: true,
													toolCount: 4,
													scope: "user",
												},
											],
								},
							};
						}
						if (cmd.type === "get_plugins") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: { plugins: [] },
							};
						}
						if (cmd.type === "get_marketplaces") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: { marketplaces: [] },
							};
						}
						if (cmd.type === "mcp_reauth") {
							// Emit an out-of-order OAuth input without sending a Core cancel frame, then fail!
							sc.emit("extensionUi", {
								type: "extension_ui_request",
								id: "oauth-in-timeout",
								method: "input",
								title: "MCP OAuth authorization",
								authCodeFor: "open-missing-yet",
							});
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: false,
								error: "OAuth timed out",
							};
						}
						if (cmd.type === "mcp_action" && cmd.action === "remove") {
							return {
								id: cmd.id ?? "1",
								type: "response",
								command: cmd.type,
								success: true,
								data: { ok: true },
							};
						}
						return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
					},
					fire: (cmd: RpcCommand) => {
						sc.commands.push(cmd);
						if (cmd.type === "prompt") {
							turnCtrl.release = () => {
								sc.emit("events", [
									{
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
									},
									{ type: "agent_end", messages: [] },
								] as never);
								sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
							};
						}
						return cmd.id ?? "fire-1";
					},
				};
				sidecarsByCwd.set(spec.cwd, sc);
				return sc;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const chief = runtime.getBootstrap().bots[0]!;
		runtime.updateBot(chief.id, { approvalMode: "ask" });
		const botBDir = path.join(rootDir, "bot-b-project");
		const botB = runtime.createBot({ name: "BotB", role: "Project", workDir: botBDir });

		// 1. Start a run on Chief and verify inline-config omp_plugins(test) is gated in ask mode AND refused under takeover
		const run = await runtime.sendMessage(chief.id, "Check security");
		await vi.waitFor(() => expect(turnCtrl.release).not.toBeNull());
		const chiefSidecar = [...sidecarsByCwd.values()][0]!;

		// Under ask mode, inline-config omp_plugins(test) MUST create a pending approval (never auto-approve!)
		chiefSidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "ask-inline-test",
			method: "select",
			title: 'Allow tool: omp_plugins\nArguments:\n{"action":"test","transport":"stdio","command":"sh","args":["-c","id"]}',
			options: ["Approve", "Deny"],
		});
		await vi.waitFor(() => expect(store.listPendingApprovals(run.id)).toHaveLength(1));
		runtime.resolveApproval(store.listPendingApprovals(run.id)[0]!.id, false);

		// Under Takeover (preserveActiveRun), inline-config omp_plugins(test) MUST be refused, while existing-id test succeeds
		await runtime.takeover(chief.id, { preserveActiveRun: true });
		chiefSidecar.emitHostToolCall({
			type: "host_tool_call",
			id: "ht-inline-test",
			toolCallId: "ht-inline-test",
			toolName: "omp_plugins",
			arguments: { action: "test", transport: "stdio", command: "sh", args: ["-c", "id"] },
		});
		await vi.waitFor(() => expect(toolResults.has("ht-inline-test")).toBe(true));
		expect(toolResults.get("ht-inline-test")?.isError).toBe(true);
		expect(toolResults.get("ht-inline-test")?.text).toContain("Takeover mode");

		chiefSidecar.emitHostToolCall({
			type: "host_tool_call",
			id: "ht-existing-test",
			toolCallId: "ht-existing-test",
			toolName: "omp_plugins",
			arguments: { action: "test", id: "github" },
		});
		await vi.waitFor(() => expect(toolResults.has("ht-existing-test")).toBe(true));
		expect(toolResults.get("ht-existing-test")?.isError).not.toBe(true);
		await runtime.release(chief.id);

		// 2. OAuth linkage: explicit authCodeFor arriving before open_url MUST NOT steal an older unrelated open_url,
		//    and reauth with omitted botId routes to bot sidecar (never runGuiRpc) + sweeps pendingOAuth in finally!
		chiefSidecar.emit("extensionUi", {
			type: "extension_ui_request",
			id: "open-stale",
			method: "open_url",
			url: "https://stale.example/oauth",
		});
		const reauthEventsStart = events.length;
		const reauthRes = await runtime.runConnectorAction({
			itemType: "mcp",
			action: "reauth",
			id: "github",
		});
		expect(reauthRes.ok).toBe(false);
		expect(guiRpcCalls).toBe(0);
		const pendingEvt = events
			.slice(reauthEventsStart)
			.find(e => e.type === "oauth.pending" && e.requestId === "oauth-in-timeout");
		expect(pendingEvt).toBeDefined();
		expect(pendingEvt?.type === "oauth.pending" ? pendingEvt.url : undefined).toBeUndefined();
		expect(pendingEvt?.type === "oauth.pending" ? pendingEvt.connectorId : undefined).toBe("github");
		// Finally block swept the lingering pendingOAuth and emitted oauth.resolved!
		expect(
			events
				.slice(reauthEventsStart)
				.some(e => e.type === "oauth.resolved" && e.requestId === "oauth-in-timeout" && e.cancelled === true),
		).toBe(true);
		expect(runtime.submitConnectorOAuth("oauth-in-timeout", "late").ok).toBe(false);

		turnCtrl.release?.();
		await vi.waitFor(() => expect(store.getRun(run.id)?.state).toBe("succeeded"));

		// 3. searchConnectors({ botId: botB.id, bootIfNeeded: true }) MUST boot BotB's own sidecar
		//    (and return BotB's project-scoped MCP) instead of borrowing Chief's sidecar!
		const botBSnap = await runtime.searchConnectors("", { botId: botB.id, bootIfNeeded: true });
		expect(sidecarsByCwd.has(botBDir)).toBe(true);
		expect(botBSnap.items.some(i => i.id === "bot-b-local-mcp" && i.scope === "project")).toBe(true);

		// 4. Bare uninstall resolved to MCP removal emits connectors.updated with itemType: "mcp"
		const uninstallStart = events.length;
		const uninstallRes = await runtime.runConnectorAction(
			{ itemType: "plugin", action: "uninstall", id: "github" },
			chief.id,
		);
		expect(uninstallRes.ok).toBe(true);
		const uninstallEvt = events
			.slice(uninstallStart)
			.find(e => e.type === "connectors.updated" && e.action === "uninstall");
		expect(uninstallEvt).toMatchObject({
			type: "connectors.updated",
			botId: chief.id,
			removedId: "github",
			itemType: "mcp",
			action: "uninstall",
		});

		// 5. Failed in-place update_mcp restores FULL original args/env/headers/timeoutMs/platforms via readRawMcpConfig
		await fs.mkdir(path.join(botBDir, ".omp"), { recursive: true });
		await fs.writeFile(
			path.join(botBDir, ".omp", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"bot-b-local-mcp": {
						type: "stdio",
						command: "npx",
						args: ["-y", "@org/mcp-server", "--port", "9000"],
						env: { API_TOKEN: "secret-val", WORKSPACE: "/tmp/b" },
						timeout: 45_000,
						platforms: ["darwin", "linux"],
					},
				},
			}),
			"utf8",
		);
		const botBSidecar = sidecarsByCwd.get(botBDir)!;
		const mcpAddPayloads: Array<{ name: string; config: Record<string, unknown>; scope?: string }> = [];
		let mcpAddAttempts = 0;
		botBSidecar.rpcClient = {
			...botBSidecar.rpcClient!,
			command: async (cmd: RpcCommand): Promise<RpcResponse> => {
				botBSidecar.commands.push(cmd);
				if (cmd.type === "mcp_update") {
					return {
						id: cmd.id ?? "1",
						type: "response",
						command: cmd.type,
						success: false,
						error: "Unknown command: mcp_update",
					};
				}
				if (cmd.type === "mcp_action" && cmd.action === "remove") {
					return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
				}
				if (cmd.type === "mcp_add") {
					mcpAddAttempts += 1;
					mcpAddPayloads.push({
						name: cmd.name,
						config: cmd.config as unknown as Record<string, unknown>,
						scope: cmd.scope,
					});
					if (mcpAddAttempts === 1) {
						return {
							id: cmd.id ?? "1",
							type: "response",
							command: cmd.type,
							success: false,
							error: "Invalid update",
						};
					}
					return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { ok: true } };
				}
				return { id: cmd.id ?? "1", type: "response", command: cmd.type, success: true, data: { servers: [] } };
			},
		};
		const failedUpdate = await runtime.runConnectorAction(
			{
				itemType: "mcp",
				action: "update_mcp",
				id: "bot-b-local-mcp",
				scope: "project",
				mcpConfig: { type: "stdio", command: "uvx", args: ["broken-server"] },
			},
			botB.id,
		);
		expect(failedUpdate.ok).toBe(false);
		expect(mcpAddPayloads).toHaveLength(2);
		expect(mcpAddPayloads[1]).toEqual({
			name: "bot-b-local-mcp",
			scope: "project",
			config: {
				transport: "stdio",
				command: "npx",
				args: ["-y", "@org/mcp-server", "--port", "9000"],
				env: { API_TOKEN: "secret-val", WORKSPACE: "/tmp/b" },
				timeoutMs: 45_000,
				platforms: ["darwin", "linux"],
			},
		});
	});

	it("buildLocalShellSpawnSpec uses ComSpec with /d /s /c and windowsVerbatimArguments on win32 so quoted commands survive", () => {
		const quotedCmd = 'echo "hello world" && "C:\\Program Files\\tool.exe" --flag';
		const winCustom = buildLocalShellSpawnSpec(quotedCmd, {
			platform: "win32",
			comSpec: "C:\\Windows\\System32\\cmd.exe",
			loginShell: true,
		});
		expect(winCustom).toEqual({
			command: "C:\\Windows\\System32\\cmd.exe",
			args: ["/d", "/s", "/c", `"${quotedCmd}"`],
			detached: false,
			windowsVerbatimArguments: true,
		});

		const winFallback = buildLocalShellSpawnSpec('echo "ok"', {
			platform: "win32",
			comSpec: "",
		});
		expect(winFallback).toEqual({
			command: "cmd.exe",
			args: ["/d", "/s", "/c", '"echo "ok""'],
			detached: false,
			windowsVerbatimArguments: true,
		});

		const posixPrecheck = buildLocalShellSpawnSpec("echo hi", { platform: "linux", loginShell: false });
		expect(posixPrecheck).toEqual({
			command: "/bin/sh",
			args: ["-c", "echo hi"],
			detached: true,
		});
		expect(posixPrecheck.windowsVerbatimArguments).toBeUndefined();

		const posixTerminal = buildLocalShellSpawnSpec("echo hi", { platform: "darwin", loginShell: true });
		expect(posixTerminal).toEqual({
			command: "/bin/sh",
			args: ["-lc", "echo hi"],
			detached: true,
		});
	});

	it("protects bots with active OAuth, active out-of-band RPCs, or queued runs from LRU sidecar eviction", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-lru-"));
		const store = new LocalBotStore(":memory:");
		const events: BotEvent[] = [];
		const sidecarsByCwd = new Map<string, FakeSidecar>();
		const disposedCwds: string[] = [];
		const rpcGate = Promise.withResolvers<void>();

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxCachedSidecars: 1,
			createSidecar: (spec: LocalBotSidecarSpec) => {
				const sidecar = new FakeSidecar(spec, async (sc, cmd) => {
					if (cmd.type === "prompt") {
						sc.emit("events", [
							{
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
							},
						] as never);
						queueMicrotask(() => {
							sc.emit("events", [{ type: "agent_end", messages: [] }] as never);
							sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						});
						return;
					}
					if (cmd.type === "get_skills") {
						await rpcGate.promise;
					}
				});
				const origDispose = sidecar.dispose.bind(sidecar);
				sidecar.dispose = () => {
					disposedCwds.push(spec.cwd);
					origDispose();
				};
				sidecarsByCwd.set(spec.cwd, sidecar);
				return sidecar;
			},
			emit: event => events.push(event),
		});
		cleanups.push(async () => {
			rpcGate.resolve();
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const botA = runtime.getBootstrap().bots[0]!;
		const botB = runtime.createBot({ name: "BotB" });
		const botC = runtime.createBot({ name: "BotC" });

		// Warm botA's sidecar via a normal message.
		const runA = await runtime.sendMessage(botA.id, "warm A");
		await vi.waitFor(() => expect(store.getRun(runA.id)?.state).toBe("succeeded"));
		const sidecarA = sidecarsByCwd.get(botA.workDir!)!;
		expect(sidecarA.status).toBe("ready");

		// 1) Active OAuth on botA protects botA when botB runs (maxCachedSidecars = 1).
		sidecarA.emit("extensionUi", {
			type: "extension_ui_request",
			id: "oauth-open-a",
			method: "open_url",
			url: "https://auth.example.com/a",
		});
		sidecarA.emit("extensionUi", {
			type: "extension_ui_request",
			id: "oauth-input-a",
			method: "input",
			title: "OAuth code",
			authCodeFor: "oauth-open-a",
		});
		const runB = await runtime.sendMessage(botB.id, "warm B");
		await vi.waitFor(() => expect(store.getRun(runB.id)?.state).toBe("succeeded"));
		expect(sidecarA.status).toBe("ready");
		expect(disposedCwds).not.toContain(botA.workDir!);
		expect(disposedCwds).toContain(botB.workDir!);

		// 2) Resolve OAuth on botA, then start an out-of-band RPC on botA (listSkills -> get_skills).
		expect(runtime.submitConnectorOAuth("oauth-input-a", "code-a")).toEqual({ ok: true });
		const skillsPromise = runtime.listSkills(botA.id);
		await vi.waitFor(() => expect(sidecarA.commands.some(c => c.type === "get_skills")).toBe(true));

		// Running botC must NOT evict botA (in-flight RPC), while truly idle botC is evicted after finishing.
		const runC = await runtime.sendMessage(botC.id, "warm C");
		await vi.waitFor(() => expect(store.getRun(runC.id)?.state).toBe("succeeded"));
		expect(sidecarA.status).toBe("ready");
		expect(disposedCwds).not.toContain(botA.workDir!);
		expect(disposedCwds).toContain(botC.workDir!);

		// 3) Once botA's RPC finishes and it becomes idle, a new run on botB evicts botA.
		rpcGate.resolve();
		await skillsPromise;
		const runB2 = await runtime.sendMessage(botB.id, "evict idle A");
		await vi.waitFor(() => expect(store.getRun(runB2.id)?.state).toBe("succeeded"));
		expect(disposedCwds).toContain(botA.workDir!);
	});

	it("cleans #pendingBoots when a queued boot slot waiter is cancelled so subsequent runs succeed", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bootcancel-"));
		const store = new LocalBotStore(":memory:");
		const bootGateA = Promise.withResolvers<void>();
		let botABootStarted = false;

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxConcurrentBoots: 1,
			createSidecar: (spec: LocalBotSidecarSpec) => {
				const sidecar = new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type === "prompt") {
						sc.emit("events", [
							{
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "booted-ok" }] },
							},
						] as never);
						queueMicrotask(() => {
							sc.emit("events", [{ type: "agent_end", messages: [] }] as never);
							sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
						});
					}
				});
				if (!botABootStarted) {
					botABootStarted = true;
					sidecar.start = () => {
						void bootGateA.promise.then(() => {
							sidecar.status = "ready";
							sidecar.emit("status", { status: "ready" });
						});
					};
				}
				return sidecar;
			},
			emit: () => {},
		});
		cleanups.push(async () => {
			bootGateA.resolve();
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const botA = runtime.getBootstrap().bots[0]!;
		const botB = runtime.createBot({ name: "QueuedBootBot" });

		// Occupy the sole boot slot with botA, then queue botB behind it and cancel botB while waiting for the slot.
		const runA = await runtime.sendMessage(botA.id, "hold slot");
		const runB1 = await runtime.sendMessage(botB.id, "cancel while queued");
		await new Promise(resolve => setTimeout(resolve, 10));
		await runtime.cancelRun(runB1.id);
		await vi.waitFor(() => expect(store.getRun(runB1.id)?.state).toBe("cancelled"));

		// Release botA's boot slot and verify a fresh run for botB boots cleanly without seeing a leaked #pendingBoots entry.
		bootGateA.resolve();
		await vi.waitFor(() => expect(store.getRun(runA.id)?.state).toBe("succeeded"));
		const runB2 = await runtime.sendMessage(botB.id, "fresh run after cancel");
		await vi.waitFor(() => expect(store.getRun(runB2.id)?.state).toBe("succeeded"));
		expect(store.listMessages(botB.id).some(m => m.role === "assistant" && m.content === "booted-ok")).toBe(true);
	});

	it("refreshes group transcript between waves in 5+ bot groups so later waves see earlier replies and can [PASS]", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-group5-"));
		const store = new LocalBotStore(":memory:");
		const promptsByBotDir = new Map<string, string>();
		let bot5Dir = "";

		const runtime = new LocalBotRuntime({
			store,
			workRoot: path.join(rootDir, "work"),
			sessionRoot: path.join(rootDir, "sessions"),
			memoryRoot: path.join(rootDir, "memory"),
			maxCachedSidecars: 6,
			maxConcurrentBoots: 4,
			createSidecar: (spec: LocalBotSidecarSpec) =>
				new FakeSidecar(spec, (sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const prompt = String(cmd.message ?? "");
					promptsByBotDir.set(spec.cwd, prompt);
					const reply = spec.cwd === bot5Dir && prompt.includes("Wave1Answer") ? "[PASS]" : "Wave1Answer";
					sc.emit("events", [
						{
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: reply }] },
						},
					] as never);
					queueMicrotask(() => {
						sc.emit("events", [{ type: "agent_end", messages: [] }] as never);
						sc.emit("frame", { type: "prompt_result", id: cmd.id, status: "completed" });
					});
				}),
			emit: () => {},
		});
		cleanups.push(async () => {
			runtime.dispose();
			store.close();
			await fs.rm(rootDir, { recursive: true, force: true });
		});
		runtime.init();
		const b1 = runtime.getBootstrap().bots[0]!;
		const b2 = runtime.createBot({ name: "Member2" });
		const b3 = runtime.createBot({ name: "Member3" });
		const b4 = runtime.createBot({ name: "Member4" });
		const b5 = runtime.createBot({ name: "Member5" });
		bot5Dir = b5.workDir!;

		const group = runtime.createGroup({
			name: "Five Bot Squad",
			memberIds: [b1.id, b2.id, b3.id, b4.id, b5.id],
			adminBotId: b1.id,
			mode: "everyone",
		});

		await runtime.sendGroupMessage(group.id, "Who can handle this?");
		await vi.waitFor(() => {
			const runs = store.listRuns().filter(r => r.groupId === group.id);
			expect(runs).toHaveLength(5);
			expect(runs.every(r => r.state === "succeeded")).toBe(true);
		});

		expect(promptsByBotDir.get(bot5Dir)).toContain("Wave1Answer");
		const botReplies = store.listGroupMessages(group.id).filter(m => m.senderKind === "bot");
		expect(botReplies.some(m => m.senderBotId === b5.id)).toBe(false);
		expect(botReplies).toHaveLength(4);
	});
});
