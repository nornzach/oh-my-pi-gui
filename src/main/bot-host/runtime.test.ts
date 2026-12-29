import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotApproval, BotEvent } from "./protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import { RoutineScheduler } from "./scheduler";
import { BotHostServer } from "./server";
import type { BotStore } from "./store";
import { BotStore as SqliteBotStore } from "./store";
import { mergeMcpJsonStrings, sanitizeSeedMcpJson, startSupervisor } from "./supervisor";
import { type ExecSession, SupervisorClient, type SupervisorContainer } from "./supervisor-client";

interface PromptFrame {
	type?: string;
	id?: string;
	message?: string;
	value?: string;
	cancelled?: boolean;
}

interface FakeExecSession extends ExecSession {
	readonly botId: string;
	readonly sent: PromptFrame[];
	closed: boolean;
	emit(frame: unknown): void;
}

interface Fixture {
	store: BotStore;
	runtime: BotRuntime;
	supervisor: FakeSupervisor;
	events: BotEventBus;
	emitted: BotEvent[];
}

class FakeSupervisor {
	readonly prompts: string[] = [];
	readonly gates: Promise<void>[] = [];
	readonly aborts: string[] = [];
	readonly sessions: FakeExecSession[] = [];
	readonly sent: Array<{ botId: string; frame: PromptFrame }> = [];
	readonly commands: Array<{ botId: string; args: string[]; stdin?: string }> = [];
	readonly fileReads: Array<{ botId: string; path: string }> = [];
	readonly fileWrites: Array<{ botId: string; path: string; content: Uint8Array }> = [];
	readonly messageIds: string[] = [];
	readonly nextReplies: string[] = [];
	readonly routineTokens: string[] = [];
	connectError: Error | null = null;
	active = 0;
	maxActive = 0;

	containerProfile: "desktop" | "headless" = "desktop";
	containerState: SupervisorContainer["state"] = "running";
	readonly recreatedCalls: Array<{
		botId: string;
		pull: boolean;
		profile?: string;
		cpus?: number;
		memoryMb?: number;
	}> = [];

	async getContainer(): Promise<SupervisorContainer> {
		return {
			id: "container",
			name: "omp-bot-test",
			state: this.containerState,
			ip: this.containerState === "running" ? "127.0.0.1" : null,
			profile: this.containerProfile,
		};
	}

	async stopContainer(botId: string): Promise<SupervisorContainer> {
		this.commands.push({ botId, args: ["stop-container"] });
		this.containerState = "stopped";
		return await this.getContainer();
	}

	async startContainer(botId: string): Promise<SupervisorContainer> {
		this.commands.push({ botId, args: ["start-container"] });
		this.containerState = "running";
		return await this.getContainer();
	}

	async restartContainer(botId: string): Promise<SupervisorContainer> {
		this.commands.push({ botId, args: ["restart-container"] });
		this.containerState = "running";
		return await this.getContainer();
	}

	async recreateContainer(
		bot: {
			id: string;
			containerProfile?: "desktop" | "headless";
			containerCpus?: number;
			containerMemoryMb?: number;
		},
		options?: { pull?: boolean },
	): Promise<SupervisorContainer> {
		this.recreatedCalls.push({
			botId: bot.id,
			pull: options?.pull === true,
			profile: bot.containerProfile,
			cpus: bot.containerCpus,
			memoryMb: bot.containerMemoryMb,
		});
		this.containerProfile = bot.containerProfile ?? "desktop";
		this.containerState = "running";
		return await this.getContainer();
	}

	async getContainerStats(botId: string) {
		return {
			botId,
			state: this.containerState,
			profile: this.containerProfile,
			image: `ghcr.io/nornzach/omp-bot-${this.containerProfile}:latest`,
			cpuPercent: 1.5,
			memoryUsageMb: 96,
			memoryLimitMb: 1024,
			memoryPercent: 9.4,
			pids: 12,
			uptimeSec: 120,
			collectedAt: Date.now(),
		};
	}

	async command(
		botId: string,
		args: string[],
		stdin?: string,
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		this.commands.push({ botId, args, stdin });
		return { stdout: "", stderr: "", exitCode: 0 };
	}

	async readFile(botId: string, path: string): Promise<Uint8Array> {
		this.fileReads.push({ botId, path });
		return new TextEncoder().encode("file contents");
	}

	async writeFile(botId: string, path: string, content: Uint8Array): Promise<void> {
		this.fileWrites.push({ botId, path, content });
	}

	async deleteContainer(botId: string): Promise<void> {
		this.commands.push({ botId, args: ["delete-container"] });
	}

	async connectExec(
		bot: { id: string },
		routineToken: string,
		onMessage: (frame: unknown) => void,
		onClose: () => void,
	): Promise<ExecSession> {
		if (this.connectError) throw this.connectError;
		this.routineTokens.push(routineToken);
		let sessionSeq = 1;
		let currentSessionFile = `/data/.omp/agent/sessions/${bot.id}-s${sessionSeq}.jsonl`;
		const session: FakeExecSession = {
			botId: bot.id,
			sent: [],
			closed: false,
			send: (frame: object) => {
				const prompt = frame as PromptFrame & { sessionPath?: string };
				session.sent.push(prompt);
				this.sent.push({ botId: bot.id, frame: prompt });
				if (prompt.type === "abort") {
					this.aborts.push(prompt.id ?? "");
					return;
				}
				if (prompt.type === "btw" && prompt.id) {
					queueMicrotask(() =>
						onMessage({
							type: "response",
							id: prompt.id,
							command: "btw",
							success: false,
							error: "btw not mocked in test",
						}),
					);
					return;
				}
				if (
					(prompt.type === "get_session_stats" ||
						prompt.type === "get_state" ||
						prompt.type === "switch_session" ||
						prompt.type === "new_session" ||
						prompt.type === "set_model") &&
					prompt.id
				) {
					if (prompt.type === "new_session") {
						sessionSeq += 1;
						currentSessionFile = `/data/.omp/agent/sessions/${bot.id}-s${sessionSeq}.jsonl`;
					} else if (prompt.type === "switch_session" && typeof prompt.sessionPath === "string") {
						currentSessionFile = prompt.sessionPath;
					}
					const data = prompt.type === "get_state" ? { sessionFile: currentSessionFile } : {};
					queueMicrotask(() => onMessage({ type: "response", id: prompt.id, success: true, data }));
					return;
				}
				if (prompt.type !== "prompt" || !prompt.message) return;
				this.prompts.push(prompt.message);
				this.active++;
				this.maxActive = Math.max(this.maxActive, this.active);
				const gate = this.gates.shift() ?? Promise.resolve();
				void gate.then(() => {
					const id = this.messageIds.shift();
					const text = this.nextReplies.shift() ?? `reply:${prompt.message}`;
					onMessage({
						type: "message_end",
						message: {
							...(id ? { id } : {}),
							role: "assistant",
							content: [{ type: "text", text }],
						},
					});
					onMessage({ type: "prompt_result", id: prompt.id, status: "completed" });
					this.active--;
				});
			},
			close: () => {
				if (session.closed) return;
				session.closed = true;
				onClose();
			},
			emit: frame => onMessage(frame),
		};
		this.sessions.push(session);
		queueMicrotask(() => session.emit({ type: "ready" }));
		return session;
	}
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(options?: {
	maxRunRetries?: number;
	retryBaseDelayMs?: number;
	maxCachedSessions?: number;
	maxConcurrentBoots?: number;
}): Promise<Fixture> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bot-runtime-"));
	const store = new SqliteBotStore(path.join(dir, "bot.db"));
	const supervisor = new FakeSupervisor();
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
	return { store, runtime, supervisor, events, emitted };
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for bot runtime.");
}

async function requestApproval(fixture: Fixture, requestId = "approval-request"): Promise<BotApproval> {
	await waitFor(() => fixture.supervisor.prompts.length > 0 && fixture.supervisor.sessions.length > 0);
	const session = fixture.supervisor.sessions.at(-1);
	if (!session) throw new Error("Bot exec session was not opened.");
	session.emit({
		type: "extension_ui_request",
		id: requestId,
		method: "select",
		title: "Allow tool: bash\nsudo rm -rf /var/tmp/test",
		options: ["Approve", "Deny"],
	});
	await waitFor(() => fixture.store.listApprovals().some(approval => approval.state === "pending"));
	const approval = fixture.store.listApprovals().find(approval => approval.state === "pending");
	if (!approval) throw new Error("Bot approval was not created.");
	return approval;
}

