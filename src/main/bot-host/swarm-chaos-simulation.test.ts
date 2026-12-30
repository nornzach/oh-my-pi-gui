import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotActiveCompanionCall, BotDelegation, BotEvent, BotProfile, BotRun } from "../../shared/bot-protocol";
import { BotEventBus, BotRuntime, type BotRuntimeOptions } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { ExecSession, SupervisorClient, SupervisorContainer } from "./supervisor-client";

interface RpcFrame {
	type?: string;
	id?: string;
	message?: string;
	sessionPath?: string;
	isError?: boolean;
	result?: { content?: Array<{ text?: string }> };
	[key: string]: unknown;
}

interface SimExecSession extends ExecSession {
	readonly botId: string;
	readonly sent: RpcFrame[];
	closed: boolean;
	emit(frame: unknown): void;
}

interface ToolResultRecord {
	ok: boolean;
	text: string;
}

type PromptHandler = (ctx: {
	bot: BotProfile;
	promptId: string;
	message: string;
	session: SimExecSession;
	emit: (frame: unknown) => void;
	toolResults: Map<string, ToolResultRecord>;
}) => void;

class SimSupervisor {
	readonly createdContainers: string[] = [];
	readonly deletedContainers: string[] = [];
	readonly startedContainers: string[] = [];
	readonly stoppedContainers: string[] = [];
	readonly aborts: Array<{ botId: string; id: string }> = [];
	readonly sessions: SimExecSession[] = [];
	readonly containerStateByBot = new Map<string, SupervisorContainer["state"]>();
	readonly toolResults = new Map<string, ToolResultRecord>();
	defaultContainerState: SupervisorContainer["state"] = "running";
	onPrompt: PromptHandler | null = null;
	#store: BotStore | null = null;

	attachStore(store: BotStore): void {
		this.#store = store;
	}

	async getContainer(botId: string): Promise<SupervisorContainer> {
		const state = this.containerStateByBot.get(botId) ?? this.defaultContainerState;
		return {
			id: `container-${botId}`,
			name: `omp-bot-${botId.slice(0, 8)}`,
			state,
			ip: state === "running" ? "127.0.0.1" : null,
			profile: "desktop",
		};
	}

	async createContainer(bot: { id: string }): Promise<SupervisorContainer> {
		this.createdContainers.push(bot.id);
		this.containerStateByBot.set(bot.id, "running");
		return await this.getContainer(bot.id);
	}

	async startContainer(botId: string): Promise<SupervisorContainer> {
		this.startedContainers.push(botId);
		this.containerStateByBot.set(botId, "running");
		return await this.getContainer(botId);
	}

	async stopContainer(botId: string): Promise<SupervisorContainer> {
		this.stoppedContainers.push(botId);
		this.containerStateByBot.set(botId, "stopped");
		return await this.getContainer(botId);
	}

	async restartContainer(botId: string): Promise<SupervisorContainer> {
		this.containerStateByBot.set(botId, "running");
		return await this.getContainer(botId);
	}

	async deleteContainer(botId: string): Promise<void> {
		this.deletedContainers.push(botId);
		this.containerStateByBot.set(botId, "missing");
	}

	async command(
		_botId: string,
		_args: string[],
		_stdin?: string,
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		return { stdout: "", stderr: "", exitCode: 0 };
	}

	async readFile(_botId: string, _filePath: string): Promise<Uint8Array> {
		return new TextEncoder().encode("");
	}

	async writeFile(_botId: string, _filePath: string, _content: Uint8Array): Promise<void> {}

	async connectExec(
		targetBot: { id: string },
		_routineToken: string,
		onFrame: (frame: unknown) => void,
		onClose: () => void,
	): Promise<ExecSession> {
		let sessionSeq = 1;
		let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s${sessionSeq}.jsonl`;
		const session: SimExecSession = {
			botId: targetBot.id,
			sent: [],
			closed: false,
			emit: frame => onFrame(frame),
			send: (rawFrame: object) => {
				const rec = rawFrame as RpcFrame;
				session.sent.push(rec);
				const id = typeof rec.id === "string" ? rec.id : "";
				if (rec.type === "abort") {
					this.aborts.push({ botId: targetBot.id, id });
					return;
				}
				if (rec.type === "host_tool_result" && id) {
					this.toolResults.set(id, {
						ok: !rec.isError,
						text: rec.result?.content?.map(c => c.text ?? "").join("") ?? "",
					});
					return;
				}
				if (rec.type === "btw" && id) {
					queueMicrotask(() =>
						onFrame({ type: "response", id, command: "btw", success: false, error: "btw not mocked" }),
					);
					return;
				}
				if (
					(rec.type === "get_session_stats" ||
						rec.type === "get_state" ||
						rec.type === "switch_session" ||
						rec.type === "new_session" ||
						rec.type === "set_model" ||
						rec.type === "set_setting" ||
						rec.type === "set_thinking_level" ||
						rec.type === "get_available_models") &&
					id
				) {
					if (rec.type === "new_session") {
						sessionSeq += 1;
						currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s${sessionSeq}.jsonl`;
					} else if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
						currentSessionFile = rec.sessionPath;
					}
					const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
					queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
					return;
				}
				if (rec.type !== "prompt" || typeof rec.message !== "string" || !id) return;
				const botProfile: BotProfile = this.#store?.getBot(targetBot.id) ?? {
					id: targetBot.id,
					name: targetBot.id,
					avatar: "bot",
					instructions: "",
					model: "",
					engine: "omp",
					status: "ready",
					createdAt: 0,
					updatedAt: 0,
				};
				if (this.onPrompt) {
					this.onPrompt({
						bot: botProfile,
						promptId: id,
						message: rec.message,
						session,
						emit: onFrame,
						toolResults: this.toolResults,
					});
					return;
				}
				const replyText = `reply:${rec.message}`;
				queueMicrotask(() => {
					onFrame({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: replyText }] },
					});
					onFrame({ type: "prompt_result", id, status: "completed" });
				});
			},
			close: () => {
				if (session.closed) return;
				session.closed = true;
				onClose();
			},
		};
		this.sessions.push(session);
		queueMicrotask(() => onFrame({ type: "ready" }));
		return session;
	}
}

interface SimFixture {
	dir: string;
	store: BotStore;
	runtime: BotRuntime;
	supervisor: SimSupervisor;
	events: BotEventBus;
	emitted: BotEvent[];
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

async function createSimFixture(options?: BotRuntimeOptions): Promise<SimFixture> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bot-sim-remote-"));
	const store = new BotStore(path.join(dir, "bot.db"));
	const supervisor = new SimSupervisor();
	supervisor.attachStore(store);
	const events = new BotEventBus();
	const emitted: BotEvent[] = [];
	const unsubscribe = events.subscribe(event => emitted.push(event));
	const runtime = new BotRuntime(store, supervisor as unknown as SupervisorClient, events, options);
	cleanups.push(async () => {
		runtime.dispose();
		unsubscribe();
		store.close();
		await fs.rm(dir, { recursive: true, force: true });
	});
	return { dir, store, runtime, supervisor, events, emitted };
}

