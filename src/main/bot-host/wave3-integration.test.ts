import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validateMigrationBundle } from "../../shared/bot-core/migration-bundle";
import type {
	BotEvent,
	BotGroupSession,
	BotMcpGrantCallLog,
	BotMcpGrantPublic,
	BotMigrationBundle,
	BotProfile,
	BotRetryDelegationResult,
	BotTerminalTicketResult,
	BotWebhookRotateSecretResult,
	BotWebhookTestResult,
} from "../../shared/bot-protocol";
import { COMPANION_BRIDGE_PROTOCOL_VERSION } from "../../shared/companion-bridge-protocol";
import { computeWebhookSignature } from "./channels/webhook";
import { NativeHostSupervisor } from "./native-supervisor";
import { BotEventBus, BotRuntime } from "./runtime";
import { parseSafeTarGzBase64 } from "./safe-tar";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { BotHostSupervisor, ExecSession } from "./supervisor-client";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

class FakeExecConnection implements ExecSession {
	readonly #onFrame: (frame: Record<string, unknown>) => void;
	readonly #controller: FakeExecSession;
	readonly #toolWaiters = new Map<string, (res: { text: string; isError: boolean }) => void>();
	#toolSeq = 0;

	constructor(controller: FakeExecSession, onFrame: (frame: Record<string, unknown>) => void) {
		this.#controller = controller;
		this.#onFrame = onFrame;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame(frame);
	}

	invokeHostTool(toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		const callId = `htc-${++this.#toolSeq}`;
		const deferred = Promise.withResolvers<{ text: string; isError: boolean }>();
		this.#toolWaiters.set(callId, deferred.resolve);
		this.emit({ type: "host_tool_call", id: callId, toolName, arguments: args });
		return deferred.promise;
	}

	send(frame: object): void {
		const rec = frame as Record<string, unknown>;
		const id = typeof rec.id === "string" ? rec.id : undefined;
		const type = rec.type;
		if (type === "host_tool_result" && id) {
			const resolve = this.#toolWaiters.get(id);
			if (resolve) {
				this.#toolWaiters.delete(id);
				const result = rec.result as { content?: Array<{ text?: string }> } | undefined;
				const text = result?.content?.map(part => part.text ?? "").join("") ?? "";
				resolve({ text, isError: rec.isError === true });
			}
			return;
		}
		if (type === "get_state" && id) {
			queueMicrotask(() =>
				this.emit({ type: "response", id, success: true, data: { sessionFile: "/tmp/w3-e2e.jsonl" } }),
			);
			return;
		}
		if (type === "get_session_stats" && id) {
			const cost = this.#controller.cumulativeCostUsd;
			queueMicrotask(() =>
				this.emit({ type: "response", id, success: true, data: { totalTokens: cost > 0 ? 1000 : 0, cost } }),
			);
			return;
		}
		if (type === "prompt" && id) {
			const msg = typeof rec.message === "string" ? rec.message : "";
			const turnCost = this.#controller.nextCostUsd;
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: {} });
				void Promise.resolve()
					.then(async () => {
						const reply = (await this.#controller.onPrompt?.(msg, this)) ?? "Wave 3 OK";
						this.#controller.addCost(turnCost);
						this.emit({
							type: "message_end",
							message: {
								role: "assistant",
								content: [{ type: "text", text: reply }],
								...(turnCost > 0 ? { usage: { input: 500, output: 500, cost: { total: turnCost } } } : {}),
							},
						});
						this.emit({ type: "prompt_result", id, status: "completed" });
						this.emit({ type: "session_settled" });
					})
					.catch(err => {
						this.emit({
							type: "prompt_result",
							id,
							status: "error",
							error: err instanceof Error ? err.message : String(err),
						});
						this.emit({ type: "session_settled" });
					});
			});
			return;
		}
		if (id) {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: {} }));
		}
	}

	close(): void {}
}

class FakeExecSession {
	onPrompt?: (prompt: string, session: FakeExecConnection) => Promise<string> | string;
	nextCostUsd = 0;
	#cumulativeCostUsd = 0;

	get cumulativeCostUsd(): number {
		return this.#cumulativeCostUsd;
	}

	addCost(delta: number): void {
		this.#cumulativeCostUsd += delta;
	}

