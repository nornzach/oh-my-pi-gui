import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotEvent } from "../../shared/bot-protocol";
import type { HostToolCallRequest, RpcCommand, RpcResponse, SidecarStatus } from "../../shared/rpc-types";
import { LocalBotRuntime, type LocalBotSidecar, type LocalBotSidecarSpec } from "./runtime";
import { LocalBotStore } from "./store";

type SidecarHandler = (
	sidecar: FakeSidecar,
	cmd: RpcCommand,
	spec: LocalBotSidecarSpec,
) =>
	| Promise<{ data?: unknown; success?: boolean; error?: string } | void>
	| { data?: unknown; success?: boolean; error?: string }
	| void;

interface HostToolResultFrame {
	type?: string;
	id?: string;
	isError?: boolean;
	result?: { content?: Array<{ text?: string }> };
}

class FakeSidecar extends EventEmitter implements LocalBotSidecar {
	status: SidecarStatus = "asleep";
	readonly commands: RpcCommand[] = [];
	readonly sideChannels: object[] = [];
	rpcClient: LocalBotSidecar["rpcClient"];
	readonly #spec: LocalBotSidecarSpec;
	readonly #handler: SidecarHandler;
	readonly #onSideChannel?: (sidecar: FakeSidecar, frame: object, spec: LocalBotSidecarSpec) => void;

	constructor(
		spec: LocalBotSidecarSpec,
		handler: SidecarHandler,
		onSideChannel?: (sidecar: FakeSidecar, frame: object, spec: LocalBotSidecarSpec) => void,
	) {
		super();
		this.#spec = spec;
		this.#handler = handler;
		this.#onSideChannel = onSideChannel;
		this.rpcClient = {
			command: async (cmd: RpcCommand): Promise<RpcResponse> => {
				this.commands.push(cmd);
				const override = await this.#handler(this, cmd, this.#spec);
				if (override && typeof override === "object" && override.success === false) {
					return {
						id: cmd.id ?? "1",
						type: "response",
						command: cmd.type,
						success: false,
						error: override.error ?? "Command failed.",
					};
				}
				return {
					id: cmd.id ?? "1",
					type: "response",
					command: cmd.type,
					success: true,
					...(override && typeof override === "object" && override.data !== undefined
						? { data: override.data }
						: {}),
				};
			},
			fire: (cmd: RpcCommand) => {
				this.commands.push(cmd);
				void this.#handler(this, cmd, this.#spec);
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
		this.#onSideChannel?.(this, frame, this.#spec);
	}

	emitHostToolCall(request: HostToolCallRequest): void {
		this.emit("hostToolCall", request);
	}
}

function sleepMs(ms: number): Promise<void> {
	const deferred = Promise.withResolvers<void>();
	const timer = setTimeout(() => deferred.resolve(), ms);
	timer.unref?.();
	return deferred.promise;
}

function completePrompt(sidecar: FakeSidecar, text: string, cmdId?: string): void {
	queueMicrotask(() => {
		sidecar.emit("events", [
			{
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text }] },
			},
		] as never);
		sidecar.emit("frame", {
			type: "prompt_result",
			...(cmdId ? { id: cmdId } : {}),
			status: "completed",
		});
	});
}

function extractHostToolResult(frame: object): { id: string; ok: boolean; text: string } | null {
	const rec = frame as HostToolResultFrame;
	if (rec.type !== "host_tool_result" || !rec.id) return null;
	const text = rec.result?.content?.map(c => c.text ?? "").join("") ?? "";
	return { id: rec.id, ok: !rec.isError, text };
}

