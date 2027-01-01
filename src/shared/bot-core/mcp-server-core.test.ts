import { describe, expect, it, vi } from "vitest";
import {
	type BotMcpGrant,
	type BotMcpIdempotencyRecord,
	BotMcpServerCore,
	type BotMcpStoreAdapter,
	hashMcpGrantToken,
} from "./mcp-server-core";

function createMemoryAdapter(
	grant: BotMcpGrant,
	options?: { getDailySpendUsd?: (grantId: string) => number; omitDailySpend?: boolean },
): {
	adapter: BotMcpStoreAdapter;
	idem: Map<string, BotMcpIdempotencyRecord>;
} {
	const idem = new Map<string, BotMcpIdempotencyRecord>();
	const keyOf = (g: string, t: string, r: string) => `${g}:${t}:${r}`;
	const adapter: BotMcpStoreAdapter = {
		findGrantByTokenHash: h => (h === grant.tokenHash ? grant : null),
		getGrantById: id => (id === grant.id ? grant : null),
		touchGrantUsed: (_id, now) => {
			grant.lastUsedAt = now;
		},
		getIdempotency: (g, t, r) => idem.get(keyOf(g, t, r)) ?? null,
		insertIdempotencyInFlight: rec => {
			const k = keyOf(rec.grantId, rec.toolName, rec.requestId);
			if (idem.has(k)) return false;
			idem.set(k, { ...rec });
			return true;
		},
		completeIdempotency: (g, t, r, json) => {
			const rec = idem.get(keyOf(g, t, r));
			if (rec) {
				rec.status = "completed";
				rec.resultJson = json;
			}
		},
		markIdempotencyUnknown: (g, t, r) => {
			const rec = idem.get(keyOf(g, t, r));
			if (rec) rec.status = "outcome_unknown";
		},
		...(!options?.omitDailySpend ? { getDailySpendUsd: options?.getDailySpendUsd ?? (() => 0) } : {}),
	};
	return { idem, adapter };
}

