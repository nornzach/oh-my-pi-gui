import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BRANCH_NOTE } from "../../shared/bot-core/branch-handoff";
import type { BotEvent, BotMessage, BotRun, BotThread } from "../../shared/bot-protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { BotHostSupervisor, ExecSession } from "./supervisor-client";

class FakeOmpSession implements ExecSession {
	#onFrame: ((frame: Record<string, unknown>) => void) | null = null;
	closed = false;
	readonly sent: Array<Record<string, unknown>> = [];
	readonly executedPrompts: string[] = [];
	sessionCounter = 0;
	currentSessionFile = "/tmp/sess-chat.jsonl";
	tokensUsed = 160_000;
	contextWindow = 200_000;
	tokensAfterCompact = 52_000;
	compactCalls = 0;
	failNextCompactError: string | null = null;
	rejectSteerUnsupported = false;
	failNextSteerError: string | null = null;
	holdNextSteer = false;
	#heldSteerRelease: ((failError?: string) => void) | null = null;
	onPromptStart: ((msg: string, session: FakeOmpSession) => void) | null = null;
	holdPrompt = false;
	#heldPromptRelease: (() => void) | null = null;

	attach(onFrame: (frame: Record<string, unknown>) => void): void {
		this.closed = false;
		this.#onFrame = onFrame;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	isAttached(): boolean {
		return this.#onFrame !== null && !this.closed;
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame?.(frame);
	}

	releaseHeldPrompt(): void {
		const fn = this.#heldPromptRelease;
		this.#heldPromptRelease = null;
		fn?.();
	}

	releaseHeldSteer(failError?: string): void {
		const fn = this.#heldSteerRelease;
		this.#heldSteerRelease = null;
		fn?.(failError);
	}

	send(frame: object): void {
		const record = frame as Record<string, unknown>;
		this.sent.push(record);
		const id = typeof record.id === "string" ? record.id : undefined;
		const type = record.type;

		if (type === "get_state") {
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: {
						sessionFile: this.currentSessionFile,
						model: { id: "claude-sonnet-4", provider: "anthropic", contextWindow: this.contextWindow },
						contextUsage: {
							tokens: this.tokensUsed,
							contextWindow: this.contextWindow,
							percent: Math.round((this.tokensUsed / this.contextWindow) * 100),
						},
					},
				}),
			);
			return;
		}
		if (type === "get_context_report") {
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: {
						contextWindow: this.contextWindow,
						breakdown: {
							contextWindow: this.contextWindow,
							usedTokens: this.tokensUsed,
							systemPromptTokens: 4_000,
							systemToolsTokens: 10_000,
							systemContextTokens: 6_000,
							messagesTokens: Math.max(0, this.tokensUsed - 20_000),
						},
					},
				}),
			);
			return;
		}
		if (type === "compact") {
			this.compactCalls += 1;
			if (this.failNextCompactError) {
				const err = this.failNextCompactError;
				queueMicrotask(() => this.emit({ type: "response", id, success: false, error: err }));
				return;
			}
			queueMicrotask(() => {
				this.tokensUsed = this.tokensAfterCompact;
				this.emit({ type: "response", id, success: true, data: { ok: true } });
			});
			return;
		}
		if (type === "new_session") {
			this.sessionCounter += 1;
			this.currentSessionFile = `/tmp/sess-branch-${this.sessionCounter}.jsonl`;
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: {} }));
			return;
		}
		if (type === "switch_session") {
			if (typeof record.sessionPath === "string") {
				this.currentSessionFile = record.sessionPath;
			}
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: {} }));
			return;
		}
		if (type === "get_session_stats") {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { totalTokens: 0, cost: 0 } }));
			return;
		}
		if (type === "steer") {
			if (this.holdNextSteer) {
				this.holdNextSteer = false;
				this.#heldSteerRelease = (failError?: string) => {
					if (failError) {
						this.emit({ type: "response", id, success: false, error: failError });
					} else {
						this.emit({ type: "response", id, success: true, data: { steered: true } });
					}
				};
				return;
			}
			if (this.failNextSteerError) {
				const err = this.failNextSteerError;
				this.failNextSteerError = null;
				queueMicrotask(() => this.emit({ type: "response", id, success: false, error: err }));
				return;
			}
			if (this.rejectSteerUnsupported) {
				queueMicrotask(() => this.emit({ type: "response", id, success: false, error: "Unknown command: steer" }));
				return;
			}
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { steered: true } }));
			return;
		}
		if (type === "follow_up") {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { queued: true } }));
			return;
		}
		if (type === "prompt") {
			const msg = typeof record.message === "string" ? record.message : "";
			this.executedPrompts.push(msg);
			this.onPromptStart?.(msg, this);
			const reply = msg.includes(BRANCH_NOTE)
				? `Branch reply [${this.currentSessionFile}]: ${msg.split("\n").pop() ?? msg}`
				: `Main reply: ${msg}`;
			const finishPrompt = () => {
				this.emit({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: reply }],
					},
				});
				this.emit({ type: "prompt_result", id, status: "completed" });
				this.emit({ type: "session_settled" });
			};
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: {} });
				if (this.holdPrompt) {
					this.#heldPromptRelease = finishPrompt;
					return;
				}
				finishPrompt();
			});
			return;
		}
		if (id) {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: {} }));
		}
	}

	close(): void {
		this.closed = true;
		this.#onFrame = null;
	}
}

function createFakeSupervisor(
	sessionFactory: (botId: string) => FakeOmpSession,
	onConnectExec?: (botId: string) => void,
): BotHostSupervisor {
	return {
		backend: "native" as const,
		getContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		createContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		ensureContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		startContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		stopContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "stopped" as const,
			vncPort: null,
		}),
		restartContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		recreateContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		deleteContainer: async () => {},
		inspectContainer: async (botId: string) => ({
			botId,
			containerId: `c-${botId}`,
			name: `omp-bot-${botId}`,
			state: "running" as const,
			vncPort: null,
		}),
		statsContainer: async () => null,
		connectExec: async (
			bot: { id: string },
			_routineToken: unknown,
			onFrame: (frame: Record<string, unknown>) => void,
		) => {
			onConnectExec?.(bot.id);
			const session = sessionFactory(bot.id);
			session.attach(onFrame);
			return session;
		},
		command: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
		readFile: async () => new Uint8Array(),
		writeFile: async () => {},
		listFiles: async () => [],
		deleteFile: async () => {},
		applySeedBundle: async () => ({ ok: true }),
		extractWorkspace: async () => new Uint8Array(),
		resetSessions: async () => {},
	} as unknown as BotHostSupervisor;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

