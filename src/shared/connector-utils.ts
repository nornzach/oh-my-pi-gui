import type { BotConnectorActionInput, BotConnectorItem } from "./bot-protocol";
import type { RpcMcpServerInput } from "./rpc-types";

/**
 * Server-name alphabet — MUST match the agent's validateServerName regex, allowing
 * plugin-namespaced colons ("cloudflare:cloudflare-api") and single internal spaces ("MaaS Slack").
 */
export const MCP_SERVER_NAME_PATTERN = /^[a-zA-Z0-9_.:-]+(?: [a-zA-Z0-9_.:-]+)*$/;
export const MCP_SERVER_NAME_MAX = 100;

export type McpNameError = "empty" | "tooLong" | "invalidChars";

export function validateMcpServerName(name: string): McpNameError | undefined {
	if (!name) return "empty";
	if (name.length > MCP_SERVER_NAME_MAX) return "tooLong";
	if (!MCP_SERVER_NAME_PATTERN.test(name)) return "invalidChars";
	return undefined;
}

/** http(s) only — anything else the agent would reject on connect. */
export function isValidMcpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

export function inferMcpTransport(
	explicit: "stdio" | "http" | "sse" | undefined,
	url: string | undefined,
	command: string | undefined,
): "stdio" | "http" | "sse" {
	return explicit ?? (command && !url ? "stdio" : url ? "http" : "stdio");
}

export function isConnectorActive(item: BotConnectorItem): boolean {
	if (item.itemType === "mcp") {
		return item.status === "connected" && item.enabled !== false;
	}
	return Boolean(item.installed) && item.enabled !== false;
}

export function scoreConnectorMatch(item: BotConnectorItem, terms: string[]): number {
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

export function toConnectorMcpConfig(config: RpcMcpServerInput): NonNullable<BotConnectorActionInput["mcpConfig"]> {
	return {
		type: config.transport,
		...(config.url ? { url: config.url } : {}),
		...(config.command ? { command: config.command } : {}),
		...(config.args && config.args.length > 0 ? { args: config.args } : {}),
		...(config.headers && Object.keys(config.headers).length > 0 ? { headers: config.headers } : {}),
		...(config.env && Object.keys(config.env).length > 0 ? { env: config.env } : {}),
		...(config.platforms && config.platforms.length > 0 ? { platforms: config.platforms } : {}),
		...(config.timeoutMs !== undefined ? { timeout: config.timeoutMs } : {}),
	};
}

export const MCP_AUTH_ERROR_RE =
	/\b401\b|unauthorized|auth(?:orization)?\s+required|oauth\s+(?:flow|authorization|login|token)|authorization code/i;

const STATIC_API_KEY_ERROR_RE = /\b(?:api[_ -]?key|x-api-key)\b/i;

export const MCP_NO_OAUTH_ERROR_RE = /without oauth|reauthorization is not required|no oauth to reauthorize/i;

const EXA_MCP_URL_RE = /mcp\.exa\.ai/i;

function looksLikeOAuthErrorText(text: string): boolean {
	if (!MCP_AUTH_ERROR_RE.test(text)) return false;
	if (STATIC_API_KEY_ERROR_RE.test(text) && !/oauth|resource_metadata/i.test(text)) return false;
	return true;
}

export function isMcpAuthRequired(
	item: Pick<BotConnectorItem, "authState" | "lastError" | "transport"> | undefined,
	errorText?: string,
): boolean {
	if (item?.transport === "stdio") return false;
	if (item?.authState === "required" || item?.authState === "expired") return true;
	if (item?.authState === "authorized") return false;
	if (item?.lastError && looksLikeOAuthErrorText(item.lastError)) return true;
	if (errorText && looksLikeOAuthErrorText(errorText)) return true;
	return false;
}

/**
 * Merge an authoritative fresh connector snapshot over a previous/cached row.
 * Ephemeral MCP diagnostic fields MUST be overwritten from `fresh` (including
 * clearing them when absent on `fresh`) so resolved errors, missing env vars,
 * or cleared built-in/platform drops never linger across state transitions.
 */
export function mergeAuthoritativeConnectorItem(
	prev: BotConnectorItem | undefined,
	fresh: BotConnectorItem,
): BotConnectorItem {
	const definedFresh: Partial<BotConnectorItem> = {};
	for (const [key, value] of Object.entries(fresh) as Array<
		[keyof BotConnectorItem, BotConnectorItem[keyof BotConnectorItem]]
	>) {
		if (value !== undefined) {
			(definedFresh as Record<string, unknown>)[key] = value;
		}
	}
	const merged: BotConnectorItem = {
		...prev,
		...definedFresh,
		itemType: fresh.itemType,
		id: fresh.id,
		name:
			fresh.itemType === "plugin" && prev?.name && prev.name.toLowerCase() === fresh.name.toLowerCase()
				? prev.name
				: fresh.name,
		proposedMcp: undefined,
	};
	if (fresh.itemType === "mcp") {
		merged.lastError = fresh.lastError;
		merged.builtinSkipped = fresh.builtinSkipped;
		merged.builtinReason = fresh.builtinReason;
		merged.platformSkipped = fresh.platformSkipped;
		merged.platformReason = fresh.platformReason;
		merged.missingEnvVars = fresh.missingEnvVars;
		merged.authState = fresh.authState;
	}
	return merged;
}

export function isMcpNoOAuthError(errorText?: string): boolean {
	return Boolean(errorText && MCP_NO_OAUTH_ERROR_RE.test(errorText));
}

/**
 * Mirrors OMP Core's `filterExaMCPServers`: default Exa MCP configs (named `exa`
 * or targeting `mcp.exa.ai` without extra non-native `?tools=...` parameters) are
 * skipped because OMP's built-in Exa integration already covers `web_search_exa`.
 */
export function isShadowedDefaultExaMcp(name: string, target?: string): boolean {
	const isExaName = name.trim().toLowerCase() === "exa";
	const trimmedTarget = target?.trim() ?? "";
	const isExaUrl = Boolean(trimmedTarget && EXA_MCP_URL_RE.test(trimmedTarget));
	if (!isExaName && !isExaUrl) return false;
	if (trimmedTarget) {
		try {
			const parsed = new URL(trimmedTarget);
			const rawTools = parsed.searchParams.get("tools");
			if (rawTools) {
				const requested = rawTools
					.split(",")
					.map(tool => tool.trim().toLowerCase())
					.filter(Boolean);
				if (requested.some(tool => tool !== "web_search_exa")) return false;
			}
		} catch {
			// Non-URL target (e.g. stdio command): fall through to name check.
		}
	}
	return true;
}

export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const concurrency = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]!);
		}
	});
	await Promise.all(workers);
	return results;
}
