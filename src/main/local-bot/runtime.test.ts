import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isReadOnlyPluginsApproval, parseBotConfigToolArgs } from "../../shared/bot-core/team-tools";
import type { BotEvent } from "../../shared/bot-protocol";
import type { HostToolCallRequest, RpcCommand, RpcResponse, SidecarStatus } from "../../shared/rpc-types";
import { LocalBotRuntime, type LocalBotSidecar, type LocalBotSidecarSpec } from "./runtime";
import { LocalBotStore } from "./store";

type SidecarHandler = (sidecar: FakeSidecar, cmd: RpcCommand, spec: LocalBotSidecarSpec) => Promise<void> | void;

class FakeSidecar extends EventEmitter implements LocalBotSidecar {
	status: SidecarStatus = "asleep";
	readonly commands: RpcCommand[] = [];
	readonly sideChannels: object[] = [];
	readonly rpcClient: LocalBotSidecar["rpcClient"];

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
});
