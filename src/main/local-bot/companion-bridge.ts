/**
 * Outbound Multi-Computer Companion Bridge client running in Electron Main.
 * Maintains an authenticated bidirectional WebSocket tunnel to a remote
 * `bot-host` (`/api/companion-bridge`) with exponential-backoff reconnect,
 * 25s heartbeats + pong zombie-socket watchdog, HTTP/HTTPS CONNECT proxy
 * tunneling with NO_PROXY/local bypass, 10m offline snapshot pushes, and
 * full inbound RPC handling.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import type { BotBrainFs } from "../../shared/bot-core/brain-fs";
import type { ApplySyncDeltaResult, SyncDeltaOptions } from "../../shared/bot-core/memory-db";
import type { BotMemoryItem, BotMemorySyncDelta, BotOpenLoop } from "../../shared/bot-protocol";
import {
	COMPANION_BRIDGE_PROTOCOL_VERSION,
	type CompanionBotInvokeParams,
	type CompanionBotInvokeResult,
	type CompanionBrainPullResult,
	type CompanionBrainPushParams,
	type CompanionBridgeFrame,
	type CompanionCachedSnapshot,
	type CompanionNodeCapability,
	type CompanionOmpMemoryQueryParams,
	type CompanionOmpMemoryQueryResult,
	CompanionRpcError,
	CompanionRpcPeer,
	parseCompanionBridgeFrame,
	serializeCompanionBridgeFrame,
} from "../../shared/companion-bridge-protocol";
import { isUnsupportedProxyUrl, LOCAL_NO_PROXY, mergeNoProxy } from "../../shared/proxy";
import { type ActivityDigest, type ActivityHub, type ActivitySourceId, ALL_ACTIVITY_SOURCES } from "../activity-hub";
import type { LocalBotStore } from "./store";

const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 10 * 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000];
const VALID_HUB_SOURCES: ReadonlySet<string> = new Set(ALL_ACTIVITY_SOURCES);
const MAX_SYNC_BRAIN_FILES = 100;
const MAX_SYNC_BRAIN_FILE_BYTES = 256 * 1024;
const MAX_WS_HEADER_BYTES = 32 * 1024;
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WS_CLOSE_AUTH_REJECTED = 4001;
const WS_CLOSE_AUTH_FORBIDDEN = 4003;
const WS_CLOSE_TIMEOUT = 4008;
const AUTH_REJECTED_ERROR = "Authentication rejected by remote host (token revoked or invalid).";
const HANDSHAKE_TIMEOUT_ERROR = "Companion handshake timed out.";
const HTTP_AUTH_REJECTION_RE =
	/(?:unexpected server response:\s*(?:401|403)\b|\bhttp(?:\/\d(?:\.\d)?)?\s+(?:401|403)\b|\bstatus(?:[\s_-]?code)?\s*(?::|=)?\s*(?:401|403)\b|\b(?:401\s+unauthorized|403\s+forbidden)\b)/i;

export interface CompanionBridgeStatus {
	connected: boolean;
	remoteUrl: string | null;
	nodeId: string;
	lastSyncAt: string | null;
	error: string | null;
	peers?: Array<{
		remoteUrl: string;
		connected: boolean;
		lastSyncAt: string | null;
		error: string | null;
	}>;
}

export interface CompanionSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
	removeEventListener?(type: string, listener: (...args: unknown[]) => void): void;
}

export interface CompanionSocketOptions {
	headers?: Record<string, string>;
	proxyUrl?: string;
}

export type CompanionSocketFactory = (url: string, options?: CompanionSocketOptions) => CompanionSocketLike;

export interface CompanionBridgeDeps {
	nodeId: string;
	hostname?: string;
	platform?: string;
	appVersion?: string;
	getCapabilities: () => CompanionNodeCapability[];
	activityHub: Pick<ActivityHub, "digest" | "readItem" | "healthCheck" | "formatDigestForPrompt">;
	brainFs: Pick<BotBrainFs, "listFiles" | "readFile" | "writeFile" | "listCommits">;
	store: Pick<LocalBotStore, "listOpenLoops" | "getWatermark" | "setWatermark"> & {
		exportSyncDelta: (
			sinceIso?: string | number | null,
			now?: number,
			options?: SyncDeltaOptions,
		) => BotMemorySyncDelta;
		applySyncDelta: (delta: BotMemorySyncDelta, options?: { chiefBotId?: string | null }) => ApplySyncDeltaResult;
	};
	invokeLocalBot: (params: CompanionBotInvokeParams) => Promise<CompanionBotInvokeResult>;
	cancelLocalBotInvoke?: (invokeKey: string) => Promise<boolean> | boolean;
	refreshWorkspaces?: () => Promise<void> | void;
	queryOmpMemory?: (params: CompanionOmpMemoryQueryParams) => Promise<CompanionOmpMemoryQueryResult>;
	getChiefBotId?: () => string | null | undefined;
	proxyEnv?: () => Promise<Record<string, string>>;
	onStatusChange?: (status: CompanionBridgeStatus) => void;
	onBrainUpdated?: (paths: string[]) => void;
	onWarn?: (message: string, details?: Record<string, unknown>) => void;
	webSocketFactory?: CompanionSocketFactory;
	pingIntervalMs?: number;
	snapshotIntervalMs?: number;
	connectTimeoutMs?: number;
	reconnectDelaysMs?: readonly number[];
	watermarkKey?: string;
}

export type CompanionBridgeOptions = CompanionBridgeDeps;

interface NodeWebSocketConstructor {
	new (url: string, options?: { headers?: Record<string, string> }): WebSocket;
}

function buildBridgeWsUrl(remoteUrl: string, token: string): { displayUrl: string; connectUrl: string } {
	const trimmed = remoteUrl.trim();
	if (!trimmed) {
		throw new Error("Companion remote URL is required.");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error(`Invalid companion remote URL: "${trimmed}".`);
	}
	if (parsed.protocol === "http:") {
		parsed.protocol = "ws:";
	} else if (parsed.protocol === "https:") {
		parsed.protocol = "wss:";
	} else if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
		throw new Error(`Unsupported companion remote URL protocol: "${parsed.protocol}".`);
	}
	const basePath = parsed.pathname.replace(/\/+$/, "");
	parsed.pathname = basePath.endsWith("/api/companion-bridge") ? basePath : `${basePath}/api/companion-bridge`;
	parsed.search = "";
	parsed.hash = "";
	const displayUrl = parsed.toString();

	const authUrl = new URL(displayUrl);
	authUrl.searchParams.set("token", token);
	return { displayUrl, connectUrl: authUrl.toString() };
}

function normalizeBrainSyncPath(relPath: string): string {
	return relPath
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "");
}

export function isProtectedSoulPath(relPath: string): boolean {
	const cleaned = normalizeBrainSyncPath(relPath);
	if (!cleaned || cleaned.includes("\0") || /[\r\n]/.test(cleaned)) return true;
	if (cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) return true;
	const segments = cleaned.split("/");
	if (segments.some(seg => seg === "" || seg === "." || seg === ".." || seg.toLowerCase() === ".git")) {
		return true;
	}
	const normalized = path.posix.normalize(cleaned).replace(/^\.\/+/, "");
	if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
		return true;
	}
	const lower = normalized.toLowerCase();
	return lower === "soul.md" || lower === "advisor.md" || /(?:^|\/)(?:soul|advisor)\.md$/.test(lower);
}

export function isAllowedSyncBrainPath(relPath: string): boolean {
	if (isProtectedSoulPath(relPath)) return false;
	const normalized = normalizeBrainSyncPath(relPath);
	const segments = normalized.split("/");
	if (segments.length === 1) return true;
	const topDir = segments[0]?.toLowerCase() ?? "";
	if (topDir === "prompts") {
		if (segments.some(seg => seg.startsWith("."))) return false;
		const base = segments[segments.length - 1]?.toLowerCase() ?? "";
		return base.endsWith(".md") && base.length > 3;
	}
	return topDir === "daily" || topDir === "skills" || topDir === "reflections";
}

function filterValidHubSources(raw: unknown): ActivitySourceId[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const valid: ActivitySourceId[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item === "string" && VALID_HUB_SOURCES.has(item) && !seen.has(item)) {
			seen.add(item);
			valid.push(item as ActivitySourceId);
		}
	}
	return valid;
}

function extractErrorText(err: unknown): string {
	if (err instanceof Error) {
		if (err.message) return err.message;
		const cause = (err as { cause?: unknown }).cause;
		if (cause !== undefined) return extractErrorText(cause);
		return err.name || String(err);
	}
	if (typeof err === "object" && err !== null) {
		const rec = err as { message?: unknown; error?: unknown; cause?: unknown };
		const parts: string[] = [];
		if (typeof rec.message === "string" && rec.message.trim()) {
			parts.push(rec.message.trim());
		}
		if (rec.error !== undefined) {
			const nested = extractErrorText(rec.error).trim();
			if (nested && !parts.includes(nested)) parts.push(nested);
		}
		if (rec.cause !== undefined) {
			const nested = extractErrorText(rec.cause).trim();
			if (nested && !parts.includes(nested)) parts.push(nested);
		}
		if (parts.length > 0) return parts.join(": ");
	}
	return String(err);
}

function isHttpAuthRejectionText(text: string): boolean {
	return Boolean(text && HTTP_AUTH_REJECTION_RE.test(text));
}

function extractFileMtimes(payload: unknown): Record<string, number> {
	if (!payload || typeof payload !== "object") return {};
	const rec = payload as Record<string, unknown>;
	const raw =
		rec.mtimes && typeof rec.mtimes === "object" && !Array.isArray(rec.mtimes)
			? (rec.mtimes as Record<string, unknown>)
			: rec.fileMtimes && typeof rec.fileMtimes === "object" && !Array.isArray(rec.fileMtimes)
				? (rec.fileMtimes as Record<string, unknown>)
				: rec.fileMeta && typeof rec.fileMeta === "object" && !Array.isArray(rec.fileMeta)
					? (rec.fileMeta as Record<string, unknown>)
					: rec.updatedAtByFile && typeof rec.updatedAtByFile === "object" && !Array.isArray(rec.updatedAtByFile)
						? (rec.updatedAtByFile as Record<string, unknown>)
						: null;
	if (!raw) return {};
	const out: Record<string, number> = {};
	for (const [relPath, entry] of Object.entries(raw)) {
		if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
			out[relPath] = entry;
		} else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			const updatedAt = (entry as Record<string, unknown>).updatedAt;
			if (typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0) {
				out[relPath] = updatedAt;
			}
		}
	}
	return out;
}

function stripIpv6Brackets(host: string): string {
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIpv4Int(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let out = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const num = Number.parseInt(part, 10);
		if (num < 0 || num > 255) return null;
		out = ((out << 8) | num) >>> 0;
	}
	return out;
}

function matchesIpv4Cidr(ip: string, cidr: string): boolean {
	const slash = cidr.indexOf("/");
	if (slash <= 0) return false;
	const base = parseIpv4Int(cidr.slice(0, slash));
	const target = parseIpv4Int(ip);
	const bits = Number.parseInt(cidr.slice(slash + 1), 10);
	if (base === null || target === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
	if (bits === 0) return true;
	const mask = (~0 << (32 - bits)) >>> 0;
	return (base & mask) === (target & mask);
}

function parseIpv6FirstWord(ip: string): number | null {
	if (ip.startsWith("::")) return 0;
	const first = ip.split(":")[0];
	if (!first || !/^[0-9a-f]{1,4}$/i.test(first)) return null;
	return Number.parseInt(first, 16);
}

function matchesIpv6Rule(host: string, rule: string): boolean {
	const cleanRule = stripIpv6Brackets(rule).toLowerCase();
	if (cleanRule === "::1") {
		return host === "::1" || host === "0:0:0:0:0:0:0:1";
	}
	if (cleanRule === host) return true;
	const firstWord = parseIpv6FirstWord(host);
	if (firstWord === null) return false;
	if (cleanRule === "fe80::/10") return (firstWord & 0xffc0) === 0xfe80;
	if (cleanRule === "fc00::/7") return (firstWord & 0xfe00) === 0xfc00;
	return false;
}

function shouldBypassProxy(targetUrl: URL, noProxyRaw: string): boolean {
	const host = stripIpv6Brackets(targetUrl.hostname).toLowerCase().replace(/\.$/, "");
	if (!host) return true;
	const port = targetUrl.port || (targetUrl.protocol === "wss:" || targetUrl.protocol === "https:" ? "443" : "80");
	const isV4 = net.isIPv4(host);
	const isV6 = net.isIPv6(host);
	const combined = mergeNoProxy(noProxyRaw, LOCAL_NO_PROXY);

	for (const rawEntry of combined.split(",")) {
		const entry = rawEntry.trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*") return true;
		if (isV4 && entry.includes("/")) {
			if (matchesIpv4Cidr(host, entry)) return true;
			continue;
		}
		if (isV6) {
			if (matchesIpv6Rule(host, entry)) return true;
			continue;
		}
		let ruleHost = entry;
		let rulePort: string | null = null;
		const colon = entry.lastIndexOf(":");
		if (colon > 0 && !entry.includes("]") && /^\d+$/.test(entry.slice(colon + 1))) {
			ruleHost = entry.slice(0, colon);
			rulePort = entry.slice(colon + 1);
		}
		if (rulePort && rulePort !== port) continue;
		const normalizedDomain = ruleHost.replace(/^\*\./, ".").replace(/\.$/, "");
		if (!normalizedDomain) continue;
		if (normalizedDomain.startsWith(".")) {
			const bare = normalizedDomain.slice(1);
			if (host === bare || host.endsWith(normalizedDomain)) return true;
		} else if (host === normalizedDomain || host.endsWith(`.${normalizedDomain}`)) {
			return true;
		}
	}
	return false;
}

function resolveProxyUrlForTarget(targetUrlStr: string, env: Record<string, string | undefined>): string | null {
	let targetUrl: URL;
	try {
		targetUrl = new URL(targetUrlStr);
	} catch {
		return null;
	}
	const noProxy = mergeNoProxy(env.NO_PROXY, env.no_proxy);
	if (shouldBypassProxy(targetUrl, noProxy)) return null;

	const keys =
		targetUrl.protocol === "wss:" || targetUrl.protocol === "https:"
			? ["HTTPS_PROXY", "https_proxy", "PI_PROXY", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
			: ["HTTP_PROXY", "http_proxy", "PI_PROXY", "ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy"];

	for (const key of keys) {
		const raw = env[key]?.trim();
		if (!raw || isUnsupportedProxyUrl(raw)) continue;
		const normalized = raw.includes("://") ? raw : `http://${raw}`;
		try {
			const parsed = new URL(normalized);
			if (parsed.protocol === "http:" || parsed.protocol === "https:") {
				return parsed.toString();
			}
		} catch {
			// Skip invalid proxy URL and inspect remaining fallbacks.
		}
	}
	return null;
}

function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n\0]+/g, " ").trim();
}

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
	const len = payload.length;
	let headerLen = 2;
	if (len >= 126 && len < 65_536) headerLen += 2;
	else if (len >= 65_536) headerLen += 8;

	const mask = crypto.randomBytes(4);
	const out = Buffer.allocUnsafe(headerLen + 4 + len);
	out[0] = 0x80 | (opcode & 0x0f);
	if (len < 126) {
		out[1] = 0x80 | len;
	} else if (len < 65_536) {
		out[1] = 0x80 | 126;
		out.writeUInt16BE(len, 2);
	} else {
		out[1] = 0x80 | 127;
		out.writeBigUInt64BE(BigInt(len), 2);
	}
	mask.copy(out, headerLen);
	const dataOffset = headerLen + 4;
	for (let i = 0; i < len; i++) {
		out[dataOffset + i] = payload[i]! ^ mask[i & 3]!;
	}
	return out;
}

/**
 * Lightweight RFC 6455 WebSocket client tunneled over an HTTP/HTTPS `CONNECT`
 * proxy using only Node.js built-ins (`node:http`, `node:https`, `node:tls`,
 * `node:net`, `node:crypto`) so packaged Electron builds need zero external
 * WebSocket or Undici packages.
 */
