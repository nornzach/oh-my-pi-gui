import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotApproval, BotEvent } from "./protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import type { BotStore } from "./store";
import { BotStore as SqliteBotStore } from "./store";
import type { ExecSession, SupervisorClient, SupervisorContainer } from "./supervisor-client";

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
		const session: FakeExecSession = {
			botId: bot.id,
			sent: [],
			closed: false,
			send: (frame: object) => {
				const prompt = frame as PromptFrame;
				session.sent.push(prompt);
				this.sent.push({ botId: bot.id, frame: prompt });
				if (prompt.type === "abort") {
					this.aborts.push(prompt.id ?? "");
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
					if (prompt.type === "new_session") sessionSeq += 1;
					const data =
						prompt.type === "get_state"
							? { sessionFile: `/data/.omp/agent/sessions/${bot.id}-s${sessionSeq}.jsonl` }
							: {};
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

async function fixture(options?: { maxRunRetries?: number; retryBaseDelayMs?: number }): Promise<Fixture> {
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
});