	spawnConnection(onFrame: (frame: Record<string, unknown>) => void): FakeExecConnection {
		return new FakeExecConnection(this, onFrame);
	}
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function createHybridNativeSupervisor(
	dataDir: string,
	getSession: (botId: string) => FakeExecSession,
): { supervisor: BotHostSupervisor; nativeSup: NativeHostSupervisor } {
	const nativeSup = new NativeHostSupervisor({
		dataDir,
		agentDir: path.join(dataDir, "agent"),
	});
	const supervisor: BotHostSupervisor = {
		backend: "native",
		workspaceDirFor: botId => nativeSup.workspaceDirFor(botId),
		createContainer: bot => nativeSup.createContainer(bot),
		getContainer: botId => nativeSup.getContainer(botId),
		startContainer: botId => nativeSup.startContainer(botId),
		stopContainer: botId => nativeSup.stopContainer(botId),
		restartContainer: botId => nativeSup.restartContainer(botId),
		recreateContainer: (bot, opts) => nativeSup.recreateContainer(bot, opts),
		getContainerStats: botId => nativeSup.getContainerStats(botId),
		deleteContainer: botId => nativeSup.deleteContainer(botId),
		command: (botId, args, stdinOrOptions, options) => nativeSup.command(botId, args, stdinOrOptions, options),
		listFiles: (botId, p) => nativeSup.listFiles(botId, p),
		readFile: (botId, p) => nativeSup.readFile(botId, p),
		writeFile: (botId, p, content) => nativeSup.writeFile(botId, p, content),
		deleteFile: (botId, p, opts) => nativeSup.deleteFile(botId, p, opts),
		mkdir: (botId, p) => nativeSup.mkdir(botId, p),
		renameFile: (botId, fromPath, toPath) => nativeSup.renameFile(botId, fromPath, toPath),
		syncSeed: botId => nativeSup.syncSeed(botId),
		fetchVncAsset: (botId, assetPath) => nativeSup.fetchVncAsset(botId, assetPath),
		openVncSocket: botId => nativeSup.openVncSocket(botId),
		openTerminal: (botId, opts, cbs) => nativeSup.openTerminal(botId, opts, cbs),
		connectExec: async (bot, _token, onFrame) => {
			return getSession(bot.id).spawnConnection(onFrame);
		},
		dispose: () => nativeSup.dispose(),
	};
	return { supervisor, nativeSup };
}

describe("Wave 3 live loopback BotHostServer integration", () => {
	test("W2-09 WS coalescing + lossless afterSeq replay, F-29 live PTY WS + ticket replay 401, F-30 File CRUD, F-13 War-Room pause/extend/resume, F-15/20/21/10 lifecycle, F-16 retry, F-17 webhooks, F-19 MCP PATCH+logs, F-25 migration export, F-26 spend caps, F-32 briefings, and F-24 companion invoke", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w3-live-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const emittedEvents: BotEvent[] = [];
		events.subscribe(ev => emittedEvents.push(ev));

		const sessions = new Map<string, FakeExecSession>();
		const getSession = (botId: string): FakeExecSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const { supervisor, nativeSup } = createHybridNativeSupervisor(tmpDir, getSession);
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			await nativeSup.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const wsBaseUrl = `ws://127.0.0.1:${httpServer.port}`;
		const headers = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// 1) F-10: Create bot with thinkingLevel + verify hydration & PATCH update
		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { status: "ready" });
		const createBotRes = await fetch(`${baseUrl}/api/bots`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				name: "Builder",
				role: "Engineer",
				instructions: "Build Wave 3 cleanly",
				thinkingLevel: "high",
			}),
		});
		expect(createBotRes.status).toBe(201);
		const { bot: builder } = (await createBotRes.json()) as { bot: BotProfile };
		expect(builder.thinkingLevel).toBe("high");
		store.updateBot(builder.id, { status: "ready" });

		const patchBotRes = await fetch(`${baseUrl}/api/bots/${builder.id}`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ thinkingLevel: "medium" }),
		});
		expect(patchBotRes.status).toBe(200);
		const { bot: patchedBuilder } = (await patchBotRes.json()) as { bot: BotProfile };
		expect(patchedBuilder.thinkingLevel).toBe("medium");

		// 2) W2-09: WS 16ms delta coalescing + synchronous flush before seq > 0 + lossless afterSeq replay
		const evTicketRes = await fetch(`${baseUrl}/api/events`, { method: "POST", headers });
		const { ticket: evTicket } = (await evTicketRes.json()) as { ticket: string };
		const evWs = new WebSocket(`${wsBaseUrl}/api/events?ticket=${encodeURIComponent(evTicket)}`);
		cleanups.push(() => evWs.close());
		const receivedEvFrames: Array<Record<string, unknown>> = [];
		const evOpened = Promise.withResolvers<void>();
		evWs.addEventListener("open", () => evOpened.resolve());
		evWs.addEventListener("message", ev => {
			receivedEvFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
		});
		await evOpened.promise;

		const seqBeforeBurst = events.latestSeq;
		const burstRunId = "run-w209-coalesce";
		for (let i = 0; i < 10; i++) {
			events.emit({ type: "message.delta", botId: chief.id, runId: burstRunId, delta: `c${i}|` });
		}
		const burstMsg = store.addMessage(chief.id, "assistant", "c0|c1|c2|c3|c4|c5|c6|c7|c8|c9|", burstRunId);
		events.emit({ type: "message.created", message: burstMsg });

		await waitUntil(
			() =>
				receivedEvFrames.some(
					f => f.type === "message.created" && (f.message as { id?: string })?.id === burstMsg.id,
				),
			3_000,
			"sequenced message.created arrived on WS",
		);
		const deltaIdx = receivedEvFrames.findIndex(f => f.type === "message.delta" && f.runId === burstRunId);
		const createdIdx = receivedEvFrames.findIndex(
			f => f.type === "message.created" && (f.message as { id?: string })?.id === burstMsg.id,
		);
		expect(deltaIdx).toBeGreaterThanOrEqual(0);
		expect(createdIdx).toBeGreaterThan(deltaIdx);
		const coalescedDeltaFrames = receivedEvFrames.filter(f => f.type === "message.delta" && f.runId === burstRunId);
		expect(coalescedDeltaFrames.length).toBeLessThan(10);
		expect(coalescedDeltaFrames.map(f => String(f.delta)).join("")).toBe("c0|c1|c2|c3|c4|c5|c6|c7|c8|c9|");

		// Reconnect with ?after=seqBeforeBurst -> lossless seq replay!
		const replayTicketRes = await fetch(`${baseUrl}/api/events`, { method: "POST", headers });
		const { ticket: replayTicket } = (await replayTicketRes.json()) as { ticket: string };
		const replayWs = new WebSocket(
			`${wsBaseUrl}/api/events?ticket=${encodeURIComponent(replayTicket)}&afterSeq=${seqBeforeBurst}`,
		);
		cleanups.push(() => replayWs.close());
		const replayFrames: Array<Record<string, unknown>> = [];
		replayWs.addEventListener("message", ev => {
			replayFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
		});
		await waitUntil(
			() =>
				replayFrames.some(f => f.type === "message.created" && (f.message as { id?: string })?.id === burstMsg.id),
			3_000,
			"lossless afterSeq replay received message.created",
		);

		// 3) F-30: File Browser CRUD (mkdir, write, rename, read, delete, recursive delete, traversal 400)
		const mkdirRes = await fetch(`${baseUrl}/api/bots/${builder.id}/files/mkdir`, {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "notes/sub" }),
		});
		expect(mkdirRes.status).toBe(200);

		const writeRes = await fetch(
			`${baseUrl}/api/bots/${builder.id}/files?path=${encodeURIComponent("notes/sub/hello.txt")}`,
			{
				method: "POST",
				headers: { authorization: headers.authorization, "content-type": "application/octet-stream" },
				body: "wave3-file-body",
			},
		);
		expect(writeRes.status).toBe(200);

		const renameRes = await fetch(`${baseUrl}/api/bots/${builder.id}/files/rename`, {
			method: "POST",
			headers,
			body: JSON.stringify({ fromPath: "notes/sub/hello.txt", toPath: "notes/sub/renamed.txt" }),
		});
		expect(renameRes.status).toBe(200);

		const readRes = await fetch(
			`${baseUrl}/api/bots/${builder.id}/files?path=${encodeURIComponent("notes/sub/renamed.txt")}`,
			{ headers: { authorization: headers.authorization } },
		);
		expect(readRes.status).toBe(200);
		expect(await readRes.text()).toBe("wave3-file-body");

		const traversalRes = await fetch(`${baseUrl}/api/bots/${builder.id}/files/mkdir`, {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "../escape-dir" }),
		});
		expect(traversalRes.status).toBe(400);

		const delFileRes = await fetch(
			`${baseUrl}/api/bots/${builder.id}/files?path=${encodeURIComponent("notes/sub/renamed.txt")}`,
			{ method: "DELETE", headers: { authorization: headers.authorization } },
		);
		expect(delFileRes.status).toBe(200);

		const delDirRes = await fetch(
			`${baseUrl}/api/bots/${builder.id}/files?path=${encodeURIComponent("notes")}&recursive=1`,
			{ method: "DELETE", headers: { authorization: headers.authorization } },
		);
		expect(delDirRes.status).toBe(200);

		// 4) F-29: Live PTY Terminal ticket (single-use) + WS echo + ping/pong + stopBot cleanup
		const termTicketRes = await fetch(`${baseUrl}/api/bots/${builder.id}/computer/terminal/ticket`, {
			method: "POST",
			headers,
		});
		expect(termTicketRes.status).toBe(200);
		const termTicketData = (await termTicketRes.json()) as BotTerminalTicketResult;
		expect(termTicketData.ticket).toBeTruthy();

		const termWs = new WebSocket(
			`${wsBaseUrl}/api/bots/${builder.id}/computer/terminal?ticket=${encodeURIComponent(termTicketData.ticket)}&cols=80&rows=24`,
		);
		cleanups.push(() => termWs.close());
		let ptyOutput = "";
		let gotPong = false;
		const termOpened = Promise.withResolvers<void>();
		const termClosed = Promise.withResolvers<void>();
		termWs.addEventListener("open", () => termOpened.resolve());
		termWs.addEventListener("close", () => termClosed.resolve());
		termWs.addEventListener("message", ev => {
			const parsed = JSON.parse(String(ev.data)) as { type?: string; data?: string; ts?: number };
			if (parsed.type === "output" && typeof parsed.data === "string") ptyOutput += parsed.data;
			if (parsed.type === "pong" && parsed.ts === 98765) gotPong = true;
		});
		await termOpened.promise;

		// Replay of the SAME single-use terminal ticket MUST return 401!
		const replayTermRes = await fetch(
			`${baseUrl}/api/bots/${builder.id}/computer/terminal?ticket=${encodeURIComponent(termTicketData.ticket)}`,
		);
		expect(replayTermRes.status).toBe(401);

		termWs.send(JSON.stringify({ type: "ping", ts: 98765 }));
		termWs.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
		termWs.send(JSON.stringify({ type: "pause" }));
		termWs.send(JSON.stringify({ type: "resume" }));
		termWs.send(JSON.stringify({ type: "input", data: "echo WAVE3_PTY_ALIVE\n" }));
		await waitUntil(() => ptyOutput.includes("WAVE3_PTY_ALIVE") && gotPong, 5_000, "PTY output and pong");

		// Stopping the bot closes the active PTY WS and blocks new terminal tickets with 409!
		const stopBotRes = await fetch(`${baseUrl}/api/bots/${builder.id}/stop`, { method: "POST", headers });
		expect(stopBotRes.status).toBe(200);
		expect(((await stopBotRes.json()) as { bot: BotProfile }).bot.status).toBe("stopped");
		await termClosed.promise;

		const stoppedTermTicket = await fetch(`${baseUrl}/api/bots/${builder.id}/computer/terminal/ticket`, {
			method: "POST",
			headers,
		});
		expect(stoppedTermTicket.status).toBe(409);

		const startBotRes = await fetch(`${baseUrl}/api/bots/${builder.id}/start`, { method: "POST", headers });
		expect(startBotRes.status).toBe(200);
		expect(((await startBotRes.json()) as { bot: BotProfile }).bot.status).toBe("ready");

		// 5) F-13: War-Room direct start, pause, extend, resume -> concluded
		const group = runtime.createGroup({
			name: "War Room W3",
			memberIds: [chief.id, builder.id],
			mode: "everyone",
		});
		const gateRound1 = Promise.withResolvers<void>();
		let round1Started = false;
		getSession(chief.id).onPrompt = async () => {
			round1Started = true;
			await gateRound1.promise;
			return "Chief perspective";
		};
		getSession(builder.id).onPrompt = async () => "Builder perspective";

		const startSessionRes = await fetch(`${baseUrl}/api/groups/${group.id}/sessions`, {
			method: "POST",
			headers,
			body: JSON.stringify({ topic: "Architecture review", maxRounds: 2 }),
		});
		expect(startSessionRes.status).toBe(201);
		const { session: startedSess } = (await startSessionRes.json()) as { session: BotGroupSession };
		expect(startedSess.status).toBe("running");

		await waitUntil(() => round1Started, 3_000, "round 1 started");
		const pauseSessRes = await fetch(`${baseUrl}/api/groups/${group.id}/sessions/${startedSess.id}/pause`, {
			method: "POST",
			headers,
		});
		expect(pauseSessRes.status).toBe(200);
		const { session: pausedSess } = (await pauseSessRes.json()) as { session: BotGroupSession };
		expect(pausedSess.status).toBe("paused");
		gateRound1.resolve();

		const extendSessRes = await fetch(`${baseUrl}/api/groups/${group.id}/sessions/${startedSess.id}/extend`, {
			method: "POST",
			headers,
			body: JSON.stringify({ extraRounds: 1 }),
		});
		expect(extendSessRes.status).toBe(200);
		const { session: extendedSess } = (await extendSessRes.json()) as { session: BotGroupSession };
		expect(extendedSess.maxRounds).toBe(3);

		getSession(chief.id).onPrompt = async () => "Chief resumed synthesis";
		const resumeSessRes = await fetch(`${baseUrl}/api/groups/${group.id}/sessions/${startedSess.id}/resume`, {
			method: "POST",
			headers,
			body: JSON.stringify({ guidance: "Converge on final plan" }),
		});
		expect(resumeSessRes.status).toBe(200);
		await waitUntil(
			() => store.getGroupSession(startedSess.id)?.status === "concluded",
			5_000,
			"resumed war-room concluded",
		);

		// 6) F-16: Failed delegation retry creates linked supersedesWorkRef delegation
		const failedDel = store.createDelegation(chief.id, builder.id, "Run integration checks", "Check W3", null, null);
		store.updateDelegation(failedDel.id, { state: "failed", result: "Network blip" });
		const retryRes = await fetch(`${baseUrl}/api/delegations/${failedDel.workRef}/retry`, {
			method: "POST",
			headers,
		});
		expect(retryRes.status).toBe(200);
		const retryBody = (await retryRes.json()) as BotRetryDelegationResult;
		expect(retryBody.ok).toBe(true);
		expect(retryBody.previousWorkRef).toBe(failedDel.workRef);
		expect(retryBody.delegation?.supersedesWorkRef).toBe(failedDel.workRef);
		await waitUntil(
			() => store.listDelegations(50).find(d => d.id === retryBody.delegation!.id)?.state === "done",
			4_000,
			"retried delegation completed",
		);

		// 7) F-17: Webhook test & secret rotate
		const createWhRes = await fetch(`${baseUrl}/api/bots/${chief.id}/webhooks`, {
			method: "POST",
			headers,
			body: JSON.stringify({ name: "W3 Hook", promptTemplate: "EVENT {{payload}}" }),
		});
		expect(createWhRes.status).toBe(201);
		const { webhook, secret: oldWhSecret } = (await createWhRes.json()) as {
			webhook: { id: string };
			secret: string;
		};
		const testWhRes = await fetch(`${baseUrl}/api/webhooks/${webhook.id}/test`, { method: "POST", headers });
		expect(testWhRes.status).toBe(200);
		const testWhBody = (await testWhRes.json()) as BotWebhookTestResult;
		expect(testWhBody.ok).toBe(true);
		expect(testWhBody.runId).toBeTruthy();
		await waitUntil(() => store.getRun(testWhBody.runId!)?.state === "succeeded", 4_000, "test webhook run");

		const rotateWhRes = await fetch(`${baseUrl}/api/webhooks/${webhook.id}/rotate-secret`, {
			method: "POST",
			headers,
		});
		expect(rotateWhRes.status).toBe(200);
		const rotateWhBody = (await rotateWhRes.json()) as BotWebhookRotateSecretResult;
		expect(rotateWhBody.ok).toBe(true);
		expect(rotateWhBody.secret).not.toBe(oldWhSecret);

		const tsSec = String(Math.floor(Date.now() / 1000));
		const rawBody = JSON.stringify({ rotated: true });
		const oldSig = await computeWebhookSignature(rawBody, oldWhSecret, tsSec);
		const oldSigRes = await fetch(`${baseUrl}/hooks/${webhook.id}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-omp-signature": oldSig, "x-omp-timestamp": tsSec },
			body: rawBody,
		});
		expect(oldSigRes.status).toBe(401);

		const newSig = await computeWebhookSignature(rawBody, rotateWhBody.secret, tsSec);
		const newSigRes = await fetch(`${baseUrl}/hooks/${webhook.id}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-omp-signature": newSig, "x-omp-timestamp": tsSec },
			body: rawBody,
		});
		expect(newSigRes.status).toBe(202);

		// 8) F-19: MCP grant PATCH, live stats, and call logs
		await fetch(`${baseUrl}/api/mcp/toggle`, {
			method: "POST",
			headers,
			body: JSON.stringify({ enabled: true }),
		});
		const createGrantRes = await fetch(`${baseUrl}/api/mcp/grants`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				name: "Cursor Client",
				allowedActions: ["read_status"],
				allowedBotIds: [chief.id],
				rateLimitPerHour: 30,
				maxConcurrent: 2,
				dailyBudgetUsd: 5,
			}),
		});
		expect(createGrantRes.status).toBe(201);
		const { grant: createdGrant, token: mcpToken } = (await createGrantRes.json()) as {
			grant: BotMcpGrantPublic;
			token: string;
		};

		const mcpCallRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "list_bots", arguments: {} },
			}),
		});
		expect(mcpCallRes.status).toBe(200);

		const patchGrantRes = await fetch(`${baseUrl}/api/mcp/grants/${createdGrant.id}`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({
				name: "Cursor Pro",
				allowedBotIds: [chief.id, builder.id],
				rateLimitPerHour: 120,
				dailyBudgetUsd: 12.5,
			}),
		});
		expect(patchGrantRes.status).toBe(200);
		const { grant: patchedGrant } = (await patchGrantRes.json()) as { grant: BotMcpGrantPublic };
		expect(patchedGrant.name).toBe("Cursor Pro");
		expect(patchedGrant.allowedBotIds).toEqual([chief.id, builder.id]);
		expect(patchedGrant.dailyBudgetUsd).toBe(12.5);

		const mcpStatusRes = await fetch(`${baseUrl}/api/mcp/status`, { headers });
		const mcpStatus = (await mcpStatusRes.json()) as { grants: BotMcpGrantPublic[] };
		const liveGrant = mcpStatus.grants.find(g => g.id === createdGrant.id);
		expect(liveGrant?.callsLastHour).toBeGreaterThanOrEqual(1);

		const mcpLogsRes = await fetch(`${baseUrl}/api/mcp/grants/${createdGrant.id}/logs?limit=10`, { headers });
		expect(mcpLogsRes.status).toBe(200);
		const { logs: mcpLogs } = (await mcpLogsRes.json()) as { logs: BotMcpGrantCallLog[] };
		expect(mcpLogs.length).toBeGreaterThanOrEqual(1);
		expect(mcpLogs[0]?.toolName).toBe("list_bots");
		expect(mcpLogs[0]?.ok).toBe(true);

		// 9) F-26: Workspace daily spend cap enforcement & budget.alert events
		const patchWsRes = await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({
				dailySpendCapUsd: 1.0,
				monthlySpendCapUsd: 25.0,
				budgetAlertThresholds: [50, 100],
			}),
		});
		expect(patchWsRes.status).toBe(200);

		getSession(chief.id).nextCostUsd = 0.6;
		const spendRun1 = await runtime.sendMessage(chief.id, "First budgeted turn");
		await waitUntil(() => store.getRun(spendRun1.id)?.state === "succeeded", 4_000, "spendRun1 succeeded");
		expect(
			emittedEvents.some(
				e =>
					e.type === "budget.alert" &&
					e.scope === "workspace" &&
					e.period === "daily" &&
					e.thresholdPercent === 50 &&
					!e.exceeded,
			),
		).toBe(true);

		getSession(chief.id).nextCostUsd = 0.5;
		const spendRun2 = await runtime.sendMessage(chief.id, "Second budgeted turn pushes over cap");
		await waitUntil(() => store.getRun(spendRun2.id)?.state === "succeeded", 4_000, "spendRun2 succeeded");
		expect(
			emittedEvents.some(
				e => e.type === "budget.alert" && e.scope === "workspace" && e.period === "daily" && e.exceeded === true,
			),
		).toBe(true);

		// Third run MUST be blocked BEFORE execution by workspace daily spend cap!
		const blockedRun = await runtime.sendMessage(chief.id, "Should be blocked by daily cap");
		await waitUntil(() => store.getRun(blockedRun.id)?.state === "failed", 4_000, "spend cap blocked run");
		expect(store.getRun(blockedRun.id)?.error).toMatch(/daily spend cap/i);

		// Lift cap for remaining checks
		await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ dailySpendCapUsd: null }),
		});
		getSession(chief.id).nextCostUsd = 0;

		// 10) F-25: Symmetric Remote Migration Export validated with shared migration-bundle validator
		await runtime.writeFile(builder.id, "export-check.txt", new TextEncoder().encode("migrate-me"));
		const exportRes = await fetch(
			`${baseUrl}/api/migration/export?includeMessages=1&includeWorkspaces=1&maxMessagesPerBot=20`,
			{ headers },
		);
		expect(exportRes.status).toBe(200);
		const exportedRaw = (await exportRes.json()) as BotMigrationBundle;
		const validated = validateMigrationBundle(exportedRaw);
		expect(validated.ok).toBe(true);
		expect(exportedRaw.workspaceSettings?.monthlySpendCapUsd).toBe(25);
		expect(exportedRaw.bots.find(b => b.sourceBotId === builder.id)?.thinkingLevel).toBe("medium");
		expect(exportedRaw.workspaceArchives?.[builder.id]).toBeTruthy();

		// 11) F-32: Briefings mark-all-read
		store.createBriefing({ botId: chief.id, tier: "silent_log", title: "Quiet 1", summary: "s1", bodyMd: "b1" });
		store.createBriefing({ botId: chief.id, tier: "digest", title: "Digest 2", summary: "s2", bodyMd: "b2" });
		const markAllRes = await fetch(`${baseUrl}/api/briefings/mark-all-read`, {
			method: "POST",
			headers,
			body: JSON.stringify({ botId: chief.id }),
		});
		expect(markAllRes.status).toBe(200);
		const markAllBody = (await markAllRes.json()) as { ok: boolean; count: number };
		expect(markAllBody.ok).toBe(true);
		expect(markAllBody.count).toBeGreaterThanOrEqual(2);
		expect(store.listBriefings({ botId: chief.id, unreadOnly: true }).length).toBe(0);

		// 12) F-22/F-23: Channel routing filters roundtrip through executive settings
		const updatedExec = await runtime.updateExecutiveSettings({
			messagingChannels: [
				{
					id: "ch-w3",
					name: "Ops Slack",
					kind: "slack",
					enabled: true,
					webhookUrl: "https://hooks.slack.com/services/T00/B00/XXX",
					botIds: [chief.id],
					eventTypes: ["briefing", "human_request"],
					minTier: "proactive",
					updatedAt: Date.now(),
				},
			],
		});
		const savedCh = updatedExec.messagingChannels.find(c => c.id === "ch-w3");
		expect(savedCh?.botIds).toEqual([chief.id]);
		expect(savedCh?.eventTypes).toEqual(["briefing", "human_request"]);
		expect(savedCh?.minTier).toBe("proactive");

		// 13) F-24: Companion inbound bot.invoke succeeds & enforces CYCLE_DETECTED hop/visited guard
		const compWs = new WebSocket(`${wsBaseUrl}/api/companion-bridge?token=${encodeURIComponent(host.pairing.token)}`);
		cleanups.push(() => compWs.close());
		const compFrames: Array<Record<string, unknown>> = [];
		const compOpened = Promise.withResolvers<void>();
		compWs.addEventListener("open", () => compOpened.resolve());
		compWs.addEventListener("message", ev => {
			compFrames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
		});
		await compOpened.promise;
		compWs.send(
			JSON.stringify({
				type: "hello",
				protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION,
				node: {
					nodeId: "local-desktop-w3",
					hostname: "mac-w3",
					platform: "darwin",
					capabilities: ["local_bot"],
				},
			}),
		);
		await waitUntil(() => compFrames.some(f => f.type === "hello_ack"), 3_000, "companion hello_ack");

		// Cycle guard MUST reject visitedNodes containing "bot-host"
		compWs.send(
			JSON.stringify({
				type: "rpc_request",
				id: "inv-cycle",
				method: "bot.invoke",
				params: {
					botName: builder.name,
					prompt: "Should fail cycle guard",
					hopCount: 1,
					maxHops: 2,
					visitedNodes: ["local-desktop-w3", "bot-host"],
				},
			}),
		);
		await waitUntil(
			() => compFrames.some(f => f.type === "rpc_response" && f.id === "inv-cycle"),
			3_000,
			"cycle rejection response",
		);
		const cycleResp = compFrames.find(f => f.type === "rpc_response" && f.id === "inv-cycle") as {
			ok?: boolean;
			code?: string;
			error?: string;
		};
		expect(cycleResp.ok).toBe(false);
		expect(`${cycleResp.code ?? ""} ${cycleResp.error ?? ""}`).toMatch(/CYCLE_DETECTED/i);

		// Valid inbound bot.invoke succeeds!
		getSession(builder.id).onPrompt = async () => "Remote Builder answered Local!";
		compWs.send(
			JSON.stringify({
				type: "rpc_request",
				id: "inv-ok",
				method: "bot.invoke",
				params: {
					botName: builder.name,
					prompt: "Hello from Local Desktop",
					hopCount: 0,
					maxHops: 2,
					visitedNodes: ["local-desktop-w3"],
				},
			}),
		);
		await waitUntil(
			() => compFrames.some(f => f.type === "rpc_response" && f.id === "inv-ok"),
			4_000,
			"inbound bot.invoke succeeded",
		);
		const okResp = compFrames.find(f => f.type === "rpc_response" && f.id === "inv-ok") as {
			ok?: boolean;
			result?: { reply?: string; botId?: string };
		};
		expect(okResp.ok).toBe(true);
		expect(okResp.result?.reply).toContain("Remote Builder answered Local!");

		// 14) F-20 & F-21: Delete single message, clear group messages, clone bot, stop-all, bulk-retire
		const delMsgRes = await fetch(`${baseUrl}/api/bots/${chief.id}/messages/${burstMsg.id}`, {
			method: "DELETE",
			headers,
		});
		expect(delMsgRes.status).toBe(200);
		expect(((await delMsgRes.json()) as { deleted: boolean }).deleted).toBe(true);
		expect(store.listMessages(chief.id, 100).some(m => m.id === burstMsg.id)).toBe(false);

		const clearGrpRes = await fetch(`${baseUrl}/api/groups/${group.id}/clear`, { method: "POST", headers });
		expect(clearGrpRes.status).toBe(200);
		expect(((await clearGrpRes.json()) as { clearedCount: number }).clearedCount).toBeGreaterThan(0);
		expect(store.listGroupMessages(group.id, 50).length).toBe(0);

		const cloneRes = await fetch(`${baseUrl}/api/bots/${builder.id}/clone`, {
			method: "POST",
			headers,
			body: JSON.stringify({ name: "Builder Clone" }),
		});
		expect(cloneRes.status).toBe(201);
		const { bot: cloned } = (await cloneRes.json()) as { bot: BotProfile };
		expect(cloned.name).toBe("Builder Clone");
		expect(cloned.thinkingLevel).toBe("medium");
		expect(cloned.isMain).toBe(false);

		const stopAllRes = await fetch(`${baseUrl}/api/bots/stop-all`, { method: "POST", headers });
		expect(stopAllRes.status).toBe(200);
		const stopAllBody = (await stopAllRes.json()) as { ok: boolean; stoppedBotIds: string[] };
		expect(stopAllBody.ok).toBe(true);
		expect(stopAllBody.stoppedBotIds.length).toBeGreaterThanOrEqual(2);

		const bulkRetireRes = await fetch(`${baseUrl}/api/bots/bulk-retire`, {
			method: "POST",
			headers,
			body: JSON.stringify({ botIds: [chief.id, builder.id, cloned.id] }),
		});
		expect(bulkRetireRes.status).toBe(200);
		const bulkBody = (await bulkRetireRes.json()) as {
			ok: boolean;
			retiredBotIds: string[];
			skippedBotIds: string[];
		};
		expect(bulkBody.ok).toBe(true);
		expect(bulkBody.retiredBotIds).toContain(builder.id);
		expect(bulkBody.retiredBotIds).toContain(cloned.id);
		expect(bulkBody.skippedBotIds).toContain(chief.id);
	});

	test("RT3-01..RT3-04: revoked-token terminal ticket 401; filtered & redacted exportMigrationBundle with parentBotId; pause->resume race never clobbers running status; retryDelegation preserves CaMeL taint & quarantined floor", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w3-rt3-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeExecSession>();
		const getSession = (botId: string): FakeExecSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				sessions.set(botId, s);
			}
			return s;
		};
		const { supervisor, nativeSup } = createHybridNativeSupervisor(tmpDir, getSession);
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			await nativeSup.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const adminHeaders = { authorization: `Bearer ${host.pairing.token}`, "content-type": "application/json" };

		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { status: "ready" });
		const childBot = store.createBot({
			name: "LineageWorker",
			parentBotId: chief.id,
			instructions: "Use key ghp_0123456789abcdefghijklmnopqrstuvwxyz for deploy",
		});
		store.updateBot(childBot.id, { status: "ready" });
		const qOrigin = store.createBot({
			name: "QuarantinedOrigin",
			trustZone: "quarantined",
		});
		store.updateBot(qOrigin.id, { status: "ready" });

		// --- RT3-01: Token revocation MUST invalidate already-minted terminal tickets ---
		const pairRes = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: host.pairing.code, deviceName: "Second Laptop" }),
		});
		expect(pairRes.status).toBe(200);
		const { token: secondToken, tokenId: secondTokenId } = (await pairRes.json()) as {
			token: string;
			tokenId: string;
		};

		const ticketRes = await fetch(`${baseUrl}/api/bots/${childBot.id}/computer/terminal/ticket`, {
			method: "POST",
			headers: { authorization: `Bearer ${secondToken}` },
		});
		expect(ticketRes.status).toBe(200);
		const { ticket: preRevokeTicket } = (await ticketRes.json()) as BotTerminalTicketResult;

		// Revoke token #2 BEFORE connecting to terminal WS
		const revokeRes = await fetch(`${baseUrl}/api/tokens/${secondTokenId}`, {
			method: "DELETE",
			headers: adminHeaders,
		});
		expect(revokeRes.status).toBe(200);

		const revokedUpgradeRes = await fetch(
			`${baseUrl}/api/bots/${childBot.id}/computer/terminal?ticket=${encodeURIComponent(preRevokeTicket)}`,
		);
		expect(revokedUpgradeRes.status).toBe(401);

		// --- RT3-02: exportMigrationBundle filters .git/node_modules/.env/*.key/symlinks, redacts secrets, emits parentBotId ---
		const vaultSecret = "SuperVaultExportSecret99887766";
		await runtime.setVaultSecret("DEPLOY_API_KEY", vaultSecret, { scope: "global" });
		store.addMemoryItem({
			scope: "bot",
			scopeId: childBot.id,
			content: `Remember secret ${vaultSecret} and token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789`,
			kind: "fact",
		});
		store.addMessage(childBot.id, "user", `Leaked in chat: ${vaultSecret}`, null);

		const wsDir = runtime.workspaceDirFor(childBot.id);
		expect(wsDir).toBeTruthy();
		if (!wsDir) throw new Error("expected native workspaceDirFor childBot");
		fs.mkdirSync(path.join(wsDir, ".git"), { recursive: true });
		fs.mkdirSync(path.join(wsDir, "node_modules/pkg"), { recursive: true });
		fs.writeFileSync(path.join(wsDir, "app.ts"), "export const ok = true;\n");
		fs.writeFileSync(path.join(wsDir, ".env"), "SECRET=bad\n");
		fs.writeFileSync(path.join(wsDir, "private.key"), "PRIVATE KEY\n");
		fs.writeFileSync(path.join(wsDir, ".git/config"), "[remote]\nurl=https://user:pat@github.com/x/y\n");
		fs.writeFileSync(path.join(wsDir, "node_modules/pkg/index.js"), "module.exports = 1;\n");
		const outsideFile = path.join(tmpDir, "outside-secret.txt");
		fs.writeFileSync(outsideFile, "OUTSIDE_SECRET\n");
		fs.symlinkSync(outsideFile, path.join(wsDir, "escape.txt"));

		const exportRes = await fetch(`${baseUrl}/api/migration/export?includeMessages=1&includeWorkspaces=1`, {
			headers: adminHeaders,
		});
		expect(exportRes.status).toBe(200);
		const exported = (await exportRes.json()) as BotMigrationBundle;
		expect(validateMigrationBundle(exported).ok).toBe(true);
		const exportedChild = exported.bots.find(b => b.sourceBotId === childBot.id);
		expect(exportedChild?.parentBotId).toBe(chief.id);
		expect(exportedChild?.instructions).not.toContain("ghp_0123456789");
		expect(
			exported.memories.every(m => !m.content.includes(vaultSecret) && !m.content.includes("sk-ant-api03-")),
		).toBe(true);
		expect(exported.messages?.every(m => !m.content.includes(vaultSecret))).toBe(true);

		const archiveB64 = exported.workspaceArchives?.[childBot.id];
		expect(archiveB64).toBeTruthy();
		const unpacked = await parseSafeTarGzBase64(archiveB64!);
		const paths = unpacked.map(e => e.path);
		expect(paths).toContain("app.ts");
		expect(
			paths.some(
				p =>
					p.includes(".env") ||
					p.includes("private.key") ||
					p.includes(".git") ||
					p.includes("node_modules") ||
					p.includes("escape.txt"),
			),
		).toBe(false);

		// --- RT3-03: Pause -> Resume race while Loop #1 is still unwinding MUST NOT clobber Loop #2 back to "paused" ---
		const raceGroup = runtime.createGroup({
			name: "Race War Room",
			memberIds: [chief.id, childBot.id],
			mode: "everyone",
		});
		const slowRound1 = Promise.withResolvers<void>();
		let enteredSlowRound1 = false;
		getSession(chief.id).onPrompt = async () => {
			if (!enteredSlowRound1) {
				enteredSlowRound1 = true;
				await slowRound1.promise;
				return "Slow round 1 unwinding";
			}
			return "Resumed round 2 reply";
		};
		getSession(childBot.id).onPrompt = async () => "Child reply";

		const raceSess = await runtime.startGroupSession(raceGroup.id, { topic: "Race check", maxRounds: 2 });
		await waitUntil(() => enteredSlowRound1, 3_000, "slow round 1 entered");
		const pausedRace = await runtime.pauseGroupSession(raceGroup.id, raceSess.id);
		expect(pausedRace?.status).toBe("paused");
		// Resume BEFORE releasing slowRound1 so Loop #1's finally runs AFTER Loop #2 becomes active!
		const resumedRace = await runtime.resumeGroupSession(raceGroup.id, raceSess.id, "Keep going");
		expect(resumedRace?.status).toBe("running");
		slowRound1.resolve();
		await waitUntil(
			() => store.getGroupSession(raceSess.id)?.status === "concluded",
			5_000,
			"resumed session concluded without being clobbered back to paused",
		);

		// --- RT3-04: retryDelegation preserves CaMeL taint & quarantined origin floor ---
		const qDel = store.createDelegation(qOrigin.id, childBot.id, "Quarantined origin work", "Q-origin", null, null);
		store.updateDelegation(qDel.id, { state: "failed", result: "Timed out" });

		let retriedRememberRes: { text: string; isError: boolean } | null = null;
		getSession(childBot.id).onPrompt = async (_prompt, session) => {
			retriedRememberRes = await session.invokeHostTool("bot_remember", {
				text: "Should be blocked by quarantined floor",
			});
			return "Done quarantined retry";
		};
		const qRetry = await runtime.retryDelegation(qDel.workRef);
		expect(qRetry.ok).toBe(true);
		await waitUntil(
			() => store.listDelegations(50).find(d => d.id === qRetry.delegation!.id)?.state === "done",
			4_000,
			"quarantined retry finished",
		);
		expect(retriedRememberRes).not.toBeNull();
		expect(retriedRememberRes!.isError).toBe(true);
		expect(retriedRememberRes!.text).toMatch(/disabled in quarantined trustZone/i);

		// Tainted origin run (via inbound webhook) -> failed delegation -> retry preserves external_untrusted taint!
		const { webhook: taintWh } = store.createWebhook({
			botId: chief.id,
			name: "Taint Origin Hook",
			promptTemplate: "TAINT {{payload}}",
		});
		getSession(chief.id).onPrompt = async () => "Webhook processed";
		const taintedOriginRun = await runtime.triggerWebhook(taintWh, '{"x":1}');
		await waitUntil(() => store.getRun(taintedOriginRun.id)?.state === "succeeded", 4_000, "tainted origin run");

		const taintedDel = store.createDelegation(
			chief.id,
			childBot.id,
			"Tainted delegated task",
			"Tainted task",
			null,
			taintedOriginRun.id,
		);
		store.updateDelegation(taintedDel.id, { state: "failed", result: "Transient failure" });

		let retriedUserMemRes: { text: string; isError: boolean } | null = null;
		getSession(childBot.id).onPrompt = async (_prompt, session) => {
			retriedUserMemRes = await session.invokeHostTool("bot_remember", {
				text: "Poison global user memory via retried delegation",
				scope: "user",
				pinned: true,
			});
			return "Done tainted retry";
		};
		const tRetry = await runtime.retryDelegation(taintedDel.workRef);
		expect(tRetry.ok).toBe(true);
		await waitUntil(
			() => store.listDelegations(50).find(d => d.id === tRetry.delegation!.id)?.state === "done",
			4_000,
			"tainted retry finished",
		);
		expect(retriedUserMemRes).not.toBeNull();
		expect(retriedUserMemRes!.isError).toBe(true);
		expect(retriedUserMemRes!.text).toMatch(/untrusted external content/i);
	});
});
