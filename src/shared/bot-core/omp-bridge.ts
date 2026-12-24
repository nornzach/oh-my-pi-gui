import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	BotConnectorActionInput,
	BotConnectorActionKind,
	BotConnectorActionResult,
	BotConnectorItem,
	BotConnectorSnapshot,
} from "../bot-protocol";
import type { ConversationSearchResponse, SessionInfo } from "../ipc-types";
import { pluginLogoOwner } from "../plugin-source";
import type {
	RpcCommand,
	RpcMarketplaceInfo,
	RpcMarketplacePluginInfo,
	RpcMarketplacesResult,
	RpcMcpServerInfo,
	RpcMcpServerInput,
	RpcMcpServersResult,
	RpcMemoryEdit,
	RpcPluginInfo,
	RpcPluginsResult,
	RpcResponse,
} from "../rpc-types";

/** Core official plugin catalogs seeded automatically on first search when no catalogs exist yet. */
const AUTO_SEED_CATALOGS: readonly { source: string; name: string }[] = [
	{ source: "anthropics/claude-plugins-official", name: "claude-plugins-official" },
	{ source: "anthropics/knowledge-work-plugins", name: "knowledge-work-plugins" },
	{ source: "anthropics/skills", name: "anthropic-agent-skills" },
];

const STATS_ENDPOINTS: Record<string, string> = {
	overview: "/api/stats/overview",
	costs: "/api/stats/costs",
	models: "/api/stats/models",
	providers: "/api/stats/providers",
	tools: "/api/stats/tools",
	recent: "/api/stats/recent",
};

const MAX_SESSION_READ_BYTES = 512 * 1024;
const DEFAULT_SESSION_TURNS = 24;
const MAX_SESSION_TURNS = 60;
const MAX_TURN_CHARS = 1500;

const MCP_ONLY_ACTIONS = new Set<string>([
	"connect",
	"disconnect",
	"reconnect",
	"reauth",
	"test",
	"add_mcp",
	"remove_mcp",
]);

const MUTATING_CONNECTOR_ACTIONS = new Set<BotConnectorActionKind>([
	"install",
	"uninstall",
	"upgrade",
	"enable",
	"disable",
	"connect",
	"disconnect",
	"reconnect",
	"reauth",
	"test",
	"add_mcp",
	"remove_mcp",
]);

export interface OmpBridgeDeps {
	runRpc: (command: RpcCommand, timeoutMs?: number) => Promise<RpcResponse>;
	reloadAllSidecars?: () => Promise<void>;
	fetchStats?: (endpoint: string, params?: Record<string, string>) => Promise<unknown>;
	listSessions?: (scope?: "local" | "global") => Promise<SessionInfo[]>;
	searchConversations?: (query: string, cwd?: string | null) => Promise<ConversationSearchResponse>;
	searchSessionContent?: (query: string, paths: string[]) => Promise<string[]>;
	sessionsDir?: string;
	seededCatalogsState?: { done: boolean };
}