async function waitUntil(predicate: () => boolean, label = "condition", timeoutMs = 6_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

describe("Sim R1 — 3-Tier Fractal Delegated Sub-Swarm Continuation (Chief -> Lead -> 3 Ephemeral Workers)", () => {
	test("keeps #W1 running across non-blocking swarm_fanout until Lead delivers final synthesis, and preserves retired worker delegations with toBotName snapshot", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 40,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const lead = store.createBot({
			name: "Lead",
			role: "Tech Lead",
			parentBotId: chief.id,
			approvalMode: "executive-auto",
		});

		const chiefPrompts: string[] = [];
		const leadPrompts: string[] = [];
		const workerGates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let workerIdx = 0;
		let activeWorkers = 0;
		let maxConcurrentWorkers = 0;

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("MISSION_FRACTAL_R1")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r1-chief-dispatch",
							toolName: "dispatch_work",
							arguments: {
								to: "Lead",
								goal: "LEAD_ORCHESTRATE_3",
								summary: "Coordinate 3 sub-tasks",
								on_complete: "wake",
							},
						});
						void waitUntil(() => toolResults.has("r1-chief-dispatch"), "chief dispatch result").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Delegated to Lead." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Chief received final synthesis." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			if (bot.id === lead.id) {
				leadPrompts.push(message);
				if (message.includes("LEAD_ORCHESTRATE_3")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r1-lead-fanout",
							toolName: "swarm_fanout",
							arguments: {
								on_complete: "wake_all",
								auto_retire: true,
								tasks: [
									{ name: "sub-worker", role: "Worker", goal: "T1_WORK", summary: "Sub-task T1" },
									{ name: "sub-worker", role: "Worker", goal: "T2_WORK", summary: "Sub-task T2" },
									{ name: "sub-worker", role: "Worker", goal: "T3_WORK", summary: "Sub-task T3" },
								],
							},
						});
						void waitUntil(() => toolResults.has("r1-lead-fanout"), "lead fanout result").then(() => {
							// Lead ends Turn 1 immediately WITHOUT calling wait_work.
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Dispatched 3 sub-workers" }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				// Continuation wave turn after T1..T3 settle
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "All 3 sub-tasks synthesized" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			// Ephemeral workers T1..T3
			const idx = workerIdx;
			workerIdx += 1;
			activeWorkers += 1;
			maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
			const gate = workerGates[idx]?.promise ?? Promise.resolve();
			void gate.then(() => {
				activeWorkers -= 1;
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: `Sub-task T${idx + 1} complete.` }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const chiefRun = await runtime.sendMessage(chief.id, "MISSION_FRACTAL_R1");
		await waitUntil(() => store.getRun(chiefRun.id)?.state === "succeeded", "chief turn 1");
		await waitUntil(() => supervisor.toolResults.has("r1-lead-fanout"), "lead fanout tool result");
		expect(supervisor.toolResults.get("r1-lead-fanout")?.ok).toBe(true);

		const fanout = JSON.parse(supervisor.toolResults.get("r1-lead-fanout")!.text) as {
			ok: boolean;
			spawnedBots: Array<{ id: string; name: string; ephemeral: boolean; parentBotId: string }>;
			dispatched: Array<{ workRef: string; toBotId: string }>;
		};
		expect(fanout.ok).toBe(true);
		expect(fanout.spawnedBots).toHaveLength(3);
		expect(fanout.spawnedBots.every(b => b.ephemeral && b.parentBotId === lead.id)).toBe(true);

		// Wait until Lead Turn 1 finishes AND all 3 sub-workers are simultaneously running
		await waitUntil(
			() => store.listRuns(lead.id).some(r => r.state === "succeeded") && maxConcurrentWorkers === 3,
			"lead turn 1 finished while 3 sub-workers active",
		);
		await Bun.sleep(60);

		// #W1 MUST remain "running" (suspended continuation), and Chief MUST NOT be prematurely woken!
		const w1WhileRunning = store.getDelegationByWorkRef("W1");
		expect(w1WhileRunning?.state).toBe("running");
		expect(chiefPrompts).toHaveLength(1);
		expect(leadPrompts).toHaveLength(1);

		// Settle T1, T2, T3
		workerGates[0]!.resolve();
		workerGates[1]!.resolve();
		await Bun.sleep(40);
		expect(leadPrompts).toHaveLength(1);
		expect(store.getDelegationByWorkRef("W1")?.state).toBe("running");

		workerGates[2]!.resolve();

		// Lead receives wake_all synthesis prompt, then Chief receives the real synthesis (NOT premature dispatch text!)
		await waitUntil(() => chiefPrompts.length === 2, "chief wake with real synthesis");
		await waitUntil(() => store.getDelegationByWorkRef("W1")?.state === "done", "#W1 marked done");

		const w1Done = store.getDelegationByWorkRef("W1");
		expect(w1Done?.state).toBe("done");
		expect(w1Done?.result).toContain("All 3 sub-tasks synthesized");
		expect(w1Done?.result).not.toContain("Dispatched 3 sub-workers");

		expect(chiefPrompts[1]).toContain("All 3 sub-tasks synthesized");
		expect(chiefPrompts[1]).not.toContain("Dispatched 3 sub-workers");

		// Ephemeral workers auto-retire while preserving their settled "done" delegation rows with toBotName snapshot
		const spawnedIds = fanout.spawnedBots.map(b => b.id);
		await waitUntil(() => spawnedIds.every(id => store.getBot(id) === null), "ephemeral workers auto-retired");
		expect(store.getBot(chief.id)).not.toBeNull();
		expect(store.getBot(lead.id)).not.toBeNull();

		const allDelegations = store.listDelegations(50);
		for (const spawned of fanout.spawnedBots) {
			const row = allDelegations.find(d => d.toBotId === spawned.id);
			expect(row).toBeDefined();
			expect(row?.state).toBe("done");
			expect(row?.toBotName).toBe(spawned.name);
		}
	});
});

describe("Sim R2 — Busy-Parent Coalescing, Human DM Preemption, wake_all Early-Failure Throttle & Silent No-Op", () => {
	test("coalesces 4 wake_each completions behind busy Turn R1, preempts with queued human DM first, and keeps [PASS] wave reply silent in DM", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 40,
			swarmCoalesceMs: 30,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });

		const chiefPrompts: string[] = [];
		const workerGates = [
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
		];
		const chiefBusyR1Gate = Promise.withResolvers<void>();
		let workerIdx = 0;
		let startedWorkers = 0;

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("LAUNCH_4_WAKE_EACH")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r2a-fanout",
							toolName: "swarm_fanout",
							arguments: {
								on_complete: "wake_each",
								auto_retire: true,
								tasks: [
									{ name: "wk", goal: "JOB_1", summary: "Job 1" },
									{ name: "wk", goal: "JOB_2", summary: "Job 2" },
									{ name: "wk", goal: "JOB_3", summary: "Job 3" },
									{ name: "wk", goal: "JOB_4", summary: "Job 4" },
								],
							},
						});
						void waitUntil(() => toolResults.has("r2a-fanout"), "r2a fanout").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Launched 4 workers." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				if (message.includes("BUSY_TURN_R1")) {
					void chiefBusyR1Gate.promise.then(() => {
						emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Finished R1." }] },
						});
						emit({ type: "prompt_result", id: promptId, status: "completed" });
					});
					return;
				}
				if (message.includes("HUMAN_URGENT_DM")) {
					queueMicrotask(() => {
						emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Handled urgent human DM." }] },
						});
						emit({ type: "prompt_result", id: promptId, status: "completed" });
					});
					return;
				}
				// Wave wake reply is silent [PASS]
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "[PASS]" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			const idx = workerIdx;
			workerIdx += 1;
			startedWorkers += 1;
			const gate = workerGates[idx]?.promise ?? Promise.resolve();
			void gate.then(() => {
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: `RESULT_WORKER_${idx + 1}` }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const launchRun = await runtime.sendMessage(chief.id, "LAUNCH_4_WAKE_EACH");
		await waitUntil(() => store.getRun(launchRun.id)?.state === "succeeded", "launch run succeeded");
		await waitUntil(() => startedWorkers === 4, "all 4 workers started");

		// Chief enters busy Turn R1
		const r1Run = await runtime.sendMessage(chief.id, "BUSY_TURN_R1");
		await waitUntil(() => chiefPrompts.some(p => p.includes("BUSY_TURN_R1")), "chief entered busy R1");

		// Complete all 4 workers while Chief is busy in R1, AND queue a human DM
		for (const gate of workerGates) gate.resolve();
		await waitUntil(
			() => store.listDelegations(20).filter(d => d.state === "done").length === 4,
			"all 4 workers done while Chief busy",
		);
		await Bun.sleep(50);

		const humanDmRun = await runtime.sendMessage(chief.id, "HUMAN_URGENT_DM");
		expect(chiefPrompts).toHaveLength(2);

		// Release R1 -> Human DM (Tier 0) MUST run BEFORE the single coalesced wave wake (Tier 1)!
		chiefBusyR1Gate.resolve();
		await waitUntil(() => store.getRun(r1Run.id)?.state === "succeeded", "R1 finished");
		await waitUntil(() => store.getRun(humanDmRun.id)?.state === "succeeded", "human DM finished");
		await waitUntil(() => chiefPrompts.length === 4, "single coalesced wave wake delivered");
		await waitUntil(() => store.listRuns(chief.id).every(r => r.state === "succeeded"), "all chief runs settled");
		await Bun.sleep(80);

		// Exactly 4 Chief turns: launch, R1, urgent human DM, and 1 coalesced wave wake (never 4 separate wakes)
		expect(chiefPrompts).toHaveLength(4);
		expect(chiefPrompts[2]).toContain("HUMAN_URGENT_DM");
		expect(chiefPrompts[3]).toContain("RESULT_WORKER_1");
		expect(chiefPrompts[3]).toContain("RESULT_WORKER_2");
		expect(chiefPrompts[3]).toContain("RESULT_WORKER_3");
		expect(chiefPrompts[3]).toContain("RESULT_WORKER_4");

		// [PASS] reply from wave wake MUST be silent in DM history
		const dmMessages = store.listMessages(chief.id, 100);
		expect(dmMessages.some(m => m.content.includes("Handled urgent human DM."))).toBe(true);
		expect(dmMessages.some(m => m.content.includes("[PASS]"))).toBe(false);
	});

	test("throttles wake_all early-failure wakes to at most 1 across 3 staggered failures + 1 final completion wake", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 40,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });

		const chiefPrompts: string[] = [];
		const gates = [
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
		];
		let started = 0;

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("FANOUT_3FAIL_1OK")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r2b-fanout",
							toolName: "swarm_fanout",
							arguments: {
								on_complete: "wake_all",
								auto_retire: true,
								tasks: [
									{ name: "f1", goal: "TASK_FAIL_1", summary: "Fail 1" },
									{ name: "f2", goal: "TASK_FAIL_2", summary: "Fail 2" },
									{ name: "f3", goal: "TASK_FAIL_3", summary: "Fail 3" },
									{ name: "ok4", goal: "TASK_OK_4", summary: "Success 4" },
								],
							},
						});
						void waitUntil(() => toolResults.has("r2b-fanout"), "r2b fanout").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Batch dispatched." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Noted batch update." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			started += 1;
			if (message.includes("TASK_FAIL_1")) {
				void gates[0]!.promise.then(() => {
					emit({
						type: "prompt_result",
						id: promptId,
						status: "failed",
						error: { message: "ERR_FAIL_1_BOOM", retryable: false },
					});
				});
				return;
			}
			if (message.includes("TASK_FAIL_2")) {
				void gates[1]!.promise.then(() => {
					emit({
						type: "prompt_result",
						id: promptId,
						status: "failed",
						error: { message: "ERR_FAIL_2_BOOM", retryable: false },
					});
				});
				return;
			}
			if (message.includes("TASK_FAIL_3")) {
				void gates[2]!.promise.then(() => {
					emit({
						type: "prompt_result",
						id: promptId,
						status: "failed",
						error: { message: "ERR_FAIL_3_BOOM", retryable: false },
					});
				});
				return;
			}
			void gates[3]!.promise.then(() => {
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "TASK_OK_4_DONE" }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const rootRun = await runtime.sendMessage(chief.id, "FANOUT_3FAIL_1OK");
		await waitUntil(() => store.getRun(rootRun.id)?.state === "succeeded", "root run succeeded");
		await waitUntil(() => started === 4, "all 4 batch workers started");

		// Failure #1 -> triggers the 1 allowed early-failure wake
		gates[0]!.resolve();
		await waitUntil(() => chiefPrompts.length === 2, "early-failure wake #1");
		await waitUntil(() => store.listRuns(chief.id).every(r => r.state === "succeeded"), "wave 1 settled");
		expect(chiefPrompts[1]).toContain("ERR_FAIL_1_BOOM");

		// Failure #2 -> MUST be throttled (NO extra wake!)
		gates[1]!.resolve();
		await waitUntil(
			() => store.listDelegations(20).filter(d => d.state === "failed").length === 2,
			"2nd failure recorded",
		);
		await Bun.sleep(70);
		expect(chiefPrompts).toHaveLength(2);

		// Failure #3 -> MUST ALSO be throttled (NO extra wake!)
		gates[2]!.resolve();
		await waitUntil(
			() => store.listDelegations(20).filter(d => d.state === "failed").length === 3,
			"3rd failure recorded",
		);
		await Bun.sleep(70);
		expect(chiefPrompts).toHaveLength(2);

		// Success #4 -> batch reaches 0 pending -> final completion wake delivers F2, F3, and OK4!
		gates[3]!.resolve();
		await waitUntil(() => chiefPrompts.length === 3, "final completion wake");
		await waitUntil(() => store.listRuns(chief.id).every(r => r.state === "succeeded"), "final wave settled");
		await Bun.sleep(60);

		expect(chiefPrompts).toHaveLength(3);
		expect(chiefPrompts[2]).toContain("ERR_FAIL_2_BOOM");
		expect(chiefPrompts[2]).toContain("ERR_FAIL_3_BOOM");
		expect(chiefPrompts[2]).toContain("TASK_OK_4_DONE");
	});

	test("suppresses literal [HEARTBEAT_OK] reply from group-linked wave wake in group chat", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const worker = store.createBot({ name: "Scanner", parentBotId: chief.id, approvalMode: "executive-auto" });
		const group = store.createGroup({
			name: "Ops War Room",
			memberIds: [chief.id, worker.id],
			adminBotId: chief.id,
			mode: "admin",
		});

		const workerGate = Promise.withResolvers<void>();
		const chiefPrompts: string[] = [];

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("RUN_GROUP_SCAN")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r2c-dispatch",
							toolName: "dispatch_work",
							arguments: {
								to: "Scanner",
								goal: "SCAN_HEALTH",
								summary: "Scan cluster health",
								on_complete: "wake",
							},
						});
						void waitUntil(() => toolResults.has("r2c-dispatch"), "r2c dispatch").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Started health scan." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				// Wave wake reply in group-linked run is [HEARTBEAT_OK]
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "[HEARTBEAT_OK]" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			void workerGate.promise.then(() => {
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "All services healthy." }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		await runtime.sendGroupMessage(group.id, "@Chief RUN_GROUP_SCAN");
		await waitUntil(() => supervisor.toolResults.has("r2c-dispatch"), "group dispatch sent");
		await waitUntil(() => store.listRuns(chief.id).some(r => r.state === "succeeded"), "chief initial group turn");

		workerGate.resolve();
		await waitUntil(() => chiefPrompts.length === 2, "chief group-linked wave wake fired");
		await waitUntil(
			() => store.listRuns(chief.id).filter(r => r.state === "succeeded").length >= 2,
			"chief wave wake finished",
		);
		await Bun.sleep(50);

		const groupMessages = store.listGroupMessages(group.id, 50);
		expect(groupMessages.some(m => m.content.includes("Started health scan."))).toBe(true);
		expect(groupMessages.some(m => m.content.includes("[HEARTBEAT_OK]"))).toBe(false);
		expect(store.listMessages(chief.id, 50).some(m => m.content.includes("[HEARTBEAT_OK]"))).toBe(false);
	});
});