type ProxiedSocketListener =
	| (() => void)
	| ((event: { data: unknown }) => void)
	| ((event: { code?: number; reason?: string }) => void)
	| ((event: unknown) => void);

class ProxiedWebSocket implements CompanionSocketLike {
	#readyState = 0;
	#listeners = new Map<string, Set<ProxiedSocketListener>>();
	#connectReq: http.ClientRequest | null = null;
	#rawSocket: net.Socket | tls.TLSSocket | null = null;
	#closed = false;
	#closeCode = 1006;
	#closeReason = "";
	#upgraded = false;
	#headerBuf: Buffer = Buffer.alloc(0);
	#expectedAccept = "";
	#rxBuf: Buffer = Buffer.alloc(0);
	#fragOpcode: number | null = null;
	#fragChunks: Buffer[] = [];
	#fragBytes = 0;

	constructor(targetUrlStr: string, proxyUrlStr: string, headers?: Record<string, string>) {
		queueMicrotask(() => {
			if (!this.#closed) {
				this.#startConnect(targetUrlStr, proxyUrlStr, headers);
			}
		});
	}

	get readyState(): number {
		return this.#readyState;
	}

	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event: { code?: number; reason?: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
	addEventListener(type: string, listener: ProxiedSocketListener): void {
		let set = this.#listeners.get(type);
		if (!set) {
			set = new Set();
			this.#listeners.set(type, set);
		}
		set.add(listener);
	}

	removeEventListener(type: string, listener: ProxiedSocketListener): void {
		this.#listeners.get(type)?.delete(listener);
	}

	send(data: string): void {
		if (this.#readyState !== 1 || !this.#rawSocket || this.#rawSocket.destroyed) {
			throw new Error("WebSocket is not open.");
		}
		this.#rawSocket.write(encodeClientWsFrame(0x1, Buffer.from(data, "utf8")));
	}

	close(code = 1000, reason = ""): void {
		if (this.#closed || this.#readyState === 3) return;
		this.#closeCode = code;
		this.#closeReason = reason;
		if (this.#readyState === 0) {
			this.#connectReq?.destroy();
			this.#connectReq = null;
			this.#rawSocket?.destroy();
			this.#finishClose(code, reason);
			return;
		}
		if (this.#readyState === 1 && this.#rawSocket && !this.#rawSocket.destroyed) {
			this.#readyState = 2;
			const reasonBytes = Buffer.from(reason, "utf8").subarray(0, 123);
			const payload = Buffer.allocUnsafe(2 + reasonBytes.length);
			payload.writeUInt16BE(code, 0);
			reasonBytes.copy(payload, 2);
			try {
				this.#rawSocket.write(encodeClientWsFrame(0x8, payload));
				this.#rawSocket.end();
			} catch {
				this.#rawSocket.destroy();
			}
			return;
		}
		this.#rawSocket?.destroy();
		this.#finishClose(code, reason);
	}

	#emit(type: string, payload?: unknown): void {
		const listeners = this.#listeners.get(type);
		if (!listeners) return;
		for (const fn of [...listeners]) {
			try {
				if (payload === undefined) {
					(fn as () => void)();
				} else {
					(fn as (arg: unknown) => void)(payload);
				}
			} catch {
				// Isolate listener errors.
			}
		}
	}

	#fail(message: string, closeCode = 1006, closeReason = message): void {
		if (this.#closed) return;
		this.#emit("error", new Error(message));
		this.#connectReq?.destroy();
		this.#connectReq = null;
		this.#rawSocket?.destroy();
		this.#finishClose(closeCode, closeReason);
	}

	#finishClose(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#readyState = 3;
		this.#connectReq = null;
		this.#rawSocket = null;
		this.#emit("close", { code, reason });
	}

