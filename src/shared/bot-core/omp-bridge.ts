import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	BotConnectorActionInput,
	BotConnectorActionKind,
	BotConnectorActionResult,
	BotConnectorItem,
	BotConnectorMcpOAuthConfig,
	BotConnectorSnapshot,
} from "../bot-protocol";
import {
	inferMcpTransport,
	isMcpAuthRequired,
	isMcpNoOAuthError,
	isShadowedDefaultExaMcp,
	isValidMcpUrl,
	mapWithConcurrency,
	scoreConnectorMatch,
	validateMcpServerName,
} from "../connector-utils";
import type { ConversationSearchResponse, SessionInfo } from "../ipc-types";
import { pluginLogoOwner } from "../plugin-source";
import { timeoutForCommand } from "../rpc-client";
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
import { redactBotSecrets } from "./secrets";

/** Core official plugin catalogs seeded only when explicitly requested via `allowSeed: true`. */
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
	"cancel_reauth",
	"test",
	"add_mcp",
	"update_mcp",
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
	"cancel_reauth",
	"test",
	"add_mcp",
	"update_mcp",
	"remove_mcp",
]);

const MCP_NOT_FOUND_IN_CONFIG_RE = /not found in .* config/i;
const UNKNOWN_RPC_COMMAND_RE = /unknown command|unsupported command/i;
const NATIVE_EXA_SHADOWED_ERROR =
	"OMP already provides built-in Exa web search, so the default Exa MCP server is skipped. Append ?tools=web_fetch_exa (or another extra Exa tool) to the URL if you want extra Exa MCP tools.";
const MCP_NAME_ERROR_MESSAGES = {
	empty: "Server name cannot be empty.",
	tooLong: "Server name cannot exceed 100 characters.",
	invalidChars: "Server name can only contain letters, numbers, dash, underscore, dot, colon, and single spaces.",
} as const;
const UNSUPPORTED_OAUTH_CONFIG_ERROR =
	'Custom mcpConfig.oauth parameters are not supported by mcp_add; add the HTTP/SSE server without oauth and run action="reauth" for automatic OAuth (RFC 9728) discovery.';

export interface OmpBridgeDeps {
	runRpc: (command: RpcCommand, timeoutMs?: number) => Promise<RpcResponse>;
	/** Reload OTHER active sidecars (excluding the sidecar that just executed the mutation). */
	reloadOtherSidecars?: () => Promise<void>;
	/** Read the full raw MCP server config from disk/container before destructive in-place updates so rollback restores args/env/headers/timeoutMs/platforms. */
	readRawMcpConfig?: (name: string, scope: "user" | "project") => Promise<RpcMcpServerInput | null>;
	fetchStats?: (endpoint: string, params?: Record<string, string>) => Promise<unknown>;
	listSessions?: (scope?: "local" | "global") => Promise<SessionInfo[]>;
	searchConversations?: (query: string, cwd?: string | null) => Promise<ConversationSearchResponse>;
	searchSessionContent?: (query: string, paths: string[]) => Promise<string[]>;
	sessionsDir?: string;
	seededCatalogsState?: { done: boolean };
	/** Optional additional secret redactor (e.g. Vault secret redaction) layered on top of `redactBotSecrets`. */
	redactText?: (text: string) => string;
}

export interface ConnectorSearchCardData {
	title?: string;
	data: {
		query: string;
		items: BotConnectorItem[];
		unavailableReason?: string;
	};
}

export interface ProposedMcpBuildResult {
	item: BotConnectorItem;
	duplicate: boolean;
	existing?: BotConnectorItem;
	cardTitle: string;
}

interface MarketplaceActionData {
	ok?: boolean;
	error?: string;
	plugins?: RpcMarketplacePluginInfo[];
	activation?: "live" | "restart-required";
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringMap(value: unknown): Record<string, string> | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const out: Record<string, string> = {};
	for (const [rawKey, v] of Object.entries(rec)) {
		const key = rawKey.trim();
		if (key && typeof v === "string") out[key] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out = value
		.filter((item): item is string => typeof item === "string")
		.map(item => item.trim())
		.filter(item => item.length > 0);
	return out.length > 0 ? out : undefined;
}

function parseTransport(value: unknown): "stdio" | "http" | "sse" | undefined {
	return value === "http" || value === "sse" || value === "stdio" ? value : undefined;
}

function parseTimeoutMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.round(value);
}

function parseOAuthConfig(value: unknown): BotConnectorMcpOAuthConfig | undefined {
	const rec = asRecord(value);
	if (!rec) return undefined;
	const clientId =
		typeof rec.clientId === "string"
			? rec.clientId.trim()
			: typeof rec.client_id === "string"
				? rec.client_id.trim()
				: undefined;
	const clientSecret =
		typeof rec.clientSecret === "string"
			? rec.clientSecret.trim()
			: typeof rec.client_secret === "string"
				? rec.client_secret.trim()
				: undefined;
	const redirectUri =
		typeof rec.redirectUri === "string"
			? rec.redirectUri.trim()
			: typeof rec.redirect_uri === "string"
				? rec.redirect_uri.trim()
				: undefined;
	const rawPort = rec.callbackPort ?? rec.callback_port;
	const callbackPort =
		typeof rawPort === "number" && Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : undefined;
	const scopes = stringList(rec.scopes);
	const out: BotConnectorMcpOAuthConfig = {
		...(clientId ? { clientId } : {}),
		...(clientSecret ? { clientSecret } : {}),
		...(redirectUri ? { redirectUri } : {}),
		...(callbackPort !== undefined ? { callbackPort } : {}),
		...(scopes ? { scopes } : {}),
	};
	return Object.keys(out).length > 0 ? out : undefined;
}

function extractMcpConfigFromArgs(args: Record<string, unknown>): {
	config: NonNullable<BotConnectorActionInput["mcpConfig"]>;
	hasExplicitFields: boolean;
} {
	const nestedMcp = asRecord(args.mcpConfig ?? args.mcp_config);
	const rawUrl = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
	const nestedUrl = typeof nestedMcp?.url === "string" && nestedMcp.url.trim() ? nestedMcp.url.trim() : undefined;
	const url = rawUrl ?? nestedUrl;

	const rawCommand = typeof args.command === "string" && args.command.trim() ? args.command.trim() : undefined;
	const nestedCommand =
		typeof nestedMcp?.command === "string" && nestedMcp.command.trim() ? nestedMcp.command.trim() : undefined;
	const command = rawCommand ?? nestedCommand;

	const rawTransport = parseTransport(args.transport);
	const nestedTransport = parseTransport(nestedMcp?.type) ?? parseTransport(nestedMcp?.transport);
	const explicitTransport = rawTransport ?? nestedTransport;
	const transport = inferMcpTransport(explicitTransport, url, command);

	const cmdArgs = Array.isArray(args.args)
		? args.args.filter((item): item is string => typeof item === "string")
		: Array.isArray(nestedMcp?.args)
			? nestedMcp.args.filter((item): item is string => typeof item === "string")
			: undefined;
	const headers = stringMap(args.headers) ?? stringMap(nestedMcp?.headers);
	const env = stringMap(args.env) ?? stringMap(nestedMcp?.env);
	const oauth = parseOAuthConfig(args.oauth) ?? parseOAuthConfig(nestedMcp?.oauth);
	const platforms = stringList(args.platforms) ?? stringList(nestedMcp?.platforms);
	// Pass the first raw numeric value through unparsed: toRpcMcpServerInput is the single
	// validation point, so invalid timeouts error identically on tool-arg and UI paths.
	const timeout = [
		args.timeout,
		args.timeoutMs,
		args.timeout_ms,
		nestedMcp?.timeout,
		nestedMcp?.timeoutMs,
		nestedMcp?.timeout_ms,
	].find((value): value is number => typeof value === "number");

	const hasExplicitFields = Boolean(
		explicitTransport || url || command || nestedMcp || cmdArgs?.length || headers || env || oauth || platforms,
	);

	return {
		hasExplicitFields,
		config: {
			type: transport,
			...(url ? { url } : {}),
			...(command ? { command } : {}),
			...(cmdArgs && cmdArgs.length > 0 ? { args: cmdArgs } : {}),
			...(headers ? { headers } : {}),
			...(env ? { env } : {}),
			...(oauth ? { oauth } : {}),
			...(platforms ? { platforms } : {}),
			...(timeout !== undefined ? { timeout } : {}),
		},
	};
}

