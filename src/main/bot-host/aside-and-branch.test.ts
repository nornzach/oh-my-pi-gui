import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BRANCH_NOTE } from "../../shared/bot-core/branch-handoff";
import type { BotEvent } from "../../shared/bot-protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { BotHostSupervisor, ExecSession } from "./supervisor-client";

class FakeOmpSession implements ExecSession {
	#onFrame: ((frame: Record<string, unknown>) => void) | null = null;
	readonly sent: Array<Record<string, unknown>> = [];
	sessionCounter = 0;
	currentSessionFile = "/tmp/sess-chat.jsonl";
	failNextPromptError: string | null = null;
	failNextBtwError: string | null = null;
	failContextReportMode: "ok" | "timeout" | "unsupported" = "ok";
	contextReportCalls = 0;
	tokensUsed = 12_000;
	holdPrompt = false;
	holdBtw = false;
	#heldPromptRelease: (() => void) | null = null;

	attach(onFrame: (frame: Record<string, unknown>) => void): void {
		this.#onFrame = onFrame;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame?.(frame);
	}

	releaseHeldPrompt(): void {
		const fn = this.#heldPromptRelease;
		this.#heldPromptRelease = null;
		fn?.();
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
						model: { id: "claude-sonnet-4", provider: "anthropic", contextWindow: 200_000 },
						contextUsage: {
							tokens: this.tokensUsed,
							contextWindow: 200_000,
							percent: Math.round((this.tokensUsed / 200_000) * 100),
						},
					},
				}),
			);
			return;
		}
		if (type === "get_context_report") {
			this.contextReportCalls += 1;
			if (this.failContextReportMode === "timeout") {
				// Intentionally do not respond so RPC times out after 250ms
				return;
			}
			if (this.failContextReportMode === "unsupported") {
				queueMicrotask(() =>
					this.emit({ type: "response", id, success: false, error: "Unknown command: get_context_report" }),
				);
				return;
			}
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: {
						contextWindow: 200_000,
						breakdown: {
							contextWindow: 200_000,
							usedTokens: this.tokensUsed,
							systemPromptTokens: 2_000,
							systemToolsTokens: 2_000,
							systemContextTokens: 2_000,
							messagesTokens: Math.max(0, this.tokensUsed - 6_000),
						},
					},
				}),
			);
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
		if (type === "btw") {
			if (this.failNextBtwError) {
				const errMsg = this.failNextBtwError;
				this.failNextBtwError = null;
				queueMicrotask(() => this.emit({ type: "response", id, success: false, error: errMsg }));
				return;
			}
			const recordId = `aside-${Date.now()}-${this.sent.length}`;
			const scopeFile = this.currentSessionFile;
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: { record: { id: recordId } } });
				if (this.holdBtw) return;
				setTimeout(() => {
					this.emit({
						type: "btw_record",
						record: {
							id: recordId,
							status: "running",
							answer: "WAL mode allows concurrent readers ",
						},
					});
				}, 10);
				setTimeout(() => {
					this.emit({
						type: "btw_record",
						record: {
							id: recordId,
							status: "complete",
							answer: `WAL mode allows concurrent readers while a writer appends to the write-ahead log. [${scopeFile}]`,
						},
					});
				}, 25);
			});
			return;
		}
		if (type === "prompt") {
			if (this.failNextPromptError) {
				const errMsg = this.failNextPromptError;
				this.failNextPromptError = null;
				queueMicrotask(() => {
					this.emit({ type: "response", id, success: true, data: {} });
					this.emit({ type: "prompt_result", id, status: "error", error: errMsg });
					this.emit({ type: "session_settled" });
				});
				return;
			}
			const msg = typeof record.message === "string" ? record.message : "";
			const reply = msg.includes(BRANCH_NOTE)
				? "Understood branch context; testing aggressive cache eviction here."
				: "Main thread reply received cleanly.";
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
		this.#onFrame = null;
	}
}