interface MarketplaceActionData {
	ok?: boolean;
	error?: string;
	plugins?: RpcMarketplacePluginInfo[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringMap(value: unknown): Record<string, string> | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (typeof v === "string") out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalize raw `omp_plugins` host-tool arguments into a typed `BotConnectorActionInput`.
 * Shared by both `local-bot` and `bot-host` so remote `add_mcp` and inferred MCP actions behave identically.
 */
export function normalizePluginToolActionInput(args: Record<string, unknown>): BotConnectorActionInput | null {
	const rawAction = typeof args.action === "string" ? args.action.trim() : "";
	if (!MUTATING_CONNECTOR_ACTIONS.has(rawAction as BotConnectorActionKind)) return null;
	const action = rawAction as BotConnectorActionKind;
	const id = typeof args.id === "string" ? args.id.trim() : "";
	if (!id) return null;

	const rawUrl = typeof args.url === "string" ? args.url.trim() : undefined;
	const rawCommand = typeof args.command === "string" ? args.command.trim() : undefined;
	const rawTransport =
		args.transport === "http" || args.transport === "sse" || args.transport === "stdio" ? args.transport : undefined;
	const rawArgs = Array.isArray(args.args)
		? args.args.filter((item): item is string => typeof item === "string")
		: undefined;
	const rawHeaders = stringMap(args.headers);
	const rawEnv = stringMap(args.env);
	const nestedMcp = asRecord(args.mcpConfig ?? args.mcp_config);

	const explicitType = args.item_type === "plugin" || args.item_type === "mcp" ? args.item_type : undefined;
	const inferredType: "plugin" | "mcp" =
		explicitType ??
		(MCP_ONLY_ACTIONS.has(action) || rawUrl || rawCommand || rawTransport || nestedMcp ? "mcp" : "plugin");

	const scope = args.scope === "project" || args.scope === "user" ? args.scope : undefined;
	const marketplace =
		typeof args.marketplace === "string" && args.marketplace.trim() ? args.marketplace.trim() : undefined;

	let mcpConfig: BotConnectorActionInput["mcpConfig"];
	if (action === "add_mcp") {
		const nestedType =
			nestedMcp?.type === "http" || nestedMcp?.type === "sse" || nestedMcp?.type === "stdio"
				? nestedMcp.type
				: nestedMcp?.transport === "http" || nestedMcp?.transport === "sse" || nestedMcp?.transport === "stdio"
					? nestedMcp.transport
					: undefined;
		const url = rawUrl || (typeof nestedMcp?.url === "string" ? nestedMcp.url.trim() : undefined);
		const command = rawCommand || (typeof nestedMcp?.command === "string" ? nestedMcp.command.trim() : undefined);
		const transport = rawTransport ?? nestedType ?? (url ? "http" : "stdio");
		const cmdArgs =
			rawArgs ??
			(Array.isArray(nestedMcp?.args)
				? nestedMcp.args.filter((item): item is string => typeof item === "string")
				: undefined);
		const headers = rawHeaders ?? stringMap(nestedMcp?.headers);
		const env = rawEnv ?? stringMap(nestedMcp?.env);
		mcpConfig = {
			type: transport,
			...(url ? { url } : {}),
			...(command ? { command } : {}),
			...(cmdArgs && cmdArgs.length > 0 ? { args: cmdArgs } : {}),
			...(headers ? { headers } : {}),
			...(env ? { env } : {}),
		};
	}

	return {
		itemType: inferredType,
		action,
		id,
		...(marketplace ? { marketplace } : {}),
		...(scope ? { scope } : {}),
		...(mcpConfig ? { mcpConfig } : {}),
	};
}

function mcpToConnectorItem(server: RpcMcpServerInfo): BotConnectorItem {
	const transport: BotConnectorItem["transport"] =
		server.transport === "http" || server.transport === "sse" || server.transport === "stdio"
			? server.transport
			: "stdio";
	return {
		itemType: "mcp",
		id: server.name,
		name: server.name,
		description: server.lastError
			? `${transport.toUpperCase()} · ${server.lastError}`
			: server.url || server.command || `${transport.toUpperCase()} MCP`,
		enabled: server.enabled,
		installed: true,
		status: server.status,
		authState: server.authState ?? (server.authed ? "authorized" : "none"),
		transport,
		target: server.url || server.command,
		toolCount: server.toolCount,
		scope: server.scope,
	};
}

function scoreConnectorMatch(item: BotConnectorItem, terms: string[]): number {
	if (terms.length === 0) return 1;
	const name = item.name.toLowerCase();
	const id = item.id.toLowerCase();
	const haystack = [
		name,
		id,
		item.description ?? "",
		item.category ?? "",
		item.marketplace ?? "",
		item.target ?? "",
		item.transport ?? "",
	]
		.join(" ")
		.toLowerCase();

	let score = 0;
	for (const term of terms) {
		if (!haystack.includes(term)) return 0;
		if (name === term || id === term) score += 100;
		else if (name.startsWith(term) || id.startsWith(term)) score += 60;
		else if (name.includes(term) || id.includes(term)) score += 35;
		else score += 12;
	}
	if (item.itemType === "mcp" && item.status === "connected") score += 15;
	if (item.installed) score += 10;
	return score;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const rec = asRecord(block);
		if (!rec) continue;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		} else if (
			rec.type === "thinking" &&
			rec.narration === true &&
			typeof rec.thinking === "string" &&
			rec.thinking.trim()
		) {
			parts.push(rec.thinking.trim());
		}
	}
	return parts.join("\n").trim();
}