function hasCustomOAuthConfig(oauth: BotConnectorMcpOAuthConfig | undefined): boolean {
	if (!oauth) return false;
	return Boolean(
		oauth.clientId?.trim() ||
			oauth.clientSecret?.trim() ||
			oauth.redirectUri?.trim() ||
			oauth.callbackPort !== undefined ||
			(Array.isArray(oauth.scopes) && oauth.scopes.length > 0),
	);
}

function toRpcMcpServerInput(
	cfg: NonNullable<BotConnectorActionInput["mcpConfig"]>,
): { ok: true; config: RpcMcpServerInput } | { ok: false; error: string; code?: string } {
	if (hasCustomOAuthConfig(cfg.oauth)) {
		return { ok: false, error: UNSUPPORTED_OAUTH_CONFIG_ERROR, code: "unsupported_oauth_config" };
	}
	const url = cfg.url?.trim();
	const command = cfg.command?.trim();
	const transport = inferMcpTransport(cfg.type, url, command);
	if (transport === "http" || transport === "sse") {
		if (!url) {
			return { ok: false, error: "URL is required for HTTP/SSE MCP." };
		}
		if (!isValidMcpUrl(url)) {
			return { ok: false, error: `Invalid MCP URL "${url}"; expected http:// or https://.` };
		}
	}
	if (transport === "stdio" && !command) {
		return { ok: false, error: "Command is required for stdio MCP." };
	}
	if (
		cfg.timeout !== undefined &&
		(typeof cfg.timeout !== "number" || !Number.isFinite(cfg.timeout) || cfg.timeout <= 0)
	) {
		return { ok: false, error: "MCP timeout must be a positive finite number (in milliseconds)." };
	}
	const timeoutMs = parseTimeoutMs(cfg.timeout);
	const platforms = stringList(cfg.platforms);
	const rpcConfig: RpcMcpServerInput =
		transport === "http" || transport === "sse"
			? {
					transport,
					url: url!,
					...(cfg.headers && Object.keys(cfg.headers).length > 0 ? { headers: cfg.headers } : {}),
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
					...(platforms ? { platforms } : {}),
				}
			: {
					transport: "stdio",
					command: command!,
					...(cfg.args && cfg.args.length > 0 ? { args: cfg.args } : {}),
					...(cfg.env && Object.keys(cfg.env).length > 0 ? { env: cfg.env } : {}),
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
					...(platforms ? { platforms } : {}),
				};
	return { ok: true, config: rpcConfig };
}

function rawMcpServerToBackupInput(server: RpcMcpServerInfo | undefined): RpcMcpServerInput | null {
	if (!server) return null;
	const platforms = stringList(server.platforms);
	if ((server.transport === "http" || server.transport === "sse") && server.url?.trim()) {
		return {
			transport: server.transport,
			url: server.url.trim(),
			...(platforms ? { platforms } : {}),
		};
	}
	if (server.transport === "stdio" && server.command?.trim()) {
		return {
			transport: "stdio",
			command: server.command.trim(),
			...(platforms ? { platforms } : {}),
		};
	}
	return null;
}

/**
 * Build canonical inline `connectors` card payload from a `BotConnectorSnapshot`.
 * Shared by both `local-bot` and `bot-host` so card titles, item slices, and error states stay identical.
 */
export function buildConnectorSearchCardData(
	snapshot: BotConnectorSnapshot,
	options?: { cardTitle?: string; maxItems?: number },
): ConnectorSearchCardData {
	const maxItems = Math.max(1, Math.min(options?.maxItems ?? 12, 30));
	const items = snapshot.items.slice(0, maxItems);
	const explicitTitle = options?.cardTitle?.trim();
	const title = explicitTitle || (snapshot.query ? `Plugins & Connectors · "${snapshot.query}"` : undefined);
	return {
		...(title ? { title } : {}),
		data: {
			query: snapshot.query,
			items,
			...(snapshot.unavailableReason ? { unavailableReason: snapshot.unavailableReason } : {}),
		},
	};
}

/**
 * Build a proposed MCP connector card item from raw `omp_plugins` (`action: "propose_mcp"`) arguments.
 * Infers `stdio` when `command` is provided without `transport`, preserves `headers`, `env`, `args`,
 * `scope`, `target`, `timeout`, `platforms`, `oauth`, and detects duplicates against existing MCP servers.
 */
export function buildProposedMcpItem(
	args: Record<string, unknown>,
	existingServers?: readonly BotConnectorItem[],
): ProposedMcpBuildResult {
	const name =
		typeof args.id === "string" && args.id.trim()
			? args.id.trim()
			: typeof args.name === "string" && args.name.trim()
				? args.name.trim()
				: "";
	if (!name) {
		throw new Error("id (MCP server name) is required for propose_mcp.");
	}

	const { config, hasExplicitFields } = extractMcpConfigFromArgs(args);
	if (hasCustomOAuthConfig(config.oauth)) {
		throw new Error(UNSUPPORTED_OAUTH_CONFIG_ERROR);
	}
	const lowerName = name.toLowerCase();
	const existing = existingServers?.find(
		server =>
			server.itemType === "mcp" &&
			(server.id.toLowerCase() === lowerName || server.name.toLowerCase() === lowerName),
	);
	const duplicate = Boolean(existing);

	if (!duplicate) {
		const nameError = validateMcpServerName(name);
		if (nameError) {
			throw new Error(MCP_NAME_ERROR_MESSAGES[nameError]);
		}
		const validated = toRpcMcpServerInput(config);
		if (!validated.ok) {
			throw new Error(validated.error);
		}
	} else if (hasExplicitFields || config.timeout !== undefined) {
		const validated = toRpcMcpServerInput(config);
		if (!validated.ok) {
			throw new Error(validated.error);
		}
	}
	const transport = config.type ?? existing?.transport ?? "stdio";
	const scope = args.scope === "project" || args.scope === "user" ? args.scope : undefined;
	const target = config.url || config.command;
	const explicitDesc = typeof args.description === "string" && args.description.trim() ? args.description.trim() : "";

	const proposedMcp: NonNullable<BotConnectorItem["proposedMcp"]> = {
		name,
		transport,
		...(config.url ? { url: config.url } : {}),
		...(config.command ? { command: config.command } : {}),
		...(config.args ? { args: config.args } : {}),
		...(config.headers ? { headers: config.headers } : {}),
		...(config.env ? { env: config.env } : {}),
		...(scope ? { scope } : {}),
		...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
		...(config.platforms ? { platforms: config.platforms } : {}),
		...(config.oauth ? { oauth: config.oauth } : {}),
	};

	const item: BotConnectorItem = existing
		? {
				...existing,
				description: explicitDesc || existing.description || target || `${transport.toUpperCase()} MCP`,
				transport,
				...(target ? { target } : {}),
				...(scope ? { scope } : {}),
				proposedMcp,
			}
		: {
				itemType: "mcp",
				id: name,
				name,
				description: explicitDesc || target || `${transport.toUpperCase()} MCP`,
				installed: false,
				enabled: false,
				status: "disconnected",
				transport,
				...(target ? { target } : {}),
				...(scope ? { scope } : {}),
				proposedMcp,
			};

	const explicitTitle = typeof args.card_title === "string" && args.card_title.trim() ? args.card_title.trim() : "";
	const cardTitle = explicitTitle || (duplicate ? `MCP Connector · ${name}` : `Connect ${name}`);

	return { item, duplicate, ...(existing ? { existing } : {}), cardTitle };
}

export function isMutatingConnectorAction(action: string): action is BotConnectorActionKind {
	return MUTATING_CONNECTOR_ACTIONS.has(action as BotConnectorActionKind);
}

/**
 * Normalize raw `omp_plugins` host-tool arguments into a typed `BotConnectorActionInput`.
 * Shared by both `local-bot` and `bot-host` so remote `add_mcp`, `update_mcp`, and inferred MCP actions behave identically.
 */
