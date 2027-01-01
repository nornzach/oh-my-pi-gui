import { createHash } from "node:crypto";

export type BotMcpAllowedAction =
	"read_status" | "chat" | "delegate" | "memory_read" | "routines_read" | "routines_trigger" | "files_read";

export interface BotMcpGrant {
	id: string;
	name: string;
	tokenHash: string;
	allowedActions: BotMcpAllowedAction[];
	/** Whitelist of bot IDs or `["*"]` for all non-quarantined bots. */
	allowedBotIds: string[];
	rateLimitPerHour: number;
	maxConcurrent: number;
	dailyBudgetUsd: number | null;
	revokedAt: number | null;
	createdAt: number;
	lastUsedAt: number | null;
}

export type BotMcpIdempotencyStatus = "in_flight" | "completed" | "outcome_unknown";

export interface BotMcpIdempotencyRecord {
	grantId: string;
	toolName: string;
	requestId: string;
	argsHash: string;
	status: BotMcpIdempotencyStatus;
	resultJson: string | null;
	createdAt: number;
}

export interface BotMcpStoreAdapter {
	findGrantByTokenHash(tokenHash: string): BotMcpGrant | null;
	getGrantById(grantId: string): BotMcpGrant | null;
	touchGrantUsed(grantId: string, now: number): void;
	getIdempotency(grantId: string, toolName: string, requestId: string): BotMcpIdempotencyRecord | null;
	insertIdempotencyInFlight(record: BotMcpIdempotencyRecord): boolean;
	completeIdempotency(grantId: string, toolName: string, requestId: string, resultJson: string): void;
	markIdempotencyUnknown(grantId: string, toolName: string, requestId: string): void;
	getDailySpendUsd?(grantId: string): number;
}

export interface BotMcpHandlers {
	listBots(allowedBotIds: readonly string[]): Promise<unknown> | unknown;
	askBot(params: {
		botId: string;
		message: string;
		requestId: string;
		grantId: string;
		allowedBotIds: readonly string[];
	}): Promise<unknown>;
	getRunStatus(params: { runId: string; allowedBotIds: readonly string[] }): Promise<unknown> | unknown;
	searchBotMemory(params: {
		query: string;
		botId?: string;
		allowedBotIds: readonly string[];
		limit?: number;
	}): Promise<unknown> | unknown;
	readGroupSummary(params: {
		groupId?: string;
		limit?: number;
		allowedBotIds: readonly string[];
	}): Promise<unknown> | unknown;
	listRoutines(params: { botId?: string; allowedBotIds: readonly string[] }): Promise<unknown> | unknown;
	triggerRoutine(params: {
		routineId: string;
		requestId: string;
		grantId: string;
		allowedBotIds: readonly string[];
	}): Promise<unknown>;
}

export interface McpHttpResponse {
	status: number;
	body: Record<string, unknown> | null;
}

export function hashMcpGrantToken(rawToken: string): string {
	return createHash("sha256").update(rawToken).digest("hex");
}

function stableArgsHash(args: Record<string, unknown>): string {
	const clean: Record<string, unknown> = {};
	for (const key of Object.keys(args).sort()) {
		if (key === "requestId" || key === "request_id") continue;
		clean[key] = args[key];
	}
	return createHash("sha256").update(JSON.stringify(clean)).digest("hex");
}

function isBotAllowed(grant: BotMcpGrant, botId: string): boolean {
	return grant.allowedBotIds.includes("*") || grant.allowedBotIds.includes(botId);
}

interface McpToolMeta {
	name: string;
	action: BotMcpAllowedAction;
	mutating: boolean;
	description: string;
	inputSchema: Record<string, unknown>;
}