export class OmpEcosystemBridge {
	readonly #deps: OmpBridgeDeps;
	#seededCatalogs = false;

	constructor(deps: OmpBridgeDeps) {
		this.#deps = deps;
	}

	async searchConnectors(
		query = "",
		options?: { refresh?: boolean; limit?: number; seedIfEmpty?: boolean },
	): Promise<BotConnectorSnapshot> {
		const trimmedQuery = query.trim();
		const [mcpRes, pluginsRes, marketsRes] = await Promise.all([
			this.#deps.runRpc({ type: "get_mcp_servers" }, 20_000).catch(() => null),
			this.#deps.runRpc({ type: "get_plugins" }, 20_000).catch(() => null),
			this.#deps.runRpc({ type: "get_marketplaces" }, 20_000).catch(() => null),
		]);

		const mcpServers = ((mcpRes?.success ? (mcpRes.data as RpcMcpServersResult | undefined)?.servers : undefined) ??
			[]) as RpcMcpServerInfo[];
		const installedPlugins = ((pluginsRes?.success
			? (pluginsRes.data as RpcPluginsResult | undefined)?.plugins
			: undefined) ?? []) as RpcPluginInfo[];
		let marketplaces = ((marketsRes?.success
			? (marketsRes.data as RpcMarketplacesResult | undefined)?.marketplaces
			: undefined) ?? []) as RpcMarketplaceInfo[];

		// If the user hasn't opened the Plugins page yet and asks to search plugins, seed core official catalogs in parallel once.
		const alreadySeeded = this.#deps.seededCatalogsState ? this.#deps.seededCatalogsState.done : this.#seededCatalogs;
		if (marketplaces.length === 0 && !alreadySeeded && options?.seedIfEmpty !== false) {
			this.#seededCatalogs = true;
			if (this.#deps.seededCatalogsState) this.#deps.seededCatalogsState.done = true;
			await Promise.allSettled(
				AUTO_SEED_CATALOGS.map(catalog =>
					this.#deps
						.runRpc({ type: "marketplace_action", action: "add", source: catalog.source }, 30_000)
						.catch(() => null),
				),
			);
			const reloaded = await this.#deps.runRpc({ type: "get_marketplaces" }, 20_000).catch(() => null);
			marketplaces = ((reloaded?.success
				? (reloaded.data as RpcMarketplacesResult | undefined)?.marketplaces
				: undefined) ?? []) as RpcMarketplaceInfo[];
		}

		if (options?.refresh && marketplaces.length > 0) {
			await Promise.all(
				marketplaces
					.slice(0, 6)
					.map(m =>
						this.#deps
							.runRpc({ type: "marketplace_action", action: "update", marketplace: m.name }, 30_000)
							.catch(() => null),
					),
			);
		}

		const availableByKey = new Map<string, { marketplace: RpcMarketplaceInfo; info: RpcMarketplacePluginInfo }>();
		if (marketplaces.length > 0) {
			const listings = await Promise.all(
				marketplaces.slice(0, 8).map(async marketplace => {
					const res = await this.#deps
						.runRpc(
							{ type: "marketplace_action", action: "list_available", marketplace: marketplace.name },
							25_000,
						)
						.catch(() => null);
					const data = res?.success ? (res.data as MarketplaceActionData | undefined) : undefined;
					return { marketplace, plugins: Array.isArray(data?.plugins) ? data.plugins : [] };
				}),
			);
			for (const { marketplace, plugins } of listings) {
				for (const info of plugins) {
					const dedupeKey = info.name.toLowerCase();
					if (!availableByKey.has(dedupeKey)) {
						availableByKey.set(dedupeKey, { marketplace, info });
					}
				}
			}
		}

		const installedById = new Map<string, RpcPluginInfo>();
		const installedByName = new Map<string, RpcPluginInfo>();
		for (const plugin of installedPlugins) {
			const id = plugin.id || (plugin.marketplace ? `${plugin.name}@${plugin.marketplace}` : plugin.name);
			installedById.set(id.toLowerCase(), plugin);
			installedByName.set(plugin.name.toLowerCase(), plugin);
		}

		const items: BotConnectorItem[] = [];
		for (const server of mcpServers) {
			items.push(mcpToConnectorItem(server));
		}

		const seenPluginNames = new Set<string>();
		for (const plugin of installedPlugins) {
			const lowerName = plugin.name.toLowerCase();
			seenPluginNames.add(lowerName);
			const id = plugin.id || (plugin.marketplace ? `${plugin.name}@${plugin.marketplace}` : plugin.name);
			const catalogEntry = availableByKey.get(lowerName);
			const logoOwner = catalogEntry
				? (pluginLogoOwner(catalogEntry.info, catalogEntry.marketplace.source) ?? undefined)
				: undefined;
			items.push({
				itemType: "plugin",
				id,
				name: catalogEntry?.info.displayName || plugin.name,
				description: catalogEntry?.info.description,
				marketplace: plugin.marketplace || catalogEntry?.marketplace.name,
				source: catalogEntry?.marketplace.source,
				logoOwner,
				category: catalogEntry?.info.category,
				version: plugin.version || catalogEntry?.info.version,
				installed: true,
				enabled: plugin.enabled,
				scope: plugin.scope,
			});
		}

		for (const [lowerName, { marketplace, info }] of availableByKey.entries()) {
			if (seenPluginNames.has(lowerName)) continue;
			const matchedInstalled =
				installedByName.get(lowerName) ?? installedById.get(`${lowerName}@${marketplace.name.toLowerCase()}`);
			const id = `${info.name}@${marketplace.name}`;
			items.push({
				itemType: "plugin",
				id,
				name: info.displayName || info.name,
				description: info.description,
				marketplace: marketplace.name,
				source: marketplace.source,
				logoOwner: pluginLogoOwner(info, marketplace.source) ?? undefined,
				category: info.category,
				version: info.version,
				installed: Boolean(matchedInstalled || info.installed),
				enabled: matchedInstalled ? matchedInstalled.enabled : Boolean(info.installed),
			});
		}

		const terms = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
		const limit = Math.max(1, Math.min(options?.limit ?? 30, 100));

		let filtered: BotConnectorItem[];
		if (terms.length > 0) {
			filtered = items
				.map(item => ({ item, score: scoreConnectorMatch(item, terms) }))
				.filter(entry => entry.score > 0)
				.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
				.slice(0, limit)
				.map(entry => entry.item);
		} else {
			// Default view: MCP connectors first, then installed plugins, then featured catalog entries.
			const mcps = items.filter(i => i.itemType === "mcp");
			const installed = items.filter(i => i.itemType === "plugin" && i.installed);
			const catalog = items
				.filter(i => i.itemType === "plugin" && !i.installed)
				.slice(0, Math.max(0, limit - mcps.length - installed.length));
			filtered = [...mcps, ...installed, ...catalog].slice(0, limit);
		}

		const connectedCount = mcpServers.filter(s => s.status === "connected" && s.enabled).length;
		const installedPluginCount = installedPlugins.filter(p => p.enabled).length;

		return {
			query: trimmedQuery,
			items: filtered,
			connectedCount,
			installedPluginCount,
			marketplaceCount: marketplaces.length,
		};
	}

	async runConnectorAction(input: BotConnectorActionInput): Promise<BotConnectorActionResult> {
		const id = input.id.trim();
		if (!id) return { ok: false, message: "Connector id is required.", error: "Connector id is required." };

		const reloadAfter = async () => {
			await this.#deps.runRpc({ type: "reload_plugins" }, 30_000).catch(() => null);
			await this.#deps.reloadAllSidecars?.().catch(() => {});
		};

		const refreshItem = async (): Promise<BotConnectorItem | undefined> => {
			const snap = await this.searchConnectors(id, { limit: 15, seedIfEmpty: false }).catch(() => null);
			if (!snap) return undefined;
			const lower = id.toLowerCase();
			return (
				snap.items.find(item => item.itemType === input.itemType && item.id.toLowerCase() === lower) ??
				snap.items.find(item => item.itemType === input.itemType && item.name.toLowerCase() === lower)
			);
		};

		try {
			if (input.itemType === "plugin") {
				const atIdx = id.lastIndexOf("@");
				const pluginName = atIdx > 0 ? id.slice(0, atIdx) : id;
				const marketplace = input.marketplace?.trim() || (atIdx > 0 ? id.slice(atIdx + 1) : undefined);

				if (input.action === "install" || input.action === "uninstall" || input.action === "upgrade") {
					const res = await this.#deps.runRpc(
						{
							type: "marketplace_action",
							action: input.action,
							plugin: pluginName,
							...(marketplace ? { marketplace } : {}),
						},
						120_000,
					);
					const data = asRecord(res.data);
					if (!res.success || data?.ok === false) {
						const err =
							(typeof data?.error === "string" && data.error) || (!res.success ? res.error : "Action failed.");
						return { ok: false, message: err, error: err };
					}
					await reloadAfter();
					const item = await refreshItem();
					return { ok: true, message: `Plugin ${id} ${input.action} succeeded.`, item };
				}

				if (input.action === "enable" || input.action === "disable") {
					const enabled = input.action === "enable";
					const res = await this.#deps.runRpc(
						{
							type: "set_plugin_enabled",
							pluginId: id,
							enabled,
							scope: input.scope ?? "user",
						},
						30_000,
					);
					if (!res.success) return { ok: false, message: res.error, error: res.error };
					await reloadAfter();
					const item = await refreshItem();
					return { ok: true, message: `Plugin ${id} ${enabled ? "enabled" : "disabled"}.`, item };
				}

				return {
					ok: false,
					message: `Unsupported plugin action: ${input.action}`,
					error: `Unsupported plugin action: ${input.action}`,
				};
			}

			// MCP server connector actions
			if (input.action === "add_mcp") {
				const cfg = input.mcpConfig;
				if (!cfg) {
					return { ok: false, message: "mcpConfig is required for add_mcp.", error: "mcpConfig is required." };
				}
				const transport = cfg.type ?? (cfg.url ? "http" : "stdio");
				if ((transport === "http" || transport === "sse") && !cfg.url?.trim()) {
					return { ok: false, message: "URL is required for HTTP/SSE MCP.", error: "URL is required." };
				}
				if (transport === "stdio" && !cfg.command?.trim()) {
					return { ok: false, message: "Command is required for stdio MCP.", error: "Command is required." };
				}
				const rpcConfig: RpcMcpServerInput =
					transport === "http" || transport === "sse"
						? {
								transport,
								url: cfg.url!.trim(),
								...(cfg.headers && Object.keys(cfg.headers).length > 0 ? { headers: cfg.headers } : {}),
							}
						: {
								transport: "stdio",
								command: cfg.command!.trim(),
								...(cfg.args && cfg.args.length > 0 ? { args: cfg.args } : {}),
								...(cfg.env && Object.keys(cfg.env).length > 0 ? { env: cfg.env } : {}),
							};
				const res = await this.#deps.runRpc(
					{ type: "mcp_add", name: id, config: rpcConfig, scope: input.scope ?? "user" },
					60_000,
				);
				const data = asRecord(res.data);
				if (!res.success || data?.ok === false) {
					const err =
						(typeof data?.error === "string" && data.error) ||
						(!res.success ? res.error : "Failed to add MCP server.");
					return { ok: false, message: err, error: err };
				}
				await reloadAfter();
				const item = await refreshItem();
				return { ok: true, message: `MCP connector "${id}" added and connected.`, item };
			}