describe("Batch F (M12 & M13): Cache-Expiry Pre-Compaction & Foreground Queue Controls", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			await fn?.();
		}
	});

	function createHarness(options?: { maxCachedSessions?: number; holdEphemeralPrompts?: boolean }) {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-f-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bots.db"));
		cleanups.push(() => store.close());
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: false });

		const events = new BotEventBus();
		const capturedEvents: BotEvent[] = [];
		cleanups.push(events.subscribe((ev: BotEvent) => capturedEvents.push(ev)));

		const sessions = new Map<string, FakeOmpSession>();
		const ephemeralSessions: FakeOmpSession[] = [];
		const connectExecCounts = new Map<string, number>();
		const getSession = (botId: string): FakeOmpSession => {
			let sess = sessions.get(botId);
			if (!sess) {
				sess = new FakeOmpSession();
				sessions.set(botId, sess);
			}
			return sess;
		};
		const allocSession = (botId: string): FakeOmpSession => {
			const primary = getSession(botId);
			if (primary.isAttached()) {
				const ephemeral = new FakeOmpSession();
				if (options?.holdEphemeralPrompts) {
					ephemeral.holdPrompt = true;
				}
				ephemeralSessions.push(ephemeral);
				return ephemeral;
			}
			return primary;
		};

		const runtime = new BotRuntime(
			store,
			createFakeSupervisor(allocSession, botId => {
				connectExecCounts.set(botId, (connectExecCounts.get(botId) ?? 0) + 1);
			}),
			events,
			{
				dataDir: tmpDir,
				hostBackend: "native",
				...(options?.maxCachedSessions !== undefined ? { maxCachedSessions: options.maxCachedSessions } : {}),
			},
		);
		cleanups.push(() => runtime.dispose());

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(() => host.stop());

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const authHeaders = {
			Authorization: `Bearer ${host.pairing.token}`,
			"Content-Type": "application/json",
		};

		return {
			store,
			events,
			capturedEvents,
			getSession,
			ephemeralSessions,
			connectExecCounts,
			runtime,
			baseUrl,
			authHeaders,
		};
	}

	function installClockOffset() {
		const origNow = Date.now;
		let offsetMs = 0;
		Date.now = () => origNow() + offsetMs;
		cleanups.push(() => {
			Date.now = origNow;
		});
		return {
			advance(ms: number) {
				offsetMs += ms;
			},
		};
	}

	it("M12: triggers silent cache-expiry pre-compaction inside the warm window without creating chat messages", async () => {
		const clock = installClockOffset();
		const { store, capturedEvents, getSession, runtime, baseUrl, authHeaders } = createHarness();
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const quarantinedBot = await runtime.createBot({
			name: "Sandboxed",
			model: "anthropic/claude-sonnet-4",
			trustZone: "quarantined",
		});

		const session = getSession(bot.id);
		session.tokensUsed = 160_000; // 80% >= 75%
		session.tokensAfterCompact = 48_000;

		const run1 = await runtime.sendMessage(bot.id, "Analyze production metrics");
		await waitUntil(() => store.getRun(run1.id)?.state === "succeeded", 3_000, "run1 succeeded");
		await waitUntil(() => (runtime.getContextUsageMap()[bot.id]?.percent ?? 0) >= 75, 2_000, "usage updated");

		const msgsBefore = store.listMessages(bot.id);
		expect(msgsBefore).toHaveLength(2);
		const now = Date.now();

		// 1) Too fresh (+2m < 4m Anthropic 5m minIdleMs): MUST NOT trigger
		const freshResult = await runtime.runCacheExpiryCompactionSweep(now + 2 * 60_000);
		expect(freshResult).toEqual([]);
		expect(session.compactCalls).toBe(0);

		// 1b) Past Anthropic 5m warm window (+6m > 5.5m maxIdleMs): cache already cold -> MUST NOT trigger
		const expiredAnthropic = await runtime.runCacheExpiryCompactionSweep(now + 6 * 60_000);
		expect(expiredAnthropic).toEqual([]);
		expect(session.compactCalls).toBe(0);

		// 2) Warm pre-expiry window for Anthropic 5m (+4.5m inside [4m, 5.5m]): triggers silent compact RPC!
		capturedEvents.length = 0;
		const sweepResult = await runtime.runCacheExpiryCompactionSweep(now + 4.5 * 60_000);
		expect(sweepResult).toEqual([bot.id]);
		expect(session.compactCalls).toBe(1);

		// Zero chat messages added, zero unread bumps, bot.context.updated emitted with lastCompactedAt & lastSavedTokens!
		expect(store.listMessages(bot.id)).toHaveLength(2);
		const usageAfter = runtime.getContextUsageMap()[bot.id];
		expect(usageAfter?.tokensUsed).toBe(48_000);
		expect(usageAfter?.lastCompactedAt).toBeTypeOf("number");
		expect(usageAfter?.lastSavedTokens).toBe(112_000);
		expect(
			capturedEvents.some(
				e => e.type === "bot.context.updated" && e.botId === bot.id && e.usage.lastSavedTokens === 112_000,
			),
		).toBe(true);

		// 3) Verify runPeriodicMaintenance invokes cache-expiry compaction sweep after cooldown + new activity (and skips quarantined bots)
		clock.advance(16 * 60_000);
		session.tokensUsed = 158_000;
		session.tokensAfterCompact = 44_000;
		const run2 = await runtime.sendMessage(bot.id, "Follow up on latency");
		await waitUntil(() => store.getRun(run2.id)?.state === "succeeded", 3_000, "run2 succeeded");
		const qRun = await runtime.sendMessage(quarantinedBot.id, "Quarantined turn");
		await waitUntil(() => store.getRun(qRun.id)?.state === "succeeded", 3_000, "quarantined run succeeded");

		const tRun2 = Date.now();
		await runtime.runPeriodicMaintenance(tRun2 + 4.5 * 60_000);
		expect(session.compactCalls).toBe(2);
		expect(getSession(quarantinedBot.id).compactCalls).toBe(0);

		// 3b) M12 P2 #10: runManual (source === "manual") MUST NOT record activity for cache-expiry compaction!
		const manualBot = await runtime.createBot({ name: "ManualOnly", model: "anthropic/claude-sonnet-4" });
		const manualSess = getSession(manualBot.id);
		manualSess.tokensUsed = 160_000;
		manualSess.tokensAfterCompact = 40_000;
		const manualRun = await runtime.runManual(manualBot.id, "One-off manual check");
		await waitUntil(() => store.getRun(manualRun.id)?.state === "succeeded", 3_000, "manual run succeeded");
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now() + 4.5 * 60_000)).toEqual([]);
		expect(manualSess.compactCalls).toBe(0);

		// 4) Bootstrap advertises both Batch F capabilities
		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(bootRes.status).toBe(200);
		const bootBody = (await bootRes.json()) as { capabilities: string[] };
		expect(bootBody.capabilities).toContain("cache-expiry-compaction");
		expect(bootBody.capabilities).toContain("queue-controls");
	});

	it("M12: trips circuit breaker after 2 ineffective compactions or 2 failures, and resets on model switch or resetSession", async () => {
		const clock = installClockOffset();
		const { store, getSession, runtime } = createHarness();
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const session = getSession(bot.id);

		// Part A: post-compaction usage stays >= 75% across 2 consecutive sweeps -> breaker trips
		session.tokensUsed = 160_000; // 80%
		session.tokensAfterCompact = 154_000; // 77% (still >= 75% ineffective floor)

		const r1 = await runtime.sendMessage(bot.id, "Turn 1");
		await waitUntil(() => store.getRun(r1.id)?.state === "succeeded", 3_000, "turn 1");

		// Sweep 1 inside Anthropic 5m warm window [4m, 5.5m] (ineffective #1)
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([bot.id]);
		expect(session.compactCalls).toBe(1);

		// New activity + Sweep 2 past 10m cooldown (ineffective #2 -> trips circuit breaker)
		clock.advance(11 * 60_000);
		session.tokensUsed = 158_000;
		const r2 = await runtime.sendMessage(bot.id, "Turn 2");
		await waitUntil(() => store.getRun(r2.id)?.state === "succeeded", 3_000, "turn 2");
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([bot.id]);
		expect(session.compactCalls).toBe(2);

		// New activity + Sweep 3 -> skipped because circuit breaker tripped!
		clock.advance(11 * 60_000);
		session.tokensUsed = 164_000;
		const r3 = await runtime.sendMessage(bot.id, "Turn 3");
		await waitUntil(() => store.getRun(r3.id)?.state === "succeeded", 3_000, "turn 3");
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([]);
		expect(session.compactCalls).toBe(2);

		// Switching model via updateBot clears the circuit breaker!
		clock.advance(11 * 60_000);
		session.tokensAfterCompact = 50_000;
		await runtime.updateBot(bot.id, { model: "anthropic/claude-opus-4-1m" });
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([bot.id]);
		expect(session.compactCalls).toBe(3);
		expect(runtime.getContextUsageMap()[bot.id]?.tokensUsed).toBe(50_000);

		// Part B: 2 consecutive compact failures trip breaker, and resetSession() clears it!
		await runtime.resetSession(bot.id);
		session.compactCalls = 0;
		session.tokensUsed = 162_000;
		session.failNextCompactError = "Synthetic compact RPC failure";

		const f1 = await runtime.sendMessage(bot.id, "Fail turn 1");
		await waitUntil(() => store.getRun(f1.id)?.state === "succeeded", 3_000, "fail turn 1");
		const tf = Date.now();
		// Idle > 5.5m (Anthropic 5m cache already cold) does not trigger compaction
		expect(await runtime.runCacheExpiryCompactionSweep(tf + 6 * 60_000)).toEqual([]);
		expect(session.compactCalls).toBe(0);

		// Failure #1 inside Anthropic 5m warm window [4m, 5.5m]
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([]);
		expect(session.compactCalls).toBe(1);

		// Failure #2 after cooldown -> trips circuit breaker
		clock.advance(11 * 60_000);
		const f2 = await runtime.sendMessage(bot.id, "Fail turn 2");
		await waitUntil(() => store.getRun(f2.id)?.state === "succeeded", 3_000, "fail turn 2");
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([]);
		expect(session.compactCalls).toBe(2);

		// 3rd sweep skipped due to tripped circuit breaker (compactCalls stays 2!)
		clock.advance(11 * 60_000);
		const f3 = await runtime.sendMessage(bot.id, "Fail turn 3");
		await waitUntil(() => store.getRun(f3.id)?.state === "succeeded", 3_000, "fail turn 3");
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([]);
		expect(session.compactCalls).toBe(2);

		// resetSession() clears the circuit breaker!
		await runtime.resetSession(bot.id);
		session.failNextCompactError = null;
		session.tokensUsed = 160_000;
		session.tokensAfterCompact = 40_000;

		const recoveredRun = await runtime.sendMessage(bot.id, "Fresh turn after reset");
		await waitUntil(() => store.getRun(recoveredRun.id)?.state === "succeeded", 3_000, "recovered turn");
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([bot.id]);
		expect(session.compactCalls).toBe(3);
		expect(runtime.getContextUsageMap()[bot.id]?.tokensUsed).toBe(40_000);
	});

	it("M13: supports inline queued edit (PATCH /api/runs/:id/queued), reorder persistence & actual execution order (POST /api/bots/:id/queue/reorder)", async () => {
		const { store, capturedEvents, getSession, runtime, baseUrl, authHeaders } = createHarness();
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const session = getSession(bot.id);

		// Hold Run 1 while enqueuing Run 2 ("Task B") and Run 3 ("Task C")
		session.holdPrompt = true;
		const run1 = await runtime.sendMessage(bot.id, "Task A");
		await waitUntil(() => session.executedPrompts.some(p => p.includes("Task A")), 3_000, "run1 prompt delivered");
		expect(store.getRun(run1.id)?.state).toBe("running");
		const run2 = await runtime.sendMessage(bot.id, "Task B");
		const run3 = await runtime.sendMessage(bot.id, "Task C");
		expect(store.getRun(run2.id)?.state).toBe("queued");
		expect(store.getRun(run3.id)?.state).toBe("queued");

		// 1) Inline edit Run 2 -> "Task B (edited)" and emit message.updated
		capturedEvents.length = 0;
		const editRes = await fetch(`${baseUrl}/api/runs/${run2.id}/queued`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ content: "Task B (edited)" }),
		});
		expect(editRes.status).toBe(200);
		const editBody = (await editRes.json()) as { run: BotRun; message: BotMessage | null };
		expect(editBody.run.id).toBe(run2.id);
		expect(editBody.message?.content).toBe("Task B (edited)");
		expect(
			capturedEvents.some(
				e => e.type === "message.updated" && e.message.runId === run2.id && e.message.content === "Task B (edited)",
			),
		).toBe(true);
		expect(store.listQueuedRuns(bot.id).find(q => q.runId === run2.id)?.prompt).toBe("Task B (edited)");

		// 2) Reorder queue to [run3.id, run2.id] -> emit queue.reordered & persist position
		capturedEvents.length = 0;
		const reorderRes = await fetch(`${baseUrl}/api/bots/${bot.id}/queue/reorder`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ runIds: [run3.id, run2.id] }),
		});
		expect(reorderRes.status).toBe(200);
		const reorderBody = (await reorderRes.json()) as { runIds: string[] };
		expect(reorderBody.runIds).toEqual([run3.id, run2.id]);
		expect(
			capturedEvents.some(
				e =>
					e.type === "queue.reordered" &&
					e.botId === bot.id &&
					e.threadId === null &&
					e.runIds.join(",") === `${run3.id},${run2.id}`,
			),
		).toBe(true);

		// Verified in SQLite queued_runs.position (0-based) and exposed via getRun() & listRuns() queueOrder
		const persistedOrder = store.listQueuedRuns(bot.id);
		expect(persistedOrder.map(q => q.runId)).toEqual([run3.id, run2.id]);
		expect(persistedOrder.map(q => q.position)).toEqual([0, 1]);
		expect(store.getRun(run3.id)?.queueOrder).toBe(0);
		expect(store.getRun(run2.id)?.queueOrder).toBe(1);
		const listedRuns = store.listRuns(bot.id);
		expect(listedRuns.find(r => r.id === run3.id)?.queueOrder).toBe(0);
		expect(listedRuns.find(r => r.id === run2.id)?.queueOrder).toBe(1);

		// Editing a reordered queued run preserves its 0-based queueOrder in the returned run & getRun()
		const reEditRes = await fetch(`${baseUrl}/api/runs/${run2.id}/queued`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ content: "Task B (edited)" }),
		});
		expect(reEditRes.status).toBe(200);
		const reEditBody = (await reEditRes.json()) as { run: BotRun; message: BotMessage | null };
		expect(reEditBody.run.queueOrder).toBe(1);
		expect(store.getRun(run2.id)?.queueOrder).toBe(1);

		// 3) Release Run 1 and verify actual execution order: Task C executes BEFORE Task B (edited)!
		session.holdPrompt = false;
		session.releaseHeldPrompt();
		await waitUntil(
			() => store.getRun(run2.id)?.state === "succeeded" && store.getRun(run3.id)?.state === "succeeded",
			3_000,
			"queued runs drained",
		);

		expect(session.executedPrompts.length).toBe(3);
		expect(session.executedPrompts[0]).toContain("Task A");
		expect(session.executedPrompts[1]).toContain("Task C");
		expect(session.executedPrompts[2]).toContain("Task B (edited)");
	});

	it("M13: supports steering active run with queuedRunId (and follow_up fallback) and fork-to-branch (POST /api/runs/:id/fork-branch)", async () => {
		const { store, capturedEvents, getSession, runtime, baseUrl, authHeaders } = createHarness();
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const session = getSession(bot.id);

		// Seed a completed turn so main DM has a latest completed message to anchor branches on
		const seedRun = await runtime.sendMessage(bot.id, "Initial architecture note");
		await waitUntil(() => store.getRun(seedRun.id)?.state === "succeeded", 3_000, "seed run succeeded");
		const seedMsgs = store.listMessages(bot.id);
		expect(seedMsgs).toHaveLength(2);
		const latestCompletedMsg = seedMsgs[1]!;
		expect(latestCompletedMsg.role).toBe("assistant");

		// Start Run 1 and hold it active while enqueuing Run 2 ("Task B") and Run 3 ("Task C")
		session.holdPrompt = true;
		const run1 = await runtime.sendMessage(bot.id, "Long active task");
		await waitUntil(() => session.executedPrompts.some(p => p.includes("Long active task")), 3_000, "run1 active");
		const run2 = await runtime.sendMessage(bot.id, "Task B");
		const run3 = await runtime.sendMessage(bot.id, "Task C");

		// Edit Run 2 to "Task B (edited)"
		const editRes = await fetch(`${baseUrl}/api/runs/${run2.id}/queued`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ content: "Task B (edited)" }),
		});
		expect(editRes.status).toBe(200);

		// Steer active Run 1 with queued Run 3 -> removes Run 3 from queue & delivers { type: "steer" } RPC
		capturedEvents.length = 0;
		const steerRes = await fetch(`${baseUrl}/api/bots/${bot.id}/steer`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ queuedRunId: run3.id }),
		});
		expect(steerRes.status).toBe(200);
		const steerBody = (await steerRes.json()) as {
			ok: boolean;
			steeredRunId: string;
			removedQueuedRunId: string | null;
		};
		expect(steerBody).toEqual({
			ok: true,
			steeredRunId: run1.id,
			removedQueuedRunId: run3.id,
		});
		expect(store.listQueuedRuns(bot.id).some(q => q.runId === run3.id)).toBe(false);
		expect(store.getRun(run3.id)?.state).toBe("cancelled");
		expect(store.getRun(run3.id)?.error).toBe("Steered into active run");
		expect(
			capturedEvents.some(e => e.type === "run.updated" && e.run.id === run3.id && e.run.state === "cancelled"),
		).toBe(true);
		const steerFrame = session.sent.find(f => f.type === "steer" && f.message === "Task C");
		expect(steerFrame).toBeTruthy();

		// Fallback to { type: "follow_up" } when sidecar reports steer unsupported
		session.rejectSteerUnsupported = true;
		const fallbackRes = await fetch(`${baseUrl}/api/bots/${bot.id}/steer`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ message: "Use fallback steering" }),
		});
		expect(fallbackRes.status).toBe(200);
		const followUpFrame = session.sent.find(f => f.type === "follow_up" && f.message === "Use fallback steering");
		expect(followUpFrame).toBeTruthy();
		session.rejectSteerUnsupported = false;

		// Fork Run 2 ("Task B (edited)") to a new isolated branch thread
		const origRun2Msg = store.listMessages(bot.id).find(m => m.runId === run2.id && m.role === "user");
		expect(origRun2Msg).toBeTruthy();
		capturedEvents.length = 0;
		const forkRes = await fetch(`${baseUrl}/api/runs/${run2.id}/fork-branch`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ title: "Branch Task B" }),
		});
		expect(forkRes.status).toBe(200);
		const forkBody = (await forkRes.json()) as {
			thread: BotThread;
			messages: BotMessage[];
			run: BotRun;
			message: BotMessage;
		};
		expect(forkBody.thread.title).toBe("Branch Task B");
		expect(forkBody.thread.branchMessageId).toBe(latestCompletedMsg.id);
		expect(forkBody.messages).toHaveLength(2);
		expect(forkBody.message.content).toBe("Task B (edited)");
		expect(forkBody.message.threadId).toBe(forkBody.thread.id);
		expect(forkBody.run.threadId).toBe(forkBody.thread.id);

		// Old Run 2 on main DM is cancelled, removed from queue, and its placeholder user message deleted with message.deleted event
		expect(store.getRun(run2.id)?.state).toBe("cancelled");
		expect(store.listQueuedRuns(bot.id).some(q => q.runId === run2.id)).toBe(false);
		expect(store.listMessages(bot.id).some(m => m.runId === run2.id)).toBe(false);
		expect(
			capturedEvents.some(
				e =>
					e.type === "message.deleted" &&
					e.botId === bot.id &&
					e.messageId === origRun2Msg!.id &&
					e.threadId === null &&
					e.runId === run2.id,
			),
		).toBe(true);
		expect(
			capturedEvents.some(e => e.type === "run.updated" && e.run.id === run2.id && e.run.state === "cancelled"),
		).toBe(true);

		// Release Run 1 and wait for both main Run 1 and forked branch run to complete
		session.holdPrompt = false;
		session.releaseHeldPrompt();
		await waitUntil(
			() => store.getRun(run1.id)?.state === "succeeded" && store.getRun(forkBody.run.id)?.state === "succeeded",
			3_000,
			"run1 and forked branch run completed",
		);

		// Branch thread received isolated execution of "Task B (edited)" with BRANCH_NOTE handoff!
		const branchMsgs = store.listMessages(bot.id, 50, undefined, forkBody.thread.id);
		expect(branchMsgs).toHaveLength(4);
		expect(branchMsgs[2]?.role).toBe("user");
		expect(branchMsgs[2]?.content).toBe("Task B (edited)");
		expect(branchMsgs[3]?.role).toBe("assistant");
		expect(branchMsgs[3]?.content).toContain("Branch reply");
		expect(branchMsgs[3]?.content).toContain("Task B (edited)");

		// Main DM contains ZERO Task B messages (100% isolated), AND steered + direct-steer user messages
		// are reparented/persisted onto run1 so they sort strictly BEFORE run1's assistant reply on reload!
		const finalMainMsgs = store.listMessages(bot.id);
		expect(finalMainMsgs.some(m => m.content.includes("Task B"))).toBe(false);
		const run1ReplyIdx = finalMainMsgs.findIndex(m => m.runId === run1.id && m.role === "assistant");
		const steeredRun3Idx = finalMainMsgs.findIndex(
			m => m.runId === run1.id && m.role === "user" && m.content === "Task C",
		);
		const directSteerIdx = finalMainMsgs.findIndex(
			m => m.runId === run1.id && m.role === "user" && m.content === "Use fallback steering",
		);
		expect(run1ReplyIdx).toBeGreaterThan(-1);
		expect(steeredRun3Idx).toBeGreaterThan(-1);
		expect(directSteerIdx).toBeGreaterThan(-1);
		expect(steeredRun3Idx).toBeLessThan(run1ReplyIdx);
		expect(directSteerIdx).toBeLessThan(run1ReplyIdx);
	});

	it("M12 (#8): skips evicted/non-chat live sessions without cold-booting, and resets tripped breaker when default-model bot switches model", async () => {
		const clock = installClockOffset();
		const { store, getSession, connectExecCounts, runtime } = createHarness({ maxCachedSessions: 1 });
		const evictedBot = await runtime.createBot({ name: "EvictedBot", model: "anthropic/claude-sonnet-4" });
		const defaultModelBot = await runtime.createBot({ name: "DefaultModelBot", model: "" });

		// 1) Run a DM turn on evictedBot with high context usage (>= 75%), then run defaultModelBot to LRU-evict evictedBot's live session!
		const evictedSess = getSession(evictedBot.id);
		evictedSess.tokensUsed = 160_000;
		evictedSess.tokensAfterCompact = 48_000;
		const rEvict = await runtime.sendMessage(evictedBot.id, "High-context turn on evictedBot");
		await waitUntil(() => store.getRun(rEvict.id)?.state === "succeeded", 3_000, "evictedBot turn");
		expect(connectExecCounts.get(evictedBot.id)).toBe(1);

		const defaultSess = getSession(defaultModelBot.id);
		defaultSess.tokensUsed = 160_000;
		defaultSess.tokensAfterCompact = 154_000; // ineffective (>= 75%)
		const rDef1 = await runtime.sendMessage(defaultModelBot.id, "Default-model turn 1");
		await waitUntil(() => store.getRun(rDef1.id)?.state === "succeeded", 3_000, "defaultModelBot turn 1");

		// Sweep in default warm window [4.5m, 9.5m] (+6m): evictedBot MUST be skipped without cold-booting; defaultModelBot compacts (ineffective #1)
		clock.advance(6 * 60_000);
		const sweep1 = await runtime.runCacheExpiryCompactionSweep(Date.now());
		expect(sweep1).toEqual([defaultModelBot.id]);
		expect(connectExecCounts.get(evictedBot.id)).toBe(1);
		expect(evictedSess.compactCalls).toBe(0);
		expect(defaultSess.compactCalls).toBe(1);

		// 2) Trip circuit breaker on default-model ("") bot via 2nd ineffective compaction
		clock.advance(11 * 60_000);
		defaultSess.tokensUsed = 158_000;
		const rDef2 = await runtime.sendMessage(defaultModelBot.id, "Default-model turn 2");
		await waitUntil(() => store.getRun(rDef2.id)?.state === "succeeded", 3_000, "defaultModelBot turn 2");
		clock.advance(6 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([defaultModelBot.id]);
		expect(defaultSess.compactCalls).toBe(2);

		// 3rd sweep skipped because breaker is tripped!
		clock.advance(11 * 60_000);
		defaultSess.tokensUsed = 164_000;
		const rDef3 = await runtime.sendMessage(defaultModelBot.id, "Default-model turn 3");
		await waitUntil(() => store.getRun(rDef3.id)?.state === "succeeded", 3_000, "defaultModelBot turn 3");
		clock.advance(6 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([]);
		expect(defaultSess.compactCalls).toBe(2);

		// Switching default-model ("") bot to a concrete model clears the tripped breaker! (Anthropic 5m warm window [4m, 5.5m])
		clock.advance(11 * 60_000);
		defaultSess.tokensAfterCompact = 46_000;
		await runtime.updateBot(defaultModelBot.id, { model: "anthropic/claude-opus-4-1m" });
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([defaultModelBot.id]);
		expect(defaultSess.compactCalls).toBe(3);
		expect(runtime.getContextUsageMap()[defaultModelBot.id]?.tokensUsed).toBe(46_000);

		// 3) Switching defaultModelBot's live session onto a branch thread (currentScope !== "chat") skips sweep too!
		clock.advance(11 * 60_000);
		const defMsgs = store.listMessages(defaultModelBot.id);
		const branch = runtime.createBranchThread(defaultModelBot.id, defMsgs[defMsgs.length - 1]!.id, "Side branch");
		defaultSess.tokensUsed = 165_000;
		const rBranch = await runtime.sendMessage(
			defaultModelBot.id,
			"Branch turn",
			undefined,
			undefined,
			branch.thread.id,
		);
		await waitUntil(() => store.getRun(rBranch.id)?.state === "succeeded", 3_000, "branch turn");
		clock.advance(4.5 * 60_000);
		expect(await runtime.runCacheExpiryCompactionSweep(Date.now())).toEqual([]);
		expect(defaultSess.compactCalls).toBe(3);
	});

	it("M13 (#1, #5, #6): fork rollback preserves queued run & message on sendMessage failure; steer preserves attachment suffixes, handles rollback cleanup, and rejects handoff runs", async () => {
		const { store, capturedEvents, getSession, runtime, baseUrl, authHeaders } = createHarness();
		const chief = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const worker = await runtime.createBot({ name: "Worker", model: "anthropic/claude-sonnet-4" });
		const workerSess = getSession(worker.id);
		const chiefSess = getSession(chief.id);

		// Seed a completed turn on worker so branches have a valid anchor message
		const seedRun = await runtime.sendMessage(worker.id, "Worker seed turn");
		await waitUntil(() => store.getRun(seedRun.id)?.state === "succeeded", 3_000, "worker seed succeeded");

		// Hold worker Run 1 active
		workerSess.holdPrompt = true;
		const activeRun = await runtime.sendMessage(worker.id, "Worker active turn");
		await waitUntil(
			() => workerSess.executedPrompts.some(p => p.includes("Worker active turn")),
			3_000,
			"worker active prompt delivered",
		);

		// 1) Attachment suffix preservation in steerActiveRun:
		//    (a) queued run with text + attachment steered with non-empty override rawMessage
		const attFile = {
			id: "att-file-1",
			kind: "file" as const,
			name: "report.txt",
			mimeType: "text/plain",
			size: 5,
			data: Buffer.from("hello").toString("base64"),
		};
		const queuedWithAtt = await runtime.sendMessage(worker.id, "Initial caption", [attFile]);
		capturedEvents.length = 0;
		const steerOverrideRes = await runtime.steerActiveRun(worker.id, "Override steer text", {
			queuedRunId: queuedWithAtt.id,
		});
		expect(steerOverrideRes).toEqual({
			ok: true,
			steeredRunId: activeRun.id,
			removedQueuedRunId: queuedWithAtt.id,
		});
		const overrideFrame = workerSess.sent.find(
			f => f.type === "steer" && typeof f.message === "string" && f.message.startsWith("Override steer text"),
		);
		expect(overrideFrame).toBeTruthy();
		expect(String(overrideFrame?.message)).toContain("\n\n[Attached files saved in ");
		expect(String(overrideFrame?.message)).toContain("report.txt");
		expect(
			capturedEvents.some(
				e =>
					e.type === "message.updated" &&
					e.message.runId === activeRun.id &&
					e.message.content === "Override steer text",
			),
		).toBe(true);

		//    (b) attachment-only queued run (empty display text) steered with empty rawMessage
		const attOnly = {
			id: "att-only-1",
			kind: "file" as const,
			name: "diagram.txt",
			mimeType: "text/plain",
			size: 7,
			data: Buffer.from("diagram").toString("base64"),
		};
		const queuedAttOnly = await runtime.sendMessage(worker.id, "", [attOnly]);
		const steerAttOnlyRes = await runtime.steerActiveRun(worker.id, "", { queuedRunId: queuedAttOnly.id });
		expect(steerAttOnlyRes.ok).toBe(true);
		const attOnlyFrame = workerSess.sent.find(
			f => f.type === "steer" && typeof f.message === "string" && f.message.includes("diagram.txt"),
		);
		expect(attOnlyFrame).toBeTruthy();
		expect(String(attOnlyFrame?.message)).toContain("(User sent attachment(s) without text.)");
		expect(String(attOnlyFrame?.message)).toContain("\n\n[Attached files saved in ");

		// 2) Fork rollback safety (#1): if sendMessage fails during forkQueuedRunToBranch,
		//    empty branch thread is deleted, queued run & parent user message remain intact, and NO message.deleted is emitted!
		const queuedForRollback = await runtime.sendMessage(worker.id, "Preserve me on fork failure");
		const origMsgCount = store.listMessages(worker.id).length;
		const origThreadCount = store.listThreads(worker.id).length;
		const realSendMessage = runtime.sendMessage.bind(runtime);
		runtime.sendMessage = async () => {
			throw new Error("Synthetic branch sendMessage failure");
		};
		capturedEvents.length = 0;
		try {
			await expect(runtime.forkQueuedRunToBranch(queuedForRollback.id, "Doomed Branch")).rejects.toThrow(
				"Synthetic branch sendMessage failure",
			);
		} finally {
			runtime.sendMessage = realSendMessage;
		}
		expect(store.listThreads(worker.id)).toHaveLength(origThreadCount);
		expect(store.getRun(queuedForRollback.id)?.state).toBe("queued");
		expect(store.listQueuedRuns(worker.id).some(q => q.runId === queuedForRollback.id)).toBe(true);
		expect(store.listMessages(worker.id)).toHaveLength(origMsgCount);
		expect(store.listMessages(worker.id).some(m => m.runId === queuedForRollback.id && m.role === "user")).toBe(true);
		expect(capturedEvents.some(e => e.type === "message.deleted" && e.runId === queuedForRollback.id)).toBe(false);

		// 3) Steer RPC rollback else-branch (#5): if queued run is cancelled mid-steer RPC and RPC fails,
		//    it is NOT restored into #queues!
		const queuedCancelMidSteer = await runtime.sendMessage(worker.id, "Cancel me mid steer");
		workerSess.holdNextSteer = true;
		const pendingSteer = runtime.steerActiveRun(worker.id, "", { queuedRunId: queuedCancelMidSteer.id });
		await waitUntil(
			() =>
				workerSess.sent.some(
					f => f.type === "steer" && typeof f.message === "string" && f.message === "Cancel me mid steer",
				),
			2_000,
			"steer RPC sent",
		);
		await runtime.cancelRun(queuedCancelMidSteer.id);
		workerSess.releaseHeldSteer("Synthetic steer RPC failure");
		await expect(pendingSteer).rejects.toThrow("Synthetic steer RPC failure");
		expect(store.getRun(queuedCancelMidSteer.id)?.state).toBe("cancelled");
		expect(store.listQueuedRuns(worker.id).some(q => q.runId === queuedCancelMidSteer.id)).toBe(false);

		// 4) Strict source === "chat" enforcement (#6): enqueue a real source: "handoff" run on worker via Chief dispatch_work
		let dispatched = false;
		chiefSess.onPromptStart = (_msg, sess) => {
			if (dispatched) return;
			dispatched = true;
			queueMicrotask(() =>
				sess.emit({
					type: "host_tool_call",
					id: "tc-handoff-1",
					toolName: "dispatch_work",
					arguments: { to: worker.id, goal: "Background delegated handoff" },
				}),
			);
		};
		const chiefRun = await runtime.sendMessage(chief.id, "Delegate to worker");
		await waitUntil(() => store.getRun(chiefRun.id)?.state === "succeeded", 3_000, "chief dispatch completed");
		await waitUntil(
			() =>
				store
					.listRuns(worker.id)
					.some(
						r =>
							r.state === "queued" &&
							r.trigger === "message" &&
							r.id !== queuedForRollback.id &&
							!store.listMessages(worker.id).some(m => m.runId === r.id),
					),
			3_000,
			"worker handoff run queued",
		);
		const handoffRun = store
			.listRuns(worker.id)
			.find(
				r =>
					r.state === "queued" &&
					r.trigger === "message" &&
					r.id !== queuedForRollback.id &&
					!store.listMessages(worker.id).some(m => m.runId === r.id),
			)!;
		expect(handoffRun).toBeTruthy();

		// All 4 queue controls must reject/exclude the handoff queued run!
		await expect(runtime.steerActiveRun(worker.id, "", { queuedRunId: handoffRun.id })).rejects.toThrow(
			/Only queued foreground DM messages/i,
		);
		expect(() => runtime.editQueuedRun(handoffRun.id, "Edited handoff")).toThrow(
			/Only queued foreground DM messages/i,
		);
		await expect(runtime.forkQueuedRunToBranch(handoffRun.id, "Handoff branch")).rejects.toThrow(
			/Only queued foreground DM messages/i,
		);
		const httpSteerHandoff = await fetch(`${baseUrl}/api/bots/${worker.id}/steer`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ queuedRunId: handoffRun.id }),
		});
		expect(httpSteerHandoff.status).toBe(400);
		const reorderWithHandoff = runtime.reorderQueuedRuns(worker.id, [handoffRun.id, queuedForRollback.id]);
		expect(reorderWithHandoff.runIds).toEqual([queuedForRollback.id]);

		// Release worker Run 1 and verify preserved rollback run & handoff run both drain cleanly (cancelled run never executes!)
		workerSess.holdPrompt = false;
		workerSess.releaseHeldPrompt();
		await waitUntil(
			() =>
				store.getRun(activeRun.id)?.state === "succeeded" &&
				store.getRun(queuedForRollback.id)?.state === "succeeded" &&
				store.getRun(handoffRun.id)?.state === "succeeded",
			3_000,
			"worker remaining runs drained",
		);
		expect(workerSess.executedPrompts.some(p => p.includes("Preserve me on fork failure"))).toBe(true);
		expect(workerSess.executedPrompts.some(p => p.includes("Cancel me mid steer"))).toBe(false);
	});

	it("M13 P0 #1 & P2 #11: forkQueuedRunToBranch executes CONCURRENTLY while active DM run stays held open, and reconcileState honors persisted.position", async () => {
		const { store, getSession, ephemeralSessions, runtime } = createHarness();
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const primarySess = getSession(bot.id);

		// Seed a completed DM turn so fork has an anchor message
		const seed = await runtime.sendMessage(bot.id, "Seed baseline turn");
		await waitUntil(() => store.getRun(seed.id)?.state === "succeeded", 3_000, "seed completed");

		// Hold primary DM run open!
		primarySess.holdPrompt = true;
		const activeDmRun = await runtime.sendMessage(bot.id, "Long-running primary DM task");
		await waitUntil(
			() => primarySess.executedPrompts.some(p => p.includes("Long-running primary DM task")),
			3_000,
			"primary DM prompt delivered",
		);
		expect(store.getRun(activeDmRun.id)?.state).toBe("running");

		// Queue a second DM message and fork it to a branch while primary DM is STILL running
		const queuedDmRun = await runtime.sendMessage(bot.id, "Explore parallel branch idea");
		expect(store.getRun(queuedDmRun.id)?.state).toBe("queued");

		const forked = await runtime.forkQueuedRunToBranch(queuedDmRun.id, "Concurrent Branch");

		// CRITICAL: Forked branch MUST execute & finish CONCURRENTLY while activeDmRun is STILL held running!
		await waitUntil(
			() => store.getRun(forked.run.id)?.state === "succeeded",
			3_000,
			"forked branch completed concurrently while primary DM stayed running",
		);
		expect(store.getRun(activeDmRun.id)?.state).toBe("running");
		expect(ephemeralSessions.length).toBeGreaterThanOrEqual(1);
		expect(ephemeralSessions[0]!.sent.some(f => f.type === "new_session")).toBe(true);
		expect(store.getSetting(`session_file:${bot.id}:thread:${forked.thread.id}`)).toBeTruthy();

		const branchMsgs = store.listMessages(bot.id, 50, undefined, forked.thread.id);
		expect(branchMsgs.some(m => m.role === "assistant" && m.content.includes("Explore parallel branch idea"))).toBe(
			true,
		);
		// Primary DM messages untouched by branch reply
		expect(store.listMessages(bot.id).some(m => m.content.includes("Explore parallel branch idea"))).toBe(false);

		// Release primary DM run -> finishes cleanly on its own untouched primary session!
		primarySess.holdPrompt = false;
		primarySess.releaseHeldPrompt();
		await waitUntil(() => store.getRun(activeDmRun.id)?.state === "succeeded", 3_000, "primary DM finished");

		// M13 P2 #11: reconcileState honors persisted.position (routine positioned BEFORE message stays first!)
		const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "omp-m13-reconcile-pos-"));
		cleanups.push(() => fs.rmSync(tmpDir2, { recursive: true, force: true }));
		const store2 = new BotStore(path.join(tmpDir2, "bots.db"));
		cleanups.push(() => store2.close());
		const bot2 = store2.createBot({ name: "PosBot", model: "anthropic/claude-sonnet-4" });
		const nowTs = Date.now();
		const routineRun = store2.createRun(bot2.id, "routine", "r-pos-1");
		const msgRun = store2.createRun(bot2.id, "message", null);
		store2.saveQueuedRun({
			runId: routineRun.id,
			botId: bot2.id,
			prompt: "Routine First By Position",
			source: "routine",
			routineName: "PosRoutine",
			groupId: null,
			threadId: null,
			workRef: null,
			depth: 0,
			rootKey: "rk-r",
			scheduledFor: null,
			suppressNoop: false,
			position: 1,
			createdAt: nowTs + 10,
		});
		store2.saveQueuedRun({
			runId: msgRun.id,
			botId: bot2.id,
			prompt: "Message Second By Position",
			source: "chat",
			routineName: null,
			groupId: null,
			threadId: null,
			workRef: null,
			depth: 0,
			rootKey: "rk-m",
			scheduledFor: null,
			suppressNoop: false,
			position: 2,
			createdAt: nowTs,
		});
		const sess2 = new FakeOmpSession();
		const runtime2 = new BotRuntime(
			store2,
			createFakeSupervisor(() => sess2),
			new BotEventBus(),
			{ dataDir: tmpDir2, hostBackend: "native" },
		);
		cleanups.push(() => runtime2.dispose());
		const botsToDrain = runtime2.reconcileState();
		await runtime2.reconcileComputers(botsToDrain);
		await waitUntil(
			() => store2.getRun(routineRun.id)?.state === "succeeded" && store2.getRun(msgRun.id)?.state === "succeeded",
			3_000,
			"reconciled runs drained",
		);
		const rIdx = sess2.executedPrompts.findIndex(p => p.includes("Routine First By Position"));
		const mIdx = sess2.executedPrompts.findIndex(p => p.includes("Message Second By Position"));
		expect(rIdx).toBeGreaterThan(-1);
		expect(mIdx).toBeGreaterThan(-1);
		expect(rIdx).toBeLessThan(mIdx);
	});

	it("Wave 3C M13 regression: steerActiveRun steers an active parallel forked branch run on its ephemeral branch session (while main is running and after main completes)", async () => {
		const { store, getSession, ephemeralSessions, runtime } = createHarness({ holdEphemeralPrompts: true });
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const primarySess = getSession(bot.id);

		// Seed a completed DM turn so fork has an anchor message
		const seed = await runtime.sendMessage(bot.id, "Seed baseline turn for parallel steer");
		await waitUntil(() => store.getRun(seed.id)?.state === "succeeded", 3_000, "seed completed");

		// Hold primary DM run open!
		primarySess.holdPrompt = true;
		const activeDmRun = await runtime.sendMessage(bot.id, "Long-running primary DM task");
		await waitUntil(
			() => primarySess.executedPrompts.some(p => p.includes("Long-running primary DM task")),
			3_000,
			"primary DM prompt delivered",
		);

		// Queue a second DM message and fork it to a parallel branch (held open on its ephemeral session!)
		const queuedDmRun = await runtime.sendMessage(bot.id, "Initial parallel branch prompt");
		const forked = await runtime.forkQueuedRunToBranch(queuedDmRun.id, "Parallel Steer Branch");
		await waitUntil(
			() =>
				ephemeralSessions.length >= 1 &&
				ephemeralSessions[0]!.executedPrompts.some(p => p.includes("Initial parallel branch prompt")),
			3_000,
			"parallel branch prompt delivered on ephemeral session",
		);
		const branchSess = ephemeralSessions[0]!;
		expect(store.getRun(forked.run.id)?.state).toBe("running");

		// 1) Steer the active parallel branch while primary DM is STILL running
		const steer1 = await runtime.steerActiveRun(bot.id, "Pivot branch to Redis TTLs", {
			threadId: forked.thread.id,
		});
		expect(steer1).toEqual({
			ok: true,
			steeredRunId: forked.run.id,
			removedQueuedRunId: null,
		});
		expect(branchSess.sent.some(f => f.type === "steer" && f.message === "Pivot branch to Redis TTLs")).toBe(true);
		// Primary session MUST NOT receive branch's steer command!
		expect(primarySess.sent.some(f => f.type === "steer" && f.message === "Pivot branch to Redis TTLs")).toBe(false);
		expect(
			store
				.listMessages(bot.id, 50, undefined, forked.thread.id)
				.some(m => m.role === "user" && m.runId === forked.run.id && m.content === "Pivot branch to Redis TTLs"),
		).toBe(true);

		// 2) Finish primary DM run so #activeRuns.get(bot.id) becomes undefined while parallel branch is STILL running -> steer STILL works!
		primarySess.holdPrompt = false;
		primarySess.releaseHeldPrompt();
		await waitUntil(() => store.getRun(activeDmRun.id)?.state === "succeeded", 3_000, "primary DM finished");

		const steer2 = await runtime.steerActiveRun(bot.id, "Also measure p99 latency", {
			threadId: forked.thread.id,
		});
		expect(steer2).toEqual({
			ok: true,
			steeredRunId: forked.run.id,
			removedQueuedRunId: null,
		});
		expect(branchSess.sent.some(f => f.type === "steer" && f.message === "Also measure p99 latency")).toBe(true);

		// 3) Steering main thread (no threadId) after primary DM finished MUST reject (never accidentally steer the parallel branch!)
		await expect(runtime.steerActiveRun(bot.id, "Should not hit parallel branch")).rejects.toThrow(
			/No active foreground DM run to steer/i,
		);

		// Release parallel branch run -> completes cleanly
		branchSess.holdPrompt = false;
		branchSess.releaseHeldPrompt();
		await waitUntil(() => store.getRun(forked.run.id)?.state === "succeeded", 3_000, "parallel branch finished");
	});
});
