/**
 * Transport-agnostic tracker for connector OAuth extension-UI flows, shared by
 * the local-bot (sidecar) and bot-host (container exec session) runtimes.
 *
 * Owns pending manual-code inputs, recent `open_url` requests (64-entry cap,
 * 15-minute TTL), out-of-order URL backfill, reauth connector tracking, and
 * `oauth.pending` / `oauth.url` / `oauth.resolved` event emission. Transports
 * are opaque handles; adapters wire them to the runtime's side channel, event
 * bus, browser opening, and `mcp_reauth_cancel` RPC.
 */
import type { BotEvent } from "../bot-protocol";
import type { ExtensionUIRequest } from "../rpc-types";

const MAX_RECENT_OPEN_URLS = 64;
const OAUTH_ENTRY_TTL_MS = 15 * 60_000;

export function isOAuthInputRequest(
	request: ExtensionUIRequest,
): request is Extract<ExtensionUIRequest, { method: "input" }> {
	return (
		request.method === "input" &&
		(request.authCodeFor !== undefined ||
			request.loginPromptFor !== undefined ||
			/oauth|authorization code/i.test(request.title ?? ""))
	);
}

export interface ConnectorOAuthUiResponse {
	id: string;
	value?: string;
	cancelled?: boolean;
}

export interface ConnectorOAuthAdapters<TTransport> {
	sendUiResponse(transport: TTransport, response: ConnectorOAuthUiResponse): void;
	emit(event: BotEvent): void;
	/** Runtime-specific side effects after an http(s) `oauth.url` event (open browser, log, ...). */
	openUrl?(botId: string, url: string): void;
	cancelReauth(botId: string, connectorId: string, transports: ReadonlySet<TTransport>): Promise<void>;
}

interface PendingOAuthInput<TTransport> {
	requestId: string;
	botId: string;
	transport: TTransport;
	connectorId?: string;
	url?: string;
	openUrlRequestId?: string;
	title: string;
	placeholder?: string;
	at: number;
}

interface RecentOpenUrl<TTransport> {
	requestId: string;
	botId: string;
	transport: TTransport;
	url: string;
	connectorId?: string;
	at: number;
}

export class ConnectorOAuthTracker<TTransport> {
	readonly #pending = new Map<string, PendingOAuthInput<TTransport>>();
	readonly #recentOpenUrls = new Map<string, RecentOpenUrl<TTransport>>();
	readonly #activeReauth = new Map<string, string>();
	readonly #adapters: ConnectorOAuthAdapters<TTransport>;

	constructor(adapters: ConnectorOAuthAdapters<TTransport>) {
		this.#adapters = adapters;
	}

	activeReauthConnector(botId: string): string | undefined {
		return this.#activeReauth.get(botId);
	}