function createFakeSupervisor(sessionFactory: (botId: string) => FakeOmpSession): BotHostSupervisor {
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

describe("Batch C (M6): Side Question (/btw aside) & Isolated Conversation Branching", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			await fn?.();
		}
	});

	it("streams ephemeral side questions without mutating main messages and isolates branched thread turns with BRANCH_NOTE handoff", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-c-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bots.db"));
		cleanups.push(() => store.close());
		const events = new BotEventBus();
		const capturedEvents: BotEvent[] = [];
		cleanups.push(events.subscribe((ev: BotEvent) => capturedEvents.push(ev)));

		const fakeSession = new FakeOmpSession();
		const fakeSupervisor = {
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
				_bot: unknown,
				_routineToken: unknown,
				onFrame: (frame: Record<string, unknown>) => void,
			) => {
				fakeSession.attach(onFrame);
				return fakeSession;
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

		const runtime = new BotRuntime(store, fakeSupervisor, events, {
			dataDir: tmpDir,
			hostBackend: "native",
		});
		cleanups.push(() => runtime.dispose());

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(() => host.stop());
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const authHeaders = {
			Authorization: `Bearer ${host.pairing.token}`,
			"Content-Type": "application/json",
		};

		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		// Disable prompt suggestions so our `btw` assertion inspects ONLY the explicit side-question call
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: false });

		// 1) Main chat turn
		await runtime.sendMessage(bot.id, "Explain SQLite WAL mode briefly");
		const waitMain = Date.now() + 2_000;
		while (Date.now() < waitMain && store.listMessages(bot.id).length < 2) {
			await new Promise(r => setTimeout(r, 20));
		}
		const mainMsgsBefore = store.listMessages(bot.id);
		expect(mainMsgsBefore.length).toBe(2);

		// 2) Fire ephemeral Side Question (/btw) via HTTP API
		const asideRes = await fetch(`${baseUrl}/api/bots/${bot.id}/aside`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ question: "Does WAL require shared memory?" }),
		});
		expect(asideRes.status).toBe(201);
		const waitAside = Date.now() + 2_000;
		while (
			Date.now() < waitAside &&
			!capturedEvents.some(e => e.type === "bot.aside.updated" && e.aside.status === "complete")
		) {
			await new Promise(r => setTimeout(r, 20));
		}
		const completedAside = capturedEvents.find(e => e.type === "bot.aside.updated" && e.aside.status === "complete");
		expect(completedAside?.type).toBe("bot.aside.updated");
		if (completedAside?.type === "bot.aside.updated") {
			expect(completedAside.aside.answer).toContain("concurrent readers");
		}
		// Crucial invariant: Side Question wrote ZERO messages to main chat!
		expect(store.listMessages(bot.id).length).toBe(2);
		const btwFrame = fakeSession.sent.find(f => f.type === "btw");
		expect(btwFrame?.inject).toBe(false);
		expect(btwFrame?.ephemeral).toBe(true);
		expect(btwFrame?.maxReadRounds).toBe(2);

		// 3) Create Conversation Branch from message #2 via HTTP API
		const anchorId = mainMsgsBefore[1]!.id;
		const branchRes = await fetch(`${baseUrl}/api/bots/${bot.id}/threads`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ branchMessageId: anchorId, title: "Aggressive WAL experiment" }),
		});
		expect(branchRes.status).toBe(201);
		const branchData = (await branchRes.json()) as {
			thread: { id: string; title: string; branchMessageId: string };
			messages: Array<{ id: string; threadId?: string }>;
		};
		expect(branchData.thread.title).toBe("Aggressive WAL experiment");
		expect(branchData.thread.branchMessageId).toBe(anchorId);
		expect(branchData.messages.length).toBe(2);
		expect(branchData.messages.every(m => m.threadId === branchData.thread.id)).toBe(true);

		// 4) Send a message inside the branch -> isolates into new_session & injects BRANCH_NOTE once!
		const sendBranchRes = await fetch(`${baseUrl}/api/bots/${bot.id}/messages`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ content: "Try aggressive eviction", threadId: branchData.thread.id }),
		});
		expect(sendBranchRes.status).toBe(201);
		const waitBranch = Date.now() + 2_000;
		while (Date.now() < waitBranch && store.listMessages(bot.id, 50, undefined, branchData.thread.id).length < 4) {
			await new Promise(r => setTimeout(r, 20));
		}
		const branchMsgs = store.listMessages(bot.id, 50, undefined, branchData.thread.id);
		expect(branchMsgs.length).toBe(4);
		expect(branchMsgs[3]?.content).toContain("Understood branch context");

		// Main thread messages & sidebar preview remain 100% unpolluted!
		expect(store.listMessages(bot.id).length).toBe(2);
		const summary = store.listTargetSummaries()[`bot:${bot.id}`];
		expect(summary?.lastPreview).not.toContain("Understood branch context");

		// 5) Rename & archive branch cleanly via PATCH /api/threads/:id
		const renameRes = await fetch(`${baseUrl}/api/threads/${branchData.thread.id}`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ title: "WAL Tuning v2" }),
		});
		expect(renameRes.status).toBe(200);
		expect(store.getThread(branchData.thread.id)?.title).toBe("WAL Tuning v2");

		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		const bootBody = (await bootRes.json()) as { capabilities: string[]; threads: Array<{ id: string }> };
		expect(bootBody.capabilities).toContain("bot-aside");
		expect(bootBody.capabilities).toContain("bot-threads");
		expect(bootBody.threads.some(th => th.id === branchData.thread.id)).toBe(true);
	});

	it("persists and restores queued_runs.thread_id across restart/reconcile and skips deleted threads (P0-8)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-c-p08-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
		const dbPath = path.join(tmpDir, "bots.db");

		const store1 = new BotStore(dbPath);
		const bot = store1.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		store1.updateBot(bot.id, { status: "ready" });
		store1.updateWorkspaceSettings({ promptSuggestionsEnabled: false });
		const m1 = store1.addMessage(bot.id, "user", "Start work");
		const m2 = store1.addMessage(bot.id, "assistant", "Ready");
		const keptBranch = store1.createBranchThread(bot.id, m2.id, "Kept Branch").thread;
		const deletedBranch = store1.createBranchThread(bot.id, m1.id, "Deleted Branch").thread;

		// Persist two queued runs targeting two different branch threads before a simulated crash/restart
		const keptRun = store1.createRun(bot.id, "message", null, null, keptBranch.id);
		store1.saveQueuedRun({
			runId: keptRun.id,
			botId: bot.id,
			prompt: "Continue inside kept branch",
			source: "chat",
			routineName: null,
			groupId: null,
			threadId: keptBranch.id,
			workRef: null,
			depth: 0,
			rootKey: "rk-kept",
			scheduledFor: null,
			createdAt: keptRun.createdAt,
		});
		const deadRun = store1.createRun(bot.id, "message", null, null, deletedBranch.id);
		store1.saveQueuedRun({
			runId: deadRun.id,
			botId: bot.id,
			prompt: "Should not run after thread deletion",
			source: "chat",
			routineName: null,
			groupId: null,
			threadId: deletedBranch.id,
			workRef: null,
			depth: 0,
			rootKey: "rk-dead",
			scheduledFor: null,
			createdAt: deadRun.createdAt,
		});

		const persistedBefore = store1.listQueuedRuns(bot.id);
		expect(persistedBefore.find(r => r.runId === keptRun.id)?.threadId).toBe(keptBranch.id);
		expect(persistedBefore.find(r => r.runId === deadRun.id)?.threadId).toBe(deletedBranch.id);

		// Simulate deletedBranch being gone before restart recovery
		store1.deleteThread(deletedBranch.id);
		store1.close();

		const store2 = new BotStore(dbPath);
		cleanups.push(() => store2.close());
		const events = new BotEventBus();
		const fakeSession = new FakeOmpSession();
		const runtime = new BotRuntime(
			store2,
			createFakeSupervisor(() => fakeSession),
			events,
			{
				dataDir: tmpDir,
				hostBackend: "native",
			},
		);
		cleanups.push(() => runtime.dispose());

		await runtime.reconcile();
		const waitDeadline = Date.now() + 2_000;
		while (Date.now() < waitDeadline && store2.listMessages(bot.id, 50, undefined, keptBranch.id).length < 3) {
			await new Promise(r => setTimeout(r, 20));
		}

		// Kept branch run executed in keptBranch (with BRANCH_NOTE handoff), NOT in main thread
		const keptMsgs = store2.listMessages(bot.id, 50, undefined, keptBranch.id);
		expect(keptMsgs.some(m => m.role === "assistant" && m.content.includes("Understood branch context"))).toBe(true);
		expect(store2.listMessages(bot.id).length).toBe(2);

		// Deleted branch run was marked failed & purged from queued_runs instead of executing
		const deadRunAfter = store2.getRun(deadRun.id);
		expect(deadRunAfter?.state).toBe("failed");
		expect(deadRunAfter?.error).toContain("Branch thread was deleted");
		expect(store2.listQueuedRuns(bot.id)).toHaveLength(0);
	});

	it("supports remote threadId in POST /api/bots/:id/aside, switches stale scope, rejects cross-scope while busy, cleans up on RPC error and deleteBot (P0-9)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-c-p09-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bots.db"));
		cleanups.push(() => store.close());
		const events = new BotEventBus();
		const capturedEvents: BotEvent[] = [];
		cleanups.push(events.subscribe(ev => capturedEvents.push(ev)));

		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string) => {
			let sess = sessions.get(botId);
			if (!sess) {
				sess = new FakeOmpSession();
				sessions.set(botId, sess);
			}
			return sess;
		};

		const runtime = new BotRuntime(store, createFakeSupervisor(getSession), events, {
			dataDir: tmpDir,
			hostBackend: "native",
		});
		cleanups.push(() => runtime.dispose());

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(() => host.stop());
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const authHeaders = {
			Authorization: `Bearer ${host.pairing.token}`,
			"Content-Type": "application/json",
		};

		const chief = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		const worker = await runtime.createBot({ name: "Scout", isMain: false, model: "anthropic/claude-sonnet-4" });
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: false });

		// 1) Main chat turn -> session is on /tmp/sess-chat.jsonl
		await runtime.sendMessage(chief.id, "Main question");
		const waitMain = Date.now() + 2_000;
		while (Date.now() < waitMain && store.listMessages(chief.id).length < 2) {
			await new Promise(r => setTimeout(r, 20));
		}
		const mainAnchor = store.listMessages(chief.id)[1]!.id;
		const { thread } = runtime.createBranchThread(chief.id, mainAnchor, "Deep Dive");

		// 2) Branch turn -> switches session to /tmp/sess-branch-1.jsonl
		await runtime.sendMessage(chief.id, "Explore branch", undefined, undefined, thread.id);
		const waitBranch = Date.now() + 2_000;
		while (Date.now() < waitBranch && store.listMessages(chief.id, 50, undefined, thread.id).length < 4) {
			await new Promise(r => setTimeout(r, 20));
		}
		const chiefSession = getSession(chief.id);
		expect(chiefSession.currentSessionFile).toContain("sess-branch-");

		// 3) Ask /btw on MAIN chat (no threadId) while idle session is still on branch -> must switch back to /tmp/sess-chat.jsonl!
		capturedEvents.length = 0;
		const mainAsideRes = await fetch(`${baseUrl}/api/bots/${chief.id}/aside`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ question: "Main scope check?" }),
		});
		expect(mainAsideRes.status).toBe(201);
		const waitMainAside = Date.now() + 2_000;
		while (
			Date.now() < waitMainAside &&
			!capturedEvents.some(e => e.type === "bot.aside.updated" && e.aside.status === "complete")
		) {
			await new Promise(r => setTimeout(r, 20));
		}
		const mainAsideEv = capturedEvents.find(e => e.type === "bot.aside.updated" && e.aside.status === "complete");
		expect(mainAsideEv?.type === "bot.aside.updated" && mainAsideEv.aside.answer).toContain("/tmp/sess-chat.jsonl");

		// 4) Ask /btw on BRANCH thread via HTTP threadId -> must switch back to branch session file!
		capturedEvents.length = 0;
		const branchAsideRes = await fetch(`${baseUrl}/api/bots/${chief.id}/aside`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ question: "Branch scope check?", threadId: thread.id }),
		});
		expect(branchAsideRes.status).toBe(201);
		const waitBranchAside = Date.now() + 2_000;
		while (
			Date.now() < waitBranchAside &&
			!capturedEvents.some(e => e.type === "bot.aside.updated" && e.aside.status === "complete")
		) {
			await new Promise(r => setTimeout(r, 20));
		}
		const branchAsideEv = capturedEvents.find(e => e.type === "bot.aside.updated" && e.aside.status === "complete");
		expect(branchAsideEv?.type === "bot.aside.updated" && branchAsideEv.aside.answer).toContain("sess-branch-");

		// 5) RPC error in btw cleans up listener & timer cleanly and subsequent aside works
		capturedEvents.length = 0;
		chiefSession.failNextBtwError = "Synthetic RPC boom";
		const errRes = await fetch(`${baseUrl}/api/bots/${chief.id}/aside`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ question: "Trigger error", threadId: thread.id }),
		});
		expect(errRes.status).toBe(201);
		const waitErr = Date.now() + 2_000;
		while (
			Date.now() < waitErr &&
			!capturedEvents.some(e => e.type === "bot.aside.updated" && e.aside.status === "error")
		) {
			await new Promise(r => setTimeout(r, 20));
		}
		const errEv = capturedEvents.find(e => e.type === "bot.aside.updated" && e.aside.status === "error");
		expect(errEv?.type === "bot.aside.updated" && errEv.aside.error).toContain("Synthetic RPC boom");

		// 6) While main chat is actively running, cross-scope /btw on branch thread rejects cleanly
		chiefSession.holdPrompt = true;
		await runtime.sendMessage(chief.id, "Long main task");
		const waitActive = Date.now() + 1_000;
		while (
			Date.now() < waitActive &&
			!chiefSession.sent.some(f => f.type === "prompt" && String(f.message).includes("Long main task"))
		) {
			await new Promise(r => setTimeout(r, 15));
		}
		const crossScopeRes = await fetch(`${baseUrl}/api/bots/${chief.id}/aside`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ question: "Wrong scope while busy", threadId: thread.id }),
		});
		expect(crossScopeRes.status).toBeGreaterThanOrEqual(400);
		chiefSession.holdPrompt = false;
		chiefSession.releaseHeldPrompt();
		const waitRelease = Date.now() + 2_000;
		while (Date.now() < waitRelease && store.listMessages(chief.id).length < 4) {
			await new Promise(r => setTimeout(r, 20));
		}

		// 7) deleteBot while an aside is in-flight emits ZERO zombie "cancelled" bot.aside.updated events
		const workerSession = getSession(worker.id);
		workerSession.holdBtw = true;
		await runtime.askBotAside(worker.id, "In-flight worker aside");
		await new Promise(r => setTimeout(r, 30));
		capturedEvents.length = 0;
		await runtime.deleteBot(worker.id);
		const zombieAside = capturedEvents.find(
			e => e.type === "bot.aside.updated" && e.botId === worker.id && e.aside.status === "cancelled",
		);
		expect(zombieAside).toBeUndefined();
	});

	it("cancels queued branch runs on deleteThread, preserves handoff_pending on failed first turn, and wipes threads on resetSession (P0-7, P1-11)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-c-p11-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bots.db"));
		cleanups.push(() => store.close());
		const events = new BotEventBus();
		const capturedEvents: BotEvent[] = [];
		cleanups.push(events.subscribe(ev => capturedEvents.push(ev)));

		const fakeSession = new FakeOmpSession();
		const runtime = new BotRuntime(
			store,
			createFakeSupervisor(() => fakeSession),
			events,
			{
				dataDir: tmpDir,
				hostBackend: "native",
			},
		);
		cleanups.push(() => runtime.dispose());

		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: false });

		await runtime.sendMessage(bot.id, "Seed conversation");
		const waitSeed = Date.now() + 2_000;
		while (Date.now() < waitSeed && store.listMessages(bot.id).length < 2) {
			await new Promise(r => setTimeout(r, 20));
		}
		const anchorId = store.listMessages(bot.id)[1]!.id;

		// 1) Failed first branch turn preserves handoff_pending = true so retry injects BRANCH_NOTE
		const retryBranch = runtime.createBranchThread(bot.id, anchorId, "Retry Branch").thread;
		fakeSession.failNextPromptError = "Transient upstream outage";
		const failedRun = await runtime.sendMessage(bot.id, "First try", undefined, undefined, retryBranch.id);
		const waitFail = Date.now() + 2_000;
		while (Date.now() < waitFail && store.getRun(failedRun.id)?.state !== "failed") {
			await new Promise(r => setTimeout(r, 20));
		}
		expect(store.getThreadHandoffState(retryBranch.id)?.pending).toBe(true);

		// Retry succeeds and consumes handoff_pending
		await runtime.sendMessage(bot.id, "Second try", undefined, undefined, retryBranch.id);
		const waitRetryOk = Date.now() + 2_000;
		while (
			Date.now() < waitRetryOk &&
			!store
				.listMessages(bot.id, 50, undefined, retryBranch.id)
				.some(m => m.content.includes("Understood branch context"))
		) {
			await new Promise(r => setTimeout(r, 20));
		}
		expect(store.getThreadHandoffState(retryBranch.id)?.pending).toBe(false);

		// 2) deleteThread cancels queued runs for that thread and cleans up thread runs + settings
		const doomedBranch = runtime.createBranchThread(bot.id, anchorId, "Doomed Branch").thread;
		fakeSession.holdPrompt = true;
		await runtime.sendMessage(bot.id, "Hold main queue");
		const waitHeld = Date.now() + 1_000;
		while (
			Date.now() < waitHeld &&
			!fakeSession.sent.some(f => f.type === "prompt" && String(f.message).includes("Hold main queue"))
		) {
			await new Promise(r => setTimeout(r, 15));
		}
		const queuedBranchRun = await runtime.sendMessage(
			bot.id,
			"Queued branch work",
			undefined,
			undefined,
			doomedBranch.id,
		);
		expect(store.listQueuedRuns(bot.id).some(r => r.runId === queuedBranchRun.id)).toBe(true);

		capturedEvents.length = 0;
		const deleted = runtime.deleteThread(doomedBranch.id);
		expect(deleted).toBe(true);
		expect(store.listQueuedRuns(bot.id).some(r => r.runId === queuedBranchRun.id)).toBe(false);
		expect(store.getRun(queuedBranchRun.id)).toBeNull();
		expect(capturedEvents.some(e => e.type === "thread.deleted" && e.threadId === doomedBranch.id)).toBe(true);
		await expect(runtime.sendMessage(bot.id, "After delete", undefined, undefined, doomedBranch.id)).rejects.toThrow(
			/Branch thread not found/i,
		);

		fakeSession.holdPrompt = false;
		fakeSession.releaseHeldPrompt();
		const waitUnheld = Date.now() + 2_000;
		while (Date.now() < waitUnheld && store.listMessages(bot.id).length < 4) {
			await new Promise(r => setTimeout(r, 20));
		}

		// 3) resetSession wipes all remaining branch threads cleanly and emits thread.deleted
		capturedEvents.length = 0;
		await runtime.resetSession(bot.id);
		expect(store.listThreads(bot.id, true)).toHaveLength(0);
		expect(store.listMessages(bot.id, 50, undefined, retryBranch.id)).toHaveLength(0);
		expect(capturedEvents.some(e => e.type === "thread.deleted" && e.threadId === retryBranch.id)).toBe(true);
	});

	it("M4 P1/P2: askBotAside cancels in-flight prompt suggestion without clobbering active aside, deduplicates trailing reply, isolates branch context usage, and uses cooldown instead of 1-strike blacklist on get_context_report timeout", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-m4-regressions-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bots.db"));
		cleanups.push(() => store.close());
		const events = new BotEventBus();
		const capturedEvents: BotEvent[] = [];
		cleanups.push(events.subscribe(ev => capturedEvents.push(ev)));

		const fakeSession = new FakeOmpSession();
		const runtime = new BotRuntime(
			store,
			createFakeSupervisor(() => fakeSession),
			events,
			{ dataDir: tmpDir, hostBackend: "native" },
		);
		cleanups.push(() => runtime.dispose());

		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: true });
		store.updateExecutiveSettings({ shadowAdvisorEnabled: false });

		// 1) Prompt suggestion deduplicates trailing assistant reply (appears only ONCE in btw question)
		fakeSession.holdBtw = true;
		fakeSession.tokensUsed = 20_000;
		const dmRun = await runtime.sendMessage(bot.id, "Summarize deployment checklist");
		const waitDm = Date.now() + 3_000;
		while (Date.now() < waitDm && store.getRun(dmRun.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		const waitSuggBtw = Date.now() + 2_000;
		while (Date.now() < waitSuggBtw && !fakeSession.sent.some(f => f.type === "btw" && f.maxReadRounds === 0)) {
			await new Promise(r => setTimeout(r, 15));
		}
		const suggBtw = fakeSession.sent.find(f => f.type === "btw" && f.maxReadRounds === 0);
		expect(suggBtw).toBeTruthy();
		const suggQuestion = String(suggBtw?.question ?? "");
		const occurrences = suggQuestion.split("Main thread reply received cleanly.").length - 1;
		expect(occurrences).toBe(1);

		// 2) Calling askBotAside cancels in-flight prompt suggestion BEFORE issuing the aside btw
		capturedEvents.length = 0;
		fakeSession.holdBtw = false;
		await runtime.askBotAside(bot.id, "Explain WAL checkpoints");
		const waitAside = Date.now() + 3_000;
		while (
			Date.now() < waitAside &&
			!capturedEvents.some(e => e.type === "bot.aside.updated" && e.aside.status === "complete")
		) {
			await new Promise(r => setTimeout(r, 15));
		}
		// Prompt suggestion cleared to null before aside completes
		expect(capturedEvents.some(e => e.type === "bot.suggestion.updated" && e.suggestion === null)).toBe(true);
		// The suggestion cancel sent btw_cancel BEFORE the aside btw was sent
		const cancelIdx = fakeSession.sent.findIndex(f => f.type === "btw_cancel");
		const asideBtwIdx = fakeSession.sent.findIndex(
			f => f.type === "btw" && String(f.question ?? "").includes("Explain WAL checkpoints"),
		);
		expect(cancelIdx).toBeGreaterThan(-1);
		expect(asideBtwIdx).toBeGreaterThan(cancelIdx);

		// 3) Branch turns MUST NOT overwrite main DM context usage snapshot
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: false });
		const mainUsageBefore = runtime.getContextUsageMap()[bot.id]?.tokensUsed;
		expect(mainUsageBefore).toBe(20_000);
		const anchorId = store.listMessages(bot.id)[1]!.id;
		const branch = runtime.createBranchThread(bot.id, anchorId, "Isolated Context Branch").thread;
		fakeSession.tokensUsed = 180_000;
		const branchRun = await runtime.sendMessage(bot.id, "Huge branch prompt", undefined, undefined, branch.id);
		const waitBranch = Date.now() + 3_000;
		while (Date.now() < waitBranch && store.getRun(branchRun.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		// Main DM context usage MUST remain 20_000 (not overwritten by branch's 180_000!)
		expect(runtime.getContextUsageMap()[bot.id]?.tokensUsed).toBe(20_000);

		// 4) get_context_report timeout enters cooldown (not permanent blacklist), while explicit unsupported blacklists permanently
		const origNow = Date.now;
		let offsetMs = 0;
		Date.now = () => origNow() + offsetMs;
		cleanups.push(() => {
			Date.now = origNow;
		});
		fakeSession.tokensUsed = 30_000;
		fakeSession.contextReportCalls = 0;
		fakeSession.failContextReportMode = "timeout";
		const timeoutRun1 = await runtime.sendMessage(bot.id, "Timeout probe 1");
		const waitT1 = Date.now() + 3_000;
		while (Date.now() < waitT1 && store.getRun(timeoutRun1.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		expect(fakeSession.contextReportCalls).toBe(1);

		// Immediately within 60s cooldown -> skipped!
		const timeoutRun2 = await runtime.sendMessage(bot.id, "Timeout probe 2 (inside cooldown)");
		const waitT2 = Date.now() + 3_000;
		while (Date.now() < waitT2 && store.getRun(timeoutRun2.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		expect(fakeSession.contextReportCalls).toBe(1);

		// Advance past 60s cooldown -> retried and succeeds!
		offsetMs += 65_000;
		fakeSession.failContextReportMode = "ok";
		const recoveredRun = await runtime.sendMessage(bot.id, "Post-cooldown recovery");
		const waitRec = Date.now() + 3_000;
		while (Date.now() < waitRec && store.getRun(recoveredRun.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		expect(fakeSession.contextReportCalls).toBe(2);

		// Explicit UNSUPPORTED_RPC_COMMAND_RE permanently blacklists even past 60s!
		fakeSession.failContextReportMode = "unsupported";
		const unsupRun1 = await runtime.sendMessage(bot.id, "Unsupported probe 1");
		const waitU1 = Date.now() + 3_000;
		while (Date.now() < waitU1 && store.getRun(unsupRun1.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		expect(fakeSession.contextReportCalls).toBe(3);

		offsetMs += 120_000;
		fakeSession.failContextReportMode = "ok";
		const unsupRun2 = await runtime.sendMessage(bot.id, "Unsupported probe 2 (permanently blacklisted)");
		const waitU2 = Date.now() + 3_000;
		while (Date.now() < waitU2 && store.getRun(unsupRun2.id)?.state !== "succeeded") {
			await new Promise(r => setTimeout(r, 15));
		}
		expect(fakeSession.contextReportCalls).toBe(3);
	});
});
