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

export async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index]!);
		}
	});
	await Promise.all(workers);
	return results;
}