const MCP_TOOL_CATALOG: readonly McpToolMeta[] = [
	{
		name: "list_bots",
		action: "read_status",
		mutating: false,
		description: "List bots accessible under this MCP grant.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "ask_bot",
		action: "chat",
		mutating: true,
		description:
			"Send an idempotent message to an allowed bot (high-risk writes still pause for human approval in GUI/channels).",
		inputSchema: {
			type: "object",
			properties: {
				botId: { type: "string", description: "Target bot ID." },
				message: { type: "string", description: "Message to deliver to the bot." },
				requestId: { type: "string", description: "Required client-generated idempotency key." },
			},
			required: ["botId", "message", "requestId"],
		},
	},
	{
		name: "get_run_status",
		action: "read_status",
		mutating: false,
		description: "Inspect status, usage, and completion state of a bot run.",
		inputSchema: {
			type: "object",
			properties: { runId: { type: "string" } },
			required: ["runId"],
		},
	},
	{
		name: "search_bot_memory",
		action: "memory_read",
		mutating: false,
		description: "Read-only search over long-term bot and team memory.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string" },
				botId: { type: "string" },
				limit: { type: "number" },
			},
			required: ["query"],
		},
	},
	{
		name: "read_group_summary",
		action: "read_status",
		mutating: false,
		description: "Read recent collaboration group sessions and summaries.",
		inputSchema: {
			type: "object",
			properties: {
				groupId: { type: "string" },
				limit: { type: "number" },
			},
		},
	},
	{
		name: "list_routines",
		action: "routines_read",
		mutating: false,
		description: "List scheduled routines belonging to allowed bots.",
		inputSchema: {
			type: "object",
			properties: { botId: { type: "string" } },
		},
	},
	{
		name: "trigger_routine",
		action: "routines_trigger",
		mutating: true,
		description: "Trigger an existing routine once with idempotency protection.",
		inputSchema: {
			type: "object",
			properties: {
				routineId: { type: "string" },
				requestId: { type: "string" },
			},
			required: ["routineId", "requestId"],
		},
	},
];

function jsonRpcError(id: unknown, code: number, message: string, data?: unknown): McpHttpResponse {
	return {
		status: 200,
		body: {
			jsonrpc: "2.0",
			id: id ?? null,
			error: {
				code,
				message,
				...(data !== undefined ? { data } : {}),
			},
		},
	};
}

function jsonRpcResult(id: unknown, result: unknown): McpHttpResponse {
	return {
		status: 200,
		body: {
			jsonrpc: "2.0",
			id: id ?? null,
			result,
		},
	};
}

/**
 * Protocol-agnostic Streamable HTTP MCP Server engine for `omp-bot` (M10).
 * Enforces SHA-256 Bearer grants, per-action & per-bot whitelists, sliding-window rate limits,
 * concurrency caps, daily budget caps, double-checked revocation, and persistent requestId idempotency.
 */
export class BotMcpServerCore {
	readonly #store: BotMcpStoreAdapter;
	readonly #handlers: BotMcpHandlers;
	readonly #serverName: string;
	readonly #serverVersion: string;
	readonly #rateBuckets = new Map<string, number[]>();
	readonly #inFlightByGrant = new Map<string, number>();

	constructor(options: {
		store: BotMcpStoreAdapter;
		handlers: BotMcpHandlers;
		serverName?: string;
		serverVersion?: string;
	}) {
		this.#store = options.store;
		this.#handlers = options.handlers;
		this.#serverName = options.serverName ?? "omp-bot";
		this.#serverVersion = options.serverVersion ?? "1.0.0";
	}