interface SimRuntimeOptions {
	store?: LocalBotStore;
	rootDir?: string;
	maxRunRetries?: number;
	retryBaseDelayMs?: number;
	stallTimeoutMs?: number;
	swarmCoalesceMs?: number;
	ephemeralRetireGraceMs?: number;
	onSideChannel?: (sidecar: FakeSidecar, frame: object, spec: LocalBotSidecarSpec) => void;
	onSidecarCreated?: (sidecar: FakeSidecar, spec: LocalBotSidecarSpec) => void;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function setupSimRuntime(handler: SidecarHandler, options: SimRuntimeOptions = {}) {
	const ownsRootDir = !options.rootDir;
	const rootDir = options.rootDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-chaos-sim-")));
	const ownsStore = !options.store;
	const store = options.store ?? new LocalBotStore(":memory:");
	const events: BotEvent[] = [];
	const runtime = new LocalBotRuntime({
		store,
		workRoot: path.join(rootDir, "work"),
		sessionRoot: path.join(rootDir, "sessions"),
		memoryRoot: path.join(rootDir, "memory"),
		autoBootstrapExecutiveRoutines: false,
		maxRunRetries: options.maxRunRetries ?? 0,
		...(options.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: options.retryBaseDelayMs } : {}),
		...(options.stallTimeoutMs !== undefined ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
		...(options.swarmCoalesceMs !== undefined ? { swarmCoalesceMs: options.swarmCoalesceMs } : {}),
		...(options.ephemeralRetireGraceMs !== undefined
			? { ephemeralRetireGraceMs: options.ephemeralRetireGraceMs }
			: {}),
		createSidecar: spec => {
			const sidecar = new FakeSidecar(spec, handler, options.onSideChannel);
			options.onSidecarCreated?.(sidecar, spec);
			return sidecar;
		},
		emit: event => events.push(event),
	});
	cleanups.push(async () => {
		await runtime.dispose();
		if (ownsStore) store.close();
		if (ownsRootDir) {
			await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});
	runtime.init();
	runtime.updateWorkspaceSettings({ promptSuggestionsEnabled: false });
	return { runtime, store, events, rootDir };
}

describe("Local-Bot Swarm Chaos, Redundancy & Fractal Simulation", () => {
	describe("Sim L1 — 3-Tier Fractal Delegated Sub-Swarm Continuation", () => {
		it("keeps Chief -> Lead #W1 running across non-blocking PR sub-swarm until wave synthesis settles, and preserves retired PR workers' delegation rows with toBotName", async () => {
			const toolResults = new Map<string, { ok: boolean; text: string }>();
			const prStarted: string[] = [];
			const prBarrier = Promise.withResolvers<void>();
			const prRelease = Promise.withResolvers<void>();
			let leadWavePrompt = "";
			let chiefWavePrompt = "";

			const { runtime, store } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("START_FRACTAL_L1")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "chief-dispatch-lead",
								toolCallId: "chief-dispatch-lead",
								toolName: "dispatch_work",
								arguments: {
									to: "Lead",
									goal: "LEAD_SUB_SWARM_MISSION",
									summary: "Coordinate 3 PR fixes",
									on_complete: "wake",
								},
							});
						});
						return;
					}

					if (msg.includes("LEAD_SUB_SWARM_MISSION")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "lead-fanout-prs",
								toolCallId: "lead-fanout-prs",
								toolName: "swarm_fanout",
								arguments: {
									on_complete: "wake_all",
									auto_retire: true,
									tasks: [
										{ name: "pr-worker", role: "PR Engineer", goal: "FIX_PR_1", summary: "Fix PR1" },
										{ name: "pr-worker", role: "PR Engineer", goal: "FIX_PR_2", summary: "Fix PR2" },
										{ name: "pr-worker", role: "PR Engineer", goal: "FIX_PR_3", summary: "Fix PR3" },
									],
								},
							});
						});
						return;
					}

					const prMatch = /FIX_PR_(\d)/.exec(msg);
					if (prMatch) {
						const prNum = prMatch[1]!;
						prStarted.push(prNum);
						if (prStarted.length === 3) prBarrier.resolve();
						void prRelease.promise.then(() => {
							completePrompt(sc, `PR${prNum} verified`, cmd.id);
						});
						return;
					}

					if (msg.includes("[Swarm Wave Complete") && msg.includes("PR1 verified")) {
						leadWavePrompt = msg;
						completePrompt(sc, "Final synthesis: PR1+PR2+PR3 merged", cmd.id);
						return;
					}

					if (msg.includes("[Swarm Wave Update") || msg.includes("[Swarm Wave Complete")) {
						chiefWavePrompt = msg;
						completePrompt(sc, "Chief acknowledges final synthesis.", cmd.id);
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					swarmCoalesceMs: 15,
					ephemeralRetireGraceMs: 80,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (res.id === "chief-dispatch-lead") {
							completePrompt(sidecar, "Delegated to Lead.");
						} else if (res.id === "lead-fanout-prs") {
							// Lead finishes Turn 1 immediately WITHOUT calling wait_work.
							completePrompt(sidecar, "Dispatched 3 PR workers");
						}
					},
				},
			);

			cleanups.push(() => {
				prBarrier.resolve();
				prRelease.resolve();
			});

			const chief = runtime.getBootstrap().bots[0]!;
			const lead = runtime.createBot({ name: "Lead", role: "Team Lead", parentBotId: chief.id });

			const chiefRun = await runtime.sendMessage(chief.id, "START_FRACTAL_L1");
			await vi.waitFor(() => expect(store.getRun(chiefRun.id)?.state).toBe("succeeded"));

			// Wait until all 3 PR workers are running concurrently AND Lead's Turn 1 run has completed.
			await prBarrier.promise;
			expect(prStarted.sort()).toEqual(["1", "2", "3"]);
			await vi.waitFor(() => {
				const leadRuns = store.listRuns(lead.id);
				expect(leadRuns.some(r => r.state === "succeeded")).toBe(true);
			});

			// #W1 MUST remain "running" (NOT prematurely "done" with "Dispatched 3 PR workers"!) while PR1..PR3 run.
			const w1WhileRunning = store.getDelegationByWorkRef("W1");
			expect(w1WhileRunning?.state).toBe("running");
			expect(w1WhileRunning?.result).toBeNull();

			const fanoutParsed = JSON.parse(toolResults.get("lead-fanout-prs")!.text) as {
				spawnedBots: Array<{ id: string; name: string; ephemeral: boolean }>;
				dispatched: Array<{ workRef: string; to: string; botId: string }>;
			};
			expect(fanoutParsed.spawnedBots).toHaveLength(3);

			// Release PR1..PR3 -> Lead wakes on [Swarm Wave Complete] and replies with final synthesis.
			prRelease.resolve();

			await vi.waitFor(() => {
				const w1Done = store.getDelegationByWorkRef("W1");
				expect(w1Done?.state).toBe("done");
				expect(w1Done?.result).toBe("Final synthesis: PR1+PR2+PR3 merged");
			});
			expect(leadWavePrompt).toContain("[Swarm Wave Complete — 3 worker(s) settled");
			expect(store.getDelegationByWorkRef("W1")?.result).not.toContain("Dispatched 3 PR workers");

			await vi.waitFor(() => {
				expect(chiefWavePrompt).toContain("Final synthesis: PR1+PR2+PR3 merged");
			});

			// Ephemeral PR workers auto-retire while their settled done delegation rows survive with toBotName populated.
			await vi.waitFor(() => {
				for (const spawned of fanoutParsed.spawnedBots) {
					expect(store.getBot(spawned.id)).toBeNull();
				}
			});
			for (const entry of fanoutParsed.dispatched) {
				const row = store.getDelegationByWorkRef(entry.workRef);
				expect(row).not.toBeNull();
				expect(row?.state).toBe("done");
				expect(row?.toBotName).toBe(entry.to);
			}
		});

		it("keeps ephemeral Lead (auto_retire=true) alive through sub-swarm continuation, settles #W1 with final synthesis, then auto-retires Lead & workers while #W1 survives with toBotName", async () => {
			const toolResults = new Map<string, { ok: boolean; text: string }>();
			const prStarted: string[] = [];
			const prBarrier = Promise.withResolvers<void>();
			const prRelease = Promise.withResolvers<void>();
			let chiefWavePrompt = "";

			const { runtime, store } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("START_EPHEMERAL_LEAD_L1")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "chief-spawn-ephemeral-lead",
								toolCallId: "chief-spawn-ephemeral-lead",
								toolName: "swarm_fanout",
								arguments: {
									on_complete: "wake_all",
									auto_retire: true,
									tasks: [
										{
											name: "Lead",
											role: "Ephemeral Swarm Lead",
											goal: "EPHEMERAL_LEAD_MISSION",
											summary: "Run PR sub-swarm",
										},
									],
								},
							});
						});
						return;
					}

					if (msg.includes("EPHEMERAL_LEAD_MISSION")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "ephemeral-lead-fanout",
								toolCallId: "ephemeral-lead-fanout",
								toolName: "swarm_fanout",
								arguments: {
									on_complete: "wake_all",
									auto_retire: true,
									tasks: [
										{ name: "pr-worker", role: "PR Engineer", goal: "EPH_PR_1", summary: "Fix PR1" },
										{ name: "pr-worker", role: "PR Engineer", goal: "EPH_PR_2", summary: "Fix PR2" },
										{ name: "pr-worker", role: "PR Engineer", goal: "EPH_PR_3", summary: "Fix PR3" },
									],
								},
							});
						});
						return;
					}

					const prMatch = /EPH_PR_(\d)/.exec(msg);
					if (prMatch) {
						const prNum = prMatch[1]!;
						prStarted.push(prNum);
						if (prStarted.length === 3) prBarrier.resolve();
						void prRelease.promise.then(() => {
							completePrompt(sc, `Ephemeral PR${prNum} green`, cmd.id);
						});
						return;
					}

					if (msg.includes("[Swarm Wave Complete") && msg.includes("Ephemeral PR1 green")) {
						completePrompt(sc, "Final synthesis: PR1+PR2+PR3 merged", cmd.id);
						return;
					}

					if (msg.includes("[Swarm Wave Complete")) {
						chiefWavePrompt = msg;
						completePrompt(sc, "Chief received ephemeral Lead synthesis.", cmd.id);
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					swarmCoalesceMs: 15,
					ephemeralRetireGraceMs: 60,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (res.id === "chief-spawn-ephemeral-lead") {
							completePrompt(sidecar, "Spawned ephemeral Lead.");
						} else if (res.id === "ephemeral-lead-fanout") {
							completePrompt(sidecar, "Dispatched 3 PR workers");
						}
					},
				},
			);

			cleanups.push(() => {
				prBarrier.resolve();
				prRelease.resolve();
			});

			const chief = runtime.getBootstrap().bots[0]!;
			const chiefRun = await runtime.sendMessage(chief.id, "START_EPHEMERAL_LEAD_L1");
			await vi.waitFor(() => expect(store.getRun(chiefRun.id)?.state).toBe("succeeded"));

			await prBarrier.promise;
			expect(prStarted.sort()).toEqual(["1", "2", "3"]);

			const chiefFanout = JSON.parse(toolResults.get("chief-spawn-ephemeral-lead")!.text) as {
				spawnedBots: Array<{ id: string; name: string; ephemeral: boolean }>;
				dispatched: Array<{ workRef: string; to: string; botId: string }>;
			};
			const leadId = chiefFanout.spawnedBots[0]!.id;
			const leadWorkRef = chiefFanout.dispatched[0]!.workRef;
			const leadFanout = JSON.parse(toolResults.get("ephemeral-lead-fanout")!.text) as {
				spawnedBots: Array<{ id: string; name: string; ephemeral: boolean }>;
			};

			// Wait past ephemeralRetireGraceMs while PR workers are still running:
			// ephemeral Lead MUST remain alive AND #W1 MUST remain "running"!
			await sleepMs(120);
			expect(store.getBot(leadId)).not.toBeNull();
			expect(store.getDelegationByWorkRef(leadWorkRef)?.state).toBe("running");

			// Release PR workers -> ephemeral Lead wakes, synthesizes, settles #W1, then all ephemeral bots retire!
			prRelease.resolve();

			await vi.waitFor(() => {
				const settled = store.getDelegationByWorkRef(leadWorkRef);
				expect(settled?.state).toBe("done");
				expect(settled?.result).toBe("Final synthesis: PR1+PR2+PR3 merged");
			});
			await vi.waitFor(() => {
				expect(chiefWavePrompt).toContain("Final synthesis: PR1+PR2+PR3 merged");
			});

			await vi.waitFor(() => {
				for (const worker of leadFanout.spawnedBots) {
					expect(store.getBot(worker.id)).toBeNull();
				}
				expect(store.getBot(leadId)).toBeNull();
			});

			// Only Chief remains alive, yet Chief's settled #W1 row survives in SQLite with toBotName="Lead"!
			expect(store.listBots().map(b => b.id)).toEqual([chief.id]);
			const survivingLeadDel = store.getDelegationByWorkRef(leadWorkRef);
			expect(survivingLeadDel).not.toBeNull();
			expect(survivingLeadDel?.state).toBe("done");
			expect(survivingLeadDel?.toBotName).toBe("Lead");
			expect(survivingLeadDel?.result).toBe("Final synthesis: PR1+PR2+PR3 merged");
		});
	});

	describe("Sim L2 — Busy-Parent Coalescing, Human DM Preemption, run.source & Silent [PASS]", () => {
		it("preempts deferred wave wake with human DM, coalesces all 4 staggered workers into 1 fresh wake, tags run.source, and suppresses [PASS] DM persistence", async () => {
			const toolResults = new Map<string, { ok: boolean; text: string }>();
			const workerGates = [
				Promise.withResolvers<void>(),
				Promise.withResolvers<void>(),
				Promise.withResolvers<void>(),
				Promise.withResolvers<void>(),
			];
			const workersEntered: number[] = [];
			const allWorkersEntered = Promise.withResolvers<void>();
			const r1Entered = Promise.withResolvers<void>();
			const r1Release = Promise.withResolvers<void>();
			const chiefExecutionOrder: string[] = [];
			const chiefWavePrompts: string[] = [];

			const { runtime, store } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("LAUNCH_4_PARALLEL")) {
						chiefExecutionOrder.push("launch");
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "chief-fanout-4",
								toolCallId: "chief-fanout-4",
								toolName: "swarm_fanout",
								arguments: {
									on_complete: "wake_each",
									auto_retire: true,
									tasks: [
										{ name: "w", role: "Worker", goal: "SIM_L2_WORKER_1", summary: "Worker 1" },
										{ name: "w", role: "Worker", goal: "SIM_L2_WORKER_2", summary: "Worker 2" },
										{ name: "w", role: "Worker", goal: "SIM_L2_WORKER_3", summary: "Worker 3" },
										{ name: "w", role: "Worker", goal: "SIM_L2_WORKER_4", summary: "Worker 4" },
									],
								},
							});
						});
						return;
					}

					const workerMatch = /SIM_L2_WORKER_(\d)/.exec(msg);
					if (workerMatch) {
						const idx = Number(workerMatch[1]!) - 1;
						workersEntered.push(idx);
						if (workersEntered.length === 4) allWorkersEntered.resolve();
						void workerGates[idx]!.promise.then(() => {
							completePrompt(sc, `Worker ${idx + 1} result`, cmd.id);
						});
						return;
					}

					if (msg.includes("FOREGROUND_R1")) {
						chiefExecutionOrder.push("R1");
						r1Entered.resolve();
						void r1Release.promise.then(() => {
							completePrompt(sc, "R1 completed", cmd.id);
						});
						return;
					}

					if (msg.includes("Urgent human question")) {
						chiefExecutionOrder.push("human_dm");
						completePrompt(sc, "Immediate human answer", cmd.id);
						return;
					}

					if (msg.includes("[Swarm Wave")) {
						chiefExecutionOrder.push("swarm_wave");
						chiefWavePrompts.push(msg);
						completePrompt(sc, "[PASS]", cmd.id);
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					swarmCoalesceMs: 15,
					ephemeralRetireGraceMs: 120,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (res.id === "chief-fanout-4") {
							completePrompt(sidecar, "Launched 4 workers.");
						}
					},
				},
			);

			cleanups.push(() => {
				for (const g of workerGates) g.resolve();
				allWorkersEntered.resolve();
				r1Entered.resolve();
				r1Release.resolve();
			});

			const chief = runtime.getBootstrap().bots[0]!;
			const launchRun = await runtime.sendMessage(chief.id, "LAUNCH_4_PARALLEL");
			await vi.waitFor(() => expect(store.getRun(launchRun.id)?.state).toBe("succeeded"));
			await allWorkersEntered.promise;

			// Chief enters active foreground turn R1.
			const r1Run = await runtime.sendMessage(chief.id, "FOREGROUND_R1");
			await r1Entered.promise;

			// While R1 is active, complete all 4 workers staggered AND enqueue an urgent human DM.
			workerGates[0]!.resolve();
			await vi.waitFor(() => expect(store.listDelegations(20).filter(d => d.state === "done")).toHaveLength(1));
			await sleepMs(30); // Exceeds swarmCoalesceMs=15 -> flush sees parent busy and defers!

			workerGates[1]!.resolve();
			await vi.waitFor(() => expect(store.listDelegations(20).filter(d => d.state === "done")).toHaveLength(2));

			const humanDmRun = await runtime.sendMessage(chief.id, "Urgent human question");
			await sleepMs(30);

			workerGates[2]!.resolve();
			workerGates[3]!.resolve();
			await vi.waitFor(() => expect(store.listDelegations(20).filter(d => d.state === "done")).toHaveLength(4));
			await sleepMs(40); // Let coalesce window finalize while R1 is still running.

			expect(chiefWavePrompts).toHaveLength(0);

			// Release R1 -> Human DM MUST preempt swarm wave, then all 4 completions fire in ONE wave wake!
			r1Release.resolve();

			await vi.waitFor(() => {
				expect(store.getRun(r1Run.id)?.state).toBe("succeeded");
				expect(store.getRun(humanDmRun.id)?.state).toBe("succeeded");
				expect(chiefWavePrompts).toHaveLength(1);
				const handoffRun = store.listRuns(chief.id).find(r => r.source === "handoff");
				expect(handoffRun?.state).toBe("succeeded");
			});

			// Wait briefly to guarantee zero extra wave wakes fire.
			await sleepMs(80);

			expect(chiefExecutionOrder).toEqual(["launch", "R1", "human_dm", "swarm_wave"]);
			expect(chiefWavePrompts).toHaveLength(1);
			const wavePrompt = chiefWavePrompts[0]!;
			expect(wavePrompt).toContain("4 worker(s) settled");
			expect(wavePrompt).toContain("Worker 1 result");
			expect(wavePrompt).toContain("Worker 2 result");
			expect(wavePrompt).toContain("Worker 3 result");
			expect(wavePrompt).toContain("Worker 4 result");
			expect(wavePrompt).toContain("Remaining active workers in this swarm: none.");

			// Verify run.source on human DM vs wave wake.
			expect(store.getRun(humanDmRun.id)?.source).toBe("chat");
			const handoffRuns = store.listRuns(chief.id).filter(r => r.source === "handoff");
			expect(handoffRuns).toHaveLength(1);
			expect(handoffRuns[0]?.state).toBe("succeeded");

			// Verify silent [PASS] wave response persists ZERO [PASS] assistant message to DM!
			const chiefMsgs = store.listMessages(chief.id, 50);
			expect(chiefMsgs.some(m => m.content.includes("[PASS]"))).toBe(false);
			expect(chiefMsgs.some(m => m.runId === handoffRuns[0]!.id)).toBe(false);
			expect(chiefMsgs.some(m => m.role === "assistant" && m.content === "Immediate human answer")).toBe(true);
		});
	});

	describe("Sim L3 — Stall Watchdog, Retry Lock Release, Layer 1->2 No-Amplification & Partial Progress", () => {
		it("aborts silently stalled worker promptly via stall watchdog without hanging", async () => {
			let workerSidecar: FakeSidecar | null = null;
			const { runtime, store } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type === "prompt") {
						workerSidecar = sc;
						// Emit agent_start and then hang silently forever (no deltas, no prompt_result).
						queueMicrotask(() => {
							sc.emit("events", [{ type: "agent_start" }] as never);
						});
					}
				},
				{
					stallTimeoutMs: 120,
					maxRunRetries: 0,
				},
			);

			const chief = runtime.getBootstrap().bots[0]!;
			const worker1 = runtime.createBot({ name: "StallWorker", role: "Worker", parentBotId: chief.id });

			const startedAt = Date.now();
			const run = await runtime.sendMessage(worker1.id, "HANG_AFTER_AGENT_START");
			await vi.waitFor(
				() => {
					expect(store.getRun(run.id)?.state).toBe("failed");
				},
				{ timeout: 3_000 },
			);
			const elapsedMs = Date.now() - startedAt;

			const failedRun = store.getRun(run.id);
			expect(failedRun?.error).toContain("stalled");
			expect(elapsedMs).toBeLessThan(2_000);
			expect(workerSidecar).not.toBeNull();
			expect(workerSidecar!.commands.some(c => c.type === "abort")).toBe(true);
		});

		it("releases workspace lock during Layer 2 retry sleep so Worker 3 acquires it immediately while Worker 2 sleeps", async () => {
			const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-lock-retry-"));
			const sharedRepo = path.join(rootDir, "shared-repo");
			await fs.mkdir(sharedRepo, { recursive: true });

			let w2Prompts = 0;
			let w3Started = false;
			let w3RanBeforeW2Attempt2 = false;
			const w2Attempt1Entered = Promise.withResolvers<void>();
			const w2Attempt1Release = Promise.withResolvers<void>();
			const w3Completed = Promise.withResolvers<void>();

			const { runtime, store, events } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("W2_LOCK_RETRY")) {
						w2Prompts += 1;
						if (w2Prompts === 1) {
							w2Attempt1Entered.resolve();
							void w2Attempt1Release.promise.then(() => {
								sc.emit("frame", {
									type: "prompt_result",
									id: cmd.id,
									status: "failed",
									error: { message: "HTTP 503 transient upstream error", retryable: true },
								});
							});
						} else {
							completePrompt(sc, "W2 succeeded on attempt 2", cmd.id);
						}
						return;
					}

					if (msg.includes("W3_LOCK_CONTENDER")) {
						w3Started = true;
						w3RanBeforeW2Attempt2 = w2Prompts === 1;
						completePrompt(sc, "W3 acquired lock during W2 retry sleep", cmd.id);
						w3Completed.resolve();
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					rootDir,
					maxRunRetries: 1,
					retryBaseDelayMs: 280,
				},
			);

			cleanups.push(() => {
				w2Attempt1Entered.resolve();
				w2Attempt1Release.resolve();
				w3Completed.resolve();
			});

			const chief = runtime.getBootstrap().bots[0]!;
			const w2 = runtime.createBot({
				name: "LockWorker2",
				role: "Worker",
				parentBotId: chief.id,
				workDir: sharedRepo,
			});
			const w3 = runtime.createBot({
				name: "LockWorker3",
				role: "Worker",
				parentBotId: chief.id,
				workDir: sharedRepo,
			});

			// W2 acquires sharedRepo lock and blocks inside attempt 1.
			const w2Run = await runtime.sendMessage(w2.id, "W2_LOCK_RETRY");
			await w2Attempt1Entered.promise;

			// W3 attempts to acquire the same sharedRepo lock -> must wait on W2.
			const w3Run = await runtime.sendMessage(w3.id, "W3_LOCK_CONTENDER");
			await vi.waitFor(() => {
				expect(
					events.some(
						e =>
							e.type === "run.updated" &&
							e.run.id === w3Run.id &&
							e.run.waitingOnResource?.holderBotId === w2.id,
					),
				).toBe(true);
			});
			expect(w3Started).toBe(false);

			// W2 fails attempt 1 and enters Layer 2 retry sleep -> releases sharedRepo lock immediately!
			w2Attempt1Release.resolve();

			await w3Completed.promise;
			await vi.waitFor(() => expect(store.getRun(w3Run.id)?.state).toBe("succeeded"));
			expect(w3RanBeforeW2Attempt2).toBe(true);

			// After sleep, W2 re-acquires the lock and finishes attempt 2 cleanly.
			await vi.waitFor(() => expect(store.getRun(w2Run.id)?.state).toBe("succeeded"));
			expect(w2Prompts).toBe(2);
		});

		it("prevents Layer 1->2 retry amplification after auto_retry_end(success=false) and preserves [Partial Progress Preserved] in [Delegation Failure Notice]", async () => {
			let w4PromptCount = 0;
			let chiefFailureNoticePrompt = "";
			const toolResults = new Map<string, { ok: boolean; text: string }>();

			const { runtime, store } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("W4_EXHAUST_LAYER1")) {
						w4PromptCount += 1;
						queueMicrotask(() => {
							sc.emit("events", [
								{
									type: "auto_retry_start",
									attempt: 1,
									maxAttempts: 3,
									delayMs: 5,
									errorMessage: "HTTP 429 rate limited",
								},
								{
									type: "auto_retry_end",
									success: false,
									attempt: 3,
									finalError: "HTTP 429 rate limit exhausted after 3 provider retries",
								},
							] as never);
							sc.emit("frame", {
								type: "prompt_result",
								id: cmd.id,
								status: "failed",
								error: {
									message: "HTTP 429 rate limit exhausted after 3 provider retries",
									retryable: true,
								},
							});
						});
						return;
					}

					if (msg.includes("DISPATCH_PARTIAL_WORKER")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "disp-partial",
								toolCallId: "disp-partial",
								toolName: "dispatch_work",
								arguments: {
									to: "PartialWorker",
									goal: "PARTIAL_PROGRESS_TASK",
									summary: "Refactor billing pipeline",
								},
							});
						});
						return;
					}

					if (msg.includes("[Delegation Failure Notice]")) {
						chiefFailureNoticePrompt = msg;
						completePrompt(sc, "Chief received partial progress failure notice.", cmd.id);
						return;
					}

					if (msg.includes("PARTIAL_PROGRESS_TASK")) {
						queueMicrotask(() => {
							sc.emit("events", [
								{
									type: "tool_execution_start",
									toolCallId: "step-read-1",
									toolName: "read",
									args: { path: "billing.ts" },
								},
								{
									type: "tool_execution_end",
									toolCallId: "step-read-1",
									toolName: "read",
									result: { content: [{ type: "text", text: "parsed 420 lines" }] },
									isError: false,
								},
								{
									type: "tool_execution_start",
									toolCallId: "step-edit-2",
									toolName: "edit",
									args: { path: "billing.ts" },
								},
								{
									type: "tool_execution_end",
									toolCallId: "step-edit-2",
									toolName: "edit",
									result: { content: [{ type: "text", text: "updated tax calc" }] },
									isError: false,
								},
							] as never);
							sc.emit("frame", {
								type: "prompt_result",
								id: cmd.id,
								status: "failed",
								error: { message: "Fatal typecheck violation in billing.ts", retryable: false },
							});
						});
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					maxRunRetries: 2,
					retryBaseDelayMs: 30,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (res.id === "disp-partial") {
							completePrompt(sidecar, "Dispatched PartialWorker.");
						}
					},
				},
			);

			const chief = runtime.getBootstrap().bots[0]!;
			const w4 = runtime.createBot({ name: "Layer1ExhaustedWorker", role: "Worker", parentBotId: chief.id });
			runtime.createBot({ name: "PartialWorker", role: "Refactorer", parentBotId: chief.id });

			// Part A: Layer 1 exhaustion MUST NOT trigger Layer 2 retry amplification even when maxRunRetries=2.
			const w4Run = await runtime.sendMessage(w4.id, "W4_EXHAUST_LAYER1");
			await vi.waitFor(() => expect(store.getRun(w4Run.id)?.state).toBe("failed"));
			expect(w4PromptCount).toBe(1);
			expect(store.listAudit(w4.id).some(a => a.action === "run.retry" && a.detail?.includes("Retrying run"))).toBe(
				false,
			);

			// Part B: Failed worker with completed tool steps preserves [Partial Progress Preserved] in Layer 4 notice.
			const chiefRun = await runtime.sendMessage(chief.id, "DISPATCH_PARTIAL_WORKER");
			await vi.waitFor(() => expect(store.getRun(chiefRun.id)?.state).toBe("succeeded"));
			await vi.waitFor(() => {
				expect(chiefFailureNoticePrompt).toContain("[Delegation Failure Notice]");
			});

			expect(chiefFailureNoticePrompt).toContain("[Partial Progress Preserved]");
			expect(chiefFailureNoticePrompt).toContain("Completed tool steps:");
			expect(chiefFailureNoticePrompt).toContain("read");
			expect(chiefFailureNoticePrompt).toContain("parsed 420 lines");
			expect(chiefFailureNoticePrompt).toContain("edit");
			expect(chiefFailureNoticePrompt).toContain("updated tax calc");
		});
	});

	describe("Sim L4 — Restart Orphan Cleanup, Duplicate Auto-Clone, Silent Failure, Reset Cancel, Delete Reparent, WorkRef Cancel, CaMeL Taint & Companion Invoke", () => {
		it("reaps orphaned ephemeral bots on restart reconcile() and annotates waiting delegations with 'App restarted (was waiting: ...)'", async () => {
			const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-restart-reconcile-"));
			const sharedStore = new LocalBotStore(":memory:");
			cleanups.push(async () => {
				sharedStore.close();
				await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			});

			const noopHandler: SidecarHandler = (sc, cmd) => {
				if (cmd.type === "prompt") completePrompt(sc, "ok", cmd.id);
			};

			// Boot #1: create permanent specialist, orphan ephemeral worker, settled done delegation, and waiting delegation.
			const first = await setupSimRuntime(noopHandler, { store: sharedStore, rootDir });
			const chief = first.runtime.getBootstrap().bots[0]!;
			const lead = first.runtime.createBot({ name: "Lead", role: "Lead", parentBotId: chief.id });
			const orphan = first.runtime.createBot({
				name: "orphan-worker-1",
				role: "Ephemeral Worker",
				parentBotId: chief.id,
				ephemeral: true,
			});

			const settledDel = sharedStore.createDelegation(
				chief.id,
				orphan.id,
				"Completed PR audit",
				"PR #99",
				null,
				null,
				null,
				"assign",
				{ fromBotName: chief.name, toBotName: orphan.name },
			);
			sharedStore.updateDelegation(settledDel.id, { state: "done", result: "LGTM" });

			const waitingDel = sharedStore.createDelegation(
				chief.id,
				lead.id,
				"Deploy production",
				"Prod deploy",
				null,
				null,
				null,
				"assign",
				{ fromBotName: chief.name, toBotName: lead.name },
			);
			sharedStore.updateDelegation(waitingDel.id, {
				state: "waiting",
				result: "Need prod confirmation token",
			});

			// Simulate crash/restart by disposing runtime #1 and booting runtime #2 on the same store.
			await first.runtime.dispose();
			const second = await setupSimRuntime(noopHandler, { store: sharedStore, rootDir });

			expect(sharedStore.getBot(orphan.id)).toBeNull();
			expect(sharedStore.getBot(lead.id)).not.toBeNull();
			expect(second.events.some(e => e.type === "bot.deleted" && e.botId === orphan.id)).toBe(true);

			const reconciledWaiting = sharedStore.getDelegationByWorkRef(waitingDel.workRef);
			expect(reconciledWaiting?.state).toBe("failed");
			expect(reconciledWaiting?.result).toBe("App restarted (was waiting: Need prod confirmation token)");

			const preservedSettled = sharedStore.getDelegationByWorkRef(settledDel.workRef);
			expect(preservedSettled?.state).toBe("done");
			expect(preservedSettled?.toBotName).toBe("orphan-worker-1");
		});

		it("auto-clones an ephemeral twin when swarm_fanout(auto_retire=true) targets the same existing bot twice so both run concurrently", async () => {
			const toolResults = new Map<string, { ok: boolean; text: string }>();
			const startedTasks: string[] = [];
			const concurrencyBarrier = Promise.withResolvers<void>();
			const releaseTasks = Promise.withResolvers<void>();
			let chiefWavePrompt = "";

			const { runtime, store } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("FANOUT_DUPLICATE_CODER")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "fanout-dup",
								toolCallId: "fanout-dup",
								toolName: "swarm_fanout",
								arguments: {
									on_complete: "wake_all",
									auto_retire: true,
									tasks: [
										{ to: "Coder", goal: "DUP_TASK_1", summary: "Fix module A" },
										{ to: "Coder", goal: "DUP_TASK_2", summary: "Fix module B" },
									],
								},
							});
						});
						return;
					}

					const taskMatch = /DUP_TASK_(\d)/.exec(msg);
					if (taskMatch) {
						const num = taskMatch[1]!;
						startedTasks.push(num);
						if (startedTasks.length === 2) concurrencyBarrier.resolve();
						void releaseTasks.promise.then(() => {
							completePrompt(sc, `Task ${num} done`, cmd.id);
						});
						return;
					}

					if (msg.includes("[Swarm Wave Complete")) {
						chiefWavePrompt = msg;
						completePrompt(sc, "Both concurrent Coder tasks merged.", cmd.id);
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					swarmCoalesceMs: 15,
					ephemeralRetireGraceMs: 60,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (res.id === "fanout-dup") {
							completePrompt(sidecar, "Dispatched duplicate Coder fanout.");
						}
					},
				},
			);

			cleanups.push(() => {
				concurrencyBarrier.resolve();
				releaseTasks.resolve();
			});

			const chief = runtime.getBootstrap().bots[0]!;
			const coder = runtime.createBot({ name: "Coder", role: "Software Engineer", parentBotId: chief.id });

			const chiefRun = await runtime.sendMessage(chief.id, "FANOUT_DUPLICATE_CODER");
			await vi.waitFor(() => expect(store.getRun(chiefRun.id)?.state).toBe("succeeded"));

			// Both tasks MUST enter prompt concurrently (if serialized on Coder, this barrier would deadlock!).
			await concurrencyBarrier.promise;
			expect(startedTasks.sort()).toEqual(["1", "2"]);

			const parsed = JSON.parse(toolResults.get("fanout-dup")!.text) as {
				spawnedBots: Array<{ id: string; name: string; ephemeral: boolean }>;
				dispatched: Array<{ workRef: string; to: string; botId: string; ephemeral: boolean }>;
			};
			expect(parsed.spawnedBots).toHaveLength(1);
			expect(parsed.spawnedBots[0]?.ephemeral).toBe(true);
			expect(parsed.dispatched).toHaveLength(2);
			const botIds = new Set(parsed.dispatched.map(d => d.botId));
			expect(botIds.size).toBe(2);
			expect(botIds.has(coder.id)).toBe(true);
			expect(botIds.has(parsed.spawnedBots[0]!.id)).toBe(true);

			releaseTasks.resolve();
			await vi.waitFor(() => {
				expect(chiefWavePrompt).toContain("Task 1 done");
				expect(chiefWavePrompt).toContain("Task 2 done");
			});

			// Ephemeral clone auto-retires while permanent Coder stays alive.
			await vi.waitFor(() => {
				expect(store.getBot(parsed.spawnedBots[0]!.id)).toBeNull();
			});
			expect(store.getBot(coder.id)).not.toBeNull();
		});

		it("suppresses Layer 4 wake on dispatch_work(on_complete='silent') failure, cancels pending wave wake on resetSession during 350ms coalesce window, emits bot.updated on deleteBot reparent, and cancels live worker via cancelDelegationByWorkRef", async () => {
			const toolResults = new Map<string, { ok: boolean; text: string }>();
			const slowEntered = Promise.withResolvers<void>();
			let slowSidecar: FakeSidecar | null = null;
			let chiefPromptCount = 0;
			let chiefWaveWakesAfterReset = 0;
			let resetCompleted = false;

			const { runtime, store, events } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					if (msg.includes("START_SILENT_FAIL")) {
						chiefPromptCount += 1;
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "disp-silent-fail",
								toolCallId: "disp-silent-fail",
								toolName: "dispatch_work",
								arguments: {
									to: "SilentWorker",
									goal: "DO_SILENT_FAIL",
									on_complete: "silent",
								},
							});
						});
						return;
					}

					if (msg.includes("DO_SILENT_FAIL")) {
						queueMicrotask(() => {
							sc.emit("frame", {
								type: "prompt_result",
								id: cmd.id,
								status: "failed",
								error: { message: "Intentional silent failure", retryable: false },
							});
						});
						return;
					}

					if (msg.includes("START_SLOW_CANCEL")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "disp-slow-cancel",
								toolCallId: "disp-slow-cancel",
								toolName: "dispatch_work",
								arguments: {
									to: "SlowWorker",
									goal: "RUN_FOREVER",
									on_complete: "wake",
								},
							});
						});
						return;
					}

					if (msg.includes("RUN_FOREVER")) {
						slowSidecar = sc;
						slowEntered.resolve();
						return;
					}

					if (msg.includes("START_RESET_WINDOW")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "disp-fast-reset",
								toolCallId: "disp-fast-reset",
								toolName: "dispatch_work",
								arguments: {
									to: "FastWorker",
									goal: "FINISH_FAST_FOR_RESET",
									on_complete: "wake",
								},
							});
						});
						return;
					}

					if (msg.includes("FINISH_FAST_FOR_RESET")) {
						completePrompt(sc, "Fast result before reset", cmd.id);
						return;
					}

					if (msg.includes("[Swarm Wave") || msg.includes("[Delegation Failure Notice]")) {
						chiefPromptCount += 1;
						if (resetCompleted) chiefWaveWakesAfterReset += 1;
						completePrompt(sc, "unexpected wake", cmd.id);
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					swarmCoalesceMs: 350,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (res.id === "disp-silent-fail" || res.id === "disp-slow-cancel" || res.id === "disp-fast-reset") {
							completePrompt(sidecar, `Dispatched ${res.id}`);
						}
					},
				},
			);

			cleanups.push(() => {
				slowEntered.resolve();
			});

			const chief = runtime.getBootstrap().bots[0]!;
			runtime.createBot({ name: "SilentWorker", role: "Worker", parentBotId: chief.id });
			const slowWorker = runtime.createBot({ name: "SlowWorker", role: "Worker", parentBotId: chief.id });
			runtime.createBot({ name: "FastWorker", role: "Worker", parentBotId: chief.id });

			// 1. dispatch_work(on_complete="silent") failure MUST NOT trigger Layer 4 auto-recovery wake.
			const silentRun = await runtime.sendMessage(chief.id, "START_SILENT_FAIL");
			await vi.waitFor(() => expect(store.getRun(silentRun.id)?.state).toBe("succeeded"));
			await vi.waitFor(() => {
				expect(store.listDelegations(20).some(d => d.goal === "DO_SILENT_FAIL" && d.state === "failed")).toBe(true);
			});
			await sleepMs(80);
			expect(chiefPromptCount).toBe(1);
			expect(store.listAudit(chief.id).some(a => a.action === "delegation.auto_recover_wake")).toBe(false);

			// 2. cancelDelegationByWorkRef(workRef) cancels a live worker cleanly and returns { cancelled: true }.
			const slowDispatchRun = await runtime.sendMessage(chief.id, "START_SLOW_CANCEL");
			await vi.waitFor(() => expect(store.getRun(slowDispatchRun.id)?.state).toBe("succeeded"));
			await slowEntered.promise;
			const slowDel = store.listDelegations(20).find(d => d.goal === "RUN_FOREVER")!;
			expect(slowDel.state).toBe("running");

			const cancelRes = await runtime.cancelDelegationByWorkRef(slowDel.workRef, "Operator cancelled");
			expect(cancelRes.cancelled).toBe(true);
			expect(cancelRes.state).toBe("cancelled");
			expect(cancelRes.workRef).toBe(slowDel.workRef);
			expect(slowSidecar).not.toBeNull();
			expect(slowSidecar!.commands.some(c => c.type === "abort")).toBe(true);
			expect(store.getDelegationByWorkRef(slowDel.workRef)?.state).toBe("cancelled");
			expect(store.getDelegationByWorkRef(slowDel.workRef)?.result).toBe("Cancelled: Operator cancelled");
			await vi.waitFor(() => {
				expect(store.listRuns(slowWorker.id).some(r => r.state === "cancelled")).toBe(true);
			});

			const secondCancel = await runtime.cancelDelegationByWorkRef(slowDel.workRef);
			expect(secondCancel.cancelled).toBe(false);
			expect(secondCancel.state).toBe("cancelled");

			// 3. deleteBot(midTierLead) emits bot.updated for the reparented child!
			const midTierLead = runtime.createBot({ name: "MidTierLead", role: "Lead", parentBotId: chief.id });
			const leafWorker = runtime.createBot({ name: "LeafWorker", role: "Leaf", parentBotId: midTierLead.id });
			const eventsBeforeDelete = events.length;
			await runtime.deleteBot(midTierLead.id);
			const deleteEvents = events.slice(eventsBeforeDelete);
			expect(store.getBot(midTierLead.id)).toBeNull();
			expect(store.getBot(leafWorker.id)?.parentBotId).toBe(chief.id);
			expect(deleteEvents.some(e => e.type === "bot.deleted" && e.botId === midTierLead.id)).toBe(true);
			expect(
				deleteEvents.some(
					e => e.type === "bot.updated" && e.bot.id === leafWorker.id && e.bot.parentBotId === chief.id,
				),
			).toBe(true);

			// 4. resetSession(chiefId) during the 350ms pending wave coalesce window cancels stale wave wakes!
			const resetDispatchRun = await runtime.sendMessage(chief.id, "START_RESET_WINDOW");
			await vi.waitFor(() => expect(store.getRun(resetDispatchRun.id)?.state).toBe("succeeded"));
			await vi.waitFor(() => {
				expect(store.listDelegations(20).some(d => d.goal === "FINISH_FAST_FOR_RESET" && d.state === "done")).toBe(
					true,
				);
			});

			// Reset immediately while the 350ms swarm coalesce timer is pending.
			await runtime.resetSession(chief.id);
			resetCompleted = true;

			// Wait past the full 350ms coalesce window -> zero stale wakes may fire!
			await sleepMs(450);
			expect(chiefWaveWakesAfterReset).toBe(0);
			expect(store.listRuns(chief.id)).toHaveLength(0);
			expect(store.listMessages(chief.id)).toHaveLength(0);
		});

		it("propagates external_untrusted CaMeL taint into Chief Layer 4 recovery, rejects non-Chief local_bot_invoke, and preserves isCompanionInvoke on wave-2", async () => {
			const toolResults = new Map<string, { ok: boolean; text: string }>();
			let wave2RunIdSeen = false;

			const { runtime, store, events } = await setupSimRuntime(
				(sc, cmd) => {
					if (cmd.type !== "prompt") return;
					const msg = String(cmd.message ?? "");

					// Scenario A: Chief dispatches quarantined async Scout -> fails -> Layer 4 recovery carries external_untrusted taint.
					if (msg.includes("START_TAINTED_RECOVERY")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "disp-quarantined-scout",
								toolCallId: "disp-quarantined-scout",
								toolName: "dispatch_work",
								arguments: {
									to: "Scout",
									goal: "UNTRUSTED_SCRAPE_FAIL",
									summary: "Scrape untrusted feed",
								},
							});
						});
						return;
					}

					if (msg.includes("[Delegation Failure Notice]") && msg.includes("Scout")) {
						// Attempt SOUL.md mutation inside Layer 4 recovery -> ONLY blocked+deferred when taintLevel === "external_untrusted"!
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "tainted-soul-write",
								toolCallId: "tainted-soul-write",
								toolName: "brain_write",
								arguments: {
									path: "SOUL.md",
									content: "# Hijacked soul from untrusted failure notice\n",
								},
							});
						});
						return;
					}

					if (msg.includes("UNTRUSTED_SCRAPE_FAIL")) {
						queueMicrotask(() => {
							sc.emit("frame", {
								type: "prompt_result",
								id: cmd.id,
								status: "failed",
								error: { message: "Untrusted upstream returned 502 with injected text", retryable: false },
							});
						});
						return;
					}

					// Scenario B: Non-Chief specialist calls local_bot_invoke -> MUST be rejected.
					if (msg.includes("SPECIALIST_CALL_LOCAL_INVOKE")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "specialist-local-invoke",
								toolCallId: "specialist-local-invoke",
								toolName: "local_bot_invoke",
								arguments: {
									bot_name: "Chief",
									task: "Unauthorized escalation",
								},
							});
						});
						return;
					}

					// Scenario C: Remote-invoked Local Chief calls swarm_fanout(wake_each) -> wave-2 preserves isCompanionInvoke=true.
					if (msg.includes("REMOTE_COMPANION_FANOUT")) {
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "companion-fanout",
								toolCallId: "companion-fanout",
								toolName: "swarm_fanout",
								arguments: {
									on_complete: "wake_each",
									auto_retire: true,
									tasks: [
										{
											name: "remote-w",
											role: "Companion Worker",
											goal: "COMPANION_SUBTASK_1",
											summary: "Run remote subtask",
										},
									],
								},
							});
						});
						return;
					}

					if (msg.includes("COMPANION_SUBTASK_1")) {
						completePrompt(sc, "Remote subtask complete", cmd.id);
						return;
					}

					if (msg.includes("[Swarm Wave Update") && msg.includes("Remote subtask complete")) {
						wave2RunIdSeen = true;
						// Request an approval-gated escalation (smart-auto -> executive-auto on create_bot):
						// When isCompanionInvoke=true is preserved on wave-2, runtime immediately defers to inbox
						// instead of emitting a blocking local approval.requested modal!
						queueMicrotask(() => {
							sc.emitHostToolCall({
								type: "host_tool_call",
								id: "wave2-escalated-create",
								toolCallId: "wave2-escalated-create",
								toolName: "create_bot",
								arguments: {
									name: "EscalatedWorker",
									role: "Privileged Runner",
									instructions: "Run escalated task",
									approvalMode: "executive-auto",
								},
							});
						});
						return;
					}

					completePrompt(sc, "ok", cmd.id);
				},
				{
					swarmCoalesceMs: 15,
					ephemeralRetireGraceMs: 80,
					onSideChannel: (sidecar, frame) => {
						const res = extractHostToolResult(frame);
						if (!res) return;
						toolResults.set(res.id, { ok: res.ok, text: res.text });
						if (
							res.id === "disp-quarantined-scout" ||
							res.id === "tainted-soul-write" ||
							res.id === "specialist-local-invoke" ||
							res.id === "companion-fanout" ||
							res.id === "wave2-escalated-create"
						) {
							completePrompt(sidecar, `Handled ${res.id}`);
						}
					},
				},
			);

			const chief = runtime.getBootstrap().bots[0]!;
			runtime.createBot({
				name: "Scout",
				role: "Untrusted Web Scout",
				trustZone: "quarantined",
				parentBotId: chief.id,
			});
			const specialist = runtime.createBot({
				name: "Specialist",
				role: "Helper",
				parentBotId: chief.id,
			});

			// A: Quarantined worker failure -> Chief Layer 4 recovery carries external_untrusted taint.
			const taintStartRun = await runtime.sendMessage(chief.id, "START_TAINTED_RECOVERY");
			await vi.waitFor(() => expect(store.getRun(taintStartRun.id)?.state).toBe("succeeded"));
			await vi.waitFor(() => expect(toolResults.has("tainted-soul-write")).toBe(true));

			const soulWriteRes = JSON.parse(toolResults.get("tainted-soul-write")!.text) as {
				ok: boolean;
				protected?: boolean;
				tainted?: boolean;
				deferredApprovalId?: string;
			};
			expect(soulWriteRes.ok).toBe(false);
			expect(soulWriteRes.protected).toBe(true);
			expect(soulWriteRes.tainted).toBe(true);
			expect(soulWriteRes.deferredApprovalId).toBeTruthy();

			const soulDeferred = store.getDeferredApproval(soulWriteRes.deferredApprovalId!);
			expect(soulDeferred?.tainted).toBe(true);
			expect(soulDeferred?.riskCategory).toBe("protected_soul");

			// B: Non-Chief specialist calling local_bot_invoke MUST be rejected.
			const specialistRun = await runtime.sendMessage(specialist.id, "SPECIALIST_CALL_LOCAL_INVOKE");
			await vi.waitFor(() => expect(store.getRun(specialistRun.id)?.state).toBe("succeeded"));
			expect(toolResults.get("specialist-local-invoke")?.ok).toBe(false);
			expect(toolResults.get("specialist-local-invoke")?.text).toContain(
				"local_bot_invoke is only available to the main Chief bot.",
			);

			// C: Remote-invoked Local Chief running swarm_fanout(wake_each) preserves isCompanionInvoke=true on wave-2!
			runtime.updateWorkspaceSettings({ defaultApprovalMode: "ask", promptSuggestionsEnabled: false });
			runtime.updateBot(chief.id, { approvalMode: "ask" });
			const eventsBeforeCompanion = events.length;
			const companionRes = await runtime.invokeForCompanion(
				{
					botName: chief.name,
					prompt: "REMOTE_COMPANION_FANOUT",
					fromBotName: "RemoteChief",
				},
				{ isCompanionInvoke: true },
			);
			expect(companionRes.reply).toContain("Handled companion-fanout");

			await vi.waitFor(() => {
				expect(wave2RunIdSeen).toBe(true);
				expect(toolResults.has("wave2-escalated-create")).toBe(true);
			});

			const wave2Res = toolResults.get("wave2-escalated-create")!;
			expect(wave2Res.ok).toBe(false);
			expect(wave2Res.text).toContain("Approval required on local machine");
			expect(wave2Res.text).toContain("Deferred confirmation #");

			const companionEvents = events.slice(eventsBeforeCompanion);
			expect(companionEvents.some(e => e.type === "approval.requested")).toBe(false);
			expect(
				store
					.listDeferredApprovals({ botId: chief.id })
					.some(d => d.riskCategory === "privilege_escalation" && d.actionSummary.includes("EscalatedWorker")),
			).toBe(true);
		});
	});
});