export function normalizePluginToolActionInput(args: Record<string, unknown>): BotConnectorActionInput | null {
	const rawAction = typeof args.action === "string" ? args.action.trim() : "";
	if (!isMutatingConnectorAction(rawAction)) return null;
	const action = rawAction;
	const id = typeof args.id === "string" ? args.id.trim() : "";

	const { config: extractedMcp, hasExplicitFields: hasMcpFields } = extractMcpConfigFromArgs(args);
	if (!id && !(action === "test" && hasMcpFields)) return null;

	const rawItemType = args.item_type ?? args.itemType;
	const explicitType = rawItemType === "plugin" || rawItemType === "mcp" ? rawItemType : undefined;
	const inferredType: "plugin" | "mcp" =
		explicitType ?? (MCP_ONLY_ACTIONS.has(action) || hasMcpFields ? "mcp" : "plugin");

	const scope = args.scope === "project" || args.scope === "user" ? args.scope : undefined;
	const marketplace =
		typeof args.marketplace === "string" && args.marketplace.trim() ? args.marketplace.trim() : undefined;
	const targetId =
		typeof args.target_id === "string" && args.target_id.trim()
			? args.target_id.trim()
			: typeof args.targetId === "string" && args.targetId.trim()
				? args.targetId.trim()
				: undefined;

	const includeMcpConfig = action === "add_mcp" || action === "update_mcp" || (action === "test" && hasMcpFields);

	return {
		itemType: inferredType,
		action,
		id,
		...(targetId ? { targetId } : {}),
		...(marketplace ? { marketplace } : {}),
		...(scope ? { scope } : {}),
		...(includeMcpConfig ? { mcpConfig: extractedMcp } : {}),
	};
}

function inferPluginSourceType(plugin: RpcPluginInfo): BotConnectorItem["sourceType"] {
	const mp = (plugin.marketplace ?? "").trim().toLowerCase();
	if (mp === "npm") return "npm";
	if (mp === "builtin") return "builtin";
	if (mp === "git") return "git";
	return "marketplace";
}

function canonicalPluginId(plugin: RpcPluginInfo): string {
	if (plugin.id?.trim()) return plugin.id.trim();
	const sourceType = inferPluginSourceType(plugin);
	if (sourceType === "npm") return plugin.name;
	if (plugin.marketplace?.trim()) return `${plugin.name}@${plugin.marketplace.trim()}`;
	return plugin.name;
}

function pluginToConnectorItem(
	plugin: RpcPluginInfo,
	catalogEntry?: { marketplace: RpcMarketplaceInfo; info: RpcMarketplacePluginInfo },
): BotConnectorItem {
	const sourceType = inferPluginSourceType(plugin);
	const id = canonicalPluginId(plugin);
	const logoOwner = catalogEntry
		? (pluginLogoOwner(catalogEntry.info, catalogEntry.marketplace.source) ?? undefined)
		: undefined;
	const marketplace = sourceType === "npm" ? "npm" : plugin.marketplace || catalogEntry?.marketplace.name;
	const description = catalogEntry?.info.description;
	const source = catalogEntry?.marketplace.source;
	const category = catalogEntry?.info.category;
	const version = plugin.version || catalogEntry?.info.version;
	return {
		itemType: "plugin",
		id,
		name: catalogEntry?.info.displayName || plugin.name,
		...(description ? { description } : {}),
		...(marketplace ? { marketplace } : {}),
		sourceType,
		...(source ? { source } : {}),
		...(logoOwner ? { logoOwner } : {}),
		...(category ? { category } : {}),
		...(version ? { version } : {}),
		installed: true,
		enabled: plugin.enabled,
		...(plugin.scope ? { scope: plugin.scope } : {}),
	};
}

function parseRpcMcpServerInfo(rec: Record<string, unknown> | null): RpcMcpServerInfo | null {
	if (!rec || typeof rec.name !== "string") return null;
	const transport =
		rec.transport === "stdio" || rec.transport === "http" || rec.transport === "sse" ? rec.transport : "unknown";
	const status =
		rec.status === "connected" || rec.status === "connecting" || rec.status === "disconnected"
			? rec.status
			: "disconnected";
	const authState =
		rec.authState === "none" ||
		rec.authState === "authorized" ||
		rec.authState === "expired" ||
		rec.authState === "required"
			? rec.authState
			: undefined;
	const scope = rec.scope === "user" || rec.scope === "project" ? rec.scope : undefined;
	const platforms = stringList(rec.platforms);
	const missingEnvVars = stringList(rec.missingEnvVars);
	return {
		name: rec.name,
		transport,
		status,
		toolCount: typeof rec.toolCount === "number" ? rec.toolCount : 0,
		enabled: rec.enabled !== false,
		authed: rec.authed === true,
		...(scope ? { scope } : {}),
		...(typeof rec.command === "string" ? { command: rec.command } : {}),
		...(typeof rec.url === "string" ? { url: rec.url } : {}),
		...(typeof rec.lastError === "string" ? { lastError: rec.lastError } : {}),
		...(platforms ? { platforms } : {}),
		...(rec.platformSkipped === true ? { platformSkipped: true } : {}),
		...(typeof rec.platformReason === "string" ? { platformReason: rec.platformReason } : {}),
		...(rec.builtinSkipped === true ? { builtinSkipped: true } : {}),
		...(typeof rec.builtinReason === "string" ? { builtinReason: rec.builtinReason } : {}),
		...(missingEnvVars ? { missingEnvVars } : {}),
		...(authState ? { authState } : {}),
	};
}

function mcpToConnectorItem(server: RpcMcpServerInfo): BotConnectorItem {
	const transport: BotConnectorItem["transport"] =
		server.transport === "http" || server.transport === "sse" || server.transport === "stdio"
			? server.transport
			: "stdio";
	const lastError =
		typeof server.lastError === "string" && server.lastError.trim() ? server.lastError.trim() : undefined;
	const builtinReason =
		typeof server.builtinReason === "string" && server.builtinReason.trim() ? server.builtinReason.trim() : undefined;
	const platformReason =
		typeof server.platformReason === "string" && server.platformReason.trim()
			? server.platformReason.trim()
			: undefined;
	const missingEnvVars =
		Array.isArray(server.missingEnvVars) && server.missingEnvVars.length > 0 ? server.missingEnvVars : undefined;
	return {
		itemType: "mcp",
		id: server.name,
		name: server.name,
		description: server.url || server.command || `${transport.toUpperCase()} MCP`,
		enabled: server.enabled,
		installed: true,
		status: server.status,
		authState: server.authState ?? (server.authed ? "authorized" : "none"),
		...(lastError ? { lastError } : {}),
		...(server.builtinSkipped ? { builtinSkipped: true } : {}),
		...(builtinReason ? { builtinReason } : {}),
		...(server.platformSkipped ? { platformSkipped: true } : {}),
		...(platformReason ? { platformReason } : {}),
		...(missingEnvVars ? { missingEnvVars } : {}),
		transport,
		target: server.url || server.command,
		toolCount: server.toolCount,
		scope: server.scope,
	};
}

function parseActivation(value: unknown): "live" | "restart-required" | undefined {
	return value === "live" || value === "restart-required" ? value : undefined;
}