	async handleRequest(params: {
		authorizationHeader: string | null | undefined;
		body: unknown;
		now?: number;
	}): Promise<McpHttpResponse> {
		const now = params.now ?? Date.now();
		const auth = params.authorizationHeader?.trim() ?? "";
		if (!auth.toLowerCase().startsWith("bearer ")) {
			return { status: 401, body: { error: "Missing Bearer MCP grant token." } };
		}
		const rawToken = auth.slice(7).trim();
		if (!rawToken) {
			return { status: 401, body: { error: "Empty Bearer MCP grant token." } };
		}
		const tokenHash = hashMcpGrantToken(rawToken);
		const grant = this.#store.findGrantByTokenHash(tokenHash);
		if (!grant || grant.revokedAt !== null) {
			return { status: 403, body: { error: "Invalid or revoked MCP grant." } };
		}

		if (!params.body || typeof params.body !== "object" || Array.isArray(params.body)) {
			return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
		}
		const req = params.body as Record<string, unknown>;
		const id = req.id ?? null;
		const method = typeof req.method === "string" ? req.method : "";
		const reqParams =
			req.params && typeof req.params === "object" && !Array.isArray(req.params)
				? (req.params as Record<string, unknown>)
				: {};

		this.#store.touchGrantUsed(grant.id, now);

		if (method === "initialize") {
			return jsonRpcResult(id, {
				protocolVersion: "2025-03-26",
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: this.#serverName, version: this.#serverVersion },
			});
		}

		if (method === "notifications/initialized") {
			// MCP Streamable HTTP 2025-03-26: JSON-RPC notifications (no `id`) return HTTP 202 Accepted with empty body.
			if (!Object.hasOwn(req, "id") || req.id === undefined) {
				return { status: 202, body: null };
			}
			return jsonRpcResult(id, {});
		}

		if (method === "ping") {
			return jsonRpcResult(id, {});
		}

		if (method === "tools/list") {
			const tools = MCP_TOOL_CATALOG.filter(tool => grant.allowedActions.includes(tool.action)).map(tool => ({
				name: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema,
			}));
			return jsonRpcResult(id, { tools });
		}

		if (method !== "tools/call") {
			return jsonRpcError(id, -32601, `Method not found: ${method}`);
		}

		const toolName = typeof reqParams.name === "string" ? reqParams.name.trim() : "";
		const args =
			reqParams.arguments && typeof reqParams.arguments === "object" && !Array.isArray(reqParams.arguments)
				? (reqParams.arguments as Record<string, unknown>)
				: {};

		const toolMeta = MCP_TOOL_CATALOG.find(item => item.name === toolName);
		if (!toolMeta) {
			return jsonRpcError(id, -32602, `Unknown or forbidden tool: ${toolName}`);
		}
		if (!grant.allowedActions.includes(toolMeta.action)) {
			return jsonRpcError(id, -32003, `Grant does not permit action "${toolMeta.action}".`);
		}

		// Persistent idempotency replay check BEFORE rate-limit/budget/concurrency checks
		// so completed replays always succeed even when limits are currently saturated.
		let requestId: string | null = null;
		let argsHash: string | null = null;
		if (toolMeta.mutating) {
			const rawReqId = typeof args.requestId === "string" ? args.requestId.trim() : "";
			if (!rawReqId) {
				return jsonRpcError(id, -32602, `Mutating tool "${toolName}" requires a non-empty requestId.`);
			}
			requestId = rawReqId.slice(0, 128);
			argsHash = stableArgsHash(args);
			const existing = this.#store.getIdempotency(grant.id, toolName, requestId);
			if (existing) {
				if (existing.argsHash !== argsHash) {
					return jsonRpcError(
						id,
						-32009,
						"request_conflict: requestId was already used with different arguments.",
					);
				}
				if (existing.status === "completed" && existing.resultJson !== null) {
					return jsonRpcResult(id, {
						content: [{ type: "text", text: existing.resultJson }],
						replayed: true,
					});
				}
				if (existing.status === "in_flight") {
					return jsonRpcError(id, -32009, "Request with this requestId is already in flight.");
				}
				return jsonRpcError(
					id,
					-32010,
					"outcome_unknown: prior execution was interrupted; issue a new requestId after verifying state.",
				);
			}
		}

		// Validate tool arguments & bot scope BEFORE consuming rate limit, budget, or idempotency slots.
		const validationError = this.#validateToolArgs(grant, toolName, args);
		if (validationError) {
			return jsonRpcError(id, validationError.code, validationError.message);
		}

		// Pre-execution revocation double-check BEFORE reserving idempotency or rate quota.
		const freshBefore = this.#store.getGrantById(grant.id);
		if (!freshBefore || freshBefore.revokedAt !== null) {
			return jsonRpcError(id, -32003, "MCP grant was revoked.");
		}

		// Sliding-window hourly rate limit check
		const hourAgo = now - 60 * 60_000;
		const bucket = (this.#rateBuckets.get(grant.id) ?? []).filter(ts => ts > hourAgo);
		if (bucket.length >= Math.max(1, grant.rateLimitPerHour)) {
			this.#rateBuckets.set(grant.id, bucket);
			return jsonRpcError(id, -32029, "Rate limit exceeded for this MCP grant.");
		}

		// Daily budget guard (fail-closed when a budget cap is configured without spend tracking;
		// dailyBudgetUsd === 0 is a strict $0.00 cap — ONLY null means unlimited!)
		if (grant.dailyBudgetUsd !== null && grant.dailyBudgetUsd !== undefined) {
			if (!Number.isFinite(grant.dailyBudgetUsd) || grant.dailyBudgetUsd < 0) {
				return jsonRpcError(id, -32002, "Invalid daily budget limit configured for this MCP grant.");
			}
			if (!this.#store.getDailySpendUsd) {
				return jsonRpcError(
					id,
					-32002,
					"Daily budget enforcement is unavailable on this host; refusing budget-capped grant request.",
				);
			}
			const spent = this.#store.getDailySpendUsd(grant.id);
			if (spent >= grant.dailyBudgetUsd) {
				return jsonRpcError(id, -32002, `Daily budget limit ($${grant.dailyBudgetUsd.toFixed(2)}) reached.`);
			}
		}

		// Concurrency guard
		const curInFlight = this.#inFlightByGrant.get(grant.id) ?? 0;
		if (curInFlight >= Math.max(1, grant.maxConcurrent)) {
			return jsonRpcError(id, -32029, "Max concurrent requests exceeded for this MCP grant.");
		}

		if (toolMeta.mutating && requestId && argsHash) {
			const inserted = this.#store.insertIdempotencyInFlight({
				grantId: grant.id,
				toolName,
				requestId,
				argsHash,
				status: "in_flight",
				resultJson: null,
				createdAt: now,
			});
			if (!inserted) {
				return jsonRpcError(id, -32009, "Concurrent duplicate requestId rejected.");
			}
		}