describe("Sim R3 — Stall Watchdog, Resource Lock Release on Retry Sleep, Layer 1->2 No-Amplification & Parallel-Branch Retry Parity", () => {
	test("aborts a hung worker promptly with a 'stalled' error when stallTimeoutMs is short", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			stallTimeoutMs: 120,
			maxRunRetries: 0,
		});
		const worker = store.createBot({ name: "HungWorker" });
		supervisor.onPrompt = () => {
			// Intentionally hang forever without emitting deltas or prompt_result
		};

		const startedAt = Date.now();
		const run = await runtime.sendMessage(worker.id, "HANG_FOREVER");
		await waitUntil(() => store.getRun(run.id)?.state === "failed", "stalled run failed", 3_000);
		const elapsedMs = Date.now() - startedAt;

		const finalRun = store.getRun(run.id);
		expect(finalRun?.state).toBe("failed");
		expect(finalRun?.error).toMatch(/stalled/i);
		expect(finalRun?.error).toContain("120ms");
		expect(supervisor.aborts.some(a => a.botId === worker.id)).toBe(true);
		expect(elapsedMs).toBeLessThan(2_500);
	});

	test("releases held workspace resource lock during Layer 2 retry sleep so sibling acquires lock immediately", async () => {
		const { store, runtime, supervisor, emitted } = await createSimFixture({
			maxRunRetries: 1,
			retryBaseDelayMs: 400,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const workerA = store.createBot({ name: "WorkerA", parentBotId: chief.id, approvalMode: "executive-auto" });
		const workerB = store.createBot({ name: "WorkerB", parentBotId: chief.id, approvalMode: "executive-auto" });

		const workerAAttempt1Gate = Promise.withResolvers<void>();
		const workerBFinishGate = Promise.withResolvers<void>();
		let workerAAttempts = 0;
		let workerASleepStartAt = 0;
		let workerBStartedAt = 0;
		let workerBStartedBeforeWorkerAAttempt2 = false;

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				if (message.includes("DISPATCH_LOCK_CONTENTION")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r3b-dispatch-a",
							toolName: "dispatch_work",
							arguments: {
								to: "WorkerA",
								goal: "LOCK_JOB_A",
								resource_workspace: "/repo/shared",
								on_complete: "silent",
							},
						});
						void waitUntil(() => workerAAttempts === 1, "WorkerA acquired lock and started").then(() => {
							emit({
								type: "host_tool_call",
								id: "r3b-dispatch-b",
								toolName: "dispatch_work",
								arguments: {
									to: "WorkerB",
									goal: "LOCK_JOB_B",
									resource_workspace: "/repo/shared",
									on_complete: "silent",
								},
							});
							void waitUntil(
								() => toolResults.has("r3b-dispatch-a") && toolResults.has("r3b-dispatch-b"),
								"both dispatches returned",
							).then(() => {
								emit({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "Dispatched A and B." }] },
								});
								emit({ type: "prompt_result", id: promptId, status: "completed" });
							});
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			if (bot.id === workerA.id) {
				workerAAttempts += 1;
				if (workerAAttempts === 1) {
					void workerAAttempt1Gate.promise.then(() => {
						workerASleepStartAt = Date.now();
						emit({
							type: "prompt_result",
							id: promptId,
							status: "failed",
							error: { message: "503 Service Unavailable", retryable: true },
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "WorkerA succeeded on retry." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			if (bot.id === workerB.id) {
				workerBStartedAt = Date.now();
				if (workerAAttempts === 1) workerBStartedBeforeWorkerAAttempt2 = true;
				void workerBFinishGate.promise.then(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "WorkerB finished fast." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
			}
		};

		await runtime.sendMessage(chief.id, "DISPATCH_LOCK_CONTENTION");

		// Wait until WorkerB is visibly blocked waiting on WorkerA's workspace lock
		await waitUntil(
			() =>
				emitted.some(
					e =>
						e.type === "run.updated" &&
						e.run.botId === workerB.id &&
						e.run.waitingOnResource?.holderBotId === workerA.id,
				),
			"WorkerB waiting on WorkerA lock",
		);
		expect(workerBStartedAt).toBe(0);

		// Fail WorkerA Attempt 1 -> enters 400ms+ Layer 2 retry sleep -> MUST release lock immediately!
		workerAAttempt1Gate.resolve();
		await waitUntil(() => workerBStartedAt > 0, "WorkerB acquired lock during WorkerA retry sleep");
		expect(workerBStartedBeforeWorkerAAttempt2).toBe(true);
		expect(workerBStartedAt - workerASleepStartAt).toBeLessThan(300);

		// Let WorkerB finish so WorkerA resumes lock and succeeds on Attempt 2
		workerBFinishGate.resolve();
		await waitUntil(
			() =>
				store.listDelegations(20).find(d => d.toBotId === workerA.id)?.state === "done" &&
				store.listDelegations(20).find(d => d.toBotId === workerB.id)?.state === "done",
			"both WorkerA and WorkerB completed",
		);
		expect(workerAAttempts).toBe(2);
	});

	test("does not trigger Layer 2 blind retry amplification after exhausted Layer 1 auto_retry_end(success: false)", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 3,
			retryBaseDelayMs: 10,
		});
		const bot = store.createBot({ name: "NoAmpBot" });
		let promptCount = 0;

		supervisor.onPrompt = ({ promptId, emit }) => {
			promptCount += 1;
			queueMicrotask(() => {
				emit({
					type: "auto_retry_start",
					attempt: 1,
					maxAttempts: 3,
					errorMessage: "429 rate limit exceeded",
				});
				emit({
					type: "auto_retry_end",
					success: false,
					finalError: "429 rate limit exceeded after 3 sidecar retries",
				});
				emit({
					type: "prompt_result",
					id: promptId,
					status: "failed",
					error: { message: "429 rate limit exceeded", retryable: true },
				});
			});
		};

		const run = await runtime.sendMessage(bot.id, "TRIGGER_L1_EXHAUSTION");
		await waitUntil(() => store.getRun(run.id)?.state === "failed", "L1-exhausted run failed");
		await Bun.sleep(60);

		expect(promptCount).toBe(1);
		expect(store.getRun(run.id)?.error).toContain("429");
		const layer2Retries = store
			.listAudit(bot.id, 50)
			.filter(entry => entry.action === "run.retry" && (entry.detail ?? "").startsWith("Retrying run"));
		expect(layer2Retries).toHaveLength(0);
	});

	test("parallel branch (#runParallelBranch) achieves Layer 1 retry and Layer 2 mid-run continuation parity cleanly", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 2,
			retryBaseDelayMs: 5,
		});
		const bot = store.createBot({ name: "BranchParityBot" });

		const primaryHoldGate = Promise.withResolvers<void>();
		let blindBranchAttempts = 0;
		let contBranchAttempts = 0;
		const contBranchPrompts: string[] = [];

		supervisor.onPrompt = ({ promptId, message, emit }) => {
			if (message.includes("BRANCH_BLIND_TRANSIENT")) {
				blindBranchAttempts += 1;
				if (blindBranchAttempts === 1) {
					queueMicrotask(() => {
						emit({
							type: "prompt_result",
							id: promptId,
							status: "failed",
							error: { message: "503 upstream transient abort", retryable: true },
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "auto_retry_start",
						attempt: 1,
						maxAttempts: 2,
						errorMessage: "429 brief hiccup",
					});
					emit({ type: "auto_retry_end", success: true });
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Branch Layer 1+blind retry OK." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}
			if (message.includes("BRANCH_MIDRUN_ABORT")) {
				contBranchAttempts += 1;
				contBranchPrompts.push(message);
				if (contBranchAttempts === 1) {
					queueMicrotask(() => {
						emit({
							type: "tool_execution_start",
							toolName: "read",
							toolCallId: "branch-tc-1",
							args: { path: "spec.md" },
						});
						emit({
							type: "tool_execution_end",
							toolName: "read",
							toolCallId: "branch-tc-1",
							isError: false,
							result: "read 42 lines",
						});
						emit({
							type: "prompt_result",
							id: promptId,
							status: "failed",
							error: { message: "Connection reset mid-stream", retryable: true },
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Branch Layer 2 continuation OK." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}
			if (message.includes("PRIMARY_HOLD")) {
				void primaryHoldGate.promise.then(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Primary done." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}
			if (message.includes("SEED_TURN")) {
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Seeded." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
			}
		};

		// Seed history so forkQueuedRunToBranch has an anchor message
		const seedRun = await runtime.sendMessage(bot.id, "SEED_TURN");
		await waitUntil(() => store.getRun(seedRun.id)?.state === "succeeded", "seed turn succeeded");

		// Hold primary DM active so forked branches execute via #runParallelBranch
		const primaryRun = await runtime.sendMessage(bot.id, "PRIMARY_HOLD");
		await waitUntil(() => store.getRun(primaryRun.id)?.state === "running", "primary run active");

		// 1) Parallel branch hitting transient abort (Layer 2 blind retry + Layer 1 sidecar recovery)
		const queuedBlind = await runtime.sendMessage(bot.id, "BRANCH_BLIND_TRANSIENT");
		const blindFork = await runtime.forkQueuedRunToBranch(queuedBlind.id, "Blind Retry Branch");
		await waitUntil(
			() => store.getRun(blindFork.run.id)?.state === "succeeded",
			"blind-retry parallel branch succeeded",
		);
		expect(blindBranchAttempts).toBe(2);
		expect(
			store
				.listMessages(bot.id, 50, undefined, blindFork.thread.id)
				.some(m => m.content.includes("Branch Layer 1+blind retry OK.")),
		).toBe(true);

		// 2) Parallel branch hitting mid-run abort AFTER completed tool step (Layer 2 continuation)
		const queuedCont = await runtime.sendMessage(bot.id, "BRANCH_MIDRUN_ABORT");
		const contFork = await runtime.forkQueuedRunToBranch(queuedCont.id, "Continuation Branch");
		await waitUntil(
			() => store.getRun(contFork.run.id)?.state === "succeeded",
			"mid-run continuation parallel branch succeeded",
		);
		expect(contBranchAttempts).toBe(2);
		expect(contBranchPrompts[1]).toContain("BRANCH_MIDRUN_ABORT");
		expect(
			store
				.listMessages(bot.id, 50, undefined, contFork.thread.id)
				.some(m => m.content.includes("Branch Layer 2 continuation OK.")),
		).toBe(true);
		expect(
			store
				.listAudit(bot.id, 50)
				.some(a => a.action === "run.retry" && (a.detail ?? "").includes("Retrying branch run")),
		).toBe(true);
		expect(
			store
				.listAudit(bot.id, 50)
				.some(a => a.action === "run.resume_retry" && (a.detail ?? "").includes("Resuming interrupted branch run")),
		).toBe(true);

		// Primary was still running the whole time; now release it cleanly
		expect(store.getRun(primaryRun.id)?.state).toBe("running");
		primaryHoldGate.resolve();
		await waitUntil(() => store.getRun(primaryRun.id)?.state === "succeeded", "primary run succeeded");
	});
});

describe("Sim R4 — Restart Orphan Cleanup, Capacity Protection, stop_bot Anti-Zombie, resetSession Cancel & Duplicate-to Auto-Clone", () => {
	test("reaps orphaned ephemeral bots BEFORE reconcileComputers() (0 zombie createContainer calls) and records waiting delegation restart reason", async () => {
		const { store, runtime, supervisor } = await createSimFixture();
		supervisor.defaultContainerState = "missing";

		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker = store.createBot({ name: "PermanentWorker", parentBotId: chief.id });
		const orphan1 = store.createBot({ name: "orphan-ephem-1", parentBotId: chief.id, ephemeral: true });
		const orphan2 = store.createBot({ name: "orphan-ephem-2", parentBotId: worker.id, ephemeral: true });

		// Seed a waiting delegation and a queued run on an orphaned ephemeral bot
		const waitingDel = store.createDelegation(chief.id, worker.id, "Deploy prod release", "Prod deploy");
		store.updateDelegation(waitingDel.id, {
			state: "waiting",
			result: "Need confirmation before touching prod DB",
		});
		const orphanRun = store.createRun(orphan1.id, "message");
		store.saveQueuedRun({
			runId: orphanRun.id,
			botId: orphan1.id,
			prompt: "stale task",
			source: "handoff",
			routineName: null,
			groupId: null,
			threadId: null,
			workRef: null,
			depth: 1,
			rootKey: "root-stale",
			scheduledFor: null,
			suppressNoop: null,
			createdAt: Date.now(),
		});

		const botsToDrain = runtime.reconcileState();
		await runtime.reconcileComputers(botsToDrain);

		// Orphaned ephemerals MUST NOT trigger createContainer!
		expect(supervisor.createdContainers).toContain(chief.id);
		expect(supervisor.createdContainers).toContain(worker.id);
		expect(supervisor.createdContainers).not.toContain(orphan1.id);
		expect(supervisor.createdContainers).not.toContain(orphan2.id);

		// Orphaned ephemerals deleted from SQLite + container cleanup triggered
		expect(store.getBot(orphan1.id)).toBeNull();
		expect(store.getBot(orphan2.id)).toBeNull();
		expect(supervisor.deletedContainers).toContain(orphan1.id);
		expect(supervisor.deletedContainers).toContain(orphan2.id);

		// Waiting delegation preserves the waiting context on restart
		const recoveredDel = store.getDelegationByWorkRef(waitingDel.workRef);
		expect(recoveredDel?.state).toBe("failed");
		expect(recoveredDel?.result).toBe("Host restarted (was waiting: Need confirmation before touching prod DB)");
	});

	test("protects early-finished ephemeral worker in an active wake_all batch from #ensureBotCapacity reclamation until batch completes", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxTotalBots: 4,
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 40,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const rival = store.createBot({
			name: "RivalLead",
			parentBotId: chief.id,
			approvalMode: "executive-auto",
		});

		const w1Gate = Promise.withResolvers<void>();
		const w2Gate = Promise.withResolvers<void>();
		const chiefPrompts: string[] = [];

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("START_PROTECTED_BATCH")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r4b-fanout",
							toolName: "swarm_fanout",
							arguments: {
								on_complete: "wake_all",
								auto_retire: true,
								tasks: [
									{ name: "batch-w1", goal: "EARLY_DONE_W1", summary: "Early worker 1" },
									{ name: "batch-w2", goal: "SLOW_HOLD_W2", summary: "Slow worker 2" },
								],
							},
						});
						void waitUntil(() => toolResults.has("r4b-fanout"), "r4b fanout").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Batch started." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Batch synthesized." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			if (bot.id === rival.id) {
				queueMicrotask(() => {
					emit({
						type: "host_tool_call",
						id: "r4b-rival-spawn",
						toolName: "create_bot",
						arguments: { name: "intruder-ephem", ephemeral: true },
					});
					void waitUntil(() => toolResults.has("r4b-rival-spawn"), "rival spawn result").then(() => {
						emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Tried spawning." }] },
						});
						emit({ type: "prompt_result", id: promptId, status: "completed" });
					});
				});
				return;
			}

			if (message.includes("EARLY_DONE_W1")) {
				void w1Gate.promise.then(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "W1_EARLY_RESULT" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}
			void w2Gate.promise.then(() => {
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "W2_LATE_RESULT" }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const chiefRun = await runtime.sendMessage(chief.id, "START_PROTECTED_BATCH");
		await waitUntil(() => store.getRun(chiefRun.id)?.state === "succeeded", "chief started batch");
		const fanout = JSON.parse(supervisor.toolResults.get("r4b-fanout")!.text) as {
			spawnedBots: Array<{ id: string; name: string }>;
		};
		const w1Bot = fanout.spawnedBots[0]!;
		const w2Bot = fanout.spawnedBots[1]!;
		expect(store.listBots()).toHaveLength(4);

		// Finish Worker 1 early while Worker 2 is still running
		w1Gate.resolve();
		await waitUntil(
			() => store.listDelegations(20).find(d => d.toBotId === w1Bot.id)?.state === "done",
			"Worker 1 finished early",
		);
		await Bun.sleep(60);

		// Trigger #ensureBotCapacity at maxTotalBots=4 via RivalLead's create_bot
		const rivalRun = await runtime.sendMessage(rival.id, "TRY_SPAWN_AT_LIMIT");
		await waitUntil(() => store.getRun(rivalRun.id)?.state === "succeeded", "rival run settled");

		// Worker 1 MUST NOT be reclaimed while Worker 2 is still running in the same wake_all batch!
		const rivalSpawn = supervisor.toolResults.get("r4b-rival-spawn");
		expect(rivalSpawn?.ok).toBe(false);
		expect(rivalSpawn?.text).toContain("Host bot limit reached");
		expect(store.getBot(w1Bot.id)).not.toBeNull();
		expect(store.listDelegations(20).find(d => d.toBotId === w1Bot.id)?.state).toBe("done");

		// Now finish Worker 2 -> Chief gets wake_all with BOTH results, then both ephemeral bots retire
		w2Gate.resolve();
		await waitUntil(() => chiefPrompts.length === 2, "chief wake_all delivered");
		expect(chiefPrompts[1]).toContain("W1_EARLY_RESULT");
		expect(chiefPrompts[1]).toContain("W2_LATE_RESULT");
		await waitUntil(
			() => store.getBot(w1Bot.id) === null && store.getBot(w2Bot.id) === null,
			"batch ephemeral workers retired after completion",
		);
	});

	test("stop_bot(subLead) prevents zombie wakes when standalone dispatch_work(on_complete='wake') workers finish later", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 25,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const subLead = store.createBot({
			name: "SubLead",
			parentBotId: chief.id,
			approvalMode: "executive-auto",
		});
		const workerA = store.createBot({
			name: "StandaloneA",
			parentBotId: subLead.id,
			approvalMode: "executive-auto",
		});
		const workerB = store.createBot({
			name: "StandaloneB",
			parentBotId: subLead.id,
			approvalMode: "executive-auto",
		});

		const workerAGate = Promise.withResolvers<void>();
		const workerBGate = Promise.withResolvers<void>();
		const subLeadPrompts: string[] = [];

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === subLead.id) {
				subLeadPrompts.push(message);
				if (message.includes("DISPATCH_STANDALONES")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r4c-disp-me",
							toolName: "dispatch_work",
							arguments: {
								to: "StandaloneA",
								goal: "SLOW_ME_WORK",
								on_complete: "wake",
								deliver_to: "me",
							},
						});
						emit({
							type: "host_tool_call",
							id: "r4c-disp-user",
							toolName: "dispatch_work",
							arguments: {
								to: "StandaloneB",
								goal: "SLOW_USER_WORK",
								on_complete: "wake",
								deliver_to: "user",
							},
						});
						void waitUntil(
							() => toolResults.has("r4c-disp-me") && toolResults.has("r4c-disp-user"),
							"subLead dispatches",
						).then(() => {
							emit({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "Dispatched standalone workers." }],
								},
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Zombie wake reply!" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			if (bot.id === chief.id) {
				queueMicrotask(() => {
					emit({
						type: "host_tool_call",
						id: "r4c-stop-sublead",
						toolName: "stop_bot",
						arguments: { bot: "SubLead" },
					});
					void waitUntil(() => toolResults.has("r4c-stop-sublead"), "stop_bot result").then(() => {
						emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Stopped SubLead." }] },
						});
						emit({ type: "prompt_result", id: promptId, status: "completed" });
					});
				});
				return;
			}

			if (bot.id === workerA.id) {
				void workerAGate.promise.then(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Late A finished." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}
			void workerBGate.promise.then(() => {
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "Late B finished for user." }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const subRun = await runtime.sendMessage(subLead.id, "DISPATCH_STANDALONES");
		await waitUntil(() => store.getRun(subRun.id)?.state === "succeeded", "SubLead finished turn 1");
		await waitUntil(
			() =>
				store.listRuns(workerA.id).some(r => r.state === "running") &&
				store.listRuns(workerB.id).some(r => r.state === "running"),
			"both standalone workers running",
		);

		// Chief stops SubLead while both standalone workers are running
		const stopRun = await runtime.sendMessage(chief.id, "STOP_SUBLEAD_NOW");
		await waitUntil(() => store.getRun(stopRun.id)?.state === "succeeded", "Chief stop_bot completed");
		expect(supervisor.toolResults.get("r4c-stop-sublead")?.ok).toBe(true);

		// Both workers complete later (A even emits late completion after abort; B runs to done for user)
		workerAGate.resolve();
		workerBGate.resolve();
		await waitUntil(
			() => store.listDelegations(20).find(d => d.toBotId === workerB.id)?.state === "done",
			"deliver_to=user worker completed",
		);
		await Bun.sleep(100);

		// SubLead MUST NEVER be zombie-woken!
		expect(subLeadPrompts).toHaveLength(1);
	});

	test("resetSession(chiefId) during 350ms pending wave coalesce window cancels all stale wave wakes", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 350,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const worker = store.createBot({ name: "FastWorker", parentBotId: chief.id, approvalMode: "executive-auto" });

		const workerGate = Promise.withResolvers<void>();
		const chiefPrompts: string[] = [];

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("DISPATCH_BEFORE_RESET")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r4d-dispatch",
							toolName: "dispatch_work",
							arguments: { to: "FastWorker", goal: "QUICK_JOB", on_complete: "wake" },
						});
						void waitUntil(() => toolResults.has("r4d-dispatch"), "r4d dispatch").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Dispatched." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Stale wake!" }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			void workerGate.promise.then(() => {
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "Quick job finished." }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const run = await runtime.sendMessage(chief.id, "DISPATCH_BEFORE_RESET");
		await waitUntil(() => store.getRun(run.id)?.state === "succeeded", "chief turn 1 completed");

		// Complete worker -> starts 350ms pending wave coalesce window
		workerGate.resolve();
		await waitUntil(
			() => store.listDelegations(20).find(d => d.toBotId === worker.id)?.state === "done",
			"worker completed",
		);
		await Bun.sleep(40);
		expect(chiefPrompts).toHaveLength(1);

		// Reset Chief's session mid-window -> MUST cancel the pending wave wake!
		await runtime.resetSession(chief.id);
		await Bun.sleep(450);

		expect(chiefPrompts).toHaveLength(1);
		expect(store.listMessages(chief.id, 50)).toHaveLength(0);
	});

	test("auto-clones an ephemeral twin for duplicate `to` targets in swarm_fanout(auto_retire=true) so tasks run in parallel", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 40,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const coder = store.createBot({
			name: "Coder",
			role: "Engineer",
			parentBotId: chief.id,
			approvalMode: "executive-auto",
		});

		const gateA = Promise.withResolvers<void>();
		const gateB = Promise.withResolvers<void>();
		let activeParallel = 0;
		let maxParallel = 0;
		const chiefPrompts: string[] = [];

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id) {
				chiefPrompts.push(message);
				if (message.includes("DUPLICATE_TO_PARALLEL")) {
					queueMicrotask(() => {
						emit({
							type: "host_tool_call",
							id: "r4e-dup-fanout",
							toolName: "swarm_fanout",
							arguments: {
								on_complete: "wake_all",
								auto_retire: true,
								tasks: [
									{ to: "Coder", goal: "DUP_TASK_A", summary: "Dup Task A" },
									{ to: "Coder", goal: "DUP_TASK_B", summary: "Dup Task B" },
								],
							},
						});
						void waitUntil(() => toolResults.has("r4e-dup-fanout"), "dup fanout").then(() => {
							emit({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Cloned and dispatched." }] },
							});
							emit({ type: "prompt_result", id: promptId, status: "completed" });
						});
					});
					return;
				}
				queueMicrotask(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Both tasks complete." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
				return;
			}

			activeParallel += 1;
			maxParallel = Math.max(maxParallel, activeParallel);
			const isA = message.includes("DUP_TASK_A");
			const gate = isA ? gateA.promise : gateB.promise;
			void gate.then(() => {
				activeParallel -= 1;
				emit({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: isA ? "RESULT_A" : "RESULT_B" }] },
				});
				emit({ type: "prompt_result", id: promptId, status: "completed" });
			});
		};

		const run = await runtime.sendMessage(chief.id, "DUPLICATE_TO_PARALLEL");
		await waitUntil(() => store.getRun(run.id)?.state === "succeeded", "chief duplicate-to fanout");
		const payload = JSON.parse(supervisor.toolResults.get("r4e-dup-fanout")!.text) as {
			ok: boolean;
			spawnedBots: Array<{ id: string; name: string; ephemeral: boolean; parentBotId: string }>;
			dispatched: Array<{ workRef: string; toBotId: string }>;
		};

		expect(payload.ok).toBe(true);
		expect(payload.spawnedBots).toHaveLength(1);
		const twin = payload.spawnedBots[0]!;
		expect(twin.ephemeral).toBe(true);
		expect(twin.parentBotId).toBe(chief.id);
		expect(new Set(payload.dispatched.map(d => d.toBotId)).size).toBe(2);

		// Both original Coder and cloned twin MUST execute concurrently!
		await waitUntil(() => maxParallel === 2, "both duplicate-to tasks running in parallel");
		expect(maxParallel).toBe(2);

		gateA.resolve();
		gateB.resolve();
		await waitUntil(() => chiefPrompts.length === 2, "chief received parallel results");
		expect(chiefPrompts[1]).toContain("RESULT_A");
		expect(chiefPrompts[1]).toContain("RESULT_B");

		// Ephemeral twin retires while permanent Coder remains
		await waitUntil(() => store.getBot(twin.id) === null, "ephemeral twin retired");
		expect(store.getBot(coder.id)).not.toBeNull();
	});
});