			if (input.action === "reauth") {
				const res = await this.#deps.runRpc({ type: "mcp_reauth", name: id }, 300_000);
				const data = asRecord(res.data);
				if (!res.success || data?.ok === false) {
					const err =
						(typeof data?.error === "string" && data.error) ||
						(!res.success ? res.error : "Authorization failed.");
					return { ok: false, message: err, error: err };
				}
				await reloadAfter();
				const item = await refreshItem();
				return { ok: true, message: `MCP connector "${id}" authorized.`, item };
			}

			if (input.action === "test") {
				const startedAt = Date.now();
				const res = await this.#deps.runRpc({ type: "mcp_test", name: id }, 45_000);
				const durationMs = Math.max(0, Date.now() - startedAt);
				const data = asRecord(res.data);
				if (!res.success || data?.ok === false) {
					const err =
						(typeof data?.error === "string" && data.error) ||
						(!res.success ? res.error : "Connection test failed.");
					return { ok: false, message: err, error: err, durationMs };
				}
				const toolNames = Array.isArray(data?.toolNames)
					? data.toolNames.filter((name): name is string => typeof name === "string" && name.length > 0)
					: undefined;
				const toolCount =
					typeof data?.toolCount === "number" ? data.toolCount : toolNames ? toolNames.length : undefined;
				// Read-only probe: never run a heavy full marketplace searchConnectors() refresh here.
				return {
					ok: true,
					message:
						toolCount !== undefined
							? `MCP "${id}" healthy (${toolCount} tools).`
							: `MCP "${id}" connection healthy.`,
					toolNames,
					durationMs,
				};
			}