		bucket.push(now);
		this.#rateBuckets.set(grant.id, bucket);
		this.#inFlightByGrant.set(grant.id, curInFlight + 1);
		try {
			const payload = await this.#dispatchTool(grant, toolName, args, requestId);

			// Post-execution revocation double-check
			const freshAfter = this.#store.getGrantById(grant.id);
			if (!freshAfter || freshAfter.revokedAt !== null) {
				if (requestId) this.#store.markIdempotencyUnknown(grant.id, toolName, requestId);
				return jsonRpcError(id, -32003, "MCP grant was revoked during execution.");
			}

			const serialized = JSON.stringify(payload);
			if (requestId) {
				this.#store.completeIdempotency(grant.id, toolName, requestId, serialized);
			}
			return jsonRpcResult(id, {
				content: [{ type: "text", text: serialized }],
			});
		} catch (err) {
			if (requestId) {
				this.#store.markIdempotencyUnknown(grant.id, toolName, requestId);
			}
			return jsonRpcError(id, -32000, err instanceof Error ? err.message : String(err));
		} finally {
			const remaining = (this.#inFlightByGrant.get(grant.id) ?? 1) - 1;
			if (remaining <= 0) this.#inFlightByGrant.delete(grant.id);
			else this.#inFlightByGrant.set(grant.id, remaining);
		}
	}