	handleExtensionUi(botId: string, transport: TTransport, request: ExtensionUIRequest): boolean {
		this.#sweepExpired();
		if (request.method === "open_url") {
			const targetUrl = String(request.launchUrl || request.url || "").trim();
			const connectorId = this.#activeReauth.get(botId);
			if (this.#recentOpenUrls.size > MAX_RECENT_OPEN_URLS) {
				const cutoff = Date.now() - OAUTH_ENTRY_TTL_MS;
				for (const [id, entry] of this.#recentOpenUrls) {
					if (entry.at < cutoff) this.#recentOpenUrls.delete(id);
				}
			}
			this.#recentOpenUrls.set(request.id, {
				requestId: request.id,
				botId,
				transport,
				url: targetUrl,
				...(connectorId ? { connectorId } : {}),
				at: Date.now(),
			});
			// If an OAuth input referencing this open_url arrived out of order, backfill its URL cleanly.
			if (targetUrl) {
				for (const pending of this.#pending.values()) {
					if (pending.openUrlRequestId === request.id && !pending.url) {
						pending.url = targetUrl;
						if (connectorId && !pending.connectorId) pending.connectorId = connectorId;
					}
				}
			}
			if (/^https?:\/\//i.test(targetUrl)) {
				this.#adapters.emit({
					type: "oauth.url",
					botId,
					url: targetUrl,
					...(request.instructions ? { title: request.instructions } : {}),
				});
				this.#adapters.openUrl?.(botId, targetUrl);
			}
			return true;
		}
		if (isOAuthInputRequest(request)) {
			const linkedId = request.authCodeFor ?? request.loginPromptFor;
			let linked = linkedId ? this.#recentOpenUrls.get(linkedId) : undefined;
			// Only fall back to the newest recent open_url when no explicit authCodeFor/loginPromptFor was provided.
			if (!linked && !linkedId) {
				for (const entry of this.#recentOpenUrls.values()) {
					if (entry.transport === transport && (!linked || entry.at >= linked.at)) {
						linked = entry;
					}
				}
			}
			const connectorId = linked?.connectorId ?? this.#activeReauth.get(botId);
			const pending: PendingOAuthInput<TTransport> = {
				requestId: request.id,
				botId,
				transport,
				...(connectorId ? { connectorId } : {}),
				...(linked?.url ? { url: linked.url } : {}),
				...(linkedId || linked?.requestId ? { openUrlRequestId: linkedId ?? linked?.requestId } : {}),
				title: request.title,
				...(request.placeholder ? { placeholder: request.placeholder } : {}),
				at: Date.now(),
			};
			this.#pending.set(request.id, pending);
			this.#adapters.emit({
				type: "oauth.pending",
				requestId: pending.requestId,
				botId: pending.botId,
				...(pending.connectorId ? { connectorId: pending.connectorId } : {}),
				...(pending.url ? { url: pending.url } : {}),
				title: pending.title,
				...(pending.placeholder ? { placeholder: pending.placeholder } : {}),
			});
			return true;
		}
		if (request.method === "cancel") {
			const targetId = request.targetId;
			this.#recentOpenUrls.delete(targetId);
			for (const [id, entry] of [...this.#pending.entries()]) {
				if (entry.requestId !== targetId && entry.openUrlRequestId !== targetId) continue;
				this.#pending.delete(id);
				this.#emitResolved(entry, false);
			}
			return true;
		}
		return false;
	}

	submit(requestId: string, code: string, botId?: string): { ok: boolean; error?: string } {
		this.#sweepExpired();
		const cleanId = requestId.trim();
		if (!cleanId) return { ok: false, error: "requestId is required." };
		const entry = this.#pending.get(cleanId);
		if (!entry || (botId !== undefined && entry.botId !== botId)) {
			return { ok: false, error: "No pending OAuth request found." };
		}
		this.#pending.delete(cleanId);
		if (entry.openUrlRequestId) this.#recentOpenUrls.delete(entry.openUrlRequestId);
		this.#adapters.sendUiResponse(entry.transport, { id: entry.requestId, value: code });
		this.#emitResolved(entry, false);
		return { ok: true };
	}

	async cancel(botId: string, connectorId?: string, requestId?: string): Promise<{ ok: boolean; error?: string }> {
		this.#sweepExpired();
		const cleanBotId = botId.trim();
		const cleanConnectorId = connectorId?.trim() || undefined;
		const cleanRequestId = requestId?.trim() || undefined;
		const matched: Array<PendingOAuthInput<TTransport>> = [];
		for (const entry of [...this.#pending.values()]) {
			const matches = cleanRequestId
				? entry.requestId === cleanRequestId && entry.botId === cleanBotId
				: entry.botId === cleanBotId &&
					(!cleanConnectorId || !entry.connectorId || entry.connectorId === cleanConnectorId);
			if (!matches) continue;
			this.#pending.delete(entry.requestId);
			matched.push(entry);
		}

		const transportsToCancel = new Set<TTransport>();
		let resolvedConnectorId = cleanConnectorId;
		for (const entry of matched) {
			transportsToCancel.add(entry.transport);
			if (!resolvedConnectorId && entry.connectorId) resolvedConnectorId = entry.connectorId;
			this.#adapters.sendUiResponse(entry.transport, { id: entry.requestId, cancelled: true });
			if (entry.openUrlRequestId) {
				this.#recentOpenUrls.delete(entry.openUrlRequestId);
				this.#adapters.sendUiResponse(entry.transport, { id: entry.openUrlRequestId, cancelled: true });
			}
			this.#emitResolved(entry, true);
		}

		for (const [id, openEntry] of [...this.#recentOpenUrls.entries()]) {
			if (openEntry.botId !== cleanBotId) continue;
			if (cleanConnectorId && openEntry.connectorId && openEntry.connectorId !== cleanConnectorId) continue;
			this.#recentOpenUrls.delete(id);
			transportsToCancel.add(openEntry.transport);
			if (!resolvedConnectorId && openEntry.connectorId) resolvedConnectorId = openEntry.connectorId;
			this.#adapters.sendUiResponse(openEntry.transport, { id: openEntry.requestId, cancelled: true });
		}

		if (!resolvedConnectorId) {
			resolvedConnectorId = this.#activeReauth.get(cleanBotId);
		}
		if (resolvedConnectorId) {
			await this.#adapters.cancelReauth(cleanBotId, resolvedConnectorId, transportsToCancel);
		}

		if (matched.length === 0) {
			this.#adapters.emit({
				type: "oauth.resolved",
				...(cleanRequestId ? { requestId: cleanRequestId } : {}),
				botId: cleanBotId,
				...(resolvedConnectorId ? { connectorId: resolvedConnectorId } : {}),
				cancelled: true,
			});
		}
		return { ok: true };
	}

	/** Cancel pending inputs bound to a connector after a `cancel_reauth` mutation. */
	cancelForConnector(botId: string | undefined, connectorId: string): void {
		for (const [reqId, entry] of [...this.#pending.entries()]) {
			if (botId && entry.botId !== botId) continue;
			if (entry.connectorId && entry.connectorId !== connectorId) continue;
			this.#pending.delete(reqId);
			this.#adapters.sendUiResponse(entry.transport, { id: entry.requestId, cancelled: true });
			if (entry.openUrlRequestId) {
				this.#recentOpenUrls.delete(entry.openUrlRequestId);
				this.#adapters.sendUiResponse(entry.transport, { id: entry.openUrlRequestId, cancelled: true });
			}
			this.#emitResolved(entry, true);
		}
	}

	clearForTransport(transport: TTransport, cancelled = true): void {
		for (const [id, entry] of [...this.#pending.entries()]) {
			if (entry.transport !== transport) continue;
			this.#pending.delete(id);
			this.#emitResolved(entry, cancelled);
		}
		for (const [id, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.transport === transport) this.#recentOpenUrls.delete(id);
		}
	}

	clearForBot(botId: string, cancelled = true): void {
		for (const [id, entry] of [...this.#pending.entries()]) {
			if (entry.botId !== botId) continue;
			this.#pending.delete(id);
			this.#emitResolved(entry, cancelled);
		}
		for (const [id, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.botId === botId) this.#recentOpenUrls.delete(id);
		}
	}

	/**
	 * Track the active reauth connector for the duration of a connector action
	 * and sweep its pending OAuth entries afterwards (cancelled unless the
	 * action succeeded).
	 */
	async withReauthTracking<TResult extends { ok: boolean }>(
		botId: string | undefined,
		connectorId: string,
		fn: () => Promise<TResult>,
	): Promise<TResult> {
		if (!connectorId || !botId) return await fn();
		this.#activeReauth.set(botId, connectorId);
		let succeeded = false;
		try {
			const result = await fn();
			succeeded = result.ok;
			return result;
		} finally {
			if (this.#activeReauth.get(botId) === connectorId) {
				this.#activeReauth.delete(botId);
			}
			this.#clearForReauth(botId, connectorId, !succeeded);
		}
	}

	dispose(): void {
		this.#pending.clear();
		this.#recentOpenUrls.clear();
		this.#activeReauth.clear();
	}

	#clearForReauth(botId: string, connectorId: string, cancelled: boolean): void {
		for (const [id, entry] of [...this.#pending.entries()]) {
			if (entry.botId !== botId) continue;
			if (entry.connectorId && entry.connectorId !== connectorId) continue;
			this.#pending.delete(id);
			if (entry.openUrlRequestId) this.#recentOpenUrls.delete(entry.openUrlRequestId);
			this.#emitResolved(entry, cancelled);
		}
		for (const [id, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.botId !== botId) continue;
			if (entry.connectorId && entry.connectorId !== connectorId) continue;
			this.#recentOpenUrls.delete(id);
		}
	}

	// Activity-driven sweep so abandoned pending inputs cannot linger forever.
	#sweepExpired(): void {
		const cutoff = Date.now() - OAUTH_ENTRY_TTL_MS;
		for (const [id, entry] of [...this.#pending.entries()]) {
			if (entry.at >= cutoff) continue;
			this.#pending.delete(id);
			if (entry.openUrlRequestId) this.#recentOpenUrls.delete(entry.openUrlRequestId);
			this.#emitResolved(entry, true);
		}
		for (const [id, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.at < cutoff) this.#recentOpenUrls.delete(id);
		}
	}

	#emitResolved(entry: PendingOAuthInput<TTransport>, cancelled: boolean): void {
		this.#adapters.emit({
			type: "oauth.resolved",
			requestId: entry.requestId,
			botId: entry.botId,
			...(entry.connectorId ? { connectorId: entry.connectorId } : {}),
			cancelled,
		});
	}
}
