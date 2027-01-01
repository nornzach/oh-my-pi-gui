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
const HTTP_URL_RE = /^https?:\/\//i;

function oauthEntryKey(botId: string, requestId: string): string {
	return `${botId}\0${requestId}`;
}

function sameConnectorId(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) return false;
	return a.toLowerCase() === b.toLowerCase();
}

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

	hasActiveForBot(botId: string): boolean {
		this.#sweepExpired();
		if (this.#activeReauth.has(botId)) return true;
		for (const entry of this.#pending.values()) {
			if (entry.botId === botId) return true;
		}
		for (const entry of this.#recentOpenUrls.values()) {
			if (entry.botId === botId) return true;
		}
		return false;
	}

	handleExtensionUi(botId: string, transport: TTransport, request: ExtensionUIRequest): boolean {
		this.#sweepExpired();
		if (request.method === "open_url") {
			// Prefer the provider's real external authorization URL over launchUrl (which may point to a remote host's localhost callback server).
			const targetUrl = String(request.url || request.launchUrl || "").trim();
			const isHttpUrl = HTTP_URL_RE.test(targetUrl);
			const connectorId = this.#activeReauth.get(botId);
			const entryKey = oauthEntryKey(botId, request.id);
			if (!this.#recentOpenUrls.has(entryKey)) {
				while (this.#recentOpenUrls.size >= MAX_RECENT_OPEN_URLS) {
					const oldestKey = this.#recentOpenUrls.keys().next().value;
					if (oldestKey === undefined) break;
					this.#recentOpenUrls.delete(oldestKey);
				}
			}
			this.#recentOpenUrls.set(entryKey, {
				requestId: request.id,
				botId,
				transport,
				url: isHttpUrl ? targetUrl : "",
				...(connectorId ? { connectorId } : {}),
				at: Date.now(),
			});
			// If an OAuth input referencing this open_url arrived out of order, backfill its URL cleanly.
			if (isHttpUrl) {
				for (const pending of this.#pending.values()) {
					if (
						pending.botId === botId &&
						pending.transport === transport &&
						pending.openUrlRequestId === request.id &&
						!pending.url
					) {
						pending.url = targetUrl;
						if (connectorId && !pending.connectorId) pending.connectorId = connectorId;
					}
				}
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
			let linked = linkedId ? this.#recentOpenUrls.get(oauthEntryKey(botId, linkedId)) : undefined;
			if (linked && linked.transport !== transport) {
				linked = undefined;
			}
			// Only fall back to the newest recent open_url when no explicit authCodeFor/loginPromptFor was provided.
			if (!linked && !linkedId) {
				for (const entry of this.#recentOpenUrls.values()) {
					if (entry.botId === botId && entry.transport === transport && (!linked || entry.at >= linked.at)) {
						linked = entry;
					}
				}
			}
			const connectorId = linked?.connectorId ?? this.#activeReauth.get(botId);
			const linkedUrl = linked?.url && HTTP_URL_RE.test(linked.url) ? linked.url : undefined;
			const pending: PendingOAuthInput<TTransport> = {
				requestId: request.id,
				botId,
				transport,
				...(connectorId ? { connectorId } : {}),
				...(linkedUrl ? { url: linkedUrl } : {}),
				...(linkedId || linked?.requestId ? { openUrlRequestId: linkedId ?? linked?.requestId } : {}),
				title: request.title,
				...(request.placeholder ? { placeholder: request.placeholder } : {}),
				at: Date.now(),
			};
			this.#pending.set(oauthEntryKey(botId, request.id), pending);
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
			const openKey = oauthEntryKey(botId, targetId);
			const openEntry = this.#recentOpenUrls.get(openKey);
			if (openEntry && openEntry.transport === transport) {
				this.#recentOpenUrls.delete(openKey);
			}
			for (const [key, entry] of [...this.#pending.entries()]) {
				if (entry.botId !== botId || entry.transport !== transport) continue;
				if (entry.requestId !== targetId && entry.openUrlRequestId !== targetId) continue;
				this.#pending.delete(key);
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
		const cleanCode = code.trim();
		if (!cleanCode) return { ok: false, error: "Authorization code is required." };
		const cleanBotId = botId?.trim() || undefined;
		let matchedKey: string | undefined;
		let entry: PendingOAuthInput<TTransport> | undefined;
		if (cleanBotId) {
			const key = oauthEntryKey(cleanBotId, cleanId);
			const found = this.#pending.get(key);
			if (found) {
				matchedKey = key;
				entry = found;
			}
		} else {
			for (const [key, candidate] of this.#pending.entries()) {
				if (candidate.requestId !== cleanId) continue;
				if (!entry || candidate.at >= entry.at) {
					matchedKey = key;
					entry = candidate;
				}
			}
		}
		if (!entry || !matchedKey) {
			return { ok: false, error: "No pending OAuth request found." };
		}
		this.#pending.delete(matchedKey);
		if (entry.openUrlRequestId) this.#recentOpenUrls.delete(oauthEntryKey(entry.botId, entry.openUrlRequestId));
		this.#adapters.sendUiResponse(entry.transport, { id: entry.requestId, value: cleanCode });
		this.#emitResolved(entry, false);
		return { ok: true };
	}

	async cancel(botId: string, connectorId?: string, requestId?: string): Promise<{ ok: boolean; error?: string }> {
		this.#sweepExpired();
		const cleanBotId = botId.trim();
		const cleanConnectorId = connectorId?.trim() || undefined;
		const cleanRequestId = requestId?.trim() || undefined;
		const matched: Array<{ key: string; entry: PendingOAuthInput<TTransport> }> = [];
		for (const [key, entry] of this.#pending.entries()) {
			const matches = cleanRequestId
				? entry.requestId === cleanRequestId && (!cleanBotId || entry.botId === cleanBotId)
				: entry.botId === cleanBotId &&
					(!cleanConnectorId || !entry.connectorId || sameConnectorId(entry.connectorId, cleanConnectorId));
			if (!matches) continue;
			matched.push({ key, entry });
		}

		const transportsToCancel = new Set<TTransport>();
		let resolvedBotId = cleanBotId;
		let resolvedConnectorId = cleanConnectorId;
		for (const { entry } of matched) {
			transportsToCancel.add(entry.transport);
			if (!resolvedBotId && entry.botId) resolvedBotId = entry.botId;
			if (!resolvedConnectorId && entry.connectorId) resolvedConnectorId = entry.connectorId;
		}

		const matchedOpenUrls: Array<{ key: string; entry: RecentOpenUrl<TTransport> }> = [];
		if (!cleanRequestId || matched.length === 0) {
			for (const [key, openEntry] of this.#recentOpenUrls.entries()) {
				if (resolvedBotId && openEntry.botId !== resolvedBotId) continue;
				if (cleanRequestId && openEntry.requestId !== cleanRequestId) continue;
				if (
					cleanConnectorId &&
					openEntry.connectorId &&
					!sameConnectorId(openEntry.connectorId, cleanConnectorId)
				) {
					continue;
				}
				matchedOpenUrls.push({ key, entry: openEntry });
				transportsToCancel.add(openEntry.transport);
				if (!resolvedBotId && openEntry.botId) resolvedBotId = openEntry.botId;
				if (!resolvedConnectorId && openEntry.connectorId) resolvedConnectorId = openEntry.connectorId;
			}
		}

		if (!resolvedConnectorId && resolvedBotId) {
			resolvedConnectorId = this.#activeReauth.get(resolvedBotId);
		}

		if (resolvedConnectorId && resolvedBotId) {
			try {
				await this.#adapters.cancelReauth(resolvedBotId, resolvedConnectorId, transportsToCancel);
			} catch (err) {
				const cancelReauthError = err instanceof Error ? err.message : String(err);
				return { ok: false, error: cancelReauthError };
			}
		}

		for (const { key, entry } of matched) {
			this.#pending.delete(key);
			this.#sendCancelUi(entry.transport, entry.requestId);
			if (entry.openUrlRequestId) {
				this.#recentOpenUrls.delete(oauthEntryKey(entry.botId, entry.openUrlRequestId));
				this.#sendCancelUi(entry.transport, entry.openUrlRequestId);
			}
			this.#emitResolved(entry, true);
		}

		for (const { key, entry: openEntry } of matchedOpenUrls) {
			this.#recentOpenUrls.delete(key);
			this.#sendCancelUi(openEntry.transport, openEntry.requestId);
		}

		if (matched.length === 0) {
			this.#adapters.emit({
				type: "oauth.resolved",
				...(cleanRequestId ? { requestId: cleanRequestId } : {}),
				botId: resolvedBotId,
				...(resolvedConnectorId ? { connectorId: resolvedConnectorId } : {}),
				cancelled: true,
			});
		}
		return { ok: true };
	}

	/** Cancel pending inputs bound to a connector after a `cancel_reauth` mutation. */
	cancelForConnector(botId: string | undefined, connectorId: string): void {
		const cleanBotId = botId?.trim() || undefined;
		const cleanConnectorId = connectorId.trim();
		for (const [key, entry] of [...this.#pending.entries()]) {
			if (cleanBotId && entry.botId !== cleanBotId) continue;
			if (entry.connectorId && !sameConnectorId(entry.connectorId, cleanConnectorId)) continue;
			this.#pending.delete(key);
			this.#sendCancelUi(entry.transport, entry.requestId);
			if (entry.openUrlRequestId) {
				this.#recentOpenUrls.delete(oauthEntryKey(entry.botId, entry.openUrlRequestId));
				this.#sendCancelUi(entry.transport, entry.openUrlRequestId);
			}
			this.#emitResolved(entry, true);
		}
	}

	clearForTransport(transport: TTransport, cancelled = true): void {
		for (const [key, entry] of [...this.#pending.entries()]) {
			if (entry.transport !== transport) continue;
			this.#pending.delete(key);
			this.#emitResolved(entry, cancelled);
		}
		for (const [key, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.transport === transport) this.#recentOpenUrls.delete(key);
		}
	}

	clearForBot(botId: string, cancelled = true): void {
		this.#activeReauth.delete(botId);
		for (const [key, entry] of [...this.#pending.entries()]) {
			if (entry.botId !== botId) continue;
			this.#pending.delete(key);
			this.#emitResolved(entry, cancelled);
		}
		for (const [key, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.botId === botId) this.#recentOpenUrls.delete(key);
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
		const prev = this.#activeReauth.get(botId);
		this.#activeReauth.set(botId, connectorId);
		let succeeded = false;
		try {
			const result = await fn();
			succeeded = result.ok;
			return result;
		} finally {
			if (this.#activeReauth.get(botId) === connectorId) {
				if (prev !== undefined) this.#activeReauth.set(botId, prev);
				else this.#activeReauth.delete(botId);
			}
			this.#clearForReauth(botId, connectorId, !succeeded);
		}
	}

	dispose(): void {
		this.#pending.clear();
		this.#recentOpenUrls.clear();
		this.#activeReauth.clear();
	}

	#sendCancelUi(transport: TTransport, requestId: string): void {
		try {
			this.#adapters.sendUiResponse(transport, { id: requestId, cancelled: true });
		} catch {
			// Transport may already be closed during cleanup.
		}
	}

	#clearForReauth(botId: string, connectorId: string, cancelled: boolean): void {
		for (const [key, entry] of [...this.#pending.entries()]) {
			if (entry.botId !== botId) continue;
			if (entry.connectorId && !sameConnectorId(entry.connectorId, connectorId)) continue;
			this.#pending.delete(key);
			if (cancelled) this.#sendCancelUi(entry.transport, entry.requestId);
			if (entry.openUrlRequestId) {
				this.#recentOpenUrls.delete(oauthEntryKey(entry.botId, entry.openUrlRequestId));
				if (cancelled) this.#sendCancelUi(entry.transport, entry.openUrlRequestId);
			}
			this.#emitResolved(entry, cancelled);
		}
		for (const [key, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.botId !== botId) continue;
			if (entry.connectorId && !sameConnectorId(entry.connectorId, connectorId)) continue;
			this.#recentOpenUrls.delete(key);
		}
	}

	// Activity-driven sweep so abandoned pending inputs cannot linger forever.
	#sweepExpired(): void {
		const cutoff = Date.now() - OAUTH_ENTRY_TTL_MS;
		for (const [key, entry] of [...this.#pending.entries()]) {
			if (entry.at >= cutoff) continue;
			this.#pending.delete(key);
			this.#sendCancelUi(entry.transport, entry.requestId);
			if (entry.openUrlRequestId) {
				this.#recentOpenUrls.delete(oauthEntryKey(entry.botId, entry.openUrlRequestId));
				this.#sendCancelUi(entry.transport, entry.openUrlRequestId);
			}
			this.#emitResolved(entry, true);
		}
		for (const [key, entry] of [...this.#recentOpenUrls.entries()]) {
			if (entry.at < cutoff) this.#recentOpenUrls.delete(key);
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