	#validateToolArgs(
		grant: BotMcpGrant,
		toolName: string,
		args: Record<string, unknown>,
	): { code: number; message: string } | null {
		switch (toolName) {
			case "list_bots":
			case "read_group_summary":
				return null;
			case "ask_bot": {
				const botId = typeof args.botId === "string" ? args.botId.trim() : "";
				const message = typeof args.message === "string" ? args.message.trim() : "";
				if (!botId || !message) {
					return { code: -32602, message: "botId and message are required." };
				}
				if (!isBotAllowed(grant, botId)) {
					return { code: -32003, message: `Grant is not authorized to access bot "${botId}".` };
				}
				return null;
			}
			case "get_run_status": {
				const runId = typeof args.runId === "string" ? args.runId.trim() : "";
				if (!runId) return { code: -32602, message: "runId is required." };
				return null;
			}
			case "search_bot_memory": {
				const query = typeof args.query === "string" ? args.query.trim() : "";
				if (!query) return { code: -32602, message: "query is required." };
				const botId = typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;
				if (botId && !isBotAllowed(grant, botId)) {
					return { code: -32003, message: `Grant is not authorized to read memory for bot "${botId}".` };
				}
				return null;
			}
			case "list_routines": {
				const botId = typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;
				if (botId && !isBotAllowed(grant, botId)) {
					return { code: -32003, message: `Grant is not authorized to list routines for bot "${botId}".` };
				}
				return null;
			}
			case "trigger_routine": {
				const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
				if (!routineId) return { code: -32602, message: "routineId is required." };
				return null;
			}
			default:
				return { code: -32602, message: `Unsupported tool "${toolName}".` };
		}
	}

	async #dispatchTool(
		grant: BotMcpGrant,
		toolName: string,
		args: Record<string, unknown>,
		requestId: string | null,
	): Promise<unknown> {
		switch (toolName) {
			case "list_bots":
				return await this.#handlers.listBots(grant.allowedBotIds);
			case "ask_bot": {
				const botId = typeof args.botId === "string" ? args.botId.trim() : "";
				const message = typeof args.message === "string" ? args.message.trim() : "";
				if (!botId || !message) throw new Error("botId and message are required.");
				if (!isBotAllowed(grant, botId)) {
					throw new Error(`Grant is not authorized to access bot "${botId}".`);
				}
				return await this.#handlers.askBot({
					botId,
					message,
					requestId: requestId!,
					grantId: grant.id,
					allowedBotIds: grant.allowedBotIds,
				});
			}
			case "get_run_status": {
				const runId = typeof args.runId === "string" ? args.runId.trim() : "";
				if (!runId) throw new Error("runId is required.");
				return await this.#handlers.getRunStatus({ runId, allowedBotIds: grant.allowedBotIds });
			}
			case "search_bot_memory": {
				const query = typeof args.query === "string" ? args.query.trim() : "";
				if (!query) throw new Error("query is required.");
				const botId = typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;
				if (botId && !isBotAllowed(grant, botId)) {
					throw new Error(`Grant is not authorized to read memory for bot "${botId}".`);
				}
				const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
				return await this.#handlers.searchBotMemory({
					query,
					botId,
					allowedBotIds: grant.allowedBotIds,
					limit,
				});
			}
			case "read_group_summary": {
				const groupId = typeof args.groupId === "string" && args.groupId.trim() ? args.groupId.trim() : undefined;
				const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
				return await this.#handlers.readGroupSummary({ groupId, limit, allowedBotIds: grant.allowedBotIds });
			}
			case "list_routines": {
				const botId = typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined;
				if (botId && !isBotAllowed(grant, botId)) {
					throw new Error(`Grant is not authorized to list routines for bot "${botId}".`);
				}
				return await this.#handlers.listRoutines({ botId, allowedBotIds: grant.allowedBotIds });
			}
			case "trigger_routine": {
				const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
				if (!routineId) throw new Error("routineId is required.");
				return await this.#handlers.triggerRoutine({
					routineId,
					requestId: requestId!,
					grantId: grant.id,
					allowedBotIds: grant.allowedBotIds,
				});
			}
			default:
				throw new Error(`Unsupported tool "${toolName}".`);
		}
	}
}
