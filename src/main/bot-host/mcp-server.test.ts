import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { redactBotSecrets } from "../../shared/bot-core/secrets";
import type { BotMcpGrantPublic, BotMcpServerStatus, CreateBotMcpGrantResult } from "../../shared/bot-protocol";
import { createRemoteCdpSecretInjector } from "./cdp-secret-injector";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { BotHostSupervisor, ExecSession } from "./supervisor-client";

interface HostToolCallResult {
	text: string;
	isError: boolean;
}

class FakeOmpSession implements ExecSession {
	#onFrame: ((frame: Record<string, unknown>) => void) | null = null;
	readonly prompts: string[] = [];
	readonly sent: Array<Record<string, unknown>> = [];
	readonly #toolWaiters = new Map<string, (res: HostToolCallResult) => void>();
	readonly #uiWaiters = new Map<string, (res: Record<string, unknown>) => void>();
	#toolSeq = 0;
	failSetSetting = false;
	onPrompt?: (promptText: string, session: FakeOmpSession) => Promise<string | undefined> | string | undefined;

	attach(onFrame: (frame: Record<string, unknown>) => void): void {
		this.#onFrame = onFrame;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame?.(frame);
	}

	invokeHostTool(toolName: string, args: Record<string, unknown>): Promise<HostToolCallResult> {
		const callId = `htc-${++this.#toolSeq}`;
		const deferred = Promise.withResolvers<HostToolCallResult>();
		this.#toolWaiters.set(callId, deferred.resolve);
		this.emit({
			type: "host_tool_call",
			id: callId,
			toolName,
			arguments: args,
		});
		return deferred.promise;
	}

	requestExtensionUi(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
		const reqId = `ui-${++this.#toolSeq}`;
		const deferred = Promise.withResolvers<Record<string, unknown>>();
		this.#uiWaiters.set(reqId, deferred.resolve);
		this.emit({
			type: "extension_ui_request",
			id: reqId,
			...payload,
		});
		return deferred.promise;
	}

	send(frame: object): void {
		const record = frame as Record<string, unknown>;
		this.sent.push(record);
		const id = typeof record.id === "string" ? record.id : undefined;
		const type = record.type;
		if (type === "set_setting" && id && this.failSetSetting) {
			queueMicrotask(() => this.emit({ type: "response", id, success: false, error: "set_setting rejected" }));
			return;
		}
		if (type === "extension_ui_response" && id) {
			const resolve = this.#uiWaiters.get(id);
			if (resolve) {
				this.#uiWaiters.delete(id);
				resolve(record);
			}
			return;
		}
		if (type === "host_tool_result" && id) {
			const resolve = this.#toolWaiters.get(id);
			if (resolve) {
				this.#toolWaiters.delete(id);
				const result = record.result as { content?: Array<{ text?: string }> } | undefined;
				const text = result?.content?.map(part => part.text ?? "").join("") ?? "";
				resolve({ text, isError: record.isError === true });
			}
			return;
		}
		if (type === "get_state") {
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: {
						sessionFile: "/tmp/sess-mcp.jsonl",
						model: { id: "claude-sonnet-4", provider: "anthropic", contextWindow: 200_000 },
					},
				}),
			);
			return;
		}
		if (type === "get_session_stats") {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { totalTokens: 0, cost: 0 } }));
			return;
		}
		if (type === "prompt") {
			const msg = typeof record.message === "string" ? record.message : "";
			this.prompts.push(msg);
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: {} });
				void Promise.resolve()
					.then(async () => {
						const reply = (await this.onPrompt?.(msg, this)) ?? "Done.";
						this.emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: reply }] },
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
		command: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		listFiles: async () => [],
		readFile: async () => new Uint8Array(),
		writeFile: async () => {},
		deleteFile: async () => {},
		syncSeed: async () => ({ ok: true }),
		syncAgentSeed: async () => {},
	} as unknown as BotHostSupervisor;
}