	#startConnect(targetUrlStr: string, proxyUrlStr: string, headers?: Record<string, string>): void {
		let targetUrl: URL;
		let proxyUrl: URL;
		try {
			targetUrl = new URL(targetUrlStr);
			proxyUrl = new URL(proxyUrlStr);
		} catch (err) {
			this.#fail(extractErrorText(err));
			return;
		}

		const isSecureTarget = targetUrl.protocol === "wss:";
		const rawHost = stripIpv6Brackets(targetUrl.hostname);
		const authorityHost = net.isIPv6(rawHost) ? `[${rawHost}]` : rawHost;
		const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : isSecureTarget ? 443 : 80;
		const connectAuthority = `${authorityHost}:${targetPort}`;

		const isSecureProxy = proxyUrl.protocol === "https:";
		const proxyHost = stripIpv6Brackets(proxyUrl.hostname);
		const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : isSecureProxy ? 443 : 80;
		const connectHeaders: Record<string, string> = {
			Host: connectAuthority,
		};
		if (proxyUrl.username || proxyUrl.password) {
			const user = decodeURIComponent(proxyUrl.username);
			const pass = decodeURIComponent(proxyUrl.password);
			connectHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
		}

		const reqFn = isSecureProxy ? https.request : http.request;
		const req = reqFn({
			host: proxyHost,
			port: proxyPort,
			method: "CONNECT",
			path: connectAuthority,
			headers: connectHeaders,
		});
		this.#connectReq = req;

		req.on("error", err => {
			this.#fail(`Proxy connection failed: ${extractErrorText(err)}`);
		});

		req.on("connect", (res, tunnelSocket, head) => {
			this.#connectReq = null;
			if (this.#closed) {
				tunnelSocket.destroy();
				return;
			}
			if (res.statusCode !== 200) {
				tunnelSocket.destroy();
				this.#fail(`Proxy CONNECT rejected with HTTP ${res.statusCode ?? 0}`);
				return;
			}
			if (isSecureTarget) {
				if (head.length > 0) tunnelSocket.unshift(head);
				const tlsSock = tls.connect({
					socket: tunnelSocket,
					...(net.isIP(rawHost) ? {} : { servername: rawHost }),
				});
				this.#attachStream(tlsSock);
				tlsSock.once("secureConnect", () => {
					if (!this.#closed) {
						this.#sendUpgrade(tlsSock, targetUrl, authorityHost, targetPort, isSecureTarget, headers);
					}
				});
				return;
			}
			this.#attachStream(tunnelSocket);
			this.#sendUpgrade(tunnelSocket, targetUrl, authorityHost, targetPort, isSecureTarget, headers);
			if (head.length > 0) {
				this.#onStreamData(head);
			}
		});