describe("BotMcpServerCore (M10 scoped grants, idempotency, rate limits & revocation)", () => {
	it("enforces initialize -> tools/list filtering, requestId replay/conflict, rate limits, and immediate revocation", async () => {
		const rawToken = "omp_mcp_secret_token_12345";
		const grant: BotMcpGrant = {
			id: "grant-1",
			name: "Orca Read+Chat",
			tokenHash: hashMcpGrantToken(rawToken),
			allowedActions: ["read_status", "chat"],
			allowedBotIds: ["bot-chief"],
			rateLimitPerHour: 3,
			maxConcurrent: 2,
			dailyBudgetUsd: 5,
			revokedAt: null,
			createdAt: 1000,
			lastUsedAt: null,
		};
		const { adapter } = createMemoryAdapter(grant);
		const askBotSpy = vi.fn().mockResolvedValue({ runId: "run-99", status: "queued" });
		const core = new BotMcpServerCore({
			store: adapter,
			handlers: {
				listBots: () => [{ id: "bot-chief", name: "Chief" }],
				askBot: askBotSpy,
				getRunStatus: ({ runId }) => ({ runId, state: "succeeded" }),
				searchBotMemory: () => [],
				readGroupSummary: () => [],
				listRoutines: () => [],
				triggerRoutine: async () => ({}),
			},
		});
		const auth = `Bearer ${rawToken}`;

		// 1) Reject unauthenticated calls
		const unauth = await core.handleRequest({
			authorizationHeader: null,
			body: { jsonrpc: "2.0", id: 1, method: "initialize" },
		});
		expect(unauth.status).toBe(401);

		// 2) Initialize & dynamic tools/list filtered strictly to allowedActions
		const init = await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 1, method: "initialize" },
		});
		expect(init.status).toBe(200);
		const list = await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
		});
		const listedNames = (list.body!.result as { tools: Array<{ name: string }> }).tools.map(t => t.name);
		expect(listedNames).toContain("list_bots");
		expect(listedNames).toContain("ask_bot");
		expect(listedNames).not.toContain("search_bot_memory");
		expect(listedNames).not.toContain("trigger_routine");

		// 3) ask_bot executes once, replays identical requestId without double-calling, and rejects tampered args!
		const call1 = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "ask_bot",
					arguments: { botId: "bot-chief", message: "Deploy status?", requestId: "req-1" },
				},
			},
		});
		expect((call1.body!.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("run-99");
		expect(askBotSpy).toHaveBeenCalledTimes(1);

		const replay = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "ask_bot",
					arguments: { botId: "bot-chief", message: "Deploy status?", requestId: "req-1" },
				},
			},
		});
		expect((replay.body!.result as { replayed?: boolean }).replayed).toBe(true);
		expect(askBotSpy).toHaveBeenCalledTimes(1);

		const conflict = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: {
					name: "ask_bot",
					arguments: { botId: "bot-chief", message: "DIFFERENT MESSAGE", requestId: "req-1" },
				},
			},
		});
		expect((conflict.body!.error as { message: string }).message).toContain("request_conflict");

		// 4) Disallowed botId rejected BEFORE consuming rate limit or poisoning idempotency
		const wrongBot = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 6,
				method: "tools/call",
				params: { name: "ask_bot", arguments: { botId: "bot-other", message: "Hi", requestId: "req-2" } },
			},
		});
		expect((wrongBot.body!.error as { message: string }).message).toContain("not authorized");

		// 5) Rate limit trips after 3 non-replayed valid calls (call1 + 2 list_bots = 3)
		await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_bots", arguments: {} } },
		});
		await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "list_bots", arguments: {} } },
		});
		const rateLimited = await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "list_bots", arguments: {} } },
		});
		expect((rateLimited.body!.error as { message: string }).message).toContain("Rate limit");

		// 6) Immediate revocation invalidates token with 403
		grant.revokedAt = Date.now();
		const revoked = await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 9, method: "tools/list" },
		});
		expect(revoked.status).toBe(403);
	});

	it("fails closed with -32002 when dailyBudgetUsd > 0 and getDailySpendUsd is missing", async () => {
		const rawToken = "omp_mcp_budget_failclosed_12345";
		const grant: BotMcpGrant = {
			id: "grant-budget-failclosed",
			name: "Budgeted Without Tracker",
			tokenHash: hashMcpGrantToken(rawToken),
			allowedActions: ["read_status"],
			allowedBotIds: ["*"],
			rateLimitPerHour: 10,
			maxConcurrent: 2,
			dailyBudgetUsd: 1.5,
			revokedAt: null,
			createdAt: 1000,
			lastUsedAt: null,
		};
		const { adapter } = createMemoryAdapter(grant, { omitDailySpend: true });
		const core = new BotMcpServerCore({
			store: adapter,
			handlers: {
				listBots: () => [],
				askBot: async () => ({}),
				getRunStatus: () => ({}),
				searchBotMemory: () => [],
				readGroupSummary: () => [],
				listRoutines: () => [],
				triggerRoutine: async () => ({}),
			},
		});

		const res = await core.handleRequest({
			authorizationHeader: `Bearer ${rawToken}`,
			body: {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "list_bots", arguments: {} },
			},
		});
		expect(res.status).toBe(200);
		const err = res.body!.error as { code: number; message: string };
		expect(err.code).toBe(-32002);
		expect(err.message).toMatch(/unavailable|budget/i);
	});

	it("enforces dailyBudgetUsd === 0 as a strict $0.00 cap (never silently unlimited) and returns HTTP 202 empty body for notifications/initialized", async () => {
		const rawToken = "omp_mcp_zero_budget_12345";
		const grant: BotMcpGrant = {
			id: "grant-zero-budget",
			name: "Zero Budget Cap",
			tokenHash: hashMcpGrantToken(rawToken),
			allowedActions: ["read_status"],
			allowedBotIds: ["*"],
			rateLimitPerHour: 10,
			maxConcurrent: 2,
			dailyBudgetUsd: 0,
			revokedAt: null,
			createdAt: 1000,
			lastUsedAt: null,
		};
		const listBotsSpy = vi.fn().mockReturnValue([]);
		const { adapter } = createMemoryAdapter(grant, { getDailySpendUsd: () => 0 });
		const core = new BotMcpServerCore({
			store: adapter,
			handlers: {
				listBots: listBotsSpy,
				askBot: async () => ({}),
				getRunStatus: () => ({}),
				searchBotMemory: () => [],
				readGroupSummary: () => [],
				listRoutines: () => [],
				triggerRoutine: async () => ({}),
			},
		});
		const auth = `Bearer ${rawToken}`;

		// JSON-RPC notification `notifications/initialized` without `id` -> HTTP 202 with null body
		const notifRes = await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", method: "notifications/initialized" },
		});
		expect(notifRes).toEqual({ status: 202, body: null });

		// `ping` with `id` still returns HTTP 200 JSON-RPC result `{}`
		const pingRes = await core.handleRequest({
			authorizationHeader: auth,
			body: { jsonrpc: "2.0", id: 99, method: "ping" },
		});
		expect(pingRes.status).toBe(200);
		expect(pingRes.body).toEqual({ jsonrpc: "2.0", id: 99, result: {} });

		// dailyBudgetUsd: 0 blocks tools/call immediately with -32002 even at $0.00 spend!
		const blockedRes = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "list_bots", arguments: {} },
			},
		});
		expect(blockedRes.status).toBe(200);
		const err = blockedRes.body!.error as { code: number; message: string };
		expect(err.code).toBe(-32002);
		expect(err.message).toContain("$0.00");
		expect(listBotsSpy).not.toHaveBeenCalled();

		// Only dailyBudgetUsd: null is unlimited
		grant.dailyBudgetUsd = null;
		const allowedRes = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "list_bots", arguments: {} },
			},
		});
		expect(allowedRes.status).toBe(200);
		expect(allowedRes.body!.error).toBeUndefined();
		expect(listBotsSpy).toHaveBeenCalledTimes(1);
	});

	it("marks idempotency outcome_unknown when a grant is revoked during mutating tool execution", async () => {
		const rawToken = "omp_mcp_midflight_revoke_12345";
		const grant: BotMcpGrant = {
			id: "grant-midflight",
			name: "Mid-flight Revoke",
			tokenHash: hashMcpGrantToken(rawToken),
			allowedActions: ["chat"],
			allowedBotIds: ["bot-chief"],
			rateLimitPerHour: 10,
			maxConcurrent: 2,
			dailyBudgetUsd: null,
			revokedAt: null,
			createdAt: 1000,
			lastUsedAt: null,
		};
		const { adapter, idem } = createMemoryAdapter(grant);
		const core = new BotMcpServerCore({
			store: adapter,
			handlers: {
				listBots: () => [],
				askBot: async () => {
					// Simulate administrator revoking the grant while the tool call is executing
					grant.revokedAt = Date.now();
					return { runId: "run-mid-revoked" };
				},
				getRunStatus: () => ({}),
				searchBotMemory: () => [],
				readGroupSummary: () => [],
				listRoutines: () => [],
				triggerRoutine: async () => ({}),
			},
		});

		const res = await core.handleRequest({
			authorizationHeader: `Bearer ${rawToken}`,
			body: {
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: {
					name: "ask_bot",
					arguments: { botId: "bot-chief", message: "Run job", requestId: "req-mid-revoke" },
				},
			},
		});
		expect(res.status).toBe(200);
		const err = res.body!.error as { code: number; message: string };
		expect(err.code).toBe(-32003);
		expect(err.message).toMatch(/revoked during execution/i);
		expect(idem.get(`${grant.id}:ask_bot:req-mid-revoke`)?.status).toBe("outcome_unknown");
	});

	it("returns completed idempotency replays even when rate limit & daily budget are exhausted, and rejects invalid/unauthorized args before reserving idempotency or rate quota (P1-41)", async () => {
		const rawToken = "omp_mcp_p1_41_token_12345";
		let dailySpend = 0;
		const grant: BotMcpGrant = {
			id: "grant-p1-41",
			name: "P1-41 Guard",
			tokenHash: hashMcpGrantToken(rawToken),
			allowedActions: ["chat", "read_status"],
			allowedBotIds: ["bot-chief"],
			rateLimitPerHour: 1,
			maxConcurrent: 1,
			dailyBudgetUsd: 1.0,
			revokedAt: null,
			createdAt: 1000,
			lastUsedAt: null,
		};
		const { adapter, idem } = createMemoryAdapter(grant, { getDailySpendUsd: () => dailySpend });
		const askBotSpy = vi.fn().mockResolvedValue({ runId: "run-ok-1" });
		const core = new BotMcpServerCore({
			store: adapter,
			handlers: {
				listBots: () => [{ id: "bot-chief" }],
				askBot: askBotSpy,
				getRunStatus: () => ({}),
				searchBotMemory: () => [],
				readGroupSummary: () => [],
				listRoutines: () => [],
				triggerRoutine: async () => ({}),
			},
		});
		const auth = `Bearer ${rawToken}`;

		// 1) Invalid args & disallowed botId MUST NOT poison requestId or consume rate limit.
		const missingMsg = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "ask_bot", arguments: { botId: "bot-chief", message: "", requestId: "req-clean" } },
			},
		});
		expect((missingMsg.body!.error as { code: number }).code).toBe(-32602);
		expect(idem.has(`${grant.id}:ask_bot:req-clean`)).toBe(false);

		const badScope = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "ask_bot", arguments: { botId: "bot-forbidden", message: "hi", requestId: "req-clean" } },
			},
		});
		expect((badScope.body!.error as { code: number }).code).toBe(-32003);
		expect(idem.has(`${grant.id}:ask_bot:req-clean`)).toBe(false);

		// 2) Valid request with the same requestId succeeds cleanly (rate limit slot was NOT burned above).
		const okRes = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "ask_bot", arguments: { botId: "bot-chief", message: "Status?", requestId: "req-clean" } },
			},
		});
		expect((okRes.body!.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("run-ok-1");
		expect(askBotSpy).toHaveBeenCalledTimes(1);

		// 3) Exhaust BOTH rate limit (already 1/1) AND daily budget ($2 >= $1):
		// a new request is rejected, while replaying the completed req-clean STILL succeeds!
		dailySpend = 2.0;
		const freshBlocked = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "ask_bot", arguments: { botId: "bot-chief", message: "New?", requestId: "req-new" } },
			},
		});
		expect((freshBlocked.body!.error as { code: number }).code).toBe(-32029);

		const replayAfterExhausted = await core.handleRequest({
			authorizationHeader: auth,
			body: {
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: { name: "ask_bot", arguments: { botId: "bot-chief", message: "Status?", requestId: "req-clean" } },
			},
		});
		expect((replayAfterExhausted.body!.result as { replayed?: boolean }).replayed).toBe(true);
		expect((replayAfterExhausted.body!.result as { content: Array<{ text: string }> }).content[0]?.text).toContain(
			"run-ok-1",
		);
		expect(askBotSpy).toHaveBeenCalledTimes(1);
	});
});