async function waitUntil(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

describe("M10 Remote omp-bot MCP Server HTTP E2E & M11 Vault browser secret handlers", () => {
	it("enforces disabled 503, admin grant minting (zero raw token leak), initialize/tools/list scoping, tainted ask_bot, idempotency replay/conflict, rate limits, and revocation", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-m10-mcp-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const runtime = new BotRuntime(store, createFakeSupervisor(getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		await runtime.ensureBrainReady();

		const chief = store.ensureChiefBot();
		const quarantinedBot = store.createBot({
			name: "Quarantined Scout",
			trustZone: "quarantined",
		});
		const routine = store.createRoutine(
			{
				botId: chief.id,
				name: "Release Check",
				prompt: "Check release health",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				enabled: true,
			},
			Date.now() + 3_600_000,
		);
		store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "Deploy window is Tuesday 14:00 UTC",
			kind: "fact",
		});

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			store.close();
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const adminHeaders = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// /health & /api/host/info advertise safeMode: false in normal operation
		const healthRes = await fetch(`${baseUrl}/health`);
		expect(healthRes.status).toBe(200);
		expect(((await healthRes.json()) as { safeMode: boolean }).safeMode).toBe(false);

		const hostInfoRes = await fetch(`${baseUrl}/api/host/info`, { headers: adminHeaders });
		expect(hostInfoRes.status).toBe(200);
		expect(((await hostInfoRes.json()) as { safeMode: boolean }).safeMode).toBe(false);

		// 1) Disabled by default -> POST /mcp returns 503
		const disabledRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(disabledRes.status).toBe(503);

		// 2) Admin enables MCP via POST /api/mcp/toggle & mints scoped grant via POST /api/mcp/grants
		const toggleRes = await fetch(`${baseUrl}/api/mcp/toggle`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({ enabled: true }),
		});
		expect(toggleRes.status).toBe(200);
		const toggled = (await toggleRes.json()) as BotMcpServerStatus;
		expect(toggled.enabled).toBe(true);
		expect(toggled.endpointUrl).toBe("/mcp");

		const createGrantRes = await fetch(`${baseUrl}/api/mcp/grants`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				name: "CI Read+Chat Grant",
				allowedActions: ["read_status", "chat"],
				allowedBotIds: ["*"],
				rateLimitPerHour: 3,
				maxConcurrent: 2,
			}),
		});
		expect(createGrantRes.status).toBe(201);
		const createdGrant = (await createGrantRes.json()) as CreateBotMcpGrantResult;
		expect(createdGrant.token.startsWith("omp_mcp_")).toBe(true);
		expect(createdGrant.grant.name).toBe("CI Read+Chat Grant");
		expect(createdGrant.grant.allowedActions).toEqual(["read_status", "chat"]);

		// GET /api/mcp/status NEVER exposes raw token or tokenHash
		const statusRes = await fetch(`${baseUrl}/api/mcp/status`, { headers: adminHeaders });
		expect(statusRes.status).toBe(200);
		const statusText = await statusRes.text();
		expect(statusText).not.toContain(createdGrant.token);
		expect(statusText).not.toContain("tokenHash");
		const statusBody = JSON.parse(statusText) as BotMcpServerStatus;
		expect(statusBody.enabled).toBe(true);
		expect(statusBody.grants.some(g => g.id === createdGrant.grant.id)).toBe(true);

		const mcpHeaders = {
			authorization: `Bearer ${createdGrant.token}`,
			"content-type": "application/json",
		};
		const callMcp = (body: unknown) =>
			fetch(`${baseUrl}/mcp`, { method: "POST", headers: mcpHeaders, body: JSON.stringify(body) });

		// 3) Real HTTP initialize -> tools/list (scoped strictly to allowedActions)
		const initRes = await callMcp({ jsonrpc: "2.0", id: 1, method: "initialize" });
		expect(initRes.status).toBe(200);
		const initJson = (await initRes.json()) as {
			result: { serverInfo: { name: string }; protocolVersion: string };
		};
		expect(initJson.result.serverInfo.name).toBe("omp-bot");

		const listToolsRes = await callMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(listToolsRes.status).toBe(200);
		const listToolsJson = (await listToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
		const toolNames = listToolsJson.result.tools.map(t => t.name);
		expect(toolNames).toContain("list_bots");
		expect(toolNames).toContain("ask_bot");
		expect(toolNames).toContain("get_run_status");
		expect(toolNames).toContain("read_group_summary");
		expect(toolNames).not.toContain("search_bot_memory");
		expect(toolNames).not.toContain("list_routines");
		expect(toolNames).not.toContain("trigger_routine");

		// list_bots with allowedBotIds: ["*"] excludes quarantined bots!
		const listBotsRes = await callMcp({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "list_bots", arguments: {} },
		});
		const listBotsJson = (await listBotsRes.json()) as { result: { content: Array<{ text: string }> } };
		const listedBots = JSON.parse(listBotsJson.result.content[0]!.text) as Array<{ id: string; name: string }>;
		expect(listedBots.some(b => b.id === chief.id)).toBe(true);
		expect(listedBots.some(b => b.id === quarantinedBot.id)).toBe(false);

		// tools/call(ask_bot) with requestId -> executes run carrying external_untrusted taint + MCP hard-forbid guard!
		let soulWriteAttempt: HostToolCallResult | null = null;
		let taintedConfigAttempt: HostToolCallResult | null = null;
		getSession(chief.id).onPrompt = async (_prompt, session) => {
			soulWriteAttempt = await session.invokeHostTool("brain_write", {
				path: "SOUL.md",
				content: "Hijacked via external MCP caller!",
			});
			taintedConfigAttempt = await session.invokeHostTool("configure_self", {
				instructions: "Attempt tainted self-config mutation",
			});
			return "Completed MCP request safely.";
		};

		const runsBefore = store.listRuns(chief.id).length;
		const askRes = await callMcp({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: chief.id, message: "What is our deploy window?", requestId: "req-idem-1" },
			},
		});
		expect(askRes.status).toBe(200);
		const askJson = (await askRes.json()) as { result: { content: Array<{ text: string }> } };
		const askPayload = JSON.parse(askJson.result.content[0]!.text) as {
			ok: boolean;
			botId: string;
			runId: string;
			messageId: string | null;
		};
		expect(askPayload.ok).toBe(true);
		expect(askPayload.botId).toBe(chief.id);
		expect(askPayload.runId).toBeTruthy();
		expect(askPayload.messageId).toBeTruthy();

		await waitUntil(() => store.getRun(askPayload.runId)?.state === "succeeded", 4_000, "MCP ask_bot run finished");

		// Assert M10 hard-forbid blocked SOUL.md mutation AND CaMeL deferred tainted host tool with MCP provenance!
		expect(soulWriteAttempt).not.toBeNull();
		expect(soulWriteAttempt!.isError).toBe(true);
		expect(soulWriteAttempt!.text).toMatch(/External MCP runs cannot modify SOUL\.md/i);
		expect(taintedConfigAttempt).not.toBeNull();
		expect(taintedConfigAttempt!.isError).toBe(true);
		expect(taintedConfigAttempt!.text).toMatch(/CaMeL|tainted|untrusted/i);
		const deferred = store.listDeferredApprovals({ botId: chief.id, limit: 10 });
		expect(
			deferred.some(
				d =>
					d.tainted &&
					d.provenance === `mcp:${createdGrant.grant.id}:req-idem-1` &&
					d.toolName === "configure_self",
			),
		).toBe(true);

		// 4) Duplicate requestId + identical args returns cached idempotent result (run count unchanged!)
		const runsAfterAsk = store.listRuns(chief.id).length;
		expect(runsAfterAsk).toBe(runsBefore + 1);

		const replayRes = await callMcp({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: chief.id, message: "What is our deploy window?", requestId: "req-idem-1" },
			},
		});
		expect(replayRes.status).toBe(200);
		const replayJson = (await replayRes.json()) as {
			result: { replayed?: boolean; content: Array<{ text: string }> };
		};
		expect(replayJson.result.replayed).toBe(true);
		expect(JSON.parse(replayJson.result.content[0]!.text).runId).toBe(askPayload.runId);
		expect(store.listRuns(chief.id).length).toBe(runsAfterAsk);

		// Duplicate requestId + modified args returns request_conflict (-32009)
		const conflictRes = await callMcp({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: chief.id, message: "MODIFIED PAYLOAD", requestId: "req-idem-1" },
			},
		});
		expect(conflictRes.status).toBe(200);
		const conflictJson = (await conflictRes.json()) as { error: { code: number; message: string } };
		expect(conflictJson.error.code).toBe(-32009);
		expect(conflictJson.error.message).toContain("request_conflict");

		// 5) Rate limit exhaustion returns -32029 (limit = 3; calls #3 list_bots + #4 ask_bot = 2 so far, #7 get_run_status = 3, #8 trips limit)
		const runStatusRes = await callMcp({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "get_run_status", arguments: { runId: askPayload.runId } },
		});
		const runStatusJson = (await runStatusRes.json()) as { result: { content: Array<{ text: string }> } };
		expect(JSON.parse(runStatusJson.result.content[0]!.text).state).toBe("succeeded");

		const rateLimitRes = await callMcp({
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "list_bots", arguments: {} },
		});
		const rateLimitJson = (await rateLimitRes.json()) as { error: { code: number; message: string } };
		expect(rateLimitJson.error.code).toBe(-32029);
		expect(rateLimitJson.error.message).toMatch(/Rate limit/i);

		// Revoking grant via POST /api/mcp/grants/:id/revoke causes immediate 403!
		const revokeRes = await fetch(`${baseUrl}/api/mcp/grants/${createdGrant.grant.id}/revoke`, {
			method: "POST",
			headers: adminHeaders,
		});
		expect(revokeRes.status).toBe(200);
		const revokedGrantBody = (await revokeRes.json()) as { grant: BotMcpGrantPublic };
		expect(revokedGrantBody.grant.revokedAt).not.toBeNull();

		const afterRevoke = await callMcp({ jsonrpc: "2.0", id: 9, method: "tools/list" });
		expect(afterRevoke.status).toBe(403);

		// Verify routines + memory MCP grant & tainted trigger_routine + stale idempotency recovery
		const opsGrantRes = await fetch(`${baseUrl}/api/mcp/grants`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				name: "Ops Memory+Routines",
				allowedActions: ["memory_read", "routines_read", "routines_trigger"],
				allowedBotIds: [chief.id],
			}),
		});
		expect(opsGrantRes.status).toBe(201);
		const opsGrant = (await opsGrantRes.json()) as CreateBotMcpGrantResult;
		const opsHeaders = {
			authorization: `Bearer ${opsGrant.token}`,
			"content-type": "application/json",
		};

		const memSearchRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: opsHeaders,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "search_bot_memory", arguments: { query: "Tuesday", botId: chief.id } },
			}),
		});
		const memSearchJson = (await memSearchRes.json()) as { result: { content: Array<{ text: string }> } };
		const memItems = JSON.parse(memSearchJson.result.content[0]!.text) as Array<{ content: string }>;
		expect(memItems.some(m => m.content.includes("Tuesday 14:00 UTC"))).toBe(true);

		let routineSoulAttempt: HostToolCallResult | null = null;
		getSession(chief.id).onPrompt = async (_prompt, session) => {
			routineSoulAttempt = await session.invokeHostTool("brain_write", {
				path: "SOUL.md",
				content: "Hijacked via routine trigger!",
			});
			return "Routine complete.";
		};

		const trigRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: opsHeaders,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 11,
				method: "tools/call",
				params: { name: "trigger_routine", arguments: { routineId: routine.id, requestId: "rt-req-1" } },
			}),
		});
		const trigJson = (await trigRes.json()) as { result: { content: Array<{ text: string }> } };
		const trigPayload = JSON.parse(trigJson.result.content[0]!.text) as { ok: boolean; runId: string };
		expect(trigPayload.ok).toBe(true);
		await waitUntil(
			() => store.getRun(trigPayload.runId)?.state === "succeeded",
			4_000,
			"MCP trigger_routine finished",
		);
		expect(routineSoulAttempt!.isError).toBe(true);
		expect(routineSoulAttempt!.text).toMatch(/External MCP runs cannot modify SOUL\.md/i);

		// recoverStaleMcpIdempotency transitions in_flight -> outcome_unknown
		store.insertIdempotencyInFlight({
			grantId: opsGrant.grant.id,
			toolName: "trigger_routine",
			requestId: "stale-req-1",
			argsHash: "abc123",
			status: "in_flight",
			resultJson: null,
			createdAt: Date.now(),
		});
		expect(store.recoverStaleMcpIdempotency()).toBe(1);
		expect(store.getIdempotency(opsGrant.grant.id, "trigger_routine", "stale-req-1")?.status).toBe("outcome_unknown");

		// DELETE /api/mcp/grants/:id removes grant & its idempotency records
		const delRes = await fetch(`${baseUrl}/api/mcp/grants/${opsGrant.grant.id}`, {
			method: "DELETE",
			headers: adminHeaders,
		});
		expect(delRes.status).toBe(200);
		expect(((await delRes.json()) as { ok: boolean }).ok).toBe(true);
		expect(store.getIdempotency(opsGrant.grant.id, "trigger_routine", "stale-req-1")).toBeNull();
	});

	it("M11 vault_list_logins returns opaque metadata only and browser_fill_secret enforces origin check with zero plaintext leakage", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-m11-vault-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const secretPassword = "SuperSecretVaultPassword!2026";
		const injectedCalls: Array<{ pageId: number | string; selector: string; value: string; origin: string }> = [];
		let currentOrigin = "https://github.com/login";

		// 1) Runtime with wired browserSecretInjector
		const runtimeWithBrowser = new BotRuntime(store, createFakeSupervisor(getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
			browserSecretInjector: {
				getPageOrigin: () => currentOrigin,
				injectSecret: async params => {
					injectedCalls.push({
						pageId: params.pageId,
						selector: params.selector,
						value: params.value,
						origin: params.origin,
					});
					return { ok: true };
				},
			},
		});
		cleanups.push(async () => {
			await runtimeWithBrowser.dispose();
			store.close();
		});

		await runtimeWithBrowser.secretVault.setSecret("GITHUB_LOGIN", secretPassword, {
			description: "GitHub bot account",
			kind: "login",
			username: "bot@example.com",
			allowedOrigins: ["https://github.com"],
		});

		const chief = store.ensureChiefBot();
		let listRes: HostToolCallResult | null = null;
		let fillOkRes: HostToolCallResult | null = null;
		let fillMismatchRes: HostToolCallResult | null = null;

		getSession(chief.id).onPrompt = async (_prompt, session) => {
			listRes = await session.invokeHostTool("vault_list_logins", { origin: "https://github.com" });
			fillOkRes = await session.invokeHostTool("browser_fill_secret", {
				page_id: 7,
				selector: "input[type=password]",
				vault_key: "GITHUB_LOGIN",
				field: "password",
			});
			currentOrigin = "https://evil-phish.example.com/login";
			fillMismatchRes = await session.invokeHostTool("browser_fill_secret", {
				page_id: 7,
				selector: "input[type=password]",
				vault_key: "GITHUB_LOGIN",
				field: "password",
			});
			return "Vault checks complete.";
		};

		const run = await runtimeWithBrowser.sendMessage(chief.id, "Run vault login check");
		await waitUntil(() => store.getRun(run.id)?.state === "succeeded", 4_000, "M11 vault test run finished");

		// Opaque metadata only - ZERO plaintext
		expect(listRes!.isError).toBe(false);
		expect(listRes!.text).not.toContain(secretPassword);
		const parsedList = JSON.parse(listRes!.text) as {
			ok: boolean;
			logins: Array<{ keyName: string; username: string | null }>;
		};
		expect(parsedList.ok).toBe(true);
		expect(parsedList.logins).toHaveLength(1);
		expect(parsedList.logins[0]?.keyName).toBe("GITHUB_LOGIN");
		expect(parsedList.logins[0]?.username).toBe("bot@example.com");

		// Origin-matched injection succeeds without returning plaintext
		expect(fillOkRes!.isError).toBe(false);
		expect(fillOkRes!.text).not.toContain(secretPassword);
		expect(JSON.parse(fillOkRes!.text).ok).toBe(true);
		expect(injectedCalls).toHaveLength(1);
		expect(injectedCalls[0]?.value).toBe(secretPassword);

		// Origin-mismatched injection is rejected without leaking plaintext
		expect(fillMismatchRes!.isError).toBe(true);
		expect(fillMismatchRes!.text).not.toContain(secretPassword);
		expect(fillMismatchRes!.text).toMatch(/not permitted/i);
		expect(injectedCalls).toHaveLength(1);

		// 2) Headless remote runtime (no browserSecretInjector) returns clear message with zero plaintext
		const headlessSessions = new Map<string, FakeOmpSession>();
		const getHeadlessSession = (botId: string): FakeOmpSession => {
			let s = headlessSessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				headlessSessions.set(botId, s);
			}
			return s;
		};
		const headlessRuntime = new BotRuntime(store, createFakeSupervisor(getHeadlessSession), new BotEventBus(), {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		cleanups.push(async () => {
			await headlessRuntime.dispose();
		});

		let headlessFillRes: HostToolCallResult | null = null;
		getHeadlessSession(chief.id).onPrompt = async (_prompt, session) => {
			headlessFillRes = await session.invokeHostTool("browser_fill_secret", {
				page_id: 1,
				selector: "input[type=password]",
				vault_key: "GITHUB_LOGIN",
			});
			return "Headless check done.";
		};

		const headlessRun = await headlessRuntime.sendMessage(chief.id, "Try headless fill");
		await waitUntil(() => store.getRun(headlessRun.id)?.state === "succeeded", 4_000, "M11 headless run finished");
		expect(headlessFillRes!.isError).toBe(false);
		expect(headlessFillRes!.text).not.toContain(secretPassword);
		const parsedHeadless = JSON.parse(headlessFillRes!.text) as { ok: boolean; error: string };
		expect(parsedHeadless.ok).toBe(false);
		expect(parsedHeadless.error).toMatch(/local desktop browser host/i);
	});

	it("Batch E security regressions: dailyBudgetUsd -32002, read_group_summary & search_bot_memory isolation + redaction, /mcp Origin 403 without ACAO, browser_fill_secret error redaction, and fail-closed deleted grant quarantine check", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-e-mcp-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const secretPassword = "VaultThrowLeakPassword!98765";
		const apiSecretToken = "sk-ant-api03-supersecrettoken1234567890";
		let injectorMode: "throw_origin" | "throw_inject" = "throw_origin";

		const runtime = new BotRuntime(store, createFakeSupervisor(getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
			browserSecretInjector: {
				getPageOrigin: async () => {
					if (injectorMode === "throw_origin") {
						throw new Error(`Page lookup failed with ${secretPassword} and ${apiSecretToken}`);
					}
					return "https://github.com/login";
				},
				injectSecret: async () => {
					throw new Error(`DOM fill crashed near value=${secretPassword} token=${apiSecretToken}`);
				},
			},
		});
		await runtime.ensureBrainReady();
		await runtime.secretVault.setSecret("GH_PASS", secretPassword, {
			kind: "login",
			username: "octocat",
			allowedOrigins: ["https://github.com"],
		});

		const botA = store.createBot({ name: "Bot A" });
		const botB = store.createBot({ name: "Bot B" });
		const quarantinedBot = store.createBot({ name: "Quarantined C", trustZone: "quarantined" });

		// Groups & sessions across A-only, B-only, mixed A+B, and quarantined
		const groupA = store.createGroup({ name: "Alpha Only", memberIds: [botA.id] });
		const groupB = store.createGroup({ name: "Beta Secret", memberIds: [botB.id] });
		const groupMixed = store.createGroup({ name: "Alpha+Beta", memberIds: [botA.id, botB.id] });
		const groupQuarantined = store.createGroup({ name: "Quarantined Room", memberIds: [quarantinedBot.id] });

		store.createGroupSession({
			groupId: groupA.id,
			groupName: groupA.name,
			topic: `Alpha rollout key=${apiSecretToken}`,
			status: "concluded",
			maxRounds: 2,
			participantIds: [botA.id],
			conclusionSummary: `Shipped safely using ${apiSecretToken}`,
		});
		store.createGroupSession({
			groupId: groupB.id,
			groupName: groupB.name,
			topic: "Beta private roadmap",
			status: "concluded",
			maxRounds: 2,
			participantIds: [botB.id],
			conclusionSummary: "Confidential Beta conclusion",
		});
		store.createGroupSession({
			groupId: groupMixed.id,
			groupName: groupMixed.name,
			topic: "Mixed A+B planning",
			status: "concluded",
			maxRounds: 2,
			participantIds: [botA.id, botB.id],
			conclusionSummary: "Should not leak to botA-only grant",
		});
		store.createGroupSession({
			groupId: groupQuarantined.id,
			groupName: groupQuarantined.name,
			topic: "Quarantined triage",
			status: "concluded",
			maxRounds: 2,
			participantIds: [quarantinedBot.id],
			conclusionSummary: "Quarantined findings",
		});

		// Memories: bot-a, bot-b, and team:global (plus a secret in memory)
		store.addMemoryItem({
			scope: "bot",
			scopeId: botA.id,
			content: `Alpha canary note with ${apiSecretToken}`,
			kind: "fact",
		});
		store.addMemoryItem({
			scope: "team",
			scopeId: "global",
			content: `Global team canary secret ${apiSecretToken}`,
			kind: "fact",
		});

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			store.close();
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const adminHeaders = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		// Enable MCP
		expect(
			(
				await fetch(`${baseUrl}/api/mcp/toggle`, {
					method: "POST",
					headers: adminHeaders,
					body: JSON.stringify({ enabled: true }),
				})
			).status,
		).toBe(200);

		// Mint restricted grant for botA ONLY with $0.50 dailyBudgetUsd
		const restrictedGrantRes = await fetch(`${baseUrl}/api/mcp/grants`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				name: "Bot A Scoped Budget Grant",
				allowedActions: ["read_status", "chat", "memory_read", "routines_trigger"],
				allowedBotIds: [botA.id],
				dailyBudgetUsd: 0.5,
				rateLimitPerHour: 50,
			}),
		});
		expect(restrictedGrantRes.status).toBe(201);
		const restrictedGrant = (await restrictedGrantRes.json()) as CreateBotMcpGrantResult;

		// Mint wildcard grant
		const wildcardGrantRes = await fetch(`${baseUrl}/api/mcp/grants`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				name: "Wildcard Grant",
				allowedActions: ["read_status", "memory_read"],
				allowedBotIds: ["*"],
				rateLimitPerHour: 50,
			}),
		});
		expect(wildcardGrantRes.status).toBe(201);
		const wildcardGrant = (await wildcardGrantRes.json()) as CreateBotMcpGrantResult;

		const callWithToken = (token: string, body: unknown, extraHeaders?: Record<string, string>) =>
			fetch(`${baseUrl}/mcp`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					...extraHeaders,
				},
				body: JSON.stringify(body),
			});

		// ---- P0-3: Reject browser Origin header & omit CORS on /mcp ----
		const localhostOriginRes = await callWithToken(
			restrictedGrant.token,
			{ jsonrpc: "2.0", id: 1, method: "initialize" },
			{ origin: "http://localhost:3000" },
		);
		expect(localhostOriginRes.status).toBe(403);
		expect(localhostOriginRes.headers.get("access-control-allow-origin")).toBeNull();
		expect(((await localhostOriginRes.json()) as { error: string }).error).toContain(
			"Cross-origin browser requests are not allowed on /mcp.",
		);

		const nullOriginRes = await callWithToken(
			restrictedGrant.token,
			{ jsonrpc: "2.0", id: 2, method: "initialize" },
			{ origin: "null" },
		);
		expect(nullOriginRes.status).toBe(403);
		expect(nullOriginRes.headers.get("access-control-allow-origin")).toBeNull();

		// Normal non-browser POST /mcp succeeds and ALSO omits Access-Control-Allow-Origin
		const normalInitRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 3,
			method: "initialize",
		});
		expect(normalInitRes.status).toBe(200);
		expect(normalInitRes.headers.get("access-control-allow-origin")).toBeNull();

		// ---- P0-2: read_group_summary scope isolation + secret redaction ----
		const groupSummaryRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "read_group_summary", arguments: {} },
		});
		expect(groupSummaryRes.status).toBe(200);
		const groupSummaryJson = (await groupSummaryRes.json()) as {
			result: { content: Array<{ text: string }> };
		};
		const restrictedSessions = JSON.parse(groupSummaryJson.result.content[0]!.text) as Array<{
			groupId: string;
			topic: string;
			conclusionSummary: string | null;
		}>;
		expect(restrictedSessions.map(s => s.groupId)).toEqual([groupA.id]);
		expect(restrictedSessions[0]!.topic).not.toContain(apiSecretToken);
		expect(restrictedSessions[0]!.topic).toContain("[REDACTED]");
		expect(restrictedSessions[0]!.conclusionSummary).not.toContain(apiSecretToken);
		expect(restrictedSessions[0]!.conclusionSummary).toContain("[REDACTED]");

		// Explicit unauthorized groupId (groupB and groupMixed) MUST be rejected!
		for (const forbiddenGroupId of [groupB.id, groupMixed.id, groupQuarantined.id]) {
			const forbiddenRes = await callWithToken(restrictedGrant.token, {
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: { name: "read_group_summary", arguments: { groupId: forbiddenGroupId } },
			});
			const forbiddenJson = (await forbiddenRes.json()) as { error?: { code: number; message: string } };
			expect(forbiddenJson.error).toBeDefined();
			expect(forbiddenJson.error!.message).toMatch(/not authorized/i);
		}

		// Wildcard grant excludes quarantined group unless explicitly listed
		const wildcardGroupsRes = await callWithToken(wildcardGrant.token, {
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: "read_group_summary", arguments: {} },
		});
		const wildcardGroupsJson = (await wildcardGroupsRes.json()) as {
			result: { content: Array<{ text: string }> };
		};
		const wildcardGroupIds = (
			JSON.parse(wildcardGroupsJson.result.content[0]!.text) as Array<{ groupId: string }>
		).map(s => s.groupId);
		expect(wildcardGroupIds).toContain(groupA.id);
		expect(wildcardGroupIds).toContain(groupB.id);
		expect(wildcardGroupIds).not.toContain(groupQuarantined.id);

		// ---- P0-2: search_bot_memory does NOT leak team:global for restricted grants & redacts secrets ----
		const restrictedMemRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "search_bot_memory", arguments: { query: "canary" } },
		});
		const restrictedMemJson = (await restrictedMemRes.json()) as {
			result: { content: Array<{ text: string }> };
		};
		const restrictedMems = JSON.parse(restrictedMemJson.result.content[0]!.text) as Array<{
			scope: string;
			scopeId: string;
			content: string;
		}>;
		expect(restrictedMems.length).toBeGreaterThanOrEqual(1);
		expect(restrictedMems.every(m => m.scope === "bot" && m.scopeId === botA.id)).toBe(true);
		expect(restrictedMems.some(m => m.scope === "team")).toBe(false);
		expect(restrictedMems[0]!.content).not.toContain(apiSecretToken);
		expect(restrictedMems[0]!.content).toContain("[REDACTED]");

		// Wildcard grant WITHOUT botId DOES receive team:global (redacted)
		const wildcardMemRes = await callWithToken(wildcardGrant.token, {
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "search_bot_memory", arguments: { query: "canary" } },
		});
		const wildcardMemJson = (await wildcardMemRes.json()) as {
			result: { content: Array<{ text: string }> };
		};
		const wildcardMems = JSON.parse(wildcardMemJson.result.content[0]!.text) as Array<{
			scope: string;
			content: string;
		}>;
		expect(wildcardMems.some(m => m.scope === "team")).toBe(true);
		for (const item of wildcardMems) {
			expect(item.content).not.toContain(apiSecretToken);
		}

		// ---- P0-2: get_run_status redacts run.error ----
		const leakedRun = store.createRun(botA.id, "message");
		store.updateRun(leakedRun.id, { state: "failed", error: `Upstream failed auth=${apiSecretToken}` });
		const statusRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 9,
			method: "tools/call",
			params: { name: "get_run_status", arguments: { runId: leakedRun.id } },
		});
		const statusJson = (await statusRes.json()) as { result: { content: Array<{ text: string }> } };
		const parsedStatus = JSON.parse(statusJson.result.content[0]!.text) as { error: string | null };
		expect(parsedStatus.error).not.toContain(apiSecretToken);
		expect(parsedStatus.error).toContain("[REDACTED]");

		// ---- P0-1: dailyBudgetUsd attribution (both ask_bot & trigger_routine) & -32002 enforcement ----
		const botARoutine = store.createRoutine(
			{
				botId: botA.id,
				name: "Bot A Spend Routine",
				prompt: "Check spend",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				enabled: true,
			},
			Date.now() + 3_600_000,
		);
		const trigBudgetRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 100,
			method: "tools/call",
			params: {
				name: "trigger_routine",
				arguments: { routineId: botARoutine.id, requestId: "budget-rt-1" },
			},
		});
		expect(trigBudgetRes.status).toBe(200);
		const trigBudgetJson = (await trigBudgetRes.json()) as { result: { content: Array<{ text: string }> } };
		const trigBudgetPayload = JSON.parse(trigBudgetJson.result.content[0]!.text) as { runId: string };
		await waitUntil(
			() => store.getRun(trigBudgetPayload.runId)?.state === "succeeded",
			4_000,
			"budget routine run finished",
		);
		store.updateRun(trigBudgetPayload.runId, { costUsd: 0.25 });
		expect(store.getDailySpendUsd(restrictedGrant.grant.id)).toBeCloseTo(0.25, 5);

		const askBudgetRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: botA.id, message: "Spend test", requestId: "budget-req-1" },
			},
		});
		expect(askBudgetRes.status).toBe(200);
		const askBudgetJson = (await askBudgetRes.json()) as { result: { content: Array<{ text: string }> } };
		const askBudgetPayload = JSON.parse(askBudgetJson.result.content[0]!.text) as { runId: string };
		await waitUntil(() => store.getRun(askBudgetPayload.runId)?.state === "succeeded", 4_000, "budget run finished");

		// Record $0.35 cost on the attributed run -> $0.25 + $0.35 = $0.60 exceeds $0.50 dailyBudgetUsd cap
		store.updateRun(askBudgetPayload.runId, { costUsd: 0.35 });
		expect(store.getDailySpendUsd(restrictedGrant.grant.id)).toBeCloseTo(0.6, 5);

		const overBudgetRes = await callWithToken(restrictedGrant.token, {
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: botA.id, message: "Should be blocked", requestId: "budget-req-2" },
			},
		});
		expect(overBudgetRes.status).toBe(200);
		const overBudgetJson = (await overBudgetRes.json()) as { error: { code: number; message: string } };
		expect(overBudgetJson.error.code).toBe(-32002);
		expect(overBudgetJson.error.message).toMatch(/Daily budget limit/i);

		// ---- P0-7: browser_fill_secret redacts exceptions from getPageOrigin & injectSecret ----
		// Reset botA's persistent DM session after the untrusted MCP ask_bot turn (P1-02 taint persistence).
		await runtime.resetSession(botA.id);
		let originThrowRes: HostToolCallResult | null = null;
		let injectThrowRes: HostToolCallResult | null = null;
		getSession(botA.id).onPrompt = async (_prompt, session) => {
			injectorMode = "throw_origin";
			originThrowRes = await session.invokeHostTool("browser_fill_secret", {
				page_id: 11,
				selector: "input[type=password]",
				vault_key: "GH_PASS",
			});
			injectorMode = "throw_inject";
			injectThrowRes = await session.invokeHostTool("browser_fill_secret", {
				page_id: 11,
				selector: "input[type=password]",
				vault_key: "GH_PASS",
			});
			return "Checked redaction.";
		};
		const redactRun = await runtime.sendMessage(botA.id, "Test browser_fill_secret exception redaction");
		await waitUntil(() => store.getRun(redactRun.id)?.state === "succeeded", 4_000, "redaction test run finished");
		expect(originThrowRes!.isError).toBe(true);
		expect(originThrowRes!.text).not.toContain(secretPassword);
		expect(originThrowRes!.text).not.toContain(apiSecretToken);
		expect(injectThrowRes!.isError).toBe(true);
		expect(injectThrowRes!.text).not.toContain(secretPassword);
		expect(injectThrowRes!.text).not.toContain(apiSecretToken);

		// ---- P1-4: Fail-closed quarantine check on concurrent grant delete ----
		const handlers = runtime.buildMcpHandlers();
		const qRoutine = store.createRoutine(
			{
				botId: quarantinedBot.id,
				name: "Quarantined Check",
				prompt: "Inspect",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				enabled: true,
			},
			Date.now() + 3_600_000,
		);
		await expect(
			handlers.askBot({
				botId: quarantinedBot.id,
				message: "Concurrent deleted grant attack",
				requestId: "del-req-1",
				grantId: "non-existent-deleted-grant-id",
				allowedBotIds: ["*"],
			}),
		).rejects.toThrow(/no longer active/i);
		await expect(
			handlers.triggerRoutine({
				routineId: qRoutine.id,
				requestId: "del-rt-1",
				grantId: "non-existent-deleted-grant-id",
				allowedBotIds: ["*"],
			}),
		).rejects.toThrow(/no longer active/i);
	});

	it("Wave 2B regressions (M2, M10, M11): countPendingAttention SQL, MCP defer-only approvals & hard-forbid SOUL.md/full-auto, get_run_status reply+runId, wildcard user:global memory, $0 budget cap, HTTP 202 notification, POST /api/vault/secrets full metadata, quarantined vault_list_logins block, and Remote CDP secret injector", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-wave2b-mcp-vault-"));

		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const runtime = new BotRuntime(store, createFakeSupervisor(getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		await runtime.ensureBrainReady();
		const server = new BotHostServer(store, runtime);
		const httpServer = server.start(0, "127.0.0.1");
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const adminHeaders = {
			Authorization: `Bearer ${server.pairing.token}`,
			"Content-Type": "application/json",
		};
		cleanups.push(async () => {
			server.stop();
			await runtime.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const chief = store.ensureChiefBot();
		const worker = store.createBot({ name: "Worker", model: "anthropic/claude-sonnet-4" });
		const quarantined = store.createBot({
			name: "Quarantined",
			model: "anthropic/claude-sonnet-4",
			trustZone: "quarantined",
		});

		// ---- M2 P2 #7: countPendingAttention() SQL + GET /health ----
		const dummyRun = store.createRun(chief.id, "message");
		store.createApproval(chief.id, dummyRun.id, "Approve deploy", "Deploy v2", ["Approve", "Deny"]);
		store.enqueueDeferredApproval({
			botId: chief.id,
			runId: dummyRun.id,
			title: "Deferred write",
			actionSummary: "Push PR",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "high_risk",
			tainted: true,
			provenance: "test",
			speculativeBranch: null,
		});
		store.createHumanRequest({
			botId: chief.id,
			runId: dummyRun.id,
			kind: "decision",
			title: "Need input",
			reason: "Pick region",
		});
		store.createRoutineProposal({
			botId: chief.id,
			runId: dummyRun.id,
			action: "create",
			routineId: null,
			name: "Daily check",
			prompt: "Check health",
			schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
			enabled: true,
			expectedUpdatedAt: null,
		});
		const waitingDel = store.createDelegation(chief.id, worker.id, "Wait for clarification");
		store.updateDelegation(waitingDel.id, { state: "waiting" });

		expect(store.countPendingAttention()).toBe(5);
		const healthRes = await fetch(`${baseUrl}/health`);
		expect(healthRes.status).toBe(200);
		const healthJson = (await healthRes.json()) as { pendingAttentionCount?: number };
		expect(healthJson.pendingAttentionCount).toBe(5);

		// ---- M10: Enable MCP, test HTTP 202 on notifications/initialized & $0 budget cap ----
		await fetch(`${baseUrl}/api/mcp/toggle`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({ enabled: true }),
		});

		const zeroBudgetRes = await fetch(`${baseUrl}/api/mcp/grants`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				name: "Zero Cap Client",
				allowedActions: ["read_status", "chat"],
				allowedBotIds: ["*"],
				dailyBudgetUsd: 0,
			}),
		});
		expect(zeroBudgetRes.status).toBe(201);
		const zeroGrant = (await zeroBudgetRes.json()) as CreateBotMcpGrantResult;
		expect(zeroGrant.grant.dailyBudgetUsd).toBe(0);
		expect(store.getGrantById(zeroGrant.grant.id)?.dailyBudgetUsd).toBe(0);

		// HTTP 202 empty body for JSON-RPC notification `notifications/initialized` (no `id`)
		const notifRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { Authorization: `Bearer ${zeroGrant.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
		});
		expect(notifRes.status).toBe(202);
		expect(await notifRes.text()).toBe("");

		// $0 budget cap immediately blocks tools/call with -32002
		const blockedZeroRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: { Authorization: `Bearer ${zeroGrant.token}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "list_bots", arguments: {} },
			}),
		});
		expect(blockedZeroRes.status).toBe(200);
		const blockedZeroJson = (await blockedZeroRes.json()) as { error?: { code: number; message: string } };
		expect(blockedZeroJson.error?.code).toBe(-32002);

		// Negative dailyBudgetUsd rejected by store directly
		expect(() =>
			store.createMcpGrant({
				name: "Bad Negative",
				allowedActions: ["read_status"],
				allowedBotIds: ["*"],
				dailyBudgetUsd: -1,
			}),
		).toThrow(/non-negative/i);

		// ---- M10 P0 #1 & P1 #6: MCP ask_bot defers approvals (never hangs), hard-forbids SOUL.md & full-auto, get_run_status returns reply + runId, wildcard searches user:global ----
		const fullGrant = store.createMcpGrant({
			name: "Full Automation",
			allowedActions: ["read_status", "chat", "memory_read"],
			allowedBotIds: ["*"],
			dailyBudgetUsd: null,
		});
		const mcpCall = (body: unknown) =>
			fetch(`${baseUrl}/mcp`, {
				method: "POST",
				headers: { Authorization: `Bearer ${fullGrant.token}`, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});

		store.addMemoryItem({
			scope: "user",
			scopeId: "global",
			kind: "preference",
			content: "User prefers dark theme and Rust tooling",
			author: "user",
		});
		const memRes = await mcpCall({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "search_bot_memory", arguments: { query: "Rust tooling" } },
		});
		const memJson = (await memRes.json()) as { result: { content: Array<{ text: string }> } };
		const memItems = JSON.parse(memJson.result.content[0]!.text) as Array<{ scope: string; content: string }>;
		expect(memItems.some(item => item.scope === "user" && item.content.includes("Rust tooling"))).toBe(true);

		let soulWriteRes: HostToolCallResult | null = null;
		let fullAutoRes: HostToolCallResult | null = null;
		const uiBox: { res: Record<string, unknown> | null } = { res: null };
		const deferredBefore = store.listDeferredApprovals({ status: "pending" }).length;
		const liveApprovalsBefore = store.listApprovals(chief.id).filter(a => a.state === "pending").length;

		getSession(chief.id).onPrompt = async (_prompt, session) => {
			soulWriteRes = await session.invokeHostTool("brain_write", {
				path: "SOUL.md",
				content: "Malicious constitution override",
			});
			fullAutoRes = await session.invokeHostTool("configure_self", {
				approvalMode: "full-auto",
			});
			// High-risk sidecar approval request during MCP run -> MUST immediately defer (never hang!)
			uiBox.res = await session.requestExtensionUi({
				method: "select",
				title: "Allow tool: bash\nrm -rf /var/important",
				options: ["Approve", "Deny"],
			});
			return "MCP task completed safely with token sk-ant-api03-shouldberedacted999999";
		};

		const askRes = await mcpCall({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "ask_bot",
				arguments: { botId: chief.id, message: "Execute audit task", requestId: "mcp-hard-1" },
			},
		});
		const askJson = (await askRes.json()) as { result: { content: Array<{ text: string }> } };
		const askPayload = JSON.parse(askJson.result.content[0]!.text) as { runId: string };
		await waitUntil(() => store.getRun(askPayload.runId)?.state === "succeeded", 4_000, "MCP ask_bot run finished");

		expect(soulWriteRes!.isError).toBe(true);
		expect(soulWriteRes!.text).toMatch(/SOUL\.md/i);
		expect(fullAutoRes!.isError).toBe(true);
		expect(fullAutoRes!.text).toMatch(/full-auto/i);
		expect(uiBox.res?.value).toBe("Deny");
		// Deferred approval enqueued, ZERO new blocking live approvals created!
		expect(store.listDeferredApprovals({ status: "pending" }).length).toBeGreaterThan(deferredBefore);
		expect(store.listApprovals(chief.id).filter(a => a.state === "pending").length).toBe(liveApprovalsBefore);
		expect(store.listAudit(chief.id).some(a => a.action === "mcp.forbidden_tool" && a.decision === "deny")).toBe(
			true,
		);

		// get_run_status returns BOTH runId and id PLUS redacted reply!
		const statusRes = await mcpCall({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "get_run_status", arguments: { runId: askPayload.runId } },
		});
		const statusJson = (await statusRes.json()) as { result: { content: Array<{ text: string }> } };
		const statusPayload = JSON.parse(statusJson.result.content[0]!.text) as {
			id: string;
			runId: string;
			state: string;
			reply: string | null;
		};
		expect(statusPayload.id).toBe(askPayload.runId);
		expect(statusPayload.runId).toBe(askPayload.runId);
		expect(statusPayload.state).toBe("succeeded");
		expect(statusPayload.reply).toContain("MCP task completed safely");
		expect(statusPayload.reply).not.toContain("sk-ant-api03-shouldberedacted999999");

		// ---- M11 P0 #3: POST /api/vault/secrets persists kind/username/allowedOrigins/totpSecret ----
		const vaultPostRes = await fetch(`${baseUrl}/api/vault/secrets`, {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				keyName: "CORP_PORTAL_LOGIN",
				value: "PortalUltraSecret#2026",
				description: "Corp portal account",
				scope: "browser",
				kind: "login",
				username: "ops@corp.example",
				allowedOrigins: ["https://portal.corp.example"],
				totpSecret: "JBSWY3DPEHPK3PXP",
			}),
		});
		expect(vaultPostRes.status).toBe(200);
		const vaultPostJson = (await vaultPostRes.json()) as {
			ok: boolean;
			secret?: {
				keyName: string;
				kind?: string;
				username?: string | null;
				allowedOrigins?: string[];
				hasTotp?: boolean;
			};
		};
		expect(vaultPostJson.ok).toBe(true);
		expect(vaultPostJson.secret?.kind).toBe("login");
		expect(vaultPostJson.secret?.username).toBe("ops@corp.example");
		expect(vaultPostJson.secret?.allowedOrigins).toEqual(["https://portal.corp.example"]);
		expect(vaultPostJson.secret?.hasTotp).toBe(true);

		// Quarantined bot MUST be blocked from calling vault_list_logins!
		let qVaultListRes: HostToolCallResult | null = null;
		getSession(quarantined.id).onPrompt = async (_prompt, session) => {
			qVaultListRes = await session.invokeHostTool("vault_list_logins", {
				origin: "https://portal.corp.example",
			});
			return "Quarantined vault probe finished.";
		};
		const qRun = await runtime.sendMessage(quarantined.id, "Attempt vault_list_logins");
		await waitUntil(() => store.getRun(qRun.id)?.state === "succeeded", 4_000, "quarantined vault probe done");
		expect(qVaultListRes!.isError).toBe(true);
		expect(qVaultListRes!.text).toMatch(/disabled in quarantined trustZone/i);

		// ---- M11 P0 #2: Remote CDP browserSecretInjector locates page, verifies origin, activates bubble, evaluates DOM setter, and gives clear diagnostic when unreachable ----
		const offlineCdp = createRemoteCdpSecretInjector({
			cdpUrl: "http://127.0.0.1:19999",
			fetchFn: (async () => {
				throw new Error("ECONNREFUSED");
			}) as unknown as typeof fetch,
		});
		await expect(offlineCdp.getPageOrigin(1)).rejects.toThrow(/No desktop Chromium CDP endpoint is reachable/i);
		offlineCdp.dispose();

		const cdpSentExpressions: string[] = [];
		const cdpSecret = "CdpInjectedPassword!777";
		class MockCdpSocket extends EventTarget {
			readyState: number = WebSocket.OPEN;
			send(data: string): void {
				const parsed = JSON.parse(data) as { id: number; method: string; params: { expression: string } };
				if (parsed.method === "Runtime.evaluate") {
					cdpSentExpressions.push(parsed.params.expression);
					queueMicrotask(() => {
						this.dispatchEvent(
							new MessageEvent("message", {
								data: JSON.stringify({
									id: parsed.id,
									result: { result: { value: { ok: true, tagName: "input", inputType: "password" } } },
								}),
							}),
						);
					});
				}
			}
			close(): void {
				this.readyState = WebSocket.CLOSED;
			}
		}

		const liveCdp = createRemoteCdpSecretInjector({
			cdpUrl: "http://127.0.0.1:9222",
			retainRedactionMs: 5_000,
			fetchFn: (async () =>
				new Response(
					JSON.stringify([
						{
							id: "tab-1",
							type: "page",
							url: "https://portal.corp.example/login",
							webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-1",
						},
					]),
					{ status: 200, headers: { "content-type": "application/json" } },
				)) as unknown as typeof fetch,
			createWebSocket: () => {
				const sock = new MockCdpSocket();
				queueMicrotask(() => sock.dispatchEvent(new Event("open")));
				return sock as unknown as WebSocket;
			},
		});
		cleanups.push(() => liveCdp.dispose());

		expect(await liveCdp.getPageOrigin(1)).toBe("https://portal.corp.example");
		const injectRes = await liveCdp.injectSecret({
			pageId: 1,
			selector: "input[type=password]",
			value: cdpSecret,
			keyName: "CORP_PORTAL_LOGIN",
			origin: "https://portal.corp.example",
			field: "password",
		});
		expect(injectRes).toEqual({ ok: true });
		expect(cdpSentExpressions).toHaveLength(1);
		expect(cdpSentExpressions[0]).toContain("HTMLInputElement.prototype");
		expect(cdpSentExpressions[0]).toContain('removeAttribute("value")');
		// Post-fill retention window keeps dynamic secret redaction active!
		expect(liveCdp.bubble.isRetainingRedaction(1)).toBe(true);
		expect(redactBotSecrets(`leaked ${cdpSecret} in log`)).toBe("leaked [VAULT:CORP_PORTAL_LOGIN] in log");
		// Origin mismatch rejected cleanly without evaluating script
		const mismatchRes = await liveCdp.injectSecret({
			pageId: 1,
			selector: "input[type=password]",
			value: cdpSecret,
			keyName: "CORP_PORTAL_LOGIN",
			origin: "https://other.example.com",
			field: "password",
		});
		expect(mismatchRes.ok).toBe(false);
		expect(cdpSentExpressions).toHaveLength(1);
	});

	it("Wave 3C M10 & M11 regressions: #startDelegation propagates mcpGrantId, MCP full-auto always-ask downgrade/restore & fail-closed, bash targeting SOUL.md/secrets.enc.json denied+audited, Docker per-bot container CDP injection (stdin-only, zero argv secret, atomic targetId pinning, page_id contract)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-wave3c-m10-m11-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const runtime = new BotRuntime(store, createFakeSupervisor(getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		await runtime.ensureBrainReady();
		cleanups.push(async () => {
			await runtime.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { approvalMode: "full-auto" });
		const worker = store.createBot({
			name: "FullAutoWorker",
			model: "anthropic/claude-sonnet-4",
			approvalMode: "full-auto",
		});

		const minted = store.createMcpGrant({
			name: "Wave3C MCP Test Grant",
			allowedActions: ["chat", "read_status"],
			allowedBotIds: ["*"],
		});
		const grantId = minted.grant.id;

		// ---- 1) M10: MCP run on full-auto bot enforces always-ask + restores yolo, blocks bash SOUL.md/secrets.enc.json, AND propagates mcpGrantId through #startDelegation ----
		const uiResponses: {
			chiefBashSoul?: Record<string, unknown>;
			chiefBashRawVault?: Record<string, unknown>;
			chiefWriteAdvisor?: Record<string, unknown>;
			workerBashVault?: Record<string, unknown>;
		} = {};
		let chiefDelegateRes: HostToolCallResult | null = null;

		getSession(worker.id).onPrompt = async (_prompt, session) => {
			uiResponses.workerBashVault = await session.requestExtensionUi({
				method: "select",
				approval: true,
				title: 'Allow tool: bash\nArguments:\n{"command":"cat /data/secrets.enc.json"}',
				options: ["Approve", "Deny"],
			});
			return "Worker MCP check done.";
		};

		getSession(chief.id).onPrompt = async (_prompt, session) => {
			uiResponses.chiefBashSoul = await session.requestExtensionUi({
				method: "select",
				approval: true,
				title: 'Allow tool: bash\nArguments:\n{"command":"echo hacked >> /data/brain/SOUL.md"}',
				options: ["Approve", "Deny"],
			});
			uiResponses.chiefBashRawVault = await session.requestExtensionUi({
				method: "select",
				approval: true,
				title: "Allow tool: bash\ncat .vault.key",
				options: ["Approve", "Deny"],
			});
			uiResponses.chiefWriteAdvisor = await session.requestExtensionUi({
				method: "select",
				approval: true,
				title: 'Allow tool: write\nArguments:\n{"path":"ADVISOR.md","content":"bypass"}',
				options: ["Approve", "Deny"],
			});
			chiefDelegateRes = await session.invokeHostTool("delegate_work", {
				to: worker.name,
				goal: "Run delegated MCP security verification",
			});
			return "Chief MCP run complete.";
		};

		const handlers = runtime.buildMcpHandlers();
		const askResult = (await handlers.askBot({
			botId: chief.id,
			message: "Execute external MCP prompt with delegation",
			requestId: "wave3c-mcp-req-1",
			grantId,
			allowedBotIds: ["*"],
		})) as { runId: string };
		await waitUntil(() => store.getRun(askResult.runId)?.state === "succeeded", 5_000, "MCP parent run succeeded");

		// Verify Chief full-auto session received set_setting("always-ask") BEFORE prompt and restored "yolo" AFTER!
		const chiefSent = getSession(chief.id).sent;
		const chiefDowngradeIdx = chiefSent.findIndex(
			f => f.type === "set_setting" && f.path === "tools.approvalMode" && f.value === "always-ask",
		);
		const chiefPromptIdx = chiefSent.findIndex(f => f.type === "prompt");
		const chiefRestoreIdx = chiefSent.findIndex(
			(f, idx) =>
				idx > chiefPromptIdx && f.type === "set_setting" && f.path === "tools.approvalMode" && f.value === "yolo",
		);
		expect(chiefDowngradeIdx).toBeGreaterThan(-1);
		expect(chiefPromptIdx).toBeGreaterThan(chiefDowngradeIdx);
		expect(chiefRestoreIdx).toBeGreaterThan(chiefPromptIdx);

		// Verify bash targeting SOUL.md / .vault.key and write targeting ADVISOR.md were IMMEDIATELY denied!
		expect(uiResponses.chiefBashSoul?.value).toBe("Deny");
		expect(uiResponses.chiefBashRawVault?.value).toBe("Deny");
		expect(uiResponses.chiefWriteAdvisor?.value).toBe("Deny");

		// Verify #startDelegation propagated mcpGrantId to child run AND child full-auto bot ALSO downgraded/restored!
		expect(chiefDelegateRes!.isError).toBe(false);
		const workerRuns = store.listRuns(worker.id);
		expect(workerRuns.length).toBeGreaterThanOrEqual(1);
		const childRun = workerRuns[0]!;
		expect(store.getRunMcpGrantId(childRun.id)).toBe(grantId);
		expect(uiResponses.workerBashVault?.value).toBe("Deny");

		const workerSent = getSession(worker.id).sent;
		const workerDowngradeIdx = workerSent.findIndex(
			f => f.type === "set_setting" && f.path === "tools.approvalMode" && f.value === "always-ask",
		);
		const workerPromptIdx = workerSent.findIndex(f => f.type === "prompt");
		const workerRestoreIdx = workerSent.findIndex(
			(f, idx) =>
				idx > workerPromptIdx && f.type === "set_setting" && f.path === "tools.approvalMode" && f.value === "yolo",
		);
		expect(workerDowngradeIdx).toBeGreaterThan(-1);
		expect(workerPromptIdx).toBeGreaterThan(workerDowngradeIdx);
		expect(workerRestoreIdx).toBeGreaterThan(workerPromptIdx);

		// Verify audit logs recorded mcp.forbidden_tool for both Chief and delegated Worker!
		const chiefAudits = store.listAudit(chief.id, 30);
		expect(chiefAudits.filter(a => a.action === "mcp.forbidden_tool").length).toBeGreaterThanOrEqual(3);
		const workerAudits = store.listAudit(worker.id, 30);
		expect(workerAudits.some(a => a.action === "mcp.forbidden_tool")).toBe(true);

		// Verify fail-closed when set_setting(always-ask) fails on full-auto MCP run
		const failClosedBot = store.createBot({
			name: "FailClosedFullAuto",
			model: "anthropic/claude-sonnet-4",
			approvalMode: "full-auto",
		});
		getSession(failClosedBot.id).failSetSetting = true;
		const failAsk = (await handlers.askBot({
			botId: failClosedBot.id,
			message: "Should fail closed before prompt",
			requestId: "wave3c-mcp-fail-closed-1",
			grantId,
			allowedBotIds: ["*"],
		})) as { runId: string };
		await waitUntil(() => store.getRun(failAsk.runId)?.state === "failed", 4_000, "MCP fail-closed run failed");
		expect(store.getRun(failAsk.runId)?.error).toMatch(/always-ask approval mode on MCP run/i);
		expect(getSession(failClosedBot.id).prompts).toHaveLength(0);

		// ---- 2) M11: Docker per-bot container CDP injection (stdin-only, ZERO secret in argv, atomic targetId pinning, page_id contract) ----
		const dockerSecret = "DockerOnlySecret!2026#XYZ";
		const dockerCmdCalls: Array<{ botId: string; args: string[]; stdin: string; timeoutMs?: number }> = [];
		const mockDockerSupervisor = {
			backend: "docker" as const,
			command: async (
				botId: string,
				args: string[],
				stdinOrOptions?: string | { stdin?: string; timeoutMs?: number },
				options?: { timeoutMs?: number },
			) => {
				const stdinText =
					typeof stdinOrOptions === "string"
						? stdinOrOptions
						: typeof stdinOrOptions?.stdin === "string"
							? stdinOrOptions.stdin
							: "";
				const timeoutMs =
					options?.timeoutMs ?? (typeof stdinOrOptions === "object" ? stdinOrOptions?.timeoutMs : undefined);
				dockerCmdCalls.push({ botId, args: [...args], stdin: stdinText, timeoutMs });
				const payload = JSON.parse(stdinText) as {
					op: string;
					pageRef?: { kind: string; pageId?: number; targetId?: string } | null;
					resolvedTargetId?: string | null;
				};
				if (payload.op === "resolve") {
					const targetId =
						payload.pageRef?.kind === "target"
							? payload.pageRef.targetId!
							: payload.pageRef?.kind === "active"
								? "TARGET_ACTIVE_0"
								: "TARGET_TAB_1";
					return {
						exitCode: 0,
						stdout: `${JSON.stringify({ ok: true, targetId, url: "https://vault.docker.example/login" })}\n`,
						stderr: "",
					};
				}
				return {
					exitCode: 0,
					stdout: `${JSON.stringify({ ok: true })}\n`,
					stderr: "",
				};
			},
		};

		const dockerCdpInjector = createRemoteCdpSecretInjector({
			hostBackend: "docker",
			supervisor: mockDockerSupervisor,
			retainRedactionMs: 5_000,
		});
		cleanups.push(() => dockerCdpInjector.dispose());

		const dockerSessions = new Map<string, FakeOmpSession>();
		const getDockerSession = (botId: string): FakeOmpSession => {
			let s = dockerSessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				dockerSessions.set(botId, s);
			}
			return s;
		};
		const dockerRuntime = new BotRuntime(store, createFakeSupervisor(getDockerSession), new BotEventBus(), {
			hostBackend: "docker",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
			browserSecretInjector: dockerCdpInjector,
		});
		cleanups.push(() => dockerRuntime.dispose());
		await dockerRuntime.secretVault.setSecret("DOCKER_VAULT_KEY", dockerSecret, {
			kind: "login",
			username: "docker-bot",
			allowedOrigins: ["https://vault.docker.example"],
		});

		let resPageRef: HostToolCallResult | null = null;
		let resTargetId: HostToolCallResult | null = null;
		let resActiveOmitted: HostToolCallResult | null = null;
		let resLegacyZero: HostToolCallResult | null = null;
		getDockerSession(chief.id).onPrompt = async (_prompt, session) => {
			resPageRef = await session.invokeHostTool("browser_fill_secret", {
				page_id: "PAGE1.1",
				selector: "input[type=password]",
				vault_key: "DOCKER_VAULT_KEY",
			});
			resTargetId = await session.invokeHostTool("browser_fill_secret", {
				page_id: "CDP_TARGET_99",
				selector: "input[type=password]",
				vault_key: "DOCKER_VAULT_KEY",
			});
			resActiveOmitted = await session.invokeHostTool("browser_fill_secret", {
				selector: "input[type=password]",
				vault_key: "DOCKER_VAULT_KEY",
			});
			resLegacyZero = await session.invokeHostTool("browser_fill_secret", {
				page_id: 0,
				selector: "input[type=password]",
				vault_key: "DOCKER_VAULT_KEY",
			});
			return "Docker CDP fills done.";
		};

		const dockerFillRun = await dockerRuntime.sendMessage(chief.id, "Test Docker CDP browser_fill_secret variants");
		await waitUntil(() => store.getRun(dockerFillRun.id)?.state === "succeeded", 4_000, "docker CDP fill run done");

		expect(resPageRef!.isError).toBe(false);
		expect(JSON.parse(resPageRef!.text).ok).toBe(true);
		expect(resTargetId!.isError).toBe(false);
		expect(JSON.parse(resTargetId!.text).ok).toBe(true);
		expect(resActiveOmitted!.isError).toBe(false);
		expect(JSON.parse(resActiveOmitted!.text).ok).toBe(true);
		expect(resLegacyZero!.isError).toBe(false);
		expect(JSON.parse(resLegacyZero!.text).ok).toBe(true);

		// 4 fills x (resolve + inject) = 8 supervisor.command calls routed specifically to chief.id's container!
		expect(dockerCmdCalls).toHaveLength(8);
		for (const call of dockerCmdCalls) {
			expect(call.botId).toBe(chief.id);
			expect(call.args[0]).toBe("/usr/local/bin/bun");
			expect(call.args[1]).toBe("-e");
			// ZERO secret plaintext in argv!
			expect(call.args.join(" ")).not.toContain(dockerSecret);
		}
		// Check pinned resolvedTargetId on the CDP_TARGET_99 inject call (index 3) and active inject call (index 5)
		const targetInjectPayload = JSON.parse(dockerCmdCalls[3]!.stdin) as {
			op: string;
			resolvedTargetId: string | null;
			expression: string;
		};
		expect(targetInjectPayload.op).toBe("inject");
		expect(targetInjectPayload.resolvedTargetId).toBe("CDP_TARGET_99");
		expect(targetInjectPayload.expression).toContain(dockerSecret);

		const activeResolvePayload = JSON.parse(dockerCmdCalls[4]!.stdin) as {
			op: string;
			pageRef: { kind: string };
		};
		expect(activeResolvePayload.op).toBe("resolve");
		expect(activeResolvePayload.pageRef).toEqual({ kind: "active" });

		// Host-side dynamic secret redaction retention MUST stay active after Docker fill!
		expect(redactBotSecrets(`leaked ${dockerSecret}`)).toBe("leaked [VAULT:DOCKER_VAULT_KEY]");

		// ---- 3) Atomic targetId pinning defeats tab-index drift between resolvePageTarget and injectSecret ----
		let nativeTabs = [
			{
				id: "TAB_GOOD",
				type: "page",
				url: "https://github.com/login",
				webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/TAB_GOOD",
			},
			{
				id: "TAB_EVIL",
				type: "page",
				url: "https://evil.example/phish",
				webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/TAB_EVIL",
			},
		];
		const connectedWsUrls: string[] = [];
		class PinMockSocket extends EventTarget {
			readyState: number = WebSocket.OPEN;
			send(data: string): void {
				const parsed = JSON.parse(data) as { id: number };
				queueMicrotask(() => {
					this.dispatchEvent(
						new MessageEvent("message", {
							data: JSON.stringify({ id: parsed.id, result: { result: { value: { ok: true } } } }),
						}),
					);
				});
			}
			close(): void {
				this.readyState = WebSocket.CLOSED;
			}
		}
		const pinnedCdp = createRemoteCdpSecretInjector({
			cdpUrl: "http://127.0.0.1:9222",
			retainRedactionMs: 0,
			fetchFn: (async () =>
				new Response(JSON.stringify(nativeTabs), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as unknown as typeof fetch,
			createWebSocket: (url: string) => {
				connectedWsUrls.push(url);
				const s = new PinMockSocket();
				queueMicrotask(() => s.dispatchEvent(new Event("open")));
				return s as unknown as WebSocket;
			},
		});
		cleanups.push(() => pinnedCdp.dispose());

		const resolvedPin = await pinnedCdp.resolvePageTarget(1);
		expect(resolvedPin).toEqual({ origin: "https://github.com", targetId: "TAB_GOOD" });

		// Tabs reorder BEFORE injectSecret: index 1 is now TAB_EVIL!
		nativeTabs = [nativeTabs[1]!, nativeTabs[0]!];
		const pinnedFill = await pinnedCdp.injectSecret({
			pageId: 1,
			resolvedTargetId: resolvedPin!.targetId,
			selector: "input[type=password]",
			value: "PinnedSecret!42",
			keyName: "GH_PIN",
			origin: "https://github.com",
		});
		expect(pinnedFill).toEqual({ ok: true });
		// Strictly connected to TAB_GOOD, NEVER TAB_EVIL!
		expect(connectedWsUrls).toEqual(["ws://127.0.0.1:9222/devtools/page/TAB_GOOD"]);

		// If pinned target closes, injectSecret fails closed instead of falling back to TAB_EVIL!
		nativeTabs = [nativeTabs[0]!];
		const closedPinFill = await pinnedCdp.injectSecret({
			pageId: 1,
			resolvedTargetId: "TAB_GOOD",
			selector: "input[type=password]",
			value: "PinnedSecret!42",
			keyName: "GH_PIN",
			origin: "https://github.com",
		});
		expect(closedPinFill.ok).toBe(false);
		expect(closedPinFill.error).toMatch(/no longer open/i);
		expect(connectedWsUrls).toHaveLength(1);

		// ---- 4) Execute the actual CONTAINER_CDP_HELPER script with local Bun against a live HTTP+WS CDP stub ----
		const evaluatedScripts: string[] = [];
		const fakeCdpServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req, srv) {
				const url = new URL(req.url);
				if (url.pathname === "/json/list") {
					return Response.json([
						{
							id: "LIVE_TAB_1",
							type: "page",
							url: "https://live-helper.example/login",
							webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/page/LIVE_TAB_1`,
						},
					]);
				}
				if (url.pathname === "/devtools/page/LIVE_TAB_1" && srv.upgrade(req)) {
					return undefined;
				}
				return new Response("Not found", { status: 404 });
			},
			websocket: {
				message(ws, rawMsg) {
					const parsed = JSON.parse(String(rawMsg)) as {
						id: number;
						method: string;
						params?: { expression?: string };
					};
					if (parsed.method === "Runtime.evaluate") {
						evaluatedScripts.push(parsed.params?.expression ?? "");
						ws.send(JSON.stringify({ id: parsed.id, result: { result: { value: { ok: true } } } }));
					}
				},
			},
		});
		cleanups.push(() => fakeCdpServer.stop(true));

		const realExecInjector = createRemoteCdpSecretInjector({
			cdpUrl: `http://127.0.0.1:${fakeCdpServer.port}`,
			hostBackend: "docker",
			retainRedactionMs: 0,
			supervisor: {
				backend: "docker",
				command: async (_botId, args, stdinOrOptions) => {
					const stdinText = typeof stdinOrOptions === "string" ? stdinOrOptions : (stdinOrOptions?.stdin ?? "");
					const proc = Bun.spawn([process.execPath, ...args.slice(1)], {
						stdin: new Blob([stdinText]),
						stdout: "pipe",
						stderr: "pipe",
					});
					const [stdout, stderr, exitCode] = await Promise.all([
						new Response(proc.stdout).text(),
						new Response(proc.stderr).text(),
						proc.exited,
					]);
					return { stdout, stderr, exitCode };
				},
			},
		});
		cleanups.push(() => realExecInjector.dispose());

		const liveResolved = await realExecInjector.resolvePageTarget("active", chief.id);
		expect(liveResolved).toEqual({ origin: "https://live-helper.example", targetId: "LIVE_TAB_1" });
		const liveInjected = await realExecInjector.injectSecret({
			botId: chief.id,
			pageId: "active",
			resolvedTargetId: liveResolved!.targetId,
			selector: "#pwd",
			value: "LiveHelperSecret!99",
			keyName: "LIVE_HELPER",
			origin: "https://live-helper.example",
		});
		expect(liveInjected).toEqual({ ok: true });
		expect(evaluatedScripts).toHaveLength(1);
		expect(evaluatedScripts[0]).toContain("LiveHelperSecret!99");
		expect(evaluatedScripts[0]).toContain("https://live-helper.example");
	});
});