			const mcpActionMap: Partial<
				Record<BotConnectorActionInput["action"], "enable" | "disable" | "reconnect" | "remove">
			> = {
				connect: "enable",
				enable: "enable",
				disconnect: "disable",
				disable: "disable",
				reconnect: "reconnect",
				remove_mcp: "remove",
				uninstall: "remove",
			};
			const mapped = mcpActionMap[input.action];
			if (!mapped) {
				return {
					ok: false,
					message: `Unsupported MCP action: ${input.action}`,
					error: `Unsupported MCP action: ${input.action}`,
				};
			}
			const res = await this.#deps.runRpc(
				{ type: "mcp_action", name: id, action: mapped, scope: input.scope },
				45_000,
			);
			const data = asRecord(res.data);
			if (!res.success || data?.ok === false) {
				const err =
					(typeof data?.error === "string" && data.error) || (!res.success ? res.error : "MCP action failed.");
				return { ok: false, message: err, error: err };
			}
			// If enabling an existing server, also ensure a fresh connection attempt if disconnected.
			if (input.action === "connect") {
				await this.#deps
					.runRpc({ type: "mcp_action", name: id, action: "reconnect", scope: input.scope }, 30_000)
					.catch(() => null);
			}
			await reloadAfter();
			const item = await refreshItem();
			return { ok: true, message: `MCP connector "${id}" ${mapped} succeeded.`, item };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return { ok: false, message: msg, error: msg };
		}
	}

	async queryModels(action: "list" | "providers" | "roles" | "usage"): Promise<unknown> {
		switch (action) {
			case "providers": {
				const res = await this.#deps.runRpc({ type: "get_providers" }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "roles": {
				const res = await this.#deps.runRpc({ type: "get_model_roles" }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "usage": {
				const res = await this.#deps.runRpc({ type: "get_usage" }, 25_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			default: {
				const res = await this.#deps.runRpc({ type: "get_available_models" }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
		}
	}

	async queryUsageStats(view: string, days?: number): Promise<unknown> {
		if (!this.#deps.fetchStats) {
			throw new Error("OMP usage stats service is unavailable in this environment.");
		}
		const endpoint = STATS_ENDPOINTS[view] ?? STATS_ENDPOINTS.overview;
		const params: Record<string, string> = {};
		if (typeof days === "number" && Number.isFinite(days) && days > 0) {
			params.days = String(Math.round(days));
		}
		return await this.#deps.fetchStats(endpoint, Object.keys(params).length > 0 ? params : undefined);
	}

	async queryMemory(
		action: "overview" | "report" | "skills" | "edit",
		params?: { cwd?: string; edit?: RpcMemoryEdit },
	): Promise<unknown> {
		switch (action) {
			case "report": {
				const res = await this.#deps.runRpc({ type: "get_memory_report" }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "skills": {
				const res = await this.#deps.runRpc({ type: "get_skills" }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "edit": {
				if (!params?.edit) throw new Error("edit payload is required for memory edit.");
				const res = await this.#deps.runRpc({ type: "edit_memory", cwd: params.cwd, edit: params.edit }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			default: {
				const res = await this.#deps.runRpc({ type: "get_memory_overview", cwd: params?.cwd }, 20_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
		}
	}

	async querySessions(
		action: "list" | "search" | "read",
		params?: { query?: string; cwd?: string; sessionPath?: string; limit?: number },
	): Promise<unknown> {
		const limit = Math.max(1, Math.min(params?.limit ?? 20, 60));
		if (action === "list") {
			if (!this.#deps.listSessions) throw new Error("Session index is unavailable.");
			const all = await this.#deps.listSessions("global");
			const cwdFilter = params?.cwd?.trim();
			const filtered = cwdFilter ? all.filter(s => s.cwd === cwdFilter || s.cwd.startsWith(cwdFilter)) : all;
			return {
				total: filtered.length,
				sessions: filtered.slice(0, limit).map(s => ({
					id: s.id,
					path: s.path,
					title: s.title || s.firstMessage?.slice(0, 80) || path.basename(s.path),
					cwd: s.cwd,
					model: s.model,
					kind: s.kind ?? "agent",
					messageCount: s.messageCount,
					modified: s.modified,
					firstMessage: s.firstMessage?.slice(0, 160),
				})),
			};
		}

		if (action === "search") {
			const query = params?.query?.trim() ?? "";
			if (!query) throw new Error("query is required to search sessions.");
			if (this.#deps.searchConversations) {
				const res = await this.#deps.searchConversations(query, params?.cwd ?? null);
				if (!res.unavailable) {
					return {
						query,
						indexed: res.indexed,
						results: res.results.slice(0, limit),
					};
				}
			}
			if (this.#deps.listSessions && this.#deps.searchSessionContent) {
				const all = await this.#deps.listSessions("global");
				const matchedPaths = await this.#deps.searchSessionContent(
					query,
					all.map(s => s.path),
				);
				const byPath = new Map(all.map(s => [s.path, s]));
				return {
					query,
					results: matchedPaths.slice(0, limit).map(p => {
						const info = byPath.get(p);
						return {
							sessionPath: p,
							title: info?.title || info?.firstMessage?.slice(0, 80) || path.basename(p),
							cwd: info?.cwd,
							modified: info?.modified,
						};
					}),
				};
			}
			throw new Error("Session search is unavailable.");
		}

		if (action === "read") {
			const rawPath = params?.sessionPath?.trim() ?? "";
			if (!rawPath) throw new Error("session_path is required to read a session.");
			const rootRaw = this.#deps.sessionsDir ? path.resolve(this.#deps.sessionsDir) : null;
			const root = rootRaw ? await fs.realpath(rootRaw).catch(() => rootRaw) : null;
			const resolved = await fs.realpath(path.resolve(rawPath)).catch(() => path.resolve(rawPath));
			if (!root || (resolved !== root && !resolved.startsWith(`${root}${path.sep}`))) {
				throw new Error("Session path must be inside the OMP sessions directory.");
			}
			const stat = await fs.stat(resolved);
			const fh = await fs.open(resolved, "r");
			let text = "";
			try {
				const readSize = Math.min(stat.size, MAX_SESSION_READ_BYTES);
				const offset = Math.max(0, stat.size - readSize);
				const buf = Buffer.alloc(readSize);
				await fh.read(buf, 0, readSize, offset);
				text = buf.toString("utf8");
				if (offset > 0) {
					const firstNewline = text.indexOf("\n");
					if (firstNewline >= 0) text = text.slice(firstNewline + 1);
				}
			} finally {
				await fh.close();
			}
			const turns: Array<{ role: string; text: string; timestamp?: string | number }> = [];
			for (const line of text.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					const entry = JSON.parse(trimmed) as Record<string, unknown>;
					if (entry.type !== "message") continue;
					const msg = asRecord(entry.message);
					if (!msg) continue;
					const role = typeof msg.role === "string" ? msg.role : "";
					if (role !== "user" && role !== "assistant") continue;
					const body = extractMessageText(msg.content);
					if (!body) continue;
					turns.push({
						role,
						text: body.length > MAX_TURN_CHARS ? `${body.slice(0, MAX_TURN_CHARS)}…` : body,
						timestamp:
							typeof entry.timestamp === "string" || typeof entry.timestamp === "number"
								? entry.timestamp
								: undefined,
					});
				} catch {
					// Skip malformed JSONL lines gracefully.
				}
			}
			const maxTurns = Math.max(1, Math.min(params?.limit ?? DEFAULT_SESSION_TURNS, MAX_SESSION_TURNS));
			return {
				sessionPath: resolved,
				totalTurnsRead: turns.length,
				turns: turns.slice(-maxTurns),
			};
		}

		throw new Error(`Unsupported session action: ${action}`);
	}
}