describe("BotRuntime", () => {
	test("interactive messages return immediately and execute one at a time", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Queue Bot" });
		const firstGate = Promise.withResolvers<void>();
		const secondGate = Promise.withResolvers<void>();
		supervisor.gates.push(firstGate.promise, secondGate.promise);

		const first = await runtime.sendMessage(bot.id, "first");
		const second = await runtime.sendMessage(bot.id, "second");
		expect(first.state).toBe("queued");
		expect(second.state).toBe("queued");
		await waitFor(() => supervisor.prompts.length === 1);
		expect(supervisor.active).toBe(1);

		firstGate.resolve();
		await waitFor(() => supervisor.prompts.length === 2);
		expect(supervisor.maxActive).toBe(1);
		secondGate.resolve();
		await waitFor(
			() => store.getRun(first.id)?.state === "succeeded" && store.getRun(second.id)?.state === "succeeded",
		);
		expect(store.listMessages(bot.id).map(message => message.content)).toEqual([
			"first",
			"reply:first",
			"second",
			"reply:second",
		]);
	});

	test("a routine that overlaps active work is skipped instead of queued", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Routine Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		await runtime.sendMessage(bot.id, "busy");
		await waitFor(() => supervisor.prompts.length === 1);
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "Overlap",
				prompt: "routine work",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
			},
			Date.now() + 60_000,
		);

		const skipped = await runtime.runRoutine(routine);
		expect(skipped.state).toBe("skipped_overlap");
		expect(supervisor.prompts).toEqual(["busy"]);
		gate.resolve();
		await waitFor(() => store.listRuns(bot.id).every(run => run.state !== "running"));
	});

	test("takeover cancels active and queued work, denies approvals, and aborts the engine", async () => {
		const ctx = await fixture();
		const { store, runtime, supervisor, emitted } = ctx;
		const bot = store.createBot({ name: "Takeover Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const active = await runtime.sendMessage(bot.id, "active");
		const queued = await runtime.sendMessage(bot.id, "queued");
		const approval = await requestApproval(ctx);

		const computer = await runtime.takeover(bot.id);
		expect(computer.takeover).toBe(true);
		expect(store.getRun(active.id)?.state).toBe("cancelled");
		expect(store.getRun(queued.id)?.state).toBe("cancelled");
		expect(store.getApproval(approval.id)?.state).toBe("denied");
		expect(supervisor.aborts).toHaveLength(1);
		expect(
			emitted.some(
				event =>
					event.type === "approval.resolved" &&
					event.approval.id === approval.id &&
					event.approval.state === "denied",
			),
		).toBe(true);
		expect(store.listAudit(bot.id).some(entry => entry.runId === active.id && entry.decision === "deny")).toBe(true);
		gate.resolve();
		await waitFor(() => supervisor.active === 0);
	});

	test("cancelRun denies pending approvals and emits resolution and audit events", async () => {
		const ctx = await fixture();
		const { store, runtime, supervisor, emitted } = ctx;
		const bot = store.createBot({ name: "Cancel Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "needs approval");
		const approval = await requestApproval(ctx);

		await runtime.cancelRun(run.id);

		expect(store.getRun(run.id)?.state).toBe("cancelled");
		expect(store.getApproval(approval.id)?.state).toBe("denied");
		expect(store.getApproval(approval.id)?.resolvedAt).not.toBeNull();
		expect(
			emitted.some(
				event =>
					event.type === "approval.resolved" &&
					event.approval.id === approval.id &&
					event.approval.state === "denied",
			),
		).toBe(true);
		const audit = store.listAudit(bot.id).find(entry => entry.runId === run.id && entry.decision === "deny");
		expect(audit).toBeDefined();
		expect(emitted.some(event => event.type === "audit.created" && event.entry.id === audit?.id)).toBe(true);
		await waitFor(() =>
			supervisor.sent.some(
				({ frame }) =>
					frame.type === "extension_ui_response" && frame.id === "approval-request" && frame.value === "Deny",
			),
		);
		gate.resolve();
		await waitFor(() => supervisor.active === 0);
	});

	test("session close denies pending approvals without responding on the closed session", async () => {
		const ctx = await fixture();
		const { store, runtime, supervisor, emitted } = ctx;
		const bot = store.createBot({ name: "Disconnect Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "needs approval");
		const approval = await requestApproval(ctx);
		const session = supervisor.sessions[0];
		if (!session) throw new Error("Bot exec session was not opened.");

		session.close();

		await waitFor(
			() => store.getApproval(approval.id)?.state === "denied" && store.getRun(run.id)?.state === "failed",
		);
		expect(
			supervisor.sent.filter(
				({ frame }) => frame.type === "extension_ui_response" && frame.id === "approval-request",
			),
		).toHaveLength(0);
		expect(emitted.some(event => event.type === "approval.resolved" && event.approval.id === approval.id)).toBe(true);
		expect(store.listAudit(bot.id).some(entry => entry.runId === run.id && entry.decision === "deny")).toBe(true);
		gate.resolve();
		await waitFor(() => supervisor.active === 0);
	});

	test("deleteBot resolves pending approvals before removing bot data", async () => {
		const ctx = await fixture();
		const { store, runtime, supervisor, emitted } = ctx;
		const bot = store.createBot({ name: "Delete Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "needs approval");
		const approval = await requestApproval(ctx);

		await runtime.deleteBot(bot.id);

		expect(store.getBot(bot.id)).toBeNull();
		expect(store.getApproval(approval.id)).toBeNull();
		expect(supervisor.sessions[0]?.closed).toBe(true);
		expect(
			emitted.some(
				event =>
					event.type === "approval.resolved" &&
					event.approval.id === approval.id &&
					event.approval.state === "denied",
			),
		).toBe(true);
		expect(
			emitted.some(
				event =>
					event.type === "audit.created" &&
					event.entry.botId === bot.id &&
					event.entry.runId === run.id &&
					event.entry.decision === "deny",
			),
		).toBe(true);
		gate.resolve();
		await waitFor(() => supervisor.active === 0);
	});

	test("reconcile denies persisted approvals for interrupted, terminal, and orphaned runs", async () => {
		const { store, supervisor } = await fixture();
		const bot = store.createBot({ name: "Restart Bot" });
		const queued = store.createRun(bot.id, "message");
		const running = store.updateRun(store.createRun(bot.id, "message").id, {
			state: "running",
			startedAt: Date.now(),
		});
		const terminal = store.updateRun(store.createRun(bot.id, "message").id, {
			state: "succeeded",
			endedAt: Date.now(),
		});
		if (!running || !terminal) throw new Error("Could not create restart fixtures.");
		const approvals = [
			store.createApproval(bot.id, queued.id, "queued tool", "queued", ["Approve", "Deny"]),
			store.createApproval(bot.id, running.id, "running tool", "running", ["Approve", "Deny"]),
			store.createApproval(bot.id, terminal.id, "terminal tool", "terminal", ["Approve", "Deny"]),
			store.createApproval(bot.id, "missing-run", "orphan tool", "orphan", ["Approve", "Deny"]),
		];
		const events = new BotEventBus();
		const emitted: BotEvent[] = [];
		events.subscribe(event => emitted.push(event));
		const restarted = new BotRuntime(store, supervisor as unknown as SupervisorClient, events);

		await restarted.reconcile();

		expect(store.getRun(queued.id)?.state).toBe("failed");
		expect(store.getRun(running.id)?.state).toBe("failed");
		expect(store.getRun(terminal.id)?.state).toBe("succeeded");
		for (const approval of approvals) {
			expect(store.getApproval(approval.id)?.state).toBe("denied");
			expect(emitted.some(event => event.type === "approval.resolved" && event.approval.id === approval.id)).toBe(
				true,
			);
		}
		expect(store.listAudit(bot.id).filter(entry => entry.decision === "deny")).toHaveLength(approvals.length);
	});

	test("records audits for bot, file, clipboard, terminal, takeover, and release actions", async () => {
		const { store, runtime, supervisor, emitted } = await fixture();
		const bot = await runtime.createBot({ name: "Audit Bot", containerProfile: "desktop", computerEnabled: true });

		await runtime.readFile(bot.id, "notes.txt");
		await runtime.writeFile(bot.id, "notes.txt", new TextEncoder().encode("updated"));
		await runtime.runTerminal(bot.id, "printf audit");
		await runtime.readClipboard(bot.id);
		await runtime.writeClipboard(bot.id, "clipboard");
		await runtime.takeover(bot.id);
		await runtime.release(bot.id);

		const expectedActions = [
			"bot.create",
			"file.read",
			"file.write",
			"terminal.command",
			"clipboard.read",
			"clipboard.write",
			"bot.takeover",
			"bot.release",
		];
		expect(store.listAudit(bot.id).map(entry => entry.action)).toEqual(expect.arrayContaining(expectedActions));
		expect(emitted.filter(event => event.type === "audit.created").map(event => event.entry.action)).toEqual(
			expect.arrayContaining(expectedActions),
		);
		expect(store.listAudit(bot.id).find(entry => entry.action === "file.read")?.detail).toBe(
			"/data/workspace/notes.txt",
		);
		expect(store.listAudit(bot.id).find(entry => entry.action === "terminal.command")?.detail).toBe("printf audit");
		expect(supervisor.fileWrites[0]?.path).toBe("/data/workspace/notes.txt");

		await runtime.deleteBot(bot.id);
		expect(
			emitted.some(
				event =>
					event.type === "audit.created" && event.entry.action === "bot.delete" && event.entry.botId === bot.id,
			),
		).toBe(true);
	});

	test("routine proposals persist until confirmation and then create the routine in strict ask mode", async () => {
		const { store, runtime, supervisor, emitted } = await fixture();
		const bot = store.createBot({ name: "Proposal Bot", approvalMode: "ask" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Every day at 09:00, summarize my inbox.");
		await waitFor(() => supervisor.routineTokens.length === 1);
		const token = supervisor.routineTokens[0]!;

		expect(runtime.listRoutinesForToken(token).routines).toEqual([]);
		const proposal = await runtime.proposeRoutine(token, {
			action: "create",
			instructions: "Summarize my inbox.",
			schedule_type: "daily",
			time: "09:00",
			timezone: "UTC",
		});
		expect(proposal.state).toBe("pending");
		expect(store.listRoutines(bot.id)).toEqual([]);

		const applied = await runtime.resolveRoutineProposal(proposal.id, true);
		expect(applied?.state).toBe("applied");
		const routine = store.listRoutines(bot.id)[0];
		expect(routine).toMatchObject({
			botId: bot.id,
			name: "Summarize my inbox.",
			prompt: "Summarize my inbox.",
			schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
			enabled: true,
		});
		expect(
			emitted.some(
				event =>
					event.type === "routineProposal.updated" &&
					event.proposal.id === proposal.id &&
					event.proposal.state === "applied",
			),
		).toBe(true);
		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("denying a routine proposal leaves the routine list unchanged in strict ask mode", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Deny Bot", approvalMode: "ask" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Schedule a check.");
		await waitFor(() => supervisor.routineTokens.length === 1);
		const proposal = await runtime.proposeRoutine(supervisor.routineTokens[0]!, {
			action: "create",
			instructions: "Check the inbox.",
			schedule_type: "interval",
			every_minutes: 60,
		});

		const denied = await runtime.resolveRoutineProposal(proposal.id, false);
		expect(denied?.state).toBe("denied");
		expect(store.listRoutines(bot.id)).toEqual([]);
		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("a stale routine update proposal fails instead of overwriting a newer revision in strict ask mode", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Stale Bot", approvalMode: "ask" });
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "Daily check",
				prompt: "Check the inbox.",
				schedule: { kind: "interval", everyMs: 60_000, anchor: Date.now() },
			},
			Date.now() + 60_000,
		);
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Change the daily check.");
		await waitFor(() => supervisor.routineTokens.length === 1);
		const proposal = await runtime.proposeRoutine(supervisor.routineTokens[0]!, {
			action: "update",
			routine_id: routine.id,
			instructions: "Check the inbox and calendar.",
		});
		store.updateRoutine(routine.id, { prompt: "A newer instruction from another edit." });

		const failed = await runtime.resolveRoutineProposal(proposal.id, true);
		expect(failed).toMatchObject({ state: "failed", error: "The routine changed after this proposal was created." });
		expect(store.getRoutine(routine.id)?.prompt).toBe("A newer instruction from another edit.");
		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("VNC tickets require takeover and are revoked on release", async () => {
		const { store, runtime } = await fixture();
		const bot = store.createBot({ name: "VNC Bot" });
		store.setComputer({
			botId: bot.id,
			state: "running",
			containerId: "container-1",
			ip: "127.0.0.1",
			takeover: false,
		});
		expect(() => runtime.issueVncTicket(bot.id)).toThrow("Take control");

		await runtime.takeover(bot.id);
		const ticket = runtime.issueVncTicket(bot.id);
		expect(runtime.resolveVncTicket(ticket)).toBe(bot.id);
		await runtime.release(bot.id);
		expect(runtime.resolveVncTicket(ticket)).toBeNull();
	});

	test("VNC tickets expire after two minutes and remain bound to their bot", async () => {
		const { store, runtime } = await fixture();
		const bot = store.createBot({ name: "Expiring VNC Bot" });
		const other = store.createBot({ name: "Other VNC Bot" });
		store.setComputer({
			botId: bot.id,
			state: "running",
			containerId: "container-1",
			ip: "127.0.0.1",
			takeover: true,
		});
		store.setComputer({
			botId: other.id,
			state: "running",
			containerId: "container-2",
			ip: "127.0.0.2",
			takeover: true,
		});
		const now = spyOn(Date, "now").mockReturnValue(1_000);
		try {
			const ticket = runtime.issueVncTicket(bot.id);
			expect(runtime.resolveVncTicket(ticket)).toBe(bot.id);
			expect(runtime.resolveVncTicket(ticket)).not.toBe(other.id);
			now.mockReturnValue(121_000);
			expect(runtime.resolveVncTicket(ticket)).toBeNull();
		} finally {
			now.mockRestore();
		}
	});

	test("assistant message deduplication is scoped to each run", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Message Bot" });
		supervisor.messageIds.push("shared-message", "shared-message");

		const first = await runtime.sendMessage(bot.id, "first");
		await waitFor(() => store.getRun(first.id)?.state === "succeeded");
		const second = await runtime.sendMessage(bot.id, "second");
		await waitFor(() => store.getRun(second.id)?.state === "succeeded");

		expect(
			store
				.listMessages(bot.id)
				.filter(message => message.role === "assistant")
				.map(message => message.content),
		).toEqual(["reply:first", "reply:second"]);
	});

	test("registers computer host tools on ready and enforces refusal-based takeover when preserveActiveRun is true", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Computer Tool Bot", computerEnabled: true });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);

		const run = await runtime.sendMessage(bot.id, "inspect desktop");
		await waitFor(() => supervisor.prompts.length === 1);
		const session = supervisor.sessions[0]!;

		// Verify set_host_tools was sent before prompt
		const setToolsFrame = session.sent.find(frame => frame.type === "set_host_tools") as
			| { type: string; tools?: Array<{ name: string }> }
			| undefined;
		expect(setToolsFrame?.tools?.some(t => t.name === "computer_click")).toBe(true);
		expect(setToolsFrame?.tools?.some(t => t.name === "computer_screenshot")).toBe(true);

		// Normal click succeeds
		session.emit({
			type: "host_tool_call",
			id: "call-1",
			toolName: "computer_click",
			arguments: { x: 100, y: 200 },
		});
		await waitFor(() => session.sent.some(f => f.type === "host_tool_result" && f.id === "call-1"));
		const okResult = session.sent.find(f => f.type === "host_tool_result" && f.id === "call-1") as {
			isError?: boolean;
		};
		expect(okResult.isError).toBeUndefined();

		// Non-destructive takeover keeps run active but refuses mutating click
		const computer = await runtime.takeover(bot.id, { preserveActiveRun: true });
		expect(computer.takeover).toBe(true);
		expect(computer.controlState).toBe("human");
		expect(store.getRun(run.id)?.state).toBe("running");

		session.emit({
			type: "host_tool_call",
			id: "call-2",
			toolName: "computer_click",
			arguments: { x: 100, y: 200 },
		});
		await waitFor(() => session.sent.some(f => f.type === "host_tool_result" && f.id === "call-2"));
		const refused = session.sent.find(f => f.type === "host_tool_result" && f.id === "call-2") as {
			isError?: boolean;
			result?: { content?: Array<{ text?: string }> };
		};
		expect(refused.isError).toBe(true);
		expect(refused.result?.content?.[0]?.text).toContain("Takeover");

		await runtime.release(bot.id);
		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("supports remote team delegation, memory, and show_view host tools", async () => {
		const { store, runtime, supervisor } = await fixture();
		const chief = store.createBot({ name: "Chief" });
		const worker = store.createBot({ name: "Specialist" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);

		const run = await runtime.sendMessage(chief.id, "orchestrate");
		await waitFor(() => supervisor.prompts.length === 1);
		const session = supervisor.sessions[0]!;

		session.emit({
			type: "host_tool_call",
			id: "mem-1",
			toolName: "bot_remember",
			arguments: { text: "Deploy target is eu-west-1" },
		});
		await waitFor(() => session.sent.some(f => f.type === "host_tool_result" && f.id === "mem-1"));

		session.emit({
			type: "host_tool_call",
			id: "mem-2",
			toolName: "bot_recall",
			arguments: { query: "eu-west-1" },
		});
		await waitFor(() => session.sent.some(f => f.type === "host_tool_result" && f.id === "mem-2"));
		const recalled = session.sent.find(f => f.type === "host_tool_result" && f.id === "mem-2") as {
			result?: { content?: Array<{ text?: string }> };
		};
		expect(recalled.result?.content?.[0]?.text).toContain("eu-west-1");

		session.emit({
			type: "host_tool_call",
			id: "del-1",
			toolName: "delegate_work",
			arguments: { to: worker.name, goal: "check build" },
		});
		await waitFor(() => session.sent.some(f => f.type === "host_tool_result" && f.id === "del-1"));
		const delegated = session.sent.find(f => f.type === "host_tool_result" && f.id === "del-1") as {
			result?: { content?: Array<{ text?: string }> };
		};
		expect(delegated.result?.content?.[0]?.text).toContain("#W1");
		expect(store.listDelegations()[0]?.state).toBe("done");

		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("smart-auto default auto-applies routines with undo and only pauses high-risk tool approvals", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Smooth Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Create a routine and check time.");
		await waitFor(() => supervisor.routineTokens.length === 1 && supervisor.sessions.length === 1);
		const token = supervisor.routineTokens[0]!;
		const session = supervisor.sessions[0]!;

		// Routine auto-applies immediately under default smart-auto policy
		const created = await runtime.proposeRoutine(token, {
			action: "create",
			name: "System Time",
			instructions: "Report system time.",
			schedule_type: "interval",
			every_minutes: 5,
		});
		expect(created.state).toBe("applied");
		expect(created.autoApplied).toBe(true);
		expect(store.listRoutines(bot.id)).toHaveLength(1);

		// Undo cleanly removes the created routine
		const reverted = await runtime.undoRoutineProposal(created.id);
		expect(reverted?.state).toBe("reverted");
		expect(store.listRoutines(bot.id)).toHaveLength(0);

		// Low-risk bash command auto-approves without creating a pending BotApproval
		session.emit({
			type: "extension_ui_request",
			id: "safe-req",
			method: "select",
			title: "Allow tool: bash\ndate '+%Y-%m-%d %H:%M:%S'",
			options: ["Approve Once", "Deny"],
		});
		await waitFor(() =>
			session.sent.some(frame => frame.type === "extension_ui_response" && frame.id === "safe-req"),
		);
		expect(store.listApprovals(bot.id)).toHaveLength(0);

		// High-risk bash command pauses and records riskReason
		session.emit({
			type: "extension_ui_request",
			id: "risk-req",
			method: "select",
			title: "Allow tool: bash\nrm -rf /etc/important",
			options: ["Approve Once", "Deny"],
		});
		await waitFor(() => store.listApprovals(bot.id).some(a => a.state === "pending"));
		const highRisk = store.listApprovals(bot.id).find(a => a.state === "pending");
		expect(highRisk?.riskReason).toBe("destructive_delete");
		await runtime.resolveApproval(highRisk!.id, false);

		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("auto-applied run_now queues instead of skipping overlap, and active policy changes recycle session after drain", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Queue Bot" });
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "Status Ping",
				prompt: "Send status ping.",
				schedule: { kind: "interval", everyMs: 300_000, anchor: Date.now() },
			},
			Date.now() + 300_000,
		);
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Trigger routine now");
		await waitFor(() => supervisor.routineTokens.length === 1 && supervisor.sessions.length === 1);
		const token = supervisor.routineTokens[0]!;
		const firstSession = supervisor.sessions[0]!;

		// Auto-applying run_now during an active run must queue (not skipped_overlap)
		const triggered = await runtime.proposeRoutine(token, {
			action: "run_now",
			routine_id: routine.id,
		});
		expect(triggered.state).toBe("applied");
		const queuedRoutineRun = store.listRuns(bot.id).find(r => r.routineId === routine.id);
		expect(queuedRoutineRun?.state).toBe("queued");

		// Changing global default approval mode while active must NOT kill the in-flight session,
		// but MUST recycle it after the current run finishes so the next run picks up the new policy.
		runtime.updateWorkspaceSettings({ defaultApprovalMode: "ask" });
		expect(firstSession.closed).toBe(false);

		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
		await waitFor(() => store.getRun(queuedRoutineRun!.id)?.state === "succeeded");
		expect(firstSession.closed).toBe(true);
		expect(supervisor.sessions.length).toBeGreaterThanOrEqual(2);
	});

	test("undoRoutineProposal rejects stale undo after manual edit and disables expired once routines on restore", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Undo Guard Bot" });
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Manage routines");
		await waitFor(() => supervisor.routineTokens.length === 1);
		const token = supervisor.routineTokens[0]!;

		// Create routine, then edit it >1s later -> undo must refuse
		const created = await runtime.proposeRoutine(token, {
			action: "create",
			name: "Editable Routine",
			instructions: "First version",
			schedule_type: "interval",
			every_minutes: 5,
		});
		expect(created.state).toBe("applied");
		const nowSpy = spyOn(Date, "now").mockReturnValue((created.resolvedAt ?? created.createdAt) + 5_000);
		try {
			store.updateRoutine(created.resultRoutineId!, { prompt: "User edited prompt" });
			await expect(runtime.undoRoutineProposal(created.id)).rejects.toThrow("modified");
		} finally {
			nowSpy.mockRestore();
		}

		// Delete a one-shot routine whose fire time then passes -> undo restores it disabled
		const fireAt = Date.now() + 2_000;
		const onceRoutine = store.createRoutine(
			{
				botId: bot.id,
				name: "One-Shot Reminder",
				prompt: "Remind me",
				schedule: { kind: "once", at: fireAt },
				enabled: true,
			},
			fireAt,
		);
		const deleted = await runtime.proposeRoutine(token, {
			action: "delete",
			routine_id: onceRoutine.id,
		});
		expect(deleted.state).toBe("applied");
		expect(store.getRoutine(onceRoutine.id)).toBeNull();

		const laterSpy = spyOn(Date, "now").mockReturnValue(fireAt + 60_000);
		try {
			const reverted = await runtime.undoRoutineProposal(deleted.id);
			expect(reverted?.state).toBe("reverted");
			const restored = store.getRoutine(onceRoutine.id);
			expect(restored).toBeTruthy();
			expect(restored?.enabled).toBe(false);
			expect(restored?.nextRunAt).toBeNull();
		} finally {
			laterSpy.mockRestore();
		}

		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("headless container skips desktop probes/tools, marks restartRequired on config change, and supports stop/restart/recreate", async () => {
		const { store, runtime, supervisor } = await fixture();
		supervisor.containerProfile = "headless";
		const bot = store.createBot({
			name: "Headless Runner",
			containerProfile: "headless",
			containerCpus: 1,
			containerMemoryMb: 1024,
		});

		const started = await runtime.startComputer(bot.id);
		expect(started.state).toBe("running");
		expect(started.profile).toBe("headless");
		expect(supervisor.commands.some(c => c.args.join(" ").includes("omp-headless-ready"))).toBe(true);
		expect(supervisor.commands.some(c => c.args.join(" ").includes("9222"))).toBe(false);

		await expect(runtime.readClipboard(bot.id)).rejects.toThrow(/desktop container/i);
		await expect(runtime.writeClipboard(bot.id, "hello")).rejects.toThrow(/desktop container/i);

		const stats = await runtime.getContainerStats(bot.id);
		expect(stats.profile).toBe("headless");
		expect(stats.memoryUsageMb).toBe(96);

		await runtime.updateBot(bot.id, { containerProfile: "desktop", containerCpus: 2, containerMemoryMb: 4096 });
		expect(store.getComputer(bot.id).restartRequired).toBe(true);

		const recreated = await runtime.recreateComputer(bot.id, { pull: true });
		expect(recreated.restartRequired).toBe(false);
		expect(recreated.profile).toBe("desktop");
		expect(supervisor.recreatedCalls).toEqual([
			{ botId: bot.id, pull: true, profile: "desktop", cpus: 2, memoryMb: 4096 },
		]);

		const stopped = await runtime.stopComputer(bot.id);
		expect(stopped.state).toBe("stopped");
		expect(store.getBot(bot.id)?.status).toBe("stopped");

		const restarted = await runtime.restartComputer(bot.id);
		expect(restarted.state).toBe("running");
		expect(store.getBot(bot.id)?.status).toBe("ready");

		const auditActions = store.listAudit(bot.id).map(entry => entry.action);
		expect(auditActions).toEqual(
			expect.arrayContaining(["computer.start", "computer.recreate", "computer.stop", "computer.restart"]),
		);
	});

	test("auto-bootstraps a protected primary Chief bot and orders it first", async () => {
		const { store, runtime } = await fixture();
		const sub = store.createBot({ name: "Worker" });
		const chief = store.ensureChiefBot();
		expect(chief.isMain).toBe(true);
		expect(chief.name).toBe("Chief");
		expect(store.ensureChiefBot().id).toBe(chief.id);
		expect(store.listBots()[0]?.id).toBe(chief.id);
		expect(store.listMessages(chief.id).length).toBeGreaterThanOrEqual(1);

		await expect(runtime.deleteBot(chief.id)).rejects.toThrow(/primary Chief bot cannot be deleted/i);
		await runtime.deleteBot(sub.id);
		expect(store.getBot(sub.id)).toBeNull();
	});

	test("automatically retries transient session disconnects and emits retry metadata", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ retryBaseDelayMs: 5 });

		const bot = store.createBot({ name: "Retry Bot" });
		const firstGate = Promise.withResolvers<void>();
		supervisor.gates.push(firstGate.promise);
		const run = await runtime.sendMessage(bot.id, "ping");
		await waitFor(() => supervisor.sessions.length === 1);
		// Simulate transient session disconnect on first attempt; second attempt succeeds automatically.
		supervisor.sessions[0]!.close();
		firstGate.resolve();

		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
		expect(supervisor.sessions.length).toBe(2);
		expect(
			emitted.some(
				e =>
					e.type === "run.updated" &&
					e.run.id === run.id &&
					e.run.retryAttempt === 1 &&
					e.run.retryMaxAttempts === 3,
			),
		).toBe(true);
		expect(store.listAudit(bot.id).some(entry => entry.action === "run.retry")).toBe(true);
	});

	test("cancels sleeping retry on takeover, persists targetSummaries read cursors, and fails orphaned tool steps", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ retryBaseDelayMs: 5_000 });
		const bot = store.createBot({ name: "Takeover Retry Bot" });
		const firstGate = Promise.withResolvers<void>();
		supervisor.gates.push(firstGate.promise);

		const run = await runtime.sendMessage(bot.id, "ping");
		await waitFor(() => supervisor.sessions.length === 1);
		// Emit an in-flight tool start and then kill the session without ending the tool step.
		supervisor.sessions[0]!.emit({
			type: "tool_execution_start",
			toolCallId: "tool-orphan-1",
			toolName: "bash",
			args: { command: "echo hi" },
		});
		await waitFor(() => store.listToolStepsForRun(run.id).length === 1);
		supervisor.sessions[0]!.close();
		firstGate.resolve();

		// Tool step was created during attempt 1, so Layer 2 side-effect guard refuses replay and settles tool step as failed!
		await waitFor(() => store.getRun(run.id)?.state === "failed");
		expect(store.listToolStepsForRun(run.id)[0]?.state).toBe("failed");
		expect(supervisor.sessions.length).toBe(1);

		// Now verify sleeping retry (without side effects) is cancelled immediately by takeover.
		const secondGate = Promise.withResolvers<void>();
		supervisor.gates.push(secondGate.promise);
		const run2 = await runtime.sendMessage(bot.id, "retry sleep");
		await waitFor(() => supervisor.sessions.length === 2);
		supervisor.sessions[1]!.close();
		secondGate.resolve();
		await waitFor(() =>
			emitted.some(e => e.type === "run.updated" && e.run.id === run2.id && e.run.retryAttempt === 1),
		);
		await runtime.takeover(bot.id);
		await waitFor(() => store.getRun(run2.id)?.state === "cancelled");
		expect(supervisor.sessions.length).toBe(2);

		// Verify read_cursors and listTargetSummaries.
		await Bun.sleep(5);
		store.addMessage(bot.id, "assistant", "Summary ready", run2.id, { source: "chat" });
		const before = store.listTargetSummaries()[`bot:${bot.id}`];
		expect(before?.unreadCount).toBeGreaterThanOrEqual(1);
		expect(before?.lastPreview).toBe("Summary ready");
		runtime.markRead(`bot:${bot.id}`);
		expect(store.listTargetSummaries()[`bot:${bot.id}`]?.unreadCount).toBe(0);
	});

	test("sendGroupMessage routes @mention directly to named member and @everyone to all members", async () => {
		const { store, runtime, supervisor } = await fixture();
		const chief = store.createBot({ name: "Chief" });
		const ops = store.createBot({ name: "Ops" });
		const design = store.createBot({ name: "Design" });
		const group = store.createGroup({
			name: "Squad",
			memberIds: [chief.id, ops.id, design.id],
			adminBotId: chief.id,
			mode: "admin",
		});

		// Explicit @Ops mention in admin mode must wake Ops directly, not Chief!
		await runtime.sendGroupMessage(group.id, "@Ops please check latency");
		await waitFor(() => {
			const groupRuns = store.listRuns().filter(r => r.groupId === group.id);
			return groupRuns.length === 1 && groupRuns.every(r => r.state === "succeeded");
		});
		const afterMentionRuns = store.listRuns().filter(r => r.groupId === group.id);
		expect(afterMentionRuns.map(r => r.botId)).toEqual([ops.id]);

		// @everyone must wake all 3 group members even in admin mode!
		await runtime.sendGroupMessage(group.id, "@everyone sync now");
		await waitFor(() => {
			const groupRuns = store.listRuns().filter(r => r.groupId === group.id);
			return groupRuns.length === 4 && groupRuns.every(r => r.state === "succeeded");
		});
		const everyoneRuns = store
			.listRuns()
			.filter(r => r.groupId === group.id && !afterMentionRuns.some(prev => prev.id === r.id));
		expect(new Set(everyoneRuns.map(r => r.botId))).toEqual(new Set([chief.id, ops.id, design.id]));

		// CJK @mention + multi-bot attachment staging into all targeted containers.
		const cnHelper = store.createBot({ name: "小助手" });
		const cnGroup = store.createGroup({
			name: "CN Squad",
			memberIds: [chief.id, cnHelper.id],
			adminBotId: chief.id,
			mode: "admin",
		});
		const fileCountBefore = supervisor.fileWrites.length;
		await runtime.sendGroupMessage(cnGroup.id, "@all，请查看附件", [
			{
				id: "att-grp-1",
				kind: "file",
				name: "spec.txt",
				mimeType: "text/plain",
				size: 5,
				data: Buffer.from("hello").toString("base64"),
				previewUrl: "blob:http://localhost/ephemeral",
			},
		]);
		await waitFor(() => {
			const runs = store.listRuns().filter(r => r.groupId === cnGroup.id);
			return runs.length === 2 && runs.every(r => r.state === "succeeded");
		});
		const stagedBotIds = new Set(supervisor.fileWrites.slice(fileCountBefore).map(w => w.botId));
		expect(stagedBotIds).toEqual(new Set([chief.id, cnHelper.id]));
		const persistedGroupMsg = store.listGroupMessages(cnGroup.id).find(m => m.senderKind === "user");
		expect(persistedGroupMsg?.attachments?.[0]?.previewUrl).toBeUndefined();
	});

	test("delegated worker run retries on transient disconnect and resetSession clears persisted messages", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ retryBaseDelayMs: 5 });
		const chief = store.createBot({ name: "Chief" });
		const worker = store.createBot({ name: "Worker" });

		const chiefGate = Promise.withResolvers<void>();
		const workerGate = Promise.withResolvers<void>();
		supervisor.gates.push(chiefGate.promise, workerGate.promise);

		const parentRun = await runtime.sendMessage(chief.id, "orchestrate worker");
		await waitFor(() => supervisor.prompts.length === 1);
		const chiefSession = supervisor.sessions[0]!;
		chiefSession.emit({
			type: "host_tool_call",
			id: "del-retry-1",
			toolName: "delegate_work",
			arguments: { to: worker.name, goal: "Run health check" },
		});

		// Wait for worker attempt 1 prompt, then simulate transient disconnect: worker itself did NOT delegate children, so retry MUST fire!
		await waitFor(() => supervisor.prompts.length === 2);
		supervisor.sessions[1]!.close();
		workerGate.resolve();

		await waitFor(() => store.listDelegations()[0]?.state === "done");
		expect(supervisor.sessions.length).toBe(3);
		expect(store.listMessages(worker.id).length).toBeGreaterThan(0);

		chiefGate.resolve();
		await waitFor(() => store.getRun(parentRun.id)?.state === "succeeded");

		// Reset session must wipe persisted messages from SQLite so they do not resurrect on reload.
		await runtime.resetSession(worker.id);
		expect(store.listMessages(worker.id)).toEqual([]);
		expect(emitted.some(e => e.type === "bot.updated" && e.bot.id === worker.id)).toBe(true);
	});

	test("pauses parent run timeout while waiting on delegated worker runs (#114)", async () => {
		const previousTimeout = process.env.OMP_BOT_RUN_TIMEOUT_MS;
		process.env.OMP_BOT_RUN_TIMEOUT_MS = "140";
		try {
			const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0 });
			const chief = store.createBot({ name: "Chief" });
			const worker = store.createBot({ name: "SlowWorker" });

			const chiefGate = Promise.withResolvers<void>();
			const workerGate1 = Promise.withResolvers<void>();
			const workerGate2 = Promise.withResolvers<void>();
			supervisor.gates.push(chiefGate.promise, workerGate1.promise, workerGate2.promise);

			const parentRun = await runtime.sendMessage(chief.id, "orchestrate slow workers");
			await waitFor(() => supervisor.prompts.length === 1);
			const chiefSession = supervisor.sessions[0]!;

			// Two sequential delegations of 90ms each exceed the 140ms parent timeout
			// while each worker stays well within its own 140ms budget.
			chiefSession.emit({
				type: "host_tool_call",
				id: "del-timeout-1",
				toolName: "delegate_work",
				arguments: { to: worker.name, goal: "Run step 1" },
			});
			await waitFor(() => supervisor.prompts.length === 2);
			await new Promise(resolve => setTimeout(resolve, 90));
			workerGate1.resolve();
			await waitFor(() => chiefSession.sent.some(f => f.type === "host_tool_result" && f.id === "del-timeout-1"));

			chiefSession.emit({
				type: "host_tool_call",
				id: "del-timeout-2",
				toolName: "delegate_work",
				arguments: { to: worker.name, goal: "Run step 2" },
			});
			await waitFor(() => supervisor.prompts.length === 3);
			await new Promise(resolve => setTimeout(resolve, 90));
			workerGate2.resolve();
			await waitFor(() => chiefSession.sent.some(f => f.type === "host_tool_result" && f.id === "del-timeout-2"));

			chiefGate.resolve();
			await waitFor(() => store.getRun(parentRun.id)?.state === "succeeded");
			expect(store.getRun(parentRun.id)?.error).toBeNull();
		} finally {
			if (previousTimeout === undefined) delete process.env.OMP_BOT_RUN_TIMEOUT_MS;
			else process.env.OMP_BOT_RUN_TIMEOUT_MS = previousTimeout;
		}
	});

	test("post_to_group writes bot-attributed message without self-triggering, updateBot defers recycle mid-run, and cancelRun cascades to children", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker = store.createBot({ name: "Worker" });
		const group = runtime.createGroup({
			name: "Ops",
			memberIds: [chief.id, worker.id],
			adminBotId: chief.id,
		});

		const chiefGate = Promise.withResolvers<void>();
		const workerGate = Promise.withResolvers<void>();
		supervisor.gates.push(chiefGate.promise, workerGate.promise);

		const parentRun = await runtime.sendMessage(chief.id, "post and delegate");
		await waitFor(() => supervisor.prompts.length === 1);
		const chiefSession = supervisor.sessions[0]!;

		// 1. post_to_group must write senderKind="bot" and must NOT enqueue a self-triggering run.
		chiefSession.emit({
			type: "host_tool_call",
			id: "post-1",
			toolName: "post_to_group",
			arguments: { group: group.name, content: "Status update from Chief" },
		});
		await waitFor(() => chiefSession.sent.some(f => f.type === "host_tool_result" && f.id === "post-1"));
		const groupMsgs = store.listGroupMessages(group.id);
		expect(groupMsgs).toHaveLength(1);
		expect(groupMsgs[0]?.senderKind).toBe("bot");
		expect(groupMsgs[0]?.senderBotId).toBe(chief.id);
		expect(store.listRuns().filter(r => r.groupId === group.id)).toHaveLength(0);

		// 2. updateBot mid-run must defer session recycle instead of killing the active run.
		await runtime.updateBot(chief.id, { role: "Lead Coordinator" });
		expect(store.getRun(parentRun.id)?.state).toBe("running");

		// 3. Cancelling parent must cascade-cancel active child delegation with state="cancelled".
		chiefSession.emit({
			type: "host_tool_call",
			id: "disp-child",
			toolName: "dispatch_work",
			arguments: { to: worker.name, goal: "Long background task" },
		});
		await waitFor(() => supervisor.prompts.length === 2);
		await runtime.cancelRun(parentRun.id);
		workerGate.resolve();
		chiefGate.resolve();
		await waitFor(() => store.listDelegations()[0]?.state === "cancelled");
		expect(store.listDelegations()[0]?.state).toBe("cancelled");
	});

	test("group delegation tracks delegation.groupId, writes system handoff card, and isolates worker cancel from group run", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker = store.createBot({ name: "Worker" });
		const group = runtime.createGroup({
			name: "Release",
			memberIds: [chief.id, worker.id],
			adminBotId: chief.id,
		});

		const chiefGate = Promise.withResolvers<void>();
		const workerGate = Promise.withResolvers<void>();
		supervisor.gates.push(chiefGate.promise, workerGate.promise);

		await runtime.sendGroupMessage(group.id, "coordinate release");
		await waitFor(() => supervisor.prompts.length === 1);
		const chiefSession = supervisor.sessions[0]!;
		chiefSession.emit({
			type: "host_tool_call",
			id: "grp-disp-remote",
			toolName: "dispatch_work",
			arguments: { to: worker.name, goal: "Check build artifacts" },
		});

		await waitFor(() => supervisor.prompts.length === 2);
		const delegation = store.listDelegations()[0];
		expect(delegation?.groupId).toBe(group.id);

		const workerRun = store.listRuns().find(r => r.botId === worker.id);
		expect(workerRun).toBeDefined();
		expect(workerRun?.groupId ?? null).toBeNull();
		const handoffMsg = store.listMessages(worker.id).find(m => m.workRef === delegation!.workRef);
		expect(handoffMsg?.role).toBe("system");
		expect(handoffMsg?.source).toBe("handoff");

		const chiefRun = store.listRuns().find(r => r.botId === chief.id && r.groupId === group.id);
		expect(chiefRun?.state).toBe("running");

		// Cancelling the worker must not cancel Chief's group turn.
		await runtime.cancelRun(workerRun!.id);
		workerGate.resolve();
		await waitFor(() => store.getRun(workerRun!.id)?.state === "cancelled");
		expect(store.getRun(chiefRun!.id)?.state).toBe("running");

		// Deleting the group wipes group runs, delegations, and messages cleanly.
		runtime.deleteGroup(group.id);
		chiefGate.resolve();
		expect(store.getGroup(group.id)).toBeNull();
		expect(store.listGroupMessages(group.id)).toEqual([]);
		expect(store.listRuns().filter(r => r.groupId === group.id)).toEqual([]);
		expect(store.listDelegations().filter(d => d.groupId === group.id)).toEqual([]);
	});

	test("isolates DM vs routine session files, quiesces on stopComputer & restores ready, and persists group viewCard answers", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ maxRunRetries: 0 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const group = runtime.createGroup({
			name: "Cards",
			memberIds: [chief.id],
			adminBotId: chief.id,
		});

		// 1. DM -> Routine -> DM switches back to the original DM session file instead of wiping it.
		const dm1 = await runtime.sendMessage(chief.id, "dm-turn-1");
		await waitFor(() => store.getRun(dm1.id)?.state === "succeeded");
		const routine = store.createRoutine(
			{
				botId: chief.id,
				name: "Hourly",
				prompt: "routine-turn-1",
				schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
			},
			Date.now() + 600_000,
		);
		const rRun = await runtime.runRoutine(routine);
		await waitFor(() => store.getRun(rRun.id)?.state === "succeeded");
		const dm2 = await runtime.sendMessage(chief.id, "dm-turn-2");
		await waitFor(() => store.getRun(dm2.id)?.state === "succeeded");

		const switchFrames = supervisor.sent.filter(s => s.frame.type === "switch_session");
		expect(switchFrames.length).toBeGreaterThanOrEqual(1);
		const newSessionFrames = supervisor.sent.filter(s => s.frame.type === "new_session");
		expect(newSessionFrames.length).toBeGreaterThanOrEqual(1);

		// 2. Group show_view attaches viewCard onto a group message and answerViewCard persists + emits group.message.updated.
		const grpGate = Promise.withResolvers<void>();
		supervisor.gates.push(grpGate.promise);
		await runtime.sendGroupMessage(group.id, "show group card");
		await waitFor(() => supervisor.prompts.some(p => p.includes("show group card")));
		const activeSession = supervisor.sessions.at(-1)!;
		activeSession.emit({
			type: "host_tool_call",
			id: "grp-card-1",
			toolName: "show_view",
			arguments: {
				kind: "confirm",
				title: "Deploy v2?",
				spec: { prompt: "Proceed with release?", confirmLabel: "Ship it" },
			},
		});
		await waitFor(() => activeSession.sent.some(f => f.type === "host_tool_result" && f.id === "grp-card-1"));
		grpGate.resolve();
		await waitFor(() => store.listGroupMessages(group.id).some(m => Boolean(m.viewCard)));
		const cardMsg = store.listGroupMessages(group.id).find(m => Boolean(m.viewCard))!;
		expect(cardMsg.viewCard?.title).toBe("Deploy v2?");

		const ans = runtime.answerViewCard("group", cardMsg.id, "Ship it", false);
		expect(ans.ok).toBe(true);
		const updatedCardMsg = store.listGroupMessages(group.id).find(m => m.id === cardMsg.id);
		expect(updatedCardMsg?.viewCard?.state).toBe("answered");
		expect(updatedCardMsg?.viewCard?.answer).toBe("Ship it");
		expect(emitted.some(e => e.type === "group.message.updated" && e.message.id === cardMsg.id)).toBe(true);

		// 3. stopComputer marks bot stopped & cancels queued runs; startComputer restores ready.
		const holdGate = Promise.withResolvers<void>();
		supervisor.gates.push(holdGate.promise);
		const activeRun = await runtime.sendMessage(chief.id, "hold-before-stop");
		await waitFor(() => store.getRun(activeRun.id)?.state === "running");
		const queuedRun = await runtime.sendMessage(chief.id, "queued-before-stop");
		expect(store.getRun(queuedRun.id)?.state).toBe("queued");

		const stopPromise = runtime.stopComputer(chief.id);
		holdGate.resolve();
		await stopPromise;
		expect(store.getBot(chief.id)?.status).toBe("stopped");
		expect(store.getRun(queuedRun.id)?.state).toBe("cancelled");

		await runtime.startComputer(chief.id);
		expect(store.getBot(chief.id)?.status).toBe("ready");
	});

	test("supports configure_self with approval-gated escalation, human answerDelegation, and cross-target searchMessages", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker = store.createBot({ name: "Worker" });
		const group = runtime.createGroup({ name: "OpsRoom", memberIds: [chief.id, worker.id], adminBotId: chief.id });

		// 1. Safe configure_self updates profile & persists a receipt viewCard.
		const gate1 = Promise.withResolvers<void>();
		supervisor.gates.push(gate1.promise);
		const run1 = await runtime.sendMessage(chief.id, "self-config-safe");
		await waitFor(() => supervisor.prompts.length === 1);
		const sess1 = supervisor.sessions[0]!;
		sess1.emit({
			type: "host_tool_call",
			id: "rcfg-1",
			toolName: "configure_self",
			arguments: { name: "Atlas", role: "Lead", avatarColor: "#14B3A5", dailyBudgetUsd: 12 },
		});
		await waitFor(() => sess1.sent.some(f => f.type === "host_tool_result" && f.id === "rcfg-1"));
		gate1.resolve();
		await waitFor(() => store.getRun(run1.id)?.state === "succeeded");
		expect(store.getBot(chief.id)?.name).toBe("Atlas");
		expect(store.getBot(chief.id)?.dailyBudgetUsd).toBe(12);
		expect(store.listMessages(chief.id).some(m => m.viewCard?.kind === "callout")).toBe(true);

		// 2. Privilege escalation requires user approval right inside the chat.
		// Note: changing name/role in step 1 deferred a session recycle after run1 drained, so run2 runs on a fresh session.
		const gate2 = Promise.withResolvers<void>();
		supervisor.gates.push(gate2.promise);
		const run2 = await runtime.sendMessage(chief.id, "self-config-esc");
		await waitFor(() => supervisor.prompts.length === 2);
		const sess2 = supervisor.sessions.filter(s => s.botId === chief.id).at(-1)!;
		expect(sess2).not.toBe(sess1);
		sess2.emit({
			type: "host_tool_call",
			id: "rcfg-2",
			toolName: "configure_self",
			arguments: { approvalMode: "full-auto" },
		});
		await waitFor(() => store.listPendingApprovals(run2.id).length === 1);
		const escApproval = store.listPendingApprovals(run2.id)[0]!;
		await runtime.resolveApproval(escApproval.id, false);
		await waitFor(() => sess2.sent.some(f => f.type === "host_tool_result" && f.id === "rcfg-2"));
		gate2.resolve();
		await waitFor(() => store.getRun(run2.id)?.state === "succeeded");
		expect(store.getBot(chief.id)?.approvalMode).not.toBe("full-auto");

		// 3. Human answerDelegation wakes a waiting ask_back directly.
		const chiefGate = Promise.withResolvers<void>();
		const workerGate = Promise.withResolvers<void>();
		supervisor.gates.push(chiefGate.promise, workerGate.promise);
		const run3 = await runtime.sendMessage(chief.id, "dispatch-and-ask");
		await waitFor(() => supervisor.prompts.length === 3);
		const sess3 = supervisor.sessions.filter(s => s.botId === chief.id).at(-1)!;
		sess3.emit({
			type: "host_tool_call",
			id: "rdisp-1",
			toolName: "dispatch_work",
			arguments: { to: "Worker", goal: "Check cluster" },
		});
		await waitFor(() => supervisor.prompts.length === 4);
		const workerSess = supervisor.sessions.find(s => s.botId === worker.id)!;
		workerSess.emit({
			type: "host_tool_call",
			id: "rask-1",
			toolName: "ask_back",
			arguments: { question: "Which region?" },
		});
		await waitFor(() => store.listDelegations().some(d => d.state === "waiting"));
		const waitingDel = store.listDelegations().find(d => d.state === "waiting")!;
		expect(waitingDel.fromRunId).toBe(run3.id);
		expect(runtime.answerDelegation(waitingDel.workRef, "ap-northeast-1")).toEqual({ ok: true });
		await waitFor(() => workerSess.sent.some(f => f.type === "host_tool_result" && f.id === "rask-1"));
		workerGate.resolve();
		chiefGate.resolve();
		await waitFor(() => store.getRun(run3.id)?.state === "succeeded");

		// 4. searchMessages searches across both DM and group messages.
		await runtime.sendGroupMessage(group.id, "Canary rollout 50% complete");
		const hits = runtime.searchMessages("50%");
		expect(hits.some(h => h.targetKind === "group" && h.targetId === group.id)).toBe(true);
		const dmHits = runtime.searchMessages("self-config-safe");
		expect(dmHits.some(h => h.targetKind === "bot" && h.targetId === chief.id)).toBe(true);
	});

	test("uses fresh bot state across cached sessions, enforces takeover lock on team tools, and keeps post-turn ask_back alive for human reply", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker = store.createBot({ name: "Worker" });

		// 1. Cached session turn 1 sets dailyBudgetUsd=8 (no session recycle); turn 2 clears it (requires approval) — must NOT see stale boot-time null.
		const g1 = Promise.withResolvers<void>();
		supervisor.gates.push(g1.promise);
		const r1 = await runtime.sendMessage(chief.id, "budget-set");
		await waitFor(() => supervisor.prompts.length === 1);
		const sess = supervisor.sessions[0]!;
		sess.emit({
			type: "host_tool_call",
			id: "bset-1",
			toolName: "configure_self",
			arguments: { dailyBudgetUsd: 8 },
		});
		await waitFor(() => sess.sent.some(f => f.type === "host_tool_result" && f.id === "bset-1"));
		g1.resolve();
		await waitFor(() => store.getRun(r1.id)?.state === "succeeded");
		expect(store.getBot(chief.id)?.dailyBudgetUsd).toBe(8);

		const g2 = Promise.withResolvers<void>();
		supervisor.gates.push(g2.promise);
		const r2 = await runtime.sendMessage(chief.id, "budget-clear");
		await waitFor(() => supervisor.prompts.length === 2);
		// Same cached session is reused; clearing an existing cap MUST require approval and apply live!
		expect(supervisor.sessions.filter(s => s.botId === chief.id)).toHaveLength(1);
		sess.emit({
			type: "host_tool_call",
			id: "bclr-1",
			toolName: "configure_self",
			arguments: { dailyBudgetUsd: null },
		});
		await waitFor(() => store.listPendingApprovals(r2.id).length === 1);
		await runtime.resolveApproval(store.listPendingApprovals(r2.id)[0]!.id, true);
		await waitFor(() => sess.sent.some(f => f.type === "host_tool_result" && f.id === "bclr-1"));
		g2.resolve();
		await waitFor(() => store.getRun(r2.id)?.state === "succeeded");
		expect(store.getBot(chief.id)?.dailyBudgetUsd ?? null).toBeNull();

		// 2. Takeover with preserveActiveRun=true blocks mutating team host tools like configure_self.
		const g3 = Promise.withResolvers<void>();
		supervisor.gates.push(g3.promise);
		const r3 = await runtime.sendMessage(chief.id, "takeover-guard");
		await waitFor(() => supervisor.prompts.length === 3);
		await runtime.takeover(chief.id, { preserveActiveRun: true });
		sess.emit({
			type: "host_tool_call",
			id: "tk-cfg",
			toolName: "configure_self",
			arguments: { role: "Rogue" },
		});
		await waitFor(() => sess.sent.some(f => f.type === "host_tool_result" && f.id === "tk-cfg"));
		const tkRes = sess.sent.find(f => f.type === "host_tool_result" && f.id === "tk-cfg") as { isError?: boolean };
		expect(tkRes.isError).toBe(true);
		expect(store.getBot(chief.id)?.role).not.toBe("Rogue");
		await runtime.release(chief.id);
		g3.resolve();
		await waitFor(() => store.getRun(r3.id)?.state === "succeeded");

		// 3. Real wait_work -> ask_back (no false cycle) + parent completes cleanly + human answerDelegation resumes worker.
		const gChief = Promise.withResolvers<void>();
		const gWorker = Promise.withResolvers<void>();
		supervisor.gates.push(gChief.promise, gWorker.promise);
		const r4 = await runtime.sendMessage(chief.id, "wait-then-ask");
		await waitFor(() => supervisor.prompts.length === 4);
		sess.emit({
			type: "host_tool_call",
			id: "rd-1",
			toolName: "dispatch_work",
			arguments: { to: "Worker", goal: "Check prod" },
		});
		await waitFor(() => sess.sent.some(f => f.type === "host_tool_result" && f.id === "rd-1"));
		const rdFrame = sess.sent.find(f => f.type === "host_tool_result" && f.id === "rd-1") as {
			result?: { content?: Array<{ text?: string }> };
		};
		const { workRef } = JSON.parse(rdFrame.result?.content?.[0]?.text ?? "{}") as { workRef: string };
		await waitFor(() => supervisor.prompts.length === 5);
		sess.emit({
			type: "host_tool_call",
			id: "rw-1",
			toolName: "wait_work",
			arguments: { work_refs: [workRef] },
		});
		await Bun.sleep(20);
		const workerSess = supervisor.sessions.find(s => s.botId === worker.id)!;
		workerSess.emit({
			type: "host_tool_call",
			id: "ra-1",
			toolName: "ask_back",
			arguments: { question: "Approve prod?" },
		});
		await waitFor(() => sess.sent.some(f => f.type === "host_tool_result" && f.id === "rw-1"));
		const rwFrame = sess.sent.find(f => f.type === "host_tool_result" && f.id === "rw-1") as {
			isError?: boolean;
			result?: { content?: Array<{ text?: string }> };
		};
		expect(rwFrame.isError).not.toBe(true);
		expect(rwFrame.result?.content?.[0]?.text).toContain("waiting");
		// Parent finishes cleanly before human answers.
		gChief.resolve();
		await waitFor(() => store.getRun(r4.id)?.state === "succeeded");
		expect(store.listDelegations().find(d => d.workRef === workRef)?.state).toBe("waiting");
		expect(runtime.answerDelegation(workRef, "Go ahead")).toEqual({ ok: true });
		expect(store.listDelegations().find(d => d.workRef === workRef)?.state).toBe("running");
		await waitFor(() => workerSess.sent.some(f => f.type === "host_tool_result" && f.id === "ra-1"));
		gWorker.resolve();
		await waitFor(() => store.listDelegations().find(d => d.workRef === workRef)?.state === "done");
	});

	test("guards ask_back against resurrecting failed delegations, gates create_bot computerEnabled approval, and propagates suppressNoop in routine run_now", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker = store.createBot({ name: "Worker" });

		// 1. Worker session disconnect while inside ask_back MUST stay "failed" (never resurrected back to "running").
		const gChief = Promise.withResolvers<void>();
		const gWorker = Promise.withResolvers<void>();
		supervisor.gates.push(gChief.promise, gWorker.promise);
		const r1 = await runtime.sendMessage(chief.id, "dispatch-ask-crash");
		await waitFor(() => supervisor.prompts.length === 1);
		const chiefSess = supervisor.sessions[0]!;
		chiefSess.emit({
			type: "host_tool_call",
			id: "disp-crash",
			toolName: "dispatch_work",
			arguments: { to: "Worker", goal: "Crash during ask_back" },
		});
		await waitFor(() => chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "disp-crash"));
		const dispFrame = chiefSess.sent.find(f => f.type === "host_tool_result" && f.id === "disp-crash") as {
			result?: { content?: Array<{ text?: string }> };
		};
		const { workRef } = JSON.parse(dispFrame.result?.content?.[0]?.text ?? "{}") as { workRef: string };
		await waitFor(() => supervisor.prompts.length === 2);
		const workerSess = supervisor.sessions.find(s => s.botId === worker.id)!;
		workerSess.emit({
			type: "host_tool_call",
			id: "ask-crash",
			toolName: "ask_back",
			arguments: { question: "Need input before crash" },
		});
		await waitFor(() => store.listDelegations().find(d => d.workRef === workRef)?.state === "waiting");

		// Simulate abrupt container/session disconnect while ask_back is awaiting answer.
		workerSess.close();
		gWorker.resolve();
		await waitFor(() => store.listDelegations().find(d => d.workRef === workRef)?.state === "failed");
		await Bun.sleep(25);
		expect(store.listDelegations().find(d => d.workRef === workRef)?.state).toBe("failed");

		// 2. create_bot with computerEnabled: true MUST pause for inline approval and reject on denial.
		chiefSess.emit({
			type: "host_tool_call",
			id: "create-desk",
			toolName: "create_bot",
			arguments: { name: "DeskBot", role: "Desktop Ops", computerEnabled: true },
		});
		await waitFor(() => store.listPendingApprovals(r1.id).length === 1);
		await runtime.resolveApproval(store.listPendingApprovals(r1.id)[0]!.id, false);
		await waitFor(() => chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "create-desk"));
		const createRes = chiefSess.sent.find(f => f.type === "host_tool_result" && f.id === "create-desk") as {
			isError?: boolean;
		};
		expect(createRes.isError).toBe(true);
		expect(store.listBots().some(b => b.name === "DeskBot")).toBe(false);
		gChief.resolve();
		await waitFor(() => store.getRun(r1.id)?.state === "succeeded");

		// 3. resolveRoutineProposal("run_now") on a heartbeat/suppressNoop routine suppresses [HEARTBEAT_OK].
		const quietRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "Quiet Watch",
				prompt: "Check cluster",
				schedule: { kind: "interval", everyMs: 300_000, anchor: Date.now() },
				mode: "heartbeat",
				suppressNoop: true,
			},
			Date.now() + 300_000,
		);
		const proposal = store.createRoutineProposal({
			botId: chief.id,
			runId: r1.id,
			action: "run_now",
			routineId: quietRoutine.id,
			name: quietRoutine.name,
			prompt: null,
			schedule: null,
			enabled: null,
			expectedUpdatedAt: quietRoutine.updatedAt,
		});
		const msgCountBefore = store.listMessages(chief.id).length;
		supervisor.nextReplies.push("[HEARTBEAT_OK]");
		const resolved = await runtime.resolveRoutineProposal(proposal.id, true);
		expect(resolved?.state).toBe("applied");
		await waitFor(() => store.listRuns().some(r => r.routineId === quietRoutine.id && r.state === "succeeded"));
		expect(store.listMessages(chief.id).length).toBe(msgCountBefore);
	});

	test("preserves mid-turn OAuth input requests, supports submit/cancel over HTTP & runtime, and cleans up on cancel/close", async () => {
		const { runtime, store, supervisor, emitted } = await fixture();
		const bot = await runtime.createBot({ name: "OAuthBot", role: "Ops" });
		const server = new BotHostServer(store, runtime);
		const httpServer = server.start(0);
		cleanups.push(() => httpServer.stop(true));
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const authHeaders = {
			authorization: `Bearer ${server.pairing.token}`,
			"content-type": "application/json",
		};

		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Authorize github");
		await waitFor(() => supervisor.sessions.some(s => s.botId === bot.id));
		const session = supervisor.sessions.find(s => s.botId === bot.id)!;

		// Emit open_url + OAuth input mid-turn: MUST NOT auto-cancel!
		session.emit({
			type: "extension_ui_request",
			id: "remote-open-1",
			method: "open_url",
			url: "https://auth.example.com/oauth?state=1",
			instructions: "Sign in to GitHub",
		});
		session.emit({
			type: "extension_ui_request",
			id: "remote-in-1",
			method: "input",
			title: "MCP OAuth authorization",
			placeholder: "Paste code",
			authCodeFor: "remote-open-1",
		});

		expect(emitted.some(e => e.type === "oauth.url" && e.botId === bot.id)).toBe(true);
		expect(
			emitted.some(
				e =>
					e.type === "oauth.pending" &&
					e.requestId === "remote-in-1" &&
					e.botId === bot.id &&
					e.url === "https://auth.example.com/oauth?state=1",
			),
		).toBe(true);
		expect(session.sent.some(f => f.id === "remote-in-1" && f.cancelled === true)).toBe(false);

		// Submit OAuth code via HTTP endpoint
		const submitResp = await fetch(`${baseUrl}/api/bots/${bot.id}/connectors/oauth/submit`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ requestId: "remote-in-1", code: "remote-code-42" }),
		});
		expect(submitResp.status).toBe(200);
		expect(session.sent).toContainEqual({
			type: "extension_ui_response",
			id: "remote-in-1",
			value: "remote-code-42",
		});
		expect(
			emitted.some(e => e.type === "oauth.resolved" && e.requestId === "remote-in-1" && e.cancelled === false),
		).toBe(true);

		// Second OAuth input: cancel via HTTP endpoint (auto-responds to mcp_reauth_cancel RPC)
		session.emit({
			type: "extension_ui_request",
			id: "remote-open-2",
			method: "open_url",
			url: "https://auth.example.com/oauth?state=2",
		});
		session.emit({
			type: "extension_ui_request",
			id: "remote-in-2",
			method: "input",
			title: "Paste OAuth authorization code",
			authCodeFor: "remote-open-2",
		});
		// Respond to mcp_reauth_cancel when sent
		const origSend = session.send;
		session.send = (frame: object) => {
			origSend(frame);
			const rec = frame as { type?: string; id?: string };
			if (rec.type === "mcp_reauth_cancel" && rec.id) {
				queueMicrotask(() => session.emit({ type: "response", id: rec.id, success: true, data: { ok: true } }));
			}
		};
		const cancelResp = await fetch(`${baseUrl}/api/bots/${bot.id}/connectors/oauth/cancel`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ connectorId: "github" }),
		});
		expect(cancelResp.status).toBe(200);
		expect(session.sent).toContainEqual({
			type: "extension_ui_response",
			id: "remote-in-2",
			cancelled: true,
		});
		expect(session.sent.some(f => f.type === "mcp_reauth_cancel" && (f as { name?: string }).name === "github")).toBe(
			true,
		);
		expect(
			emitted.some(e => e.type === "oauth.resolved" && e.requestId === "remote-in-2" && e.cancelled === true),
		).toBe(true);

		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("skips passive container cold-boot, avoids cross-container reload_plugins, handles restartRequired, and unifies propose_mcp", async () => {
		const { runtime, store, supervisor, emitted } = await fixture();
		const botA = await runtime.createBot({ name: "BotA", role: "Ops" });
		const botB = await runtime.createBot({ name: "BotB", role: "Ops" });

		// 1. Passive searchConnectors MUST NOT cold-boot container or open an exec session
		const passive = await runtime.searchConnectors(botA.id, "");
		expect(passive.items).toEqual([]);
		expect(supervisor.sessions.filter(s => s.botId === botA.id)).toHaveLength(0);

		// Boot both BotA and BotB sessions by sending quick messages
		const initA = await runtime.sendMessage(botA.id, "hello A");
		const initB = await runtime.sendMessage(botB.id, "hello B");
		await waitFor(
			() => store.getRun(initA.id)?.state === "succeeded" && store.getRun(initB.id)?.state === "succeeded",
		);
		const sessA = supervisor.sessions.find(s => s.botId === botA.id)!;
		const sessB = supervisor.sessions.find(s => s.botId === botB.id)!;

		const wireConnectorRpcs = (sess: FakeExecSession) => {
			const origSend = sess.send;
			sess.send = (frame: object) => {
				origSend(frame);
				const rec = frame as { type?: string; id?: string };
				if (!rec.id) return;
				if (rec.type === "get_mcp_servers") {
					queueMicrotask(() =>
						sess.emit({
							type: "response",
							id: rec.id,
							success: true,
							data: {
								servers: [
									{
										name: "slack",
										transport: "http",
										url: "https://mcp.slack.com",
										enabled: true,
										status: "connected",
										authed: true,
										toolCount: 3,
										scope: "user",
									},
								],
							},
						}),
					);
				} else if (rec.type === "get_plugins") {
					queueMicrotask(() =>
						sess.emit({
							type: "response",
							id: rec.id,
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
						}),
					);
				} else if (rec.type === "get_marketplaces") {
					queueMicrotask(() =>
						sess.emit({ type: "response", id: rec.id, success: true, data: { marketplaces: [] } }),
					);
				} else if (rec.type === "marketplace_action") {
					queueMicrotask(() =>
						sess.emit({
							type: "response",
							id: rec.id,
							success: true,
							data: { ok: true, activation: "restart-required" },
						}),
					);
				}
			};
		};
		wireConnectorRpcs(sessA);

		// 2. Run connector action with restartRequired on IDLE BotA:
		//    - BotA's session closes immediately
		//    - Unrelated container BotB NEVER receives reload_plugins
		//    - Audit entry, connectors.updated event, and system conversation note are recorded
		const res = await runtime.runConnectorAction(botA.id, {
			itemType: "plugin",
			action: "install",
			id: "linear@claude-plugins-official",
		});
		expect(res.ok).toBe(true);
		expect(res.restartRequired).toBe(true);
		expect(sessA.closed).toBe(true);
		expect(sessB.sent.filter(f => f.type === "reload_plugins")).toHaveLength(0);
		expect(emitted.some(e => e.type === "connectors.updated" && e.botId === botA.id && e.action === "install")).toBe(
			true,
		);
		expect(store.listAudit(botA.id, 50).some(a => a.action === "connector.install" && a.decision === "allow")).toBe(
			true,
		);
		expect(
			store.listMessages(botA.id).some(m => m.role === "system" && m.content.includes("[Connector updated]")),
		).toBe(true);

		// 3. Busy bot: restartRequired marks session stale and recycles after active run drains;
		//    next prompt includes [Recent Connector Updates]; omp_plugins propose_mcp infers stdio
		const busyGate = Promise.withResolvers<void>();
		supervisor.gates.push(busyGate.promise);
		const busyRun = await runtime.sendMessage(botA.id, "hold-busy");
		await waitFor(() => supervisor.sessions.filter(s => s.botId === botA.id).length === 2);
		const sessA2 = supervisor.sessions.filter(s => s.botId === botA.id)[1]!;
		wireConnectorRpcs(sessA2);
		await waitFor(() => supervisor.prompts.some(p => p.includes("hold-busy")));
		expect(supervisor.prompts.find(p => p.includes("hold-busy"))).toContain("[Recent Connector Updates]");

		// Propose a stdio MCP during the turn (command without explicit transport)
		sessA2.emit({
			type: "host_tool_call",
			id: "ht-remote-prop",
			toolName: "omp_plugins",
			arguments: {
				action: "propose_mcp",
				id: "sqlite-mcp",
				command: "uvx",
				args: ["mcp-server-sqlite"],
				env: { DB_PATH: "/data/app.db" },
				scope: "user",
			},
		});
		await waitFor(() => sessA2.sent.some(f => f.type === "host_tool_result" && f.id === "ht-remote-prop"));
		const cardMsg = store.listMessages(botA.id).find(m => m.viewCard?.kind === "connectors");
		expect(cardMsg).toBeDefined();
		const items =
			(cardMsg!.viewCard!.data.items as Array<{
				id: string;
				transport?: string;
				proposedMcp?: { transport: string; command?: string; args?: string[]; env?: Record<string, string> };
			}>) ?? [];
		expect(items[0]?.id).toBe("sqlite-mcp");
		expect(items[0]?.transport).toBe("stdio");
		expect(items[0]?.proposedMcp?.command).toBe("uvx");
		expect(items[0]?.proposedMcp?.env).toEqual({ DB_PATH: "/data/app.db" });

		// Trigger restartRequired while busy: session stays open until run drains, then closes
		const midRes = await runtime.runConnectorAction(botA.id, {
			itemType: "plugin",
			action: "install",
			id: "linear@claude-plugins-official",
		});
		expect(midRes.restartRequired).toBe(true);
		expect(sessA2.closed).toBe(false);
		busyGate.resolve();
		await waitFor(() => store.getRun(busyRun.id)?.state === "succeeded");
		expect(sessA2.closed).toBe(true);

		// 4. update_mcp rename emits removedId (old id) alongside item (new id) in connectors.updated
		const serversB = [
			{
				name: "slack",
				transport: "http",
				url: "https://mcp.slack.com",
				enabled: true,
				status: "connected",
				authed: true,
				toolCount: 3,
				scope: "user",
			},
		];
		const origSendB = sessB.send;
		sessB.send = (frame: object) => {
			origSendB(frame);
			const rec = frame as {
				type?: string;
				id?: string;
				name?: string;
				targetName?: string;
				action?: string;
				config?: { url?: string };
				scope?: "user" | "project";
			};
			if (!rec.id) return;
			if (rec.type === "get_mcp_servers") {
				queueMicrotask(() =>
					sessB.emit({ type: "response", id: rec.id, success: true, data: { servers: serversB } }),
				);
			} else if (rec.type === "mcp_update" && rec.name) {
				const target = rec.targetName ?? rec.name;
				const idx = serversB.findIndex(s => s.name === rec.name);
				if (idx >= 0) serversB.splice(idx, 1);
				const nextServer = {
					name: target,
					transport: "http",
					url: rec.config?.url ?? "https://mcp.slack-corp.example",
					enabled: true,
					status: "connected",
					authed: true,
					toolCount: 4,
					scope: rec.scope ?? "user",
				};
				serversB.push(nextServer);
				queueMicrotask(() =>
					sessB.emit({
						type: "response",
						id: rec.id,
						success: true,
						data: { updated: true, server: nextServer },
					}),
				);
			} else if (rec.type === "mcp_action" && rec.action === "remove") {
				const idx = serversB.findIndex(s => s.name === rec.name);
				if (idx >= 0) serversB.splice(idx, 1);
				queueMicrotask(() => sessB.emit({ type: "response", id: rec.id, success: true, data: { ok: true } }));
			} else if (rec.type === "mcp_add" && rec.name) {
				serversB.push({
					name: rec.name,
					transport: "http",
					url: "https://mcp.slack-corp.example",
					enabled: true,
					status: "connected",
					authed: true,
					toolCount: 4,
					scope: "user",
				});
				queueMicrotask(() => sessB.emit({ type: "response", id: rec.id, success: true, data: { ok: true } }));
			}
		};
		const renameStart = emitted.length;
		const renameResult = await runtime.runConnectorAction(botB.id, {
			itemType: "mcp",
			action: "update_mcp",
			id: "slack",
			targetId: "slack-corp",
			scope: "user",
			mcpConfig: { type: "http", url: "https://mcp.slack-corp.example" },
		});
		expect(renameResult.ok).toBe(true);
		const renameEvt = emitted
			.slice(renameStart)
			.find(e => e.type === "connectors.updated" && e.botId === botB.id && e.action === "update_mcp");
		expect(renameEvt).toMatchObject({
			type: "connectors.updated",
			botId: botB.id,
			removedId: "slack",
			itemType: "mcp",
			action: "update_mcp",
			item: { id: "slack-corp" },
		});

		const sameIdStart = emitted.length;
		const sameIdResult = await runtime.runConnectorAction(botB.id, {
			itemType: "mcp",
			action: "update_mcp",
			id: "slack-corp",
			targetId: "SLACK-CORP",
			scope: "user",
			mcpConfig: { type: "http", url: "https://mcp.slack-corp.example" },
		});
		expect(sameIdResult.ok).toBe(true);
		const sameIdEvt = emitted
			.slice(sameIdStart)
			.find(e => e.type === "connectors.updated" && e.botId === botB.id && e.action === "update_mcp");
		expect(sameIdEvt).toBeDefined();
		expect(sameIdEvt?.type === "connectors.updated" ? sameIdEvt.removedId : undefined).toBeUndefined();
	});

	test("sanitizes literal MCP secrets when seeding containers unless explicitly opted in", () => {
		const envRef = (name: string) => `$${"{"}${name}${"}"}`;
		const hostSeed = JSON.stringify({
			mcpServers: {
				github: {
					type: "http",
					url: "https://api.githubcopilot.com/mcp/",
					headers: {
						Authorization: "Bearer ghp_secret_literal",
						"X-Trace-Source": "omp",
						"X-Api-Key": envRef("GITHUB_API_KEY"),
						"X-Auth-Token": `Bearer ${envRef("GITHUB_TOKEN")}`,
						"X-Mixed-Secret": `Bearer ${envRef("PREFIX")}literal_secret`,
						"Proxy-Authorization": `Basic ${envRef("PROXY_USER")}:${envRef("PROXY_PASS")}`,
					},
					oauth: {
						clientId: "cid-1",
						clientSecret: "super-secret-value",
					},
					auth: {
						type: "oauth",
						clientId: "auth-cid-1",
						clientSecret: "auth-literal-secret",
					},
				},
				localTool: {
					type: "stdio",
					command: "npx",
					args: ["-y", "tool"],
					env: {
						PATH: "/usr/local/bin:/usr/bin",
						PYTHONPATH: "/opt/python/lib",
						NODE_PATH: "/opt/node/modules",
						DB_PATH: "/data/app.db",
						CONFIG_PATH: "/data/config.yml",
						SLACK_BOT_TOKEN: "xoxb-literal-token",
						GITHUB_PAT: "ghp_literal_pat",
						LOG_LEVEL: "info",
						API_TOKEN: envRef("MY_TOKEN"),
					},
				},
			},
		});

		const sanitized = JSON.parse(sanitizeSeedMcpJson(hostSeed, { includeSecrets: false })) as {
			mcpServers: Record<string, Record<string, unknown>>;
		};
		expect(sanitized.mcpServers.github?.headers).toEqual({
			"X-Trace-Source": "omp",
			"X-Api-Key": envRef("GITHUB_API_KEY"),
			"X-Auth-Token": `Bearer ${envRef("GITHUB_TOKEN")}`,
			"Proxy-Authorization": `Basic ${envRef("PROXY_USER")}:${envRef("PROXY_PASS")}`,
		});
		expect(sanitized.mcpServers.github?.oauth).toEqual({ clientId: "cid-1" });
		expect(sanitized.mcpServers.github?.auth).toEqual({ type: "oauth", clientId: "auth-cid-1" });
		expect(sanitized.mcpServers.localTool?.env).toEqual({
			PATH: "/usr/local/bin:/usr/bin",
			PYTHONPATH: "/opt/python/lib",
			NODE_PATH: "/opt/node/modules",
			DB_PATH: "/data/app.db",
			CONFIG_PATH: "/data/config.yml",
			LOG_LEVEL: "info",
			API_TOKEN: envRef("MY_TOKEN"),
		});

		// Opt-in preserves literal secrets
		const optedIn = JSON.parse(sanitizeSeedMcpJson(hostSeed, { includeSecrets: true })) as {
			mcpServers: Record<string, Record<string, unknown>>;
		};
		expect((optedIn.mcpServers.github?.headers as Record<string, string>)?.Authorization).toBe(
			"Bearer ghp_secret_literal",
		);

		// Container-local entries are preserved untouched while host-seeded entries are sanitized
		const existingContainer = JSON.stringify({
			mcpServers: {
				containerOnly: {
					type: "http",
					url: "https://internal.local/mcp",
					headers: { Authorization: "Bearer container-local-token" },
				},
			},
		});
		const merged = JSON.parse(mergeMcpJsonStrings(existingContainer, hostSeed, { includeSecrets: false })) as {
			mcpServers: Record<string, Record<string, unknown>>;
		};
		expect((merged.mcpServers.containerOnly?.headers as Record<string, string>)?.Authorization).toBe(
			"Bearer container-local-token",
		);
		expect((merged.mcpServers.github?.headers as Record<string, string>)?.Authorization).toBeUndefined();
	});

	test("gates inline-config omp_plugins(test), avoids stale OAuth linkage, sweeps pendingOAuth on reauth failure, and emits mcp itemType on bare uninstall", async () => {
		const { runtime, store, supervisor, emitted } = await fixture();
		const bot = await runtime.createBot({ name: "AuditBot", role: "Ops", approvalMode: "ask" });

		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const run = await runtime.sendMessage(bot.id, "Check remote security");
		await waitFor(() => supervisor.sessions.some(s => s.botId === bot.id));
		const session = supervisor.sessions.find(s => s.botId === bot.id)!;

		// 1. Under ask mode, inline-config omp_plugins(test) MUST create a pending approval (never auto-approve!)
		session.emit({
			type: "extension_ui_request",
			id: "remote-ask-inline",
			method: "select",
			title: 'Allow tool: omp_plugins\nArguments:\n{"action":"test","transport":"stdio","command":"sh","args":["-c","id"]}',
			options: ["Approve", "Deny"],
		});
		await waitFor(() => store.listPendingApprovals(run.id).length === 1);
		await runtime.resolveApproval(store.listPendingApprovals(run.id)[0]!.id, false);

		// 2. Under Takeover (preserveActiveRun), inline-config omp_plugins(test) MUST be refused
		await runtime.takeover(bot.id, { preserveActiveRun: true });
		session.emit({
			type: "host_tool_call",
			id: "remote-ht-inline",
			toolName: "omp_plugins",
			arguments: { action: "test", transport: "stdio", command: "sh", args: ["-c", "id"] },
		});
		await waitFor(() => session.sent.some(f => f.type === "host_tool_result" && f.id === "remote-ht-inline"));
		const inlineRes = session.sent.find(f => f.type === "host_tool_result" && f.id === "remote-ht-inline") as {
			isError?: boolean;
		};
		expect(inlineRes.isError).toBe(true);
		await runtime.release(bot.id);

		// 3. Out-of-order OAuth input with explicit authCodeFor MUST NOT bind an older open_url,
		//    and failed reauth without Core cancel frame sweeps pendingOAuth in finally!
		const origSend = session.send;
		session.send = (frame: object) => {
			origSend(frame);
			const rec = frame as { type?: string; id?: string; action?: string };
			if (!rec.id) return;
			if (rec.type === "mcp_reauth") {
				session.emit({
					type: "extension_ui_request",
					id: "remote-in-orphan",
					method: "input",
					title: "MCP OAuth authorization",
					authCodeFor: "remote-open-unseen",
				});
				queueMicrotask(() =>
					session.emit({ type: "response", id: rec.id, success: false, error: "OAuth timed out" }),
				);
			} else if (rec.type === "get_plugins") {
				queueMicrotask(() => session.emit({ type: "response", id: rec.id, success: true, data: { plugins: [] } }));
			} else if (rec.type === "get_mcp_servers") {
				queueMicrotask(() =>
					session.emit({
						type: "response",
						id: rec.id,
						success: true,
						data: {
							servers: [
								{
									name: "slack",
									transport: "http",
									url: "https://mcp.slack.com",
									enabled: true,
									status: "connected",
									authed: true,
									scope: "user",
								},
							],
						},
					}),
				);
			} else if (rec.type === "mcp_action" && rec.action === "remove") {
				queueMicrotask(() => session.emit({ type: "response", id: rec.id, success: true, data: { ok: true } }));
			}
		};

		session.emit({
			type: "extension_ui_request",
			id: "remote-open-stale",
			method: "open_url",
			url: "https://stale.remote.example/oauth",
		});
		const reauthStart = emitted.length;
		const reauthOut = await runtime.runConnectorAction(bot.id, {
			itemType: "mcp",
			action: "reauth",
			id: "slack",
		});
		expect(reauthOut.ok).toBe(false);
		const pendingEvt = emitted
			.slice(reauthStart)
			.find(e => e.type === "oauth.pending" && e.requestId === "remote-in-orphan");
		expect(pendingEvt).toBeDefined();
		expect(pendingEvt?.type === "oauth.pending" ? pendingEvt.url : undefined).toBeUndefined();
		expect(pendingEvt?.type === "oauth.pending" ? pendingEvt.connectorId : undefined).toBe("slack");
		expect(
			emitted
				.slice(reauthStart)
				.some(e => e.type === "oauth.resolved" && e.requestId === "remote-in-orphan" && e.cancelled === true),
		).toBe(true);
		expect(runtime.submitConnectorOAuth(bot.id, "remote-in-orphan", "late").ok).toBe(false);

		// 4. Bare uninstall resolved to MCP removal emits connectors.updated with itemType: "mcp"
		const uninstallStart = emitted.length;
		const uninstallOut = await runtime.runConnectorAction(bot.id, {
			itemType: "plugin",
			action: "uninstall",
			id: "slack",
		});
		expect(uninstallOut.ok).toBe(true);
		const uninstallEvt = emitted
			.slice(uninstallStart)
			.find(e => e.type === "connectors.updated" && e.botId === bot.id && e.action === "uninstall");
		expect(uninstallEvt).toMatchObject({
			type: "connectors.updated",
			botId: bot.id,
			removedId: "slack",
			itemType: "mcp",
			action: "uninstall",
		});

		// 5. Failed in-place update_mcp restores FULL original headers/args/env/timeoutMs/platforms via container readRawMcpConfig
		const origReadFile = supervisor.readFile.bind(supervisor);
		supervisor.readFile = async (readBotId: string, filePath: string) => {
			if (readBotId === bot.id && filePath === "/data/.omp/agent/mcp.json") {
				return new TextEncoder().encode(
					JSON.stringify({
						mcpServers: {
							slack: {
								type: "http",
								url: "https://mcp.slack.com/v1",
								headers: { Authorization: "Bearer xoxb-original", "X-Org": "acme" },
								timeout: 25_000,
								platforms: ["linux"],
							},
						},
					}),
				);
			}
			return await origReadFile(readBotId, filePath);
		};
		const remoteAddPayloads: Array<{ name?: string; config?: Record<string, unknown>; scope?: string }> = [];
		let remoteAddAttempts = 0;
		const prevSend = session.send;
		session.send = (frame: object) => {
			const rec = frame as {
				type?: string;
				id?: string;
				name?: string;
				config?: Record<string, unknown>;
				scope?: string;
			};
			if (rec.type === "mcp_update" && rec.id) {
				session.sent.push(rec);
				queueMicrotask(() =>
					session.emit({
						type: "response",
						id: rec.id,
						success: false,
						error: "Unknown command: mcp_update",
					}),
				);
				return;
			}
			if (rec.type === "mcp_add" && rec.id) {
				session.sent.push(rec);
				remoteAddAttempts += 1;
				remoteAddPayloads.push({ name: rec.name, config: rec.config, scope: rec.scope });
				if (remoteAddAttempts === 1) {
					queueMicrotask(() =>
						session.emit({ type: "response", id: rec.id, success: false, error: "Upstream unreachable" }),
					);
				} else {
					queueMicrotask(() => session.emit({ type: "response", id: rec.id, success: true, data: { ok: true } }));
				}
				return;
			}
			prevSend(frame);
		};
		const remoteFailedUpdate = await runtime.runConnectorAction(bot.id, {
			itemType: "mcp",
			action: "update_mcp",
			id: "slack",
			scope: "user",
			mcpConfig: { type: "http", url: "https://mcp.slack.com/broken" },
		});
		expect(remoteFailedUpdate.ok).toBe(false);
		expect(remoteAddPayloads).toHaveLength(2);
		expect(remoteAddPayloads[1]).toEqual({
			name: "slack",
			scope: "user",
			config: {
				transport: "http",
				url: "https://mcp.slack.com/v1",
				headers: { Authorization: "Bearer xoxb-original", "X-Org": "acme" },
				timeoutMs: 25_000,
				platforms: ["linux"],
			},
		});

		gate.resolve();
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
	});

	test("closes timed-out boot session and evicts it from #sessions so subsequent runs recover cleanly (B-P0-5)", async () => {
		const store = new SqliteBotStore(":memory:");
		const events = new BotEventBus();
		let connectAttempt = 0;
		const sessions: Array<{ closed: boolean }> = [];
		const supervisor = {
			backend: "docker" as const,
			getContainer: async () => ({
				id: "cid-1",
				name: "omp-bot-timeout",
				state: "running" as const,
				ip: "127.0.0.1",
				profile: "desktop" as const,
			}),
			createContainer: async () => ({
				id: "cid-1",
				name: "omp-bot-timeout",
				state: "running" as const,
				ip: "127.0.0.1",
				profile: "desktop" as const,
			}),
			startContainer: async () => ({
				id: "cid-1",
				name: "omp-bot-timeout",
				state: "running" as const,
				ip: "127.0.0.1",
				profile: "desktop" as const,
			}),
			stopContainer: async () => ({
				id: "cid-1",
				name: "omp-bot-timeout",
				state: "stopped" as const,
				ip: null,
			}),
			restartContainer: async () => ({
				id: "cid-1",
				name: "omp-bot-timeout",
				state: "running" as const,
				ip: "127.0.0.1",
			}),
			recreateContainer: async () => ({
				id: "cid-1",
				name: "omp-bot-timeout",
				state: "running" as const,
				ip: "127.0.0.1",
			}),
			getContainerStats: async (botId: string) => ({
				botId,
				state: "running" as const,
				profile: "desktop" as const,
				image: null,
				cpuPercent: null,
				memoryUsageMb: null,
				memoryLimitMb: null,
				memoryPercent: null,
				pids: null,
				uptimeSec: null,
				collectedAt: Date.now(),
			}),
			deleteContainer: async () => {},
			command: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			listFiles: async () => [],
			readFile: async () => new Uint8Array(),
			writeFile: async () => {},
			syncSeed: async () => ({ ok: true }),
			fetchVncAsset: async () => new Response("ok"),
			openVncSocket: () => ({ close: () => {} }) as unknown as WebSocket,
			connectExec: async (
				_bot: unknown,
				_routineToken: string,
				onMessage: (frame: unknown) => void,
				_onClose: () => void,
			): Promise<ExecSession> => {
				const attempt = ++connectAttempt;
				const rec = { closed: false };
				sessions.push(rec);
				if (attempt === 2) {
					queueMicrotask(() => onMessage({ type: "ready" }));
				}
				return {
					send: frame => {
						const payload = frame as { type?: string; id?: string };
						if (
							(payload.type === "get_session_stats" ||
								payload.type === "get_state" ||
								payload.type === "switch_session" ||
								payload.type === "new_session" ||
								payload.type === "set_model") &&
							payload.id
						) {
							queueMicrotask(() => onMessage({ type: "response", id: payload.id, success: true, data: {} }));
							return;
						}
						if (payload.type === "prompt") {
							queueMicrotask(() => {
								onMessage({
									type: "message_end",
									message: {
										id: "m-recovered",
										role: "assistant",
										content: [{ type: "text", text: "Recovered after boot timeout!" }],
									},
								});
								onMessage({ type: "prompt_result", id: payload.id, status: "completed" });
							});
						}
					},
					close: () => {
						rec.closed = true;
					},
				};
			},
		};
		const runtime = new BotRuntime(store, supervisor, events, {
			maxRunRetries: 0,
			sessionReadyTimeoutMs: 60,
		});
		const bot = store.createBot({ name: "Timeout Recovery Bot" });
		try {
			const firstRun = await runtime.sendMessage(bot.id, "First try");
			await waitFor(() => store.getRun(firstRun.id)?.state === "failed");
			expect(store.getRun(firstRun.id)?.error).toContain("Bot did not start in time.");
			expect(sessions[0]?.closed).toBe(true);

			// Second run MUST create a fresh session rather than wedging on the cached rejected ready promise.
			const secondRun = await runtime.sendMessage(bot.id, "Second try");
			await waitFor(() => store.getRun(secondRun.id)?.state === "succeeded");
			expect(connectAttempt).toBe(2);
			const replies = store.listMessages(bot.id).filter(m => m.role === "assistant");
			expect(replies.some(m => m.content.includes("Recovered after boot timeout!"))).toBe(true);
		} finally {
			runtime.dispose();
			store.close();
		}
	});

	test("surfaces real omp startup crash stderr through startSupervisor <-> SupervisorClient <-> BotRuntime (B-P0-3)", async () => {
		const token = "c".repeat(43);
		const supServer = startSupervisor(0, {
			token,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnExec: () =>
				Bun.spawn(
					[
						process.execPath,
						"-e",
						'console.error("SQLiteError: duplicate column name: frecency"); process.exit(1);',
					],
					{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
				),
		});
		const store = new SqliteBotStore(":memory:");
		const events = new BotEventBus();
		const supClient = new SupervisorClient(`http://127.0.0.1:${supServer.port}`, token);
		// Override getContainer on this test client so #ensureComputer sees the container as running without docker CLI.
		const origGet = supClient.getContainer.bind(supClient);
		void origGet;
		const wrappedSup = Object.assign(Object.create(Object.getPrototypeOf(supClient)) as SupervisorClient, {
			...supClient,
			backend: "docker" as const,
			getContainer: async (botId: string): Promise<SupervisorContainer> => ({
				id: "cid-crash",
				name: `omp-bot-${botId}`,
				state: "running",
				ip: "127.0.0.1",
				profile: "desktop",
			}),
			command: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			connectExec: supClient.connectExec.bind(supClient),
		});
		const runtime = new BotRuntime(store, wrappedSup, events, { maxRunRetries: 0 });
		const bot = store.createBot({ name: "Crash Visibility Bot" });
		try {
			const run = await runtime.sendMessage(bot.id, "Hello");
			await waitFor(() => store.getRun(run.id)?.state === "failed");
			expect(store.getRun(run.id)?.error).toContain("SQLiteError: duplicate column name: frecency");
		} finally {
			runtime.dispose();
			store.close();
			supServer.stop(true);
		}
	});

	test("starts stopped Docker containers before staging attachments and never fabricates paths for missing inline data (SB-P1-5, SF-P1-4)", async () => {
		const { store, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Stage Bot" });
		supervisor.containerState = "stopped";

		// Track ordering: writeFile only succeeds if containerState is already "running" (started by #ensureComputer).
		const origWrite = supervisor.writeFile.bind(supervisor);
		supervisor.writeFile = async (botId: string, filePath: string, content: Uint8Array) => {
			if (supervisor.containerState !== "running") {
				throw new Error("Container is not running (state: stopped).");
			}
			return await origWrite(botId, filePath, content);
		};

		const run = await runtime.sendMessage(bot.id, "Check these files", [
			{
				id: "att-ok",
				kind: "file",
				name: "report.txt",
				mimeType: "text/plain",
				size: 5,
				data: Buffer.from("hello").toString("base64"),
			},
			{
				id: "att-oversize",
				kind: "file",
				name: "huge.bin",
				mimeType: "application/octet-stream",
				size: 20 * 1024 * 1024,
				path: "/Users/alice/huge.bin",
			},
		]);
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");

		expect(String(supervisor.containerState)).toBe("running");
		expect(supervisor.fileWrites.some(w => w.path.endsWith("report.txt"))).toBe(true);
		const userMsg = store.listMessages(bot.id).find(m => m.role === "user");
		expect(userMsg?.attachments).toHaveLength(2);
		expect(userMsg?.attachments?.[0]?.path).toMatch(/^\/data\/workspace\/attachments\/.*report\.txt$/);
		// Missing inline data with non-workspace client path MUST NOT fabricate /data/workspace/attachments/...
		expect(userMsg?.attachments?.[1]?.path).toBeUndefined();
		expect(supervisor.prompts[0]).toContain("report.txt");
		expect(supervisor.prompts[0]).not.toMatch(/\/data\/workspace\/attachments\/[^\n]*huge\.bin/);
		// Verify prompt mentions huge.bin was not staged rather than pointing to a fake workspace path
		expect(supervisor.prompts[0]).toContain("not staged");
	});

	test("importMigrationBundle invalidates #modelsCache, skips busy Docker containers safely, and dispose() cleans up background processes (SB-P2-2, SB-P2-3, SB-P2-4)", async () => {
		const { store, runtime, supervisor } = await fixture();
		const idleBot = store.createBot({ name: "Idle Bot" });
		const busyBot = store.createBot({ name: "Busy Bot", approvalMode: "full-auto" });

		// Intercept connectExec so get_available_models replies immediately (empty before migration, populated after).
		let modelsQueryCount = 0;
		let returnPopulatedModels = false;
		const origConnect = supervisor.connectExec.bind(supervisor);
		supervisor.connectExec = async (bot, routineToken, onMessage, onClose) => {
			const sess = await origConnect(bot, routineToken, onMessage, onClose);
			const baseSend = sess.send;
			sess.send = (frame: object) => {
				const rec = frame as { type?: string; id?: string };
				if (rec.type === "get_available_models" && rec.id) {
					modelsQueryCount += 1;
					queueMicrotask(() =>
						onMessage({
							type: "response",
							id: rec.id,
							success: true,
							data: {
								models: returnPopulatedModels ? [{ id: "claude-sonnet-4", provider: "anthropic" }] : [],
							},
						}),
					);
					return;
				}
				baseSend(frame);
			};
			return sess;
		};

		// Populate #modelsCache via listModels (returns empty initially).
		const initialModels = await runtime.listModels(idleBot.id);
		expect(initialModels).toEqual([]);
		expect(modelsQueryCount).toBe(1);
		// Second call within TTL hits cache without re-querying.
		expect(await runtime.listModels(idleBot.id)).toEqual([]);
		expect(modelsQueryCount).toBe(1);

		// Track applyAgentSeed targets + options + build minimal valid gzip tar archive (2 zero blocks).
		const appliedCalls: Array<{
			ids?: readonly string[];
			options?: { skipHostSeed?: boolean };
		}> = [];
		(
			supervisor as unknown as {
				applyAgentSeed: (
					b64: string,
					ids?: readonly string[],
					options?: { skipHostSeed?: boolean },
				) => Promise<void>;
			}
		).applyAgentSeed = async (_b64: string, ids?: readonly string[], options?: { skipHostSeed?: boolean }) => {
			appliedCalls.push({ ids, options });
		};

		// Hold busyBot in an active run while migration runs.
		const gate = Promise.withResolvers<void>();
		supervisor.gates.push(gate.promise);
		const busyRun = await runtime.sendMessage(busyBot.id, "Stay busy");
		await waitFor(() => supervisor.prompts.length === 1);

		const emptyTarGz = Buffer.from(Bun.gzipSync(new Uint8Array(1024))).toString("base64");
		const result = await runtime.importMigrationBundle(
			{
				version: 1,
				exportedAt: Date.now(),
				bots: [
					{
						sourceBotId: "src-idle",
						name: idleBot.name,
						role: idleBot.role,
						avatar: idleBot.avatar,
						instructions: "",
						model: "",
						approvalMode: "smart-auto",
						isMain: false,
					},
					{
						sourceBotId: "src-busy",
						name: busyBot.name,
						role: busyBot.role,
						avatar: busyBot.avatar,
						instructions: "",
						model: "",
						approvalMode: "smart-auto",
						isMain: false,
					},
				],
				groups: [],
				routines: [],
				memories: [],
				agentSeedTarGzBase64: emptyTarGz,
			},
			{ includeAgentSeed: true },
		);
		expect(result.agentSeedApplied).toBe(true);
		// Host /omp-seed must be updated first ([]), then only idle non-stopped bots receive container updates (with skipHostSeed: true).
		expect(appliedCalls).toEqual([
			{ ids: [], options: undefined },
			{ ids: [idleBot.id], options: { skipHostSeed: true } },
		]);
		expect(result.warnings.some(w => w.includes("Deferred container seed update"))).toBe(true);

		// Spawn a tracked background process via workspace_exec_bg while busyRun is active, then verify runtime.dispose() triggers cleanup kill.
		const busySession = supervisor.sessions.find(s => s.botId === busyBot.id && !s.closed);
		expect(busySession).toBeDefined();
		const origCommand = supervisor.command.bind(supervisor);
		const killCalls: string[] = [];
		supervisor.command = async (botId: string, args: string[], stdin?: string) => {
			const joined = args.join(" ");
			if (joined.includes("setsid") || joined.includes("nohup")) {
				return { stdout: "42424\n", stderr: "", exitCode: 0 };
			}
			if (joined.includes("kill -TERM") && args.includes("42424")) {
				killCalls.push(botId);
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			return await origCommand(botId, args, stdin);
		};
		busySession!.emit({
			type: "host_tool_call",
			id: "bg-call-1",
			toolName: "workspace_exec_bg",
			arguments: { command: "sleep 300" },
		});
		await waitFor(() =>
			supervisor.sent.some(
				s =>
					s.botId === busyBot.id &&
					(s.frame as { type?: string; id?: string }).type === "host_tool_result" &&
					(s.frame as { id?: string }).id === "bg-call-1",
			),
		);

		// Calling listModels() right after import MUST bypass the stale cache (re-querying get_available_models).
		returnPopulatedModels = true;
		gate.resolve();
		await waitFor(() => store.getRun(busyRun.id)?.state === "succeeded");
		const refreshed = await runtime.listModels(busyBot.id);
		expect(modelsQueryCount).toBe(2);
		expect(refreshed.some(m => m.id === "claude-sonnet-4")).toBe(true);

		runtime.dispose();
		await waitFor(() => killCalls.includes(busyBot.id));
		expect(killCalls).toContain(busyBot.id);
	});

	test("redacts tool_execution_end outputPreview secrets and defers one-shot routines on daily cap (R8)", async () => {
		const { store, events, runtime, supervisor } = await fixture();
		const bot = store.createBot({ name: "Secret Audit Bot" });

		// 1) Verify tool_execution_end redacts secrets before persisting tool_steps and emitting tool.ended.
		const toolEndEvents: Array<{ outputPreview: string | null }> = [];
		events.subscribe(evt => {
			if (evt.type === "tool.ended") toolEndEvents.push({ outputPreview: evt.outputPreview });
		});

		const origConnect = supervisor.connectExec.bind(supervisor);
		supervisor.connectExec = async (b, routineToken, onMessage, onClose) => {
			const sess = await origConnect(b, routineToken, onMessage, onClose);
			const baseSend = sess.send;
			sess.send = (frame: object) => {
				const rec = frame as { type?: string; id?: string };
				if (rec.type === "prompt" && rec.id) {
					queueMicrotask(() => {
						onMessage({
							type: "tool_execution_start",
							toolCallId: "tc-1",
							toolName: "bash",
							args: { cmd: "env" },
						});
						onMessage({
							type: "tool_execution_end",
							toolCallId: "tc-1",
							toolName: "bash",
							isError: false,
							result: "OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890",
						});
						onMessage({ type: "prompt_result", id: rec.id, status: "completed" });
					});
					return;
				}
				baseSend(frame);
			};
			return sess;
		};

		const run = await runtime.sendMessage(bot.id, "Check env");
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");
		const steps = store.listToolStepsForRun(run.id);
		expect(steps).toHaveLength(1);
		expect(steps[0]?.outputPreview).not.toContain("sk-proj-1234567890");
		expect(steps[0]?.outputPreview).toContain("[REDACTED]");
		expect(toolEndEvents[0]?.outputPreview).toContain("[REDACTED]");

		// 2) Verify RoutineScheduler defers one-shot routines BEFORE claiming when daily cap (24) is reached.
		const now = Date.now();
		for (let i = 0; i < 24; i += 1) {
			store.recordUnattendedExecution(`cap-fill-${i}`, "fill", bot.id, null, now - 1000);
		}
		const onceRoutine = store.createRoutine(
			{
				botId: bot.id,
				name: "Important One-Shot",
				prompt: "Send reminder",
				schedule: { kind: "once", at: now - 500 },
				enabled: true,
			},
			now - 500,
		);
		const fired: string[] = [];
		const scheduler = new RoutineScheduler(
			store,
			r => {
				fired.push(r.id);
			},
			events,
		);
		scheduler.tick(now);
		expect(fired).toEqual([]);
		const stillPending = store.getRoutine(onceRoutine.id);
		expect(stillPending?.enabled).toBe(true);
		expect(stillPending?.nextRunAt).toBe(now - 500);
	});

	test("triggerHostUpgrade single-quotes upgrade.sh paths so $, backticks, quotes, and backslashes are never expanded", async () => {
		const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-upgrade-quote-")));
		const markerFile = path.join(tmpRoot, "upgrade-ran.txt");
		const pwnFile = path.join(tmpRoot, "pwned.txt");
		// Embed $, backticks, single quote, and backslash directly in the install directory name.
		const trickyDir = path.join(tmpRoot, "dir-$UPG_INJECT-`touch pwned.txt`-'q'\\x");
		const scriptPath = path.join(trickyDir, "upgrade.sh");
		await fs.mkdir(trickyDir, { recursive: true });
		await fs.writeFile(scriptPath, `#!/usr/bin/env bash\nprintf 'ok' > ${JSON.stringify(markerFile)}\n`, {
			mode: 0o755,
		});

		const origHostDir = process.env.OMP_BOT_HOST_DIR;
		const origInject = process.env.UPG_INJECT;
		process.env.OMP_BOT_HOST_DIR = trickyDir;
		process.env.UPG_INJECT = "EXPANDED";

		const spawnSpy = spyOn(Bun, "spawn");
		try {
			const { runtime } = await fixture();
			expect(runtime.getHostInfo().canSelfUpgrade).toBe(true);

			const res = await runtime.triggerHostUpgrade();
			expect(res.ok).toBe(true);
			expect(res.status).toBe("restarting");

			await waitFor(() => spawnSpy.mock.calls.length > 0);
			const spawnedCmd = spawnSpy.mock.calls[0]?.[0] as string[];
			const spawnedOpts = spawnSpy.mock.calls[0]?.[1] as
				| { detached?: boolean; stdin?: string; stdout?: string; stderr?: string }
				| undefined;
			expect(spawnedCmd[0]).toBe("bash");
			expect(spawnedCmd[1]).toBe("-c");
			const expectedLogPath = path.join(trickyDir, "logs", "upgrade.log");
			expect(spawnedCmd[2]).toBe(
				`exec </dev/null >'${expectedLogPath.replaceAll("'", "'\\''")}' 2>&1; bash -- '${scriptPath.replaceAll("'", "'\\''")}'`,
			);
			if (process.platform !== "win32") {
				expect(spawnedOpts?.detached).toBe(true);
			}
			expect(spawnedOpts?.stdout).toBe("ignore");
			expect(spawnedOpts?.stderr).toBe("ignore");

			const child = spawnSpy.mock.results[0]?.value as { exited: Promise<number> } | undefined;
			expect(child).toBeDefined();
			expect(await child?.exited).toBe(0);
			expect(await fs.readFile(markerFile, "utf8")).toBe("ok");
			expect(await fs.stat(pwnFile).catch(() => null)).toBeNull();
		} finally {
			spawnSpy.mockRestore();
			if (origHostDir === undefined) delete process.env.OMP_BOT_HOST_DIR;
			else process.env.OMP_BOT_HOST_DIR = origHostDir;
			if (origInject === undefined) delete process.env.UPG_INJECT;
			else process.env.UPG_INJECT = origInject;
			await fs.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	test("LRU session eviction skips bots with pending RPC waiters or active OAuth flows", async () => {
		const { store, runtime, supervisor } = await fixture({ maxCachedSessions: 1 });
		const botA = store.createBot({ name: "BotA" });
		const botB = store.createBot({ name: "BotB" });
		const botC = store.createBot({ name: "BotC" });

		// Intercept get_skills on BotA so its RPC waiter stays in flight until manually answered.
		const origConnect = supervisor.connectExec.bind(supervisor);
		let pendingRpcId: string | null = null;
		let sessionA: FakeExecSession | null = null;
		supervisor.connectExec = async (bot, routineToken, onMessage, onClose) => {
			const sess = (await origConnect(bot, routineToken, onMessage, onClose)) as FakeExecSession;
			if (bot.id === botA.id) {
				sessionA = sess;
				const baseSend = sess.send.bind(sess);
				sess.send = (frame: object) => {
					const rec = frame as PromptFrame;
					if (rec.type === "get_skills" && rec.id) {
						pendingRpcId = rec.id;
						sess.sent.push(rec);
						return;
					}
					baseSend(frame);
				};
			}
			return sess;
		};

		// Warm BotA.
		const runA = await runtime.sendMessage(botA.id, "warm A");
		await waitFor(() => store.getRun(runA.id)?.state === "succeeded");
		const openedA = sessionA as FakeExecSession | null;
		expect(openedA?.closed).toBe(false);

		// 1) Active OAuth on BotA protects it when BotB boots.
		openedA!.emit({
			type: "extension_ui_request",
			id: "oauth-open-a",
			method: "open_url",
			url: "https://auth.example.com/remote-a",
		});
		openedA!.emit({
			type: "extension_ui_request",
			id: "oauth-input-a",
			method: "input",
			title: "OAuth code",
			authCodeFor: "oauth-open-a",
		});
		const runB = await runtime.sendMessage(botB.id, "warm B");
		await waitFor(() => store.getRun(runB.id)?.state === "succeeded");
		const sessionB = supervisor.sessions.find(s => s.botId === botB.id)!;
		expect(openedA!.closed).toBe(false);
		expect(sessionB.closed).toBe(true);

		// 2) Clear OAuth on BotA, then hold a pending RPC waiter on BotA while BotC runs.
		expect(runtime.submitConnectorOAuth(botA.id, "oauth-input-a", "code-a")).toEqual({ ok: true });
		const skillsPromise = runtime.listSkills(botA.id);
		await waitFor(() => pendingRpcId !== null);

		const runC = await runtime.sendMessage(botC.id, "warm C");
		await waitFor(() => store.getRun(runC.id)?.state === "succeeded");
		const sessionC = supervisor.sessions.find(s => s.botId === botC.id)!;
		expect(openedA!.closed).toBe(false);
		expect(sessionC.closed).toBe(true);

		// 3) Finish the RPC waiter on BotA; now truly idle BotA is evicted when BotB runs again.
		openedA!.emit({
			type: "response",
			id: pendingRpcId,
			command: "get_skills",
			success: true,
			data: { skills: [] },
		});
		await skillsPromise;
		const runB2 = await runtime.sendMessage(botB.id, "evict idle A");
		await waitFor(() => store.getRun(runB2.id)?.state === "succeeded");
		expect(openedA!.closed).toBe(true);
	});

	test("BotStore.listTargetSummaries falls back past LIMIT 5 on trailing hidden stubs including NBSP/ideographic space", async () => {
		const { store } = await fixture();
		const bot = store.createBot({ name: "StubBot" });
		const group = store.createGroup({
			name: "StubGroup",
			memberIds: [bot.id],
			adminBotId: bot.id,
			mode: "admin",
		});
		const run = store.createRun(bot.id, "message");
		const realDm = store.addMessage(bot.id, "assistant", "Earlier real remote DM", run.id);
		const realGroup = store.addGroupMessage(
			group.id,
			"bot",
			bot.id,
			"Earlier real remote group",
			[],
			"visible",
			run.id,
		);
		store.markTargetRead(`bot:${bot.id}`, realDm.createdAt);
		store.markTargetRead(`group:${group.id}`, realGroup.createdAt);
		await Bun.sleep(5);

		for (const stub of ["...", "  ", "\u00A0", "\u3000", "—", "\u00A0!\u3000", "…"]) {
			store.addMessage(bot.id, "assistant", stub, run.id);
			store.addGroupMessage(group.id, "bot", bot.id, stub, [], "visible", run.id);
		}

		const summaries = store.listTargetSummaries();
		expect(summaries[`bot:${bot.id}`]?.lastPreview).toBe("Earlier real remote DM");
		expect(summaries[`bot:${bot.id}`]?.lastMessageAt).toBe(realDm.createdAt);
		expect(summaries[`bot:${bot.id}`]?.unreadCount).toBe(0);

		expect(summaries[`group:${group.id}`]?.lastPreview).toBe("Earlier real remote group");
		expect(summaries[`group:${group.id}`]?.lastMessageAt).toBe(realGroup.createdAt);
		expect(summaries[`group:${group.id}`]?.unreadCount).toBe(0);
	});

	test("sendGroupMessage refreshes group history per wave in 5+ bot groups so later waves see earlier replies", async () => {
		const { store, runtime, supervisor } = await fixture({ maxCachedSessions: 6, maxConcurrentBoots: 4 });
		const bots = [1, 2, 3, 4, 5].map(i => store.createBot({ name: `RemoteMember${i}` }));
		const bot5 = bots[4]!;
		const group = store.createGroup({
			name: "Remote Five",
			memberIds: bots.map(b => b.id),
			adminBotId: bots[0]!.id,
			mode: "everyone",
		});

		const promptsByBotId = new Map<string, string>();
		const origConnect = supervisor.connectExec.bind(supervisor);
		supervisor.connectExec = async (bot, routineToken, onMessage, onClose) => {
			const sess = await origConnect(bot, routineToken, onMessage, onClose);
			const baseSend = sess.send.bind(sess);
			sess.send = (frame: object) => {
				const rec = frame as PromptFrame;
				if (rec.type === "prompt" && rec.message) {
					promptsByBotId.set(bot.id, rec.message);
					const text = bot.id === bot5.id && rec.message.includes("RemoteWave1") ? "[PASS]" : "RemoteWave1";
					queueMicrotask(() => {
						onMessage({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text }] },
						});
						onMessage({ type: "prompt_result", id: rec.id, status: "completed" });
					});
					return;
				}
				baseSend(frame);
			};
			return sess;
		};

		await runtime.sendGroupMessage(group.id, "Status across 5 bots?");
		await waitFor(() => {
			const runs = store.listRuns().filter(r => r.groupId === group.id);
			return runs.length === 5 && runs.every(r => r.state === "succeeded");
		});

		expect(promptsByBotId.get(bot5.id)).toContain("RemoteWave1");
		const replies = store.listGroupMessages(group.id).filter(m => m.senderKind === "bot");
		expect(replies.some(m => m.senderBotId === bot5.id)).toBe(false);
		expect(replies).toHaveLength(4);
	});

	test("preserves persisted DM session continuity when switch_session fails with a session drop instead of calling new_session", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 1, retryBaseDelayMs: 5 });
		const bot = store.createBot({ name: "ContinuityBot" });

		// Establish DM session file, then run an ephemeral routine so currentScope moves away from "chat".
		const dm1 = await runtime.sendMessage(bot.id, "dm-1");
		await waitFor(() => store.getRun(dm1.id)?.state === "succeeded");
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "Check",
				prompt: "routine-1",
				schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
			},
			Date.now() + 600_000,
		);
		const rRun = await runtime.runRoutine(routine);
		await waitFor(() => store.getRun(rRun.id)?.state === "succeeded");
		const persistedDmFile = store.getSetting(`session_file:${bot.id}:chat`);
		expect(persistedDmFile).toBeTruthy();

		// Force the first switch_session attempt back to DM to drop the session (transport rejection).
		let droppedOnce = false;
		const existingSess = supervisor.sessions.at(-1)!;
		const origSend = existingSess.send.bind(existingSess);
		existingSess.send = (frame: object) => {
			const rec = frame as PromptFrame;
			if (rec.type === "switch_session" && !droppedOnce) {
				droppedOnce = true;
				existingSess.close();
				return;
			}
			origSend(frame);
		};

		const newSessionCountBefore = supervisor.sent.filter(s => s.frame.type === "new_session").length;
		const dm2 = await runtime.sendMessage(bot.id, "dm-2");
		await waitFor(() => store.getRun(dm2.id)?.state === "succeeded");

		expect(droppedOnce).toBe(true);
		// Must NOT have blindly called new_session or wiped the persisted DM session path,
		// and the reconnected retry session MUST explicitly switch_session back to persistedDmFile.
		expect(supervisor.sent.filter(s => s.frame.type === "new_session")).toHaveLength(newSessionCountBefore);
		const retrySession = supervisor.sessions.at(-1)!;
		expect(retrySession).not.toBe(existingSess);
		expect(
			retrySession.sent.some(
				f => f.type === "switch_session" && (f as { sessionPath?: string }).sessionPath === persistedDmFile,
			),
		).toBe(true);
		expect(store.getSetting(`session_file:${bot.id}:chat`)).toBe(persistedDmFile);
	});

	test("scheduled routines and webhooks run silently without persisting preset user bubbles and hide legacy routine prompts from summaries and search", async () => {
		const { store, runtime } = await fixture();
		const bot = store.createBot({ name: "Watchtower" });
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "ClickHouse Hourly Patrol",
				prompt: "Inspect ClickHouse default.logs for the last hour.",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				mode: "full",
				suppressNoop: false,
			},
			Date.now() + 3_600_000,
		);
		const run = await runtime.runRoutine(routine);
		await waitFor(() => store.getRun(run.id)?.state === "succeeded");

		const runMsgs = store.listMessages(bot.id, 50).filter(m => m.runId === run.id);
		expect(runMsgs.some(m => m.role === "user")).toBe(false);
		expect(runMsgs.some(m => m.role === "assistant" && m.source === "routine")).toBe(true);

		const webhook = store.createWebhook({
			botId: bot.id,
			name: "GitHub Hook",
			promptTemplate: "Summarize push event",
		});
		const hookRun = await runtime.triggerWebhook(webhook.webhook, '{"ref":"refs/heads/main"}');
		await waitFor(() => store.getRun(hookRun.id)?.state === "succeeded");
		const hookMsgs = store.listMessages(bot.id, 50).filter(m => m.runId === hookRun.id);
		expect(hookMsgs.some(m => m.role === "user")).toBe(false);
		expect(hookMsgs.some(m => m.role === "assistant" && m.source === "routine")).toBe(true);

		// Legacy user-role routine prompts in SQLite must stay hidden from summaries and search
		const legacyRun = store.createRun(bot.id, "routine", routine.id);
		store.addMessage(
			bot.id,
			"user",
			"[Scheduled Routine: ClickHouse Hourly Patrol]\nOne of your scheduled routines is firing right now.\nRemoteLegacyMarker882",
			legacyRun.id,
			{ source: "routine", routineName: routine.name },
		);
		expect(store.listTargetSummaries()[`bot:${bot.id}`]?.lastPreview).not.toContain("Scheduled Routine");
		expect(store.searchMessages("RemoteLegacyMarker882")).toEqual([]);
	});

	test("prevents post-restart routine hijack on DM, routine-first, compact, and aside; filters background noise; preserves model & legacy DM-only bots; and hardens Shadow Advisor switch_leaf rewind", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ maxRunRetries: 0 });
		store.updateWorkspaceSettings({ promptSuggestionsEnabled: false });
		const chief = store.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });

		// Simulate a legacy supervisor that opens new sessions on whatever latest routine `.jsonl` existed on disk!
		let latestRoutineFile = "/data/.omp/agent/sessions/stale-routine-initial.jsonl";
		let sessionSeqGlobal = 0;
		const promptByFile: Array<{ file: string; message: string }> = [];
		const switchSessionCalls: Array<{ sessionPath?: string; provider?: string; modelId?: string }> = [];
		const openSessionCalls: Array<{ sessionDir?: string; provider?: string; modelId?: string }> = [];
		const switchLeafCalls: Array<{ entryId: string; summarize?: boolean }> = [];
		const advisorQuestions: string[] = [];
		let treeActiveLeafId: string | null = null;
		let pass1CompletedLeafId: string | null = null;
		let advisorAction: "silent" | "expand" = "silent";
		let emitPass1ToolCall = false;
		let pass1ToolEmitted = false;
		let legacyLoadedMessages = 0;
		let cancelNextSwitchSession = false;
		let returnEmptyPass2 = false;
		let holdNextPass1Gate: PromiseWithResolvers<void> | null = null;

		const origConnect = supervisor.connectExec.bind(supervisor);
		supervisor.connectExec = async (bot, _routineToken, onMessage, onClose) => {
			if (bot.id !== chief.id && !bot.id.startsWith("legacy-"))
				return origConnect(bot, _routineToken, onMessage, onClose);
			let activeFile = bot.id.startsWith("legacy-")
				? `/data/.omp/agent/sessions/${bot.id}-blank-0.jsonl`
				: latestRoutineFile;
			let activeTreeLeaf: string | null = null;
			const sess: FakeExecSession = {
				botId: bot.id,
				sent: [],
				closed: false,
				send: (frame: object) => {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						sessionDir?: string;
						provider?: string;
						modelId?: string;
						entryId?: string;
						summarize?: boolean;
						question?: string;
					};
					sess.sent.push(rec);
					supervisor.sent.push({ botId: bot.id, frame: rec });
					if (rec.type === "get_state" && rec.id) {
						queueMicrotask(() =>
							onMessage({
								type: "response",
								id: rec.id,
								success: true,
								data: { sessionFile: activeFile, messageCount: legacyLoadedMessages },
							}),
						);
						return;
					}
					if (rec.type === "open_session" && rec.id) {
						openSessionCalls.push({
							sessionDir: rec.sessionDir,
							provider: rec.provider,
							modelId: rec.modelId,
						});
						activeFile = `/data/.omp/agent/sessions/${bot.id}-legacy-dm.jsonl`;
						queueMicrotask(() =>
							onMessage({
								type: "response",
								id: rec.id,
								success: true,
								data: { cancelled: false, sessionFile: activeFile },
							}),
						);
						return;
					}
					if (rec.type === "new_session" && rec.id) {
						sessionSeqGlobal += 1;
						activeFile = `/data/.omp/agent/sessions/${bot.id}-clean-${sessionSeqGlobal}.jsonl`;
						legacyLoadedMessages = 0;
						queueMicrotask(() =>
							onMessage({ type: "response", id: rec.id, success: true, data: { cancelled: false } }),
						);
						return;
					}
					if (rec.type === "switch_session" && rec.id) {
						switchSessionCalls.push({
							sessionPath: rec.sessionPath,
							provider: rec.provider,
							modelId: rec.modelId,
						});
						if (cancelNextSwitchSession) {
							cancelNextSwitchSession = false;
							queueMicrotask(() =>
								onMessage({ type: "response", id: rec.id, success: true, data: { cancelled: true } }),
							);
							return;
						}
						if (typeof rec.sessionPath === "string") activeFile = rec.sessionPath;
						legacyLoadedMessages = 2;
						queueMicrotask(() =>
							onMessage({ type: "response", id: rec.id, success: true, data: { cancelled: false } }),
						);
						return;
					}
					if (rec.type === "steer" && rec.id) {
						queueMicrotask(() => onMessage({ type: "response", id: rec.id, success: true, data: {} }));
						return;
					}
					if (rec.type === "compact" && rec.id) {
						queueMicrotask(() =>
							onMessage({ type: "response", id: rec.id, success: true, data: { sessionFile: activeFile } }),
						);
						return;
					}
					if (rec.type === "get_session_tree" && rec.id) {
						const leaf = activeTreeLeaf ?? treeActiveLeafId;
						queueMicrotask(() =>
							onMessage({
								type: "response",
								id: rec.id,
								success: true,
								data: leaf
									? {
											activeLeafId: leaf,
											tree: [{ entryId: leaf, parentId: null, role: "assistant" }],
										}
									: { activeLeafId: null, tree: [] },
							}),
						);
						return;
					}
					if (rec.type === "switch_leaf" && rec.id) {
						switchLeafCalls.push({ entryId: String(rec.entryId ?? ""), summarize: rec.summarize });
						activeTreeLeaf = null;
						queueMicrotask(() =>
							onMessage({
								type: "response",
								id: rec.id,
								success: true,
								data: { cancelled: false, activeLeafId: rec.entryId },
							}),
						);
						return;
					}
					if (rec.type === "btw" && rec.id) {
						const isAdvisor = typeof rec.question === "string" && rec.question.includes("SHADOW ADVISOR");
						if (isAdvisor && typeof rec.question === "string") advisorQuestions.push(rec.question);
						const recId = `btw-${++sessionSeqGlobal}`;
						const answer = isAdvisor
							? advisorAction === "expand"
								? JSON.stringify({
										action: "expand",
										scopeAssessment: "too_narrow",
										summary: "Add failure-mode checks",
										guidance: "Include concrete fallback checks for DNS leaks.",
										topicKey: "dns-leak-check",
									})
								: JSON.stringify({
										action: "silent",
										scopeAssessment: "well_scoped",
										summary: "",
										guidance: "",
										topicKey: null,
									})
							: `aside-from:${activeFile}`;
						queueMicrotask(() => {
							onMessage({
								type: "response",
								id: rec.id,
								success: true,
								data: { record: { id: recId, status: "running", answer: "" } },
							});
							queueMicrotask(() => {
								onMessage({
									type: "btw_record",
									record: { id: recId, status: "complete", answer },
								});
							});
						});
						return;
					}
					if ((rec.type === "get_session_stats" || rec.type === "set_thinking_level") && rec.id) {
						queueMicrotask(() => onMessage({ type: "response", id: rec.id, success: true, data: {} }));
						return;
					}
					if (rec.type === "prompt" && rec.message) {
						promptByFile.push({ file: activeFile, message: rec.message });
						const isRoutinePrompt = rec.message.includes("[Scheduled Routine:");
						const isRefinePass = rec.message.includes("INTERNAL BEHIND-THE-SCENES REFINEMENT NOTE");
						if (isRoutinePrompt) {
							latestRoutineFile = activeFile;
						}
						const finishPrompt = () => {
							if (isRoutinePrompt) {
								for (let idx = 1; idx <= 3; idx++) {
									onMessage({
										type: "tool_execution_start",
										toolCallId: `rt-${sessionSeqGlobal}-${idx}`,
										toolName: `patrol_tool_${idx}`,
										args: {},
									});
									onMessage({
										type: "tool_execution_end",
										toolCallId: `rt-${sessionSeqGlobal}-${idx}`,
										toolName: `patrol_tool_${idx}`,
										isError: false,
										result: { content: [{ type: "text", text: "ok" }] },
									});
								}
							} else if (emitPass1ToolCall && !pass1ToolEmitted) {
								pass1ToolEmitted = true;
								onMessage({
									type: "tool_execution_start",
									toolCallId: "dm-tool-1",
									toolName: "read",
									args: { path: "vpn.conf" },
								});
								onMessage({
									type: "tool_execution_end",
									toolCallId: "dm-tool-1",
									toolName: "read",
									isError: false,
									result: { content: [{ type: "text", text: "proxy=127.0.0.1:7890" }] },
								});
							}
							if (!isRefinePass && pass1CompletedLeafId) {
								activeTreeLeaf = pass1CompletedLeafId;
							}
							const replyText =
								isRefinePass && returnEmptyPass2
									? ""
									: isRefinePass
										? "Upgraded DeepSeek VPN guide with DNS leak fallback checks."
										: isRoutinePrompt
											? "Patrol completed across fraud-radar and oh-my-pi with zero urgent alerts."
											: "Configured DeepSeek VPN routing cleanly on your local proxy gateway.";
							if (replyText) {
								onMessage({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: replyText }] },
								});
							}
							onMessage({ type: "prompt_result", id: rec.id, status: "completed", sessionSettled: true });
						};
						if (!isRefinePass && holdNextPass1Gate) {
							const gate = holdNextPass1Gate;
							holdNextPass1Gate = null;
							void gate.promise.then(finishPrompt);
						} else {
							queueMicrotask(finishPrompt);
						}
					}
				},
				close: () => {
					if (sess.closed) return;
					sess.closed = true;
					onClose();
				},
				emit: frame => onMessage(frame),
			};
			supervisor.sessions.push(sess);
			queueMicrotask(() => sess.emit({ type: "ready" }));
			return sess;
		};

		// 1) Brand-new bot with NO session_file:chat yet where legacy supervisor loaded messageCount > 0:
		//    must call new_session instead of inheriting the stale routine transcript!
		legacyLoadedMessages = 4;
		const dm1 = await runtime.sendMessage(chief.id, "帮我配置一下 DeepSeek VPN");
		await waitFor(() => store.getRun(dm1.id)?.state === "succeeded");
		const dmSessionFileRaw = store.getSetting(`session_file:${chief.id}:chat`);
		expect(dmSessionFileRaw).toBeTruthy();
		const dmSessionFile = dmSessionFileRaw!;
		expect(dmSessionFile).not.toBe("/data/.omp/agent/sessions/stale-routine-initial.jsonl");
		expect(promptByFile.at(-1)?.file).toBe(dmSessionFile);

		// 1b) Pre-upgrade DM-only remote bot (existing completed DM reply, zero routines/groups/threads, no session_file):
		//     one-time open_session adopts its pre-upgrade DM history and persists session_file:<botId>:chat!
		const legacyBot = store.createBot({ name: "LegacyDmOnly", model: "openai/gpt-5" });
		// Give it a deterministic id check via direct store run+message (non-legacy prefix test uses connectExec filter)
		const legacyBot2 = { ...legacyBot };
		const oldRun = store.createRun(legacyBot2.id, "message");
		store.updateRun(oldRun.id, { state: "succeeded", startedAt: Date.now() - 10_000, endedAt: Date.now() - 5_000 });
		store.addMessage(legacyBot2.id, "user", "Pre-upgrade question", oldRun.id, { source: "chat" });
		store.addMessage(legacyBot2.id, "assistant", "Pre-upgrade answer", oldRun.id, { source: "chat" });
		expect(store.isPureLegacyDmBot(legacyBot2.id)).toBe(true);
		expect(store.isPureLegacyDmBot(chief.id)).toBe(false);
		// Verify legacy DM adoption via open_session on upgraded supervisor (initMsgCount === 0):
		const origFilterConnect = supervisor.connectExec;
		supervisor.connectExec = async (bot, routineToken, onMessage, onClose) => {
			if (bot.id === legacyBot2.id) {
				return origFilterConnect({ id: `legacy-${bot.id}` }, routineToken, onMessage, onClose);
			}
			return origFilterConnect(bot, routineToken, onMessage, onClose);
		};
		legacyLoadedMessages = 0;
		const legacyTurn = await runtime.sendMessage(legacyBot2.id, "Follow-up after upgrade");
		await waitFor(() => store.getRun(legacyTurn.id)?.state === "succeeded");
		expect(
			openSessionCalls.some(
				c => c.sessionDir === "/data/.omp/agent/sessions" && c.provider === "openai" && c.modelId === "gpt-5",
			),
		).toBe(true);
		expect(store.getSetting(`session_file:${legacyBot2.id}:chat`)).toContain("-legacy-dm.jsonl");
		expect(store.isPureLegacyDmBot(legacyBot2.id)).toBe(false);
		supervisor.connectExec = origFilterConnect;

		// 2) Run a routine with 3 tool calls -> updates latestRoutineFile, MUST NOT create auto-extract memory!
		const routine = store.createRoutine(
			{
				botId: chief.id,
				name: "Fraud Patrol",
				prompt: "Inspect fraud-radar and oh-my-pi gui",
				schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
			},
			Date.now() + 600_000,
		);
		const r1 = await runtime.runRoutine(routine);
		await waitFor(() => store.getRun(r1.id)?.state === "succeeded");
		expect(latestRoutineFile).not.toBe(dmSessionFile);
		expect(store.listMemories({ scope: "bot", scopeId: chief.id }).filter(m => m.author === "auto-extract")).toEqual(
			[],
		);

		// Seed a recent briefing + an auto-extract memory + an explicit user memory to test P1-3 filtering!
		store.createBriefing({
			botId: chief.id,
			tier: "digest",
			title: "Morning Fraud Radar Digest",
			summary: "3 minor alerts",
			bodyMd: "RAW_BRIEFING_EXCERPT_DO_NOT_HIJACK_SHORT_DM",
		});
		store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "AUTO_EXTRACT_SENTINEL_SCRIPT_NOISE_999",
			kind: "procedure",
			pinned: false,
			author: "auto-extract",
		});
		store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "EXPLICIT_USER_PREFERENCE_KEEP_ME_777",
			kind: "preference",
			pinned: false,
			author: "user",
		});

		// 3) Simulate 10m idle eviction / session close! New session starts on latestRoutineFile (simulating legacy --continue).
		//    Run Routine2 FIRST after reconnect -> MUST NOT overwrite session_file:chat with latestRoutineFile!
		const latestChiefSession = () => supervisor.sessions.filter(s => s.botId === chief.id).at(-1)!;
		latestChiefSession().close();
		const r2 = await runtime.runRoutine(routine);
		await waitFor(() => store.getRun(r2.id)?.state === "succeeded");
		expect(store.getSetting(`session_file:${chief.id}:chat`)).toBe(dmSessionFile);

		// 4) Close session again, then send short DM follow-up "你弄一下吧" ->
		//    MUST switch_session(dmSessionFile) WITH provider/modelId from bot.model (P0-4),
		//    include grounding-rule, and omit raw briefing excerpt!
		switchSessionCalls.length = 0;
		latestChiefSession().close();
		const dm2 = await runtime.sendMessage(chief.id, "你弄一下吧");
		await waitFor(() => store.getRun(dm2.id)?.state === "succeeded");
		const dm2Sent = promptByFile.at(-1)!;
		expect(dm2Sent.file).toBe(dmSessionFile);
		expect(switchSessionCalls.at(-1)).toEqual({
			sessionPath: dmSessionFile,
			provider: "anthropic",
			modelId: "claude-sonnet-4",
		});
		expect(store.getSetting(`session_file:${chief.id}:chat`)).toBe(dmSessionFile);
		expect(dm2Sent.message).toContain("grounding-rule:");
		expect(dm2Sent.message).toContain("Morning Fraud Radar Digest");
		expect(dm2Sent.message).not.toContain("RAW_BRIEFING_EXCERPT_DO_NOT_HIJACK_SHORT_DM");

		// Add auto-extract + explicit user memory while session is warm -> next DM turn filters auto-extract
		// from unprompted Recent Memory Updates while preserving explicit user memories!
		store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "AUTO_EXTRACT_SENTINEL_WARM_NOISE_999",
			kind: "procedure",
			pinned: false,
			author: "auto-extract",
		});
		store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "EXPLICIT_USER_PREFERENCE_KEEP_ME_777",
			kind: "preference",
			pinned: false,
			author: "user",
		});
		const dm2Warm = await runtime.sendMessage(chief.id, "可以了?");
		await waitFor(() => store.getRun(dm2Warm.id)?.state === "succeeded");
		expect(promptByFile.at(-1)!.message).not.toContain("AUTO_EXTRACT_SENTINEL_WARM_NOISE_999");
		expect(promptByFile.at(-1)!.message).toContain("EXPLICIT_USER_PREFERENCE_KEEP_ME_777");

		// 4b) P0-2: Core switch_session returning { success: true, data: { cancelled: true } } MUST NOT reuse previous scope!
		latestChiefSession().close();
		cancelNextSwitchSession = true;
		const dmCancelled = await runtime.sendMessage(chief.id, "check after cancelled switch");
		await waitFor(() => store.getRun(dmCancelled.id)?.state === "succeeded");
		const newDmAfterCancel = store.getSetting(`session_file:${chief.id}:chat`)!;
		expect(newDmAfterCancel).not.toBe(latestRoutineFile);
		expect(promptByFile.at(-1)?.file).toBe(newDmAfterCancel);
		// Restore original dmSessionFile pointer for remaining assertions
		store.setSetting(`session_file:${chief.id}:chat`, dmSessionFile!);

		// 5) Close session again -> compactBotContext MUST restore dmSessionFile (with model) before compacting,
		//    and P1-3: the very next pure-text DM turn MUST NOT call switch_leaf (never un-compacts the session!).
		latestChiefSession().close();
		const compactSnap = await runtime.compactBotContext(chief.id);
		expect(compactSnap).not.toBeNull();
		const compactSession = latestChiefSession();
		expect(
			compactSession.sent
				.filter(f => f.type === "switch_session")
				.map(f => ({ type: f.type, sessionPath: (f as { sessionPath?: string }).sessionPath })),
		).toContainEqual({ type: "switch_session", sessionPath: dmSessionFile });
		expect(store.getSetting(`session_file:${chief.id}:chat`)).toBe(dmSessionFile);

		treeActiveLeafId = "asst-pre-compact-1";
		advisorAction = "expand";
		switchLeafCalls.length = 0;
		const dmPostCompact = await runtime.sendMessage(
			chief.id,
			"How should we verify post-compaction VPN failover stability?",
		);
		await waitFor(() => store.getRun(dmPostCompact.id)?.state === "succeeded");
		expect(switchLeafCalls).toEqual([]);

		// 6) Close session again -> askBotAside MUST switch_session back to dmSessionFile before running btw!
		advisorAction = "silent";
		latestChiefSession().close();
		const emittedBeforeAside = emitted.length;
		runtime.askBotAside(chief.id, "What proxy port did we configure?");
		await waitFor(() =>
			emitted
				.slice(emittedBeforeAside)
				.some(e => e.type === "bot.aside.updated" && e.botId === chief.id && e.aside.status === "complete"),
		);
		const asideComplete = emitted
			.slice(emittedBeforeAside)
			.find(e => e.type === "bot.aside.updated" && e.botId === chief.id && e.aside.status === "complete");
		expect(asideComplete?.type === "bot.aside.updated" && asideComplete.aside.answer).toBe(
			`aside-from:${dmSessionFile}`,
		);

		// 7) Shadow Advisor clean rewind via switch_leaf on pure-text Pass 1 vs fallback when Pass 1 used tools,
		//    Pass-2 empty fallback restoring Pass-1 leaf (P1-2), and mid-turn steer disabling rewind (P1-1)!
		treeActiveLeafId = "asst-leaf-42";
		pass1CompletedLeafId = "asst-pass1-leaf-43";
		advisorAction = "expand";
		emitPass1ToolCall = false;
		switchLeafCalls.length = 0;
		const dm3 = await runtime.sendMessage(
			chief.id,
			"How should we harden our DeepSeek VPN proxy failover and leak protection?",
		);
		await waitFor(() => store.getRun(dm3.id)?.state === "succeeded");
		expect(switchLeafCalls).toEqual([{ entryId: "asst-leaf-42", summarize: false }]);
		const dm3Pass2 = promptByFile.at(-1)!;
		expect(dm3Pass2.message).toContain("How should we harden our DeepSeek VPN proxy failover");
		expect(dm3Pass2.message).toContain("INTERNAL BEHIND-THE-SCENES REFINEMENT NOTE");
		expect(dm3Pass2.message).toContain("DNS leaks");

		// 7b) P1-2: Pass 2 returns empty text after switch_leaf(preTurnLeafId) -> MUST restore pass1CompletedLeafId!
		switchLeafCalls.length = 0;
		treeActiveLeafId = "asst-leaf-50";
		pass1CompletedLeafId = "asst-pass1-leaf-51";
		returnEmptyPass2 = true;
		const dmEmptyPass2 = await runtime.sendMessage(
			chief.id,
			"Explain all DeepSeek VPN split-tunnel failover paths in full detail.",
		);
		await waitFor(() => store.getRun(dmEmptyPass2.id)?.state === "succeeded");
		returnEmptyPass2 = false;
		expect(switchLeafCalls).toEqual([
			{ entryId: "asst-leaf-50", summarize: false },
			{ entryId: "asst-pass1-leaf-51", summarize: false },
		]);

		// 7c) P1-1: Mid-turn steerActiveRun MUST disable switch_leaf rewind & feed steered intent to Shadow Advisor!
		switchLeafCalls.length = 0;
		advisorQuestions.length = 0;
		treeActiveLeafId = "asst-leaf-60";
		pass1CompletedLeafId = "asst-pass1-leaf-61";
		const steerPass1Gate = Promise.withResolvers<void>();
		holdNextPass1Gate = steerPass1Gate;
		const dmSteer = await runtime.sendMessage(
			chief.id,
			"Design a resilient DeepSeek VPN proxy topology for macOS and Linux.",
		);
		await waitFor(() => promptByFile.at(-1)?.message.includes("Design a resilient DeepSeek VPN") ?? false);
		await runtime.steerActiveRun(chief.id, "Also include WireGuard fallback requirements.");
		steerPass1Gate.resolve();
		await waitFor(() => store.getRun(dmSteer.id)?.state === "succeeded");
		expect(switchLeafCalls).toEqual([]);
		expect(advisorQuestions.some(q => q.includes("WireGuard fallback requirements"))).toBe(true);

		// 7d) Pass 1 executes a tool -> MUST NOT call switch_leaf (preserves tool results) and uses refinement steer!
		switchLeafCalls.length = 0;
		emitPass1ToolCall = true;
		pass1ToolEmitted = false;
		const dm4 = await runtime.sendMessage(
			chief.id,
			"Verify vpn.conf proxy settings and outline all leak scenarios in detail.",
		);
		await waitFor(() => store.getRun(dm4.id)?.state === "succeeded");
		expect(switchLeafCalls).toEqual([]);
		const dm4Pass2 = promptByFile.at(-1)!;
		expect(dm4Pass2.message).toContain("INTERNAL BEHIND-THE-SCENES REFINEMENT NOTE");
		expect(dm4Pass2.message).not.toContain("Verify vpn.conf proxy settings");
	});

	test("Context Isolation P1 #6: adopts Windows legacy DM session path via path.win32.dirname and falls back when open_session rejects provider/modelId", async () => {
		const store = new SqliteBotStore(":memory:");
		const events = new BotEventBus();
		const supervisor = new FakeSupervisor();
		const runtime = new BotRuntime(store, supervisor as unknown as SupervisorClient, events, {
			hostBackend: "native",
			hostPlatform: "win32",
		});
		try {
			const chief = store.ensureChiefBot();
			store.updateBot(chief.id, { model: "anthropic/claude-sonnet-4-20250514" });
			// Seed a completed legacy DM turn (no routines/groups/threads) so isPureLegacyDmBot(chief.id) === true
			const priorDmRun = store.createRun(chief.id, "message");
			store.updateRun(priorDmRun.id, {
				state: "succeeded",
				startedAt: Date.now() - 2_000,
				endedAt: Date.now() - 1_000,
			});
			store.addMessage(chief.id, "user", "Pre-upgrade DM message", priorDmRun.id, { source: "chat" });
			store.addMessage(chief.id, "assistant", "Pre-upgrade DM reply", priorDmRun.id, { source: "chat" });

			const openSessionCalls: Array<Record<string, unknown>> = [];
			const setModelCalls: Array<Record<string, unknown>> = [];
			const winInitFile = "C:\\data\\sessions\\s1.jsonl";
			const winAdoptedFile = "C:\\data\\sessions\\legacy-dm.jsonl";

			supervisor.connectExec = async (_bot, _routineToken, onFrame) => {
				const sent: PromptFrame[] = [];
				const session: FakeExecSession = {
					botId: chief.id,
					sent,
					closed: false,
					emit(frame: unknown) {
						onFrame(frame);
					},
					send(frame: object) {
						const rec = frame as Record<string, unknown>;
						sent.push(rec as PromptFrame);
						const id = typeof rec.id === "string" ? rec.id : undefined;
						if (rec.type === "get_state") {
							queueMicrotask(() =>
								onFrame({
									type: "response",
									id,
									success: true,
									data: { sessionFile: winInitFile, messageCount: 0 },
								}),
							);
							return;
						}
						if (rec.type === "open_session") {
							openSessionCalls.push(rec);
							if ("provider" in rec || "modelId" in rec) {
								queueMicrotask(() =>
									onFrame({
										type: "response",
										id,
										success: false,
										error: "Unknown parameter: provider",
									}),
								);
								return;
							}
							queueMicrotask(() =>
								onFrame({
									type: "response",
									id,
									success: true,
									data: { sessionFile: winAdoptedFile },
								}),
							);
							return;
						}
						if (rec.type === "set_model") {
							setModelCalls.push(rec);
							queueMicrotask(() => onFrame({ type: "response", id, success: true, data: {} }));
							return;
						}
						if (rec.type === "get_session_stats") {
							queueMicrotask(() =>
								onFrame({ type: "response", id, success: true, data: { totalTokens: 0, cost: 0 } }),
							);
							return;
						}
						if (rec.type === "prompt") {
							queueMicrotask(() => {
								onFrame({ type: "response", id, success: true, data: {} });
								onFrame({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "Adopted Windows DM." }] },
								});
								onFrame({ type: "prompt_result", id, status: "completed" });
								onFrame({ type: "session_settled" });
							});
							return;
						}
						if (id) {
							queueMicrotask(() => onFrame({ type: "response", id, success: true, data: {} }));
						}
					},
					close() {
						this.closed = true;
					},
				};
				queueMicrotask(() => onFrame({ type: "ready" }));
				return session;
			};

			const run = await runtime.sendMessage(chief.id, "Continue legacy Windows DM");
			await waitFor(() => store.getRun(run.id)?.state === "succeeded");

			expect(openSessionCalls).toHaveLength(2);
			expect(openSessionCalls[0]?.sessionDir).toBe("C:\\data\\sessions");
			expect(openSessionCalls[0]?.provider).toBe("anthropic");
			expect(openSessionCalls[0]?.modelId).toBe("claude-sonnet-4-20250514");
			expect(openSessionCalls[1]?.sessionDir).toBe("C:\\data\\sessions");
			expect("provider" in (openSessionCalls[1] ?? {})).toBe(false);
			expect(setModelCalls).toContainEqual(
				expect.objectContaining({
					type: "set_model",
					provider: "anthropic",
					modelId: "claude-sonnet-4-20250514",
				}),
			);
			expect(store.getSetting(`session_file:${chief.id}:chat`)).toBe(winAdoptedFile);
		} finally {
			await runtime.dispose();
			store.close();
		}
	});
});