		req.end();
	}

	#attachStream(sock: net.Socket | tls.TLSSocket): void {
		this.#rawSocket = sock;
		sock.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			this.#onStreamData(buf);
		});
		sock.on("error", err => {
			if (!this.#closed) {
				this.#emit("error", err);
			}
		});
		sock.on("close", () => {
			this.#finishClose(this.#closeCode, this.#closeReason);
		});
	}

	#sendUpgrade(
		sock: net.Socket | tls.TLSSocket,
		targetUrl: URL,
		authorityHost: string,
		targetPort: number,
		isSecure: boolean,
		headers?: Record<string, string>,
	): void {
		const wsKey = crypto.randomBytes(16).toString("base64");
		this.#expectedAccept = crypto.createHash("sha1").update(`${wsKey}${WS_GUID}`).digest("base64");
		const defaultPort = isSecure ? 443 : 80;
		const hostHeader = targetPort === defaultPort ? authorityHost : `${authorityHost}:${targetPort}`;
		const requestTarget = `${targetUrl.pathname || "/"}${targetUrl.search}`;
		const lines = [
			`GET ${requestTarget} HTTP/1.1`,
			`Host: ${hostHeader}`,
			"Upgrade: websocket",
			"Connection: Upgrade",
			`Sec-WebSocket-Key: ${wsKey}`,
			"Sec-WebSocket-Version: 13",
		];
		if (headers) {
			for (const [k, v] of Object.entries(headers)) {
				const key = k.replace(/[\r\n\0:]+/g, "").trim();
				if (!key) continue;
				const lower = key.toLowerCase();
				if (
					lower === "host" ||
					lower === "upgrade" ||
					lower === "connection" ||
					lower === "sec-websocket-key" ||
					lower === "sec-websocket-version"
				) {
					continue;
				}
				lines.push(`${key}: ${sanitizeHeaderValue(v)}`);
			}
		}
		lines.push("", "");
		sock.write(lines.join("\r\n"));
	}

	#onStreamData(chunk: Buffer): void {
		if (this.#closed) return;
		if (!this.#upgraded) {
			this.#headerBuf = this.#headerBuf.length > 0 ? Buffer.concat([this.#headerBuf, chunk]) : chunk;
			if (this.#headerBuf.length > MAX_WS_HEADER_BYTES) {
				this.#fail("WebSocket upgrade response headers too large.");
				return;
			}
			const markerIdx = this.#headerBuf.indexOf("\r\n\r\n");
			if (markerIdx < 0) return;

			const headerText = this.#headerBuf.subarray(0, markerIdx).toString("latin1");
			const remainder = this.#headerBuf.subarray(markerIdx + 4);
			this.#headerBuf = Buffer.alloc(0);

			const lines = headerText.split("\r\n");
			const statusMatch = /^HTTP\/1\.\d\s+(\d{3})/i.exec(lines[0] ?? "");
			const statusCode = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : 0;
			if (statusCode === 401 || statusCode === 403) {
				this.#fail(AUTH_REJECTED_ERROR, 4001, "Unauthorized");
				return;
			}
			if (statusCode !== 101) {
				this.#fail(`WebSocket upgrade failed with HTTP ${statusCode}.`);
				return;
			}
			let acceptHeader = "";
			for (const line of lines.slice(1)) {
				const sep = line.indexOf(":");
				if (sep <= 0) continue;
				if (line.slice(0, sep).trim().toLowerCase() === "sec-websocket-accept") {
					acceptHeader = line.slice(sep + 1).trim();
				}
			}
			if (acceptHeader !== this.#expectedAccept) {
				this.#fail("WebSocket upgrade Sec-WebSocket-Accept mismatch.");
				return;
			}
			this.#upgraded = true;
			this.#readyState = 1;
			this.#emit("open");
			if (remainder.length > 0) {
				this.#consumeWsFrames(remainder);
			}
			return;
		}
		this.#consumeWsFrames(chunk);
	}

	#consumeWsFrames(chunk: Buffer): void {
		this.#rxBuf = this.#rxBuf.length > 0 ? Buffer.concat([this.#rxBuf, chunk]) : chunk;
		while (!this.#closed && this.#rxBuf.length >= 2) {
			const b0 = this.#rxBuf[0]!;
			const b1 = this.#rxBuf[1]!;
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;

			if (payloadLen === 126) {
				if (this.#rxBuf.length < 4) return;
				payloadLen = this.#rxBuf.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (this.#rxBuf.length < 10) return;
				const bigLen = this.#rxBuf.readBigUInt64BE(2);
				if (bigLen > BigInt(MAX_WS_MESSAGE_BYTES)) {
					this.#fail("Inbound WebSocket frame exceeded maximum size.", 1009, "Message too big");
					return;
				}
				payloadLen = Number(bigLen);
				offset = 10;
			}

			if (payloadLen > MAX_WS_MESSAGE_BYTES) {
				this.#fail("Inbound WebSocket frame exceeded maximum size.", 1009, "Message too big");
				return;
			}

			const maskLen = masked ? 4 : 0;
			const frameEnd = offset + maskLen + payloadLen;
			if (this.#rxBuf.length < frameEnd) return;

			let payload: Buffer;
			if (masked) {
				const mask = this.#rxBuf.subarray(offset, offset + 4);
				const rawPayload = this.#rxBuf.subarray(offset + 4, frameEnd);
				payload = Buffer.allocUnsafe(payloadLen);
				for (let i = 0; i < payloadLen; i++) {
					payload[i] = rawPayload[i]! ^ mask[i & 3]!;
				}
			} else {
				payload = Buffer.from(this.#rxBuf.subarray(offset, frameEnd));
			}
			this.#rxBuf = this.#rxBuf.subarray(frameEnd);

			if (opcode === 0x9) {
				// WebSocket transport ping -> reply with masked pong.
				if (this.#readyState === 1 && this.#rawSocket && !this.#rawSocket.destroyed) {
					this.#rawSocket.write(encodeClientWsFrame(0x0a, payload));
				}
				continue;
			}
			if (opcode === 0x0a) {
				continue;
			}
			if (opcode === 0x8) {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
				const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
				this.#closeCode = code;
				this.#closeReason = reason;
				if (this.#readyState === 1 && this.#rawSocket && !this.#rawSocket.destroyed) {
					this.#readyState = 2;
					try {
						this.#rawSocket.write(encodeClientWsFrame(0x8, payload.subarray(0, Math.min(payload.length, 125))));
						this.#rawSocket.end();
					} catch {
						this.#rawSocket.destroy();
					}
				}
				this.#finishClose(code, reason);
				return;
			}
			if (opcode === 0x1 || opcode === 0x2) {
				if (fin) {
					this.#emit("message", { data: opcode === 0x1 ? payload.toString("utf8") : payload });
				} else {
					this.#fragOpcode = opcode;
					this.#fragChunks = [payload];
					this.#fragBytes = payload.length;
				}
				continue;
			}
			if (opcode === 0x0) {
				if (this.#fragOpcode === null) {
					this.#fail("Unexpected WebSocket continuation frame.", 1002, "Protocol error");
					return;
				}
				this.#fragBytes += payload.length;
				if (this.#fragBytes > MAX_WS_MESSAGE_BYTES) {
					this.#fail("Fragmented WebSocket message exceeded maximum size.", 1009, "Message too big");
					return;
				}
				this.#fragChunks.push(payload);
				if (fin) {
					const full = Buffer.concat(this.#fragChunks);
					const assembledOpcode = this.#fragOpcode;
					this.#fragOpcode = null;
					this.#fragChunks = [];
					this.#fragBytes = 0;
					this.#emit("message", { data: assembledOpcode === 0x1 ? full.toString("utf8") : full });
				}
			}
		}
	}
}

function defaultWebSocketFactory(url: string, options?: CompanionSocketOptions): CompanionSocketLike {
	if (options?.proxyUrl) {
		return new ProxiedWebSocket(url, options.proxyUrl, options.headers);
	}
	if (options?.headers && Object.keys(options.headers).length > 0) {
		try {
			const WsCtor = WebSocket as unknown as NodeWebSocketConstructor;
			return new WsCtor(url, { headers: options.headers }) as unknown as CompanionSocketLike;
		} catch {
			// Fall back to standard 1-arg WebSocket when runtime does not accept options object.
		}
	}
	return new WebSocket(url) as unknown as CompanionSocketLike;
}

export class CompanionBridgeClient {
	readonly #deps: CompanionBridgeDeps;
	readonly #hostname: string;
	readonly #platform: string;
	readonly #pingIntervalMs: number;
	readonly #snapshotIntervalMs: number;
	readonly #connectTimeoutMs: number;
	readonly #reconnectDelaysMs: readonly number[];
	readonly #socketFactory: CompanionSocketFactory;
	readonly #watermarkKey: string;

	#socket: CompanionSocketLike | null = null;
	#peer: CompanionRpcPeer | null = null;
	#targetConfig: { remoteUrl: string; displayUrl: string; token: string } | null = null;
	#connected = false;
	#lastSyncAt: string | null = null;
	#lastError: string | null = null;
	#lastPongAt = 0;
	#reconnectAttempt = 0;
	#reconnectTimer: NodeJS.Timeout | null = null;
	#handshakeTimer: NodeJS.Timeout | null = null;
	#abortPendingHandshake: ((reason: string) => void) | null = null;
	#handshakeStartedAt = 0;
	#pingTimer: NodeJS.Timeout | null = null;
	#snapshotTimer: NodeJS.Timeout | null = null;
	#connectGen = 0;
	#manuallyDisconnected = false;

	constructor(deps: CompanionBridgeDeps) {
		this.#deps = deps;
		this.#hostname = deps.hostname?.trim() || os.hostname() || "desktop";
		this.#platform = deps.platform?.trim() || process.platform;
		this.#pingIntervalMs = Math.max(1_000, deps.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
		this.#snapshotIntervalMs = Math.max(5_000, deps.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS);
		this.#connectTimeoutMs = Math.max(1_000, deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
		this.#reconnectDelaysMs =
			deps.reconnectDelaysMs && deps.reconnectDelaysMs.length > 0
				? deps.reconnectDelaysMs
				: DEFAULT_RECONNECT_DELAYS_MS;
		this.#socketFactory = deps.webSocketFactory ?? defaultWebSocketFactory;
		this.#watermarkKey = deps.watermarkKey?.trim() || "companion_sync";
		this.#lastSyncAt = deps.store.getWatermark(this.#watermarkKey)?.cursor ?? null;
	}

	getStatus(): CompanionBridgeStatus {
		return {
			connected: this.#connected,
			remoteUrl: this.#targetConfig?.remoteUrl ?? null,
			nodeId: this.#deps.nodeId,
			lastSyncAt: this.#lastSyncAt,
			error: this.#lastError,
		};
	}

	async connect(config: { remoteUrl: string; token: string }): Promise<{ ok: boolean; error?: string }> {
		const rawRemoteUrl = typeof config?.remoteUrl === "string" ? config.remoteUrl.trim() : "";
		const token = typeof config?.token === "string" ? config.token.trim() : "";
		if (!rawRemoteUrl) {
			const error = "Companion remote URL is required.";
			if (!this.#connected) {
				this.#lastError = error;
				this.#emitStatus();
			}
			return { ok: false, error };
		}
		if (!token) {
			const error = "Companion bridge token is required.";
			if (!this.#connected) {
				this.#lastError = error;
				this.#emitStatus();
			}
			return { ok: false, error };
		}
		let urls: { displayUrl: string; connectUrl: string };
		try {
			urls = buildBridgeWsUrl(rawRemoteUrl, token);
		} catch (err) {
			const message = extractErrorText(err);
			if (!this.#connected) {
				this.#lastError = message;
				this.#emitStatus();
			}
			return { ok: false, error: message };
		}

		this.#teardownActiveSocket();
		this.#clearReconnectTimer();
		this.#manuallyDisconnected = false;
		this.#reconnectAttempt = 0;
		this.#lastError = null;
		this.#targetConfig = {
			remoteUrl: rawRemoteUrl,
			displayUrl: urls.displayUrl,
			token,
		};
		this.#emitStatus();

		return await this.#openSocket(urls.connectUrl, token, true);
	}

	/**
	 * Immediately reset reconnect backoff and open a fresh WebSocket connection
	 * when a bridge target is configured and not manually disconnected.
	 */
	async reconnectNow(): Promise<{ ok: boolean; error?: string }> {
		if (!this.#targetConfig) {
			return { ok: false, error: "Companion bridge is not configured." };
		}
		if (this.#manuallyDisconnected) {
			return { ok: false, error: "Companion bridge is disconnected." };
		}
		const target = this.#targetConfig;
		let urls: { displayUrl: string; connectUrl: string };
		try {
			urls = buildBridgeWsUrl(target.remoteUrl, target.token);
		} catch (err) {
			const message = extractErrorText(err);
			this.#lastError = message;
			this.#emitStatus();
			return { ok: false, error: message };
		}

		this.#clearReconnectTimer();
		this.#reconnectAttempt = 0;
		this.#lastError = null;
		this.#teardownActiveSocket(WS_CLOSE_TIMEOUT, "Client reconnect requested");
		this.#emitStatus();

		return await this.#openSocket(urls.connectUrl, target.token, true);
	}

	/**
	 * Hook for OS sleep/wake (`powerMonitor.on("resume")` / `"unlock-screen"`):
	 * immediately reconnects when disconnected or when the socket went stale
	 * across laptop sleep; otherwise sends a liveness ping probe.
	 */
	resumeFromWake(): void {
		if (!this.#targetConfig || this.#manuallyDisconnected) return;
		const isSocketOpen = this.#connected && this.#socket?.readyState === 1;
		const isStale = this.#lastPongAt > 0 && Date.now() - this.#lastPongAt > this.#pingIntervalMs;
		if (!isSocketOpen || isStale) {
			// Guard against back-to-back OS wake events (e.g. macOS `resume` + `unlock-screen`
			// firing ~200ms apart) tearing down a healthy in-flight wake handshake.
			const isHandshakeInFlight =
				!this.#connected &&
				this.#abortPendingHandshake !== null &&
				this.#handshakeStartedAt > 0 &&
				Date.now() - this.#handshakeStartedAt < 5_000 &&
				(this.#socket === null || this.#socket.readyState === 0 || this.#socket.readyState === 1);
			if (isHandshakeInFlight) {
				return;
			}
			void this.reconnectNow().catch(() => {});
			return;
		}
		this.#sendFrame({ type: "ping", ts: Date.now() });
	}

	disconnect(): void {
		this.#manuallyDisconnected = true;
		this.#connectGen += 1;
		this.#clearReconnectTimer();
		this.#teardownActiveSocket();
		this.#targetConfig = null;
		this.#connected = false;
		this.#lastError = null;
		this.#lastPongAt = 0;
		this.#reconnectAttempt = 0;
		this.#emitStatus();
	}

	async syncNow(): Promise<{
		ok: boolean;
		applied?: number;
		syncedAt?: string | null;
		memoriesSynced?: number;
		openLoopsSynced?: number;
		brainFilesSynced?: number;
		error?: string;
	}> {
		if (!this.#connected || !this.#peer) {
			return { ok: false, error: "Companion bridge is not connected." };
		}
		const peer = this.#peer;
		try {
			const since = this.#lastSyncAt ?? undefined;
			let totalApplied = 0;
			let memoriesSynced = 0;
			let openLoopsSynced = 0;
			let brainFilesSynced = 0;

			// 1. Pull remote memory & open-loop delta and apply locally (with optional chiefBotId remapping).
			const pulled = await peer.call("memory.sync_pull", since ? { since } : {});
			const pullApplied = this.#applySyncDelta({
				exportedAt: pulled.serverTime || new Date().toISOString(),
				sinceIso: since ?? null,
				memories: Array.isArray(pulled.memories) ? (pulled.memories as BotMemoryItem[]) : [],
				openLoops: Array.isArray(pulled.openLoops) ? (pulled.openLoops as BotOpenLoop[]) : [],
			});
			memoriesSynced += pullApplied.memoriesInserted + pullApplied.memoriesUpdated;
			openLoopsSynced += pullApplied.openLoopsInserted + pullApplied.openLoopsUpdated;
			totalApplied +=
				pullApplied.memoriesInserted +
				pullApplied.memoriesUpdated +
				pullApplied.openLoopsInserted +
				pullApplied.openLoopsUpdated;

			// 2. Export local delta and push to remote (with optional chiefBotId remapping).
			const localDelta = this.#exportSyncDelta(since ?? null);
			if (localDelta.memories.length > 0 || localDelta.openLoops.length > 0) {
				const pushed = await peer.call("memory.sync_push", {
					memories: localDelta.memories,
					openLoops: localDelta.openLoops,
					deletedIds: [],
				});
				memoriesSynced += localDelta.memories.length;
				openLoopsSynced += localDelta.openLoops.length;
				totalApplied += pushed.applied;
			}

			// 3. Bidirectional non-SOUL brain sync (conflict-safe by mtimeMs; strictly excludes SOUL.md).
			try {
				const localSnapshot = await this.#collectNonSoulBrainFiles();
				let remoteFiles: Record<string, string> | null = null;
				let remoteMtimes: Record<string, number> = {};
				const pulledOverLocal = new Set<string>();

				// 3a. Pull remote brain files and apply only when local is missing or remote is newer.
				try {
					const remoteBrain = await peer.call("brain.pull", {});
					if (remoteBrain.files && typeof remoteBrain.files === "object") {
						remoteFiles = {};
						for (const [rawKey, rawVal] of Object.entries(remoteBrain.files)) {
							if (typeof rawVal === "string") {
								remoteFiles[normalizeBrainSyncPath(rawKey)] = rawVal;
							}
						}
						const rawMtimes = extractFileMtimes(remoteBrain);
						remoteMtimes = {};
						for (const [rawKey, rawTs] of Object.entries(rawMtimes)) {
							remoteMtimes[normalizeBrainSyncPath(rawKey)] = rawTs;
						}
						for (const [relPath, content] of Object.entries(remoteFiles)) {
							if (!isAllowedSyncBrainPath(relPath)) continue;
							const localContent = localSnapshot.files[relPath];
							if (localContent === content) continue;
							const localMtime = localSnapshot.mtimes[relPath];
							const remoteMtime = remoteMtimes[relPath];
							// Conflict-safe: overwrite existing local file only when remote mtimeMs > local mtimeMs
							// (or when legacy remote omits mtimes).
							if (
								localContent !== undefined &&
								localMtime !== undefined &&
								remoteMtime !== undefined &&
								remoteMtime <= localMtime
							) {
								continue;
							}
							const written = await this.#deps.brainFs
								.writeFile(relPath, content, {
									actor: "companion-sync",
									commitMessage: `brain(sync): merge ${relPath} from remote`,
									callerTrustZone: "privileged",
									allowProtectedSoul: false,
								})
								.catch(() => null);
							if (written) {
								pulledOverLocal.add(relPath);
								brainFilesSynced += 1;
							}
						}
						if (pulledOverLocal.size > 0) {
							try {
								this.#deps.onBrainUpdated?.([...pulledOverLocal]);
							} catch {
								// Callback errors must never disrupt companion sync
							}
						}
					}
				} catch {
					// Best-effort remote brain pull.
				}

				// 3b. Push local non-SOUL brain files that are missing or newer than remote.
				const filesToPush: Record<string, string> = {};
				const mtimesToPush: Record<string, number> = {};
				for (const [relPath, content] of Object.entries(localSnapshot.files)) {
					if (!isAllowedSyncBrainPath(relPath) || pulledOverLocal.has(relPath)) continue;
					if (remoteFiles && remoteFiles[relPath] === content) continue;
					const localMtime = localSnapshot.mtimes[relPath];
					const remoteMtime = remoteMtimes[relPath];
					if (
						remoteFiles &&
						relPath in remoteFiles &&
						localMtime !== undefined &&
						remoteMtime !== undefined &&
						localMtime <= remoteMtime
					) {
						continue;
					}
					filesToPush[relPath] = content;
					if (localMtime !== undefined) mtimesToPush[relPath] = localMtime;
				}

				if (Object.keys(filesToPush).length > 0) {
					const pushParams: CompanionBrainPushParams & { mtimes?: Record<string, number> } = {
						files: filesToPush,
						commitMessage: `brain(companion-sync): merge from ${this.#hostname}`,
						...(Object.keys(mtimesToPush).length > 0 ? { mtimes: mtimesToPush } : {}),
					};
					const pushedBrain = await peer.call("brain.push", pushParams).catch(() => null);
					if (pushedBrain?.applied) {
						brainFilesSynced += Object.keys(filesToPush).length;
					}
				}
			} catch {
				// Best-effort brain merge.
			}

			// 4. Push fresh offline snapshot.
			await this.pushSnapshotNow().catch(() => {});

			const nowIso = new Date().toISOString();
			this.#lastSyncAt = nowIso;
			this.#deps.store.setWatermark(this.#watermarkKey, nowIso);
			this.#emitStatus();
			return {
				ok: true,
				applied: totalApplied,
				syncedAt: nowIso,
				memoriesSynced,
				openLoopsSynced,
				brainFilesSynced,
			};
		} catch (err) {
			const message = extractErrorText(err);
			this.#lastError = message;
			this.#emitStatus();
			return { ok: false, error: message };
		}
	}

	async pushSnapshotNow(): Promise<void> {
		if (!this.#connected || this.#socket?.readyState !== 1) return;
		const snapshot = await this.#buildSnapshot();
		this.#sendFrame({
			type: "snapshot_push",
			nodeId: this.#deps.nodeId,
			snapshot,
		});
	}

	#exportSyncDelta(sinceIso: string | null): BotMemorySyncDelta {
		const chiefBotId = this.#deps.getChiefBotId?.()?.trim() || undefined;
		return chiefBotId
			? this.#deps.store.exportSyncDelta(sinceIso, Date.now(), { chiefBotId })
			: this.#deps.store.exportSyncDelta(sinceIso);
	}

	#applySyncDelta(delta: BotMemorySyncDelta): ApplySyncDeltaResult {
		const chiefBotId = this.#deps.getChiefBotId?.()?.trim() || undefined;
		return chiefBotId
			? this.#deps.store.applySyncDelta(delta, { chiefBotId })
			: this.#deps.store.applySyncDelta(delta);
	}

	async #collectNonSoulBrainFiles(): Promise<{
		files: Record<string, string>;
		mtimes: Record<string, number>;
	}> {
		const files: Record<string, string> = {};
		const mtimes: Record<string, number> = {};
		const entries = await this.#deps.brainFs.listFiles().catch(() => []);
		const rankTier = (rawPath: string): number => {
			const rel = normalizeBrainSyncPath(rawPath);
			if (!rel.includes("/")) return 0;
			if (rel.toLowerCase().startsWith("prompts/")) return 1;
			return 2;
		};
		const eligible = entries
			.filter(entry => isAllowedSyncBrainPath(entry.path) && entry.size <= MAX_SYNC_BRAIN_FILE_BYTES)
			.sort((a, b) => {
				const tierDiff = rankTier(a.path) - rankTier(b.path);
				if (tierDiff !== 0) return tierDiff;
				if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
				return a.path.localeCompare(b.path);
			});
		for (const entry of eligible) {
			if (Object.keys(files).length >= MAX_SYNC_BRAIN_FILES) break;
			const relPath = normalizeBrainSyncPath(entry.path);
			const content = await this.#deps.brainFs.readFile(relPath).catch(() => null);
			if (content !== null) {
				files[relPath] = content;
				if (Number.isFinite(entry.updatedAt) && entry.updatedAt > 0) {
					mtimes[relPath] = entry.updatedAt;
				}
			}
		}
		return { files, mtimes };
	}

	async #resolveProxyUrl(connectUrl: string): Promise<string | undefined> {
		if (this.#deps.webSocketFactory) {
			return undefined;
		}
		const extraEnv = this.#deps.proxyEnv ? await this.#deps.proxyEnv().catch(() => ({})) : {};
		const effectiveEnv: Record<string, string | undefined> = { ...process.env, ...extraEnv };
		return resolveProxyUrlForTarget(connectUrl, effectiveEnv) ?? undefined;
	}

	async #openSocket(connectUrl: string, token: string, waitForAck: boolean): Promise<{ ok: boolean; error?: string }> {
		const gen = ++this.#connectGen;
		const handshake = Promise.withResolvers<{ ok: boolean; error?: string }>();
		let handshakeSettled = false;
		let sawAuthError = false;
		let handshakeTimer: NodeJS.Timeout | null = null;
		const clearThisHandshakeTimer = (): void => {
			if (handshakeTimer) {
				clearTimeout(handshakeTimer);
				if (this.#handshakeTimer === handshakeTimer) {
					this.#handshakeTimer = null;
				}
				handshakeTimer = null;
			}
		};
		const abortThisHandshake = (reason: string): void => {
			settleHandshake({ ok: false, error: reason });
		};
		const settleHandshake = (res: { ok: boolean; error?: string }): void => {
			if (handshakeSettled) return;
			handshakeSettled = true;
			clearThisHandshakeTimer();
			if (this.#abortPendingHandshake === abortThisHandshake) {
				this.#abortPendingHandshake = null;
			}
			if (gen === this.#connectGen) {
				this.#handshakeStartedAt = 0;
			}
			handshake.resolve(res);
		};
		this.#handshakeStartedAt = Date.now();
		this.#abortPendingHandshake = abortThisHandshake;
		this.#clearHandshakeTimer();
		handshakeTimer = setTimeout(() => {
			clearThisHandshakeTimer();
			settleHandshake({ ok: false, error: HANDSHAKE_TIMEOUT_ERROR });
			if (gen === this.#connectGen && !this.#connected && !this.#manuallyDisconnected) {
				this.#lastError = HANDSHAKE_TIMEOUT_ERROR;
				this.#teardownActiveSocket(WS_CLOSE_TIMEOUT, HANDSHAKE_TIMEOUT_ERROR);
				this.#emitStatus();
				this.#scheduleReconnect();
			}
		}, this.#connectTimeoutMs);
		handshakeTimer.unref?.();
		this.#handshakeTimer = handshakeTimer;

		const proxyUrl = await this.#resolveProxyUrl(connectUrl);
		if (gen !== this.#connectGen || this.#manuallyDisconnected) {
			settleHandshake({ ok: false, error: "Companion bridge connection cancelled." });
			return handshake.promise;
		}

		let socket: CompanionSocketLike;
		try {
			socket = this.#socketFactory(connectUrl, {
				headers: { Authorization: `Bearer ${token}` },
				...(proxyUrl ? { proxyUrl } : {}),
			});
		} catch (err) {
			const message = extractErrorText(err);
			this.#lastError = message;
			this.#emitStatus();
			settleHandshake({ ok: false, error: message });
			this.#scheduleReconnect();
			return handshake.promise;
		}

		const peer = this.#createPeer(socket);
		this.#socket = socket;
		this.#peer = peer;

		socket.addEventListener("open", () => {
			if (gen !== this.#connectGen || this.#socket !== socket) return;
			this.#lastPongAt = Date.now();
			this.#sendFrame({
				type: "hello",
				protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION,
				node: {
					nodeId: this.#deps.nodeId,
					hostname: this.#hostname,
					platform: this.#platform,
					...(this.#deps.appVersion ? { appVersion: this.#deps.appVersion } : {}),
					capabilities: this.#deps.getCapabilities(),
				},
			});
		});

		socket.addEventListener("message", event => {
			if (gen !== this.#connectGen || this.#socket !== socket) return;
			const frame = parseCompanionBridgeFrame(event.data);
			if (!frame) return;

			// Every valid inbound frame (including pong) proves TCP liveness for the watchdog.
			this.#lastPongAt = Date.now();

			if (frame.type === "hello_ack") {
				if (!frame.accepted) {
					const errMsg = frame.error || "Remote host rejected companion bridge handshake.";
					this.#connected = false;
					this.#lastError = errMsg;
					this.#manuallyDisconnected = true; // Do not spin-reconnect on auth rejection.
					settleHandshake({ ok: false, error: errMsg });
					this.#teardownActiveSocket();
					this.#emitStatus();
					return;
				}
				this.#connected = true;
				this.#lastError = null;
				this.#reconnectAttempt = 0;
				this.#startTimers();
				this.#emitStatus();
				settleHandshake({ ok: true });
				// Push an initial snapshot right after handshake so offline fallback is warm immediately.
				void this.pushSnapshotNow().catch(() => {});
				return;
			}

			if (frame.type === "ping") {
				this.#sendFrame({ type: "pong", ts: frame.ts });
				return;
			}
			if (frame.type === "pong") {
				return;
			}

			void peer.handleFrame(frame);
		});

		socket.addEventListener("error", event => {
			if (gen !== this.#connectGen || this.#socket !== socket) return;
			const msg = extractErrorText(event) || "Companion bridge WebSocket error.";
			if (!this.#connected && isHttpAuthRejectionText(msg)) {
				sawAuthError = true;
				this.#lastError = AUTH_REJECTED_ERROR;
			} else {
				this.#lastError = msg;
			}
			this.#emitStatus();
		});

		socket.addEventListener("close", event => {
			if (gen !== this.#connectGen || this.#socket !== socket) return;
			const wasConnected = this.#connected;
			clearThisHandshakeTimer();
			this.#stopTimers();
			this.#peer?.rejectAll("Companion bridge socket closed");
			this.#peer = null;
			this.#socket = null;
			this.#connected = false;

			const closeCode = typeof event?.code === "number" ? event.code : undefined;
			const rawReason = event?.reason?.trim() ?? "";
			const isAuthRejection =
				closeCode === WS_CLOSE_AUTH_REJECTED ||
				closeCode === WS_CLOSE_AUTH_FORBIDDEN ||
				(!wasConnected && (sawAuthError || isHttpAuthRejectionText(rawReason)));
			if (isAuthRejection) {
				this.#lastError = AUTH_REJECTED_ERROR;
				this.#manuallyDisconnected = true;
				this.#clearReconnectTimer();
				this.#emitStatus();
				settleHandshake({ ok: false, error: AUTH_REJECTED_ERROR });
				return;
			}

			const closeReason = rawReason || (wasConnected ? "Connection lost." : "Unable to connect.");
			if (!this.#manuallyDisconnected) {
				this.#lastError = this.#lastError || closeReason;
			}
			this.#emitStatus();
			settleHandshake({ ok: false, error: this.#lastError || closeReason });
			if (!this.#manuallyDisconnected) {
				this.#scheduleReconnect();
			}
		});

		if (!waitForAck) {
			// Keep handshakeTimer alive so stalled auto-reconnect sockets still time out, close, and retry.
			return { ok: true };
		}
		return handshake.promise;
	}

	#createPeer(socket: CompanionSocketLike): CompanionRpcPeer {
		const peer = new CompanionRpcPeer({
			send: frame => {
				if (this.#socket !== socket || socket.readyState !== 1) {
					throw new CompanionRpcError("Companion bridge socket is not open", "NOT_CONNECTED");
				}
				socket.send(serializeCompanionBridgeFrame(frame));
			},
		});

		peer.registerHandler("activity.digest", async params => {
			const filteredSources = filterValidHubSources(params.sources);
			const since = typeof params.since === "string" && params.since.trim() ? params.since.trim() : undefined;
			if (filteredSources !== undefined && filteredSources.length === 0) {
				const emptyDigest: ActivityDigest = {
					generatedAt: new Date().toISOString(),
					...(since ? { since } : {}),
					items: [],
					bySource: {},
					succeededSources: [],
					failedSources: [],
					warnings: [],
				};
				return { digest: emptyDigest };
			}
			await this.#deps.refreshWorkspaces?.();
			const digest = await this.#deps.activityHub.digest({
				...(since ? { since } : {}),
				sources: filteredSources,
				...(typeof params.limitPerSource === "number" && Number.isFinite(params.limitPerSource)
					? { limitPerSource: Math.max(1, Math.min(100, Math.floor(params.limitPerSource))) }
					: {}),
			});
			return { digest };
		});

		peer.registerHandler("activity.read", async params => {
			if (typeof params.source !== "string" || !VALID_HUB_SOURCES.has(params.source)) {
				throw new CompanionRpcError(`Unsupported activity source: "${String(params.source)}"`, "INVALID_PARAMS");
			}
			if (typeof params.id !== "string" || !params.id.trim()) {
				throw new CompanionRpcError("Activity item id is required.", "INVALID_PARAMS");
			}
			await this.#deps.refreshWorkspaces?.();
			const maxChars =
				typeof params.maxChars === "number" && Number.isFinite(params.maxChars) ? params.maxChars : undefined;
			const detail = await this.#deps.activityHub.readItem(
				params.source as ActivitySourceId,
				params.id.trim(),
				maxChars,
			);
			return { detail };
		});

		peer.registerHandler("activity.health", async params => {
			const requestedSources = filterValidHubSources(params?.sources);
			if (requestedSources !== undefined && requestedSources.length === 0) {
				return [];
			}
			await this.#deps.refreshWorkspaces?.();
			const health = await this.#deps.activityHub.healthCheck();
			if (!requestedSources) return health;
			const requestedSet = new Set<ActivitySourceId>(requestedSources);
			return health.filter(entry => requestedSet.has(entry.source));
		});

		peer.registerHandler("omp_memory.query", async params => {
			if (!this.#deps.queryOmpMemory) {
				return { ok: false, error: "Not configured" };
			}
			return await this.#deps.queryOmpMemory(params);
		});

		peer.registerHandler("bot.invoke", async params => {
			if (typeof params.prompt !== "string" || !params.prompt.trim()) {
				throw new CompanionRpcError("prompt is required for bot.invoke.", "INVALID_PARAMS");
			}
			return await this.#deps.invokeLocalBot(params);
		});

		peer.registerHandler("bot.cancel", async params => {
			const invokeKey = typeof params.invokeKey === "string" ? params.invokeKey.trim() : "";
			if (!invokeKey || !this.#deps.cancelLocalBotInvoke) return { cancelled: false };
			const cancelled = await this.#deps.cancelLocalBotInvoke(invokeKey);
			return { cancelled: Boolean(cancelled) };
		});

		peer.registerHandler("memory.sync_pull", params => {
			const delta = this.#exportSyncDelta(typeof params.since === "string" ? params.since : null);
			return {
				memories: delta.memories,
				openLoops: delta.openLoops,
				deletedIds: [],
				serverTime: delta.exportedAt,
			};
		});

		peer.registerHandler("memory.sync_push", params => {
			const applied = this.#applySyncDelta({
				exportedAt: new Date().toISOString(),
				sinceIso: null,
				memories: Array.isArray(params.memories) ? (params.memories as BotMemoryItem[]) : [],
				openLoops: Array.isArray(params.openLoops) ? (params.openLoops as BotOpenLoop[]) : [],
			});
			const nowIso = new Date().toISOString();
			this.#lastSyncAt = nowIso;
			this.#deps.store.setWatermark(this.#watermarkKey, nowIso);
			this.#emitStatus();
			return {
				applied:
					applied.memoriesInserted +
					applied.memoriesUpdated +
					applied.openLoopsInserted +
					applied.openLoopsUpdated,
				conflicts: applied.memoriesSkipped + applied.openLoopsSkipped,
			};
		});

		peer.registerHandler("brain.pull", async () => {
			const { files, mtimes } = await this.#collectNonSoulBrainFiles();
			const commits = await this.#deps.brainFs.listCommits(1).catch(() => []);
			const result: CompanionBrainPullResult & { mtimes: Record<string, number> } = {
				files,
				mtimes,
				headSha: commits[0]?.sha ?? null,
			};
			return result;
		});

		peer.registerHandler("brain.push", async params => {
			const commitMessage =
				typeof params.commitMessage === "string" && params.commitMessage.trim()
					? params.commitMessage.trim()
					: "brain(companion-sync): merge remote updates";
			const remoteMtimes = extractFileMtimes(params);
			const localEntries = await this.#deps.brainFs.listFiles().catch(() => []);
			const localMtimeByPath = new Map(
				localEntries.map(entry => [normalizeBrainSyncPath(entry.path), entry.updatedAt]),
			);
			let applied = false;
			let headSha: string | null = null;
			const writtenPaths: string[] = [];
			if (params.files && typeof params.files === "object") {
				for (const [rawRelPath, content] of Object.entries(params.files)) {
					if (typeof content !== "string" || !isAllowedSyncBrainPath(rawRelPath)) continue;
					const relPath = normalizeBrainSyncPath(rawRelPath);
					const localMtime = localMtimeByPath.get(relPath);
					const remoteMtime = remoteMtimes[relPath] ?? remoteMtimes[rawRelPath];
					if (localMtime !== undefined && remoteMtime !== undefined && remoteMtime <= localMtime) {
						continue;
					}
					const current = await this.#deps.brainFs.readFile(relPath).catch(() => null);
					if (current === content) continue;
					const result = await this.#deps.brainFs.writeFile(relPath, content, {
						actor: "companion-sync",
						commitMessage,
						callerTrustZone: "privileged",
						allowProtectedSoul: false,
					});
					applied = true;
					writtenPaths.push(relPath);
					if (result.commitSha) headSha = result.commitSha;
				}
			}
			if (applied && writtenPaths.length > 0) {
				try {
					this.#deps.onBrainUpdated?.(writtenPaths);
				} catch {
					// Callback errors must never disrupt companion sync
				}
			}
			return { applied, headSha };
		});

		peer.registerHandler("snapshot.fetch", async () => {
			return await this.#buildSnapshot();
		});

		return peer;
	}

	async #buildSnapshot(): Promise<CompanionCachedSnapshot> {
		await this.#deps.refreshWorkspaces?.();
		const digest = await this.#deps.activityHub.digest({ limitPerSource: 8, maxTotalItems: 24 });
		const projects: string[] = [];
		const seen = new Set<string>();
		for (const item of digest.items) {
			const label = (item.project?.trim() || (item.cwd ? path.basename(item.cwd) : "")).trim();
			if (!label || seen.has(label)) continue;
			seen.add(label);
			projects.push(label);
			if (projects.length >= 10) break;
		}
		const activeLoopsCount = this.#deps.store.listOpenLoops({ status: "active", limit: 200 }).length;
		return {
			capturedAt: new Date().toISOString(),
			digestSummary: this.#deps.activityHub.formatDigestForPrompt(digest, 2_000),
			recentProjects: projects,
			activeLoopsCount,
		};
	}

	#sendFrame(frame: CompanionBridgeFrame): void {
		if (this.#socket?.readyState !== 1) return;
		try {
			this.#socket.send(serializeCompanionBridgeFrame(frame));
		} catch (err) {
			this.#lastError = extractErrorText(err);
		}
	}

	#startTimers(): void {
		this.#stopTimers();
		this.#pingTimer = setInterval(() => {
			if (!this.#connected || !this.#socket) return;
			const silenceMs = Date.now() - this.#lastPongAt;
			if (this.#lastPongAt > 0 && silenceMs > this.#pingIntervalMs * 2) {
				const msg = `Companion bridge pong timeout after ${silenceMs}ms; closing zombie socket and reconnecting.`;
				this.#lastError = msg;
				this.#deps.onWarn?.(msg, {
					nodeId: this.#deps.nodeId,
					silenceMs,
					pingIntervalMs: this.#pingIntervalMs,
				});
				this.#teardownActiveSocket(4008, "Pong watchdog timeout");
				this.#emitStatus();
				this.#reconnectAttempt = 0;
				this.#scheduleReconnect(0);
				return;
			}
			this.#sendFrame({ type: "ping", ts: Date.now() });
		}, this.#pingIntervalMs);
		this.#pingTimer.unref?.();

		this.#snapshotTimer = setInterval(() => {
			if (this.#connected) {
				void this.pushSnapshotNow().catch(() => {});
			}
		}, this.#snapshotIntervalMs);
		this.#snapshotTimer.unref?.();
	}

	#stopTimers(): void {
		if (this.#pingTimer) {
			clearInterval(this.#pingTimer);
			this.#pingTimer = null;
		}
		if (this.#snapshotTimer) {
			clearInterval(this.#snapshotTimer);
			this.#snapshotTimer = null;
		}
	}

	#clearReconnectTimer(): void {
		if (this.#reconnectTimer) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
	}

	#clearHandshakeTimer(): void {
		if (this.#handshakeTimer) {
			clearTimeout(this.#handshakeTimer);
			this.#handshakeTimer = null;
		}
	}

	#scheduleReconnect(overrideDelayMs?: number): void {
		if (this.#manuallyDisconnected || !this.#targetConfig || this.#reconnectTimer) return;
		let delayMs: number;
		if (overrideDelayMs !== undefined) {
			delayMs = Math.max(0, overrideDelayMs);
		} else {
			const delayIdx = Math.min(this.#reconnectAttempt, this.#reconnectDelaysMs.length - 1);
			delayMs = this.#reconnectDelaysMs[delayIdx] ?? 30_000;
			this.#reconnectAttempt += 1;
		}
		const target = this.#targetConfig;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (this.#manuallyDisconnected || !this.#targetConfig) return;
			let connectUrl: string;
			try {
				connectUrl = buildBridgeWsUrl(target.remoteUrl, target.token).connectUrl;
			} catch {
				return;
			}
			void this.#openSocket(connectUrl, target.token, false);
		}, delayMs);
		this.#reconnectTimer.unref?.();
	}

	#teardownActiveSocket(closeCode = 1000, closeReason = "Client disconnect"): void {
		const abort = this.#abortPendingHandshake;
		this.#abortPendingHandshake = null;
		this.#handshakeStartedAt = 0;
		abort?.("Companion bridge socket torn down.");
		this.#connectGen += 1;
		this.#clearHandshakeTimer();
		this.#stopTimers();
		const peer = this.#peer;
		const socket = this.#socket;
		this.#peer = null;
		this.#socket = null;
		this.#connected = false;
		peer?.rejectAll("Companion bridge disconnected");
		if (socket) {
			try {
				socket.close(closeCode, closeReason);
			} catch {
				// Socket already closing/closed.
			}
		}
	}

	#emitStatus(): void {
		this.#deps.onStatusChange?.(this.getStatus());
	}
}