function parseMcpStatus(value: unknown): "connected" | "connecting" | "disconnected" | undefined {
	return value === "connected" || value === "connecting" || value === "disconnected" ? value : undefined;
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

const MEMORY_EDIT_SCHEMA_HINT =
	'Expected one of: { kind: "note", action: "add", text }, { kind: "note"|"lesson", action: "update", line, text, context? }, { kind: "note"|"lesson", action: "delete", line }, { kind: "source", action: "forget"|"restore", threadId }, or { kind: "erase" }.';

/**
 * Strictly validate an `omp_memory` `edit` payload against Core's `RpcMemoryEdit` discriminated union
 * before sending `edit_memory` RPC (preventing Core's switch statement from silently returning `{ ok: true }`
 * on mismatched shapes).
 */
export function validateRpcMemoryEdit(raw: unknown): RpcMemoryEdit {
	const rec = asRecord(raw);
	if (!rec) {
		throw new Error(`Invalid omp_memory edit payload: must be a JSON object. ${MEMORY_EDIT_SCHEMA_HINT}`);
	}
	const kind = rec.kind;
	if (kind === "erase") {
		return { kind: "erase" };
	}
	if (kind === "note" || kind === "lesson") {
		const action = rec.action;
		if (action === "add") {
			if (kind !== "note") {
				throw new Error(
					'Invalid omp_memory edit: lessons are captured by the agent and cannot use action="add" (only kind="note" supports add).',
				);
			}
			const text = typeof rec.text === "string" ? rec.text.trim() : "";
			if (!text) {
				throw new Error('Invalid omp_memory edit: non-empty "text" string is required for note add.');
			}
			return { kind: "note", action: "add", text };
		}
		if (action === "update") {
			const line = typeof rec.line === "string" ? rec.line : "";
			const text = typeof rec.text === "string" ? rec.text.trim() : "";
			if (!line.trim()) {
				throw new Error(`Invalid omp_memory edit: non-empty "line" string is required for ${kind} update.`);
			}
			if (!text) {
				throw new Error(`Invalid omp_memory edit: non-empty "text" string is required for ${kind} update.`);
			}
			if (rec.context !== undefined && typeof rec.context !== "string") {
				throw new Error(`Invalid omp_memory edit: optional "context" must be a string for ${kind} update.`);
			}
			return {
				kind,
				action: "update",
				line,
				text,
				...(typeof rec.context === "string" ? { context: rec.context } : {}),
			};
		}
		if (action === "delete") {
			const line = typeof rec.line === "string" ? rec.line : "";
			if (!line.trim()) {
				throw new Error(`Invalid omp_memory edit: non-empty "line" string is required for ${kind} delete.`);
			}
			return { kind, action: "delete", line };
		}
		throw new Error(
			`Invalid omp_memory edit.action (${JSON.stringify(action)}) for kind="${kind}". ${MEMORY_EDIT_SCHEMA_HINT}`,
		);
	}
	if (kind === "source") {
		const action = rec.action;
		if (action !== "forget" && action !== "restore") {
			throw new Error(
				`Invalid omp_memory edit.action (${JSON.stringify(action)}) for kind="source"; expected "forget" or "restore".`,
			);
		}
		const rawThreadId =
			typeof rec.threadId === "string"
				? rec.threadId.trim()
				: typeof rec.thread_id === "string"
					? rec.thread_id.trim()
					: "";
		if (!rawThreadId) {
			throw new Error('Invalid omp_memory edit: non-empty "threadId" string is required for kind="source".');
		}
		return { kind: "source", action, threadId: rawThreadId };
	}
	throw new Error(`Invalid omp_memory edit.kind (${JSON.stringify(kind)}). ${MEMORY_EDIT_SCHEMA_HINT}`);
}

export class OmpEcosystemBridge {
	readonly #deps: OmpBridgeDeps;
	#seededCatalogs = false;

	constructor(deps: OmpBridgeDeps) {
		this.#deps = deps;
	}

	#resolveRpcTimeout(command: RpcCommand, timeoutMs?: number): number {
		return timeoutMs ?? timeoutForCommand(command) ?? 30_000;
	}

	async #runRpc(command: RpcCommand, timeoutMs?: number): Promise<RpcResponse> {
		return await this.#deps.runRpc(command, this.#resolveRpcTimeout(command, timeoutMs));
	}

	async #safeRpc(command: RpcCommand, timeoutMs?: number): Promise<{ res: RpcResponse | null; error?: string }> {
		try {
			const res = await this.#runRpc(command, timeoutMs);
			if (!res.success) {
				return { res, error: res.error || `${command.type} failed` };
			}
			return { res };
		} catch (error) {
			return { res: null, error: error instanceof Error ? error.message : String(error) };
		}
	}

	async #syncOtherSidecars(): Promise<void> {
		const reload = this.#deps.reloadOtherSidecars;
		if (reload) await reload().catch(() => {});
	}

	#rpcFailure(
		res: RpcResponse,
		data: Record<string, unknown> | null,
		fallback: string,
		itemType?: "plugin" | "mcp",
	): BotConnectorActionResult {
		const err = (typeof data?.error === "string" && data.error) || (!res.success ? res.error : fallback);
		return {
			ok: false,
			...(itemType ? { itemType } : {}),
			message: err,
			error: err,
			...(!res.success && res.code ? { code: res.code } : {}),
		};
	}

	async #findRawMcpServer(name: string): Promise<RpcMcpServerInfo | undefined> {
		const lower = name.trim().toLowerCase();
		if (!lower) return undefined;
		const { res } = await this.#safeRpc({ type: "get_mcp_servers" }, 90_000);
		const servers = ((res?.success ? (res.data as RpcMcpServersResult | undefined)?.servers : undefined) ??
			[]) as RpcMcpServerInfo[];
		return servers.find(server => server.name.toLowerCase() === lower);
	}

	async refreshMcpItem(name: string): Promise<BotConnectorItem | undefined> {
		const matched = await this.#findRawMcpServer(name);
		return matched ? mcpToConnectorItem(matched) : undefined;
	}

	async refreshPluginItem(idOrName: string): Promise<BotConnectorItem | undefined> {
		const lower = idOrName.trim().toLowerCase();
		if (!lower) return undefined;
		const { res } = await this.#safeRpc({ type: "get_plugins" }, 60_000);
		const plugins = ((res?.success ? (res.data as RpcPluginsResult | undefined)?.plugins : undefined) ??
			[]) as RpcPluginInfo[];
		const exact = plugins.find(plugin => canonicalPluginId(plugin).toLowerCase() === lower);
		const matched = exact ?? plugins.find(plugin => plugin.name.toLowerCase() === lower);
		return matched ? pluginToConnectorItem(matched) : undefined;
	}

	async #removeMcpWithScopeFallback(
		id: string,
		explicitScope: "user" | "project" | undefined,
		preferredScope?: "user" | "project",
	): Promise<{ ok: true; scope: "user" | "project" } | { ok: false; error: string; code?: string }> {
		const primaryScope: "user" | "project" = explicitScope ?? preferredScope ?? "user";
		const res = await this.#runRpc({ type: "mcp_action", name: id, action: "remove", scope: primaryScope }, 120_000);
		const data = asRecord(res.data);
		if (res.success && data?.ok !== false) {
			return { ok: true, scope: primaryScope };
		}
		const err =
			(typeof data?.error === "string" && data.error) || (!res.success ? res.error : "Failed to remove MCP server.");
		const code = !res.success ? res.code : undefined;

		if (!explicitScope && MCP_NOT_FOUND_IN_CONFIG_RE.test(err)) {
			const fallbackScope: "user" | "project" = primaryScope === "user" ? "project" : "user";
			const retry = await this.#runRpc(
				{ type: "mcp_action", name: id, action: "remove", scope: fallbackScope },
				120_000,
			);
			const retryData = asRecord(retry.data);
			if (retry.success && retryData?.ok !== false) {
				return { ok: true, scope: fallbackScope };
			}
			const retryErr =
				(typeof retryData?.error === "string" && retryData.error) || (!retry.success ? retry.error : err);
			return { ok: false, error: retryErr, code: !retry.success ? retry.code : code };
		}

		return { ok: false, error: err, code };
	}

	async #buildMcpWriteResult(
		verb: "added" | "updated",
		name: string,
		rpcData: Record<string, unknown> | null,
	): Promise<BotConnectorActionResult> {
		void this.#syncOtherSidecars();
		const returnedServer = parseRpcMcpServerInfo(asRecord(rpcData?.server));
		const item = returnedServer ? mcpToConnectorItem(returnedServer) : await this.refreshMcpItem(name);
		const status = item?.status;
		const authRequired = isMcpAuthRequired(item);
		let message: string;
		if (status === "connected") {
			message = `MCP connector "${name}" ${verb} and connected.`;
		} else if (authRequired) {
			message = `MCP connector "${name}" ${verb} — authorization required.`;
		} else if (status) {
			message = item?.lastError
				? `MCP connector "${name}" ${verb} (${status}: ${item.lastError}).`
				: `MCP connector "${name}" ${verb} (${status}).`;
		} else {
			message = `MCP connector "${name}" ${verb}.`;
		}
		return {
			ok: true,
			itemType: "mcp",
			message,
			...(item ? { item } : {}),
			...(status ? { status } : {}),
			...(authRequired ? { authRequired: true } : {}),
		};
	}

	async searchConnectors(
		query = "",
		options?: { refresh?: boolean; limit?: number; allowSeed?: boolean },
	): Promise<BotConnectorSnapshot> {
		const trimmedQuery = query.trim();
		const [mcpCall, pluginsCall, marketsCall] = await Promise.all([
			this.#safeRpc({ type: "get_mcp_servers" }, 90_000),
			this.#safeRpc({ type: "get_plugins" }, 60_000),
			this.#safeRpc({ type: "get_marketplaces" }, 60_000),
		]);

		const coreErrors = [mcpCall.error, pluginsCall.error, marketsCall.error].filter((err): err is string =>
			Boolean(err),
		);
		let unavailableReason = coreErrors.length > 0 ? Array.from(new Set(coreErrors)).join("; ") : undefined;

		const mcpServers = ((mcpCall.res?.success
			? (mcpCall.res.data as RpcMcpServersResult | undefined)?.servers
			: undefined) ?? []) as RpcMcpServerInfo[];
		const installedPlugins = ((pluginsCall.res?.success
			? (pluginsCall.res.data as RpcPluginsResult | undefined)?.plugins
			: undefined) ?? []) as RpcPluginInfo[];
		let marketplaces = ((marketsCall.res?.success
			? (marketsCall.res.data as RpcMarketplacesResult | undefined)?.marketplaces
			: undefined) ?? []) as RpcMarketplaceInfo[];

		// Only seed official catalogs when explicitly requested (`allowSeed: true`),
		// and only mark seeding complete if at least one catalog actually succeeded.
		const shouldSeed = options?.allowSeed === true;
		const alreadySeeded = this.#deps.seededCatalogsState ? this.#deps.seededCatalogsState.done : this.#seededCatalogs;
		if (marketplaces.length === 0 && !alreadySeeded && shouldSeed && !marketsCall.error) {
			const seedResults = await Promise.allSettled(
				AUTO_SEED_CATALOGS.map(catalog =>
					this.#runRpc({ type: "marketplace_action", action: "add", source: catalog.source }, 300_000),
				),
			);
			const anySucceeded = seedResults.some(
				result =>
					result.status === "fulfilled" && result.value.success && asRecord(result.value.data)?.ok !== false,
			);
			const reloaded = await this.#safeRpc({ type: "get_marketplaces" }, 60_000);
			marketplaces = ((reloaded.res?.success
				? (reloaded.res.data as RpcMarketplacesResult | undefined)?.marketplaces
				: undefined) ?? []) as RpcMarketplaceInfo[];
			if (anySucceeded || marketplaces.length > 0) {
				this.#seededCatalogs = true;
				if (this.#deps.seededCatalogsState) this.#deps.seededCatalogsState.done = true;
			} else {
				const seedErrors = seedResults
					.map(result => {
						if (result.status === "rejected") {
							return result.reason instanceof Error ? result.reason.message : String(result.reason);
						}
						const data = asRecord(result.value.data);
						if (!result.value.success) return result.value.error;
						if (data?.ok === false && typeof data.error === "string") return data.error;
						return undefined;
					})
					.filter((err): err is string => Boolean(err));
				const seedSummary = Array.from(new Set([reloaded.error, ...seedErrors].filter(Boolean))).join("; ");
				if (seedSummary) {
					unavailableReason = unavailableReason ? `${unavailableReason}; ${seedSummary}` : seedSummary;
				}
			}
		}

		if (options?.refresh && marketplaces.length > 0) {
			await mapWithConcurrency(marketplaces, 6, m =>
				this.#safeRpc({ type: "marketplace_action", action: "update", marketplace: m.name }, 300_000),
			);
		}

		// Dedupe catalog entries by qualified `${name}@${marketplace}` so same-named plugins
		// from different marketplaces remain independently selectable.
		const availableByKey = new Map<string, { marketplace: RpcMarketplaceInfo; info: RpcMarketplacePluginInfo }>();
		const availableByName = new Map<string, { marketplace: RpcMarketplaceInfo; info: RpcMarketplacePluginInfo }>();
		if (marketplaces.length > 0) {
			const listings = await mapWithConcurrency(marketplaces, 6, async marketplace => {
				const { res } = await this.#safeRpc(
					{ type: "marketplace_action", action: "list_available", marketplace: marketplace.name },
					60_000,
				);
				const data = res?.success ? (res.data as MarketplaceActionData | undefined) : undefined;
				return { marketplace, plugins: Array.isArray(data?.plugins) ? data.plugins : [] };
			});
			for (const { marketplace, plugins } of listings) {
				const lowerMarket = marketplace.name.toLowerCase();
				for (const info of plugins) {
					const lowerName = info.name.toLowerCase();
					const qualifiedKey = `${lowerName}@${lowerMarket}`;
					if (!availableByKey.has(qualifiedKey)) {
						availableByKey.set(qualifiedKey, { marketplace, info });
					}
					if (!availableByName.has(lowerName)) {
						availableByName.set(lowerName, { marketplace, info });
					}
				}
			}
		}

		const installedById = new Map<string, RpcPluginInfo>();
		for (const plugin of installedPlugins) {
			const id = canonicalPluginId(plugin);
			installedById.set(id.toLowerCase(), plugin);
		}

		const items: BotConnectorItem[] = [];
		for (const server of mcpServers) {
			items.push(mcpToConnectorItem(server));
		}

		const seenPluginKeys = new Set<string>();
		for (const plugin of installedPlugins) {
			const id = canonicalPluginId(plugin);
			const lowerId = id.toLowerCase();
			const sourceType = inferPluginSourceType(plugin);
			seenPluginKeys.add(lowerId);
			if (sourceType === "marketplace" && plugin.marketplace?.trim()) {
				seenPluginKeys.add(`${plugin.name.toLowerCase()}@${plugin.marketplace.trim().toLowerCase()}`);
			}
			const qualifiedLookup =
				sourceType === "marketplace" && plugin.marketplace?.trim()
					? availableByKey.get(`${plugin.name.toLowerCase()}@${plugin.marketplace.trim().toLowerCase()}`)
					: undefined;
			const catalogEntry =
				qualifiedLookup ??
				(sourceType === "marketplace" && !plugin.marketplace?.trim()
					? availableByName.get(plugin.name.toLowerCase())
					: undefined);
			items.push(pluginToConnectorItem(plugin, catalogEntry));
		}

		for (const [qualifiedKey, { marketplace, info }] of availableByKey.entries()) {
			if (seenPluginKeys.has(qualifiedKey)) continue;
			const matchedInstalled = installedById.get(qualifiedKey);
			const id = `${info.name}@${marketplace.name}`;
			items.push({
				itemType: "plugin",
				id,
				name: info.displayName || info.name,
				description: info.description,
				marketplace: marketplace.name,
				sourceType: "marketplace",
				source: marketplace.source,
				logoOwner: pluginLogoOwner(info, marketplace.source) ?? undefined,
				category: info.category,
				version: info.version,
				installed: Boolean(matchedInstalled || info.installed),
				enabled: matchedInstalled ? matchedInstalled.enabled : Boolean(info.installed),
			});
		}

		const terms = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
		const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));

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
			...(unavailableReason ? { unavailableReason } : {}),
		};
	}

	async runConnectorAction(input: BotConnectorActionInput): Promise<BotConnectorActionResult> {
		const id = input.id.trim();
		const allowEmptyId = input.itemType === "mcp" && input.action === "test" && Boolean(input.mcpConfig);
		if (!id && !allowEmptyId) {
			return { ok: false, message: "Connector id is required.", error: "Connector id is required." };
		}

		try {
			if (input.itemType === "plugin") {
				const atIdx = id.lastIndexOf("@");
				let pluginName = atIdx > 0 ? id.slice(0, atIdx) : id;
				let marketplace = input.marketplace?.trim() || (atIdx > 0 ? id.slice(atIdx + 1) : undefined);
				let isNpmPlugin = marketplace?.toLowerCase() === "npm";
				let isBuiltinPlugin = marketplace?.toLowerCase() === "builtin";
				let resolvedId = marketplace && !isNpmPlugin && !isBuiltinPlugin ? `${pluginName}@${marketplace}` : id;
				let resolvedScope = input.scope;

				// For bare plugin ids (no `@` and no explicit marketplace), disambiguate live MCP servers
				// vs installed marketplace/npm/builtin plugins before calling Core RPCs.
				if (
					atIdx <= 0 &&
					!marketplace &&
					(input.action === "enable" ||
						input.action === "disable" ||
						input.action === "uninstall" ||
						input.action === "upgrade")
				) {
					const lower = id.toLowerCase();
					const pluginsCall = await this.#safeRpc({ type: "get_plugins" }, 60_000);
					const installedPlugins = ((pluginsCall.res?.success
						? (pluginsCall.res.data as RpcPluginsResult | undefined)?.plugins
						: undefined) ?? []) as RpcPluginInfo[];
					const matches = installedPlugins.filter(
						plugin => canonicalPluginId(plugin).toLowerCase() === lower || plugin.name.toLowerCase() === lower,
					);

					if (
						matches.length === 0 &&
						(input.action === "enable" || input.action === "disable" || input.action === "uninstall")
					) {
						const liveMcp = await this.refreshMcpItem(id);
						if (liveMcp) {
							return await this.runConnectorAction({
								...input,
								itemType: "mcp",
								id: liveMcp.id,
							});
						}
					} else if (matches.length > 1) {
						const choices = matches.map(canonicalPluginId).join(", ");
						const msg = `Multiple installed plugins match "${id}": ${choices}. Specify the full "name@marketplace" id.`;
						return { ok: false, itemType: "plugin", code: "ambiguous_plugin", message: msg, error: msg };
					} else if (matches.length === 1) {
						const matched = matches[0]!;
						const matchedSource = inferPluginSourceType(matched);
						resolvedScope ??= matched.scope;
						if (matchedSource === "npm") {
							isNpmPlugin = true;
							pluginName = matched.name;
							marketplace = "npm";
							resolvedId = matched.name;
						} else if (matchedSource === "builtin") {
							isBuiltinPlugin = true;
							pluginName = matched.name;
							marketplace = "builtin";
							resolvedId = canonicalPluginId(matched);
						} else {
							pluginName = matched.name;
							marketplace = matched.marketplace || undefined;
							resolvedId = canonicalPluginId(matched);
						}
					}
				}

				if (input.action === "install" || input.action === "uninstall" || input.action === "upgrade") {
					if (isNpmPlugin && (input.action === "uninstall" || input.action === "upgrade")) {
						const msg = `Plugin "${pluginName}" is installed via npm and cannot be ${input.action}ed via marketplace actions.`;
						return { ok: false, itemType: "plugin", code: "npm_plugin_unsupported", message: msg, error: msg };
					}
					if (isBuiltinPlugin && (input.action === "uninstall" || input.action === "upgrade")) {
						const msg = `Plugin "${pluginName}" is built-in and cannot be ${input.action}ed via marketplace actions.`;
						return {
							ok: false,
							itemType: "plugin",
							code: "builtin_plugin_unsupported",
							message: msg,
							error: msg,
						};
					}
					const res = await this.#runRpc(
						{
							type: "marketplace_action",
							action: input.action,
							plugin: pluginName,
							...(marketplace ? { marketplace } : {}),
							...(resolvedScope ? { scope: resolvedScope } : {}),
						},
						300_000,
					);
					const data = asRecord(res.data);
					if (!res.success || data?.ok === false) {
						return this.#rpcFailure(res, data, "Action failed.", "plugin");
					}
					const activation = parseActivation(data?.activation);
					const restartRequired = activation === "restart-required";
					void this.#syncOtherSidecars();
					const item = input.action === "uninstall" ? undefined : await this.refreshPluginItem(resolvedId);
					const message = restartRequired
						? `Plugin ${resolvedId} ${input.action} succeeded (restart required to take effect).`
						: `Plugin ${resolvedId} ${input.action} succeeded.`;
					return {
						ok: true,
						itemType: "plugin",
						message,
						...(item ? { item } : {}),
						...(activation ? { activation } : {}),
						restartRequired,
					};
				}

				if (input.action === "enable" || input.action === "disable") {
					const enabled = input.action === "enable";
					const pluginIdForRpc = isNpmPlugin ? pluginName : resolvedId;
					const res = await this.#runRpc(
						{
							type: "set_plugin_enabled",
							pluginId: pluginIdForRpc,
							enabled,
							scope: resolvedScope ?? "user",
						},
						120_000,
					);
					if (!res.success) {
						return this.#rpcFailure(res, null, "Action failed.", "plugin");
					}
					const data = asRecord(res.data);
					const activation = parseActivation(data?.activation);
					const restartRequired = activation === "restart-required";
					void this.#syncOtherSidecars();
					const item = await this.refreshPluginItem(pluginIdForRpc);
					const verb = enabled ? "enabled" : "disabled";
					const message = restartRequired
						? `Plugin ${pluginIdForRpc} ${verb} (restart required to take effect).`
						: `Plugin ${pluginIdForRpc} ${verb}.`;
					return {
						ok: true,
						itemType: "plugin",
						message,
						...(item ? { item } : {}),
						...(activation ? { activation } : {}),
						restartRequired,
					};
				}

				return {
					ok: false,
					itemType: "plugin",
					message: `Unsupported plugin action: ${input.action}`,
					error: `Unsupported plugin action: ${input.action}`,
				};
			}

			// MCP server connector actions
			if (input.action === "add_mcp") {
				const nameError = validateMcpServerName(id);
				if (nameError) {
					const message = MCP_NAME_ERROR_MESSAGES[nameError];
					return { ok: false, itemType: "mcp", message, error: message, code: "mcp_name_invalid" };
				}
				const cfg = input.mcpConfig;
				if (!cfg) {
					return {
						ok: false,
						itemType: "mcp",
						message: "mcpConfig is required for add_mcp.",
						error: "mcpConfig is required.",
					};
				}
				const built = toRpcMcpServerInput(cfg);
				if (!built.ok) {
					return {
						ok: false,
						itemType: "mcp",
						message: built.error,
						error: built.error,
						...(built.code ? { code: built.code } : {}),
					};
				}
				const res = await this.#runRpc(
					{ type: "mcp_add", name: id, config: built.config, scope: input.scope ?? "user" },
					120_000,
				);
				const data = asRecord(res.data);
				if (!res.success || data?.ok === false) {
					return this.#rpcFailure(res, data, "Failed to add MCP server.", "mcp");
				}
				return await this.#buildMcpWriteResult("added", id, data);
			}

			if (input.action === "update_mcp") {
				const cfg = input.mcpConfig;
				if (!cfg) {
					return {
						ok: false,
						itemType: "mcp",
						message: "mcpConfig is required for update_mcp.",
						error: "mcpConfig is required.",
					};
				}
				const targetName = input.targetId?.trim() || id;
				const targetNameError = validateMcpServerName(targetName);
				if (targetNameError) {
					const message = MCP_NAME_ERROR_MESSAGES[targetNameError];
					return { ok: false, itemType: "mcp", message, error: message, code: "mcp_name_invalid" };
				}
				const built = toRpcMcpServerInput(cfg);
				if (!built.ok) {
					return {
						ok: false,
						itemType: "mcp",
						message: built.error,
						error: built.error,
						...(built.code ? { code: built.code } : {}),
					};
				}

				const isRename = targetName.toLowerCase() !== id.toLowerCase();

				// Prefer Core's atomic `mcp_update` RPC (locked in-place replace or add-first rename, preserving OAuth state).
				// Fall back to the legacy remove+add path only when talking to an older sidecar that lacks `mcp_update`.
				const atomicRes = await this.#runRpc(
					{
						type: "mcp_update",
						name: id,
						config: built.config,
						...(input.scope ? { scope: input.scope } : {}),
						...(isRename ? { targetName } : {}),
					},
					120_000,
				);
				const atomicData = asRecord(atomicRes.data);
				if (atomicRes.success && atomicData?.updated === true) {
					return await this.#buildMcpWriteResult("updated", targetName, atomicData);
				}
				const atomicUnsupported = !atomicRes.success && UNKNOWN_RPC_COMMAND_RE.test(atomicRes.error ?? "");
				if (!atomicUnsupported) {
					return this.#rpcFailure(atomicRes, atomicData, "Failed to update MCP server.", "mcp");
				}

				const existingRaw = await this.#findRawMcpServer(id);

				if (isRename) {
					// Rename safely: add the new server FIRST so a failed mcp_add never deletes the original config.
					const addScope: "user" | "project" = input.scope ?? existingRaw?.scope ?? "user";
					const addRes = await this.#runRpc(
						{ type: "mcp_add", name: targetName, config: built.config, scope: addScope },
						120_000,
					);
					const addData = asRecord(addRes.data);
					if (!addRes.success || addData?.ok === false) {
						return this.#rpcFailure(addRes, addData, "Failed to update MCP server.", "mcp");
					}
					const removed = await this.#removeMcpWithScopeFallback(id, input.scope, existingRaw?.scope);
					const writeResult = await this.#buildMcpWriteResult("updated", targetName, addData);
					if (!removed.ok) {
						return {
							...writeResult,
							message: `${writeResult.message} (Warning: failed to remove previous entry "${id}": ${removed.error})`,
						};
					}
					return writeResult;
				}

				// In-place update: capture full raw backup (when available) before removing so a failed mcp_add can restore the previous entry.
				const primaryScope: "user" | "project" = input.scope ?? existingRaw?.scope ?? "user";
				let primaryRawBackup: RpcMcpServerInput | null = null;
				let fallbackRawBackup: RpcMcpServerInput | null = null;
				if (this.#deps.readRawMcpConfig) {
					primaryRawBackup = await this.#deps.readRawMcpConfig(id, primaryScope).catch(() => null);
					if (!input.scope && !primaryRawBackup) {
						const altScope: "user" | "project" = primaryScope === "user" ? "project" : "user";
						fallbackRawBackup = await this.#deps.readRawMcpConfig(id, altScope).catch(() => null);
					}
				}
				const removed = await this.#removeMcpWithScopeFallback(id, input.scope, existingRaw?.scope);
				if (!removed.ok) {
					return {
						ok: false,
						itemType: "mcp",
						message: removed.error,
						error: removed.error,
						...(removed.code ? { code: removed.code } : {}),
					};
				}

				const fullBackupConfig = removed.scope === primaryScope ? primaryRawBackup : fallbackRawBackup;
				const backupConfig = fullBackupConfig ?? rawMcpServerToBackupInput(existingRaw);
				const hasFullBackup = fullBackupConfig !== null;

				let addErr: string | null = null;
				let addCode: string | undefined;
				let addData: Record<string, unknown> | null = null;
				try {
					const res = await this.#runRpc(
						{ type: "mcp_add", name: targetName, config: built.config, scope: removed.scope },
						120_000,
					);
					addData = asRecord(res.data);
					if (!res.success || addData?.ok === false) {
						addErr =
							(typeof addData?.error === "string" && addData.error) ||
							(!res.success ? res.error : "Failed to update MCP server.");
						addCode = !res.success ? res.code : undefined;
					}
				} catch (error) {
					addErr = error instanceof Error ? error.message : String(error);
				}

				if (addErr !== null) {
					let restored = false;
					if (backupConfig) {
						const restoreRes = await this.#safeRpc(
							{ type: "mcp_add", name: id, config: backupConfig, scope: removed.scope },
							120_000,
						);
						restored = Boolean(restoreRes.res?.success && asRecord(restoreRes.res.data)?.ok !== false);
					}
					const message = restored
						? hasFullBackup
							? `${addErr} Restored previous "${id}" MCP config.`
							: `${addErr} Restored previous "${id}" MCP command/URL; args, env and headers may need re-entry.`
						: backupConfig
							? hasFullBackup
								? `${addErr} (Warning: failed to restore previous "${id}" MCP config.)`
								: `${addErr} (Warning: failed to restore previous "${id}" MCP command/URL; args, env and headers may need re-entry.)`
							: addErr;
					return {
						ok: false,
						itemType: "mcp",
						message,
						error: addErr,
						...(addCode ? { code: addCode } : {}),
					};
				}
				return await this.#buildMcpWriteResult("updated", targetName, addData);
			}

			if (input.action === "cancel_reauth") {
				const res = await this.#runRpc({ type: "mcp_reauth_cancel", name: id });
				if (!res.success) {
					return this.#rpcFailure(res, null, "Failed to cancel authorization.", "mcp");
				}
				const data = asRecord(res.data);
				const cancelled = data?.cancelled === true;
				return {
					ok: true,
					itemType: "mcp",
					message: cancelled
						? `Cancelled authorization for MCP connector "${id}".`
						: `No active authorization to cancel for MCP connector "${id}".`,
				};
			}

			if (input.action === "reauth") {
				const res = await this.#runRpc({ type: "mcp_reauth", name: id }, 660_000);
				const data = asRecord(res.data);
				if (!res.success || data?.ok === false) {
					const failure = this.#rpcFailure(res, data, "Authorization failed.", "mcp");
					if (!failure.code && isMcpNoOAuthError(failure.error)) {
						return { ...failure, code: "oauth_not_required" };
					}
					return failure;
				}
				void this.#syncOtherSidecars();
				const item = await this.refreshMcpItem(id);
				const status = item?.status;
				const authRequired = isMcpAuthRequired(item);
				const message = authRequired
					? `MCP connector "${id}" still requires authorization.`
					: `MCP connector "${id}" authorized.`;
				return {
					ok: true,
					itemType: "mcp",
					message,
					...(item ? { item } : {}),
					...(status ? { status } : {}),
					...(authRequired ? { authRequired: true } : {}),
				};
			}

			if (input.action === "test") {
				const startedAt = Date.now();
				let testCommand: RpcCommand;
				let inlineTransport: "stdio" | "http" | "sse" | undefined;
				if (input.mcpConfig) {
					const built = toRpcMcpServerInput(input.mcpConfig);
					if (!built.ok) {
						return {
							ok: false,
							itemType: "mcp",
							message: built.error,
							error: built.error,
							durationMs: 0,
							...(built.code ? { code: built.code } : {}),
						};
					}
					inlineTransport = built.config.transport;
					testCommand = { type: "mcp_test", config: built.config };
				} else {
					testCommand = { type: "mcp_test", name: id };
				}
				const res = await this.#runRpc(testCommand, 120_000);
				const durationMs = Math.max(0, Date.now() - startedAt);
				const data = asRecord(res.data);
				if (!res.success || data?.ok === false) {
					const failure = this.#rpcFailure(res, data, "Connection test failed.", "mcp");
					const authRequired = isMcpAuthRequired(
						inlineTransport ? { transport: inlineTransport } : undefined,
						failure.error,
					);
					return {
						...failure,
						durationMs,
						...(authRequired ? { authRequired: true } : {}),
					};
				}
				const toolNames = Array.isArray(data?.toolNames)
					? data.toolNames.filter((name): name is string => typeof name === "string" && name.length > 0)
					: undefined;
				const toolCount =
					typeof data?.toolCount === "number" ? data.toolCount : toolNames ? toolNames.length : undefined;
				const label = id || "inline config";
				return {
					ok: true,
					itemType: "mcp",
					message:
						toolCount !== undefined
							? `MCP "${label}" healthy (${toolCount} tools).`
							: `MCP "${label}" connection healthy.`,
					toolNames,
					durationMs,
				};
			}

			if (input.action === "remove_mcp" || input.action === "uninstall") {
				const removed = await this.#removeMcpWithScopeFallback(id, input.scope);
				if (!removed.ok) {
					return {
						ok: false,
						itemType: "mcp",
						message: removed.error,
						error: removed.error,
						...(removed.code ? { code: removed.code } : {}),
					};
				}
				void this.#syncOtherSidecars();
				return { ok: true, itemType: "mcp", message: `MCP connector "${id}" removed.` };
			}

			const mcpActionMap: Partial<Record<BotConnectorActionInput["action"], "enable" | "disable" | "reconnect">> = {
				connect: "enable",
				enable: "enable",
				disconnect: "disable",
				disable: "disable",
				reconnect: "reconnect",
			};
			const mapped = mcpActionMap[input.action];
			if (!mapped) {
				return {
					ok: false,
					itemType: "mcp",
					message: `Unsupported MCP action: ${input.action}`,
					error: `Unsupported MCP action: ${input.action}`,
				};
			}
			const res = await this.#runRpc({ type: "mcp_action", name: id, action: mapped, scope: input.scope }, 120_000);
			const data = asRecord(res.data);
			if (!res.success || data?.ok === false) {
				if (mapped === "reconnect" || mapped === "enable") {
					const current = await this.refreshMcpItem(id);
					const isBuiltin = current?.builtinSkipped === true;
					const legacyShadowedExa =
						current?.builtinSkipped === undefined &&
						!current?.lastError &&
						!current?.missingEnvVars?.length &&
						isShadowedDefaultExaMcp(id, current?.target);
					if (isBuiltin || legacyShadowedExa) {
						const code = isShadowedDefaultExaMcp(id, current?.target)
							? "native_exa_shadowed"
							: "builtin_shadowed";
						const reason = current?.builtinReason || NATIVE_EXA_SHADOWED_ERROR;
						return {
							ok: false,
							itemType: "mcp",
							code,
							message: reason,
							error: reason,
							...(current ? { item: current } : {}),
						};
					}
				}
				return this.#rpcFailure(res, data, "MCP action failed.", "mcp");
			}
			void this.#syncOtherSidecars();
			const item = await this.refreshMcpItem(id);
			const status = item?.status ?? parseMcpStatus(data?.status);
			const authRequired = isMcpAuthRequired(item);
			if (mapped === "enable" && status === "disconnected") {
				const isBuiltin = item?.builtinSkipped === true;
				const legacyShadowedExa =
					item?.builtinSkipped === undefined &&
					!item?.lastError &&
					!item?.missingEnvVars?.length &&
					isShadowedDefaultExaMcp(id, item?.target);
				if (isBuiltin || legacyShadowedExa) {
					const code = isShadowedDefaultExaMcp(id, item?.target) ? "native_exa_shadowed" : "builtin_shadowed";
					const reason = item?.builtinReason || NATIVE_EXA_SHADOWED_ERROR;
					return {
						ok: false,
						itemType: "mcp",
						code,
						message: reason,
						error: reason,
						...(item ? { item } : {}),
						status,
					};
				}
			}
			let message = `MCP connector "${id}" ${mapped} succeeded.`;
			if (mapped === "enable") {
				if (status === "connected") message = `MCP connector "${id}" connected.`;
				else if (authRequired) message = `MCP connector "${id}" enabled — authorization required.`;
				else if (status) message = `MCP connector "${id}" enabled (${status}).`;
			}
			return {
				ok: true,
				itemType: "mcp",
				message,
				...(item ? { item } : {}),
				...(status ? { status } : {}),
				...(authRequired ? { authRequired: true } : {}),
			};
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return { ok: false, itemType: input.itemType, message: msg, error: msg };
		}
	}

	async queryModels(action: "list" | "providers" | "roles" | "usage"): Promise<unknown> {
		switch (action) {
			case "providers": {
				const res = await this.#runRpc({ type: "get_providers" }, 60_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "roles": {
				const res = await this.#runRpc({ type: "get_model_roles" }, 60_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "usage": {
				const res = await this.#runRpc({ type: "get_usage" }, 60_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			default: {
				const res = await this.#runRpc({ type: "get_available_models" }, 60_000);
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
		action: "overview" | "report" | "skills" | "activity" | "update" | "edit",
		params?: { cwd?: string; edit?: RpcMemoryEdit | unknown; minIdleMinutes?: number },
	): Promise<unknown> {
		switch (action) {
			case "report": {
				const res = await this.#runRpc({ type: "get_memory_report" }, 120_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "skills": {
				const res = await this.#runRpc({ type: "get_skills" }, 60_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "activity": {
				const res = await this.#runRpc({ type: "get_memory_activity", cwd: params?.cwd }, 60_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "update": {
				const minIdleMinutes =
					typeof params?.minIdleMinutes === "number" &&
					Number.isFinite(params.minIdleMinutes) &&
					params.minIdleMinutes >= 0
						? Math.floor(params.minIdleMinutes)
						: undefined;
				const res = await this.#runRpc(
					{
						type: "update_memory",
						cwd: params?.cwd,
						...(minIdleMinutes !== undefined ? { minIdleMinutes } : {}),
					},
					120_000,
				);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			case "edit": {
				if (!params?.edit) throw new Error(`edit payload is required for memory edit. ${MEMORY_EDIT_SCHEMA_HINT}`);
				const validatedEdit = validateRpcMemoryEdit(params.edit);
				const res = await this.#runRpc({ type: "edit_memory", cwd: params.cwd, edit: validatedEdit }, 120_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
			default: {
				const res = await this.#runRpc({ type: "get_memory_overview", cwd: params?.cwd }, 120_000);
				if (!res.success) throw new Error(res.error);
				return res.data;
			}
		}
	}

	#scrubSessionText(text: string): string {
		const base = redactBotSecrets(text);
		return this.#deps.redactText ? this.#deps.redactText(base) : base;
	}

	async querySessions(
		action: "list" | "search" | "read",
		params?: { query?: string; cwd?: string; sessionPath?: string; limit?: number },
	): Promise<unknown> {
		const limit = Math.max(1, Math.min(params?.limit ?? 20, 60));
		if (action === "list") {
			if (!this.#deps.listSessions) throw new Error("Session index is unavailable.");
			const all = await this.#deps.listSessions("global");
			const cwdFilter = params?.cwd?.trim().replace(/[\\/]+$/, "");
			const filtered = cwdFilter
				? all.filter(
						s => s.cwd === cwdFilter || s.cwd.startsWith(`${cwdFilter}/`) || s.cwd.startsWith(`${cwdFilter}\\`),
					)
				: all;
			return {
				total: filtered.length,
				sessions: filtered.slice(0, limit).map(s => {
					const cleanFirst = s.firstMessage ? this.#scrubSessionText(s.firstMessage) : undefined;
					const cleanTitle = s.title
						? this.#scrubSessionText(s.title)
						: cleanFirst?.slice(0, 80) || path.basename(s.path);
					return {
						id: s.id,
						path: s.path,
						title: cleanTitle,
						cwd: s.cwd,
						model: s.model,
						kind: s.kind ?? "agent",
						messageCount: s.messageCount,
						modified: s.modified,
						firstMessage: cleanFirst?.slice(0, 160),
					};
				}),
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
						results: res.results.slice(0, limit).map(item => ({
							...item,
							title: typeof item.title === "string" ? this.#scrubSessionText(item.title) : item.title,
							hits: item.hits.map(hit => ({
								...hit,
								snippet: this.#scrubSessionText(hit.snippet),
							})),
						})),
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
						const cleanFirst = info?.firstMessage ? this.#scrubSessionText(info.firstMessage) : undefined;
						const cleanTitle = info?.title
							? this.#scrubSessionText(info.title)
							: cleanFirst?.slice(0, 80) || path.basename(p);
						return {
							sessionPath: p,
							title: cleanTitle,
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
			if (!stat.isFile()) {
				throw new Error("Session path must point to a file.");
			}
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
					const scrubbed = this.#scrubSessionText(body);
					turns.push({
						role,
						text: scrubbed.length > MAX_TURN_CHARS ? `${scrubbed.slice(0, MAX_TURN_CHARS)}…` : scrubbed,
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