describe("Sim R5 — Real BotHostServer HTTP + WebSocket Swarm, Cancel, Bootstrap Pinning & Active Companion Calls E2E", () => {
	test("serves parentBotId/ephemeral over HTTP+WS, cancels active delegation via HTTP, pins older active runs/delegations past 110+ history rows, and exposes in-flight activeCompanionCalls", async () => {
		const { store, runtime, supervisor } = await createSimFixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const worker = store.createBot({ name: "ServerWorker", parentBotId: chief.id, approvalMode: "executive-auto" });

		const host = new BotHostServer(store, runtime);
		const server = host.start(0);
		cleanups.push(() => host.stop());

		const baseUrl = `http://127.0.0.1:${server.port}`;
		const authHeaders = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// Open real WebSocket /api/events subscription using a freshly minted event ticket
		const ticketRes = await fetch(`${baseUrl}/api/events`, {
			method: "POST",
			headers: { authorization: `Bearer ${host.pairing.token}` },
		});
		expect(ticketRes.status).toBe(200);
		const { ticket } = (await ticketRes.json()) as { ticket: string };
		const wsEvents: Array<Record<string, unknown>> = [];
		const wsOpen = Promise.withResolvers<void>();
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/events?ticket=${encodeURIComponent(ticket)}`);
		ws.addEventListener("open", () => wsOpen.resolve());
		ws.addEventListener("message", ev => {
			if (typeof ev.data === "string") {
				wsEvents.push(JSON.parse(ev.data) as Record<string, unknown>);
			}
		});
		cleanups.push(() => {
			if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
		});
		await wsOpen.promise;

		// 1) POST /api/bots with parentBotId + ephemeral -> verify GET /api/bots, GET /api/bootstrap & WS event
		const createBotRes = await fetch(`${baseUrl}/api/bots`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ name: "sub-worker", parentBotId: chief.id, ephemeral: true }),
		});
		expect(createBotRes.status).toBe(201);
		const createdPayload = (await createBotRes.json()) as { bot: BotProfile };
		expect(createdPayload.bot.name).toBe("sub-worker");
		expect(createdPayload.bot.parentBotId).toBe(chief.id);
		expect(createdPayload.bot.ephemeral).toBe(true);

		const listBotsRes = await fetch(`${baseUrl}/api/bots`, { headers: authHeaders });
		expect(listBotsRes.status).toBe(200);
		const listedBots = ((await listBotsRes.json()) as { bots: BotProfile[] }).bots;
		const listedSub = listedBots.find(b => b.id === createdPayload.bot.id);
		expect(listedSub?.parentBotId).toBe(chief.id);
		expect(listedSub?.ephemeral).toBe(true);

		const boot1Res = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(boot1Res.status).toBe(200);
		const boot1 = (await boot1Res.json()) as { bots: BotProfile[] };
		const bootSub = boot1.bots.find(b => b.id === createdPayload.bot.id);
		expect(bootSub?.parentBotId).toBe(chief.id);
		expect(bootSub?.ephemeral).toBe(true);

		await waitUntil(
			() =>
				wsEvents.some(e => {
					if (e.type !== "bot.created") return false;
					const b = e.bot as BotProfile | undefined;
					return b?.id === createdPayload.bot.id && b.parentBotId === chief.id && b.ephemeral === true;
				}),
			"WS bot.created event with lineage + ephemeral",
		);

		// 2) Start running delegation #W1 and cancel via POST /api/delegations/W1/cancel
		const workerW1Gate = Promise.withResolvers<void>();
		const companionGate = Promise.withResolvers<void>();

		const resolveNodeSpy = spyOn(runtime.companionHub, "resolveNode").mockReturnValue({
			nodeId: "mac-studio-1",
			hostname: "MacStudio",
			platform: "darwin",
			capabilities: ["local_bot"],
			connectedAt: new Date().toISOString(),
			lastSeenAt: new Date().toISOString(),
			online: true,
		});
		const callNodeSpy = spyOn(runtime.companionHub, "callNode").mockImplementation((async (method: string) => {
			if (method === "bot.invoke") {
				await companionGate.promise;
				return {
					online: true,
					nodeId: "mac-studio-1",
					hostname: "MacStudio",
					result: { reply: "Local Xcode build green.", botId: "local-chief" },
				};
			}
			return {
				online: true,
				nodeId: "mac-studio-1",
				hostname: "MacStudio",
				result: { cancelled: true },
			};
		}) as typeof runtime.companionHub.callNode);
		cleanups.push(() => {
			resolveNodeSpy.mockRestore();
			callNodeSpy.mockRestore();
		});

		supervisor.onPrompt = ({ bot, promptId, message, emit, toolResults }) => {
			if (bot.id === chief.id && message.includes("START_CANCELABLE_W1")) {
				queueMicrotask(() => {
					emit({
						type: "host_tool_call",
						id: "r5-dispatch-w1",
						toolName: "dispatch_work",
						arguments: { to: "ServerWorker", goal: "HOLD_W1_FOR_CANCEL", on_complete: "silent" },
					});
					void waitUntil(() => toolResults.has("r5-dispatch-w1"), "r5 W1 dispatched").then(() => {
						emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Dispatched #W1." }] },
						});
						emit({ type: "prompt_result", id: promptId, status: "completed" });
					});
				});
				return;
			}
			if (bot.id === chief.id && message.includes("RUN_COMPANION_CALL")) {
				queueMicrotask(() => {
					emit({
						type: "host_tool_call",
						id: "r5-companion-invoke",
						toolName: "local_bot_invoke",
						arguments: {
							task: "Inspect local Xcode build status",
							bot_name: "MacHelper",
							node_id: "mac-studio-1",
						},
					});
					void waitUntil(() => toolResults.has("r5-companion-invoke"), "companion invoke result").then(() => {
						emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Companion check complete." }] },
						});
						emit({ type: "prompt_result", id: promptId, status: "completed" });
					});
				});
				return;
			}
			if (bot.id === worker.id) {
				void workerW1Gate.promise.then(() => {
					emit({
						type: "message_end",
						message: { role: "assistant", content: [{ type: "text", text: "Finished W1." }] },
					});
					emit({ type: "prompt_result", id: promptId, status: "completed" });
				});
			}
		};

		const dispatchRun = await runtime.sendMessage(chief.id, "START_CANCELABLE_W1");
		await waitUntil(() => store.getRun(dispatchRun.id)?.state === "succeeded", "dispatch #W1 turn succeeded");
		await waitUntil(() => store.getDelegationByWorkRef("W1")?.state === "running", "#W1 running");

		const cancelRes = await fetch(`${baseUrl}/api/delegations/W1/cancel`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ reason: "Cancelled by operator over HTTP" }),
		});
		expect(cancelRes.status).toBe(200);
		const cancelBody = (await cancelRes.json()) as { ok: boolean; cancelled: boolean; workRef: string };
		expect(cancelBody.cancelled).toBe(true);
		expect(cancelBody.workRef).toBe("W1");
		expect(store.getDelegationByWorkRef("W1")?.state).toBe("cancelled");

		await waitUntil(
			() =>
				wsEvents.some(e => {
					if (e.type !== "delegation.updated") return false;
					const d = e.delegation as BotDelegation | undefined;
					return d?.workRef === "W1" && d.state === "cancelled";
				}),
			"WS delegation.updated cancelled event",
		);
		workerW1Gate.resolve();

		// 3) Seed older active Wave-1 running run & running delegation, then >110 newer completed runs & delegations
		const olderActiveRun = store.createRun(worker.id, "message");
		store.updateRun(olderActiveRun.id, { state: "running", startedAt: Date.now() });
		const olderActiveDel = store.createDelegation(chief.id, worker.id, "Long-running Wave 1 task", "Wave 1 active");
		store.updateDelegation(olderActiveDel.id, { state: "running" });

		// Ensure all 115 terminal rows have strictly newer createdAt timestamps than the active Wave-1 rows
		await Bun.sleep(10);
		for (let i = 0; i < 115; i += 1) {
			const doneRun = store.createRun(worker.id, "message");
			store.updateRun(doneRun.id, { state: "succeeded", startedAt: Date.now(), endedAt: Date.now() });
			const doneDel = store.createDelegation(chief.id, worker.id, `Completed task ${i}`, `Done ${i}`);
			store.updateDelegation(doneDel.id, { state: "done", result: `ok-${i}` });
		}

		const bootPinnedRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(bootPinnedRes.status).toBe(200);
		const bootPinned = (await bootPinnedRes.json()) as {
			runs: BotRun[];
			delegations: BotDelegation[];
			activeCompanionCalls: BotActiveCompanionCall[];
		};
		expect(bootPinned.runs.some(r => r.id === olderActiveRun.id && r.state === "running")).toBe(true);
		expect(bootPinned.delegations.some(d => d.id === olderActiveDel.id && d.state === "running")).toBe(true);
		expect(bootPinned.activeCompanionCalls).toEqual([]);

		// 4) Trigger an in-flight companion call and verify GET /api/bootstrap exposes activeCompanionCalls
		const compRun = await runtime.sendMessage(chief.id, "RUN_COMPANION_CALL");
		await waitUntil(() => runtime.getActiveCompanionCalls().length === 1, "companion call in flight");
		await waitUntil(
			() => wsEvents.some(e => e.type === "companion.call" && e.phase === "start"),
			"WS companion.call start event",
		);

		const bootCompRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(bootCompRes.status).toBe(200);
		const bootComp = (await bootCompRes.json()) as { activeCompanionCalls: BotActiveCompanionCall[] };
		expect(bootComp.activeCompanionCalls).toHaveLength(1);
		expect(bootComp.activeCompanionCalls[0]?.fromBotId).toBe(chief.id);
		expect(bootComp.activeCompanionCalls[0]?.toBotName).toBe("MacHelper");
		expect(bootComp.activeCompanionCalls[0]?.toNodeId).toBe("mac-studio-1");
		expect(bootComp.activeCompanionCalls[0]?.label).toContain("Inspect local Xcode build");

		// Release companion call -> clears activeCompanionCalls on bootstrap
		companionGate.resolve();
		await waitUntil(() => store.getRun(compRun.id)?.state === "succeeded", "companion run completed");
		const bootAfterRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(bootAfterRes.status).toBe(200);
		const bootAfter = (await bootAfterRes.json()) as { activeCompanionCalls: BotActiveCompanionCall[] };
		expect(bootAfter.activeCompanionCalls).toEqual([]);
	});
});
